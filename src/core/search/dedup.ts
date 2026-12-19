/**
 * 4-Layer Dedup Pipeline + Compiled Truth Guarantee
 * Ported from production Ruby implementation (content_chunk.rb)
 *
 * 1. By source: top 3 chunks per page by score
 * 2. By text similarity: remove chunks >0.85 Jaccard-similar to kept results
 * 3. By type: no page type exceeds 60% of results
 * 4. By page: max N chunks per page (default 2)
 * 5. Compiled truth guarantee: ensure at least 1 compiled_truth chunk per page
 *    (appended, never evicting a kept chunk; the output is re-sorted by score)
 *
 * Segmented pages (Wave B, spec 7.5): a page stored in segments counts each
 * occurrence cluster (occurrences more than SEGMENT_CLUSTER_BYTES apart are
 * separate regions) as a page in layers 1 and 4, so far-apart regions of one
 * large page each keep up to N chunks, at most MAX_PER_SEGMENTED_PAGE in all.
 * The caller passes the occurrence positions (`regions`, segmentRegions);
 * without them, and for every inline page, nothing changes.
 *
 * v0.18.0: every page key is composite (source_id, slug). Pre-v0.17 this
 * was slug alone — under multi-source uniqueness that would collapse two
 * same-slug pages in different sources into one, destroying recall.
 * Codex review flagged this as a regression-critical path. The
 * `pageKey()` helper below is the one canonical way to derive the key;
 * every layer uses it so future "dedup just changed" drift is one file
 * to fix.
 */

import type { BrainEngine } from '../engine.ts';
import type { SearchResult } from '../types.ts';
import type { CollapsedRef } from './collapse.ts';
import { claimsDivergeWithVeto } from '../facts/capture-dedup.ts';
import { IDF_STOPWORDS } from '../facts/idf-veto.ts';

const COSINE_DEDUP_THRESHOLD = 0.85;
const MAX_TYPE_RATIO = 0.6;
const MAX_PER_PAGE = 2;
/** Chunks one segmented page may keep across its occurrence clusters. */
export const MAX_PER_SEGMENTED_PAGE = 6;
/** Stored bytes between two occurrences of a segmented page beyond which they are separate regions. */
export const SEGMENT_CLUSTER_BYTES = 1024 * 1024;

/**
 * Composite page key: (source_id, slug). Pre-v0.17 rows lacked source_id
 * so we fall back to 'default' to preserve single-source brain behavior
 * exactly. Post-v0.17 callers always populate source_id (SQL JOINs in
 * pglite/postgres engine search paths).
 */
function pageKey(r: SearchResult): string {
  const source = r.source_id ?? 'default';
  return `${source}:${r.slug}`;
}

/**
 * Occurrence positions of the chunks of segmented pages among `results`, for
 * dedupResults' `regions`: chunk id -> stored byte where the chunk's live
 * occurrence starts. One query, run only when some page has more results
 * than MAX_PER_PAGE (otherwise the region rule changes nothing). A failed
 * read, a cancelled one included, leaves every page under the inline rule.
 */
export async function segmentRegions(engine: Pick<BrainEngine, 'readSegmentRegions'>, results: readonly SearchResult[]): Promise<Map<number, number>> {
  const counts = new Map<string, number>();
  for (const r of results) counts.set(pageKey(r), (counts.get(pageKey(r)) ?? 0) + 1);
  const hits = results.filter(r => counts.get(pageKey(r))! > MAX_PER_PAGE && r.chunk_id > 0)
    .map(r => ({ page_id: r.page_id, chunk_id: r.chunk_id }));
  if (hits.length === 0) return new Map();
  try {
    const rows = await engine.readSegmentRegions(hits);
    return new Map(rows.map(row => [Number(row.chunk_id), Number(row.byte_start)]));
  } catch {
    return new Map();
  }
}

