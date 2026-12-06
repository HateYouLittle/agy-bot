import { BotSqliteStore, type SessionRecord } from '../memory/sqlite-store.js';

export class SessionStore {
  private readonly stores = new Map<string, BotSqliteStore>();

  constructor(private readonly customHome?: string) {}

  getStore(botId: string): BotSqliteStore {
    let store = this.stores.get(botId);
    if (!store) {
      store = BotSqliteStore.forBot(botId, this.customHome);
      this.stores.set(botId, store);
    }
    return store;
  }

  getSession(botId: string, chatKey: string): SessionRecord | null {
    return this.getStore(botId).getSessionByChatKey(chatKey);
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

  closeAll(): void {
    for (const store of this.stores.values()) {
      store.close();
    }
    this.stores.clear();
  }
}
