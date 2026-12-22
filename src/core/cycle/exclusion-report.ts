/**
 * gbrain#13603: how many conversation pages an exclusion keeps out of atom
 * extraction, so nobody loses notes without seeing it. Shown in the step's
 * output and in doctor's `extract_atoms_backlog`. Built-in words are named
 * with the command that turns them off; the owner's own patterns are only
 * counted, because they can say something private themselves.
 */
import type { BrainEngine } from '../engine.ts';
import type { Check } from '../../commands/doctor.ts';
import { DISABLED_DEFAULT_EXCLUSIONS_KEY, type ExcludedPage } from './conversation-exclusions.ts';
import { DEFAULT_EXCLUDE_PATTERNS } from './transcript-discovery.ts';

export interface ExclusionReport { total: number; by_type: Record<string, number>; by_built_in_word: Record<string, number>; own_patterns: number; turn_off: string[] }

const counted = (values: string[]): Record<string, number> => {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return Object.fromEntries([...counts].sort(([a], [b]) => a.localeCompare(b)));
};

export function exclusionReport(pages: Iterable<ExcludedPage>): ExclusionReport | null {
  const all = [...pages];
  if (all.length === 0) return null;
  const builtIn = (word: string) => DEFAULT_EXCLUDE_PATTERNS.includes(word);
  const words = counted(all.flatMap(page => page.words.filter(builtIn)));
  return { total: all.length, by_type: counted(all.map(page => page.type)), by_built_in_word: words, own_patterns: all.filter(page => page.words.some(word => !builtIn(word))).length,
    turn_off: Object.keys(words).map(word => `gbrain config set ${DISABLED_DEFAULT_EXCLUSIONS_KEY} '["${word}"]'`) };
}

export function exclusionNote(report: ExclusionReport): string {
  const list = (counts: Record<string, number>) => Object.entries(counts).map(([name, n]) => `${name} ${n}`).join(', ');
  const why = [list(report.by_built_in_word), ...(report.own_patterns ? [`your own patterns ${report.own_patterns}`] : [])].filter(Boolean).join(', ');
  return `${report.total} conversation page(s) give no atoms because an exclusion keeps them away from the model (${list(report.by_type)}${why ? `; ${why}` : ''})` +
    (report.turn_off.length ? `; turn a built-in word off: ${report.turn_off.join(' or ')} (add it to the list if one is already off)` : '');
}

/** Doctor's `extract_atoms_backlog` with the excluded conversation pages named apart, inside the caller's source grant. */
export async function withExclusionNote(engine: BrainEngine, check: Check, sourceIds?: string[]): Promise<Check> {
  const { countExtractAtomsBacklog } = await import('./extract-atoms.ts');
  const kept = new Map<number, ExcludedPage>();
  for (const sourceId of sourceIds ?? [undefined]) await countExtractAtomsBacklog(engine, sourceId, { kept });
  const report = exclusionReport(kept.values());
  return report ? { ...check, message: `${check.message}; ${exclusionNote(report)}`, details: { ...check.details, excluded_conversations: report } } : check;
}
