/**
 * Login-based credentials — Aura rides the OAuth logins the user already has.
 *
 * Three vendors on this machine are reachable only through a browser login,
 * not an API key:
 *
 *   Codex (ChatGPT)  ~/.codex/auth.json              Responses API
 *   Anthropic        ~/.claude.json `primaryApiKey`  Messages API
 *   Nous Research    ~/.hermes/auth.json             OpenAI-compatible API
 *
 * Each store is owned by another CLI, so this module is deliberately a
 * *reader first*: it never creates a store, never writes unless a refresh
 * rotated the token, and always writes the rotated value back. That last rule
 * is not politeness — Codex and Nous both hand out rotating refresh tokens,
 * and redeeming one without persisting the replacement is treated as token
 * theft. Nous revokes the whole session chain on it (`refresh_token_reused`),
 * which would sign the user out of Hermes as well as Aura.
 *
 * Nothing here ever logs or returns a token anywhere except to the provider
 * that is about to send it.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn, type ChildProcess } from 'child_process';

// ─────────────────────────────────────────────────────────────────────────────
// Shared file helpers
// ─────────────────────────────────────────────────────────────────────────────

/** The user's home, read at call time so tests can point HOME at a fixture. */
function homeDir(): string {
  return process.env.HOME?.trim() || process.env.USERPROFILE?.trim() || os.homedir();
}

/** Parse a JSON file, or undefined for missing / unreadable / malformed. */
function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

/**
 * Replace a file atomically (temp file + rename) at 0600.
 *
 * These files hold live credentials and are rewritten while other processes
 * (Codex CLI, Hermes) may be reading them: a half-written JSON would make
 * them log the user out.
 */
function writeJsonAtomic(file: string, data: unknown): boolean {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, file);
    return true;
  } catch {
    try { fs.unlinkSync(`${file}.${process.pid}.tmp`); } catch { /* best effort */ }
    return false;
  }
}

