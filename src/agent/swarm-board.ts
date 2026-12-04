/**
 * The swarm board — a coordinator and named workers coordinating in public
 * around one shared message board, Antigravity-style, plus the thing that
 * system does not have: the board and its outcomes persist under the project
 * (`.aura/swarms/`), so a swarm can be inspected, resumed and remembered
 * after the process that launched it is gone.
 *
 * Primitives:
 *  - Roster & lifecycle: members are named, briefed, optionally model-pinned
 *    and workspace-scoped (inherit/share/branch); status is working /
 *    waiting / stopped / killed, and a waiting member's model can be
 *    switched live (quota recovery without losing its brief or board).
 *  - Shared board: every post gets a sequential `#seq`; readers ask for
 *    posts `since` a seq, specific seqs, or only posts mentioning them.
 *  - Zero-token sleep: waitForBoardPost polls the board file and wakes on a
 *    relevant post — no model call is made while waiting.
 *  - Monitor: checkStalls names working members who have gone quiet, so the
 *    coordinator can post a [stall] nudge instead of discovering it later.
 */
import * as fs from 'fs';
import * as path from 'path';

export type SwarmWorkspace = 'inherit' | 'share' | 'branch';
export type SwarmMemberStatus = 'working' | 'waiting' | 'stopped' | 'killed' | 'failed' | 'done' | 'blocked';

export interface SwarmMember {
  name: string;
  brief: string;
  model?: string;
  workspace: SwarmWorkspace;
  status: SwarmMemberStatus;
  startedAt?: number;
  lastPostAt?: number;
  stallReportedAt?: number;
}

export interface SwarmPost {
  seq: number;
  ts: number;
  author: string;
  text: string;
}

export interface SwarmRecord {
  id: string;
  title: string;
  goal: string;
  taskId?: string;
  createdAt: number;
  updatedAt: number;
  members: SwarmMember[];
  posts: SwarmPost[];
}

export function swarmsDir(projectRoot: string): string {
  return path.join(projectRoot, '.aura', 'swarms');
}

function recordPath(projectRoot: string, id: string): string {
  return path.join(swarmsDir(projectRoot), `${id}.json`);
}

export function createSwarmRecord(
  projectRoot: string,
  input: { title: string; goal: string; members: Array<{ name: string; brief: string; model?: string; workspace?: SwarmWorkspace }>; taskId?: string },
): SwarmRecord {
  const now = Date.now();
  const record: SwarmRecord = {
    id: `swarm-${now.toString(36)}`,
    title: input.title || 'Swarm',
    goal: input.goal,
    ...(input.taskId ? { taskId: input.taskId } : {}),
    createdAt: now,
    updatedAt: now,
    members: input.members.map(m => ({
      name: m.name, brief: m.brief, ...(m.model ? { model: m.model } : {}),
      workspace: m.workspace ?? 'inherit', status: 'waiting' as const,
    })),
    posts: [],
  };
  saveSwarmRecord(projectRoot, record);
  return record;
}

export function saveSwarmRecord(projectRoot: string, record: SwarmRecord): void {
  record.updatedAt = Date.now();
  fs.mkdirSync(swarmsDir(projectRoot), { recursive: true });
  fs.writeFileSync(recordPath(projectRoot, record.id), JSON.stringify(record, null, 2), 'utf8');
}

export function loadSwarmRecord(projectRoot: string, id: string): SwarmRecord | null {
  try {
    return JSON.parse(fs.readFileSync(recordPath(projectRoot, id), 'utf8')) as SwarmRecord;
  } catch { return null; }
}

/** All swarm records for a project, newest first. Never throws. */
export function listSwarmRecords(projectRoot: string): SwarmRecord[] {
  let files: string[];
  try { files = fs.readdirSync(swarmsDir(projectRoot)).filter(f => f.endsWith('.json')); }
  catch { return []; }
  const out: SwarmRecord[] = [];
  for (const f of files) {
    const r = loadSwarmRecord(projectRoot, f.replace(/\.json$/, ''));
    if (r) out.push(r);
  }
  return out.sort((a, b) => b.createdAt - a.createdAt);
}

export function latestSwarmRecord(projectRoot: string): SwarmRecord | null {
  return listSwarmRecords(projectRoot)[0] ?? null;
}

export function mentionsOf(text: string): string[] {
  return [...text.matchAll(/@([a-zA-Z0-9][a-zA-Z0-9_-]*)/g)].map(m => m[1]!);
}

