/**
 * Web Console 2.0 HTML sections, tab registry, and modals.
 * Structured around ConsoleTabDefinition so Wave 2 (Tasks/Fallback/Watchdog/Drain)
 * and Wave 3 (Delegation) panels can register cleanly without modifying the shell.
 */

export interface ConsoleTabDefinition {
  /** Stable tab ID used in data-tab attributes and #tab-<id> section IDs. */
  id: string;
  /** Sidebar navigation label (plain text; escaped on render). */
  label: string;
  /** Topbar page title shown when this tab is active (plain text; escaped on render). */
  pageTitle: string;
  /** Optional nav badge element ID (e.g. 'pending-badge'). */
  badgeId?: string;
  /** Renders the inner HTML of the tab panel <section>. */
  renderPanel: () => string;
}

/** Escape untrusted text for safe insertion into HTML text nodes and attributes. */
export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function renderAuthOverlay(): string {
  return `<div id="auth-overlay" class="modal-backdrop">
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
</div>`;
}

export function renderNoteModal(): string {
  return `<!-- Memory Note Modal -->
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
</div>`;
}

export function renderCronModal(): string {
  return `<!-- Cron Edit Modal -->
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
      <div class="field"><label>执行模式</label>
        <select id="edit-cron-exec-mode">
          <option value="acp">acp (复用 ACP 会话)</option>
          <option value="headless">headless (独立 CLI)</option>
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
</div>`;
}

export function renderDrainModal(): string {
  return `<!-- Safe Drain Modal -->
<div id="drain-modal" class="modal-backdrop hidden">
  <div class="modal-box" style="max-width:460px">
    <div class="modal-header">
      <h3>🛡️ 安全排空网关 (Safe Drain)</h3>
      <button class="sm" id="drain-modal-close">✕</button>
    </div>
    <p class="muted" style="margin-top:0">排空期间网关将拒绝新的入站任务，并等待正在进行的回复、Webhook 和后台任务安全收尾。</p>
    <div class="form-grid">
      <div class="field">
        <label for="drain-timeout-sec">排空超时 (秒)</label>
        <input id="drain-timeout-sec" type="number" min="1" max="300" value="30" />
      </div>
    </div>
    <div style="margin-bottom:12px">
      <label class="checkbox-row"><input type="checkbox" id="drain-shutdown-chk" /> 排空完成后触发优雅关闭 (shutdown)</label>
    </div>
    <div id="drain-modal-result" class="hidden" style="margin-bottom:12px;padding:10px;border:1px solid var(--border-strong);border-radius:8px;background:var(--card-alt)"></div>
    <div style="display:flex;justify-content:flex-end;gap:8px">
      <button id="drain-modal-cancel">取消</button>
      <button class="warn" id="drain-modal-confirm">确认开始排空</button>
    </div>
  </div>
</div>`;
}

export function renderConsoleModals(extraModalsHtml = ''): string {
  return [
    renderAuthOverlay(),
    renderNoteModal(),
    renderCronModal(),
    renderDrainModal(),
    extraModalsHtml,
  ]
    .filter(Boolean)
    .join('\n\n');
}

export function renderOverviewSection(): string {
  return `<div class="kpi-grid">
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
                <option value="max">max</option>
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
          <h3>模型回退与入口路由 (Model Fallback &amp; Entrypoint Routing) <button class="sm primary" id="save-routing-btn">💾 保存路由策略</button></h3>
          <div class="form-grid">
            <div class="field" style="grid-column:span 2"><label>回退模型链 (fallbackModels, 逗号分隔)</label><input id="fb-models" placeholder="如 gemini-helium-medium, gemini-4-neon-low" /></div>
            <div class="field"><label>低额度触发阈值 (%)</label><input id="fb-quota-pct" type="number" min="0" max="95" value="5" /></div>
            <div class="field"><label>ACP 空闲回收 (分钟)</label><input id="cfg-idle-timeout-min" type="number" min="1" max="1440" value="30" /></div>
          </div>
          <div style="display:flex;flex-wrap:wrap;gap:16px;align-items:center;margin-bottom:12px">
            <label class="checkbox-row"><input type="checkbox" id="fb-auto-enabled" /> 启用自动回退 (autoFallback.enabled)</label>
            <label class="checkbox-row"><input type="checkbox" id="fb-notify" /> 发生回退时提示 (notifyOnFallback)</label>
          </div>
          <div class="form-grid">
            <div class="field"><label>对话入口模型 (chat)</label><input id="rt-chat-model" placeholder="留空使用默认模型" /></div>
            <div class="field"><label>定时任务模型 (cron)</label><input id="rt-cron-model" placeholder="留空使用默认模型" /></div>
            <div class="field"><label>Webhook 模型 (webhook)</label><input id="rt-webhook-model" placeholder="留空使用默认模型" /></div>
            <div class="field"><label>委派任务模型 (delegation)</label><input id="rt-delegation-model" placeholder="留空使用默认模型" /></div>
          </div>
        </div>

        <div class="card">
          <h3>最近实时事件 <button class="sm" id="goto-logs-btn">查看完整日志 →</button></h3>
          <div id="overview-events" class="muted">等待事件...</div>
        </div>`;
}

export function renderIdentitySection(): string {
  return `<div class="card">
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
        </div>`;
}

export function renderCronSection(): string {
  return `<div class="card">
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
            <div class="field"><label>执行模式</label>
              <select id="cron-exec-mode">
                <option value="acp">acp (复用 ACP 会话)</option>
                <option value="headless">headless (独立 CLI)</option>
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
        </div>`;
}

export function renderEvolutionSection(): string {
  return `<div class="card">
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
        </div>`;
}

export function renderWebhooksSection(): string {
  return `<div class="card">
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
        </div>`;
}

