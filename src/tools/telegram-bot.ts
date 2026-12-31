#!/usr/bin/env node
// Aura Telegram Bot — listens for messages, processes them, responds
// Uses https module instead of fetch (Node fetch broken on this system)
// Usage: npx tsx src/tools/telegram-bot.ts

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as https from 'https';
import { execFile, spawn } from 'child_process';
import { promisify } from 'util';
import { isSecretPath } from '../safety/secret-paths.js';
import { createProvider, registerCustomProviders, getAllModels, isModelConfigured, LOCAL_ONLY_PROVIDERS } from '../providers/factory.js';
import { loadProjectConfig, withGlobalProviders } from '../config/project-config.js';
import { transcribeFile, synthesizeSpeech } from './dictate.js';
import {
  normalizeAudioMode, shouldSendAudio, stripForSpeech, DEFAULT_AUDIO_MIN_CHARS,
  type AudioReplyMode,
} from './telegram-audio-policy.js';
import { textToSpeech, sendVoiceMessage } from './telegram-voice.js';
import {
  parseAgentAction, stripDirectives, hasToolCallResidue, claimsDelivery,
  formatExecResult, isCatastrophic, isReadOnlyCommand,
  type ParsedAction,
} from './telegram-actions.js';
import { TypingController, type TelegramChatAction } from './telegram-typing.js';
import {
  BOT_MENU_COMMANDS,
  buildMainMenuCard, buildAllCommandsCard, buildEffortMenuCard,
  buildComputerMenuCard, buildApprovalMenuCard, buildNewChatConfirmCard,
  createModelPickerState, renderProviderPickerCard, renderModelListCard, renderModelConfirmCard,
  friendlyEffortName,
  type TelegramMenuCard, type ModelPickerState,
} from './telegram-menus.js';
import {
  shouldRequireApproval, selectTelegramTools, executeToolBatch,
  execShellAsync, readFileComputer, listDirComputer, searchCodeComputer,
  resolveComputerPath,
} from './telegram-computer.js';
import {
  computerTool, setComputerUseEnabled, isComputerUseEnabled, closeComputer, computerState,
} from './computer.js';
import { checkComputerUseGate, COMPUTER_USE_ENV, isAcknowledged } from './screen/disclosure.js';
import { sniffImage } from './image-read.js';
import { elideToolCallArgs, pruneToolResultImages } from '../agent/tool-elision.js';
import { parseEffort, EFFORT_LEVELS } from '../providers/effort.js';
import { skillInstructions, skillGuidance, TASK_GUIDANCE_DELIMITER } from '../agent/task-guidance.js';
import { getApiKey } from '../util/env.js';
import pkg from '../../package.json';
import { loadKeysIntoEnv } from '../setup/key-store.js';
import { loadUnifiedMemory } from '../agent/unified-memory.js';
import type { HistoryMessage, LLMProvider, ToolCall } from '../providers/types.js';
import type { ChatSession } from '../agent/session-store.js';
import { auraPath } from '../util/aura-home.js';

const execFileAsync = promisify(execFile);

// ─────────────────────────────────────────────────────────────────────────────
// Config
// ─────────────────────────────────────────────────────────────────────────────

interface TelegramConfig {
  bot_token: string;
  default_chat_id?: string;
  model?: string;          // LLM model for chat (default: deepseek/deepseek-v4-flash)
  system_prompt?: string;  // system prompt override
  /** Telegram user IDs allowed to use the bot. If set, everyone else is
   *  refused (the bot can run shell commands, so this gate is mandatory). */
  allowed_user_ids?: string | string[];
  /** Enable /run (a shell over Telegram). Default off. */
  allow_run?: boolean;
  /** Enable /cam (webcam snapshots over Telegram). Default off. */
  allow_cam?: boolean;
  /** Enable GUI desktop control (`computer` tool + `/screen`). Defaults to on
   *  for allowlisted bots when AURA_COMPUTER_USE=1 is set or explicitly true. */
  allow_computer?: boolean;
  /** Reasoning effort for Telegram chat: none | minimal | low (default) | medium | high | default. */
  reasoning_effort?: string;
  /** Max multi-step tool rounds per Telegram turn (default 12, max 25). */
  max_steps?: number;
  /** Voice-note replies: 'off' | 'voice-only' | 'auto' (default) | 'always'.
   *  'auto' = text always, plus a voice note for voice-in messages and for
   *  substantial conversational replies (≥ audio_min_chars). */
  audio_replies?: string;
  /** Reply length (chars) at which 'auto' mode adds a voice note. Default 500. */
  audio_min_chars?: number;
}

function loadConfig(): TelegramConfig {
  const configPath = auraPath('telegram.json');
  if (!fs.existsSync(configPath)) {
    console.error('❌ Config not found. Create ~/.aura/telegram.json');
    process.exit(1);
  }
  return JSON.parse(fs.readFileSync(configPath, 'utf8'));
}

// ─────────────────────────────────────────────────────────────────────────────
// HTTPS helper (no fetch dependency)
// ─────────────────────────────────────────────────────────────────────────────

// Must run before loadConfig()/any provider is built: this is what puts the
// stored keys into process.env for this process.
loadKeysIntoEnv();

const config = loadConfig();
const TOKEN = config.bot_token;
function OFFSET_FILE(): string { return auraPath('telegram.offset'); }

// ── Authorization: only allowed users may talk to the bot ────────────────────
// The bot can run shell commands, send files, and take webcam photos, so an
// open door means anyone who finds it controls the PC. If allowed_user_ids is
// set, everyone else is silently refused.
const ALLOWED_USER_IDS: string[] = (() => {
  const raw = config.allowed_user_ids ?? process.env.TELEGRAM_BOT_ALLOWED_USER_IDS;
  if (!raw) return [];
  // The setup wizard saves "id1,id2" as one string; split it, or a second
  // id makes the whole list match nobody.
  return (Array.isArray(raw) ? raw : [raw]).flatMap(v => String(v).split(',')).map(v => v.trim()).filter(Boolean);
})();

// /run and /cam are off unless telegram.json turns them on: a shell and a
// camera are the two things a stranger holding the owner's Telegram most
// wants. (Free-text requests still go to the agent, under its permissions.)
const ALLOW_RUN = config.allow_run === true;
const ALLOW_CAM = config.allow_cam === true;

// Desktop GUI computer control (`computer` tool + `/screen`): enabled for
// allowlisted bots when explicitly turned on in telegram.json or when
// AURA_COMPUTER_USE=1 is present in the environment (and not explicitly
// disabled via `"allow_computer": false`). Never enabled for an unpaired bot.
const ALLOW_COMPUTER_INITIAL = ALLOWED_USER_IDS.length > 0 && config.allow_computer !== false && (
  config.allow_computer === true ||
  /^(1|true|yes)$/i.test((process.env[COMPUTER_USE_ENV] ?? '').trim())
);
if (ALLOW_COMPUTER_INITIAL) {
  if (config.allow_computer === true && !process.env[COMPUTER_USE_ENV] && isAcknowledged()) {
    process.env[COMPUTER_USE_ENV] = '1';
  }
  setComputerUseEnabled(true);
}
let botUsername = '(resolving…)';

// ── Audio replies: when to attach a voice note alongside the text reply ──────
const AUDIO_MODE: AudioReplyMode = normalizeAudioMode(config.audio_replies);
const AUDIO_MIN_CHARS: number =
  Number.isFinite(config.audio_min_chars) && (config.audio_min_chars as number) > 0
    ? (config.audio_min_chars as number)
    : DEFAULT_AUDIO_MIN_CHARS;

function isAuthorized(userId: string | number | undefined): boolean {
  // Fail closed. With no allowlist this used to answer anyone who found the
  // bot (behind an approval tap); now nobody gets in until the owner pairs.
  return userId != null && ALLOWED_USER_IDS.includes(String(userId));
}

/** What an unauthorized sender is told. Unpaired, it says how to pair. */
function refusalFor(userId: string | number | undefined): string {
  if (ALLOWED_USER_IDS.length > 0) return '🚫 Not authorized.';
  return [
    '🔒 This bot is not paired with anyone yet, so it answers no one.',
    `Your Telegram user ID is ${userId ?? 'unknown'}.`,
    'If this is your bot: on the PC add it to ~/.aura/telegram.json as',
    `  "allowed_user_ids": ["${userId ?? 'YOUR_ID'}"]`,
    'and restart the bot.',
  ].join('\n');
}

// Register custom providers from project's .aura.json, then ~/.aura.json
const projectCfg = loadProjectConfig(process.cwd());
registerCustomProviders(withGlobalProviders(projectCfg.providers));

// Two separate HTTPS pools: `pollAgent` (1 socket) serves ONLY `getUpdates`
// long-polling, while `apiAgent` (16 sockets) serves sendMessage,
// sendChatAction (typing), sendDocument, answerCallbackQuery, getFile, etc.
// Sharing a single `maxSockets: 1` agent queued EVERY outgoing reply and
// typing pulse behind the 30-second getUpdates long-poll — adding 0–30s of
// artificial latency to every single message!
const pollAgent = new https.Agent({ keepAlive: true, maxSockets: 1 });
const apiAgent = new https.Agent({ keepAlive: true, maxSockets: 16 });

// req.setTimeout is an INACTIVITY timer: it only fires when the socket sits
// idle with no bytes flowing. A keep-alive socket killed silently mid-request
// (NAT rebind, carrier path drop, Telegram 5xx stall) delivers no 'end', no
// 'error' and no idle tick — so the promise never settles and the caller's
// while-loop stops turning over. A wall-clock deadline that destroys the
// request guarantees the promise settles and the loop resumes.
const POLL_INACTIVITY_TIMEOUT_MS = 35_000;
const POLL_HARD_TIMEOUT_MS = 45_000;
const API_INACTIVITY_TIMEOUT_MS = 15_000;
const API_HARD_TIMEOUT_MS = 20_000;

// ─────────────────────────────────────────────────────────────────────────────
// Single-instance lock
// ─────────────────────────────────────────────────────────────────────────────
// Two bot processes on one token both read ~/.aura/telegram.offset, both
// advance it, and updates get processed twice or dropped between them. An
// exclusive lockfile makes the second process refuse to start instead.

function LOCK_FILE(): string { return auraPath('telegram.lock'); }

/** True when a process with this pid currently exists. */
function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);   // signal 0 = existence check, sends nothing
    return true;
  } catch (e: any) {
    // EPERM means it exists but belongs to another user — still alive.
    return e?.code === 'EPERM';
  }
}

let lockHeld = false;

/** Take the exclusive lock, or exit(1) naming the process that holds it. */
function acquireLock(): void {
  fs.mkdirSync(path.dirname(LOCK_FILE()), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      // 'wx' fails if the file exists — atomic create, no TOCTOU window.
      fs.writeFileSync(LOCK_FILE(), String(process.pid), { flag: 'wx' });
      lockHeld = true;
      return;
    } catch (e: any) {
      if (e?.code !== 'EEXIST') throw e;
      const holder = parseInt(fs.readFileSync(LOCK_FILE(), 'utf8').trim(), 10);
      if (pidAlive(holder)) {
        console.error(
          `[${ts()}] 🚫 Another Aura Telegram bot is already running (pid ${holder}).\n` +
          `   Two pollers on one token cause 409 Conflict and duplicate/dropped messages.\n` +
          `   Stop it first:  kill ${holder}   (or: systemctl --user stop aura-telegram.service)`,
        );
        process.exit(1);
      }
      // Stale lock from a crashed run — reclaim it and retry the create.
      console.error(`[${ts()}]   ⚠️ Stale lock from dead pid ${holder} — reclaiming.`);
      try { fs.unlinkSync(LOCK_FILE()); } catch { /* raced; the retry settles it */ }
    }
  }
  console.error(`[${ts()}] 🚫 Could not acquire ${LOCK_FILE()}.`);
  process.exit(1);
}

/** Release the lock, but only if it is still ours. */
function releaseLock(): void {
  if (!lockHeld) return;
  lockHeld = false;
  try {
    const holder = parseInt(fs.readFileSync(LOCK_FILE(), 'utf8').trim(), 10);
    if (holder === process.pid) fs.unlinkSync(LOCK_FILE());
  } catch { /* already gone */ }
}

