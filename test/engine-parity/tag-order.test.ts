/**
 * BrainEngine parity: the order `getTags` lists a page's tags in.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: `getTags` lists tags in the reference engine's order. PGLite orders text by its UTF-8 bytes
 *    (`ORDER BY tag`), so U+FF21 (fullwidth A) comes before U+1F600 (a grinning face), and the Rust engine
 *    lists them the same way. Postgres orders by the database collation (en_US differs from byte order), so
 *    its listing is checked as a set and the byte-order arms are checked as a list.
 *  - Regression: the Rust adapter re-sorted the native list with JavaScript `sort()`, which compares UTF-16
 *    code units: the grinning face (a surrogate pair, D83D) sorts before U+FF21, the reverse of UTF-8 bytes.
 *  - Why existing coverage misses it: every earlier tag case uses ASCII tags or compares the set of tags, where
 *    UTF-8 and UTF-16 order agree or the order is dropped.
 *  - Seam: none. Real engines, typed methods only.
 */
import { describe, expect } from 'bun:test';
import { testBackends } from '../helpers/test-backends.ts';
import { parityArms } from './harness.ts';

const { parityTest } = parityArms(testBackends());

const FULLWIDTH_A = String.fromCharCode(0xff21);
const GRINNING_FACE = String.fromCodePoint(0x1f600);
const INSERTED = [GRINNING_FACE, 'plain', FULLWIDTH_A, 'Zed', 'zed'];
const byUtf8 = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));

describe('engine parity: tag order', () => {
  parityTest(
    'getTags lists U+FF21 before U+1F600 (UTF-8 byte order) on PGLite and Rust',
    { methods: ['putPage', 'addTag', 'getTags'] },
    async (engine, backend) => {
      await engine.putPage('notes/tag-order', { type: 'note', title: 'Tag order', compiled_truth: 'body', timeline: '' });
      for (const tag of INSERTED) await engine.addTag('notes/tag-order', tag);
      const tags = await engine.getTags('notes/tag-order');
      const bytes = [...INSERTED].sort(byUtf8);
      // Postgres lists by the database collation, so only its set is pinned; PGLite and Rust list in byte order.
      if (backend === 'postgres') expect([...tags].sort(byUtf8)).toEqual(bytes);
      else expect(tags).toEqual(bytes);
      return bytes;
    },
  );
});
