/**
 * #13501: Derived-page purge cascade rules and fail-closed explicit-purge filter.
 *
 * - Retention purge (`retention: true`, 72h soft-delete expiry) only cascades to
 *   pure single-input restatements (atoms, chronicle events) and auto-rebuilt
 *   `synthesize_concepts` concepts (#9653). Standalone pages (dream patterns,
 *   people, companies, projects, notes, saved answers) are never hidden or
 *   walked through during retention expiry.
 * - Explicit privacy purge (`delete_page --purge`) hides a derived page
 *   whenever it is single-input, a `synthesize_concepts` concept, unreadable,
 *   uncited, or carries (in its current body, metadata, or retained
 *   `page_versions`) any link, slug/alias/title reference, claim, quote,
 *   clause, or word/character shingle from any purged/cascaded page (including
 *   the purged page's retained `page_versions`). Only a multi-input page that
 *   cites other live inputs and carries none of the purged references or
 *   content across current and historical versions stays live.
 */
import type { BrainEngine } from '../engine.ts';
import { extractCitedSlugs } from '../cycle/dream-taint.ts';
import { PAGE_MAX_BYTES } from '../page-size-policy.ts';

/** Pure single-note restatement pages that expire on normal retention schedules. */
export const RESTATEMENT_PAGE_SQL = (alias: string): string =>
  `${alias}.type IN ('atom', 'event')`;

/** Synthesized concepts automatically rebuilt by `synthesize_concepts` (#9653). */
export const SYNTHESIZED_CONCEPT_SQL = (alias: string): string =>
  `(${alias}.type = 'concept' AND COALESCE(${alias}.frontmatter->>'synthesized_by', '') LIKE 'synthesize_concepts%')`;

/** Pages eligible to be hidden/cascaded during an automatic retention purge. */
export const RETENTION_CASCADE_PAGE_SQL = (alias: string): string =>
  `(${RESTATEMENT_PAGE_SQL(alias)} OR ${SYNTHESIZED_CONCEPT_SQL(alias)})`;

/**
 * #9653 + #13501: pages hidden solely by an input purge (`needs_rederive.marked_at = pages.deleted_at`)
 * that automatic 72h retention expiry keeps rather than hard-deleting permanently.
 * - Synthesized concepts (`synthesize_concepts%`) are held regardless of mark reason (#9653).
 * - Other non-restatement pages are held when marked by retention or pre-fix ambiguous `page purge`
 *   marks so wrongly-hidden pages survive past 72h until repaired; pages hidden by a new
 *   `explicit page purge` (proven to carry explicitly purged content) expire on normal 72h schedule.
 */
export async function readRederiveHeldPages(engine: Pick<BrainEngine, 'executeRaw'>): Promise<number[]> {
  const rows = await engine.executeRaw<{ id: number | string }>(
    `SELECT p.id FROM pages p
      WHERE p.deleted_at IS NOT NULL
        AND p.type NOT IN ('atom', 'event')
        AND EXISTS (
          SELECT 1 FROM needs_rederive n
           WHERE n.derived_table = 'pages'
             AND n.derived_id = p.id::text
             AND n.marked_at = p.deleted_at
             AND (
               (p.type = 'concept' AND COALESCE(p.frontmatter->>'synthesized_by', '') LIKE 'synthesize_concepts%')
               OR n.reason NOT LIKE 'explicit page purge%'
             )
        )`,
  );
  return rows.map(row => Number(row.id));
}

