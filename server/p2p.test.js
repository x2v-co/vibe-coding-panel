import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { RTCPeerConnection as WeriftPC } from 'werift';
import { generateIdentityKeyPair } from './e2ee-protocol.js';
import { E2EESessionManager, installE2EERoutes } from './e2ee.js';
import { P2PManager, createChunkReassembler, installP2PRoutes, sendChunkedMessage } from './p2p.js';
import { createRelayServer } from './relay.js';
import { RelayConnector } from './relay-connector.js';

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

// Lightweight W3C browser RTCPeerConnection adapter backed by werift for Node E2E tests.
class BrowserRTCPeerConnectionAdapter {
  constructor(config) {
    this._pc = new WeriftPC({ iceServers: config?.iceServers || [] });
    this._listeners = new Map();
    this.oniceconnectionstatechange = null;
    this._pc.iceGatheringStateChange.subscribe(() => {
      for (const fn of this._listeners.get('icegatheringstatechange') || []) fn();
    });
    this._pc.iceConnectionStateChange.subscribe(() => {
      this.oniceconnectionstatechange?.();
    });
  }
  get iceGatheringState() { return this._pc.iceGatheringState; }
  get iceConnectionState() { return this._pc.iceConnectionState; }
  get localDescription() { return this._pc.localDescription; }
  addEventListener(name, fn) {
    if (!this._listeners.has(name)) this._listeners.set(name, new Set());
    this._listeners.get(name).add(fn);
  }
  removeEventListener(name, fn) { this._listeners.get(name)?.delete(fn); }
  createDataChannel(label, options) {
    const dc = this._pc.createDataChannel(label, options);
    const wrapper = {
      get readyState() { return dc.readyState; },
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
      send: (data) => dc.send(data),
      close: () => dc.close(),
    };
    dc.stateChanged.subscribe((state) => {
      if (state === 'open') wrapper.onopen?.();
      if (state === 'closed') wrapper.onclose?.();
    });
    dc.onMessage.subscribe((data) => {
      wrapper.onmessage?.({ data: typeof data === 'string' ? data : Buffer.from(data).toString('utf8') });
    });
    dc.error.subscribe((err) => wrapper.onerror?.(err));
    return wrapper;
  }
  createOffer() { return this._pc.createOffer(); }
  setLocalDescription(desc) { return this._pc.setLocalDescription(desc); }
  setRemoteDescription(desc) { return this._pc.setRemoteDescription(desc); }
  close() { return this._pc.close(); }
}

test('chunked framing splits and reassembles large payloads over 32 KiB', () => {
  const frames = [];
  const big = { id: 'big-1', t: 'rpc', payload: 'A'.repeat(110_000) };
  sendChunkedMessage((text) => frames.push(text), big);
  assert.ok(frames.length >= 4, `expected >= 4 chunks, got ${frames.length}`);
  const reassemble = createChunkReassembler();
  let result = null;
  for (const frame of frames) result = reassemble(frame);
  assert.deepEqual(result, big);
});

