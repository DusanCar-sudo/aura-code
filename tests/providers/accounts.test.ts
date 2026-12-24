/**
 * Multi-account wiring: key pools + login subscriptions (milodule3 /
 * leanproiq) shared between Aura Code and Aura Harness via ~/.aura.
 * All stores are redirected to a temp AURA_HOME — never the real one.
 */
import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aura-accounts-'));
const origHome = process.env.AURA_HOME;
process.env.AURA_HOME = home;

const accounts = await import('../../src/providers/accounts.js');
const { ResilientProvider } = await import('../../src/providers/resilient.js');
const { ApiError } = await import('../../src/util/errors.js');
import type { LLMProvider, LLMResponse, StreamChunk, ToolDefinition, HistoryMessage } from '../../src/providers/types.js';

afterAll(() => {
  if (origHome === undefined) delete process.env.AURA_HOME;
  else process.env.AURA_HOME = origHome;
});

function writePools(pools: Record<string, unknown>): void {
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'key_pools.json'), JSON.stringify(pools), { mode: 0o600 });
}

function state(): any {
  try { return JSON.parse(fs.readFileSync(path.join(home, 'key_pool_state.json'), 'utf8')); }
  catch { return {}; }
}

function fakeProvider(name: string, impl: () => Promise<LLMResponse>): LLMProvider {
  return {
    name,
    model: name,
    supportsTools: false,
    complete: async () => impl(),
    stream: async function* (): AsyncGenerator<StreamChunk> {
      const r = await impl();
      yield { type: 'done', response: r } as StreamChunk;
    },
  } as LLMProvider;
}

const okResponse = (text: string): LLMResponse => ({
  text, toolCalls: [], stopReason: 'end_turn',
  usage: { inputTokens: 1, outputTokens: 1 },
} as LLMResponse);

describe('API-key pools (shared ~/.aura/key_pools.json)', () => {
  beforeEach(() => {
    for (const f of ['key_pools.json', 'key_pool_state.json', 'keys.json']) {
      try { fs.unlinkSync(path.join(home, f)); } catch { /* absent */ }
    }
  });

  it('selects the first enabled slot and respects recorded cooldowns', () => {
    writePools({
      DEEPSEEK_API_KEY: [
        { label: 'milodule3@gmail.com', key: 'sk-deepseek-one', enabled: true },
        { label: 'leanproiq@gmail.com', key: 'sk-deepseek-two', enabled: true },
      ],
    });
    expect(accounts.selectPoolKey('DEEPSEEK_API_KEY')).toEqual({ key: 'sk-deepseek-one', label: 'milodule3@gmail.com' });

    // Bench slot one (402 daily) — selection must move to slot two.
    const sw = accounts.reportPoolFailure('DEEPSEEK_API_KEY', 'sk-deepseek-one', 402, 'Insufficient Balance');
    expect(sw?.to).toBe('leanproiq@gmail.com');
    expect(accounts.selectPoolKey('DEEPSEEK_API_KEY')?.key).toBe('sk-deepseek-two');
    expect(state().cooldowns.DEEPSEEK_API_KEY).toBeTruthy();
  });

  it('ignores empty/disabled slots and dedupes identical keys', () => {
    writePools({
      ANTHROPIC_API_KEY: [
        { label: 'milodule3@gmail.com', key: '', enabled: true },
        { label: 'leanproiq@gmail.com', key: 'sk-ant-two', enabled: true },
        { label: 'copy', key: 'sk-ant-two', enabled: true },
        { label: 'off', key: 'sk-ant-off', enabled: false },
      ],
    });
    expect(accounts.configuredPoolSlots('ANTHROPIC_API_KEY')).toEqual([
      { label: 'leanproiq@gmail.com', key: 'sk-ant-two', enabled: true },
    ]);
  });

  it('savePoolKey fills the named Gmail slot without touching the other', () => {
    accounts.savePoolKey('DASHSCOPE_API_KEY', 'leanproiq@gmail.com', 'sk-dashscope-two');
    const slots = accounts.editablePoolSlots('DASHSCOPE_API_KEY');
    const lean = slots.find(s => accounts.normalizeAccountLabel(s.label) === 'leanproiq');
    expect(lean?.key).toBe('sk-dashscope-two');
    expect(accounts.configuredPoolSlots('DASHSCOPE_API_KEY')).toHaveLength(1);
  });

  it('poolStatus never exposes a raw key', () => {
    writePools({ GROQ_API_KEY: [{ label: 'milodule3@gmail.com', key: 'gsk_super_secret_value', enabled: true }] });
    const [s] = accounts.poolStatus('GROQ_API_KEY');
    expect(s!.masked).not.toContain('super_secret');
    expect(s!.state).toBe('active');
  });
});

describe('login subscriptions (per-account stores)', () => {
  beforeEach(() => {
    fs.rmSync(path.join(home, 'accounts'), { recursive: true, force: true });
  });

  it('lists account token files and pins the active label', () => {
    const dir = path.join(home, 'accounts', 'qwen');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'milodule3.json'), JSON.stringify({ access: 'a1' }));
    fs.writeFileSync(path.join(dir, 'leanproiq.json'), JSON.stringify({ access: 'a2' }));
    expect(accounts.listLoginAccounts('qwen')).toEqual(['milodule3', 'leanproiq']);

    accounts.setActiveLoginAccount('qwen', 'leanproiq@gmail.com');
    expect(accounts.pinnedLoginAccount('qwen')).toBe('leanproiq');
    expect(accounts.pickLoginAccount('qwen', ['milodule3', 'leanproiq'])).toBe('leanproiq');
  });

  it('benches a quota-exhausted login account and switches to the next', () => {
    const dir = path.join(home, 'accounts', 'claude');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'milodule3.json'), '{}');
    fs.writeFileSync(path.join(dir, 'leanproiq.json'), '{}');
    const sw = accounts.reportLoginFailure('claude', 'milodule3', ['milodule3', 'leanproiq'], 429, 'usage limit reached');
    expect(sw?.to).toBe('leanproiq');
    expect(accounts.pinnedLoginAccount('claude')).toBe('leanproiq');
    expect(accounts.loginAccountState('claude', 'milodule3')).toMatch(/cooldown/);
  });
});

describe('ResilientProvider quota rotation', () => {
  it('rebuilds the inner provider on the next account after a 402', async () => {
    let builds = 0;
    const failing = fakeProvider('p', async () => {
      throw new ApiError({ message: 'Insufficient Balance', status: 402, provider: 'p' });
    });
    const healthy = fakeProvider('p', async () => okResponse('OK'));
    let rotated = false;
    const provider = new ResilientProvider(failing, {
      maxRetries: 3,
      sleep: async () => {},
      onQuotaFailure: async (err) => {
        if (err.status !== 402) return false;
        rotated = true;
        return true;
      },
      rebuildInner: () => { builds++; return healthy; },
    });
    const res = await provider.complete('sys', [] as HistoryMessage[], [] as ToolDefinition[]);
    expect(res.text).toBe('OK');
    expect(rotated).toBe(true);
    expect(builds).toBe(1);
  });

  it('surfaces the original 402 when no rotation is possible', async () => {
    const failing = fakeProvider('p', async () => {
      throw new ApiError({ message: 'Insufficient Balance', status: 402, provider: 'p' });
    });
    const provider = new ResilientProvider(failing, {
      maxRetries: 3,
      sleep: async () => {},
      onQuotaFailure: async () => false,
      rebuildInner: () => failing,
    });
    await expect(provider.complete('sys', [] as HistoryMessage[], [] as ToolDefinition[]))
      .rejects.toMatchObject({ status: 402 });
  });
});
