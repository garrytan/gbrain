import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { installPageEmbeddings, installPageProjection, preparePageProjection, readProjectionSnapshot, rebuildPendingPageProjections } from '../src/core/page-state/projections.ts';

let engine: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 120_000);
afterAll(async () => { await engine.disconnect(); });

test('renaming a note rebuilds its projection without rewriting an unchanged embedded passage', async () => {
  const sourceId = 'default';
  const slug = 'notes/summary';
  const renamed = 'archive/summary';
  const note = { type: 'note', title: 'Summary', compiled_truth: 'Record the final tally.', timeline: 'The review is complete.' };
  await engine.putPage(slug, note, { sourceId });
  await rebuildPendingPageProjections(engine, 10);
  const snapshot = (await readProjectionSnapshot(engine, slug, sourceId))!;
  expect(snapshot.chunks.map(chunk => chunk.chunk_source)).toEqual(['compiled_truth', 'timeline']);
  const embedding = new Float32Array(snapshot.embeddingColumn.dimensions).fill(0.5);
  const seeds = snapshot.chunks.map(({ chunk_index, chunk_text, chunk_source }) => ({ chunk_index, chunk_text, chunk_source, embedding }));
  expect((await installPageEmbeddings(engine, snapshot, seeds)).complete).toBe(true);
  await engine.executeRaw('UPDATE content_chunks SET token_count=6 WHERE page_id=$1', [snapshot.snapshot.page.id]);

  const rows = () => engine.executeRaw(
    'SELECT ctid::text, chunk_text, token_count, embedding IS NOT NULL AS embedded FROM content_chunks WHERE page_id=$1 ORDER BY chunk_index',
    [snapshot.snapshot.page.id],
  );
  const before = await rows();
  expect(before.map(row => [row.embedded, row.token_count])).toEqual([[true, 6], [true, 6]]);
  expect(await engine.updateSlug(slug, renamed, { sourceId })).toBe(1);
  const rebuild = () => rebuildPendingPageProjections(engine, 10, { pages: { sourceId, slugs: [renamed] } });
  expect((await rebuild()).rebuilt).toBe(1);
  expect(await rows()).toEqual(before);

  const renamedSnapshot = (await readProjectionSnapshot(engine, renamed, sourceId))!;
  const { chunks } = await preparePageProjection(renamedSnapshot);
  await installPageProjection(engine, renamedSnapshot, [{ ...chunks[0], doc_comment: 'Reviewed tally' }, chunks[1]],
    { seal: true, preserveEmbeddings: true });
  const stored = await engine.getChunks(renamed, { sourceId });
  expect(stored[0]).toMatchObject({ chunk_text: chunks[0].chunk_text, doc_comment: 'Reviewed tally' });
  expect((await rows())[1]).toEqual(before[1]);

  await engine.putPage(renamed, { ...note, compiled_truth: 'Record the revised tally.' }, { sourceId });
  expect((await rebuild()).rebuilt).toBe(1);
  const after = await rows();
  expect(after).toHaveLength(2);
  expect(after[0]).toMatchObject({ embedded: false, chunk_text: 'Record the revised tally.' });
  expect(after[1]).toEqual(before[1]);
});
