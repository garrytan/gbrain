/**
 * gbrain#13354 (part 1): `quarantine scan` reads Markdown pages only. `--apply` wrote every page back as Markdown, so a
 * code page lost its symbols and an image page its vector; the preview named code pages, and `--limit` counted both.
 * PGLite and Postgres, no provider calls.
 */
import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { findCodeDef } from '../src/commands/code-def.ts';
import { runQuarantine } from '../src/commands/quarantine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { importCodeFile } from '../src/core/import-file.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isQuarantined } from '../src/core/quarantine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { emptyHome, withEnv } from './helpers/with-env.ts';

const JUNK = 'Cloudflare Ray ID: synthetic';

for (const backend of testBackends()) {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  const home = emptyHome();
  const inHome = <T>(run: () => Promise<T>) => withEnv({ GBRAIN_HOME: home, GBRAIN_AUDIT_DIR: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, run);
  const scan = async (...flags: string[]) => {
    const log = spyOn(console, 'log').mockImplementation(() => {});
    try {
      await inHome(() => runQuarantine(engine, ['scan', ...flags, '--no-embed', '--json']));
      return JSON.parse(String(log.mock.calls.at(-1)?.[0]));
    } finally { log.mockRestore(); }
  };
  const kept = async () => ({ definition: await findCodeDef(engine, 'challenge_text'), image: await engine.executeRaw(
    `SELECT p.page_kind, c.chunk_source, c.embedding_image::text AS vector FROM content_chunks c JOIN pages p ON p.id=c.page_id WHERE p.slug='images/sample'`) });

  beforeAll(async () => {
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(requirePostgresTestDatabase()));
    else { const pglite = new PGLiteEngine(); await pglite.connect({}); await pglite.initSchema(); engine = pglite; close = () => pglite.disconnect(); }
    await engine.setConfig('content_sanity.junk_disposition', 'quarantine');
    await inHome(() => importCodeFile(engine, 'sample.py', `def challenge_text():\n    return "${JUNK}"\n`, { noEmbed: true }));
    await engine.putPage('images/sample', { type: 'image', page_kind: 'image', title: 'Sample', compiled_truth: '' });
    await engine.upsertChunks('images/sample', [{ chunk_index: 0, chunk_source: 'image_asset', chunk_text: 'Sample', modality: 'image', embedding_image: new Float32Array(1024).fill(0.5) }]);
    await engine.putPage('notes/saved', { type: 'note', title: 'Saved', compiled_truth: JUNK });
    await engine.putPage('notes/plain', { type: 'note', title: 'Plain', compiled_truth: 'Ordinary text.' });
  }, 120_000);
  afterAll(async () => { await close(); rmSync(home, { recursive: true, force: true }); });

  test(`[${backend}] gbrain#13354: a scan judges Markdown pages, and code symbols and image vectors stay`, async () => {
    const before = await kept();
    expect(before.definition).toHaveLength(1);
    expect(before.image).toEqual([{ page_kind: 'image', chunk_source: 'image_asset', vector: expect.any(String) }]);
    const touched = [{ slug: 'notes/saved', outcome: 'quarantine' }];
    expect((await scan()).touched).toEqual(touched);
    expect(await scan('--limit', '2')).toMatchObject({ scanned: 2, touched });
    expect((await scan('--apply')).touched).toEqual(touched);
    expect(await kept()).toEqual(before);
    expect(isQuarantined((await engine.getPage('notes/saved'))!.frontmatter)).toBe(true);
    expect(isQuarantined((await engine.getPage('notes/plain'))!.frontmatter)).toBe(false);
  }, 60_000);
}
