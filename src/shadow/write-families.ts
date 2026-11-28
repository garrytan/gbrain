/**
 * Write comparisons for chunk, tag and alias writes (write-compare.ts has the design of the page and link pilot).
 *
 * Eight members are compared: upsertChunks, sealChunks and deleteChunks (content_chunks); addTag, removeTag, pruneFrontmatterTags and
 * addPageTagsById (tags); setPageAliases (page_aliases, the frontmatter rows only). For a sampled one the serving process copies the target
 * page and its rows of that family from the primary (the preimage), runs the write untouched, reads the family's typed answer back and sends
 * the sample; the shadow child seeds a SCRATCH Rust store with the copy, applies the same write there and compares the same answer. Their
 * verdicts are kept apart from the pilot's (WriteTallyFile `family_comparable` / `family_unexplained_difference`): they never count toward the
 * write bar, and any family difference fails criterion 5 (engine-swap/readiness.ts).
 *
 * Fail closed: every other member of these families is named here and counted with its reason (`FAMILY_SKIPS`), never compared.
 * Named gaps (docs/guides/engine-swap.md): the chunker_version seal stamp on the page is not read back; alias `case_sensitive` and `alias_text`
 * are not read back (a frontmatter row that sets them is not loaded: uncomparable); derived alias rows (declared, subject) are neither copied nor
 * compared; a chunk write with an embedding column other than `embedding` is uncomparable; the Postgres data fence is skipped (the family write
 * counter decides `moved`), so another process writing the same page's family rows between the commit and the read-back is not seen: it shows as
 * a difference, never a match.
 */
import { createHash } from 'node:crypto';
import type { BrainEngine } from '../core/engine.ts';
import { hasCapability } from '../core/engine-capabilities.ts';
import { DIGEST_SESSION_SETTINGS, digestQuery } from '../core/persistence/graduation-digest.ts';
import { readAliases } from '../core/search/read-enrichment.ts';
import { relationRead } from './seed.ts';
import { sqlWrites } from './sql-writes.ts';
import { MAX_PRE_PAGES, type PreImage } from './write-compare.ts';
import { memberKind, WRITE_MAP } from './write-map.ts';

export type FamilyTable = 'content_chunks' | 'tags' | 'page_aliases';
/** The compared members and the table each one writes. */
export const FAMILY_WRITES: ReadonlyMap<string, FamilyTable> = new Map<string, FamilyTable>([
  ['upsertChunks', 'content_chunks'], ['sealChunks', 'content_chunks'], ['deleteChunks', 'content_chunks'],
  ['addTag', 'tags'], ['removeTag', 'tags'], ['pruneFrontmatterTags', 'tags'], ['addPageTagsById', 'tags'],
  ['setPageAliases', 'page_aliases'],
]);
/**
 * The other members of these families, each with the reason it is not compared: the Rust store has no such member yet (`rust_member_missing`,
 * counted capability_missing under `<table>:rust_member_missing`), the write reaches rows of every page (`relation_wide_write`) or writes segment
 * chunks the seed does not load (`segment_chunks_not_seeded`), both counted uncomparable.
 */
export const FAMILY_SKIPS: ReadonlyMap<string, { outcome: 'capability_missing' | 'uncomparable'; key: string }> = new Map([
  ['deleteChunksExcept', { outcome: 'capability_missing', key: 'content_chunks:rust_member_missing' }],
  ['moveChunkIndexes', { outcome: 'capability_missing', key: 'content_chunks:rust_member_missing' }],
  ['sweepSegments', { outcome: 'capability_missing', key: 'content_chunks:rust_member_missing' }],
  ['replaceDerivedAliases', { outcome: 'capability_missing', key: 'page_aliases:rust_member_missing' }],
  ['invalidateStaleSignatureEmbeddings', { outcome: 'uncomparable', key: 'relation_wide_write' }],
  ['invalidateContentDriftEmbeddings', { outcome: 'uncomparable', key: 'relation_wide_write' }],
  ['stageSegmentChunks', { outcome: 'uncomparable', key: 'segment_chunks_not_seeded' }],
] as const);
/** Reasons a family sample is uncomparable before it is sent (the family's own; the pilot's preimage reasons apply too). */
export const FAMILY_REASONS: ReadonlySet<string> = new Set(['target_absent', 'chunk_embedding_column', 'family_target_unreadable', 'family_alias_columns', 'chunk_seal_partial', 'family_source_archived']);
/** Most rows of one family a sample copies; a bigger write is uncomparable (`preimage_too_large`). */
export const MAX_FAMILY_ROWS = 1_000;

