import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import {
  aggregateDeciderReliability,
  readDeciderReliability,
} from '../../src/core/ai/decide/reliability.ts';
import type { ReceiptStats, SlotUsage } from '../../src/core/ai/decide/store.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { flushDecideWrites, recordReceipts } from '../../src/core/ai/decide/store.ts';
import { resetPgliteState } from '../helpers/reset-pglite.ts';

let engine: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 60_000);
beforeEach(async () => {
  await resetPgliteState(engine);
});
afterAll(async () => {
  await engine.disconnect();
});

describe('decider_reliability pure TS rollup (E1)', () => {
  test('computes exact per-slot rates without averaging quantiles or mixing request/row denominators', () => {
    const stats: ReceiptStats[] = [
      { slot: 'evidence', mode: 'on', outcome: 'kept', error_reason: null, n: 35, avg_value: 0.88, p50_latency: 40, p95_latency: 90, input_tokens: 3500 },
      { slot: 'evidence', mode: 'on', outcome: 'pruned', error_reason: null, n: 5, avg_value: 0.12, p50_latency: 42, p95_latency: 95, input_tokens: 500 },
      { slot: 'evidence', mode: 'on', outcome: 'error', error_reason: 'timeout', n: 4, avg_value: null, p50_latency: 5000, p95_latency: 5050, input_tokens: 0 },
      { slot: 'evidence', mode: 'on', outcome: 'error', error_reason: 'malformed_response', n: 2, avg_value: null, p50_latency: 120, p95_latency: 150, input_tokens: 200 },
      { slot: 'evidence', mode: 'on', outcome: 'skipped', error_reason: 'egress_private_denied', n: 4, avg_value: null, p50_latency: null, p95_latency: null, input_tokens: 0 },
      // intent slot with explicit fallback_regex and late timeout
      { slot: 'intent', mode: 'on', outcome: 'override', error_reason: null, n: 15, avg_value: 0.91, p50_latency: 30, p95_latency: 70, input_tokens: 900 },
      { slot: 'intent', mode: 'on', outcome: 'fallback_regex', error_reason: null, n: 3, avg_value: 0.45, p50_latency: 32, p95_latency: 65, input_tokens: 180 },
      { slot: 'intent', mode: 'on', outcome: 'skipped', error_reason: 'late', n: 2, avg_value: null, p50_latency: null, p95_latency: null, input_tokens: 0 },
    ];
    // Notice: decisions (10) != receipt rows (50) for evidence!
    const usage: SlotUsage[] = [
      { slot: 'evidence', decisions: 10, rows: 50, input_tokens: 4200, errors: 6, skipped: 4, egress: 4 },
      { slot: 'intent', decisions: 20, rows: 20, input_tokens: 1080, errors: 0, skipped: 2, egress: 0 },
    ];
    const resolvedModels = [
      { slot: 'evidence', provider: 'typesafe:jev-1.13.0', model_resolved: 'jev-1.13.0', n: 40, last_at: '2026-12-06T18:00:00.000Z' },
      { slot: 'intent', provider: 'typesafe:jev-1.13.0', model_resolved: 'jev-1.13.0', n: 18, last_at: '2026-12-06T18:05:00.000Z' },
    ];

    const report = aggregateDeciderReliability({ sinceHours: 24, stats, usage, resolvedModels });
    expect(report.since_hours).toBe(24);

    const ev = report.by_slot.find(s => s.slot === 'evidence')!;
    // Denominators kept strictly separate: 50 receipt rows vs 10 decisions vs 40 model rows
    expect(ev.denominators).toEqual({ receipt_rows: 50, decisions: 10, slot_decisions: 10, model_rows: 40 });
    // Multi-slot overall refuses to mislabel summed per-slot distinct decision_ids as distinct provider requests
    expect(report.overall.denominators).toEqual({ receipt_rows: 70, decisions: null, slot_decisions: 30, model_rows: 58 });
    expect(ev.counts.ok).toBe(40);
    expect(ev.counts.timeout).toBe(4);
    expect(ev.counts.malformed).toBe(2);
    expect(ev.counts.fallback).toBe(4);
    expect(ev.counts.egress).toBe(4);
    expect(ev.ok_rate).toBeCloseTo(40 / 50, 6);
    expect(ev.timeout_rate).toBeCloseTo(4 / 50, 6);
    expect(ev.malformed_rate).toBeCloseTo(2 / 50, 6);
    expect(ev.fallback_rate).toBeCloseTo(4 / 50, 6);
    // Bucket latencies preserved verbatim (never averaged!)
    expect(ev.latency_buckets).toHaveLength(5);
    expect(ev.latency_buckets.find(b => b.outcome === 'kept')).toMatchObject({ n: 35, p50_ms: 40, p95_ms: 90 });
    expect(ev.latency_buckets.find(b => b.error_reason === 'timeout')).toMatchObject({ n: 4, p50_ms: 5000, p95_ms: 5050 });
    expect((ev as unknown as Record<string, unknown>).avg_p50_latency).toBeUndefined();
    expect((ev as unknown as Record<string, unknown>).avg_p95_latency).toBeUndefined();

    const intent = report.by_slot.find(s => s.slot === 'intent')!;
    expect(intent.denominators).toEqual({ receipt_rows: 20, decisions: 20, slot_decisions: 20, model_rows: 18 });
    expect(intent.ok_rate).toBeCloseTo(15 / 20, 6);
    expect(intent.timeout_rate).toBeCloseTo(2 / 20, 6);
    expect(intent.fallback_rate).toBeCloseTo(5 / 20, 6); // 3 fallback_regex + 2 late skips

    // Both evidence (40/50 model rows) and intent (18/20 model rows) contain NULL-model receipts,
    // so neither is misattributed to jev-1.13.0 in by_model; both are flagged in partial_model_slots.
    expect(report.mixed_model_slots).toEqual([]);
    expect(report.partial_model_slots).toEqual(['evidence', 'intent']);
    expect(report.by_model).toEqual([]);
  });

  test('attributes by_model only when every receipt in the slot carries that resolved model', () => {
    const stats: ReceiptStats[] = [
      { slot: 'rerank', mode: 'on', outcome: 'kept', error_reason: null, n: 18, avg_value: 0.9, p50_latency: 35, p95_latency: 80, input_tokens: 1800 },
      { slot: 'rerank', mode: 'on', outcome: 'error', error_reason: 'malformed_response', n: 2, avg_value: null, p50_latency: 90, p95_latency: 110, input_tokens: 200 },
    ];
    const usage: SlotUsage[] = [
      { slot: 'rerank', decisions: 10, rows: 20, input_tokens: 2000, errors: 2, skipped: 0, egress: 0 },
    ];
    const resolvedModels = [
      { slot: 'rerank', provider: 'typesafe:jev-1.13.0', model_resolved: 'jev-1.13.0', n: 20, last_at: '2026-12-06T18:10:00.000Z' },
    ];
    const report = aggregateDeciderReliability({ sinceHours: 24, stats, usage, resolvedModels });
    expect(report.mixed_model_slots).toEqual([]);
    expect(report.partial_model_slots).toEqual([]);
    expect(report.by_model).toHaveLength(1);
    const m = report.by_model[0]!;
    expect(m.model_resolved).toBe('jev-1.13.0');
    expect(m.denominators).toEqual({ receipt_rows: 20, decisions: 10, slot_decisions: 10, model_rows: 20 });
    expect(m.ok_rate).toBeCloseTo(18 / 20, 6);
    expect(m.malformed_rate).toBeCloseTo(2 / 20, 6);
  });

  test('counts denied_source, missing_provenance, and egress* reasons across outcomes like decideSlotUsage', () => {
    const stats: ReceiptStats[] = [
      { slot: 'evidence', mode: 'on', outcome: 'skipped', error_reason: 'denied_source', n: 3, avg_value: null, p50_latency: null, p95_latency: null, input_tokens: 0 },
      { slot: 'evidence', mode: 'on', outcome: 'skipped', error_reason: 'missing_provenance', n: 2, avg_value: null, p50_latency: null, p95_latency: null, input_tokens: 0 },
      { slot: 'evidence', mode: 'on', outcome: 'error', error_reason: 'egress_blocked', n: 1, avg_value: null, p50_latency: null, p95_latency: null, input_tokens: 0 },
      { slot: 'evidence', mode: 'on', outcome: 'kept', error_reason: null, n: 4, avg_value: 0.9, p50_latency: 30, p95_latency: 40, input_tokens: 400 },
    ];
    const report = aggregateDeciderReliability({ sinceHours: 24, stats, usage: [], resolvedModels: [] });
    expect(report.by_slot[0]!.counts.egress).toBe(6);
    expect(report.overall.counts.egress).toBe(6);
  });

  test('does not fabricate per-model splits when a slot ran mixed models in the window', () => {
    const stats: ReceiptStats[] = [
      { slot: 'conflict', mode: 'on', outcome: 'independent', error_reason: null, n: 10, avg_value: 0.2, p50_latency: 100, p95_latency: 200, input_tokens: 1000 },
      { slot: 'conflict', mode: 'on', outcome: 'skipped', error_reason: 'no_entity', n: 5, avg_value: null, p50_latency: null, p95_latency: null, input_tokens: 0 },
    ];
    const resolvedModels = [
      { slot: 'conflict', provider: 'typesafe:jev-1.13.0', model_resolved: 'jev-1.13.0', n: 6, last_at: '2026-12-06T18:00:00.000Z' },
      { slot: 'conflict', provider: 'typesafe:jev-1.14.0', model_resolved: 'jev-1.14.0', n: 4, last_at: '2026-12-06T18:05:00.000Z' },
    ];
    const report = aggregateDeciderReliability({ sinceHours: 24, stats, usage: [], resolvedModels });
    expect(report.mixed_model_slots).toEqual(['conflict']);
    expect(report.by_model).toEqual([]);
    // no_entity skip is NOT a fallback
    expect(report.by_slot[0]!.counts.fallback).toBe(0);
    expect(report.by_slot[0]!.fallback_rate).toBe(0);
    expect(report.by_slot[0]!.skip_rate).toBeCloseTo(5 / 15, 6);
  });

  test('zero-row input yields null rates (never NaN)', () => {
    const report = aggregateDeciderReliability({ sinceHours: 24, stats: [], usage: [], resolvedModels: [] });
    expect(report.overall.denominators).toEqual({ receipt_rows: 0, decisions: 0, slot_decisions: 0, model_rows: 0 });
    expect(report.overall.ok_rate).toBeNull();
    expect(report.overall.timeout_rate).toBeNull();
    expect(report.overall.malformed_rate).toBeNull();
    expect(report.overall.fallback_rate).toBeNull();
  });

  test('readDeciderReliability reads live PGLite decision_receipts with zero new engine SQL', async () => {
    recordReceipts(engine, [
      { decision_id: 'd1', slot: 'evidence', mode: 'on', provider: 'typesafe:jev-1.13.0', model_resolved: 'jev-1.13.0', outcome: 'kept', call_site: 'search', lane: 'hot', latency_ms: 45, input_tokens: 100 },
      { decision_id: 'd1', slot: 'evidence', mode: 'on', provider: 'typesafe:jev-1.13.0', model_resolved: 'jev-1.13.0', outcome: 'kept', call_site: 'search', lane: 'hot', latency_ms: 55, input_tokens: 100 },
      { decision_id: 'd2', slot: 'evidence', mode: 'on', provider: 'typesafe:jev-1.13.0', model_resolved: null, outcome: 'error', error_reason: 'timeout', call_site: 'search', lane: 'hot', latency_ms: 5000, input_tokens: 0 },
    ]);
    await flushDecideWrites();

    const report = await readDeciderReliability(engine, { slot: 'evidence', sinceHours: 24 });
    expect(report.by_slot).toHaveLength(1);
    expect(report.by_slot[0]!.denominators).toEqual({ receipt_rows: 3, decisions: 2, slot_decisions: 2, model_rows: 2 });
    expect(report.by_slot[0]!.ok_rate).toBeCloseTo(2 / 3, 6);
    expect(report.by_slot[0]!.timeout_rate).toBeCloseTo(1 / 3, 6);
  });

  test('classifies incomplete explicitly (never OK) and counts fallback_regex/late as timeout', () => {
    const stats: ReceiptStats[] = [
      { slot: 'intent', mode: 'on', outcome: 'fallback_regex', error_reason: 'late', n: 3, avg_value: null, p50_latency: 500, p95_latency: 600, input_tokens: 300 },
      { slot: 'answerable', mode: 'on', outcome: 'incomplete', error_reason: 'egress_private_denied', n: 2, avg_value: null, p50_latency: null, p95_latency: null, input_tokens: 0 },
      { slot: 'answerable', mode: 'on', outcome: 'kept', error_reason: null, n: 5, avg_value: 0.95, p50_latency: 40, p95_latency: 60, input_tokens: 500 },
    ];
    const usage: SlotUsage[] = [
      { slot: 'intent', decisions: 3, rows: 3, input_tokens: 300, errors: 0, skipped: 0, egress: 0 },
      { slot: 'answerable', decisions: 7, rows: 7, input_tokens: 500, errors: 0, skipped: 0, egress: 2 },
    ];
    const report = aggregateDeciderReliability({ sinceHours: 24, stats, usage, resolvedModels: [] });
    const intentSlot = report.by_slot.find(s => s.slot === 'intent')!;
    expect(intentSlot.counts.fallback).toBe(3);
    expect(intentSlot.counts.timeout).toBe(3);
    expect(intentSlot.timeout_rate).toBeCloseTo(1, 6);

    const ansSlot = report.by_slot.find(s => s.slot === 'answerable')!;
    expect(ansSlot.counts.incomplete).toBe(2);
    expect(ansSlot.counts.ok).toBe(5);
    expect(ansSlot.ok_rate).toBeCloseTo(5 / 7, 6);
    expect(ansSlot.incomplete_rate).toBeCloseTo(2 / 7, 6);
    expect(ansSlot.counts.egress).toBe(2);

    expect(report.overall.denominators.decisions).toBeNull();
    expect(report.overall.denominators.slot_decisions).toBe(10);
    expect(report.overall.counts.incomplete).toBe(2);
    expect(report.overall.counts.timeout).toBe(3);
  });
});