/**
 * The dedup key of each result: its page, or for a segmented page (a chunk with a region) its page and occurrence
 * cluster. Clusters are single-linkage over the page's occurrence positions in `results`: sorted, a gap over
 * SEGMENT_CLUSTER_BYTES starts a new one. A segmented page's result with no region is a region of its own.
 */
function regionKeys(results: readonly SearchResult[], regions: ReadonlyMap<number, number>): Map<SearchResult, string> {
  const positions = new Map<string, number[]>();
  for (const r of results) {
    const at = regions.get(r.chunk_id);
    if (at !== undefined) positions.set(pageKey(r), [...(positions.get(pageKey(r)) ?? []), at]);
  }
  const clusterOf = new Map<string, Map<number, number>>();
  for (const [page, list] of positions) {
    const sorted = [...new Set(list)].sort((a, b) => a - b);
    const ids = new Map<number, number>();
    let cluster = 0;
    sorted.forEach((at, i) => { if (i > 0 && at - sorted[i - 1]! > SEGMENT_CLUSTER_BYTES) cluster++; ids.set(at, cluster); });
    clusterOf.set(page, ids);
  }
  const keys = new Map<SearchResult, string>();
  for (const r of results) {
    const page = pageKey(r);
    const ids = clusterOf.get(page);
    keys.set(r, ids ? `${page}#${regions.has(r.chunk_id) ? ids.get(regions.get(r.chunk_id)!) : `chunk:${r.chunk_id}`}` : page);
  }
  return keys;
}

export function dedupResults(
  results: SearchResult[],
  opts?: {
    cosineThreshold?: number;
    maxTypeRatio?: number;
    maxPerPage?: number;
    /** Segmented pages: chunk id -> stored byte of its occurrence (segmentRegions). */
    regions?: ReadonlyMap<number, number>;
    /** XMEMORY-283180 opt-in: collapse cross-page repeated-template echoes guarded by claimsDivergeWithVeto. */
    collapseTemplateEchoes?: boolean;
    /**
     * The rows the caller shows from the result (offset + limit). Layer 3 never
     * leaves fewer candidates than this: past the rows shown, a type-capped row
     * makes room for no other type and its drop only shortens the page.
     */
    window?: number;
  },
): SearchResult[] {
  const threshold = opts?.cosineThreshold ?? COSINE_DEDUP_THRESHOLD;
  const maxRatio = opts?.maxTypeRatio ?? MAX_TYPE_RATIO;
  const maxPerPage = opts?.maxPerPage ?? MAX_PER_PAGE;
  const keys = opts?.regions?.size ? regionKeys(results, opts.regions) : undefined;
  const regionKey = (r: SearchResult) => keys?.get(r) ?? pageKey(r);

  // Preserve pre-dedup input for compiled truth guarantee
  const preDedup = results;

  let deduped = results;

  // Layer 1: Top 3 chunks per page (per region of a segmented page) by score
  deduped = dedupBySource(deduped, regionKey);

  // Layer 2: Text similarity dedup (Jaccard on word sets)
  deduped = dedupByTextSimilarity(deduped, threshold);

  // Layer 2.5 (opt-in): Veto-guarded cross-page repeated-template echo collapse
  if (opts?.collapseTemplateEchoes) {
    deduped = collapseRepeatedTemplateEchoes(deduped);
  }

  // Layer 3: Type diversity (no page type exceeds 60%, never below the caller's window)
  deduped = enforceTypeDiversity(deduped, maxRatio, opts?.window);

  // Layer 4: Cap chunks per page (per region of a segmented page, MAX_PER_SEGMENTED_PAGE per page)
  deduped = capPerPage(deduped, maxPerPage, regionKey);

  // Final pass: guarantee compiled_truth representation, then restore score
  // order (downstream slice / token budget / evidence assume it).
  deduped = guaranteeCompiledTruth(deduped, preDedup);

  return deduped.sort((a, b) => b.score - a.score);
}

