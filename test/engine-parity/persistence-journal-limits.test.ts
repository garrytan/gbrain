/**
 * BrainEngine parity — `readJournalLimitRows`, whose last row is the size of the largest segmented page.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every engine arm (PGLite always; Postgres with DATABASE_URL; Rust with GBRAIN_TEST_RUST_ARM=1)
 *    `readJournalLimitRows` ends with the `body_bytes` of the largest segmented page (key null, value null with none).
 *  - Regression: an engine that never reports the segmented size answers null where the other engines answer the page size.
 *  - Why existing coverage misses it: this member was not covered by any parity case (coverage.tsv listed it with 0).
 *  - Seam: none. Real engines, typed methods only (no executeRaw: D18); segmented pages come from the shared page-body fixtures.
 */
import { describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { publishSegmentedPage, segmentText } from '../helpers/page-body-fixtures.ts';

const { parityTest } = parityArms(testBackends());

/** The journal limit rows without the last row, and the last row (the largest segmented page, key null). */
async function limits(engine: BrainEngine) {
  const rows = await engine.readJournalLimitRows();
  return { config: rows.filter(row => row.key !== null), last: rows.filter(row => row.key === null) };
}


describe('engine parity: journal limit rows', () => {
  parityTest(
    'readJournalLimitRows ends with the body_bytes of the largest segmented page, after the config rows',
    { methods: ['readJournalLimitRows', 'setConfig', 'createSegmentedPageShell'] },
    async (engine) => {
      await engine.setConfig('persistence.limits.principal_outstanding', '7');
      const empty = await limits(engine);
      expect(empty.last).toEqual([{ key: null, value: null }]);
      await publishSegmentedPage(engine, 'notes/small-segmented', [segmentText('# Small\nsmall segmented page\n')]);
      const one = await limits(engine);
      await publishSegmentedPage(engine, 'notes/big-segmented', [segmentText('# Big\nfirst segment of the larger page\n'), segmentText('## More\nsecond segment of the larger page\n')]);
      const two = await limits(engine);
      const bytes = (text: string) => new TextEncoder().encode(text).byteLength;
      const small = bytes('# Small\nsmall segmented page\n');
      const big = bytes('# Big\nfirst segment of the larger page\n') + bytes('## More\nsecond segment of the larger page\n');
      expect(one.last).toEqual([{ key: null, value: String(small) }]);
      expect(two.last).toEqual([{ key: null, value: String(big) }]);
      expect(two.config).toEqual(empty.config);
      expect(empty.config).toEqual([{ key: 'persistence.limits.principal_outstanding', value: '7' }]);
      return { empty, one, two };
    },
  );
});
