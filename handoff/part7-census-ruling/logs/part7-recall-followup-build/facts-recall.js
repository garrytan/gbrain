import { rederiveHiddenSql } from "../eligibility/sql.ts";
import { CONVERSATION_SLOT_SQL } from "../chronicle/ontology.ts";
import { SCOPED_SLOT_BASES } from "../facts/slots.ts";
import { RETRACTION } from "../search/saved-facts-match.ts";
import { VECTOR_EXTENSION_VERSION_SQL } from "../search/vector-statement.ts";
import { withVectorSettings } from "../search/vector-settings.ts";
import { supportsHnswIterativeScan } from "../vector-index.ts";
import { renderFragment, sqlFragment, trustedSql } from "./fragment.ts";
import {
  FACT_POOL_COLUMNS,
  poolWhere,
  relevanceSimilarity
} from "./facts-trust.ts";
import { pageReadFilter } from "../search/read-policy-sql.ts";
import { memberFactAdmitSql } from "../access/member-facts.ts";
const RECALL_COLUMNS = FACT_POOL_COLUMNS.replace("f.dimension, f.value_hash", "f.dimension, f.value, f.value_hash");
function conversationSlotSql() {
  return CONVERSATION_SLOT_SQL;
}
export const CALLED_OFF = String.raw`rumour|rumor|called off|cancelled|canceled|fell through|not happening|never happened|no longer planned`;
export const CALL_OFF_SQL = String.raw`\m(${RETRACTION}|${CALLED_OFF})\M`;
export const CALL_OFF_DEPTH = 50;
export async function readFactsEmbeddingColumn(raw) {
  const [row] = await raw(`SELECT t.typname AS type, a.atttypmod AS dims FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid
     WHERE a.attrelid = to_regclass('facts') AND a.attname = 'embedding' AND NOT a.attisdropped`);
  return row ?? null;
}
export async function listFactSourcePages(raw, ids) {
  if (!ids.length)
    return [];
  const { text, params } = renderFragment(sqlFragment`SELECT f.id, p.id AS page_id, p.slug, p.title, p.type FROM facts f
       JOIN pages p ON p.source_id = f.source_id AND p.slug = f.source_markdown_slug AND p.deleted_at IS NULL AND ${trustedSql(rederiveHiddenSql("pages", "p"))}
       WHERE f.id = ANY(${[...ids]}::bigint[]) AND f.source_markdown_slug IS DISTINCT FROM f.entity_slug`);
  const rows = await raw(text, params);
  return rows.map((r) => ({ id: Number(r.id), page_id: Number(r.page_id), slug: r.slug, title: r.title, type: r.type }));
}
export async function listFactHoldingRefs(raw, ids) {
  if (!ids.length)
    return [];
  const rows = await raw("SELECT id, source_id, source_markdown_slug AS slug, entity_slug FROM facts WHERE id = ANY($1::bigint[])", [[...ids]]);
  return rows.map((r) => ({ ...r, id: Number(r.id) }));
}
export async function listTypedClaimFactsAtPages(raw, pageSlugs, entitySlugs) {
  const rows = await raw(`SELECT f.id, f.source_markdown_slug, f.source_id, f.entity_slug, f.claim_metric, f.claim_period, f.valid_from FROM facts f
     WHERE f.source_markdown_slug = ANY($1::text[]) AND f.entity_slug = ANY($2::text[]) AND f.claim_metric IS NOT NULL`, [[...pageSlugs], [...entitySlugs]]);
  return rows.map((r) => ({ ...r, id: Number(r.id) }));
}
export async function listNearestFacts(raw, transaction, q) {
  const v = q.vector;
  const cast = v.type === "halfvec" ? "::halfvec" : "::vector";
  const dimsMatch = q.declared ? sqlFragment`` : sqlFragment` AND vector_dims(f.embedding) = ${v.dims}`;
  const { text, params } = renderFragment(sqlFragment`SELECT ${trustedSql(RECALL_COLUMNS)}, f.similarity FROM (
       SELECT ${trustedSql(RECALL_COLUMNS)}, ${relevanceSimilarity(v)}, f.embedding <=> ${v.literal}${trustedSql(cast)} AS distance FROM facts f WHERE ${poolWhere(q.scope, q.filters)} AND f.embedding IS NOT NULL AND f.embedding_model = ${v.model}${dimsMatch}
        ORDER BY f.embedding <=> ${v.literal}${trustedSql(cast)} LIMIT ${q.limit}) f
       ORDER BY f.distance, f.id`);
  if (!q.hnswIterativeScan)
    return raw(text, params);
  const mode = q.hnswIterativeScan;
  return transaction(async (tx) => {
    const iterative = mode !== "off" && supportsHnswIterativeScan((await tx(VECTOR_EXTENSION_VERSION_SQL))[0]?.extversion);
    return withVectorSettings((s, vals) => tx(s, vals), iterative, q.limit, 20000, () => tx(text, params), undefined, mode);
  });
}
export async function listSlotRows(raw, scope, slots, opts) {
  const allowedSources = new Set(scope.sourceIds?.length ? scope.sourceIds : [scope.sourceId ?? "default"]);
  const scopedSlots = slots.filter((s) => allowedSources.has(s.source_id));
  if (!scopedSlots.length)
    return [];
  const includeScoped = opts?.includeScoped === true && scopedSlots.some((s) => SCOPED_SLOT_BASES.has(s.dimension));
  const slotSources = scopedSlots.map((s) => s.source_id), slotEntities = scopedSlots.map((s) => s.entity_slug), slotDimensions = scopedSlots.map((s) => s.dimension);
  const sources = [...new Set(slotSources)], entities = [...new Set(slotEntities)];
  const { text: where, params } = renderFragment(poolWhere(scope, { includeExpired: true }));
  const n = params.length;
  const matchText = includeScoped ? `EXISTS (
         SELECT 1 FROM unnest($${n + 1}::text[], $${n + 2}::text[], $${n + 3}::text[]) AS s(source_id, entity_slug, dimension)
         WHERE f.source_id = s.source_id AND f.entity_slug = s.entity_slug
           AND (f.dimension = s.dimension OR (s.dimension = ANY($${n + 6}::text[]) AND f.dimension LIKE s.dimension || ':%'))
       )` : `(f.source_id, f.entity_slug, f.dimension) IN (SELECT * FROM unnest($${n + 1}::text[], $${n + 2}::text[], $${n + 3}::text[]))`;
  const text = `WITH cand AS MATERIALIZED (
       SELECT f.* FROM facts f
       WHERE f.source_id = ANY($${n + 4}::text[]) AND f.entity_slug = ANY($${n + 5}::text[])
         AND f.expired_at IS NULL AND f.superseded_by IS NULL AND f.dimension IS NOT NULL AND f.value_hash IS NOT NULL
         AND COALESCE(f.dim_status, 'active') = 'active' AND ${conversationSlotSql()} AND f.source != ALL($2::text[])
         AND f.dimension = ANY($${n + 6}::text[])
         AND ${matchText}
     )
     SELECT ${RECALL_COLUMNS} FROM cand f
     WHERE ${where}
     ORDER BY f.valid_from, f.id`;
  params.push(slotSources, slotEntities, slotDimensions, sources, entities, includeScoped ? [...SCOPED_SLOT_BASES] : [...new Set(slotDimensions)]);
  const rows = await raw(text, params);
  return rows.map((r) => ({ ...r, id: Number(r.id) }));
}
export async function listPoolUnbackedKeys(raw, scope, keys, limit) {
  const { text, params } = renderFragment(sqlFragment`SELECT DISTINCT f.source_id COLLATE "C", f.entity_slug COLLATE "C" FROM facts f WHERE ${poolWhere(scope, undefined)} AND f.entity_slug = ANY(${[...keys]}::text[])
       AND NOT EXISTS (SELECT 1 FROM pages p WHERE p.source_id = f.source_id AND p.slug = f.entity_slug AND p.deleted_at IS NULL)
     ORDER BY f.source_id COLLATE "C", f.entity_slug COLLATE "C" LIMIT ${limit}`);
  return raw(text, params);
}
export async function listCallOffCueFacts(raw, scope, pairs) {
  const allowedSources = new Set(scope.sourceIds?.length ? scope.sourceIds : [scope.sourceId ?? "default"]);
  const scopedPairs = pairs.filter((p) => allowedSources.has(p.source_id));
  if (!scopedPairs.length)
    return [];
  const sources = [...new Set(scopedPairs.map((p) => p.source_id))], entities = [...new Set(scopedPairs.map((p) => p.entity_slug))];
  const { text: where, params } = renderFragment(poolWhere(scope, undefined));
  const n = params.length;
  const text = `WITH cand AS MATERIALIZED (
       SELECT f.* FROM facts f
       WHERE f.source_id = ANY($${n + 4}::text[]) AND f.entity_slug = ANY($${n + 5}::text[])
         AND f.expired_at IS NULL AND f.superseded_by IS NULL AND (f.valid_until IS NULL OR f.valid_until > now())
         AND f.source != ALL($2::text[]) AND f.valid_from IS NOT NULL
         AND (f.source_id, f.entity_slug) IN (SELECT * FROM unnest($${n + 2}::text[], $${n + 3}::text[]))
         AND f.fact ~* $${n + 1}
     )
     SELECT ${RECALL_COLUMNS} FROM (SELECT f.*, row_number() OVER (PARTITION BY f.source_id, f.entity_slug ORDER BY (CASE WHEN f.valid_from IS NULL OR f.valid_from > now() THEN f.created_at ELSE f.valid_from END) DESC, f.id DESC) AS call_off_rank
       FROM cand f WHERE ${where}) f
     WHERE f.call_off_rank <= $${n + 6}`;
  params.push(CALL_OFF_SQL, scopedPairs.map((p) => p.source_id), scopedPairs.map((p) => p.entity_slug), sources, entities, CALL_OFF_DEPTH);
  return raw(text, params);
}
export async function listPoolEntityPairs(raw, scope, filters) {
  const { text, params } = renderFragment(sqlFragment`SELECT DISTINCT f.source_id COLLATE "C", f.entity_slug COLLATE "C" FROM facts f WHERE ${poolWhere(scope, filters)} AND f.entity_slug IS NOT NULL ORDER BY f.source_id COLLATE "C", f.entity_slug COLLATE "C"`);
  return raw(text, params);
}
export async function listFactRowsByIds(raw, sourceIds, ids) {
  return raw("SELECT * FROM facts WHERE source_id = ANY($1::text[]) AND id = ANY($2::bigint[])", [[...sourceIds], [...ids]]);
}
export const FACT_WRITTEN_DATES_SQL = `SELECT id, to_char(COALESCE(valid_from, created_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS d FROM facts WHERE id = ANY($1::bigint[])`;
export async function readFactWrittenDates(raw, ids) {
  return raw(FACT_WRITTEN_DATES_SQL, [[...ids]]);
}
export async function readOwnMemberFactIds(raw, sourceId, ids) {
  const { text, params } = renderFragment(sqlFragment`SELECT id FROM facts WHERE id = ANY(${[...ids]}::bigint[]) AND source_id = ${sourceId} AND ${trustedSql(memberFactAdmitSql("facts"))}`);
  return raw(text, params);
}
export async function listPooledFactRows(raw, scope, filters, ids) {
  const { text, params } = renderFragment(sqlFragment`SELECT f.* FROM facts f WHERE ${poolWhere(scope, filters)} AND f.id = ANY(${[...ids]}::bigint[])`);
  return raw(text, params);
}
const READABLE_PAGE_SLUGS_HEAD = "SELECT p.slug FROM pages p WHERE p.source_id = $1 AND p.slug = ANY($2::text[]) AND ";
export async function listReadablePageSlugs(raw, sourceId, slugs, scope, limit) {
  if (!Number.isFinite(limit))
    throw new Error(`listReadablePageSlugs: limit must be a finite number, got ${limit}`);
  const params = [sourceId, [...slugs]];
  const filter = pageReadFilter("p", { ...scope, sourceId: undefined, sourceIds: undefined }, params, true);
  const rows = await raw(`${READABLE_PAGE_SLUGS_HEAD}${filter} LIMIT ${limit}`, params);
  return rows.map((r) => r.slug);
}
