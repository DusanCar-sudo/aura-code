/**
 * The swarm orchestrator — where a board task carrying an agent roster stops
 * being a label and becomes concurrent executions.
 *
 * A task with `swarm.agents` runs one agent loop per roster entry. The
 * `parallel` strategy launches them all at once: they share an objective and
 * a project context, and their outcomes are merged onto the tile. Pipeline
 * and hierarchical strategies are declared by the UI but not yet orchestrated
 * — a task that asks for one still runs its agents in parallel rather than
 * doing nothing, because agents that run are worth more than a strategy that
 * is waited for.
 *
 * Concurrency is the point here, and it is also the hazard: several
 * write-capable agents editing one working tree can collide. That is an
 * inherent property of a parallel swarm rather than a bug in it — the
 * operator chose the roster. The single-writer queue that guards ordinary
 * board runs deliberately does not extend into the swarm.
 */

import type { BoardTask, SwarmAgent } from '../board/types.js';
import { taskPrompt } from '../board/store.js';

import { runAgentLoop } from './loop.js';
import { createProvider } from '../providers/factory.js';
import { PermissionSystem } from '../safety/permissions.js';
import { SessionBudget } from './session-budget.js';
import type { ProjectContext } from './context.js';
import type { Display } from '../cli/display.js';

export type SwarmPermission = 'read-only' | 'normal' | 'auto';

export interface SwarmAgentOutcome {
  agent: SwarmAgent;
  success: boolean;
  summary: string;
  files: string[];
  /** True when the agent reported [blocked] (inaccessible source, missing login). */
  blocked?: boolean;
}

/** Progress and completion are pushed to the caller as the swarm runs. */
export type SwarmAgentUpdateFn = (agentId: string, patch: Partial<SwarmAgent>) => void;

export interface SwarmRunOptions {
  task: BoardTask;
  context: ProjectContext;
  model: string;
  apiKey?: string;
  baseUrl?: string;
  permission: SwarmPermission;
  allowedTools?: string[] | null;
  onAgentUpdate: SwarmAgentUpdateFn;
  /** Polled while agents run; true aborts everything (the tile left execution). */
  shouldStop?: () => boolean;
  /** Swarm memory + board context appended to every agent's prompt.
   *  A function gives each agent its own slice — its lessons and track
   *  record — which is how a member learns across swarms. */
  sharedContext?: string | ((agent: SwarmAgent) => string);
  /** Wall-clock cap per agent; a stuck agent is aborted and reported, not waited on forever. */
  agentTimeoutMs?: number;
}

/**
 * A role-scoped prompt. Every agent sees the same objective; what differs is
 * who it is supposed to be, which is what makes concurrent runs a swarm
 * rather than the same call made twice.
 */
export function agentPrompt(agent: SwarmAgent, task: BoardTask, sharedContext?: string | ((agent: SwarmAgent) => string)): string {
  if (typeof sharedContext === 'function') sharedContext = sharedContext(agent);
  const base = taskPrompt(task);
  const role = agent.role?.trim();
  const scoped = !role ? base : [
    `You are ${agent.name}, one member of a parallel agent swarm working a shared objective.`,
    `Your role in the swarm: ${role}. Work within that role and deliver your part of the outcome.`,
    'Coordinate in public: your final summary is posted to the shared swarm board for @coordinator and the other members.',
    'Report [blocked], not [done], when a required source is inaccessible (login, missing token, gated UI): say what blocked you and what would unblock it. Never present memory, browser history, or guesses as a substitute for checking the source itself.',
    '',
    base,
  ].join('\n');
  // Shared context (swarm memory + the coordinator's assignment posts) is
  // what makes members of one swarm share a past instead of merely a goal.
  return sharedContext?.trim() ? `${scoped}\n\n${sharedContext.trim()}` : scoped;
}

/** An agent that ran fine but said it could not reach a required source. */
export function isBlocked(o: SwarmAgentOutcome): boolean {
  return o.blocked === true || /^\s*\[blocked\]/i.test(o.summary ?? '');
}

/**
 * Fold per-agent outcomes into one tile result. Partial success counts as
 * success — a swarm where 3 of 4 agents delivered has 3 deliverables — but
 * the summary says plainly who did not, because a merged report that hides a
 * failed agent trains people to stop reading it.
 */
