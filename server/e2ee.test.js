import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  E2EE_PROTOCOL,
  buildHandshakeTranscript,
  decryptFrame,
  deriveSessionKeys,
  encryptFrame,
  generateEphemeralKeyPair,
  generateIdentityKeyPair,
  signTranscript,
  verifyTranscript,
} from './e2ee-protocol.js';
import { E2EESessionManager, installE2EERoutes, loadOrCreateE2EEIdentity } from './e2ee.js';
import { createRelayServer } from './relay.js';
import { RelayConnector } from './relay-connector.js';

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

test('E2EE protocol: identity fingerprint, transcript signing, key derivation and AAD frame tamper detection', async () => {
  const identity = await generateIdentityKeyPair();
  assert.match(identity.fingerprint.shortCode, /^[23456789A-HJ-NP-Z]{4}-[23456789A-HJ-NP-Z]{4}$/);
  assert.match(identity.fingerprint.sha256, /^[0-9a-f]{64}$/);

  const clientEph = await generateEphemeralKeyPair();
  const serverEph = await generateEphemeralKeyPair();
  const transcript = buildHandshakeTranscript({
    connectorId: 'conn-1',
    sessionId: 'sid-1',
    clientPub: clientEph.publicKeyB64,
    serverPub: serverEph.publicKeyB64,
    identityPub: identity.publicKeyB64,
  });
  const sig = await signTranscript(identity.privateKey, transcript);
  const verified = await verifyTranscript(identity.publicKeyB64, transcript, sig);
  assert.equal(verified.ok, true);
  assert.equal(verified.fingerprint.sha256, identity.fingerprint.sha256);

  // Tampered transcript must fail signature verification.
  const tampered = buildHandshakeTranscript({
    connectorId: 'conn-evil',
    sessionId: 'sid-1',
    clientPub: clientEph.publicKeyB64,
    serverPub: serverEph.publicKeyB64,
    identityPub: identity.publicKeyB64,
  });
  assert.equal((await verifyTranscript(identity.publicKeyB64, tampered, sig)).ok, false);

  const clientKeys = await deriveSessionKeys(clientEph.privateKey, serverEph.publicKeyB64, transcript);
  const serverKeys = await deriveSessionKeys(serverEph.privateKey, clientEph.publicKeyB64, transcript);
  const frame = await encryptFrame(clientKeys.c2s, { sid: 'sid-1', dir: 'c2s', seq: 1, payload: { secret: 'hello-world' } });
  const decrypted = await decryptFrame(serverKeys.c2s, frame, { sid: 'sid-1', dir: 'c2s' });
  assert.deepEqual(decrypted, { secret: 'hello-world' });

  // Modifying seq breaks AAD authentication.
  await assert.rejects(decryptFrame(serverKeys.c2s, { ...frame, seq: 2 }, { sid: 'sid-1', dir: 'c2s' }));
  // Wrong direction key fails decryption.
  await assert.rejects(decryptFrame(serverKeys.s2c, frame, { sid: 'sid-1', dir: 'c2s' }));
});

