/**
 * Rank priors (#7155, #7162, #6058, #7153) and the score contract (#7156),
 * pure. Each prior needs a competitor of the preferred kind and a query of
 * the matching shape; without both the list is unchanged.
 */
import { describe, expect, test } from 'bun:test';
import { applyRankPriors, rankPriors, OCR_PRIOR, PERSON_PRIOR, REDIRECT_STUB_PRIOR, UNDATED_PRIOR } from '../../src/core/search/rank-priors.ts';
import { scoresFollowRank } from '../../src/core/search/score-contract.ts';
import type { SearchResult } from '../../src/core/types.ts';

const r = (slug: string, type: string, extra: Partial<SearchResult> = {}): SearchResult => ({
  slug, type, title: extra.title ?? slug.split('/').pop()!, page_id: 1, chunk_id: 1, chunk_index: 0, chunk_text: extra.chunk_text ?? slug,
  chunk_source: 'compiled_truth', score: 0.5, stale: false, source_id: 'default', ...extra, // pregate-literal: REDIRECT_STUB_PRIOR=0.5 default fixture score, not REDIRECT_STUB_PRIOR
});

describe('organization over person', () => {
  const founder = r('people/mara-example', 'person', { title: 'Mara Example', rerank_score: 0.82 });
  const company = r('companies/acme-example', 'company', { title: 'Acme Example', rerank_score: 0.78 });
  test('a product query that names no one puts the company first', () => {
    const out = applyRankPriors([founder, company], 'API startup that automates freight invoices for small carriers');
    expect(out.map(x => x.slug)).toEqual(['companies/acme-example', 'people/mara-example']);
    expect(out[1]).toMatchObject({ rank_prior: PERSON_PRIOR, rank_score: 0.82 * PERSON_PRIOR });
  });
  test('naming the person, asking who, or no org wording leaves the order', () => {
    for (const q of ['what did Mara build at the freight startup', 'who started the freight invoice company', 'freight invoices for small carriers']) {
      expect(applyRankPriors([founder, company], q).map(x => x.slug)).toEqual(['people/mara-example', 'companies/acme-example']);
    }
  });
  test('a quote request prefers the document over the speaker profile', () => {
    const talk = r('media/freight-talk', 'media', { rerank_score: 0.8 });
    expect(applyRankPriors([founder, talk], 'quote about moving fast on invoices').map(x => x.slug)).toEqual(['media/freight-talk', 'people/mara-example']);
  });
});

describe('image pages', () => {
  test('a caption matching one of two name words is weak; stamped image_page', () => {
    const img = r('images/2024-05-03-img-1234.jpg', 'note', { chunk_text: 'Sunset over the river, Mara on the left.', rerank_score: 0.9 });
    const person = r('people/mara-quill', 'person', { title: 'Mara Quill', chunk_text: 'Mara Quill leads finance.', rerank_score: 0.7 });
    const out = applyRankPriors([img, person], 'Mara Quill');
    expect(out.map(x => x.slug)).toEqual(['people/mara-quill', 'images/2024-05-03-img-1234.jpg']);
    expect(out[1]).toMatchObject({ image_page: true, rank_prior: OCR_PRIOR });
  });
  test('a caption that matches the whole query keeps its score', () => {
    const img = r('images/a.jpeg', 'image', { chunk_text: 'Mara Quill at the offsite' });
    expect(rankPriors([img], 'Mara Quill')).toEqual([1]);
  });
});