type Row = Record<string, string | null>;
/**
 * The page and the rows a family sample is about: `pageId` for addPageTagsById, else the slug and source; `norms` for setPageAliases; `sealed` for
 * an upsertChunks that carries `sealChunkerVersion` (the primary then keeps the chunks it does not list, which the store's upsert would remove).
 */
export interface FamilyTarget { table: FamilyTable; source?: string; slug?: string; pageId?: number; norms?: string[]; sealed?: boolean }
/** The family preimage: the pilot's shape (no links) plus the family's rows, the target page and, for aliases, the norms the read-back answers. */
export interface FamilyPre extends PreImage {
  table: FamilyTable; tags: Row[]; content_chunks: Row[]; page_aliases: Row[]; norms: string[]; target: { id: string; source: string; slug: string };
  /** Chunks only: the model the primary stamps on a chunk that names none (chunkModel); the replay stamps the same one (withChunkModel). */
  model?: string;
  /** The row version (`xmin`) of the target page's source at the preimage. Any change to that row before the read-back makes the sample `moved` (familySourceMoved): a source delete cascades to the page's chunks, tags and aliases, and the primary alias read hides an archived source's rows. */
  sourceVersion?: string;
}

const opts = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? v as Record<string, unknown> : {});
const slugOf = (v: unknown): string => { if (typeof v !== 'string' || !v) throw new Error('family_target_unreadable'); return v.toLowerCase(); };
const sourceOf = (v: unknown): string => (typeof v === 'string' && v ? v : 'default');

/** Where a compared member names its page. Throws `family_target_unreadable` for arguments it cannot read. */
export function familyTarget(op: string, args: unknown[]): FamilyTarget {
  const table = FAMILY_WRITES.get(op);
  if (!table) throw new Error('family_target_unreadable');
  if (op === 'addPageTagsById') { const id = args[0]; if (!Number.isSafeInteger(id)) throw new Error('family_target_unreadable'); return { table, pageId: id as number }; }
  if (op === 'setPageAliases') {
    const norms = args[2];
    if (!Array.isArray(norms) || norms.some((n) => typeof n !== 'string')) throw new Error('family_target_unreadable');
    return { table, slug: slugOf(args[0]), source: sourceOf(args[1]), norms: [...new Set(norms as string[])].filter((n) => n.length > 0) };
  }
  const o = opts(args[op === 'deleteChunks' ? 1 : 2]);
  return { table, slug: slugOf(args[0]), source: sourceOf(o.sourceId), ...(op === 'upsertChunks' && o.sealChunkerVersion !== undefined ? { sealed: true } : {}) };
}

/**
 * True for an upsertChunks with `sealChunkerVersion`. The primary writes only the listed chunks and keeps the rest (an empty list writes nothing);
 * the store's upsert keeps only the listed ones. Such a write is compared only when the page has no chunks before it (`chunk_seal_partial`).
 */
const sealedUpsert = (op: string, args: unknown[]): boolean => op === 'upsertChunks' && opts(args[2]).sealChunkerVersion !== undefined;

/** The sample key of a family write in a transaction's log: its table and page, by slug or by id. */
export function familyKey(op: string, args: unknown[]): string {
  try { const t = familyTarget(op, args); return t.pageId !== undefined ? `${t.table}\0#${t.pageId}` : `${t.table}\0${t.source}\0${t.slug}`; } catch { return ''; }
}

