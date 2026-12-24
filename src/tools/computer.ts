/**
 * `computer` — see the screen and drive the pointer and keyboard.
 *
 * Shaped like browser.ts (one action enum, module-level handle) because it has
 * the same character: a stateful session that several calls share. The
 * differences from every other tool are what the design has to answer for.
 *
 * The model speaks IMAGE coordinates, always. A capture is downscaled before it
 * is sent, so screen and image coordinates differ by a factor that is invisible
 * in the numbers themselves (2.25 on the development machine). Conversion
 * happens once, in screen/coords.ts, on the way to the input device — asking
 * the model to scale its own coordinates is asking it to do arithmetic it
 * cannot check, somewhere being wrong looks like a misgrounded click.
 *
 * Every action reports what the screen looked like afterwards is NOT done here:
 * an automatic screenshot per action doubles the token cost of a run, and most
 * actions in a sequence (type, then key, then key) need no visual confirmation.
 * The model asks for a screenshot when it needs one; the system prompt tells it
 * to verify after anything it expects to change the screen.
 */

import type { ToolDefinition } from '../providers/types.js';
import type { ToolOutput } from './index.js';
import { ScreenSidecar } from './screen/sidecar.js';
import { SwaySession, swayBackendAvailable } from './screen/sway.js';
import { imageToLogical, isInsideImage, geometryKey, type CaptureGeometry } from './screen/coords.js';
import { checkComputerUseGate, COMPUTER_USE_DISCLOSURE, isAcknowledged } from './screen/disclosure.js';
import { recordLesson, formatLessonsBlock } from './screen/lessons.js';
import * as os from 'os';
import * as path from 'path';

export const COMPUTER_DEFINITION: ToolDefinition = {
  name: 'computer',
  description:
    'See the screen and control the mouse and keyboard. Actions: screenshot, click, double_click, '
    + 'right_click, move, drag, type, key, scroll, remember. '
    + 'Actions also include accessibility_tree, which reads native Linux accessibility semantics. '
    + 'ALWAYS take a screenshot first and read coordinates off that image — x/y are in the '
    + 'coordinates of the screenshot you were shown, not the raw screen. Take another screenshot '
    + 'after anything you expect to change the screen, and check it did. '
    + 'Several calls in one reply run in order, so batch actions whose targets you already know '
    + '(for example click a field, type into it, then press key) rather than spending a turn '
    + 'between each. A post-action frame is captured in the background, so asking for a screenshot '
    + 'next is fast.',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', description: 'screenshot | accessibility_tree | click | double_click | right_click | move | drag | type | key | scroll | remember' },
      x:      { type: 'number', description: 'X in screenshot coordinates' },
      y:      { type: 'number', description: 'Y in screenshot coordinates' },
      to_x:   { type: 'number', description: 'drag: destination X in screenshot coordinates' },
      to_y:   { type: 'number', description: 'drag: destination Y in screenshot coordinates' },
      text:   { type: 'string', description: 'type: the text to type' },
      combo:  { type: 'string', description: 'key: e.g. "ctrl+t", "alt+tab", "enter", "ctrl+shift+f5"' },
      dy:     { type: 'number', description: 'scroll: wheel clicks, positive = up' },
      dx:     { type: 'number', description: 'scroll: horizontal wheel clicks' },
      note:   { type: 'string', description: 'remember: one line worth keeping for next time' },
      key_id: { type: 'string', description: 'remember: stable id, so the same fact is stored once (e.g. "chrome:address-bar")' },
      max_depth: { type: 'number', description: 'accessibility_tree: maximum tree depth (default 8)' },
      max_nodes: { type: 'number', description: 'accessibility_tree: maximum nodes returned (default 300)' },
      include_hidden: { type: 'boolean', description: 'accessibility_tree: include invisible/offscreen nodes (default false)' },
    },
    required: ['action'],
  },
};

export interface ComputerInput {
  action: string;
  x?: number; y?: number; to_x?: number; to_y?: number;
  text?: string; combo?: string; dy?: number; dx?: number;
  note?: string; key_id?: string;
  max_depth?: number; max_nodes?: number; include_hidden?: boolean;
}

