/**
 * Contract: fact-page reads preserve source, page liveness, trust and limit rules on every engine.
 * Regression: a missing Rust adapter refuses a read which SQL engines answer.
 * Existing coverage: quoted fact rows do not compare the live-page read itself.
 * Seam: real engines; typed page writes only. Case copied unchanged from the prepared fact slice.
 */
import { describe, expect } from 'bun:test';
import { createSource, parityArms, sorted } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
const SRC = 'default';
const page = (type: string, frontmatter: Record<string, unknown> = {}) => ({ type: type as 'person', title: 'Example', compiled_truth: 'Example body', timeline: '', frontmatter });
describe('readable fact pages', () => {
  parityTest('listReadablePageSlugs keeps the live pages the read scope admits in the asked source, at most the limit', {
    methods: ['listReadablePageSlugs', 'putPage', 'softDeletePage'],
  }, async (engine, backend) => {
    await createSource(engine, backend, 'other');
    await engine.putPage('people/a', page('person'));
    await engine.putPage('people/b', page('person'));
    await engine.putPage('people/gone', page('person'));
    await engine.putPage('people/held', page('person', { quarantine: { reason: 'test' } }));
    await engine.putPage('people/c', page('person'), { sourceId: 'other' });
    await engine.softDeletePage('people/gone');
    const asked = ['people/gone', 'people/held', 'people/c', 'people/b', 'people/a'];
    const answers = {
      all: sorted(await engine.listReadablePageSlugs(SRC, asked, {}, 10)),
      capped: (await engine.listReadablePageSlugs(SRC, asked, {}, 1)).length,
      scopeSourcesIgnored: sorted(await engine.listReadablePageSlugs(SRC, asked, { sourceId: 'other', sourceIds: ['other'] }, 10)),
      otherSource: await engine.listReadablePageSlugs('other', asked, {}, 10),
      floor: await engine.listReadablePageSlugs(SRC, ['people/a'], { minTrust: 'operator_curated' }, 10),
      none: await engine.listReadablePageSlugs(SRC, [], {}, 2),
    };
    expect(answers).toEqual({
      all: ['people/a', 'people/b'],
      capped: 1,
      scopeSourcesIgnored: ['people/a', 'people/b'],
      otherSource: ['people/c'],
      floor: [],
      none: [],
    });
    return answers;
  });
});
