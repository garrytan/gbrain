/**
 * Write comparisons for a page save and its own derived-link rewrite (write-capture.ts pairs them; write-compare.ts has the design). A sampled putPage in a
 * transaction whose next write to the same page is `replaceDerivedLinks` for that page is replayed with it: the sample copies the rows the rewrite reads and
 * changes (the links it owns, its endpoints, and the derived-link side rows of every copied page) and reads the side rows back on both engines.
 * Tests only: transaction capture is off in production (write-capture.ts `captureTransactionWritesForTests`).
 */
import type { BrainEngine } from '../core/engine.ts';
import { primeRelationSemantics } from '../core/link-semantics-pack.ts';
import { deriveTemporalEvidence } from '../core/link-temporal-evidence.ts';
import { isTemporalLinkType, temporalLinkTypes } from '../core/link-validity.ts';
import { MAX_PRE_LINKS, MAX_PRE_PAGES, MAX_PRE_SIDE_ROWS, type PageRef, type SidesRead, type SideRows } from './write-compare.ts';

type Row = Record<string, string | null>;
/** One preimage read's bounded row read (write-capture.ts `preimageSession`): every stored column as text plus `k0`, the first of `keys` (default `id`); more than `limit` rows throws `preimage_too_large`. */
/** The side rows a paired sample copies (PreImage `wanted_links`, `link_relationships`, `link_transitions`). */
export interface DerivedSides { wanted_links: Row[]; link_relationships: Row[]; link_transitions: Row[] }
export type RowsOf = (relation: string, where: string, params: unknown[], limit: number, keys?: readonly string[]) => Promise<Row[]>;

/** The options the Rust replaceDerivedLinks carries (store-members/link-queries.ts `derivedItem`: `semanticsPrimed` it ignores). Any other option, or an origin snapshot, it refuses: the sample is `rust_derived_option_unsupported`. */
export const DERIVED_OPTIONS: ReadonlySet<string> = new Set(['includeFrontmatter', 'preserveExisting', 'includeLegacyNullProducer', 'expectedEndpoints', 'semanticsPrimed']);
/** The origin fields a replay rebinds or reads. */
const ORIGIN_FIELDS: ReadonlySet<string> = new Set(['slug', 'sourceId', 'expectedRevision', 'sourceIncarnation']);

/** The rewrite's origin page, or null when its first argument does not name one. */
export function derivedOrigin(args: unknown[]): (PageRef & { expectedRevision?: unknown }) | null {
  const o = args[0] as { slug?: unknown; sourceId?: unknown; expectedRevision?: unknown } | null | undefined;
  return o && typeof o === 'object' && typeof o.slug === 'string' && o.slug && typeof o.sourceId === 'string' && o.sourceId ? { source: o.sourceId, slug: o.slug, expectedRevision: o.expectedRevision } : null;
}

/** Why the replay cannot carry this rewrite as it was called, or null: an origin snapshot or an option the Rust store refuses (`wanted`, `lineGrammar`, `temporalBody`). */
export function derivedArgsRefused(args: unknown[]): string | null {
  const origin = args[0] as Record<string, unknown> | null | undefined;
  if (!derivedOrigin(args) || !Array.isArray(args[1])) return 'target_unresolved';
  if (Object.keys(origin!).some((k) => !ORIGIN_FIELDS.has(k) && !(k === 'snapshot' && origin!.snapshot === undefined))) return 'rust_derived_option_unsupported';
  const opts = (args[2] ?? {}) as Record<string, unknown>;
  if (typeof opts !== 'object' || Object.entries(opts).some(([k, v]) => !DERIVED_OPTIONS.has(k) && v !== undefined)) return 'rust_derived_option_unsupported';
  return null;
}

/** Every page the rewrite's rows and endpoint checks name, the origin first. */
function namedPages(args: unknown[]): PageRef[] {
  const origin = derivedOrigin(args)!;
  const refs: PageRef[] = [origin];
  const add = (slug: unknown, source: unknown): void => { if (typeof slug === 'string' && slug) refs.push({ source: typeof source === 'string' && source ? source : origin.source, slug }); };
  for (const l of args[1] as any[]) { add(l?.from_slug, l?.from_source_id); add(l?.to_slug, l?.to_source_id); add(l?.origin_slug, l?.origin_source_id); }
  for (const e of ((args[2] as { expectedEndpoints?: unknown } | undefined)?.expectedEndpoints ?? []) as any[]) add(e?.slug, e?.sourceId);
  return [...new Map(refs.map((r) => [`${r.source}\0${r.slug}`, r])).values()];
}

const strings = (rows: Row[], ...keys: string[]): string[] => [...new Set(keys.flatMap((k) => rows.map((r) => r[k])).filter((v): v is string => typeof v === 'string'))];

