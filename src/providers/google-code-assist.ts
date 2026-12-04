/**
 * Google Code Assist (standard Google account OAuth) transport.
 *
 * Uses the OAuth session in ~/.gemini/oauth_creds.json (created by `aura login google`
 * or `gemini` CLI) against https://cloudcode-pa.googleapis.com/v1internal, so users
 * can run Gemini models with a standard Google login and no API key.
 */
import * as crypto from 'crypto';
import type { Part } from '@google/generative-ai';
import { toGoogleHistory, toGoogleTool, fromGoogleResponse } from './google.js';
import {
  CODE_ASSIST_ENDPOINT,
  resolveGoogleLogin,
  resetLoginCache,
  type GoogleLogin,
} from './login-auth.js';
import type {
  LLMProvider, ProviderConfig, ToolDefinition,
  HistoryMessage, LLMResponse, StreamChunk, ToolCall,
} from './types.js';
import { ApiError } from '../util/errors.js';

export class GoogleCodeAssistProvider implements LLMProvider {
  name = 'Google (OAuth)';
  supportsTools = true;
  model: string;
  private maxTokens: number;
  private timeoutMs: number;

  constructor(config: ProviderConfig) {
    this.model = config.model.replace(/^(?:google-oauth|gemini-oauth)\//, '');
    this.maxTokens = config.maxTokens ?? 8192;
    this.timeoutMs = Number(process.env.GOOGLE_TIMEOUT_MS) || 120_000;
  }

  private buildEnvelope(login: GoogleLogin, system: string, history: HistoryMessage[], tools: ToolDefinition[]) {
    const { contents } = toGoogleHistory(history);
    const request: Record<string, unknown> = {
      contents,
      generationConfig: { maxOutputTokens: this.maxTokens },
    };
    if (system.trim().length > 0) {
      request.systemInstruction = { role: 'user', parts: [{ text: system }] };
    }
    if (tools.length > 0) {
      request.tools = [{ functionDeclarations: tools.map(toGoogleTool) }];
    }
    return {
      model: this.model,
      ...(login.projectId ? { project: login.projectId } : {}),
      user_prompt_id: crypto.randomUUID(),
      request,
    };
  }

  private async postWithAuthRetry(
    action: 'generateContent' | 'streamGenerateContent',
    system: string,
    history: HistoryMessage[],
    tools: ToolDefinition[],
  ): Promise<Response> {
    const doFetch = async (login: GoogleLogin) => {
      const qs = action === 'streamGenerateContent' ? '?alt=sse' : '';
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
      if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
        (timer as NodeJS.Timeout).unref();
      }
      try {
        return await fetch(`${CODE_ASSIST_ENDPOINT}/v1internal:${action}${qs}`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${login.accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(this.buildEnvelope(login, system, history, tools)),
          signal: ctrl.signal,
        });
      } finally {
        clearTimeout(timer);
      }
    };

    const firstLogin = await resolveGoogleLogin();
    if (!firstLogin) {
      throw new ApiError({
        provider: this.name,
        status: 401,
        message: 'No Google OAuth login found (~/.gemini/oauth_creds.json missing). '
          + 'Run `aura login google` (or `/login google`), then retry.',
      });
    }

    let res = await doFetch(firstLogin);
    if (res.status === 401) {
      resetLoginCache();
      const retryLogin = await resolveGoogleLogin();
      if (retryLogin) res = await doFetch(retryLogin);
    }
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      const detail = errText || res.statusText;
      // A plain Error here carries no status, so the resilience layer used to
      // misclassify this 403 as a network error and retry it five times.
      const hint = /valid license|PERMISSION_DENIED/i.test(detail)
        ? ' Google ended free Code Assist for individuals: set GOOGLE_CLOUD_PROJECT=<your GCP project id> '
          + '(with Muse enabled) and run `aura login google`, or use the API-key door (GOOGLE_API_KEY).'
        : '';
      throw new ApiError({
        provider: this.name,
        status: res.status,
        message: `Google OAuth HTTP ${res.status}: ${detail}${hint}`,
      });
    }
    return res;
  }

  async complete(
    system: string,
    history: HistoryMessage[],
    tools: ToolDefinition[],
  ): Promise<LLMResponse> {
    const res = await this.postWithAuthRetry('generateContent', system, history, tools);
    const json = await res.json() as { response?: unknown };
    return fromGoogleResponse(json.response ?? json);
  }

  async *stream(
    system: string,
    history: HistoryMessage[],
    tools: ToolDefinition[],
  ): AsyncGenerator<StreamChunk> {
    const res = await this.postWithAuthRetry('streamGenerateContent', system, history, tools);
    if (!res.body) {
      throw new Error('Google OAuth stream returned an empty response body.');
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let textBuffer = '';
    const toolCalls: ToolCall[] = [];
    const rawParts: Part[] = [];
    let usage: LLMResponse['usage'] | undefined;
    let stopReason: LLMResponse['stopReason'] = 'done';

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) continue;
        const payload = trimmed.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        let parsed: any;
        try {
          parsed = JSON.parse(payload);
        } catch {
          continue;
        }
        const inner = parsed.response ?? parsed;
        const cand = inner?.candidates?.[0];
        for (const part of cand?.content?.parts ?? []) {
          rawParts.push(part);
          if (part.text) {
            textBuffer += part.text;
            yield { type: 'text', text: part.text };
          }
          if (part.functionCall) {
            const id = `gc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
            const call: ToolCall = {
              id,
              name: part.functionCall.name,
              input: (part.functionCall.args as Record<string, unknown>) ?? {},
            };
            toolCalls.push(call);
            yield { type: 'tool_start', id, name: call.name };
            yield { type: 'tool_end', call };
          }
        }
        if (inner?.usageMetadata) {
          usage = {
            inputTokens: inner.usageMetadata.promptTokenCount ?? 0,
            outputTokens: inner.usageMetadata.candidatesTokenCount ?? 0,
          };
        }
        if (cand?.finishReason === 'MAX_TOKENS') stopReason = 'limit';
      }
    }

    if (toolCalls.length > 0) stopReason = 'tools';
    yield {
      type: 'done',
      response: {
        text: textBuffer,
        toolCalls,
        usage,
        stopReason,
        ...(rawParts.length > 0 ? { googleParts: rawParts } : {}),
      } as LLMResponse,
    };
  }
}
