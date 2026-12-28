/**
 * `gbrain engine shadow capture` of older releases recorded page writes, page text included, under `<gbrain home>/shadow/<brain>/capture/`.
 *
 * Authoring gate (docs/TESTING.md):
 * 1. Protects: a purge deletes this brain's recordings, whether capture is still on or not, and no other brain's; what is not a purge
 *    deletes nothing.
 * 2. Credible regressions: the engine factory losing the purge listener, as when the first Rust engine was removed.
 * 3. Why not already covered: shadow-home.test.ts covers `engine shadow stop --delete`, page-purge.test.ts the database.
 * 4. Production seam: none. PGLite, and Postgres with DATABASE_URL.
 */
import { randomUUID } from 'node:crypto';
import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { shadowBrainKey } from '../src/commands/shadow-home.ts';
import { createEngine } from '../src/core/engine-factory.ts';
import type { OperationContext } from '../src/core/operations.ts';
import { operationsByName } from '../src/core/operations.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import type { EngineConfig } from '../src/core/types.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const TEXT = 'The harbor plan starts on Monday.';
const OTHER = 'postgres-0123456789ab';

for (const backend of testBackends()) test(`[${backend}] a purge deletes what an older release recorded of this brain`, async () => {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-purge-recordings-'));
  const isolated = backend === 'postgres' ? await isolatedPersistencePostgres(process.env.DATABASE_URL!) : null;
  const config: EngineConfig = isolated ? { engine: 'postgres', database_url: isolated.databaseUrl } : { engine: 'pglite', database_path: join(home, 'brain') };
  try {
    await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      const capture = (brain: string) => join(home, '.gbrain', 'shadow', brain, 'capture');
      const mine = capture(shadowBrainKey(config)!), theirs = capture(OTHER);
      for (const dir of [mine, theirs]) {
        mkdirSync(join(dir, 'epoch-1'), { recursive: true });
        writeFileSync(join(dir, 'state.json'), JSON.stringify({ version: 1, enabled: false }));
        writeFileSync(join(dir, 'epoch-1', 'seg-1.jsonl'), JSON.stringify({ text: TEXT }) + '\n');
      }
      const store = join(mine, '..', 'state.json');
      writeFileSync(store, '{}');
      const engine = await createEngine(config);
      await engine.connect(config);
      await engine.initSchema();
      const call = (name: string, params: Record<string, unknown>) => operationsByName[name]!.handler({ engine, config: { ...config, embedding_disabled: true },
        logger: { info() {}, warn() {}, error() {} }, dryRun: false, remote: false, sourceId: 'default' } as unknown as OperationContext, params);
      const revision = async (slug: string) => (await engine.readPageSnapshot(slug, { sourceId: 'default', includeDeleted: true }))!.revision;
      try {
        for (const slug of ['notes/harbor', 'notes/garden']) await call('put_page', { slug, content: `---\ntitle: Plan\n---\n${TEXT} ${slug}`, request_id: randomUUID() });
        await call('delete_page', { slug: 'notes/garden', request_id: randomUUID(), expected_revision: await revision('notes/garden') });
        expect(readFileSync(join(mine, 'epoch-1', 'seg-1.jsonl'), 'utf8')).toContain(TEXT);
        await call('delete_page', { slug: 'notes/harbor', purge: true, request_id: randomUUID(), expected_revision: await revision('notes/harbor') });
        expect([existsSync(mine), existsSync(store), existsSync(join(theirs, 'epoch-1', 'seg-1.jsonl'))]).toEqual([false, true, true]);
      } finally { await disposePersistenceConsumer(engine); await engine.disconnect(); }
    });
  } finally { await isolated?.close(); rmSync(home, { recursive: true, force: true }); }
}, 180_000);
