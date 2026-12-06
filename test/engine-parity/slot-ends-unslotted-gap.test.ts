/**
 * BrainEngine parity — a slot that ends at a later unslotted transition (GST-5166), a known gap on the Rust engine.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on PGLite and Postgres the read-time slot ends (src/core/search/slot-ends.ts applySlotEnds and
 *    src/core/search/slot-history.ts slotWindows) end an employer stint at a later unslotted conversation fact that
 *    reports a job change (here one attributed to someone else), not at the next slotted value. The Rust engine has no
 *    raw SQL and no typed member for that read yet (fact-relevance.ts readUnslottedTransitionRows), so both callers skip
 *    it there by a typed capability check and keep the ends from the typed listSlotRows member: the stint still ends,
 *    but only at the next slotted value. That is the known gap this case pins; it closes in part 8 before the opt-in
 *    swap, when the row for this case in test/rust-expected-divergence/facts.tsv comes out and the Rust branch below
 *    flips to the PGLite answer.
 *  - Regression: GST-5166 first returned before every slot read on an engine without raw SQL, so the Rust engine lost
 *    every slot end without a sign; a later change could also let the raw read run on Rust and refuse recall outright.
 *    Both would change the Rust answer this case asserts.
 *  - Why existing coverage misses it: test/facts-bg1c-sota-gst5166.test.ts runs on PGLite only, and
 *    slot-ends-callers.test.ts has no unslotted transition.
 *  - Seam: applySlotEnds and slotWindows over stored facts, on every arm; no src change.
 */
import { describe, expect } from 'bun:test';
import type { BrainEngine, NewFact } from '../../src/core/engine.ts';
import { valueHash } from '../../src/core/chronicle/ontology.ts';
import { CONVERSATION_FACTS_SOURCE_PREFIX } from '../../src/core/facts/audit-sources.ts';
import { applySlotEnds } from '../../src/core/search/slot-ends.ts';
import { slotWindows } from '../../src/core/search/slot-history.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const ALICE = 'people/alice-example';
const ORG_A = 'Alice Example works at Org A.';
const ORG_C = 'User heard in office chatter on 2026-03-30 that Alice Example started a new job at Org C.';
const ORG_D = 'Alice Example started a new job at Org D.';
const DAY_A = '2025-06-06';
const DAY_C = '2026-03-30';
const DAY_D = '2026-06-15';
const at = (day: string) => new Date(`${day}T10:00:00Z`);

/** Org A (slotted employer), then an unslotted report of a move to Org C (attributed to someone else), then Org D (slotted). */
async function seed(engine: BrainEngine): Promise<{ idA: number; idD: number }> {
  await engine.putPage(ALICE, { type: 'person' as const, title: 'Alice Example', compiled_truth: 'Alice Example is a person.', timeline: '' });
  const said = (fact: string, day: string, slug: string, extra: Partial<NewFact>): NewFact & { row_num: number; source_markdown_slug: string } => ({
    fact, entity_slug: ALICE, kind: 'event', visibility: 'world', source: `${CONVERSATION_FACTS_SOURCE_PREFIX}:test`, embedding: null,
    valid_from: at(day), row_num: 1, source_markdown_slug: slug, ...extra,
  } as NewFact & { row_num: number; source_markdown_slug: string });
  const a = await engine.insertFacts([said(ORG_A, DAY_A, 'meetings/chat-a', { dimension: 'employer', value: 'Org A' } as Partial<NewFact>)], { source_id: 'default' });
  await engine.insertFacts([said(ORG_C, DAY_C, 'meetings/chat-c', { attributed_to: 'other' })], { source_id: 'default' });
  const d = await engine.insertFacts([said(ORG_D, DAY_D, 'meetings/chat-d', { dimension: 'employer', value: 'Org D' } as Partial<NewFact>)], { source_id: 'default' });
  return { idA: a.ids[0]!, idD: d.ids[0]! };
}

const SCOPE = { sourceIds: ['default'], worldOnly: false, excludePrivate: false };
const READ_SCOPE = { sourceIds: ['default'], excludePrivate: false };
const day = (d: Date | string | null | undefined) => d == null ? null : new Date(d).toISOString().slice(0, 10);

describe('engine parity: a slot that ends at a later unslotted transition (GST-5166)', () => {
  parityTest('the Org A stint ends at the unslotted Org C report on PGLite and Postgres, at Org D on Rust (known gap)', {
    methods: ['putPage', 'insertFacts', 'listSlotRows'],
  }, async (engine, backend) => {
    const { idA, idD } = await seed(engine);
    const row = (id: number, fact: string, value: string, d: string) => ({
      id, source_id: 'default', entity_slug: ALICE, dimension: 'employer', value, value_hash: valueHash(value), valid_from: at(d),
      valid_until: null as Date | null, claim_metric: null, claim_period: null, fact, kind: 'event', source: `${CONVERSATION_FACTS_SOURCE_PREFIX}:test`, entity: true,
    });
    const shown = [row(idA, ORG_A, 'Org A', DAY_A), row(idD, ORG_D, 'Org D', DAY_D)];
    const ended = await applySlotEnds(engine, SCOPE, shown, { activeOnly: false });
    const windows = await slotWindows(engine, SCOPE, READ_SCOPE, shown as never, null);
    const got = {
      applySlotEnds: { orgA: day(ended.find(r => r.id === idA)?.valid_until), orgD: day(ended.find(r => r.id === idD)?.valid_until) },
      slotWindows: { orgA: day(windows.get(idA)), orgD: day(windows.get(idD)) },
    };
    // Known gap (GST-5166 on Rust): flip this branch to the PGLite answer, and remove the row in
    // test/rust-expected-divergence/facts.tsv, when the Rust member for readUnslottedTransitionRows lands (part 8).
    const endA = backend === 'rust' ? DAY_D : DAY_C;
    expect(got).toEqual({ applySlotEnds: { orgA: endA, orgD: null }, slotWindows: { orgA: endA, orgD: null } });
    return got;
  });
});
