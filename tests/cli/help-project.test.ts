import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import {
  PALETTE_COMMANDS,
  buildHelpCommands,
  filterCommands,
  slashSuggestions,
} from '../../src/cli/command-palette.js';
import { resolveAuraRoot } from '../../src/agent/context.js';
import type { LoadedPlugin } from '../../src/plugins/types.js';

let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'aura-help-')); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

const plugin: LoadedPlugin = {
  name: 'pr-tools',
  path: '/plugins/pr-tools',
  manifest: { name: 'pr-tools' },
  commands: [{ name: 'review', pluginName: 'pr-tools', description: 'Review a PR', body: '', filePath: '' }],
  skills: [{ name: 'triage', pluginName: 'pr-tools', description: 'Triage issues', body: '', dir: '' }],
  agents: [{ name: 'scout', pluginName: 'pr-tools', description: 'Scout agent', systemPrompt: '', filePath: '' }],
  hooks: [],
  mcpServerCount: 0,
};

describe('resolveAuraRoot', () => {
  it('resolves a relative cwd to an absolute root', () => {
    expect(resolveAuraRoot(root)).toBe(path.resolve(root));
    expect(path.isAbsolute(resolveAuraRoot('some/relative/dir'))).toBe(true);
  });
});

describe('buildHelpCommands', () => {
  it('appends plugin, project skill and workflow items with categories', () => {
    const cmds = buildHelpCommands(root, {
      plugins: [plugin],
      projectSkills: [{ name: 'my-skill', description: 'My skill', path: '/x/SKILL.md' }],
      workflows: [{ name: 'nightly', description: 'Nightly run' }],
    });
    expect(cmds.find(c => c.id === '/pr-tools:review')?.category).toBe('Project:pr-tools');
    expect(cmds.find(c => c.id === '/pr-tools:triage')).toBeTruthy();
    expect(cmds.find(c => c.id === '/pr-tools:scout')).toBeTruthy();
    expect(cmds.find(c => c.id === '/my-skill')?.category).toBe('Project');
    expect(cmds.find(c => c.id === '/workflow nightly')?.category).toBe('Workflows');
    expect(cmds.length).toBeGreaterThan(PALETTE_COMMANDS.length);
  });

  it('dedupes by id, built-in wins', () => {
    const cmds = buildHelpCommands(root, {
      plugins: [],
      projectSkills: [{ name: 'help', description: 'Shadow attempt', path: '/x/SKILL.md' }],
      workflows: [],
    });
    const helps = cmds.filter(c => c.id === '/help');
    expect(helps).toHaveLength(1);
    expect(helps[0]!.label).toBe('Help');
  });

  it('accepts WorkflowState-shaped workflows', () => {
    const cmds = buildHelpCommands(root, {
      plugins: [], projectSkills: [],
      workflows: [{
        definition: { id: 'w1', name: 'deploy', description: 'Deploy it', steps: [], createdAt: 1 },
        status: 'done', stepStates: [], currentStep: -1,
      }],
    });
    expect(cmds.find(c => c.id === '/workflow deploy')?.description).toBe('Deploy it');
  });

  it('empty projectRoot with empty sources yields built-ins only, never throws', () => {
    // Built-ins only, deduped: PALETTE_COMMANDS itself lists /cost and
    // /context twice, and the help list must not.
    const builtins = buildHelpCommands('', { plugins: [], projectSkills: [], workflows: [] });
    expect(new Set(builtins.map(c => c.id)).size).toBe(builtins.length);
    expect(builtins.every(c => PALETTE_COMMANDS.some(p => p.id === c.id))).toBe(true);
    expect(buildHelpCommands('/nonexistent/aura/root/xyz', { plugins: [], projectSkills: [], workflows: [] })).toEqual(builtins);
  });

  it('reads real project skills from .agents/skills under the root', () => {
    const dir = path.join(root, '.agents/skills', 'my-skill');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: my-skill\ndescription: Does my thing.\n---\n\nBody.\n');
    const cmds = buildHelpCommands(root, { plugins: [], workflows: [] });
    expect(cmds.find(c => c.id === '/my-skill')?.description).toBe('Does my thing.');
  });

  it('dynamic list flows through filterCommands and slashSuggestions', () => {
    const cmds = buildHelpCommands(root, {
      plugins: [], workflows: [],
      projectSkills: [{ name: 'my-skill', description: 'My skill', path: '/x/SKILL.md' }],
    });
    expect(filterCommands('my-skill', cmds).map(c => c.id)).toContain('/my-skill');
    expect(slashSuggestions('/my', cmds).map(c => c.id)).toContain('/my-skill');
    expect(slashSuggestions('/my', PALETTE_COMMANDS).map(c => c.id)).not.toContain('/my-skill');
    expect(slashSuggestions('/skills ', cmds).map(c => c.id)).toEqual(['/my-skill']);
    expect(slashSuggestions('/skills my skill', cmds)[0]?.skillPath).toBe('/x/SKILL.md');
    expect(slashSuggestions('/skills absent', cmds)).toEqual([]);
  });
});