/** sway/wlroots gets the grim+swaymsg+wtype backend; everything else the portal sidecar. */
type Screen = ScreenSidecar | SwaySession;
let sidecar: Screen | null = null;
/** Geometry of the most recent capture — how image coordinates are converted.
 *  Null until the first screenshot, which is why positional actions demand one. */
let lastCapture: CaptureGeometry | null = null;

/** Every action that can move the pointer, type or scroll may change the next
 *  screen. They bump screenEpoch so a capture started before the action can
 *  never pass for a post-action frame. */
const INPUT_ACTIONS = new Set(['move', 'click', 'double_click', 'right_click', 'drag', 'type', 'key', 'scroll']);

interface CapturedFrame {
  epoch: number;
  b64: string;
  mime: string;
  geometry: CaptureGeometry;
}

/** Capture state is keyed by epoch: invalidate() bumps it and drops the cached
 *  frame, and any in-flight prefetch from an earlier epoch is ignored when it
 *  lands. Only one capture runs at a time so SwaySession's origin update from
 *  one output cannot be overwritten by an older capture finishing later. */
let screenEpoch = 0;
let cachedFrame: CapturedFrame | null = null;
let prefetching: { epoch: number; promise: Promise<void> } | null = null;
let captureChain: Promise<void> = Promise.resolve();
let captureSeq = 0;

function resetScreenState(): void {
  screenEpoch++;
  cachedFrame = null;
  prefetching = null;
}

/** Set by the CLI when --computer was passed, and by the :compon / :compoff
 *  toggle. Separate from the env var on purpose; see screen/disclosure.ts for
 *  why both are required. */
let flagEnabled = false;

/** Armed the first time computer use is enabled, by whichever path enabled it.
 *  Arming lives here rather than at the CLI call site so it is not possible to
 *  turn the tool on without also arranging for its handles to be released —
 *  the sidecar holds an open /dev/uinput device and a portal session, and
 *  neither is freed by this process merely ending if the child outlives it. */
let releaseHooksArmed = false;

export function setComputerUseEnabled(on: boolean): void {
  flagEnabled = on;
  if (!on || releaseHooksArmed) return;
  releaseHooksArmed = true;
  // Three layers, because each covers a death the others cannot:
  //   - signals get the graceful close (the child releases uinput and tears
  //     down the portal session itself, then exits);
  //   - `exit` gets a synchronous SIGKILL, since nothing async runs there;
  //   - and the child sets PR_SET_PDEATHSIG at startup (aura_screen.py), which
  //     is the only one that survives this process being SIGKILLed.
  process.once('SIGINT', () => { void closeComputer(); });
  process.once('SIGTERM', () => { void closeComputer(); });
  process.once('exit', () => { sidecar?.killNow(); sidecar = null; });
}

/** Whether the flag half of the gate is on. The env half and the machine
 *  acknowledgement are checked separately — see checkComputerUseGate. */
export function isComputerUseEnabled(): boolean { return flagEnabled; }

/** Whether a sidecar is actually running right now: the difference between
 *  "allowed to drive the screen" and "currently holding the input device". */
export function isComputerSessionLive(): boolean { return sidecar !== null; }

/** Release the child process and its uinput/portal handles. */
export async function closeComputer(): Promise<void> {
  if (sidecar) {
    const sc = sidecar;
    sidecar = null;
    resetScreenState();
    await sc.stop();
    lastCapture = null;
  }
}

