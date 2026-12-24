import * as fs from 'fs';
import { auraPath } from '../util/aura-home.js';

/**
 * Faith & Orthodox setting — Dusan's own words in ~/.aura/faith.md.
 *
 * Persona block (task-independent), loaded the same way as memory/study
 * blocks. When Dusan edits faith.md the change lands on the next process
 * start. Missing/empty file -> no block, prompt stays valid.
 */
export function loadFaithBlock(): string {
  try {
    const text = fs.readFileSync(auraPath('faith.md'), 'utf8').trim();
    if (!text) return '';
    return `### Faith & Orthodox Setting\n${text}`;
  } catch {
    return '';
  }
}
