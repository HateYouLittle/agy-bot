/**
 * Web Console 2.0 client-side data loaders and DOM renderers for each built-in tab.
 * Zero-build ESM module contributing inline JS sections assembled by client-script.ts.
 */

export function buildOverviewSection(): string {
  return `  // ── Bots & Overview ──────────────────────────────────────────────────────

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
    if (!state.botId || !state.bots.some((b) => b.id === state.botId)) state.botId = state.bots[0]?.id || '';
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
    $('kpi-channels').textContent = chList.filter((c) => c.connected).length + ' / ' + chList.length;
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
    $('cfg-mode').value = bot.runtime.defaultMode || 'auto';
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
    if (!b) return;
    if (count > 0) { b.textContent = String(count); b.classList.remove('hidden'); }
    else { b.classList.add('hidden'); }
  }

  async function loadUsage(refresh = false) {
    const box = $('overview-usage');
    box.textContent = '拉取订阅额度中...';
    try {
      const res = await api('/api/v1/usage' + (refresh ? '?refresh=1' : ''));
      const groups = res.usage?.groups || [];
      if (!groups.length) { box.textContent = res.usage?.rawText || '暂无额度数据'; return; }
      box.innerHTML = groups.map((g) => {
        const buckets = (g.buckets || []).map((bk) => {
          const pct = Math.round((bk.remaining_fraction ?? 0) * 100);
          const cls = pct <= 15 ? 'danger' : pct <= 35 ? 'warn' : '';
          return '<div style="margin:6px 0">' +
            '<div style="display:flex;justify-content:space-between;font-size:13px"><span>' + esc(bk.label || bk.window || 'quota') + '</span><strong>' + pct + '%</strong></div>' +
            '<div class="bar-track"><div class="bar-fill ' + cls + '" style="width:' + pct + '%"></div></div>' +
            '<div class="muted" style="font-size:11px">' + esc(bk.reset_time || '') + '</div></div>';
        }).join('');
        return '<div style="margin-bottom:10px"><strong>' + esc(g.group_name) + '</strong>' + buckets + '</div>';
      }).join('');
    } catch (e) {
      box.innerHTML = '<span style="color:var(--danger)">拉取失败: ' + esc(e.message) + '</span>';
    }
  }`;
}

