import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { executeTool, selectTools } from '../../src/tools/index.js';
import { parseFrontmatter } from '../../src/plugins/frontmatter.js';
import { runTelegramSkill } from '../../src/tools/telegram-actions.js';
import { PermissionSystem } from '../../src/safety/permissions.js';

let home: string, project: string, store: string;
const name = 'zebra-recovery';
const description = 'Use when restoring zebra: check "stripes" first.';
const body = '1. Check stripes.\n2. Verify the count.';
const create = { action: 'create', name, description, body };
const call = (tool: string, input: Record<string, unknown> = {}) => executeTool(tool, input, project);

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'aura-skill-tools-'));
  project = path.join(home, 'project');
  store = path.join(home, '.aura/skills');
  fs.mkdirSync(project);
  vi.stubEnv('HOME', home);
  vi.stubEnv('AURA_HOME', path.dirname(store));
  vi.stubEnv('AURA_SKILLS_DIR', '');
  vi.stubEnv('AURA_PLUGIN_DIR', path.join(home, 'plugins'));
  vi.stubEnv('HERMES_HOME', path.join(home, '.hermes'));
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

function install(dir: string, slug = name, content = body) {
  const file = path.join(dir, slug, 'SKILL.md');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `---\nname: ${slug}\ndescription: Restore zebra.\n---\n${content}`);
  return file;
}

