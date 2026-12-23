import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runImport } from '../src/commands/import.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { withEnv } from './helpers/with-env.ts';

const home = mkdtempSync(join(tmpdir(), 'gbrain-import-date-'));
const input = join(home, 'input');
const sourceId = 'archive';
let engine: PGLiteEngine;

beforeAll(async () => withEnv({ GBRAIN_HOME: home }, async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  const root = join(home, 'content');
  mkdirSync(root);
  mkdirSync(input);
  await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [sourceId, root]);
  await registerLocalWriter(engine, 'cli');
  await claimWorktree(engine, sourceId, root);
  await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
}), 60_000);

afterAll(async () => {
  await withEnv({ GBRAIN_HOME: home }, async () => {
    await disposePersistenceConsumer(engine);
    await engine.disconnect();
  });
  rmSync(home, { recursive: true, force: true });
});

test('managed import keeps the source file date for an undated note across edits', async () => withEnv({ GBRAIN_HOME: home }, async () => {
  const old = new Date('2020-04-03T12:34:56Z');
  const file = join(input, 'undated.md');
  const dated = join(input, 'dated.md');
  writeFileSync(file, '# Undated note\n\nAn observation from the archive.\n');
  writeFileSync(dated, '---\ndate: 2019-07-08\n---\n\nAn explicitly dated observation.\n');
  for (const path of [file, dated]) utimesSync(path, old, old);

  const importNotes = () => runImport(engine, [input, '--no-embed', '--fresh'], { sourceId });
  const storedDate = async (slug: string) => {
    const page = await engine.getPage(slug, { sourceId });
    return [page?.effective_date?.toISOString(), page?.effective_date_source];
  };
  expect(await importNotes()).toMatchObject({ imported: 2, errors: 0 });
  expect(await storedDate('dated')).toEqual(['2019-07-08T00:00:00.000Z', 'date']);
  expect(await storedDate('undated')).toEqual([old.toISOString(), 'fallback']);

  writeFileSync(file, '# Undated note\n\nA later edit to the archived observation.\n');
  expect(await importNotes()).toMatchObject({ imported: 1, errors: 0 });
  expect(await storedDate('undated')).toEqual([old.toISOString(), 'fallback']);
}), 60_000);