describe('temporal questions', () => {
  test('dated evidence beats an undated stub', () => {
    const stub = r('concepts/night-shift', 'concept', { score: 0.6 });
    const meeting = r('meetings/2025-02-01-ops', 'meeting', { score: 0.55, effective_date: '2025-02-01', effective_date_source: 'date' });
    expect(applyRankPriors([stub, meeting], 'when did the depot start the night shift').map(x => x.slug)).toEqual(['meetings/2025-02-01-ops', 'concepts/night-shift']);
    expect(rankPriors([stub, meeting], 'night shift staffing')).toEqual([1, 1]);
    expect(rankPriors([stub, meeting], 'when did the depot start')).toEqual([UNDATED_PRIOR, 1]);
  });
  test('a created-at fallback date is not a document date', () => {
    const a = r('notes/a', 'note', { effective_date: '2025-01-01', effective_date_source: 'created' });
    expect(rankPriors([a], 'when did it start')).toEqual([1]);
  });
});

describe('redirect stubs and the unchanged case', () => {
  test('a stub that kept its slot is demoted', () => {
    expect(rankPriors([r('concepts/a-old', 'concept-redirect', { redirect_to: 'a' })], 'a')).toEqual([REDIRECT_STUB_PRIOR]);
  });
  test('no prior: the same array comes back', () => {
    const rows = [r('notes/a', 'note'), r('notes/b', 'note')];
    expect(applyRankPriors(rows, 'anything at all')).toBe(rows);
  });
  test('unreranked lists multiply score and re-sort', () => {
    const founder = r('people/mara-example', 'person', { score: 0.5 }); // pregate-literal: REDIRECT_STUB_PRIOR=0.5 unrelated fixture score or supersede_penalty
    const company = r('companies/acme-example', 'company', { score: 0.45 });
    const out = applyRankPriors([founder, company], 'company that builds freight software');
    expect(out.map(x => x.slug)).toEqual(['companies/acme-example', 'people/mara-example']);
    expect(out[1].score).toBeCloseTo(0.5 * PERSON_PRIOR); // pregate-literal: REDIRECT_STUB_PRIOR=0.5 unrelated fixture score or supersede_penalty
  });
});

describe('scoresFollowRank (#7156)', () => {
  test('a reranked list reports the rerank order value, keeping the fused score aside', () => {
    const rows: Array<{ score: number; rerank_score: number; fused_score?: number }> = [
      { score: 0.74, rerank_score: 0.875 },
      { score: 0.733, rerank_score: 0.875 },
      { score: 0.878, rerank_score: 0.801 },
    ];
    const out = scoresFollowRank(rows);
    expect(out.map(x => x.score)).toEqual([0.875, 0.875, 0.801]);
    expect(out.map(x => x.fused_score)).toEqual([0.74, 0.733, 0.878]);
  });
  test('pins above the head and an unreranked tail take neighbours; the column never rises', () => {
    const out = scoresFollowRank([
      { score: 0.02 },
      { score: 0.4, rerank_score: 0.6, rank_score: 0.51 },
      { score: 0.5, rerank_score: 0.55 }, // pregate-literal: REDIRECT_STUB_PRIOR=0.5 unrelated fixture score or supersede_penalty
      { score: 0.9 },
    ]);
    expect(out.map(x => x.score)).toEqual([0.51, 0.51, 0.51, 0.51]);
    for (let i = 1; i < out.length; i++) expect(out[i].score).toBeLessThanOrEqual(out[i - 1].score);
  });
  test('an already monotonic fused list is returned as is', () => {
    const rows = [{ score: 0.9 }, { score: 0.5 }]; // pregate-literal: REDIRECT_STUB_PRIOR=0.5 unrelated fixture score or supersede_penalty
    expect(scoresFollowRank(rows)).toBe(rows);
  });
});

