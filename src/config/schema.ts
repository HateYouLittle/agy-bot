import { randomBytes } from 'node:crypto';
import { z } from 'zod';

export const BotIdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9_-]*$/, 'botId must match ^[a-z0-9][a-z0-9_-]*$');

export const ChannelBindingIdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(
    /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/,
    'channel id must match ^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$',
  )
  .refine((id) => !id.includes('..'), 'channel id must not contain ".."');

export const SafePoolEntryNameSchema = z
  .string()
  .trim()
  .min(1, 'Mounted asset name must not be empty')
  .max(128)
  .refine(
    (s) =>
      s !== '.' &&
      s !== '..' &&
      !s.includes('..') &&
      !s.includes('/') &&
      !s.includes('\\') &&
      !/[\x00-\x1f\x7f]/.test(s),
    'Mounted asset name must not contain path separators, "..", or control characters',
  );

export const StdioMcpServerSchema = z.object({
  type: z.literal('stdio').optional(),
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).default({}),
});

export const HttpMcpServerSchema = z.object({
  type: z.enum(['http', 'sse']),
  url: z.string().url(),
  headers: z.record(z.string(), z.string()).default({}),
});

export const McpServerSpecSchema = z.union([StdioMcpServerSchema, HttpMcpServerSchema]);
export type McpServerSpec = z.infer<typeof McpServerSpecSchema>;

export const SharedMcpPoolSchema = z.object({
  servers: z.record(z.string(), McpServerSpecSchema).default({}),
});
export type SharedMcpPool = z.infer<typeof SharedMcpPoolSchema>;

export const FeishuChannelBindingSchema = z.object({
  id: ChannelBindingIdSchema,
  type: z.literal('feishu'),
  enabled: z.boolean().default(true),
  appId: z.string().min(1),
  appSecret: z.string().min(1),
  domain: z.enum(['feishu', 'lark']).default('feishu'),
  access: z
    .object({
      dmPolicy: z.enum(['open', 'allowlist']).default('open'),
      allowedUsers: z.array(z.string()).default([]),
      groupPolicy: z.enum(['mention', 'allowlist', 'disabled']).default('mention'),
      allowedGroups: z.array(z.string()).default([]),
      mentionFreeGroups: z.array(z.string()).optional(),
    })
    .default({}),
  ux: z
    .object({
      enableLiveCot: z.boolean().default(true),
      enableSlashPanelSync: z.boolean().default(true),
      showToolDetails: z.boolean().default(true),
      showStopButton: z.boolean().optional(),
      showFooterStats: z.boolean().optional(),
      completionNotify: z.boolean().optional(),
      completionNotifyMinSeconds: z.number().int().min(0).max(86400).optional(),
    })
    .default({}),
});
export type FeishuChannelBinding = z.infer<typeof FeishuChannelBindingSchema>;

export const WeixinChannelBindingSchema = z.object({
  id: ChannelBindingIdSchema,
  type: z.literal('weixin'),
  enabled: z.boolean().default(true),
  accountId: z.string().min(1),
  ownerUserId: z.string().min(1).optional(),
  baseUrl: z.string().url().default('https://ilinkai.weixin.qq.com/'),
  botToken: z.string().min(1),
  access: z
    .object({
      dmPolicy: z.enum(['open', 'allowlist']).default('allowlist'),
      allowedUsers: z.array(z.string()).default([]),
      groupPolicy: z.literal('disabled').default('disabled'),
      allowedGroups: z.array(z.string()).default([]),
    })
    .default({}),
  ux: z
    .object({
      progress: z.enum(['typing', 'milestone', 'off']).default('typing'),
      maxChars: z.number().int().min(300).max(4000).default(1800),
      maxChunksPerTurn: z.number().int().min(1).max(8).default(3),
      sendBudget: z.number().int().min(2).max(10).default(8),
      renderMode: z.enum(['native', 'plain']).default('native'),
      tableMode: z.enum(['auto', 'native', 'card']).default('auto'),
      linkMode: z.enum(['footnote', 'inline', 'strip-local']).default('footnote'),
      preventFalseLinks: z.boolean().default(true),
      bubbleSplit: z.enum(['auto', 'off']).default('auto'),
      targetBubbleChars: z.number().int().min(250).max(1800).default(550),
      promptHint: z.boolean().default(true),
    })
    .default({}),
});
export type WeixinChannelBinding = z.infer<typeof WeixinChannelBindingSchema>;

