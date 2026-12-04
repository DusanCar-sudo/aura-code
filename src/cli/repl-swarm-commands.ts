/**
 * REPL commands for the swarm: `:swarm`, `:swarm board`, `:swarm run <id>`.
 *
 * The swarm orchestrator (agent/swarm.ts) runs one agent loop per roster
 * entry on a board task — concurrent executions sharing one objective, each
 * seeing it through the lens of its own role. Until now it was reachable
 * only from the web client's board: the terminal advertised no command for
 * it, so a terminal session could never launch or inspect a swarm.
 *
 * Three spellings, one handler:
 *   :swarm              list board tasks that carry agent rosters
 *   :swarm board        render the board: columns, tiles, swarm rosters
 *   :swarm run <id>     run a task's swarm concurrently (same orchestrator
 *                       as the board's run button: agent/swarm.ts)
 *   :swarm help         this text
 *
 * Anything else prints usage — creating tasks is the board's job, not a
 * side effect of a listing command. `/swarm …` reaches here through the
 * REPL's toColonForm fold, so both spellings work.
 */

import type { Display } from './display.js';
import type { PermissionSystem } from '../safety/permissions.js';
import type { ProjectContext } from '../agent/context.js';
import type { LLMProvider } from '../providers/types.js';
import type { runSwarm } from '../agent/swarm.js';
import {
  addMember, checkStalls, createSwarmRecord, fallbackSwarmPlan, killMember,
  latestSwarmRecord, listSwarmRecords, loadSwarmRecord, mentionsOf, paintSwarmStatus, parseSwarmPlan,
  postMessage, readBoard, renderSwarmBoard, saveSwarmRecord, setMemberModel, setMemberStatus,
  swarmStatusLegend, waitForBoardPost, type SwarmPlan, type SwarmRecord,
} from '../agent/swarm-board.js';
import { formatSwarmLearning, formatSwarmMemory, learnFromSwarm, loadSwarmLearning, loadSwarmMemory, rememberSwarm } from '../agent/swarm-memory.js';
import { enterSwarmBoard } from './tui.js';

/** Open the interactive board (tab/f/z/enter/esc) when the TUI is live;
 *  returns false in a plain terminal, where printing the board is right. */
function openInteractiveBoard(ctx: SwarmCommandCtx, record: SwarmRecord): boolean {
  return enterSwarmBoard((view) => renderSwarmBoard(
    loadSwarmRecord(ctx.projectRoot, record.id) ?? record,
    { color: true, postLimit: view.hidePosts ? 0 : view.pane === 'posts' ? 27 : 5 },
  ));
}

export interface SwarmCommandCtx {
  projectRoot: string;
  context: ProjectContext;
  model: string;
  apiKey?: string;
  baseUrl?: string;
  permissions: PermissionSystem;
  display: Display;
  buildProvider: (display: Display, override?: { reasoningEffort?: string; maxTokens?: number }) => LLMProvider;
  /** Test seam: replaces the real concurrent runner. */
  swarmRunner?: typeof runSwarm;
  /** Called whenever a member changes state, so the TUI bottom bar can refresh. */
  onSwarmUpdate?: () => void;
}

function usage(display: Display): void {
  display.warning('Usage:');
  display.warning('  :swarm <task requirements>  coordinator plans a roster and launches the swarm');
  display.warning('  :swarm              list swarms + board tasks that carry agent rosters');
  display.warning('  :swarm board        render the latest swarm board');
  display.warning('  :swarm run <task-id> run a task\u2019s swarm concurrently');
  display.warning('  :swarm status|add|model|models|kill|post|read|wait|memory|show  board & roster controls');
  display.warning('  :swarm help         this text');
}

function printLines(ctx: SwarmCommandCtx, lines: string[]): void {
  for (const l of lines) ctx.display.warning(l);
}

/** Ask the coordinator model for a roster. Null when no model answers. */
async function planWithCoordinator(ctx: SwarmCommandCtx, goal: string, memoryBlock: string): Promise<SwarmPlan | null> {
  try {
    const provider = ctx.buildProvider(ctx.display);
    const res = await provider.complete(
      [
        'You are the coordinator of an agent swarm. Plan, do not execute.',
        'Reply with ONLY JSON: {"title":"short swarm title","members":[{"name":"kebab-name","brief":"public assignment for this worker, naming the files/area it owns"}]}',
        'Plan 2-6 workers with disjoint ownership whose work can run in parallel.',
        'Add a "verifier" member only if no member already verifies. Keep briefs concrete.',
        memoryBlock,
      ].join('\n\n'),
      [{ role: 'user', content: `Swarm goal:\n${goal}` }],
      [],
    );
    return parseSwarmPlan(res.text ?? '');
  } catch {
    return null;
  }
}

