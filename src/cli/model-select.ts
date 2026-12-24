import * as readline from 'readline';
import chalk from 'chalk';
import { apiKeyEnvVarForModel, modelProviderFamily, getAllModels, getCustomProviders } from '../providers/factory.js';
import type { ProviderDef } from '../config/project-config.js';
import { PROVIDER_LIST, fetchLiveModels } from '../providers/live-models.js';
import type { LiveModel } from '../providers/live-models.js';
import { getApiKey, saveToAgentsEnv } from '../util/env.js';
import { saveKey, validateKeyValue } from '../setup/key-store.js';
import type { ProviderEntry } from '../providers/live-models.js';
import { FG_BRIGHT, WARN, CHROME, OK, TEXT_DIM } from './diamond.js';
import {
  hasGoogleLogin, hasCodexLogin, hasClaudeOAuthLogin, hasMetaLogin, hasQwenLogin,
  loginWithGoogle, loginWithCodex, loginWithClaude, loginWithMeta, loginWithQwen,
} from '../providers/login-auth.js';

/** How the user will pay for a provider: metered key or subscription login. */
export type AuthMode = 'api' | 'login';

function isSignedIn(entry: ProviderEntry): boolean {
  switch (entry.loginFamily) {
    case 'google': return hasGoogleLogin();
    case 'codex': return hasCodexLogin();
    case 'anthropic': return hasClaudeOAuthLogin();
    case 'meta': return hasMetaLogin();
    case 'qwen': return hasQwenLogin();
    default: return false;
  }
}

async function runSignIn(entry: ProviderEntry): Promise<boolean> {
  const log = (msg: string) => console.log(CHROME(`\n  ${msg}\n`));
  try {
    switch (entry.loginFamily) {
      case 'google': await loginWithGoogle(log); break;
      case 'codex': await loginWithCodex(log); break;
      case 'anthropic': await loginWithClaude(log); break;
      case 'meta': await loginWithMeta(log); break;
      case 'qwen': await loginWithQwen(log); break;
      default: return false;
    }
    console.log(OK(`  ✓ Signed in to ${entry.name}. Subscription models are ready.\n`));
    return true;
  } catch (e) {
    console.log(WARN(`  ✗ Sign-in failed: ${e instanceof Error ? e.message : String(e)}\n`));
    return false;
  }
}

/** Route a picked model id through the door the user chose. */
export function applyAuthRoute(entry: ProviderEntry, authMode: AuthMode | undefined, modelId: string): string {
  if (authMode !== 'login') return modelId;
  switch (entry.loginFamily) {
    case 'google': {
      if (modelId.startsWith('google-oauth/') || modelId.startsWith('gemini-oauth/')) return modelId;
      return `google-oauth/${modelId.replace(/^gemini\//, '')}`;
    }
    case 'anthropic':
      return modelId.startsWith('claude-oauth/') ? modelId : `claude-oauth/${modelId}`;
    case 'meta':
      return modelId.startsWith('meta-oauth/') ? modelId : `meta-oauth/${modelId.replace(/^meta\//, '')}`;
    default:
      return modelId;
  }
}

/** [A] API key vs [S] Sign in — the two doors on login-capable providers. */
async function askAuthChoice(entry: ProviderEntry): Promise<AuthMode | undefined> {
  console.log(CHROME.bold(`\n  ${entry.name} — how do you want to connect?`));
  console.log(`  ${CHROME('[A]')} Use API key  ${TEXT_DIM('(pay as you go)')}`);
  console.log(`  ${CHROME('[S]')} Sign in with account  ${TEXT_DIM('(subscription)')}`);
  console.log(`  ${TEXT_DIM('ESC Back')}\n`);
  for (;;) {
    const k = await readSingleKey();
    if (k === 'a' || k === 'k') return 'api';
    if (k === 's') return 'login';
    if (k === 'escape' || k === 'q') return undefined;
  }
}

/**
 * True when switching prevModel → newModel crosses a provider family
 * boundary (anthropic → zhipu, etc.). A missing prevModel counts as a
 * change — there is nothing safe to inherit.
 */
export function isProviderChange(prevModel: string | undefined, newModel: string): boolean {
  if (!prevModel) return true;
  return modelProviderFamily(prevModel) !== modelProviderFamily(newModel);
}

/**
 * Env-var name to persist for a model switch. The new model's own provider
 * definition always wins. When it has none (ollama/local/unknown), never
 * inherit the OLD provider's env name across a provider change — persisting
 * e.g. ZHIPU_API_KEY for a gpt-4o switch silently pairs the wrong key with
 * the model on the next startup.
 */
export function apiKeyEnvForModelSwitch(
  newModel: string,
  prevModel: string | undefined,
  savedApiKeyEnv: string | undefined,
): string {
  const own = apiKeyEnvVarForModel(newModel);
  if (own) return own;
  if (isProviderChange(prevModel, newModel)) return 'AURA_API_KEY';
  return savedApiKeyEnv ?? 'AURA_API_KEY';
}

export type ModelRow =
  | { kind: 'header'; provider: string }
  | { kind: 'model'; num: number; id: string; name: string; speed: string };

/**
 * Rows for the interactive model selector. Section headers are display-only:
 * they carry no number, so the first real model is always 1 and a header
 * can never be selected by number.
 */
