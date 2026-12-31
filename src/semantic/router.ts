import type { ChannelBinding } from '../config/schema.js';
import type { InboundMessage } from './types.js';

export interface AccessCheckResult {
  allowed: boolean;
  reason?: string;
}

export type AccessDecision = AccessCheckResult;

export interface InboundPreflightInput {
  chatType: 'p2p' | 'group';
  chatId: string;
  senderId: string;
  mentionsBot: boolean;
  hasParentId?: boolean;
}

export interface AdminAccessContext {
  chatType: 'p2p' | 'group';
  senderId?: string;
  requireExplicitOwnerForHighRisk?: boolean;
}

function isMentionFreeGroup(binding: ChannelBinding, chatId: string): boolean {
  return (
    binding.type === 'feishu' &&
    Array.isArray(binding.access.mentionFreeGroups) &&
    binding.access.mentionFreeGroups.includes(chatId)
  );
}

/**
 * Evaluates whether a sender/operator is authorized to invoke bot-level administrative,
 * global-config-mutating, or cross-session commands (e.g. /approval, /rollback, /evo, /evolve, /cron, /memory).
 */
export function evaluateAdminAccess(
  binding: ChannelBinding,
  ctx: AdminAccessContext,
): AccessDecision {
  if (!binding.enabled) {
    return { allowed: false, reason: '当前渠道已禁用，无法执行管理命令' };
  }

  if (ctx.chatType !== 'p2p') {
    return { allowed: false, reason: '管理命令仅限私聊管理员使用' };
  }

  const senderId = ctx.senderId?.trim() ?? '';
  if (!senderId) {
    return { allowed: false, reason: '无法识别操作者身份，管理命令已拒绝' };
  }

  if (binding.type === 'weixin' && binding.ownerUserId) {
    if (senderId === binding.ownerUserId) {
      return { allowed: true };
    }
    return { allowed: false, reason: '管理命令仅限微信渠道管理员（Owner）使用' };
  }

  const allowedUsers = Array.isArray(binding.access.allowedUsers)
    ? binding.access.allowedUsers.filter((u) => Boolean(u && u.trim()))
    : [];
  if (allowedUsers.length > 0) {
    if (allowedUsers.includes(senderId)) {
      return { allowed: true };
    }
    return { allowed: false, reason: `用户 ${senderId} 不在管理员白名单（allowedUsers）中` };
  }

  if (binding.access.dmPolicy === 'open') {
    if (ctx.requireExplicitOwnerForHighRisk) {
      return {
        allowed: false,
        reason:
          '高危管理操作需先在渠道配置中设置 allowedUsers（管理员白名单），或改用 CLI / Web Console 操作',
      };
    }
    return { allowed: true };
  }

  if (binding.access.dmPolicy === 'allowlist') {
    return {
      allowed: false,
      reason: `DM sender ${senderId} not in allowedUsers`,
    };
  }

  return {
    allowed: false,
    reason: `Unknown dmPolicy: ${String(binding.access.dmPolicy)}`,
  };
}

/**
 * Lightweight preflight authorization check before performing expensive inbound REST lookups
 * (merge_forward expansion, Card 2.0 backfill, quote fetch, or media downloads).
 * For group messages without an explicit @mention, a message with a parentId is tentatively
 * allowed here so the adapter can verify whether it is a reply to the bot before downloading media.
 */
export function evaluateInboundPreflightAccess(
  binding: ChannelBinding,
  input: InboundPreflightInput,
): AccessCheckResult {
  if (!binding.enabled) {
    return { allowed: false, reason: 'Channel is disabled' };
  }

  if (input.chatType === 'p2p') {
    if (
      binding.type === 'weixin' &&
      binding.ownerUserId &&
      input.senderId === binding.ownerUserId
    ) {
      return { allowed: true };
    }
    if (binding.access.dmPolicy === 'allowlist') {
      const allowed = binding.access.allowedUsers.includes(input.senderId);
      return allowed
        ? { allowed: true }
        : { allowed: false, reason: `DM sender ${input.senderId} not in allowedUsers` };
    }
    if (binding.access.dmPolicy === 'open') {
      return { allowed: true };
    }
    return { allowed: false, reason: `Unknown dmPolicy: ${String(binding.access.dmPolicy)}` };
  }

  if (binding.access.groupPolicy === 'disabled') {
    return { allowed: false, reason: 'Group chats are disabled for this channel' };
  }

  if (binding.access.groupPolicy === 'allowlist') {
    if (!binding.access.allowedGroups.includes(input.chatId)) {
      return { allowed: false, reason: `Group ${input.chatId} not in allowedGroups` };
    }
  } else if (binding.access.groupPolicy !== 'mention') {
    return { allowed: false, reason: `Unknown groupPolicy: ${String(binding.access.groupPolicy)}` };
  }

  if (!input.mentionsBot && !input.hasParentId && !isMentionFreeGroup(binding, input.chatId)) {
    return { allowed: false, reason: 'Group message does not mention or reply to bot' };
  }

  return { allowed: true };
}

export function evaluateChannelAccess(
  binding: ChannelBinding,
  message: InboundMessage,
): AccessCheckResult {
  if (!binding.enabled) {
    return { allowed: false, reason: 'Channel is disabled' };
  }

  if (message.chatType === 'p2p') {
    // The Weixin scanner owner is always allowed (privileged owner bypass).
    if (
      binding.type === 'weixin' &&
      binding.ownerUserId &&
      message.senderId === binding.ownerUserId
    ) {
      return { allowed: true };
    }
    if (binding.access.dmPolicy === 'allowlist') {
      const allowed = binding.access.allowedUsers.includes(message.senderId);
      return allowed
        ? { allowed: true }
        : { allowed: false, reason: `DM sender ${message.senderId} not in allowedUsers` };
    }
    if (binding.access.dmPolicy === 'open') {
      return { allowed: true };
    }
    return { allowed: false, reason: `Unknown dmPolicy: ${String(binding.access.dmPolicy)}` };
  }

  // Group chat rules
  if (binding.access.groupPolicy === 'disabled') {
    return { allowed: false, reason: 'Group chats are disabled for this channel' };
  }

  if (binding.access.groupPolicy === 'allowlist') {
    if (!binding.access.allowedGroups.includes(message.chatId)) {
      return { allowed: false, reason: `Group ${message.chatId} not in allowedGroups` };
    }
  } else if (binding.access.groupPolicy !== 'mention') {
    return { allowed: false, reason: `Unknown groupPolicy: ${String(binding.access.groupPolicy)}` };
  }

  // In groups, respond when mentioned, replying directly to bot, or in a mention-exempt group
  if (!message.mentionsBot && !message.isReplyToBot && !isMentionFreeGroup(binding, message.chatId)) {
    return { allowed: false, reason: 'Group message does not mention or reply to bot' };
  }

  return { allowed: true };
}
