/** Agent Skills (agentskills.io). Discovery is shared; mutations are Aura-only. */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { ToolDefinition } from '../providers/types.js';
import { parseFrontmatter } from '../plugins/frontmatter.js';
import { hermesSkillsDir, loadAgentSkills, readSkillFile, redactSkillSecrets, skillRow } from '../plugins/project-skills.js';
import { realpathAllowingMissing, resolveInRoot } from '../safety/path-jail.js';
import * as os from 'os';
import { auraPath } from '../util/aura-home.js';

export const SKILL_DEFINITIONS: ToolDefinition[] = [
  {
    name: 'skills_list', description: 'Find reusable procedures by name or description. Metadata only.',
    parameters: { type: 'object', properties: {
      query: { type: 'string' }, offset: { type: 'number', description: 'Next result offset' },
    }, required: [] },
  },
  {
    name: 'skill_view', description: 'Load a matching SKILL.md by catalog name before following it.',
    parameters: { type: 'object', properties: {
      name: { type: 'string' }, offset: { type: 'number', description: 'Next character offset' },
    }, required: ['name'] },
  },
  {
    name: 'skill_manage', description: 'Save or improve a verified procedure for future sessions. Aura-owned only. No credentials or logs.',
    parameters: { type: 'object', properties: {
      action: { type: 'string', enum: ['create', 'update'] },
      name: { type: 'string', description: 'Lowercase hyphenated slug, max 64' },
      description: { type: 'string', description: 'What and when to use; required on create' },
      body: { type: 'string', description: 'Markdown steps, pitfalls, verification. No frontmatter. Required on create; replaces body on update.' },
    }, required: ['action', 'name'] },
  },
];

type Input = Record<string, unknown>;

/** Fail before display, approval or transcript persistence, not just on disk. */
export function guardSkillInput(name: string, input: Input): Input {
  if (name !== 'skill_manage') return input;
  const fields = Object.values(input).filter(v => typeof v === 'string').join('\n');
  return redactSkillSecrets(fields) === fields ? input : { blocked: 'Remove credentials from this procedure.' };
}

export function skillConfirmation(input: Input): string {
  return `${input.action === 'update' ? 'update' : 'create'} persistent Aura skill ${JSON.stringify(input.name)}`;
}

function offsetOf(input: Input): number {
  const n = input.offset ?? 0;
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : -1;
}

export function listSkills(input: Input, cwd: string): string {
  const offset = offsetOf(input);
  if (offset < 0) return 'Error: expected a nonnegative offset.';
  const query = String(input.query ?? '').trim().toLowerCase();
  const matches = loadAgentSkills(cwd).filter(s => `${s.name} ${s.description}`.toLowerCase().includes(query));
  const page = matches.slice(offset, offset + 15);
  const more = offset + page.length < matches.length ? ` Next offset: ${offset + page.length}.` : '';
  return [`${matches.length} matching skill(s).${more}`,
    ...page.map(skillRow)].join('\n');
}

export function viewSkill(input: Input, cwd: string): string {
  const skill = loadAgentSkills(cwd).find(s => s.name === input.name);
  if (!skill) return 'Error: no such skill. Use skills_list to find its exact name.';
  const file = skill.source ? skill.path : resolveInRoot(cwd, skill.path);
  const raw = redactSkillSecrets(readSkillFile(file));
  const start = offsetOf(input);
  if (start < 0 || start >= raw.length) return 'Error: invalid character offset.';
  const end = start + 12000;
  const more = end < raw.length ? ` Next offset: ${end}.` : '';
  return `${skill.name} [${skill.origin ?? 'project'}] ${skill.path}.${more}\n\n${raw.slice(start, end)}`;
}

export function manageSkill(input: Input, cwd: string): string {
  const { action, name } = input;
  if (action !== 'create' && action !== 'update') return 'Error: use create or update.';
  if (typeof name !== 'string' || name.length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) {
    return 'Error: use a 1–64 character lowercase slug, single hyphens between words.';
  }
  const existing = loadAgentSkills(cwd).find(s => s.name.toLowerCase() === name);
  const dir = path.resolve(auraPath('skills', name));
  const file = path.join(dir, 'SKILL.md');
  if (action === 'create' && (existing || fs.existsSync(file))) return 'Error: skill already exists. View it first.';
  if (action === 'update' && (existing?.origin !== 'aura' || existing.path !== file)) {
    return 'Error: only existing Aura-owned skills can be updated. Imports and project skills are read-only.';
  }
  // Never follow an Aura store/skill/file symlink into an imported library.
  const store = path.dirname(dir);
  const realStore = realpathAllowingMissing(store);
  const foreign = [hermesSkillsDir(), path.join(os.homedir(), '.hermes/skills'), path.join(os.homedir(), '.agents/skills')];
  if ([store, dir, file].some(p => fs.lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink()) ||
      foreign.map(realpathAllowingMissing).some(root => realStore === root || realStore.startsWith(root + path.sep))) {
    return 'Error: refusing to write through a link or into a shared skill store.';
  }
  const original = action === 'update' ? readSkillFile(file) : '';
  const previous = parseFrontmatter(original);
  const header = original.slice(0, original.length - previous.body.length);
  if (action === 'update' && (previous.data.name !== name || !header.includes('\nmetadata:\n  managed-by: aura-code\n'))) {
    return 'Error: only skills created by Aura can be updated.';
  }
  if (input.description === undefined && input.body === undefined) return 'Error: provide description or body.';
  const description = input.description === undefined ? previous?.data.description : input.description;
  const body = input.body === undefined ? previous?.body : input.body;
  if (typeof description !== 'string' || !description.trim() || description.trim().length > 1024) {
    return 'Error: provide a description of 1–1024 characters.';
  }
  if (typeof body !== 'string' || !body.trim() || body.trim().length > 16000 || /^---\s*$/m.test(body.trimStart().split('\n')[0])) {
    return 'Error: provide a short Markdown body without frontmatter (1–16000 characters).';
  }
  const desc = `description: ${JSON.stringify(description.trim())}`;
  const nextHeader = original ? header.replace(/^description: .*$/m, () => desc)
    : `---\nname: ${JSON.stringify(name)}\n${desc}\nmetadata:\n  managed-by: aura-code\n---\n`;
  const raw = `${nextHeader}\n${body.trim()}\n`;
  if (redactSkillSecrets(raw) !== raw || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(description + body)) {
    return 'Error: remove credentials and control characters; refer to environment variable names instead.';
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Publish a complete file in one operation; never overwrite on create.
  const tmp = path.join(dir, `.${crypto.randomUUID()}.tmp`);
  try {
    fs.writeFileSync(tmp, raw, { flag: 'wx', mode: 0o600 });
    if (action === 'create') fs.linkSync(tmp, file);
    else fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  return `${action === 'create' ? 'Created' : 'Updated'} ${name} [aura] at ${file}.`;
}
