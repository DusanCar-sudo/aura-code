// ─────────────────────────────────────────────────────────────────────────────
// list_dir
// ─────────────────────────────────────────────────────────────────────────────
import * as fs from 'fs';
import * as path from 'path';
import { execSync, execFileSync } from 'child_process';
import { IGNORE_PATTERNS } from '../config/defaults.js';
import { resolveToolPath, PathJailError } from '../safety/path-jail.js';
import { rtkWrap } from '../util/rtk.js';

export interface ListDirInput { path: string; recursive: boolean; depth: number }

export function listDir(input: ListDirInput, cwd: string): string {
  let dirPath: string;
  try { dirPath = resolveToolPath(cwd, input.path ?? '.'); }
  catch (e) { if (e instanceof PathJailError) return `Error: ${e.message}`; throw e; }
  if (!fs.existsSync(dirPath)) return `Error: Directory not found: ${input.path}`;

  const lines: string[] = [];
  function walk(dir: string, prefix: string, currentDepth: number) {
    if (currentDepth > input.depth) return;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
    catch { return; }

    const filtered = entries.filter(e => !IGNORE_PATTERNS.some(p => e.name.startsWith('.') ? p === '.git' && e.name === '.git' : e.name === p || e.name.endsWith(p.replace('*', ''))));
    filtered.sort((a, b) => {
      if (a.isDirectory() && !b.isDirectory()) return -1;
      if (!a.isDirectory() && b.isDirectory()) return 1;
      return a.name.localeCompare(b.name);
    });

    for (let i = 0; i < filtered.length; i++) {
      const e = filtered[i];
      const isLast = i === filtered.length - 1;
      const connector = isLast ? '└── ' : '├── ';
      const childPrefix = isLast ? prefix + '    ' : prefix + '│   ';
      lines.push(`${prefix}${connector}${e.name}${e.isDirectory() ? '/' : ''}`);
      if (e.isDirectory() && input.recursive) walk(path.join(dir, e.name), childPrefix, currentDepth + 1);
    }
  }

  const rel = path.relative(cwd, dirPath) || '.';
  lines.push(rel + '/');
  walk(dirPath, '', 1);

  if (lines.length > 200) {
    return lines.slice(0, 200).join('\n') + `\n\n... (${lines.length - 200} more entries — use a more specific path)`;
  }
  return lines.join('\n');
}

// ─────────────────────────────────────────────────────────────────────────────
// write_file
// ─────────────────────────────────────────────────────────────────────────────

export interface WriteFileInput { path: string; content: string }

/**
 * Sampling degeneration detector: a model that falls into a repetition loop
 * emits a line with one token repeated many times (e.g. "exit ${X:-9}" x24).
 * Catching it HERE fails the call in one round trip with corrective guidance,
 * instead of writing a broken file (or running a broken heredoc) and burning
 * several full retries before the model notices.
 */
export function detectDegenerate(text: string): string | null {
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.length > 500) {
      const counts = new Map<string, number>();
      for (const tok of line.split(/\s+/)) {
        if (tok.length < 4) continue; // punctuation-only, brackets, etc.
        const n = (counts.get(tok) ?? 0) + 1;
        counts.set(tok, n);
        if (n >= 8) return `line ${i + 1}: token ${JSON.stringify(tok)} repeated ${n}x`;
      }
    }
    // Same non-trivial line repeated back to back (loop without growth).
    if (i >= 4 && line.trim().length > 10 &&
        line === lines[i - 1] && line === lines[i - 2] && line === lines[i - 3] && line === lines[i - 4]) {
      return `line ${i + 1}: identical line repeated 5+ times`;
    }
  }
  return null;
}

const DEGENERATE_ADVICE =
  'The content looks corrupted by a generation repetition loop and was NOT written/executed. ' +
  'Do NOT retry the same large payload. Rewrite in small chunks instead: ' +
  'append ≤20 lines per run_shell heredoc call (cat >> file), then verify with bash -n.';

export function writeFile(input: WriteFileInput, cwd: string): string {
  let filePath: string;
  try { filePath = resolveToolPath(cwd, input.path); }
  catch (e) { if (e instanceof PathJailError) return `Error: ${e.message}`; throw e; }
  const degenerate = detectDegenerate(input.content);
  if (degenerate) return `Error: corrupted write (${degenerate}). ${DEGENERATE_ADVICE}`;
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const existed = fs.existsSync(filePath);
  fs.writeFileSync(filePath, input.content, 'utf8');
  const lines = input.content.split('\n').length;
  return `✓ ${existed ? 'Overwrote' : 'Created'} ${input.path} (${lines} lines)`;
}

// ─────────────────────────────────────────────────────────────────────────────
// search_code
// ─────────────────────────────────────────────────────────────────────────────

export interface SearchCodeInput {
  pattern: string;
  path?: string;
  file_glob?: string;
  literal: boolean;
  case_sensitive: boolean;
  max_results: number;
}

