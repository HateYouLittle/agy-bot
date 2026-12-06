import type { ChannelBinding } from '../config/schema.js';
import type { InboundMessage } from './types.js';

export interface AccessCheckResult {
  allowed: boolean;
  reason?: string;
}

export function evaluateChannelAccess(
  binding: ChannelBinding,
  message: InboundMessage,
): AccessCheckResult {
  if (!binding.enabled) {
    return { allowed: false, reason: 'Channel is disabled' };
  }

  if (message.chatType === 'p2p') {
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
    if (
      binding.access.allowedGroups.length > 0 &&
      !binding.access.allowedGroups.includes(message.chatId)
    ) {
      return { allowed: false, reason: `Group ${message.chatId} not in allowedGroups` };
    }
  }

  // In groups, respond when mentioned or replying directly to bot
  if (!message.mentionsBot && !message.isReplyToBot) {
    return { allowed: false, reason: 'Group message does not mention or reply to bot' };
  }

  return { allowed: true };
}
