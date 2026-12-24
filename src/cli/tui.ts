/**
 * TUI v2 — Bottom-input layout: output scrolls at the top, input box
 * pinned at the bottom. Inspired by OpenCode and Hermes Agent.
 *
 * Layout (using DECSTBM scroll region to protect bottom rows):
 *  ┌─────────────────────────────────────────────┐
 *  │  [banner]                                     │  ← scroll region (top)
 *  │  [output scrollback — scrolls here]           │
 *  │  ────────────────────────────────────────    │
 *  │  │ user message                    6:42 PM   │
 *  │  │ ◆ thinking…                                │
 *  │  │ ✓ done                                     │
 *  ╞═════════════════════════════════════════════╡  ← scroll region boundary
 *  │  -- INSERT -- glm-5.2 · opencode-go           │  ← fixed bottom (outside scroll)
 *  │  ╭ ask aura ──────────────────────────────╮  │
 *  │  │ your input here█                        │  │
 *  │  ╰────────────────────────────────────────╯  │
 *  │  ◆ Context: ████░░░░ 40% · 2.1k/128k · $0.03 │
 *  └─────────────────────────────────────────────┘
 *
 * Key bindings:
 *  Ctrl+P  — Command palette
 *  Ctrl+L  — Session switcher
 *  Tab     — Agent switcher (build/plan)
 *  Esc     — Scroll mode (vim pager)
 *  Ctrl+C  — Abort task or exit
 */
import chalk from 'chalk';
import type { Display, DisplayOptions } from './display.js';
import {
  condenseThought,
  compactToolDetail,
  compactErrorSnippet,
  formatToolBatch,
  truncateSingleLine,
  type CompactToolEntry,
} from './activity.js';
import type { ExecutionPlan, PlanStep } from '../orchestration/types.js';
import { formatContextBar, formatContextDashboard } from './context-health.js';
import { gradient, gradientStopFor, TEXT, TEXT_DIM, BG_HEX, CHROME_DIM, RUBY_ACCENT, CHROME, ERR, OK, WARN } from './diamond.js';
import { onThemeChange } from './theme.js';
import { PALETTE_COMMANDS, buildHelpCommands, filterCommands, renderPalette, slashSuggestions, type PaletteCommand } from './command-palette.js';
import { renderMarkdown } from './markdown.js';
import { readClipboardSync, readClipboardMediaSync } from '../tools/clipboard.js';
import { tokenHex } from './diamond.js';
import { extractAllImagePastePaths, parseClipboardFileUris } from './image-utils.js';
import { basename } from 'path';

const ACCENT = CHROME;
const RUBY = RUBY_ACCENT;

// ── State ──────────────────────────────────────────────────────────────────

let inputBuffer = '';
let cursorPos = 0;

// ── Input-box history ───────────────────────────────────────────────────────
// Arrow-Up walks back through the last INPUT_HISTORY_MAX lines submitted from
// this box, the way a shell does; Arrow-Down walks forward again and, past the
// newest entry, puts back what the box held before browsing began. Arrow-Up
// never scrolls — the scrollback opens from Arrow-Down (when not browsing),
// the mouse wheel, PageUp or Esc.
const inputHistory: string[] = [];
const INPUT_HISTORY_MAX = 10;
/** Index into inputHistory of the line on show while browsing; null when not
 *  browsing. */
let historyIndex: number | null = null;
/** What the box held before browsing began — normally empty, which is what
 *  Arrow-Down past the newest entry puts back. */
let bufferBeforeRecall = '';

/** Any edit or submit after a recall ends browsing — the box content is then
 *  the user's own, not the recalled line. */
function endRecall(): void {
  historyIndex = null;
  bufferBeforeRecall = '';
}

/** Test hook: the history is module state and outlives destroyTui. */
export function clearInputHistory(): void {
  inputHistory.length = 0;
  endRecall();
}

function recordInputLine(line: string): void {
  const t = line.replace(/\n+$/, '').trim();
  if (!t) return;
  // A consecutive duplicate carries no information the last entry lacks.
  if (inputHistory[inputHistory.length - 1] === t) return;
  inputHistory.push(t);
  if (inputHistory.length > INPUT_HISTORY_MAX) inputHistory.shift();
}
let inputActive = false;
export { inputActive };
let stdinHandler: ((data: string) => void) | null = null;
let chatId = '';

// ── Agent mode (Tab switcher) ──────────────────────────────────────────────

export type AgentMode = 'build' | 'plan';
let agentMode: AgentMode = 'build';
let onModeChange: ((mode: AgentMode) => void) | null = null;
export function setAgentMode(mode: AgentMode): void { agentMode = mode; if (onModeChange) onModeChange(mode); }
export function getAgentMode(): AgentMode { return agentMode; }
export function setModeChangeHandler(fn: (mode: AgentMode) => void): void { onModeChange = fn; }

// ── Overlay state (command palette, etc.) ──────────────────────────────────

type OverlayType = 'none' | 'palette' | 'session' | 'help';
let overlay: OverlayType = 'none';
let overlayQuery = '';
let overlaySelected = 0;
let overlayDrawnRows = 0;

/** Aura project root for this TUI session and the dynamic help list built
 *  from it (built-ins + project items). Static PALETTE_COMMANDS until
 *  setProjectRoot/setHelpCommands runs — see command-palette.ts. */
let projectRoot = '';
let helpCommands: PaletteCommand[] = PALETTE_COMMANDS;

function openOverlay(type: OverlayType): void {
  overlay = type;
  overlayQuery = '';
  overlaySelected = 0;
  drawPromptBottom();
}

function closeOverlay(): void {
  overlay = 'none';
  overlayQuery = '';
  overlaySelected = 0;
  drawPromptBottom();
}

// ── Swarm board mode ───────────────────────────────────────────────────────
//
// The swarm board advertises `tab switch pane · enter hide message ·
// f follow · z zoom · esc back`, but a board printed into the scroll region
// can never receive keys — the chat box below owns every keystroke. So
// `/swarm board` opens this mode instead: while it is open, handleKey routes
// keys to the board FIRST and nothing reaches the chat input. Esc (or `i`)
// hands the keyboard back to chat; the board lives above the input box and
// the bottom swarm bar keeps updating underneath it.

export type SwarmBoardPane = 'overview' | 'roster' | 'posts';
export interface SwarmBoardView { pane: SwarmBoardPane; follow: boolean; zoom: boolean; hidePosts: boolean; offset: number }
export type SwarmBoardSource = (view: SwarmBoardView) => string[];

const SWARM_PANES: SwarmBoardPane[] = ['overview', 'roster', 'posts'];
let swarmSource: SwarmBoardSource | null = null;
let swarmView: SwarmBoardView = { pane: 'overview', follow: true, zoom: false, hidePosts: false, offset: 0 };
let swarmDrawnRows = 0;
let swarmTimer: ReturnType<typeof setInterval> | null = null;

export function isSwarmBoardOpen(): boolean { return swarmSource !== null; }
export function getSwarmBoardView(): SwarmBoardView { return { ...swarmView }; }

/** Open the interactive board. Returns false when the TUI input is not live
 *  (plain terminal), so callers can fall back to printing the board. */
export function enterSwarmBoard(source: SwarmBoardSource): boolean {
  if (!inputActive) return false;
  swarmSource = source;
  swarmView = { pane: 'overview', follow: true, zoom: false, hidePosts: false, offset: 0 };
  if (swarmTimer) clearInterval(swarmTimer);
  // Follow mode: re-read the (persisted, file-backed) board once a second.
  swarmTimer = setInterval(() => { if (swarmSource && swarmView.follow) drawSwarmBoard(); }, 1000);
  swarmTimer.unref?.();
  drawPromptBottom();
  return true;
}

export function exitSwarmBoard(): void {
  if (!swarmSource) return;
  swarmSource = null;
  if (swarmTimer) { clearInterval(swarmTimer); swarmTimer = null; }
  swarmDrawnRows = 0;
  redrawLiveView();
  drawPromptBottom();
}

