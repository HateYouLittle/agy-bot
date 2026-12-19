export function renderDashboardHtml(): string {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>agy-bot Console</title>
<style>
  :root {
    --bg: #0b1020;
    --bg-soft: #11182d;
    --card: #151e36;
    --border: rgba(148, 163, 184, 0.18);
    --text: #e2e8f0;
    --muted: #94a3b8;
    --accent: #38bdf8;
    --accent-soft: rgba(56, 189, 248, 0.14);
    --ok: #22c55e;
    --warn: #f59e0b;
    --danger: #ef4444;
    --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  }
  [data-theme="light"] {
    --bg: #f1f5f9;
    --bg-soft: #ffffff;
    --card: #ffffff;
    --border: rgba(15, 23, 42, 0.12);
    --text: #0f172a;
    --muted: #64748b;
    --accent: #0284c7;
    --accent-soft: rgba(2, 132, 199, 0.12);
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif;
    background: var(--bg);
    color: var(--text);
    line-height: 1.5;
  }
  header {
    position: sticky;
    top: 0;
    z-index: 20;
    background: var(--bg-soft);
    border-bottom: 1px solid var(--border);
    padding: 12px 20px;
    display: flex;
    flex-wrap: wrap;
    gap: 12px;
    align-items: center;
    justify-content: space-between;
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 10px;
    font-weight: 700;
    font-size: 16px;
  }
  .brand-dot {
    width: 10px;
    height: 10px;
    border-radius: 50%;
    background: var(--accent);
    box-shadow: 0 0 12px var(--accent);
  }
  .toolbar {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    align-items: center;
  }
  select, input, textarea, button {
    font: inherit;
    color: var(--text);
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 6px 10px;
  }
  textarea {
    width: 100%;
    font-family: var(--mono);
    font-size: 13px;
    resize: vertical;
  }
  button {
    cursor: pointer;
    background: var(--bg-soft);
    transition: opacity .15s, border-color .15s;
  }
  button:hover { border-color: var(--accent); }
  button.primary {
    background: var(--accent);
    color: #031525;
    border-color: transparent;
    font-weight: 600;
  }
  button.danger {
    border-color: rgba(239, 68, 68, 0.5);
    color: var(--danger);
  }
  button.sm { padding: 4px 8px; font-size: 12px; }
  .pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 3px 10px;
    border-radius: 999px;
    font-size: 12px;
    border: 1px solid var(--border);
    background: var(--bg);
  }
  .pill.ok { color: var(--ok); border-color: rgba(34,197,94,.4); }
  .pill.warn { color: var(--warn); border-color: rgba(245,158,11,.4); }
  .pill.danger { color: var(--danger); border-color: rgba(239,68,68,.4); }
  nav.tabs {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    padding: 12px 20px 0;
    border-bottom: 1px solid var(--border);
    background: var(--bg-soft);
  }
  nav.tabs button {
    border: none;
    border-bottom: 2px solid transparent;
    border-radius: 0;
    background: transparent;
    padding: 8px 14px;
    color: var(--muted);
    font-weight: 600;
  }
  nav.tabs button.active {
    color: var(--accent);
    border-bottom-color: var(--accent);
  }
  main {
    max-width: 1180px;
    margin: 0 auto;
    padding: 18px 20px 48px;
  }
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(300px, 1fr));
    gap: 14px;
  }
  .card {
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 16px;
    margin-bottom: 14px;
  }
  .card h3 {
    margin: 0 0 12px;
    font-size: 15px;
    display: flex;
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
    background: rgba(148, 163, 184, 0.2);
    overflow: hidden;
    margin: 6px 0;
  }
  .bar-fill {
    height: 100%;
    border-radius: 999px;
    background: var(--ok);
  }
  .bar-fill.warn { background: var(--warn); }
  .bar-fill.danger { background: var(--danger); }
  .row {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    align-items: center;
    justify-content: space-between;
    padding: 8px 0;
    border-bottom: 1px solid var(--border);
  }
  .row:last-child { border-bottom: none; }
  pre.diff {
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 10px;
    overflow-x: auto;
    font-family: var(--mono);
    font-size: 12px;
    max-height: 260px;
    margin: 8px 0;
  }
  .diff-add { color: var(--ok); }
  .diff-del { color: var(--danger); }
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
  .hidden { display: none !important; }
  #auth-overlay {
    position: fixed;
    inset: 0;
    background: rgba(3, 7, 18, 0.82);
    backdrop-filter: blur(6px);
    display: flex;
    align-items: center;
    justify-content: center;
    z-index: 100;
    padding: 20px;
  }
  .auth-box {
    width: 100%;
    max-width: 420px;
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 14px;
    padding: 22px;
  }
  #toast {
    position: fixed;
    right: 20px;
    bottom: 20px;
    z-index: 90;
    background: var(--card);
    border: 1px solid var(--accent);
    padding: 10px 14px;
    border-radius: 10px;
    font-size: 13px;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.35);
    max-width: 380px;
  }
  .event-log {
    max-height: 220px;
    overflow-y: auto;
    font-family: var(--mono);
    font-size: 12px;
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 8px 10px;
  }
