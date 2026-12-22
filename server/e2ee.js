import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  E2EE_CONTENT_TYPE,
  E2EE_PROTOCOL,
  E2EE_VERSION,
  buildHandshakeTranscript,
  decryptFrame,
  deriveSessionKeys,
  encryptFrame,
  generateEphemeralKeyPair,
  generateIdentityKeyPair,
  importIdentityKeyPair,
  signTranscript,
  toBase64Url,
} from './e2ee-protocol.js';

const HOP_BY_HOP = new Set([
  'connection', 'content-length', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'host',
]);
const REPLAY_WINDOW_SIZE = 256;

export async function loadOrCreateE2EEIdentity(filePath) {
  if (filePath) {
    try {
      const stored = JSON.parse(await readFile(filePath, 'utf8'));
      if (stored?.version === E2EE_VERSION && stored.publicKeyB64 && stored.privateKeyB64) {
        return await importIdentityKeyPair(stored);
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  const created = await generateIdentityKeyPair();
  if (filePath) {
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(
      filePath,
      `${JSON.stringify({
        version: E2EE_VERSION,
        protocol: E2EE_PROTOCOL,
        publicKeyB64: created.publicKeyB64,
        privateKeyB64: created.privateKeyB64,
        fingerprint: created.fingerprint,
      }, null, 2)}\n`,
      { mode: 0o600 },
    );
  }
  return created;
}

export function safeInternalPath(rawPath) {
  const value = String(rawPath || '');
  if (!value.startsWith('/api/') || value.startsWith('/api/e2ee/') || value === '/api/e2ee' || /[\r\n]/.test(value)) {
    throw Object.assign(new Error('Invalid internal E2EE request path'), { status: 400, code: 'E2EE_INVALID_PATH' });
  }
  return value;
}

export function buildInternalHeaders(outerReq, innerHeaders = {}, apiPort) {
  const headers = {};
  for (const [key, value] of Object.entries(innerHeaders || {})) {
    const lower = key.toLowerCase();
    if (HOP_BY_HOP.has(lower) || lower === 'cookie' || lower === 'x-forwarded-for' || lower === 'x-forwarded-proto' || lower === 'cf-connecting-ip') continue;
    if (typeof value === 'string') headers[lower] = value;
  }
  // Preserve outer transport metadata so pairing, dedup, and non-loopback checks stay intact.
  if (outerReq.headers.cookie) headers.cookie = outerReq.headers.cookie;
  if (outerReq.headers['x-vibe-request-id'] && !headers['x-vibe-request-id']) headers['x-vibe-request-id'] = outerReq.headers['x-vibe-request-id'];
  if (outerReq.headers['x-vibe-instance-id'] && !headers['x-vibe-instance-id']) headers['x-vibe-instance-id'] = outerReq.headers['x-vibe-instance-id'];
  if (outerReq.headers['x-vibe-relay-origin']) headers['x-vibe-relay-origin'] = outerReq.headers['x-vibe-relay-origin'];
  if (outerReq.headers['user-agent'] && !headers['user-agent']) headers['user-agent'] = outerReq.headers['user-agent'];
  headers['x-forwarded-for'] = String(outerReq.headers['x-forwarded-for'] || 'e2ee-relay');
  headers['x-forwarded-proto'] = String(outerReq.headers['x-forwarded-proto'] || (outerReq.secure ? 'https' : 'http'));
  headers.host = `127.0.0.1:${apiPort}`;
  return headers;
}

export function dispatchLocalHttp({ apiPort, method, path: targetPath, headers, bodyBytes, onAbort }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };
    const req = http.request({ host: '127.0.0.1', port: apiPort, method, path: targetPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const body = Buffer.concat(chunks);
        const setCookie = res.headers['set-cookie'];
        const responseHeaders = {};
        for (const [key, value] of Object.entries(res.headers)) {
          if (HOP_BY_HOP.has(key.toLowerCase()) || value === undefined) continue;
          responseHeaders[key] = value;
        }
        finish(resolve, {
          status: res.statusCode || 500,
          headers: responseHeaders,
          setCookie,
          bodyBase64: body.length ? body.toString('base64') : '',
        });
      });
      res.on('error', (error) => finish(reject, error));
    });
    req.on('error', (error) => finish(reject, error));
    if (onAbort) {
      onAbort(() => {
        req.destroy();
        finish(reject, Object.assign(new Error('Client disconnected'), { status: 499, code: 'CLIENT_CLOSED' }));
      });
    }
    if (bodyBytes?.length) req.write(bodyBytes);
    req.end();
  });
}

