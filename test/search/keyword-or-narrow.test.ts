import { describe, expect, test } from 'bun:test';
import { commonOrTokens, narrowOrFallbackTokens, narrowedOrFallbackText, readOrTokenShares, OR_FALLBACK_MATCH_CAP, TITLE_OR_MATCH_CAP, TITLE_STATS_INDEX, type OrTokenShare, type OrTokenShareRow } from '../../src/core/search/keyword-or-narrow.ts';

const t = (token: string, share: number | null, lexemes = 1): OrTokenShare => ({ token, lexemes, share });

describe('narrowOrFallbackTokens', () => {
  test('keeps the rarest tracked terms while their estimated matches fit the cap, and always the rarest one', () => {
    // 2M rows: kalomi ~2k, pricing ~8k (10k total), meeting ~400k.
    expect(narrowOrFallbackTokens([t('meeting', 0.2), t('kalomi', 0.001), t('pricing', 0.004)], 2_000_000)).toEqual(['kalomi', 'pricing']);
    expect(narrowOrFallbackTokens([t('meeting', 0.2), t('said', 0.3)], 2_000_000)).toEqual(['meeting']);
  });

  test('untracked terms (rare or absent) are always kept, next to the rarest tracked term', () => {
    expect(narrowOrFallbackTokens([t('zqxv', null), t('meeting', 0.2), t('said', 0.3)], 2_000_000)).toEqual(['zqxv', 'meeting']);
    expect(narrowOrFallbackTokens([t('zqxv', null), t('kalomi', 0.001), t('said', 0.3)], 2_000_000)).toEqual(['zqxv', 'kalomi']);
  });

  test('changes nothing when every term fits, when nothing is tracked, or on an empty table', () => {
    expect(narrowOrFallbackTokens([t('alpha', 0.001), t('beta', 0.002)], 2_000_000)).toBeNull();
    expect(narrowOrFallbackTokens([t('alpha', null), t('beta', null)], 2_000_000)).toBeNull();
    expect(narrowOrFallbackTokens([t('alpha', 0.5), t('beta', 0.5)], 0)).toBeNull();
  });

  test('stopwords (no lexeme) are dropped and never count as kept terms', () => {
    expect(narrowOrFallbackTokens([t('the', null, 0), t('meeting', 0.2), t('said', 0.3)], 2_000_000)).toEqual(['meeting']);
    expect(narrowOrFallbackTokens([t('the', null, 0), t('of', null, 0)], 2_000_000)).toBeNull();
  });

  test('the cap is a row count', () => {
    expect(narrowOrFallbackTokens([t('a1', 0.01), t('b2', 0.01)], OR_FALLBACK_MATCH_CAP * 100)).toEqual(['a1']);
    expect(narrowOrFallbackTokens([t('a1', 0.01), t('b2', 0.01)], OR_FALLBACK_MATCH_CAP * 50)).toBeNull();
  });
});

describe('commonOrTokens (#7491)', () => {
  const row = (token: string, share: number | null) => ({ token, lexemes: 1, share, rows: 2_000_000, analyzed: true });
  test('names the tracked tokens estimated past the cap; untracked tokens are never common', () => {
    expect([...commonOrTokens([row('say', 0.2), row('kalomi', 0.0001), row('412', null)], 400)]).toEqual(['say']);
  });
  test('no statistics, no common tokens', () => {
    expect(commonOrTokens([], 400).size).toBe(0);
  });
});

describe('title-arm OR retry bound', () => {
  const share = (token: string, share: number | null): OrTokenShareRow => ({ token, lexemes: 1, share, rows: 1_000_000, analyzed: true });

  test('keeps the rare words and the rarest tracked words within TITLE_OR_MATCH_CAP', () => {
    const rows = [share('certificate', 0.084), share('f5', 0.018), share('job', 0.0013), share('agent', 0.0017), share('load', 0.0021), share('balancer', null), share('workaround', null)];
    const text = narrowedOrFallbackText(rows, TITLE_OR_MATCH_CAP)!;
    expect(text.split(' OR ').sort()).toEqual(['agent', 'balancer', 'job', 'load', 'workaround']);
  });

  test('the title cap is tighter than the chunk arm cap', () => {
    const rows = [share('a', 0.012), share('b', 0.012), share('c', 0.0004)];
    expect(narrowedOrFallbackText(rows)).toBe('c OR a'); // the chunk arm's 20k cap admits a 12k word
    expect(narrowedOrFallbackText(rows, TITLE_OR_MATCH_CAP)).toBe('c');
  });

  test('title statistics come from the weight-A expression index, falling back to pages', async () => {
    const seen: string[] = [];
    const read = async (sql: string) => { seen.push(sql); return [] as OrTokenShareRow[]; };
    await readOrTokenShares(read, 'alpha beta', 'english', { table: TITLE_STATS_INDEX });
    expect(seen[0]).toContain(`tablename = '${TITLE_STATS_INDEX}' AND attname = 'ts_filter'`);
    expect(seen[1]).toContain(`tablename = 'pages' AND attname = 'search_vector'`);
  });
});

describe('untracked long tail (#7899)', () => {
  const words = (n: number) => Array.from({ length: n }, (_, i) => t(`rare${i}`, null));

  test('untracked terms are charged at the statistics floor, so 81 of them no longer all run', () => {
    // floor 0.0007 of 1M rows = 700 rows a term; cap 10k fits 14 of them.
    const kept = narrowOrFallbackTokens([...words(81), t('meeting', 0.2)], 1_000_000, TITLE_OR_MATCH_CAP, 0.0007)!;
    expect(kept.filter(k => k.startsWith('rare')).length).toBe(14);
    expect(kept).toContain('meeting'); // the rarest tracked term is still always kept
  });

  test('without a floor every untracked term is kept, as before (nothing dropped, so null)', () => {
    expect(narrowOrFallbackTokens([...words(81), t('meeting', 0.2)], 1_000_000, TITLE_OR_MATCH_CAP)).toBeNull();
  });

  test('a few untracked terms within the cap change nothing', () => {
    expect(narrowOrFallbackTokens([t('zqxv', null), t('kalomi', 0.001)], 2_000_000, OR_FALLBACK_MATCH_CAP, 0.0007)).toBeNull();
  });

  test('the first untracked term is always kept, even when one term exceeds the cap', () => {
    expect(narrowOrFallbackTokens([t('a', null), t('b', null), t('c', 0.5)], 1_000_000, 100, 0.01)).toEqual(['a', 'c']);
  });
});
