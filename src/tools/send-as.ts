import * as fs from 'fs';
import { auraPath } from '../util/aura-home.js';

// ─────────────────────────────────────────────────────────────────────────────
// Send-as identities — every address Aura may send mail from.
//
// mail arrives at milodule3@gmail.com (ForwardEmail aliases) and leaves through
// it too, so each send-as address is one alias of that one real account. The
// two outbound paths agree on the same list:
//
//   email tool  → ~/.msmtprc named accounts (msmtp -a <account>)
//   gmail tool  → Gmail "send as" alias of the connected account
//
// ~/.aura/gmail-from.json declares the default and the allowed aliases for the
// gmail tool; the map below mirrors the msmtp account names for the email
// tool. Keep them in step with ~/.msmtprc when an alias is added or removed.
// ─────────────────────────────────────────────────────────────────────────────

/** Send-as address → the `account` name for it in ~/.msmtprc. */
export const MSMTP_ACCOUNT_FOR: Record<string, string> = {
  'aura@leanproiq.com': 'leanproiq-aura',
  'office@leanproiq.com': 'leanproiq-office',
  'dusan.milosavljevic@leanproiq.com': 'leanproiq-dusan',
  'milodule3@gmail.com': 'milodule3',
};

interface GmailFromConfig {
  from?: string;
  aliases?: string[];
}

function loadGmailFromConfig(): GmailFromConfig {
  try {
    return JSON.parse(fs.readFileSync(auraPath('gmail-from.json'), 'utf8')) as GmailFromConfig;
  } catch {
    return {};
  }
}

/** Every address Aura is allowed to send as, from + aliases. */
export function allowedSendAs(): string[] {
  const cfg = loadGmailFromConfig();
  const set = new Set<string>();
  if (cfg.from) set.add(cfg.from.trim().toLowerCase());
  for (const a of cfg.aliases ?? []) set.add(a.trim().toLowerCase());
  // The Gmail tool authenticates as the connected account, and the msmtp
  // path can send as each alias that has an msmtp account. An address is
  // only sendable if at least one path knows it, so the union of the two
  // lists is the full set the model may choose from.
  for (const addr of Object.keys(MSMTP_ACCOUNT_FOR)) set.add(addr);
  return [...set].sort();
}

/** The default send-as address (gmail-from.json `from`), or undefined. */
export function defaultSendAs(): string | undefined {
  const from = loadGmailFromConfig().from?.trim().toLowerCase();
  return from || undefined;
}

/**
 * Pick the From address for one send. An explicit `requested` address wins
 * when it is in the allowed list; anything else is rejected so the model
 * cannot make mail leave from an address the account cannot send as.
 */
export function resolveSendFrom(
  requested: string | undefined,
  fallback: string | undefined,
  extraAllowed: string[] = [],
): { from: string | undefined; error?: string } {
  const allowed = [...allowedSendAs(), ...extraAllowed.map((a) => a.trim().toLowerCase()).filter(Boolean)];
  if (requested) {
    const wants = requested.trim().toLowerCase();
    if (!allowed.includes(wants)) {
      return { from: undefined, error: `Error: cannot send as ${requested}. Allowed send-as addresses: ${allowed.join(', ')}` };
    }
    return { from: wants };
  }
  return { from: fallback };
}

/** msmtp account for a send-as address, if one is configured. */
export function msmtpAccountFor(from: string | undefined): string | undefined {
  if (!from) return undefined;
  return MSMTP_ACCOUNT_FOR[from.trim().toLowerCase()];
}
