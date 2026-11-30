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

const isUnknown = (c: Check): boolean => c.status !== 'ok' && c.details?.health === 'unknown';

/** Whether a registry entry runs under `priority`: it emits at least one check of that priority. */
export function entryRunsAtPriority(entry: Pick<DoctorEntry, 'emits'>, priority: DoctorPriority): boolean {
  return priority === 'all' || entry.emits.some((n) => checkPriority(n) === priority);
}

/** The checks a `--priority` run reports: that priority's checks, and a connection check that did not pass. */
export function checksAtPriority(checks: Check[], priority: DoctorPriority): Check[] {
  if (priority === 'all') return checks;
  return checks.filter((c) => checkPriority(c.name) === priority || (c.name === 'connection' && c.status !== 'ok'));
}

export function priorityCounts(checks: ReadonlyArray<Check & { priority?: CheckPriority }>): PriorityCounts {
  const counts: PriorityCounts = { p0_failures: 0, p0_warnings: 0, p0_unknown: 0, hygiene_failures: 0, hygiene_warnings: 0, hygiene_unknown: 0 };
  for (const c of checks) {
    if (c.status === 'ok') continue;
    const p = c.priority ?? checkPriority(c.name);
    if (isUnknown(c)) counts[`${p}_unknown`]++;
    else if (c.status === 'fail') counts[`${p}_failures`]++;
    else counts[`${p}_warnings`]++;
  }
  return counts;
}

/** Text output: the p0 checks that did not pass, grouped first, so a long hygiene list cannot bury them. */
export function p0AlertLines(report: Pick<DoctorReport, 'checks'>): string[] {
  const p0 = report.checks.filter((c) => c.status !== 'ok' && (c.priority ?? checkPriority(c.name)) === 'p0');
  if (!p0.length) return [];
  return [`P0 alerts (${p0.length}: security, privacy, data loss or outage):`,
    ...p0.map((c) => `  [${isUnknown(c) ? 'UNKNOWN' : c.status === 'fail' ? 'FAIL' : 'WARN'}] ${c.name}`), ''];
}

/** Text output: the one summary line of the priority counts (under a filter, only that priority, since the other did not run). */
export function priorityLine(counts: PriorityCounts, filter?: CheckPriority): string {
  const part = (p: CheckPriority) =>
    `${counts[`${p}_failures`]} failed, ${counts[`${p}_warnings`]} warning(s)${counts[`${p}_unknown`] ? `, ${counts[`${p}_unknown`]} unknown` : ''}`;
  if (filter) return `Priority:      ${filter === 'p0' ? 'P0' : 'hygiene'} only: ${part(filter)} (--priority ${filter}; the other checks did not run)`;
  return `Priority:      P0 ${part('p0')}; hygiene ${part('hygiene')}`;
}
