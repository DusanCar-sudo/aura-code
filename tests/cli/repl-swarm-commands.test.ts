import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { handleSwarmCommand } from '../../src/cli/repl-swarm-commands.js';
import { loadBoard, saveBoard, addTask, type BoardState } from '../../src/board/store.js';

let proj: string;
let said: string[];
let ctx: any;

function emptyBoard(): BoardState {
  return { version: 1, tasks: [], archived: [] } as unknown as BoardState;
}

beforeEach(() => {
  proj = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-cmd-'));
  said = [];
  ctx = {
    projectRoot: proj,
    context: { root: proj },
    model: 'test-model',
    permissions: { getLevel: () => 'normal' },
    display: {
      warning: (m: string) => { said.push(m); },
      success: (m: string) => { said.push(m); },
      header: (m: string) => { said.push(m); },
    },
    buildProvider: () => { throw new Error('no provider in tests'); },
  };
});

const out = () => said.join('\n');

describe(':swarm (list)', () => {
  it('returns null for unrelated input', async () => {
    expect(await handleSwarmCommand(':lessons', ctx)).toBeNull();
  });

  it('reports no rosters on an empty board', async () => {
    saveBoard(proj, emptyBoard());
    const r = await handleSwarmCommand(':swarm', ctx);
    expect(r).toMatchObject({ handled: true });
    expect(out()).toMatch(/No board tasks carry agent rosters/);
  });

  it('lists tasks that carry rosters', async () => {
    const b = emptyBoard();
    addTask(b, { title: 'plain task' });
    addTask(b, {
      title: 'swarm task',
      swarm: {
        strategy: 'parallel',
        agents: [
          { id: 'a1', name: 'researcher', status: 'done', summary: 'found it' },
          { id: 'a2', name: 'writer', status: 'pending' },
        ],
      },
    } as any);
    saveBoard(proj, b);

    const r = await handleSwarmCommand(':swarm', ctx);
    expect(r).toMatchObject({ handled: true });
    expect(out()).toMatch(/swarm task/);
    expect(out()).toMatch(/researcher/);
    expect(out()).not.toMatch(/plain task/);
  });
});

describe(':swarm board', () => {
  it('renders columns and tiles', async () => {
    const b = emptyBoard();
    addTask(b, { title: 'my tile' });
    saveBoard(proj, b);

    const r = await handleSwarmCommand(':swarm board', ctx);
    expect(r).toMatchObject({ handled: true });
    expect(out()).toMatch(/my tile/);
    expect(out()).toMatch(/planning/);
  });

  it('shows agent status glyphs on swarm tiles', async () => {
    const b = emptyBoard();
    addTask(b, {
      title: 'roster tile',
      swarm: {
        agents: [{ id: 'a1', name: 'w1', status: 'done', summary: 'ok' }],
      },
    } as any);
    saveBoard(proj, b);

    await handleSwarmCommand(':swarm board', ctx);
    expect(out()).toMatch(/w1/);
    expect(out()).toMatch(/done/);
  });
});

describe(':swarm run', () => {
  it('asks for a task id when none is given', async () => {
    const r = await handleSwarmCommand(':swarm run', ctx);
    expect(r).toMatchObject({ handled: true });
    expect(out()).toMatch(/Usage/);
  });

  it('refuses a task with no roster', async () => {
    const b = emptyBoard();
    const t = addTask(b, { title: 'lonely' });
    saveBoard(proj, b);

    const r = await handleSwarmCommand(`:swarm run ${t.id}`, ctx);
    expect(r).toMatchObject({ handled: true });
    expect(out()).toMatch(/carries no agent roster/);
  });

  it('reports an unknown id', async () => {
    saveBoard(proj, emptyBoard());
    const r = await handleSwarmCommand(':swarm run nope', ctx);
    expect(r).toMatchObject({ handled: true });
    expect(out()).toMatch(/No board task/);
  });
});

