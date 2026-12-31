/**
 * Optimized full-computer toolset and multi-call batch executor for the
 * Aura Telegram bot.
 *
 * Why a dedicated module (separate from telegram-bot.ts):
 *   1. telegram-bot.ts starts live polling at import time, so placing tool
 *      selection, approval policy, async filesystem/shell/desktop execution,
 *      and parallel batching here makes every piece unit-testable.
 *   2. Every tool in this module is NON-BLOCKING (async fs / async child
 *      processes with AbortSignal) so the Node event loop stays completely
 *      responsive — the 4-second Telegram typing indicator heartbeat and `/stop`
 *      cancellation never stall behind synchronous execSync/readFileSync calls.
 *   3. Unlike the coding-session path jail (which locks edits to one repo),
 *      the Telegram bot serves as a personal remote computer assistant across
 *      the entire machine (`~`, `/mnt/*`, `/tmp`, …) while still refusing
 *      credential stores (`isSecretPath`) and catastrophic shell commands
 *      (`isCatastrophic`).
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFile, spawn } from 'child_process';
import { promisify } from 'util';
import { fileURLToPath } from 'url';
import type { HistoryMessage, ToolCall, ToolDefinition, ToolResult } from '../providers/types.js';
import { BINARY_EXTENSIONS, IGNORE_PATTERNS } from '../config/defaults.js';
import { isSecretPath } from '../safety/secret-paths.js';
import { rtkWrap } from '../util/rtk.js';
import { extractPdfText } from './pdf-text.js';
import { detectDegenerate } from './tools.js';
import { webSearch } from './web-search.js';
import { webFetch, WEB_FETCH_DEFINITION } from './web-fetch.js';
import { COMPUTER_DEFINITION, computerTool, type ComputerInput } from './computer.js';
import { IMAGE_READ_DEFINITION, sniffImage } from './image-read.js';
import { CLIPBOARD_DEFINITION, clipboardTool } from './clipboard.js';
import { NOTIFY_DEFINITION } from './notify.js';
import { SKILL_DEFINITIONS, guardSkillInput } from './skills.js';
import {
  formatExecResult, isCatastrophic, isReadOnlyCommand, runTelegramSkill,
} from './telegram-actions.js';

const execFileAsync = promisify(execFile);

/** Output cap for shell results fed back into model context. */
export const TELEGRAM_SHELL_MAX_CHARS = 8_000;
/** Default shell timeout (ms); caller may request up to MAX_SHELL_TIMEOUT_MS. */
export const DEFAULT_SHELL_TIMEOUT_MS = 30_000;
export const MAX_SHELL_TIMEOUT_MS = 120_000;

// ─────────────────────────────────────────────────────────────────────────────
// Approval policy (fixes the inverted PER_COMMAND_APPROVAL bug)
// ─────────────────────────────────────────────────────────────────────────────

export interface ApprovalPolicyInput {
  /** True when TELEGRAM_REQUIRE_APPROVAL=1 is set in the environment. */
  perCommandApproval: boolean;
  chatId: string;
  autoApproveChats: ReadonlySet<string>;
  manualApproveChats: ReadonlySet<string>;
}

/**
 * Decide whether a mutating action needs an interactive Approve/Deny button.
 *
 * Explicit per-chat toggles always win:
 *   - `/manual-approve` -> requires approval
 *   - `/approve-all`    -> auto-approves
 * Otherwise falls back to the bot default (`perCommandApproval`, which is
 * `false` by default for allowlisted users so commands run without waiting).
 */
export function shouldRequireApproval(opts: ApprovalPolicyInput): boolean {
  if (opts.manualApproveChats.has(opts.chatId)) return true;
  if (opts.autoApproveChats.has(opts.chatId)) return false;
  return opts.perCommandApproval;
}

// ─────────────────────────────────────────────────────────────────────────────
// Path resolution (full computer access, with ~ expansion & secret-path guard)
// ─────────────────────────────────────────────────────────────────────────────

