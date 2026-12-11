/**
 * BrainEngine parity: the read-time slot-close rule (src/core/search/slot-ends.ts applySlotEnds) ends a slotted fact the
 * same way on every engine arm (GST-3170, GST-5166).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a slotted conversation fact (an employer, a location) is closed at the start of the next distinct value of the
 *    same entity and dimension, and also at an unslotted job-change fact (no dimension, even one reported by someone else,
 *    attributed_to 'other') that falls between the two; the last value stays open. The `recall` op shows the closed fact
 *    with that valid_until, and an active-only read drops it. A private unslotted transition does not close a stint for a
 *    remote reader (worldOnly, excludePrivate) and still closes it for the owner. The cases mirror
 *    garrytan/gbrain-evals PR 792 (slot-close-at-unslotted-transition): Org A 2025-06-06, Org B 2025-12-30, an unslotted
 *    change to Org C on 2026-03-30, Org D 2026-06-15.
 *  - Regression: the Rust engine answered the stored row, still open, because applySlotEnds returned early on an engine
 *    without raw SQL (`if (lacksRawSql(engine)) return rows;`), so a fact a later value had ended read as current.
 *  - Why existing coverage misses it: test/facts-bg1c-sota-gst5166.test.ts and test/facts-temporal-history-gst4534.test.ts
 *    run on PGLite only, and no parity case reads a closed slot.
 *  - Seam: none. Real engines; the facts are written through insertFacts and read through the registry `recall` op and the
 *    reader itself.
 *
 * A typed engine_capability_missing refusal never counts as a pass in the direct reader cases: they catch it and return it as
 * the value, so an arm that stops instead of serving differs from the reference (and the harness fails a case that caught a
 * refusal). The `recall` op cases are served by PGLite and Postgres; the Rust engine still stops that op earlier, at
 * resolveEntitySlug (executeRaw) and listFactsSince (option eligibility), neither of which is a slot-ends read, so there the
 * direct reader cases are what prove the rule is applied.
 */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { operationsByName, type OperationContext } from '../../src/core/operations.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { applySlotEnds } from '../../src/core/search/slot-ends.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';

const arms = parityArms(testBackends());
const parityTest: typeof arms.parityTest = (name, opts, scenario) => arms.parityTest(name, opts, async (engine, ...rest) => {
  try { return await scenario(engine, ...rest); } finally { await disposePersistenceConsumer(engine); }
});

const SOURCE = 'cli:extract-conversation-facts';
const ENTITY = 'people/alice-example';
const ORG_A = 'Alice Example works at Org A.';
const ORG_B = "User's cousin reported that Alice Example started a new job at Org B.";
const ORG_C = 'User heard in office chatter on 2026-03-30 that Alice Example started a new job at Org C.';
const ORG_D = 'Alice Example started a new job at Org D.';

type Seed = { fact: string; day: string; value: string | null; visibility?: 'world' | 'private'; attributed_to?: 'user' | 'other' };
const SEEDS: Record<'A' | 'B' | 'C' | 'D', Seed> = {
  A: { fact: ORG_A, day: '2025-06-06', value: 'Org A' },
  B: { fact: ORG_B, day: '2025-12-30', value: 'Org B', attributed_to: 'other' },
  C: { fact: ORG_C, day: '2026-03-30', value: null, attributed_to: 'other' },
  D: { fact: ORG_D, day: '2026-06-15', value: 'Org D' },
};

async function seed(engine: BrainEngine, which: ReadonlyArray<keyof typeof SEEDS>, override: Partial<Record<keyof typeof SEEDS, Partial<Seed>>> = {}): Promise<void> {
  for (const [rowNum, key] of which.entries()) {
    const s = { ...SEEDS[key], ...override[key] };
    await engine.insertFacts([{
      fact: s.fact, entity_slug: ENTITY, source: SOURCE, kind: 'event', visibility: s.visibility ?? 'world',
      valid_from: new Date(`${s.day}T10:00:00Z`), dimension: s.value ? 'employer' : null, value: s.value, attributed_to: s.attributed_to ?? 'user',
      row_num: rowNum + 1, source_markdown_slug: `conversations/${s.day}/chat`,
    }], { source_id: 'default' });
  }
}

function ctx(engine: BrainEngine): OperationContext {
  return {
    engine, config: { engine: engine.kind, embedding_disabled: true } as never, remote: false, sourceId: 'default',
    dryRun: false, logger: { info() {}, warn() {}, error() {} },
  } as OperationContext;
}

const day = (d: Date | string | null | undefined): string => (d == null ? 'open' : new Date(d).toISOString().slice(0, 10));

/** A typed refusal becomes the value, so a refusal can never read as the reference answer. */
async function refusalAsValue<T>(read: () => Promise<T>): Promise<T | { refused: string }> {
  try {
    return await read();
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (code === 'engine_capability_missing') return { refused: String(code) };
    throw error;
  }
}

/** The recall op's facts of the entity: fact text with its closing day, newest first as the op returns them. */
async function recalled(engine: BrainEngine, includeExpired: boolean): Promise<Array<{ fact: string; valid_until: string }>> {
  const out = await operationsByName.recall!.handler(ctx(engine), { entity: ENTITY, include_expired: includeExpired } as never) as { facts: Array<{ fact: string; valid_until: Date | string | null }> };
  return out.facts.map(f => ({ fact: f.fact, valid_until: day(f.valid_until) }));
}