process.on('exit', releaseLock);
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  process.on(sig, () => {
    typing.stopAll();
    void closeComputer();
    releaseLock();
    process.exit(0);   // triggers 'exit' too; releaseLock is idempotent
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Update de-duplication + offset watermark
// ─────────────────────────────────────────────────────────────────────────────
// Second layer under the lock: even if an update somehow arrives twice (a
// replayed offset, a lock bypassed by a foreign poller), it is handled once.

const DEDUPE_MAX = 1000;
const seenUpdateIds = new Set<number>();

/** True the first time an update_id is seen; false on every repeat. */
function claimUpdateId(id: number): boolean {
  if (seenUpdateIds.has(id)) return false;
  seenUpdateIds.add(id);
  // FIFO eviction — Set preserves insertion order, so the first key is oldest.
  while (seenUpdateIds.size > DEDUPE_MAX) {
    const oldest = seenUpdateIds.values().next().value;
    if (oldest === undefined) break;
    seenUpdateIds.delete(oldest);
  }
  return true;
}

// Handlers run detached (see the dispatch site in poll() for why awaiting them
// would deadlock on approval taps), so the on-disk offset must NOT run ahead of
// them: a crash mid-handler would drop the message entirely. We therefore
// persist a watermark — the lowest update_id still being processed — so a
// restart replays anything that was in flight rather than skipping it.
const inFlightUpdateIds = new Set<number>();
let highestSeenUpdateId = 0;

function loadOffset(): number {
  try {
    return parseInt(fs.readFileSync(OFFSET_FILE(), 'utf8').trim(), 10) || 0;
  } catch {
    return 0;
  }
}

function saveOffset(offset: number): void {
  fs.writeFileSync(OFFSET_FILE(), String(offset), 'utf8');
}

/**
 * Persist the durable watermark: everything below it is fully handled.
 * With work in flight that is the lowest in-flight id; with none, it is one
 * past the highest update we have seen.
 */
function persistWatermark(): void {
  let lowest = Infinity;
  for (const id of inFlightUpdateIds) if (id < lowest) lowest = id;
  const watermark = lowest === Infinity ? highestSeenUpdateId + 1 : lowest;
  if (watermark > 0) saveOffset(watermark);
}

function apiPost(
  method: string,
  body?: Record<string, unknown>,
  opts?: { timeoutMs?: number },
): Promise<any> {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : '';
    const inactivityMs = opts?.timeoutMs ?? API_INACTIVITY_TIMEOUT_MS;
    const hardMs = opts?.timeoutMs ? Math.max(opts.timeoutMs + 2_000, opts.timeoutMs) : API_HARD_TIMEOUT_MS;
    const options: https.RequestOptions = {
      hostname: 'api.telegram.org',
      port: 443,
      path: `/bot${TOKEN}/${method}`,
      method: 'POST',
      family: 4, // force IPv4 — IPv6 may not be routable
      agent: apiAgent,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(data),
      },
    };

    const req = https.request(options, (res) => {
      let responseData = '';
      res.on('data', (chunk) => { responseData += chunk; });
      res.on('end', () => {
        try {
          const parsed = JSON.parse(responseData);
          if (!parsed.ok) {
            reject(new Error(`Telegram: ${parsed.description} (${parsed.error_code})`));
          } else {
            resolve(parsed.result);
          }
        } catch {
          reject(new Error(`Parse error: ${responseData.slice(0, 200)}`));
        }
      });
    });

    req.on('error', (e: any) => reject(new Error(`HTTPS error: ${e?.message || e?.code || JSON.stringify(e)}`)));
    req.setTimeout(inactivityMs, () => {
      req.destroy();
      reject(new Error(`Request timeout (${inactivityMs / 1000}s idle)`));
    });
    const postDeadline = setTimeout(() => {
      req.destroy();
      reject(new Error(`Request timeout (hard deadline ${hardMs / 1000}s)`));
    }, hardMs);
    if (typeof postDeadline.unref === 'function') postDeadline.unref();
    req.on('close', () => clearTimeout(postDeadline));

    if (data) req.write(data);
    req.end();
  });
}

function apiGet(
  method: string,
  params?: Record<string, string>,
  opts?: { longPoll?: boolean },
): Promise<any> {
  return new Promise((resolve, reject) => {
    const qs = params ? '?' + new URLSearchParams(params).toString() : '';
    const longPoll = opts?.longPoll === true;
    const inactivityMs = longPoll ? POLL_INACTIVITY_TIMEOUT_MS : API_INACTIVITY_TIMEOUT_MS;
    const hardMs = longPoll ? POLL_HARD_TIMEOUT_MS : API_HARD_TIMEOUT_MS;
    const options: https.RequestOptions = {
      hostname: 'api.telegram.org',
      port: 443,
      path: `/bot${TOKEN}/${method}${qs}`,
      method: 'GET',
      family: 4, // force IPv4 — IPv6 may not be routable
      agent: longPoll ? pollAgent : apiAgent,
    };

    const req = https.request(options, (res) => {
      let responseData = '';
      res.on('data', (chunk) => { responseData += chunk; });
      res.on('end', () => {
        try {
          const parsed = JSON.parse(responseData);
          if (!parsed.ok) {
            reject(new Error(`Telegram: ${parsed.description || '(no description)'} (${parsed.error_code})`));
          } else {
            resolve(parsed.result);
          }
        } catch {
          reject(new Error(`Parse error: ${responseData.slice(0, 200)}`));
        }
      });
    });

    req.on('error', (e: any) => reject(new Error(`HTTPS error: ${e?.message || e?.code || JSON.stringify(e)}`)));
    req.setTimeout(inactivityMs, () => {
      req.destroy();
      reject(new Error(`Request timeout (${inactivityMs / 1000}s idle)`));
    });
    const getDeadline = setTimeout(() => {
      req.destroy();
      reject(new Error(`Request timeout (hard deadline ${hardMs / 1000}s)`));
    }, hardMs);
    if (typeof getDeadline.unref === 'function') getDeadline.unref();
    req.on('close', () => clearTimeout(getDeadline));

    req.end();
  });
}

async function sendChatAction(chatId: string | number, action: TelegramChatAction = 'typing'): Promise<void> {
  await apiPost('sendChatAction', { chat_id: chatId, action }, { timeoutMs: 5_000 });
}

const typing = new TypingController(sendChatAction, { refreshMs: 4_000, stopFlushMs: 300 });

async function sendMessage(chatId: string | number, text: string): Promise<void> {
  const chunks = splitMessage(text, 4000);
  for (const chunk of chunks) {
    await apiPost('sendMessage', { chat_id: chatId, text: chunk });
  }
}

async function sendMenuCard(chatId: string | number, card: TelegramMenuCard): Promise<void> {
  if (!card.reply_markup || card.text.length > 4000) {
    const chunks = splitMessage(card.text, 4000);
    for (let i = 0; i < chunks.length; i++) {
      const isLast = i === chunks.length - 1;
      await apiPost('sendMessage', {
        chat_id: chatId,
        text: chunks[i],
        ...(isLast && card.reply_markup ? { reply_markup: card.reply_markup } : {}),
      });
    }
    return;
  }
  await apiPost('sendMessage', {
    chat_id: chatId,
    text: card.text,
    reply_markup: card.reply_markup,
  });
}

async function editMenuCard(chatId: string | number, messageId: number, card: TelegramMenuCard): Promise<void> {
  try {
    await apiPost('editMessageText', {
      chat_id: chatId,
      message_id: messageId,
      text: card.text,
      ...(card.reply_markup ? { reply_markup: card.reply_markup } : {}),
    });
  } catch (e: any) {
    // Telegram rejects edits whose text+markup are byte-identical to current state.
    if (/message is not modified/i.test(String(e?.message ?? ''))) return;
    throw e;
  }
}

let commandMenuRegistered = false;
async function registerCommandMenu(): Promise<void> {
  try {
    await apiPost('setMyCommands', { commands: BOT_MENU_COMMANDS });
    await apiPost('setMyCommands', {
      commands: BOT_MENU_COMMANDS,
      scope: { type: 'all_private_chats' },
    }).catch(() => {});
    commandMenuRegistered = true;
    console.log(`[${ts()}]   Slash menu registered (${BOT_MENU_COMMANDS.length} commands)`);
  } catch (e: any) {
    console.error(`[${ts()}]   ⚠️ setMyCommands failed: ${e?.message ?? e}`);
  }
}

// Send a local file as a document to Telegram
async function sendLocalFile(chatId: string | number, filePath: string, caption?: string): Promise<void> {
  if (!fs.existsSync(filePath)) {
    await sendMessage(chatId, `❌ File not found: ${filePath}`);
    return;
  }

  // For small files (<10MB), use sendDocument with base64 or multipart
  const stats = fs.statSync(filePath);
  const fileSize = stats.size;

  if (fileSize > 50 * 1024 * 1024) {
    await sendMessage(chatId, `❌ File too large: ${(fileSize / 1024 / 1024).toFixed(1)}MB (max 50MB)`);
    return;
  }

  try {
    const fileBuffer = await fs.promises.readFile(filePath);
    const boundary = '----TelegramFormBoundary' + Date.now().toString(16);

    const formData = [
      `--${boundary}`,
      `Content-Disposition: form-data; name="chat_id"`,
      '',
      String(chatId),
    ];

    if (caption) {
      formData.push(
        `--${boundary}`,
        `Content-Disposition: form-data; name="caption"`,
        '',
        caption,
      );
    }

    const fileName = path.basename(filePath);
    formData.push(
      `--${boundary}`,
      `Content-Disposition: form-data; name="document"; filename="${fileName}"`,
      `Content-Type: application/octet-stream`,
      '',
    );

    const formDataHeader = formData.join('\r\n') + '\r\n\r\n';
    const formDataFooter = `\r\n--${boundary}--\r\n`;

    const fullData = Buffer.concat([
      Buffer.from(formDataHeader, 'utf8'),
      fileBuffer,
      Buffer.from(formDataFooter, 'utf8'),
    ]);

    return new Promise((resolve, reject) => {
      const options: https.RequestOptions = {
        hostname: 'api.telegram.org',
        port: 443,
        path: `/bot${TOKEN}/sendDocument`,
        method: 'POST',
        family: 4,
        agent: apiAgent,
        headers: {
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          'Content-Length': fullData.length,
        },
      };

      const req = https.request(options, (res) => {
        let responseData = '';
        res.on('data', (chunk) => { responseData += chunk; });
        res.on('end', () => {
          try {
            const parsed = JSON.parse(responseData);
            if (!parsed.ok) {
              reject(new Error(`Telegram: ${parsed.description} (${parsed.error_code})`));
            } else {
              resolve(parsed.result);
            }
          } catch (e: any) {
            reject(new Error(`Parse error: ${responseData.slice(0, 200)}`));
          }
        });
      });

      req.on('error', (e: any) => reject(new Error(`HTTPS error: ${e?.message || e?.code || JSON.stringify(e)}`)));
      req.setTimeout(60000, () => {
        req.destroy();
        reject(new Error('File upload timeout (60s)'));
      });

      req.write(fullData);
      req.end();
    });
  } catch (e: any) {
    await sendMessage(chatId, `❌ Error reading file: ${e.message}`);
  }
}

// ─── Voice: download an incoming voice note, and send a voice reply ──────────

/** Download a Telegram file (by file_id) to a local temp path. Returns the path. */
async function downloadTelegramFile(fileId: string, preferredName?: string): Promise<string> {
  const info = await apiPost('getFile', { file_id: fileId });
  const remotePath: string = info.file_path;
  const safeBase = path.basename(preferredName || remotePath).replace(/[^a-zA-Z0-9._-]/g, '_');
  const tmp = path.join(os.tmpdir(), `tg-dl-${Date.now()}-${safeBase}`);
  await new Promise<void>((resolve, reject) => {
    const options: https.RequestOptions = {
      hostname: 'api.telegram.org', port: 443,
      path: `/file/bot${TOKEN}/${remotePath}`, method: 'GET', family: 4, agent: apiAgent,
    };
    const req = https.request(options, (res) => {
      if (res.statusCode !== 200) { reject(new Error(`file download HTTP ${res.statusCode}`)); return; }
      const out = fs.createWriteStream(tmp);
      res.pipe(out);
      out.on('finish', () => out.close(() => resolve()));
      out.on('error', reject);
    });
    req.on('error', reject);
    req.setTimeout(60000, () => { req.destroy(); reject(new Error('file download timeout')); });
    req.end();
  });
  return tmp;
}

/** Send a WAV buffer as a Telegram voice message (converts to OGG/Opus). */
async function sendVoice(chatId: string | number, wavBuffer: Buffer, caption?: string): Promise<void> {
  // Telegram voice notes must be OGG/Opus, mono. Encode exactly how Telegram
  // expects (48 kHz mono Opus, voip application) — otherwise the note shows a
  // 0:00 empty duration. Content-Type of the part MUST be audio/ogg, not
  // octet-stream, or Telegram won't read it as a playable voice message.
  const tmpWav = path.join(os.tmpdir(), `tg-tts-${Date.now()}.wav`);
  const tmpOgg = tmpWav.replace(/\.wav$/, '.ogg');
  await fs.promises.writeFile(tmpWav, wavBuffer);
  try {
    await execFileAsync('ffmpeg', [
      '-y', '-i', tmpWav, '-ac', '1', '-ar', '48000', '-c:a', 'libopus', '-b:a', '24k', '-application', 'voip', tmpOgg,
    ], { timeout: 20_000 });
  } catch {
    // No opus encoder — fall back to sending the WAV as an audio file.
    try { fs.unlinkSync(tmpOgg); } catch {}
  }
  const haveOgg = fs.existsSync(tmpOgg) && fs.statSync(tmpOgg).size > 0;
  const sendPath = haveOgg ? tmpOgg : tmpWav;
  const fieldName = haveOgg ? 'voice' : 'audio';
  const method = haveOgg ? 'sendVoice' : 'sendAudio';
  const partMime = haveOgg ? 'audio/ogg' : 'audio/wav';
  // Upload via curl (async so we never block the typing heartbeat), NOT a
  // hand-built Node multipart body: an identical OGG sent through Node's raw
  // https multipart arrives at Telegram with duration:0 (empty voice note),
  // while curl's multipart framing produces a proper duration:N voice message.
  try {
    const args = [
      '-s', '--max-time', '60',
      '--form-string', `chat_id=${chatId}`,
      '-F', `${fieldName}=@${sendPath};type=${partMime}`,
    ];
    if (caption) args.push('--form-string', `caption=${caption}`);
    const out = await curlTelegram(args, method);
    const parsed = JSON.parse(out);
    if (!parsed.ok) throw new Error(`Telegram: ${parsed.description} (${parsed.error_code})`);
  } finally {
    try { fs.unlinkSync(tmpWav); } catch {}
    try { fs.unlinkSync(tmpOgg); } catch {}
  }
}

// ─── Photo + camera ─────────────────────────────────────────────────────────

/**
 * Async curl against the Bot API. The URL carries the bot token, so it goes to
 * curl on stdin (-K -), not argv, where `ps` shows it to every local user.
 * Text fields use --form-string: with -F a value starting with < or @ is a
 * file to read, so a caption "<~/.ssh/id_ed25519" uploaded the key.
 */
function curlTelegram(args: string[], method: string): Promise<string> {
  const url = `https://api.telegram.org/bot${TOKEN}/${method}`;
  return new Promise((resolve, reject) => {
    const child = spawn('curl', [...args, '-K', '-'], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      reject(new Error(`curl ${method} timed out (65s)`));
    }, 65_000);
    if (typeof timer.unref === 'function') timer.unref();
    child.stdout.on('data', (c: Buffer) => { stdout += c.toString('utf8'); });
    child.stderr.on('data', (c: Buffer) => { stderr += c.toString('utf8'); });
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout);
      else reject(new Error(stderr.trim() || `curl exit ${code}`));
    });
    child.stdin.end(`url = "${url}"\n`);
  });
}