/**
 * The options of upsertChunks the replay drops: the seal stamp and the page id are primary-side hints the Rust store does not take (the stamp is a
 * named gap, and a sealed write is compared only over a page with no chunks, `chunk_seal_partial`), and the signal and audit site are not data.
 */
const UPSERT_DROPPED = ['sealChunkerVersion', 'pageId', 'signal', 'auditSite'];
/**
 * The arguments the replay runs: upsertChunks without the options above, and without `embeddingColumn` when it names the `embedding` column the
 * store keeps. The primary stamps that descriptor's `embeddingModel` (when set) on each chunk that names no model, ahead of the gateway and the
 * config (engine-sql/chunks.ts), so the replay stamps it on those chunks before it drops the descriptor. Another embedding column throws
 * `chunk_embedding_column` (uncomparable).
 */
export function familyArgs(op: string, args: unknown[]): unknown[] {
  if (op !== 'upsertChunks' || !args[2]) return args;
  const o = { ...opts(args[2]) };
  for (const k of UPSERT_DROPPED) delete o[k];
  let chunks = args[1];
  if (o.embeddingColumn !== undefined) {
    const column = o.embeddingColumn as { name?: unknown; embeddingModel?: unknown } | null;
    if (column?.name !== 'embedding') throw new Error('chunk_embedding_column');
    delete o.embeddingColumn;
    const model = column.embeddingModel;
    if (typeof model === 'string' && model && Array.isArray(chunks)) chunks = withChunkModel(op, [args[0], chunks], model)[1];
  }
  return [args[0], chunks, o, ...args.slice(3)];
}

/**
 * The model the primary's upsertChunks stamps on a chunk that names none: the gateway's, else the brain's `embedding_model` config, else
 * `unconfigured` (engine-sql/chunks.ts; the Rust adapter, chunk-input.ts, has the same order). The compare child has no gateway and the scratch store
 * no config, so the replay takes this value instead (withChunkModel). A brain whose config registers an embedding column throws
 * `chunk_embedding_column`: the primary writes that column, and the Rust adapter refuses the write.
 */
async function chunkModel(tx: BrainEngine): Promise<string> {
  const rows = await tx.executeRaw<{ key: string; value: string }>(`/* shadow write preimage */ SELECT key, value FROM config WHERE key IN ('search_embedding_column', 'embedding_columns', 'embedding_model')`);
  const value = (key: string): string | null => rows.find((r) => r.key === key)?.value || null;
  if (value('search_embedding_column') || value('embedding_columns')) throw new Error('chunk_embedding_column');
  let gateway: string | null = null;
  // silent-read-ok: the gateway is optional here, as in engine-sql/chunks.ts; without it the config row decides, never an empty answer
  try { gateway = (await import('../core/ai/gateway.ts')).getEmbeddingModelProvenance(); } catch { /* the config row decides, as in the engines */ }
  return gateway || value('embedding_model') || 'unconfigured';
}

/** A replayed chunk write (upsertChunks, sealChunks) with the primary's default model (FamilyPre.model) on each chunk that names none; any other call as it is. */
export function withChunkModel(op: string, args: unknown[], model: string | undefined): unknown[] {
  if ((op !== 'upsertChunks' && op !== 'sealChunks') || model === undefined || !Array.isArray(args[1])) return args;
  return [args[0], (args[1] as Array<Record<string, unknown>>).map((c) => (c && typeof c === 'object' && !c.model ? { ...c, model } : c)), ...args.slice(2)];
}

/**
 * Runs a read inside a savepoint of a transaction the caller is running (`within`, a sampled write's own): a statement that fails is undone with the
 * savepoint, and the savepoint is always rolled back, so the session settings the read sets leave nothing behind.
 */
