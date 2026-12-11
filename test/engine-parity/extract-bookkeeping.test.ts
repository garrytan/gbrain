/**
 * BrainEngine parity — extract bookkeeping writes: the two page reads an extract receipt write makes in its
 * transaction (readExtractReceiptSlot, readExtractReceiptSeal) and the extract_rollup_7d day upsert the extract
 * steps add their deltas with (upsertExtractRollupDay, through `upsertExtractRollup`).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: every arm stores the same day rows (counts, halt reason buckets, cost to `real` precision) for the
 *    same events, and reads the same slot and seal for the same page.
 *  - Regression: an arm that overwrites instead of adding loses a day's halts, so extract_health under-reports;
 *    one that drops the halt reason reads every halt as `unknown`; one that misreads the slot writes a receipt over
 *    a content page, or refuses a receipt it should rewrite.
 *  - Why existing coverage misses it: test/extract-rollup*.test.ts and the receipt tests run on PGLite and
 *    Postgres only, and each statement ran through `executeRaw`, which the Rust engine refuses (D18).
 *  - Seam: the rows are read back with SQL on the SQL arms and with the store's own row list on the Rust arm (no
 *    typed rollup read is in this branch); `updated_at` never compares across arms.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { upsertExtractRollup } from '../../src/core/extract/rollup-writer.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { parityArms, type ParityBackend, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

interface DayRow { kind: string; source_id: string; day: string; cost_usd: string; counts: number[]; halt_reasons: Record<string, number> }

/** Fixture: the stored day rows on or after `since`, in (kind, source_id, day) order. */
async function dayRows(engine: BrainEngine, backend: ParityBackend, since: string): Promise<DayRow[]> {
  type Raw = { kind: string; source_id: string; day: string; cost_usd: number | string; halt_count: number; eval_fail_count: number;
    eval_pass_count: number; round_completed_count: number; expected_limit_count: number; rollup_write_failures: number;
    halt_reasons: Record<string, number> | string };
  const rows: Raw[] = backend === 'rust'
    ? await (engine as unknown as RustEngine).openStore('listExtractRollupDays').brain.listExtractRollupDays(since)
    : await engine.executeRaw<Raw>(
      `SELECT kind, source_id, day::text AS day, cost_usd, halt_count, eval_fail_count, eval_pass_count, round_completed_count,
         expected_limit_count, rollup_write_failures, halt_reasons FROM extract_rollup_7d WHERE day >= $1::date
       ORDER BY kind, source_id, day`, [since]);
  return rows.map(r => ({
    kind: r.kind, source_id: r.source_id, day: r.day, cost_usd: Math.fround(Number(r.cost_usd)).toPrecision(6),
    counts: [r.halt_count, r.eval_fail_count, r.eval_pass_count, r.round_completed_count, r.expected_limit_count, r.rollup_write_failures].map(Number),
    halt_reasons: typeof r.halt_reasons === 'string' ? JSON.parse(r.halt_reasons) : r.halt_reasons,
  }));
}

