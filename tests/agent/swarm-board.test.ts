import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import {
  addMember, checkStalls, createSwarmRecord, killMember, loadSwarmRecord,
  mentionsOf, parseSwarmPlan, postMessage, readBoard, renderSwarmBoard,
  setMemberModel, waitForBoardPost,
} from '../../src/agent/swarm-board.js';
import { formatSwarmLearning, formatSwarmMemory, learnFromSwarm, loadSwarmLearning, loadSwarmMemory, reflectOnOutcome, rememberSwarm } from '../../src/agent/swarm-memory.js';

let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'aura-swarm-')); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

function mk() {
  return createSwarmRecord(root, {
    title: 'Belgrade Fill', goal: 'Fill the map',
    members: [{ name: 'zemun-deep', brief: 'Build Zemun deep' }, { name: 'verifier', brief: 'Verify it' }],
  });
}

describe('swarm board', () => {
  it('posts get sequential seqs and persist', () => {
    const r = mk();
    postMessage(root, r, 'coordinator', '@zemun-deep @zemun-deep Build Zemun deep');
    postMessage(root, r, 'zemun-deep', '@verifier [done] Built it');
    const back = loadSwarmRecord(root, r.id)!;
    expect(back.posts.map(p => p.seq)).toEqual([1, 2]);
    expect(back.members.find(m => m.name === 'zemun-deep')?.status).toBe('done');
    expect(fs.existsSync(path.join(root, '.aura', 'swarms', `${r.id}.json`))).toBe(true);
  });

  it('readBoard honours since, seqs and mentions', () => {
    const r = mk();
    postMessage(root, r, 'coordinator', '@zemun-deep go');
    postMessage(root, r, 'coordinator', '@verifier check');
    postMessage(root, r, 'zemun-deep', '@verifier [done] ok');
    expect(readBoard(r, { since: 1 }).map(p => p.seq)).toEqual([2, 3]);
    expect(readBoard(r, { seqs: [2] }).map(p => p.seq)).toEqual([2]);
    expect(readBoard(r, { forMember: 'verifier' }).map(p => p.seq)).toEqual([2, 3]);
    expect(mentionsOf('@a @b-c hello')).toEqual(['a', 'b-c']);
  });

  it('waitForBoardPost wakes on a new post and times out quietly', async () => {
    const r = mk();
    postMessage(root, r, 'coordinator', 'first');
    setTimeout(() => postMessage(root, loadSwarmRecord(root, r.id)!, 'zemun-deep', '@coordinator [done] late'), 60);
    const woke = await waitForBoardPost(root, r.id, 1, { timeoutMs: 2000, pollMs: 20 });
    expect(woke?.seq).toBe(2);
    expect(await waitForBoardPost(root, r.id, 99, { timeoutMs: 60, pollMs: 20 })).toBeNull();
  });

  it('lifecycle: add, live model switch, kill, stall detection', () => {
    const r = mk();
    expect(addMember(r, { name: 'monitor', brief: 'Watch', workspace: 'share' })).toBe(true);
    expect(addMember(r, { name: 'monitor', brief: 'dup' })).toBe(false);
    expect(setMemberModel(r, 'monitor', 'gemini-x')).toBe(true);
    expect(r.members.find(m => m.name === 'monitor')?.model).toBe('gemini-x');
    r.members[0]!.status = 'working';
    r.members[0]!.startedAt = 1000;
    expect(checkStalls(r, 1000 + 20 * 60_000, 10 * 60_000).map(m => m.name)).toEqual(['zemun-deep']);
    expect(killMember(r, 'monitor')).toBe(true);
    const lines = renderSwarmBoard(r).join('\n');
    expect(lines).toContain('Swarm board "Belgrade Fill"');
    expect(lines).toContain('Overview');
    expect(lines).toContain('Roster');
    expect(lines).toContain('Posts');
    expect(lines).toContain('killed (1): monitor');
  });

  it('parseSwarmPlan extracts JSON, slugifies, and guarantees a verifier', () => {
    const plan = parseSwarmPlan('prose {"title":"T","members":[{"name":"Zemun Deep","brief":"Build it"}]} tail')!;
    expect(plan.members.map(m => m.name)).toEqual(['zemun-deep', 'verifier']);
    expect(parseSwarmPlan('no json here')).toBeNull();
  });
});