export async function inSavepoint<T>(within: BrainEngine, read: (tx: BrainEngine) => Promise<T>): Promise<T> {
  const undo = new Error('shadow_preimage_done'); let out: { value: T } | undefined;
  try { await within.transaction(async (tx) => { out = { value: await read(tx) }; throw undo; }); } catch (error) { if (error !== undo) throw error; }
  return out!.value;
}

/**
 * The family preimage, read in one snapshot (or on the transaction's connection, `within`): the target page, the family's rows of it and, for
 * aliases, every frontmatter row of the source whose norm the page has or the write names, with the pages those rows name. Throws
 * `target_absent`, `soft_deleted_page`, `preimage_too_large`, `family_alias_columns`, `chunk_embedding_column` or `chunk_seal_partial`.
 */
export async function readFamilyPreimage(root: BrainEngine, t: FamilyTarget, timeoutMs: number, signal: { aborted: boolean } = { aborted: false }, within?: BrainEngine): Promise<FamilyPre> {
  const live = (): void => { if (signal.aborted) throw new Error('preimage_aborted'); };
  live();
  const read = async (tx: BrainEngine): Promise<FamilyPre> => {
    const query = digestQuery(tx);
    if (!within) await query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    live(); await query(DIGEST_SESSION_SETTINGS);
    live(); if (hasCapability(root, 'postgres_admin')) await query(`SET LOCAL statement_timeout = ${timeoutMs}`);
    const rowsOf = async (relation: string, where: string, params: unknown[], limit: number): Promise<Row[]> => {
      live();
      const plan = await relationRead(tx, relation, ['id']); live();
      const rows = await tx.executeRaw<Row>(`/* shadow write preimage */ ${plan.select} WHERE ${where} LIMIT ${limit + 1}`, params);
      if (rows.length > limit) throw new Error('preimage_too_large');
      return rows.map((r) => ({ ...Object.fromEntries(plan.columns.map((c, i) => [c.name, r[`c${i}`] ?? null])), k0: r.k0 ?? null }));
    };
    const [page] = t.pageId !== undefined
      ? await rowsOf('pages', 't.id::text = $1', [String(t.pageId)], 1)
      : await rowsOf('pages', 't.source_id = $1 AND t.slug = $2', [t.source, t.slug], 1);
    if (!page) throw new Error('target_absent');
    const target = { id: page.k0!, source: page.source_id ?? 'default', slug: page.slug ?? '' };
    const pages = [page];
    const empty: Row[] = [];
    let chunks = empty; let tags = empty; let aliases = empty; let norms: string[] = []; let model: string | undefined; let sourceVersion: string | undefined;
    if (t.table === 'content_chunks') {
      chunks = await rowsOf('content_chunks', 't.page_id::text = $1', [target.id], MAX_FAMILY_ROWS);
      if (t.sealed && chunks.length) throw new Error('chunk_seal_partial');
      live(); model = await chunkModel(tx);
    }
    const state = await sourceState(tx, target.source);
    if (!state) throw new Error('target_absent');
    // The scratch store's source is active: an archived one, whose aliases the primary read hides, cannot be reproduced there.
    if (t.table === 'page_aliases' && state.archived) throw new Error('family_source_archived');
    sourceVersion = state.version;
    if (t.table === 'tags') tags = await rowsOf('tags', 't.page_id::text = $1', [target.id], MAX_FAMILY_ROWS);
    if (t.table === 'page_aliases') {
      live();
      const own = await tx.executeRaw<{ alias_norm: string }>(`/* shadow write preimage */ SELECT alias_norm FROM page_aliases WHERE source_id = $1 AND slug = $2 AND origin = 'frontmatter' LIMIT ${MAX_FAMILY_ROWS + 1}`, [target.source, target.slug]);
      if (own.length > MAX_FAMILY_ROWS) throw new Error('preimage_too_large');
      norms = [...new Set([...own.map((r) => r.alias_norm), ...(t.norms ?? [])])].sort();
      aliases = norms.length ? await rowsOf('page_aliases', `t.source_id = $1 AND t.alias_norm = ANY($2::text[]) AND t.origin = 'frontmatter'`, [target.source, norms], MAX_FAMILY_ROWS) : [];
      // The store keeps no case_sensitive or alias_text for a frontmatter row: such a row cannot be copied as it is.
      if (aliases.some((a) => (a.case_sensitive !== null && a.case_sensitive !== 'false') || a.alias_text !== null)) throw new Error('family_alias_columns');
      const named = [...new Set(aliases.map((a) => a.slug).filter((s): s is string => !!s && s !== target.slug))];
      if (named.length > MAX_PRE_PAGES) throw new Error('preimage_too_large');
      if (named.length) pages.push(...await rowsOf('pages', 't.source_id = $1 AND t.slug = ANY($2::text[])', [target.source, named], MAX_PRE_PAGES));
    }
    if (pages.some((p) => p.deleted_at)) throw new Error('soft_deleted_page');
    const named = [...new Set(pages.map((p) => p.source_id ?? 'default'))].filter((id) => id !== 'default');
    const sources = named.length ? await rowsOf('sources', 't.id::text = ANY($1::text[])', [named], MAX_PRE_PAGES) : [];
    const bare = (rows: Row[]): Row[] => rows.map(({ k0: _key, ...rest }) => rest);
    return { table: t.table, sources: bare(sources), pages: bare(pages), links: [], tags: bare(tags), content_chunks: bare(chunks), page_aliases: bare(aliases), norms, target, ...(model === undefined ? {} : { model }), ...(sourceVersion === undefined ? {} : { sourceVersion }) };
  };
  return within ? inSavepoint(within, read) : root.transaction(read, { readOnly: true });
}

