/**
 * Login-based credentials — Aura rides the OAuth logins the user already has.
 *
 * Three vendors on this machine are reachable only through a browser login,
 * not an API key:
 *
 *   Codex (ChatGPT)  ~/.codex/auth.json              Responses API
 *   Anthropic        ~/.claude/.credentials.json     Messages API (subscription OAuth)
 *                    ~/.claude.json `primaryApiKey`  Messages API (stored API key)
 *   Google           ~/.gemini/oauth_creds.json      Code Assist API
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
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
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
let googleCached: { token: string; projectId?: string; until: number } | undefined;

/** Drop the in-memory token caches (tests, and after a forced re-login). */
export function resetLoginCache(): void {
  codexCached = undefined;
  nousCached = undefined;
  googleCached = undefined;
  claudeCached = undefined;
  metaCached = undefined;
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
// Anthropic — Claude subscription OAuth (Claude Code credential store)
// ─────────────────────────────────────────────────────────────────────────────

const CLAUDE_OAUTH_TOKEN_URL = 'https://console.anthropic.com/v1/oauth/token';
const CLAUDE_OAUTH_AUTHORIZE_URL = 'https://claude.ai/oauth/authorize';
/** Public client id of Claude Code; not a secret. */
const CLAUDE_OAUTH_CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';
const CLAUDE_OAUTH_SCOPES = 'user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload';
/** Refresh this far ahead of expiry. */
const CLAUDE_REFRESH_SKEW_MS = 5 * 60_000;
/** Beta header the Messages API requires for subscription OAuth tokens. */
export const CLAUDE_OAUTH_BETA = 'oauth-2025-04-20';

export interface ClaudeOAuthLogin {
  accessToken: string;
  subscriptionType?: string;
  expiresAt?: number;
}

interface ClaudeCredentialsStore {
  claudeAiOauth?: {
    accessToken?: string;
    refreshToken?: string;
    expiresAt?: number;
    scopes?: string[];
    subscriptionType?: string;
  };
}

/** Claude Code's OAuth credential store (`~/.claude/.credentials.json`). */
export function claudeCredentialsFile(): string {
  return path.join(homeDir(), '.claude', '.credentials.json');
}

function readClaudeOAuthStore(): ClaudeCredentialsStore['claudeAiOauth'] | undefined {
  return readJson<ClaudeCredentialsStore>(claudeCredentialsFile())?.claudeAiOauth;
}

/** Whether a Claude subscription OAuth login exists (token may need refresh). */
export function hasClaudeOAuthLogin(): boolean {
  const oauth = readClaudeOAuthStore();
  return !!(oauth && (oauth.accessToken || oauth.refreshToken));
}

/**
 * A usable Claude OAuth access token without network I/O, or undefined when
 * the stored token is expired (call `resolveClaudeOAuthLogin` to refresh).
 */
export function peekClaudeOAuthLogin(): ClaudeOAuthLogin | undefined {
  const oauth = readClaudeOAuthStore();
  const token = typeof oauth?.accessToken === 'string' ? oauth.accessToken.trim() : '';
  if (!token) return undefined;
  const expiresAt = typeof oauth?.expiresAt === 'number' ? oauth.expiresAt : undefined;
  if (expiresAt !== undefined && expiresAt - Date.now() <= CLAUDE_REFRESH_SKEW_MS) return undefined;
  return {
    accessToken: token,
    ...(oauth?.subscriptionType ? { subscriptionType: oauth.subscriptionType } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  };
}

/** Raw stored access token even when expired (provider refreshes before use). */
export function storedClaudeOAuthToken(): string | undefined {
  const token = readClaudeOAuthStore()?.accessToken;
  return typeof token === 'string' && token.trim() ? token.trim() : undefined;
}

let claudeCached: { token: string; subscriptionType?: string; until: number } | undefined;

async function refreshClaudeOAuthToken(refreshToken: string): Promise<ClaudeOAuthLogin | undefined> {
  try {
    const res = await fetch(CLAUDE_OAUTH_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: CLAUDE_OAUTH_CLIENT_ID,
      }),
      signal: timeoutSignal(20_000),
    });
    if (!res.ok) return undefined;
    const tokens = await res.json() as { access_token?: string; refresh_token?: string; expires_in?: number };
    if (!tokens.access_token) return undefined;
    const expiresAt = typeof tokens.expires_in === 'number'
      ? Date.now() + tokens.expires_in * 1000
      : Date.now() + 55 * 60_000;
    const existing = readJson<ClaudeCredentialsStore>(claudeCredentialsFile()) ?? {};
    writeJsonAtomic(claudeCredentialsFile(), {
      ...existing,
      claudeAiOauth: {
        ...(existing.claudeAiOauth ?? {}),
        accessToken: tokens.access_token,
        ...(tokens.refresh_token ? { refreshToken: tokens.refresh_token } : {}),
        expiresAt,
      },
    });
    const login: ClaudeOAuthLogin = {
      accessToken: tokens.access_token,
      ...(existing.claudeAiOauth?.subscriptionType ? { subscriptionType: existing.claudeAiOauth.subscriptionType } : {}),
      expiresAt,
    };
    claudeCached = { token: login.accessToken, subscriptionType: login.subscriptionType, until: expiresAt };
    return login;
  } catch {
    return undefined;
  }
}

