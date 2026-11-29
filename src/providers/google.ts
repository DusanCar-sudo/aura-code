import { GoogleGenerativeAI, type Part, type FunctionDeclaration } from '@google/generative-ai';
import { getApiKey } from '../util/env.js';
import type {
  LLMProvider, ProviderConfig, ToolDefinition,
  HistoryMessage, LLMResponse, StreamChunk, ToolCall,
} from './types.js';

export class GoogleProvider implements LLMProvider {
  name = 'Google';
  supportsTools = true;
  model: string;

  private client: GoogleGenerativeAI;
  private maxTokens: number;
  /**
   * Request timeout. The SDK defaults to none, so a Gemini endpoint under load
   * — the 503 "This model is currently experiencing high demand" state — can
   * leave a call outstanding indefinitely instead of failing into the retry and
   * fallback machinery, which is what makes Google look hung while every other
   * provider is fine. Override with GOOGLE_TIMEOUT_MS.
   */
  private timeoutMs: number;

  constructor(config: ProviderConfig) {
    this.model = config.model;
    this.maxTokens = config.maxTokens ?? 8192;
    this.timeoutMs = Number(process.env.GOOGLE_TIMEOUT_MS) || 120_000;
    this.client = new GoogleGenerativeAI(
      config.apiKey ?? getApiKey('GOOGLE_API_KEY', 'GEMINI_API_KEY') ?? '',
    );
  }

  /** Model handle shared by complete() and stream() — same params, same timeout. */
  private modelFor(system: string, tools: ToolDefinition[]) {
    return this.client.getGenerativeModel({
      model: this.model,
      ...(system.trim().length > 0 ? { systemInstruction: system } : {}),
      tools: tools.length > 0 ? [{ functionDeclarations: tools.map(toGoogleTool) }] : undefined,
      generationConfig: { maxOutputTokens: this.maxTokens },
    }, { timeout: this.timeoutMs });
  }

  async complete(
    system: string,
    history: HistoryMessage[],
    tools: ToolDefinition[],
  ): Promise<LLMResponse> {
    const genModel = this.modelFor(system, tools);

    const { contents } = toGoogleHistory(history);
    const result = await genModel.generateContent({ contents });

    return fromGoogleResponse(result.response);
  }

  async *stream(
    system: string,
    history: HistoryMessage[],
    tools: ToolDefinition[],
  ): AsyncGenerator<StreamChunk> {
    const genModel = this.modelFor(system, tools);

    const { contents } = toGoogleHistory(history);
    const result = await genModel.generateContentStream({ contents });

    let textBuffer = '';
    const toolCalls: ToolCall[] = [];
    const rawParts: Part[] = [];

    for await (const chunk of result.stream) {
      for (const part of chunk.candidates?.[0]?.content?.parts ?? []) {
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
            input: part.functionCall.args as Record<string, unknown>,
          };
          toolCalls.push(call);
          yield { type: 'tool_start', id, name: call.name };
          yield { type: 'tool_end', call };
        }
      }
    }

    const finalResponse = await result.response.catch(() => null);
    const usage = googleUsage(finalResponse?.usageMetadata);

    const stopReason = toolCalls.length > 0 ? 'tools' : 'done';
    yield {
      type: 'done',
      response: { text: textBuffer, toolCalls, googleParts: rawParts, stopReason, usage } as LLMResponse,
    };
  }
}

// ── Conversion helpers ──────────────────────────────────────────────────────

export function toGoogleTool(t: ToolDefinition): FunctionDeclaration {
  return {
    name: t.name,
    description: t.description,
    parameters: sanitizeGoogleParameters(t.parameters) as unknown as FunctionDeclaration['parameters'],
  };
}

/**
 * Clean JSON Schema down to the strict subset Gemini `v1beta` `Schema` accepts:
 * - `type` must be a single scalar string (flattens nullable arrays like
 *   `["string", "null"]` into `"string"` + `"nullable": true`, unwraps
 *   `anyOf`/`oneOf`/`allOf`).
 * - `enum` must only contain string values and only on `type: "string"`
 *   (numeric/boolean enums are documented in `description` and omitted from
 *   `enum`).
 * - Drops unsupported keywords (`$schema`, `additionalProperties`, `default`,
 *   numeric bounds, length bounds, empty `properties: {}`, non-Gemini string
 *   formats, and `required` keys missing from `properties`).
 */
