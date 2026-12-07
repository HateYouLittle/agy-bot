import { describe, expect, it } from 'vitest';
import {
  buildApprovalCard,
  buildEvolutionProposalCard,
  buildMenuCard,
  buildQuestionCard,
  buildUsageCard,
} from '../../src/channels/feishu/feishu-cards.js';
import { parseAgyUsageOutput } from '../../src/runtime/usage-fetcher.js';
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
    expect(json).toContain('"action":"menu_usage"');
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

  it('builds Schema 2.0 2-column dashboard card for /usage with badge levels and refresh button', () => {
    const now = new Date('2026-12-06T14:15:00Z');
    const usage = parseAgyUsageOutput(
      JSON.stringify({
        status: 'SUCCESS',
        command: {
          name: 'usage',
          data: {
            groups: [
              {
                name: 'Gemini Models',
                description: 'Models within this group: Gemini 4 Neon, Orchestrator (Neon)',
                buckets: [
                  {
                    id: 'gemini-weekly',
                    window: 'weekly',
                    remaining_fraction: 0.7,
                    reset_time: '2026-12-13T02:19:13Z',
                  },
                  {
                    id: 'gemini-5h',
                    window: '5h',
                    remaining_fraction: 0.87,
                    reset_time: '2026-12-06T19:08:42Z',
                  },
                ],
              },
              {
                name: 'Claude and GPT models',
                description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5',
                buckets: [
                  {
                    id: '3p-weekly',
                    window: 'weekly',
                    remaining_fraction: 0.99,
                    reset_time: '2026-12-09T09:10:37Z',
                  },
                  {
                    id: '3p-5h',
                    window: '5h',
                    remaining_fraction: 1,
                    reset_time: '1970-01-01T00:00:00Z',
                  },
                ],
              },
            ],
          },
        },
      }),
    );

    const cardJson = buildUsageCard(usage, { now, timeZone: 'Asia/Shanghai' });
    expect(cardJson).not.toContain('1970-01-01');
    expect(cardJson).not.toContain('█');
    expect(cardJson).not.toContain('░');

    const card = JSON.parse(cardJson) as {
      schema: string;
      config: { update_multi: boolean };
      header: {
        title: { content: string };
        subtitle: { content: string };
        text_tag_list: Array<{ text: { content: string }; color: string }>;
      };
      body: { elements: Array<Record<string, unknown>> };
    };

    expect(card.schema).toBe('2.0');
    expect(card.config).toEqual({ update_multi: true });
    expect(card.header.title.content).toBe('订阅额度');
    expect(card.header.subtitle.content).toBe('更新于 12-06 22:15 · Antigravity');
    expect(card.header.text_tag_list[0]).toMatchObject({
      text: { content: '额度充足' },
      color: 'green',
    });

    const columnSets = card.body.elements.filter((e) => e.tag === 'column_set') as Array<{
      columns: Array<Record<string, unknown>>;
    }>;
    expect(columnSets).toHaveLength(2);
    expect(columnSets[0].columns).toHaveLength(2);
    expect(columnSets[0].columns[0]).toMatchObject({
      tag: 'column',
      width: 'weighted',
      weight: 1,
      background_style: 'grey',
    });
    expect(columnSets[0].columns[0]).not.toHaveProperty('corner_radius');
    expect(card.body.elements.some((e) => e.tag === 'hr')).toBe(true);
    expect(cardJson).toContain('━━━━━━━━');
    expect(cardJson).toContain('满额未消耗');
    expect(cardJson).toContain('暂未计时');
    expect(cardJson).toContain('"action":"usage_refresh"');

    const warnCard = JSON.parse(
      buildUsageCard(
        {
          status: 'SUCCESS',
          groups: [
            {
              name: 'Warn Group',
              buckets: [{ id: 'w', name: 'Weekly', window: 'weekly', remaining_fraction: 0.35 }],
            },
          ],
        },
        { now, timeZone: 'Asia/Shanghai' },
      ),
    );
    expect(warnCard.header.text_tag_list[0]).toMatchObject({
      text: { content: '注意余量' },
      color: 'orange',
    });

    const lowCard = JSON.parse(
      buildUsageCard(
        {
          status: 'SUCCESS',
          groups: [
            {
              name: 'Low Group',
              buckets: [{ id: 'l', name: 'Weekly', window: 'weekly', remaining_fraction: 0.12 }],
            },
          ],
        },
        { now, timeZone: 'Asia/Shanghai' },
      ),
    );
    expect(lowCard.header.text_tag_list[0]).toMatchObject({
      text: { content: '额度偏低' },
      color: 'red',
    });
  });

  it('renders cancelled approval and question cards with grey header and no interactive buttons', () => {
    const cancelledApproval = JSON.parse(
      buildApprovalCard(
        {
          requestId: 'perm_timeout',
          botId: 'alpha',
          toolTitle: 'Run bash',
          inputSummary: '{"command":"sleep 999"}',
          options: [{ optionId: 'allow_once', name: '允许本次', kind: 'allow_once' }],
        },
        { outcome: 'cancelled', label: '任务已结束或超时' },
      ),
    );
    expect(cancelledApproval.header.template).toBe('grey');
    expect(JSON.stringify(cancelledApproval.body)).toContain('任务已结束或超时');
    expect(JSON.stringify(cancelledApproval.body)).not.toContain('"tag":"button"');

    const cancelledQuestion = JSON.parse(
      buildQuestionCard(
        {
          requestId: 'q_timeout',
          botId: 'alpha',
          title: '确认部署环境',
          prompt: '请选择目标环境',
          options: [{ id: 'prod', label: '生产环境' }],
        },
        { action: 'cancel' },
      ),
    );
    expect(cancelledQuestion.header.template).toBe('grey');
    expect(cancelledQuestion.header.title.content).toBe('确认部署环境（已取消）');
    expect(JSON.stringify(cancelledQuestion.body)).not.toContain('"tag":"button"');
  });
});
