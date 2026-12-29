import { resolveSecretValue, type HindsightConfig } from '../config/schema.js';

export interface HindsightRecallItem {
  id?: string;
  text: string;
  type?: string;
  context?: string;
  entities?: string[];
  score?: number;
}

export interface HindsightRecallOptions {
  fetchImpl?: typeof fetch;
  extraEnv?: Record<string, string>;
}

export interface HindsightRetainTurnInput {
  botId: string;
  sessionId: string;
  chatKey: string;
  userText: string;
  assistantText: string;
  timestampIso?: string;
}

function normalizeBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

function buildHeaders(
  config: HindsightConfig,
  extraEnv?: Record<string, string>,
): Record<string, string> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json',
  };
  if (config.apiKey) {
    const token = resolveSecretValue(config.apiKey, extraEnv);
    if (token) {
      headers.authorization = `Bearer ${token}`;
    }
  }
  return headers;
}

export function formatHindsightRecallBlock(
  items: HindsightRecallItem[],
  maxChars = 1400,
): string {
  if (!items.length) return '';
  const seen = new Set<string>();
  const lines: string[] = ['[Hindsight 语义图谱召回]'];
  let totalLen = lines[0].length;

  for (const item of items) {
    const raw = (item.text ?? '').replace(/\s+/g, ' ').trim();
    if (!raw || seen.has(raw)) continue;
    seen.add(raw);
    const prefix = item.type ? `- (${item.type}) ` : '- ';
    const line = `${prefix}${raw.length > 320 ? `${raw.slice(0, 319)}…` : raw}`;
    if (totalLen + line.length + 1 > maxChars) break;
    lines.push(line);
    totalLen += line.length + 1;
  }

  return lines.length > 1 ? lines.join('\n') : '';
}

export async function recallHindsight(
  config: HindsightConfig,
  query: string,
  options?: HindsightRecallOptions,
): Promise<HindsightRecallItem[]> {
  if (!config.enabled || !config.autoRecall) return [];
  const trimmed = query.trim();
  if (!trimmed || trimmed.startsWith('/') || trimmed.length < 4) return [];

  const fetchFn = options?.fetchImpl ?? fetch;
  const endpoint = `${normalizeBaseUrl(config.baseUrl)}/v1/default/banks/${encodeURIComponent(config.bankId)}/memories/recall`;

  const resp = await fetchFn(endpoint, {
    method: 'POST',
    headers: buildHeaders(config, options?.extraEnv),
    body: JSON.stringify({
      query: trimmed.slice(0, 1200),
      budget: config.recallBudget,
      max_tokens: config.recallMaxTokens,
    }),
    signal: AbortSignal.timeout(config.timeoutMs),
  });

  if (!resp.ok) {
    await resp.body?.cancel().catch(() => undefined);
    throw new Error(`Hindsight recall HTTP ${resp.status}`);
  }

  let data: { results?: Array<Record<string, unknown>> };
  try {
    data = (await resp.json()) as { results?: Array<Record<string, unknown>> };
  } catch (err) {
    await resp.body?.cancel().catch(() => undefined);
    throw err;
  }
  const results = Array.isArray(data?.results) ? data.results : [];
  return results
    .map((r) => ({
      id: typeof r.id === 'string' ? r.id : undefined,
      text: typeof r.text === 'string' ? r.text : '',
      type: typeof r.type === 'string' ? r.type : undefined,
      context: typeof r.context === 'string' ? r.context : undefined,
      entities: Array.isArray(r.entities)
        ? r.entities.filter((e): e is string => typeof e === 'string')
        : undefined,
      score: typeof r.score === 'number' ? r.score : undefined,
    }))
    .filter((item) => item.text.trim().length > 0);
}

export async function retainHindsightTurn(
  config: HindsightConfig,
  input: HindsightRetainTurnInput,
  options?: HindsightRecallOptions,
): Promise<{ retained: boolean; reason?: string }> {
  if (!config.enabled || !config.autoRetain) {
    return { retained: false, reason: 'disabled' };
  }
  const userText = input.userText.trim();
  const assistantText = input.assistantText.trim();
  if (!userText || userText.startsWith('/')) {
    return { retained: false, reason: 'slash_or_empty' };
  }
  if (userText.length + assistantText.length < config.retainMinChars) {
    return { retained: false, reason: 'too_short' };
  }

  const content = [
    `User: ${userText.slice(0, 2000)}`,
    `Assistant: ${assistantText.slice(0, 2500)}`,
  ].join('\n\n');

  const fetchFn = options?.fetchImpl ?? fetch;
  const endpoint = `${normalizeBaseUrl(config.baseUrl)}/v1/default/banks/${encodeURIComponent(config.bankId)}/memories`;

  const resp = await fetchFn(endpoint, {
    method: 'POST',
    headers: buildHeaders(config, options?.extraEnv),
    body: JSON.stringify({
      items: [
        {
          content,
          context: `agy-bot conversation (${input.botId} / ${input.chatKey})`,
          timestamp: input.timestampIso ?? new Date().toISOString(),
          document_id: `agy-${input.botId}-${input.sessionId}`,
          metadata: {
            source: 'agy-bot',
            bot_id: input.botId,
            chat_key: input.chatKey,
            session_id: input.sessionId,
          },
        },
      ],
      async: true,
    }),
    signal: AbortSignal.timeout(config.timeoutMs),
  });

  try {
    if (!resp.ok) {
      throw new Error(`Hindsight retain HTTP ${resp.status}`);
    }
    return { retained: true };
  } finally {
    await resp.body?.cancel().catch(() => undefined);
  }
}

export async function checkHindsightHealth(
  config: Pick<HindsightConfig, 'baseUrl' | 'timeoutMs'>,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: boolean; status?: string; error?: string }> {
  try {
    const resp = await fetchImpl(`${normalizeBaseUrl(config.baseUrl)}/health`, {
      method: 'GET',
      signal: AbortSignal.timeout(config.timeoutMs ?? 3000),
    });
    if (!resp.ok) {
      await resp.body?.cancel().catch(() => undefined);
      return { ok: false, error: `HTTP ${resp.status}` };
    }
    let data: { status?: string };
    try {
      data = (await resp.json()) as { status?: string };
    } catch (err) {
      await resp.body?.cancel().catch(() => undefined);
      throw err;
    }
    return { ok: true, status: data.status ?? 'healthy' };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
