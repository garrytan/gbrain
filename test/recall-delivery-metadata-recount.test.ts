/**
 * Recall's final hidden-citation safety filter (the one after quote expansion) can drop a delivered
 * row or redact its text after deliverEvidence already computed the delivery aggregates. When it
 * changed any row, the aggregates are recounted from the rows actually delivered; when nothing
 * changed, the metadata stays byte-identical to what delivery computed.
 */
import { describe, expect, test } from 'bun:test';
import { recountDeliveryAfterSafetyFilter } from '../src/core/ops/recall-citation.ts';
import type { DeliveryMeta } from '../src/core/search/evidence-delivery.ts';
import type { SearchResult } from '../src/core/types.ts';

describe('recountDeliveryAfterSafetyFilter (unit)', () => {
  const base = (): DeliveryMeta => ({
    requested_unit: 'chunk', applied_unit: 'chunk', return_window: 1, budget_tokens: 1000,
    budget_used: 100, tokens_delivered: 90, tokenizer: 'heuristic', coordinates: 'utf16',
    blocks: 2, dropped: 0, dropped_reasons: {}, fallbacks: [],
  });
  const result = (text: string) => ({ page_id: 1, chunk_id: 1, chunk_text: text }) as unknown as SearchResult;

  test('unchanged rows keep the delivered metadata untouched', () => {
    const delivery = base();
    const rows = [result('public text')];
    expect(recountDeliveryAfterSafetyFilter(delivery, rows, rows)).toBe(delivery);
  });

  test('redacted text recounts tokens_delivered, budget_used and blocks from the delivered rows', () => {
    const delivery = base();
    const before = [result('text with a hidden citation inside'), result('kept')];
    const after = [result('text with a '), result('kept')];
    const recounted = recountDeliveryAfterSafetyFilter(delivery, before, after)!;
    expect(recounted).not.toBe(delivery);
    expect(recounted.tokens_delivered).toBeGreaterThan(0);
    expect(recounted.tokens_delivered).toBeLessThan(delivery.tokens_delivered);
    // These rows carry no title, so budget_used is exactly tokens_delivered.
    expect(recounted.budget_used).toBe(recounted.tokens_delivered);
    expect(recounted.blocks).toBe(2);
  });

  test('a dropped row recounts blocks and budget_used keeps the delivered tokens', () => {
    const delivery = base();
    const before = [result('a'), result('b')];
    const after = [result('a')];
    const recounted = recountDeliveryAfterSafetyFilter(delivery, before, after)!;
    expect(recounted.blocks).toBe(1);
    expect(recounted.budget_used).toBe(recounted.tokens_delivered);
  });

  test('a membership change (different row) recounts even with equal text', () => {
    const delivery = base();
    const before = [result('a'), result('b')];
    const after = [result('a'), { page_id: 9, chunk_id: 90, chunk_text: 'b' } as unknown as SearchResult];
    expect(recountDeliveryAfterSafetyFilter(delivery, before, after)).not.toBe(delivery);
  });

  test('no delivery means nothing to recount', () => {
    expect(recountDeliveryAfterSafetyFilter(undefined, [result('a')], [])).toBeUndefined();
  });
});
