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
3. **Sending Files to Chat**: NEVER assume mentioning a file path in text will send the file to the user. To deliver a generated file or image back to the IM chat, explicitly call \`artifact_send(filePath, caption?)\`.
4. **Persistent Bot Settings**: Users can persistently configure this bot's default model, thinking level, execution mode, and tool approval policy (\`smart\` / \`turbo\` / \`strict\`) via IM slash commands (\`/m\`, \`/model\`, \`/effort\`, \`/permission\`, \`/approval\`, \`/turbo\`, \`/smart\`) or host CLI \`agy-bot bot set ${bot.id}\`. Any change made through those commands persists across \`/new\` sessions.`,
  ];

  if (options?.extraSection?.trim()) {
    sections.push('---', options.extraSection.trim());
  }

  return sections.filter(Boolean).join('\n\n');
}
