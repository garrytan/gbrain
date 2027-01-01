/**
 * The statements of a `gbrain embed --all` run (core/embed-all-run.ts, #13396): the run's saved start and the test of
 * whether a page is done. The start is one `op_checkpoints` row per scope (every source, or one). A page is done when
 * every chunk of its current text got its vector for the run's signature at or after that start.
 */
import type { BrainEngine } from '../engine.ts';
import type { CRMode } from '../types.ts';
import { embeddablePageFilter, pageBodyBytesSql, pageBudgetLimitedFilter } from '../page-size-policy.ts';
import { quarantineFilterFragment } from '../quarantine.ts';
import { rederiveHiddenSql } from '../eligibility/sql.ts';
import { quoteIdentifier } from '../search/embedding-column.ts';
import { chunkGenerationFilter, currentTextProjectionFilter } from '../search/safe-chunks.ts';
import { renderFragment, sqlFragment, trustedSql, type SqlFragment } from './fragment.ts';

type Raw = Pick<BrainEngine, 'executeRaw'>;

export const EMBED_ALL_OP = 'embed-all';

/** What a run embeds with: `<provider:model>:<dims>` (null: unknown) and the vector column it writes. */
export interface EmbedAllTarget { signature: string | null; column: string }

/** A run's start and end on the database's clock, as ISO UTC with microseconds: parsed the same under every DateStyle and time zone, and ordered as text. */
export interface EmbedAllMark extends EmbedAllTarget { startedAt: string; finishedAt: string | null }

const NOW_ISO = trustedSql(`to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`);
const CREATED_ISO = trustedSql(`to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`);

/** Why a page that is not done was left: `left` means the run still owes it, every other state is deliberate. */
export type EmbedAllPageState = 'done' | 'left' | 'archived' | 'embed_skip' | 'quarantined' | 'held' | 'rederiving';

const PROJECTED = trustedSql(currentTextProjectionFilter('p'));
const LIVE_CHUNK = trustedSql(chunkGenerationFilter('p', 'cc'));
const BUDGET_LIMITED = trustedSql(pageBudgetLimitedFilter('p'));
const EMBEDDABLE = trustedSql(embeddablePageFilter('p'));
const BODY_BYTES = trustedSql(pageBodyBytesSql('p'));
const NOT_QUARANTINED = trustedSql(quarantineFilterFragment('p'));
const READABLE = trustedSql(rederiveHiddenSql('pages', 'p'));

/** Whether page `p` is done for `mark`. A page with neither text nor chunks has nothing to embed, so it is. */
export function embedAllDone(mark: EmbedAllMark): SqlFragment {
  const vector = trustedSql(`cc.${quoteIdentifier(mark.column)}`);
  return sqlFragment`CASE WHEN EXISTS (SELECT 1 FROM content_chunks cc WHERE cc.page_id = p.id AND ${LIVE_CHUNK})
      THEN ${PROJECTED} AND (${mark.signature}::text IS NULL OR p.embedding_signature IS NOT DISTINCT FROM ${mark.signature}::text)
        AND NOT EXISTS (SELECT 1 FROM content_chunks cc WHERE cc.page_id = p.id AND ${LIVE_CHUNK}
          AND (${vector} IS NOT NULL AND cc.embedded_at >= ${mark.startedAt}::text::timestamptz AND cc.embedded_text_hash = md5(cc.chunk_text)) IS NOT TRUE)
      ELSE ${PROJECTED} OR ${BODY_BYTES} = 0 END`;
}

/** One page's stored chunk text by size, for the price of a run (embed-consent.ts). */
export interface EmbedAllTextRow { title: string | null; mode: CRMode | null; n: number | string; chars: number | string; wrappable: number | string; released?: boolean }

/** The chunk text a continued run still has to embed, per page. */
export async function readEmbedAllRemainingText(raw: Raw, mark: EmbedAllMark, sourceId: string | undefined): Promise<EmbedAllTextRow[]> {
  const source = !sourceId ? sqlFragment`` : sqlFragment` AND p.source_id = ${sourceId}`;
  const { text, params } = renderFragment(sqlFragment`SELECT p.title, p.contextual_retrieval_mode AS mode, COUNT(*) AS n, COALESCE(SUM(length(c.chunk_text)), 0)::bigint AS chars,
        COALESCE(SUM(CASE WHEN c.chunk_source IS DISTINCT FROM 'fenced_code' THEN 1 ELSE 0 END), 0)::bigint AS wrappable
      FROM content_chunks c JOIN pages p ON p.id = c.page_id
      WHERE p.deleted_at IS NULL${source} AND NOT (${embedAllDone(mark)}) AND ${EMBEDDABLE}
      GROUP BY p.id, p.title, p.contextual_retrieval_mode`);
  return await raw.executeRaw<EmbedAllTextRow>(text, params) ?? [];
}

/** The database's clock, for the moment a user asked for a run. */
export async function embedAllClock(raw: Raw): Promise<string | undefined> {
  const { text, params } = renderFragment(sqlFragment`SELECT ${NOW_ISO} AS at`);
  return (await raw.executeRaw<{ at: string }>(text, params) ?? [])[0]?.at;
}