export function renderTasksSection(): string {
  return `<div class="card">
          <h3>
            <span>任务账本 (Task Ledger)</span>
            <span style="display:flex;flex-wrap:wrap;gap:8px;align-items:center">
              <div class="chips" id="tasks-active-chips">
                <span class="chip active" data-active="all">全部</span>
                <span class="chip" data-active="active">仅进行中</span>
              </div>
              <select id="tasks-kind-select" style="width:auto">
                <option value="all">全部类型</option>
                <option value="im_turn">im_turn</option>
                <option value="cron">cron</option>
                <option value="webhook">webhook</option>
                <option value="delegation">delegation</option>
              </select>
              <select id="tasks-limit-select" style="width:auto">
                <option value="30">最近 30 条</option>
                <option value="50" selected>最近 50 条</option>
                <option value="100">最近 100 条</option>
              </select>
              <button class="sm" id="refresh-tasks-btn">↻ 刷新</button>
            </span>
          </h3>
          <div id="tasks-summary-bar" class="muted" style="margin-bottom:8px">加载中...</div>
          <div id="tasks-list" class="muted">加载中...</div>
        </div>`;
}

export function renderDelegationSection(): string {
  return `<div class="card">
          <h3><span>多 Bot 协作拓扑 (Allowlist Edges)</span><button class="sm" id="refresh-del-btn">↻ 刷新</button></h3>
          <div id="del-graph-edges" class="muted">加载中...</div>
        </div>
        <div class="card">
          <h3>当前 Bot 委派策略配置 <button class="sm primary" id="save-del-cfg-btn">💾 保存委派配置</button></h3>
          <div style="margin-bottom:8px"><label class="checkbox-row"><input type="checkbox" id="del-enabled" /> 启用协作委派 (delegation.enabled)</label></div>
          <div class="field"><label>允许委派的目标 Bot (allowedTargets)</label><div id="del-targets-box" class="targets-grid muted">加载中...</div></div>
          <div class="form-grid">
            <div class="field"><label>最大深度 (maxDepth)</label><input id="del-max-depth" type="number" min="1" max="10" value="2" /></div>
            <div class="field"><label>并发出站 (maxConcurrentOutgoing)</label><input id="del-max-out" type="number" min="1" max="20" value="3" /></div>
            <div class="field"><label>并发入站 (maxConcurrentIncoming)</label><input id="del-max-in" type="number" min="1" max="20" value="2" /></div>
            <div class="field"><label>同步超时秒 (defaultSyncTimeoutSec)</label><input id="del-sync-timeout" type="number" min="5" max="3600" value="300" /></div>
            <div class="field"><label>异步超时秒 (defaultAsyncTimeoutSec)</label><input id="del-async-timeout" type="number" min="10" max="86400" value="1800" /></div>
          </div>
        </div>
        <div class="card">
          <h3>快速委派执行器 (Quick Delegate)</h3>
          <div class="form-grid">
            <div class="field"><label>目标 Bot</label><select id="qdel-target"></select></div>
            <div class="field"><label>执行模式</label><select id="qdel-mode"><option value="sync">sync (同步等待)</option><option value="async">async (后台异步)</option></select></div>
            <div class="field" style="display:flex;align-items:flex-end"><label class="checkbox-row"><input type="checkbox" id="qdel-continue" /> 续接最近会话 (continueLatest)</label></div>
          </div>
          <div class="field" style="margin-bottom:10px"><label>委派任务描述</label><textarea id="qdel-task" rows="3" placeholder="输入希望目标 Bot 执行的任务..."></textarea></div>
          <button class="primary" id="qdel-run-btn">🚀 发起委派</button>
          <div id="qdel-result" class="qdel-result hidden"></div>
        </div>
        <div class="grid">
          <div class="card"><h3>活跃委派任务 (Active Delegations)</h3><div id="del-active-list" class="muted">加载中...</div></div>
          <div class="card"><h3>挂起审批 / 提问 (Pending Interactions)</h3><div id="del-interactions-list" class="muted">加载中...</div></div>
        </div>`;
}

export function renderLogsSection(): string {
  return `<div class="card">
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
        </div>`;
}

/**
 * Default Web Console 2.0 tabs.
 * Future Wave 2/3 panels can be appended via ConsoleLayoutOptions.tabs without editing layout.ts.
 */
export const DEFAULT_CONSOLE_TABS: readonly ConsoleTabDefinition[] = [
  { id: 'overview', label: '📊 总览 & 额度', pageTitle: '总览 & 额度', renderPanel: renderOverviewSection },
  { id: 'tasks', label: '📋 任务账本', pageTitle: '任务账本 & 执行追踪', badgeId: 'tasks-active-badge', renderPanel: renderTasksSection },
  { id: 'delegation', label: '🤝 协作委派', pageTitle: '协作委派 & 多 Bot 拓扑', badgeId: 'delegation-active-badge', renderPanel: renderDelegationSection },
  { id: 'identity', label: '🧠 记忆 & 人设', pageTitle: '记忆 & 人设治理', renderPanel: renderIdentitySection },
  { id: 'cron', label: '⏰ 定时 & 预警', pageTitle: '定时任务 & 额度预警', renderPanel: renderCronSection },
  { id: 'evolution', label: '🧬 进化 & 技能', pageTitle: '自进化提案 & 技能审计', badgeId: 'pending-badge', renderPanel: renderEvolutionSection },
  { id: 'webhooks', label: '🪝 Webhooks', pageTitle: 'Webhooks 触发器', renderPanel: renderWebhooksSection },
  { id: 'logs', label: '📜 实时日志', pageTitle: '实时日志 & 事件流', renderPanel: renderLogsSection },
];
