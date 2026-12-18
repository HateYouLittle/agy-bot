import { createHash } from 'node:crypto';
import { chmodSync, existsSync, readFileSync } from 'node:fs';
import { writeJsonAtomic } from '../../config/store.js';
import { weixinMessageTimestampMs } from './weixin-api.js';

export const WEIXIN_SEEN_MESSAGE_LIMIT = 1_000;
export const WEIXIN_CONTEXT_TOKEN_USER_LIMIT = 1_000;
export const WEIXIN_RECENT_OUTBOUND_LIMIT = 100;
export const WEIXIN_RECENT_OUTBOUND_TEXT_LIMIT = 8_000;
export const WEIXIN_RECENT_OUTBOUND_MATCH_TOLERANCE_MS = 3_000;
export const WEIXIN_TYPING_FAILURE_COOLDOWN_MS = 60_000;

export interface WeixinContextTokenEntry {
  token: string;
  seq: number;
  updatedAt: number;
}

export interface WeixinOutboundSnapshot {
  messageId: string;
  text: string;
  timestampMs: number;
}

export interface WeixinPersistedState {
  version: 1;
  tokenFingerprint: string | null;
  getUpdatesBuf: string;
  seenMessageIds: string[];
  contextTokens: Record<string, WeixinContextTokenEntry>;
  recentOutbound: WeixinOutboundSnapshot[];
}

export interface WeixinQuoteDetails {
  messageId?: string | number | null;
  createTimeMs?: number | string | null;
  updateTimeMs?: number | string | null;
}

