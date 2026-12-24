import OpenAI from 'openai';
import { getApiKey } from '../util/env.js';
import { safeParseToolArgs } from '../util/json-repair.js';
import { ThinkTagStripper, readReasoningField, resolveAnswer } from './reasoning.js';
import { getEnv } from '../util/env.js';

/** `AURA_MAX_TOKENS` as a positive integer, or undefined when unset/garbage.
 *  Invalid values are ignored rather than throwing: a typo in an env var should
 *  not stop the CLI from starting. */
export function envMaxTokens(): number | undefined {
  const raw = getEnv('AURA_MAX_TOKENS');
  if (!raw) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
}
import { clampEffort, parseEffort } from './effort.js';
import { sanitizeGoogleParameters } from './google.js';
import { paramPolicyFor, authErrorHint } from './param-policy.js';
import { withIdleTimeout, streamIdleMs, isStreamStalled } from './stream-timeout.js';
import { currentKey } from '../setup/key-store.js';
import type {
  LLMProvider, ProviderConfig, ToolDefinition,
  HistoryMessage, LLMResponse, StreamChunk, ToolCall,
} from './types.js';

export class OpenAICompatibleProvider implements LLMProvider {
  name: string;
  supportsTools = true;
  model: string;

  private client: OpenAI;
  private configuredKey?: string;
  private maxTokens: number;
  private temperature: number;
  private frequencyPenalty: number;
  private presencePenalty: number;
  private reasoningEffort?: string;
  /** DashScope hybrid-thinking toggle (qwen3 on compatible-mode); see thinkingFields(). */
  private enableThinking?: boolean;
  /** Parameters rejected with 400 by this endpoint/model, omitted on retry and future turns. */
  private strippedParams = new Set<string>();
  /** Overrides the stall budget for the first chunk only; see LOCAL_FIRST_CHUNK_MS. */
  firstChunkMs?: number;
  /** Called once per completed stream with where its time went. */
  onStreamStats?: (stats: StreamStats) => void;
  /**
   * Optional external cancellation. Aborts the in-flight request as soon as
   * the signal fires, rather than waiting for the loop's next turn boundary.
   */
  abortSignal?: AbortSignal;
  /** Called once when the first chunk of a stream arrives, with its latency. */
  onFirstChunk?: (ms: number) => void;
  /**
   * Async credential source used when the provider was built without a key —
   * a login-backed family (Nous) whose access token is only valid to fetch at
   * call time. Called once per request, before any send.
   */
  private apiKeyResolver?: () => Promise<string | undefined>;