export async function computerTool(input: ComputerInput): Promise<ToolOutput> {
  const gate = checkComputerUseGate(flagEnabled);
  if (!gate.allowed) {
    return gate.needsDisclosure
      ? `Error: ${gate.reason}\n\n${COMPUTER_USE_DISCLOSURE}\n`
        + 'Show this to the user and ask them to confirm before retrying.'
      : `Error: ${gate.reason}`;
  }

  const action = String(input.action ?? '').toLowerCase();

  // Validate before touching the sidecar. Starting it means a portal handshake
  // and a ~1.2s udev settle for a virtual input device, so doing that only to
  // reject a malformed call is slow, and it creates real system state for an
  // action that was never going to run. Everything below is pure.
  const complaint = validate(action, input);
  if (complaint) return `Error: ${complaint}`;

  // `remember` writes to the lessons store and touches no hardware at all.
  if (action === 'remember') {
    const geo = lastCapture ? geometryKey(lastCapture) : undefined;
    return recordLesson(input.key_id!, input.note!, geo)
      ? `Remembered for next time: ${input.note}`
      : `Already known (${input.key_id}) — not stored again.`;
  }

  try {
    if (!sidecar) {
      sidecar = swayBackendAvailable() ? new SwaySession() : new ScreenSidecar();
      await sidecar.start();
    }

    const sc = sidecar;
    const changesScreen = INPUT_ACTIONS.has(action);
    if (changesScreen) invalidateScreen();
    try {
      return await performAction(sc, action, input);
    } finally {
      // The model is about to spend a turn thinking; use that time to capture
      // the post-action screen so the next screenshot is ready when it asks.
      if (changesScreen) prefetchScreen(sc);
    }
  } catch (e) {
    // A dead sidecar must not poison every later call with a stale handle.
    const msg = e instanceof Error ? e.message : String(e);
    if (sidecar && !sidecar.running) {
      sidecar = null;
      resetScreenState();
      lastCapture = null;
    }
    return `Error: ${msg}`;
  }
}

/** Run the validated action against the active screen backend. */
async function performAction(sc: Screen, action: string, input: ComputerInput): Promise<ToolOutput> {
  switch (action) {
    case 'screenshot': return await screenshot(sc);

    case 'accessibility_tree': {
      const r = await sc.send({
        cmd: 'accessibility_tree',
        max_depth: input.max_depth ?? 8,
        max_nodes: input.max_nodes ?? 300,
        include_hidden: input.include_hidden ?? false,
      });
      if (!r.ok) return `Error: ${r.error ?? 'accessibility tree failed'}`;
      return {
        text: `Native accessibility tree (${r.nodes ?? 0} nodes, Linux AT-SPI). `
          + 'Node bounds are in physical screen coordinates. Use names, roles, states and actions '
          + 'to choose targets; use screenshot coordinates when calling click.\n'
          + JSON.stringify(r.tree ?? [], null, 2),
      };
    }

    case 'move': {
      const p = await point(input);
      await sc.send({ cmd: 'move', ...p });
      return `Moved to (${input.x}, ${input.y}).`;
    }

    case 'click': case 'double_click': case 'right_click': {
      const p = await point(input);
      const button = action === 'right_click' ? 'right' : 'left';
      const count = action === 'double_click' ? 2 : 1;
      await sc.send({ cmd: 'click', button, count, ...p });
      return `${label(action)} at (${input.x}, ${input.y}). `
        + 'Take a screenshot to confirm it did what you expected — the post-action '
        + 'frame is already being captured, so it returns immediately.';
    }

    case 'drag': {
      if (!num(input.x) || !num(input.y) || !num(input.to_x) || !num(input.to_y)) {
        return 'Error: drag needs x, y, to_x and to_y in screenshot coordinates.';
      }
      const g = requireCapture();
      const from = imageToLogical(input.x!, input.y!, g);
      const to = imageToLogical(input.to_x!, input.to_y!, g);
      await sc.send({ cmd: 'drag', x1: from.x, y1: from.y, x2: to.x, y2: to.y });
      return `Dragged (${input.x}, ${input.y}) → (${input.to_x}, ${input.to_y}).`;
    }

    case 'type': {
      if (typeof input.text !== 'string' || input.text === '') {
        return 'Error: type needs non-empty text.';
      }
      const r = await sc.send({ cmd: 'type', text: input.text });
      // Reported rather than dropped: a half-typed string the model cannot
      // detect is worse than a refusal, because it will carry on regardless.
      return r.unsupported
        ? `Typed, but these characters are not on the keymap and were skipped: `
          + `${String(r.unsupported)}. The typed text is therefore incomplete — `
          + 'screenshot to see what actually landed.'
        : `Typed ${input.text.length} character(s).`;
    }

    case 'key': {
      if (!input.combo) return 'Error: key needs a combo, e.g. "ctrl+t".';
      const r = await sc.send({ cmd: 'key', combo: input.combo });
      if (!r.ok) return `Error: ${r.error ?? 'key failed'}`;
      return `Pressed ${input.combo}.`;
    }

    case 'scroll': {
      const dy = Number(input.dy ?? 0), dx = Number(input.dx ?? 0);
      if (!dy && !dx) return 'Error: scroll needs dy and/or dx (wheel clicks).';
      if (num(input.x) && num(input.y)) {
        const p = await point(input);           // scroll where the model is looking
        await sc.send({ cmd: 'move', ...p });
      }
      await sc.send({ cmd: 'scroll', dy, dx });
      return `Scrolled dy=${dy} dx=${dx}.`;
    }

    default:
      return `Error: unknown computer action "${input.action}". `
        + 'Use screenshot, accessibility_tree, click, double_click, right_click, move, drag, type, key, scroll or remember.';
  }
}

