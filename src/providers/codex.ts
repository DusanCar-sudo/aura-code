/**
 * Codex — ChatGPT's OAuth session, spoken to through the Responses API.
 *
 * This is the one transport with no chat/completions fallback: `POST
 * /backend-api/codex/chat/completions` answers 404 and `POST /responses`
 * rejects `stream: false` with "Stream must be set to true" and a non-false
 * `store` with "Store must be set to false". Both are therefore fixed here
 * rather than configurable.
 *
 * Uses Aura’s ChatGPT account pool, with the Codex CLI login as a legacy fallback.
 */
import { codexAccountLabels, coolDownCodexAccount, resolveCodexLogin, type CodexLogin } from './login-auth.js';
import { pickLoginAccount } from './accounts.js';
import { safeParseToolArgs } from '../util/json-repair.js';
import { withIdleTimeout, streamIdleMs, isStreamStalled } from './stream-timeout.js';
import { parseEffort } from './effort.js';
import { ThinkTagStripper, resolveAnswer } from './reasoning.js';
import { envMaxTokens, type StreamStats } from './openai-compatible.js';
import type {
  LLMProvider, ProviderConfig, ToolDefinition,
  HistoryMessage, LLMResponse, StreamChunk, ToolCall,
} from './types.js';

/**
 * Reasoning rungs the Responses API accepts on ChatGPT models.
 *
 * Verified live on gpt-6.2-astra (2026-11-28): low / medium / high / xhigh
 * return 200; `minimal` returns 400 "Unsupported value: 'minimal' is not
 * supported with the 'gpt-6.2-astra' model". So the outer rungs fold inward
 * rather than being sent.
 */
const CODEX_EFFORT: Record<string, string> = {
  none: 'low',
  minimal: 'low',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  max: 'xhigh',
};

/**
 * Fold a requested effort onto a rung Codex will accept, or undefined when
 * no effort was configured at all — an omitted `reasoning` block leaves the
 * model's own default alone instead of pinning it to low.
 */
export function codexEffort(requested: string | undefined): string | undefined {
  if (!requested) return undefined;
  return CODEX_EFFORT[requested] ?? 'medium';
}

/** Chat-completions `content`/`image_url` part. */
type TextPart = { type: 'input_text'; text: string };
type ImagePart = { type: 'input_image'; image_url: string; detail?: 'low' | 'high' | 'auto' };
type OutputTextPart = { type: 'output_text'; text: string };

type InputItem =
  | { role: 'user' | 'assistant'; content: Array<TextPart | ImagePart | OutputTextPart> }
  | { type: 'function_call'; call_id: string; name: string; arguments: string }
  | { type: 'function_call_output'; call_id: string; output: string };

export class CodexProvider implements LLMProvider {
  name = 'Codex (ChatGPT)';
  supportsTools = true;
  model: string;
  /** Endpoint (without `/responses`), exposed so routing tests can read it. */
  readonly baseUrl: string;

  /** Overrides the stall budget for the first chunk only. */
  firstChunkMs?: number;
  /** Called once per completed stream with where its time went. */
  onStreamStats?: (stats: StreamStats) => void;
  /** Called once when the first chunk of a stream arrives, with the latency. */
  onFirstChunk?: (ms: number) => void;
  /** External cancellation, honoured as soon as it fires. */
  abortSignal?: AbortSignal;

  private readonly maxTokens: number;
  private readonly effort?: string;

  constructor(config: ProviderConfig, providerName?: string) {
    this.model = config.model;
    if (providerName) this.name = providerName;
    this.baseUrl = (config.baseUrl ?? '').replace(/\/+$/, '') || 'https://chatgpt.com/backend-api/codex';
    this.maxTokens = config.maxTokens ?? envMaxTokens() ?? 16384;
    const requested = parseEffort(config.reasoningEffort);
    this.effort = codexEffort(requested);
  }

  async complete(
    system: string,
    history: HistoryMessage[],
    tools: ToolDefinition[],
  ): Promise<LLMResponse> {
    let final: LLMResponse | undefined;
    for await (const chunk of this.stream(system, history, tools)) {
      if (chunk.type === 'done') final = chunk.response;
    }
    return final ?? { text: '', toolCalls: [], stopReason: 'done' };
  }

  /**
   * Retried once on a stall, and only when nothing has reached the consumer —
   * same contract as the other adapters: re-running after text has been
   * yielded would duplicate the response.
   */
  async *stream(
    system: string,
    history: HistoryMessage[],
    tools: ToolDefinition[],
  ): AsyncGenerator<StreamChunk> {
    let retriedStall = false;
    const attempted = new Set<string>();
    for (;;) {
      let delivered = false;
      try {
        for await (const chunk of this.streamOnce(system, history, tools, attempted)) {
          delivered = true;
          yield chunk;
        }
        return;
      } catch (err) {
        if (delivered) throw err;
        if (err instanceof CodexAccountStreamError) {
          attempted.add(err.label);
          const remaining = codexAccountLabels().filter(label => !attempted.has(label));
          if (!pickLoginAccount('codex', remaining, false)) throw err;
          continue;
        }
        if (retriedStall || !isStreamStalled(err)) throw err;
        retriedStall = true;
      }
    }
  }