export const TelegramChannelBindingSchema = z.object({
  id: ChannelBindingIdSchema,
  type: z.literal('telegram'),
  enabled: z.boolean().default(true),
  botToken: z.string().min(1),
  apiBaseUrl: z.string().url().default('https://api.telegram.org'),
  access: z
    .object({
      dmPolicy: z.enum(['open', 'allowlist']).default('allowlist'),
      allowedUsers: z.array(z.string()).default([]),
      groupPolicy: z.enum(['mention', 'allowlist', 'disabled']).default('mention'),
      allowedGroups: z.array(z.string()).default([]),
    })
    .default({}),
  ux: z
    .object({
      streamEditIntervalMs: z.number().int().min(200).max(5000).default(700),
      maxChars: z.number().int().min(500).max(4096).default(4000),
      showProgress: z.boolean().default(true),
    })
    .default({}),
});
export type TelegramChannelBinding = z.infer<typeof TelegramChannelBindingSchema>;

export const ChannelBindingSchema = z.discriminatedUnion('type', [
  FeishuChannelBindingSchema,
  WeixinChannelBindingSchema,
  TelegramChannelBindingSchema,
]);
export type ChannelBinding = z.infer<typeof ChannelBindingSchema>;

export const QuotaAlertConfigSchema = z.object({
  enabled: z.boolean().default(false),
  checkIntervalMinutes: z.number().int().min(5).max(1440).default(30),
  lowThresholdPct: z.number().int().min(1).max(95).default(20),
  criticalThresholdPct: z.number().int().min(1).max(90).default(10),
  /** Hours before weekly reset to send a surplus reminder (0 disables pre-reset reminders). */
  preResetHours: z.number().int().min(0).max(168).default(24),
  /** Minimum remaining percentage required to trigger the pre-reset surplus reminder. */
  preResetMinRemainingPct: z.number().int().min(1).max(100).default(30),
  monitorWindows: z.array(z.enum(['weekly', '5h'])).min(1).default(['weekly']),
  targetChannelId: z.string().min(1).optional(),
  targetChatId: z.string().min(1).optional(),
  targetChatType: z.enum(['p2p', 'group']).optional(),
});
export type QuotaAlertConfig = z.infer<typeof QuotaAlertConfigSchema>;

export const WebhookIdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9_-]*$/, 'hookId must match ^[a-z0-9][a-z0-9_-]*$');

export const WebhookEndpointSchema = z.object({
  id: WebhookIdSchema,
  name: z.string().min(1),
  enabled: z.boolean().default(true),
  /** Raw secret or env:VAR_NAME */
  secret: z.string().trim().min(1),
  authMode: z.enum(['bearer', 'github-hmac', 'hmac-v2', 'either']).default('either'),
  action: z.enum(['prompt', 'text']).default('prompt'),
  executionMode: z.enum(['acp', 'headless']).default('acp'),
  promptTemplate: z
    .string()
    .default(
      '收到外部 Webhook 事件（{{event}} / {{source}}）：\n\n标题：{{subject}}\n\n内容：\n{{payload}}\n\n请简洁归纳核心信息并给出建议；如果该事件属于无需打扰用户的噪音，请仅回复 [NO_ALERT]。',
    ),
  model: z.string().trim().min(1).optional(),
  silentToken: z.string().optional(),
  targetChannelId: z.string().min(1).optional(),
  targetChatId: z.string().min(1).optional(),
  targetChatType: z.enum(['p2p', 'group']).optional(),
  maxPayloadChars: z.number().int().min(500).max(50000).default(8000),
  /** Case-insensitive sender/actor logins or addresses to suppress with zero LLM cost (e.g. own GitHub username). */
  ignoreSenders: z.array(z.string().trim().min(1)).default([]),
});
export type WebhookEndpointConfig = z.infer<typeof WebhookEndpointSchema>;

