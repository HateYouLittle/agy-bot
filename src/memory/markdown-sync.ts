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

  // Prioritize highest-salience entries across ALL categories before grouping by category,
  // so low-salience entries in one category cannot crowd out high-salience entries in another.
  const omittedNotice =
    '_...additional lower-salience entries omitted (use `memory_search` to query)._';
  const ranked = [...notes].sort((a, b) => b.salience - a.salience || b.updatedAt - a.updatedAt);
  const selectedByCategory = new Map<string, MemoryNoteRecord[]>();
  const baseOverhead = header.length + 3; // `${header}\n\n` + trailing `\n`
  const reservedOmittedChars = omittedNotice.length + 1;
  let usedChars = baseOverhead;
  let omitted = false;

  for (let i = 0; i < ranked.length; i += 1) {
    const note = ranked[i];
    const line = `- **${note.key}** *(salience: ${note.salience.toFixed(2)})*: ${note.content}`;
    const existingGroup = selectedByCategory.get(note.category);
    const categoryOverhead = existingGroup ? 0 : `## ${note.category}\n`.length + 1;
    const needed = categoryOverhead + line.length + 1;
    const hasMoreAfter = i < ranked.length - 1;
    const reserve = omitted || hasMoreAfter ? reservedOmittedChars : 0;
    if (usedChars + needed + reserve > maxChars) {
      omitted = true;
      continue;
    }
    if (existingGroup) {
      existingGroup.push(note);
    } else {
      selectedByCategory.set(note.category, [note]);
    }
    usedChars += needed;
  }

  const lines: string[] = [header, ''];
  for (const [category, items] of selectedByCategory) {
    lines.push(`## ${category}`);
    for (const item of items) {
      lines.push(`- **${item.key}** *(salience: ${item.salience.toFixed(2)})*: ${item.content}`);
    }
    lines.push('');
  }

  if (omitted) {
    lines.push(omittedNotice);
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
