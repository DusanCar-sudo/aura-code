import { execFileSync } from 'child_process';
import type { LLMProvider, ProviderConfig } from './types.js';
import { AnthropicProvider } from './anthropic.js';
import { OpenAICompatibleProvider } from './openai-compatible.js';
import { GoogleProvider } from './google.js';
import { CodexProvider } from './codex.js';
import { GoogleCodeAssistProvider } from './google-code-assist.js';
import { hasLoginFor, resolveNousLogin, resolveMetaLogin, resolveQwenLogin } from './login-auth.js';
import { getApiKey, getEnv } from '../util/env.js';
import type { ProviderDef } from '../config/project-config.js';
import { getLiveModels } from './live-models.js';
import { PROVIDER_REGISTRY } from '../setup/provider-registry.js';
import {
  descriptorFor, routingPrefixFor, slashPrefixes,
  buildKnownBaseUrls, buildFamilyApiKeyEnv,
  type ProviderDescriptor,
} from './provider-descriptors.js';
// Circular with provider-wizard (it imports the ZHIPU_* consts below) — safe
// because both sides only touch the other's exports inside function bodies.
import { loadProviderConfig } from '../setup/provider-wizard.js';
import { loadGlobalConfig } from '../setup/global-config.js';
import * as http from 'http';

// ─────────────────────────────────────────────────────────────────────────────
// Custom provider registry  (populated from .aura.json or programmatically)
// ─────────────────────────────────────────────────────────────────────────────

// Endpoint constants live with the descriptor table now; re-exported here
// because provider-wizard and the tests import them from this module.
export {
  ZHIPU_GENERAL_BASE_URL,
  ZHIPU_CODING_BASE_URL,
  BYTEPLUS_BASE_URL,
} from './provider-descriptors.js';

/**
 * Google Vertex AI, through its OpenAI-compatible surface.
 *
 * Vertex is a different entitlement from AI Studio, not a skin over it: models
 * retired for new AI Studio keys (the whole gemini-2.5 line answers 404 "no
 * longer available to new users" there) still serve on Vertex under a GCP
 * project, and its capacity is separate from the AI Studio pool that produces
 * "This model is currently experiencing high demand".
 *
 * Auth is OAuth, not an API key: a short-lived access token, from
 * GOOGLE_VERTEX_ACCESS_TOKEN if set, otherwise minted from Application Default
 * Credentials via gcloud.
 */
export const VERTEX_DEFAULT_LOCATION = 'global';

export function vertexProjectId(): string | undefined {
  return getEnv('VERTEX_PROJECT_ID', 'GOOGLE_CLOUD_PROJECT', 'GCLOUD_PROJECT');
}

export function vertexBaseUrl(project: string, location = VERTEX_DEFAULT_LOCATION): string {
  const host = location === 'global'
    ? 'https://aiplatform.googleapis.com'
    : `https://${location}-aiplatform.googleapis.com`;
  return `${host}/v1/projects/${project}/locations/${location}/endpoints/openapi`;
}

/**
 * Vertex model ids are vendor-qualified on the OpenAI surface
 * ("google/gemini-3.6-flash"). Accept either form from the user.
 */
export function vertexModelId(model: string): string {
  const bare = model.replace(/^(vertex|vertex-google|google-vertex)\//i, '');
  return bare.includes('/') ? bare : `google/${bare}`;
}

/**
 * Mint a Vertex access token. Tokens last about an hour; a run longer than that
 * will need a fresh provider. Returns undefined rather than throwing so the
 * caller can report a setup problem instead of a stack trace.
 */
export function vertexAccessToken(): string | undefined {
  const fromEnv = getEnv('GOOGLE_VERTEX_ACCESS_TOKEN');
  if (fromEnv) return fromEnv;
  try {
    return execFileSync('gcloud', ['auth', 'print-access-token'], {
      encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'ignore'],
    }).trim() || undefined;
  } catch {
    return undefined;
  }
}

let customProviders: ProviderDef[] = [];

/**
 * Register custom providers from .aura.json or any other source.
 * These are checked before built-in routing in createProvider().
 */
export function registerCustomProviders(providers: ProviderDef[]): void {
  customProviders = providers;
}

/** Get currently registered custom providers. */
export function getCustomProviders(): ProviderDef[] {
  return customProviders;
}

/** Slash-terminated routing prefixes, longest first (so zhipu-coding/ wins). */
const SLASH_PREFIXES = slashPrefixes();

/**
 * Strip Aura's internal routing prefixes from a model id so it can be looked
 * up against registry entries (which store unprefixed ids).
 */
export function stripRoutingPrefix(model: string): string {
  // Derived from the descriptor table, so a new provider is stripped the
  // moment it is declared — this list used to be maintained by hand and had
  // drifted (deepseek/ and openrouter/ were missing, costing DeepSeek 8x its
  // real context window). Only slash prefixes are stripped, so bare
  // `deepseek-v4-pro` — a real DeepSeek API model name, not a routing
  // shorthand — reaches the wire intact.
  for (const prefix of SLASH_PREFIXES) {
    if (model.toLowerCase().startsWith(prefix)) return model.slice(prefix.length);
  }
  return model;
}

/**
 * Context window (in tokens) for a model, from the provider registry.
 * Returns undefined for unknown models — callers supply their own default.
 * (Reinstated: the original was lost in the backup-restore commit 6e5481a5.)
 */
export function getContextWindow(model: string): number | undefined {
  // Lazy import would be circular-safe, but provider-registry has no factory
  // dependency, so a static import is fine (see top of file).
  const candidates = [model, stripRoutingPrefix(model)];
  for (const entry of PROVIDER_REGISTRY) {
    for (const m of entry.models) {
      if (candidates.includes(m.id) && m.contextWindow > 0) return m.contextWindow;
    }
  }
  return undefined;
}

/**
 * Env var name whose value holds the API key for a given model id, matching
 * createProvider's routing rules. Custom providers (registered from
 * .aura.json) win over built-in prefixes. Returns undefined for models that
 * need no key (ollama/local) or aren't recognized.
 * (Reinstated: the original was lost in the backup-restore commit 6e5481a5.)
 */
export function apiKeyEnvVarForModel(model: string): string | undefined {
  const m = model.toLowerCase();
  for (const p of customProviders) {
    if (p.apiKeyEnv && (p.prefixes ?? []).some(pre => m.startsWith(pre.toLowerCase()))) {
      return p.apiKeyEnv;
    }
  }
  return descriptorFor(m)?.apiKeyEnv?.[0];
}

/**
 * Detect which provider class would handle a given model name.
 * Exported so the resilience layer can pre-build the right class.
 */
export function detectProviderKind(model: string): 'anthropic' | 'google' | 'openai-compatible' {
  const m = model.toLowerCase();
  if (m.startsWith('claude-')) return 'anthropic';
  if (m.startsWith('gemini-')) return 'google';
  return 'openai-compatible';
}

/** Rough provider family for routing / alternator guardrails. */
export function modelProviderFamily(modelId: string): string {
  return descriptorFor(modelId)?.family ?? 'openai-compatible';
}

const FAMILY_API_KEY_ENV: Record<string, string> = buildFamilyApiKeyEnv();

/**
 * Resolves an API key for a given model, trying that model's own provider
 * family first — falling back to other configured keys only as a last
 * resort. Use this instead of an unconditional "try DeepSeek, then Xiaomi,
 * then..." chain: that ordering picks whichever key happens to exist first,
 * completely independent of which model is actually being called, which is
 * exactly how a MiMo model string ends up paired with a DeepSeek key.
 * (Reinstated: the original was lost in the backup-restore commit 6e5481a5.)
 */
export function getApiKeyForModel(model: string): string | undefined {
  const family = modelProviderFamily(model);
  const preferredEnvVar = FAMILY_API_KEY_ENV[family];
  if (preferredEnvVar) {
    const preferred = getApiKey(preferredEnvVar);
    if (preferred) return preferred;
  }
  return undefined;
}

/**
 * Known default endpoints, keyed to the same family ids `modelProviderFamily`
 * returns. Lets us recognise "this baseUrl is MiMo's, but the model is
 * DeepSeek" even when there is no saved/global config to compare against —
 * which is exactly the case on a fresh checkout (CI, first run,
 * `--reset-setup`). Without this, the cross-provider guard below only
 * activates once *some* prior config already exists to diff against.
 */
export const KNOWN_PROVIDER_BASE_URLS: Record<string, string> = buildKnownBaseUrls();

/**
 * Base URL for a local model server. The model picker tells users to set
 * OLLAMA_BASE_URL / LMSTUDIO_BASE_URL and live-fetches model lists through
 * them, so completions have to honour them too — otherwise a non-default port
 * lists its models correctly in the picker and then sends every request to
 * localhost. Both the bare `host:port` and the `host:port/v1` spellings are
 * accepted, since the picker documents one and .aura.json the other.
 */
function localBaseUrl(envVar: string, fallback: string): string {
  const raw = process.env[envVar]?.trim().replace(/\/+$/, '');
  if (!raw) return fallback;
  return /\/v1$/.test(raw) ? raw : `${raw}/v1`;
}

function baseUrlFamily(url: string | undefined): string | undefined {
  if (!url) return undefined;
  return KNOWN_PROVIDER_BASE_URLS[url];
}

