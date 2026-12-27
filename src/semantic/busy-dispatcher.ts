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
  private readonly queues = new Map<string, InboundMessage[]>();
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
      q.push(message);
      this.queues.set(chatKey, q);
      const position = q.length;
      if (onQueued) {
        void Promise.resolve(onQueued(position)).catch(() => undefined);
      }
      return { queued: true, position, done: Promise.resolve() };
    }

    const done = this.runLoop(chatKey, message, executor);
    return { queued: false, position: 0, done };
  }

  private async runLoop(
    chatKey: string,
    initialMessage: InboundMessage,
    executor: TurnExecutor,
  ): Promise<void> {
    let current: InboundMessage | undefined = initialMessage;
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
        await executor(current, handle.steerBuffer);
      } catch (err) {
        if (this.onError) {
          try {
            this.onError(err, current);
          } catch {
            // Never let error reporter break queue draining
          }
        } else {
          const msg = err instanceof Error ? err.message : String(err);
          console.error(`[BusyTurnDispatcher] Unhandled turn error on ${chatKey}: ${msg}`);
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