export function buildModelRows(
  models: { id: string; name: string; provider: string; speed: string }[],
): ModelRow[] {
  const rows: ModelRow[] = [];
  let currentProvider = '';
  let num = 0;
  for (const m of models) {
    if (m.provider !== currentProvider) {
      currentProvider = m.provider;
      rows.push({ kind: 'header', provider: m.provider });
    }
    num++;
    rows.push({ kind: 'model', num, id: m.id, name: m.name, speed: m.speed });
  }
  return rows;
}

/** Model id for a typed selector number, or undefined when out of range. */
export function modelIdForNumber(rows: ModelRow[], n: number): string | undefined {
  for (const r of rows) {
    if (r.kind === 'model' && r.num === n) return r.id;
  }
  return undefined;
}

/** Count of selectable models (the valid number range is 1..count). */
export function modelCount(rows: ModelRow[]): number {
  return rows.reduce((acc, r) => acc + (r.kind === 'model' ? 1 : 0), 0);
}

/**
 * Lay items out column-major (numbers read down each column, like `ls`) into
 * as many columns as fit the terminal. Returns rows of items; the caller
 * renders each cell padded to cellWidth.
 */
// ─── Two-level :provider selector ────────────────────────────────────────────


const LIVE_FETCH_TIMEOUT_MS = 5_000;

function withTimeout<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>(resolve => setTimeout(() => resolve(fallback), ms).unref()),
  ]);
}

interface ListItem {
  label: string;   // plain text used for width math and filtering
  render: string;  // colored text actually printed
}

type ListResult = { kind: 'pick'; index: number } | { kind: 'back' } | { kind: 'cancel' };

/**
 * Interactive vertical list: ↑/↓ move, Enter select, ESC back, `/` filter.
 * Falls back to a numbered readline prompt when stdin is not a TTY.
 * Caller must have stopped any competing stdin reader (TUI input / readline).
 */
async function interactiveList(title: string, items: ListItem[], opts?: { filter?: boolean }): Promise<ListResult> {
  if (!process.stdin.isTTY) return numberedListFallback(title, items);

  return new Promise<ListResult>(resolve => {
    let selected = 0;
    let filter = '';
    let filtering = false;

    const visible = (): number[] => {
      if (!filter) return items.map((_, i) => i);
      const f = filter.toLowerCase();
      return items.map((it, i) => (it.label.toLowerCase().includes(f) ? i : -1)).filter(i => i !== -1);
    };

    const render = () => {
      const vis = visible();
      if (selected >= vis.length) selected = Math.max(0, vis.length - 1);
      const rows = process.stdout.rows ?? 24;
      const maxRows = Math.max(4, rows - 7);
      let start = 0;
      if (vis.length > maxRows) {
        start = Math.min(Math.max(0, selected - Math.floor(maxRows / 2)), vis.length - maxRows);
      }
      const lines: string[] = [];
      lines.push(CHROME.bold(`\n  ${title}\n`));
      if (filtering || filter) {
        lines.push(TEXT_DIM(`  filter: `) + CHROME(filter) + (filtering ? TEXT_DIM('▏') : '') + '\n');
      }
      if (vis.length === 0) {
        lines.push(TEXT_DIM('  (no matches)\n'));
      }
      for (let r = start; r < Math.min(start + maxRows, vis.length); r++) {
        const it = items[vis[r]];
        lines.push((r === selected ? CHROME('  ❯ ') : '    ') + it.render + '\n');
      }
      if (vis.length > maxRows) {
        lines.push(TEXT_DIM(`  … ${vis.length} matches (${start + 1}–${Math.min(start + maxRows, vis.length)} shown)\n`));
      }
      lines.push(TEXT_DIM(`\n  ↑/↓ move · Enter select · ESC back${opts?.filter ? ' · / filter' : ''}\n`));
      process.stdout.write('\x1b[2J\x1b[H' + lines.join(''));
    };

    readline.emitKeypressEvents(process.stdin);
    const wasRaw = process.stdin.isRaw;
    process.stdin.setRawMode(true);
    process.stdin.resume();

    const done = (r: ListResult) => {
      process.stdin.removeListener('keypress', onKey);
      process.stdin.setRawMode(wasRaw ?? false);
      process.stdout.write('\x1b[2J\x1b[H');
      resolve(r);
    };

    const onKey = (str: string | undefined, key: { name?: string; ctrl?: boolean; sequence?: string }) => {
      const vis = visible();
      if (key.ctrl && key.name === 'c') return done({ kind: 'cancel' });
      if (key.name === 'escape') {
        if (filtering || filter) { filtering = false; filter = ''; selected = 0; return render(); }
        return done({ kind: 'back' });
      }
      if (key.name === 'return' || key.name === 'enter') {
        if (filtering) { filtering = false; return render(); }
        if (vis.length === 0) return done({ kind: 'cancel' });
        return done({ kind: 'pick', index: vis[selected] });
      }
      if (key.name === 'up') { selected = Math.max(0, selected - 1); filtering = false; return render(); }
      if (key.name === 'down') { selected = Math.min(vis.length - 1, selected + 1); filtering = false; return render(); }
      if (key.name === 'pageup') { selected = Math.max(0, selected - 10); return render(); }
      if (key.name === 'pagedown') { selected = Math.min(vis.length - 1, selected + 10); return render(); }
      if (filtering) {
        if (key.name === 'backspace') { filter = filter.slice(0, -1); selected = 0; return render(); }
        // Escape sequences never belong in the filter. A paste arrives wrapped
        // in bracketed-paste markers (\x1b[200~ … \x1b[201~) and a mouse report
        // as \x1b[<b;x;yM — both decode into keypresses whose `str` is
        // printable, so without this guard their bytes end up as filter text.
        const escapeSeq = str?.includes('\x1b') || key.sequence?.startsWith('\x1b');
        if (str && !key.ctrl && !escapeSeq && str >= ' ') { filter += str; selected = 0; return render(); }
        return;
      }
      if (opts?.filter && str === '/') { filtering = true; return render(); }
    };

    process.stdin.on('keypress', onKey);
    render();
  });
}

