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

function renderQr(payload: string): string | null {
  try {
    return execFileSync('qrencode', ['-t', 'ANSIUTF8', '-m', '1', payload], {
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    }).toString();
  } catch {
    return null;
  }
}

function addNamedDevice(name: string, port: number): number {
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
    console.log('  Scan this QR code in Aura Droid (one-time permanent setup):\n');
    for (const line of qr.trimEnd().split('\n')) {
      console.log('    ' + line);
    }
    console.log('');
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