describe('engine parity: extract bookkeeping', () => {
  parityTest('the rollup upsert inserts a day row, adds each later event to it and counts halts under their reason', {
    methods: ['upsertExtractRollupDay'],
  }, async (engine, backend) => {
    const ok: boolean[] = [];
    const up = async (input: Parameters<typeof upsertExtractRollup>[1]) => ok.push((await upsertExtractRollup(engine, input)).ok);
    await up({ kind: 'facts', source_id: 'default', day: '2026-11-19', round_completed_delta: 1, cost_delta: 0.1 });
    await up({ kind: 'facts', source_id: 'default', day: '2026-11-19', halt_delta: 2, halt_reason: 'provider_rate_limit', cost_delta: 0.2 });
    await up({ kind: 'facts', source_id: 'default', day: '2026-11-19', halt_delta: 1, halt_reason: 'provider_rate_limit' });
    await up({ kind: 'facts', source_id: 'default', day: '2026-11-19', halt_delta: 4, expected_limit_delta: 1, eval_fail_delta: 1 });
    await up({ kind: 'facts', source_id: 'default', day: '2026-11-19', halt_delta: 1, halt_reason: 'item_error', failure_delta: 1 });
    await up({ kind: 'atoms', source_id: 'other', day: '2026-11-18', eval_pass_delta: 3 });
    await up({ kind: 'atoms', source_id: 'default', day: '2026-11-18', halt_delta: 0, halt_reason: 'provider_rate_limit' });
    await up({ kind: 'atoms', source_id: 'default', day: '2026-11-01', round_completed_delta: 1 });
    // The member itself, as the writer calls it: one more event on an existing row.
    await engine.upsertExtractRollupDay({ kind: 'atoms', source_id: 'other', day: '2026-11-18', cost_usd: 0.05, halt_count: 0,
      eval_fail_count: 0, eval_pass_count: 1, round_completed_count: 1, expected_limit_count: 0, rollup_write_failures: 0,
      halt_reason: null });
    return { ok, rows: await dayRows(engine, backend, '2026-11-10') };
  });

  parityTest('the receipt reads answer null for no page, the page a slug holds, and whether its chunks are sealed', {
    methods: ['readExtractReceiptSlot', 'readExtractReceiptSeal', 'putPage'],
  }, async (engine) => {
    const before = [await engine.readExtractReceiptSlot('default', 'notes/r'), await engine.readExtractReceiptSeal('default', 'notes/r', 4)];
    await engine.putPage('notes/r', { type: 'note' as never, title: 'r', compiled_truth: 'A note.', timeline: '', frontmatter: {} }, { sourceId: 'default' });
    return {
      before,
      slot: await engine.readExtractReceiptSlot('default', 'notes/r'),
      otherSource: await engine.readExtractReceiptSlot('elsewhere', 'notes/r'),
      sealedAboveTheVersion: await engine.readExtractReceiptSeal('default', 'notes/r', 32000),
    };
  });

  // The one-kind aggregate of `extract --explain <kind>` (engine-sql/doctor-derived.ts; the Rust store answers it from the
  // day rows). Days are far enough from the 7-day edge that the session time zone cannot move a row across it.
  parityTest('the one-kind 7-day rollup sums the kind\'s recent days, leaves out older days and other kinds, and is all null for a kind with no rows', {
    methods: ['upsertExtractRollupDay', 'readExtractKindRollup7d'],
  }, async (engine) => {
    const dayAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
    const row = (kind: string, day: string, extra: Partial<Parameters<BrainEngine['upsertExtractRollupDay']>[0]> = {}) => ({
      kind, source_id: 'default', day, cost_usd: 0, halt_count: 0, eval_fail_count: 0, eval_pass_count: 0, round_completed_count: 0,
      expected_limit_count: 0, rollup_write_failures: 0, halt_reason: null, ...extra });
    await engine.upsertExtractRollupDay(row('meeting', dayAgo(1), { cost_usd: 0.25, halt_count: 2, eval_pass_count: 3, round_completed_count: 1 }));
    await engine.upsertExtractRollupDay(row('meeting', dayAgo(3), { cost_usd: 0.5, eval_fail_count: 4, round_completed_count: 2 }));
    await engine.upsertExtractRollupDay({ ...row('meeting', dayAgo(3)), source_id: 'other', cost_usd: 0.125, halt_count: 1 });
    await engine.upsertExtractRollupDay(row('meeting', dayAgo(30), { cost_usd: 9, halt_count: 50 }));
    await engine.upsertExtractRollupDay(row('mail', dayAgo(1), { cost_usd: 7, halt_count: 6 }));
    const shape = (r: Awaited<ReturnType<BrainEngine['readExtractKindRollup7d']>>) => r && ({ ...r, last_updated_at: r.last_updated_at === null ? null : 'set' });
    const meeting = shape(await engine.readExtractKindRollup7d('meeting'));
    const mail = shape(await engine.readExtractKindRollup7d('mail'));
    const none = shape(await engine.readExtractKindRollup7d('nothing'));
    expect(meeting).toEqual({ cost_7d_usd: 0.875, eval_pass_count: '3', eval_fail_count: '4', halt_count: '3', round_completed_count: '3', last_updated_at: 'set' });
    expect(none).toEqual({ cost_7d_usd: null, eval_pass_count: null, eval_fail_count: null, halt_count: null, round_completed_count: null, last_updated_at: null });
    return { meeting, mail, none };
  });

  // The open rival of a fact's slot (trust/supersede-handlers.ts), served by the store's ontology reads.
  parityTest('the ontology rival is the newest open active row of the slot other than the excluded one, with its trust tier', {
    methods: ['insertFacts', 'readOntologyRival'],
  }, async (engine) => {
    const at = (iso: string) => new Date(iso);
    const slug = 'people/rival-example';
    const base = { source: 'fence', entity_slug: slug, source_markdown_slug: slug, dimension: 'role' };
    const inserted = await engine.insertFacts([
      { ...base, row_num: 1, fact: 'old role', value: 'a', valid_from: at('2026-01-01T00:00:00Z') },
      { ...base, row_num: 2, fact: 'new role', value: 'b', valid_from: at('2026-06-01T00:00:00Z') },
      { ...base, row_num: 3, fact: 'ended role', value: 'c', valid_from: at('2026-09-01T00:00:00Z'), valid_until: at('2026-10-01T00:00:00Z') },
      { ...base, row_num: 4, fact: 'conversation role', value: 'd', valid_from: at('2026-10-01T00:00:00Z'), source: 'cli:extract-conversation-facts:x' },
      { ...base, row_num: 5, fact: 'other slot', value: 'e', dimension: 'location', valid_from: at('2026-11-01T00:00:00Z') },
    ] as never, { source_id: 'default' });
    expect(inserted.ids.length).toBe(5);
    const [oldId, newId] = inserted.ids.map(Number);
    const view = (r: Awaited<ReturnType<BrainEngine['readOntologyRival']>>) => r && { sameAsNew: r.id === newId, same_as_old: r.id === oldId, trust_tier: r.trust_tier };
    const rival = view(await engine.readOntologyRival('default', 'people/rival-example', 'role', oldId!));
    const rivalOfNew = view(await engine.readOntologyRival('default', 'people/rival-example', 'role', newId!));
    const none = await engine.readOntologyRival('default', 'people/rival-example', 'nothing', 0);
    const otherSource = await engine.readOntologyRival('elsewhere', 'people/rival-example', 'role', 0);
    expect(rival?.sameAsNew).toBe(true);
    expect(rivalOfNew?.same_as_old).toBe(true);
    expect(none).toBeNull();
    expect(otherSource).toBeNull();
    return { rival, rivalOfNew, none, otherSource };
  });
});

// These members must be served by the Rust store: a typed refusal on any of them fails here and in the cases.
test('the Rust arm compares every case of this file, refusing none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/extract-bookkeeping.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 4, refused: 0, diverged: 0 });
});