/** Numbered prompt for non-TTY stdin (pipes, tests) — no raw mode available. */
async function numberedListFallback(title: string, items: ListItem[]): Promise<ListResult> {
  console.log(CHROME.bold(`\n  ${title}\n`));
  items.forEach((it, i) => console.log(`  ${CHROME(String(i + 1).padStart(3))}. ${it.render}`));
  const answer = await askLine(TEXT_DIM('\n  Number (Enter to cancel): '));
  const n = parseInt(answer.trim(), 10);
  if (isNaN(n) || n < 1 || n > items.length) return { kind: 'cancel' };
  return { kind: 'pick', index: n - 1 };
}

function askLine(prompt: string): Promise<string> {
  return new Promise(resolve => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(prompt, ans => { rl.close(); resolve(ans); });
  });
}

/** Static models from getAllModels() belonging to one PROVIDER_LIST entry. */
function staticModelsForProvider(providerId: string): { id: string; name: string }[] {
  const match = (id: string, provider: string): boolean => {
    const p = provider.toLowerCase();
    switch (providerId) {
      case 'anthropic': return p === 'anthropic' || id.startsWith('claude-');
      case 'openai': return p === 'openai' || id.startsWith('gpt-') || /^o\d/.test(id);
      case 'gemini': return p === 'google' || id.startsWith('gemini');
      // Vertex serves the same model names under a GCP project, including ones
      // AI Studio has retired — so it offers the Gemini catalogue, and
      // ROUTE_PREFIX turns the pick into a vertex/ id that actually goes there.
      case 'vertex': return p === 'google' || id.startsWith('gemini');
      case 'glm': return id.startsWith('glm-') || id.startsWith('zhipu');
      case 'mimo': return id.startsWith('mimo') || id.startsWith('xiaomi/');
      case 'opencode-zen': return id.startsWith('opencode/') || id.startsWith('zen/');
      case 'opencode-go': return id.startsWith('go-anthropic/');
      case 'nvidia': return p === 'nvidia' || id.startsWith('nvidia/');
      case 'fpt': return p.includes('fpt') || id.startsWith('fpt/');
      case 'byteplus': return p.includes('byteplus') || id.startsWith('byteplus/');
      case 'fireworks': return p.includes('fireworks') || id.startsWith('fireworks/');
      case 'tencent': return p.includes('tencent') || id.startsWith('tencent/');
      case 'inception': return p.includes('inception') || id.startsWith('inception/');
      case 'gmi': return p.includes('gmi') || id.startsWith('gmi/');
      case 'kilocode': return p.includes('kilocode') || id.startsWith('kilocode/');
      case 'huggingface': return p.includes('hugging') || id.startsWith('huggingface/');
      case 'stepfun': return p.includes('stepfun') || id.startsWith('stepfun/');
      case 'upstage': return p.includes('upstage') || id.startsWith('upstage/');
      case 'arcee': return p.includes('arcee') || id.startsWith('arcee/');
      case 'alibaba': return p.includes('alibaba') || id.startsWith('alibaba/');
      default: return id.startsWith(`${providerId}/`) || p === providerId || p.startsWith(providerId);
    }
  };
  const found = getAllModels()
    .filter(m => match(m.id.toLowerCase(), m.provider))
    .map(m => ({ id: m.id, name: m.name }));
  return found.length > 0 ? found : (SELECTOR_STATIC_FALLBACK[providerId] ?? []);
}

