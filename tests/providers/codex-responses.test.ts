import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  CodexProvider,
  toCodexInput,
  toCodexTool,
  codexEffort,
  sseEvents,
} from '../../src/providers/codex.js';
import { accountFile, loginAccountState } from '../../src/providers/accounts.js';
import { resolveCodexLogin } from '../../src/providers/login-auth.js';
import type { HistoryMessage, StreamChunk, ToolDefinition } from '../../src/providers/types.js';

const TOOLS: ToolDefinition[] = [{
  name: 'read_file',
  description: 'Read a file',
  parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
}];

describe('codexEffort — the rungs the Responses API actually accepts', () => {
  it('sends nothing when no effort was configured', () => {
    expect(codexEffort(undefined)).toBeUndefined();
  });

  it('folds the rungs Codex rejects onto the nearest one it takes', () => {
    // Verified live on gpt-6.2-astra: 'minimal' is a 400 "Unsupported value".
    expect(codexEffort('minimal')).toBe('low');
    expect(codexEffort('none')).toBe('low');
    expect(codexEffort('max')).toBe('xhigh');
  });

  it('keeps the rungs that are supported verbatim, and guesses medium otherwise', () => {
    expect(codexEffort('low')).toBe('low');
    expect(codexEffort('medium')).toBe('medium');
    expect(codexEffort('high')).toBe('high');
    expect(codexEffort('xhigh')).toBe('xhigh');
    expect(codexEffort('banana')).toBe('medium');
  });
});

describe('toCodexTool', () => {
  it('emits the Responses API function shape', () => {
    expect(toCodexTool(TOOLS[0]!)).toEqual({
      type: 'function',
      name: 'read_file',
      description: 'Read a file',
      parameters: TOOLS[0]!.parameters,
    });
  });
});

describe('toCodexInput — history as Responses API input items', () => {
  it('splits text, tool calls and tool results into sibling items', () => {
    const history: HistoryMessage[] = [
      { role: 'user', content: 'read a.ts' },
      {
        role: 'assistant',
        content: 'on it',
        toolCalls: [{ id: 'call_1', name: 'read_file', input: { path: 'a.ts' } }],
      },
      { role: 'tool_result', results: [{ id: 'call_1', name: 'read_file', content: 'line 1' }] },
      { role: 'assistant', content: 'done' },
    ];
    expect(toCodexInput(history)).toEqual([
      { role: 'user', content: [{ type: 'input_text', text: 'read a.ts' }] },
      { role: 'assistant', content: [{ type: 'output_text', text: 'on it' }] },
      { type: 'function_call', call_id: 'call_1', name: 'read_file', arguments: '{"path":"a.ts"}' },
      { type: 'function_call_output', call_id: 'call_1', output: 'line 1' },
      { role: 'assistant', content: [{ type: 'output_text', text: 'done' }] },
    ]);
  });

  it('omits an assistant message that had nothing to say', () => {
    const items = toCodexInput([
      { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'run', input: {} }] },
    ]);
    expect(items).toEqual([
      { type: 'function_call', call_id: 'c1', name: 'run', arguments: '{}' },
    ]);
  });

  it('puts a user image ahead of the text it was sent with', () => {
    const items = toCodexInput([{ role: 'user', content: 'what is this?', images: ['data:image/png;base64,AAA'] }]);
    expect(items).toEqual([{
      role: 'user',
      content: [
        { type: 'input_image', image_url: 'data:image/png;base64,AAA', detail: 'auto' },
        { type: 'input_text', text: 'what is this?' },
      ],
    }]);
  });

  it('carries a screenshot from a tool result in its own user message', () => {
    // function_call_output is text-only on this API, so the picture cannot
    // ride along with the result — it follows as user content instead.
    const items = toCodexInput([
      { role: 'tool_result', results: [{ id: 'c1', name: 'screenshot', content: 'taken', images: ['data:image/png;base64,BBB'] }] },
    ]);
    expect(items).toEqual([
      { type: 'function_call_output', call_id: 'c1', output: 'taken' },
      {
        role: 'user',
        content: [
          { type: 'input_image', image_url: 'data:image/png;base64,BBB', detail: 'auto' },
          { type: 'input_text', text: '[image output]' },
        ],
      },
    ]);
  });

  it('flushes images left over at the end of the history', () => {
    const items = toCodexInput([
      { role: 'tool_result', results: [{ id: 'c1', name: 'screenshot', content: 'taken', images: ['data:image/png;base64,CCC'] }] },
      { role: 'user', content: 'next task' },
    ]);
    expect(items[1]).toMatchObject({ role: 'user' });
    expect(items).toHaveLength(3);
    expect(items[0]).toEqual({ type: 'function_call_output', call_id: 'c1', output: 'taken' });
  });
});

