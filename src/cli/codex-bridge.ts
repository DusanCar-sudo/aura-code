#!/usr/bin/env node
/** One Responses request for Aura Harness. The pipe carries prompts and events only. */
import { codexUsage, selectCodexAccount } from '../providers/login-auth.js';
import { once } from 'node:events';
import { CodexProvider } from '../providers/codex.js';
import type { HistoryMessage, ToolDefinition } from '../providers/types.js';
import { safeParseToolArgs } from '../util/json-repair.js';

interface Request {
  model: string;
  effort?: string;
  max_tokens?: number;
  messages: Array<{
    role: string;
    content: string;
    images?: Array<{ mime: string; data: string }>;
    tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>;
    tool_call_id?: string;
  }>;
  tools: ToolDefinition[];
}

async function emit(value: unknown): Promise<void> {
  if (!process.stdout.write(JSON.stringify(value) + '\n')) await once(process.stdout, 'drain');
}

async function main(): Promise<void> {
  if (process.argv[2] === '--usage') {
    if (process.argv[3]) await selectCodexAccount(process.argv[3]);
    await emit(await codexUsage());
    return;
  }
  process.env.AURA_STREAM_IDLE_MS ??= '180000';
  process.stdin.setEncoding('utf8');
  let input = '';
  for await (const chunk of process.stdin) {
    input += chunk;
    if (input.length > 64 * 1024 * 1024) throw new Error('ChatGPT request is too large.');
  }
  const req = JSON.parse(input) as Request;
  if (!/^codex\/[\w.-]+$/i.test(req.model) || !Array.isArray(req.messages) || !Array.isArray(req.tools)) {
    throw new Error('Invalid Aura Harness ChatGPT request.');
  }
  const history: HistoryMessage[] = [];
  const system: string[] = [];
  for (const msg of req.messages) {
    if (msg.role === 'system') system.push(msg.content);
    else if (msg.role === 'user') {
      history.push({
        role: 'user', content: msg.content,
        images: msg.images?.map(image => `data:${image.mime};base64,${image.data}`),
      });
    } else if (msg.role === 'assistant') {
      history.push({
        role: 'assistant', content: msg.content,
        toolCalls: msg.tool_calls?.map(call => ({
          id: call.id, name: call.function.name, input: safeParseToolArgs(call.function.arguments),
        })),
      });
    } else if (msg.role === 'tool' && msg.tool_call_id) {
      history.push({ role: 'tool_result', results: [{ id: msg.tool_call_id, name: '', content: msg.content }] });
    }
  }

  const provider = new CodexProvider({ model: req.model.slice('codex/'.length), reasoningEffort: req.effort, maxTokens: req.max_tokens ?? undefined });
  const choice = (delta: unknown, finish_reason: string | null = null) => ({ choices: [{ delta, finish_reason }] });
  for await (const chunk of provider.stream(system.join('\n\n') || 'You are Aura.', history, req.tools)) {
    if (chunk.type === 'text') await emit(choice({ content: chunk.text }));
    if (chunk.type === 'done') {
      const { toolCalls, stopReason, usage } = chunk.response;
      if (toolCalls.length) {
        // Release only complete calls so an interrupted request cannot execute partial tool arguments.
        await emit(choice({
          tool_calls: toolCalls.map((call, index) => ({
            index, id: call.id, function: { name: call.name, arguments: JSON.stringify(call.input) },
          })),
        }));
      }
      await emit({
        ...choice({}, stopReason === 'tools' ? 'tool_calls' : stopReason === 'limit' ? 'length' : 'stop'),
        ...(usage ? { usage: { prompt_tokens: usage.inputTokens, completion_tokens: usage.outputTokens, total_tokens: usage.inputTokens + usage.outputTokens } } : {}),
      });
    }
  }
}

process.stdout.on('error', () => process.exit(1));
main().catch(async error => {
  process.exitCode = 1;
  await emit({ error: { code: error.status ?? 0, message: error.message ?? 'ChatGPT request failed.' } });
});
