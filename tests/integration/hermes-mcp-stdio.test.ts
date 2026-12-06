import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, describe, expect, it } from 'vitest';
import { BotRegistry } from '../../src/bots/bot-registry.js';
import { getBotPaths } from '../../src/config/paths.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('hermes-mcp-server stdio integration', () => {
  it('exposes all 10 Hermes tools over stdio and syncs MEMORY.md on upsert', async () => {
    const home = mkdtempSync(join(tmpdir(), 'agy-bot-mcp-stdio-'));
    tempDirs.push(home);
    new BotRegistry(home).createBot({ id: 'mcp-bot', name: 'MCP Bot' });

    const serverScript = resolve(process.cwd(), 'dist/src/mcp/hermes-mcp-server.js');
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverScript, '--bot-id', 'mcp-bot', '--home', home],
    });
    const client = new Client({ name: 'test-client', version: '0.1.0' });

    await client.connect(transport);
    try {
      const listed = await client.listTools();
      const names = listed.tools.map((t) => t.name).sort();
      expect(names).toEqual([
        'artifact_send',
        'memory_delete',
        'memory_read',
        'memory_search',
        'memory_upsert',
        'rule_propose_update',
        'session_search',
        'skill_list',
        'skill_propose_create',
        'skill_propose_patch',
      ]);

      await client.callTool({
        name: 'memory_upsert',
        arguments: {
          scope: 'memory',
          category: 'architecture',
          key: 'runtime-stack',
          content: 'Uses TypeScript + Node 26 + agy acp.',
          salience: 0.9,
        },
      });

      const readRes = await client.callTool({
        name: 'memory_read',
        arguments: { scope: 'memory' },
      });
      const text = (readRes.content as Array<{ text?: string }>)[0]?.text ?? '';
      expect(text).toContain('runtime-stack');

      const memoryMd = readFileSync(getBotPaths('mcp-bot', home).memoryFile, 'utf8');
      expect(memoryMd).toContain('Uses TypeScript + Node 26 + agy acp.');
    } finally {
      await client.close();
    }
  });
});