/**
 * The rows a page's own derived-link rewrite reads and changes, read on the transaction's connection after the page save and before the rewrite (the held
 * statements of the save go first): the origin and every page the rewrite names, the links the origin owns (from it, or authored by it), and, to a fixpoint,
 * the pages those rows name, the links among all copied pages and the link transitions of any copied page (authored by one, or between two). Then the
 * relationships between copied pages and the wanted rows they author. Only the origin's links are copied, never every link to it, so a hub origin is not
 * refused for its inbound links (the read-back reads links among the copy, which the fixpoint already holds).
 * Throws `rust_temporal_evidence_missing` (ruling EMBER-lane12-temporal:1230-PST A) when a row is of a temporal link type (the active packs' semantics, primed first), the saved body states a dated
 * transition on its own (explicit grammar with a full-path target), or the origin already owns temporal links, transitions or a scope-'all' relationship (link-temporal-apply.ts `relationshipKeysForOrigin`): the SQL engines write temporal evidence on
 * the rewrite and the Rust store on master does not (the port is origin/rust-engine/main 52d6a1e9fa, link-queries.ts `finishDerived`).
 */
export async function derivedClosure(rowsOf: RowsOf, tx: BrainEngine, live: () => void, args: unknown[]): Promise<{ pages: Row[]; links: Row[]; sides: DerivedSides }> {
  // The semantics are process-global and hold the built-in table until a write entry point primes them; the save does not, and the held rewrite does
  // (derived-links.ts) unless its caller says it already primed them (`semanticsPrimed`), so the checks below prime exactly when the rewrite will: priming
  // for a caller that did would replace the semantics it chose and change what the primary writes.
  live(); if (!(args[2] as { semanticsPrimed?: unknown } | undefined)?.semanticsPrimed) await primeRelationSemantics(tx);
  if ((args[1] as any[]).some((l) => isTemporalLinkType(typeof l?.link_type === 'string' ? l.link_type : undefined))) throw new Error('rust_temporal_evidence_missing');
  const named = namedPages(args);
  const pages = await rowsOf('pages', '(t.source_id::text, t.slug::text) IN (SELECT * FROM unnest($1::text[], $2::text[]))', [named.map((r) => r.source), named.map((r) => r.slug)], MAX_PRE_PAGES);
  const page = pages.find((p) => p.source_id === named[0]!.source && p.slug === named[0]!.slug);
  const origin = page?.k0;
  if (!page || !origin) throw new Error('target_unresolved'); // the save just wrote it: a rewrite of a page the copy cannot find compares nothing
  // An explicit dated statement naming a full path (`Started works_at [[org/acme]]`) is evidence without any temporal row (link-temporal-evidence.ts).
  if (deriveTemporalEvidence({ slug: page.slug!, compiled_truth: page.compiled_truth ?? '', timeline: page.timeline ?? '', frontmatter: {} }, []).transitions.length) throw new Error('rust_temporal_evidence_missing');
  live();
  const [owned] = await tx.executeRaw<{ n: string }>(`/* shadow write preimage */ SELECT count(*)::text AS n FROM (
      SELECT 1 FROM links WHERE (origin_page_id = $1::int OR (origin_page_id IS NULL AND from_page_id = $1::int)) AND link_type = ANY($2::text[])
      UNION ALL SELECT 1 FROM link_transitions WHERE origin_page_id = $1::int
      UNION ALL SELECT 1 FROM link_relationships WHERE from_page_id = $1::int AND scope = 'all') AS owned`, [origin, temporalLinkTypes()]);
  if (Number(owned?.n ?? 0) > 0) throw new Error('rust_temporal_evidence_missing');
  const links = await rowsOf('links', 't.from_page_id::text = $1 OR t.origin_page_id::text = $1', [origin], MAX_PRE_LINKS);
  const transitions: Row[] = [];
  for (let size = -1; pages.length !== size;) {
    size = pages.length;
    const known = strings(pages, 'k0');
    const seenLinks = new Set(links.map((l) => l.k0)); const seenMoves = new Set(transitions.map((t) => t.k0));
    links.push(...(await rowsOf('links', 't.from_page_id::text = ANY($1::text[]) AND t.to_page_id::text = ANY($1::text[])', [known], MAX_PRE_LINKS)).filter((l) => !seenLinks.has(l.k0)));
    transitions.push(...(await rowsOf('link_transitions', 't.origin_page_id::text = ANY($1::text[]) OR (t.from_page_id::text = ANY($1::text[]) AND t.to_page_id::text = ANY($1::text[]))', [known], MAX_PRE_SIDE_ROWS)).filter((t) => !seenMoves.has(t.k0)));
    if (links.length > MAX_PRE_LINKS || transitions.length > MAX_PRE_SIDE_ROWS) throw new Error('preimage_too_large');
    const more = strings([...links, ...transitions], 'from_page_id', 'to_page_id', 'origin_page_id').filter((id) => !known.includes(id));
    if (more.length) pages.push(...await rowsOf('pages', 't.id::text = ANY($1::text[])', [more], MAX_PRE_PAGES));
    if (pages.length > MAX_PRE_PAGES) throw new Error('preimage_too_large');
  }
  const ids = strings(pages, 'k0');
  const relationships = await rowsOf('link_relationships', 't.from_page_id::text = ANY($1::text[]) AND t.to_page_id::text = ANY($1::text[])', [ids], MAX_PRE_SIDE_ROWS, ['from_page_id', 'to_page_id', 'link_type', 'scope']);
  const wanted = await rowsOf('wanted_links', 't.origin_page_id::text = ANY($1::text[])', [ids], MAX_PRE_SIDE_ROWS);
  return { pages, links, sides: { wanted_links: wanted, link_relationships: relationships, link_transitions: transitions } };
}

