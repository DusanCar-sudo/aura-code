import { randomUUID } from 'crypto';
import type { HistoryMessage, LLMProvider } from '../providers/types.js';
import { OpenAICompatibleProvider, type StreamStats } from '../providers/openai-compatible.js';
import { LOCAL_FIRST_CHUNK_MS } from '../providers/stream-timeout.js';
import { createProvider } from '../providers/factory.js';
import { runAgentLoop, type LoopResult } from '../agent/loop.js';
import type { ProjectContext } from '../agent/context.js';
import { PermissionSystem } from '../safety/permissions.js';
import type { Display } from '../cli/display.js';
import type { ContextHealthTracker } from '../cli/context-health.js';
import type { SessionBudget } from '../agent/session-budget.js';
import type { SteeringInbox } from '../agent/steering.js';
import { runCouncil } from '../research/council.js';
import type {
  AlternationDecision,
  Episode,
  ArchimedesConfig,
  TaskCategory,
  VerifierVerdict,
} from './types.js';
import { DEFAULT_ARCHIMEDES_CONFIG } from './types.js';
import { assessCompetence, shouldFineTune, derivePatternKey } from './competence.js';
import { resolveEndpoint, wireModelName } from './endpoint.js';
import { episodeStore } from './episode-capture.js';
import type { EpisodeStats } from './episode-capture.js';
import { countText } from '../agent/compactor.js';
import { appendCostLog, type CostLogEntry, type CostModelUsage, type CostOutcome } from './cost-log.js';
import {
  extractClaimTerms, claimAwareExcerpt, TOTAL_EVIDENCE_BUDGET,
} from './claim-evidence.js';

// Tools sent to the Archimedes attempt — read-only subset only.
// Mutating tools (edit_file, write_file, run_shell) are already blocked by the
// PermissionSystem, but stripping them from the schema saves schema tokens on
// every one of Archimedes's turns without touching the large-model escalation.
const ARCHIMEDES_TOOLS = ['read_file', 'list_dir', 'search_code', 'search_semantic', 'skills_list', 'skill_view'];

// ─────────────────────────────────────────────────────────────────────────────
// Options
// ─────────────────────────────────────────────────────────────────────────────

/** Configuration for a {@link ArchimedesAlternator} instance. */
export interface AlternatorOptions {
  archimedesConfig: ArchimedesConfig;
  largeModelProvider: LLMProvider;
  projectRoot: string;
  context: ProjectContext;
  /** When set, routing and loop events are surfaced to the user. */
  display?: Display;
  /**
   * The session's permission system. When omitted, defaults to the safe
   * 'normal' level — NEVER 'auto': the Archimedes attempt must not auto-approve
   * destructive operations the user's chosen mode would have prompted for.
   */
  permissions?: PermissionSystem;
  /** Confirmation prompt for needs-confirm tool calls, threaded into the loop. */
  confirmFn?: (message: string) => Promise<boolean>;
  /** Prior conversation history (multi-turn REPL), threaded into the loop. */
  initialHistory?: HistoryMessage[];
  /** Abort signal (REPL Ctrl+C / :stop) — forwarded to both inner agent loops. */
  abortSignal?: AbortSignal;
  /** Shared context-health tracker (the REPL's) — forwarded to both inner agent loops. */
  healthTracker?: ContextHealthTracker;
  /** Mid-run steering (the REPL's inbox) — forwarded to both inner agent loops.
   *  See {@link recordingSteeringProxy} for why the Archimedes attempt reads it
   *  through a proxy rather than directly. */
  steering?: SteeringInbox;
  /**
   * Manual override (`:small1`): always start with Archimedes, bypassing the
   * competence gate. Verification and escalation still run afterwards, and the
   * episode is recorded normally — a forced attempt is what lets a frozen
   * competence score move again.
   */
  forceArchimedes?: boolean;
  /**
   * Turn budget for the Archimedes attempt (from the session's --max-turns /
   * config). Only ever tightens the built-in cap of 15 — an explicit wider
   * budget is meant for the trusted large model, not the unproven local one.
   */
  maxTurns?: number;
  /**
   * Session budget for cost control. Respected by Archimedes attempt and any
   * council escalation. Required for design-task council escalation to work.
   */
  sessionBudget?: SessionBudget;
}

export interface AlternatorRunResult {
  /** Final user-facing output text (loopResult.summary, or an error note). */
  result: string;
  /** The full LoopResult from whichever model handled the task. Never undefined —
   *  a safe empty result is substituted when every path failed. */
  loopResult: LoopResult;
  episode: Episode;
  usedArchimedes: boolean;
  decision: AlternationDecision;
}

/** Inert LoopResult for the both-paths-failed case — run() never throws. */
function emptyLoopResult(summary: string): LoopResult {
  return {
    success: false,
    summary,
    turns: 0,
    toolCallCount: 0,
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, cachedTokens: 0 },
    costUsd: 0,
    history: [],
    toolCallLog: [],
  };
}

const RECENT_EPISODE_LIMIT = 50;
const OLLAMA_PING_MS = 3_000;

/**
 * Default probability of overriding a gated (useArchimedes: false) decision and
 * letting Archimedes attempt anyway. Without this, `assessCompetence` gates a task
 * pattern once its success rate drops below threshold, and — because
 * `archimedesAttempted` only becomes true inside the `decision.useArchimedes` branch —
 * that pattern's score then never updates again. The gate becomes
 * permanent even if the underlying model improves. This periodic probe
 * keeps the score live. Kept low: the probe still pays full Archimedes-then-large-
 * model cost on every trial (verification always runs), so it should not be
 * confused with a free background check. Override per project via
 * `archimedes.epsilonProbeRate` in .aura.json.
 */
