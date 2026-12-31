import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes } from 'crypto';
import type { Page, PageInput, PageType, Chunk, SearchResult, StalePageRow } from './types.ts';
import { WORD_VOTE } from './search/word-vote.ts';
import type { Take, TakeKind, TakeHit } from './engine.ts';
import type { StaleTakeRow } from './takes-row-types.ts';
// Leaf modules (no imports) — safe here without a cycle. Single source of
// truth for the hash-ephemeral frontmatter keys shared with the importer.
import { QUARANTINE_KEY, CONTENT_FLAG_KEY } from './quarantine.ts';
import { EMBED_SKIP_KEY } from './embed-skip.ts';
import { withoutIndentation } from './trim-body.ts';
import { guardSegmentedBody } from './page-body/page-shape.ts';
import type { BodyStorage } from './page-body/types.ts';

/**
 * SHA-256 hash a token/secret for storage. Never store plaintext tokens.
 */
export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * Generate a cryptographically random token with a prefix.
 */
export function generateToken(prefix: string): string {
  return `${prefix}${randomBytes(32).toString('hex')}`;
}

/**
 * Validate and normalize a slug. Slugs are lowercased repo-relative paths.
 * Rejects empty slugs, path traversal (..), and leading /.
 *
 * SECURITY (#1647-slug / codex #6): also rejects a small set of dangerous
 * characters that survive the `..` check but can still produce a hostile
 * filename at the write-through FS sink or hide the real target — NUL/control
 * bytes, Unicode bidirectional/RTL overrides, backslashes, and URL-encoded
 * path separators/traversal. None appear in legitimate slugs (lowercase
 * alphanumerics, hyphens, dots, underscores, slashes, unicode letters, and CJK
 * all still pass), so this is pure hardening, not a behavior change. This is the
 * shared chokepoint for both `putPage` and `updateSlug` on both engines.
 */
export function validateSlug(slug: string): string {
  if (!slug || /(^|\/)\.\.($|\/)/.test(slug) || /^\//.test(slug)) {
    throw new Error(`Invalid slug: "${slug}". Slugs cannot be empty, start with /, or contain path traversal.`);
  }
  // Control / NUL bytes (C0 + DEL + C1).
  if (/[\x00-\x1f\x7f-\x9f]/.test(slug)) {
    throw new Error(`Invalid slug: "${slug}". Slugs cannot contain control characters.`);
  }
  // Unicode bidirectional / RTL overrides (visual-spoofing of the real path).
  if (/[\u202a-\u202e\u2066-\u2069]/.test(slug)) {
    throw new Error(`Invalid slug: "${slug}". Slugs cannot contain bidirectional/RTL override characters.`);
  }
  // Backslash (Windows-style separator / escape).
  if (slug.includes('\\')) {
    throw new Error(`Invalid slug: "${slug}". Backslashes are not allowed in slugs.`);
  }
  // URL-encoded path separators / traversal (%2e=., %2f=/, %5c=\).
  if (/%2e|%2f|%5c/i.test(slug)) {
    throw new Error(`Invalid slug: "${slug}". URL-encoded path separators are not allowed in slugs.`);
  }
  if (storedSlugScope.getStore() === slug) return slug;
  return normalizeSlug(slug);
}

/**
 * Runs `run` with `slug` (a page's exact stored spelling, not in normal form) kept as it is by validateSlug, so a write that
 * addresses an existing page stored before slugs were lowercased and composed changes that row and never creates a twin.
 * Only that one spelling is kept; every other slug is still normalized.
 */
export function withStoredSlug<T>(slug: string, run: () => T): T {
  return storedSlugScope.run(slug, run);
}
const storedSlugScope = new AsyncLocalStorage<string>();

/**
 * The one slug normal form: lowercase, then Unicode NFC. Writes store slugs in
 * this form (validateSlug) and every read that takes a slug from a caller
 * normalizes it the same way, so `People/Alice-Example` and a decomposed
 * `café` find the page `people/alice-example` / `café` was stored as.
 * NFC runs last because lowercasing can leave a sequence that is not composed.
 */
export function normalizeSlug(slug: string): string {
  return slug.toLowerCase().normalize('NFC');
}

/**
 * The extract_atoms completion marker key. The phase stamps
 * `substring(content_hash, 1, 16)` under this key when a page has been
 * mined; eligibility is `frontmatter->>ATOMS_SCAN_HASH_KEY <> substring
 * (content_hash, 1, 16)`. Owned by the phase (and the trusted local CLI);
 * untrusted remote writers must not set it (import-file.ts strips it on
 * `remote === true` so a remote put_page cannot suppress mining).
 */
