#!/usr/bin/env node
// Aura Telegram Bot — listens for messages, processes them, responds
// Uses https module instead of fetch (Node fetch broken on this system)
// Usage: npx tsx src/tools/telegram-bot.ts

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as https from 'https';
import { exec, execFileSync } from 'child_process';
import { run } from '../util/exec.js';
import { isSecretPath } from '../safety/secret-paths.js';
import { createProvider, registerCustomProviders, getAllModels, isModelConfigured, LOCAL_ONLY_PROVIDERS } from '../providers/factory.js';
import { loadProjectConfig, withGlobalProviders } from '../config/project-config.js';
import { rtkWrap } from '../util/rtk.js';
import { transcribeFile, synthesizeSpeech } from './dictate.js';
import {
  normalizeAudioMode, shouldSendAudio, stripForSpeech, DEFAULT_AUDIO_MIN_CHARS,
  type AudioReplyMode,
} from './telegram-audio-policy.js';
import { textToSpeech, sendVoiceMessage } from './telegram-voice.js';
import {
  parseAgentAction, stripDirectives, hasToolCallResidue, claimsDelivery,
  toolCallToAction, formatExecResult, runTelegramSkill, TOOL_DEFINITIONS as ACTION_TOOLS,
  isCatastrophic, isReadOnlyCommand,
  type ParsedAction,
} from './telegram-actions.js';
import { guardSkillInput, SKILL_DEFINITIONS } from './skills.js';
import { skillInstructions, skillGuidance, TASK_GUIDANCE_DELIMITER } from '../agent/task-guidance.js';
import { getApiKey } from '../util/env.js';
import pkg from '../../package.json';
import { loadKeysIntoEnv } from '../setup/key-store.js';
import { loadUnifiedMemory } from '../agent/unified-memory.js';
import type { HistoryMessage, LLMProvider } from '../providers/types.js';
import type { ChatSession } from '../agent/session-store.js';
import { auraPath } from '../util/aura-home.js';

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
  const raw = config.allowed_user_ids;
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

// Connection pooling is fine now that the single-instance lock (below) makes a
// competing poller impossible. keepAlive:false was papering over 409 Conflict
// ("terminated by other getUpdates request"), which is never a socket problem —
// it means a SECOND PROCESS is polling the same token. Dropping the pool did
// not and could not fix that; the lock does.
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 1 });

// req.setTimeout is an INACTIVITY timer: it only fires when the socket sits
// idle with no bytes flowing. A keep-alive socket killed silently mid-request
// (NAT rebind, carrier path drop, Telegram 5xx stall) delivers no 'end', no
// 'error' and no idle tick — so the promise never settles and the caller's
// while-loop stops turning over. Observed 2026-11-05: heartbeat logged until
// 10:35:49, socket then sat ESTABLISHED for 7h at 0% CPU, bot deaf and mute
// while systemd reported "active (running)". A wall-clock deadline that
// destroys the request guarantees the promise settles and the loop resumes.
const INACTIVITY_TIMEOUT_MS = 35_000;
const HARD_TIMEOUT_MS = 45_000;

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

function apiPost(method: string, body?: Record<string, unknown>): Promise<any> {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : '';
    const options: https.RequestOptions = {
      hostname: 'api.telegram.org',
      port: 443,
      path: `/bot${TOKEN}/${method}`,
      method: 'POST',
      family: 4, // force IPv4 — IPv6 may not be routable
      agent: httpsAgent,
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
        } catch (e: any) {
          reject(new Error(`Parse error: ${responseData.slice(0, 200)}`));
        }
      });
    });

    req.on('error', (e: any) => reject(new Error(`HTTPS error: ${e?.message || e?.code || JSON.stringify(e)}`)));
    req.setTimeout(INACTIVITY_TIMEOUT_MS, () => {
      req.destroy();
      reject(new Error(`Request timeout (${INACTIVITY_TIMEOUT_MS / 1000}s idle)`));
    });
    const postDeadline = setTimeout(() => {
      req.destroy();
      reject(new Error(`Request timeout (hard deadline ${HARD_TIMEOUT_MS / 1000}s)`));
    }, HARD_TIMEOUT_MS);
    if (typeof postDeadline.unref === 'function') postDeadline.unref();
    req.on('close', () => clearTimeout(postDeadline));

    if (data) req.write(data);
    req.end();
  });
}

function apiGet(method: string, params?: Record<string, string>): Promise<any> {
  return new Promise((resolve, reject) => {
    const qs = params ? '?' + new URLSearchParams(params).toString() : '';
    const options: https.RequestOptions = {
      hostname: 'api.telegram.org',
      port: 443,
      path: `/bot${TOKEN}/${method}${qs}`,
      method: 'GET',
      family: 4, // force IPv4 — IPv6 may not be routable
      agent: httpsAgent,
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
        } catch (e: any) {
          reject(new Error(`Parse error: ${responseData.slice(0, 200)}`));
        }
      });
    });

    req.on('error', (e: any) => reject(new Error(`HTTPS error: ${e?.message || e?.code || JSON.stringify(e)}`)));
    req.setTimeout(INACTIVITY_TIMEOUT_MS, () => {
      req.destroy();
      reject(new Error(`Request timeout (${INACTIVITY_TIMEOUT_MS / 1000}s idle)`));
    });
    const getDeadline = setTimeout(() => {
      req.destroy();
      reject(new Error(`Request timeout (hard deadline ${HARD_TIMEOUT_MS / 1000}s)`));
    }, HARD_TIMEOUT_MS);
    if (typeof getDeadline.unref === 'function') getDeadline.unref();
    req.on('close', () => clearTimeout(getDeadline));

    req.end();
  });
}