  constructor(config: ProviderConfig, providerName?: string, apiKeyResolver?: () => Promise<string | undefined>) {
    this.apiKeyResolver = apiKeyResolver;
    this.model = config.model;
    // Reasoning models (GLM-5.x, MiMo, DeepSeek-R, o-series) spend tokens on
    // internal reasoning BEFORE emitting visible content. A small cap suffocates
    // them: budget exhausted mid-think -> finish_reason "length" -> zero output.
    // …and 16384 is itself not always enough. Measured on glm-5.2 via OpenCode Go
    // at effort "max": a request to emit a long stylesheet returned
    // outputTokens=16384, finish_reason "length", and an EMPTY content field —
    // the whole budget went to reasoning and the artefact was never written.
    // That is the failure behind ":designx designs but never builds the page":
    // the short prose (DESIGN.md) fits, the 20 KB document does not, and the
    // agent falls back to assembling the file in fragments. AURA_MAX_TOKENS
    // lifts the ceiling without a code change on models that allow more.
    this.maxTokens = config.maxTokens ?? envMaxTokens() ?? 16384;
    // An explicit effort (--effort / :effort / .aura.json) wins, folded to a
    // rung this endpoint actually accepts — an unknown variant is a 400, not a
    // silent clamp. With nothing set, GLM keeps its long-standing "high"
    // default (see below) and everyone else keeps the provider's own.
    const requested = parseEffort(config.reasoningEffort);
    this.reasoningEffort = requested
      ? clampEffort(requested, { model: config.model, baseUrl: config.baseUrl })
      : deriveProviderName(config) === 'Zhipu' ? 'high' : undefined;
    // DashScope's hybrid qwen3 models think only when told: the OpenAI-shaped
    // `reasoning_effort` above is ignored there, and without `enable_thinking`
    // the model answers in one shot — the main source of its confabulation on
    // multi-step work. An explicit effort rung wins; `none` turns it off.
    // Read the raw request, not the clamped field: `none` folds to `low` on
    // every non-DeepSeek endpoint, which would read as "think".
    this.enableThinking = dashscopeThinking(config, requested);
    // A few endpoints pin these to one value and 400 on anything else, so the
    // policy wins over both the caller's choice and Aura's default: there is
    // no useful sense in which a request that cannot be sent honours it. See
    // param-policy.ts — on Moonshot this is the difference between every
    // request failing and the provider working at all.
    const pinned = paramPolicyFor({ model: config.model, baseUrl: config.baseUrl }) ?? {};
    this.temperature = pinned.temperature ?? config.temperature ?? 0.2;
    // Nonzero penalties discourage degenerate repetition loops (observed live
    // with DeepSeek); 0.3 is conservative enough not to hurt code generation.
    this.frequencyPenalty = pinned.frequencyPenalty ?? config.frequencyPenalty ?? 0.3;
    this.presencePenalty = pinned.presencePenalty ?? config.presencePenalty ?? 0.3;
    this.name = providerName ?? deriveProviderName(config);

    // Kept for the 401 hint only — never logged, never sent anywhere but here.
    this.configuredKey = config.apiKey ?? resolveApiKey(config);
    const resolvedBaseUrl = config.baseUrl ?? resolveBaseUrl(config);
    const isQwenSub = (providerName ?? '') === 'Qwen Code (Subscription)'
      || /api\.qwen\.ai/i.test(resolvedBaseUrl ?? '');
    this.client = new OpenAI({
      // openai v5+ throws on a missing key at construction; v4 sent an empty
      // Bearer. Keyless servers (Ollama, LM Studio) ignore the placeholder,
      // and a server that needs a key still answers 401, which is where the
      // hint below comes in.
      apiKey: this.configuredKey || 'no-key',
      baseURL: resolvedBaseUrl,
      defaultHeaders: {
        'HTTP-Referer': 'https://github.com/DusanCar-sudo/aura-code',
        'X-Title': 'Aura CLI',
        ...(/opencode\.ai\/zen\/go/i.test(resolvedBaseUrl ?? "")
          ? { 'x-opencode-session': process.env.AURA_SESSION_ID || `aura-${process.pid}-${Date.now().toString(36)}` }
          : {}),
        // Aliyun WAF answers 405 + HTML without a QwenCode/… agent.
        ...(isQwenSub ? { 'User-Agent': 'QwenCode/0.5.0 (aura-code)' } : {}),
      },
    });
  }

  /**
   * Penalties, as request fields — omitted entirely when zero.
   *
   * Not cosmetic: Vertex AI rejects a nonzero penalty on the Gemini 3 line with
   * 400 "Penalty is not enabled for this model", and an explicit
   * `frequency_penalty: 0` is noise on every endpoint that does support it,
   * since zero is already the default.
   */
  /**
   * DashScope's thinking toggle, as a request field — omitted entirely when
   * the target is not a DashScope hybrid model. `enable_thinking` is a
   * DashScope-only parameter: sending it to OpenAI, DeepSeek or a local
   * server would be an unknown field, so it is gated on the endpoint, not
   * just the model name.
   */
  private thinkingFields(): Record<string, boolean> {
    if (this.strippedParams.has('enable_thinking')) return {};
    return this.enableThinking === undefined ? {} : { enable_thinking: this.enableThinking };
  }

  private penaltyFields(): Record<string, number> {
    return {
      ...(this.frequencyPenalty && !this.strippedParams.has('frequency_penalty') ? { frequency_penalty: this.frequencyPenalty } : {}),
      ...(this.presencePenalty && !this.strippedParams.has('presence_penalty') ? { presence_penalty: this.presencePenalty } : {}),
    };
  }

