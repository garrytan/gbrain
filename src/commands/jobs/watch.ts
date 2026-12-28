/** `gbrain jobs watch` (dispatched by runJobs in src/commands/jobs.ts). */
import { hasFlag, MAX_TIMER_MS, parseStrictPositiveInt, type JobsCommandContext } from './shared.ts';
import { exitCliError, usageError } from '../../cli/cli-error.ts';

export const MIN_WATCH_REFRESH_MS = 100;
export const MAX_WATCH_REFRESH_MS = MAX_TIMER_MS;

/** `--refresh-ms <n>` or `--refresh-ms=<n>` (#7624); 1000 when absent. Rejects NaN, <=0, <100, non-integers, suffixes, and missing values. */
export function parseRefreshMs(args: string[]): number {
  let seen = false;
  let value = 1000;
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    let raw: string | undefined;
    if (token.startsWith('--refresh-ms=')) {
      seen = true;
      raw = token.slice('--refresh-ms='.length);
    } else if (token === '--refresh-ms') {
      seen = true;
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        raw = next;
        i++;
      } else {
        raw = undefined;
      }
    } else {
      continue;
    }
    const parsed = parseStrictPositiveInt(raw);
    if (parsed === null || parsed < MIN_WATCH_REFRESH_MS || parsed > MAX_WATCH_REFRESH_MS) {
      throw usageError(
        raw === undefined || raw === ''
          ? `--refresh-ms requires an integer >= ${MIN_WATCH_REFRESH_MS} (ms).`
          : `--refresh-ms must be an integer from ${MIN_WATCH_REFRESH_MS} to ${MAX_WATCH_REFRESH_MS} (ms), got "${raw}".`,
        `Pass an integer >= ${MIN_WATCH_REFRESH_MS}, e.g. --refresh-ms 1000.`,
      );
    }
    value = parsed;
  }
  return seen ? value : 1000;
}

export async function runJobsWatch({ args, engine, queue }: JobsCommandContext): Promise<void> {
  // v0.41 D2 — live dashboard; v0.42.11.0 (#1784) decoupled output from TTY.
  // Flags: --json (FORMAT, human default), --follow (LOOP, default=isTTY so
  // non-TTY one-shots), --refresh-ms N (or =N). Non-TTY no-flag → one human snapshot.
  const json = hasFlag(args, '--json');
  let refreshMs: number;
  try {
    refreshMs = parseRefreshMs(args);
  } catch (e) {
    exitCliError(e, 'jobs', { json });
  }
  try { await queue.ensureSchema(); }
  catch (e) { console.error(e instanceof Error ? e.message : String(e)); process.exit(1); }
  const { runWatch } = await import('../jobs-watch.ts');
  const follow = hasFlag(args, '--follow') ? true : undefined; // undefined → default to isTTY
  await runWatch(engine, { refreshMs, json, follow });
}
