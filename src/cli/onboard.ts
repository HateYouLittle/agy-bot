import { spawn } from 'node:child_process';
import { chmodSync, existsSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { BotRegistry } from '../bots/bot-registry.js';
import {
  registerFeishuAppViaQr,
  verifyFeishuCredentials,
} from '../channels/feishu/feishu-onboarding.js';
import { getHomePaths } from '../config/paths.js';
import { renderQrForTerminalAndFile } from './qr-utils.js';
import { BotIdSchema, type FeishuChannelBinding } from '../config/schema.js';
import { initHomeStorage, loadGlobalConfig, upsertHomeEnvSecret } from '../config/store.js';
import {
  type CancelReason,
  promptSecret,
  promptText,
  UserCancelledError,
  watchCancelKeys,
} from './prompt-utils.js';

export interface OnboardOptions {
  initialBotId?: string;
  customHome?: string;
  qrOnly?: boolean;
}

export async function triggerGatewayReload(
  botId?: string,
  customHome?: string,
): Promise<{ ok: boolean; started?: string[]; stopped?: string[]; message: string }> {
  const cfg = loadGlobalConfig(customHome);
  const url = `http://${cfg.controlPlane.host}:${cfg.controlPlane.port}/api/v1/reload`;
  try {
    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${cfg.controlPlane.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(botId ? { botId } : {}),
      signal: AbortSignal.timeout(10_000),
    });
    if (!resp.ok) {
      await resp.body?.cancel().catch(() => undefined);
      return { ok: false, message: `Control Plane 返回 HTTP ${resp.status}` };
    }
    const data = (await resp.json()) as { started?: string[]; stopped?: string[] };
    return {
      ok: true,
      started: data.started ?? [],
      stopped: data.stopped ?? [],
      message: `热加载成功：新启动渠道 [${(data.started ?? []).join(', ') || '无'}]，停止 [${(data.stopped ?? []).join(', ') || '无'}]`,
    };
  } catch {
    return {
      ok: false,
      message: '未检测到运行中的 agy-bot 网关，稍后执行 `agy-bot start` 即可生效。',
    };
  }
}

function makeEnvKeyForChannel(botId: string, channelId: string): string {
  const slug = `${botId}_${channelId}`.toUpperCase().replace(/[^A-Z0-9_]/g, '_');
  return `FEISHU_SECRET_${slug}`;
}

