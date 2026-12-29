import type { AcpPermissionOption, AcpRequestPermissionParams } from '../runtime/acp-protocol.js';

export type ApprovalPolicyMode = 'strict' | 'smart' | 'turbo';

export interface ApprovalEvaluation {
  autoApprove: boolean;
  reason: string;
  chosenOptionId?: string;
}

const READ_ONLY_KINDS = new Set(['read', 'search', 'fetch', 'think', 'list', 'view']);

const READ_ONLY_TOOL_NAMES =
  /^(?:(?:run|call|use|invoke)\s+)?(read_file|view_file|list_dir|find_by_name|grep_search|search_web|read_url|codebase_search|view_file_outline|view_code_item|list_resources|read_resource|command_status)(?:$|\s|[:(])/i;

const HERMES_BUILTIN_MCP_TOOLS =
  /^(?:(?:run|call|use|invoke)\s+)?mcp_hermes-memory_(memory_read|memory_upsert|memory_delete|memory_search|session_search|skill_list|skill_propose_create|skill_propose_patch|rule_propose_update|artifact_send)(?:$|\s|[:(])/i;

const EXECUTE_LIKE_TITLE =
  /\b(bash|shell|run_command|exec_command|terminal|cmd\.exe|powershell)\b|^run\s+(command|bash|shell)\b|^exec(?:ute)?\b/i;

const UNSAFE_SHELL_OPERATORS = /[><|;&`$()\r\n\0]/;

const EXACT_SAFE_COMMANDS = new Set(['pwd', 'node -v', 'npm -v', 'python3 --version']);

const SIMPLE_SAFE_BINARIES = new Set(['ls', 'wc', 'which', 'uname', 'date']);

const FILE_READ_BINARIES = new Set(['cat', 'head', 'tail', 'grep', 'rg']);

const FORBIDDEN_FIND_ARGS = new Set([
  '-delete',
  '-exec',
  '-execdir',
  '-ok',
  '-okdir',
  '-fprint',
  '-fprint0',
  '-fprintf',
  '-fls',
]);

const FORBIDDEN_GIT_BRANCH_FLAGS = new Set([
  '-d',
  '-D',
  '-m',
  '-M',
  '-c',
  '-C',
  '--delete',
  '--move',
  '--copy',
  '--edit-description',
  '--set-upstream-to',
  '--unset-upstream',
]);

const SAFE_GIT_BRANCH_LONG_FLAGS = new Set([
  '--all',
  '--remotes',
  '--verbose',
  '--list',
  '--show-current',
  '--merged',
  '--no-merged',
  '--color',
  '--no-color',
  '--abbrev',
  '--no-abbrev',
]);

const SENSITIVE_CREDENTIAL_PATTERNS = [
  /(?:^|[/\\])\.env(?:\.[^/\\]*)?$/i,
  /(?:^|[/\\])config\.json$/i,
  /(?:^|[/\\])id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?$/i,
  /(?:^|[/\\])\.ssh(?:[/\\]|$)/i,
  /(?:^|[/\\._-])(credentials|secrets)(?:[/\\._-]|$)/i,
];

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
    if (typeof val === 'string' && val.trim().length > 0) {
      return val;
    }
  }
  return null;
}

function tokenizeCommand(cmd: string): string[] | null {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let escaping = false;

  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i];
    if (escaping) {
      current += ch;
      escaping = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaping = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }

  if (escaping || quote !== null) {
    return null;
  }
  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

function containsSensitiveCredentialPath(args: string[]): boolean {
  for (const arg of args) {
    const eqIdx = arg.indexOf('=');
    const candidates = eqIdx >= 0 ? [arg, arg.slice(eqIdx + 1)] : [arg];
    for (const candidate of candidates) {
      if (!candidate) continue;
      for (const pattern of SENSITIVE_CREDENTIAL_PATTERNS) {
        if (pattern.test(candidate)) {
          return true;
        }
      }
    }
  }
  return false;
}

function isSafeGitBranchArgs(args: string[]): boolean {
  for (const arg of args) {
    const flagName = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg;
    if (FORBIDDEN_GIT_BRANCH_FLAGS.has(flagName)) {
      return false;
    }
    // Reject positional branch names or non-option arguments (which create branches)
    if (!arg.startsWith('-')) {
      return false;
    }
    if (arg.startsWith('--')) {
      if (!SAFE_GIT_BRANCH_LONG_FLAGS.has(flagName)) {
        return false;
      }
      continue;
    }
    // Short options: only allow read-only combinations of -a, -r, -v (e.g. -a, -r, -v, -vv, -av)
    if (!/^-[arv]+$/.test(arg)) {
      return false;
    }
  }
  return true;
}

function hasForbiddenGitDiffOrLogArgs(args: string[]): boolean {
  for (const arg of args) {
    const lower = arg.toLowerCase();
    if (
      lower === '--output' ||
      lower.startsWith('--output=') ||
      lower === '--ext-diff' ||
      lower.startsWith('--ext-diff=') ||
      arg === '-c' ||
      (arg.startsWith('-c') && !arg.startsWith('--')) ||
      lower === '--config' ||
      lower.startsWith('--config=') ||
      lower === '--exec' ||
      lower.startsWith('--exec=')
    ) {
      return true;
    }
  }
  return false;
}

function isSafeReadOnlyCommand(cmd: string): boolean {
  // Check unsafe shell operators (including newlines) BEFORE any whitespace normalization
  if (UNSAFE_SHELL_OPERATORS.test(cmd)) return false;

  const tokens = tokenizeCommand(cmd.trim());
  if (!tokens || tokens.length === 0) return false;

  const normalized = tokens.join(' ');
  if (EXACT_SAFE_COMMANDS.has(normalized)) {
    return true;
  }

  const bin = tokens[0];
  const args = tokens.slice(1);

  if (SIMPLE_SAFE_BINARIES.has(bin)) {
    return true;
  }

  if (FILE_READ_BINARIES.has(bin)) {
    if (bin === 'rg') {
      for (const arg of args) {
        const lower = arg.toLowerCase();
        if (
          lower === '--pre' ||
          lower.startsWith('--pre=') ||
          lower === '--pre-glob' ||
          lower.startsWith('--pre-glob=') ||
          lower === '--hostname-bin' ||
          lower.startsWith('--hostname-bin=')
        ) {
          return false;
        }
      }
    }
    return !containsSensitiveCredentialPath(args);
  }

  if (bin === 'find') {
    for (const arg of args) {
      const lower = arg.toLowerCase();
      const base = lower.includes('=') ? lower.slice(0, lower.indexOf('=')) : lower;
      if (FORBIDDEN_FIND_ARGS.has(base)) {
        return false;
      }
    }
    return true;
  }

  if (bin === 'git' && args.length >= 1) {
    const sub = args[0];
    const subArgs = args.slice(1);
    if (sub === 'status') {
      return !hasForbiddenGitDiffOrLogArgs(subArgs);
    }
    if (sub === 'diff' || sub === 'log') {
      return !hasForbiddenGitDiffOrLogArgs(subArgs);
    }
    if (sub === 'branch') {
      return isSafeGitBranchArgs(subArgs);
    }
    return false;
  }

  return false;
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

  // Smart policy: evaluate dangerous/mutating kinds first so execute/edit/delete never match read-only or MCP allowlists
  const kind = (params.toolCall?.kind ?? '').toLowerCase().trim();
  const title = (params.toolCall?.title ?? '').trim();

  if (kind === 'delete') {
    return {
      autoApprove: false,
      reason: `smart policy requires approval for delete tool "${title || 'delete'}"`,
    };
  }

  if (kind === 'edit') {
    if (botMode === 'accept-edits' || botMode === 'auto') {
      return {
        autoApprove: true,
        reason: `smart policy auto-approved edit under mode "${botMode}"`,
        chosenOptionId: allowOpt.optionId,
      };
    }
    return {
      autoApprove: false,
      reason: `smart policy requires approval for edit under mode "${botMode ?? 'default'}"`,
    };
  }

  if (kind === 'execute' || EXECUTE_LIKE_TITLE.test(title)) {
    const cmd = extractCommandText(params.toolCall?.rawInput);
    if (cmd && isSafeReadOnlyCommand(cmd)) {
      return {
        autoApprove: true,
        reason: 'smart policy auto-approved safe read-only command',
        chosenOptionId: allowOpt.optionId,
      };
    }
    return {
      autoApprove: false,
      reason: `smart policy requires approval for command "${title || kind || 'execute'}"`,
    };
  }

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

  return {
    autoApprove: false,
    reason: `smart policy requires approval for "${title || kind || 'tool'}"`,
  };
}
