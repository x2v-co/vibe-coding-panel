import express from 'express';
import { spawn } from 'node:child_process';
import spawnAgent from 'cross-spawn';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { access, copyFile, link, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, hostname, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PairingStore, isLoopbackRequest, deviceToken } from './pairing.js';
import { buildWhisperArgs, resolveWhisperModel, resolveWhisperTimeout, resolveWhisperBackend, resolveWhisperBinary, speechConfiguration } from './whisper-options.js';
import { managedSpeechEnv } from './managed-speech.js';
import { controllerSpeechEnv } from './controller-speech-config.js';
if (process.env.PANEL_DESKTOP_CONTROLLER === '1') Object.assign(process.env, controllerSpeechEnv());
Object.assign(process.env, managedSpeechEnv());
import { resolveFfmpeg } from './ffmpeg.js';
import { decodeRecording } from './audio-decode.js';
import { createTranscriptCorrector } from './transcript-correction.js';
const correctTranscript = createTranscriptCorrector();
import { pushJobEvent } from './job-events.js';
import { agentProviders, defaultAgentProvider, probeAgentProviders, buildAgentInvocation, normalizeAgentProvider, parseAgentLine } from './agent-providers.js';
import { releaseInfo, speechDiagnostics, cachedDiagnostics } from './runtime-info.js';
import { NativeSessions } from './native-sessions.js';
import { speechFailure, agentFailure } from './user-errors.js';
import { CodexRuntime } from './codex-runtime.js';
import { connectorRelayConfig } from './relay-config.js';
import { installRelayAuthorization } from './relay-authorization.js';
import { requestDeduplication } from './request-deduplication.js';
const deduplication = requestDeduplication();
import { DesktopController, desktopControllerRouter } from './desktop-controller.js';
import { LiveSpeech } from './live-speech.js';
import { releaseCacheHeaders } from './release-headers.js';
import { ManagedClaude } from './managed-claude.js';
import { ControllerHub } from './controller-hub.js';
import { E2EESessionManager, installE2EERoutes, loadOrCreateE2EEIdentity } from './e2ee.js';
import { P2PManager, installP2PRoutes } from './p2p.js';

const app = express();
const port = Number(process.env.PANEL_API_PORT || 8787);
const bridgePort = Number(process.env.PANEL_BRIDGE_PORT || 8788);
const bridgeHost = process.env.PANEL_BRIDGE_HOST || '127.0.0.1';
const bridgeToken = process.env.PANEL_BRIDGE_TOKEN || '';
const agentName = process.env.PANEL_AGENT_NAME || hostname();
const defaultProvider = defaultAgentProvider();
const defaultAgentLabel = agentProviders[defaultProvider].label;
let providerCache;
let providerCacheAt = 0;
function availableProviders() {
  if (!providerCache || Date.now() - providerCacheAt > 30000) {
    providerCache = probeAgentProviders();
    providerCacheAt = Date.now();
  }
  return providerCache;
}
const pairingRequired = ['1', 'true', 'yes'].includes(String(process.env.PANEL_REQUIRE_PAIRING || '').toLowerCase());
const jobs = new Map();
const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const connectorRelease = releaseInfo(appRoot);
const collectDiagnostics = cachedDiagnostics(async () => ({
  connector: connectorRelease, node: process.version, platform: process.platform, arch: process.arch,
  providers: availableProviders(), speech: await speechDiagnostics(),
}));
const terminalStatuses = new Set(['completed', 'failed', 'stopped']);
const pairingStore = new PairingStore({
  filePath: process.env.PANEL_DEVICE_STORE || path.join(homedir(), '.vibe-panel', 'devices.json'),
});
const e2eeIdentity = await loadOrCreateE2EEIdentity(
  process.env.PANEL_E2EE_IDENTITY || path.join(path.dirname(pairingStore.filePath), 'e2ee-identity.json'),
);
const e2eeManager = new E2EESessionManager({ identity: e2eeIdentity });
const p2pManager = new P2PManager({ e2eeManager, getApiPort: () => apiServer.address()?.port || port });
const pairingAttempts = new Map();
const nativeSessions = new NativeSessions();
const codexRuntime = new CodexRuntime();
const nativeReservations = new Set();
process.once('exit', () => { nativeSessions.close(); codexRuntime.close(); void p2pManager.closeAll(); });

await pairingStore.init();

app.use(express.json({ limit: '16mb', type: ['application/json', 'application/vnd.vibe-e2ee+json'] }));

function requestUsesHttps(req) {
  if (req.secure) return true;
  const forwarded = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  if (forwarded === 'https') return true;
  try { return JSON.parse(String(req.headers['cf-visitor'] || '{}')).scheme === 'https'; } catch { return false; }
}

function setDeviceCookie(req, res, token) {
  const attributes = [
    `${requestUsesHttps(req) ? '__Host-vibe_panel_device' : 'vibe_panel_device'}=${encodeURIComponent(token)}`,
    'HttpOnly', 'SameSite=Strict', 'Path=/', 'Max-Age=31536000',
  ];
  if (requestUsesHttps(req)) attributes.push('Secure');
  res.setHeader('Set-Cookie', attributes.join('; '));
}

function pairingClientKey(req) {
  return String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown')
    .split(',')[0].trim();
}

