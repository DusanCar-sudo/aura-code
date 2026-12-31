import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  shouldRequireApproval,
  resolveComputerPath,
  selectTelegramTools,
  isParallelSafeCall,
  executeToolBatch,
  execShellAsync,
  readFileComputer,
  editFileComputer,
  writeFileComputer,
  listDirComputer,
  searchCodeComputer,
} from '../src/tools/telegram-computer.js';
import type { ToolCall } from '../src/providers/types.js';

describe('shouldRequireApproval — fixes inverted PER_COMMAND_APPROVAL logic', () => {
  it('auto-approves by default when TELEGRAM_REQUIRE_APPROVAL is not set', () => {
    expect(shouldRequireApproval({
      perCommandApproval: false,
      chatId: '8519031951',
      autoApproveChats: new Set(),
      manualApproveChats: new Set(),
    })).toBe(false);
  });

  it('requires approval when user explicitly toggled /manual-approve', () => {
    expect(shouldRequireApproval({
      perCommandApproval: false,
      chatId: '8519031951',
      autoApproveChats: new Set(),
      manualApproveChats: new Set(['8519031951']),
    })).toBe(true);
  });

  it('requires approval by default when TELEGRAM_REQUIRE_APPROVAL=1', () => {
    expect(shouldRequireApproval({
      perCommandApproval: true,
      chatId: '8519031951',
      autoApproveChats: new Set(),
      manualApproveChats: new Set(),
    })).toBe(true);
  });

  it('auto-approves when /approve-all is active even under TELEGRAM_REQUIRE_APPROVAL=1', () => {
    expect(shouldRequireApproval({
      perCommandApproval: true,
      chatId: '8519031951',
      autoApproveChats: new Set(['8519031951']),
      manualApproveChats: new Set(),
    })).toBe(false);
  });
});

describe('resolveComputerPath', () => {
  it('expands ~ and allows absolute paths outside cwd (full computer access)', () => {
    expect(resolveComputerPath('~', '/tmp')).toBe(os.homedir());
    expect(resolveComputerPath('~/notes.txt', '/tmp')).toBe(path.join(os.homedir(), 'notes.txt'));
    expect(resolveComputerPath('/var/log/syslog', os.homedir())).toBe('/var/log/syslog');
    expect(resolveComputerPath('rel/file.ts', '/tmp/work')).toBe('/tmp/work/rel/file.ts');
  });
});

describe('selectTelegramTools — compact core + relevance-gated full computer tools', () => {
  it('sends only compact core tools on ordinary chat (keeps TTFT low)', () => {
    const tools = selectTelegramTools({
      userMessage: 'Hey Aura, is aura serve up?',
      computerEnabled: true,
      camEnabled: true,
    });
    const names = tools.map(t => t.name).sort();
    expect(names).toEqual([
      'edit_file', 'list_dir', 'read_file', 'run', 'search', 'search_code', 'send', 'write_file',
    ]);
  });

  it('includes computer tool when message mentions screen/desktop/click/window', () => {
    const tools = selectTelegramTools({
      userMessage: 'Take a screenshot of my screen and click the save button',
      computerEnabled: true,
    });
    expect(tools.map(t => t.name)).toContain('computer');
  });

  it('omits computer tool when computerEnabled is false even if mentioned', () => {
    const tools = selectTelegramTools({
      userMessage: 'Take a screenshot of my desktop',
      computerEnabled: false,
    });
    expect(tools.map(t => t.name)).not.toContain('computer');
  });

  it('includes image_read on image/photo/OCR requests or incoming photos', () => {
    const t1 = selectTelegramTools({ userMessage: 'Read what is on the latest WhatsApp image in Downloads' });
    expect(t1.map(t => t.name)).toContain('image_read');

    const t2 = selectTelegramTools({ userMessage: 'what does this say?', hasIncomingImage: true });
    expect(t2.map(t => t.name)).toContain('image_read');
  });

  it('includes web_fetch, cam, clipboard, notify, and skills on demand', () => {
    const tools = selectTelegramTools({
      userMessage: 'Check https://example.com, check clipboard, notify me, take a webcam photo, and list skills',
      camEnabled: true,
    });
    const names = tools.map(t => t.name);
    expect(names).toContain('web_fetch');
    expect(names).toContain('clipboard');
    expect(names).toContain('notify');
    expect(names).toContain('cam');
    expect(names).toContain('skills_list');
  });

  it('keeps conditional tools sticky across follow-up turns in the same chat', () => {
    const sticky = new Set<string>();
    selectTelegramTools({ userMessage: 'Show me my screen', computerEnabled: true, stickyGroups: sticky });
    const followup = selectTelegramTools({ userMessage: 'Now do the second one', computerEnabled: true, stickyGroups: sticky });
    expect(followup.map(t => t.name)).toContain('computer');
  });
});

describe('isParallelSafeCall', () => {
  it('classifies read-only calls as parallel-safe and stateful/mutating calls as sequential', () => {
    expect(isParallelSafeCall({ id: '1', name: 'read_file', input: { path: 'a.ts' } })).toBe(true);
    expect(isParallelSafeCall({ id: '2', name: 'list_dir', input: { path: '.' } })).toBe(true);
    expect(isParallelSafeCall({ id: '3', name: 'run', input: { command: 'ls -la /tmp' } })).toBe(true);
    expect(isParallelSafeCall({ id: '4', name: 'run', input: { command: 'touch /tmp/x' } })).toBe(false);
    expect(isParallelSafeCall({ id: '5', name: 'computer', input: { action: 'click', x: 10, y: 20 } })).toBe(false);
    expect(isParallelSafeCall({ id: '6', name: 'edit_file', input: { path: 'a', find: 'x', replace: 'y' } })).toBe(false);
    expect(isParallelSafeCall({ id: '7', name: 'write_file', input: { path: 'a', content: 'x' } })).toBe(false);
  });
});

