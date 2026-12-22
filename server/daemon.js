import { spawnSync } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

export const MAC_LABEL = 'app.vibe-panel.connector';
export const LINUX_SERVICE = 'vibe-panel-connector.service';
export const WINDOWS_TASK = 'VibePanelConnector';

function xmlEscape(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function daemonPaths({ platform = process.platform, homeDir = homedir() } = {}) {
  const stateDir = path.join(homeDir, '.vibe-panel');
  const logDir = path.join(stateDir, 'logs');
  const logFile = path.join(logDir, 'connector.log');
  const statusFile = path.join(stateDir, 'connector-status.json');
  if (platform === 'darwin') {
    return {
      platform,
      stateDir,
      logDir,
      logFile,
      statusFile,
      serviceFile: path.join(homeDir, 'Library', 'LaunchAgents', `${MAC_LABEL}.plist`),
    };
  }
  if (platform === 'linux') {
    return {
      platform,
      stateDir,
      logDir,
      logFile,
      statusFile,
      serviceFile: path.join(homeDir, '.config', 'systemd', 'user', LINUX_SERVICE),
    };
  }
  return {
    platform,
    stateDir,
    logDir,
    logFile,
    statusFile,
    serviceFile: path.join(stateDir, 'vibe-panel-connector.vbs'),
  };
}

export function renderLaunchdPlist({ nodePath, projectRoot, controller = false, logFile, envPath = process.env.PATH || '' }) {
  const args = [nodePath, path.posix.join(projectRoot, 'scripts', 'launch.mjs')];
  if (controller) args.push('--controller');
  const envEntries = {
    PATH: envPath || '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin',
  };
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${xmlEscape(MAC_LABEL)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    ...args.map((arg) => `    <string>${xmlEscape(arg)}</string>`),
    '  </array>',
    '  <key>WorkingDirectory</key>',
    `  <string>${xmlEscape(projectRoot)}</string>`,
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <true/>',
    '  <key>ThrottleInterval</key>',
    '  <integer>5</integer>',
    '  <key>StandardOutPath</key>',
    `  <string>${xmlEscape(logFile)}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${xmlEscape(logFile)}</string>`,
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    ...Object.entries(envEntries).flatMap(([k, v]) => [
      `    <key>${xmlEscape(k)}</key>`,
      `    <string>${xmlEscape(v)}</string>`,
    ]),
    '  </dict>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

export function renderSystemdUnit({ nodePath, projectRoot, controller = false, logFile, envPath = process.env.PATH || '' }) {
  const quote = (value) => `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  const args = [quote(nodePath), quote(path.posix.join(projectRoot, 'scripts', 'launch.mjs'))];
  if (controller) args.push('--controller');
  return [
    '[Unit]',
    'Description=Vibe Panel Connector (Background Daemon)',
    'After=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    `WorkingDirectory=${quote(projectRoot)}`,
    `ExecStart=${args.join(' ')}`,
    'Restart=always',
    'RestartSec=3',
    `Environment="PATH=${String(envPath || '/usr/local/bin:/usr/bin:/bin').replace(/"/g, '\\"')}"`,
    `StandardOutput=append:${logFile}`,
    `StandardError=append:${logFile}`,
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

export function renderWindowsLauncher({ nodePath, projectRoot, controller = false, logFile = '' }) {
  const script = path.win32.join(projectRoot, 'scripts', 'launch.mjs');
  const inner = `"${nodePath}" "${script}"${controller ? ' --controller' : ''}${logFile ? ` >> "${logFile}" 2>&1` : ''}`;
  const escaped = inner.replace(/"/g, '""');
  return [
    'Set shell = CreateObject("WScript.Shell")',
    `shell.CurrentDirectory = "${projectRoot.replace(/"/g, '""')}"`,
    `shell.Run "cmd.exe /c ""${escaped}""", 0, False`,
    '',
  ].join('\r\n');
}

function defaultExec(command, args) {
  return spawnSync(command, args, { encoding: 'utf8', timeout: 15000 });
}

export async function installDaemon({
  platform = process.platform,
  homeDir = homedir(),
  nodePath = process.execPath,
  projectRoot,
  controller = false,
  envPath = process.env.PATH || '',
  uid = typeof process.getuid === 'function' ? process.getuid() : 501,
  exec = defaultExec,
}) {
  const paths = daemonPaths({ platform, homeDir });
  await mkdir(paths.logDir, { recursive: true });
  await mkdir(path.dirname(paths.serviceFile), { recursive: true });

  if (platform === 'darwin') {
    const content = renderLaunchdPlist({ nodePath, projectRoot, controller, logFile: paths.logFile, envPath });
    await writeFile(paths.serviceFile, content, 'utf8');
    const domain = `gui/${uid}`;
    exec('launchctl', ['bootout', `${domain}/${MAC_LABEL}`]);
    const boot = exec('launchctl', ['bootstrap', domain, paths.serviceFile]);
    if (boot.status !== 0) {
      throw new Error(`launchctl bootstrap failed: ${(boot.stderr || boot.stdout || '').trim()}`);
    }
    exec('launchctl', ['kickstart', '-k', `${domain}/${MAC_LABEL}`]);
    return { ok: true, platform, serviceFile: paths.serviceFile, logFile: paths.logFile, label: MAC_LABEL };
  }

  if (platform === 'linux') {
    const content = renderSystemdUnit({ nodePath, projectRoot, controller, logFile: paths.logFile, envPath });
    await writeFile(paths.serviceFile, content, 'utf8');
    const reload = exec('systemctl', ['--user', 'daemon-reload']);
    if (reload.status !== 0) {
      throw new Error(`systemctl --user daemon-reload failed: ${(reload.stderr || reload.stdout || '').trim()}`);
    }
    const enable = exec('systemctl', ['--user', 'enable', '--now', LINUX_SERVICE]);
    if (enable.status !== 0) {
      throw new Error(`systemctl --user enable failed: ${(enable.stderr || enable.stdout || '').trim()}`);
    }
    return { ok: true, platform, serviceFile: paths.serviceFile, logFile: paths.logFile, service: LINUX_SERVICE };
  }

  if (platform === 'win32') {
    const content = renderWindowsLauncher({ nodePath, projectRoot, controller, logFile: paths.logFile });
    await writeFile(paths.serviceFile, content, 'utf8');
    const create = exec('schtasks', [
      '/Create', '/SC', 'ONLOGON', '/RL', 'LIMITED', '/F',
      '/TN', WINDOWS_TASK,
      '/TR', `wscript.exe "${paths.serviceFile}"`,
    ]);
    if (create.status !== 0) {
      throw new Error(`schtasks /Create failed: ${(create.stderr || create.stdout || '').trim()}`);
    }
    exec('schtasks', ['/Run', '/TN', WINDOWS_TASK]);
    return { ok: true, platform, serviceFile: paths.serviceFile, logFile: paths.logFile, task: WINDOWS_TASK };
  }

  throw new Error(`Unsupported platform for background daemon: ${platform}`);
}

export async function uninstallDaemon({
  platform = process.platform,
  homeDir = homedir(),
  uid = typeof process.getuid === 'function' ? process.getuid() : 501,
  exec = defaultExec,
}) {
  const paths = daemonPaths({ platform, homeDir });
  if (platform === 'darwin') {
    exec('launchctl', ['bootout', `gui/${uid}/${MAC_LABEL}`]);
  } else if (platform === 'linux') {
    exec('systemctl', ['--user', 'disable', '--now', LINUX_SERVICE]);
    exec('systemctl', ['--user', 'daemon-reload']);
  } else if (platform === 'win32') {
    exec('schtasks', ['/End', '/TN', WINDOWS_TASK]);
    exec('schtasks', ['/Delete', '/F', '/TN', WINDOWS_TASK]);
  } else {
    throw new Error(`Unsupported platform for background daemon: ${platform}`);
  }
  await rm(paths.serviceFile, { force: true });
  return { ok: true, platform, serviceFile: paths.serviceFile };
}

export async function daemonStatus({
  platform = process.platform,
  homeDir = homedir(),
  uid = typeof process.getuid === 'function' ? process.getuid() : 501,
  exec = defaultExec,
}) {
  const paths = daemonPaths({ platform, homeDir });
  let installed = false;
  try {
    await readFile(paths.serviceFile, 'utf8');
    installed = true;
  } catch { installed = false; }

  let running = false;
  let detail = '';
  if (platform === 'darwin') {
    const result = exec('launchctl', ['print', `gui/${uid}/${MAC_LABEL}`]);
    running = result.status === 0 && /state\s*=\s*running/i.test(result.stdout || '');
    detail = running ? 'launchd running' : installed ? 'launchd loaded/idle' : 'not installed';
  } else if (platform === 'linux') {
    const result = exec('systemctl', ['--user', 'is-active', LINUX_SERVICE]);
    running = result.status === 0 && (result.stdout || '').trim() === 'active';
    detail = (result.stdout || result.stderr || '').trim() || (installed ? 'inactive' : 'not installed');
  } else if (platform === 'win32') {
    const result = exec('schtasks', ['/Query', '/TN', WINDOWS_TASK, '/FO', 'LIST']);
    running = result.status === 0 && /Running/i.test(result.stdout || '');
    detail = running ? 'scheduled task running' : installed ? 'scheduled task registered' : 'not installed';
  }

  let snapshot = null;
  try {
    snapshot = JSON.parse(await readFile(paths.statusFile, 'utf8'));
  } catch { snapshot = null; }

  return {
    platform,
    installed,
    running,
    detail,
    serviceFile: paths.serviceFile,
    logFile: paths.logFile,
    snapshot,
  };
}