async function sendMessage(chatId: string | number, text: string): Promise<void> {
  const chunks = splitMessage(text, 4000);
  for (const chunk of chunks) {
    await apiPost('sendMessage', { chat_id: chatId, text: chunk });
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
    const fileBuffer = fs.readFileSync(filePath);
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
        agent: httpsAgent,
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
async function downloadTelegramFile(fileId: string): Promise<string> {
  const info = await apiPost('getFile', { file_id: fileId });
  const remotePath: string = info.file_path;
  const tmp = path.join(os.tmpdir(), `tg-voice-${Date.now()}-${path.basename(remotePath)}`);
  await new Promise<void>((resolve, reject) => {
    const options: https.RequestOptions = {
      hostname: 'api.telegram.org', port: 443,
      path: `/file/bot${TOKEN}/${remotePath}`, method: 'GET', family: 4, agent: httpsAgent,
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
  fs.writeFileSync(tmpWav, wavBuffer);
  try {
    const r = run('ffmpeg', ['-y', '-i', tmpWav, '-ac', '1', '-ar', '48000', '-c:a', 'libopus', '-b:a', '24k', '-application', 'voip', tmpOgg], { timeoutMs: 20_000 });
    if (r.status !== 0) throw r.error ?? new Error(`ffmpeg exit ${r.status}`);
  } catch {
    // No opus encoder — fall back to sending the WAV as an audio file.
    try { fs.unlinkSync(tmpOgg); } catch {}
  }
  const haveOgg = fs.existsSync(tmpOgg) && fs.statSync(tmpOgg).size > 0;
  const sendPath = haveOgg ? tmpOgg : tmpWav;
  const fieldName = haveOgg ? 'voice' : 'audio';
  const method = haveOgg ? 'sendVoice' : 'sendAudio';
  const partMime = haveOgg ? 'audio/ogg' : 'audio/wav';
  // Upload via curl, NOT a hand-built Node multipart body: an identical OGG
  // sent through Node's raw https multipart arrives at Telegram with
  // duration:0 (empty voice note), while the exact same bytes via curl come
  // through as a proper duration:N voice message. curl's multipart framing is
  // what Telegram's Opus parser expects; ours subtly isn't. So shell out.
  try {
    const args = [
      '-s', '--max-time', '60',
      '--form-string', `chat_id=${chatId}`,
      '-F', `${fieldName}=@${sendPath};type=${partMime}`,
    ];
    if (caption) args.push('--form-string', `caption=${caption}`);
    const out = curlTelegram(args, method);
    const parsed = JSON.parse(out);
    if (!parsed.ok) throw new Error(`Telegram: ${parsed.description} (${parsed.error_code})`);
  } finally {
    try { fs.unlinkSync(tmpWav); } catch {}
    try { fs.unlinkSync(tmpOgg); } catch {}
  }
}

// ─── Photo + camera ─────────────────────────────────────────────────────────

/**
 * curl against the Bot API. The URL carries the bot token, so it goes to
 * curl on stdin (-K -), not argv, where `ps` shows it to every local user.
 * Text fields use --form-string: with -F a value starting with < or @ is a
 * file to read, so a caption "<~/.ssh/id_ed25519" uploaded the key.
 */
function curlTelegram(args: string[], method: string): string {
  const url = `https://api.telegram.org/bot${TOKEN}/${method}`;
  return execFileSync('curl', [...args, '-K', '-'], {
    encoding: 'utf8', timeout: 65000, input: `url = "${url}"\n`,
  });
}

/** Send an image file as a Telegram photo (via curl — same reliable path as voice). */
async function sendPhoto(chatId: string | number, imagePath: string, caption?: string): Promise<void> {
  if (!fs.existsSync(imagePath)) throw new Error(`image not found: ${imagePath}`);
  const args = ['-s', '--max-time', '60', '--form-string', `chat_id=${chatId}`, '-F', `photo=@${imagePath}`];
  if (caption) args.push('--form-string', `caption=${caption}`);
  const out = curlTelegram(args, 'sendPhoto');
  const parsed = JSON.parse(out);
  if (!parsed.ok) throw new Error(`Telegram: ${parsed.description} (${parsed.error_code})`);
}

/**
 * Capture a single frame from a webcam and return the JPEG path (caller sends
 * + cleans up). Uses ffmpeg v4l2 on Dušan's integrated camera (/dev/video0).
 */
function captureWebcam(device = '/dev/video0'): string {
  const out = path.join(os.tmpdir(), `cam-${Date.now()}.jpg`);
  // -update 1 lets a single-image output overwrite cleanly; small warmup helps
  // the sensor auto-expose before the grab.
  // The device name comes from the chat message: only a real video node.
  if (!/^\/dev\/video\d{1,2}$/.test(device)) throw new Error(`not a camera device: ${device}`);
  run('ffmpeg', ['-y', '-f', 'v4l2', '-i', device, '-frames:v', '1', '-update', '1', out], { timeoutMs: 20_000 });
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
let _identityBlock = ''; // loaded from memory on startup

// ─────────────────────────────────────────────────────────────────────────────
// Session persistence — share conversations with PC CLI
// ─────────────────────────────────────────────────────────────────────────────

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
    return JSON.parse(raw) as ChatSession;
  } catch (e) {
    console.error(`[${ts()}] ⚠️ Failed to load session ${chatId}:`, e);
    return null;
  }
}

async function saveSession(chatId: string, history: HistoryMessage[]): Promise<void> {
  const session = await loadSession(chatId);
  const now = new Date().toISOString();

  const newSession: ChatSession = session ? {
    ...session,
    history,
    updatedAt: now,
  } : {
    id: chatId,
    title: `Telegram ${chatId}`,
    createdAt: now,
    updatedAt: now,
    version: 1,
    history,
  };

  const filePath = getSessionFile(chatId);
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

  const tmp = filePath + '.tmp';
  await fs.promises.writeFile(tmp, JSON.stringify(newSession, null, 2), 'utf8');
  await fs.promises.rename(tmp, filePath);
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
// Track which sessions were modified since last save
const dirtySessions = new Set<string>();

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
    // Try loading from disk if not in memory
    loadSession(chatId).then(session => {
      if (session) {
        chatHistory.set(chatId, session.history);
      } else {
        chatHistory.set(chatId, []);
      }
    }).catch(() => {
      chatHistory.set(chatId, []);
    });
    return chatHistory.get(chatId) || [];
  }
  return chatHistory.get(chatId)!;
}

async function pushToHistory(chatId: string, msg: HistoryMessage): Promise<void> {
  const h = getChatHistory(chatId);
  h.push(msg);

  // Trim to keep last N messages
  while (h.length > CHAT_HISTORY_MAX) h.shift();

  // Mark as dirty and save to disk
  dirtySessions.add(chatId);
  await saveSession(chatId, h);
  dirtySessions.delete(chatId);
}

// 4096 was low enough that a tool call plus its preamble could hit the ceiling
// mid-command — the truncation this bot kept executing. The endpoint accepts up
// to 65536 for deepseek-v4-flash (probed 2026-08-19); 16384 is the provider's
// own default and leaves ample headroom without inviting runaway generations.
const CHAT_MAX_TOKENS = 16384;

function getChatProvider(chatId: string): LLMProvider {
  if (!chatProviders.has(chatId)) {
    const provider = createProvider({ model: DEFAULT_CHAT_MODEL, temperature: 0.7, maxTokens: CHAT_MAX_TOKENS });
    chatProviders.set(chatId, provider);
    chatModelIds.set(String(chatId), DEFAULT_CHAT_MODEL);
    console.log(`[${new Date().toISOString().replace('T', ' ').slice(0, 19)}]   Chat ${chatId} model: ${DEFAULT_CHAT_MODEL} (${provider.name})`);
  }
  return chatProviders.get(chatId)!;
}

const AGENT_MAX_STEPS = 4;

/** Cap on command output fed back into model context. */
const TOOL_OUTPUT_MAX_CHARS = 3000;
/** Cap on command output shown to the user by /run and bare shell text. */
const USER_OUTPUT_MAX_CHARS = 800;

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
  if (PER_COMMAND_APPROVAL && !manualApproveChats.has(id_)) return true;
  if (autoApproveChats.has(id_)) return true;
  const id = `ap_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const keyboard = {
    inline_keyboard: [[
      { text: '✅ Approve', callback_data: `ok:${id}` },
      { text: '❌ Deny', callback_data: `no:${id}` },
    ]],
  };
  await apiPost('sendMessage', {
    chat_id: chatId,
    text: `⚠️ Approve ${label}?\n\n\`${command.slice(0, 300)}\``,
    parse_mode: 'Markdown',
    reply_markup: keyboard,
  });
  return new Promise<boolean>((resolve) => {
    pendingApprovals.set(id, { resolve, command, chatId: String(chatId), createdAt: Date.now() });
    setTimeout(() => {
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
  });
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
      const acts = m.toolCalls.map((c: any) => `${c.name}: ${String(c.arguments ?? c.args ?? '')}`);
      const body = [m.content?.trim(), acts.join('\n')].filter(Boolean).join('\n');
      if (body) out.push({ role: 'assistant', content: body });
      continue;
    }
    out.push(m);
  }
  return out;
}

