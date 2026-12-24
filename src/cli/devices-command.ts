import * as os from 'os';
import { execFileSync } from 'child_process';
import chalk from 'chalk';
import {
  pickLanAddress,
  tailscaleAddress,
  tailscaleDnsName,
  existingLanCertFingerprint,
} from '../server/lan.js';
import { createPairingCode, loadDevices, revokeDevice, devicesPath, pendingPairings } from '../server/devices.js';

import { CYAN, ERR } from './diamond.js';

function heading(text: string): void {
  console.log('\n  ' + CYAN.bold(text) + '\n');
}

function relativeAge(iso: string | null): string {
  if (!iso) return 'never';
  const ms = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(ms) || ms < 0) return 'unknown';
  const mins = Math.floor(ms / 60_000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

function listDevices(): number {
  const devices = loadDevices();
  const waiting = pendingPairings();

  if (devices.length === 0 && waiting.length === 0) {
    heading('No paired devices');
    console.log('  Pair one with:  ' + CYAN('aura devices add "Mum\'s phone"') + '\n');
    return 0;
  }

  if (waiting.length > 0) {
    heading(`Waiting to pair (${waiting.length})`);
    for (const p of waiting) {
      const mins = Math.max(0, Math.round((new Date(p.expiresAt).getTime() - Date.now()) / 60_000));
      console.log('  ' + chalk.bold(p.name) + '  code ' + CYAN.bold(p.code)
        + chalk.dim(`  expires in ${mins}m`));
    }
    console.log('');
  }

  if (devices.length === 0) return 0;

  heading(`Paired devices (${devices.length})`);
  const width = Math.max(...devices.map(d => d.name.length), 4);
  for (const d of devices) {
    console.log(
      '  ' + chalk.bold(d.name.padEnd(width))
      + '  ' + chalk.dim(d.id)
      + '  ' + chalk.dim('last seen ' + relativeAge(d.lastSeenAt)),
    );
  }
  console.log('\n  ' + chalk.dim(devicesPath()) + '\n');
  return 0;
}

function buildPairUri(hosts: string[], port: number, code: string): string {
  const params = new URLSearchParams();
  params.set('hosts', hosts.join(','));
  params.set('port', String(port));
  params.set('code', code);
  const hostName = os.hostname().trim();
  if (hostName) params.set('name', hostName);
  const fp = existingLanCertFingerprint();
  if (fp) params.set('fp', fp);
  return `aura://pair?${params.toString()}`;
}

function renderQr(payload: string, level: 'L' | 'M' | 'Q' | 'H' = 'L'): string | null {
  try {
    return execFileSync('qrencode', ['-t', 'ANSIUTF8', '-m', '1', '-l', level, payload], {
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    }).toString();
  } catch {
    return null;
  }
}

function qrLines(qr: string): string[] {
  return qr.trimEnd().split('\n');
}

function visibleWidth(line: string): number {
  // Strip SGR colour escapes emitted by qrencode; block glyphs are one column each.
  return line.replace(/\x1b\[[0-9;]*m/g, '').length;
}

/**
 * Pick the strongest error-correction level whose rendered QR fits the
 * terminal viewport. A higher level survives a dropped/overwritten terminal
 * line; the "black stripe" corruption that ate one row of the pairing QR was
 * still decodable at M/H in testing. Prefer H, then Q, M, L.
 */
function bestFittingQr(
  payload: string,
  cols: number,
  rows: number,
): { qr: string; level: 'L' | 'M' | 'Q' | 'H' } | null {
  for (const level of ['H', 'Q', 'M', 'L'] as const) {
    const qr = renderQr(payload, level);
    if (!qr) return null;
    const lines = qrLines(qr);
    const width = Math.max(...lines.map(visibleWidth)) + 4;
    // Heading + blank + QR lines + blank + hint line + trailing newline row.
    if (lines.length + 5 <= rows && width <= cols) return { qr, level };
  }
  return null;
}

/**
 * Show the QR on the alternate screen, where the terminal has no scrollback
 * to corrupt it, and wait until the user dismisses it. Restores the normal
 * screen (and terminal modes) on Enter/q/Esc, Ctrl+C, or termination signals.
 */
function showQrAltScreen(qr: string): Promise<void> {
  return new Promise(resolve => {
    const out = process.stdout;
    const stdin = process.stdin as typeof process.stdin & {
      isRaw?: boolean;
      setRawMode?: (mode: boolean) => void;
    };
    let finished = false;
    const wasRaw = Boolean(stdin.isRaw);
    const cleanup = (): void => {
      if (finished) return;
      finished = true;
      process.removeListener('SIGINT', onSignal);
      process.removeListener('SIGTERM', onSignal);
      stdin.removeListener('data', onData);
      try { stdin.setRawMode?.(wasRaw); } catch { /* ignore */ }
      try { stdin.pause(); } catch { /* ignore */ }
      try { out.write('\x1b[?25h\x1b[?1049l'); } catch { /* ignore */ }
      resolve();
    };
    const onSignal = (): void => cleanup();
    const onData = (chunk: Buffer | string): void => {
      const text = chunk.toString();
      if (/[\r\nq\x1b\x03]/.test(text)) cleanup();
    };
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
    try { stdin.setRawMode?.(true); } catch { /* ignore */ }
    stdin.on('data', onData);
    try { stdin.resume(); } catch { /* ignore */ }
    out.write('\x1b[?1049h\x1b[?25l\x1b[2J\x1b[H');
    out.write('  Scan this QR code in Aura Droid (one-time permanent setup):\n\n');
    out.write(qrLines(qr).map(line => '    ' + line).join('\n') + '\n');
    out.write('\n  Press Enter, q or Esc when done — the link and manual code will appear below.\n');
  });
}

async function addNamedDevice(name: string, port: number): Promise<number> {
  if (!name.trim()) {
    console.error(ERR('\n  Give the device a name, e.g. aura devices add "Mum\'s phone"\n'));
    return 1;
  }

  const pairing = createPairingCode(name);
  const minutes = Math.max(1, Math.round((new Date(pairing.expiresAt).getTime() - Date.now()) / 60_000));

  const wifi = pickLanAddress();
  const ts = tailscaleAddress();
  const tsDns = ts ? tailscaleDnsName() : null;

  const hosts: string[] = [];
  if (ts) hosts.push(ts.address);
  if (tsDns && !hosts.includes(tsDns)) hosts.push(tsDns);
  if (wifi && !hosts.includes(wifi.address)) hosts.push(wifi.address);
  if (hosts.length === 0) hosts.push('127.0.0.1');

  const pairUri = buildPairUri(hosts, port, pairing.code);
  const qr = renderQr(pairUri);

  heading(`Pairing "${pairing.name}"`);
  if (qr) {
    const interactive = Boolean(process.stdout.isTTY && process.stdin.isTTY);
    let shown = false;
    if (interactive) {
      const cols = process.stdout.columns ?? 80;
      const rows = process.stdout.rows ?? 24;
      const fit = bestFittingQr(pairUri, cols, rows);
      if (fit) {
        await showQrAltScreen(fit.qr);
        shown = true;
      }
    }
    if (!shown) {
      // Non-interactive or a pane too small for the strongest codes. Level M
      // already recovers the one-line stripe that prompted this fix.
      const safeQr = renderQr(pairUri, 'M') ?? qr;
      console.log('  Scan this QR code in Aura Droid (one-time permanent setup):\n');
      process.stdout.write(qrLines(safeQr).map(line => '    ' + line).join('\n') + '\n\n');
    }
  }
  console.log('  Or paste / open this link on the phone:\n');
  console.log('    ' + CYAN(pairUri) + '\n');
  console.log('  Manual entry:\n');
  console.log('    Code     ' + CYAN.bold(pairing.code.split('').join(' ')));
  if (ts) {
    console.log('    Address  ' + chalk.bold(ts.address)
      + chalk.dim('   (Tailscale — works on any network)'));
    if (wifi) {
      console.log('    Wi-Fi    ' + chalk.bold(wifi.address) + chalk.dim(`   (automatic fallback, ${wifi.iface})`));
    }
  } else if (wifi) {
    console.log('    Address  ' + chalk.bold(wifi.address) + chalk.dim(`   (Wi-Fi, ${wifi.iface})`));
  } else {
    console.log('    Address  ' + chalk.bold('127.0.0.1') + chalk.dim('   (over USB)'));
  }
  console.log('    Port     ' + chalk.bold(String(port)) + '\n');
  console.log(chalk.dim(`  Valid ${minutes} minutes, once. The phone swaps it for a permanent token`));
  console.log(chalk.dim('  and saves all addresses above for automatic Wi-Fi / Tailscale failover.') + '\n');
  return 0;
}

function revokeNamedDevice(idOrName: string): number {
  if (!idOrName.trim()) {
    console.error(ERR('\n  Which device? Run `aura devices` to see their ids.\n'));
    return 1;
  }
  const removed = revokeDevice(idOrName);
  if (!removed) {
    console.error(ERR(`\n  No paired device matches "${idOrName}".\n`));
    return 1;
  }
  // The token is only ever compared against the stored hash, so deleting the
  // row is the whole revocation — there is no cached copy to invalidate.
  // A device holding the old token is refused at the next handshake.
  console.log('\n  ' + CYAN('Revoked') + ` "${removed.name}". `
    + chalk.dim('It will be refused at its next connection.') + '\n');
  return 0;
}

/** Returns the process exit code. */
export async function runDevices(sub: string, args: string[], port = 7337): Promise<number> {
  switch (sub) {
    case 'list':
      return listDevices();
    case 'add':
      return addNamedDevice(args.join(' '), port);
    case 'revoke':
    case 'remove':
      return revokeNamedDevice(args.join(' '));
    default:
      console.error(ERR(`\n  Unknown: aura devices ${sub}`));
      console.log('  Usage: aura devices [list | add <name> | revoke <id|name>]\n');
      return 1;
  }
}