export const ATOMS_SCAN_HASH_KEY = 'atoms_scan_hash';

/**
 * Frontmatter keys excluded from the content hash. Timestamp-bearing keys
 * (`captured_at`/`ingested_at`, stamped per capture call) and gate-derived
 * sanity markers (quarantine / content_flag / embed_skip, re-derived
 * deterministically on every import) would otherwise churn the hash on
 * every write and defeat the import skip — full rationale at the CV8/#1699
 * comment in `src/core/import-file.ts`.
 */
export const HASH_EPHEMERAL_FRONTMATTER_KEYS: readonly string[] = [
  'captured_at',
  'ingested_at',
  QUARANTINE_KEY,
  CONTENT_FLAG_KEY,
  EMBED_SKIP_KEY,
  // Same bug class as captured_at (CV8) and the gate markers (#1699):
  // extract-atoms stamps `atoms_scan_hash` INTO the frontmatter as its
  // completion marker, and eligibility compares that marker against
  // substring(content_hash, 1, 16). Without this exclusion, writing the
  // marker changes the very hash it is compared against, so every scanned
  // page re-arms on the next export->sync and the LLM extraction re-mines
  // the same sources into paraphrased near-duplicate atoms forever
  // (paraphrases defeat content_hash_duplicates). The marker is re-derived
  // deterministically from the body, so dropping it from the hash is safe.
  ATOMS_SCAN_HASH_KEY,
  // #5575 CEO-21: the lower-only `trust_tier` marker a below-owner write-through stamps. It labels the
  // content, it is not content: page purge tombstones match (source_id, content_hash) with or without it,
  // and an agent stamping it onto identical content is no content change. (The tier trigger still treats
  // it as content: trust/schema.ts TRUST_EPHEMERAL_FRONTMATTER_KEYS excludes it.)
  'trust_tier',
];

/**
 * SHA-256 hash of page content, used for import idempotency.
 *
 * #3694: this is now THE canonical formula, byte-identical to the importer's
 * (`importFromContent`). Pre-fix, this helper (used by both engines' putPage
 * fallback) hashed a different shape — no ephemeral-key strip, no tags — so
 * the same logical page got one hash from `putPage` and another from
 * `gbrain sync`/import, and every putPage→sync roundtrip re-chunked +
 * re-embedded unchanged content (real, unbounded embedding spend).
 *
 * Shape (field order is load-bearing — JSON.stringify serializes insertion
 * order and the digest is over the bytes):
 *   { title, type, compiled_truth, timeline||'', frontmatter*, tags* }
 * where frontmatter* is a copy stripped of HASH_EPHEMERAL_FRONTMATTER_KEYS
 * and the `tags` key, and tags* is `page.tags ?? frontmatter.tags` sorted
 * (importer parity: parseMarkdown hoists tags out of frontmatter; putPage
 * callers usually leave them inside — both now hash identically).
 *
 * The indentation of a region's first line isn't in the hash (#11933): gbrain once stored pages without it, and the hash of
 * such a page, a purged one's included, has to stay the hash of its file. Where that indentation matters, compare it
 * too (trim-body.ts `sameStart`).
 */
export function contentHash(page: PageInput): string {
  const { frontmatter, tags } = contentHashFrontmatterAndTags(page);
  return createHash('sha256')
    .update(JSON.stringify({
      title: page.title,
      type: page.type,
      compiled_truth: page.compiled_truth && withoutIndentation(page.compiled_truth),
      timeline: withoutIndentation(page.timeline || ''),
      frontmatter,
      tags,
    }))
    .digest('hex');
}

/**
 * The `frontmatter*` and `tags*` members of the content hash envelope: a copy
 * of the frontmatter without HASH_EPHEMERAL_FRONTMATTER_KEYS and `tags`, and
 * `page.tags ?? frontmatter.tags` as sorted strings. Shared with the streamed
 * form (page-body/content-hash-stream.ts) so both hash identical bytes.
 */
export function contentHashFrontmatterAndTags(page: Pick<PageInput, 'frontmatter' | 'tags'>): {
  frontmatter: Record<string, unknown>;
  tags: string[];
} {
  const fm: Record<string, unknown> = { ...(page.frontmatter || {}) };
  for (const k of HASH_EPHEMERAL_FRONTMATTER_KEYS) delete fm[k];
  const rawTags = page.tags ?? fm.tags;
  delete fm.tags;
  return { frontmatter: fm, tags: Array.isArray(rawTags) ? rawTags.map(t => String(t)).sort() : [] };
}