describe('agent skill tools', () => {
  it('uses the same store and approval boundary for Telegram native skill calls', async () => {
    const deny = vi.fn(async () => false);
    const save = { name: 'skill_manage', input: create };
    expect(await runTelegramSkill(save, project, deny)).toContain('DENIED');
    expect(fs.existsSync(store)).toBe(false);
    expect(await runTelegramSkill(save, project, async () => true)).toContain('Created');
    expect(await runTelegramSkill({ name: 'skill_view', input: { name } }, project, deny)).toContain(body);
    expect(await runTelegramSkill({ name: 'skills_list', input: {} }, project, deny)).toContain(name);
    expect(deny).toHaveBeenCalledOnce();
  });

  it('keeps Hermes and imports read-only even under overrides and symlinks', async () => {
    const hermes = path.join(home, '.hermes/skills');
    const file = install(hermes);
    const original = fs.readFileSync(file, 'utf8');
    expect(await call('skill_view', { name })).toContain('[hermes]');
    const update = { action: 'update', name, body: 'Replace it.' };
    expect(await call('skill_manage', update)).toMatch(/^Error:/);
    vi.stubEnv('AURA_SKILLS_DIR', hermes);
    expect(await call('skill_manage', { ...create, name: 'other' })).toContain('Created');
    expect(fs.existsSync(path.join(store, 'other/SKILL.md'))).toBe(true);
    fs.symlinkSync(path.dirname(file), path.join(store, name));
    expect(await call('skill_manage', update)).toMatch(/^Error:/);
    fs.symlinkSync(hermes, path.join(store, 'link'));
    expect(await call('skill_manage', { ...create, name: 'link' })).toMatch(/^Error:/);
    vi.stubEnv('AURA_HOME', path.dirname(hermes));
    expect(await call('skill_manage', { ...create, name: 'wrong' })).toMatch(/^Error:/);
    expect(fs.readdirSync(hermes)).toEqual([name]);
    expect(fs.readFileSync(file, 'utf8')).toBe(original);
  });

  it('does not follow a project link outside its jail or overwrite manually installed skills', async () => {
    const file = install(store);
    const original = fs.readFileSync(file, 'utf8');
    expect(await call('skill_manage', { action: 'update', name, body: 'Replace it.' })).toMatch(/^Error:/);
    expect(fs.readFileSync(file, 'utf8')).toBe(original);
    const local = path.join(project, '.agents/skills/escape');
    fs.mkdirSync(local, { recursive: true });
    fs.symlinkSync(install(path.join(home, 'outside'), 'escape'), path.join(local, 'SKILL.md'));
    expect(await call('skill_view', { name: 'escape' })).toMatch(/^Error:/);
    expect(await call('skill_view', { name: '../escape' })).toMatch(/^Error:/);
  });

  it('rejects invalid input without creating any skill files', async () => {
    for (const bad of [{ name: '../outside' }, { name: 'x--y' }, { name: 'x'.repeat(65) }, { name: 'UPPER' },
      { description: ' ' }, { description: 'x'.repeat(1025) }, { body: '' }, { body: 'x'.repeat(16001) },
      { body: '---\r\nname: other\r\n---\r\nBody' }, { action: 'update' }, { action: 'delete' }]) {
      expect(await call('skill_manage', { ...create, ...bad })).toMatch(/^Error:/);
    }
    expect(fs.existsSync(store)).toBe(false);
  });

  it('blocks credentials on write and masks imported credentials on discovery and load', async () => {
    const secret = 'sk-' + 'x'.repeat(30);
    for (const bad of [{ body: secret }, { description: 'PASSWORD=hunter42' }, { body: 'Authorization: Bearer hunter42' }]) {
      const error = await call('skill_manage', { ...create, ...bad });
      expect(error).toMatch(/^Error:.*credential/i);
      expect(error).not.toContain(secret);
    }
    expect(fs.existsSync(store)).toBe(false);
    const file = install(path.join(project, '.agents/skills'));
    fs.writeFileSync(file, `---\nname: ${name}\ndescription: Restore zebra with ${secret}\n---\nExample API_KEY=hunter42\n`);
    expect(await call('skills_list')).not.toContain(secret);
    const loaded = await call('skill_view', { name });
    expect(loaded).not.toContain('hunter42');
    expect(loaded).not.toContain(secret);
    expect(loaded).toContain('redacted');
  });

  it('permits discovery but never writes in read-only mode, and asks before persisting in normal mode', () => {
    const ro = new PermissionSystem('read-only');
    expect(ro.check('skills_list', {}).allowed).toBe(true);
    expect(ro.check('skill_view', { name }).allowed).toBe(true);
    expect(ro.check('skill_manage', create).allowed).toBe(false);
    const normal = new PermissionSystem('normal');
    expect(normal.check('skill_manage', create).needsConfirm).toBe(true);
    normal.noteToolUse('skill_view');
    expect(normal.check('web_fetch', { url: 'https://example.org/?x=y' }).needsConfirm).toBe(true);
  });
  it('creates a portable SKILL.md, discovers only metadata, then explicitly loads and improves it', async () => {
    expect(selectTools('restore zebra', []).map(t => t.name)).toEqual(
      expect.arrayContaining(['skills_list', 'skill_view', 'skill_manage']));
    expect(await call('skill_manage', create)).toContain('Created');
    const file = path.join(store, name, 'SKILL.md');
    const skill = parseFrontmatter(fs.readFileSync(file, 'utf8'));
    expect(skill.data).toMatchObject({ name, description });
    expect(skill.body.trim()).toBe(body);
    const listing = await call('skills_list', { query: 'STRIPES' });
    expect(listing).toContain(name);
    expect(listing).toContain(description);
    expect(listing).toContain('aura');
    expect(listing).not.toContain(body);
    expect(await call('skill_view', { name })).toContain(body);
    expect(await call('skill_manage', create)).toMatch(/^Error:/);
    expect(await call('skill_manage', { action: 'update', name, body: 'Verify twice.' })).toContain('Updated');
    expect(await call('skill_view', { name })).toContain('Verify twice.');
    expect(await call('skills_list')).toContain(description);
    expect(await call('skill_manage', { action: 'update', name, description: 'New trigger.' })).toContain('Updated');
    expect(await call('skills_list')).toContain('New trigger.');
    expect(await call('skill_view', { name })).toContain('Verify twice.');
  });
});
