/**
 * Swarm memory — the part Antigravity's swarm does not have.
 *
 * Every finished swarm leaves one entry under the project
 * (`.aura/swarm-memory.json`): what was asked, who worked, who delivered,
 * and which files changed. The next swarm's coordinator reads those entries
 * before planning, and every worker's prompt carries them — so a swarm in
 * this project starts from what previous swarms in this project learned
 * instead of from a blank board. Entries are capped; memory that grows
 * without bound becomes prompt cost without becoming knowledge.
 */
import * as fs from 'fs';
import * as path from 'path';

export interface SwarmMemoryEntry {
  ts: number;
  swarmId: string;
  title: string;
  goal: string;
  outcome: string;
  workers: Array<{ name: string; success: boolean; summary: string }>;
  files: string[];
}

const MAX_ENTRIES = 50;
const MAX_FORMAT_CHARS = 3000;

export function swarmMemoryPath(projectRoot: string): string {
  return path.join(projectRoot, '.aura', 'swarm-memory.json');
}

/** Past swarms in this project, newest first. Never throws. */
export function loadSwarmMemory(projectRoot: string): SwarmMemoryEntry[] {
  try {
    const raw = JSON.parse(fs.readFileSync(swarmMemoryPath(projectRoot), 'utf8'));
    return Array.isArray(raw) ? raw as SwarmMemoryEntry[] : [];
  } catch { return []; }
}

export function rememberSwarm(projectRoot: string, entry: SwarmMemoryEntry): void {
  const entries = [entry, ...loadSwarmMemory(projectRoot)].slice(0, MAX_ENTRIES);
  const file = swarmMemoryPath(projectRoot);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(entries, null, 2), 'utf8');
}

// ── ERL-style learning: experience → reflection → lesson → retrieval ────────
//
// Basic experiential reflection learning for swarms. A finished run is an
// experience; reflectOnOutcome turns each member's outcome into a lesson
// (what to reuse, what to avoid); lessons and per-member track records
// persist in `.aura/swarm-learn.json`; and formatSwarmLearning retrieves
// the lessons relevant to a new goal (keyword overlap, failures first)
// plus the named member's own history into its next prompt. The swarm
// literally gets better at this project the more it runs here.

export interface SwarmLesson {
  ts: number;
  swarmId: string;
  member: string;
  kind: 'success' | 'failure';
  lesson: string;
  keywords: string[];
}

export interface SwarmMemberProfile {
  name: string;
  runs: number;
  successes: number;
  failures: number;
  lastSeen: number;
  /** One-line summaries of this member's most recent outcomes. */
  recent: string[];
}

export interface SwarmLearning {
  lessons: SwarmLesson[];
  members: Record<string, SwarmMemberProfile>;
}

const MAX_LESSONS = 200;
const MAX_RECENT = 5;

export function swarmLearnPath(projectRoot: string): string {
  return path.join(projectRoot, '.aura', 'swarm-learn.json');
}

export function loadSwarmLearning(projectRoot: string): SwarmLearning {
  try {
    const raw = JSON.parse(fs.readFileSync(swarmLearnPath(projectRoot), 'utf8')) as Partial<SwarmLearning>;
    return {
      lessons: Array.isArray(raw.lessons) ? raw.lessons : [],
      members: raw.members && typeof raw.members === 'object' ? raw.members : {},
    };
  } catch { return { lessons: [], members: {} }; }
}

function keywordsOf(text: string): string[] {
  return [...new Set(text.toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length > 3))].slice(0, 24);
}

/** Reflection: turn one member's outcome into one reusable lesson. */
export function reflectOnOutcome(goal: string, worker: { name: string; success: boolean; summary: string }): SwarmLesson {
  const excerpt = worker.summary.replace(/\s+/g, ' ').trim().slice(0, 220);
  return {
    ts: Date.now(),
    swarmId: '',
    member: worker.name,
    kind: worker.success ? 'success' : 'failure',
    lesson: worker.success
      ? `${worker.name} delivered on "${goal.slice(0, 80)}" — reuse this approach: ${excerpt}`
      : `${worker.name} FAILED on "${goal.slice(0, 80)}" — do not repeat; check first: ${excerpt}`,
    keywords: keywordsOf(`${goal} ${worker.summary}`),
  };
}