/**
 * A usable Claude subscription OAuth token, refreshing and persisting the
 * rotation when the stored one is expired or about to expire.
 */
export async function resolveClaudeOAuthLogin(): Promise<ClaudeOAuthLogin | undefined> {
  if (claudeCached && claudeCached.until - Date.now() > CLAUDE_REFRESH_SKEW_MS) {
    return { accessToken: claudeCached.token, subscriptionType: claudeCached.subscriptionType, expiresAt: claudeCached.until };
  }
  const fresh = peekClaudeOAuthLogin();
  if (fresh) {
    claudeCached = {
      token: fresh.accessToken,
      subscriptionType: fresh.subscriptionType,
      until: fresh.expiresAt ?? Date.now() + 55 * 60_000,
    };
    return fresh;
  }
  const refreshToken = readClaudeOAuthStore()?.refreshToken;
  return refreshToken ? refreshClaudeOAuthToken(refreshToken) : undefined;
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
  return resolveAnthropicLogin() !== undefined || hasClaudeOAuthLogin();
}

// ─────────────────────────────────────────────────────────────────────────────
// Google — Standard Google account OAuth (Gemini CLI / Code Assist store)
// ─────────────────────────────────────────────────────────────────────────────

export const CODE_ASSIST_ENDPOINT = 'https://cloudcode-pa.googleapis.com';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
/** Public installed-app OAuth client used by Gemini CLI; not a secret. */
const GOOGLE_OAUTH_CLIENT_ID = process.env.GOOGLE_OAUTH_CLIENT_ID ?? '';
const GOOGLE_OAUTH_CLIENT_SECRET = process.env.GOOGLE_OAUTH_CLIENT_SECRET ?? '';
const GOOGLE_OAUTH_SCOPES = [
  'https://www.googleapis.com/auth/cloud-platform',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
].join(' ');
const GOOGLE_REFRESH_SKEW_MS = 5 * 60_000;

export interface GoogleLogin {
  accessToken: string;
  projectId?: string;
}

interface GoogleCredsStore {
  access_token?: string;
  refresh_token?: string;
  scope?: string;
  token_type?: string;
  id_token?: string;
  expiry_date?: number;
}

interface GoogleProjectsStore {
  projects?: Record<string, string>;
}

export function googleCredsFile(): string {
  return path.join(homeDir(), '.gemini', 'oauth_creds.json');
}

export function googleProjectsFile(): string {
  return path.join(homeDir(), '.gemini', 'projects.json');
}