/**
 * The pre-#3694 putPage-side formula (no ephemeral strip, no tags array).
 * Kept ONLY so the importer can recognize a DB row written by the old
 * formula whose content is actually unchanged, stamp it with the canonical
 * hash, and skip the pointless re-chunk/re-embed. Do not use in new code.
 */
export function contentHashLegacy(page: PageInput): string {
  return createHash('sha256')
    .update(JSON.stringify({
      title: page.title,
      type: page.type,
      compiled_truth: page.compiled_truth,
      timeline: page.timeline || '',
      frontmatter: page.frontmatter || {},
    }))
    .digest('hex');
}

/**
 * True when a page body carries no real content (null/undefined/whitespace).
 *
 * A routine page edit is a read-modify-write: read the page, change it, put
 * it back. If the read intermittently returns empty (a store/consistency
 * hiccup, or a caller that assembled content from a failed read), the "edit"
 * is applied to nothing and `putPage` persists a blank body OVER real content
 * — `putPage`'s ON CONFLICT sets `compiled_truth = EXCLUDED.compiled_truth`
 * unconditionally, so the page is silently destroyed. Observed in production:
 * a live task/notes page wiped down to just its frontmatter, caught only
 * because the agent re-read the page and rebuilt it by hand. `isBlankBody`
 * is the predicate `putPage` uses to refuse that destructive overwrite.
 */
export function isBlankBody(body: string | null | undefined): boolean {
  return body == null || body.trim() === '';
}

/**
 * Validate a `source_id` is safe for use as a filesystem path segment AND
 * as a SQL identifier value. Used by the per-source disk-layout code in
 * patterns.ts/synthesize.ts before any `join(brainDir, source_id, ...)`
 * call, and at `putSource()` time so invalid ids never make it into the DB.
 *
 * **v0.38 (codex r2 P1-C, P1-D):** consolidated to import from
 * `src/core/source-id.ts` (dependency-free canonical module). The regex
 * TIGHTENED from the permissive `^[a-z0-9_-]+$` to the strict kebab-case
 * `^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$` — same regex `sources-ops` has
 * always enforced at creation time. Closes the drift between path-safety
 * and creation-time validation; no production source IDs break (none had
 * underscores, since `sources-ops` always rejected them).
 *
 * Re-exported here for back-compat with the pre-v0.38 `validateSourceId`
 * import. New code should import directly from `source-id.ts`.
 */
export { assertValidSourceId as validateSourceId } from './source-id.ts';

function readOptionalDate(raw: unknown): Date | null | undefined {
  // Three-state read for columns that may or may not be in the SELECT
  // projection: undefined (not selected), null (selected, NULL value),
  // Date (selected, populated). Mirrors the v0.26.5 deleted_at pattern.
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  return new Date(raw as string);
}