/**
 * Layer 1: Keep top 3 chunks per page.
 * Later layers (text similarity, cap per page) handle further reduction.
 */
function dedupBySource(results: SearchResult[], keyOf: (r: SearchResult) => string): SearchResult[] {
  const byPage = new Map<string, SearchResult[]>();

  for (const r of results) {
    const k = keyOf(r);
    const existing = byPage.get(k) || [];
    existing.push(r);
    byPage.set(k, existing);
  }

  const kept: SearchResult[] = [];
  for (const chunks of byPage.values()) {
    chunks.sort((a, b) => b.score - a.score);
    kept.push(...chunks.slice(0, 3));
  }

  return kept.sort((a, b) => b.score - a.score);
}

/**
 * Layer 2: Remove chunks that are too similar to already-kept results
 * FROM THE SAME PAGE. Uses Jaccard similarity on word sets as a proxy for
 * cosine similarity.
 *
 * v0.46.15 (#3983): the comparison is scoped to the same pageKey. The
 * unscoped version dropped a chunk because a DIFFERENT page's chunk was
 * textually similar — on near-duplicate-record corpora (many similar deal
 * memos, weekly reports, boilerplate-heavy notes) that silently deleted
 * whole PAGES from the result set. Distinct pages are distinct answers;
 * only intra-page near-dups are redundant.
 */
function dedupByTextSimilarity(results: SearchResult[], threshold: number): SearchResult[] {
  const kept: SearchResult[] = [];
  const keptByPage = new Map<string, SearchResult[]>();
  // Word sets are built only for chunks that share a page with a kept chunk:
  // most results are alone on their page, and a widened result row can hold a
  // whole page body (GBRA-156).
  const wordSets = new Map<SearchResult, Set<string>>();
  const wordsOf = (r: SearchResult) => {
    let words = wordSets.get(r);
    if (!words) wordSets.set(r, words = new Set(r.chunk_text.toLowerCase().split(/\s+/)));
    return words;
  };

  for (const r of results) {
    const k = pageKey(r);
    const samePageKept = keptByPage.get(k) ?? [];
    let tooSimilar = false;

    for (const keptResult of samePageKept) {
      const rWords = wordsOf(r);
      const kWords = wordsOf(keptResult);
      // |A ∩ B| by iterating the smaller set; |A ∪ B| = |A| + |B| - |A ∩ B|.
      // Same value as building intersection/union Sets, without allocating.
      const [smaller, larger] = rWords.size <= kWords.size ? [rWords, kWords] : [kWords, rWords];
      let intersectionSize = 0;
      for (const w of smaller) if (larger.has(w)) intersectionSize++;
      const unionSize = rWords.size + kWords.size - intersectionSize;
      const jaccard = unionSize === 0 ? 0 : intersectionSize / unionSize;

      if (jaccard > threshold) {
        tooSimilar = true;
        break;
      }
    }

    if (!tooSimilar) {
      kept.push(r);
      samePageKept.push(r);
      keptByPage.set(k, samePageKept);
    }
  }

  return kept;
}

/**
 * Layer 3: No page type exceeds maxRatio of total results.
 *
 * Every row of the other types is already kept, so a dropped row can only let
 * a lower-scored row of another type into the rows the caller shows. With
 * `window` (those rows), at most `results.length - window` rows are dropped,
 * the lowest-scored over-cap rows first: the cap still mixes types inside the
 * window, and a pool that fits in it keeps every match (11 matching pages, 10
 * of one type, used to come back as 8 at limit 20, the other 3 on no page).
 */
