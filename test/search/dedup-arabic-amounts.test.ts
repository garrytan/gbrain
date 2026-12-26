import { expect, test } from 'bun:test';
import { claimsDiverge, claimsDivergeWithVeto } from '../../src/core/facts/capture-dedup.ts';
import { dedupResults } from '../../src/core/search/dedup.ts';
import type { SearchResult } from '../../src/core/types.ts';

const rent = (amount: string) => `قيمة الإيجار الشهري في العقد ${amount} دينار`;

test('search keeps rents with different amounts and folds a repeated amount', () => {
  const results = [rent('١٬٥٠٠'), rent('١٫٥٠٠'), rent('١٬٥٠٠') + '.'].map(
    (chunk_text, i): SearchResult => ({
      page_id: i + 1, slug: `notes/lease-${i}`, title: 'Lease', type: 'note',
      chunk_text, chunk_source: 'compiled_truth', chunk_id: i + 1, chunk_index: 0,
      source_id: 'default', score: 1 - i / 10, stale: false,
    }),
  );
  const kept = dedupResults(results, { collapseTemplateEchoes: true });
  expect(kept.map(row => row.slug)).toEqual(['notes/lease-0', 'notes/lease-1']);
  expect(kept[0]?.collapsed?.map(ref => ref.slug)).toEqual(['notes/lease-2']);
});

test('fact dedup compares Arabic-Indic digits by value', () => {
  expect(claimsDiverge(rent('٣'), rent('٤'))).toBe(true);
  expect(claimsDiverge(rent('٣'), rent('3'))).toBe(false);
  expect(claimsDiverge(rent('١٬٥٠٠'), rent('1,500'))).toBe(false);
  expect(claimsDiverge(rent('١٫٥٠٠'), rent('1.500'))).toBe(false);
});

test('the signed-number veto still distinguishes a negative amount across scripts', () => {
  expect(claimsDivergeWithVeto(rent('-٣'), rent('3'))).toBe(true);
  expect(claimsDivergeWithVeto(rent('-٣'), rent('-3'))).toBe(false);
});
