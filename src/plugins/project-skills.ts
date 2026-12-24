/** One metadata catalog across project, personal and imported Agent Skills.
 * Discovery never puts Markdown bodies into the prompt. See specialization.ts
 * for task routing and tools/skills.ts for explicit loading and persistence. */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { auraPath } from '../util/aura-home.js';
import { parseFrontmatter } from './frontmatter.js';
import { loadAllPlugins } from './loader.js';
import { resolveInRoot } from '../safety/path-jail.js';
import { redactSecrets } from '../record/store.js';

/** One catalog entry. Deliberately no body — see the module comment. */
export interface ProjectSkill {
  source?: 'shared';
  /** Store that supplied this entry. Missing for project-local skills. */
  origin?: 'aura' | 'shared' | 'agents' | 'hermes' | 'plugin';
  alwaysOn?: boolean;
  /** Directory name, or frontmatter `name:` when it sets one. */
  name: string;
  /** One-line summary the model routes on. Never empty (see loadProjectSkills). */
  description: string;
  /** Absolute path to SKILL.md, for the agent to read on demand. */
  path: string;
}

/**
 * Where skills live, in priority order. Both are scanned rather than the first
 * that exists: `skills add` writes the real files to .agents/skills and leaves
 * .claude/skills as symlinks to them, but other installers do the reverse, and
 * a repo can legitimately have hand-written skills in only one. Duplicates are
 * collapsed by resolved path, so the symlink layout yields each skill once.
 */
const SKILL_DIRS = ['.agents/skills', '.claude/skills'];

/** Longest description kept. Past this the entry is costing prompt budget
 *  without telling the model anything the first clause did not. */
const MAX_DESCRIPTION = 200;

/**
 * Read the skill catalog for a project. Never throws — a missing directory, an
 * unreadable file, or malformed frontmatter yields fewer entries, never an
 * error: skills are an enhancement, and a broken one must not stop a task.
 */
export function loadProjectSkills(projectRoot: string): ProjectSkill[] {
  return scanSkills(SKILL_DIRS.map(dir => path.resolve(projectRoot, dir)), 0, projectRoot);
}

export function hermesSkillsDir(): string {
  return path.join(process.env.HERMES_HOME?.trim() || path.join(os.homedir(), '.hermes'), 'skills');
}

/** Project wins, then Aura's own store, then read-only shared imports.
 * AURA_SKILLS_DIR overrides imports, never the target for learned skills. */