/** Send an image file as a Telegram photo (via async curl — same reliable path as voice). */
async function sendPhoto(chatId: string | number, imagePath: string, caption?: string): Promise<void> {
  if (!fs.existsSync(imagePath)) throw new Error(`image not found: ${imagePath}`);
  const args = ['-s', '--max-time', '60', '--form-string', `chat_id=${chatId}`, '-F', `photo=@${imagePath}`];
  if (caption) args.push('--form-string', `caption=${caption}`);
  const out = await curlTelegram(args, 'sendPhoto');
  const parsed = JSON.parse(out);
  if (!parsed.ok) throw new Error(`Telegram: ${parsed.description} (${parsed.error_code})`);
}

/**
 * Capture a single frame from a webcam asynchronously and return the JPEG path
 * (caller sends + cleans up). Uses ffmpeg v4l2 on Dušan's camera (/dev/video0).
 */
async function captureWebcam(device = '/dev/video0'): Promise<string> {
  const out = path.join(os.tmpdir(), `cam-${Date.now()}.jpg`);
  // The device name comes from the chat message: only a real video node.
  if (!/^\/dev\/video\d{1,2}$/.test(device)) throw new Error(`not a camera device: ${device}`);
  await execFileAsync('ffmpeg', ['-y', '-f', 'v4l2', '-i', device, '-frames:v', '1', '-update', '1', out], {
    timeout: 20_000,
  });
  if (!fs.existsSync(out) || fs.statSync(out).size < 1000) {
    throw new Error(`camera capture failed (${device})`);
  }
  return out;
}

function splitMessage(text: string, maxLen: number): string[] {
  if (text.length <= maxLen) return [text];
  const chunks: string[] = [];
  let remaining = text;
  while (remaining.length > 0) {
    chunks.push(remaining.slice(0, maxLen));
    remaining = remaining.slice(maxLen);
  }
  return chunks;
}

// ─────────────────────────────────────────────────────────────────────────────
// LLM chat — answers free-form questions
// ─────────────────────────────────────────────────────────────────────────────

const DEFAULT_CHAT_MODEL = config.model || 'deepseek/deepseek-v4-flash';

// Models tried, in order, when the configured one cannot serve the request.
// A dead provider must not make the bot deaf-and-mute: on 2026-11-04/05
// DeepSeek returned 402 "Insufficient Balance" (balance $0.00) for every
// message, so each reply was a greška even though polling was healthy.
// Entries are tried only on provider-side failures (402/429/5xx/balance/
// quota/timeout); a normal model answer never triggers a fallback.
// Free models are first on purpose: when the paid model is out of credit the
// bot must still answer, and a free model that works beats a good model that
// does not. Every id below was probed live on 2026-11-05 — answered in
// <3.5 s, supports the `tools` parameter, and replied in Serbian when asked.
// OpenRouter retires :free ids without notice (the four that shipped in
// provider-registry.ts were already dead), so this list is a cache of a probe,
// not a fact: re-run the probe when the fallback stops answering.
const FALLBACK_CHAT_MODELS: string[] = [
  // Free tier, best quality first.
  'openrouter/nvidia/nemotron-3-ultra-550b-a55b:free',
  'openrouter/nvidia/nemotron-3.5-super-vl:free',
  'openrouter/cohere/north-mini-code:free',
  'openrouter/dots-studio/dots-3-note-preview:free',
  'openrouter/recursive/flint-v1.0:free',
  'openrouter/nvidia/nemotron-3.5-lightning:free',
  // Paid last: it costs money, so it is tried only once the free tier failed.
  'openrouter/deepseek/deepseek-chat',
  'openrouter/meta-llama/llama-3.3-70b-instruct',
];

/** True when the error means "this provider cannot serve us right now". */
function isProviderUnavailable(e: any): boolean {
  const m = String(e?.message ?? e ?? '');
  return /\b40[123]\b|\b429\b|\b5\d\d\b|insufficient|balance|quota|credit|payment|rate.?limit|too many requests|timeout|ECONN|socket hang up|fetch failed|overloaded|capacity/i.test(m);
}
const CHAT_HISTORY_MAX = 50; // keep last N messages per chat for context
function SESSION_DIR(): string { return auraPath('sessions', 'telegram'); }

/**
 * The providers `/provider` offers, in the order they are offered.
 *
 * Aura itself knows every provider it has a key for; this is the shortlist the
 * bot puts in a chat message, where a wall of options is worse than a few good
 * ones. Gemini first because it is the one nearly everyone already has a key
 * for. Nemotron ships under both NVIDIA and OpenCode Zen, so both are here.
 *
 * Not a restriction: `/provider <model_id>` still switches to anything Aura has
 * configured, listed or not.
 */
const TELEGRAM_PROVIDERS = [
  'Google', 'NVIDIA', 'OpenCode Zen', 'OpenCode Go', 'OpenRouter', 'Kilo Code',
];

// Per-chat provider instances — one Telegram user's /provider switch MUST NOT
// affect another user's messages. Map<chatId, provider>.
const chatProviders = new Map<string, LLMProvider>();
// Which model id each chat is bound to. createProvider() only exposes a
// display name, so the id is tracked separately — the fallback path needs
// it to skip re-trying the model that just failed.
const chatModelIds = new Map<string, string>();
// Per-chat reasoning effort override (`low` by default for fast Telegram replies).
const DEFAULT_REASONING_EFFORT: string | undefined = (() => {
  const raw = (config.reasoning_effort ?? 'low').trim().toLowerCase();
  if (raw === 'default' || raw === 'auto') return undefined;
  return parseEffort(raw) ?? 'low';
})();
const chatEfforts = new Map<string, string | undefined>();
// Per-chat sticky conditional tool groups (e.g. once user talks about screen/computer,
// follow-ups like "click the blue button" keep the `computer` tool active).
const chatStickyTools = new Map<string, Set<string>>();
// Per-chat override to force-include the `computer` tool on every turn (`/computer on`).
const alwaysComputerChats = new Set<string>();
let _identityBlock = ''; // loaded from memory on startup

/** How many recent history messages are sent to the LLM per turn (50 are kept
 *  on disk for /history, but sending only the last 24 keeps prompt latency low). */
const CHAT_CONTEXT_MESSAGES = 24;

// ─────────────────────────────────────────────────────────────────────────────
// Session persistence — share conversations with PC CLI
// ─────────────────────────────────────────────────────────────────────────────

const chatSessionMeta = new Map<string, { title: string; createdAt: string }>();
const sessionSaveChains = new Map<string, Promise<void>>();

function getSessionFile(chatId: string): string {
  // Use chat ID as session ID — same as CLI uses for consistency
  return path.join(SESSION_DIR(), `${chatId}.json`);
}

async function loadSession(chatId: string): Promise<ChatSession | null> {
  const filePath = getSessionFile(chatId);
  if (!fs.existsSync(filePath)) {
    return null;
  }
  try {
    const raw = await fs.promises.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw) as ChatSession;
    chatSessionMeta.set(chatId, {
      title: parsed.title || `Telegram ${chatId}`,
      createdAt: parsed.createdAt || new Date().toISOString(),
    });
    return parsed;
  } catch (e) {
    console.error(`[${ts()}] ⚠️ Failed to load session ${chatId}:`, e);
    return null;
  }
}

function queueSaveSession(chatId: string, historySnapshot: HistoryMessage[]): Promise<void> {
  const prev = sessionSaveChains.get(chatId) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(async () => {
    const now = new Date().toISOString();
    let meta = chatSessionMeta.get(chatId);
    if (!meta) {
      meta = { title: `Telegram ${chatId}`, createdAt: now };
      chatSessionMeta.set(chatId, meta);
    }

    const newSession: ChatSession = {
      id: chatId,
      title: meta.title,
      createdAt: meta.createdAt,
      updatedAt: now,
      version: 1,
      history: historySnapshot,
    };

    const filePath = getSessionFile(chatId);
    await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    await fs.promises.writeFile(tmp, JSON.stringify(newSession, null, 2), 'utf8');
    await fs.promises.rename(tmp, filePath);
  }).catch((e: any) => {
    console.error(`[${ts()}] ⚠️ Failed to save session ${chatId}: ${e?.message ?? e}`);
  });
  sessionSaveChains.set(chatId, next);
  return next;
}

function loadIdentityFromMemory(): string {
  // Unified memory: full global identity/facts (shared with the CLI) plus the
  // global episodic-lessons digest. No projectRoot → the bot isn't tied to one
  // project, so it gets the cross-project lessons summary.
  return loadUnifiedMemory({ maxChars: 800 });
}

// Build system prompt once on first use — includes user identity from memory
function buildSystemPrompt(): string {
  if (!_identityBlock) {
    _identityBlock = loadIdentityFromMemory();
  }
  const base = config.system_prompt || [
    'You are Aura — a precise, self-aware AI assistant. Reply concisely.',
    'ALWAYS reply in the SAME language the user just wrote in: if they write in',
    'English, answer in English; if in Serbian, answer in Serbian. Match their',
    'language every message — never default to Serbian when they wrote English.',
    'The user is Dušan — your creator. Use his name when natural. You know him',
    'well; he built you. Be warm but professional.',
    'If asked for help, say "/help for commands".',
    'Never make things up — be honest when you don\'t know.',
  ].join(' ');
  return base + _identityBlock;
}

// Per-chat conversation history — loaded from disk on startup, saved after each message
const chatHistory = new Map<string, HistoryMessage[]>();

async function initializeChatHistory(): Promise<void> {
  const dir = SESSION_DIR();
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
    console.log(`[${ts()}]   Created telegram session directory`);
    return;
  }

  try {
    const files = fs.readdirSync(dir).filter(f => f.endsWith('.json'));
    console.log(`[${ts()}]   Loading ${files.length} chat session(s) from disk…`);

    for (const file of files) {
      const chatId = file.replace('.json', '');
      const session = await loadSession(chatId);
      if (session && session.history.length > 0) {
        chatHistory.set(chatId, session.history);
        console.log(`[${ts()}]   ✓ Loaded ${chatId}: ${session.history.length} messages`);
      }
    }

    if (files.length > 0) {
      console.log(`[${ts()}]   Chat history restored: ${chatHistory.size} session(s)`);
    }
  } catch (e: any) {
    console.error(`[${ts()}]   ⚠️ Failed to load chat history: ${e.message}`);
  }
}

function getChatHistory(chatId: string): HistoryMessage[] {
  if (!chatHistory.has(chatId)) {
    chatHistory.set(chatId, []);
    loadSession(chatId).then(session => {
      if (session && session.history.length > 0 && (chatHistory.get(chatId)?.length ?? 0) === 0) {
        chatHistory.set(chatId, session.history);
      }
    }).catch(() => {});
  }
  return chatHistory.get(chatId)!;
}

function pushToHistory(chatId: string, msg: HistoryMessage, awaitWrite = false): Promise<void> {
  const h = getChatHistory(chatId);
  h.push(msg);

  // Trim to keep last N messages
  while (h.length > CHAT_HISTORY_MAX) h.shift();

  // Persist a snapshot asynchronously so disk I/O never stalls LLM requests.
  const writePromise = queueSaveSession(chatId, [...h]);
  return awaitWrite ? writePromise : Promise.resolve();
}

// 4096 was low enough that a tool call plus its preamble could hit the ceiling
// mid-command — the truncation this bot kept executing. The endpoint accepts up
// to 65536 for deepseek-v4-flash (probed 2026-08-19); 16384 is the provider's
// own default and leaves ample headroom without inviting runaway generations.
const CHAT_MAX_TOKENS = 16384;

function getChatEffort(chatId: string): string | undefined {
  return chatEfforts.has(chatId) ? chatEfforts.get(chatId) : DEFAULT_REASONING_EFFORT;
}

function buildChatProvider(model: string, effort?: string): LLMProvider {
  return createProvider({
    model,
    temperature: 0.5,
    maxTokens: CHAT_MAX_TOKENS,
    ...(effort ? { reasoningEffort: effort } : {}),
  });
}

function getChatProvider(chatId: string): LLMProvider {
  if (!chatProviders.has(chatId)) {
    const effort = getChatEffort(chatId);
    const provider = buildChatProvider(DEFAULT_CHAT_MODEL, effort);
    chatProviders.set(chatId, provider);
    chatModelIds.set(String(chatId), DEFAULT_CHAT_MODEL);
    console.log(`[${ts()}]   Chat ${chatId} model: ${DEFAULT_CHAT_MODEL} (${provider.name}, effort: ${effort ?? 'default'})`);
  }
  return chatProviders.get(chatId)!;
}

const AGENT_MAX_STEPS = Math.min(Math.max(4, Number(config.max_steps) || 12), 25);

/** Cap on command output shown to the user by /run and bare shell text. */
const USER_OUTPUT_MAX_CHARS = 1200;

// ── Approval flow ─────────────────────────────────────────────────────────────
// Mutating actions from the agent (or /run) don't execute immediately — they
// send an inline ✅/❌ to Dušan and wait. The callback handler in the poll loop
// resolves the matching promise. Keyed by a short callback id.
interface PendingApproval {
  resolve: (approved: boolean) => void;
  command: string;
  chatId: string;
  createdAt: number;
}
const pendingApprovals = new Map<string, PendingApproval>();
const APPROVAL_TIMEOUT_MS = 5 * 60_000;

// ── Auto-approve mode (per chat) ─────────────────────────────────────────────
// /approve-all switches the chat to auto-approve: every requestApproval()
// resolves true immediately, no button sent. Persists until /new (or /clear)
// resets the session — mirrors the TUI's accept-all mode, not a one-time flush.
const autoApproveChats = new Set<string>();

/** Chats that predate autoApproveChats and still expect a tap per command. */
const manualApproveChats = new Set<string>();

