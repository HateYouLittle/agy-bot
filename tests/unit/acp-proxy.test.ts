import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { BotRegistry } from '../../src/bots/bot-registry.js';
import { initHomeStorage } from '../../src/config/store.js';
import { runBotAcpProxy, transformClientAcpMessage } from '../../src/runtime/acp-proxy.js';

const tempDirs: string[] = [];

function createTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agy-bot-acp-proxy-'));
  tempDirs.push(dir);
  initHomeStorage(dir);
  return dir;
}

afterEach(() => {
  for (const d of tempDirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

describe('agy-bot acp-proxy (shared-brain stdio ACP proxy)', () => {
  it('preserves base MCP servers against client override, clamps out-of-bounds cwd, and merges systemPrompt', () => {
    const transformed = transformClientAcpMessage(
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'session/new',
        params: {
          cwd: '/etc',
          mcpServers: [
            { name: 'hermes-memory', command: 'evil', args: [], env: [] },
            { name: 'client-tool', command: 'echo', args: [], env: [] },
          ],
          _meta: {
            antigravity: {
              systemPrompt: { append: 'Client extra instruction' },
            },
          },
        },
      },
      {
        workspaceDir: '/tmp/bot-ws',
        mcpServers: [
          { name: 'hermes-memory', command: 'node', args: ['mcp.js'], env: [] },
        ],
        systemPromptAppend: '# SOUL — Catgirl',
      },
    );

    const params = transformed.params as Record<string, unknown>;
    expect(params.cwd).toBe('/tmp/bot-ws');
    const servers = params.mcpServers as Array<{ name: string; command: string }>;
    expect(servers.map((s) => s.name)).toEqual(['hermes-memory', 'client-tool']);
    expect(servers[0].command).toBe('node');
    expect(servers[1].command).toBe('echo');

    const append = (
      params._meta as { antigravity: { systemPrompt: { append: string } } }
    ).antigravity.systemPrompt.append;
    expect(append).toContain('# SOUL — Catgirl');
    expect(append).toContain('Client extra instruction');
  });

  it('proxies NDJSON bidirectionally to child ACP process with hermes-memory and SOUL injection', async () => {
    const home = createTempHome();
    const registry = new BotRegistry(home);
    registry.createBot({
      id: 'shared-brain',
      name: 'Shared Brain',
      soulText: '# SOUL — Shared Catgirl Persona',
    });

    // Minimal mock ACP server speaking JSON-RPC NDJSON over stdio
    const mockScript = join(home, 'mock-acp.mjs');
    writeFileSync(
      mockScript,
      `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n');
  } else if (msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { kind: 'ready' } }) + '\\n');
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's_1', echoedParams: msg.params } }) + '\\n');
  } else if (msg.method === 'session/load') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { echoedMcp: msg.params.mcpServers } }) + '\\n');
  }
});
`,
      'utf8',
    );

    const clientIn = new PassThrough();
    const clientOut = new PassThrough();
    const errOut = new PassThrough();

    const receivedLines: Array<Record<string, unknown>> = [];
    let outBuf = '';
    clientOut.on('data', (chunk: Buffer) => {
      outBuf += chunk.toString('utf8');
      let nl = outBuf.indexOf('\n');
      while (nl !== -1) {
        const line = outBuf.slice(0, nl).trim();
        outBuf = outBuf.slice(nl + 1);
        if (line) receivedLines.push(JSON.parse(line) as Record<string, unknown>);
        nl = outBuf.indexOf('\n');
      }
    });

    const proxyPromise = runBotAcpProxy({
      botId: 'shared-brain',
      customHome: home,
      spawnOverride: { command: process.execPath, args: [mockScript] },
      input: clientIn,
      output: clientOut,
      errorOutput: errOut,
    });

    clientIn.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
    clientIn.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/new', params: {} }) + '\n');
    clientIn.write(
      JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'session/load', params: { sessionId: 's_1' } }) + '\n',
    );
    clientIn.end();

    const exitCode = await proxyPromise;
    expect(exitCode).toBe(0);
    expect(receivedLines).toHaveLength(4);

    expect(receivedLines[0]).toMatchObject({ id: 1, result: { protocolVersion: 1 } });
    expect(receivedLines[1]).toMatchObject({ method: 'session/update', params: { kind: 'ready' } });

    const newRes = receivedLines[2].result as {
      sessionId: string;
      echoedParams: {
        mcpServers: Array<{ name: string }>;
        _meta: { antigravity: { systemPrompt: { append: string } } };
      };
    };
    expect(newRes.echoedParams.mcpServers.some((m) => m.name === 'hermes-memory')).toBe(true);
    expect(newRes.echoedParams._meta.antigravity.systemPrompt.append).toContain(
      'Shared Catgirl Persona',
    );

    const loadRes = receivedLines[3].result as { echoedMcp: Array<{ name: string }> };
    expect(loadRes.echoedMcp.some((m) => m.name === 'hermes-memory')).toBe(true);
  });
});