export function resolveComputerPath(rawPath: string, cwd: string = os.homedir()): string {
  let p = (rawPath || '').trim().replace(/^["']|["']$/g, '');
  if (!p) return path.resolve(cwd);
  if (p.startsWith('file://')) {
    try { p = fileURLToPath(p); }
    catch { p = decodeURIComponent(p.replace(/^file:\/\/(localhost)?/, '')); }
  }
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) {
    p = path.join(os.homedir(), p.slice(2));
  }
  return path.isAbsolute(p) ? path.resolve(p) : path.resolve(cwd, p);
}

// ─────────────────────────────────────────────────────────────────────────────
// Tool definitions — compact core + relevance-gated conditional tools
// ─────────────────────────────────────────────────────────────────────────────

export const TELEGRAM_CORE_TOOLS: ToolDefinition[] = [
  {
    name: 'run',
    description:
      'Run a shell command on the user\'s PC and return stdout, stderr, and exit code. ' +
      'Use for system inspection, services (systemctl, journalctl, ps, df, free), git, ' +
      'builds, scripts, or launching programs. Supports optional cwd and timeout_ms (up to 120000).',
    parameters: {
      type: 'object',
      properties: {
        command:    { type: 'string', description: 'Shell command to execute.' },
        cwd:        { type: 'string', description: 'Optional working directory (supports ~ and absolute paths).' },
        timeout_ms: { type: 'number', description: 'Optional timeout in ms (default 30000, max 120000).' },
      },
      required: ['command'],
    },
  },
  {
    name: 'read_file',
    description:
      'Read a file from the PC with line numbers (supports ~ and absolute paths anywhere on the machine). ' +
      'Extracts text from PDFs automatically. Use start_line/end_line for large files.',
    parameters: {
      type: 'object',
      properties: {
        path:       { type: 'string', description: 'File path (absolute, ~-relative, or home-relative).' },
        start_line: { type: 'number', description: 'First line to read (1-indexed, inclusive).' },
        end_line:   { type: 'number', description: 'Last line to read (inclusive).' },
      },
      required: ['path'],
    },
  },
  {
    name: 'edit_file',
    description:
      'Replace an exact text block in an existing file on the PC. Faster and safer than shell sed/cat.',
    parameters: {
      type: 'object',
      properties: {
        path:    { type: 'string', description: 'Path to the file to edit.' },
        find:    { type: 'string', description: 'Exact text block to replace.' },
        replace: { type: 'string', description: 'Replacement text.' },
      },
      required: ['path', 'find', 'replace'],
    },
  },
  {
    name: 'write_file',
    description:
      'Create or overwrite a file on the PC (creates parent directories automatically). ' +
      'Prefer edit_file for surgical changes to existing files.',
    parameters: {
      type: 'object',
      properties: {
        path:    { type: 'string', description: 'Path to write.' },
        content: { type: 'string', description: 'Full text content to write.' },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'list_dir',
    description:
      'List files and directories on the PC with sizes and types. Supports ~ and absolute paths.',
    parameters: {
      type: 'object',
      properties: {
        path:      { type: 'string', description: 'Directory path (default: home directory).' },
        recursive: { type: 'boolean', description: 'List recursively (default: false).' },
        depth:     { type: 'number', description: 'Max depth when recursive=true (default: 2).' },
      },
    },
  },
  {
    name: 'search_code',
    description:
      'Fast ripgrep search across files/directories on the PC. Returns file:line matches.',
    parameters: {
      type: 'object',
      properties: {
        pattern:        { type: 'string', description: 'Regex or literal pattern to search for.' },
        path:           { type: 'string', description: 'Directory or file to search (default: home directory).' },
        file_glob:      { type: 'string', description: 'Optional glob filter, e.g. "*.ts" or "*.md".' },
        literal:        { type: 'boolean', description: 'Treat pattern as literal string (default: false).' },
        case_sensitive: { type: 'boolean', description: 'Case-sensitive search (default: false).' },
        max_results:    { type: 'number', description: 'Max matches to return (default: 30).' },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'send',
    description:
      'Send a local file from the PC to the user on Telegram. Images are sent as photos, ' +
      'other files as documents. Use whenever the user asks you to send or share a file.',
    parameters: {
      type: 'object',
      properties: {
        path:    { type: 'string', description: 'Path to the local file (supports ~ and absolute paths).' },
        caption: { type: 'string', description: 'Optional caption for the sent file/photo.' },
      },
      required: ['path'],
    },
  },
  {
    name: 'search',
    description:
      'Search the live web for real-time information, news, docs, prices, or current facts.',
    parameters: {
      type: 'object',
      properties: {
        query:       { type: 'string', description: 'Search query.' },
        max_results: { type: 'number', description: 'Max results (default: 6).' },
      },
      required: ['query'],
    },
  },
];

const CAM_TOOL_DEFINITION: ToolDefinition = {
  name: 'cam',
  description:
    'Capture a webcam snapshot and send it to the user on Telegram. Use for room/surveillance/camera requests.',
  parameters: {
    type: 'object',
    properties: {
      device: { type: 'string', description: 'Video device (default: /dev/video0).' },
    },
  },
};

export const TELEGRAM_CONDITIONAL_TOOLS: Record<string, ToolDefinition[]> = {
  computer:   [COMPUTER_DEFINITION],
  image_read: [IMAGE_READ_DEFINITION],
  web_fetch:  [WEB_FETCH_DEFINITION],
  cam:        [CAM_TOOL_DEFINITION],
  clipboard:  [CLIPBOARD_DEFINITION],
  notify:     [NOTIFY_DEFINITION],
  skills:     SKILL_DEFINITIONS,
};

const CONDITIONAL_TRIGGERS: Record<string, RegExp> = {
  computer: /\b(computer|screen|screenshot|desktop|window|windows|mouse|pointer|cursor|click|double.?click|right.?click|drag|keyboard|type into|scroll|sway|monitor|display|volume|mute|gui|taskbar|tray|ekran|klikni|klik|otvori)\b|see (my|the) screen|what('?s| is) on (my|the) screen|open (chrome|firefox|brave|browser|terminal|settings|app|spotify|discord|vscode|code|slack|telegram)/i,
  image_read: /\b(image|images|img|imgs|photo|photos|picture|pic|pics|screenshot|png|jpe?g|webp|gif|ocr|tesseract|slik[aeu]?|fotografij[aeu]?)\b|read what('?s| is) on|whatsapp image/i,
  web_fetch: /https?:\/\/\S+|\b(fetch|webpage|web ?page|website|url|link|scrape|read (the |this )?(page|article|link|site)|check (the |this )?(site|url|page))\b/i,
  cam: /\b(cam|camera|webcam|surveillance|room|snapshot|selfie|kamera|kamere|soba|snimi)\b/i,
  clipboard: /\b(clipboard|paste|copied|copy to|klipbord|kopir)\b/i,
  notify: /\b(notify|notification|alert|popup|desktop alert|remind.*(pc|desktop|screen)|obavešt)\b/i,
  skills: /\b(skill|skills|procedure|procedures|workflow|playbook|veštin)\b/i,
};

export interface SelectTelegramToolsOptions {
  userMessage: string;
  recentHistory?: readonly HistoryMessage[];
  /** Whether GUI computer control (`computer`) is enabled for this bot/chat. */
  computerEnabled?: boolean;
  /** Force-include `computer` even without keyword match (e.g. `/computer on`). */
  alwaysIncludeComputer?: boolean;
  /** Whether webcam `/cam` tool is enabled. */
  camEnabled?: boolean;
  /** True when the incoming Telegram message carried an image/photo. */
  hasIncomingImage?: boolean;
  /** Sticky set of conditional tool groups already activated in this chat/turn. */
  stickyGroups?: Set<string>;
}

/**
 * Pick the leanest set of tool definitions that covers the current request.
 * Keeping unused conditional schemas out of ordinary chat saves ~2–3k prompt
 * tokens per turn (noticeably faster TTFT), while triggering them instantly
 * whenever the user or recent conversation touches that domain.
 */
export function selectTelegramTools(opts: SelectTelegramToolsOptions): ToolDefinition[] {
  const sticky = opts.stickyGroups ?? new Set<string>();

  // Scan the current message plus the last 4 turns of conversation so
  // follow-ups ("click the second one", "read the next image") keep their tools.
  const parts = [opts.userMessage];
  if (opts.recentHistory?.length) {
    for (const msg of opts.recentHistory.slice(-4)) {
      if ((msg.role === 'user' || msg.role === 'assistant') && typeof msg.content === 'string') {
        parts.push(msg.content);
      }
    }
  }
  const haystack = parts.join('\n');

  for (const [group, re] of Object.entries(CONDITIONAL_TRIGGERS)) {
    if (re.test(haystack)) sticky.add(group);
  }
  if (opts.hasIncomingImage) sticky.add('image_read');
  if (opts.alwaysIncludeComputer) sticky.add('computer');

  const tools: ToolDefinition[] = [...TELEGRAM_CORE_TOOLS];
  for (const [group, defs] of Object.entries(TELEGRAM_CONDITIONAL_TOOLS)) {
    if (!sticky.has(group)) continue;
    if (group === 'computer' && opts.computerEnabled === false) continue;
    if (group === 'cam' && opts.camEnabled === false) continue;
    tools.push(...defs);
  }
  return tools;
}

// ─────────────────────────────────────────────────────────────────────────────
// Async, non-blocking tool implementations
// ─────────────────────────────────────────────────────────────────────────────

export interface ExecShellResult {
  stdout: string;
  stderr: string;
  code: number;
  aborted?: boolean;
  timedOut?: boolean;
}

/**
 * Non-blocking shell execution with RTK output compression, hard timeout,
 * process-group cleanup on POSIX, and AbortSignal support so `/stop` kills a
 * running command immediately without hanging or freezing the typing loop.
 */
export function execShellAsync(
  command: string,
  opts: { cwd?: string; timeoutMs?: number; maxBytes?: number; signal?: AbortSignal } = {},
): Promise<ExecShellResult> {
  const cwd = opts.cwd ? resolveComputerPath(opts.cwd) : (process.env.HOME ?? '/tmp');
  const timeoutMs = Math.min(
    Math.max(1_000, opts.timeoutMs ?? DEFAULT_SHELL_TIMEOUT_MS),
    MAX_SHELL_TIMEOUT_MS,
  );
  const maxBytes = opts.maxBytes ?? 1024 * 1024;
  const wrapped = rtkWrap(command);

  if (opts.signal?.aborted) {
    return Promise.resolve({ stdout: '', stderr: 'Stopped by user.', code: 130, aborted: true });
  }

  return new Promise((resolve) => {
    const isPosix = process.platform !== 'win32';
    const child = isPosix
      ? spawn('/bin/sh', ['-c', wrapped], { cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
      : spawn(command, { cwd, shell: true, stdio: ['ignore', 'pipe', 'pipe'] });

    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let timedOut = false;
    let aborted = false;

    const killTree = (sig: NodeJS.Signals) => {
      try {
        if (isPosix && child.pid) process.kill(-child.pid, sig);
        else child.kill(sig);
      } catch {
        try { child.kill(sig); } catch { /* already exited */ }
      }
    };

    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killFollowup) clearTimeout(killFollowup);
      if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
      resolve({ stdout, stderr, code, aborted, timedOut });
    };

    let killFollowup: ReturnType<typeof setTimeout> | null = null;
    const terminate = (reason: 'timeout' | 'abort') => {
      if (settled) return;
      if (reason === 'timeout') timedOut = true;
      else aborted = true;
      killTree('SIGTERM');
      killFollowup = setTimeout(() => killTree('SIGKILL'), 1_500);
      if (typeof killFollowup.unref === 'function') killFollowup.unref();
    };

    const onAbort = () => terminate('abort');
    if (opts.signal) opts.signal.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => terminate('timeout'), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdoutBytes >= maxBytes) return;
      const take = chunk.subarray(0, Math.max(0, maxBytes - stdoutBytes));
      stdoutBytes += take.length;
      stdout += take.toString('utf8');
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrBytes >= maxBytes) return;
      const take = chunk.subarray(0, Math.max(0, maxBytes - stderrBytes));
      stderrBytes += take.length;
      stderr += take.toString('utf8');
    });

    child.on('error', (err) => {
      stderr = stderr ? `${stderr}\n${err.message}` : err.message;
      finish(1);
    });

    child.on('close', (code) => {
      if (timedOut) {
        stderr = `${stderr ? stderr + '\n' : ''}[timed out after ${Math.round(timeoutMs / 1000)}s]`;
        finish(124);
        return;
      }
      if (aborted) {
        stderr = `${stderr ? stderr + '\n' : ''}[stopped by user]`;
        finish(130);
        return;
      }
      finish(code ?? 0);
    });
  });
}

export async function readFileComputer(
  input: { path: string; start_line?: number; end_line?: number },
  cwd: string,
): Promise<string> {
  if (!input.path || typeof input.path !== 'string') return 'Error: path is required.';
  const filePath = resolveComputerPath(input.path, cwd);
  if (isSecretPath(filePath)) return `🔒 ${input.path} holds credentials; not readable over Telegram.`;

  let stat: fs.Stats;
  try { stat = await fs.promises.stat(filePath); }
  catch { return `Error: File not found: ${input.path}`; }
  if (stat.isDirectory()) return `Error: ${input.path} is a directory — use list_dir instead.`;

  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.pdf') {
    try {
      const extracted = await extractPdfText(filePath, true);
      if (!extracted.text.trim()) {
        return `PDF has no extractable text (likely scanned images): ${input.path}`;
      }
      const lines = extracted.text.split('\n');
      const start = Math.max(1, input.start_line ?? 1) - 1;
      const end = Math.min(lines.length, input.end_line ?? Math.min(lines.length, start + 220));
      const slice = lines.slice(start, end).map((l, i) => `${start + i + 1}: ${l.slice(0, 500)}`).join('\n');
      return `${input.path} (PDF lines ${start + 1}-${end} of ${lines.length}):\n${slice}`;
    } catch (e: any) {
      return `Error extracting PDF: ${e?.message ?? String(e)}`;
    }
  }

  if (BINARY_EXTENSIONS.includes(ext)) {
    return `Binary file: ${input.path} (${(stat.size / 1024).toFixed(1)} KB, type: ${ext})`;
  }

  try {
    const content = await fs.promises.readFile(filePath, 'utf8');
    const lines = content.split('\n');
    const total = lines.length;
    if (input.start_line !== undefined || input.end_line !== undefined) {
      const start = Math.max(1, input.start_line ?? 1) - 1;
      const end = Math.min(total, input.end_line ?? total);
      const numbered = lines.slice(start, end).map((l, i) => `${start + i + 1}: ${l}`).join('\n');
      return `${input.path} (lines ${start + 1}-${end} of ${total}):\n${numbered.slice(0, 14_000)}`;
    }
    const MAX_LINES = 200;
    if (total > MAX_LINES) {
      const head = lines.slice(0, 90).map((l, i) => `${i + 1}: ${l}`).join('\n');
      const tail = lines.slice(-40).map((l, i) => `${total - 39 + i}: ${l}`).join('\n');
      return `${input.path} (${total} lines — showing first 90 + last 40):\n${head}\n\n... [${total - 130} lines omitted — pass start_line/end_line] ...\n\n${tail}`;
    }
    const numbered = lines.map((l, i) => `${i + 1}: ${l}`).join('\n');
    return `${input.path} (${total} lines):\n${numbered.slice(0, 14_000)}`;
  } catch (e: any) {
    return `Error reading file: ${e?.message ?? String(e)}`;
  }
}

export async function editFileComputer(
  input: { path: string; find: string; replace: string },
  cwd: string,
): Promise<string> {
  if (!input.path || typeof input.find !== 'string' || typeof input.replace !== 'string') {
    return 'Error: path, find, and replace are required.';
  }
  const filePath = resolveComputerPath(input.path, cwd);
  if (isSecretPath(filePath)) return `🔒 ${input.path} holds credentials; not editable over Telegram.`;

  let content: string;
  try { content = await fs.promises.readFile(filePath, 'utf8'); }
  catch { return `Error: File not found or unreadable: ${input.path}`; }

  const normalContent = content.replace(/\r\n/g, '\n');
  const normalFind = input.find.replace(/\r\n/g, '\n');
  const normalReplace = input.replace.replace(/\r\n/g, '\n');

  if (normalContent.includes(normalFind)) {
    await fs.promises.writeFile(filePath, normalContent.replace(normalFind, normalReplace), 'utf8');
    const lineCount = (normalFind.match(/\n/g) ?? []).length + 1;
    return `✓ Edit applied to ${input.path} (replaced ${lineCount} line${lineCount > 1 ? 's' : ''})`;
  }

  const trimLines = (s: string) => s.split('\n').map(l => l.trimEnd()).join('\n');
  const trimmedContent = trimLines(normalContent);
  const trimmedFind = trimLines(normalFind);
  if (trimmedContent.includes(trimmedFind)) {
    await fs.promises.writeFile(filePath, trimmedContent.replace(trimmedFind, trimLines(normalReplace)), 'utf8');
    return `✓ Edit applied to ${input.path} (whitespace-normalised match)`;
  }

  const collapse = (s: string) => s.replace(/[ \t]+/g, ' ').replace(/\n\s*/g, '\n').trim();
  const escaped = collapse(normalFind)
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace(/ /g, '\\s+')
    .replace(/\n/g, '\\s*\\n\\s*');
  const fuzzyRegex = new RegExp(escaped, 'm');
  if (fuzzyRegex.test(normalContent)) {
    await fs.promises.writeFile(filePath, normalContent.replace(fuzzyRegex, normalReplace.trim()), 'utf8');
    return `✓ Edit applied to ${input.path} (fuzzy whitespace match)`;
  }

  const preview = normalContent.split('\n').slice(0, 15).map((l, i) => `${i + 1}: ${l}`).join('\n');
  return `Error: Could not find the specified block in ${input.path}.\nFile starts with:\n${preview}`;
}

export async function writeFileComputer(
  input: { path: string; content: string },
  cwd: string,
): Promise<string> {
  if (!input.path || typeof input.content !== 'string') {
    return 'Error: path and content are required.';
  }
  const filePath = resolveComputerPath(input.path, cwd);
  if (isSecretPath(filePath)) return `🔒 ${input.path} holds credentials; not writable over Telegram.`;

  const degenerate = detectDegenerate(input.content);
  if (degenerate) {
    return `Error: corrupted write (${degenerate}) — file was NOT written.`;
  }

  try {
    await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
    let existed = false;
    try { await fs.promises.access(filePath); existed = true; } catch { /* new */ }
    await fs.promises.writeFile(filePath, input.content, 'utf8');
    const lines = input.content.split('\n').length;
    return `✓ ${existed ? 'Overwrote' : 'Created'} ${input.path} (${lines} lines)`;
  } catch (e: any) {
    return `Error writing file: ${e?.message ?? String(e)}`;
  }
}

export async function listDirComputer(
  input: { path?: string; recursive?: boolean; depth?: number },
  cwd: string,
): Promise<string> {
  const target = input.path ?? '.';
  const dirPath = resolveComputerPath(target, cwd);
  if (isSecretPath(dirPath)) return `🔒 ${target} holds credentials; not listable over Telegram.`;

  try {
    const stat = await fs.promises.stat(dirPath);
    if (!stat.isDirectory()) return `Error: Not a directory: ${target}`;
  } catch {
    return `Error: Directory not found: ${target}`;
  }

  const maxDepth = Math.min(Math.max(1, input.depth ?? 2), 5);
  const recursive = input.recursive === true;
  const lines: string[] = [`${dirPath}/`];
  const MAX_ENTRIES = 150;

  async function walk(dir: string, prefix: string, depth: number): Promise<void> {
    if (lines.length >= MAX_ENTRIES || depth > maxDepth) return;
    let entries: fs.Dirent[];
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); }
    catch { return; }

    const filtered = entries.filter((e) => {
      if (recursive && IGNORE_PATTERNS.some(p => e.name === p || (p.startsWith('*') && e.name.endsWith(p.slice(1))))) {
        return false;
      }
      return true;
    });
    filtered.sort((a, b) => {
      if (a.isDirectory() && !b.isDirectory()) return -1;
      if (!a.isDirectory() && b.isDirectory()) return 1;
      return a.name.localeCompare(b.name);
    });

    for (const e of filtered) {
      if (lines.length >= MAX_ENTRIES) {
        lines.push(`${prefix}… (truncated at ${MAX_ENTRIES} entries)`);
        return;
      }
      const full = path.join(dir, e.name);
      if (isSecretPath(full)) continue;
      if (e.isDirectory()) {
        lines.push(`${prefix}📁 ${e.name}/`);
        if (recursive && depth < maxDepth) {
          await walk(full, prefix + '  ', depth + 1);
        }
      } else {
        let sizeStr = '';
        try {
          const st = await fs.promises.stat(full);
          sizeStr = st.size >= 1024 * 1024
            ? ` (${(st.size / (1024 * 1024)).toFixed(1)} MB)`
            : ` (${(st.size / 1024).toFixed(1)} KB)`;
        } catch { /* ignore broken symlink */ }
        lines.push(`${prefix}📄 ${e.name}${sizeStr}`);
      }
    }
  }

  await walk(dirPath, '', 1);
  return lines.join('\n');
}