function canAttemptPairing(req) {
  const key = pairingClientKey(req);
  const now = Date.now();
  const recent = (pairingAttempts.get(key) || []).filter((at) => now - at < 10 * 60 * 1000);
  recent.push(now);
  pairingAttempts.set(key, recent);
  return recent.length <= 10;
}

function parsePublicUrl(input) {
  const url = new URL(String(input || '').trim());
  const localHttp = url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !localHttp) throw new Error('手机入口必须使用 HTTPS');
  const relay = url.searchParams.get('relay');
  url.pathname = relay ? '/app' : '/';
  url.search = '';
  if (relay) {
    if (!/^[A-Za-z0-9_-]{43}$/.test(relay)) throw new Error('无效的 Connector ID');
    url.searchParams.set('relay', relay);
  }
  url.hash = '';
  return url.toString();
}

async function authenticatedDevice(req) {
  return pairingStore.authenticate(deviceToken(req.headers.cookie));
}

function push(job, event) {
  pushJobEvent(job, event);
}

function shouldShowStderr(line) {
  return line.trim() && !line.includes(' WARN ')
    && line.trim() !== 'Reading additional input from stdin...';
}

function createJob(prompt, cwd) {
  return {
    id: randomUUID(), cwd, prompt, provider: defaultProvider, status: 'queued', threadId: null,
    events: [], listeners: new Set(), sequence: 0, revision: 0, process: null, remote: null,
    createdAt: Date.now(), startedAt: null, finishedAt: null, result: '',
  };
}