  private buildChatParams(
    messages: OpenAI.ChatCompletionMessageParam[],
    tools: ToolDefinition[],
    stream: boolean,
  ): Record<string, unknown> {
    const finalMessages = this.strippedParams.has('image_url') ? stripImageParts(messages) : messages;
    return {
      model: this.model,
      max_tokens: this.maxTokens,
      ...(this.strippedParams.has('temperature') ? {} : { temperature: this.temperature }),
      ...this.penaltyFields(),
      tools: tools.length > 0 ? tools.map(t => toOpenAITool(t, this.model)) : undefined,
      messages: finalMessages,
      ...(stream
        ? {
            stream: true,
            ...(this.strippedParams.has('stream_options') ? {} : { stream_options: { include_usage: true } }),
          }
        : {}),
      // GLM defaults to "max" thinking effort (~85k reasoning tokens per Z.ai's
      // own benchmarks) before writing any visible content. "high" keeps useful
      // reasoning for code quality while roughly halving that token burn.
      ...(this.reasoningEffort && !this.strippedParams.has('reasoning_effort') ? { reasoning_effort: this.reasoningEffort } : {}),
      ...this.thinkingFields(),
    };
  }

  /**
   * Self-heal HTTP 400/404 responses that reject an optional parameter (e.g.
   * `presence_penalty` fixed at 0, unsupported `reasoning_effort`, or `image_url`
   * parts on a text-only endpoint) by caching the stripped parameter for this
   * provider instance and retrying once per rejected field.
   */
  private async createWithParamHealing<T>(
    makeParams: () => Record<string, unknown>,
    call: (params: Record<string, unknown>) => Promise<T>,
  ): Promise<T> {
    const healable = [
      'presence_penalty',
      'frequency_penalty',
      'temperature',
      'reasoning_effort',
      'enable_thinking',
      'stream_options',
    ] as const;
    const maxAttempts = healable.length + 1;
    for (let attempt = 0; attempt <= maxAttempts; attempt++) {
      const params = makeParams();
      try {
        return await this.withAuthHint(call(params));
      } catch (err) {
        const status = (err as { status?: number }).status;
        if ((status !== 400 && status !== 404) || attempt === maxAttempts) throw err;
        const msg = String(
          (err as { error?: { message?: string }; message?: string }).error?.message
          ?? (err as { message?: string }).message
          ?? '',
        );
        if (
          !this.strippedParams.has('image_url')
          && Array.isArray(params.messages)
          && hasImageParts(params.messages as OpenAI.ChatCompletionMessageParam[])
          && /image\s*input|support.*image|does not support image|multimodal/i.test(msg)
        ) {
          this.strippedParams.add('image_url');
          continue;
        }
        if (status !== 400) throw err;
        const rejected = healable.find(
          (p) => !this.strippedParams.has(p) && Object.prototype.hasOwnProperty.call(params, p) && new RegExp(`\\b${p}\\b`, 'i').test(msg),
        );
        if (!rejected) throw err;
        this.strippedParams.add(rejected);
      }
    }
    throw new Error('Unreachable');
  }

  async complete(
    system: string,
    history: HistoryMessage[],
    tools: ToolDefinition[],
  ): Promise<LLMResponse> {
    const messages = toOpenAIMessages(system, history);
    await this.applyAuth();
    const response = await this.createWithParamHealing(
      () => this.buildChatParams(messages, tools, false),
      (params) => this.client.chat.completions.create(
        params as unknown as OpenAI.ChatCompletionCreateParamsNonStreaming,
        { signal: this.abortSignal },
      ),
    );
    return fromOpenAIResponse(response);
  }

  /**
   * Swap in a replacement key when keys.json has replaced the one this
   * provider was built with — e.g. another session saved a new key with
   * :apikey. Without this a running session kept sending the dead key until
   * it was restarted.
   */
  private syncKey(): void {
    if (!this.configuredKey) return;
    const k = currentKey(this.configuredKey);
    if (k === this.configuredKey) return;
    this.configuredKey = k;
    this.client.apiKey = k;
  }

