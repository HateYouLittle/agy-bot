/**
 * Web Console 2.0 browser-side JavaScript assembler.
 * Combines console-api.ts, console-renderers.ts, navigation/boot, and DOM event bindings
 * into a single inline <script> body with zero build step.
 */

import {
  buildCoreSection,
  buildDelegationBindings,
  buildDelegationSection,
  buildSseAndLogsSection,
  serializeForInlineScript,
} from './console-api.js';
import {
  buildCronQuotaSection,
  buildEvolutionSection,
  buildMemoryIdentitySection,
  buildOverviewSection,
  buildTasksSection,
  buildWatchdogSection,
  buildWebhooksSection,
} from './console-renderers.js';
import { DEFAULT_CONSOLE_TABS, type ConsoleTabDefinition } from './sections.js';

export { serializeForInlineScript };

export interface ClientScriptOptions {
  /** Registered tabs (used to populate PAGE_TITLES and tab switching without hardcoding). */
  tabs?: readonly Pick<ConsoleTabDefinition, 'id' | 'pageTitle'>[];
  /** Optional extension snippet executed inside the console IIFE before boot(). */
  extraScript?: string;
}

function buildNavigationAndBootSection(): string {
  return `  // ── Tab Switching & Boot ─────────────────────────────────────────────────

  tabLoaders.overview = () => Promise.all([loadBots(), loadOverviewKpis(), loadUsage(false), loadWatchdog()]);
  tabLoaders.tasks = () => loadTasks();
  tabLoaders.delegation = () => loadDelegation();
  tabLoaders.identity = () => loadIdentity();
  tabLoaders.cron = () => loadCronAndQuota();
  tabLoaders.evolution = () => loadEvolution();
  tabLoaders.webhooks = () => loadWebhooks();
  tabLoaders.logs = () => loadInitialLogs();

  function switchTab(tab) {
    state.tab = tab;
    $('page-title').textContent = PAGE_TITLES[tab] || tab;
    document.querySelectorAll('#nav-tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
    TAB_IDS.forEach((t) => {
      const panel = $('tab-' + t);
      if (panel) panel.classList.toggle('hidden', t !== tab);
    });
    $('sidebar').classList.remove('open');
    void loadCurrentTab();
  }

  async function loadCurrentTab() {
    if (!state.botId) return;
    const loader = tabLoaders[state.tab];
    if (typeof loader === 'function') await loader();
  }

  async function boot() {
    if (!state.token) { $('auth-overlay').classList.remove('hidden'); return; }
    try {
      await loadBots();
      $('auth-overlay').classList.add('hidden');
      void connectSse();
      await Promise.all([loadOverviewKpis(), loadUsage(false), loadInitialLogs(), loadWatchdog()]);
    } catch (e) {
      $('auth-error').textContent = '认证失败：' + e.message;
      $('auth-overlay').classList.remove('hidden');
    }
  }`;
}