function launch(job, prompt, resume = false) {
  const invocation = buildAgentInvocation(job.provider, {
    prompt, cwd: job.cwd, threadId: job.threadId, resume,
  });
  job.status = 'running';
  job.startedAt = Date.now();
  job.finishedAt = null;
  job.result = '';
  job.agentError = null;
  job.authError = null;
  job.stopRequested = false;
  push(job, { type: 'status', status: 'running', text: resume ? '正在继续任务' : 'Agent 已开始工作' });

  const child = spawnAgent(invocation.command, invocation.args, { cwd: invocation.cwd, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
  job.process = child;
  let stdoutBuffer = '';
  let stderrBuffer = '';
  let failureDetails = '', startError = null;
  function logStderr(line) {
    if (!shouldShowStderr(line)) return;
    failureDetails = (failureDetails + '\n' + line).slice(-4000);
    if (line.includes('Authorization validation failed')) {
      job.authError = '模型服务拒绝了当前认证，请检查 Codex 所选 provider 的认证配置；手机配对无需重做。';
    }
    push(job, { type: 'log', text: line });
  }
  child.stdout.on('data', (chunk) => {
    stdoutBuffer += chunk.toString();
    const lines = stdoutBuffer.split(/\r?\n/);
    stdoutBuffer = lines.pop() || '';
    for (const line of lines) parseAgentLine(job.provider, job, line, (event) => push(job, event));
  });
  child.stderr.on('data', (chunk) => {
    stderrBuffer += chunk.toString();
    const lines = stderrBuffer.split(/\r?\n/);
    stderrBuffer = lines.pop() || '';
    for (const line of lines) logStderr(line);
  });
  child.on('error', (error) => {
    startError = agentFailure(error, job.provider);
    job.agentError = startError;
    job.status = 'failed';
    job.finishedAt = Date.now();
    push(job, { type: 'status', status: 'failed', text: job.agentError });
  });
  child.on('close', (code, signal) => {
    if (stdoutBuffer) parseAgentLine(job.provider, job, stdoutBuffer, (event) => push(job, event));
    logStderr(stderrBuffer);
    job.process = null;
    job.finishedAt = Date.now();
    job.status = job.stopRequested || signal ? 'stopped' : code === 0 && !job.agentError ? 'completed' : 'failed';
    if (job.status === 'stopped') job.agentError = null;
    if (job.status === 'failed') job.agentError = startError || agentFailure([job.authError, job.agentError, failureDetails].filter(Boolean).join('\n'), job.provider);
    push(job, {
      type: 'status', status: job.status,
      text: job.status === 'completed' ? '任务完成' : job.status === 'stopped' ? '任务已停止' : job.agentError,
    });
  });
}

function parseRemoteConnection(input) {
  if (input?.mode !== 'remote') return null;
  const token = String(input.token || '').trim();
  if (!token) throw new Error('请输入远程配对令牌');
  let url;
  try {
    url = new URL(String(input.url || '').trim());
  } catch {
    throw new Error('远程地址格式无效');
  }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('远程地址必须使用 HTTP 或 HTTPS');
  return { baseUrl: `${url.protocol}//${url.host}`, token };
}

function remoteHeaders(remote, json = false) {
  return { Authorization: `Bearer ${remote.token}`, ...(json ? { 'Content-Type': 'application/json' } : {}) };
}

async function remoteJson(remote, route, options = {}, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${remote.baseUrl}${route}`, {
      ...options,
      headers: { ...remoteHeaders(remote, Boolean(options.body)), ...(options.headers || {}) },
      signal: controller.signal,
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.error || `远程 Agent 返回 ${response.status}`);
    return payload;
  } catch (error) {
    if (error?.name === 'AbortError') throw new Error('远程 Agent 连接超时');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function applyRemoteEvent(job, remoteEvent) {
  const { id: _remoteId, at: _remoteAt, ...event } = remoteEvent;
  if (event.type === 'message' && event.text) job.result = event.delta ? job.result + event.text : event.text;
  if (event.type === 'status' && event.status) {
    job.status = event.status;
    if (event.status === 'running' && !job.startedAt) job.startedAt = Date.now();
    if (terminalStatuses.has(event.status)) job.finishedAt = Date.now();
  }
  push(job, event);
  return event.type === 'status' && terminalStatuses.has(event.status);
}

async function pumpRemoteEvents(job) {
  try {
    const response = await fetch(`${job.remote.baseUrl}/bridge/jobs/${job.remote.id}/events`, {
      headers: remoteHeaders(job.remote),
    });
    if (!response.ok || !response.body) {
      const payload = await response.json().catch(() => ({}));
      throw new Error(payload.error || `无法订阅远程 Agent（${response.status}）`);
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (true) {
      const { done, value } = await reader.read();
      buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
      const blocks = buffer.split(/\r?\n\r?\n/);
      buffer = blocks.pop() || '';
      for (const block of blocks) {
        const data = block.split(/\r?\n/)
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trimStart()).join('\n');
        if (!data) continue;
        try {
          if (applyRemoteEvent(job, JSON.parse(data))) {
            await reader.cancel();
            return;
          }
        } catch {
          // Ignore malformed upstream keep-alive payloads.
        }
      }
      if (done) break;
    }
    if (!terminalStatuses.has(job.status)) throw new Error('远程 Agent 状态流已中断');
  } catch (error) {
    if (terminalStatuses.has(job.status)) return;
    job.status = 'failed';
    job.finishedAt = Date.now();
    push(job, { type: 'status', status: 'failed', text: error instanceof Error ? error.message : '远程 Agent 连接失败' });
  }
}

async function saveCapture(cwdInput, imageInput) {
  const cwd = path.resolve(String(cwdInput || process.cwd()));
  const match = String(imageInput || '').match(/^data:image\/(png|jpeg);base64,([A-Za-z0-9+/=]+)$/);
  if (!match) throw Object.assign(new Error('截图格式无效'), { status: 400 });
  const bytes = Buffer.from(match[2], 'base64');
  if (bytes.length > 8 * 1024 * 1024) throw Object.assign(new Error('截图超过 8 MB'), { status: 413 });
  await access(cwd);
  const captureDir = path.join(cwd, '.vibe-panel', 'captures');
  await mkdir(captureDir, { recursive: true });
  const extension = match[1] === 'jpeg' ? 'jpg' : 'png';
  const filePath = path.join(captureDir, `screen-${Date.now()}.${extension}`);
  await writeFile(filePath, bytes);
  return filePath;
}

async function listWorkspaceDirectories(pathInput) {
  const directoryPath = path.resolve(String(pathInput || process.cwd()));
  const entries = await readdir(directoryPath, { withFileTypes: true });
  const directories = entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .map((entry) => ({ name: entry.name, path: path.join(directoryPath, entry.name) }))
    .sort((left, right) => left.name.localeCompare(right.name, undefined, { numeric: true }));
  const root = path.parse(directoryPath).root;
  return { path: directoryPath, parent: directoryPath === root ? null : path.dirname(directoryPath), directories };
}

async function localWorkspaceHandler(req, res) {
  try {
    res.json(await listWorkspaceDirectories(req.body?.path));
  } catch (error) {
    res.status(['ENOENT', 'ENOTDIR'].includes(error.code) ? 404 : 400).json({ error: ['ENOENT', 'ENOTDIR'].includes(error.code) ? '目录不存在或不是文件夹，请重新选择工作目录。' : '无法读取该目录，请在电脑检查目录访问权限后重试。' });
  }
}

function runProcess(command, args, timeoutMs = 120000, env = process.env) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    let stdout = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(speechFailure(new Error('timeout')));
    }, timeoutMs);
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk.toString()).slice(-8000); });
    child.stdout.on('data', (chunk) => { stdout = (stdout + chunk.toString()).slice(-8000); });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(speechFailure(error));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve({ stdout, stderr });
      else reject(speechFailure(new Error(stderr || `Whisper exit ${code}`)));
    });
  });
}

function readProcess(command, args, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env: process.env, stdio: ['ignore', 'pipe', 'ignore'] });
    let stdout = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('命令超时')); }, timeoutMs);
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout.trim());
      else reject(new Error(`命令退出码 ${code}`));
    });
  });
}

let bundledFfmpegPromise;
function findBundledFfmpeg() {
  const configured = String(process.env.PANEL_FFMPEG_BIN || '').trim();
  const pythonCandidates = [
    process.env.PANEL_PYTHON_BIN,
    process.env.CONDA_PYTHON_EXE,
    process.platform === 'win32' ? path.join(appRoot, '.venv', 'Scripts', 'python.exe') : path.join(appRoot, '.venv', 'bin', 'python'),
    process.env.CONDA_PREFIX && process.platform === 'win32' ? path.join(process.env.CONDA_PREFIX, 'python.exe') : '',
    process.env.CONDA_PREFIX && process.platform !== 'win32' ? path.join(process.env.CONDA_PREFIX, 'bin', 'python3') : '',
    process.platform === 'win32' ? 'python' : 'python3',
    process.platform === 'win32' ? 'py' : 'python',
  ].filter(Boolean);
  bundledFfmpegPromise ||= resolveFfmpeg({ configured, pythonCandidates, readProcess })
    .catch((error) => { bundledFfmpegPromise = null; throw error; });
  return bundledFfmpegPromise;
}

async function exposeFfmpeg(ffmpegPath, workDir) {
  const stagedPath = path.join(workDir, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
  if (process.platform !== 'win32') {
    await symlink(ffmpegPath, stagedPath);
    return;
  }
  try {
    await link(ffmpegPath, stagedPath);
  } catch {
    // Windows symlinks may require administrator privileges; copying is reliable for a temp binary.
    await copyFile(ffmpegPath, stagedPath);
  }
}

async function transcribeAudio(audioInput, languageInput) {
  const configuration = speechConfiguration();
  if (configuration.guidance) throw Object.assign(new Error(configuration.guidance), { status: 503, code: 'SPEECH_CONFIGURATION' });
  const match = String(audioInput || '').match(/^data:audio\/([A-Za-z0-9.+-]+)(?:;[^,]*)?;base64,([A-Za-z0-9+/=]+)$/);
  if (!match) throw Object.assign(new Error('录音格式无效'), { status: 400 });
  const bytes = Buffer.from(match[2], 'base64');
  if (!bytes.length) throw Object.assign(new Error('录音内容为空'), { status: 400 });
  if (bytes.length > 10 * 1024 * 1024) throw Object.assign(new Error('录音超过 10 MB，请缩短后重试'), { status: 413 });
  const extensions = { webm: 'webm', mp4: 'm4a', 'x-m4a': 'm4a', ogg: 'ogg', mpeg: 'mp3', wav: 'wav' };
  const extension = extensions[match[1].toLowerCase()] || 'webm';
  const workDir = await mkdtemp(path.join(tmpdir(), 'vibe-panel-audio-'));
  const inputPath = path.join(workDir, `speech.${extension}`);
  try {
    await writeFile(inputPath, bytes);
    const whisperBin = resolveWhisperBinary();
    const model = resolveWhisperModel();
    const language = String(languageInput || 'zh').replace(/[^A-Za-z-]/g, '') || 'zh';
    const bundledFfmpeg = await findBundledFfmpeg();
    const decodedPath = path.join(workDir, 'speech.wav');
    // The browser MIME type/extension is a hint; ffmpeg detects the real container.
    const normalizedPath = inputPath === decodedPath ? path.join(workDir, 'normalized.wav') : decodedPath;
    await decodeRecording(bundledFfmpeg, inputPath, normalizedPath);
    let whisperEnv = process.env;
    if (path.isAbsolute(bundledFfmpeg)) {
      await exposeFfmpeg(bundledFfmpeg, workDir);
      whisperEnv = { ...process.env, PATH: `${workDir}${path.delimiter}${process.env.PATH || ''}` };
    }
    const diagnostics = await runProcess(
      whisperBin,
      buildWhisperArgs(normalizedPath, model, language, workDir, resolveWhisperBackend()),
      resolveWhisperTimeout(),
      whisperEnv,
    );
    try {
      return (await readFile(path.join(workDir, `${path.parse(normalizedPath).name}.txt`), 'utf8')).trim();
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      // Whisper catches per-file errors and can exit 0 without writing a result.
      const detail = (diagnostics.stdout + '\n' + diagnostics.stderr).split(/\r?\n/)
        .filter((line) => line.trim()).slice(-3).join(' ').replaceAll(workDir, '[录音临时目录]').slice(-800);
      throw speechFailure(new Error(detail));
    }
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

async function localCaptureHandler(req, res) {
  try {
    const filePath = await saveCapture(req.body?.cwd, req.body?.image);
    res.status(201).json({ path: filePath });
  } catch (error) {
    res.status(error.status || 400).json({ error: error.message || '无法在工作目录保存截图' });
  }
}

async function localCreateJobHandler(req, res) {
  const prompt = String(req.body?.prompt || '').trim();
  const cwd = path.resolve(String(req.body?.cwd || process.cwd()));
  if (!prompt) return res.status(400).json({ error: '请输入任务内容' });
  try {
    await access(cwd);
  } catch {
    return res.status(400).json({ error: '工作目录不存在' });
  }
  const job = createJob(prompt, cwd);
  job.provider = normalizeAgentProvider(req.body?.agentProvider ?? req.body?.provider, job.provider);
  jobs.set(job.id, job);
  launch(job, prompt);
  res.status(201).json({ id: job.id });
}

function getJobHandler(req, res) {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: '任务不存在' });
  const { process: _process, listeners: _listeners, remote: _remote, ...safeJob } = job;
  res.json({ ...safeJob, agentProvider: job.provider });
}

function eventsHandler(req, res) {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).end();
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();
  const after = Number(req.query.after || 0);
  for (const event of job.events.filter((item) => (after ? item.id >= after : true))) res.write(`data: ${JSON.stringify(event)}\n\n`);
  const listener = (event) => res.write(`data: ${JSON.stringify(event)}\n\n`);
  job.listeners.add(listener);
  const keepAlive = setInterval(() => res.write(': ping\n\n'), 15000);
  req.on('close', () => {
    clearInterval(keepAlive);
    job.listeners.delete(listener);
  });
}

function localStopHandler(req, res) {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: '任务不存在' });
  if (job.process && job.status === 'running') {
    job.stopRequested = true;
    if (!job.process.kill('SIGINT')) {
      job.stopRequested = false;
      return res.status(503).json({ error: '停止信号未送达，请重试' });
    }
  }
  res.json({ ok: true });
}

async function localFollowUpHandler(req, res) {
  const job = jobs.get(req.params.id);
  const prompt = String(req.body?.prompt || '').trim();
  if (!job) return res.status(404).json({ error: '任务不存在' });
  if (!prompt) return res.status(400).json({ error: '请输入后续指令' });
  if (job.status === 'running') return res.status(409).json({ error: '当前任务仍在运行' });
  if (!job.threadId) return res.status(409).json({ error: '该任务无法继续，请新建任务' });
  if (job.nativeSession) {
    try {
      const session = await nativeSessions.read(job.provider, job.cwd, job.threadId);
      if (!session.canResume) return res.status(409).json({ error: '原生会话被终端占用，请先退出原 CLI' });
    } catch (error) { return res.status(error.status || 502).json({ error: error.message }); }
    // Recheck after the asynchronous read: another paired device may have won.
    if ([...jobs.values()].some(other => other.provider === job.provider && other.threadId === job.threadId && ['running', 'queued'].includes(other.status))) {
      return res.status(409).json({ error: '该会话正在执行，请稍后再试' });
    }
  }
  launch(job, prompt, true);
  res.json({ ok: true });
}

app.get('/api/health', async (req, res) => {
  const local = isLoopbackRequest(req);
  const device = local ? null : await authenticatedDevice(req);
  res.json({
    ok: true,
    agent: defaultAgentLabel,
    defaultProvider,
    providers: availableProviders(),
    publicUrl: process.env.PANEL_PUBLIC_URL || '',
    mode: 'local',
    name: agentName,
    pairingRequired: pairingRequired && !local,
    paired: !pairingRequired || local || Boolean(device),
    device,
    demoAvailable: true,
    connector: connectorRelease,
    instanceId: deduplication.instanceId,
    speech: speechConfiguration(),
    e2ee: e2eeManager.publicInfo(),
  });
});

installE2EERoutes(app, { manager: e2eeManager, getApiPort: () => apiServer.address()?.port || port });
installRelayAuthorization(app, { store: pairingStore, origins: connectorRelayConfig().origins, setCookie: setDeviceCookie });

app.post('/api/pair', async (req, res) => {
  if (!canAttemptPairing(req)) return res.status(429).json({ error: '配对尝试过多，请 10 分钟后重试' });
  try {
    const paired = await pairingStore.exchange(req.body?.code, {
      name: req.body?.deviceName,
      userAgent: req.headers['user-agent'],
    });
    setDeviceCookie(req, res, paired.token);
    res.status(201).json({ ok: true, device: paired.device });
  } catch (error) {
    res.status(400).json({ error: error.message || '配对失败' });
  }
});

app.post('/api/pairing-codes', (req, res) => {
  if (!isLoopbackRequest(req)) return res.status(403).json({ error: '只能在 Agent 电脑上生成配对码' });
  try {
    const publicUrl = parsePublicUrl(req.body?.publicUrl || `${req.protocol}://${req.get('host')}`);
    const pairing = pairingStore.createCode();
    const pairingUrl = new URL(publicUrl);
    pairingUrl.searchParams.set('pair', pairing.code);
    pairingUrl.searchParams.set('fp', e2eeIdentity.fingerprint.shortCode);
    res.status(201).json({ ...pairing, e2eeFingerprint: e2eeIdentity.fingerprint.shortCode, pairingUrl: pairingUrl.toString() });
  } catch (error) {
    res.status(400).json({ error: error.message || '无法生成配对码' });
  }
});

