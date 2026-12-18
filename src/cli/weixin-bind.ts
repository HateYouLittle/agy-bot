import { BotRegistry } from '../bots/bot-registry.js';
import {
  collectWeixinLocalBindings,
  loginWeixinViaQr,
  type LoginWeixinViaQrOptions,
} from '../channels/weixin/weixin-onboarding.js';
import { initHomeStorage, upsertHomeEnvSecret } from '../config/store.js';
import {
  WeixinChannelBindingSchema,
  type WeixinChannelBinding,
} from '../config/schema.js';
import { triggerGatewayReload } from './onboard.js';

export interface RunWeixinChannelBindingOptions {
  botId: string;
  customHome?: string;
  channelId?: string;
  dmPolicy?: 'open' | 'allowlist';
  progress?: 'typing' | 'milestone' | 'off';
  maxChunks?: number;
  maxChars?: number;
  sendBudget?: number;
  log?: (message: string) => void;
  loginOptions?: Partial<LoginWeixinViaQrOptions>;
}

export interface RunWeixinChannelBindingResult {
  binding: WeixinChannelBinding;
  secretRef: string;
  reload: { ok: boolean; started?: string[]; stopped?: string[]; message: string };
}

export function makeWeixinEnvKey(botId: string, channelId: string): string {
  const slug = `${botId}_${channelId}`.toUpperCase().replace(/[^A-Z0-9_]/g, '_');
  return `WEIXIN_BOT_TOKEN_${slug}`;
}

export async function runWeixinChannelBinding(
  options: RunWeixinChannelBindingOptions,
): Promise<RunWeixinChannelBindingResult> {
  const log = options.log ?? ((msg: string) => console.log(msg));
  initHomeStorage(options.customHome);
  const registry = new BotRegistry(options.customHome);
  const bot = registry.getBot(options.botId);
  const channelId =
    options.channelId?.trim() || `weixin-${bot.id}-${bot.channels.length + 1}`;

  const existing = collectWeixinLocalBindings(options.customHome);
  const login = await loginWeixinViaQr({
    localTokens: existing.localTokens,
    existingBindings: existing.existingBindings,
    log,
    ...options.loginOptions,
  });

  const envKey = makeWeixinEnvKey(bot.id, channelId);
  const secretRef = upsertHomeEnvSecret(envKey, login.botToken, options.customHome);

  const binding = WeixinChannelBindingSchema.parse({
    id: channelId,
    type: 'weixin',
    enabled: true,
    accountId: login.accountId,
    ownerUserId: login.ownerUserId,
    baseUrl: login.baseUrl,
    botToken: secretRef,
    access: {
      dmPolicy: options.dmPolicy ?? 'allowlist',
      allowedUsers: [login.ownerUserId],
      groupPolicy: 'disabled',
      allowedGroups: [],
    },
    ux: {
      progress: options.progress ?? 'typing',
      maxChars: options.maxChars ?? 1_800,
      maxChunksPerTurn: options.maxChunks ?? 3,
      sendBudget: options.sendBudget ?? 8,
    },
  });

  const current = registry.getBot(bot.id);
  if (current.channels.some((channel) => channel.id === channelId)) {
    registry.updateBot(bot.id, (cur) => ({
      ...cur,
      channels: cur.channels.map((channel) =>
        channel.id === channelId ? binding : channel,
      ),
    }));
  } else {
    registry.addChannel(bot.id, binding);
  }

  log(`✅ 已将微信渠道 "${channelId}" 绑定到 Bot "${bot.id}"（密钥已安全存入 .env）`);
  const reload = await triggerGatewayReload(bot.id, options.customHome);
  log(reload.ok ? `🚀 ${reload.message}` : `ℹ️ ${reload.message}`);
  return { binding, secretRef, reload };
}