/** Learn from a finished swarm: lessons + member track records, persisted. */
export function learnFromSwarm(projectRoot: string, entry: SwarmMemoryEntry): SwarmLearning {
  const learning = loadSwarmLearning(projectRoot);
  for (const w of entry.workers) {
    const lesson = { ...reflectOnOutcome(entry.goal, w), swarmId: entry.swarmId };
    learning.lessons.unshift(lesson);
    const p: SwarmMemberProfile = learning.members[w.name] ?? {
      name: w.name, runs: 0, successes: 0, failures: 0, lastSeen: 0, recent: [],
    };
    p.runs += 1;
    if (w.success) p.successes += 1; else p.failures += 1;
    p.lastSeen = entry.ts;
    p.recent = [`${w.success ? 'done' : 'FAILED'}: ${w.summary.replace(/\s+/g, ' ').trim().slice(0, 140)}`, ...p.recent].slice(0, MAX_RECENT);
    learning.members[w.name] = p;
  }
  learning.lessons = learning.lessons.slice(0, MAX_LESSONS);
  const file = swarmLearnPath(projectRoot);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(learning, null, 2), 'utf8');
  return learning;
}

/**
 * Retrieval: lessons relevant to `goal`, failures first, keyword-ranked.
 * With `member`, that member's own track record and lessons lead — a worker
 * is reminded of its own past before it starts, which is the learning part.
 */
export function formatSwarmLearning(projectRoot: string, goal: string, member?: string): string {
  const learning = loadSwarmLearning(projectRoot);
  if (learning.lessons.length === 0 && !member) return '';
  const goalWords = new Set(keywordsOf(goal));
  const score = (l: SwarmLesson): number =>
    (l.kind === 'failure' ? 2 : 0)
    + l.keywords.filter(k => goalWords.has(k)).length
    + (member && l.member === member ? 3 : 0);
  const ranked = [...learning.lessons].sort((a, b) => score(b) - score(a)).slice(0, 8);
  const rows: string[] = [];
  if (member) {
    const p = learning.members[member];
    if (p) {
      rows.push(`Your track record in this project: ${p.successes}/${p.runs} delivered${p.failures ? `, ${p.failures} failed` : ''}.`);
      for (const r of p.recent.slice(0, 3)) rows.push(`- previously: ${r}`);
    }
  } else {
    const profiles = Object.values(learning.members);
    if (profiles.length) {
      rows.push('Member track records: ' + profiles.map(p => `${p.name} ${p.successes}/${p.runs}`).join(', ') + '. Prefer members with a record of delivering on similar work; brief repeat failures explicitly about what went wrong.');
    }
  }
  for (const l of ranked) rows.push(`- [${l.kind}] ${l.lesson}`);
  if (rows.length === 0) return '';
  return [
    '## Swarm learning — lessons past swarms in this project learned',
    'Apply these: reuse what delivered, avoid what failed.',
    '',
    ...rows,
  ].join('\n');
}

/** The memory block injected into coordinator and worker prompts. */
export function formatSwarmMemory(entries: SwarmMemoryEntry[]): string {
  if (entries.length === 0) return '';
  const rows: string[] = [];
  let used = 0;
  for (const e of entries) {
    const workers = e.workers.map(w => `${w.name}=${w.success ? 'done' : 'FAILED'}`).join(', ');
    const files = e.files.length ? ` files: ${e.files.slice(0, 8).join(', ')}` : '';
    const row = `- [${new Date(e.ts).toISOString().slice(0, 10)}] "${e.title}" — ${e.outcome} (${workers}).${files} Goal: ${e.goal.slice(0, 200)}`;
    if (used + row.length > MAX_FORMAT_CHARS) break;
    rows.push(row);
    used += row.length;
  }
  if (rows.length === 0) return '';
  return [
    '## Swarm memory — past swarms in this project',
    'Previous swarms here remember what they did. Do not redo work they',
    'already delivered; do not repeat a failure they already recorded.',
    '',
    ...rows,
  ].join('\n');
}
