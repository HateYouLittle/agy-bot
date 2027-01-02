import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveAgyBotHome } from '../config/paths.js';
import { loadGlobalConfig } from '../config/store.js';

export const SYSTEMD_SERVICE_NAME = 'agy-bot.service';
export const LAUNCHD_LABEL = 'com.agy-bot.gateway';
export const SYSTEMD_SAFE_RESTART_DELAY = '30s';

export interface DrainControlPlaneResult {
  reachable: boolean;
  ok: boolean;
  httpStatus?: number;
  state: string;
  drained: boolean;
  remaining: string[];
  durationMs: number;
  error?: string;
}

export interface SafeRestartOptions {
  timeoutSec?: number;
  force?: boolean;
  customHome?: string;
  platform?: NodeJS.Platform;
  drainFn?: (opts: { customHome?: string; timeoutSec: number }) => Promise<DrainControlPlaneResult>;
  restartFn?: (opts: { customHome?: string; platform: NodeJS.Platform }) => void;
  logFn?: (line: string) => void;
}

export interface SafeRestartResult {
  restarted: boolean;
  drain: DrainControlPlaneResult;
  message: string;
}

export interface ServiceTemplateOptions {
  nodeBin: string;
  cliEntry: string;
  homeDir: string;
  pathEnv?: string;
}

export function resolveDefaultCliEntry(): string {
  const thisFile = fileURLToPath(import.meta.url);
  // dist/src/cli/service.js -> dist/bin/agy-bot.js
  const candidate = resolve(dirname(thisFile), '..', '..', 'bin', 'agy-bot.js');
  if (existsSync(candidate)) return candidate;
  return resolve(process.cwd(), 'dist', 'bin', 'agy-bot.js');
}

export function getServiceFilePath(platform = process.platform, userHome = homedir()): string | null {
  if (platform === 'linux') {
    return join(userHome, '.config', 'systemd', 'user', SYSTEMD_SERVICE_NAME);
  }
  if (platform === 'darwin') {
    return join(userHome, 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`);
  }
  return null;
}

function assertNoLineBreaks(value: string, label: string): void {
  if (/[\r\n\0]/.test(value)) {
    throw new Error(`Invalid ${label}: must not contain CR, LF, or NUL characters`);
  }
}

function escapeSystemdArg(value: string, label: string): string {
  assertNoLineBreaks(value, label);
  const escaped = value.replace(/%/g, '%%').replace(/\$/g, '$$$$');
  if (escaped.length === 0 || /[\s"'\\;$]/.test(value)) {
    const quoted = escaped.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    return `"${quoted}"`;
  }
  return escaped;
}

function formatSystemdEnvLine(key: string, value: string): string {
  assertNoLineBreaks(value, `environment variable ${key}`);
  const escaped = value.replace(/%/g, '%%').replace(/\$/g, '$$$$');
  if (escaped.length === 0 || /[\s"'\\;$]/.test(value)) {
    const quoted = escaped.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    return `Environment="${key}=${quoted}"`;
  }
  return `Environment=${key}=${escaped}`;
}

export function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function renderSystemdUnit(opts: ServiceTemplateOptions): string {
  const execParts = [
    escapeSystemdArg(opts.nodeBin, 'nodeBin'),
    escapeSystemdArg(opts.cliEntry, 'cliEntry'),
    '--home',
    escapeSystemdArg(opts.homeDir, 'homeDir'),
    'start',
  ];
  const homeEnvLine = formatSystemdEnvLine('AGY_BOT_HOME', opts.homeDir);
  const pathLine = opts.pathEnv ? `${formatSystemdEnvLine('PATH', opts.pathEnv)}\n` : '';
  return `[Unit]
Description=agy-bot multi-bot IM gateway (Antigravity CLI)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=${execParts.join(' ')}
${homeEnvLine}
${pathLine}Restart=on-failure
RestartSec=5
KillMode=control-group

[Install]
WantedBy=default.target
`;
}

export function renderLaunchdPlist(opts: ServiceTemplateOptions): string {
  assertNoLineBreaks(opts.nodeBin, 'nodeBin');
  assertNoLineBreaks(opts.cliEntry, 'cliEntry');
  assertNoLineBreaks(opts.homeDir, 'homeDir');
  if (opts.pathEnv !== undefined) {
    assertNoLineBreaks(opts.pathEnv, 'pathEnv');
  }
  const logDir = join(opts.homeDir, 'logs');
  const pathEntry = opts.pathEnv
    ? `    <key>PATH</key>\n    <string>${escapeXml(opts.pathEnv)}</string>\n`
    : '';
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(LAUNCHD_LABEL)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${escapeXml(opts.nodeBin)}</string>
    <string>${escapeXml(opts.cliEntry)}</string>
    <string>--home</string>
    <string>${escapeXml(opts.homeDir)}</string>
    <string>start</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>AGY_BOT_HOME</key>
    <string>${escapeXml(opts.homeDir)}</string>
${pathEntry}  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${escapeXml(join(logDir, 'gateway.stdout.log'))}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(join(logDir, 'gateway.stderr.log'))}</string>
</dict>
</plist>
`;
}

export function installBackgroundService(customHome?: string): { serviceFile: string; message: string } {
  const serviceFile = getServiceFilePath();
  if (!serviceFile) {
    throw new Error(`Unsupported platform "${process.platform}" for service management.`);
  }
  const homeDir = resolveAgyBotHome(customHome);
  const opts: ServiceTemplateOptions = {
    nodeBin: process.execPath,
    cliEntry: resolveDefaultCliEntry(),
    homeDir,
    pathEnv: process.env.PATH,
  };

  mkdirSync(dirname(serviceFile), { recursive: true });
  if (process.platform === 'linux') {
    writeFileSync(serviceFile, renderSystemdUnit(opts), 'utf8');
    execFileSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'inherit' });
    execFileSync('systemctl', ['--user', 'enable', '--now', SYSTEMD_SERVICE_NAME], { stdio: 'inherit' });
    return {
      serviceFile,
      message: `Installed and started systemd user unit: ${serviceFile}`,
    };
  }

  mkdirSync(join(homeDir, 'logs'), { recursive: true });
  writeFileSync(serviceFile, renderLaunchdPlist(opts), 'utf8');
  spawnSync('launchctl', ['unload', serviceFile], { stdio: 'ignore' });
  execFileSync('launchctl', ['load', '-w', serviceFile], { stdio: 'inherit' });
  return {
    serviceFile,
    message: `Installed and loaded launchd agent: ${serviceFile}`,
  };
}