export function rowToPage(row: Record<string, unknown>): Page {
  const deletedAt = readOptionalDate(row.deleted_at);
  const effectiveDate = readOptionalDate(row.effective_date);
  const salienceTouchedAt = readOptionalDate(row.salience_touched_at);
  const effectiveDateSource = row.effective_date_source as Page['effective_date_source'] | undefined;
  const importFilename = row.import_filename as string | null | undefined;
  // v0.39.3.0 CV5 — three-state read for provenance columns. Matches the
  // v0.26.5 deleted_at pattern: undefined when the SELECT projection didn't
  // include the column (older code paths); null when the column is NULL
  // (historical pre-v0.38 row); populated when v0.38+ ingestion stamped it.
  const sourceKind = row.source_kind === undefined ? undefined : (row.source_kind as string | null);
  const sourceUri = row.source_uri === undefined ? undefined : (row.source_uri as string | null);
  const ingestedVia = row.ingested_via === undefined ? undefined : (row.ingested_via as string | null);
  const ingestedAt = readOptionalDate(row.ingested_at);
  // #3507: the CR tier the page was last embedded under (three-state, same
  // pattern as the provenance columns above). Re-embed paths (`embed --stale`
  // and friends) read this to reproduce the page's stored wrapping convention.
  const contextualRetrievalMode = row.contextual_retrieval_mode === undefined
    ? undefined
    : (row.contextual_retrieval_mode as Page['contextual_retrieval_mode']);
  const segmented = row.body_storage === 'segmented';
  const page: Page = {
    id: row.id as number,
    slug: row.slug as string,
    type: row.type as string,
    title: row.title as string,
    compiled_truth: segmented ? '' : row.compiled_truth as string,
    timeline: segmented ? '' : row.timeline as string,
    frontmatter: (typeof row.frontmatter === 'string' ? JSON.parse(row.frontmatter) : row.frontmatter) as Record<string, unknown>,
    content_hash: row.content_hash as string | undefined,
    ...(segmented && { body_storage: row.body_storage as BodyStorage, body_bytes: row.body_bytes == null ? null : Number(row.body_bytes) }),
    ...(row.source_path !== undefined && { source_path: row.source_path as string | null }),
    ...(row.knowledge_revision != null && { knowledge_revision: String(row.knowledge_revision) }),
    ...(row.text_projection_revision !== undefined && { text_projection_revision: row.text_projection_revision as string | null }),
    // v0.29 (column added in migration v40). Old brains pre-migration return undefined.
    emotional_weight: row.emotional_weight == null ? undefined : Number(row.emotional_weight),
    created_at: new Date(row.created_at as string),
    updated_at: new Date(row.updated_at as string),
    // Microsecond-exact ISO, projected by listPages for keyset resumption.
    ...(row.updated_at_iso !== undefined && { updated_at_iso: String(row.updated_at_iso) }),
    ...(deletedAt !== undefined && { deleted_at: deletedAt }),
    // v0.29.1 (columns added in migration v41). Optional in SELECT projection.
    ...(effectiveDate !== undefined && { effective_date: effectiveDate }),
    ...(effectiveDateSource !== undefined && { effective_date_source: effectiveDateSource }),
    ...(importFilename !== undefined && { import_filename: importFilename }),
    ...(salienceTouchedAt !== undefined && { salience_touched_at: salienceTouchedAt }),
    // v0.39.3.0 (columns added in migration v81 — WARN-8 + CV5). Three-state
    // optional read; absent SELECT projections compile unchanged.
    ...(sourceKind !== undefined && { source_kind: sourceKind }),
    ...(sourceUri !== undefined && { source_uri: sourceUri }),
    ...(row.withheld_source_path !== undefined && { withheld_source_path: row.withheld_source_path as string | null }),
    ...(ingestedVia !== undefined && { ingested_via: ingestedVia }),
    ...(ingestedAt !== undefined && { ingested_at: ingestedAt }),
    ...(contextualRetrievalMode !== undefined && { contextual_retrieval_mode: contextualRetrievalMode }),
    // Three-state like the provenance columns: getPage projects it so the import
    // skip path can compare before issuing the #4588 source_path refresh.
    ...(row.source_path !== undefined && { source_path: row.source_path as string | null }),
    // v0.31.12: propagate source_id so downstream callers (embed, reconcile-links)
    // can thread it through getChunks / upsertChunks without defaulting to 'default'.
    // v0.32.8: Page.source_id is required. Every SELECT feeding rowToPage now
    // projects the column (enforced by scripts/check-source-id-projection.sh).
    // Fail-loud default to 'default' if the row genuinely lacks it (would mean
    // an upstream caller bypassed the projection check; better to surface than
    // silently mis-attribute).
    source_id: (row.source_id as string | undefined) ?? 'default',
  };
  return segmented ? guardSegmentedBody(page, 'rowToPage') : page;
}

/**
 * v0.42.7 (#1696) — map a DB row to a StalePageRow for the extraction
 * freshness sweep. Shared by both engines so frontmatter JSONB parsing can't
 * drift. Mirrors rowToPage's `typeof === 'string' ? JSON.parse` idiom; tolerates
 * NULL compiled_truth/timeline/frontmatter (empty-string / {} fallback).
 */
export function rowToStalePage(row: Record<string, unknown>): StalePageRow {
  const fm = row.frontmatter;
  return {
    id: row.id as number,
    slug: row.slug as string,
    source_id: (row.source_id as string | undefined) ?? 'default',
    type: row.type as string,
    title: (row.title as string | null) ?? '',
    compiled_truth: (row.compiled_truth as string | null) ?? '',
    timeline: (row.timeline as string | null) ?? '',
    frontmatter: (fm == null ? {} : (typeof fm === 'string' ? JSON.parse(fm) : fm)) as Record<string, unknown>,
    updated_at: new Date(row.updated_at as string),
    // #1768: full-µs UTC string projected by the SELECT (`updated_at_iso`).
    // Fallback derives an ISO string from the Date — NEVER String(Date), which
    // yields "Mon Jun 02 2026 …" that `::timestamptz` misparses. Pre-#1768
    // callers that don't project the column still get a valid (ms) ISO value.
    updated_at_iso: row.updated_at_iso != null
      ? String(row.updated_at_iso)
      : new Date(row.updated_at as string).toISOString(),
  };
}

