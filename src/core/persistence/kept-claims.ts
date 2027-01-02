/**
 * Takes purged claims out of the owner's copies of deleted pages (kept-pages.ts). An ordered purge calls redactKeptClaims
 * after its tombstones are written, and keptClaimsSql is what its receipt counts afterwards.
 */
import { createHash } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import { mirroredFactTimelineDetails } from '../engine-sql/facts-purge.ts';
import { mirrorDetailSql } from '../engine-sql/timeline.ts';
import { escapeFenceCell } from '../fence-shared.ts';
import { dropPurgedFenceRows } from '../facts/purge-overlay.ts';
import { reasonNeedle } from '../facts/purge-verify.ts';
import { hasSetAside } from '../set-aside.ts';

type Sql = Pick<BrainEngine, 'executeRaw'>;

/** The fields of each copied row that hold what someone wrote; every other field is an id, a label or a number. A long page's text is in page_segment_texts, which cutSegments reads. */
const TEXT_FIELDS: Readonly<Record<string, readonly string[]>> = {
  pages: ['title', 'compiled_truth', 'timeline', 'frontmatter', 'truth_lead', 'timeline_lead', 'source_uri', 'write_origin', 'links_extract_failure', 'body_flags'],
  page_versions: ['title', 'compiled_truth', 'timeline', 'frontmatter', 'tags', 'change_reason', 'write_origin'],
  raw_data: ['source', 'data'], timeline_entries: ['source', 'summary', 'detail', 'write_origin'], tags: ['tag'], files: ['filename', 'metadata'],
  takes: ['claim', 'source', 'resolved_source', 'write_origin'],
  facts: ['fact', 'context', 'source', 'source_session', 'value', 'claim_metric', 'write_origin', 'source_window'],
  links: ['context'], page_aliases: ['alias_text', 'alias_norm'], slug_aliases: ['notes'], guest_marks: ['sender_label'],
  erased_claims: ['claim'],
  page_body_manifest: ['entry_state', 'protected_regions', 'facts_slots', 'outline'],
};
/** A shorter claim ("yes", "2024") would cut words out of unrelated text; its facts, takes and fence rows still go. */
const MIN_NEEDLE = 8;
const PURGED = '[purged]';

const needleForms = (claims: readonly string[]) => [...new Set(claims.map(claim => claim.trim()).filter(claim => claim.length >= MIN_NEEDLE)
  .flatMap(claim => [claim, escapeFenceCell(claim), reasonNeedle(claim)]))].filter(Boolean).sort((a, b) => b.length - a.length);
const likeJson = (text: string) => JSON.stringify(text).slice(1, -1);
/** Lowercase, the same way in JavaScript and in the database: PostgreSQL's lower() makes `İ` one letter where toLowerCase makes two, and neither treats every sigma alike. */
const folded = (text: string) => text.toLowerCase().replaceAll('ς', 'σ');
const foldedSql = (text: string) => `replace(lower(replace(${text}, 'İ', 'i\u0307')), 'ς', 'σ')`;
/** True where `text` states one of the claims in `param`. A claim is searched as written as well, for a database whose lower() leaves letters outside ASCII alone. */
const statesSql = (text: string, param: string) => `EXISTS (SELECT 1 FROM unnest(${param}::text[]) AS n WHERE strpos(${foldedSql(text)}, ${foldedSql('n')}) > 0)`;
const searched = (needles: readonly string[]) => [...new Set(needles.flatMap(needle => [needle, folded(needle)]))];

/** `text` without the claims, ignoring case. `sameSize` keeps its byte length and lines (a segment's text is cut by offsets). */
function cutClaims(text: string, needles: readonly string[], sameSize = false): string {
  const cut = (hit: string) => sameSize ? hit.split('\n').map(line => '*'.repeat(Buffer.byteLength(line))).join('\n') : PURGED;
  let out = text;
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- the claim is escaped in full, so the expression matches it literally
  for (const needle of needles) out = out.replace(new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu'), cut);
  // The expression misses a letter that grows when lowercased, such as `İ`; every other word of the text has to stay.
  for (const needle of needles) {
    const kept: string[] = [];
    let end = 0;
    for (const [from, to] of claimPlaces(out, needle)) { kept.push(out.slice(end, from), cut(out.slice(from, to))); end = to; }
    out = kept.join('') + out.slice(end);
  }
  return out;
}

/** Where `text` states the claim once both are lowercase, as offsets in `text`: each lowercase character keeps the place of the letter it came from. */
function claimPlaces(text: string, needle: string): Array<[number, number]> {
  const claim = folded(needle), places: Array<[number, number]> = [], at: number[] = [];
  if (!folded(text).includes(claim)) return places;
  let low = '', offset = 0;
  for (const letter of text) {
    const lower = folded(letter);
    low += lower;
    for (let i = 0; i < lower.length; i++) at.push(offset);
    offset += letter.length;
  }
  for (let i = low.indexOf(claim); i >= 0; i = low.indexOf(claim, i + claim.length)) {
    const from = at[i]!, last = at[i + claim.length - 1]!, to = last + String.fromCodePoint(text.codePointAt(last)!).length, before = places.at(-1);
    // Two claims can share one letter that grows.
    if (before && from < before[1]) before[1] = to; else places.push([from, to]);
  }
  return places;
}

const cutClaimsDeep = (value: unknown, needles: readonly string[]): unknown => typeof value === 'string' ? cutClaims(value, needles)
  : Array.isArray(value) ? value.map(item => cutClaimsDeep(item, needles))
    : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, item]) => [cutClaims(key, needles), cutClaimsDeep(item, needles)])) : value;