/**
 * Drop baseUrl/apiKey from a different wizard setup so we never send DeepSeek to MiMo URL.
 * (Reinstated: the original was lost in the backup-restore commit 6e5481a5.)
 */
export function resolveProviderTransport(
  model: string,
  opts: { baseUrl?: string; apiKey?: string },
): { baseUrl?: string; apiKey?: string } {
  const saved = loadProviderConfig();
  const globalCfg = loadGlobalConfig();
  const savedModel = saved?.model;
  const globalModel = globalCfg?.defaultModel;

  if (savedModel === model) {
    return {
      baseUrl: opts.baseUrl ?? saved?.baseUrl,
      apiKey: opts.apiKey ?? saved?.apiKey,
    };
  }
  if (
    saved?.apiKey
    && saved?.baseUrl
    && modelProviderFamily(savedModel ?? '') === 'xiaomi'
    && modelProviderFamily(model) === 'xiaomi'
  ) {
    return {
      baseUrl: opts.baseUrl ?? saved.baseUrl,
      apiKey: opts.apiKey ?? saved.apiKey,
    };
  }
  if (globalModel === model) {
    let baseUrl: string | undefined = opts.baseUrl ?? globalCfg?.baseUrl;
    if (baseUrl) {
      const knownFamily = baseUrlFamily(baseUrl);
      const mismatchedKnownFamily = knownFamily !== undefined && knownFamily !== modelProviderFamily(model);
      if (mismatchedKnownFamily) {
        baseUrl = undefined;
      }
    }
    return { baseUrl, apiKey: opts.apiKey };
  }

  let baseUrl: string | undefined = opts.baseUrl;
  if (baseUrl) {
    const tiedToOther =
      (saved?.baseUrl && baseUrl === saved.baseUrl && savedModel && savedModel !== model)
      || (globalCfg?.baseUrl && baseUrl === globalCfg.baseUrl && globalModel && globalModel !== model);

    const knownFamily = baseUrlFamily(baseUrl);
    const mismatchedKnownFamily = knownFamily !== undefined && knownFamily !== modelProviderFamily(model);

    if (tiedToOther || mismatchedKnownFamily) baseUrl = undefined;
  }

  return { baseUrl, apiKey: opts.apiKey };
}

/**
 * Resolve which baseUrl (if any) should be trusted for a given task model,
 * given a project-level config and/or a global config that each carry their
 * own (model, baseUrl) pair.
 *
 * A saved config's baseUrl is only trustworthy if it was saved alongside
 * the SAME model that's actually about to be called. Without this check, a
 * project's .aura.json or the global config can hold a baseUrl from a
 * previous provider setup (e.g. DeepSeek's https://api.deepseek.com/v1)
 * that gets paired with whatever the task model resolves to NOW (e.g.
 * opencode/big-pickle, from a later env-var override) — sending an
 * OpenCode model name to DeepSeek's endpoint, which DeepSeek then rejects
 * with a 400 ("supported API model names are deepseek-v4-pro or
 * deepseek-v4-flash, but you passed big-pickle").
 *
 * Callers like telegram-bot.ts read the project fileConfig and the global
 * config independently before ever reaching createProvider() — this guard
 * covers those two sources.
 * (Reinstated: the original was lost in the backup-restore commit 6e5481a5.)
 */
export function resolveTaskModelBaseUrl(opts: {
  taskModel: string;
  envBaseUrl?: string;
  fileConfig?: { model?: string; baseUrl?: string };
  globalCfg?: { defaultModel?: string; baseUrl?: string } | null;
}): string | undefined {
  return opts.envBaseUrl
    ?? (opts.fileConfig?.model === opts.taskModel ? opts.fileConfig?.baseUrl : undefined)
    ?? (opts.globalCfg?.defaultModel === opts.taskModel ? opts.globalCfg?.baseUrl : undefined);
}

/**
 * Auto-detect the right provider from the model name, then instantiate it.
 *
 * Model naming conventions:
 *   claude-*             → Anthropic
 *   gpt-*, o1-*, o3-*   → OpenAI
 *   gemini-*             → Google
 *   grok-*               → xAI (OpenAI-compatible at api.x.ai)
 *   openrouter/*         → OpenRouter (OpenAI-compatible)
 *   ollama/*             → Ollama (OpenAI-compatible at localhost:11434)
 *   local/*              → Local OpenAI-compatible (localhost:1234)
 *   anything else        → OpenAI-compatible (uses baseUrl from config)
 */
/** Trim an operator-supplied endpoint: no whitespace, no trailing slashes. */
function normalizeEnvUrl(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim().replace(/\/+$/, '');
  return trimmed || undefined;
}

/**
 * Instantiate the transport a descriptor names. This is the fifth view of the
 * provider table — the other four are pure lookups, this one builds the client.
 *
 * Endpoint precedence, highest first: an explicit config.baseUrl, the
 * provider's own <X>_BASE_URL override, a host-local default, a per-call
 * computed URL (Zhipu's plan tier, Xiaomi's key type), then the descriptor's
 * fixed default.
 */
function buildFromDescriptor(
  descriptor: ProviderDescriptor,
  config: ProviderConfig,
): LLMProvider {
  const prefix = routingPrefixFor(descriptor, config.model);
  // Slice off config.model, never the lower-cased dispatch copy: marketplace
  // ids are case- and suffix-sensitive (DeepSeek-V3, deepseek-v4-flash-ga-260731)
  // and the gateways match them exactly.
  const wireModel = (prefix ? config.model.slice(prefix.length) : config.model) || config.model;

  const apiKey = config.apiKey
    ?? descriptor.staticApiKey
    ?? (descriptor.apiKeyEnv ? getApiKey(...(descriptor.apiKeyEnv as [string, ...string[]])) : undefined);

  if (descriptor.transport === 'anthropic') {
    // claude-oauth/ means the user picked Sign in over any saved API key.
    const forceOAuth = config.model.toLowerCase().startsWith('claude-oauth/');
    return new AnthropicProvider({ ...config, model: wireModel, ...(forceOAuth ? { forceOAuth: true } : {}) });
  }
  // ChatGPT's session: no API key exists anywhere on this path, so the key
  // resolution above is irrelevant and the endpoint is fixed.
  if (descriptor.transport === 'codex') {
    return new CodexProvider({ ...config, model: wireModel }, descriptor.displayName);
  }
  if (descriptor.transport === 'google') {
    const forceOAuth = /^(?:google-oauth|gemini-oauth)\//.test(config.model);
    if (forceOAuth || (!apiKey && hasLoginFor('google'))) {
      return new GoogleCodeAssistProvider({ ...config, model: wireModel });
    }
    return new GoogleProvider({ ...config, model: wireModel });
  }

  if (descriptor.transport === 'vertex') {
    const project = vertexProjectId();
    if (!project) {
      throw new Error(
        'Vertex AI needs a GCP project — set VERTEX_PROJECT_ID (or GOOGLE_CLOUD_PROJECT).',
      );
    }
    const token = config.apiKey ?? vertexAccessToken();
    if (!token) {
      throw new Error(
        'Vertex AI needs an OAuth token — run `gcloud auth application-default login`, '
        + 'or set GOOGLE_VERTEX_ACCESS_TOKEN.',
      );
    }
    const location = getEnv('VERTEX_LOCATION') ?? VERTEX_DEFAULT_LOCATION;
    return new OpenAICompatibleProvider({
      ...config,
      model: vertexModelId(config.model),
      baseUrl: config.baseUrl ?? vertexBaseUrl(project, location),
      apiKey: token,
      ...descriptor.extraConfig,
    }, descriptor.displayName);
  }

  const baseUrl = config.baseUrl
    ?? (descriptor.baseUrlEnv ? normalizeEnvUrl(getEnv(...(descriptor.baseUrlEnv as [string, ...string[]]))) : undefined)
    ?? (descriptor.localBaseUrl
      ? localBaseUrl(descriptor.localBaseUrl.env, descriptor.localBaseUrl.fallback)
      : undefined)
    ?? descriptor.resolveBaseUrl?.({ ...config, apiKey }, config.model.toLowerCase())
    ?? descriptor.baseUrl;

  // A login-backed family with no key of its own: the session's access token
  // is fetched (and, for Nous, refreshed under lock) just-in-time per call
  // rather than here, because tokens expire mid-run.
  const loginResolver = !apiKey && descriptor.loginAuth === 'nous'
    ? async () => (await resolveNousLogin())?.token
    : !apiKey && descriptor.loginAuth === 'meta'
      ? async () => (await resolveMetaLogin())?.accessToken
      : !apiKey && descriptor.loginAuth === 'qwen'
        ? async () => (await resolveQwenLogin())?.accessToken
        : undefined;

  return new OpenAICompatibleProvider({
    ...config,
    model: wireModel,
    baseUrl,
    apiKey,
    ...descriptor.extraConfig,
  }, descriptor.displayName, loginResolver);
}

