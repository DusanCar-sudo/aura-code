/**
 * Accessible, tap-first Telegram inline menus and native slash-command registry.
 *
 * Designed so non-technical users can drive Aura entirely by tapping buttons
 * (Hermes-style provider -> model -> Confirm/Approve flow, speed/effort picker,
 * desktop control toggles, approval mode toggle, and main control menu), while
 * still exposing every slash command cleanly in Telegram's native `/` menu via
 * `setMyCommands`.
 *
 * Kept separate from telegram-bot.ts (which starts live polling on import) so
 * every menu builder, label formatter, pagination boundary, and callback router
 * can be unit-tested deterministically.
 */

export interface InlineButton {
  text: string;
  callback_data: string;
}

export interface InlineKeyboardMarkup {
  inline_keyboard: InlineButton[][];
}

export interface TelegramMenuCard {
  text: string;
  reply_markup?: InlineKeyboardMarkup;
}

export interface TelegramBotCommand {
  command: string;
  description: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Native Telegram `/` command menu (registered via setMyCommands on startup)
// ─────────────────────────────────────────────────────────────────────────────
// Telegram rule: command names must be 1–32 chars of lowercase a-z, 0-9, `_`
// only (no hyphens!). Descriptions max 256 chars.

export const BOT_MENU_COMMANDS: TelegramBotCommand[] = [
  { command: 'menu',           description: 'Open easy button menu (models, speed, PC, help)' },
  { command: 'model',          description: 'Choose AI model with tap buttons' },
  { command: 'effort',         description: 'Choose reply speed / thinking depth' },
  { command: 'screen',         description: 'Take a screenshot of your PC screen' },
  { command: 'computer',       description: 'Turn desktop screen & mouse control on/off' },
  { command: 'cam',            description: 'Take a webcam photo' },
  { command: 'status',         description: 'Check active tasks and current settings' },
  { command: 'stop',           description: 'Stop the currently running task' },
  { command: 'new',            description: 'Start a fresh conversation' },
  { command: 'approve_all',    description: 'Run PC actions automatically without asking' },
  { command: 'manual_approve', description: 'Ask for approval before PC changes' },
  { command: 'history',        description: 'View recent conversation messages' },
  { command: 'memory',         description: 'View saved Aura memory' },
  { command: 'ls',             description: 'Browse a folder on your PC' },
  { command: 'read',           description: 'Read a file or PDF from your PC' },
  { command: 'find',           description: 'Find files by name on your PC' },
  { command: 'search',         description: 'Search text inside files on your PC' },
  { command: 'sendfile',       description: 'Send a file from your PC to Telegram' },
  { command: 'run',            description: 'Run a shell command on your PC' },
  { command: 'git',            description: 'Check git status' },
  { command: 'tools',          description: 'See everything Aura can do on your PC' },
  { command: 'ping',           description: 'Quick connection check' },
  { command: 'help',           description: 'List all slash commands and tips' },
];

// ─────────────────────────────────────────────────────────────────────────────
// Main menu & help text
// ─────────────────────────────────────────────────────────────────────────────

export interface MainMenuSnapshot {
  botName: string;
  currentModel: string;
  effort: string;
  computerOn: boolean;
  autoApproveOn: boolean;
  runningCount: number;
}

export function formatShortModelLabel(modelId: string, maxLen = 36): string {
  const clean = (modelId || '').trim();
  if (!clean) return '(unknown)';
  const tail = clean.includes('/') ? clean.split('/').slice(-1)[0] : clean;
  if (tail.length <= maxLen) return tail;
  const head = Math.max(Math.floor(maxLen / 3), 6);
  return `${tail.slice(0, head)}…${tail.slice(-(maxLen - head - 1))}`;
}

export function buildMainMenuCard(s: MainMenuSnapshot): TelegramMenuCard {
  const speedLabel = friendlyEffortName(s.effort);
  const text = [
    `💎 Aura Control Menu`,
    ``,
    `🤖 AI Model: ${formatShortModelLabel(s.currentModel, 40)}`,
    `⚡ Speed: ${speedLabel}`,
    `🖥️ Desktop Control: ${s.computerOn ? 'ON' : 'OFF'}`,
    `🔓 Approvals: ${s.autoApproveOn ? 'Auto (no popups)' : 'Ask before changes'}`,
    ...(s.runningCount > 0 ? [`🏃 Running tasks: ${s.runningCount}`] : []),
    ``,
    `Tap a button below — or just send any message, voice note, or photo.`,
  ].join('\n');

  const rows: InlineButton[][] = [
    [
      { text: '🤖 Choose AI Model', callback_data: 'menu:model' },
      { text: '⚡ Reply Speed', callback_data: 'menu:effort' },
    ],
    [
      { text: '🖥️ Screenshot PC', callback_data: 'menu:screen' },
      { text: `🎛️ Desktop: ${s.computerOn ? 'ON' : 'OFF'}`, callback_data: 'menu:computer' },
    ],
    [
      { text: '📷 Webcam Photo', callback_data: 'menu:cam' },
      { text: `🔒 Approvals`, callback_data: 'menu:approval' },
    ],
    [
      { text: '📊 Status', callback_data: 'menu:status' },
      { text: '🆕 New Chat', callback_data: 'menu:new' },
    ],
    [
      ...(s.runningCount > 0 ? [{ text: '⏹ Stop Task', callback_data: 'menu:stop' }] : []),
      { text: '📖 All Commands', callback_data: 'menu:help' },
      { text: '✖ Close', callback_data: 'menu:close' },
    ],
  ];

  return { text, reply_markup: { inline_keyboard: rows } };
}

export function buildAllCommandsCard(opts: {
  allowRun: boolean;
  allowCam: boolean;
  computerOn: boolean;
}): TelegramMenuCard {
  const text = [
    `💎 Aura — All Commands`,
    ``,
    `🎛️ Easy Menus & Settings:`,
    `/menu — Open interactive tap-button menu`,
    `/model — Pick AI model with buttons (or /model <id>)`,
    `/models — Same as /model (/models all for full text list)`,
    `/effort — Pick reply speed with buttons`,
    `/status — Active tasks, model, and bot health`,
    `/stop — Stop the currently running task`,
    `/new (or /clear) — Start a fresh conversation`,
    ``,
    `🖥️ Desktop & Camera:`,
    `/screen — Take a screenshot of your PC screen`,
    `/computer — Desktop control menu (${opts.computerOn ? 'ON' : 'off'})`,
    opts.allowCam ? `/cam — Capture and send a webcam photo` : `/cam — off (set allow_cam: true)`,
    ``,
    `💻 Files & PC Control:`,
    `/ls <folder> — List files in a folder`,
    `/read <file> — Read a text file or PDF`,
    `/find <name> — Find files by name`,
    `/search <text> — Search text inside files`,
    `/sendfile <path> — Send a PC file to Telegram`,
    opts.allowRun ? `/run <cmd> — Run a terminal command` : `/run — off (set allow_run: true)`,
    `/git — Git status`,
    `/pwd · /home — Working & home folders`,
    ``,
    `🔒 Permissions & Info:`,
    `/approve_all — Auto-approve PC actions (default)`,
    `/manual_approve — Ask with Approve/Deny buttons before changes`,
    `/tools — List built-in AI tools`,
    `/history — Recent messages`,
    `/memory — Saved memory`,
    `/time · /ping · /whoami · /help`,
    ``,
    `💡 Tip: You don't need to memorize commands — tap the button below or use Telegram's "/" menu.`,
  ].join('\n');

  return {
    text,
    reply_markup: {
      inline_keyboard: [[
        { text: '🎛️ Open Easy Menu', callback_data: 'menu:home' },
        { text: '🤖 Choose Model', callback_data: 'menu:model' },
      ]],
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Effort / Reply Speed picker
// ─────────────────────────────────────────────────────────────────────────────

export const EFFORT_CHOICES: ReadonlyArray<{ id: string; label: string; summary: string }> = [
  { id: 'none',    label: '⚡ Instant',         summary: 'Fastest replies, minimal thinking' },
  { id: 'low',     label: '🚀 Fast (default)',  summary: 'Quick replies with light reasoning' },
  { id: 'medium',  label: '⚖️ Balanced',        summary: 'Good balance of speed and depth' },
  { id: 'high',    label: '🧠 Deep Thinking',   summary: 'Slower, thorough reasoning for hard tasks' },
  { id: 'default', label: '🔄 Model Default',   summary: 'Use the provider\'s built-in setting' },
];

export function friendlyEffortName(effort: string | undefined): string {
  const key = (effort ?? 'default').toLowerCase();
  const match = EFFORT_CHOICES.find(c => c.id === key);
  return match ? match.label : key;
}

export function buildEffortMenuCard(currentEffort: string | undefined, currentModel: string): TelegramMenuCard {
  const active = (currentEffort ?? 'default').toLowerCase();
  const text = [
    `⚡ Reply Speed & Thinking Depth`,
    ``,
    `Current model: ${formatShortModelLabel(currentModel, 40)}`,
    `Current speed: ${friendlyEffortName(active)}`,
    ``,
    `Choose how fast you want Aura to reply:`,
  ].join('\n');

  const rows: InlineButton[][] = EFFORT_CHOICES.map((c) => [{
    text: `${c.id === active ? '✓ ' : ''}${c.label} — ${c.summary}`,
    callback_data: `eff:${c.id}`,
  }]);
  rows.push([
    { text: '« Main Menu', callback_data: 'menu:home' },
    { text: '✖ Close', callback_data: 'menu:close' },
  ]);

  return { text, reply_markup: { inline_keyboard: rows } };
}

// ─────────────────────────────────────────────────────────────────────────────
// Desktop Control & Approval Mode & New Chat confirm menus
// ─────────────────────────────────────────────────────────────────────────────

export function buildComputerMenuCard(opts: {
  enabled: boolean;
  sessionLive: boolean;
  pinned: boolean;
  lastCaptureLabel?: string;
}): TelegramMenuCard {
  const text = [
    `🖥️ Desktop Screen & Mouse Control`,
    ``,
    `Status: ${opts.enabled ? '✅ ON' : '⭕ OFF'}`,
    `Mode: ${opts.pinned ? 'Always active in this chat' : 'Auto-activates when you ask about the screen'}`,
    `Live session: ${opts.sessionLive ? 'connected' : 'standby'}`,
    ...(opts.lastCaptureLabel ? [`Last screen: ${opts.lastCaptureLabel}`] : []),
    ``,
    `Tap a button below:`,
  ].join('\n');

  const rows: InlineButton[][] = [
    [{ text: '📸 Take Screenshot Now', callback_data: 'menu:screen' }],
    [
      { text: `${opts.enabled ? '✓ ' : ''}✅ Turn ON`, callback_data: 'comp:on' },
      { text: `${!opts.enabled ? '✓ ' : ''}🛑 Turn OFF`, callback_data: 'comp:off' },
    ],
    [
      { text: '« Main Menu', callback_data: 'menu:home' },
      { text: '✖ Close', callback_data: 'menu:close' },
    ],
  ];

  return { text, reply_markup: { inline_keyboard: rows } };
}

export function buildApprovalMenuCard(autoApproveOn: boolean): TelegramMenuCard {
  const text = [
    `🔒 PC Action Approvals`,
    ``,
    `Current mode: ${autoApproveOn ? '⚡ Auto-Approve ON (fast, no popups)' : '🔒 Ask Before Changes (Approve/Deny buttons)'}`,
    ``,
    `Catastrophic commands (like wiping the disk) are always blocked either way.`,
  ].join('\n');

  const rows: InlineButton[][] = [
    [{ text: `${autoApproveOn ? '✓ ' : ''}⚡ Auto-Approve (Fast)`, callback_data: 'appr:auto' }],
    [{ text: `${!autoApproveOn ? '✓ ' : ''}🔒 Ask Before Changes (Safe)`, callback_data: 'appr:manual' }],
    [
      { text: '« Main Menu', callback_data: 'menu:home' },
      { text: '✖ Close', callback_data: 'menu:close' },
    ],
  ];

  return { text, reply_markup: { inline_keyboard: rows } };
}

export function buildNewChatConfirmCard(historyLength: number): TelegramMenuCard {
  const text = [
    `🆕 Start a Fresh Conversation?`,
    ``,
    `This will clear ${historyLength} message${historyLength === 1 ? '' : 's'} of chat history and start clean.`,
  ].join('\n');

  return {
    text,
    reply_markup: {
      inline_keyboard: [
        [
          { text: '✅ Yes, Start Fresh', callback_data: 'new:confirm' },
          { text: '❌ Cancel', callback_data: 'menu:home' },
        ],
      ],
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Interactive Model Picker (Provider -> Model -> Approve/Confirm button!)
// ─────────────────────────────────────────────────────────────────────────────

export interface PickerModelItem {
  id: string;
  provider: string;
  speed: string;
  description?: string;
}

export interface PickerProviderGroup {
  name: string;
  models: PickerModelItem[];
  isCurrent: boolean;
}

export interface ModelPickerState {
  currentModel: string;
  providers: PickerProviderGroup[];
  providerPage: number;
  selectedProviderIdx?: number;
  modelPage: number;
  pendingModelIdx?: number;
  createdAt: number;
}

export const PROVIDER_PAGE_SIZE = 8;
export const MODEL_PAGE_SIZE = 7;

/** Group configured models by provider, placing curated providers first and
 *  free/fast models at the top of each provider's list. */
export function buildProviderGroups(
  models: readonly PickerModelItem[],
  currentModel: string,
  preferredOrder: readonly string[],
): PickerProviderGroup[] {
  const byProvider = new Map<string, PickerModelItem[]>();
  for (const m of models) {
    let list = byProvider.get(m.provider);
    if (!list) { list = []; byProvider.set(m.provider, list); }
    list.push(m);
  }

  const orderedNames = [
    ...preferredOrder.filter(p => byProvider.has(p)),
    ...[...byProvider.keys()].filter(p => !preferredOrder.includes(p)).sort(),
  ];

  return orderedNames.map((name) => {
    const list = byProvider.get(name)!;
    const sorted = [
      ...list.filter(m => /free/i.test(m.speed)),
      ...list.filter(m => !/free/i.test(m.speed)),
    ];
    return {
      name,
      models: sorted,
      isCurrent: sorted.some(m => m.id === currentModel),
    };
  });
}

export function createModelPickerState(
  models: readonly PickerModelItem[],
  currentModel: string,
  preferredOrder: readonly string[],
): ModelPickerState {
  return {
    currentModel,
    providers: buildProviderGroups(models, currentModel, preferredOrder),
    providerPage: 0,
    modelPage: 0,
    createdAt: Date.now(),
  };
}

function modelBadge(m: PickerModelItem): string {
  if (/free/i.test(m.speed)) return '🆓';
  if (/opus|claude-sonnet-4-5|gpt-4|pro|ultra/i.test(m.id)) return '💎';
  if (/fast|flash|mini|haiku|lightning/i.test(m.speed + ' ' + m.id)) return '⚡';
  return '🤖';
}

function isPremiumModel(m: PickerModelItem): boolean {
  return !/free/i.test(m.speed) && /opus|claude-sonnet-4-5|gpt-4|o1|o3|pro/i.test(m.id);
}

function navRow(page: number, totalPages: number, prefix: string): InlineButton[] {
  const row: InlineButton[] = [];
  if (page > 0) row.push({ text: '◀ Prev', callback_data: `${prefix}:${page - 1}` });
  row.push({ text: `${page + 1} / ${totalPages}`, callback_data: 'mx:noop' });
  if (page < totalPages - 1) row.push({ text: 'Next ▶', callback_data: `${prefix}:${page + 1}` });
  return row;
}

/** Step 1: Provider selection grid (2 columns, paginated). */
export function renderProviderPickerCard(state: ModelPickerState): TelegramMenuCard {
  const totalPages = Math.max(1, Math.ceil(state.providers.length / PROVIDER_PAGE_SIZE));
  const page = Math.min(Math.max(0, state.providerPage), totalPages - 1);
  state.providerPage = page;
  const start = page * PROVIDER_PAGE_SIZE;
  const slice = state.providers.slice(start, start + PROVIDER_PAGE_SIZE);

  const buttons: InlineButton[] = slice.map((p, i) => {
    const idx = start + i;
    const prefix = p.isCurrent ? '✓ ' : '';
    return {
      text: `${prefix}${p.name} (${p.models.length})`,
      callback_data: `mp:${idx}`,
    };
  });

  const rows: InlineButton[][] = [];
  for (let i = 0; i < buttons.length; i += 2) {
    rows.push(buttons.slice(i, i + 2));
  }
  if (totalPages > 1) rows.push(navRow(page, totalPages, 'mpv'));
  rows.push([
    { text: '« Main Menu', callback_data: 'menu:home' },
    { text: '✖ Cancel', callback_data: 'mx' },
  ]);

  const totalModels = state.providers.reduce((sum, p) => sum + p.models.length, 0);
  const text = [
    `🤖 Choose AI Model — Step 1 of 3`,
    ``,
    `Current: ${formatShortModelLabel(state.currentModel, 42)}`,
    `Available: ${state.providers.length} providers (${totalModels} models ready)`,
    ``,
    `Tap a provider below:`,
  ].join('\n');

  return { text, reply_markup: { inline_keyboard: rows } };
}

/** Step 2: Model selection list for the chosen provider (1 column, paginated). */
export function renderModelListCard(state: ModelPickerState): TelegramMenuCard {
  const pIdx = state.selectedProviderIdx ?? 0;
  const provider = state.providers[pIdx];
  if (!provider) return renderProviderPickerCard(state);

  const totalPages = Math.max(1, Math.ceil(provider.models.length / MODEL_PAGE_SIZE));
  const page = Math.min(Math.max(0, state.modelPage), totalPages - 1);
  state.modelPage = page;
  const start = page * MODEL_PAGE_SIZE;
  const slice = provider.models.slice(start, start + MODEL_PAGE_SIZE);

  const rows: InlineButton[][] = slice.map((m, i) => {
    const idx = start + i;
    const active = m.id === state.currentModel ? '✓ ' : '';
    const badge = modelBadge(m);
    const label = formatShortModelLabel(m.id, 34);
    const speedTag = /free/i.test(m.speed) ? ' · free' : '';
    return [{
      text: `${active}${badge} ${label}${speedTag}`,
      callback_data: `mm:${idx}`,
    }];
  });

  if (totalPages > 1) rows.push(navRow(page, totalPages, 'mg'));
  rows.push([
    { text: '« Providers', callback_data: 'mb' },
    { text: '✖ Cancel', callback_data: 'mx' },
  ]);

  const text = [
    `🤖 ${provider.name} — Step 2 of 3`,
    ``,
    `Current: ${formatShortModelLabel(state.currentModel, 42)}`,
    `🆓 = free · ⚡ = fast · 💎 = premium`,
    ``,
    `Tap a model to preview & approve:`,
  ].join('\n');

  return { text, reply_markup: { inline_keyboard: rows } };
}

/** Step 3: Model confirmation card with explicit Approve / Back / Cancel buttons. */
export function renderModelConfirmCard(state: ModelPickerState): TelegramMenuCard {
  const provider = state.providers[state.selectedProviderIdx ?? -1];
  const model = provider?.models[state.pendingModelIdx ?? -1];
  if (!provider || !model) return renderProviderPickerCard(state);

  const premium = isPremiumModel(model);
  const alreadyActive = model.id === state.currentModel;
  const tierLine = /free/i.test(model.speed)
    ? `Tier: 🆓 Free (${model.speed})`
    : premium
      ? `Tier: ⚠️ Paid / Premium (${model.speed})`
      : `Tier: ${modelBadge(model)} Standard (${model.speed})`;

  const text = [
    `✅ Confirm AI Model Switch — Step 3 of 3`,
    ``,
    `Provider: ${provider.name}`,
    `Model: ${model.id}`,
    tierLine,
    ...(model.description ? [`About: ${model.description}`] : []),
    ...(alreadyActive ? [``, `ℹ️ This model is already active.`] : []),
    ``,
    `Tap Approve to switch this chat to this model:`,
  ].join('\n');

  const rows: InlineButton[][] = [
    [
      { text: '✅ Approve & Switch', callback_data: `mc:${state.pendingModelIdx}` },
    ],
    [
      { text: '« Back to Models', callback_data: 'mb' },
      { text: '✖ Cancel', callback_data: 'mx' },
    ],
  ];

  return { text, reply_markup: { inline_keyboard: rows } };
}