/**
 * True for a copy `k` of a long page whose text states one of the claims in `param`. The segments are joined
 * first, as they stood at each generation the copy holds, because a forced cut can fall inside a claim.
 */
const segmentedClaimSql = (param: string) => `EXISTS (SELECT 1 FROM (SELECT (m.data->>'gen_from')::bigint AS gen FROM kept_page_rows m WHERE m.kept_id = k.id AND m.tbl = 'page_body_manifest'
    UNION SELECT (m.data->>'gen_to')::bigint FROM kept_page_rows m WHERE m.kept_id = k.id AND m.tbl = 'page_body_manifest' AND m.data->>'gen_to' IS NOT NULL) g
  CROSS JOIN LATERAL (SELECT string_agg(s.data->>'body', '' ORDER BY (m.data->>'seq')::bigint) AS body FROM kept_page_rows m
    JOIN kept_page_rows s ON s.kept_id = m.kept_id AND s.tbl = 'page_segment_texts' AND s.data->>'sha256' = m.data->>'sha256'
    WHERE m.kept_id = k.id AND m.tbl = 'page_body_manifest' AND (m.data->>'gen_from')::bigint <= g.gen AND (m.data->>'gen_to' IS NULL OR (m.data->>'gen_to')::bigint > g.gen)) at_gen
  WHERE ${statesSql('at_gen.body', param)})`;

/** Masks the claims in a long page's segments, each generation read as one text. Returns how many segments changed. */
async function cutSegments(tx: Sql, keptId: number, needles: readonly string[]): Promise<number> {
  const entries = await tx.executeRaw<{ sha: string; from: number; to: number | null }>(`SELECT data->>'sha256' AS sha, (data->>'gen_from')::bigint AS from, (data->>'gen_to')::bigint AS to
    FROM kept_page_rows WHERE kept_id = $1 AND tbl = 'page_body_manifest' ORDER BY (data->>'seq')::bigint`, [keptId]);
  const segments = new Map((await tx.executeRaw<{ id: number; sha: string; body: string }>(`SELECT id, data->>'sha256' AS sha, data->>'body' AS body FROM kept_page_rows WHERE kept_id = $1 AND tbl = 'page_segment_texts'`, [keptId]))
    .map(row => [row.sha, { id: row.id, body: Buffer.from(row.body), changed: false }]));
  for (const gen of new Set(entries.flatMap(entry => entry.to === null ? [Number(entry.from)] : [Number(entry.from), Number(entry.to)]))) {
    const parts = entries.filter(entry => Number(entry.from) <= gen && (entry.to === null || Number(entry.to) > gen)).flatMap(entry => segments.get(entry.sha) ?? []);
    const text = Buffer.concat(parts.map(part => part.body)), masked = Buffer.from(cutClaims(text.toString(), needles, true));
    if (masked.equals(text)) continue;
    let at = 0;
    for (const part of parts) {
      const before = text.subarray(at, at + part.body.length), after = masked.subarray(at, at + part.body.length);
      at += part.body.length;
      // The same segment can stand twice in one text, cut in a different place each time.
      if (!before.equals(after)) { part.changed = true; for (let i = 0; i < after.length; i++) if (after[i] !== before[i]) part.body[i] = after[i]!; }
    }
  }
  let changed = 0;
  for (const [sha, part] of segments) {
    if (!part.changed) continue;
    changed++;
    const now = `\\x${createHash('sha256').update(part.body).digest('hex')}`;
    await tx.executeRaw(`UPDATE kept_page_rows SET data = data || jsonb_build_object('sha256', $2::text) WHERE kept_id = $1 AND tbl = 'page_body_manifest' AND data->>'sha256' = $3`, [keptId, now, sha]);
    await tx.executeRaw(`UPDATE kept_page_rows SET data = data || jsonb_build_object('sha256', $2::text, 'body', $3::text) WHERE id = $1`, [part.id, now, part.body.toString()]);
  }
  return changed;
}