export async function searchCodeComputer(
  input: {
    pattern: string;
    path?: string;
    file_glob?: string;
    literal?: boolean;
    case_sensitive?: boolean;
    max_results?: number;
  },
  cwd: string,
  signal?: AbortSignal,
): Promise<string> {
  if (!input.pattern || typeof input.pattern !== 'string') return 'Error: pattern is required.';
  const searchDir = resolveComputerPath(input.path ?? '.', cwd);
  if (isSecretPath(searchDir)) return `🔒 ${input.path ?? '.'} holds credentials; not searchable over Telegram.`;

  const maxResults = Math.min(Math.max(1, input.max_results ?? 30), 100);
  const rgArgs = ['-n', '--no-heading', '--max-count=3', '--glob', '!.env*', '--glob', '!.ssh/**'];
  if (!input.case_sensitive) rgArgs.push('-i');
  if (input.literal) rgArgs.push('-F');
  if (input.file_glob) rgArgs.push('--glob', input.file_glob);
  rgArgs.push('--', input.pattern, searchDir);

  let raw: string;
  try {
    const res = await execFileAsync('rg', rgArgs, {
      timeout: 15_000,
      maxBuffer: 2 * 1024 * 1024,
      signal,
    });
    raw = res.stdout;
  } catch (e: any) {
    if (e?.code === 1) return `No matches for "${input.pattern}"`;
    if (e?.name === 'AbortError' || signal?.aborted) return 'Stopped by user.';
    if (e?.code === 'ENOENT') {
      // Fallback to grep if rg isn't installed
      const grepArgs = ['-rn'];
      if (!input.case_sensitive) grepArgs.push('-i');
      if (input.literal) grepArgs.push('-F');
      if (input.file_glob) grepArgs.push(`--include=${input.file_glob}`);
      grepArgs.push('--', input.pattern, searchDir);
      try {
        const res = await execFileAsync('grep', grepArgs, {
          timeout: 15_000,
          maxBuffer: 2 * 1024 * 1024,
          signal,
        });
        raw = res.stdout;
      } catch (e2: any) {
        if (e2?.code === 1) return `No matches for "${input.pattern}"`;
        return `Search error: ${e2?.message ?? String(e2)}`;
      }
    } else {
      return `Search error: ${e?.message ?? String(e)}`;
    }
  }

  const allLines = raw.trim().split('\n').filter(Boolean);
  if (allLines.length === 0) return `No matches for "${input.pattern}"`;
  const kept: string[] = [];
  let chars = 0;
  for (const line of allLines.slice(0, maxResults)) {
    const clipped = line.length > 400 ? line.slice(0, 400) + '…' : line;
    if (kept.length > 0 && chars + clipped.length > 10_000) break;
    kept.push(clipped);
    chars += clipped.length;
  }
  const extra = allLines.length > kept.length ? ` (showing ${kept.length} of ${allLines.length})` : '';
  return `Found ${allLines.length} match${allLines.length === 1 ? '' : 'es'} for "${input.pattern}"${extra}:\n${kept.join('\n')}`;
}

