import type { ChannelBinding } from '../config/schema.js';
import type { ChannelAdapter } from '../semantic/channel-adapter.js';
import { FeishuChannelAdapter } from './feishu/feishu-adapter.js';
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
  return new WeixinChannelAdapter(botId, channel, options);
}
