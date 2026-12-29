import {
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { getBotPaths, getHomePaths } from '../config/paths.js';
import type { BotSqliteStore, SkillUsageRecord } from '../memory/sqlite-store.js';
import { BotRegistry } from './bot-registry.js';
import { validatePoolEntryName } from './shared-pool.js';

export type SkillAuditSeverity = 'error' | 'warn' | 'info';

export interface SkillAuditIssue {
  skillName: string;
  source: 'local' | 'shared';
  severity: SkillAuditSeverity;
  code: string;
  message: string;
}

export interface AuditedSkillEntry {
  name: string;
  source: 'local' | 'shared';
  dirPath: string;
  hasSkillMd: boolean;
  bytes: number;
  callCount: number;
  lastUsedAt: number | null;
  hasScripts: boolean;
  description?: string;
}

export interface SkillAuditReport {
  botId: string;
  botName: string;
  auditedAt: number;
  skills: AuditedSkillEntry[];
  issues: SkillAuditIssue[];
  summary: {
    total: number;
    local: number;
    shared: number;
    errors: number;
    warnings: number;
    unused: number;
  };
}

const MAX_RECOMMENDED_SKILL_BYTES = 15 * 1024;
const MAX_AUDIT_SKILL_READ_BYTES = 256 * 1024;
const STALE_SKILL_DAYS = 30;
const SKILL_PATH_REGEX = /(?:^|[/\\])(?:\.agents|shared)[/\\]skills[/\\]([a-zA-Z0-9._-]+)(?:[/\\]|$)/g;
const SECRET_HINT_REGEX =
  /\b(?:ghp_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|cli_[a-f0-9]{16,})\b/;

/**
 * Extracts skill slugs referenced by ACP tool_call inputs or locations (e.g. reading `SKILL.md`
 * or executing a helper script under `.agents/skills/<name>/`).
 */
export function detectSkillNamesFromToolEvent(
  rawInput?: Record<string, unknown>,
  locations?: Array<{ path?: string; line?: number }>,
  title?: string,
): string[] {
  const found = new Set<string>();
  const scan = (text?: string) => {
    if (!text) return;
    SKILL_PATH_REGEX.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = SKILL_PATH_REGEX.exec(text)) !== null) {
      if (m[1]) found.add(m[1]);
    }
  };

  if (title) scan(title);
  for (const loc of locations ?? []) {
    scan(loc.path);
  }
  if (rawInput) {
    for (const val of Object.values(rawInput)) {
      if (typeof val === 'string') {
        scan(val);
      } else if (Array.isArray(val)) {
        for (const item of val) {
          if (typeof item === 'string') scan(item);
        }
      }
    }
  }
  return Array.from(found);
}

