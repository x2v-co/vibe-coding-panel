import http from 'node:http';
import { RTCPeerConnection } from 'werift';
import { buildInternalHeaders, dispatchLocalHttp, safeInternalPath } from './e2ee.js';

const CHUNK_SIZE = 32 * 1024;
const MAX_CHUNKS_PER_MSG = 640; // ~20 MiB upper bound
const DEFAULT_ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
];

export function resolveIceServers(raw = process.env.PANEL_P2P_ICE_SERVERS) {
  if (raw === 'none' || raw === '[]') return [];
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed;
    } catch { /* Fall back to default STUN list. */ }
  }
  return DEFAULT_ICE_SERVERS;
}

export function sendChunkedMessage(sendRaw, message) {
  const serialized = JSON.stringify(message);
  if (serialized.length <= CHUNK_SIZE) {
    sendRaw(serialized);
    return;
  }
  const id = String(message.id || `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  const total = Math.ceil(serialized.length / CHUNK_SIZE);
  for (let idx = 0; idx < total; idx += 1) {
    const data = serialized.slice(idx * CHUNK_SIZE, (idx + 1) * CHUNK_SIZE);
    sendRaw(JSON.stringify({ t: 'chunk', id, idx, total, data }));
  }
}

export function createChunkReassembler() {
  const buckets = new Map();
  return (rawText) => {
    const msg = JSON.parse(rawText);
    if (msg?.t !== 'chunk') return msg;
    const { id, idx, total, data } = msg;
    if (!id || !Number.isInteger(idx) || !Number.isInteger(total) || total < 1 || total > MAX_CHUNKS_PER_MSG || idx < 0 || idx >= total || typeof data !== 'string') {
      throw new Error('Invalid P2P chunk envelope');
    }
    let entry = buckets.get(id);
    if (!entry) {
      if (buckets.size >= 32) {
        const oldest = buckets.keys().next().value;
        if (oldest) buckets.delete(oldest);
      }
      entry = { total, parts: new Array(total), received: 0 };
      buckets.set(id, entry);
    }
    if (entry.parts[idx] === undefined) {
      entry.parts[idx] = data;
      entry.received += 1;
    }
    if (entry.received < entry.total) return null;
    buckets.delete(id);
    return JSON.parse(entry.parts.join(''));
  };
}

function waitForIceGathering(pc, timeoutMs = 2500) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    pc.iceGatheringStateChange.subscribe((state) => {
      if (state === 'complete') finish();
    });
  });
}

export class P2PManager {
  constructor({ e2eeManager, getApiPort, iceServers, maxPeers = 16 }) {
    this.e2eeManager = e2eeManager;
    this.getApiPort = getApiPort;
    this.iceServers = iceServers !== undefined ? iceServers : resolveIceServers();
    this.maxPeers = maxPeers;
    this.peers = new Set();
  }

  async acceptOffer({ sessionId, sdp, outerReq }) {
    if (!sdp || typeof sdp !== 'string') {
      throw Object.assign(new Error('Missing WebRTC offer SDP'), { status: 400, code: 'P2P_INVALID_OFFER' });
    }
    // Validate the E2EE session exists before allocating ICE sockets.
    this.e2eeManager.getSession(sessionId);

    while (this.peers.size >= this.maxPeers) {
      const oldest = this.peers.values().next().value;
      if (!oldest) break;
      await oldest.close();
    }

    const pc = new RTCPeerConnection({ iceServers: this.iceServers });
    const activeStreams = new Map();
    const activeRpcs = new Set();
    let closed = false;

    const peer = {
      pc,
      close: async () => {
        if (closed) return;
        closed = true;
        this.peers.delete(peer);
        for (const upstream of activeStreams.values()) upstream.destroy();
        activeStreams.clear();
        for (const cancel of activeRpcs) cancel();
        activeRpcs.clear();
        try { await pc.close(); } catch { /* Ignore close errors. */ }
      },
    };
    this.peers.add(peer);

    // Snapshot outer auth/forwarding headers so P2P requests never bypass pairing checks.
    const outerContext = {
      secure: outerReq.secure,
      headers: {
        cookie: outerReq.headers.cookie || '',
        'user-agent': outerReq.headers['user-agent'] || '',
        'x-forwarded-for': String(outerReq.headers['x-forwarded-for'] || 'p2p-e2ee'),
        'x-forwarded-proto': String(outerReq.headers['x-forwarded-proto'] || 'https'),
        'x-vibe-relay-origin': outerReq.headers['x-vibe-relay-origin'] || '',
      },
    };

    pc.connectionStateChange.subscribe((state) => {
      if (state === 'failed' || state === 'closed' || state === 'disconnected') {
        void peer.close();
      }
    });

    pc.onDataChannel.subscribe((channel) => {
      const reassemble = createChunkReassembler();
      const sendRaw = (text) => {
        if (!closed && channel.readyState === 'open') channel.send(text);
      };
      const sendMessage = (msg) => sendChunkedMessage(sendRaw, msg);

      channel.stateChanged.subscribe((state) => {
        if (state === 'closed') void peer.close();
      });

      channel.onMessage.subscribe(async (rawData) => {
        let msg;
        try {
          const text = typeof rawData === 'string' ? rawData : Buffer.from(rawData).toString('utf8');
          msg = reassemble(text);
        } catch {
          return;
        }
        if (!msg || typeof msg !== 'object') return;

        if (msg.t === 'ping') {
          sendMessage({ t: 'pong', ts: msg.ts });
          return;
        }

        if (msg.t === 'sse-close') {
          const upstream = activeStreams.get(msg.id);
          if (upstream) {
            upstream.destroy();
            activeStreams.delete(msg.id);
          }
          return;
        }

        if (msg.t === 'rpc') {
          const id = String(msg.id || '');
          try {
            if (msg.frame?.sid !== sessionId) {
              throw Object.assign(new Error('P2P frame session mismatch'), { status: 403, code: 'P2P_SESSION_MISMATCH' });
            }
            const { session, payload } = await this.e2eeManager.decryptClientFrame(msg.frame);
            const method = String(payload.method || 'GET').toUpperCase();
            if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'].includes(method)) {
              sendMessage({ t: 'rpc-err', id, status: 400, code: 'E2EE_INVALID_METHOD', error: 'Unsupported method' });
              return;
            }
            const targetPath = safeInternalPath(payload.path);
            const apiPort = this.getApiPort();
            const headers = buildInternalHeaders(outerContext, payload.headers, apiPort);
            const bodyBytes = typeof payload.bodyText === 'string'
              ? Buffer.from(payload.bodyText, 'utf8')
              : payload.bodyBase64
                ? Buffer.from(String(payload.bodyBase64), 'base64')
                : undefined;
            let cancelLocal = null;
            const innerResponse = await dispatchLocalHttp({
              apiPort,
              method,
              path: targetPath,
              headers,
              bodyBytes,
              onAbort: (fn) => {
                cancelLocal = fn;
                activeRpcs.add(fn);
              },
            }).finally(() => {
              if (cancelLocal) activeRpcs.delete(cancelLocal);
            });
            const encrypted = await this.e2eeManager.encryptServerPayload(session, {
              status: innerResponse.status,
              headers: innerResponse.headers,
              bodyBase64: innerResponse.bodyBase64,
            });
            sendMessage({ t: 'rpc-res', id, frame: encrypted });
          } catch (error) {
            if (closed || error.code === 'CLIENT_CLOSED') return;
            sendMessage({
              t: 'rpc-err',
              id,
              status: error.status || 400,
              code: error.code || 'E2EE_RPC_FAILED',
              error: error.message || 'P2P RPC failed',
            });
          }
          return;
        }

        if (msg.t === 'sse-open') {
          const id = String(msg.id || '');
          try {
            if (msg.frame?.sid !== sessionId) {
              throw Object.assign(new Error('P2P stream session mismatch'), { status: 403, code: 'P2P_SESSION_MISMATCH' });
            }
            const { session, payload } = await this.e2eeManager.decryptClientFrame(msg.frame);
            const targetPath = safeInternalPath(payload.path);
            const apiPort = this.getApiPort();
            const headers = buildInternalHeaders(outerContext, { accept: 'text/event-stream', ...(payload.headers || {}) }, apiPort);
            const upstream = http.request({ host: '127.0.0.1', port: apiPort, method: 'GET', path: targetPath, headers }, (upRes) => {
              if (upRes.statusCode !== 200) {
                activeStreams.delete(id);
                sendMessage({ t: 'sse-err', id, status: upRes.statusCode || 502 });
                upRes.resume();
                return;
              }
              let buffer = '';
              let chain = Promise.resolve();
              const emit = (data) => {
                chain = chain.then(async () => {
                  if (closed || !activeStreams.has(id)) return;
                  const frame = await this.e2eeManager.encryptServerPayload(session, { data });
                  sendMessage({ t: 'sse-frame', id, frame });
                }).catch(() => {
                  upstream.destroy();
                });
              };
              upRes.on('data', (chunk) => {
                buffer += chunk.toString('utf8');
                const blocks = buffer.split(/\r?\n\r?\n/);
                buffer = blocks.pop() || '';
                for (const block of blocks) {
                  if (block.startsWith(':')) continue;
                  const data = block.split(/\r?\n/)
                    .filter((line) => line.startsWith('data:'))
                    .map((line) => line.slice(5).trimStart())
                    .join('\n');
                  if (data) emit(data);
                }
              });
              upRes.on('end', () => {
                chain.finally(() => {
                  activeStreams.delete(id);
                  sendMessage({ t: 'sse-end', id });
                });
              });
              upRes.on('error', () => {
                activeStreams.delete(id);
                sendMessage({ t: 'sse-err', id, status: 502 });
              });
            });
            activeStreams.set(id, upstream);
            upstream.on('error', () => {
              activeStreams.delete(id);
              sendMessage({ t: 'sse-err', id, status: 502 });
            });
            upstream.end();
          } catch (error) {
            sendMessage({ t: 'sse-err', id, status: error.status || 400, code: error.code || 'E2EE_STREAM_FAILED' });
          }
        }
      });
    });

    await pc.setRemoteDescription({ type: 'offer', sdp });
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    await waitForIceGathering(pc, 2500);
    return {
      type: 'answer',
      sdp: pc.localDescription?.sdp || answer.sdp,
    };
  }

  async closeAll() {
    await Promise.all([...this.peers].map((peer) => peer.close()));
  }
}

export function installP2PRoutes(app, { p2pManager }) {
  app.post('/api/p2p/offer', async (req, res) => {
    try {
      const answer = await p2pManager.acceptOffer({
        sessionId: req.body?.sessionId,
        sdp: req.body?.sdp,
        outerReq: req,
      });
      res.set('Cache-Control', 'no-store').json(answer);
    } catch (error) {
      res.status(error.status || 400).json({ code: error.code || 'P2P_OFFER_FAILED', error: error.message || 'P2P offer failed' });
    }
  });
}
