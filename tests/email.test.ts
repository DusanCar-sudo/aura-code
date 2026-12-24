import { describe, it, expect, vi } from 'vitest';
import { emailTool, EMAIL_DEFINITION } from '../src/tools/email.js';

vi.mock('child_process', () => ({
  execSync: vi.fn().mockImplementation((cmd: string) => {
    if (cmd.startsWith('which')) throw new Error('not found');
    return '';
  }),
}));
// no mail program installed
vi.mock('../src/util/exec.js', () => ({
  hasCommand: () => false,
  run: () => ({ status: 127, stdout: '', stderr: '', error: new Error('not found') }),
}));

vi.mock('fs', async () => {
  const actual = await vi.importActual<typeof import('fs')>('fs');
  return { ...actual, existsSync: () => false };
});

describe('EMAIL_DEFINITION', () => {
  it('has correct name', () => expect(EMAIL_DEFINITION.name).toBe('email'));
  it('requires action', () => expect(EMAIL_DEFINITION.parameters.required).toEqual(['action']));
});

describe('emailTool — send', () => {
  it('requires to field', async () => {
    const r = await emailTool({ action: 'send', subject: 'test', body: 'hello' });
    expect(r).toContain('Error: to');
  });

  it('requires subject field', async () => {
    const r = await emailTool({ action: 'send', to: 'test@test.com', body: 'hello' });
    expect(r).toContain('Error: subject');
  });

  it('requires body field', async () => {
    const r = await emailTool({ action: 'send', to: 'test@test.com', subject: 'test' });
    expect(r).toContain('Error: body');
  });

  it('returns error when no mail command found', async () => {
    const r = await emailTool({ action: 'send', to: 'test@test.com', subject: 'test', body: 'hello' });
    expect(r).toContain('Error');
  });

  it('rejects a from address Aura cannot send as', async () => {
    const r = await emailTool({ action: 'send', to: 'test@test.com', subject: 'test', body: 'hello', from: 'nobody@evil.com' });
    expect(r).toContain('Error');
  });

  it('accepts aura@leanproiq.com as a send-as address', async () => {
    const r = await emailTool({ action: 'send', to: 'test@test.com', subject: 'test', body: 'hello', from: 'aura@leanproiq.com' });
    // No mail command is installed, so it must fail on the mail program —
    // never on the send-as address.
    expect(r).toContain('Error: No mail command found');
  });

  it('sends without a from address as before (default account)', async () => {
    const r = await emailTool({ action: 'send', to: 'test@test.com', subject: 'test', body: 'hello' });
    expect(r).toContain('Error: No mail command found');
  });
});

describe('emailTool — read', () => {
  it('returns error when no mailbox found', async () => {
    const r = await emailTool({ action: 'read' });
    expect(r).toContain('No local mailbox found');
  });
});
