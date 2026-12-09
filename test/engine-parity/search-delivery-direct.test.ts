/** Typed target probing and frozen evidence delivery produce the same visible rows on every engine. */
import { describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { probeTarget } from '../../src/core/search/explain-target.ts';
import { resolveFrozenHits } from '../../src/core/search/evidence-delivery.ts';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { chunk, installChunks } from './chunk-fixtures.ts';

const { parityTest } = parityArms(testBackends());
const page = (title: string, body: string) => ({ type: 'note', title, compiled_truth: body, timeline: '' });
/** Valid source IDs where PostgreSQL's en_US locale order differs from PGLite and Rust byte order. */
const PROBE_ORDER_IDS = ['a-10', 'a-2', 'a0', 'a10', 'a2'];
const POSTGRES_PROBE_ORDER_IDS = ['a0', 'a-10', 'a10', 'a-2', 'a2'];

async function seed(engine: BrainEngine, backend: 'pglite' | 'postgres' | 'rust') {
  await createSource(engine, backend, 'other');
  await engine.putPage('notes/target', page('Default target', 'default delivery body'));
  await installChunks(engine, 'notes/target', [chunk(0, 'default first'), chunk(1, 'default second')]);
  await engine.putPage('notes/target', page('Other target', 'other delivery body'), { sourceId: 'other' });
  await installChunks(engine, 'notes/target', [chunk(0, 'other first')], { sourceId: 'other' });
}

describe('engine parity: typed search delivery reads', () => {
  parityTest('probeTargetRows preserves readable database source order through explain-target',
    { methods: ['putPage', 'sealChunks', 'probeTargetRows'] }, async (engine, backend) => {
      await seed(engine, backend);
      expect((await engine.probeTargetRows('notes/target', {})).length).toBe(2);
      const all = await probeTarget(engine, 'notes/target', {});
      const other = await probeTarget(engine, 'notes/target', { sourceId: 'other' });
      expect(all.map(row => [row.source_id, row.chunks, row.embedded])).toEqual([['default', 2, 0], ['other', 1, 0]]);
      expect(other.map(row => row.source_id)).toEqual(['other']);
      return { all, other };
    });

  parityTest('probeTargetRows preserves each backend’s source collation through explain-target',
    { methods: ['putPage', 'probeTargetRows'] }, async (engine, backend) => {
      for (const sourceId of PROBE_ORDER_IDS) {
        await createSource(engine, backend, sourceId);
        await engine.putPage('notes/ordered-target', page(sourceId, 'ordered target body'), { sourceId });
      }
      const sourceIds = (await probeTarget(engine, 'notes/ordered-target', {})).map(row => row.source_id);
      expect(sourceIds).toEqual(backend === 'postgres' ? POSTGRES_PROBE_ORDER_IDS : PROBE_ORDER_IDS);
      // This is a named reorder inventory entry: PGLite/Rust return byte order while Postgres preserves its locale order.
      return [...sourceIds].sort();
    });

  parityTest('resolveFrozenHits preserves frozen hit order and marks missing chunks unresolved through evidence delivery',
    { methods: ['putPage', 'sealChunks', 'getChunks', 'resolveFrozenHits'] }, async (engine, backend) => {
      await seed(engine, backend);
      const [defaultChunk] = await engine.getChunks('notes/target');
      const [otherChunk] = await engine.getChunks('notes/target', { sourceId: 'other' });
      const direct = await engine.resolveFrozenHits([{ source_id: 'other', slug: 'notes/target', chunk_id: otherChunk!.id, ord: 0 }], {});
      expect(direct.map(row => [row.source_id, row.chunk_text])).toEqual([['other', 'other first']]);
      const output = await resolveFrozenHits(engine, [
        { source_id: 'other', slug: 'notes/target', chunk_id: otherChunk!.id, score: 4 },
        { source_id: 'default', slug: 'notes/target', chunk_id: defaultChunk!.id, score: 3 },
        { source_id: 'default', slug: 'notes/target', chunk_id: 2147483647, score: 2 },
      ], {});
      expect(output.rows.map(row => [row.source_id, row.chunk_text, row.score])).toEqual([
        ['other', 'other first', 4], ['default', 'default first', 3],
      ]);
      expect(output.unresolved).toEqual([2]);
      return { rows: output.rows.map(({ page_id: _pageId, chunk_id: _chunkId, ...row }) => row), unresolved: output.unresolved };
    });

  parityTest('resolveFrozenHits treats excludePrivate as a safe-chunk read without an explicit requireSafeChunks option',
    { methods: ['putPage', 'sealChunks', 'getChunks', 'upsertChunks', 'resolveFrozenHits'] }, async (engine, backend) => {
      await engine.putPage('notes/frozen-safe', page('Frozen safe', 'marmot frozen body'));
      await installChunks(engine, 'notes/frozen-safe', [chunk(0, 'marmot frozen chunk')]);
      const [frozen] = await engine.getChunks('notes/frozen-safe');
      // A changed chunk invalidates the safe stamp but remains readable outside a safe scope.
      await engine.upsertChunks('notes/frozen-safe', [chunk(0, 'marmot rewritten chunk')]);
      const hit = [{ source_id: 'default', slug: 'notes/frozen-safe', chunk_id: frozen!.id, ord: 0 }];
      const plain = await engine.resolveFrozenHits(hit, {});
      const served = await engine.resolveFrozenHits(hit, { excludePrivate: true });
      expect(plain.map(row => row.chunk_text)).toEqual(['marmot rewritten chunk']);
      expect(served).toEqual([]);
      return { plain: plain.map(row => row.chunk_text), served };
    });
});