/**
 * Removes purged claims from every copy of the source: their facts and takes, their rows in the page's fences, and their
 * text wherever a copy quotes it. The purge's tombstones must be written first. Returns the copied rows it changed or removed.
 */
export async function redactKeptClaims(tx: BrainEngine, sourceId: string, claims: readonly string[]): Promise<number> {
  await redactSetAside(tx, sourceId, claims);
  if (!claims.length || !(await tx.executeRaw('SELECT 1 FROM kept_pages WHERE source_id = $1 LIMIT 1', [sourceId])).length) return 0;
  const needles = needleForms(claims);
  const removed = await tx.executeRaw<{ kept_id: number }>(`DELETE FROM kept_page_rows r USING kept_pages k WHERE k.id = r.kept_id AND k.source_id = $1 AND r.tbl IN ('facts', 'takes', 'erased_claims')
    AND gbrain_fact_fingerprint(COALESCE(r.data->>'fact', r.data->>'claim')) IN (SELECT gbrain_fact_fingerprint(c) FROM unnest($2::text[]) AS c) RETURNING r.kept_id`, [sourceId, [...claims]]);
  let changed = removed.length;
  const targets = await tx.executeRaw<{ id: number }>(`SELECT r.id FROM kept_page_rows r JOIN kept_pages k ON k.id = r.kept_id WHERE k.source_id = $1 AND r.tbl <> 'page_segment_texts'
    AND ((r.tbl IN ('pages', 'page_versions') AND r.kept_id = ANY($2::bigint[])) OR ${statesSql('r.data::text', '$3')})
    ORDER BY r.id FOR UPDATE OF r`, [sourceId, [...new Set(removed.map(row => Number(row.kept_id)))], searched(needles.map(likeJson))]);
  for (const target of targets) {
    const [row] = await tx.executeRaw<{ tbl: string; slug: string; data: Record<string, unknown> }>(
      'SELECT r.tbl, k.slug, r.data FROM kept_page_rows r JOIN kept_pages k ON k.id = r.kept_id WHERE r.id = $1', [target.id]);
    if (!row) continue;
    const next = { ...row.data };
    for (const field of TEXT_FIELDS[row.tbl] ?? []) {
      const value = next[field];
      next[field] = typeof value === 'string' && (field === 'compiled_truth' || field === 'timeline')
        ? cutClaims(await dropPurgedFenceRows(tx, sourceId, value, row.slug), needles) : cutClaimsDeep(value, needles);
    }
    if (JSON.stringify(next) === JSON.stringify(row.data)) continue;
    changed++;
    await tx.executeRaw('UPDATE kept_page_rows SET data = $2::text::jsonb WHERE id = $1', [target.id, JSON.stringify(next)]);
  }
  for (const copy of await tx.executeRaw<{ id: number }>(`SELECT k.id FROM kept_pages k WHERE k.source_id = $1 AND ${segmentedClaimSql('$2')} ORDER BY k.id FOR UPDATE`, [sourceId, searched(needles)])) {
    changed += await cutSegments(tx, Number(copy.id), needles);
  }
  return changed;
}

const SET_ASIDE_CLAIM = "COALESCE(s.row_data->>'fact', s.row_data->>'claim', s.row_data->>'summary')";
/** The rows a repair set aside (set-aside.ts) that state one of the claims, for the redaction and the receipt. */
export const setAsideClaimsSql = (claims: readonly string[]) => ({
  sql: `SELECT s.id, s.row_data FROM gbrain_repair.set_aside s WHERE (s.source_id IS NULL OR s.source_id = $1)
    AND (gbrain_fact_fingerprint(${SET_ASIDE_CLAIM}) IN (SELECT gbrain_fact_fingerprint(c) FROM unnest($2::text[]) AS c) OR ${statesSql('s.row_data::text', '$3')})`,
  params: (sourceId: string) => [sourceId, [...claims], searched(needleForms(claims).map(likeJson))],
});

