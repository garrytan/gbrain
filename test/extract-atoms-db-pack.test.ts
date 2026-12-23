import { afterAll, beforeAll, expect, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { saveConfig } from '../src/core/config.ts';
import { countExtractAtomsBacklog, discoverExtractablePages } from '../src/core/cycle/extract-atoms.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addSource } from '../src/core/sources-ops.ts';
import { runPhaseWithStoredPageFixtures } from './helpers/extract-atoms-page-fixtures.ts';
import { emptyHome, withEnv } from './helpers/with-env.ts';

let engine: PGLiteEngine;
const home = emptyHome();

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 60_000);

afterAll(async () => {
  await engine.disconnect();
  rmSync(home, { recursive: true, force: true });
});

test('atom extraction and backlog counts follow the pack selected for each source', async () => {
  await withEnv({ GBRAIN_HOME: home, GBRAIN_SCHEMA_PACK: undefined }, async () => {
    saveConfig({ engine: 'pglite', schema_pack: 'gbrain-base-v2' });
    await addSource(engine, { id: 'second' });
    const slug = 'theses/example';
    for (const sourceId of ['default', 'second']) {
      await engine.putPage(slug, {
        type: 'thesis', title: 'Example thesis', compiled_truth: 'Evidence for a claim. '.repeat(40),
      }, { sourceId });
    }

    expect(await countExtractAtomsBacklog(engine)).toBe(0);
    await engine.setConfig('schema_pack', 'gbrain-everything');
    expect(await countExtractAtomsBacklog(engine)).toBe(2);
    await engine.setConfig('schema_pack.source.second', 'gbrain-base-v2');
    expect(await discoverExtractablePages(engine, 'second')).toEqual([]);
    expect(await countExtractAtomsBacklog(engine, 'second')).toBe(0);
    expect((await discoverExtractablePages(engine, 'default')).map(page => page.slug)).toEqual([slug]);
    expect(await countExtractAtomsBacklog(engine, 'default')).toBe(1);
    expect(await countExtractAtomsBacklog(engine)).toBe(1);

    const text = JSON.stringify([{ title: 'Example claim', atom_type: 'insight', body: 'Evidence for a claim.' }]);
    const result = await runPhaseWithStoredPageFixtures(engine, {
      sourceId: 'default', _transcripts: [],
      _chat: async () => ({
        text, blocks: [{ type: 'text', text }], stopReason: 'end', model: 'test:model', providerId: 'test',
        usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 0, cache_creation_tokens: 0 },
      }),
    });
    expect(result.details.atoms_extracted).toBe(1);
    expect(await countExtractAtomsBacklog(engine)).toBe(0);
  });
});