/** `exp` of a JWT in epoch ms, or undefined when the token is not a JWT. */
function jwtExpMs(token: string | undefined): number | undefined {
  if (!token) return undefined;
  const parts = token.split('.');
  if (parts.length < 2) return undefined;
  try {
    const b64 = parts[1]!.replace(/-/g, '+').replace(/_/g, '/');
    const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
    const payload = JSON.parse(Buffer.from(padded, 'base64').toString('utf8')) as { exp?: number };
    return typeof payload.exp === 'number' ? payload.exp * 1000 : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether a token is still good for at least `skewMs` more.
 *
 * A token with no readable expiry is treated as usable: refusing to send it
 * would break a provider whose tokens are opaque strings, and the provider's
 * own 401 is the honest answer in that case.
 */
function tokenUsable(token: string | undefined, skewMs: number): boolean {
  if (!token) return false;
  const exp = jwtExpMs(token);
  if (exp === undefined) return true;
  return exp - Date.now() > skewMs;
}

/** A per-request abort signal with a deadline (fetch's own timeout only
 *  covers time-to-headers on a stream). */
function timeoutSignal(ms: number): AbortSignal {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  if (typeof t === 'object' && t !== null && 'unref' in t) (t as NodeJS.Timeout).unref();
  return ctrl.signal;
}

// ─────────────────────────────────────────────────────────────────────────────
// Codex — ChatGPT OAuth, consumed by the Responses API
// ─────────────────────────────────────────────────────────────────────────────

/** Where the Responses API lives. Codex has no chat/completions surface. */
export const CODEX_RESPONSES_BASE_URL = 'https://chatgpt.com/backend-api/codex';

const CODEX_TOKEN_URL = 'https://auth.openai.com/oauth/token';
/** Public client id of the Codex CLI; not a secret. */
const CODEX_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
/** Refresh this far ahead of expiry — Codex access tokens are short-lived. */
const CODEX_REFRESH_SKEW_MS = 5 * 60_000;

export interface CodexLogin {
  accessToken: string;
  /** `chatgpt-account-id`, which the Responses API requires alongside the bearer. */
  accountId?: string;
  baseUrl: string;
}

interface CodexTokenStore {
  tokens?: {
    access_token?: string;
    refresh_token?: string;
    account_id?: string;
  };
  last_refresh?: string;
}

export function codexAuthFile(): string {
  return path.join(homeDir(), '.codex', 'auth.json');
}

let codexCached: { token: string; accountId?: string; until: number } | undefined;

/** Drop the in-memory token caches (tests, and after a forced re-login). */
export function resetLoginCache(): void {
  codexCached = undefined;
  nousCached = undefined;
}

/**
 * A usable Codex access token, refreshing and persisting the rotation when
 * the stored one is expired or about to expire.
 */
export async function resolveCodexLogin(): Promise<CodexLogin | undefined> {
  if (codexCached && codexCached.until - Date.now() > CODEX_REFRESH_SKEW_MS) {
    return {
      accessToken: codexCached.token,
      accountId: codexCached.accountId,
      baseUrl: CODEX_RESPONSES_BASE_URL,
    };
  }

  const store = readJson<CodexTokenStore>(codexAuthFile())?.tokens;
  if (!store) return undefined;

  const fresh = (readJson<CodexTokenStore>(codexAuthFile())?.tokens) ?? store;
  const usable = tokenUsable(fresh.access_token, CODEX_REFRESH_SKEW_MS);
  const accessToken = usable ? fresh.access_token : undefined;

  if (!accessToken) {
    if (!fresh.refresh_token) {
      // No way to recover — hand back whatever is there so the request at
      // least fails with the provider's own 401 rather than "not logged in".
      return fresh.access_token
        ? { accessToken: fresh.access_token, accountId: fresh.account_id, baseUrl: CODEX_RESPONSES_BASE_URL }
        : undefined;
    }
    const rotated = await refreshCodexToken(fresh.refresh_token);
    if (!rotated) return undefined;
    persistCodexTokens(rotated);
    return {
      accessToken: rotated.accessToken,
      accountId: rotated.accountId ?? fresh.account_id,
      baseUrl: CODEX_RESPONSES_BASE_URL,
    };
  }

  return { accessToken, accountId: fresh.account_id, baseUrl: CODEX_RESPONSES_BASE_URL };
}

async function refreshCodexToken(
  refreshToken: string,
): Promise<{ accessToken: string; refreshToken?: string; accountId?: string } | undefined> {
  try {
    const res = await fetch(CODEX_TOKEN_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: CODEX_CLIENT_ID,
      }).toString(),
      signal: timeoutSignal(20_000),
    });
    if (!res.ok) return undefined;
    const payload = await res.json() as {
      access_token?: string;
      refresh_token?: string;
      id_token?: string;
    };
    if (!payload.access_token) return undefined;
    return {
      accessToken: payload.access_token,
      // OpenAI rotates; when it does not, the original stays valid.
      refreshToken: payload.refresh_token,
      accountId: readAccountId(payload.id_token),
    };
  } catch {
    return undefined;
  }
}

/** `chatgpt-account-id` lives in the id_token's `https://api.openai.com/auth` claim. */
function readAccountId(idToken: string | undefined): string | undefined {
  if (!idToken || idToken.split('.').length < 2) return undefined;
  try {
    const b64 = idToken.split('.')[1]!.replace(/-/g, '+').replace(/_/g, '/');
    const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
    const claims = JSON.parse(Buffer.from(padded, 'base64').toString('utf8')) as {
      'https://api.openai.com/auth'?: { chatgpt_account_id?: string };
      chatgpt_account_id?: string;
    };
    return claims['https://api.openai.com/auth']?.chatgpt_account_id ?? claims.chatgpt_account_id;
  } catch {
    return undefined;
  }
}

function persistCodexTokens(rotated: {
  accessToken: string;
  refreshToken?: string;
  accountId?: string;
}): void {
  const file = codexAuthFile();
  const data = readJson<CodexTokenStore>(file);
  if (!data?.tokens) return;
  data.tokens.access_token = rotated.accessToken;
  if (rotated.refreshToken) data.tokens.refresh_token = rotated.refreshToken;
  if (rotated.accountId) data.tokens.account_id = rotated.accountId;
  data.last_refresh = new Date().toISOString();
  writeJsonAtomic(file, data);
}

// ─────────────────────────────────────────────────────────────────────────────
// Anthropic — Claude Code's stored key
// ─────────────────────────────────────────────────────────────────────────────

export interface AnthropicLogin {
  apiKey: string;
}

export function claudeConfigFile(): string {
  return path.join(homeDir(), '.claude.json');
}

/**
 * Claude Code's credential. It is a long-lived `sk-ant-api03-…` key rather
 * than a short-lived OAuth token, so there is nothing to refresh here — a
 * missing `~/.claude.json` or absent `primaryApiKey` simply means no login.
 */
