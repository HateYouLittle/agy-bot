import { BotRegistry } from '../bots/bot-registry.js';
import { SharedPoolManager } from '../bots/shared-pool.js';
import type { BotConfig, ChannelBinding } from '../config/schema.js';
import { initHomeStorage, loadGlobalConfig } from '../config/store.js';
import { runBotOnboardWizard, triggerGatewayReload } from './onboard.js';
import { isUserCancelledError, promptText } from './prompt-utils.js';
import { runWeixinChannelBinding } from './weixin-bind.js';

async function fetchGatewayStatus(customHome?: string): Promise<{
  running: boolean;
  bots?: Array<{
    id: string;
    name: string;
    channels: Array<{ id: string; type: string; connected: boolean; state: string }>;
  }>;
}> {
  const cfg = loadGlobalConfig(customHome);
  const url = `http://${cfg.controlPlane.host}:${cfg.controlPlane.port}/api/v1/status`;
  try {
    const resp = await fetch(url, {
      headers: { authorization: `Bearer ${cfg.controlPlane.token}` },
      signal: AbortSignal.timeout(2000),
    });
    if (!resp.ok) return { running: false };
    const data = (await resp.json()) as {
      bots?: Array<{
        id: string;
        name: string;
        channels: Array<{ id: string; type: string; connected: boolean; state: string }>;
      }>;
    };
    return { running: true, bots: data.bots ?? [] };
  } catch {
    return { running: false };
  }
}

async function pickBot(bots: BotConfig[], title = '请选择 Bot'): Promise<BotConfig | null> {
  if (bots.length === 0) {
    console.log('\n暂无 Bot，请先选择 [1] 新建 Bot。\n');
    return null;
  }
  console.log(`\n${title}:`);
  bots.forEach((b, i) => {
    const ch = b.channels.map((c) => `${c.type}:${c.id}`).join(', ') || '无渠道';
    console.log(`  [${i + 1}] ${b.id} (${b.name}) | mode=${b.runtime.defaultMode} | approval=${b.runtime.approvalPolicy} | channels=[${ch}]`);
  });
  const choice = await promptText('输入序号 (0 返回)', '1');
  if (choice === '0') return null;
  const idx = Number(choice) - 1;
  if (!Number.isInteger(idx) || idx < 0 || idx >= bots.length) {
    console.log('⚠️ 无效序号。\n');
    return null;
  }
  return bots[idx];
}

export function formatChannelIdentity(c: ChannelBinding): string {
  if (c.type === 'feishu') return `appId=${c.appId}`;
  if (c.type === 'telegram') return `api=${c.apiBaseUrl}`;
  return `accountId=${c.accountId}`;
}

async function manageBotChannels(customHome?: string): Promise<void> {
  const registry = new BotRegistry(customHome);
  const bot = await pickBot(registry.listBots(), '选择要管理渠道的 Bot');
  if (!bot) return;

  console.log(`\n当前 Bot "${bot.id}" 已绑定渠道：`);
  if (bot.channels.length === 0) {
    console.log('  (无)');
  } else {
    bot.channels.forEach((c, i) => {
      console.log(`  ${i + 1}. ${c.id} (${c.type}, ${formatChannelIdentity(c)}, enabled=${c.enabled})`);
    });
  }

  console.log('\n操作选项：');
  console.log('  [1] 新增飞书渠道（扫码一键建应用 / 手动输入）');
  console.log('  [2] 新增微信渠道（iLink ClawBot 终端扫码绑定）');
  console.log('  [3] 移除已有渠道');
  console.log('  [0] 返回');
  const op = await promptText('请选择', '1');

  if (op === '1') {
    await runBotOnboardWizard({ initialBotId: bot.id, customHome });
    return;
  }

  if (op === '2') {
    await runWeixinChannelBinding({ botId: bot.id, customHome });
    return;
  }

  if (op === '3' && bot.channels.length > 0) {
    const idxRaw = await promptText('输入要移除的渠道序号 (0 取消)', '0');
    const idx = Number(idxRaw) - 1;
    if (Number.isInteger(idx) && idx >= 0 && idx < bot.channels.length) {
      const target = bot.channels[idx];
      registry.removeChannel(bot.id, target.id);
      console.log(`✅ 已移除渠道 "${target.id}"`);
      const reloadRes = await triggerGatewayReload(bot.id, customHome);
      console.log(reloadRes.ok ? `🚀 ${reloadRes.message}` : `ℹ️ ${reloadRes.message}`);
    }
  }
}