</style>
</head>
<body>
<div id="auth-overlay">
  <div class="auth-box">
    <h2 style="margin-top:0">🔐 agy-bot Control Plane</h2>
    <p class="muted">请输入 Control Plane Bearer Token（位于 <code>~/.agy-bot/config.json</code> 的 <code>controlPlane.token</code>）。Token 仅保存在当前浏览器的 <code>sessionStorage</code>。</p>
    <div class="field" style="margin:12px 0">
      <label for="token-input">Bearer Token</label>
      <input id="token-input" type="password" placeholder="输入 controlPlane.token" autocomplete="off" />
    </div>
    <button class="primary" style="width:100%" id="token-submit">连接控制台</button>
    <p id="auth-error" class="muted" style="color:var(--danger);margin-top:8px"></p>
  </div>
</div>

<header>
  <div class="brand">
    <span class="brand-dot"></span>
    <span>agy-bot Console</span>
    <span id="sse-pill" class="pill warn">SSE 未连接</span>
  </div>
  <div class="toolbar">
    <select id="bot-select" aria-label="选择 Bot"></select>
    <button id="reload-channels-btn" title="热重载渠道">🔄 重载渠道</button>
    <button id="theme-btn" title="切换主题">🌓 主题</button>
    <button id="logout-btn" class="danger">退出</button>
  </div>
</header>

<nav class="tabs" id="nav-tabs">
  <button class="active" data-tab="overview">总览 &amp; 额度</button>
  <button data-tab="identity">人设 &amp; 记忆</button>
  <button data-tab="cron">定时 &amp; 预警</button>
  <button data-tab="evolution">进化 &amp; 技能</button>
  <button data-tab="webhooks">Webhooks</button>
</nav>

