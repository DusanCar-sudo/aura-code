import chalk from 'chalk';
import type { ExecutionPlan, PlanStep } from '../orchestration/types.js';
import { formatContextBar as formatContextBarFromHealth, formatContextDashboard } from './context-health.js';
import { TEXT_HEX, TEXT_DIM_HEX, FAINT_HEX, TERRACOTTA_HEX, gradient, CHROME, ERR, OK, WARN } from './diamond.js';
import { tokenHex } from './diamond.js';
import {
  condenseThought,
  compactToolDetail,
  compactErrorSnippet,
  formatToolBatch,
  type CompactToolEntry,
} from './activity.js';

export interface DisplayOptions {
  /** When true, show every tool call, result preview, and full streamed narration. */
  verbose?: boolean;
}

// The Display interface — used by the loop, easy to swap (web UI later)
export interface Display {
  agentThinking(): void;
  streamText(text: string): void;
  streamEnd(): void;
  /** Emit a condensed intermediate chain-of-thought line (used in compact mode before tool calls). */
  thought?(text: string): void;
  /** Update the live in-place thinking status with a short preview while text streams. */
  streamThought?(text: string): void;
  /** Toggle verbose output (full tool calls, results, and uncondensed thoughts). */
  setVerbose?(on: boolean): void;
  /** Whether verbose output is currently enabled. */
  isVerbose?(): boolean;
  toolStart(name: string, id: string): void;
  toolCall(name: string, input: Record<string, unknown>): void;
  toolResult(name: string, result: string, elapsedMs: number): void;
  toolBlocked(name: string, reason: string): void;
  warning(msg: string): void;
  success(msg: string): void;
  error(msg: string): void;
  header(title: string, subtitle?: string): void;
  summary(text: string, turns: number, toolCount: number): void;
  /** Renders the full execution plan before running it. */
  showPlan(plan: ExecutionPlan): void;
  /** Emitted when a specialist step begins executing. */
  stepStarted(step: PlanStep): void;
  /** Emitted when a specialist step finishes (success or failure). */
  stepCompleted(step: PlanStep, result: string): void;
  /** Provider is backing off before a retry. */
  retry?(info: { provider: string; attempt: number; delayMs: number; reason: string }): void;
  /** Switched from one provider to a fallback. */
  failover?(info: { from: string; to: string; reason: string }): void;
  /** Circuit breaker for a provider opened or closed. */
  circuit?(info: { provider: string; state: 'closed' | 'open' | 'half-open' }): void;
  /** One-line context health bar — shown before each LLM call. */
  contextBar?(health: import('./context-health.js').ContextHealth): void;
  /** Full context dashboard — shown on /context command. */
  contextDashboard?(health: import('./context-health.js').ContextHealth): void;
  /** Compaction event — replaces the current generic warning. */
  compactionEvent?(info: { beforeTokens: number; afterTokens: number; generation: number; threshold: number }): void;
  /** Mid-run steering was folded into the running task. See agent/steering.ts. */
  steering?(messages: string[]): void;
  /** The agent produced a previewable artifact (HTML, SVG, Markdown). */
  artifact?(a: { id: string; name: string; content: string; contentType: string }): void;
  /** A sub-agent was spawned via spawn_task — the surface announces it. */
  subagentSpawned?(info: { model: string; task: string; readonly: boolean }): void;
  /** Stop the thinking spinner. Called when the loop exits. */
  stopThinking?(): void;
}

