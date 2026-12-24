import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const helper = join(homedir(), '.local/bin/aura-cartesia');
export function hasPaige() { return existsSync(helper); }

export async function paigeSpeech(text: string, voice?: string): Promise<Buffer | undefined> {
  if ((voice && voice.toLowerCase() !== 'paige') || !hasPaige()) return;
  try {
    const task = promisify(execFile)(helper, [], { encoding: 'buffer', maxBuffer: 32_000_000 });
    task.child.stdin?.on('error', () => task.child.kill()).end(text);
    return (await task).stdout;
  } catch {
    console.warn('Cartesia unavailable, trying fallback');
  }
}
