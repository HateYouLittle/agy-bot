import type { ChannelBinding } from '../config/schema.js';
import type { InboundMessage } from './types.js';

export interface AccessCheckResult {
  allowed: boolean;
  reason?: string;
}

export interface InboundPreflightInput {
  chatType: 'p2p' | 'group';
  chatId: string;
  senderId: string;
  mentionsBot: boolean;
  hasParentId?: boolean;
}

function isMentionFreeGroup(binding: ChannelBinding, chatId: string): boolean {
  return (
    binding.type === 'feishu' &&
    Array.isArray(binding.access.mentionFreeGroups) &&
    binding.access.mentionFreeGroups.includes(chatId)
  );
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
    return { allowed: true };
  }

  if (binding.access.groupPolicy === 'disabled') {
    return { allowed: false, reason: 'Group chats are disabled for this channel' };
  }

  if (binding.access.groupPolicy === 'allowlist') {
    if (!binding.access.allowedGroups.includes(input.chatId)) {
      return { allowed: false, reason: `Group ${input.chatId} not in allowedGroups` };
    }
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
    return { allowed: true };
  }

  // Group chat rules
  if (binding.access.groupPolicy === 'disabled') {
    return { allowed: false, reason: 'Group chats are disabled for this channel' };
  }

  if (binding.access.groupPolicy === 'allowlist') {
    if (!binding.access.allowedGroups.includes(message.chatId)) {
      return { allowed: false, reason: `Group ${message.chatId} not in allowedGroups` };
    }
  }

  // In groups, respond when mentioned, replying directly to bot, or in a mention-exempt group
  if (!message.mentionsBot && !message.isReplyToBot && !isMentionFreeGroup(binding, message.chatId)) {
    return { allowed: false, reason: 'Group message does not mention or reply to bot' };
  }

  return { allowed: true };
}