app.get('/api/devices', (req, res) => {
  if (!isLoopbackRequest(req)) return res.status(403).json({ error: '只能在 Agent 电脑上管理设备' });
  res.json({ devices: pairingStore.listDevices() });
});

app.delete('/api/devices/:id', async (req, res) => {
  if (!isLoopbackRequest(req)) return res.status(403).json({ error: '只能在 Agent 电脑上管理设备' });
  const revoked = await pairingStore.revoke(req.params.id);
  res.status(revoked ? 200 : 404).json(revoked ? { ok: true } : { error: '设备不存在' });
});

// The controller serves a public pairing shell; its router independently
// authenticates every status/control endpoint, even when Panel pairing is off.
const controllerTarget = process.env.PANEL_CONTROLLER_TARGET || 'codex-app';
let controllerHub;
if (process.env.PANEL_DESKTOP_CONTROLLER === '1' && !['codex-app', 'claude-code', 'claude-app'].includes(controllerTarget)) throw new Error('不支持的外设目标');
if (process.env.PANEL_DESKTOP_CONTROLLER === '1' && (process.platform === 'darwin' || controllerTarget === 'claude-code')) {
  const unified = process.env.PANEL_CONTROLLER_UNIFIED === '1';
  const managed = unified || controllerTarget === 'claude-code' ? new ManagedClaude({stateFile:process.env.PANEL_MANAGED_STATE || ((process.env.PANEL_DEVICE_STORE || path.join(appRoot,'.vibe-panel/controller-devices.json')) + '.managed.json')}) : null;
  const restoredManaged = managed ? await managed.restoreSaved() : false;
  if (!restoredManaged && unified && managed && process.env.PANEL_CONTROLLER_RESTORE) {
    try {
      const snapshot = JSON.parse(await readFile(process.env.PANEL_CONTROLLER_RESTORE,'utf8'));
      await managed.restore(snapshot);
      managed.checkpoint();
      await rm(process.env.PANEL_CONTROLLER_RESTORE);
    } catch(error) { if (error.code !== 'ENOENT') throw error; }
  }
  const liveSpeech = process.env.PANEL_LIVE_SPEECH === '1' ? new LiveSpeech() : null;
  liveSpeech?.start();
  process.once('exit', () => { liveSpeech?.close(); managed?.close(); });
  process.once('SIGTERM', () => { liveSpeech?.close(); managed?.close(); process.exit(0); });
  process.once('SIGINT', () => { liveSpeech?.close(); managed?.close(); process.exit(0); });
  let controller = new DesktopController({ title: process.env.PANEL_DESKTOP_THREAD?.trim() || '',
    ...(controllerTarget === 'claude-app' ? { provider: 'claude', target: 'claude-app' } : {}),
    ...(managed ? { driver: request => managed.driver(request), provider: 'claude', target: 'claude-code' } : {}) });
  if (managed) managed.onClosed = () => { controller.binding = null; };
  if (unified) {
    const code = new DesktopController({title:'',provider:'claude',target:'claude-code',driver:r=>managed.driver(r)});
    const controllers = {'claude-code':code};
    if (process.platform === 'darwin') {
      controllers['codex-app'] = new DesktopController({title:'',target:'codex-app'});
      controllers['claude-app'] = new DesktopController({title:'',target:'claude-app',provider:'claude'});
    }
    controller = controllerHub = new ControllerHub(controllers,controllerTarget,(process.env.PANEL_DEVICE_STORE || path.join(appRoot,'.vibe-panel/controller-devices.json')) + '.target.json');
    managed.onClosed = () => { code.binding = null; };
  }
  app.use('/api/desktop-controller', desktopControllerRouter({
    controller,
    managed,
    connectionInfo: async () => {
      const identity = JSON.parse(await readFile(process.env.PANEL_RELAY_STATE || path.join(appRoot,'.vibe-panel/controller-relay.json'),'utf8'));
      if (!/^[A-Za-z0-9_-]{43}$/.test(identity.connectorId)) throw new Error('连接信息不可用');
      const url = new URL(connectorRelayConfig().publicOrigin);
      if (url.protocol === 'wss:') url.protocol = 'https:';
      if (url.protocol === 'ws:') url.protocol = 'http:';
      return {entry:`${url.origin}/app?relay=${identity.connectorId}&next=controller`,controller:`${url.origin}/api/desktop-controller/view?relay=${identity.connectorId}`};
    },
    authenticate: authenticatedDevice,
    correctTranscript,
    liveSpeech,
  }));
}

