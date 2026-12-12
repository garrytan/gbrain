/**
 * BrainEngine parity: the facts arm's read-time slot windows (src/core/search/slot-history.ts slotWindows) end a shown
 * slotted fact the same way on every engine arm, reading the slot across every key of its entity.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a shown slotted fact (an employer) ends at the start of the next distinct value of the same entity and
 *    dimension, and the slot is read across the entity's keys: a fact saved under the bare basename `alice-example`
 *    before the page `people/alice-example` existed belongs to the same slot, unless another name-key page claims that
 *    basename. The last value stays open.
 *  - Regression: the Rust engine answered no windows at all, because slotWindows returned early on an engine without raw
 *    SQL (`if (lacksRawSql(engine)) return new Map();`), and the entity keys it reads (mentions/siblings.ts
 *    factEntitySlugs) ran raw SQL. A fact a later value had ended read as current in the facts arm.
 *  - Why existing coverage misses it: test/engine-parity/slot-ends.test.ts covers applySlotEnds, not slotWindows, and
 *    the slot-history tests run on PGLite only.
 *  - Seam: listFactsByEntity returns no slot columns, so the test adds each fact's dimension and value as the facts
 *    arm's pool rows carry them. Real engines otherwise; slotWindows reads the slot rows itself.
 *
 * A typed engine_capability_missing refusal never counts as a pass: the case returns it as the value, so an arm that
 * stops differs from the reference.
 */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { slotWindows } from '../../src/core/search/slot-history.ts';
import type { FactCandidate } from '../../src/core/search/fact-relevance.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';

const arms = parityArms(testBackends());
const parityTest: typeof arms.parityTest = (name, opts, scenario) => arms.parityTest(name, opts, async (engine, ...rest) => {
  try { return await scenario(engine, ...rest); } finally { await disposePersistenceConsumer(engine); }
});

const SOURCE = 'cli:extract-conversation-facts';
const PAGE = 'people/alice-example';
const BARE = 'alice-example';
const ORG_A = 'Alice Example works at Org A.';
const ORG_B = 'Alice Example started a new job at Org B.';
const ORG_D = 'Alice Example started a new job at Org D.';
const OWNER = { sourceId: 'default', worldOnly: false, excludePrivate: false };
const READ = { sourceId: 'default', excludePrivate: false };

/** The page title slugs to `alice-q-example`, a key no fact uses, so only the bare basename joins the two keys. */
async function seed(engine: BrainEngine): Promise<void> {
  await engine.putPage(PAGE, { type: 'person', title: 'Alice Q Example', compiled_truth: 'Alice Q Example is a person.', timeline: '' });
  const rows = [
    { fact: ORG_A, entity: BARE, day: '2025-06-06', value: 'Org A' },
    { fact: ORG_B, entity: PAGE, day: '2025-12-30', value: 'Org B' },
    { fact: ORG_D, entity: PAGE, day: '2026-06-15', value: 'Org D' },
  ];
  for (const [i, r] of rows.entries()) {
    await engine.insertFacts([{
      fact: r.fact, entity_slug: r.entity, source: SOURCE, kind: 'event', visibility: 'world', valid_from: new Date(`${r.day}T10:00:00Z`),
      dimension: 'employer', value: r.value, attributed_to: 'user', row_num: i + 1, source_markdown_slug: `conversations/${r.day}/chat`,
    }], { source_id: 'default' });
  }
}

/** listFactsByEntity returns no slot columns; the facts arm's pool rows carry them, so the test adds them as the pool would. */
const SLOT_VALUE = new Map([[ORG_A, 'Org A'], [ORG_B, 'Org B'], [ORG_D, 'Org D']]);
const day = (d: Date): string => d.toISOString().slice(0, 10);

/** The windows slotWindows gives the stored facts of both keys: each fact text with its end day, or `open`. */
async function windows(engine: BrainEngine): Promise<string[] | { refused: string }> {
  const stored = [
    ...await engine.listFactsByEntity('default', BARE, { activeOnly: false }),
    ...await engine.listFactsByEntity('default', PAGE, { activeOnly: false }),
  ].map(f => ({ ...f, dimension: 'employer', value_hash: SLOT_VALUE.get(f.fact) })) as unknown as FactCandidate[];
  expect(stored.map(f => f.fact).sort()).toEqual([ORG_A, ORG_B, ORG_D].sort());
  try {
    const ends = await slotWindows(engine, OWNER, READ, stored, null);
    return stored.map(f => `${f.fact} -> ${ends.has(Number(f.id)) ? day(ends.get(Number(f.id))!) : 'open'}`).sort();
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (code === 'engine_capability_missing') return { refused: `${String(code)}: ${(error as Error).message}` };
    throw error;
  }
}

parityTest('slot windows end a shown slotted fact at the next value, read across the bare-basename key of its page', {
  methods: ['putPage', 'insertFacts', 'listFactsByEntity', 'listSlotRows', 'getPage', 'findExactSlug', 'listReadablePageSlugs'],
}, async engine => {
  await seed(engine);
  const out = await windows(engine);
  expect(out).toEqual([
    `${ORG_A} -> 2025-12-30`,
    `${ORG_B} -> 2026-06-15`,
    `${ORG_D} -> open`,
  ].sort());
  return out;
});

parityTest('slot windows leave the bare-basename fact apart when another name-key page claims that basename', {
  methods: ['putPage', 'insertFacts', 'listFactsByEntity', 'listSlotRows', 'getPage', 'findExactSlug', 'listReadablePageSlugs'],
}, async engine => {
  await seed(engine);
  await engine.putPage('companies/alice-example', { type: 'company', title: 'Alice Example Inc', compiled_truth: 'A company.', timeline: '' });
  const out = await windows(engine);
  // Two live pages hold the basename, so `alice-example` is no key of the person page: Org A is a slot of its own.
  expect(out).toEqual([
    `${ORG_A} -> open`,
    `${ORG_B} -> 2026-06-15`,
    `${ORG_D} -> open`,
  ].sort());
  return out;
});
