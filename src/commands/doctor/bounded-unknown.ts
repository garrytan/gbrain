/**
 * #7145: a check that stopped at one of its own bounds (a file-walk limit, a
 * row cap, a scan timeout) did not see everything, so its health is unknown:
 * never clear, and never a known problem. Same shape as the runner's budget
 * unknowns in ./budget.ts (`status: 'warn'`, `details.health: 'unknown'`,
 * `details.exact: false`), with `reason: 'bound'` and `bound` naming which
 * bound stopped it; each check keeps its own limit fields beside it.
 */
export function boundUnknownDetails(bound: string): { health: 'unknown'; reason: 'bound'; bound: string; exact: false } {
  return { health: 'unknown', reason: 'bound', bound, exact: false };
}

const STOPPED_EARLY: ReadonlyArray<readonly [string, boolean]> = [
  ['capped', true],
  ['partial', true],
  ['complete', false],
];

interface BoundedCheckShape {
  status: 'ok' | 'warn' | 'fail';
  message: string;
  details?: Record<string, unknown>;
  severity?: 'info';
  readiness_state?: string;
  fix?: unknown;
}

/**
 * Report-time enforcement of #7145: any check returning `ok` while its top-level
 * details record an early stop (`capped: true`, `partial: true`, or
 * `complete: false`) did not inspect the full scope, so it is reported `warn`
 * with `boundUnknownDetails` and without ok-state `severity`, `readiness_state`,
 * or `fix`.
 */
export function boundedOkAsUnknown<T extends BoundedCheckShape>(check: T): T {
  if (check.status !== 'ok' || !check.details) return check;
  const stopped = STOPPED_EARLY.find(([key, value]) => check.details![key] === value);
  if (!stopped) return check;
  const { severity: _severity, readiness_state: _readiness, fix: _fix, ...rest } = check;
  const bound = typeof check.details.bound === 'string' ? check.details.bound : stopped[0];
  return {
    ...rest,
    status: 'warn',
    message: `${check.message} The check stopped before it saw everything, so health past that point is unknown.`,
    details: { ...check.details, ...boundUnknownDetails(bound) },
  } as unknown as T;
}
