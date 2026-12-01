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
 * compared; an upsertChunks that carries the seal stamp (`sealChunkerVersion`, every markdown import) or names an embedding column (any name)
 * is counted capability_missing (`content_chunks:rust_option_missing`): the Rust store does not take either option yet, and a later column write in
 * a sample's transaction is `chunk_embedding_column`; a chunk's `embedding_input_hash` is not read back (no chunk read returns it); a tag or alias
 * write to a mixed-case slug is uncomparable (`family_mixed_case_slug`): the Rust store looks the page up in lower case.
 *
 * The sampling runs only where the sampler's engine is not Postgres (`familySampling`, called from write-capture.ts `wrap`): on Postgres a family write keeps the
 * `capability_missing` line it always had, until the capture covers these tables. A transaction is read as the pilot's is (write-capture.ts), at its commit.
 */
import { createHash } from 'node:crypto';
import { types } from 'node:util';
import type { BrainEngine } from '../core/engine.ts';
import { hasCapability } from '../core/engine-capabilities.ts';
import { DIGEST_SESSION_SETTINGS, digestQuery } from '../core/persistence/graduation-digest.ts';
import { readAliases } from '../core/search/read-enrichment.ts';
import { quarantineFilterFragment } from '../core/quarantine.ts';
import { sanitizeText } from '../core/batch-rows.ts';
import { validateSlug } from '../core/utils.ts';
import { relationRead } from './seed.ts';
import { shadowAdapterVersion } from './adapter-identity.ts';
import { CAPTURE_BUDGET_BYTES, encodeArgs, encodeValue } from './codec.ts';
import { closeHold, closeHoldInOrder, newHold, plainArgs, registerRootHold, rootHold, rootHoldBusy } from './statement-hold.ts';
import { inSavepoint, type Scope, type TxSample } from './write-capture.ts';
import { sqlWrites } from './sql-writes.ts';
import { MAX_PRE_PAGES, WRITE_SAMPLE_FORMAT, type PreImage, type WriteEvent } from './write-compare.ts';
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
export const FAMILY_REASONS: ReadonlySet<string> = new Set([
  'target_absent', 'chunk_embedding_column', 'family_target_unreadable', 'family_alias_columns', 'chunk_seal_partial', 'family_source_archived',
  'chunk_same_transaction_embedding', 'chunk_model_changed', 'family_args_unreadable',
  'family_alias_page_quarantined', 'family_alias_later_norm', 'family_later_write_failed', 'family_mixed_case_slug',
]);
/** Most rows of one family a sample copies; a bigger write is uncomparable (`preimage_too_large`). */
export const MAX_FAMILY_ROWS = 1_000;
/** Most bytes (as row text) one read of the family preimage may bring into memory; it is measured in the database by the statement that returns the rows, and a bigger read returns none (`preimage_too_large`). One sample line is at most this size too (write-capture.ts). */
export const MAX_FAMILY_READ_BYTES = 512 * 1024;
/** Most bytes of family preimages one transaction holds until its commit; a sample past it is uncomparable (`preimage_too_large`) and keeps nothing. */
export const MAX_FAMILY_SCOPE_BYTES = 4 * 1024 * 1024;

type Row = Record<string, string | null>;
/** The page and the rows a family sample is about: `pageId` for addPageTagsById, else the slug and source; `norms` for setPageAliases. */
export interface FamilyTarget { table: FamilyTable; source?: string; slug?: string; pageId?: number; norms?: string[] }
/** The family preimage: the pilot's shape (no links) plus the family's rows, the target page and, for aliases, the norms the read-back answers. */
export interface FamilyPre extends PreImage {
  table: FamilyTable; tags: Row[]; content_chunks: Row[]; page_aliases: Row[]; norms: string[]; target: { id: string; source: string; slug: string };
  /** Chunks only: the model the primary stamps on a chunk that names none (chunkModel); the replay stamps the same one (withChunkModel). */
  model?: string;
  /** The row version (`xmin`) of the target page's source at the preimage. Any change to that row before the read-back makes the sample `moved` (familySourceMoved): a source delete cascades to the page's chunks, tags and aliases, and the primary alias read hides an archived source's rows. */
  sourceVersion?: string;
  /** Chunks, in a transaction only: the chunk indexes this transaction embedded before the sample (embedded_at is the transaction's start). familyJudge reads them. */
  txEmbedded?: number[];
}
/** What a family preimage read reports beside the preimage: the bytes it read, and `budget`, the most it may read. */
export interface FamilyReadOut { budget?: number; bytes: number }

/** Marks an options argument that is not a plain record of values: its fields are never read (a getter there is caller code). */
const UNREADABLE_OPTS: unique symbol = Symbol('unreadable_opts');
/**
 * A member's options as plain values, read without running caller code: only a plain object (or none) whose own string keys are all values is read,
 * copied field by field from its property descriptors. Anything else (a typed array, an abort signal or a class instance carrying the fields, a
 * Proxy, a getter) is UNREADABLE_OPTS: familyTarget then throws family_target_unreadable, and the seal and column checks answer true (fail closed).
 */
