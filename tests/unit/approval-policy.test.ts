import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BotRegistry } from '../../src/bots/bot-registry.js';
import type { AcpRequestPermissionParams } from '../../src/runtime/acp-protocol.js';
import { evaluateApprovalPolicy } from '../../src/semantic/approval-policy.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeReq(
  title: string,
  kind?: string,
  rawInput?: Record<string, unknown>,
): AcpRequestPermissionParams {
  return {
    sessionId: 'sess_1',
    toolCall: { toolCallId: 'tc_1', title, kind, rawInput },
    options: [
      { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
      { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' },
    ],
  };
}

describe('Approval Policy & Persistent Runtime Defaults', () => {
  it('strict requires manual approval for everything; turbo auto-approves everything', () => {
    const readReq = makeReq('Read file', 'read');
    const bashReq = makeReq('Run bash', 'execute', { command: 'rm -rf /tmp/foo' });

    expect(evaluateApprovalPolicy('strict', readReq).autoApprove).toBe(false);
    expect(evaluateApprovalPolicy('strict', bashReq).autoApprove).toBe(false);

    expect(evaluateApprovalPolicy('turbo', readReq).autoApprove).toBe(true);
    expect(evaluateApprovalPolicy('turbo', bashReq).autoApprove).toBe(true);
  });

  it('smart auto-approves read-only tools, hermes-memory MCP tools, and safe read commands while gating writes/dangerous bash', () => {
    expect(evaluateApprovalPolicy('smart', makeReq('view_file', 'read')).autoApprove).toBe(true);
    expect(
      evaluateApprovalPolicy('smart', makeReq('Run mcp_hermes-memory_skill_list', 'other')).autoApprove,
    ).toBe(true);
    expect(
      evaluateApprovalPolicy('smart', makeReq('Run mcp_hermes-memory_memory_upsert', 'other')).autoApprove,
    ).toBe(true);
    expect(
      evaluateApprovalPolicy('smart', makeReq('Run command', 'execute', { command: 'ls -la src/' })).autoApprove,
    ).toBe(true);

    // Chained or write shell commands must STILL require approval in smart mode
    expect(
      evaluateApprovalPolicy('smart', makeReq('Run command', 'execute', { command: 'ls && rm foo' })).autoApprove,
    ).toBe(false);
    expect(
      evaluateApprovalPolicy('smart', makeReq('Run command', 'execute', { command: 'echo hi > out.txt' })).autoApprove,
    ).toBe(false);

    // Edits depend on botMode
    expect(evaluateApprovalPolicy('smart', makeReq('Edit file', 'edit'), 'default').autoApprove).toBe(false);
    expect(evaluateApprovalPolicy('smart', makeReq('Edit file', 'edit'), 'accept-edits').autoApprove).toBe(true);
    expect(evaluateApprovalPolicy('smart', makeReq('Edit file', 'edit'), 'auto').autoApprove).toBe(true);
  });

  it('persists runtime defaults across BotRegistry reloads', () => {
    const home = mkdtempSync(join(tmpdir(), 'agy-bot-defaults-'));
    tempDirs.push(home);
    const registry = new BotRegistry(home);
    const created = registry.createBot({ id: 'cfg-bot' });
    expect(created.runtime.approvalPolicy).toBe('smart');

    registry.updateRuntimeDefaults('cfg-bot', {
      defaultModel: 'gemini-4-neon',
      defaultEffort: 'medium',
      defaultMode: 'accept-edits',
      approvalPolicy: 'turbo',
    });

    const reloaded = new BotRegistry(home).getBot('cfg-bot');
    expect(reloaded.runtime.defaultModel).toBe('gemini-4-neon');
    expect(reloaded.runtime.defaultEffort).toBe('medium');
    expect(reloaded.runtime.defaultMode).toBe('accept-edits');
    expect(reloaded.runtime.approvalPolicy).toBe('turbo');
  });
});