async function screenshot(sc: Screen): Promise<ToolOutput> {
  const epoch = screenEpoch;
  let frame = cachedFrame?.epoch === epoch ? cachedFrame : null;
  if (!frame) {
    const pending = prefetching?.epoch === epoch ? prefetching.promise : null;
    if (pending) await pending;
    frame = cachedFrame?.epoch === epoch ? cachedFrame : null;
  }
  if (!frame) frame = await captureFrame(sc, epoch, false);
  if (!frame) throw new Error('capture produced no frame');
  if (frame === cachedFrame) cachedFrame = null; // consume; the next request captures fresh state
  return screenshotOutput(frame);
}

function screenshotOutput(frame: CapturedFrame): ToolOutput {
  lastCapture = frame.geometry;
  const lessons = formatLessonsBlock(geometryKey(lastCapture));
  return {
    text:
      `Screenshot: ${lastCapture.width}x${lastCapture.height} `
      + `(screen is ${lastCapture.sourceWidth}x${lastCapture.sourceHeight}). `
      + 'Give x/y in the coordinates of THIS image; they are converted for you.'
      + lessons,
    images: [`data:${frame.mime};base64,${frame.b64}`],
  };
}

/** Drop any cached or in-flight frame because an input action just changed the screen. */
function invalidateScreen(): void {
  screenEpoch++;
  cachedFrame = null;
}

/** Start a background capture for what the screen looks like after an input
 *  action. Failures are swallowed: a prefetch is opportunistic, and the next
 *  explicit screenshot call reports any real capture error. */
function prefetchScreen(sc: Screen): void {
  if (sidecar !== sc || !sc.running) return;
  const epoch = screenEpoch;
  if (cachedFrame?.epoch === epoch || prefetching?.epoch === epoch) return;
  let promise!: Promise<void>;
  promise = captureFrame(sc, epoch, true)
    .then(frame => {
      if (frame && epoch === screenEpoch && sidecar === sc) cachedFrame = frame;
    })
    .catch(() => { /* reported by the next explicit screenshot if still broken */ })
    .finally(() => {
      if (prefetching?.promise === promise) prefetching = null;
    });
  prefetching = { epoch, promise };
}

async function captureFrame(sc: Screen, epoch: number, skipIfStale: boolean): Promise<CapturedFrame | null> {
  // Serialise captures: SwaySession records the active output origin as part of
  // a capture, so two overlapping grim runs could leave it pointing at the
  // wrong monitor even though both were valid when they started.
  let release!: () => void;
  const previous = captureChain;
  captureChain = new Promise<void>(resolve => { release = resolve; });
  await previous;
  try {
    if (skipIfStale && epoch !== screenEpoch) return null;
    const out = path.join(os.tmpdir(), `aura-screen-${Date.now()}-${++captureSeq}.jpg`);
    const r = await sc.send({
      cmd: 'capture', path: out, max_pixels: 1_100_000, format: 'jpeg', quality: 82,
    });
    if (!r.ok) throw new Error(String(r.error ?? 'capture failed'));
    const { readFileSync, rmSync } = await import('fs');
    try {
      return {
        epoch,
        b64: readFileSync(String(r.path)).toString('base64'),
        mime: typeof r.mime === 'string' ? r.mime : 'image/jpeg',
        geometry: {
          sourceWidth: Number(r.source_width), sourceHeight: Number(r.source_height),
          width: Number(r.width), height: Number(r.height),
        },
      };
    } finally {
      // Each capture is a full-screen image the model has already received as
      // base64; leaving it in tmp adds up over a long session.
      rmSync(String(r.path), { force: true });
    }
  } finally {
    release();
  }
}

