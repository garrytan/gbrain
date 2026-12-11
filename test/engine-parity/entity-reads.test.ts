/**
 * BrainEngine parity — the extraction lag counts the links_extraction_lag doctor check made through executeRaw
 * (`readExtractionLagCounts`, engine-sql/entity-reads.ts). The donor file's other cases (mention pass, identity siblings,
 * retirement hop, entity cards, ignored privacy labels; cut 6.1) are not on master and are not ported here.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: the lag counts of a source (pages never extracted, stale, attendance-blocked, held) return the same
 *    observable result on every engine arm.
 *  - Regression: an engine that counts a deleted or quarantined page, or does not serve the read, changes what
 *    `gbrain doctor` and `extract --stale` report.
 *  - Why existing coverage misses it: the statement ran through `executeRaw`, which the parity cases cannot call (D18).
 *  - Seam: none. Typed methods only (no executeRaw: D18).
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { createSource, parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

async function seed(engine: BrainEngine, backend: Parameters<typeof createSource>[1]): Promise<void> {
  await createSource(engine, backend, 'other');
  const page = (type: string, title: string, frontmatter: Record<string, unknown> = {}) =>
    ({ type, title, compiled_truth: `${title} body.`, frontmatter }) as Parameters<BrainEngine['putPage']>[1];
  const pages: Array<[string, Parameters<BrainEngine['putPage']>[1], string?]> = [
    ['people/alice-example', page('person', 'Alice', { identity: 'alice-1' })],
    ['people/alice-founder', page('person', 'Founder: alice', { identity: { b: 1, a: [true] } })],
    ['people/alice-q', page('person', 'Alice', { quarantine: true })],
    ['people/alice-sis', page('person', 'Alicesis')],
    ['companies/alice', page('company', 'Alice')],
    ['people/old', page('person', 'Old', { status: 'Redirect' })],
    ['people/merged', page('person', 'Merged', { merged_into: 'people/alice-example' })],
    ['people/blank', page('person', 'Blank', { merged_into: '  ', canonical: true })],
    ['people/not-canonical', page('person', 'Not canonical', { canonical: 'No' })],
    ['people/aliases', page('person', 'Aliases', { status: 'aliases' })],
    ['people/gone', page('person', 'Gone')],
    ['notes/label', page('note', 'Label', { access: 'team-only' })],
    ['notes/label-2', page('note', 'Label two', { confidentiality: 'board' })],
    ['notes/readers', page('note', 'Readers', { access: 'team-only', readable_by: ['alice-example'] })],
    ['notes/visible', page('note', 'Visible', { access: 'team-only', visibility: 'public' })],
    ['notes/plain', page('note', 'Plain')],
    ['people/alice-example', page('person', 'Alice'), 'other'],
  ];
  for (const [slug, input, sourceId] of pages) await engine.putPage(slug, input, { sourceId: sourceId ?? 'default' });
  await engine.softDeletePage('people/gone', { sourceId: 'default' });
}
describe("engine parity: extraction lag counts", () => {

  parityTest('readExtractionLagCounts returns one row of counts for the source',
    { methods: ['readExtractionLagCounts'] }, async (engine, backend) => {
      await seed(engine, backend);
      const row = await engine.readExtractionLagCounts({ sourceId: 'default', versionTs: '2000-01-01T00:00:00Z', attendance: true, held: true });
      expect(row).toBeDefined();
      return Object.fromEntries(Object.entries(row ?? {}).map(([k, v]) => [k, v === null ? null : Number(v)]));
    });
});

// These members must be served by the Rust store: a typed refusal on any of them fails here and in the cases.
test('the Rust arm compares every case of this file, refusing none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/entity-reads.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 1, refused: 0, diverged: 0 });
});