test('E2EE identity persists to disk and rejects replayed frames', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'vibe-e2ee-test-'));
  try {
    const file = path.join(dir, 'e2ee-identity.json');
    const first = await loadOrCreateE2EEIdentity(file);
    const second = await loadOrCreateE2EEIdentity(file);
    assert.equal(first.fingerprint.sha256, second.fingerprint.sha256);
    assert.equal(first.publicKeyB64, second.publicKeyB64);

    const manager = new E2EESessionManager({ identity: first, maxSessions: 2 });
    const clientEph = await generateEphemeralKeyPair();
    const hs = await manager.handshake({ connectorId: 'c1', clientPub: clientEph.publicKeyB64 });
    const hs2 = await manager.handshake({ connectorId: 'c1', clientPub: clientEph.publicKeyB64 });
    // At exact capacity (2/2), getSession must not evict the oldest active session.
    assert.equal(manager.getSession(hs.sessionId).sessionId, hs.sessionId);
    assert.equal(manager.getSession(hs2.sessionId).sessionId, hs2.sessionId);
    const transcript = buildHandshakeTranscript({
      connectorId: 'c1',
      sessionId: hs.sessionId,
      clientPub: clientEph.publicKeyB64,
      serverPub: hs.serverPub,
      identityPub: hs.identityPub,
    });
    const keys = await deriveSessionKeys(clientEph.privateKey, hs.serverPub, transcript);
    const frame1 = await encryptFrame(keys.c2s, { sid: hs.sessionId, dir: 'c2s', seq: 1, payload: { path: '/api/jobs' } });
    const frame2 = await encryptFrame(keys.c2s, { sid: hs.sessionId, dir: 'c2s', seq: 2, payload: { path: '/api/health' } });
    // Out-of-order concurrent arrival (seq 2 before seq 1) must succeed within the sliding window.
    assert.deepEqual((await manager.decryptClientFrame(frame2)).payload, { path: '/api/health' });
    assert.deepEqual((await manager.decryptClientFrame(frame1)).payload, { path: '/api/jobs' });

    // Replaying either seq=1 or seq=2 must still fail with E2EE_REPLAY.
    await assert.rejects(manager.decryptClientFrame(frame1), (err) => err.code === 'E2EE_REPLAY' && err.status === 409);
    await assert.rejects(manager.decryptClientFrame(frame2), (err) => err.code === 'E2EE_REPLAY' && err.status === 409);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('End-to-end encrypted RPC and SSE through real Relay hides plaintext from Relay and enforces TOFU pinning', async () => {
  const secretPrompt = 'TOP_SECRET_PROMPT_42_NEVER_IN_RELAY';
  const secretEvent = 'TOP_SECRET_STREAM_CHUNK_99';
  const observedRelayBodies = [];
  const observedRelayPaths = [];

  const identity = await generateIdentityKeyPair();
  const manager = new E2EESessionManager({ identity });

  // Local Connector API server
  const localApp = express();
  localApp.use(express.json({ limit: '2mb', type: ['application/json', 'application/vnd.vibe-e2ee+json'] }));
  localApp.get('/api/health', (_req, res) => {
    res.json({ ok: true, paired: true, instanceId: 'boot-e2ee-1', e2ee: manager.publicInfo() });
  });
  let localPort = 0;
  installE2EERoutes(localApp, { manager, getApiPort: () => localPort });
  localApp.post('/api/secret-echo', (req, res) => {
    // Must not appear as loopback because internal dispatch sets x-forwarded-for.
    assert.ok(req.headers['x-forwarded-for'], 'internal E2EE dispatch must preserve non-loopback header');
    res.setHeader('Set-Cookie', 'vibe_panel_device=opaque-cookie-1; HttpOnly; Path=/');
    res.json({ echoed: req.body.prompt });
  });
  localApp.get('/api/jobs/j1/events', (_req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.flushHeaders();
    res.write(`data: ${JSON.stringify({ type: 'delta', text: secretEvent })}\n\n`);
    setTimeout(() => res.end(), 50);
  });
  const localServer = http.createServer(localApp);
  localPort = await listen(localServer);

  // Real Relay server
  const relay = createRelayServer({ routing: true, regions: [] });
  const relayPort = await listen(relay.server);
  const relayOrigin = `http://127.0.0.1:${relayPort}`;

  // Spy proxy in front of Relay to inspect wire traffic seen by Relay.
  const credential = randomBytes(48).toString('base64url');
  const connectorId = createHash('sha256').update(credential).digest('base64url');
  let connectorReady;
  const readyPromise = new Promise((resolve) => { connectorReady = resolve; });
  const connector = new RelayConnector({
    origin: relayOrigin,
    connectorId,
    credential,
    apiPort: localPort,
    onReady: connectorReady,
  });
  connector.connect();
  await readyPromise;

  const originalWindow = globalThis.window;
  const originalLocation = globalThis.location;
  const originalStorage = globalThis.localStorage;
  const storage = new Map();
  const realFetch = globalThis.fetch.bind(globalThis);

  globalThis.location = {
    pathname: '/app',
    href: `${relayOrigin}/app?relay=${connectorId}&fp=${identity.fingerprint.shortCode}`,
    origin: relayOrigin,
  };
  globalThis.localStorage = {
    setItem: (k, v) => storage.set(k, v),
    getItem: (k) => storage.get(k) || null,
  };
  globalThis.window = {
    EventSource: class {},
    fetch: async (input, init) => {
      const url = typeof input === 'string' && input.startsWith('/') ? `${relayOrigin}${input}` : String(input);
      if (url.endsWith('/relay/config')) {
        return new Response(JSON.stringify({ enabled: true, origins: [relayOrigin] }), {
          headers: { 'Content-Type': 'application/json' },
        });
      }
      observedRelayPaths.push(new URL(url).pathname);
      if (typeof init?.body === 'string') observedRelayBodies.push(init.body);
      return realFetch(url, init);
    },
  };

  try {
    const transport = await import(`../src/relay-transport.ts?e2ee=${Date.now()}`);
    await transport.initializeRelayTransport();

    const stateAfterInit = globalThis.__VIBE_E2EE_STATE__;
    assert.equal(stateAfterInit.protocol, E2EE_PROTOCOL);
    assert.equal(stateAfterInit.state, 'active');
    assert.equal(stateAfterInit.activeTransport, 'relay-e2ee');
    assert.equal(stateAfterInit.fingerprint.shortCode, identity.fingerprint.shortCode);
    assert.equal(stateAfterInit.pinned, true);

    // Encrypted RPC call
    const res = await transport.apiFetch('/api/secret-echo', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: secretPrompt }),
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.echoed, secretPrompt);

    // Relay never saw the real path or plaintext prompt.
    assert.equal(observedRelayPaths.includes('/api/secret-echo'), false);
    assert.equal(observedRelayPaths.includes('/api/e2ee/rpc'), true);
    assert.equal(observedRelayBodies.some((body) => body.includes(secretPrompt)), false);

    // Concurrent RPCs interleaved with an active encrypted SSE stream must never trip replay errors.
    const concurrentResults = await Promise.all([
      ...Array.from({ length: 5 }, (_, idx) => transport.apiFetch('/api/secret-echo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: `concurrent-${idx}-${'x'.repeat(2048)}` }),
      }).then((r) => r.json())),
      new Promise((resolve, reject) => {
        const es = new transport.RelayEventSource('/api/jobs/j1/events');
        const timer = setTimeout(() => { es.close(); reject(new Error('SSE timeout')); }, 5000);
        es.onmessage = (event) => {
          clearTimeout(timer);
          es.close();
          resolve(JSON.parse(event.data));
        };
      }),
    ]);
    assert.equal(concurrentResults.length, 6);
    assert.equal(concurrentResults[0].echoed.startsWith('concurrent-0-'), true);
    assert.deepEqual(concurrentResults[5], { type: 'delta', text: secretEvent });
    assert.equal(observedRelayPaths.includes('/api/jobs/j1/events'), false);
    assert.equal(observedRelayPaths.includes('/api/e2ee/stream'), true);

    const stateAfterTraffic = globalThis.__VIBE_E2EE_STATE__;
    assert.ok(stateAfterTraffic.framesEncrypted >= 7);
    assert.ok(stateAfterTraffic.framesDecrypted >= 7);

    // RelayEventSource must never downgrade to plaintext EventSource once pinned.
    let plaintextEventSourceConstructed = false;
    globalThis.window.EventSource = class {
      constructor() { plaintextEventSourceConstructed = true; }
      close() {}
    };

    // TOFU pinning: rotating server identity key must be rejected by a fresh transport load.
    const rotatedIdentity = await generateIdentityKeyPair();
    manager.identity = rotatedIdentity;
    globalThis.location.href = `${relayOrigin}/app?relay=${connectorId}`;
    const transport2 = await import(`../src/relay-transport.ts?e2ee-pin=${Date.now()}`);
    await transport2.initializeRelayTransport();
    await assert.rejects(
      transport2.apiFetch('/api/secret-echo', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }),
      /公钥发生变化/,
    );
    const sseError = await new Promise((resolve) => {
      const es = new transport2.RelayEventSource('/api/jobs/j1/events');
      es.onerror = () => { es.close(); resolve(true); };
    });
    assert.equal(sseError, true);
    assert.equal(plaintextEventSourceConstructed, false);
  } finally {
    connector.stop();
    relay.server.closeAllConnections?.();
    localServer.closeAllConnections?.();
    await new Promise((resolve) => relay.server.close(resolve));
    await new Promise((resolve) => localServer.close(resolve));
    if (originalWindow === undefined) delete globalThis.window; else globalThis.window = originalWindow;
    if (originalLocation === undefined) delete globalThis.location; else globalThis.location = originalLocation;
    if (originalStorage === undefined) delete globalThis.localStorage; else globalThis.localStorage = originalStorage;
  }
});
