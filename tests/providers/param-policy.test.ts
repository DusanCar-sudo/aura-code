import { describe, it, expect } from 'vitest';
import { paramPolicyFor } from '../../src/providers/param-policy.js';
import { OpenAICompatibleProvider } from '../../src/providers/openai-compatible.js';

// ─────────────────────────────────────────────────────────────────────────────
// The bug these guard against:
//
// Aura sends temperature 0.2 and penalties 0.3 by default. Moonshot pins all
// three (temperature 1, penalties 0) and answers anything else with a hard
// 400 — so on Kimi *every* request failed before a token was generated, and a
// plain "hello" came back as "Provider error: HTTP 400: 400 invalid
// temperature: only 1 is allowed for this model".
//
// The walls stand behind each other: correcting temperature alone surfaces
// "invalid presence_penalty: only 0 is allowed" on the next request. Verified
// live against api.moonshot.ai on 2026-09-03.
// ─────────────────────────────────────────────────────────────────────────────

describe('paramPolicyFor', () => {
  it('pins every parameter Moonshot refuses to vary, not just the first one', () => {
    const p = paramPolicyFor({ model: 'kimi/kimi-k3' });
    expect(p).toEqual({ temperature: 1, frequencyPenalty: 0, presencePenalty: 0 });
  });

  it('recognises the endpoint by model prefix, bare model id, or base URL', () => {
    // The factory reaches this provider by all three routes — a `kimi/` id, a
    // bare Moonshot model name, and a custom .aura.json provider that points
    // at the same endpoint under a name of its own.
    for (const target of [
      { model: 'kimi/kimi-k2.6' },
      { model: 'kimi-k3' },
      { model: 'moonshot-v1-8k' },
      { model: 'house-blend', baseUrl: 'https://api.moonshot.ai/v1' },
      { model: 'house-blend', baseUrl: 'https://api.moonshot.cn/v1' },
    ]) {
      expect(paramPolicyFor(target)?.temperature).toBe(1);
    }
  });

  it('leaves every other endpoint alone', () => {
    for (const target of [
      { model: 'deepseek-v4-flash' },
      { model: 'glm-5.3-flash', baseUrl: 'https://api.z.ai/api/paas/v4' },
      { model: 'gpt-4o' },
      {},
    ]) {
      expect(paramPolicyFor(target)).toBeUndefined();
    }
  });
});

describe('OpenAICompatibleProvider sampling parameters', () => {
  /** The fields the provider will actually put on the wire. */
  const sampling = (config: Record<string, unknown>) => {
    const p = new OpenAICompatibleProvider({ apiKey: 'k', ...config } as never) as unknown as {
      temperature: number; frequencyPenalty: number; presencePenalty: number;
    };
    return { temperature: p.temperature, frequency: p.frequencyPenalty, presence: p.presencePenalty };
  };

  it('keeps the code-generation defaults where the endpoint allows them', () => {
    expect(sampling({ model: 'deepseek-v4-flash' }))
      .toEqual({ temperature: 0.2, frequency: 0.3, presence: 0.3 });
  });

  it('applies the whole policy on a pinned endpoint', () => {
    expect(sampling({ model: 'kimi/kimi-k3' }))
      .toEqual({ temperature: 1, frequency: 0, presence: 0 });
  });

  it('lets the policy win over an explicit value, because a rejected request honours nothing', () => {
    expect(sampling({ model: 'kimi/kimi-k3', temperature: 0, frequencyPenalty: 0.5, presencePenalty: 0.5 }))
      .toEqual({ temperature: 1, frequency: 0, presence: 0 });
  });

  it('still honours an explicit value where there is no policy', () => {
    expect(sampling({ model: 'deepseek-v4-flash', temperature: 0.9 }).temperature).toBe(0.9);
  });
});

import { authErrorHint } from '../../src/providers/param-policy.js';