/** `:swarm` — list the board tasks that carry agent rosters. */
async function listSwarms(ctx: SwarmCommandCtx): Promise<void> {
  const { loadBoard } = await import('../board/store.js');
  const board = loadBoard(ctx.projectRoot);
  const swarmed = board.tasks.filter((t) => t.swarm && t.swarm.agents.length > 0);
  if (swarmed.length === 0) {
    ctx.display.warning('  No board tasks carry agent rosters. Add a roster on a tile, then :swarm run <id>.');
    return;
  }
  ctx.display.header(`  Swarm tasks — ${swarmed.length}`);
  for (const t of swarmed) {
    const agents = t.swarm!.agents.map((a) => a.name).join(', ');
    ctx.display.warning(`  ${t.id} [${t.column}] "${t.title}" — ${t.swarm!.agents.length} agents: ${agents}`);
  }
}

/** `:swarm board` / `/swarm board` — render columns, tiles, and swarm rosters.
 *  Every agent shows what it does (role/brief) with its status in colour:
 *  green running, red stopped, violet waiting, white done. The board prints
 *  into the scroll region — chat input at the bottom stays live. */
async function renderBoard(ctx: SwarmCommandCtx): Promise<void> {
  const { loadBoard } = await import('../board/store.js');
  const board = loadBoard(ctx.projectRoot);
  if (board.tasks.length === 0) {
    ctx.display.warning('  No swarm tasks on the board. Start one from the board, then :swarm run <id>.');
    return;
  }
  ctx.display.warning(`  ${swarmStatusLegend(true)}`);
  const cols = ['planning', 'execution', 'review', 'finished'] as const;
  for (const col of cols) {
    const tiles = board.tasks.filter((t) => t.column === col);
    ctx.display.header(`  ${col} — ${tiles.length}`);
    for (const t of tiles) {
      ctx.display.warning(`    ${t.id} "${t.title}"`);
      if (t.swarm && t.swarm.agents.length > 0) {
        for (const a of t.swarm.agents) {
          const status = a.status ?? 'pending';
          const mark = paintSwarmStatus(status, '●');
          const extra = a.summary ? ` — ${a.summary.slice(0, 100)}` : '';
          ctx.display.warning(`      ${mark} ${a.name} (${paintSwarmStatus(status, status)})${a.role ? ` — does: ${a.role.slice(0, 60)}` : ''}${extra}`);
        }
      }
    }
  }
}

/** Run the swarm on a task, persisting progress to the board like the web path does.
 *  With a swarmId, progress also lands on the shared swarm board: members go
 *  working, outcomes are posted as @coordinator [done]/[failed], a monitor
 *  posts [stall] for members gone quiet, and the run is remembered. */
