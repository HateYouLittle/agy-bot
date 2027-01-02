import { assertValidBotId } from '../config/paths.js';
import { BotSqliteStore, type SessionRecord } from '../memory/sqlite-store.js';

function matchChatKeySegment(chatKey: string, channelId: string, chatId: string): boolean {
  const prefix = `${channelId}:`;
  if (!chatKey.startsWith(prefix)) return false;
  const rest = chatKey.slice(prefix.length).split(':');
  if (rest.length < 2) return false;
  const [chatType, parsedChatId] = rest;
  return (chatType === 'p2p' || chatType === 'group') && parsedChatId === chatId;
}

export class SessionStore {
  private readonly stores = new Map<string, BotSqliteStore>();
  private closed = false;

  constructor(private readonly customHome?: string) {}

  reopen(): void {
    this.closed = false;
  }

  getStore(botId: string): BotSqliteStore {
    if (this.closed) {
      throw new Error(`SessionStore is closed; cannot open store for bot "${botId}"`);
    }
    const validBotId = assertValidBotId(botId);
    let store = this.stores.get(validBotId);
    if (!store) {
      store = BotSqliteStore.forBot(validBotId, this.customHome);
      this.stores.set(validBotId, store);
    }
    return store;
  }

  getSession(botId: string, chatKey: string): SessionRecord | null {
    return this.getStore(botId).getSessionByChatKey(chatKey);
  }

  findSessionByChatId(botId: string, channelId: string, chatId: string): SessionRecord | null {
    const store = this.getStore(botId);
    const directP2p = store.getSessionByChatKey(`${channelId}:p2p:${chatId}`);
    const directGroup = store.getSessionByChatKey(`${channelId}:group:${chatId}`);
    let best: SessionRecord | null = null;
    for (const candidate of [directP2p, directGroup]) {
      if (candidate && (!best || candidate.updatedAt > best.updatedAt)) {
        best = candidate;
      }
    }
    const recent = store.listSessions(500);
    for (const sess of recent) {
      if (
        sess.channelId === channelId &&
        matchChatKeySegment(sess.chatKey, channelId, chatId)
      ) {
        if (!best || sess.updatedAt > best.updatedAt) {
          best = sess;
        }
        break;
      }
    }
    return best;
  }

  saveSession(
    botId: string,
    input: {
      chatKey: string;
      channelId: string;
      agySessionId: string;
      title?: string;
      model?: string | null;
      effort?: string | null;
      mode?: string | null;
    },
  ): SessionRecord {
    return this.getStore(botId).upsertSession(input);
  }

  listSessions(botId: string, limit = 20): SessionRecord[] {
    return this.getStore(botId).listSessions(limit);
  }

  closeBot(botId: string): void {
    const store = this.stores.get(botId);
    if (!store) return;
    this.stores.delete(botId);
    store.close();
  }

  closeAll(): void {
    this.closed = true;
    const entries = Array.from(this.stores.values());
    this.stores.clear();
    for (const store of entries) {
      try {
        store.close();
      } catch {
        // best effort during shutdown
      }
    }
  }
}
