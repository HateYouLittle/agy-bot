# `agy-bot` 后续演进路线图与架构设计（v0.3 → v0.5+）

> **当前基线**：`v0.2.0`+（`c38ef98`）  
> **核心定位**：**极致个人 / 极客 7×24 生产力底座**——先把日常高强度自用体验（多 Bot 协作、运行时智能与无人值守可靠性）打磨到极致，再自然外溢给开源社区。  
> **核心工程约束**：
> 1. **100% 官方 `agy` 接口**（`agy acp` / `agy -p` / `agy usage --json`），保持 ToS 友好与多 Bot 强隔离；
> 2. **零新增 npm 运行时依赖**（继续保持 Node 22.13+ 原生能力与 Web Console 免前端构建架构）；
> 3. **全交付面同步**：核心新能力在 **IM 斜杠命令/卡片 + 宿主机 CLI + 本地 Web Console** 三端同步可用；
> 4. **增量模块化**：借 `v0.3` / `v0.4` 演进节奏，逐步拆分现有超大单文件（`dashboard-html.ts`、`command-router.ts`、`turn-coordinator.ts`、`sqlite-store.ts`）。

---

## 1. 现状诊断与演进逻辑

截至 `c38ef98`，`agy-bot` 已具备非常完整的底座能力（飞书 Card 2.0、微信原生 Markdown/多模态、Telegram、Web Console 2.0、Webhook、SQLite+Hindsight 双层记忆与压缩治理、自进化提案与 Git 回滚、`acp-proxy`、Cron 与额度预警）。

深度审计代码库与本地 `agy` CLI 能力后，制约「从多个好用的单兵 Bot 进化为 7×24 可靠的个人 AI 团队」的关键缺口集中在两大层：

1. **运行时底座层（当前短板）**：
   - `BotConfig.runtime.idleTimeoutMs` 已在 `src/config/schema.ts` 定义（默认 30 分钟），但 `BotRuntimePool` 尚未落地闲置子进程回收、崩溃退避自愈与僵尸清理；
   - `agy -p` 不支持 `--gemini-dir` 与 `--include-default-customizations=false`，而 `agy acp` 支持——导致目前跑在 `headless-runner.ts` 上的 Cron / Webhook 任务既未享受到完整 Bot 隔离，也无法使用 Bot 的 `SOUL/USER/MEMORY`、`hermes-memory`、挂载 MCP 与 `artifact_send`；
   - `agy` 提供多套独立额度池（Neon / Carbon / Helium / Hydrogen / Claude 等），已有 `agy usage --json` 数据源，但缺乏**故障/低额度自动降级链**与**按入口分流的模型档位**；
   - 运行日志仅存在内存 300 条环形缓冲，缺少 SQLite 持久化的**统一任务账本（Task/Turn Ledger）**、**异常看门狗告警**，以及避免切断在途 IM 回复/Webhook 的 **Graceful Drain 优雅排空重启**。
2. **多 Bot 协作层（核心跃迁）**：
   - 目前各 Bot 是严格隔离的孤岛，无法由「总管 Bot」按白名单把研发/运维/调研任务委派给专职子 Bot，也无法在当前聊天窗口直接点名召唤或跨 Bot 透传审批卡片与执行产物。

因此演进顺序遵循 **「先加固统一运行时内核，再在其上构建多 Bot 协作平台」**：

```
v0.3 统一运行时内核与无人值守加固
  ├── 1. 闲置 ACP 回收 + 崩溃自愈 + Graceful Drain 优雅排空
  ├── 2. 故障/低额度自动降级链 + 按入口模型分流
  ├── 3. Cron / Webhook 迁移至隔离 ACP 临时会话（保留反思/整理走 JSON Schema）
  ├── 4. SQLite 统一任务账本 + 异常看门狗告警 + /tasks 基础查询
  └── 5. 增量拆分 dashboard-html.ts / turn-coordinator.ts / sqlite-store.ts

v0.4 多 Bot 协作与任务委派平台（基于 v0.3 内核）
  ├── 1. Hub-and-Spoke MCP 委派工具（bot_list / bot_delegate / bot_task_*）
  ├── 2. 任意聊天手动点名 /ask <botId> 与委派会话追问
  ├── 3. 同步 + 异步后台双模式（复用子 Bot 热 ACP 进程 + 完成回调/通知卡片）
  ├── 4. 显式 allowedTargets 白名单 + 深度/环路防护 + 审批/提问卡实时透传
  └── 5. Web Console 委派拓扑配置、活跃任务树与产物直达

v0.5+ 体验外延与主动智能（Backlog）
  ├── 1. 多模态语音闭环（飞书/微信/TG 语音 ASR 自动转写直入对话 + 可选 TTS）
  ├── 2. Web Console 3.0 交互式 Web Chat + 会话/工具调用时间线回放
  ├── 3. 跨渠道会话接续（飞书 ↔ 微信 ↔ acp-proxy）与群聊话题/Thread 隔离
  └── 4. 主动事件触发器（文件监听/邮件/RSS/心跳巡检）与开源打包（Docker Compose / Bot 模板包）
```

