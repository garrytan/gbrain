/**
 * Strict `--health-interval <ms>` flag parser shared by `jobs supervisor` and
 * `jobs work`. Kept separate from `jobs/shared.ts` so transitive importers of
 * `shared.ts` (such as `doctor`) do not inherit `--health-interval` in the CLI
 * flag registry.
 */
import { MAX_TIMER_MS, parseFlag, parseStrictNonNegativeInt } from './shared.ts';

export type HealthIntervalParseResult =
  | { ok: true; value: number }
  | { ok: false; kind: 'invalid'; raw: string }
  | { ok: false; kind: 'too_low'; raw: string; parsed: number };

/** Parse `--health-interval <ms>` strictly (0 disables, 1..999 rejected as unit confusion, default 60_000). */
export function parseHealthIntervalFlag(args: string[]): HealthIntervalParseResult {
  if (!args.includes('--health-interval')) return { ok: true, value: 60_000 };
  const raw = parseFlag(args, '--health-interval');
  const parsed = parseStrictNonNegativeInt(raw);
  if (parsed === null || parsed > MAX_TIMER_MS) {
    return { ok: false, kind: 'invalid', raw: raw ?? '' };
  }
  if (parsed > 0 && parsed < 1000) {
    return { ok: false, kind: 'too_low', raw: raw!, parsed };
  }
  return { ok: true, value: parsed };
}
