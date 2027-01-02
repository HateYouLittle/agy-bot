export type DrainState = 'running' | 'draining' | 'stopped';

export interface GatewayDrainResult {
  drained: boolean;
  remaining: string[];
  durationMs: number;
}

export class DrainInProgressError extends Error {
  readonly state: DrainState;
  readonly label: string;

  constructor(state: DrainState, label: string) {
    super(`Gateway is ${state}; rejecting new work "${label}"`);
    this.name = 'DrainInProgressError';
    this.state = state;
    this.label = label;
  }
}

export class GatewayDrainer {
  private state: DrainState = 'running';
  private nextId = 1;
  private readonly active = new Map<number, string>();
  private readonly waiters = new Set<() => void>();

  isDraining(): boolean {
    return this.state === 'draining' || this.state === 'stopped';
  }

  getState(): DrainState {
    return this.state;
  }

  activeCount(): number {
    return this.active.size;
  }

  getActiveLabels(): string[] {
    return Array.from(this.active.values());
  }

  async track<T>(label: string, fn: () => Promise<T>): Promise<T> {
    if (this.state !== 'running') {
      throw new DrainInProgressError(this.state, label);
    }

    const id = this.nextId++;
    this.active.set(id, label);
    try {
      return await fn();
    } finally {
      this.active.delete(id);
      if (this.active.size === 0) {
        this.notifyWaiters();
      }
    }
  }

  async beginDrain(timeoutMs = 30_000): Promise<GatewayDrainResult> {
    const startedAt = Date.now();
    if (this.state === 'running') {
      this.state = 'draining';
    }

    if (this.active.size === 0) {
      return {
        drained: true,
        remaining: [],
        durationMs: Math.max(0, Date.now() - startedAt),
      };
    }

    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.waiters.delete(done);
        resolve();
      };

      const timer = setTimeout(done, Math.max(0, timeoutMs));
      timer.unref?.();
      this.waiters.add(done);

      if (this.active.size === 0 || this.state === 'stopped') {
        done();
      }
    });

    const remaining = this.getActiveLabels();
    return {
      drained: remaining.length === 0,
      remaining,
      durationMs: Math.max(0, Date.now() - startedAt),
    };
  }

  markStopped(): void {
    this.state = 'stopped';
    this.notifyWaiters();
  }

  private notifyWaiters(): void {
    for (const notify of Array.from(this.waiters)) {
      notify();
    }
  }
}