app.use('/api', async (req, res, next) => {
  if (!pairingRequired || isLoopbackRequest(req)) return next();
  try {
    const device = await authenticatedDevice(req);
    if (!device) return res.status(401).json({ error: '设备尚未配对', code: 'PAIRING_REQUIRED' });
    req.panelDevice = device;
    next();
  } catch {
    res.status(500).json({ error: '无法验证设备授权' });
  }
});

installP2PRoutes(app, { p2pManager });

app.use('/api', deduplication.middleware);

app.get('/api/diagnostics', async (req, res) => {
  try { res.setHeader('Cache-Control', 'no-store'); res.json(await collectDiagnostics()); }
  catch { res.status(503).json({ error: '版本诊断暂时不可用，请稍后重试或重启电脑 Connector' }); }
});


app.post('/api/transcriptions', async (req, res) => {
  try {
    const expectedBinding = req.body?.bindingId;
    if (controllerHub && (!expectedBinding || expectedBinding !== controllerHub.status().bindingId)) return res.status(409).json({error:'电脑目标已变化，请刷新连接并确认目标后再录音'});
    const provider = process.env.PANEL_DESKTOP_CONTROLLER === '1' ? (controllerHub?.provider || (controllerTarget === 'codex-app' ? 'codex' : 'claude')) : (req.body?.agentProvider || defaultProvider);
    if (!['codex', 'claude'].includes(provider)) return res.status(400).json({ error: '不支持的纠错模式' });
    const started = Date.now();
    const original = await transcribeAudio(req.body?.audio, req.body?.language);
    // Leave room to deliver the original text before the Relay's 60s deadline.
    let correctionStatus = 'skipped';
    const text = controllerHub && expectedBinding !== controllerHub.status().bindingId ? original : await correctTranscript(original, { provider, timeoutMs: 50000 - (Date.now() - started), onStatus: status => { correctionStatus = status; } });
    res.json({ text, correction: { provider, status: correctionStatus } });
  } catch (error) {
    const failure = error.status ? error : speechFailure(error);
    res.status(failure.status).json({ error: failure.message, code: failure.code || 'INVALID_RECORDING' });
  }
});

