import { scanText } from '../secret-scan.ts';
import { invalid } from './errors.ts';

/** A key typed as part of a command: any letter case, and also inside a longer path. */
export const looksLikeKey = (word: string): boolean => /AGE-SECRET-KEY-|-----(?:BEGIN|END) [A-Z0-9 ]*PRIVATE KEY/i.test(word) || scanText(word).length > 0;

/**
 * Refuses the whole command before anything is opened, made or recorded. A path or a name would take a key as readily as
 * any other text, and then keep it as a file name.
 */
export function refuseTypedKeys(words: readonly string[]): void {
  const at = words.findIndex(looksLikeKey);
  if (at < 0) return;
  const option = [words[at]!, words[at - 1] ?? ''].map(word => /^--[a-z][a-z0-9-]*(?==|$)/.exec(word)?.[0]).find(Boolean);
  throw invalid(`${option ? `The value of ${option}` : 'An argument'} looks like a key or another secret, so nothing was done. It is now in your shell history: treat it as exposed.`, {
    reason: 'looks_like_a_key', next: 'Give keys and secrets only in a private file or through standard input, and replace the one that was typed.', detail: { field: option?.slice(2) ?? 'argument' },
  });
}
