/**
 * gbrain#13603: how many conversation pages an exclusion keeps out of atom
 * extraction, so nobody loses notes without seeing it. Shown in the step's
 * output and in doctor's `extract_atoms_backlog`. The owner's patterns are
 * never named, because they can say something private themselves.
 */
import type { BrainEngine } from '../engine.ts';
import type { Check } from '../../commands/doctor.ts';
import { EXCLUDE_PATTERNS_KEY, type ExcludedPage } from './conversation-exclusions.ts';

export interface ExclusionReport { total: number; by_type: Record<string, number> }

export function exclusionReport(pages: Iterable<ExcludedPage>): ExclusionReport | null {
  const counts = new Map<string, number>();
  let total = 0;
  for (const { type } of pages) { total++; counts.set(type, (counts.get(type) ?? 0) + 1); }
  return total === 0 ? null : { total, by_type: Object.fromEntries([...counts].sort(([a], [b]) => a.localeCompare(b))) };
}

export function exclusionNote(report: ExclusionReport): string {
  const types = Object.entries(report.by_type).map(([name, n]) => `${name} ${n}`).join(', ');
  return `${report.total} conversation page(s) give no atoms because your ${EXCLUDE_PATTERNS_KEY} keeps them away from the model (${types})`;
}

/** Doctor's `extract_atoms_backlog` with the excluded conversation pages named apart, inside the caller's source grant. */
export async function withExclusionNote(engine: BrainEngine, check: Check, sourceIds?: string[]): Promise<Check> {
  const { countExtractAtomsBacklog } = await import('./extract-atoms.ts');
  const kept = new Map<number, ExcludedPage>();
  for (const sourceId of sourceIds ?? [undefined]) await countExtractAtomsBacklog(engine, sourceId, { kept });
  const report = exclusionReport(kept.values());
  return report ? { ...check, message: `${check.message}; ${exclusionNote(report)}`, details: { ...check.details, excluded_conversations: report } } : check;
}
