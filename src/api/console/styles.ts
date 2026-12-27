/**
 * Web Console 2.0 stylesheet module.
 * Zero-build CSS custom properties for dark/light themes, layout, cards, logs, and modals.
 */

export const CONSOLE_STYLES = `  :root {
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
  .watchdog-wrap { position: relative; display: inline-flex; align-items: center; }
  button.watchdog-btn {
    border-radius: 999px;
    padding: 4px 10px;
    font-size: 12px;
    font-weight: 600;
  }
  .watchdog-popover {
    position: absolute;
    top: calc(100% + 8px);
    right: 0;
    width: min(390px, 88vw);
    max-height: 70vh;
    overflow-y: auto;
    background: var(--card);
    border: 1px solid var(--border-strong);
    border-radius: 12px;
    padding: 12px 14px;
    box-shadow: var(--shadow);
    z-index: 60;
  }
  .watchdog-finding {
    padding: 8px 0;
    border-bottom: 1px solid var(--border);
    font-size: 12.5px;
  }
  .watchdog-finding:last-child { border-bottom: none; }
  .task-models {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    align-items: center;
    margin-top: 4px;
  }
  .task-fallback-badge {
    font-size: 11px;
    padding: 1px 7px;
    border-radius: 999px;
    background: var(--warn-soft);
    color: var(--warn);
    border: 1px solid rgba(245, 158, 11, 0.35);
  }
  .edge-list { display: flex; flex-wrap: wrap; gap: 8px; }
  .edge-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 4px 10px;
    border-radius: 999px;
    border: 1px solid rgba(56, 189, 248, 0.35);
    background: var(--accent-soft);
    color: var(--text);
    font-family: var(--mono);
    font-size: 12px;
  }
  .edge-arrow { color: var(--accent); font-weight: 700; }
  .targets-grid { display: flex; flex-wrap: wrap; gap: 10px 16px; padding: 8px 0 12px; }
  .qdel-result {
    margin-top: 10px;
    padding: 10px 12px;
    border: 1px solid var(--border-strong);
    border-radius: 8px;
    background: var(--card-alt);
  }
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
  }`;

export function renderConsoleStyles(): string {
  return `<style>\n${CONSOLE_STYLES}\n</style>`;
}