  /**
   * Resolve a login-backed credential (if this provider has one), then run the
   * usual keys.json sync. The resolver runs per call, not once at construction:
   * an OAuth access token expires while a session is open, and the refresh it
   * triggers must happen before the request that needs the fresh value.
   */
  private async applyAuth(): Promise<void> {
    if (this.apiKeyResolver) {
      const k = await this.apiKeyResolver();
      if (k) {
        this.configuredKey = k;
        this.client.apiKey = k;
      }
    }
    this.syncKey();
  }

  /**
   * Append the wrong-slot hint to a 401, when the stored key's prefix gives
   * one. The endpoint's own text — "Invalid Authentication" — cannot tell an
   * operator anything, and the mistake it actually points at (an OpenRouter
   * key under MOONSHOT_API_KEY) is visible from here alone.
   */
  private async withAuthHint<T>(p: Promise<T>): Promise<T> {
    try {
      return await p;
    } catch (e) {
      const status = (e as { status?: number }).status;
      if (status === 401) {
        const hint = authErrorHint({ model: this.model, baseUrl: this.client.baseURL }, this.configuredKey);
        if (hint) {
          const err = new Error(`401 — ${hint}`, { cause: e }) as Error & { status?: number };
          err.status = 401;
          throw err;
        }
      }
      throw e;
    }
  }

  /**
   * A stalled stream is retried exactly once, and only when nothing has
   * reached the consumer yet. Once text has been yielded, the loop has already
   * accumulated it and displayed it — re-running the request would append a
   * second full response, corrupting both the transcript and the token count.
   * In that case the stall surfaces as an error instead, which the agent loop
   * reports as a provider failure rather than hanging forever.
   */
  async *stream(
    system: string,
    history: HistoryMessage[],
    tools: ToolDefinition[],
  ): AsyncGenerator<StreamChunk> {
    let delivered = 0;
    try {
      for await (const chunk of this.streamOnce(system, history, tools)) {
        delivered++;
        yield chunk;
      }
      return;
    } catch (err) {
      if (!isStreamStalled(err) || delivered > 0) throw err;
    }
    // Nothing was delivered, so this retry cannot duplicate output.
    yield* this.streamOnce(system, history, tools);
  }