function swarmPaneAnchor(lines: string[], pane: SwarmBoardPane): number {
  if (pane === 'overview') return 0;
  const needle = pane === 'roster' ? 'Roster ·' : 'Posts ·';
  const idx = lines.findIndex(l => l.replace(/\x1b\[[0-9;]*m/g, '').includes(needle));
  return idx >= 0 ? idx : 0;
}

function drawSwarmBoard(): void {
  if (!swarmSource || scrollMode || fullscreenPrompt) { swarmDrawnRows = 0; return; }
  const lines = swarmSource({ ...swarmView });
  const sr = screenRows();
  const room = Math.max(0, sr - FIXED_BOTTOM - visibleBannerRowCount(sr) - 1);
  const height = Math.max(0, swarmView.zoom ? room : Math.min(16, room));
  if (height <= 1) { swarmDrawnRows = 0; return; }
  const tabs = SWARM_PANES.map(p => p === swarmView.pane ? `[${p}]` : p).join(' · ');
  const header = TEXT_DIM(`🐝 swarm · ${tabs} · follow ${swarmView.follow ? 'on' : 'off'} · zoom ${swarmView.zoom ? 'on' : 'off'} — tab pane · enter ${swarmView.hidePosts ? 'show' : 'hide'} posts · f follow · z zoom · j/k scroll · esc chat`);
  const bodyRoom = height - 1;
  const maxOffset = Math.max(0, lines.length - bodyRoom);
  swarmView.offset = Math.max(0, Math.min(swarmView.offset, maxOffset));
  const visible = [header, ...lines.slice(swarmView.offset, swarmView.offset + bodyRoom)];
  if (swarmDrawnRows > visible.length) {
    swarmDrawnRows = 0;
    redrawLiveView();
  }
  const width = Math.max(20, cols() - LEAD - MARGIN);
  const top = sr - FIXED_BOTTOM - visible.length + 1;
  for (let i = 0; i < visible.length; i++) {
    rawWrite(`\x1b[${top + i};1H`);
    clearEol();
    rawWrite(' '.repeat(LEAD) + fitVisible(visible[i]!, width));
  }
  swarmDrawnRows = visible.length;
  moveCursorToOutputBase(sr);
}

/**
 * Board keys, consulted before chat input while the board is open.
 * Returns true when the key was consumed — consumed keys never reach the
 * chat box, which is the whole point of the mode. Ctrl-C is left alone so
 * it keeps its global stop/exit meaning.
 */
export function handleSwarmBoardKey(key: string): boolean {
  if (!swarmSource) return false;
  if (key === '\x03') return false;
  const lines = () => { try { return swarmSource!({ ...swarmView }); } catch { return []; } };
  switch (key) {
    case '\x1b': case 'i': exitSwarmBoard(); return true;
    case '\t': {
      const next = SWARM_PANES[(SWARM_PANES.indexOf(swarmView.pane) + 1) % SWARM_PANES.length]!;
      swarmView.pane = next;
      swarmView.offset = swarmPaneAnchor(lines(), next);
      break;
    }
    case '\r': case '\n': swarmView.hidePosts = !swarmView.hidePosts; break;
    case 'f': swarmView.follow = !swarmView.follow; break;
    case 'z': swarmView.zoom = !swarmView.zoom; break;
    case 'j': case '\x1b[B': swarmView.offset += 1; break;
    case 'k': case '\x1b[A': swarmView.offset = Math.max(0, swarmView.offset - 1); break;
    case '\x1b[6~': swarmView.offset += 8; break;
    case '\x1b[5~': swarmView.offset = Math.max(0, swarmView.offset - 8); break;
    default: return true; // every other key belongs to the board, not chat
  }
  drawSwarmBoard();
  return true;
}

// ── Slash menu: `/` at the start of the input lists the commands ──────────

const SLASH_MAX_ROWS = 8;
let slashSelected = 0;
let slashBufferSeen = '';
let slashDismissedFor: string | null = null;
let slashDrawnRows = 0;

function slashMatches(): PaletteCommand[] {
  if (overlay !== 'none' || scrollMode || fullscreenPrompt || pendingConfirm) return [];
  if (slashDismissedFor !== null && slashDismissedFor === inputBuffer) return [];
  return slashSuggestions(inputBuffer, helpCommands);
}

/** Paint the palette/help overlay just above the input block, reusing
 *  renderPalette; redrawLiveView() restores the rows it covered. */
function drawOverlay(): void {
  if (overlay !== 'palette' && overlay !== 'help') { overlayDrawnRows = 0; return; }
  const commands = filterCommands(overlayQuery, helpCommands);
  const sr = screenRows();
  const room = Math.max(0, sr - FIXED_BOTTOM - visibleBannerRowCount(sr) - 1);
  const maxVisible = Math.min(10, Math.max(0, room - 3));
  if (maxVisible <= 0) { overlayDrawnRows = 0; return; }
  const width = Math.max(20, cols() - LEAD - MARGIN);
  const lines = renderPalette(commands, overlayQuery, overlaySelected, maxVisible, width);
  if (overlayDrawnRows > lines.length) {
    overlayDrawnRows = 0;
    redrawLiveView();
    return;
  }
  const top = sr - FIXED_BOTTOM - lines.length + 1;
  for (let i = 0; i < lines.length; i++) {
    rawWrite(`\x1b[${top + i};1H`);
    clearEol();
    rawWrite(' '.repeat(LEAD) + fitVisible(lines[i]!, width));
  }
  overlayDrawnRows = lines.length;
  moveCursorToOutputBase(sr);
}

/** Paint the menu just above the input block; redrawLiveView() restores the rows it covered. */
function drawSlashMenu(): void {
  const matches = slashMatches();
  if (inputBuffer !== slashBufferSeen) { slashBufferSeen = inputBuffer; slashSelected = 0; }
  if (matches.length === 0) { slashDrawnRows = 0; return; }
  slashSelected = Math.max(0, Math.min(slashSelected, matches.length - 1));
  const sr = screenRows();
  const room = Math.max(0, sr - FIXED_BOTTOM - visibleBannerRowCount(sr) - 1);
  const n = Math.min(matches.length, SLASH_MAX_ROWS, room);
  if (n <= 0) { slashDrawnRows = 0; return; }
  const first = Math.max(0, Math.min(slashSelected - Math.floor(n / 2), matches.length - n));
  const width = Math.max(20, cols() - LEAD - MARGIN);
  const nameW = Math.min(18, Math.max(...matches.slice(first, first + n).map(c => c.id.length)) + 2);
  const top = sr - FIXED_BOTTOM - n + 1;
  for (let i = 0; i < n; i++) {
    const cmd = matches[first + i]!;
    const on = first + i === slashSelected;
    const name = cmd.id.padEnd(nameW);
    const line = on
      ? ACCENT.bold('❯ ' + name) + TEXT(cmd.description)
      : TEXT_DIM('  ' + name + cmd.description);
    rawWrite(`\x1b[${top + i};1H`);
    clearEol();
    rawWrite(' '.repeat(LEAD) + fitVisible(line, width));
  }
  slashDrawnRows = n;
  moveCursorToOutputBase(sr);
}

/** Enter runs the highlighted command; Tab drops it into the box so arguments can follow. */
function applySlashSelection(run: boolean): boolean {
  const cmd = slashMatches()[slashSelected];
  if (!cmd) return false;
  slashDrawnRows = 0;
  if (stageSkillSelection(cmd)) return true;
  if (run) {
    inputBuffer = ''; cursorPos = 0;
    redrawLiveView();
    if (onEnter) onEnter(cmd.id);
  } else {
    inputBuffer = cmd.id + ' '; cursorPos = inputBuffer.length;
    redrawLiveView();
  }
  return true;
}

function stageSkillSelection(cmd: PaletteCommand): boolean {
  if (cmd.skillPath) {
    inputBuffer = `Use the ${cmd.label} skill at ${JSON.stringify(cmd.skillPath)} for this task: `;
  } else if (cmd.id === '/skills' && helpCommands.some(command => command.skillPath)) {
    inputBuffer = '/skills ';
  } else {
    return false;
  }
  slashDismissedFor = null;
  cursorPos = inputBuffer.length;
  redrawLiveView();
  return true;
}

// ── Scroll mode ────────────────────────────────────────────────────────────

let themeListenerAttached = false;
let scrollMode = false;
let scrollOffset = 0;
/** Lines that arrived while the view was scrolled up; shown as a jump-to-latest hint. */
let unseenLines = 0;
/**
 * When scroll mode was last left. A free-spinning wheel or a trackpad with
 * inertia keeps emitting scroll detents for a moment after the hand has moved
 * back to the keyboard, and the wheel auto-enters scroll mode — so a user who
 * types `i`, types one letter, and gets a trailing detent is thrown straight
 * back into the pager. Within this grace window a stray wheel tick is ignored.
 */
let leftScrollAt = 0;
const SCROLL_REENTRY_GRACE_MS = 500;

/**
 * Mouse selection.
 *
 * Aura has to do this itself, and the reason is worth recording because it
 * looks like a terminal feature that ought to be free. Two things in this TUI
 * independently prevent the terminal's own drag-to-scroll selection: the
 * alternate screen buffer has no scrollback for a drag to scroll into, and the
 * DECSTBM scroll region that pins the bottom block stops VTE feeding scrolled
 * lines to scrollback at all. Both are load-bearing — the first keeps the
 * user's shell history intact, the second is what makes the prompt stay put —
 * so the selection has to come from the side that actually owns the
 * scrollback, which is Aura.
 *
 * Selection is by whole lines, not by character. A line here is a rendered
 * string with ANSI colour already baked in, so a column offset would have to
 * be mapped through those escape sequences on every redraw to highlight or
 * copy a partial line. Whole lines need none of that, and for the thing people
 * actually do with this — take an answer out of the terminal — a ragged
 * partial first line is a worse result anyway.
 */
let selecting = false;
/** Indices into liveScrollLines(); anchor is where the drag began. */
/** One end of a selection: which scrollback line, and which visible column of
 *  it (0-based, the character under the pointer). Selection is character-exact —
 *  copy hands over exactly the highlighted range, not the whole lines. */
interface SelCell { line: number; col: number }
let selAnchor: SelCell | null = null;
let selHead: SelCell | null = null;
/** Cleared on the next keypress, so the confirmation doesn't linger. */
let selToast: string | null = null;
let pendingG = false;
let scrollBuffer: string[] = [];
const MAX_SCROLLBACK = 5000;
let streamAccum = '';
let bannerLines: string[] = [];
/** How to rebuild the banner — kept so a theme switch can repaint it. */
let bannerBuilder: ((tier?: 'hero' | 'standard' | 'compact') => string[]) | null = null;
let lastPromptStartRow: number | null = null;
let lastPromptScreenRows: number | null = null;

// ── Live tool spinner ──────────────────────────────────────────────────────

interface ActiveTool {
  name: string;
  detail: string;
  stepCount: number;
  startTime: number;
  spinnerFrame: number;
  intervalHandle: ReturnType<typeof setInterval> | null;
}
let activeTool: ActiveTool | null = null;

function startToolSpinner(name: string, detail = '', stepCount = 0): void {
  stopToolSpinner();
  activeTool = { name, detail, stepCount, startTime: Date.now(), spinnerFrame: 0, intervalHandle: null };
  if (!scrollMode) {
    activeTool.intervalHandle = setInterval(() => {
      if (!activeTool || scrollMode) return;
      activeTool.spinnerFrame++;
      const spinners = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
      const s = spinners[activeTool.spinnerFrame % spinners.length];
      const elapsed = `${((Date.now() - activeTool.startTime) / 1000).toFixed(1)}s`;
      const stepPrefix = activeTool.stepCount > 1 ? `[${activeTool.stepCount}] ` : '';
      const head = `  ${s} ${stepPrefix}${activeTool.name}`;
      const maxDetail = Math.max(0, cols() - head.length - elapsed.length - 8);
      const tail = activeTool.detail && maxDetail >= 8
        ? ` · ${truncateSingleLine(activeTool.detail, maxDetail)}`
        : '';
      // Preserve the active output/input cursor while painting status text.
      saveCursor();
      cursorCol(1);
      clearEol();
      rawWrite(ACCENT(head) + TEXT_DIM(`${tail}  ${elapsed}`));
      restoreCursor();
    }, 100);
  }
}

function stopToolSpinner(): void {
  if (activeTool?.intervalHandle) {
    clearInterval(activeTool.intervalHandle);
    activeTool.intervalHandle = null;
  }
  if (activeTool && !scrollMode) {
    saveCursor();
    cursorCol(1);
    clearEol();
    restoreCursor();
  }
  activeTool = null;
}

// ── Footer ──────────────────────────────────────────────────────────────────

let footerActive = false;
let footerText = '';

export function setFooter(text: string): void {
  footerText = text;
  footerActive = true;
  if (inputActive) drawPromptBottom();
}

let panelSuggestions: string[] = [];

export function setPanelContent(opts: { suggestions?: string[] }): void {
  if (opts.suggestions) panelSuggestions = opts.suggestions;
  if (inputActive) drawPromptBottom();
}

let statusLineText = '';
export function setStatusLine(text: string): void {
  statusLineText = text;
  if (inputActive) drawPromptBottom();
}

export function createAbortController(): AbortController {
  currentAbort = new AbortController();
  return currentAbort;
}
export function clearAbortController(): void { currentAbort = null; }

// ── Session switcher callback ───────────────────────────────────────────────

let onSessionSwitch: (() => void) | null = null;
export function setSessionSwitchHandler(fn: () => void): void { onSessionSwitch = fn; }

// ── Low-level ──────────────────────────────────────────────────────────────

let realStdoutWrite: typeof process.stdout.write | null = null;

function rawWrite(s: string): void {
  (realStdoutWrite ?? process.stdout.write.bind(process.stdout))(s);
}

function clearEol(): void { rawWrite('\x1b[0K'); }
function cursorUp(n: number): void { if (n > 0) rawWrite(`\x1b[${n}A`); }
function cursorDown(n: number): void { if (n > 0) rawWrite(`\x1b[${n}B`); }
function cursorCol(n: number): void { rawWrite(`\x1b[${n}G`); }
function hideCursor(): void { rawWrite('\x1b[?25l'); }
function showCursor(): void { rawWrite('\x1b[?25h'); }
function saveCursor(): void { rawWrite('\x1b[s'); }
function restoreCursor(): void { rawWrite('\x1b[u'); }

let altScreenActive = false;
let resizeHandlerAttached = false;
/** A resize that arrived while an overlay held the screen, replayed on startInput(). */
let pendingResize = false;
/**
 * Mouse reporting, as its own pair so anything that takes stdin away from the
 * TUI can switch it off.
 *
 * 1000: basic click tracking. 1002: also report motion *while a button is
 * held* — not bare motion (1003), which would wake this process on every mouse
 * move across the window for nothing. Both are sent because some terminals and
 * multiplexers (tmux, older PuTTY) act on 1000 and ignore a lone 1002,
 * leaving the mouse dead. 1006: SGR coordinates, so columns past 223 survive
 * and the parser has one format to read; the legacy encoding silently corrupts
 * wide terminals.
 *
 * Holding Shift makes the terminal keep the events for its own selection
 * instead of forwarding them, which is the standard escape hatch and is
 * advertised in the scroll indicator.
 */
function enableMouse(): void { rawWrite('\x1b[?1000h\x1b[?1002h\x1b[?1006h'); }
function disableMouse(): void { rawWrite('\x1b[?1006l\x1b[?1002l\x1b[?1000l'); }

export function enterAltScreen(): void {
  altScreenActive = true;
  rawWrite('\x1b[?1049h');
  enableMouse();
  applyTerminalTheme();
}

/**
 * OSC 11: paint the terminal's own default background with the active
 * theme's `bg`. Restored via OSC 111 on leave, so no line is ever
 * background-painted. Re-applied on a theme switch: a light theme on the
 * previous dark background is unreadable.
 */
export function applyTerminalTheme(): void {
  if (!altScreenActive) return;
  rawWrite(`\x1b]11;${BG_HEX}\x07`);
}

/**
 * A theme switch: re-set the terminal background, rebuild the banner (its
 * rows are pre-painted strings, so a stored copy keeps the old palette) and
 * repaint the frame.
 */
function handleThemeChange(): void {
  applyTerminalTheme();
  if (bannerBuilder) bannerLines = bannerBuilder();
  repaintScreen();
}
export function leaveAltScreen(): void {
  if (!altScreenActive) return;
  altScreenActive = false;
  disableMouse();
  rawWrite('\x1b]111\x07'); // OSC 111: reset background to terminal default
  rawWrite('\x1b[?1049l');
}

const cols = () => process.stdout.columns ?? 80;
const screenRows = () => process.stdout.rows ?? 24;

function handleExternalWrite(chunk: string): void {
  if (!inputActive) { rawWrite(chunk); return; }
  if (chunk.endsWith('\n')) {
    writeOutput(chunk.slice(0, -1));
  } else if (scrollMode) {
    streamAccum += chunk;
  } else {
    rawWrite(chunk);
  }
}

function patchStdout(): void {
  if (realStdoutWrite) return;
  realStdoutWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: unknown) => {
    handleExternalWrite(typeof chunk === 'string' ? chunk : String(chunk));
    return true;
  }) as typeof process.stdout.write;
}