export async function runBotOnboardWizard(options: OnboardOptions = {}): Promise<void> {
  initHomeStorage(options.customHome);
  const registry = new BotRegistry(options.customHome);
  const rl = createInterface({ input: process.stdin, output: process.stdout });

  const ask = async (label: string, defaultVal?: string): Promise<string> => {
    return await promptText(label, defaultVal, rl);
  };

  let botId = options.initialBotId?.trim() ?? '';

  try {
    console.log('\n=== agy-bot 交互式创建与飞书接入向导 ===\n');

    while (!botId || !BotIdSchema.safeParse(botId).success) {
      botId = await ask('1. 请输入 Bot ID（仅小写字母/数字/-/_，如 work-bot）');
      if (!BotIdSchema.safeParse(botId).success) {
        console.log('⚠️ 格式不合法，需匹配 ^[a-z0-9][a-z0-9_-]*$');
        botId = '';
      }
    }

    let botExists = registry.hasBot(botId);
    if (botExists && !options.qrOnly) {
      const choice = await ask(
        `Bot "${botId}" 已存在，是否直接为其新增/绑定飞书渠道？(Y/n)`,
        'Y',
      );
      if (choice.toLowerCase() === 'n') {
        console.log('已取消。');
        return;
      }
    }

    if (!botExists) {
      const name = await ask('2. Bot 显示名称', botId);
      const description = await ask('3. Bot 简介 / 职责描述', '基于 agy CLI 的个人智能助手');
      const modeInput = await ask(
        '4. 默认工作模式 (auto 推荐 / accept-edits / default / plan)',
        'auto',
      );
      const defaultMode = (['auto', 'accept-edits', 'default', 'plan'].includes(modeInput)
        ? modeInput
        : 'auto') as 'auto' | 'accept-edits' | 'default' | 'plan';

      const approvalInput = await ask(
        '5. 默认审批策略 (smart 智能放行读操作 / turbo 零审批 / strict 严格审批)',
        'smart',
      );
      const approvalPolicy = (['smart', 'turbo', 'strict'].includes(approvalInput)
        ? approvalInput
        : 'smart') as 'smart' | 'turbo' | 'strict';

      registry.createBot({
        id: botId,
        name,
        description,
        defaultMode,
      });
      registry.updateRuntimeDefaults(botId, { approvalPolicy });
      console.log(`✅ 已创建隔离 Bot "${botId}"（mode=${defaultMode}, approval=${approvalPolicy}）\n`);
      botExists = true;
    }

    const bot = registry.getBot(botId);
    const defaultChannelId = `feishu-${botId}-${bot.channels.length + 1}`;
    let bindMode = options.qrOnly ? '1' : '';
    if (!bindMode) {
      console.log('请选择渠道绑定方式：');
      console.log('  [1] 飞书扫码一键创建应用并自动绑定（推荐，自动配权限与长连接）');
      console.log('  [2] 手动输入已有飞书应用的 App ID 与 App Secret');
      console.log('  [3] 暂不绑定渠道（仅创建 Bot）');
      console.log('  [4] 微信终端扫码绑定（iLink ClawBot）');
      bindMode = await ask('请输入选项编号', '1');
    }

    if (bindMode === '3') {
      console.log(
        `\n已完成 Bot "${botId}" 创建，可随时用 \`agy-bot bot channel qr ${botId}\` 补绑飞书，或用 \`agy-bot bot channel add-weixin ${botId}\` 绑定微信。`,
      );
      return;
    }

    if (bindMode === '4') {
      const weixinChannelId = await ask(
        '微信渠道实例 ID',
        `weixin-${botId}-${bot.channels.length + 1}`,
      );
      rl.pause();
      try {
        const { runWeixinChannelBinding } = await import('./weixin-bind.js');
        await runWeixinChannelBinding({
          botId,
          customHome: options.customHome,
          channelId: weixinChannelId,
        });
      } finally {
        rl.resume();
      }
      return;
    }

    let channelBinding: FeishuChannelBinding;

    if (bindMode === '1') {
      const domainInput = await ask('飞书域名版本 (feishu / lark)', 'feishu');
      const domain: 'feishu' | 'lark' = domainInput === 'lark' ? 'lark' : 'feishu';
      const channelId = await ask('渠道实例 ID', defaultChannelId);
      const qrPngPath = join(getHomePaths(options.customHome).home, `qr-${botId}.png`);

      rl.pause();
      console.log('\n⏳ 正在向飞书申请创建二维码...（随时按 Esc 或 Ctrl+C 取消）');

      const ac = new AbortController();
      let cancelReason: CancelReason | null = null;
      const stopWatching = watchCancelKeys({
        onCancel: (reason) => {
          cancelReason = reason;
          ac.abort();
        },
      });

      let reg: Awaited<ReturnType<typeof registerFeishuAppViaQr>>;
      try {
        reg = await registerFeishuAppViaQr({
          botName: bot.name,
          botDescription: bot.description,
          domain,
          createOnly: true,
          signal: ac.signal,
          onQRCodeReady: async ({ url, expireIn }) => {
            try {
              writeFileSync(qrPngPath, '', { mode: 0o600 });
              chmodSync(qrPngPath, 0o600);
            } catch {
              // ignore pre-create mode errors on non-POSIX filesystems
            }
            const { terminalText } = await renderQrForTerminalAndFile(url, qrPngPath);
            try {
              chmodSync(qrPngPath, 0o600);
            } catch {
              // ignore chmod errors on non-POSIX filesystems
            }
            console.log(`\n请使用飞书 App 扫码确认创建机器人（有效期约 ${expireIn} 秒，按 Esc 或 Ctrl+C 取消）：\n`);
            console.log(terminalText);
            if (process.platform === 'darwin' && !process.env.SSH_CONNECTION) {
              try {
                const child = spawn('open', [qrPngPath], { detached: true, stdio: 'ignore' });
                child.unref();
              } catch {
                // ignore if GUI open unavailable
              }
            }
            console.log(`📌 图片二维码已生成（本地桌面会自动弹出）：${qrPngPath}`);
            console.log(`🔗 或直接在浏览器打开确认：${url}\n`);
          },
          onStatusChange: ({ status }) => {
            if (status === 'slow_down') {
              console.log('⏳ 飞书提示放慢轮询频率，继续等待扫码确认...');
            } else if (status === 'domain_switched') {
              console.log('🌐 检测到账号归属国际版 Lark，已自动切换域名...');
            }
          },
        });
      } catch (err) {
        if (cancelReason !== null) {
          throw new UserCancelledError(cancelReason);
        }
        throw err;
      } finally {
        stopWatching();
        if (existsSync(qrPngPath)) {
          try {
            unlinkSync(qrPngPath);
          } catch {
            // ignore cleanup failure
          }
        }
      }

      console.log(`\n✅ 飞书应用创建成功！App ID: ${reg.appId}`);
      const verified = await verifyFeishuCredentials({
        appId: reg.appId,
        appSecret: reg.appSecret,
        domain: reg.domain,
      });
      console.log(`✅ 凭证校验通过：机器人名称=${verified.botName ?? bot.name}`);

      const secretRef = upsertHomeEnvSecret(
        makeEnvKeyForChannel(botId, channelId),
        reg.appSecret,
        options.customHome,
      );

      channelBinding = {
        id: channelId,
        type: 'feishu',
        enabled: true,
        appId: reg.appId,
        appSecret: secretRef,
        domain: reg.domain,
        access: {
          dmPolicy: reg.ownerOpenId ? 'allowlist' : 'open',
          allowedUsers: reg.ownerOpenId ? [reg.ownerOpenId] : [],
          groupPolicy: 'mention',
          allowedGroups: [],
        },
        ux: {
          enableLiveCot: true,
          enableSlashPanelSync: true,
          showToolDetails: true,
        },
      };
    } else {
      const domainInput = await ask('飞书域名版本 (feishu / lark)', 'feishu');
      const domain: 'feishu' | 'lark' = domainInput === 'lark' ? 'lark' : 'feishu';
      const channelId = await ask('渠道实例 ID', defaultChannelId);
      const appId = await ask('请输入飞书 App ID (cli_...)');
      rl.pause();
      const appSecret = await promptSecret('请输入飞书 App Secret（输入过程已隐藏）: ');
      rl.resume();

      if (!appId || !appSecret) {
        throw new Error('App ID 与 App Secret 不能为空');
      }

      console.log('⏳ 正在验证飞书应用凭证...');
      const verified = await verifyFeishuCredentials({ appId, appSecret, domain });
      console.log(`✅ 凭证校验通过：机器人名称=${verified.botName ?? appId}`);

      const allowOpenId = await ask('私聊白名单 open_id（留空则允许所有私聊）', '');
      const secretRef = upsertHomeEnvSecret(
        makeEnvKeyForChannel(botId, channelId),
        appSecret,
        options.customHome,
      );

      channelBinding = {
        id: channelId,
        type: 'feishu',
        enabled: true,
        appId,
        appSecret: secretRef,
        domain,
        access: {
          dmPolicy: allowOpenId ? 'allowlist' : 'open',
          allowedUsers: allowOpenId ? [allowOpenId] : [],
          groupPolicy: 'mention',
          allowedGroups: [],
        },
        ux: {
          enableLiveCot: true,
          enableSlashPanelSync: true,
          showToolDetails: true,
        },
      };
    }

    registry.addChannel(botId, channelBinding);
    console.log(`✅ 已将飞书渠道 "${channelBinding.id}" 绑定到 Bot "${botId}"（密钥已安全存入 .env）`);

    const reloadRes = await triggerGatewayReload(botId, options.customHome);
    console.log(reloadRes.ok ? `🚀 ${reloadRes.message}` : `ℹ️ ${reloadRes.message}`);
  } finally {
    rl.close();
  }
}
