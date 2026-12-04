/**
 * Bottom-bar swarm info for the Aura TUI.
 *
 * The footer row (very bottom of the screen, below the input box) shows the
 * latest swarm: per-colour counts and every member's name in its status
 * colour — green running, red stopped, violet waiting, white done. It polls
 * the persisted swarm record every 2s (file read only, zero model calls) and
 * only repaints when the line changed, so chat input is never blocked or
 * redrawn over: the board lives in the scroll region, the input stays live.
 */
import { formatSwarmFooter } from '../agent/swarm-board.js';
import { setFooter } from './tui.js';

let timer: ReturnType<typeof setInterval> | null = null;
let lastText = '';

/** Refresh the bottom bar once, if the swarm line changed. */
export function refreshSwarmFooter(projectRoot: string): void {
  try {
    const text = formatSwarmFooter(projectRoot);
    if (!text || text === lastText) return;
    lastText = text;
    setFooter(` ${text}`);
  } catch { /* footer is best-effort */ }
}

/** Start polling the latest swarm record into the bottom bar. */
export function startSwarmFooter(projectRoot: string): void {
  if (timer) return;
  refreshSwarmFooter(projectRoot);
  timer = setInterval(() => refreshSwarmFooter(projectRoot), 2000);
  timer.unref?.();
}

export function stopSwarmFooter(): void {
  if (timer) clearInterval(timer);
  timer = null;
  lastText = '';
}
