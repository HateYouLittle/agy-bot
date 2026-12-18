import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';

export function resolveAgyBotHome(customHome?: string): string {
  const raw = customHome ?? process.env.AGY_BOT_HOME ?? join(homedir(), '.agy-bot');
  return resolve(raw);
}

export interface HomePaths {
  home: string;
  configFile: string;
  sharedDir: string;
  sharedSkillsDir: string;
  sharedRulesDir: string;
  sharedMcpPoolFile: string;
  botsDir: string;
}

export function getHomePaths(customHome?: string): HomePaths {
  const home = resolveAgyBotHome(customHome);
  const sharedDir = join(home, 'shared');
  return {
    home,
    configFile: join(home, 'config.json'),
    sharedDir,
    sharedSkillsDir: join(sharedDir, 'skills'),
    sharedRulesDir: join(sharedDir, 'rules'),
    sharedMcpPoolFile: join(sharedDir, 'mcp-pool.json'),
    botsDir: join(home, 'bots'),
  };
}

export interface BotPaths {
  botId: string;
  rootDir: string;
  configFile: string;
  soulFile: string;
  userFile: string;
  memoryFile: string;
  stateDbFile: string;
  evolutionDir: string;
  proposalsDir: string;
  geminiIsolatedDir: string;
  workspaceDir: string;
  agentsDir: string;
  skillsDir: string;
  rulesDir: string;
  skillsManifestFile: string;
  rulesManifestFile: string;
  inboxDir: string;
  outboxDir: string;
  channelsDir: string;
}

export function getBotPaths(botId: string, customHome?: string): BotPaths {
  const { botsDir } = getHomePaths(customHome);
  const rootDir = join(botsDir, botId);
  const workspaceDir = join(rootDir, 'workspace');
  const agentsDir = join(workspaceDir, '.agents');
  const evolutionDir = join(rootDir, 'evolution');
  return {
    botId,
    rootDir,
    configFile: join(rootDir, 'bot.json'),
    soulFile: join(rootDir, 'SOUL.md'),
    userFile: join(rootDir, 'USER.md'),
    memoryFile: join(rootDir, 'MEMORY.md'),
    stateDbFile: join(rootDir, 'state.db'),
    evolutionDir,
    proposalsDir: join(evolutionDir, 'proposals'),
    geminiIsolatedDir: join(rootDir, '.gemini-isolated'),
    workspaceDir,
    agentsDir,
    skillsDir: join(agentsDir, 'skills'),
    rulesDir: join(agentsDir, 'rules'),
    skillsManifestFile: join(agentsDir, 'skills.json'),
    rulesManifestFile: join(agentsDir, 'rules.json'),
    inboxDir: join(workspaceDir, 'inbox'),
    outboxDir: join(workspaceDir, 'outbox'),
    channelsDir: join(rootDir, 'channels'),
  };
}

export function detectAgyBinary(configuredPath?: string): string {
  const candidates = [
    configuredPath,
    process.env.AGY_BIN,
    '/Applications/Gemini.app/Contents/Helpers/agy',
    '/usr/local/bin/agy',
    '/opt/homebrew/bin/agy',
  ].filter((c): c is string => Boolean(c && c.trim()));

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }

  try {
    const resolved = execFileSync('which', ['agy'], { encoding: 'utf8' }).trim();
    if (resolved) return resolved;
  } catch {
    // ignore lookup miss
  }

  return 'agy';
}
