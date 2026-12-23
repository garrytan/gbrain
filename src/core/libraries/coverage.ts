/**
 * Pure reference library query sanitizer, zero-LLM relevance gate, and
 * 4-state data-coverage classifier (D2 / Clarification #3).
 *
 * Pure module under src/core/libraries/ — zero fs/env/spawn dependencies.
 */
import type {
  LibraryCoverageDeclarations,
  LibraryCoverageIssueGap,
  LibraryCoverageNotice,
  LibraryEvidenceItem,
} from './types.ts';

const STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'but', 'by', 'can', 'did', 'do', 'does',
  'for', 'from', 'had', 'has', 'have', 'he', 'her', 'here', 'him', 'his', 'how', 'i',
  'if', 'in', 'into', 'is', 'it', 'its', 'just', 'me', 'my', 'no', 'not', 'of', 'on',
  'only', 'or', 'our', 'out', 'say', 'she', 'so', 'some', 'tell', 'that', 'the', 'their',
  'them', 'then', 'there', 'these', 'they', 'this', 'to', 'too', 'up', 'us', 'vs', 'was',
  'we', 'were', 'what', 'when', 'where', 'which', 'who', 'why', 'will', 'with', 'would',
  'you', 'your', 'about', 'actually', 'versus', 'compare', 'compared', 'account', 'modern',
]);

export interface QuerySignals {
  rawQuery: string;
  sanitizedFtsQuery: string;
  terms: string[];
  meaningfulTerms: string[];
  /** The words the search looks up, each as its own FTS5 expression, a wildcard included. */
  wordMatches: string[];
  quotedPhrases: string[];
  hasDateOrProperNoun: boolean;
}

const MAX_FTS_TOKENS = 32;
const MAX_PREFIX_WILDCARDS = 3;
const MAX_FTS_EXCLUSIONS = 32;

/**
 * Sanitize an arbitrary natural-language query into a safe, bounded SQLite FTS5
 * MATCH expression (<=32 tokens, <=3 prefix wildcards, never throws syntax errors).
 * `-word` and `-"a phrase"` leave matching records out, as in personal search.
 */