describe('swarm memory (what Antigravity does not have)', () => {
  it('remembers a finished swarm and formats it for the next coordinator', () => {
    expect(loadSwarmMemory(root)).toEqual([]);
    rememberSwarm(root, {
      ts: Date.now(), swarmId: 'swarm-1', title: 'Belgrade Fill', goal: 'Fill the map',
      outcome: '2/2 delivered', workers: [{ name: 'zemun-deep', success: true, summary: 'Built' }],
      files: ['godot/scripts/zemun.gd'],
    });
    const again = loadSwarmMemory(root);
    expect(again).toHaveLength(1);
    const block = formatSwarmMemory(again);
    expect(block).toContain('Swarm memory');
    expect(block).toContain('zemun-deep=done');
    expect(block).toContain('zemun.gd');
    expect(formatSwarmMemory([])).toBe('');
  });

  it('learns ERL-style: outcomes become lessons and member track records', () => {
    const entry = {
      ts: Date.now(), swarmId: 'swarm-1', title: 'Zemun Build', goal: 'Build Zemun streets deep',
      outcome: '1/2 delivered',
      workers: [
        { name: 'zemun-deep', success: true, summary: 'Built 3 streets deep with sokaci' },
        { name: 'verifier', success: false, summary: 'Probe failed: tunnel collision' },
      ],
      files: ['zemun.gd'],
    };
    learnFromSwarm(root, entry);
    learnFromSwarm(root, { ...entry, swarmId: 'swarm-2', ts: Date.now() + 1 });
    const learning = loadSwarmLearning(root);
    expect(learning.members['zemun-deep']).toMatchObject({ runs: 2, successes: 2 });
    expect(learning.members['verifier']).toMatchObject({ runs: 2, failures: 2 });
    expect(learning.lessons.some(l => l.kind === 'failure' && l.lesson.includes('tunnel'))).toBe(true);

    // Retrieval for a related goal ranks the failure lesson high…
    const forCoordinator = formatSwarmLearning(root, 'Fix Zemun tunnel collision streets');
    expect(forCoordinator).toContain('Member track records');
    expect(forCoordinator).toContain('[failure]');
    // …and a returning member is reminded of its own record first.
    const forMember = formatSwarmLearning(root, 'anything', 'verifier');
    expect(forMember).toContain('Your track record');
    expect(forMember).toContain('0/2 delivered');
    expect(reflectOnOutcome('g', { name: 'x', success: false, summary: 'boom' }).kind).toBe('failure');
  });
});

describe('swarm status colours (green running, red stopped, violet waiting, white done)', () => {
  it('maps every member status to its colour kind', async () => {
    const { swarmStatusKind, paintSwarmStatus, swarmStatusCounts, formatSwarmFooter } = await import('../../src/agent/swarm-board.js');
    expect(swarmStatusKind('working')).toBe('running');
    expect(swarmStatusKind('running')).toBe('running');
    expect(swarmStatusKind('stopped')).toBe('stopped');
    expect(swarmStatusKind('failed')).toBe('stopped');
    expect(swarmStatusKind('killed')).toBe('stopped');
    expect(swarmStatusKind('waiting')).toBe('waiting');
    expect(swarmStatusKind('pending')).toBe('waiting');
    expect(swarmStatusKind('blocked')).toBe('waiting');
    expect(swarmStatusKind('done')).toBe('done');
    expect(paintSwarmStatus('working', 'x')).toContain('\x1b[32m');
    expect(paintSwarmStatus('stopped', 'x')).toContain('\x1b[31m');
    expect(paintSwarmStatus('waiting', 'x')).toContain('\x1b[35m');
    expect(paintSwarmStatus('done', 'x')).toContain('\x1b[37m');
    expect(paintSwarmStatus('done', 'x', false)).toBe('x');

    const r = mk();
    r.members[0]!.status = 'working';
    r.members[1]!.status = 'done';
    expect(swarmStatusCounts(r)).toMatchObject({ running: 1, done: 1, total: 2 });
    const { saveSwarmRecord } = await import('../../src/agent/swarm-board.js');
    saveSwarmRecord(root, r);
    const footer = formatSwarmFooter(root, false);
    expect(footer).toContain('●1 running');
    expect(footer).toContain('●zemun-deep');
    expect(formatSwarmFooter(root)).toContain('\x1b[32m');
  });

  it('coloured board shows each agent and what it does', () => {
    const r = mk();
    r.members[0]!.status = 'working';
    const plain = renderSwarmBoard(r).join('\n');
    expect(plain).toContain('Build Zemun deep');
    expect(plain).toContain('● running');
    const coloured = renderSwarmBoard(r, { color: true }).join('\n');
    expect(coloured).toContain('\x1b[32m');
    expect(coloured).toContain('does: Build Zemun deep');
    expect(coloured).toContain('Verify it');
  });
});
