// Keep the page (and its PWA storage) on one origin while moving only API
// traffic. Authentication uses host-only HttpOnly cookies on each Relay.
// When the Connector advertises E2EE (vibe-e2ee-v1), all API payloads and SSE
// streams are end-to-end encrypted with ECDH P-256 + ECDSA P-256 + AES-256-GCM.
const nativeFetch = window.fetch.bind(window);
const nativeEventSource = window.EventSource;
const routeEvents = new EventTarget();
const E2EE_PROTOCOL = 'vibe-e2ee-v1';
const E2EE_VERSION = 1;
const E2EE_REPLAY_WINDOW = 256;
const P2P_CHUNK_SIZE = 32 * 1024;
const P2P_MAX_CHUNKS = 640;
const P2P_DEFAULT_ICE_SERVERS = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' },
];
const E2EE_BYPASS_PATHS = new Set(['/api/health', '/api/e2ee/handshake', '/api/relay-tickets', '/api/relay-authorize']);
const P2P_RELAY_ONLY_PATHS = new Set(['/api/pair', '/api/p2p/offer']);
const FINGERPRINT_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
let origins = [];
let active = '';
let connector = '';
let instanceId = '';
let expectedFingerprint = '';
let connectorSupportsE2EE = false;
let connectorSupportsP2P = false;
let selecting;
let handshaking;
let e2eeSession = null;
let activeP2P = null;
let p2pUpgrading;
let p2pRetryAfter = 0;
let provisioning = false;
let lastProvision = 0;
const e2eeState = {
    protocol: E2EE_PROTOCOL,
    state: 'idle',
    activeTransport: 'direct',
    rtcState: 'idle',
    rtcRoute: '',
    connectorId: '',
    sessionId: '',
    fingerprint: null,
    pinned: false,
    keyExchange: 'ECDH-P256',
    signature: 'ECDSA-P256',
    cipher: 'AES-256-GCM',
    framesEncrypted: 0,
    framesDecrypted: 0,
    p2pFramesSent: 0,
    p2pFramesReceived: 0,
    error: '',
};
function publishE2EEState() {
    try {
        globalThis.__VIBE_E2EE_STATE__ = Object.freeze({
            ...e2eeState,
            fingerprint: e2eeState.fingerprint ? Object.freeze({ ...e2eeState.fingerprint }) : null,
        });
    }
    catch { /* Non-browser test hosts may freeze globalThis. */ }
}
publishE2EEState();
function remember(key, value) {
    try {
        if (value !== undefined)
            localStorage.setItem(key, value);
        return localStorage.getItem(key) || '';
    }
    catch {
        return '';
    }
}
function normalizeFingerprint(value) {
    const clean = String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    return clean.length === 8 ? `${clean.slice(0, 4)}-${clean.slice(4)}` : '';
}
function toBase64Url(bytes) {
    let binary = '';
    for (let i = 0; i < bytes.length; i += 1)
        binary += String.fromCharCode(bytes[i]);
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}
function fromBase64Url(value) {
    const text = String(value || '');
    const padded = text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1)
        bytes[i] = binary.charCodeAt(i);
    return bytes;
}
function toBase64(bytes) {
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
        binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
}
function fromBase64(value) {
    if (!value)
        return new Uint8Array(0);
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1)
        bytes[i] = binary.charCodeAt(i);
    return bytes;
}
async function computeFingerprint(spki) {
    const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', spki));
    const sha256 = Array.from(digest, b => b.toString(16).padStart(2, '0')).join('');
    let bits = 0;
    let bitCount = 0;
    let chars = '';
    for (let i = 0; i < 5; i += 1) {
        bits = (bits << 8) | digest[i];
        bitCount += 8;
        while (bitCount >= 5) {
            bitCount -= 5;
            chars += FINGERPRINT_ALPHABET[(bits >> bitCount) & 31];
        }
    }
    return { shortCode: `${chars.slice(0, 4)}-${chars.slice(4)}`, sha256 };
}
function frameAad(sid, dir, seq) {
    return textEncoder.encode(`${E2EE_PROTOCOL}:${sid}:${dir}:${seq}`);
}
async function encryptFrame(session, payload) {
    session.clientSeq += 1;
    const seq = session.clientSeq;
    const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
    const ct = await globalThis.crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: frameAad(session.sessionId, 'c2s', seq) }, session.c2s, textEncoder.encode(JSON.stringify(payload)));
    e2eeState.framesEncrypted += 1;
    publishE2EEState();
    return { v: E2EE_VERSION, sid: session.sessionId, dir: 'c2s', seq, iv: toBase64Url(iv), ct: toBase64Url(new Uint8Array(ct)) };
}
async function decryptFrame(session, frame) {
    if (!frame || frame.v !== E2EE_VERSION || frame.sid !== session.sessionId || frame.dir !== 's2c') {
        throw new Error('加密响应帧无效，连接已中止');
    }
    const seq = Number(frame.seq);
    const minAccepted = session.serverMaxSeq - E2EE_REPLAY_WINDOW + 1;
    if (!Number.isInteger(seq) || seq < 1 || seq < minAccepted || session.serverSeen.has(seq)) {
        throw new Error('检测到重放或过期加密帧，连接已中止');
    }
    const plaintext = await globalThis.crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromBase64Url(String(frame.iv || '')), additionalData: frameAad(session.sessionId, 's2c', seq) }, session.s2c, fromBase64Url(String(frame.ct || '')));
    session.serverSeen.add(seq);
    if (seq > session.serverMaxSeq) {
        session.serverMaxSeq = seq;
        const floor = session.serverMaxSeq - E2EE_REPLAY_WINDOW + 1;
        for (const seenSeq of session.serverSeen) {
            if (seenSeq < floor)
                session.serverSeen.delete(seenSeq);
        }
    }
    e2eeState.framesDecrypted += 1;
    publishE2EEState();
    return JSON.parse(textDecoder.decode(plaintext));
}
function headersFor(init) {
    const headers = new Headers(init?.headers);
    headers.set('X-Vibe-Connector-Id', connector);
    return headers;
}
function raw(origin, path, init = {}) {
    return nativeFetch(`${origin}${path}`, { ...init, credentials: 'include', cache: 'no-store', headers: headersFor(init), signal: init.signal || AbortSignal.timeout(15000) });
}
async function performHandshake(origin) {
    const subtle = globalThis.crypto?.subtle;
    if (!subtle)
        throw new Error('当前浏览器不支持 WebCrypto 端到端加密');
    const ephemeral = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    const clientPub = toBase64Url(new Uint8Array(await subtle.exportKey('raw', ephemeral.publicKey)));
    const response = await raw(origin, '/api/e2ee/handshake', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ version: E2EE_VERSION, connectorId: connector, clientPub }),
        signal: AbortSignal.timeout(8000),
    });
    if (!response.ok)
        throw new Error(`端到端加密握手失败（HTTP ${response.status}）`);
    const data = await response.json();
    if (data.version !== E2EE_VERSION || !data.sessionId || !data.serverPub || !data.identityPub || !data.signature) {
        throw new Error('端到端加密握手响应格式无效');
    }
    const transcript = textEncoder.encode([E2EE_PROTOCOL, connector, data.sessionId, clientPub, data.serverPub, data.identityPub].join('\n'));
    const spki = fromBase64Url(data.identityPub);
    const identityKey = await subtle.importKey('spki', spki, { name: 'ECDSA', namedCurve: 'P-256' }, true, ['verify']);
    const verified = await subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, identityKey, fromBase64Url(data.signature), transcript);
    if (!verified)
        throw new Error('电脑身份签名校验失败，已阻断连接以防止中间人攻击');
    const fingerprint = await computeFingerprint(spki);
    if (expectedFingerprint && fingerprint.shortCode !== expectedFingerprint) {
        throw new Error(`设备安全指纹不匹配（预期 ${expectedFingerprint}，实得 ${fingerprint.shortCode}），已阻断连接`);
    }
    const pinKey = `vibe-e2ee-pin:${connector}`;
    const pinnedSha256 = remember(pinKey);
    if (pinnedSha256 && pinnedSha256 !== fingerprint.sha256) {
        throw new Error('该电脑的端到端加密公钥发生变化，已阻断连接；若已重装 Connector 请清除浏览器站点数据后重新扫码');
    }
    if (!pinnedSha256)
        remember(pinKey, fingerprint.sha256);
    const peerKey = await subtle.importKey('raw', fromBase64Url(data.serverPub), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
    const sharedBits = await subtle.deriveBits({ name: 'ECDH', public: peerKey }, ephemeral.privateKey, 256);
    const hkdfKey = await subtle.importKey('raw', sharedBits, 'HKDF', false, ['deriveKey']);
    const salt = new Uint8Array(await subtle.digest('SHA-256', transcript));
    const c2s = await subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info: textEncoder.encode(`${E2EE_PROTOCOL}:c2s`) }, hkdfKey, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const s2c = await subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info: textEncoder.encode(`${E2EE_PROTOCOL}:s2c`) }, hkdfKey, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const session = { origin, sessionId: data.sessionId, c2s, s2c, clientSeq: 0, serverMaxSeq: 0, serverSeen: new Set(), fingerprint };
    if (activeP2P && activeP2P.sessionId !== session.sessionId)
        activeP2P.close('idle');
    e2eeSession = session;
    e2eeState.state = 'active';
    e2eeState.activeTransport = activeP2P?.isOpen() ? 'p2p-e2ee' : 'relay-e2ee';
    e2eeState.connectorId = connector;
    e2eeState.sessionId = session.sessionId;
    e2eeState.fingerprint = fingerprint;
    e2eeState.pinned = true;
    e2eeState.error = '';
    publishE2EEState();
    if (connectorSupportsP2P)
        void maybeUpgradeP2P(origin, session);
    return session;
}
async function ensureE2EESession(origin, forceRenew = false) {
    if (!connector)
        return null;
    const pinnedSha256 = remember(`vibe-e2ee-pin:${connector}`);
    if (!connectorSupportsE2EE) {
        if (pinnedSha256 || expectedFingerprint) {
            e2eeState.state = 'error';
            e2eeState.error = '该电脑此前已启用端到端加密，拒绝降级为明文中继';
            publishE2EEState();
            throw new Error(e2eeState.error);
        }
        e2eeState.state = 'legacy';
        e2eeState.activeTransport = 'relay-legacy';
        e2eeState.connectorId = connector;
        publishE2EEState();
        return null;
    }
    if (!forceRenew && e2eeSession && e2eeSession.origin === origin)
        return e2eeSession;
    if (forceRenew)
        e2eeSession = null;
    if (handshaking)
        return handshaking;
    handshaking = performHandshake(origin).catch((error) => {
        e2eeSession = null;
        e2eeState.state = 'error';
        e2eeState.error = error instanceof Error ? error.message : String(error);
        publishE2EEState();
        throw error;
    });
    try {
        return await handshaking;
    }
    finally {
        handshaking = undefined;
    }
}
function resolveClientIceServers() {
    const custom = globalThis.__VIBE_P2P_ICE_SERVERS__;
    if (Array.isArray(custom))
        return custom;
    return P2P_DEFAULT_ICE_SERVERS;
}
function detectRtcRoute(sdp) {
    if (/typ relay\b/.test(sdp))
        return 'relay';
    if (/typ srflx\b/.test(sdp))
        return 'nat';
    return 'lan';
}
function sendP2PChunked(channel, msg) {
    const serialized = JSON.stringify(msg);
    if (serialized.length <= P2P_CHUNK_SIZE) {
        channel.send(serialized);
        return;
    }
    const id = String(msg.id || `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    const total = Math.ceil(serialized.length / P2P_CHUNK_SIZE);
    for (let idx = 0; idx < total; idx += 1) {
        channel.send(JSON.stringify({ t: 'chunk', id, idx, total, data: serialized.slice(idx * P2P_CHUNK_SIZE, (idx + 1) * P2P_CHUNK_SIZE) }));
    }
}
function waitForClientIceGathering(pc, timeoutMs = 2500) {
    if (pc.iceGatheringState === 'complete')
        return Promise.resolve();
    return new Promise((resolve) => {
        let settled = false;
        const finish = () => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            pc.removeEventListener?.('icegatheringstatechange', onChange);
            resolve();
        };
        const onChange = () => { if (pc.iceGatheringState === 'complete')
            finish(); };
        const timer = setTimeout(finish, timeoutMs);
        pc.addEventListener?.('icegatheringstatechange', onChange);
    });
}
function createP2PConnection(sessionId, pc, channel) {
    const pendingRpcs = new Map();
    const activeSses = new Map();
    const chunkBuckets = new Map();
    let closed = false;
    let seqId = 0;
    let awaitingPong;
    const failAll = (reason) => {
        if (closed)
            return;
        closed = true;
        clearInterval(pingTimer);
        clearTimeout(awaitingPong);
        if (activeP2P === conn)
            activeP2P = null;
        if (reason === 'fallback') {
            p2pRetryAfter = Date.now() + 30000;
            e2eeState.rtcState = 'fallback';
            e2eeState.rtcRoute = '';
            if (e2eeState.state === 'active')
                e2eeState.activeTransport = 'relay-e2ee';
            publishE2EEState();
        }
        const err = Object.assign(new Error('WebRTC P2P disconnected; falling back to E2EE Relay'), { p2pFallback: true });
        for (const entry of pendingRpcs.values())
            entry.reject(err);
        pendingRpcs.clear();
        for (const handlers of activeSses.values())
            handlers.onError();
        activeSses.clear();
        chunkBuckets.clear();
        try {
            channel.close();
        }
        catch { /* ignore */ }
        try {
            pc.close();
        }
        catch { /* ignore */ }
    };
    const pingTimer = setInterval(() => {
        if (closed || channel.readyState !== 'open')
            return;
        try {
            sendP2PChunked(channel, { t: 'ping', ts: Date.now() });
            clearTimeout(awaitingPong);
            awaitingPong = setTimeout(() => failAll('fallback'), 4000);
        }
        catch {
            failAll('fallback');
        }
    }, 8000);
    if (typeof pingTimer.unref === 'function') {
        pingTimer.unref();
    }
    const handleMessage = (raw) => {
        let msg = null;
        try {
            const text = typeof raw === 'string' ? raw : raw instanceof ArrayBuffer ? textDecoder.decode(new Uint8Array(raw)) : String(raw);
            const parsed = JSON.parse(text);
            if (parsed.t === 'chunk') {
                const id = String(parsed.id || '');
                const idx = Number(parsed.idx);
                const total = Number(parsed.total);
                const data = parsed.data;
                if (!id || !Number.isInteger(idx) || !Number.isInteger(total) || total < 1 || total > P2P_MAX_CHUNKS || idx < 0 || idx >= total || typeof data !== 'string')
                    return;
                let bucket = chunkBuckets.get(id);
                if (!bucket) {
                    if (chunkBuckets.size >= 32) {
                        const oldest = chunkBuckets.keys().next().value;
                        if (oldest)
                            chunkBuckets.delete(oldest);
                    }
                    bucket = { total, parts: new Array(total), received: 0 };
                    chunkBuckets.set(id, bucket);
                }
                if (bucket.parts[idx] === undefined) {
                    bucket.parts[idx] = data;
                    bucket.received += 1;
                }
                if (bucket.received < bucket.total)
                    return;
                chunkBuckets.delete(id);
                msg = JSON.parse(bucket.parts.join(''));
            }
            else {
                msg = parsed;
            }
        }
        catch {
            return;
        }
        if (!msg)
            return;
        e2eeState.p2pFramesReceived += 1;
        publishE2EEState();
        if (msg.t === 'pong') {
            clearTimeout(awaitingPong);
            return;
        }
        const id = String(msg.id || '');
        if (msg.t === 'rpc-res') {
            const pending = pendingRpcs.get(id);
            if (!pending)
                return;
            pendingRpcs.delete(id);
            pending.resolve(msg.frame);
        }
        else if (msg.t === 'rpc-err') {
            const pending = pendingRpcs.get(id);
            if (!pending)
                return;
            pendingRpcs.delete(id);
            const error = Object.assign(new Error(String(msg.error || 'P2P RPC failed')), {
                status: Number(msg.status || 400),
                code: String(msg.code || 'E2EE_RPC_FAILED'),
            });
            pending.reject(error);
        }
        else if (msg.t === 'sse-frame') {
            activeSses.get(id)?.onFrame(msg.frame);
        }
        else if (msg.t === 'sse-end') {
            const sse = activeSses.get(id);
            activeSses.delete(id);
            sse?.onEnd();
        }
        else if (msg.t === 'sse-err') {
            const sse = activeSses.get(id);
            activeSses.delete(id);
            sse?.onError();
        }
    };
    channel.onmessage = (event) => handleMessage(event.data);
    channel.onclose = () => failAll('fallback');
    channel.onerror = () => failAll('fallback');
    pc.oniceconnectionstatechange = () => {
        if (['failed', 'disconnected', 'closed'].includes(pc.iceConnectionState))
            failAll('fallback');
    };
    const conn = {
        sessionId,
        pc,
        channel,
        isOpen: () => !closed && channel.readyState === 'open',
        sendRpc: (frame, signal) => new Promise((resolve, reject) => {
            if (closed || channel.readyState !== 'open') {
                reject(Object.assign(new Error('P2P channel not open'), { p2pFallback: true }));
                return;
            }
            const id = `r-${++seqId}`;
            const onAbort = () => {
                pendingRpcs.delete(id);
                reject(signal.reason || new DOMException('Aborted', 'AbortError'));
            };
            if (signal.aborted) {
                onAbort();
                return;
            }
            signal.addEventListener('abort', onAbort, { once: true });
            pendingRpcs.set(id, {
                resolve: (resFrame) => { signal.removeEventListener('abort', onAbort); resolve(resFrame); },
                reject: (err) => { signal.removeEventListener('abort', onAbort); reject(err); },
            });
            try {
                sendP2PChunked(channel, { t: 'rpc', id, frame });
                e2eeState.p2pFramesSent += 1;
                publishE2EEState();
            }
            catch {
                pendingRpcs.delete(id);
                signal.removeEventListener('abort', onAbort);
                failAll('fallback');
                reject(Object.assign(new Error('P2P send failed'), { p2pFallback: true }));
            }
        }),
        openSse: (frame, handlers) => {
            const id = `s-${++seqId}`;
            if (closed || channel.readyState !== 'open') {
                queueMicrotask(() => handlers.onError());
                return () => { };
            }
            activeSses.set(id, handlers);
            try {
                sendP2PChunked(channel, { t: 'sse-open', id, frame });
                e2eeState.p2pFramesSent += 1;
                publishE2EEState();
            }
            catch {
                activeSses.delete(id);
                failAll('fallback');
                queueMicrotask(() => handlers.onError());
                return () => { };
            }
            return () => {
                if (!activeSses.delete(id))
                    return;
                if (!closed && channel.readyState === 'open') {
                    try {
                        sendP2PChunked(channel, { t: 'sse-close', id });
                    }
                    catch { /* ignore */ }
                }
            };
        },
        close: (reason = 'idle') => failAll(reason),
    };
    return conn;
}
async function maybeUpgradeP2P(origin, session) {
    if (!connectorSupportsP2P || Date.now() < p2pRetryAfter)
        return null;
    if (typeof globalThis.RTCPeerConnection !== 'function') {
        e2eeState.rtcState = 'unavailable';
        publishE2EEState();
        return null;
    }
    if (activeP2P?.isOpen() && activeP2P.sessionId === session.sessionId)
        return activeP2P;
    if (p2pUpgrading)
        return p2pUpgrading;
    p2pUpgrading = (async () => {
        e2eeState.rtcState = 'connecting';
        publishE2EEState();
        const pc = new globalThis.RTCPeerConnection({ iceServers: resolveClientIceServers() });
        try {
            const channel = pc.createDataChannel('vibe-p2p', { ordered: true });
            const opened = new Promise((resolve, reject) => {
                const timer = setTimeout(() => reject(new Error('WebRTC DataChannel timeout')), 6000);
                channel.onopen = () => { clearTimeout(timer); resolve(); };
                channel.onerror = () => { clearTimeout(timer); reject(new Error('WebRTC DataChannel error')); };
                channel.onclose = () => { clearTimeout(timer); reject(new Error('WebRTC DataChannel closed')); };
            });
            const offer = await pc.createOffer();
            await pc.setLocalDescription(offer);
            await waitForClientIceGathering(pc, 2500);
            const localSdp = pc.localDescription?.sdp || offer.sdp || '';
            const answerRes = await sendEncryptedRpc(origin, '/api/p2p/offer', 'POST', new Headers({ 'Content-Type': 'application/json' }), { bodyText: JSON.stringify({ sessionId: session.sessionId, sdp: localSdp }) }, AbortSignal.timeout(8000), false, true);
            if (!answerRes.ok)
                throw new Error(`P2P offer rejected (${answerRes.status})`);
            const answer = await answerRes.json();
            if (!answer?.sdp)
                throw new Error('Invalid P2P answer SDP');
            await pc.setRemoteDescription({ type: 'answer', sdp: answer.sdp });
            await opened;
            const conn = createP2PConnection(session.sessionId, pc, channel);
            activeP2P?.close('idle');
            activeP2P = conn;
            e2eeState.rtcState = 'open';
            e2eeState.rtcRoute = detectRtcRoute(answer.sdp);
            e2eeState.activeTransport = 'p2p-e2ee';
            publishE2EEState();
            return conn;
        }
        catch {
            try {
                pc.close();
            }
            catch { /* ignore */ }
            p2pRetryAfter = Date.now() + 30000;
            e2eeState.rtcState = 'fallback';
            e2eeState.rtcRoute = '';
            if (e2eeState.state === 'active')
                e2eeState.activeTransport = 'relay-e2ee';
            publishE2EEState();
            return null;
        }
    })();
    try {
        return await p2pUpgrading;
    }
    finally {
        p2pUpgrading = undefined;
    }
}
function shouldUseE2EE() {
    return connectorSupportsE2EE || Boolean(remember(`vibe-e2ee-pin:${connector}`)) || Boolean(expectedFingerprint);
}
async function encodeRequestBody(body) {
    if (body == null)
        return {};
    if (typeof body === 'string')
        return { bodyText: body };
    if (body instanceof URLSearchParams)
        return { bodyText: body.toString() };
    if (body instanceof Uint8Array)
        return { bodyBase64: toBase64(body) };
    if (body instanceof ArrayBuffer)
        return { bodyBase64: toBase64(new Uint8Array(body)) };
    if (ArrayBuffer.isView(body))
        return { bodyBase64: toBase64(new Uint8Array(body.buffer, body.byteOffset, body.byteLength)) };
    if (typeof Blob !== 'undefined' && body instanceof Blob)
        return { bodyBase64: toBase64(new Uint8Array(await body.arrayBuffer())) };
    return { bodyText: String(body) };
}
function serializeHeaders(headers) {
    const result = {};
    headers.forEach((value, key) => {
        if (key.toLowerCase() === 'x-vibe-connector-id')
            return;
        result[key] = value;
    });
    return result;
}
async function choose(exclude = '') {
    if (selecting)
        return selecting;
    selecting = (async () => {
        const candidates = await Promise.all(origins.filter(origin => origin !== exclude).map(async (origin) => {
            const started = performance.now();
            try {
                const response = await raw(origin, '/api/health', { signal: AbortSignal.timeout(4000) });
                if (!response.ok)
                    return null;
                const health = await response.json();
                if (!health.ok)
                    return null;
                return {
                    origin,
                    elapsed: performance.now() - started,
                    paired: health.paired === true,
                    instanceId: String(health.instanceId || ''),
                    e2eeEnabled: health.e2ee?.enabled === true,
                    p2pEnabled: health.e2ee?.p2p === true,
                };
            }
            catch {
                return null;
            }
        }));
        const valid = candidates.filter(item => item !== null);
        // Prefer an already-authorized node after a previous pairing. Latency only
        // breaks ties; we do not bounce between nodes on every API request.
        valid.sort((a, b) => Number(b.paired) - Number(a.paired) || a.elapsed - b.elapsed);
        const chosen = valid[0];
        if (!chosen)
            return false;
        const changed = active !== chosen.origin;
        active = chosen.origin;
        instanceId = chosen.instanceId;
        connectorSupportsE2EE = chosen.e2eeEnabled;
        connectorSupportsP2P = chosen.p2pEnabled;
        if (changed) {
            e2eeSession = null;
            activeP2P?.close('idle');
        }
        remember(`vibe-relay-node:${connector}`, active);
        if (changed)
            routeEvents.dispatchEvent(new Event('change'));
        return true;
    })();
    try {
        return await selecting;
    }
    finally {
        selecting = undefined;
    }
}
async function provision() {
    if (!active || provisioning || Date.now() - lastProvision < 30000)
        return;
    provisioning = true;
    lastProvision = Date.now();
    try {
        const response = await raw(active, '/api/relay-tickets', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
        if (!response.ok)
            return;
        const payload = await response.json();
        await Promise.allSettled((payload.tickets || []).filter((item) => origins.includes(item.origin)).map((item) => raw(item.origin, '/api/relay-authorize', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ticket: item.ticket }) })));
    }
    catch { /* The active node stays usable while a standby is unavailable. */ }
    finally {
        provisioning = false;
    }
}
export async function initializeRelayTransport() {
    if (!['/', '/app', '/api/desktop-controller/view', '/controller.html'].includes(location.pathname))
        return;
    try {
        const response = await nativeFetch('/relay/config', { cache: 'no-store', signal: AbortSignal.timeout(3000) });
        const config = await response.json();
        if (!config.enabled)
            return;
        const params = new URL(location.href).searchParams;
        const query = params.get('relay') || '';
        connector = query || remember('vibe-relay-connector');
        if (!/^[A-Za-z0-9_-]{43}$/.test(connector)) {
            connector = '';
            return;
        }
        remember('vibe-relay-connector', connector);
        expectedFingerprint = normalizeFingerprint(params.get('fp') || '');
        origins = config.origins.filter((origin) => {
            try {
                const url = new URL(origin);
                return url.origin === origin && (url.protocol === 'https:' || ['localhost', '127.0.0.1'].includes(url.hostname));
            }
            catch {
                return false;
            }
        }).slice(0, 4);
        if (!origins.length) {
            connector = '';
            return;
        }
        active = remember(`vibe-relay-node:${connector}`);
        if (!origins.includes(active))
            active = origins[0];
        const ok = await choose();
        if (ok && connectorSupportsE2EE) {
            try {
                await ensureE2EESession(active);
            }
            catch { /* Surfaced on first API call with clear guidance. */ }
        }
        else if (ok) {
            e2eeState.state = 'legacy';
            e2eeState.activeTransport = 'relay-legacy';
            e2eeState.connectorId = connector;
            publishE2EEState();
        }
    }
    catch { /* Legacy Relay and direct/local servers retain their old behavior. */ }
}
function buildResponseFromDecrypted(decrypted) {
    const responseHeaders = new Headers();
    for (const [k, v] of Object.entries(decrypted.headers || {})) {
        if (Array.isArray(v)) {
            for (const item of v)
                responseHeaders.append(k, String(item));
        }
        else if (v !== undefined) {
            responseHeaders.set(k, String(v));
        }
    }
    const status = Number(decrypted.status || 200);
    const bodyBytes = [204, 205, 304].includes(status) ? null : fromBase64(String(decrypted.bodyBase64 || ''));
    return new Response(bodyBytes, { status, headers: responseHeaders });
}
async function sendEncryptedRpc(origin, input, method, headers, encodedBody, signal, forceRenew = false, forceRelay = false, allowP2PFallbackReplay = true) {
    const session = await ensureE2EESession(origin, forceRenew);
    if (!session)
        throw new Error('E2EE session unavailable');
    const pathname = input.split('?')[0];
    if (!forceRelay && !P2P_RELAY_ONLY_PATHS.has(pathname) && activeP2P?.isOpen() && activeP2P.sessionId === session.sessionId) {
        try {
            const p2pFrame = await encryptFrame(session, {
                method,
                path: input,
                headers: serializeHeaders(headers),
                ...encodedBody,
            });
            const encryptedResponse = await activeP2P.sendRpc(p2pFrame, signal);
            const decrypted = await decryptFrame(session, encryptedResponse);
            return buildResponseFromDecrypted(decrypted);
        }
        catch (error) {
            const err = error;
            if (err?.status === 410 && err?.code === 'E2EE_SESSION_EXPIRED' && !forceRenew) {
                return sendEncryptedRpc(origin, input, method, headers, encodedBody, signal, true, true, allowP2PFallbackReplay);
            }
            if (!err?.p2pFallback || !allowP2PFallbackReplay)
                throw error;
            // Seamless fallback to E2EE Relay on WebRTC drop or UDP blackhole.
        }
    }
    else if (!forceRelay && connectorSupportsP2P && !activeP2P?.isOpen()) {
        void maybeUpgradeP2P(origin, session);
    }
    const frame = await encryptFrame(session, {
        method,
        path: input,
        headers: serializeHeaders(headers),
        ...encodedBody,
    });
    const outerHeaders = new Headers({
        'Content-Type': 'application/json',
        'X-Vibe-E2EE-Session': session.sessionId,
    });
    const reqId = headers.get('X-Vibe-Request-Id');
    const instId = headers.get('X-Vibe-Instance-Id');
    if (reqId)
        outerHeaders.set('X-Vibe-Request-Id', reqId);
    if (instId)
        outerHeaders.set('X-Vibe-Instance-Id', instId);
    const outer = await raw(origin, '/api/e2ee/rpc', {
        method: 'POST',
        headers: outerHeaders,
        body: JSON.stringify(frame),
        signal,
    });
    if (outer.status === 410 && !forceRenew) {
        const errPayload = await outer.clone().json().catch(() => null);
        if (errPayload?.code === 'E2EE_SESSION_EXPIRED') {
            return sendEncryptedRpc(origin, input, method, headers, encodedBody, signal, true, forceRelay);
        }
    }
    const contentType = outer.headers.get('content-type') || '';
    if (!outer.ok || !contentType.includes('application/vnd.vibe-e2ee+json')) {
        return outer;
    }
    const encryptedResponse = await outer.json();
    const decrypted = await decryptFrame(session, encryptedResponse);
    return buildResponseFromDecrypted(decrypted);
}
export async function apiFetch(input, init = {}) {
    if (!active || !input.startsWith('/api/'))
        return nativeFetch(input, init);
    const method = (init.method || 'GET').toUpperCase();
    const mutation = !['GET', 'HEAD'].includes(method);
    const controllerPage = ['/api/desktop-controller/view', '/controller.html'].includes(location.pathname);
    const noReplay = ['/api/pair', '/api/relay-tickets', '/api/relay-authorize', '/api/pairing-codes'].includes(input) || input.startsWith('/api/desktop-controller/') || controllerPage;
    const requestHeaders = headersFor(init);
    const originalInstance = instanceId;
    if (mutation && !noReplay && instanceId) {
        requestHeaders.set('X-Vibe-Request-Id', crypto.randomUUID());
        requestHeaders.set('X-Vibe-Instance-Id', instanceId);
    }
    // Fail a stalled health/job poll before the UI monitor's 10s cancellation,
    // leaving time to select a standby. Otherwise a blackholed node would keep
    // being retried forever because every caller abort looked like navigation.
    const timeout = mutation ? 180000 : input === '/api/desktop-controller/status' ? 3000 : input === '/api/jobs' || input === '/api/health' ? 6000 : 15000;
    const requestSignal = () => init.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout);
    const options = { ...init, headers: requestHeaders, signal: requestSignal() };
    const pathname = input.split('?')[0];
    const shouldEncrypt = !E2EE_BYPASS_PATHS.has(pathname) && shouldUseE2EE();
    const encodedBody = shouldEncrypt ? await encodeRequestBody(init.body) : {};
    const execute = (origin) => shouldEncrypt
        ? sendEncryptedRpc(origin, input, method, requestHeaders, encodedBody, requestSignal(), false, false, !mutation || !noReplay)
        : raw(origin, input, { ...options, signal: requestSignal() });
    let response;
    let failure;
    const previous = active;
    try {
        response = await execute(previous);
    }
    catch (error) {
        failure = error;
    }
    if ((!response || [502, 503, 504].includes(response.status)) && !init.signal?.aborted) {
        const switched = await choose(previous);
        const safeReplay = !mutation || (!noReplay && originalInstance && originalInstance === instanceId);
        if (switched && safeReplay) {
            // Reuse the same id. The computer deduplicates even when both regional
            // requests reach it; its boot id prevents replay after a restart.
            response = await execute(active);
        }
    }
    if (!response)
        throw failure || new Error('电脑连接暂时不可用，请确认上次操作结果后重试');
    if (response.ok && input === '/api/health') {
        const health = await response.clone().json();
        instanceId = String(health.instanceId || '');
        connectorSupportsE2EE = health.e2ee?.enabled === true;
        connectorSupportsP2P = health.e2ee?.p2p === true;
        if (health.paired)
            void provision();
    }
    if (response.ok && input === '/api/pair') {
        lastProvision = 0;
        await provision();
    }
    if (response.ok && (input === '/api/jobs' || input === '/api/desktop-controller/status'))
        void provision();
    return response;
}
export class RelayEventSource {
    onmessage = null;
    onerror = null;
    stream;
    abortController;
    closeP2PStream;
    closed = false;
    path;
    retry;
    reconnect = () => this.open();
    constructor(path) { this.path = path; routeEvents.addEventListener('change', this.reconnect); this.open(); }
    open() {
        if (this.closed)
            return;
        this.stream?.close();
        this.abortController?.abort();
        this.closeP2PStream?.();
        this.closeP2PStream = undefined;
        clearTimeout(this.retry);
        if (active && shouldUseE2EE()) {
            void this.openEncrypted();
            return;
        }
        const url = new URL(this.path, active || location.origin);
        if (active)
            url.searchParams.set('connector', connector);
        const stream = this.stream = new nativeEventSource(url, { withCredentials: true });
        stream.onmessage = event => this.onmessage?.(event);
        stream.onerror = event => {
            this.onerror?.(event);
            if (!active || this.retry)
                return;
            this.retry = setTimeout(async () => {
                this.retry = undefined;
                if (this.closed)
                    return;
                await choose(active);
                if (!this.closed && this.stream === stream)
                    this.open();
            }, 2000);
        };
    }
    async openEncrypted() {
        const controller = this.abortController = new AbortController();
        try {
            const session = await ensureE2EESession(active);
            if (!session || this.closed || controller.signal.aborted)
                return;
            const frame = await encryptFrame(session, { path: this.path });
            if (activeP2P?.isOpen() && activeP2P.sessionId === session.sessionId) {
                this.closeP2PStream = activeP2P.openSse(frame, {
                    onFrame: (encrypted) => {
                        void decryptFrame(session, encrypted).then((decrypted) => {
                            if (!this.closed && typeof decrypted?.data === 'string') {
                                this.onmessage?.(new MessageEvent('message', { data: decrypted.data }));
                            }
                        }).catch(() => {
                            if (!this.closed)
                                this.scheduleEncryptedRetry(controller);
                        });
                    },
                    onEnd: () => {
                        this.closeP2PStream = undefined;
                        if (!this.closed && !controller.signal.aborted)
                            this.scheduleEncryptedRetry(controller);
                    },
                    onError: () => {
                        this.closeP2PStream = undefined;
                        if (!this.closed && !controller.signal.aborted) {
                            this.onerror?.(new Event('error'));
                            this.scheduleEncryptedRetry(controller);
                        }
                    },
                });
                return;
            }
            const response = await raw(active, '/api/e2ee/stream', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-Vibe-E2EE-Session': session.sessionId },
                body: JSON.stringify(frame),
                signal: controller.signal,
            });
            if (response.status === 410) {
                e2eeSession = null;
                throw new Error('E2EE session expired');
            }
            if (!response.ok || !response.body)
                throw new Error(`Encrypted SSE failed (${response.status})`);
            const reader = response.body.getReader();
            let buffer = '';
            while (!this.closed && !controller.signal.aborted) {
                const { done, value } = await reader.read();
                buffer += textDecoder.decode(value || new Uint8Array(), { stream: !done });
                const blocks = buffer.split(/\r?\n\r?\n/);
                buffer = blocks.pop() || '';
                for (const block of blocks) {
                    const data = block.split(/\r?\n/)
                        .filter(line => line.startsWith('data:'))
                        .map(line => line.slice(5).trimStart())
                        .join('\n');
                    if (!data)
                        continue;
                    const encrypted = JSON.parse(data);
                    const decrypted = await decryptFrame(session, encrypted);
                    if (typeof decrypted?.data === 'string') {
                        this.onmessage?.(new MessageEvent('message', { data: decrypted.data }));
                    }
                }
                if (done)
                    break;
            }
            if (!this.closed && !controller.signal.aborted)
                this.scheduleEncryptedRetry(controller);
        }
        catch {
            if (this.closed || controller.signal.aborted)
                return;
            this.onerror?.(new Event('error'));
            if (e2eeState.state !== 'error')
                this.scheduleEncryptedRetry(controller);
        }
    }
    scheduleEncryptedRetry(controller) {
        if (this.retry)
            return;
        this.retry = setTimeout(async () => {
            this.retry = undefined;
            if (this.closed || this.abortController !== controller)
                return;
            await choose(active);
            if (!this.closed && this.abortController === controller)
                this.open();
        }, 2000);
    }
    close() {
        this.closed = true;
        clearTimeout(this.retry);
        this.stream?.close();
        this.abortController?.abort();
        this.closeP2PStream?.();
        this.closeP2PStream = undefined;
        routeEvents.removeEventListener('change', this.reconnect);
    }
}
