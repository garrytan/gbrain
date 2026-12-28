/**
 * GST-4426: `gbrain doctor --priority p0|hygiene|all` (default all). Each check's priority comes from
 * src/core/doctor-priority.ts. A p0 or hygiene run skips the registry entries that emit no check of that priority
 * (the connection lane always runs), reports only checks of that priority (plus a connection check that did not
 * pass, so a database outage never reads as a clean hygiene run), and exits 1 only on a failure among them. Every
 * report carries `priority_counts`, so a monitor pages on `p0_failures` and `p0_warnings` while a weekly sweep
 * reads the hygiene counts.
 */
import { HYGIENE_CHECK_NAMES, P0_CHECK_NAMES, type CheckPriority, type DoctorPriority } from '../../core/doctor-priority.ts';
import type { Check, DoctorReport } from '../doctor.ts';
import type { DoctorEntry } from './context.ts';
import { opError } from '../../core/ops/contract.ts';

export interface PriorityCounts {
  p0_failures: number;
  /** Warnings whose health is known; an unknown (over budget, errored) is counted in p0_unknown instead. */
  p0_warnings: number;
  p0_unknown: number;
  hygiene_failures: number;
  hygiene_warnings: number;
  hygiene_unknown: number;
}

const warnedUnknown = new Set<string>();

/** The priority of a check name; an unclassified name is p0 (fail-safe) and warns once per process on stderr. */
export function checkPriority(name: string): CheckPriority {
  if (P0_CHECK_NAMES.has(name)) return 'p0';
  if (HYGIENE_CHECK_NAMES.has(name)) return 'hygiene';
  if (!warnedUnknown.has(name)) {
    warnedUnknown.add(name);
    process.stderr.write(`[doctor-priority] unclassified check name '${name}': counted as p0. Add it to src/core/doctor-priority.ts.\n`);
  }
  return 'p0';
}

/** Health not established: over budget or errored, an errored probe, or an info row whose readiness is unknown (it could not look). */
const isUnknown = (c: Check): boolean => c.details?.health === 'unknown' || c.details?.count === 'unknown' || c.fix_unavailable_reason === 'check_errored'
  || (c.details?.host_action as { state?: unknown } | undefined)?.state === 'unknown'
  || (c.readiness_state === 'unknown' && c.status !== 'fail');
/** What a priority count or the P0 block shows: a failure, a warning that is not advisory (the opt-in autopilot suggestion), or an unknown. */
const counted = (c: Check): boolean => isUnknown(c) || c.status === 'fail' || (c.status === 'warn' && c.details?.advisory !== true);

/** doctor_last_known aggregates checks a cheap tier did not measure: it carries the priority of the names it lists. */
const LAST_KNOWN = 'doctor_last_known';
const unknownNames = (c: Check): string[] => (Array.isArray(c.details?.unknown_checks) ? c.details.unknown_checks.filter((n): n is string => typeof n === 'string') : []);

/** The priority a check reports under: its name's, except doctor_last_known, which is p0 when it lists an unmeasured p0 check. */
export function reportedPriority(c: Check): CheckPriority {
  if (c.name === LAST_KNOWN && unknownNames(c).some((n) => checkPriority(n) === 'p0')) return 'p0';
  return checkPriority(c.name);
}

/** Whether a registry entry runs under `priority`: it emits at least one check of that priority. */
export function entryRunsAtPriority(entry: Pick<DoctorEntry, 'emits'>, priority: DoctorPriority): boolean {
  return priority === 'all' || entry.emits.some((n) => checkPriority(n) === priority);
}

