/** Typed capture callers retain title/alias matching and slot-page policy on every engine. */
import { describe, expect } from 'bun:test';
import { entityNames, findCaptureDuplicate } from '../../src/core/facts/capture-dedup.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { parityArms, sorted } from './harness.ts';

const { parityTest } = parityArms(testBackends());
const SLUG = 'people/alice-example';

describe('engine parity: capture caller typed reads', () => {
  parityTest('capture reads live entity names and finds the same fingerprint candidate',
    { methods: ['putPage', 'insertFacts', 'listLivePageTitles', 'listPageAliasNames', 'listCaptureDuplicateCandidates'] },
    async (engine) => {
      await engine.putPage(SLUG, { type: 'person', title: 'Alice Example', compiled_truth: 'Alice.', timeline: '' });
      await engine.insertFacts([{ fact: 'Alice Example leads platform.', kind: 'fact', visibility: 'world',
        entity_slug: SLUG, source_markdown_slug: SLUG, row_num: 1, source: 'hook:writeback', source_session: 'capture-example' }],
      { source_id: 'default' });
      const names = await entityNames(engine, 'default', [SLUG, SLUG, 'people/missing-example']);
      expect(names.get(SLUG)).toContain('Alice Example');
      expect(names.has('people/missing-example')).toBe(false);
      const match = await findCaptureDuplicate({ engine, sourceId: 'default', lane: 'hook:writeback', sessionId: 'capture-example', anchor: null },
        { fact: 'Alice Example leads platform.', entitySlug: SLUG, visibility: 'world' });
      expect(match?.rule).toBe('same_entity');
      return { names: [...names], matched: match !== null, rule: match?.rule };
    });

  parityTest('slot page reads return only live requested pages and their world-readable policy',
    { methods: ['putPage', 'listLiveEntityPages'] }, async (engine) => {
      await engine.putPage(SLUG, { type: 'person', title: 'Alice Example', compiled_truth: 'Alice.', timeline: '' });
      const rows = await engine.listLiveEntityPages('default', [SLUG, 'people/missing-example']);
      expect(rows).toEqual([{ slug: SLUG, title: 'Alice Example', type: 'person', world_readable: true }]);
      expect(await engine.listLiveEntityPages('other-source', [SLUG])).toEqual([]);
      expect(await engine.listLiveEntityPages('default', [])).toEqual([]);
      return sorted(rows, row => row.slug);
    });
});