/** Append a post; the board assigns the next sequential `#seq`. */
export function postMessage(projectRoot: string, record: SwarmRecord, author: string, text: string): SwarmPost {
  const post: SwarmPost = {
    seq: (record.posts[record.posts.length - 1]?.seq ?? 0) + 1,
    ts: Date.now(),
    author,
    text: text.trim(),
  };
  record.posts.push(post);
  const member = record.members.find(m => m.name === author);
  if (member) {
    member.lastPostAt = post.ts;
    if (/\[done\]/i.test(text)) member.status = 'done';
    else if (/\[blocked\]/i.test(text)) member.status = 'blocked';
    else if (/\[failed\]/i.test(text)) member.status = 'failed';
    else if (member.status === 'working') member.status = 'waiting';
  }
  saveSwarmRecord(projectRoot, record);
  return post;
}

/** Posts after `since`, or the specific `seqs`, optionally only posts that
 *  mention `forMember` (or @all). This is read_board. */
export function readBoard(record: SwarmRecord, opts: { since?: number; seqs?: number[]; forMember?: string } = {}): SwarmPost[] {
  let posts = record.posts;
  if (opts.seqs?.length) posts = posts.filter(p => opts.seqs!.includes(p.seq));
  else if (opts.since !== undefined) posts = posts.filter(p => p.seq > opts.since!);
  if (opts.forMember) {
    posts = posts.filter(p => {
      const m = mentionsOf(p.text);
      return m.includes(opts.forMember!) || m.includes('all');
    });
  }
  return posts;
}

/**
 * swarm_wait: sleep at zero token cost until a relevant post lands.
 * Polls the persisted board — no provider call happens in here — and
 * resolves with the first matching post, or null on timeout.
 */
export async function waitForBoardPost(
  projectRoot: string,
  swarmId: string,
  since: number,
  opts: { timeoutMs?: number; pollMs?: number; forMember?: string } = {},
): Promise<SwarmPost | null> {
  const deadline = Date.now() + (opts.timeoutMs ?? 30_000);
  const pollMs = opts.pollMs ?? 250;
  for (;;) {
    const record = loadSwarmRecord(projectRoot, swarmId);
    if (record) {
      const found = readBoard(record, { since, ...(opts.forMember ? { forMember: opts.forMember } : {}) })[0];
      if (found) return found;
    }
    if (Date.now() >= deadline) return null;
    await new Promise(r => setTimeout(r, pollMs));
  }
}

/** Working members who have neither posted nor finished inside `stallMs`. */
export function checkStalls(record: SwarmRecord, now: number, stallMs: number): SwarmMember[] {
  return record.members.filter(m =>
    m.status === 'working'
    && !m.stallReportedAt
    && now - (m.lastPostAt ?? m.startedAt ?? record.createdAt) > stallMs);
}

export function addMember(record: SwarmRecord, member: { name: string; brief: string; model?: string; workspace?: SwarmWorkspace }): boolean {
  if (record.members.some(m => m.name === member.name)) return false;
  record.members.push({
    name: member.name, brief: member.brief, ...(member.model ? { model: member.model } : {}),
    workspace: member.workspace ?? 'inherit', status: 'waiting',
  });
  return true;
}

export function killMember(record: SwarmRecord, name: string): boolean {
  const m = record.members.find(x => x.name === name);
  if (!m) return false;
  m.status = 'killed';
  return true;
}

/** Live model switch: the member keeps its brief, board and history. */
export function setMemberModel(record: SwarmRecord, name: string, model: string): boolean {
  const m = record.members.find(x => x.name === name);
  if (!m) return false;
  m.model = model;
  return true;
}

export function setMemberStatus(record: SwarmRecord, name: string, status: SwarmMemberStatus): void {
  const m = record.members.find(x => x.name === name);
  if (!m) return;
  m.status = status;
  if (status === 'working' && !m.startedAt) m.startedAt = Date.now();
}

// ── Status colours (fixed spec, every surface) ─────────────────────────────
// green = running, red = stopped, violet = waiting, white = done.

export type SwarmStatusKind = 'running' | 'stopped' | 'waiting' | 'done';

export function swarmStatusKind(status: string): SwarmStatusKind {
  switch (status) {
    case 'working': case 'running': return 'running';
    case 'done': return 'done';
    case 'stopped': case 'failed': case 'killed': return 'stopped';
    default: return 'waiting'; // waiting, pending, blocked, unknown
  }
}

const KIND_ANSI: Record<SwarmStatusKind, string> = {
  running: '\x1b[32m', stopped: '\x1b[31m', waiting: '\x1b[35m', done: '\x1b[37m',
};

