/**
 * Writes content.ts into a brain folder with a published release's own engine. Run once per release (README.md):
 *
 *   bun test/fixtures/old-rust-brains/make.ts <checkout of the release tag> <its published .node addon> <brain.rust folder>
 */
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { bodyColumns, flipInput, manifestRow, pageMeta, segmentText, stagingInput } from '../../helpers/page-body-fixtures.ts';
import { FILE, INGEST, JOB, LINK_CONTEXT, LOOP, PAGES, RAW_DATA, SEGMENTED, TAKE, TEXT, TIMELINE } from './content.ts';

const [release, addonPath, folder] = process.argv.slice(2).map(p => resolve(p));
if (!release || !addonPath || !folder) throw new Error('usage: make.ts <release checkout> <addon.node> <brain.rust folder>');
const { loadRustAddon } = await import(join(release, 'src/core/rust-engine/addon-loader.ts'));
const { openRustEngine } = await import(join(release, 'src/core/rust-engine.ts'));
const engine = openRustEngine({ addon: await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: addonPath } }), databasePath: folder });
await engine.connect({ engine: 'pglite', database_path: folder });
const store = engine.openStore('make').brain;
const here = { sourceId: 'default' }, alice = 'people/alice-example';

await store.upsertSource({ id: 'second', name: 'Second', local_path: '/tmp/second', config: { federated: false } });
await store.upsertSource({ id: 'secretbox', name: 'Box', local_path: '/tmp/secretbox', config: { owner_only: true } });
for (const { folder: _, source, slug, ...page } of PAGES) await engine.putPage(slug, page, { sourceId: source });
await engine.softDeletePage('notes/gone', here);
await engine.putPage('notes/purged', { type: 'note', title: 'Purged', compiled_truth: 'Owner text that was purged', timeline: '' }, { sourceId: 'secretbox' });
const synthesized = (from: string, to: string): Promise<void> => engine.addLink(from, to, 'synth', 'synthesized_from', 'concept-provenance', undefined, undefined, { fromSourceId: 'default', toSourceId: 'secretbox' });
await synthesized('concepts/derived', 'notes/secret');
await synthesized('concepts/marked', 'notes/purged');
await engine.deletePage('notes/purged', { sourceId: 'secretbox' });
await engine.addLink('notes/beta', alice, LINK_CONTEXT, 'mentions', 'manual', undefined, undefined, { fromSourceId: 'default', toSourceId: 'default' });
await engine.addTag('notes/beta', 'kept-tag', here);
await engine.addTimelineEntry(alice, TIMELINE, here);
await engine.putRawData(alice, 'crm', RAW_DATA, here);
await engine.logIngest(INGEST);
await engine.setConfig('notes.custom', TEXT);
await engine.setPageAliases(alice, 'default', ['ally']);
await engine.createVersion('notes/beta', here);

const fact = (text: string, visibility: string, source_id = 'default'): Promise<{ id: number }> =>
  engine.insertFact({ fact: text, entity_slug: source_id === 'default' ? alice : null, source: 'test', embedding: null, visibility, context: TEXT }, { source_id });
await fact('Alice prefers coffee', 'private');
await engine.expireFact((await fact('Alice lives in Oslo', 'world')).id);
await fact('Owner-only fact', 'private', 'secretbox');
const aliceId = (await engine.getPage(alice, here)).id;
await engine.addTakesBatch([{ ...TAKE, page_id: aliceId }]);
await engine.upsertFile({ ...FILE, page_id: aliceId });

await engine.upsertOpenLoop(LOOP);
await engine.upsertOpenLoop({ ...LOOP, dedupKey: 'd2', summary: 'Closed loop' });
const closed = (await engine.listOpenLoops({})).find((loop: { summary: string }) => loop.summary === 'Closed loop');
await engine.closeOpenLoop('default', Number(closed.id), 'done', 'owner note here');
await store.addLoopSuppression('default', 'sender', 'muted@example.com', 'noise');
await store.admitJob({ maxSpawnDepth: 5, insert: { ...JOB, submission_authority: { version: 1, kind: 'application' } } });

/** The segmented page: three segments, then a second generation that replaces the middle one. v0.60.773.0 has no transactions, so it cannot write one. */
if (process.argv[5] !== '--no-segments') {
  const { id: pageId } = await engine.createSegmentedPageShell(SEGMENTED.slug, pageMeta(SEGMENTED.title), here);
  const publish = async (generation: number, parts: Array<{ region: 'truth' | 'timeline'; text: string; occurrenceId: number; isNew: boolean }>, closeOccurrences: number[]): Promise<void> => {
    const staging = stagingInput({ slug: SEGMENTED.slug, pageId, mode: generation === 1 ? 'create' : 'replace' }), texts = parts.map(p => segmentText(p.text));
    let byteStart = 0;
    const rows = parts.map((p, seq) => { const row = manifestRow({ pageId, occurrenceId: p.occurrenceId, genFrom: generation, seq, text: texts[seq]!, byteStart, stagingId: staging.id, region: p.region }); byteStart += row.byteLen; return row; });
    const truth_bytes = rows.filter(r => r.region === 'truth').reduce((n, r) => n + r.byteLen, 0);
    await engine.transaction(async (tx: typeof engine) => {
      await tx.openBodyStaging(staging);
      await tx.stageSegmentTexts('default', texts);
      await tx.stageManifestRows(rows.filter((_, i) => parts[i]!.isNew));
    });
    await engine.transaction(async (tx: typeof engine) => {
      await tx.flipBodyGeneration(flipInput(pageId, generation - 1, staging.id, texts, { closeOccurrences, body: bodyColumns(texts, { truth_bytes }), meta: pageMeta(SEGMENTED.title) }));
      await tx.setBodyStagingState(staging.id, 'committed');
    });
  };
  const [first, old, timeline, replacement] = await engine.allocateBodyOccurrenceIds(4) as number[];
  const part = (region: 'truth' | 'timeline', text: string, occurrenceId: number, isNew: boolean) => ({ region, text, occurrenceId, isNew });
  await publish(1, [part('truth', SEGMENTED.truth[0]!, first!, true), part('truth', SEGMENTED.replaced, old!, true), part('timeline', SEGMENTED.timeline, timeline!, true)], []);
  await publish(2, [part('truth', SEGMENTED.truth[0]!, first!, false), part('truth', SEGMENTED.truth[1]!, replacement!, true), part('timeline', SEGMENTED.timeline, timeline!, true)], [old!, timeline!]);
}
await engine.disconnect();
console.log(createHash('sha256').update(await Bun.file(join(folder, 'records.redb')).bytes()).digest('hex'));
process.exit(0);