/** GCP project ids: 6–30 chars, lowercase, start with a letter, no trailing hyphen. */
function isValidGcpProjectId(v: string | undefined): v is string {
  return !!v && /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(v);
}

/** Aura's own Code Assist project cache (the Gemini CLI store holds folder names, not ids). */
export function googleProjectFile(): string {
  return path.join(homeDir(), '.aura', 'google-project.json');
}

function configuredGoogleProject(): string | undefined {
  const envProj = process.env.GOOGLE_CLOUD_PROJECT?.trim()
    || process.env.GOOGLE_CLOUD_PROJECT_ID?.trim()
    || process.env.GOOGLE_CODE_ASSIST_PROJECT?.trim();
  if (isValidGcpProjectId(envProj)) return envProj;
  const own = readJson<{ projectId?: string }>(googleProjectFile())?.projectId;
  return isValidGcpProjectId(own) ? own : undefined;
}

function readCachedGoogleProject(): string | undefined {
  const configured = configuredGoogleProject();
  if (configured) return configured;
  // Legacy fallback: Gemini CLI's projects.json maps folders to display names
  // (e.g. "dusan"), which are NOT project ids — only accept plausible ids.
  const projects = readJson<GoogleProjectsStore>(googleProjectsFile())?.projects;
  if (!projects) return undefined;
  const cwd = process.cwd();
  if (isValidGcpProjectId(projects[cwd])) return projects[cwd];
  const first = Object.values(projects).find((v) => isValidGcpProjectId(v));
  return first;
}

function cacheGoogleProject(projectId: string): void {
  if (!isValidGcpProjectId(projectId)) return;
  writeJsonAtomic(googleProjectFile(), { projectId });
}

export function hasGoogleLogin(): boolean {
  const creds = readJson<GoogleCredsStore>(googleCredsFile());
  return !!(creds && (creds.access_token || creds.refresh_token));
}

async function refreshGoogleToken(
  refreshToken: string,
): Promise<{ accessToken: string; refreshToken?: string; expiryDate?: number; idToken?: string } | undefined> {
  try {
    const res = await fetch(GOOGLE_TOKEN_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: GOOGLE_OAUTH_CLIENT_ID,
        client_secret: GOOGLE_OAUTH_CLIENT_SECRET,
      }).toString(),
      signal: timeoutSignal(20_000),
    });
    if (!res.ok) return undefined;
    const payload = await res.json() as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      id_token?: string;
    };
    if (!payload.access_token) return undefined;
    return {
      accessToken: payload.access_token,
      refreshToken: payload.refresh_token,
      expiryDate: typeof payload.expires_in === 'number' ? Date.now() + payload.expires_in * 1000 : undefined,
      idToken: payload.id_token,
    };
  } catch {
    return undefined;
  }
}

