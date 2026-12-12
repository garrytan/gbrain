/**
 * Trust: the pages the write gate withholds from proactive surfaces until the owner confirms them. Each function runs the
 * statement trust/review.ts ran through `executeRaw`, with the same text and parameters, on the engine's own `executeRaw`;
 * only its home moved. The flag itself is read from the page's write gate receipts (eligibility/sql.ts).
 */
import { activationSuppressedSql } from '../eligibility/sql.ts';
import { QUARANTINE_FILTER_FRAGMENT } from '../quarantine.ts';
import { claimPendingSql } from '../trust/claim-state.ts';
import type { EngineRawRead } from './cli-reads-ops.ts';
import { renderFragment, sqlFragment, trustedSql } from './fragment.ts';

/** A live page the write gate withholds until the owner confirms it. */
export interface FlaggedPageRow { source_id: string; slug: string; title: string | null; trust_tier: string; updated_at: string }

/** The write gate's receipts exist (a store that predates the write gate has none, so no page is flagged). */
async function writeGateReceiptsExist(raw: EngineRawRead): Promise<boolean> {
  const [table] = await raw<{ t: string | null }>(`SELECT to_regclass('write_gate_receipts')::text AS t`);
  return !!table?.t;
}

/**
 * The live, non-quarantined pages whose write gate receipts suppress activation, oldest update first (at most 1000), less
 * the unknown-tier pages of a claim still being lifted and the pages a pending proposal already lists.
 */
export async function listFlaggedPages(raw: EngineRawRead, opts: { sourceId?: string; since?: Date }): Promise<FlaggedPageRow[]> {
  if (!(await writeGateReceiptsExist(raw))) return [];
  const source = opts.sourceId ?? null, since = opts.since?.toISOString() ?? null;
  const { text, params } = renderFragment(sqlFragment`SELECT p.source_id, p.slug, p.title, p.trust_tier, p.updated_at FROM pages p
      WHERE p.deleted_at IS NULL AND ${trustedSql(QUARANTINE_FILTER_FRAGMENT)} AND ${trustedSql(activationSuppressedSql('pages', 'p'))}
        AND NOT (p.trust_tier = 'unknown' AND EXISTS (SELECT 1 FROM sources cs WHERE cs.id = p.source_id AND ${trustedSql(claimPendingSql('cs'))}))
        AND (${source}::text IS NULL OR p.source_id = ${source}) AND (${since}::timestamptz IS NULL OR p.updated_at >= ${since})
        AND NOT EXISTS (SELECT 1 FROM trust_proposals tp WHERE tp.status = 'pending' AND tp.target_table = 'pages' AND tp.target_id = p.id)
      ORDER BY p.updated_at, p.id LIMIT 1000`);
  return raw<FlaggedPageRow>(text, params);
}

/** Which of the named pages are activation-suppressed, by id, once each. */
export async function listActivationSuppressedPageIds(raw: EngineRawRead, ids: readonly number[]): Promise<number[]> {
  if (ids.length === 0 || !(await writeGateReceiptsExist(raw))) return [];
  const { text, params } = renderFragment(sqlFragment`SELECT p.id FROM pages p
      WHERE p.id = ANY(${[...new Set(ids.map(Number))]}::bigint[]) AND ${trustedSql(activationSuppressedSql('pages', 'p'))} ORDER BY p.id`);
  return (await raw<{ id: number | string }>(text, params)).map(r => Number(r.id));
}