// Last-resort entries for providers absent from both KNOWN_MODELS and any
// custom .aura.json list, so their selector page is never empty.
const SELECTOR_STATIC_FALLBACK: Record<string, { id: string; name: string }[]> = {
  deepseek: [
    { id: 'deepseek/deepseek-chat', name: 'DeepSeek Chat (V3)' },
    { id: 'deepseek/deepseek-reasoner', name: 'DeepSeek Reasoner (R1)' },
    { id: 'deepseek/deepseek-v4-pro', name: 'DeepSeek V4 Pro' },
    { id: 'deepseek/deepseek-v4-flash', name: 'DeepSeek V4 Flash' },
    { id: 'deepseek/deepseek-v4-flash-vision-exp', name: 'DeepSeek V4 Flash Vision (exp)' },
  ],
  kimi: [
    { id: 'kimi/kimi-k3', name: 'Kimi K3' },
    { id: 'kimi/kimi-k2.7-code', name: 'Kimi K2.7 Code' },
    { id: 'kimi/kimi-k2.7-code-highspeed', name: 'Kimi K2.7 Code Highspeed' },
    { id: 'kimi/kimi-k2.6', name: 'Kimi K2.6' },
  ],
  qwen: [
    { id: 'qwen/qwen3-coder-plus', name: 'Qwen3 Coder Plus' },
    { id: 'qwen/qwen3-coder-flash', name: 'Qwen3 Coder Flash' },
    { id: 'qwen/qwen3-max', name: 'Qwen3 Max' },
    { id: 'qwen/qwen3-plus', name: 'Qwen3 Plus' },
    { id: 'qwen/qwen-max', name: 'Qwen Max' },
    { id: 'qwen/qwen-plus', name: 'Qwen Plus' },
    { id: 'qwen/qwen-turbo', name: 'Qwen Turbo' },
    { id: 'qwen/qwen-long', name: 'Qwen Long' },
    { id: 'qwen/qwen2.5-coder-32b-instruct', name: 'Qwen 2.5 Coder 32B' },
    { id: 'qwen/qwen2.5-72b-instruct', name: 'Qwen 2.5 72B' },
  ],
  minimax: [
    { id: 'minimax/MiniMax-Text-01', name: 'MiniMax Text-01' },
    { id: 'minimax/MiniMax-M2.5', name: 'MiniMax M2.5' },
    { id: 'minimax/MiniMax-M2.7', name: 'MiniMax M2.7' },
    { id: 'minimax/MiniMax-M3', name: 'MiniMax M3' },
    { id: 'minimax/MiniMax-M2', name: 'MiniMax M2' },
    { id: 'minimax/abab6.5s-chat', name: 'MiniMax Abab 6.5s' },
  ],
  groq: [
    { id: 'groq/llama-3.3-70b-versatile', name: 'Llama 3.3 70B' },
    { id: 'groq/llama-3.1-8b-instant', name: 'Llama 3.1 8B' },
    { id: 'groq/deepseek-r1-distill-llama-70b', name: 'DeepSeek R1 70B' },
    { id: 'groq/mixtral-8x7b-32768', name: 'Mixtral 8x7B' },
  ],
  nvidia: [
    { id: 'nvidia/llama-3.1-nemotron-70b-instruct', name: 'Nemotron 70B' },
    { id: 'nvidia/meta/llama-3.3-70b-instruct', name: 'Llama 3.3 70B' },
    { id: 'nvidia/deepseek-ai/deepseek-r1', name: 'DeepSeek R1' },
  ],
  stepfun: [
    { id: 'stepfun/step-2-16k', name: 'Step-2 16K' },
    { id: 'stepfun/step-1-8k', name: 'Step-1 8K' },
    { id: 'stepfun/step-1-flash', name: 'Step-1 Flash' },
  ],
  fireworks: [
    { id: 'fireworks/accounts/fireworks/models/deepseek-r1', name: 'DeepSeek R1' },
    { id: 'fireworks/accounts/fireworks/models/deepseek-v3', name: 'DeepSeek V3' },
    { id: 'fireworks/accounts/fireworks/models/llama-v3p3-70b-instruct', name: 'Llama 3.3 70B' },
  ],
  upstage: [
    { id: 'upstage/solar-pro', name: 'Solar Pro' },
    { id: 'upstage/solar-mini', name: 'Solar Mini' },
  ],
  arcee: [
    { id: 'arcee/trinity-large-preview', name: 'Trinity Large Preview' },
    { id: 'arcee/arcee-spark', name: 'Arcee Spark' },
  ],
  tencent: [
    { id: 'tencent/hunyuan-large', name: 'Hunyuan Large' },
    { id: 'tencent/hunyuan-standard', name: 'Hunyuan Standard' },
  ],
  inception: [
    { id: 'inception/mercury-3', name: 'Mercury 3' },
    { id: 'inception/mercury-2.5', name: 'Mercury 2.5' },
    { id: 'inception/mercury-2', name: 'Mercury 2' },
  ],
  gmi: [
    { id: 'gmi/deepseek-ai/deepseek-r1', name: 'DeepSeek R1' },
    { id: 'gmi/deepseek-ai/deepseek-v3', name: 'DeepSeek V3' },
  ],
  kilocode: [
    { id: 'kilocode/auto', name: 'Kilo Auto' },
  ],
  alibaba: [
    { id: 'alibaba/qwen3-coder-plus', name: 'Qwen3 Coder Plus (Alibaba Plan)' },
    { id: 'alibaba/qwen-max', name: 'Qwen Max (Alibaba Plan)' },
  ],
  huggingface: [
    { id: 'huggingface/meta-llama/Llama-3.3-70B-Instruct', name: 'Llama 3.3 70B' },
    { id: 'huggingface/deepseek-ai/DeepSeek-R1', name: 'DeepSeek R1' },
  ],
  nebius: [
    { id: 'nebius/meta-llama/Meta-Llama-3.3-70B-Instruct', name: 'Llama 3.3 70B (Nebius)' },
    { id: 'nebius/meta-llama/Meta-Llama-3.1-405B-Instruct', name: 'Llama 3.1 405B (Nebius)' },
    { id: 'nebius/deepseek-ai/DeepSeek-R1', name: 'DeepSeek R1 (Nebius)' },
    { id: 'nebius/Qwen/Qwen2.5-Coder-32B-Instruct', name: 'Qwen 2.5 Coder 32B (Nebius)' },
  ],
  meta: [
    { id: 'meta/Llama-4-Maverick-17B-128E-Instruct-FP8', name: 'Llama 4 Maverick (Meta AI)' },
    { id: 'meta/Llama-4-Scout-17B-16E-Instruct-FP8', name: 'Llama 4 Scout (Meta AI)' },
    { id: 'meta/Llama-3.3-70B-Instruct', name: 'Llama 3.3 70B (Meta AI)' },
  ],
};

