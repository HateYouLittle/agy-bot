import { BotRegistry } from '../bots/bot-registry.js';

export function composeSystemPromptAppend(
  botId: string,
  options?: {
    customHome?: string;
    extraSection?: string;
  },
): string {
  const registry = new BotRegistry(options?.customHome);
  const bot = registry.getBot(botId);
  const { soul, user, memory } = registry.readIdentityFiles(botId);

  const boundedMemory =
    memory.length > bot.evolution.memoryMaxChars
      ? `${memory.slice(0, bot.evolution.memoryMaxChars)}\n\n[...MEMORY truncated to budget...]`
      : memory;

  const configuredLang = bot.evolution.language.trim();
  const languageDirective =
    configuredLang && configuredLang.toLowerCase() !== 'auto'
      ? `Write all memory notes, proposal rationales, descriptions, and skill/rule body content in ${configuredLang} (keeping slug names, keys, commands, and file paths in ASCII/original form).`
      : 'For memory notes, proposal rationales, descriptions, and skill/rule body content, follow any explicit language preference in USER.md; otherwise match the language the user uses in the conversation (keeping slug names, keys, commands, and file paths in ASCII/original form).';

  const hindsightHint = bot.hindsight.enabled
    ? `\n6. **Hindsight Semantic Graph Memory**: This bot is also connected to Hindsight knowledge-graph memory (bank \`${bot.hindsight.bankId}\`) via the \`hindsight\` MCP server${bot.hindsight.autoRecall ? ' with automatic per-turn recall' : ''}${bot.hindsight.autoRetain ? ' and automatic post-turn retention' : ''}. Use \`hindsight\` MCP \`recall\` / \`reflect\` for deep historical semantic or entity queries beyond the hot \`MEMORY.md\` summary.`
    : '';

  const sections = [
    `# Bot Identity (${bot.name} / ${bot.id})`,
    soul.trim(),
    '---',
    user.trim(),
    '---',
    boundedMemory.trim(),
    '---',
    `# Hermes Memory, Skills & Outbound Artifact Protocol
You have dedicated MCP tools under \`hermes-memory\` scoped exclusively to bot \`${bot.id}\`:
1. **Long-term Memory**: Use \`memory_upsert\` to store durable user preferences (\`scope="user"\`) or project/task facts (\`scope="memory"\`). Use \`memory_search\` or \`session_search\` when past context may help.
2. **Procedural Skills & Rules**: Use \`skill_list\` to inspect existing skills. When you discover a reusable multi-step workflow or hit and resolve a non-obvious pitfall, propose a skill via \`skill_propose_create\` / \`skill_propose_patch\` or rule via \`rule_propose_update\`.
3. **Adaptive Output Language**: ${languageDirective}
4. **Sending Files to Chat**: NEVER assume mentioning a file path in text will send the file to the user. To deliver a generated file or image back to the IM chat, explicitly call \`artifact_send(filePath, caption?)\`.
5. **Persistent Bot Settings**: Users can persistently configure this bot's default model, thinking level, execution mode, and tool approval policy (\`smart\` / \`turbo\` / \`strict\`) via IM slash commands (\`/m\`, \`/model\`, \`/effort\`, \`/permission\`, \`/approval\`, \`/turbo\`, \`/smart\`) or host CLI \`agy-bot bot set ${bot.id}\`. Any change made through those commands persists across \`/new\` sessions.${hindsightHint}`,
  ];

  if (bot.delegation.enabled && bot.delegation.allowedTargets.length > 0) {
    const targetLines = bot.delegation.allowedTargets.map((targetId) => {
      try {
        const target = registry.getBot(targetId);
        const desc = target.description?.trim() ? ` — ${target.description.trim()}` : '';
        return `- \`${target.id}\` (${target.name})${desc}`;
      } catch {
        return `- \`${targetId}\``;
      }
    });
    sections.push(
      '---',
      `# Multi-Bot Collaboration & Delegation Protocol
You may delegate scoped subtasks to the following explicitly allowlisted bots via MCP tools:
${targetLines.join('\n')}

- **Tools**: \`bot_list\` (inspect target status), \`bot_delegate\` (run a task on an allowed target), \`bot_task_status\` (poll async task progress), \`bot_task_cancel\` (cancel an active async task).
- **Sync vs Async**: Use \`mode="sync"\` for quick tasks (seconds to a couple of minutes) where you need the result directly in this turn. Use \`mode="async"\` for long-running tasks and immediately report the returned \`taskId\` to the user so this chat stays responsive. Pass \`sessionId\` or \`continueLatest: true\` to follow up with the same target bot.
- **Strict Isolation**: Each bot maintains its own isolated workspace, memory, rules, and skills. Only your explicit task brief and the target's structured result cross bot boundaries. Targets outside the allowlist above are blocked (fail-closed).`,
    );
  }

  if (options?.extraSection?.trim()) {
    sections.push('---', options.extraSection.trim());
  }

  return sections.filter(Boolean).join('\n\n');
}