async function fetchCodeAssistProject(accessToken: string): Promise<string | undefined> {
  const metadata = {
    ideType: 'IDE_UNSPECIFIED',
    platform: 'PLATFORM_UNSPECIFIED',
    pluginType: 'GEMINI',
  };
  // Since Google ended the free individual tier, the default tier
  // (standard-tier) requires the user's own GCP project. When one is
  // configured we present it up front; onboardUser then activates it.
  const configured = configuredGoogleProject();
  try {
    const res = await fetch(`${CODE_ASSIST_ENDPOINT}/v1internal:loadCodeAssist`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ metadata, ...(configured ? { cloudaicompanionProject: configured } : {}) }),
      signal: timeoutSignal(15_000),
    });
    if (!res.ok) return configured;
    const data = await res.json() as {
      cloudaicompanionProject?: string | { id?: string };
      allowedTiers?: Array<{ id?: string; isDefault?: boolean; userDefinedCloudaicompanionProject?: boolean }>;
    };
    const loaded = typeof data.cloudaicompanionProject === 'string'
      ? data.cloudaicompanionProject
      : data.cloudaicompanionProject?.id;
    if (isValidGcpProjectId(loaded)) return loaded;

    const tier = data.allowedTiers?.find((t) => t.isDefault) ?? data.allowedTiers?.[0];
    const tierId = tier?.id ?? 'free-tier';
    if (tier?.userDefinedCloudaicompanionProject && !configured) {
      // No project to onboard with — the provider will surface the license
      // error with setup instructions rather than sending a bogus project.
      return undefined;
    }
    const onboard = await fetch(`${CODE_ASSIST_ENDPOINT}/v1internal:onboardUser`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ tierId, metadata, ...(configured ? { cloudaicompanionProject: configured } : {}) }),
      signal: timeoutSignal(15_000),
    });
    if (!onboard.ok) return configured;
    const op = await onboard.json() as {
      done?: boolean;
      response?: { cloudaicompanionProject?: { id?: string } | string };
    };
    const proj = op.response?.cloudaicompanionProject;
    if (typeof proj === 'string' && isValidGcpProjectId(proj)) return proj;
    if (proj && typeof proj === 'object' && isValidGcpProjectId(proj.id)) return proj.id;
    return configured;
  } catch {
    return configured;
  }
}

/**
 * Resolve a usable Google OAuth access token (and Code Assist project ID),
 * refreshing `~/.gemini/oauth_creds.json` automatically when expired.
 */
export async function resolveGoogleLogin(): Promise<GoogleLogin | undefined> {
  if (googleCached && googleCached.until - Date.now() > GOOGLE_REFRESH_SKEW_MS) {
    return { accessToken: googleCached.token, projectId: googleCached.projectId };
  }

  const creds = readJson<GoogleCredsStore>(googleCredsFile());
  if (!creds) return undefined;

  const usable = Boolean(
    creds.access_token
    && (typeof creds.expiry_date !== 'number' || creds.expiry_date - Date.now() > GOOGLE_REFRESH_SKEW_MS),
  );

  let accessToken = usable ? creds.access_token : undefined;
  let until = typeof creds.expiry_date === 'number' ? creds.expiry_date : Date.now() + 30 * 60_000;

  if (!accessToken) {
    if (!creds.refresh_token) {
      return creds.access_token
        ? { accessToken: creds.access_token, projectId: readCachedGoogleProject() }
        : undefined;
    }
    const rotated = await refreshGoogleToken(creds.refresh_token);
    if (!rotated) return undefined;
    accessToken = rotated.accessToken;
    until = rotated.expiryDate ?? Date.now() + 55 * 60_000;
    writeJsonAtomic(googleCredsFile(), {
      ...creds,
      access_token: rotated.accessToken,
      ...(rotated.refreshToken ? { refresh_token: rotated.refreshToken } : {}),
      ...(rotated.expiryDate ? { expiry_date: rotated.expiryDate } : {}),
      ...(rotated.idToken ? { id_token: rotated.idToken } : {}),
    });
  }

  let projectId = readCachedGoogleProject();
  if (!projectId) projectId = await fetchCodeAssistProject(accessToken);
  if (projectId) cacheGoogleProject(projectId);

  googleCached = { token: accessToken, projectId, until };
  return { accessToken, projectId };
}

// ─────────────────────────────────────────────────────────────────────────────
// Interactive browser OAuth flows (`aura login` / `/login`)
// ─────────────────────────────────────────────────────────────────────────────

function openBrowserUrl(url: string): void {
  const cmd = process.platform === 'darwin'
    ? 'open'
    : process.platform === 'win32'
      ? 'cmd'
      : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  try {
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
    child.unref();
  } catch {
    // Headless or restricted environment — caller already prints the URL.
  }
}

function pkcePair(): { verifier: string; challenge: string; state: string } {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const state = crypto.randomBytes(16).toString('hex');
  return { verifier, challenge, state };
}