export class E2EESessionManager {
  constructor({ identity, maxSessions = 64, sessionTtlMs = 24 * 60 * 60 * 1000, now = Date.now }) {
    this.identity = identity;
    this.maxSessions = maxSessions;
    this.sessionTtlMs = sessionTtlMs;
    this.now = now;
    this.sessions = new Map();
  }

  publicInfo() {
    return {
      enabled: true,
      p2p: true,
      protocol: E2EE_PROTOCOL,
      version: E2EE_VERSION,
      fingerprint: this.identity.fingerprint.shortCode,
      sha256: this.identity.fingerprint.sha256,
      keyExchange: 'ECDH-P256',
      signature: 'ECDSA-P256',
      cipher: 'AES-256-GCM',
    };
  }

  prune(reserve = 0) {
    const cutoff = this.now() - this.sessionTtlMs;
    for (const [sid, session] of this.sessions) {
      if (session.lastUsedAt < cutoff) this.sessions.delete(sid);
    }
    const limit = Math.max(0, this.maxSessions - reserve);
    while (this.sessions.size > limit) {
      const oldest = this.sessions.keys().next().value;
      if (!oldest) break;
      this.sessions.delete(oldest);
    }
  }

  async handshake({ connectorId = '', clientPub }) {
    if (!clientPub || typeof clientPub !== 'string') {
      throw Object.assign(new Error('Missing client ephemeral public key'), { status: 400, code: 'E2EE_INVALID_HANDSHAKE' });
    }
    this.prune(1);
    const sessionId = toBase64Url(randomBytes(16));
    const serverEphemeral = await generateEphemeralKeyPair();
    const transcript = buildHandshakeTranscript({
      connectorId: String(connectorId || ''),
      sessionId,
      clientPub,
      serverPub: serverEphemeral.publicKeyB64,
      identityPub: this.identity.publicKeyB64,
    });
    const keys = await deriveSessionKeys(serverEphemeral.privateKey, clientPub, transcript);
    const signature = await signTranscript(this.identity.privateKey, transcript);
    const now = this.now();
    this.sessions.set(sessionId, {
      sessionId,
      keys,
      clientMaxSeq: 0,
      clientSeen: new Set(),
      serverSeq: 0,
      createdAt: now,
      lastUsedAt: now,
    });
    return {
      protocol: E2EE_PROTOCOL,
      version: E2EE_VERSION,
      sessionId,
      serverPub: serverEphemeral.publicKeyB64,
      identityPub: this.identity.publicKeyB64,
      fingerprint: this.identity.fingerprint,
      signature,
    };
  }

  getSession(sessionId) {
    this.prune();
    const session = this.sessions.get(String(sessionId || ''));
    if (!session) throw Object.assign(new Error('E2EE session expired or unknown'), { status: 410, code: 'E2EE_SESSION_EXPIRED' });
    session.lastUsedAt = this.now();
    return session;
  }

  async decryptClientFrame(frame) {
    const session = this.getSession(frame?.sid);
    const seq = frame?.seq;
    if (!Number.isInteger(seq) || seq < 1) {
      throw Object.assign(new Error('Invalid E2EE sequence'), { status: 400, code: 'E2EE_INVALID_SEQ' });
    }
    const minAccepted = session.clientMaxSeq - REPLAY_WINDOW_SIZE + 1;
    if (seq < minAccepted || session.clientSeen.has(seq)) {
      throw Object.assign(new Error('Replayed or expired E2EE frame'), { status: 409, code: 'E2EE_REPLAY' });
    }
    const payload = await decryptFrame(session.keys.c2s, frame, { sid: session.sessionId, dir: 'c2s' });
    session.clientSeen.add(seq);
    if (seq > session.clientMaxSeq) {
      session.clientMaxSeq = seq;
      const floor = session.clientMaxSeq - REPLAY_WINDOW_SIZE + 1;
      for (const seenSeq of session.clientSeen) {
        if (seenSeq < floor) session.clientSeen.delete(seenSeq);
      }
    }
    return { session, payload };
  }

  async encryptServerPayload(session, payload) {
    session.serverSeq += 1;
    session.lastUsedAt = this.now();
    return encryptFrame(session.keys.s2c, { sid: session.sessionId, dir: 's2c', seq: session.serverSeq, payload });
  }
}