/**
 * Everything that can be decided without hardware. Returns a complaint, or null
 * when the call is well-formed. Kept separate so the expensive, physical part of
 * the tool is unreachable until the arguments and the coordinate contract both
 * hold — which is also what makes these paths testable without a real screen.
 */
function validate(action: string, input: ComputerInput): string | null {
  const POSITIONAL = ['click', 'double_click', 'right_click', 'move'];
  const KNOWN = [...POSITIONAL, 'screenshot', 'accessibility_tree', 'drag', 'type', 'key', 'scroll', 'remember'];

  if (!KNOWN.includes(action)) {
    return `unknown computer action "${input.action}". `
      + 'Use screenshot, click, double_click, right_click, move, drag, type, key, scroll or remember.';
  }
  if (POSITIONAL.includes(action)) {
    if (!num(input.x) || !num(input.y)) return 'this action needs x and y in screenshot coordinates.';
    const g = capture(); if (typeof g === 'string') return g;
    if (!isInsideImage(input.x!, input.y!, g)) {
      return `(${input.x}, ${input.y}) is outside the ${g.width}x${g.height} screenshot. `
        + 'Take a fresh screenshot and read the coordinates off it.';
    }
  }
  if (action === 'drag') {
    if (!num(input.x) || !num(input.y) || !num(input.to_x) || !num(input.to_y)) {
      return 'drag needs x, y, to_x and to_y in screenshot coordinates.';
    }
    const g = capture(); if (typeof g === 'string') return g;
  }
  if (action === 'type' && (typeof input.text !== 'string' || input.text === '')) {
    return 'type needs non-empty text.';
  }
  if (action === 'key' && !input.combo) return 'key needs a combo, e.g. "ctrl+t".';
  if (action === 'scroll' && !Number(input.dy ?? 0) && !Number(input.dx ?? 0)) {
    return 'scroll needs dy and/or dx (wheel clicks).';
  }
  if (action === 'remember' && (!input.note || !input.key_id)) {
    return 'remember needs key_id and note.';
  }
  return null;
}

/** The last capture, or the complaint explaining why there isn't one. */
function capture(): CaptureGeometry | string {
  return lastCapture ?? 'no screenshot yet — take one first. Coordinates are relative to the '
    + 'screenshot you were shown, so there is nothing to convert against.';
}

/** Convert a model-supplied point, refusing rather than guessing when there is
 *  no capture to convert against. */
async function point(input: ComputerInput): Promise<{ x: number; y: number }> {
  if (!num(input.x) || !num(input.y)) {
    throw new Error('this action needs x and y in screenshot coordinates.');
  }
  const g = requireCapture();
  if (!isInsideImage(input.x!, input.y!, g)) {
    throw new Error(
      `(${input.x}, ${input.y}) is outside the ${g.width}x${g.height} screenshot. `
      + 'Take a fresh screenshot and read the coordinates off it.',
    );
  }
  return imageToLogical(input.x!, input.y!, g);
}

function requireCapture(): CaptureGeometry {
  if (!lastCapture) {
    throw new Error(
      'no screenshot yet — take one first. Coordinates are relative to the '
      + 'screenshot you were shown, so there is nothing to convert against.',
    );
  }
  return lastCapture;
}

const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const label = (a: string) =>
  a === 'double_click' ? 'Double-clicked' : a === 'right_click' ? 'Right-clicked' : 'Clicked';

/** Exposed for tests and for :computer status output. */
export function computerState(): { started: boolean; capture: CaptureGeometry | null; acknowledged: boolean } {
  return { started: sidecar !== null, capture: lastCapture, acknowledged: isAcknowledged() };
}
