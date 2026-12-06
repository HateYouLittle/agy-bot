# `agy-bot` 部署与运维指南

本文档说明如何从零部署、配置、后台常驻运行、升级与排查 `agy-bot` 多 Bot IM 智能体网关平台。

---

## 1. 环境前置条件

部署机器需满足以下依赖：

1. **Node.js `>= 22.13.0`**（平台直接使用 Node 内置 `node:sqlite` 与 `fetch`）
2. **Git**（每个 Bot 的记忆/技能目录自带独立 Git 仓库与快照回滚能力）
3. **Antigravity CLI (`agy`)**（已安装并在宿主机完成账号登录授权）

建议先执行检查：

```bash
node -v        # 需 >= v22.13.0
git --version
agy --version  # 若未在 PATH，见下文 agyBinary / AGY_BIN 配置
```

> 默认会自动探测以下 `agy` 路径：配置文件 `agyBinary`、环境变量 `AGY_BIN`、`/Applications/Gemini.app/Contents/Helpers/agy`、`/usr/local/bin/agy`、`/opt/homebrew/bin/agy`，以及 `PATH` 中的 `agy`。

---

## 2. 安装与构建

```bash
git clone https://github.com/HateYouLittle/agy-bot.git
cd agy-bot

npm install
npm run build
```

可选：运行单元测试验证构建完整性：

```bash
npm run typecheck
npm test
```

### 注册全局命令（二选一）

方式 A：创建软链接到用户 `bin` 目录（推荐，确保 `~/.local/bin` 已加入 `PATH`）：

```bash
mkdir -p ~/.local/bin
ln -sf "$(pwd)/dist/bin/agy-bot.js" ~/.local/bin/agy-bot
```

方式 B：使用 `npm link`：

```bash
npm link
```

验证命令与初始化数据目录（默认 `~/.agy-bot`，可通过 `AGY_BOT_HOME` 或 `--home <dir>` 覆盖）：

```bash
agy-bot init
```

执行后会创建 `~/.agy-bot/`、生成本地 Control Plane 鉴权 Token，并输出检测到的 `agy` 路径。

---

## 3. 首次配置与接入飞书

### 方式 A：交互式引导（推荐）

运行以下命令打开交互式控制台，或直接进入新建向导：

```bash
agy-bot setup   # 或 agy-bot / agy-bot gateway setup
# 或直接新建单个 Bot 并接入飞书：
agy-bot new [botId]
```

> 交互操作提示：在子流程中随时按 `Esc` 可返回上一级主菜单，按 `Ctrl+C` 可安全中止退出；若开启飞书扫码绑定，终端会渲染紧凑二维码（macOS 本地同时自动弹出 PNG 图片并打印确认链接），扫码后自动完成应用创建、权限配置、WebSocket 长连接绑定以及私聊白名单设置。

### 方式 B：手动绑定已有飞书应用

