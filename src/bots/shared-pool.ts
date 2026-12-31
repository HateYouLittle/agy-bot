import { cpSync, existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { getHomePaths } from '../config/paths.js';
import {
  BotConfigSchema,
  BotIdSchema,
  McpServerSpecSchema,
  SharedMcpPoolSchema,
  type McpServerSpec,
  type SharedMcpPool,
} from '../config/schema.js';
import { ensureDir, readJsonValidated, writeJsonAtomic } from '../config/store.js';

export function validatePoolEntryName(name: string): string {
  const trimmed = name.trim();
  if (
    !trimmed ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('..') ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    /[\x00-\x1f\x7f]/.test(trimmed)
  ) {
    throw new Error(`Invalid shared pool entry name: "${name}"`);
  }
  return trimmed;
}

function resolveContainedPoolPath(baseDir: string, entryName: string): string {
  const validName = validatePoolEntryName(entryName);
  const resolvedBase = resolve(baseDir);
  const target = resolve(resolvedBase, validName);
  const rel = relative(resolvedBase, target);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel) || rel !== validName) {
    throw new Error(`Security violation: pool entry "${entryName}" escapes "${resolvedBase}"`);
  }
  return target;
}

export class SharedPoolManager {
  constructor(private readonly customHome?: string) {}

  private get paths() {
    return getHomePaths(this.customHome);
  }

  validatePoolEntryName(name: string): string {
    return validatePoolEntryName(name);
  }

  listSkills(): string[] {
    ensureDir(this.paths.sharedSkillsDir);
    return readdirSync(this.paths.sharedSkillsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && existsSync(join(this.paths.sharedSkillsDir, entry.name, 'SKILL.md')))
      .map((entry) => entry.name)
      .sort();
  }

  addSkill(sourceDir: string, name?: string): string {
    const absSource = resolve(sourceDir);
    const skillName = validatePoolEntryName(name ?? basename(absSource));
    const skillMd = join(absSource, 'SKILL.md');
    if (!existsSync(skillMd)) {
      throw new Error(`Invalid skill directory "${absSource}": missing SKILL.md`);
    }
    const dest = resolveContainedPoolPath(this.paths.sharedSkillsDir, skillName);
    ensureDir(this.paths.sharedSkillsDir);
    cpSync(absSource, dest, { recursive: true, force: true });
    return skillName;
  }

  removeSkill(name: string): void {
    const target = resolveContainedPoolPath(this.paths.sharedSkillsDir, name);
    if (existsSync(target)) {
      rmSync(target, { recursive: true, force: true });
    }
  }

  listRules(): string[] {
    ensureDir(this.paths.sharedRulesDir);
    return readdirSync(this.paths.sharedRulesDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
      .map((entry) => entry.name)
      .sort();
  }

  addRule(sourceFile: string, name?: string): string {
    const absSource = resolve(sourceFile);
    if (!existsSync(absSource)) {
      throw new Error(`Rule file does not exist: "${absSource}"`);
    }
    const rawName = validatePoolEntryName(name ?? basename(absSource));
    const ruleName = rawName.endsWith('.md') ? rawName : `${rawName}.md`;
    const dest = resolveContainedPoolPath(this.paths.sharedRulesDir, ruleName);
    ensureDir(this.paths.sharedRulesDir);
    cpSync(absSource, dest, { force: true });
    return ruleName;
  }

  removeRule(name: string): void {
    const clean = validatePoolEntryName(name);
    const ruleName = clean.endsWith('.md') ? clean : `${clean}.md`;
    const target = resolveContainedPoolPath(this.paths.sharedRulesDir, ruleName);
    if (existsSync(target)) {
      rmSync(target, { force: true });
    }
  }

  loadMcpPool(): SharedMcpPool {
    if (!existsSync(this.paths.sharedMcpPoolFile)) {
      return SharedMcpPoolSchema.parse({});
    }
    return readJsonValidated(this.paths.sharedMcpPoolFile, SharedMcpPoolSchema);
  }

  listMcpServers(): Record<string, McpServerSpec> {
    return this.loadMcpPool().servers;
  }

  addMcpServer(name: string, spec: McpServerSpec): void {
    const validName = validatePoolEntryName(name);
    if (validName === 'hermes-memory') {
      throw new Error('Cannot register reserved MCP server name "hermes-memory"');
    }
    const validated = McpServerSpecSchema.parse(spec);
    const pool = this.loadMcpPool();
    pool.servers[validName] = validated;
    writeJsonAtomic(this.paths.sharedMcpPoolFile, pool, { mode: 0o600 });
  }

  removeMcpServer(name: string): boolean {
    const validName = validatePoolEntryName(name);
    const pool = this.loadMcpPool();
    if (!(validName in pool.servers)) return false;

    const mountedBy = this.findBotsMountingMcp(validName);
    if (mountedBy.length > 0) {
      throw new Error(
        `Cannot remove shared MCP server "${validName}": currently mounted by bot(s): ${mountedBy.join(', ')}`,
      );
    }

    delete pool.servers[validName];
    writeJsonAtomic(this.paths.sharedMcpPoolFile, pool, { mode: 0o600 });
    return true;
  }

  private findBotsMountingMcp(mcpName: string): string[] {
    const botsDir = this.paths.botsDir;
    if (!existsSync(botsDir)) return [];
    const mountedBy: string[] = [];
    for (const entry of readdirSync(botsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !BotIdSchema.safeParse(entry.name).success) continue;
      const cfgPath = join(botsDir, entry.name, 'bot.json');
      if (!existsSync(cfgPath)) continue;
      try {
        const parsed = BotConfigSchema.safeParse(JSON.parse(readFileSync(cfgPath, 'utf8')));
        if (parsed.success && parsed.data.isolation.mountedSharedMcp.includes(mcpName)) {
          mountedBy.push(parsed.data.id);
        }
      } catch {
        // Ignore broken bot.json while checking mounts
      }
    }
    return mountedBy.sort();
  }
}
