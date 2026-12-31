/**
 * Web Console 2.0 client core runtime, auth API wrapper, SSE client, and live log helpers.
 * Zero-build ESM module contributing inline JS sections assembled by client-script.ts.
 */

import type { ConsoleTabDefinition } from './sections.js';

/**
 * Serialize a value as JSON safe for embedding inside an inline HTML <script> block.
 * Escapes characters that could prematurely close <script> or break JS parsing.
 */
export function serializeForInlineScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export function buildCoreSection(tabs: readonly Pick<ConsoleTabDefinition, 'id' | 'pageTitle'>[]): string {
  const pageTitles: Record<string, string> = {};
  const tabIds: string[] = [];
  for (const tab of tabs) {
    pageTitles[tab.id] = tab.pageTitle;
    tabIds.push(tab.id);
  }
  const initialTab = tabIds[0] ?? 'overview';

  return `  const PAGE_TITLES = ${serializeForInlineScript(pageTitles)};
  const TAB_IDS = ${serializeForInlineScript(tabIds)};
  const tabLoaders = {};

  const state = {
    token: sessionStorage.getItem('agy_cp_token') || '',
    tab: ${serializeForInlineScript(initialTab)},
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
    tasks: [],
    taskActiveFilter: 'all',
    taskKindFilter: 'all',
    delegationGraph: { bots: [], edges: [], active: [], pendingInteractions: [] },
    watchdogData: null,
    drainState: 'running',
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
  const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  const fmtTime = (ms) => (ms ? new Date(ms).toLocaleString() : '-');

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
  }`;
}