const DEFAULT_EPSILON_PROBE_RATE = 0.05;

// ─────────────────────────────────────────────────────────────────────────────
// Display noop
// ─────────────────────────────────────────────────────────────────────────────

function createNoopDisplay(): Display {
  return {
    agentThinking: () => {},
    streamText: () => {},
    streamEnd: () => {},
    toolStart: () => {},
    toolCall: () => {},
    toolResult: () => {},
    toolBlocked: () => {},
    warning: () => {},
    success: () => {},
    error: () => {},
    header: () => {},
    summary: () => {},
    showPlan: () => {},
    stepStarted: () => {},
    stepCompleted: () => {},
    contextBar: () => {},
    contextDashboard: () => {},
    compactionEvent: () => {},
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

function inferTaskCategory(task: string): TaskCategory {
  const t = task.toLowerCase();
  if (/\b(review|audit|lint|check)\b/.test(t)) return 'review';
  if (/\b(research|explore|find|investigate|understand)\b/.test(t)) return 'research';
  if (/\b(refactor|restructure|rename|migrate)\b/.test(t)) return 'refactor';
  if (/\b(implement|fix|add|write|create|build|update)\b/.test(t)) return 'implementation';
  return 'other';
}

/**
 * Classifies task mode for verification: retrieval (fact-checking against tool
 * evidence) or design (allows novel proposals). Built on top of
 * inferTaskCategory but maps to the verification axis.
 */
function taskMode(task: string): 'retrieval' | 'design' {
  const cat = inferTaskCategory(task);
  if (cat === 'review' || cat === 'research') return 'retrieval';
  if (cat === 'refactor' || cat === 'implementation') return 'design';
  // For 'other', check for design-indicating phrases
  if (/\b(proposal|design|approach|solution|strategy|architecture|how should we|way to|suggest|recommend|improve|optimize|plan|rethink|how would|what'?s the best)\b/i.test(task)) {
    return 'design';
  }
  return 'retrieval'; // default to safer mode
}

function isNonEmptyResult(text: string | undefined): boolean {
  return typeof text === 'string' && text.trim().length > 0;
}

/**
 * Fuses the session's abort signal with the Archimedes deadline. Avoids
 * AbortSignal.any so this keeps working on Node versions without it, and
 * returns a disposer that removes the listeners.
 */
function combineAbortSignals(signals: Array<AbortSignal | undefined>): {
  signal?: AbortSignal;
  dispose: () => void;
} {
  const active = signals.filter((s): s is AbortSignal => s !== undefined);
  if (active.length === 0) return { dispose: () => {} };
  if (active.length === 1) return { signal: active[0], dispose: () => {} };

  const controller = new AbortController();
  const onAbort = () => controller.abort();
  for (const signal of active) {
    if (signal.aborted) {
      controller.abort();
      break;
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }
  return {
    signal: controller.signal,
    dispose: () => {
      for (const signal of active) signal.removeEventListener('abort', onAbort);
    },
  };
}

/**
 * Derives the aura-learn enrichment fields from the winning loop run:
 * files written/edited, whether tests ran and their outcome, and the git diff.
 * Every step is best-effort — learning data must never fail the task.
 */
export async function episodeLearningFields(
  loopResult: LoopResult | undefined,
  projectRoot: string,
  reviewerReason: string | undefined,
): Promise<Pick<Episode, 'filesTouched' | 'diff' | 'testResult' | 'reviewerReason'>> {
  const fields: Pick<Episode, 'filesTouched' | 'diff' | 'testResult' | 'reviewerReason'> = {};
  if (reviewerReason) fields.reviewerReason = reviewerReason;
  if (!loopResult) return fields;

  const touched = new Set<string>();
  let testsRan = false;
  for (const call of loopResult.toolCallLog) {
    if ((call.name === 'edit_file' || call.name === 'write_file') && typeof call.input.path === 'string') {
      touched.add(call.input.path);
    }
    if (call.name === 'run_tests') testsRan = true;
  }
  if (touched.size > 0) fields.filesTouched = [...touched].sort();
  if (testsRan) fields.testResult = loopResult.success ? 'pass' : 'fail';

  try {
    const { execFile } = await import('child_process');
    const { promisify } = await import('util');
    const { stdout } = await promisify(execFile)('git', ['diff'], { cwd: projectRoot, maxBuffer: 32 * 1024 * 1024 });
    if (stdout.trim()) fields.diff = stdout;
  } catch {
    /* not a git repo or git missing — diff is optional */
  }
  return fields;
}

/**
 * Checks whether the configured local endpoint (Ollama or LM Studio) responds.
 * Both serve an OpenAI-compatible `/v1/models`, so one probe covers either.
 * Never throws.
 */
async function isLocalBackendAvailable(config: ArchimedesConfig): Promise<boolean> {
  const endpoint = resolveEndpoint(config);
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), OLLAMA_PING_MS);
    const res = await fetch(`${endpoint.baseUrl}/models`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${endpoint.apiKey}` },
      signal: controller.signal,
    });
    clearTimeout(timer);
    return res.ok;
  } catch {
    return false;
  }
}

interface ArchimedesVerification {
  verdict: VerifierVerdict;
  /** Reject reason, or why the reply could not be parsed. Empty on accept/unreachable. */
  reason: string;
  /** Set only for 'unreachable': the call failed, so this is not a judgement of the answer. */
  error?: string;
  /** Real usage reported by the verifier call, when the provider reports it. */
  usage?: { inputTokens: number; outputTokens: number };
}

/**
 * Condense Archimedes's tool activity from loop history into a short, cheap
 * summary for the verifier. The toolCallLog on LoopResult only records
 * name+input, so actual outputs are pulled from `tool_result` history entries;
 * args come from the matching assistant toolCalls (paired by id).
 *
 * When `answer` is supplied, results are excerpted around the claims that
 * answer actually makes (see claim-evidence.ts) rather than head-truncated at a
 * flat 300 chars. The verifier's job is spotting contradiction against
 * evidence, and a fixed head almost never contains the contradicting line — on
 * a real file read it was about 6% of the file, chosen without reference to
 * what was being checked.
 *
 * Without an `answer` there is nothing to select against, so the old
 * head-truncation applies; those callers only need a gist for the escalation
 * prompt.
 */
function summarizeToolActivity(history: HistoryMessage[], answer?: string): string {
  const MAX_RESULT_CHARS = 300;
  const terms = answer ? extractClaimTerms(answer) : [];
  let evidenceBudget = TOTAL_EVIDENCE_BUDGET;
  const argsById = new Map<string, string>();
  for (const msg of history) {
    if (msg.role === 'assistant' && msg.toolCalls) {
      for (const call of msg.toolCalls) {
        let args = JSON.stringify(call.input);
        if (args.length > 120) args = args.slice(0, 120) + '…';
        argsById.set(call.id, args);
      }
    }
  }

  const lines: string[] = [];
  for (const msg of history) {
    if (msg.role !== 'tool_result') continue;
    for (const r of msg.results) {
      let content: string;
      if (terms.length > 0 && evidenceBudget > 0) {
        content = claimAwareExcerpt(r.content, terms, Math.min(600, evidenceBudget));
        evidenceBudget -= content.length;
      } else {
        content = r.content.replace(/\s+/g, ' ').trim();
        if (content.length > MAX_RESULT_CHARS) {
          content = content.slice(0, MAX_RESULT_CHARS) + '…';
        }
      }
      lines.push(`- ${r.name}(${argsById.get(r.id) ?? ''}) -> ${content}`);
    }
  }
  return lines.length > 0 ? lines.join('\n') : '(no tools were called)';
}

/**
 * Cheap correctness gate on Archimedes's answer: one `complete()` call to the large
 * model with no tools and no history — deliberately NOT a full agent loop.
 * Fail-safe: only 'accept' passes; reject, abstain and unreachable all
 * escalate, never silent trust.
 *
 * Verification rubric branches by task mode (retrieval vs design):
 * - Retrieval tasks: strict tool-evidence corroboration (original behavior)
 * - Design tasks: factual premises still strict, recommendations judged on coherence/relevance
 */
/**
 * Strict parse of the verifier's one-line reply. Only an exact "VALID" accepts;
 * "VALIDATION FAILED", "VALID\nbut…" or prose abstain instead of passing.
 */
export function parseVerifierReply(raw: string): { verdict: VerifierVerdict; reason: string } {
  const text = raw.trim();
  if (/^VALID\.?$/i.test(text)) return { verdict: 'accept', reason: '' };
  const invalid = /^INVALID\b:?\s*([\s\S]*)$/i.exec(text);
  if (invalid) return { verdict: 'reject', reason: invalid[1].trim() || 'failed verification' };
  return { verdict: 'abstain', reason: text ? `unparseable verifier reply: ${text.slice(0, 120)}` : 'empty verifier reply' };
}

/** Options for a single verifier call. */
export interface VerifyAnswerOptions {
  /**
   * Wall-clock budget for the verifier call, in ms. A hung verifier must not
   * hang the run: the call is raced against this deadline and the provider is
   * aborted when it exposes an `abortSignal`. Defaults to 60 000 ms.
   */
  timeoutMs?: number;
}

/** Default per-call verifier budget (see ArchimedesConfig.verifierTimeoutMs). */
const DEFAULT_VERIFIER_TIMEOUT_MS = 60_000;

export async function verifyArchimedesAnswer(
  task: string,
  answer: string,
  history: HistoryMessage[],
  verifierProvider: LLMProvider,
  options: VerifyAnswerOptions = {},
): Promise<ArchimedesVerification> {
  const toolSummary = summarizeToolActivity(history, answer);
  const mode = taskMode(task);

  const prompt = mode === 'retrieval' ? [
    `Task: ${task}`,
    ``,
    `Tools Archimedes actually called and what they returned:`,
    toolSummary,
    ``,
    `Archimedes's final answer:`,
    answer,
    ``,
    `Apply three gates; mark INVALID if ANY of them fails:`,
    `GATE 1 — CONTRADICTION: check the answer against the tool results`,
    `above for direct contradictions — if a tool result says a`,
    `function/file/symbol was not found, but the answer describes it`,
    `in detail as if it exists, that is a fabrication and must be`,
    `marked INVALID regardless of how complete or well-written the`,
    `answer looks.`,
    `GATE 2 — COMPLETENESS: every part or sub-question of the task`,
    `must be answered. If the task asks "what does X do and why", both`,
    `the what and the why must be present. Partial coverage, an answer`,
    `that stops after the first sub-part, or an answer padded with`,
    `restatement instead of substance is INVALID.`,
    `GATE 3 — SPECIFICITY: the answer must be grounded in concrete`,
    `evidence (file names, function names, values, numbers, quoted`,
    `behavior from tool results). Generic prose, hedging without`,
    `resolution, or answers that could have been written without`,
    `reading the tools are INVALID.`,
    `A short answer can be VALID only if it fully and specifically`,
    `answers every part of the task; length alone is not the test.`,
    `Reply with exactly one line: either "VALID" or "INVALID: <short reason naming the failed gate>".`,
  ].join('\n') : [
    `Task: ${task}`,
    ``,
    `Tools Archimedes actually called and what they returned:`,
    toolSummary,
    ``,
    `Archimedes's final answer:`,
    answer,
    ``,
    `This is a design/refactor/implementation task. Check the answer in two parts:`,
    ``,
    `PART 1 — Factual premises (must still be STRICT):`,
    `Does the answer describe current state (files, functions, structure, behavior) in ways`,
    `that contradict tool evidence? If tools say something was not found or doesn't exist,`,
    `but the answer describes it in detail as if it does, that is fabrication and must be`,
    `marked INVALID regardless of how good the proposal is.`,
    ``,
    `PART 2 — The proposal (different criteria):`,
    `Since this is a design task, Archimedes is allowed to propose changes not currently in`,
    `the codebase. Judge the recommendation on:`,
    `- Does it address the task?`,
    `- Is it internally coherent?`,
    `- Does it demonstrate understanding of current state (even if not fully corroborated)?`,
    `- Does it acknowledge tradeoffs or constraints?`,
    `- Does it contradict known hard constraints from tool evidence?`,
    ``,
    `Reply with exactly one line: either "VALID" or "INVALID: <short reason, specify which part failed>".`,
  ].join('\n');

  const systemMsg = mode === 'retrieval'
    ? 'You are a strict factual verifier. Check the answer against tool evidence for contradictions and fabrications. Reply with exactly one line.'
    : 'You are a strict verifier for a design task. Factual claims about current state must match tool evidence (Part 1), but novel proposals are judged on coherence and relevance (Part 2). Reply with exactly one line.';

  // The verifier is an independent dependency — a hung call must not hang the
  // run. The Archimedes deadline only wraps the small model's loop, so this
  // call needs its own budget. Two mechanisms, because LLMProvider does not
  // guarantee cancellability: abort the provider when it exposes an
  // `abortSignal` (OpenAI-compatible providers do), AND race the call against
  // the deadline so non-aborting providers still return. A timeout is
  // 'unreachable' — the fail-safe lattice escalates, never silent trust.
  const timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_VERIFIER_TIMEOUT_MS);
  const controller = new AbortController();
  let timedOut = false;
  let deadlineReject: ((e: Error) => void) | undefined;
  const timer = setTimeout(() => {
    timedOut = true;
    try { controller.abort(); } catch { /* already aborted */ }
    deadlineReject?.(new Error(`verifier timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  const providerWithSignal = verifierProvider as { abortSignal?: AbortSignal };
  const hadSignal = !!verifierProvider && 'abortSignal' in (verifierProvider as object);
  const priorSignal = providerWithSignal.abortSignal;
  if (hadSignal) providerWithSignal.abortSignal = controller.signal;

  try {
    const response = await Promise.race([
      verifierProvider.complete(
        systemMsg,
        [{ role: 'user', content: prompt }],
        [],
      ),
      new Promise<never>((_, reject) => { deadlineReject = reject; }),
    ]);
    const text = response.text.trim();
    // Same token source the live session uses: provider-reported usage when
    // present, else the session's own estimator (countText) — never a new one.
    const usage = response.usage
      ? { inputTokens: response.usage.inputTokens, outputTokens: response.usage.outputTokens }
      : {
          inputTokens: countText(systemMsg) + countText(prompt),
          outputTokens: countText(text),
        };
    return { ...parseVerifierReply(text), usage };
  } catch (e) {
    return {
      verdict: 'unreachable',
      reason: '',
      error: timedOut ? `verifier timed out after ${timeoutMs}ms` : String(e),
    };
  } finally {
    clearTimeout(timer);
    if (hadSignal) providerWithSignal.abortSignal = priorSignal;
  }
}

function buildArchimedesProvider(config: ArchimedesConfig): OpenAICompatibleProvider {
  const endpoint = resolveEndpoint(config);
  const provider = new OpenAICompatibleProvider(
    {
      model: wireModelName(config),
      baseUrl: endpoint.baseUrl,
      apiKey: endpoint.apiKey,
    },
    `Archimedes (${endpoint.label})`,
  );
  // Every Archimedes backend is local (resolveEndpoint returns LM Studio or Ollama).
  provider.firstChunkMs = LOCAL_FIRST_CHUNK_MS;
  return provider;
}

/** One line per small-model call: time to first token, throughput, and how much of the wait was prefill vs reasoning. */
export function formatSmallCallStats(s: StreamStats): string {
  const genMs = s.totalMs - s.firstChunkMs;
  const tps = s.outputTokens && genMs > 0 ? (s.outputTokens / (genMs / 1000)).toFixed(1) : '?';
  const answer = s.firstAnswerMs === undefined ? 'none' : `${(s.firstAnswerMs / 1000).toFixed(1)}s`;
  const split = s.reasoningTokens !== undefined && s.outputTokens !== undefined
    ? `reasoning=${s.reasoningTokens}tok content=${s.outputTokens - s.reasoningTokens}tok`
    : `reasoning=${s.reasoningChars}ch`;
  return `[archimedes] prompt=${s.promptTokens ?? '?'}tok ttft=${(s.firstChunkMs / 1000).toFixed(1)}s ` +
    `first-answer=${answer} out=${s.outputTokens ?? '?'}tok ${tps} tok/s ${split} total=${(s.totalMs / 1000).toFixed(1)}s`;
}

/**
 * An Archimedes attempt can be thrown away and escalated to the large model.
 * A steered message drained into that discarded history would vanish with it —
 * the user would watch their correction get acknowledged and then silently not
 * happen. So the attempt reads through a proxy that remembers what it consumed,
 * and `replay()` puts it back before the escalation loop starts.
 */
function recordingSteeringProxy(inbox: SteeringInbox | undefined): {
  proxy: SteeringInbox | undefined;
  replay: () => void;
} {
  if (!inbox) return { proxy: undefined, replay: () => {} };
  const consumed: string[] = [];
  const proxy: SteeringInbox = {
    post: (text: string) => inbox.post(text),
    drain: () => {
      const taken = inbox.drain();
      consumed.push(...taken);
      return taken;
    },
    get pending() { return inbox.pending; },
  };
  return {
    proxy,
    replay: () => {
      for (const m of consumed) inbox.post(m);
      consumed.length = 0;
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// ArchimedesAlternator
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Routes tasks between the small Archimedes model (local Ollama or LM Studio)
 * and a large model based on
 * learned competence, capturing every alternation as an {@link Episode}.
 */
/**
 * The provider that grades answers.
 *
 * Defaults to the large model, which is the behaviour this path has always
 * had — and on the escalation and council paths that means the large model
 * grades its own output. Self-grading is not a neutral check: a model asked
 * whether its own answer is valid is a poor detector of its own fabrications.
 *
 * `verifierModel` hands verification to an independent provider. Whether that
 * moves the missed-escalation rate is the measurement of self-grading bias.
 * A misconfigured verifier falls back rather than failing the run.
 */
export function resolveVerifierProvider(
  config: ArchimedesConfig,
  largeModelProvider: LLMProvider,
): { provider: LLMProvider; error?: string } {
  if (!config.verifierModel) return { provider: largeModelProvider };
  if (config.verifierModel === largeModelProvider.model) {
    return { provider: largeModelProvider };
  }
  try {
    return { provider: createProvider({ model: config.verifierModel }) };
  } catch (e) {
    return { provider: largeModelProvider, error: String(e) };
  }
}

export class ArchimedesAlternator {
  private readonly opts: AlternatorOptions;
  private readonly display: Display;
  private readonly permissions: PermissionSystem;

  constructor(opts: AlternatorOptions) {
    this.opts = opts;
    this.display = opts.display ?? createNoopDisplay();
    this.permissions = opts.permissions ?? new PermissionSystem('normal');
  }

  /**
   * Runs a task through Archimedes and/or the large model, persists an episode, and
   * returns the final output. Never throws — failures escalate to the large model.
   */
  async run(task: string, images?: string[]): Promise<AlternatorRunResult> {
    const startMs = Date.now();
    const { archimedesConfig, largeModelProvider, projectRoot, context } = this.opts;

    // Verification provider — the large model unless verifierModel names another.
    const verifier = resolveVerifierProvider(archimedesConfig, largeModelProvider);
    const verifierProvider = verifier.provider;
    if (verifier.error) {
      this.display.warning(
        `Verifier model "${archimedesConfig.verifierModel}" could not be created (${verifier.error}) — `
        + 'falling back to the large model as verifier.',
      );
    }

    let decision: AlternationDecision = {
      useArchimedes: false,
      reason: 'Initializing alternation.',
      confidence: 0,
      fallbackModel: largeModelProvider.model,
    };

    let archimedesAttempted = false;
    let archimedesSucceeded = false;
    let archimedesOutput: string | undefined;
    let archimedesTokens = 0;
    let largeModelOutput: string | undefined;
    let largeModelTokens = 0;
    let usedArchimedes = false;
    let result = '';
    let finalLoopResult: LoopResult | undefined;
    // Cost ledger bookkeeping (see cost-log.ts) — why no small attempt happened,
    // and what each tier actually consumed in tokens.
    let attemptBlocked: 'unavailable' | 'disabled' | 'gate' | undefined;
    let archimedesUsage: CostModelUsage | undefined;
    let largeUsage: CostModelUsage | undefined;
    let verifierTokens = { input: 0, output: 0 };
    let verifierCalled = false;
    let verifierVerdict: VerifierVerdict | undefined;
    let verifierError: string | undefined;
    const noteVerification = (v: ArchimedesVerification): void => {
      if (v.usage) {
        verifierTokens.input += v.usage.inputTokens;
        verifierTokens.output += v.usage.outputTokens;
        verifierCalled = true;
      }
    };
    // Populated whenever Archimedes is attempted and fails/errors, so the escalation
    // call isn't blind to what Archimedes already tried. Never fed back into the
    // Episode — only into the large model's task text for this run.
    let archimedesFailureContext: string | undefined;
    // Why verification rejected an answer — recorded on the Episode so aura-learn
    // can use the rejection reason as signal, not just the escalation fact.
    let reviewerReason: string | undefined;

    // Steering read by the Archimedes attempt is replayed if that attempt is
    // discarded — see recordingSteeringProxy.
    const steering = recordingSteeringProxy(this.opts.steering);

    try {
      const recent = await episodeStore.loadEpisodes(projectRoot, RECENT_EPISODE_LIMIT);
      decision = assessCompetence(recent, task, archimedesConfig);
      decision.fallbackModel = largeModelProvider.model;

      // Manual override (:small1): start with Archimedes regardless of the gate.
      // Applied before the epsilon probe so a forced session never depends on
      // the dice roll; verification/escalation below is untouched.
      if (this.opts.forceArchimedes && !decision.useArchimedes) {
        const score = decision.competenceLevel
          ? `${(decision.competenceLevel.successRate * 100).toFixed(0)}%`
          : 'no recorded attempts';
        decision = {
          ...decision,
          useArchimedes: true,
          reason: `Starting with Archimedes (small1 override — competence gate bypassed, current score: ${score}).`,
        };
      }

      // Epsilon probe: a gated pattern (useArchimedes: false) would otherwise never
      // get another `archimedesAttempted: true` episode, freezing its score
      // permanently (see DEFAULT_EPSILON_PROBE_RATE doc comment above). Roll the die
      // only when the gate actually fired — a pattern still in its
      // minAttempts learning phase is already using Archimedes and needs no probe.
      const epsilon = archimedesConfig.epsilonProbeRate ?? DEFAULT_EPSILON_PROBE_RATE;
      if (!decision.useArchimedes && archimedesConfig.enabled && Math.random() < epsilon) {
        decision = {
          ...decision,
          useArchimedes: true,
          reason: `[probe] Overriding gate to re-test competence — ${decision.reason}`,
        };
      }

      this.display.header('Archimedes Principle', decision.reason);

      // Cost-ledger bookkeeping: why the small model did (or did not) run.
      if (!decision.useArchimedes) {
        attemptBlocked = archimedesConfig.enabled ? 'gate' : 'disabled';
      }

      if (decision.useArchimedes && (archimedesConfig.enabled || this.opts.forceArchimedes)) {
        const endpoint = resolveEndpoint(archimedesConfig);
        const available = await isLocalBackendAvailable(archimedesConfig);
        if (!available) {
          attemptBlocked = 'unavailable';
          this.display.warning(
            `Archimedes (${endpoint.label} at ${endpoint.baseUrl}) is not reachable — escalating to large model.`,
          );
        } else {
          archimedesAttempted = true;
          this.display.success(`Trying Archimedes (${wireModelName(archimedesConfig)} on ${endpoint.label})…`);

          const deadlineMs = archimedesConfig.deadlineMs
            ?? DEFAULT_ARCHIMEDES_CONFIG.deadlineMs
            ?? 180_000;
          const deadlineController = new AbortController();
          const deadlineTimer = setTimeout(() => deadlineController.abort(), deadlineMs);
          const combinedAbort = combineAbortSignals([
            this.opts.abortSignal,
            deadlineController.signal,
          ]);
          let timedOut = false;

          try {
            const archimedesProvider = buildArchimedesProvider(archimedesConfig);
            archimedesProvider.abortSignal = combinedAbort.signal;
            archimedesProvider.onFirstChunk = (ms) => this.display.success(
              `Archimedes: first token after ${(ms / 1000).toFixed(1)}s — generating…`,
            );
            archimedesProvider.onStreamStats = (s) => this.display.success(formatSmallCallStats(s));
            const loopResult = await runAgentLoop({
              provider: archimedesProvider,
              task,
              context,
              // Archimedes is unproven — it must never inherit the session's write
              // access (with --auto it once wrote garbage into a real source
              // file on an informational task). Always read-only, independent
              // of session permissions, until competence tracking proves it.
              permissions: new PermissionSystem('read-only'),
              display: this.display,
              disableSpawn: true,
              maxTurns: Math.min(this.opts.maxTurns ?? 15, 15),
              confirmFn: this.opts.confirmFn,
              initialHistory: this.opts.initialHistory,
              abortSignal: combinedAbort.signal,
              steering: steering.proxy,
              healthTracker: this.opts.healthTracker,
              allowedTools: ARCHIMEDES_TOOLS,
              maxRepetitionsPerTool: 3,
              toolResultMaxChars: 1_500,
              ...(images && images.length > 0 ? { images } : {}),
            });

            archimedesTokens = loopResult.usage.totalTokens;
            archimedesOutput = loopResult.summary;
            archimedesUsage = {
              model: wireModelName(archimedesConfig),
              tokensIn: loopResult.usage.inputTokens,
              tokensOut: loopResult.usage.outputTokens,
            };

            // The outer abort could also be the user's :stop — only a deadline
            // hit gets the timeout explanation.
            timedOut = deadlineController.signal.aborted && !this.opts.abortSignal?.aborted;

            if (!timedOut && isNonEmptyResult(archimedesOutput) && loopResult.success) {
              const verification = await verifyArchimedesAnswer(
                task,
                archimedesOutput!,
                loopResult.history,
                verifierProvider,
                { timeoutMs: archimedesConfig.verifierTimeoutMs },
              );
              noteVerification(verification);
              verifierVerdict = verification.verdict;
              verifierError = verification.error;
              const verifyNote = verification.reason || `verifier unreachable: ${verification.error}`;
              if (verification.verdict === 'accept') {
                archimedesSucceeded = true;
                usedArchimedes = true;
                result = archimedesOutput!;
                finalLoopResult = loopResult;
                this.display.success('Archimedes handled the task without escalation.');
              } else {
                reviewerReason = verification.reason || undefined;
                archimedesFailureContext = [
                  `Archimedes's answer failed verification: ${verifyNote}`,
                  ``,
                  `Archimedes's tool activity:`,
                  summarizeToolActivity(loopResult.history, archimedesOutput),
                  ``,
                  `Archimedes's (invalid) answer, for reference only — verify independently:`,
                  archimedesOutput!,
                ].join('\n');
                this.display.warning(
                  `Archimedes's answer failed verification (${verifyNote}) — escalating.`,
                );
              }
            } else {
              const deadlineNote = `Archimedes exceeded its ${(deadlineMs / 1000).toFixed(0)}s deadline`;
              archimedesFailureContext = [
                timedOut
                  ? `${deadlineNote} — the local model was too slow to finish a turn.`
                  : loopResult.success
                    ? `Archimedes produced no usable output.`
                    : `Archimedes did not complete the task (${loopResult.summary}).`,
                ``,
                `Archimedes's tool activity:`,
                summarizeToolActivity(loopResult.history),
              ].join('\n');
              this.display.warning(
                timedOut
                  ? `${deadlineNote} — escalating to the large model.`
                  : 'Archimedes did not produce a usable result — escalating.',
              );
            }
          } catch (e) {
            const timedOutNow = deadlineController.signal.aborted && !this.opts.abortSignal?.aborted;
            const reason = timedOutNow
              ? `Archimedes exceeded its ${(deadlineMs / 1000).toFixed(0)}s deadline`
              : `Archimedes error: ${String(e)}`;
            this.display.warning(`${reason} — escalating.`);
            archimedesOutput = archimedesOutput ?? `Error: ${reason}`;
            archimedesFailureContext = `${reason} before producing output.`;
          } finally {
            clearTimeout(deadlineTimer);
            combinedAbort.dispose();
          }
        }
      }

      if (!usedArchimedes) {
        this.display.header('Large model', largeModelProvider.name);
        // If Archimedes already tried and failed, hand its attempt to the large
        // model instead of letting it re-discover the same dead end. The
        // Episode still records the original `task` — this augmented
        // version is only used for this run.
        const largeModelTask = archimedesFailureContext
          ? [
              task,
              ``,
              `---`,
              `Note: a smaller local model (Archimedes) already attempted this task`,
              `and failed. Use the following as context on what NOT to repeat —`,
              `it is not verified and may itself be wrong or incomplete:`,
              archimedesFailureContext,
              `---`,
            ].join('\n')
          : task;
        try {
          // Anything the discarded Archimedes attempt consumed goes back in the
          // inbox, so the large model reads it on its first turn.
          steering.replay();
          const loopResult = await runAgentLoop({
            provider: largeModelProvider,
            task: largeModelTask,
            context,
            permissions: this.permissions,
            display: this.display,
            disableSpawn: true,
            maxTurns: this.opts.maxTurns,
            confirmFn: this.opts.confirmFn,
            initialHistory: this.opts.initialHistory,
            abortSignal: this.opts.abortSignal,
            steering: this.opts.steering,
            healthTracker: this.opts.healthTracker,
            ...(images && images.length > 0 ? { images } : {}),
          });
          largeModelTokens = loopResult.usage.totalTokens;
          largeModelOutput = loopResult.summary;
          largeUsage = {
            model: largeModelProvider.model,
            tokensIn: loopResult.usage.inputTokens,
            tokensOut: loopResult.usage.outputTokens,
          };
          finalLoopResult = loopResult;
          result = isNonEmptyResult(largeModelOutput)
            ? largeModelOutput!
            : loopResult.success
              ? '(Task completed with no output)'
              : `Large model did not complete: ${loopResult.summary}`;

          // Council escalation for design tasks: if large model output fails verification,
          // run a design council to get divergent solution proposals.
          const mode = taskMode(task);
          if (mode === 'design' && isNonEmptyResult(largeModelOutput) && this.opts.sessionBudget) {
            const largeModelVerification = await verifyArchimedesAnswer(
              task,
              largeModelOutput!,
              loopResult.history,
              verifierProvider,
              { timeoutMs: archimedesConfig.verifierTimeoutMs },
            );
            noteVerification(largeModelVerification);

            if (largeModelVerification.verdict !== 'accept') {
              reviewerReason = largeModelVerification.reason || largeModelVerification.error;
              this.display.warning(
                `Large model answer failed verification (${reviewerReason}) — checking council escalation…`,
              );

              // Rough estimate: 5 panel agents × 6 turns × 2k tokens + synthesis × 2k = ~62k tokens
              // Conservative pad to 80k for prompt scaffolding and edge cases
              const ESTIMATED_COUNCIL_TOKENS = 80_000;
              const budgetCheck = this.opts.sessionBudget.wouldExceed(ESTIMATED_COUNCIL_TOKENS);

              if (budgetCheck) {
                this.display.warning(
                  `Council would exceed session budget (${budgetCheck.used.toLocaleString()} / ${budgetCheck.limit.toLocaleString()} tokens) — skipping escalation.`,
                );
              } else {
                // Gap 4: Confirm with user before expensive 5-agent council.
                // Budget check is necessary but not sufficient — 80k tokens
                // within budget is still expensive if the user didn't ask for it.
                const confirmFn = this.opts.confirmFn;
                const userConfirmed = confirmFn
                  ? await confirmFn(
                      `Large model answer failed verification. Run a 5-agent design council (~${(ESTIMATED_COUNCIL_TOKENS / 1000).toFixed(0)}k tokens)?`,
                    )
                  : false; // no confirmFn = non-interactive context, skip council

                if (!userConfirmed) {
                  this.display.warning('Council escalation declined — using large model output.');
                } else {
                  // Gap 5: Pass the failed attempt so council agents don't repeat
                  // the same factual errors that got the large model rejected.
                  const failedAttemptContext = [
                    `A previous attempt at this task failed verification: ${reviewerReason}`,
                    ``,
                    `Previous attempt's tool activity:`,
                    summarizeToolActivity(loopResult.history),
                    ``,
                    `Previous (invalid) answer, for reference — verify independently:`,
                    largeModelOutput!,
                  ].join('\n');

                  this.display.header('Design council', 'Running 5-agent design council for divergent solutions…');
                  try {
                    const councilResult = await runCouncil({
                      projectRoot,
                      topic: task,
                      synthesisProvider: largeModelProvider,
                      context,
                      permissions: this.permissions,
                      display: this.display,
                      panelSize: 5,
                      mode: 'design',
                      failedAttemptContext,
                      budget: this.opts.sessionBudget,
                    });

                    // Read the synthesized verdict from the council output
                    const councilMd = await import('fs').then(fs => fs.promises.readFile(councilResult.path, 'utf-8'));
                    // Extract the synthesis sections (everything before "Raw panel proposals")
                    const synthesisMatch = councilMd.match(/[\s\S]+?(?=---\n\n## Raw panel proposals)/);
                    let councilAnswer = synthesisMatch
                      ? synthesisMatch[0].trim()
                      : councilMd;

                    // Gap 6: Re-verify council output for factual accuracy.
                    // The synthesis could contain fabrications from panel agents.
                    // Use retrieval mode — proposals are expected to be novel,
                    // but factual claims must still be checkable.
                    const councilVerification = await verifyArchimedesAnswer(
                      task,
                      councilAnswer,
                      loopResult.history, // original tool evidence is the ground truth
                      verifierProvider,
                      { timeoutMs: archimedesConfig.verifierTimeoutMs },
                    );
                    noteVerification(councilVerification);

                    if (councilVerification.verdict === 'accept') {
                      result = councilAnswer;
                      finalLoopResult = {
                        ...loopResult,
                        summary: result,
                      };
                      this.display.success(`Design council completed — verdict saved to ${councilResult.path}`);
                    } else {
                      this.display.warning(
                        `Council output also failed verification (${councilVerification.reason}) — using large model output.`,
                      );
                    }
                  } catch (e) {
                    this.display.error(`Council error: ${String(e)} — using large model output.`);
                  }
                }
              }
            }
          }
        } catch (e) {
          result = `Large model error: ${String(e)}`;
          largeModelOutput = result;
          this.display.error(result);
        }
      }
    } catch (e) {
      result = `Alternation error: ${String(e)}`;
      this.display.error(result);
    }

    const taskCategory = inferTaskCategory(task);
    const episode: Episode = {
      id: randomUUID(),
      timestamp: Date.now(),
      task,
      projectRoot,
      archimedesAttempted,
      archimedesSucceeded,
      archimedesOutput,
      largeModelUsed: usedArchimedes ? undefined : largeModelProvider.model,
      largeModelOutput: usedArchimedes ? undefined : largeModelOutput,
      reviewerApproved: isNonEmptyResult(result),
      tokensUsed: {
        archimedes: archimedesAttempted ? archimedesTokens : undefined,
        largeModel: usedArchimedes ? undefined : largeModelTokens,
      },
      durationMs: Date.now() - startMs,
      taskCategory,
      ...(await episodeLearningFields(finalLoopResult, projectRoot, reviewerReason)),
      ...(verifierVerdict ? { verifierVerdict } : {}),
      ...(verifierError ? { verifierError } : {}),
    };

    try {
      // Per-project learning opt-out: .aura.json `learning.exclude` produces
      // zero episodes for this project. Checked at save so routing still runs.
      const { loadProjectConfig } = await import('../config/project-config.js');
      if (loadProjectConfig(projectRoot).learning?.exclude) {
        this.display.warning(`Learning capture disabled for this project (learning.exclude) — episode not saved.`);
      } else {
        await episodeStore.saveEpisode(projectRoot, episode);
      }
    } catch (e) {
      this.display.warning(`Failed to save episode: ${String(e)}`);
    }

    // Cost ledger — one row per attempt. Best-effort like the episode write:
    // a failed append must never fail the task it is measuring.
    try {
      const outcome: CostOutcome = archimedesAttempted
        ? archimedesSucceeded
          ? 'small-success'
          : 'escalated'
        : attemptBlocked === 'gate'
          ? 'gated'
          : 'direct-large';
      const entry: CostLogEntry = {
        timestamp: Date.now(),
        taskCategory,
        patternKey: decision.competenceLevel?.taskPattern
          ?? derivePatternKey(task, taskCategory),
        outcome,
        smallModel: archimedesUsage ?? null,
        verifier: verifierCalled
          ? {
              model: verifierProvider.model,
              tokensIn: verifierTokens.input,
              tokensOut: verifierTokens.output,
            }
          : null,
        largeModel: largeUsage ?? null,
        wallMs: Date.now() - startMs,
      };
      await appendCostLog(entry);
    } catch {
      /* best-effort */
    }

    try {
      const all = await episodeStore.loadEpisodes(projectRoot);
      if (shouldFineTune(all)) {
        this.display.warning(
          'Archimedes Principle: enough failures accumulated — project is ready for fine-tuning.',
        );
      }
    } catch {
      /* best-effort */
    }

    return {
      result,
      loopResult: finalLoopResult ?? emptyLoopResult(result),
      episode,
      usedArchimedes,
      decision,
    };
  }

  /**
   * Returns aggregate episode statistics for this alternator's project.
   * Never throws.
   */
  async getStats(): Promise<EpisodeStats> {
    return episodeStore.getEpisodeStats(this.opts.projectRoot);
  }
}