/**
 * Normalize an embedding value into a Float32Array.
 *
 * pgvector returns embeddings in different shapes depending on driver/path:
 *   - postgres.js (Postgres): often a string like `"[0.1,0.2,...]"`
 *   - pglite: typically a numeric array or Float32Array
 *   - pgvector node binding: numeric array
 *   - Some queries that JSON-aggregate embeddings: JSON-string array
 *
 * Without normalization, downstream cosine math sees a string and produces
 * NaN scores silently. This helper guarantees a Float32Array or throws
 * loudly on malformed input — never returns NaN.
 */
export function parseEmbedding(value: unknown): Float32Array | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Float32Array) return value;
  if (Array.isArray(value)) {
    if (value.length === 0) return new Float32Array(0);
    if (typeof value[0] !== 'number') {
      throw new Error(`parseEmbedding: array contains non-numeric element (${typeof value[0]})`);
    }
    return Float32Array.from(value as number[]);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    // Plain non-vector strings: treat as "no embedding here", return null.
    // Strings that LOOK like vector literals but contain garbage: throw,
    // because that's a real corruption signal worth surfacing loudly.
    if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) return null;
    const inner = trimmed.slice(1, -1).trim();
    if (inner.length === 0) return new Float32Array(0);
    const parts = inner.split(',');
    const out = new Float32Array(parts.length);
    for (let i = 0; i < parts.length; i++) {
      const n = Number(parts[i].trim());
      if (!Number.isFinite(n)) {
        throw new Error(`parseEmbedding: non-finite value at index ${i}: ${parts[i]}`);
      }
      out[i] = n;
    }
    return out;
  }
  return null;
}

/**
 * Detect a Postgres "undefined column" error (SQLSTATE 42703) without depending
 * on the postgres.js driver-specific error class.
 *
 * Used for forward-compat probes — code that does `SELECT foo FROM bar` against
 * schemas where `foo` may not exist yet on legacy installs (column was added in
 * a later migration). Bare `try { ... } catch {}` swallows EVERY error
 * (network blips, lock timeouts, auth failures) which masks real bugs as
 * "column missing." This predicate keeps the probe narrow.
 *
 * Matches on either:
 *   - SQLSTATE code `42703` (postgres.js sets this on the error)
 *   - the column name appearing in the message alongside a "does not exist" /
 *     "no such column" / "undefined column" clause (PGLite + various driver
 *     wraps)
 *
 * Anything else falls through and the caller MUST re-throw.
 */
export function isUndefinedColumnError(error: unknown, column: string): boolean {
  const code = typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code?: unknown }).code)
    : '';
  if (code === '42703') return true;
  const message = error instanceof Error ? error.message : String(error);
  return message.includes(column) && /does not exist|no such column|undefined column/i.test(message);
}

/**
 * v0.42 (T1 sibling): undefined-table predicate for defense-in-depth on
 * pre-migration brains. Matches SQLSTATE `42P01` (postgres) plus the common
 * "relation ... does not exist" / "no such table" message variants (PGLite +
 * driver-wrapped paths). Use on read paths where a missing table should
 * degrade to "no rows" rather than crash (e.g. resolveSlugWithAlias on
 * pre-v104 brains, dangling_aliases doctor check on pre-v104 brains).
 *
 * Anything else falls through and caller MUST re-throw.
 */
export function isUndefinedTableError(error: unknown): boolean {
  const code = typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code?: unknown }).code)
    : '';
  if (code === '42P01') return true;
  const message = error instanceof Error ? error.message : String(error);
  return /relation .* does not exist|no such table|undefined table/i.test(message);
}

/**
 * #6599: strict old-schema predicate. True only when the error names exactly
 * one of `names` as a missing table (42P01) or column (42703). With a SQLSTATE
 * present, the code must match and the named object must too (driver metadata
 * `table_name`/`column_name` wins over message text); a driver that drops the
 * code is accepted only on the exact PostgreSQL/PGLite diagnostic. Unlike
 * `isUndefinedColumnError`, a different missing object, a permission error or
 * a data error that merely mentions the name never reads as "not migrated yet".
 */
export function isMissingSchemaObject(error: unknown, kind: 'table' | 'column', names: string | readonly string[]): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const wanted = new Set(typeof names === 'string' ? [names] : names);
  const err = error as Record<string, unknown>;
  const code = err.code === undefined || err.code === null ? '' : String(err.code);
  if (code && code !== (kind === 'table' ? '42P01' : '42703')) return false;
  if (code) {
    const identifiers = (kind === 'table' ? ['table_name', 'table'] : ['column_name', 'column'])
      .map(field => err[field]).filter((value): value is string => typeof value === 'string');
    if (identifiers.length) return identifiers.every(identifier => wanted.has(identifier));
  }
  const message = typeof err.message === 'string' ? err.message.trim() : '';
  const match = kind === 'table'
    ? /^relation "([^"]+)" does not exist$/.exec(message)
    : /^column (?:"([^"]+)"|([A-Za-z_][\w$]*(?:\.[A-Za-z_][\w$]*)?))(?: of relation "[^"]+")? does not exist$/.exec(message);
  const identifier = match?.[1] ?? match?.[2];
  return identifier !== undefined && wanted.has(identifier.split('.').pop()!);
}

