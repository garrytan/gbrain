import { pageTypeProbeStatement } from '../search/page-type-probe.ts';
import { longPageSizeStatement, type LongPageSizeRow } from '../search/long-page-sizes.ts';
import type { PageReadScope } from '../types.ts';

/** The engine's `executeRaw` (bound), with the two bounds these reads use. */
export type EngineRawRead = <R = Record<string, unknown>>(sql: string, params?: unknown[], opts?: { timeoutMs?: number; jitOff?: boolean; prepare?: boolean }) => Promise<R[]>;

export interface PageTypeProbe { present: boolean[]; available: string[] | null }

/**
 * The type-filter probe (search/page-type-probe.ts): `present[i]` is whether a live page `scope` reads has a type in
 * `sets[i]` (false for an empty set); `available` lists at most 500 distinct types of such pages, in no set order, when
 * a non-empty set has none, else null. JIT off and planned for its parameters on every call (ops/search-type-filter.ts).
 */
export async function probePageTypes(raw: EngineRawRead, sets: readonly (readonly string[])[], scope: PageReadScope): Promise<PageTypeProbe> {
  const stmt = pageTypeProbeStatement(sets, scope);
  if (!stmt) return { present: sets.map(() => false), available: null };
  const [row] = await raw<Record<string, unknown>>(stmt.text, stmt.params, { jitOff: true, prepare: false });
  return {
    present: sets.map((set, i) => set.length > 0 && row?.[`t${i}`] === true),
    available: Array.isArray(row?.available) ? row.available as string[] : null,
  };
}

/** The long-page size preflight (search/long-page-sizes.ts): each served page's stored body length in characters and bytes. */
export async function readLongPageSizes(raw: EngineRawRead, ids: readonly number[], scope: PageReadScope, opts: { includeTimeline: boolean }): Promise<LongPageSizeRow[]> {
  const { text, params } = longPageSizeStatement(ids, scope, opts.includeTimeline);
  const rows = await raw<LongPageSizeRow>(text, params);
  return rows.map(r => ({ id: Number(r.id), chars: Number(r.chars), bytes: Number(r.bytes) }));
}