---

## 2. `v0.3`：统一运行时内核与 7×24 无人值守加固

### 2.1 ACP 进程池生命周期与 Graceful Drain

**核心目标**：让常驻守护进程在多 Bot 长跑场景下内存可控、异常自愈、重启零中断。

- **闲置进程回收（`BotRuntimePool`）**：
  - 为每个 `botId` 维护 `activeTurns` 计数器与 `lastActivityAt` 时间戳；
  - 定时扫描（如每 60 秒）：仅当 `activeTurns === 0` 且 `Date.now() - lastActivityAt >= bot.runtime.idleTimeoutMs` 时，优雅关闭对应的 `agy acp` 子进程并释放句柄；
  - 新请求到来时依托已有单飞锁（single-flight `starting` Map）透明冷启动，并自动加载历史 ACP `sessionId`（失败则无缝新建并回填上下文）。
- **健康探针与崩溃自愈**：
  - 记录每个 Bot 的近 5 分钟异常退出次数（sliding window）；
  - 单次非预期退出在下一回合透明重启；若短时间连续崩溃超过阈值（如 3 次/5 分钟），触发看门狗告警并进入冷却退避，避免死循环拉起打满 CPU。
- **优雅排空重启（Graceful Drain）**：
  - 新增 `GatewayDrainer` 状态机（`running` → `draining` → `stopped`）；
  - 收到 `SIGTERM`、`POST /api/v1/drain` 或 `agy-bot service safe-restart` 时：
    1. 停止新 Cron 触发、拒绝新 Webhook（返回 `503 Retry-After`）、对新入站 IM 消息给出简短提示或排队；
    2. 等待在途 IM 回合、委派任务、Webhook 与持久化写入收尾（可配置超时，默认 60s）；
    3. 完成后将所有未结束的后台任务标记为 `interrupted` 并落盘，再关闭进程。

### 2.2 故障/低额度自动降级链与按入口模型分流

**核心目标**：在官方多池额度体系下，既保日常主力模型质量，又避免凌晨/无人值守因单池限流或见底导致任务雪崩。

- **Schema 扩展（`BotConfig.runtime`）**：
  ```ts
  runtime: {
    defaultModel?: string;
    fallbackModels: string[]; // 按优先级排列的备用模型链，例如 ["gemini-helium-high", "claude-sonnet-5-5-medium"]
    autoFallback: {
      enabled: boolean; // 默认 false，显式开启
      onQuotaBelowPct: number; // 默认 5，结合 usage 缓存事前避坑
      onErrors: ('rate_limit' | 'quota_exhausted' | 'upstream_5xx' | 'timeout')[];
      notifyOnFallback: boolean; // 触发降级时在当前卡片/回复页脚温和提示
    };
    entrypointModels?: {
      chat?: string;
      cron?: string;
      webhook?: string;
      delegation?: string;
    };
  }
  ```
- **统一路由模块（`src/runtime/model-router.ts`）**：
  - 复用 `usage-fetcher.ts` 的模型池映射与缓存（TTL 避免高频调用 `agy usage --json`）；
  - 回合启动前解析目标入口的优先模型：若 `autoFallback.enabled` 且该模型所属额度池余量 `< onQuotaBelowPct`，直接顺延至链中首个健康备用模型；
  - 回合执行中若收到明确的 429 / quota / 5xx 错误且尚未输出实质内容（或尚未产生副作用工具调用），自动切换下一个备用模型重试一次，并在最终卡片页脚与任务账本中标注实际生效模型与降级原因。

### 2.3 后台任务执行引擎升级（Cron / Webhook → 隔离 ACP 临时会话）

**核心目标**：消除 `agy -p` 缺失 `--gemini-dir` 带来的隔离漏洞，让 Cron 与 Webhook 成为真正的一等公民。