function enforceTypeDiversity(results: SearchResult[], maxRatio: number, window?: number): SearchResult[] {
  // A diversity cap cannot improve a homogeneous candidate set. Applying
  // the ratio anyway only drops relevant results (for 3 notes, the default
  // 60% cap returns 2) without adding another type in their place.
  if (new Set(results.map(r => r.type)).size <= 1) return results;

  const maxPerType = Math.max(1, Math.ceil(results.length * maxRatio));
  const typeCounts = new Map<string, number>();
  const kept: SearchResult[] = [];
  const overCap: SearchResult[] = [];

  for (const r of results) {
    const count = typeCounts.get(r.type) || 0;
    if (count < maxPerType) {
      kept.push(r);
      typeCounts.set(r.type, count + 1);
    } else {
      overCap.push(r);
    }
  }

  const droppable = window === undefined ? overCap.length : Math.max(0, results.length - Math.max(0, window));
  if (droppable >= overCap.length) return kept;
  const dropped = new Set(overCap.slice(overCap.length - droppable));
  return results.filter(r => !dropped.has(r));
}

/**
 * Layer 4: Cap chunks per page.
 */
function capPerPage(results: SearchResult[], maxPerPage: number, keyOf: (r: SearchResult) => string): SearchResult[] {
  const pageCounts = new Map<string, number>();
  const regionCounts = new Map<string, number>();
  const kept: SearchResult[] = [];

  for (const r of results) {
    const page = pageKey(r);
    const k = keyOf(r);
    const count = regionCounts.get(k) || 0;
    const total = pageCounts.get(page) || 0;
    if (count < maxPerPage && (k === page || total < Math.max(MAX_PER_SEGMENTED_PAGE, maxPerPage))) {
      kept.push(r);
      regionCounts.set(k, count + 1);
      pageCounts.set(page, total + 1);
    }
  }

  return kept;
}

/**
 * Final pass: for each page in results that has no compiled_truth chunk,
 * add the best compiled_truth chunk from the pre-dedup set (if one exists).
 * It is appended, not swapped in: evicting the page's lowest kept chunk threw
 * away matching evidence (a 0.90 hit replaced by a 0.10 summary chunk).
 */
function guaranteeCompiledTruth(results: SearchResult[], preDedup: SearchResult[]): SearchResult[] {
  // Per composite page key (source_id, slug): does the kept set already hold
  // a compiled_truth chunk? Insertion order = first appearance in results.
  const hasTruth = new Map<string, boolean>();
  for (const r of results) {
    const k = pageKey(r);
    hasTruth.set(k, hasTruth.get(k) === true || r.chunk_source === 'compiled_truth');
  }

  // One pre-dedup scan: the best compiled_truth chunk for each page that
  // lacks one (first-seen max wins on ties). The composite key keeps two
  // same-slug pages in different sources from borrowing each other's chunk.
  const best = new Map<string, SearchResult>();
  for (const r of preDedup) {
    if (r.chunk_source !== 'compiled_truth') continue;
    const k = pageKey(r);
    if (hasTruth.get(k) !== false) continue;
    const cur = best.get(k);
    if (cur === undefined || r.score > cur.score) best.set(k, r);
  }

  const output = [...results];
  for (const [k, truth] of hasTruth) {
    const candidate = truth ? undefined : best.get(k);
    if (candidate) output.push(candidate);
  }
  return output;
}

/**
 * Post-rerank 1-chunk-per-conversation dedup (GST-6233): keeps the first
 * (highest-reranked) chunk for each `type === 'conversation'` composite page
 * key `(source_id, slug)`, leaving non-conversation pages untouched.
 */
const MIN_ECHO_CONTENT_TOKENS = 4;
const MAX_ECHO_BUCKET_SCAN = 8;
const ECHO_ARTICLE_SKIP = new Set(['a', 'an', 'the']);
const ECHO_TOKEN_RE = /[\p{L}\p{N}%$€£¥+._/-]+/gu;
const EDGE_PUNCT_CHARS = '._/-';

function trimEdgePunct(s: string): string {
  let lo = 0;
  let hi = s.length;
  while (lo < hi && EDGE_PUNCT_CHARS.includes(s[lo]!)) lo++;
  while (hi > lo && EDGE_PUNCT_CHARS.includes(s[hi - 1]!)) hi--;
  return lo === 0 && hi === s.length ? s : s.slice(lo, hi);
}