export function mergeSwarmOutcomes(outcomes: SwarmAgentOutcome[]): {
  summary: string;
  success: boolean;
  files: string[];
} {
  const done = outcomes.filter((o) => o.success && !isBlocked(o));
  const failed = outcomes.filter((o) => !o.success);
  const blocked = outcomes.filter((o) => o.success && isBlocked(o));
  const files = [...new Set(outcomes.flatMap((o) => o.files))].filter(Boolean);

  const header = `🐝 Swarm finished: ${done.length}/${outcomes.length} agents completed`
    + (blocked.length ? `, ${blocked.length} blocked` : '')
    + (failed.length ? `, ${failed.length} failed` : '') + '.';
  const sections = outcomes.map((o) => {
    const icon = o.agent.icon || '•';
    const mark = !o.success ? '✗' : isBlocked(o) ? '⚠ blocked' : '✓';
    const modelTag = o.agent.model ? ` \`${o.agent.model}\`` : '';
    const body = o.summary?.trim() || (o.success ? '(no summary)' : '(agent failed)');
    return `### ${icon} ${o.agent.name}${modelTag} ${mark}\n${body}`;
  });

  return {
    summary: [header, '', ...sections].join('\n\n'),
    success: done.length + blocked.length > 0 && done.length > 0,
    files,
  };
}

/** A display that goes nowhere — swarm agents report through the board, not the chat stream. */
function silentDisplay(): Display {
  const noop = () => {};
  return {
    agentThinking: noop, streamText: noop, streamEnd: noop,
    toolStart: noop, toolCall: noop, toolResult: noop, toolBlocked: noop,
    warning: noop, success: noop, error: noop, header: noop, summary: noop,
    showPlan: noop, stepStarted: noop, stepCompleted: noop,
  };
}

const SUMMARY_SLICE = 2000;
const DEFAULT_AGENT_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Run every agent on the task concurrently and report per-agent progress
 * through `onAgentUpdate` as it happens. Resolves when all agents settle.
 */
