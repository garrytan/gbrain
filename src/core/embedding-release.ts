/**
 * Embedding that waits only because of GBrain's own bookkeeping starts by itself.
 *
 * Two things once kept a saved page out of vector search until somebody ran a command: the size mark
 * (`embed_skip: { reason: oversized }`) an older gbrain wrote on a page that fits today's
 * `content_sanity.bytes_block`, and a hold placed for the user's approval by the oversized-page upgrade
 * (`upgrade_backfill`) or by the conversation archive (`archive_backfill`, `archive_open_day`). An ordinary stale run
 * (`gbrain embed --stale`, the cycle's and the maintenance embed step, the embed-backfill job) calls
 * `releaseWaitingEmbeddings` once its own queue is empty:
 *
 * - The outdated mark is taken off in the database only: no file is rewritten and nothing is committed; the content hash
 *   leaves it out, and `updated_at` stays, because the page was not edited. A mark for any other reason, and one on a
 *   page over the limit, stays.
 * - A page that lost its mark opens whatever it costs, except when the owner set `sync.cost_gate_min_usd`: then it
 *   counts like an approval hold (`queueUnmarkedPages`).
 * - The approval holds open always under `spend.posture tokenmax` and with a provider that bills nothing. Otherwise they
 *   open while everything the brain holds this way, plus what it already opened unasked, costs at most
 *   RELEASE_UNASKED_USD, or `sync.cost_gate_min_usd` when the owner set that. An unknown price asks. A closed day of a
 *   conversation (`archive_open_day`, unchanged for two days) opens whatever the amount: it was only waiting for its
 *   day to end.
 * - Once the amount was too much and the question stands, its pages wait for the answer: approving one source never opens
 *   the rest because that is cheap by itself. The limit has to reach what was asked about. Once none of those pages waits
 *   any more, approved or deleted, the question is over: pages held since are judged by their own amount and asked about anew.
 * - `call_import`, `paid_calls_off`, a sampled junk hold and a page at its spend cap are never touched. The run's, the
 *   source's, the day's and the page's spending limits meter what is opened like every other page.
 *
 * It opens in portions (RELEASE_PORTION_CHUNKS), the shortest page first, and nothing while an earlier portion still
 * waits (for a day at most), so ordinary new work and short pages never queue behind one very long page. A run with an
 * agreed price leaves what it opens to the next run, and a job the user queued opens nothing. An opened page keeps a
 * budget row (`open`, reason `released`): the archive's frontmatter marker holds a page only while it has no row.
 *
 * Where it must ask, RELEASE_ASK_KEY keeps the amount, the most it ever came to (`asked_usd`) and when it was last
 * asked (`asked_at`), and the user's agent is told once (`takeReleaseAskNotice`).
 */
import type { BrainEngine } from './engine.ts';
import type { Notice } from './agent-output.ts';
import { formatUsdAmount } from './budget/format-usd.ts';
import { effectiveEmbeddingRatePerMTok } from './budget/reservation-cost.ts';
import { loadPricingOverrides } from './budget/budget-tracker.ts';
import { STDIO_MEMBER_KEY } from './access/caller.ts';
import { ASK_ABOVE_KEY, askAboveUsd } from './ask-above.ts';
import { embeddingsDisabled } from './embedding-disabled.ts';
import { EMBED_SKIP_KEY } from './embed-skip.ts';
import { HELD_DOCS, approvalAmount, approvalBasis } from './held-embedding-action.ts';
import { effectiveBytesBlock } from './import-screen.ts';
import { currentEmbeddingSignature } from './embedding.ts';
import { PAGE_HOLD_MARKER_SQL } from './engine-sql/page-embedding-budget.ts';
import { AMOUNT_HOLD_REASONS, OLD_SIZE_MARK_HOLD, OPEN_DAY_HOLD_REASON, RELEASABLE_HOLD_REASONS, RELEASED_REASON } from './page-embedding-budget.ts';
import { pageBodyBytesSql } from './page-size-policy.ts';
import { embeddingWriteTarget } from './page-state/projections.ts';
import { maintenanceAttribution, type WriteAttribution } from './persistence/attribution.ts';
import { setMemberAttribution, withCoordinatedWrite, withTrustKeep, withWriteAttribution } from './persistence/context.ts';
import { readManagedMode } from './persistence/managed-mode.ts';
import { SYNC_IMPORT_PROVENANCE_OP } from './persistence/sync-holds.ts';
import { CONTENT_FLAG_KEY } from './quarantine.ts';
import { quoteIdentifier } from './search/embedding-column.ts';
import { readServesPolicy } from './search/private-visibility.ts';
import { chunkGenerationFilter } from './search/safe-chunks.ts';
import { resolveSpendPosture } from './spend-posture.ts';

