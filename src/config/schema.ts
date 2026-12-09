import { z } from 'zod';

export const BotIdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9_-]*$/, 'botId must match ^[a-z0-9][a-z0-9_-]*$');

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
  id: z.string().min(1),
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
    })
    .default({}),
  ux: z
    .object({
      enableLiveCot: z.boolean().default(true),
      enableSlashPanelSync: z.boolean().default(true),
      showToolDetails: z.boolean().default(true),
    })
    .default({}),
});
export type FeishuChannelBinding = z.infer<typeof FeishuChannelBindingSchema>;

export const ChannelBindingSchema = z.discriminatedUnion('type', [FeishuChannelBindingSchema]);
export type ChannelBinding = z.infer<typeof ChannelBindingSchema>;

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
    })
    .default({}),
  isolation: z
    .object({
      /** Always defaults to false: completely shield host ~/.gemini/config/ */
      includeDefaultCustomizations: z.boolean().default(false),
      shieldHostGeminiConfig: z.boolean().default(true),
      mountedSharedSkills: z.array(z.string()).default([]),
      mountedSharedRules: z.array(z.string()).default([]),
      mountedSharedMcp: z.array(z.string()).default([]),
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
    })
    .default({}),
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
      token: z.string().min(16),
    })
    .default({
      enabled: true,
      host: '127.0.0.1',
      port: 18790,
      token: '0000000000000000',
    }),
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
  const resolved = extraEnv?.[envName] ?? process.env[envName];
  if (!resolved) {
    throw new Error(`Missing environment variable "${envName}" referenced by secret config`);
  }
  return resolved;
}