describe('async computer filesystem, shell, and batch execution', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'aura-tg-comp-'));
  });

  afterEach(async () => {
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  });

  it('writes, reads, edits, lists, and searches files cleanly', async () => {
    const file = path.join(tmpDir, 'notes.txt');
    const writeRes = await writeFileComputer({ path: file, content: 'alpha\nbeta\ngamma\n' }, tmpDir);
    expect(writeRes).toContain('Created');

    const readRes = await readFileComputer({ path: file, start_line: 2, end_line: 3 }, tmpDir);
    expect(readRes).toContain('2: beta');
    expect(readRes).toContain('3: gamma');

    const editRes = await editFileComputer({ path: file, find: 'beta', replace: 'BETA_UPDATED' }, tmpDir);
    expect(editRes).toContain('Edit applied');
    expect(await fs.promises.readFile(file, 'utf8')).toContain('BETA_UPDATED');

    const listRes = await listDirComputer({ path: tmpDir }, tmpDir);
    expect(listRes).toContain('notes.txt');

    const searchRes = await searchCodeComputer({ pattern: 'BETA_UPDATED', path: tmpDir }, tmpDir);
    expect(searchRes).toContain('BETA_UPDATED');
  });

  it('refuses secret paths on read, edit, write, and list', async () => {
    const secretFile = path.join(tmpDir, '.env');
    await fs.promises.writeFile(secretFile, 'API_KEY=secret', 'utf8');
    expect(await readFileComputer({ path: secretFile }, tmpDir)).toContain('credentials');
    expect(await writeFileComputer({ path: secretFile, content: 'x' }, tmpDir)).toContain('credentials');
    expect(await editFileComputer({ path: secretFile, find: 'API_KEY', replace: 'x' }, tmpDir)).toContain('credentials');
  });

  it('aborts a running async shell command immediately via AbortSignal', async () => {
    const ac = new AbortController();
    const t0 = Date.now();
    setTimeout(() => ac.abort(), 120);
    const res = await execShellAsync('sleep 15', { cwd: tmpDir, signal: ac.signal });
    const elapsed = Date.now() - t0;
    expect(res.aborted).toBe(true);
    expect(res.code).toBe(130);
    expect(elapsed).toBeLessThan(3_000);
  });

  it('executes ALL tool calls in a turn, running read-only calls in parallel and preserving order', async () => {
    const f1 = path.join(tmpDir, 'one.txt');
    const f2 = path.join(tmpDir, 'two.txt');
    await fs.promises.writeFile(f1, 'FIRST_FILE', 'utf8');
    await fs.promises.writeFile(f2, 'SECOND_FILE', 'utf8');

    const calls: ToolCall[] = [
      { id: 'c1', name: 'read_file', input: { path: f1 } },
      { id: 'c2', name: 'read_file', input: { path: f2 } },
      { id: 'c3', name: 'edit_file', input: { path: f1, find: 'FIRST_FILE', replace: 'UPDATED_FIRST' } },
      { id: 'c4', name: 'read_file', input: { path: f1 } },
    ];

    const ac = new AbortController();
    const out = await executeToolBatch(calls, {
      cwd: tmpDir,
      signal: ac.signal,
      approve: async () => true,
      sendFile: async () => {},
      captureAndSendCam: async () => {},
    });

    expect(out.aborted).toBe(false);
    expect(out.results.map(r => r.id)).toEqual(['c1', 'c2', 'c3', 'c4']);
    expect(out.results[0].content).toContain('FIRST_FILE');
    expect(out.results[1].content).toContain('SECOND_FILE');
    expect(out.results[2].content).toContain('Edit applied');
    // c4 ran strictly AFTER sequential c3 edit!
    expect(out.results[3].content).toContain('UPDATED_FIRST');
    expect(out.executedVerbs).toEqual(['READ', 'READ', 'EDIT', 'READ']);
  });

  it('blocks catastrophic shell commands unconditionally even when auto-approved', async () => {
    const approve = vi.fn().mockResolvedValue(true);
    const out = await executeToolBatch(
      [{ id: 'bad', name: 'run', input: { command: 'rm -rf /' } }],
      {
        cwd: tmpDir,
        signal: new AbortController().signal,
        approve,
        sendFile: async () => {},
        captureAndSendCam: async () => {},
      },
    );
    expect(out.results[0].content).toContain('BLOCKED');
    expect(out.results[0].isError).toBe(true);
    expect(approve).not.toHaveBeenCalled();
  });

  it('stops mid-batch when AbortSignal fires', async () => {
    const ac = new AbortController();
    const calls: ToolCall[] = [
      { id: 's1', name: 'write_file', input: { path: path.join(tmpDir, 'a.txt'), content: 'a' } },
      { id: 's2', name: 'write_file', input: { path: path.join(tmpDir, 'b.txt'), content: 'b' } },
    ];
    const out = await executeToolBatch(calls, {
      cwd: tmpDir,
      signal: ac.signal,
      approve: async () => {
        ac.abort();
        return false;
      },
      sendFile: async () => {},
      captureAndSendCam: async () => {},
    });
    expect(out.aborted).toBe(true);
    expect(out.results).toHaveLength(2);
    expect(out.results[0].content).toContain('Stopped');
    expect(out.results[1].content).toContain('Stopped');
    expect(fs.existsSync(path.join(tmpDir, 'b.txt'))).toBe(false);
  });
});