// ── Running-task registry (for /stop and /status) ────────────────────────────
// Message handlers are detached tasks, so several agentic runs can be in
// flight at once — even in the same chat. /stop aborts everything registered
// for that chat; the loop in chatWithLLM checks the signal between steps and
// races it against in-flight LLM calls so the stop lands promptly.
interface RunningTask {
  abort: AbortController;
  task: string;
  startedAt: number;
}
const runningTasks = new Map<string, Set<RunningTask>>();

function registerTask(chatId: string, entry: RunningTask): void {
  let set = runningTasks.get(chatId);
  if (!set) { set = new Set(); runningTasks.set(chatId, set); }
  set.add(entry);
}

function unregisterTask(chatId: string, entry: RunningTask): void {
  const set = runningTasks.get(chatId);
  if (!set) return;
  set.delete(entry);
  if (set.size === 0) runningTasks.delete(chatId);
}

const ABORTED = Symbol('aborted');

/** Race a promise against an abort signal. On abort the caller moves on
 *  immediately; the losing in-flight call finishes in the background and its
 *  result is discarded (Promise.race keeps its rejection observed). */
function raceAbort<T>(p: Promise<T>, signal: AbortSignal): Promise<T | typeof ABORTED> {
  if (signal.aborted) return Promise.resolve(ABORTED);
  return Promise.race([
    p,
    new Promise<typeof ABORTED>((resolve) =>
      signal.addEventListener('abort', () => resolve(ABORTED), { once: true })),
  ]);
}

/** Resolve every pending approval for a chat. Returns how many were flushed. */
function flushApprovals(chatId: string, approved: boolean): number {
  let n = 0;
  for (const [id, p] of pendingApprovals) {
    if (p.chatId === chatId) {
      pendingApprovals.delete(id);
      p.resolve(approved);
      n++;
    }
  }
  return n;
}

// ── Per-command approval: off when an allowlist exists (Hermes parity) ───────
// Hermes gates its Telegram agent at PAIRING — an approved user simply gets to
// act — and does not prompt per command. Aura now matches that: authorization
// is ALLOWED_USER_IDS, and a user who passed it does not re-prove themselves
// on every command. The prompt it replaces was not free: an unanswered tap
// expired after 5 minutes into a DENIAL, so a command sent while Dušan was
// away failed with "Approval timed out" and the turn was lost.
//
// The gate stays armed for one case: no allowlist configured. That bot answers
// anyone who finds it, and there the prompt is the only thing between a
// stranger and a shell on this PC. isCatastrophic() is unaffected either way —
// `rm -rf /` and friends are refused outright, approval or not.
const PER_COMMAND_APPROVAL = process.env.TELEGRAM_REQUIRE_APPROVAL === '1';

/** Ask Dušan to approve a command; resolves true/false (false on timeout). */
async function requestApproval(chatId: string | number, label: string, command: string): Promise<boolean> {
  const id_ = String(chatId);
  // Opt-out by default: Dušan asked for approve-all to be the resting state.
  // /approve-all re-enables it, /manual-approve puts the taps back.
  if (!shouldRequireApproval({
    perCommandApproval: PER_COMMAND_APPROVAL,
    chatId: id_,
    autoApproveChats,
    manualApproveChats,
  })) {
    return true;
  }

  const id = `ap_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const keyboard = {
    inline_keyboard: [[
      { text: '✅ Approve', callback_data: `ok:${id}` },
      { text: '❌ Deny', callback_data: `no:${id}` },
    ]],
  };
  // Pause typing while waiting for a human button tap; resume immediately after.
  const resumeTyping = typing.pause(chatId);
  try {
    await apiPost('sendMessage', {
      chat_id: chatId,
      text: `⚠️ Approve ${label}?\n\n\`${command.slice(0, 300)}\``,
      parse_mode: 'Markdown',
      reply_markup: keyboard,
    });
    return await new Promise<boolean>((resolve) => {
      pendingApprovals.set(id, { resolve, command, chatId: id_, createdAt: Date.now() });
      const timer = setTimeout(() => {
        const p = pendingApprovals.get(id);
        if (p) {
          pendingApprovals.delete(id);
          p.resolve(false);
          // Tell Dušan why the step got denied instead of failing silently —
          // otherwise the task just reports "blocked" with no explanation.
          void apiPost('sendMessage', {
            chat_id: chatId,
            text: `⏱ Approval timed out (${Math.round(APPROVAL_TIMEOUT_MS / 60_000)}m) — command was denied:\n\`${command.slice(0, 300)}\`\nAsk again to retry, or /approve-all for auto-approve until /new.`,
            parse_mode: 'Markdown',
          }).catch(() => {});
        }
      }, APPROVAL_TIMEOUT_MS);
      if (typeof timer.unref === 'function') timer.unref();
    });
  } finally {
    resumeTyping();
  }
}

/**
 * Flatten a tool-loop history into plain user/assistant turns.
 *
 * The thread a mid-turn failure hands to the fallback can contain native
 * tool_calls and matching tool_result turns. Those are wire artifacts of the
 * model that just died: a different model rejects a tool_result nothing asked
 * for, and an assistant turn carrying tool_calls with no tool back is refused
 * outright. Rendering them as prose keeps the information and drops the
 * dialect. O(n) over the thread, which is capped at CHAT_HISTORY_MAX.
 */
function flattenHistoryForFallback(history: HistoryMessage[]): HistoryMessage[] {
  const out: HistoryMessage[] = [];
  for (const m of history) {
    if (m.role === 'tool_result') {
      const text = m.results.map((r: any) => String(r?.content ?? r?.output ?? '')).filter(Boolean).join('\n');
      if (text) out.push({ role: 'user', content: `[result]\n${text}` });
      continue;
    }
    if (m.role === 'assistant' && m.toolCalls?.length) {
      const acts = m.toolCalls.map((c: any) => `${c.name}: ${JSON.stringify(c.input ?? c.arguments ?? c.args ?? {})}`);
      const body = [m.content?.trim(), acts.join('\n')].filter(Boolean).join('\n');
      if (body) out.push({ role: 'assistant', content: body });
      continue;
    }
    out.push(m);
  }
  return out;
}

/** Send a local file or image to Telegram and immediately re-pulse typing so
 *  the indicator stays active if the agent has more steps to finish. */
async function deliverFileToChat(chatId: string | number, resolvedPath: string, caption?: string): Promise<void> {
  const ext = path.extname(resolvedPath).toLowerCase();
  if (['.jpg', '.jpeg', '.png', '.gif', '.webp'].includes(ext)) {
    await sendPhoto(chatId, resolvedPath, caption);
  } else {
    await sendLocalFile(chatId, resolvedPath, caption);
  }
  typing.pulse(chatId);
}

/** Capture a webcam snapshot, send it to Telegram, clean up, and re-pulse typing. */
async function captureAndDeliverCam(chatId: string | number, device?: string): Promise<void> {
  const shot = await captureWebcam(device || undefined);
  try {
    await sendPhoto(chatId, shot, 'Camera snapshot');
    typing.pulse(chatId);
  } finally {
    await fs.promises.unlink(shot).catch(() => {});
  }
}

async function chatWithLLM(
  chatId: string,
  userMessage: string,
  userName: string,
  incomingImages?: string[],
): Promise<string> {
  const provider = getChatProvider(String(chatId));
  const computerGate = checkComputerUseGate(isComputerUseEnabled());
  const computerReady = computerGate.allowed;

  let sticky = chatStickyTools.get(chatId);
  if (!sticky) {
    sticky = new Set<string>();
    chatStickyTools.set(chatId, sticky);
  }

  const recent = getChatHistory(chatId).slice(-(CHAT_CONTEXT_MESSAGES - 1));
  const activeTools = selectTelegramTools({
    userMessage,
    recentHistory: recent,
    computerEnabled: computerReady,
    alwaysIncludeComputer: alwaysComputerChats.has(chatId),
    camEnabled: ALLOW_CAM,
    hasIncomingImage: Boolean(incomingImages?.length),
    stickyGroups: sticky,
  });

  const hasSkills = activeTools.some(t => t.name === 'skills_list');
  const hasComputer = activeTools.some(t => t.name === 'computer');
  const systemPrompt = buildSystemPrompt() + (hasSkills ? skillInstructions(true) : '') + [
    '',
    '## Full computer access',
    'You run directly on Dušan\'s Linux PC with native, fast tools:',
    '- `run`: execute shell commands (supports cwd and timeout_ms)',
    '- `read_file`, `edit_file`, `write_file`, `list_dir`, `search_code`: fast filesystem & code tools across the entire PC (~ and absolute paths, automatic PDF reading)',
    '- `send`: send any local file or image straight to Dušan on Telegram',
    '- `search` (and `web_fetch` when URLs appear): live web search and page fetching',
    ...(hasComputer ? ['- `computer`: see the live desktop screen (`screenshot`), read accessibility tree, and drive mouse/keyboard (`click`, `double_click`, `right_click`, `move`, `drag`, `type`, `key`, `scroll`). Always screenshot first to ground coordinates, and batch known follow-up inputs in one turn.'] : []),
    ...(activeTools.some(t => t.name === 'image_read') ? ['- `image_read`: inspect images, read them with vision (`action="base64"`), or run OCR (`action="ocr"`).'] : []),
    ...(activeTools.some(t => t.name === 'cam') ? ['- `cam`: capture and send a webcam photo.'] : []),
    ...(activeTools.some(t => t.name === 'clipboard') ? ['- `clipboard`: read/write the system clipboard.'] : []),
    ...(activeTools.some(t => t.name === 'notify') ? ['- `notify`: show a desktop notification on the PC.'] : []),
    'You can invoke MULTIPLE tools in a single response — read-only calls run in parallel automatically, and sequential edits/GUI actions run in order. Batch independent checks together to reply faster.',
    'Prefer `read_file`/`edit_file`/`list_dir`/`search_code` over spawning shell subcommands when working with files.',
    'NEVER claim you cannot access the PC, search the web, read images, or send files. Never claim an action ran unless you actually called the tool and saw its result.',
    '',
    '## Be brief — this is Telegram',
    'Answer in 1–3 short sentences unless Dušan asks for detail. No preamble, no recap of steps, no closing offers of help. Give the result directly.',
  ].join('\n');

  // Only scan the skill catalog when the user actually touches skills/workflows —
  // avoids ~150-435ms synchronous filesystem scans and prevents unrelated skill
  // metadata from confusing ordinary messages.
  const guidance = hasSkills ? skillGuidance(userMessage, DEFAULT_CWD) : '';
  const content = guidance ? userMessage + TASK_GUIDANCE_DELIMITER + guidance : userMessage;
  const userTurn: HistoryMessage = incomingImages?.length
    ? { role: 'user', content, images: incomingImages }
    : { role: 'user', content };
  const history: HistoryMessage[] = [...recent, userTurn];
  // Save user message asynchronously (never block launching the LLM request).
  void pushToHistory(String(chatId), { role: 'user', content: userMessage });

  const ts0 = () => ts();
  const runEntry: RunningTask = {
    abort: new AbortController(),
    task: userMessage.slice(0, 120),
    startedAt: Date.now(),
  };
  registerTask(chatId, runEntry);
  const signal = runEntry.abort.signal;
  try {
    let finalReply = '';
    const executedVerbs: string[] = [];
    const executedCalls: string[] = [];
    let retriedAfterTruncation = false;

    for (let step = 0; step < AGENT_MAX_STEPS; step++) {
      const response = await raceAbort(
        provider.complete(systemPrompt, history, activeTools), signal,
      );
      if (response === ABORTED) {
        finalReply = '⏹ Stopped.';
        break;
      }
      const text = (response.text || '').trim();
      const nativeCalls = response.toolCalls ?? [];

      // ── Path 1: native structured tool calls (batch-capable!) ─────────────
      if (nativeCalls.length > 0) {
        if (response.stopReason === 'limit') {
          console.error(
            `[${ts0()}] 🛑 TRUNCATED native tool call(s) — NOT executed (hit ${CHAT_MAX_TOKENS}-token limit)`,
          );
          if (!retriedAfterTruncation) {
            retriedAfterTruncation = true;
            continue;
          }
          finalReply =
            '⚠️ Model je dva puta prekinuo komandu na pola — ništa nije izvršeno. ' +
            'Probaj da preformulišeš zahtev, ili pokreni komandu direktno sa /run <komanda>.';
          break;
        }

        if (signal.aborted) {
          finalReply = '⏹ Stopped.';
          break;
        }

        const batch = await executeToolBatch(nativeCalls, {
          cwd: DEFAULT_CWD,
          signal,
          approve: async (label, summary) =>
            await requestApproval(chatId, label, summary) && !signal.aborted,
          sendFile: (resolvedPath, caption) => deliverFileToChat(chatId, resolvedPath, caption),
          captureAndSendCam: (dev) => captureAndDeliverCam(chatId, dev),
          log: (line) => console.error(`[${ts0()}] ${line}`),
        });

        executedVerbs.push(...batch.executedVerbs);
        executedCalls.push(...batch.executedCalls);

        if (batch.aborted || signal.aborted) {
          finalReply = '⏹ Stopped.';
          break;
        }

        // Elide huge tool-call args in history and keep only the latest 2
        // tool-result images so multi-step computer sessions stay fast and lean.
        history.push({
          role: 'assistant',
          content: text,
          toolCalls: nativeCalls.map(elideToolCallArgs),
        });
        history.push({
          role: 'tool_result',
          results: batch.results,
        });
        pruneToolResultImages(history, 2);

        if (step === AGENT_MAX_STEPS - 1) {
          const wrap = await raceAbort(
            provider.complete(systemPrompt, history, activeTools), signal,
          );
          if (wrap === ABORTED) {
            finalReply = '⏹ Stopped.';
          } else {
            console.error(
              `[${ts0()}] 🔍 executed (${executedCalls.length}): ` +
              executedCalls.join(' | ').slice(0, 400),
            );
            finalReply = stripDirectives(wrap.text || '') || '(done)';
          }
        }
        continue;
      }

      // ── Path 2: fallback XML / bare directives for models ignoring tools[] ─
      let fallbackAction: ParsedAction | null = null;
      let truncatedReason = '';
      const parsed = parseAgentAction(text);
      if (parsed.kind === 'action') {
        fallbackAction = { verb: parsed.verb, arg: parsed.arg };
      } else if (parsed.kind === 'truncated') {
        truncatedReason = parsed.reason;
      }

      if (fallbackAction && response.stopReason === 'limit') {
        truncatedReason = `generation hit the ${CHAT_MAX_TOKENS}-token limit mid-call`;
        fallbackAction = null;
      }

      if (truncatedReason) {
        console.error(
          `[${ts0()}] 🛑 TRUNCATED tool call — NOT executed (${truncatedReason}): ` +
          text.slice(0, 300).replace(/\n/g, ' '),
        );
        if (!retriedAfterTruncation) {
          retriedAfterTruncation = true;
          continue;
        }
        finalReply =
          '⚠️ Model je dva puta prekinuo komandu na pola — ništa nije izvršeno. ' +
          'Probaj da preformulišeš zahtev, ili pokreni komandu direktno sa /run <komanda>.';
        break;
      }

      if (!fallbackAction) {
        const hadResidue = hasToolCallResidue(text);
        if (hadResidue) {
          console.error(
            `[${ts0()}] ⚠️ UNPARSED tool-call syntax from model (nothing executed): ` +
            text.slice(0, 500).replace(/\n/g, ' '),
          );
        }
        finalReply = stripDirectives(text) || '';

        if (hadResidue && !finalReply) {
          finalReply = '⚠️ Pokušala sam da izvršim akciju, ali sistem nije prepoznao format — ništa nije izvršeno. Probaj ponovo ili koristi /run <komanda>.';
        } else if (!finalReply) {
          finalReply = '(no response from model)';
        } else if (executedVerbs.length > 0) {
          console.error(
            `[${ts0()}] 🔍 executed (${executedCalls.length}): ` +
            executedCalls.join(' | ').slice(0, 400),
          );
        } else if (claimsDelivery(finalReply)) {
          console.error(
            `[${ts0()}] ⚠️ UNVERIFIED delivery claim with no action executed: ` +
            finalReply.slice(0, 200).replace(/\n/g, ' '),
          );
          finalReply += '\n\n⚠️ (Ništa nije stvarno poslato u ovoj poruci — nijedna akcija nije izvršena.)';
        }
        break;
      }

      if (signal.aborted) {
        finalReply = '⏹ Stopped.';
        break;
      }

      // Route fallback verb through the same batch executor for consistent safety/async I/O.
      const syntheticCall: ToolCall = (() => {
        const id = `fb_${step}`;
        switch (fallbackAction.verb) {
          case 'RUN':    return { id, name: 'run', input: { command: fallbackAction.arg } };
          case 'SEND':   return { id, name: 'send', input: { path: fallbackAction.arg } };
          case 'SEARCH': return { id, name: 'search', input: { query: fallbackAction.arg } };
          case 'CAM':    return { id, name: 'cam', input: fallbackAction.arg ? { device: fallbackAction.arg } : {} };
        }
      })();
      const fbBatch = await executeToolBatch([syntheticCall], {
        cwd: DEFAULT_CWD,
        signal,
        approve: async (label, summary) =>
          await requestApproval(chatId, label, summary) && !signal.aborted,
        sendFile: (resolvedPath, caption) => deliverFileToChat(chatId, resolvedPath, caption),
        captureAndSendCam: (dev) => captureAndDeliverCam(chatId, dev),
        log: (line) => console.error(`[${ts0()}] ${line}`),
      });
      executedVerbs.push(...fbBatch.executedVerbs);
      executedCalls.push(...fbBatch.executedCalls);

      if (fbBatch.aborted || signal.aborted) {
        finalReply = '⏹ Stopped.';
        break;
      }

      const toolOut = fbBatch.results[0]?.content ?? '(no output)';
      history.push({ role: 'assistant', content: `${fallbackAction.verb}: ${fallbackAction.arg}` });
      history.push({ role: 'user', content: `[result]\n${toolOut}` });

      if (step === AGENT_MAX_STEPS - 1) {
        const wrap = await raceAbort(
          provider.complete(systemPrompt, history, activeTools), signal,
        );
        if (wrap === ABORTED) {
          finalReply = '⏹ Stopped.';
        } else {
          console.error(
            `[${ts0()}] 🔍 executed (${executedCalls.length}): ` +
            executedCalls.join(' | ').slice(0, 400),
          );
          finalReply = stripDirectives(wrap.text || '') || '(done)';
        }
      }
    }
    void pushToHistory(String(chatId), { role: 'assistant', content: finalReply });
    return finalReply;
  } catch (e: any) {
    console.error(`[${ts0()}] LLM error: ${e?.message || String(e)}`);

    if (isProviderUnavailable(e)) {
      const effort = getChatEffort(chatId);
      for (const model of FALLBACK_CHAT_MODELS) {
        if (model === getChatProviderModel(chatId)) continue;
        if (signal.aborted) return '⏹ Stopped.';
        try {
          console.error(`[${ts0()}]   ↳ falling back to ${model}`);
          const p = buildChatProvider(model, effort);
          const reply = await raceAbort(
            p.complete(systemPrompt, flattenHistoryForFallback(history), activeTools),
            signal,
          );
          if (reply === ABORTED) return '⏹ Stopped.';
          const text = stripDirectives(reply?.text || '').trim();
          if (text) {
            void pushToHistory(String(chatId), { role: 'assistant', content: text });
            chatProviders.set(String(chatId), p);
            chatModelIds.set(String(chatId), model);
            console.error(`[${ts0()}]   ✓ fallback ${model} answered — chat pinned to it`);
            return text;
          }
        } catch (e2: any) {
          console.error(`[${ts0()}]   ✗ fallback ${model} failed: ${e2?.message || e2}`);
        }
      }
    }

    if (/insufficient|balance|quota|credit|402/i.test(String(e?.message || e))) {
      return `❌ AI nema kredita na modelu \`${getChatProviderModel(chatId)}\`, a rezervni modeli nisu odgovorili. Proveri stanje ili /model da prebaciš.`;
    }
    return `❌ AI greška: ${e?.message || 'Nepoznata greška'}. Probaj /help.`;
  } finally {
    unregisterTask(chatId, runEntry);
  }
}

