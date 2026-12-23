import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { findCodeDef } from '../src/commands/code-def.ts';
import { runQuarantine } from '../src/commands/quarantine.ts';
import { importCodeFile } from '../src/core/import-file.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isQuarantined } from '../src/core/quarantine.ts';
import { emptyHome, withEnv } from './helpers/with-env.ts';

let engine: PGLiteEngine;
let home: string;
const junk = 'Cloudflare Ray ID: synthetic';
const imageSlug = 'images/sample';
const noteSlug = 'notes/saved';
const cleanSlug = 'notes/plain';

beforeAll(async () => {
  home = emptyHome();
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await withEnv({ GBRAIN_HOME: home, GBRAIN_AUDIT_DIR: home }, async () => {
    await importCodeFile(engine, 'sample.py', `def challenge_text():\n    return "${junk}"\n`, { noEmbed: true });
    await engine.putPage(imageSlug, { type: 'image', page_kind: 'image', title: 'Sample', compiled_truth: '' });
    await engine.upsertChunks(imageSlug, [{
      chunk_index: 0, chunk_source: 'image_asset', chunk_text: 'Sample', modality: 'image',
      embedding_image: new Float32Array(1024).fill(0.5),
    }]);
    // A pre-gate Markdown page can have the same user-defined type as an image asset.
    await engine.putPage(noteSlug, { type: 'image', title: 'Saved', compiled_truth: junk });
    await engine.putPage(cleanSlug, { type: 'note', title: 'Plain', compiled_truth: 'Ordinary text.' });
  });
});

afterAll(async () => {
  await engine.disconnect();
  rmSync(home, { recursive: true, force: true });
});

async function scan(...flags: string[]) {
  const log = spyOn(console, 'log').mockImplementation(() => {});
  try {
    await withEnv({ GBRAIN_HOME: home, GBRAIN_AUDIT_DIR: home },
      () => runQuarantine(engine, ['scan', ...flags, '--no-embed', '--json']));
    return JSON.parse(String(log.mock.calls.at(-1)?.[0]));
  } finally {
    log.mockRestore();
  }
}

test('scan only assesses Markdown and preserves code definitions and image vectors', async () => {
  const definition = await findCodeDef(engine, 'challenge_text');
  expect(definition).toHaveLength(1);
  const imageVector = () => engine.executeRaw<{ vector: string }>(
    `SELECT c.embedding_image::text AS vector FROM content_chunks c JOIN pages p ON p.id=c.page_id
     WHERE p.slug=$1 AND p.page_kind='image' AND c.chunk_source='image_asset'`, [imageSlug]);
  const vectors = await imageVector();
  expect(vectors).toEqual([{ vector: expect.any(String) }]);

  const preview = await scan();
  // The image sorts before both notes, so counting it would stop the scan before the junk note.
  const limited = await scan('--limit', '2');
  const applied = await scan('--apply');
  expect(isQuarantined((await engine.getPage(noteSlug))!.frontmatter)).toBe(true);
  expect(isQuarantined((await engine.getPage(cleanSlug))!.frontmatter)).toBe(false);
  expect({ definition: await findCodeDef(engine, 'challenge_text'), vectors: await imageVector() })
    .toEqual({ definition, vectors });
  const touched = [{ slug: noteSlug, outcome: 'quarantine' }];
  expect(preview.touched).toEqual(touched);
  expect(limited).toMatchObject({ scanned: 2, touched });
  expect(applied.touched).toEqual(touched);
});
