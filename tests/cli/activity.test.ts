import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  condenseThought,
  compactToolDetail,
  compactErrorSnippet,
  formatElapsed,
  formatToolBatch,
} from '../../src/cli/activity.js';
import { createTerminalDisplay, type Display } from '../../src/cli/display.js';
import { createTuiDisplay, destroyTui, initTui } from '../../src/cli/tui.js';
import { runAgentLoop } from '../../src/agent/loop.js';
import { PermissionSystem } from '../../src/safety/permissions.js';
import type { LLMProvider, StreamChunk, ToolCall } from '../../src/providers/types.js';
import type { ProjectContext } from '../../src/agent/context.js';

function stripAnsi(s: string): string {
  return s
    .replace(/\x1b\][^\x07]*\x07/g, '')
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
}

describe('condenseThought', () => {
  it('keeps only the first concise sentence and strips markdown/newlines', () => {
    const raw = `## Plan\nLet me inspect \`src/cli/tui.ts\` first. Then I will read display.ts and edit both files.\n\n\`\`\`ts\nconst x = 1;\n\`\`\``;
    expect(condenseThought(raw)).toBe('Plan');
  });

  it('strips think tags and takes the first sentence', () => {
    const raw = `<think>Checking the TUI display hooks to locate toolCall formatting. Next I should inspect loop.ts as well.</think>`;
    expect(condenseThought(raw)).toBe('Checking the TUI display hooks to locate toolCall formatting.');
  });

  it('clamps overly long thoughts cleanly at a word boundary', () => {
    const raw = 'Investigating every single caller of runAgentLoop across the entire repository to verify no duplicate output occurs anywhere';
    const out = condenseThought(raw, 60);
    expect(out.length).toBeLessThanOrEqual(60);
    expect(out.endsWith('…')).toBe(true);
    expect(out).not.toContain('\n');
  });

  it('returns empty string for blank or code-only input', () => {
    expect(condenseThought('   \n\t  ')).toBe('');
    expect(condenseThought('```bash\nls -la\n```')).toBe('');
  });
});

describe('compactToolDetail', () => {
  it('collapses multi-line run_shell commands into one short line', () => {
    const cmd = 'cd /mnt/bigdata/aura/aura-code &&\ngit status -s &&\nnpm test -- --run tests/cli/tui.test.ts';
    const out = compactToolDetail('run_shell', { command: cmd }, 44);
    expect(out).not.toContain('\n');
    expect(out.length).toBeLessThanOrEqual(44);
    expect(out.endsWith('…')).toBe(true);
  });

  it('shortens deep file paths while keeping line ranges on read_file', () => {
    const out = compactToolDetail('read_file', {
      path: '/mnt/bigdata/aura/aura-code/src/cli/display.ts',
      start_line: 10,
      end_line: 40,
    }, 32);
    expect(out).toContain('display.ts:10-40');
    expect(out.length).toBeLessThanOrEqual(32);
  });
});

describe('compactErrorSnippet & formatElapsed', () => {
  it('strips redundant Error: prefix and keeps one short line', () => {
    expect(compactErrorSnippet('Error: ENOENT: no such file\n    at fs.readFile')).toBe('ENOENT: no such file');
    expect(compactErrorSnippet('Tool error: Exit code 1\nFAIL tests/foo.test.ts')).toBe('Exit code 1');
  });

  it('formats ms under 1s and seconds at/above 1s', () => {
    expect(formatElapsed(84)).toBe('84ms');
    expect(formatElapsed(1420)).toBe('1.4s');
  });
});

describe('formatToolBatch', () => {
  it('renders a single tool cleanly on one line', () => {
    expect(formatToolBatch([
      { name: 'run_shell', detail: 'git status', elapsedMs: 42 },
    ])).toBe('run_shell  git status  (42ms)');
  });

  it('groups repeated tools and surfaces edited file basenames', () => {
    const line = formatToolBatch([
      { name: 'read_file', detail: 'src/cli/tui.ts', elapsedMs: 5 },
      { name: 'run_shell', detail: 'git status', elapsedMs: 120 },
      { name: 'read_file', detail: 'src/cli/display.ts', elapsedMs: 4 },
      { name: 'edit_file', detail: 'src/cli/tui.ts', elapsedMs: 15, filePath: '/repo/src/cli/tui.ts' },
      { name: 'edit_file', detail: 'src/cli/display.ts', elapsedMs: 16, filePath: '/repo/src/cli/display.ts' },
      { name: 'run_tests', detail: 'all tests', elapsedMs: 1240 },
    ]);
    expect(line).toBe('6 steps · read_file ×2, run_shell, edit_file ×2 (tui.ts, display.ts), run_tests  (1.4s)');
  });
});

