import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import type { ZodType, ZodTypeDef } from 'zod';
import { detectAgyBinary, getHomePaths } from './paths.js';
import { GlobalConfigSchema, SharedMcpPoolSchema, type GlobalConfig, type SharedMcpPool } from './schema.js';

export function loadHomeEnv(customHome?: string, overwrite = false): void {
  const { home } = getHomePaths(customHome);
  const envFile = join(home, '.env');
  if (!existsSync(envFile)) return;
  const lines = readFileSync(envFile, 'utf8').split('\n');
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (val.length >= 2 && val.startsWith('"') && val.endsWith('"')) {
      try {
        const parsed = JSON.parse(val);
        val = typeof parsed === 'string' ? parsed : val.slice(1, -1);
      } catch {
        val = val.slice(1, -1);
      }
    } else if (val.length >= 2 && val.startsWith("'") && val.endsWith("'")) {
      val = val.slice(1, -1);
    }
    if (overwrite || !(key in process.env)) {
      process.env[key] = val;
    }
  }
}

export function reloadHomeEnv(customHome?: string): void {
  loadHomeEnv(customHome, true);
}

export function upsertHomeEnvSecret(key: string, value: string, customHome?: string): string {
  const cleanKey = key.trim();
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(cleanKey)) {
    throw new Error(`Invalid environment variable name: "${key}"`);
  }
  const { home } = getHomePaths(customHome);
  ensureDir(home);
  const envFile = join(home, '.env');
  const escaped = JSON.stringify(value);
  const lines = existsSync(envFile)
    ? readFileSync(envFile, 'utf8').split('\n')
    : [];

  let replaced = false;
  const nextLines = lines.map((raw) => {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) return raw;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) return raw;
    if (trimmed.slice(0, eq).trim() === cleanKey) {
      replaced = true;
      return `${cleanKey}=${escaped}`;
    }
    return raw;
  });

  if (!replaced) {
    if (nextLines.length > 0 && nextLines[nextLines.length - 1] !== '') {
      nextLines.push(`${cleanKey}=${escaped}`);
    } else if (nextLines.length > 0) {
      nextLines[nextLines.length - 1] = `${cleanKey}=${escaped}`;
    } else {
      nextLines.push(`${cleanKey}=${escaped}`);
    }
  }

  writeTextAtomic(
    envFile,
    `${nextLines.filter((l, idx) => idx < nextLines.length - 1 || l !== '').join('\n')}\n`,
    { mode: 0o600 },
  );
  process.env[cleanKey] = value;
  return `env:${cleanKey}`;
}

export function ensureDir(dirPath: string): void {
  if (!existsSync(dirPath)) {
    mkdirSync(dirPath, { recursive: true });
  }
}

export function writeJsonAtomic(
  filePath: string,
  data: unknown,
  options?: { mode?: number },
): void {
  ensureDir(dirname(filePath));
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, {
      encoding: 'utf8',
      mode: options?.mode,
    });
    if (options?.mode !== undefined) {
      chmodSync(tmpPath, options.mode);
    }
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

export function writeTextAtomic(
  filePath: string,
  text: string,
  options?: { mode?: number },
): void {
  ensureDir(dirname(filePath));
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(tmpPath, text, {
      encoding: 'utf8',
      mode: options?.mode,
    });
    if (options?.mode !== undefined) {
      chmodSync(tmpPath, options.mode);
    }
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

export function readJsonValidated<T>(filePath: string, schema: ZodType<T, ZodTypeDef, unknown>): T {
  const raw = readFileSync(filePath, 'utf8');
  const parsed = JSON.parse(raw) as unknown;
  return schema.parse(parsed);
}

function readAndMigrateGlobalConfig(configFile: string): GlobalConfig {
  const raw = readFileSync(configFile, 'utf8');
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  let migrated = false;
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const cp = parsed.controlPlane;
    if (
      cp &&
      typeof cp === 'object' &&
      !Array.isArray(cp) &&
      typeof (cp as Record<string, unknown>).token === 'string' &&
      /^0+$/.test(((cp as Record<string, unknown>).token as string).trim())
    ) {
      parsed.controlPlane = {
        ...(cp as Record<string, unknown>),
        token: randomBytes(24).toString('hex'),
      };
      migrated = true;
    }
  }
  const validated = GlobalConfigSchema.parse(parsed);
  if (migrated) {
    writeJsonAtomic(configFile, validated, { mode: 0o600 });
  }
  return validated;
}

export function initHomeStorage(customHome?: string): GlobalConfig {
  loadHomeEnv(customHome);
  const paths = getHomePaths(customHome);
  ensureDir(paths.home);
  ensureDir(paths.sharedDir);
  ensureDir(paths.sharedSkillsDir);
  ensureDir(paths.sharedRulesDir);
  ensureDir(paths.botsDir);

  if (!existsSync(paths.sharedMcpPoolFile)) {
    const emptyPool: SharedMcpPool = SharedMcpPoolSchema.parse({});
    writeJsonAtomic(paths.sharedMcpPoolFile, emptyPool, { mode: 0o600 });
  }

  if (existsSync(paths.configFile)) {
    return readAndMigrateGlobalConfig(paths.configFile);
  }

  const config = GlobalConfigSchema.parse({
    version: 1,
    agyBinary: detectAgyBinary(),
    controlPlane: {
      enabled: true,
      host: '127.0.0.1',
      port: 18790,
      token: randomBytes(24).toString('hex'),
    },
    logging: { level: 'info' },
  });
  writeJsonAtomic(paths.configFile, config, { mode: 0o600 });
  return config;
}

export function loadGlobalConfig(customHome?: string): GlobalConfig {
  loadHomeEnv(customHome);
  const paths = getHomePaths(customHome);
  if (!existsSync(paths.configFile)) {
    return initHomeStorage(customHome);
  }
  return readAndMigrateGlobalConfig(paths.configFile);
}

export function saveGlobalConfig(config: GlobalConfig, customHome?: string): void {
  const paths = getHomePaths(customHome);
  const validated = GlobalConfigSchema.parse(config);
  writeJsonAtomic(paths.configFile, validated, { mode: 0o600 });
}