export function resolveAnthropicLogin(): AnthropicLogin | undefined {
  const cfg = readJson<{ primaryApiKey?: unknown }>(claudeConfigFile());
  const key = typeof cfg?.primaryApiKey === 'string' ? cfg.primaryApiKey.trim() : '';
  return key ? { apiKey: key } : undefined;
}

// ─────────────────────────────────────────────────────────────────────────────
// Nous Research — Portal OAuth, shared with Hermes
// ─────────────────────────────────────────────────────────────────────────────

const NOUS_CLIENT_ID = 'hermes-cli';
const NOUS_DEFAULT_PORTAL = 'https://portal.nousresearch.com';
const NOUS_DEFAULT_INFERENCE = 'https://inference-api.nousresearch.com/v1';
/** Invoke JWTs are minted with a 1h TTL; refresh a minute early. */
const NOUS_JWT_SKEW_MS = 60_000;
/** How long to wait for Hermes to let go of the shared-store lock. */
const NOUS_LOCK_WAIT_MS = 8_000;

export interface NousLogin {
  /** Bearer token for the inference API. */
  token: string;
  baseUrl: string;
}

interface NousState {
  access_token?: string;
  refresh_token?: string;
  client_id?: string;
  portal_base_url?: string;
  inference_base_url?: string;
  scope?: string;
  token_type?: string;
  obtained_at?: string;
  expires_at?: string;
  expires_in?: number;
  agent_key?: string;
  agent_key_expires_at?: string;
  agent_key_obtained_at?: string;
  agent_key_id?: string | null;
}

/** Body of a successful `POST {portal}/api/oauth/token`. */
interface NousRefreshPayload {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  token_type?: string;
  scope?: string;
  inference_base_url?: string;
}

export function hermesHome(): string {
  return path.join(homeDir(), '.hermes');
}

/** Hermes's cross-profile copy of the Nous tokens — written on every renewal. */
export function nousSharedAuthFile(): string {
  return path.join(hermesHome(), 'shared', 'nous_auth.json');
}

/** The advisory lock guarding that shared store (flock, same file Hermes uses). */
export function nousSharedLockFile(): string {
  return path.join(hermesHome(), 'shared', 'nous_auth.lock');
}

/** Hermes's per-profile store — `providers.nous` is its source of truth. */
export function hermesAuthFile(): string {
  return path.join(hermesHome(), 'auth.json');
}

function readNousShared(): NousState | undefined {
  return readJson<NousState>(nousSharedAuthFile());
}

function readNousStore(): NousState | undefined {
  return readJson<{ providers?: { nous?: NousState } }>(hermesAuthFile())?.providers?.nous;
}

/**
 * The newer of the two copies Hermes keeps.
 *
 * `expires_at` orders them: a renewal moves it forward, so the copy with the
 * later expiry is the one whose refresh token has not been redeemed yet.
 * Ties and unreadable dates fall back to the shared store, which Hermes
 * writes on every refresh specifically so siblings pick up the fresh token.
 */
function freshestNous(shared: NousState | undefined, store: NousState | undefined): NousState | undefined {
  if (!shared) return store;
  if (!store) return shared;
  const s = Date.parse(shared.expires_at ?? '') || 0;
  const t = Date.parse(store.expires_at ?? '') || 0;
  return t > s ? store : shared;
}

function inferenceBase(state: NousState): string {
  return (state.inference_base_url || NOUS_DEFAULT_INFERENCE).replace(/\/+$/, '');
}

let nousCached: { token: string; baseUrl: string; until: number } | undefined;

/** True when a Nous Portal login exists on this machine (no network). */
export function hasNousLogin(): boolean {
  const state = freshestNous(readNousShared(), readNousStore());
  return !!(state && (state.access_token || state.refresh_token));
}

/**
 * A usable Nous invoke JWT, refreshing through the Portal when the stored one
 * has expired.
 */
export async function resolveNousLogin(): Promise<NousLogin | undefined> {
  if (nousCached && nousCached.until - Date.now() > NOUS_JWT_SKEW_MS) {
    return { token: nousCached.token, baseUrl: nousCached.baseUrl };
  }

  const state = freshestNous(readNousShared(), readNousStore());
  if (!state) return undefined;
  if (tokenUsable(state.access_token, NOUS_JWT_SKEW_MS) && state.access_token) {
    return cacheNous(state.access_token, inferenceBase(state));
  }
  if (!state.refresh_token) return undefined;
  return refreshNousLogin();
}