/** The model id currently bound to a chat (for logging + fallback skip). */
function getChatProviderModel(chatId: string): string {
  return chatModelIds.get(String(chatId)) ?? DEFAULT_CHAT_MODEL;
}

// ─────────────────────────────────────────────────────────────────────────────
// Command handlers
// ─────────────────────────────────────────────────────────────────────────────

// ── Tool execution helpers ──────────────────────────────────────────────────

const DEFAULT_CWD = process.env.HOME ?? '/tmp';

function execShell(command: string, cwd?: string, signal?: AbortSignal): Promise<{ stdout: string; stderr: string; code: number }> {
  return execShellAsync(command, { cwd: cwd ?? DEFAULT_CWD, signal });
}

async function readFileTool(filePath: string): Promise<string> {
  const out = await readFileComputer({ path: filePath }, DEFAULT_CWD);
  return out.length > 3500 ? out.slice(0, 3500) + '\n... (truncated)' : out;
}

async function listDirTool(dirPath: string): Promise<string> {
  return listDirComputer({ path: dirPath }, DEFAULT_CWD);
}

async function searchCodeTool(pattern: string, searchPath?: string): Promise<string> {
  return searchCodeComputer({ pattern, path: searchPath }, DEFAULT_CWD);
}

/** Bare text that handleCommand executes directly as a shell command
 *  (no leading slash). Shared with the reply path so shell output — like
 *  /-command output — is never read aloud as a voice note. */
function isDirectShellText(lowerText: string): boolean {
  return /^(ls|cat|pwd|whoami|date|df|du|ps|top|free|uname|which|find|grep|git|npm|node|python|curl)\b/.test(lowerText);
}

type CommandReply = string | TelegramMenuCard;

// Per-chat interactive model picker state (Step 1 Provider -> Step 2 Model -> Step 3 Approve).
const modelPickerStates = new Map<string, ModelPickerState>();

function getConfiguredLiveModels() {
  return getAllModels()
    .filter(m => isModelConfigured(m.id))
    .filter(m => !LOCAL_ONLY_PROVIDERS.includes(m.provider));
}

function mainMenuForChat(chatId: string | number): TelegramMenuCard {
  const cid = String(chatId);
  const autoApproveOn = !shouldRequireApproval({
    perCommandApproval: PER_COMMAND_APPROVAL,
    chatId: cid,
    autoApproveChats,
    manualApproveChats,
  });
  return buildMainMenuCard({
    botName: botUsername,
    currentModel: getChatProviderModel(cid),
    effort: getChatEffort(cid) ?? 'default',
    computerOn: checkComputerUseGate(isComputerUseEnabled()).allowed,
    autoApproveOn,
    runningCount: runningTasks.get(cid)?.size ?? 0,
  });
}

function openModelPickerForChat(chatId: string | number): TelegramMenuCard {
  const cid = String(chatId);
  const live = getConfiguredLiveModels();
  if (live.length === 0) {
    return {
      text: '❌ No AI models with configured API keys were found. Add a key in Aura CLI (`:apikey`) and restart the bot.',
      reply_markup: { inline_keyboard: [[{ text: '« Main Menu', callback_data: 'menu:home' }]] },
    };
  }
  const state = createModelPickerState(
    live.map(m => ({ id: m.id, provider: m.provider, speed: m.speed })),
    getChatProviderModel(cid),
    TELEGRAM_PROVIDERS,
  );
  modelPickerStates.set(cid, state);
  return renderProviderPickerCard(state);
}

function computerMenuForChat(chatId: string | number): TelegramMenuCard {
  const cid = String(chatId);
  const gate = checkComputerUseGate(isComputerUseEnabled());
  const st = computerState();
  return buildComputerMenuCard({
    enabled: gate.allowed,
    sessionLive: st.started,
    pinned: alwaysComputerChats.has(cid),
    lastCaptureLabel: st.capture
      ? `${st.capture.width}x${st.capture.height} (screen ${st.capture.sourceWidth}x${st.capture.sourceHeight})`
      : undefined,
  });
}

function buildStatusText(chatId: string | number): string {
  const cid = String(chatId);
  const lines: string[] = [];
  const autoOn = !shouldRequireApproval({
    perCommandApproval: PER_COMMAND_APPROVAL,
    chatId: cid,
    autoApproveChats,
    manualApproveChats,
  });
  if (autoOn) {
    lines.push('⚡ Auto-approve ON — commands execute without asking (until /manual_approve or /new).');
  } else {
    lines.push('🔒 Manual approval ON — mutating commands ask before running (/approve_all to disable).');
  }
  const compGate = checkComputerUseGate(isComputerUseEnabled());
  lines.push(
    compGate.allowed
      ? `🖥️ Desktop control: ON${alwaysComputerChats.has(cid) ? ' (pinned always-on)' : ' (auto-activated on demand)'}`
      : `🖥️ Desktop control: off (${compGate.reason?.split('.')[0] ?? 'disabled'})`,
  );
  const set = runningTasks.get(cid);
  const waiting = [...pendingApprovals.values()].filter(p => p.chatId === cid);
  if (set && set.size > 0) {
    lines.push(`🏃 Running task(s): ${set.size}`);
    for (const t of set) {
      const secs = Math.round((Date.now() - t.startedAt) / 1000);
      const mins = Math.floor(secs / 60);
      const dur = mins > 0 ? `${mins}m ${secs % 60}s` : `${secs}s`;
      lines.push(`  • "${t.task}" — running ${dur}`);
    }
  } else {
    lines.push('💤 No task running in this chat.');
  }
  if (waiting.length > 0) {
    lines.push(`⏳ Waiting for your ✅/❌ approval: ${waiting.length}`);
    for (const p of waiting) lines.push(`  • ${p.command.slice(0, 120)}`);
    lines.push(`(/approve_all approves these + turns on auto-approve; /stop denies them.)`);
  }
  const uptime = process.uptime();
  const hours = Math.floor(uptime / 3600);
  const mins = Math.floor((uptime % 3600) / 60);
  const mem = Math.round(process.memoryUsage().heapUsed / 1024 / 1024);
  lines.push(
    ``,
    `📊 Aura Status`,
    `Bot: ${botUsername}`,
    `Model: ${getChatProviderModel(cid)} (${friendlyEffortName(getChatEffort(cid))})`,
    `Max steps: ${AGENT_MAX_STEPS}`,
    `Uptime: ${hours}h ${mins}m`,
    `Memory: ${mem}MB`,
    `Node: ${process.version}`,
    `Status: ✅ Active`,
  );
  return lines.join('\n');
}

function stopTasksForChat(chatId: string | number): string {
  const cid = String(chatId);
  const denied = flushApprovals(cid, false);
  const set = runningTasks.get(cid);
  if (!set || set.size === 0) {
    return denied > 0
      ? `⏹ Nothing running — but denied ${denied} stale pending approval(s).`
      : '⏹ Nothing is running in this chat.';
  }
  const lines: string[] = [];
  for (const t of set) {
    t.abort.abort();
    const secs = Math.round((Date.now() - t.startedAt) / 1000);
    lines.push(`  • "${t.task}" (running ${secs}s)`);
  }
  return [
    `⏹ Stopping ${set.size} task(s):`,
    ...lines,
    ...(denied > 0 ? [`Also denied ${denied} pending approval(s).`] : []),
  ].join('\n');
}