describe('compact vs verbose terminal display', () => {
  let logs: string[] = [];
  let logSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    logs = [];
    logSpy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(stripAnsi(args.map(String).join(' ')));
    });
  });

  afterEach(() => {
    logSpy.mockRestore();
  });

  it('defaults to compact mode and collapses a multi-tool burst into one line', () => {
    const display = createTerminalDisplay();
    expect(display.isVerbose?.()).toBe(false);

    display.thought?.('Let me check git status and inspect tui.ts. Then I will apply the fix.');
    display.toolCall('run_shell', { command: 'git status\nls -la' });
    display.toolResult('run_shell', 'M src/cli/tui.ts\nM src/cli/display.ts\nline 3\nline 4', 50);
    display.toolCall('read_file', { path: 'src/cli/tui.ts' });
    display.toolResult('read_file', 'const a = 1;\nconst b = 2;', 10);
    display.toolCall('edit_file', { path: 'src/cli/tui.ts' });
    display.toolResult('edit_file', 'Edited src/cli/tui.ts', 20);
    // Nothing from the tool burst printed yet until flushed by stopThinking/thought/summary.
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain('· Let me check git status and inspect tui.ts.');

    display.stopThinking?.();
    expect(logs).toHaveLength(2);
    expect(logs[1]).toContain('3 steps · run_shell, read_file, edit_file (tui.ts)');
    expect(logs[1]).not.toContain('const a = 1');
  });

  it('immediately flushes prior tools and surfaces errors concisely in compact mode', () => {
    const display = createTerminalDisplay();
    display.toolCall('read_file', { path: 'a.ts' });
    display.toolResult('read_file', 'ok', 5);
    display.toolCall('run_shell', { command: 'npm test' });
    display.toolResult('run_shell', 'Error: Exit code 1\nFAIL tests/x.test.ts\nstack line', 300);

    expect(logs).toHaveLength(2);
    expect(logs[0]).toContain('read_file  a.ts');
    expect(logs[1]).toContain('✗ run_shell  npm test — Exit code 1');
    expect(logs[1]).not.toContain('stack line');
  });

  it('prints every tool call and result preview when verbose is enabled', () => {
    const display = createTerminalDisplay({ verbose: true });
    expect(display.isVerbose?.()).toBe(true);

    display.toolCall('run_shell', { command: 'echo hello' });
    display.toolResult('run_shell', 'hello', 12);

    expect(logs.length).toBeGreaterThanOrEqual(2);
    expect(logs.join('\n')).toContain('run_shell');
    expect(logs.join('\n')).toContain('echo hello');
    expect(logs.join('\n')).toContain('hello');
  });
});

describe('compact TUI display', () => {
  let chunks: string[] = [];
  let writeSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers();
    chunks = [];
    Object.defineProperty(process.stdout, 'columns', { configurable: true, value: 100 });
    Object.defineProperty(process.stdout, 'rows', { configurable: true, value: 30 });
    writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => {
      chunks.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);
  });

  afterEach(() => {
    try { destroyTui(); } catch { /* ignore */ }
    vi.clearAllTimers();
    vi.useRealTimers();
    writeSpy.mockRestore();
  });

  it('batches tools into one compact line and condenses thoughts in TUI compact mode', () => {
    initTui();
    const display = createTuiDisplay();
    chunks = [];

    display.thought?.('Checking display hooks in src/cli/tui.ts. Second sentence should be dropped.');
    display.toolCall('run_shell', { command: 'git status' });
    vi.advanceTimersByTime(120);
    // Live spinner shows the running tool in place.
    expect(stripAnsi(chunks.join(''))).toContain('run_shell');

    chunks = [];
    display.toolResult('run_shell', 'lots of stdout\nline 2\nline 3\nline 4', 80);
    display.toolCall('read_file', { path: 'src/cli/tui.ts' });
    display.toolResult('read_file', 'file contents here', 12);
    display.stopThinking?.();

    const plain = stripAnsi(chunks.join(''));
    expect(plain).toContain('2 steps · run_shell, read_file');
    expect(plain).not.toContain('lots of stdout');
    expect(plain).not.toContain('file contents here');
  });
});

