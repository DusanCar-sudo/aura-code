import { describe, it, expect } from 'vitest';
import { mergeSwarmOutcomes, isBlocked, pipelineHandoff, type SwarmAgentOutcome } from '../src/agent/swarm.js';

const a = (name: string) => ({ id: name, name });
const o = (name: string, success: boolean, summary: string, files: string[] = []): SwarmAgentOutcome =>
  ({ agent: a(name), success, summary, files });

describe('swarm outcomes', () => {
  it('flags [blocked] agents instead of counting them as done', () => {
    const merged = mergeSwarmOutcomes([o('a', true, 'ok'), o('b', true, '[blocked] login required')]);
    expect(merged.summary).toContain('1/2 agents completed, 1 blocked');
    expect(merged.summary).toContain('⚠ blocked');
    expect(merged.success).toBe(true);
  });
  it('is not a success when only blocked agents ran', () => {
    expect(mergeSwarmOutcomes([o('b', true, '[blocked] no token')]).success).toBe(false);
  });
  it('detects blocked by flag or prefix', () => {
    expect(isBlocked({ ...o('x', true, 'fine'), blocked: true })).toBe(true);
    expect(isBlocked(o('x', true, 'fine'))).toBe(false);
  });
  it('pipeline handoff carries summary and files', () => {
    const h = pipelineHandoff(o('plan', true, 'did X', ['a.ts']));
    expect(h).toContain('did X');
    expect(h).toContain('a.ts');
  });
});
