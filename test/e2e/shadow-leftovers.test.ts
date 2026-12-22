/**
 * Shadow mode's leftovers in a Postgres brain (src/core/shadow-leftovers.ts), end to end.
 * 1. Protects: a brain whose shadow died, or was never stopped, can be found and cleaned: the catalog read names every trigger and side table
 *    and changes nothing, `gbrain engine shadow stop` leaves none of them behind although the shadow directory is gone, and a page purge
 *    still clears the captured copies in the meantime.
 * 2. Regression it catches: old page text kept in engine_shadow_row_images after shadow mode ends or a purge runs.
 * 3. Existing coverage: test/e2e/shadow-pg-capture-final.test.ts (fact and source purges, name clashes), test/e2e/shadow-writer-hooks.test.ts.
 * 4. No production seam: the real hooks, purge operation and stop command on a real Postgres clone.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { readShadowLeftovers } from '../../src/core/shadow-leftovers.ts';
import { shadowLeftoversVerdict } from '../../src/commands/doctor/checks/shadow-leftovers.ts';
import { installCaptureHooks } from '../../src/shadow/capture-hooks.ts';
import { installWriterHooks } from '../../src/shadow/writer-hooks.ts';
import { runEngineShadow } from '../../src/commands/engine-shadow.ts';
import { operations } from '../../src/core/operations.ts';
import { persistencePostgresTemplate } from '../helpers/persistence-postgres.ts';
import { assertSafeE2eDatabaseUrl } from '../helpers/db-guard.ts';
import { withEnv } from '../helpers/with-env.ts';
import { hasDatabase } from './helpers.ts';

const SLUG = 'notes/leftover';
const page = (body: string) => ({ type: 'note', title: 'Leftover', compiled_truth: body, timeline: '' }) as never;
const NONE = { writer_hook_tables: 0, capture_triggers: 0, capture_function: false, capture_objects: [] };

(hasDatabase() ? describe : describe.skip)('shadow mode leftovers', () => {
  let template: Awaited<ReturnType<typeof persistencePostgresTemplate>> | undefined;
  let clone: { engine: PostgresEngine; close: () => Promise<void> } | undefined;
  const dirs: string[] = [];
  const dir = (): string => { const d = mkdtempSync('/var/tmp/shadow-leftovers-'); dirs.push(d); return d; };
  beforeAll(async () => {
    assertSafeE2eDatabaseUrl(process.env.DATABASE_URL!);
    template = await persistencePostgresTemplate(process.env.DATABASE_URL!, 4);
    clone = await template.clone();
  }, 180_000);
  afterAll(async () => {
    await clone?.close().catch(() => undefined);
    await template?.dispose().catch(() => undefined);
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  }, 120_000);

  const catalog = (e: PostgresEngine) => e.executeRaw(`SELECT c.relname::text AS rel, t.tgname::text AS name FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
    WHERE NOT t.tgisinternal ORDER BY 1, 2`);
  const images = async (e: PostgresEngine, needle: string): Promise<number> =>
    Number((await e.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM engine_shadow_row_images i WHERE i::text LIKE '%' || $1 || '%'`, [needle]))[0]!.n);

  test('the read finds what a dead shadow left and changes nothing; a purge still clears the copies; stop leaves nothing', async () => {
    const e = clone!.engine;
    expect(await readShadowLeftovers(e)).toEqual(NONE);
    const before = await catalog(e);

    const lost = dir();
    await installWriterHooks(e, lost);
    await installCaptureHooks(e, lost);
    rmSync(lost, { recursive: true, force: true });

    const left = await readShadowLeftovers(e);
    expect(left.writer_hook_tables).toBeGreaterThan(10);
    expect(left.capture_triggers).toBeGreaterThan(0);
    expect(left.capture_function).toBe(true);
    expect([...left.capture_objects].sort()).toEqual(['engine_shadow_capture_gaps', 'engine_shadow_capture_lost', 'engine_shadow_capture_state', 'engine_shadow_row_images']);
    const hooked = await catalog(e);
    expect(await readShadowLeftovers(e)).toEqual(left);
    expect(await catalog(e)).toEqual(hooked);
    expect(shadowLeftoversVerdict(left, false).status).toBe('warn');

    await e.putPage(SLUG, page('first text QUOKKA'), { sourceId: 'default' });
    await e.putPage(SLUG, page('second text'), { sourceId: 'default' });
    expect(await images(e, 'QUOKKA')).toBeGreaterThan(0);
    const snapshot = await e.readPageSnapshot(SLUG, { sourceId: 'default' });
    const del = operations.find(o => o.name === 'delete_page')!;
    await del.handler({ engine: e, config: { engine: 'postgres' }, logger: { info() {}, warn() {}, error() {} }, remote: false, dryRun: false, sourceId: 'default' } as never, { slug: SLUG, purge: true, expected_revision: snapshot!.revision });
    expect(await images(e, 'QUOKKA')).toBe(0);
    expect(await images(e, 'second text')).toBe(0);

    const home = dir();
    const lines: string[] = [];
    const config = { engine: 'postgres' as const, database_url: (e as unknown as { connectedDatabaseUrl: string }).connectedDatabaseUrl };
    const view = new Proxy(e, { get: (t, p) => (p === 'disconnect' ? async () => undefined : Reflect.get(t, p, t)) });
    const code = await withEnv({ GBRAIN_HOME: home }, () => runEngineShadow(['stop'], {
      config: () => config, openPrimary: async () => view as never, out: (l: string) => lines.push(l), err: (l: string) => lines.push(l),
    }));
    expect({ code, removed: lines.some(l => l.startsWith('Removed the write capture')) }).toEqual({ code: 0, removed: true });
    expect(await readShadowLeftovers(e)).toEqual(NONE);
    expect(await catalog(e)).toEqual(before);
    expect(shadowLeftoversVerdict(await readShadowLeftovers(e), false).status).toBe('ok');
  }, 120_000);
});