export function uninstallBackgroundService(): string {
  const serviceFile = getServiceFilePath();
  if (!serviceFile) {
    throw new Error(`Unsupported platform "${process.platform}" for service management.`);
  }
  if (process.platform === 'linux') {
    spawnSync('systemctl', ['--user', 'disable', '--now', SYSTEMD_SERVICE_NAME], { stdio: 'inherit' });
    if (existsSync(serviceFile)) rmSync(serviceFile);
    spawnSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'inherit' });
    return `Uninstalled systemd user unit: ${serviceFile}`;
  }
  spawnSync('launchctl', ['unload', '-w', serviceFile], { stdio: 'inherit' });
  if (existsSync(serviceFile)) rmSync(serviceFile);
  return `Uninstalled launchd agent: ${serviceFile}`;
}

export function controlBackgroundService(
  action: 'start' | 'stop' | 'restart' | 'status' | 'logs',
  options?: { lines?: number; follow?: boolean; customHome?: string },
): void {
  if (process.platform === 'linux') {
    if (action === 'logs') {
      const args = ['--user', '-u', SYSTEMD_SERVICE_NAME, '-n', String(options?.lines ?? 60), '--no-pager'];
      if (options?.follow) args.push('-f');
      spawnSync('journalctl', args, { stdio: 'inherit' });
      return;
    }
    const res = spawnSync('systemctl', ['--user', action, SYSTEMD_SERVICE_NAME, ...(action === 'status' ? ['--no-pager'] : [])], {
      stdio: 'inherit',
    });
    if (res.status && res.status !== 0) {
      process.exitCode = res.status;
    }
    return;
  }

  if (process.platform === 'darwin') {
    const serviceFile = getServiceFilePath()!;
    if (action === 'start') {
      execFileSync('launchctl', ['load', '-w', serviceFile], { stdio: 'inherit' });
    } else if (action === 'stop') {
      execFileSync('launchctl', ['unload', serviceFile], { stdio: 'inherit' });
    } else if (action === 'restart') {
      spawnSync('launchctl', ['unload', serviceFile], { stdio: 'ignore' });
      execFileSync('launchctl', ['load', '-w', serviceFile], { stdio: 'inherit' });
    } else if (action === 'status') {
      spawnSync('launchctl', ['list', LAUNCHD_LABEL], { stdio: 'inherit' });
    } else if (action === 'logs') {
      const logFile = join(resolveAgyBotHome(options?.customHome), 'logs', 'gateway.stdout.log');
      const args = ['-n', String(options?.lines ?? 60)];
      if (options?.follow) args.push('-f');
      args.push(logFile);
      spawnSync('tail', args, { stdio: 'inherit' });
    }
    return;
  }

  throw new Error(`Unsupported platform "${process.platform}" for service management.`);
}