export function createProvider(config: ProviderConfig): LLMProvider {
  const model = config.model.toLowerCase();

  const descriptor = descriptorFor(model);

  // OpenCode Go is resolved ahead of the .aura.json providers, as it always
  // has been — the only descriptor that outranks a user's own config.
  if (descriptor?.beforeCustomProviders) return buildFromDescriptor(descriptor, config);

  // ── Custom providers (from .aura.json) ─────────────────────────────────
  for (const def of customProviders) {
    const matched = def.prefixes.some(p => model.startsWith(p.toLowerCase()));
    if (matched) {
      // Only strip vendor/ style prefixes (e.g. deepseek/). Bare prefixes like mimo- are
      // match-only — the API model id includes the prefix (mimo-v2.5-pro).
      const stripPrefix = def.prefixes.find(
        p => p.endsWith('/') && model.startsWith(p.toLowerCase()),
      );
      const rawModel = stripPrefix ? config.model.slice(stripPrefix.length) : config.model;
      const apiKey = config.apiKey
        ?? (def.apiKeyEnv ? getApiKey(def.apiKeyEnv) : undefined)
        ?? (def.apiKey ?? undefined);
      return new OpenAICompatibleProvider({
        ...config,
        model: rawModel || config.model,
        baseUrl: config.baseUrl ?? def.baseUrl,
        apiKey,
      }, def.name);
    }
  }

  // ── Built-in providers, all driven by the one descriptor table ───────────
  if (descriptor) return buildFromDescriptor(descriptor, config);

  // Guard the silent 401 path: an unrecognized model with no baseUrl and no
  // OpenAI key would be sent to api.openai.com and fail — tell the user what
  // routing prefix is missing instead. Ollama tags are the common culprit
  // (their `name:tag` shape never appears in cloud model ids).
  const looksOpenAI = /^(gpt-|o[134]|chatgpt)/.test(model);
  if (!looksOpenAI && !config.baseUrl && !config.apiKey && !getApiKey('OPENAI_API_KEY')) {
    const hint = model.includes(':')
      ? ` Did you mean "ollama/${config.model}" (local Ollama model)?`
      : ' Use a provider-prefixed id (e.g. deepseek/..., ollama/...) or set --base-url.';
    throw new Error(`Model "${config.model}" matches no known provider and no base URL is configured.${hint}`);
  }
  return new OpenAICompatibleProvider(config);
}

/**
 * Best-effort repair for bare model ids that would otherwise fall through to
 * the OpenAI-compatible default. Ollama tags carry a `name:tag` suffix
 * (granite4.1:3b) that no cloud model id uses — those get the ollama/ prefix.
 * Ids already recognized by modelProviderFamily pass through untouched.
 */
export function normalizeModelId(model: string): string {
  const m = model.toLowerCase();
  if (modelProviderFamily(m) !== 'openai-compatible') return model;
  if (/^(gpt-|o[134])/.test(m)) return model; // genuinely OpenAI
  if (m.includes(':') && !m.includes('/')) return `ollama/${model}`;
  return model;
}

/**
 * List of well-known model shortcuts for quick selection.
 * Used by the `:provider`/`:model` selectors and by `--models` on the CLI.
 *
 * NOTE: Anthropic, OpenAI, Google, and OpenRouter entries here are a
 * fallback only — getAllModels() prefers live-fetched lists for these
 * four providers when available (see live-models.ts), since this static
 * list goes stale fast. Still, the fallback is what `--models` shows on a
 * machine with no key, so it is refreshed against the live catalogues:
 * `/v1/models` and `/v1beta/models` and `openrouter.ai/api/v1/models`,
 * all checked 2026-11-28. Retired lines are removed rather than left to
 * fail — gpt-4o / gpt-4-turbo / gpt-3.5-turbo and the o1/o3-era ids are
 * gone from the endpoint, and the grok-2 line with them.
 */