describe('runAgentLoop condensed thought routing', () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'aura-activity-loop-'));
    fs.writeFileSync(path.join(tmpRoot, 'hello.txt'), 'world\n');
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  function makeProvider(): LLMProvider {
    let turn = 0;
    return {
      name: 'mock',
      model: 'mock-model',
      async complete() {
        return { text: '', toolCalls: [], stopReason: 'done' };
      },
      async *stream(): AsyncGenerator<StreamChunk> {
        turn++;
        if (turn === 1) {
          const call: ToolCall = { id: 'c1', name: 'read_file', input: { path: 'hello.txt' } };
          yield { type: 'text', text: 'Let me inspect hello.txt first. Then I will answer your question.' };
          yield { type: 'tool_start', name: call.name, id: call.id };
          yield { type: 'tool_end', call };
          yield { type: 'done', response: { text: 'Let me inspect hello.txt first. Then I will answer your question.', toolCalls: [call], stopReason: 'tools' } };
          return;
        }
        yield { type: 'text', text: 'hello.txt contains "world".' };
        yield { type: 'done', response: { text: 'hello.txt contains "world".', toolCalls: [], stopReason: 'done' } };
      },
    };
  }

  function makeContext(): ProjectContext {
    return {
      name: 'tmp',
      root: tmpRoot,
      language: 'TypeScript',
      framework: 'none',
      tree: 'hello.txt',
      config: '',
      auraRules: '',
      agentNotes: '',
      readme: '',
      recentCommits: '',
    };
  }

  it('routes intermediate narration to thought() and suppresses duplicate streamText() in compact mode', async () => {
    const streamed: string[] = [];
    const previews: string[] = [];
    const thoughts: string[] = [];
    const display: Display = {
      agentThinking: () => {},
      streamText: (t) => streamed.push(t),
      streamEnd: () => {},
      streamThought: (t) => previews.push(t),
      thought: (t) => thoughts.push(t),
      isVerbose: () => false,
      toolStart: () => {},
      toolCall: () => {},
      toolResult: () => {},
      toolBlocked: () => {},
      warning: () => {},
      success: () => {},
      error: () => {},
      header: () => {},
      summary: () => {},
      showPlan: () => {},
      stepStarted: () => {},
      stepCompleted: () => {},
    };

    const res = await runAgentLoop({
      provider: makeProvider(),
      task: 'read hello.txt',
      context: makeContext(),
      permissions: new PermissionSystem('auto'),
      display,
      checkpoints: false,
      noGapPass: true,
    });

    expect(res.success).toBe(true);
    expect(res.summary).toContain('hello.txt contains "world".');
    expect(streamed).toEqual([]);
    expect(previews.length).toBeGreaterThan(0);
    expect(thoughts).toEqual(['Let me inspect hello.txt first. Then I will answer your question.']);
  });

  it('streams via streamText() when verbose mode is enabled', async () => {
    const streamed: string[] = [];
    const thoughts: string[] = [];
    const display: Display = {
      agentThinking: () => {},
      streamText: (t) => streamed.push(t),
      streamEnd: () => {},
      thought: (t) => thoughts.push(t),
      isVerbose: () => true,
      toolStart: () => {},
      toolCall: () => {},
      toolResult: () => {},
      toolBlocked: () => {},
      warning: () => {},
      success: () => {},
      error: () => {},
      header: () => {},
      summary: () => {},
      showPlan: () => {},
      stepStarted: () => {},
      stepCompleted: () => {},
    };

    const res = await runAgentLoop({
      provider: makeProvider(),
      task: 'read hello.txt',
      context: makeContext(),
      permissions: new PermissionSystem('auto'),
      display,
      checkpoints: false,
      noGapPass: true,
    });

    expect(res.success).toBe(true);
    expect(streamed.length).toBe(2);
    expect(thoughts).toEqual([]);
  });
});
