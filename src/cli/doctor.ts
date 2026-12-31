import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { BotRegistry } from '../bots/bot-registry.js';
import { auditBotSkills } from '../bots/skill-auditor.js';
import { detectAgyBinary, getBotPaths, getHomePaths } from '../config/paths.js';
import { BotIdSchema, resolveSecretValue, type BotConfig } from '../config/schema.js';
import { loadGlobalConfig, reloadHomeEnv } from '../config/store.js';
import { BotSqliteStore } from '../memory/sqlite-store.js';
import { getServiceFilePath } from './service.js';

export type DoctorStatus = 'pass' | 'warn' | 'fail';

export interface DoctorCheck {
  category: string;
  name: string;
  status: DoctorStatus;
  detail: string;
  fixHint?: string;
}

export interface DoctorReport {
  ok: boolean;
  checkedAt: string;
  homeDir: string;
  checks: DoctorCheck[];
  summary: {
    pass: number;
    warn: number;
    fail: number;
  };
}

export interface DoctorOptions {
  customHome?: string;
  skipLiveGateway?: boolean;
  skipAgyProbe?: boolean;
  skipServiceProbe?: boolean;
}

export function isNodeVersionSupported(version: string): boolean {
  const parts = version.replace(/^v/, '').split('.').map((n) => Number(n));
  const major = parts[0] ?? 0;
  const minor = parts[1] ?? 0;
  return major > 22 || (major === 22 && minor >= 13);
}

function checkPosixModePrivate(filePath: string): { ok: boolean; modeOctal: string } {
  if (process.platform === 'win32') return { ok: true, modeOctal: 'n/a' };
  const st = statSync(filePath);
  const mode = st.mode & 0o777;
  const modeOctal = `0${mode.toString(8)}`;
  return { ok: (mode & 0o077) === 0, modeOctal };
}

