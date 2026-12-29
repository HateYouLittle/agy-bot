import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { BotRegistry } from '../bots/bot-registry.js';
import { getBotPaths } from '../config/paths.js';
import { BotIdSchema } from '../config/schema.js';
import { buildSkillMarkdown, ProposalManager } from '../evolution/proposal-manager.js';
import { syncBotMemoryMarkdown } from '../memory/markdown-sync.js';
import { BotSqliteStore } from '../memory/sqlite-store.js';

function parseCliArgs(argv: string[]): { botId: string; customHome?: string } {
  let botId = process.env.AGY_BOT_ID ?? '';
  let customHome = process.env.AGY_BOT_HOME;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--bot-id' && argv[i + 1]) {
      botId = argv[i + 1];
      i += 1;
    } else if (argv[i] === '--home' && argv[i + 1]) {
      customHome = argv[i + 1];
      i += 1;
    }
  }
  if (!botId) {
    throw new Error('hermes-mcp-server requires --bot-id or AGY_BOT_ID');
  }
  BotIdSchema.parse(botId);
  return { botId, customHome };
}

export function validateArtifactPath(
  botId: string,
  filePath: string,
  customHome?: string,
): string {
  const bot = new BotRegistry(customHome).getBot(botId);
  const paths = getBotPaths(botId, customHome);
  const resolved = resolve(paths.workspaceDir, filePath);
  const allowedLogicalRoots = [paths.workspaceDir, ...bot.runtime.extraDirs].map((d) => resolve(d));
  const isInsideRoot = (root: string, target: string): boolean => {
    const rel = relative(root, target);
    return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
  };
  const insideLogical = allowedLogicalRoots.some((root) => isInsideRoot(root, resolved));
  if (!insideLogical) {
    throw new Error(
      `Security check failed: "${filePath}" is outside bot "${botId}" workspace and extraDirs`,
    );
  }
  if (!existsSync(resolved)) {
    throw new Error(`Artifact file does not exist: ${resolved}`);
  }
  const realFile = realpathSync(resolved);
  if (!statSync(realFile).isFile()) {
    throw new Error(`Artifact path must be a regular file: ${filePath}`);
  }
  const allowedRealRoots = allowedLogicalRoots
    .filter((d) => existsSync(d))
    .map((d) => realpathSync(d));

  const isInside = allowedRealRoots.some((root) => isInsideRoot(root, realFile));
  if (!isInside) {
    throw new Error(
      `Security check failed: "${filePath}" resolves via symlink outside bot "${botId}" workspace`,
    );
  }
  return realFile;
}