describe('superseded pages after the reranker (#10952)', () => {
  const stale = r('decisions/old-mail-route', 'decision', { score: 0.18, rerank_score: 0.845, superseded: true, superseded_by: 'system/architecture', supersede_penalty: 0.5 }); // pregate-literal: REDIRECT_STUB_PRIOR=0.5 unrelated fixture score or supersede_penalty
  const current = r('system/architecture', 'note', { score: 0.36, rerank_score: 0.8 });
  const query = 'how does the agent read mail and calendar';

  test('a superseded page the reranker put first drops below a close current page', () => {
    const out = applyRankPriors([stale, current], query);
    expect(out.map(x => x.slug)).toEqual(['system/architecture', 'decisions/old-mail-route']);
    expect(out[1]).toMatchObject({ superseded: true, rank_prior: 0.5, rank_score: 0.845 * 0.5 }); // pregate-literal: REDIRECT_STUB_PRIOR=0.5 unrelated fixture score or supersede_penalty
  });

  test('the stamped penalty controls the preference', () => {
    expect(applyRankPriors([{ ...stale, supersede_penalty: 0.99 }, current], query)[0].slug).toBe('decisions/old-mail-route');
    expect(applyRankPriors([{ ...stale, supersede_penalty: 0.9 }, current], query)[0].slug).toBe('system/architecture');
  });

  test('negative rerank scores never promote a superseded page and still demote it downward', () => {
    const lowStale = { ...stale, rerank_score: -1.0 };
    const negCurrent = { ...current, rerank_score: -0.7 };
    const outAlreadyBelow = applyRankPriors([negCurrent, lowStale], query);
    expect(outAlreadyBelow.map(x => x.slug)).toEqual(['system/architecture', 'decisions/old-mail-route']);
    expect(outAlreadyBelow[1].rank_score).toBeLessThan(lowStale.rerank_score!);

    const highStale = { ...stale, rerank_score: -0.4 };
    const lowerCurrent = { ...current, rerank_score: -0.6 };
    const outDemoted = applyRankPriors([highStale, lowerCurrent], query);
    expect(outDemoted.map(x => x.slug)).toEqual(['system/architecture', 'decisions/old-mail-route']);
    expect(outDemoted[1].rank_score).toBe(-0.8);
  });

  test('zero rerank score and unreranked lists stay safe and unchanged', () => {
    const zeroStale = { ...stale, rerank_score: 0 };
    const zeroCurrent = { ...current, rerank_score: 0 };
    const zeroOut = applyRankPriors([zeroStale, zeroCurrent], query);
    expect(zeroOut.every(x => Number.isFinite(x.rank_score ?? x.rerank_score))).toBe(true);

    const unreranked = [{ ...stale, rerank_score: undefined, score: 0.5 }, { ...current, rerank_score: undefined }]; // pregate-literal: REDIRECT_STUB_PRIOR=0.5 unrelated fixture score or supersede_penalty
    expect(applyRankPriors(unreranked, query)).toBe(unreranked);
  });

  test('a superseded row already ranked below a current row (e.g. by feedback) is never promoted above it', () => {
    const feedbackFirstCurrent = r('system/architecture', 'note', { score: 0.6, rerank_score: 0.4 });
    const feedbackSecondStale = r('decisions/old-mail-route', 'decision', { score: 0.45, rerank_score: 0.9, superseded: true, superseded_by: 'system/architecture', supersede_penalty: 0.5 }); // pregate-literal: REDIRECT_STUB_PRIOR=0.5 unrelated fixture score or supersede_penalty
    const out = applyRankPriors([feedbackFirstCurrent, feedbackSecondStale], query);
    expect(out.map(x => x.slug)).toEqual(['system/architecture', 'decisions/old-mail-route']);
  });

  test('multiple penalized rows reorder by post-penalty score (dated superseded vs undated current on temporal query)', () => {
    const datedStale = r('decisions/old-mail-route', 'decision', {
      rerank_score: 0.9, effective_date: '2026-03-01', effective_date_source: 'date',
      superseded: true, superseded_by: 'system/architecture', supersede_penalty: 0.5, // pregate-literal: REDIRECT_STUB_PRIOR=0.5 unrelated fixture score or supersede_penalty
    });
    const undatedCurrent = r('system/architecture', 'note', { rerank_score: 0.8 });
    const out = applyRankPriors([datedStale, undatedCurrent], 'when did mail route change');
    expect(out[0].rank_prior).toBeLessThan(1);
    expect(out[1].rank_prior).toBeLessThan(1);
    expect(out.map(x => x.slug)).toEqual(['system/architecture', 'decisions/old-mail-route']);
    expect(out[0].rank_score).toBeCloseTo(0.68, 5);
    expect(out[1].rank_score).toBeCloseTo(0.45, 5);

    const unrerankedA = r('images/a.png', 'image', { score: 0.9, chunk_text: 'badge', effective_date: '2026-03-01', effective_date_source: 'date' });
    const unrerankedB = r('notes/undated', 'note', { score: 0.8 });
    const unrerankedOut = applyRankPriors([unrerankedA, unrerankedB], 'when did harbor open');
    expect(unrerankedOut[0].rank_prior).toBeLessThan(1);
    expect(unrerankedOut[1].rank_prior).toBeLessThan(1);
    expect(unrerankedOut.map(x => x.slug)).toEqual(['notes/undated', 'images/a.png']);
    expect(unrerankedOut[0].score).toBeCloseTo(0.68, 5);
    expect(unrerankedOut[1].score).toBeCloseTo(0.54, 5);
  });

  test('with nothing current to prefer, unscored superseded row, or relational pin, order stays intact', () => {
    const older = r('decisions/older-mail-route', 'decision', { rerank_score: 0.7, superseded: true, supersede_penalty: 0.5 }); // pregate-literal: REDIRECT_STUB_PRIOR=0.5 unrelated fixture score or supersede_penalty
    expect(applyRankPriors([stale, older], query).map(x => x.slug)).toEqual(['decisions/old-mail-route', 'decisions/older-mail-route']);
    const unscored = { ...stale, rerank_score: undefined };
    expect(applyRankPriors([unscored, current], query).map(x => x.slug)).toEqual(['decisions/old-mail-route', 'system/architecture']);
    const pinned = { ...stale, relational_pinned: true };
    expect(applyRankPriors([pinned, current], query)[0].slug).toBe('decisions/old-mail-route');
  });
});

