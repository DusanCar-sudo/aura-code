/**
 * Multi-account support — two (or more) subscriptions / API keys per provider,
 * with automatic failover when one account hits its quota.
 *
 * Two kinds of accounts share the same ~/.aura home with Aura Harness:
 *
 *   API-key pools   ~/.aura/key_pools.json        env name → [{label,key,enabled}]
 *                   ~/.aura/key_pool_state.json   cooldowns + active fingerprint
 *     Same files and schema Aura Harness's keypool.rs writes, so a key added
 *     in either app is used by both, and a cooldown recorded by one is honoured
 *     by the other. Fingerprints are FNV-1a 64-bit hex — secrets never reach
 *     the state file.
 *
 *   Login accounts  ~/.aura/accounts/<family>/<label>.json   (OAuth tokens)
 *                   ~/.aura/accounts/<family>/<label>/        (CLI config dir)
 *                   ~/.aura/accounts/state.json               active + cooldowns
 *     One file (or directory) per signed-in account: `qwen` holds Qwen Code
 *     OAuth tokens, `claude` holds a Claude Code config dir per account so the
 *     official `claude` CLI keeps doing its own auth.
 *
 * Default labels are the two Gmail identities Dusan signs in with; any label
 * works (`aura login qwen --account work`).
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/** Default account labels → the Google identity used to sign in. */
export const DEFAULT_ACCOUNTS: { label: string; email: string }[] = [
  { label: 'milodule3', email: 'milodule3@gmail.com' },
  { label: 'leanproiq', email: 'leanproiq@gmail.com' },
];

/** Label used for credentials that predate multi-account (single legacy store). */
export const LEGACY_ACCOUNT = 'default';

function homeDir(): string {
  return process.env.HOME?.trim() || process.env.USERPROFILE?.trim() || os.homedir();
}

export function auraHome(): string {
  return process.env.AURA_HOME?.trim() || path.join(homeDir(), '.aura');
}

function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

function writeJsonAtomic(file: string, data: unknown): boolean {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, file);
    return true;
  } catch {
    return false;
  }
}

/** Normalise a user-typed label: `leanproiq@gmail.com` → `leanproiq`. */
export function normalizeAccountLabel(raw: string): string {
  const s = raw.trim().toLowerCase();
  const local = s.includes('@') ? s.split('@')[0]! : s;
  return local.replace(/[^a-z0-9._-]/g, '-').replace(/^-+|-+$/g, '') || LEGACY_ACCOUNT;
}

/** The email shown for a label, when it is one of the defaults. */
export function accountEmail(label: string): string | undefined {
  return DEFAULT_ACCOUNTS.find(a => a.label === label)?.email;
}

// ─────────────────────────────────────────────────────────────────────────────
// Quota classification (port of keypool.rs classify_quota_failure)
// ─────────────────────────────────────────────────────────────────────────────

export interface QuotaVerdict {
  cooldownSecs: number;
  daily: boolean;
  reason: string;
}

function secsUntilNextUtcDay(nowSec: number): number {
  const rem = 86_400 - (nowSec % 86_400);
  return Math.min(86_400, Math.max(3_600, rem));
}

const DAILY_NEEDLES = [
  'per-day', 'per day', 'per_day', 'perday', 'daily', 'limit_rpd', 'rpd', 'tpd',
  'tokens per day', 'requests per day', 'generate_requests_per_day', 'free-models-per-day',
  'free tier', 'insufficient', 'credits', 'credit balance', 'exceeded your current quota',
  'quota exceeded', 'quota_exceeded', 'limit reached', 'usage limit', 'exhausted', 'billing',
  'spend limit', 'out of balance', 'allowance',
];
const RATE_NEEDLES = ['rate limit', 'rate_limit', 'ratelimit', 'resource_exhausted', 'too many requests', 'throttl'];
const AUTH_NEEDLES = [
  'invalid_token', 'invalid api key', 'invalid_api_key', 'authentication', 'unauthorized',
  'expired', 'revoked', 'suspended', 'permission_denied', 'api key not valid',
];

/**
 * Whether an API failure means "this account is spent / refused, try the next
 * one", and for how long to bench it. Undefined for errors another account
 * would not fix (bad request, server error, network).
 */