/** The tables a raw statement writes, or null when it cannot be read or writes something that is not a table. */
const rawTables = (sql: unknown): string[] | null => {
  if (typeof sql !== 'string') return null;
  const writes = sqlWrites(sql);
  return writes.every((w) => w.kind === 'relation') ? writes.map((w) => (w as { relation: string }).relation) : null;
};
/** Page writes that leave a page's chunks, tags and aliases readable as they were (a delete or a purge does not). */
const PAGE_SAFE: ReadonlySet<string> = new Set(['putPage', 'updatePageContextualRetrievalState', 'writeTextProjectionSeal']);
/**
 * Why a family sample cannot be compared given the writes its transaction made after it (`at`), or the later writes the replay must run after it, in
 * order. Earlier writes are in the preimage, which was read on the transaction's connection. A later write is harmless when it is the writer's
 * bookkeeping, a seal, a version row, a raw statement that writes neither the family's table nor pages (a raw statement the capture judged bookkeeping
 * is read the same way, since `content_chunks` is a bookkeeping table there; one with no readable table is a lone table lock), a mapped write whose
 * tables do not include it (a page write only when it is one of PAGE_SAFE or another family's; for aliases, never putPage, which can change the
 * frontmatter quarantine the alias read filters on), or (chunks, tags) a write of the family to another page; a later compared write of the same
 * family and page is replayed (`then`), except a sealed upsertChunks (`chunk_seal_partial`); a later replaceDerivedAliases leaves the frontmatter
 * rows alone. Any other is `in_transaction_later_write`.
 */