export async function imageReadComputer(
  input: { path: string; action?: 'info' | 'ocr' | 'base64' },
  cwd: string,
  signal?: AbortSignal,
): Promise<string | { text: string; images: string[] }> {
  if (!input.path || typeof input.path !== 'string') return 'Error: path is required.';
  const filePath = resolveComputerPath(input.path, cwd);
  if (isSecretPath(filePath)) return `🔒 ${input.path} holds credentials; not readable over Telegram.`;

  let stat: fs.Stats;
  try { stat = await fs.promises.stat(filePath); }
  catch { return `Error: File not found: ${input.path}`; }

  const action = (input.action ?? 'base64').toLowerCase();
  if (action === 'info') {
    let dims = 'unknown';
    try {
      const { stdout } = await execFileAsync('file', ['--', filePath], { timeout: 5_000, signal });
      const m = stdout.match(/(\d+)\s*x\s*(\d+)/);
      if (m) dims = `${m[1]}x${m[2]}`;
    } catch { /* ignore */ }
    return [
      `File: ${filePath}`,
      `Size: ${(stat.size / 1024).toFixed(1)} KB`,
      `Format: ${path.extname(filePath).slice(1).toUpperCase() || 'unknown'}`,
      `Dimensions: ${dims}`,
      `Modified: ${stat.mtime.toISOString()}`,
    ].join('\n');
  }

  if (action === 'ocr') {
    try {
      const { stdout } = await execFileAsync('tesseract', [filePath, 'stdout'], {
        timeout: 45_000,
        maxBuffer: 2 * 1024 * 1024,
        signal,
      });
      const text = stdout.trim();
      return text ? `OCR text from ${path.basename(filePath)}:\n${text.slice(0, 8_000)}` : '(OCR found no text)';
    } catch (e: any) {
      if (e?.name === 'AbortError' || signal?.aborted) return 'Stopped by user.';
      return `OCR error: ${e?.message ?? String(e)}`;
    }
  }

  // action === 'base64' (vision): auto-downscale large images via ffmpeg so
  // multi-megabyte phone photos work on the first try without extra turns.
  const MAX_BYTES = 480_000;
  let buf = await fs.promises.readFile(filePath);
  let mime = sniffImage(buf);
  if (!mime) return `Error: ${input.path} is not a recognized image file.`;

  if (buf.length > MAX_BYTES) {
    const tmp = path.join(os.tmpdir(), `tg-img-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.jpg`);
    try {
      await execFileAsync('ffmpeg', [
        '-y', '-i', filePath,
        '-vf', 'scale=min(1280\\,iw):-2',
        '-q:v', '5',
        tmp,
      ], { timeout: 15_000, signal });
      buf = await fs.promises.readFile(tmp);
      mime = 'image/jpeg';
    } catch {
      return `Error: image too large for vision (${(stat.size / 1024).toFixed(1)} KB > 480 KB) and auto-resize failed. Try action="ocr".`;
    } finally {
      await fs.promises.unlink(tmp).catch(() => {});
    }
  }

  return {
    text: `Image attached for vision: ${filePath} (${(buf.length / 1024).toFixed(1)} KB, ${mime}).`,
    images: [`data:${mime};base64,${buf.toString('base64')}`],
  };
}

