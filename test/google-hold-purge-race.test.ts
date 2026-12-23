/** A sync that keeps a hidden Google page and an automatic purge of it at the same moment, on two connections: PostgreSQL only, since PGLite has one. */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { holdHiddenGmailPages, recordHiddenGooglePages } from '../src/core/google/hidden-pages.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { purgeDeletedPagesCoordinated } from '../src/core/persistence/purge-deleted.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { createConnectorFixture, googleConfig } from './helpers/connector-fixture.ts';
import { withEnv } from './helpers/with-env.ts';

const { engines, env, source, boundSource, setup, teardown } = createConnectorFixture();
beforeAll(setup, 120_000);
afterAll(teardown, 120_000);

const enabled = (engine: BrainEngine, on: boolean) => engine.executeRaw(`UPDATE persistence_brain SET enabled=${on} WHERE singleton=1`);

for (const managed of [true, false]) test.skipIf(!process.env.DATABASE_URL)(`a purge waits for a sync that keeps a page (${managed ? 'managed' : 'unmanaged'})`, () => withEnv(env, async () => {
  const slug = `emails/2026/12/2026-12-01-garden-plan-${managed ? 'managed' : 'unmanaged'}`;
  const engine = engines.find((e) => e.kind === 'postgres')!;
  const { id } = managed ? await boundSource(engine, googleConfig) : await source(engine, googleConfig);
  try {
    await enabled(engine, false);
    await engine.putPage(slug, { type: 'email', title: 'Garden plan', compiled_truth: 'Marigolds.', timeline: '', frontmatter: {}, source_path: `${slug}.md` } as never, { sourceId: id });
    await engine.transaction(async (tx) => {
      await tx.softDeletePages([slug], { sourceId: id });
      await recordHiddenGooglePages(tx, id, [slug], false);
    });
    await engine.executeRaw("UPDATE pages SET deleted_at = deleted_at - interval '100 hours' WHERE source_id = $1", [id]);
    for (const key of ['deleted_at', 'removed_at']) await engine.executeRaw(`UPDATE op_checkpoints SET completed_keys = jsonb_set(completed_keys, ARRAY['0', $2::text], to_jsonb((completed_keys->0->>$2::text)::timestamptz - interval '100 hours'))
      WHERE op = 'google-hidden-page' AND completed_keys->0->>'source_id' = $1`, [id, key]);
    await enabled(engine, managed);
    if (managed) await registerLocalWriter(engine, 'cli');
    let purge: ReturnType<typeof purgeDeletedPagesCoordinated> | undefined;
    await engine.transaction(async (tx) => {
      await holdHiddenGmailPages(tx, id, [slug]);
      purge = purgeDeletedPagesCoordinated(engine, 72, { automatic: true });
      await Promise.race([purge, Bun.sleep(3_000)]);
    });
    expect((await purge!).slugs).toEqual([]);
    expect(await engine.executeRaw('SELECT slug FROM pages WHERE source_id = $1', [id])).toEqual([{ slug }]);
    // The hold is what kept it: without one the same purge takes the page.
    await engine.executeRaw("DELETE FROM op_checkpoints WHERE op IN ('google-hidden-page', 'sync-delete-tombstone') AND completed_keys->0->>'source_id' = $1", [id]);
    expect((await purgeDeletedPagesCoordinated(engine, 72, { automatic: true })).slugs).toEqual([slug]);
  } finally { await disposePersistenceConsumer(engine); }
}), 120_000);