app.get('/api/native-sessions', async (req, res) => {
  try {
    const provider = req.query.provider || defaultProvider;
    const result = await nativeSessions.list(provider, req.query.workspace, req.query.cursor);
    res.setHeader('Cache-Control', 'no-store');
    res.json(result);
  } catch (error) {
    res.status(error.status || 502).json({ error: error.message || '无法读取原生会话' });
  }
});

app.get('/api/native-sessions/:provider/:id', async (req, res) => {
  try {
    const provider = req.params.provider;
    res.setHeader('Cache-Control', 'no-store');
    res.json(await nativeSessions.read(provider, req.query.workspace, req.params.id));
  } catch (error) {
    res.status(error.status || 502).json({ error: error.message || '无法读取原生会话' });
  }
});

app.post('/api/native-sessions/:provider/:id/release', async (req, res) => {
  const { provider, id } = req.params;
  const key = `${provider}:${id}`;
  if (nativeReservations.has(key) || [...jobs.values()].some(job => job.provider === provider && job.threadId === id && ['queued', 'running'].includes(job.status))) {
    return res.status(409).json({ state: 'error', error: '该会话正在由 Panel 执行或交接，请稍后重试' });
  }
  nativeReservations.add(key);
  try { res.json(await nativeSessions.release(provider, req.body?.cwd, id)); }
  catch (error) { res.status(error.status || 502).json({ state: error.state || 'error', error: error.message || '无法释放终端' }); }
  finally { nativeReservations.delete(key); }
});