export function createTerminalDisplay(opts: DisplayOptions = {}): Display {
  let verbose = opts.verbose ?? false;
  let inStream = false;
  let lastInline = false;
  let toolBatch: CompactToolEntry[] = [];
  let pendingTool: { name: string; detail: string; filePath?: string } | null = null;

  const clearInline = (): void => {
    if (lastInline && process.stdout.isTTY) {
      process.stdout.write('\r\x1b[K');
      lastInline = false;
    }
  };

  const writeInline = (line: string): void => {
    if (!process.stdout.isTTY) return;
    process.stdout.write('\r\x1b[K' + line);
    lastInline = true;
  };

  const flushToolBatch = (): void => {
    if (toolBatch.length === 0) return;
    clearInline();
    const summaryLine = formatToolBatch(toolBatch);
    toolBatch = [];
    if (summaryLine) {
      console.log('  ' + OK('✓ ') + chalk.hex(TEXT_DIM_HEX)(summaryLine));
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
      writeInline(chalk.hex(FAINT_HEX)('  ◆ ') + chalk.hex(TEXT_DIM_HEX)('thinking…'));
    },

    streamThought(text: string) {
      if (verbose) return;
      const preview = condenseThought(text, 64);
      if (preview) {
        writeInline(chalk.hex(FAINT_HEX)('  ◆ ') + chalk.hex(TEXT_DIM_HEX)(preview));
      }
    },

    thought(text: string) {
      flushToolBatch();
      clearInline();
      const short = condenseThought(text, 84);
      if (short) {
        console.log(chalk.hex(FAINT_HEX)('  · ') + chalk.hex(TEXT_DIM_HEX)(short));
      }
    },

    stopThinking() {
      flushToolBatch();
      clearInline();
    },

    steering(messages: string[]) {
      flushToolBatch();
      clearInline();
      for (const m of messages) {
        process.stdout.write('\n' + chalk.hex(TERRACOTTA_HEX)('  ↳ steering: ') + chalk.hex(TEXT_DIM_HEX)(m) + '\n');
      }
    },

    streamText(text: string) {
      if (!inStream) {
        flushToolBatch();
        clearInline();
        process.stdout.write('\n' + chalk.hex(TEXT_HEX)(''));
        inStream = true;
      }
      process.stdout.write(chalk.hex(TEXT_HEX)(text));
    },

    streamEnd() {
      if (inStream) {
        process.stdout.write('\n');
        inStream = false;
      }
    },

    toolStart(name: string, _id: string) {
      if (!verbose) {
        const prefix = toolBatch.length > 0 ? `[${toolBatch.length + 1}] ` : '';
        writeInline(chalk.hex(FAINT_HEX)(`  ⚡ ${prefix}`) + chalk.hex(TEXT_DIM_HEX)(name));
      }
    },

    toolCall(name: string, input: Record<string, unknown>, model?: string, provider?: string) {
      if (model) console.log(`Model: ${model}`);
      if (provider) console.log(`Provider: ${provider}`);

      if (!verbose) {
        const detail = compactToolDetail(name, input, 48);
        const filePath = typeof input.path === 'string' ? input.path : undefined;
        pendingTool = { name, detail, filePath };
        const prefix = toolBatch.length > 0 ? `[${toolBatch.length + 1}] ` : '';
        const suffix = detail ? ` · ${detail}` : '';
        writeInline(chalk.hex(FAINT_HEX)(`  ⚡ ${prefix}`) + chalk.hex(TEXT_DIM_HEX)(`${name}${suffix}`));
        return;
      }

      clearInline();
      const icon = toolIcon(name);
      const label = CHROME.bold(`${icon} ${name}`);
      const detail = formatInput(name, input);
      console.log(`\n  ${label}  ${chalk.hex(TEXT_DIM_HEX)(detail)}`);
    },

    toolResult(name: string, result: string, elapsedMs: number) {
      const isError = result.startsWith('Error:') || result.startsWith('Tool error');

      if (!verbose) {
        const detail = pendingTool?.name === name ? pendingTool.detail : '';
        const filePath = pendingTool?.name === name ? pendingTool.filePath : undefined;
        pendingTool = null;

        if (isError) {
          flushToolBatch();
          clearInline();
          const label = detail ? `${name}  ${detail}` : name;
          console.log('  ' + ERR('✗ ') + CHROME.bold(label) + chalk.hex(TEXT_DIM_HEX)(` — ${compactErrorSnippet(result)}`));
        } else {
          toolBatch.push({ name, detail, elapsedMs, filePath });
        }
        return;
      }

      // Cap pathological single lines (base64 blobs) — see MAX_RESULT_LINE.
      const lines = result.split('\n').map(clampLine);
      const clampedAll = lines.join('\n');
      const preview = lines.length > 8
        ? lines.slice(0, 8).join('\n') + chalk.hex(FAINT_HEX)(`\n  ... (${lines.length - 8} more lines)`)
        : clampedAll;

      const elapsed = chalk.hex(FAINT_HEX)(`${elapsedMs}ms`);

      if (isError) {
        console.log('  ' + ERR('✗ ') + chalk.hex(TEXT_DIM_HEX)(preview.replace(/\n/g, '\n    ')));
      } else {
        // Show a compact preview
        const firstLine = lines[0] ?? '';
        if (lines.length <= 3) {
          console.log('  ' + OK('✓ ') + chalk.hex(TEXT_DIM_HEX)(clampedAll));
        } else {
          console.log('  ' + OK('✓ ') + chalk.hex(TEXT_DIM_HEX)(`${firstLine}`) + chalk.hex(FAINT_HEX)(` (+${lines.length - 1} lines) ${elapsed}`));
        }
      }
    },

    toolBlocked(name: string, reason: string) {
      pendingTool = null;
      flushToolBatch();
      clearInline();
      console.log('  ' + WARN(`⊘ ${name} blocked: ${reason}`));
    },

    warning(msg: string) {
      flushToolBatch();
      clearInline();
      console.log('\n' + WARN(`  ⚠  ${msg}`));
    },

    success(msg: string) {
      flushToolBatch();
      clearInline();
      console.log('\n' + OK(`  ✓  ${msg}`));
    },

    subagentSpawned(info) {
      flushToolBatch();
      clearInline();
      const task = info.task.replace(/\s+/g, ' ').slice(0, 64);
      console.log('\n' + gradient('  ⛓ sub-agent spawned')
        + chalk.hex(TEXT_DIM_HEX)(` · ${info.model}${info.readonly ? ' · read-only' : ''} — ${task}`));
    },

    error(msg: string) {
      flushToolBatch();
      clearInline();
      console.error('\n' + ERR(`  ✗  ${msg}`));
    },

    header(title: string, subtitle?: string) {
      flushToolBatch();
      clearInline();
      const w = process.stdout.columns ?? 80;
      const line = '─'.repeat(Math.min(w - 4, 60));
      console.log('\n' + chalk.hex(FAINT_HEX)(line));
      console.log(CHROME.bold(`  ${title}`));
      if (subtitle) console.log(chalk.hex(TEXT_DIM_HEX)(`  ${subtitle}`));
      console.log(chalk.hex(FAINT_HEX)(line));
    },

    summary(text: string, turns: number, toolCount: number) {
      flushToolBatch();
      clearInline();
      const w = process.stdout.columns ?? 80;
      const line = '─'.repeat(Math.min(w - 4, 60));
      const meta = `${turns} turn${turns === 1 ? '' : 's'} · ${toolCount} tool${toolCount === 1 ? '' : 's'}`;
      console.log('\n' + chalk.hex(FAINT_HEX)(line));
      console.log(OK.bold('  ✓ Done') + chalk.hex(TEXT_DIM_HEX)(`  · ${meta}`));
      if (text) {
        console.log('');
        text.split('\n').forEach(l => console.log(chalk.hex(TEXT_HEX)(`  ${l}`)));
      }
      console.log(chalk.hex(FAINT_HEX)(line) + '\n');
    },

    retry(info) {
      clearInline();
      const secs = (info.delayMs / 1000).toFixed(1);
      console.log(WARN(`  ⟳ ${info.provider} retrying in ${secs}s (attempt ${info.attempt}) — ${info.reason}`));
    },

    failover(info) {
      clearInline();
      console.log(WARN(`  ⤳ Failing over ${info.from} → ${info.to} (${info.reason})`));
    },

    circuit(info) {
      clearInline();
      const colour = info.state === 'open' ? tokenHex('err') : info.state === 'half-open' ? tokenHex('warn') : tokenHex('ok');
      console.log(chalk.hex(colour)(`  ◯ Circuit ${info.provider}: ${info.state}`));
    },

    contextBar(health) {
      // Only print context bar per-turn in verbose mode — in compact mode it's
      // pure terminal noise when Aura takes 6+ turns.
      if (verbose) {
        clearInline();
        console.log(formatContextBarFromHealth(health));
      }
    },

    contextDashboard(health) {
      clearInline();
      console.log(formatContextDashboard(health));
    },

    compactionEvent(info) {
      flushToolBatch();
      clearInline();
      const saved = ((1 - info.afterTokens / info.beforeTokens) * 100).toFixed(0);
      console.log(WARN(`  ⚠  Context compacted: ${info.beforeTokens.toLocaleString()} → ${info.afterTokens.toLocaleString()} tokens (-${saved}%) · gen ${info.generation}`));
    },

    showPlan(plan: ExecutionPlan) {
      const w = process.stdout.columns ?? 80;
      const line = '─'.repeat(Math.min(w - 4, 60));
      // Build a position map so dependency arrows show step numbers, not raw UUIDs
      const idxMap = new Map<string, number>(plan.steps.map((s, i) => [s.id, i + 1]));
      console.log('\n' + chalk.hex(FAINT_HEX)(line));
      console.log(CHROME.bold('  Execution Plan'));
      console.log(chalk.hex(TEXT_DIM_HEX)(`  Goal: ${plan.goal}`));
      console.log(chalk.hex(FAINT_HEX)(line));
      plan.steps.forEach((s, i) => {
        const num    = chalk.hex(FAINT_HEX)(`${i + 1}.`);
        const spec   = CHROME.bold(`[${s.specialist}]`);
        const task   = chalk.hex(TEXT_HEX)(s.task.length > 55 ? s.task.slice(0, 52) + '…' : s.task);
        const deps   = s.dependsOn.length > 0
          ? chalk.hex(FAINT_HEX)(` ← ${s.dependsOn.map(d => idxMap.get(d) ?? '?').join(', ')}`)
          : '';
        console.log(`  ${num} ${spec} ${task}${deps}`);
      });
      console.log(chalk.hex(FAINT_HEX)(line) + '\n');
    },

    stepStarted(step: PlanStep) {
      const spec = WARN.bold(`[${step.specialist}]`);
      const task = chalk.hex(TEXT_DIM_HEX)(step.task.length > 70 ? step.task.slice(0, 67) + '…' : step.task);
      console.log('\n' + WARN('  →') + ` ${spec} ${task}`);
    },

    stepCompleted(step: PlanStep, _result: string) {
      const spec = OK.bold(`[${step.specialist}]`);
      const ms   = step.durationMs != null ? `${step.durationMs}ms` : '?ms';
      console.log(OK('  ✓') + ` ${spec} ${chalk.hex(FAINT_HEX)(`done (${ms})`)}`);
    },
  };
}

// ── Helpers ───────────────────────────────────────────────────────────────────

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

function formatInput(name: string, input: Record<string, unknown>): string {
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

/**
 * One-line context-usage bar used by tests and any direct callers.
 * Clamps the visual fill to the bar width but keeps the true percentage in text
 * so over-limit usage (cumulative session tokens vs a single model window) is
 * visible rather than hidden.
 */
export function formatContextBar(usedTokens: number, limitTokens: number, isEstimated = false): string {
  const barWidth = 10;
  const pct = limitTokens > 0 ? (usedTokens / limitTokens) * 100 : 0;
  const filled = Math.max(0, Math.min(barWidth, Math.round((usedTokens / Math.max(1, limitTokens)) * barWidth)));
  const empty = barWidth - filled;
  const bar = '█'.repeat(filled) + '░'.repeat(empty);
  const label = isEstimated ? `~${usedTokens.toLocaleString()} (estimated)` : usedTokens.toLocaleString();
  return `  ◆ Context: ${bar} ${pct.toFixed(0)}% (${label} / ${limitTokens.toLocaleString()})`;
}