async function waitForOAuthCallback(opts: {
  callbackPath: string;
  expectedState: string;
  preferredPort?: number;
  buildAuthUrl: (redirectUri: string) => string;
  log?: (msg: string) => void;
  timeoutMs?: number;
}): Promise<{ code: string; redirectUri: string }> {
  const server = http.createServer();
  const listenPort = async (port: number) =>
    new Promise<number>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => {
        server.off('error', reject);
        const addr = server.address();
        resolve(typeof addr === 'object' && addr ? addr.port : port);
      });
    });

  let port: number;
  try {
    port = await listenPort(opts.preferredPort ?? 0);
  } catch {
    port = await listenPort(0);
  }

  const host = opts.preferredPort === 1455 && port === 1455 ? 'localhost' : '127.0.0.1';
  const redirectUri = `http://${host}:${port}${opts.callbackPath}`;
  const authUrl = opts.buildAuthUrl(redirectUri);

  opts.log?.(`Open this URL to sign in:\n  ${authUrl}`);
  openBrowserUrl(authUrl);

  return new Promise<{ code: string; redirectUri: string }>((resolve, reject) => {
    const timer = setTimeout(() => {
      server.close();
      reject(new Error('Login timed out waiting for browser callback.'));
    }, opts.timeoutMs ?? 180_000);

    server.on('request', (req, res) => {
      try {
        const reqUrl = new URL(req.url ?? '/', `http://${host}:${port}`);
        if (reqUrl.pathname !== opts.callbackPath) {
          res.writeHead(404);
          res.end('Not found');
          return;
        }
        const err = reqUrl.searchParams.get('error');
        const state = reqUrl.searchParams.get('state');
        const code = reqUrl.searchParams.get('code');
        if (err) {
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(`<html><body><h2>Aura sign-in failed</h2><p>${err}</p></body></html>`);
          clearTimeout(timer);
          server.close();
          reject(new Error(`OAuth error: ${err}`));
          return;
        }
        if (!code || state !== opts.expectedState) {
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end('<html><body><h2>Invalid OAuth state or missing code</h2></body></html>');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<html><body style="font-family:sans-serif;padding:24px"><h2>Signed in to Aura</h2><p>You can close this tab and return to your terminal.</p></body></html>');
        clearTimeout(timer);
        server.close();
        resolve({ code, redirectUri });
      } catch (e) {
        clearTimeout(timer);
        server.close();
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
  });
}

/** Interactive browser OAuth login for standard Google accounts (Code Assist). */
export async function loginWithGoogle(log?: (msg: string) => void): Promise<GoogleLogin> {
  const { verifier, challenge, state } = pkcePair();
  const { code, redirectUri } = await waitForOAuthCallback({
    callbackPath: '/oauth2callback',
    expectedState: state,
    log,
    buildAuthUrl: (redir) => {
      const params = new URLSearchParams({
        client_id: GOOGLE_OAUTH_CLIENT_ID,
        redirect_uri: redir,
        response_type: 'code',
        scope: GOOGLE_OAUTH_SCOPES,
        access_type: 'offline',
        prompt: 'consent',
        state,
        code_challenge: challenge,
        code_challenge_method: 'S256',
      });
      return `${GOOGLE_AUTH_URL}?${params.toString()}`;
    },
  });

  const res = await fetch(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      client_id: GOOGLE_OAUTH_CLIENT_ID,
      client_secret: GOOGLE_OAUTH_CLIENT_SECRET,
      code_verifier: verifier,
    }).toString(),
    signal: timeoutSignal(20_000),
  });
  if (!res.ok) {
    throw new Error(`Google token exchange failed (HTTP ${res.status}): ${await res.text()}`);
  }
  const tokens = await res.json() as {
    access_token?: string;
    refresh_token?: string;
    scope?: string;
    token_type?: string;
    id_token?: string;
    expires_in?: number;
  };
  if (!tokens.access_token) throw new Error('Google token exchange returned no access_token.');

  const expiryDate = typeof tokens.expires_in === 'number'
    ? Date.now() + tokens.expires_in * 1000
    : Date.now() + 55 * 60_000;

  writeJsonAtomic(googleCredsFile(), {
    access_token: tokens.access_token,
    ...(tokens.refresh_token ? { refresh_token: tokens.refresh_token } : {}),
    ...(tokens.scope ? { scope: tokens.scope } : {}),
    token_type: tokens.token_type ?? 'Bearer',
    ...(tokens.id_token ? { id_token: tokens.id_token } : {}),
    expiry_date: expiryDate,
  });

  const projectId = await fetchCodeAssistProject(tokens.access_token) ?? readCachedGoogleProject();
  if (projectId) cacheGoogleProject(projectId);

  googleCached = { token: tokens.access_token, projectId, until: expiryDate };
  return { accessToken: tokens.access_token, projectId };
}