async function editBotDefaults(customHome?: string): Promise<void> {
  const registry = new BotRegistry(customHome);
  const bot = await pickBot(registry.listBots(), '选择要修改默认配置的 Bot');
  if (!bot) return;

  console.log(`\n当前 "${bot.id}" 默认配置：`);
  console.log(`  defaultModel   = ${bot.runtime.defaultModel ?? '(跟随系统)'}`);
  console.log(`  defaultEffort  = ${bot.runtime.defaultEffort ?? '(跟随系统)'}`);
  console.log(`  defaultMode    = ${bot.runtime.defaultMode}`);
  console.log(`  approvalPolicy = ${bot.runtime.approvalPolicy}`);
  console.log(`  skillGovernance= ${bot.evolution.skillGovernance}\n`);

  const model = await promptText(
    '默认模型 ID（留空保持不变，clear 清空）',
    bot.runtime.defaultModel ?? '',
  );
  const effort = await promptText(
    '默认思考深度 (low/medium/high/xhigh/max，留空保持)',
    bot.runtime.defaultEffort ?? '',
  );
  const mode = await promptText(
    '默认工作模式 (auto/accept-edits/default/plan)',
    bot.runtime.defaultMode,
  );
  const approval = await promptText(
    '默认审批策略 (smart/turbo/strict)',
    bot.runtime.approvalPolicy,
  );
  const governance = await promptText(
    '自进化治理 (approval/auto/manual)',
    bot.evolution.skillGovernance,
  );

  registry.updateBot(bot.id, (cur) => ({
    ...cur,
    runtime: {
      ...cur.runtime,
      ...(model === 'clear' ? { defaultModel: undefined } : model ? { defaultModel: model } : {}),
      ...(effort && ['low', 'medium', 'high', 'xhigh', 'max'].includes(effort)
        ? { defaultEffort: effort as BotConfig['runtime']['defaultEffort'] }
        : {}),
      ...(mode && ['auto', 'accept-edits', 'default', 'plan'].includes(mode)
        ? { defaultMode: mode as BotConfig['runtime']['defaultMode'] }
        : {}),
      ...(approval && ['smart', 'turbo', 'strict'].includes(approval)
        ? { approvalPolicy: approval as BotConfig['runtime']['approvalPolicy'] }
        : {}),
    },
    evolution: {
      ...cur.evolution,
      ...(governance && ['approval', 'auto', 'manual'].includes(governance)
        ? { skillGovernance: governance as BotConfig['evolution']['skillGovernance'] }
        : {}),
    },
  }));
  console.log(`✅ 已保存 "${bot.id}" 默认配置（后续新会话与运行中审批立即生效）。`);
}

async function manageSharedPoolMounts(customHome?: string): Promise<void> {
  const pool = new SharedPoolManager(customHome);
  const registry = new BotRegistry(customHome);
  const skills = pool.listSkills();
  const mcps = Object.keys(pool.listMcpServers());

  console.log('\n公共资产池概览：');
  console.log(`  共享技能 (${skills.length}): ${skills.join(', ') || '(空)'}`);
  console.log(`  共享 MCP (${mcps.length}): ${mcps.join(', ') || '(空)'}`);

  if (skills.length === 0 && mcps.length === 0) {
    console.log('\n提示：可用 `agy-bot pool skill-add <目录>` 或 `agy-bot pool mcp-add <名称> <命令>` 添加公共资产。');
    return;
  }

  const bot = await pickBot(registry.listBots(), '选择要挂载公共资产的 Bot');
  if (!bot) return;

  const skillInput = await promptText('要追加挂载的共享技能名（逗号分隔，留空跳过）', '');
  const mcpInput = await promptText('要追加挂载的共享 MCP 名（逗号分隔，留空跳过）', '');
  const addSkills = skillInput.split(',').map((s) => s.trim()).filter(Boolean);
  const addMcps = mcpInput.split(',').map((s) => s.trim()).filter(Boolean);

  if (addSkills.length > 0 || addMcps.length > 0) {
    registry.mountSharedAssets(bot.id, { skills: addSkills, mcp: addMcps });
    console.log('✅ 已更新公共资产白名单挂载。');
  }
}

