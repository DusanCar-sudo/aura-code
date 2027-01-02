/**
 * Provider registry — all supported LLM providers with their endpoints,
 * models, env var keys, and signup URLs.
 *
 * Used by the provider wizard to let users interactively configure their
 * provider without manual env vars or --base-url flags.
 */
import { getApiKey } from '../util/env.js';
import { loadGlobalConfig } from './global-config.js';

export interface ProviderModel {
  id: string;
  label: string;
  speed: string;
  contextWindow: number;
}

export interface ProviderEntry {
  name: string;
  baseUrl: string;
  envKey: string | null;
  signupUrl: string;
  models: ProviderModel[];
}

// ─────────────────────────────────────────────────────────────────────────────
// Registry
// ─────────────────────────────────────────────────────────────────────────────

export const PROVIDER_REGISTRY: ProviderEntry[] = [
  {
    name: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    envKey: 'DEEPSEEK_API_KEY',
    signupUrl: 'https://platform.deepseek.com/api_keys',
    models: [
      { id: 'deepseek-flash', label: 'DeepSeek V4.1 Flash 1214', speed: 'Fast · current', contextWindow: 1_000_000 },
      { id: 'deepseek-v4.1-flash', label: 'DeepSeek V4.1 Flash 1214 (alias)', speed: 'Fast', contextWindow: 1_000_000 },
      { id: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro', speed: 'Powerful', contextWindow: 1_000_000 },
      { id: 'deepseek-v4-flash', label: 'DeepSeek V4 Flash (legacy route)', speed: 'Fast', contextWindow: 1_000_000 },
      // Vision + reasoning. Experimental build, so the context window is the
      // conservative documented figure rather than flash's 1M. Note it spends
      // completion budget on reasoning tokens before emitting any content — a
      // small max_tokens comes back empty, not short.
      { id: 'deepseek-v4-flash-vision-exp', label: 'DeepSeek V4 Flash Vision (exp)', speed: 'Vision · reasoning', contextWindow: 128_000 },
    ],
  },
  {
    name: 'Anthropic (Claude)',
    baseUrl: 'https://api.anthropic.com',
    envKey: 'ANTHROPIC_API_KEY',
    signupUrl: 'https://console.anthropic.com/settings/keys',
    models: [
      // Current lineup. The 4.5 snapshot ids (claude-sonnet-4-5-20251001)
      // are no longer served — they were left over from the previous
      // generation. Context windows are the figures OpenRouter publishes for
      // the same models (checked 2026-11-28); the direct API was not
      // re-probed because this machine's ANTHROPIC_API_KEY is 401.
      { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', speed: 'Powerful · flagship', contextWindow: 1_000_000 },
      { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', speed: 'Fast · workhorse', contextWindow: 1_000_000 },
      { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5', speed: 'Fastest · cheap', contextWindow: 1_000_000 },
      { id: 'claude-fable-5.2', label: 'Claude Fable 5.2', speed: 'Powerful · long context', contextWindow: 1_000_000 },
      { id: 'claude-opus-5', label: 'Claude Opus 5', speed: 'Powerful · previous flagship', contextWindow: 1_000_000 },
      { id: 'claude-sonnet-5', label: 'Claude Sonnet 5', speed: 'Fast · balanced', contextWindow: 1_000_000 },
    ],
  },
  {
    name: 'OpenAI (GPT)',
    baseUrl: 'https://api.openai.com/v1',
    envKey: 'OPENAI_API_KEY',
    signupUrl: 'https://platform.openai.com/api-keys',
    // Every id below is one the key's own /v1/models returned on 2026-11-28.
    // gpt-4o / gpt-4o-mini / o1 are gone from that endpoint and are dropped
    // rather than offered as models that 404.
    models: [
      { id: 'gpt-6.2-astra', label: 'GPT-6.2 Astra', speed: 'Powerful · flagship', contextWindow: 1_050_000 },
      { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', speed: 'Balanced · 1M context', contextWindow: 1_050_000 },
      { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra', speed: 'Powerful · 1M context', contextWindow: 1_050_000 },
      { id: 'gpt-5.6-terra', label: 'GPT-5.6 Terra', speed: 'Balanced · value', contextWindow: 1_050_000 },
      { id: 'gpt-5.5', label: 'GPT-5.5', speed: 'Fast · cheap', contextWindow: 1_050_000 },
      { id: 'gpt-5.4', label: 'GPT-5.4', speed: 'Fast · cheap', contextWindow: 400_000 },
      { id: 'gpt-5.4-mini', label: 'GPT-5.4 Mini', speed: 'Fastest · cheap', contextWindow: 400_000 },
    ],
  },
  {
    name: 'Google (Gemini)',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    envKey: 'GOOGLE_API_KEY',
    signupUrl: 'https://aistudio.google.com/apikey',
    // The 2.5 line still appears in Google's /models listing but answers
    // generateContent with 404 "no longer available to new users" — a listing
    // is not an entitlement. Every id below was re-probed with a live
    // generateContent call on 2026-11-28 (429 quota and 503 high-demand both
    // mean the model exists; only 404 would mean it does not).
    models: [
      { id: 'gemini-4-neon', label: 'Gemini 4 Neon', speed: 'Powerful · flagship', contextWindow: 1_048_576 },
      { id: 'gemini-4-argon', label: 'Gemini 4 Argon', speed: 'Balanced · reasoning', contextWindow: 1_048_576 },
      { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon', speed: 'Balanced · fast', contextWindow: 1_048_576 },
      { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', speed: 'Fast · cheap', contextWindow: 1_048_576 },
      { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', speed: 'Fast · cheap', contextWindow: 1_048_576 },
      { id: 'gemini-3.7-flash', label: 'Gemini 3.7 Flash', speed: 'Fast', contextWindow: 1_048_576 },
      { id: 'gemini-3.6-flash', label: 'Gemini 3.6 Flash', speed: 'Fast', contextWindow: 1_048_576 },
      { id: 'gemini-pro-latest', label: 'Gemini Pro (latest)', speed: 'Powerful', contextWindow: 1_000_000 },
      { id: 'gemini-3.1-pro-preview', label: 'Gemini 3.1 Pro (preview)', speed: 'Powerful · reasoning', contextWindow: 1_000_000 },
      { id: 'gemini-3.5-flash', label: 'Gemini 3.5 Flash', speed: 'Fast', contextWindow: 1_000_000 },
      { id: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash Lite', speed: 'Fastest · cheap', contextWindow: 1_000_000 },
      { id: 'gemini-3.1-flash-lite', label: 'Gemini 3.1 Flash Lite', speed: 'Fast · cheap', contextWindow: 1_000_000 },
    ],
  },
  {
    name: 'Google Vertex AI',
    baseUrl: 'https://aiplatform.googleapis.com',
    envKey: 'GOOGLE_VERTEX_ACCESS_TOKEN',
    signupUrl: 'https://console.cloud.google.com/vertex-ai',
    models: [
      { id: 'vertex/gemini-3.6-flash', label: 'Gemini 3.6 Flash (Vertex)', speed: 'Fast', contextWindow: 1_000_000 },
      { id: 'vertex/gemini-3.1-pro-preview', label: 'Gemini 3.1 Pro (Vertex)', speed: 'Powerful · reasoning', contextWindow: 1_000_000 },
      { id: 'vertex/gemini-pro-latest', label: 'Gemini Pro (Vertex)', speed: 'Powerful', contextWindow: 1_000_000 },
      { id: 'vertex/gemini-3.5-flash', label: 'Gemini 3.5 Flash (Vertex)', speed: 'Fast', contextWindow: 1_000_000 },
    ],
  },
  {
    name: 'Xiaomi MiMo',
    envKey: 'XIAOMI_API_KEY',
    baseUrl: 'https://token-plan-sgp.xiaomimimo.com/v1',
    signupUrl: 'https://platform.xiaomimimo.com/#/console/api-keys',
    models: [
      // 2.6 is the current Token Plan generation; mimo-v2-flash (the old
      // default) now answers 400 "Not supported model" and is not listed.
      { id: 'mimo-v2.6-pro', label: 'MiMo V2.6 Pro', speed: 'Powerful · Token Plan', contextWindow: 1_048_576 },
      { id: 'mimo-v2.6-flash', label: 'MiMo V2.6 Flash', speed: 'Fast · Token Plan', contextWindow: 1_048_576 },
      { id: 'mimo-v2.5-pro', label: 'MiMo V2.5 Pro', speed: 'Powerful · Token Plan', contextWindow: 1_048_576 },
      { id: 'mimo-v2.5', label: 'MiMo V2.5', speed: 'Fast · Token Plan', contextWindow: 1_048_576 },
    ],
  },
  {
    name: 'NexRouter',
    baseUrl: 'https://api.nexrouter.ai/v1',
    envKey: 'NEXROUTER_API_KEY',
    signupUrl: 'https://nexrouter.ai',
    models: [
      { id: 'nexrouter/claude-fable-5', label: 'Claude Fable 5 (NexRouter)', speed: 'Powerful · flagship', contextWindow: 200_000 },
      { id: 'nexrouter/claude-fable-5-1', label: 'Claude Fable 5.1 (NexRouter)', speed: 'Powerful · flagship', contextWindow: 200_000 },
      { id: 'nexrouter/claude-fable-5-2', label: 'Claude Fable 5.2 (NexRouter)', speed: 'Powerful · 1M context', contextWindow: 1_000_000 },
    ],
  },
  {
    name: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    envKey: 'OPENROUTER_API_KEY',
    signupUrl: 'https://openrouter.ai/keys',
    models: [
      // Free ids verified live 2026-11-05 (all answered, all support tools).
      // The four previously listed here had been retired by OpenRouter, so
      // /models advertised models that could only fail.
      { id: 'openrouter/nvidia/nemotron-3-ultra-550b-a55b:free', label: 'Nemotron 3 Ultra 550B (free)', speed: 'Powerful · free · 1M', contextWindow: 1_000_000 },
      { id: 'openrouter/nvidia/nemotron-3.5-super-vl:free', label: 'Nemotron 3.5 Super VL (free)', speed: 'Fast · free · 1M', contextWindow: 1_000_000 },
      { id: 'openrouter/cohere/north-mini-code:free', label: 'North Mini Code (free)', speed: 'Code · free', contextWindow: 256_000 },
      { id: 'openrouter/dots-studio/dots-3-note-preview:free', label: 'Dots 3 Note (free)', speed: 'Fast · free', contextWindow: 512_000 },
      { id: 'openrouter/recursive/flint-v1.0:free', label: 'Flint v1.0 (free)', speed: 'Fast · free', contextWindow: 262_144 },
      { id: 'openrouter/nvidia/nemotron-3.5-lightning:free', label: 'Nemotron 3.5 Lightning (free)', speed: 'Fast · free · 1M', contextWindow: 1_000_000 },
      { id: 'openrouter/meta-llama/llama-3.3-70b-instruct:free', label: 'Llama 3.3 70B (free)', speed: 'Powerful · free', contextWindow: 128_000 },
      { id: 'openrouter/auto', label: 'Auto (best available)', speed: 'Auto', contextWindow: 128_000 },
    ],
  },
  {
    name: 'Cerebras (Free Wafer-Scale)',
    baseUrl: 'https://api.cerebras.ai/v1',
    envKey: 'CEREBRAS_API_KEY',
    signupUrl: 'https://cloud.cerebras.ai',
    models: [
      { id: 'cerebras/gpt-oss-120b', label: 'GPT OSS 120B (Cerebras)', speed: 'Powerful · free', contextWindow: 128_000 },
      { id: 'cerebras/inkling-2-small', label: 'Inkling 2 Small (Cerebras)', speed: 'Fast · free', contextWindow: 128_000 },
      { id: 'cerebras/qwen-3.8-27b', label: 'Qwen3.8 27B (Cerebras)', speed: 'Fast · free', contextWindow: 128_000 },
    ],
  },
  {
    name: 'SambaNova Cloud (Free Tier)',
    baseUrl: 'https://api.sambanova.ai/v1',
    envKey: 'SAMBANOVA_API_KEY',
    signupUrl: 'https://cloud.sambanova.ai',
    models: [
      { id: 'sambanova/Meta-Llama-3.3-70B-Instruct', label: 'Llama 3.3 70B (Free tier)', speed: 'Ultra-fast · free', contextWindow: 128_000 },
      { id: 'sambanova/DeepSeek-R1-Distill-Llama-70B', label: 'DeepSeek R1 70B (Free tier)', speed: 'Reasoning · free', contextWindow: 128_000 },
      { id: 'sambanova/Meta-Llama-3.1-405B-Instruct', label: 'Llama 3.1 405B (Free tier)', speed: 'Powerful · free', contextWindow: 128_000 },
    ],
  },
  {
    name: 'xAI (Grok)',
    baseUrl: 'https://api.x.ai/v1',
    envKey: 'XAI_API_KEY',
    signupUrl: 'https://console.x.ai',
    models: [
      // grok-2 and the grok-beta / grok-vision-beta pair are gone from the
      // endpoint; 4.5 → 4.7 are the current line (checked 2026-11-28).
      { id: 'grok-4.7', label: 'Grok 4.7', speed: 'Powerful · flagship', contextWindow: 500_000 },
      { id: 'grok-4.6', label: 'Grok 4.6', speed: 'Powerful · fast', contextWindow: 500_000 },
      { id: 'grok-4.5', label: 'Grok 4.5', speed: 'Balanced · cheap', contextWindow: 500_000 },
    ],
  },
  {
    // Free-tier ids churn fast on the Zen gateway: gpt-5-nano now answers 500,
    // and minimax-m2.5-free / nemotron-3-super-free / ling-2.6-flash-free were
    // removed from /models entirely. Every id below was confirmed against a
    // live completion; `aura --models` lists the current set.
    name: 'OpenCode Zen',
    baseUrl: 'https://opencode.ai/zen/v1',
    envKey: 'OPENCODE_API_KEY',
    signupUrl: 'https://opencode.ai',
    models: [
      { id: 'opencode/big-pickle', label: 'Big Pickle (free)', speed: 'Powerful · free', contextWindow: 200_000 },
      { id: 'opencode/deepseek-v4.1-flash-free', label: 'DeepSeek V4.1 Flash 1214 (free)', speed: 'Fast · free', contextWindow: 200_000 },
      { id: 'opencode/mimo-v2.6-flash-free', label: 'MiMo V2.6 Flash (free)', speed: 'Fast · free', contextWindow: 200_000 },
      { id: 'opencode/flint-v1.1-free', label: 'Flint 1.1 (free)', speed: 'Free', contextWindow: 262_144 },
      { id: 'opencode/hy4-flash-free', label: 'HY4 Flash (free)', speed: 'Fast · free', contextWindow: 1_048_576 },
      { id: 'opencode/iceman-free', label: 'Iceman (free)', speed: 'Free', contextWindow: 262_144 },
      { id: 'opencode/deepseek-v4.1-flash', label: 'DeepSeek V4.1 Flash 1214', speed: 'Fast · 1M', contextWindow: 1_000_000 },
      { id: 'opencode/deepseek-v4.1-flash-fast', label: 'DeepSeek V4.1 Flash 1214 Fast', speed: 'Faster · 1M', contextWindow: 1_000_000 },
      { id: 'opencode/deepseek-v4.1-flash-ultra-fast', label: 'DeepSeek V4.1 Flash 1214 Ultra Fast', speed: 'Fastest · 1M', contextWindow: 1_000_000 },
      { id: 'opencode/deepseek-v4-pro', label: 'DeepSeek V4 Pro', speed: 'Powerful · 1M', contextWindow: 1_000_000 },
      { id: 'opencode/claude-sonnet-5-5', label: 'Claude Sonnet 5.5', speed: 'Powerful · 1M', contextWindow: 1_000_000 },
      { id: 'opencode/gpt-5.6-luna', label: 'GPT-5.6 Luna', speed: 'Powerful', contextWindow: 1_050_000 },
      { id: 'opencode/kimi-k3.1-pro', label: 'Kimi K3.1 Pro', speed: 'Powerful · long context', contextWindow: 1_048_576 },
      { id: 'opencode/glm-5.3', label: 'GLM-5.3', speed: 'Powerful · 1M', contextWindow: 1_000_000 },
    ],
  },
  {
    // Same gateway, separate subscription and key. Kept distinct so a Go
    // subscription's balance problems don't read as a broken Zen key.
    name: 'OpenCode Go',
    baseUrl: 'https://opencode.ai/zen/go/v1',
    envKey: 'OPENCODE_GO_API_KEY',
    signupUrl: 'https://opencode.ai',
    models: [
      { id: 'go-anthropic/deepseek-v4.1-flash', label: 'DeepSeek V4.1 Flash 1214 (Go)', speed: 'Fast · 1M · agentic', contextWindow: 1_000_000 },
      { id: 'go-anthropic/deepseek-v4.1-flash-fast', label: 'DeepSeek V4.1 Flash 1214 Fast (Go)', speed: 'Faster · 1M', contextWindow: 1_000_000 },
      { id: 'go-anthropic/deepseek-v4-pro', label: 'DeepSeek V4 Pro (Go)', speed: 'Powerful · 1M', contextWindow: 1_000_000 },
      { id: 'go-anthropic/glm-5.4', label: 'GLM-5.4 (Go)', speed: 'Powerful · coding', contextWindow: 1_000_000 },
      { id: 'go-anthropic/glm-5.3', label: 'GLM-5.3 (Go)', speed: 'Balanced · coding', contextWindow: 1_000_000 },
      { id: 'go-anthropic/glm-5.3-flash', label: 'GLM-5.3 Flash (Go)', speed: 'Fast', contextWindow: 1_000_000 },
      { id: 'go-anthropic/kimi-k3.1-pro', label: 'Kimi K3.1 Pro (Go)', speed: 'Powerful · long context', contextWindow: 1_048_576 },
      { id: 'go-anthropic/claude-haiku-5-5', label: 'Claude Haiku 5.5 (Go)', speed: 'Fast', contextWindow: 1_000_000 },
      { id: 'go-anthropic/gpt-6-luna', label: 'GPT-6 Luna (Go)', speed: 'Powerful', contextWindow: 1_050_000 },
      { id: 'go-anthropic/gemini-4-argon', label: 'Gemini 4 Argon (Go)', speed: 'Powerful', contextWindow: 1_048_576 },
      { id: 'go-anthropic/qwen3.8-max', label: 'Qwen3.8 Max (Go)', speed: 'Powerful', contextWindow: 1_000_000 },
      { id: 'go-anthropic/minimax-m4', label: 'MiniMax M4 (Go)', speed: 'Powerful · agentic', contextWindow: 1_000_000 },
      { id: 'go-anthropic/hy4', label: 'HY4 (Go)', speed: 'Balanced', contextWindow: 1_048_576 },
      { id: 'go-anthropic/subq-savant-1.4-free', label: 'SubQ Savant 1.4 (Go free)', speed: 'Free · long context', contextWindow: 4_194_304 },
    ],
  },
  {
    name: 'NVIDIA NIM',
    baseUrl: 'https://integrate.api.nvidia.com/v1',
    envKey: 'NVIDIA_API_KEY',
    signupUrl: 'https://build.nvidia.com',
    models: [
      { id: 'nvidia/llama-3.1-nemotron-70b-instruct', label: 'Nemotron 70B', speed: 'Powerful', contextWindow: 131_072 },
    ],
  },
  {
    name: 'GLM (Zhipu)',
    // General endpoint as default; the wizard swaps in the Coding Plan
    // endpoint when the user picks that plan.
    baseUrl: 'https://api.z.ai/api/paas/v4',
    envKey: 'ZHIPU_API_KEY',
    signupUrl: 'https://z.ai',
    models: [
      { id: 'glm-5.2', label: 'GLM-5.2', speed: 'Powerful · 1M context', contextWindow: 1_000_000 },
      { id: 'glm-5.1', label: 'GLM-5.1', speed: 'Powerful · agentic', contextWindow: 200_000 },
      { id: 'glm-5',   label: 'GLM-5',   speed: 'Powerful · 744B MoE', contextWindow: 200_000 },
    ],
  },
  {
    name: 'Qwen (DashScope)',
    baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    envKey: 'DASHSCOPE_API_KEY',
    signupUrl: 'https://dashscope.console.aliyun.com/',
    models: [
      { id: 'qwen3-coder-plus', label: 'Qwen3 Coder Plus', speed: 'Powerful · code', contextWindow: 128_000 },
      { id: 'qwen3-coder-flash', label: 'Qwen3 Coder Flash', speed: 'Fastest · code', contextWindow: 128_000 },
      { id: 'qwen3-max', label: 'Qwen3 Max', speed: 'Reasoning · flagship', contextWindow: 128_000 },
      { id: 'qwen3-plus', label: 'Qwen3 Plus', speed: 'Fast · balanced', contextWindow: 128_000 },
      { id: 'qwen-max', label: 'Qwen Max', speed: 'Powerful · general', contextWindow: 32_768 },
      { id: 'qwen-plus', label: 'Qwen Plus', speed: 'Fast · general', contextWindow: 128_000 },
      { id: 'qwen-turbo', label: 'Qwen Turbo', speed: 'Fastest · cheap', contextWindow: 128_000 },
      { id: 'qwen-long', label: 'Qwen Long', speed: 'Long context · 1M', contextWindow: 1_000_000 },
      { id: 'qwen2.5-coder-32b-instruct', label: 'Qwen 2.5 Coder 32B', speed: 'Powerful · code', contextWindow: 128_000 },
      { id: 'qwen2.5-72b-instruct', label: 'Qwen 2.5 72B', speed: 'Powerful · general', contextWindow: 128_000 },
    ],
  },
  {
    // chat.qwen.ai Plus/Pro subscription — Qwen Code OAuth, no API key.
    // `aura login qwen` (device flow) or an existing `qwen` CLI login at
    // ~/.qwen/oauth_creds.json. Same Alibaba Qwen vendor as DashScope above.
    name: 'Qwen Code (Subscription)',
    baseUrl: 'https://api.qwen.ai/compatible-mode/v1',
    envKey: null,
    signupUrl: 'https://chat.qwen.ai/?memberPlan=qwen_code&entry=qwen_code&paywallScene=cli',
    models: [
      { id: 'qwen-oauth/qwen3.8-max', label: 'Qwen3.8 Max (subscription)', speed: 'Powerful · 1M', contextWindow: 1_000_000 },
      { id: 'qwen-oauth/qwen3.8-flash', label: 'Qwen3.8 Flash (subscription)', speed: 'Fast · 1M', contextWindow: 1_000_000 },
      { id: 'qwen-oauth/qwen4-max', label: 'Qwen4 Max (subscription)', speed: 'Powerful · 1M', contextWindow: 1_000_000 },
      { id: 'qwen-oauth/qwen3-coder-plus', label: 'Qwen3 Coder Plus (subscription)', speed: 'Code · 128k', contextWindow: 128_000 },
      { id: 'qwen-oauth/qwen3-max', label: 'Qwen3 Max (subscription)', speed: 'Reasoning · 128k', contextWindow: 128_000 },
    ],
  },
  {
    name: 'MiniMax',
    baseUrl: 'https://api.minimax.io/v1',
    envKey: 'MINIMAX_API_KEY',
    signupUrl: 'https://platform.minimax.io/',
    models: [
      { id: 'MiniMax-Text-01', label: 'MiniMax Text-01', speed: 'Powerful · 4M context', contextWindow: 4_000_000 },
      { id: 'MiniMax-M2.5', label: 'MiniMax M2.5', speed: 'Reasoning · flagship', contextWindow: 1_000_000 },
      { id: 'MiniMax-M2.7', label: 'MiniMax M2.7', speed: 'Fast · agentic', contextWindow: 1_000_000 },
      { id: 'MiniMax-M3', label: 'MiniMax M3', speed: 'Powerful · agentic', contextWindow: 1_000_000 },
      { id: 'MiniMax-M2', label: 'MiniMax M2', speed: 'Fast · high speed', contextWindow: 128_000 },
      { id: 'abab6.5s-chat', label: 'MiniMax Abab 6.5s', speed: 'Fast · chat', contextWindow: 245_760 },
    ],
  },
  {
    name: 'Kimi (Moonshot)',
    baseUrl: 'https://api.moonshot.ai/v1',
    envKey: 'MOONSHOT_API_KEY',
    signupUrl: 'https://platform.moonshot.cn/',
    models: [
      { id: 'kimi-k3', label: 'Kimi K3', speed: 'Powerful · agentic', contextWindow: 256_000 },
      { id: 'kimi-k2.7-code', label: 'Kimi K2.7 Code', speed: 'Coding', contextWindow: 256_000 },
      { id: 'kimi-k2.7-code-highspeed', label: 'Kimi K2.7 Code Highspeed', speed: 'Fast · coding', contextWindow: 256_000 },
      { id: 'kimi-k2.6', label: 'Kimi K2.6', speed: 'Balanced', contextWindow: 256_000 },
    ],
  },
  {
    name: 'Groq',
    baseUrl: 'https://api.groq.com/openai/v1',
    envKey: 'GROQ_API_KEY',
    signupUrl: 'https://console.groq.com/keys',
    models: [
      { id: 'llama-3.3-70b-versatile', label: 'Llama 3.3 70B', speed: 'Ultra-fast · 128k', contextWindow: 128_000 },
      { id: 'llama-3.1-8b-instant', label: 'Llama 3.1 8B', speed: 'Instant · 128k', contextWindow: 128_000 },
      { id: 'deepseek-r1-distill-llama-70b', label: 'DeepSeek R1 70B', speed: 'Ultra-fast reasoning', contextWindow: 128_000 },
      { id: 'mixtral-8x7b-32768', label: 'Mixtral 8x7B', speed: 'Fast · MoE', contextWindow: 32_768 },
    ],
  },
  {
    name: 'StepFun',
    baseUrl: 'https://api.stepfun.com/v1',
    envKey: 'STEPFUN_API_KEY',
    signupUrl: 'https://platform.stepfun.com/',
    models: [
      { id: 'step-2-16k', label: 'Step-2 16K', speed: 'Powerful · flagship', contextWindow: 16_384 },
      { id: 'step-1-8k', label: 'Step-1 8K', speed: 'Fast · balanced', contextWindow: 8_192 },
      { id: 'step-1-flash', label: 'Step-1 Flash', speed: 'Fastest · cheap', contextWindow: 8_192 },
    ],
  },
  {
    name: 'Fireworks AI',
    baseUrl: 'https://api.fireworks.ai/inference/v1',
    envKey: 'FIREWORKS_API_KEY',
    signupUrl: 'https://fireworks.ai/api-keys',
    models: [
      { id: 'accounts/fireworks/models/deepseek-r1', label: 'DeepSeek R1', speed: 'Reasoning · fast', contextWindow: 160_000 },
      { id: 'accounts/fireworks/models/deepseek-v3', label: 'DeepSeek V3', speed: 'Powerful · fast', contextWindow: 160_000 },
      { id: 'accounts/fireworks/models/llama-v3p3-70b-instruct', label: 'Llama 3.3 70B', speed: 'Balanced · 128k', contextWindow: 128_000 },
    ],
  },
  {
    name: 'BytePlus ModelArk',
    baseUrl: 'https://ark.ap-southeast.bytepluses.com/api/v3',
    envKey: 'ARK_API_KEY',
    signupUrl: 'https://console.byteplus.com/ark/',
    models: [
      { id: 'deepseek-v4-flash-ga-260731', label: 'DeepSeek V4 Flash GA', speed: 'Fast · GA build', contextWindow: 128_000 },
      { id: 'deepseek-v4-pro-ga-260813', label: 'DeepSeek V4 Pro GA', speed: 'Powerful · GA build', contextWindow: 128_000 },
    ],
  },
  {
    name: 'FPT Cloud AI',
    baseUrl: 'https://mkp-api.fptcloud.com/v1',
    envKey: 'FPT_API_KEY',
    signupUrl: 'https://fptcloud.com/',
    models: [
      { id: 'DeepSeek-V4-Flash', label: 'DeepSeek V4 Flash', speed: 'Fast · marketplace', contextWindow: 64_000 },
      { id: 'GLM-5.2', label: 'GLM-5.2', speed: 'Powerful · marketplace', contextWindow: 64_000 },
      { id: 'Qwen2.5-Coder-32B-Instruct', label: 'Qwen 2.5 Coder 32B', speed: 'Code · marketplace', contextWindow: 32_768 },
    ],
  },
  {
    name: 'Upstage',
    baseUrl: 'https://api.upstage.ai/v1',
    envKey: 'UPSTAGE_API_KEY',
    signupUrl: 'https://console.upstage.ai/',
    models: [
      { id: 'solar-pro', label: 'Solar Pro', speed: 'Powerful · 64k', contextWindow: 64_000 },
      { id: 'solar-mini', label: 'Solar Mini', speed: 'Fast · cheap', contextWindow: 32_768 },
    ],
  },
  {
    name: 'Arcee AI',
    baseUrl: 'https://conductor.arcee.ai/v1',
    envKey: 'ARCEE_API_KEY',
    signupUrl: 'https://app.arcee.ai/',
    models: [
      { id: 'trinity-large-preview', label: 'Trinity Large Preview', speed: 'Powerful · agentic', contextWindow: 128_000 },
      { id: 'arcee-spark', label: 'Arcee Spark', speed: 'Fast · compact', contextWindow: 32_768 },
    ],
  },
  {
    name: 'Tencent TokenHub',
    baseUrl: 'https://tokenhub.tencentmaas.com/v1',
    envKey: 'TENCENT_API_KEY',
    signupUrl: 'https://cloud.tencent.com/',
    models: [
      { id: 'hunyuan-large', label: 'Hunyuan Large', speed: 'Powerful · MoE', contextWindow: 32_768 },
      { id: 'hunyuan-standard', label: 'Hunyuan Standard', speed: 'Balanced · 32k', contextWindow: 32_768 },
    ],
  },
  {
    name: 'Inception',
    baseUrl: 'https://api.inceptionlabs.ai/v1',
    envKey: 'INCEPTION_API_KEY',
    signupUrl: 'https://platform.inceptionlabs.ai/',
    models: [
      { id: 'mercury-3', label: 'Mercury 3', speed: 'Diffusion · fast', contextWindow: 1_000_000 },
      { id: 'mercury-2.5', label: 'Mercury 2.5', speed: 'Diffusion · fast', contextWindow: 260_000 },
    ],
  },
  {
    name: 'GMI Cloud',
    baseUrl: 'https://api.gmi-serving.com/v1',
    envKey: 'GMI_API_KEY',
    signupUrl: 'https://gmicloud.ai/',
    models: [
      { id: 'deepseek-ai/deepseek-r1', label: 'DeepSeek R1', speed: 'Reasoning · direct', contextWindow: 64_000 },
      { id: 'deepseek-ai/deepseek-v3', label: 'DeepSeek V3', speed: 'Powerful · direct', contextWindow: 64_000 },
    ],
  },
  {
    name: 'Kilo Code',
    baseUrl: 'https://api.kilocode.ai/api/openrouter',
    envKey: 'KILOCODE_API_KEY',
    signupUrl: 'https://kilocode.ai/',
    // Kilo Code proxies OpenRouter, so ids are `kilocode/<vendor>/<model>` — the
    // full prefix is required here, otherwise `minimax/…` etc. would route to
    // the direct MiniMax provider instead. The `:free` list rotates on Kilo's
    // side; if one 402s ("add credits / switch to a free model") it was pulled,
    // pick another or run `:model` to see the live list.
    models: [
      { id: 'auto', label: 'Kilo Auto', speed: 'Auto-routed', contextWindow: 128_000 },
      { id: 'kilocode/minimax/minimax-m3:free', label: 'MiniMax M3 (free)', speed: 'Agentic · free · 1M', contextWindow: 1_048_576 },
      { id: 'kilocode/minimax/minimax-m2.7:free', label: 'MiniMax M2.7 (free)', speed: 'Fast agentic · free', contextWindow: 196_608 },
      { id: 'kilocode/nvidia/nemotron-3-ultra-550b-a55b:free', label: 'Nemotron 3 Ultra 550B (free)', speed: 'Powerful · free · 1M', contextWindow: 1_000_000 },
      { id: 'kilocode/nvidia/nemotron-3-super-120b-a12b:free', label: 'Nemotron 3 Super 120B (free)', speed: 'Powerful · free', contextWindow: 262_144 },
      { id: 'kilocode/nvidia/nemotron-3.5-lightning:free', label: 'Nemotron 3.5 Lightning (free)', speed: 'Fast · free · 1M', contextWindow: 1_000_000 },
      { id: 'kilocode/cohere/north-mini-code:free', label: 'North Mini Code (free)', speed: 'Code · free', contextWindow: 256_000 },
      { id: 'kilocode/stepfun/step-3.7-flash:free', label: 'Step 3.7 Flash (free)', speed: 'Fast · free', contextWindow: 262_144 },
      { id: 'kilocode/thinkingmachines/inkling:free', label: 'Inkling (free)', speed: 'Reasoning · free · 1M', contextWindow: 1_048_576 },
    ],
  },
  {
    name: 'Alibaba Cloud Coding Plan',
    baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    envKey: 'ALIBABA_API_KEY',
    signupUrl: 'https://alibabacloud.com/',
    models: [
      { id: 'qwen3-coder-plus', label: 'Qwen3 Coder Plus (Alibaba Plan)', speed: 'Powerful · Coding Tier', contextWindow: 128_000 },
      { id: 'qwen-max', label: 'Qwen Max (Alibaba Plan)', speed: 'Powerful · Coding Tier', contextWindow: 32_768 },
    ],
  },
  {
    name: 'Hugging Face',
    baseUrl: 'https://router.huggingface.co/v1',
    envKey: 'HUGGINGFACE_API_KEY',
    signupUrl: 'https://huggingface.co/settings/tokens',
    models: [
      { id: 'meta-llama/Llama-3.3-70B-Instruct', label: 'Llama 3.3 70B', speed: 'Open · 128k', contextWindow: 128_000 },
      { id: 'deepseek-ai/DeepSeek-R1', label: 'DeepSeek R1', speed: 'Reasoning · open', contextWindow: 128_000 },
      { id: 'Qwen/Qwen2.5-Coder-32B-Instruct', label: 'Qwen 2.5 Coder 32B', speed: 'Code · open', contextWindow: 32_768 },
    ],
  },
  {
    name: 'Mistral AI',
    baseUrl: 'https://api.mistral.ai/v1',
    envKey: 'MISTRAL_API_KEY',
    signupUrl: 'https://console.mistral.ai/',
    models: [
      { id: 'codestral-latest', label: 'Codestral Latest', speed: 'Code · fast', contextWindow: 256_000 },
      { id: 'mistral-large-latest', label: 'Mistral Large Latest', speed: 'Powerful · flagship', contextWindow: 128_000 },
      { id: 'mistral-small-latest', label: 'Mistral Small Latest', speed: 'Fast · cheap', contextWindow: 128_000 },
      { id: 'open-mistral-nemo', label: 'Mistral Nemo', speed: 'Fast · compact', contextWindow: 128_000 },
    ],
  },
  {
    name: 'Together AI',
    baseUrl: 'https://api.together.xyz/v1',
    envKey: 'TOGETHER_API_KEY',
    signupUrl: 'https://api.together.ai/',
    models: [
      { id: 'meta-llama/Llama-3.3-70B-Instruct-Turbo', label: 'Llama 3.3 70B Turbo', speed: 'Fast · 128k', contextWindow: 128_000 },
      { id: 'deepseek-ai/DeepSeek-R1', label: 'DeepSeek R1 (Together)', speed: 'Reasoning · fast', contextWindow: 128_000 },
      { id: 'Qwen/Qwen2.5-Coder-32B-Instruct', label: 'Qwen 2.5 Coder 32B', speed: 'Code · 32k', contextWindow: 32_768 },
    ],
  },
  {
    name: 'Cohere',
    baseUrl: 'https://api.cohere.com/v2',
    envKey: 'COHERE_API_KEY',
    signupUrl: 'https://dashboard.cohere.com/',
    models: [
      { id: 'command-r-plus-08-2024', label: 'Command R+ 08-2024', speed: 'Powerful · 128k', contextWindow: 128_000 },
      { id: 'command-r-08-2024', label: 'Command R 08-2024', speed: 'Fast · 128k', contextWindow: 128_000 },
    ],
  },
  {
    name: 'Aura Free Router',
    baseUrl: 'http://127.0.0.1:8318/v1',
    envKey: null,
    signupUrl: 'https://github.com/DusanCar-sudo/aura-code',
    models: [
      { id: 'free/free-auto', label: 'Free Auto (15-Backend Fallback)', speed: 'Balanced · 100% free', contextWindow: 128_000 },
      { id: 'free/free-smart', label: 'Free Smart (Flagship Reasoning)', speed: 'Best free reasoning/code', contextWindow: 128_000 },
      { id: 'free/free-fast', label: 'Free Fast (Ultra-Low Latency)', speed: 'Fastest free tier', contextWindow: 128_000 },
      { id: 'free/free-vision', label: 'Free Vision (Multimodal)', speed: 'Image + text · free', contextWindow: 128_000 },
    ],
  },
  {
    name: 'TokenHarbor',
    baseUrl: 'https://api.tokenharbor.com/v1',
    envKey: 'TOKENHARBOR_API_KEY',
    signupUrl: 'https://tokenharbor.com',
    models: [
      { id: 'tokenharbor/deepseek/deepseek-r1:free', label: 'DeepSeek R1 (Free)', speed: 'Reasoning · free', contextWindow: 128_000 },
      { id: 'tokenharbor/meta-llama/llama-3.3-70b-instruct:free', label: 'Llama 3.3 70B (Free)', speed: 'General · free', contextWindow: 128_000 },
      { id: 'tokenharbor/qwen/qwen-2.5-coder-32b-instruct:free', label: 'Qwen 2.5 Coder 32B (Free)', speed: 'Code · free', contextWindow: 32_768 },
    ],
  },
  {
    name: 'Ollama (local, free)',
    baseUrl: 'http://localhost:11434/v1',
    envKey: null, // No API key needed
    signupUrl: 'https://ollama.com',
    models: [], // Auto-detect from running Ollama instance
  },
  {
    name: 'OVHcloud AI Endpoints',
    baseUrl: 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1',
    envKey: 'OVH_AI_ENDPOINTS_ACCESS_TOKEN',
    signupUrl: 'https://www.ovhcloud.com/en/public-cloud/ai-endpoints/',
    models: [
      { id: 'ovhcloud/gpt-oss-120b', label: 'GPT OSS 120B (OVHcloud)', speed: 'Flagship', contextWindow: 128_000 },
      { id: 'ovhcloud/gpt-oss-20b', label: 'GPT OSS 20B (OVHcloud)', speed: 'Fast', contextWindow: 128_000 },
    ],
  },
  {
    name: 'Cloudflare Workers AI',
    baseUrl: 'https://api.cloudflare.com/client/v4/accounts/ACCOUNT_ID/ai/v1',
    envKey: 'CLOUDFLARE_API_TOKEN',
    signupUrl: 'https://dash.cloudflare.com/?to=/:account/ai/workers-ai',
    models: [
      { id: 'cloudflare/@cf/meta/llama-3.3-70b-instruct-fp8-fast', label: 'Llama 3.3 70B (Cloudflare)', speed: 'Fast', contextWindow: 128_000 },
    ],
  },
  {
    name: 'Custom endpoint',
    baseUrl: '', // User provides
    envKey: null,
    signupUrl: '',
    models: [], // User provides model ID
  },
];

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Find a provider entry by display name (case-insensitive).
 */
export function findProviderByName(name: string): ProviderEntry | undefined {
  return PROVIDER_REGISTRY.find(p => p.name.toLowerCase() === name.toLowerCase());
}

/**
 * Detect an existing API key for a provider.
 * Checks process.env first, then the global config file.
 */
export function detectExistingKey(provider: ProviderEntry): string | null {
  if (!provider.envKey) return null;

  // 1. Check process.env (canonical + lowercase)
  const envVal = getApiKey(provider.envKey);
  if (envVal) return envVal;

  // 2. Check saved config
  const cfg = loadGlobalConfig();
  if (cfg && cfg.apiKeyEnv === provider.envKey) {
    // The global config stores the env var name, not the key itself.
    // But the provider wizard saves the key to config.json as well.
    // Check if there's a saved key via any saved config mechanism.
    return null;
  }

  return null;
}

/**
 * Get the signup URL for a provider (for display when the user needs a key).
 */
export function getSignupUrl(provider: ProviderEntry): string {
  return provider.signupUrl;
}

/**
 * Mask an API key for safe display — show first 4 + last 4 characters.
 * Keys shorter than 10 chars just show '****'.
 */
export function maskApiKey(key: string): string {
  if (key.length < 10) return '****';
  return `${key.slice(0, 4)}...${key.slice(-4)}`;
}