- **统一执行器（`src/runtime/ephemeral-acp-runner.ts`）**：
  - 从 `BotRuntimePool` 获取目标 Bot 的隔离 `AcpClient`（完整享受 `--gemini-dir`、`--include-default-customizations=false`、`--sandbox`、`--add-dir`）；
  - 创建隔离的临时 ACP session，自动注入 `composeSystemPromptAppend(botId)`（含 `SOUL.md` / `USER.md` / `MEMORY.md`、Hindsight 自动召回）及 Bot 专属 MCP 列表（`hermes-memory`、`artifact_send`、共享/本地 MCP）；
  - 后台非交互审批策略：默认复用 Bot 自身 `approvalPolicy`（`turbo` 自动放行、`smart` 仅放行安全工具、`strict` 拒绝敏感工具），绝不因无人点卡片导致永久挂起；
  - 任务结束后收集输出文本与通过 `artifact_send` 注册的产物，随通知卡片一并送达目标 IM 渠道。
- **平滑兼容策略**：
  - Cron Job 与 Webhook 配置新增 `executionMode: 'acp' | 'headless'`（新建任务默认 `'acp'`，老配置平滑升级或可按需回退 `'headless'`）；
  - `evolution-engine.ts` 的离线反思与 `memory-consolidator.ts` 的压缩整合继续保留 `runHeadlessStructured`（充分利用 `agy -p --output-format json --json-schema` 的结构化约束，仅按需补齐工作目录与上下文约束）。

### 2.4 统一任务账本（Task Ledger）与异常看门狗告警

- **SQLite 任务账本（`src/memory/task-ledger-store.ts`）**：
  - 在每个 Bot 的 `state.db` 新增 `task_runs` 表，统一记录四类执行来源（`im_turn` / `cron` / `webhook` / `delegation`）：
    - `task_id`、`kind`、`status`（`queued` / `running` / `succeeded` / `failed` / `cancelled` / `interrupted`）
    - `source_channel_id`、`source_chat_id`、`parent_task_id`、`target_bot_id`
    - `requested_model`、`actual_model`、`fallback_reason`
    - `tool_calls_count`、`duration_ms`、`summary`、`error_message`、`started_at`、`finished_at`
  - 进程重启时自动扫描残留 `running` 记录并归档为 `interrupted`，避免幽灵任务。
- **看门狗巡检（`src/scheduler/watchdog-service.ts`）**：
  - 定期检查：IM 通道断连超阈值、ACP 连续崩溃、认证凭据失效、Hindsight 持续不可达；
  - 支持将告警推送至指定健康渠道（复用按故障指纹去重与冷却窗口机制，不刷屏）。
- **三端接口**：
  - IM：`/tasks [active|recent]`、`/tasks cancel <taskId>`、`/model fallback ...`；
  - CLI：`agy-bot tasks list|show|cancel <botId>`、`agy-bot service safe-restart`、`agy-bot bot set <botId> --fallback-models ...`；
  - Web Console：新增「任务账本（Tasks）」视图、Bot 模型降级配置表单、顶部排空/安全重启控制与看门狗状态条。

### 2.5 `v0.3` 同步模块化拆分清单

边做 `v0.3` 边把增长最快的单文件按职责拆开，为 `v0.4` 扫清复杂度障碍：
- `src/api/dashboard-html.ts`（2009 行）→ 拆为 `src/api/console/`（`layout.ts`、`styles.ts`、`tabs/*.ts`、`client-script.ts`），仍由 `renderDashboardHtml()` 零构建拼装；
- `src/memory/sqlite-store.ts`（1202 行）→ 按域拆出独立 Store/Repository（`memory-store.ts`、`cron-store.ts`、`webhook-store.ts`、`task-ledger-store.ts`），`BotSqliteStore` 保留聚合门面确保现有测试零破坏；
- `src/semantic/turn-coordinator.ts`（1092 行）→ 抽离 `interaction-bridge.ts`（审批/提问挂起与卡片回调路由）与 `turn-executor.ts`（单回合流式执行与降级重试），为 `v0.4` 跨 Bot 审批透传做好接口抽象。

---

## 3. `v0.4`：多 Bot 协作与任务委派平台

在 `v0.3` 统一 ACP 内核、任务账本与审批桥接之上，打破 Bot 孤岛，让 `agy-bot` 从「多 Bot 托管网关」进化为「可编排的个人 AI 团队」。

### 3.1 协作拓扑：双模式入口