export function sanitizeGoogleParameters(v: unknown): Record<string, unknown> {
  const sanitized = sanitizeGoogleSchema(v);
  return { ...sanitized, type: 'object' };
}

const VALID_SCALAR_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'array', 'object']);
const SUPPORTED_FORMATS: Record<string, Set<string>> = {
  string: new Set(['enum', 'date-time']),
  integer: new Set(['int32', 'int64']),
  number: new Set(['float', 'double']),
};

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function normalizeScalarType(
  rawType: string,
  state: { nullable: boolean },
): string | undefined {
  const lower = rawType.trim().toLowerCase();
  if (lower === 'null') {
    state.nullable = true;
    return undefined;
  }
  return VALID_SCALAR_TYPES.has(lower) ? lower : 'string';
}

function pickTypeFromArray(
  arr: unknown[],
  state: { nullable: boolean },
  notes: string[],
): string | undefined {
  const nonNull: string[] = [];
  for (const entry of arr) {
    if (typeof entry !== 'string') continue;
    const norm = normalizeScalarType(entry, state);
    if (norm && !nonNull.includes(norm)) nonNull.push(norm);
  }
  if (nonNull.length > 1) {
    notes.push(`accepts: ${nonNull.join(' | ')}`);
    if (nonNull.includes('string')) return 'string';
  }
  return nonNull[0];
}

function inferEnumType(vals: unknown[], state: { nullable: boolean }): string {
  let sawStr = false;
  let sawInt = false;
  let sawFloat = false;
  let sawBool = false;
  for (const v of vals) {
    if (v === null || v === undefined) {
      state.nullable = true;
    } else if (typeof v === 'string') {
      sawStr = true;
    } else if (typeof v === 'number') {
      if (Number.isInteger(v)) sawInt = true;
      else sawFloat = true;
    } else if (typeof v === 'boolean') {
      sawBool = true;
    } else {
      sawStr = true;
    }
  }
  if (sawStr) return 'string';
  if (sawFloat) return 'number';
  if (sawInt) return 'integer';
  if (sawBool) return 'boolean';
  return 'string';
}

function isNullSchema(v: unknown): boolean {
  return isPlainRecord(v)
    && typeof v.type === 'string'
    && v.type.trim().toLowerCase() === 'null';
}

function mergeAllOf(raw: Record<string, unknown>, allOf: unknown[]): Record<string, unknown> {
  const target: Record<string, unknown> = { ...raw };
  delete target.allOf;
  const mergedProps: Record<string, unknown> = isPlainRecord(target.properties)
    ? { ...target.properties }
    : {};
  const mergedReq: unknown[] = Array.isArray(target.required) ? [...target.required] : [];

  for (const sub of allOf) {
    if (!isPlainRecord(sub)) continue;
    if (isPlainRecord(sub.properties)) {
      Object.assign(mergedProps, sub.properties);
    }
    if (Array.isArray(sub.required)) {
      for (const r of sub.required) {
        if (!mergedReq.includes(r)) mergedReq.push(r);
      }
    }
    for (const k of ['type', 'description', 'items', 'enum', 'format', 'nullable']) {
      if (target[k] === undefined && sub[k] !== undefined) {
        target[k] = sub[k];
      }
    }
  }
  if (Object.keys(mergedProps).length > 0) target.properties = mergedProps;
  if (mergedReq.length > 0) target.required = mergedReq;
  return target;
}

function sanitizeGoogleItems(itemsVal: unknown): Record<string, unknown> {
  if (isPlainRecord(itemsVal)) return sanitizeGoogleSchema(itemsVal);
  if (Array.isArray(itemsVal)) {
    const firstObj = itemsVal.find(isPlainRecord);
    return firstObj ? sanitizeGoogleSchema(firstObj) : { type: 'string' };
  }
  return { type: 'string' };
}