  private async *streamOnce(
    system: string,
    history: HistoryMessage[],
    tools: ToolDefinition[],
    attempted: ReadonlySet<string>,
  ): AsyncGenerator<StreamChunk> {
    const controller = new AbortController();
    const external = this.abortSignal;
    const onExternalAbort = () => controller.abort();
    if (external) {
      if (external.aborted) controller.abort();
      else external.addEventListener('abort', onExternalAbort, { once: true });
    }

    const startedAt = Date.now();
    let res: Response;
    let label: string | undefined;
    try {
      ({ res, label } = await this.send(system, history, tools, controller.signal, attempted));
    } catch (err) {
      external?.removeEventListener('abort', onExternalAbort);
      throw err;
    }
    if (!res.body) {
      emptyStreamCleanup(external, onExternalAbort);
      throw statusError(502, 'Codex returned a response with no body.');
    }

    const events = withIdleTimeout(sseEvents(res.body), {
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
    let usage: LLMResponse['usage'];
    let stopReason: LLMResponse['stopReason'] = 'done';
    const calls: ToolCall[] = [];
    const pending = new Map<string, { id: string; name: string; args: string }>();
    let drained = false;

    try {
      for await (const payload of events) {
        firstChunkAt ??= Date.now();
        if (!firstChunkNotified) {
          firstChunkNotified = true;
          this.onFirstChunk?.(firstChunkAt - startedAt);
        }

        const type = typeof payload?.type === 'string' ? payload.type : '';
        if (type === 'response.output_text.delta') {
          const visible = stripper.push(String(payload.delta ?? ''));
          if (visible) {
            textBuffer += visible;
            firstAnswerAt ??= Date.now();
            yield { type: 'text', text: visible };
          }
        } else if (type === 'response.reasoning_summary_text.delta') {
          // Chain of thought, not the answer — collected so an answerless
          // response still has something to show, never streamed as the reply.
          reasoningBuffer += String(payload.delta ?? '');
        } else if (type === 'response.output_item.added') {
          const item = payload.item;
          if (item?.type === 'function_call') {
            const id = String(item.call_id ?? item.id ?? `tc_${pending.size}`);
            pending.set(String(item.id ?? id), { id, name: String(item.name ?? ''), args: '' });
            firstAnswerAt ??= Date.now();
            yield { type: 'tool_start', id, name: String(item.name ?? '') };
          }
        } else if (type === 'response.function_call_arguments.delta') {
          const p = pending.get(String(payload.item_id ?? '')) ?? [...pending.values()].at(-1);
          if (p) {
            p.args += String(payload.delta ?? '');
            yield { type: 'tool_input', id: p.id, partial: String(payload.delta ?? '') };
          }
        } else if (type === 'response.output_item.done') {
          const item = payload.item;
          if (item?.type !== 'function_call') continue;
          const key = String(item.id ?? '');
          const p = pending.get(key) ?? [...pending.values()].at(-1);
          if (!p) continue;
          const args = typeof item.arguments === 'string' && item.arguments ? item.arguments : p.args;
          const call: ToolCall = {
            id: String(item.call_id ?? p.id),
            name: String(item.name ?? p.name),
            input: safeParseToolArgs(args),
          };
          pending.delete(key);
          calls.push(call);
          yield { type: 'tool_end', call };
        } else if (type === 'response.completed') {
          const response = payload.response ?? {};
          const u = response.usage;
          if (u) {
            usage = {
              inputTokens: u.input_tokens ?? 0,
              outputTokens: u.output_tokens ?? 0,
              ...(u.input_tokens_details?.cached_tokens
                ? { cachedTokens: u.input_tokens_details.cached_tokens } : {}),
            };
            reasoningTokens = u.output_tokens_details?.reasoning_tokens;
          }
          if (response.status === 'incomplete') {
            const reason = response.incomplete_details?.reason ?? '';
            if (reason.includes('max_output_tokens')) stopReason = 'limit';
          }
        } else if (type === 'response.failed' || type === 'error') {
          const error = payload.response?.error ?? payload.error ?? payload;
          const message = typeof error.message === 'string' ? error.message : 'Codex response failed.';
          const code = String(error.code ?? error.type ?? payload.code ?? '').toLowerCase();
          const status = Number(error.status ?? error.status_code ?? payload.status ?? payload.status_code) || (
            /(?:usage_limit|rate_limit|quota)/.test(code) ? 429 :
            /(?:invalid_token|token_invalidated|token_expired|expired_token|unauthorized)/.test(code) ? 401 : 500
          );
          if (label && [401, 402, 403, 429].includes(status)) {
            const retryAt = resetTime(error) ?? resetTime(payload);
            await coolDownCodexAccount(label, status, message, retryAt);
            throw new CodexAccountStreamError(message, status, label);
          }
          throw statusError(status, `Codex: ${message}`);
        }
      }
      drained = true;
    } finally {
      external?.removeEventListener('abort', onExternalAbort);
      if (!drained) controller.abort();
    }

    const tail = stripper.flush();
    if (tail) {
      textBuffer += tail;
      yield { type: 'text', text: tail };
    }
    const answer = resolveAnswer(textBuffer, reasoningBuffer + stripper.reasoningText);
    if (answer !== textBuffer && answer) yield { type: 'text', text: answer };

    if (calls.length > 0 && stopReason === 'done') stopReason = 'tools';

    if (this.onStreamStats) {
      const endedAt = Date.now();
      this.onStreamStats({
        promptTokens: usage?.inputTokens,
        outputTokens: usage?.outputTokens,
        firstChunkMs: (firstChunkAt ?? endedAt) - startedAt,
        firstAnswerMs: firstAnswerAt === undefined ? undefined : firstAnswerAt - startedAt,
        totalMs: endedAt - startedAt,
        reasoningChars: reasoningBuffer.length,
        reasoningTokens,
      });
    }

    yield {
      type: 'done',
      response: { text: answer, toolCalls: calls, stopReason, usage },
    };
  }

  /** One request. Auth is resolved here, so a refreshed token is picked up. */
  private async send(
    system: string,
    history: HistoryMessage[],
    tools: ToolDefinition[],
    signal: AbortSignal,
    attempted: ReadonlySet<string>,
  ): Promise<{ res: Response; label?: string }> {
    const labels = codexAccountLabels();
    const candidates = labels.filter(label => !attempted.has(label));
    let lastError: Error | undefined;
    do {
      const label = pickLoginAccount('codex', candidates, false);
      if (labels.length && !label) {
        throw lastError ?? statusError(429, 'All ChatGPT accounts are cooling down. Run `aura accounts` for status.');
      }

      const login = await resolveCodexLogin(label);
      if (!login && !label) {
        throw statusError(401, 'No usable ChatGPT login. Run `aura login chatgpt --account <label>`.');
      }
      let res = login ? await this.request(login, system, history, tools, signal) : undefined;
      if (res?.status === 401 && login) {
        signal.throwIfAborted();
        const refreshed = await resolveCodexLogin(label, login.accessToken);
        if (refreshed && (!label || refreshed.accessToken !== login.accessToken)) {
          await res.body?.cancel();
          res = await this.request(refreshed, system, history, tools, signal);
        }
      }
      if (res?.ok) return { res, label };

      const status = res?.status ?? 401;
      const failure = res
        ? await httpError(res)
        : { error: statusError(401, 'ChatGPT login expired. Sign in again.'), retryAt: undefined };
      if (!label || ![401, 402, 403, 429].includes(status)) throw failure.error;
      signal.throwIfAborted();
      await coolDownCodexAccount(label, status, failure.error.message, failure.retryAt);
      lastError = failure.error;
      candidates.splice(candidates.indexOf(label), 1);
    } while (candidates.length);
    throw lastError;
  }

  private request(
    login: CodexLogin,
    system: string,
    history: HistoryMessage[],
    tools: ToolDefinition[],
    signal: AbortSignal,
  ): Promise<Response> {
    return fetch(`${login.baseUrl}/responses`, {
      method: 'POST',
      headers: codexHeaders(login),
      body: JSON.stringify({
        model: this.model,
        instructions: system,
        input: toCodexInput(history),
        tools: tools.map(toCodexTool),
        // All three are load-bearing: stream:false and store:true are 400s.
        stream: true,
        store: false,
        max_output_tokens: this.maxTokens,
        ...(this.effort ? { reasoning: { effort: this.effort } } : {}),
      }),
      signal,
    });
  }
}

// ── Conversion helpers (exported for tests) ─────────────────────────────────

function codexHeaders(login: CodexLogin): Record<string, string> {
  return {
    Authorization: `Bearer ${login.accessToken}`,
    ...(login.accountId ? { 'chatgpt-account-id': login.accountId } : {}),
    originator: 'codex_cli_rs',
    'user-agent': 'codex-cli',
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
  };
}

export function toCodexTool(t: ToolDefinition): Record<string, unknown> {
  return {
    type: 'function',
    name: t.name,
    description: t.description,
    parameters: t.parameters,
  };
}

/**
 * History → Responses API input items.
 *
 * Text and tool calls travel as sibling items rather than one message with
 * everything in it, and an image can never ride inside `function_call_output`
 * (it is text-only here) — so a tool result that produced a screenshot is
 * followed by a user message carrying the picture, exactly as the
 * chat-completions adapter does.
 */
export function toCodexInput(history: HistoryMessage[]): InputItem[] {
  const out: InputItem[] = [];
  const strayImages: Array<TextPart | ImagePart> = [];

  for (const msg of history) {
    if (msg.role === 'user') {
      flushImages(strayImages, out);
      const parts: Array<TextPart | ImagePart> = [
        ...(msg.images ?? []).map(imagePart),
        { type: 'input_text', text: msg.content },
      ];
      out.push({ role: 'user', content: parts });
    } else if (msg.role === 'assistant') {
      flushImages(strayImages, out);
      if (msg.content) {
        out.push({ role: 'assistant', content: [{ type: 'output_text', text: msg.content }] });
      }
      for (const tc of msg.toolCalls ?? []) {
        out.push({
          type: 'function_call',
          call_id: tc.id,
          name: tc.name,
          arguments: JSON.stringify(tc.input ?? {}),
        });
      }
    } else if (msg.role === 'tool_result') {
      for (const r of msg.results) {
        out.push({ type: 'function_call_output', call_id: r.id, output: r.content });
        for (const img of r.images ?? []) strayImages.push(imagePart(img));
      }
    }
  }
  flushImages(strayImages, out);
  return out;
}

function flushImages(images: Array<TextPart | ImagePart>, out: InputItem[]): void {
  if (images.length === 0) return;
  out.push({ role: 'user', content: [...images, { type: 'input_text', text: '[image output]' }] });
  images.length = 0;
}

function imagePart(dataUri: string): ImagePart {
  return { type: 'input_image', image_url: dataUri, detail: 'auto' };
}

// ── SSE plumbing ─────────────────────────────────────────────────────────────

/**
 * Split a fetch body into decoded JSON payloads.
 *
 * Lines are joined per the SSE spec (a payload may span several `data:` lines)
 * and only blank lines terminate one; `event:` lines are ignored because
 * Codex puts the discriminator in the payload's own `type` field.
 */
export async function* sseEvents(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<Record<string, any>> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let data: string[] = [];

  const emit = function* (): Generator<Record<string, any>> {
    if (data.length === 0) return;
    const raw = data.join('\n');
    data = [];
    if (raw === '[DONE]') return;
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') yield parsed as Record<string, any>;
    } catch { /* a torn final frame is not worth failing a turn over */ }
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let nl = buf.indexOf('\n');
      while (nl >= 0) {
        const line = buf.slice(0, nl).replace(/\r$/, '');
        buf = buf.slice(nl + 1);
        if (line === '') {
          yield* emit();
        } else if (line.startsWith('data:')) {
          data.push(line.slice(5).replace(/^ /, ''));
        }
        nl = buf.indexOf('\n');
      }
    }
    if (buf) {
      const line = buf.replace(/\r$/, '');
      if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    }
    yield* emit();
  } finally {
    try { reader.cancel(); } catch { /* already closed */ }
  }
}

