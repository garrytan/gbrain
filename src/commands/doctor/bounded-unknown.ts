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

/** The details a check writes when its scan stopped before it saw everything. */
const STOPPED_EARLY: ReadonlyArray<readonly [key: string, value: boolean]> = [['capped', true], ['partial', true], ['complete', false]];

interface CheckShape {
  status: 'ok' | 'warn' | 'fail';
  message: string;
  details?: Record<string, unknown>;
  severity?: 'info';
  readiness_state?: string;
  fix?: unknown;
}

/**
 * The same rule, applied once at report time to every check: a check that says
 * `ok` while its own details say the scan stopped early (`capped: true`,
 * `partial: true`, `complete: false`) did not see everything, so it reports
 * warn with health unknown, without the fix or readiness that answered the ok
 * state. Each check still chooses its own status; this only stops a check that
 * records the bound in those keys but has no bound branch from reporting clear.
 */
export function boundedOkAsUnknown<T extends CheckShape>(check: T): T {
  if (check.status !== 'ok' || !check.details) return check;
  const stopped = STOPPED_EARLY.find(([key, value]) => check.details![key] === value);
  if (!stopped) return check;
  const { severity: _severity, readiness_state: _state, fix: _fix, ...rest } = check;
  const bound = typeof check.details.bound === 'string' ? check.details.bound : stopped[0];
  return {
    ...rest,
    status: 'warn',
    message: `${check.message} The check stopped before it saw everything, so health past that point is unknown.`,
    details: { ...check.details, ...boundUnknownDetails(bound) },
  } as unknown as T; // the same check with status, message and details replaced; the dropped fields are optional
}
