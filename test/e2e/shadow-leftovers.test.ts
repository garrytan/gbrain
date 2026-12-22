/**
 * Shadow mode's leftovers in a Postgres brain (src/core/shadow-leftovers.ts), end to end.
 * 1. Protects: a brain whose shadow died, or was never stopped, can be found and cleaned: the catalog read names every trigger and side table
 *    and changes nothing, `gbrain engine shadow stop` leaves none of them behind although the shadow directory is gone, and a page purge
 *    still clears the captured copies in the meantime.
 * 2. Regression it catches: old page text kept in engine_shadow_row_images after shadow mode ends or a purge runs.
 * 3. Existing coverage: test/doctor-shadow-leftovers.test.ts pins the wording of the verdict; nothing else runs the removal on a real catalog.
 * 4. No production seam: the triggers and tables as shadow mode installed them (test/fixtures/shadow-leftovers/install.sql), the real purge operation and stop command on a real Postgres clone.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { shadowBrainKey } from '../../src/commands/shadow-home.ts';
import { CAPTURE_FUNCTION, CAPTURE_STATE, CAPTURE_TRIGGERS, readShadowLeftovers } from '../../src/core/shadow-leftovers.ts';
import { shadowLeftoversVerdict } from '../../src/commands/doctor/checks/shadow-leftovers.ts';
import { runEngineShadow } from '../../src/commands/engine-shadow.ts';
import { operations } from '../../src/core/operations.ts';
import { persistencePostgresTemplate } from '../helpers/persistence-postgres.ts';
import { beliefBrain, beliefPage } from '../helpers/belief-ledger.ts';
import { assertSafeE2eDatabaseUrl } from '../helpers/db-guard.ts';
import { withEnv } from '../helpers/with-env.ts';
import { hasDatabase } from './helpers.ts';

const SLUG = 'notes/leftover';
const page = (body: string) => ({ type: 'note', title: 'Leftover', compiled_truth: body, timeline: '' }) as never;
/** The statements shadow mode ran when it was started. */
const INSTALL_SQL = readFileSync(join(import.meta.dir, '../fixtures/shadow-leftovers/install.sql'), 'utf8');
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

  /** `gbrain engine shadow <args>` on the clone, with a gbrain home of its own. */
  async function stop(e: PostgresEngine, home: string, args = ['stop']): Promise<{ code: number; lines: string[]; key: string }> {
    const lines: string[] = [];
    const config = { engine: 'postgres' as const, database_url: (e as unknown as { connectedDatabaseUrl: string }).connectedDatabaseUrl };
    const view = new Proxy(e, { get: (t, p) => (p === 'disconnect' ? async () => undefined : Reflect.get(t, p, t)) });
    const code = await withEnv({ GBRAIN_HOME: home }, () => runEngineShadow(args, {
      brainId: () => 'host', config: () => config, openPrimary: async () => view as never, out: (l: string) => lines.push(l), err: (l: string) => lines.push(l),
    }));
    return { code, lines, key: shadowBrainKey(config)! };
  }

  test('the read finds what a dead shadow left and changes nothing; a purge still clears the copies; stop leaves nothing', async () => {
    const e = clone!.engine;
    expect(await readShadowLeftovers(e)).toEqual(NONE);
    const before = await catalog(e);

    await e.executeRaw(INSTALL_SQL);

    const left = await readShadowLeftovers(e);
    expect(left.writer_hook_tables).toBeGreaterThan(10);
    expect(left.capture_triggers).toBeGreaterThan(0);
    expect(left.capture_function).toBe(true);
    expect([...left.capture_objects].sort()).toEqual(['engine_shadow_capture_gaps', 'engine_shadow_capture_lost', 'engine_shadow_capture_state', 'engine_shadow_row_images']);
    const hooked = await catalog(e);
    expect(await readShadowLeftovers(e)).toEqual(left);
    expect(await catalog(e)).toEqual(hooked);
    expect(shadowLeftoversVerdict(left, []).status).toBe('warn');

    await e.putPage(SLUG, page('first text QUOKKA'), { sourceId: 'default' });
    await e.putPage(SLUG, page('second text'), { sourceId: 'default' });
    expect(await images(e, 'QUOKKA')).toBeGreaterThan(0);
    const snapshot = await e.readPageSnapshot(SLUG, { sourceId: 'default' });
    const del = operations.find(o => o.name === 'delete_page')!;
    await del.handler({ engine: e, config: { engine: 'postgres' }, logger: { info() {}, warn() {}, error() {} }, remote: false, dryRun: false, sourceId: 'default' } as never, { slug: SLUG, purge: true, expected_revision: snapshot!.revision });
    expect(await images(e, 'QUOKKA')).toBe(0);
    expect(await images(e, 'second text')).toBe(0);

    const { code, lines } = await stop(e, dir());
    expect({ code, removed: lines.some(l => l.startsWith('Removed the write capture')) }).toEqual({ code: 0, removed: true });
    expect(await readShadowLeftovers(e)).toEqual(NONE);
    expect(await catalog(e)).toEqual(before);
    expect(shadowLeftoversVerdict(await readShadowLeftovers(e), []).status).toBe('ok');
  }, 120_000);

  test('stop --delete also removes this brain\'s folder and no other brain\'s', async () => {
    const e = clone!.engine;
    const home = dir();
    const { key } = await stop(e, home, ['stop']);
    const root = join(home, '.gbrain', 'shadow');
    const own = join(root, key);
    const other = join(root, 'pglite-0123456789ab');
    for (const d of [own, other]) { mkdirSync(d, { recursive: true }); writeFileSync(join(d, 'state.json'), JSON.stringify({ enabled: true })); }
    const plain = await stop(e, home, ['stop']);
    expect({ code: plain.code, kept: existsSync(own), enabled: JSON.parse(readFileSync(join(own, 'state.json'), 'utf8')).enabled }).toEqual({ code: 0, kept: true, enabled: false });
    const deleted = await stop(e, home, ['stop', '--delete']);
    expect({ code: deleted.code, own: existsSync(own), other: existsSync(other) }).toEqual({ code: 0, own: false, other: true });
  }, 60_000);

  test('stop leaves a trigger, function and table of an application that only share the capture\'s names', async () => {
    const e = clone!.engine;
    await e.executeRaw(`CREATE FUNCTION ${CAPTURE_FUNCTION}() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN /* the application's own */ RETURN NULL; END $f$`);
    await e.executeRaw(`CREATE TRIGGER ${CAPTURE_TRIGGERS.upd} AFTER UPDATE ON pages FOR EACH STATEMENT EXECUTE FUNCTION ${CAPTURE_FUNCTION}()`);
    await e.executeRaw(`CREATE TABLE ${CAPTURE_STATE} (note text)`);
    try {
      const before = await catalog(e);
      expect((await stop(e, dir())).code).toBe(0);
      expect(await catalog(e)).toEqual(before);
      const [left] = await e.executeRaw<{ fn: number; tab: string | null }>(`SELECT (SELECT count(*)::int FROM pg_proc WHERE proname = '${CAPTURE_FUNCTION}') AS fn, to_regclass('${CAPTURE_STATE}')::text AS tab`);
      expect({ fn: Number(left!.fn), tab: left!.tab }).toEqual({ fn: 1, tab: CAPTURE_STATE });
    } finally {
      await e.executeRaw(`DROP TRIGGER ${CAPTURE_TRIGGERS.upd} ON pages`);
      await e.executeRaw(`DROP FUNCTION ${CAPTURE_FUNCTION}()`);
      await e.executeRaw(`DROP TABLE ${CAPTURE_STATE}`);
    }
  }, 60_000);

  test('a fact purge clears captured old bodies of a page whose live body no longer holds the fact', async () => {
    const claim = 'Gate code is 4417 for an earlier body';
    const purge = operations.find(o => o.name === 'purge_fact')!;
    await beliefBrain(async (b) => {
      const slug = 'companies/widget-co';
      await b.put(slug, beliefPage({ facts: [claim, 'Widget Co ships gears'] }));
      await b.engine.executeRaw(INSTALL_SQL);
      await b.put(slug, beliefPage({ facts: ['Widget Co ships gears'] }));
      const [row] = await b.engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE source_id = $1 AND fact = $2 ORDER BY id LIMIT 1', [b.sourceId, claim]);
      expect(await images(b.engine as PostgresEngine, claim)).toBeGreaterThan(0);
      const dry = await purge.handler(b.ctx, { id: Number(row!.id), dry_run: true }) as Record<string, unknown>;
      await purge.handler(b.ctx, { id: Number(row!.id), confirm: dry.confirm_token, expected_revision: dry.expected_revision, request_id: randomUUID() });
      expect(await images(b.engine as PostgresEngine, claim)).toBe(0);
    }, { managed: true, databaseUrl: process.env.DATABASE_URL! });
  }, 180_000);
});
