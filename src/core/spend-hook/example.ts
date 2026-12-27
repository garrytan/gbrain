/**
 * GBrain's own example program for `spend.hook` (examples/spend-limits/) where move-caps.ts installed it: which copies
 * are as shipped, and which calls its limits cover. A copy the user changed is his program, and only it decides.
 */
import { createHash } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import program from '../../../examples/spend-limits/spend-limits.mjs' with { type: 'text' };
import { gbrainPath } from '../config.ts';
import { exampleProgramPath, type SpendHookSetting } from './setting.ts';

export const EXAMPLE_PROGRAM = program as unknown as string;
/** SHA-256 of the versions shipped before this one. */
const EARLIER = ['596808ca5bcf2ebfddc5db2631cba99b1fb1a29a3c17b79599ed2e0255164cbf'];
const isEarlier = (text: string) => EARLIER.includes(createHash('sha256').update(text).digest('hex'));

/** What it takes to tell whether a limit covers a call: fields of the hook's event. */
interface Asked { feature: string; kind: string; run: { job: string | null; limit_usd: number | null }; caller: { client: string | null } }
interface Limit { feature?: string | string[]; kind?: string; client?: string; job?: string }

/** Replaces an unchanged copy of an earlier version with this one. */
export function refreshExampleProgram(): void {
  const file = exampleProgramPath();
  try {
    if (!isEarlier(readFileSync(file, 'utf8'))) return;
    const fresh = `${file}.tmp-${process.pid}`;
    writeFileSync(fresh, EXAMPLE_PROGRAM, { mode: 0o600 });
    renameSync(fresh, file);
  } catch { /* silent-read-ok: no copy here, or a folder nobody can write; the earlier version goes on working */ }
}

/** Whether `setting` runs the example as GBrain shipped it. */
export function runsShippedExample(setting: SpendHookSetting): boolean {
  if (!('argv' in setting) || !setting.argv.includes(exampleProgramPath())) return false;
  try {
    const text = readFileSync(exampleProgramPath(), 'utf8');
    return text === EXAMPLE_PROGRAM || isEarlier(text);
  } catch { return false; } // silent-read-ok: a program nobody can read is reported by running it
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
