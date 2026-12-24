import { execSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import type { ToolDefinition } from '../providers/types.js';
import { auraPath } from '../util/aura-home.js';
import { run, hasCommand } from '../util/exec.js';
import { resolveSendFrom, msmtpAccountFor, allowedSendAs } from './send-as.js';

// ─────────────────────────────────────────────────────────────────────────────
// Email — send and read emails (system mail or configured SMTP)
// ─────────────────────────────────────────────────────────────────────────────

export interface EmailInput {
  action: 'send' | 'read' | 'unread_count';
  to?: string;
  subject?: string;
  body?: string;
  cc?: string;
  from?: string;
  limit?: number;
}

export const EMAIL_DEFINITION: ToolDefinition = {
  name: 'email',
  description:
    'Send and read emails. Uses system mail (sendmail/msmtp) or configured SMTP. ' +
    'For reading, uses local mailbox. Configure ~/.msmtprc or ~/.aura/email.json for SMTP. ' +
    'The `from` field picks which of Aura’s send-as addresses the mail leaves from ' +
    '(e.g. aura@leanproiq.com); omit it for the default.',
  parameters: {
    type: 'object',
    properties: {
      action:  { type: 'string', description: 'Action: send, read, unread_count' },
      to:      { type: 'string', description: 'Recipient email (for send)' },
      subject: { type: 'string', description: 'Email subject (for send)' },
      body:    { type: 'string', description: 'Email body (for send)' },
      cc:      { type: 'string', description: 'CC recipients (for send)' },
      from:    { type: 'string', description: 'Send-as address (optional; e.g. aura@leanproiq.com). Omit for the default address.' },
      limit:   { type: 'number', description: 'Max emails to read (default: 10)' },
    },
    required: ['action'],
  },
};

function getConfig(): { smtp_host?: string; smtp_port?: number; smtp_user?: string; smtp_pass?: string; from?: string } | null {
  const configPath = auraPath('email.json');
  if (!fs.existsSync(configPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch {
    return null;
  }
}

/** Comma-separated addresses → a list, or null if any isn't a plain address. */
export function parseRecipients(to: string): string[] | null {
  const list = to.split(',').map(a => a.trim()).filter(Boolean);
  const ok = list.length > 0 && list.every(a => /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(a));
  return ok ? list : null;
}

/**
 * Hand the message to a local mail program. It used to be
 * `echo "<message>" | msmtp <to>`: $(…) in the body ran, and `to` went into
 * the command unquoted. Now the message is stdin and the addresses are
 * argv, each checked to be an address.
 */
export function sendViaCommand(to: string, subject: string, body: string, from?: string): string {
  const rcpts = parseRecipients(to);
  if (!rcpts) return `Error: not a valid recipient list: ${to}`;
  // a line break in a header would start a new header (hidden Bcc, etc.)
  if (/[\r\n]/.test(subject)) return 'Error: subject cannot contain line breaks';
  const fromHeader = from ? `From: ${from}\n` : '';
  const message = `${fromHeader}To: ${rcpts.join(', ')}\nSubject: ${subject}\nContent-Type: text/plain; charset=UTF-8\n\n${body}`;

  // A send-as address only takes effect when the mail program can send as it:
  // msmtp needs the matching named account (-a). With no mapped account there
  // is no way to send from that address, so say so once instead of quietly
  // mailing from the default — a wrong sender is worse than an error here.
  const msmtpAccount = msmtpAccountFor(from);
  if (from && !msmtpAccount) {
    return `Error: cannot send as ${from} via msmtp (no account for it in ~/.msmtprc). Send-as addresses with an account: ${allowedSendAs().join(', ')}`;
  }
  const msmtpArgs = msmtpAccount ? ['-a', msmtpAccount, '--', ...rcpts] : ['--', ...rcpts];

  const attempts: Array<[string, string[], string]> = [
    ['msmtp', msmtpArgs, message],
    ['sendmail', ['-t'], message],
    ['mail', ['-s', subject, '--', ...rcpts], body],
  ];
  for (const [bin, args, input] of attempts) {
    if (!hasCommand(bin)) continue;
    const r = run(bin, args, { input, timeoutMs: 60_000 });
    if (!r.error && r.status === 0) return `Email sent to ${rcpts.join(', ')} via ${bin}: "${subject}"`;
  }

  return 'Error: No mail command found. Install msmtp, sendmail, or mailutils. Or configure ~/.aura/email.json';
}

function readMail(limit: number): string {
  // Try reading from local mailbox
  const mailPaths = [
    path.join(os.homedir(), 'Mail', 'inbox'),
    '/var/mail/' + os.userInfo().username,
    path.join(os.homedir(), '.mail'),
  ];

  for (const p of mailPaths) {
    if (fs.existsSync(p)) {
      try {
        const content = fs.readFileSync(p, 'utf8');
        if (!content.trim()) return 'Inbox is empty.';

        // Split by mail separators
        const emails = content.split(/^(?=From )/m).filter(e => e.trim());
        const recent = emails.slice(-limit);
        return `Found ${emails.length} emails (showing last ${recent.length}):\n\n${recent.join('\n---\n')}`;
      } catch (e: any) {
        return `Error reading mailbox: ${e?.message}`;
      }
    }
  }

  return 'No local mailbox found. Configure ~/.aura/email.json or use a mail client.';
}

function unreadCount(): string {
  try {
    // Try notmuch
    execSync('which notmuch', { stdio: 'pipe' });
    const count = execSync('notmuch count tag:unread', { encoding: 'utf8' }).trim();
    return `Unread emails: ${count}`;
  } catch { /* not found */ }

  // Fallback to reading
  return 'Cannot count unread emails. Install notmuch or configure mail client.';
}

export async function emailTool(input: EmailInput): Promise<string> {
  switch (input.action) {
    case 'send': {
      if (!input.to) return 'Error: to is required for send';
      if (!input.subject) return 'Error: subject is required for send';
      if (!input.body) return 'Error: body is required for send';
      // No `from` means the configured default: the msmtp default account
      // sends as before, unchanged. An explicit `from` must be one of the
      // allowed send-as addresses and map to an msmtp account.
      const resolved = resolveSendFrom(input.from, undefined);
      if (resolved.error) return resolved.error;
      return sendViaCommand(input.to, input.subject, input.body, resolved.from);
    }

    case 'read': {
      return readMail(input.limit ?? 10);
    }

    case 'unread_count': {
      return unreadCount();
    }

    default:
      return `Error: Unknown email action: ${input.action}`;
  }
}