// ── Errors ───────────────────────────────────────────────────────────────────

class CodexAccountStreamError extends Error {
  constructor(message: string, readonly status: number, readonly label: string) {
    super(`Codex: ${message}`);
  }
}

function statusError(status: number, message: string): Error {
  const err = new Error(message) as Error & { status?: number };
  err.status = status;
  return err;
}

function resetTime(error?: { resets_at?: number; resets_in_seconds?: number }): number | undefined {
  if (typeof error?.resets_at === 'number') return error.resets_at;
  if (typeof error?.resets_in_seconds === 'number') return Math.floor(Date.now() / 1000) + error.resets_in_seconds;
  return undefined;
}

async function httpError(res: Response): Promise<{ error: Error; retryAt?: number }> {
  let detail = '';
  const now = Math.floor(Date.now() / 1000);
  const retryAfter = res.headers.get('retry-after');
  let retryAt = retryAfter
    ? (/^\d+$/.test(retryAfter) ? now + Number(retryAfter) : Math.ceil(Date.parse(retryAfter) / 1000))
    : undefined;
  try {
    const text = await res.text();
    try {
      const parsed = JSON.parse(text) as {
        error?: { message?: string; resets_at?: number; resets_in_seconds?: number };
      };
      const err = parsed.error;
      detail = err?.message ?? '';
      retryAt = resetTime(err) ?? retryAt;
    } catch {
      detail = text.slice(0, 300);
    }
  } catch { /* body already consumed or unreadable */ }
  return { error: statusError(res.status, `Codex HTTP ${res.status}${detail ? ` — ${detail}` : ''}`), retryAt };
}

function emptyStreamCleanup(external: AbortSignal | undefined, onAbort: () => void): void {
  external?.removeEventListener('abort', onAbort);
}