export function buildDelegationSection(): string {
  return `  // ── Multi-Bot Collaboration & Delegation ──────────────────────────────────

  function updateDelegationBadge(count) {
    const b = $('delegation-active-badge');
    if (!b) return;
    if (count > 0) { b.textContent = String(count); b.classList.remove('hidden'); }
    else { b.classList.add('hidden'); }
  }

  async function loadDelegation() {
    const data = await api('/api/v1/delegations/graph');
    state.delegationGraph = {
      bots: data.bots || [],
      edges: data.edges || [],
      active: data.active || [],
      pendingInteractions: data.pendingInteractions || [],
    };
    const badgeCount = state.delegationGraph.active.length + state.delegationGraph.pendingInteractions.length;
    updateDelegationBadge(badgeCount);
    renderDelegationEdges();
    fillDelegationConfigForm();
    renderDelegationActive();
    renderPendingInteractions();
  }

  function renderDelegationEdges() {
    const box = $('del-graph-edges');
    if (!box) return;
    const edges = state.delegationGraph.edges || [];
    if (!edges.length) {
      box.innerHTML = '暂无启用的委派白名单边（请在下方为 Bot 开启并勾选 allowedTargets）。';
      return;
    }
    box.innerHTML = '<div class="edge-list">' + edges.map((e) =>
      '<span class="edge-pill">' + esc(e.from) + ' <span class="edge-arrow">→</span> ' + esc(e.to) + '</span>'
    ).join('') + '</div>';
  }

  function fillDelegationConfigForm() {
    const allBots = state.delegationGraph.bots || state.bots || [];
    const current = allBots.find((b) => b.id === state.botId) || state.bots.find((b) => b.id === state.botId);
    const del = current?.delegation || {};
    const targetsBox = $('del-targets-box');
    const quickSel = $('qdel-target');
    const others = allBots.filter((b) => b.id !== state.botId);
    const allowed = new Set(del.allowedTargets || []);
    if ($('del-enabled')) $('del-enabled').checked = Boolean(del.enabled);
    if ($('del-max-depth')) $('del-max-depth').value = del.maxDepth ?? 2;
    if ($('del-max-out')) $('del-max-out').value = del.maxConcurrentOutgoing ?? 3;
    if ($('del-max-in')) $('del-max-in').value = del.maxConcurrentIncoming ?? 2;
    if ($('del-sync-timeout')) $('del-sync-timeout').value = del.defaultSyncTimeoutSec ?? 300;
    if ($('del-async-timeout')) $('del-async-timeout').value = del.defaultAsyncTimeoutSec ?? 1800;
    if (targetsBox) {
      targetsBox.innerHTML = others.length
        ? others.map((b) =>
            '<label class="checkbox-row"><input type="checkbox" data-del-target="' + esc(b.id) + '"' + (allowed.has(b.id) ? ' checked' : '') + ' /> ' +
            esc(b.name + ' (' + b.id + ')') + '</label>'
          ).join('')
        : '暂无其他 Bot 可选。';
    }
    if (quickSel) {
      const prev = quickSel.value;
      quickSel.innerHTML = others.length
        ? others.map((b) => '<option value="' + esc(b.id) + '">' + esc(b.name + ' (' + b.id + ')') + '</option>').join('')
        : '<option value="">无可用目标 Bot</option>';
      if (prev && others.some((b) => b.id === prev)) quickSel.value = prev;
    }
  }

  function renderDelegationActive() {
    const box = $('del-active-list');
    if (!box) return;
    const list = state.delegationGraph.active || [];
    if (!list.length) {
      box.innerHTML = '当前无活跃委派任务。';
      return;
    }
    box.innerHTML = list.map((d) =>
      '<div class="row" style="align-items:flex-start"><div style="flex:1;min-width:200px">' +
        '<div><span class="pill info">' + esc(d.mode) + '</span> <strong>' + esc(d.sourceBotId) + ' → ' + esc(d.targetBotId) + '</strong></div>' +
        '<div class="muted mono" style="font-size:11.5px;margin-top:3px">task=' + esc(d.taskId) + ' · chain=' + esc((d.callChain || []).join(' → ')) + '</div>' +
        '<div class="muted" style="font-size:11px">开始于 ' + esc(fmtTime(d.startedAt)) + '</div></div>' +
        '<button class="sm danger" data-del-cancel-bot="' + esc(d.sourceBotId) + '" data-del-cancel-task="' + esc(d.taskId) + '">取消</button></div>'
    ).join('');
  }

  function renderPendingInteractions() {
    const box = $('del-interactions-list');
    if (!box) return;
    const list = state.delegationGraph.pendingInteractions || [];
    if (!list.length) {
      box.innerHTML = '当前无挂起的审批或提问请求。';
      return;
    }
    box.innerHTML = list.map((it) => {
      const meta = '<div class="muted mono" style="font-size:11.5px;margin-top:3px">bot=' + esc(it.botId) + (it.delegatedByBotId ? ' · from=' + esc(it.delegatedByBotId) : '') + (it.taskId ? ' · task=' + esc(it.taskId) : '') + '</div>';
      const summary = it.summary ? '<div class="muted" style="margin-top:3px">' + esc(it.summary) + '</div>' : '';
      let actions = '';
      if (it.kind === 'question') {
        const opts = Array.isArray(it.options) ? it.options : [];
        const optBtns = opts.length
          ? '<div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:6px">' + opts.map((opt) =>
              opt && opt.id
                ? '<button class="sm primary" data-int-id="' + esc(it.interactionId) + '" data-int-option="' + esc(opt.id) + '">' + esc(opt.label) + '</button>'
                : '<button class="sm primary" data-int-id="' + esc(it.interactionId) + '" data-int-answer="' + esc(opt?.label || '') + '">' + esc(opt?.label || '') + '</button>'
            ).join('') + '</div>'
          : '';
        const textBox = '<div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:6px;align-items:center">' +
          '<input data-int-input="1" placeholder="输入回答..." style="min-width:180px;flex:1" />' +
          '<button class="sm primary" data-int-id="' + esc(it.interactionId) + '" data-int-submit="1">提交</button>' +
          '<button class="sm danger" data-int-id="' + esc(it.interactionId) + '" data-int-decision="deny">取消</button></div>';
        actions = optBtns + textBox;
        return '<div class="row" style="display:block">' +
          '<div><span class="pill warn">' + esc(it.kind) + '</span> <strong>' + esc(it.title) + '</strong></div>' +
          meta + summary + actions + '</div>';
      }
      actions = '<div style="display:flex;gap:6px">' +
        '<button class="sm primary" data-int-id="' + esc(it.interactionId) + '" data-int-decision="allow">允许</button>' +
        '<button class="sm danger" data-int-id="' + esc(it.interactionId) + '" data-int-decision="deny">拒绝</button></div>';
      return '<div class="row" style="align-items:flex-start"><div style="flex:1;min-width:200px">' +
        '<div><span class="pill warn">' + esc(it.kind) + '</span> <strong>' + esc(it.title) + '</strong></div>' +
        meta + summary + '</div>' + actions + '</div>';
    }).join('');
  }`;
}

