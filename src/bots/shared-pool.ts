import { cpSync, existsSync, readdirSync, rmSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { getHomePaths } from '../config/paths.js';
import { McpServerSpecSchema, SharedMcpPoolSchema, type McpServerSpec, type SharedMcpPool } from '../config/schema.js';
import { ensureDir, readJsonValidated, writeJsonAtomic } from '../config/store.js';

export class SharedPoolManager {
  constructor(private readonly customHome?: string) {}

  private get paths() {
    return getHomePaths(this.customHome);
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
    const skillName = name ?? basename(absSource);
    const skillMd = join(absSource, 'SKILL.md');
    if (!existsSync(skillMd)) {
      throw new Error(`Invalid skill directory "${absSource}": missing SKILL.md`);
    }
    const dest = join(this.paths.sharedSkillsDir, skillName);
    ensureDir(this.paths.sharedSkillsDir);
    cpSync(absSource, dest, { recursive: true, force: true });
    return skillName;
  }

  removeSkill(name: string): void {
    const target = join(this.paths.sharedSkillsDir, name);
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
    const rawName = name ?? basename(absSource);
    const ruleName = rawName.endsWith('.md') ? rawName : `${rawName}.md`;
    ensureDir(this.paths.sharedRulesDir);
    cpSync(absSource, join(this.paths.sharedRulesDir, ruleName), { force: true });
    return ruleName;
  }

  removeRule(name: string): void {
    const ruleName = name.endsWith('.md') ? name : `${name}.md`;
    const target = join(this.paths.sharedRulesDir, ruleName);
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
    const validated = McpServerSpecSchema.parse(spec);
    const pool = this.loadMcpPool();
    pool.servers[name] = validated;
    writeJsonAtomic(this.paths.sharedMcpPoolFile, pool);
  }

  removeMcpServer(name: string): boolean {
    const pool = this.loadMcpPool();
    if (!(name in pool.servers)) return false;
    delete pool.servers[name];
    writeJsonAtomic(this.paths.sharedMcpPoolFile, pool);
    return true;
  }
}
