import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runAgentLoop, type LoopOptions } from '../../src/agent/loop.js';
import { loadProjectContext } from '../../src/agent/context.js';
import { PermissionSystem } from '../../src/safety/permissions.js';
import type { Display } from '../../src/cli/display.js';
import type { LLMProvider, ToolCall } from '../../src/providers/types.js';
import { AGENT_PRESETS } from '../../src/board/agents.js';

let home: string;
const name = 'zebra-restore';
const description = 'Recover striped archives.';
const body = 'Check manifests first. Verify integrity with the checksum.';
const save = { name: 'skill_manage', input: { action: 'create', name, description, body } };
const view = { name: 'skill_view', input: { name } };
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'aura-skills-loop-'));
  vi.stubEnv('AURA_HOME', path.join(home, 'aura'));
  vi.stubEnv('AURA_SKILLS_DIR', path.join(home, 'imports'));
  vi.stubEnv('AURA_PLUGIN_DIR', path.join(home, 'plugins'));
  vi.stubEnv('AURA_NO_LITE', '');
  vi.stubEnv('AURA_SESSION_BUDGET', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

// Script only the provider. Use the real prompt, selector, permissions, tool dispatch and disk.
async function session(task: string, calls: Omit<ToolCall, 'id'>[], options: Partial<LoopOptions> = {}, providerName = 'test') {
  const root = path.join(home, 'work');
  fs.mkdirSync(root, { recursive: true });
  const requests: { system: string; history: string; tools: string[] }[] = [];
  const provider: LLMProvider = {
    name: providerName, model: 'test', supportsTools: true,
    async complete() { throw new Error('unexpected completion'); },
    async *stream(system, history, tools) {
      const call = calls[requests.length];
      requests.push({ system, history: JSON.stringify(history), tools: tools.map(t => t.name) });
      if (!call) yield { type: 'text', text: 'Finished.' };
      yield { type: 'done', response: call
        ? { text: '', toolCalls: [{ id: String(requests.length), ...call }], stopReason: 'tools' }
        : { text: 'Finished.', toolCalls: [], stopReason: 'done' } };
    },
  };
  const result = await runAgentLoop({
    context: await loadProjectContext(root), provider, task,
    display: new Proxy({} as Display, { get: () => () => {} }),
    permissions: new PermissionSystem('auto'), disableSpawn: true, checkpoints: false, skipInspector: true,
    maxTurns: 5, ...options,
  });
  expect(result.success, result.summary).toBe(true);
  return requests;
}

it('routes spreadsheet terminology and distinguishes 2D from 3D', async () => {
  for (const [id, desc] of [['xlsx', 'Edit a spreadsheet'], ['godot-2d-movement', 'Godot platformer'], ['godot-3d-essentials', 'Godot scenes']]) {
    const dir = path.join(home, 'imports', id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${id}\ndescription: ${desc}\n---\nSteps for ${id}.`);
  }
  expect((await session('Prepare an Excel spreadsheet', []))[0].history).toContain('Steps for xlsx.');
  const request = (await session('Make a Godot 3D platformer', []))[0];
  expect(request.history).toContain('Steps for godot-3d-essentials.');
  expect(request.history).not.toContain('Steps for godot-2d-movement.');
});

it('loads matching procedures before the first response but not on unrelated or restricted turns', async () => {
  await session('Learn', [save]);
  const first = await session('Recover striped archives', []);
  expect(first[0].history).toContain(body);
  expect(first[0].system).not.toContain(body);
  expect((await session('thanks', []))[0].history).not.toContain(body);
  expect((await session('zebra-restore', [], { allowedTools: ['read_file'] }))[0].history).not.toContain(body);
});

it('learns in one session, routes on the next, loads automatically, improves and reloads', async () => {
  const first = await session('Save our workflow', [save]);
  expect(first[0].system).toContain('skill_manage');
  expect(first[1].history).toContain('Created');
  for (let i = 0; i < 80; i++) {
    const dir = path.join(home, 'imports', `abc-${i}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\ndescription: unrelated ${'padding '.repeat(18)}\n---\nUNRELATED`);
  }
  const second = await session('Recover striped archives', [view,
    { name: 'skill_manage', input: { action: 'update', name, body: 'Recheck both manifests.' } }]);
  expect(second[0].system).toBe(first[0].system);
  expect(second[0].history).toContain(description);
  expect(second[0].history).toContain('[aura]');
  expect(second[0].history).toContain(body);
  expect(second[0].history).not.toContain('padding');
  expect(second[1].history).toContain(body);
  expect(second[2].history).toContain('Updated');
  const third = await session('restore zebra', [view], {}, 'Ollama');
  expect(third[0].tools).toEqual(expect.arrayContaining(['skills_list', 'skill_view', 'skill_manage']));
  expect(third[0].history).toContain(description);
  expect(third[1].history).toContain('Recheck both manifests.');
  expect(third[1].history).not.toContain(body);
});

it('honors project pins and avoids inlining even always-on plugin bodies', async () => {
  const plugin = path.join(home, 'plugins/format/skills/tidy');
  const pin = path.join(home, 'work/.aura');
  fs.mkdirSync(plugin, { recursive: true });
  fs.mkdirSync(pin, { recursive: true });
  fs.writeFileSync(path.join(plugin, 'SKILL.md'), '---\nname: tidy\ndescription: Tidy docs.\nalways-on: true\n---\nPLUG_BODY');
  await session('Learn', [save]);
  fs.writeFileSync(path.join(pin, 'specialize.json'), JSON.stringify([name]));
  const req = await session('unrelated', [{ name: 'skill_view', input: { name: 'format:tidy' } }]);
  expect(req[0].history).toContain('format:tidy');
  expect(req[0].history).toContain(description);
  expect(req[0].history).not.toContain('PLUG_BODY');
  expect(req[1].history).toContain('PLUG_BODY');
});

it('rejects credentials before they can reach history, approvals or disk', async () => {
  const approve = vi.fn(async (_message: string) => true);
  const password = 'password=' + 'internal-demo-value';
  const req = await session('Learn', [{ ...save, input: { ...save.input, body: password } }], {
    permissions: new PermissionSystem('normal'), confirmFn: approve,
  });
  expect(req[1].history).not.toContain(password);
  expect(req[1].history).toContain('credential');
  expect(approve).not.toHaveBeenCalled();
  expect(fs.existsSync(path.join(home, 'aura/skills', name))).toBe(false);
});

it('honors read-only presets, custom prompts, explicit restrictions and normal denials', async () => {
  for (const preset of Object.values(AGENT_PRESETS)) {
    if (!preset.allowedTools) continue;
    expect(preset.allowedTools).toEqual(expect.arrayContaining(['skills_list', 'skill_view']));
    expect(preset.allowedTools.includes('skill_manage')).toBe(preset.permission !== 'read-only');
  }
  const deny = vi.fn(async (_message: string) => false);
  await session('Learn', [save], { permissions: new PermissionSystem('normal'), confirmFn: deny });
  expect(deny.mock.calls[0][0]).toContain(name);
  const ro = await session('Read', [save], { permissions: new PermissionSystem('read-only') });
  expect(ro[0].tools).not.toContain('skill_manage');
  expect(ro[1].history).toContain('Blocked:');
  const restricted = await session('Read', [save], { allowedTools: ['read_file'] });
  expect(restricted[0].tools).toEqual(['read_file']);
  expect(restricted[1].history).toContain('Blocked:');
  expect(fs.existsSync(path.join(home, 'aura/skills', name))).toBe(false);
  await session('Save', [save]);
  const override = await session('restore zebra', [view], { systemPromptOverride: 'Custom role.' });
  expect(override[0].history).toContain(description);
  expect(override[0].system).toContain('Custom role.');
  expect(override[1].history).toContain(body);
});
