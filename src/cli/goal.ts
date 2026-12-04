/**
 * goal.ts — the current goal, one file, zero ceremony.
 *
 * /goal sets it, /goal clear drops it, and the value is stored per project so
 * any agent working in that project can answer "what are we doing?".
 * Stored per project at <projectRoot>/.aura/goal (plain text, one line);
 * with no project root it falls back to ~/.aura/goal (global goal).
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

export function goalPath(projectRoot?: string): string {
  return projectRoot
    ? path.join(projectRoot, '.aura', 'goal')
    : path.join(os.homedir(), '.aura', 'goal');
}

export function readGoal(projectRoot?: string): string {
  try {
    const text = fs.readFileSync(goalPath(projectRoot), 'utf8').trim();
    return text;
  } catch {
    return '';
  }
}

/** Set the goal; empty text clears it. Returns the goal now in effect ('' = none). */
export function writeGoal(projectRoot: string | undefined, text: string): string {
  const p = goalPath(projectRoot);
  const clean = text.trim();
  if (clean.length === 0) {
    fs.rmSync(p, { force: true });
    return '';
  }
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, clean + '\n', 'utf8');
  return clean;
}