export const FallbackErrorKindSchema = z.enum([
  'rate_limit',
  'quota_exhausted',
  'upstream_5xx',
  'timeout',
]);

export const AutoFallbackConfigSchema = z.object({
  enabled: z.boolean().default(false),
  onQuotaBelowPct: z.number().int().min(0).max(95).default(5),
  onErrors: z
    .array(FallbackErrorKindSchema)
    .default(['rate_limit', 'quota_exhausted', 'upstream_5xx']),
  notifyOnFallback: z.boolean().default(true),
});
export type AutoFallbackConfig = z.infer<typeof AutoFallbackConfigSchema>;

export const EntrypointModelsConfigSchema = z.object({
  chat: z.string().trim().min(1).optional(),
  cron: z.string().trim().min(1).optional(),
  webhook: z.string().trim().min(1).optional(),
  delegation: z.string().trim().min(1).optional(),
});
export type EntrypointModelsConfig = z.infer<typeof EntrypointModelsConfigSchema>;

export const BotDelegationConfigSchema = z.object({
  enabled: z.boolean().default(false),
  allowedTargets: z.array(z.string().trim().min(1)).default([]),
  maxDepth: z.number().int().min(1).max(10).default(2),
  maxConcurrentOutgoing: z.number().int().min(1).max(20).default(3),
  maxConcurrentIncoming: z.number().int().min(1).max(20).default(2),
  defaultSyncTimeoutSec: z.number().int().min(5).max(3600).default(300),
  defaultAsyncTimeoutSec: z.number().int().min(10).max(86400).default(1800),
});
export type BotDelegationConfig = z.infer<typeof BotDelegationConfigSchema>;

export const WatchdogConfigSchema = z.object({
  enabled: z.boolean().default(true),
  checkIntervalSeconds: z.number().int().min(5).max(3600).default(60),
  channelDisconnectThresholdSeconds: z.number().int().min(10).max(86400).default(300),
  crashLoopThreshold: z.number().int().min(1).max(100).default(3),
  crashLoopWindowSeconds: z.number().int().min(10).max(86400).default(300),
  alertCooldownSeconds: z.number().int().min(0).max(86400).default(900),
});
export type WatchdogConfig = z.infer<typeof WatchdogConfigSchema>;

export const HindsightConfigSchema = z.object({
  enabled: z.boolean().default(false),
  baseUrl: z.string().url().default('http://127.0.0.1:9177'),
  bankId: z.string().min(1).default('default'),
  /** Optional raw secret or env:VAR_NAME for authenticated Hindsight endpoints */
  apiKey: z.string().min(1).optional(),
  /** Automatically recall relevant graph memories before each user turn */
  autoRecall: z.boolean().default(true),
  recallBudget: z.enum(['low', 'mid', 'high']).default('low'),
  recallMaxTokens: z.number().int().min(128).max(4096).default(600),
  recallMaxChars: z.number().int().min(200).max(4000).default(1400),
  /** Automatically retain completed turns asynchronously in background */
  autoRetain: z.boolean().default(true),
  retainMinChars: z.number().int().min(10).max(2000).default(40),
  /** Fail-open HTTP timeout so turns are never blocked if Hindsight is unavailable */
  timeoutMs: z.number().int().min(500).max(30000).default(4000),
});
export type HindsightConfig = z.infer<typeof HindsightConfigSchema>;

