import { describe, expect, it } from 'vitest';
import { BusyTurnDispatcher } from '../../src/semantic/busy-dispatcher.js';
import { isBypassCommand, parseSlashCommand } from '../../src/semantic/command-router.js';
import { evaluateChannelAccess } from '../../src/semantic/router.js';
import type { FeishuChannelBinding } from '../../src/config/schema.js';
import type { InboundMessage } from '../../src/semantic/types.js';

function makeMsg(overrides: Partial<InboundMessage> = {}): InboundMessage {
  return {
    eventId: 'e1',
    messageId: 'm1',
    channelId: 'fs-1',
    channelType: 'feishu',
    chatId: 'oc_1',
    chatType: 'p2p',
    senderId: 'ou_user1',
    text: 'hello',
    mentionsBot: false,
    attachments: [],
    receivedAt: Date.now(),
    target: {
      channelId: 'fs-1',
      channelType: 'feishu',
      chatId: 'oc_1',
      chatType: 'p2p',
      chatKey: 'fs-1:p2p:oc_1',
    },
    ...overrides,
  };
}

describe('Semantic Core: BusyDispatcher, Commands & Access', () => {
  it('parses slash commands and identifies bypass commands', () => {
    expect(parseSlashCommand('/steer check config.json')).toEqual({
      name: 'steer',
      args: 'check config.json',
    });
    expect(isBypassCommand('/stop')).toBe(true);
    expect(isBypassCommand('/status')).toBe(true);
    expect(isBypassCommand('/usage')).toBe(true);
    expect(isBypassCommand('/new my session')).toBe(false);
    expect(isBypassCommand('plain prompt')).toBe(false);
  });

  it('queues concurrent messages per chatKey and executes them sequentially', async () => {
    const dispatcher = new BusyTurnDispatcher();
    const order: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });

    const d1 = dispatcher.dispatch(makeMsg({ text: 'first' }), async (msg) => {
      order.push(`start:${msg.text}`);
      await firstGate;
      order.push(`end:${msg.text}`);
    });
    expect(d1.queued).toBe(false);
    expect(dispatcher.isBusy('fs-1:p2p:oc_1')).toBe(true);

    const d2 = dispatcher.dispatch(makeMsg({ text: 'second' }), async (msg) => {
      order.push(`start:${msg.text}`);
      order.push(`end:${msg.text}`);
    });
    expect(d2.queued).toBe(true);
    expect(d2.position).toBe(1);

    expect(dispatcher.addSteerInstruction('fs-1:p2p:oc_1', 'focus on tests')).toBe(true);
    releaseFirst();
    await d1.done;

    expect(order).toEqual(['start:first', 'end:first', 'start:second', 'end:second']);
    expect(dispatcher.isBusy('fs-1:p2p:oc_1')).toBe(false);
  });

  it('enforces DM allowlist and group @mention policy', () => {
    const binding: FeishuChannelBinding = {
      id: 'fs-1',
      type: 'feishu',
      enabled: true,
      appId: 'cli_1',
      appSecret: 'sec',
      domain: 'feishu',
      access: {
        dmPolicy: 'allowlist',
        allowedUsers: ['ou_allowed'],
        groupPolicy: 'mention',
        allowedGroups: [],
      },
      ux: { enableLiveCot: true, enableSlashPanelSync: true, showToolDetails: true },
    };

    expect(evaluateChannelAccess(binding, makeMsg({ senderId: 'ou_other' })).allowed).toBe(false);
    expect(evaluateChannelAccess(binding, makeMsg({ senderId: 'ou_allowed' })).allowed).toBe(true);
    expect(
      evaluateChannelAccess(binding, makeMsg({ chatType: 'group', mentionsBot: false })).allowed,
    ).toBe(false);
    expect(
      evaluateChannelAccess(binding, makeMsg({ chatType: 'group', mentionsBot: true })).allowed,
    ).toBe(true);

    // groupPolicy === 'allowlist' must fail closed when allowedGroups is empty
    const emptyAllowlistGroupBinding: FeishuChannelBinding = {
      ...binding,
      access: {
        ...binding.access,
        groupPolicy: 'allowlist',
        allowedGroups: [],
      },
    };
    expect(
      evaluateChannelAccess(
        emptyAllowlistGroupBinding,
        makeMsg({ chatType: 'group', chatId: 'oc_any', mentionsBot: true }),
      ).allowed,
    ).toBe(false);

    const populatedGroupBinding: FeishuChannelBinding = {
      ...binding,
      access: {
        ...binding.access,
        groupPolicy: 'allowlist',
        allowedGroups: ['oc_vip'],
      },
    };
    expect(
      evaluateChannelAccess(
        populatedGroupBinding,
        makeMsg({ chatType: 'group', chatId: 'oc_vip', mentionsBot: true }),
      ).allowed,
    ).toBe(true);
    expect(
      evaluateChannelAccess(
        populatedGroupBinding,
        makeMsg({ chatType: 'group', chatId: 'oc_other', mentionsBot: true }),
      ).allowed,
    ).toBe(false);
  });
});