/** Interactive browser OAuth PKCE login for ChatGPT (Codex store). */
export async function loginWithCodex(log?: (msg: string) => void): Promise<CodexLogin> {
  const { verifier, challenge, state } = pkcePair();
  const { code, redirectUri } = await waitForOAuthCallback({
    callbackPath: '/auth/callback',
    preferredPort: 1455,
    expectedState: state,
    log,
    buildAuthUrl: (redir) => {
      const params = new URLSearchParams({
        response_type: 'code',
        client_id: CODEX_CLIENT_ID,
        redirect_uri: redir,
        scope: 'openid profile email offline_access',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        id_token_add_organizations: 'true',
        codex_cli_simplified_flow: 'true',
        originator: 'codex_cli_rs',
        state,
      });
      return `https://auth.openai.com/oauth/authorize?${params.toString()}`;
    },
  });

  const res = await fetch(CODEX_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      client_id: CODEX_CLIENT_ID,
      code_verifier: verifier,
    }).toString(),
    signal: timeoutSignal(20_000),
  });
  if (!res.ok) {
    throw new Error(`ChatGPT token exchange failed (HTTP ${res.status}): ${await res.text()}`);
  }
  const tokens = await res.json() as {
    access_token?: string;
    refresh_token?: string;
    id_token?: string;
  };
  if (!tokens.access_token) throw new Error('ChatGPT token exchange returned no access_token.');

  const accountId = readAccountId(tokens.id_token);
  const existing = readJson<CodexTokenStore>(codexAuthFile()) ?? {};
  writeJsonAtomic(codexAuthFile(), {
    ...existing,
    tokens: {
      ...(existing.tokens ?? {}),
      access_token: tokens.access_token,
      ...(tokens.refresh_token ? { refresh_token: tokens.refresh_token } : {}),
      ...(accountId ? { account_id: accountId } : {}),
    },
    last_refresh: new Date().toISOString(),
  });

  codexCached = undefined;
  return { accessToken: tokens.access_token, accountId, baseUrl: CODEX_RESPONSES_BASE_URL };
}

