import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { closeComputer, computerTool, setComputerUseEnabled } from '../../src/tools/computer.js';
import { acknowledge, COMPUTER_USE_ENV } from '../../src/tools/screen/disclosure.js';

/**
 * Exercises the sway backend and post-action prefetch without touching the
 * real desktop: fake swaymsg and grim binaries sit first on PATH. What matters
 * here is the cache protocol — a screenshot after an input action reuses the
 * background frame without running grim again, and a fresh screenshot does not.
 */

let dir: string;
let grimLog: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aura-prefetch-'));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  grimLog = path.join(dir, 'grim.log');

  fs.writeFileSync(path.join(bin, 'swaymsg'), `#!/bin/sh
if [ "$1" = "-t" ]; then
  cat <<'JSON'
[{"name":"HDMI-A-1","focused":true,"active":true,"rect":{"x":0,"y":0,"width":1920,"height":1080}}]
JSON
else
  echo '[{"success":true}]'
fi
`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'grim'), `#!/bin/sh
n=0
if [ -f "$GRIM_LOG" ]; then n=$(wc -l < "$GRIM_LOG"); fi
printf '%s\\n' "$*" >> "$GRIM_LOG"
for last; do :; done
printf 'FAKEJPEG%s' "$n" > "$last"
`, { mode: 0o755 });

  vi.stubEnv('AURA_HOME', dir);
  vi.stubEnv(COMPUTER_USE_ENV, '1');
  vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
  vi.stubEnv('SWAYSOCK', path.join(dir, 'sway.sock'));
  vi.stubEnv('WAYLAND_DISPLAY', 'wayland-test');
  vi.stubEnv('AURA_SCREEN_BACKEND', '');
  vi.stubEnv('GRIM_LOG', grimLog);
  setComputerUseEnabled(true);
  acknowledge();
});

afterEach(async () => {
  await closeComputer();
  vi.unstubAllEnvs();
  setComputerUseEnabled(false);
  fs.rmSync(dir, { recursive: true, force: true });
});

const lines = () => fs.existsSync(grimLog) ? fs.readFileSync(grimLog, 'utf8').trim().split('\n').filter(Boolean) : [];
const b64 = (out: unknown): string => {
  const img = (out as { images: string[] }).images[0];
  return Buffer.from(img.slice(img.indexOf(',') + 1), 'base64').toString();
};

describe('computer screenshot prefetch on sway', () => {
  it('captures JPEG and reuses the post-action frame exactly once', async () => {
    const cold = await computerTool({ action: 'screenshot' });
    expect(lines()).toHaveLength(1);
    expect(lines()[0]).toMatch(/-o HDMI-A-1 -s 0\.72\d+ -t jpeg -q 82 /);
    expect((cold as { images: string[] }).images[0]).toMatch(/^data:image\/jpeg;base64,/);
    expect(b64(cold)).toBe('FAKEJPEG0');

    await computerTool({ action: 'move', x: 20, y: 20 });
    await vi.waitFor(() => expect(lines()).toHaveLength(2));

    const cached = await computerTool({ action: 'screenshot' });
    expect(b64(cached)).toBe('FAKEJPEG1');
    expect(lines()).toHaveLength(2);

    const fresh = await computerTool({ action: 'screenshot' });
    expect(b64(fresh)).toBe('FAKEJPEG2');
    expect(lines()).toHaveLength(3);
  });
});