export function buildMemoryIdentitySection(): string {
  return `  // ── Memory & Identity ────────────────────────────────────────────────────

  async function loadIdentity() {
    if (!state.botId) return;
    const res = await api('/api/v1/bots/' + encodeURIComponent(state.botId) + '/memory');
    state.identity = res.identity || { soul: '', user: '', memory: '' };
    state.memoryNotes = res.notes || [];
    state.memoryHealth = res.health || null;
    $('identity-editor').value = state.identity[$('identity-file-select').value] || '';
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
    if (!h) { box.textContent = '暂无健康度统计。'; return; }
    const mPct = Math.min(100, Math.round(h.memoryUtilizationPct));
    const uPct = Math.min(100, Math.round(h.userUtilizationPct));
    const mCls = mPct >= 85 ? 'danger' : mPct >= 65 ? 'warn' : '';
    const uCls = uPct >= 85 ? 'danger' : uPct >= 65 ? 'warn' : '';
    const statusPill = h.recommendCompact
      ? '<span class="pill warn">建议执行压缩</span>'
      : '<span class="pill ok">状态健康</span>';
    box.innerHTML =
      '<div class="grid" style="margin-bottom:8px">' +
        '<div><div style="display:flex;justify-content:space-between"><span><strong>MEMORY.md</strong> (' + h.memoryCount + ' 条' + (h.memoryOmittedCount ? ', 溢出省略 ' + h.memoryOmittedCount + ' 条' : '') + ')</span><span class="mono">' + h.memoryTotalRawChars + ' / ' + h.memoryMaxChars + ' (' + Math.round(h.memoryUtilizationPct) + '%)</span></div>' +
          '<div class="bar-track"><div class="bar-fill ' + mCls + '" style="width:' + mPct + '%"></div></div></div>' +
        '<div><div style="display:flex;justify-content:space-between"><span><strong>USER.md</strong> (' + h.userCount + ' 条' + (h.userOmittedCount ? ', 溢出省略 ' + h.userOmittedCount + ' 条' : '') + ')</span><span class="mono">' + h.userTotalRawChars + ' / ' + h.userMaxChars + ' (' + Math.round(h.userUtilizationPct) + '%)</span></div>' +
          '<div class="bar-track"><div class="bar-fill ' + uCls + '" style="width:' + uPct + '%"></div></div></div>' +
      '</div>' +
      '<div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center">' + statusPill +
        '<span class="pill">陈旧候选 (&gt;' + h.decayDays + '天): ' + (h.staleCandidates?.length || 0) + '</span>' +
        (h.reasons?.length ? '<span class="muted">' + esc(h.reasons.join(' · ')) + '</span>' : '') + '</div>';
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
          '<div class="row"><div style="flex:1;min-width:220px">' +
            '<div><strong>' + esc(n.key) + '</strong> <span class="pill ' + (n.scope === 'user' ? 'info' : '') + '">' + esc(n.scope + '/' + n.category) + '</span> ' +
            '<span class="muted mono">' + (n.content?.length || 0) + 'ch · salience=' + Number(n.salience).toFixed(2) + ' · hits=' + (n.accessCount || 0) + '</span></div>' +
            '<div class="muted" style="margin-top:4px;white-space:pre-wrap">' + esc(n.content) + '</div></div>' +
            '<div style="display:flex;gap:6px"><button class="sm" data-note-edit="' + esc(n.id) + '">✏️ 编辑</button>' +
            '<button class="sm danger" data-note-del-scope="' + esc(n.scope) + '" data-note-del-key="' + esc(n.key) + '">🗑️ 删除</button></div></div>'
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
        method: 'POST', body: { dryRun, force },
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
            '<span class="mono muted">' + r.beforeCount + ' → ' + r.afterCount + ' 条 · MEMORY ' + r.beforeMemoryChars + ' → ' + r.afterMemoryChars + ' chars</span></div>' +
          '<div class="muted" style="margin-bottom:6px">' + esc(r.summary || '无摘要') + '</div>' +
          (r.guardrailTriggered ? '<div class="pill warn" style="margin-bottom:6px">⚠️ 防护触发: ' + esc(r.guardrailTriggered) + '</div>' : '') +
          upsHtml + delHtml +
          (r.gitCommit ? '<div class="muted mono" style="margin-top:6px">Git 快照: ' + esc(r.gitCommit.slice(0, 7)) + '</div>' : '') + '</div>';
      if (!dryRun) { toast('记忆压缩完成'); await loadIdentity(); }
    } catch (e) {
      box.innerHTML = '<span style="color:var(--danger)">压缩失败: ' + esc(e.message) + '</span>';
    }
  }`;
}

export function buildCronQuotaSection(): string {
  return `  // ── Cron & Quota Alerts ──────────────────────────────────────────────────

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
          return '<div class="row" style="align-items:flex-start"><div style="flex:1;min-width:240px">' +
            '<div>' + (j.enabled ? '🟢' : '⏸️') + ' <strong>' + esc(j.name) + '</strong> <span class="mono pill">' + esc(j.schedule) + ' (' + esc(j.timezone) + ')</span> ' +
            '<span class="pill info">' + esc(j.jobType) + (j.model ? ' · ' + esc(j.model) : '') + '</span> ' + stPill + '</div>' +
            '<div class="muted" style="margin-top:4px">' + esc(j.prompt).slice(0, 160) + '</div>' +
            '<div class="muted mono" style="font-size:11.5px;margin-top:3px">ID: ' + esc(j.id) + ' · 下次: ' + esc(fmtTime(j.nextRunAt)) + (j.preflightCmd ? ' · Preflight: ' + esc(j.preflightCmd.slice(0, 60)) : '') + '</div>' +
            '<div id="cron-runs-' + esc(j.id) + '" class="runs-drawer hidden"></div></div>' +
            '<div style="display:flex;flex-wrap:wrap;gap:6px">' +
              '<button class="sm" data-cron-runs="' + esc(j.id) + '">📜 记录</button>' +
              '<button class="sm" data-cron-edit="' + esc(j.id) + '">✏️ 编辑</button>' +
              '<button class="sm" data-cron-run="' + esc(j.id) + '">▶️ 运行</button>' +
              '<button class="sm" data-cron-toggle="' + esc(j.id) + '" data-next="' + (!j.enabled) + '">' + (j.enabled ? '⏸️ 暂停' : '▶️ 恢复') + '</button>' +
              '<button class="sm danger" data-cron-del="' + esc(j.id) + '">🗑️ 删除</button></div></div>';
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
    if (!box.classList.contains('hidden')) { box.classList.add('hidden'); return; }
    box.classList.remove('hidden');
    box.innerHTML = '<div class="muted">加载最近运行记录...</div>';
    try {
      const res = await api('/api/v1/bots/' + encodeURIComponent(state.botId) + '/cron/' + encodeURIComponent(jobId) + '/runs');
      const runs = res.runs || [];
      box.innerHTML = runs.length
        ? runs.map((r) => {
            const dur = Math.max(0, Math.round((r.finishedAt - r.startedAt) / 1000));
            return '<div class="row" style="padding:6px 0"><div style="flex:1">' +
              '<span class="pill ' + (r.status === 'ok' ? 'ok' : r.status === 'skipped' ? 'warn' : 'danger') + '">' + esc(r.status) + '</span> ' +
              '<span class="muted mono">' + esc(fmtTime(r.startedAt)) + ' (' + dur + 's)</span>' +
              '<div class="muted" style="margin-top:3px">' + esc((r.error || r.summary || '').slice(0, 220)) + '</div></div></div>';
          }).join('')
        : '<div class="muted">暂无执行记录。</div>';
    } catch (e) {
      box.innerHTML = '<span style="color:var(--danger)">加载失败: ' + esc(e.message) + '</span>';
    }
  }`;
}