describe('authErrorHint', () => {
  it('recognises a key saved into the wrong provider\'s slot', () => {
    // Seen in the wild: an OpenRouter key under MOONSHOT_API_KEY — every Kimi
    // request 401s with a bare "Invalid Authentication" that says nothing.
    expect(authErrorHint({ model: 'kimi/kimi-k3' }, 'sk-or-v1-6abc…5ed6'))
      .toContain('OpenRouter key');
  });

  it('stays quiet when the key belongs to the provider being called', () => {
    expect(authErrorHint({ model: 'openrouter/moonshotai/kimi-k3' }, 'sk-or-v1-6abc…5ed6'))
      .toBeUndefined();
    // Moonshot's own keys are bare `sk-…` — no prefix matches, no hint.
    expect(authErrorHint({ model: 'kimi/kimi-k3' }, 'sk-0123456789abcdef')).toBeUndefined();
    expect(authErrorHint({ model: 'kimi/kimi-k3' }, undefined)).toBeUndefined();
  });

  it('flags keys containing whitespace as pasted prose', () => {
    expect(authErrorHint({ model: 'openrouter/foo' }, 'and then something pasted'))
      .toContain('whitespace');
  });
});

describe('OpenAICompatibleProvider DashScope thinking toggle', () => {
  /** The `enable_thinking` field the provider will actually put on the wire. */
  const thinking = (config: Record<string, unknown>) => {
    const p = new OpenAICompatibleProvider({ apiKey: 'k', ...config } as never) as unknown as {
      thinkingFields(): Record<string, boolean>;
    };
    return p.thinkingFields();
  };

  const INTL = 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1';
  const CN = 'https://dashscope.aliyuncs.com/compatible-mode/v1';

  it('turns thinking on for hybrid qwen3 models on DashScope', () => {
    // The bug this guards against: DashScope ignores `reasoning_effort`, so
    // without `enable_thinking` the hybrid qwen3 line answers in one shot —
    // the main source of its confabulation on multi-step work.
    expect(thinking({ model: 'qwen3-max', baseUrl: INTL })).toEqual({ enable_thinking: true });
    expect(thinking({ model: 'qwen3-plus', baseUrl: CN })).toEqual({ enable_thinking: true });
    expect(thinking({ model: 'qwen3.8-max', baseUrl: INTL })).toEqual({ enable_thinking: true });
  });

  it('honours an explicit effort rung, and `none` turns thinking off', () => {
    expect(thinking({ model: 'qwen3-max', baseUrl: INTL, reasoningEffort: 'high' }))
      .toEqual({ enable_thinking: true });
    expect(thinking({ model: 'qwen3-max', baseUrl: INTL, reasoningEffort: 'none' }))
      .toEqual({ enable_thinking: false });
  });

  it('sends nothing to non-hybrid models — DashScope 400s on the field there', () => {
    for (const model of ['qwen-max', 'qwen-plus', 'qwen-turbo', 'qwen-long',
      'qwen3-coder-plus', 'qwen2.5-72b-instruct']) {
      expect(thinking({ model, baseUrl: INTL })).toEqual({});
    }
  });

  it('sends nothing off DashScope, even for a qwen3 id', () => {
    // `enable_thinking` is DashScope-only; OpenAI, DeepSeek and local servers
    // would see an unknown field.
    expect(thinking({ model: 'qwen3-max', baseUrl: 'https://api.openai.com/v1' })).toEqual({});
    expect(thinking({ model: 'qwen3-max', baseUrl: 'http://localhost:11434/v1' })).toEqual({});
    expect(thinking({ model: 'qwen3-max' })).toEqual({});
  });
});

