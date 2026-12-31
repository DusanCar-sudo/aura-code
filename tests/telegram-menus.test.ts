import { describe, it, expect } from 'vitest';
import {
  BOT_MENU_COMMANDS,
  buildMainMenuCard,
  buildAllCommandsCard,
  buildEffortMenuCard,
  buildComputerMenuCard,
  buildApprovalMenuCard,
  buildNewChatConfirmCard,
  createModelPickerState,
  renderProviderPickerCard,
  renderModelListCard,
  renderModelConfirmCard,
  formatShortModelLabel,
  PROVIDER_PAGE_SIZE,
  MODEL_PAGE_SIZE,
  type PickerModelItem,
} from '../src/tools/telegram-menus.js';

function allCallbacks(card: { reply_markup?: { inline_keyboard: Array<Array<{ callback_data: string }>> } }): string[] {
  return (card.reply_markup?.inline_keyboard ?? []).flat().map(b => b.callback_data);
}

describe('BOT_MENU_COMMANDS — Telegram setMyCommands compliance', () => {
  it('follows Telegram BotCommand rules (lowercase/underscore, <=32 chars, unique, descriptions <=256)', () => {
    expect(BOT_MENU_COMMANDS.length).toBeGreaterThanOrEqual(20);
    const seen = new Set<string>();
    for (const c of BOT_MENU_COMMANDS) {
      expect(c.command).toMatch(/^[a-z0-9_]{1,32}$/);
      expect(seen.has(c.command)).toBe(false);
      seen.add(c.command);
      expect(c.description.length).toBeGreaterThan(3);
      expect(c.description.length).toBeLessThanOrEqual(256);
    }
    expect(seen.has('menu')).toBe(true);
    expect(seen.has('model')).toBe(true);
    expect(seen.has('effort')).toBe(true);
    expect(seen.has('screen')).toBe(true);
    expect(seen.has('computer')).toBe(true);
    expect(seen.has('approve_all')).toBe(true);
    expect(seen.has('manual_approve')).toBe(true);
    expect(seen.has('help')).toBe(true);
  });
});

describe('Accessible tap menus (Main, Help, Effort, Computer, Approval, New Chat)', () => {
  it('builds a non-tech friendly Main Menu with short callbacks (<=64 bytes)', () => {
    const card = buildMainMenuCard({
      botName: '@AuraGazelle_bot',
      currentModel: 'openrouter/nvidia/nemotron-3-ultra-550b-a55b:free',
      effort: 'low',
      computerOn: true,
      autoApproveOn: true,
      runningCount: 1,
    });
    expect(card.text).toContain('Aura Control Menu');
    expect(card.text).toContain('Desktop Control: ON');
    const cbs = allCallbacks(card);
    expect(cbs).toContain('menu:model');
    expect(cbs).toContain('menu:effort');
    expect(cbs).toContain('menu:screen');
    expect(cbs).toContain('menu:computer');
    expect(cbs).toContain('menu:stop');
    expect(cbs).toContain('menu:help');
    for (const cb of cbs) expect(Buffer.byteLength(cb, 'utf8')).toBeLessThanOrEqual(64);
  });

  it('lists all slash commands in /help with a button to open the Easy Menu', () => {
    const card = buildAllCommandsCard({ allowRun: true, allowCam: true, computerOn: true });
    for (const cmd of ['/menu', '/model', '/effort', '/screen', '/computer', '/cam', '/run', '/approve_all', '/manual_approve', '/stop', '/new']) {
      expect(card.text).toContain(cmd);
    }
    expect(allCallbacks(card)).toContain('menu:home');
    expect(allCallbacks(card)).toContain('menu:model');
  });

  it('marks the active speed option in the Effort menu', () => {
    const card = buildEffortMenuCard('low', 'deepseek/deepseek-v4-flash');
    const labels = card.reply_markup!.inline_keyboard.flat().map(b => b.text);
    expect(labels.some(l => l.startsWith('✓ 🚀 Fast'))).toBe(true);
    expect(allCallbacks(card)).toEqual(expect.arrayContaining(['eff:none', 'eff:low', 'eff:medium', 'eff:high', 'eff:default']));
  });

  it('renders Desktop Control, Approval Mode, and New Chat confirmation buttons cleanly', () => {
    const comp = buildComputerMenuCard({ enabled: true, sessionLive: false, pinned: false });
    expect(allCallbacks(comp)).toEqual(expect.arrayContaining(['menu:screen', 'comp:on', 'comp:off', 'menu:home']));

    const appr = buildApprovalMenuCard(true);
    expect(allCallbacks(appr)).toEqual(expect.arrayContaining(['appr:auto', 'appr:manual', 'menu:home']));

    const nw = buildNewChatConfirmCard(14);
    expect(nw.text).toContain('14 messages');
    expect(allCallbacks(nw)).toEqual(['new:confirm', 'menu:home']);
  });
});