/**
 * SQLSTATE 22007 / 22008: a date or timestamp the database could not parse.
 * On a read path that is the caller's input, never a degraded result or a
 * server fault: list_pages reports it as invalid_params and the hybrid
 * lexical arms rethrow it instead of failing open.
 */
export function isDatetimeInputError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === '22007' || code === '22008' || code === '22009';
}

const _warnedKeys = new Set<string>();

/**
 * v0.42 (T2): emit a stderr warning at most once per process-key. Used by
 * `resolveSlugWithAlias` to surface multi-source alias ambiguity without
 * spamming hot paths.
 *
 * Test seam: `_resetWarnOnceForTests()` clears the set so per-process
 * warn-once contracts can be reasserted across test cases.
 */
let warnOnceScope: (() => Set<string> | undefined) | null = null;

/**
 * A resident serve answering for a one-shot CLI (the warm CLI socket) gives
 * each request its own once-set, so the CLI sees the warnings its own process
 * would have printed.
 */
export function setWarnOnceScope(scope: () => Set<string> | undefined): void {
  warnOnceScope = scope;
}

export function warnOncePerProcess(key: string, message: string): void {
  const warned = warnOnceScope?.() ?? _warnedKeys;
  if (warned.has(key)) return;
  warned.add(key);
  console.warn(message);
}

const WARN_AGAIN_AFTER_MS = 60_000;
const _warnedLast = new Map<string, { at: number; held: number }>();

/**
 * A failure line for a log that has to show failures over time: `key` prints at most once a minute, and the next line
 * says how many it held back. A warm CLI socket request keeps its own once-set (setWarnOnceScope).
 */
export function warnOncePerMinute(key: string, message: string, now: number = Date.now()): void {
  if (warnOnceScope?.()) return warnOncePerProcess(key, message);
  const last = _warnedLast.get(key);
  if (last && now - last.at < WARN_AGAIN_AFTER_MS) { last.held += 1; return; }
  _warnedLast.set(key, { at: now, held: 0 });
  console.warn(last?.held ? `${message} (and ${last.held} more since the last line)` : message);
}

/** @internal test seam */
export function _resetWarnOnceForTests(): void {
  _warnedKeys.clear();
  _warnedLast.clear();
}

let _tryParseEmbeddingWarned = false;

/**
 * Availability-path sibling of parseEmbedding(). Returns null + warns once
 * on any shape parseEmbedding would throw on. Use this on read/rescore paths
 * where one corrupt row should degrade ranking, not kill the whole query.
 * Use parseEmbedding() (throws) on ingest/migrate paths where silent skips
 * would be data loss.
 */
export function tryParseEmbedding(value: unknown): Float32Array | null {
  try {
    return parseEmbedding(value);
  } catch (err) {
    if (!_tryParseEmbeddingWarned) {
      _tryParseEmbeddingWarned = true;
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`tryParseEmbedding: skipping corrupt embedding row (${msg}). Further warnings suppressed this session.`);
    }
    return null;
  }
}

export function rowToChunk(row: Record<string, unknown>, includeEmbedding = false): Chunk {
  return {
    id: row.id as number,
    page_id: row.page_id as number,
    chunk_index: row.chunk_index as number,
    chunk_text: row.chunk_text as string,
    chunk_source: row.chunk_source as 'compiled_truth' | 'timeline' | 'fenced_code',
    embedding: includeEmbedding ? parseEmbedding(row.embedding) : null,
    model: row.model as string,
    token_count: row.token_count as number | null,
    embedded_at: row.embedded_at ? new Date(row.embedded_at as string) : null,
    // v0.19.0 code-chunk metadata (nullable for markdown chunks).
    language: (row.language as string | null | undefined) ?? null,
    symbol_name: (row.symbol_name as string | null | undefined) ?? null,
    symbol_type: (row.symbol_type as string | null | undefined) ?? null,
    start_line: (row.start_line as number | null | undefined) ?? null,
    end_line: (row.end_line as number | null | undefined) ?? null,
    // v0.20.0 Cathedral II Layer 1 additions (nullable for markdown chunks).
    parent_symbol_path: (row.parent_symbol_path as string[] | null | undefined) ?? null,
    doc_comment: (row.doc_comment as string | null | undefined) ?? null,
    symbol_name_qualified: (row.symbol_name_qualified as string | null | undefined) ?? null,
    modality: (row.modality as 'text' | 'image' | undefined) ?? undefined,
    ...(includeEmbedding && row.embedding_image != null && { embedding_image: parseEmbedding(row.embedding_image) }),
    // v244: projected UTF-8 span (bigint on Postgres); only when the SELECT carried the column.
    ...(row.projected_byte_start !== undefined && { projected_byte_start: row.projected_byte_start == null ? null : Number(row.projected_byte_start) }),
    ...(row.projected_byte_end !== undefined && { projected_byte_end: row.projected_byte_end == null ? null : Number(row.projected_byte_end) }),
    // Only present when the SELECT included it (getChunks); undefined elsewhere
    // so callers can tell "not selected" from "vector present".
    ...(row.embedding_is_null !== undefined && { embedding_is_null: Boolean(row.embedding_is_null) }),
  };
}