/** Interactive browser OAuth PKCE login for Claude (Claude Code credential store). */
export async function loginWithClaude(log?: (msg: string) => void): Promise<ClaudeOAuthLogin> {
  const { verifier, challenge, state } = pkcePair();
  const { code, redirectUri } = await waitForOAuthCallback({
    callbackPath: '/callback',
    expectedState: state,
    log,
    buildAuthUrl: (redir) => {
      const params = new URLSearchParams({
        code: 'true',
        client_id: CLAUDE_OAUTH_CLIENT_ID,
        response_type: 'code',
        redirect_uri: redir,
        scope: CLAUDE_OAUTH_SCOPES,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state,
      });
      return `${CLAUDE_OAUTH_AUTHORIZE_URL}?${params.toString()}`;
    },
  });

  const res = await fetch(CLAUDE_OAUTH_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      client_id: CLAUDE_OAUTH_CLIENT_ID,
      code_verifier: verifier,
      state,
    }),
    signal: timeoutSignal(20_000),
  });
  if (!res.ok) {
    throw new Error(`Claude token exchange failed (HTTP ${res.status}): ${await res.text()}`);
  }
  const tokens = await res.json() as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    account?: { email_address?: string };
  };
  if (!tokens.access_token) throw new Error('Claude token exchange returned no access_token.');

  const expiresAt = typeof tokens.expires_in === 'number'
    ? Date.now() + tokens.expires_in * 1000
    : Date.now() + 55 * 60_000;
  const existing = readJson<ClaudeCredentialsStore>(claudeCredentialsFile()) ?? {};
  writeJsonAtomic(claudeCredentialsFile(), {
    ...existing,
    claudeAiOauth: {
      ...(existing.claudeAiOauth ?? {}),
      accessToken: tokens.access_token,
      ...(tokens.refresh_token ? { refreshToken: tokens.refresh_token } : {}),
      expiresAt,
      scopes: CLAUDE_OAUTH_SCOPES.split(' '),
    },
  });

  claudeCached = { token: tokens.access_token, until: expiresAt };
  return { accessToken: tokens.access_token, expiresAt };
}

// ─────────────────────────────────────────────────────────────────────────────
// Meta — Muse Code subscription (device flow → minted Model API key)
// ─────────────────────────────────────────────────────────────────────────────

const META_DEVICE_AUTHORIZATION_URL = 'https://auth.meta.com/oidc/device/authorization/';
const META_DEVICE_TOKEN_URL = 'https://auth.meta.com/oidc/device/token/';
const META_KEY_MINT_URL = 'https://api.meta.ai/muse-code/key';
/** Public client id of Meta's Muse Code device flow; not a secret. */
const META_CLIENT_ID = '1031625952748946';
const META_API_VERSION = '1.0.0';
const META_DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
/** Minted Model API keys are re-minted daily, as in Meta's own clients. */
const META_KEY_TTL_MS = 24 * 60 * 60_000;
const META_REFRESH_SKEW_MS = 5 * 60_000;
export const META_API_BASE_URL = 'https://api.meta.ai/v1';

export interface MetaLogin {
  /** Minted Model API key (`LLM|…`) for https://api.meta.ai/v1. */
  accessToken: string;
  expiresAt?: number;
}

interface MetaAuthStore {
  /** Durable identity token from the device flow; mints fresh keys. */
  refresh?: string;
  access?: string;
  expires?: number;
}

/** Aura's own Meta store — Meta has no other CLI store to ride. */
export function metaAuthFile(): string {
  return path.join(homeDir(), '.aura', 'meta-auth.json');
}

function readMetaStore(): MetaAuthStore | undefined {
  return readJson<MetaAuthStore>(metaAuthFile());
}

export function hasMetaLogin(): boolean {
  const store = readMetaStore();
  return !!(store && (store.access || store.refresh));
}

let metaCached: { token: string; until: number } | undefined;