function unpatchStdout(): void {
  if (realStdoutWrite) {
    process.stdout.write = realStdoutWrite;
    realStdoutWrite = null;
  }
}

process.on('exit', () => {
  try {
    rawWrite('\x1b[r');        // reset scroll region
    rawWrite('\x1b[?2004l');   // disable bracketed paste
    leaveAltScreen();
    unpatchStdout();
  } catch { /* best effort */ }
});

// ── Bottom-input layout via DECSTBM ─────────────────────────────────────────
//
// The screen is split into three regions using DECSTBM (scroll region):
//   Rows 1..bannerRows                       — fixed top banner
//   Rows (bannerRows+1)..(sr-FIXED_BOTTOM)  — scrollable output region
//   Rows (sr-FIXED_BOTTOM+1)..sr            — fixed bottom block (input box etc.)
//
// DECSTBM sets the region inside which scrolling/line-feed happens.
// The cursor jumps to the region's home when set — we account for that.
// The bottom block is redrawn in place whenever the input changes, by
// positioning the cursor to the bottom rows directly.

const BOX_CONTENT_ROWS = 3;
const HEADER_ROWS = 5; // top border + content + bottom border
const STATUS_ROW = 1;
const FOOTER_ROW = 1;
const FIXED_BOTTOM = HEADER_ROWS + STATUS_ROW + FOOTER_ROW; // 7

const LEAD = 2;
const MARGIN = 1;

function computeLayout(): { boxWidth: number } {
  const total = cols();
  return { boxWidth: Math.max(12, total - LEAD - MARGIN) };
}

function wrapInput(innerWidth: number): { rows: string[]; cursorRow: number; cursorCol: number } {
  const w = Math.max(4, innerWidth);
  const chunks: string[] = [];
  for (let i = 0; i < inputBuffer.length || i === 0; i += w) {
    chunks.push(inputBuffer.slice(i, i + w));
    if (inputBuffer.length === 0) break;
  }
  let cursorChunk = Math.floor(cursorPos / w);
  let cursorColIdx = cursorPos % w;
  let visible = chunks;
  if (chunks.length > BOX_CONTENT_ROWS) {
    const hidden = chunks.length - BOX_CONTENT_ROWS;
    visible = chunks.slice(hidden);
    cursorChunk -= hidden;
  }
  if (cursorChunk < 0) { cursorChunk = 0; cursorColIdx = 0; }
  while (visible.length < BOX_CONTENT_ROWS) visible.push('');
  return { rows: visible, cursorRow: cursorChunk, cursorCol: cursorColIdx };
}

