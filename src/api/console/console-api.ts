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
    const t = decodeURIComponent(location.hash.slice(7)).trim();
    if (t) {
      state.token = t;
      sessionStorage.setItem('agy_cp_token', t);
    }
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
    box.innerHTML = state.recentEvents.slice(0, 8).map((e) =>
      '<div class="row"><div><span class="pill info">' + esc(e.type) + '</span> <span class="mono">' +
      esc(typeof e.data === 'string' ? e.data : JSON.stringify(e.data)).slice(0, 140) +
      '</span></div><span class="muted" style="font-size:11px">' + esc(new Date(e.ts).toLocaleTimeString()) + '</span></div>'
    ).join('');
  }`;
}