const opts = (v: unknown): Record<string | symbol, unknown> => {
  if (!v || typeof v !== 'object') return {};
  if (types.isProxy(v)) return { [UNREADABLE_OPTS]: true };
  const proto = Object.getPrototypeOf(v);
  if (proto !== Object.prototype && proto !== null) return { [UNREADABLE_OPTS]: true };
  // A null-prototype copy: an own `__proto__` key is then a plain field, never the copy's prototype (assigning it into `{}` would make a caller's
  // object the prototype, and a later field read would run its getter).
  const out: Record<string, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(v)) {
    if (typeof key === 'symbol') continue;
    const d = Object.getOwnPropertyDescriptor(v, key);
    if (!d || !('value' in d)) return { [UNREADABLE_OPTS]: true };
    out[key] = d.value;
  }
  return out;
};
/**
 * The slug a member writes, as the primary resolves it: upsertChunks and sealChunks run validateSlug (Unicode NFC and lower case, unless the caller
 * keeps a stored spelling), every other compared member looks the page up by the exact text it is given.
 */
const slugOf = (op: string, v: unknown): string => {
  if (typeof v !== 'string' || !v) throw new Error('family_target_unreadable');
  if (op !== 'upsertChunks' && op !== 'sealChunks') return v;
  try { return validateSlug(v); } catch { throw new Error('family_target_unreadable'); }
};
const sourceOf = (v: unknown): string => (typeof v === 'string' && v ? v : 'default');

/** Where a compared member names its page. Throws `family_target_unreadable` for arguments it cannot read. */
export function familyTarget(op: string, args: unknown[]): FamilyTarget {
  const table = FAMILY_WRITES.get(op);
  if (!table) throw new Error('family_target_unreadable');
  if (op === 'addPageTagsById') { const id = args[0]; if (!Number.isSafeInteger(id)) throw new Error('family_target_unreadable'); return { table, pageId: id as number }; }
  if (op === 'setPageAliases') {
    const norms = args[2];
    if (!Array.isArray(norms) || norms.some((n) => typeof n !== 'string')) throw new Error('family_target_unreadable');
    return { table, slug: slugOf(op, args[0]), source: sourceOf(args[1]), norms: [...new Set(norms as string[])].filter((n) => n.length > 0) };
  }
  const o = opts(args[op === 'deleteChunks' ? 1 : 2]);
  if (UNREADABLE_OPTS in o) throw new Error('family_target_unreadable');
  return { table, slug: slugOf(op, args[0]), source: sourceOf(o.sourceId) };
}

/**
 * True for an upsertChunks with `sealChunkerVersion`. The primary writes only the listed chunks and keeps the rest, and the Rust store refuses the
 * option: a sampled one is capability_missing (write-capture.ts), and one later in a sample's transaction is `chunk_seal_partial`.
 */
export const sealedUpsert = (op: string, args: unknown[]): boolean => { if (op !== 'upsertChunks') return false; const o = opts(args[2]); return UNREADABLE_OPTS in o || o.sealChunkerVersion !== undefined; };

/** The sample key of a family write in a transaction's log: its table and page, by slug or by id. */
export function familyKey(op: string, args: unknown[]): string {
  try { const t = familyTarget(op, args); return t.pageId !== undefined ? `${t.table}\0#${t.pageId}` : `${t.table}\0${t.source}\0${t.slug}`; } catch { return ''; }
}

/**
 * The options of upsertChunks the replay drops: the page id is a primary-side hint the Rust store does not take, and the signal and audit site are
 * not data. The seal stamp is never dropped: a write that carries it is not replayed (sealedUpsert).
 */
const UPSERT_DROPPED = ['pageId', 'signal', 'auditSite'];
/**
 * True for an upsertChunks with an `embeddingColumn` descriptor, of any name. The Rust store refuses the option, and the primary stamps the
 * descriptor's model ahead of the gateway and the config (engine-sql/chunks.ts): a sampled one is capability_missing (write-capture.ts), and one later
 * in a sample's transaction is `chunk_embedding_column` (familyArgs), never replayed without it.
 */
