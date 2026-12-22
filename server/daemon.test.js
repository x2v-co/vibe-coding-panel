import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  LINUX_SERVICE,
  MAC_LABEL,
  WINDOWS_TASK,
  daemonPaths,
  daemonStatus,
  installDaemon,
  renderLaunchdPlist,
  renderSystemdUnit,
  renderWindowsLauncher,
  uninstallDaemon,
} from './daemon.js';

test('daemon templates render valid macOS launchd, Linux systemd and Windows VBS configs', () => {
  const plist = renderLaunchdPlist({
    nodePath: '/opt/homebrew/bin/node',
    projectRoot: '/Users/demo/vibe-panel',
    controller: true,
    logFile: '/Users/demo/.vibe-panel/logs/connector.log',
    envPath: '/opt/homebrew/bin:/usr/bin',
  });
  assert.ok(plist.includes(`<string>${MAC_LABEL}</string>`));
  assert.ok(plist.includes('<string>--controller</string>'));
  assert.ok(plist.includes('<key>KeepAlive</key>'));

  const unit = renderSystemdUnit({
    nodePath: '/usr/bin/node',
    projectRoot: '/home/demo/vibe-panel',
    controller: false,
    logFile: '/home/demo/.vibe-panel/logs/connector.log',
  });
  assert.ok(unit.includes('Restart=always'));
  assert.ok(unit.includes('ExecStart="/usr/bin/node" "/home/demo/vibe-panel/scripts/launch.mjs"'));

  const vbs = renderWindowsLauncher({
    nodePath: 'C:\\Program Files\\nodejs\\node.exe',
    projectRoot: 'C:\\Users\\demo\\vibe-panel',
    controller: true,
    logFile: 'C:\\Users\\demo\\.vibe-panel\\logs\\connector.log',
  });
  assert.ok(vbs.includes('WScript.Shell'));
  assert.ok(vbs.includes('--controller'));
  assert.ok(vbs.includes('connector.log'));
  assert.ok(vbs.includes('2>&1'));
  assert.ok(vbs.includes(', 0, False'));
});

test('installDaemon, daemonStatus and uninstallDaemon work across darwin, linux and win32', async () => {
  for (const platform of ['darwin', 'linux', 'win32']) {
    const homeDir = await mkdtemp(path.join(tmpdir(), `vibe-daemon-${platform}-`));
    const calls = [];
    const exec = (cmd, args) => {
      calls.push([cmd, ...args]);
      if (cmd === 'launchctl' && args[0] === 'print') return { status: 0, stdout: 'state = running\n', stderr: '' };
      if (cmd === 'systemctl' && args[1] === 'is-active') return { status: 0, stdout: 'active\n', stderr: '' };
      if (cmd === 'schtasks' && args[0] === '/Query') return { status: 0, stdout: 'Status: Running\r\n', stderr: '' };
      return { status: 0, stdout: '', stderr: '' };
    };
    try {
      const installed = await installDaemon({
        platform,
        homeDir,
        nodePath: '/usr/bin/node',
        projectRoot: '/opt/vibe-panel',
        uid: 501,
        exec,
      });
      assert.equal(installed.ok, true);
      const written = await readFile(installed.serviceFile, 'utf8');
      assert.ok(written.length > 20);

      const paths = daemonPaths({ platform, homeDir });
      await writeFile(paths.statusFile, JSON.stringify({ pid: 1234, e2eeFingerprint: 'ABCD-2345', apiPort: 8787 }));

      const status = await daemonStatus({ platform, homeDir, uid: 501, exec });
      assert.equal(status.installed, true);
      assert.equal(status.running, true);
      assert.equal(status.snapshot.e2eeFingerprint, 'ABCD-2345');

      const removed = await uninstallDaemon({ platform, homeDir, uid: 501, exec });
      assert.equal(removed.ok, true);
      await assert.rejects(readFile(installed.serviceFile, 'utf8'), { code: 'ENOENT' });

      if (platform === 'darwin') assert.ok(calls.some((c) => c[0] === 'launchctl' && c[1] === 'bootstrap'));
      if (platform === 'linux') assert.ok(calls.some((c) => c[0] === 'systemctl' && c.includes(LINUX_SERVICE)));
      if (platform === 'win32') assert.ok(calls.some((c) => c[0] === 'schtasks' && c.includes(WINDOWS_TASK)));
    } finally {
      await rm(homeDir, { recursive: true, force: true });
    }
  }
});