async function notifyControlPlane(
  endpoint: string,
  payload: Record<string, unknown>,
): Promise<void> {
  const baseUrl = process.env.AGY_BOT_CONTROL_URL;
  const token = process.env.AGY_BOT_CONTROL_TOKEN;
  if (!baseUrl || !token) return;
  try {
    const resp = await fetch(`${baseUrl}${endpoint}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(5000),
    });
    await resp.body?.cancel().catch(() => undefined);
  } catch {
    // Non-fatal: SQLite state still holds the record
  }
}

export function createHermesMcpServer(botId: string, customHome?: string): McpServer {
  BotIdSchema.parse(botId);
  const server = new McpServer({
    name: `hermes-memory-${botId}`,
    version: '0.1.0',
  });

  const store = BotSqliteStore.forBot(botId, customHome);
  const proposalManager = new ProposalManager(customHome);
  const chatKey = process.env.AGY_BOT_CHAT_KEY ?? null;

  let storeClosed = false;
  const closeStoreOnce = () => {
    if (storeClosed) return;
    storeClosed = true;
    try {
      store.close();
    } catch {
      // ignore close errors during shutdown
    }
  };

  const originalClose = server.close.bind(server);
  server.close = async () => {
    try {
      await originalClose();
    } finally {
      closeStoreOnce();
    }
  };

  server.tool(
    'memory_read',
    'Read durable long-term memory notes or user profile notes for this bot.',
    {
      scope: z.enum(['memory', 'user', 'all']).default('all'),
    },
    async ({ scope }) => {
      const notes =
        scope === 'all' ? store.listMemoryNotes() : store.listMemoryNotes(scope);
      return {
        content: [{ type: 'text', text: JSON.stringify(notes, null, 2) }],
      };
    },
  );

  server.tool(
    'memory_upsert',
    'Create or update a durable memory note (scope="memory") or user preference (scope="user"). Automatically syncs MEMORY.md / USER.md.',
    {
      scope: z.enum(['memory', 'user']).default('memory'),
      category: z.string().default('general'),
      key: z.string().min(1),
      content: z.string().min(1),
      salience: z.number().min(0).max(1).default(0.7),
    },
    async ({ scope, category, key, content, salience }) => {
      const note = store.upsertMemoryNote({ scope, category, key, content, salience });
      const syncResult = syncBotMemoryMarkdown(botId, store, {
        customHome,
        commitGit: true,
        commitMessage: `[memory] Upsert ${scope}/${key}`,
      });
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ saved: note, synced: syncResult }, null, 2),
          },
        ],
      };
    },
  );

  server.tool(
    'memory_delete',
    'Delete a memory note by id or key, optionally scoped to "memory" or "user".',
    {
      idOrKey: z.string().min(1),
      scope: z.enum(['memory', 'user']).optional(),
    },
    async ({ idOrKey, scope }) => {
      const deleted = store.deleteMemoryNote(idOrKey, scope);
      if (deleted) {
        syncBotMemoryMarkdown(botId, store, {
          customHome,
          commitGit: true,
          commitMessage: `[memory] Delete ${scope ? `${scope}/` : ''}${idOrKey}`,
        });
      }
      return {
        content: [{ type: 'text', text: JSON.stringify({ deleted }) }],
      };
    },
  );

  server.tool(
    'memory_search',
    'Search this bot’s memory notes by keyword.',
    {
      query: z.string().min(1),
      limit: z.number().int().min(1).max(30).default(10),
    },
    async ({ query, limit }) => {
      const hits = store.searchMemoryNotes(query, limit);
      return {
        content: [{ type: 'text', text: JSON.stringify(hits, null, 2) }],
      };
    },
  );

  server.tool(
    'session_search',
    'Full-text search across this bot’s past conversation transcripts (SQLite FTS5).',
    {
      query: z.string().min(1),
      limit: z.number().int().min(1).max(20).default(8),
    },
    async ({ query, limit }) => {
      const rows = store.searchMessages(query, limit);
      return {
        content: [{ type: 'text', text: JSON.stringify(rows, null, 2) }],
      };
    },
  );

  server.tool(
    'skill_list',
    'List private/evolved skills and mounted shared skills available to this bot.',
    {},
    async () => {
      const bot = new BotRegistry(customHome).getBot(botId);
      const paths = getBotPaths(botId, customHome);
      const privateSkills = existsSync(paths.skillsDir)
        ? readdirSync(paths.skillsDir, { withFileTypes: true })
            .filter((d) => d.isDirectory() && existsSync(`${paths.skillsDir}/${d.name}/SKILL.md`))
            .map((d) => d.name)
        : [];
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                botId,
                privateSkills,
                mountedSharedSkills: bot.isolation.mountedSharedSkills,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.tool(
    'skill_propose_create',
    'Propose creating a new reusable SKILL.md for this bot (approval-gated or auto-applied per bot governance policy).',
    {
      name: z.string().min(1),
      description: z.string().min(1),
      content: z.string().min(1),
      rationale: z.string().min(1),
    },
    async ({ name, description, content, rationale }) => {
      const fullContent = buildSkillMarkdown(name, description, content);
      const res = proposalManager.createOrApplyProposal({
        botId,
        targetType: 'skill_create',
        targetName: name,
        rationale,
        fullContent,
        notifyChatKey: chatKey,
        store,
      });
      if (!res.autoApplied && res.proposal) {
        await notifyControlPlane('/api/v1/internal/notify-proposal', {
          botId,
          proposalId: res.proposal.id,
          chatKey,
        });
      }
      return {
        content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
      };
    },
  );

  server.tool(
    'skill_propose_patch',
    'Propose updating an existing SKILL.md for this bot.',
    {
      name: z.string().min(1),
      content: z.string().min(1),
      rationale: z.string().min(1),
    },
    async ({ name, content, rationale }) => {
      const res = proposalManager.createOrApplyProposal({
        botId,
        targetType: 'skill_patch',
        targetName: name,
        rationale,
        fullContent: content,
        notifyChatKey: chatKey,
        store,
      });
      if (!res.autoApplied && res.proposal) {
        await notifyControlPlane('/api/v1/internal/notify-proposal', {
          botId,
          proposalId: res.proposal.id,
          chatKey,
        });
      }
      return {
        content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
      };
    },
  );

  server.tool(
    'rule_propose_update',
    'Propose creating or updating a behavioral rule markdown file under this bot’s .agents/rules/.',
    {
      name: z.string().min(1),
      content: z.string().min(1),
      rationale: z.string().min(1),
    },
    async ({ name, content, rationale }) => {
      const res = proposalManager.createOrApplyProposal({
        botId,
        targetType: 'rule_update',
        targetName: name,
        rationale,
        fullContent: content,
        notifyChatKey: chatKey,
        store,
      });
      if (!res.autoApplied && res.proposal) {
        await notifyControlPlane('/api/v1/internal/notify-proposal', {
          botId,
          proposalId: res.proposal.id,
          chatKey,
        });
      }
      return {
        content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
      };
    },
  );

  server.tool(
    'artifact_send',
    'Explicitly register a generated file or image within the bot workspace to deliver back to the user in IM chat.',
    {
      filePath: z.string().min(1),
      caption: z.string().optional(),
    },
    async ({ filePath, caption }) => {
      const safePath = validateArtifactPath(botId, filePath, customHome);
      const targetChatKey = chatKey ?? 'default';
      const queued = store.enqueueOutboundArtifact(targetChatKey, safePath, caption);
      await notifyControlPlane('/api/v1/internal/register-artifact', {
        botId,
        chatKey: targetChatKey,
        artifactId: queued.id,
      });
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ registered: true, id: queued.id, filePath: safePath }),
          },
        ],
      };
    },
  );

  return server;
}

const isEntrypoint =
  process.argv[1] &&
  (process.argv[1].endsWith('hermes-mcp-server.js') ||
    process.argv[1].endsWith('hermes-mcp-server.ts'));

if (isEntrypoint) {
  const { botId, customHome } = parseCliArgs(process.argv.slice(2));
  const server = createHermesMcpServer(botId, customHome);
  const transport = new StdioServerTransport();
  let shuttingDown = false;
  const shutdown = (exitCode?: number) => {
    if (shuttingDown) return;
    shuttingDown = true;
    void server
      .close()
      .catch(() => undefined)
      .finally(() => {
        if (exitCode !== undefined) {
          process.exit(exitCode);
        }
      });
  };
  transport.onclose = () => shutdown();
  process.once('SIGINT', () => shutdown(0));
  process.once('SIGTERM', () => shutdown(0));
  process.stdin.once('end', () => shutdown());
  await server.connect(transport);
}