<main>
  <section id="tab-overview">
    <div class="grid">
      <div class="card">
        <h3>Bot 状态与渠道 <button class="sm" id="refresh-overview-btn">刷新</button></h3>
        <div id="overview-bot-info" class="muted">加载中...</div>
      </div>
      <div class="card">
        <h3>订阅额度 <button class="sm primary" id="refresh-usage-btn">刷新额度</button></h3>
        <div id="overview-usage" class="muted">加载中...</div>
      </div>
    </div>
    <div class="card">
      <h3>实时事件流 (SSE) <button class="sm" id="clear-events-btn">清空</button></h3>
      <div id="event-log" class="event-log">等待事件...</div>
    </div>
  </section>

  <section id="tab-identity" class="hidden">
    <div class="card">
      <h3>
        <span>身份与记忆文档（保存自动 Git 快照）</span>
        <span>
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
    <div class="card">
      <h3>
        <span>SQLite 结构化记忆</span>
        <span><input id="memory-search-input" placeholder="关键词过滤..." /></span>
      </h3>
      <div id="memory-notes-list" class="muted">加载中...</div>
    </div>
  </section>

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
        <div class="field"><label>类型</label>
          <select id="cron-type">
            <option value="prompt">prompt (AI执行)</option>
            <option value="text">text (纯文本零消耗)</option>
            <option value="usage_report">usage_report (额度报告)</option>
          </select>
        </div>
        <div class="field"><label>推送渠道 ID</label><input id="cron-channel" placeholder="如 feishu-agy-main-1" /></div>
        <div class="field"><label>推送会话 Chat ID</label><input id="cron-chat" placeholder="如 oc_xxx" /></div>
        <div class="field"><label>前置 Shell 检查 (可选)</label><input id="cron-preflight" placeholder="例如 test -s /tmp/alert.log" /></div>
      </div>
      <div class="field" style="margin-bottom:10px">
        <label>Prompt / 文本内容</label>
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

  <section id="tab-evolution" class="hidden">
    <div class="card">
      <h3>自进化提案 <button class="sm" id="refresh-evo-btn">刷新</button></h3>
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
            <option value="either">Bearer / Secret 或 GitHub HMAC</option>
            <option value="bearer">Bearer / X-Webhook-Secret</option>
            <option value="github-hmac">GitHub X-Hub-Signature-256</option>
          </select>
        </div>
        <div class="field"><label>执行动作</label>
          <select id="hook-action">
            <option value="prompt">AI 总结分析 (支持 [NO_ALERT])</option>
            <option value="text">直接原样转发 (零 Token)</option>
          </select>
        </div>
        <div class="field"><label>覆盖模型 (可选)</label><input id="hook-model" placeholder="留空用默认模型" /></div>
        <div class="field"><label>自定义 Secret (留空自动生成)</label><input id="hook-secret" placeholder="留空自动生成并写入 0600 .env" /></div>
      </div>
      <div class="field" style="margin-bottom:10px">
        <label>Prompt / 转发模板（可用 {{event}} {{source}} {{subject}} {{payload}}）</label>
        <textarea id="hook-template" rows="3">收到外部事件（{{event}} / {{source}}）：\n标题：{{subject}}\n\n{{payload}}\n\n请简洁提炼关键告警与建议；若是无关噪音仅回复 [NO_ALERT]。</textarea>
      </div>
      <button class="primary" id="create-hook-btn">➕ 创建 Webhook</button>
      <div id="hook-created-secret" class="hidden" style="margin-top:10px;padding:10px;border:1px solid var(--warn);border-radius:8px"></div>
    </div>
    <div class="card">
      <h3>最近触发记录</h3>
      <div id="hook-runs-list" class="muted">加载中...</div>
    </div>
  </section>
</main>

<div id="toast" class="hidden"></div>