test('WebRTC DataChannel P2P upgrades in background, bypasses Relay for large RPC & SSE, and falls back to E2EE Relay on drop', async () => {
  const identity = await generateIdentityKeyPair();
  const e2eeManager = new E2EESessionManager({ identity });
  let localPort = 0;
  const p2pManager = new P2PManager({ e2eeManager, getApiPort: () => localPort, iceServers: [] });

  const localApp = express();
  localApp.use(express.json({ limit: '4mb', type: ['application/json', 'application/vnd.vibe-e2ee+json'] }));
  localApp.get('/api/health', (_req, res) => {
    res.json({ ok: true, paired: true, instanceId: 'boot-p2p-1', e2ee: e2eeManager.publicInfo() });
  });
  installE2EERoutes(localApp, { manager: e2eeManager, getApiPort: () => localPort });
  installP2PRoutes(localApp, { p2pManager });

  localApp.post('/api/echo', (req, res) => {
    assert.ok(req.headers['x-forwarded-for'], 'P2P request must preserve non-loopback header');
    res.json({ len: req.body.blob.length, prefix: req.body.blob.slice(0, 12) });
  });
  localApp.post('/api/desktop-controller/command', (_req, res) => {
    // Deliberately stall so we can simulate an abrupt P2P drop mid-flight.
    setTimeout(() => { if (!res.writableEnded) res.json({ ok: true }); }, 1500);
  });
  localApp.get('/api/jobs/p2p-job/events', (_req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.flushHeaders();
    res.write(`data: ${JSON.stringify({ type: 'delta', text: 'P2P_DIRECT_STREAM_OK' })}\n\n`);
    setTimeout(() => res.end(), 50);
  });

  const localServer = http.createServer(localApp);
  localPort = await listen(localServer);

  const relay = createRelayServer({ routing: true, regions: [] });
  const relayPort = await listen(relay.server);
  const relayOrigin = `http://127.0.0.1:${relayPort}`;

  const credential = randomBytes(48).toString('base64url');
  const connectorId = createHash('sha256').update(credential).digest('base64url');
  let connectorReady;
  const readyPromise = new Promise((resolve) => { connectorReady = resolve; });
  const connector = new RelayConnector({ origin: relayOrigin, connectorId, credential, apiPort: localPort, onReady: connectorReady });
  connector.connect();
  await readyPromise;

  const originalWindow = globalThis.window;
  const originalLocation = globalThis.location;
  const originalStorage = globalThis.localStorage;
  const originalRTC = globalThis.RTCPeerConnection;
  const originalIce = globalThis.__VIBE_P2P_ICE_SERVERS__;
  const storage = new Map();
  const realFetch = globalThis.fetch.bind(globalThis);
  let relayRpcCount = 0;

  globalThis.RTCPeerConnection = BrowserRTCPeerConnectionAdapter;
  globalThis.__VIBE_P2P_ICE_SERVERS__ = [];
  globalThis.location = {
    pathname: '/app',
    href: `${relayOrigin}/app?relay=${connectorId}&fp=${identity.fingerprint.shortCode}`,
    origin: relayOrigin,
  };
  globalThis.localStorage = { setItem: (k, v) => storage.set(k, v), getItem: (k) => storage.get(k) || null };
  globalThis.window = {
    EventSource: class {},
    fetch: async (input, init) => {
      const url = typeof input === 'string' && input.startsWith('/') ? `${relayOrigin}${input}` : String(input);
      if (url.endsWith('/relay/config')) {
        return new Response(JSON.stringify({ enabled: true, origins: [relayOrigin] }), { headers: { 'Content-Type': 'application/json' } });
      }
      if (new URL(url).pathname === '/api/e2ee/rpc') relayRpcCount += 1;
      return realFetch(url, init);
    },
  };

  try {
    const transport = await import(`../src/relay-transport.ts?p2p=${Date.now()}`);
    await transport.initializeRelayTransport();

    // Wait for background WebRTC upgrade to open.
    const deadline = Date.now() + 8000;
    while (globalThis.__VIBE_E2EE_STATE__.activeTransport !== 'p2p-e2ee' && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(globalThis.__VIBE_E2EE_STATE__.activeTransport, 'p2p-e2ee');
    assert.equal(globalThis.__VIBE_E2EE_STATE__.rtcState, 'open');
    assert.ok(['lan', 'nat'].includes(globalThis.__VIBE_E2EE_STATE__.rtcRoute));

    // Large 96 KiB JSON payload should go directly over P2P DataChannel without touching Relay.
    const rpcCountBeforeP2P = relayRpcCount;
    const bigBlob = 'P2P_PAYLOAD_' + 'Z'.repeat(96 * 1024);
    const p2pRes = await transport.apiFetch('/api/echo', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ blob: bigBlob }),
    });
    assert.equal(p2pRes.status, 200);
    assert.deepEqual(await p2pRes.json(), { len: bigBlob.length, prefix: 'P2P_PAYLOAD_' });
    assert.equal(relayRpcCount, rpcCountBeforeP2P, 'P2P RPC must bypass Relay completely');

    // SSE stream should also flow directly over P2P DataChannel.
    const sseMsg = await new Promise((resolve, reject) => {
      const es = new transport.RelayEventSource('/api/jobs/p2p-job/events');
      const timer = setTimeout(() => { es.close(); reject(new Error('P2P SSE timeout')); }, 5000);
      es.onmessage = (event) => {
        clearTimeout(timer);
        es.close();
        resolve(JSON.parse(event.data));
      };
    });
    assert.deepEqual(sseMsg, { type: 'delta', text: 'P2P_DIRECT_STREAM_OK' });
    assert.ok(globalThis.__VIBE_E2EE_STATE__.p2pFramesSent >= 2);
    assert.ok(globalThis.__VIBE_E2EE_STATE__.p2pFramesReceived >= 2);

    // Simulate abrupt UDP/network loss mid-flight on a noReplay controller command:
    // it must reject rather than replaying onto Relay, while subsequent calls fall back cleanly to E2EE Relay.
    const inFlightNoReplay = transport.apiFetch('/api/desktop-controller/command', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'send' }),
    }).then(() => null, (error) => error);
    await new Promise((r) => setTimeout(r, 80));
    await p2pManager.closeAll();
    const noReplayErr = await inFlightNoReplay;
    assert.ok(noReplayErr instanceof Error && /falling back to E2EE Relay|P2P/.test(noReplayErr.message));
    assert.equal(relayRpcCount, rpcCountBeforeP2P, 'noReplay controller command must NEVER auto-replay to Relay on P2P drop');

    const fallbackRes = await transport.apiFetch('/api/echo', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ blob: 'FALLBACK_OK_123' }),
    });
    assert.equal(fallbackRes.status, 200);
    assert.deepEqual(await fallbackRes.json(), { len: 15, prefix: 'FALLBACK_OK_' });
    assert.equal(globalThis.__VIBE_E2EE_STATE__.activeTransport, 'relay-e2ee');
    assert.ok(relayRpcCount > rpcCountBeforeP2P, 'Fallback RPC must route through E2EE Relay');
  } finally {
    await p2pManager.closeAll();
    connector.stop();
    relay.server.closeAllConnections?.();
    localServer.closeAllConnections?.();
    await new Promise((resolve) => relay.server.close(resolve));
    await new Promise((resolve) => localServer.close(resolve));
    if (originalWindow === undefined) delete globalThis.window; else globalThis.window = originalWindow;
    if (originalLocation === undefined) delete globalThis.location; else globalThis.location = originalLocation;
    if (originalStorage === undefined) delete globalThis.localStorage; else globalThis.localStorage = originalStorage;
    if (originalRTC === undefined) delete globalThis.RTCPeerConnection; else globalThis.RTCPeerConnection = originalRTC;
    if (originalIce === undefined) delete globalThis.__VIBE_P2P_ICE_SERVERS__; else globalThis.__VIBE_P2P_ICE_SERVERS__ = originalIce;
  }
});