/** Paint `text` in the colour for a member status. Plain when colour is off. */
export function paintSwarmStatus(status: string, text: string, color = true): string {
  if (!color) return text;
  return `${KIND_ANSI[swarmStatusKind(status)]}${text}\x1b[39m`;
}

/** Coloured one-line legend: ● running ● stopped ● waiting ● done. */
export function swarmStatusLegend(color = true): string {
  const dot = (kind: SwarmStatusKind, label: string) =>
    color ? `${KIND_ANSI[kind]}● ${label}\x1b[39m` : `● ${label}`;
  return [dot('running', 'running'), dot('stopped', 'stopped'), dot('waiting', 'waiting'), dot('done', 'done')].join('  ');
}

export interface SwarmStatusCounts { running: number; stopped: number; waiting: number; done: number; total: number }

/** Counts by colour kind, killed members excluded (they are off the board). */
export function swarmStatusCounts(record: SwarmRecord): SwarmStatusCounts {
  const counts: SwarmStatusCounts = { running: 0, stopped: 0, waiting: 0, done: 0, total: 0 };
  for (const m of record.members) {
    if (m.status === 'killed') continue;
    counts[swarmStatusKind(m.status)]++;
    counts.total++;
  }
  return counts;
}

/**
 * One-line swarm info for Aura's bottom bar: title, per-kind counts, and
 * every member's name painted in its status colour. Empty string when the
 * project has no swarm yet. Never throws.
 */
export function formatSwarmFooter(projectRoot: string, color = true): string {
  const record = latestSwarmRecord(projectRoot);
  if (!record || record.members.length === 0) return '';
  const c = swarmStatusCounts(record);
  const counts = (kind: SwarmStatusKind, n: number, label: string) =>
    color ? `${KIND_ANSI[kind]}●${n} ${label}\x1b[39m` : `●${n} ${label}`;
  const members = record.members
    .filter(m => m.status !== 'killed')
    .map(m => paintSwarmStatus(m.status, `●${m.name}`, color))
    .join(' ');
  return `🐝 "${trunc(record.title, 32)}" ${counts('running', c.running, 'running')} ${counts('stopped', c.stopped, 'stopped')} ${counts('waiting', c.waiting, 'waiting')} ${counts('done', c.done, 'done')} · ${members}`;
}

// ── Rendering (the board view from the terminal) ────────────────────────────

const BEE = [
  '   ▄ ▀ ▄▄',
  ' ▀▀▀▀▀▀▀▀▀▀▄',
  ' ▀▀▀▀▀▀▀▀▀▀▀▀',
  '  ▀▀▀▀▀▀▀▀▀▀',
  '    ▀▀▀▀▀▀▀▀',
];