  private async *streamOnce(
    system: string,
    history: HistoryMessage[],
    tools: ToolDefinition[],
  ): AsyncGenerator<StreamChunk> {
    const messages = toOpenAIMessages(system, history);
    // Lets the idle guard tear down the socket instead of leaking it.
    const controller = new AbortController();
    const externalAbort = this.abortSignal;
    const onExternalAbort = () => controller.abort();
    if (externalAbort) {
      if (externalAbort.aborted) controller.abort();
      else externalAbort.addEventListener('abort', onExternalAbort, { once: true });
    }
    await this.applyAuth();
    const startedAt = Date.now();
    const rawStream = await this.createWithParamHealing(
      () => this.buildChatParams(messages, tools, true),
      (params) => this.client.chat.completions.create(
        params as unknown as OpenAI.ChatCompletionCreateParamsStreaming,
        { signal: controller.signal },
      ),
    );
    const stream = withIdleTimeout(rawStream, {
      idleMs: streamIdleMs(),
      firstChunkMs: this.firstChunkMs,
      onStall: () => controller.abort(),
    });
    let firstChunkAt: number | undefined;
    let firstChunkNotified = false;
    let firstAnswerAt: number | undefined;
    let reasoningTokens: number | undefined;

    let textBuffer = '';
    let reasoningBuffer = '';
    const stripper = new ThinkTagStripper();
    const toolCallBuilders: Map<number, { id: string; name: string; args: string }> = new Map();
    let usage: { inputTokens: number; outputTokens: number } | undefined;
    let finishReason: string | undefined;
    // AURA_DEBUG_CACHE prints one line per API call. Some providers attach
    // `usage` to every streamed chunk, so without this the same figures
    // scrolled dozens of times per response and buried the actual output.
    let loggedCacheDebug = false;

    // A consumer that stops early — the repetition guard cutting off a reply
    // that collapsed into a loop — returns this generator, running this finally.
    // Without the abort the request stays open and the provider keeps generating
    // (and billing) the rest of its max_tokens into a socket nobody reads.
    let drained = false;
    try {
    // CRITICAL: do NOT return early when finish_reason arrives.
    // With stream_options.include_usage, OpenAI sends a trailing usage-only
    // chunk AFTER the finish_reason chunk. Returning early drops it -- usage
    // stays undefined, token/cost accounting reads 0, and compaction never
    // fires. Drain the entire stream, then finalize.
    for await (const chunk of stream) {
      firstChunkAt ??= Date.now();
      if (!firstChunkNotified) {
        firstChunkNotified = true;
        this.onFirstChunk?.(firstChunkAt - startedAt);
      }
      if (chunk.usage) {
        const { cacheHit, cacheMiss, reported } = readCacheStats(chunk.usage);
        usage = {
          inputTokens: chunk.usage.prompt_tokens ?? 0,
          outputTokens: chunk.usage.completion_tokens ?? 0,
          ...(cacheHit > 0 ? { cachedTokens: cacheHit } : {}),
        };
        reasoningTokens = chunk.usage.completion_tokens_details?.reasoning_tokens ?? reasoningTokens;
        // Only when the provider actually reported cache figures: otherwise
        // `miss` is inferred from the prompt size and printing it would imply
        // a measured miss where nothing was measured at all.
        if (process.env.AURA_DEBUG_CACHE && reported && !loggedCacheDebug) {
          loggedCacheDebug = true;
          console.error(`[cache] hit=${cacheHit} miss=${cacheMiss} input=${chunk.usage.prompt_tokens ?? 0}`);
        }
      }

      const choice = chunk.choices[0];
      if (choice?.finish_reason) {
        finishReason = choice.finish_reason;
      }

      const delta = choice?.delta;
      if (!delta) continue;

      // Reasoning models split chain-of-thought off into its own field and
      // leave `content` empty until thinking ends. Collect it — never render
      // it — so a response whose budget went entirely to thinking still has
      // something to fall back on instead of surfacing as an empty answer.
      reasoningBuffer += readReasoningField(delta);

      if (delta.content || delta.tool_calls?.length) firstAnswerAt ??= Date.now();
      if (delta.content) {
        // Other stacks put the same trace in-band as <think>…</think>; strip
        // it here rather than leaking it into the visible answer.
        const visible = stripper.push(delta.content);
        if (visible) {
          textBuffer += visible;
          yield { type: 'text', text: visible };
        }
      }

      for (const tc of delta.tool_calls ?? []) {
        if (!toolCallBuilders.has(tc.index)) {
          const id = tc.id ?? `tc_${tc.index}`;
          const name = tc.function?.name ?? '';
          toolCallBuilders.set(tc.index, { id, name, args: '' });
          yield { type: 'tool_start', id, name };
        }
        const builder = toolCallBuilders.get(tc.index)!;
        if (tc.function?.arguments) {
          builder.args += tc.function.arguments;
          yield { type: 'tool_input', id: builder.id, partial: tc.function.arguments };
        }
      }
    }
    drained = true;
    } finally {
      externalAbort?.removeEventListener('abort', onExternalAbort);
      // Only when the consumer walked away mid-stream; aborting a request that
      // already finished would be a no-op at best and an error at worst.
      if (!drained) controller.abort();
    }

    // Release anything the tag stripper was holding back (a chunk boundary
    // mid-tag), then decide what the answer actually is.
    const tail = stripper.flush();
    if (tail) {
      textBuffer += tail;
      yield { type: 'text', text: tail };
    }
    const reasoning = reasoningBuffer + stripper.reasoningText;
    const answer = resolveAnswer(textBuffer, reasoning);
    if (answer !== textBuffer) {
      // Content-only-in-reasoning: nothing was streamed to the display, so
      // emit the fallback now rather than completing with a blank screen.
      yield { type: 'text', text: answer };
    }

    if (this.onStreamStats) {
      const endedAt = Date.now();
      this.onStreamStats({
        promptTokens: usage?.inputTokens,
        outputTokens: usage?.outputTokens,
        firstChunkMs: (firstChunkAt ?? endedAt) - startedAt,
        firstAnswerMs: firstAnswerAt === undefined ? undefined : firstAnswerAt - startedAt,
        totalMs: endedAt - startedAt,
        reasoningChars: reasoning.length,
        reasoningTokens,
      });
    }

    const calls: ToolCall[] = [];
    for (const [, b] of toolCallBuilders) {
      const input: Record<string, unknown> = safeParseToolArgs(b.args);
      const call: ToolCall = { id: b.id, name: b.name, input };
      calls.push(call);
      yield { type: 'tool_end', call };
    }

    // Map finish_reason -> stopReason. "length" means the response was
    // TRUNCATED by max_tokens -- it must never be mislabeled as a clean "done".
    const stopReason =
      finishReason === 'tool_calls' ? 'tools' :
      finishReason === 'length' ? 'limit' : 'done';

    yield {
      type: 'done',
      response: {
        text: answer,
        toolCalls: calls,
        stopReason,
        usage,
      },
    };
  }
}

