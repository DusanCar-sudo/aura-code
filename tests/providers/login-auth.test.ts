import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  hasCodexLogin,
  hasAnthropicLogin,
  hasNousLogin,
  hasLoginFor,
  resetLoginCache,
  resolveCodexLogin,
  resolveAnthropicLogin,
  resolveNousLogin,
  codexAuthFile,
  claudeConfigFile,
  claudeCredentialsFile,
  hasClaudeOAuthLogin,
  peekClaudeOAuthLogin,
  storedClaudeOAuthToken,
  resolveClaudeOAuthLogin,
  metaAuthFile,
  hasMetaLogin,
  resolveMetaLogin,
  nousSharedAuthFile,
  hermesAuthFile,
  googleCredsFile,
  googleProjectsFile,
  googleProjectFile,
  hasGoogleLogin,
  resolveGoogleLogin,
  CODEX_RESPONSES_BASE_URL,
} from '../../src/providers/login-auth.js';

/**
 * Login stores are read from $HOME at call time, so every test runs against a
 * throwaway home. The point of these tests is what the module does NOT do:
 * none of them may reach the network, and none of them may create a file the
 * user's own CLI did not write.
 */

let home: string;
let originalHome: string | undefined;

function write(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
}

/** A JWT whose payload is `payload` — used to put a real expiry on a token. */
function jwtWithExp(expSeconds: number): string {
  const enc = (o: unknown) =>
    Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${enc({ alg: 'HS256', typ: 'JWT' })}.${enc({ exp: expSeconds })}.signature`;
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'aura-login-'));
  originalHome = process.env.HOME;
  process.env.HOME = home;
  resetLoginCache();
});

afterEach(() => {
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  resetLoginCache();
  fs.rmSync(home, { recursive: true, force: true });
});

describe('presence checks — no network, no writes', () => {
  it('reports no login for any family on an empty home', () => {
    expect(hasCodexLogin()).toBe(false);
    expect(hasAnthropicLogin()).toBe(false);
    expect(hasNousLogin()).toBe(false);
    expect(hasLoginFor('codex')).toBe(false);
    expect(hasLoginFor('anthropic')).toBe(false);
    expect(hasLoginFor('nous')).toBe(false);
    expect(hasLoginFor('openai-compatible')).toBe(false);
  });

  it('creates no store while probing an empty home', () => {
    hasCodexLogin();
    hasAnthropicLogin();
    hasNousLogin();
    expect(fs.readdirSync(home)).toEqual([]);
  });

  it('reads the Codex store from $HOME/.codex/auth.json', () => {
    write(codexAuthFile(), { tokens: { access_token: 'opaque-codex' } });
    expect(hasCodexLogin()).toBe(true);
    expect(hasLoginFor('codex')).toBe(true);
    expect(hasNousLogin()).toBe(false);
  });

  it("reads Claude Code's key from $HOME/.claude.json", () => {
    write(claudeConfigFile(), { primaryApiKey: '  sk-ant-login  ' });
    expect(hasAnthropicLogin()).toBe(true);
    expect(hasLoginFor('anthropic')).toBe(true);
  });

  it('reads the Nous login from either Hermes store', () => {
    write(hermesAuthFile(), { providers: { nous: { access_token: 'store-token' } } });
    expect(hasNousLogin()).toBe(true);
    fs.rmSync(hermesAuthFile());
    expect(hasNousLogin()).toBe(false);
    write(nousSharedAuthFile(), { refresh_token: 'shared-refresh' });
    expect(hasNousLogin()).toBe(true);
  });
});

describe('resolveAnthropicLogin', () => {
  it('returns the trimmed key', () => {
    write(claudeConfigFile(), { primaryApiKey: '  sk-ant-api03-abc  ' });
    expect(resolveAnthropicLogin()).toEqual({ apiKey: 'sk-ant-api03-abc' });
  });

  it('treats a blank or non-string value as no login', () => {
    write(claudeConfigFile(), { primaryApiKey: '   ' });
    expect(resolveAnthropicLogin()).toBeUndefined();
    write(claudeConfigFile(), { primaryApiKey: 42 });
    expect(resolveAnthropicLogin()).toBeUndefined();
  });

  it('treats an unparseable config as no login', () => {
    fs.writeFileSync(claudeConfigFile(), '{not json', { mode: 0o600 });
    expect(resolveAnthropicLogin()).toBeUndefined();
  });
});

describe('Claude subscription OAuth', () => {
  it('reports no OAuth login on an empty home and creates no store', () => {
    expect(hasClaudeOAuthLogin()).toBe(false);
    expect(peekClaudeOAuthLogin()).toBeUndefined();
    expect(storedClaudeOAuthToken()).toBeUndefined();
    expect(fs.readdirSync(home)).toEqual([]);
  });

  it('reads a fresh OAuth token from ~/.claude/.credentials.json', async () => {
    write(claudeCredentialsFile(), {
      claudeAiOauth: {
        accessToken: 'sk-ant-oat-test',
        refreshToken: 'sk-ant-ort-test',
        expiresAt: Date.now() + 60 * 60_000,
        subscriptionType: 'max',
      },
    });
    expect(hasClaudeOAuthLogin()).toBe(true);
    expect(hasAnthropicLogin()).toBe(true);
    expect(hasLoginFor('anthropic')).toBe(true);
    expect(peekClaudeOAuthLogin()?.accessToken).toBe('sk-ant-oat-test');
    expect(peekClaudeOAuthLogin()?.subscriptionType).toBe('max');
    expect((await resolveClaudeOAuthLogin())?.accessToken).toBe('sk-ant-oat-test');
  });

  it('hides an expired token from peek but keeps it for refresh-before-use', () => {
    write(claudeCredentialsFile(), {
      claudeAiOauth: {
        accessToken: 'sk-ant-oat-expired',
        refreshToken: 'sk-ant-ort-test',
        expiresAt: Date.now() - 60_000,
      },
    });
    expect(hasClaudeOAuthLogin()).toBe(true);
    expect(peekClaudeOAuthLogin()).toBeUndefined();
    expect(storedClaudeOAuthToken()).toBe('sk-ant-oat-expired');
  });

  it('treats a token with no expiry as usable', async () => {
    write(claudeCredentialsFile(), { claudeAiOauth: { accessToken: 'sk-ant-oat-opaque' } });
    expect((await resolveClaudeOAuthLogin())?.accessToken).toBe('sk-ant-oat-opaque');
  });
});

describe('resolveCodexLogin', () => {
  it('uses a still-good access token as-is, without refreshing', async () => {
    write(codexAuthFile(), {
      auth_mode: 'chatgpt',
      tokens: { access_token: 'opaque-token', account_id: 'acct-1' },
    });
    const login = await resolveCodexLogin();
    expect(login).toEqual({
      accessToken: 'opaque-token',
      accountId: 'acct-1',
      baseUrl: CODEX_RESPONSES_BASE_URL,
    });
    // A refresh would have rewritten last_refresh; it must be untouched.
    expect(JSON.parse(fs.readFileSync(codexAuthFile(), 'utf8')).last_refresh).toBeUndefined();
  });

  it('treats a token with no readable expiry as usable', async () => {
    write(codexAuthFile(), { tokens: { access_token: 'opaque-no-exp' } });
    expect((await resolveCodexLogin())?.accessToken).toBe('opaque-no-exp');
  });

  it('returns nothing when no store exists', async () => {
    expect(await resolveCodexLogin()).toBeUndefined();
  });

  it('hands back the expired token rather than nothing when there is no refresh token', async () => {
    // With no way to recover, the request should fail on the provider's own
    // 401 — not be reported as "not logged in", which would hide the store.
    write(codexAuthFile(), { tokens: { access_token: jwtWithExp(1_000_000_000) } });
    const login = await resolveCodexLogin();
    expect(login?.accessToken).toBeTruthy();
    expect(login?.baseUrl).toBe(CODEX_RESPONSES_BASE_URL);
  });

  it('points at the Responses endpoint', async () => {
    expect(CODEX_RESPONSES_BASE_URL).toBe('https://chatgpt.com/backend-api/codex');
  });
});

describe('resolveNousLogin', () => {
  it('uses the newer of the two Hermes copies', async () => {
    write(nousSharedAuthFile(), {
      access_token: 'shared-token',
      expires_at: '2026-01-01T00:00:00',
      inference_base_url: 'https://inference-api.nousresearch.com/v1',
    });
    write(hermesAuthFile(), {
      providers: { nous: { access_token: 'store-token', expires_at: '2027-01-01T00:00:00' } },
    });
    const login = await resolveNousLogin();
    expect(login?.token).toBe('store-token');
    expect(login?.baseUrl).toBe('https://inference-api.nousresearch.com/v1');
  });

  it('falls back to the shared copy when there is no per-profile store', async () => {
    write(nousSharedAuthFile(), {
      access_token: 'shared-token',
      inference_base_url: 'https://inference-api.nousresearch.com/v1/',
    });
    const login = await resolveNousLogin();
    expect(login?.token).toBe('shared-token');
    expect(login?.baseUrl).toBe('https://inference-api.nousresearch.com/v1');
  });

  it('returns nothing when no store exists, without creating one', async () => {
    expect(await resolveNousLogin()).toBeUndefined();
    expect(fs.readdirSync(home)).toEqual([]);
  });
});

describe('Meta Muse subscription login', () => {
  it('reports no login on an empty home and creates no store', () => {
    expect(hasMetaLogin()).toBe(false);
    expect(hasLoginFor('meta')).toBe(false);
    expect(fs.readdirSync(home)).toEqual([]);
  });

  it('uses a fresh minted key as-is, without re-minting', async () => {
    write(metaAuthFile(), {
      refresh: 'identity-token',
      access: 'LLM|minted-key',
      expires: Date.now() + 12 * 60 * 60_000,
    });
    expect(hasMetaLogin()).toBe(true);
    expect(hasLoginFor('meta')).toBe(true);
    expect((await resolveMetaLogin())?.accessToken).toBe('LLM|minted-key');
    // A re-mint would have rewritten expires; it must be untouched.
    const stored = JSON.parse(fs.readFileSync(metaAuthFile(), 'utf8'));
    expect(stored.access).toBe('LLM|minted-key');
  });

  it('returns a key-only store even without an identity token', async () => {
    write(metaAuthFile(), { access: 'LLM|only-key' });
    expect((await resolveMetaLogin())?.accessToken).toBe('LLM|only-key');
  });
});

describe('Google Code Assist project resolution', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.GOOGLE_CLOUD_PROJECT;
    delete process.env.GOOGLE_CODE_ASSIST_PROJECT;
  });

  function writeCreds(): void {
    write(googleCredsFile(), {
      access_token: 'ya29.test',
      refresh_token: '1//refresh',
      expiry_date: Date.now() + 60 * 60_000,
    });
  }

  it('ignores a Gemini folder-name ("dusan") as a project id', async () => {
    writeCreds();
    write(googleProjectsFile(), { projects: { [process.cwd()]: 'dusan' } });
    // loadCodeAssist answers standard-tier (needs a user project); without one
    // Aura must resolve no project rather than sending the folder name.
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({
        allowedTiers: [{ id: 'standard-tier', isDefault: true, userDefinedCloudaicompanionProject: true }],
      }),
    })));
    const login = await resolveGoogleLogin();
    expect(login?.accessToken).toBe('ya29.test');
    expect(login?.projectId).toBeUndefined();
    expect(fs.existsSync(googleProjectFile())).toBe(false);
  });

  it('uses GOOGLE_CLOUD_PROJECT and caches it in Aura\u2019s own store', async () => {
    writeCreds();
    process.env.GOOGLE_CLOUD_PROJECT = 'my-gcp-project-123';
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({ cloudaicompanionProject: 'my-gcp-project-123' }),
    })));
    const login = await resolveGoogleLogin();
    expect(login?.projectId).toBe('my-gcp-project-123');
    expect(JSON.parse(fs.readFileSync(googleProjectFile(), 'utf8')).projectId).toBe('my-gcp-project-123');
  });
});
