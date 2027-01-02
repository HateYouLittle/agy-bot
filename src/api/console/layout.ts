/**
 * Web Console 2.0 document shell, sidebar, topbar, and tab panel assembly.
 */

import { renderClientScript } from './client-script.js';
import {
  DEFAULT_CONSOLE_TABS,
  escapeHtml,
  renderConsoleModals,
  type ConsoleTabDefinition,
} from './sections.js';
import { renderConsoleStyles } from './styles.js';

export interface ConsoleLayoutOptions {
  /** Override or extend the registered tab list (Wave 2/3 extensibility). */
  tabs?: readonly ConsoleTabDefinition[];
  /** Override the HTML <title>. */
  title?: string;
  /** Optional extra markup inserted inside <head>. */
  extraHeadHtml?: string;
  /** Optional extra modal markup inserted alongside built-in modals. */
  extraModalsHtml?: string;
  /** Optional extra JS executed inside the client console closure (e.g. Wave 2/3 tab loaders). */
  extraScript?: string;
}

export function renderSidebar(tabs: readonly ConsoleTabDefinition[]): string {
  const navButtons = tabs
    .map((tab, idx) => {
      const activeCls = idx === 0 ? ' class="active"' : '';
      const badge = tab.badgeId
        ? `<span id="${escapeHtml(tab.badgeId)}" class="nav-badge hidden">0</span>`
        : '';
      return `      <button${activeCls} data-tab="${escapeHtml(tab.id)}"><span class="nav-left">${escapeHtml(tab.label)}</span>${badge}</button>`;
    })
    .join('\n');

  return `  <aside class="sidebar" id="sidebar">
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
${navButtons}
    </nav>
    <div class="sidebar-footer">
      <span id="sse-pill" class="pill warn" style="justify-content:center">SSE 未连接</span>
      <div style="display:flex;gap:6px">
        <button id="theme-btn" class="sm" style="flex:1" title="切换深浅主题">🌓 主题</button>
        <button id="logout-btn" class="sm danger" style="flex:1">退出</button>
      </div>
    </div>
  </aside>`;
}

export function renderTopbar(initialTitle: string): string {
  return `    <header class="topbar">
      <div class="topbar-left">
        <button class="sm mobile-menu-btn" id="mobile-menu-btn">☰</button>
        <span class="topbar-title" id="page-title">${escapeHtml(initialTitle)}</span>
      </div>
      <div class="toolbar">
        <div class="watchdog-wrap">
          <button class="sm pill ok watchdog-btn" id="watchdog-pill" type="button" title="Watchdog 健康状态">🩺 健康</button>
          <div id="watchdog-popover" class="watchdog-popover hidden"></div>
        </div>
        <button class="sm warn" id="safe-drain-btn" type="button">🛡️ 安全排空</button>
        <button class="sm" id="reload-channels-btn">🔄 热重载渠道</button>
        <button class="sm primary" id="refresh-current-btn">↻ 刷新当前页</button>
      </div>
    </header>`;
}

function renderTabPanels(tabs: readonly ConsoleTabDefinition[]): string {
  return tabs
    .map((tab, idx) => {
      const hiddenCls = idx === 0 ? '' : ' class="hidden"';
      return `      <!-- TAB ${idx + 1}: ${escapeHtml(tab.id.toUpperCase())} -->
      <section id="tab-${escapeHtml(tab.id)}"${hiddenCls}>
        ${tab.renderPanel()}
      </section>`;
    })
    .join('\n\n');
}

export function renderConsoleLayout(options: ConsoleLayoutOptions = {}): string {
  const tabs = options.tabs && options.tabs.length > 0 ? options.tabs : DEFAULT_CONSOLE_TABS;
  const title = options.title ?? 'agy-bot Console 2.0';
  const initialPageTitle = tabs[0]?.pageTitle ?? title;
  const extraHead = options.extraHeadHtml ? `\n${options.extraHeadHtml}` : '';
  const clientScript = renderClientScript({
    tabs,
    extraScript: options.extraScript,
  });

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(title)}</title>
${renderConsoleStyles()}${extraHead}
</head>
<body>

${renderConsoleModals(options.extraModalsHtml)}

<div class="app-shell">
${renderSidebar(tabs)}

  <div class="workspace">
${renderTopbar(initialPageTitle)}

    <main class="content">
${renderTabPanels(tabs)}
    </main>
  </div>
</div>

<div id="toast" class="hidden"></div>

<script>
${clientScript}
</script>
</body>
</html>`;
}