/**
 * v0.34: effective_date / effective_date_source carried through from the
 * pages join. Same three-state read as readOptionalDate elsewhere: the
 * field is left UNTOUCHED when the column isn't in the projection (so
 * legacy callers see undefined), set to null when the column was selected
 * but the page row has no date, and to YYYY-MM-DD when populated. Postgres
 * returns Date objects via postgres.js; PGLite returns strings. Normalize
 * to date-only ISO so downstream prompt-builders don't see noise from
 * midnight-UTC timestamps. Shared by search rows and frozen-hit rows.
 */
export function applyEffectiveDate(result: SearchResult, row: Record<string, unknown>): void {
  if ('effective_date' in row) {
    const raw = row.effective_date;
    if (raw === null) {
      result.effective_date = null;
    } else if (raw instanceof Date) {
      result.effective_date = raw.toISOString().slice(0, 10);
    } else if (typeof raw === 'string' && raw) {
      // Postgres TIMESTAMPTZ already serializes as "YYYY-MM-DD ..." — slice
      // the date portion. PGLite returns the same shape via its parser.
      result.effective_date = raw.slice(0, 10);
    }
  }
  if ('effective_date_source' in row) {
    const raw = row.effective_date_source;
    if (raw === null) {
      result.effective_date_source = null;
    } else if (typeof raw === 'string' && raw) {
      result.effective_date_source = raw;
    }
  }
}

export function rowToSearchResult(row: Record<string, unknown>): SearchResult {
  const result: SearchResult = {
    slug: row.slug as string,
    page_id: typeof row.page_id === 'bigint' ? Number(row.page_id) : (row.page_id as number),
    title: row.title as string,
    type: row.type as string,
    chunk_text: row.chunk_text as string,
    chunk_source: row.chunk_source as 'compiled_truth' | 'timeline',
    chunk_id: typeof row.chunk_id === 'bigint' ? Number(row.chunk_id) : (row.chunk_id as number),
    chunk_index: typeof row.chunk_index === 'bigint' ? Number(row.chunk_index) : (row.chunk_index as number),
    score: Number(row.score),
    stale: Boolean(row.stale),
  };
  // v0.17.0: source_id comes from the p.source_id column in search
  // SELECTs. Keep the field optional so pre-v0.17 engines that didn't
  // join sources don't crash on the absent column — rowToSearchResult
  // is shared by both paths.
  if (typeof row.source_id === 'string') {
    result.source_id = row.source_id;
  }
  const wordVote = (row as { [WORD_VOTE]?: number })[WORD_VOTE];
  if (wordVote !== undefined) Object.assign(result, { [WORD_VOTE]: wordVote });
  applyEffectiveDate(result, row);
  if (typeof row.message_id === 'string' && row.message_id.trim().length > 0) {
    result.message_id = row.message_id;
  }
  if (typeof row.thread_id === 'string' && row.thread_id.length > 0) {
    result.thread_id = row.thread_id;
  }
  if (
    result.message_id &&
    typeof row.source_subject === 'string' &&
    row.source_subject.length > 0
  ) {
    result.source_subject = row.source_subject;
  }
  return result;
}

/**
 * Convert a takes-table SQL row (joined with pages.slug AS page_slug) to the
 * `Take` shape. Handles Date → ISO string conversion for timestamp/date columns.
 */
