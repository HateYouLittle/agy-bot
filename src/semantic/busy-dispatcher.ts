import type { InboundMessage } from './types.js';

export interface ActiveTurnHandle {
  chatKey: string;
  botId: string;
  sessionId: string;
  abortController: AbortController;
  steerBuffer: string[];
  startedAt: number;
}

export type TurnExecutor = (message: InboundMessage, steerNotes: string[]) => Promise<void>;

interface QueuedTurn {
  message: InboundMessage;
  executor: TurnExecutor;
}

export interface BusyTurnDispatcherOptions {
  maxQueuePerChat?: number;
  onError?: (error: unknown, message: InboundMessage) => void;
  onCancel?: (handle: ActiveTurnHandle) => void;
}

/**
 * Per-chatKey busy-state scheduler inspired by dsh-im's BusyMessageDispatcher:
 * - Immediate control commands (/stop, /status, /permission, /m) bypass the queue.
 * - /steer appends steering notes to an active turn or queues a steer prompt.
 * - Normal messages arriving during an active turn are queued in order and drained when the turn ends.
 */
export class BusyTurnDispatcher {
  private readonly active = new Map<string, ActiveTurnHandle>();
  private readonly queues = new Map<string, QueuedTurn[]>();
  private readonly loopPromises = new Map<string, Promise<void>>();
  private readonly maxQueuePerChat: number;
  private readonly onError?: (error: unknown, message: InboundMessage) => void;
  private onCancel?: (handle: ActiveTurnHandle) => void;

  constructor(options?: BusyTurnDispatcherOptions) {
    this.maxQueuePerChat = Math.max(1, options?.maxQueuePerChat ?? 20);
    this.onError = options?.onError;
    this.onCancel = options?.onCancel;
  }

  setOnCancel(handler: ((handle: ActiveTurnHandle) => void) | undefined): void {
    this.onCancel = handler;
  }

  isBusy(chatKey: string): boolean {
    return this.active.has(chatKey);
  }

  getActiveTurn(chatKey: string): ActiveTurnHandle | undefined {
    return this.active.get(chatKey);
  }

  queueDepth(chatKey: string): number {
    return this.queues.get(chatKey)?.length ?? 0;
  }

  addSteerInstruction(chatKey: string, instruction: string): boolean {
    const turn = this.active.get(chatKey);
    if (!turn) return false;
    turn.steerBuffer.push(instruction.trim());
    return true;
  }

  cancelActiveTurn(chatKey: string): ActiveTurnHandle | undefined {
    const turn = this.active.get(chatKey);
    if (!turn) return undefined;
    turn.abortController.abort(new Error('Cancelled by user (/stop)'));
    try {
      this.onCancel?.(turn);
    } catch {
      // Never block turn cancellation
    }
    return turn;
  }

  cancelAll(reason = 'Cancelled during shutdown'): ActiveTurnHandle[] {
    this.queues.clear();
    const cancelled: ActiveTurnHandle[] = [];
    for (const turn of this.active.values()) {
      turn.abortController.abort(new Error(reason));
      cancelled.push(turn);
    }
    return cancelled;
  }

  async waitForIdle(timeoutMs?: number): Promise<boolean> {
    const pending = Array.from(this.loopPromises.values());
    if (pending.length === 0) return true;

    const allSettled = Promise.allSettled(pending).then(() => true);
    if (timeoutMs === undefined || timeoutMs <= 0) {
      return await allSettled;
    }

    return await new Promise<boolean>((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        resolve(false);
      }, timeoutMs);
      timer.unref?.();

      void allSettled.then(() => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  /**
   * Enqueues or runs a turn for chatKey.
   * Returns `{ queued: true, position }` if another turn is already running,
   * or `{ queued: false }` once started.
   */
  dispatch(
    message: InboundMessage,
    executor: TurnExecutor,
    onQueued?: (position: number) => Promise<void> | void,
  ): { queued: boolean; position: number; dropped?: boolean; done: Promise<void> } {
    const chatKey = message.target.chatKey;
    if (this.active.has(chatKey)) {
      const q = this.queues.get(chatKey) ?? [];
      if (q.length >= this.maxQueuePerChat) {
        return { queued: true, position: q.length, dropped: true, done: Promise.resolve() };
      }
      q.push({ message, executor });
      this.queues.set(chatKey, q);
      const position = q.length;
      if (onQueued) {
        void Promise.resolve(onQueued(position)).catch(() => undefined);
      }
      return { queued: true, position, done: Promise.resolve() };
    }

    const done = this.runLoop(chatKey, { message, executor });
    this.loopPromises.set(chatKey, done);
    void done.finally(() => {
      if (this.loopPromises.get(chatKey) === done) {
        this.loopPromises.delete(chatKey);
      }
    });
    return { queued: false, position: 0, done };
  }

  private async runLoop(chatKey: string, initialItem: QueuedTurn): Promise<void> {
    let current: QueuedTurn | undefined = initialItem;
    while (current) {
      const abortController = new AbortController();
      const handle: ActiveTurnHandle = {
        chatKey,
        botId: '',
        sessionId: '',
        abortController,
        steerBuffer: [],
        startedAt: Date.now(),
      };
      this.active.set(chatKey, handle);
      try {
        await current.executor(current.message, handle.steerBuffer);
      } catch (err) {
        try {
          if (this.onError) {
            this.onError(err, current.message);
          } else {
            console.error(`[agy-bot] BusyTurnDispatcher executor error (${chatKey}):`, err);
          }
        } catch {
          // Never allow error handler failure to abort the queue drain loop
        }
      } finally {
        this.active.delete(chatKey);
      }

      const q = this.queues.get(chatKey);
      if (q && q.length > 0) {
        current = q.shift();
        if (q.length === 0) this.queues.delete(chatKey);
      } else {
        current = undefined;
      }
    }
  }
}