describe('3-step interactive Model Picker (Provider -> Model -> Approve & Switch)', () => {
  const sampleModels: PickerModelItem[] = [
    ...Array.from({ length: MODEL_PAGE_SIZE + 3 }, (_, i) => ({
      id: `openrouter/vendor/very-long-model-name-edition-v${i + 1}:free`,
      provider: 'OpenRouter',
      speed: i % 2 === 0 ? 'fast · free' : 'paid',
    })),
    ...Array.from({ length: PROVIDER_PAGE_SIZE + 1 }, (_, i) => ({
      id: `prov${i}/model-a`,
      provider: `Provider${i}`,
      speed: 'fast',
    })),
    { id: 'google/gemini-2.5-flash', provider: 'Google', speed: 'fast · free' },
  ];

  it('walks Provider -> Model -> Approve confirmation with pagination and compact callback_data', () => {
    const state = createModelPickerState(
      sampleModels,
      'openrouter/vendor/very-long-model-name-edition-v1:free',
      ['Google', 'OpenRouter'],
    );

    // Preferred providers come first
    expect(state.providers[0].name).toBe('Google');
    expect(state.providers[1].name).toBe('OpenRouter');
    expect(state.providers[1].isCurrent).toBe(true);

    // Step 1: paginated provider grid
    const step1 = renderProviderPickerCard(state);
    expect(step1.text).toContain('Step 1 of 3');
    const cbs1 = allCallbacks(step1);
    expect(cbs1).toContain('mp:0');
    expect(cbs1).toContain('mp:1');
    expect(cbs1).toContain('mpv:1'); // Next page button since > PROVIDER_PAGE_SIZE providers
    for (const cb of cbs1) expect(Buffer.byteLength(cb, 'utf8')).toBeLessThanOrEqual(64);

    // Step 2: select OpenRouter (index 1) -> paginated model list, free models first
    state.selectedProviderIdx = 1;
    const step2 = renderModelListCard(state);
    expect(step2.text).toContain('Step 2 of 3');
    expect(step2.text).toContain('OpenRouter');
    const cbs2 = allCallbacks(step2);
    expect(cbs2).toContain('mm:0');
    expect(cbs2).toContain('mg:1'); // Next page button since > MODEL_PAGE_SIZE models
    expect(cbs2).toContain('mb');
    for (const cb of cbs2) expect(Buffer.byteLength(cb, 'utf8')).toBeLessThanOrEqual(64);

    // Step 3: select model 0 -> explicit Approve & Switch confirmation card!
    state.pendingModelIdx = 0;
    const step3 = renderModelConfirmCard(state);
    expect(step3.text).toContain('Step 3 of 3');
    expect(step3.text).toContain(state.providers[1].models[0].id);
    const cbs3 = allCallbacks(step3);
    expect(cbs3).toContain('mc:0');
    expect(cbs3).toContain('mb');
    expect(cbs3).toContain('mx');
    expect(step3.reply_markup!.inline_keyboard[0][0].text).toContain('Approve');
  });

  it('shortens long model IDs while preserving the distinguishing version tail', () => {
    const short = formatShortModelLabel('openrouter/nvidia/nemotron-3-ultra-550b-a55b:free', 26);
    expect(short.length).toBeLessThanOrEqual(26);
    expect(short).toContain('…');
    expect(short).toContain(':free');
  });
});
