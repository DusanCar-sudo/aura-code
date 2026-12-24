import type {
  AlternationDecision,
  CompetenceLevel,
  Episode,
  ArchimedesConfig,
} from './types.js';
import { DEFAULT_ARCHIMEDES_CONFIG } from './types.js';

// ─────────────────────────────────────────────────────────────────────────────
// Constants
// ─────────────────────────────────────────────────────────────────────────────

/** Large model used when Archimedes is not trusted or is disabled. */
export const DEFAULT_FALLBACK_MODEL = 'claude-sonnet-4-5-20251001';

/** Default failure count before `shouldFineTune` returns true. */
export const DEFAULT_MIN_FAILURES = 20;

/** Maximum exemplars kept per competence pattern. */
const MAX_EXAMPLES = 10;

/** Minimum token-overlap ratio to treat two tasks as similar. */
const SIMILARITY_THRESHOLD = 0.35;

// ─────────────────────────────────────────────────────────────────────────────
// Internal helpers (pure, no I/O)
// ─────────────────────────────────────────────────────────────────────────────

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

function safeConfig(config: ArchimedesConfig): ArchimedesConfig {
  return {
    modelName: config?.modelName ?? DEFAULT_ARCHIMEDES_CONFIG.modelName,
    // Backend selection must survive normalisation — dropping it here would
    // silently re-route an LM Studio config back to Ollama's port.
    ...(config?.backend ? { backend: config.backend } : {}),
    ollamaBaseUrl: config?.ollamaBaseUrl ?? DEFAULT_ARCHIMEDES_CONFIG.ollamaBaseUrl,
    lmstudioBaseUrl: config?.lmstudioBaseUrl ?? DEFAULT_ARCHIMEDES_CONFIG.lmstudioBaseUrl,
    competenceThreshold: clamp01(
      config?.competenceThreshold ?? DEFAULT_ARCHIMEDES_CONFIG.competenceThreshold,
    ),
    minAttempts: Math.max(0, config?.minAttempts ?? DEFAULT_ARCHIMEDES_CONFIG.minAttempts),
    enabled: config?.enabled ?? DEFAULT_ARCHIMEDES_CONFIG.enabled,
    epsilonProbeRate: clamp01(
      config?.epsilonProbeRate ?? DEFAULT_ARCHIMEDES_CONFIG.epsilonProbeRate,
    ),
    deadlineMs: Math.max(
      1,
      config?.deadlineMs ?? DEFAULT_ARCHIMEDES_CONFIG.deadlineMs ?? 180_000,
    ),
    // Like `backend`, this must survive normalisation — dropping it would
    // silently hand verification back to the model that wrote the answer.
    ...(config?.verifierModel ? { verifierModel: config.verifierModel } : {}),
  };
}

function tokenize(text: string): string[] {
  if (typeof text !== 'string') return [];
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(t => t.length > 2);
}