export function loadAvailableSkills(projectRoot: string): ProjectSkill[] {
  const override = process.env.AURA_SKILLS_DIR?.trim();
  const roots: [string, ProjectSkill['origin']][] = [[auraPath('skills'), 'aura']];
  if (override) roots.push([override, 'shared']);
  else roots.push([path.join(os.homedir(), '.agents/skills'), 'agents'], [hermesSkillsDir(), 'hermes']);
  const skills = new Map<string, ProjectSkill>();
  for (const skill of loadProjectSkills(projectRoot)) {
    const key = skill.name.toLowerCase();
    if (!skills.has(key)) skills.set(key, skill);
  }
  for (const [dir, origin] of roots) {
    for (const skill of scanSkills([path.resolve(dir)], 2)) {
      const key = skill.name.toLowerCase();
      if (!skills.has(key)) skills.set(key, { ...skill, source: 'shared', origin });
    }
  }
  return [...skills.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Best effort, not a substitute for keeping credentials out of procedures. */
export function redactSkillSecrets(text: string): string {
  return redactSecrets(text)
    .replace(/-----BEGIN [^-\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\n]*PRIVATE KEY-----|$)/gi, '[redacted private key]')
    .replace(/\b(?:bearer|basic)\s+[\w+/=.-]{6,}/gi, '[redacted authorization]')
    .replace(/\b[\w-]*(?:api[_-]?key|password|passwd|secret|token)["']?\s*[:=]\s*["']?(?![$<\s"'])[^\s"',;]+/gi, '[redacted credential]')
    .replace(/:\/\/[^\s/:@]+:[^\s@]+@/g, '://[redacted]@');
}

/** Never follow a SKILL.md link to an arbitrary file or block on a pipe.
 * Discovery reads just a bounded prefix, not every installed procedure. */
export function readSkillFile(file: string, headerOnly = false): string {
  const real = fs.realpathSync(file);
  const stat = fs.statSync(real);
  if (path.basename(real) !== 'SKILL.md' || !stat.isFile() || stat.size > 512 * 1024) {
    throw new Error('Not a regular SKILL.md within the size limit.');
  }
  if (!headerOnly) return fs.readFileSync(real, 'utf8');
  const fd = fs.openSync(real, 'r');
  try {
    const buf = Buffer.allocUnsafe(Math.min(stat.size, 8192));
    return buf.toString('utf8', 0, fs.readSync(fd, buf));
  } finally { fs.closeSync(fd); }
}

function scanSkills(dirs: string[], maxDepth: number, projectRoot?: string): ProjectSkill[] {
  const byRealPath = new Map<string, ProjectSkill>();

  function scan(dir: string, depth: number): void {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      // withFileTypes reports a symlinked directory as a symlink, and the
      // .claude/skills layout is entirely symlinks, so both are accepted.
      if (entry.name.startsWith('.') || (!entry.isDirectory() && !entry.isSymbolicLink())) continue;

      const skillFile = path.join(dir, entry.name, 'SKILL.md');
      let key: string;
      let raw: string;
      try {
        key = fs.realpathSync(skillFile);
        if (projectRoot) resolveInRoot(projectRoot, key);
        if (byRealPath.has(key)) continue;
        raw = readSkillFile(key, true);
      } catch {
        if (depth < maxDepth) scan(path.join(dir, entry.name), depth + 1);
        continue;
      }

      let description: string;
      let name: string;
      try {
        const { data } = parseFrontmatter(raw);
        description = cleanDescription(data.description);
        name = typeof data.name === 'string' && data.name.trim() ? data.name.trim() : entry.name;
      } catch {
        continue;   // malformed frontmatter
      }

      // A skill with no description is unroutable: the model would have to
      // read the body to find out whether the body is worth reading. Listing
      // it would spend prompt budget to offer a coin flip.
      if (!description || !/^[\p{L}\p{N}_.-]{1,128}$/u.test(name) || redactSkillSecrets(name) !== name) continue;

      byRealPath.set(key, { name, description, path: skillFile });
    }
  }

  for (const dir of dirs) scan(dir, 0);
  return [...byRealPath.values()].sort((first, second) => first.name.localeCompare(second.name));
}

/** Plugins keep their own qualified names and CLI invocation. Their bodies
 * must not be pasted into task history by the old web-keyword gate. */
export function loadAgentSkills(projectRoot: string): ProjectSkill[] {
  const skills = loadAvailableSkills(projectRoot);
  for (const plugin of loadAllPlugins()) {
    for (const skill of plugin.skills) {
      const name = `${plugin.name}:${skill.name}`;
      if (!/^[\w.-]{1,100}:[\w.-]{1,128}$/.test(name) || redactSkillSecrets(name) !== name) continue;
      skills.push({
        name, description: cleanDescription(skill.description) || 'Installed plugin procedure.',
        source: 'shared', origin: 'plugin', alwaysOn: skill.alwaysOn,
        path: path.join(skill.dir, 'SKILL.md'),
      });
    }
  }
  return skills;
}

export function skillRow(s: ProjectSkill): string {
  return `- ${s.name} [${s.origin ?? 'project'}${s.alwaysOn ? ', always-on' : ''}] — ${s.description}`;
}

/** Short, provenance-labelled routing hints. No host paths or instructions. */
export function formatSkillCatalog(skills: ProjectSkill[]): string {
  if (!skills.length) return '';
  return `\n\n## Available skills (metadata only)\n${skills.map(skillRow).join('\n').slice(0, 3000)}`;
}

/** First sentence of a description, collapsed to one line and capped. Returns
 *  '' for anything that is not a usable string. */
function cleanDescription(value: unknown): string {
  if (typeof value !== 'string') return '';
  // Frontmatter descriptions are routinely wrapped across lines, and some are
  // block scalars whose value is the literal "|" (a nested structure the
  // parser skips) — those collapse to empty and get dropped by the caller.
  const flat = redactSkillSecrets(value).replace(/\s+/g, ' ').trim().replace(/^\|$/, '');
  if (!flat) return '';
  if (flat.length <= MAX_DESCRIPTION) return flat;

  // Prefer cutting at a sentence end inside the budget; a mid-clause cut reads
  // as a truncated fact rather than a short summary.
  const window = flat.slice(0, MAX_DESCRIPTION);
  const stop = Math.max(window.lastIndexOf('. '), window.lastIndexOf('? '), window.lastIndexOf('! '));
  if (stop > MAX_DESCRIPTION / 2) return window.slice(0, stop + 1);
  return window.trimEnd() + '…';
}