export function classifyQuotaFailure(status: number, message: string, nowSec = Math.floor(Date.now() / 1000)): QuotaVerdict | undefined {
  const lower = message.toLowerCase();
  const daily = DAILY_NEEDLES.some(n => lower.includes(n));
  const rate = RATE_NEEDLES.some(n => lower.includes(n));
  const auth = AUTH_NEEDLES.some(n => lower.includes(n));
  const nextDay = secsUntilNextUtcDay(nowSec);
  switch (status) {
    case 402: return { cooldownSecs: nextDay, daily: true, reason: 'daily/credit quota exhausted (402)' };
    case 429: return daily
      ? { cooldownSecs: nextDay, daily: true, reason: 'daily limit reached (429)' }
      : { cooldownSecs: 65, daily: false, reason: 'rate limit hit (429)' };
    case 401:
    case 403: return daily
      ? { cooldownSecs: nextDay, daily: true, reason: `quota/plan limit (${status})` }
      : { cooldownSecs: 3_600, daily: false, reason: `key rejected (${status})` };
    case 400: return auth || daily
      ? { cooldownSecs: 3_600, daily, reason: 'key/quota error (400)' }
      : undefined;
    case 0: return daily
      ? { cooldownSecs: nextDay, daily: true, reason: 'stream daily/credit limit' }
      : rate ? { cooldownSecs: 65, daily: false, reason: 'stream rate limit' } : undefined;
    default: return undefined;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// API-key pools (shared with Aura Harness keypool.rs)
// ─────────────────────────────────────────────────────────────────────────────

export interface KeySlot { label: string; key: string; enabled: boolean }

interface PoolCooldown { until_unix: number; status: number; reason: string; daily?: boolean }
interface PoolState {
  cooldowns?: Record<string, Record<string, PoolCooldown>>;
  active_fp?: Record<string, string>;
}

/** Deterministic 64-bit FNV-1a hex — identical to keypool.rs key_fingerprint. */
export function keyFingerprint(key: string): string {
  let hash = 0xcbf29ce484222325n;
  const bytes = Buffer.from(key.trim(), 'utf8');
  for (const b of bytes) {
    hash ^= BigInt(b);
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, '0');
}

export function maskKey(key: string): string {
  const k = key.trim();
  if (!k) return '';
  if (k.length <= 10) return '••••••••';
  return `${k.slice(0, 6)}…${k.slice(-4)}`;
}

function poolsFile(): string { return path.join(auraHome(), 'key_pools.json'); }
function poolStateFile(): string { return path.join(auraHome(), 'key_pool_state.json'); }

/** Enabled, non-empty, de-duplicated slots for one env var, in pool order. */
export function configuredPoolSlots(envName: string): KeySlot[] {
  const pools = readJson<Record<string, Array<Partial<KeySlot>>>>(poolsFile()) ?? {};
  const raw = pools[envName] ?? [];
  const seen = new Set<string>();
  const out: KeySlot[] = [];
  raw.forEach((s, i) => {
    const key = typeof s.key === 'string' ? s.key.trim() : '';
    if (!key || s.enabled === false || seen.has(key)) return;
    seen.add(key);
    out.push({ label: (s.label ?? '').trim() || `Account #${i + 1}`, key, enabled: true });
  });
  return out;
}

/** The full editable slot list (including empty slots) for one env var. */
export function editablePoolSlots(envName: string): KeySlot[] {
  const pools = readJson<Record<string, Array<Partial<KeySlot>>>>(poolsFile()) ?? {};
  const slots = (pools[envName] ?? []).map((s, i) => ({
    label: (s.label ?? '').trim() || `Account #${i + 1}`,
    key: typeof s.key === 'string' ? s.key : '',
    enabled: s.enabled !== false,
  }));
  for (const def of DEFAULT_ACCOUNTS) {
    if (!slots.some(s => normalizeAccountLabel(s.label) === def.label)) {
      slots.push({ label: def.email, key: '', enabled: true });
    }
  }
  return slots;
}

/**
 * Put `key` into the pool slot for `label` (creating the slot), keeping the
 * other accounts. Mirrors the harness's per-account Gmail slots.
 */
export function savePoolKey(envName: string, label: string, key: string): void {
  const pools = readJson<Record<string, KeySlot[]>>(poolsFile()) ?? {};
  const slots = editablePoolSlots(envName);
  const want = normalizeAccountLabel(label);
  const idx = slots.findIndex(s => normalizeAccountLabel(s.label) === want);
  const entry: KeySlot = { label: accountEmail(want) ?? label, key: key.trim(), enabled: true };
  if (idx >= 0) slots[idx] = entry; else slots.push(entry);
  pools[envName] = slots;
  writeJsonAtomic(poolsFile(), pools);
}

function isCooling(cd: PoolCooldown | undefined, nowSec: number): boolean {
  return !!cd && cd.until_unix > nowSec;
}

/**
 * The key to send right now for `envName`: the active slot if healthy, else
 * the first healthy one, else (all benched) the one that recovers soonest.
 * Undefined when the env var has no pool (caller keeps its single key).
 */
export function selectPoolKey(envName: string): { key: string; label: string } | undefined {
  const slots = configuredPoolSlots(envName);
  if (slots.length === 0) return undefined;
  const st = readJson<PoolState>(poolStateFile()) ?? {};
  const now = Math.floor(Date.now() / 1000);
  const cds = st.cooldowns?.[envName] ?? {};
  const activeFp = st.active_fp?.[envName];
  const active = activeFp ? slots.find(s => keyFingerprint(s.key) === activeFp) : undefined;
  if (active && !isCooling(cds[activeFp!], now)) return { key: active.key, label: active.label };
  const healthy = slots.find(s => !isCooling(cds[keyFingerprint(s.key)], now));
  if (healthy) return { key: healthy.key, label: healthy.label };
  const soonest = [...slots].sort((a, b) =>
    (cds[keyFingerprint(a.key)]?.until_unix ?? 0) - (cds[keyFingerprint(b.key)]?.until_unix ?? 0))[0]!;
  return { key: soonest.key, label: soonest.label };
}

export interface AccountSwitch {
  scope: string;
  from: string;
  to?: string;
  reason: string;
}

/**
 * Bench `failedKey` after a quota/auth failure and point the pool at the next
 * healthy slot. Returns the switch when a *different* healthy key is now
 * active (so the caller should retry), undefined otherwise.
 */
export function reportPoolFailure(envName: string, failedKey: string, status: number, message: string): AccountSwitch | undefined {
  const verdict = classifyQuotaFailure(status, message);
  if (!verdict) return undefined;
  const slots = configuredPoolSlots(envName);
  if (slots.length < 2) return undefined;
  const now = Math.floor(Date.now() / 1000);
  const failedFp = keyFingerprint(failedKey);
  const st = readJson<PoolState>(poolStateFile()) ?? {};
  st.cooldowns ??= {};
  st.active_fp ??= {};
  const cds = (st.cooldowns[envName] ??= {});
  cds[failedFp] = { until_unix: now + verdict.cooldownSecs, status, reason: verdict.reason, daily: verdict.daily };
  const failedPos = Math.max(0, slots.findIndex(s => keyFingerprint(s.key) === failedFp));
  let next: KeySlot | undefined;
  for (let off = 1; off < slots.length; off++) {
    const cand = slots[(failedPos + off) % slots.length]!;
    if (!isCooling(cds[keyFingerprint(cand.key)], now)) { next = cand; break; }
  }
  if (next) st.active_fp[envName] = keyFingerprint(next.key);
  writeJsonAtomic(poolStateFile(), st);
  const from = slots[failedPos]?.label ?? maskKey(failedKey);
  if (!next) return undefined;
  syncKeysJson(envName, next.key);
  return { scope: envName, from, to: next.label, reason: verdict.reason };
}

/** Keep ~/.aura/keys.json pointing at the active pool key (harness does the same). */
function syncKeysJson(envName: string, key: string): void {
  const file = path.join(auraHome(), 'keys.json');
  const keys = readJson<Record<string, string>>(file);
  if (!keys || keys[envName] === key) return;
  keys[envName] = key;
  writeJsonAtomic(file, keys);
  process.env[envName] = key;
}

/** Env var names that have a pool entry (for `aura accounts` display). */
export function poolEnvNames(): string[] {
  const pools = readJson<Record<string, unknown>>(poolsFile()) ?? {};
  return Object.keys(pools);
}

/** Per-slot status for display (`aura accounts`). Never returns raw keys. */
export function poolStatus(envName: string): { label: string; masked: string; state: string }[] {
  const slots = configuredPoolSlots(envName);
  const st = readJson<PoolState>(poolStateFile()) ?? {};
  const now = Math.floor(Date.now() / 1000);
  const cds = st.cooldowns?.[envName] ?? {};
  const activeKey = selectPoolKey(envName)?.key;
  return slots.map(s => {
    const cd = cds[keyFingerprint(s.key)];
    const state = isCooling(cd, now)
      ? `cooldown ${Math.ceil((cd!.until_unix - now) / 60)}m (${cd!.reason})`
      : s.key === activeKey ? 'active' : 'standby';
    return { label: s.label, masked: maskKey(s.key), state };
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Login accounts (OAuth stores / CLI config dirs per account)
// ─────────────────────────────────────────────────────────────────────────────

interface LoginState {
  active?: Record<string, string>;
  cooldowns?: Record<string, Record<string, { until_unix: number; reason: string }>>;
}

function loginStateFile(family: string): string {
  return path.join(auraHome(), 'accounts', family === 'codex' ? 'codex-state.json' : 'state.json');
}

export function accountsDir(family: string): string {
  return path.join(auraHome(), 'accounts', family);
}

/** Token file for one account of a login family (`qwen`). */
export function accountFile(family: string, label: string): string {
  return path.join(accountsDir(family), `${normalizeAccountLabel(label)}.json`);
}

/** Config directory for one account of a CLI-backed family (`claude`). */
export function accountConfigDir(family: string, label: string): string {
  return path.join(accountsDir(family), normalizeAccountLabel(label));
}

/** Labels with a token file (`<label>.json`) or a config dir under the family. */
export function listLoginAccounts(family: string): string[] {
  try {
    const names = fs.readdirSync(accountsDir(family), { withFileTypes: true })
      .filter(d => (d.isFile() && d.name.endsWith('.json')) || d.isDirectory())
      .map(d => d.name.replace(/\.json$/, ''));
    const uniq = [...new Set(names)];
    // Defaults first, in their canonical order, then anything else.
    const order = DEFAULT_ACCOUNTS.map(a => a.label);
    return uniq.sort((a, b) => {
      const ia = order.indexOf(a); const ib = order.indexOf(b);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.localeCompare(b);
    });
  } catch {
    return [];
  }
}

/** Explicit choice: env AURA_ACCOUNT_<FAMILY> / AURA_ACCOUNT, else state.json. */
export function pinnedLoginAccount(family: string): string | undefined {
  const env = process.env[`AURA_ACCOUNT_${family.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`]?.trim()
    || process.env.AURA_ACCOUNT?.trim();
  if (env) return normalizeAccountLabel(env);
  return readJson<LoginState>(loginStateFile(family))?.active?.[family];
}

export function setActiveLoginAccount(family: string, label: string, clearCooldown = false): void {
  const st = readJson<LoginState>(loginStateFile(family)) ?? {};
  st.active ??= {};
  st.active[family] = normalizeAccountLabel(label);
  if (clearCooldown && st.cooldowns?.[family]) delete st.cooldowns[family]![st.active[family]!];
  writeJsonAtomic(loginStateFile(family), st);
}

function loginCooling(st: LoginState, family: string, label: string, now: number): boolean {
  const cd = st.cooldowns?.[family]?.[label];
  return !!cd && cd.until_unix > now;
}

/**
 * Which account of `family` to use now, among `candidates` (labels that
 * actually have credentials). Pinned account first if healthy, then the first
 * healthy candidate, then the pinned/first one regardless.
 */
export function pickLoginAccount(family: string, candidates: string[], allowCooling = true): string | undefined {
  if (candidates.length === 0) return undefined;
  const st = readJson<LoginState>(loginStateFile(family)) ?? {};
  const now = Math.floor(Date.now() / 1000);
  const pinned = pinnedLoginAccount(family);
  if (pinned && candidates.includes(pinned) && !loginCooling(st, family, pinned, now)) return pinned;
  const healthy = candidates.find(c => !loginCooling(st, family, c, now));
  if (healthy) return healthy;
  return allowCooling ? (pinned && candidates.includes(pinned) ? pinned : candidates[0]) : undefined;
}

/**
 * Bench a login account after a quota failure. Returns the next healthy
 * account (and makes it active) when there is one.
 */
export function reportLoginFailure(family: string, label: string, candidates: string[], status: number, message: string, retryAt?: number): AccountSwitch | undefined {
  const verdict = classifyQuotaFailure(status, message);
  if (!verdict || (family !== 'codex' && candidates.length < 2)) return undefined;
  const now = Math.floor(Date.now() / 1000);
  const st = readJson<LoginState>(loginStateFile(family)) ?? {};
  st.cooldowns ??= {};
  (st.cooldowns[family] ??= {})[label] = { until_unix: retryAt && retryAt > now ? retryAt : now + verdict.cooldownSecs, reason: verdict.reason };
  const pos = Math.max(0, candidates.indexOf(label));
  let next: string | undefined;
  for (let off = 1; off < candidates.length; off++) {
    const cand = candidates[(pos + off) % candidates.length]!;
    if (!loginCooling(st, family, cand, now)) { next = cand; break; }
  }
  if (next) { st.active ??= {}; st.active[family] = next; }
  writeJsonAtomic(loginStateFile(family), st);
  return next ? { scope: family, from: label, to: next, reason: verdict.reason } : undefined;
}

export function loginAccountState(family: string, label: string): string {
  const st = readJson<LoginState>(loginStateFile(family)) ?? {};
  const now = Math.floor(Date.now() / 1000);
  const cd = st.cooldowns?.[family]?.[label];
  if (cd && cd.until_unix > now) return `cooldown ${Math.ceil((cd.until_unix - now) / 60)}m (${cd.reason})`;
  return pinnedLoginAccount(family) === label ? 'active' : 'standby';
}

export function clearLoginCooldowns(family: string): void {
  const st = readJson<LoginState>(loginStateFile(family)) ?? {};
  if (st.cooldowns?.[family]) {
    delete st.cooldowns[family];
    writeJsonAtomic(loginStateFile(family), st);
  }
}

/** Human line for a switch — what the CLI prints. */
export function describeSwitch(sw: AccountSwitch): string {
  return `↻ ${sw.scope}: ${sw.from} → ${sw.to ?? 'none'} (${sw.reason})`;
}