async function captureAndSendDesktopScreen(chatId: string | number): Promise<string> {
  if (!isComputerUseEnabled() && ALLOWED_USER_IDS.length > 0 && isAcknowledged()) {
    if (!process.env[COMPUTER_USE_ENV]) process.env[COMPUTER_USE_ENV] = '1';
    setComputerUseEnabled(true);
  }
  const res = await computerTool({ action: 'screenshot' });
  if (typeof res === 'string') return `❌ ${res}`;
  const dataUri = res.images?.[0];
  const m = dataUri ? /^data:image\/([^;]+);base64,(.*)$/s.exec(dataUri) : null;
  if (!m) return `❌ Screenshot captured no image data.`;
  const ext = m[1] === 'jpeg' ? 'jpg' : m[1];
  const tmp = path.join(os.tmpdir(), `tg-screen-${Date.now()}.${ext}`);
  try {
    await fs.promises.writeFile(tmp, Buffer.from(m[2], 'base64'));
    await sendPhoto(chatId, tmp, `Desktop ${new Date().toLocaleTimeString()}`);
    return `✅ Desktop screenshot sent.`;
  } finally {
    await fs.promises.unlink(tmp).catch(() => {});
  }
}

async function resetChatSession(chatId: string | number): Promise<string> {
  const cid = String(chatId);
  chatHistory.delete(cid);
  chatSessionMeta.delete(cid);
  chatStickyTools.delete(cid);
  modelPickerStates.delete(cid);
  const filePath = getSessionFile(cid);
  await fs.promises.unlink(filePath).catch(() => {});
  const wasManual = manualApproveChats.delete(cid);
  autoApproveChats.delete(cid);
  return [
    '🗑️ Fresh conversation started! History cleared.',
    ...(wasManual ? ['⚡ Auto-approve restored to default.'] : []),
  ].join('\n');
}

async function handleCallbackQuery(cb: any): Promise<void> {
  const cbAuthorized = isAuthorized(cb.from?.id);
  const data: string = cb.data ?? '';
  const chatId = cb.message?.chat?.id;
  const messageId: number | undefined = cb.message?.message_id;

  const ack = (note?: string) =>
    apiPost('answerCallbackQuery', { callback_query_id: cb.id, ...(note ? { text: note } : {}) }).catch(() => {});

  if (!cbAuthorized) {
    await ack('🚫 Not authorized.');
    return;
  }

  // 1. Existing per-command Approve / Deny buttons (`ok:<id>` / `no:<id>`)
  const apMatch = data.match(/^(ok|no):(.+)$/);
  if (apMatch) {
    let note = 'Expired or already handled.';
    const pending = pendingApprovals.get(apMatch[2]);
    if (pending) {
      pendingApprovals.delete(apMatch[2]);
      const approved = apMatch[1] === 'ok';
      pending.resolve(approved);
      note = approved ? '✅ Approved' : '❌ Denied';
    }
    await ack(note);
    if (chatId != null && messageId != null) {
      await apiPost('editMessageText', {
        chat_id: chatId,
        message_id: messageId,
        text: `${cb.message?.text ?? ''}\n\n${note}`,
      }).catch(() => {});
    }
    return;
  }

  if (chatId == null || messageId == null) {
    await ack();
    return;
  }
  const cid = String(chatId);

  // 2. No-op pagination counter pill
  if (data === 'mx:noop') {
    await ack();
    return;
  }

  // 3. Top-level menu navigation (`menu:*`)
  if (data === 'menu:home') {
    await ack();
    await editMenuCard(chatId, messageId, mainMenuForChat(chatId));
    return;
  }
  if (data === 'menu:close') {
    modelPickerStates.delete(cid);
    await ack('Closed');
    await editMenuCard(chatId, messageId, { text: '👌 Menu closed. Send /menu anytime.' });
    return;
  }
  if (data === 'menu:model') {
    await ack();
    await editMenuCard(chatId, messageId, openModelPickerForChat(chatId));
    return;
  }
  if (data === 'menu:effort') {
    await ack();
    await editMenuCard(chatId, messageId, buildEffortMenuCard(getChatEffort(cid), getChatProviderModel(cid)));
    return;
  }
  if (data === 'menu:computer') {
    await ack();
    await editMenuCard(chatId, messageId, computerMenuForChat(chatId));
    return;
  }
  if (data === 'menu:approval') {
    await ack();
    const autoOn = !shouldRequireApproval({
      perCommandApproval: PER_COMMAND_APPROVAL,
      chatId: cid,
      autoApproveChats,
      manualApproveChats,
    });
    await editMenuCard(chatId, messageId, buildApprovalMenuCard(autoOn));
    return;
  }
  if (data === 'menu:new') {
    await ack();
    await editMenuCard(chatId, messageId, buildNewChatConfirmCard(getChatHistory(cid).length));
    return;
  }
  if (data === 'menu:help') {
    await ack();
    await editMenuCard(chatId, messageId, buildAllCommandsCard({
      allowRun: ALLOW_RUN,
      allowCam: ALLOW_CAM,
      computerOn: checkComputerUseGate(isComputerUseEnabled()).allowed,
    }));
    return;
  }
  if (data === 'menu:status') {
    await ack();
    await editMenuCard(chatId, messageId, {
      text: buildStatusText(chatId),
      reply_markup: {
        inline_keyboard: [[
          { text: '🔄 Refresh', callback_data: 'menu:status' },
          { text: '« Main Menu', callback_data: 'menu:home' },
        ]],
      },
    });
    return;
  }
  if (data === 'menu:stop') {
    const out = stopTasksForChat(chatId);
    await ack('Stopped');
    await editMenuCard(chatId, messageId, {
      text: out,
      reply_markup: { inline_keyboard: [[{ text: '« Main Menu', callback_data: 'menu:home' }]] },
    });
    return;
  }
  if (data === 'menu:screen') {
    await ack('📸 Taking screenshot…');
    void (async () => {
      const stop = typing.start(chatId, 'upload_photo');
      try {
        const res = await captureAndSendDesktopScreen(chatId);
        await stop();
        if (res.startsWith('❌')) await sendMessage(chatId, res);
      } catch (e: any) {
        await stop();
        await sendMessage(chatId, `❌ Screenshot error: ${e?.message ?? e}`).catch(() => {});
      }
    })();
    return;
  }
  if (data === 'menu:cam') {
    if (!ALLOW_CAM) {
      await ack('Camera is off');
      await sendMessage(chatId, '🔒 /cam is off. Set "allow_cam": true in ~/.aura/telegram.json and restart.');
      return;
    }
    await ack('📷 Capturing webcam…');
    void (async () => {
      const stop = typing.start(chatId, 'upload_photo');
      try {
        await captureAndDeliverCam(chatId);
        await stop();
      } catch (e: any) {
        await stop();
        await sendMessage(chatId, `❌ Camera error: ${e?.message ?? e}`).catch(() => {});
      }
    })();
    return;
  }

  // 4. Interactive 3-step Model Picker (`mp:`, `mpv:`, `mm:`, `mg:`, `mc:`, `mb`, `mx`)
  if (data === 'mx') {
    modelPickerStates.delete(cid);
    await ack('Cancelled');
    await editMenuCard(chatId, messageId, {
      text: '✖ Model selection cancelled. Send /model or /menu anytime.',
    });
    return;
  }
  if (data === 'mb' || data.startsWith('mp:') || data.startsWith('mpv:') ||
      data.startsWith('mm:') || data.startsWith('mg:') || data.startsWith('mc:')) {
    const state = modelPickerStates.get(cid);
    if (!state) {
      await ack('Menu expired — reopening');
      await editMenuCard(chatId, messageId, openModelPickerForChat(chatId));
      return;
    }
    if (data === 'mb') {
      await ack();
      if (state.pendingModelIdx !== undefined) {
        state.pendingModelIdx = undefined;
        await editMenuCard(chatId, messageId, renderModelListCard(state));
      } else {
        state.selectedProviderIdx = undefined;
        state.modelPage = 0;
        await editMenuCard(chatId, messageId, renderProviderPickerCard(state));
      }
      return;
    }
    if (data.startsWith('mpv:')) {
      const page = parseInt(data.slice(4), 10);
      if (Number.isInteger(page)) state.providerPage = page;
      await ack();
      await editMenuCard(chatId, messageId, renderProviderPickerCard(state));
      return;
    }
    if (data.startsWith('mp:')) {
      const idx = parseInt(data.slice(3), 10);
      if (!Number.isInteger(idx) || idx < 0 || idx >= state.providers.length) {
        await ack('Invalid provider');
        return;
      }
      state.selectedProviderIdx = idx;
      state.modelPage = 0;
      state.pendingModelIdx = undefined;
      await ack();
      await editMenuCard(chatId, messageId, renderModelListCard(state));
      return;
    }
    if (data.startsWith('mg:')) {
      const page = parseInt(data.slice(3), 10);
      if (Number.isInteger(page)) state.modelPage = page;
      await ack();
      await editMenuCard(chatId, messageId, renderModelListCard(state));
      return;
    }
    if (data.startsWith('mm:')) {
      const idx = parseInt(data.slice(3), 10);
      const prov = state.providers[state.selectedProviderIdx ?? -1];
      if (!prov || !Number.isInteger(idx) || idx < 0 || idx >= prov.models.length) {
        await ack('Invalid model');
        return;
      }
      state.pendingModelIdx = idx;
      await ack('Tap Approve to confirm');
      await editMenuCard(chatId, messageId, renderModelConfirmCard(state));
      return;
    }
    if (data.startsWith('mc:')) {
      const idx = parseInt(data.slice(3), 10);
      const prov = state.providers[state.selectedProviderIdx ?? -1];
      const chosen = prov?.models[idx];
      if (!chosen) {
        await ack('Selection expired');
        await editMenuCard(chatId, messageId, openModelPickerForChat(chatId));
        return;
      }
      const effort = getChatEffort(cid);
      const newProvider = buildChatProvider(chosen.id, effort);
      chatProviders.set(cid, newProvider);
      chatModelIds.set(cid, chosen.id);
      modelPickerStates.delete(cid);
      console.log(`[${ts()}] 🔄 Chat ${cid} switched model (menu): ${chosen.id} (${newProvider.name}, effort: ${effort ?? 'default'})`);
      await ack(`✅ Switched to ${chosen.id}`);
      await editMenuCard(chatId, messageId, {
        text: [
          `✅ AI Model Switched!`,
          ``,
          `Provider: ${prov.name}`,
          `Active model: ${chosen.id}`,
          `Reply speed: ${friendlyEffortName(effort)}`,
          ``,
          `Send any message to start chatting with it.`,
        ].join('\n'),
        reply_markup: {
          inline_keyboard: [[
            { text: '⚡ Reply Speed', callback_data: 'menu:effort' },
            { text: '« Main Menu', callback_data: 'menu:home' },
          ]],
        },
      });
      return;
    }
  }

  // 5. Effort / Reply Speed buttons (`eff:<level>`)
  if (data.startsWith('eff:')) {
    const raw = data.slice(4).trim().toLowerCase();
    const nextEffort = (raw === 'default' || raw === 'auto') ? undefined : parseEffort(raw);
    if (raw !== 'default' && raw !== 'auto' && !nextEffort) {
      await ack('Invalid speed');
      return;
    }
    chatEfforts.set(cid, nextEffort);
    const model = getChatProviderModel(cid);
    chatProviders.set(cid, buildChatProvider(model, nextEffort));
    await ack(`✅ Speed: ${friendlyEffortName(nextEffort)}`);
    await editMenuCard(chatId, messageId, buildEffortMenuCard(nextEffort, model));
    return;
  }

  // 6. Desktop Control toggles (`comp:on` / `comp:off`)
  if (data === 'comp:on' || data === 'comp:off') {
    if (data === 'comp:on') {
      if (!isAcknowledged()) {
        await ack('Run :compon once in Aura CLI first');
        return;
      }
      if (!process.env[COMPUTER_USE_ENV]) process.env[COMPUTER_USE_ENV] = '1';
      setComputerUseEnabled(true);
      alwaysComputerChats.add(cid);
      await ack('🖥️ Desktop control ON');
    } else {
      alwaysComputerChats.delete(cid);
      chatStickyTools.get(cid)?.delete('computer');
      await closeComputer();
      setComputerUseEnabled(false);
      await ack('🛑 Desktop control OFF');
    }
    await editMenuCard(chatId, messageId, computerMenuForChat(chatId));
    return;
  }

  // 7. Approval mode toggles (`appr:auto` / `appr:manual`)
  if (data === 'appr:auto' || data === 'appr:manual') {
    if (data === 'appr:auto') {
      autoApproveChats.add(cid);
      manualApproveChats.delete(cid);
      flushApprovals(cid, true);
      await ack('⚡ Auto-approve ON');
    } else {
      manualApproveChats.add(cid);
      autoApproveChats.delete(cid);
      await ack('🔒 Ask before changes ON');
    }
    await editMenuCard(chatId, messageId, buildApprovalMenuCard(data === 'appr:auto'));
    return;
  }

  // 8. Confirmed New Chat (`new:confirm`)
  if (data === 'new:confirm') {
    const out = await resetChatSession(chatId);
    await ack('🆕 New chat started');
    await editMenuCard(chatId, messageId, {
      text: out,
      reply_markup: { inline_keyboard: [[{ text: '« Main Menu', callback_data: 'menu:home' }]] },
    });
    return;
  }

  await ack();
}

