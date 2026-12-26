import chalk from 'chalk';
import { FAINT_HEX } from './diamond.js';

export function printUsageFooter(
  _display: unknown,
  usage: { inputTokens: number; outputTokens: number },
  costUsd: number,
): void {
  const total = usage.inputTokens + usage.outputTokens;
  console.log(
    chalk.hex(FAINT_HEX)(
      `  ↳ ${total.toLocaleString()} tokens (${usage.inputTokens.toLocaleString()} in / ${usage.outputTokens.toLocaleString()} out) · est. $${costUsd.toFixed(4)}`,
    ),
  );
}

/**
 * Read a task summary aloud (the "Aura talks back" half of the voice loop).
 * Best-effort: strips code/markdown, caps length so a long report doesn't
 * monologue, and never throws into the caller (a TTS/network failure must
 * not break a successful task).
 */
export async function speakSummary(text: string): Promise<void> {
  if (!text || !text.trim()) return;
  const spoken = text
    .replace(/```[\s\S]*?```/g, ' (code omitted) ')
    .replace(/`[^`]*`/g, '')
    .replace(/[#*_>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 600);
  if (!spoken) return;
  try {
    const { speakText } = await import('../tools/dictate.js');
    await speakText(spoken);
  } catch {
    /* speech is best-effort — never break the task on TTS failure */
  }
}