// -- Conversion helpers ------------------------------------------------------

export function toOpenAITool(t: ToolDefinition, model = ''): OpenAI.ChatCompletionTool {
  const isGemini = model.toLowerCase().includes('gemini');
  return {
    type: 'function',
    function: {
      name: t.name,
      description: t.description,
      parameters: isGemini ? sanitizeGoogleParameters(t.parameters) : t.parameters,
    },
  };
}

function hasImageParts(messages: OpenAI.ChatCompletionMessageParam[]): boolean {
  return messages.some(
    (m) => Array.isArray(m.content) && m.content.some((p) => (p as { type?: string }).type === 'image_url'),
  );
}

function stripImageParts(messages: OpenAI.ChatCompletionMessageParam[]): OpenAI.ChatCompletionMessageParam[] {
  return messages.map((m) => {
    if (!Array.isArray(m.content)) return m;
    if (!m.content.some((p) => (p as { type?: string }).type === 'image_url')) return m;
    return {
      ...m,
      content: m.content.map((p) =>
        (p as { type?: string }).type === 'image_url'
          ? { type: 'text' as const, text: '[image omitted: endpoint does not support image input]' }
          : p,
      ),
    } as OpenAI.ChatCompletionMessageParam;
  });
}

/** Exported for tests: the tool_result → wire mapping carries a constraint
 *  (images cannot live in a `role: "tool"` message) that is invisible from the
 *  outside and easy to "simplify" back into a broken state. */
export function toOpenAIMessages(
  system: string,
  history: HistoryMessage[],
): OpenAI.ChatCompletionMessageParam[] {
  const out: OpenAI.ChatCompletionMessageParam[] = [
    { role: 'system', content: system },
  ];

  for (const msg of history) {
    if (msg.role === 'user') {
      if (msg.images && msg.images.length > 0) {
        // Multimodal: images first, then text
        out.push({
          role: 'user',
          content: [
            ...msg.images.map(img => ({
              type: 'image_url' as const,
              image_url: { url: img }
            })),
            { type: 'text' as const, text: msg.content }
          ]
        });
      } else {
        out.push({ role: 'user', content: msg.content });
      }
    } else if (msg.role === 'assistant') {
      if (msg.toolCalls && msg.toolCalls.length > 0) {
        out.push({
          role: 'assistant',
          content: msg.content || null,
          tool_calls: msg.toolCalls.map(tc => {
            let argsStr: string;
            try {
              argsStr = JSON.stringify(tc.input ?? {});
            } catch {
              argsStr = '{}';
            }
            return {
              id: tc.id, type: 'function' as const,
              function: { name: tc.name, arguments: argsStr },
            };
          }),
        });
      } else {
        out.push({ role: 'assistant', content: msg.content });
      }
    } else if (msg.role === 'tool_result') {
      // Images cannot ride in the tool message itself: OpenAI's `role: "tool"`
      // content is text-only, and an image_url part there is rejected. The
      // portable shape every OpenAI-compatible endpoint accepts is the text
      // result followed by a user message carrying the image, so the picture
      // still lands immediately after the call that produced it.
      const pending: OpenAI.ChatCompletionContentPart[] = [];
      for (const r of msg.results) {
        out.push({ role: 'tool', tool_call_id: r.id, content: r.content });
        for (const img of r.images ?? []) {
          pending.push({ type: 'image_url', image_url: { url: img } });
        }
      }
      if (pending.length > 0) {
        const names = msg.results.filter(r => r.images?.length).map(r => r.name).join(', ');
        out.push({
          role: 'user',
          content: [
            ...pending,
            { type: 'text', text: `[image output from ${names}]` },
          ],
        });
      }
    }
  }
  return out;
}

