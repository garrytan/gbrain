/**
 * C1 carry parity: the saved facts a remote caller's `search` / `query` report (search/saved-facts-match.ts
 * matchingSavedFacts) are world-only (worldOnlyFacts): world facts, widened only by the caller's private-facts grant
 * (engine-sql/facts-trust.ts matchSavedFacts: `f.visibility = 'world' OR grantedPrivateFactSql('f')`).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a remote caller whose grant names none of the queried sources reads the world facts and never a private
 *    one, on every arm, the same rows in the same order. A caller whose grant names a queried source also reads that
 *    source's open private facts on the SQL engines; the Rust engine refuses that read by name (the store has no grant
 *    rule for this scan), never answering it world-only.
 *  - Regression: the Rust member refused every world-only match, so a remote caller's saved-facts block was always
 *    empty on a Rust brain.
 *  - Why existing coverage misses it: test/engine-parity/c1-carry-saved-facts.test.ts reads as the local CLI
 *    (worldOnly false).
 *  - Seam: none. Real engines, the typed member and the caller.
 */
import { expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { createSource, parityArms, rustArmTally } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { rustArmRequested } from './rust-arm.ts';
import { RETRACTION } from '../../src/core/search/retraction-cues.ts';
import { matchingSavedFacts } from '../../src/core/search/saved-facts-match.ts';
import { privateFactSources, withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { remoteCallerAccess } from '../../src/core/access/caller.ts';
import { grantedPrivateFactSql } from '../../src/core/access/member-facts.ts';

const { parityTest } = parityArms(testBackends());
const PAGE = 'notes/velkor-depot';
const WORLD = 'Velkor depot ships 40 crates weekly.';
const SECRET = 'Velkor depot ships 90 crates for the quiet buyer.';
const CUE = String.raw`\m(correction|${RETRACTION})\M`;
const match = (worldOnly: boolean) => ({ sources: ['default'], terms: ['velkor', 'depot', 'crates'], pats: [null, null, null],
  cue: CUE, supersede: false, excludePrivate: true, worldOnly });

/** In both sources: an open page holding one world fact and one private fact that match the same words. */
async function seed(engine: BrainEngine, backend: Parameters<typeof createSource>[1]): Promise<void> {
  await createSource(engine, backend, 'other');
  for (const sourceId of ['default', 'other']) {
    await engine.putPage(PAGE, { type: 'note', title: 'Velkor depot', compiled_truth: 'Depot notes.', timeline: '', frontmatter: {} }, { sourceId });
    await engine.insertFacts([
      { fact: WORLD, visibility: 'world', source: 'fixture', source_markdown_slug: PAGE, row_num: 1 },
      { fact: SECRET, visibility: 'private', source: 'fixture', source_markdown_slug: PAGE, row_num: 2 },
    ] as never, { source_id: sourceId });
  }
}

/** A remote stdio caller with no member, holding a private-facts grant for `grant`. */
async function caller(engine: BrainEngine, grant: string[]) {
  return { ...(await remoteCallerAccess(engine, undefined, [], 'stdio')), privateFactSources: grant };
}

/** The facts grantedPrivateFactSql admits in the queried source for the current caller (SQL engines only). */
const grantAdmits = (engine: BrainEngine) => engine.executeRaw<{ fact: string }>(
  `SELECT f.fact FROM facts f WHERE f.source_id = 'default' AND ${grantedPrivateFactSql('f')} ORDER BY f.id`);

const facts = (rows: Array<{ fact: string }>) => rows.map(r => r.fact);

parityTest('a remote world-only match reads world facts only for a caller with no grant on the queried sources', {
  methods: ['insertFacts', 'matchSavedFacts'],
}, async (engine, backend) => {
  await seed(engine, backend);
  // The private fact matches the words: a read that is not world-only returns it.
  expect(facts(await engine.matchSavedFacts({ ...match(false), excludePrivate: false })).sort()).toEqual([SECRET, WORLD].sort());
  const answers: Record<string, string[]> = {};
  for (const [name, grant] of [['no grant', []], ['a grant for another source only', ['other']]] as const) {
    answers[name] = await withCallerAccess(await caller(engine, [...grant]), async () => {
      expect([...privateFactSources()]).toEqual([...grant]);
      // The SQL rule the Rust member mirrors: this grant admits no fact of the queried source.
      if (backend !== 'rust') expect(await grantAdmits(engine)).toEqual([]);
      return facts(await engine.matchSavedFacts(match(true)));
    });
  }
  expect(answers).toEqual({ 'no grant': [WORLD], 'a grant for another source only': [WORLD] });
  return answers;
});

parityTest('a remote caller\'s saved-facts block holds the world fact and never the private one', {
  // The SQL engines run the caller's own SQL text here; the Rust engine runs matchSavedFacts (a refusal there is
  // caught by the caller and leaves the block empty, which fails the equality below).
  methods: ['insertFacts'],
}, async (engine, backend) => {
  await seed(engine, backend);
  const ctx = { engine, remote: true, sourceId: 'default', emitResponseMeta: () => {} } as unknown as OperationContext;
  const out = await withCallerAccess(await caller(engine, []), () => matchingSavedFacts(ctx, {}, 'Velkor depot crates'));
  expect(facts(out.facts)).toEqual([WORLD]);
  return facts(out.facts);
});

parityTest('a grant naming a queried source widens the match on SQL and is refused by name on Rust', {
  methods: ['insertFacts', 'matchSavedFacts'],
}, async (engine, backend) => {
  await seed(engine, backend);
  const read = async () => withCallerAccess(await caller(engine, ['default']), async () => {
    if (backend !== 'rust') expect(facts(await grantAdmits(engine))).toEqual([SECRET]);
    return facts(await engine.matchSavedFacts(match(true)));
  });
  if (backend !== 'rust') {
    expect((await read()).sort()).toEqual([SECRET, WORLD].sort());
    return [];
  }
  // A store that starts serving this without the grant rule would answer world-only: fail loudly instead.
  try { await read(); } catch (error) {
    expect({ code: (error as { code?: string }).code, names: /matchSavedFacts/.test(String((error as Error).message)), why: /grant/.test(String((error as Error).message)) })
      .toEqual({ code: 'engine_capability_missing', names: true, why: true });
    throw error;
  }
  throw new Error('Rust must refuse a world-only match that a private-facts grant widens');
});

test('the Rust arm compares the world-only cases and refuses only the grant-widened one', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-carry-saved-facts-world-only.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 2, refused: 1, diverged: 0 });
});