export async function clipboardComputer(
  input: { action: 'copy' | 'paste'; text?: string },
  signal?: AbortSignal,
): Promise<string> {
  if (process.platform === 'linux' && process.env.WAYLAND_DISPLAY) {
    if (input.action === 'paste') {
      try {
        const { stdout } = await execFileAsync('wl-paste', ['--no-newline'], { timeout: 5_000, signal });
        return stdout ? `Clipboard:\n${stdout.slice(0, 8_000)}` : 'Clipboard is empty.';
      } catch (e: any) {
        if (e?.code !== 'ENOENT') {
          // Empty clipboard exits non-zero on wl-paste
          if (/No selection|Nothing is copied/i.test(String(e?.stderr ?? ''))) return 'Clipboard is empty.';
        }
      }
    } else if (input.action === 'copy') {
      if (typeof input.text !== 'string') return 'Error: text is required for copy.';
      try {
        await new Promise<void>((resolve, reject) => {
          const child = spawn('wl-copy', [], { stdio: ['pipe', 'ignore', 'pipe'] });
          child.on('error', reject);
          child.on('close', (code) => code === 0 ? resolve() : reject(new Error(`wl-copy exit ${code}`)));
          child.stdin.end(input.text);
        });
        return `Copied ${input.text.length} character(s) to clipboard.`;
      } catch { /* fall through to generic clipboardTool */ }
    }
  }
  return clipboardTool(input);
}