export async function runSwarm(opts: SwarmRunOptions): Promise<SwarmAgentOutcome[]> {
  const { task, context, model, apiKey, baseUrl, permission, allowedTools, onAgentUpdate } = opts;

  const agents = task.swarm?.agents ?? [];
  const strategy = task.swarm?.strategy ?? 'parallel';
  const timeoutMs = opts.agentTimeoutMs ?? DEFAULT_AGENT_TIMEOUT_MS;
  const controllers = new Map<string, AbortController>();
  let stopped = false;

  // The tile being pulled back out of execution is the stop signal — the
  // operator's STOP button already rewrites the column, so the swarm watches
  // the board instead of needing a protocol method of its own.
  const stopPoll = opts.shouldStop
    ? setInterval(() => {
        if (opts.shouldStop?.()) {
          stopped = true;
          for (const c of controllers.values()) c.abort();
        }
      }, 2000)
    : null;
  if (stopPoll) stopPoll.unref?.();

  /** Run one agent; `handoff` is extra context (previous stage, lead plan). */
  const runOne = async (agent: SwarmAgent, handoff = ''): Promise<SwarmAgentOutcome> => {
    const abort = new AbortController();
    controllers.set(agent.id, abort);
    if (stopped) abort.abort();
    onAgentUpdate(agent.id, { status: 'running' });
    let timedOut = false;
    const timer = timeoutMs > 0
      ? setTimeout(() => { timedOut = true; abort.abort(); }, timeoutMs)
      : null;
    timer?.unref?.();

    try {
      // The agent's own model wins; the task's model is the fallback. Each
      // agent resolves its own key through the same factory routing, so a
      // mixed swarm talks to a mixed set of providers. The task-level key is
      // only handed to agents on the task's own model — an OpenRouter key
      // must never ride along to an agent that is talking to Zhipu.
      const agentModel = agent.model?.trim() || model;
      const inheritedKey = agentModel === model ? apiKey : undefined;
      const provider = createProvider({ model: agentModel, ...(inheritedKey ? { apiKey: inheritedKey } : {}), ...(baseUrl ? { baseUrl } : {}) });
      const result = await runAgentLoop({
        provider,
        task: agentPrompt(agent, task, opts.sharedContext) + (handoff ? `\n\n${handoff}` : ''),
        context,
        permissions: new PermissionSystem(permission),
        display: silentDisplay(),
        ...(allowedTools ? { allowedTools } : {}),
        budget: new SessionBudget({}),
        initialHistory: [],
        abortSignal: abort.signal,
      });
      // Modified files come from the tool-call log, the same derivation the
      // single-session path uses — the loop does not report them directly.
      const files = Array.from(new Set(
        result.toolCallLog
          .filter((t) => (t.name === 'write_file' || t.name === 'edit_file') && typeof t.input?.path === 'string')
          .map((t) => String(t.input.path)),
      ));
      const summary = result.summary.slice(0, SUMMARY_SLICE);
      return {
        agent,
        success: result.success && !timedOut,
        summary: timedOut ? `Timed out after ${Math.round(timeoutMs / 1000)}s. ${summary}`.trim() : summary,
        files,
        ...(/^\s*\[blocked\]/i.test(summary) ? { blocked: true } : {}),
      };
    } catch (e) {
      return {
        agent,
        success: false,
        summary: timedOut
          ? `Timed out after ${Math.round(timeoutMs / 1000)}s.`
          : abort.signal.aborted
            ? 'Stopped by operator.'
            : (e instanceof Error ? e.message : String(e)).slice(0, SUMMARY_SLICE),
        files: [],
      };
    } finally {
      if (timer) clearTimeout(timer);
      controllers.delete(agent.id);
    }
  };

  const skipped = (agent: SwarmAgent, why: string): SwarmAgentOutcome => ({
    agent, success: false, summary: why, files: [],
  });

  let outcomes: SwarmAgentOutcome[];
  try {
    if (strategy === 'pipeline') {
      outcomes = [];
      let carry = '';
      for (const agent of agents) {
        const prev = outcomes[outcomes.length - 1];
        if (stopped || (prev && !prev.success)) {
          outcomes.push(skipped(agent, stopped ? 'Stopped by operator.' : `Skipped: stage "${prev?.agent.name}" did not finish.`));
          continue;
        }
        const out = await runOne(agent, carry);
        outcomes.push(out);
        carry = pipelineHandoff(out);
      }
    } else if (strategy === 'hierarchical' && agents.length > 1) {
      const [lead, ...workers] = agents;
      const plan = await runOne(lead!, 'You are the LEAD. Do not implement: break the objective into one clear, non-overlapping assignment per worker (' + workers.map((w) => w.name).join(', ') + ') and reply with that plan.');
      if (!plan.success || stopped) {
        outcomes = [plan, ...workers.map((w) => skipped(w, 'Skipped: the lead did not produce a plan.'))];
      } else {
        const planText = `The lead's plan (follow your own part, do not do others'):\n${plan.summary}`;
        const results = await Promise.all(workers.map((w) => runOne(w, planText)));
        const review = await runOne(lead!, 'Review the workers\' results below. Reply with a short synthesis: what is done, what is wrong, what remains.\n\n' + results.map((r) => `## ${r.agent.name} (${r.success ? 'ok' : 'failed'})\n${r.summary}`).join('\n\n'));
        outcomes = [{ ...review, files: [...new Set([...review.files, ...results.flatMap((r) => r.files)])] }, ...results];
      }
    } else {
      const settled = await Promise.allSettled(agents.map((a) => runOne(a)));
      outcomes = settled.map((r, i) => r.status === 'fulfilled'
        ? r.value
        : skipped(agents[i]!, r.reason instanceof Error ? r.reason.message : String(r.reason)));
    }
  } finally {
    if (stopPoll) clearInterval(stopPoll);
  }

  // Push final per-agent state so the tile carries who did what even if the
  // merged write below is the only other survivor.
  for (const o of outcomes) {
    onAgentUpdate(o.agent.id, {
      status: o.success ? 'done' : 'failed',
      summary: o.summary.slice(0, 400),
    });
  }

  return outcomes;
}

/** What the next pipeline stage is told about the previous stage's work. */
export function pipelineHandoff(o: SwarmAgentOutcome): string {
  const files = o.files.length ? `\nFiles it changed: ${o.files.join(', ')}` : '';
  return `Previous stage (${o.agent.name}) finished with this result — build on it, do not redo it:\n${o.summary}${files}`;
}