export function familyJudge(log: ReadonlyArray<{ name: string; key: string; args?: unknown[]; kind?: string; sql?: unknown }>, at: number, op: string, pre: FamilyPre): { bad: string | null; then: Array<[string, unknown[]]> } {
  const table = FAMILY_WRITES.get(op)!;
  const own = new Set([`${table}\0${pre.target.source}\0${pre.target.slug}`, `${table}\0#${pre.target.id}`]);
  const then: Array<[string, unknown[]]> = [];
  for (const [i, w] of log.entries()) {
    if (i <= at || w.kind === 'seal' || w.name === 'createVersion') continue;
    if (w.name === 'executeRaw') {
      const touched = rawTables(w.sql);
      if (touched ? !touched.includes(table) && (w.kind === 'bookkeeping' || !touched.includes('pages')) : w.kind === 'bookkeeping') continue;
      return { bad: 'in_transaction_later_write', then };
    }
    if (w.kind === 'bookkeeping') continue;
    if (FAMILY_WRITES.get(w.name) === table) {
      if (own.has(w.key)) {
        if (sealedUpsert(w.name, w.args ?? [])) return { bad: 'chunk_seal_partial', then };
        try { then.push([w.name, familyArgs(w.name, w.args ?? [])]); continue; } catch (error) { return { bad: (error as Error).message, then }; }
      }
      if (table !== 'page_aliases' && w.key) continue;
      return { bad: 'in_transaction_later_write', then };
    }
    if (table === 'page_aliases' && w.name === 'replaceDerivedAliases') continue;
    const tables = memberKind(w.name) === 'mapped' ? WRITE_MAP[w.name]!.tables : undefined;
    const pageSafe = PAGE_SAFE.has(w.name) && !(table === 'page_aliases' && w.name === 'putPage');
    if (tables && !tables.includes(table) && (!tables.includes('pages') || pageSafe || FAMILY_WRITES.has(w.name))) continue;
    return { bad: 'in_transaction_later_write', then };
  }
  return { bad: null, then };
}

/** The chunk fields both engines' getChunks return, in a fixed order; ids are generated, the date is a flag and the vector a digest. */
const CHUNK_FIELDS = ['chunk_index', 'chunk_text', 'chunk_source', 'model', 'token_count', 'language', 'symbol_name', 'symbol_type', 'start_line', 'end_line', 'parent_symbol_path', 'doc_comment', 'symbol_name_qualified'];
/** A prose chunk's byte span in the page text (it picks the citation window), read as a number: one engine may answer a bigint as text. */
const SPAN_FIELDS = ['projected_byte_start', 'projected_byte_end'];
const vectorDigest = (v: unknown): string | null => {
  if (v === null || v === undefined) return null;
  const f = v instanceof Float32Array ? v : Float32Array.from(v as number[]);
  return createHash('sha256').update(new Uint8Array(f.buffer, f.byteOffset, f.byteLength)).digest('hex');
};
const chunkText = (c: Record<string, unknown>): Record<string, unknown> => ({
  ...Object.fromEntries(CHUNK_FIELDS.map((k) => [k, c[k] ?? null])),
  ...Object.fromEntries(SPAN_FIELDS.map((k) => [k, c[k] === null || c[k] === undefined ? null : Number(c[k])])),
  modality: c.modality ?? 'text', embedded: c.embedded_at !== null && c.embedded_at !== undefined, embedding: vectorDigest(c.embedding),
});
async function chunksOf(engine: Record<string, any>, pre: FamilyPre): Promise<unknown> {
  const rows = await engine.getChunks(pre.target.slug, { sourceId: pre.target.source, includeEmbedding: true, includeUnsealed: true }) as Array<Record<string, unknown>>;
  return rows.map(chunkText).sort((a, b) => Number(a.chunk_index) - Number(b.chunk_index) || (String(a.chunk_source) < String(b.chunk_source) ? -1 : String(a.chunk_source) > String(b.chunk_source) ? 1 : 0));
}
const aliasAnswer = (answer: Map<string, Array<{ slug: string; source_id: string }>>, norms: string[]): unknown =>
  norms.map((n) => [n, (answer.get(n) ?? []).map((r) => `${r.source_id}\0${r.slug}`).sort()]);
/** A tag's claim as both answers name it: `frontmatter` (import-owned), `added`, or `null` (a legacy row with no claim). */
const tagClass = (source: string | null): string | null => (source === null ? null : source === 'frontmatter' ? 'frontmatter' : 'added');

