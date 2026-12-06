import * as path from 'path';

/**
 * Pure formatting helpers for condensing Aura's in-progress chain of thought
 * and tool-call bursts into a calm, scannable activity feed.
 *
 * Used by both `createTuiDisplay()` and `createTerminalDisplay()` in compact
 * (default) mode. Verbose mode (`/verbose` or `--verbose`) bypasses batching
 * and prints every tool call and full streamed narration.
 */

export interface CompactToolEntry {
  name: string;
  detail: string;
  elapsedMs: number;
  /** File path when the tool mutates a known path (edit_file, write_file). */
  filePath?: string;
}

const MUTATING_FILE_TOOLS = new Set(['edit_file', 'write_file']);

/**
 * Condense a multi-sentence/multi-line intermediate thought into a single
 * short phrase suitable for one dimmed terminal line.
 *
 * Strips `<think>` tags, markdown prefixes, code fences, and extra whitespace;
 * keeps only the first sentence or clause, clamped at a word boundary.
 */
export function condenseThought(raw: string, maxChars = 84): string {
  if (!raw) return '';
  let text = raw
    // Drop fenced code blocks outright — they never belong in a 1-line thought.
    .replace(/```[\s\S]*?```/g, ' ')
    // Unwrap <think> / <thinking> tags if any leaked into text.
    .replace(/<\/?think(?:ing)?>/gi, ' ')
    .trim();

  if (!text) return '';

  // Take the first non-empty line, stripping markdown heading/quote/bullet markers.
  const firstLine = text
    .split(/\r?\n/)
    .map(l => l.replace(/^\s*(?:#{1,6}\s+|[-*•>]\s+|\d+\.\s+)/, '').trim())
    .find(l => l.length > 0) ?? '';

  if (!firstLine) return '';

  // Strip inline markdown emphasis/backticks and collapse whitespace.
  let clean = firstLine
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();

  if (!clean) return '';

  // Keep only the first sentence if there are multiple sentences.
  const sentEnd = clean.search(/[.!?](?:\s|$)/);
  if (sentEnd >= 12) {
    clean = clean.slice(0, sentEnd + 1).trim();
  }

  // Drop trailing colon ("Let me check the files:") when we keep it short.
  clean = clean.replace(/:\s*$/, '').trim();

  if (clean.length <= maxChars) return clean;

  // Clamp cleanly at a word boundary when possible.
  const cut = clean.slice(0, Math.max(1, maxChars - 1));
  const lastSpace = cut.lastIndexOf(' ');
  const trimmed = lastSpace >= Math.floor(maxChars * 0.55) ? cut.slice(0, lastSpace) : cut;
  return `${trimmed.replace(/[,;:\s]+$/, '')}…`;
}

/** Shorten a path to its last 2 segments when it exceeds `maxChars`. */
export function shortenPath(p: string, maxChars = 40): string {
  const clean = p.trim();
  if (clean.length <= maxChars) return clean;
  const parts = clean.replace(/\\/g, '/').split('/').filter(Boolean);
  if (parts.length <= 1) return truncateSingleLine(clean, maxChars);
  const tail2 = parts.slice(-2).join('/');
  if (tail2.length + 2 <= maxChars) return `…/${tail2}`;
  const tail1 = parts[parts.length - 1]!;
  return truncateSingleLine(tail1, maxChars);
}

/** Collapse whitespace/newlines to single spaces and clamp to `maxChars`. */
export function truncateSingleLine(text: string, maxChars: number): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  if (oneLine.length <= maxChars) return oneLine;
  return `${oneLine.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

/**
 * Compact single-line description of a tool's input arguments.
 * Guarantees no newlines and length <= `maxChars`.
 */
export function compactToolDetail(
  name: string,
  input: Record<string, unknown>,
  maxChars = 48,
): string {
  switch (name) {
    case 'read_file': {
      const p = String(input.path ?? '');
      const range = input.start_line ? `:${input.start_line}-${input.end_line ?? '?'}` : '';
      return `${shortenPath(p, Math.max(12, maxChars - range.length))}${range}`;
    }
    case 'list_dir': {
      const p = String(input.path ?? '.');
      const rec = input.recursive ? ' (rec)' : '';
      return `${shortenPath(p, Math.max(12, maxChars - rec.length))}${rec}`;
    }
    case 'edit_file':
    case 'write_file':
      return shortenPath(String(input.path ?? ''), maxChars);
    case 'search_code': {
      const pat = `"${String(input.pattern ?? '')}"`;
      const where = input.path ? ` in ${shortenPath(String(input.path), 18)}` : '';
      return truncateSingleLine(`${pat}${where}`, maxChars);
    }
    case 'run_shell':
      return truncateSingleLine(String(input.command ?? ''), maxChars);
    case 'run_tests':
      return truncateSingleLine(input.file_or_pattern ? String(input.file_or_pattern) : 'all tests', maxChars);
    case 'git_diff':
      return input.path ? shortenPath(String(input.path), maxChars) : 'all files';
    case 'git_status':
      return '';
    default: {
      // Pick the first short string value if present, else compact JSON.
      for (const key of ['path', 'query', 'url', 'command', 'pattern', 'task', 'name']) {
        if (typeof input[key] === 'string' && (input[key] as string).trim()) {
          return truncateSingleLine(input[key] as string, maxChars);
        }
      }
      const raw = JSON.stringify(input);
      return raw === '{}' ? '' : truncateSingleLine(raw, maxChars);
    }
  }
}

/** Extract a concise single-line error reason from a tool error string. */
export function compactErrorSnippet(result: string, maxChars = 96): string {
  const firstLine = result
    .split(/\r?\n/)
    .map(l => l.trim())
    .find(l => l.length > 0) ?? result.trim();
  const stripped = firstLine.replace(/^(?:Tool error|Error)\s*:\s*/i, '').trim();
  return truncateSingleLine(stripped || firstLine, maxChars);
}

/** Format milliseconds compactly: `42ms` under 1s, `1.4s` at/above 1s. */
export function formatElapsed(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '0ms';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

/**
 * Format a completed burst of 1 or more successful tool calls into ONE
 * compact line (without leading check icon or ANSI colors).
 *
 * - Single tool: `run_shell  git status  (84ms)`
 * - Multiple tools: `4 steps · read_file ×2, search_code, edit_file (tui.ts)  (0.4s)`
 */
export function formatToolBatch(entries: CompactToolEntry[]): string {
  if (entries.length === 0) return '';

  const totalMs = entries.reduce((sum, e) => sum + Math.max(0, e.elapsedMs), 0);
  const time = `(${formatElapsed(totalMs)})`;

  if (entries.length === 1) {
    const e = entries[0]!;
    return e.detail ? `${e.name}  ${e.detail}  ${time}` : `${e.name}  ${time}`;
  }

  // Group by tool name in order of first appearance, preserving edited file basenames.
  interface Group {
    name: string;
    count: number;
    files: string[];
  }
  const order: Group[] = [];
  const byName = new Map<string, Group>();

  for (const e of entries) {
    let g = byName.get(e.name);
    if (!g) {
      g = { name: e.name, count: 0, files: [] };
      byName.set(e.name, g);
      order.push(g);
    }
    g.count++;
    if (MUTATING_FILE_TOOLS.has(e.name) && e.filePath) {
      const base = path.basename(e.filePath.replace(/\\/g, '/'));
      if (base && !g.files.includes(base)) g.files.push(base);
    }
  }

  const parts = order.map(g => {
    const countStr = g.count > 1 ? ` ×${g.count}` : '';
    if (g.files.length > 0) {
      const shown = g.files.slice(0, 3).join(', ');
      const extra = g.files.length > 3 ? ` +${g.files.length - 3}` : '';
      return `${g.name}${countStr} (${shown}${extra})`;
    }
    return `${g.name}${countStr}`;
  });

  return `${entries.length} steps · ${parts.join(', ')}  ${time}`;
}