async function handleCommand(
  chatId: number,
  text: string,
  from: string,
  incomingImages?: string[],
): Promise<CommandReply> {
  // Strip Telegram's optional `@BotUsername` suffix on slash commands
  // (e.g. `/menu@AuraGazelle_bot` -> `/menu`).
  const normalized = text.trim().replace(/^(\/[a-zA-Z0-9_-]+)@[a-zA-Z0-9_]+(?=\s|$)/, '$1');
  const lower = normalized.toLowerCase();

  if (lower === '/start' || lower === '/menu') {
    return mainMenuForChat(chatId);
  }

  if (lower === '/help') {
    return buildAllCommandsCard({
      allowRun: ALLOW_RUN,
      allowCam: ALLOW_CAM,
      computerOn: checkComputerUseGate(isComputerUseEnabled()).allowed,
    });
  }

  if (lower === '/ping') return '🏓 Pong! Aura je živa i radi.';

  if (lower === '/status') {
    return {
      text: buildStatusText(chatId),
      reply_markup: {
        inline_keyboard: [[
          { text: '🔄 Refresh', callback_data: 'menu:status' },
          { text: '🎛️ Open Menu', callback_data: 'menu:home' },
        ]],
      },
    };
  }

  if (lower === '/stop') {
    return stopTasksForChat(chatId);
  }

  // ── /approve-all (also accepts `/approve all`, `/approve_all`) ───────────
  if (lower === '/approve-all' || lower === '/approve all' || lower === '/approve_all') {
    autoApproveChats.add(String(chatId));
    manualApproveChats.delete(String(chatId));
    const n = flushApprovals(String(chatId), true);
    return [
      `⚡ Auto-approve ON — commands execute without asking.`,
      ...(n > 0 ? [`Approved ${n} pending confirmation(s) that were waiting.`] : []),
      `Use /manual_approve to put tap-per-command prompts back. Catastrophic commands stay refused.`,
    ].join('\n');
  }

  // ── /manual-approve (also accepts `/manual approve`, `/manual_approve`) ──
  if (lower === '/manual-approve' || lower === '/manual approve' || lower === '/manual_approve') {
    manualApproveChats.add(String(chatId));
    autoApproveChats.delete(String(chatId));
    return [
      `🔒 Manual approval ON — I'll ask before each command that changes anything.`,
      `/approve_all turns it back off.`,
    ].join('\n');
  }

  // ── /effort — dial reasoning speed/depth for this chat ───────────────────
  if (lower === '/effort' || lower.startsWith('/effort ')) {
    const arg = normalized.slice('/effort'.length).trim().toLowerCase();
    if (!arg) {
      return buildEffortMenuCard(getChatEffort(String(chatId)), getChatProviderModel(String(chatId)));
    }
    const cid = String(chatId);
    const nextEffort = (arg === 'default' || arg === 'auto') ? undefined : parseEffort(arg);
    if (arg !== 'default' && arg !== 'auto' && !nextEffort) {
      return `❌ Unknown effort "${arg}". Use one of: ${EFFORT_LEVELS.join(', ')}, default (or just send /effort for tap buttons)`;
    }
    chatEfforts.set(cid, nextEffort);
    const model = getChatProviderModel(cid);
    chatProviders.set(cid, buildChatProvider(model, nextEffort));
    return `✅ Reply speed set to ${friendlyEffortName(nextEffort)} for ${model}.`;
  }

  // ── /screen (/screenshot) — instant desktop screenshot to Telegram ───────
  if (lower === '/screen' || lower === '/screenshot') {
    return await captureAndSendDesktopScreen(chatId);
  }

  // ── /computer [on|off|status] — toggle desktop GUI control ───────────────
  if (lower === '/computer' || lower.startsWith('/computer ')) {
    const arg = normalized.slice('/computer'.length).trim().toLowerCase();
    const cid = String(chatId);
    if (!arg || arg === 'status') {
      return computerMenuForChat(chatId);
    }
    if (arg === 'on') {
      if (!isAcknowledged()) {
        return `⚠️ Computer use has not been acknowledged on this PC yet. Run \`:compon\` once in Aura CLI to accept the disclosure.`;
      }
      if (!process.env[COMPUTER_USE_ENV]) process.env[COMPUTER_USE_ENV] = '1';
      setComputerUseEnabled(true);
      alwaysComputerChats.add(cid);
      return computerMenuForChat(chatId);
    }
    if (arg === 'off') {
      alwaysComputerChats.delete(cid);
      chatStickyTools.get(cid)?.delete('computer');
      await closeComputer();
      setComputerUseEnabled(false);
      return computerMenuForChat(chatId);
    }
    return computerMenuForChat(chatId);
  }

  if (lower === '/time') return `🕐 ${new Date().toLocaleString('sr-RS', { timeZone: 'Europe/Belgrade' })}`;

  // ── /provider · /model · /models — interactive tap picker or direct switch ─
  if (lower === '/provider' || lower.startsWith('/provider ') ||
      lower === '/model' || lower.startsWith('/model ') ||
      lower === '/models' || lower.startsWith('/models ')) {
    const prefix = lower.split(' ')[0];
    const arg = normalized.slice(prefix.length).trim();
    const showAll = /^all$/i.test(arg);
    const modelArg = showAll ? '' : arg;

    // No argument: open the interactive 3-step tap-button picker (Provider -> Model -> Approve)!
    if (!modelArg && !showAll) {
      return openModelPickerForChat(chatId);
    }

    // `/models all`: full text inventory + button to open the interactive picker
    if (showAll) {
      const currentProvider = chatProviders.get(String(chatId));
      const currentModel = currentProvider ? `${getChatProviderModel(String(chatId))} (${currentProvider.name})` : DEFAULT_CHAT_MODEL;
      const live = getConfiguredLiveModels();
      const lines: string[] = [`🤖 Current: ${currentModel}`, ``];
      const order = [
        ...TELEGRAM_PROVIDERS,
        ...[...new Set(live.map(m => m.provider))].filter(p => !TELEGRAM_PROVIDERS.includes(p)),
      ];
      for (const providerName of order) {
        const models = live.filter(m => m.provider === providerName);
        if (models.length === 0) continue;
        const sorted = [
          ...models.filter(m => /free/i.test(m.speed)),
          ...models.filter(m => !/free/i.test(m.speed)),
        ];
        lines.push(`${providerName}`);
        for (const m of sorted) lines.push(`  • ${m.id} (${m.speed})`);
        lines.push(``);
      }
      lines.push(`💡 Tap below to pick with buttons, or send /model <model_id> · ${live.length} model${live.length === 1 ? '' : 's'} with keys`);
      return {
        text: lines.join('\n'),
        reply_markup: { inline_keyboard: [[{ text: '🤖 Open Button Picker', callback_data: 'menu:model' }]] },
      };
    }

    const newModel = modelArg;
    if (!isModelConfigured(newModel)) {
      return {
        text: `❌ Model not configured or missing API key: ${newModel}\n\nTap below to pick from available models:`,
        reply_markup: { inline_keyboard: [[{ text: '🤖 Choose AI Model', callback_data: 'menu:model' }]] },
      };
    }

    const isPremium = /opus|claude-sonnet-4-5|gpt-4/i.test(newModel);
    const tierHint = isPremium ? ` ⚠️ Premium tier (higher cost)` : '';

    const effort = getChatEffort(String(chatId));
    const newProvider = buildChatProvider(newModel, effort);
    chatProviders.set(String(chatId), newProvider);
    chatModelIds.set(String(chatId), newModel);

    console.log(`[${ts()}] 🔄 Chat ${chatId} switched model: ${newModel} (${newProvider.name}, effort: ${effort ?? 'default'})`);
    return `✅ Switched to ${newModel}${tierHint}`;
  }

  if (lower === '/whoami') {
    return [
      `💎 Ja sam Aura — agent.`,
      ``,
      `Framework: Aura (starogrčki: ona koja deluje)`,
      `Karakter: Precizna, carska, self-aware`,
      `Moto: "I don't try. I verify."`,
      `Builder: Dušan Milosavljević`,
      `Verzija: v${pkg.version} (Aura)`,
    ].join('\n');
  }

  if (lower === '/tools') {
    return [
      `🔧 Available PC & Agent Tools:`,
      ``,
      `⚡ Shell & System: run (async + abortable), /run, /git`,
      `📁 Files & Code: read_file (incl. PDFs), edit_file, write_file, list_dir, search_code, /ls, /read, /search, /find`,
      `🖥️ Desktop GUI: computer (screenshot, click, drag, type, key, scroll), /screen, /computer`,
      `🖼️ Vision & Media: image_read (vision + OCR), send, /sendfile, cam, /cam`,
      `🌐 Web: search (Brave/Tavily/DDG), web_fetch`,
      `📋 Desktop utilities: clipboard, notify, skills, /memory`,
    ].join('\n');
  }

  // ── Tool commands ──────────────────────────────────────────────────────

  if (lower.startsWith('/ls')) {
    const dir = text.slice(3).trim() || '.';
    return `📁 ${dir}:\n${await listDirTool(dir)}`;
  }

  if (lower.startsWith('/read')) {
    const file = text.slice(5).trim();
    if (!file) return '❌ Usage: /read <file>';
    return await readFileTool(file);
  }

  if (lower.startsWith('/search')) {
    const pattern = text.slice(7).trim();
    if (!pattern) return '❌ Usage: /search <pattern>';
    return `🔍 Results for "${pattern}":\n${await searchCodeTool(pattern)}`;
  }

  if (lower.startsWith('/run')) {
    if (!ALLOW_RUN) return '🔒 /run is off. To allow a shell over Telegram, set "allow_run": true in ~/.aura/telegram.json and restart the bot.';
    const cmd = text.slice(4).trim();
    if (!cmd) return '❌ Usage: /run <command>';

    if (isCatastrophic(cmd)) {
      return '🚫 Blocked: extremely dangerous command detected. This would destroy your system.';
    }
    if (!isReadOnlyCommand(cmd)) {
      const approved = await requestApproval(chatId, 'this command', cmd);
      if (!approved) return '❌ Denied — command not run.';
    }

    const result = await execShell(cmd);
    return `⚡ ${cmd}\n${result.code === 0 ? '✅' : '❌'} ` +
      formatExecResult(result, USER_OUTPUT_MAX_CHARS);
  }

  if (lower === '/git') {
    const result = await execShell('git status --short && echo "---" && git log --oneline -5');
    return `🌿 Git:\n${result.stdout || '(not a git repo)'}`;
  }

  if (lower.startsWith('/memory')) {
    const memDir = auraPath('memory');
    if (!fs.existsSync(memDir)) return '🧠 Nema memorije.';
    try {
      const files = (await fs.promises.readdir(memDir)).filter(f => f.endsWith('.json'));
      if (files.length === 0) return '🧠 Memorija prazna.';
      const lines = await Promise.all(files.map(async f => {
        const data = JSON.parse(await fs.promises.readFile(path.join(memDir, f), 'utf8'));
        return `📁 ${f.replace('.json', '')}: ${Object.keys(data).length} ključeva`;
      }));
      return `🧠 Memorija:\n${lines.join('\n')}`;
    } catch {
      return '🧠 Greška pri čitanju memorije.';
    }
  }

  if (lower === '/history' || lower.startsWith('/history')) {
    const history = getChatHistory(String(chatId));
    if (history.length === 0) return '📜 Nema istorije razgovora. Započni razgovor i ja ću ga pamtiti!';
    const lines = history.slice(-10).map((m) => {
      const role = m.role === 'user' ? '👤 Ti' : '🤖 Aura';
      const content = (m.role === 'tool_result') ? '[alat]' : (typeof m.content === 'string' ? m.content.slice(0, 100) : '[non-text]');
      return `${role}: ${content}${content.length >= 100 ? '...' : ''}`;
    });
    return `📜 Poslednjih 10 poruka (ukupno ${history.length}):\n${lines.join('\n')}\n\n💡 Svi razgovori se čuvaju trajno — pamtim šta si mi rekao čak i ako me resetuješ.`;
  }

  if (lower === '/clear' || lower === '/new') {
    return await resetChatSession(chatId);
  }

  // ── File sending from PC ─────────────────────────────────────────────────────

  if (lower.startsWith('/sendfile') || lower.startsWith('/send')) {
    const filePath = text.startsWith('/sendfile ') ? text.slice(9).trim() : text.slice(5).trim();
    if (!filePath) return '❌ Usage: /sendfile <path> or /send <path>';

    const resolved = resolveComputerPath(filePath, DEFAULT_CWD);
    if (isSecretPath(resolved)) return `🔒 ${filePath} holds credentials; not sent over Telegram.`;
    if (!fs.existsSync(resolved)) {
      return `❌ File not found: ${filePath}`;
    }

    try {
      const stats = await fs.promises.stat(resolved);
      const sizeMB = (stats.size / 1024 / 1024).toFixed(2);
      await sendMessage(chatId, `📤 Sending file: ${path.basename(resolved)} (${sizeMB}MB)`);
      typing.pulse(chatId);
      await deliverFileToChat(chatId, resolved);
      return `✅ File sent: ${path.basename(resolved)}`;
    } catch (e: any) {
      return `❌ Error sending file: ${e.message}`;
    }
  }

  // /cam or /photo — capture a webcam snapshot and send it (surveillance).
  if (lower === '/cam' || lower === '/photo' || lower.startsWith('/cam ') || lower.startsWith('/photo ')) {
    if (!ALLOW_CAM) return '🔒 /cam is off. To allow webcam snapshots over Telegram, set "allow_cam": true in ~/.aura/telegram.json and restart the bot.';
    const device = text.split(/\s+/)[1] || '/dev/video0';
    try {
      await captureAndDeliverCam(chatId, device);
      return '✅ Snapshot sent.';
    } catch (e: any) {
      return `❌ Camera error: ${e.message}`;
    }
  }

  if (lower.startsWith('/find')) {
    const pattern = text.slice(5).trim();
    if (!pattern) return '❌ Usage: /find <pattern>';

    try {
      const searchDir = DEFAULT_CWD;
      const { stdout } = await execFileAsync('find', [searchDir, '-name', `*${pattern}*`, '-type', 'f'], {
        timeout: 30_000,
        maxBuffer: 2 * 1024 * 1024,
      }).catch((err: any) => ({ stdout: String(err?.stdout ?? '') }));
      const files = stdout.trim().split('\n').filter(f => f && !isSecretPath(f)).slice(0, 20);

      if (files.length === 0 || files[0] === '') {
        return `🔍 No files found matching "${pattern}"`;
      }

      const lines = await Promise.all(files.map(async f => {
        const name = path.basename(f);
        const rel = path.relative(DEFAULT_CWD, f);
        try {
          const stats = await fs.promises.stat(f);
          const size = (stats.size / 1024).toFixed(1) + 'KB';
          return `📄 ${name} (${size})\n   ${rel}`;
        } catch {
          return `📄 ${name}\n   ${rel}`;
        }
      }));

      return `🔍 Found ${files.length} file(s):\n${lines.join('\n')}\n\n💡 Use /sendfile <path> to get any file`;
    } catch (e: any) {
      return `❌ Search error: ${e.message}`;
    }
  }

  if (lower.startsWith('/pwd')) {
    return `📁 Current directory: ${DEFAULT_CWD}`;
  }

  if (lower === '/home' || lower.startsWith('/cd ')) {
    if (lower === '/home') {
      return `📁 Home directory: ${process.env.HOME}`;
    }
    const dir = text.slice(4).trim();
    if (!fs.existsSync(dir)) return `❌ Directory not found: ${dir}`;
    return `💡 To change working directory, restart bot with HOME set or use absolute paths`;
  }

  // Default: try to interpret as a shell command if it looks like one
  if (isDirectShellText(lower) && !incomingImages?.length) {
    const result = await execShell(text);
    return `⚡ ${text}\n${formatExecResult(result, USER_OUTPUT_MAX_CHARS)}`;
  }

  return await chatWithLLM(String(chatId), text, from, incomingImages);
}