describe(':swarm help', () => {
  it('explains the subcommands', async () => {
    const r = await handleSwarmCommand(':swarm help', ctx);
    expect(r).toMatchObject({ handled: true });
    expect(out()).toMatch(/:swarm run/);
  });

  it('free text is a goal: without a coordinator it drafts a swarm, not usage', async () => {
    const r = await handleSwarmCommand(':swarm frobnicate the widget', ctx);
    expect(r).toMatchObject({ handled: true });
    expect(out()).toMatch(/Coordinator model unavailable/);
    expect(out()).toMatch(/Swarm board/);
    expect(out()).toMatch(/builder/);
  });

  it('free text with a coordinator plans, runs, posts outcomes and remembers', async () => {
    const seenPrompts: string[] = [];
    const launchCtx = {
      ...ctx,
      buildProvider: () => ({
        name: 'fake', model: 'fake-1', supportsTools: false,
        complete: async () => ({
          text: JSON.stringify({ title: 'Widget Swarm', members: [{ name: 'maker', brief: 'Make the widget' }, { name: 'checker', brief: 'Check the widget' }] }),
          toolCalls: [], stopReason: 'done',
        }),
      }),
      swarmRunner: async (opts: any) => {
        const sc = opts.sharedContext;
        seenPrompts.push(typeof sc === 'function' ? sc(opts.task.swarm.agents[0]) : (sc ?? ''));
        opts.onAgentUpdate(opts.task.swarm.agents[0].id, { status: 'running' });
        return opts.task.swarm.agents.map((a: any) => ({ agent: a, success: true, summary: `${a.name} shipped`, files: [] }));
      },
    };
    const r = await handleSwarmCommand(':swarm build the widget', launchCtx);
    expect(r).toMatchObject({ handled: true });
    expect(out()).toMatch(/Swarm board "Widget Swarm"/);
    expect(out()).toMatch(/\[done\] maker shipped/);
    expect(seenPrompts[0]).toContain('@maker');
    // Remembered: the next swarm in this project starts with this context.
    const mem = JSON.parse(fs.readFileSync(path.join(proj, '.aura', 'swarm-memory.json'), 'utf8'));
    expect(mem[0].title).toBe('Widget Swarm');
    const memOut = await handleSwarmCommand(':swarm memory', launchCtx);
    expect(memOut).toMatchObject({ handled: true });
    // Learned: track records persist and show up in :swarm memory.
    const learn = JSON.parse(fs.readFileSync(path.join(proj, '.aura', 'swarm-learn.json'), 'utf8'));
    expect(learn.members.maker).toMatchObject({ runs: 1, successes: 1 });
    expect(out()).toMatch(/Swarm learning/);
    expect(out()).toMatch(/maker: 1\/1 delivered/);
  });

  it('a member reporting an inaccessible source is blocked, not done — and learns as failure', async () => {
    const blockedCtx = {
      ...ctx,
      buildProvider: () => ({
        name: 'fake', model: 'fake-1', supportsTools: false,
        complete: async () => ({
          text: JSON.stringify({ title: 'SA Check', members: [{ name: 'surveyor', brief: 'Check the gated project' }] }),
          toolCalls: [], stopReason: 'done',
        }),
      }),
      swarmRunner: async (opts: any) => opts.task.swarm.agents.map((a: any) => ({
        agent: a, success: true,
        summary: a.name === 'verifier' ? 'notes exist on disk' : 'BLOCKED: project requires login, completeness NOT VERIFIED',
        files: [],
      })),
    };
    await handleSwarmCommand(':swarm check the gated project', blockedCtx);
    expect(out()).toMatch(/\[blocked\]/);
    expect(out()).toMatch(/NOT DONE/);
    expect(out()).not.toMatch(/✓ done — 2\/2/);
    const learn = JSON.parse(fs.readFileSync(path.join(proj, '.aura', 'swarm-learn.json'), 'utf8'));
    expect(learn.members.surveyor.failures).toBe(1);
    expect(learn.members.surveyor.successes).toBe(0);
  });
});

describe(':swarm board (coloured, all agents + what they do)', () => {
  it('renders the latest swarm with status colours and briefs', async () => {
    const { createSwarmRecord, saveSwarmRecord } = await import('../../src/agent/swarm-board.js');
    const r = createSwarmRecord(proj, {
      title: 'Colour Swarm', goal: 'Paint it',
      members: [{ name: 'runner', brief: 'Run the thing' }, { name: 'idler', brief: 'Wait for input' }],
    });
    r.members[0]!.status = 'working';
    r.members[1]!.status = 'waiting';
    saveSwarmRecord(proj, r);
    const res = await handleSwarmCommand(':swarm board', ctx);
    expect(res).toMatchObject({ handled: true });
    expect(out()).toContain('runner');
    expect(out()).toContain('Run the thing');
    expect(out()).toContain('Wait for input');
    expect(out()).toContain('\x1b[32m'); // green running
    expect(out()).toContain('\x1b[35m'); // violet waiting
  });
});