export async function notifyComputer(
  input: { title: string; message: string; urgency?: 'low' | 'normal' | 'critical' },
): Promise<string> {
  const title = String(input.title ?? 'Aura');
  const message = String(input.message ?? '');
  const urgency = ['low', 'normal', 'critical'].includes(String(input.urgency)) ? String(input.urgency) : 'normal';
  try {
    await execFileAsync('notify-send', [`--urgency=${urgency}`, '--app-name=Aura', '--', title, message], {
      timeout: 5_000,
    });
    return `Notification sent: "${title}" — ${message}`;
  } catch {
    return `[Notification] ${title}: ${message}`;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Multi-call batch executor — parallel read-only, sequential stateful/GUI
// ─────────────────────────────────────────────────────────────────────────────

const ALWAYS_PARALLEL_TOOLS = new Set([
  'read_file',
  'list_dir',
  'search_code',
  'search',
  'web_fetch',
  'image_read',
  'skills_list',
  'skill_view',
]);

/** True when a tool call has no side effects and can safely run concurrently
 *  with neighboring read-only calls in the same model turn. */
export function isParallelSafeCall(call: ToolCall): boolean {
  const name = call.name.toLowerCase();
  if (ALWAYS_PARALLEL_TOOLS.has(name)) return true;
  if (name === 'run' || name === 'shell' || name === 'bash') {
    const cmd = typeof call.input?.command === 'string' ? call.input.command : '';
    return !!cmd && !isCatastrophic(cmd) && isReadOnlyCommand(cmd);
  }
  return false;
}

export interface BatchToolCallbacks {
  cwd: string;
  signal: AbortSignal;
  /** Ask the user for confirmation when required. Returns true if approved. */
  approve: (label: string, summary: string) => Promise<boolean>;
  /** Send a local file/photo to Telegram. */
  sendFile: (resolvedPath: string, caption?: string) => Promise<void>;
  /** Capture a webcam snapshot and send it to Telegram. */
  captureAndSendCam: (device?: string) => Promise<void>;
  /** Optional log hook for provenance/diagnostics. */
  log?: (line: string) => void;
}

export interface BatchExecutionOutcome {
  results: ToolResult[];
  executedVerbs: string[];
  executedCalls: string[];
  aborted: boolean;
}

/**
 * Execute EVERY tool call from a model turn, preserving exact `results` order.
 *
 * Consecutive parallel-safe calls run concurrently via `Promise.all` (cutting
 * multi-file / multi-check turns to the latency of the slowest single call),
 * while stateful/mutating/GUI calls (`computer`, `edit_file`, `write_file`,
 * mutating `run`, `send`, `cam`, …) run strictly in emitted order so sequences
 * like `computer(click) -> computer(type) -> computer(key)` stay deterministic.
 */
export async function executeToolBatch(
  calls: readonly ToolCall[],
  cb: BatchToolCallbacks,
): Promise<BatchExecutionOutcome> {
  const results: ToolResult[] = new Array(calls.length);
  const executedVerbs: string[] = [];
  const executedCalls: string[] = [];
  let aborted = false;

  const runOne = async (call: ToolCall): Promise<{
    result: ToolResult;
    verb?: string;
    provenance?: string;
  }> => {
    if (cb.signal.aborted) {
      return {
        result: { id: call.id, name: call.name, content: 'Stopped by user.', isError: true },
      };
    }

    const name = call.name.toLowerCase();
    const input = guardSkillInput(call.name, call.input ?? {});

    try {
      // ── Shell (`run` / aliases) ─────────────────────────────────────────
      if (name === 'run' || name === 'shell' || name === 'bash') {
        const cmd = String(input.command ?? input.cmd ?? '').trim();
        if (!cmd) return { result: { id: call.id, name: call.name, content: 'Error: command is required.', isError: true } };
        cb.log?.(`agent RUN: ${cmd}`);
        if (isCatastrophic(cmd)) {
          return { result: { id: call.id, name: call.name, content: 'BLOCKED: refused as catastrophic. Do not retry this command.', isError: true } };
        }
        if (!isReadOnlyCommand(cmd)) {
          const ok = await cb.approve('this command', cmd);
          if (!ok || cb.signal.aborted) {
            return { result: { id: call.id, name: call.name, content: cb.signal.aborted ? 'Stopped by user.' : 'DENIED by user (not approved).', isError: true } };
          }
        }
        const r = await execShellAsync(cmd, {
          cwd: typeof input.cwd === 'string' ? input.cwd : cb.cwd,
          timeoutMs: typeof input.timeout_ms === 'number' ? input.timeout_ms : DEFAULT_SHELL_TIMEOUT_MS,
          signal: cb.signal,
        });
        return {
          result: { id: call.id, name: call.name, content: formatExecResult(r, TELEGRAM_SHELL_MAX_CHARS), isError: r.code !== 0 },
          verb: 'RUN',
          provenance: `RUN: ${cmd}`,
        };
      }

      // ── Filesystem & code tools ─────────────────────────────────────────
      if (name === 'read_file') {
        const p = String(input.path ?? '');
        cb.log?.(`agent READ: ${p}`);
        const out = await readFileComputer({
          path: p,
          start_line: typeof input.start_line === 'number' ? input.start_line : undefined,
          end_line: typeof input.end_line === 'number' ? input.end_line : undefined,
        }, cb.cwd);
        return { result: { id: call.id, name: call.name, content: out }, verb: 'READ', provenance: `READ: ${p}` };
      }

      if (name === 'edit_file') {
        const p = String(input.path ?? '');
        cb.log?.(`agent EDIT: ${p}`);
        const ok = await cb.approve('editing this file', p);
        if (!ok || cb.signal.aborted) {
          return { result: { id: call.id, name: call.name, content: cb.signal.aborted ? 'Stopped by user.' : 'DENIED by user.', isError: true } };
        }
        const out = await editFileComputer({
          path: p,
          find: String(input.find ?? ''),
          replace: String(input.replace ?? ''),
        }, cb.cwd);
        return { result: { id: call.id, name: call.name, content: out }, verb: 'EDIT', provenance: `EDIT: ${p}` };
      }

      if (name === 'write_file') {
        const p = String(input.path ?? '');
        cb.log?.(`agent WRITE: ${p}`);
        const ok = await cb.approve('writing this file', p);
        if (!ok || cb.signal.aborted) {
          return { result: { id: call.id, name: call.name, content: cb.signal.aborted ? 'Stopped by user.' : 'DENIED by user.', isError: true } };
        }
        const out = await writeFileComputer({ path: p, content: String(input.content ?? '') }, cb.cwd);
        return { result: { id: call.id, name: call.name, content: out }, verb: 'WRITE', provenance: `WRITE: ${p}` };
      }

      if (name === 'list_dir') {
        const p = typeof input.path === 'string' ? input.path : '.';
        cb.log?.(`agent LS: ${p}`);
        const out = await listDirComputer({
          path: p,
          recursive: input.recursive === true,
          depth: typeof input.depth === 'number' ? input.depth : undefined,
        }, cb.cwd);
        return { result: { id: call.id, name: call.name, content: out }, verb: 'LS', provenance: `LS: ${p}` };
      }

      if (name === 'search_code') {
        const pat = String(input.pattern ?? '');
        cb.log?.(`agent SEARCH_CODE: ${pat}`);
        const out = await searchCodeComputer({
          pattern: pat,
          path: typeof input.path === 'string' ? input.path : undefined,
          file_glob: typeof input.file_glob === 'string' ? input.file_glob : undefined,
          literal: input.literal === true,
          case_sensitive: input.case_sensitive === true,
          max_results: typeof input.max_results === 'number' ? input.max_results : undefined,
        }, cb.cwd, cb.signal);
        return { result: { id: call.id, name: call.name, content: out }, verb: 'SEARCH_CODE', provenance: `SEARCH_CODE: ${pat}` };
      }

      // ── Desktop GUI computer use ────────────────────────────────────────
      if (name === 'computer') {
        const act = String(input.action ?? '');
        cb.log?.(`agent COMPUTER: ${act}`);
        const readOnlyGui = act === 'screenshot' || act === 'accessibility_tree' || act === 'remember';
        if (!readOnlyGui) {
          const summary = `computer ${act}${input.x !== undefined ? ` (${input.x},${input.y})` : ''}${input.text ? ` "${String(input.text).slice(0, 40)}"` : ''}${input.combo ? ` ${input.combo}` : ''}`;
          const ok = await cb.approve('desktop control action', summary);
          if (!ok || cb.signal.aborted) {
            return { result: { id: call.id, name: call.name, content: cb.signal.aborted ? 'Stopped by user.' : 'DENIED by user.', isError: true } };
          }
        }
        const out = await computerTool(input as unknown as ComputerInput);
        if (typeof out === 'string') {
          return {
            result: { id: call.id, name: call.name, content: out, isError: out.startsWith('Error:') },
            verb: 'COMPUTER',
            provenance: `COMPUTER: ${act}`,
          };
        }
        return {
          result: { id: call.id, name: call.name, content: out.text, images: out.images },
          verb: 'COMPUTER',
          provenance: `COMPUTER: ${act}`,
        };
      }

      // ── Vision / OCR image reading ──────────────────────────────────────
      if (name === 'image_read') {
        const p = String(input.path ?? '');
        const act = (typeof input.action === 'string' ? input.action : 'base64') as 'info' | 'ocr' | 'base64';
        cb.log?.(`agent IMAGE_READ (${act}): ${p}`);
        const out = await imageReadComputer({ path: p, action: act }, cb.cwd, cb.signal);
        if (typeof out === 'string') {
          return { result: { id: call.id, name: call.name, content: out }, verb: 'IMAGE_READ', provenance: `IMAGE_READ: ${p}` };
        }
        return {
          result: { id: call.id, name: call.name, content: out.text, images: out.images },
          verb: 'IMAGE_READ',
          provenance: `IMAGE_READ: ${p}`,
        };
      }

      // ── Telegram file delivery & webcam ─────────────────────────────────
      if (name === 'send' || name === 'send_file' || name === 'sendfile') {
        const raw = String(input.path ?? input.file ?? '').trim();
        const resolved = resolveComputerPath(raw, cb.cwd);
        cb.log?.(`agent SEND: ${resolved}`);
        if (isSecretPath(resolved)) {
          return { result: { id: call.id, name: call.name, content: `🔒 ${raw} holds credentials; not sent over Telegram.`, isError: true } };
        }
        if (!fs.existsSync(resolved)) {
          return { result: { id: call.id, name: call.name, content: `File not found: ${raw}`, isError: true } };
        }
        await cb.sendFile(resolved, typeof input.caption === 'string' ? input.caption : undefined);
        return {
          result: { id: call.id, name: call.name, content: `Sent ${path.basename(resolved)} to the user.` },
          verb: 'SEND',
          provenance: `SEND: ${path.basename(resolved)}`,
        };
      }

      if (name === 'cam' || name === 'webcam' || name === 'camera') {
        const dev = typeof input.device === 'string' && input.device.trim() ? input.device.trim() : undefined;
        cb.log?.(`agent CAM: ${dev ?? 'default'}`);
        await cb.captureAndSendCam(dev);
        return {
          result: { id: call.id, name: call.name, content: 'Captured a webcam snapshot and sent it to the user.' },
          verb: 'CAM',
          provenance: `CAM: ${dev ?? 'default'}`,
        };
      }

      // ── Web search & fetch ──────────────────────────────────────────────
      if (name === 'search' || name === 'web_search' || name === 'websearch') {
        const q = String(input.query ?? input.input ?? '').trim();
        cb.log?.(`agent SEARCH: ${q}`);
        const maxResults = typeof input.max_results === 'number' ? input.max_results : 6;
        const out = await webSearch({ query: q, max_results: maxResults });
        return { result: { id: call.id, name: call.name, content: out.slice(0, TELEGRAM_SHELL_MAX_CHARS) }, verb: 'SEARCH', provenance: `SEARCH: ${q}` };
      }

      if (name === 'web_fetch') {
        const u = String(input.url ?? '').trim();
        cb.log?.(`agent FETCH: ${u}`);
        const out = await webFetch({
          url: u,
          method: input.method as any,
          headers: input.headers as Record<string, string> | undefined,
          body: typeof input.body === 'string' ? input.body : undefined,
          max_chars: Math.min(typeof input.max_chars === 'number' ? input.max_chars : 12_000, 20_000),
          timeout_ms: typeof input.timeout_ms === 'number' ? input.timeout_ms : 15_000,
        });
        return { result: { id: call.id, name: call.name, content: out }, verb: 'FETCH', provenance: `FETCH: ${u}` };
      }

      // ── Clipboard & desktop notifications ───────────────────────────────
      if (name === 'clipboard') {
        const act = String(input.action ?? 'paste') as 'copy' | 'paste';
        cb.log?.(`agent CLIPBOARD: ${act}`);
        const out = await clipboardComputer({ action: act, text: typeof input.text === 'string' ? input.text : undefined }, cb.signal);
        return { result: { id: call.id, name: call.name, content: out }, verb: 'CLIPBOARD', provenance: `CLIPBOARD: ${act}` };
      }

      if (name === 'notify') {
        cb.log?.(`agent NOTIFY: ${String(input.title ?? '')}`);
        const out = await notifyComputer({
          title: String(input.title ?? 'Aura'),
          message: String(input.message ?? ''),
          urgency: input.urgency as any,
        });
        return { result: { id: call.id, name: call.name, content: out }, verb: 'NOTIFY', provenance: `NOTIFY: ${String(input.title ?? '')}` };
      }

      // ── Skills ──────────────────────────────────────────────────────────
      if (SKILL_DEFINITIONS.some(t => t.name === call.name)) {
        const out = await runTelegramSkill(call, cb.cwd, (summary) => cb.approve('this skill change', summary));
        return { result: { id: call.id, name: call.name, content: out }, verb: 'SKILL', provenance: `SKILL: ${call.name}` };
      }

      return {
        result: { id: call.id, name: call.name, content: `Error: unknown tool "${call.name}".`, isError: true },
      };
    } catch (e: any) {
      return {
        result: { id: call.id, name: call.name, content: `Action failed: ${e?.message || String(e)}`, isError: true },
      };
    }
  };

  let i = 0;
  while (i < calls.length) {
    if (cb.signal.aborted) {
      aborted = true;
      for (let k = i; k < calls.length; k++) {
        results[k] = { id: calls[k].id, name: calls[k].name, content: 'Stopped by user.', isError: true };
      }
      break;
    }

    if (isParallelSafeCall(calls[i])) {
      // Collect consecutive parallel-safe calls and run them together.
      const start = i;
      while (i < calls.length && isParallelSafeCall(calls[i])) i++;
      const batch = calls.slice(start, i);
      const settled = await Promise.all(batch.map(runOne));
      for (let j = 0; j < settled.length; j++) {
        results[start + j] = settled[j].result;
        if (settled[j].verb) executedVerbs.push(settled[j].verb!);
        if (settled[j].provenance) executedCalls.push(settled[j].provenance!);
      }
    } else {
      const one = await runOne(calls[i]);
      results[i] = one.result;
      if (one.verb) executedVerbs.push(one.verb);
      if (one.provenance) executedCalls.push(one.provenance);
      i++;
    }
  }

  if (cb.signal.aborted) aborted = true;
  return { results, executedVerbs, executedCalls, aborted };
}