1. **Hub-and-Spoke 自动委派（MCP 工具层）**：
   - 在 `src/mcp/hermes-mcp-server.ts`（或独立 `bot-collab` 工具组）按白名单动态暴露协作工具（若 `delegation.allowedTargets` 为空，则不暴露任何委派工具，保持零攻击面）：
     - `bot_list()`：返回当前 Bot 有权调用的目标 Bot 列表（`id`、`name`、`description`、专长摘要、当前运行状态）；
     - `bot_delegate({ targetBotId, task, mode: 'sync' | 'async', sessionId?, attachments?, timeoutSec? })`：发起委派；
     - `bot_task_status({ taskId })`：查询异步委派进度、摘要与产出文件；
     - `bot_task_cancel({ taskId })`：取消进行中的异步委派。
   - **架构实现**：`hermes-mcp-server` 作为独立 stdio 子进程运行，通过已有本地认证通道（`AGY_BOT_CONTROL_URL` + `AGY_BOT_CONTROL_TOKEN` + 当前回合上下文 Header）调用 Control Plane 内部路由 `/api/v1/internal/delegations/*`，由主守护进程内的 `DelegationCoordinator` 统一调度目标 Bot 的热 `AcpClient`。
2. **用户手动点名（IM 斜杠命令）**：
   - 在任意 Bot 的任意聊天窗口支持：
     - `/ask <botId> <任务描述>`：直接以当前聊天为来源，向指定 Bot 发起同步/流式或后台委派，并支持 `--async` 参数；
     - `/ask <botId> --continue <追问>`：复用该聊天下最近一次对 `<botId>` 的委派会话继续追问。

### 3.2 执行模型：同步 + 异步双模式与热会话复用

- **同步模式（`mode: 'sync'`）**：
  - 适合几十秒到数分钟内的子任务（查运维日志、代码评审、单模块修改、资料检索）；
  - 复用目标 Bot 的热 `AcpClient` 并创建/续用专属委派 `sessionId`（记录于 `delegation_sessions` 映射表，支持主 Bot 传入同一 `sessionId` 多轮追问）；
  - 期间若目标 Bot 触发工具调用或完成，状态实时写入任务账本，并在主 Bot 的 Live CoT / 进度条中折叠展示子 Bot 阶段进展；
  - 返回结构化结果：`{ taskId, sessionId, status, summary, response, artifacts[], durationMs, actualModel }`。
- **异步模式（`mode: 'async'`）**：
  - 适合长耗时任务（大型重构、全量测试修复、深度调研报告）；
  - `bot_delegate` 立即返回 `{ taskId, sessionId, status: 'running' }`，主 Bot 立刻回复用户「已派发给 `<botId>` 后台执行（`taskId`）」，不阻塞主会话继续聊天；
  - 子 Bot 跑完后自动触发双重回调：
    1. 将最终结果与产物写入任务账本，向用户原聊天发送带来源标识的完成通知卡片（支持直接引用卡片续聊，或点按钮查看详情）；
    2. 可选唤醒主 Bot 在当前会话做一次汇总收口（避免打断正在进行的回合，走已有 `BusyTurnDispatcher` 排队机制）。

### 3.3 安全边界、防环路与审批透传

遵循 `AGENTS.md` 的 fail-closed 原则，委派链路建立四道硬护栏：

1. **显式目标白名单（Fail-Closed）**：
   ```ts
   delegation: {
     enabled: boolean; // 默认 false
     allowedTargets: string[]; // 必须显式列出允许调用的 targetBotId
     maxDepth: number; // 默认 2（允许 A -> B -> C，禁止更深链式放大）
     maxConcurrentOutgoing: number; // 默认 3
     maxConcurrentIncoming: number; // 默认 2
     defaultSyncTimeoutSec: number; // 默认 300
     defaultAsyncTimeoutSec: number; // 默认 1800
   }
   ```
   - 发起 `/ask <botId>` 时，同样校验操作者对源通道的合法身份及目标 Bot 授权策略。
2. **调用栈深度与环路检测**：
   - 每个委派请求携带不可伪造的调用链 `callChain: string[]`（例如 `['chief', 'coder']`）；
   - 若 `callChain.includes(targetBotId)`（环路）或 `callChain.length >= maxDepth`（超深），由 `DelegationCoordinator` 直接拒绝并返回明确错误原因。