1. 在[飞书开放平台](https://open.feishu.cn/app)创建企业自建应用，并确保：
   - 开启 **机器人** 能力；
   - **事件与回调** 订阅方式选择 **使用长连接接收事件（WebSocket）**（无需公网 IP 或域名）；
   - 订阅事件：接收消息（`im.message.receive_v1`）、卡片回传交互（`card.action.trigger`）；
   - 按需开通机器人发消息、回复消息、读取/上传图片与文件、更新卡片、思考过程（`im:message`、`im:resource` 等）权限并发布版本。
2. 在 `agy-bot setup` 中选择手动输入 App ID 与 App Secret，或直接执行命令绑定：

```bash
agy-bot bot create work-bot --name "Work Bot" --desc "研发助手" --mode auto
agy-bot bot set work-bot --model gemini-4-hydrogen --effort high --mode auto --approval smart

agy-bot bot channel add work-bot \
  --id feishu-work-bot-1 \
  --type feishu \
  --app-id cli_xxxxxxxxxxxx \
  --app-secret "env:FEISHU_SECRET_WORK_BOT_FEISHU_WORK_BOT_1" \
  --domain feishu \
  --dm-policy allowlist \
  --allow-user ou_xxxxxxxxxxxx
```

其中真实 `App Secret` 请写入 `~/.agy-bot/.env`：

```ini
FEISHU_SECRET_WORK_BOT_FEISHU_WORK_BOT_1=your_app_secret_here
```

---

## 4. Bot 持久化配置与公共资产池（可选）

### 修改单个 Bot 的默认行为

```bash
# 查看 Bot 配置（密钥已脱敏）
agy-bot bot show work-bot

# 持久修改默认模型 / 思考深度 / 工作模式 / 审批策略 / 自进化治理
agy-bot bot set work-bot \
  --model gemini-4-hydrogen \
  --effort high \
  --mode auto \
  --approval smart \
  --governance approval
```

- `--approval` 策略说明：
  - `smart`（默认）：自动放行只读工具、`hermes-memory` 记忆检索与只读命令；写入与危险命令发飞书审批卡；
  - `turbo`：全自动放行所有工具执行，零审批打断；
  - `strict`：所有写入、命令及工具均需手动点击飞书审批卡。

### 共享技能 / MCP 资产池

各 Bot 默认**完全隔离**宿主机 `~/.gemini/config/`。如需让多个 Bot 共用特定技能或 MCP Server：

```bash
# 1. 添加到公共池 (~/.agy-bot/shared/)
agy-bot pool skill-add /path/to/my-skill
agy-bot pool mcp-add my-mcp npx -y @example/mcp-server

# 2. 按白名单挂载到指定 Bot
agy-bot bot mount work-bot --skill my-skill --mcp my-mcp
```

---

## 5. 启动网关与零停机热加载

### 前台启动与状态检查

```bash
agy-bot start          # 等价于 agy-bot gateway start
agy-bot status         # 查询本机 Control Plane 状态与各飞书渠道连接情况
agy-bot reload         # 无需重启进程，热加载新增或修改的 Bot/渠道配置
```

> 本地 Control Plane 默认仅监听 `http://127.0.0.1:18790` 并启用 Bearer Token 鉴权（见 `~/.agy-bot/config.json`）。

---

## 6. 后台常驻服务部署

### macOS (`launchd`)

1. 查看 `node` 与 `agy` 的绝对路径（LaunchAgent 环境 `PATH` 较精简，必须在 plist 中显式声明）：

```bash
which node
which agy || ls -la /Applications/Gemini.app/Contents/Helpers/agy
```

2. 创建 `~/Library/LaunchAgents/com.agy-bot.gateway.plist`（按实际用户名、仓库路径与 Node 路径替换）：

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.agy-bot.gateway</string>

  <key>ProgramArguments</key>
  <array>
    <string>/opt/homebrew/bin/node</string>
    <string>/Users/yourname/workspace/projects/agy-bot/dist/bin/agy-bot.js</string>
    <string>start</string>
  </array>

  <key>WorkingDirectory</key>
  <string>/Users/yourname/workspace/projects/agy-bot</string>

  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/Applications/Gemini.app/Contents/Helpers</string>
    <key>AGY_BOT_HOME</key>
    <string>/Users/yourname/.agy-bot</string>
  </dict>

  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>

  <key>StandardOutPath</key>
  <string>/Users/yourname/.agy-bot/gateway.out.log</string>
  <key>StandardErrorPath</key>
  <string>/Users/yourname/.agy-bot/gateway.err.log</string>
</dict>
</plist>
```

3. 加载并管理服务：

```bash
# 加载并启动
launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/com.agy-bot.gateway.plist

# 查看运行状态与日志
launchctl print "gui/$(id -u)/com.agy-bot.gateway"
tail -f ~/.agy-bot/gateway.out.log ~/.agy-bot/gateway.err.log

# 升级后重启
launchctl kickstart -k "gui/$(id -u)/com.agy-bot.gateway"

# 停止并卸载
launchctl bootout "gui/$(id -u)/com.agy-bot.gateway"
```

### Linux (`systemd --user`)

1. 创建 `~/.config/systemd/user/agy-bot.service`：

```ini
[Unit]
Description=agy-bot Multi-Bot IM Gateway
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=/home/yourname/agy-bot
Environment=PATH=/usr/local/bin:/usr/bin:/bin
Environment=AGY_BOT_HOME=/home/yourname/.agy-bot
ExecStart=/usr/bin/node /home/yourname/agy-bot/dist/bin/agy-bot.js start
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
```

2. 启用并保持后台常驻：

```bash
systemctl --user daemon-reload
systemctl --user enable --now agy-bot.service
# 允许无登录会话时继续保活
loginctl enable-linger "$USER"

systemctl --user status agy-bot.service
journalctl --user -u agy-bot.service -f
```

---

## 7. 运行时目录结构与备份迁移

默认数据根目录为 `~/.agy-bot/`（支持 `AGY_BOT_HOME` 环境变量或 `--home` 参数切换）：

```text
~/.agy-bot/
├── config.json                  # 全局配置（agyBinary、Control Plane 地址与 Token、日志级别）
├── .env                         # 各渠道 App Secret 等敏感环境变量（权限建议 600）
├── shared/                      # 公共资产池（skills/、rules/、mcp-pool.json）
└── bots/
    └── <bot-id>/
        ├── bot.json             # Bot 运行默认参数、隔离策略、演化策略、渠道绑定
        ├── SOUL.md              # Bot 人格设定（由独立 Git 版本追踪）
        ├── USER.md              # 用户偏好记忆
        ├── MEMORY.md            # 长期事实记忆摘要
        ├── state.db             # SQLite + FTS5 会话、消息检索索引、记忆条目与演化提案库
        ├── evolution/           # 反思与技能/规则演化提案目录
        ├── .gemini-isolated/    # 该 Bot 隔离的 agy CLI 运行态数据
        └── workspace/           # 该 Bot 专属工作区（含 .agents/skills、.agents/rules、inbox、outbox）
```

> **安全提示**：`~/.agy-bot/.env` 与 `~/.agy-bot/config.json` 包含飞书密钥与本机 Control Plane Bearer Token，备份或迁移整目录时请注意加密保管，切勿提交到公开 Git 仓库。

---

## 8. 升级版本

```bash
cd /path/to/agy-bot
git pull origin main
npm install
npm run build
npm test
```

然后重启后台服务（macOS 执行 `launchctl kickstart -k "gui/$(id -u)/com.agy-bot.gateway"`，Linux 执行 `systemctl --user restart agy-bot.service`）。重启后继续在原有飞书会话发消息时，网关会自动将已保存的模型、推理深度与工作模式重新同步到底层 `agy acp` 会话。

---

## 9. 常见问题排查

1. **飞书长连接被其他程序抢占 / 消息发去了旧 Bot**
   - 飞书开放平台同一 `App ID` 仅建议由**一个**网关进程维持长连接。请确认此前运行的 Hermes gateway 或其他桥接程序已停用该 `App ID` 渠道，否则多进程会竞争接收事件。
2. **扫码一键建应用报 `ECONNRESET` / TLS 断连**
   - 通常是当前终端的代理环境变量或网络波动中断了访问 `open.feishu.cn` 的 TLS 握手。可检查 `HTTP_PROXY` / `HTTPS_PROXY` 或切换直连网络后重试。
3. **工具执行时频繁弹出审批卡**
   - 在飞书会话直接发送 `/turbo` 切为全自动零审批，或发送 `/smart` 仅自动放行只读命令/工具；也可通过 `agy-bot bot set <botId> --approval smart|turbo` 持久化修改默认策略。
4. **日志提示找不到 `agy` 二进制**
   - 在 `~/.agy-bot/config.json` 中显式填写 `"agyBinary": "/Applications/Gemini.app/Contents/Helpers/agy"`（或 `which agy` 实际路径），或在服务配置环境变量中注入 `AGY_BIN`。
5. **Linux 无头环境认证与 `0600` 目录权限说明**
   - 开启 `shieldHostGeminiConfig: true`（默认）时，`agy-bot` 会在同步 Bot 工作区时自动将宿主机 `~/.gemini/`（含 `antigravity-cli/`、`antigravity/`）下的 OAuth/token 凭证文件以**软链接**形式挂入 `.gemini-isolated/`（仍屏蔽个人 `config/`、`skills/`、`rules/`），确保 token 自动刷新且不串配置。
   - 若某台 Linux 服务器专用于运行 `agy-bot`、无需隔离宿主机 `~/.gemini`，也可在 `bot.json` 中将 `isolation.shieldHostGeminiConfig` 设为 `false`，网关会自动改用 `--app-data-dir` 按 Bot 隔离会话与 `brain/` 目录并直接复用 `~/.gemini` 登录态。
   - 对于部分 Linux 版 `agy` 运行时新建出 `0600`（缺少 `x` 执行位）的 `brain/` 等子目录，`agy-bot` 会在工作区同步及每轮对话前后自动补齐 `0700` 目录权限。