function ago(ts: number | undefined, now: number): string {
  if (!ts) return '';
  const s = Math.max(0, Math.floor((now - ts) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

function trunc(s: string, n: number): string {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > n ? one.slice(0, n - 1) + '…' : one;
}

/** Render Overview · Roster · Posts for a swarm record, screenshot-shaped.
 *  With `color`, every member's dot and status word carry its status colour
 *  (green running, red stopped, violet waiting, white done) and each member
 *  line names what it does (its brief). */
export function renderSwarmBoard(record: SwarmRecord, opts: { postLimit?: number; now?: number; color?: boolean } = {}): string[] {
  const color = opts.color ?? false;
  const now = opts.now ?? Date.now();
  const line = '─'.repeat(100);
  const workers = record.members.filter(m => m.status !== 'killed');
  const done = workers.filter(m => m.status === 'done').length;
  const failed = workers.filter(m => m.status === 'failed').length;
  const blockedN = workers.filter(m => m.status === 'blocked').length;
  const waiting = workers.filter(m => m.status === 'waiting' || m.status === 'stopped').length;
  const killed = record.members.filter(m => m.status === 'killed');
  const out: string[] = [];
  out.push(...BEE.map((b, i) => i === 2 ? `${b}    Swarm board "${trunc(record.title, 60)}" · ${record.posts.length} posts · [follow: on]` : b));
  out.push(line);
  out.push(`Overview · ${done} of ${workers.length} tasks done${blockedN ? `, ${blockedN} blocked` : ''}${failed ? `, ${failed} failed` : ''}`);
  out.push(`  ${swarmStatusLegend(color)}`);
  out.push(`  ${trunc(record.goal, 140)}`);
  for (const m of workers) {
    const mark = paintSwarmStatus(m.status, '●', color);
    const blocks = m.status === 'done' ? '■' : m.status === 'failed' || m.status === 'blocked' ? '■' : '□';
    const state = m.status === 'done' ? 'done' : m.status === 'failed' ? 'failed' : m.status === 'blocked' ? 'blocked' : m.status === 'working' ? 'working' : m.status === 'stopped' ? 'stopped' : m.status === 'waiting' ? 'waiting' : 'not started';
    out.push(`  ${mark} ${trunc(m.name, 28).padEnd(28)} ${blocks.padEnd(4)} ${m.status === 'done' ? '1/1' : '0/1'}    ${paintSwarmStatus(m.status, state, color)} — ${trunc(m.brief, 60)}`);
  }
  out.push(line);
  out.push(`Roster · ${workers.length} members, ${waiting} waiting, ${failed} failed`);
  for (const m of workers) {
    const icon = paintSwarmStatus(m.status, m.status === 'failed' ? '✕' : m.status === 'blocked' ? '⚠' : '●', color);
    const state = m.status === 'failed' ? 'failed' : m.status;
    out.push(`  🐝 ${trunc(m.name, 24).padEnd(24)} ${(m.model ?? 'session model').padEnd(28)} ${icon} ${paintSwarmStatus(m.status, state, color)}${m.lastPostAt ? `  posted ${ago(m.lastPostAt, now)}` : ''} — does: ${trunc(m.brief, 70)}`);
  }
  if (killed.length) out.push(`  • killed (${killed.length}): ${killed.map(m => m.name).join(', ')}`);
  out.push(line);
  const limit = opts.postLimit ?? 27;
  const posts = limit <= 0 ? [] : record.posts.slice(-limit);
  const from = record.posts.length - posts.length + 1;
  out.push(`Posts · ${record.posts.length} total${posts.length < record.posts.length ? ` · rows ${from}–${record.posts.length} of ${record.posts.length}` : ''}`);
  for (const p of posts) {
    const d = new Date(p.ts);
    const when = `${d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    out.push(`  #${p.seq}  ${when} ${trunc(p.author, 18).padEnd(18)} ${trunc(p.text, 150)}`);
  }
  out.push(line);
  out.push('  tab switch pane · enter hide posts · f follow · z zoom · j/k scroll · esc back to chat');
  return out;
}

// ── Coordinator planning ────────────────────────────────────────────────────

export interface SwarmPlan { title: string; members: Array<{ name: string; brief: string; model?: string }> }

export function slugifyWorkerName(raw: string, fallback: string): string {
  const s = raw.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return s || fallback;
}

/** Parse a coordinator's JSON plan tolerantly (prose around JSON is cut). */
export function parseSwarmPlan(text: string): SwarmPlan | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let raw: unknown;
  try { raw = JSON.parse(text.slice(start, end + 1)); } catch { return null; }
  const obj = raw as { title?: unknown; members?: unknown };
  if (!Array.isArray(obj.members)) return null;
  const seen = new Set<string>();
  const members: SwarmPlan['members'] = [];
  for (const m of obj.members) {
    if (!m || typeof m !== 'object') continue;
    const mm = m as { name?: unknown; brief?: unknown; role?: unknown; model?: unknown };
    const name = slugifyWorkerName(String(mm.name ?? ''), `worker-${members.length + 1}`);
    if (seen.has(name)) continue;
    seen.add(name);
    const brief = String(mm.brief ?? mm.role ?? '').trim();
    if (!brief) continue;
    members.push({ name, brief, ...(typeof mm.model === 'string' && mm.model ? { model: mm.model } : {}) });
    if (members.length >= 6) break;
  }
  if (members.length === 0) return null;
  // A swarm without a verifier is a claim without a check.
  if (!seen.has('verifier')) {
    members.push({ name: 'verifier', brief: 'Independently verify the other workers\u2019 output: inspect changed files, run the relevant tests/probes, and post what passes and what does not.' });
  }
  return { title: typeof obj.title === 'string' && obj.title.trim() ? obj.title.trim() : 'Swarm', members };
}

/** The plan used when no coordinator model is reachable: one builder + verifier. */
export function fallbackSwarmPlan(goal: string): SwarmPlan {
  return {
    title: goal.slice(0, 60),
    members: [
      { name: 'builder', brief: goal },
      { name: 'verifier', brief: 'Independently verify the builder\u2019s output: inspect changed files, run the relevant tests/probes, and post what passes and what does not.' },
    ],
  };
}