export const KNOWN_MODELS: { id: string; name: string; provider: string; speed: string }[] = [
  // ── Anthropic Claude ─────────────────────────────────────────────────────
  { id: 'claude-opus-5-5',   name: 'Claude Opus 5.5',   provider: 'Anthropic', speed: 'Powerful · flagship' },
  { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', provider: 'Anthropic', speed: 'Balanced · workhorse' },
  { id: 'claude-haiku-5-5',  name: 'Claude Haiku 5.5',  provider: 'Anthropic', speed: 'Fastest · cheap' },
  { id: 'claude-fable-5.2',  name: 'Claude Fable 5.2',  provider: 'Anthropic', speed: 'Powerful · 1M context' },
  { id: 'claude-opus-5',     name: 'Claude Opus 5',     provider: 'Anthropic', speed: 'Powerful · previous flagship' },
  { id: 'claude-sonnet-5',   name: 'Claude Sonnet 5',   provider: 'Anthropic', speed: 'Fast · balanced' },

  // ── OpenAI (offline fallback — prefer live fetch, see note above) ───────
  { id: 'gpt-6.2-astra', name: 'GPT-6.2 Astra', provider: 'OpenAI', speed: 'Powerful · flagship' },
  { id: 'gpt-6.2-sol',   name: 'GPT-6.2 Sol',   provider: 'OpenAI', speed: 'Balanced · 1M context' },
  { id: 'gpt-6.1-sol',   name: 'GPT-6.1 Sol',   provider: 'OpenAI', speed: 'Fast · balanced' },
  { id: 'gpt-6.1-terra', name: 'GPT-6.1 Terra', provider: 'OpenAI', speed: 'Powerful · 1M context' },
  { id: 'gpt-6-astra',   name: 'GPT-6 Astra',   provider: 'OpenAI', speed: 'Powerful · previous flagship' },
  { id: 'gpt-6-sol',     name: 'GPT-6 Sol',     provider: 'OpenAI', speed: 'Balanced · fast' },
  { id: 'gpt-5.6-terra', name: 'GPT-5.6 Terra', provider: 'OpenAI', speed: 'Balanced · value' },
  { id: 'gpt-5.6-sol',   name: 'GPT-5.6 Sol',   provider: 'OpenAI', speed: 'Powerful · value' },
  { id: 'gpt-5.5',       name: 'GPT-5.5',       provider: 'OpenAI', speed: 'Fast · cheap' },
  { id: 'gpt-5.4',       name: 'GPT-5.4',       provider: 'OpenAI', speed: 'Fast · cheap' },
  { id: 'gpt-5.4-mini',  name: 'GPT-5.4 mini',  provider: 'OpenAI', speed: 'Fastest · cheap' },
  { id: 'gpt-5.3-codex', name: 'GPT-5.3 Codex', provider: 'OpenAI', speed: 'Coding · fast' },

  // ── Google Gemini (offline fallback — prefer live fetch, see note above) ─
  { id: 'gemini-pro-latest',     name: 'Gemini Pro (latest)', provider: 'Google', speed: 'Powerful · long context' },
  { id: 'gemini-4-neon',         name: 'Gemini 4 Neon',       provider: 'Google', speed: 'Powerful · flagship' },
  { id: 'gemini-4-argon',        name: 'Gemini 4 Argon',      provider: 'Google', speed: 'Balanced · reasoning' },
  { id: 'gemini-4-carbon',       name: 'Gemini 4 Carbon',     provider: 'Google', speed: 'Balanced · fast' },
  { id: 'gemini-4-hydrogen',     name: 'Gemini 4 Hydrogen',   provider: 'Google', speed: 'Fast · cheap' },
  { id: 'gemini-3.8-flash',      name: 'Gemini 3.8 Flash',     provider: 'Google', speed: 'Fast · cheap' },
  { id: 'gemini-3.7-flash',      name: 'Gemini 3.7 Flash',     provider: 'Google', speed: 'Fast' },
  { id: 'gemini-3.6-flash',      name: 'Gemini 3.6 Flash',     provider: 'Google', speed: 'Fast' },
  { id: 'gemini-3.5-flash',      name: 'Gemini 3.5 Flash',     provider: 'Google', speed: 'Fast' },
  { id: 'gemini-3.5-flash-lite', name: 'Gemini 3.5 Flash Lite', provider: 'Google', speed: 'Fastest · cheap' },
  { id: 'gemini-3.1-flash-lite', name: 'Gemini 3.1 Flash Lite', provider: 'Google', speed: 'Fast · cheap' },
  // The 1.5/2.0/2.5 lines are retired for new keys: they are still returned by
  // /models but generateContent answers 404 "no longer available to new users".

  // ── DeepSeek ─────────────────────────────────────────────────────────────
  { id: 'deepseek-flash',             name: 'DeepSeek V4.1 Flash 1214', provider: 'DeepSeek', speed: 'Fast · 1M context · current' },
  { id: 'deepseek-v4.1-flash',        name: 'DeepSeek V4.1 Flash 1214 (alias)', provider: 'DeepSeek', speed: 'Fast · 1M context' },
  { id: 'deepseek-v4-pro',            name: 'DeepSeek V4 Pro',    provider: 'DeepSeek', speed: 'Powerful · 1M context' },
  { id: 'deepseek/deepseek-chat',     name: 'DeepSeek Chat (V3)', provider: 'DeepSeek', speed: 'Powerful · fast' },
  { id: 'deepseek/deepseek-reasoner', name: 'DeepSeek Reasoner (R1)', provider: 'DeepSeek', speed: 'Reasoning · flagship' },
  { id: 'deepseek-v4-flash',          name: 'DeepSeek V4 Flash (legacy route)', provider: 'DeepSeek', speed: 'Legacy · served by V4.1 Flash' },
  { id: 'deepseek-v4-flash-vision-exp', name: 'DeepSeek V4 Flash Vision (exp)', provider: 'DeepSeek', speed: 'Vision · reasoning' },

  // ── Qwen (DashScope Cloud API, PAYG sk- key) ─────────────────────────────
  // Dec 2026 Singapore catalogue: qwen3.7-plus / qwen3.8-flash / qwen3.8-max /
  // qwen4-max still carry the 1M-token new-user free quota; legacy ids
  // (qwen-plus, qwen3-coder-*, …) lost theirs on 2026-10-29 but stay listed
  // for funded PAYG accounts served by the workspace catalog.
  { id: 'qwen/qwen3.8-max',                name: 'Qwen3.8 Max',        provider: 'Qwen', speed: 'Powerful · flagship · free quota' },
  { id: 'qwen/qwen4-max',                  name: 'Qwen4 Max',          provider: 'Qwen', speed: 'Powerful · free quota' },
  { id: 'qwen/qwen3.7-plus',               name: 'Qwen3.7 Plus',       provider: 'Qwen', speed: 'Balanced · free quota' },
  { id: 'qwen/qwen3.8-flash',              name: 'Qwen3.8 Flash',      provider: 'Qwen', speed: 'Fast · free quota' },
  { id: 'qwen/qwen3-coder-plus',           name: 'Qwen3 Coder Plus',   provider: 'Qwen', speed: 'Powerful · code flagship' },
  { id: 'qwen/qwen3-coder-flash',          name: 'Qwen3 Coder Flash',  provider: 'Qwen', speed: 'Fastest · code' },
  { id: 'qwen/qwen3-max',                  name: 'Qwen3 Max',          provider: 'Qwen', speed: 'Reasoning · flagship' },
  { id: 'qwen/qwen3-plus',                 name: 'Qwen3 Plus',         provider: 'Qwen', speed: 'Fast · balanced' },
  { id: 'qwen/qwen-max',                   name: 'Qwen Max',           provider: 'Qwen', speed: 'Powerful · general' },
  { id: 'qwen/qwen-plus',                  name: 'Qwen Plus',          provider: 'Qwen', speed: 'Fast · general' },
  { id: 'qwen/qwen-turbo',                 name: 'Qwen Turbo',         provider: 'Qwen', speed: 'Fastest · cheap' },
  { id: 'qwen/qwen-long',                  name: 'Qwen Long',          provider: 'Qwen', speed: 'Long context · 1M' },
  { id: 'qwen/qwen2.5-coder-32b-instruct', name: 'Qwen 2.5 Coder 32B', provider: 'Qwen', speed: 'Powerful · code' },
  { id: 'qwen/qwen2.5-72b-instruct',       name: 'Qwen 2.5 72B',       provider: 'Qwen', speed: 'Powerful · general' },

  // ── MiniMax ──────────────────────────────────────────────────────────────
  { id: 'minimax/MiniMax-Text-01',   name: 'MiniMax Text-01',    provider: 'MiniMax', speed: 'Powerful · 4M context' },
  { id: 'minimax/MiniMax-M2.5',      name: 'MiniMax M2.5',       provider: 'MiniMax', speed: 'Reasoning · flagship' },
  { id: 'minimax/MiniMax-M2.7',      name: 'MiniMax M2.7',       provider: 'MiniMax', speed: 'Fast · agentic' },
  { id: 'minimax/MiniMax-M3',        name: 'MiniMax M3',         provider: 'MiniMax', speed: 'Powerful · agentic' },
  { id: 'minimax/MiniMax-M2',        name: 'MiniMax M2',         provider: 'MiniMax', speed: 'Fast · high speed' },
  { id: 'minimax/abab6.5s-chat',     name: 'MiniMax Abab 6.5s',  provider: 'MiniMax', speed: 'Fast · chat' },

  // ── Kimi / Moonshot ──────────────────────────────────────────────────────
  // What api.moonshot.ai/v1/models actually returns (checked 2026-09-03). The
  // previous four — kimi-k2-0905-preview and the moonshot-v1-* trio — are all
  // 404 "Not found the model or Permission denied" now, so the picker offered
  // four models that could not be selected and hid the four that work.
  { id: 'kimi/kimi-k3',                     name: 'Kimi K3',                 provider: 'Kimi', speed: 'Powerful · agentic' },
  { id: 'kimi/kimi-k2.7-code',              name: 'Kimi K2.7 Code',          provider: 'Kimi', speed: 'Coding' },
  { id: 'kimi/kimi-k2.7-code-highspeed',    name: 'Kimi K2.7 Code Highspeed', provider: 'Kimi', speed: 'Fast · coding' },
  { id: 'kimi/kimi-k2.6',                   name: 'Kimi K2.6',               provider: 'Kimi', speed: 'Balanced' },

  // ── Groq ─────────────────────────────────────────────────────────────────
  { id: 'groq/llama-3.3-70b-versatile',        name: 'Llama 3.3 70B (Groq)',       provider: 'Groq', speed: 'Ultra-fast · 128k' },
  { id: 'groq/llama-3.1-8b-instant',           name: 'Llama 3.1 8B (Groq)',        provider: 'Groq', speed: 'Instant · 128k' },
  { id: 'groq/deepseek-r1-distill-llama-70b',  name: 'DeepSeek R1 70B (Groq)',     provider: 'Groq', speed: 'Ultra-fast reasoning' },
  { id: 'groq/mixtral-8x7b-32768',             name: 'Mixtral 8x7B (Groq)',        provider: 'Groq', speed: 'Fast · MoE' },

  // ── NVIDIA NIM (catalog verified live 2026-09-29; the previous Nemotron
//    70B / Llama 3.3 / R1 entries 404 "Not found for account" — retired) ──
  { id: 'nvidia/z-ai/glm-5.3-flash',               name: 'GLM 5.3 Flash (NIM)',     provider: 'NVIDIA', speed: 'Fast · free' },
  { id: 'nvidia/z-ai/glm-5.3',                     name: 'GLM 5.3 (NIM)',           provider: 'NVIDIA', speed: 'Powerful · free' },
  { id: 'nvidia/deepseek-ai/deepseek-v4.1-flash',  name: 'DeepSeek V4.1 Flash (NIM)', provider: 'NVIDIA', speed: 'Fast · free' },
  { id: 'nvidia/nemotron-3-ultra-550b-a55b',       name: 'Nemotron 3 Ultra 550B (NIM)', provider: 'NVIDIA', speed: 'Powerful · free' },

  // ── Xiaomi MiMo ─────────────────────────────────────────────────────────
  // 2.6-flash is the current Token Plan default — v2-flash started answering
  // 400 "Not supported model" upstream and was retired from every catalogue.
  { id: 'mimo-v2.6-pro',   name: 'MiMo V2.6 Pro',   provider: 'Xiaomi MiMo', speed: 'Powerful · flagship' },
  { id: 'mimo-v2.6-flash', name: 'MiMo V2.6 Flash', provider: 'Xiaomi MiMo', speed: 'Fast · 1T params' },
  { id: 'mimo-v2.5-pro',   name: 'MiMo V2.5 Pro',   provider: 'Xiaomi MiMo', speed: 'Powerful · 1T params' },
  { id: 'mimo-v2.5',       name: 'MiMo V2.5',       provider: 'Xiaomi MiMo', speed: 'Fast · 310B' },
  { id: 'mimo-v1',         name: 'MiMo V1',         provider: 'Xiaomi MiMo', speed: 'Legacy · pay-as-you-go (sk-) keys only' },

  // ── Zhipu (Z.ai GLM) — use zhipu-coding/<id> to route via the Coding Plan ─
  { id: 'glm-5.2',         name: 'GLM-5.2',         provider: 'Zhipu', speed: 'Powerful · 1M context' },
  { id: 'glm-5.1',         name: 'GLM-5.1',         provider: 'Zhipu', speed: 'Powerful · agentic' },
  { id: 'glm-5',           name: 'GLM-5',           provider: 'Zhipu', speed: 'Powerful · 744B MoE' },

  // ── xAI Grok ────────────────────────────────────────────────────────────
  // The grok-2 line (and grok-beta / grok-vision-beta) is gone from the
  // endpoint; 4.5 → 4.7 are the current generation (checked 2026-11-28).
  { id: 'grok-4.7',   name: 'Grok 4.7',   provider: 'xAI', speed: 'Powerful · flagship' },
  { id: 'grok-4.6',   name: 'Grok 4.6',   provider: 'xAI', speed: 'Powerful · fast' },
  { id: 'grok-4.5',   name: 'Grok 4.5',   provider: 'xAI', speed: 'Balanced · cheap' },

  // ── StepFun ──────────────────────────────────────────────────────────────
  { id: 'stepfun/step-2-16k',   name: 'Step-2 16K',      provider: 'StepFun', speed: 'Powerful · flagship' },
  { id: 'stepfun/step-1-8k',    name: 'Step-1 8K',       provider: 'StepFun', speed: 'Fast · balanced' },
  { id: 'stepfun/step-1-flash', name: 'Step-1 Flash',   provider: 'StepFun', speed: 'Fastest · cheap' },

  // ── Fireworks AI ─────────────────────────────────────────────────────────
  { id: 'fireworks/accounts/fireworks/models/deepseek-r1', name: 'DeepSeek R1 (Fireworks)', provider: 'Fireworks AI', speed: 'Reasoning · fast' },
  { id: 'fireworks/accounts/fireworks/models/deepseek-v3', name: 'DeepSeek V3 (Fireworks)', provider: 'Fireworks AI', speed: 'Powerful · fast' },
  { id: 'fireworks/accounts/fireworks/models/llama-v3p3-70b-instruct', name: 'Llama 3.3 70B (Fireworks)', provider: 'Fireworks AI', speed: 'Balanced · 128k' },

  // ── FPT Cloud AI ─────────────────────────────────────────────────────────
  { id: 'fpt/DeepSeek-V4-Flash', name: 'DeepSeek V4 Flash (FPT)', provider: 'FPT Cloud AI', speed: 'Fast · marketplace' },
  { id: 'fpt/GLM-5.2', name: 'GLM-5.2 (FPT)', provider: 'FPT Cloud AI', speed: 'Powerful · marketplace' },

  // ── Cloudflare Workers AI ────────────────────────────────────────────────
  { id: 'ovhcloud/gpt-oss-120b', name: 'GPT OSS 120B (OVHcloud)', provider: 'OVHcloud AI Endpoints', speed: 'Flagship' },
  { id: 'ovhcloud/gpt-oss-20b', name: 'GPT OSS 20B (OVHcloud)', provider: 'OVHcloud AI Endpoints', speed: 'Fast' },
  { id: 'cloudflare/@cf/meta/llama-3.3-70b-instruct-fp8-fast', name: 'Llama 3.3 70B (Cloudflare)', provider: 'Cloudflare Workers AI', speed: 'Fast · Workers AI' },

  // ── BytePlus ModelArk ────────────────────────────────────────────────────
  // Ark pins a dated build per id; the GA build is the stable one to default to.
  { id: 'byteplus/deepseek-v4-flash-ga-260731', name: 'DeepSeek V4 Flash GA', provider: 'BytePlus ModelArk', speed: 'Fast · GA build' },
  { id: 'byteplus/deepseek-v4-pro-ga-260813', name: 'DeepSeek V4 Pro GA', provider: 'BytePlus ModelArk', speed: 'Powerful · GA build' },

  // ── Upstage ──────────────────────────────────────────────────────────────
  { id: 'upstage/solar-pro',  name: 'Solar Pro',        provider: 'Upstage', speed: 'Powerful · 64k' },
  { id: 'upstage/solar-mini', name: 'Solar Mini',       provider: 'Upstage', speed: 'Fast · cheap' },

  // ── Arcee AI ─────────────────────────────────────────────────────────────
  { id: 'arcee/trinity-large-preview', name: 'Trinity Large Preview', provider: 'Arcee AI', speed: 'Powerful · agentic' },
  { id: 'arcee/arcee-spark',           name: 'Arcee Spark',           provider: 'Arcee AI', speed: 'Fast · compact' },

  // ── Tencent TokenHub ─────────────────────────────────────────────────────
  { id: 'tencent/hunyuan-large',    name: 'Hunyuan Large',    provider: 'Tencent TokenHub', speed: 'Powerful · MoE' },
  { id: 'tencent/hunyuan-standard', name: 'Hunyuan Standard', provider: 'Tencent TokenHub', speed: 'Balanced · 32k' },

  // ── Inception (Mercury diffusion LLMs) ───────────────────────────────────
  { id: 'inception/mercury-3',   name: 'Mercury 3',   provider: 'Inception', speed: 'Diffusion · 1M ctx · ~1000 tok/s' },
  { id: 'inception/mercury-2.5', name: 'Mercury 2.5', provider: 'Inception', speed: 'Diffusion · 260k ctx' },
  { id: 'inception/mercury-2',   name: 'Mercury 2',   provider: 'Inception', speed: 'Diffusion · 128k ctx' },

  // ── GMI Cloud ────────────────────────────────────────────────────────────
  { id: 'gmi/deepseek-ai/deepseek-r1', name: 'DeepSeek R1 (GMI)', provider: 'GMI Cloud', speed: 'Reasoning · direct' },
  { id: 'gmi/deepseek-ai/deepseek-v3', name: 'DeepSeek V3 (GMI)', provider: 'GMI Cloud', speed: 'Powerful · direct' },

  // ── Kilo Code ────────────────────────────────────────────────────────────
  { id: 'kilocode/auto', name: 'Kilo Auto', provider: 'Kilo Code', speed: 'Auto-routed' },

  // ── Alibaba Cloud Coding Plan (sk-sp- plan key, coding-intl endpoint) ────
  // Exact Intl Coding Plan model IDs (Dec 2026); Token Plan keys use the
  // same ids at the token-plan endpoint via ALIBABA_BASE_URL.
  { id: 'alibaba/qwen3.7-plus', name: 'Qwen3.7 Plus (Alibaba Plan)', provider: 'Alibaba', speed: 'Powerful · Coding Tier' },
  { id: 'alibaba/qwen3.6-plus', name: 'Qwen3.6 Plus (Alibaba Plan)', provider: 'Alibaba', speed: 'Balanced · Coding Tier' },
  { id: 'alibaba/qwen3.5-plus', name: 'Qwen3.5 Plus (Alibaba Plan)', provider: 'Alibaba', speed: 'Fast · Coding Tier' },
  { id: 'alibaba/kimi-k2.5',    name: 'Kimi K2.5 (Alibaba Plan)',     provider: 'Alibaba', speed: 'Agentic · Coding Tier' },
  { id: 'alibaba/glm-5',       name: 'GLM-5 (Alibaba Plan)',         provider: 'Alibaba', speed: 'Reasoning · Coding Tier' },
  { id: 'alibaba/MiniMax-M2.5', name: 'MiniMax M2.5 (Alibaba Plan)',  provider: 'Alibaba', speed: 'Code · Coding Tier' },

  // ── Qwen Code subscription (chat.qwen.ai Plus/Pro via Qwen Code OAuth) ───
  { id: 'qwen-oauth/qwen3.8-max',      name: 'Qwen3.8 Max (subscription)',      provider: 'Qwen Code (Subscription)', speed: 'Powerful · 1M' },
  { id: 'qwen-oauth/qwen3.8-flash',    name: 'Qwen3.8 Flash (subscription)',    provider: 'Qwen Code (Subscription)', speed: 'Fast · 1M' },
  { id: 'qwen-oauth/qwen4-max',        name: 'Qwen4 Max (subscription)',        provider: 'Qwen Code (Subscription)', speed: 'Powerful · 1M' },
  { id: 'qwen-oauth/qwen3-coder-plus', name: 'Qwen3 Coder Plus (subscription)', provider: 'Qwen Code (Subscription)', speed: 'Code · 128k' },
  { id: 'qwen-oauth/qwen3-max',        name: 'Qwen3 Max (subscription)',        provider: 'Qwen Code (Subscription)', speed: 'Reasoning · 128k' },

  // ── OpenCode Zen (Free & paid tiers; live-fetched from /zen/v1/models) ──
  { id: 'opencode/big-pickle',                     name: 'Big Pickle (free)',                    provider: 'OpenCode Zen', speed: 'Powerful · free' },
  { id: 'opencode/deepseek-v4.1-flash-free',       name: 'DeepSeek V4.1 Flash 1214 (free)',      provider: 'OpenCode Zen', speed: 'Fast · free' },
  { id: 'opencode/mimo-v2.6-flash-free',           name: 'MiMo V2.6 Flash (free)',               provider: 'OpenCode Zen', speed: 'Fast · free' },
  { id: 'opencode/flint-v1.1-free',                name: 'Flint 1.1 (free)',                     provider: 'OpenCode Zen', speed: 'Free' },
  { id: 'opencode/hy4-flash-free',                 name: 'HY4 Flash (free)',                     provider: 'OpenCode Zen', speed: 'Fast · free' },
  { id: 'opencode/iceman-free',                    name: 'Iceman (free)',                        provider: 'OpenCode Zen', speed: 'Free' },
  { id: 'opencode/muse-ember-1.1-free',            name: 'Muse Ember 1.1 (free)',                provider: 'OpenCode Zen', speed: 'Free' },
  { id: 'opencode/subq-savant-1.4-free',           name: 'SubQ Savant 1.4 (free)',               provider: 'OpenCode Zen', speed: 'Free · long context' },
  { id: 'opencode/deepseek-v4.1-flash',            name: 'DeepSeek V4.1 Flash 1214',             provider: 'OpenCode Zen', speed: 'Fast · 1M' },
  { id: 'opencode/deepseek-v4.1-flash-fast',       name: 'DeepSeek V4.1 Flash 1214 Fast',        provider: 'OpenCode Zen', speed: 'Fast · 1M' },
  { id: 'opencode/deepseek-v4.1-flash-ultra-fast', name: 'DeepSeek V4.1 Flash 1214 Ultra Fast',  provider: 'OpenCode Zen', speed: 'Fastest · 1M' },
  { id: 'opencode/deepseek-v4-pro',                name: 'DeepSeek V4 Pro',                      provider: 'OpenCode Zen', speed: 'Powerful · 1M' },
  { id: 'opencode/claude-sonnet-5-5',              name: 'Claude Sonnet 5.5',                    provider: 'OpenCode Zen', speed: 'Powerful · 1M' },
  { id: 'opencode/claude-haiku-5-5',               name: 'Claude Haiku 5.5',                     provider: 'OpenCode Zen', speed: 'Fast · 1M' },
  { id: 'opencode/gpt-5.6-luna',                   name: 'GPT-5.6 Luna',                         provider: 'OpenCode Zen', speed: 'Powerful' },
  { id: 'opencode/gpt-6-luna',                     name: 'GPT-6 Luna',                           provider: 'OpenCode Zen', speed: 'Powerful' },
  { id: 'opencode/kimi-k3.1-pro',                  name: 'Kimi K3.1 Pro',                        provider: 'OpenCode Zen', speed: 'Powerful · long context' },
  { id: 'opencode/glm-5.3',                        name: 'GLM-5.3',                               provider: 'OpenCode Zen', speed: 'Powerful · 1M' },
  { id: 'opencode/qwen3.8-max',                    name: 'Qwen3.8 Max',                          provider: 'OpenCode Zen', speed: 'Powerful' },
  { id: 'opencode/minimax-m3',                     name: 'MiniMax M3',                           provider: 'OpenCode Zen', speed: 'Agentic' },
  { id: 'opencode/muse-ember-1.1',                 name: 'Muse Ember 1.1',                       provider: 'OpenCode Zen', speed: 'Balanced' },

  // ── OpenCode Go (live-fetched from /zen/go/v1/models; curated fallback) ──
  { id: 'go-anthropic/deepseek-v4.1-flash',      name: 'DeepSeek V4.1 Flash 1214 (Go)',      provider: 'OpenCode Go', speed: 'Fast · 1M · agentic' },
  { id: 'go-anthropic/deepseek-v4.1-flash-fast', name: 'DeepSeek V4.1 Flash 1214 Fast (Go)', provider: 'OpenCode Go', speed: 'Faster · 1M' },
  { id: 'go-anthropic/deepseek-v4-pro',          name: 'DeepSeek V4 Pro (Go)',               provider: 'OpenCode Go', speed: 'Powerful · 1M' },
  { id: 'go-anthropic/claude-haiku-5-5',         name: 'Claude Haiku 5.5 (Go)',              provider: 'OpenCode Go', speed: 'Fast · 1M' },
  { id: 'go-anthropic/glm-5.4',                  name: 'GLM-5.4 (Go)',                       provider: 'OpenCode Go', speed: 'Powerful · coding' },
  { id: 'go-anthropic/glm-5.3',                  name: 'GLM-5.3 (Go)',                       provider: 'OpenCode Go', speed: 'Balanced · coding' },
  { id: 'go-anthropic/glm-5.3-fast',             name: 'GLM-5.3 Fast (Go)',                  provider: 'OpenCode Go', speed: 'Fast · coding' },
  { id: 'go-anthropic/glm-5.3-flash',            name: 'GLM-5.3 Flash (Go)',                 provider: 'OpenCode Go', speed: 'Fast' },
  { id: 'go-anthropic/grok-4.7',                 name: 'Grok 4.7 (Go)',                      provider: 'OpenCode Go', speed: 'Powerful' },
  { id: 'go-anthropic/gpt-5.6-luna',             name: 'GPT-5.6 Luna (Go)',                  provider: 'OpenCode Go', speed: 'Balanced' },
  { id: 'go-anthropic/gpt-6-luna',               name: 'GPT-6 Luna (Go)',                    provider: 'OpenCode Go', speed: 'Powerful' },
  { id: 'go-anthropic/kimi-k3.1-pro',            name: 'Kimi K3.1 Pro (Go)',                 provider: 'OpenCode Go', speed: 'Powerful · long context' },
  { id: 'go-anthropic/kimi-k3.1-pro-fast',       name: 'Kimi K3.1 Pro Fast (Go)',            provider: 'OpenCode Go', speed: 'Fast · long context' },
  { id: 'go-anthropic/kimi-k3',                  name: 'Kimi K3 (Go)',                       provider: 'OpenCode Go', speed: 'Balanced' },
  { id: 'go-anthropic/mimo-v2.6-pro',            name: 'MiMo V2.6 Pro (Go)',                 provider: 'OpenCode Go', speed: 'Powerful' },
  { id: 'go-anthropic/mimo-v2.6-flash',          name: 'MiMo V2.6 Flash (Go)',               provider: 'OpenCode Go', speed: 'Fast' },
  { id: 'go-anthropic/minimax-m4',               name: 'MiniMax M4 (Go)',                    provider: 'OpenCode Go', speed: 'Powerful · agentic' },
  { id: 'go-anthropic/minimax-m3',               name: 'MiniMax M3 (Go)',                    provider: 'OpenCode Go', speed: 'Agentic' },
  { id: 'go-anthropic/minimax-m3.1-flash',       name: 'MiniMax M3.1 Flash (Go)',            provider: 'OpenCode Go', speed: 'Fast' },
  { id: 'go-anthropic/qwen4-max',                name: 'Qwen4 Max (Go)',                     provider: 'OpenCode Go', speed: 'Flagship' },
  { id: 'go-anthropic/qwen3.8-max',              name: 'Qwen3.8 Max (Go)',                   provider: 'OpenCode Go', speed: 'Powerful' },
  { id: 'go-anthropic/qwen3.8-flash',            name: 'Qwen3.8 Flash (Go)',                 provider: 'OpenCode Go', speed: 'Fast' },
  { id: 'go-anthropic/qwen3.7-plus',             name: 'Qwen3.7 Plus (Go)',                  provider: 'OpenCode Go', speed: 'Balanced' },
  { id: 'go-anthropic/gemini-4-argon',           name: 'Gemini 4 Argon (Go)',                provider: 'OpenCode Go', speed: 'Powerful' },
  { id: 'go-anthropic/hy4',                      name: 'HY4 (Go)',                           provider: 'OpenCode Go', speed: 'Balanced' },
  { id: 'go-anthropic/hy4-flash',                name: 'HY4 Flash (Go)',                     provider: 'OpenCode Go', speed: 'Fast' },
  { id: 'go-anthropic/longcat-2.5',              name: 'LongCat 2.5 (Go)',                   provider: 'OpenCode Go', speed: 'Balanced' },
  { id: 'go-anthropic/step-5',                   name: 'Step 5 (Go)',                        provider: 'OpenCode Go', speed: 'Balanced' },
  { id: 'go-anthropic/muse-ember-1.1',           name: 'Muse Ember 1.1 (Go)',                provider: 'OpenCode Go', speed: 'Balanced' },
  { id: 'go-anthropic/jev-1.14',                 name: 'Jev 1.14 (Go)',                      provider: 'OpenCode Go', speed: 'Balanced' },
  { id: 'go-anthropic/jev-1.16',                 name: 'Jev 1.16 (Go)',                      provider: 'OpenCode Go', speed: 'Balanced' },
  { id: 'go-anthropic/beam-contributor',         name: 'Beam Contributor (Go free)',         provider: 'OpenCode Go', speed: 'Free · contributor' },
  { id: 'go-anthropic/iceman-contributor-free',  name: 'Iceman Contributor (free)',          provider: 'OpenCode Go', speed: 'Free · contributor' },
  { id: 'go-anthropic/subq-savant-1.4-free',     name: 'SubQ Savant 1.4 (Go free)',          provider: 'OpenCode Go', speed: 'Free · long context' },

  // ── OpenRouter (offline fallback — prefer live fetch, see note above) ────
  // Every id below is one openrouter.ai/api/v1/models returned on 2026-11-28;
  // the previous set (claude-3.5-sonnet, gpt-4o, gemini-2.0-flash-exp,
  // llama-3.1-405b, mistral-large-latest, deepseek-r1) had all been retired
  // from that endpoint, so the fallback listed nothing selectable.
  { id: 'openrouter/anthropic/claude-opus-5.5',   name: 'Claude Opus 5.5 (OR)',   provider: 'OpenRouter', speed: 'Powerful · flagship' },
  { id: 'openrouter/anthropic/claude-sonnet-5.5', name: 'Claude Sonnet 5.5 (OR)', provider: 'OpenRouter', speed: 'Balanced · workhorse' },
  { id: 'openrouter/anthropic/claude-haiku-5.5',  name: 'Claude Haiku 5.5 (OR)',  provider: 'OpenRouter', speed: 'Fastest · cheap' },
  { id: 'openrouter/anthropic/claude-fable-5.2',  name: 'Claude Fable 5.2 (OR)',  provider: 'OpenRouter', speed: 'Powerful · 1M context' },
  { id: 'openrouter/anthropic/claude-opus-5',     name: 'Claude Opus 5 (OR)',     provider: 'OpenRouter', speed: 'Powerful' },
  { id: 'openrouter/anthropic/claude-sonnet-5',   name: 'Claude Sonnet 5 (OR)',   provider: 'OpenRouter', speed: 'Fast · balanced' },
  { id: 'openrouter/openai/gpt-6.2-astra',        name: 'GPT-6.2 Astra (OR)',     provider: 'OpenRouter', speed: 'Powerful · flagship' },
  { id: 'openrouter/openai/gpt-6.2-sol',          name: 'GPT-6.2 Sol (OR)',       provider: 'OpenRouter', speed: 'Balanced · 1M context' },
  { id: 'openrouter/openai/gpt-5.6-terra',        name: 'GPT-5.6 Terra (OR)',     provider: 'OpenRouter', speed: 'Balanced · value' },
  { id: 'openrouter/openai/gpt-5.4',              name: 'GPT-5.4 (OR)',           provider: 'OpenRouter', speed: 'Fast · cheap' },
  { id: 'openrouter/openai/gpt-5.1-codex',        name: 'GPT-5.1 Codex (OR)',     provider: 'OpenRouter', speed: 'Coding · fast' },
  { id: 'openrouter/x-ai/grok-4.7',               name: 'Grok 4.7 (OR)',          provider: 'OpenRouter', speed: 'Powerful · flagship' },
  { id: 'openrouter/x-ai/grok-4.6',               name: 'Grok 4.6 (OR)',          provider: 'OpenRouter', speed: 'Powerful · fast' },
  { id: 'openrouter/x-ai/grok-4.5',               name: 'Grok 4.5 (OR)',          provider: 'OpenRouter', speed: 'Balanced · cheap' },
  { id: 'openrouter/google/gemini-3.8-flash',     name: 'Gemini 3.8 Flash (OR)',  provider: 'OpenRouter', speed: 'Fast · cheap' },
  { id: 'openrouter/google/gemini-4-neon',        name: 'Gemini 4 Neon (OR)',     provider: 'OpenRouter', speed: 'Powerful · flagship' },
  { id: 'openrouter/google/gemini-4-argon',        name: 'Gemini 4 Argon (OR)',    provider: 'OpenRouter', speed: 'Balanced · reasoning' },
  { id: 'openrouter/google/gemma-4-31b-it',       name: 'Gemma 4 31B (OR)',       provider: 'OpenRouter', speed: 'Open · fast' },
  { id: 'openrouter/deepseek/deepseek-v4.1-flash-1214', name: 'DeepSeek V4.1 Flash 1214 (OR)', provider: 'OpenRouter', speed: 'Fast · open · 1M' },
  { id: 'openrouter/deepseek/deepseek-v4.1-flash',      name: 'DeepSeek V4.1 Flash (OR)',      provider: 'OpenRouter', speed: 'Fast · open · 1M' },
  { id: 'openrouter/deepseek/deepseek-v4-pro',    name: 'DeepSeek V4 Pro (OR)',   provider: 'OpenRouter', speed: 'Powerful · open' },
  { id: 'openrouter/deepseek/deepseek-v4-flash',  name: 'DeepSeek V4 Flash (OR)', provider: 'OpenRouter', speed: 'Fast · open · 1M' },
  // -- NexRouter (OpenAI-compatible aggregator) --
  { id: 'nexrouter/claude-fable-5-2', name: 'Claude Fable 5.2 (NR)', provider: 'NexRouter', speed: 'Powerful · 1M context' },
  { id: 'nexrouter/claude-fable-5-1', name: 'Claude Fable 5.1 (NR)', provider: 'NexRouter', speed: 'Powerful · flagship' },
  { id: 'nexrouter/claude-fable-5',   name: 'Claude Fable 5 (NR)',   provider: 'NexRouter', speed: 'Powerful · flagship' },

  { id: 'openrouter/deepseek/deepseek-chat',      name: 'DeepSeek V3 (OR)',       provider: 'OpenRouter', speed: 'Open · strong' },
  { id: 'openrouter/meta-llama/llama-4-maverick', name: 'Llama 4 Maverick (OR)',  provider: 'OpenRouter', speed: 'Open · multimodal' },
  { id: 'openrouter/meta-llama/llama-3.3-70b-instruct', name: 'Llama 3.3 70B (OR)', provider: 'OpenRouter', speed: 'Open · fast' },
  { id: 'openrouter/qwen/qwen3-coder-next',       name: 'Qwen3 Coder Next (OR)',  provider: 'OpenRouter', speed: 'Open · code' },
  { id: 'openrouter/qwen/qwen3-coder-flash',      name: 'Qwen3 Coder Flash (OR)', provider: 'OpenRouter', speed: 'Open · fast code' },
  { id: 'openrouter/mistralai/mistral-large-4-0', name: 'Mistral Large 4.0 (OR)', provider: 'OpenRouter', speed: 'Open · powerful' },

  // ── Cerebras (Free Wafer-Scale; live /models checked 2026-12-22) ────────
  { id: 'cerebras/gpt-oss-120b',      name: 'GPT OSS 120B (Cerebras)',      provider: 'Cerebras', speed: 'Powerful · free' },
  { id: 'cerebras/inkling-2-small',    name: 'Inkling 2 Small (Cerebras)',   provider: 'Cerebras', speed: 'Fast · free' },
  { id: 'cerebras/qwen-3.8-27b',       name: 'Qwen3.8 27B (Cerebras)',       provider: 'Cerebras', speed: 'Fast · free' },

  // ── SambaNova Cloud (Free Tier) ──────────────────────────────────────────
  { id: 'sambanova/Meta-Llama-3.3-70B-Instruct',      name: 'Llama 3.3 70B (SambaNova free)', provider: 'SambaNova', speed: 'Ultra-fast · free' },
  { id: 'sambanova/DeepSeek-R1-Distill-Llama-70B',    name: 'DeepSeek R1 70B (SambaNova free)', provider: 'SambaNova', speed: 'Reasoning · free' },
  { id: 'sambanova/Meta-Llama-3.1-405B-Instruct',     name: 'Llama 3.1 405B (SambaNova free)', provider: 'SambaNova', speed: 'Powerful · free' },

  // ── Nebius AI Studio ─────────────────────────────────────────────────────
  { id: 'nebius/Meta-Llama-3.3-70B-Instruct',      name: 'Llama 3.3 70B (Nebius)', provider: 'Nebius', speed: 'Fast · free tier' },
  { id: 'nebius/Meta-Llama-3.1-405B-Instruct',     name: 'Llama 3.1 405B (Nebius)', provider: 'Nebius', speed: 'Powerful · free tier' },
  { id: 'nebius/DeepSeek-R1',                      name: 'DeepSeek R1 (Nebius)',   provider: 'Nebius', speed: 'Reasoning · free tier' },
  { id: 'nebius/DeepSeek-R1-Distill-Llama-70B',    name: 'DeepSeek R1 70B (Nebius)', provider: 'Nebius', speed: 'Reasoning · fast' },
  { id: 'nebius/Qwen2.5-Coder-32B-Instruct',       name: 'Qwen 2.5 Coder 32B (Nebius)', provider: 'Nebius', speed: 'Code · 32k' },
  // ── Meta AI (Llama API) ──────────────────────────────────────────────────
  { id: 'meta/Llama-4-Maverick-17B-128E-Instruct-FP8', name: 'Llama 4 Maverick (Meta AI)', provider: 'Meta AI', speed: 'Flagship · MoE' },
  { id: 'meta/Llama-4-Scout-17B-16E-Instruct-FP8',     name: 'Llama 4 Scout (Meta AI)',    provider: 'Meta AI', speed: 'Fast · long context' },
  { id: 'meta/Llama-3.3-70B-Instruct',                 name: 'Llama 3.3 70B (Meta AI)',    provider: 'Meta AI', speed: 'Fast · 128k' },

  // ── Mistral AI ───────────────────────────────────────────────────────────
  { id: 'mistral/codestral-latest',                   name: 'Codestral Latest',     provider: 'Mistral AI', speed: 'Code · fast' },
  { id: 'mistral/mistral-large-latest',               name: 'Mistral Large Latest', provider: 'Mistral AI', speed: 'Powerful · flagship' },
  { id: 'mistral/mistral-small-latest',               name: 'Mistral Small Latest', provider: 'Mistral AI', speed: 'Fast · cheap' },
  { id: 'mistral/open-mistral-nemo',                  name: 'Mistral Nemo',         provider: 'Mistral AI', speed: 'Fast · compact' },

  // ── Together AI ──────────────────────────────────────────────────────────
  { id: 'together/meta-llama/Llama-3.3-70B-Instruct-Turbo', name: 'Llama 3.3 70B Turbo (Together)', provider: 'Together AI', speed: 'Fast · 128k' },
  { id: 'together/deepseek-ai/DeepSeek-R1',                 name: 'DeepSeek R1 (Together)',         provider: 'Together AI', speed: 'Reasoning · fast' },
  { id: 'together/Qwen/Qwen2.5-Coder-32B-Instruct',         name: 'Qwen 2.5 Coder 32B (Together)',  provider: 'Together AI', speed: 'Code · 32k' },

  // ── Cohere ───────────────────────────────────────────────────────────────
  { id: 'cohere/command-r-plus-08-2024',              name: 'Command R+ 08-2024',   provider: 'Cohere', speed: 'Powerful · 128k' },
  { id: 'cohere/command-r-08-2024',                   name: 'Command R 08-2024',    provider: 'Cohere', speed: 'Fast · 128k' },

  // ── Hugging Face ─────────────────────────────────────────────────────────
  { id: 'huggingface/meta-llama/Llama-3.3-70B-Instruct', name: 'Llama 3.3 70B (HF)', provider: 'Hugging Face', speed: 'Open · 128k' },
  { id: 'huggingface/deepseek-ai/DeepSeek-R1',          name: 'DeepSeek R1 (HF)',    provider: 'Hugging Face', speed: 'Reasoning · open' },
  { id: 'huggingface/Qwen/Qwen2.5-Coder-32B-Instruct',  name: 'Qwen 2.5 Coder 32B (HF)', provider: 'Hugging Face', speed: 'Code · open' },

  // ── Ollama (local) ──────────────────────────────────────────────────────
  { id: 'ollama/llama3.2',           name: 'Llama 3.2 (local)',     provider: 'Ollama', speed: 'Local · small' },
  { id: 'ollama/llama3.1',           name: 'Llama 3.1 (local)',     provider: 'Ollama', speed: 'Local · 8B-70B' },
  { id: 'ollama/llama3.3',           name: 'Llama 3.3 (local)',     provider: 'Ollama', speed: 'Local · 70B' },
  { id: 'ollama/qwen2.5',            name: 'Qwen 2.5 (local)',      provider: 'Ollama', speed: 'Local · multilingual' },
  { id: 'ollama/qwen2.5-coder',      name: 'Qwen 2.5 Coder (local)', provider: 'Ollama', speed: 'Local · code' },
  { id: 'ollama/codellama',          name: 'Code Llama (local)',   provider: 'Ollama', speed: 'Local · code' },
  { id: 'ollama/mistral',            name: 'Mistral (local)',      provider: 'Ollama', speed: 'Local · 7B' },
  { id: 'ollama/mistral-nemo',       name: 'Mistral Nemo (local)', provider: 'Ollama', speed: 'Local · 12B' },
  { id: 'ollama/mixtral',            name: 'Mixtral (local)',      provider: 'Ollama', speed: 'Local · MoE' },
  { id: 'ollama/phi3',               name: 'Phi-3 (local)',        provider: 'Ollama', speed: 'Local · tiny' },
  { id: 'ollama/gemma2',             name: 'Gemma 2 (local)',      provider: 'Ollama', speed: 'Local · Google' },
  { id: 'ollama/deepseek-coder-v2',  name: 'DeepSeek Coder V2 (local)', provider: 'Ollama', speed: 'Local · code' },
  { id: 'ollama/command-r',          name: 'Command-R (local)',    provider: 'Ollama', speed: 'Local · Cohere' },

  // ── LM Studio / local OpenAI-compatible ────────────────────────────────
  { id: 'local/qwen2.5-coder-32b-instruct',  name: 'Qwen 2.5 Coder 32B (local)', provider: 'Local', speed: 'Local · code' },
  { id: 'local/llama-3.3-70b-instruct',      name: 'Llama 3.3 70B (local)',      provider: 'Local', speed: 'Local · strong' },
  { id: 'local/mistral-large',               name: 'Mistral Large (local)',      provider: 'Local', speed: 'Local · powerful' },
];

const LIVE_PREFERRED_PROVIDERS = new Set([
  'Anthropic', 'OpenAI', 'Google', 'OpenRouter', 'DeepSeek', 'Qwen', 'MiniMax',
  'Kimi', 'Groq', 'NVIDIA', 'StepFun', 'Fireworks AI', 'FPT Cloud AI', 'BytePlus ModelArk', 'Upstage',
  'Arcee AI', 'Tencent TokenHub', 'Inception', 'GMI Cloud', 'Kilo Code', 'Alibaba', 'Hugging Face',
  'Xiaomi MiMo', 'Zhipu', 'Cerebras', 'SambaNova', 'Mistral AI', 'Together AI', 'Cohere',
  'OpenCode Zen', 'OpenCode Go',
]);

/**
 * Get all available models — live-fetched (OpenAI/Google/OpenRouter, when
 * an API key is configured and refreshLiveModels() has run) + static
 * KNOWN_MODELS fallback + custom providers from .aura.json.
 *
 * When a live list exists for a provider, its static KNOWN_MODELS entries
 * are dropped entirely rather than merged — the static list can contain
 * retired model IDs (see the note on KNOWN_MODELS above), and a partial
 * merge would leave dead entries mixed in with real ones with no way to
 * tell them apart in the picker.
 */
export function getAllModels(): { id: string; name: string; provider: string; speed: string }[] {
  const live = getLiveModels();
  const liveProviders = new Set(live.map((m) => m.provider));

  const staticFallback = KNOWN_MODELS.filter((m) => {
    if (LIVE_PREFERRED_PROVIDERS.has(m.provider) && liveProviders.has(m.provider)) {
      return false;
    }
    return true;
  });

  const all = [...staticFallback, ...live];
  for (const def of customProviders) {
    if (def.models) {
      for (const m of def.models) {
        // Avoid duplicates
        if (!all.some(x => x.id === m.id)) {
          all.push({
            id: m.id,
            name: m.name ?? m.id,
            provider: def.name,
            speed: m.speed ?? 'Custom',
          });
        }
      }
    }
  }
  return all;
}

/**
 * Check if Ollama is reachable at the given base URL.
 * Returns true if the server responds, false otherwise.
 */
export async function checkOllamaHealth(baseUrl: string = 'http://localhost:11434'): Promise<boolean> {
  return new Promise(resolve => {
    const req = http.get(`${baseUrl}/api/tags`, { timeout: 3000 }, res => {
      resolve(res.statusCode === 200);
      res.resume();
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

function hasApiKey(...names: string[]): boolean {
  return names.some(n => !!getApiKey(n));
}

/**
 * Synchronous reachability probe for a local model server (Ollama / LM Studio).
 *
 * isModelConfigured() is called synchronously from the Telegram /models listing
 * and the model picker, so the async checkOllamaHealth() cannot be used there.
 * A short curl against the base URL is enough to tell "no server on this
 * machine" apart from "server up, model switchable", and it never throws: any
 * failure (no curl, no server, timeout) simply means not configured.
 */
/**
 * Providers that only exist on a model server running on THIS machine. They are
 * never a matter of stored API keys, so they stay out of the "models you have
 * keys for" listings and their group headers.
 */
export const LOCAL_ONLY_PROVIDERS = ['Ollama', 'Local'];

function isLocalServerUp(baseUrl: string): boolean {
  try {
    execFileSync('curl', ['-sf', '--max-time', '2', '-o', '/dev/null', baseUrl], {
      stdio: 'ignore',
      timeout: 3000,
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * True when this model can be called with credentials available in env / saved wizard config.
 * Used to keep competence-based model selection from routing to providers without keys.
 * (Reinstated: the original was lost in the backup-restore commit 6e5481a5.)
 */
export function isModelConfigured(modelId: string): boolean {
  const model = modelId.toLowerCase();
  const savedCfg = loadProviderConfig();

  for (const def of customProviders) {
    const matched = def.prefixes.some(p => model.startsWith(p.toLowerCase()));
    if (matched) {
      if (def.apiKey?.trim()) return true;
      if (def.apiKeyEnv && hasApiKey(def.apiKeyEnv)) return true;
      return false;
    }
  }

  // Saved config exact match
  if (savedCfg?.apiKey && (savedCfg.model === modelId || savedCfg.model.toLowerCase() === model)) return true;

  // Local models need no API key — but they DO need a running server. Reporting
  // them as configured whenever the id merely has the right prefix made
  // /models advertise ~19 ollama/* + lmstudio/* entries that always fail, and
  // /model <one of those> would accept the switch and then error on first use.
  // Probe the endpoint instead; a down server is not a configured model.
  if (model.startsWith('ollama/') || model.startsWith('ollama:')) {
    return isLocalServerUp(localBaseUrl('OLLAMA_BASE_URL', 'http://localhost:11434/v1').replace(/\/v1$/, ''));
  }
  if (model.startsWith('local/') || model.startsWith('lmstudio/') || model.startsWith('local-profile/')) {
    return isLocalServerUp(localBaseUrl('LMSTUDIO_BASE_URL', 'http://localhost:1234/v1').replace(/\/v1$/, ''));
  }

  // Check model-specific API key env var
  const envVar = apiKeyEnvVarForModel(modelId);
  if (envVar && hasApiKey(envVar)) return true;

  // A stored OAuth login is a credential too: no env var names it, but the
  // family can still be called (Codex/ChatGPT, Claude Code's key, Nous Portal).
  const descriptor = descriptorFor(model);
  if (descriptor?.loginAuth && hasLoginFor(descriptor.family)) return true;

  // Additional aliases / fallbacks
  if (model.startsWith('gemini-') || model.startsWith('gemini/')) {
    if (hasApiKey('GOOGLE_API_KEY', 'GEMINI_API_KEY')) return true;
  }
  if (model.startsWith('qwen/')) {
    if (hasApiKey('DASHSCOPE_API_KEY', 'QWEN_API_KEY')) return true;
  }
  if (model.startsWith('kimi/')) {
    if (hasApiKey('MOONSHOT_API_KEY', 'KIMI_API_KEY')) return true;
  }
  if (model.startsWith('huggingface/')) {
    if (hasApiKey('HUGGINGFACE_API_KEY', 'HF_TOKEN')) return true;
  }
  if (model.startsWith('xiaomi/') || model.startsWith('mimo-') || model.startsWith('mimo/')) {
    if (hasApiKey('XIAOMI_API_KEY') || (savedCfg?.apiKey && savedCfg.model === modelId)) return true;
  }
  if (model === 'deepseek-v4-flash' || model.startsWith('deepseek-')) {
    if (hasApiKey('DEEPSEEK_API_KEY') || (savedCfg?.apiKey && savedCfg.model === modelId)) return true;
  }

  return false;
}
