/** Contract: source reads preserve absent-state sentinels and source-scoped checkout and embedding state. */
import { expect } from 'bun:test';
import { parityArms, createSource } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
parityTest('unembedded summaries count populated embedding holds only in the selected source', {
  methods: ['readUnembeddedPageSummary', 'holdPageEmbedding'],
}, async (engine, backend) => {
  await createSource(engine, backend, 'other-holds');
  for (const sourceId of ['default', 'other-holds']) {
    await engine.putPage('notes/held', { type: 'note', title: 'Held', compiled_truth: 'populated', timeline: '' }, { sourceId });
    const page = (await engine.getPage('notes/held', { sourceId }))!;
    await engine.sealChunks('notes/held', [{ chunk_index: 0, chunk_text: 'populated', chunk_source: 'compiled_truth' }], { sourceId });
    await engine.holdPageEmbedding(Number(page.id), 'call_import');
  }
  const summary = await engine.readUnembeddedPageSummary('default', 'embedding');
  expect(typeof summary.pages).toBe('number');
  expect(typeof summary.held).toBe('number');
  expect(summary.held).toBe(1);
  expect(Number((await engine.readUnembeddedPageSummary('missing', 'embedding')).held)).toBe(0);
  return { held: Number(summary.held) };
});
parityTest('host-specific checkout reads refuse rather than ignore a requested host', {
  methods: ['readSourceCheckoutRoot'],
  declines: [{ member: 'readSourceCheckoutRoot', option: 'host-specific checkout bindings are not served' }],
}, async (engine, backend) => {
  await createSource(engine, backend, 'host-source', {}, '/fixture/source');
  if (backend === 'rust') {
    try { await engine.readSourceCheckoutRoot('host-source', '11111111-1111-4111-8111-111111111111'); }
    catch (error) { expect(error).toMatchObject({ code: 'engine_capability_missing' }); throw error; }
    throw new Error('Rust must refuse a host-specific checkout read');
  } else {
    expect((await engine.readSourceCheckoutRoot('host-source', '11111111-1111-4111-8111-111111111111'))?.root)
      .toBe('/fixture/source');
  }
  return true;
});
parityTest('embedding summaries refuse unsupported columns rather than scan the default', {
  methods: ['readUnembeddedPageSummary'],
  declines: [{ member: 'readUnembeddedPageSummary', option: 'column embedding_image' }],
}, async (engine, backend) => {
  await engine.putPage('notes/column', { type: 'note', title: 'Column', compiled_truth: 'populated' });
  if (backend === 'rust') {
    try { await engine.readUnembeddedPageSummary('default', 'embedding_image'); }
    catch (error) { expect(error).toMatchObject({ code: 'engine_capability_missing' }); throw error; }
    throw new Error('Rust must refuse an unsupported embedding column');
  } else {
    expect(Number((await engine.readUnembeddedPageSummary('default', 'embedding_image')).pages)).toBe(0);
  }
  return true;
});
parityTest('watermarks and checkout roots preserve missing source sentinels and configured source paths', {
  methods: ['readWriteWatermarkRow', 'readSourceCheckoutRoot'],
}, async (engine, backend) => {
  expect(await engine.readWriteWatermarkRow('missing')).toEqual({ last_commit: null, last_sync_at: null,
    pending_min: null, pending_count: 0, pending_since: null, newest_sequence: null });
  expect(await engine.readSourceCheckoutRoot('missing', null)).toBeNull();
  await createSource(engine, backend, 'fixture-watermark', {}, '/fixture/source');
  const row = await engine.readSourceCheckoutRoot('fixture-watermark', null);
  expect(row!.root).toBe('/fixture/source');
  expect(typeof row!.incarnation).toBe('string');
  const live = await engine.readWriteWatermarkRow('fixture-watermark');
  expect(Number(live.pending_count)).toBe(0);
  return { root: row!.root, last: live.last_commit, pending: Number(live.pending_count), newest: live.newest_sequence };
});
parityTest('missing embedding summaries preserve empty sources without touching another source', {
  methods: ['readUnembeddedPageSummary'],
}, async engine => {
  const missing = await engine.readUnembeddedPageSummary('missing', 'embedding');
  const present = await engine.readUnembeddedPageSummary('default', 'embedding');
  expect(Number(missing.pages)).toBe(0); expect(missing.oldest).toBeNull(); expect(Number(missing.held)).toBe(0);
  expect(Number(present.pages)).toBe(0); expect(present.oldest).toBeNull(); expect(Number(present.held)).toBe(0);
  return { pages: Number(present.pages), oldest: present.oldest, held: Number(present.held) };
});
