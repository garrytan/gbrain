/**
 * The read of `get_write_attribution` that names one fact, take or timeline entry: the write receipts, trust tier and
 * write origin the row carries. It keeps the statement text its call site ran, so PGLite and Postgres answer exactly as
 * before; a Rust brain answers from its store (rust/crates/gbrain-store/src/write_attribution.rs,
 * rust/docs/store/write_attribution.md).
 */
import { ownerOnlyTakeAllowedSql, ownerOnlyTimelineAllowedSql, privateFactFilterForReader } from '../search/private-visibility.ts';
import type { LegacyUnscopedRead } from './brands.ts';
import { renderFragment, sqlFragment, trustedSql } from './fragment.ts';

/**
 * The fact, take or timeline entry `readRowAttribution` picks. A fact matches on the page's source and slug (entity or
 * fenced source page); `worldOnly` keeps world facts only and `excludePrivate` applies the reader's private-fact
 * filter. A take matches on page and row number, inside `holders` when given. A take or timeline row under `excludePrivate` also
 * drops one whose own recorded inputs reach owner-only data (GST-3032; the caller's page is tested apart).
 */
export type RowAttributionTarget =
  | { kind: 'fact'; id: number; sourceId: string; slug: string; worldOnly: boolean; excludePrivate: boolean }
  | { kind: 'take'; pageId: number; rowNum: number; holders?: string[]; excludePrivate?: boolean }
  | { kind: 'timeline'; id: number; pageId: number; excludePrivate?: boolean };

/** A row's creating (`w_*`, `created_at`) and last (`l_*`, `last_written_at`) write receipts, tier and origin. */
export interface RowAttributionRow {
  id: number; w_req: string | null; w_kind: string | null; w_id: string | null; created_at: Date | string | null;
  l_req: string | null; l_kind: string | null; l_id: string | null; last_written_at: Date | string | null;
  trust_tier: string | null; write_origin: unknown;
}

const ROW_COLS = `write_request_id::text AS w_req, write_principal_kind AS w_kind, write_principal_id AS w_id, created_at,
    last_write_request_id::text AS l_req, last_write_principal_kind AS l_kind, last_write_principal_id AS l_id, last_written_at,
    trust_tier, write_origin`;

/** The statement and parameters of `target`: every filter runs in the statement, before the row is picked. */
export function rowAttributionStatement(target: RowAttributionTarget): { sql: string; params: unknown[] } {
  const cols = trustedSql(ROW_COLS);
  let fragment;
  if (target.kind === 'fact') {
    const worldOnly = trustedSql(target.worldOnly ? "AND visibility = 'world'" : '');
    const excludePrivate = trustedSql(target.excludePrivate ? `AND ${privateFactFilterForReader('facts')}` : '');
    fragment = sqlFragment`SELECT id, ${cols} FROM facts WHERE id = ${target.id} AND source_id = ${target.sourceId}
        AND (entity_slug = ${target.slug} OR source_markdown_slug = ${target.slug}) ${worldOnly} ${excludePrivate}`;
  } else if (target.kind === 'take') {
    const holders = target.holders ? sqlFragment`AND holder = ANY(${target.holders}::text[])` : sqlFragment``;
    fragment = sqlFragment`SELECT id, ${cols} FROM takes WHERE page_id = ${target.pageId} AND row_num = ${target.rowNum} ${holders}${trustedSql(target.excludePrivate ? ownerOnlyTakeAllowedSql('takes') : '')}`;
  } else {
    fragment = sqlFragment`SELECT id, ${cols} FROM timeline_entries WHERE id = ${target.id} AND page_id = ${target.pageId}${trustedSql(target.excludePrivate ? ownerOnlyTimelineAllowedSql('timeline_entries') : '')}`;
  }
  const { text, params } = renderFragment(fragment);
  return { sql: text, params };
}

/** The attributed row `target` names, or null when none is visible. */
export async function readRowAttribution(exec: LegacyUnscopedRead, target: RowAttributionTarget): Promise<RowAttributionRow | null> {
  const { sql, params } = rowAttributionStatement(target);
  const [found] = await exec.executeRaw<RowAttributionRow>(sql, params);
  return found ?? null;
}