/**
 * Level 2: model list for one provider. Live-fetches when the provider
 * supports it (5s cap), falls back to the static list, and to manual entry
 * when neither has anything. Returns the chosen model id, 'back' on ESC,
 * or undefined on cancel. Never throws.
 */
/** Subscription-only catalogues that no API-key live fetch can list. */
const LOGIN_STATIC_MODELS: Record<string, { id: string; name: string }[]> = {
  codex: [
    { id: 'codex/gpt-6.2-astra', name: 'GPT-6.2 Astra (ChatGPT)' },
    { id: 'codex/gpt-5.3-codex', name: 'GPT-5.3 Codex (ChatGPT)' },
  ],
  meta: [
    { id: 'meta-oauth/muse-spark-1.3', name: 'Muse Spark 1.3 (Subscription)' },
    { id: 'meta-oauth/muse-spark-1.3-contributor', name: 'Muse Spark 1.3 Contributor (Subscription)' },
    { id: 'meta-oauth/muse-spark-1.2', name: 'Muse Spark 1.2 (Subscription)' },
    { id: 'meta-oauth/muse-spark-1.1', name: 'Muse Spark 1.1 (Subscription)' },
  ],
  'qwen-oauth': [
    { id: 'qwen-oauth/qwen3.8-max', name: 'Qwen3.8 Max (Subscription)' },
    { id: 'qwen-oauth/qwen3.8-flash', name: 'Qwen3.8 Flash (Subscription)' },
    { id: 'qwen-oauth/qwen4-max', name: 'Qwen4 Max (Subscription)' },
    { id: 'qwen-oauth/qwen3-coder-plus', name: 'Qwen3 Coder Plus (Subscription)' },
    { id: 'qwen-oauth/qwen3-max', name: 'Qwen3 Max (Subscription)' },
  ],
};

export async function showModelSelectorForProvider(providerId: string, authMode?: AuthMode): Promise<string | 'back' | undefined> {
  const entry = PROVIDER_LIST.find(p => p.id === providerId);
  const customDef = customProviderFor(providerId);
  const title = `${entry?.name ?? customDef?.name ?? providerId} — models`;
  const loginCatalog = authMode === 'login' ? LOGIN_STATIC_MODELS[providerId] : undefined;

  if (providerId === 'custom') {
    const id = (await askLine(CHROME('  Model id (e.g. openrouter/vendor/model, Enter to cancel): '))).trim();
    return id || undefined;
  }

  let live: LiveModel[] = [];
  // Known providers only fetch when flagged; unknown ids get a best-effort try.
  // .aura.json providers list their declared models instead. Subscription
  // catalogues (Codex, Meta Muse) skip the key-based fetch entirely.
  if (!loginCatalog && !customDef && (entry ? entry.liveFetch === true : true)) {
    const spinner = process.stdout.isTTY
      ? setInterval(() => process.stdout.write(`\r  ${CHROME('◐◓◑◒'[Math.floor(Date.now() / 120) % 4])} Fetching models...`), 120)
      : undefined;
    try {
      live = await withTimeout(fetchLiveModels(providerId), LIVE_FETCH_TIMEOUT_MS, []);
    } finally {
      if (spinner) { clearInterval(spinner); process.stdout.write('\r\x1b[K'); }
    }
  }

  const models: { id: string; label: string; free?: boolean }[] = loginCatalog
    ? loginCatalog.map(m => ({ id: m.id, label: m.name }))
    : customDef
    ? (customDef.models ?? []).map(m => ({ id: customRouteId(customDef, m.id), label: m.name ?? m.id }))
    : live.length > 0
      ? live.map(m => ({ id: m.id, label: m.name ?? m.id, free: m.free }))
      : staticModelsForProvider(providerId).map(m => ({ id: m.id, label: m.name }));

  if (models.length === 0) {
    console.log(TEXT_DIM(`\n  No models found for ${entry?.name ?? providerId} (live fetch empty, no static entries).`));
    const id = (await askLine(CHROME('  Model id (Enter to go back): '))).trim();
    if (!id) return 'back';
    const prefixed = customDef ? customRouteId(customDef, id) : applyRoutePrefix(providerId, id);
    if (prefixed !== id) console.log(TEXT_DIM(`  Routing as ${prefixed}`));
    return prefixed;
  }

  const items: ListItem[] = models.map(m => ({
    label: `${m.label} ${m.id}`,
    render: FG_BRIGHT(m.label)
      + (m.id !== m.label ? TEXT_DIM(`  ${m.id}`) : '')
      + (m.free ? OK(' [free]') : ''),
  }));

  const r = await interactiveList(title, items, { filter: true });
  if (r.kind === 'back') return 'back';
  if (r.kind === 'cancel') return undefined;
  return models[r.index].id;
}

/**
 * Routing prefix the factory expects for models of a given selector provider.
 * A bare id typed on a provider's page gets this prefix so createProvider
 * routes it to that provider's endpoint instead of the OpenAI-compatible
 * default (which 401s against api.openai.com).
 */