describe('pins and feedback order survive the priors (review)', () => {
  const r = (slug: string, type: string, extra: Partial<SearchResult> = {}) => ({ slug, type, title: slug, chunk_text: slug, score: 0.5, page_id: 1, chunk_id: 1, chunk_index: 0, chunk_source: 'compiled_truth', stale: false, source_id: 'default', ...extra }) as SearchResult; // pregate-literal: REDIRECT_STUB_PRIOR=0.5 unrelated fixture score or supersede_penalty
  test('a relational pin keeps rank 1 when an image row below it is demoted', () => {
    const rows = [
      r('people/alice-example', 'person', { relational_pinned: true, rerank_score: 0.05 }),
      r('images/badge.jpg', 'image', { rerank_score: 0.9, chunk_text: 'badge' }),
      r('notes/harbor-plan', 'note', { rerank_score: 0.7 }),
    ];
    const out = applyRankPriors(rows, 'who invested in harbor plan');
    expect(out[0].slug).toBe('people/alice-example');
    expect(out.map(x => x.slug)).toEqual(['people/alice-example', 'notes/harbor-plan', 'images/badge.jpg']);
  });
  test('unchanged rows keep their relative order even when it differs from rerank order', () => {
    const rows = [
      r('notes/b', 'note', { rerank_score: 0.6 }),
      r('notes/a', 'note', { rerank_score: 0.8 }),
      r('images/x.png', 'image', { rerank_score: 0.9, chunk_text: 'x' }),
    ];
    const out = applyRankPriors(rows, 'harbor depot rota');
    expect(out.map(x => x.slug)).toEqual(['notes/b', 'notes/a', 'images/x.png']);
  });
  test('a pinned row with a low rerank score does not flatten the column', () => {
    const out = scoresFollowRank([
      { score: 0.1, rerank_score: 0.1, relational_pinned: true },
      { score: 0.4, rerank_score: 0.9 },
      { score: 0.5, rerank_score: 0.7 }, // pregate-literal: REDIRECT_STUB_PRIOR=0.5 unrelated fixture score or supersede_penalty
    ]);
    expect(out.map(x => x.score)).toEqual([0.9, 0.9, 0.7]);
  });
});