export async function runDoctorChecks(options: DoctorOptions = {}): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];
  const homePaths = getHomePaths(options.customHome);
  reloadHomeEnv(options.customHome);

  // 1. Node.js runtime & node:sqlite
  const nodeVer = process.versions.node;
  if (isNodeVersionSupported(nodeVer)) {
    checks.push({
      category: 'Runtime',
      name: 'Node.js version',
      status: 'pass',
      detail: `v${nodeVer} (>= 22.13.0)`,
    });
  } else {
    checks.push({
      category: 'Runtime',
      name: 'Node.js version',
      status: 'fail',
      detail: `v${nodeVer} (requires >= 22.13.0 for node:sqlite)`,
      fixHint: 'Upgrade Node.js to v22.13.0 or newer.',
    });
  }

  // 2. Global config & .env permissions
  let globalConfig: ReturnType<typeof loadGlobalConfig> | null = null;
  if (existsSync(homePaths.configFile)) {
    try {
      globalConfig = loadGlobalConfig(options.customHome);
      checks.push({
        category: 'Storage',
        name: 'Global config.json',
        status: 'pass',
        detail: `${homePaths.configFile} (controlPlane=${globalConfig.controlPlane.enabled ? `${globalConfig.controlPlane.host}:${globalConfig.controlPlane.port}` : 'disabled'})`,
      });
    } catch (err) {
      checks.push({
        category: 'Storage',
        name: 'Global config.json',
        status: 'fail',
        detail: err instanceof Error ? err.message : String(err),
        fixHint: 'Run `agy-bot init` or fix syntax errors in config.json.',
      });
    }
  } else {
    checks.push({
      category: 'Storage',
      name: 'Global config.json',
      status: 'warn',
      detail: `Not initialized yet (${homePaths.configFile})`,
      fixHint: 'Run `agy-bot init` or `agy-bot setup`.',
    });
  }

  const envFile = join(homePaths.home, '.env');
  if (existsSync(envFile)) {
    const perm = checkPosixModePrivate(envFile);
    checks.push({
      category: 'Security',
      name: '.env file permissions',
      status: perm.ok ? 'pass' : 'warn',
      detail: perm.ok ? `${envFile} (${perm.modeOctal})` : `${envFile} is ${perm.modeOctal} (readable by group/other)`,
      fixHint: perm.ok ? undefined : `Run: chmod 600 ${envFile}`,
    });
  }

  // 3. Antigravity CLI (agy) binary probe
  const agyBin = detectAgyBinary(globalConfig?.agyBinary);
  if (!options.skipAgyProbe) {
    try {
      const out = execFileSync(agyBin, ['--version'], {
        encoding: 'utf8',
        timeout: 8000,
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
      checks.push({
        category: 'Runtime',
        name: 'Antigravity CLI (agy)',
        status: 'pass',
        detail: `${agyBin} (${out || 'available'})`,
      });
    } catch (err) {
      checks.push({
        category: 'Runtime',
        name: 'Antigravity CLI (agy)',
        status: 'fail',
        detail: `Unable to execute "${agyBin}": ${err instanceof Error ? err.message : String(err)}`,
        fixHint: 'Install Antigravity CLI (`agy`), run `agy login`, or set AGY_BIN.',
      });
    }
  }

  // 4. Bots, credentials, isolation, SQLite, and skills (fault-tolerant against a single corrupt bot.json)
  const registry = new BotRegistry(options.customHome);
  const bots: BotConfig[] = [];
  let brokenBotCount = 0;
  if (existsSync(homePaths.botsDir)) {
    const entries = readdirSync(homePaths.botsDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (!BotIdSchema.safeParse(entry.name).success) {
        checks.push({
          category: `Bot:${entry.name}`,
          name: 'Bot directory name',
          status: 'warn',
          detail: `Directory "${entry.name}" is not a valid botId and will be skipped`,
        });
        continue;
      }
      const botConfigFile = join(homePaths.botsDir, entry.name, 'bot.json');
      if (!existsSync(botConfigFile)) continue;
      try {
        bots.push(registry.getBot(entry.name));
      } catch (err) {
        brokenBotCount += 1;
        checks.push({
          category: `Bot:${entry.name}`,
          name: 'Bot configuration (bot.json)',
          status: 'fail',
          detail: `Failed to load ${botConfigFile}: ${err instanceof Error ? err.message : String(err)}`,
          fixHint: `Fix JSON/schema errors in ${botConfigFile} or restore from git history.`,
        });
      }
    }
  }
  if (bots.length === 0 && brokenBotCount === 0) {
    checks.push({
      category: 'Bots',
      name: 'Configured bots',
      status: 'warn',
      detail: 'No bots configured yet',
      fixHint: 'Run `agy-bot setup` or `agy-bot onboard` to create your first bot.',
    });
  } else {
    for (const bot of bots) {
      const paths = getBotPaths(bot.id, options.customHome);
      // Verify SQLite opens cleanly
      let store: BotSqliteStore | null = null;
      try {
        store = BotSqliteStore.forBot(bot.id, options.customHome);
        const memCount = store.listMemoryNotes().length;
        const cronCount = store.listCronJobs().length;
        checks.push({
          category: `Bot:${bot.id}`,
          name: 'State database & workspace',
          status: 'pass',
          detail: `${memCount} memories, ${cronCount} cron jobs, ${bot.channels.length} channel(s)`,
        });

        // Quick skill audit summary
        const skillAudit = auditBotSkills(bot.id, store, { customHome: options.customHome });
        if (skillAudit.summary.errors > 0) {
          checks.push({
            category: `Bot:${bot.id}`,
            name: 'Skills audit',
            status: 'fail',
            detail: `${skillAudit.summary.errors} error(s), ${skillAudit.summary.warnings} warning(s)`,
            fixHint: `Run \`agy-bot skills audit ${bot.id}\` for details.`,
          });
        } else if (skillAudit.summary.warnings > 0) {
          checks.push({
            category: `Bot:${bot.id}`,
            name: 'Skills audit',
            status: 'warn',
            detail: `${skillAudit.summary.total} skills, ${skillAudit.summary.warnings} warning(s)`,
            fixHint: `Run \`agy-bot skills audit ${bot.id}\` for details.`,
          });
        } else {
          checks.push({
            category: `Bot:${bot.id}`,
            name: 'Skills audit',
            status: 'pass',
            detail: `${skillAudit.summary.total} skills healthy`,
          });
        }
      } catch (err) {
        checks.push({
          category: `Bot:${bot.id}`,
          name: 'State database',
          status: 'fail',
          detail: err instanceof Error ? err.message : String(err),
        });
      } finally {
        store?.close();
      }

      // Check isolated Gemini dir permissions
      if (existsSync(paths.geminiIsolatedDir)) {
        const perm = checkPosixModePrivate(paths.geminiIsolatedDir);
        if (!perm.ok) {
          checks.push({
            category: `Bot:${bot.id}`,
            name: 'Isolated dir permissions',
            status: 'warn',
            detail: `${paths.geminiIsolatedDir} is ${perm.modeOctal}`,
            fixHint: `Run: chmod 700 ${paths.geminiIsolatedDir}`,
          });
        }
      }

      // Channel credentials & access policy audit
      for (const ch of bot.channels) {
        if (!ch.enabled) continue;
        try {
          if (ch.type === 'feishu') {
            resolveSecretValue(ch.appId);
            resolveSecretValue(ch.appSecret);
          } else {
            resolveSecretValue(ch.botToken);
          }
          const openDmWarn = ch.access.dmPolicy === 'open';
          checks.push({
            category: `Bot:${bot.id}`,
            name: `Channel ${ch.id} (${ch.type})`,
            status: openDmWarn ? 'warn' : 'pass',
            detail: openDmWarn
              ? 'Credentials resolved, but dmPolicy="open" allows any DM sender'
              : `Credentials resolved (dmPolicy=${ch.access.dmPolicy}, groupPolicy=${ch.access.groupPolicy})`,
            fixHint: openDmWarn
              ? 'For production security, switch dmPolicy to "allowlist" and add your user ID.'
              : undefined,
          });
        } catch (err) {
          checks.push({
            category: `Bot:${bot.id}`,
            name: `Channel ${ch.id} (${ch.type})`,
            status: 'fail',
            detail: err instanceof Error ? err.message : String(err),
            fixHint: `Ensure the referenced environment variable is set in ${envFile}.`,
          });
        }
      }
    }
  }

  // 5. Running gateway probe
  if (!options.skipLiveGateway && globalConfig?.controlPlane.enabled) {
    const baseUrl = `http://${globalConfig.controlPlane.host}:${globalConfig.controlPlane.port}`;
    try {
      const resp = await fetch(`${baseUrl}/api/v1/status`, {
        headers: { authorization: `Bearer ${globalConfig.controlPlane.token}` },
        signal: AbortSignal.timeout(3000),
      });
      if (resp.ok) {
        const data = (await resp.json()) as {
          bots?: Array<{
            id: string;
            channels: Array<{ id: string; type: string; connected: boolean; state: string }>;
          }>;
        };
        const channels = (data.bots ?? []).flatMap((b) => b.channels);
        const connectedCount = channels.filter((c) => c.connected).length;
        checks.push({
          category: 'Gateway',
          name: 'Control Plane API',
          status: channels.length === 0 || connectedCount === channels.length ? 'pass' : 'warn',
          detail: `Reachable at ${baseUrl} (${connectedCount}/${channels.length} channels connected)`,
        });
      } else {
        await resp.body?.cancel().catch(() => undefined);
        checks.push({
          category: 'Gateway',
          name: 'Control Plane API',
          status: 'warn',
          detail: `HTTP ${resp.status} at ${baseUrl}`,
        });
      }
    } catch {
      checks.push({
        category: 'Gateway',
        name: 'Control Plane API',
        status: 'warn',
        detail: `Not currently running at ${baseUrl}`,
        fixHint: 'Start gateway via `agy-bot start` or `agy-bot service start`.',
      });
    }
  }

  // 6. OS service definition presence
  if (!options.skipServiceProbe) {
    const svcPath = getServiceFilePath();
    if (svcPath) {
      const installed = existsSync(svcPath);
      checks.push({
        category: 'Service',
        name: process.platform === 'darwin' ? 'launchd LaunchAgent' : 'systemd user unit',
        status: installed ? 'pass' : 'warn',
        detail: installed ? `Installed (${svcPath})` : `Not installed (${svcPath})`,
        fixHint: installed ? undefined : 'Run `agy-bot service install` to enable auto-start.',
      });
    }
  }

  const summary = {
    pass: checks.filter((c) => c.status === 'pass').length,
    warn: checks.filter((c) => c.status === 'warn').length,
    fail: checks.filter((c) => c.status === 'fail').length,
  };

  return {
    ok: summary.fail === 0,
    checkedAt: new Date().toISOString(),
    homeDir: homePaths.home,
    checks,
    summary,
  };
}

export function formatDoctorReport(report: DoctorReport): string {
  const lines: string[] = [
    `agy-bot doctor — ${report.homeDir}`,
    `Summary: ${report.summary.pass} passed, ${report.summary.warn} warning(s), ${report.summary.fail} failed`,
    '',
  ];

  for (const c of report.checks) {
    const icon = c.status === 'pass' ? '✅' : c.status === 'warn' ? '⚠️' : '❌';
    lines.push(`${icon} [${c.category}] ${c.name}: ${c.detail}`);
    if (c.fixHint) {
      lines.push(`   ↳ Hint: ${c.fixHint}`);
    }
  }

  return lines.join('\n');
}