/** What a brain without `tokenmax` may embed unasked of what was held for approval, all runs together. */
export const RELEASE_UNASKED_USD = 5;
/** Passages opened at a time; a longer page is opened alone. */
export const RELEASE_PORTION_CHUNKS = 5_000;
/** Bookkeeping: what was opened unasked so far, in USD. */
export const RELEASED_USD_KEY = 'embedding.released_unasked_usd';
/** Bookkeeping: what still needs the user's yes, and who was told. */
export const RELEASE_ASK_KEY = 'embedding.release_ask';
/** A page with no chunk rows yet is counted by its size. */
const CHARS_PER_CHUNK = 2_000;
const PAGES_PER_CALL = 2_000;
const TOLD_CAP = 200;

/** SQL over a `pages` row aliased `alias`: it carries the size gate's own mark and fits under the block in `$param`. */
export function outdatedSizeMarkSql(alias: string, param: string): string {
  return `(${alias}.frontmatter ? '${EMBED_SKIP_KEY}' AND ${alias}.frontmatter->'${EMBED_SKIP_KEY}'->>'reason' = 'oversized' AND ${pageBodyBytesSql(alias)} <= ${param}::bigint)`;
}

export interface EmbeddingRelease {
  /** Pages an embed run may send now that it could not before. */
  pages: number;
  passages: number;
  est_usd: number;
  /** Outdated size marks taken off, a page that stays held included. */
  marks: number;
  /** What still needs the user's yes, or null. */
  ask: ReleaseAsk | null;
}
export interface ReleaseAsk { pages: number; passages: number; est_usd: number | null }

interface Waiting { id: number; source_id: string; slug: string; marked: boolean; hold: string | null; limited: boolean; aged: boolean; chunks: number; chars: number; asked: boolean; read_at: string }

const NOTHING: EmbeddingRelease = { pages: 0, passages: 0, est_usd: 0, marks: 0, ask: null };

/** `asked`: the page already waited at `askedAt`. `read_at`: when this list was read, by the database's clock. */
async function readWaiting(tx: BrainEngine, block: number, column: string, askedAt: string | null = null): Promise<Waiting[]> {
  const rows = await tx.executeRaw<Waiting>(`WITH waiting AS (
      SELECT p.id FROM pages p WHERE p.deleted_at IS NULL AND ${outdatedSizeMarkSql('p', '$1')}
      UNION SELECT b.page_id FROM page_embedding_budget b WHERE b.state = 'held' AND b.reason = ANY($2::text[]))
    SELECT p.id::int AS id, p.source_id, p.slug, COALESCE(${outdatedSizeMarkSql('p', '$1')}, false) AS marked,
      CASE WHEN b.page_id IS NULL THEN ${PAGE_HOLD_MARKER_SQL} WHEN b.state = 'held' THEN b.reason END AS hold, COALESCE(b.state <> 'open', false) AS limited,
      COALESCE(GREATEST(b.updated_at, p.updated_at) < now() - interval '2 days', false) AS aged,
      CASE WHEN w.rows > 0 THEN w.chunks ELSE CEIL(COALESCE(${pageBodyBytesSql('p')}, 0)::numeric / ${CHARS_PER_CHUNK}) END::int AS chunks,
      CASE WHEN w.rows > 0 THEN w.chars ELSE COALESCE(${pageBodyBytesSql('p')}, 0) END::float8 AS chars,
      COALESCE(COALESCE(b.updated_at, p.updated_at) <= $3::text::timestamptz, false) AS asked, statement_timestamp()::text AS read_at
    FROM waiting JOIN pages p ON p.id = waiting.id JOIN sources s ON s.id = p.source_id
      LEFT JOIN page_embedding_budget b ON b.page_id = p.id
      CROSS JOIN LATERAL (SELECT count(*) AS rows, count(*) FILTER (WHERE cc.${column} IS NULL) AS chunks,
          COALESCE(sum(length(cc.chunk_text)) FILTER (WHERE cc.${column} IS NULL), 0) AS chars
        FROM content_chunks cc WHERE cc.page_id = p.id AND ${chunkGenerationFilter('p', 'cc')}) w
    WHERE p.deleted_at IS NULL AND NOT s.archived
      AND (NOT (COALESCE(p.frontmatter, '{}'::jsonb) ? '${EMBED_SKIP_KEY}') OR ${outdatedSizeMarkSql('p', '$1')})
    ORDER BY 8, 1`, [block, RELEASABLE_HOLD_REASONS, askedAt]);
  return rows.map(row => ({ ...row, chunks: Number(row.chunks), chars: Number(row.chars) }));
}