export function searchCode(input: SearchCodeInput, cwd: string): string {
  let searchDir: string;
  try { searchDir = resolveToolPath(cwd, input.path ?? '.'); }
  catch (e) { if (e instanceof PathJailError) return `Error: ${e.message}`; throw e; }

  // Try ripgrep first (much faster), fall back to grep
  const hasRg = (() => { try { execSync('which rg', { stdio: 'pipe' }); return true; } catch { return false; } })();

  let cmd: string;
  const flagsRg: string[] = ['-n', '--no-heading', `--max-count=1`];
  const flagsGrep: string[] = ['-rn'];

  if (!input.case_sensitive) hasRg ? flagsRg.push('-i') : flagsGrep.push('-i');
  if (input.literal) hasRg ? flagsRg.push('-F') : flagsGrep.push('-F');
  if (input.file_glob) hasRg ? flagsRg.push(`--glob=${input.file_glob}`) : flagsGrep.push(`--include=${JSON.stringify(input.file_glob)}`);

  try {
    if (hasRg) {
      cmd = `rg ${flagsRg.join(' ')} ${JSON.stringify(input.pattern)} ${JSON.stringify(searchDir)}`;
    } else {
      cmd = `grep ${flagsGrep.join(' ')} ${JSON.stringify(input.pattern)} ${JSON.stringify(searchDir)}`;
    }
    const result = execSync(cmd, { encoding: 'utf8', maxBuffer: 2 * 1024 * 1024 });
    const allLines = result.trim().split('\n').filter(Boolean);
    const lines = allLines.slice(0, input.max_results);
    if (lines.length === 0) return `No results for "${input.pattern}"`;
    // Make paths relative. Clip each matched line: a match inside a minified
    // file (one 1.2 MB line in graphify-out/dashboard.html) once dumped ~340k
    // tokens into history in a single tool result and poisoned the context
    // for the rest of the session.
    const MAX_LINE_CHARS = 500;
    const clipped = lines.map(l => {
      const rel = l.replace(searchDir + '/', '').replace(searchDir + path.sep, '');
      return rel.length > MAX_LINE_CHARS ? rel.slice(0, MAX_LINE_CHARS) + ' …[line clipped]' : rel;
    });
    // Total-budget guard on top of the per-line one: 50 matches at up to 500
    // chars each is ~25 KB of context for a tool whose only job is to point at
    // the right lines — the model re-reads the interesting files in ranges.
    const MAX_TOTAL_CHARS = 12_000;
    const kept: string[] = [];
    let used = 0;
    for (const l of clipped) {
      if (kept.length > 0 && used + l.length > MAX_TOTAL_CHARS) break;
      kept.push(l);
      used += l.length;
    }
    const reasons: string[] = [];
    if (allLines.length > lines.length) reasons.push(`showing first ${lines.length} of ${allLines.length} matches`);
    const cutByBudget = lines.length - kept.length;
    if (cutByBudget > 0) reasons.push(`${cutByBudget} more cut at the ${MAX_TOTAL_CHARS / 1000}K-char cap — narrow the pattern or glob`);
    const note = reasons.length > 0 ? ` (${reasons.join('; ')})` : '';
    return `Found ${allLines.length} result${allLines.length > 1 ? 's' : ''} for "${input.pattern}"${note}:\n\n${kept.join('\n')}`;
  } catch (e: unknown) {
    // Exit code 1 from grep/rg means no results
    if (typeof e === 'object' && e !== null && 'status' in e && (e as { status: number }).status === 1) {
      return `No results for "${input.pattern}"`;
    }
    return `Search error: ${String(e)}`;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// run_shell
// ─────────────────────────────────────────────────────────────────────────────

export interface RunShellInput { command: string; cwd?: string; timeout?: number }

function truncateOutput(output: string, isError: boolean): string {
  const MAX_LEN = isError ? 4000 : 2000;
  if (!output || output.length <= MAX_LEN) return output;
  const head = 500;
  const tail = isError ? 3000 : 1000;
  const truncated = output.length - head - tail;
  return `${output.slice(0, head)}\n\n... [ TRUNCATED ${truncated} BYTES ] ...\n\n${output.slice(-tail)}`;
}

export function runShell(input: RunShellInput, projectCwd: string): string {
  let workDir: string;
  try { workDir = input.cwd ? resolveToolPath(projectCwd, input.cwd) : projectCwd; }
  catch (e) { if (e instanceof PathJailError) return `Error: ${e.message}`; throw e; }
  const timeout = input.timeout ?? 30_000;

  const degenerate = detectDegenerate(input.command);
  if (degenerate) return `Error: corrupted command (${degenerate}). ${DEGENERATE_ADVICE}`;

  try {
    // Through RTK when it's installed — its compressed output is what keeps a
    // long session's context from filling with raw terminal noise.
    const result = execSync(rtkWrap(input.command), {
      cwd: workDir,
      encoding: 'utf8',
      timeout,
      maxBuffer: 2 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const output = result.trim() || '(command completed with no output)';
    return truncateOutput(output, false);
  } catch (e: unknown) {
    const err = e as { stdout?: string; stderr?: string; message: string; killed?: boolean; signal?: string };
    if (err.killed) return `Error: Command timed out after ${timeout}ms`;
    if (/ETIMEDOUT|timeout|timed out/i.test(err.message)) return `Error: Command timed out after ${timeout}ms`;
    const outStdout = truncateOutput(err.stdout?.trim() || '', true);
    const outStderr = truncateOutput(err.stderr?.trim() || '', true);
    const out = [outStdout, outStderr].filter(Boolean).join('\n');
    return out || `Error: ${err.message}`;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// run_tests
// ─────────────────────────────────────────────────────────────────────────────

export interface RunTestsInput { file_or_pattern?: string }

export function runTests(input: RunTestsInput, cwd: string): string {
  // Detect test framework
  let testCmd = detectTestCommand(cwd, input.file_or_pattern);
  return runShell({ command: testCmd, timeout: 60_000 }, cwd);
}

function detectTestCommand(cwd: string, fileOrPattern?: string): string {
  const pkg = path.join(cwd, 'package.json');
  if (fs.existsSync(pkg)) {
    const p = JSON.parse(fs.readFileSync(pkg, 'utf8'));
    const scripts = p.scripts ?? {};
    const deps = { ...(p.dependencies ?? {}), ...(p.devDependencies ?? {}) };
    const pat = fileOrPattern ? ` ${JSON.stringify(fileOrPattern)}` : '';
    if (deps.vitest || scripts.test?.includes('vitest')) return `npx vitest run${pat}`;
    if (deps.jest || scripts.test?.includes('jest')) return `npx jest${pat}`;
    if (scripts.test) return `npm test${fileOrPattern ? ` -- ${fileOrPattern}` : ''}`;
  }
  if (fs.existsSync(path.join(cwd, 'pytest.ini')) || fs.existsSync(path.join(cwd, 'setup.py'))) {
    return `python -m pytest${fileOrPattern ? ` ${fileOrPattern}` : ''} -v`;
  }
  if (fs.existsSync(path.join(cwd, 'go.mod'))) {
    return `go test${fileOrPattern ? ` ${fileOrPattern}` : ' ./...'}`;
  }
  if (fs.existsSync(path.join(cwd, 'Cargo.toml'))) {
    return `cargo test${fileOrPattern ? ` ${fileOrPattern}` : ''}`;
  }
  return 'npm test';
}

// ─────────────────────────────────────────────────────────────────────────────
// git tools
// ─────────────────────────────────────────────────────────────────────────────

export function gitStatus(cwd: string): string {
  try {
    const status = execSync(rtkWrap('git status --short'), { cwd, encoding: 'utf8' }).trim();
    const log    = execSync(rtkWrap('git log --oneline -5'), { cwd, encoding: 'utf8' }).trim();
    const branch = execSync(rtkWrap('git branch --show-current'), { cwd, encoding: 'utf8' }).trim();
    return [
      `Branch: ${branch}`,
      '',
      status ? `Changed files:\n${status}` : 'Working tree clean',
      '',
      `Recent commits:\n${log}`,
    ].join('\n');
  } catch { return 'Not a git repository (or git not installed)'; }
}

export interface GitDiffInput { path?: string; staged: boolean }

export function gitDiff(input: GitDiffInput, cwd: string): string {
  try {
    const staged = input.staged ? '--staged ' : '';
    const file   = input.path ? `-- ${JSON.stringify(input.path)}` : '';
    const diff   = execSync(rtkWrap(`git diff ${staged}${file}`), { cwd, encoding: 'utf8' });
    const text = diff.trim();
    if (!text) return `No ${input.staged ? 'staged ' : ''}changes${input.path ? ` in ${input.path}` : ''}`;
    // A whole-tree diff runs to hundreds of KB. Cap it here with a head + tail
    // window: the loop's own cap would keep only the head, silently dropping
    // every hunk near the bottom of the diff the model had not read yet.
    const MAX_DIFF_CHARS = 20_000;
    const TAIL_CHARS = 8_000;
    if (text.length > MAX_DIFF_CHARS) {
      const head = text.slice(0, MAX_DIFF_CHARS - TAIL_CHARS);
      const tail = text.slice(-TAIL_CHARS);
      return `${head}\n\n... [truncated: ${(text.length - MAX_DIFF_CHARS).toLocaleString()} chars omitted — diff a file or directory in smaller pieces] ...\n\n${tail}`;
    }
    return text;
  } catch (e) { return `Git error: ${String(e).slice(0, 2000)}`; }
}