function similarity(a: string, b: string): number {
  const ta = new Set(tokenize(a));
  const tb = new Set(tokenize(b));
  if (ta.size === 0 || tb.size === 0) return 0;
  let intersection = 0;
  for (const t of ta) {
    if (tb.has(t)) intersection++;
  }
  const union = ta.size + tb.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function tasksSimilar(task: string, other: string): boolean {
  const na = task.trim().toLowerCase();
  const nb = other.trim().toLowerCase();
  if (!na || !nb) return false;
  if (na === nb) return true;
  if (na.includes(nb) || nb.includes(na)) return true;
  return similarity(na, nb) >= SIMILARITY_THRESHOLD;
}

/**
 * Derives a stable pattern key from a task string and optional category.
 * Exported so the cost log can tag rows with the same key competence uses.
 */
export function derivePatternKey(task: string, category?: string): string {
  const tokens = tokenize(task).slice(0, 8);
  const slug = tokens.join('_') || 'generic';
  const cat = category ?? 'other';
  return `${cat}:${slug}`;
}

function safeEpisodes(episodes: Episode[]): Episode[] {
  if (!Array.isArray(episodes)) return [];
  return episodes.filter(
    e => e && typeof e.task === 'string' && typeof e.archimedesAttempted === 'boolean',
  );
}

/**
 * An attempted episode is only evidence about the SMALL MODEL when the pipeline
 * actually judged its answer. `abstain` (unparseable verifier reply) and
 * `unreachable` (verifier call failed or timed out) say nothing about the model
 * — the attempt was simply never adjudicated. Counting them as failures lets a
 * flaky verifier endpoint drag good patterns below the competence gate, so they
 * are excluded from competence math entirely: neither numerator nor denominator
 * moves. `reject`, and episodes with no verdict at all (no usable output,
 * deadline, error), remain genuine model failures.
 */
function isInconclusiveAttempt(e: Episode): boolean {
  return (
    !e.archimedesSucceeded &&
    (e.verifierVerdict === 'abstain' || e.verifierVerdict === 'unreachable')
  );
}

function buildLevelFromEpisodes(
  pattern: string,
  matched: Episode[],
): CompetenceLevel {
  const attempted = matched.filter(e => e.archimedesAttempted);
  const inconclusive = attempted.filter(isInconclusiveAttempt);
  const conclusive = attempted.filter(e => !isInconclusiveAttempt(e));
  const successes = conclusive.filter(e => e.archimedesSucceeded);
  const attemptCount = conclusive.length;
  const successRate = attemptCount === 0 ? 0 : successes.length / attemptCount;
  const examples = attempted
    .slice(-MAX_EXAMPLES)
    .map(e => ({ task: e.task, succeeded: e.archimedesSucceeded }));
  const lastUpdated = attempted.reduce(
    (max, e) => Math.max(max, e.timestamp ?? 0),
    0,
  );
  return {
    taskPattern: pattern,
    successRate: clamp01(successRate),
    attemptCount,
    ...(inconclusive.length > 0 ? { inconclusiveCount: inconclusive.length } : {}),
    lastUpdated: lastUpdated || Date.now(),
    examples,
  };
}

function safeDecision(partial: Partial<AlternationDecision>): AlternationDecision {
  return {
    useArchimedes: partial.useArchimedes ?? true,
    reason: partial.reason ?? 'Defaulting to Archimedes (safe fallback).',
    confidence: clamp01(partial.confidence ?? 0),
    competenceLevel: partial.competenceLevel,
    fallbackModel: partial.fallbackModel ?? DEFAULT_FALLBACK_MODEL,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// assessCompetence
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Decides whether the current task should be routed to Archimedes or escalated to
 * the large model, based on historical episodes and configuration thresholds.
 *
 * Never throws — returns a conservative `AlternationDecision` on bad input.
 */
export function assessCompetence(
  episodes: Episode[],
  task: string,
  config: ArchimedesConfig,
): AlternationDecision {
  try {
    const cfg = safeConfig(config);
    const fallbackModel = DEFAULT_FALLBACK_MODEL;

    if (!cfg.enabled) {
      return safeDecision({
        useArchimedes: false,
        reason: 'Archimedes alternation is disabled in configuration.',
        confidence: 1,
        fallbackModel,
      });
    }

    const safeTask = typeof task === 'string' ? task : '';
    const list = safeEpisodes(episodes);
    const matched = list.filter(e => tasksSimilar(safeTask, e.task));
    const pattern = derivePatternKey(
      safeTask,
      matched[0]?.taskCategory ?? 'other',
    );
    const level = buildLevelFromEpisodes(pattern, matched);

    if (level.attemptCount < cfg.minAttempts) {
      return safeDecision({
        useArchimedes: true,
        reason: `Only ${level.attemptCount} prior attempt(s) for this pattern (minimum ${cfg.minAttempts}) — giving Archimedes a chance to learn.`,
        confidence: clamp01(0.3 + level.attemptCount / Math.max(cfg.minAttempts, 1) * 0.3),
        competenceLevel: level,
        fallbackModel,
      });
    }

    if (level.successRate >= cfg.competenceThreshold) {
      return safeDecision({
        useArchimedes: true,
        reason: `Archimedes success rate ${(level.successRate * 100).toFixed(0)}% meets threshold ${(cfg.competenceThreshold * 100).toFixed(0)}% for pattern "${pattern}".`,
        confidence: clamp01(level.successRate * Math.min(1, level.attemptCount / 10)),
        competenceLevel: level,
        fallbackModel,
      });
    }

    return safeDecision({
      useArchimedes: false,
      reason: `Archimedes success rate ${(level.successRate * 100).toFixed(0)}% below threshold ${(cfg.competenceThreshold * 100).toFixed(0)}% after ${level.attemptCount} attempt(s) — escalating to large model.`,
      confidence: clamp01((1 - level.successRate) * Math.min(1, level.attemptCount / 10)),
      competenceLevel: level,
      fallbackModel,
    });
  } catch {
    return safeDecision({
      useArchimedes: true,
      reason: 'Assessment error — defaulting to Archimedes attempt.',
      confidence: 0,
    });
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// updateCompetence
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Merges one completed episode into the competence map.
 * Never throws — returns the previous list unchanged on invalid input.
 */
export function updateCompetence(
  existing: CompetenceLevel[],
  episode: Episode,
): CompetenceLevel[] {
  try {
    if (!episode?.archimedesAttempted) return Array.isArray(existing) ? [...existing] : [];
    // Verifier abstain/unreachable: the answer was never judged — there is
    // nothing to learn about the model, so the level stays untouched.
    if (isInconclusiveAttempt(episode)) return Array.isArray(existing) ? [...existing] : [];

    const list = Array.isArray(existing) ? [...existing] : [];
    const pattern = derivePatternKey(episode.task ?? '', episode.taskCategory);
    const idx = list.findIndex(l => l.taskPattern === pattern);
    const prev = idx >= 0 ? list[idx] : undefined;

    const examples = [
      ...(prev?.examples ?? []),
      { task: episode.task, succeeded: episode.archimedesSucceeded },
    ].slice(-MAX_EXAMPLES);

    const attemptCount = (prev?.attemptCount ?? 0) + 1;
    const prevSuccesses = Math.round((prev?.successRate ?? 0) * (prev?.attemptCount ?? 0));
    const newSuccesses = prevSuccesses + (episode.archimedesSucceeded ? 1 : 0);
    const successRate = attemptCount === 0 ? 0 : newSuccesses / attemptCount;

    const updated: CompetenceLevel = {
      taskPattern: pattern,
      successRate: clamp01(successRate),
      attemptCount,
      lastUpdated: episode.timestamp ?? Date.now(),
      examples,
    };

    if (idx >= 0) {
      list[idx] = updated;
      return list;
    }
    return [...list, updated];
  } catch {
    return Array.isArray(existing) ? [...existing] : [];
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// getCompetenceReport
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Summarises Archimedes performance grouped by `taskCategory`.
 * Never throws — returns an empty array on invalid input.
 */
export function getCompetenceReport(
  episodes: Episode[],
): { category: string; successRate: number; count: number }[] {
  try {
    const list = safeEpisodes(episodes);
    const buckets = new Map<string, { successes: number; count: number }>();

    for (const ep of list) {
      if (!ep.archimedesAttempted || isInconclusiveAttempt(ep)) continue;
      const cat = ep.taskCategory ?? 'other';
      const b = buckets.get(cat) ?? { successes: 0, count: 0 };
      b.count += 1;
      if (ep.archimedesSucceeded) b.successes += 1;
      buckets.set(cat, b);
    }

    return Array.from(buckets.entries())
      .map(([category, { successes, count }]) => ({
        category,
        successRate: clamp01(count === 0 ? 0 : successes / count),
        count,
      }))
      .sort((a, b) => b.count - a.count);
  } catch {
    return [];
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// shouldFineTune
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Returns true when enough Archimedes failures have accumulated to justify a
 * fine-tune pass. A failure is an episode where Archimedes was attempted but did
 * not succeed (large model intervened or reviewer rejected).
 *
 * Never throws — returns false on invalid input.
 */
export function shouldFineTune(
  episodes: Episode[],
  minFailures: number = DEFAULT_MIN_FAILURES,
): boolean {
  try {
    const threshold = Math.max(1, minFailures ?? DEFAULT_MIN_FAILURES);
    const list = safeEpisodes(episodes);
    // Verifier outages are not model failures — they must not feed the
    // fine-tune trigger.
    const failures = list.filter(
      e => e.archimedesAttempted && !e.archimedesSucceeded && !isInconclusiveAttempt(e),
    ).length;
    return failures >= threshold;
  } catch {
    return false;
  }
}