function launchManagedCodex(job, prompt) {
  job.status = 'running'; job.startedAt = Date.now(); job.result = '';
  push(job, { type: 'status', status: 'running', text: 'Codex 原生会话已接管' });
  const unsubscribe = codexRuntime.subscribe(job.threadId, (message) => {
    const p = message.params || {};
    const delta = p.delta || p.text || p.item?.text;
    if (message.method?.includes('agentMessage/delta') && delta) { job.result += String(delta); push(job, { type: 'message', text: String(delta), delta: true }); }
    if (message.method?.includes('item/completed') && p.item?.type === 'agentMessage' && p.item.text) { job.result = p.item.text; push(job, { type: 'message', text: p.item.text }); }
    if (message.method?.includes('turn/completed')) { job.status = 'completed'; job.finishedAt = Date.now(); push(job, { type: 'status', status: 'completed', text: '任务完成' }); unsubscribe(); }
  });
  codexRuntime.turn(job.threadId, job.cwd, prompt).catch((error) => { job.status = 'failed'; job.finishedAt = Date.now(); job.agentError = error.message; push(job, { type: 'status', status: 'failed', text: job.agentError }); unsubscribe(); });
}

app.post('/api/native-sessions/:provider/:id/resume', async (req, res) => {
  const { provider, id } = req.params;
  const key = `${provider}:${id}`;
  const prompt = String(req.body?.prompt || '').trim();
  if (!prompt) return res.status(400).json({ error: '请输入后续指令' });
  if (req.body?.terminalReleased !== true) return res.status(409).json({ error: '请先退出原终端会话，并确认在手机继续' });
  if (nativeReservations.has(key) || [...jobs.values()].some(job => job.provider === provider && job.threadId === id && ['queued', 'running'].includes(job.status))) {
    return res.status(409).json({ error: '该原生会话正在由 Panel 执行' });
  }
  nativeReservations.add(key);
  try {
    const session = await nativeSessions.read(provider, req.body?.cwd, id);
    if (!session.canResume) return res.status(409).json({ error: '会话仍被终端占用，请退出原 CLI 后重试' });
    const job = createJob(session.title, session.cwd);
    job.provider = provider;
    job.threadId = id;
    job.nativeSession = { id, provider };
    jobs.set(job.id, job);
    // File-backed handoff works with every supported Codex CLI. The native
    // transcript reader reloads the JSONL after each turn; never run a second
    // writer while the user's terminal owns the session.
    launch(job, prompt, true);
    res.status(201).json({ id: job.id });
  } catch (error) {
    res.status(error.status || 502).json({ error: error.message || '无法接续原生会话' });
  } finally { nativeReservations.delete(key); }
});

app.post('/api/workspaces', async (req, res) => {
  try {
    const remote = parseRemoteConnection(req.body?.connection);
    if (!remote) return localWorkspaceHandler(req, res);
    const payload = await remoteJson(remote, '/bridge/workspaces', {
      method: 'POST', body: JSON.stringify({ path: req.body?.path }),
    });
    res.json(payload);
  } catch (error) {
    res.status(error.status || 502).json({ error: error.message || '无法读取远程目录' });
  }
});

app.post('/api/connections/test', async (req, res) => {
  try {
    const remote = parseRemoteConnection(req.body?.connection);
    if (!remote) return res.json({ ok: true, mode: 'local', name: agentName, agent: defaultAgentLabel, defaultProvider, providers: availableProviders() });
    const health = await remoteJson(remote, '/bridge/health', {}, 6000);
    res.json({ ok: true, mode: 'remote', name: health.name || 'Remote Agent', agent: health.agent || 'Codex CLI' });
  } catch (error) {
    res.status(502).json({ error: error.message || '无法连接远程 Agent' });
  }
});