/** Exported so recorded wire fixtures can be replayed through the real parser. */
export function fromOpenAIResponse(response: OpenAI.ChatCompletion): LLMResponse {
  const choice = response.choices[0];
  if (!choice) return { text: '', toolCalls: [], stopReason: 'done' };

  // Same two reasoning shapes as the streaming path — see reasoning.ts.
  const rawContent = choice.message.content ?? '';
  const stripper = new ThinkTagStripper();
  const stripped = stripper.push(rawContent) + stripper.flush();
  const text = resolveAnswer(
    stripped,
    readReasoningField(choice.message) + stripper.reasoningText,
  );
  // openai v5+ also types "custom" (free-text) tool calls; aura only
  // declares function tools, so those are the only ones to read.
  const toolCalls: ToolCall[] = (choice.message.tool_calls ?? []).flatMap(tc => {
    if (tc.type !== 'function') return [];
    const input: Record<string, unknown> = safeParseToolArgs(tc.function.arguments);
    return [{ id: tc.id, name: tc.function.name, input }];
  });

  const stopReason =
    choice.finish_reason === 'tool_calls' ? 'tools' :
    choice.finish_reason === 'length' ? 'limit' : 'done';

  const u = response.usage;
  if (!u) return { text, toolCalls, stopReason };

  const { cacheHit } = readCacheStats(u);
  return {
    text, toolCalls, stopReason,
    usage: {
      inputTokens: u.prompt_tokens ?? 0,
      outputTokens: u.completion_tokens ?? 0,
      ...(cacheHit > 0 ? { cachedTokens: cacheHit } : {}),
    },
  };
}

/**
 * Read prompt-cache stats from an OpenAI-compatible usage object.
 *
 * Two dialects are in the wild and providers pick one:
 *  - OpenAI standard: `prompt_tokens_details.cached_tokens` (OpenAI itself,
 *    Zhipu/GLM, and most compatible vendors).
 *  - DeepSeek: top-level `prompt_cache_hit_tokens` / `prompt_cache_miss_tokens`.
 *
 * Only the DeepSeek pair used to be read, so every other provider reported no
 * cache hits and costFor billed the whole prompt at the uncached rate — which
 * silently overstated cost by up to ~10x on a cached turn and made it
 * impossible to tell whether caching was working at all.
 *
 * The SDK passes unknown fields through, so both dialects are readable here.
 */
export function readCacheStats(
  usage: OpenAI.CompletionUsage,
): { cacheHit: number; cacheMiss: number; reported: boolean } {
  const u = usage as OpenAI.CompletionUsage & {
    prompt_cache_hit_tokens?: number;
    prompt_cache_miss_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
  };

  // Prefer whichever dialect actually reports a hit; a provider that sends
  // neither yields 0 and cachedTokens stays unset (full-rate billing).
  const standard = u.prompt_tokens_details?.cached_tokens;
  const deepseek = u.prompt_cache_hit_tokens;
  const cacheHit = Math.max(standard ?? 0, deepseek ?? 0);

  const prompt = u.prompt_tokens ?? 0;
  const cacheMiss = u.prompt_cache_miss_tokens ?? Math.max(0, prompt - cacheHit);

  // Whether any cache field was present at all. `cacheMiss` falls back to the
  // whole prompt when nothing was reported, so callers that would otherwise
  // read "miss = 20,940" as a measurement need to tell the two apart — an
  // inferred miss says nothing about whether the provider caches.
  const reported =
    standard !== undefined || deepseek !== undefined || u.prompt_cache_miss_tokens !== undefined;

  return { cacheHit, cacheMiss, reported };
}

// -- Auto-resolution helpers --------------------------------------------------

