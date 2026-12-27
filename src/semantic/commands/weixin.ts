import type { ChannelAdapter } from '../channel-adapter.js';
import type { DeliveryTarget } from '../types.js';
import type { ParsedSlashCommand } from './types.js';

export async function handleWeixinDomainCommand(
  adapter: ChannelAdapter,
  target: DeliveryTarget,
  parsed: ParsedSlashCommand,
): Promise<boolean> {
  if (parsed.name === 'more' || parsed.name === 'next') {
    await adapter.sendText(
      target,
      '当前渠道暂不支持 /more 分页，或当前没有待续发的长回复内容。',
    );
    return true;
  }

  if (parsed.name === 'wx') {
    await adapter.sendText(target, 'ℹ️ `/wx` 仅用于微信渠道的排版与交互设置。');
    return true;
  }

  return false;
}
