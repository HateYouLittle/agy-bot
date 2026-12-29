import type { ChannelBinding } from '../config/schema.js';
import type { ChannelAdapter } from '../semantic/channel-adapter.js';
import { FeishuChannelAdapter } from './feishu/feishu-adapter.js';
import { TelegramChannelAdapter } from './telegram/telegram-adapter.js';
import { WeixinChannelAdapter } from './weixin/weixin-adapter.js';

export interface CreateChannelAdapterOptions {
  customHome?: string;
  onLog?: (message: string) => void;
}

export function createChannelAdapter(
  botId: string,
  channel: ChannelBinding,
  options: CreateChannelAdapterOptions = {},
): ChannelAdapter {
  if (channel.type === 'feishu') {
    return new FeishuChannelAdapter(botId, channel, options);
  }
  if (channel.type === 'telegram') {
    return new TelegramChannelAdapter(botId, channel, options);
  }
  if (channel.type === 'weixin') {
    return new WeixinChannelAdapter(botId, channel, options);
  }
  const unknownType = (channel as { type?: unknown }).type;
  throw new Error(`Unsupported channel type: ${String(unknownType)}`);
}
