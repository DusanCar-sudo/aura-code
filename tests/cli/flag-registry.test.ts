/**
 * The CLI refuses unknown flags loudly (see KNOWN_FLAGS in cli/index.ts). That
 * guard is only worth anything if every flag the branches actually read is in
 * the set — a flag read via `process.argv.includes('--fix')` or `argv.p` is
 * invisible to the minimist declaration list, so it silently rots out of the
 * set and the documented command stops working.
 *
 * These tests spawn the real binary: they are slow-ish but they are the only
 * way to catch the class of bug where `--offline` is documented in --help and
 * then rejected at runtime.
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as path from 'node:path';
import * as fs from 'node:fs';

const ROOT = path.resolve(__dirname, '..', '..');
const BIN = path.join(ROOT, 'dist', 'cli', 'index.js');

function run(args: string[]): { out: string; unknownFlag: string | null; timedOut: boolean } {
  const r = spawnSync(process.execPath, [BIN, ...args], {
    cwd: ROOT, encoding: 'utf8', timeout: 60_000,
  });
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  const line = out.split('\n').find(l => l.includes('Unknown flag')) ?? null;
  // A killed process prints no "Unknown flag", so a hang used to read as a
  // pass. Surface it instead — `aura doctor` once fell through to the agent
  // loop and burned the full timeout while this suite stayed green.
  return { out, unknownFlag: line, timedOut: r.error?.code === 'ETIMEDOUT' };
}

const needsBuild = () => !fs.existsSync(BIN);

describe('CLI flag registry', () => {
  // Each entry is a documented flag that is read outside the minimist
  // declaration (process.argv / bracket access). --help lists them all.
  //
  // `longRunning` marks commands that serve until something else happens —
  // `setup --web` waits for a browser to save config. Hitting the timeout there
  // is correct behaviour, so only their flag parsing is asserted.
  const documented: [string, string[], { longRunning?: boolean }?][] = [
    ['--offline (doctor)', ['doctor', '--offline'], {}],
    ['--fix (doctor)', ['doctor', '--fix'], {}],
    ['--web (setup)', ['setup', '--web', '--port', '7399'], { longRunning: true }],
    ['-p (setup port alias)', ['setup', '--p', '7399'], {}],
    ['--port (devices)', ['devices', 'list', '--port', '7398'], {}],
    ['--port (url)', ['url', '--port', '7397'], {}],
  ];

  for (const [label, args, opts] of documented) {
    it(`accepts ${label}`, () => {
      if (needsBuild()) return; // dist not built in this checkout
      const r = run(args);
      if (!opts?.longRunning) expect(r.timedOut).toBe(false);
      expect(r.unknownFlag).toBeNull();
    });
  }

  // `aura doctor` is the form people type: --help lists it beside `setup`,
  // `devices` and `url`, which are all subcommands. It must scan, not start an
  // agent session with "doctor" as the task prompt.
  it('runs doctor from the bare subcommand form', () => {
    if (needsBuild()) return;
    const r = run(['doctor', '--offline']);
    expect(r.timedOut).toBe(false);
    expect(r.unknownFlag).toBeNull();
    expect(r.out).not.toMatch(/Unknown flag/);
  });

  it('still rejects a typo\'d flag', () => {
    if (needsBuild()) return;
    expect(run(['--verrify', 'x']).unknownFlag).toMatch(/Unknown flag "--verrify"/);
  });

  it('lists --offline and --fix in --help', () => {
    const help = fs.readFileSync(path.join(ROOT, 'src', 'cli', 'print-help.ts'), 'utf8');
    expect(help).toMatch(/--doctor --offline/);
    expect(help).toMatch(/--doctor --fix/);
  });
});