import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import type * as lark from '@larksuiteoapi/node-sdk';
import { FeishuChannelAdapter } from '../../src/channels/feishu/feishu-adapter.js';
import {
  buildFeishuTarget,
  expandMergeForwardItems,
  extractInteractiveCardContent,
  formatMergeForwardItems,
  isLegacyCardDowngradeStubText,
  parseFeishuInboundContent,
} from '../../src/channels/feishu/feishu-message-utils.js';

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);

describe('Feishu Inbound Message Types & Quoted Media Handling', () => {
  it('parses media, audio, sticker, merge_forward, share_chat, share_user, and location', () => {
    const media = parseFeishuInboundContent(
      'media',
      JSON.stringify({
        file_key: 'file_vid_1',
        image_key: 'img_cover_1',
        file_name: 'demo.mp4',
        duration: 12500,
      }),
    );
    expect(media.imageKeys).toEqual(['img_cover_1']);
    expect(media.files).toEqual([
      { fileKey: 'file_vid_1', fileName: 'demo.mp4', resourceType: 'file', mediaKind: 'video' },
    ]);
    expect(media.text).toContain('demo.mp4');
    expect(media.text).toContain('12.5s');

    const audio = parseFeishuInboundContent(
      'audio',
      JSON.stringify({ file_key: 'file_aud_1', duration: 3000 }),
    );
    expect(audio.files).toEqual([
      { fileKey: 'file_aud_1', fileName: 'file_aud_1.opus', resourceType: 'file', mediaKind: 'audio' },
    ]);
    expect(audio.text).toContain('3s');

    const sticker = parseFeishuInboundContent('sticker', JSON.stringify({ file_key: 'stk_1' }));
    expect(sticker.text).toBe('[表情包]');
    expect(sticker.notice).toContain('表情包');

    const mf = parseFeishuInboundContent('merge_forward', '{}');
    expect(mf.isMergeForward).toBe(true);

    const shareChat = parseFeishuInboundContent('share_chat', JSON.stringify({ chat_id: 'oc_99' }));
    expect(shareChat.text).toBe('[分享群名片: oc_99]');

    const shareUser = parseFeishuInboundContent('share_user', JSON.stringify({ user_id: 'ou_99' }));
    expect(shareUser.text).toBe('[分享用户名片: ou_99]');

    const loc = parseFeishuInboundContent(
      'location',
      JSON.stringify({ name: '总部大楼', address: '海淀区', latitude: '39.9', longitude: '116.3' }),
    );
    expect(loc.text).toBe('[位置: 总部大楼 · 海淀区 · 39.9,116.3]');
  });

  it('extracts post content across non-zh/en locales and embedded media/code_block/md/emotion tags', () => {
    const parsed = parseFeishuInboundContent(
      'post',
      JSON.stringify({
        ja_jp: {
          title: 'テスト報告',
          content: [
            [
              { tag: 'text', text: '確認: ' },
              { tag: 'md', text: '**OK** ' },
              { tag: 'emotion', emoji_type: 'THUMBSUP' },
              { tag: 'img', image_key: 'img_ja_1' },
              { tag: 'media', file_key: 'vid_ja_1', image_key: 'img_ja_cover' },
            ],
            [{ tag: 'code_block', language: 'ts', text: 'console.log(1);' }],
          ],
        },
      }),
    );

    expect(parsed.text).toContain('テスト報告');
    expect(parsed.text).toContain('確認: **OK** [THUMBSUP]');
    expect(parsed.text).toContain('```ts\nconsole.log(1);\n```');
    expect(parsed.imageKeys).toEqual(['img_ja_1', 'img_ja_cover']);
    expect(parsed.files).toEqual([
      { fileKey: 'vid_ja_1', fileName: 'vid_ja_1.mp4', mediaKind: 'video' },
    ]);
  });

  it('extracts readable text from interactive cards in message.get, Schema 2.0, and Schema 1.0 shapes', () => {
    const simplified = extractInteractiveCardContent({
      title: '任务结果',
      elements: [
        [{ tag: 'text', text: '执行完成：' }, { tag: 'a', text: '查看日志', href: 'https://example.com' }],
        [{ tag: 'img', image_key: 'img_ignored' }],
      ],
    });
    expect(simplified).toContain('任务结果');
    expect(simplified).toContain('执行完成：[查看日志](https://example.com)');
    expect(simplified).toContain('[图片]');

    const schema2 = extractInteractiveCardContent({
      schema: '2.0',
      header: { title: { content: '审批结果' }, subtitle: { content: '已通过' } },
      body: {
        elements: [
          { tag: 'markdown', content: '命令 `npm test` 已放行' },
          {
            tag: 'column_set',
            columns: [{ elements: [{ tag: 'markdown', content: '列内容' }] }],
          },
        ],
      },
    });
    expect(schema2).toContain('审批结果');
    expect(schema2).toContain('已通过');
    expect(schema2).toContain('命令 `npm test` 已放行');
    expect(schema2).toContain('列内容');

    const schema1 = extractInteractiveCardContent({
      header: { title: { content: '旧版卡片' } },
      elements: [
        { tag: 'div', text: { content: '主段落' }, fields: [{ text: { content: '字段A' } }] },
        { tag: 'note', elements: [{ tag: 'plain_text', content: '底部备注' }] },
      ],
    });
    expect(schema1).toContain('旧版卡片');
    expect(schema1).toContain('主段落');
    expect(schema1).toContain('字段A');
    expect(schema1).toContain('底部备注');
  });

  it('formats merge_forward sub-messages excluding container message', () => {
    const formatted = formatMergeForwardItems(
      [
        { message_id: 'om_mf', msg_type: 'merge_forward', body: { content: '{}' } },
        {
          message_id: 'om_sub_1',
          msg_type: 'text',
          sender: { id: 'ou_alice' },
          body: { content: JSON.stringify({ text: '第一条记录' }) },
        },
        {
          message_id: 'om_sub_2',
          msg_type: 'image',
          sender: { id: 'ou_bob' },
          body: { content: JSON.stringify({ image_key: 'img_sub' }) },
        },
      ],
      'om_mf',
    );
    expect(formatted).toContain('[合并转发消息]');
    expect(formatted).toContain('- [ou_alice] 第一条记录');
    expect(formatted).toContain('- [ou_bob] [图片]');
  });

  it('extracts post files arrays (skipping folders), content_v2, and inline file tags', () => {
    const parsed = parseFeishuInboundContent(
      'post',
      JSON.stringify({
        zh_cn: {
          title: '发布附件',
          content_v2: [
            [
              { tag: 'text', text: '请查收：' },
              { tag: 'file', file_key: 'file_inline_1', file_name: 'changelog.md' },
            ],
          ],
          files: [
            { file_key: 'file_arr_1', file_name: 'report.pdf', is_folder: false },
            { file_key: 'folder_1', file_name: '归档目录', is_folder: true },
          ],
        },
        files: [{ file_key: 'file_top_1', file_name: 'extra.txt' }],
      }),
    );

    expect(parsed.text).toContain('发布附件');
    expect(parsed.text).toContain('请查收：');
    expect(parsed.text).toContain('[文件夹: 归档目录]');
    expect(parsed.files).toEqual([
      { fileKey: 'file_inline_1', fileName: 'changelog.md', mediaKind: 'file' },
      { fileKey: 'file_arr_1', fileName: 'report.pdf', mediaKind: 'file' },
      { fileKey: 'file_top_1', fileName: 'extra.txt', mediaKind: 'file' },
    ]);
  });

  it('extracts raw_card_content (json_card) AST and detects legacy downgrade stubs', () => {
    const rawCard = extractInteractiveCardContent({
      json_card: JSON.stringify({
        header: { property: { title: { content: '发布检查' }, subtitle: { content: 'v0.1.6' } } },
        body: {
          tag: 'column_set',
          elements: [
            {
              tag: 'markdown',
              property: {
                elements: [
                  { tag: 'text', property: { content: '状态: ' } },
                  { tag: 'a', property: { text: '详情', href: 'https://example.com/1' } },
                ],
              },
            },
            {
              tag: 'table',
              columns: [{ name: 'step', display_name: '步骤' }],
              rows: [{ step: 'typecheck' }],
            },
          ],
        },
      }),
    });

    expect(rawCard).toContain('发布检查');
    expect(rawCard).toContain('v0.1.6');
    expect(rawCard).toContain('状态: [详情](https://example.com/1)');
    expect(rawCard).toContain('| 步骤 |');
    expect(rawCard).toContain('| typecheck |');

    const stub = parseFeishuInboundContent(
      'interactive',
      JSON.stringify({
        title: null,
        elements: [
          [{ tag: 'img', image_key: 'img_stub' }],
          [{ tag: 'text', text: '请升级至最新版本客户端，以查看内容' }],
        ],
      }),
    );
    expect(stub.isCardDowngradeStub).toBe(true);
    expect(isLegacyCardDowngradeStubText(stub.text)).toBe(true);
  });

  it('expands merge_forward sub-messages with capped media extraction', () => {
    const subItems = Array.from({ length: 12 }, (_, idx) => ({
      message_id: `om_sub_img_${idx}`,
      msg_type: 'image',
      sender: { id: 'ou_x' },
      body: { content: JSON.stringify({ image_key: `img_cap_${idx}` }) },
    }));
    const expanded = expandMergeForwardItems(
      [{ message_id: 'om_root_cap', msg_type: 'merge_forward', body: { content: '{}' } }, ...subItems],
      'om_root_cap',
    );
    expect(expanded.imageKeys).toHaveLength(10);
    expect(expanded.omittedMedia).toBe(2);
  });

  it('downloads quoted images via parentId, parses quoted interactive cards, and expands merge_forward in FeishuChannelAdapter', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'agy-bot-adapter-media-'));
    try {
      const resourceCalls: Array<{ messageId: string; fileKey: string; type: string }> = [];
      const messageGetCalls: Array<{ messageId: string; cardMsgContentType?: string }> = [];
      const fakeClient = {
        im: {
          v1: {
            message: {
              get: async ({
                path,
                params,
              }: {
                path: { message_id: string };
                params?: { card_msg_content_type?: string };
              }) => {
                messageGetCalls.push({
                  messageId: path.message_id,
                  cardMsgContentType: params?.card_msg_content_type,
                });
                if (path.message_id === 'om_parent_img') {
                  return {
                    data: {
                      items: [
                        {
                          message_id: 'om_parent_img',
                          msg_type: 'image',
                          sender: { id: 'ou_user1', sender_type: 'user' },
                          body: { content: JSON.stringify({ image_key: 'img_quoted_1' }) },
                        },
                      ],
                    },
                  };
                }
                if (path.message_id === 'om_parent_card') {
                  return {
                    data: {
                      items: [
                        {
                          message_id: 'om_parent_card',
                          msg_type: 'interactive',
                          sender: { id: 'cli_1', sender_type: 'app' },
                          body: {
                            content: JSON.stringify({
                              title: '诊断报告',
                              elements: [[{ tag: 'text', text: '服务运行正常' }]],
                            }),
                          },
                        },
                      ],
                    },
                  };
                }
                if (path.message_id === 'om_card_stub') {
                  return {
                    data: {
                      items: [
                        {
                          message_id: 'om_card_stub',
                          msg_type: 'card',
                          sender: { id: 'ou_user1', sender_type: 'user' },
                          body: {
                            content: JSON.stringify({
                              json_card: JSON.stringify({
                                header: { property: { title: { content: '真实 Card 2.0 标题' } } },
                                body: {
                                  tag: 'markdown',
                                  property: { elements: [{ tag: 'text', property: { content: '补拉成功' } }] },
                                },
                              }),
                            }),
                          },
                        },
                      ],
                    },
                  };
                }
                if (path.message_id === 'om_mf_msg') {
                  return {
                    data: {
                      items: [
                        { message_id: 'om_mf_msg', msg_type: 'merge_forward', body: { content: '{}' } },
                        {
                          message_id: 'om_mf_1',
                          msg_type: 'text',
                          sender: { id: 'ou_1' },
                          body: { content: JSON.stringify({ text: '历史报错日志' }) },
                        },
                        {
                          message_id: 'om_mf_2',
                          msg_type: 'image',
                          sender: { id: 'ou_2' },
                          body: { content: JSON.stringify({ image_key: 'img_mf_child' }) },
                        },
                      ],
                    },
                  };
                }
                return { data: { items: [] } };
              },
            },
            messageResource: {
              get: async ({
                path,
                params,
              }: {
                path: { message_id: string; file_key: string };
                params: { type: string };
              }) => {
                resourceCalls.push({
                  messageId: path.message_id,
                  fileKey: path.file_key,
                  type: params.type,
                });
                const buf = path.file_key === 'img_quoted_1' ? JPEG_BYTES : PNG_BYTES;
                return { getReadableStream: () => Readable.from([buf]) };
              },
            },
          },
        },
      } as unknown as lark.Client;

      const adapter = new FeishuChannelAdapter(
        'bot-alpha',
        {
          id: 'fs-1',
          type: 'feishu',
          enabled: true,
          appId: 'cli_1',
          appSecret: 'sec',
          domain: 'feishu',
          access: { dmPolicy: 'open', allowedUsers: [], groupPolicy: 'mention', allowedGroups: [] },
          ux: { enableLiveCot: true, enableSlashPanelSync: true, showToolDetails: true },
        },
        { customHome: tmpRoot },
      );
      Object.assign(
        (adapter as unknown as { transport: Record<string, unknown> }).transport,
        { client: fakeClient },
      );

      // 1. Replying to a quoted image message should download the image with parentId
      const quotedImgInbound = await adapter.normalizeInboundMessage({
        header: { event_id: 'evt_1' },
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_user1' } },
        message: {
          message_id: 'om_child_1',
          parent_id: 'om_parent_img',
          chat_id: 'oc_1',
          chat_type: 'p2p',
          message_type: 'text',
          content: JSON.stringify({ text: '这张图里写着什么？' }),
        },
      });

      expect(quotedImgInbound).not.toBeNull();
      expect(quotedImgInbound?.quote?.text).toBe('[图片]');
      expect(quotedImgInbound?.attachments).toHaveLength(1);
      expect(quotedImgInbound?.attachments[0]).toMatchObject({
        kind: 'image',
        fileName: 'img_quoted_1.jpg',
        mimeType: 'image/jpeg',
        source: 'quote',
      });
      expect(existsSync(quotedImgInbound!.attachments[0].localPath)).toBe(true);
      expect(resourceCalls).toEqual([
        { messageId: 'om_parent_img', fileKey: 'img_quoted_1', type: 'image' },
      ]);

      // 2. Replying to a bot interactive card extracts text and never calls messageResource.get
      const prevCalls = resourceCalls.length;
      const quotedCardInbound = await adapter.normalizeInboundMessage({
        header: { event_id: 'evt_2' },
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_user1' } },
        message: {
          message_id: 'om_child_2',
          parent_id: 'om_parent_card',
          chat_id: 'oc_1',
          chat_type: 'group',
          message_type: 'text',
          content: JSON.stringify({ text: '再解释一下' }),
        },
      });
      expect(quotedCardInbound?.isReplyToBot).toBe(true);
      expect(quotedCardInbound?.quote?.text).toContain('诊断报告');
      expect(quotedCardInbound?.quote?.text).toContain('服务运行正常');
      expect(resourceCalls.length).toBe(prevCalls);

      // 3. Merge-forward inbound message expands sub-messages and downloads child media via root message_id
      const mfInbound = await adapter.normalizeInboundMessage({
        header: { event_id: 'evt_3' },
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_user1' } },
        message: {
          message_id: 'om_mf_msg',
          chat_id: 'oc_1',
          chat_type: 'p2p',
          message_type: 'merge_forward',
          content: '{}',
        },
      });
      expect(mfInbound?.text).toContain('[合并转发消息]');
      expect(mfInbound?.text).toContain('- [ou_1] 历史报错日志');
      expect(mfInbound?.text).toContain('- [ou_2] [图片]');
      expect(mfInbound?.attachments).toHaveLength(1);
      expect(mfInbound?.attachments[0]).toMatchObject({
        kind: 'image',
        fileName: 'img_mf_child.png',
        mimeType: 'image/png',
        source: 'message',
      });
      expect(resourceCalls).toContainEqual({
        messageId: 'om_mf_msg',
        fileKey: 'img_mf_child',
        type: 'image',
      });

      // 4. Standalone Card 2.0 downgrade stub backfills via user_card_content, and quoted merge_forward downloads via parentId
      const stubInbound = await adapter.normalizeInboundMessage({
        header: { event_id: 'evt_4' },
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_user1' } },
        message: {
          message_id: 'om_card_stub',
          parent_id: 'om_mf_msg',
          chat_id: 'oc_1',
          chat_type: 'p2p',
          message_type: 'interactive',
          content: JSON.stringify({
            title: null,
            elements: [
              [{ tag: 'img', image_key: 'img_stub' }],
              [{ tag: 'text', text: '请升级至最新版本客户端，以查看内容' }],
            ],
          }),
        },
      });
      expect(stubInbound?.text).toContain('真实 Card 2.0 标题');
      expect(stubInbound?.text).toContain('补拉成功');
      expect(stubInbound?.quote?.text).toContain('历史报错日志');
      expect(stubInbound?.attachments).toContainEqual(
        expect.objectContaining({
          kind: 'image',
          fileName: 'img_mf_child.png',
          source: 'quote',
        }),
      );
      expect(messageGetCalls.every((c) => c.cardMsgContentType === 'user_card_content')).toBe(true);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('blocks unauthorized DM/group messages BEFORE any REST lookups or media downloads', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'agy-bot-adapter-preflight-'));
    try {
      const messageGetCalls: string[] = [];
      const resourceCalls: string[] = [];
      const fakeClient = {
        im: {
          v1: {
            message: {
              get: async ({ path }: { path: { message_id: string } }) => {
                messageGetCalls.push(path.message_id);
                if (path.message_id === 'om_other_user_parent') {
                  return {
                    data: {
                      items: [
                        {
                          message_id: 'om_other_user_parent',
                          msg_type: 'text',
                          sender: { id: 'ou_colleague', sender_type: 'user' },
                          body: { content: JSON.stringify({ text: '普通消息' }) },
                        },
                      ],
                    },
                  };
                }
                if (path.message_id === 'om_bot_parent') {
                  return {
                    data: {
                      items: [
                        {
                          message_id: 'om_bot_parent',
                          msg_type: 'text',
                          sender: { id: 'cli_test', sender_type: 'app' },
                          body: { content: JSON.stringify({ text: '机器人回复' }) },
                        },
                      ],
                    },
                  };
                }
                return { data: { items: [] } };
              },
            },
            messageResource: {
              get: async ({ path }: { path: { file_key: string } }) => {
                resourceCalls.push(path.file_key);
                return { getReadableStream: () => Readable.from([PNG_BYTES]) };
              },
            },
          },
        },
      } as unknown as lark.Client;

      const adapter = new FeishuChannelAdapter(
        'bot-preflight',
        {
          id: 'fs-preflight',
          type: 'feishu',
          enabled: true,
          appId: 'cli_test',
          appSecret: 'sec_test',
          domain: 'feishu',
          access: {
            dmPolicy: 'allowlist',
            allowedUsers: ['ou_owner'],
            groupPolicy: 'allowlist',
            allowedGroups: ['oc_allowed_grp'],
          },
          ux: { enableLiveCot: false, enableSlashPanelSync: false, showToolDetails: false },
        },
        { customHome: tmpRoot },
      );
      (adapter as unknown as { transport: { client: lark.Client; getBotOpenId: () => string } }).transport = {
        client: fakeClient,
        getBotOpenId: () => 'ou_bot',
      };

      // 1. Unauthorized DM sender sending merge_forward + image must be rejected with zero REST/media calls
      const deniedDm = await adapter.normalizeInboundMessage({
        header: { event_id: 'evt_dm_deny' },
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_stranger' } },
        message: {
          message_id: 'om_dm_mf',
          chat_id: 'oc_dm_1',
          chat_type: 'p2p',
          message_type: 'merge_forward',
          content: '{}',
        },
      });
      expect(deniedDm).toBeNull();
      expect(messageGetCalls).toEqual([]);
      expect(resourceCalls).toEqual([]);

      // 2. Unlisted group chat with @mention must be rejected with zero REST/media calls
      const deniedGroup = await adapter.normalizeInboundMessage({
        header: { event_id: 'evt_grp_deny' },
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
        message: {
          message_id: 'om_grp_img',
          chat_id: 'oc_unlisted_grp',
          chat_type: 'group',
          message_type: 'image',
          content: JSON.stringify({ image_key: 'img_secret' }),
          mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot' }, name: 'Bot' }],
        },
      });
      expect(deniedGroup).toBeNull();
      expect(messageGetCalls).toEqual([]);
      expect(resourceCalls).toEqual([]);

      // 3. Allowed group without @mention and without parent_id must be rejected with zero calls
      const unmentionedGroup = await adapter.normalizeInboundMessage({
        header: { event_id: 'evt_grp_chatter' },
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
        message: {
          message_id: 'om_grp_chatter',
          chat_id: 'oc_allowed_grp',
          chat_type: 'group',
          message_type: 'image',
          content: JSON.stringify({ image_key: 'img_chatter' }),
        },
      });
      expect(unmentionedGroup).toBeNull();
      expect(messageGetCalls).toEqual([]);
      expect(resourceCalls).toEqual([]);

      // 4. Allowed group replying to a non-bot user checks parent once, then aborts before downloading image
      const replyToOther = await adapter.normalizeInboundMessage({
        header: { event_id: 'evt_grp_reply_other' },
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
        message: {
          message_id: 'om_grp_reply_other',
          parent_id: 'om_other_user_parent',
          chat_id: 'oc_allowed_grp',
          chat_type: 'group',
          message_type: 'image',
          content: JSON.stringify({ image_key: 'img_should_not_dl' }),
        },
      });
      expect(replyToOther).toBeNull();
      expect(messageGetCalls).toEqual(['om_other_user_parent']);
      expect(resourceCalls).toEqual([]);

      // 5. Allowed group replying to the bot reuses the prefetched parent items (only 1 get call) and downloads media
      messageGetCalls.length = 0;
      const replyToBot = await adapter.normalizeInboundMessage({
        header: { event_id: 'evt_grp_reply_bot' },
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
        message: {
          message_id: 'om_grp_reply_bot',
          parent_id: 'om_bot_parent',
          chat_id: 'oc_allowed_grp',
          chat_type: 'group',
          message_type: 'image',
          content: JSON.stringify({ image_key: 'img_for_bot' }),
        },
      });
      expect(replyToBot).not.toBeNull();
      expect(replyToBot?.isReplyToBot).toBe(true);
      expect(replyToBot?.quote?.text).toBe('机器人回复');
      expect(messageGetCalls).toEqual(['om_bot_parent']);
      expect(resourceCalls).toEqual(['img_for_bot']);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('does not promote plain quote-replies with root_id (no thread_id) into topics', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'agy-bot-feishu-quote-thread-'));
    try {
      const fakeClient = {
        im: {
          v1: {
            message: {
              get: async ({ path }: { path: { message_id: string } }) => ({
                data: {
                  items: [
                    {
                      message_id: path.message_id,
                      msg_type: 'text',
                      body: { content: JSON.stringify({ text: '原始消息' }) },
                      sender: { id: 'ou_bot', sender_type: 'app' },
                    },
                  ],
                },
              }),
            },
            messageResource: {
              get: async () => Buffer.alloc(0),
            },
          },
        },
      };

      const adapter = new FeishuChannelAdapter(
        'bot-quote-thread',
        {
          id: 'feishu-quote-thread',
          type: 'feishu',
          enabled: true,
          appId: 'cli_quote',
          appSecret: 'sec_quote',
          domain: 'feishu',
          access: {
            dmPolicy: 'allowlist',
            allowedUsers: ['ou_owner'],
            groupPolicy: 'allowlist',
            allowedGroups: ['oc_allowed_grp'],
            mentionFreeGroups: ['oc_allowed_grp'],
          },
          ux: { enableLiveCot: false, enableSlashPanelSync: false, showToolDetails: false },
        },
        { customHome: tmpRoot },
      );
      (adapter as unknown as { transport: { client: unknown; getBotOpenId: () => string } }).transport = {
        client: fakeClient as unknown as lark.Client,
        getBotOpenId: () => 'ou_bot',
      };

      const plainQuote = await adapter.normalizeInboundMessage({
        header: { event_id: 'evt_plain_quote' },
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
        message: {
          message_id: 'om_plain_quote',
          parent_id: 'om_root_1',
          root_id: 'om_root_1',
          chat_id: 'oc_d4f6',
          chat_type: 'p2p',
          message_type: 'text',
          content: JSON.stringify({ text: '普通引用回复' }),
        },
      });
      expect(plainQuote).not.toBeNull();
      expect(plainQuote?.threadId).toBeUndefined();
      expect(plainQuote?.quote?.text).toBe('原始消息');
      const plainTarget = buildFeishuTarget({
        channelId: 'feishu-quote-thread',
        chatId: plainQuote!.chatId,
        chatType: plainQuote!.chatType,
        messageId: plainQuote!.messageId,
        threadId: plainQuote!.threadId,
      });
      expect(plainTarget.replyInThread).toBe(false);
      expect(plainTarget.chatKey).toBe('feishu-quote-thread:p2p:oc_d4f6');

      const realThread = await adapter.normalizeInboundMessage({
        header: { event_id: 'evt_real_thread' },
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
        message: {
          message_id: 'om_in_thread',
          parent_id: 'om_root_2',
          root_id: 'om_root_2',
          thread_id: 'omt_topic_1',
          chat_id: 'oc_allowed_grp',
          chat_type: 'group',
          message_type: 'text',
          content: JSON.stringify({ text: '话题内回复' }),
        },
      });
      expect(realThread).not.toBeNull();
      expect(realThread?.threadId).toBe('omt_topic_1');
      const threadTarget = buildFeishuTarget({
        channelId: 'feishu-quote-thread',
        chatId: realThread!.chatId,
        chatType: realThread!.chatType,
        messageId: realThread!.messageId,
        threadId: realThread!.threadId,
      });
      expect(threadTarget.replyInThread).toBe(true);
      expect(threadTarget.chatKey).toBe('feishu-quote-thread:group:oc_allowed_grp:topic:omt_topic_1');
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
