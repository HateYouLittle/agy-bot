import type { AcpPermissionOption, AcpRequestPermissionParams } from '../runtime/acp-protocol.js';

export type ApprovalPolicyMode = 'strict' | 'smart' | 'turbo';

export interface ApprovalEvaluation {
  autoApprove: boolean;
  reason: string;
  chosenOptionId?: string;
}

const READ_ONLY_KINDS = new Set(['read', 'search', 'fetch', 'think', 'list', 'view']);

const READ_ONLY_TOOL_NAMES =
  /\b(read_file|view_file|list_dir|find_by_name|grep_search|search_web|read_url|codebase_search|view_file_outline|view_code_item|list_resources|read_resource|command_status)\b/i;

const HERMES_BUILTIN_MCP_TOOLS =
  /mcp_hermes-memory_(memory_read|memory_upsert|memory_delete|memory_search|session_search|skill_list|skill_propose_create|skill_propose_patch|rule_propose_update|artifact_send)\b/i;

const SAFE_READ_COMMAND_PREFIXES = [
  'ls',
  'pwd',
  'cat',
  'head',
  'tail',
  'wc',
  'find',
  'rg',
  'grep',
  'git status',
  'git log',
  'git diff',
  'git branch',
  'which',
  'uname',
  'date',
  'node -v',
  'npm -v',
  'python3 --version',
];

const UNSAFE_SHELL_OPERATORS = /[><|;&`$()]/;

export function pickAllowOption(options: AcpPermissionOption[]): AcpPermissionOption | undefined {
  return (
    options.find((o) => o.kind === 'allow_once') ??
    options.find((o) => o.kind === 'allow_always') ??
    options.find((o) => o.kind.startsWith('allow'))
  );
}

function extractCommandText(rawInput?: Record<string, unknown>): string | null {
  if (!rawInput) return null;
  for (const key of ['command', 'CommandLine', 'cmd', 'script']) {
    const val = rawInput[key];
    if (typeof val === 'string' && val.trim()) {
      return val.trim();
    }
  }
  return null;
}

function isSafeReadOnlyCommand(cmd: string): boolean {
  if (UNSAFE_SHELL_OPERATORS.test(cmd)) return false;
  const normalized = cmd.replace(/\s+/g, ' ').trim();
  return SAFE_READ_COMMAND_PREFIXES.some(
    (prefix) => normalized === prefix || normalized.startsWith(`${prefix} `),
  );
}

export function evaluateApprovalPolicy(
  policy: ApprovalPolicyMode,
  params: AcpRequestPermissionParams,
  botMode?: string,
): ApprovalEvaluation {
  const allowOpt = pickAllowOption(params.options);
  if (!allowOpt) {
    return { autoApprove: false, reason: 'No allow option present in request' };
  }

  if (policy === 'turbo') {
    return {
      autoApprove: true,
      reason: 'turbo policy auto-approves all tool requests',
      chosenOptionId: allowOpt.optionId,
    };
  }

  if (policy === 'strict') {
    return {
      autoApprove: false,
      reason: 'strict policy requires manual approval for every tool',
    };
  }

  // Smart policy: auto-approve read-only tools, built-in hermes-memory tools, edits in accept-edits/auto, and safe read commands
  const kind = (params.toolCall?.kind ?? '').toLowerCase();
  const title = params.toolCall?.title ?? '';

  if (READ_ONLY_KINDS.has(kind)) {
    return {
      autoApprove: true,
      reason: `smart policy auto-approved read-only kind "${kind}"`,
      chosenOptionId: allowOpt.optionId,
    };
  }

  if (HERMES_BUILTIN_MCP_TOOLS.test(title)) {
    return {
      autoApprove: true,
      reason: 'smart policy auto-approved built-in hermes-memory MCP tool',
      chosenOptionId: allowOpt.optionId,
    };
  }

  if (READ_ONLY_TOOL_NAMES.test(title)) {
    return {
      autoApprove: true,
      reason: 'smart policy auto-approved read-only tool',
      chosenOptionId: allowOpt.optionId,
    };
  }

  if (kind === 'edit' && (botMode === 'accept-edits' || botMode === 'auto')) {
    return {
      autoApprove: true,
      reason: `smart policy auto-approved edit under mode "${botMode}"`,
      chosenOptionId: allowOpt.optionId,
    };
  }

  if (kind === 'execute' || /bash|shell|command|exec|run_command/i.test(title)) {
    const cmd = extractCommandText(params.toolCall?.rawInput);
    if (cmd && isSafeReadOnlyCommand(cmd)) {
      return {
        autoApprove: true,
        reason: `smart policy auto-approved safe read-only command`,
        chosenOptionId: allowOpt.optionId,
      };
    }
  }

  return {
    autoApprove: false,
    reason: `smart policy requires approval for "${title || kind || 'tool'}"`,
  };
}