const STOPWORDS = new Set([
  'about', 'after', 'again', 'against', 'almost', 'alone', 'along', 'already', 'also', 'although',
  'always', 'among', 'another', 'around', 'because', 'been', 'before', 'being', 'below', 'between',
  'both', 'could', 'doing', 'down', 'during', 'each', 'either', 'else', 'enough', 'even', 'ever',
  'every', 'from', 'further', 'have', 'having', 'here', 'hers', 'herself', 'himself', 'however',
  'into', 'itself', 'just', 'like', 'many', 'more', 'most', 'much', 'must', 'myself', 'neither',
  'never', 'none', 'nothing', 'often', 'only', 'other', 'others', 'ours', 'ourselves', 'over',
  'quite', 'rather', 'really', 'same', 'several', 'shall', 'should', 'since', 'some', 'someone',
  'something', 'sometimes', 'still', 'such', 'than', 'that', 'their', 'theirs', 'them', 'themselves',
  'then', 'there', 'these', 'they', 'this', 'those', 'though', 'through', 'throughout', 'thus',
  'together', 'under', 'until', 'upon', 'very', 'were', 'what', 'whatever', 'when', 'where',
  'whether', 'which', 'while', 'whom', 'whose', 'will', 'with', 'within', 'without', 'would',
  'your', 'yours', 'yourself', 'yourselves',
]);