function cacheNous(token: string, baseUrl: string): NousLogin | undefined {
  const exp = jwtExpMs(token);
  nousCached = { token, baseUrl, until: exp ?? Date.now() + 60_000 };
  return { token, baseUrl };
}

/**
 * Redeem the single-use refresh token and write the rotation back to every
 * store Hermes reads, while holding the same flock Hermes takes.
 *
 * The lock matters: if Hermes redeems the same token a millisecond later it
 * gets `refresh_token_reused` and Nous revokes the session — for both of us.
 * When flock is unavailable the transaction still runs; the race it closes
 * is rare, and failing to produce a token at all would be worse.
 */
async function refreshNousLogin(): Promise<NousLogin | undefined> {
  return withNousLock(async () => {
    // Re-read under the lock: Hermes may have rotated the token while we
    // waited, and redeeming the copy we saw first is exactly the reuse bug.
    const shared = readNousShared();
    const store = readNousStore();
    const state = freshestNous(shared, store);
    if (!state) return undefined;
    if (state.access_token && tokenUsable(state.access_token, NOUS_JWT_SKEW_MS)) {
      return cacheNous(state.access_token, inferenceBase(state));
    }
    if (!state.refresh_token) return undefined;

    const portal = (state.portal_base_url || NOUS_DEFAULT_PORTAL).replace(/\/+$/, '');
    const payload = await postNousRefresh(
      portal,
      state.client_id || NOUS_CLIENT_ID,
      state.refresh_token,
    );
    if (!payload) return undefined;

    const now = Date.now();
    const ttl = typeof payload.expires_in === 'number' && payload.expires_in > 0
      ? payload.expires_in
      : 3600;
    const expiresAt = new Date(now + ttl * 1000).toISOString();
    const rotated: NousState = {
      ...state,
      access_token: payload.access_token,
      // Single-use: the rotated value is the only one that still works.
      refresh_token: payload.refresh_token || state.refresh_token,
      token_type: payload.token_type || state.token_type || 'Bearer',
      scope: payload.scope || state.scope,
      obtained_at: new Date(now).toISOString(),
      expires_in: ttl,
      expires_at: expiresAt,
      // The invoke JWT and the access token are the same string on this
      // endpoint; Hermes keeps both fields in step and so do we.
      agent_key: payload.access_token,
      agent_key_expires_at: expiresAt,
      agent_key_obtained_at: new Date(now).toISOString(),
    };
    if (payload.inference_base_url) rotated.inference_base_url = payload.inference_base_url;

    persistNousState(rotated, state.refresh_token);
    return cacheNous(rotated.access_token!, inferenceBase(rotated));
  });
}