app.post('/api/captures', async (req, res) => {
  try {
    const remote = parseRemoteConnection(req.body?.connection);
    if (!remote) return localCaptureHandler(req, res);
    const payload = await remoteJson(remote, '/bridge/captures', {
      method: 'POST', body: JSON.stringify({ cwd: req.body?.cwd, image: req.body?.image }),
    }, 30000);
    res.status(201).json(payload);
  } catch (error) {
    res.status(error.status || 502).json({ error: error.message || '远程截图保存失败' });
  }
});

app.post('/api/jobs', async (req, res) => {
  const prompt = String(req.body?.prompt || '').trim();
  if (!prompt) return res.status(400).json({ error: '请输入任务内容' });
  try {
    const remote = parseRemoteConnection(req.body?.connection);
    if (!remote) return localCreateJobHandler(req, res);
    const cwd = String(req.body?.cwd || '').trim();
    if (!cwd) return res.status(400).json({ error: '请输入远程工作目录' });
    const payload = await remoteJson(remote, '/bridge/jobs', {
      method: 'POST', body: JSON.stringify({ prompt, cwd, agentProvider: req.body?.agentProvider ?? req.body?.provider }),
    }, 30000);
    const job = createJob(prompt, cwd);
    job.remote = { ...remote, id: payload.id };
    jobs.set(job.id, job);
    void pumpRemoteEvents(job);
    res.status(201).json({ id: job.id });
  } catch (error) {
    res.status(502).json({ error: error.message || '远程任务启动失败' });
  }
});

app.get('/api/jobs/:id', getJobHandler);
app.get('/api/jobs/:id/events', eventsHandler);

// Browsers on the same Connector share the server-side job list. This lets a
// phone paired through Relay see tasks created in the desktop browser too.
app.get('/api/jobs', (req, res) => {
  const items = [...jobs.values()]
    .sort((a, b) => b.createdAt - a.createdAt)
    .filter((job, index) => index < 100 || !terminalStatuses.has(job.status))
    .map((job) => ({
      id: job.id, prompt: job.prompt, cwd: job.cwd, status: job.status,
      createdAt: job.createdAt, startedAt: job.startedAt, finishedAt: job.finishedAt,
      revision: job.revision,
      agentProvider: job.provider,
    }));
  res.setHeader('Cache-Control', 'no-store');
  res.json({ jobs: items });
});

app.post('/api/jobs/:id/stop', async (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: '任务不存在' });
  if (!job.remote) return localStopHandler(req, res);
  try {
    await remoteJson(job.remote, `/bridge/jobs/${job.remote.id}/stop`, { method: 'POST' });
    res.json({ ok: true });
  } catch (error) {
    res.status(502).json({ error: error.message || '无法停止远程任务' });
  }
});

app.post('/api/jobs/:id/follow-up', async (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: '任务不存在' });
  if (!job.remote) return localFollowUpHandler(req, res);
  const prompt = String(req.body?.prompt || '').trim();
  if (!prompt) return res.status(400).json({ error: '请输入后续指令' });
  if (job.status === 'running') return res.status(409).json({ error: '当前任务仍在运行' });
  try {
    await remoteJson(job.remote, `/bridge/jobs/${job.remote.id}/follow-up`, {
      method: 'POST', body: JSON.stringify({ prompt }),
    }, 30000);
    job.status = 'queued';
    job.result = '';
    job.startedAt = null;
    job.finishedAt = null;
    void pumpRemoteEvents(job);
    res.json({ ok: true });
  } catch (error) {
    res.status(502).json({ error: error.message || '无法继续远程任务' });
  }
});

app.use(releaseCacheHeaders);
app.use(express.static(path.join(appRoot, 'dist')));
app.use((req, res, next) => {
  if (req.method !== 'GET' || req.path.startsWith('/api/')) return next();
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(appRoot, 'dist', 'index.html'));
});

const apiServer = app.listen(port, '127.0.0.1', () => console.log(`Vibe Panel API: http://127.0.0.1:${apiServer.address().port}`));

function tokenMatches(candidate) {
  const expected = Buffer.from(bridgeToken);
  const received = Buffer.from(candidate || '');
  return expected.length === received.length && timingSafeEqual(expected, received);
}

if (bridgeToken) {
  const bridge = express();
  bridge.use(express.json({ limit: '12mb' }));
  bridge.use((req, res, next) => {
    const authorization = String(req.headers.authorization || '');
    if (!tokenMatches(authorization.replace(/^Bearer\s+/i, ''))) return res.status(401).json({ error: '远程配对令牌无效' });
    next();
  });
  bridge.get('/bridge/health', (_req, res) => res.json({ ok: true, name: agentName, agent: defaultAgentLabel, defaultProvider }));
  bridge.post('/bridge/workspaces', localWorkspaceHandler);
  bridge.post('/bridge/captures', localCaptureHandler);
  bridge.post('/bridge/jobs', localCreateJobHandler);
  bridge.get('/bridge/jobs/:id', getJobHandler);
  bridge.get('/bridge/jobs/:id/events', eventsHandler);
  bridge.post('/bridge/jobs/:id/stop', localStopHandler);
  bridge.post('/bridge/jobs/:id/follow-up', localFollowUpHandler);
  bridge.listen(bridgePort, bridgeHost, () => console.log(`Remote Agent Bridge: http://${bridgeHost}:${bridgePort}/bridge`));
}
