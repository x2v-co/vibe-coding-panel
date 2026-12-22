# Vibe Panel

[English](README.md) · [项目官网](https://vibe.toolkit.fun/) · [打开 Vibe Panel](https://vibe.toolkit.fun/app) · [Vibe Remote](https://vibe.toolkit.fun/remote)

Vibe Panel 是电脑端 Agent 工作台：连接本机的 Codex、Claude App 或 Claude Code，选择 Workspace，创建和继续任务。Vibe Remote 是配套的手机遥控器，用语音和按键向电脑当前会话追加输入；完整草稿、过程和回复留在 Panel。

无需注册 Vibe Panel 账号、租服务器或安装 Tailscale。电脑上的 Connector 默认连接项目共享 Relay：`https://vibe.toolkit.fun`，继续使用你现有的 Agent 登录和模型服务商配置。

## 电脑控制中心

运行 `npm run connect -- --controller`，把手机文字和语音追加到电脑绑定会话，核对后明确发送。macOS 支持 Codex App / Claude App，Claude Code 使用托管控制台。原 Panel 继续通过 `npm run connect` 启动。

[控制中心安装、配对与恢复指南](docs/controller-quickstart.md)。便携包启动文件同样支持 `--controller`，无需另装 npm。

**首次使用：**在电脑安装并启动一个 Connector，先打开 Vibe Panel 并确认 Agent
已登录，再从 Connector 打开电脑控制中心，用手机扫描二维码。Panel 和 Remote
是同一个 Connector 支持的两个产品入口；手机沿用电脑绑定的 Agent，不需要再次选择客户端。

## 让 Agent 帮你安装

将下面这段话发给**运行在自己电脑上的** Codex、Claude Code 或其他编程 Agent：

```text
请在这台电脑上安装并启动 Vibe Panel Connector。
仓库：https://github.com/x2v-co/vibe-coding-panel
读取下载目录中的 docs/install-for-agents.md，并按指南完成安装。
复用我现有的 Agent 登录、模型和 provider 配置，尽量安装本机 Whisper
语音输入；如果语音暂不可用，单独说明，不要影响文字功能。
确认 Connector 已在线后，展示手机配对二维码或链接，以及停止和再次启动的方法。
账号登录和手机麦克风授权由我完成；实际检查服务后再报告安装成功。
```

[Agent 安装指南](docs/install-for-agents.md)包含系统检测、安装命令、已有目录处理、验证及交付要求。

## 下载便携运行包

[下载 Connector](https://vibe.toolkit.fun/download)：提供 macOS Apple Silicon／Intel、Windows x64 和 Linux x64 版本。内含 Node.js 24 和锁定依赖，完整解压后运行对应启动文件，无需另装 Node 或 npm。仍需安装并登录 Codex／Claude；语音所需 Whisper／ffmpeg 可选安装。当前为未签名的公开预览包。[运行包说明与限制](docs/portable-connector.md) · [版本与校验文件](https://github.com/x2v-co/vibe-coding-panel/releases/latest)。

## 从源码安装：先用 Panel，再启用 Remote

**准备好：**macOS、Windows 10/11 或 Linux 电脑，安装 [Node.js 24 LTS](https://nodejs.org/zh-cn/download)。准备好并登录 Codex、Claude App 或 [Claude Code](https://code.claude.com/docs/zh-CN/setup)，先在对应客户端发送一句话，确认能正常回复。 凭据只放在本机 CLI 登录或本机环境变量里；不要把官方 API Key 存进第三方托管控制台的 BYOK（例如 OpenCode Console）。OpenCode 于 2026-10-17 称约 1.4% 已关联外部供应商的 Console 用户受影响，用户侧亦报告 BYOK Key 可能暴露；开源 CLI 宣称未受影响（[来源](https://x.com/opencode/status/2111519637049319818)）。

1. **下载并解压**[项目 ZIP](https://github.com/x2v-co/vibe-coding-panel/archive/refs/heads/main.zip)。打开解压后的文件夹，不要直接在压缩包里运行。
2. **在电脑上启动**下表对应文件。第一次启动会自动安装 Node 依赖。
3. **打开 Vibe Panel**，选择 Agent 和 Workspace，先发一条文字指令。需要手机输入时，在电脑控制中心启用 Vibe Remote，再扫描二维码配对手机。

| 电脑系统 | 启动方式 |
| --- | --- |
| macOS | 双击 `Vibe Panel.command` |
| Windows | 双击 `Vibe Panel.bat` |
| Linux | 在解压目录运行 `npm install`，再运行 `npm run connect` |

使用期间保持终端打开、电脑唤醒。手机和电脑不必在同一网络。配对码 10 分钟内有效且只能使用一次；已配对的浏览器通常无需重复扫码。

习惯终端操作？安装 Git 后执行：

```bash
git clone https://github.com/x2v-co/vibe-coding-panel.git
cd vibe-coding-panel
npm install
npm run connect
```

下载目录没有启动文件，或出现 `Missing script: "connect"`，说明拿到的是旧包。请看[常见问题](#常见问题)，不要自行补一个空脚本。

## 开启语音输入

文字功能无需语音依赖。便携包用户在电脑运行 `Setup Voice.command`（macOS）、`Setup Voice.bat`（Windows）或 `bash "Setup Voice.sh"`（Linux）；源码用户运行：

```bash
node scripts/launch.mjs --setup-voice
```

安装器自动下载托管 Python 3.11、Whisper、ffmpeg 和 small 模型，验证通过后启用，不修改系统 Python。预留约 3 GB 空间与数分钟下载时间，完成后重启 Connector。已有手动 MLX / Whisper 配置优先。详见[运行包说明](docs/portable-connector.md)和[高级配置](docs/configuration.md)。

手机允许当前网站使用麦克风后，点击 **VOICE INPUT** 开始，说完再点一下结束。识别文字经当前绑定 Agent 的校对服务处理后追加到电脑草稿，可在电脑修改；按 **SEND** 才会执行。校对失败时保留原文。浏览器录音失败时，可上传系统录音文件。

## 选择 Agent

Vibe Panel 中可选择 Codex、Claude App 或 Claude Code；Vibe Remote 沿用电脑已绑定的目标，不需要在手机重复选择。如需双击启动时记住默认选择，在项目内创建 `.vibe-panel/connector.json`：

```json
{"agentProvider":"claude"}
```

改为 `codex` 即可切回。该文件不会提交到 Git；如果设置了 `PANEL_AGENT_PROVIDER` 环境变量，以环境变量为准。Panel 复用 CLI 的凭据和 provider，CLI 自身的授权错误需要先在 CLI 中解决。

## 运行截图

<p align="center">
  <img src="docs/screenshots/runtime/panel-desktop.png" alt="Vibe Panel 桌面运行截图：Micro 布局" width="72%" />
  <img src="docs/screenshots/runtime/panel-mobile.png" alt="Vibe Panel 手机运行截图" width="24%" />
</p>

## 功能与边界

### 接续终端里的原生会话

选择与终端一致的 **Workspace** 和 **Agent**，打开 **任务记录 → 原生会话**，选择对话。页面每 3 秒读取已保存的新消息。Workspace 按实际目录精确匹配，父目录不会包含所有子项目。

发送追问前，先退出终端里的该会话，在 Panel 勾选交接确认、输入指令，点击 **发送并接续原会话**。CLI 使用原 session ID 和已有配置继续执行。回到终端时，等 Panel 执行结束，在对应目录运行页面显示的 `codex resume <id>` 或 `claude --resume <id>`。

这是原生历史同步和会话交接，不是镜像或控制已经打开的终端。检测到会话占用时会阻止接续；不同 CLI 版本、操作系统可用的进程信息不同，所以仍需确认退出原会话，避免两端同时写入。Codex 需要支持 `app-server` 的 `thread/list`、`thread/read`；Claude 读取本地项目记录，支持 `CLAUDE_CONFIG_DIR`。Relay 和本机/直连使用电脑 Connector，旧版 Remote Bridge 模式暂仅展示 Panel 任务。更新后请重启 Connector。

- Panel 的文字与语音输入、图片上传、工作区目录选择，以及 Remote 的手机按键和语音追加。
- Codex 与 Claude Code 实时输出、停止、追问和浏览器历史记录。
- 八种键位布局、四种配色；Micro 支持自定义动作、文案、颜色和 SVG 键帽。
- Vibe Remote 是手机输入配套，不承诺替代完整硬件；尚未接入的 Micro 原生能力会保持灰色并显示说明。
- Micro 语音键：按住说话，松开转写；350 ms 内双击锁定录音，再按一次结束。
- 演示模式和可添加到主屏幕的 HTTPS PWA；演示不会执行真实任务。
- 一次性配对，可在电脑的本地设置中撤销设备授权。

当前 CLI 适配器尚未实现 Micro 原生 Fast mode、批准/拒绝、会话分叉和计划模式，对应按键会说明限制。屏幕捕获取决于桌面浏览器支持，手机使用图片上传。浏览器历史不保证在 Connector 重启后恢复原会话。

## 常见问题

| 问题 | 怎么处理 |
| --- | --- |
| macOS 双击打不开 | 在解压目录打开终端，执行 `bash "Vibe Panel.command"`。 |
| 找不到 `node` / `npm` | 安装 Node.js 24 LTS，关闭终端后重新打开再启动。 |
| `Missing script: "connect"` | 确认当前目录的 `package.json` 有 `connect` 脚本。重新获取当前 Connector 安装包；如果公开包仍缺少脚本，反馈打包问题。 |
| 未检测到可用 Agent / 授权失败 | 直接运行 `codex` 或 `claude`，确认一条真实文字请求可用，Panel 会复用该配置。 |
| 手机提示电脑离线 | 保持 Connector 运行、电脑唤醒，等终端显示“电脑 Connector 已连接”，再扫码。 |
| 配对码过期 | 重启 Connector 获取新码，已配对的浏览器通常无需重配。 |
| Whisper 或 ffmpeg 未检测到 | 完成上面的语音安装后重启，无需激活 Python 虚拟环境。 |
| 更新后语音仍是旧行为 | 先结束正在运行的任务，再重启电脑 Connector，并刷新手机页面。 |

## 隐私与端到端加密

Agent 和 Whisper 都在自己的电脑上运行。通过共享 Relay 连接时，浏览器与电脑 Connector 之间默认启用应用层端到端加密（`vibe-e2ee-v1`：临时 ECDH P-256 + ECDSA P-256 设备签名 + AES-256-GCM 逐帧加密 + TOFU 公钥固定），指令、录音、图片、结果与实时 SSE 流经 Relay 时均为密文帧。可在浏览器 Console 输入 `window.__VIBE_E2EE_STATE__` 实时核对 8 位设备安全指纹，完整安全模型与诚实信任边界见 [docs/security-e2ee.md](docs/security-e2ee.md)；也可[自建 Relay](docs/relay-deployment.md)。Agent 仍会把其工作所需的数据发送给你配置的模型服务商。

不想常开终端窗口？可运行 `npm run daemon:install` 注册为系统级无窗口后台保活服务（支持 macOS `launchd` / Linux `systemd --user` / Windows 计划任务；配合 `npm run daemon:status` / `daemon:logs` / `daemon:uninstall` 管理）。

浏览器保存偏好和演示历史；Panel 任务通过电脑 Connector 内存共享。原生记录保存在 CLI 的本地目录，打开会话时可见消息会经过所选连接传输。电脑保存设备授权哈希，手机通过配对 Cookie 获得授权。可在电脑本地设置中撤销陌生设备。详见 [SECURITY.md](SECURITY.md)。

## 高级使用与开发

纯本机使用、Tailscale/Bridge 和环境变量见[配置说明](docs/configuration.md)；服务维护者可参考 [Relay 部署指南](docs/relay-deployment.md)。普通用户直接使用共享 Relay 即可。

```bash
npm run dev
npm test
npm run check
npm run build
```

开发时打开终端打印的 Vite 地址，通常为 `http://localhost:5178`。开发服务与手机 Connector 启动流程是两回事。

[参与贡献](CONTRIBUTING.md) · [更新记录](CHANGELOG.md) · [产品与发布背景](docs/brand-led-release-route.md) · [MIT 许可证](LICENSE)

本项目与 OpenAI、Codex、Anthropic、Claude Code 没有隶属或背书关系。

## 发布验收状态

四项发布基础工作已实现并通过 CI，详见[启动诊断、跨平台验收、Relay 防护与发布回滚](docs/release-operations.md)。

Android PWA 核心流程、两种 Agent 与测试 Mac 的会话接管均已通过；独立卸载并清理站点数据后的重新配对、安装、桌面启动及 Codex 发送也已通过。此前语音、图片、停止及恢复结果来自早先验收，本次重装未重复测试。

iPhone Safari 核心流程及部分主屏幕应用检查通过，剩余 iPhone 项目尚未在本次版本重复验收。具体设备、覆盖范围和限制见[已知限制](docs/known-issues.md)。当前为公开预览版本。

发布资料：[变更记录](CHANGELOG.md) · [已知限制](docs/known-issues.md) · [隐私说明](https://vibe.toolkit.fun/privacy/) · [使用条款](https://vibe.toolkit.fun/terms/)。

## 内测群

加入 vibe-panel 内测群，反馈问题和需求。

<table>
  <tr>
    <td align="center" valign="top" width="50%">
      <img src="public/community/feishu-group-qr.png" alt="vibe-panel 飞书群二维码" width="200" /><br />
      <strong>飞书群（推荐）</strong><br />
      <a href="https://applink.feishu.cn/client/chat/chatter/add_by_link?link_token=395le8df-61fc-4b41-921e-d95e330a5a17">点击加入</a><br />
      <sub>永久链接，无需每周更换</sub>
    </td>
    <td align="center" valign="top" width="50%">
      <img src="public/community/wechat-group-qr.png" alt="vibe-panel 微信群二维码" width="200" /><br />
      <strong>微信群</strong><br />
      <sub>群二维码每 7 天过期。更换时覆盖 <code>public/community/wechat-group-qr.png</code>（请仍只放二维码本体，白底等边距），只在 README 里展示，官网不放群码，换码后无需部署。</sub>
    </td>
  </tr>
</table>