export function installE2EERoutes(app, { manager, getApiPort }) {
  app.post('/api/e2ee/handshake', async (req, res) => {
    try {
      const result = await manager.handshake({
        connectorId: req.body?.connectorId || req.headers['x-vibe-connector-id'] || '',
        clientPub: req.body?.clientPub,
      });
      res.set('Cache-Control', 'no-store').json(result);
    } catch (error) {
      res.status(error.status || 400).json({ code: error.code || 'E2EE_HANDSHAKE_FAILED', error: error.message || 'E2EE handshake failed' });
    }
  });

  app.post('/api/e2ee/rpc', async (req, res) => {
    try {
      const { session, payload } = await manager.decryptClientFrame(req.body);
      const method = String(payload.method || 'GET').toUpperCase();
      if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'].includes(method)) {
        return res.status(400).json({ code: 'E2EE_INVALID_METHOD', error: 'Unsupported method' });
      }
      const targetPath = safeInternalPath(payload.path);
      const apiPort = getApiPort();
      const headers = buildInternalHeaders(req, payload.headers, apiPort);
      const bodyBytes = typeof payload.bodyText === 'string'
        ? Buffer.from(payload.bodyText, 'utf8')
        : payload.bodyBase64
          ? Buffer.from(String(payload.bodyBase64), 'base64')
          : undefined;
      let cancelLocal = null;
      const onClose = () => { if (!res.writableEnded && cancelLocal) cancelLocal(); };
      res.once('close', onClose);
      let innerResponse;
      try {
        innerResponse = await dispatchLocalHttp({
          apiPort,
          method,
          path: targetPath,
          headers,
          bodyBytes,
          onAbort: (fn) => { cancelLocal = fn; },
        });
      } finally {
        res.off('close', onClose);
      }
      if (res.writableEnded) return;
      if (innerResponse.setCookie) res.setHeader('Set-Cookie', innerResponse.setCookie);
      const encrypted = await manager.encryptServerPayload(session, {
        status: innerResponse.status,
        headers: innerResponse.headers,
        bodyBase64: innerResponse.bodyBase64,
      });
      res.set('Cache-Control', 'no-store').type(E2EE_CONTENT_TYPE).json(encrypted);
    } catch (error) {
      if (res.writableEnded || error.code === 'CLIENT_CLOSED') return;
      const status = error.status || 400;
      res.status(status).json({ code: error.code || 'E2EE_RPC_FAILED', error: error.message || 'E2EE RPC failed' });
    }
  });

  app.post('/api/e2ee/stream', async (req, res) => {
    let decrypted;
    try {
      decrypted = await manager.decryptClientFrame(req.body);
    } catch (error) {
      return res.status(error.status || 400).json({ code: error.code || 'E2EE_STREAM_FAILED', error: error.message || 'E2EE stream failed' });
    }
    const { session, payload } = decrypted;
    let targetPath;
    try {
      targetPath = safeInternalPath(payload.path);
    } catch (error) {
      return res.status(error.status || 400).json({ code: error.code || 'E2EE_INVALID_PATH', error: error.message });
    }
    const apiPort = getApiPort();
    const headers = buildInternalHeaders(req, { accept: 'text/event-stream', ...(payload.headers || {}) }, apiPort);
    const upstream = http.request({ host: '127.0.0.1', port: apiPort, method: 'GET', path: targetPath, headers }, (upRes) => {
      if (upRes.statusCode !== 200) {
        res.status(upRes.statusCode || 502).end();
        upRes.resume();
        return;
      }
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders();
      let buffer = '';
      let chain = Promise.resolve();
      const emit = (data) => {
        chain = chain.then(async () => {
          if (res.writableEnded) return;
          const frame = await manager.encryptServerPayload(session, { data });
          if (!res.writableEnded) res.write(`data: ${JSON.stringify(frame)}\n\n`);
        }).catch(() => {
          if (!res.writableEnded) res.end();
        });
      };
      upRes.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        const blocks = buffer.split(/\r?\n\r?\n/);
        buffer = blocks.pop() || '';
        for (const block of blocks) {
          if (block.startsWith(':')) {
            if (!res.writableEnded) res.write(': ping\n\n');
            continue;
          }
          const data = block.split(/\r?\n/)
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5).trimStart())
            .join('\n');
          if (data) emit(data);
        }
      });
      upRes.on('end', () => { chain.finally(() => { if (!res.writableEnded) res.end(); }); });
      upRes.on('error', () => { if (!res.writableEnded) res.end(); });
    });
    upstream.on('error', () => {
      if (!res.headersSent) res.status(502).json({ code: 'E2EE_STREAM_UPSTREAM', error: 'Upstream SSE unavailable' });
      else if (!res.writableEnded) res.end();
    });
    res.on('close', () => { if (!res.writableEnded) upstream.destroy(); });
    upstream.end();
  });
}