export async function runInteractiveSetupMenu(customHome?: string): Promise<void> {
  initHomeStorage(customHome);
  const registry = new BotRegistry(customHome);

  while (true) {
    const bots = registry.listBots();
    const gw = await fetchGatewayStatus(customHome);

    console.log('\n╔══════════════════════════════════════════════════════╗');
    console.log('║          agy-bot 交互式控制台 (Setup Wizard)         ║');
    console.log('╚══════════════════════════════════════════════════════╝');
    console.log(
      `网关状态: ${gw.running ? '🟢 运行中 (支持零停机热加载)' : '⚪ 未启动 (配置完成后可运行 `agy-bot start`)'}`,
    );
    console.log(`当前 Bot (${bots.length} 个):`);
    if (bots.length === 0) {
      console.log('  (暂无 Bot)');
    } else {
      for (const b of bots) {
        const liveBot = gw.bots?.find((lb) => lb.id === b.id);
        const chText = b.channels.length
          ? b.channels
              .map((c) => {
                const liveCh = liveBot?.channels.find((lc) => lc.id === c.id);
                const state = liveCh ? (liveCh.connected ? '🟢' : `🔴${liveCh.state}`) : '⚪';
                return `${state}${c.type}:${c.id}`;
              })
              .join(', ')
          : '无渠道';
        console.log(
          `  - ${b.id} (${b.name}) | mode=${b.runtime.defaultMode} | approval=${b.runtime.approvalPolicy} | [${chText}]`,
        );
      }
    }

    console.log('\n请选择操作：');
    console.log('  [1] 新建 Bot 并接入飞书（扫码一键创建 / 手动输入）');
    console.log('  [2] 给已有 Bot 添加或移除飞书渠道');
    console.log('  [3] 修改 Bot 默认配置（模型 / 思考深度 / 模式 / 审批策略）');
    console.log('  [4] 查看实时状态 & 热加载网关渠道');
    console.log('  [5] 管理公共资产池挂载（共享技能 / MCP）');
    console.log('  [6] 给已有 Bot 绑定微信渠道（终端扫码绑定）');
    console.log('  [0] 退出 (或按 Esc / Ctrl+C)');

    let inMainPrompt = true;
    try {
      const choice = await promptText('\n请输入编号', '1');
      inMainPrompt = false;
      if (choice === '0' || choice.toLowerCase() === 'q') {
        console.log('再见！');
        return;
      } else if (choice === '1') {
        await runBotOnboardWizard({ customHome });
      } else if (choice === '2') {
        await manageBotChannels(customHome);
      } else if (choice === '3') {
        await editBotDefaults(customHome);
      } else if (choice === '4') {
        const latest = await fetchGatewayStatus(customHome);
        console.log('\n实时状态：', JSON.stringify(latest, null, 2));
        if (latest.running) {
          const doReload = await promptText('是否立即热加载渠道配置？(y/N)', 'N');
          if (doReload.toLowerCase() === 'y') {
            const res = await triggerGatewayReload(undefined, customHome);
            console.log(res.message);
          }
        }
      } else if (choice === '5') {
        await manageSharedPoolMounts(customHome);
      } else if (choice === '6') {
        const bot = await pickBot(registry.listBots(), '选择要绑定微信渠道的 Bot');
        if (bot) {
          await runWeixinChannelBinding({ botId: bot.id, customHome });
        }
      } else {
        console.log('⚠️ 请输入 0-6 之间的编号。');
      }
    } catch (err) {
      if (isUserCancelledError(err)) {
        if (err.reason === 'SIGINT') {
          throw err;
        }
        if (inMainPrompt) {
          console.log('\n再见！');
          return;
        }
        console.log('\n↩️ 已返回主菜单。');
        continue;
      }
      console.error(`❌ 操作出错: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
