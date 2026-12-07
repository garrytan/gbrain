/**
 * The query facts arm keeps its matched facts when the read that names a fact's entity page fails for a reason that is not a refusal
 * (src/core/search/facts-arm.ts `readableEntityPages`).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: when `readAdmittedPageRefs` fails with a transient error (a statement timeout, SQLSTATE 57014), `applyFactsArm` and
 *    `applyFactsBlock` still return the matched fact rows, each without `page_slug`; when it is refused (engine_capability_missing)
 *    both reject with the refusal, as test/query-facts-arm-refusal.test.ts pins for `query`.
 *  - Regression: the part 7 change dropped the `.catch` around the page read to let refusals through, and with it the fallback: any
 *    failure threw into the arm's outer catch, which returned the pages alone, so one slow page read hid every matched fact.
 *  - Why existing coverage misses it: the refusal test injects only a refusal, and no test makes the page read fail for another reason.
 *  - Seam: the failure is injected at the typed member the arm calls (readAdmittedPageRefs), never at statement text.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { drainProjections } from '../src/core/page-state/projections.ts';
import { capabilityMissing } from '../src/core/rust-engine/errors.ts';
import { applyFactsArm, applyFactsBlock } from '../src/core/search/facts-arm.ts';
import type { SearchResult } from '../src/core/types.ts';

const PAGE = 'notes/harbor-example';
const QUERY = 'harbor ledger planning notes';
const MARK = 'cnryfallbackfactzz';
let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await importFromContent(engine, PAGE, `---\ntitle: Harbor\ntype: note\n---\nHarbor ledger page body.\n`, { sourceId: 'default', noEmbed: true } as never);
  const out = await dispatchToolCall(engine, 'remember', { fact: `Harbor ledger planning notes ${MARK}`, provenance: 'fixture', entity: PAGE, visibility: 'world' }, { remote: false, sourceId: 'default' });
  if (out.isError) throw new Error(out.content.map(c => c.text).join(' '));
  await drainProjections(engine);
}, 120_000);
afterAll(async () => { await engine.disconnect(); });

/** `base` with `readAdmittedPageRefs` failing as `fail` says. */
function failing(base: BrainEngine, fail: () => Error): BrainEngine {
  return new Proxy(base, {
    get(target, key, receiver) {
      if (key === 'readAdmittedPageRefs') return async () => { throw fail(); };
      const value = Reflect.get(target, key, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
const timeout = () => Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
const refusal = () => capabilityMissing('pages', 'readAdmittedPageRefs');

type Row = SearchResult & { page_slug?: string };
const opts = { sourceId: 'default', remote: false, rowCap: async () => 20, tokenBudget: 4000 };
const arm = (e: BrainEngine) => applyFactsArm(e, QUERY, [], opts) as Promise<Row[]>;
const block = (e: BrainEngine) => applyFactsBlock(e, QUERY, [], { ...opts, budget: 4000 }) as Promise<Row[]>;
const matched = (rows: Row[]) => rows.filter(r => r.result_type === 'fact' && JSON.stringify(r).includes(MARK));

describe('the facts arm and a failed entity page read', () => {
  test('the page read works: the matched fact names its page (control)', async () => {
    for (const read of [arm, block]) {
      const rows = matched(await read(engine));
      expect(rows.length).toBe(1);
      expect(rows[0]!.page_slug).toBe(PAGE);
    }
  });

  test('a transient failure of the page read keeps the matched facts, without page_slug', async () => {
    for (const read of [arm, block]) {
      const rows = matched(await read(failing(engine, timeout)));
      expect(rows.length).toBe(1);
      expect(rows[0]!.page_slug).toBeUndefined();
    }
  });

  test('a refusal of the page read still propagates, from both arms', async () => {
    for (const read of [arm, block]) {
      await expect(read(failing(engine, refusal))).rejects.toThrow(/engine_capability_missing|readAdmittedPageRefs/);
    }
  });
});