export function sanitizeGoogleSchema(v: unknown): Record<string, unknown> {
  if (!isPlainRecord(v)) return { type: 'object' };

  const obj = Array.isArray(v.allOf) ? mergeAllOf(v, v.allOf) : v;
  const state = { nullable: obj.nullable === true };
  const notes: string[] = [];
  let baseDesc =
    typeof obj.description === 'string' && obj.description.trim().length > 0
      ? obj.description.trim()
      : undefined;

  let resolvedType: string | undefined;
  let typeWasArray = false;
  if (typeof obj.type === 'string') {
    resolvedType = normalizeScalarType(obj.type, state);
  } else if (Array.isArray(obj.type)) {
    typeWasArray = true;
    resolvedType = pickTypeFromArray(obj.type, state, notes);
  }

  const hasProps = isPlainRecord(obj.properties) && Object.keys(obj.properties).length > 0;
  if (!resolvedType && !hasProps) {
    for (const combKey of ['anyOf', 'oneOf'] as const) {
      const variants = obj[combKey];
      if (!Array.isArray(variants)) continue;
      const nonNull: Record<string, unknown>[] = [];
      for (const variant of variants) {
        if (isNullSchema(variant)) state.nullable = true;
        else if (isPlainRecord(variant)) nonNull.push(variant);
      }
      if (nonNull.length > 0) {
        const sanitized = sanitizeGoogleSchema(nonNull[0]);
        if (state.nullable) sanitized.nullable = true;
        if (baseDesc && sanitized.description === undefined) {
          sanitized.description = baseDesc;
        }
        return sanitized;
      }
    }
  }

  let synthStringEnum: string[] | undefined;
  if (obj.const !== undefined) {
    const c = obj.const;
    if (typeof c === 'string') {
      resolvedType ??= 'string';
      if (resolvedType === 'string') synthStringEnum = [c];
      else notes.push(`fixed value: ${c}`);
    } else if (typeof c === 'number') {
      resolvedType ??= Number.isInteger(c) ? 'integer' : 'number';
      notes.push(`fixed value: ${c}`);
    } else if (typeof c === 'boolean') {
      resolvedType ??= 'boolean';
      notes.push(`fixed value: ${c}`);
    }
  }

  if (!resolvedType) {
    if (hasProps) resolvedType = 'object';
    else if (obj.items !== undefined) resolvedType = 'array';
    else if (Array.isArray(obj.enum)) resolvedType = inferEnumType(obj.enum, state);
    else if (typeWasArray || state.nullable) resolvedType = 'string';
  }
  const finalType = resolvedType ?? 'object';

  const out: Record<string, unknown> = { type: finalType };
  if (state.nullable) out.nullable = true;

  const propKeys: string[] = [];
  if (isPlainRecord(obj.properties)) {
    const entries = Object.entries(obj.properties);
    if (entries.length > 0) {
      const cleanedProps: Record<string, unknown> = {};
      for (const [pk, pv] of entries) {
        propKeys.push(pk);
        cleanedProps[pk] = sanitizeGoogleSchema(pv);
      }
      out.properties = cleanedProps;
    }
  }

  if (propKeys.length > 0 && Array.isArray(obj.required)) {
    const filteredReq = obj.required.filter(
      (k): k is string => typeof k === 'string' && propKeys.includes(k),
    );
    if (filteredReq.length > 0) out.required = filteredReq;
  }

  if (obj.items !== undefined) {
    out.items = sanitizeGoogleItems(obj.items);
  } else if (finalType === 'array') {
    out.items = { type: 'string' };
  }

  if (finalType === 'array') {
    if (typeof obj.minItems === 'number' && Number.isInteger(obj.minItems) && obj.minItems >= 0) {
      out.minItems = obj.minItems;
    }
    if (typeof obj.maxItems === 'number' && Number.isInteger(obj.maxItems) && obj.maxItems >= 0) {
      out.maxItems = obj.maxItems;
    }
  }

  if (Array.isArray(obj.enum)) {
    const labels: string[] = [];
    for (const item of obj.enum) {
      if (item === null || item === undefined) {
        out.nullable = true;
        continue;
      }
      if (typeof item !== 'string' && typeof item !== 'number' && typeof item !== 'boolean') continue;
      const s = String(item);
      if (!labels.includes(s)) labels.push(s);
    }
    if (labels.length > 0) {
      if (finalType === 'string') out.enum = labels;
      else notes.push(`allowed values: ${labels.join(', ')}`);
    }
  } else if (synthStringEnum) {
    out.enum = synthStringEnum;
  }

  if (typeof obj.format === 'string' && obj.format.trim().length > 0) {
    const f = obj.format.trim();
    if (SUPPORTED_FORMATS[finalType]?.has(f)) {
      out.format = f;
    } else {
      notes.push(`format: ${f}`);
    }
  }

  if (notes.length > 0) {
    const extra = notes.join('; ');
    baseDesc = baseDesc
      ? baseDesc.includes(extra) ? baseDesc : `${baseDesc} (${extra})`
      : extra;
  }
  if (baseDesc !== undefined) {
    out.description = baseDesc;
  }

  return out;
}

