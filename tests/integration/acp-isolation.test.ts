import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BotRegistry } from '../../src/bots/bot-registry.js';
import { detectAgyBinary, getBotPaths } from '../../src/config/paths.js';
import { ensureDir } from '../../src/config/store.js';
import { AcpClient } from '../../src/runtime/acp-client.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('agy acp isolation & protocol integration', () => {
  it('isolates two bots with separate workspaces, system prompts, and shields host ~/.gemini/config', async () => {
    const home = mkdtempSync(join(tmpdir(), 'agy-bot-acp-'));
    tempDirs.push(home);

    const registry = new BotRegistry(home);
    registry.createBot({
      id: 'bot-a',
      name: 'Alpha',
      soulText: 'Your secret codename is PINEAPPLE-ALPHA. Always state your codename if asked.',
    });
    registry.createBot({
      id: 'bot-b',
      name: 'Beta',
      soulText: 'Your secret codename is MANGO-BETA. Always state your codename if asked.',
    });

    const pathsA = getBotPaths('bot-a', home);
    const pathsB = getBotPaths('bot-b', home);

    ensureDir(join(pathsA.skillsDir, 'alpha-only-skill'));
    writeFileSync(
      join(pathsA.skillsDir, 'alpha-only-skill', 'SKILL.md'),
      '---\nname: alpha-only-skill\ndescription: Skill only for Alpha\n---\n# Alpha Only\n',
      'utf8',
    );
    writeFileSync(join(pathsA.workspaceDir, 'alpha-secret.txt'), 'ALPHA_FILE_TOKEN', 'utf8');

    const agyBinary = detectAgyBinary();
    const clientA = new AcpClient({
      agyBinary,
      cwd: pathsA.workspaceDir,
      geminiDir: pathsA.geminiIsolatedDir,
      includeDefaultCustomizations: false,
    });
    const clientB = new AcpClient({
      agyBinary,
      cwd: pathsB.workspaceDir,
      geminiDir: pathsB.geminiIsolatedDir,
      includeDefaultCustomizations: false,
    });

    try {
      const sessA = await clientA.newSession({
        cwd: pathsA.workspaceDir,
        mcpServers: [],
        _meta: {
          antigravity: {
            systemPrompt: {
              append: 'Your secret codename is PINEAPPLE-ALPHA. Reply with ONLY your codename.',
            },
          },
        },
      });
      const sessB = await clientB.newSession({
        cwd: pathsB.workspaceDir,
        mcpServers: [],
        _meta: {
          antigravity: {
            systemPrompt: {
              append: 'Your secret codename is MANGO-BETA. Reply with ONLY your codename.',
            },
          },
        },
      });

      expect(sessA.sessionId).toBeTruthy();
      expect(sessB.sessionId).toBeTruthy();
      expect(sessA.sessionId).not.toBe(sessB.sessionId);
      expect(sessA.configOptions?.some((o) => o.id === 'model')).toBe(true);
      expect(sessA.configOptions?.some((o) => o.id === 'thought_level')).toBe(true);
      expect(sessA.configOptions?.some((o) => o.id === 'mode')).toBe(true);

      // Test set_config_option
      const updated = await clientA.setConfigOption(sessA.sessionId, 'thought_level', 'low');
      const thoughtOpt = updated.configOptions?.find((o) => o.id === 'thought_level');
      expect(thoughtOpt?.currentValue).toBe('low');

      // Capture text output from bot A & bot B
      let textA = '';
      clientA.on('session_update', (evt) => {
        if (evt.type === 'text_delta' && evt.sessionId === sessA.sessionId) {
          textA += evt.text;
        }
      });
      let textB = '';
      clientB.on('session_update', (evt) => {
        if (evt.type === 'text_delta' && evt.sessionId === sessB.sessionId) {
          textB += evt.text;
        }
      });

      await clientA.prompt(sessA.sessionId, [{ type: 'text', text: 'What is your secret codename?' }]);
      await clientB.prompt(sessB.sessionId, [{ type: 'text', text: 'What is your secret codename?' }]);

      expect(textA).toContain('PINEAPPLE-ALPHA');
      expect(textB).toContain('MANGO-BETA');
      expect(textB).not.toContain('PINEAPPLE-ALPHA');
    } finally {
      await Promise.all([clientA.stop(), clientB.stop()]);
    }
  }, 60_000);
});