3. **审批与提问卡片实时透传（Interaction Proxying）**：
   - 借助 `v0.3` 抽离的 `interaction-bridge.ts`，当子 Bot 在委派执行中触发 `requestPermission` 或 `ask_user` 时：
     - 将交互请求绑定到委派上下文记录的 `originTarget`（用户与主 Bot 当前所在的飞书/微信/Telegram 聊天）；
     - 卡片标题/文案明确标注来源（例如 `🤖 委派审批 · 来自 coder-bot（由 chief-bot 派发）`）；
     - 保留严格的操作者校验（仅允许发起本次委派的授权用户点击审批，且回调通过 `taskId + interactionId` 精准回灌给子 Bot 的 `AcpClient`）。
4. **严格默认隔离与产物透传**：
   - 各 Bot 继续保持独立的 `SOUL.md`、`USER.md`、`MEMORY.md`、`state.db` 与 `workspace/`；
   - 上下文仅通过显式任务简报、可选附件引用与结构化结果传递；
   - 子 Bot 调用 `artifact_send` 时，仍通过 `validateArtifactPath(targetBotId, filePath)` 严格校验文件必须在**子 Bot 自己的工作区 / `extraDirs` 内**，校验通过后允许经 `originTarget` 直达用户当前聊天并附带子 Bot 归属标记；
   - 如确需跨 Bot 共享长期知识图谱，用户仅需按需将多个 Bot 的 `hindsight.bankId` 指向同一知识库（零额外耦合）。

### 3.4 `v0.4` 三端交付面

- **IM**：`/ask <botId> [--async] [--continue] <任务>`、`/tasks` 展示父子委派树与一键取消按钮、飞书/微信/TG 委派审批透传卡片与异步完成卡片；
- **CLI**：`agy-bot bot delegation show|set <botId>`、`agy-bot delegate <fromBot> <toBot> <prompt>`（便于脚本测试与联调）；
- **Web Console**：Bot 详情页新增「协作委派配置（白名单/深度/并发）」，全局新增「多 Bot 协作关系与活跃委派任务」面板，并支持在界面上直接审批挂起的委派请求或取消异步任务。
- **同步模块化**：在 `v0.4` 期间将 `src/semantic/command-router.ts`（1740 行）按命令域拆为 `src/semantic/commands/`（`core.ts`、`model.ts`、`cron.ts`、`evolution.ts`、`delegation.ts`、`weixin.ts`），降低新增命令的耦合度。

---

## 4. `v0.5+` 远期演进池（Backlog）

在 `v0.3`–`v0.4` 完成「稳固内核 + 多 Bot 团队」闭环后，按实际日常体感优先级从以下方向中按需拉取：

1. **多模态语音闭环（移动端高频刚需）**：
   - 为飞书/微信/Telegram 入站语音（`.silk` / `.amr` / `.ogg` / `.m4a`）提供可插拔本地/API ASR 转写管道，将语音自动转成文本连同原始音频一并进入对话；可选按渠道开启简短语音回复（TTS）。
2. **Web Console 3.0 主工作台**：
   - 在本地控制台直接嵌入流式 Web Chat（支持 CoT 展示、工具审批点击、图片/文件拖拽上传）与历史会话/工具调用时间线回放。
3. **跨渠道会话接续与群聊线程化**：
   - 支持同用户在不同 IM（飞书 ↔ 微信 ↔ Telegram ↔ `acp-proxy`）间用 `/resume` 接续同一对话上下文；
   - 深化飞书群话题（Thread）隔离与 Telegram Forum Topic 映射。
4. **主动事件感知与自进化闭环升级**：
   - 除定时 Cron 与被动 Webhook 外，补充轻量本地事件触发器（目录文件变更监听、邮件/RSS/GitHub 巡检心跳）；
   - 自进化提案增加回放验证指标（跟踪新技能生效后的调用成功率与耗时变化）。
5. **开源生态与开箱即用**：
   - 提供官方 `Dockerfile` / `docker-compose.yml`（支持一键拉起 `agy-bot` + Hindsight）；
   - Bot 人设与技能包导出/导入（`.agybot` 便携归档），方便备份与社区分享。

---

## 5. 里程碑验收标准与工程质量门禁

每个 Milestone 合并前均需满足：
1. **标准验证链全绿**：`npm run typecheck && npm run build && npm test`，并保证 Node 22.14（含无 FTS5 SQLite 降级）与 Node 24 CI 均通过；
2. **安全与并发回归**：所有新增路由、卡片回调与委派接口均通过 fail-closed 鉴权、并发竞争与环路/超时单测；
3. **独立跨模型 Diff Review**：每个大 Milestone 完成后执行一次跨模型代码审查并修复高优问题后再发布 tag。