describe('sseEvents', () => {
  const streamOf = (...chunks: string[]): ReadableStream<Uint8Array> => {
    const encoder = new TextEncoder();
    return new ReadableStream({
      start(controller) {
        for (const c of chunks) controller.enqueue(encoder.encode(c));
        controller.close();
      },
    });
  };

  it('joins data lines per the SSE spec and ignores the event: line', async () => {
    const body = streamOf(
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta",\ndata: "delta":"hi"}\n\n',
    );
    const out = [];
    for await (const e of sseEvents(body)) out.push(e);
    expect(out).toEqual([{ type: 'response.output_text.delta', delta: 'hi' }]);
  });

  it('drops [DONE] and a torn trailing frame', async () => {
    const body = streamOf(
      'data: {"type":"a"}\n\ndata: {"type":"b"}\n\n',
      'data: [DONE]\n\ndata: {"type":"torn",\n\n',
    );
    const out = [];
    for await (const e of sseEvents(body)) out.push(e);
    expect(out.map(e => e.type)).toEqual(['a', 'b']);
  });

  it('flushes a payload the server never terminated with a blank line', async () => {
    const body = streamOf('data: {"type":"tail"}\n');
    const out = [];
    for await (const e of sseEvents(body)) out.push(e);
    expect(out).toEqual([{ type: 'tail' }]);
  });
});

// ── The provider, against a stubbed Responses API ───────────────────────────