const TOOL_DEFINITIONS = [...ACTION_TOOLS, ...SKILL_DEFINITIONS];

async function chatWithLLM(chatId: string, userMessage: string, userName: string): Promise<string> {
  const provider = getChatProvider(String(chatId));
  // The action protocol is no longer described in prose here. The model gets
  // TOOL_DEFINITIONS natively (run / send / cam / search) and its own chat
  // template handles the wire format — which is the whole point: hand-rolling
  // a dialect against a model that has a native one is what produced turns the
  // parser could not read and that therefore executed nothing.
  //
  // What remains is behavioural, not protocol: the model used to insist it was
  // unable to do these things and apologise instead of calling the tool.
  const systemPrompt = buildSystemPrompt() + skillInstructions(true) + [
    '',
    '## You CAN act on this computer',
    'You run on Dušan\'s Linux PC and have real abilities through your tools:',
    'running shell commands, sending him files, taking webcam photos, and',
    'searching the web. NEVER claim you cannot search the internet, send files or',
    'take photos — you can. Use a tool when the answer depends on real data from',
    'the machine or the web; for normal conversation just reply directly.',
    'Never state that a command ran, a file was sent, or a photo was taken unless',
    'you actually called the tool and saw its result.',
    '',
    '## Be brief — this is Telegram',
    'Answer in 1–3 short sentences. No preamble, no recap of what you did, no',
    'bullet lists unless he asks for one, no closing offers of help. Give the',
    'result, not the narration. One emoji at most, and only when it adds',
    'something. If a tool ran, report just what came back — never list or',
    'annotate the commands you executed.',
  ].join('\n');

  const recent = getChatHistory(chatId).slice(-(CHAT_HISTORY_MAX - 1));
  const guidance = skillGuidance(userMessage, DEFAULT_CWD);
  const content = guidance ? userMessage + TASK_GUIDANCE_DELIMITER + guidance : userMessage;
  const history: HistoryMessage[] = [...recent, { role: 'user', content }];
  await pushToHistory(String(chatId), { role: 'user', content: userMessage });

  const ts0 = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
  // Register this run so /stop can abort it (per-chat; several runs may be
  // in flight since message handlers are detached).
  const runEntry: RunningTask = {
    abort: new AbortController(),
    task: userMessage.slice(0, 120),
    startedAt: Date.now(),
  };
  registerTask(chatId, runEntry);
  const signal = runEntry.abort.signal;
  try {
    let finalReply = '';
    // Which actions genuinely reached an executor this turn. The model's own
    // prose is not evidence that anything ran — this is.
    const executedVerbs: string[] = [];
    // …and exactly what each one was, so the reply can show its provenance.
    const executedCalls: string[] = [];
    // Set when the previous step was thrown away as truncated, so the retry is
    // attempted exactly once per turn rather than looping on a cut-off model.
    let retriedAfterTruncation = false;

    for (let step = 0; step < AGENT_MAX_STEPS; step++) {
      const response = await raceAbort(
        provider.complete(systemPrompt, history, TOOL_DEFINITIONS), signal,
      );
      if (response === ABORTED) {
        finalReply = '⏹ Stopped.';
        break;
      }
      const text = (response.text || '').trim();

      // ── Which action does the model want? ──────────────────────────────────
      // Primary: native tool calls. Fallback: the XML/bare dialects, for a
      // model that ignores the tools array entirely.
      let action: ParsedAction | { verb: 'SKILL'; arg: string } | null = null;
      let truncatedReason = '';

      const nativeCall = response.toolCalls?.[0];
      if (nativeCall) {
        for (const call of response.toolCalls) call.input = guardSkillInput(call.name, call.input);
        action = SKILL_DEFINITIONS.some(t => t.name === nativeCall.name)
          ? { verb: 'SKILL', arg: nativeCall.name } : toolCallToAction(nativeCall);
        if (!action) {
          console.error(
            `[${ts0()}] ⚠️ Unknown native tool "${nativeCall.name}" — not executed.`,
          );
        }
      } else {
        const parsed = parseAgentAction(text);
        if (parsed.kind === 'action') {
          action = { verb: parsed.verb, arg: parsed.arg };
        } else if (parsed.kind === 'truncated') {
          truncatedReason = parsed.reason;
        }
      }

      // A generation that hit the token ceiling is truncated by definition,
      // even when the fragment happens to parse — `rm -rf ~/projects/old` cut
      // to `rm -rf ~/pro` is a different, destructive command.
      if (action && response.stopReason === 'limit') {
        truncatedReason = `generation hit the ${CHAT_MAX_TOKENS}-token limit mid-call`;
        action = null;
      }

      // ── Truncated: never execute. Retry the turn once. ────────────────────
      if (truncatedReason) {
        console.error(
          `[${ts0()}] 🛑 TRUNCATED tool call — NOT executed (${truncatedReason}): ` +
          text.slice(0, 300).replace(/\n/g, ' '),
        );
        if (!retriedAfterTruncation) {
          retriedAfterTruncation = true;
          continue;   // same history, one more attempt
        }
        finalReply =
          '⚠️ Model je dva puta prekinuo komandu na pola — ništa nije izvršeno. ' +
          'Probaj da preformulišeš zahtev, ili pokreni komandu direktno sa /run <komanda>.';
        break;
      }

      if (!action) {
        // No action → this is the answer. Strip directive fragments of either
        // dialect so raw syntax never shows to the user.
        const hadResidue = hasToolCallResidue(text);
        if (hadResidue) {
          // Unparseable tool-call syntax. This is the failure that ran silently
          // for a week; it must never be quiet again.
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
          // Provenance goes to the LOG, never to the reply. The model will
          // happily assert findings about checks it never ran — the first real
          // test produced "no cron jobs or timers" off a single `ps aux`, when
          // 14 cron jobs exist. The footer that used to be appended here made
          // every reply longer for a gap Dušan can read in the log; he asked
          // for it gone (2026-12-08).
          console.error(
            `[${ts0()}] 🔍 executed (${executedCalls.length}): ` +
            executedCalls.join(' | ').slice(0, 400),
          );
        } else if (claimsDelivery(finalReply)) {
          // The model is claiming a delivery on a turn where no SEND/CAM ran.
          // Flag rather than rewrite: the claim may be about a past turn, but
          // the user must not read it as confirmation of one that just happened.
          console.error(
            `[${ts0()}] ⚠️ UNVERIFIED delivery claim with no action executed: ` +
            finalReply.slice(0, 200).replace(/\n/g, ' '),
          );
          finalReply += '\n\n⚠️ (Ništa nije stvarno poslato u ovoj poruci — nijedna akcija nije izvršena.)';
        }
        break;
      }
      const { verb, arg } = action;

      // /stop between the LLM deciding an action and us executing it — don't
      // run the action (a shell command may be destructive; the wait for an
      // approval tap resolves false on /stop and lands here too).
      if (signal.aborted) {
        finalReply = '⏹ Stopped.';
        break;
      }

      let toolOut: string;
      try {
        if (verb === 'SKILL') {
          toolOut = await runTelegramSkill(nativeCall, DEFAULT_CWD, async summary =>
            await requestApproval(chatId, 'this skill change', summary) && !signal.aborted);
        } else if (verb === 'RUN') {
          console.error(`[${ts0()}] agent RUN: ${arg}`);
          if (isCatastrophic(arg)) {
            toolOut = 'BLOCKED: refused as catastrophic. Do not retry this command.';
          } else if (!isReadOnlyCommand(arg)) {
            // Mutating / unknown command → require Dušan's explicit approval.
            const approved = await requestApproval(chatId, 'this command', arg);
            if (!approved) {
              toolOut = 'DENIED by user (not approved). Do not retry; suggest an alternative or ask.';
            } else {
              const r = await execShell(arg);
              executedVerbs.push('RUN'); executedCalls.push(`RUN: ${arg}`);
              toolOut = formatExecResult(r, TOOL_OUTPUT_MAX_CHARS);
            }
          } else {
            const r = await execShell(arg);
            executedVerbs.push('RUN'); executedCalls.push(`RUN: ${arg}`);
            toolOut = formatExecResult(r, TOOL_OUTPUT_MAX_CHARS);
          }
        } else if (verb === 'SEND') {
          console.error(`[${ts0()}] agent SEND: ${arg}`);
          const resolved = path.isAbsolute(arg) ? arg : path.join(DEFAULT_CWD, arg);
          if (!fs.existsSync(resolved)) {
            toolOut = `File not found: ${arg}`;
          } else {
            const ext = path.extname(resolved).toLowerCase();
            if (['.jpg', '.jpeg', '.png', '.gif', '.webp'].includes(ext)) {
              await sendPhoto(chatId, resolved);
            } else {
              await sendLocalFile(chatId, resolved);
            }
            // Only after the upload resolved — a throw lands in catch below and
            // must not be recorded as a delivery.
            executedVerbs.push('SEND'); executedCalls.push(`SEND: ${path.basename(resolved)}`);
            toolOut = `Sent ${path.basename(resolved)} to the user.`;
          }
        } else if (verb === 'SEARCH') {
          console.error(`[${ts0()}] agent SEARCH: ${arg}`);
          const result = await webSearch(arg);
          executedVerbs.push('SEARCH'); executedCalls.push(`SEARCH: ${arg}`);
          toolOut = result;
        } else { // CAM
          console.error(`[${ts0()}] agent CAM: ${arg || 'default'}`);
          const shot = captureWebcam(arg || undefined);
          await sendPhoto(chatId, shot, 'Camera snapshot');
          executedVerbs.push('CAM'); executedCalls.push(`CAM: ${arg || 'default'}`);
          try { fs.unlinkSync(shot); } catch {}
          toolOut = 'Captured a webcam snapshot and sent it to the user.';
        }
      } catch (e: any) {
        toolOut = `Action failed: ${e?.message || String(e)}`;
      }

      // Feed the action + its result back and let the model continue. A native
      // call must be answered with a matching tool_result (the API rejects an
      // assistant turn carrying tool_calls that nothing responds to); the
      // fallback dialects have no call id, so they stay on the prose shape.
      if (nativeCall) {
        // Replay the assistant turn EXACTLY as the model produced it — every
        // tool call, not just the one this step ran. A turn that emitted two
        // calls and is replayed carrying one is a doctored history, and
        // DeepSeek rejects the next request with a misleading
        // "`reasoning_content` in the thinking mode must be passed back to the
        // API" (verified: replaying all calls succeeds with no reasoning_content
        // anywhere, replaying one of two fails). That 400 killed every turn
        // after a tool call, which is what made the bot unusable.
        //
        // Only one action runs per step, so the calls we did not execute are
        // answered truthfully rather than silently dropped: every tool_call id
        // must have a result or the API rejects the turn for the other reason.
        // The model re-issues anything it still needs on the next step.
        const calls = response.toolCalls;
        history.push({ role: 'assistant', content: text, toolCalls: calls });
        history.push({
          role: 'tool_result',
          results: calls.map(c => ({
            id: c.id,
            name: c.name,
            content: c.id === nativeCall.id
              ? toolOut
              : 'Not executed: this agent runs one action per step. Ask again if you still need it.',
          })),
        });
      } else {
        history.push({ role: 'assistant', content: `${verb}: ${arg}` });
        history.push({ role: 'user', content: `[result]\n${toolOut}` });
      }

      if (step === AGENT_MAX_STEPS - 1) {
        const wrap = await raceAbort(
          provider.complete(systemPrompt, history, TOOL_DEFINITIONS), signal,
        );
        if (wrap === ABORTED) {
          finalReply = '⏹ Stopped.';
        } else {
          // Same logging-only provenance as the normal exit — this path also
          // ends a turn in which commands ran.
          console.error(
            `[${ts0()}] 🔍 executed (${executedCalls.length}): ` +
            executedCalls.join(' | ').slice(0, 400),
          );
          finalReply = stripDirectives(wrap.text || '') || '(done)';
        }
      }
    }
    await pushToHistory(String(chatId), { role: 'assistant', content: finalReply });
    return finalReply;
  } catch (e: any) {
    console.error(`[${ts0()}] LLM error: ${e?.message || String(e)}`);

    // Provider-side failure (402 balance / 429 / 5xx / timeout): try the
    // fallback list before giving up, so a dead configured model degrades the
    // bot to "slower" rather than to "unusable".
    if (isProviderUnavailable(e)) {
      for (const model of FALLBACK_CHAT_MODELS) {
        if (model === getChatProviderModel(chatId)) continue;
        try {
          console.error(`[${ts0()}]   ↳ falling back to ${model}`);
          const p = createProvider({ model, temperature: 0.7, maxTokens: CHAT_MAX_TOKENS });
          // Same system prompt and same thread the primary model would have
          // seen. Passing '' and the bare message here made the fallback a
          // stranger: no identity, no memory of the conversation, so a
          // degraded reply read as a different bot answering.
          const reply = await p.complete(systemPrompt, flattenHistoryForFallback(history), TOOL_DEFINITIONS);
          const text = stripDirectives(reply?.text || '').trim();
          if (text) {
            await pushToHistory(String(chatId), { role: 'assistant', content: text });
            // Bind the chat to the model that actually works, so the next
            // message starts here instead of paying a failed primary call and
            // a fallback scan on every single turn.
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
// Track pending file operations from natural language
const pendingFileOps = new Map<string, { op: string; path: string }>();

function execShell(command: string, cwd?: string): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve) => {
    // Through RTK when installed (compressed output, far fewer tokens); the
    // bare command when it isn't, so the bot works on a machine without it.
    exec(rtkWrap(command), { cwd: cwd ?? DEFAULT_CWD, timeout: 30_000, maxBuffer: 1024 * 1024 }, (err: any, stdout: string, stderr: string) => {
      resolve({
        stdout: stdout?.toString() ?? '',
        stderr: stderr?.toString() ?? '',
        code: err ? (err.code ?? 1) : 0,
      });
    });
  });
}

function readFileTool(filePath: string): string {
  const resolved = path.isAbsolute(filePath) ? filePath : path.join(DEFAULT_CWD, filePath);
  if (isSecretPath(resolved)) return `🔒 ${filePath} holds credentials; not readable over Telegram.`;
  if (!fs.existsSync(resolved)) return `❌ File not found: ${filePath}`;
  try {
    const content = fs.readFileSync(resolved, 'utf8');
    const lines = content.split('\n');
    const numbered = lines.map((l, i) => `${i + 1}: ${l}`).join('\n');
    return numbered.length > 800 ? numbered.slice(0, 800) + '\n... (truncated)' : numbered;
  } catch (e: any) {
    return `❌ Error reading: ${e.message}`;
  }
}

function listDirTool(dirPath: string): string {
  const resolved = path.isAbsolute(dirPath) ? dirPath : path.join(DEFAULT_CWD, dirPath);
  if (isSecretPath(resolved)) return `🔒 ${dirPath} holds credentials; not listable over Telegram.`;
  if (!fs.existsSync(resolved)) return `❌ Directory not found: ${dirPath}`;
  try {
    const entries = fs.readdirSync(resolved, { withFileTypes: true });
    const lines = entries.map(e => {
      const icon = e.isDirectory() ? '📁' : '📄';
      return `${icon} ${e.name}`;
    });
    return lines.length > 50 ? lines.slice(0, 50).join('\n') + `\n... (${lines.length - 50} more)` : lines.join('\n');
  } catch (e: any) {
    return `❌ Error listing: ${e.message}`;
  }
}

function searchCodeTool(pattern: string, searchPath?: string): string {
  const resolved = searchPath
    ? (path.isAbsolute(searchPath) ? searchPath : path.join(DEFAULT_CWD, searchPath))
    : DEFAULT_CWD;
  if (isSecretPath(resolved)) return `🔒 ${resolved} holds credentials; not searchable over Telegram.`;
  // argv, not a shell string: the pattern used to be pasted into one with
  // only " escaped, so $(…) in a /search ran on the PC.
  const r = run('rg', ['-n', '--no-heading', '-i', '--glob', '!.env*', '--', pattern, resolved], { timeoutMs: 10_000 });
  if (r.error) return `No matches for "${pattern}" (or rg not installed)`;
  const lines = r.stdout.split('\n').filter(Boolean).slice(0, 30).join('\n');
  return lines || `No matches for "${pattern}"`;
}

/**
 * Web search via DuckDuckGo's lite HTML interface (no API key needed).
 */
async function webSearch(query: string, maxResults = 5): Promise<string> {
  try {
    const params = new URLSearchParams({ q: query, kl: 'wt-wt' });
    const resp = await new Promise<any>((resolve, reject) => {
      const req = https.get(
        'https://html.duckduckgo.com/html/?' + params.toString(),
        { headers: { 'User-Agent': 'Mozilla/5.0' }, timeout: 15000 },
        (res) => {
          let data = '';
          res.on('data', (chunk: string) => data += chunk);
          res.on('end', () => resolve(data));
        },
      );
      req.on('error', reject);
      req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    });
    // Parse the HTML results
    const results: string[] = [];
    const linkRe = /<a[^>]+class="result__a"[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi;
    const snippetRe = /<a[^>]+class="result__snippet"[^>]*>([\s\S]*?)<\/a>/gi;
    let match: RegExpExecArray | null;
    const titles: string[] = [];
    const urls: string[] = [];
    while ((match = linkRe.exec(resp)) !== null) {
      urls.push(match[1].replace(/&amp;/g, '&'));
      titles.push(match[2].replace(/<[^>]+>/g, '').trim());
    }
    const snippets: string[] = [];
    while ((match = snippetRe.exec(resp)) !== null) {
      snippets.push(match[1].replace(/<[^>]+>/g, '').trim());
    }
    for (let i = 0; i < Math.min(maxResults, titles.length); i++) {
      const snippet = i < snippets.length ? snippets[i] : '';
      results.push(`${i + 1}. ${titles[i]}\n   ${urls[i]}\n   ${snippet}`);
    }
    return results.length > 0
      ? results.join('\n\n')
      : `No search results for: "${query}"`;
  } catch (e: any) {
    return `Search error: ${e.message}`;
  }
}

/** Bare text that handleCommand executes directly as a shell command
 *  (no leading slash). Shared with the reply path so shell output — like
 *  /-command output — is never read aloud as a voice note. */
function isDirectShellText(lowerText: string): boolean {
  return /^(ls|cat|pwd|whoami|date|df|du|ps|top|free|uname|which|find|grep|git|npm|node|python|curl)\b/.test(lowerText);
}

async function handleCommand(chatId: number, text: string, from: string): Promise<string> {
  const lower = text.toLowerCase().trim();

  if (lower === '/start' || lower === '/help') {
    return [
      `💎 Aura Bot — Online`,
      ``,
      `Commands:`,
      `/status — What's running in this chat (task, duration, pending approvals) + system status`,
      `/tools — List available tools`,
      `/models — List every model you have a stored key for`,
      `/models all — The same, grouped by provider, untruncated`,
      `/model <model_id> — Switch this chat to that model`,
      `/provider [model] — Alias of /model`,
      `/memory — View memory`,
      `/history — View conversation history`,
      `/clear — Delete conversation history`,
      `/time — Current time`,
      `/ping — Connection check`,
      `/whoami — Who I am`,
      ``,
      `💻 PC Control:`,
      `/ls <dir> — List a directory on your PC`,
      `/read <file> — Read a file from your PC`,
      `/sendfile <path> — Send a file from your PC to Telegram`,
      `/find <pattern> — Find files on your PC`,
      ALLOW_RUN ? `/run <cmd> — Run a shell command on your PC` : `/run — off (allow_run in telegram.json)`,
      ALLOW_CAM ? `/cam — Capture and send a camera image (surveillance)` : `/cam — off (allow_cam in telegram.json)`,
      `/git — Git status`,
      ``,
      `🎛 Task control:`,
      `/stop — Stop the task currently running in this chat`,
      `/approve-all — Approve all pending confirmations AND all future commands without asking (ON by default).`,
      `/manual-approve — Turn the tap-per-command prompts back on.`,
      `(Catastrophic commands — rm -rf /, disk wipes — are always refused.)`,
      `/new — New session: clears history and turns off auto-approve mode`,
      ``,
      `💡 I remember conversations permanently — whatever you ask me, I'll recall it next time!`,
      `💡 You can ask for files from your computer and send them to yourself!`,
      ``,
      `Or just write me anything — I'll reply!`,
    ].join('\n');
  }

  if (lower === '/ping') return '🏓 Pong! Aura je živa i radi.';

  // ── /status — what's running in THIS chat, then bot health ───────────────
  // Pairs with /stop and /approve-all: when a task runs unattended for a
  // while, this shows what it is, how long it's been going, and whether it's
  // blocked waiting on an approval tap. The bot-health block that /status
  // always showed follows below the live-task section.
  if (lower === '/status') {
    const lines: string[] = [];
    if (autoApproveChats.has(String(chatId)) || !PER_COMMAND_APPROVAL && !manualApproveChats.has(String(chatId))) {
      lines.push('⚡ Auto-approve ON — commands execute without asking (until /new).');
    }
    const set = runningTasks.get(String(chatId));
    const waiting = [...pendingApprovals.values()].filter(p => p.chatId === String(chatId));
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
      lines.push(`(/approve-all approves these + turns on auto-approve until /new; /stop denies them.)`);
    }
    const uptime = process.uptime();
    const hours = Math.floor(uptime / 3600);
    const mins = Math.floor((uptime % 3600) / 60);
    const mem = Math.round(process.memoryUsage().heapUsed / 1024 / 1024);
    lines.push(
      ``,
      `📊 Aura Status`,
      `Uptime: ${hours}h ${mins}m`,
      `Memory: ${mem}MB`,
      `Node: ${process.version}`,
      `Bot: @Aura_Code_bot`,
      `Status: ✅ Active`,
    );
    return lines.join('\n');
  }

  // ── /stop — abort the running task(s) for THIS chat ──────────────────────
  // Same semantics as the CLI's Esc/:stop abort: the agentic loop checks the
  // signal between steps and races it against in-flight LLM calls. Pending
  // approval prompts are denied so awaited steps unblock instead of hanging
  // until their 5-minute timeout.
  if (lower === '/stop') {
    const denied = flushApprovals(String(chatId), false);
    const set = runningTasks.get(String(chatId));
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
      `Note: a shell command already executing finishes its (≤30s) run; nothing further happens after it.`,
    ].join('\n');
  }

  // ── /approve-all — auto-approve mode until /new ───────────────────────────
  // ⚠️ Trust escalation: approves everything currently waiting AND every
  // future command — including destructive operations, sight unseen — until
  // /new (or /clear) resets the session. Same semantics as the TUI's
  // accept-all mode.
  if (lower === '/approve-all') {
    autoApproveChats.add(String(chatId));
    manualApproveChats.delete(String(chatId));
    const n = flushApprovals(String(chatId), true);
    return [
      `⚡ Auto-approve ON — all commands execute without asking, including destructive ones.`,
      ...(n > 0 ? [`Approved ${n} pending confirmation(s) that were waiting.`] : []),
      `This is the default. /manual-approve puts the tap-per-command prompts back.`,
      `Catastrophic commands (rm -rf /, disk wipes) stay refused either way.`,
    ].join('\n');
  }

  // ── /manual-approve — the inverse of /approve-all, now that auto is default ─
  if (lower === '/manual-approve') {
    manualApproveChats.add(String(chatId));
    autoApproveChats.delete(String(chatId));
    return [
      `🔒 Manual approval ON — I'll ask before each command that changes anything.`,
      `/approve-all turns it back off.`,
    ].join('\n');
  }

  if (lower === '/time') return `🕐 ${new Date().toLocaleString('sr-RS', { timeZone: 'Europe/Belgrade' })}`;

  // ── /provider — switch AI model for this chat ─────────────────────────────
  if (lower === '/provider' || lower.startsWith('/provider ') ||
      lower === '/model' || lower.startsWith('/model ') ||
      lower === '/models' || lower.startsWith('/models ')) {
    // '/model' is the natural spelling; '/models' takes an optional scope.
    // Slicing by the matched prefix keeps '/model x' and '/provider x' honest
    // about where the model id starts (the old hard-coded slice(9) only ever
    // lined up for '/provider').
    const prefix = lower.split(' ')[0];
    const arg = text.slice(prefix.length).trim();
    // 'all' asks for EVERY configured model, not just the curated families.
    const showAll = /^all$/i.test(arg);
    const modelArg = showAll ? '' : arg;

    // No argument: list current + available configured models
    if (!modelArg) {
      const currentProvider = chatProviders.get(String(chatId));
      const currentModel = currentProvider ? currentProvider.name : DEFAULT_CHAT_MODEL;
      const configured = getAllModels().filter(m => isModelConfigured(m.id));

      // Curated, and grouped by provider. Aura knows 135 models across ~28
      // providers; listing every configured one put ~57 undifferentiated lines
      // in a chat message, most of them for providers nobody here uses. These
      // are the families that get used, in the order they get reached for.
      // Ollama/Local entries report themselves as configured without any key
      // (isModelConfigured returns true for local prefixes), but listing models
      // whose server is not actually running just leads to failed switches.
      const live = configured.filter(m => !LOCAL_ONLY_PROVIDERS.includes(m.provider));
      // Fall back to the full list rather than an empty one: a bot with keys
      // for something unlisted should still be switchable.
      const featured = live.filter(m => TELEGRAM_PROVIDERS.includes(m.provider));
      // '/models all' drops the curation and shows every family we hold a key
      // for — the full inventory, grouped, one message per chunk.
      const shown = showAll ? live : (featured.length > 0 ? featured : live);

      const lines: string[] = [`🤖 Current: ${currentModel}`, ``];

      // Curated order first, then whatever families curation left out — so
      // 'all' still leads with the everyday ones instead of an alphabet soup.
      const order = featured.length > 0
        ? [...TELEGRAM_PROVIDERS, ...[...new Set(shown.map(m => m.provider))].filter(p => !TELEGRAM_PROVIDERS.includes(p))]
        : [...new Set(shown.map(m => m.provider))];

      for (const providerName of order) {
        const models = shown.filter(m => m.provider === providerName);
        if (models.length === 0) continue;
        // Free tiers lead each family — the ones worth reaching for first.
        // Speed strings carry the marker ('free', 'fast · free', …).
        const sorted = [
          ...models.filter(m => /free/i.test(m.speed)),
          ...models.filter(m => !/free/i.test(m.speed)),
        ];
        lines.push(`${providerName}`);
        for (const m of sorted) lines.push(`  • ${m.id} (${m.speed})`);
        lines.push(``);
      }

      if (!showAll && featured.length > 0 && live.length > featured.length) {
        lines.push(`${live.length - featured.length} more configured elsewhere — /models all lists them all.`);
      }
      lines.push(`💡 /model <model_id> to switch (this chat only) · ${live.length} model${live.length === 1 ? '' : 's'} with keys`);
      return lines.join('\n');
    }

    // With argument: switch to that model
    const newModel = modelArg;
    if (!isModelConfigured(newModel)) {
      return `❌ Model not configured or missing API key: ${newModel}\n\n💡 Use /models to see available models.`;
    }

    // Detect cost tier for hint
    const isPremium = /opus|claude-sonnet-4-5|gpt-4/i.test(newModel);
    const tierHint = isPremium ? ` ⚠️ Premium tier (higher cost)` : '';

    const newProvider = createProvider({ model: newModel, temperature: 0.7, maxTokens: CHAT_MAX_TOKENS });
    chatProviders.set(String(chatId), newProvider);
    chatModelIds.set(String(chatId), newModel);

    console.log(`[${ts()}] 🔄 Chat ${chatId} switched model: ${newModel} (${newProvider.name})`);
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
      `Alati: 22`,
      `Testovi: 838+ passing`,
      `Verzija: v${pkg.version} (Aura)`,
    ].join('\n');
  }

  if (lower === '/tools') {
    return [
      `🔧 Dostupni alati:`,
      ``,
      `📁 /ls <dir> — lista direktorijuma`,
      `📄 /read <file> — čitanje fajla`,
      `🔍 /search <pattern> — pretraga koda`,
      `⚡ /run <cmd> — shell komanda`,
      `🌿 /git — git status`,
      `🧠 /memory — pregled memorije`,
    ].join('\n');
  }

  // ── Tool commands ──────────────────────────────────────────────────────

  if (lower.startsWith('/ls')) {
    const dir = text.slice(3).trim() || '.';
    return `📁 ${dir}:\n${listDirTool(dir)}`;
  }

  if (lower.startsWith('/read')) {
    const file = text.slice(5).trim();
    if (!file) return '❌ Usage: /read <file>';
    return readFileTool(file);
  }

  if (lower.startsWith('/search')) {
    const pattern = text.slice(7).trim();
    if (!pattern) return '❌ Usage: /search <pattern>';
    return `🔍 Results for "${pattern}":\n${searchCodeTool(pattern)}`;
  }

  if (lower.startsWith('/run')) {
    if (!ALLOW_RUN) return '🔒 /run is off. To allow a shell over Telegram, set "allow_run": true in ~/.aura/telegram.json and restart the bot.';
    const cmd = text.slice(4).trim();
    if (!cmd) return '❌ Usage: /run <command>';

    if (isCatastrophic(cmd)) {
      return '🚫 Blocked: extremely dangerous command detected. This would destroy your system.';
    }
    // Mutating commands need an explicit ✅ approval; read-only run immediately.
    if (!isReadOnlyCommand(cmd)) {
      const approved = await requestApproval(chatId, 'this command', cmd);
      if (!approved) return '❌ Denied — command not run.';
    }

    const result = await execShell(cmd);
    // Both streams, labelled — a command that writes one byte to stdout used to
    // hide its entire stderr, which is where git/ffmpeg put the actual error.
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
      const files = fs.readdirSync(memDir).filter(f => f.endsWith('.json'));
      if (files.length === 0) return '🧠 Memorija prazna.';
      const lines = files.map(f => {
        const data = JSON.parse(fs.readFileSync(path.join(memDir, f), 'utf8'));
        return `📁 ${f.replace('.json', '')}: ${Object.keys(data).length} ključeva`;
      });
      return `🧠 Memorija:\n${lines.join('\n')}`;
    } catch {
      return '🧠 Greška pri čitanju memorije.';
    }
  }

  if (lower === '/history' || lower.startsWith('/history')) {
    const history = getChatHistory(String(chatId));
    if (history.length === 0) return '📜 Nema istorije razgovora. Započni razgovor i ja ću ga pamtiti!';
    const lines = history.slice(-10).map((m, i) => {
      const role = m.role === 'user' ? '👤 Ti' : '🤖 Aura';
      const content = (m.role === 'tool_result') ? '[alat]' : (typeof m.content === 'string' ? m.content.slice(0, 100) : '[non-text]');
      return `${role}: ${content}${content.length >= 100 ? '...' : ''}`;
    });
    return `📜 Poslednjih 10 poruka (ukupno ${history.length}):\n${lines.join('\n')}\n\n💡 Svi razgovori se čuvaju trajno — pamtim šta si mi rekao čak i ako me resetuješ.`;
  }

  if (lower === '/clear' || lower === '/new') {
    chatHistory.delete(String(chatId));
    const filePath = getSessionFile(String(chatId));
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
    const wasAuto = autoApproveChats.delete(String(chatId));
    manualApproveChats.delete(String(chatId));
    return [
      '🗑️ Istorija razgovora obrisana. Možemo početi iz početka!',
      ...(wasAuto ? ['🔒 Auto-approve isključen — komande opet traže potvrdu.'] : []),
    ].join('\n');
  }

  // ── File sending from PC ─────────────────────────────────────────────────────

  if (lower.startsWith('/sendfile') || lower.startsWith('/send')) {
    const filePath = text.startsWith('/sendfile ') ? text.slice(9).trim() : text.slice(5).trim();
    if (!filePath) return '❌ Usage: /sendfile <path> or /send <path>';

    const resolved = path.isAbsolute(filePath) ? filePath : path.join(DEFAULT_CWD, filePath);
    if (isSecretPath(resolved)) return `🔒 ${filePath} holds credentials; not sent over Telegram.`;
    if (!fs.existsSync(resolved)) {
      return `❌ File not found: ${filePath}`;
    }

    try {
      const stats = fs.statSync(resolved);
      const sizeMB = (stats.size / 1024 / 1024).toFixed(2);
      await sendMessage(chatId, `📤 Sending file: ${path.basename(resolved)} (${sizeMB}MB)`);
      const ext = path.extname(resolved).toLowerCase();
      if (['.jpg', '.jpeg', '.png', '.gif', '.webp'].includes(ext)) {
        await sendPhoto(chatId, resolved);
      } else {
        await sendLocalFile(chatId, resolved);
      }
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
      await sendMessage(chatId, '📷 Capturing snapshot…');
      const shot = captureWebcam(device);
      await sendPhoto(chatId, shot, `Snapshot ${new Date().toLocaleString()}`);
      try { fs.unlinkSync(shot); } catch {}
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
      // argv: the pattern is one -name value, never shell text
      const result = run('find', [searchDir, '-name', `*${pattern}*`, '-type', 'f'], { timeoutMs: 30_000 });
      const files = result.stdout.trim().split('\n').filter(f => f && !isSecretPath(f)).slice(0, 20);

      if (files.length === 0 || files[0] === '') {
        return `🔍 No files found matching "${pattern}"`;
      }

      const lines = files.map(f => {
        const name = path.basename(f);
        const rel = path.relative(DEFAULT_CWD, f);
        const stats = fs.statSync(f);
        const size = (stats.size / 1024).toFixed(1) + 'KB';
        return `📄 ${name} (${size})\n   ${rel}`;
      });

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
    // Note: changing DEFAULT_CWD would require restarting, so just show info
    return `💡 To change working directory, restart bot with HOME set or use absolute paths`;
  }

  // Default: try to interpret as a shell command if it looks like one
  if (isDirectShellText(lower)) {
    const result = await execShell(text);
    return `⚡ ${text}\n${formatExecResult(result, USER_OUTPUT_MAX_CHARS)}`;
  }

  // Everything else → the agentic LLM. It decides for itself when to run a
  // command (via `RUN:`), so we no longer keyword-match "send/find/run/search"
  // in free text. Those greedy matchers hijacked normal conversation — e.g. a
  // message that merely contained "find" or "search" got treated as a file
  // search ("No files found matching …"). Explicit /-commands still work above.
  return await chatWithLLM(String(chatId), text, from);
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
  // Resolve identity from the token instead of hardcoding it — this token has
  // been shared with another bot before, so a banner naming the wrong bot makes
  // "did the right bot start?" unanswerable from the log alone.
  let who = '(unknown — getMe failed)';
  try {
    who = `@${(await apiPost('getMe')).username}`;
  } catch (e: any) {
    console.error(`[${ts()}]   ⚠️ getMe failed: ${e.message}`);
  }
  console.log(`   Bot: ${who}`);
  // Whether a stranger can reach a shell on this PC is the single most
  // important fact about a given start, so it goes in the banner rather than
  // being inferred from the config file.
  // Dušan's resting state is approve-all, so the banner has to name the real
  // gate: WHO can reach the bot, and whether commands prompt.
  const gate = PER_COMMAND_APPROVAL
    ? 'per-command approval ON (TELEGRAM_REQUIRE_APPROVAL=1)'
    : 'approve-all by default — commands run without asking';
  console.log(`   Auth: ${ALLOWED_USER_IDS.length > 0
    ? `${ALLOWED_USER_IDS.length} allowed user id(s) · ${gate}`
    : '🔒 NO ALLOWLIST — answers no one; the first message gets its sender ID for pairing'}`
    + ` · /run ${ALLOW_RUN ? 'ON' : 'off'} · /cam ${ALLOW_CAM ? 'ON' : 'off'}`);
  console.log(`   Offset: ${offset}`);
  console.log(`   Long-polling Telegram (30s)…`);
  console.log('');


  // Load chat history from disk on startup — enables conversation continuity across restarts
  await initializeChatHistory();
  // Delete any webhook on startup — webhooks and getUpdates conflict (409)
  try {
    await apiPost('deleteWebhook', { drop_pending_updates: false });
    console.log(`[${ts()}]   Webhook cleared (polling mode)`);
  } catch (e: any) {
    console.error(`[${ts()}]   ⚠️ Webhook clear error: ${e.message}`);
  }

  // Clear old updates on first run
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
        limit: '1',
        timeout: '30', // long-poll up to 30s — reduces API calls
      });

      consecutiveErrors = 0;

      for (const update of updates) {
        // Advance the in-memory offset immediately so the long-poll moves on
        // (an approval tap must be fetchable while its handler waits). The
        // DURABLE offset is written by persistWatermark() below, which never
        // runs ahead of work still in flight.
        offset = update.update_id + 1;
        highestSeenUpdateId = Math.max(highestSeenUpdateId, update.update_id);

        if (!claimUpdateId(update.update_id)) {
          console.error(`[${ts()}] ⏭ Duplicate update ${update.update_id} — already handled, skipping.`);
          continue;
        }

        // Approval button taps (✅/❌) arrive as callback_query, not messages.
        const cb = update.callback_query;
        if (cb) {
          const cbAuthorized = isAuthorized(cb.from?.id);
          const data: string = cb.data ?? '';
          const m = data.match(/^(ok|no):(.+)$/);
          let note = 'Expired or already handled.';
          if (cbAuthorized && m) {
            const pending = pendingApprovals.get(m[2]);
            if (pending) {
              pendingApprovals.delete(m[2]);
              const approved = m[1] === 'ok';
              pending.resolve(approved);
              note = approved ? '✅ Approved' : '❌ Denied';
            }
          } else if (!cbAuthorized) {
            note = '🚫 Not authorized.';
          }
          // Acknowledge the tap (removes the spinner) and update the message.
          try { await apiPost('answerCallbackQuery', { callback_query_id: cb.id, text: note }); } catch { /* ignore */ }
          try {
            await apiPost('editMessageText', {
              chat_id: cb.message?.chat?.id,
              message_id: cb.message?.message_id,
              text: `${cb.message?.text ?? ''}\n\n${note}`,
            });
          } catch { /* ignore */ }
          persistWatermark();
          continue;
        }

        const msg = update.message;
        if (!msg) { persistWatermark(); continue; }

        const chatId = msg.chat.id;
        const from = msg.from?.first_name ?? msg.from?.username ?? 'unknown';

        // AUTH GATE — refuse anyone not on the allowlist. The bot controls the
        // PC, so this is the primary security boundary.
        if (!isAuthorized(msg.from?.id)) {
          console.error(`[${ts()}] 🚫 Unauthorized ${from} (id ${msg.from?.id}) — refused: ${(msg.text ?? '(non-text)').slice(0, 60)}`);
          try { await sendMessage(chatId, refusalFor(msg.from?.id)); } catch { /* ignore */ }
          persistWatermark();
          continue;
        }

        // Handle the message WITHOUT blocking the poll loop. A command may wait
        // on an approval tap (requestApproval), and that tap arrives as a later
        // update — if we awaited the handler here, the loop couldn't fetch it
        // (deadlock). So process each message as a detached task; the loop keeps
        // polling and can deliver the callback that unblocks it.
        //
        // Detached does NOT mean the message can be lost: the id is registered
        // as in-flight, and the durable offset watermark stays behind it until
        // the handler finishes, so a crash replays this update on restart.
        const inFlightId = update.update_id;
        inFlightUpdateIds.add(inFlightId);
        persistWatermark();
        void (async () => {
          try {
            let text: string = msg.text ?? '';
            let cameFromVoice = false;
            const voice = msg.voice || msg.audio;
            if (!text && voice?.file_id) {
              cameFromVoice = true;
              const audioPath = await downloadTelegramFile(voice.file_id);
              text = await transcribeFile(audioPath);
              try { fs.unlinkSync(audioPath); } catch {}
              console.log(`[${ts()}] 🎤 [${from}] (voice): ${text}`);
              if (text) await sendMessage(chatId, `🎤 “${text}”`);
            }
            if (!text) return;
            if (!cameFromVoice) console.log(`[${ts()}] 📩 [${from}]: ${text}`);

            const lower = text.toLowerCase().trim();
            const conversational = !lower.startsWith('/') && !isDirectShellText(lower);
            const response = await handleCommand(chatId, text, from);
            await sendMessage(chatId, response);
            // Voice note alongside the text, per the audio-reply policy:
            // voice-in always speaks back; 'auto' also speaks substantial
            // conversational replies (task summaries), never command output.
            if (shouldSendAudio({
              mode: AUDIO_MODE, cameFromVoice, conversational,
              length: response.length, minChars: AUDIO_MIN_CHARS,
            })) {
              const spoken = stripForSpeech(response);
              if (spoken) {
                let voiceSent = false;
                let voiceError = '';
                // Path 1: Groq playai-tts via curl — returns OGG natively (no
                // ffmpeg step needed). This is the tested, reliable path.
                const groqKey = getApiKey('GROQ_API_KEY', 'groq_api_key');
                if (groqKey) {
                  try {
                    const ogg = await textToSpeech(spoken, groqKey);
                    await sendVoiceMessage(TOKEN, chatId, ogg);
                    voiceSent = true;
                  } catch (e: any) {
                    voiceError = e?.message || String(e);
                    console.error(`[${ts()}] ⚠️ Groq TTS failed: ${voiceError}`);
                  }
                }
                // Path 2 (fallback): MiMo TTS → WAV → ffmpeg Opus.
                if (!voiceSent) {
                  try {
                    const wav = await synthesizeSpeech(spoken);
                    await sendVoice(chatId, wav);
                    voiceSent = true;
                  } catch (e: any) {
                    voiceError = voiceError || (e?.message || String(e));
                    console.error(`[${ts()}] ⚠️ MiMo TTS failed: ${voiceError}`);
                  }
                }
                if (!voiceSent) {
                  // Tell the user why there's no voice note instead of
                  // silently swallowing the failure.
                  console.error(`[${ts()}] ⚠️ Voice reply failed entirely: ${voiceError}`);
                }
              }
            }
            console.log(`[${ts()}] 📤 Replied to ${from}`);
          } catch (e: any) {
            console.error(`[${ts()}] ❌ Reply error: ${e.message}`);
            try { await sendMessage(chatId, `❌ Greška: ${e.message}`); } catch { /* give up */ }
          } finally {
            // Handled (or definitively failed) — let the durable offset move
            // past this update.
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
        // 409 Conflict: another poll is active — wait 5s for it to settle
        await new Promise(r => setTimeout(r, 5000));
      } else {
        // Backoff: 2s → 4s → 8s … capped at 30s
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
