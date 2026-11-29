import { describe, it, expect } from 'vitest';
import {
  sanitizeGoogleParameters,
  sanitizeGoogleSchema,
  toGoogleTool,
  toGoogleHistory,
} from '../../src/providers/google.js';
import { toOpenAITool } from '../../src/providers/openai-compatible.js';
import { TOOL_DEFINITIONS } from '../../src/tools/index.js';
import type { ToolDefinition } from '../../src/providers/types.js';

describe('google / gemini schema and history sanitization', () => {
  it('sanitizes every built-in TOOL_DEFINITION without empty properties or array types', () => {
    for (const tool of TOOL_DEFINITIONS) {
      const decl = toGoogleTool(tool);
      const params = decl.parameters as unknown as Record<string, unknown>;
      expect(params.type).toBe('object');
      if (params.properties !== undefined) {
        expect(Object.keys(params.properties as Record<string, unknown>).length).toBeGreaterThan(0);
      }
      const walk = (node: Record<string, unknown>) => {
        expect(typeof node.type).toBe('string');
        if (Array.isArray(node.enum)) {
          expect(node.type).toBe('string');
          for (const item of node.enum) {
            expect(typeof item).toBe('string');
          }
        }
        if (node.properties && typeof node.properties === 'object') {
          for (const prop of Object.values(node.properties as Record<string, unknown>)) {
            walk(prop as Record<string, unknown>);
          }
        }
        if (node.items && typeof node.items === 'object') {
          walk(node.items as Record<string, unknown>);
        }
      };
      walk(params);
    }

    // Specifically verify git_status drops empty `properties: {}` and `required: []`.
    const gitStatus = TOOL_DEFINITIONS.find(t => t.name === 'git_status')!;
    const gitParams = toGoogleTool(gitStatus).parameters as unknown as Record<string, unknown>;
    expect(gitParams.properties).toBeUndefined();
    expect(gitParams.required).toBeUndefined();
  });

  it('flattens nullable type arrays, unwraps unions, and protects integer enums', () => {
    const cleaned = sanitizeGoogleParameters({
      type: 'object',
      additionalProperties: false,
      required: ['query', 'scales', 'orphan'],
      properties: {
        query: { type: ['string', 'null'], format: 'uri', description: 'URL' },
        scales: {
          type: 'array',
          items: { type: 'integer', enum: [50, 75, 100], description: 'Scale %' },
        },
        mode: { type: 'string', enum: ['fast', 2, null] },
        note: { description: 'Optional', anyOf: [{ type: 'string' }, { type: 'null' }] },
        nested: {
          type: 'object',
          properties: {
            arr: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  flag: { type: ['boolean', 'null'] },
                  when: { type: 'string', format: 'date-time' },
                },
              },
            },
          },
        },
      },
    });

    const props = cleaned.properties as Record<string, Record<string, unknown>>;
    expect(props.query.type).toBe('string');
    expect(props.query.nullable).toBe(true);
    expect(props.query.format).toBeUndefined();

    const scaleItems = props.scales.items as Record<string, unknown>;
    expect(scaleItems.type).toBe('integer');
    expect(scaleItems.enum).toBeUndefined();
    expect(String(scaleItems.description)).toContain('50, 75, 100');

    expect(props.mode.enum).toEqual(['fast', '2']);
    expect(props.mode.nullable).toBe(true);

    expect(props.note.type).toBe('string');
    expect(props.note.nullable).toBe(true);
    expect(props.note.description).toBe('Optional');

    const innerProps = ((props.nested.properties as Record<string, Record<string, unknown>>)
      .arr.items as Record<string, Record<string, Record<string, unknown>>>).properties;
    expect(innerProps.flag.type).toBe('boolean');
    expect(innerProps.flag.nullable).toBe(true);
    expect(innerProps.when.format).toBe('date-time');

    expect(cleaned.required).toEqual(['query', 'scales']);
  });

  it('adds thoughtSignature fallback, coerces args objects, and merges adjacent user turns', () => {
    const { contents } = toGoogleHistory([
      { role: 'user', content: 'first' },
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 't1', name: 'git_status', input: 'bad' as unknown as Record<string, unknown> }],
      },
      { role: 'tool_result', results: [{ id: 't1', name: 'git_status', content: 'clean' }] },
      { role: 'user', content: 'next question' },
    ]);

    expect(contents).toHaveLength(3);
    const modelPart = contents[1].parts[0] as unknown as Record<string, unknown>;
    expect(modelPart.thoughtSignature).toBe('skip_thought_signature_validator');
    expect(modelPart.functionCall).toEqual({ name: 'git_status', args: {} });
    // Consecutive tool_result + user messages merge cleanly under one user turn.
    expect(contents[2].role).toBe('user');
    expect(contents[2].parts).toHaveLength(2);
  });

  it('sanitizes schemas on OpenAI-compatible Gemini/Vertex routes only when targeting gemini', () => {
    const rawTool = {
      name: 'probe',
      description: 'Probe',
      parameters: {
        type: 'object',
        properties: { scales: { type: 'array', items: { type: 'integer', enum: [50, 75] } } },
        additionalProperties: false,
      },
    } as unknown as ToolDefinition;

    const geminiOut = toOpenAITool(rawTool, 'openrouter/google/gemini-2.5-flash');
    expect((geminiOut as any).function.parameters.additionalProperties).toBeUndefined();
    expect((geminiOut as any).function.parameters.properties.scales.items.enum).toBeUndefined();

    const gptOut = toOpenAITool(rawTool, 'gpt-5');
    expect((gptOut as any).function.parameters.additionalProperties).toBe(false);
    expect((gptOut as any).function.parameters.properties.scales.items.enum).toEqual([50, 75]);
  });

  it('handles non-object subschemas safely', () => {
    expect(sanitizeGoogleSchema(null)).toEqual({ type: 'object' });
  });
});
