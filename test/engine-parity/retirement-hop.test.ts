/**
 * BrainEngine parity: a resolver follows one typed retirement hop at a time, preserving the source boundary,
 * retirement marker, trimmed redirect and missing/deleted behavior on every engine.
 */
import { describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { followRetirement } from '../../src/core/entities/resolve.ts';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

async function seed(engine: BrainEngine, backend: Parameters<typeof createSource>[1]): Promise<void> {
  await createSource(engine, backend, 'other');
  const page = (title: string, frontmatter: Record<string, unknown> = {}) =>
    ({ type: 'person', title, compiled_truth: `${title} body.`, frontmatter }) as Parameters<BrainEngine['putPage']>[1];
  await engine.putPage('people/old-example', page('Old Example', { merged_into: '  people/middle-example  ' }));
  await engine.putPage('people/middle-example', page('Middle Example', { superseded_by: '[[people/final-example|Final Example]]' }));
  await engine.putPage('people/final-example', page('Final Example'));
  await engine.putPage('people/no-target', page('No Target', { canonical: false }));
  await engine.putPage('people/deleted-example', page('Deleted Example'));
  await engine.putPage('people/old-example', page('Other Old Example'), { sourceId: 'other' });
  await engine.softDeletePage('people/deleted-example');
}

describe('engine parity: retirement-hop entity resolution', () => {
  parityTest('readRetirementHop returns the source-scoped row and followRetirement follows its trimmed redirects',
    { methods: ['readRetirementHop'] }, async (engine, backend) => {
      await seed(engine, backend);
      const result = {
        old: await engine.readRetirementHop('default', 'people/old-example', 'none'),
        middle: await engine.readRetirementHop('default', 'people/middle-example', 'none'),
        final: await engine.readRetirementHop('default', 'people/final-example', 'none'),
        noTarget: await engine.readRetirementHop('default', 'people/no-target', 'none'),
        deleted: await engine.readRetirementHop('default', 'people/deleted-example', 'none'),
        other: await engine.readRetirementHop('other', 'people/old-example', 'none'),
        missing: await engine.readRetirementHop('default', 'people/missing-example', 'none'),
        followed: await followRetirement(engine, 'default', 'people/old-example'),
        noTargetFollowed: await followRetirement(engine, 'default', 'people/no-target'),
      };
      expect(result.old).toEqual({ slug: 'people/old-example', type: 'person', retired: true, target: 'people/middle-example' });
      expect(result.middle).toEqual({ slug: 'people/middle-example', type: 'person', retired: true, target: '[[people/final-example|Final Example]]' });
      expect(result.final).toEqual({ slug: 'people/final-example', type: 'person', retired: false, target: null });
      expect(result.noTarget).toEqual({ slug: 'people/no-target', type: 'person', retired: true, target: null });
      expect(result.deleted).toBeNull();
      expect(result.other).toEqual({ slug: 'people/old-example', type: 'person', retired: false, target: null });
      expect(result.missing).toBeNull();
      expect(result.followed).toEqual({ slug: 'people/final-example', type: 'person' });
      expect(result.noTargetFollowed).toBeNull();
      return result;
    });
});
