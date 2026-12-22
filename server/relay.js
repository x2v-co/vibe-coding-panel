import express from 'express';
import http, { validateHeaderName, validateHeaderValue } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import { readCookie, deviceToken } from './pairing.js';
import { createLimiter } from './relay-limits.js';
import { relayOrigin, DEFAULT_RELAYS, PRODUCT_ORIGIN } from './relay-config.js';
import { releaseCacheHeaders } from './release-headers.js';
import { installRelayAccount, relayAccountConfig } from './relay-account.js';
import { createRelayMetrics, installMetricsRoute, metricsConfig } from './relay-metrics.js';
import { alertConfig, createAlerter, createConnectionMonitor, createEventLog, regionFrom } from './relay-quality.js';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const hopByHopHeaders = new Set([
  'connection', 'content-length', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'server', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'x-powered-by',
]);

function positiveInteger(value, fallback) {
  const parsed = Number.parseInt(String(value || ''), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function connectorIdForCredential(credential) {
  return createHash('sha256').update(credential).digest('base64url');
}

function connectorIdFrom(req) {
  return String(req.headers['x-vibe-connector-id'] || req.query.connector || readCookie(req.headers.cookie, 'vibe_relay_connector'));
}

function forwardedHeaders(req) {
  const headers = {};
  for (const name of ['accept', 'content-type', 'last-event-id', 'user-agent', 'x-vibe-request-id', 'x-vibe-instance-id', 'x-vibe-e2ee-session']) {
    if (req.headers[name]) headers[name] = req.headers[name];
  }
  const device = deviceToken(req.headers.cookie);
  if (device) headers.cookie = `vibe_panel_device=${encodeURIComponent(device)}`;
  headers['x-forwarded-for'] = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'relay');
  headers['x-forwarded-proto'] = 'https';
  return headers;
}

function publicHeaders(input = {}) {
  const headers = {};
  for (const [name, value] of Object.entries(input)) {
    if (!hopByHopHeaders.has(name.toLowerCase()) && value !== undefined) headers[name] = value;
  }
  return headers;
}

export function createRelayServer(options = {}) {
  const maxConnectors = positiveInteger(options.maxConnectors ?? process.env.PANEL_RELAY_MAX_CONNECTORS, 100);
  const maxInflight = positiveInteger(options.maxInflight ?? process.env.PANEL_RELAY_MAX_INFLIGHT, 100);
  const requestTimeoutMs = positiveInteger(options.requestTimeoutMs ?? process.env.PANEL_RELAY_REQUEST_TIMEOUT_MS, 60 * 1000);
  const publicUrl = String(options.publicUrl ?? process.env.PANEL_RELAY_PUBLIC_URL ?? '').replace(/\/$/, '');
  const routing = options.routing ?? process.env.PANEL_RELAY_ROUTING === '1';
  const regions = (options.regions || (process.env.PANEL_RELAY_REGIONS || DEFAULT_RELAYS.join(',')).split(',')).map(relayOrigin);
  const productOrigin = relayOrigin(options.productOrigin || process.env.PANEL_PRODUCT_ORIGIN || PRODUCT_ORIGIN);
  const allowedOrigins = new Set([productOrigin, ...regions, ...(publicUrl ? [relayOrigin(publicUrl)] : [])]);
  const distDir = options.distDir || path.join(appRoot, 'dist');
  const connectors = new Map();
  const pending = new Map();
  const maxBodyBytes = positiveInteger(options.maxBodyBytes ?? process.env.PANEL_RELAY_MAX_BODY_BYTES, 14 * 1024 * 1024);
  const maxUploads = positiveInteger(options.maxUploads ?? process.env.PANEL_RELAY_MAX_UPLOADS, 8);
  let uploading = 0;
  const rateLimit = positiveInteger(options.rateLimit ?? process.env.PANEL_RELAY_RATE_LIMIT, 120);
  const pairLimit = positiveInteger(options.pairLimit ?? process.env.PANEL_RELAY_PAIR_LIMIT, 10);
  const streamTimeoutMs = positiveInteger(options.streamTimeoutMs ?? process.env.PANEL_RELAY_STREAM_TIMEOUT_MS, 10 * 60 * 1000);
  const perConnectorLimit = positiveInteger(options.perConnectorLimit ?? process.env.PANEL_RELAY_PER_CONNECTOR_INFLIGHT, 20);
  const admissionMode = ['open', 'limited', 'paused'].includes(String(options.admissionMode ?? process.env.PANEL_RELAY_ADMISSION_MODE ?? 'open').toLowerCase())
    ? String(options.admissionMode ?? process.env.PANEL_RELAY_ADMISSION_MODE ?? 'open').toLowerCase() : 'open';
  const perConnectorRate = positiveInteger(options.perConnectorRate ?? process.env.PANEL_RELAY_PER_CONNECTOR_RATE_LIMIT, 180);
  const perConnectorUploadRate = positiveInteger(options.perConnectorUploadRate ?? process.env.PANEL_RELAY_PER_CONNECTOR_UPLOAD_LIMIT, 30);
  const limit = createLimiter({ windowMs: options.rateWindowMs || 60000 });
  const pairLimiter = createLimiter({ windowMs: 10 * 60000 });
  const connectorLimiter = createLimiter({ windowMs: options.rateWindowMs || 60000 });
  const connectorUploadLimiter = createLimiter({ windowMs: 60000 });
  // Per toolkit account (only when PANEL_RELAY_ACCOUNT_MODE=required). Thresholds
  // are provisional until the load test settles them.
  const perAccountRate = positiveInteger(options.perAccountRate ?? process.env.PANEL_RELAY_PER_ACCOUNT_RATE_LIMIT, 300);
  const perAccountUploadRate = positiveInteger(options.perAccountUploadRate ?? process.env.PANEL_RELAY_PER_ACCOUNT_UPLOAD_LIMIT, 40);
  const upgradeUrl = String(options.upgradeUrl ?? process.env.PANEL_RELAY_UPGRADE_URL ?? 'https://toolkit.fun/pricing?ref=vibe-relay');
  const accountLimiter = createLimiter({ windowMs: options.rateWindowMs || 60000 });
  const accountUploadLimiter = createLimiter({ windowMs: 60000 });
  const trustProxy = options.trustProxy ?? process.env.PANEL_RELAY_TRUST_PROXY;
  const audit = options.audit || ((event) => console.log(JSON.stringify({ at: new Date().toISOString(), ...event })));
  const clientIp = req => {
    const peer = req.socket.remoteAddress || 'unknown';
    // Trust only an explicitly configured immediate proxy address, never arbitrary XFF.
    if (trustProxy && peer === trustProxy) return String(req.headers['x-forwarded-for'] || peer).split(',').at(-1).trim();
    return peer;
  };
  const metricsSettings = metricsConfig(options);
  const metrics = options.metrics || createRelayMetrics({ ...metricsSettings, now: options.now });
  const region = regionFrom(options);
  const alerts = alertConfig(options);
  const monitor = createConnectionMonitor({
    metrics, region, alerts, now: options.now,
    events: createEventLog({ dir: metrics.enabled ? metricsSettings.dir : '', retentionDays: Number(options.eventRetentionDays ?? process.env.PANEL_RELAY_EVENT_RETENTION_DAYS ?? 30) || 30, now: options.now }),
    alerter: options.alerter || createAlerter(alerts, { region, now: options.now }),
  });
  const app = express();
  const server = http.createServer(app);
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 20 * 1024 * 1024 });

  server.requestTimeout = 30000;
  server.headersTimeout = 15000;
  server.timeout = 30000;
  app.disable('x-powered-by');

  app.use((req, res, next) => {
    if (!req.path.startsWith('/api/') && !req.path.startsWith('/relay/')) return next();
    res.set('Cache-Control', 'no-store');
    const origin = req.headers.origin;
    if (origin) {
      // Exact allowlist: another Toolkit subdomain is not an authorized UI.
      const sameOrigin = origin === publicUrl || (!publicUrl && [ `http://${req.headers.host}`, `https://${req.headers.host}` ].includes(origin));
      if (!sameOrigin && (!routing || !allowedOrigins.has(origin))) return res.status(403).json({ code: 'ORIGIN_DENIED' });
      res.set('Access-Control-Allow-Origin', origin);
      res.set('Access-Control-Allow-Credentials', 'true');
      res.vary('Origin');
    }
    if (req.method === 'OPTIONS') {
      res.set('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
      res.set('Access-Control-Allow-Headers', 'Content-Type, X-Vibe-Connector-Id, X-Vibe-Request-Id, X-Vibe-Instance-Id, X-Vibe-E2EE-Session, Last-Event-ID');
      res.set('Access-Control-Max-Age', '600');
      return res.sendStatus(204);
    }
    next();
  });
  app.get('/relay/config', (_req, res) => res.json({ enabled: routing, origins: routing ? regions : [], productOrigin }));
  app.get('/relay/probe', (req, res) => {
    if (limit(`probe:${clientIp(req)}`, 120)) return res.sendStatus(429);
    const id = String(req.query.connector || '');
    res.json({ ok: true, online: connectors.get(id)?.readyState === WebSocket.OPEN });
  });

  app.get('/healthz', (_req, res) => {
    res.json({
      ok: true,
      service: 'vibe-panel-relay',
      version: process.env.PANEL_VERSION || 'development',
      connectors: connectors.size,
      inflight: pending.size,
      region,
      connections: { current: connectors.size, ...monitor.health() },
      capacity: { connectors: maxConnectors, inflight: maxInflight },
      admission: admissionMode,
    });
  });

  installMetricsRoute(app, metrics, { limit, clientIp, now: options.now });

  const accountConfig = relayAccountConfig(options);
  if (accountConfig.mode === 'required' && !publicUrl) throw new Error('PANEL_RELAY_ACCOUNT_MODE=required needs PANEL_RELAY_PUBLIC_URL (the login audience).');
  const account = installRelayAccount(app, { config: accountConfig, audience: publicUrl ? relayOrigin(publicUrl) : '', audit, now: options.now });
  app.get(['/', '/app'], (req, res, next) => {
    if (accountConfig.mode !== 'required' || account.accountFor(req)) return next();
    if (req.path === '/' && !req.query.relay) return next();
    res.set('Cache-Control', 'no-store').redirect(`/relay/login?next=${encodeURIComponent(req.originalUrl)}`);
  });

  const parseBody = express.raw({ type: () => true, limit: maxBodyBytes, inflate: false });
  if (routing) {
    for (const [route, file] of Object.entries({view:'controller.html', 'controller.css':'controller.css', 'live-capture.js':'live-capture.js', 'controller-bootstrap.js':'controller-bootstrap.js', 'relay-transport.js':'relay-transport.js'})) {
      app.get('/api/desktop-controller/' + route, (_req, res) => { res.set('Cache-Control', 'no-store'); res.sendFile(path.join(distDir, file)); });
    }
  }
  app.use('/api', account.requireAccount, (req, res, next) => {
    const ip = clientIp(req);
    const connectorId = connectorIdFrom(req);
    const isUpload = req.path === '/transcriptions' || req.path === '/screenshots';
    const pairing = /^\/pair\/?$/i.test(req.path);
    const retry = limit(`api:${ip}`, rateLimit)
      || (pairing && (pairLimiter(`pair:${ip}`, pairLimit) || pairLimiter(`target:${connectorIdFrom(req)}`, pairLimit * 3)));
    const connectorRetry = connectorId && connectorLimiter(`connector:${connectorId}`, perConnectorRate);
    const uploadRetry = isUpload && connectorId && connectorUploadLimiter(`upload:${connectorId}`, perConnectorUploadRate);
    const accountId = req.relayAccount?.sub;
    const accountRetry = accountId && (accountLimiter(`account:${accountId}`, perAccountRate)
      || (isUpload && accountUploadLimiter(`account-upload:${accountId}`, perAccountUploadRate)));
    if (accountRetry && !retry && !connectorRetry && !uploadRetry) {
      audit({ event: 'account_rate_limit', upload: isUpload });
      return res.set('Retry-After', String(accountRetry)).status(429).json({
        code: 'RELAY_ACCOUNT_LIMITED',
        error: `你的 toolkit 账号使用中继的请求已达上限（每分钟 ${isUpload ? perAccountUploadRate + ' 次上传' : perAccountRate + ' 次'}），请 ${accountRetry} 秒后重试。同一网络下可改用本地直连，不受此限制。`,
        retryAfter: accountRetry,
        limit: isUpload ? perAccountUploadRate : perAccountRate,
        upgradeUrl,
      });
    }
    if (retry || connectorRetry || uploadRetry) {
      audit({ event: 'rate_limit', pairing });
      return res.set('Retry-After', String(Math.max(retry || 0, connectorRetry || 0, uploadRetry || 0))).status(429).json({ code: 'RATE_LIMITED', error: 'Too many requests. Please retry later.' });
    }
    next();
  }, (req, res, next) => {
    if (uploading >= maxUploads) return res.status(503).json({ code: 'RELAY_BUSY', error: 'Relay upload capacity reached.' });
    uploading += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      uploading -= 1;
      res.off('close', release);
    };
    res.once('close', release);
    parseBody(req, res, error => { release(); next(error); });
  }, (req, res) => {
    const connectorId = connectorIdFrom(req);
    const connector = connectors.get(connectorId);
    if (!connector || connector.readyState !== WebSocket.OPEN) {
      return res.status(503).json({ error: '电脑 Connector 未连接', code: 'CONNECTOR_OFFLINE' });
    }
    if (connector.bufferedAmount > 2 * maxBodyBytes || pending.size >= maxInflight || [...pending.values()].filter(item => item.connectorId === connectorId).length >= perConnectorLimit) {
      return res.status(503).json({ error: 'Relay 当前请求较多，请稍后重试', code: 'RELAY_BUSY' });
    }

    const requestId = randomUUID();
    res.setTimeout(0);
    req.headers['x-forwarded-for'] = clientIp(req);
    const timer = setTimeout(() => {
      const active = pending.get(requestId);
      if (!active) return;
      pending.delete(requestId);
      if (!res.headersSent) res.status(504).json({ error: '电脑响应超时', code: 'CONNECTOR_TIMEOUT' });
      else res.end();
      audit({ event: 'request_timeout' });
      if (connector.readyState === WebSocket.OPEN) connector.send(JSON.stringify({ type: 'cancel', requestId }));
    }, req.path.endsWith('/events') || req.path === '/e2ee/stream' ? streamTimeoutMs : requestTimeoutMs);

    // Kept only in memory for this request, so the response can be attributed
    // to anonymous daily metrics (see relay-metrics.js).
    pending.set(requestId, { connectorId, res, timer, started: false, sentAt: performance.now(), pairing: /^\/pair\/?$/i.test(req.path), counted: req.path !== '/health', device: deviceToken(req.headers.cookie) });
    connector.send(JSON.stringify({
      type: 'request',
      requestId,
      method: req.method,
      path: req.originalUrl,
      headers: forwardedHeaders(req),
      body: Buffer.isBuffer(req.body) && req.body.length ? req.body.toString('base64') : '',
    }));

    res.on('close', () => {
      const active = pending.get(requestId);
      if (!active) return;
      clearTimeout(active.timer);
      pending.delete(requestId);
      if (connector.readyState === WebSocket.OPEN) connector.send(JSON.stringify({ type: 'cancel', requestId }));
    });
  });

  app.use((error, _req, res, next) => {
    if (!error) return next();
    const status = error.type === 'entity.too.large' ? 413 : error.status || 400;
    audit({ event: 'request_rejected', status });
    res.status(status).json({ code: status === 413 ? 'BODY_TOO_LARGE' : 'INVALID_BODY', error: 'Request body rejected.' });
  });

  app.get(['/', '/app'], (req, res, next) => {
    const requested = String(req.query.relay || '');
    if (!requested) return next();
    if (routing && /^[A-Za-z0-9_-]{43}$/.test(requested)) {
      if (req.query.next === 'controller') return res.redirect(`/api/desktop-controller/view?relay=${encodeURIComponent(requested)}${req.query.pair ? '&pair=' + encodeURIComponent(String(req.query.pair)) : ''}`);
      return next();
    }
    if (!connectors.has(requested)) return res.status(503).type('html').send('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>电脑未连接 · Vibe Panel</title><body style="font:16px/1.8 system-ui,sans-serif;background:#f1f3ee;color:#1c211c;margin:0"><main style="max-width:600px;margin:60px auto;padding:0 24px"><h1>电脑 Connector 未连接</h1><p>请唤醒电脑并重新打开 Vibe Panel Connector，保持终端窗口运行。终端显示已连接后，刷新此页面。</p><p>已经配对的设备通常无需重新配对。如果这是首次配对且配对码已过期，请使用电脑上新生成的链接。</p><p><a href="/download">查看安装与启动说明</a></p></main></body></html>');
    res.setHeader('Set-Cookie', `vibe_relay_connector=${encodeURIComponent(requested)}; HttpOnly; SameSite=Lax; Secure; Path=/; Max-Age=31536000`);
    // A fixed destination lets a new phone pair inside the remote without a
    // second scan. Never accept arbitrary redirect destinations.
    if (req.query.next === 'controller') return res.redirect(`/api/desktop-controller/view${req.query.pair ? '?pair=' + encodeURIComponent(String(req.query.pair)) : ''}`);
    const pairingCode = String(req.query.pair || '');
    res.redirect(pairingCode ? `/app?pair=${encodeURIComponent(pairingCode)}` : '/app');
  });

  // Community QR codes (e.g. the WeChat beta group) are hidden on the Relay
  // homepage unless explicitly enabled; the boss paused QR codes on 10-14.
  const showCommunityQr = /^(1|true|yes)$/i.test(String(options.showCommunityQr ?? process.env.PANEL_RELAY_SHOW_COMMUNITY_QR ?? ''));
  app.use('/community', (req, res, next) => {
    if (showCommunityQr) return next();
    res.set('Cache-Control', 'no-store').status(404).type('text/plain').send('Not found');
  });
  app.use(releaseCacheHeaders);
  app.use(express.static(distDir));
  app.use((req, res, next) => {
    if (req.method !== 'GET' || req.path.startsWith('/api/')) return next();
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(path.join(distDir, 'index.html'));
  });

  server.on('upgrade', (req, socket, head) => {
    let url;
    try { url = new URL(req.url, 'http://relay.local'); } catch { socket.destroy(); return; }
    if (url.pathname !== '/relay/connect') { socket.destroy(); return; }

    monitor.attempt();
    if (limit(`upgrade:${clientIp(req)}`, 30)) {
      monitor.rejected(null, 429, 'rate_limited');
      socket.end('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n');
      return;
    }
    const connectorId = String(url.searchParams.get('id') || '');
    const authorization = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const credential = authorization;
    if (!/^[A-Za-z0-9_-]{43}$/.test(connectorId)
      || !/^[A-Za-z0-9_-]{64}$/.test(credential)
      || connectorIdForCredential(credential) !== connectorId) {
      audit({ event: 'connector_auth_rejected' });
      monitor.rejected(null, 401, 'auth');
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    if (connectors.has(connectorId)) {
      monitor.rejected(connectorId, 409, 'conflict');
      socket.write('HTTP/1.1 409 Conflict\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    if (admissionMode === 'paused') {
      monitor.rejected(connectorId, 503, 'admission_paused');
      socket.write('HTTP/1.1 503 Service Unavailable\r\nRetry-After: 60\r\nConnection: close\r\n\r\nRELAY_ADMISSION_PAUSED');
      socket.destroy();
      audit({ event: 'connector_admission_rejected', mode: admissionMode });
      return;
    }
    if (admissionMode === 'limited') {
      monitor.rejected(connectorId, 503, 'admission_limited');
      socket.write('HTTP/1.1 503 Service Unavailable\r\nRetry-After: 60\r\nConnection: close\r\n\r\nRELAY_ADMISSION_CLOSED');
      socket.destroy();
      audit({ event: 'connector_admission_rejected', mode: admissionMode });
      return;
    }
    if (!connectors.has(connectorId) && connectors.size >= maxConnectors) {
      monitor.rejected(connectorId, 503, 'capacity');
      socket.write('HTTP/1.1 503 Service Unavailable\r\nRetry-After: 60\r\nConnection: close\r\n\r\nRELAY_CAPACITY_REACHED');
      socket.destroy();
      return;
    }
    req.connectorId = connectorId;
    sockets.handleUpgrade(req, socket, head, (ws) => sockets.emit('connection', ws, req));
  });

  sockets.on('connection', (socket, req) => {
    const connectorId = req.connectorId;
    connectors.set(connectorId, socket);
    const quality = socket.quality = monitor.opened(connectorId);
    socket.isAlive = true;
    socket.on('pong', () => {
      socket.isAlive = true;
      if (socket.pingAt !== undefined) monitor.pong(quality, Math.round(performance.now() - socket.pingAt));
      socket.pingAt = undefined;
    });
    socket.send(JSON.stringify({ type: 'ready', connectorId, publicUrl }));

    socket.on('message', (raw) => {
      let message;
      try { message = JSON.parse(raw.toString()); } catch { return; }
      if (!message || typeof message !== 'object' || Array.isArray(message)) return;
      const active = pending.get(message.requestId);
      if (!active || active.connectorId !== connectorId) return;
      const { res } = active;

      try {
        if (message.type === 'response-start' && !active.started) {
          const status = message.status === undefined ? 502 : message.status;
          if (!Number.isInteger(status) || status < 100 || status > 999) throw new Error('Invalid response status');
          if (message.headers !== undefined && (!message.headers || typeof message.headers !== 'object' || Array.isArray(message.headers))) {
            throw new Error('Invalid response headers');
          }
          const headers = publicHeaders(message.headers);
          for (const [name, value] of Object.entries(headers)) {
            validateHeaderName(name);
            const values = Array.isArray(value) ? value : [value];
            for (const item of values) {
              if (typeof item !== 'string' && typeof item !== 'number') throw new Error('Invalid response header value');
              validateHeaderValue(name, item);
            }
          }
          active.started = true;
          monitor.latency(quality, Math.round(performance.now() - active.sentAt));
          if (status >= 200 && status < 300) {
            // Pairing succeeds only on the computer; its 2xx is the signal. A
            // device counts as active once the computer accepted a request
            // carrying its cookie (/api/health answers anyone, so it is skipped).
            if (active.pairing) metrics.recordPairing();
            else if (active.counted && active.device) metrics.recordDevice(active.device);
          }
          res.status(status);
          for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
          res.flushHeaders();
        } else if (message.type === 'response-chunk' && active.started && !res.writableEnded) {
          if (res.writableLength > 1024 * 1024) throw new Error('Slow consumer');
          res.write(Buffer.from(String(message.data || ''), 'base64'));
        } else if (message.type === 'response-end') {
          clearTimeout(active.timer);
          pending.delete(message.requestId);
          if (!res.writableEnded) res.end();
        } else if (message.type === 'response-error') {
          clearTimeout(active.timer);
          pending.delete(message.requestId);
          if (!res.headersSent) res.status(502).json({ error: message.error || '电脑 Connector 请求失败', code: message.code || 'CONNECTOR_ERROR' });
          else res.end();
        }
      } catch {
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'cancel', requestId: message.requestId }));
        clearTimeout(active.timer);
        pending.delete(message.requestId);
        if (!res.headersSent) res.status(502).json({ error: '电脑 Connector 返回了无效响应', code: 'INVALID_CONNECTOR_RESPONSE' });
        else res.end();
      }
    });

    socket.on('error', (error) => { monitor.error(quality, error); socket.terminate(); });

    socket.on('close', (code, reason) => {
      monitor.closed(quality, code, reason);
      if (connectors.get(connectorId) === socket) connectors.delete(connectorId);
      for (const [requestId, active] of pending) {
        if (active.connectorId !== connectorId) continue;
        clearTimeout(active.timer);
        pending.delete(requestId);
        if (!active.res.headersSent) active.res.status(503).json({ error: '电脑 Connector 已断开', code: 'CONNECTOR_OFFLINE' });
        else active.res.end();
      }
    });
  });

  const heartbeat = setInterval(() => {
    for (const socket of connectors.values()) {
      if (!socket.isAlive) { monitor.heartbeatTimeout(socket.quality); socket.terminate(); continue; }
      socket.isAlive = false;
      socket.pingAt = performance.now();
      socket.ping();
    }
  }, 30_000);
  heartbeat.unref();

  server.on('close', () => {
    clearInterval(heartbeat);
    for (const socket of connectors.values()) { monitor.shuttingDown(socket.quality); socket.close(1001, 'Relay shutting down'); }
    monitor.close();
    metrics.close();
  });

  return { app, server, connectors, pending, metrics, monitor, get uploading() { return uploading; } };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const port = positiveInteger(process.env.PANEL_RELAY_PORT, 8789);
  const host = process.env.PANEL_RELAY_HOST || '0.0.0.0';
  const { server, metrics } = createRelayServer();
  server.listen(port, host, () => console.log(`Vibe Panel Relay: http://${host}:${port}${metrics.enabled ? ' (daily metrics on)' : ''}`));
  // Flush today's metrics on container stop so a redeploy loses nothing.
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => { metrics.close(); process.exit(0); });
}