function padVisible(s: string, width: number): string {
  const visibleLen = s.replace(/\x1b\[[0-9;]*m/g, '').length;
  return s + ' '.repeat(Math.max(0, width - visibleLen));
}

function fitVisible(s: string, width: number): string {
  return padVisible(truncVisible(s, width), width);
}

function isPrintableText(ch: string): boolean {
  return ch.length > 0 && !/[\p{C}]/u.test(ch);
}

function truncVisible(s: string, width: number): string {
  const visibleLen = s.replace(/\x1b\[[0-9;]*m/g, '').length;
  if (visibleLen <= width) return s;
  let i = 0, visCount = 0, out = '';
  while (i < s.length && visCount < Math.max(0, width - 1)) {
    const m = s.slice(i).match(/^\x1b\[[0-9;]*m/);
    if (m) { out += m[0]; i += m[0].length; continue; }
    out += s[i]; visCount++; i++;
  }
  return out + '\x1b[0m…';
}

/**
 * Build the bottom block lines: status line, input box, footer.
 * Returns lines in top-to-bottom order.
 */
function buildBottomRows(): string[] {
  const { boxWidth } = computeLayout();
  const idTag = chatId ? ` ${chatId}` : '';
  const label = ` ask aura${idTag} `;
  const innerWidth = boxWidth - 4;
  const wrapped = wrapInput(innerWidth);
  const focused = !scrollMode;
  const modeTag = focused ? ACCENT.bold('-- INSERT --') : ACCENT.bold('-- SCROLL --');
  const agentTag = agentMode === 'plan' ? ACCENT(' [plan]') : '';
  const cursorChar = focused ? ACCENT('█') : '';
  const rows: string[] = [];

  // Status line
  rows.push(' '.repeat(LEAD) + fitVisible(modeTag + agentTag + TEXT_DIM(` ${statusLineText}`), boxWidth));

  // Input box
  for (let row = 0; row < HEADER_ROWS; row++) {
    let boxPart: string;
    if (row === 0) {
      const dashes = Math.max(0, boxWidth - label.length - 2);
      boxPart = focused
        ? gradient('╭') + TEXT_DIM(label) + gradient('─'.repeat(dashes)) + gradient('╮')
        : CHROME_DIM('╭' + label + '─'.repeat(dashes) + '╮');
    } else if (row === HEADER_ROWS - 1) {
      boxPart = focused
        ? gradient('╰' + '─'.repeat(boxWidth - 2) + '╯')
        : CHROME_DIM('╰' + '─'.repeat(boxWidth - 2) + '╯');
    } else {
      const contentRow = row - 1;
      const text = wrapped.rows[contentRow] ?? '';
      const isCursorRow = contentRow === wrapped.cursorRow;
      const showPlaceholder = inputBuffer.length === 0 && contentRow === 0;
      let inner: string;
      if (showPlaceholder) {
        inner = fitVisible(TEXT_DIM('type a task, or / for commands') + cursorChar, innerWidth);
      } else if (isCursorRow && focused) {
        const before = TEXT(text.slice(0, wrapped.cursorCol));
        const after = TEXT(text.slice(wrapped.cursorCol));
        inner = fitVisible(before + cursorChar + after, innerWidth);
      } else {
        inner = fitVisible((focused ? TEXT : TEXT_DIM)(text), innerWidth);
      }
      const border = focused ? gradientStopFor(row, HEADER_ROWS)('│') : CHROME_DIM('│');
      boxPart = border + ' ' + inner + ' ' + border;
    }
    rows.push(' '.repeat(LEAD) + boxPart);
  }

  return rows;
}

function visibleBannerRowCount(sr = screenRows()): number {
  return bannerLines.length > 0 && sr - bannerLines.length - FIXED_BOTTOM - 1 >= 3
    ? bannerLines.length
    : 0;
}

function scrollRegionTopRow(sr = screenRows()): number {
  return visibleBannerRowCount(sr) + 1;
}

function scrollRegionBottomRow(sr = screenRows()): number {
  return sr - FIXED_BOTTOM;
}

function moveCursorToOutputBase(sr = screenRows()): void {
  rawWrite(`\x1b[${scrollRegionBottomRow(sr)};1H`);
}

function liveScrollLines(): string[] {
  if (!streamAccum) return scrollBuffer;
  return scrollBuffer.concat(wrapForTerminal(streamAccum).output.split('\n'));
}

/**
 * Set the terminal scroll region to exclude the bottom FIXED_BOTTOM rows.
 * After DECSTBM, the cursor moves to the home position of the region.
 */
function setScrollRegion(): void {
  const sr = screenRows();
  const scrollTop = scrollRegionTopRow(sr);
  const scrollEnd = scrollRegionBottomRow(sr);
  if (scrollEnd < scrollTop) return;
  // DECSTBM: \x1b[top;bottom;r — set scroll region from row `top` to `bottom`
  rawWrite(`\x1b[${scrollTop};${scrollEnd}r`);
  // Move cursor to top of scroll region (DECSTBM homes cursor there)
  rawWrite(`\x1b[${scrollTop};1H`);
}

/**
 * Reset scroll region to full screen.
 */
function resetScrollRegion(): void {
  rawWrite('\x1b[r');
}

/**
 * Draw the bottom block (status + input box + footer) at the bottom of the screen.
 * Uses absolute row positioning to the fixed bottom rows — these are OUTSIDE
 * the scroll region, so they're never scrolled away.
 */
function drawPromptBottom(): void {
  if (scrollMode || fullscreenPrompt) return;
  const rows = buildBottomRows();
  const sr = screenRows();
  // The bottom block starts at row (sr - FIXED_BOTTOM + 1)
  const startRow = sr - FIXED_BOTTOM + 1;
  const clearFrom = Math.max(1, Math.min(lastPromptStartRow ?? startRow, startRow));
  const clearTo = Math.max(lastPromptScreenRows ?? sr, sr);

  for (let row = clearFrom; row <= clearTo; row++) {
    rawWrite(`\x1b[${row};1H`);
    clearEol();
  }

  for (let i = 0; i < rows.length; i++) {
    const row = startRow + i;
    rawWrite(`\x1b[${row};1H`);
    rawWrite(rows[i]);
  }

  // Footer on the very last row
  if (footerActive) {
    rawWrite(`\x1b[${sr};1H`);
    rawWrite(truncVisible(footerText, Math.max(10, cols() - MARGIN)));
  }
  lastPromptStartRow = startRow;
  lastPromptScreenRows = sr;
  moveCursorToOutputBase(sr);
  if (slashDrawnRows > 0 && slashMatches().length < slashDrawnRows) {
    // The menu shrank or closed: repaint the output rows it was covering.
    slashDrawnRows = 0;
    redrawLiveView();
  }
  if (overlay === 'none' && overlayDrawnRows > 0 && !isSwarmBoardOpen()) {
    overlayDrawnRows = 0;
    redrawLiveView();
    return;
  }
  drawOverlay();
  if (isSwarmBoardOpen()) drawSwarmBoard();
  else drawSlashMenu();
}

// ── Fullscreen mode for interactive prompts (wizard etc.) ──────────────────
//
// When an interactive prompt like the provider wizard needs many rows,
// collapse the bottom block and expand the scroll region to the full screen.
// The wizard's own readline handles input; the TUI's input box is hidden.
let fullscreenPrompt = false;

/** Whether the TUI is drawing on the terminal's alternate screen. */
export function isAltScreen(): boolean { return altScreenActive; }

/**
 * Repaint everything after a full-screen view (the journey) drew over the
 * whole terminal: restore the scroll region and redraw banner, output tail,
 * input box and footer from the TUI's own buffers.
 */
export function repaintScreen(): void {
  setScrollRegion();
  redrawLiveView();
}

export function enterFullscreenPrompt(): void {
  fullscreenPrompt = true;
  resetScrollRegion();
  // Clear the bottom block area
  const sr = screenRows();
  for (let r = sr - FIXED_BOTTOM + 1; r <= sr; r++) {
    rawWrite(`\x1b[${r};1H`);
    clearEol();
  }
  // Move cursor to where output was
  rawWrite(`\x1b[${scrollRegionBottomRow(sr)};1H`);
}

export function exitFullscreenPrompt(): void {
  fullscreenPrompt = false;
  setScrollRegion();
  drawPromptBottom();
}

// ── Output ─────────────────────────────────────────────────────────────────

function wrapForTerminal(text: string): { output: string; lineCount: number } {
  const maxWidth = Math.max(10, cols() - MARGIN);
  const physicalLines: string[] = [];
  for (const line of text.split('\n')) {
    const visible = line.replace(/\x1b\[[0-9;]*m/g, '');
    if (visible.length <= maxWidth) { physicalLines.push(line); continue; }
    let i = 0, visCount = 0, chunk = '';
    while (i < line.length) {
      const m = line.slice(i).match(/^\x1b\[[0-9;]*m/);
      if (m) { chunk += m[0]; i += m[0].length; continue; }
      if (visCount >= maxWidth) { physicalLines.push(chunk); chunk = ''; visCount = 0; continue; }
      chunk += line[i]; visCount++; i++;
    }
    physicalLines.push(chunk);
  }
  return { output: physicalLines.join('\n'), lineCount: physicalLines.length };
}

export function writeOutput(text: string): void {
  if (streamAccum) {
    pushScrollback(wrapForTerminal(streamAccum).output.split('\n'));
    streamAccum = '';
  }
  const { output, lineCount } = wrapForTerminal(text);
  pushScrollback(output.split('\n'));
  if (scrollMode) {
    if (scrollOffset > 0) unseenLines += lineCount;
    scrollOffset = Math.min(scrollOffset + lineCount, maxScrollOffset());
    renderScrollView();
    return;
  }
  if (fullscreenPrompt) {
    // Fullscreen mode: just write naturally, no scroll region, no bottom block
    rawWrite(output + '\n');
    return;
  }
  // Write inside the scroll region — output scrolls naturally above the bottom block
  cursorCol(1);
  clearEol();
  rawWrite(output);
  rawWrite('\n');
}

export function writeStream(text: string): void {
  streamAccum += text;
  if (scrollMode) return;
  rawWrite(text);
}

function echoUserLine(line: string): void {
  const bar = RUBY('│ ');
  writeOutput(bar + TEXT(line));
  writeOutput(bar + TEXT_DIM(formatTime(new Date())));
}

function formatTime(d: Date): string {
  let h = d.getHours();
  const m = d.getMinutes().toString().padStart(2, '0');
  const ampm = h >= 12 ? 'PM' : 'AM';
  h = h % 12 || 12;
  return `${h}:${m} ${ampm}`;
}

function pushScrollback(lines: string[]): void {
  for (const line of lines) scrollBuffer.push(line);
  if (scrollBuffer.length > MAX_SCROLLBACK) {
    scrollBuffer.splice(0, scrollBuffer.length - MAX_SCROLLBACK);
  }
}

export function setBannerLines(lines: string[]): void {
  bannerLines = lines;
}

/**
 * Register how the banner is built, and paint it once. The TUI keeps the
 * builder rather than only the rows so `:theme` can re-render the lockup in
 * the new palette without index.ts having to listen for theme changes.
 */
export function setBannerBuilder(build: (tier?: 'hero' | 'standard' | 'compact') => string[]): void {
  bannerBuilder = build;
  bannerLines = build();
}

let bannerDemoted = false;
/**
 * Collapse the pinned lockup (hero/standard) to the one-line ribbon: work has
 * started and the big mark must make room for output. The registered builder
 * is re-run with the compact tier; a compact banner is left alone.
 */
export function demoteBanner(): void {
  if (bannerDemoted || !bannerBuilder || bannerLines.length <= 1) return;
  bannerDemoted = true;
  bannerLines = bannerBuilder('compact');
  repaintScreen();
}

// ── Scroll-mode rendering ──────────────────────────────────────────────────

function viewHeight(): number {
  return Math.max(3, screenRows() - FIXED_BOTTOM - visibleBannerRowCount() - 1);
}

function maxScrollOffset(): number {
  return Math.max(0, liveScrollLines().length - viewHeight());
}

function renderScrollView(): void {
  const bottomRows = buildBottomRows();
  const vh = viewHeight();
  const liveLines = liveScrollLines();
  scrollOffset = Math.max(0, Math.min(scrollOffset, maxScrollOffset()));
  const start = Math.max(0, liveLines.length - vh - scrollOffset);
  const visible = liveLines.slice(start, start + vh);
  const width = Math.max(10, cols() - MARGIN);
  const sr = screenRows();
  const bannerRowCount = visibleBannerRowCount(sr);

  rawWrite('\x1b[2J\x1b[H');
  // Banner
  if (bannerRowCount > 0) {
    bannerLines.forEach(line => { rawWrite(truncVisible(line, width)); rawWrite('\n'); });
  }
  const span = selectionSpan();
  visible.forEach((line, i) => {
    const idx = start + i;
    rawWrite(paintLine(line, idx, span, width));
    rawWrite('\n');
  });
  for (let i = visible.length; i < vh; i++) rawWrite('\n');

  // Bottom block
  const startRow = sr - FIXED_BOTTOM + 1;
  for (let i = 0; i < bottomRows.length; i++) {
    rawWrite(`\x1b[${startRow + i};1H`);
    rawWrite(bottomRows[i]);
  }

  const bottom = start + visible.length;
  if (scrollOffset === 0) unseenLines = 0;
  const pos = scrollOffset === 0 ? 'BOT' : start === 0 ? 'TOP' : `${Math.round((bottom / Math.max(1, liveLines.length)) * 100)}%`;
  const hasSelection = selectionSpan() !== null;
  const indicator = selToast
    ? ACCENT.bold(' -- COPIED -- ') + TEXT_DIM(selToast + ' · drag to select again · Esc insert')
    : hasSelection
      ? ACCENT.bold(' -- SELECT -- ')
        + TEXT_DIM('release to copy · drag past the edge to scroll')
      : ACCENT.bold(' -- SCROLL -- ')
        + (unseenLines > 0 ? ACCENT.bold(`↓ ${unseenLines} new · G `) : '')
        + TEXT_DIM(`${start + 1}-${bottom}/${liveLines.length} ${pos} · drag to select · wheel · j/k · gg/G · Shift+drag = terminal select`);
  rawWrite(`\x1b[${sr};1H`);
  rawWrite(truncVisible(indicator, width));
}

/**
 * Paint one scrollback line, highlighting exactly the selected columns.
 *
 * Interior lines of a selection reverse the whole row — padding to the view
 * width is what makes a multi-line selection read as one block. The two
 * boundary lines reverse only the columns actually under the selection, so
 * what looks highlighted is what copy will hand over — no more whole-line
 * grabs when a few words were what was wanted. Boundary lines are painted
 * from their plain text (colour stripped) because reverse-video segments
 * cannot be cut into an arbitrary escape sequence without corrupting it.
 */
function paintLine(line: string, idx: number, span: { lo: SelCell; hi: SelCell } | null, width: number): string {
  if (!span || idx < span.lo.line || idx > span.hi.line) {
    return truncVisible(line, width);
  }
  const plain = plainLine(line);
  const padded = plain.padEnd(width).slice(0, Math.max(width, plain.length));
  let from: number;
  let to: number;   // inclusive
  if (span.lo.line === span.hi.line) {
    from = Math.min(span.lo.col, span.hi.col);
    to = Math.max(span.lo.col, span.hi.col);
  } else if (idx === span.lo.line) {
    from = span.lo.col;
    to = plain.length;
  } else if (idx === span.hi.line) {
    from = 0;
    to = span.hi.col;
  } else {
    from = 0;
    to = Math.max(0, width - 1);
  }
  from = Math.max(0, Math.min(from, padded.length));
  to = Math.max(from - 1, Math.min(to, padded.length - 1));
  return padded.slice(0, from)
    + '\x1b[7m' + padded.slice(from, to + 1) + '\x1b[27m'
    + padded.slice(to + 1);
}

/** Screen row (1-based) of the first content line, below the banner. */
function contentTopRow(sr = screenRows()): number {
  return visibleBannerRowCount(sr) + 1;
}

/** Convert a 1-based screen row to an index into liveScrollLines(), or null
 *  when the row is banner, bottom block, or past the end of the content. */
function rowToLineIndex(row: number): number | null {
  const sr = screenRows();
  const top = contentTopRow(sr);
  const vh = viewHeight();
  if (row < top || row >= top + vh) return null;
  const lines = liveScrollLines();
  const start = Math.max(0, lines.length - vh - scrollOffset);
  const idx = start + (row - top);
  return idx < lines.length ? idx : null;
}

/** The two ends ordered first-to-last in reading order. */
function selectionSpan(): { lo: SelCell; hi: SelCell } | null {
  if (selAnchor === null || selHead === null) return null;
  const fwd = selAnchor.line < selHead.line
    || (selAnchor.line === selHead.line && selAnchor.col <= selHead.col);
  return fwd ? { lo: selAnchor, hi: selHead } : { lo: selHead, hi: selAnchor };
}

/** The selected lines as [lo, hi] inclusive, or null when nothing is selected. */
export function selectionRange(): [number, number] | null {
  const span = selectionSpan();
  return span ? [span.lo.line, span.hi.line] : null;
}

/** The visible text of a scrollback line — escape codes stripped, trailing
 *  whitespace trimmed. This is what selection addresses by column. */
function plainLine(line: string): string {
  return line.replace(/\x1b\[[0-9;]*m/g, '').replace(/\s+$/, '');
}

/**
 * The exact text a selection stands for: the range runs from the character
 * under the anchor to the character under the head, so the boundary lines
 * contribute partial text and the lines between contribute themselves whole.
 */
function selectionText(): string | null {
  const span = selectionSpan();
  if (!span) return null;
  const lines = liveScrollLines();
  const { lo, hi } = span;
  if (hi.line >= lines.length || lo.line < 0) return null;
  let text: string;
  if (lo.line === hi.line) {
    const a = Math.min(lo.col, hi.col);
    const b = Math.max(lo.col, hi.col);
    text = plainLine(lines[lo.line]).slice(a, b + 1);
  } else {
    const parts: string[] = [
      plainLine(lines[lo.line]).slice(lo.col),
      ...lines.slice(lo.line + 1, hi.line).map(plainLine),
      plainLine(lines[hi.line]).slice(0, hi.col + 1),
    ];
    text = parts.join('\n');
  }
  return text.trim() ? text : null;
}

// ── Drag-selection edge auto-scroll ─────────────────────────────────────────
let selDragRow = 0;
let selDragCol = 0;
let selAutoTimer: ReturnType<typeof setInterval> | null = null;
const SEL_AUTOSCROLL_MS = 45;

function stopSelAutoScroll(): void {
  if (selAutoTimer) { clearInterval(selAutoTimer); selAutoTimer = null; }
}

function startSelAutoScroll(): void {
  if (selAutoTimer) return;
  selAutoTimer = setInterval(() => {
    if (!selecting || !scrollMode) { stopSelAutoScroll(); return; }
    selAutoScrollStep();
  }, SEL_AUTOSCROLL_MS);
  selAutoTimer.unref?.();
}

/** One scroll tick toward the edge the pointer is past, then re-aim the head. */
function selAutoScrollStep(): void {
  const sr = screenRows();
  const top = contentTopRow(sr);
  const vh = viewHeight();
  if (selDragRow <= top && scrollOffset < maxScrollOffset()) {
    scrollOffset += 1;
  } else if (selDragRow >= top + vh - 1 && scrollOffset > 0) {
    scrollOffset -= 1;
  }
  const idx = rowToLineIndex(Math.min(Math.max(selDragRow, top), top + vh - 1));
  if (idx !== null) selHead = { line: idx, col: selDragCol };
  renderScrollView();
}

function clearSelection(): void {
  stopSelAutoScroll();
  selecting = false;
  selAnchor = null;
  selHead = null;
}

/**
 * Copy the selected lines, with colour stripped.
 *
 * Stripping is not optional: the escape sequences are invisible in the
 * terminal but land as literal bytes in whatever the text is pasted into.
 */
function copySelection(): void {
  const text = selectionText();
  if (!text) { clearSelection(); return; }

  void import('../tools/clipboard.js')
    .then(m => m.clipboardTool({ action: 'copy', text }))
    .then(res => {
      selToast = res.startsWith('Error')
        ? res
        : `copied ${text.length} char${text.length === 1 ? '' : 's'}`;
      if (scrollMode) renderScrollView();
    })
    .catch(() => { /* a failed copy must not take the TUI down */ });
}

/**
 * Right-click paste: drop the system clipboard into the input line at the
 * cursor. Routed through commitPaste so it gets the same treatment as a
 * bracketed paste — overlay-aware, and long/multi-line text collapsed to a
 * placeholder that expands on submit.
 */
function pasteFromClipboard(): void {
  const raw = readClipboardSync();
  const text = raw != null ? raw.replace(/\r\n?/g, '\n').replace(/\n$/, '') : '';
  if (text) {
    if (scrollMode) exitScrollMode();   // the paste belongs in the input, not the pager
    commitPaste(text);
    return;
  }
  const media = typeof readClipboardMediaSync === 'function' ? readClipboardMediaSync() : null;
  if (media) {
    if (scrollMode) exitScrollMode();
    if (media.kind === 'image') {
      commitImageAttachment([media.path]);
    } else {
      commitPaste(media.paths.join('\n'));
    }
    return;
  }
  if (raw == null) {
    selToast = process.platform === 'win32'
      ? 'clipboard read failed (PowerShell Get-Clipboard)'
      : 'no clipboard utility (install xclip, xsel, or wl-clipboard)';
    if (scrollMode) renderScrollView(); else drawPromptBottom();
    return;
  }
}

/**
 * SGR mouse report: ESC [ < b ; x ; y (M=press/drag, m=release).
 * Returns true when the sequence was consumed.
 */
function handleMouse(button: number, col: number, row: number, pressed: boolean): void {
  const wheel = button & 64;
  const motion = button & 32;
  const btn = button & 3;

  // Wheel scrolls the view whether or not scroll mode was entered explicitly —
  // reaching for the wheel *is* the request to scroll.
  if (wheel) {
    if (!scrollMode) {
      // A detent that lands right after the user left scroll mode to type is
      // almost always wheel/trackpad slack, not a request to scroll again.
      if (Date.now() - leftScrollAt < SCROLL_REENTRY_GRACE_MS) return;
      if (scrollBuffer.length === 0) return;
      enterScrollMode(0);
    }
    scrollOffset = btn === 0
      ? Math.min(scrollOffset + 3, maxScrollOffset())   // wheel up = back in time
      : Math.max(0, scrollOffset - 3);
    renderScrollView();
    return;
  }

  // Right button — the classic terminal right-click, restored. Aura runs on
  // the alternate screen and does its own line selection (see the note on
  // `selecting`), so the terminal's own right-click menu operates on an empty
  // native selection and is useless here. Context-aware: an untouched
  // scroll-mode selection copies (drag then right-click = copy); a selection
  // that was already copied, or no selection at all, pastes into the input.
  if (btn === 2) {
    if (!pressed || motion) return;   // act on the press, ignore drag/release
    if (scrollMode && selectionRange() !== null && !selToast) {
      copySelection();
    } else {
      pasteFromClipboard();
    }
    return;
  }

  if (btn !== 0) return;   // left button only

  if (pressed && !motion) {
    const idx = rowToLineIndex(row);
    if (idx === null) return;
    // Entering scroll mode on press is what makes the drag able to scroll at
    // all: the live view has no offset to move.
    if (!scrollMode) {
      if (scrollBuffer.length === 0) return;
      enterScrollMode(0);
    }
    selecting = true;
    // SGR columns are 1-based; the cell under the pointer is col-1.
    const cell = { line: idx, col: Math.max(0, col - 1) };
    selAnchor = cell;
    selHead = cell;
    selToast = null;
    renderScrollView();
    return;
  }

  if (motion && selecting) {
    const sr = screenRows();
    const top = contentTopRow(sr);
    const vh = viewHeight();
    selDragRow = row;
    selDragCol = Math.max(0, col - 1);
    // Edge auto-scroll: terminals only report motion when the pointer moves, so
    // a held drag at the edge would stall. A timer keeps scrolling (and
    // extending the selection) for as long as the pointer rests past the edge.
    const atEdge = row <= top || row >= top + vh - 1;
    if (atEdge) startSelAutoScroll(); else stopSelAutoScroll();
    selAutoScrollStep();
    return;
  }

  if (!pressed && selecting) {
    stopSelAutoScroll();
    selecting = false;
    copySelection();
    renderScrollView();
  }
}

function enterScrollMode(initialOffset: number): void {
  if (scrollBuffer.length === 0) return;
  scrollMode = true;
  pendingG = false;
  scrollOffset = initialOffset;
  renderScrollView();
}

function exitScrollMode(): void {
  scrollMode = false;
  leftScrollAt = Date.now();
  pendingG = false;
  scrollOffset = 0;
  unseenLines = 0;
  clearSelection();
  selToast = null;
  redrawLiveView();
}

function redrawLiveView(): void {
  const width = Math.max(10, cols() - MARGIN);
  const sr = screenRows();
  const bannerRowCount = visibleBannerRowCount(sr);
  const liveLines = liveScrollLines();

  rawWrite('\x1b[2J\x1b[H');
  // Banner
  const banner = bannerRowCount > 0 ? bannerLines : [];
  banner.forEach(line => { rawWrite(truncVisible(line, width)); rawWrite('\n'); });

  // Output tail
  const tailMax = Math.max(0, sr - banner.length - FIXED_BOTTOM);
  const tail = liveLines.slice(Math.max(0, liveLines.length - tailMax));
  tail.forEach(line => { rawWrite(truncVisible(line, width)); rawWrite('\n'); });

  // Bottom block
  const bottomRows = buildBottomRows();
  const startRow = sr - FIXED_BOTTOM + 1;
  for (let i = 0; i < bottomRows.length; i++) {
    rawWrite(`\x1b[${startRow + i};1H`);
    clearEol();
    rawWrite(bottomRows[i]);
  }

  // Footer
  if (footerActive) {
    rawWrite(`\x1b[${sr};1H`);
    clearEol();
    rawWrite(truncVisible(footerText, Math.max(10, cols() - MARGIN)));
  }

  // Rebuilds must hand the cursor back to the output region, not leave it
  // parked in the bottom pane where later writes can smear copies upward.
  moveCursorToOutputBase(sr);
  drawOverlay();
  drawSlashMenu();
}

function handleResize(): void {
  if (!inputActive) {
    // An overlay (palette, session switcher, context tuner, confirm prompt)
    // owns the screen. Dropping the event outright left the scroll region set
    // to the old geometry once the overlay closed, so output landed on the
    // wrong rows. Remember it and re-apply when input resumes.
    pendingResize = true;
    return;
  }
  if (fullscreenPrompt) {
    rawWrite('\x1b[2J\x1b[H');
    return;
  }
  setScrollRegion();
  if (scrollMode) {
    renderScrollView();
    return;
  }
  redrawLiveView();
}

function attachResizeHandler(): void {
  if (resizeHandlerAttached) return;
  process.stdout.on('resize', handleResize);
  resizeHandlerAttached = true;
}

function detachResizeHandler(): void {
  if (!resizeHandlerAttached) return;
  process.stdout.off('resize', handleResize);
  resizeHandlerAttached = false;
}

// ── Confirm / Input ─────────────────────────────────────────────────────────

let pendingConfirm: ((answer: string) => void) | null = null;
let pendingInput: ((text: string) => void) | null = null;
let inputAccumulator: string[] = [];
let stdinBuffer = '';

// ── Bracketed paste ─────────────────────────────────────────────────────────
//
// With DECSET 2004 enabled, terminals wrap pasted text in \x1b[200~ ... \x1b[201~.
// The whole paste arrives as one logical event instead of a stream of
// keystrokes, so newlines inside a paste never trigger the Enter handler and
// escape sequences inside pasted text are never misread as key presses.
// Multi-line / long pastes are collapsed to a placeholder in the input box
// ("[Pasted #1 19 lines]") and expanded back to the full text on submit.

const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';
const PASTE_INLINE_MAX = 80; // single-line pastes up to this length insert literally
const PASTE_PLACEHOLDER_RE = /\[Pasted #(\d+) \+?\d+ (?:lines|chars)\]/g;
const IMAGE_PLACEHOLDER_RE = /\[Image #(\d+): [^\]]+\]/g;

let pasteCollecting = false;
let pasteAccum = '';
let pasteCounter = 0;
const pastes = new Map<number, string>();
let imageCounter = 0;
const attachedImages = new Map<number, string>();

function pastePlaceholder(id: number, text: string): string {
  const lines = text.split('\n').length;
  return lines > 1 ? `[Pasted #${id} +${lines} lines]` : `[Pasted #${id} +${text.length} chars]`;
}

function imagePlaceholder(id: number, filePath: string): string {
  const name = basename(filePath).replace(/[\[\]]/g, '');
  return `[Image #${id}: ${name}]`;
}

export function expandPastes(line: string): string {
  return line.replace(PASTE_PLACEHOLDER_RE, (m, id) => pastes.get(Number(id)) ?? m);
}

function extractAttachedImagesFromLine(line: string): { text: string; imagePaths: string[] } {
  const imagePaths: string[] = [];
  const seen = new Set<string>();
  const text = line.replace(IMAGE_PLACEHOLDER_RE, (m, id) => {
    const path = attachedImages.get(Number(id));
    if (!path) return m;
    if (!seen.has(path)) {
      seen.add(path);
      imagePaths.push(path);
    }
    return '';
  });
  return { text: text.replace(/\s{2,}/g, ' ').trim(), imagePaths };
}

function clearPastes(): void {
  pastes.clear();
  attachedImages.clear();
}

function insertIntoPrompt(snippet: string): void {
  inputBuffer = inputBuffer.slice(0, cursorPos) + snippet + inputBuffer.slice(cursorPos);
  cursorPos += snippet.length;
  if (fullscreenPrompt && pendingInput) rawWrite(snippet);
  drawPromptBottom();
}

function commitImageAttachment(imagePaths: string[], trailingPaths: string[] = []): void {
  if (overlay !== 'none') {
    const joined = [...imagePaths, ...trailingPaths].join(' ');
    overlayQuery += joined;
    overlaySelected = 0;
    drawPromptBottom();
    return;
  }
  const chips: string[] = [];
  for (const p of imagePaths) {
    imageCounter++;
    attachedImages.set(imageCounter, p);
    chips.push(imagePlaceholder(imageCounter, p));
  }
  for (const p of trailingPaths) chips.push(p);
  const needsLeadingSpace = cursorPos > 0 && !/\s$/.test(inputBuffer.slice(0, cursorPos));
  const snippet = (needsLeadingSpace ? ' ' : '') + chips.join(' ') + ' ';
  selToast = imagePaths.length === 1
    ? `attached ${basename(imagePaths[0]!)}`
    : `attached ${imagePaths.length} images`;
  insertIntoPrompt(snippet);
}

function commitPaste(raw: string): void {
  const text = raw.replace(/\r\n?/g, '\n');
  if (!text) return;
  if (scrollMode) exitScrollMode();
  if (overlay !== 'none') {
    overlayQuery += text.replace(/\n/g, ' ');
    overlaySelected = 0;
    drawPromptBottom();
    return;
  }
  const detected = extractAllImagePastePaths(text);
  if (detected) {
    commitImageAttachment(detected.imagePaths, detected.otherPaths);
    return;
  }
  const uriPaths = parseClipboardFileUris(text);
  const normalized = uriPaths.length > 0 ? uriPaths.join(' ') : text;
  const looksLikePath = !normalized.includes('\n')
    && (/^(?:['"]?(?:\/|~\/|\.\.?\/|[A-Za-z]:[\\/]))/.test(normalized.trim()) || uriPaths.length > 0);
  let insert: string;
  if ((!normalized.includes('\n') && normalized.length <= PASTE_INLINE_MAX) || looksLikePath) {
    insert = normalized;
  } else {
    pasteCounter++;
    pastes.set(pasteCounter, text);
    insert = pastePlaceholder(pasteCounter, text);
  }
  insertIntoPrompt(insert);
}

export function askConfirm(message: string): Promise<boolean> {
  stopToolSpinner();
  return new Promise(resolve => {
    writeOutput(WARN(`  ⚠  ${message} [y/N]`));
    pendingConfirm = (answer: string) => {
      const a = answer.trim().toLowerCase();
      resolve(a === 'y' || a === 'yes');
    };
  });
}

export function askInput(prompt: string): Promise<string> {
  stopToolSpinner();
  return new Promise(resolve => {
    if (fullscreenPrompt) {
      // In fullscreen mode, write prompt directly and use raw readline-style input
      rawWrite(CHROME(prompt));
      pendingInput = (text: string) => {
        rawWrite(text + '\n');
        resolve(text);
      };
      inputAccumulator = [];
      inputBuffer = '';
      cursorPos = 0;
      return;
    }
    writeOutput(CHROME(prompt));
    pendingInput = (text: string) => { resolve(text); };
    inputAccumulator = [];
  });
}

// ── Input handling ─────────────────────────────────────────────────────────

function handleChar(ch: string): void {
  // `?` on an empty box opens the help overlay instead of typing a task.
  if (ch === '?' && overlay === 'none' && !pendingConfirm && !pendingInput && inputBuffer.length === 0) {
    openOverlay('help');
    return;
  }
  if (ch === '\x03') { // Ctrl-C
    if (overlay !== 'none') { closeOverlay(); return; }
    if (pendingConfirm) {
      const resolve = pendingConfirm;
      pendingConfirm = null;
      inputBuffer = '';
      cursorPos = 0;
      writeOutput(TEXT_DIM('❯ n (cancelled)'));
      resolve('n');
      return;
    }
    if (pendingInput) {
      const resolve = pendingInput;
      pendingInput = null;
      inputAccumulator = [];
      inputBuffer = '';
      cursorPos = 0;
      writeOutput(TEXT_DIM('❯ (cancelled)'));
      drawPromptBottom();
      resolve('');
      return;
    }
    if (currentAbort && !currentAbort.signal.aborted) {
      currentAbort.abort();
      writeOutput(WARN('  ⏹ Aborting current task...'));
      if (onStop) onStop();
      return;
    }
    resetScrollRegion();
    unpatchStdout();
    leaveAltScreen();
    showCursor();
    process.exit(0);
  }

  if (ch === '\x04') { // Ctrl-D
    if (pendingInput) {
      const resolve = pendingInput;
      pendingInput = null;
      const finalText = inputAccumulator.join('\n');
      inputAccumulator = [];
      inputBuffer = '';
      cursorPos = 0;
      writeOutput(TEXT_DIM('❯ (end of input)'));
      drawPromptBottom();
      resolve(finalText);
      return;
    }
  }

  if (ch === '\r' || ch === '\n') {
    // `:help` (colon form) opens the help overlay; `/help` still submits and
    // prints HELP_TEXT verbatim in the REPL.
    if (overlay === 'none' && inputBuffer.trim() === ':help') {
      inputBuffer = '';
      cursorPos = 0;
      openOverlay('help');
      return;
    }
    // Overlay Enter
    if (overlay === 'palette' || overlay === 'help') {
      const commands = filterCommands(overlayQuery, helpCommands);
      if (commands[overlaySelected]) {
        const cmd = commands[overlaySelected];
        closeOverlay();
        if (!stageSkillSelection(cmd) && onEnter) onEnter(cmd.id);
      }
      return;
    }
    if (overlay === 'session') { closeOverlay(); if (onSessionSwitch) onSessionSwitch(); return; }
    if (slashMatches().length > 0 && applySlashSelection(true)) return;

    const line = inputBuffer.trim();

    if (pendingConfirm) {
      const resolve = pendingConfirm;
      pendingConfirm = null;
      writeOutput(TEXT_DIM(`❯ ${line || 'n'}`));
      inputBuffer = '';
      cursorPos = 0;
      drawPromptBottom();
      resolve(line);
      return;
    }

    if (pendingInput) {
      if (fullscreenPrompt) {
        // Fullscreen mode: single-line submit on Enter
        const resolve = pendingInput;
        pendingInput = null;
        const line = expandPastes(inputBuffer);
        if (inputBuffer) rawWrite(inputBuffer + '\n');
        inputBuffer = '';
        cursorPos = 0;
        clearPastes();
        resolve(line);
        return;
      }
      // Normal TUI mode: accumulate lines, Ctrl-D submits
      inputAccumulator.push(expandPastes(inputBuffer));
      inputBuffer = '';
      cursorPos = 0;
      drawPromptBottom();
      return;
    }

    if (line) {
      demoteBanner();
      echoUserLine(line);
    }
    const expandedWithChips = expandPastes(line);
    const { text: cleanText, imagePaths } = extractAttachedImagesFromLine(expandedWithChips);
    const submittedText = imagePaths.length > 0 ? cleanText : expandedWithChips;
    recordInputLine(line);
    inputBuffer = '';
    cursorPos = 0;
    clearPastes();
    endRecall();
    drawPromptBottom();
    if ((submittedText || imagePaths.length > 0) && onEnter) {
      onEnter(submittedText, imagePaths.length > 0 ? imagePaths : undefined);
    }
    return;
  }

  if (ch === '\x7f' || ch === '\b') {
    if (overlay !== 'none') {
      if (overlayQuery.length > 0) {
        overlayQuery = overlayQuery.slice(0, -1);
        overlaySelected = 0;
        drawPromptBottom();
      }
      return;
    }
    if (cursorPos > 0) {
      // Delete a paste/image placeholder atomically when the cursor sits right after it.
      const before = inputBuffer.slice(0, cursorPos);
      const pasteTail = /\[Pasted #(\d+) \+?\d+ (?:lines|chars)\]$/.exec(before);
      const imgTail = pasteTail ? null : /\[Image #(\d+): [^\]]+\] ?$/.exec(before);
      if (pasteTail) {
        pastes.delete(Number(pasteTail[1]));
        inputBuffer = before.slice(0, -pasteTail[0].length) + inputBuffer.slice(cursorPos);
        cursorPos -= pasteTail[0].length;
      } else if (imgTail) {
        attachedImages.delete(Number(imgTail[1]));
        inputBuffer = before.slice(0, -imgTail[0].length) + inputBuffer.slice(cursorPos);
        cursorPos -= imgTail[0].length;
      } else {
        inputBuffer = inputBuffer.slice(0, cursorPos - 1) + inputBuffer.slice(cursorPos);
        cursorPos--;
      }
      if (fullscreenPrompt && pendingInput) {
        rawWrite('\b \b');
      }
      drawPromptBottom();
    }
    return;
  }

  if (ch === '\x15') { // Ctrl-U
    if (overlay !== 'none') { overlayQuery = ''; overlaySelected = 0; drawPromptBottom(); return; }
    inputBuffer = '';
    cursorPos = 0;
    clearPastes();
    drawPromptBottom();
    return;
  }

  if (ch === '\t' && slashMatches().length > 0) { applySlashSelection(false); return; }
  if (ch === '\t') { // Tab — agent mode switcher
    agentMode = agentMode === 'build' ? 'plan' : 'build';
    if (onModeChange) onModeChange(agentMode);
    drawPromptBottom();
    return;
  }

  if (isPrintableText(ch)) {
    if (overlay !== 'none') {
      overlayQuery += ch;
      overlaySelected = 0;
      drawPromptBottom();
      return;
    }
    inputBuffer = inputBuffer.slice(0, cursorPos) + ch + inputBuffer.slice(cursorPos);
    cursorPos++;
    endRecall();
    if (fullscreenPrompt && pendingInput) {
      // Echo typed char directly in fullscreen mode
      rawWrite(ch);
    }
    drawPromptBottom();
    return;
  }
}

function handleScrollKey(key: string): void {
  selToast = null;
  const half = Math.floor(viewHeight() / 2);
  const gWasPending = pendingG;
  pendingG = false;
  switch (key) {
    case 'g':
      if (!gWasPending) { pendingG = true; return; }
      scrollOffset = maxScrollOffset();
      break;
    case 'k': case '\x1b[A': scrollOffset += 1; break;
    case 'j': case '\x1b[B': scrollOffset -= 1; break;
    case '\x15': case '\x1b[5~': scrollOffset += half; break;
    case '\x04': case '\x1b[6~': scrollOffset -= half; break;
    case 'G': scrollOffset = 0; break;
    // 'q' is intentionally absent: it is not advertised as a scroll command,
    // so handleKey now treats it as ordinary text (see the note there).
    case 'i': case '\x1b': case '\r': case '\n': case '\x03':
      exitScrollMode();
      return;
    default: return;
  }
  renderScrollView();
}

function handleKey(key: string): void {
  // Swarm board mode owns the keyboard while open — tab/z/f/enter/esc must
  // drive the board, never land in the chat box.
  if (isSwarmBoardOpen() && handleSwarmBoardKey(key)) return;
  if (scrollMode) {
    // Any printable character leaves scroll mode and is then typed normally —
    // it falls through to the input handling below rather than being consumed.
    //
    // `i` is the one exception, and deliberately so: the scroll indicator
    // advertises "i/Enter/Esc insert", so it is a documented vim-style command
    // and swallowing it is what the user asked for. `q` used to be excluded
    // too, but it is advertised nowhere — typing a word beginning with "q"
    // silently lost its first letter.
    if (isPrintableText(key) && key !== 'i') {
      exitScrollMode();
    } else {
      handleScrollKey(key);
      return;
    }
  }

  // Ctrl+V — paste from the system clipboard (text, file URIs, or image).
  // Before Ctrl+P/overlay gates: a paste belongs in the input box wherever
  // the view happens to be.
  if (key === '\x16') { pasteFromClipboard(); return; }

  // Ctrl+P — command palette (0x10)
  if (key === '\x10') { openOverlay('palette'); return; }
  // Ctrl+L — session switcher (0x0c)
  if (key === '\x0c') { openOverlay('session'); return; }
  // F1 — help overlay (\x1bOP arrives normalized as \x1b[P, \x1b[11~ as-is)
  if (key === '\x1b[P' || key === '\x1b[11~') { openOverlay('help'); return; }

  if (key === '\x1b' && slashMatches().length > 0) {
    slashDismissedFor = inputBuffer;
    drawPromptBottom();
    return;
  }
  if (key === '\x1b') {
    if (overlay !== 'none') { closeOverlay(); return; }
    enterScrollMode(0);
    return;
  }
  if ((key === '\x1b[A' || key === '\x1b[B') && slashMatches().length > 0) {
    const n = slashMatches().length;
    slashSelected = key === '\x1b[A' ? (slashSelected + n - 1) % n : (slashSelected + 1) % n;
    drawPromptBottom();
    return;
  }
  if (overlay === 'none' && key === '\x1b[A') {
    // History only. Browsing starts from an empty box so a half-typed line is
    // never replaced; an edit ends browsing (endRecall), after which Arrow-Up
    // leaves the edit alone too.
    if (historyIndex === null) {
      if (inputBuffer.length > 0 || inputHistory.length === 0) return;
      bufferBeforeRecall = inputBuffer;
      historyIndex = inputHistory.length - 1;
    } else if (historyIndex > 0) {
      historyIndex--;
    } else {
      return;   // already at the oldest entry
    }
    inputBuffer = inputHistory[historyIndex];
    cursorPos = inputBuffer.length;
    drawPromptBottom();
    return;
  }
  if (overlay === 'none' && key === '\x1b[B') {
    if (historyIndex === null) {
      // Not browsing — Arrow-Down opens the scrollback.
      enterScrollMode(0);
      return;
    }
    if (historyIndex < inputHistory.length - 1) {
      historyIndex++;
      inputBuffer = inputHistory[historyIndex];
    } else {
      // Past the newest entry: back to what the box held before browsing, so
      // the next Enter cannot resubmit an old line by accident.
      inputBuffer = bufferBeforeRecall;
      endRecall();
    }
    cursorPos = inputBuffer.length;
    drawPromptBottom();
    return;
  }
  if (key === '\x1b[5~') {
    enterScrollMode(Math.floor(viewHeight() / 2));
    return;
  }
  if (key === '\x1b[D') {
    if (overlay !== 'none') return;
    if (cursorPos > 0) { cursorPos--; drawPromptBottom(); }
    return;
  }
  if (key === '\x1b[C') {
    if (overlay !== 'none') return;
    if (cursorPos < inputBuffer.length) { cursorPos++; drawPromptBottom(); }
    return;
  }
  // Arrow up/down in overlay
  if (overlay !== 'none') {
    if (key === '\x1b[A') { overlaySelected = Math.max(0, overlaySelected - 1); drawPromptBottom(); return; }
    if (key === '\x1b[B') {
      const commands = filterCommands(overlayQuery, helpCommands);
      overlaySelected = Math.min(commands.length - 1, overlaySelected + 1);
      drawPromptBottom();
      return;
    }
  }
  if (key.length > 1 && !isPrintableText(key)) return;
  handleChar(key);
}

function rawHandler(data: string): void {
  stdinBuffer += data;
  for (;;) {
    if (pasteCollecting) {
      const endIdx = stdinBuffer.indexOf(PASTE_END);
      if (endIdx === -1) {
        // End marker not here yet — keep a tail that could be a split marker.
        const keep = Math.max(0, stdinBuffer.length - (PASTE_END.length - 1));
        pasteAccum += stdinBuffer.slice(0, keep);
        stdinBuffer = stdinBuffer.slice(keep);
        return;
      }
      pasteAccum += stdinBuffer.slice(0, endIdx);
      stdinBuffer = stdinBuffer.slice(endIdx + PASTE_END.length);
      pasteCollecting = false;
      commitPaste(pasteAccum);
      pasteAccum = '';
      continue;
    }
    if (stdinBuffer.length >= 4 && !stdinBuffer.includes('\x1b')) {
      const dropped = extractAllImagePastePaths(stdinBuffer);
      const uris = dropped ? null : parseClipboardFileUris(stdinBuffer);
      if (dropped || (uris && uris.length > 0)) {
        const payload = stdinBuffer;
        stdinBuffer = '';
        commitPaste(payload);
        return;
      }
    }
    let i = 0;
    let enteredPaste = false;
    while (i < stdinBuffer.length) {
      if (stdinBuffer[i] === '\x1b') {
        if (i + 1 >= stdinBuffer.length) break;
        if (stdinBuffer[i + 1] === '[') {
          // SGR mouse report — matched before the generic CSI branch below,
          // whose character class excludes '<' and so would return null and
          // break out of the loop, wedging every later keystroke behind an
          // escape sequence it could never consume.
          if (stdinBuffer[i + 2] === '<') {
            const mm = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])/.exec(stdinBuffer.slice(i));
            if (!mm) break;   // split across reads; wait for the rest
            handleMouse(Number(mm[1]), Number(mm[2]), Number(mm[3]), mm[4] === 'M');
            i += mm[0].length;
            continue;
          }
          const m = /^\x1b\[[0-9;]*[A-Za-z~]/.exec(stdinBuffer.slice(i));
          if (!m) break;
          if (m[0] === PASTE_START) {
            stdinBuffer = stdinBuffer.slice(i + m[0].length);
            pasteCollecting = true;
            enteredPaste = true;
            break;
          }
          handleKey(m[0]);
          i += m[0].length;
          continue;
        }
        // SS3 (\x1bO<final>) — what terminals send for arrow keys in
        // application cursor mode. Without this the sequence fell through to
        // the bare-Escape branch below: Escape put the TUI into scroll mode
        // and the remaining "O" and final letter were typed into the input as
        // literal text. Pressing Up could flip the screen and corrupt the
        // line. Normalized to CSI so the rest of handleKey matches one form,
        // exactly as context-tuner.ts's splitKeys already does.
        if (stdinBuffer[i + 1] === 'O') {
          // Wait for the final byte rather than emitting a bare Escape — the
          // sequence may be split across reads.
          if (i + 2 >= stdinBuffer.length) break;
          handleKey('\x1b[' + stdinBuffer[i + 2]);
          i += 3;
          continue;
        }
        // ESC immediately followed by a printable character in the same read is
        // Alt/Meta+<char> (xterm encodes it that way), not the Escape key. The
        // TUI has no Alt bindings, so drop the modifier and handle the bare
        // character. Without this the ESC flipped the pager on and the letter
        // was eaten by scroll-mode key handling — "I type one letter and land
        // in scroll". A real Escape press arrives alone and is handled above.
        const meta = stdinBuffer[i + 1];
        if (meta !== '[' && meta !== 'O' && isPrintableText(meta) && meta !== '\x1b') {
          handleKey(meta);
          i += 2;
          continue;
        }
        handleKey('\x1b');
        i += 1;
        continue;
      }
      handleKey(stdinBuffer[i]);
      i += 1;
    }
    if (enteredPaste) continue;
    stdinBuffer = stdinBuffer.slice(i);
    if (stdinBuffer === '\x1b') {
      // A lone ESC is either the Escape key or the start of a sequence split
      // across reads; if nothing follows, it was the key.
      setTimeout(() => {
        if (stdinBuffer === '\x1b') { stdinBuffer = ''; handleKey('\x1b'); }
      }, 50);
    }
    return;
  }
}

export function startInput(): void {
  if (inputActive) return;
  inputActive = true;
  inputBuffer = '';
  cursorPos = 0;
  stdinBuffer = '';
  pasteCollecting = false;
  pasteAccum = '';
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.setEncoding('utf8');
  rawWrite('\x1b[?2004h'); // enable bracketed paste
  // Paired with stopInput's disableMouse: only this handler understands SGR
  // mouse reports, so reporting is on exactly while it is listening.
  if (altScreenActive) enableMouse();
  stdinHandler = rawHandler;
  process.stdin.on('data', stdinHandler);
  if (pendingResize) {
    pendingResize = false;
    handleResize();   // inputActive is true now, so this applies the geometry
  }
}

export function stopInput(): void {
  if (!inputActive) return;
  inputActive = false;
  rawWrite('\x1b[?2004l'); // disable bracketed paste
  // Hand the mouse back to the terminal. Whatever takes stdin next — the model
  // selector, the provider wizard, an API-key prompt — reads bytes without
  // decoding SGR mouse reports, so every click and drag would arrive there as
  // a burst of junk keypresses: the highlight jumping on a click, escape
  // sequences landing inside a filter or a pasted key. Leaving 1002 on also
  // suppresses the terminal's own text selection, so there is no way to select
  // and copy what is on screen.
  disableMouse();
  if (stdinHandler) {
    process.stdin.removeListener('data', stdinHandler);
    stdinHandler = null;
  }
  if (process.stdin.isTTY) process.stdin.setRawMode(false);
  process.stdin.pause();
}

let onEnter: ((line: string, attachedImages?: string[]) => void) | null = null;
let onStop: (() => void) | null = null;
let currentAbort: AbortController | null = null;

export function setCallbacks(opts: { onEnter: (line: string, attachedImages?: string[]) => void; onStop?: () => void }): void {
  onEnter = opts.onEnter;
  onStop = opts.onStop ?? null;
}

export function setChatId(id: string): void {
  chatId = id;
}

/** Thread the Aura project root through, in the same setter style as
 *  setChatId/setStatusLine. Rebuilds the dynamic help list synchronously
 *  (plugins + project skills); callers with workflows loaded can replace
 *  the result via setHelpCommands. */
export function setProjectRoot(root: string): void {
  projectRoot = root;
  helpCommands = root ? buildHelpCommands(root, { workflows: [] }) : PALETTE_COMMANDS;
}

export function getProjectRoot(): string { return projectRoot; }

export function setHelpCommands(commands: PaletteCommand[]): void {
  helpCommands = commands.length > 0 ? commands : PALETTE_COMMANDS;
}

export function getHelpCommands(): PaletteCommand[] { return helpCommands; }

export function initTui(opts?: { projectRoot?: string }): void {
  if (opts?.projectRoot) setProjectRoot(opts.projectRoot);
  scrollMode = false;
  leftScrollAt = 0;
  scrollOffset = 0;
  // A fresh TUI must not inherit a selection from the previous one: the
  // indices point into a scrollBuffer that is about to be emptied, so a stale
  // range would highlight arbitrary lines of the new session.
  clearSelection();
  selToast = null;
  pendingG = false;
  scrollBuffer = [];
  streamAccum = '';
  lastPromptStartRow = null;
  lastPromptScreenRows = null;
  hideCursor();
  patchStdout();
  attachResizeHandler();
  if (!themeListenerAttached) {
    themeListenerAttached = true;
    onThemeChange(handleThemeChange);
  }

  // Clear screen, draw banner
  rawWrite('\x1b[2J\x1b[H');
  const width = Math.max(10, cols() - MARGIN);
  if (visibleBannerRowCount() > 0) {
    bannerLines.forEach(line => { rawWrite(truncVisible(line, width)); rawWrite('\n'); });
  }

  // Set scroll region to exclude bottom FIXED_BOTTOM rows
  setScrollRegion();

  // Draw the bottom block
  drawPromptBottom();

  // Divider in the scroll region
  writeOutput(gradient('─'.repeat(Math.max(10, cols() - MARGIN))));
}

export function destroyTui(): void {
  stopToolSpinner();
  exitSwarmBoard();
  scrollMode = false;
  // The pager's position is per-view. Leaving it set means the next view in
  // this process starts scrolled to where the last one died — invisible in a
  // real exit, but exactly the kind of stale state that makes a reused
  // process (and a reused test file) disagree with a fresh one.
  scrollOffset = 0;
  selecting = false;
  selAnchor = null;
  selHead = null;
  lastPromptStartRow = null;
  lastPromptScreenRows = null;
  stopInput();
  detachResizeHandler();
  resetScrollRegion();
  unpatchStdout();
  leaveAltScreen();
  showCursor();
}

// ── TUI-aware Display ──────────────────────────────────────────────────────

/** Longest raw line shown in a tool-result preview before it is elided. */
const MAX_RESULT_LINE = 400;

function clampLine(line: string): string {
  return line.length > MAX_RESULT_LINE
    ? line.slice(0, MAX_RESULT_LINE) + `… (+${line.length - MAX_RESULT_LINE} chars)`
    : line;
}

function toolIcon(name: string): string {
  const icons: Record<string, string> = {
    read_file: '📄', list_dir: '📁', edit_file: '✏️',
    write_file: '📝', search_code: '🔍', run_shell: '⚡',
    run_tests: '🧪', git_status: '🌿', git_diff: '📊',
  };
  return icons[name] ?? '🔧';
}

function fmtIn(name: string, input: Record<string, unknown>): string {
  switch (name) {
    case 'read_file': {
      const r = input.start_line ? ` :${input.start_line}-${input.end_line ?? '?'}` : '';
      return `${input.path}${r}`;
    }
    case 'list_dir':   return `${input.path ?? '.'}${input.recursive ? ' (recursive)' : ''}`;
    case 'edit_file':  return `${input.path}`;
    case 'write_file': return `${input.path}`;
    case 'search_code': return `"${input.pattern}"${input.path ? ` in ${input.path}` : ''}`;
    case 'run_shell':  return String(input.command);
    case 'run_tests':  return input.file_or_pattern ? String(input.file_or_pattern) : 'all tests';
    case 'git_diff':   return input.path ? String(input.path) : 'all files';
    default:           return JSON.stringify(input).slice(0, 60);
  }
}

function sep(): string {
  return gradient('─'.repeat(Math.max(10, cols() - MARGIN)));
}

export function createTuiDisplay(opts: DisplayOptions = {}): Display {
  let verbose = opts.verbose ?? false;
  let inStream = false;
  let thinkingFrame = 0;
  let thinkingPreview = '';
  let thinkingInterval: ReturnType<typeof setInterval> | null = null;
  let toolBatch: CompactToolEntry[] = [];
  let pendingTool: { name: string; detail: string; filePath?: string } | null = null;

  const stopThinkingTimer = (): void => {
    if (thinkingInterval) { clearInterval(thinkingInterval); thinkingInterval = null; }
    thinkingPreview = '';
    if (!scrollMode) {
      saveCursor();
      cursorCol(1);
      clearEol();
      restoreCursor();
    }
  };

  const flushToolBatch = (): void => {
    if (toolBatch.length === 0) return;
    stopToolSpinner();
    const summaryLine = formatToolBatch(toolBatch);
    toolBatch = [];
    if (summaryLine) {
      writeOutput('  ' + OK('✓ ') + TEXT_DIM(summaryLine));
    }
  };

  return {
    setVerbose(on: boolean) {
      flushToolBatch();
      verbose = on;
    },

    isVerbose() {
      return verbose;
    },

    agentThinking() {
      if (scrollMode) return;
      if (thinkingInterval) clearInterval(thinkingInterval);
      thinkingPreview = '';
      const startedAt = Date.now();
      const rainbow = ['#ff5f87', '#ff875f', '#ffaf00', '#d7ff00', '#00ff87', '#00d7ff', '#5fafff', '#af87ff'];
      const levels = ['▫', '▪', '▢', '▣', '■'];
      thinkingInterval = setInterval(() => {
        if (scrollMode) { if (thinkingInterval) { clearInterval(thinkingInterval); thinkingInterval = null; } return; }
        const f = thinkingFrame++;
        const t = f * 0.28;
        const bar = Array.from({ length: 6 }, (_, i) => {
          const wave = (Math.sin(t - i * 0.75) + 1) * 0.5; // 0..1 smooth pulse
          const glyph = levels[Math.min(levels.length - 1, Math.floor(wave * levels.length))];
          const colorIdx = Math.floor((t * 1.4 + i * 0.9) % rainbow.length);
          return chalk.hex(rainbow[colorIdx])(glyph);
        }).join(' ');
        const dots = '.'.repeat((Math.floor(f / 4) % 3) + 1).padEnd(3, ' ');
        const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
        const maxLabel = Math.max(16, cols() - 24);
        const label = thinkingPreview
          ? `${truncateSingleLine(thinkingPreview, maxLabel)} ${elapsedSec}s`
          : `thinking${dots} ${elapsedSec}s`;
        saveCursor();
        cursorCol(1);
        clearEol();
        rawWrite(`  ${bar} ${TEXT_DIM(label)}`);
        restoreCursor();
      }, 70);
    },

    streamThought(text: string) {
      if (verbose) return;
      const maxLen = Math.max(24, Math.min(60, cols() - 28));
      const preview = condenseThought(text, maxLen);
      if (preview) thinkingPreview = preview;
    },

    thought(text: string) {
      stopThinkingTimer();
      flushToolBatch();
      const maxLen = Math.max(40, Math.min(88, cols() - 8));
      const short = condenseThought(text, maxLen);
      if (short) {
        writeOutput(TEXT_DIM(`  · ${short}`));
      }
    },

    stopThinking() {
      stopThinkingTimer();
      stopToolSpinner();
      flushToolBatch();
    },

    steering(messages: string[]) {
      flushToolBatch();
      // The line was already echoed as "queued" when it was typed; this is the
      // moment it actually reaches the model, which is the part worth marking.
      for (const m of messages) {
        writeOutput(CHROME_DIM('  ↳ steering ') + TEXT_DIM(m));
      }
    },

    toolStart(name: string) {
      if (thinkingInterval) { clearInterval(thinkingInterval); thinkingInterval = null; }
      thinkingPreview = '';
      stopToolSpinner();
      startToolSpinner(name, '', !verbose ? toolBatch.length + 1 : 0);
    },

    streamText(text: string) {
      if (!inStream) {
        inStream = true;
        stopToolSpinner();
        if (thinkingInterval) { clearInterval(thinkingInterval); thinkingInterval = null; }
        thinkingPreview = '';
        flushToolBatch();
        if (!scrollMode) {
          cursorCol(1);
          clearEol();
        }
      }
      writeStream(TEXT(text));
    },

    streamEnd() {
      if (inStream) {
        if (streamAccum) {
          pushScrollback(wrapForTerminal(streamAccum).output.split('\n'));
          streamAccum = '';
        }
        inStream = false;
        if (scrollMode) return;
        rawWrite('\n');
      }
    },

    toolCall(name: string, input: Record<string, unknown>) {
      if (!verbose) {
        if (thinkingInterval) { clearInterval(thinkingInterval); thinkingInterval = null; }
        thinkingPreview = '';
        const detail = compactToolDetail(name, input, Math.max(24, Math.min(48, cols() - 28)));
        const filePath = typeof input.path === 'string' ? input.path : undefined;
        pendingTool = { name, detail, filePath };
        startToolSpinner(name, detail, toolBatch.length + 1);
        return;
      }

      stopToolSpinner();
      const icon = toolIcon(name);
      const label = CHROME.bold(`${icon} ${name}`);
      const detail = fmtIn(name, input);
      writeOutput(`  ${label}  ${TEXT_DIM(detail)}`);
    },

    toolResult(name: string, result: string, elapsedMs: number) {
      stopToolSpinner();
      const isError = result.startsWith('Error:') || result.startsWith('Tool error');

      if (!verbose) {
        const detail = pendingTool?.name === name ? pendingTool.detail : '';
        const filePath = pendingTool?.name === name ? pendingTool.filePath : undefined;
        pendingTool = null;

        if (isError) {
          flushToolBatch();
          const label = detail ? `${name}  ${detail}` : name;
          writeOutput('  ' + ERR('✗ ') + CHROME.bold(label) + TEXT_DIM(` — ${compactErrorSnippet(result)}`));
        } else {
          toolBatch.push({ name, detail, elapsedMs, filePath });
        }
        return;
      }

      // Base64 blobs and friends arrive as one gigantic line; cap any single
      // line so a tool result can never wallpaper the screen.
      const lines = result.split('\n').map(clampLine);
      const clampedAll = lines.join('\n');
      const preview = lines.length > 8
        ? lines.slice(0, 8).join('\n') + TEXT_DIM(`\n  ... (${lines.length - 8} more lines)`)
        : clampedAll;
      const elapsed = TEXT_DIM(`${elapsedMs}ms`);
      if (isError) {
        writeOutput('  ' + ERR('✗ ') + TEXT_DIM(preview.replace(/\n/g, '\n    ')));
      } else {
        const fl = lines[0] ?? '';
        if (lines.length <= 3) {
          writeOutput('  ' + OK('✓ ') + TEXT_DIM(clampedAll));
        } else {
          writeOutput('  ' + OK('✓ ') + TEXT_DIM(`${fl}`) + TEXT_DIM(` (+${lines.length - 1} lines) ${elapsed}`));
        }
      }
    },

    toolBlocked(name: string, reason: string) {
      pendingTool = null;
      stopToolSpinner();
      flushToolBatch();
      writeOutput('  ' + WARN(`⊘ ${name} blocked: ${reason}`));
    },

    warning(msg: string) {
      flushToolBatch();
      writeOutput('\n' + WARN(`  ⚠  ${msg}`));
    },

    success(msg: string) {
      flushToolBatch();
      writeOutput('\n' + OK(`  ✓  ${msg}`));
    },

    subagentSpawned(info) {
      flushToolBatch();
      const task = info.task.replace(/\s+/g, ' ').slice(0, 64);
      writeOutput('\n' + gradient('  ⛓ sub-agent spawned')
        + TEXT_DIM(` · ${info.model}${info.readonly ? ' · read-only' : ''} — ${task}`));
    },

    error(msg: string) {
      flushToolBatch();
      writeOutput('\n' + ERR(`  ✗  ${msg}`));
    },

    header(title: string, subtitle?: string) {
      flushToolBatch();
      const l = sep();
      writeOutput('\n' + l);
      writeOutput(CHROME.bold(`  ${title}`));
      if (subtitle) writeOutput(TEXT_DIM(`  ${subtitle}`));
      writeOutput(l);
    },

    summary(text: string, turns: number, toolCount: number) {
      stopThinkingTimer();
      stopToolSpinner();
      flushToolBatch();
      const l = sep();
      const meta = `${turns} turn${turns === 1 ? '' : 's'} · ${toolCount} tool${toolCount === 1 ? '' : 's'}`;
      writeOutput('\n' + l);
      writeOutput(OK.bold('  ✓ Done') + TEXT_DIM(`  · ${meta}`));
      if (text) {
        const mdLines = renderMarkdown(text);
        writeOutput('');
        mdLines.forEach(lx => writeOutput(lx));
      }
      writeOutput(l + '\n');
    },

    showPlan(plan: ExecutionPlan) {
      flushToolBatch();
      const l = sep();
      const idxMap = new Map<string, number>(plan.steps.map((s, i) => [s.id, i + 1]));
      writeOutput('\n' + l);
      writeOutput(CHROME.bold('  Execution Plan'));
      writeOutput(TEXT_DIM(`  Goal: ${plan.goal}`));
      writeOutput(l);
      plan.steps.forEach((s, i) => {
        const num  = TEXT_DIM(`${i + 1}.`);
        const spec = CHROME.bold(`[${s.specialist}]`);
        const task = TEXT(s.task.length > 55 ? s.task.slice(0, 52) + '…' : s.task);
        const deps = s.dependsOn.length > 0
          ? TEXT_DIM(` ← ${s.dependsOn.map(d => idxMap.get(d) ?? '?').join(', ')}`)
          : '';
        writeOutput(`  ${num} ${spec} ${task}${deps}`);
      });
      writeOutput(l + '\n');
    },

    stepStarted(step: PlanStep) {
      flushToolBatch();
      const spec = WARN.bold(`[${step.specialist}]`);
      const task = TEXT_DIM(step.task.length > 70 ? step.task.slice(0, 67) + '…' : step.task);
      writeOutput('\n' + WARN('  →') + ` ${spec} ${task}`);
    },

    stepCompleted(step: PlanStep, _result: string) {
      flushToolBatch();
      const spec = OK.bold(`[${step.specialist}]`);
      const ms   = step.durationMs != null ? `${step.durationMs}ms` : '?ms';
      writeOutput(OK('  ✓') + ` ${spec} ${TEXT_DIM(`done (${ms})`)}`);
    },

    retry(info) {
      const secs = (info.delayMs / 1000).toFixed(1);
      writeOutput(WARN(`  ⟳ ${info.provider} retrying in ${secs}s (attempt ${info.attempt}) — ${info.reason}`));
    },

    failover(info) {
      writeOutput(WARN(`  ⤳ Failing over ${info.from} → ${info.to} (${info.reason})`));
    },

    circuit(info) {
      const colour = info.state === 'open' ? tokenHex('err') : info.state === 'half-open' ? tokenHex('warn') : tokenHex('ok');
      writeOutput(chalk.hex(colour)(`  ◯ Circuit ${info.provider}: ${info.state}`));
    },

    contextBar(health) {
      setFooter(formatContextBar(health));
    },

    contextDashboard(health) {
      writeOutput(formatContextDashboard(health));
    },

    compactionEvent(info) {
      flushToolBatch();
      const saved = ((1 - info.afterTokens / info.beforeTokens) * 100).toFixed(0);
      writeOutput(WARN(`  ⚠  Context compacted: ${info.beforeTokens.toLocaleString()} → ${info.afterTokens.toLocaleString()} tokens (-${saved}%) · gen ${info.generation}`));
    },
  };
}