/** A source's archive flag and row version (`xmin`, which every update of the row changes), or null when the row is gone. */
const sourceState = async (engine: BrainEngine, source: string): Promise<{ archived: boolean; version: string } | null> => {
  const [row] = await engine.executeRaw<{ archived: unknown; version: unknown }>('/* shadow write read-back */ SELECT archived, xmin::text AS version FROM sources WHERE id = $1', [source]);
  return row ? { archived: row.archived === true, version: String(row.version) } : null;
};
/**
 * True when a family sample's source row changed in any way since its preimage, by any process: an archive, a restore, or both (the version moves even when the flag ends
 * where it began), or the row is gone (a source delete cascades to the page's chunks, tags and aliases). The primary alias read hides an archived source's rows and the scratch
 * copy keeps the preimage's source, so the answers could differ for a reason outside the write: the sample is `moved`. Read after the read-back, so any change before it is seen.
 */
export async function familySourceMoved(engine: BrainEngine, pre: FamilyPre): Promise<boolean> {
  const now = await sourceState(engine, pre.target.source);
  return !now || (pre.table === 'page_aliases' && now.archived) || now.version !== pre.sourceVersion;
}

/** The read-back of a family write on the primary: the typed read, and for tags the claim of each tag read from the table. Never writes. */
export async function primaryFamilyBack(engine: BrainEngine, pre: FamilyPre): Promise<unknown> {
  const t = pre.target;
  const e = engine as unknown as Record<string, any>;
  if (pre.table === 'page_aliases') {
    // The frontmatter answer: the engine's own alias read over the frontmatter rows only (derived rows are a named gap).
    const query = async <T>(sql: string, params?: unknown[]): Promise<T[]> => {
      const only = sql.replace('FROM page_aliases m\n', "FROM (SELECT * FROM page_aliases WHERE origin = 'frontmatter') m\n");
      if (only === sql) throw new Error('alias_read_drifted');
      return engine.executeRaw<T>(only, params) as Promise<T[]>;
    };
    return aliasAnswer(await readAliases(query as never, pre.norms, { sourceId: t.source }), pre.norms);
  }
  if (pre.table === 'content_chunks') return chunksOf(e, pre);
  const tags = ([...await e.getTags(t.slug, { sourceId: t.source })] as string[]).sort();
  const rows = await engine.executeRaw<{ tag: string; tag_source: string | null }>('/* shadow write read-back */ SELECT tag, tag_source FROM tags WHERE page_id = $1::int', [Number(t.id)]);
  return { tags, claims: rows.map((r) => [r.tag, tagClass(r.tag_source)]).sort((a, b) => (String(a[0]) < String(b[0]) ? -1 : 1)) };
}

/**
 * The same read-back on the scratch store, which has no read of a tag's claim: a probe that writes the scratch copy (never the primary) finds it.
 * pruneFrontmatterTags with nothing kept removes the frontmatter tags; addTag as frontmatter then claims only the tags with no claim, and a second
 * prune removes those; what is left is `added`.
 */
export async function scratchFamilyBack(engine: Record<string, any>, pre: FamilyPre): Promise<unknown> {
  const t = pre.target;
  if (pre.table === 'page_aliases') return aliasAnswer(await engine.resolveAliases(pre.norms, { sourceId: t.source }), pre.norms);
  if (pre.table === 'content_chunks') return chunksOf(engine, pre);
  const read = async (): Promise<string[]> => ([...await engine.getTags(t.slug, { sourceId: t.source })] as string[]).sort();
  const tags = await read();
  await engine.pruneFrontmatterTags(t.slug, [], { sourceId: t.source });
  const unclaimedOrAdded = await read();
  for (const tag of unclaimedOrAdded) await engine.addTag(t.slug, tag, { sourceId: t.source, tagSource: 'frontmatter' });
  await engine.pruneFrontmatterTags(t.slug, [], { sourceId: t.source });
  const added = new Set(await read()); const rest = new Set(unclaimedOrAdded);
  return { tags, claims: tags.map((tag) => [tag, !rest.has(tag) ? 'frontmatter' : added.has(tag) ? 'added' : null]) };
}

