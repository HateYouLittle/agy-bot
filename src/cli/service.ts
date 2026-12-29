import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveAgyBotHome } from '../config/paths.js';

export const SYSTEMD_SERVICE_NAME = 'agy-bot.service';
export const LAUNCHD_LABEL = 'com.agy-bot.gateway';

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
