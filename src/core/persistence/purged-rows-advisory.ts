import type { Action } from '../agent-output.ts';
import type { BrainEngine } from '../engine.ts';
import type { PurgedRows } from '../facts/purge-overlay.ts';
import { readFix } from '../ops/op-fix.ts';
import type { WriteRequest } from './model.ts';

/**
 * The fact and take rows this write left out because their claims were purged. Row numbers only: a receipt is stored, and a
 * claim in it would bring the purged text back. `gbrain pages unpurge` is named only when a purge of this page still covers
 * facts or takes, since it brings back nothing else. A remote caller hears of facts only: takes are not theirs to read.
 */
export async function purgedRowsLeftOutAdvisory(tx: BrainEngine, row: WriteRequest, left: PurgedRows): Promise<Record<string, unknown> | undefined> {
  const kinds = ([['fact', left.facts], ['take', row.authority.remote ? [] : left.takes]] as const).filter(([, rows]) => rows.length);
  if (!kinds.length) return undefined;
  const sorted = (rows: readonly number[]) => [...new Set(rows)].sort((a, b) => a - b);
  const named = kinds.map(([kind, rows]) => `${kind} row${sorted(rows).length > 1 ? 's' : ''} ${sorted(rows).join(', ')}`).join(' and ');
  const [page] = await tx.executeRaw(`SELECT 1 FROM page_purges p WHERE p.source_id=$1 AND p.slug=$2
    AND (EXISTS (SELECT 1 FROM fact_purges f WHERE f.source_id=$1 AND f.request_id=p.request_id)
      OR EXISTS (SELECT 1 FROM take_purges t WHERE t.source_id=$1 AND t.request_id=p.request_id)) LIMIT 1`, [row.source_id, row.slug]);
  const argv = ['gbrain', 'pages', 'unpurge', row.slug, '--source', row.source_id];
  return { ...Object.fromEntries(kinds.map(([kind, rows]) => [`${kind}_rows`, sorted(rows)])),
    message: `The page was saved without ${named} (numbered as sent), because ${page ? `${row.slug} was purged with its facts` : 'they were purged'}, and a purged fact stays out of the brain.`,
    fix: page
      ? { argv, consent: [], actor: 'user', requires_exclusive: false,
        user_message: `This save of ${row.slug} left out ${named}, because the page was purged earlier. To have them back, run ${argv.join(' ')} on the brain host, then save the same content again.`,
        why: `Clears the purge of ${row.slug}, so the same content can be saved with those rows. A fact purged on its own stays out.` } satisfies Action
      : readFix(`Reads ${row.slug} as it was saved. The rows were purged on their own; no command takes that back.`,
        { argv: ['gbrain', 'get', row.slug, '--source-id', row.source_id], mcp: { tool: 'get_page', arguments: { slug: row.slug, source_id: row.source_id } } }) };
}
