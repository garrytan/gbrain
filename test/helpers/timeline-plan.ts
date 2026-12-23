/**
 * Cat7-1: the plan an engine picks for getTimeline's statement. The statement
 * is captured from the shared engine-sql builder with a recording executor and
 * explained on the real engine, so the plan is the one that call would run.
 */
import type { BrainEngine } from '../../src/core/engine.ts';
import type { TimelineOpts } from '../../src/core/types.ts';
import type { ScopedRead } from '../../src/core/engine-sql/brands.ts';
import { renderFragment, type SqlFragment } from '../../src/core/engine-sql/fragment.ts';
import { getTimeline } from '../../src/core/engine-sql/timeline.ts';

export interface PlanScan { node: string; index?: string; cond?: string }
/** The alias of the read of a row's event page (eligibility/sql.ts `deletedEventHiddenSql`), which probes `pages` by id. */
const EVENT_PAGE_ALIAS = 'elig_de';

/** Every plan node that finds the page itself in `pages`, with its index and index condition. The event page read must be a probe by id. */
export async function timelinePageScans(engine: BrainEngine, slug: string, opts?: TimelineOpts): Promise<PlanScan[]> {
  let statement: SqlFragment | undefined;
  const recorder = { dialect: engine.kind, run: async (f: SqlFragment) => { statement = f; return { rows: [], affectedRows: 0 }; } };
  await getTimeline(recorder as unknown as ScopedRead, slug, opts);
  const { text, params } = renderFragment(statement!);
  const [row] = await engine.executeRaw<Record<string, unknown>>(`EXPLAIN (FORMAT JSON) ${text}`, params);
  const raw = row['QUERY PLAN'];
  const scans: PlanScan[] = [];
  let eventScans = 0;
  const walk = (node: Record<string, unknown>) => {
    if (node['Relation Name'] === 'pages') {
      const scan: PlanScan = { node: String(node['Node Type']), index: node['Index Name'] as string | undefined, cond: (node['Index Cond'] ?? node['Recheck Cond']) as string | undefined };
      if (node.Alias === EVENT_PAGE_ALIAS) {
        if (!/^\(id = \w+\.event_page_id\)$/.test(scan.cond ?? '')) throw new Error(`the event page is not read by id: ${JSON.stringify(scan)}`);
        eventScans++;
      } else scans.push(scan);
    }
    for (const child of (node.Plans as Record<string, unknown>[] | undefined) ?? []) walk(child);
  };
  walk(((typeof raw === 'string' ? JSON.parse(raw) : raw) as { Plan: Record<string, unknown> }[])[0].Plan);
  if (eventScans === 0) throw new Error('the plan does not read the event page');
  return scans;
}