export function takeRowToTake(row: Record<string, unknown>): Take {
  const isoOrNull = (v: unknown): string | null => {
    if (v == null) return null;
    if (v instanceof Date) return v.toISOString();
    return String(v);
  };
  // since/until_date are TEXT (since v0.28 — DATE was too restrictive for
  // partial dates like '2017-01' that the spec uses).
  const dateOrNull = (v: unknown): string | null => {
    if (v == null) return null;
    if (v instanceof Date) return v.toISOString().slice(0, 10);
    return String(v);
  };
  return {
    id: Number(row.id),
    page_id: Number(row.page_id),
    page_slug: String(row.page_slug ?? ''),
    row_num: Number(row.row_num),
    claim: String(row.claim),
    kind: row.kind as string,
    holder: String(row.holder),
    weight: Number(row.weight),
    since_date: dateOrNull(row.since_date),
    until_date: dateOrNull(row.until_date),
    source: row.source == null ? null : String(row.source),
    superseded_by: row.superseded_by == null ? null : Number(row.superseded_by),
    active: Boolean(row.active),
    resolved_at: isoOrNull(row.resolved_at),
    resolved_outcome: row.resolved_outcome == null ? null : Boolean(row.resolved_outcome),
    resolved_quality: row.resolved_quality == null
      ? null
      : (String(row.resolved_quality) as 'correct' | 'incorrect' | 'partial' | 'unresolvable'),
    resolved_value: row.resolved_value == null ? null : Number(row.resolved_value),
    resolved_unit: row.resolved_unit == null ? null : String(row.resolved_unit),
    resolved_source: row.resolved_source == null ? null : String(row.resolved_source),
    resolved_by: row.resolved_by == null ? null : String(row.resolved_by),
    created_at: isoOrNull(row.created_at) ?? '',
    updated_at: isoOrNull(row.updated_at) ?? '',
  };
}

/**
 * Convert a takes search-hit SQL row to the `TakeHit` shape. The Postgres
 * driver returns int8 columns (`take_id`/`page_id` are BIGSERIAL-backed) as
 * native BigInt, which crashes JSON.stringify at the MCP/CLI serialization
 * boundary (#2450-class). Number() is the same 2^53 envelope takeRowToTake
 * already accepts for these ids.
 */
export function takeHitRowToHit(row: Record<string, unknown>): TakeHit {
  return {
    take_id: Number(row.take_id),
    page_id: Number(row.page_id),
    page_slug: String(row.page_slug ?? ''),
    row_num: Number(row.row_num),
    claim: String(row.claim),
    kind: row.kind as TakeKind,
    holder: String(row.holder),
    weight: Number(row.weight),
    since_date: row.since_date == null ? null : String(row.since_date),
    until_date: row.until_date == null ? null : String(row.until_date),
    source: row.source == null ? null : String(row.source),
    score: Number(row.score),
  };
}

/**
 * Convert a stale-take SQL row to the numeric `StaleTakeRow` contract.
 * Postgres returns BIGINT columns as BigInt/string values, while PGLite may
 * already return numbers; normalize both engines at their shared boundary.
 */
export function staleTakeRowToRow(row: Record<string, unknown>): StaleTakeRow {
  return {
    take_id: Number(row.take_id),
    page_slug: String(row.page_slug ?? ''),
    row_num: Number(row.row_num),
    claim: String(row.claim),
  };
}

/**
 * JSON replacer: `bigint` → string, matching the postgres.js wire shape (int8
 * comes back as a string on the routed path). Lets any op-output serializer
 * round-trip bigint columns (e.g. a `BIGSERIAL` `id`) instead of throwing
 * `TypeError: Do not know how to serialize a BigInt`. Shared by cli.ts's
 * local-result normalizer and the commands that stringify results themselves
 * (`gbrain call`, the extract explain JSON view) — commands import it from
 * here, never from the dispatcher. NOTE: no double-dash flag literals in this
 * comment — the flag-registry generator harvests them from every module a
 * command transitively imports, and utils.ts is imported by nearly all.
 */
export function bigintToStringReplacer(_key: string, value: unknown): unknown {
  return typeof value === 'bigint' ? value.toString() : value;
}

/**
 * A strict ISO 8601 date or time in years 0001-9999: YYYY-MM-DD, or that with THH:MM[:SS[.fraction]] and an optional
 * Z or ±HH:MM offset, naming a real calendar day and time. Date.parse alone admits '2026-02-30', 'March 3' and year
 * 10000, which the database refuses or moves.
 */
export function isStrictIsoDateTime(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:Z|[+-](\d{2}):(\d{2}))?)?$/.exec(value);
  if (!m) return false;
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const days = [31, year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > days[month - 1]!) return false;
  return Number(m[4] ?? 0) <= 23 && Number(m[5] ?? 0) <= 59 && Number(m[6] ?? 0) <= 59 && Number(m[7] ?? 0) <= 23 && Number(m[8] ?? 0) <= 59;
}