export async function requestControlPlaneDrain(opts?: {
  customHome?: string;
  timeoutSec?: number;
  shutdown?: boolean;
  fetchImpl?: typeof fetch;
}): Promise<DrainControlPlaneResult> {
  const cfg = loadGlobalConfig(opts?.customHome);
  if (!cfg.controlPlane.enabled) {
    return {
      reachable: false,
      ok: false,
      state: 'disabled',
      drained: false,
      remaining: [],
      durationMs: 0,
      error: 'Control Plane is disabled in config.json',
    };
  }
  const timeoutSec = Math.max(1, Math.min(300, opts?.timeoutSec ?? 30));
  const url = `http://${cfg.controlPlane.host}:${cfg.controlPlane.port}/api/v1/drain`;
  const fetchFn = opts?.fetchImpl ?? fetch;
  try {
    const resp = await fetchFn(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${cfg.controlPlane.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        timeoutMs: timeoutSec * 1000,
        shutdown: Boolean(opts?.shutdown),
      }),
      signal: AbortSignal.timeout((timeoutSec + 10) * 1000),
    });
    const text = await resp.text();
    let data: Record<string, unknown> = {};
    try {
      data = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      data = {};
    }
    if (!resp.ok) {
      return {
        reachable: true,
        ok: false,
        httpStatus: resp.status,
        state: 'error',
        drained: false,
        remaining: [],
        durationMs: 0,
        error: typeof data.error === 'string' ? data.error : `HTTP ${resp.status}`,
      };
    }
    return {
      reachable: true,
      ok: data.ok !== false,
      httpStatus: resp.status,
      state: typeof data.state === 'string' ? data.state : 'draining',
      drained: Boolean(data.drained),
      remaining: Array.isArray(data.remaining) ? data.remaining.map(String) : [],
      durationMs: Number(data.durationMs ?? 0) || 0,
    };
  } catch (err) {
    return {
      reachable: false,
      ok: false,
      state: 'unreachable',
      drained: false,
      remaining: [],
      durationMs: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function safeRestartBackgroundService(
  opts: SafeRestartOptions = {},
): Promise<SafeRestartResult> {
  const timeoutSec = Math.max(1, Math.min(300, opts.timeoutSec ?? 30));
  const platform = opts.platform ?? process.platform;
  const log = opts.logFn ?? ((line: string) => console.log(line));
  const drainFn =
    opts.drainFn ??
    ((p: { customHome?: string; timeoutSec: number }) =>
      requestControlPlaneDrain({ customHome: p.customHome, timeoutSec: p.timeoutSec }));

  log(`[safe-restart] Requesting Control Plane drain (timeout=${timeoutSec}s)...`);
  const drain = await drainFn({ customHome: opts.customHome, timeoutSec });

  if (drain.reachable && !drain.ok) {
    const message = `Drain request failed (${drain.error ?? `HTTP ${drain.httpStatus ?? 'error'}`}); aborting restart to protect in-flight work.`;
    log(`[safe-restart] ${message}`);
    return { restarted: false, drain, message };
  }

  if (drain.reachable) {
    log(
      `[safe-restart] Drain finished: drained=${drain.drained} state=${drain.state} durationMs=${drain.durationMs} remaining=${drain.remaining.length}`,
    );
    if (drain.remaining.length > 0) {
      log(`[safe-restart] Remaining in-flight work: ${drain.remaining.join(', ')}`);
      if (!opts.force) {
        const message = `Aborting restart because ${drain.remaining.length} task(s) are still in flight (use --force to override).`;
        log(`[safe-restart] ${message}`);
        return { restarted: false, drain, message };
      }
      log('[safe-restart] --force set; proceeding with restart despite remaining in-flight work.');
    }
  } else {
    log(
      `[safe-restart] Control Plane unreachable (${drain.error ?? 'offline'}); proceeding with service restart.`,
    );
  }

  const performRestart =
    opts.restartFn ??
    ((p: { customHome?: string; platform: NodeJS.Platform }) => {
      if (p.platform === 'linux') {
        const res = spawnSync(
          'systemd-run',
          [
            '--user',
            `--on-active=${SYSTEMD_SAFE_RESTART_DELAY}`,
            'systemctl',
            '--user',
            'restart',
            SYSTEMD_SERVICE_NAME,
          ],
          { stdio: 'inherit' },
        );
        if (res.error || res.status !== 0) {
          const reason = res.error?.message ?? `status=${res.status} signal=${res.signal}`;
          throw new Error(
            `systemd-run failed (${reason}); refusing synchronous restart of ${SYSTEMD_SERVICE_NAME}`,
          );
        }
        return;
      }
      controlBackgroundService('restart', { customHome: p.customHome });
    });

  performRestart({ customHome: opts.customHome, platform });
  const message =
    platform === 'linux'
      ? `Scheduled drained restart via systemd-run (--on-active=${SYSTEMD_SAFE_RESTART_DELAY}) for ${SYSTEMD_SERVICE_NAME}.`
      : `Completed drained restart for ${LAUNCHD_LABEL}.`;
  log(`[safe-restart] ${message}`);
  return { restarted: true, drain, message };
}
