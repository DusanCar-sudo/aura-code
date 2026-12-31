import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { TypingController, type TelegramChatAction } from '../src/tools/telegram-typing.js';

describe('TypingController', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('sends typing immediately on start and refreshes continuously until stopped', async () => {
    const calls: Array<{ chatId: string | number; action: TelegramChatAction }> = [];
    const ctrl = new TypingController(async (chatId, action) => {
      calls.push({ chatId, action });
    }, { refreshMs: 4_000 });

    const stop = ctrl.start(12345);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({ chatId: 12345, action: 'typing' });
    expect(ctrl.isActive(12345)).toBe(true);

    // 13 seconds of work -> initial + 4s + 8s + 12s = 4 pulses
    await vi.advanceTimersByTimeAsync(13_000);
    expect(calls).toHaveLength(4);

    await stop();
    expect(ctrl.isActive(12345)).toBe(false);

    // No further typing actions after stop
    await vi.advanceTimersByTimeAsync(20_000);
    expect(calls).toHaveLength(4);
  });

  it('ref-counts concurrent tasks in the same chat without prematurely stopping typing', async () => {
    const send = vi.fn().mockResolvedValue(true);
    const ctrl = new TypingController(send, { refreshMs: 4_000 });

    const stopA = ctrl.start('chat-1');
    const stopB = ctrl.start('chat-1');
    await vi.advanceTimersByTimeAsync(0);
    expect(ctrl.isActive('chat-1')).toBe(true);

    await stopA();
    // Task B is still active — typing must continue!
    expect(ctrl.isActive('chat-1')).toBe(true);
    const countAfterA = send.mock.calls.length;
    await vi.advanceTimersByTimeAsync(4_100);
    expect(send.mock.calls.length).toBeGreaterThan(countAfterA);

    // Calling stopA a second time is idempotent and must not decrement task B
    await stopA();
    expect(ctrl.isActive('chat-1')).toBe(true);

    await stopB();
    expect(ctrl.isActive('chat-1')).toBe(false);
    const finalCount = send.mock.calls.length;
    await vi.advanceTimersByTimeAsync(12_000);
    expect(send.mock.calls.length).toBe(finalCount);
  });

  it('pulses immediately after an intermediate message and resets the refresh interval', async () => {
    const send = vi.fn().mockResolvedValue(true);
    const ctrl = new TypingController(send, { refreshMs: 4_000 });

    const stop = ctrl.start(42);
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(1);

    // 3s in, bot sends an intermediate message (e.g. transcript echo) -> pulse()
    await vi.advanceTimersByTimeAsync(3_000);
    ctrl.pulse(42);
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(2);

    // 2s later (5s total, only 2s since pulse) — interval was reset, so no redundant tick yet
    await vi.advanceTimersByTimeAsync(2_000);
    expect(send).toHaveBeenCalledTimes(2);

    // 2.1s more (4.1s since pulse) -> refreshes on schedule
    await vi.advanceTimersByTimeAsync(2_100);
    expect(send).toHaveBeenCalledTimes(3);

    await stop();
  });

  it('pauses during manual approval wait and resumes immediately after', async () => {
    const send = vi.fn().mockResolvedValue(true);
    const ctrl = new TypingController(send, { refreshMs: 4_000 });

    const stop = ctrl.start(99);
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(1);

    const resume = ctrl.pause(99);
    expect(ctrl.isActive(99)).toBe(false);
    await vi.advanceTimersByTimeAsync(12_000);
    expect(send).toHaveBeenCalledTimes(1);

    resume();
    await vi.advanceTimersByTimeAsync(0);
    expect(ctrl.isActive(99)).toBe(true);
    expect(send).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(4_000);
    expect(send).toHaveBeenCalledTimes(3);

    await stop();
  });

  it('awaits an in-flight sendChatAction on stop (bounded) so no ghost typing lands after reply', async () => {
    let resolveInFlight!: () => void;
    const send = vi.fn().mockImplementation(
      () => new Promise<void>((resolve) => { resolveInFlight = resolve; }),
    );
    const ctrl = new TypingController(send, { refreshMs: 4_000, stopFlushMs: 300 });

    const stop = ctrl.start(7);
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(1);

    let stopResolved = false;
    const stopPromise = stop().then(() => { stopResolved = true; });

    // Still waiting for the in-flight sendChatAction (100ms < 300ms cap)
    await vi.advanceTimersByTimeAsync(100);
    expect(stopResolved).toBe(false);

    // Once the in-flight sendChatAction completes, stop resolves immediately
    resolveInFlight();
    await vi.advanceTimersByTimeAsync(0);
    await stopPromise;
    expect(stopResolved).toBe(true);
  });

  it('caps stop flush wait when sendChatAction hangs', async () => {
    const neverResolves = vi.fn().mockImplementation(() => new Promise<void>(() => {}));
    const ctrl = new TypingController(neverResolves, { refreshMs: 4_000, stopFlushMs: 250 });

    const stop = ctrl.start(8);
    await vi.advanceTimersByTimeAsync(0);

    let settled = false;
    const p = stop().then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(249);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(2);
    await p;
    expect(settled).toBe(true);
  });

  it('swallows network errors from sendChatAction without interrupting work', async () => {
    const send = vi.fn().mockRejectedValue(new Error('network blip'));
    const ctrl = new TypingController(send, { refreshMs: 4_000 });

    const stop = ctrl.start(100);
    await vi.advanceTimersByTimeAsync(8_100);
    expect(send).toHaveBeenCalledTimes(3);
    await expect(stop()).resolves.toBeUndefined();
  });

  it('supports alternative chat actions like record_voice and stopAll cleanup', async () => {
    const actions: TelegramChatAction[] = [];
    const ctrl = new TypingController(async (_id, action) => {
      actions.push(action);
    }, { refreshMs: 4_000 });

    ctrl.start(1, 'record_voice');
    ctrl.start(2, 'upload_photo');
    await vi.advanceTimersByTimeAsync(0);
    expect(actions).toEqual(['record_voice', 'upload_photo']);

    ctrl.stopAll();
    expect(ctrl.isActive(1)).toBe(false);
    expect(ctrl.isActive(2)).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(actions).toHaveLength(2);
  });
});