const ROUTE_PREFIX: Record<string, string> = {
  vertex: 'vertex/',
  // BytePlus and FPT resell other vendors' models under their own gateway, so
  // their catalogue ids are bare vendor names — "deepseek-v4-flash-ga-260813",
  // "DeepSeek-V4-Flash". Without a prefix those route to DeepSeek's own API
  // with a DeepSeek key, which is the wrong endpoint and the wrong bill.
  byteplus: 'byteplus/',
  fpt: 'fpt/',
  'opencode-zen': 'zen/',
  'opencode-go': 'go-anthropic/',
  openrouter: 'openrouter/',
  nexrouter: 'nexrouter/',
  ollama: 'ollama/',
  lmstudio: 'lmstudio/',
  groq: 'groq/',
  nvidia: 'nvidia/',
  gemini: 'gemini/',
  huggingface: 'huggingface/',
  deepseek: 'deepseek/',
  kimi: 'kimi/',
  qwen: 'qwen/',
  minimax: 'minimax/',
  stepfun: 'stepfun/',
  fireworks: 'fireworks/',
  upstage: 'upstage/',
  arcee: 'arcee/',
  tencent: 'tencent/',
  inception: 'inception/',
  gmi: 'gmi/',
  kilocode: 'kilocode/',
  alibaba: 'alibaba/',
  cerebras: 'cerebras/',
  sambanova: 'sambanova/',
  mistral: 'mistral/',
  together: 'together/',
  nebius: 'nebius/',
  meta: 'meta/',
  cohere: 'cohere/',
  'qwen-oauth': 'qwen-oauth/',
};

/** Prefix a bare model id with its provider's routing prefix when missing.
 *  Exported so the registry-to-routing invariant can be tested. */
