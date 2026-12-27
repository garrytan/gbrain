/**
 * GBrain's own example program for `spend.hook` (examples/spend-limits/) where move-caps.ts installed it: which copies
 * are as shipped, and which calls its limits cover. A copy the user changed is his program, and only it decides.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { gbrainPath } from '../config.ts';
import { exampleProgramPath, type SpendHookSetting } from './setting.ts';

/** SHA-256 of every version of the program GBrain shipped, the current one last. Add a line whenever it changes. */
export const SHIPPED_EXAMPLES: readonly string[] = [
  '596808ca5bcf2ebfddc5db2631cba99b1fb1a29a3c17b79599ed2e0255164cbf',
  '037380c22139b828335872bfbffffbb676f0947e6a1c61d2ba11afa0e4a1b0f9',
];
export const isShippedExample = (text: string): boolean => SHIPPED_EXAMPLES.includes(createHash('sha256').update(text).digest('hex'));

/** What it takes to tell whether a limit covers a call: fields of the hook's event. */
interface Asked { feature: string; kind: string; run: { job: string | null; limit_usd: number | null }; caller: { client: string | null } }
interface Limit { feature?: string | string[]; kind?: string; client?: string; job?: string }

/** Whether `setting` runs the example as GBrain shipped it, by itself or with Bun or GBrain. Any other program that is given its path is the user's own. */
export function runsShippedExample(setting: SpendHookSetting): boolean {
  if (!('argv' in setting) || setting.argv.at(-1) !== exampleProgramPath() || setting.argv.length > 2) return false;
  const [runner] = setting.argv;
  if (setting.argv.length === 2 && runner !== process.execPath && !/^(?:bun|gbrain)(?:\.exe)?$/i.test(basename(runner!))) return false;
  try { return isShippedExample(readFileSync(exampleProgramPath(), 'utf8')); } catch { return false; } // silent-read-ok: a program nobody can read is reported by running it
}

/** Whether one of the limits in spend-limits.json covers the call, by the rules of the program's `applies`. A file nobody can read may cover it. */
export function exampleLimitsCover(event: Asked): boolean {
  if (event.run.limit_usd !== null) return true;
  try {
    const { limits } = JSON.parse(readFileSync(gbrainPath('spend-limits.json'), 'utf8')) as { limits: Limit[] };
    return limits.some(limit => (limit.feature === undefined || [limit.feature].flat().includes(event.feature))
      && (!limit.kind || limit.kind === event.kind) && (!limit.job || limit.job === event.run.job)
      && (!limit.client || (limit.client === '*' ? event.caller.client !== null : limit.client === event.caller.client)));
  } catch { return true; } // silent-read-ok: the program says what is wrong with the file
}
