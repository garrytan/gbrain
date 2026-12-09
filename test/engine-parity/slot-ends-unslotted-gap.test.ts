/**
 * BrainEngine parity — a slot that ends at a later unslotted transition (GST-5166), on every engine.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: the read-time slot ends (src/core/search/slot-ends.ts applySlotEnds and src/core/search/slot-history.ts
 *    slotWindows) end an employer stint at a later unslotted conversation fact that reports a job change (here one
 *    attributed to someone else), not at the next slotted value, and a trailing stint ends there too. Both callers read
 *    those facts through the typed member readUnslottedTransitionRows, which the Rust engine serves from its own store, so
 *    PGLite, Postgres and Rust answer the same ends. The member itself is pinned directly: which facts it reads (an
 *    assistant statement, a non-fact kind, a slotted row, a non-conversation source and a text with no transition cue stay
 *    out), the date floor, the per-entity limit, the entity set and the source scope.
 *  - Regression: GST-5166 first returned before every slot read on an engine without raw SQL, and then skipped the unslotted
 *    read there, so the Rust engine lost the end at a later unslotted transition (a slot ended at the next slotted value, or
 *    stayed open). A later change that skips the read again, or lets it refuse recall, changes the answer these cases assert.
 *  - Why existing coverage misses it: test/facts-bg1c-sota-gst5166.test.ts runs on PGLite only, and
 *    slot-ends-callers.test.ts has no unslotted transition.
 *  - Seam: applySlotEnds, slotWindows and readUnslottedTransitionRows over stored facts, on every arm.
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
async function seed(engine: BrainEngine, opts: { withOrgD?: boolean } = {}): Promise<{ idA: number; idD: number }> {
  await engine.putPage(ALICE, { type: 'person' as const, title: 'Alice Example', compiled_truth: 'Alice Example is a person.', timeline: '' });
  const said = (fact: string, day: string, slug: string, extra: Partial<NewFact>): NewFact & { row_num: number; source_markdown_slug: string } => ({
    fact, entity_slug: ALICE, kind: 'event', visibility: 'world', source: `${CONVERSATION_FACTS_SOURCE_PREFIX}:test`, embedding: null,
    valid_from: at(day), row_num: 1, source_markdown_slug: slug, ...extra,
  } as NewFact & { row_num: number; source_markdown_slug: string });
  const a = await engine.insertFacts([said(ORG_A, DAY_A, 'meetings/chat-a', { dimension: 'employer', value: 'Org A' } as Partial<NewFact>)], { source_id: 'default' });
  await engine.insertFacts([said(ORG_C, DAY_C, 'meetings/chat-c', { attributed_to: 'other' })], { source_id: 'default' });
  if (opts.withOrgD === false) return { idA: a.ids[0]!, idD: 0 };
  const d = await engine.insertFacts([said(ORG_D, DAY_D, 'meetings/chat-d', { dimension: 'employer', value: 'Org D' } as Partial<NewFact>)], { source_id: 'default' });
  return { idA: a.ids[0]!, idD: d.ids[0]! };
}

const SCOPE = { sourceIds: ['default'], worldOnly: false, excludePrivate: false };
const READ_SCOPE = { sourceIds: ['default'], excludePrivate: false };
const day = (d: Date | string | null | undefined) => d == null ? null : new Date(d).toISOString().slice(0, 10);

const shownRow = (id: number, fact: string, value: string, d: string) => ({
  id, source_id: 'default', entity_slug: ALICE, dimension: 'employer', value, value_hash: valueHash(value), valid_from: at(d),
  valid_until: null as Date | null, claim_metric: null, claim_period: null, fact, kind: 'event', source: `${CONVERSATION_FACTS_SOURCE_PREFIX}:test`, entity: true,
});

describe('engine parity: a slot that ends at a later unslotted transition (GST-5166)', () => {
  parityTest('the Org A stint ends at the unslotted Org C report, not at Org D, on every arm', {
    methods: ['putPage', 'insertFacts', 'listSlotRows', 'readUnslottedTransitionRows'],
  }, async engine => {
    const { idA, idD } = await seed(engine);
    const shown = [shownRow(idA, ORG_A, 'Org A', DAY_A), shownRow(idD, ORG_D, 'Org D', DAY_D)];
    const ended = await applySlotEnds(engine, SCOPE, shown, { activeOnly: false });
    const windows = await slotWindows(engine, SCOPE, READ_SCOPE, shown as never, null);
    const got = {
      applySlotEnds: { orgA: day(ended.find(r => r.id === idA)?.valid_until), orgD: day(ended.find(r => r.id === idD)?.valid_until) },
      slotWindows: { orgA: day(windows.get(idA)), orgD: day(windows.get(idD)) },
    };
    expect(got).toEqual({ applySlotEnds: { orgA: DAY_C, orgD: null }, slotWindows: { orgA: DAY_C, orgD: null } });
    return got;
  });

  parityTest('an Org A stint with only an unslotted Org C report after it ends at that report on every arm', {
    methods: ['putPage', 'insertFacts', 'listSlotRows', 'readUnslottedTransitionRows'],
  }, async engine => {
    const { idA } = await seed(engine, { withOrgD: false });
    const shown = [shownRow(idA, ORG_A, 'Org A', DAY_A)];
    const ended = await applySlotEnds(engine, SCOPE, shown, { activeOnly: false });
    const windows = await slotWindows(engine, SCOPE, READ_SCOPE, shown as never, null);
    const got = { applySlotEnds: day(ended.find(r => r.id === idA)?.valid_until), slotWindows: day(windows.get(idA)) };
    expect(got).toEqual({ applySlotEnds: DAY_C, slotWindows: DAY_C });
    return got;
  });

  parityTest('readUnslottedTransitionRows reads the unslotted conversation facts with a transition cue, by date floor, entity and limit', {
    methods: ['putPage', 'insertFacts', 'readUnslottedTransitionRows'],
  }, async engine => {
    await engine.putPage(ALICE, { type: 'person' as const, title: 'Alice Example', compiled_truth: 'Alice Example is a person.', timeline: '' });
    let n = 0;
    const put = async (fact: string, d: string, extra: Partial<NewFact> = {}): Promise<number> => {
      n += 1;
      const r = await engine.insertFacts([{
        fact, entity_slug: ALICE, kind: 'event', visibility: 'world', source: `${CONVERSATION_FACTS_SOURCE_PREFIX}:test`, embedding: null,
        valid_from: at(d), row_num: n, source_markdown_slug: `meetings/chat-${n}`, ...extra,
      } as NewFact & { row_num: number; source_markdown_slug: string }], { source_id: 'default' });
      return r.ids[0]!;
    };
    const early = await put('Alice Example started a new job at Org Z.', '2024-12-01');
    const first = await put('Alice Example moved to City A.', '2025-01-10');
    await put('Alice Example likes tea.', '2025-02-01');
    await put('Alice Example joined Org B.', '2025-03-01', { attributed_to: 'assistant' });
    await put('Alice Example changed teams.', '2025-03-15', { kind: 'preference' });
    await put('Alice Example relocated to City C.', '2025-04-01', { source: 'manual' });
    const promoted = await put('Alice Example was promoted.', '2025-05-01');
    const switched = await put('Alice Example SWITCHED employers.', '2025-06-01', { attributed_to: 'other' });
    await put('Alice Example works at Org A.', '2025-06-02', { dimension: 'employer', value: 'Org A' } as Partial<NewFact>);
    const bob = await put('Bob Example moved to City D.', '2025-02-10', { entity_slug: 'people/bob-example' });
    const pair = (entity_slug: string) => ({ source_id: 'default', entity_slug });
    const view = (rows: Array<{ id: number; entity_slug: string; valid_from: Date | string | null; source_markdown_slug: string | null; fact: string; attributed_to?: string | null; kind?: string | null }>) =>
      rows.map(r => ({ entity_slug: r.entity_slug, valid_from: day(r.valid_from), source_markdown_slug: r.source_markdown_slug, fact: r.fact, attributed_to: r.attributed_to ?? null, kind: r.kind ?? null }));
    const raw = {
      all: await engine.readUnslottedTransitionRows({ scope: SCOPE, entities: [pair(ALICE)] }),
      floor: await engine.readUnslottedTransitionRows({ scope: SCOPE, entities: [pair(ALICE)], minValidFrom: at('2025-01-10') }),
      newestPerEntity: await engine.readUnslottedTransitionRows({ scope: SCOPE, entities: [pair(ALICE), pair('people/bob-example'), pair(ALICE)], limit: 1 }),
    };
    // Fact ids are engine-local, so the rows are compared without them and the ids against this engine's own inserts.
    expect(raw.all.map(r => r.id)).toEqual([early, first, promoted, switched]);
    expect(raw.floor.map(r => r.id)).toEqual([promoted, switched]);
    expect(raw.newestPerEntity.map(r => r.id)).toEqual([bob, switched]);
    const got = {
      all: view(raw.all), floor: view(raw.floor), newestPerEntity: view(raw.newestPerEntity),
      none: await engine.readUnslottedTransitionRows({ scope: SCOPE, entities: [pair('people/nobody')] }),
      otherSource: await engine.readUnslottedTransitionRows({ scope: { ...SCOPE, sourceIds: ['other'] }, entities: [pair(ALICE)] }),
      noEntities: await engine.readUnslottedTransitionRows({ scope: SCOPE, entities: [] }),
    };
    expect(got.none).toEqual([]);
    expect(got.otherSource).toEqual([]);
    expect(got.noEntities).toEqual([]);
    return got;
  });
});
