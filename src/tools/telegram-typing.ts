/**
 * Continuous Telegram "typing…" indicator controller.
 *
 * Telegram displays a chat action (`typing`, `record_voice`, `upload_photo`, …)
 * for ~5 seconds and clears it immediately when the bot sends any message.
 * Long tasks (LLM thinking, multi-step shell/file/computer runs, transcription)
 * therefore need a periodic heartbeat every ~4 seconds, plus:
 *
 *   1. Ref-counting per chat: handlers run detached so two tasks can be active
 *      in the same chat; finishing one must not kill the other's indicator.
 *   2. Intermediate-message pulse: sending a voice transcript echo or a file
 *      mid-turn clears Telegram's typing bar, so `pulse()` immediately re-fires
 *      `sendChatAction` and resets the 4s timer.
 *   3. Pause/resume: while waiting on a human approval button tap, typing can
 *      pause and resume immediately once the user taps Approve/Deny.
 *   4. Race-free stop: `await stop()` clears the interval BEFORE the caller
 *      sends the final reply and waits (bounded) for any in-flight
 *      `sendChatAction` request to settle so a late typing packet can never
 *      arrive after `sendMessage` and leave a phantom indicator for 5 seconds.
 *
 * Kept outside telegram-bot.ts (which starts live polling at import time) so
 * it can be deterministically unit-tested with fake timers.
 */

export type TelegramChatAction =
  | 'typing'
  | 'upload_photo'
  | 'record_voice'
  | 'upload_document';

export type SendChatActionFn = (
  chatId: string | number,
  action: TelegramChatAction,
) => Promise<unknown>;

export interface TypingControllerOptions {
  /** How often to refresh the indicator (Telegram expires at 5s). Default 4000ms. */
  refreshMs?: number;
  /** Max time `await stop()` waits for an in-flight sendChatAction. Default 300ms. */
  stopFlushMs?: number;
}

interface ChatTypingState {
  chatId: string | number;
  activeCount: number;
  pausedCount: number;
  action: TelegramChatAction;
  epoch: number;
  timer: ReturnType<typeof setInterval> | null;
  inFlight: Promise<void> | null;
}

export class TypingController {
  private readonly states = new Map<string, ChatTypingState>();
  private readonly sendAction: SendChatActionFn;
  private readonly refreshMs: number;
  private readonly stopFlushMs: number;

  constructor(sendAction: SendChatActionFn, opts: TypingControllerOptions = {}) {
    this.sendAction = sendAction;
    this.refreshMs = opts.refreshMs ?? 4_000;
    this.stopFlushMs = opts.stopFlushMs ?? 300;
  }

  /**
   * Begin keeping `action` active for `chatId`.
   * Returns an idempotent async `stop()` function that MUST be awaited (or
   * called) right before sending the final reply to avoid post-reply phantom
   * typing.
   */
  start(
    chatId: string | number,
    action: TelegramChatAction = 'typing',
  ): () => Promise<void> {
    const key = String(chatId);
    let state = this.states.get(key);
    if (!state) {
      state = {
        chatId,
        activeCount: 0,
        pausedCount: 0,
        action,
        epoch: 0,
        timer: null,
        inFlight: null,
      };
      this.states.set(key, state);
    }

    const wasRunning = this.isRunning(state);
    state.activeCount++;
    state.action = action;

    if (!wasRunning && this.isRunning(state)) {
      this.beginLoop(state);
    } else if (this.isRunning(state)) {
      // A second task joined or switched the action — refresh immediately so
      // the user sees feedback right away.
      this.fire(state);
    }

    let stopped = false;
    return async () => {
      if (stopped) return;
      stopped = true;
      await this.release(key);
    };
  }

  /**
   * Re-trigger the indicator immediately and reset the refresh interval.
   * Call right after sending an intermediate message (e.g. transcript echo,
   * intermediate photo/document) while the task is still working.
   */
  pulse(chatId: string | number, action?: TelegramChatAction): void {
    const state = this.states.get(String(chatId));
    if (!state || !this.isRunning(state)) return;
    if (action) state.action = action;
    this.restartInterval(state);
    this.fire(state);
  }

  /**
   * Pause typing while waiting on user input (e.g. manual approval tap).
   * Returns an idempotent `resume()` callback.
   */
  pause(chatId: string | number): () => void {
    const key = String(chatId);
    const state = this.states.get(key);
    if (!state) return () => {};

    state.pausedCount++;
    if (!this.isRunning(state)) {
      this.clearTimer(state);
      state.epoch++;
    }

    let resumed = false;
    return () => {
      if (resumed) return;
      resumed = true;
      const cur = this.states.get(key);
      if (!cur) return;
      cur.pausedCount = Math.max(0, cur.pausedCount - 1);
      if (this.isRunning(cur) && !cur.timer) {
        this.beginLoop(cur);
      }
    };
  }

  /** Whether a chat currently has an active, unpaused typing indicator. */
  isActive(chatId: string | number): boolean {
    const state = this.states.get(String(chatId));
    return !!state && this.isRunning(state);
  }

  /** Tear down all timers (used on process shutdown). */
  stopAll(): void {
    for (const state of this.states.values()) {
      this.clearTimer(state);
      state.epoch++;
      state.activeCount = 0;
      state.pausedCount = 0;
    }
    this.states.clear();
  }

  private isRunning(state: ChatTypingState): boolean {
    return state.activeCount > 0 && state.pausedCount < state.activeCount;
  }

  private beginLoop(state: ChatTypingState): void {
    state.epoch++;
    this.fire(state);
    this.restartInterval(state);
  }

  private restartInterval(state: ChatTypingState): void {
    this.clearTimer(state);
    const epoch = state.epoch;
    state.timer = setInterval(() => {
      if (state.epoch !== epoch || !this.isRunning(state)) {
        this.clearTimer(state);
        return;
      }
      this.fire(state);
    }, this.refreshMs);
    if (typeof state.timer.unref === 'function') state.timer.unref();
  }

  private clearTimer(state: ChatTypingState): void {
    if (state.timer) {
      clearInterval(state.timer);
      state.timer = null;
    }
  }

  private fire(state: ChatTypingState): void {
    const epoch = state.epoch;
    const p: Promise<void> = Promise.resolve()
      .then(async () => {
        if (state.epoch !== epoch || !this.isRunning(state)) return;
        await this.sendAction(state.chatId, state.action);
      })
      .catch(() => {
        // Typing indicator is best-effort UX — network blips must never break work.
      })
      .finally(() => {
        if (state.inFlight === p) state.inFlight = null;
      });
    state.inFlight = p;
  }

  private async release(key: string): Promise<void> {
    const state = this.states.get(key);
    if (!state) return;

    state.activeCount = Math.max(0, state.activeCount - 1);
    if (this.isRunning(state)) return;

    this.clearTimer(state);
    state.epoch++;
    const inFlight = state.inFlight;

    if (state.activeCount === 0) {
      this.states.delete(key);
    }

    if (inFlight && this.stopFlushMs > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          inFlight,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, this.stopFlushMs);
            if (typeof timer.unref === 'function') timer.unref();
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
  }
}
