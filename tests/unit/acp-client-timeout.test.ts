import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AcpClient } from '../../src/runtime/acp-client.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createStubAcpBinary(): { dir: string; binPath: string; cancelLogFile: string } {
  const dir = mkdtempSync(join(tmpdir(), 'agy-acp-timeout-'));
  tempDirs.push(dir);
  const binPath = join(dir, 'agy');
  const cancelLogFile = join(dir, 'cancels.jsonl');

  const script = `#!${process.execPath}
const fs = require('node:fs');
const mode = process.env.STUB_MODE || 'activity';
const cancelLogFile = process.env.CANCEL_LOG_FILE;

let buffer = '';
let pendingPromptId = null;

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

process.stdin.on('data', (chunk) => {
  buffer += chunk.toString('utf8');
  let idx = buffer.indexOf('\\n');
  while (idx !== -1) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (line) handle(JSON.parse(line));
    idx = buffer.indexOf('\\n');
  }
});

function handle(msg) {
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
    return;
  }

  if (msg.method === 'session/cancel') {
    if (cancelLogFile) {
      fs.appendFileSync(cancelLogFile, JSON.stringify(msg) + '\\n');
    }
    return;
  }

  if (msg.method === 'session/prompt') {
    const sessionId = msg.params.sessionId;
    if (mode === 'activity') {
      let count = 0;
      const interval = setInterval(() => {
        count += 1;
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'chunk-' + count },
            },
          },
        });
        if (count >= 5) {
          clearInterval(interval);
          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        }
      }, 70);
      return;
    }

    if (mode === 'approval_pause') {
      pendingPromptId = msg.id;
      send({
        jsonrpc: '2.0',
        id: 9001,
        method: 'session/request_permission',
        params: {
          sessionId,
          toolCall: { title: 'Run test command', kind: 'execute' },
          options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
        },
      });
      return;
    }

    if (mode === 'silent_timeout') {
      // Intentionally stay silent so AcpClient idle timeout fires
      return;
    }
  }

  if (msg.id === 9001 && pendingPromptId !== null) {
    const idToResolve = pendingPromptId;
    pendingPromptId = null;
    send({ jsonrpc: '2.0', id: idToResolve, result: { stopReason: 'end_turn' } });
  }
}
`;

  writeFileSync(binPath, script, 'utf8');
  chmodSync(binPath, 0o755);
  return { dir, binPath, cancelLogFile };
}

describe('AcpClient session/prompt idle timeout & cancellation', () => {
  it('resets idle timeout whenever session/update activity arrives', async () => {
    const { dir, binPath } = createStubAcpBinary();
    const client = new AcpClient({
      agyBinary: binPath,
      cwd: dir,
      env: { STUB_MODE: 'activity' },
    });

    try {
      await client.start();
      const res = await client.prompt('sess-act', [{ type: 'text', text: 'run' }], 200);
      expect(res.stopReason).toBe('end_turn');
    } finally {
      await client.stop();
    }
  });

  it('pauses idle timeout while waiting for human approval or question response', async () => {
    const { dir, binPath } = createStubAcpBinary();
    const client = new AcpClient({
      agyBinary: binPath,
      cwd: dir,
      env: { STUB_MODE: 'approval_pause' },
    });

    client.setPermissionHandler(async () => {
      await new Promise((r) => setTimeout(r, 320));
      return { outcome: { outcome: 'selected', optionId: 'allow_once' } };
    });

    try {
      await client.start();
      const res = await client.prompt('sess-perm', [{ type: 'text', text: 'run' }], 150);
      expect(res.stopReason).toBe('end_turn');
    } finally {
      await client.stop();
    }
  });

  it('fires idle timeout when silent and sends session/cancel notification', async () => {
    const { dir, binPath, cancelLogFile } = createStubAcpBinary();
    const client = new AcpClient({
      agyBinary: binPath,
      cwd: dir,
      env: { STUB_MODE: 'silent_timeout', CANCEL_LOG_FILE: cancelLogFile },
    });

    try {
      await client.start();
      await expect(
        client.prompt('sess-silent', [{ type: 'text', text: 'hang' }], 150),
      ).rejects.toThrow('ACP request timeout after 150ms: session/prompt');

      await new Promise((r) => setTimeout(r, 60));
      expect(existsSync(cancelLogFile)).toBe(true);
      const log = readFileSync(cancelLogFile, 'utf8');
      expect(log).toContain('"method":"session/cancel"');
      expect(log).toContain('"sessionId":"sess-silent"');
    } finally {
      await client.stop();
    }
  });
});
