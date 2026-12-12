import { test } from 'bun:test';
import { PGLiteEngine } from '/var/tmp/ra/wt-textfix/src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from '/var/tmp/ra/wt-textfix/test/helpers/persistence-postgres.ts';
import { chunk, seedPage } from '/var/tmp/ra/wt-textfix/test/engine-parity/chunk-fixtures.ts';
import { basisEmbedding, createSource } from '/var/tmp/ra/wt-textfix/test/engine-parity/harness.ts';

const OFFS: Array<[string, number]> = [['1.5e9', 1.5e9], ['4e8', 4e8], ['1e21', 1e21], ['1.5e9+type', 1.5e9]];
async function search(label: string, engine: any, scope: string[], note: string) {
  for (const [name, off] of OFFS) {
    const extra = name.endsWith('+type') ? { type: 'note' } : {};
    let out: string;
    try { const r = await engine.searchVector(basisEmbedding(7), { limit: 20, offset: off, sourceIds: scope, ...extra }); out = `OK ${r.length}`; }
    catch (e: any) { out = `THROW ${e.code ?? ''} ${JSON.stringify(e.message)}`; }
    console.log(`SCOPE ${label} ${note} scope=${scope} off=${name}: ${out}`);
  }
}
async function run(label: string, engine: any, backend: 'pglite' | 'postgres') {
  await search(label, engine, ['default'], 'empty');
  await seedPage(engine, { slug: 'notes/probe', input: { type: 'note', title: 'Probe', compiled_truth: 'p', timeline: '' }, chunks: [chunk(0, 'probe', { embedding: basisEmbedding(7) })] });
  await search(label, engine, ['default'], 'one-page');
  await new Promise(r => setTimeout(r, 300));
  await search(label, engine, ['default'], 'one-page-after-wait');
  await createSource(engine, backend, 'big'); await createSource(engine, backend, 'tiny'); await createSource(engine, backend, 'mid');
  for (let i = 0; i < 30; i++) await seedPage(engine, { slug: `notes/b${i}`, input: { type: 'note', title: `B${i}`, compiled_truth: 'p', timeline: '' }, chunks: [chunk(0, 'probe', { embedding: basisEmbedding(i % 5) })] }, { sourceId: 'big' });
  await seedPage(engine, { slug: 'notes/t0', input: { type: 'note', title: 'T0', compiled_truth: 'p', timeline: '' }, chunks: [chunk(0, 'probe', { embedding: basisEmbedding(3) })] }, { sourceId: 'tiny' });
  for (let i = 0; i < 12; i++) await seedPage(engine, { slug: `notes/m${i}`, input: { type: 'note', title: `M${i}`, compiled_truth: 'p', timeline: '' }, chunks: [chunk(0, 'probe', { embedding: basisEmbedding(2) })] }, { sourceId: 'mid' });
  for (const analyzed of [false, true]) {
    if (analyzed && backend === 'postgres') { await engine.executeRaw('ANALYZE pages'); await engine.executeRaw('ANALYZE content_chunks'); }
    for (const scope of [['tiny'], ['big'], ['mid'], ['big', 'mid', 'tiny', 'default']]) {
      for (const round of ['first', 'second', 'third-after-wait']) {
        if (round === 'third-after-wait') await new Promise(r => setTimeout(r, 800));
        await search(label, engine, scope, `multi analyzed=${analyzed} ${round}`);
      }
    }
  }
}
test('scope', async () => {
  const lite = new PGLiteEngine(); await lite.connect({}); await lite.initSchema();
  await run('pglite', lite, 'pglite'); await lite.disconnect();
  const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
  await run('postgres', pg.engine, 'postgres'); await pg.engine.disconnect(); await pg.close();
}, 600000);
