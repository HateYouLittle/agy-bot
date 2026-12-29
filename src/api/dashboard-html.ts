export function renderDashboardHtml(): string {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>agy-bot Console 2.0</title>
<style>
  :root {
    --bg: #080d1a;
    --bg-elev: #0f172a;
    --card: #131d35;
    --card-alt: #0c1324;
    --border: rgba(148, 163, 184, 0.16);
    --border-strong: rgba(148, 163, 184, 0.3);
    --text: #e2e8f0;
    --muted: #94a3b8;
    --accent: #38bdf8;
    --accent-2: #818cf8;
    --accent-soft: rgba(56, 189, 248, 0.14);
    --ok: #22c55e;
    --ok-soft: rgba(34, 197, 94, 0.14);
    --warn: #f59e0b;
    --warn-soft: rgba(245, 158, 11, 0.14);
    --danger: #ef4444;
    --danger-soft: rgba(239, 68, 68, 0.14);
    --shadow: 0 12px 32px rgba(0, 0, 0, 0.32);
    --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    --sidebar-w: 232px;
  }
  [data-theme="light"] {
    --bg: #f1f5f9;
    --bg-elev: #ffffff;
    --card: #ffffff;
    --card-alt: #f8fafc;
    --border: rgba(15, 23, 42, 0.1);
    --border-strong: rgba(15, 23, 42, 0.22);
    --text: #0f172a;
    --muted: #64748b;
    --accent: #0284c7;
    --accent-2: #4f46e5;
    --accent-soft: rgba(2, 132, 199, 0.1);
    --shadow: 0 8px 24px rgba(15, 23, 42, 0.08);
  }
  * { box-sizing: border-box; }
  html, body { height: 100%; }
  body {
    margin: 0;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif;
    background: var(--bg);
    color: var(--text);
    line-height: 1.5;
    font-size: 14px;
  }
  .app-shell {
    display: flex;
    min-height: 100vh;
  }
  aside.sidebar {
    width: var(--sidebar-w);
    flex-shrink: 0;
    background: var(--bg-elev);
    border-right: 1px solid var(--border);
    display: flex;
    flex-direction: column;
    position: sticky;
    top: 0;
    height: 100vh;
    z-index: 30;
  }
  .sidebar-brand {
    padding: 16px 16px 14px;
    border-bottom: 1px solid var(--border);
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .brand-orb {
    width: 11px;
    height: 11px;
    border-radius: 50%;
    background: linear-gradient(135deg, var(--accent), var(--accent-2));
    box-shadow: 0 0 14px var(--accent);
    flex-shrink: 0;
  }
  .brand-title { font-weight: 700; font-size: 15px; letter-spacing: -0.01em; }
  .brand-sub { font-size: 11px; color: var(--muted); }
  .sidebar-bot {
    padding: 12px 14px;
    border-bottom: 1px solid var(--border);
  }
  .sidebar-bot label {
    display: block;
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--muted);
    margin-bottom: 5px;
  }
  .sidebar-bot select { width: 100%; }
  nav.side-nav {
    padding: 10px;
    display: flex;
    flex-direction: column;
    gap: 4px;
    flex: 1;
    overflow-y: auto;
  }
  nav.side-nav button {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    width: 100%;
    text-align: left;
    border: 1px solid transparent;
    background: transparent;
    color: var(--muted);
    padding: 9px 11px;
    border-radius: 9px;
    font-weight: 500;
    font-size: 13.5px;
  }
  nav.side-nav button:hover {
    color: var(--text);
    background: var(--card-alt);
    border-color: var(--border);
  }
  nav.side-nav button.active {
    color: var(--accent);
    background: var(--accent-soft);
    border-color: rgba(56, 189, 248, 0.3);
    font-weight: 600;
  }
  .nav-left { display: flex; align-items: center; gap: 8px; }
  .nav-badge {
    font-size: 11px;
    padding: 1px 7px;
    border-radius: 999px;
    background: var(--warn-soft);
    color: var(--warn);
    font-weight: 700;
  }
  .sidebar-footer {
    padding: 12px 14px;
    border-top: 1px solid var(--border);
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .workspace {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
  }
  header.topbar {
    position: sticky;
    top: 0;
    z-index: 20;
    background: var(--bg-elev);
    border-bottom: 1px solid var(--border);
    padding: 11px 22px;
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
    align-items: center;
    justify-content: space-between;
  }
  .topbar-left { display: flex; align-items: center; gap: 10px; }
  .topbar-title { font-size: 16px; font-weight: 700; }
  .toolbar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  main.content {
    max-width: 1240px;
    width: 100%;
    margin: 0 auto;
    padding: 20px 22px 56px;
  }
  select, input, textarea, button {
    font: inherit;
    color: var(--text);
    background: var(--card-alt);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 7px 10px;
  }
  input:focus, select:focus, textarea:focus {
    outline: none;
    border-color: var(--accent);
  }
  textarea {
    width: 100%;
    font-family: var(--mono);
    font-size: 12.5px;
    resize: vertical;
  }
  button {
    cursor: pointer;
    background: var(--bg-elev);
    transition: all 0.15s ease;
  }
  button:hover { border-color: var(--accent); }
  button:disabled { opacity: 0.5; cursor: not-allowed; }
  button.primary {
    background: var(--accent);
    color: #031525;
    border-color: transparent;
    font-weight: 600;
  }
  button.primary:hover { filter: brightness(1.08); }
  button.warn {
    border-color: rgba(245, 158, 11, 0.45);
    color: var(--warn);
  }
  button.danger {
    border-color: rgba(239, 68, 68, 0.45);
    color: var(--danger);
  }
  button.sm { padding: 4px 9px; font-size: 12px; border-radius: 6px; }
  .pill {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 2px 9px;
    border-radius: 999px;
    font-size: 11.5px;
    border: 1px solid var(--border);
    background: var(--card-alt);
    white-space: nowrap;
  }
  .pill.ok { color: var(--ok); background: var(--ok-soft); border-color: rgba(34,197,94,.35); }
  .pill.warn { color: var(--warn); background: var(--warn-soft); border-color: rgba(245,158,11,.35); }
  .pill.danger { color: var(--danger); background: var(--danger-soft); border-color: rgba(239,68,68,.35); }
  .pill.info { color: var(--accent); background: var(--accent-soft); border-color: rgba(56,189,248,.35); }
  .kpi-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
    gap: 12px;
    margin-bottom: 16px;
  }
  .kpi {
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 14px 16px;
  }
  .kpi-label { font-size: 12px; color: var(--muted); }
  .kpi-value { font-size: 24px; font-weight: 700; margin-top: 4px; letter-spacing: -0.02em; }
  .kpi-sub { font-size: 11.5px; color: var(--muted); margin-top: 3px; }
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(340px, 1fr));
    gap: 14px;
  }
  .card {
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 16px 18px;
    margin-bottom: 14px;
  }
  .card h3 {
    margin: 0 0 12px;
    font-size: 15px;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .muted { color: var(--muted); font-size: 13px; }
  .mono { font-family: var(--mono); font-size: 12px; }
  .bar-track {
    width: 100%;
    height: 8px;
    border-radius: 999px;
    background: rgba(148, 163, 184, 0.18);
    overflow: hidden;
    margin: 6px 0;
  }
  .bar-fill {
    height: 100%;
    border-radius: 999px;
    background: var(--ok);
    transition: width 0.25s ease;
  }
  .bar-fill.warn { background: var(--warn); }
  .bar-fill.danger { background: var(--danger); }
  .row {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
    align-items: center;
    justify-content: space-between;
    padding: 10px 0;
    border-bottom: 1px solid var(--border);
  }
  .row:last-child { border-bottom: none; }
  .chips { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
  .chip {
    padding: 4px 10px;
    border-radius: 999px;
    font-size: 12px;
    border: 1px solid var(--border);
    background: var(--card-alt);
    color: var(--muted);
    cursor: pointer;
  }
  .chip.active {
    color: var(--accent);
    border-color: var(--accent);
    background: var(--accent-soft);
    font-weight: 600;
  }
  pre.diff, pre.code-box {
    background: var(--card-alt);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 10px 12px;
    overflow-x: auto;
    font-family: var(--mono);
    font-size: 12px;
    max-height: 280px;
    margin: 8px 0;
    white-space: pre-wrap;
    word-break: break-word;
  }
  .diff-add { color: var(--ok); }
  .diff-del { color: var(--danger); }
  .diff-hdr { color: var(--accent); }
  .form-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(190px, 1fr));
    gap: 10px;
    margin-bottom: 10px;
  }
  .field label {
    display: block;
    font-size: 12px;
    color: var(--muted);
    margin-bottom: 4px;
  }
  .field input, .field select { width: 100%; }
  .checkbox-row {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 13px;
    color: var(--muted);
    cursor: pointer;
  }
  .checkbox-row input { width: auto; }
  .hidden { display: none !important; }
  .runs-drawer {
    margin-top: 8px;
    padding: 10px 12px;
    background: var(--card-alt);
    border: 1px solid var(--border);
    border-radius: 8px;
    width: 100%;
  }
  .log-terminal {
    height: 460px;
    overflow-y: auto;
    font-family: var(--mono);
    font-size: 12px;
    background: #060a14;
    color: #cbd5e1;
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 10px 12px;
  }
  [data-theme="light"] .log-terminal {
    background: #0f172a;
    color: #e2e8f0;
  }
  .log-line {
    padding: 3px 0;
    border-bottom: 1px dashed rgba(148, 163, 184, 0.12);
    word-break: break-word;
  }
  .log-ts { color: #64748b; margin-right: 6px; }
  .log-lvl-info { color: #38bdf8; font-weight: 600; margin-right: 6px; }
  .log-lvl-warn { color: #f59e0b; font-weight: 600; margin-right: 6px; }
  .log-lvl-error { color: #f87171; font-weight: 600; margin-right: 6px; }
  .log-lvl-event { color: #a78bfa; font-weight: 600; margin-right: 6px; }
  .modal-backdrop {
    position: fixed;
    inset: 0;
    background: rgba(3, 7, 18, 0.78);
    backdrop-filter: blur(5px);
    display: flex;
    align-items: center;
    justify-content: center;
    z-index: 100;
    padding: 16px;
  }
  .modal-box {
    width: 100%;
    max-width: 560px;
    max-height: 90vh;
    overflow-y: auto;
    background: var(--card);
    border: 1px solid var(--border-strong);
    border-radius: 14px;
    padding: 20px 22px;
    box-shadow: var(--shadow);
  }
  .modal-header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    margin-bottom: 14px;
  }
  .modal-header h3 { margin: 0; font-size: 16px; }
  #toast {
    position: fixed;
    right: 20px;
    bottom: 20px;
    z-index: 120;
    background: var(--card);
    border: 1px solid var(--accent);
    padding: 10px 15px;
    border-radius: 10px;
    font-size: 13px;
    box-shadow: var(--shadow);
    max-width: 400px;
  }
  .mobile-menu-btn { display: none; }
  @media (max-width: 860px) {
    aside.sidebar {
      position: fixed;
      left: -260px;
      transition: left 0.2s ease;
      box-shadow: var(--shadow);
    }
    aside.sidebar.open { left: 0; }
    .mobile-menu-btn { display: inline-flex; }
    main.content { padding: 14px 14px 48px; }
    header.topbar { padding: 10px 14px; }
    .grid { grid-template-columns: 1fr; }
  }
</style>
</head>
<body>

<div id="auth-overlay" class="modal-backdrop">
  <div class="modal-box" style="max-width:420px">
    <h2 style="margin:0 0 8px">🔐 agy-bot Console 2.0</h2>
    <p class="muted" style="margin-top:0">请输入 Control Plane Bearer Token（位于 <code>~/.agy-bot/config.json</code> 的 <code>controlPlane.token</code>）。Token 仅存于当前标签页 <code>sessionStorage</code>，SSE 连接全程走 Header 鉴权，不出现在 URL 中。</p>
    <div class="field" style="margin:14px 0">
      <label for="token-input">Bearer Token</label>
      <input id="token-input" type="password" placeholder="输入 controlPlane.token" autocomplete="off" />
    </div>
    <button class="primary" style="width:100%" id="token-submit">连接控制台</button>
    <p id="auth-error" class="muted" style="color:var(--danger);margin:10px 0 0"></p>
  </div>
</div>

<!-- Memory Note Modal -->
<div id="note-modal" class="modal-backdrop hidden">
  <div class="modal-box">
    <div class="modal-header">
      <h3 id="note-modal-title">新增结构化记忆</h3>
      <button class="sm" id="note-modal-close">✕</button>
    </div>
    <div class="form-grid">
      <div class="field">
        <label>作用域 (Scope)</label>
        <select id="note-scope">
          <option value="memory">memory (项目/事实记忆)</option>
          <option value="user">user (用户偏好/画像)</option>
        </select>
      </div>
      <div class="field">
        <label>分类 (Category)</label>
        <input id="note-category" placeholder="project / preference / infra / context" value="general" />
      </div>
    </div>
    <div class="form-grid">
      <div class="field">
        <label>键名 (Key, 建议 ASCII snake_case)</label>
        <input id="note-key" placeholder="如 agy_bot_release_policy" />
      </div>
      <div class="field">
        <label>显著性权重 (Salience: <span id="note-salience-val">0.80</span>)</label>
        <input id="note-salience" type="range" min="0.1" max="1" step="0.05" value="0.8" />
      </div>
    </div>
    <div class="field" style="margin-bottom:12px">
      <label>内容 (Content)</label>
      <textarea id="note-content" rows="5" placeholder="写入精炼准确的长期记忆内容..."></textarea>
    </div>
    <div style="display:flex;justify-content:flex-end;gap:8px">
      <button id="note-modal-cancel">取消</button>
      <button class="primary" id="note-modal-save">💾 保存并同步 Markdown</button>
    </div>
  </div>
</div>

<!-- Cron Edit Modal -->
<div id="cron-modal" class="modal-backdrop hidden">
  <div class="modal-box">
    <div class="modal-header">
      <h3>✏️ 编辑定时任务</h3>
      <button class="sm" id="cron-modal-close">✕</button>
    </div>
    <input type="hidden" id="edit-cron-id" />
    <div class="form-grid">
      <div class="field"><label>任务名称</label><input id="edit-cron-name" /></div>
      <div class="field"><label>Cron 表达式</label><input id="edit-cron-schedule" /></div>
      <div class="field"><label>时区</label><input id="edit-cron-tz" placeholder="Asia/Shanghai 或 auto" /></div>
      <div class="field"><label>类型</label>
        <select id="edit-cron-type">
          <option value="prompt">prompt (AI执行)</option>
          <option value="text">text (纯文本零消耗)</option>
          <option value="usage_report">usage_report (额度报告)</option>
        </select>
      </div>
      <div class="field"><label>覆盖模型 (可选)</label><input id="edit-cron-model" placeholder="如 gemini-helium-medium" /></div>
      <div class="field"><label>静默标记</label><input id="edit-cron-silent" placeholder="[NO_ALERT]" /></div>
      <div class="field"><label>渠道 ID</label><input id="edit-cron-channel" /></div>
      <div class="field"><label>会话 Chat ID</label><input id="edit-cron-chat" /></div>
      <div class="field"><label>会话类型</label>
        <select id="edit-cron-chat-type"><option value="p2p">p2p</option><option value="group">group</option></select>
      </div>
      <div class="field"><label>状态</label>
        <select id="edit-cron-enabled"><option value="true">启用</option><option value="false">暂停</option></select>
      </div>
    </div>
    <div class="field" style="margin-bottom:10px">
      <label>前置 Shell Preflight (可选，exit 0 执行，非 0 静默跳过)</label>
      <input id="edit-cron-preflight" />
    </div>
    <div class="field" style="margin-bottom:12px">
      <label>Prompt / 文本内容</label>
      <textarea id="edit-cron-prompt" rows="4"></textarea>
    </div>
    <div style="display:flex;justify-content:flex-end;gap:8px">
      <button id="cron-modal-cancel">取消</button>
      <button class="primary" id="cron-modal-save">💾 保存修改</button>
    </div>
  </div>
</div>

<div class="app-shell">
  <aside class="sidebar" id="sidebar">
    <div class="sidebar-brand">
      <span class="brand-orb"></span>
      <div>
        <div class="brand-title">agy-bot Console</div>
        <div class="brand-sub">Control Plane 2.0</div>
      </div>
    </div>
    <div class="sidebar-bot">
      <label for="bot-select">当前 Bot</label>
      <select id="bot-select" aria-label="选择 Bot"></select>
    </div>
    <nav class="side-nav" id="nav-tabs">
      <button class="active" data-tab="overview"><span class="nav-left">📊 总览 &amp; 额度</span></button>
      <button data-tab="identity"><span class="nav-left">🧠 记忆 &amp; 人设</span></button>
      <button data-tab="cron"><span class="nav-left">⏰ 定时 &amp; 预警</span></button>
      <button data-tab="evolution"><span class="nav-left">🧬 进化 &amp; 技能</span><span id="pending-badge" class="nav-badge hidden">0</span></button>
      <button data-tab="webhooks"><span class="nav-left">🪝 Webhooks</span></button>
      <button data-tab="logs"><span class="nav-left">📜 实时日志</span></button>
    </nav>
    <div class="sidebar-footer">
      <span id="sse-pill" class="pill warn" style="justify-content:center">SSE 未连接</span>
      <div style="display:flex;gap:6px">
        <button id="theme-btn" class="sm" style="flex:1" title="切换深浅主题">🌓 主题</button>
        <button id="logout-btn" class="sm danger" style="flex:1">退出</button>
      </div>
    </div>
  </aside>

  <div class="workspace">
    <header class="topbar">
      <div class="topbar-left">
        <button class="sm mobile-menu-btn" id="mobile-menu-btn">☰</button>
        <span class="topbar-title" id="page-title">总览 &amp; 额度</span>
      </div>
      <div class="toolbar">
        <button class="sm" id="reload-channels-btn">🔄 热重载渠道</button>
        <button class="sm primary" id="refresh-current-btn">↻ 刷新当前页</button>
      </div>
    </header>

    <main class="content">
      <!-- TAB 1: OVERVIEW -->
      <section id="tab-overview">
        <div class="kpi-grid">
          <div class="kpi">
            <div class="kpi-label">在线渠道</div>
            <div class="kpi-value" id="kpi-channels">-</div>
            <div class="kpi-sub" id="kpi-channels-sub">加载中...</div>
          </div>
          <div class="kpi">
            <div class="kpi-label">记忆预算占用</div>
            <div class="kpi-value" id="kpi-memory">-</div>
            <div class="kpi-sub" id="kpi-memory-sub">加载中...</div>
          </div>
          <div class="kpi">
            <div class="kpi-label">定时任务</div>
            <div class="kpi-value" id="kpi-cron">-</div>
            <div class="kpi-sub" id="kpi-cron-sub">加载中...</div>
          </div>
          <div class="kpi">
            <div class="kpi-label">待审自进化提案</div>
            <div class="kpi-value" id="kpi-proposals">-</div>
            <div class="kpi-sub" id="kpi-proposals-sub">加载中...</div>
          </div>
        </div>

        <div class="grid">
          <div class="card">
            <h3>Bot 运行状态与在线渠道 <button class="sm" id="refresh-overview-btn">刷新</button></h3>
            <div id="overview-bot-info" class="muted">加载中...</div>
          </div>
          <div class="card">
            <h3>订阅额度池 <button class="sm primary" id="refresh-usage-btn">强制刷新</button></h3>
            <div id="overview-usage" class="muted">加载中...</div>
          </div>
        </div>

        <div class="card">
          <h3>运行时 &amp; 进化参数快捷配置 <button class="sm primary" id="save-bot-cfg-btn">💾 保存配置</button></h3>
          <div class="form-grid">
            <div class="field"><label>默认模型 (defaultModel)</label><input id="cfg-model" placeholder="auto / gemini-4-neon / gemini-helium" /></div>
            <div class="field"><label>默认思考强度 (defaultEffort)</label>
              <select id="cfg-effort">
                <option value="">auto</option>
                <option value="low">low</option>
                <option value="medium">medium</option>
                <option value="high">high</option>
                <option value="xhigh">xhigh</option>
              </select>
            </div>
            <div class="field"><label>默认执行模式 (defaultMode)</label>
              <select id="cfg-mode">
                <option value="default">default</option>
                <option value="accept-edits">accept-edits</option>
                <option value="auto">auto</option>
                <option value="plan">plan</option>
              </select>
            </div>
            <div class="field"><label>审批策略 (approvalPolicy)</label>
              <select id="cfg-approval">
                <option value="smart">smart</option>
                <option value="turbo">turbo</option>
                <option value="strict">strict</option>
              </select>
            </div>
            <div class="field"><label>反思模型 (reflectionModel)</label><input id="cfg-evo-model" placeholder="auto / gemini-helium-medium" /></div>
            <div class="field"><label>自动记忆压缩间隔 (分钟, 0关闭)</label><input id="cfg-compact-interval" type="number" min="0" max="43200" /></div>
          </div>
          <div style="display:flex;flex-wrap:wrap;gap:16px;align-items:center">
            <label class="checkbox-row"><input type="checkbox" id="cfg-mem-auto" /> 自动更新长期记忆 (memoryAutoUpdate)</label>
            <label class="checkbox-row"><input type="checkbox" id="cfg-reflect-complex" /> 复杂回合后自动反思 (reflectAfterComplexTurn)</label>
          </div>
        </div>

        <div class="card">
          <h3>最近实时事件 <button class="sm" id="goto-logs-btn">查看完整日志 →</button></h3>
          <div id="overview-events" class="muted">等待事件...</div>
        </div>
      </section>

      <!-- TAB 2: MEMORY & IDENTITY -->
      <section id="tab-identity" class="hidden">
        <div class="card">
          <h3>
            <span>长期记忆健康度 &amp; 一键压缩治理</span>
            <span style="display:flex;flex-wrap:wrap;gap:8px;align-items:center">
              <label class="checkbox-row"><input type="checkbox" id="compact-force-chk" /> 强制压缩 (force)</label>
              <button class="sm" id="compact-dryrun-btn">🔍 干跑预览</button>
              <button class="sm primary" id="compact-run-btn">🗜️ 执行压缩</button>
            </span>
          </h3>
          <div id="memory-health-box" class="muted">加载中...</div>
          <div id="compact-result-box" class="hidden" style="margin-top:12px"></div>
        </div>

        <div class="card">
          <h3>
            <span>SQLite 结构化记忆管理器</span>
            <span style="display:flex;flex-wrap:wrap;gap:8px;align-items:center">
              <div class="chips" id="memory-scope-chips">
                <span class="chip active" data-scope="all">全部</span>
                <span class="chip" data-scope="memory">MEMORY</span>
                <span class="chip" data-scope="user">USER</span>
              </div>
              <input id="memory-search-input" placeholder="按 key / 分类 / 内容过滤..." style="width:200px" />
              <select id="memory-sort-select" style="width:auto">
                <option value="salience">按权重排序</option>
                <option value="length">按字数降序</option>
              </select>
              <button class="sm primary" id="add-note-btn">➕ 新增记忆</button>
            </span>
          </h3>
          <div id="memory-notes-list" class="muted">加载中...</div>
        </div>

        <div class="card">
          <h3>
            <span>身份与记忆文档（保存自动 Git 快照） <span id="identity-dirty-pill" class="pill warn hidden">未保存</span></span>
            <span style="display:flex;gap:8px;align-items:center">
              <span id="identity-chars" class="muted mono">0 chars</span>
              <select id="identity-file-select">
                <option value="soul">SOUL.md</option>
                <option value="user">USER.md</option>
                <option value="memory">MEMORY.md</option>
              </select>
              <button class="primary sm" id="save-identity-btn">💾 保存并提交快照</button>
            </span>
          </h3>
          <textarea id="identity-editor" rows="16"></textarea>
        </div>
      </section>

      <!-- TAB 3: CRON & QUOTA ALERT -->
      <section id="tab-cron" class="hidden">
        <div class="card">
          <h3>定时任务列表 <button class="sm" id="refresh-cron-btn">刷新</button></h3>
          <div id="cron-list" class="muted">加载中...</div>
        </div>

        <div class="card">
          <h3>新建定时任务</h3>
          <div class="form-grid">
            <div class="field"><label>任务名称</label><input id="cron-name" placeholder="每日简报" /></div>
            <div class="field"><label>5 位 Cron 表达式</label><input id="cron-schedule" placeholder="0 9 * * *" /></div>
            <div class="field"><label>时区 (IANA / auto)</label><input id="cron-tz" value="Asia/Shanghai" /></div>
            <div class="field"><label>类型</label>
              <select id="cron-type">
                <option value="prompt">prompt (AI执行)</option>
                <option value="text">text (纯文本零消耗)</option>
                <option value="usage_report">usage_report (额度报告)</option>
              </select>
            </div>
            <div class="field"><label>覆盖模型 (可选)</label><input id="cron-model" placeholder="如 gemini-helium-medium" /></div>
            <div class="field"><label>静默标记 (可选)</label><input id="cron-silent" placeholder="[NO_ALERT]" /></div>
            <div class="field"><label>推送渠道 ID</label><input id="cron-channel" placeholder="如 feishu-agy-main-1" /></div>
            <div class="field"><label>推送会话 Chat ID</label><input id="cron-chat" placeholder="如 oc_xxx" /></div>
            <div class="field"><label>会话类型</label>
              <select id="cron-chat-type"><option value="p2p">p2p</option><option value="group">group</option></select>
            </div>
          </div>
          <div class="field" style="margin-bottom:10px">
            <label>前置 Shell Preflight (可选，exit 0 执行，非 0 静默跳过)</label>
            <input id="cron-preflight" placeholder="例如 bash /path/to/check.sh" />
          </div>
          <div class="field" style="margin-bottom:10px">
            <label>Prompt / 文本内容（可用 {{preflight}} 插入前置输出）</label>
            <textarea id="cron-prompt" rows="3" placeholder="汇总今日待办...（若无需打扰可要求回复 [NO_ALERT]）"></textarea>
          </div>
          <button class="primary" id="create-cron-btn">➕ 创建定时任务</button>
        </div>

        <div class="card">
          <h3>额度提醒配置 <button class="sm" id="check-quota-now-btn">🔍 立即检测</button></h3>
          <div class="form-grid">
            <div class="field"><label>开启自动巡检</label>
              <select id="qa-enabled"><option value="true">开启</option><option value="false">关闭</option></select>
            </div>
            <div class="field"><label>低额度预警线 (%)</label><input id="qa-low" type="number" min="1" max="95" /></div>
            <div class="field"><label>严重预警线 (%)</label><input id="qa-critical" type="number" min="1" max="90" /></div>
            <div class="field"><label>重置前余量提醒 (小时, 0关闭)</label><input id="qa-prereset" type="number" min="0" max="168" /></div>
            <div class="field"><label>重置前触发余量 (%)</label><input id="qa-minpct" type="number" min="1" max="100" /></div>
            <div class="field"><label>巡检间隔 (分钟)</label><input id="qa-interval" type="number" min="5" max="1440" /></div>
          </div>
          <button class="primary" id="save-quota-btn">保存额度预警规则</button>
        </div>
      </section>

      <!-- TAB 4: EVOLUTION & SKILLS -->
      <section id="tab-evolution" class="hidden">
        <div class="card">
          <h3>
            <span>自进化提案工作台</span>
            <span style="display:flex;flex-wrap:wrap;gap:8px;align-items:center">
              <div class="chips" id="proposal-status-chips">
                <span class="chip active" data-status="all">全部</span>
                <span class="chip" data-status="pending">待审批</span>
                <span class="chip" data-status="applied">已应用</span>
                <span class="chip" data-status="rejected">已拒绝</span>
              </div>
              <button class="sm" id="refresh-evo-btn">刷新</button>
            </span>
          </h3>
          <div id="proposals-list" class="muted">加载中...</div>
        </div>
        <div class="grid">
          <div class="card">
            <h3>技能审计 (/skills audit)</h3>
            <div id="skills-audit-box" class="muted">加载中...</div>
          </div>
          <div class="card">
            <h3>Git 版本快照 &amp; 回滚</h3>
            <div id="git-log-box" class="muted">加载中...</div>
          </div>
        </div>
      </section>

      <!-- TAB 5: WEBHOOKS -->
      <section id="tab-webhooks" class="hidden">
        <div class="card">
          <h3>已配置 Webhooks <button class="sm" id="refresh-hooks-btn">刷新</button></h3>
          <div id="hooks-list" class="muted">加载中...</div>
        </div>
        <div class="card">
          <h3>新增 Webhook 触发器</h3>
          <div class="form-grid">
            <div class="field"><label>Hook ID (小写字母/数字/-/_)</label><input id="hook-id" placeholder="email-alert" /></div>
            <div class="field"><label>名称</label><input id="hook-name" placeholder="告警邮件转发" /></div>
            <div class="field"><label>鉴权方式</label>
              <select id="hook-auth">
                <option value="either">either (Bearer 或 GitHub HMAC)</option>
                <option value="bearer">bearer (Bearer / X-Webhook-Secret)</option>
                <option value="github-hmac">github-hmac (X-Hub-Signature-256)</option>
                <option value="hmac-v2">hmac-v2 (Timestamp + HMAC-V2 + 去重)</option>
              </select>
            </div>
            <div class="field"><label>执行动作</label>
              <select id="hook-action">
                <option value="prompt">prompt (AI 总结，支持 [NO_ALERT])</option>
                <option value="text">text (直接原样转发，零 Token)</option>
              </select>
            </div>
            <div class="field"><label>覆盖模型 (可选)</label><input id="hook-model" placeholder="留空用默认模型" /></div>
            <div class="field"><label>自定义 Secret (留空自动生成)</label><input id="hook-secret" placeholder="留空自动生成并写入 0600 .env" /></div>
            <div class="field"><label>目标渠道 ID (可选)</label><input id="hook-channel" placeholder="如 feishu-agy-main-1" /></div>
            <div class="field"><label>目标会话 Chat ID (可选)</label><input id="hook-chat" placeholder="如 oc_xxx" /></div>
            <div class="field"><label>会话类型</label>
              <select id="hook-chat-type"><option value="p2p">p2p</option><option value="group">group</option></select>
            </div>
          </div>
          <div class="field" style="margin-bottom:10px">
            <label>Prompt / 转发模板（可用 {{event}} {{source}} {{subject}} {{payload}}）</label>
            <textarea id="hook-template" rows="3">收到外部事件（{{event}} / {{source}}）：
标题：{{subject}}

{{payload}}

请简洁提炼关键告警与建议；若是无关噪音仅回复 [NO_ALERT]。</textarea>
          </div>
          <button class="primary" id="create-hook-btn">➕ 创建 Webhook</button>
          <div id="hook-created-secret" class="hidden" style="margin-top:10px;padding:10px;border:1px solid var(--warn);border-radius:8px"></div>
        </div>
        <div class="card">
          <h3>最近触发记录</h3>
          <div id="hook-runs-list" class="muted">加载中...</div>
        </div>
      </section>

      <!-- TAB 6: LIVE LOGS & EVENTS -->
      <section id="tab-logs" class="hidden">
        <div class="card">
          <h3>
            <span>实时日志 &amp; SSE 事件终端</span>
            <span style="display:flex;flex-wrap:wrap;gap:8px;align-items:center">
              <div class="chips" id="log-level-chips">
                <span class="chip active" data-level="all">全部</span>
                <span class="chip" data-level="info">INFO</span>
                <span class="chip" data-level="warn">WARN</span>
                <span class="chip" data-level="error">ERROR</span>
                <span class="chip" data-level="event">EVENT</span>
              </div>
              <input id="log-filter-input" placeholder="过滤日志关键词..." style="width:190px" />
              <button class="sm" id="log-pause-btn">⏸️ 暂停滚动</button>
              <button class="sm" id="log-copy-btn">📋 复制</button>
              <button class="sm" id="log-clear-btn">🗑️ 清空视图</button>
            </span>
          </h3>
          <div id="log-terminal" class="log-terminal">等待日志流连接...</div>
        </div>
      </section>
    </main>
  </div>
</div>

<div id="toast" class="hidden"></div>

<script>
(function () {
  const PAGE_TITLES = {
    overview: '总览 & 额度',
    identity: '记忆 & 人设治理',
    cron: '定时任务 & 额度预警',
    evolution: '自进化提案 & 技能审计',
    webhooks: 'Webhooks 触发器',
    logs: '实时日志 & 事件流',
  };

  const state = {
    token: sessionStorage.getItem('agy_cp_token') || '',
    tab: 'overview',
    bots: [],
    statusBots: [],
    botId: '',
    identity: { soul: '', user: '', memory: '' },
    identityDirty: false,
    memoryNotes: [],
    memoryHealth: null,
    memoryScopeFilter: 'all',
    cronJobs: [],
    proposals: [],
    proposalFilter: 'all',
    hooks: [],
    logs: [],
    recentEvents: [],
    logLevelFilter: 'all',
    logPaused: false,
    sseAbort: null,
    sseReconnectTimer: null,
  };

  // Restore saved theme
  const savedTheme = localStorage.getItem('agy_cp_theme');
  if (savedTheme === 'light' || savedTheme === 'dark') {
    document.documentElement.dataset.theme = savedTheme === 'light' ? 'light' : '';
  }

  // Support #token=... fragment once and immediately strip it from URL
  if (location.hash && location.hash.startsWith('#token=')) {
    try {
      const t = decodeURIComponent(location.hash.slice(7)).trim();
      if (t) {
        state.token = t;
        sessionStorage.setItem('agy_cp_token', t);
      }
    } catch {}
    history.replaceState(null, '', location.pathname + location.search);
  }

  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
  const fmtTime = (ms) => ms ? new Date(ms).toLocaleString() : '-';

  let toastTimer = null;
  function toast(msg) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 3600);
  }

  async function api(path, opts = {}) {
    const headers = Object.assign({ authorization: 'Bearer ' + state.token }, opts.headers || {});
    if (opts.body !== undefined && typeof opts.body !== 'string') {
      headers['content-type'] = 'application/json';
      opts.body = JSON.stringify(opts.body);
    }
    const resp = await fetch(path, { ...opts, headers });
    const text = await resp.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
    if (!resp.ok) {
      if (resp.status === 401) {
        disconnectSse();
        $('auth-overlay').classList.remove('hidden');
      }
      throw new Error(data.error || ('HTTP ' + resp.status));
    }
    return data;
  }

  // ── Header-Authenticated SSE Stream (Token never placed in URL) ──────────

  function disconnectSse() {
    clearTimeout(state.sseReconnectTimer);
    state.sseReconnectTimer = null;
    if (state.sseAbort) {
      state.sseAbort.abort();
      state.sseAbort = null;
    }
    const pill = $('sse-pill');
    pill.textContent = 'SSE 未连接';
    pill.className = 'pill warn';
  }

  function pushLogEntry(entry) {
    state.logs.push(entry);
    if (state.logs.length > 400) state.logs.splice(0, state.logs.length - 400);
    renderLogs();
  }

  function pushEventEntry(type, data) {
    const entry = { ts: Date.now(), type, data };
    state.recentEvents.unshift(entry);
    if (state.recentEvents.length > 80) state.recentEvents.pop();
    renderOverviewEvents();
    pushLogEntry({
      ts: entry.ts,
      level: 'event',
      source: type,
      message: typeof data === 'string' ? data : JSON.stringify(data),
    });
  }

  async function connectSse(attempt = 0) {
    disconnectSse();
    if (!state.token) return;
    const ctrl = new AbortController();
    state.sseAbort = ctrl;
    const pill = $('sse-pill');
    pill.textContent = 'SSE 连接中...';
    pill.className = 'pill warn';

    try {
      const resp = await fetch('/api/v1/events', {
        headers: { authorization: 'Bearer ' + state.token, accept: 'text/event-stream' },
        signal: ctrl.signal,
      });
      if (resp.status === 401) {
        sessionStorage.removeItem('agy_cp_token');
        state.token = '';
        disconnectSse();
        $('auth-error').textContent = 'Bearer Token 已失效（HTTP 401），请重新输入。';
        $('auth-overlay').classList.remove('hidden');
        return;
      }
      if (!resp.ok || !resp.body) {
        throw new Error('SSE HTTP ' + resp.status);
      }
      pill.textContent = 'SSE 实时已连';
      pill.className = 'pill ok';
      attempt = 0;

      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      let currentEvent = 'message';
      let dataLines = [];

      const dispatch = () => {
        if (!dataLines.length) return;
        const raw = dataLines.join('\\n');
        let parsed = raw;
        try { parsed = JSON.parse(raw); } catch {}
        if (currentEvent === 'ready') {
          // connected heartbeat
        } else if (currentEvent === 'log' && parsed && typeof parsed === 'object') {
          pushLogEntry(parsed);
        } else {
          pushEventEntry(currentEvent, parsed);
        }
        currentEvent = 'message';
        dataLines = [];
      };

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\\n')) !== -1) {
          const line = buf.slice(0, idx).replace(/\\r$/, '');
          buf = buf.slice(idx + 1);
          if (line === '') {
            dispatch();
          } else if (line.startsWith(':')) {
            // heartbeat comment
          } else if (line.startsWith('event:')) {
            currentEvent = line.slice(6).trim() || 'message';
          } else if (line.startsWith('data:')) {
            dataLines.push(line.slice(5).trimStart());
          }
        }
      }
    } catch (err) {
      if (ctrl.signal.aborted) return;
      pill.textContent = 'SSE 重连中';
      pill.className = 'pill warn';
    }
    if (!ctrl.signal.aborted && state.token) {
      const delay = Math.min(15000, 1200 * Math.pow(1.6, attempt));
      state.sseReconnectTimer = setTimeout(() => void connectSse(attempt + 1), delay);
    }
  }

  async function loadInitialLogs() {
    try {
      const [lRes, eRes] = await Promise.all([
        api('/api/v1/logs?limit=200'),
        api('/api/v1/events/recent?limit=40'),
      ]);
      const logs = (lRes.logs || []).map((l) => ({
        ts: l.ts,
        level: l.level || 'info',
        source: l.source || 'gateway',
        message: l.message,
      }));
      const evts = (eRes.events || []).map((e) => ({
        ts: e.ts,
        level: 'event',
        source: e.type,
        message: typeof e.data === 'string' ? e.data : JSON.stringify(e.data),
      }));
      state.recentEvents = (eRes.events || []).slice().reverse();
      state.logs = logs.concat(evts).sort((a, b) => a.ts - b.ts).slice(-350);
      renderOverviewEvents();
      renderLogs();
    } catch {}
  }

  function renderLogs() {
    const box = $('log-terminal');
    if (!box) return;
    const q = ($('log-filter-input')?.value || '').trim().toLowerCase();
    const lvl = state.logLevelFilter;
    const filtered = state.logs.filter((l) => {
      if (lvl !== 'all' && l.level !== lvl) return false;
      if (q && !(String(l.source) + ' ' + String(l.message)).toLowerCase().includes(q)) return false;
      return true;
    });
    if (!filtered.length) {
      box.innerHTML = '<div class="muted">暂无匹配的日志或事件。</div>';
      return;
    }
    box.innerHTML = filtered.map((l) => {
      const cls = 'log-lvl-' + (['info','warn','error','event'].includes(l.level) ? l.level : 'info');
      return '<div class="log-line"><span class="log-ts">' + esc(new Date(l.ts).toLocaleTimeString()) + '</span>' +
        '<span class="' + cls + '">[' + esc(String(l.level).toUpperCase()) + ']</span>' +
        '<span style="color:#94a3b8;margin-right:6px">' + esc(l.source) + '</span>' +
        '<span>' + esc(l.message) + '</span></div>';
    }).join('');
    if (!state.logPaused) {
      box.scrollTop = box.scrollHeight;
    }
  }

  function renderOverviewEvents() {
    const box = $('overview-events');
    if (!box) return;
    if (!state.recentEvents.length) {
      box.textContent = '暂无近期实时事件。';
      return;
    }
    box.innerHTML = state.recentEvents.slice(0, 8).map((e) =>
      '<div class="row"><div><span class="pill info">' + esc(e.type) + '</span> <span class="mono">' + esc(typeof e.data === 'string' ? e.data : JSON.stringify(e.data)).slice(0, 140) + '</span></div><span class="muted" style="font-size:11px">' + esc(new Date(e.ts).toLocaleTimeString()) + '</span></div>'
    ).join('');
  }

  // ── Bots & Overview ──────────────────────────────────────────────────────

  async function loadBots() {
    const [bRes, sRes] = await Promise.all([api('/api/v1/bots'), api('/api/v1/status')]);
    state.bots = bRes.bots || [];
    state.statusBots = sRes.bots || [];
    const sel = $('bot-select');
    sel.innerHTML = '';
    for (const b of state.bots) {
      const opt = document.createElement('option');
      opt.value = b.id;
      opt.textContent = b.name + ' (' + b.id + ')';
      sel.appendChild(opt);
    }
    if (!state.botId || !state.bots.some((b) => b.id === state.botId)) {
      state.botId = state.bots[0]?.id || '';
    }
    sel.value = state.botId;
    renderOverviewBot();
    fillBotConfigForm();
  }

  function renderOverviewBot() {
    const bot = state.bots.find((b) => b.id === state.botId);
    const st = state.statusBots.find((b) => b.id === state.botId);
    if (!bot) {
      $('overview-bot-info').textContent = '暂无已配置的 Bot。';
      return;
    }
    const chList = st?.channels || [];
    const onlineCnt = chList.filter((c) => c.connected).length;
    $('kpi-channels').textContent = onlineCnt + ' / ' + chList.length;
    $('kpi-channels-sub').textContent = chList.map((c) => c.type).join(', ') || '未绑定渠道';

    const chHtml = chList.map((c) =>
      '<span class="pill ' + (c.connected ? 'ok' : 'danger') + '">' + esc(c.type) + ' · ' + esc(c.id) + ' (' + esc(c.state) + ')</span>'
    ).join(' ') || '<span class="muted">无活跃渠道</span>';

    const hs = bot.hindsight;
    const hsText = hs?.enabled
      ? 'bank=' + hs.bankId + ' (recall=' + Boolean(hs.autoRecall) + ', retain=' + Boolean(hs.autoRetain) + ')'
      : '未启用';

    $('overview-bot-info').innerHTML =
      '<div class="row"><span>名称 / ID</span><span class="mono">' + esc(bot.name) + ' / ' + esc(bot.id) + '</span></div>' +
      '<div class="row"><span>默认模型 / 思考 / 模式</span><span class="mono">' + esc(bot.runtime.defaultModel || 'auto') + ' / ' + esc(bot.runtime.defaultEffort || 'auto') + ' / ' + esc(bot.runtime.defaultMode) + '</span></div>' +
      '<div class="row"><span>审批策略 / 反思模型</span><span class="mono">' + esc(bot.runtime.approvalPolicy) + ' / ' + esc(bot.evolution.reflectionModel) + '</span></div>' +
      '<div class="row"><span>Hindsight 语义图谱</span><span class="mono">' + esc(hsText) + '</span></div>' +
      '<div class="row"><span>隔离模式 / 本地 MCP</span><span class="mono">shield=' + Boolean(bot.isolation?.shieldHostGeminiConfig) + ' · ' + Object.keys(bot.isolation?.localMcpServers || {}).length + ' MCP</span></div>' +
      '<div class="row"><span>在线渠道</span><div style="display:flex;flex-wrap:wrap;gap:6px">' + chHtml + '</div></div>';
  }

  function fillBotConfigForm() {
    const bot = state.bots.find((b) => b.id === state.botId);
    if (!bot) return;
    $('cfg-model').value = bot.runtime.defaultModel || '';
    $('cfg-effort').value = bot.runtime.defaultEffort || '';
    $('cfg-mode').value = bot.runtime.defaultMode || 'default';
    $('cfg-approval').value = bot.runtime.approvalPolicy || 'smart';
    $('cfg-evo-model').value = bot.evolution.reflectionModel || 'auto';
    $('cfg-compact-interval').value = bot.evolution.consolidationIntervalMinutes ?? 0;
    $('cfg-mem-auto').checked = Boolean(bot.evolution.memoryAutoUpdate);
    $('cfg-reflect-complex').checked = Boolean(bot.evolution.reflectAfterComplexTurn);
  }

  async function loadOverviewKpis() {
    if (!state.botId) return;
    try {
      const [mRes, cRes, pRes] = await Promise.all([
        api('/api/v1/bots/' + encodeURIComponent(state.botId) + '/memory/stats'),
        api('/api/v1/bots/' + encodeURIComponent(state.botId) + '/cron'),
        api('/api/v1/bots/' + encodeURIComponent(state.botId) + '/proposals'),
      ]);
      const h = mRes.health;
      if (h) {
        $('kpi-memory').textContent = Math.round(h.memoryUtilizationPct) + '%';
        $('kpi-memory-sub').textContent = h.totalCount + ' 条 · ' + (h.recommendCompact ? '建议压缩' : '健康');
      }
      const jobs = cRes.jobs || [];
      const enabledJobs = jobs.filter((j) => j.enabled).length;
      $('kpi-cron').textContent = enabledJobs + ' / ' + jobs.length;
      $('kpi-cron-sub').textContent = enabledJobs + ' 条启用中';

      const props = pRes.proposals || [];
      const pending = props.filter((p) => p.status === 'pending').length;
      $('kpi-proposals').textContent = String(pending);
      $('kpi-proposals-sub').textContent = '总计 ' + props.length + ' 条历史提案';
      updatePendingBadge(pending);
    } catch {}
  }

  function updatePendingBadge(count) {
    const b = $('pending-badge');
    if (count > 0) {
      b.textContent = String(count);
      b.classList.remove('hidden');
    } else {
      b.classList.add('hidden');
    }
  }

  async function loadUsage(refresh = false) {
    const box = $('overview-usage');
    box.textContent = '拉取订阅额度中...';
    try {
      const res = await api('/api/v1/usage' + (refresh ? '?refresh=1' : ''));
      const groups = res.usage?.groups || [];
      if (!groups.length) {
        box.textContent = res.usage?.rawText || '暂无额度数据';
        return;
      }
      box.innerHTML = groups.map((g) => {
        const buckets = (g.buckets || []).map((bk) => {
          const pct = Math.round((bk.remaining_fraction ?? 0) * 100);
          const cls = pct <= 15 ? 'danger' : pct <= 35 ? 'warn' : '';
          return '<div style="margin:6px 0">' +
            '<div style="display:flex;justify-content:space-between;font-size:13px"><span>' + esc(bk.label || bk.window || 'quota') + '</span><strong>' + pct + '%</strong></div>' +
            '<div class="bar-track"><div class="bar-fill ' + cls + '" style="width:' + pct + '%"></div></div>' +
            '<div class="muted" style="font-size:11px">' + esc(bk.reset_time || '') + '</div>' +
          '</div>';
        }).join('');
        return '<div style="margin-bottom:10px"><strong>' + esc(g.name || g.group_name || '') + '</strong>' + buckets + '</div>';
      }).join('');
    } catch (e) {
      box.innerHTML = '<span style="color:var(--danger)">拉取失败: ' + esc(e.message) + '</span>';
    }
  }

  // ── Memory & Identity ────────────────────────────────────────────────────

  async function loadIdentity() {
    if (!state.botId) return;
    const res = await api('/api/v1/bots/' + encodeURIComponent(state.botId) + '/memory');
    state.identity = res.identity || { soul: '', user: '', memory: '' };
    state.memoryNotes = res.notes || [];
    state.memoryHealth = res.health || null;
    const which = $('identity-file-select').value;
    $('identity-editor').value = state.identity[which] || '';
    state.identityDirty = false;
    updateIdentityMeta();
    renderMemoryHealth();
    renderMemoryNotes();
  }

  function updateIdentityMeta() {
    $('identity-chars').textContent = ($('identity-editor').value || '').length + ' chars';
    $('identity-dirty-pill').classList.toggle('hidden', !state.identityDirty);
  }

  function renderMemoryHealth() {
    const h = state.memoryHealth;
    const box = $('memory-health-box');
    if (!h) {
      box.textContent = '暂无健康度统计。';
      return;
    }
    const mPct = Math.min(100, Math.round(h.memoryUtilizationPct));
    const uPct = Math.min(100, Math.round(h.userUtilizationPct));
    const mCls = mPct >= 85 ? 'danger' : mPct >= 65 ? 'warn' : '';
    const uCls = uPct >= 85 ? 'danger' : uPct >= 65 ? 'warn' : '';
    const statusPill = h.recommendCompact
      ? '<span class="pill warn">建议执行压缩</span>'
      : '<span class="pill ok">状态健康</span>';

    box.innerHTML =
      '<div class="grid" style="margin-bottom:8px">' +
        '<div>' +
          '<div style="display:flex;justify-content:space-between"><span><strong>MEMORY.md</strong> (' + h.memoryCount + ' 条' + (h.memoryOmittedCount ? ', 溢出省略 ' + h.memoryOmittedCount + ' 条' : '') + ')</span><span class="mono">' + h.memoryTotalRawChars + ' / ' + h.memoryMaxChars + ' (' + Math.round(h.memoryUtilizationPct) + '%)</span></div>' +
          '<div class="bar-track"><div class="bar-fill ' + mCls + '" style="width:' + mPct + '%"></div></div>' +
        '</div>' +
        '<div>' +
          '<div style="display:flex;justify-content:space-between"><span><strong>USER.md</strong> (' + h.userCount + ' 条' + (h.userOmittedCount ? ', 溢出省略 ' + h.userOmittedCount + ' 条' : '') + ')</span><span class="mono">' + h.userTotalRawChars + ' / ' + h.userMaxChars + ' (' + Math.round(h.userUtilizationPct) + '%)</span></div>' +
          '<div class="bar-track"><div class="bar-fill ' + uCls + '" style="width:' + uPct + '%"></div></div>' +
        '</div>' +
      '</div>' +
      '<div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center">' +
        statusPill +
        '<span class="pill">陈旧候选 (&gt;' + h.decayDays + '天): ' + (h.staleCandidates?.length || 0) + '</span>' +
        (h.reasons?.length ? '<span class="muted">' + esc(h.reasons.join(' · ')) + '</span>' : '') +
      '</div>';
  }

  function renderMemoryNotes() {
    const q = ($('memory-search-input').value || '').trim().toLowerCase();
    const sortBy = $('memory-sort-select')?.value || 'salience';
    const list = state.memoryNotes.filter((n) => {
      if (state.memoryScopeFilter !== 'all' && n.scope !== state.memoryScopeFilter) return false;
      if (q && !(n.key + ' ' + n.category + ' ' + n.content).toLowerCase().includes(q)) return false;
      return true;
    }).slice().sort((a, b) =>
      sortBy === 'length'
        ? (b.content?.length || 0) - (a.content?.length || 0)
        : (b.salience - a.salience) || (b.updatedAt - a.updatedAt)
    );
    $('memory-notes-list').innerHTML = list.length
      ? list.map((n) =>
          '<div class="row">' +
            '<div style="flex:1;min-width:220px">' +
              '<div><strong>' + esc(n.key) + '</strong> ' +
                '<span class="pill ' + (n.scope === 'user' ? 'info' : '') + '">' + esc(n.scope + '/' + n.category) + '</span> ' +
                '<span class="muted mono">' + (n.content?.length || 0) + 'ch · salience=' + Number(n.salience).toFixed(2) + ' · hits=' + (n.accessCount || 0) + '</span></div>' +
              '<div class="muted" style="margin-top:4px;white-space:pre-wrap">' + esc(n.content) + '</div>' +
            '</div>' +
            '<div style="display:flex;gap:6px">' +
              '<button class="sm" data-note-edit="' + esc(n.id) + '">✏️ 编辑</button>' +
              '<button class="sm danger" data-note-del-scope="' + esc(n.scope) + '" data-note-del-key="' + esc(n.key) + '">🗑️ 删除</button>' +
            '</div>' +
          '</div>'
        ).join('')
      : '无匹配记忆条目。';
  }

  function openNoteModal(note) {
    $('note-modal-title').textContent = note ? '✏️ 编辑结构化记忆' : '➕ 新增结构化记忆';
    $('note-scope').value = note ? note.scope : 'memory';
    $('note-scope').disabled = Boolean(note);
    $('note-category').value = note ? note.category : 'general';
    $('note-key').value = note ? note.key : '';
    $('note-key').disabled = Boolean(note);
    const sal = note ? Number(note.salience) : 0.8;
    $('note-salience').value = String(sal);
    $('note-salience-val').textContent = sal.toFixed(2);
    $('note-content').value = note ? note.content : '';
    $('note-modal').classList.remove('hidden');
  }

  async function runMemoryCompact(dryRun) {
    const force = $('compact-force-chk').checked;
    const box = $('compact-result-box');
    box.classList.remove('hidden');
    box.innerHTML = '<div class="muted">' + (dryRun ? '正在执行干跑分析（不写盘）...' : '正在执行记忆压缩...') + '</div>';
    try {
      const r = await api('/api/v1/bots/' + encodeURIComponent(state.botId) + '/memory/compact', {
        method: 'POST',
        body: { dryRun, force },
      });
      const delHtml = (r.deletedKeys || []).length
        ? '<div><strong>计划/已删除 (' + r.deletedKeys.length + ')：</strong>' + r.deletedKeys.map((d) => '<code>' + esc(d.scope + ':' + d.key) + '</code>').join(', ') + '</div>'
        : '';
      const upsHtml = (r.upsertedKeys || []).length
        ? '<div><strong>合并/更新 (' + r.upsertedKeys.length + ')：</strong>' + r.upsertedKeys.map((k) => '<code>' + esc(k) + '</code>').join(', ') + '</div>'
        : '';
      box.innerHTML =
        '<div style="padding:12px;border:1px solid var(--border-strong);border-radius:10px;background:var(--card-alt)">' +
          '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px">' +
            '<strong>' + (r.dryRun ? '🔍 干跑预览结果' : '✅ 压缩完成') + '</strong>' +
            '<span class="mono muted">' + r.beforeCount + ' → ' + r.afterCount + ' 条 · MEMORY ' + r.beforeMemoryChars + ' → ' + r.afterMemoryChars + ' chars</span>' +
          '</div>' +
          '<div class="muted" style="margin-bottom:6px">' + esc(r.summary || '无摘要') + '</div>' +
          (r.guardrailTriggered ? '<div class="pill warn" style="margin-bottom:6px">⚠️ 防护触发: ' + esc(r.guardrailTriggered) + '</div>' : '') +
          upsHtml + delHtml +
          (r.gitCommit ? '<div class="muted mono" style="margin-top:6px">Git 快照: ' + esc(r.gitCommit.slice(0, 7)) + '</div>' : '') +
        '</div>';
      if (!dryRun) {
        toast('记忆压缩完成');
        await loadIdentity();
      }
    } catch (e) {
      box.innerHTML = '<span style="color:var(--danger)">压缩失败: ' + esc(e.message) + '</span>';
    }
  }

  // ── Cron & Quota Alerts ──────────────────────────────────────────────────

  async function loadCronAndQuota() {
    if (!state.botId) return;
    const [cRes, qRes] = await Promise.all([
      api('/api/v1/bots/' + encodeURIComponent(state.botId) + '/cron'),
      api('/api/v1/bots/' + encodeURIComponent(state.botId) + '/quota-alert'),
    ]);
    state.cronJobs = cRes.jobs || [];
    $('cron-list').innerHTML = state.cronJobs.length
      ? state.cronJobs.map((j) => {
          const stPill = j.lastStatus
            ? '<span class="pill ' + (j.lastStatus === 'ok' ? 'ok' : j.lastStatus === 'skipped' ? 'warn' : 'danger') + '">上次: ' + esc(j.lastStatus) + '</span>'
            : '';
          return '<div class="row" style="align-items:flex-start">' +
            '<div style="flex:1;min-width:240px">' +
              '<div>' + (j.enabled ? '🟢' : '⏸️') + ' <strong>' + esc(j.name) + '</strong> ' +
                '<span class="mono pill">' + esc(j.schedule) + ' (' + esc(j.timezone) + ')</span> ' +
                '<span class="pill info">' + esc(j.jobType) + (j.model ? ' · ' + esc(j.model) : '') + '</span> ' + stPill + '</div>' +
              '<div class="muted" style="margin-top:4px">' + esc(j.prompt).slice(0, 160) + '</div>' +
              '<div class="muted mono" style="font-size:11.5px;margin-top:3px">ID: ' + esc(j.id) + ' · 下次: ' + esc(fmtTime(j.nextRunAt)) + (j.preflightCmd ? ' · Preflight: ' + esc(j.preflightCmd.slice(0, 60)) : '') + '</div>' +
              '<div id="cron-runs-' + esc(j.id) + '" class="runs-drawer hidden"></div>' +
            '</div>' +
            '<div style="display:flex;flex-wrap:wrap;gap:6px">' +
              '<button class="sm" data-cron-runs="' + esc(j.id) + '">📜 记录</button>' +
              '<button class="sm" data-cron-edit="' + esc(j.id) + '">✏️ 编辑</button>' +
              '<button class="sm" data-cron-run="' + esc(j.id) + '">▶️ 运行</button>' +
              '<button class="sm" data-cron-toggle="' + esc(j.id) + '" data-next="' + (!j.enabled) + '">' + (j.enabled ? '⏸️ 暂停' : '▶️ 恢复') + '</button>' +
              '<button class="sm danger" data-cron-del="' + esc(j.id) + '">🗑️ 删除</button>' +
            '</div>' +
          '</div>';
        }).join('')
      : '暂无定时任务。';

    const qa = qRes.quotaAlert || {};
    $('qa-enabled').value = String(Boolean(qa.enabled));
    $('qa-low').value = qa.lowThresholdPct ?? 20;
    $('qa-critical').value = qa.criticalThresholdPct ?? 10;
    $('qa-prereset').value = qa.preResetHours ?? 24;
    $('qa-minpct').value = qa.preResetMinRemainingPct ?? 30;
    $('qa-interval').value = qa.checkIntervalMinutes ?? 30;
  }

  function openCronEditModal(job) {
    $('edit-cron-id').value = job.id;
    $('edit-cron-name').value = job.name || '';
    $('edit-cron-schedule').value = job.schedule || '';
    $('edit-cron-tz').value = job.timezone || 'auto';
    $('edit-cron-type').value = job.jobType || 'prompt';
    $('edit-cron-model').value = job.model || '';
    $('edit-cron-silent').value = job.silentToken || '';
    $('edit-cron-channel').value = job.channelId || '';
    $('edit-cron-chat').value = job.chatId || '';
    $('edit-cron-chat-type').value = job.chatType || 'p2p';
    $('edit-cron-enabled').value = String(Boolean(job.enabled));
    $('edit-cron-preflight').value = job.preflightCmd || '';
    $('edit-cron-prompt').value = job.prompt || '';
    $('cron-modal').classList.remove('hidden');
  }

  async function toggleCronRunsDrawer(jobId) {
    const box = $('cron-runs-' + jobId);
    if (!box) return;
    if (!box.classList.contains('hidden')) {
      box.classList.add('hidden');
      return;
    }
    box.classList.remove('hidden');
    box.innerHTML = '<div class="muted">加载最近运行记录...</div>';
    try {
      const res = await api('/api/v1/bots/' + encodeURIComponent(state.botId) + '/cron/' + encodeURIComponent(jobId) + '/runs');
      const runs = res.runs || [];
      box.innerHTML = runs.length
        ? runs.map((r) => {
            const dur = Math.max(0, Math.round((r.finishedAt - r.startedAt) / 1000));
            return '<div class="row" style="padding:6px 0">' +
              '<div style="flex:1"><span class="pill ' + (r.status === 'ok' ? 'ok' : r.status === 'skipped' ? 'warn' : 'danger') + '">' + esc(r.status) + '</span> ' +
              '<span class="muted mono">' + esc(fmtTime(r.startedAt)) + ' (' + dur + 's)</span>' +
              '<div class="muted" style="margin-top:3px">' + esc((r.error || r.summary || '').slice(0, 220)) + '</div></div></div>';
          }).join('')
        : '<div class="muted">暂无执行记录。</div>';
    } catch (e) {
      box.innerHTML = '<span style="color:var(--danger)">加载失败: ' + esc(e.message) + '</span>';
    }
  }

  // ── Evolution & Skills ───────────────────────────────────────────────────

  async function loadEvolution() {
    if (!state.botId) return;
    const [pRes, aRes, gRes] = await Promise.all([
      api('/api/v1/bots/' + encodeURIComponent(state.botId) + '/proposals'),
      api('/api/v1/bots/' + encodeURIComponent(state.botId) + '/skills/audit'),
      api('/api/v1/bots/' + encodeURIComponent(state.botId) + '/git-log'),
    ]);
    state.proposals = pRes.proposals || [];
    updatePendingBadge(state.proposals.filter((p) => p.status === 'pending').length);
    renderProposals();

    const rep = aRes.report;
    $('skills-audit-box').innerHTML = rep
      ? '<div class="muted" style="margin-bottom:8px">共 ' + rep.summary.total + ' 个技能 · 错误 ' + rep.summary.errors + ' · 警告 ' + rep.summary.warnings + '</div>' +
        (rep.skills || []).map((s) => {
          const issuesHtml = (s.issues || []).length
            ? '<div class="muted" style="font-size:12px;margin-top:4px">' + s.issues.map((i) => '· [' + esc(i.severity || 'warn') + '] ' + esc(i.message || String(i))).join('<br/>') + '</div>'
            : '';
          return '<div class="row" style="align-items:flex-start"><div style="flex:1"><strong>' + esc(s.name) + '</strong> <span class="muted">(' + esc(s.source) + ', 调用 ' + (s.usageCount || 0) + ' 次)</span>' + issuesHtml + '</div><span class="pill ' + (s.issues?.length ? 'warn' : 'ok') + '">' + (s.issues?.length ? s.issues.length + ' 项提示' : '健康') + '</span></div>';
        }).join('')
      : '无技能审计数据';

    const commits = gRes.commits || [];
    $('git-log-box').innerHTML = commits.length
      ? commits.map((c, idx) =>
          '<div class="row"><div><span class="mono">' + esc(c.shortSha) + '</span> ' + esc(c.message) + '<div class="muted" style="font-size:11px">' + esc(c.date) + '</div></div>' +
          (idx > 0 ? '<button class="sm" data-rollback="' + esc(c.sha) + '">回滚到此</button>' : '<span class="pill ok">HEAD</span>') + '</div>'
        ).join('')
      : '暂无 Git 提交历史。';
  }

  function renderProposals() {
    const f = state.proposalFilter;
    const list = state.proposals.filter((p) => f === 'all' || p.status === f);
    $('proposals-list').innerHTML = list.length
      ? list.slice(0, 25).map((p) => {
          const diffHtml = esc(p.diffText || '').split('\\n').map((l) => {
            if (l.startsWith('+++') || l.startsWith('---') || l.startsWith('@@')) return '<span class="diff-hdr">' + l + '</span>';
            if (l.startsWith('+')) return '<span class="diff-add">' + l + '</span>';
            if (l.startsWith('-')) return '<span class="diff-del">' + l + '</span>';
            return l;
          }).join('\\n');
          const actions = p.status === 'pending'
            ? '<button class="sm primary" data-prop-act="approve" data-prop-id="' + esc(p.id) + '">✅ 批准</button> <button class="sm danger" data-prop-act="reject" data-prop-id="' + esc(p.id) + '">❌ 拒绝</button>'
            : '<span class="pill ' + (p.status === 'applied' ? 'ok' : 'warn') + '">' + esc(p.status) + '</span>';
          return '<div class="row" style="display:block">' +
            '<div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:8px">' +
              '<div><strong>' + esc(p.targetName) + '</strong> <span class="mono muted">' + esc(p.id) + ' · ' + esc(p.targetType) + ' · ' + esc(fmtTime(p.createdAt)) + '</span></div>' +
              '<div>' + actions + '</div>' +
            '</div>' +
            '<div class="muted" style="margin-top:4px">' + esc(p.rationale) + '</div>' +
            '<pre class="diff">' + diffHtml + '</pre>' +
            (p.fullContent ? '<details><summary class="muted" style="cursor:pointer">展开完整目标内容</summary><pre class="code-box">' + esc(p.fullContent) + '</pre></details>' : '') +
          '</div>';
        }).join('')
      : '暂无符合条件的自进化提案。';
  }

  // ── Webhooks ─────────────────────────────────────────────────────────────

  async function loadWebhooks() {
    if (!state.botId) return;
    const [hRes, rRes] = await Promise.all([
      api('/api/v1/bots/' + encodeURIComponent(state.botId) + '/hooks'),
      api('/api/v1/bots/' + encodeURIComponent(state.botId) + '/hooks/runs'),
    ]);
    state.hooks = hRes.webhooks || [];
    const base = location.origin;
    $('hooks-list').innerHTML = state.hooks.length
      ? state.hooks.map((h) => {
          const endpointUrl = base + '/api/v1/hooks/' + state.botId + '/' + h.id;
          return '<div class="row"><div style="flex:1;min-width:240px">' +
            '<div>' + (h.enabled ? '🟢' : '⏸️') + ' <strong>' + esc(h.name) + '</strong> <span class="pill info">' + esc(h.authMode) + '</span> <span class="pill">' + esc(h.action) + '</span>' + (h.model ? ' <span class="pill">' + esc(h.model) + '</span>' : '') + '</div>' +
            '<div class="mono muted" style="margin-top:3px">POST ' + esc(endpointUrl) + '</div>' +
            '<div class="muted" style="font-size:12px">Secret: <code>' + esc(h.secret) + '</code>' + (h.targetChannelId ? ' · 目标: ' + esc(h.targetChannelId) + '/' + esc(h.targetChatId || '') : '') + '</div>' +
          '</div><div style="display:flex;gap:6px">' +
            '<button class="sm" data-hook-copy="' + esc(endpointUrl) + '">📋 复制 URL</button>' +
            '<button class="sm" data-hook-toggle="' + esc(h.id) + '" data-next="' + (!h.enabled) + '">' + (h.enabled ? '⏸️ 停用' : '▶️ 启用') + '</button>' +
            '<button class="sm danger" data-hook-del="' + esc(h.id) + '">🗑️ 删除</button>' +
          '</div></div>';
        }).join('')
      : '暂无 Webhook 触发器。';

    const runs = rRes.runs || [];
    $('hook-runs-list').innerHTML = runs.length
      ? runs.map((r) =>
          '<div class="row"><div style="flex:1">' +
            '<div><span class="pill ' + (r.status === 'ok' ? 'ok' : r.status === 'suppressed' ? 'warn' : 'danger') + '">' + esc(r.status) + '</span> <strong>' + esc(r.hookId) + '</strong> · ' + esc(r.event) + ' · ' + esc(r.source) + '</div>' +
            '<div class="muted">' + esc(r.subject) + ' — ' + esc((r.error || r.summary || '').slice(0, 180)) + '</div>' +
          '</div><span class="muted" style="font-size:11px">' + esc(fmtTime(r.createdAt)) + '</span></div>'
        ).join('')
      : '暂无触发记录。';
  }

  // ── Tab Switching & Boot ─────────────────────────────────────────────────

  function switchTab(tab) {
    state.tab = tab;
    $('page-title').textContent = PAGE_TITLES[tab] || tab;
    document.querySelectorAll('#nav-tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
    ['overview','identity','cron','evolution','webhooks','logs'].forEach((t) => {
      $('tab-' + t).classList.toggle('hidden', t !== tab);
    });
    $('sidebar').classList.remove('open');
    void loadCurrentTab();
  }

  async function loadCurrentTab() {
    if (!state.botId) return;
    if (state.tab === 'overview') { await Promise.all([loadBots(), loadOverviewKpis(), loadUsage(false)]); }
    if (state.tab === 'identity') { await loadIdentity(); }
    if (state.tab === 'cron') { await loadCronAndQuota(); }
    if (state.tab === 'evolution') { await loadEvolution(); }
    if (state.tab === 'webhooks') { await loadWebhooks(); }
    if (state.tab === 'logs') { await loadInitialLogs(); }
  }

  async function boot() {
    if (!state.token) {
      $('auth-overlay').classList.remove('hidden');
      return;
    }
    try {
      await loadBots();
      $('auth-overlay').classList.add('hidden');
      void connectSse();
      await Promise.all([loadOverviewKpis(), loadUsage(false), loadInitialLogs()]);
    } catch (e) {
      $('auth-error').textContent = '认证失败：' + e.message;
      $('auth-overlay').classList.remove('hidden');
    }
  }

  // ── Event Bindings ───────────────────────────────────────────────────────

  $('token-submit').onclick = async () => {
    const val = $('token-input').value.trim();
    if (!val) return;
    state.token = val;
    sessionStorage.setItem('agy_cp_token', val);
    $('auth-error').textContent = '';
    await boot();
  };
  $('token-input').onkeydown = (e) => { if (e.key === 'Enter') $('token-submit').click(); };

  $('logout-btn').onclick = () => {
    sessionStorage.removeItem('agy_cp_token');
    state.token = '';
    disconnectSse();
    $('auth-overlay').classList.remove('hidden');
  };

  $('theme-btn').onclick = () => {
    const isLight = document.documentElement.dataset.theme === 'light';
    document.documentElement.dataset.theme = isLight ? '' : 'light';
    localStorage.setItem('agy_cp_theme', isLight ? 'dark' : 'light');
  };

  $('mobile-menu-btn').onclick = () => $('sidebar').classList.toggle('open');

  $('bot-select').onchange = async (e) => {
    state.botId = e.target.value;
    renderOverviewBot();
    fillBotConfigForm();
    await loadCurrentTab();
  };

  $('nav-tabs').onclick = (e) => {
    const btn = e.target.closest('button[data-tab]');
    if (!btn) return;
    switchTab(btn.dataset.tab);
  };

  $('goto-logs-btn').onclick = () => switchTab('logs');
  $('refresh-current-btn').onclick = () => void loadCurrentTab();

  $('reload-channels-btn').onclick = async () => {
    try {
      const r = await api('/api/v1/reload', { method: 'POST', body: { botId: state.botId } });
      toast('已重载渠道: started=' + (r.started?.length || 0) + ', stopped=' + (r.stopped?.length || 0));
      await loadBots();
    } catch (e) { toast('重载失败: ' + e.message); }
  };

  $('refresh-overview-btn').onclick = () => Promise.all([loadBots(), loadOverviewKpis()]);
  $('refresh-usage-btn').onclick = () => loadUsage(true);

  $('save-bot-cfg-btn').onclick = async () => {
    try {
      await api('/api/v1/bots/' + encodeURIComponent(state.botId), {
        method: 'PATCH',
        body: {
          runtime: {
            defaultModel: $('cfg-model').value.trim() || undefined,
            defaultEffort: $('cfg-effort').value || undefined,
            defaultMode: $('cfg-mode').value,
            approvalPolicy: $('cfg-approval').value,
          },
          evolution: {
            reflectionModel: $('cfg-evo-model').value.trim() || 'auto',
            consolidationIntervalMinutes: Number($('cfg-compact-interval').value) || 0,
            memoryAutoUpdate: $('cfg-mem-auto').checked,
            reflectAfterComplexTurn: $('cfg-reflect-complex').checked,
          },
        },
      });
      toast('Bot 运行时与进化配置已保存');
      await loadBots();
    } catch (e) { toast('保存失败: ' + e.message); }
  };

  // Identity & Memory bindings
  $('identity-file-select').onchange = () => {
    $('identity-editor').value = state.identity[$('identity-file-select').value] || '';
    state.identityDirty = false;
    updateIdentityMeta();
  };
  $('identity-editor').oninput = () => {
    state.identityDirty = true;
    updateIdentityMeta();
  };
  $('save-identity-btn').onclick = async () => {
    const which = $('identity-file-select').value;
    const content = $('identity-editor').value;
    try {
      const res = await api('/api/v1/bots/' + encodeURIComponent(state.botId) + '/identity', {
        method: 'PUT',
        body: { [which]: content },
      });
      state.identity = res.identity;
      state.identityDirty = false;
      updateIdentityMeta();
      toast('已保存 ' + which.toUpperCase() + '.md' + (res.commitSha ? ' (Git ' + res.commitSha.slice(0,7) + ')' : ''));
    } catch (e) { toast('保存失败: ' + e.message); }
  };

  $('compact-dryrun-btn').onclick = () => void runMemoryCompact(true);
  $('compact-run-btn').onclick = () => {
    if (!confirm('确认执行长期记忆压缩？系统将自动创建备份与 Git 快照。')) return;
    void runMemoryCompact(false);
  };

  $('memory-scope-chips').onclick = (e) => {
    const chip = e.target.closest('.chip[data-scope]');
    if (!chip) return;
    state.memoryScopeFilter = chip.dataset.scope;
    document.querySelectorAll('#memory-scope-chips .chip').forEach((c) => c.classList.toggle('active', c === chip));
    renderMemoryNotes();
  };
  $('memory-search-input').oninput = renderMemoryNotes;
  $('memory-sort-select').onchange = renderMemoryNotes;

  $('add-note-btn').onclick = () => openNoteModal(null);
  $('note-salience').oninput = (e) => { $('note-salience-val').textContent = Number(e.target.value).toFixed(2); };
  $('note-modal-close').onclick = () => $('note-modal').classList.add('hidden');
  $('note-modal-cancel').onclick = () => $('note-modal').classList.add('hidden');
  $('note-modal-save').onclick = async () => {
    try {
      await api('/api/v1/bots/' + encodeURIComponent(state.botId) + '/memory/notes', {
        method: 'POST',
        body: {
          scope: $('note-scope').value,
          category: $('note-category').value.trim() || 'general',
          key: $('note-key').value.trim(),
          salience: Number($('note-salience').value),
          content: $('note-content').value.trim(),
        },
      });
      $('note-modal').classList.add('hidden');
      toast('记忆已保存并同步 Markdown');
      await loadIdentity();
    } catch (e) { toast('保存失败: ' + e.message); }
  };
  $('memory-notes-list').onclick = async (e) => {
    const editBtn = e.target.closest('[data-note-edit]');
    const delBtn = e.target.closest('[data-note-del-key]');
    if (editBtn) {
      const note = state.memoryNotes.find((n) => n.id === editBtn.dataset.noteEdit);
      if (note) openNoteModal(note);
      return;
    }
    if (delBtn) {
      const scope = delBtn.dataset.noteDelScope;
      const key = delBtn.dataset.noteDelKey;
      if (!confirm('确认删除 [' + scope + '] 记忆 "' + key + '"？')) return;
      try {
        await api('/api/v1/bots/' + encodeURIComponent(state.botId) + '/memory/notes/' + encodeURIComponent(scope) + '/' + encodeURIComponent(key), { method: 'DELETE' });
        toast('已删除记忆 ' + key);
        await loadIdentity();
      } catch (err) { toast('删除失败: ' + err.message); }
    }
  };

  // Cron bindings
  $('refresh-cron-btn').onclick = loadCronAndQuota;
  $('create-cron-btn').onclick = async () => {
    try {
      await api('/api/v1/bots/' + encodeURIComponent(state.botId) + '/cron', {
        method: 'POST',
        body: {
          name: $('cron-name').value.trim() || undefined,
          schedule: $('cron-schedule').value.trim(),
          timezone: $('cron-tz').value.trim() || 'auto',
          jobType: $('cron-type').value,
          model: $('cron-model').value.trim() || null,
          silentToken: $('cron-silent').value.trim() || null,
          channelId: $('cron-channel').value.trim(),
          chatId: $('cron-chat').value.trim(),
          chatType: $('cron-chat-type').value,
          preflightCmd: $('cron-preflight').value.trim() || null,
          prompt: $('cron-prompt').value.trim(),
        },
      });
      toast('定时任务已创建');
      await loadCronAndQuota();
    } catch (e) { toast('创建失败: ' + e.message); }
  };
  $('cron-list').onclick = async (e) => {
    const runsBtn = e.target.closest('[data-cron-runs]');
    const editBtn = e.target.closest('[data-cron-edit]');
    const runBtn = e.target.closest('[data-cron-run]');
    const togBtn = e.target.closest('[data-cron-toggle]');
    const delBtn = e.target.closest('[data-cron-del]');
    try {
      if (runsBtn) {
        await toggleCronRunsDrawer(runsBtn.dataset.cronRuns);
      } else if (editBtn) {
        const job = state.cronJobs.find((j) => j.id === editBtn.dataset.cronEdit);
        if (job) openCronEditModal(job);
      } else if (runBtn) {
        const r = await api('/api/v1/bots/' + encodeURIComponent(state.botId) + '/cron/' + encodeURIComponent(runBtn.dataset.cronRun) + '/run', { method: 'POST' });
        toast('执行完成: ' + r.status);
        await loadCronAndQuota();
      } else if (togBtn) {
        await api('/api/v1/bots/' + encodeURIComponent(state.botId) + '/cron/' + encodeURIComponent(togBtn.dataset.cronToggle), {
          method: 'PATCH',
          body: { enabled: togBtn.dataset.next === 'true' },
        });
        toast('状态已更新');
        await loadCronAndQuota();
      } else if (delBtn) {
        if (!confirm('确认删除该定时任务？')) return;
        await api('/api/v1/bots/' + encodeURIComponent(state.botId) + '/cron/' + encodeURIComponent(delBtn.dataset.cronDel), { method: 'DELETE' });
        toast('任务已删除');
        await loadCronAndQuota();
      }
    } catch (err) { toast('操作失败: ' + err.message); }
  };
  $('cron-modal-close').onclick = () => $('cron-modal').classList.add('hidden');
  $('cron-modal-cancel').onclick = () => $('cron-modal').classList.add('hidden');
  $('cron-modal-save').onclick = async () => {
    const jobId = $('edit-cron-id').value;
    try {
      await api('/api/v1/bots/' + encodeURIComponent(state.botId) + '/cron/' + encodeURIComponent(jobId), {
        method: 'PATCH',
        body: {
          name: $('edit-cron-name').value.trim(),
          schedule: $('edit-cron-schedule').value.trim(),
          timezone: $('edit-cron-tz').value.trim() || 'auto',
          jobType: $('edit-cron-type').value,
          model: $('edit-cron-model').value.trim() || null,
          silentToken: $('edit-cron-silent').value.trim() || null,
          channelId: $('edit-cron-channel').value.trim(),
          chatId: $('edit-cron-chat').value.trim(),
          chatType: $('edit-cron-chat-type').value,
          enabled: $('edit-cron-enabled').value === 'true',
          preflightCmd: $('edit-cron-preflight').value.trim() || null,
          prompt: $('edit-cron-prompt').value.trim(),
        },
      });
      $('cron-modal').classList.add('hidden');
      toast('定时任务已更新');
      await loadCronAndQuota();
    } catch (e) { toast('更新失败: ' + e.message); }
  };

  $('save-quota-btn').onclick = async () => {
    try {
      await api('/api/v1/bots/' + encodeURIComponent(state.botId) + '/quota-alert', {
        method: 'PATCH',
        body: {
          enabled: $('qa-enabled').value === 'true',
          lowThresholdPct: Number($('qa-low').value),
          criticalThresholdPct: Number($('qa-critical').value),
          preResetHours: Number($('qa-prereset').value),
          preResetMinRemainingPct: Number($('qa-minpct').value),
          checkIntervalMinutes: Number($('qa-interval').value),
        },
      });
      toast('额度预警规则已保存');
    } catch (e) { toast('保存失败: ' + e.message); }
  };
  $('check-quota-now-btn').onclick = async () => {
    try {
      const r = await api('/api/v1/bots/' + encodeURIComponent(state.botId) + '/quota-alert/check', {
        method: 'POST',
        body: { force: true },
      });
      toast('检测完成: 发现 ' + (r.findings?.length || 0) + ' 项告警，已通知=' + Boolean(r.notified));
    } catch (e) { toast('检测失败: ' + e.message); }
  };

  // Evolution bindings
  $('refresh-evo-btn').onclick = loadEvolution;
  $('proposal-status-chips').onclick = (e) => {
    const chip = e.target.closest('.chip[data-status]');
    if (!chip) return;
    state.proposalFilter = chip.dataset.status;
    document.querySelectorAll('#proposal-status-chips .chip').forEach((c) => c.classList.toggle('active', c === chip));
    renderProposals();
  };
  $('proposals-list').onclick = async (e) => {
    const btn = e.target.closest('[data-prop-act]');
    if (!btn) return;
    try {
      await api('/api/v1/bots/' + encodeURIComponent(state.botId) + '/proposals/' + encodeURIComponent(btn.dataset.propId) + '/' + btn.dataset.propAct, { method: 'POST' });
      toast('提案已处理');
      await loadEvolution();
    } catch (err) { toast('处理失败: ' + err.message); }
  };
  $('git-log-box').onclick = async (e) => {
    const btn = e.target.closest('[data-rollback]');
    if (!btn) return;
    if (!confirm('确认回滚当前 Bot 状态到 ' + btn.dataset.rollback.slice(0, 7) + '？')) return;
    try {
      await api('/api/v1/bots/' + encodeURIComponent(state.botId) + '/rollback', {
        method: 'POST',
        body: { ref: btn.dataset.rollback },
      });
      toast('已回滚并创建快照');
      await loadEvolution();
    } catch (err) { toast('回滚失败: ' + err.message); }
  };

  // Webhooks bindings
  $('refresh-hooks-btn').onclick = loadWebhooks;
  $('create-hook-btn').onclick = async () => {
    try {
      const res = await api('/api/v1/bots/' + encodeURIComponent(state.botId) + '/hooks', {
        method: 'POST',
        body: {
          id: $('hook-id').value.trim(),
          name: $('hook-name').value.trim() || $('hook-id').value.trim(),
          authMode: $('hook-auth').value,
          action: $('hook-action').value,
          model: $('hook-model').value.trim() || undefined,
          secret: $('hook-secret').value.trim() || undefined,
          targetChannelId: $('hook-channel').value.trim() || undefined,
          targetChatId: $('hook-chat').value.trim() || undefined,
          targetChatType: $('hook-chat-type').value,
          promptTemplate: $('hook-template').value,
        },
      });
      toast('Webhook 已创建');
      if (res.generatedSecret) {
        const box = $('hook-created-secret');
        box.classList.remove('hidden');
        box.innerHTML = '<strong>⚠️ 请妥善保存一次性生成的 Secret（已写入 0600 .env）：</strong><div class="mono" style="margin-top:4px;word-break:break-all">' + esc(res.generatedSecret) + '</div>';
      }
      await loadWebhooks();
    } catch (e) { toast('创建失败: ' + e.message); }
  };
  $('hooks-list').onclick = async (e) => {
    const copyBtn = e.target.closest('[data-hook-copy]');
    const togBtn = e.target.closest('[data-hook-toggle]');
    const delBtn = e.target.closest('[data-hook-del]');
    try {
      if (copyBtn) {
        await navigator.clipboard.writeText(copyBtn.dataset.hookCopy);
        toast('Webhook URL 已复制');
      } else if (togBtn) {
        await api('/api/v1/bots/' + encodeURIComponent(state.botId) + '/hooks/' + encodeURIComponent(togBtn.dataset.hookToggle), {
          method: 'PATCH',
          body: { enabled: togBtn.dataset.next === 'true' },
        });
        toast('Webhook 状态已更新');
        await loadWebhooks();
      } else if (delBtn) {
        if (!confirm('确认删除该 Webhook？')) return;
        await api('/api/v1/bots/' + encodeURIComponent(state.botId) + '/hooks/' + encodeURIComponent(delBtn.dataset.hookDel), { method: 'DELETE' });
        toast('Webhook 已删除');
        await loadWebhooks();
      }
    } catch (err) { toast('操作失败: ' + err.message); }
  };

  // Logs bindings
  $('log-level-chips').onclick = (e) => {
    const chip = e.target.closest('.chip[data-level]');
    if (!chip) return;
    state.logLevelFilter = chip.dataset.level;
    document.querySelectorAll('#log-level-chips .chip').forEach((c) => c.classList.toggle('active', c === chip));
    renderLogs();
  };
  $('log-filter-input').oninput = renderLogs;
  $('log-pause-btn').onclick = () => {
    state.logPaused = !state.logPaused;
    $('log-pause-btn').textContent = state.logPaused ? '▶️ 继续滚动' : '⏸️ 暂停滚动';
  };
  $('log-clear-btn').onclick = () => {
    state.logs = [];
    renderLogs();
  };
  $('log-copy-btn').onclick = async () => {
    const text = state.logs.map((l) => new Date(l.ts).toISOString() + ' [' + l.level + '] ' + l.source + ': ' + l.message).join('\\n');
    try {
      await navigator.clipboard.writeText(text);
      toast('已复制 ' + state.logs.length + ' 条日志');
    } catch { toast('复制失败'); }
  };

  // Global keyboard shortcuts
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      $('note-modal').classList.add('hidden');
      $('cron-modal').classList.add('hidden');
      $('sidebar').classList.remove('open');
    }
  });

  boot();
})();
</script>
</body>
</html>`;
}