const WIKILINK_TARGET_RE = /\[\[([^\[\]|#]+)(?:[|#][^\[\]]*)?\]\]/g;
const UNICODE_WORD_RE = /[\p{L}\p{N}]+(?:['-][\p{L}\p{N}]+)*/gu;
const SPACELESS_SCRIPT_RUN_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\p{Script=Lao}\p{Script=Myanmar}\p{Script=Khmer}]{5,}/gu;

function normalizeText(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

function stripWikilinksAndMarkdown(text: string): string {
  return text
    .replace(WIKILINK_TARGET_RE, (_, slug: string, label?: string) => ` ${label || slug} `)
    .replace(/[#*_~>`()\[\]{}|]/g, ' ');
}

function tokenizeWords(text: string): string[] {
  const cleaned = stripWikilinksAndMarkdown(text).toLowerCase();
  return cleaned.match(UNICODE_WORD_RE) ?? [];
}

function isContentWord(word: string): boolean {
  return word.length >= 4 && !STOPWORDS.has(word) && !/^\d+$/.test(word);
}

function extractWordShingles(text: string): Set<string> {
  const shingles = new Set<string>();
  const words = tokenizeWords(text);
  for (let i = 0; i + 5 <= words.length; i++) {
    const slice = words.slice(i, i + 5);
    let contentCount = 0;
    for (const w of slice) {
      if (isContentWord(w)) contentCount++;
    }
    if (contentCount >= 2) shingles.add(slice.join(' '));
  }
  return shingles;
}

/** Extract 5-character sliding shingles over spaceless scripts (CJK, Hiragana, Katakana, Hangul, Thai, etc.). */
function extractCharShingles(text: string): Set<string> {
  const shingles = new Set<string>();
  const cleaned = stripWikilinksAndMarkdown(text).toLowerCase();
  for (const run of cleaned.match(SPACELESS_SCRIPT_RUN_RE) ?? []) {
    const chars = [...run];
    for (let i = 0; i + 5 <= chars.length; i++) {
      shingles.add(chars.slice(i, i + 5).join(''));
    }
  }
  return shingles;
}

function extractQuotedSpans(text: string): string[] {
  const quotes: string[] = [];
  for (const m of text.matchAll(/["\u201c\u300c\u300e\u00ab]([^"\u201c\u201d\u300c\u300d\u300e\u300f\u00ab\u00bb\n]{6,240})["\u201d\u300d\u300f\u00bb]/g)) {
    const norm = normalizeText(m[1] ?? '');
    if (norm.length >= 6) quotes.push(norm);
  }
  return quotes;
}

/**
 * Extract normalized lines/clauses that did not already emit a word or char shingle
 * (handles short English lines, stopword-heavy lines, and short non-Latin lines).
 */
function extractFallbackClauses(text: string): string[] {
  const clauses: string[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('---') || line.startsWith('|')) continue;
    const stripped = line.replace(/^[-*+]\s+/, '').trim();
    const norm = normalizeText(stripped);
    const compactLen = norm.replace(/\s+/g, '').length;
    if (compactLen < 10) continue;
    if (extractWordShingles(stripped).size === 0 && extractCharShingles(stripped).size === 0) {
      clauses.push(norm);
    }
  }
  return clauses;
}

function hasBoundaryMatch(haystackLower: string, needleLower: string): boolean {
  if (!needleLower || !haystackLower) return false;
  let idx = haystackLower.indexOf(needleLower);
  while (idx >= 0) {
    const before = idx > 0 ? haystackLower[idx - 1]! : '';
    const after = idx + needleLower.length < haystackLower.length ? haystackLower[idx + needleLower.length]! : '';
    const okBefore = !before || !/[\p{L}\p{N}_/-]/u.test(before);
    const okAfter = !after || !/[\p{L}\p{N}_/-]/u.test(after);
    if (okBefore && okAfter) return true;
    idx = haystackLower.indexOf(needleLower, idx + 1);
  }
  return false;
}

interface PurgedSignature {
  unreadable: boolean;
  pageIds: Set<number>;
  slugsLower: Set<string>;
  basenamesLower: Set<string>;
  titlesLower: Set<string>;
  claimsLower: Set<string>;
  quotesLower: Set<string>;
  clausesLower: Set<string>;
  wordShingles: Set<string>;
  charShingles: Set<string>;
}

interface PageRow {
  id: number | string;
  source_id: string;
  slug: string;
  type: string;
  title: string | null;
  source_path: string | null;
  frontmatter: Record<string, unknown> | null;
  compiled_truth: string | null;
  timeline: string | null;
  body_storage: string | null;
  body_bytes: number | string | null;
}

interface VersionRow {
  page_id: number | string;
  title: string | null;
  frontmatter: Record<string, unknown> | null;
  compiled_truth: string | null;
  timeline: string | null;
  body_storage: string | null;
}

async function readPageText(engine: BrainEngine, row: PageRow): Promise<{ unreadable: boolean; body: string }> {
  if (row.body_storage === 'segmented') {
    if (Number(row.body_bytes ?? 0) > PAGE_MAX_BYTES) return { unreadable: true, body: '' };
    const { materializeSegmentedBody } = await import('../page-body/ingest.ts');
    const body = await materializeSegmentedBody(engine, Number(row.id), row.source_id);
    return { unreadable: false, body: `${body.compiled_truth ?? ''}\n${body.timeline ?? ''}` };
  }
  return { unreadable: false, body: `${row.compiled_truth ?? ''}\n${row.timeline ?? ''}` };
}

function isSynthesizedConceptRow(row: Pick<PageRow, 'type' | 'frontmatter'>): boolean {
  const synthBy = row.frontmatter && typeof row.frontmatter.synthesized_by === 'string'
    ? row.frontmatter.synthesized_by
    : '';
  return row.type === 'concept' && synthBy.startsWith('synthesize_concepts');
}

function ingestBodyTextIntoSignature(sig: PurgedSignature, body: string): void {
  const nonWsLen = body.replace(/\s+/g, '').length;
  if (nonWsLen < 6) return;
  let added = 0;
  for (const q of extractQuotedSpans(body)) { sig.quotesLower.add(q); added++; }
  for (const c of extractFallbackClauses(body)) { sig.clausesLower.add(c); added++; }
  for (const s of extractWordShingles(body)) { sig.wordShingles.add(s); added++; }
  for (const cs of extractCharShingles(body)) { sig.charShingles.add(cs); added++; }
  // Fail closed: if a substantive body produced zero searchable signatures, mark unreadable so candidates hide.
  if (added === 0) sig.unreadable = true;
}

function matchesSignature(sig: PurgedSignature, textRaw: string): boolean {
  const lower = textRaw.toLowerCase();
  const norm = normalizeText(textRaw);
  for (const slug of sig.slugsLower) {
    if (hasBoundaryMatch(lower, slug)) return true;
  }
  for (const m of textRaw.matchAll(WIKILINK_TARGET_RE)) {
    const target = (m[1] ?? '').trim().replace(/\.md$/i, '').toLowerCase();
    if (!target) continue;
    if (sig.slugsLower.has(target) || sig.basenamesLower.has(target)) return true;
  }
  for (const title of sig.titlesLower) {
    if (hasBoundaryMatch(norm, title)) return true;
  }
  for (const claim of sig.claimsLower) {
    if (norm.includes(claim)) return true;
  }
  for (const quote of sig.quotesLower) {
    if (norm.includes(quote)) return true;
  }
  for (const clause of sig.clausesLower) {
    if (norm.includes(clause)) return true;
  }
  if (sig.wordShingles.size > 0) {
    const candidateShingles = extractWordShingles(textRaw);
    for (const shingle of candidateShingles) {
      if (sig.wordShingles.has(shingle)) return true;
    }
  }
  if (sig.charShingles.size > 0) {
    const candidateCharShingles = extractCharShingles(textRaw);
    for (const cs of candidateCharShingles) {
      if (sig.charShingles.has(cs)) return true;
    }
  }
  return false;
}

/** Resolve up to 50 spared derived page slugs for explicit-purge review receipts (#13501). */
export async function readSparedPageSlugs(
  engine: Pick<BrainEngine, 'executeRaw'>,
  pageIds: readonly number[],
): Promise<string[]> {
  if (!pageIds.length) return [];
  const rows = await engine.executeRaw<{ slug: string }>(
    'SELECT slug FROM pages WHERE id = ANY($1::int[]) ORDER BY slug LIMIT 50',
    [[...pageIds]],
  );
  return rows.map(r => r.slug);
}

/**
 * Build a stateful, fail-closed page filter for explicit `delete_page --purge`.
 * Returns a callback for `derivedRowsFrom(..., { filterPageIds })` that yields
 * the subset of `candidatePageIds` that MUST be hidden/cascaded.
 */
export function createExplicitDerivedPageFilter(
  engine: BrainEngine,
  opts: { sourceId: string; purgedPageIds: readonly number[]; needles?: readonly string[] },
): (candidatePageIds: readonly number[], cascadedPageIds: readonly number[]) => Promise<Set<number>> {
  const sig: PurgedSignature = {
    unreadable: false,
    pageIds: new Set<number>(),
    slugsLower: new Set<string>(),
    basenamesLower: new Set<string>(),
    titlesLower: new Set<string>(),
    claimsLower: new Set<string>(),
    quotesLower: new Set<string>(),
    clausesLower: new Set<string>(),
    wordShingles: new Set<string>(),
    charShingles: new Set<string>(),
  };
  for (const n of opts.needles ?? []) {
    const norm = normalizeText(n);
    if (norm.length >= 8) sig.claimsLower.add(norm);
  }

  async function ingestPurgedPages(ids: readonly number[]): Promise<void> {
    const fresh = ids.filter(id => Number.isFinite(id) && !sig.pageIds.has(id));
    if (!fresh.length) return;
    const pages = await engine.executeRaw<PageRow>(
      `SELECT id, source_id, slug, type, title, source_path, frontmatter, compiled_truth, timeline, body_storage, body_bytes
         FROM pages WHERE id = ANY($1::int[])`,
      [fresh],
    );
    const bySource = new Map<string, string[]>();
    for (const p of pages) {
      const pid = Number(p.id);
      sig.pageIds.add(pid);
      if (p.slug) {
        const lowerSlug = p.slug.toLowerCase();
        sig.slugsLower.add(lowerSlug);
        const base = lowerSlug.split('/').pop() ?? '';
        if (base.length >= 3) sig.basenamesLower.add(base);
        const list = bySource.get(p.source_id) ?? [];
        list.push(p.slug);
        bySource.set(p.source_id, list);
      }
      if (p.source_path) {
        const cleaned = p.source_path.trim().replace(/^\.\//, '').replace(/\.md$/i, '').toLowerCase();
        if (cleaned) sig.slugsLower.add(cleaned);
      }
      const titleNorm = normalizeText(p.title ?? '');
      if (titleNorm.length >= 6) sig.titlesLower.add(titleNorm);

      const { unreadable, body } = await readPageText(engine, p);
      if (unreadable) {
        sig.unreadable = true;
        continue;
      }
      ingestBodyTextIntoSignature(sig, body);
    }
    // Include retained historical versions of purged/cascaded pages so earlier-version quotes are also caught (#13501).
    const purgedVersions = await engine.executeRaw<VersionRow>(
      `SELECT page_id, title, frontmatter, compiled_truth, timeline, body_storage
         FROM page_versions WHERE page_id = ANY($1::int[])`,
      [fresh],
    );
    for (const v of purgedVersions) {
      if (v.body_storage === 'segmented') {
        sig.unreadable = true;
        continue;
      }
      const vTitle = normalizeText(v.title ?? '');
      if (vTitle.length >= 6) sig.titlesLower.add(vTitle);
      ingestBodyTextIntoSignature(sig, `${v.compiled_truth ?? ''}\n${v.timeline ?? ''}`);
    }
    // Also record aliases and historical renames for purged/cascaded pages.
    for (const [src, slugs] of bySource) {
      const aliases = await engine.executeRaw<{ alias_slug: string }>(
        `SELECT alias_slug FROM slug_aliases WHERE source_id = $1 AND canonical_slug = ANY($2::text[])`,
        [src, slugs],
      );
      for (const a of aliases) if (a.alias_slug) sig.slugsLower.add(a.alias_slug.toLowerCase());
      const renames = await engine.executeRaw<{ old_slug: string }>(
        `SELECT old_slug FROM slug_rename_history WHERE source_id = $1 AND new_slug = ANY($2::text[])`,
        [src, slugs],
      );
      for (const r of renames) if (r.old_slug) sig.slugsLower.add(r.old_slug.toLowerCase());
    }
    // Include claims from newly cascaded pages (e.g. an intermediate atom) in addition to initial needles.
    const extraFacts = await engine.executeRaw<{ fact: string }>(
      `SELECT DISTINCT f.fact FROM facts f JOIN pages p ON p.source_id = f.source_id AND p.slug = f.source_markdown_slug
        WHERE p.id = ANY($1::int[])`,
      [fresh],
    );
    for (const f of extraFacts) {
      const norm = normalizeText(f.fact ?? '');
      if (norm.length >= 8) sig.claimsLower.add(norm);
    }
  }

  return async (candidatePageIds, cascadedPageIds) => {
    const hide = new Set<number>();
    if (!candidatePageIds.length) return hide;
    const allPurgedIds = [...new Set([...opts.purgedPageIds, ...cascadedPageIds])];
    await ingestPurgedPages(allPurgedIds);
    if (sig.unreadable) {
      for (const id of candidatePageIds) hide.add(id);
      return hide;
    }

    const pages = await engine.executeRaw<PageRow>(
      `SELECT id, source_id, slug, type, title, source_path, frontmatter, compiled_truth, timeline, body_storage, body_bytes
         FROM pages WHERE id = ANY($1::int[])`,
      [[...candidatePageIds]],
    );
    const pageById = new Map<number, PageRow>();
    for (const p of pages) pageById.set(Number(p.id), p);

    // Every page-level derivation input recorded for each candidate (with live status + slug).
    const inputRows = await engine.executeRaw<{ derived_id: string; input_page_id: number | string; slug: string; deleted_at: string | null }>(
      `SELECT d.derived_id, p.id AS input_page_id, p.slug, p.deleted_at::text AS deleted_at
         FROM derivation_inputs d
         JOIN pages p ON d.input_table = 'pages'
          AND p.id = (CASE WHEN d.input_id ~ '^[0-9]{1,18}$' THEN d.input_id::bigint END)
        WHERE d.derived_table = 'pages' AND d.derived_id = ANY($1::text[])`,
      [candidatePageIds.map(String)],
    );
    const otherLiveInputsByCandidate = new Map<number, Array<{ id: number; slug: string }>>();
    for (const row of inputRows) {
      const cid = Number(row.derived_id);
      const iid = Number(row.input_page_id);
      if (iid === cid || sig.pageIds.has(iid) || row.deleted_at !== null) continue;
      const list = otherLiveInputsByCandidate.get(cid) ?? [];
      list.push({ id: iid, slug: row.slug });
      otherLiveInputsByCandidate.set(cid, list);
    }

    // Any direct link between a candidate page and any purged/cascaded page.
    const purgedLinkRows = await engine.executeRaw<{ candidate_id: number | string }>(
      `SELECT DISTINCT CASE
           WHEN from_page_id = ANY($1::int[]) THEN from_page_id
           WHEN to_page_id = ANY($1::int[]) THEN to_page_id
           ELSE origin_page_id
         END AS candidate_id
         FROM links
        WHERE (from_page_id = ANY($1::int[]) AND (to_page_id = ANY($2::int[]) OR origin_page_id = ANY($2::int[])))
           OR (to_page_id = ANY($1::int[]) AND (from_page_id = ANY($2::int[]) OR origin_page_id = ANY($2::int[])))
           OR (origin_page_id = ANY($1::int[]) AND (from_page_id = ANY($2::int[]) OR to_page_id = ANY($2::int[])))`,
      [[...candidatePageIds], [...sig.pageIds]],
    );
    const linkedToPurged = new Set(purgedLinkRows.map(r => Number(r.candidate_id)));

    // Any link between a candidate page and any of its OTHER live input pages (proves grounded citation via links table).
    const allOtherLiveIds = [...new Set([...otherLiveInputsByCandidate.values()].flat().map(x => x.id))];
    const linkedToOtherLive = new Map<number, Set<number>>();
    if (allOtherLiveIds.length) {
      const liveLinkRows = await engine.executeRaw<{ from_page_id: number | string; to_page_id: number | string }>(
        `SELECT from_page_id, to_page_id FROM links
          WHERE (from_page_id = ANY($1::int[]) AND to_page_id = ANY($2::int[]))
             OR (to_page_id = ANY($1::int[]) AND from_page_id = ANY($2::int[]))`,
        [[...candidatePageIds], allOtherLiveIds],
      );
      for (const r of liveLinkRows) {
        const f = Number(r.from_page_id), t = Number(r.to_page_id);
        if (pageById.has(f)) {
          const s = linkedToOtherLive.get(f) ?? new Set<number>();
          s.add(t);
          linkedToOtherLive.set(f, s);
        }
        if (pageById.has(t)) {
          const s = linkedToOtherLive.get(t) ?? new Set<number>();
          s.add(f);
          linkedToOtherLive.set(t, s);
        }
      }
    }

    // Check candidate-owned facts, takes, timeline entries, and retained page_versions for purged text/slug references.
    const candidateSlugsBySource = new Map<string, string[]>();
    for (const p of pages) {
      const list = candidateSlugsBySource.get(p.source_id) ?? [];
      list.push(p.slug);
      candidateSlugsBySource.set(p.source_id, list);
    }
    const candidateExtraTexts = new Map<number, string[]>();
    const candidateUnreadableVersion = new Set<number>();
    const appendExtra = (pid: number, text: string | null | undefined) => {
      if (!text) return;
      const list = candidateExtraTexts.get(pid) ?? [];
      list.push(text);
      candidateExtraTexts.set(pid, list);
    };
    const [takesRows, timelineRows, candVersions] = await Promise.all([
      engine.executeRaw<{ page_id: number | string; claim: string; source: string | null }>(
        `SELECT page_id, claim, source FROM takes WHERE page_id = ANY($1::int[])`,
        [[...candidatePageIds]],
      ),
      engine.executeRaw<{ page_id: number | string; source: string | null; summary: string | null }>(
        `SELECT page_id, source, summary FROM timeline_entries WHERE page_id = ANY($1::int[])`,
        [[...candidatePageIds]],
      ),
      engine.executeRaw<VersionRow>(
        `SELECT page_id, title, frontmatter, compiled_truth, timeline, body_storage
           FROM page_versions WHERE page_id = ANY($1::int[])`,
        [[...candidatePageIds]],
      ),
    ]);
    for (const t of takesRows) {
      appendExtra(Number(t.page_id), t.claim);
      appendExtra(Number(t.page_id), t.source);
    }
    for (const te of timelineRows) {
      appendExtra(Number(te.page_id), te.source);
      appendExtra(Number(te.page_id), te.summary);
    }
    for (const v of candVersions) {
      const pid = Number(v.page_id);
      if (v.body_storage === 'segmented') {
        candidateUnreadableVersion.add(pid);
        continue;
      }
      appendExtra(pid, v.title);
      appendExtra(pid, v.compiled_truth);
      appendExtra(pid, v.timeline);
      if (v.frontmatter) appendExtra(pid, JSON.stringify(v.frontmatter));
    }
    const idBySourceSlug = new Map<string, number>();
    for (const p of pages) idBySourceSlug.set(`${p.source_id}\u0000${p.slug}`, Number(p.id));
    for (const [src, slugs] of candidateSlugsBySource) {
      const factRows = await engine.executeRaw<{ slug: string; fact: string; source: string | null }>(
        `SELECT COALESCE(source_markdown_slug, entity_slug) AS slug, fact, source
           FROM facts
          WHERE source_id = $1 AND (source_markdown_slug = ANY($2::text[]) OR entity_slug = ANY($2::text[]))`,
        [src, slugs],
      );
      for (const f of factRows) {
        const pid = idBySourceSlug.get(`${src}\u0000${f.slug}`);
        if (pid !== undefined) {
          appendExtra(pid, f.fact);
          appendExtra(pid, f.source);
        }
      }
    }

    for (const cid of candidatePageIds) {
      const page = pageById.get(cid);
      // Fail-closed: missing row, synthesized concept, direct link to purged page, unreadable version, or no other live inputs.
      if (!page || isSynthesizedConceptRow(page) || linkedToPurged.has(cid) || candidateUnreadableVersion.has(cid)) {
        hide.add(cid);
        continue;
      }
      const otherLive = otherLiveInputsByCandidate.get(cid) ?? [];
      if (otherLive.length === 0) {
        hide.add(cid);
        continue;
      }
      const { unreadable, body } = await readPageText(engine, page);
      if (unreadable) {
        hide.add(cid);
        continue;
      }
      const fmJson = page.frontmatter ? JSON.stringify(page.frontmatter) : '';
      const currentText = [page.title ?? '', body, fmJson].join('\n');

      // Fail-closed: candidate must explicitly cite or link to at least one OTHER live input page in its current content.
      const linkedOtherIds = linkedToOtherLive.get(cid);
      const hasLinkedOther = linkedOtherIds ? otherLive.some(o => linkedOtherIds.has(o.id)) : false;
      const citedOthers = hasLinkedOther ? new Set(['_linked']) : extractCitedSlugs(currentText, otherLive.map(o => o.slug));
      if (citedOthers.size === 0) {
        hide.add(cid);
        continue;
      }

      // Hide if any purged slug, alias, title, claim, quote, clause, or word/char shingle appears in current OR retained versions/facts/takes/timeline.
      const combined = [currentText, ...(candidateExtraTexts.get(cid) ?? [])].join('\n');
      if (matchesSignature(sig, combined)) {
        hide.add(cid);
      }
    }
    return hide;
  };
}