/** Pages that wait only behind an outdated size mark: no hold lists them, and an ordinary run opens them by itself. Null when there are none. */
export async function readOutdatedMarks(engine: BrainEngine, sourceId?: string): Promise<ReleaseAsk | null> {
  if (await embeddingsDisabled(engine)) return null;
  const column = quoteIdentifier((await embeddingWriteTarget(engine)).column.name);
  const pages = (await readWaiting(engine, await effectiveBytesBlock(engine), column)).filter(page => page.marked && page.hold === null && !page.limited && (!sourceId || page.source_id === sourceId));
  if (!pages.length) return null;
  const { price } = await unaskedLimit(engine);
  return { pages: pages.length, passages: pages.reduce((sum, page) => sum + page.chunks, 0), est_usd: price(pages.reduce((sum, page) => sum + page.chars, 0)) };
}

/** Passages of an earlier portion that no run has embedded yet. After a day a portion stops counting, so a page the provider keeps refusing never blocks the rest. */
async function readOpened(tx: BrainEngine, column: string): Promise<number> {
  const [row] = await tx.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM page_embedding_budget b JOIN pages p ON p.id = b.page_id
      JOIN sources s ON s.id = p.source_id JOIN content_chunks cc ON cc.page_id = p.id
    WHERE b.state = 'open' AND b.reason = '${RELEASED_REASON}' AND b.updated_at > now() - interval '1 day'
      AND p.deleted_at IS NULL AND NOT s.archived AND cc.${column} IS NULL AND ${chunkGenerationFilter('p', 'cc')}`);
  return Number(row?.n ?? 0);
}

/**
 * Takes the outdated size mark off these pages and keeps them searchable: a sealed page with chunks is sealed again,
 * because its text is the same. One with no chunks stays unsealed, so the chunkless-page safety net chunks it. Returns
 * the ids it changed; a page that changed since it was listed keeps its mark.
 *
 * What proves that the page and its file agree moves to the new revision: sync's record of the import, or, while sync has
 * none (a saved file Git doesn't hold yet), the request that wrote the page and its Git effect. Without it a later edit of
 * the file reads as an edit on both sides. The page's fact extraction and mention links, queued or already done, move along
 * too, because a job for the old revision ends as superseded. A page whose file is still being published, or whose facts or
 * links are being queued right now, keeps its mark until the next run.
 */
export async function clearOutdatedSizeMarks(tx: BrainEngine, pages: ReadonlyArray<{ id: number; source_id: string; slug: string }>, block: number): Promise<number[]> {
  if (!pages.length) return [];
  const managed = await readManagedMode(tx, { refusal: { subject: 'embedding release' } });
  const attribution = await maintenanceAttribution(tx);
  const { readRevisionAttestations } = await import('./persistence/sync-pass.ts');
  const write = () => withTrustKeep(tx, ['pages'], async () => {
    await tx.lockPageKeys(pages.map(page => ({ sourceId: page.source_id, slug: page.slug })));
    const ids = pages.map(page => page.id);
    const own = `e.request_id = p.revision_write_request_id AND e.revision = p.knowledge_revision AND e.kind IN ('facts-backstop', 'links') AND e.state <> 'committed'`;
    // Page keys first, then the effect rows, as the effect worker locks them. A row it is claiming right now is skipped, and its page is busy.
    const locked = await tx.executeRaw<{ id: string }>(`SELECT e.id::text AS id FROM persistence_effects e JOIN pages p ON ${own} WHERE p.id = ANY($1::int[]) ORDER BY e.id FOR UPDATE OF e SKIP LOCKED`, [ids]);
    const listed = await tx.executeRaw<{ id: number; revision: string; sealed: boolean; source_id: string; incarnation: string; request: string | null; source_path: string | null; recorded: boolean; writer_kind: string | null; writer_id: string | null; publishing: boolean; busy: boolean; body_generation: number | null }>(`-- chunk-visibility-ok: asks only whether the page has any chunk, never reads one
      SELECT p.id::int AS id, p.knowledge_revision::text AS revision, p.source_id, s.incarnation::text AS incarnation, p.revision_write_request_id::text AS request, p.source_path,
        p.revision_principal_kind AS writer_kind, p.revision_principal_id AS writer_id,
        EXISTS (SELECT 1 FROM persistence_effects e WHERE e.request_id = p.revision_write_request_id AND e.kind = 'git' AND e.state IN ('queued', 'running')) AS publishing,
        EXISTS (SELECT 1 FROM persistence_effects e WHERE ${own} AND (e.state = 'running' OR e.id::text <> ALL($4::text[]))) AS busy, p.body_generation,
        EXISTS (SELECT 1 FROM op_checkpoints o WHERE o.op = $3 AND o.fingerprint = p.source_id || ':' || s.incarnation::text || ':' || p.id::text AND o.completed_keys->0->>'revision' = p.knowledge_revision::text) AS recorded,
        ((p.text_projection_revision = p.knowledge_revision) IS TRUE AND EXISTS (SELECT 1 FROM content_chunks cc WHERE cc.page_id = p.id)) AS sealed
      FROM pages p JOIN sources s ON s.id = p.source_id WHERE p.id = ANY($1::int[]) AND p.deleted_at IS NULL AND ${outdatedSizeMarkSql('p', '$2')}`, [ids, block, SYNC_IMPORT_PROVENANCE_OP, locked.map(row => row.id)]);
    const idle = listed.filter(row => !row.busy);
    const attested = new Set<number>();
    for (const { source_id, incarnation } of new Map(idle.map(row => [row.source_id, row])).values()) {
      const rows = idle.filter(row => row.source_id === source_id && row.request && !row.recorded && !row.publishing).map(row => ({ pageId: row.id, requestId: row.request, revision: row.revision, sourcePath: row.source_path }));
      if (rows.length) for (const page of await readRevisionAttestations(tx, source_id, incarnation, rows)) if (page.arm1 || page.attested_hash) attested.add(Number(page.page_id));
    }
    const before = idle.filter(row => row.recorded || !row.publishing);
    const found = before.map(row => row.id), changed = JSON.stringify(before.map(({ id, revision, request }) => ({ id, revision, request })));
    if (!found.length) return found;
    const takeOff = (ids: number[]) => tx.executeRaw(`UPDATE pages p SET frontmatter = CASE WHEN p.frontmatter->'${CONTENT_FLAG_KEY}'->>'reason' = 'oversized'
        THEN p.frontmatter - '${EMBED_SKIP_KEY}' - '${CONTENT_FLAG_KEY}' ELSE p.frontmatter - '${EMBED_SKIP_KEY}' END,
      content_author = p.content_author, content_author_hash = p.content_author_hash WHERE p.id = ANY($1::int[])`, [ids]);
    for (const row of before.filter(row => attested.has(row.id))) {
      await setMemberAttribution(tx, { requestId: row.request, principal: { kind: row.writer_kind ?? '', id: row.writer_id ?? '' } } as WriteAttribution);
      await takeOff([row.id]);
      await tx.executeRaw(`UPDATE persistence_effects e SET revision = p.knowledge_revision FROM pages p
        WHERE p.id = $1 AND e.request_id = $2::uuid AND e.kind = 'git' AND e.revision = $3::uuid AND set_config('gbrain.persistence_protocol','2',true)='2'`, [row.id, row.request, row.revision]);
    }
    if (attested.size) await setMemberAttribution(tx, attribution);
    const rest = found.filter(id => !attested.has(id));
    if (rest.length) await takeOff(rest);
    const sealed = before.filter(row => row.sealed).map(row => row.id);
    if (sealed.length) await tx.executeRaw('UPDATE pages SET text_projection_revision = knowledge_revision WHERE id = ANY($1::int[])', [sealed]);
    await tx.executeRaw(`UPDATE write_gate_receipts r SET acknowledged_revision = p.knowledge_revision::text
      FROM jsonb_to_recordset($1::text::jsonb) AS c(id int, revision text) JOIN pages p ON p.id = c.id
      WHERE r.target_table = 'pages' AND r.target_id = c.id::text AND r.acknowledged_revision = c.revision`, [changed]);
    await tx.executeRaw(`UPDATE op_checkpoints o SET completed_keys = jsonb_set(o.completed_keys, '{0,revision}', to_jsonb(p.knowledge_revision::text))
      FROM jsonb_to_recordset($1::text::jsonb) AS c(id int, revision text) JOIN pages p ON p.id = c.id JOIN sources s ON s.id = p.source_id
      WHERE o.op = $2 AND o.fingerprint = p.source_id || ':' || s.incarnation::text || ':' || p.id::text AND o.completed_keys->0->>'revision' = c.revision`, [changed, SYNC_IMPORT_PROVENANCE_OP]);
    await carryDerivedWork(tx, before, changed);
    return found;
  });
  const sources = [...new Set(pages.map(page => page.source_id))].sort();
  return managed ? withCoordinatedWrite(tx, sources, write, attribution) : withWriteAttribution(tx, attribution, write);
}

/** What was queued or recorded for the page's old revision holds for the new one: the text is the same. A job a race still misses is queued again from the facts coverage row. */
async function carryDerivedWork(tx: BrainEngine, before: ReadonlyArray<{ id: number; revision: string; body_generation: number | null }>, changed: string): Promise<void> {
  await tx.executeRaw(`UPDATE persistence_effects e SET revision = p.knowledge_revision
    FROM jsonb_to_recordset($1::text::jsonb) AS c(id int, revision uuid, request uuid) JOIN pages p ON p.id = c.id
    WHERE e.request_id = c.request AND e.revision = c.revision AND e.kind IN ('facts-backstop', 'links') AND e.state <> 'committed' AND set_config('gbrain.persistence_protocol','2',true)='2'`, [changed]);
  await tx.executeRaw(`UPDATE minion_jobs j SET data = jsonb_set(j.data, '{revision}', to_jsonb(p.knowledge_revision::text))
    FROM jsonb_to_recordset($1::text::jsonb) AS c(id int, revision text) JOIN pages p ON p.id = c.id
    WHERE j.name = 'facts-absorb' AND j.status IN ('waiting', 'delayed', 'paused', 'waiting-children', 'active') AND j.data->>'page_id' = c.id::text AND j.data->>'revision' = c.revision`, [changed]);
  const { advanceCoverageOnFactsFenceRewriteSql } = await import('./engine-sql/derived-coverage.ts');
  const { isMissingDerivedCoverageSchemaError } = await import('./facts/durable-coverage.ts');
  const covered = await tx.executeRaw<{ id: number; revision: string }>(`SELECT p.id::int AS id, p.knowledge_revision::text AS revision FROM pages p
    WHERE p.id = ANY($1::int[]) AND EXISTS (SELECT 1 FROM page_extraction_state s WHERE s.page_id = p.id AND s.pipeline = 'facts_backstop')`, [before.map(row => row.id)]);
  const prior = new Map(before.map(row => [row.id, row]));
  for (const { id, revision } of covered) {
    const { revision: previousRevision, body_generation } = prior.get(id)!, generation = body_generation === null ? null : Number(body_generation);
    await advanceCoverageOnFactsFenceRewriteSql(tx, { pageId: id, readRevision: revision, bodyGeneration: generation, previousRevision, previousBodyGeneration: generation,
      inTransaction: true, lockedPage: { id, knowledgeRevision: revision, deletedAt: null } }).catch(error => { if (!isMissingDerivedCoverageSchemaError(error)) throw error; });
  }
}

/** The amount the owner set to be asked above; null when he set none, or never wants to be asked. */
async function ownerAskAbove(engine: BrainEngine): Promise<number | null> {
  const set = await engine.getConfig(ASK_ABOVE_KEY);
  if (set === null || set === undefined || set.trim() === '' || await resolveSpendPosture(engine) === 'tokenmax') return null;
  const usd = await askAboveUsd(engine, 0);
  return usd === Infinity ? null : usd;
}

/**
 * A page that lost its outdated mark joins the queue: opened, or, when the owner set an amount to be asked above, under a
 * hold that opens by itself while everything held stays within it. One its importer holds gets that hold as a row, so the
 * question, `--held` and doctor see it. A page that already has a row keeps it.
 */
export async function queueUnmarkedPages(engine: BrainEngine, ids: readonly number[]): Promise<void> {
  if (!ids.length) return;
  const [state, reason] = await ownerAskAbove(engine) === null ? ['open', RELEASED_REASON] : ['held', OLD_SIZE_MARK_HOLD];
  await engine.executeRaw(`INSERT INTO page_embedding_budget (page_id, state, reason, embedding_signature) SELECT p.id, CASE WHEN m.hold IS NULL THEN $2 ELSE 'held' END, COALESCE(m.hold, $3), $4
    FROM pages p CROSS JOIN LATERAL (SELECT ${PAGE_HOLD_MARKER_SQL} AS hold) m WHERE p.id = ANY($1::int[]) ON CONFLICT (page_id) DO NOTHING`, [ids, state, reason, currentEmbeddingSignature()]);
}

/** What the holds may cost without a question. `owned`: the owner set that amount. */
async function unaskedLimit(engine: BrainEngine): Promise<{ limit: number; owned: boolean; price: (chars: number) => number | null }> {
  const basis = await approvalBasis();
  if (basis.free) return { limit: Infinity, owned: false, price: () => 0 };
  const rate = basis.model === null ? null : effectiveEmbeddingRatePerMTok(engine, basis.model, await loadPricingOverrides(engine) ?? {});
  const price = (chars: number) => rate === null ? null : rate === 0 ? 0 : Math.max(approvalAmount(chars, basis).est_usd, chars / basis.charsPerToken * rate / 1_000_000);
  if (rate === 0 || await resolveSpendPosture(engine) === 'tokenmax') return { limit: Infinity, owned: false, price };
  const set = await engine.getConfig(ASK_ABOVE_KEY), owner = await ownerAskAbove(engine);
  if (owner !== null) return { limit: owner, owned: true, price };
  return { limit: set?.trim() ? Infinity : RELEASE_UNASKED_USD, owned: false, price };
}

/**
 * Opens the next portion (module docs), in one transaction: two runs at once open one portion, and the money count moves
 * with the holds. `sourceId` opens only that source's pages; the amount is always the whole brain's.
 */
export async function releaseWaitingEmbeddings(engine: BrainEngine, opts: { sourceId?: string; assertOwned?: (tx?: BrainEngine) => Promise<void> } = {}): Promise<EmbeddingRelease> {
  if (await embeddingsDisabled(engine)) return NOTHING;
  const block = await effectiveBytesBlock(engine);
  const { limit, owned, price } = await unaskedLimit(engine);
  return engine.transaction(async tx => {
    const [lock] = await tx.executeRaw<{ held: boolean }>("SELECT pg_try_advisory_xact_lock(hashtext('gbrain:embedding-release')) AS held");
    if (lock?.held !== true) return NOTHING;
    const column = quoteIdentifier((await embeddingWriteTarget(tx)).column.name);
    const askedBefore = await tx.getConfig(RELEASE_ASK_KEY), question = readAsk(askedBefore);
    const waiting = await readWaiting(tx, block, column, question?.asked_at);
    if (!waiting.length) {
      if (askedBefore) await tx.unsetConfig(RELEASE_ASK_KEY);
      return NOTHING;
    }
    const opensByAmount = (page: Waiting) => page.hold !== null && AMOUNT_HOLD_REASONS.includes(page.hold);
    const amountHeld = waiting.filter(opensByAmount);
    const chars = amountHeld.reduce((sum, page) => sum + page.chars, 0);
    const spent = Number(await tx.getConfig(RELEASED_USD_KEY) ?? 0) || 0;
    const usd = price(chars);
    // A standing question is answered by the user, not by what is left of it after he approved one source. It stands while a page it was about waits.
    const standing = amountHeld.some(page => page.asked && page.chunks > 0) ? question : null;
    const asked = Math.max(standing?.asked_usd ?? 0, usd === null ? 0 : spent + usd);
    const unasked = limit === Infinity || (usd !== null && asked <= limit);
    const opens = (page: Waiting) => opensByAmount(page) ? unasked : page.hold === OPEN_DAY_HOLD_REASON ? page.aged : page.hold === null && !page.limited && !owned;

    const inScope = waiting.filter(page => !opts.sourceId || page.source_id === opts.sourceId);
    const already = await readOpened(tx, column);
    const portion: Waiting[] = [];
    let passages = 0;
    for (const page of inScope.filter(opens).slice(0, PAGES_PER_CALL)) {
      if (already + passages + page.chunks > RELEASE_PORTION_CHUNKS && already + passages > 0) break;
      portion.push(page);
      passages += page.chunks;
    }
    const marked = [...portion.filter(page => page.marked), ...inScope.filter(page => page.marked && !opens(page)).slice(0, PAGES_PER_CALL)];
    await opts.assertOwned?.(tx);
    const cleared = new Set(await clearOutdatedSizeMarks(tx, marked, block));
    await queueUnmarkedPages(tx, marked.filter(page => !opens(page) && cleared.has(page.id)).map(page => page.id));
    const openable = portion.filter(page => !page.marked || cleared.has(page.id));
    const rows = openable.length ? await tx.executeRaw<{ page_id: number }>(`INSERT INTO page_embedding_budget (page_id, state, reason, embedding_signature) SELECT unnest($1::int[]), 'open', '${RELEASED_REASON}', $3
      ON CONFLICT (page_id) DO UPDATE SET state = 'open', reason = '${RELEASED_REASON}', updated_at = now(),
        embedding_signature = CASE WHEN page_embedding_budget.spent_usd = 0 AND page_embedding_budget.reserved_usd = 0 THEN EXCLUDED.embedding_signature ELSE page_embedding_budget.embedding_signature END
      WHERE page_embedding_budget.state = 'open' OR (page_embedding_budget.state = 'held' AND page_embedding_budget.reason = ANY($2::text[]))
      RETURNING page_id::int AS page_id`, [openable.map(page => page.id), RELEASABLE_HOLD_REASONS, currentEmbeddingSignature()]) : [];
    const now = new Set(rows.map(row => Number(row.page_id))), opened = openable.filter(page => now.has(page.id));
    const booked = price(opened.filter(opensByAmount).reduce((sum, page) => sum + page.chars, 0)) ?? 0;
    if (booked > 0 && limit !== Infinity) await tx.setConfig(RELEASED_USD_KEY, String(spent + booked));

    const ask: ReleaseAsk | null = unasked || !amountHeld.length ? null
      : { pages: amountHeld.length, passages: amountHeld.reduce((sum, page) => sum + page.chunks, 0), est_usd: usd };
    if (ask) await tx.setConfig(RELEASE_ASK_KEY, JSON.stringify({ ...ask, asked_usd: asked, asked_at: standing?.asked_at ?? waiting[0]!.read_at, told: standing?.told ?? [] }));
    else if (askedBefore) await tx.unsetConfig(RELEASE_ASK_KEY);
    await opts.assertOwned?.(tx);
    return { pages: opened.length, passages: opened.reduce((sum, page) => sum + page.chunks, 0), est_usd: price(opened.reduce((sum, page) => sum + page.chars, 0)) ?? 0, marks: cleared.size, ask };
  });
}

/** `releaseWaitingEmbeddings` for a stale run: one line on stderr, and a failure is a line too, never the run's. */
export async function releaseForStaleRun(engine: BrainEngine, opts: Parameters<typeof releaseWaitingEmbeddings>[1] = {}): Promise<EmbeddingRelease> {
  try {
    const release = await releaseWaitingEmbeddings(engine, opts);
    if (release.pages) process.stderr.write(`[embed] ${release.pages} page(s) saved earlier (${release.passages} passages, about ${formatUsdAmount(release.est_usd)}) no longer wait and are embedded in ordinary runs.\n`);
    return release;
  } catch (error) {
    await opts?.assertOwned?.();
    process.stderr.write(`[embed] Pages that wait for embedding were not looked at in this run (${error instanceof Error ? error.message.split('\n')[0] : String(error)}); the next run tries again.\n`);
    return NOTHING;
  }
}

function readAsk(raw: string | null | undefined): (ReleaseAsk & { asked_usd: number; asked_at: string | null; told: string[] }) | null {
  if (!raw) return null;
  try {
    const ask = JSON.parse(raw) as Partial<ReleaseAsk> & { asked_usd?: unknown; asked_at?: unknown; told?: unknown };
    if (typeof ask.pages !== 'number' || typeof ask.passages !== 'number') return null;
    return { pages: ask.pages, passages: ask.passages, est_usd: typeof ask.est_usd === 'number' ? ask.est_usd : null, asked_usd: typeof ask.asked_usd === 'number' ? ask.asked_usd : 0, asked_at: typeof ask.asked_at === 'string' ? ask.asked_at : null, told: Array.isArray(ask.told) ? ask.told.map(String) : [] };
  } catch { // silent-read-ok: a damaged bookkeeping row is written again by the next stale run
    return null;
  }
}

/** What still needs the user's yes, as the last stale run left it; null when nothing does. */
export async function readReleaseAsk(engine: BrainEngine): Promise<ReleaseAsk | null> {
  return readAsk(await engine.getConfig(RELEASE_ASK_KEY));
}

const NOTICE_EVERY_MS = 10 * 60_000;
const looked = new WeakMap<BrainEngine, Map<string, number>>();

async function servesOnePerson(engine: BrainEngine): Promise<boolean> {
  return !await engine.getConfig('access.owner_member') && !await engine.getConfig(STDIO_MEMBER_KEY) && !(await readServesPolicy(engine)).several;
}

/** What still waits for a yes now: the owner may have approved some of it since the last stale run. Null when nothing does that was asked about at `askedAt`. */
async function readAmountHeld(engine: BrainEngine, askedAt: string | null): Promise<(ReleaseAsk & { asked_at: string }) | null> {
  const column = quoteIdentifier((await embeddingWriteTarget(engine)).column.name);
  const held = (await readWaiting(engine, await effectiveBytesBlock(engine), column, askedAt)).filter(page => page.hold !== null && AMOUNT_HOLD_REASONS.includes(page.hold) && page.chunks > 0);
  if (!held.length || (askedAt && !held.some(page => page.asked))) return null;
  const { price } = await unaskedLimit(engine);
  return { pages: held.length, passages: held.reduce((sum, page) => sum + page.chunks, 0), est_usd: price(held.reduce((sum, page) => sum + page.chars, 0)), asked_at: held[0]!.read_at };
}

/** The question in the ask row, once for each connected agent, with what waits at that moment; looks at most every ten minutes for each. With `noOwner`, only while the brain names no owner, serves one person and binds its local connection to nobody. */
export async function takeReleaseAskNotice(engine: BrainEngine, agent: string, now = Date.now(), noOwner = false): Promise<Notice | null> {
  const seen = looked.get(engine) ?? new Map<string, number>();
  if (now - (seen.get(agent) ?? -Infinity) < NOTICE_EVERY_MS) return null;
  looked.set(engine, seen.set(agent, now));
  const ask = readAsk(await engine.getConfig(RELEASE_ASK_KEY));
  if (!ask || ask.told.includes(agent) || (noOwner && !await servesOnePerson(engine))) return null;
  const waits = await readAmountHeld(engine, ask.asked_at);
  if (!waits) {
    await engine.unsetConfig(RELEASE_ASK_KEY);
    return null;
  }
  Object.assign(ask, waits);
  await engine.setConfig(RELEASE_ASK_KEY, JSON.stringify({ ...ask, told: [...ask.told, agent].slice(-TOLD_CAP) }));
  const cost = ask.est_usd === null ? 'an unknown amount (the embedding model has no price)' : `about ${formatUsdAmount(ask.est_usd)}`;
  const what = `${ask.pages} saved page(s) with ${ask.passages} passages`;
  return { code: 'embedding_waits_for_approval', kind: 'ask',
    why: `${what} are found by their words but not by meaning yet. Embedding them costs ${cost}. GBrain asks before it spends more than a set amount on them, so they wait for the user's yes. This is said once.`,
    fix: { argv: ['gbrain', 'embed', '--held', '--dry-run'], ask_user: true, consent: [], actor: 'user', requires_exclusive: false,
      why: 'Lists the waiting pages and the approve command for each source; it changes nothing and spends nothing.',
      user_message: `${what} can't be found by meaning yet. Sending them to your embedding provider costs ${cost}. Do you want that? gbrain embed --held --dry-run lists them with the command for each source.`,
      verify: { argv: ['gbrain', 'doctor', '--only', 'partial_embedding', '--json'] }, docs: HELD_DOCS } };
}