export const columnUpsert = (op: string, args: unknown[]): boolean => { if (op !== 'upsertChunks') return false; const o = opts(args[2]); return UNREADABLE_OPTS in o || o.embeddingColumn !== undefined; };
/** The arguments the replay runs: upsertChunks without the options above. One with an embedding column descriptor throws `chunk_embedding_column` (uncomparable). */
export function familyArgs(op: string, args: unknown[]): unknown[] {
  if (op !== 'upsertChunks' || !args[2]) return args;
  const read = opts(args[2]);
  if (UNREADABLE_OPTS in read) throw new Error('family_target_unreadable');
  if (read.embeddingColumn !== undefined) throw new Error('chunk_embedding_column');
  const o = { ...read };
  for (const k of UPSERT_DROPPED) delete o[k];
  return [args[0], args[1], o, ...args.slice(3)];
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
 * The family preimage, read in one snapshot (or on the transaction's connection, `within`): the target page, the family's rows of it and, for
 * aliases, every frontmatter row of the source whose norm the page has or the write names, with the pages those rows name. Throws
 * `target_absent`, `soft_deleted_page`, `preimage_too_large`, `preimage_timeout`, `family_alias_columns`, `family_alias_page_quarantined` or
 * `chunk_embedding_column`.
 *
 * Bounded three ways: every statement uses the page's index (`t.id`, `t.page_id` compared as integers); the whole read ends by `timeoutMs` (each
 * statement checks the time left first, and on Postgres runs under a statement timeout of what is left); and each read of rows is measured in the
 * database in the same statement that returns them (count and bytes as row text), so rows over MAX_FAMILY_ROWS rows, MAX_FAMILY_READ_BYTES bytes or
 * what is left of `out.budget` are never returned. `out.bytes` is the total read.
 */
export async function readFamilyPreimage(root: BrainEngine, t: FamilyTarget, timeoutMs: number, signal: { aborted: boolean } = { aborted: false }, within?: BrainEngine, out: FamilyReadOut = { bytes: 0 }): Promise<FamilyPre> {
  const deadline = Date.now() + timeoutMs;
  const postgres = hasCapability(root, 'postgres_admin');
  const live = (): void => { if (signal.aborted) throw new Error('preimage_aborted'); if (Date.now() >= deadline) throw new Error('preimage_timeout'); };
  live();
  const read = async (tx: BrainEngine): Promise<FamilyPre> => {
    const query = digestQuery(tx);
    /**
     * One statement inside the deadline: on Postgres the statement timeout is what is left (set again once 25 ms have passed since it was last set,
     * so no statement runs more than 25 ms past the deadline), and a cancel by it is `preimage_timeout`.
     */
    let setAt = -Infinity;
    const bounded = async <T>(run: () => Promise<T>): Promise<T> => {
      live();
      if (postgres && Date.now() - setAt > 25) { setAt = Date.now(); await query(`SET LOCAL statement_timeout = ${Math.max(1, deadline - setAt)}`); }
      try { return await run(); } catch (error) {
        if ((error as { code?: unknown })?.code === '57014' || Date.now() >= deadline) throw new Error('preimage_timeout');
        throw error;
      }
    };
    if (!within) await query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    live(); await query(DIGEST_SESSION_SETTINGS);
    // One statement measures the rows (count, and bytes as row text) and returns them only when they fit, so the size and the rows come from one
    // snapshot: a row another writer enlarges between two statements can never be fetched past the caps. Over a cap, the one row returned has no data.
    const rowsOf = async (relation: string, where: string, params: unknown[], limit: number): Promise<Row[]> => {
      const plan = await bounded(() => relationRead(tx, relation, ['id']));
      const cap = Math.min(MAX_FAMILY_READ_BYTES, out.budget === undefined ? MAX_FAMILY_READ_BYTES : out.budget - out.bytes);
      const sized = `/* shadow write preimage */ WITH s AS (${plan.select} WHERE ${where} LIMIT ${limit + 1}),
        m AS (SELECT count(*)::int AS n, COALESCE(sum(octet_length(s::text)), 0)::bigint AS bytes FROM s)
        SELECT m.n AS shadow_rows, m.bytes::text AS shadow_bytes, s.* FROM m LEFT JOIN s ON m.n <= ${limit} AND m.bytes <= $${params.length + 1}::bigint`;
      const got = await bounded(() => tx.executeRaw<Row & { shadow_rows: unknown; shadow_bytes: unknown }>(sized, [...params, Math.max(-1, Math.floor(cap))]));
      const n = Number(got[0]?.shadow_rows ?? 0); const bytes = Number(got[0]?.shadow_bytes ?? 0);
      if (n > limit || bytes > cap || got.length !== Math.max(1, n)) throw new Error('preimage_too_large');
      out.bytes += bytes;
      if (n === 0) return [];
      return got.map((r) => ({ ...Object.fromEntries(plan.columns.map((c, i) => [c.name, r[`c${i}`] ?? null])), k0: r.k0 ?? null }));
    };
    const [page] = t.pageId !== undefined
      ? await rowsOf('pages', 't.id = $1::int', [t.pageId], 1)
      : await rowsOf('pages', 't.source_id = $1 AND t.slug = $2', [t.source, t.slug], 1);
    if (!page) throw new Error('target_absent');
    const target = { id: page.k0!, source: page.source_id ?? 'default', slug: page.slug ?? '' };
    // The Rust store looks a tag or alias page up by its slug in lower case: for a mixed-case one (a legacy row) it would write or read another page, or none.
    if (t.table !== 'content_chunks' && target.slug !== target.slug.toLowerCase()) throw new Error('family_mixed_case_slug');
    const pages = [page];
    const empty: Row[] = [];
    let chunks = empty; let tags = empty; let aliases = empty; let norms: string[] = []; let model: string | undefined; let sourceVersion: string | undefined; let txEmbedded: number[] | undefined;
    if (t.table === 'content_chunks') {
      chunks = await rowsOf('content_chunks', 't.page_id = $1::int', [Number(target.id)], MAX_FAMILY_ROWS);
      model = await bounded(() => chunkModel(tx));
      // Chunks this transaction embedded already carry its start time: the primary keeps their vector against a later one of the same text (engine-sql/chunks.ts), which familyJudge checks.
      // chunk-visibility-ok: the preimage copies every chunk row of the page as stored (rowsOf above), so this read of the same rows takes no filter either
      if (within) txEmbedded = (await bounded(() => tx.executeRaw<{ chunk_index: unknown }>(`/* shadow write preimage */ SELECT chunk_index FROM content_chunks WHERE page_id = $1::int AND embedded_at IS NOT NULL AND embedded_at >= now()`, [Number(target.id)]))).map((r) => Number(r.chunk_index));
    }
    const state = await bounded(() => sourceState(tx, target.source));
    if (!state) throw new Error('target_absent');
    // The scratch store's source is active: an archived one, whose aliases the primary read hides, cannot be reproduced there.
    if (t.table === 'page_aliases' && state.archived) throw new Error('family_source_archived');
    sourceVersion = state.version;
    if (t.table === 'tags') tags = await rowsOf('tags', 't.page_id = $1::int', [Number(target.id)], MAX_FAMILY_ROWS);
    if (t.table === 'page_aliases') {
      const own = await bounded(() => tx.executeRaw<{ alias_norm: string }>(`/* shadow write preimage */ SELECT alias_norm FROM page_aliases WHERE source_id = $1 AND slug = $2 AND origin = 'frontmatter' LIMIT ${MAX_FAMILY_ROWS + 1}`, [target.source, target.slug]));
      if (own.length > MAX_FAMILY_ROWS) throw new Error('preimage_too_large');
      norms = [...new Set([...own.map((r) => r.alias_norm), ...(t.norms ?? [])])].sort();
      aliases = norms.length ? await rowsOf('page_aliases', `t.source_id = $1 AND t.alias_norm = ANY($2::text[]) AND t.origin = 'frontmatter'`, [target.source, norms], MAX_FAMILY_ROWS) : [];
      // The store keeps no case_sensitive or alias_text for a frontmatter row: such a row cannot be copied as it is.
      if (aliases.some((a) => (a.case_sensitive !== null && a.case_sensitive !== 'false') || a.alias_text !== null)) throw new Error('family_alias_columns');
      const named = [...new Set(aliases.map((a) => a.slug).filter((s): s is string => !!s && s !== target.slug))];
      if (named.length > MAX_PRE_PAGES) throw new Error('preimage_too_large');
      if (named.length) pages.push(...await rowsOf('pages', 't.source_id = $1 AND t.slug = ANY($2::text[])', [target.source, named], MAX_PRE_PAGES));
      if (named.some((slug) => slug !== slug.toLowerCase())) throw new Error('family_mixed_case_slug');
      // The primary alias read hides the rows of a quarantined page (pageReadFilter): its answer cannot show what the write did.
      const ids = pages.map((p) => Number(p.k0));
      const [hidden] = await bounded(() => tx.executeRaw<{ n: unknown }>(`/* shadow write preimage */ SELECT count(*)::int AS n FROM pages t WHERE t.id = ANY($1::int[]) AND NOT (${quarantineFilterFragment('t')})`, [ids]));
      if (Number(hidden?.n ?? 0) > 0) throw new Error('family_alias_page_quarantined');
    }
    if (pages.some((p) => p.deleted_at)) throw new Error('soft_deleted_page');
    const named = [...new Set(pages.map((p) => p.source_id ?? 'default'))].filter((id) => id !== 'default');
    const sources = named.length ? await rowsOf('sources', 't.id = ANY($1::text[])', [named], MAX_PRE_PAGES) : [];
    const bare = (rows: Row[]): Row[] => rows.map(({ k0: _key, ...rest }) => rest);
    return { table: t.table, sources: bare(sources), pages: bare(pages), links: [], tags: bare(tags), content_chunks: bare(chunks), page_aliases: bare(aliases), norms, target, ...(model === undefined ? {} : { model }), ...(sourceVersion === undefined ? {} : { sourceVersion }), ...(txEmbedded?.length ? { txEmbedded } : {}) };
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
 * is read the same way, since `content_chunks` is a bookkeeping table there; one with no readable table is a lone table lock; one that writes `sources`
 * never is: a source delete cascades to the page's rows), a mapped write whose tables include neither it nor `sources` (a page write only when it is one of PAGE_SAFE or another family's; for aliases, never putPage, which can change the
 * frontmatter quarantine the alias read filters on), or (chunks, tags) a write of the family to another page; a later compared write of the same
 * family and page is replayed (`then`), except a sealed upsertChunks (`chunk_seal_partial`) and one whose arguments could not be kept as they were
 * when it ran (`family_args_unreadable`), one that threw or rejected on the primary (`family_later_write_failed`: the wrapper marks it, and the
 * replay would apply a write the primary never made) and a setPageAliases that names a norm outside the preimage's (`family_alias_later_norm`: the read-back
 * would not show its result); a later replaceDerivedAliases leaves the frontmatter rows alone. Any other is `in_transaction_later_write`.
 *
 * Chunks have two more rules. The primary reads the embedding model once per process (engine-sql/chunks.ts), so any write of the transaction, before
 * or after the sample, that may change it (`cfg` names an embedding key or is unknown, or a raw statement writes `config` or cannot be read) is
 * `chunk_model_changed`. And within one transaction the first vector of a chunk wins over a later one of the same text (chunkEmbeddingWinner).
 */
export function familyJudge(log: ReadonlyArray<FamilyLogEntry>, at: number, op: string, pre: FamilyPre): { bad: string | null; then: Array<[string, unknown[]]> } {
  const table = FAMILY_WRITES.get(op)!;
  const own = new Set([`${table}\0${pre.target.source}\0${pre.target.slug}`, `${table}\0#${pre.target.id}`]);
  const then: Array<[string, unknown[]]> = [];
  if (table === 'content_chunks' && log.some((w, i) => i !== at && mayChangeModel(w))) return { bad: 'chunk_model_changed', then };
  if (log[at]?.lost) return { bad: 'family_args_unreadable', then };
  for (const [i, w] of log.entries()) {
    if (i <= at || w.kind === 'seal' || w.name === 'createVersion') continue;
    if (w.name === 'executeRaw') {
      const touched = rawTables(w.sql);
      if (touched ? !touched.includes(table) && !touched.includes('sources') && (w.kind === 'bookkeeping' || !touched.includes('pages')) : w.kind === 'bookkeeping') continue;
      return { bad: 'in_transaction_later_write', then };
    }
    if (w.kind === 'bookkeeping') continue;
    if (FAMILY_WRITES.get(w.name) === table) {
      if (own.has(w.key)) {
        if (w.lost) return { bad: 'family_args_unreadable', then };
        // A write that failed changed nothing the commit kept (the primary undoes it in its own savepoint), and replayed it could: it is not replayed.
        if (w.failed) return { bad: 'family_later_write_failed', then };
        // The alias read-back answers only the norms fixed at the preimage (pre.norms): a later replacement that names another norm has a result no answer shows.
        if (w.name === 'setPageAliases' && laterNorms(w.args).some((n) => !pre.norms.includes(n))) return { bad: 'family_alias_later_norm', then };
        if (sealedUpsert(w.name, w.args ?? [])) return { bad: 'chunk_seal_partial', then };
        try { then.push([w.name, familyArgs(w.name, w.args ?? [])]); continue; } catch (error) { return { bad: (error as Error).message, then }; }
      }
      if (table !== 'page_aliases' && w.key) continue;
      return { bad: 'in_transaction_later_write', then };
    }
    if (table === 'page_aliases' && w.name === 'replaceDerivedAliases') continue;
    const tables = memberKind(w.name) === 'mapped' ? WRITE_MAP[w.name]!.tables : undefined;
    const pageSafe = PAGE_SAFE.has(w.name) && !(table === 'page_aliases' && w.name === 'putPage');
    if (tables && !tables.includes(table) && !tables.includes('sources') && (!tables.includes('pages') || pageSafe || FAMILY_WRITES.has(w.name))) continue;
    return { bad: 'in_transaction_later_write', then };
  }
  if (table === 'content_chunks') {
    let first: [string, unknown[]];
    try { first = [op, familyArgs(op, log[at]?.args ?? [])]; } catch (error) { return { bad: (error as Error).message, then }; }
    if (chunkEmbeddingWinner(pre, [first, ...then])) return { bad: 'chunk_same_transaction_embedding', then };
  }
  return { bad: null, then };
}

/** The norms a later setPageAliases names, as familyTarget reads them; one that cannot be read names a norm no answer covers. */
const laterNorms = (args: unknown[] | undefined): string[] => {
  const norms = args?.[2];
  return Array.isArray(norms) ? norms.map((n) => (typeof n === 'string' ? n : '\0unreadable')).filter((n) => n.length > 0) : ['\0unreadable'];
};
/** One write of a transaction as the sampler notes it (write-capture.ts): `cfg` the config keys a mapped write may change (null: unknown), `lost` when its arguments could not be kept, `failed` when the call threw or rejected (family writes only, wrapper.ts). */
export interface FamilyLogEntry { name: string; key: string; args?: unknown[]; kind?: string; sql?: unknown; cfg?: string[] | null; lost?: boolean; failed?: boolean }
/** The config keys that pick the model or the column of a chunk's vector (chunkModel). */
const MODEL_KEYS: ReadonlySet<string> = new Set(['embedding_model', 'search_embedding_column', 'embedding_columns']);
/**
 * True when a write may change what chunkModel reads. A mapped write that writes `config` names its keys (`cfg`); a raw statement is read before its
 * kind, since the capture calls a config-only raw write bookkeeping. Unmapped members are taken not to write config (the write map lists every member
 * that does).
 */
function mayChangeModel(w: FamilyLogEntry): boolean {
  if (w.name === 'executeRaw') { const touched = rawTables(w.sql); return touched ? touched.includes('config') : w.kind !== 'bookkeeping'; }
  if (w.cfg === undefined) return false;
  return w.cfg === null || w.cfg.some((k) => MODEL_KEYS.has(k));
}
/** A pgvector value as a row read gives it (`[1,2,3]` text) or as a write passes it, as the digest the answers use; null when it cannot be read. */
const storedDigest = (v: unknown): string | null => { try { return vectorDigest(typeof v === 'string' ? JSON.parse(v) : v); } catch { return null; } };
/** A chunk's text as the primary stores and moves it: its source and its text with the characters the engine strips removed (sanitizeText). */
const chunkKey = (source: unknown, text: unknown): string => JSON.stringify([source ?? null, typeof text === 'string' ? sanitizeText(text) : null]);
type Held = { key: string; digest: string | null; model: unknown; hash: unknown };
/**
 * True when a chunk write of the transaction (the sample, then the replayed later writes) gives a chunk text a vector, a model or an embedding input
 * hash other than the one it already has from this transaction. The primary keeps the first (its `embedded_at` is the transaction's start, and a later
 * one is not newer: engine-sql/chunks.ts), also when it moves the embedded row to the index the later write names (moveDisplacedChunksAndPrune) and
 * when the text differs only by characters it strips; the store takes the last. A chunk this transaction embedded before the sample is in
 * `pre.txEmbedded`; a seal deletes the page's chunks first, so it starts from none.
 */
function chunkEmbeddingWinner(pre: FamilyPre, writes: Array<[string, unknown[]]>): boolean {
  let held = new Map<number, Held>();
  const embedded = new Set(pre.txEmbedded ?? []);
  for (const row of pre.content_chunks) {
    const index = Number(row.chunk_index);
    if (embedded.has(index) && row.embedding !== null && row.embedding !== undefined) held.set(index, { key: chunkKey(row.chunk_source, row.chunk_text), digest: storedDigest(row.embedding), model: row.model, hash: row.embedding_input_hash ?? null });
  }
  for (const [name, raw] of writes) {
    if (name === 'deleteChunks') { held.clear(); continue; }
    if (name !== 'upsertChunks' && name !== 'sealChunks') continue;
    if (name === 'sealChunks') held.clear();
    const args = withChunkModel(name, raw, pre.model);
    const chunks = (Array.isArray(args[1]) ? args[1] as Array<Record<string, unknown>> : []).filter((c) => c && typeof c === 'object');
    const incoming = new Map(chunks.map((c) => [Number(c.chunk_index), chunkKey(c.chunk_source, c.chunk_text)]));
    // The row the primary keeps for a listed chunk: the one at its index with the same text, else an embedded row of the same text it may move there.
    const kept = (index: number, key: string): Held | undefined => {
      const here = held.get(index);
      if (here?.key === key) return here;
      for (const [at, h] of held) if (h.key === key && incoming.get(at) !== key) return h;
      return undefined;
    };
    const next = sealedUpsert(name, raw) ? new Map(held) : new Map<number, Held>();
    for (const c of chunks) {
      const index = Number(c.chunk_index); const key = incoming.get(index)!;
      const was = kept(index, key);
      if (c.embedding !== null && c.embedding !== undefined) {
        const now: Held = { key, digest: storedDigest(c.embedding), model: c.model ?? pre.model, hash: c.embedding_input_hash ?? null };
        if (was && (was.digest === null || now.digest === null || was.digest !== now.digest || was.model !== now.model || was.hash !== now.hash)) return true;
        next.set(index, was ?? now);
      } else if (was) next.set(index, was);
      else next.delete(index);
    }
    held = next;
  }
  return false;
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
/**
 * The chunk answer: every stored row of the page's current generation (`rows`), and the rows a default read serves (`visible`: sealed or current
 * projection rows only), so a write that changes what is served but not what is stored is compared too.
 */
async function chunksOf(engine: Record<string, any>, pre: FamilyPre): Promise<unknown> {
  const sorted = (rows: Array<Record<string, unknown>>) => rows.map(chunkText).sort((a, b) => Number(a.chunk_index) - Number(b.chunk_index) || (String(a.chunk_source) < String(b.chunk_source) ? -1 : String(a.chunk_source) > String(b.chunk_source) ? 1 : 0));
  const rows = await engine.getChunks(pre.target.slug, { sourceId: pre.target.source, includeEmbedding: true, includeUnsealed: true }) as Array<Record<string, unknown>>;
  const visible = await engine.getChunks(pre.target.slug, { sourceId: pre.target.source, includeEmbedding: true }) as Array<Record<string, unknown>>;
  return { rows: sorted(rows), visible: sorted(visible) };
}
const aliasAnswer = (answer: Map<string, Array<{ slug: string; source_id: string }>>, norms: string[]): unknown =>
  norms.map((n) => [n, (answer.get(n) ?? []).map((r) => `${r.source_id}\0${r.slug}`).sort()]);
/** A tag's claim as both answers name it: `frontmatter` (import-owned), `added`, or `null` (a legacy row with no claim). */
const tagClass = (source: string | null): string | null => (source === null ? null : source === 'frontmatter' ? 'frontmatter' : 'added');

/**
 * A source's archive flag and row version (`xmin` and `ctid`: every update or re-insert of the row writes a new row version at a new place, even in
 * the transaction that wrote the version before), or null when the row is gone. A later write of the source row in the sample's own transaction is
 * refused by familyJudge first.
 */
const sourceState = async (engine: BrainEngine, source: string): Promise<{ archived: boolean; version: string } | null> => {
  const [row] = await engine.executeRaw<{ archived: unknown; version: unknown }>(`/* shadow write read-back */ SELECT archived, xmin::text || ':' || ctid::text AS version FROM sources WHERE id = $1`, [source]);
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


/** What the compare child gets for a chunk, tag or alias write: the pilot's line shape (`pre` is a FamilyPre) with the family's table in `fam`. */
export interface FamilyWriteEvent extends WriteEvent { fam: string }

/**
 * The config keys a mapped member may write, read from its write plan (write-map.ts): undefined when it writes no config, null when a key cannot be
 * named. familyJudge uses it to see a change of the embedding model.
 */
export function configKeys(name: string, args: unknown[]): string[] | null | undefined {
  const spec = memberKind(name) === 'mapped' ? WRITE_MAP[name] : undefined;
  if (!spec?.tables.includes('config')) return undefined;
  try {
    // Read before the primary write, so the plan sees the primitive arguments only: every config key a plan names comes from a constant or a
    // primitive argument (setConfig's key), and an object argument, where a getter could run caller code, is never read.
    const plan = spec.plan?.(args.map((v) => (v !== null && (typeof v === 'object' || typeof v === 'function') ? undefined : v)));
    if (!plan) return null;
    const keys = plan.filter((t) => t.relation === 'config').map((t) => t.sel?.key);
    return keys.length && keys.every((k) => typeof k === 'string') ? keys as string[] : null;
  } catch { return null; } // silent-read-ok: a config key the plan cannot name is null, and familyJudge then treats the write as one that may change the model (it fails closed)
}

/**
 * An upper bound of the memory a decoded argument list holds (strings at two bytes a code unit, buffers at their size), counted only up to `limit`:
 * past it the answer is `limit + 1`. A transaction charges what a family sample keeps until its commit to MAX_FAMILY_SCOPE_BYTES with it.
 */
export function heldBytes(args: unknown[], limit: number): number {
  let total = 0; const seen = new Set<object>();
  const walk = (v: unknown): void => {
    if (total > limit) return;
    if (typeof v === 'string') { total += 16 + v.length * 2; return; }
    if (v === null || typeof v !== 'object') { total += 8; return; }
    if (seen.has(v)) return;
    seen.add(v);
    if (ArrayBuffer.isView(v) || v instanceof ArrayBuffer) { total += 16 + v.byteLength; return; }
    total += 16;
    if (v instanceof Map) { for (const [k, x] of v) { walk(k); walk(x); } return; }
    if (v instanceof Set) { for (const x of v) walk(x); return; }
    for (const k of Object.keys(v)) { total += 16 + k.length * 2; walk((v as Record<string, unknown>)[k]); }
  };
  try { walk(args); } catch { return limit + 1; } // silent-read-ok: a value the walk cannot read is counted as over the budget, so its arguments are not kept
  return total > limit ? limit + 1 : total;
}

/** What the sampler (write-capture.ts `createWriteSampler`) hands the family sampling: its own send, its one argument encoding and its read-back tracking. */
export interface FamilyEnv {
  send(event: WriteEvent): void;
  uncomparable(op: string, reason: string): void;
  /** Runs `body` off the request path as a tracked read-back: `settle` waits for it, and once it is abandoned (`alive` false) it sends nothing. */
  track(body: (alive: () => boolean) => Promise<void>): void;
  /** The arguments as a sample keeps them: encoded once, when the call is made (and the shadow's own decoded copy of that encoding). */
  capture(args: unknown[]): { encoded: unknown[]; text: string; seen: unknown[] };
  /** Watches the primary call's outcome (write-capture.ts `watch`). */
  watch(name: string, value: unknown, args: unknown[], text: string, held: () => boolean): { outcome: Promise<{ failed: boolean; changed: boolean; bypassed: boolean }> };
  /** A wait `settle` makes for the commit or the rollback of the sample's transaction; `free` ends it. */
  pending(): { held: { abandoned: boolean }; free: () => void };
  /** The count of writes that can change a family row (`familyGeneration`, else `generation`): a move beyond the sampled write's own marks the sample `moved`. */
  generation(): number | undefined;
  timeout<T>(promise: Promise<T>, ms: number, onTimeout: () => void): Promise<T>;
  /** The reason a sample is not compared, from what its preimage step threw (write-capture.ts `reasonOf`). */
  reasonOf(error: unknown): string;
  preimageMs: number;
}
/** The reason a family sample is not compared, from what its preimage step threw. */
const familyReason = (env: FamilyEnv, error: unknown): string => { const why = (error as Error | null)?.message; return why && FAMILY_REASONS.has(why) ? why : env.reasonOf(error); };

/**
 * The sampling of a chunk, tag or alias write on an engine that is not Postgres (write-capture.ts `wrap` calls it before the line that counts any other write
 * outside the pilot as `capability_missing`). It mirrors the pilot's two paths (write-capture.ts `atRoot`, `inTransaction`): the write runs when it is called,
 * inside the statement hold that waits for the family preimage, and the read-back goes off the request path. A write in a transaction waits for the commit
 * (`familyJudge`, at `TxScope.commit`): the later writes it allows are replayed after it, in order.
 */
export function familySampling(env: FamilyEnv) {
  const { send, uncomparable } = env;
  /** Encodes what the replay runs and sends the sample: the typed answer of its family on the primary, `moved` by the family write counter or a change of the source row. */
  const back = async (alive: () => boolean, engine: BrainEngine, name: string, sent: unknown[], pre: FamilyPre, before: number | undefined, then: Array<[string, unknown[]]>, own: number): Promise<void> => {
    try {
      const post = await primaryFamilyBack(engine, pre);
      const sourceMoved = await familySourceMoved(engine, pre);
      const after = env.generation();
      const moved = (before !== undefined && after !== undefined && after - before > own) || sourceMoved;
      if (alive()) send({ t: 'write', op: name, fam: pre.table, v: WRITE_SAMPLE_FORMAT, producer_adapter_version: shadowAdapterVersion(), args: sent, pre, post: encodeValue(post), moved, ...(then.length ? { then: then.map(([op, a]) => [op, encodeArgs(a, { left: CAPTURE_BUDGET_BYTES })]) } : {}) } as FamilyWriteEvent);
    } catch { if (alive()) uncomparable(name, 'readback_failed'); } // silent-read-ok: a read-back that fails is one more uncomparable sample, never a match
  };
  /** Charges what a sample keeps until the commit to the transaction's family budget; past it the sample is `preimage_too_large` and keeps nothing. */
  const charge = (scope: Scope, held: unknown[]): void => {
    const bytes = heldBytes(held, MAX_FAMILY_SCOPE_BYTES - scope.famBytes);
    if (scope.famBytes + bytes > MAX_FAMILY_SCOPE_BYTES) throw new Error('preimage_too_large');
    scope.famBytes += bytes;
  };

  /** A family write inside a transaction: the preimage is read on its connection in a savepoint, the write runs when it is called, and the sample waits for the commit. */
  const inTransaction = (scope: Scope, tx: BrainEngine, name: string, args: unknown[], text: string, fam: FamilyTarget, sent: unknown[], run: () => unknown): unknown => {
    const s: TxSample = { at: scope.log.length, key: '', op: name, fam: fam.table };
    scope.samples.push(s);
    const wait = env.pending(); s.held = wait.held; s.free = wait.free;
    const h = scope.hold;
    if ([...scope.running].some((c) => c.callback) || h.nested > 0) s.bad = 'in_transaction_busy';
    else try { charge(scope, [sent]); } catch (error) { s.bad = familyReason(env, error); } // the encoded arguments the sample holds until its read-back, as well as its preimage rows
    if (s.bad) return run();
    const before = env.generation();
    const deadline = Date.now() + env.preimageMs;
    const closing = closeHoldInOrder(h);
    let opened = false;
    let value: unknown;
    try { value = run(); } catch (error) { void closing.then((open) => open()); s.bad = 'primary_write_failed'; throw error; }
    const { outcome } = env.watch(name, value, args, text, () => !opened);
    const read = (async () => {
      const open = await closing;
      try {
        const out: FamilyReadOut = { bytes: 0, budget: MAX_FAMILY_SCOPE_BYTES - scope.famBytes };
        s.famPre = await readFamilyPreimage(scope.root, fam, Math.max(0, deadline - Date.now()), undefined, tx, out); // earlier writes of the transaction are in it; later ones are judged at the commit (familyJudge)
        scope.famBytes += out.bytes;
      } catch (error) { s.bad ??= familyReason(env, error); } finally { opened = true; open(); } // the savepoint is rolled back by now: the held statements go out after it
    })();
    const call = { name: 'shadow-sample', callback: false, done: Promise.resolve() };
    call.done = (async () => {
      await read;
      const out = await outcome;
      if (out.failed) { s.bad ??= 'primary_write_failed'; return; }
      if (out.bypassed) s.bad ??= 'hold_bypassed';
      if (out.changed) s.bad ??= 'args_changed';
      if (s.famPre && !s.bad) { const pre = s.famPre; s.read = (then) => env.track((alive) => back(alive, scope.root, name, sent, pre, before, then as Array<[string, unknown[]]>, scope.followed ? 1 : 0)); }
    })().catch(() => { s.bad ??= 'preimage_unreadable'; }).finally(() => { scope.running.delete(call); });
    scope.running.add(call); // the transaction's end waits for it (wrapper.ts drained), so the hold is open before the COMMIT
    return value;
  };

  /** A family write outside a transaction: it runs inside its own hold while the preimage is read in a snapshot of its own, then the read-back goes off the request path. */
  const atRoot = (engine: BrainEngine, name: string, args: unknown[], text: string, fam: FamilyTarget, sent: unknown[], run: () => unknown): unknown => {
    // Another sampled write's root hold on this engine is closed or still sending: this write is not held, and neither sample is compared (statement-hold.ts `rootHoldBusy`).
    if (rootHoldBusy(engine)) { uncomparable(name, 'hold_overtaken'); return run(); }
    const hold = newHold();
    const close = closeHold(hold);
    let opened = false;
    let overtaken = false;
    const settled = registerRootHold(engine, hold, () => { overtaken = true; open(); });
    const open = (): void => { opened = true; settled(); close(); };
    const before = env.generation();
    let value: unknown;
    try { value = rootHold.run({ engine, hold }, run); } catch (error) { open(); uncomparable(name, 'primary_write_failed'); throw error; }
    const { outcome } = env.watch(name, value, args, text, () => !opened);
    const ms = env.preimageMs;
    env.track(async (alive) => {
      const signal = { aborted: false };
      let pre: FamilyPre;
      try {
        pre = await env.timeout(readFamilyPreimage(engine, fam, ms, signal, undefined, { bytes: 0 }), ms, () => { signal.aborted = true; open(); });
      } catch (error) {
        open();
        const out = await outcome;
        const why = familyReason(env, error);
        // A refusal the preimage names (a page that is not there, another embedding column) is the reason even when the primary refused the write too; as in a transaction.
        if (alive()) uncomparable(name, FAMILY_REASONS.has(why) ? why : out.failed ? 'primary_write_failed' : overtaken ? 'hold_overtaken' : why);
        return;
      } finally { open(); }
      const out = await outcome;
      if (!alive()) return;
      if (out.failed) { uncomparable(name, 'primary_write_failed'); return; }
      if (overtaken) { uncomparable(name, 'hold_overtaken'); return; }
      if (out.bypassed) { uncomparable(name, 'hold_bypassed'); return; }
      if (out.changed) { uncomparable(name, 'args_changed'); return; }
      await back(alive, engine, name, sent, pre, before, [], 1);
    });
    return value;
  };

  return {
    /**
     * One sampled family write (a member of FAMILY_WRITES or FAMILY_SKIPS), always run as it was called. `scope`: the outermost transaction's, when the write is made in one
     * and its writes are sampled (`txSampled`, the sampler's test switch); a write in any other transaction is uncomparable `in_transaction`.
     */
    sample(name: string, args: unknown[], c: { engine: BrainEngine; scope?: Scope; inTransaction: boolean; nested: boolean; txSampled: boolean }, run: () => unknown): unknown {
      const skip = FAMILY_SKIPS.get(name);
      if (skip) { send({ t: 'write', op: name, outcome: skip.outcome, ...(skip.outcome === 'capability_missing' ? { family: skip.key } : { reason: skip.key }) }); return run(); }
      const scope = c.inTransaction && c.txSampled && !c.nested ? c.scope : undefined;
      if (c.inTransaction && !scope) { uncomparable(name, 'in_transaction'); return run(); }
      if (!plainArgs(args)) { uncomparable(name, 'unreadable_args'); return run(); }
      let kept: { encoded: unknown[]; text: string; seen: unknown[] };
      try { kept = env.capture(args); } catch (error) { uncomparable(name, env.reasonOf(error)); return run(); }
      const { text, seen } = kept;
      // The Rust store refuses the seal stamp (every markdown import) and an embedding column descriptor: the write is a missing capability, never replayed without them.
      if (sealedUpsert(name, seen) || columnUpsert(name, seen)) { send({ t: 'write', op: name, outcome: 'capability_missing', family: 'content_chunks:rust_option_missing' }); return run(); }
      let fam: FamilyTarget; let sent: unknown[];
      try { fam = familyTarget(name, seen); sent = encodeArgs(familyArgs(name, seen), { left: CAPTURE_BUDGET_BYTES }); } catch (error) {
        const why = familyReason(env, error);
        uncomparable(name, why === 'preimage_unreadable' ? 'family_target_unreadable' : why); return run();
      }
      return scope ? inTransaction(scope, c.engine, name, args, text, fam, sent, run) : atRoot(c.engine, name, args, text, fam, sent, run);
    },
  };
}