function createEmptyState(): WeixinPersistedState {
  return {
    version: 1,
    tokenFingerprint: null,
    getUpdatesBuf: '',
    seenMessageIds: [],
    contextTokens: {},
    recentOutbound: [],
  };
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function toFiniteInt(value: unknown): number | null {
  const num =
    typeof value === 'string' && value.trim() ? Number(value) : typeof value === 'number' ? value : NaN;
  return Number.isFinite(num) ? Math.trunc(num) : null;
}

function normalizeContextTokens(value: unknown): Record<string, WeixinContextTokenEntry> {
  const result: Record<string, WeixinContextTokenEntry> = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return result;
  for (const [userId, raw] of Object.entries(value as Record<string, unknown>)) {
    const id = nonEmptyString(userId);
    const entry = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
    const token = nonEmptyString(entry?.token);
    if (!id || !token) continue;
    result[id] = {
      token,
      seq: toFiniteInt(entry?.seq) ?? 0,
      updatedAt: toFiniteInt(entry?.updatedAt) ?? Date.now(),
    };
  }
  return trimContextTokens(result);
}

function trimContextTokens(
  map: Record<string, WeixinContextTokenEntry>,
): Record<string, WeixinContextTokenEntry> {
  const entries = Object.entries(map);
  if (entries.length <= WEIXIN_CONTEXT_TOKEN_USER_LIMIT) return map;
  entries.sort((a, b) => a[1].updatedAt - b[1].updatedAt);
  const kept = entries.slice(entries.length - WEIXIN_CONTEXT_TOKEN_USER_LIMIT);
  const next: Record<string, WeixinContextTokenEntry> = {};
  for (const [id, entry] of kept) next[id] = entry;
  return next;
}

function normalizeRecentOutbound(value: unknown): WeixinOutboundSnapshot[] {
  if (!Array.isArray(value)) return [];
  const result: WeixinOutboundSnapshot[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const rec = raw as Record<string, unknown>;
    const messageId = nonEmptyString(rec.messageId ?? rec.message_id);
    const text = nonEmptyString(rec.text);
    const timestampMs = toFiniteInt(rec.timestampMs ?? rec.timestamp_ms);
    if (!messageId || !text || timestampMs === null) continue;
    result.push({
      messageId,
      text: [...text].slice(0, WEIXIN_RECENT_OUTBOUND_TEXT_LIMIT).join(''),
      timestampMs,
    });
  }
  return result.slice(-WEIXIN_RECENT_OUTBOUND_LIMIT);
}

function normalizeState(value: unknown): WeixinPersistedState {
  const raw = value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
  const fingerprint = nonEmptyString(raw.tokenFingerprint);
  return {
    version: 1,
    tokenFingerprint: fingerprint,
    getUpdatesBuf: typeof raw.getUpdatesBuf === 'string' ? raw.getUpdatesBuf : '',
    seenMessageIds: Array.isArray(raw.seenMessageIds)
      ? raw.seenMessageIds
          .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
          .slice(-WEIXIN_SEEN_MESSAGE_LIMIT)
      : [],
    contextTokens: normalizeContextTokens(raw.contextTokens),
    recentOutbound: normalizeRecentOutbound(raw.recentOutbound),
  };
}

export function fingerprintWeixinToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export class WeixinChannelStateStore {
  private state: WeixinPersistedState = createEmptyState();
  private writeQueue: Promise<void> = Promise.resolve();
  private loaded = false;

  typingTicket: string | null = null;
  typingCooldownUntil = 0;

  constructor(readonly filePath: string) {}

  static async open(filePath: string): Promise<WeixinChannelStateStore> {
    const store = new WeixinChannelStateStore(filePath);
    await store.load();
    return store;
  }

  async load(): Promise<this> {
    let needsPersist = false;
    if (existsSync(this.filePath)) {
      try {
        const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as unknown;
        this.state = normalizeState(parsed);
      } catch (error) {
        throw new Error(
          `Failed to read Weixin channel state: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    } else {
      this.state = createEmptyState();
      needsPersist = true;
    }
    this.loaded = true;
    try {
      chmodSync(this.filePath, 0o600);
    } catch {
      // file may not exist yet; it will be created with 0600 on first persist
    }
    if (needsPersist) await this.schedulePersist();
    return this;
  }

  private async ensureLoaded(): Promise<void> {
    if (!this.loaded) await this.load();
  }

  private schedulePersist(): Promise<void> {
    const snapshot = structuredClone(this.state);
    const operation = this.writeQueue
      .catch(() => undefined)
      .then(() => {
        writeJsonAtomic(this.filePath, snapshot);
        try {
          chmodSync(this.filePath, 0o600);
        } catch {
          // ignore chmod failure on exotic filesystems
        }
      });
    this.writeQueue = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  async flush(): Promise<void> {
    await this.writeQueue.catch(() => undefined);
  }

  async bindToken(botToken: string): Promise<boolean> {
    await this.ensureLoaded();
    const fingerprint = fingerprintWeixinToken(botToken);
    if (this.state.tokenFingerprint === fingerprint) return false;
    this.state.tokenFingerprint = fingerprint;
    // A replaced bot token must not reuse cursor/context/outbound state from the old login.
    this.state.getUpdatesBuf = '';
    this.state.contextTokens = {};
    this.state.recentOutbound = [];
    await this.schedulePersist();
    return true;
  }

  hasSeenMessage(messageId: string): boolean {
    return this.state.seenMessageIds.includes(messageId);
  }

  async markSeenMessage(messageId: string): Promise<void> {
    await this.ensureLoaded();
    if (!messageId || this.hasSeenMessage(messageId)) return;
    this.state.seenMessageIds.push(messageId);
    if (this.state.seenMessageIds.length > WEIXIN_SEEN_MESSAGE_LIMIT) {
      this.state.seenMessageIds.splice(
        0,
        this.state.seenMessageIds.length - WEIXIN_SEEN_MESSAGE_LIMIT,
      );
    }
    await this.schedulePersist();
  }

  getUpdatesBuf(): string {
    return this.state.getUpdatesBuf;
  }

  async setUpdatesBuf(value: string): Promise<void> {
    await this.ensureLoaded();
    if (typeof value !== 'string' || value === this.state.getUpdatesBuf) return;
    this.state.getUpdatesBuf = value;
    await this.schedulePersist();
  }

  async setGetUpdatesBuf(value: string): Promise<void> {
    await this.setUpdatesBuf(value);
  }

  async recordContextToken(
    userId: string,
    contextToken: string,
    seqOrTs?: number | string | null,
    timestampMs?: number,
  ): Promise<void> {
    await this.ensureLoaded();
    const id = nonEmptyString(userId);
    const token = nonEmptyString(contextToken);
    if (!id || !token) return;
    const previous = this.state.contextTokens[id];
    const seq = toFiniteInt(seqOrTs);
    const effectiveSeq = seq ?? previous?.seq ?? 0;
    if (previous) {
      if (seq !== null && previous.seq > 0 && seq < previous.seq) return;
      if (
        seq === null &&
        timestampMs !== undefined &&
        Number.isFinite(timestampMs) &&
        previous.updatedAt > timestampMs
      ) {
        return;
      }
    }
    const updatedAt =
      timestampMs !== undefined && Number.isFinite(timestampMs)
        ? Math.trunc(timestampMs)
        : Date.now();
    this.state.contextTokens[id] = {
      token,
      seq: effectiveSeq,
      updatedAt,
    };
    this.state.contextTokens = trimContextTokens(this.state.contextTokens);
    await this.schedulePersist();
  }

  getContextToken(userId: string): string | undefined {
    return this.state.contextTokens[userId]?.token;
  }

  getContextTokenEntry(userId: string): WeixinContextTokenEntry | undefined {
    const entry = this.state.contextTokens[userId];
    return entry ? { ...entry } : undefined;
  }

  async recordOutbound(messageId: string, text: string, timestampMs: number): Promise<void> {
    await this.ensureLoaded();
    const id = nonEmptyString(messageId);
    const content = nonEmptyString(text);
    if (!id || !content || !Number.isFinite(timestampMs)) return;
    const entry: WeixinOutboundSnapshot = {
      messageId: id,
      text: [...content].slice(0, WEIXIN_RECENT_OUTBOUND_TEXT_LIMIT).join(''),
      timestampMs: Math.trunc(timestampMs),
    };
    this.state.recentOutbound = this.state.recentOutbound.filter((item) => item.messageId !== id);
    this.state.recentOutbound.push(entry);
    if (this.state.recentOutbound.length > WEIXIN_RECENT_OUTBOUND_LIMIT) {
      this.state.recentOutbound.splice(
        0,
        this.state.recentOutbound.length - WEIXIN_RECENT_OUTBOUND_LIMIT,
      );
    }
    await this.schedulePersist();
  }

  lookupOutboundForQuote(details: WeixinQuoteDetails): string | null {
    const messageId =
      details.messageId === undefined || details.messageId === null
        ? null
        : nonEmptyString(String(details.messageId));
    if (messageId) {
      const exact = this.state.recentOutbound.find((entry) => entry.messageId === messageId);
      if (exact) return exact.text;
    }
    const quotedTimes = [
      toFiniteInt(details.createTimeMs),
      toFiniteInt(details.updateTimeMs),
      weixinMessageTimestampMs(messageId),
    ].filter((value): value is number => value !== null);
    if (quotedTimes.length === 0) return null;
    const candidates = this.state.recentOutbound.filter((entry) =>
      quotedTimes.some(
        (quotedAt) =>
          quotedAt >= entry.timestampMs - WEIXIN_RECENT_OUTBOUND_MATCH_TOLERANCE_MS &&
          quotedAt <= entry.timestampMs + WEIXIN_RECENT_OUTBOUND_MATCH_TOLERANCE_MS,
      ),
    );
    return candidates.length === 1 ? candidates[0].text : null;
  }

  getTypingTicket(): string | null {
    return this.typingTicket;
  }

  setTypingTicket(ticket: string | null): void {
    const value = nonEmptyString(ticket);
    if (value) {
      this.typingTicket = value;
      this.typingCooldownUntil = 0;
    }
  }

  rememberTypingTicket(ticket: string | null): void {
    this.setTypingTicket(ticket);
  }

  markTypingFailure(now = Date.now()): void {
    this.typingTicket = null;
    this.typingCooldownUntil = now + WEIXIN_TYPING_FAILURE_COOLDOWN_MS;
  }

  isTypingOnCooldown(now = Date.now()): boolean {
    return now < this.typingCooldownUntil;
  }

  snapshot(): WeixinPersistedState {
    return structuredClone(this.state);
  }
}
