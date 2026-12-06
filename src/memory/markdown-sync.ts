import { getBotPaths } from '../config/paths.js';
import { writeTextAtomic } from '../config/store.js';
import { BotRegistry } from '../bots/bot-registry.js';
import { GitVersioner } from '../bots/git-versioner.js';
import type { BotSqliteStore, MemoryNoteRecord } from './sqlite-store.js';

function renderNotesSection(
  header: string,
  emptyMsg: string,
  notes: MemoryNoteRecord[],
  maxChars: number,
): string {
  if (notes.length === 0) {
    return `${header}\n\n_${emptyMsg}_\n`;
  }

  const byCategory = new Map<string, MemoryNoteRecord[]>();
  for (const n of notes) {
    const arr = byCategory.get(n.category) ?? [];
    arr.push(n);
    byCategory.set(n.category, arr);
  }

  const lines: string[] = [header, ''];
  let totalLen = lines.join('\n').length;

  for (const [category, items] of byCategory) {
    const catHeader = `## ${category}`;
    if (totalLen + catHeader.length + 2 > maxChars) break;
    lines.push(catHeader);
    totalLen += catHeader.length + 1;

    for (const item of items) {
      const line = `- **${item.key}** *(salience: ${item.salience.toFixed(2)})*: ${item.content}`;
      if (totalLen + line.length + 2 > maxChars) {
        lines.push('\n_...additional lower-salience entries omitted (use `memory_search` to query)._');
        return `${lines.join('\n')}\n`;
      }
      lines.push(line);
      totalLen += line.length + 1;
    }
    lines.push('');
    totalLen += 1;
  }

  return `${lines.join('\n')}\n`;
}

export function syncBotMemoryMarkdown(
  botId: string,
  store: BotSqliteStore,
  options?: { customHome?: string; commitGit?: boolean; commitMessage?: string },
): { memoryChars: number; userChars: number } {
  const bot = new BotRegistry(options?.customHome).getBot(botId);
  const paths = getBotPaths(botId, options?.customHome);
  const maxChars = bot.evolution.memoryMaxChars;

  const memoryNotes = store.listMemoryNotes('memory');
  const userNotes = store.listMemoryNotes('user');

  const memoryContent = renderNotesSection(
    '# MEMORY',
    'No long-term memory notes recorded yet.',
    memoryNotes,
    maxChars,
  );
  const userContent = renderNotesSection(
    '# USER',
    'No user profile notes recorded yet.',
    userNotes,
    Math.max(2000, Math.floor(maxChars * 0.6)),
  );

  writeTextAtomic(paths.memoryFile, memoryContent);
  writeTextAtomic(paths.userFile, userContent);

  if (options?.commitGit) {
    new GitVersioner(botId, options?.customHome).snapshot(
      options.commitMessage ?? '[memory] Sync MEMORY.md and USER.md',
    );
  }

  return { memoryChars: memoryContent.length, userChars: userContent.length };
}
