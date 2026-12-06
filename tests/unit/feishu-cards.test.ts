import { describe, expect, it } from 'vitest';
import {
  buildApprovalCard,
  buildEvolutionProposalCard,
  buildMenuCard,
} from '../../src/channels/feishu/feishu-cards.js';
import {
  MAX_STREAM_CHARS,
  splitStreamContent,
  streamTextPrefix,
} from '../../src/channels/feishu/feishu-stream-card.js';
import { parseFeishuInboundContent } from '../../src/channels/feishu/feishu-message-utils.js';

describe('Feishu Cards & Stream Chunking', () => {
  it('builds Schema 2.0 menu card using 1-based initial_index and never selected', () => {
    const json = buildMenuCard({
      botId: 'alpha',
      botName: 'Alpha',
      sessionId: 'sess-1',
      sessionTitle: 'Demo',
      approvalPolicy: 'smart',
      memoryCount: 4,
      skillCount: 2,
      pendingProposals: 1,
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          type: 'select',
          currentValue: 'gemini-4-neon',
          options: [
            { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
            { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          ],
        },
      ],
    });
    const parsed = JSON.parse(json) as {
      schema: string;
      body: { elements: Array<Record<string, unknown>> };
    };
    expect(parsed.schema).toBe('2.0');
    const selects = parsed.body.elements.filter((e) => e.tag === 'select_static') as Array<{
      initial_index: number;
      options: Array<Record<string, unknown>>;
    }>;
    expect(selects).toHaveLength(2);
    expect(selects[0].initial_index).toBe(2);
    expect(selects[1].initial_index).toBe(1);
    expect(selects.every((s) => s.options.every((o) => !('selected' in o)))).toBe(true);
  });

  it('builds approval and evolution proposal cards with resolution updates', () => {
    const req = {
      requestId: 'perm_1',
      botId: 'alpha',
      toolTitle: 'Run bash',
      toolKind: 'execute',
      inputSummary: '{"command":"ls"}',
      options: [
        { optionId: 'allow_once', name: '允许本次', kind: 'allow_once' },
        { optionId: 'reject_once', name: '拒绝', kind: 'reject_once' },
      ],
    };
    const pendingCard = JSON.parse(buildApprovalCard(req));
    expect(pendingCard.header.template).toBe('orange');
    expect(pendingCard.config).toEqual({ update_multi: true });
    const resolvedCard = JSON.parse(
      buildApprovalCard(req, { outcome: 'selected', optionId: 'allow_once', label: '允许本次' }),
    );
    expect(resolvedCard.header.template).toBe('green');
    expect(resolvedCard.config).toEqual({ update_multi: true });
    expect(JSON.stringify(resolvedCard.body)).not.toContain('"tag":"button"');

    const evoCard = JSON.parse(
      buildEvolutionProposalCard({
        id: 'prop_1',
        botId: 'alpha',
        targetType: 'skill_create',
        targetName: 'deploy-check',
        rationale: 'Reusable checklist',
        diffText: '+ # Deploy Check',
        fullContent: '# Deploy Check',
      }),
    );
    expect(evoCard.header.template).toBe('purple');
    expect(evoCard.config).toEqual({ update_multi: true });
  });

  it('does not split UTF-16 surrogate pairs inside emojis', () => {
    const prefixText = 'a'.repeat(10) + '🚀' + 'b'.repeat(10);
    // boundary 11 lands right between high & low surrogate of 🚀
    const sliced = streamTextPrefix(prefixText, 11);
    expect(sliced).toBe('a'.repeat(10));
    expect(sliced.length).toBe(10);

    const longText = `${'x'.repeat(MAX_STREAM_CHARS - 5)}\n${'y'.repeat(100)}`;
    const chunks = splitStreamContent(longText, MAX_STREAM_CHARS);
    expect(chunks.length).toBe(2);
    expect(chunks.join('')).toBe(longText);
  });

  it('strips @mentions and extracts post/image content', () => {
    const parsedText = parseFeishuInboundContent(
      'text',
      JSON.stringify({ text: '@_user_1 hello world' }),
      [{ key: '@_user_1', id: { open_id: 'ou_bot' } }],
      'ou_bot',
    );
    expect(parsedText.mentionsBot).toBe(true);
    expect(parsedText.text).toBe('hello world');

    const parsedPost = parseFeishuInboundContent(
      'post',
      JSON.stringify({
        zh_cn: {
          title: '日报',
          content: [[{ tag: 'text', text: '进度正常' }, { tag: 'img', image_key: 'img_123' }]],
        },
      }),
    );
    expect(parsedPost.text).toBe('日报\n进度正常');
    expect(parsedPost.imageKeys).toEqual(['img_123']);
  });
});