/** Takes purged claims out of the rows a repair set aside: a fact, take, entry or chunk that states one goes, every other row keeps the rest of its words. */
export async function redactSetAside(tx: Sql, sourceId: string, claims: readonly string[]): Promise<number> {
  if (!claims.length || !await hasSetAside(tx)) return 0;
  const { sql, params } = setAsideClaimsSql(claims), needles = needleForms(claims);
  const gone = await tx.executeRaw(`DELETE FROM gbrain_repair.set_aside d USING (${sql}) f WHERE d.id = f.id AND (d.table_name = 'content_chunks'
    OR gbrain_fact_fingerprint(${SET_ASIDE_CLAIM.replaceAll('s.', 'd.')}) IN (SELECT gbrain_fact_fingerprint(c) FROM unnest($2::text[]) AS c)) RETURNING 1`, params(sourceId));
  const rest = await tx.executeRaw<{ id: string; row_data: Record<string, unknown> }>(sql, params(sourceId));
  for (const row of rest) {
    const next = Object.fromEntries(Object.entries(row.row_data).map(([name, value]) => [name, /embedding|vector/.test(name) ? null : cutClaimsDeep(value, needles)]));
    await tx.executeRaw('UPDATE gbrain_repair.set_aside SET row_data = $2::text::jsonb WHERE id = $1::text::bigint', [String(row.id), JSON.stringify(next)]);
  }
  return gone.length + rest.length;
}

/** Removes from the copies the timeline entries linked to purged facts, as the purge does in the live timeline: their wording can differ from the claim's. */
export async function dropKeptLinkedEntries(tx: Sql, sourceId: string, factIds: readonly number[]): Promise<number> {
  const details = mirroredFactTimelineDetails(factIds);
  if (details.length && await hasSetAside(tx)) await tx.executeRaw(`DELETE FROM gbrain_repair.set_aside s WHERE (s.source_id IS NULL OR s.source_id = $1) AND s.table_name = 'timeline_entries'
    AND strpos(s.row_data->>'detail', 'fact_id=') > 0 AND ${mirrorDetailSql("s.row_data->>'detail'")} = ANY($2::text[])`, [sourceId, details]);
  return !details.length ? 0 : (await tx.executeRaw(`DELETE FROM kept_page_rows r USING kept_pages k WHERE k.id = r.kept_id AND k.source_id = $1 AND r.tbl = 'timeline_entries'
    AND strpos(r.data->>'detail', 'fact_id=') > 0 AND ${mirrorDetailSql("r.data->>'detail'")} = ANY($2::text[]) RETURNING 1`, [sourceId, details])).length;
}

/** A copy, by its number and the name its page had. */
export interface KeptCopyRef { id: number; page: string }
/** One statement a fact purge deletes from a copy. `id` is the copy's, `page` the name the page had. */
export interface KeptStatement { store: 'kept_facts' | 'kept_takes' | 'kept_timeline_entries'; id: number; about: string | null; page: string; row: number | null; date: string | null; text: string }

/**
 * Read-only: the facts, takes and timeline entries redactKeptClaims and dropKeptLinkedEntries delete for one purged claim, for the
 * purge's dry run; gbrain's own erased_claims rows go too and are not listed. `edited`
 * names every copy the purge changes, also where only its text states the claim. A copy is inserted under a share lock on its source's row, so
 * the list holds for a purge that has locked the source.
 */
export async function listKeptStatements(tx: Sql, sourceId: string, claim: { text: string; hash: string }, factIds: readonly number[]): Promise<{ statements: KeptStatement[]; edited: KeptCopyRef[] }> {
  const rows = await tx.executeRaw<KeptStatement>(`SELECT 'kept_' || r.tbl AS store, k.id, r.data->>'entity_slug' AS about, k.slug AS page, (r.data->>'row_num')::int AS row,
      CASE r.tbl WHEN 'facts' THEN ((r.data->>'valid_from')::timestamptz AT TIME ZONE 'UTC')::date::text WHEN 'takes' THEN r.data->>'since_date' ELSE r.data->>'date' END AS date,
      COALESCE(r.data->>'fact', r.data->>'claim', r.data->>'summary', '') AS text
    FROM kept_page_rows r JOIN kept_pages k ON k.id = r.kept_id WHERE k.source_id = $1
      AND ((r.tbl IN ('facts', 'takes') AND gbrain_fact_fingerprint(COALESCE(r.data->>'fact', r.data->>'claim')) = $2)
        OR (r.tbl = 'timeline_entries' AND strpos(r.data->>'detail', 'fact_id=') > 0 AND ${mirrorDetailSql("r.data->>'detail'")} = ANY($3::text[])))
    ORDER BY r.id`, [sourceId, claim.hash, mirroredFactTimelineDetails(factIds)]);
  const needles = needleForms([claim.text]);
  const edited = await tx.executeRaw<KeptCopyRef>(`SELECT k.id, k.slug AS page FROM kept_pages k WHERE k.source_id = $1
    AND (EXISTS (SELECT 1 FROM kept_page_rows r WHERE r.kept_id = k.id AND r.tbl <> 'page_segment_texts'
        AND ((r.tbl IN ('facts', 'takes', 'erased_claims') AND gbrain_fact_fingerprint(COALESCE(r.data->>'fact', r.data->>'claim')) = $2) OR ${statesSql('r.data::text', '$3')}))
      OR ${segmentedClaimSql('$4')}) ORDER BY k.id`, [sourceId, claim.hash, searched(needles.map(likeJson)), searched(needles)]);
  return { statements: rows.map(row => ({ ...row, id: Number(row.id), row: row.row === null ? null : Number(row.row) })), edited: edited.map(row => ({ ...row, id: Number(row.id) })) };
}

