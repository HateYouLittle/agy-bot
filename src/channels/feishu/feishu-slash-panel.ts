import type * as lark from '@larksuiteoapi/node-sdk';

const SLASH_ENDPOINT = '/open-apis/application/v7/app_slash_commands';

const SLASH_MANIFEST = [
  { command: 'm', icon: 'skill_outlined', default: '打开交互控制台菜单', en_us: 'Open interactive menu' },
  { command: 'new', icon: 'chat-ai_outlined', default: '开启新会话', en_us: 'Start a new session' },
  { command: 'stop', icon: 'clear_outlined', default: '停止当前任务', en_us: 'Stop current task' },
  { command: 'steer', icon: 'promptword_outlined', default: '运行中补充纠偏指令', en_us: 'Steer current task' },
  { command: 'model', icon: 'ai-agent_outlined', default: '查看或切换模型', en_us: 'View or switch model' },
  { command: 'effort', icon: 'ai-deepthink_outlined', default: '查看或切换推理等级', en_us: 'View or switch reasoning effort' },
  { command: 'permission', icon: 'skill_outlined', default: '查看或切换执行权限模式', en_us: 'View or switch execution mode' },
  { command: 'approval', icon: 'skill_outlined', default: '切换工具审批策略 (smart/turbo/strict)', en_us: 'Switch approval policy (smart/turbo/strict)' },
  { command: 'turbo', icon: 'ai-functions_outlined', default: '开启 Turbo 全自动零审批模式', en_us: 'Enable Turbo zero-approval mode' },
  { command: 'smart', icon: 'ai-functions_outlined', default: '开启 Smart 智能审批模式', en_us: 'Enable Smart approval mode' },
  { command: 'history', icon: 'chat-ai_outlined', default: '查看最近历史消息（仅私聊）', en_us: 'View recent history (DM only)' },
  { command: 'compact', icon: 'folder_outlined', default: '压缩并交接上下文', en_us: 'Compact session context' },
  { command: 'memory', icon: 'ai-functions_outlined', default: '查看或检索 Bot 长期记忆', en_us: 'Search or view bot memory' },
  { command: 'skills', icon: 'skill_outlined', default: '查看 Bot 已加载技能', en_us: 'List bot skills' },
  { command: 'evolve', icon: 'ai-functions_outlined', default: '手动触发后台反思与自进化', en_us: 'Trigger self-evolution reflection' },
  { command: 'rollback', icon: 'clear_outlined', default: '查看或回滚演化快照', en_us: 'View or rollback evolution snapshots' },
  { command: 'status', icon: 'ai-functions_outlined', default: '查看运行与渠道状态', en_us: 'Show status' },
  { command: 'usage', icon: 'ai-functions_outlined', default: '查看订阅额度与刷新时间', en_us: 'View subscription quota usage' },
  { command: 'cron', icon: 'ai-functions_outlined', default: '管理定时任务 (list/add/run/pause/del)', en_us: 'Manage scheduled cron jobs' },
  { command: 'quota', icon: 'ai-functions_outlined', default: '配置订阅额度与重置前余量提醒', en_us: 'Configure quota alerts' },
  { command: 'help', icon: 'chat-ai_outlined', default: '查看命令帮助', en_us: 'Show help' },
];

export async function syncFeishuSlashCommands(
  client: lark.Client,
  logger: (msg: string) => void = () => {},
): Promise<void> {
  try {
    const existingResp = (await client.request({
      method: 'GET',
      url: SLASH_ENDPOINT,
    })) as { code?: number; data?: { items?: Array<{ command?: string }> } };

    if (existingResp?.code && existingResp.code !== 0) {
      logger(`[feishu] slash panel sync skipped (code=${existingResp.code})`);
      return;
    }

    const existingSet = new Set(
      (existingResp?.data?.items ?? [])
        .map((item) => item.command?.trim())
        .filter((c): c is string => Boolean(c)),
    );

    let created = 0;
    for (const item of SLASH_MANIFEST) {
      if (existingSet.has(item.command)) continue;
      const resp = (await client.request({
        method: 'POST',
        url: SLASH_ENDPOINT,
        data: {
          command: item.command,
          description: {
            default_value: item.default,
            i18n: {
              zh_cn: item.default,
              en_us: item.en_us,
            },
            icon: { icon_key: item.icon },
          },
        },
      })) as { code?: number };
      if (!resp?.code || resp.code === 0) {
        created += 1;
      }
    }
    if (created > 0) {
      logger(`[feishu] synced ${created} slash commands to Feishu "/" panel`);
    }
  } catch (err) {
    logger(
      `[feishu] slash command panel sync skipped: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
