/** Contract: remember preparation reads the stored page tier, while fenced fact appends derive a monotonic next row number from the page's live fact coordinates. */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());

parityTest('stored page tiers distinguish a missing page and the persisted tier while fence rows report their largest coordinate', {
  methods: ['readStoredPageTier', 'maxFenceRowNum', 'putPage', 'insertFacts'],
  timeout: 60000,
}, async (engine) => {
  const source = 'default';
  const slug = 'notes/remember-fence';
  const missingTier = await engine.readStoredPageTier(source, slug);
  const empty = await engine.maxFenceRowNum(source, slug);
  await engine.putPage(slug, { type: 'note', title: 'Remember fence', compiled_truth: 'stored body', timeline: '' });
  const storedTier = await engine.readStoredPageTier(source, slug);
  await engine.insertFacts([
    { fact: 'First remembered fact', row_num: 2, source: 'fixture', source_markdown_slug: slug, entity_slug: slug, visibility: 'private' },
    { fact: 'Second remembered fact', row_num: 7, source: 'fixture', source_markdown_slug: slug, entity_slug: slug, visibility: 'private' },
  ], { source_id: source });
  const max = await engine.maxFenceRowNum(source, slug);
  const other = await engine.maxFenceRowNum(source, 'notes/other');
  const answers = { missingTier, empty, storedTier, max, other };
  expect(answers).toEqual({ missingTier: null, empty: 0, storedTier: 'unknown', max: 7, other: 0 });
  return answers;
});