export function applyRoutePrefix(providerId: string, id: string): string {
  const prefix = ROUTE_PREFIX[providerId];
  if (!prefix || id.startsWith(prefix)) return id;
  // Already carries some other known routing prefix (user typed it fully) — leave alone.
  if (/^(nexrouter|openrouter|ollama|lmstudio|local|groq|nvidia|gemini|huggingface|deepseek|kimi|qwen|qwen-oauth|qwen-sub|qwen-code|zen|opencode|go-anthropic|zhipu|xiaomi|mimo|xai|minimax|stepfun|fireworks|upstage|arcee|tencent|inception|gmi|kilocode|alibaba|byteplus|fpt|vertex|vertex-google|google-vertex|cerebras|sambanova|mistral|together|nebius|meta|meta-oauth|cohere)\//.test(id)) return id;
  return prefix + id;
}

/** Selector id for a .aura.json provider; `custom:` keeps it clear of built-in ids. */
const CUSTOM_ID_PREFIX = 'custom:';

function customProviderFor(providerId: string): ProviderDef | undefined {
  if (!providerId.startsWith(CUSTOM_ID_PREFIX)) return undefined;
  return getCustomProviders().find(d => CUSTOM_ID_PREFIX + d.name === providerId);
}

/** .aura.json providers as /provider menu entries. */
function customProviderEntries(): ProviderEntry[] {
  return getCustomProviders().map(d => ({
    id: CUSTOM_ID_PREFIX + d.name,
    name: d.name,
    desc: `.aura.json · ${d.baseUrl}`,
    envKey: d.apiKeyEnv,
  }));
}

/**
 * A custom provider's model id with its first routing prefix added when it
 * carries none. Without the prefix the factory never routes to this provider
 * (a bare `deepseek-v4-flash` goes to DeepSeek's own API with a DeepSeek key).
 * Exported for tests.
 */
export function customRouteId(def: Pick<ProviderDef, 'prefixes'>, id: string): string {
  const lower = id.toLowerCase();
  if (def.prefixes.length === 0 || def.prefixes.some(p => lower.startsWith(p.toLowerCase()))) return id;
  return def.prefixes[0] + id;
}

/** Mask a secret: last 6 chars visible, e.g. "sk-or-****9f9802". */
function maskKey(key: string): string {
  if (key.length <= 6) return '****';
  return '****' + key.slice(-6);
}

/** Env var holding a provider's base URL override. */
function baseUrlEnvFor(entry: ProviderEntry): string {
  switch (entry.id) {
    case 'ollama': return 'OLLAMA_BASE_URL';
    case 'lmstudio': return 'LMSTUDIO_BASE_URL';
    case 'glm': return 'ZHIPU_BASE_URL';
    default:
      if (entry.envKey?.endsWith('_API_KEY') || entry.envKey?.endsWith('_API_TOKEN')) {
        return entry.envKey.replace(/_API_(?:KEY|TOKEN)$/, '_BASE_URL');
      }
      return `${entry.id.toUpperCase().replace(/-/g, '_')}_BASE_URL`;
  }
}

/**
 * Read one line from stdin with no echo (API keys). Enter finishes,
 * backspace works, Ctrl-C/ESC cancels (returns undefined).
 * Non-TTY stdin falls back to a plain visible prompt.
 */
async function readHiddenLine(prompt: string): Promise<string | undefined> {
  if (!process.stdin.isTTY) {
    const v = (await askLine(prompt)).trim();
    return v || undefined;
  }
  return new Promise(resolve => {
    process.stdout.write(prompt);
    readline.emitKeypressEvents(process.stdin);
    const wasRaw = process.stdin.isRaw;
    process.stdin.setRawMode(true);
    process.stdin.resume();
    let value = '';
    const done = (result: string | undefined) => {
      process.stdin.removeListener('keypress', onKey);
      process.stdin.setRawMode(wasRaw ?? false);
      process.stdout.write('\n');
      resolve(result);
    };
    const onKey = (str: string | undefined, key: { name?: string; ctrl?: boolean }) => {
      if (key.ctrl && key.name === 'c') return done(undefined);
      if (key.name === 'escape') return done(undefined);
      if (key.name === 'return' || key.name === 'enter') return done(value.trim() || undefined);
      if (key.name === 'backspace') { value = value.slice(0, -1); return; }
      if (str && !key.ctrl && str >= ' ') value += str;
    };
    process.stdin.on('keypress', onKey);
  });
}

/** Wait for a single keypress; returns lowercase key name or char. */
async function readSingleKey(): Promise<string> {
  if (!process.stdin.isTTY) {
    const v = (await askLine('')).trim().toLowerCase();
    return v === '' ? 'escape' : v[0];
  }
  return new Promise(resolve => {
    readline.emitKeypressEvents(process.stdin);
    const wasRaw = process.stdin.isRaw;
    process.stdin.setRawMode(true);
    process.stdin.resume();
    const onKey = (str: string | undefined, key: { name?: string; ctrl?: boolean }) => {
      process.stdin.removeListener('keypress', onKey);
      process.stdin.setRawMode(wasRaw ?? false);
      if (key.ctrl && key.name === 'c') return resolve('escape');
      resolve((key.name ?? str ?? '').toLowerCase());
    };
    process.stdin.on('keypress', onKey);
  });
}

/** [K] Update API key — masked current value, hidden input, agents.env save. */
async function updateApiKeyFlow(entry: ProviderEntry): Promise<void> {
  if (!entry.envKey) {
    console.log(TEXT_DIM(`\n  ${entry.name} needs no API key.\n`));
    return;
  }
  const current = getApiKey(entry.envKey);
  console.log(TEXT_DIM(`\n  ${entry.envKey}: ${current ? maskKey(current) : WARN('not set')}`));
  const key = await readHiddenLine(CHROME(`  New key (hidden, Enter to cancel): `));
  if (!key) {
    console.log(TEXT_DIM('  Unchanged.\n'));
    return;
  }
  const keyErr = validateKeyValue(entry.envKey, key);
  if (keyErr) {
    console.log(WARN(`  ✗ ${keyErr}\n`));
    return;
  }
  saveKey(entry.envKey, key);
  console.log(OK(`  ✓ Key saved`) + TEXT_DIM(` (${entry.envKey} → ~/.aura/keys.json)\n`));
}

/** [U] Change base URL — visible input, agents.env save. */
async function updateBaseUrlFlow(entry: ProviderEntry): Promise<void> {
  if (customProviderFor(entry.id)) {
    console.log(TEXT_DIM(`\n  ${entry.name} is defined in .aura.json — change its "baseUrl" there.\n`));
    return;
  }
  const envVar = baseUrlEnvFor(entry);
  const current = process.env[envVar];
  console.log(TEXT_DIM(`\n  ${envVar}: ${current ?? WARN('not set (provider default)')}`));
  const url = (await askLine(CHROME('  New base URL (Enter to cancel): '))).trim();
  if (!url) {
    console.log(TEXT_DIM('  Unchanged.\n'));
    return;
  }
  const file = saveToAgentsEnv(envVar, url);
  console.log(OK(`  ✓ URL saved`) + TEXT_DIM(` (${envVar} → ${file})\n`));
}

/** Per-provider action submenu: models, the two auth doors, base URL. */
async function providerActionMenu(entry: ProviderEntry): Promise<'models' | 'api' | 'signin' | 'url' | 'back'> {
  const key = entry.envKey ? getApiKey(entry.envKey) : undefined;
  const keyLabel = entry.envKey
    ? (key ? `current: ${maskKey(key)}` : 'not set')
    : 'no key needed';
  process.stdout.write('\x1b[2J\x1b[H');
  console.log(CHROME.bold(`\n  ${entry.name}`));
  console.log(TEXT_DIM(`  ${entry.desc}\n`));
  console.log(`  ${CHROME('[M]')} Browse models`);
  if (entry.envKey) {
    console.log(`  ${CHROME('[A]')} Use API key  ${TEXT_DIM(`(pay as you go · ${keyLabel})`)}`);
  }
  if (entry.loginFamily) {
    console.log(`  ${CHROME('[S]')} Sign in with account  ${TEXT_DIM(`(subscription · ${isSignedIn(entry) ? 'signed in ✓' : 'not signed in'})`)}`);
  }
  console.log(`  ${CHROME('[U]')} Change base URL`);
  console.log(`  ${TEXT_DIM('ESC Back')}\n`);
  for (;;) {
    const k = await readSingleKey();
    if (k === 'm' || k === 'return' || k === 'enter') return 'models';
    if ((k === 'a' || k === 'k') && entry.envKey) return 'api';
    if (k === 's' && entry.loginFamily) return 'signin';
    if (k === 'u') return 'url';
    if (k === 'escape' || k === 'q') return 'back';
  }
}

/**
 * Level 1: full provider list. Configured providers (env key present) show ✓.
 * Selecting a provider opens its action submenu (models / key / URL); ESC
 * anywhere walks back up one level.
 * Returns the finally-chosen model id, or undefined on cancel/ESC.
 */
export async function showProviderSelector(): Promise<string | undefined> {
  for (;;) {
    const providers = [...customProviderEntries(), ...PROVIDER_LIST];
    const items: ListItem[] = providers.map(p => {
      const configured = (p.envKey ? Boolean(getApiKey(p.envKey)) : false) || isSignedIn(p);
      return {
        label: `${p.name} ${p.desc}`,
        render: FG_BRIGHT(p.name.padEnd(28))
          + (configured ? OK('✓ ') : '  ')
          + TEXT_DIM(p.desc),
      };
    });
    const r = await interactiveList('Select provider', items, { filter: true });
    if (r.kind !== 'pick') return undefined;
    const entry = providers[r.index];

    let authMode: AuthMode | undefined;
    submenu: for (;;) {
      const action = await providerActionMenu(entry);
      switch (action) {
        case 'back':
          break submenu;
        case 'api':
          authMode = 'api';
          await updateApiKeyFlow(entry);
          continue;
        case 'signin': {
          authMode = 'login';
          if (!isSignedIn(entry)) await runSignIn(entry);
          continue;
        }
        case 'url':
          await updateBaseUrlFlow(entry);
          continue;
        case 'models': {
          if (entry.loginFamily) {
            // Two doors: pick one when it isn't already settled by what the
            // user has (key only → API, login only → Sign in, both/neither → ask).
            if (!authMode) {
              const hasKey = entry.envKey ? Boolean(getApiKey(entry.envKey)) : false;
              const signed = isSignedIn(entry);
              if (hasKey && signed) {
                authMode = await askAuthChoice(entry);
                if (!authMode) continue;
              } else if (signed) {
                authMode = 'login';
              } else if (hasKey) {
                authMode = 'api';
              } else if (!entry.envKey) {
                authMode = 'login';
                if (!isSignedIn(entry) && !(await runSignIn(entry))) continue;
              } else {
                authMode = await askAuthChoice(entry);
                if (!authMode) continue;
                if (authMode === 'api') {
                  await updateApiKeyFlow(entry);
                  if (!getApiKey(entry.envKey)) continue;
                } else if (!(await runSignIn(entry))) {
                  continue;
                }
              }
            } else if (authMode === 'login' && !isSignedIn(entry)) {
              if (!(await runSignIn(entry))) continue;
            } else if (authMode === 'api' && entry.envKey && !getApiKey(entry.envKey)) {
              await updateApiKeyFlow(entry);
              if (!getApiKey(entry.envKey)) continue;
            }
          } else if (entry.envKey && !getApiKey(entry.envKey)) {
            // Hermes-style: first use of a keyed provider prompts for the key
            // once, stores it, and moves straight on to the live model list.
            console.log(TEXT_DIM(`\n  ${entry.name} needs an API key (${entry.envKey}).`));
            await updateApiKeyFlow(entry);
            if (!getApiKey(entry.envKey)) continue; // declined — back to submenu
          }
          const model = await showModelSelectorForProvider(entry.id, authMode);
          if (model === 'back') continue;
          return model ? applyAuthRoute(entry, authMode, model) : model;
        }
      }
    }
  }
}

/**
 * Interactive recovery for a 401/403 from a provider: offer to update the
 * API key in place (saved to ~/.secrets/agents.env). Returns the new key
 * when one was entered and saved, undefined otherwise.
 */
export async function promptAuthKeyUpdate(model: string): Promise<string | undefined> {
  const envKey = apiKeyEnvVarForModel(model);
  const family = modelProviderFamily(model);
  const label = PROVIDER_LIST.find(p => p.envKey === envKey)?.name ?? family;
  console.log(WARN(`\n  ⚠ API key rejected for ${label}. Press K to update key or ESC to cancel.`));
  const k = await readSingleKey();
  if (k !== 'k') {
    console.log(TEXT_DIM('  Cancelled.\n'));
    return undefined;
  }
  if (!envKey) {
    console.log(TEXT_DIM(`  No API-key env var known for model "${model}" — set it with :apikey instead.\n`));
    return undefined;
  }
  const current = getApiKey(envKey);
  console.log(TEXT_DIM(`  ${envKey}: ${current ? maskKey(current) : 'not set'}`));
  const key = await readHiddenLine(CHROME('  New key (hidden, Enter to cancel): '));
  if (!key) {
    console.log(TEXT_DIM('  Unchanged.\n'));
    return undefined;
  }
  const keyErr = validateKeyValue(envKey, key);
  if (keyErr) {
    console.log(WARN(`  ✗ ${keyErr}\n`));
    return undefined;
  }
  saveKey(envKey, key);
  console.log(OK('  ✓ Key saved') + TEXT_DIM(` (${envKey} → ~/.aura/keys.json)\n`));
  return key;
}

export function layoutColumns<T>(items: T[], cellWidth: number, termWidth: number, indent: number): T[][] {
  const usable = Math.max(cellWidth, termWidth - indent);
  const cols = Math.max(1, Math.floor(usable / cellWidth));
  const rowCount = Math.ceil(items.length / cols);
  const grid: T[][] = [];
  for (let r = 0; r < rowCount; r++) {
    const row: T[] = [];
    for (let c = 0; c < cols; c++) {
      const idx = c * rowCount + r;
      if (idx < items.length) row.push(items[idx]);
    }
    grid.push(row);
  }
  return grid;
}
