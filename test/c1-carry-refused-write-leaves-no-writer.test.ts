/**
 * C1 carry, LW-1 (EMBER-c1-080 item 2): a CLI write that the store refuses leaves nothing behind, not even the local
 * writer registration the write would have used.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a refused write prints "written=nothing", so the brain it ran on holds no new row. Today the CLI write
 *    path registers its local writer (persistence/page-mutations.ts initializeLocalPersistence, then
 *    persistence/identity.ts ensureRegistrationRow inserting through insertLocalWriterRow) before the admission reads
 *    that refuse, and outside any transaction, so a refused `put` leaves a live writer row. On a Rust brain the next
 *    backup then names `archived_authority (1, local writers <id>)` and restore refuses.
 *  - Rust arm: the real CLI (`gbrain init --rust`, `gbrain put`, `gbrain backup create`) on a fresh home; `put` still
 *    refuses on the Rust store (executeRaw at the admission identity read). The writer count is read with the served
 *    typed member listLocalWriters.
 *  - PGLite and Postgres arms: the registration path is shared, so the same put through the real put_page operation,
 *    on a brain whose admission identity read this test file makes refuse (test-only refusing store, a Proxy over the
 *    engine; no product code is changed), must leave no writer either.
 *
 * Gated like test/rust-remote-mcp-access.test.ts: the Rust arm skips without the built addon; any addon-requiring flag
 * with no addon fails the run.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/operations.ts';
import { operationsByName } from '../src/core/operations.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { createEngine } from '../src/core/engine-factory.ts';
import { capabilityMissing } from '../src/core/rust-engine/errors.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { withEnv } from './helpers/with-env.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const TARGET = detectAddonTarget();
const BUILT = process.env.GBRAIN_TEST_RUST_ENGINE_ADDON
  ?? join(import.meta.dir, '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON && (process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1'
  || process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1'
  || process.env.GBRAIN_TEST_RUST_ARM === '1')) {
  throw new Error(`an addon-requiring arm was set (GBRAIN_TEST_REQUIRE_RUST_ADDON, GBRAIN_TEST_RUST_ADDON_REQUIRED or GBRAIN_TEST_RUST_ARM) but ${BUILT} does not exist; run bun run rust:build`);
}
const withAddon = test.skipIf(!HAVE_ADDON);

const CLI = resolve(import.meta.dir, '../src/cli.ts');
const PAGE = '---\ntype: note\ntitle: Refused note\n---\nThis write is refused.\n';
/** The admission identity read a CLI put makes first (persistence/journal.ts assertPageRequestIdentity). */
const IDENTITY_READ = 'FROM persistence_topology_changes';