function parseFrontmatter(markdown: string): {
  present: boolean;
  name?: string;
  description?: string;
  body: string;
} {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(markdown);
  if (!match) {
    return { present: false, body: markdown };
  }
  const yaml = match[1];
  const body = match[2] ?? '';
  const nameMatch = /^name\s*:\s*(.+)$/m.exec(yaml);
  const descMatch = /^description\s*:\s*(.+)$/m.exec(yaml);
  const clean = (s?: string) => s?.trim().replace(/^['"]|['"]$/g, '');
  return {
    present: true,
    name: clean(nameMatch?.[1]),
    description: clean(descMatch?.[1]),
    body,
  };
}

function isPathStrictlyInside(rootDir: string, targetPath: string): boolean {
  const rel = relative(rootDir, targetPath);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function isRealPathInside(realRootDir: string, targetPath: string): boolean {
  try {
    const realTarget = realpathSync(targetPath);
    return realTarget === realRootDir || isPathStrictlyInside(realRootDir, realTarget);
  } catch {
    return false;
  }
}

function readBoundedUtf8(filePath: string, maxBytes: number): { content: string; totalBytes: number; truncated: boolean } {
  const st = statSync(filePath);
  const toRead = Math.min(st.size, maxBytes);
  const fd = openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(toRead);
    let offset = 0;
    while (offset < toRead) {
      const n = readSync(fd, buf, offset, toRead - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return {
      content: buf.subarray(0, offset).toString('utf8'),
      totalBytes: st.size,
      truncated: st.size > maxBytes,
    };
  } finally {
    closeSync(fd);
  }
}

function listDirFilesSafe(dir: string, realAllowedRoot: string): string[] {
  if (!existsSync(dir)) return [];
  try {
    const dirStat = lstatSync(dir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return [];
    if (!isRealPathInside(realAllowedRoot, dir)) return [];
    return readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isFile() && !d.isSymbolicLink())
      .map((d) => join(dir, d.name))
      .filter((filePath) => isRealPathInside(realAllowedRoot, filePath));
  } catch {
    return [];
  }
}

export function auditBotSkills(
  botId: string,
  store: BotSqliteStore,
  options?: { customHome?: string; now?: number },
): SkillAuditReport {
  const now = options?.now ?? Date.now();
  const bot = new BotRegistry(options?.customHome).getBot(botId);
  const botPaths = getBotPaths(botId, options?.customHome);
  const homePaths = getHomePaths(options?.customHome);

  const usageMap = new Map<string, SkillUsageRecord>();
  for (const rec of store.listSkillUsage()) {
    usageMap.set(rec.skillName, rec);
  }

  const skills: AuditedSkillEntry[] = [];
  const issues: SkillAuditIssue[] = [];

  const localNames = new Set<string>();
  if (existsSync(botPaths.skillsDir)) {
    const realLocalRoot = realpathSync(botPaths.skillsDir);
    const entries = readdirSync(botPaths.skillsDir, { withFileTypes: true }).filter((d) =>
      d.isDirectory(),
    );
    for (const d of entries) {
      localNames.add(d.name);
      inspectSkillDir(
        d.name,
        'local',
        join(botPaths.skillsDir, d.name),
        realLocalRoot,
        usageMap.get(d.name),
        now,
        skills,
        issues,
      );
    }
  }

  const resolvedSharedRoot = resolve(homePaths.sharedSkillsDir);
  const realSharedRoot = existsSync(resolvedSharedRoot) ? realpathSync(resolvedSharedRoot) : resolvedSharedRoot;
  for (const sharedName of bot.isolation.mountedSharedSkills) {
    let safeSharedName: string;
    try {
      safeSharedName = validatePoolEntryName(sharedName);
    } catch {
      issues.push({
        skillName: sharedName,
        source: 'shared',
        severity: 'error',
        code: 'invalid_mount',
        message: `挂载的公共池技能名 \`${sharedName}\` 非法（疑似路径穿越）`,
      });
      continue;
    }
    const sharedDir = resolve(resolvedSharedRoot, safeSharedName);
    if (!isPathStrictlyInside(resolvedSharedRoot, sharedDir)) {
      issues.push({
        skillName: sharedName,
        source: 'shared',
        severity: 'error',
        code: 'invalid_mount',
        message: `挂载的公共池技能 \`${sharedName}\` 超出共享技能目录边界`,
      });
      continue;
    }
    if (!existsSync(sharedDir)) {
      issues.push({
        skillName: sharedName,
        source: 'shared',
        severity: 'error',
        code: 'missing_mount',
        message: `挂载的公共池技能 \`${sharedName}\` 在共享目录中不存在（悬空挂载）`,
      });
      continue;
    }
    if (localNames.has(sharedName)) {
      issues.push({
        skillName: sharedName,
        source: 'local',
        severity: 'warn',
        code: 'shadowed_shared',
        message: `私有技能 \`${sharedName}\` 与已挂载公共池技能同名，已覆盖公共池版本`,
      });
      continue;
    }
    inspectSkillDir(
      sharedName,
      'shared',
      sharedDir,
      realSharedRoot,
      usageMap.get(sharedName),
      now,
      skills,
      issues,
    );
  }

  skills.sort((a, b) => b.callCount - a.callCount || a.name.localeCompare(b.name));

  const unused = skills.filter((s) => s.callCount === 0).length;
  return {
    botId: bot.id,
    botName: bot.name,
    auditedAt: now,
    skills,
    issues,
    summary: {
      total: skills.length,
      local: skills.filter((s) => s.source === 'local').length,
      shared: skills.filter((s) => s.source === 'shared').length,
      errors: issues.filter((i) => i.severity === 'error').length,
      warnings: issues.filter((i) => i.severity === 'warn').length,
      unused,
    },
  };
}

function inspectSkillDir(
  name: string,
  source: 'local' | 'shared',
  dirPath: string,
  realAllowedRoot: string,
  usage: SkillUsageRecord | undefined,
  now: number,
  skills: AuditedSkillEntry[],
  issues: SkillAuditIssue[],
): void {
  if (!isRealPathInside(realAllowedRoot, dirPath)) {
    issues.push({
      skillName: name,
      source,
      severity: 'error',
      code: 'symlink_escape',
      message: `技能 \`${name}\` 目录通过符号链接越出允许范围，已拒绝读取`,
    });
    return;
  }

  const skillMdPath = join(dirPath, 'SKILL.md');
  const hasSkillMd = existsSync(skillMdPath);
  const scriptsDir = join(dirPath, 'scripts');
  const scriptFiles = listDirFilesSafe(scriptsDir, realAllowedRoot);
  let bytes = 0;
  let description: string | undefined;

  if (!hasSkillMd) {
    issues.push({
      skillName: name,
      source,
      severity: 'error',
      code: 'missing_skill_md',
      message: `技能 \`${name}\` 缺少必需的 \`SKILL.md\``,
    });
  } else {
    let skillMdSafe = false;
    try {
      const lst = lstatSync(skillMdPath);
      if (lst.isSymbolicLink()) {
        skillMdSafe = isRealPathInside(realAllowedRoot, skillMdPath) && statSync(skillMdPath).isFile();
      } else {
        skillMdSafe = lst.isFile() && isRealPathInside(realAllowedRoot, skillMdPath);
      }
    } catch {
      skillMdSafe = false;
    }

    if (!skillMdSafe) {
      issues.push({
        skillName: name,
        source,
        severity: 'error',
        code: 'symlink_escape',
        message: `技能 \`${name}\` 的 \`SKILL.md\` 越出允许目录边界或非普通文件，已跳过读取`,
      });
    } else {
      const { content, totalBytes } = readBoundedUtf8(skillMdPath, MAX_AUDIT_SKILL_READ_BYTES);
      bytes = totalBytes;
      const fm = parseFrontmatter(content);
      description = fm.description;

      if (!fm.present) {
        issues.push({
          skillName: name,
          source,
          severity: 'warn',
          code: 'missing_frontmatter',
          message: `技能 \`${name}\` 缺少 YAML frontmatter（建议声明 \`name\` 与 \`description\`）`,
        });
      } else {
        if (!fm.name) {
          issues.push({
            skillName: name,
            source,
            severity: 'warn',
            code: 'missing_name',
            message: `技能 \`${name}\` 的 frontmatter 未声明 \`name\``,
          });
        } else if (fm.name !== name) {
          issues.push({
            skillName: name,
            source,
            severity: 'warn',
            code: 'name_mismatch',
            message: `技能目录 \`${name}\` 与 frontmatter \`name: ${fm.name}\` 不一致`,
          });
        }
        if (!fm.description) {
          issues.push({
            skillName: name,
            source,
            severity: 'warn',
            code: 'missing_description',
            message: `技能 \`${name}\` 的 frontmatter 缺少 \`description\`（会影响自动触发命中率）`,
          });
        }
      }

      if (fm.body.trim().length < 20) {
        issues.push({
          skillName: name,
          source,
          severity: 'warn',
          code: 'empty_body',
          message: `技能 \`${name}\` 的正文指令过短（<20 字符）`,
        });
      } else if (bytes > MAX_RECOMMENDED_SKILL_BYTES) {
        issues.push({
          skillName: name,
          source,
          severity: 'warn',
          code: 'oversized',
          message: `技能 \`${name}\` 的 \`SKILL.md\` 偏大（${(bytes / 1024).toFixed(1)} KB），建议将参考资料拆入 \`references/\``,
        });
      }

      if (SECRET_HINT_REGEX.test(content)) {
        issues.push({
          skillName: name,
          source,
          severity: 'warn',
          code: 'possible_secret',
          message: `技能 \`${name}\` 的 \`SKILL.md\` 中疑似包含明文凭证特征，请复核脱敏`,
        });
      }
    }
  }

  for (const scriptPath of scriptFiles) {
    try {
      const st = statSync(scriptPath);
      if (st.size <= 128 * 1024) {
        const text = readFileSync(scriptPath, 'utf8');
        if (SECRET_HINT_REGEX.test(text)) {
          issues.push({
            skillName: name,
            source,
            severity: 'warn',
            code: 'possible_secret_script',
            message: `技能 \`${name}\` 的脚本文件疑似包含明文凭证特征，请复核`,
          });
          break;
        }
      }
    } catch {
      // ignore unreadable binary
    }
  }

  const callCount = usage?.callCount ?? 0;
  const lastUsedAt = usage?.lastUsedAt ?? null;
  if (lastUsedAt && now - lastUsedAt > STALE_SKILL_DAYS * 24 * 60 * 60_000) {
    issues.push({
      skillName: name,
      source,
      severity: 'info',
      code: 'stale_skill',
      message: `技能 \`${name}\` 已超过 ${STALE_SKILL_DAYS} 天未触发，可评估是否归档精简`,
    });
  }

  skills.push({
    name,
    source,
    dirPath,
    hasSkillMd,
    bytes,
    callCount,
    lastUsedAt,
    hasScripts: scriptFiles.length > 0,
    description,
  });
}

export function formatSkillAuditMarkdown(report: SkillAuditReport): string {
  const lines: string[] = [
    `**体检概览**：共 **${report.summary.total}** 个技能（私有 ${report.summary.local} · 公共 ${report.summary.shared}）｜错误 **${report.summary.errors}** · 警告 **${report.summary.warnings}** · 未触发 **${report.summary.unused}**`,
  ];

  if (report.issues.length === 0) {
    lines.push('', '✅ 未发现结构异常、悬空挂载或潜在风险。');
  } else {
    lines.push('', '**发现项（只读体检，不自动修改文件）**：');
    for (const issue of report.issues) {
      const icon =
        issue.severity === 'error' ? '❌' : issue.severity === 'warn' ? '⚠️' : 'ℹ️';
      lines.push(`- ${icon} ${issue.message}`);
    }
  }

  if (report.skills.length > 0) {
    lines.push('', '**技能调用热度 Top**：');
    for (const s of report.skills.slice(0, 12)) {
      const badge = s.source === 'local' ? '私有' : '公共';
      const usedText =
        s.callCount > 0
          ? `调用 **${s.callCount}** 次`
          : '尚未记录触发';
      const sizeKb = s.hasSkillMd ? `${(s.bytes / 1024).toFixed(1)}KB` : '缺失';
      lines.push(`- \`${s.name}\` [${badge} · ${sizeKb}] — ${usedText}`);
    }
  }

  return lines.join('\n');
}
