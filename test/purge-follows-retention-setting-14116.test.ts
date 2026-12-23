/**
 * `purge.retention_hours` (#14116): doctor, `gbrain pages unsearchable`, `gbrain pages purge-deleted` and the
 * `purge_deleted_pages` op use the window the owner chose, as a delete's answer and the nightly purge already do.
 *
 * 1. Protects: a page deleted 100 hours ago under a 720-hour setting is not called overdue, no purge of it is proposed,
 *    and the purge doctor names leaves it restorable.
 * 2. Fails when: one of them goes back to a fixed 72 hours, an explicit --older-than stops winning, or the question
 *    before the purge names another number of hours than the purge uses.
 * 3. Real seams: the doctor entry, runPages and the op's handler, on PGLite and Postgres.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { embeddingStateEntry } from '../src/commands/doctor/checks/embedding-state.ts';
import type { Check } from '../src/commands/doctor.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import { runPages } from '../src/commands/pages.ts';
import { _resetCliExitVerdictForTests } from '../src/core/cli-force-exit.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { operations } from '../src/core/operations.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { deleteSafetyConfigRefusal } from '../src/core/sync-reconcile.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const DELETED = 'notes/deleted-example';

for (const backend of testBackends()) describe(`the purge window on ${backend}`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  beforeAll(async () => { ({ engine, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? requirePostgresTestDatabase() : undefined)); }, 120_000);
  afterAll(async () => { await disposePersistenceConsumer(engine); await close(); });
  beforeEach(async () => {
    _resetCliExitVerdictForTests();
    await engine.executeRaw('DELETE FROM pages');
    await engine.unsetConfig('purge.retention_hours');
    for (const slug of ['notes/one-example', 'notes/two-example', DELETED]) {
      const page = await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `The text of ${slug}.` });
      await engine.executeRaw('DELETE FROM content_chunks WHERE page_id = $1', [page.id]);
      await engine.executeRaw("INSERT INTO content_chunks (page_id, chunk_index, chunk_text) VALUES ($1, 0, 'text')", [page.id]);
    }
    await age(100);
  });

  const age = (hours: number) => engine.executeRaw('UPDATE pages SET deleted_at = now() - make_interval(hours => $2::int) WHERE slug = $1', [DELETED, hours]);
  const restorable = () => engine.restorePage(DELETED, { sourceId: 'default' });
  const pages = async <T>(...args: string[]): Promise<T> => {
    const lines: string[] = [];
    const log = spyOn(console, 'log').mockImplementation((...line: unknown[]) => { lines.push(line.join(' ')); });
    const err = spyOn(console, 'error').mockImplementation(() => {});
    try { await withEnv({ GBRAIN_NON_INTERACTIVE: '1' }, () => runPages(engine, [...args, '--json'])); } finally { log.mockRestore(); err.mockRestore(); }
    return JSON.parse(lines.join('\n')) as T;
  };
  const doctor = async () => (await embeddingStateEntry.run({ engine, progress: { heartbeat() {} }, tier: 'standard' } as unknown as DoctorContext) as Check[])[0]!;
  const op = (params: Record<string, unknown>, dryRun = false) => operations.find(o => o.name === 'purge_deleted_pages')!
    .handler({ engine, config: { engine: engine.kind }, remote: false, dryRun, sourceId: 'default', logger: { info() {}, warn() {}, error() {} } } as unknown as OperationContext, params);

  test('doctor neither calls a page inside the chosen window overdue nor proposes to purge it', async () => {
    await engine.setConfig('purge.retention_hours', '720');
    const check = await doctor();
    expect(check.details).toMatchObject({ deleted_page_chunks: { within_window: 1, past_window: 0, purgeable: 0, held: 0, window_hours: 720 } });
    expect(check.details?.code).not.toBe('deleted_page_chunks_overdue');
    expect(JSON.stringify(check.fix ?? {})).not.toContain('purge-deleted');
    expect(await pages<{ rows: unknown[] }>('unsearchable', '--state', 'deleted_page_chunks')).toMatchObject({ rows: [{ slug: DELETED, reason: 'within_purge_window' }] });
  });

  test('the purge doctor names keeps a page inside the chosen window', async () => {
    await engine.setConfig('purge.retention_hours', '720');
    expect(await pages('purge-deleted', '--dry-run')).toMatchObject({ older_than_hours: 720, count: 0 });
    expect(await pages('purge-deleted', '--yes')).toMatchObject({ older_than_hours: 720, count: 0 });
    expect(await op({}, true)).toMatchObject({ older_than_hours: 720 });
    await op({ yes: true });
    expect(await restorable()).toBe(true);
  });

  test('past the chosen window doctor, its fix and the question before the purge name the same hours', async () => {
    await engine.setConfig('purge.retention_hours', '720');
    await age(800);
    const check = await doctor();
    expect(check).toMatchObject({ status: 'warn', details: { code: 'deleted_page_chunks_overdue' }, fix: { argv: ['gbrain', 'pages', 'purge-deleted', '--yes'] } });
    expect(check.message).toContain('soft-deleted more than 720h ago');
    expect(JSON.stringify(check.fix)).toContain('more than 720h ago');
    expect((await pages<{ rows: unknown[] }>('unsearchable', '--state', 'deleted_page_chunks')).rows).toMatchObject([{ slug: DELETED, reason: 'past_purge_window' }]);
    const refused = await Promise.resolve(op({})).then(() => null, (error: { code: string; toJSON(): unknown }) => error);
    expect(refused).toMatchObject({ code: 'confirmation_required' });
    expect(JSON.stringify(refused)).toContain('soft-deleted more than 720h ago');
    expect(await pages('purge-deleted', '--yes')).toMatchObject({ older_than_hours: 720, count: 1, slugs: [DELETED] });
    expect(await restorable()).toBe(false);
  });

  test('an explicit --older-than still wins', async () => {
    await engine.setConfig('purge.retention_hours', '720');
    expect(await pages('purge-deleted', '--older-than=80h', '--dry-run')).toMatchObject({ older_than_hours: 80, count: 1 });
    expect(await pages('purge-deleted', '--older-than', '3d', '--yes')).toMatchObject({ older_than_hours: 72, count: 1, slugs: [DELETED] });
    expect(await restorable()).toBe(false);
  });

  test('a setting beyond what a date can hold is refused, and one stored anyway purges nothing', async () => {
    expect(deleteSafetyConfigRefusal('purge.retention_hours', '58000000')).toBeNull();
    for (const value of ['58000001', '999999999999']) expect(deleteSafetyConfigRefusal('purge.retention_hours', value)).toContain('at most 58000000');
    await engine.setConfig('purge.retention_hours', '999999999999');
    await expect(Promise.resolve().then(() => op({ yes: true }))).rejects.toThrow('out of range');
    expect(await restorable()).toBe(true);
  });

  test('a setting of more than 100 years is used as it is', async () => {
    for (const [hours, deleted] of [[876_000, 4_000], [1_000_000, 900_000]] as const) {
      expect(deleteSafetyConfigRefusal('purge.retention_hours', String(hours))).toBeNull();
      await engine.setConfig('purge.retention_hours', String(hours));
      await age(deleted);
      expect(await doctor()).toMatchObject({ details: { deleted_page_chunks: { within_window: 1, past_window: 0, window_hours: hours } } });
      expect(await pages('purge-deleted', '--yes')).toMatchObject({ older_than_hours: hours, count: 0 });
      expect(await op({ yes: true })).toMatchObject({ count: 0 });
      expect(await restorable()).toBe(true);
    }
  });

  test('without the setting the window stays 72 hours', async () => {
    expect(await doctor()).toMatchObject({ status: 'warn', details: { deleted_page_chunks: { purgeable: 1, window_hours: 72 } } });
    expect(await op({}, true)).toMatchObject({ older_than_hours: 72 });
    expect(await pages('purge-deleted', '--yes')).toMatchObject({ older_than_hours: 72, count: 1 });
  });
});