export function buildBoundedFts5Query(rawQuery: string): QuerySignals {
  const excluded: string[] = [];
  const wanted = rawQuery.normalize('NFC').replace(/(^|[\s(])-(?:"([^"]{1,120})"|([\p{L}_][\p{L}\p{N}_'-]*))/gu, (_m, lead: string, phrase?: string, word?: string) => {
    const text = (phrase ?? word ?? '').replace(/[^\p{L}\p{N}_'-]+/gu, ' ').trim().toLowerCase();
    if (text && excluded.length < MAX_FTS_EXCLUSIONS) excluded.push(`"${text}"`);
    return lead;
  });
  const quotedPhrases: string[] = [];
  for (const m of wanted.matchAll(/"([^"]{2,120})"/g)) {
    if (m[1]) quotedPhrases.push(m[1].trim().toLowerCase());
  }

  // Extract alphanumeric/hyphen tokens cleanly
  const rawTokens = wanted
    .replace(/[^\p{L}\p{N}_*'-]+/gu, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);

  const terms: string[] = [];
  const meaningfulTerms: string[] = [];
  const ftsParts: string[] = [];
  let wildcards = 0;
  let hasDateOrProperNoun = false;

  for (const tok of rawTokens) {
    if (terms.length >= MAX_FTS_TOKENS) break;
    const isWildcard = tok.endsWith('*') && tok.length >= 3;
    const bare = tok.replace(/\*+/g, '').replace(/^[-']+|[-']+$/g, '');
    if (bare.length < 2) continue;
    const lower = bare.toLowerCase();
    if (/^(?:1[0-9]{3}|20[0-9]{2})$/.test(bare)) hasDateOrProperNoun = true;
    if (/^[A-Z][a-z]{2,}$/.test(bare) && !STOPWORDS.has(lower)) hasDateOrProperNoun = true;

    terms.push(lower);
    if (!STOPWORDS.has(lower)) {
      meaningfulTerms.push(lower);
      const escaped = lower.replace(/"/g, '""');
      if (isWildcard && wildcards < MAX_PREFIX_WILDCARDS) {
        wildcards++;
        ftsParts.push(`"${escaped}"*`);
      } else {
        ftsParts.push(`"${escaped}"`);
      }
    }
  }

  // Fallback if every token was a stopword (use raw terms safely)
  if (ftsParts.length === 0 && terms.length > 0) {
    for (const t of terms.slice(0, 8)) {
      ftsParts.push(`"${t.replace(/"/g, '""')}"`);
    }
  }

  const wordMatches = [...new Set(ftsParts)];
  const wantedFts = wordMatches.join(' OR ');
  return {
    rawQuery,
    sanitizedFtsQuery: wantedFts && excluded.length > 0 ? `(${wantedFts}) NOT (${[...new Set(excluded)].join(' OR ')})` : wantedFts,
    terms: [...new Set(terms)],
    meaningfulTerms: [...new Set(meaningfulTerms)],
    wordMatches,
    quotedPhrases,
    hasDateOrProperNoun,
  };
}

/** Why a search without a match says nothing about the archive. */
export type InconclusiveSearch = 'left_out' | 'unsplit_script' | 'no_searchable_word';
const INCONCLUSIVE_REASON: Record<InconclusiveSearch, string> = {
  left_out: 'the index matched passages, and the relevance check left all of them out. Try the exact words of the text, accents included',
  unsplit_script: "the question or the library has text the index can't split into words, such as Chinese, Japanese, Korean or Thai",
  no_searchable_word: 'the question has no word the index can look up',
};

/** Index and query share these predicates, so the coverage checks stay on small partial indexes. */
export const POOR_OCR_SQL = "ocr_status IN ('partial', 'missing_text_layer')";
/**
 * No calendar date. SQLite rolls 1906-02-31 over to March 3, so a real date is one that comes back unchanged.
 * The shape test runs first because an index may not evaluate date('now').
 */
export const UNDATED_SQL = `(CASE WHEN doc_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*'
  THEN date(substr(doc_date, 1, 10)) IS NOT substr(doc_date, 1, 10) ELSE 1 END)`;

export interface RelevanceCandidate {
  title: string;
  body: string;
  bm25Rank: number; // SQLite bm25() is negative (more negative = better)
}

/**
 * Deterministic zero-LLM relevance gate (CEO F1):
 * - Unscoped default-ON queries require >=2 distinct meaningful query terms matched
 *   in (title + body), OR (>=1 matched meaningful term that is a year/exact-phrase/rare >=5-char
 *   proper/content token AND strong BM25 score) so ordinary personal questions emit 0 library noise.
 * - Explicitly scoped queries (libraries: [...] / libraries_only / library_pins) accept >=1 match.
 */
export function evaluateLibraryRelevance(
  signals: QuerySignals,
  candidate: RelevanceCandidate,
  opts: { explicitScope: boolean },
): { passed: boolean; normalizedScore: number; matchedTerms: number } {
  const hay = `${candidate.title} ${candidate.body}`.toLowerCase();
  let matched = 0;
  let strongTermHit = false;
  for (const term of signals.meaningfulTerms) {
    // Prefix stem tolerance (e.g., refugee / refugees)
    const stem = term.length >= 5 ? term.slice(0, Math.max(4, term.length - 1)) : term;
    if (hay.includes(term) || (stem.length >= 4 && hay.includes(stem))) {
      matched++;
      if (/^(?:1[0-9]{3}|20[0-9]{2})$/.test(term) || term.length >= 7) {
        strongTermHit = true;
      }
    }
  }
  const phraseHit = signals.quotedPhrases.some((p) => hay.includes(p));
  const rawScore = Math.max(0, -candidate.bm25Rank);
  const normalizedScore = Math.min(1, rawScore / (rawScore + 2.5));

  if (opts.explicitScope) {
    return {
      passed: matched >= 1 || phraseHit || rawScore > 0.05,
      normalizedScore,
      matchedTerms: matched,
    };
  }

  if (phraseHit) {
    return { passed: true, normalizedScore: Math.max(normalizedScore, 0.75), matchedTerms: Math.max(1, matched) };
  }
  if (matched >= 2) {
    return { passed: true, normalizedScore, matchedTerms: matched };
  }
  if (matched === 1 && strongTermHit && signals.meaningfulTerms.length <= 2 && rawScore >= 0.4) {
    return { passed: true, normalizedScore, matchedTerms: matched };
  }
  return { passed: false, normalizedScore, matchedTerms: matched };
}

/** Below this many passages, a question's words rarely meet by chance, and too few passages count the words. */
export const MIN_PASSAGES_FOR_CHANCE = 200;
/** A passage is quoted unasked when fewer than one in ten questions like it would find such a passage by chance. */
export const MAX_CHANCE_MATCHES = 0.1;

/**
 * How many passages of a library would hold these words of the question if words fell independently, times the ways to
 * pick that many words from the question. In a big archive "coming", "dinner" and "Friday" meet on some page anyway;
 * "caruso", "carmen" and "opera" don't. A word in at least half the passages, such as the newspaper's name, says nothing.
 */
export function chanceMatches(passages: number, words: ReadonlyArray<{ share: number; found: boolean }>): number {
  const telling = words.filter((w) => w.share < 0.5);
  const found = telling.filter((w) => w.found);
  if (found.length === 0) return passages;
  let expected = passages;
  for (const w of found) expected *= w.share;
  for (let i = 0; i < found.length; i++) expected *= (telling.length - i) / (i + 1);
  return expected;
}

function isoDatePrefix(raw: string | undefined | null): string | null {
  if (!raw) return null;
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(raw.trim());
  return m ? m[1]! : null;
}

/** A gap's bounds. A bound that is absent or not a real calendar date is null, meaning unknown. */
function gapBounds(gap: LibraryCoverageIssueGap): { start: string | null; end: string | null } {
  const real = (raw: string | undefined): string | null => {
    const d = isoDatePrefix(raw);
    const ms = d ? Date.parse(`${d}T00:00:00Z`) : NaN;
    return Number.isFinite(ms) && new Date(ms).toISOString().startsWith(d!) ? d : null;
  };
  const start = real(gap.date_from ?? gap.date);
  const end = real(gap.date_to ?? gap.date);
  return start && end && start > end ? { start: null, end: null } : { start, end };
}

/**
 * Pure 4-state data-coverage classifier (D2):
 * Emits ONLY relevant states for the queried date window / matched documents:
 * 1. missing_issue (complete inventory proves requested date range is absent -> do_not_infer_silence)
 * 2. unknown_inventory (ONLY when inventory_complete=false, a query date falls outside declared date_bounds, OR a search
 *    without a match covered items it can't vouch for or can't tell whether the words are there)
 * 3. incomplete_ocr (matched or in-window docs have partial/missing_text_layer OCR)
 * 4. searched_no_match (verified coverage & OCR complete for queried scope, 0 matched passages)
 */
export function classifyLibraryCoverage(input: {
  librarySlug: string;
  declarations: LibraryCoverageDeclarations;
  since?: string | null;
  until?: string | null;
  matchedItems: readonly LibraryEvidenceItem[];
  inWindowIncompleteOcrDocs?: ReadonlyArray<{ doc_date: string | null; scan_ref: string | null; ocr_status: string }>;
  /** Items in scope the search could not vouch for; without a count, every declared uncertain item counts. */
  unverifiedInScope?: { uncertain_items?: number; undated_documents: number };
  inconclusive?: InconclusiveSearch;
  explicitScope: boolean;
}): LibraryCoverageNotice[] {
  const notices: LibraryCoverageNotice[] = [];
  const rawSince = isoDatePrefix(input.since);
  const rawUntil = isoDatePrefix(input.until);
  // Ambient personal-brain queries (including --since/--until) with zero library matches
  // must never inject library coverage notices or taint personal sessions.
  if (!input.explicitScope && input.matchedItems.length === 0) {
    return [];
  }

  const hasDateWindow = rawSince !== null || rawUntil !== null;
  const effSince = rawSince ?? '0000-01-01';
  const effUntil = rawUntil ?? '9999-12-31';
  const reqFields = {
    ...(rawSince ? { requested_since: rawSince } : {}),
    ...(rawUntil ? { requested_until: rawUntil } : {}),
  };
  const decl = input.declarations;
  // A zero-match search with no dates covers the whole library. Completeness may be claimed only when
  // every declared gap is provably outside the search, so an unknown bound keeps a gap in scope.
  const zeroMatch = input.matchedItems.length === 0;
  const checkGaps = hasDateWindow || zeroMatch;
  const gapInScope = ({ start, end }: { start: string | null; end: string | null }): boolean =>
    !(start && effUntil < start) && !(end && effSince > end);

  // 1. Check declared known_missing_issues against requested window (honoring open-ended since/until)
  const MAX_MISSING_ISSUE_NOTICES = 8;
  const MAX_GAP_REASON_CHARS = 160;
  let hitMissingIssue = false;
  let emittedMissingIssues = 0;
  let omittedMissingIssues = 0;
  if (checkGaps && decl.known_missing_issues && decl.known_missing_issues.length > 0) {
    for (const gap of decl.known_missing_issues) {
      const bounds = gapBounds(gap);
      if (gapInScope(bounds)) {
        hitMissingIssue = true;
        if (emittedMissingIssues < MAX_MISSING_ISSUE_NOTICES) {
          emittedMissingIssues++;
          const gapLabel = bounds.start && bounds.end
            ? `${bounds.start}${bounds.end !== bounds.start ? ` to ${bounds.end}` : ''}`
            : (gap.date_from ?? gap.date ?? gap.issue_key ?? 'an unspecified date').slice(0, MAX_GAP_REASON_CHARS);
          const reason = gap.reason.length > MAX_GAP_REASON_CHARS ? `${gap.reason.slice(0, MAX_GAP_REASON_CHARS)}...` : gap.reason;
          notices.push({
            library_slug: input.librarySlug,
            state: 'missing_issue',
            message: `Archive missing issue(s) for ${gapLabel}: ${reason} Do NOT infer silence from missing issues.`,
            do_not_infer_silence: true,
            ...reqFields,
            ...(gap.nearest_available ? { nearest_available: gap.nearest_available } : {}),
          });
        } else {
          omittedMissingIssues++;
        }
      }
    }
    if (omittedMissingIssues > 0) {
      notices.push({
        library_slug: input.librarySlug,
        state: 'missing_issue',
        message: `+ ${omittedMissingIssues} additional missing issue gap(s) ${hasDateWindow ? 'overlap the requested window' : 'are declared for this library'}. Do NOT infer silence from missing issues.`,
        do_not_infer_silence: true,
        ...reqFields,
      });
    }
  }

  // 2. Check unknown_inventory (ONLY when undeclared / outside declared bounds)
  let hitUnknownInventory = false;
  if (!decl.inventory_complete && (input.explicitScope || input.matchedItems.length > 0)) {
    hitUnknownInventory = true;
    notices.push({
      library_slug: input.librarySlug,
      state: 'unknown_inventory',
      message: `Inventory completeness for "${input.librarySlug}" is undeclared; unindexed dates or items may exist outside this archive. Do NOT infer silence.`,
      do_not_infer_silence: true,
      ...reqFields,
    });
  } else if (hasDateWindow && decl.date_bounds) {
    const minD = isoDatePrefix(decl.date_bounds.min_date);
    const maxD = isoDatePrefix(decl.date_bounds.max_date);
    const openEnded = (rawSince !== null && rawUntil === null) || (rawUntil !== null && rawSince === null);
    const outsideBounds = Boolean(
      minD && maxD && (
        openEnded
        || (rawSince !== null && (rawSince < minD || rawSince > maxD))
        || (rawUntil !== null && (rawUntil > maxD || rawUntil < minD))
      ),
    );
    if (outsideBounds && minD && maxD) {
      hitUnknownInventory = true;
      const winLabel = rawSince && rawUntil
        ? (rawSince !== rawUntil ? `${rawSince}..${rawUntil}` : rawSince)
        : rawSince
          ? `${rawSince}..*`
          : `*..${rawUntil}`;
      notices.push({
        library_slug: input.librarySlug,
        state: 'unknown_inventory',
        message: `Requested window ${winLabel} extends outside declared inventory bounds (${minD}..${maxD}). Do NOT infer silence outside covered dates.`,
        do_not_infer_silence: true,
        ...reqFields,
        nearest_available: [minD, maxD],
      });
    }
  }

  const uncertainItems = input.unverifiedInScope?.uncertain_items ?? decl.uncertain_items?.length ?? 0;
  const undatedDocs = input.unverifiedInScope?.undated_documents ?? 0;
  if (zeroMatch && !hitUnknownInventory && (uncertainItems > 0 || undatedDocs > 0)) {
    hitUnknownInventory = true;
    const parts = [
      ...(uncertainItems > 0 ? [`${uncertainItems} item(s) the archive lists as uncertain`] : []),
      ...(undatedDocs > 0 ? [`${undatedDocs} passage(s) with no usable date that a dated search cannot place`] : []),
    ];
    notices.push({
      library_slug: input.librarySlug,
      state: 'unknown_inventory',
      message: `This search cannot vouch for ${parts.join(' or ')} in "${input.librarySlug}". Do NOT infer silence.`,
      do_not_infer_silence: true,
      ...reqFields,
    });
  }

  if (zeroMatch && input.inconclusive) {
    hitUnknownInventory = true;
    notices.push({
      library_slug: input.librarySlug,
      state: 'unknown_inventory',
      message: `This search can't tell whether "${input.librarySlug}" has it: ${INCONCLUSIVE_REASON[input.inconclusive]}. Do NOT infer silence.`,
      do_not_infer_silence: true,
      ...reqFields,
    });
  }

  // 3. Check incomplete_ocr on matched items, in-window docs, or declared incomplete_ocr_issues
  const scanRefs = new Set<string>();
  let hitIncompleteOcr = false;
  for (const item of input.matchedItems) {
    if (item.ocr_status === 'partial' || item.ocr_status === 'missing_text_layer') {
      hitIncompleteOcr = true;
      if (item.scan_ref) scanRefs.add(item.scan_ref);
    }
  }
  for (const d of checkGaps ? input.inWindowIncompleteOcrDocs ?? [] : []) {
    if (d.ocr_status === 'partial' || d.ocr_status === 'missing_text_layer') {
      hitIncompleteOcr = true;
      if (d.scan_ref) scanRefs.add(d.scan_ref);
    }
  }
  if (checkGaps && decl.incomplete_ocr_issues) {
    for (const gap of decl.incomplete_ocr_issues) {
      if (gapInScope(gapBounds(gap))) {
        hitIncompleteOcr = true;
      }
    }
  }
  if (hitIncompleteOcr) {
    notices.push({
      library_slug: input.librarySlug,
      state: 'incomplete_ocr',
      message: `OCR text layer is incomplete or degraded in this scope; original page scans were not visually inspected. Do NOT infer silence from missing OCR words.`,
      do_not_infer_silence: true,
      ...reqFields,
      ...(scanRefs.size > 0 ? { scan_refs: [...scanRefs].sort() } : {}),
    });
  }

  // 4. Emit searched_no_match when coverage + OCR were verified complete and explicit/dated search yielded 0 hits
  if (
    input.matchedItems.length === 0
    && !hitMissingIssue
    && !hitUnknownInventory
    && !hitIncompleteOcr
    && input.explicitScope
  ) {
    notices.push({
      library_slug: input.librarySlug,
      state: 'searched_no_match',
      message: `Verified complete coverage and OCR for the requested scope in "${input.librarySlug}"; full-text body search succeeded with zero matching passages.`,
      do_not_infer_silence: false,
      ...reqFields,
    });
  }

  return notices;
}
