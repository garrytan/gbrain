/** Normal Rust returns a held facade: exercising its child, not allocation, proves the exact boundary. */
import { expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { OperationError } from '../../src/core/ops/contract.ts';
import { parityArms, resetArm } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
// Additive execution registration: Rust CI discovers this parity file with the real addon required.
// Keep the existing public add/remove regression assertions intact, including their earlier raw_sql boundary.
import '../rust-engine-managed-link-writes.test.ts';

const { parityTest, arms } = parityArms(testBackends());
async function seed(engine: BrainEngine) {
  for (const slug of ['from', 'to']) {
    await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `${slug} body`, timeline: '' });
  }
  await engine.addLink('from', 'to', 'populated', 'works_at', 'manual');
  const from = (await engine.getPage('from'))!;
  return { pageId: from.id, sourceId: 'default', to: 'to', managedSources: ['markdown', 'frontmatter'],
    linkType: 'works_at', linkSource: 'manual' };
}

parityTest('S1 manualLinkStore child counts a populated edge on SQL; Rust names managed_persistence',
  { methods: ['manualLinkStore'] }, async engine => {
    const rel = await seed(engine);
    const store = await engine.manualLinkStore();
    const count = await store.countRelationship(rel);
    expect(count).toBe(1);
    return count;
  });

test('S1 exact Rust facade refusal writes nothing; SQL has positive and filtered counts', async () => {
  for (const arm of arms()) {
    await resetArm(arm);
    const engine = arm.engine;
    const rel = await seed(engine);
    const links = await engine.getLinks('from');
    expect(links).toHaveLength(1);
    const pages = await Promise.all(['from', 'to'].map(slug => engine.getPage(slug)));
    const facade = await engine.manualLinkStore();
    const outcome = await facade.countRelationship(rel).then(
      value => ({ kind: 'returned' as const, value }),
      (error: unknown) => ({ kind: 'threw' as const, error }),
    );
    if (arm.backend === 'rust') {
      expect(engine.capabilities.has('managed_persistence')).toBe(false);
      expect(outcome.kind).toBe('threw');
      if (outcome.kind !== 'threw') throw new Error(`Rust returned ${outcome.value} instead of refusing`);
      expect(outcome.error).toBeInstanceOf(OperationError);
      expect(outcome.error).toMatchObject({ code: 'engine_capability_missing', reason: 'managed_persistence',
        detail: 'member=countRelationship capability=managed_persistence outcome=none written=nothing' });
    } else {
      expect(outcome).toEqual({ kind: 'returned', value: 1 });
      expect(await facade.countRelationship({ ...rel, linkType: 'absent' })).toBe(0);
      expect(await facade.countRelationship({ ...rel, sourceId: 'absent' })).toBe(0);
    }
    expect(await engine.getLinks('from')).toEqual(links);
    expect(await Promise.all(['from', 'to'].map(slug => engine.getPage(slug)))).toEqual(pages);
  }
}, 60_000);