export function buildDelegationBindings(): string {
  return `  // Delegation bindings
  if ($('refresh-del-btn')) $('refresh-del-btn').onclick = () => void loadDelegation();
  if ($('save-del-cfg-btn')) $('save-del-cfg-btn').onclick = async () => {
    try {
      const allowedTargets = Array.from(document.querySelectorAll('#del-targets-box input[data-del-target]:checked'))
        .map((el) => el.dataset.delTarget)
        .filter(Boolean);
      await api('/api/v1/bots/' + encodeURIComponent(state.botId), {
        method: 'PATCH',
        body: {
          delegation: {
            enabled: $('del-enabled').checked,
            allowedTargets,
            maxDepth: Math.max(1, Math.min(10, Number($('del-max-depth').value) || 2)),
            maxConcurrentOutgoing: Math.max(1, Math.min(20, Number($('del-max-out').value) || 3)),
            maxConcurrentIncoming: Math.max(1, Math.min(20, Number($('del-max-in').value) || 2)),
            defaultSyncTimeoutSec: Math.max(5, Math.min(3600, Number($('del-sync-timeout').value) || 300)),
            defaultAsyncTimeoutSec: Math.max(10, Math.min(86400, Number($('del-async-timeout').value) || 1800)),
          },
        },
      });
      toast('协作委派配置已保存');
      await Promise.all([loadBots(), loadDelegation()]);
    } catch (e) { toast('保存失败: ' + e.message); }
  };
  if ($('qdel-run-btn')) $('qdel-run-btn').onclick = async () => {
    const targetBotId = $('qdel-target').value;
    const task = $('qdel-task').value.trim();
    const mode = $('qdel-mode').value;
    const continueLatest = $('qdel-continue').checked;
    const box = $('qdel-result');
    if (!targetBotId || !task) { toast('请选择目标 Bot 并填写任务描述'); return; }
    box.classList.remove('hidden');
    box.innerHTML = '<span class="muted">正在发起委派...</span>';
    try {
      const data = await api('/api/v1/bots/' + encodeURIComponent(state.botId) + '/delegate', {
        method: 'POST',
        body: { targetBotId, task, mode, continueLatest, sourceChatKey: 'console:' + state.botId },
      });
      const r = data.result || {};
      const stCls = r.status === 'succeeded' ? 'ok' : r.status === 'running' ? 'info' : 'danger';
      const meta = 'taskId=' + esc(r.taskId) + (r.sessionId ? ' · session=' + esc(r.sessionId) : '') + (r.actualModel ? ' · model=' + esc(r.actualModel) : '') + (r.durationMs ? ' · ' + Number(r.durationMs) + 'ms' : '');
      const bodyText = r.response || r.summary || r.error || (r.status === 'running' ? '已派发后台执行，可在活跃委派列表中追踪或取消。' : '');
      box.innerHTML = '<div><span class="pill ' + stCls + '">' + esc(r.status || 'unknown') + '</span> <strong>' + esc(state.botId) + ' → ' + esc(r.targetBotId || targetBotId) + '</strong></div>' +
        '<div class="muted mono" style="font-size:11.5px;margin-top:4px">' + meta + '</div>' +
        (bodyText ? '<pre class="code-box">' + esc(bodyText) + '</pre>' : '');
      toast(r.status === 'running' ? ('已派发异步委派: ' + r.taskId) : ('委派完成: ' + r.status));
      await loadDelegation();
    } catch (e) {
      box.innerHTML = '<span style="color:var(--danger)">委派失败: ' + esc(e.message) + '</span>';
    }
  };
  if ($('del-active-list')) $('del-active-list').onclick = async (e) => {
    const btn = e.target.closest('[data-del-cancel-task]');
    if (!btn) return;
    const taskId = btn.dataset.delCancelTask;
    const botId = btn.dataset.delCancelBot;
    if (!confirm('确认取消委派任务 "' + taskId + '"？')) return;
    try {
      const res = await api('/api/v1/bots/' + encodeURIComponent(botId) + '/tasks/' + encodeURIComponent(taskId) + '/cancel', { method: 'POST' });
      toast(res && res.cancelled === false ? ('委派任务已结束或无法取消: ' + taskId) : ('已取消委派任务: ' + taskId));
      await loadDelegation();
    } catch (err) { toast('取消失败: ' + err.message); }
  };
  if ($('del-interactions-list')) $('del-interactions-list').onclick = async (e) => {
    const btn = e.target.closest('[data-int-id]');
    if (!btn) return;
    const id = btn.dataset.intId;
    let body = null;
    let label = '';
    if (btn.dataset.intSubmit) {
      const input = btn.closest('.row')?.querySelector('[data-int-input]');
      const answer = (input?.value || '').trim();
      if (!answer) { toast('请输入回答内容'); return; }
      body = { answer };
      label = '回答已提交';
    } else if (btn.dataset.intOption) {
      body = { optionId: btn.dataset.intOption };
      label = '已选择选项';
    } else if (btn.dataset.intAnswer !== undefined) {
      body = { answer: btn.dataset.intAnswer };
      label = '已提交选项';
    } else if (btn.dataset.intDecision) {
      body = { decision: btn.dataset.intDecision };
      label = '已提交决策: ' + btn.dataset.intDecision;
    } else {
      return;
    }
    try {
      await api('/api/v1/interactions/' + encodeURIComponent(id) + '/respond', {
        method: 'POST', body,
      });
      toast(label);
      await loadDelegation();
    } catch (err) { toast('提交失败: ' + err.message); }
  };`;
}