function buildEventBindingsSection(): string {
  return `  // ── Event Bindings ───────────────────────────────────────────────────────

  const bind = (id, prop, fn) => {
    const el = $(id);
    if (el) el[prop] = fn;
  };

  bind('token-submit', 'onclick', async () => {
    const val = $('token-input').value.trim();
    if (!val) return;
    state.token = val;
    sessionStorage.setItem('agy_cp_token', val);
    $('auth-error').textContent = '';
    await boot();
  });
  bind('token-input', 'onkeydown', (e) => { if (e.key === 'Enter') $('token-submit')?.click(); });
  bind('logout-btn', 'onclick', () => {
    sessionStorage.removeItem('agy_cp_token');
    state.token = '';
    disconnectSse();
    $('auth-overlay').classList.remove('hidden');
  });
  bind('theme-btn', 'onclick', () => {
    const isLight = document.documentElement.dataset.theme === 'light';
    document.documentElement.dataset.theme = isLight ? '' : 'light';
    localStorage.setItem('agy_cp_theme', isLight ? 'dark' : 'light');
  });
  bind('mobile-menu-btn', 'onclick', () => $('sidebar').classList.toggle('open'));
  bind('bot-select', 'onchange', async (e) => {
    state.botId = e.target.value;
    renderOverviewBot();
    fillBotConfigForm();
    await loadCurrentTab();
  });
  bind('nav-tabs', 'onclick', (e) => {
    const btn = e.target.closest('button[data-tab]');
    if (btn) switchTab(btn.dataset.tab);
  });
  bind('goto-logs-btn', 'onclick', () => switchTab('logs'));
  bind('refresh-current-btn', 'onclick', () => void loadCurrentTab());
  bind('reload-channels-btn', 'onclick', async () => {
    try {
      const r = await api('/api/v1/reload', { method: 'POST', body: { botId: state.botId } });
      toast('已重载渠道: started=' + (r.started?.length || 0) + ', stopped=' + (r.stopped?.length || 0));
      await loadBots();
    } catch (e) { toast('重载失败: ' + e.message); }
  });
  bind('refresh-overview-btn', 'onclick', () => Promise.all([loadBots(), loadOverviewKpis()]));
  bind('refresh-usage-btn', 'onclick', () => loadUsage(true));
  bind('save-bot-cfg-btn', 'onclick', async () => {
    try {
      await api('/api/v1/bots/' + encodeURIComponent(state.botId), {
        method: 'PATCH',
        body: {
          runtime: {
            defaultModel: $('cfg-model').value.trim() || null,
            defaultEffort: $('cfg-effort').value || null,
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
  });
  bind('save-routing-btn', 'onclick', async () => {
    try {
      const fbModels = ($('fb-models').value || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const idleMin = Math.max(1, Number($('cfg-idle-timeout-min').value) || 30);
      await api('/api/v1/bots/' + encodeURIComponent(state.botId), {
        method: 'PATCH',
        body: {
          runtime: {
            idleTimeoutMs: Math.round(idleMin * 60000),
            fallbackModels: fbModels,
            autoFallback: {
              enabled: $('fb-auto-enabled').checked,
              onQuotaBelowPct: Math.min(95, Math.max(0, Number($('fb-quota-pct').value) || 0)),
              notifyOnFallback: $('fb-notify').checked,
            },
            entrypointModels: {
              chat: $('rt-chat-model').value.trim() || null,
              cron: $('rt-cron-model').value.trim() || null,
              webhook: $('rt-webhook-model').value.trim() || null,
              delegation: $('rt-delegation-model').value.trim() || null,
            },
          },
        },
      });
      toast('模型回退与入口路由策略已保存');
      await loadBots();
    } catch (e) { toast('保存失败: ' + e.message); }
  });

  // Tasks Ledger bindings
  bind('refresh-tasks-btn', 'onclick', () => void loadTasks());
  bind('tasks-active-chips', 'onclick', (e) => {
    const chip = e.target.closest('.chip[data-active]');
    if (!chip) return;
    state.taskActiveFilter = chip.dataset.active;
    document.querySelectorAll('#tasks-active-chips .chip').forEach((c) => c.classList.toggle('active', c === chip));
    void loadTasks();
  });
  bind('tasks-kind-select', 'onchange', (e) => {
    state.taskKindFilter = e.target.value;
    void loadTasks();
  });
  bind('tasks-limit-select', 'onchange', () => void loadTasks());
  bind('tasks-list', 'onclick', async (e) => {
    const btn = e.target.closest('[data-task-cancel]');
    if (!btn) return;
    const taskId = btn.dataset.taskCancel;
    if (!confirm('确认取消任务 "' + taskId + '"？')) return;
    try {
      const res = await api('/api/v1/bots/' + encodeURIComponent(state.botId) + '/tasks/' + encodeURIComponent(taskId) + '/cancel', { method: 'POST' });
      toast(res && res.cancelled === false ? ('任务已结束或无法取消: ' + taskId) : ('任务已取消: ' + taskId));
      await loadTasks();
    } catch (err) { toast('取消失败: ' + err.message); }
  });

  // Watchdog & Safe Drain bindings
  bind('watchdog-pill', 'onclick', async (e) => {
    e.stopPropagation();
    const pop = $('watchdog-popover');
    if (!pop) return;
    const willOpen = pop.classList.contains('hidden');
    pop.classList.toggle('hidden', !willOpen);
    if (willOpen) await loadWatchdog();
  });
  document.addEventListener('click', (e) => {
    const pop = $('watchdog-popover');
    if (!pop || pop.classList.contains('hidden')) return;
    if (!e.target.closest('.watchdog-wrap')) pop.classList.add('hidden');
  });
  bind('safe-drain-btn', 'onclick', () => {
    $('drain-modal-result')?.classList.add('hidden');
    $('drain-modal')?.classList.remove('hidden');
  });
  bind('drain-modal-close', 'onclick', () => $('drain-modal')?.classList.add('hidden'));
  bind('drain-modal-cancel', 'onclick', () => $('drain-modal')?.classList.add('hidden'));
  bind('drain-modal-confirm', 'onclick', async () => {
    const timeoutSec = Math.max(1, Math.min(300, Number($('drain-timeout-sec').value) || 30));
    const shutdown = $('drain-shutdown-chk').checked;
    const box = $('drain-modal-result');
    box.classList.remove('hidden');
    box.innerHTML = '<span class="muted">正在排空在途任务...</span>';
    try {
      const r = await api('/api/v1/drain', {
        method: 'POST',
        body: { timeoutMs: timeoutSec * 1000, shutdown },
      });
      state.drainState = r.state || 'draining';
      renderWatchdogPill();
      box.innerHTML = '<div><strong>' + (r.drained ? '✅ 已全部安全排空' : '⚠️ 排空超时，仍有在途任务') + '</strong></div>' +
        '<div class="muted mono" style="margin-top:4px">state=' + esc(r.state) + ' · duration=' + Number(r.durationMs || 0) + 'ms · remaining=' + (r.remaining?.length || 0) + '</div>' +
        ((r.remaining || []).length ? '<div class="muted" style="margin-top:4px">' + esc(r.remaining.join(', ')) + '</div>' : '');
      toast(r.drained ? '网关已安全排空' : '排空完成（存在未结束任务）');
    } catch (err) {
      box.innerHTML = '<span style="color:var(--danger)">排空失败: ' + esc(err.message) + '</span>';
    }
  });

  // Identity & Memory bindings
  bind('identity-file-select', 'onchange', () => {
    $('identity-editor').value = state.identity[$('identity-file-select').value] || '';
    state.identityDirty = false;
    updateIdentityMeta();
  });
  bind('identity-editor', 'oninput', () => { state.identityDirty = true; updateIdentityMeta(); });
  bind('save-identity-btn', 'onclick', async () => {
    const which = $('identity-file-select').value;
    try {
      const res = await api('/api/v1/bots/' + encodeURIComponent(state.botId) + '/identity', {
        method: 'PUT', body: { [which]: $('identity-editor').value },
      });
      state.identity = res.identity;
      state.identityDirty = false;
      updateIdentityMeta();
      toast('已保存 ' + which.toUpperCase() + '.md' + (res.commitSha ? ' (Git ' + res.commitSha.slice(0, 7) + ')' : ''));
    } catch (e) { toast('保存失败: ' + e.message); }
  });
  bind('compact-dryrun-btn', 'onclick', () => void runMemoryCompact(true));
  bind('compact-run-btn', 'onclick', () => {
    if (confirm('确认执行长期记忆压缩？系统将自动创建备份与 Git 快照。')) void runMemoryCompact(false);
  });
  bind('memory-scope-chips', 'onclick', (e) => {
    const chip = e.target.closest('.chip[data-scope]');
    if (!chip) return;
    state.memoryScopeFilter = chip.dataset.scope;
    document.querySelectorAll('#memory-scope-chips .chip').forEach((c) => c.classList.toggle('active', c === chip));
    renderMemoryNotes();
  });
  bind('memory-search-input', 'oninput', renderMemoryNotes);
  bind('memory-sort-select', 'onchange', renderMemoryNotes);
  bind('add-note-btn', 'onclick', () => openNoteModal(null));
  bind('note-salience', 'oninput', (e) => { $('note-salience-val').textContent = Number(e.target.value).toFixed(2); });
  bind('note-modal-close', 'onclick', () => $('note-modal')?.classList.add('hidden'));
  bind('note-modal-cancel', 'onclick', () => $('note-modal')?.classList.add('hidden'));
  bind('note-modal-save', 'onclick', async () => {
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
  });
  bind('memory-notes-list', 'onclick', async (e) => {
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
  });

  // Cron bindings
  bind('refresh-cron-btn', 'onclick', loadCronAndQuota);
  bind('create-cron-btn', 'onclick', async () => {
    try {
      await api('/api/v1/bots/' + encodeURIComponent(state.botId) + '/cron', {
        method: 'POST',
        body: {
          name: $('cron-name').value.trim() || undefined,
          schedule: $('cron-schedule').value.trim(),
          timezone: $('cron-tz').value.trim() || 'auto',
          jobType: $('cron-type').value,
          executionMode: $('cron-exec-mode')?.value || 'acp',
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
  });
  bind('cron-list', 'onclick', async (e) => {
    const runsBtn = e.target.closest('[data-cron-runs]');
    const editBtn = e.target.closest('[data-cron-edit]');
    const runBtn = e.target.closest('[data-cron-run]');
    const togBtn = e.target.closest('[data-cron-toggle]');
    const delBtn = e.target.closest('[data-cron-del]');
    try {
      if (runsBtn) await toggleCronRunsDrawer(runsBtn.dataset.cronRuns);
      else if (editBtn) {
        const job = state.cronJobs.find((j) => j.id === editBtn.dataset.cronEdit);
        if (job) openCronEditModal(job);
      } else if (runBtn) {
        const r = await api('/api/v1/bots/' + encodeURIComponent(state.botId) + '/cron/' + encodeURIComponent(runBtn.dataset.cronRun) + '/run', { method: 'POST' });
        toast('执行完成: ' + r.status);
        await loadCronAndQuota();
      } else if (togBtn) {
        await api('/api/v1/bots/' + encodeURIComponent(state.botId) + '/cron/' + encodeURIComponent(togBtn.dataset.cronToggle), {
          method: 'PATCH', body: { enabled: togBtn.dataset.next === 'true' },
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
  });
  bind('cron-modal-close', 'onclick', () => $('cron-modal')?.classList.add('hidden'));
  bind('cron-modal-cancel', 'onclick', () => $('cron-modal')?.classList.add('hidden'));
  bind('cron-modal-save', 'onclick', async () => {
    const jobId = $('edit-cron-id').value;
    try {
      await api('/api/v1/bots/' + encodeURIComponent(state.botId) + '/cron/' + encodeURIComponent(jobId), {
        method: 'PATCH',
        body: {
          name: $('edit-cron-name').value.trim(),
          schedule: $('edit-cron-schedule').value.trim(),
          timezone: $('edit-cron-tz').value.trim() || 'auto',
          jobType: $('edit-cron-type').value,
          executionMode: $('edit-cron-exec-mode')?.value || 'acp',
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
  });
  bind('save-quota-btn', 'onclick', async () => {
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
  });
  bind('check-quota-now-btn', 'onclick', async () => {
    try {
      const r = await api('/api/v1/bots/' + encodeURIComponent(state.botId) + '/quota-alert/check', {
        method: 'POST', body: { force: true },
      });
      toast('检测完成: 发现 ' + (r.findings?.length || 0) + ' 项告警，已通知=' + Boolean(r.notified));
    } catch (e) { toast('检测失败: ' + e.message); }
  });

  // Evolution bindings
  bind('refresh-evo-btn', 'onclick', loadEvolution);
  bind('proposal-status-chips', 'onclick', (e) => {
    const chip = e.target.closest('.chip[data-status]');
    if (!chip) return;
    state.proposalFilter = chip.dataset.status;
    document.querySelectorAll('#proposal-status-chips .chip').forEach((c) => c.classList.toggle('active', c === chip));
    renderProposals();
  });
  bind('proposals-list', 'onclick', async (e) => {
    const btn = e.target.closest('[data-prop-act]');
    if (!btn) return;
    try {
      await api('/api/v1/bots/' + encodeURIComponent(state.botId) + '/proposals/' + encodeURIComponent(btn.dataset.propId) + '/' + btn.dataset.propAct, { method: 'POST' });
      toast('提案已处理');
      await loadEvolution();
    } catch (err) { toast('处理失败: ' + err.message); }
  });
  bind('git-log-box', 'onclick', async (e) => {
    const btn = e.target.closest('[data-rollback]');
    if (!btn || !confirm('确认回滚当前 Bot 状态到 ' + btn.dataset.rollback.slice(0, 7) + '？')) return;
    try {
      await api('/api/v1/bots/' + encodeURIComponent(state.botId) + '/rollback', {
        method: 'POST', body: { ref: btn.dataset.rollback },
      });
      toast('已回滚并创建快照');
      await loadEvolution();
    } catch (err) { toast('回滚失败: ' + err.message); }
  });

  // Webhooks bindings
  bind('refresh-hooks-btn', 'onclick', loadWebhooks);
  bind('create-hook-btn', 'onclick', async () => {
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
  });
  bind('hooks-list', 'onclick', async (e) => {
    const copyBtn = e.target.closest('[data-hook-copy]');
    const togBtn = e.target.closest('[data-hook-toggle]');
    const delBtn = e.target.closest('[data-hook-del]');
    try {
      if (copyBtn) {
        await navigator.clipboard.writeText(copyBtn.dataset.hookCopy);
        toast('Webhook URL 已复制');
      } else if (togBtn) {
        await api('/api/v1/bots/' + encodeURIComponent(state.botId) + '/hooks/' + encodeURIComponent(togBtn.dataset.hookToggle), {
          method: 'PATCH', body: { enabled: togBtn.dataset.next === 'true' },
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
  });

  // Logs bindings
  bind('log-level-chips', 'onclick', (e) => {
    const chip = e.target.closest('.chip[data-level]');
    if (!chip) return;
    state.logLevelFilter = chip.dataset.level;
    document.querySelectorAll('#log-level-chips .chip').forEach((c) => c.classList.toggle('active', c === chip));
    renderLogs();
  });
  bind('log-filter-input', 'oninput', renderLogs);
  bind('log-pause-btn', 'onclick', () => {
    state.logPaused = !state.logPaused;
    $('log-pause-btn').textContent = state.logPaused ? '▶️ 继续滚动' : '⏸️ 暂停滚动';
  });
  bind('log-clear-btn', 'onclick', () => { state.logs = []; renderLogs(); });
  bind('log-copy-btn', 'onclick', async () => {
    const text = state.logs.map((l) => new Date(l.ts).toISOString() + ' [' + l.level + '] ' + l.source + ': ' + l.message).join('\\n');
    try { await navigator.clipboard.writeText(text); toast('已复制 ' + state.logs.length + ' 条日志'); }
    catch { toast('复制失败'); }
  });

  // Global keyboard shortcuts
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      $('note-modal')?.classList.add('hidden');
      $('cron-modal')?.classList.add('hidden');
      $('drain-modal')?.classList.add('hidden');
      $('watchdog-popover')?.classList.add('hidden');
      $('sidebar')?.classList.remove('open');
    }
  });`;
}

export function renderClientScript(options: ClientScriptOptions = {}): string {
  const tabs = options.tabs && options.tabs.length > 0 ? options.tabs : DEFAULT_CONSOLE_TABS;
  const parts = [
    buildCoreSection(tabs),
    buildSseAndLogsSection(),
    buildOverviewSection(),
    buildTasksSection(),
    buildDelegationSection(),
    buildWatchdogSection(),
    buildMemoryIdentitySection(),
    buildCronQuotaSection(),
    buildEvolutionSection(),
    buildWebhooksSection(),
    buildNavigationAndBootSection(),
    buildEventBindingsSection(),
    buildDelegationBindings(),
  ];
  if (options.extraScript) {
    parts.push(options.extraScript);
  }
  return `(function () {\n${parts.join('\n\n')}\n\n  boot();\n})();`;
}
