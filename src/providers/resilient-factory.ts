import type { LLMProvider, ProviderConfig } from './types.js';
import { createProvider, detectProviderKind } from './factory.js';
import { ResilientProvider, type ResilientOptions } from './resilient.js';
import { FallbackChainProvider } from './fallback.js';
import { descriptorFor } from './provider-descriptors.js';
import {
  describeSwitch, listLoginAccounts, pinnedLoginAccount,
  reportLoginFailure, reportPoolFailure,
} from './accounts.js';
import { getLastClaudeLoginLabel, getLastQwenLoginLabel, resetLoginCache } from './login-auth.js';
import { getApiKey } from '../util/env.js';
import type { Display } from '../cli/display.js';

export interface ResilienceConfig {
  /** Requests per minute (0 = unlimited). Default 0. */
  rpm?: number;
  /** Tokens per minute (0 = unlimited). Default 0. */
  tpm?: number;
  /** Burst capacity for the rate limiter. Default rpm/6. */
  burst?: number;
  /** Max retry attempts. Default 5. */
  maxRetries?: number;
  /** Circuit-breaker failure threshold. Default 5. */
  circuitFailureThreshold?: number;
  /** Circuit-breaker cooldown ms. Default 30000. */
  circuitCooldownMs?: number;
  /** Fallback model ids tried in order if the primary exhausts retries. */
  fallbacks?: string[];
}

/** Sensible defaults per provider family. */
const DEFAULTS_BY_KIND: Record<string, Partial<ResilienceConfig>> = {
  google: { rpm: 30, tpm: 1_000_000, burst: 5, maxRetries: 6 },
  anthropic: { rpm: 50, burst: 8, maxRetries: 5 },
  'openai-compatible': { rpm: 60, burst: 10, maxRetries: 5 },
};

/**
 * Build a provider wrapped in resilience + optional fallback chain.
 * The returned object is what the agent loop uses — it doesn't know
 * whether it's wrapped.
 */
/**
 * Multi-account failover for one provider construction: on a quota/auth
 * failure, bench the failing subscription and rebuild on the next healthy
 * one. Covers API-key pools (~/.aura/key_pools.json — DeepSeek, Anthropic,
 * DashScope/Alibaba, …) and login subscriptions (Qwen chat.qwen.ai OAuth,
 * Claude subscription OAuth) with two Gmail accounts each.
 */
function accountRotation(config: ProviderConfig, display?: Display) {
  const model = config.model.toLowerCase();
  const descriptor = descriptorFor(model);
  const envName = descriptor?.apiKeyEnv?.[0];
  const isQwenLogin = model.startsWith('qwen-oauth/') || model.startsWith('qwen-sub/') || model.startsWith('qwen-code/');
  const isClaudeLogin = model.startsWith('claude-oauth/');

  return {
    rebuildInner: () => createProvider(config),
    onQuotaFailure: async (error: { status: number; message: string; provider: string }): Promise<boolean> => {
      if (isQwenLogin) {
        const candidates = listLoginAccounts('qwen');
        if (candidates.length >= 2) {
          const current = getLastQwenLoginLabel() ?? pinnedLoginAccount('qwen') ?? candidates[0]!;
          const sw = reportLoginFailure('qwen', current, candidates, error.status, error.message);
          if (sw) {
            resetLoginCache();
            display?.retry?.({ provider: error.provider, attempt: 0, delayMs: 0, reason: describeSwitch(sw) });
            return true;
          }
          return false;
        }
      }
      if (isClaudeLogin) {
        const candidates = listLoginAccounts('claude');
        if (candidates.length >= 2) {
          const current = getLastClaudeLoginLabel() ?? pinnedLoginAccount('claude') ?? candidates[0]!;
          const sw = reportLoginFailure('claude', current, candidates, error.status, error.message);
          if (sw) {
            resetLoginCache();
            display?.retry?.({ provider: error.provider, attempt: 0, delayMs: 0, reason: describeSwitch(sw) });
            return true;
          }
          return false;
        }
      }
      if (envName && !isClaudeLogin) {
        const current = config.apiKey ?? getApiKey(envName, ...((descriptor?.apiKeyEnv ?? []).slice(1)));
        if (current) {
          const sw = reportPoolFailure(envName, current, error.status, error.message);
          if (sw) {
            display?.retry?.({ provider: error.provider, attempt: 0, delayMs: 0, reason: describeSwitch(sw) });
            return true;
          }
        }
      }
      return false;
    },
  };
}

export function createResilientProvider(
  config: ProviderConfig,
  resilience: ResilienceConfig,
  display?: Display,
): LLMProvider {
  const kind = detectProviderKind(config.model);
  const merged: ResilienceConfig = { ...DEFAULTS_BY_KIND[kind], ...resilience };

  const resilientOpts: ResilientOptions = {
    rpm: merged.rpm,
    tpm: merged.tpm,
    burst: merged.burst,
    maxRetries: config.model.startsWith('codex/') ? resilience.maxRetries ?? 2 : merged.maxRetries,
    circuitFailureThreshold: merged.circuitFailureThreshold,
    circuitCooldownMs: merged.circuitCooldownMs,
    onRetry: ({ provider, attempt, delayMs, error }) => {
      display?.retry?.({
        provider,
        attempt,
        delayMs,
        reason: error.status === 429 ? 'rate limited' :
                error.status === 529 ? 'provider overloaded' :
                error.status === 0   ? 'network error' :
                `HTTP ${error.status}`,
      });
    },
    onRateLimitWait: (provider, waitMs) => {
      // Only surface when the wait is meaningful (>100ms)
      if (waitMs > 100) display?.retry?.({ provider, attempt: 0, delayMs: waitMs, reason: 'pacing' });
    },
    onCircuitChange: (provider, state) => display?.circuit?.({ provider, state }),
    ...accountRotation(config, display),
  };

  const primary = new ResilientProvider(createProvider(config), resilientOpts);
  if (!merged.fallbacks || merged.fallbacks.length === 0) return primary;

  const fallbackProviders: LLMProvider[] = merged.fallbacks.map(model => {
    const fc: ProviderConfig = { ...config, model };
    return new ResilientProvider(createProvider(fc), { ...resilientOpts, ...accountRotation(fc, display) });
  });

  return new FallbackChainProvider([primary, ...fallbackProviders], {
    onFailover: ({ from, to, reason }) => display?.failover?.({ from, to, reason }),
  });
}