function sse(events: unknown[]): string {
  return events.map(e => `event: ${(e as { type: string }).type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
}

function textEvents(deltas: string[]): unknown[] {
  return [
    { type: 'response.created', response: {} },
    ...deltas.map(delta => ({ type: 'response.output_text.delta', delta })),
  ];
}

describe('CodexProvider.stream', () => {
  let home: string;
  let originalHome: string | undefined;
  let calls: Array<{ url: string; headers: Record<string, string>; body: any }>;
  let respond: () => Response;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'aura-codex-'));
    originalHome = process.env.HOME;
    process.env.HOME = home;
    vi.stubEnv('AURA_HOME', path.join(home, '.aura'));
    vi.stubEnv('CODEX_HOME', path.join(home, '.codex'));
    const authFile = path.join(home, '.codex', 'auth.json');
    fs.mkdirSync(path.dirname(authFile), { recursive: true });
    fs.writeFileSync(authFile, JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: { access_token: 'tok-1', account_id: 'acct-9' },
    }, null, 2));
    calls = [];
    respond = () => new Response(sse([
      ...textEvents(['Hello']),
      { type: 'response.completed', response: { status: 'completed', usage: {
        input_tokens: 11, output_tokens: 4,
        input_tokens_details: { cached_tokens: 7 },
        output_tokens_details: { reasoning_tokens: 2 },
      } } },
    ]), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries((init.headers ?? {}) as Record<string, string>)) {
        headers[k.toLowerCase()] = v;
      }
      calls.push({ url: String(url), headers, body: url.endsWith('/oauth/token') ? String(init.body) : JSON.parse(String(init.body)) });
      return respond();
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    fs.rmSync(home, { recursive: true, force: true });
  });

  const collect = async (provider: CodexProvider): Promise<StreamChunk[]> => {
    const chunks: StreamChunk[] = [];
    for await (const c of provider.stream('be terse', [{ role: 'user', content: 'hi' }], TOOLS)) {
      chunks.push(c);
    }
    return chunks;
  };

  function addAccount(label: string, tokens: object) {
    const file = accountFile('codex', label);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ tokens }));
    return file;
  }

  it('rotates a limited account and shares the cooldown with another provider instance', async () => {
    addAccount('first', { access_token: 'first-token', account_id: 'first-account' });
    addAccount('second', { access_token: 'second-token', account_id: 'second-account' });
    const secondResponse = respond;
    respond = () => calls.at(-1)?.headers.authorization === 'Bearer first-token'
      ? new Response(JSON.stringify({ error: { message: 'usage limit', resets_in_seconds: 7200 } }), { status: 429 })
      : secondResponse();
    await collect(new CodexProvider({ model: 'gpt-6.2-astra' }));
    await collect(new CodexProvider({ model: 'gpt-6.2-astra' }));
    expect(calls.map(call => call.headers['chatgpt-account-id'])).toEqual(['first-account', 'second-account', 'second-account']);
    expect(loginAccountState('codex', 'first')).toMatch(/cooldown 120m/);
  });

  it('rotates on a streamed usage error before sending any output', async () => {
    addAccount('first', { access_token: 'first-token' });
    addAccount('second', { access_token: 'second-token' });
    const success = respond;
    respond = () => calls.length === 1
      ? new Response(sse([{ type: 'error', code: 'usage_limit_reached', message: 'usage limit' }]))
      : success();
    const chunks = await collect(new CodexProvider({ model: 'gpt-6.2-astra' }));
    expect(chunks.at(-1)).toMatchObject({ type: 'done', response: { text: 'Hello' } });
    expect(calls.map(call => call.headers.authorization)).toEqual(['Bearer first-token', 'Bearer second-token']);
  });

  it('retries the same request on a second login after an unrecoverable 401', async () => {
    addAccount('first', { access_token: 'bad', refresh_token: 'expired' });
    addAccount('second', { access_token: 'good' });
    const success = respond;
    respond = () => calls.length < 3 ? new Response('{}', { status: 401 }) : success();
    await collect(new CodexProvider({ model: 'gpt-6.2-astra' }));
    expect(calls[1]?.url).toMatch(/oauth\/token$/);
    expect(calls[2]?.headers.authorization).toBe('Bearer good');
    expect(calls[2]?.body).toEqual(calls[0]?.body);
    expect(loginAccountState('codex', 'first')).toContain('cooldown');
    expect(loginAccountState('codex', 'second')).toBe('active');
  });

  it.each([
    { type: 'error', status_code: 401, error: { message: 'session rejected' } },
    { type: 'response.failed', response: { error: { code: 'token_invalidated' } } },
    { type: 'error', status: 429, error: { resets_in_seconds: 7200 } },
  ])('handles streamed account failures with nested details: %j', async failure => {
    addAccount('first', { access_token: 'bad' });
    addAccount('second', { access_token: 'good' });
    const success = respond;
    respond = () => calls.length === 1 ? new Response(sse([failure])) : success();
    await collect(new CodexProvider({ model: 'gpt-6.2-astra' }));
    expect(calls.map(c => c.headers.authorization)).toEqual(['Bearer bad', 'Bearer good']);
    expect(calls[1]?.body).toEqual(calls[0]?.body);
    if ('status' in failure) expect(loginAccountState('codex', 'first')).toContain('120m');
  });

  it('keeps the final streamed authentication error when no account is left', async () => {
    addAccount('only', { access_token: 'bad' });
    respond = () => new Response(sse([{ type: 'error', status: 401, message: 'revoked' }]));
    await expect(collect(new CodexProvider({ model: 'gpt-6.2-astra' }))).rejects.toMatchObject({ status: 401 });
    expect(calls).toHaveLength(1);
  });

  it('never replays a response after it has emitted text', async () => {
    addAccount('first', { access_token: 'bad' });
    addAccount('second', { access_token: 'good' });
    respond = () => new Response(sse([...textEvents(['already visible']), { type: 'error', status: 429 }]));
    await expect(collect(new CodexProvider({ model: 'gpt-6.2-astra' }))).rejects.toMatchObject({ status: 429 });
    expect(calls).toHaveLength(1);
    expect(loginAccountState('codex', 'second')).toBe('active');
  });

  it('serializes refreshes and stores the rotated grant under only its own label', async () => {
    const file = addAccount('first', { access_token: 'rejected', refresh_token: 'old-grant', account_id: 'first-account' });
    const other = addAccount('second', { access_token: 'other', refresh_token: 'other-grant' });
    respond = () => new Response(JSON.stringify({ access_token: 'fresh', refresh_token: 'replacement' }));
    const results = await Promise.all([resolveCodexLogin('first', 'rejected'), resolveCodexLogin('first', 'rejected')]);
    expect(results.map(login => login?.accessToken)).toEqual(['fresh', 'fresh']);
    expect(calls).toHaveLength(1);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).tokens.refresh_token).toBe('replacement');
    expect(JSON.parse(fs.readFileSync(other, 'utf8')).tokens.refresh_token).toBe('other-grant');
  });

  it('posts to /responses with the load-bearing flags and the session headers', async () => {
    const provider = new CodexProvider({ model: 'gpt-6.2-astra' });
    const chunks = await collect(provider);

    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.url).toBe('https://chatgpt.com/backend-api/codex/responses');
    expect(call.headers.authorization).toBe('Bearer tok-1');
    expect(call.headers['chatgpt-account-id']).toBe('acct-9');
    expect(call.headers.originator).toBe('codex_cli_rs');
    // Both are mandatory: stream:false and store:true are rejected with a 400.
    expect(call.body.stream).toBe(true);
    expect(call.body.store).toBe(false);
    expect(call.body.model).toBe('gpt-6.2-astra');
    expect(call.body.instructions).toBe('be terse');
    expect(call.body.tools).toEqual([expect.objectContaining({ type: 'function', name: 'read_file' })]);
    expect(call.body.input).toEqual([{ role: 'user', content: [{ type: 'input_text', text: 'hi' }] }]);
    // No effort configured — the reasoning block stays out entirely.
    expect(call.body.reasoning).toBeUndefined();

    const text = chunks.filter(c => c.type === 'text').map(c => (c as { text: string }).text).join('');
    expect(text).toBe('Hello');
    expect(provider.model).toBe('gpt-6.2-astra');
  });

  it('reports usage, cached tokens and a tools stop reason', async () => {
    const chunks = await collect(new CodexProvider({ model: 'gpt-6.2-astra' }));
    const done = chunks.at(-1)! as Extract<StreamChunk, { type: 'done' }>;
    expect(done.type).toBe('done');
    expect(done.response.stopReason).toBe('done');
    expect(done.response.usage).toEqual({
      inputTokens: 11, outputTokens: 4, cachedTokens: 7,
    });
  });

  it('emits tool_start / tool_input / tool_end as the function call arrives', async () => {
    respond = () => new Response(sse([
      { type: 'response.output_item.added', item: { type: 'function_call', id: 'fc_1', call_id: 'call_7', name: 'read_file' } },
      { type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: '{"path"' },
      { type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: ':"a.ts"}' },
      { type: 'response.output_item.done', item: { type: 'function_call', id: 'fc_1', call_id: 'call_7', name: 'read_file', arguments: '{"path":"a.ts"}' } },
      { type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 1, output_tokens: 2 } } },
    ]), { status: 200 });

    const chunks = await collect(new CodexProvider({ model: 'gpt-6.2-astra' }));
    expect(chunks.map(c => c.type)).toEqual(['tool_start', 'tool_input', 'tool_input', 'tool_end', 'done']);
    const toolEnd = chunks.find(c => c.type === 'tool_end') as Extract<StreamChunk, { type: 'tool_end' }>;
    expect(toolEnd.call).toEqual({ id: 'call_7', name: 'read_file', input: { path: 'a.ts' } });
    const done = chunks.at(-1)! as Extract<StreamChunk, { type: 'done' }>;
    expect(done.response.stopReason).toBe('tools');
    expect(done.response.toolCalls).toEqual([toolEnd.call]);
  });

  it('never streams reasoning summary as the answer', async () => {
    respond = () => new Response(sse([
      { type: 'response.reasoning_summary_text.delta', delta: 'let me think…' },
      ...textEvents(['36']),
      { type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 1, output_tokens: 1 } } },
    ]), { status: 200 });

    const chunks = await collect(new CodexProvider({ model: 'gpt-6.2-astra' }));
    const text = chunks.filter(c => c.type === 'text').map(c => (c as { text: string }).text).join('');
    expect(text).toBe('36');
    expect(text).not.toContain('think');
  });

  it('reads an incomplete response as a length stop, not a success', async () => {
    respond = () => new Response(sse([
      ...textEvents(['part']),
      { type: 'response.completed', response: {
        status: 'incomplete',
        incomplete_details: { reason: 'max_output_tokens' },
        usage: { input_tokens: 1, output_tokens: 100 },
      } },
    ]), { status: 200 });

    const chunks = await collect(new CodexProvider({ model: 'gpt-6.2-astra' }));
    const done = chunks.at(-1)! as Extract<StreamChunk, { type: 'done' }>;
    expect(done.response.stopReason).toBe('limit');
  });

  it('re-reads the login store once after a 401 and retries', async () => {
    let first = true;
    respond = () => {
      if (first) {
        first = false;
        return new Response('{"error":{"message":"token revoked"}}', { status: 401 });
      }
      return new Response(sse([
        ...textEvents(['back']),
        { type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 1, output_tokens: 1 } } },
      ]), { status: 200 });
    };

    const chunks = await collect(new CodexProvider({ model: 'gpt-6.2-astra' }));
    expect(calls).toHaveLength(2);
    const text = chunks.filter(c => c.type === 'text').map(c => (c as { text: string }).text).join('');
    expect(text).toBe('back');
  });

  it('surfaces a failed response as an error instead of an empty answer', async () => {
    respond = () => new Response(sse([
      { type: 'response.failed', response: { error: { message: 'model overloaded' } } },
    ]), { status: 200 });

    await expect(collect(new CodexProvider({ model: 'gpt-6.2-astra' }))).rejects.toThrow(/model overloaded/);
  });
});