interface GoogleContent { role: 'user' | 'model'; parts: Part[] }

function toGoogleImagePart(dataUri: string): Part | null {
  const match = /^data:(image\/[a-zA-Z0-9+.-]+);base64,(.+)$/s.exec(dataUri);
  if (!match) return null;
  return { inlineData: { mimeType: match[1]!, data: match[2]! } };
}

function pushMergedContent(contents: GoogleContent[], role: 'user' | 'model', parts: Part[]): void {
  if (parts.length === 0) return;
  const last = contents[contents.length - 1];
  if (last && last.role === role) {
    last.parts.push(...parts);
  } else {
    contents.push({ role, parts: [...parts] });
  }
}

export function toGoogleHistory(history: HistoryMessage[]): { contents: GoogleContent[] } {
  const contents: GoogleContent[] = [];

  for (const msg of history) {
    if (msg.role === 'user') {
      const imgParts = (msg.images ?? [])
        .map(toGoogleImagePart)
        .filter((p): p is Part => p !== null);
      const parts: Part[] = [...imgParts];
      if (msg.content.length > 0 || parts.length === 0) {
        parts.push({ text: msg.content || ' ' });
      }
      pushMergedContent(contents, 'user', parts);
    } else if (msg.role === 'assistant') {
      const parts: Part[] = [];
      if ((msg as any).googleParts && (msg as any).googleParts.length > 0) {
        parts.push(...(msg as any).googleParts);
      } else {
        if (msg.content) parts.push({ text: msg.content });
        for (const tc of msg.toolCalls ?? []) {
          const args = isPlainRecord(tc.input) ? tc.input : {};
          parts.push({
            functionCall: { name: tc.name, args },
            thoughtSignature: 'skip_thought_signature_validator',
          } as unknown as Part);
        }
      }
      pushMergedContent(contents, 'model', parts);
    } else if (msg.role === 'tool_result') {
      const parts: Part[] = [];
      for (const r of msg.results) {
        parts.push({
          functionResponse: { name: r.name, response: { result: r.content } },
        });
        for (const img of r.images ?? []) {
          const p = toGoogleImagePart(img);
          if (p) parts.push(p);
        }
      }
      pushMergedContent(contents, 'user', parts);
    }
  }

  return { contents };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
/** Exported so recorded wire fixtures can be replayed through the real parser. */
export function fromGoogleResponse(response: any): LLMResponse & { googleParts?: Part[] } {
  const candidates = response?.candidates ?? [];
  const parts: Part[] = candidates[0]?.content?.parts ?? [];

  let text = '';
  const toolCalls: ToolCall[] = [];

  for (const part of parts) {
    if (part.text) text += part.text;
    if (part.functionCall) {
      toolCalls.push({
        id: `gc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        name: part.functionCall.name,
        input: part.functionCall.args as Record<string, unknown>,
      });
    }
  }

  return {
    text,
    toolCalls,
    googleParts: parts,
    stopReason: toolCalls.length > 0 ? 'tools' : 'done',
    usage: googleUsage(response?.usageMetadata),
  };
}

/**
 * Gemini reports context-cache hits in usageMetadata.cachedContentTokenCount
 * (explicit cachedContent) and, on newer APIs, per-modality cachedTokenCount
 * inside promptTokensDetails. Without reading either, every cached turn was
 * reported — and priced — as full-rate input, so cache savings were invisible
 * in /stats and the session budget.
 *
 * Like OpenAI, Gemini's promptTokenCount includes the cached portion, so the
 * cached figure is reported alongside (not instead of) the input total and
 * costFor bills only the uncached remainder at the input rate.
 */
function googleUsage(meta: {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  cachedContentTokenCount?: number;
  promptTokensDetails?: Array<{ cachedTokenCount?: number }>;
} | undefined): { inputTokens: number; outputTokens: number; cachedTokens?: number } | undefined {
  if (!meta) return undefined;
  const input = meta.promptTokenCount ?? 0;
  const cached = (meta.cachedContentTokenCount ?? 0)
    + (meta.promptTokensDetails ?? []).reduce((n, d) => n + (d.cachedTokenCount ?? 0), 0);
  return {
    inputTokens: input,
    outputTokens: meta.candidatesTokenCount ?? 0,
    ...(cached > 0 ? { cachedTokens: cached } : {}),
  };
}