/** When a queued job was asked for: at the price question (`asked`, saved in the job), never later than the job was queued. */
export async function embedAllJobAskedAt(raw: Raw, jobId: number, asked: unknown): Promise<string | undefined> {
  const { text, params } = renderFragment(sqlFragment`SELECT ${CREATED_ISO} AS at FROM minion_jobs WHERE id = ${jobId}`);
  const queuedAt = (await raw.executeRaw<{ at: string }>(text, params) ?? [])[0]?.at;
  return typeof asked === 'string' && /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(asked) && queuedAt !== undefined && asked < queuedAt ? asked : queuedAt;
}

/** The scope's saved run, finished or not, or null. */
export async function readEmbedAllMark(raw: Raw, scope: string): Promise<EmbedAllMark | null> {
  const [row] = await raw.executeRaw<{ started_at: string; finished_at: string | null; signature: string | null; vector_column: string }>(
    `SELECT completed_keys->0->>'started_at' AS started_at, completed_keys->0->>'finished_at' AS finished_at, completed_keys->0->>'signature' AS signature, completed_keys->0->>'column' AS vector_column
       FROM op_checkpoints WHERE op = $1 AND fingerprint = $2 AND completed_keys->0->>'started_at' IS NOT NULL`, [EMBED_ALL_OP, scope]) ?? [];
  return row ? { startedAt: row.started_at, finishedAt: row.finished_at, signature: row.signature, column: row.vector_column } : null;
}

/** Save a new run's start in place of the scope's last one; null when the engine returned no row for it. The caller holds the backfill locks. */
export async function startEmbedAllMark(raw: Raw, scope: string, target: EmbedAllTarget): Promise<EmbedAllMark | null> {
  const { text, params } = renderFragment(sqlFragment`INSERT INTO op_checkpoints (op, fingerprint, completed_keys, updated_at)
     VALUES (${EMBED_ALL_OP}, ${scope}, jsonb_build_array(jsonb_build_object('started_at', ${NOW_ISO}, 'signature', ${target.signature}::text, 'column', ${target.column}::text)), now())
     ON CONFLICT (op, fingerprint) DO UPDATE SET updated_at = now(), completed_keys = EXCLUDED.completed_keys
     RETURNING completed_keys->0->>'started_at' AS started_at`);
  const [row] = await raw.executeRaw<{ started_at: string }>(text, params) ?? [];
  return row ? { ...target, startedAt: row.started_at, finishedAt: null } : null;
}

/** Stamp the saved run as active, so the seven-day checkpoint purge counts from its last batch. */
export async function touchEmbedAllMark(raw: Raw, scope: string): Promise<void> {
  await raw.executeRaw('UPDATE op_checkpoints SET updated_at = now() WHERE op = $1 AND fingerprint = $2', [EMBED_ALL_OP, scope]);
}

/** Record that the run is finished. The row stays, so a repeated job finds its work done. */
export async function finishEmbedAllMark(raw: Raw, scope: string, startedAt: string): Promise<void> {
  const { text, params } = renderFragment(sqlFragment`UPDATE op_checkpoints SET updated_at = now(), completed_keys = jsonb_build_array((completed_keys->0) || jsonb_build_object('finished_at', ${NOW_ISO}))
    WHERE op = ${EMBED_ALL_OP} AND fingerprint = ${scope} AND completed_keys->0->>'started_at' = ${startedAt}`);
  await raw.executeRaw(text, params);
}

/** Which of `pageIds` are done. A page of an archived source never is: the run reports it as refused. */
export async function readEmbedAllDone(raw: Raw, mark: EmbedAllMark, pageIds: readonly number[]): Promise<Set<number>> {
  const { text, params } = renderFragment(sqlFragment`SELECT p.id FROM pages p WHERE p.id = ANY(${[...pageIds]}::int[]) AND ${embedAllDone(mark)}
      AND NOT EXISTS (SELECT 1 FROM sources s WHERE s.id = p.source_id AND s.archived)`);
  return new Set((await raw.executeRaw<{ id: number }>(text, params) ?? []).map(row => Number(row.id)));
}

/** Live pages of the scope by state. */
export async function countEmbedAllPages(raw: Raw, mark: EmbedAllMark, sourceId: string | undefined): Promise<Partial<Record<EmbedAllPageState, number>>> {
  const source = !sourceId ? sqlFragment`` : sqlFragment` AND p.source_id = ${sourceId}`;
  const { text, params } = renderFragment(sqlFragment`SELECT state, count(*)::int AS n FROM (SELECT CASE
        WHEN EXISTS (SELECT 1 FROM sources s WHERE s.id = p.source_id AND s.archived) THEN 'archived'
        WHEN COALESCE(p.frontmatter, '{}'::jsonb) ? 'embed_skip' THEN 'embed_skip'
        WHEN ${embedAllDone(mark)} THEN 'done'
        WHEN NOT ${NOT_QUARANTINED} THEN 'quarantined'
        WHEN ${BUDGET_LIMITED} THEN 'held'
        WHEN NOT ${READABLE} THEN 'rederiving'
        ELSE 'left' END AS state
      FROM pages p WHERE p.deleted_at IS NULL${source}) s GROUP BY state`);
  const counts: Partial<Record<EmbedAllPageState, number>> = {};
  for (const row of await raw.executeRaw<{ state: EmbedAllPageState; n: number }>(text, params) ?? []) if (row.state) counts[row.state] = Number(row.n);
  return counts;
}