<script>
(function () {
  const state = {
    token: sessionStorage.getItem('agy_cp_token') || '',
    bots: [],
    statusBots: [],
    botId: '',
    identity: { soul: '', user: '', memory: '' },
    memoryNotes: [],
    sse: null,
  };

  // Support #token=... fragment once and immediately strip it from URL
  if (location.hash && location.hash.startsWith('#token=')) {
    const t = decodeURIComponent(location.hash.slice(7)).trim();
    if (t) {
      state.token = t;
      sessionStorage.setItem('agy_cp_token', t);
    }
    history.replaceState(null, '', location.pathname + location.search);
  }

  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');

  let toastTimer = null;
  function toast(msg) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 3500);
  }

  async function api(path, opts = {}) {
    const headers = Object.assign({ authorization: 'Bearer ' + state.token }, opts.headers || {});
    if (opts.body && typeof opts.body !== 'string') {
      headers['content-type'] = 'application/json';
      opts.body = JSON.stringify(opts.body);
    }
    const resp = await fetch(path, { ...opts, headers });
    const text = await resp.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
    if (!resp.ok) {
      if (resp.status === 401) {
        $('auth-overlay').classList.remove('hidden');
      }
      throw new Error(data.error || ('HTTP ' + resp.status));
    }
    return data;
  }

  function connectSse() {
    if (state.sse) { state.sse.close(); state.sse = null; }
    if (!state.token) return;
    const es = new EventSource('/api/v1/events?token=' + encodeURIComponent(state.token));
    state.sse = es;
    const pill = $('sse-pill');
    const log = $('event-log');
    const push = (type, data) => {
      const line = document.createElement('div');
      line.textContent = '[' + new Date().toLocaleTimeString() + '] ' + type + ' ' + (typeof data === 'string' ? data : JSON.stringify(data));
      if (log.textContent === '等待事件...') log.textContent = '';
      log.prepend(line);
      while (log.children.length > 60) log.removeChild(log.lastChild);
    };
    es.addEventListener('ready', () => {
      pill.textContent = 'SSE 已连接';
      pill.className = 'pill ok';
      push('ready', { ok: true });
    });
    ['channel_started','channel_stopped','proposal_created','cron_run','webhook_triggered','quota_alert','artifact_registered'].forEach((evt) => {
      es.addEventListener(evt, (e) => push(evt, e.data));
    });
    es.onerror = () => {
      pill.textContent = 'SSE 重连中';
      pill.className = 'pill warn';
    };
  }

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
  }

  function renderOverviewBot() {
    const bot = state.bots.find((b) => b.id === state.botId);
    const st = state.statusBots.find((b) => b.id === state.botId);
    if (!bot) {
      $('overview-bot-info').textContent = '暂无已配置的 Bot。';
      return;
    }
    const chHtml = (st?.channels || []).map((c) =>
      '<span class="pill ' + (c.connected ? 'ok' : 'danger') + '">' + esc(c.type) + ' · ' + esc(c.id) + ' (' + esc(c.state) + ')</span>'
    ).join(' ') || '<span class="muted">无活跃渠道</span>';
    $('overview-bot-info').innerHTML =
      '<div class="row"><span>名称 / ID</span><span class="mono">' + esc(bot.name) + ' / ' + esc(bot.id) + '</span></div>' +
      '<div class="row"><span>默认模型 / 思考 / 模式</span><span class="mono">' + esc(bot.runtime.defaultModel || 'auto') + ' / ' + esc(bot.runtime.defaultEffort || 'auto') + ' / ' + esc(bot.runtime.defaultMode) + '</span></div>' +
      '<div class="row"><span>审批策略 / 进化反思模型</span><span class="mono">' + esc(bot.runtime.approvalPolicy) + ' / ' + esc(bot.evolution.reflectionModel) + '</span></div>' +
      '<div class="row"><span>在线渠道</span><div>' + chHtml + '</div></div>';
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
        return '<div style="margin-bottom:10px"><strong>' + esc(g.group_name) + '</strong>' + buckets + '</div>';
      }).join('');
    } catch (e) {
      box.innerHTML = '<span style="color:var(--danger)">拉取失败: ' + esc(e.message) + '</span>';
    }
  }

  async function loadIdentity() {
    if (!state.botId) return;
    const res = await api('/api/v1/bots/' + encodeURIComponent(state.botId) + '/memory');
    state.identity = res.identity || { soul: '', user: '', memory: '' };
    state.memoryNotes = res.notes || [];
    const which = $('identity-file-select').value;
    $('identity-editor').value = state.identity[which] || '';
    renderMemoryNotes();
  }

  function renderMemoryNotes() {
    const q = ($('memory-search-input').value || '').trim().toLowerCase();
    const list = state.memoryNotes.filter((n) =>
      !q || (n.key + ' ' + n.category + ' ' + n.content).toLowerCase().includes(q)
    );
    $('memory-notes-list').innerHTML = list.length
      ? list.map((n) =>
          '<div class="row"><div style="flex:1"><div><strong>' + esc(n.key) + '</strong> <span class="pill">' + esc(n.scope + '/' + n.category) + '</span> <span class="muted">salience ' + n.salience + '</span></div><div class="muted" style="margin-top:4px">' + esc(n.content) + '</div></div></div>'
        ).join('')
      : '无匹配记忆条目。';
  }

  async function loadCronAndQuota() {
    if (!state.botId) return;
    const [cRes, qRes] = await Promise.all([
      api('/api/v1/bots/' + encodeURIComponent(state.botId) + '/cron'),
      api('/api/v1/bots/' + encodeURIComponent(state.botId) + '/quota-alert'),
    ]);
    const jobs = cRes.jobs || [];
    $('cron-list').innerHTML = jobs.length
      ? jobs.map((j) =>
          '<div class="row"><div style="flex:1">' +
            '<div>' + (j.enabled ? '🟢' : '⏸️') + ' <strong>' + esc(j.name) + '</strong> <span class="mono">' + esc(j.schedule) + '</span> <span class="pill">' + esc(j.jobType) + '</span></div>' +
            '<div class="muted">' + esc(j.prompt).slice(0, 140) + (j.lastStatus ? ' · 上次: ' + esc(j.lastStatus) : '') + '</div>' +
          '</div><div>' +
            '<button class="sm" data-cron-run="' + esc(j.id) + '">▶️ 运行</button> ' +
            '<button class="sm" data-cron-toggle="' + esc(j.id) + '" data-next="' + (!j.enabled) + '">' + (j.enabled ? '⏸️ 暂停' : '▶️ 恢复') + '</button> ' +
            '<button class="sm danger" data-cron-del="' + esc(j.id) + '">🗑️ 删除</button>' +
          '</div></div>'
        ).join('')
      : '暂无定时任务。';

    const qa = qRes.quotaAlert || {};
    $('qa-enabled').value = String(Boolean(qa.enabled));
    $('qa-low').value = qa.lowThresholdPct ?? 20;
    $('qa-critical').value = qa.criticalThresholdPct ?? 10;
    $('qa-prereset').value = qa.preResetHours ?? 24;
    $('qa-minpct').value = qa.preResetMinRemainingPct ?? 30;
    $('qa-interval').value = qa.checkIntervalMinutes ?? 30;
  }

  async function loadEvolution() {
    if (!state.botId) return;
    const [pRes, aRes, gRes] = await Promise.all([
      api('/api/v1/bots/' + encodeURIComponent(state.botId) + '/proposals'),
      api('/api/v1/bots/' + encodeURIComponent(state.botId) + '/skills/audit'),
      api('/api/v1/bots/' + encodeURIComponent(state.botId) + '/git-log'),
    ]);
    const props = pRes.proposals || [];
    $('proposals-list').innerHTML = props.length
      ? props.slice(0, 15).map((p) => {
          const diffHtml = esc(p.diffText || '').split('\\n').map((l) =>
            l.startsWith('+') ? '<span class="diff-add">' + l + '</span>' : l.startsWith('-') ? '<span class="diff-del">' + l + '</span>' : l
          ).join('\\n');
          const actions = p.status === 'pending'
            ? '<button class="sm primary" data-prop-act="approve" data-prop-id="' + esc(p.id) + '">✅ 批准</button> <button class="sm danger" data-prop-act="reject" data-prop-id="' + esc(p.id) + '">❌ 拒绝</button>'
            : '<span class="pill">' + esc(p.status) + '</span>';
          return '<div class="row" style="display:block">' +
            '<div style="display:flex;justify-content:space-between;align-items:center"><div><strong>' + esc(p.targetName) + '</strong> <span class="mono muted">' + esc(p.id) + ' · ' + esc(p.targetType) + '</span></div><div>' + actions + '</div></div>' +
            '<div class="muted" style="margin-top:4px">' + esc(p.rationale) + '</div>' +
            '<pre class="diff">' + diffHtml + '</pre>' +
          '</div>';
        }).join('')
      : '暂无自进化提案。';

    const rep = aRes.report;
    $('skills-audit-box').innerHTML = rep
      ? '<div class="muted" style="margin-bottom:8px">共 ' + rep.summary.total + ' 个技能 · 错误 ' + rep.summary.errors + ' · 警告 ' + rep.summary.warnings + '</div>' +
        (rep.skills || []).map((s) =>
          '<div class="row"><div><strong>' + esc(s.name) + '</strong> <span class="muted">(' + esc(s.source) + ', 调用 ' + (s.usageCount || 0) + ' 次)</span></div><span class="pill ' + (s.issues?.length ? 'warn' : 'ok') + '">' + (s.issues?.length ? s.issues.length + ' 项提示' : '健康') + '</span></div>'
        ).join('')
      : '无技能审计数据';

    const commits = gRes.commits || [];
    $('git-log-box').innerHTML = commits.length
      ? commits.map((c, idx) =>
          '<div class="row"><div><span class="mono">' + esc(c.shortSha) + '</span> ' + esc(c.message) + '<div class="muted" style="font-size:11px">' + esc(c.date) + '</div></div>' +
          (idx > 0 ? '<button class="sm" data-rollback="' + esc(c.sha) + '">回滚到此</button>' : '<span class="pill ok">HEAD</span>') + '</div>'
        ).join('')
      : '暂无 Git 提交历史。';
  }

  async function loadWebhooks() {
    if (!state.botId) return;
    const [hRes, rRes] = await Promise.all([
      api('/api/v1/bots/' + encodeURIComponent(state.botId) + '/hooks'),
      api('/api/v1/bots/' + encodeURIComponent(state.botId) + '/hooks/runs'),
    ]);
    const hooks = hRes.webhooks || [];
    const base = location.origin;
    $('hooks-list').innerHTML = hooks.length
      ? hooks.map((h) =>
          '<div class="row"><div style="flex:1">' +
            '<div>' + (h.enabled ? '🟢' : '⏸️') + ' <strong>' + esc(h.name) + '</strong> <span class="pill">' + esc(h.authMode) + '</span> <span class="pill">' + esc(h.action) + '</span></div>' +
            '<div class="mono muted">POST ' + esc(base + '/api/v1/hooks/' + state.botId + '/' + h.id) + '</div>' +
            '<div class="muted" style="font-size:12px">Secret: <code>' + esc(h.secret) + '</code></div>' +
          '</div><div><button class="sm danger" data-hook-del="' + esc(h.id) + '">🗑️ 删除</button></div></div>'
        ).join('')
      : '暂无 Webhook 触发器。';

    const runs = rRes.runs || [];
    $('hook-runs-list').innerHTML = runs.length
      ? runs.map((r) =>
          '<div class="row"><div style="flex:1">' +
            '<div><span class="pill ' + (r.status === 'ok' ? 'ok' : r.status === 'suppressed' ? 'warn' : 'danger') + '">' + esc(r.status) + '</span> <strong>' + esc(r.hookId) + '</strong> · ' + esc(r.event) + ' · ' + esc(r.source) + '</div>' +
            '<div class="muted">' + esc(r.subject) + ' — ' + esc((r.error || r.summary || '').slice(0, 160)) + '</div>' +
          '</div><span class="muted" style="font-size:11px">' + new Date(r.createdAt).toLocaleString() + '</span></div>'
        ).join('')
      : '暂无触发记录。';
  }

  async function loadCurrentTab() {
    const active = document.querySelector('#nav-tabs button.active')?.dataset.tab || 'overview';
    if (active === 'overview') { await loadBots(); await loadUsage(false); }
    if (active === 'identity') { await loadIdentity(); }
    if (active === 'cron') { await loadCronAndQuota(); }
    if (active === 'evolution') { await loadEvolution(); }
    if (active === 'webhooks') { await loadWebhooks(); }
  }

  async function boot() {
    if (!state.token) {
      $('auth-overlay').classList.remove('hidden');
      return;
    }
    try {
      await loadBots();
      $('auth-overlay').classList.add('hidden');
      connectSse();
      await loadUsage(false);
    } catch (e) {
      $('auth-error').textContent = '认证失败：' + e.message;
      $('auth-overlay').classList.remove('hidden');
    }
  }

  // Event bindings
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
    if (state.sse) state.sse.close();
    $('auth-overlay').classList.remove('hidden');
  };

  $('theme-btn').onclick = () => {
    const next = document.documentElement.dataset.theme === 'light' ? '' : 'light';
    document.documentElement.dataset.theme = next;
  };

  $('bot-select').onchange = async (e) => {
    state.botId = e.target.value;
    renderOverviewBot();
    await loadCurrentTab();
  };

  $('nav-tabs').onclick = async (e) => {
    const btn = e.target.closest('button[data-tab]');
    if (!btn) return;
    document.querySelectorAll('#nav-tabs button').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    ['overview','identity','cron','evolution','webhooks'].forEach((t) => {
      $('tab-' + t).classList.toggle('hidden', t !== btn.dataset.tab);
    });
    await loadCurrentTab();
  };

  $('reload-channels-btn').onclick = async () => {
    try {
      const r = await api('/api/v1/reload', { method: 'POST', body: { botId: state.botId } });
      toast('已重载渠道: started=' + (r.started?.length || 0) + ', stopped=' + (r.stopped?.length || 0));
      await loadBots();
    } catch (e) { toast('重载失败: ' + e.message); }
  };

  $('refresh-overview-btn').onclick = () => loadBots();
  $('refresh-usage-btn').onclick = () => loadUsage(true);
  $('clear-events-btn').onclick = () => { $('event-log').textContent = '等待事件...'; };

  $('identity-file-select').onchange = () => {
    $('identity-editor').value = state.identity[$('identity-file-select').value] || '';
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
      toast('已保存 ' + which.toUpperCase() + '.md' + (res.commitSha ? ' (Git ' + res.commitSha.slice(0,7) + ')' : ''));
    } catch (e) { toast('保存失败: ' + e.message); }
  };
  $('memory-search-input').oninput = renderMemoryNotes;

  $('refresh-cron-btn').onclick = loadCronAndQuota;
  $('create-cron-btn').onclick = async () => {
    try {
      await api('/api/v1/bots/' + encodeURIComponent(state.botId) + '/cron', {
        method: 'POST',
        body: {
          name: $('cron-name').value.trim() || undefined,
          schedule: $('cron-schedule').value.trim(),
          jobType: $('cron-type').value,
          channelId: $('cron-channel').value.trim(),
          chatId: $('cron-chat').value.trim(),
          preflightCmd: $('cron-preflight').value.trim() || null,
          prompt: $('cron-prompt').value.trim(),
        },
      });
      toast('定时任务已创建');
      await loadCronAndQuota();
    } catch (e) { toast('创建失败: ' + e.message); }
  };
  $('cron-list').onclick = async (e) => {
    const runBtn = e.target.closest('[data-cron-run]');
    const togBtn = e.target.closest('[data-cron-toggle]');
    const delBtn = e.target.closest('[data-cron-del]');
    try {
      if (runBtn) {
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
        await api('/api/v1/bots/' + encodeURIComponent(state.botId) + '/cron/' + encodeURIComponent(delBtn.dataset.cronDel), { method: 'DELETE' });
        toast('任务已删除');
        await loadCronAndQuota();
      }
    } catch (err) { toast('操作失败: ' + err.message); }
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

  $('refresh-evo-btn').onclick = loadEvolution;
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
    const btn = e.target.closest('[data-hook-del]');
    if (!btn) return;
    try {
      await api('/api/v1/bots/' + encodeURIComponent(state.botId) + '/hooks/' + encodeURIComponent(btn.dataset.hookDel), { method: 'DELETE' });
      toast('Webhook 已删除');
      await loadWebhooks();
    } catch (err) { toast('删除失败: ' + err.message); }
  };

  boot();
})();
</script>
</body>
</html>`;
}
