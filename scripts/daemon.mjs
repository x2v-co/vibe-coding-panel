import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { daemonPaths, daemonStatus, installDaemon, uninstallDaemon } from '../server/daemon.js';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rawArgs = process.argv.slice(2).filter((arg) => arg !== '--daemon');
const controller = rawArgs.includes('--controller');
const json = rawArgs.includes('--json');
const action = rawArgs.find((arg) => !arg.startsWith('-')) || 'status';

function printUsage() {
  console.log([
    'Usage: node scripts/daemon.mjs <install|status|uninstall|logs> [--controller] [--json]',
    '  install    Install and start Vibe Panel Connector as a windowless background service',
    '  status     Show service status, E2EE fingerprint, mobile URL, and log path',
    '  uninstall  Stop and remove the background service',
    '  logs       Print recent lines from the background service log',
  ].join('\n'));
}

try {
  if (action === 'install') {
    const result = await installDaemon({ projectRoot, controller });
    if (json) console.log(JSON.stringify(result));
    else {
      console.log(`已安装并启动 Vibe Panel 后台守护服务（${result.platform}）。`);
      console.log(`服务配置：${result.serviceFile}`);
      console.log(`运行日志：${result.logFile}`);
      console.log('稍等数秒后运行 `npm run daemon:status` 查看手机链接与 E2EE 安全指纹。');
    }
  } else if (action === 'uninstall' || action === 'remove' || action === 'stop') {
    const result = await uninstallDaemon({});
    if (json) console.log(JSON.stringify(result));
    else console.log(`已停止并移除 Vibe Panel 后台守护服务（${result.serviceFile}）。`);
  } else if (action === 'status') {
    const status = await daemonStatus({});
    if (json) console.log(JSON.stringify(status, null, 2));
    else {
      console.log(`后台服务：${status.running ? '运行中' : status.installed ? '已安装（未运行）' : '未安装'} (${status.detail})`);
      console.log(`服务配置：${status.serviceFile}`);
      console.log(`运行日志：${status.logFile}`);
      if (status.snapshot) {
        if (status.snapshot.e2eeFingerprint) console.log(`E2EE 安全指纹：${status.snapshot.e2eeFingerprint}`);
        if (status.snapshot.mobileUrl) console.log(`手机访问地址：${status.snapshot.mobileUrl}`);
        if (status.snapshot.apiPort) console.log(`本机端口：${status.snapshot.apiPort} (PID ${status.snapshot.pid})`);
        if (status.snapshot.startedAt) console.log(`最近启动：${status.snapshot.startedAt}`);
      }
    }
  } else if (action === 'logs') {
    const { logFile } = daemonPaths({});
    try {
      const content = await readFile(logFile, 'utf8');
      const lines = content.trim().split(/\r?\n/);
      console.log(lines.slice(-80).join('\n'));
    } catch (error) {
      if (error.code === 'ENOENT') console.log(`暂无日志文件：${logFile}`);
      else throw error;
    }
  } else {
    printUsage();
    process.exitCode = 1;
  }
} catch (error) {
  if (json) console.log(JSON.stringify({ ok: false, error: error.message }));
  else console.error(`Daemon error: ${error.message}`);
  process.exitCode = 1;
}