describe('LW-1: a refused CLI write leaves no local writer behind', () => {
  describe('Rust brain, real CLI', () => {
    let home: string;
    const env = () => ({ PATH: process.env.PATH!, HOME: home, GBRAIN_HOME: '', TMPDIR: '/var/tmp',
      GBRAIN_RUST_ENGINE_ADDON: BUILT, GBRAIN_INIT_SKIP_FIRST_RUN: '1', GBRAIN_NO_ONBOARD_NUDGE: '1', GBRAIN_NO_BANNER: '1' });
    async function cli(args: string[], stdin?: string) {
      const child = Bun.spawn(['bun', '--no-env-file', CLI, ...args], {
        cwd: home, env: env(), stdin: stdin === undefined ? 'ignore' : new Blob([stdin]), stdout: 'pipe', stderr: 'pipe',
      });
      const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      return { code, stdout, stderr };
    }
    /** The JSON object a `--json` command printed (an update notice can share stdout). */
    const json = (out: string) => JSON.parse(out.slice(out.indexOf('{')));
    async function localWriterIds(): Promise<string[]> {
      const config = JSON.parse(readFileSync(join(home, '.gbrain/config.json'), 'utf8'));
      const engine = await withEnv({ GBRAIN_RUST_ENGINE_ADDON: BUILT }, () => createEngine(config)) as BrainEngine;
      await engine.connect(config);
      try { return (await engine.listLocalWriters({ before: null, limit: 100 })).map(row => row.id); }
      finally { await engine.disconnect(); }
    }
    async function restoreBlockers(name: string): Promise<string[]> {
      const backup = await cli(['backup', 'create', '--output', join(home, name), '--json']);
      expect({ code: backup.code, err: backup.code === 0 ? '' : backup.stderr }).toEqual({ code: 0, err: '' });
      return json(backup.stdout).restore_blockers as string[];
    }

    beforeAll(async () => {
      if (!HAVE_ADDON) return;
      home = mkdtempSync(join(tmpdir(), 'gbrain-c1-lw1-'));
      const init = await cli(['init', '--rust', '--non-interactive', '--json']);
      expect({ code: init.code, err: init.code === 0 ? '' : init.stderr }).toEqual({ code: 0, err: '' });
      expect(json(init.stdout)).toMatchObject({ status: 'success', engine: 'rust' });
    }, 120_000);
    afterAll(() => { if (home) rmSync(home, { recursive: true, force: true }); });

    withAddon('a fresh brain holds no writer and its backup has no restore blocker', async () => {
      expect(await localWriterIds()).toEqual([]);
      expect(await restoreBlockers('before')).toEqual([]);
    }, 120_000);

    withAddon('a refused put leaves zero local writers and the next backup names no archived_authority', async () => {
      writeFileSync(join(home, 'n.md'), PAGE);
      const put = await cli(['put', 'notes/refused'], PAGE);
      // Precondition, not the claim: the store still refuses this write on carry, and says nothing was written.
      expect({ code: put.code, refused: put.stderr.includes('engine_capability_missing') })
        .toEqual({ code: 1, refused: true });
      expect(await localWriterIds()).toEqual([]);
      const blockers = await restoreBlockers('after');
      expect(blockers.filter(b => b.includes('archived_authority'))).toEqual([]);
    }, 120_000);
  });

  // The registration path is shared: the same refused put on PGLite, and on Postgres when DATABASE_URL names one.
  const SQL_ARMS: Array<[string, () => Promise<{ engine: BrainEngine; close: () => Promise<void> }>]> = [
    ['PGLite', async () => { const engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); return { engine, close: () => engine.disconnect() }; }],
    ...(process.env.DATABASE_URL ? [['Postgres', () => isolatedPersistencePostgres(process.env.DATABASE_URL!)] as [string, () => Promise<{ engine: BrainEngine; close: () => Promise<void> }>]] : []),
  ];
  for (const [arm, open] of SQL_ARMS) describe(`${arm} brain, test-only refusing store (shared registration path)`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let dir: string;
    beforeAll(async () => {
      ({ engine, close } = await open());
      dir = mkdtempSync(join(tmpdir(), 'gbrain-c1-lw1-sql-'));
    }, 120_000);
    afterAll(async () => {
      await disposePersistenceConsumer(engine); await close();
      rmSync(dir, { recursive: true, force: true });
    });

    test('a put that the store refuses at admission leaves zero local writers', () => withEnv(
      { GBRAIN_HOME: dir, GBRAIN_BRAIN_ID: 'host', GBRAIN_SOURCE: undefined, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined },
      async () => {
        expect(await engine.listLocalWriters({ before: null, limit: 100 })).toEqual([]);
        const refusing = new Proxy(engine, { get(target, key) {
          if (key === 'executeRaw') return (sql: string, params?: unknown[]) => sql.includes(IDENTITY_READ)
            ? Promise.reject(capabilityMissing('raw_sql', 'executeRaw'))
            : target.executeRaw(sql, params);
          const value = Reflect.get(target, key); return typeof value === 'function' ? value.bind(target) : value;
        } }) as unknown as BrainEngine;
        const ctx = { engine: refusing, config: {}, logger: { info() {}, warn() {}, error() {} }, dryRun: false, remote: false,
          sourceId: 'default' } as unknown as OperationContext;
        await expect(operationsByName['put_page']!.handler(ctx, { slug: 'notes/refused', content: PAGE }))
          .rejects.toMatchObject({ code: 'engine_capability_missing' });
        expect(await engine.listLocalWriters({ before: null, limit: 100 })).toEqual([]);
        expect(await engine.getPage('notes/refused', { sourceId: 'default' })).toBeNull();
      }), 60_000);
  });
});
