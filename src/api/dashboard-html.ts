/**
 * Thin facade over the modular Web Console 2.0 renderer under src/api/console/.
 */

import { renderConsoleLayout, type ConsoleLayoutOptions } from './console/layout.js';

export type { ConsoleLayoutOptions } from './console/layout.js';
export {
  DEFAULT_CONSOLE_TABS,
  escapeHtml,
  type ConsoleTabDefinition,
} from './console/sections.js';

export function renderDashboardHtml(options?: ConsoleLayoutOptions): string {
  return renderConsoleLayout(options);
}