async function runSwarmTask(ctx: SwarmCommandCtx, taskId: string, opts: { swarmId?: string; sharedContext?: string | ((agent: { name: string }) => string) } = {}): Promise<void> {
  const { loadBoard, updateTask, saveBoard } = await import('../board/store.js');
  const { runSwarm, mergeSwarmOutcomes } = await import('../agent/swarm.js');
  const runner = ctx.swarmRunner ?? runSwarm;
  const record: SwarmRecord | null = opts.swarmId ? loadSwarmRecord(ctx.projectRoot, opts.swarmId) : null;

  const board = loadBoard(ctx.projectRoot);
  const task = board.tasks.find((t) => t.id === taskId);
  if (!task) {
    ctx.display.warning(`  No board task ${taskId}.`);
    return;
  }
  if (!task.swarm || task.swarm.agents.length === 0) {
    ctx.display.warning(`  Task ${taskId} carries no agent roster. Add agents on the tile first.`);
    return;
  }

  const level = ctx.permissions.getLevel();
  const permission = level === 'read-only' || level === 'auto' ? level : 'normal';

  ctx.display.header(`  Swarm running on "${task.title}" — ${task.swarm.agents.length} agents…`);

  const persistAgent = (agentId: string, patch: { status?: string; summary?: string }) => {
    ctx.onSwarmUpdate?.();
    if (record) {
      try {
        const agent = task.swarm!.agents.find(a => a.id === agentId);
        if (agent) {
          setMemberStatus(record, agent.name, patch.status === 'running' ? 'working' : patch.status === 'done' ? 'done' : patch.status === 'failed' ? 'failed' : 'waiting');
          saveSwarmRecord(ctx.projectRoot, record);
        }
      } catch { /* board sync is best-effort */ }
    }
    try {
      const cur = loadBoard(ctx.projectRoot);
      const t = cur.tasks.find((x) => x.id === taskId);
      if (!t?.swarm) return;
      updateTask(cur, taskId, {
        swarm: {
          ...t.swarm,
          agents: t.swarm.agents.map((a) =>
            a.id === agentId
              ? {
                  ...a,
                  ...(patch.status ? { status: patch.status as typeof a.status } : {}),
                  ...(patch.summary !== undefined ? { summary: patch.summary } : {}),
                }
              : a,
          ),
        },
      });
      saveBoard(ctx.projectRoot, cur);
    } catch {
      /* progress writes are best-effort; the run itself is the truth */
    }
  };

  // Monitor: while the swarm runs, name members gone quiet past the stall
  // window on the board. Zero model calls — it only reads the record.
  const monitor = record
    ? setInterval(() => {
        try {
          const fresh = loadSwarmRecord(ctx.projectRoot, record.id);
          if (!fresh) return;
          for (const m of checkStalls(fresh, Date.now(), 10 * 60_000)) {
            m.stallReportedAt = Date.now();
            saveSwarmRecord(ctx.projectRoot, fresh);
            postMessage(ctx.projectRoot, fresh, 'monitor', `@coordinator [stall] ${m.name} has not posted yet; it may be stuck or out of quota.`);
          }
        } catch { /* monitor is best-effort */ }
      }, 30_000)
    : null;
  monitor?.unref?.();

  let outcomes;
  try {
    outcomes = await runner({
      task,
      context: ctx.context,
      model: task.model || ctx.model,
      ...(ctx.apiKey ? { apiKey: ctx.apiKey } : {}),
      ...(ctx.baseUrl ? { baseUrl: ctx.baseUrl } : {}),
      permission,
      allowedTools: null,
      onAgentUpdate: persistAgent,
      ...(opts.sharedContext ? { sharedContext: opts.sharedContext } : {}),
    });
  } catch (e) {
    if (monitor) clearInterval(monitor);
    ctx.display.warning(`  ✗ Swarm failed: ${e instanceof Error ? e.message : String(e)}`);
    return;
  }
  if (monitor) clearInterval(monitor);

  const merged = mergeSwarmOutcomes(outcomes);
  const after = loadBoard(ctx.projectRoot);
  updateTask(after, taskId, {
    column: 'finished',
    result: merged.summary,
    failed: !merged.success,
    attention: false,
  });
  saveBoard(ctx.projectRoot, after);

  ctx.display.success(`  ✓ Swarm finished: ${merged.success ? 'all agents succeeded' : 'with failures'} (${outcomes.length} agents)`);
  for (const o of outcomes) {
    ctx.display.warning(`    [${o.success ? '✓' : '✗'}] ${o.agent.name}: ${(o.summary || '').slice(0, 120)}`);
  }

  if (record) {
    const fresh = loadSwarmRecord(ctx.projectRoot, record.id) ?? record;
    // A member whose own report says the required source was inaccessible
    // is blocked, not done — an agent loop that completes a report about
    // being unable to check is not the task being executed.
    const blockedOf = (o: typeof outcomes[number]): boolean =>
      /\b(blocked|not verified|cannot access|can't reach|could not access|unable to access|requires? login|no .*token)\b/i.test(o.summary || '');
    for (const o of outcomes) {
      const tag = !o.success ? 'failed' : blockedOf(o) ? 'blocked' : 'done';
      postMessage(ctx.projectRoot, fresh, o.agent.name, `@coordinator [${tag}] ${(o.summary || '').slice(0, 500)}`);
    }
    const blockedCount = outcomes.filter(o => o.success && blockedOf(o)).length;
    const doneCount = outcomes.filter(o => o.success && !blockedOf(o)).length;
    if (blockedCount > 0) {
      postMessage(ctx.projectRoot, fresh, 'coordinator', `⚠ NOT DONE — ${blockedCount} member(s) blocked on inaccessible sources; ${doneCount}/${outcomes.length} delivered. The task is not executed until the blocked members can reach their source.`);
    } else {
      postMessage(ctx.projectRoot, fresh, 'coordinator', `✓ ${merged.success ? 'done' : 'finished with failures'} — ${doneCount}/${outcomes.length} members delivered.`);
    }
    try {
      const entry = {
        ts: Date.now(),
        swarmId: fresh.id,
        title: fresh.title,
        goal: fresh.goal,
        outcome: `${doneCount}/${outcomes.length} delivered`,
        workers: outcomes.map(o => ({ name: o.agent.name, success: o.success && !blockedOf(o), summary: (o.summary || '').slice(0, 300) })),
        files: merged.files,
      };
      rememberSwarm(ctx.projectRoot, entry);
      // Learn from it: reflected lessons + member track records for the
      // next swarm's coordinator and for each member's next prompt.
      const learning = learnFromSwarm(ctx.projectRoot, entry);
      postMessage(ctx.projectRoot, fresh, 'coordinator', `🧠 Learned ${learning.lessons.length} lesson(s) so far in this project — next swarm starts from them.`);
    } catch { /* memory is an enhancement, not the run */ }
    printLines(ctx, renderSwarmBoard(fresh, { color: true }));
  }
}

/** `:swarm <goal>` — coordinator plans, board is created, workers run. */
async function launchSwarm(ctx: SwarmCommandCtx, goal: string): Promise<void> {
  const { loadBoard, saveBoard, addTask } = await import('../board/store.js');
  const memoryBlock = [
    formatSwarmMemory(loadSwarmMemory(ctx.projectRoot)),
    formatSwarmLearning(ctx.projectRoot, goal),
  ].filter(Boolean).join('\n\n');
  const planned = await planWithCoordinator(ctx, goal, memoryBlock);
  const plan = planned ?? fallbackSwarmPlan(goal);

  const board = loadBoard(ctx.projectRoot);
  const task = addTask(board, {
    title: plan.title,
    notes: goal,
    column: 'execution',
    swarm: {
      strategy: 'parallel',
      agents: plan.members.map((m, i) => ({
        id: `swarm-agent-${i + 1}`, name: m.name, role: m.brief, icon: '🐝',
        ...(m.model ? { model: m.model } : {}), status: 'pending' as const,
      })),
    },
  } as never);
  saveBoard(ctx.projectRoot, board);

  const record = createSwarmRecord(ctx.projectRoot, {
    title: plan.title, goal, taskId: task.id,
    members: plan.members.map(m => ({ name: m.name, brief: m.brief, ...(m.model ? { model: m.model } : {}) })),
  });
  postMessage(ctx.projectRoot, record, 'coordinator', `Swarm "${plan.title}" — ${plan.members.length} members. Goal: ${goal}`);
  for (const m of plan.members) {
    postMessage(ctx.projectRoot, record, 'coordinator', `@${m.name} @${m.name} ${m.brief}`);
  }

  if (!planned) {
    ctx.display.warning('  Coordinator model unavailable — draft swarm created from a fallback roster (builder + verifier).');
    ctx.display.warning(`  Run it with :swarm run ${task.id}, or inspect :swarm board.`);
    printLines(ctx, renderSwarmBoard(record, { color: true }));
    return;
  }

  ctx.display.header(`  🐝 Swarm "${plan.title}" — coordinator assigned ${plan.members.length} members, running…`);
  const boardContext = [
    '## Shared swarm board (coordinator assignments)',
    ...record.posts.map(p => `#${p.seq} ${p.author}: ${p.text}`),
  ].join('\n');
  // Each member gets the shared memory plus its own lessons and track
  // record — a returning member is reminded what it did here last time.
  const sharedContext = (agent: { name: string }): string => [
    memoryBlock,
    formatSwarmLearning(ctx.projectRoot, goal, agent.name),
    boardContext,
  ].filter(Boolean).join('\n\n');
  await runSwarmTask(ctx, task.id, { swarmId: record.id, sharedContext });
}

function latestOrWarn(ctx: SwarmCommandCtx): SwarmRecord | null {
  const r = latestSwarmRecord(ctx.projectRoot);
  if (!r) ctx.display.warning('  No swarm yet in this project. Start one: :swarm <task requirements>');
  return r;
}

const RESERVED = ['board', 'run', 'help', 'status', 'add', 'kill', 'model', 'models', 'post', 'read', 'wait', 'show', 'memory', 'list'];

/** `:swarm …` handler. */
export async function handleSwarmCommand(
  input: string,
  ctx: SwarmCommandCtx,
): Promise<{ handled: true } | null> {
  const t = input.trim();
  if (t !== ':swarm' && !t.startsWith(':swarm ')) return null;
  const rest = t === ':swarm' ? '' : t.slice(':swarm '.length).trim();
  const word = rest.split(/\s+/)[0] ?? '';

  if (rest === '') {
    const records = listSwarmRecords(ctx.projectRoot);
    for (const r of records.slice(0, 10)) {
      ctx.display.warning(`  ${r.id} "${r.title}" — ${r.members.length} members, ${r.posts.length} posts`);
    }
    await listSwarms(ctx);
    return { handled: true };
  }
  if (rest === 'board') {
    const r = latestSwarmRecord(ctx.projectRoot);
    if (r && openInteractiveBoard(ctx, r)) {
      ctx.display.success('  🐝 Swarm board open — tab pane · enter hide posts · f follow · z zoom · j/k scroll · esc back to chat');
    } else if (r) printLines(ctx, renderSwarmBoard(r, { color: true }));
    else await renderBoard(ctx);
    return { handled: true };
  }
  if (rest === 'help') { usage(ctx.display); return { handled: true }; }
  if (word === 'show') {
    const r = loadSwarmRecord(ctx.projectRoot, rest.slice(4).trim()) ?? latestOrWarn(ctx);
    if (r && !openInteractiveBoard(ctx, r)) printLines(ctx, renderSwarmBoard(r, { color: true }));
    return { handled: true };
  }
  if (word === 'status') {
    const r = latestOrWarn(ctx);
    if (r && !openInteractiveBoard(ctx, r)) printLines(ctx, renderSwarmBoard(r, { postLimit: 5, color: true }));
    return { handled: true };
  }
  if (word === 'run') {
    const id = rest.slice(3).trim();
    if (!id) { ctx.display.warning('Usage: :swarm run <task-id> — see :swarm board for ids.'); return { handled: true }; }
    await runSwarmTask(ctx, id);
    return { handled: true };
  }
  if (word === 'add') {
    const r = latestOrWarn(ctx);
    if (!r) return { handled: true };
    const parts = rest.slice(3).trim().split(/\s+/);
    const name = (parts.shift() ?? '').replace(/^@/, '');
    let brief = parts.join(' ');
    let model: string | undefined;
    let workspace: 'inherit' | 'share' | 'branch' = 'inherit';
    brief = brief.replace(/--model\s+(\S+)/, (_m, v) => { model = v; return ''; }).trim();
    brief = brief.replace(/--workspace\s+(\S+)/, (_m, v) => { if (v === 'share' || v === 'branch') workspace = v; return ''; }).trim();
    if (!name || !brief) { ctx.display.warning('Usage: :swarm add <name> <brief> [--model m] [--workspace inherit|share|branch]'); return { handled: true }; }
    if (addMember(r, { name, brief, ...(model ? { model } : {}), workspace })) {
      saveSwarmRecord(ctx.projectRoot, r);
      if (r.taskId) {
        try {
          const { loadBoard, saveBoard, updateTask } = await import('../board/store.js');
          const b = loadBoard(ctx.projectRoot);
          const task = b.tasks.find(x => x.id === r.taskId);
          if (task) {
            updateTask(b, task.id, { swarm: { strategy: 'parallel', agents: [...(task.swarm?.agents ?? []), { id: `swarm-agent-${Date.now().toString(36)}`, name, role: brief, icon: '🐝', ...(model ? { model } : {}), status: 'pending' as const }] } });
            saveBoard(ctx.projectRoot, b);
          }
        } catch { /* record is the roster of truth */ }
      }
      postMessage(ctx.projectRoot, r, 'coordinator', `@${name} @${name} ${brief}`);
      ctx.display.success(`  🐝 ${name} added (${workspace}) — brief posted as #${r.posts[r.posts.length - 1]!.seq}. Run :swarm run ${r.taskId ?? '<task-id>'} to include it.`);
    } else ctx.display.warning(`  ${name} is already a member.`);
    return { handled: true };
  }
  if (word === 'kill') {
    const r = latestOrWarn(ctx);
    const name = rest.slice(4).trim().replace(/^@/, '');
    if (r && killMember(r, name)) { saveSwarmRecord(ctx.projectRoot, r); ctx.display.warning(`  ${name} killed — retired from the roster.`); }
    else if (r) ctx.display.warning(`  No member ${name}.`);
    return { handled: true };
  }
  if (word === 'models') {
    const r = latestOrWarn(ctx);
    if (r) for (const m of r.members) ctx.display.warning(`  🐝 ${m.name}: ${m.model ?? ctx.model} (${m.status})`);
    return { handled: true };
  }
  if (word === 'model') {
    const r = latestOrWarn(ctx);
    const [, name, model] = rest.split(/\s+/);
    if (!name || !model) { ctx.display.warning('Usage: :swarm model <name> <model>'); return { handled: true }; }
    if (r && setMemberModel(r, name.replace(/^@/, ''), model)) {
      saveSwarmRecord(ctx.projectRoot, r);
      postMessage(ctx.projectRoot, r, 'coordinator', `@${name.replace(/^@/, '')} model switched to ${model} (history and brief kept).`);
      ctx.display.success(`  ${name} → ${model}`);
    } else if (r) ctx.display.warning(`  No member ${name}.`);
    return { handled: true };
  }
  if (word === 'post') {
    const r = latestOrWarn(ctx);
    const text = rest.slice(4).trim();
    if (r && text) { const p = postMessage(ctx.projectRoot, r, 'coordinator', text); ctx.display.success(`  Posted #${p.seq}${mentionsOf(text).length ? ` → @${mentionsOf(text).join(', @')}` : ''}`); }
    return { handled: true };
  }
  if (word === 'read') {
    const r = latestOrWarn(ctx);
    if (r) {
      const arg = rest.slice(4).trim();
      const since = /^since\s+(\d+)$/.exec(arg);
      const seqs = /^#?(\d+(?:\s*,\s*\d+)*)$/.exec(arg);
      const posts = readBoard(r, since ? { since: Number(since[1]) } : seqs && arg ? { seqs: seqs[1]!.split(',').map(s => Number(s.trim())) } : {});
      if (!posts.length) ctx.display.warning('  No posts.');
      for (const p of posts) ctx.display.warning(`  #${p.seq} ${p.author}: ${p.text.slice(0, 200)}`);
    }
    return { handled: true };
  }
  if (word === 'wait') {
    const r = latestOrWarn(ctx);
    if (r) {
      const secs = Number(rest.slice(4).trim()) || 30;
      const since = r.posts[r.posts.length - 1]?.seq ?? 0;
      ctx.display.warning(`  swarm_wait since #${since} (${secs}s, zero tokens)…`);
      const p = await waitForBoardPost(ctx.projectRoot, r.id, since, { timeoutMs: secs * 1000 });
      ctx.display.warning(p ? `  Woke: #${p.seq} ${p.author}: ${p.text.slice(0, 200)}` : '  Timed out — no new posts.');
    }
    return { handled: true };
  }
  if (word === 'memory') {
    const entries = loadSwarmMemory(ctx.projectRoot);
    if (!entries.length) ctx.display.warning('  No swarm memory yet — finished swarms are remembered here.');
    for (const e of entries.slice(0, 10)) ctx.display.warning(`  [${new Date(e.ts).toISOString().slice(0, 10)}] "${e.title}" — ${e.outcome}: ${e.workers.map(w => `${w.name}=${w.success ? 'done' : 'FAILED'}`).join(', ')}`);
    const learning = loadSwarmLearning(ctx.projectRoot);
    const profiles = Object.values(learning.members);
    if (profiles.length) {
      ctx.display.header('  🧠 Swarm learning — member track records');
      for (const p of profiles) ctx.display.warning(`  ${p.name}: ${p.successes}/${p.runs} delivered${p.failures ? `, ${p.failures} failed` : ''}`);
    }
    for (const l of learning.lessons.slice(0, 8)) ctx.display.warning(`  [${l.kind}] ${l.lesson.slice(0, 180)}`);
    return { handled: true };
  }
  if (!RESERVED.includes(word)) {
    await launchSwarm(ctx, rest);
    return { handled: true };
  }
  usage(ctx.display);
  return { handled: true };
}