const DASHSCOPE_HOSTS = ['dashscope-intl.aliyuncs.com', 'dashscope.aliyuncs.com'];

/** True when the request goes to Alibaba's DashScope compatible-mode endpoint. */
function isDashScope(config: ProviderConfig): boolean {
  const url = (config.baseUrl ?? '').toLowerCase();
  return DASHSCOPE_HOSTS.some(h => url.includes(h));
}

/**
 * Whether a DashScope hybrid-thinking model should think on this request.
 *
 * Only the qwen3 line is hybrid: qwen2.5, qwen-max/plus/turbo/long and the
 * coder models are plain instruct models, and DashScope 400s on
 * `enable_thinking` for those — so the field is sent only for qwen3 ids.
 * An explicit effort rung means "think" (the rung itself is ignored by
 * DashScope, but the user's intent is not); `none` means "don't". With no
 * effort set, thinking stays on — that is the whole point of the hybrid
 * line, and the non-thinking path is where the confabulation comes from.
 */
function dashscopeThinking(config: ProviderConfig, effort: string | undefined): boolean | undefined {
  if (!isDashScope(config)) return undefined;
  const model = config.model.trim().toLowerCase();
  if (!/^qwen3([-.]|$)/.test(model)) return undefined;
  // The coder line is instruct-only: DashScope 400s on `enable_thinking`
  // there, so it stays off the wire even though the id starts with qwen3.
  if (model.includes('coder')) return undefined;
  return effort !== 'none';
}

function deriveProviderName(config: ProviderConfig): string {
  const m = config.model.toLowerCase();
  if (config.baseUrl?.includes('openrouter')) return 'OpenRouter';
  if (config.baseUrl?.includes('nexrouter')) return 'NexRouter';
  if (config.baseUrl?.includes('x.ai') || m.includes('grok')) return 'xAI';
  if (config.baseUrl?.includes('api.z.ai') || m.startsWith('glm-')) return 'Zhipu';
  if (config.baseUrl?.includes('localhost') || config.baseUrl?.includes('127.0.0.1')) {
    return config.baseUrl?.includes('11434') ? 'Ollama' : 'Local';
  }
  if (m.startsWith('gpt-') || m.startsWith('o1') || m.startsWith('o3')) return 'OpenAI';
  return 'OpenAI-compatible';
}

function resolveApiKey(config: ProviderConfig): string {
  const m = config.model.toLowerCase();
  if (config.baseUrl?.includes('openrouter')) return getApiKey('OPENROUTER_API_KEY') ?? '';
  if (config.baseUrl?.includes('nexrouter')) return getApiKey('NEXROUTER_API_KEY') ?? '';
  if (config.baseUrl?.includes('x.ai') || m.includes('grok')) return getApiKey('XAI_API_KEY') ?? '';
  if (config.baseUrl?.includes('xiaomimimo') || m.startsWith('mimo-')) return getApiKey('XIAOMI_API_KEY') ?? '';
  if (config.baseUrl?.includes('api.z.ai') || m.startsWith('glm-')) return getApiKey('ZHIPU_API_KEY') ?? '';
  if (config.baseUrl?.includes('localhost') || config.baseUrl?.includes('127.0.0.1')) return 'local';
  if (!config.baseUrl || config.baseUrl.includes('openai.com') || m.startsWith('gpt-') || m.startsWith('o1') || m.startsWith('o3')) {
    return getApiKey('OPENAI_API_KEY') ?? '';
  }
  return '';
}

function resolveBaseUrl(config: ProviderConfig): string | undefined {
  const m = config.model.toLowerCase();
  if (m.includes('grok')) return 'https://api.x.ai/v1';
  return undefined; // default OpenAI
}

/** Timing of one streamed call. firstChunkMs ≈ prefill; firstAnswerMs − firstChunkMs ≈ streamed reasoning. */
export interface StreamStats {
  promptTokens?: number;
  outputTokens?: number;
  firstChunkMs: number;
  firstAnswerMs?: number;
  totalMs: number;
  reasoningChars: number;
  /** completion_tokens_details.reasoning_tokens, when the server reports it (LM Studio does). */
  reasoningTokens?: number;
}
