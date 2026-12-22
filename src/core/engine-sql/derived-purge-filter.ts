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
 *   uncited, or carries any link, slug/alias/title reference, claim, quote,
 *   or content shingle from a purged/cascaded page. Only a multi-input page
 *   that cites other live inputs and carries none of the purged page's
 *   references or content stays live.
 */
import type { BrainEngine } from '../engine.ts';
import { extractCitedSlugs } from '../cycle/dream-taint.ts';
import { materializeSegmentedBody } from '../page-body/ingest.ts';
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
 * Atoms and chronicle events still expire on schedule; concepts (synthesized or dream patterns)
 * and entity/note/answer pages stay held until rebuilt, restored via repair, or explicitly deleted/purged.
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

function normalizeText(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

function tokenizeWords(text: string): string[] {
  const cleaned = text
    .replace(/\[\[([^\[\]|#]+)(?:[|#]([^\[\]]*))?\]\]/g, (_, slug: string, label?: string) => ` ${label || slug} `)
    .replace(/[#*_~>`()\[\]{}|]/g, ' ')
    .toLowerCase();
  return cleaned.match(/[a-z0-9][a-z0-9'-]*/g) ?? [];
}

function isContentWord(word: string): boolean {
  return word.length >= 4 && !STOPWORDS.has(word) && !/^\d+$/.test(word);
}

function extractShingles(text: string): Set<string> {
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

function extractQuotedSpans(text: string): string[] {
  const quotes: string[] = [];
  for (const m of text.matchAll(/["\u201c]([^"\u201c\u201d\n]{10,240})["\u201d]/g)) {
    const norm = normalizeText(m[1] ?? '');
    if (norm.length >= 10) quotes.push(norm);
  }
  return quotes;
}

function extractShortClauses(text: string): string[] {
  const clauses: string[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('---') || line.startsWith('|')) continue;
    const stripped = line.replace(/^[-*+]\s+/, '').trim();
    const words = tokenizeWords(stripped);
    const norm = normalizeText(stripped);
    if (norm.length >= 12 && words.length > 0 && words.length < 5) {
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
    const okBefore = !before || !/[a-z0-9_/-]/.test(before);
    const okAfter = !after || !/[a-z0-9_/-]/.test(after);
    if (okBefore && okAfter) return true;
    idx = haystackLower.indexOf(needleLower, idx + 1);
  }
  return false;
}

const WIKILINK_TARGET_RE = /\[\[([^\[\]|#]+)(?:[|#][^\[\]]*)?\]\]/g;

interface PurgedSignature {
  unreadable: boolean;
  pageIds: Set<number>;
  slugsLower: Set<string>;
  basenamesLower: Set<string>;
  titlesLower: Set<string>;
  claimsLower: Set<string>;
  quotesLower: Set<string>;
  clausesLower: Set<string>;
  shingles: Set<string>;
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

async function readPageText(engine: BrainEngine, row: PageRow): Promise<{ unreadable: boolean; body: string }> {
  if (row.body_storage === 'segmented') {
    if (Number(row.body_bytes ?? 0) > PAGE_MAX_BYTES) return { unreadable: true, body: '' };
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
  if (sig.shingles.size > 0) {
    const candidateShingles = extractShingles(textRaw);
    for (const shingle of candidateShingles) {
      if (sig.shingles.has(shingle)) return true;
    }
  }
  return false;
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
    shingles: new Set<string>(),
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
      for (const q of extractQuotedSpans(body)) sig.quotesLower.add(q);
      for (const c of extractShortClauses(body)) sig.clausesLower.add(c);
      for (const s of extractShingles(body)) sig.shingles.add(s);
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

    // Check candidate-owned facts, takes, and timeline entries for purged text/slug references.
    const candidateSlugsBySource = new Map<string, string[]>();
    for (const p of pages) {
      const list = candidateSlugsBySource.get(p.source_id) ?? [];
      list.push(p.slug);
      candidateSlugsBySource.set(p.source_id, list);
    }
    const candidateExtraTexts = new Map<number, string[]>();
    const appendExtra = (pid: number, text: string | null | undefined) => {
      if (!text) return;
      const list = candidateExtraTexts.get(pid) ?? [];
      list.push(text);
      candidateExtraTexts.set(pid, list);
    };
    const [takesRows, timelineRows] = await Promise.all([
      engine.executeRaw<{ page_id: number | string; claim: string; source: string | null }>(
        `SELECT page_id, claim, source FROM takes WHERE page_id = ANY($1::int[])`,
        [[...candidatePageIds]],
      ),
      engine.executeRaw<{ page_id: number | string; source: string | null; summary: string | null }>(
        `SELECT page_id, source, summary FROM timeline_entries WHERE page_id = ANY($1::int[])`,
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
      // Fail-closed: missing row, synthesized concept, direct link to purged page, or no other live inputs.
      if (!page || isSynthesizedConceptRow(page) || linkedToPurged.has(cid)) {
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
      const combined = [page.title ?? '', body, fmJson, ...(candidateExtraTexts.get(cid) ?? [])].join('\n');

      // Fail-closed: candidate must explicitly cite or link to at least one OTHER live input page.
      const linkedOtherIds = linkedToOtherLive.get(cid);
      const hasLinkedOther = linkedOtherIds ? otherLive.some(o => linkedOtherIds.has(o.id)) : false;
      const citedOthers = hasLinkedOther ? new Set(['_linked']) : extractCitedSlugs(combined, otherLive.map(o => o.slug));
      if (citedOthers.size === 0) {
        hide.add(cid);
        continue;
      }

      // Hide if any purged slug, alias, title, claim, quote, short clause, or content shingle appears.
      if (matchesSignature(sig, combined)) {
        hide.add(cid);
      }
    }
    return hide;
  };
}