/** The checks a `--priority` run reports: that priority's checks, and a connection check that did not pass. */
export function checksAtPriority(checks: Check[], priority: DoctorPriority): Check[] {
  if (priority === 'all') return checks;
  return checks.flatMap((c): Check[] => {
    if (c.name === LAST_KNOWN) {
      const names = unknownNames(c).filter((n) => checkPriority(n) === priority);
      if (!names.length) return [];
      return [{ ...c, priority, message: c.message.replace(/^\d+ check\(s\)/, `${names.length} ${priority} check(s)`), details: { ...c.details, unknown_checks: names } } as Check];
    }
    return checkPriority(c.name) === priority || (c.name === 'connection' && c.status !== 'ok') ? [c] : [];
  });
}

/** The names a mixed entry runs (its own `--only` filter): the selected priority's within `only`; undefined runs them all. */
export function priorityRunNames(only: ReadonlySet<string> | null | undefined, priority: DoctorPriority, emits: readonly string[]): ReadonlySet<string> | undefined {
  if (priority === 'all') return only ?? undefined;
  return new Set(emits.filter((n) => (!only || only.has(n)) && checkPriority(n) === priority));
}

/** `--only` naming no check of the selected priority would run nothing and read as healthy: refused as invalid_params. */
export function assertOnlyMatchesPriority(only: ReadonlySet<string> | null | undefined, priority: DoctorPriority): DoctorPriority {
  if (!only || priority === 'all' || [...only].some((n) => checkPriority(n) === priority)) return priority;
  throw opError('invalid_params', `--only names no check of priority ${priority}: ${[...only].join(', ')}`, `Drop --priority, or name at least one ${priority} check in --only.`,
    { fix: { argv: ['gbrain', 'doctor', '--only', [...only].join(','), '--json'], consent: [], actor: 'agent', requires_exclusive: false,
      why: 'Runs the named checks without a priority filter.' } });
}

export function priorityCounts(checks: ReadonlyArray<Check & { priority?: CheckPriority }>): PriorityCounts {
  const counts: PriorityCounts = { p0_failures: 0, p0_warnings: 0, p0_unknown: 0, hygiene_failures: 0, hygiene_warnings: 0, hygiene_unknown: 0 };
  for (const c of checks) {
    if (!counted(c)) continue;
    const p = c.priority ?? reportedPriority(c);
    if (isUnknown(c)) counts[`${p}_unknown`]++;
    else if (c.status === 'fail') counts[`${p}_failures`]++;
    else counts[`${p}_warnings`]++;
  }
  return counts;
}

/** Text output: the p0 checks that did not pass, grouped first, so a long hygiene list cannot bury them. */
export function p0AlertLines(report: Pick<DoctorReport, 'checks'>): string[] {
  const p0 = report.checks.filter((c) => counted(c) && (c.priority ?? reportedPriority(c)) === 'p0');
  if (!p0.length) return [];
  return [`P0 alerts (${p0.length}: security, privacy, data loss or outage):`,
    ...p0.map((c) => `  [${isUnknown(c) ? 'UNKNOWN' : c.status === 'fail' ? 'FAIL' : 'WARN'}] ${c.name}`), ''];
}

/** Text output: the one summary line of the priority counts (under a filter, only that priority, except a failed/unknown connection on hygiene). */
export function priorityLine(counts: PriorityCounts, filter?: CheckPriority): string {
  const part = (p: CheckPriority) =>
    `${counts[`${p}_failures`]} failed, ${counts[`${p}_warnings`]} warning(s)${counts[`${p}_unknown`] ? `, ${counts[`${p}_unknown`]} unknown` : ''}`;
  if (filter === 'hygiene' && (counts.p0_failures || counts.p0_warnings || counts.p0_unknown)) {
    return `Priority:      P0 ${part('p0')} (connection); hygiene ${part('hygiene')} (--priority hygiene; other P0 checks did not run)`;
  }
  if (filter) return `Priority:      ${filter === 'p0' ? 'P0' : 'hygiene'} only: ${part(filter)} (--priority ${filter}; the other checks did not run)`;
  return `Priority:      P0 ${part('p0')}; hygiene ${part('hygiene')}`;
}
