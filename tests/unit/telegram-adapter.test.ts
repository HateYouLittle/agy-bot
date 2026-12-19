import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { TelegramChannelAdapter } from '../../src/channels/telegram/telegram-adapter.js';
import type { FetchLike } from '../../src/channels/telegram/telegram-api.js';
import {
  renderTelegramHtml,
  splitTelegramText,
  TelegramCallbackRegistry,
} from '../../src/channels/telegram/telegram-render.js';
import { ChannelBindingSchema, type TelegramChannelBinding } from '../../src/config/schema.js';
import type { CardActionEvent, InboundMessage } from '../../src/semantic/types.js';

const tempDirs: string[] = [];

function createTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agy-bot-tg-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const d of tempDirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

function makeBinding(overrides?: Partial<TelegramChannelBinding>): TelegramChannelBinding {
  return ChannelBindingSchema.parse({
    id: 'tg-main-1',
    type: 'telegram',
    botToken: '123456:TEST_TOKEN',
    access: {
      dmPolicy: 'allowlist',
      allowedUsers: ['1001'],
      groupPolicy: 'mention',
      allowedGroups: [],
    },
    ...overrides,
  }) as TelegramChannelBinding;
}

describe('Telegram render & callback registry', () => {
  it('keeps callback_data strictly under Telegram 64-byte limit', () => {
    const reg = new TelegramCallbackRegistry(10);
    const id = reg.register(
      {
        kind: 'evolution',
        action: 'approve',
        botId: 'very-long-bot-identifier-name',
        proposalId: 'prop_1234567890abcdef',
      },
      'option-a',
    );
    expect(Buffer.byteLength(id, 'utf8')).toBeLessThanOrEqual(64);
    expect(reg.resolve(id)?.value.proposalId).toBe('prop_1234567890abcdef');
    expect(reg.resolve(id)?.selectedOption).toBe('option-a');
  });

  it('escapes raw HTML while preserving code blocks and markdown links', () => {
    const html = renderTelegramHtml(
      'Hello **world** <script>alert(1)</script> `x < y` [docs](https://wdshare.men/a)\n```ts\nconst a = b < c;\n```',
    );
    expect(html).toContain('<b>world</b>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('<code>x &lt; y</code>');
    expect(html).toContain('<a href="https://wdshare.men/a">docs</a>');
    expect(html).toContain('<pre><code class="language-ts">const a = b &lt; c;</code></pre>');
  });

  it('splits oversized text cleanly without dropping content', () => {
    const long = Array.from({ length: 60 }, (_, i) => `Line ${i}: ${'a'.repeat(100)}`).join('\n');
    const chunks = splitTelegramText(long, 1200);
    expect(chunks.length).toBeGreaterThan(4);
    for (const c of chunks) {
      expect(c.length).toBeLessThanOrEqual(1200);
    }
    expect(chunks.join('\n')).toContain('Line 0:');
    expect(chunks.join('\n')).toContain('Line 59:');
  });
});

describe('TelegramChannelAdapter', () => {
  it('blocks unauthorized DM before calling getFile (preflight auth)', async () => {
    const home = createTempHome();
    const apiCalls: string[] = [];
    const fetchImpl: FetchLike = async (url) => {
      apiCalls.push(String(url));
      return new Response(
        JSON.stringify({ ok: true, result: { id: 999, is_bot: true, first_name: 'Agy', username: 'agybot' } }),
        { status: 200 },
      );
    };

    const adapter = new TelegramChannelAdapter('bot1', makeBinding(), {
      customHome: home,
      fetchImpl,
      pollTimeoutSeconds: 0,
    });
    const received: InboundMessage[] = [];
    // Inject handlers via start() using an aborted getUpdates or direct call
    (adapter as unknown as { onMessageHandler: (m: InboundMessage) => Promise<void> }).onMessageHandler =
      async (m) => {
        received.push(m);
      };

    await adapter.handleUpdate({
      update_id: 1,
      message: {
        message_id: 10,
        date: 1700000000,
        chat: { id: 2002, type: 'private' },
        from: { id: 2002, is_bot: false, first_name: 'Stranger' },
        caption: 'peek my photo',
        photo: [{ file_id: 'secret_photo', file_unique_id: 'u1', width: 100, height: 100 }],
      },
    });

    expect(received).toHaveLength(0);
    expect(apiCalls.some((u) => u.includes('getFile'))).toBe(false);
  });

  it('downloads authorized photo with magic-byte MIME detection and handles inline callbacks', async () => {
    const home = createTempHome();
    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    ]);
    const sentRequests: Array<{ url: string; body?: Record<string, unknown> }> = [];
    let msgSeq = 500;

    const fetchImpl: FetchLike = async (url, init) => {
      const u = String(url);
      if (u.includes('/file/bot')) {
        return new Response(pngBytes, { status: 200 });
      }
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
      sentRequests.push({ url: u, body });
      if (u.endsWith('/getFile')) {
        return new Response(
          JSON.stringify({ ok: true, result: { file_id: 'f1', file_unique_id: 'u1', file_path: 'photos/p.jpg' } }),
          { status: 200 },
        );
      }
      if (u.endsWith('/sendMessage')) {
        msgSeq += 1;
        return new Response(
          JSON.stringify({
            ok: true,
            result: {
              message_id: msgSeq,
              date: 1700000001,
              chat: { id: Number(body?.chat_id ?? 1001), type: 'private' },
              text: String(body?.text ?? ''),
            },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
    };

    const adapter = new TelegramChannelAdapter('bot1', makeBinding(), {
      customHome: home,
      fetchImpl,
    });
    const received: InboundMessage[] = [];
    const actions: CardActionEvent[] = [];
    (adapter as unknown as { onMessageHandler: (m: InboundMessage) => Promise<void> }).onMessageHandler =
      async (m) => {
        received.push(m);
      };
    (adapter as unknown as { onCardActionHandler: (a: CardActionEvent) => Promise<Record<string, unknown>> }).onCardActionHandler =
      async (a) => {
        actions.push(a);
        return { toast: { type: 'info', content: '已批准' } };
      };

    // 1. Authorized DM with photo whose binary header is actually PNG
    await adapter.handleUpdate({
      update_id: 2,
      message: {
        message_id: 11,
        date: 1700000002,
        chat: { id: 1001, type: 'private' },
        from: { id: 1001, is_bot: false, first_name: 'Owner' },
        caption: 'inspect this',
        photo: [{ file_id: 'f1', file_unique_id: 'u1', width: 200, height: 200 }],
      },
    });

    expect(received).toHaveLength(1);
    expect(received[0].text).toBe('inspect this');
    expect(received[0].attachments).toHaveLength(1);
    expect(received[0].attachments[0].mimeType).toBe('image/png');

    // 2. Send approval card and simulate clicking the first inline button
    const cardRef = await adapter.sendApprovalCard(received[0].target, {
      requestId: 'perm_abc',
      botId: 'bot1',
      toolTitle: 'Run shell',
      toolKind: 'execute',
      inputSummary: '{"cmd":"ls"}',
      options: [{ optionId: 'allow_once', name: '允许一次', kind: 'allow_once' }],
    });
    expect(cardRef.messageId).toBe('501');

    const sendReq = sentRequests.find((r) => r.url.endsWith('/sendMessage'));
    const markup = sendReq?.body?.reply_markup as { inline_keyboard: Array<Array<{ callback_data: string }>> };
    const cbData = markup.inline_keyboard[0][0].callback_data;
    expect(cbData.startsWith('cb_')).toBe(true);

    await adapter.handleUpdate({
      update_id: 3,
      callback_query: {
        id: 'cq_1',
        from: { id: 1001, is_bot: false, first_name: 'Owner' },
        data: cbData,
        message: {
          message_id: 501,
          date: 1700000003,
          chat: { id: 1001, type: 'private' },
        },
      },
    });

    expect(actions).toHaveLength(1);
    expect(actions[0].value).toMatchObject({
      kind: 'approval',
      requestId: 'perm_abc',
      optionId: 'allow_once',
    });
    const answerCall = sentRequests.find((r) => r.url.endsWith('/answerCallbackQuery'));
    expect(answerCall?.body?.text).toBe('已批准');

    // 3. Stream open + finish + outbound artifact upload
    const stream = await adapter.openStream(received[0].target, { initialText: '思考中…' });
    await stream.setContent('Partial output');
    const res = await stream.finish('Final **answer**');
    expect(res.providerMessageIds.length).toBeGreaterThanOrEqual(1);

    const artifactFile = join(home, 'demo.txt');
    writeFileSync(artifactFile, 'hello artifact', 'utf8');
    let multipartCalled = false;
    const uploadAdapter = new TelegramChannelAdapter('bot1', makeBinding(), {
      customHome: home,
      fetchImpl: async (url, init) => {
        if (String(url).endsWith('/sendDocument') && init?.body instanceof FormData) {
          multipartCalled = true;
          return new Response(
            JSON.stringify({ ok: true, result: { message_id: 900, date: 1, chat: { id: 1001, type: 'private' } } }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
      },
    });
    await uploadAdapter.sendArtifact(received[0].target, {
      filePath: artifactFile,
      fileName: 'demo.txt',
      kind: 'file',
      caption: 'report',
    });
    expect(multipartCalled).toBe(true);
  });
});