const LOG_ENVELOPE_ISO_CORE =
  '\\d{4}-\\d{2}-\\d{2}(?:[T ]\\d{2}:\\d{2}(?::\\d{2}(?:\\.\\d{1,9})?)?(?: {0,4}(?:Z|[+-]\\d{2}:?\\d{2}|UTC))?)?';
const LOG_ENVELOPE_WORD =
  '(?:seq|sequence|run|entry|log|sample|heartbeat|tick|check|digest|sync|snapshot|poll|probe|cycle|iter|iteration|event|msg|message|echo|note|report|record|day|week|session|turn)';
const ENVELOPE_TRAIL = '(?:[ \\t]{0,4}[-–—:|•,][ \\t]{0,4}|[ \\t]{0,4}\\r?\\n[ \\t]{0,4}|[ \\t]{1,4})';
const LEADING_ENVELOPE_PATTERNS: readonly RegExp[] = [
  // Labeled metadata timestamp line/prefix: "Date: 2026-01-02...", "Timestamp: ..."
  new RegExp(`^(?:date|timestamp|time|logged|recorded|at)[ \\t]{0,4}:[ \\t]{0,4}${LOG_ENVELOPE_ISO_CORE}${ENVELOPE_TRAIL}`, 'i'),
  // Bracketed or parenthesized ISO date/timestamp: "[2026-01-02T09:00:00Z]", "(2026-01-02)"
  new RegExp(`^[\\[\\(][ \\t]{0,4}${LOG_ENVELOPE_ISO_CORE}[ \\t]{0,4}[\\]\\)]${ENVELOPE_TRAIL}`, 'i'),
  // Bare full ISO datetime with time component: "2026-01-02T09:00:00Z ..."
  new RegExp(`^\\d{4}-\\d{2}-\\d{2}[T ]\\d{2}:\\d{2}(?::\\d{2}(?:\\.\\d{1,9})?)?(?: {0,4}(?:Z|[+-]\\d{2}:?\\d{2}|UTC))?${ENVELOPE_TRAIL}`, 'i'),
  // Bare ISO date ONLY when followed by an explicit log-envelope delimiter (never plain prose like "2026-01-14 is ...")
  new RegExp(`^\\d{4}-\\d{2}-\\d{2}(?:[ \\t]{0,4}[-–—:|•][ \\t]{0,4}|[ \\t]{0,4}\\r?\\n[ \\t]{0,4})`),
  // Bracketed/parenthesized or bare leading sequence counter: "[#12]", "Log #12:", "Run #3 —", "Entry 14 |"
  new RegExp(`^(?:[\\[\\(][ \\t]{0,4})?(?:#[ \\t]{0,4}\\d+|${LOG_ENVELOPE_WORD}(?:[ \\t]{0,4}[#:=_-][ \\t]{0,4}|[ \\t]{1,4}#?)\\d+)(?:[ \\t]{0,4}[\\]\\)])?${ENVELOPE_TRAIL}`, 'i'),
];
const HEADING_FIRST_LINE_RE = /^(#{1,3}[ \t]+)([^\s].*)$/;
const HEADING_ENVELOPE_WORD_RE = new RegExp(`\\b${LOG_ENVELOPE_WORD}\\b`, 'i');
const HEADING_DATE_RE = new RegExp(`(?:[ \\t]{0,4}[-–—:|•][ \\t]{0,4})?[\\[\\(]?[ \\t]{0,4}${LOG_ENVELOPE_ISO_CORE}[ \\t]{0,4}[\\]\\)]?`, 'gi');
const HEADING_DELIM_SEQ_RE = new RegExp(`(?:[ \\t]{0,4}[-–—:|•][ \\t]{0,4}|[\\[\\(][ \\t]{0,4})${LOG_ENVELOPE_WORD}(?:[ \\t]{0,4}[#:=_-][ \\t]{0,4}|[ \\t]{1,4}#?)\\d+[ \\t]{0,4}[\\]\\)]?`, 'gi');
const HEADING_SEQ_RE = new RegExp(`(?:[ \\t]{0,4}[-–—:|•][ \\t]{0,4})?[\\[\\(]?[ \\t]{0,4}(?:#[ \\t]{0,4}\\d+|(${LOG_ENVELOPE_WORD})(?:[ \\t]{0,4}[#:=_-][ \\t]{0,4}|[ \\t]{1,4}#?)\\d+)[ \\t]{0,4}[\\]\\)]?`, 'gi');

/**
 * Strip ONLY generic leading log-envelope timestamp/sequence metadata before
 * echo comparison, leaving all substantive body claims, dates, numbers,
 * entities, and domain headings intact for strict `claimsDivergeWithVeto`.
 */
export function stripLeadingLogEnvelope(text: string): string {
  if (!text) return '';
  let cur = text.normalize('NFKC').trimStart();
  const nlIdx = cur.indexOf('\n');
  if (nlIdx > 0 && nlIdx <= 264) {
    const firstLine = cur.slice(0, nlIdx).replace(/\r$/, '');
    const hMatch = HEADING_FIRST_LINE_RE.exec(firstLine);
    if (hMatch && HEADING_ENVELOPE_WORD_RE.test(hMatch[2]!)) {
      const cleanedTitle = hMatch[2]!
        .replace(HEADING_DATE_RE, ' ')
        .replace(HEADING_DELIM_SEQ_RE, ' ')
        .replace(HEADING_SEQ_RE, (_m, word?: string) => (word ? ` ${word} ` : ' '))
        .replace(/[-–—:|•]+$/g, '')
        .replace(/\s{2,}/g, ' ')
        .trim();
      if (cleanedTitle) {
        cur = `${hMatch[1]}${cleanedTitle}${cur.slice(nlIdx)}`;
      }
    }
  }
  for (let i = 0; i < 6; i++) {
    let matched = false;
    for (const re of LEADING_ENVELOPE_PATTERNS) {
      const next = cur.replace(re, '');
      if (next !== cur) {
        cur = next.trimStart();
        matched = true;
        break;
      }
    }
    if (!matched) break;
  }
  const trimmed = cur.trim();
  const remaining = trimmed.toLowerCase().match(ECHO_TOKEN_RE);
  if (!remaining || remaining.length < MIN_ECHO_CONTENT_TOKENS) return text;
  return trimmed;
}

/**
 * Ordered full lowercased token sequence (preserving token order, multiplicity,
 * and polarity/relation stopwords such as with/without, before/after, under/over)
 * guarded by a minimum count of distinct substantive non-stopword tokens so tiny
 * fragments and contradictory/role-reversed claims never collapse.
 */
function substantiveEchoFingerprint(text: string): string | null {
  const raw = text.normalize('NFKC').toLowerCase().match(ECHO_TOKEN_RE);
  if (!raw || raw.length < MIN_ECHO_CONTENT_TOKENS) return null;
  const ordered: string[] = [];
  const substantive = new Set<string>();
  for (const part of raw) {
    const cleaned = trimEdgePunct(part);
    if (!cleaned) continue;
    if (!ECHO_ARTICLE_SKIP.has(cleaned)) ordered.push(cleaned);
    if (!IDF_STOPWORDS.has(cleaned)) substantive.add(cleaned);
  }
  if (substantive.size < MIN_ECHO_CONTENT_TOKENS) return null;
  return ordered.join('\0');
}

function echoStatesCompatible(a: SearchResult, b: SearchResult): boolean {
  return (
    (a.source_id ?? 'default') === (b.source_id ?? 'default') &&
    a.type === b.type &&
    Boolean(a.quoted) === Boolean(b.quoted) &&
    Boolean(a.unverified) === Boolean(b.unverified) &&
    (a.provenance ?? null) === (b.provenance ?? null) &&
    Boolean(a.superseded) === Boolean(b.superseded) &&
    (a.superseded_by ?? null) === (b.superseded_by ?? null) &&
    (a.supersession_promoted_from ?? null) === (b.supersession_promoted_from ?? null) &&
    Boolean(a.fact_row) === Boolean(b.fact_row)
  );
}

function appendEchoRefs(rep: SearchResult, folded: SearchResult): void {
  const repKey = pageKey(rep);
  const existing = rep.collapsed ? [...rep.collapsed] : [];
  const seen = new Set<string>([repKey, ...existing.map((c) => `${c.source_id ?? 'default'}:${c.slug}`)]);
  const incoming: CollapsedRef[] = [
    { slug: folded.slug, ...(folded.source_id ? { source_id: folded.source_id } : {}), reason: 'echo' },
    ...(folded.collapsed ?? []),
  ];
  for (const ref of incoming) {
    const k = `${ref.source_id ?? 'default'}:${ref.slug}`;
    if (seen.has(k)) continue;
    seen.add(k);
    existing.push(ref);
  }
  rep.collapsed = existing;
}

/**
 * Safe cross-page repeated-template echo collapse (XMEMORY-283180 Arm 3):
 * strips only generic leading log-envelope timestamp/sequence metadata before
 * matching substantive content tokens and running strict
 * `claimsDivergeWithVeto(..., { mode: 'on' })` so zero distinct body claims
 * are lost (negation, number, date, symbol/operator, structural, proper noun).
 * Preserves every collapsed page citation on the representative's `collapsed`
 * array with `reason: 'echo'`.
 */
export function collapseRepeatedTemplateEchoes(results: readonly SearchResult[]): SearchResult[] {
  if (results.length <= 1) return [...results];
  const kept: SearchResult[] = [];
  const keptNormalized: string[] = [];
  const cloned = new Set<number>();
  const buckets = new Map<string, number[]>();

  for (const r of results) {
    const normalized = stripLeadingLogEnvelope(r.chunk_text || '');
    const fp = substantiveEchoFingerprint(normalized);
    if (!fp) {
      kept.push(r);
      keptNormalized.push(normalized);
      continue;
    }
    const rKey = pageKey(r);
    const bucket = buckets.get(fp);
    let matchedIdx = -1;
    if (bucket) {
      const scanLimit = Math.min(bucket.length, MAX_ECHO_BUCKET_SCAN);
      for (let b = 0; b < scanLimit; b++) {
        const idx = bucket[b]!;
        const rep = kept[idx]!;
        if (pageKey(rep) === rKey) continue;
        if (!echoStatesCompatible(rep, r)) continue;
        const repNorm = keptNormalized[idx]!;
        if (repNorm !== normalized && claimsDivergeWithVeto(repNorm, normalized, { mode: 'on' })) continue;
        matchedIdx = idx;
        break;
      }
    }
    if (matchedIdx >= 0) {
      if (!cloned.has(matchedIdx)) {
        kept[matchedIdx] = { ...kept[matchedIdx]! };
        cloned.add(matchedIdx);
      }
      appendEchoRefs(kept[matchedIdx]!, r);
      continue;
    }
    const idx = kept.length;
    kept.push(r);
    keptNormalized.push(normalized);
    if (bucket) bucket.push(idx);
    else buckets.set(fp, [idx]);
  }
  return kept;
}

export function dedupConversationChunks(results: readonly SearchResult[]): SearchResult[] {
  const seenConversations = new Set<string>();
  const kept: SearchResult[] = [];
  for (const r of results) {
    if (r.type === 'conversation') {
      const key = pageKey(r);
      if (seenConversations.has(key)) continue;
      seenConversations.add(key);
    }
    kept.push(r);
  }
  return kept;
}