export const BotConfigSchema = z.object({
  id: BotIdSchema,
  name: z.string().min(1),
  description: z.string().default(''),
  runtime: z
    .object({
      defaultModel: z.string().optional(),
      defaultEffort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).optional(),
      defaultMode: z.enum(['default', 'accept-edits', 'auto', 'plan']).default('default'),
      approvalPolicy: z.enum(['strict', 'smart', 'turbo']).default('smart'),
      sandbox: z.boolean().default(false),
      extraDirs: z.array(z.string()).default([]),
      idleTimeoutMs: z.number().int().positive().default(30 * 60_000),
      fallbackModels: z.array(z.string().trim().min(1)).default([]),
      autoFallback: AutoFallbackConfigSchema.default({}),
      entrypointModels: EntrypointModelsConfigSchema.default({}),
    })
    .default({}),
  isolation: z
    .object({
      /** Always defaults to false: completely shield host ~/.gemini/config/ */
      includeDefaultCustomizations: z.boolean().default(false),
      shieldHostGeminiConfig: z.boolean().default(true),
      mountedSharedSkills: z.array(SafePoolEntryNameSchema).default([]),
      mountedSharedRules: z.array(SafePoolEntryNameSchema).default([]),
      mountedSharedMcp: z.array(SafePoolEntryNameSchema).default([]),
      localMcpServers: z.record(z.string(), McpServerSpecSchema).default({}),
    })
    .default({}),
  evolution: z
    .object({
      memoryAutoUpdate: z.boolean().default(true),
      skillGovernance: z.enum(['approval', 'auto', 'manual']).default('approval'),
      language: z.string().trim().min(1).default('auto'),
      reflectionModel: z.string().trim().min(1).default('auto'),
      reflectAfterComplexTurn: z.boolean().default(true),
      complexTurnToolThreshold: z.number().int().min(1).default(3),
      consolidationIntervalMinutes: z.number().int().nonnegative().default(0),
      memoryMaxChars: z.number().int().min(1000).default(12000),
      memoryDecayDays: z.number().int().min(1).max(3650).default(30),
      memoryAutoCompactThresholdPct: z.number().int().min(50).max(100).default(85),
    })
    .default({}),
  quotaAlert: QuotaAlertConfigSchema.default({}),
  hindsight: HindsightConfigSchema.default({}),
  delegation: BotDelegationConfigSchema.default({}),
  webhooks: z.array(WebhookEndpointSchema).default([]),
  channels: z.array(ChannelBindingSchema).default([]),
});
export type BotConfig = z.infer<typeof BotConfigSchema>;

export const GlobalConfigSchema = z.object({
  version: z.literal(1).default(1),
  agyBinary: z.string().optional(),
  controlPlane: z
    .object({
      enabled: z.boolean().default(true),
      host: z.string().default('127.0.0.1'),
      port: z.number().int().min(0).max(65535).default(18790),
      token: z
        .string()
        .min(16)
        .refine((t) => !/^0+$/.test(t.trim()), 'Weak placeholder token is not allowed'),
      allowedHosts: z.array(z.string().trim().min(1)).default([]),
    })
    .default(() => ({
      enabled: true,
      host: '127.0.0.1',
      port: 18790,
      token: randomBytes(24).toString('hex'),
      allowedHosts: [],
    })),
  watchdog: WatchdogConfigSchema.default({}),
  logging: z
    .object({
      level: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
    })
    .default({}),
});
export type GlobalConfig = z.infer<typeof GlobalConfigSchema>;

export function resolveSecretValue(value: string, extraEnv?: Record<string, string>): string {
  if (!value.startsWith('env:')) {
    return value;
  }
  const envName = value.slice(4).trim();
  if (!envName) {
    throw new Error('Empty environment variable name referenced by secret config');
  }
  const resolved = extraEnv?.[envName] ?? process.env[envName];
  if (!resolved || !resolved.trim()) {
    throw new Error(`Missing or empty environment variable "${envName}" referenced by secret config`);
  }
  return resolved;
}
