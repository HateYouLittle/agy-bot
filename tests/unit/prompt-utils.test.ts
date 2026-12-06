import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import {
  formatPromptLabel,
  isUserCancelledError,
  type CancelReason,
  UserCancelledError,
  watchCancelKeys,
} from '../../src/cli/prompt-utils.js';

class MockTtyStdin extends EventEmitter {
  isTTY = true;
  isRaw = false;
  resumed = false;
  paused = false;

  setRawMode(mode: boolean): void {
    this.isRaw = mode;
  }

  resume(): void {
    this.resumed = true;
  }

  pause(): void {
    this.paused = true;
  }
}

describe('prompt-utils cancellation', () => {
  it('identifies UserCancelledError for SIGINT and ESC', () => {
    const sigintErr = new UserCancelledError('SIGINT');
    const escErr = new UserCancelledError('ESC');

    expect(isUserCancelledError(sigintErr)).toBe(true);
    expect(isUserCancelledError(escErr)).toBe(true);
    expect(sigintErr.reason).toBe('SIGINT');
    expect(escErr.reason).toBe('ESC');

    expect(isUserCancelledError({ name: 'UserCancelledError', reason: 'ESC' })).toBe(true);
    expect(isUserCancelledError(new Error('other'))).toBe(false);
    expect(isUserCancelledError(null)).toBe(false);
  });

  it('triggers SIGINT cancellation and cleans up listeners', () => {
    const stdin = new MockTtyStdin();
    const sigintTarget = new EventEmitter();
    const reasons: CancelReason[] = [];

    const stop = watchCancelKeys({
      stdin,
      sigintTarget,
      onCancel: (reason) => reasons.push(reason),
    });

    expect(stdin.isRaw).toBe(true);
    expect(stdin.resumed).toBe(true);
    expect(sigintTarget.listenerCount('SIGINT')).toBe(1);
    expect(stdin.listenerCount('data')).toBe(1);

    sigintTarget.emit('SIGINT');
    sigintTarget.emit('SIGINT');
    stop();

    expect(reasons).toEqual(['SIGINT']);
    expect(sigintTarget.listenerCount('SIGINT')).toBe(0);
    expect(stdin.listenerCount('data')).toBe(0);
    expect(stdin.isRaw).toBe(false);
    expect(stdin.paused).toBe(true);
  });

  it('triggers ESC on bare Esc key, Ctrl+C on \\u0003, and ignores arrow keys', () => {
    const stdin = new MockTtyStdin();
    const sigintTarget = new EventEmitter();
    const reasons: CancelReason[] = [];

    const stop = watchCancelKeys({
      stdin,
      sigintTarget,
      onCancel: (reason) => reasons.push(reason),
    });

    stdin.emit('data', Buffer.from('\u001b[A'));
    expect(reasons).toEqual([]);

    stdin.emit('data', Buffer.from('\u001b'));
    expect(reasons).toEqual(['ESC']);
    expect(stdin.listenerCount('data')).toBe(0);
    expect(sigintTarget.listenerCount('SIGINT')).toBe(0);
    stop();

    const stdin2 = new MockTtyStdin();
    const sigint2 = new EventEmitter();
    const reasons2: CancelReason[] = [];
    watchCancelKeys({
      stdin: stdin2,
      sigintTarget: sigint2,
      onCancel: (reason) => reasons2.push(reason),
    });
    stdin2.emit('data', Buffer.from('\u0003'));
    expect(reasons2).toEqual(['SIGINT']);
    expect(stdin2.isRaw).toBe(false);
  });

  it('formats prompt labels with optional defaults', () => {
    expect(formatPromptLabel('Bot ID')).toBe('Bot ID: ');
    expect(formatPromptLabel('编号', '1')).toBe('编号 [1]: ');
  });
});
