# End-to-End Encryption (vibe-e2ee-v1) & Trust Boundaries

When connecting a phone or browser to your computer through the shared Vibe Panel Relay (`vibe.toolkit.fun`), Vibe Panel encrypts API requests, responses, audio uploads, screenshots, and live SSE streams end-to-end between the browser and your computer's Connector.

## Cryptographic Design

- **Key exchange**: Ephemeral `ECDH P-256` per session + `HKDF-SHA256` deriving separate `c2s` (client-to-server) and `s2c` (server-to-client) 256-bit keys.
- **Device authentication**: Persistent `ECDSA P-256` (`SHA-256`) identity key stored locally on your computer (`~/.vibe-panel/e2ee-identity.json`, mode `0600`). Every handshake signs the full transcript (`protocol`, `connectorId`, `sessionId`, `clientPub`, `serverPub`, `identityPub`).
- **Frame encryption**: `AES-256-GCM` with random 96-bit IVs and AAD binding (`vibe-e2ee-v1:<sid>:<dir>:<seq>`). A 256-frame sliding anti-replay window tolerates concurrent HTTP/SSE arrival ordering while rejecting replayed or expired frames (`409 E2EE_REPLAY`).
- **TOFU & QR pinning**: Scanning the terminal QR code includes `&fp=XXXX-XXXX` (the 8-character device fingerprint). The browser also pins the full SHA-256 digest of the device public key in `localStorage` (`vibe-e2ee-pin:<connectorId>`). If a pinned key changes or a downgrade to plaintext is attempted, the browser blocks requests instead of silently falling back.
- **WebRTC P2P Direct Upgrade & Lossless Fallback**: Initial page load starts over E2EE Relay with zero ICE wait. In the background, the browser exchanges SDP/ICE candidates through an encrypted RPC (`/api/p2p/offer`) to establish a WebRTC DataChannel (`werift` on Connector). Once open (`activeTransport === "p2p-e2ee"`), encrypted RPC frames (including 32 KiB-chunked audio/image uploads) and SSE streams bypass the Relay directly. If UDP is blocked or the network switches (Wi-Fi ↔ 5G), pending requests and streams fall back transparently to E2EE Relay (`activeTransport === "relay-e2ee"`) without dropping encryption.
- **Zero external crypto dependencies**: Implemented purely with standard WebCrypto (`server/e2ee-protocol.js` and `src/relay-transport.ts`).

## 30-Second Self-Verification

1. Find the 8-character `E2EE 安全指纹` (`XXXX-XXXX`) printed by your Connector terminal or via `npm run daemon:status`.
2. Open browser DevTools → **Console** on the connected Vibe Panel tab and run:
   ```js
   window.__VIBE_E2EE_STATE__
   ```
3. Confirm:
   - `state === "active"` and `activeTransport === "relay-e2ee"`
   - `fingerprint.shortCode` matches your computer's terminal fingerprint
   - `framesEncrypted` and `framesDecrypted` increase as you interact
4. Open DevTools → **Network**: business API calls go to `POST /api/e2ee/rpc` and streams go to `POST /api/e2ee/stream` with ciphertext JSON frames (`{ v, sid, dir, seq, iv, ct }`) rather than plaintext prompts or paths.

## Honest Trust Boundaries

Any browser-delivered E2EE system has clear boundaries that should be stated plainly:

- **Metadata visible to Relay**: The Relay still sees account login (if enabled), Connector ID, online status, client/Connector IPs, connection timestamps, and ciphertext frame sizes/timing.
- **Web code delivery**: The Relay serves the web frontend HTML/JS. Because Vibe Panel is open source and publishes release checksums, you can audit or self-host the Relay if you do not wish to trust the hosted frontend delivery.
- **Endpoint runtime**: Your browser (and its extensions) and your local Connector process see plaintext before encryption and after decryption.
- **Model providers**: Your local Agent (Codex / Claude Code) sends prompts to whichever model provider you configured locally; E2EE protects the browser ↔ computer hop, not traffic between your computer and your model provider.

## Windowless Background Daemon

Instead of keeping a terminal window open, you can register the Connector as a native background service:

```bash
npm run daemon:install    # macOS launchd / Linux systemd --user / Windows Task Scheduler
npm run daemon:status     # Check running state, E2EE fingerprint, mobile URL, and log path
npm run daemon:logs       # View recent Connector logs
npm run daemon:uninstall  # Stop and remove the background service
```

To run the Desktop Controller in background mode:

```bash
node scripts/launch.mjs --daemon install --controller
```
