/** Current relink carry policy must survive the typed storage boundary. */
import { describe, expect } from 'bun:test';
import { inheritRelinkedEntities } from '../../src/core/facts/conversation-relink-carry.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { parityArms } from './harness.ts';

const { parityTest } = parityArms(testBackends());
const ENTITY = 'people/alice-example';
const PAGE = 'conversations/relink-example';
const CLAIM = 'Leads platform.';

describe('engine parity: relink carry active scope', () => {
  parityTest('retired active rows transfer relinks but retained active rows do not',
    { methods: ['putPage', 'insertFacts', 'listClearedRelinkedFacts'] }, async (engine) => {
      await engine.putPage(ENTITY, { type: 'person', title: 'Alice Example', compiled_truth: 'Alice.', timeline: '' });
      await engine.putPage(PAGE, { type: 'conversation', title: 'Example', compiled_truth: 'Conversation.', timeline: '' });
      await engine.insertFacts([{ fact: CLAIM, kind: 'fact', visibility: 'world', entity_slug: ENTITY,
        source_markdown_slug: PAGE, row_num: 1, source: 'cli:extract-conversation-facts',
        context: 'entity relinked from mention' }], { source_id: 'default' });
      const rows: Array<{ fact: string; entity_slug: string | null; context: string | null }> = [{ fact: CLAIM, entity_slug: null, context: null }];
      const all = await inheritRelinkedEntities(engine, 'default', PAGE, rows, { activeScope: { kind: 'all' } });
      const none = await inheritRelinkedEntities(engine, 'default', PAGE, rows, { activeScope: { kind: 'none' } });
      const outsideLiveWindows = await inheritRelinkedEntities(engine, 'default', PAGE, rows,
        { activeScope: { kind: 'windows', replace: [], live: [] } });
      const retained = await inheritRelinkedEntities(engine, 'default', PAGE, rows,
        { activeScope: { kind: 'windows', replace: [], live: null } });
      expect(all[0]?.entity_slug).toBe(ENTITY);
      expect(none).toEqual(rows);
      expect(outsideLiveWindows).toEqual(all);
      expect(retained).toEqual(rows);
      expect(await engine.listClearedRelinkedFacts('default', PAGE, { candidates: [], activeScope: { kind: 'all' } })).toEqual([]);
      return { all, none, outsideLiveWindows, retained };
    });
});
