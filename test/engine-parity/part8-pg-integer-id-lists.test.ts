/**
 * Engine parity: an id list of 900,000 entries reaches each id-list member on every arm.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: `listFactProvenance`, `listFactRowsByIds`, `listPageDateFields` and `listPagesBySlugsOrIds` bind their
 *    ids as one `int[]` / `bigint[]` parameter, so the SQL arms read any length. Each answer names the seeded page or
 *    fact whose id the list holds, and nothing else.
 *  - Regression: the Rust adapters checked the ids with `checkPgIntegers(type, ...ids)`. JavaScriptCore spreads at most
 *    about 640,000 call arguments (less on a deep stack), so 900,000 ids threw `RangeError: Maximum call stack size
 *    exceeded` before the store read anything. The adapters now check the list with a loop.
 *  - Size: 900,000 stays under napi's budget of 1,000,000 JSON values for one argument conversion; a list of a million
 *    ids meets that separate input limit (the VALCOUNT family) instead of the spread.
 *  - Why existing coverage misses it: the other cases pass a handful of ids.
 *  - Seam: none. The real members over seeded rows.
 */
import { describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { parityArms } from './harness.ts';

const { parityTest } = parityArms(testBackends());

const IDS = 900_000;

describe('engine parity: id lists of 900,000 entries', () => {
  parityTest('the id-list members read a list of 900,000 ids and answer the seeded rows it names',
    { methods: ['putPage', 'insertFacts', 'listFactProvenance', 'listFactRowsByIds', 'listPageDateFields', 'listPagesBySlugsOrIds'] },
    async (engine: BrainEngine) => {
      await engine.putPage('notes/id-list-example', { type: 'note', title: 'Id list example', compiled_truth: 'body', timeline: '', frontmatter: {} });
      await engine.insertFacts([{ fact: 'an id-list fact', entity_slug: null, source: 'test:id-lists', kind: 'fact', visibility: 'world', attributed_to: 'user', row_num: 1, source_markdown_slug: 'notes/id-list-example' }],
        { source_id: 'default' });
      const ids = Array.from({ length: IDS }, (_, i) => i + 1);
      const result = {
        provenance: (await engine.listFactProvenance('default', ids)).map(r => r.source),
        facts: (await engine.listFactRowsByIds(['default'], ids)).map(r => (r as { fact?: unknown }).fact),
        dates: (await engine.listPageDateFields(ids)).map(r => r.slug),
        pages: (await engine.listPagesBySlugsOrIds('default', [], ids)).map(r => (r as { slug?: unknown }).slug),
      };
      expect(result).toEqual({
        provenance: ['test:id-lists'],
        facts: ['an id-list fact'],
        dates: ['notes/id-list-example'],
        pages: ['notes/id-list-example'],
      });
      return result;
    });
});
