import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  destroyTui, enterSwarmBoard, exitSwarmBoard, getSwarmBoardView, handleSwarmBoardKey,
  initTui, isSwarmBoardOpen, setCallbacks, startInput, stopInput,
} from '../../src/cli/tui.js';

function stripAnsi(s: string): string {
  return s.replace(/\x1b\][^\x07]*\x07/g, '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
}

const BOARD_LINES = [
  'Overview · 0 of 2 tasks done',
  '  runner working — Research things',
  'Roster · 2 members',
  '  🐝 runner — does: Research things',
  'Posts · 1 total',
  '  #1 coordinator go',
];

describe('swarm board mode (board keys, not chat keys)', () => {
  let chunks: string[] = [];
  let writeSpy: ReturnType<typeof vi.spyOn>;
  let submitted: string[] = [];

  beforeEach(() => {
    vi.useFakeTimers();
    chunks = [];
    submitted = [];
    Object.defineProperty(process.stdout, 'columns', { configurable: true, value: 100 });
    Object.defineProperty(process.stdout, 'rows', { configurable: true, value: 30 });
    writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => {
      chunks.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);
    initTui();
    startInput();
    setCallbacks({ onEnter: (line) => { submitted.push(line); } });
  });

  afterEach(() => {
    try { exitSwarmBoard(); stopInput(); destroyTui(); } catch { /* best effort */ }
    vi.clearAllTimers();
    vi.useRealTimers();
    writeSpy.mockRestore();
  });

  it('opens, draws the board above the chat box, and consumes tab/z/f/enter', () => {
    expect(enterSwarmBoard((view) => view.hidePosts ? BOARD_LINES.slice(0, 4) : BOARD_LINES)).toBe(true);
    expect(isSwarmBoardOpen()).toBe(true);
    expect(stripAnsi(chunks.join(''))).toContain('runner');

    process.stdin.emit('data', '\t');
    expect(getSwarmBoardView().pane).toBe('roster');
    process.stdin.emit('data', '\t');
    expect(getSwarmBoardView().pane).toBe('posts');
    process.stdin.emit('data', 'z');
    expect(getSwarmBoardView().zoom).toBe(true);
    process.stdin.emit('data', 'f');
    expect(getSwarmBoardView().follow).toBe(false);
    process.stdin.emit('data', '\r'); // enter = hide posts, NOT a chat submit
    expect(getSwarmBoardView().hidePosts).toBe(true);
    expect(submitted).toEqual([]);
  });

  it('letters typed while the board is open never reach the chat box', () => {
    enterSwarmBoard(() => BOARD_LINES);
    process.stdin.emit('data', 'hello');
    process.stdin.emit('data', '\r');
    expect(submitted).toEqual([]);

    process.stdin.emit('data', '\x1b'); // esc hands the keyboard back to chat
    vi.advanceTimersByTime(60); // lone ESC flushes after 50ms in rawHandler
    expect(isSwarmBoardOpen()).toBe(false);

    process.stdin.emit('data', 'hi');
    process.stdin.emit('data', '\r');
    expect(submitted).toEqual(['hi']);
  });

  it('j/k scroll the board and i also returns to chat', () => {
    const long = Array.from({ length: 30 }, (_, i) => `board line ${i}`);
    enterSwarmBoard(() => long);
    process.stdin.emit('data', 'j');
    expect(getSwarmBoardView().offset).toBe(1);
    process.stdin.emit('data', 'k');
    expect(getSwarmBoardView().offset).toBe(0);
    expect(handleSwarmBoardKey('\x03')).toBe(false); // Ctrl-C keeps global meaning
    process.stdin.emit('data', 'i');
    expect(isSwarmBoardOpen()).toBe(false);
  });

  it('follow mode redraws from the live source; follow off stops it', () => {
    let live = ['Overview · v1'];
    enterSwarmBoard(() => live);
    live = ['Overview · v2'];
    chunks = [];
    vi.advanceTimersByTime(1100);
    expect(stripAnsi(chunks.join(''))).toContain('v2');

    process.stdin.emit('data', 'f'); // follow off
    live = ['Overview · v3'];
    chunks = [];
    vi.advanceTimersByTime(2200);
    expect(stripAnsi(chunks.join(''))).not.toContain('v3');
  });
});