/**
 * The primary's read of the derived-link side rows for the pages `refs` name, in the form the Rust store answers (rust/docs/store/extraction.md
 * `readLinkComparisonRows`): ids replaced by page names, every value text. A wanted row is read when its origin is in the set, a relationship when both its
 * ends are, a transition when its origin is or both its ends are. Each relation is bounded to MAX_PRE_SIDE_ROWS (more is `readback_too_large`).
 * Named cut: `evidence_hash` is compared as stored, never recomputed on either side.
 */
export const readSideRows = (engine: BrainEngine): SidesRead => async (refs) => {
  const params = [refs.map((r) => r.source), refs.map((r) => r.slug)];
  const set = 'SELECT p.id FROM pages p WHERE (p.source_id::text, p.slug::text) IN (SELECT * FROM unnest($1::text[], $2::text[]))';
  const day = (c: string): string => `to_char(${c}, 'YYYY-MM-DD')`;
  // A range list printed with ::text follows the session DateStyle; the Rust copy prints ISO, so each bound goes through to_char (infinity stays as text).
  const bound = (c: string): string => `coalesce(CASE WHEN isfinite(${c}) THEN ${day(c)} ELSE ${c}::text END, '')`;
  const ranges = (c: string): string => `'{' || coalesce((SELECT string_agg(CASE WHEN lower_inc(x) THEN '[' ELSE '(' END || ${bound('lower(x)')} || ',' || ${bound('upper(x)')}
      || CASE WHEN upper_inc(x) THEN ']' ELSE ')' END, ',' ORDER BY x) FROM unnest(${c}) AS x), '') || '}'`;
  const read = async (sql: string): Promise<unknown[]> => {
    const rows = await engine.executeRaw<Record<string, unknown>>(`/* shadow write sides */ ${sql} LIMIT ${MAX_PRE_SIDE_ROWS + 1}`, params);
    if (rows.length > MAX_PRE_SIDE_ROWS) throw new Error('readback_too_large');
    return rows;
  };
  const sides: SideRows = {
    wanted: await read(`SELECT o.source_id AS origin_source_id, o.slug AS origin_slug, w.source_id, w.producer, w.ref_kind, w.target_source_id, w.target_ref, w.link_type, w.context,
      CASE WHEN w.checked_at = '-infinity' THEN 'pending' ELSE 'timed' END AS checked
      FROM wanted_links w JOIN pages o ON o.id = w.origin_page_id WHERE w.origin_page_id IN (${set}) ORDER BY w.id`),
    relationships: await read(`SELECT f.source_id AS from_source_id, f.slug AS from_slug, t.source_id AS to_source_id, t.slug AS to_slug, r.link_type, r.scope, r.source_id, r.semantics,
      ${ranges('r.valid_ranges')} AS valid_ranges, r.status_now, ${day('r.first_start')} AS first_start, ${day('r.last_start')} AS last_start, ${day('r.last_end')} AS last_end,
      r.undated_present::text AS undated_present, r.undated_past::text AS undated_past, r.disputed::text AS disputed, (r.retired_at IS NOT NULL)::text AS retired, r.evidence_hash
      FROM link_relationships r JOIN pages f ON f.id = r.from_page_id JOIN pages t ON t.id = r.to_page_id
      WHERE r.from_page_id IN (${set}) AND r.to_page_id IN (${set}) ORDER BY r.from_page_id, r.to_page_id, r.link_type, r.scope`),
    transitions: await read(`SELECT x.source_id, f.source_id AS from_source_id, f.slug AS from_slug, t.source_id AS to_source_id, t.slug AS to_slug, o.source_id AS origin_source_id, o.slug AS origin_slug,
      x.link_type, x.kind, ${day('x.occurred_on')} AS occurred_on, x.date_precision, x.producer, x.line_hash, x.link_source
      FROM link_transitions x JOIN pages f ON f.id = x.from_page_id JOIN pages t ON t.id = x.to_page_id LEFT JOIN pages o ON o.id = x.origin_page_id
      WHERE x.origin_page_id IN (${set}) OR (x.from_page_id IN (${set}) AND x.to_page_id IN (${set})) ORDER BY x.id`),
  };
  return sides;
};
