import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CONSOLE_TABS,
  escapeHtml,
  renderDashboardHtml,
  type ConsoleTabDefinition,
} from '../../src/api/dashboard-html.js';
import { renderClientScript, serializeForInlineScript } from '../../src/api/console/client-script.js';
import { renderConsoleLayout } from '../../src/api/console/layout.js';
import { renderConsoleStyles } from '../../src/api/console/styles.js';

function extractInlineScript(html: string): string {
  const matches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  expect(matches).toHaveLength(1);
  return matches[0][1];
}

describe('Modular Web Console 2.0 (src/api/console/)', () => {
  it('renders complete HTML shell matching all default registered tabs and modals', () => {
    const html = renderDashboardHtml();
    expect(html.startsWith('<!DOCTYPE html>')).toBe(true);
    expect(html).toContain('<style>');
    expect(html).toContain('</style>');
    expect(html).toContain('id="auth-overlay"');
    expect(html).toContain('id="note-modal"');
    expect(html).toContain('id="cron-modal"');
    expect(html).toContain('id="toast"');
    expect(html).toContain('id="sidebar"');
    expect(html).toContain('id="nav-tabs"');

    // Every registered tab has a matching nav button and content section
    for (const [idx, tab] of DEFAULT_CONSOLE_TABS.entries()) {
      expect(html).toContain(`data-tab="${tab.id}"`);
      if (idx === 0) {
        expect(html).toContain(`<section id="tab-${tab.id}">`);
      } else {
        expect(html).toContain(`<section id="tab-${tab.id}" class="hidden">`);
      }
      if (tab.badgeId) {
        expect(html).toContain(`id="${tab.badgeId}"`);
      }
    }

    // Core feature hooks remain intact
    expect(html).toContain('memory-sort-select');
    expect(html).toContain('hmac-v2');
    expect(html).toContain('/api/v1/logs');
    expect(html).toContain('/memory/compact');
    expect(html).toContain('history.replaceState');
    expect(html).not.toContain('EventSource(');
    expect(html).toContain("accept: 'text/event-stream'");
  });

  it('produces syntactically valid JS checked by both new Function and vm.Script', () => {
    const html = renderDashboardHtml();
    const script = extractInlineScript(html);

    expect(() => new Function(script)).not.toThrow();
    expect(() => new vm.Script(script, { filename: 'console-inline.js' })).not.toThrow();

    // Ensure template literal escaping kept valid JS escape sequences
    expect(script).toContain("dataLines.join('\\n')");
    expect(script).toContain("buf.indexOf('\\n')");
    expect(script).toContain('.replace(/\\r$/, \'\')');
    expect(script).toContain(".split('\\n')");
    expect(script).not.toContain("join('\\\\n')");
  });

  it('keeps modular helpers independently renderable', () => {
    const styles = renderConsoleStyles();
    expect(styles).toContain(':root');
    expect(styles).toContain('[data-theme="light"]');
    expect(styles).toContain('.log-terminal');

    const script = renderClientScript();
    expect(() => new Function(script)).not.toThrow();

    expect(renderConsoleLayout()).toBe(renderDashboardHtml());
  });

  it('escapes HTML entities and inline-script JSON safely against XSS', () => {
    expect(escapeHtml(`<script>alert("x"&'y')</script>`)).toBe(
      '&lt;script&gt;alert(&quot;x&quot;&amp;&#39;y&#39;)&lt;/script&gt;',
    );
    expect(escapeHtml(null)).toBe('');
    expect(escapeHtml(undefined)).toBe('');
    expect(escapeHtml(42)).toBe('42');

    const serialized = serializeForInlineScript({
      title: '</script><script>alert(1)&</script>',
      sep: '\u2028\u2029',
    });
    expect(serialized).not.toContain('</script>');
    expect(serialized).not.toContain('<');
    expect(serialized).not.toContain('>');
    expect(serialized).not.toContain('&');
    expect(serialized).toContain('\\u003c/script\\u003e');
    expect(serialized).toContain('\\u2028\\u2029');
    expect(JSON.parse(serialized)).toEqual({
      title: '</script><script>alert(1)&</script>',
      sep: '\u2028\u2029',
    });
  });

  it('supports Wave 2/3 tab, modal, and script extensions safely', () => {
    const customTab: ConsoleTabDefinition = {
      id: 'tasks',
      label: 'Tasks <Fallback>',
      pageTitle: 'Tasks & "Watchdog"',
      badgeId: 'tasks-badge',
      renderPanel: () => '<div id="tasks-panel">ready</div>',
    };

    const html = renderDashboardHtml({
      tabs: [...DEFAULT_CONSOLE_TABS, customTab],
      extraModalsHtml: '<div id="drain-modal" class="hidden"></div>',
      extraScript: "tabLoaders.tasks = async () => { const el = $('tasks-panel'); if (el) el.dataset.ok = '1'; };",
    });

    // Label & pageTitle are escaped in HTML, and tab metadata is serialized safely in JS
    expect(html).toContain('Tasks &lt;Fallback&gt;');
    expect(html).not.toContain('Tasks <Fallback>');
    expect(html).toContain('id="tasks-badge"');
    expect(html).toContain('<section id="tab-tasks" class="hidden">');
    expect(html).toContain('id="tasks-panel"');
    expect(html).toContain('id="drain-modal"');

    const script = extractInlineScript(html);
    expect(script).toContain('"tasks"');
    expect(script).toContain('tabLoaders.tasks =');
    expect(() => new Function(script)).not.toThrow();
    expect(() => new vm.Script(script, { filename: 'console-extended.js' })).not.toThrow();
  });

  it('executes client esc() helper safely inside an isolated VM context', () => {
    const script = renderClientScript();
    const escMatch = /const esc = \(s\) => ([^\n]+);/.exec(script);
    expect(escMatch).toBeTruthy();

    const escFn = vm.runInNewContext(`(s) => ${escMatch![1]}`) as (s: unknown) => string;
    expect(escFn(`<img src=x onerror="alert('xss')"> & ok`)).toBe(
      '&lt;img src=x onerror=&quot;alert(&#39;xss&#39;)&quot;&gt; &amp; ok',
    );
    expect(escFn(null)).toBe('');
  });
});