/** The stored rows of the entity run through the reader, as the facts readers do: fact text with its closing day. */
async function ended(engine: BrainEngine, scope: { worldOnly: boolean; excludePrivate: boolean }, activeOnly: boolean): Promise<Array<{ fact: string; valid_until: string }> | { refused: string }> {
  const stored = await engine.listFactsByEntity('default', ENTITY, { activeOnly: false });
  return refusalAsValue(async () => {
    const out = await applySlotEnds(engine, { sourceId: 'default', ...scope }, stored, { activeOnly });
    return out.map(r => ({ fact: r.fact, valid_until: day(r.valid_until) })).sort((a, b) => a.fact.localeCompare(b.fact));
  });
}
const OWNER = { worldOnly: false, excludePrivate: false };
const REMOTE = { worldOnly: true, excludePrivate: true };
const byFact = (rows: Array<{ fact: string; valid_until: string }>) => [...rows].sort((a, b) => a.fact.localeCompare(b.fact));

// The recall op (src/core/ops/facts.ts) is a real caller of applySlotEnds.
parityTest('recall shows a slotted fact closed at the next distinct slotted value', { methods: ['insertFacts', 'listSlotRows', 'readUnslottedTransitionRows'] }, async engine => {
  await seed(engine, ['A', 'B', 'D']);
  const rows = await recalled(engine, true);
  expect(rows).toEqual([
    { fact: ORG_D, valid_until: 'open' },
    { fact: ORG_B, valid_until: '2026-06-15' },
    { fact: ORG_A, valid_until: '2025-12-30' },
  ]);
  return rows;
});

parityTest('recall closes a slotted stint at an unslotted job change reported by someone else', { methods: ['insertFacts', 'listSlotRows', 'readUnslottedTransitionRows'] }, async engine => {
  await seed(engine, ['A', 'B', 'C', 'D']);
  const rows = await recalled(engine, true);
  expect(rows).toEqual([
    { fact: ORG_D, valid_until: 'open' },
    { fact: ORG_C, valid_until: 'open' },
    { fact: ORG_B, valid_until: '2026-03-30' },
    { fact: ORG_A, valid_until: '2025-12-30' },
  ]);
  return rows;
});

parityTest('an active-only recall drops the stints a later value or an unslotted change already ended', { methods: ['insertFacts', 'listSlotRows', 'readUnslottedTransitionRows'] }, async engine => {
  await seed(engine, ['A', 'B', 'C', 'D']);
  const rows = await recalled(engine, false);
  expect(rows).toEqual([{ fact: ORG_D, valid_until: 'open' }, { fact: ORG_C, valid_until: 'open' }]);
  return rows;
});

// The reader itself, on rows read through the typed fact list, so the Rust engine is held to the same answers.
parityTest('the slot reader closes a slotted fact at the next distinct slotted value', { methods: ['insertFacts', 'listFactsByEntity', 'listSlotRows', 'readUnslottedTransitionRows'] }, async engine => {
  await seed(engine, ['A', 'B', 'D']);
  const rows = await ended(engine, OWNER, false);
  expect(rows).toEqual(byFact([
    { fact: ORG_A, valid_until: '2025-12-30' }, { fact: ORG_B, valid_until: '2026-06-15' }, { fact: ORG_D, valid_until: 'open' },
  ]));
  return rows;
});

parityTest('the slot reader closes a slotted stint at an unslotted job change reported by someone else', { methods: ['insertFacts', 'listFactsByEntity', 'listSlotRows', 'readUnslottedTransitionRows'] }, async engine => {
  await seed(engine, ['A', 'B', 'C', 'D']);
  const rows = await ended(engine, OWNER, false);
  expect(rows).toEqual(byFact([
    { fact: ORG_A, valid_until: '2025-12-30' }, { fact: ORG_B, valid_until: '2026-03-30' }, { fact: ORG_C, valid_until: 'open' }, { fact: ORG_D, valid_until: 'open' },
  ]));
  return rows;
});

parityTest('an active-only slot reader drops the stints that were already ended', { methods: ['insertFacts', 'listFactsByEntity', 'listSlotRows', 'readUnslottedTransitionRows'] }, async engine => {
  await seed(engine, ['A', 'B', 'C', 'D']);
  const rows = await ended(engine, OWNER, true);
  expect(rows).toEqual(byFact([{ fact: ORG_C, valid_until: 'open' }, { fact: ORG_D, valid_until: 'open' }]));
  return rows;
});

parityTest('a private unslotted change still closes a stint for the owner', { methods: ['insertFacts', 'listFactsByEntity', 'listSlotRows', 'readUnslottedTransitionRows'] }, async engine => {
  await seed(engine, ['A', 'B', 'C', 'D'], { C: { visibility: 'private' } });
  const rows = await ended(engine, OWNER, false);
  expect(rows).toEqual(byFact([
    { fact: ORG_A, valid_until: '2025-12-30' }, { fact: ORG_B, valid_until: '2026-03-30' }, { fact: ORG_C, valid_until: 'open' }, { fact: ORG_D, valid_until: 'open' },
  ]));
  return rows;
});

// The Rust store does not answer a world-only pool yet (store-members/pool-pairs.ts poolArgs): there the read stops on the typed
// refusal, so applySlotEnds raises it and this case ends on it, counted as a refusal and not as a pass.
parityTest('a private unslotted change does not close a stint for a remote reader', { methods: ['insertFacts', 'listFactsByEntity', 'listSlotRows'] }, async engine => {
  await seed(engine, ['A', 'B', 'C', 'D'], { C: { visibility: 'private' } });
  const stored = await engine.listFactsByEntity('default', ENTITY, { activeOnly: false });
  const out = await applySlotEnds(engine, { sourceId: 'default', ...REMOTE }, stored, { activeOnly: false });
  const rows = out.map(r => ({ fact: r.fact, valid_until: day(r.valid_until) })).sort((a, b) => a.fact.localeCompare(b.fact));
  expect(rows.find(r => r.fact === ORG_B)?.valid_until).toBe('2026-06-15');
  return rows;
});
