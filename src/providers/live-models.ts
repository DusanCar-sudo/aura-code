import { getApiKey } from '../util/env.js';

export interface ModelEntry {
  id: string;
  name: string;
  provider: string;
  speed: string;
}

let liveModelsCache: ModelEntry[] = [];

/**
 * Synchronous accessor for whatever refreshLiveModels() last fetched.
 * Empty array until the first refresh completes — getAllModels() in
 * factory.ts falls back to the static KNOWN_MODELS list in that case.
 */
export function getLiveModels(): ModelEntry[] {
  return liveModelsCache;
}

const FETCH_TIMEOUT_MS = 8_000;

async function fetchAnthropicModels(): Promise<ModelEntry[]> {
  const apiKey = getApiKey('ANTHROPIC_API_KEY');
  if (!apiKey) return [];
  try {
    const results: ModelEntry[] = [];
    let afterId: string | undefined;

    // Anthropic's /v1/models is paginated (has_more / last_id) — loop
    // until exhausted so a growing model catalog doesn't silently get
    // truncated to just the first page.
    for (let page = 0; page < 10; page++) {
      const url = new URL('https://api.anthropic.com/v1/models');
      if (afterId) url.searchParams.set('after_id', afterId);

      const resp = await fetch(url, {
        headers: {
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
        },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!resp.ok) return page === 0 ? [] : results;

      const data = (await resp.json()) as {
        data: { id: string; display_name?: string; type: string }[];
        has_more: boolean;
        last_id: string | null;
      };

      for (const m of data.data) {
        if (m.type !== 'model') continue;
        results.push({ id: m.id, name: m.display_name ?? m.id, provider: 'Anthropic', speed: 'Live' });
      }

      if (!data.has_more || !data.last_id) break;
      afterId = data.last_id;
    }

    return results;
  } catch {
    return [];
  }
}

// OpenAI's /v1/models returns every model type it hosts — embeddings, TTS,
// Whisper, DALL-E/image, moderation, realtime, legacy completions. Only
// chat-capable text models belong in the picker.
const OPENAI_EXCLUDE = /embedding|whisper|tts|dall-e|gpt-image|davinci|babbage|ada-|curie|moderation|realtime|audio|transcribe|computer-use/i;

async function fetchOpenAIModels(): Promise<ModelEntry[]> {
  const apiKey = getApiKey('OPENAI_API_KEY');
  if (!apiKey) return [];
  try {
    const resp = await fetch('https://api.openai.com/v1/models', {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!resp.ok) return [];
    const data = (await resp.json()) as { data: { id: string }[] };
    return data.data
      .filter((m) => !OPENAI_EXCLUDE.test(m.id))
      .map((m) => ({ id: m.id, name: m.id, provider: 'OpenAI', speed: 'Live' }))
      .sort((a, b) => a.id.localeCompare(b.id));
  } catch {
    return [];
  }
}

/**
 * Suffixes for AI Studio models that technically answer generateContent but are
 * not conversational: media generators (image/TTS/music), live/bidi audio
 * streams, embeddings, and robotics/computer-use models. Offering these as
 * chat models makes /model accept a switch that fails on first use.
 */
const GOOGLE_NON_CHAT_SUFFIX =
  /(?:^|[-/])(?:image|tts|native-audio|live|transcribe|music|embedding|aqa|robotics|computer-use|lyria|nano-banana|deep-research|veo|imagen)(?:[-/]|$)/i;

/**
 * Fetch the Google AI Studio catalog.
 *
 * Two things this must get right:
 *   1. Page through `nextPageToken` — the endpoint defaults to 50 entries and
 *      AI Studio now serves 60+, so the newest models silently never appeared.
 *   2. Filter by `supportedGenerationMethods` including `generateContent` and
 *      drop non-conversational variants; the raw list is ~40% embeddings,
 *      live-audio and image models that cannot be used for chat.
 *
 * Returns bare ids (no `gemini/` prefix) — callers add their own prefix.
 */
async function fetchGoogleModelIds(apiKey: string): Promise<{ id: string; name: string }[]> {
  const out: { id: string; name: string }[] = [];
  const seen = new Set<string>();
  let pageToken: string | undefined;

  for (let page = 0; page < 10; page++) {
    const url = new URL('https://generativelanguage.googleapis.com/v1beta/models');
    url.searchParams.set('key', apiKey);
    url.searchParams.set('pageSize', '200');
    if (pageToken) url.searchParams.set('pageToken', pageToken);

    const resp = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!resp.ok) break;

    const data = (await resp.json()) as {
      models?: { name: string; displayName?: string; supportedGenerationMethods?: string[] }[];
      nextPageToken?: string;
    };

    for (const m of data.models ?? []) {
      if (!m.supportedGenerationMethods?.includes('generateContent')) continue;
      const id = m.name.replace(/^models\//, '');
      if (seen.has(id)) continue;
      if (GOOGLE_NON_CHAT_SUFFIX.test(id)) continue;
      seen.add(id);
      out.push({ id, name: m.displayName ?? id });
    }

    if (!data.nextPageToken) break;
    pageToken = data.nextPageToken;
  }

  return out;
}

async function fetchGoogleModels(): Promise<ModelEntry[]> {
  const apiKey = getApiKey('GOOGLE_API_KEY', 'GEMINI_API_KEY');
  if (!apiKey) return [];
  try {
    return (await fetchGoogleModelIds(apiKey))
      .map((m) => ({ id: m.id, name: m.name, provider: 'Google', speed: 'Live' }))
      .sort((a, b) => a.id.localeCompare(b.id));
  } catch {
    return [];
  }
}

async function fetchOpenRouterModels(limit: number): Promise<ModelEntry[]> {
  try {
    const resp = await fetch('https://openrouter.ai/api/v1/models', {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!resp.ok) return [];
    const data = (await resp.json()) as {
      data: { id: string; name?: string; context_length?: number }[];
    };
    // OpenRouter lists 300+ models — cap to the top N by context length as
    // a simple, defensible ranking (no popularity/quality signal available
    // from this endpoint without additional calls).
    return data.data
      .sort((a, b) => (b.context_length ?? 0) - (a.context_length ?? 0))
      .slice(0, limit)
      .map((m) => ({
        id: `openrouter/${m.id}`,
        name: `${m.name ?? m.id} (OR)`,
        provider: 'OpenRouter',
        speed: 'Live',
      }));
  } catch {
    return [];
  }
}

/**
 * Fetch live model lists from every provider with a configured API key,
 * merge into the module cache. Best-effort: a provider with no key, a
 * network failure, or a non-200 response contributes nothing for that
 * provider — getAllModels() falls back to static entries in that case.
 * Never throws.
 *
 * Call once at startup (fire-and-forget, see index.ts). Safe to call
 * again later to refresh (e.g. a future refresh REPL command).
 */
async function fetchCompatProviderModels(providerId: string, providerName: string): Promise<ModelEntry[]> {
  const cfg = OPENAI_COMPAT_MODELS[providerId];
  if (!cfg) return [];
  const live = await fetchOpenAICompatModels(cfg);
  return live.map((m) => ({
    id: m.id,
    name: m.name ?? m.id,
    provider: providerName,
    speed: m.free ? 'Free · live' : 'Live',
  }));
}

export async function refreshLiveModels(openRouterLimit = 8): Promise<void> {
  const [anthropic, openai, google, openrouter, opencodeZen, opencodeGo, cerebras] = await Promise.all([
    fetchAnthropicModels(),
    fetchOpenAIModels(),
    fetchGoogleModels(),
    fetchOpenRouterModels(openRouterLimit),
    fetchCompatProviderModels('opencode-zen', 'OpenCode Zen'),
    fetchCompatProviderModels('opencode-go', 'OpenCode Go'),
    fetchCompatProviderModels('cerebras', 'Cerebras'),
  ]);
  liveModelsCache = [
    ...anthropic, ...openai, ...google, ...openrouter,
    ...opencodeZen, ...opencodeGo, ...cerebras,
  ];
}

// ─── Per-provider live fetching for the two-level :provider selector ────────

export interface LiveModel {
  id: string;        // full prefixed id, e.g. "openrouter/openai/gpt-4o"
  name?: string;     // display name if available
  free?: boolean;    // true if the model is free to use
}

/**
 * Providers whose /models endpoint speaks the OpenAI wire format
 * (GET {base}/models → { data: [{ id }] }). One generic fetch covers all.
 * `prefix` is the routing prefix createProvider expects; empty string for
 * families the factory pattern-matches on the bare id (gpt-*, glm-*, …).
 */
type CompatModelCfg = {
  base: string;
  envKey: string;
  prefix: string;
  exclude?: RegExp;
  /** /models is public; retry without auth when a stale key returns 401/403. */
  publicCatalog?: boolean;
};

const OPENAI_COMPAT_MODELS: Record<string, CompatModelCfg> = {
  deepseek:       { base: 'https://api.deepseek.com/v1',    envKey: 'DEEPSEEK_API_KEY', prefix: 'deepseek/' },
  openai:         { base: 'https://api.openai.com/v1',      envKey: 'OPENAI_API_KEY',   prefix: '', exclude: OPENAI_EXCLUDE },
  glm:            { base: 'https://api.z.ai/api/paas/v4',   envKey: 'ZHIPU_API_KEY',    prefix: '' },
  'opencode-zen': { base: 'https://opencode.ai/zen/v1',     envKey: 'OPENCODE_API_KEY',    prefix: 'zen/',          exclude: /embed|transcribe|image|video|decision/i, publicCatalog: true },
  'opencode-go':  { base: 'https://opencode.ai/zen/go/v1',  envKey: 'OPENCODE_GO_API_KEY', prefix: 'go-anthropic/', exclude: /embed|transcribe|image|video|decision/i, publicCatalog: true },
  fireworks:      { base: 'https://api.fireworks.ai/inference/v1', envKey: 'FIREWORKS_API_KEY', prefix: 'fireworks/' },
  qwen:           { base: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1', envKey: 'DASHSCOPE_API_KEY', prefix: 'qwen/' },
  minimax:        { base: 'https://api.minimax.io/v1',      envKey: 'MINIMAX_API_KEY',   prefix: 'minimax/' },
  kimi:           { base: 'https://api.moonshot.ai/v1',     envKey: 'MOONSHOT_API_KEY',  prefix: 'kimi/' },
  groq:           { base: 'https://api.groq.com/openai/v1', envKey: 'GROQ_API_KEY',      prefix: 'groq/' },
  nvidia:         { base: 'https://integrate.api.nvidia.com/v1', envKey: 'NVIDIA_API_KEY', prefix: 'nvidia/' },
  stepfun:        { base: 'https://api.stepfun.com/v1',     envKey: 'STEPFUN_API_KEY',   prefix: 'stepfun/' },
  upstage:        { base: 'https://api.upstage.ai/v1',      envKey: 'UPSTAGE_API_KEY',   prefix: 'upstage/' },
  arcee:          { base: 'https://conductor.arcee.ai/v1',  envKey: 'ARCEE_API_KEY',     prefix: 'arcee/' },
  tencent:        { base: 'https://tokenhub.tencentmaas.com/v1', envKey: 'TENCENT_API_KEY', prefix: 'tencent/' },
  inception:      { base: 'https://api.inceptionlabs.ai/v1', envKey: 'INCEPTION_API_KEY', prefix: 'inception/' },
  gmi:            { base: 'https://api.gmi-serving.com/v1', envKey: 'GMI_API_KEY',       prefix: 'gmi/' },
  kilocode:       { base: 'https://api.kilocode.ai/api/openrouter', envKey: 'KILOCODE_API_KEY', prefix: 'kilocode/' },
  nexrouter:      { base: 'https://api.nexrouter.ai/v1', envKey: 'NEXROUTER_API_KEY', prefix: 'nexrouter/' },
  alibaba:        { base: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1', envKey: 'ALIBABA_API_KEY', prefix: 'alibaba/' },
  cerebras:       { base: 'https://api.cerebras.ai/v1',     envKey: 'CEREBRAS_API_KEY',  prefix: 'cerebras/' },
  sambanova:      { base: 'https://api.sambanova.ai/v1',    envKey: 'SAMBANOVA_API_KEY', prefix: 'sambanova/' },
  mistral:        { base: 'https://api.mistral.ai/v1',      envKey: 'MISTRAL_API_KEY',   prefix: 'mistral/' },
  together:       { base: 'https://api.together.xyz/v1',    envKey: 'TOGETHER_API_KEY',  prefix: 'together/' },
  nebius:         { base: 'https://api.studio.nebius.ai/v1', envKey: 'NEBIUS_API_KEY', prefix: 'nebius/' },
  meta:           { base: 'https://api.llama.com/compat/v1',  envKey: 'LLAMA_API_KEY',  prefix: 'meta/' },
};

async function fetchOpenAICompatModels(cfg: CompatModelCfg): Promise<LiveModel[]> {
  const key = getApiKey(cfg.envKey);
  if (!key && !cfg.publicCatalog) return [];
  const base = process.env[cfg.envKey.replace(/_API_KEY$/, '_BASE_URL')] ?? cfg.base;
  const request = (token?: string) => fetch(`${base}/models`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  let r = await request(key ?? undefined);
  if (!r.ok && key && (r.status === 401 || r.status === 403) && cfg.publicCatalog) {
    r = await request(undefined);
  }
  if (!r.ok) return [];
  const d = await r.json() as { data?: { id: string }[] };
  return (d.data ?? [])
    .filter(m => !cfg.exclude || !cfg.exclude.test(m.id))
    .map(m => ({ id: `${cfg.prefix}${m.id}`, name: m.id, ...((/[-:]free$/i.test(m.id) || m.id === 'big-pickle') ? { free: true } : {}) }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Fetch the live model list for one provider (used by the :provider / :model
 * selectors). Falls back to empty array on any error — the caller uses the
 * static list instead. Never throws.
 */
/**
 * Server root for a local backend, with any `/v1` suffix stripped — these two
 * cases append their own path. Users set OLLAMA_BASE_URL / LMSTUDIO_BASE_URL
 * in both spellings, and the `/v1` form used to produce a `/v1/v1/models`
 * request that 404s, leaving the picker silently empty.
 */
function localApiRoot(envValue: string | undefined, fallback: string): string {
  const raw = envValue?.trim().replace(/\/+$/, '');
  if (!raw) return fallback;
  return raw.replace(/\/v1$/, '');
}

export async function fetchLiveModels(providerId: string): Promise<LiveModel[]> {
  try {
    const compat = OPENAI_COMPAT_MODELS[providerId];
    if (compat) return await fetchOpenAICompatModels(compat);

    switch (providerId) {

      case 'anthropic': {
        // Bare claude-* ids route natively — no prefix needed.
        return (await fetchAnthropicModels()).map(m => ({ id: m.id, name: m.name }));
      }

      case 'mimo': {
        // Endpoint depends on key type: tp- keys → Token Plan host,
        // sk- keys → pay-as-you-go host (mirrors factory routing).
        const key = getApiKey('XIAOMI_API_KEY');
        if (!key) return [];
        const base = process.env.XIAOMI_BASE_URL
          ?? (key.startsWith('tp-')
            ? 'https://token-plan-sgp.xiaomimimo.com/v1'
            : 'https://api.xiaomimimo.com/v1');
        return await fetchOpenAICompatModels({ base, envKey: 'XIAOMI_API_KEY', prefix: '' });
      }

      case 'ollama': {
        const base = localApiRoot(process.env.OLLAMA_BASE_URL, 'http://localhost:11434');
        const r = await fetch(`${base}/api/tags`, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
        if (!r.ok) return [];
        const d = await r.json() as { models?: { name: string }[] };
        return (d.models ?? []).map(m => ({ id: `ollama/${m.name}`, name: m.name }));
      }

      case 'lmstudio': {
        const base = localApiRoot(process.env.LMSTUDIO_BASE_URL, 'http://localhost:1234');
        const r = await fetch(`${base}/v1/models`, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
        if (!r.ok) return [];
        const d = await r.json() as { data?: { id: string }[] };
        return (d.data ?? []).map(m => ({ id: `lmstudio/${m.id}`, name: m.id }));
      }

      case 'nexrouter': {
        const key = getApiKey('NEXROUTER_API_KEY');
        if (!key) return [];
        const r = await fetch('https://api.nexrouter.ai/v1/models', {
          headers: { Authorization: `Bearer ${key}` },
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
        if (!r.ok) return [];
        const d = await r.json() as {
          data?: { id: string; name?: string }[]
        };
        return (d.data ?? []).map(m => ({
          id: `nexrouter/${m.id}`,
          name: m.name ?? m.id,
        }));
      }

      case 'openrouter': {
        const key = getApiKey('OPENROUTER_API_KEY');
        if (!key) return [];
        const r = await fetch('https://openrouter.ai/api/v1/models', {
          headers: { Authorization: `Bearer ${key}` },
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
        if (!r.ok) return [];
        const d = await r.json() as {
          data?: { id: string; name?: string; pricing?: { prompt: string } }[]
        };
        return (d.data ?? []).map(m => ({
          id: `openrouter/${m.id}`,
          name: m.name ?? m.id,
          free: m.pricing?.prompt === '0',
        }));
      }

      // FPT Cloud's marketplace catalogue changes without notice, so the ids
      // are always fetched rather than pinned. FPT_BASE_URL mirrors the
      // per-account endpoint honoured in factory.ts.
      // Ark's catalogue is regional and key-scoped, so it is fetched, never
      // pinned. ARK_BASE_URL mirrors the override honoured in factory.ts.
      case 'byteplus': {
        const key = getApiKey('ARK_API_KEY');
        if (!key) return [];
        const base = process.env.ARK_BASE_URL?.trim().replace(/\/+$/, '')
          ?? 'https://ark.ap-southeast.bytepluses.com/api/v3';
        const r = await fetch(`${base}/models`, {
          headers: { Authorization: `Bearer ${key}` },
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
        if (!r.ok) return [];
        const d = await r.json() as { data?: { id: string }[] };
        return (d.data ?? []).map(m => ({ id: `byteplus/${m.id}`, name: m.id }));
      }

      case 'fpt': {
        const key = getApiKey('FPT_API_KEY');
        if (!key) return [];
        const base = process.env.FPT_BASE_URL?.trim().replace(/\/+$/, '')
          ?? 'https://mkp-api.fptcloud.com/v1';
        const r = await fetch(`${base}/models`, {
          headers: { Authorization: `Bearer ${key}` },
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
        if (!r.ok) return [];
        const d = await r.json() as { data?: { id: string }[] };
        return (d.data ?? []).map(m => ({ id: `fpt/${m.id}`, name: m.id }));
      }

      case 'gemini': {
        const key = getApiKey('GOOGLE_API_KEY', 'GEMINI_API_KEY');
        if (!key) return [];
        return (await fetchGoogleModelIds(key)).map(m => ({
          id: `gemini/${m.id}`,
          name: m.name,
        }));
      }

      case 'huggingface': {
        const key = getApiKey('HUGGINGFACE_API_KEY', 'HF_TOKEN');
        if (!key) return [];
        const r = await fetch('https://huggingface.co/api/inference-endpoints', {
          headers: { Authorization: `Bearer ${key}` },
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
        if (!r.ok) return [];
        const d = await r.json() as { id?: string }[];
        return (Array.isArray(d) ? d : []).map(m => ({
          id: `huggingface/${m.id ?? ''}`,
          name: m.id,
        }));
      }

      default:
        return [];
    }
  } catch {
    return [];
  }
}

export interface ProviderEntry {
  id: string;
  name: string;
  desc: string;
  envKey?: string;       // env var that proves it's configured
  liveFetch?: boolean;   // true = call fetchLiveModels(id)
  /** Subscription login family offered beside the API key, if any. */
  loginFamily?: 'google' | 'anthropic' | 'codex' | 'meta' | 'qwen';
}

export const PROVIDER_LIST: ProviderEntry[] = [
  { id: 'deepseek',     name: 'DeepSeek',                  desc: 'V4.1 Flash 1214, V4 Pro — direct API',          envKey: 'DEEPSEEK_API_KEY',    liveFetch: true },
  { id: 'nexrouter',    name: 'NexRouter',                 desc: 'Pay-per-use aggregator',                  envKey: 'NEXROUTER_API_KEY',   liveFetch: true },
  { id: 'openrouter',   name: 'OpenRouter',                desc: 'Pay-per-use aggregator, free models available',  envKey: 'OPENROUTER_API_KEY',  liveFetch: true },
  { id: 'qwen',         name: 'Qwen Cloud / DashScope',    desc: 'Qwen + multi-provider',                         envKey: 'DASHSCOPE_API_KEY',   liveFetch: true },
  { id: 'qwen-oauth',   name: 'Qwen Code (Subscription)',  desc: 'chat.qwen.ai Plus/Pro sign-in, no API key',       loginFamily: 'qwen' },
  { id: 'minimax',      name: 'MiniMax',                   desc: 'Global, OAuth Coding Plan & China',             envKey: 'MINIMAX_API_KEY',     liveFetch: true },
  { id: 'kimi',         name: 'Kimi / Moonshot',           desc: 'Coding Plan, global & China endpoints',         envKey: 'MOONSHOT_API_KEY',    liveFetch: true },
  { id: 'ollama',       name: 'Ollama (local)',             desc: 'Local models on your GPU — free',               liveFetch: true },
  { id: 'gemini',       name: 'Google AI Studio',          desc: 'Gemini — API key or Google sign-in',            envKey: 'GOOGLE_API_KEY',      liveFetch: true, loginFamily: 'google' },
  { id: 'glm',          name: 'Z.AI / GLM',                desc: 'Zhipu direct API',                              envKey: 'ZHIPU_API_KEY',       liveFetch: true },
  { id: 'mimo',         name: 'Xiaomi MiMo',               desc: 'MiMo-V2.5 and V2 models',                      envKey: 'XIAOMI_API_KEY',      liveFetch: true },
  { id: 'groq',         name: 'Groq',                      desc: 'Very fast inference',                           envKey: 'GROQ_API_KEY',        liveFetch: true },
  { id: 'nvidia',       name: 'NVIDIA NIM',                desc: 'Nemotron models via build.nvidia.com',          envKey: 'NVIDIA_API_KEY',      liveFetch: true },
  { id: 'fpt',          name: 'FPT Cloud AI',              desc: 'Marketplace: DeepSeek, GLM, Qwen, Gemma, GPT-OSS',  envKey: 'FPT_API_KEY',         liveFetch: true },
  { id: 'ovhcloud', name: 'OVHcloud AI Endpoints', desc: 'OpenAI-compatible chat', envKey: 'OVH_AI_ENDPOINTS_ACCESS_TOKEN', liveFetch: false },
  { id: 'cloudflare',   name: 'Cloudflare Workers AI',     desc: 'Workers AI OpenAI-compatible endpoint',             envKey: 'CLOUDFLARE_API_TOKEN', liveFetch: false },
  { id: 'byteplus',     name: 'BytePlus ModelArk',         desc: 'DeepSeek V4 Flash/Pro GA, Seed, Kimi',          envKey: 'ARK_API_KEY',         liveFetch: true },
  { id: 'anthropic',    name: 'Anthropic',                 desc: 'Claude — API key or Claude sign-in',            envKey: 'ANTHROPIC_API_KEY',   liveFetch: true, loginFamily: 'anthropic' },
  { id: 'codex',        name: 'ChatGPT (Codex)',           desc: 'ChatGPT subscription sign-in, no API key',      loginFamily: 'codex' },
  { id: 'openai',       name: 'OpenAI',                    desc: 'GPT models direct API',                         envKey: 'OPENAI_API_KEY',      liveFetch: true },
  { id: 'opencode-zen', name: 'OpenCode Zen',              desc: 'Pay-as-you-go endpoint',                        envKey: 'OPENCODE_API_KEY',    liveFetch: true },
  { id: 'opencode-go',  name: 'OpenCode Go',               desc: '$10/month subscription + free tier',            envKey: 'OPENCODE_GO_API_KEY', liveFetch: true },
  { id: 'lmstudio',     name: 'LM Studio',                 desc: 'Local desktop app with built-in model server',  liveFetch: true },
  { id: 'huggingface',  name: 'Hugging Face',              desc: 'Inference Providers',                           envKey: 'HUGGINGFACE_API_KEY', liveFetch: true },
  { id: 'vertex',       name: 'Google Vertex AI',          desc: 'Gemini under a GCP project; ADC or gcloud token', envKey: 'GOOGLE_VERTEX_ACCESS_TOKEN' },
  { id: 'stepfun',      name: 'StepFun Step Plan',         desc: 'Agent / coding models',                         envKey: 'STEPFUN_API_KEY',     liveFetch: true },
  { id: 'tencent',      name: 'Tencent TokenHub',          desc: 'Hy3 Preview via tokenhub.tencentmaas.com',      envKey: 'TENCENT_API_KEY',     liveFetch: true },
  { id: 'inception',    name: 'Inception',                 desc: 'Mercury 3 diffusion LLMs, api.inceptionlabs.ai', envKey: 'INCEPTION_API_KEY',   liveFetch: true },
  { id: 'fireworks',    name: 'Fireworks AI',              desc: 'OpenAI-compatible direct model API',            envKey: 'FIREWORKS_API_KEY',   liveFetch: true },
  { id: 'arcee',        name: 'Arcee AI',                  desc: 'Trinity models, direct API',                    envKey: 'ARCEE_API_KEY',       liveFetch: true },
  { id: 'gmi',          name: 'GMI Cloud',                 desc: 'Multi-model direct API',                        envKey: 'GMI_API_KEY',         liveFetch: true },
  { id: 'kilocode',     name: 'Kilo Code',                 desc: 'Kilo Gateway API',                              envKey: 'KILOCODE_API_KEY',    liveFetch: true },
  { id: 'bedrock',      name: 'AWS Bedrock',               desc: 'Claude, Nova, Llama, DeepSeek; IAM or API key', envKey: 'AWS_ACCESS_KEY_ID' },
  { id: 'azure',        name: 'Azure Foundry',             desc: 'OpenAI-style or Anthropic-style endpoint',      envKey: 'AZURE_API_KEY' },
  { id: 'github',       name: 'GitHub Copilot',            desc: 'GitHub token API or copilot --acp process',     envKey: 'GITHUB_TOKEN' },
  { id: 'upstage',      name: 'Upstage',                   desc: 'Solar API',                                     envKey: 'UPSTAGE_API_KEY',     liveFetch: true },
  { id: 'alibaba',      name: 'Alibaba Cloud Coding Plan', desc: 'Dedicated coding tier',                         envKey: 'ALIBABA_API_KEY',     liveFetch: true },
  { id: 'cerebras',     name: 'Cerebras (Free Wafer-Scale)', desc: 'Ultra-fast wafer-scale free inference',             envKey: 'CEREBRAS_API_KEY',    liveFetch: true },
  { id: 'sambanova',    name: 'SambaNova Cloud (Free Tier)', desc: 'Fast inference with full 70B/405B models',         envKey: 'SAMBANOVA_API_KEY',   liveFetch: true },
  { id: 'mistral',      name: 'Mistral AI',                desc: 'Codestral & Mistral models',                    envKey: 'MISTRAL_API_KEY',     liveFetch: true },
  { id: 'together',     name: 'Together AI',               desc: 'Open models and fast inference',                envKey: 'TOGETHER_API_KEY',    liveFetch: true },
  { id: 'nebius',       name: 'Nebius AI Studio',          desc: 'Open models & fast inference',                  envKey: 'NEBIUS_API_KEY',      liveFetch: true },
  { id: 'meta',         name: 'Meta AI',                   desc: 'Llama API key or Muse subscription sign-in',    envKey: 'LLAMA_API_KEY',       liveFetch: true, loginFamily: 'meta' },
  { id: 'cohere',       name: 'Cohere',                    desc: 'Command R+ models',                             envKey: 'COHERE_API_KEY' },
  { id: 'custom',       name: 'Custom endpoint',           desc: 'Enter URL manually' },
];