async function postNousRefresh(
  portal: string,
  clientId: string,
  refreshToken: string,
): Promise<NousRefreshPayload | undefined> {
  try {
    const res = await fetch(`${portal}/api/oauth/token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        // The refresh token rides in a header on this endpoint, not the body.
        'x-nous-refresh-token': refreshToken,
        Accept: 'application/json',
      },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: clientId,
      }).toString(),
      signal: timeoutSignal(20_000),
    });
    if (!res.ok) return undefined;
    const payload = await res.json() as NousRefreshPayload;
    if (typeof payload.access_token !== 'string' || !payload.access_token) return undefined;
    return payload;
  } catch {
    return undefined;
  }
}

/**
 * Write the rotated tokens to both places Hermes reads them: the shared
 * store (what sibling profiles renew from) and the profile store — plus any
 * credential-pool entry still holding the token we just redeemed, so Hermes's
 * own refresh path never redeems a token that is already gone.
 */
function persistNousState(rotated: NousState, redeemed: string): void {
  const sharedFile = nousSharedAuthFile();
  const shared = readJson<Record<string, unknown>>(sharedFile);
  if (shared) {
    Object.assign(shared, {
      access_token: rotated.access_token,
      refresh_token: rotated.refresh_token,
      client_id: rotated.client_id || NOUS_CLIENT_ID,
      portal_base_url: rotated.portal_base_url || NOUS_DEFAULT_PORTAL,
      inference_base_url: inferenceBase(rotated),
      scope: rotated.scope,
      token_type: rotated.token_type || 'Bearer',
      obtained_at: rotated.obtained_at,
      expires_at: rotated.expires_at,
      updated_at: new Date().toISOString(),
    });
    writeJsonAtomic(sharedFile, shared);
  }

  const authFile = hermesAuthFile();
  const auth = readJson<Record<string, any>>(authFile);
  if (!auth) return;

  const providers = (auth.providers ??= {});
  providers.nous = { ...(providers.nous ?? {}), ...tokenFields(rotated) };

  const pool = auth.credential_pool?.nous;
  if (Array.isArray(pool)) {
    for (const entry of pool) {
      if (entry && typeof entry === 'object' && entry.refresh_token === redeemed) {
        Object.assign(entry, tokenFields(rotated));
      }
    }
  }

  writeJsonAtomic(authFile, auth);
}

/** Only the fields a refresh actually changes — everything else is preserved. */
function tokenFields(state: NousState): Partial<NousState> {
  return {
    access_token: state.access_token,
    refresh_token: state.refresh_token,
    token_type: state.token_type,
    scope: state.scope,
    obtained_at: state.obtained_at,
    expires_at: state.expires_at,
    expires_in: state.expires_in,
    agent_key: state.agent_key,
    agent_key_expires_at: state.agent_key_expires_at,
    agent_key_obtained_at: state.agent_key_obtained_at,
    ...(state.inference_base_url ? { inference_base_url: state.inference_base_url } : {}),
  };
}

// ── The shared-store lock ────────────────────────────────────────────────────

/**
 * Run `fn` while holding an exclusive flock on Hermes's shared-store lock.
 *
 * Node has no flock binding, so the lock is held by a `flock` child process
 * that blocks on a line from us: `echo LOCKED; cat` prints the handshake and
 * then waits on stdin, and closing stdin ends `cat`, which ends `flock`,
 * which drops the lock. If `flock` is missing or the holder never lets go,
 * `fn` still runs — an unlocked transaction beats no token at all.
 */
async function withNousLock<T>(fn: () => Promise<T>): Promise<T> {
  const release = await acquireFlock(nousSharedLockFile(), NOUS_LOCK_WAIT_MS);
  try {
    return await fn();
  } finally {
    release?.();
  }
}

function acquireFlock(lockFile: string, waitMs: number): Promise<(() => void) | undefined> {
  return new Promise((resolve) => {
    try {
      fs.mkdirSync(path.dirname(lockFile), { recursive: true, mode: 0o700 });
    } catch { /* the caller still gets its transaction */ }

    let child: ChildProcess;
    try {
      child = spawn('flock', ['-x', lockFile, '-c', 'echo LOCKED; cat'], {
        stdio: ['pipe', 'pipe', 'ignore'],
      });
    } catch {
      resolve(undefined);
      return;
    }

    let settled = false;
    const finish = (release?: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(release);
    };
    const kill = () => { try { child.kill(); } catch { /* already gone */ } };
    const timer = setTimeout(() => {
      // Never got the lock in time — run unlocked rather than fail the call.
      finish(kill);
    }, waitMs);
    if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
      (timer as NodeJS.Timeout).unref();
    }

    child.on('error', () => finish(undefined));
    child.on('exit', () => finish(undefined));

    let seen = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      seen += chunk.toString('utf8');
      if (!seen.includes('LOCKED')) return;
      finish(() => {
        try { child.stdin?.end(); } catch { /* already closed */ }
        // Belt and braces: if stdin somehow does not end `cat`, the lock is
        // still dropped when the process dies.
        const t = setTimeout(kill, 3_000);
        if (typeof t === 'object' && t !== null && 'unref' in t) (t as NodeJS.Timeout).unref();
      });
    });
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Presence checks — synchronous, used to decide whether a model is callable
// ─────────────────────────────────────────────────────────────────────────────

export function hasCodexLogin(): boolean {
  const tokens = readJson<CodexTokenStore>(codexAuthFile())?.tokens;
  return !!(tokens && (tokens.access_token || tokens.refresh_token));
}

export function hasAnthropicLogin(): boolean {
  return resolveAnthropicLogin() !== undefined;
}

/** Whether any of Aura's login-backed families is signed in on this machine. */
export function hasLoginFor(family: string): boolean {
  switch (family) {
    case 'codex': return hasCodexLogin();
    case 'anthropic': return hasAnthropicLogin();
    case 'nous': return hasNousLogin();
    default: return false;
  }
}
