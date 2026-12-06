import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ensureIsolatedDirPermissions,
  isGeminiAuthFilename,
  syncIsolatedGeminiAuthFiles,
} from '../../src/bots/workspace-sync.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    // Restore writable+executable perms before cleanup in case a test left 0600 dirs
    ensureIsolatedDirPermissions(dir);
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Linux isolated Gemini auth symlink & permission repair', () => {
  it('matches auth filenames and excludes logs/dbs/temp files', () => {
    expect(isGeminiAuthFilename('oauth_creds.json')).toBe(true);
    expect(isGeminiAuthFilename('oauth_token.json')).toBe(true);
    expect(isGeminiAuthFilename('auth.json')).toBe(true);
    expect(isGeminiAuthFilename('google_accounts.json')).toBe(true);
    expect(isGeminiAuthFilename('mcp_config.json')).toBe(false);
    expect(isGeminiAuthFilename('oauth_token.log')).toBe(false);
    expect(isGeminiAuthFilename('tokens.db')).toBe(false);
    expect(isGeminiAuthFilename('creds.json.tmp')).toBe(false);
  });

  it('symlinks only auth files from safe subdirs and never exposes host config/skills', () => {
    const root = mkdtempSync(join(tmpdir(), 'agy-bot-auth-sync-'));
    tempDirs.push(root);
    const hostGemini = join(root, 'host-gemini');
    const isolatedGemini = join(root, 'isolated-gemini');

    mkdirSync(join(hostGemini, 'antigravity-cli'), { recursive: true });
    mkdirSync(join(hostGemini, 'antigravity'), { recursive: true });
    mkdirSync(join(hostGemini, 'config'), { recursive: true });
    mkdirSync(join(hostGemini, 'skills'), { recursive: true });
    mkdirSync(isolatedGemini, { recursive: true });

    writeFileSync(join(hostGemini, 'oauth_creds.json'), '{"access_token":"a1"}');
    writeFileSync(join(hostGemini, 'antigravity-cli', 'oauth_token.json'), '{"refresh":"r1"}');
    writeFileSync(join(hostGemini, 'antigravity', 'auth.json'), '{"user":"u1"}');
    writeFileSync(join(hostGemini, 'antigravity-cli', 'cli.log'), 'noise');
    writeFileSync(join(hostGemini, 'config', 'mcp_config.json'), '{"mcpServers":{}}');
    writeFileSync(join(hostGemini, 'config', 'oauth_token.json'), 'should-not-copy-from-config');

    // Existing real file inside isolated directory must be preserved (never overwritten by symlink)
    writeFileSync(join(isolatedGemini, 'google_accounts.json'), '{"local":true}');
    writeFileSync(join(hostGemini, 'google_accounts.json'), '{"host":true}');

    const linked1 = syncIsolatedGeminiAuthFiles(hostGemini, isolatedGemini);
    expect([...linked1].sort()).toEqual(
      [
        join(isolatedGemini, 'antigravity', 'auth.json'),
        join(isolatedGemini, 'antigravity-cli', 'oauth_token.json'),
        join(isolatedGemini, 'oauth_creds.json'),
      ].sort(),
    );

    expect(lstatSync(join(isolatedGemini, 'oauth_creds.json')).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(isolatedGemini, 'oauth_creds.json'))).toBe(
      join(hostGemini, 'oauth_creds.json'),
    );
    expect(readFileSync(join(isolatedGemini, 'google_accounts.json'), 'utf8')).toBe('{"local":true}');
    expect(() => lstatSync(join(isolatedGemini, 'config', 'mcp_config.json'))).toThrow();
    expect(() => lstatSync(join(isolatedGemini, 'config', 'oauth_token.json'))).toThrow();
    expect(() => lstatSync(join(isolatedGemini, 'antigravity-cli', 'cli.log'))).toThrow();

    // Idempotent second run produces zero redundant edits
    const linked2 = syncIsolatedGeminiAuthFiles(hostGemini, isolatedGemini);
    expect(linked2).toEqual([]);
  });

  it('repairs 0600 directories recursively to include 0700 without traversing external symlinks', () => {
    const root = mkdtempSync(join(tmpdir(), 'agy-bot-chmod-'));
    tempDirs.push(root);
    const isolated = join(root, 'isolated');
    const brainDir = join(isolated, 'antigravity-cli', 'brain');
    const innerDir = join(brainDir, 'conv-123');
    const externalDir = join(root, 'external-untouched');

    mkdirSync(innerDir, { recursive: true, mode: 0o755 });
    mkdirSync(externalDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(innerDir, 'artifact.md'), '# hello');

    // Simulate Linux agy creating brain/ and conv-123/ as 0600 (missing u+x)
    chmodSync(innerDir, 0o600);
    chmodSync(brainDir, 0o600);

    const repaired = ensureIsolatedDirPermissions(isolated);
    expect(repaired.sort()).toEqual([brainDir, innerDir]);

    expect(statSync(brainDir).mode & 0o700).toBe(0o700);
    expect(statSync(innerDir).mode & 0o700).toBe(0o700);
    expect(readFileSync(join(innerDir, 'artifact.md'), 'utf8')).toBe('# hello');
  });
});
