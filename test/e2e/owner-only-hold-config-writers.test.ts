/**
 * The Postgres half of the native config writers' owner-only hold (the Rust half is
 * `archive_restore_checkpoint_and_attach_hold_an_owner_only_source_as_sql_does` in gbrain-store).
 *
 * 1. Protects: the sources trigger (`BEFORE INSERT OR UPDATE OF config`) holds the brain when archive, restore, the sync
 *    checkpoint or attach writes the config of an owner-only source the primary never held for (a restore with triggers
 *    off). Once that source opens, Postgres stays held; the Rust store must hold the same way.
 * 2. Fails when: one of these writers stops naming `config` in its SET list, so the trigger no longer runs for it, and the
 *    Rust writer's hold no longer matches; or an attach with a taken name stops rolling the hold back.
 * 3. Real seams: `softDeleteSource`, `restoreSource` and `engine.attachSourcePath` as shipped, and the sync checkpoint's UPDATE
 *    copied from `src/core/persistence/sync-prepare.ts` (it is not exported), against the v322+ trigger. A writer that
 *    changes no row holds nothing.
 * Run: DATABASE_URL=... bun test test/e2e/owner-only-hold-config-writers.test.ts
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { restoreSource, softDeleteSource } from '../../src/core/destructive-guard.ts';
import { SOURCE_CONFIG_OBJECT_SQL } from '../../src/core/source-config-sql.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';

const DATABASE_URL = process.env.DATABASE_URL;
const VAULT = 'vault-example';

(DATABASE_URL ? describe : describe.skip)('native config writers hold an owner-only source (Postgres)', () => {
  let engine: PostgresEngine;
  let close: () => Promise<void>;

  const held = async () => (await engine.executeRaw<{ held: boolean }>('SELECT gbrain_owner_only_held() AS held'))[0]!.held;

  /** An owner-only source written with the sources trigger off, and the held flag cleared: the primary never held for it. */
  async function unflaggedVault(archived: boolean): Promise<string> {
    await engine.executeRaw('DELETE FROM sources WHERE id = $1', [VAULT]);
    await engine.executeRaw('ALTER TABLE sources DISABLE TRIGGER gbrain_owner_only_source_changed_trg');
    try {
      await engine.executeRaw(`INSERT INTO sources (id, name, config, archived) VALUES ($1, $1, '{"owner_only": true}'::jsonb, $2)`, [VAULT, archived]);
    } finally {
      await engine.executeRaw('ALTER TABLE sources ENABLE TRIGGER gbrain_owner_only_source_changed_trg');
    }
    await engine.executeRaw('COMMENT ON TABLE owner_only_marks IS NULL');
    expect(await held()).toBe(false);
    return (await engine.executeRaw<{ incarnation: string }>('SELECT incarnation::text AS incarnation FROM sources WHERE id = $1', [VAULT]))[0]!.incarnation;
  }

  /** The sync checkpoint's UPDATE (`src/core/persistence/sync-prepare.ts`), with its parameters. */
  async function checkpoint(incarnation: string): Promise<number> {
    const changed = await engine.executeRaw(`UPDATE sources SET last_commit=$3,last_sync_at=now(),
      config=jsonb_set(${SOURCE_CONFIG_OBJECT_SQL},'{slug_root_mode}',to_jsonb(CASE WHEN $7::boolean THEN COALESCE(config->>'slug_root_mode',$5::text) ELSE $5::text END)),
      newest_content_at=(SELECT MAX(updated_at) FROM pages WHERE source_id=$1 AND deleted_at IS NULL)
      WHERE id=$1 AND incarnation=$2::uuid AND (last_commit IS NOT DISTINCT FROM $4 OR ($6::boolean AND last_commit=$3))
      AND ($7::boolean OR config->>'slug_root_mode' IS NULL OR config->>'slug_root_mode'=$5) RETURNING id`,
    [VAULT, incarnation, 'c0ffee', null, 'source-root', false, false]);
    return changed.length;
  }

  const openVault = () => engine.executeRaw(`UPDATE sources SET config = config || '{"owner_only": false}'::jsonb WHERE id = $1`, [VAULT]);

  beforeAll(async () => {
    ({ engine, close } = await isolatedPersistencePostgres(DATABASE_URL!));
  }, 240_000);

  afterAll(async () => {
    await close?.();
  });

  const writers: Array<[string, boolean, (incarnation: string) => Promise<unknown>]> = [
    ['softDeleteSource', false, async () => expect(await softDeleteSource(engine, VAULT)).not.toBeNull()],
    ['restoreSource', true, async () => expect(await restoreSource(engine, VAULT, true)).toBe(true)],
    ['sync checkpoint', false, async (incarnation) => expect(await checkpoint(incarnation)).toBe(1)],
    ['attachSourcePath', false, () => engine.attachSourcePath(VAULT, '/srv/vault', {})],
  ];
  for (const [name, archived, write] of writers) {
    test(`${name} on an unflagged owner-only source holds the brain, and the hold outlives opening the source`, async () => {
      const incarnation = await unflaggedVault(archived);
      await write(incarnation);
      await openVault();
      expect(await held()).toBe(true);
    });
  }

  test('inserting an owner-only source holds the brain, and the hold outlives opening the source', async () => {
    await engine.executeRaw('DELETE FROM sources WHERE id = $1', [VAULT]);
    await engine.executeRaw('COMMENT ON TABLE owner_only_marks IS NULL');
    expect(await held()).toBe(false);
    await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ($1, $1, '{"owner_only": true}'::jsonb)`, [VAULT]);
    await openVault();
    expect(await held()).toBe(true);
  });

  test('an attach with a name another source has fails and rolls back the hold', async () => {
    await engine.executeRaw('DELETE FROM sources WHERE id = $1', ['taken-example']);
    await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ($1, $2, '{}'::jsonb)`, ['taken-example', 'Taken']);
    try {
      await unflaggedVault(false);
      await expect(engine.attachSourcePath(VAULT, '/srv/vault', { name: 'Taken' })).rejects.toThrow();
      const [row] = await engine.executeRaw<{ name: string; local_path: string | null }>('SELECT name, local_path FROM sources WHERE id = $1', [VAULT]);
      expect(row).toEqual({ name: VAULT, local_path: null });
      await openVault();
      expect(await held()).toBe(false);
    } finally {
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', ['taken-example']);
    }
  });

  test('a writer that changes no row holds nothing', async () => {
    const incarnation = await unflaggedVault(true);
    expect(await softDeleteSource(engine, VAULT)).toBeNull();
    // An UPDATE that leaves `config` out of its SET list does not run the trigger.
    await engine.executeRaw('UPDATE sources SET archived = false WHERE id = $1', [VAULT]);
    expect(await restoreSource(engine, VAULT, true)).toBe(false);
    expect(await checkpoint('33333333-3333-4333-8333-333333333333')).toBe(0);
    expect(incarnation).not.toBe('33333333-3333-4333-8333-333333333333');
    await openVault();
    expect(await held()).toBe(false);
  });
});
