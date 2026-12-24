import { describe, it, expect, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aura-send-as-'));

// Point AURA_HOME at a temp dir so these tests never read the real
// ~/.aura/gmail-from.json — send-as resolution must work from config alone.
vi.stubEnv('AURA_HOME', dir);

describe('send-as', () => {
  it('aura@leanproiq.com is an allowed send-as address with an msmtp account', async () => {
    const { allowedSendAs, msmtpAccountFor, resolveSendFrom } = await import('../src/tools/send-as.js');
    expect(allowedSendAs()).toContain('aura@leanproiq.com');
    expect(msmtpAccountFor('aura@leanproiq.com')).toBe('leanproiq-aura');
    expect(resolveSendFrom('aura@leanproiq.com', undefined)).toEqual({ from: 'aura@leanproiq.com' });
  });

  it('defaults to the gmail-from.json address when it exists', async () => {
    fs.writeFileSync(path.join(dir, 'gmail-from.json'), JSON.stringify({
      from: 'aura@leanproiq.com',
      aliases: ['aura@leanproiq.com', 'office@leanproiq.com'],
    }));
    const { defaultSendAs, resolveSendFrom } = await import('../src/tools/send-as.js');
    expect(defaultSendAs()).toBe('aura@leanproiq.com');
    expect(resolveSendFrom(undefined, defaultSendAs())).toEqual({ from: 'aura@leanproiq.com' });
  });

  it('rejects an address that cannot send as anything', async () => {
    const { resolveSendFrom } = await import('../src/tools/send-as.js');
    const r = resolveSendFrom('nobody@evil.com', undefined);
    expect(r.from).toBeUndefined();
    expect(r.error).toContain('cannot send as');
  });

  it('without a from and without a default, sends from undefined (account default)', async () => {
    const { resolveSendFrom } = await import('../src/tools/send-as.js');
    expect(resolveSendFrom(undefined, undefined)).toEqual({ from: undefined });
  });
});