export function buildEvolutionSection(): string {
  return `  // ── Evolution & Skills ───────────────────────────────────────────────────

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
          return '<div class="row" style="align-items:flex-start"><div style="flex:1"><strong>' + esc(s.name) + '</strong> <span class="muted">(' + esc(s.source) + ', 调用 ' + (s.usageCount || 0) + ' 次)</span>' + issuesHtml + '</div>' +
            '<span class="pill ' + (s.issues?.length ? 'warn' : 'ok') + '">' + (s.issues?.length ? s.issues.length + ' 项提示' : '健康') + '</span></div>';
        }).join('')
      : '无技能审计数据';
    const commits = gRes.commits || [];
    $('git-log-box').innerHTML = commits.length
      ? commits.map((c, idx) =>
          '<div class="row"><div><span class="mono">' + esc(c.shortSha) + '</span> ' + esc(c.message) +
          '<div class="muted" style="font-size:11px">' + esc(c.date) + '</div></div>' +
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
          return '<div class="row" style="display:block"><div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:8px">' +
            '<div><strong>' + esc(p.targetName) + '</strong> <span class="mono muted">' + esc(p.id) + ' · ' + esc(p.targetType) + ' · ' + esc(fmtTime(p.createdAt)) + '</span></div>' +
            '<div>' + actions + '</div></div><div class="muted" style="margin-top:4px">' + esc(p.rationale) + '</div>' +
            '<pre class="diff">' + diffHtml + '</pre>' +
            (p.fullContent ? '<details><summary class="muted" style="cursor:pointer">展开完整目标内容</summary><pre class="code-box">' + esc(p.fullContent) + '</pre></details>' : '') + '</div>';
        }).join('')
      : '暂无符合条件的自进化提案。';
  }`;
}

export function buildWebhooksSection(): string {
  return `  // ── Webhooks ─────────────────────────────────────────────────────────────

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
            '<div class="muted" style="font-size:12px">Secret: <code>' + esc(h.secret) + '</code>' + (h.targetChannelId ? ' · 目标: ' + esc(h.targetChannelId) + '/' + esc(h.targetChatId || '') : '') + '</div></div>' +
            '<div style="display:flex;gap:6px"><button class="sm" data-hook-copy="' + esc(endpointUrl) + '">📋 复制 URL</button>' +
            '<button class="sm" data-hook-toggle="' + esc(h.id) + '" data-next="' + (!h.enabled) + '">' + (h.enabled ? '⏸️ 停用' : '▶️ 启用') + '</button>' +
            '<button class="sm danger" data-hook-del="' + esc(h.id) + '">🗑️ 删除</button></div></div>';
        }).join('')
      : '暂无 Webhook 触发器。';
    const runs = rRes.runs || [];
    $('hook-runs-list').innerHTML = runs.length
      ? runs.map((r) =>
          '<div class="row"><div style="flex:1"><div><span class="pill ' + (r.status === 'ok' ? 'ok' : r.status === 'suppressed' ? 'warn' : 'danger') + '">' + esc(r.status) + '</span> ' +
          '<strong>' + esc(r.hookId) + '</strong> · ' + esc(r.event) + ' · ' + esc(r.source) + '</div>' +
          '<div class="muted">' + esc(r.subject) + ' — ' + esc((r.error || r.summary || '').slice(0, 180)) + '</div></div>' +
          '<span class="muted" style="font-size:11px">' + esc(fmtTime(r.createdAt)) + '</span></div>'
        ).join('')
      : '暂无触发记录。';
  }`;
}