describe('post-rerank source_boosts demotions (#11049)', () => {
  const query = 'harbor deployment schedule';
  const boosts = { 'archive/': 0.4, 'archive/keep/': 1.0, 'daily/': 0.8, 'extracts/': 0.3, 'originals/': 1.5 };

  test('re-applies <1.0 demotions to reranked rows while leaving >1.0 boosts SQL-only', () => {
    const archived = r('archive/old-plan', 'note', { rerank_score: 0.85 });
    const canonical = r('notes/plan', 'note', { rerank_score: 0.6 });
    const out = applyRankPriors([archived, canonical], query, { sourceBoosts: boosts });
    expect(out.map(x => x.slug)).toEqual(['notes/plan', 'archive/old-plan']);
    expect(out[1]).toMatchObject({ rank_prior: 0.4, rank_score: 0.85 * 0.4 });

    const orig = r('originals/essay', 'note', { rerank_score: 0.6 });
    const other = r('notes/spec', 'note', { rerank_score: 0.8 });
    const boosted = applyRankPriors([other, orig], query, { sourceBoosts: boosts });
    expect(boosted.map(x => x.slug)).toEqual(['notes/spec', 'originals/essay']);
    expect(boosted[1]!.rank_prior).toBeUndefined();
  });

  test('longest-prefix match wins, different <1.0 tiers order relative to each other, and uniform demotions stay untouched', () => {
    const kept = r('archive/keep/canonical', 'note', { rerank_score: 0.8 });
    const note = r('notes/other', 'note', { rerank_score: 0.7 });
    expect(applyRankPriors([kept, note], query, { sourceBoosts: boosts }).map(x => x.slug)).toEqual(['archive/keep/canonical', 'notes/other']);

    const extract = r('extracts/run-1', 'note', { rerank_score: 0.85 });
    const daily = r('daily/2026-12-01', 'note', { rerank_score: 0.7 });
    expect(applyRankPriors([extract, daily], query, { sourceBoosts: boosts }).map(x => x.slug)).toEqual(['daily/2026-12-01', 'extracts/run-1']);

    const a1 = r('archive/one', 'note', { rerank_score: 0.9 });
    const a2 = r('archive/two', 'note', { rerank_score: 0.7 });
    const same = applyRankPriors([a1, a2], query, { sourceBoosts: boosts });
    expect(same.map(x => x.slug)).toEqual(['archive/one', 'archive/two']);
    expect(same[0]!.rank_prior).toBeUndefined();
  });

  test('unreranked lists, exact-slug hits, and relational pins are not re-penalized', () => {
    const unreranked = [r('archive/old-plan', 'note', { score: 0.8 }), r('notes/plan', 'note', { score: 0.6 })];
    expect(applyRankPriors(unreranked, query, { sourceBoosts: boosts }).map(x => x.slug)).toEqual(['archive/old-plan', 'notes/plan']);

    const exact = r('archive/old-plan', 'note', { rerank_score: 0.8, exact_lookup: 'slug' });
    const canonical = r('notes/plan', 'note', { rerank_score: 0.6 });
    expect(applyRankPriors([exact, canonical], 'archive/old-plan', { sourceBoosts: boosts })[0]!.slug).toBe('archive/old-plan');

    const pinned = r('archive/old-plan', 'note', { rerank_score: 0.8, relational_pinned: true });
    expect(applyRankPriors([pinned, canonical], query, { sourceBoosts: boosts })[0]!.slug).toBe('archive/old-plan');
  });
});