/** The parts of a copied row that hold somebody's writing: without what gbrain sets itself, such as the labels a restore puts in the frontmatter. */
function writings(tbl: string, data: Record<string, unknown>): unknown[] {
  if (tbl === 'page_segment_texts') return [data.body];
  if (tbl === 'raw_data') return [JSON.stringify([data.source, data.data])];
  if (tbl === 'files') return [data.filename, data.content_hash, data.metadata];
  if (tbl === 'page_body_manifest' || tbl === 'erased_claims') return [];
  const { visibility: _v, readable_by: _r, trust_tier: _t, ...frontmatter } = (data.frontmatter ?? {}) as Record<string, unknown>;
  return [frontmatter, ...(TEXT_FIELDS[tbl] ?? []).filter(field => !['frontmatter', 'write_origin', 'links_extract_failure', 'body_flags'].includes(field)).map(field => data[field])];
}
const leaves = (value: unknown): string[] => value === null || value === undefined ? [] : typeof value === 'object' ? Object.entries(value).flatMap(([key, item]) => Array.isArray(value) ? leaves(item) : [key, ...leaves(item)]) : [String(value).trim()];

/** Whether everything written in a copy is in one of the copies `than` too. */
export async function addsNoText(tx: Sql, keptId: number, than: readonly number[]): Promise<boolean> {
  const rows = await tx.executeRaw<{ kept_id: number; tbl: string; data: Record<string, unknown> }>('SELECT kept_id, tbl, data FROM kept_page_rows WHERE kept_id = ANY($1::bigint[])', [[keptId, ...than]]);
  const texts = (mine: boolean) => rows.filter(row => (Number(row.kept_id) === keptId) === mine)
    .flatMap(({ tbl, data }) => leaves(writings(tbl, data)).filter(Boolean).map(text => `${tbl === 'page_versions' || tbl === 'tags' ? 'pages' : tbl}\0${text}`));
  const known = new Set(texts(false));
  return texts(true).every(text => known.has(text));
}

/** The claims behind purge hashes, as the source's copies state them: a restored archive may hold the text nowhere else. */
export async function keptClaimTexts(tx: Sql, sourceId: string, hashes: readonly string[]): Promise<string[]> {
  if (!hashes.length) return [];
  return (await tx.executeRaw<{ claim: string }>(`SELECT DISTINCT COALESCE(r.data->>'fact', r.data->>'claim') AS claim FROM kept_page_rows r JOIN kept_pages k ON k.id = r.kept_id
    WHERE k.source_id = $1 AND r.tbl IN ('facts', 'takes', 'erased_claims') AND gbrain_fact_fingerprint(COALESCE(r.data->>'fact', r.data->>'claim')) = ANY($2::text[])`, [sourceId, [...hashes]])).map(row => row.claim);
}

/** One row for each copied row, or long page's text, of the source that still states one of the claims. */
export function keptClaimsSql(claims: readonly string[]): { sql: string; params: (sourceId: string) => unknown[] } {
  const needles = needleForms(claims);
  return { sql: `SELECT 1 FROM kept_page_rows r JOIN kept_pages k ON k.id = r.kept_id WHERE k.source_id = $1 AND r.tbl <> 'page_segment_texts'
    AND ((r.tbl IN ('facts', 'takes', 'erased_claims') AND gbrain_fact_fingerprint(COALESCE(r.data->>'fact', r.data->>'claim')) IN (SELECT gbrain_fact_fingerprint(c) FROM unnest($2::text[]) AS c))
      OR ${statesSql('r.data::text', '$3')})
    UNION ALL SELECT 1 FROM kept_pages k WHERE k.source_id = $1 AND ${segmentedClaimSql('$4')}`,
  params: sourceId => [sourceId, [...claims], searched(needles.map(likeJson)), searched(needles)] };
}