async function mintMetaApiKey(identityToken: string): Promise<string | undefined> {
  try {
    const res = await fetch(META_KEY_MINT_URL, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${identityToken}`,
        'Content-Type': 'application/json',
        'x-api-version': META_API_VERSION,
      },
      body: '{}',
      signal: timeoutSignal(30_000),
    });
    if (!res.ok) return undefined;
    const body = await res.json() as { api_key?: string };
    return typeof body.api_key === 'string' && body.api_key.trim() ? body.api_key.trim() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A usable Meta Model API key, re-minting from the stored identity token
 * when the current key is stale (minted keys last about a day).
 */
export async function resolveMetaLogin(): Promise<MetaLogin | undefined> {
  if (metaCached && metaCached.until - Date.now() > META_REFRESH_SKEW_MS) {
    return { accessToken: metaCached.token, expiresAt: metaCached.until };
  }
  const store = readMetaStore();
  if (!store?.refresh) {
    return store?.access ? { accessToken: store.access, expiresAt: store.expires } : undefined;
  }
  if (store.access && typeof store.expires === 'number' && store.expires - Date.now() > META_REFRESH_SKEW_MS) {
    metaCached = { token: store.access, until: store.expires };
    return { accessToken: store.access, expiresAt: store.expires };
  }
  const key = await mintMetaApiKey(store.refresh);
  if (!key) return undefined;
  const expires = Date.now() + META_KEY_TTL_MS;
  writeJsonAtomic(metaAuthFile(), { ...store, access: key, expires });
  metaCached = { token: key, until: expires };
  return { accessToken: key, expiresAt: expires };
}

/** Interactive device-code login for a Meta Muse subscription. */
export async function loginWithMeta(log?: (msg: string) => void): Promise<MetaLogin> {
  const startRes = await fetch(META_DEVICE_AUTHORIZATION_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({ client_id: META_CLIENT_ID }).toString(),
    signal: timeoutSignal(30_000),
  });
  if (!startRes.ok) {
    throw new Error(`Meta login could not be started (HTTP ${startRes.status}): ${await startRes.text()}`);
  }
  const device = await startRes.json() as {
    device_code?: string; user_code?: string;
    verification_uri?: string; verification_uri_complete?: string;
    interval?: number; expires_in?: number;
  };
  if (!device.device_code || !device.user_code || !(device.verification_uri_complete || device.verification_uri)) {
    throw new Error('Meta device authorization returned an incomplete response.');
  }
  const verifyUrl = device.verification_uri_complete ?? device.verification_uri!;
  log?.(`Open this URL and enter code ${device.user_code}:\n  ${verifyUrl}`);
  openBrowserUrl(verifyUrl);

  const deadline = Date.now() + (typeof device.expires_in === 'number' ? device.expires_in : 900) * 1000;
  let intervalMs = Math.max(1, typeof device.interval === 'number' ? device.interval : 5) * 1000;
  let identityToken: string | undefined;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, intervalMs));
    const res = await fetch(META_DEVICE_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({
        grant_type: META_DEVICE_GRANT,
        device_code: device.device_code,
        client_id: META_CLIENT_ID,
      }).toString(),
      signal: timeoutSignal(30_000),
    });
    const body = await res.json().catch(() => ({})) as { access_token?: string; error?: string; interval?: number };
    if (res.ok && body.access_token) { identityToken = body.access_token; break; }
    if (body.error === 'authorization_pending') continue;
    if (body.error === 'slow_down') {
      intervalMs = Math.max(intervalMs + 5_000, (typeof body.interval === 'number' ? body.interval : 0) * 1000);
      continue;
    }
    if (body.error === 'access_denied') throw new Error('Meta login was denied.');
    if (body.error === 'expired_token') throw new Error('Meta login request expired.');
    throw new Error(`Meta login failed (HTTP ${res.status}).`);
  }
  if (!identityToken) throw new Error('Meta login request expired.');

  const key = await mintMetaApiKey(identityToken);
  if (!key) throw new Error('Meta did not issue a Model API key. Complete subscription setup at https://dev.meta.ai and retry.');
  const expires = Date.now() + META_KEY_TTL_MS;
  writeJsonAtomic(metaAuthFile(), { refresh: identityToken, access: key, expires });
  metaCached = { token: key, until: expires };
  return { accessToken: key, expiresAt: expires };
}

/** Whether any of Aura's login-backed families is signed in on this machine. */
export function hasLoginFor(family: string): boolean {
  switch (family) {
    case 'codex': return hasCodexLogin();
    case 'anthropic': return hasAnthropicLogin();
    case 'nous': return hasNousLogin();
    case 'google': return hasGoogleLogin();
    case 'meta': return hasMetaLogin();
    default: return false;
  }
}
