// Shared WebCrypto E2EE primitives (ECDH P-256 + ECDSA P-256 + HKDF-SHA256 + AES-256-GCM).
// Zero external dependencies; compatible with Node.js >=22 and modern desktop/mobile browsers.

export const E2EE_PROTOCOL = 'vibe-e2ee-v1';
export const E2EE_VERSION = 1;
export const E2EE_CONTENT_TYPE = 'application/vnd.vibe-e2ee+json';

const FINGERPRINT_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function subtle() {
  const api = globalThis.crypto?.subtle;
  if (!api) throw new Error('WebCrypto subtle API is unavailable');
  return api;
}

export function toBase64Url(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('base64url');
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function fromBase64Url(value) {
  const text = String(value || '');
  if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new Error('Invalid base64url payload');
  if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(text, 'base64url'));
  const padded = text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function normalizeShortFingerprint(value) {
  const clean = String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (clean.length !== 8) return '';
  return `${clean.slice(0, 4)}-${clean.slice(4)}`;
}

export async function computeFingerprint(spkiBytes) {
  const bytes = spkiBytes instanceof Uint8Array ? spkiBytes : new Uint8Array(spkiBytes);
  const digest = new Uint8Array(await subtle().digest('SHA-256', bytes));
  const sha256 = Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
  // Encode first 40 bits (5 bytes) into 8 unambiguous 5-bit symbols (XXXX-XXXX).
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

export async function generateIdentityKeyPair() {
  const pair = await subtle().generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const spki = new Uint8Array(await subtle().exportKey('spki', pair.publicKey));
  const pkcs8 = new Uint8Array(await subtle().exportKey('pkcs8', pair.privateKey));
  const fingerprint = await computeFingerprint(spki);
  return {
    publicKey: pair.publicKey,
    privateKey: pair.privateKey,
    publicKeyB64: toBase64Url(spki),
    privateKeyB64: toBase64Url(pkcs8),
    fingerprint,
  };
}

export async function importIdentityKeyPair({ publicKeyB64, privateKeyB64 }) {
  const spki = fromBase64Url(publicKeyB64);
  const pkcs8 = fromBase64Url(privateKeyB64);
  const publicKey = await subtle().importKey('spki', spki, { name: 'ECDSA', namedCurve: 'P-256' }, true, ['verify']);
  const privateKey = await subtle().importKey('pkcs8', pkcs8, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const fingerprint = await computeFingerprint(spki);
  return { publicKey, privateKey, publicKeyB64, privateKeyB64, fingerprint };
}

export async function generateEphemeralKeyPair() {
  const pair = await subtle().generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const rawPub = new Uint8Array(await subtle().exportKey('raw', pair.publicKey));
  return { publicKey: pair.publicKey, privateKey: pair.privateKey, publicKeyB64: toBase64Url(rawPub) };
}

export function buildHandshakeTranscript({ connectorId, sessionId, clientPub, serverPub, identityPub }) {
  return encoder.encode([E2EE_PROTOCOL, connectorId, sessionId, clientPub, serverPub, identityPub].join('\n'));
}

export async function signTranscript(privateKey, transcript) {
  const sig = await subtle().sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, transcript);
  return toBase64Url(new Uint8Array(sig));
}

export async function verifyTranscript(identityPubB64, transcript, signatureB64) {
  const spki = fromBase64Url(identityPubB64);
  const publicKey = await subtle().importKey('spki', spki, { name: 'ECDSA', namedCurve: 'P-256' }, true, ['verify']);
  const ok = await subtle().verify({ name: 'ECDSA', hash: 'SHA-256' }, publicKey, fromBase64Url(signatureB64), transcript);
  const fingerprint = await computeFingerprint(spki);
  return { ok, fingerprint };
}

export async function deriveSessionKeys(localPrivateKey, peerPubB64, transcript) {
  const peerKey = await subtle().importKey('raw', fromBase64Url(peerPubB64), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const sharedBits = await subtle().deriveBits({ name: 'ECDH', public: peerKey }, localPrivateKey, 256);
  const hkdfKey = await subtle().importKey('raw', sharedBits, 'HKDF', false, ['deriveKey']);
  const salt = new Uint8Array(await subtle().digest('SHA-256', transcript));
  const c2s = await subtle().deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt, info: encoder.encode(`${E2EE_PROTOCOL}:c2s`) },
    hkdfKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
  const s2c = await subtle().deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt, info: encoder.encode(`${E2EE_PROTOCOL}:s2c`) },
    hkdfKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
  return { c2s, s2c };
}

function frameAad(sid, dir, seq) {
  return encoder.encode(`${E2EE_PROTOCOL}:${sid}:${dir}:${seq}`);
}

export async function encryptFrame(key, { sid, dir, seq, payload }) {
  if (!Number.isInteger(seq) || seq < 1) throw new Error('Invalid frame sequence');
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const plaintext = encoder.encode(JSON.stringify(payload));
  const ciphertext = await subtle().encrypt(
    { name: 'AES-GCM', iv, additionalData: frameAad(sid, dir, seq) },
    key,
    plaintext,
  );
  return { v: E2EE_VERSION, sid, dir, seq, iv: toBase64Url(iv), ct: toBase64Url(new Uint8Array(ciphertext)) };
}

export async function decryptFrame(key, frame, expected = {}) {
  if (!frame || typeof frame !== 'object') throw new Error('Invalid encrypted frame');
  if (frame.v !== E2EE_VERSION) throw new Error('Unsupported E2EE frame version');
  if (expected.sid && frame.sid !== expected.sid) throw new Error('Mismatched E2EE session');
  if (expected.dir && frame.dir !== expected.dir) throw new Error('Mismatched E2EE direction');
  if (!Number.isInteger(frame.seq) || frame.seq < 1) throw new Error('Invalid E2EE sequence');
  const iv = fromBase64Url(frame.iv);
  if (iv.length !== 12) throw new Error('Invalid E2EE IV length');
  const plaintext = await subtle().decrypt(
    { name: 'AES-GCM', iv, additionalData: frameAad(frame.sid, frame.dir, frame.seq) },
    key,
    fromBase64Url(frame.ct),
  );
  return JSON.parse(decoder.decode(plaintext));
}