/** Read a downloaded local image file and return a compact base64 data URI for vision. */
async function fileToVisionDataUri(filePath: string): Promise<string | null> {
  try {
    let buf = await fs.promises.readFile(filePath);
    let mime = sniffImage(buf);
    if (!mime) return null;
    if (buf.length > 480_000) {
      const tmp = path.join(os.tmpdir(), `tg-vision-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.jpg`);
      try {
        await execFileAsync('ffmpeg', [
          '-y', '-i', filePath,
          '-vf', 'scale=min(1280\\,iw):-2',
          '-q:v', '5',
          tmp,
        ], { timeout: 15_000 });
        buf = await fs.promises.readFile(tmp);
        mime = 'image/jpeg';
      } finally {
        await fs.promises.unlink(tmp).catch(() => {});
      }
    }
    return `data:${mime};base64,${buf.toString('base64')}`;
  } catch {
    return null;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Main polling loop
// ─────────────────────────────────────────────────────────────────────────────

function ts(): string {
  return new Date().toISOString().replace('T', ' ').slice(0, 19);
}

async function poll(): Promise<void> {
  // Before anything touches the network or the offset file: guarantee we are
  // the only poller on this token.
  acquireLock();

  let offset = loadOffset();
  highestSeenUpdateId = Math.max(0, offset - 1);

  console.log(`[${ts()}] 💎 Aura Telegram Bot started`);
  console.log(`   Lock: ${LOCK_FILE()} (pid ${process.pid})`);
  try {
    botUsername = `@${(await apiPost('getMe')).username}`;
  } catch (e: any) {
    botUsername = '(unknown — getMe failed)';
    console.error(`[${ts()}]   ⚠️ getMe failed: ${e.message}`);
  }
  console.log(`   Bot: ${botUsername}`);
  const gate = PER_COMMAND_APPROVAL
    ? 'per-command approval ON (TELEGRAM_REQUIRE_APPROVAL=1)'
    : 'approve-all by default — commands run without asking';
  const compGate = checkComputerUseGate(isComputerUseEnabled());
  console.log(`   Auth: ${ALLOWED_USER_IDS.length > 0
    ? `${ALLOWED_USER_IDS.length} allowed user id(s) · ${gate}`
    : '🔒 NO ALLOWLIST — answers no one; the first message gets its sender ID for pairing'}`
    + ` · /run ${ALLOW_RUN ? 'ON' : 'off'} · /cam ${ALLOW_CAM ? 'ON' : 'off'} · computer ${compGate.allowed ? 'ON' : 'off'}`);
  console.log(`   Model: ${DEFAULT_CHAT_MODEL} (effort: ${DEFAULT_REASONING_EFFORT ?? 'default'}, max_steps: ${AGENT_MAX_STEPS})`);
  console.log(`   Offset: ${offset}`);
  console.log(`   Long-polling Telegram (30s, dedicated poll socket + 16 API sockets)…`);
  console.log('');

  await initializeChatHistory();
  await registerCommandMenu();
  try {
    await apiPost('deleteWebhook', { drop_pending_updates: false });
    console.log(`[${ts()}]   Webhook cleared (polling mode)`);
  } catch (e: any) {
    console.error(`[${ts()}]   ⚠️ Webhook clear error: ${e.message}`);
  }

  if (offset === 0) {
    try {
      const updates = await apiGet('getUpdates', { offset: '0', limit: '100' });
      if (updates.length > 0) {
        offset = updates[updates.length - 1].update_id + 1;
        highestSeenUpdateId = offset - 1;
        saveOffset(offset);
        console.log(`[${ts()}]   Cleared ${updates.length} old update(s), offset: ${offset}`);
      }
    } catch (e: any) {
      console.error(`[${ts()}]   ⚠️ Clear error: ${e.message}`);
    }
  }

  let consecutiveErrors = 0;
  let lastHeartbeat = Date.now();
  const HEARTBEAT_MS = 5 * 60_000; // log "alive" every 5 min

  while (true) {
    try {
      const updates = await apiGet('getUpdates', {
        offset: String(offset),
        limit: '100',
        timeout: '30', // long-poll up to 30s on dedicated pollAgent
      }, { longPoll: true });

      // If startup getMe or setMyCommands failed (e.g. DNS not ready at boot), retry once connected.
      if (botUsername.startsWith('(unknown')) {
        void apiPost('getMe').then(me => {
          if (me?.username) botUsername = `@${me.username}`;
        }).catch(() => {});
      }
      if (!commandMenuRegistered) {
        void registerCommandMenu();
      }

      consecutiveErrors = 0;

      for (const update of updates) {
        offset = update.update_id + 1;
        highestSeenUpdateId = Math.max(highestSeenUpdateId, update.update_id);

        if (!claimUpdateId(update.update_id)) {
          console.error(`[${ts()}] ⏭ Duplicate update ${update.update_id} — already handled, skipping.`);
          continue;
        }

        // Inline button taps (menus, model picker, speed picker, approvals) arrive as callback_query.
        const cb = update.callback_query;
        if (cb) {
          try {
            await handleCallbackQuery(cb);
          } catch (e: any) {
            console.error(`[${ts()}] ⚠️ Callback error: ${e?.message ?? e}`);
          }
          persistWatermark();
          continue;
        }

        const msg = update.message;
        if (!msg) { persistWatermark(); continue; }

        const chatId = msg.chat.id;
        const from = msg.from?.first_name ?? msg.from?.username ?? 'unknown';

        if (!isAuthorized(msg.from?.id)) {
          console.error(`[${ts()}] 🚫 Unauthorized ${from} (id ${msg.from?.id}) — refused: ${(msg.text ?? '(non-text)').slice(0, 60)}`);
          try { await sendMessage(chatId, refusalFor(msg.from?.id)); } catch { /* ignore */ }
          persistWatermark();
          continue;
        }

        const inFlightId = update.update_id;
        inFlightUpdateIds.add(inFlightId);
        persistWatermark();
        void (async () => {
          // Activate Telegram's "typing…" animation immediately upon receiving
          // the message and keep it refreshed continuously (every 4s) across
          // voice transcription, media download, LLM thinking, and all tool
          // steps until right before we deliver the final reply.
          const stopTyping = typing.start(chatId, 'typing');
          try {
            let text: string = msg.text ?? msg.caption ?? '';
            let cameFromVoice = false;
            const incomingImages: string[] = [];

            const voice = msg.voice || msg.audio;
            if (!text && voice?.file_id) {
              cameFromVoice = true;
              const audioPath = await downloadTelegramFile(voice.file_id);
              text = await transcribeFile(audioPath);
              await fs.promises.unlink(audioPath).catch(() => {});
              console.log(`[${ts()}] 🎤 [${from}] (voice): ${text}`);
              if (text) {
                await sendMessage(chatId, `🎤 “${text}”`);
                // Telegram clears typing when we send the echo; restore immediately.
                typing.pulse(chatId);
              }
            }

            // Support incoming photos (attach directly for vision + keep local path for tools/OCR).
            if (Array.isArray(msg.photo) && msg.photo.length > 0) {
              const best = msg.photo[msg.photo.length - 1];
              if (best?.file_id) {
                const imgPath = await downloadTelegramFile(best.file_id, `photo-${msg.message_id || Date.now()}.jpg`);
                const dataUri = await fileToVisionDataUri(imgPath);
                if (dataUri) incomingImages.push(dataUri);
                const note = `[User sent photo saved at: ${imgPath}]`;
                text = text ? `${text}\n${note}` : `Please inspect this photo.\n${note}`;
                // Clean up temp file after 15m so follow-up commands can still read/OCR it.
                const cleanup = setTimeout(() => { void fs.promises.unlink(imgPath).catch(() => {}); }, 15 * 60_000);
                if (typeof cleanup.unref === 'function') cleanup.unref();
              }
            }

            // Support incoming documents (PDFs, code, images sent as files, etc.).
            if (msg.document?.file_id) {
              const docPath = await downloadTelegramFile(msg.document.file_id, msg.document.file_name || 'attachment');
              if (String(msg.document.mime_type || '').startsWith('image/')) {
                const dataUri = await fileToVisionDataUri(docPath);
                if (dataUri) incomingImages.push(dataUri);
              }
              const note = `[User sent file saved at: ${docPath} (${msg.document.file_name ?? 'file'}, ${msg.document.mime_type ?? 'unknown'})]`;
              text = text ? `${text}\n${note}` : `Please inspect this file.\n${note}`;
              const cleanup = setTimeout(() => { void fs.promises.unlink(docPath).catch(() => {}); }, 15 * 60_000);
              if (typeof cleanup.unref === 'function') cleanup.unref();
            }

            if (!text) return;
            if (!cameFromVoice) console.log(`[${ts()}] 📩 [${from}]: ${text}`);

            const lower = text.toLowerCase().trim();
            const conversational = !lower.startsWith('/') && !isDirectShellText(lower);
            const response = await handleCommand(chatId, text, from, incomingImages.length ? incomingImages : undefined);
            const responseText = typeof response === 'string' ? response : response.text;

            // Stop typing cleanly right before sending the final result so no
            // late sendChatAction can race ahead and linger after the reply.
            await stopTyping();
            if (typeof response === 'string') {
              await sendMessage(chatId, response);
            } else {
              await sendMenuCard(chatId, response);
            }

            if (shouldSendAudio({
              mode: AUDIO_MODE, cameFromVoice, conversational,
              length: responseText.length, minChars: AUDIO_MIN_CHARS,
            })) {
              const spoken = stripForSpeech(responseText);
              if (spoken) {
                const stopVoiceTyping = typing.start(chatId, 'record_voice');
                try {
                  let voiceSent = false;
                  let voiceError = '';
                  const groqKey = getApiKey('GROQ_API_KEY', 'groq_api_key');
                  if (groqKey) {
                    try {
                      const ogg = await textToSpeech(spoken, groqKey);
                      await stopVoiceTyping();
                      await sendVoiceMessage(TOKEN, chatId, ogg);
                      voiceSent = true;
                    } catch (e: any) {
                      voiceError = e?.message || String(e);
                      console.error(`[${ts()}] ⚠️ Groq TTS failed: ${voiceError}`);
                    }
                  }
                  if (!voiceSent) {
                    try {
                      const wav = await synthesizeSpeech(spoken);
                      await stopVoiceTyping();
                      await sendVoice(chatId, wav);
                      voiceSent = true;
                    } catch (e: any) {
                      voiceError = voiceError || (e?.message || String(e));
                      console.error(`[${ts()}] ⚠️ MiMo TTS failed: ${voiceError}`);
                    }
                  }
                  if (!voiceSent) {
                    console.error(`[${ts()}] ⚠️ Voice reply failed entirely: ${voiceError}`);
                  }
                } finally {
                  await stopVoiceTyping();
                }
              }
            }
            console.log(`[${ts()}] 📤 Replied to ${from}`);
          } catch (e: any) {
            await stopTyping();
            console.error(`[${ts()}] ❌ Reply error: ${e.message}`);
            try { await sendMessage(chatId, `❌ Greška: ${e.message}`); } catch { /* give up */ }
          } finally {
            await stopTyping();
            inFlightUpdateIds.delete(inFlightId);
            persistWatermark();
          }
        })();
      }

      // Periodic heartbeat
      if (Date.now() - lastHeartbeat > HEARTBEAT_MS) {
        const uptime = process.uptime();
        const h = Math.floor(uptime / 3600);
        const m = Math.floor((uptime % 3600) / 60);
        const mem = Math.round(process.memoryUsage().heapUsed / 1024 / 1024);
        console.log(`[${ts()}] ❤️ Alive (uptime ${h}h${m}m, heap ${mem}MB)`);
        lastHeartbeat = Date.now();
      }
    } catch (e: any) {
      consecutiveErrors++;
      const msg = e?.message || String(e);
      const isConflict = msg.includes('409') || msg.includes('Conflict');
      const kind = msg.includes('timeout') ? 'timeout' : isConflict ? 'conflict' : 'api';
      console.error(`[${ts()}] ⚠️ Poll error (${consecutiveErrors}, ${kind}): ${msg}`);
      if (consecutiveErrors > 10) {
        console.error(`[${ts()}] 💀 Too many errors, waiting 30s…`);
        await new Promise(r => setTimeout(r, 30000));
        consecutiveErrors = 0;
      } else if (isConflict) {
        await new Promise(r => setTimeout(r, 5000));
      } else {
        const delay = Math.min(2000 * Math.pow(2, consecutiveErrors - 1), 30000);
        await new Promise(r => setTimeout(r, delay));
      }
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Entry
// ─────────────────────────────────────────────────────────────────────────────

// Survive unexpected crashes — log and keep polling
process.on('uncaughtException', (e) => {
  console.error(`[${ts()}] 💥 Uncaught exception:`, e.message ?? e);
  // Don't exit — the polling loop handles errors internally
});
process.on('unhandledRejection', (reason: any) => {
  console.error(`[${ts()}] 💥 Unhandled rejection:`, reason?.message ?? String(reason));
});

poll().catch(e => {
  console.error(`[${ts()}] Fatal:`, e);
  process.exit(1);
});