export function buildSseAndLogsSection(): string {
  return `  // ── Header-Authenticated SSE Stream (Token never placed in URL) ──────────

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
      if (!resp.ok || !resp.body) throw new Error('SSE HTTP ' + resp.status);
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
    } catch {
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
        ts: l.ts, level: l.level || 'info', source: l.source || 'gateway', message: l.message,
      }));
      const evts = (eRes.events || []).map((e) => ({
        ts: e.ts, level: 'event', source: e.type,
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
      const cls = 'log-lvl-' + (['info', 'warn', 'error', 'event'].includes(l.level) ? l.level : 'info');
      return '<div class="log-line"><span class="log-ts">' + esc(new Date(l.ts).toLocaleTimeString()) + '</span>' +
        '<span class="' + cls + '">[' + esc(String(l.level).toUpperCase()) + ']</span>' +
        '<span style="color:#94a3b8;margin-right:6px">' + esc(l.source) + '</span>' +
        '<span>' + esc(l.message) + '</span></div>';
    }).join('');
    if (!state.logPaused) box.scrollTop = box.scrollHeight;
  }

  function renderOverviewEvents() {
    const box = $('overview-events');
    if (!box) return;
    if (!state.recentEvents.length) {
      box.textContent = '暂无近期实时事件。';
      return;
    }
    box.innerHTML = state.recentEvents.slice(0, 8).map((e) => {
      const rawData = typeof e.data === 'string' ? e.data : (JSON.stringify(e.data) ?? '');
      return '<div class="row"><div><span class="pill info">' + esc(e.type) + '</span> <span class="mono">' +
        esc(String(rawData).slice(0, 140)) +
        '</span></div><span class="muted" style="font-size:11px">' + esc(new Date(e.ts).toLocaleTimeString()) + '</span></div>';
    }).join('');
  }`;
}