describe('OpenAICompatibleProvider 400 param healing', () => {
  it('strips a rejected optional parameter and retries once, remembering it for future turns', async () => {
    const p = new OpenAICompatibleProvider({ apiKey: 'k', model: 'some/model' }) as unknown as {
      complete(system: string, history: unknown[], tools: unknown[]): Promise<{ text: string }>;
      client: { chat: { completions: { create: (body: Record<string, unknown>) => Promise<unknown> } } };
    };
    const seenBodies: Record<string, unknown>[] = [];
    p.client = {
      chat: {
        completions: {
          create: async (body: Record<string, unknown>) => {
            seenBodies.push({ ...body });
            if ('presence_penalty' in body) {
              const err = new Error('Validation: `presence_penalty` is fixed at 0 for this model; received 0.3.') as Error & { status: number };
              err.status = 400;
              throw err;
            }
            return { choices: [{ message: { content: 'ok', tool_calls: [] }, finish_reason: 'stop' }], usage: {} };
          },
        },
      },
    };
    const r1 = await p.complete('sys', [{ role: 'user', content: 'hi' }], []);
    expect(r1.text).toBe('ok');
    expect(seenBodies.length).toBe(2);
    expect('presence_penalty' in seenBodies[0]).toBe(true);
    expect('presence_penalty' in seenBodies[1]).toBe(false);

    // Next turn omits presence_penalty immediately without hitting 400 again.
    const r2 = await p.complete('sys', [{ role: 'user', content: 'hi2' }], []);
    expect(r2.text).toBe('ok');
    expect(seenBodies.length).toBe(3);
    expect('presence_penalty' in seenBodies[2]).toBe(false);
  });

  it('strips image_url parts on 404 "No endpoints found that support image input" and remembers for future turns', async () => {
    const p = new OpenAICompatibleProvider({ apiKey: 'k', model: 'kilocode/kilo-auto/free' }) as unknown as {
      complete(system: string, history: unknown[], tools: unknown[]): Promise<{ text: string }>;
      client: { chat: { completions: { create: (body: Record<string, unknown>) => Promise<unknown> } } };
    };
    const seenBodies: Record<string, unknown>[] = [];
    p.client = {
      chat: {
        completions: {
          create: async (body: Record<string, unknown>) => {
            seenBodies.push(body);
            const raw = JSON.stringify(body.messages);
            if (raw.includes('"image_url"')) {
              const err = new Error('404 No endpoints found that support image input') as Error & { status: number };
              err.status = 404;
              throw err;
            }
            return { choices: [{ message: { content: 'ok', tool_calls: [] }, finish_reason: 'stop' }], usage: {} };
          },
        },
      },
    };
    const imgHistory = [
      { role: 'tool_result', results: [{ id: 'c1', name: 'computer', content: 'screen', images: ['data:image/png;base64,AAA='] }] },
    ];
    const r1 = await p.complete('sys', imgHistory, []);
    expect(r1.text).toBe('ok');
    expect(seenBodies.length).toBe(2);
    expect(JSON.stringify(seenBodies[0].messages)).toContain('"image_url"');
    expect(JSON.stringify(seenBodies[1].messages)).not.toContain('"image_url"');
    expect(JSON.stringify(seenBodies[1].messages)).toContain('[image omitted: endpoint does not support image input]');

    // Next turn with another image strips image_url immediately without hitting 404 again.
    const r2 = await p.complete('sys', [{ role: 'user', content: 'look', images: ['data:image/png;base64,BBB='] }], []);
    expect(r2.text).toBe('ok');
    expect(seenBodies.length).toBe(3);
    expect(JSON.stringify(seenBodies[2].messages)).not.toContain('"image_url"');
  });

  it('does not swallow unrelated 404 errors', async () => {
    const p = new OpenAICompatibleProvider({ apiKey: 'k', model: 'some/model' }) as unknown as {
      complete(system: string, history: unknown[], tools: unknown[]): Promise<{ text: string }>;
      client: { chat: { completions: { create: (body: Record<string, unknown>) => Promise<unknown> } } };
    };
    p.client = {
      chat: {
        completions: {
          create: async () => {
            const err = new Error('404 Model not found') as Error & { status: number };
            err.status = 404;
            throw err;
          },
        },
      },
    };
    await expect(p.complete('sys', [{ role: 'user', content: 'hi', images: ['data:image/png;base64,AAA='] }], []))
      .rejects.toThrow('404 Model not found');
  });
});
