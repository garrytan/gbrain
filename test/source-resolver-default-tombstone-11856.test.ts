/**
 * #11856 — soft-deleting the last live page in 'default' must not flip bare
 * source resolution to the sole non-default local-path source ('side').
 *
 * 1. Protects: while 'default' holds a recoverable soft-deleted tombstone,
 *    bare resolution stays on 'default' (tier seed_default) so bare restore,
 *    put, delete --purge, get --include-deleted, list --include-deleted,
 *    request-snapshot reads, legacy fallback reads, and MCP stdio routing all
 *    stay on 'default' without writing into 'side's checkout or bypassing
 *    --source-guard. Once the last tombstone is purged, 'default' is truly
 *    empty and tier 5.5 (sole_non_default) fires again.
 * 2. Fails when: listSourceRoutingRows (or the legacy fallback in
 *    pickSoleNonDefaultSource) filters deleted_at IS NULL on 'default'.
 * 3. Backends: PGLite and PostgreSQL 16 (via testBackends()).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { withRequestConfigSnapshot } from '../src/core/config-snapshot.ts';
import { operations, type OperationContext } from '../src/core/operations.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import {
  localFederatedSourceIds,
  resolveImplicitDefaultSourceId,
  resolveSourceId,
  resolveSourceWithTier,
  sourceGuardBlocksWrite,
} from '../src/core/source-resolver.ts';
import { resolveMcpStdioSourceScope } from '../src/mcp/server.ts';
import { persistencePostgresTemplate } from './helpers/persistence-postgres.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const put_page = operations.find(o => o.name === 'put_page')!;
const delete_page = operations.find(o => o.name === 'delete_page')!;
const restore_page = operations.find(o => o.name === 'restore_page')!;
const get_page = operations.find(o => o.name === 'get_page')!;
const list_pages = operations.find(o => o.name === 'list_pages')!;

for (const kind of testBackends()) {
  describe(`#11856 default soft-deleted tombstone routing (${kind})`, () => {
    let root: string;
    let home: string;
    let neutralCwd: string;
    let sideRepo: string;
    let pglite: PGLiteEngine | undefined;
    let pgTemplate: Awaited<ReturnType<typeof persistencePostgresTemplate>> | undefined;
    let pgClose: (() => Promise<void>) | undefined;
    let engine: BrainEngine;

    beforeAll(async () => {
      root = realpathSync(mkdtempSync(join(tmpdir(), `gbrain-11856-${kind}-`)));
      neutralCwd = join(root, 'neutral');
      mkdirSync(neutralCwd, { recursive: true });
      if (kind === 'pglite') {
        pglite = new PGLiteEngine();
        await pglite.connect({});
        await pglite.initSchema();
        engine = pglite;
      } else {
        pgTemplate = await persistencePostgresTemplate(process.env.DATABASE_URL!);
      }
    }, 120_000);

    afterAll(async () => {
      if (pglite) {
        await disposePersistenceConsumer(pglite);
        await pglite.disconnect();
      }
      if (pgTemplate) await pgTemplate.dispose();
      rmSync(root, { recursive: true, force: true });
    }, 120_000);

    beforeEach(async () => {
      home = mkdtempSync(join(root, 'home-'));
      sideRepo = mkdtempSync(join(root, 'side-repo-'));
      mkdirSync(join(sideRepo, 'notes'), { recursive: true });
      writeFileSync(join(sideRepo, 'notes/side-example.md'), '---\ntitle: Side\n---\nSide body.\n');
      if (kind === 'pglite') {
        await disposePersistenceConsumer(pglite!);
        await resetPgliteState(pglite!);
        engine = pglite!;
      } else {
        const cloned = await pgTemplate!.clone();
        engine = cloned.engine;
        pgClose = cloned.close;
      }
    }, 60_000);

    afterEach(async () => {
      if (kind === 'postgres') {
        await disposePersistenceConsumer(engine);
        await pgClose?.();
        pgClose = undefined;
      }
    }, 60_000);

    async function runBare<T>(fn: () => Promise<T>): Promise<T> {
      return withEnv(
        { GBRAIN_HOME: home, GBRAIN_SOURCE: undefined, GBRAIN_NO_SOLE_NON_DEFAULT_NUDGE: '1' },
        fn,
      );
    }

    async function bareContext(overrides: Partial<OperationContext> = {}): Promise<OperationContext> {
      const resolved = await resolveSourceWithTier(engine, null, neutralCwd);
      const localFederated = await localFederatedSourceIds(engine, resolved.source_id, resolved.tier);
      return {
        engine,
        config: { engine: kind, embedding_disabled: true },
        logger: { info() {}, warn() {}, error() {} },
        dryRun: false,
        remote: false,
        sourceId: resolved.source_id,
        localSourceImplicit: resolved.tier !== 'flag' && resolved.tier !== 'env' && resolved.tier !== 'dotfile',
        localSourceFromCheckout: resolved.tier === 'local_path',
        ...(localFederated ? { localFederatedSourceIds: localFederated } : {}),
        ...overrides,
      } as OperationContext;
    }

    async function seedDefaultAndSide(opts: { sideFederated?: boolean } = {}) {
      const sideConfig = JSON.stringify({ federated: opts.sideFederated === true });
      await engine.executeRaw(
        `INSERT INTO sources (id, name, local_path, config) VALUES ('side', 'side', $1, $2::jsonb)`,
        [sideRepo, sideConfig],
      );
      const putRes = await put_page.handler(await bareContext({ sourceId: 'default' }), {
        slug: 'notes/alpha-example',
        content: '---\ntitle: Alpha\n---\nHello alpha.\n',
      }) as Record<string, unknown>;
      expect(putRes.source_id).toBe('default');
    }

    test('soft-deleting the last live page in default keeps bare restore, put, get, and list on default without polluting side repo', async () => {
      await runBare(async () => {
        await seedDefaultAndSide({ sideFederated: false });

        // Soft-delete the only live page in default.
        const del = await delete_page.handler(await bareContext(), {
          slug: 'notes/alpha-example',
          force: true,
        }) as Record<string, unknown>;
        expect(del.status).toBe('soft_deleted');
        expect(del.source_id).toBe('default');

        // Primary routing read + snapshot read + implicit default all keep 'default'.
        const routingRows = await engine.listSourceRoutingRows();
        expect(routingRows.every(r => r.default_has_pages)).toBe(true);
        const resolved = await resolveSourceWithTier(engine, null, neutralCwd);
        expect(resolved).toMatchObject({ source_id: 'default', tier: 'seed_default' });
        expect(await resolveSourceId(engine, null, neutralCwd)).toBe('default');
        expect(await resolveImplicitDefaultSourceId(engine)).toBeNull();
        const snapResolved = await withRequestConfigSnapshot(engine, () => resolveSourceWithTier(engine, null, neutralCwd));
        expect(snapResolved).toEqual(resolved);

        // Bare get --include-deleted and list --include-deleted still see default's tombstone
        // even when side is non-federated.
        const tomb = await get_page.handler(await bareContext(), {
          slug: 'notes/alpha-example',
          include_deleted: true,
        }) as Record<string, unknown>;
        expect(tomb.source_id).toBe('default');
        expect(tomb.deleted_at).not.toBeNull();

        const listed = await list_pages.handler(await bareContext(), {
          include_deleted: true,
        }) as Array<Record<string, unknown>>;
        expect(listed.some(p => p.slug === 'notes/alpha-example' && p.source_id === 'default')).toBe(true);

        // Bare restore recovers the tombstone into default instead of failing page_not_found against side.
        const restored = await restore_page.handler(await bareContext(), {
          slug: 'notes/alpha-example',
          force: true,
        }) as Record<string, unknown>;
        expect(restored.status).toBe('restored');
        expect(restored.source_id).toBe('default');

        // Soft-delete again so default once more holds only a tombstone, then bare put must write to default.
        const delAgain = await delete_page.handler(await bareContext(), {
          slug: 'notes/alpha-example',
          force: true,
        }) as Record<string, unknown>;
        expect(delAgain.status).toBe('soft_deleted');

        const gamma = await put_page.handler(await bareContext(), {
          slug: 'notes/gamma-example',
          content: '---\ntitle: Gamma\n---\nNew gamma.\n',
        }) as Record<string, unknown>;
        expect(gamma.status).toBe('created_or_updated');
        expect(gamma.source_id).toBe('default');
        expect(existsSync(join(sideRepo, 'notes/gamma-example.md'))).toBe(false);
      });
    }, 60_000);

    test('bare delete --purge removes the tombstone from default, after which empty default restores sole_non_default fallback', async () => {
      await runBare(async () => {
        await seedDefaultAndSide({ sideFederated: true });

        await delete_page.handler(await bareContext(), { slug: 'notes/alpha-example', force: true });
        expect(await resolveSourceWithTier(engine, null, neutralCwd)).toMatchObject({
          source_id: 'default',
          tier: 'seed_default',
        });

        // Bare purge routes to default and removes the tombstone row physically.
        const purged = await delete_page.handler(await bareContext(), {
          slug: 'notes/alpha-example',
          purge: true,
          expected_revision: (await engine.readPageSnapshot('notes/alpha-example', { sourceId: 'default', includeDeleted: true }))!.revision,
        }) as Record<string, unknown>;
        expect(purged.status).toBe('purged');
        expect(purged.source_id).toBe('default');

        // Now default holds zero rows (live or soft-deleted): #1434 sole_non_default fires again.
        const routingRows = await engine.listSourceRoutingRows();
        expect(routingRows.every(r => !r.default_has_pages)).toBe(true);
        expect(await resolveSourceWithTier(engine, null, neutralCwd)).toMatchObject({
          source_id: 'side',
          tier: 'sole_non_default',
        });
      });
    }, 60_000);

    test('legacy fallback (listSourceRoutingRows failure) still honors soft-deleted default tombstones', async () => {
      await runBare(async () => {
        await seedDefaultAndSide({ sideFederated: false });
        await delete_page.handler(await bareContext(), { slug: 'notes/alpha-example', force: true });

        const legacyProxy = new Proxy(engine, {
          get(target, key) {
            if (key === 'listSourceRoutingRows') {
              return async () => { throw new Error('column "archived" does not exist'); };
            }
            const value = Reflect.get(target, key, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
        const resolved = await resolveSourceWithTier(legacyProxy, null, neutralCwd);
        expect(resolved).toMatchObject({ source_id: 'default', tier: 'seed_default' });

        // Capability refusal on the fallback probe propagates instead of silently auto-routing to side.
        const capRefusalProxy = new Proxy(engine, {
          get(target, key) {
            if (key === 'listSourceRoutingRows') {
              return async () => { throw new Error('column "archived" does not exist'); };
            }
            if (key === 'countSourcePages') {
              return async () => {
                throw Object.assign(new Error('engine_capability_missing: countSourcePages'), {
                  code: 'engine_capability_missing',
                });
              };
            }
            const value = Reflect.get(target, key, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
        await expect(resolveSourceWithTier(capRefusalProxy, null, neutralCwd)).rejects.toMatchObject({
          code: 'engine_capability_missing',
        });

        // Operational DB errors (timeout, lock, permission, AbortError, StatementDeadlineError) must NOT fail open to sole_non_default.
        for (const opErr of [
          Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }),
          Object.assign(new Error('could not obtain lock on relation "pages"'), { code: '55P03' }),
          Object.assign(new Error('permission denied for table pages'), { code: '42501' }),
          Object.assign(new Error('client went away'), { name: 'AbortError' }),
          Object.assign(new Error('statement deadline exceeded'), { name: 'StatementDeadlineError' }),
        ]) {
          const failingProxy = new Proxy(engine, {
            get(target, key) {
              if (key === 'listSourceRoutingRows') {
                return async () => { throw opErr; };
              }
              if (key === 'countSourcePages') {
                return async () => { throw opErr; };
              }
              const value = Reflect.get(target, key, target);
              return typeof value === 'function' ? value.bind(target) : value;
            },
          });
          await expect(resolveSourceWithTier(failingProxy, null, neutralCwd)).rejects.toBe(opErr);
          // MCP stdio degrades fail-closed to seed_default when resolution rejects, keeping --source-guard active.
          const mcpScope = await resolveMcpStdioSourceScope(failingProxy, neutralCwd);
          expect(mcpScope.sourceId).toBe('default');
          expect(mcpScope.tier).toBe('seed_default');
          expect(await sourceGuardBlocksWrite(engine, mcpScope.tier)).toBe(true);
        }

        // Legacy missing-schema probe error still keeps pre-guard sole_non_default routing.
        const missingPagesProxy = new Proxy(engine, {
          get(target, key) {
            if (key === 'listSourceRoutingRows') {
              return async () => { throw new Error('column "archived" does not exist'); };
            }
            if (key === 'countSourcePages') {
              return async () => { throw Object.assign(new Error('relation "pages" does not exist'), { code: '42P01' }); };
            }
            const value = Reflect.get(target, key, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
        expect(await resolveSourceWithTier(missingPagesProxy, null, neutralCwd)).toMatchObject({
          source_id: 'side',
          tier: 'sole_non_default',
        });

        // After purging the tombstone, legacy fallback (countSourcePages === 0) routes back to sole_non_default.
        await delete_page.handler(await bareContext(), { slug: 'notes/alpha-example', purge: true, expected_revision: (await engine.readPageSnapshot('notes/alpha-example', { sourceId: 'default', includeDeleted: true }))!.revision });
        expect(await resolveSourceWithTier(legacyProxy, null, neutralCwd)).toMatchObject({
          source_id: 'side',
          tier: 'sole_non_default',
        });
      });
    }, 60_000);

    test('explicit routing (--source, local_path, sources.default) and genuinely empty default fallback stay intact', async () => {
      await runBare(async () => {
        // Fresh empty default + sole local-path side -> sole_non_default fires.
        await engine.executeRaw(
          `INSERT INTO sources (id, name, local_path, config) VALUES ('side', 'side', $1, '{"federated": true}'::jsonb)`,
          [sideRepo],
        );
        expect(await resolveSourceWithTier(engine, null, neutralCwd)).toMatchObject({
          source_id: 'side',
          tier: 'sole_non_default',
        });

        // Write + soft-delete in default: explicit tiers still target side.
        await put_page.handler(await bareContext({ sourceId: 'default' }), {
          slug: 'notes/alpha-example',
          content: '---\ntitle: Alpha\n---\nHello.\n',
        });
        await delete_page.handler(await bareContext({ sourceId: 'default' }), {
          slug: 'notes/alpha-example',
          force: true,
        });

        expect(await resolveSourceWithTier(engine, 'side', neutralCwd)).toMatchObject({
          source_id: 'side',
          tier: 'flag',
        });
        expect(await resolveSourceWithTier(engine, null, sideRepo)).toMatchObject({
          source_id: 'side',
          tier: 'local_path',
        });
        await engine.setConfig('sources.default', 'side');
        expect(await resolveSourceWithTier(engine, null, neutralCwd)).toMatchObject({
          source_id: 'side',
          tier: 'brain_default',
        });
      });
    }, 60_000);

    test('MCP stdio resolution stays on default, --source-guard stays fail-closed, and remote=true confinement holds', async () => {
      await runBare(async () => {
        await seedDefaultAndSide({ sideFederated: false });
        await delete_page.handler(await bareContext(), { slug: 'notes/alpha-example', force: true });

        const scope = await resolveMcpStdioSourceScope(engine, neutralCwd);
        expect(scope.sourceId).toBe('default');
        expect(scope.tier).toBe('seed_default');
        // Soft-deleting the last live page in default must not flip tier to write-safe sole_non_default.
        expect(await sourceGuardBlocksWrite(engine, scope.tier)).toBe(true);

        const remoteCtx: OperationContext = {
          engine,
          config: { engine: kind, embedding_disabled: true },
          logger: { info() {}, warn() {}, error() {} },
          dryRun: false,
          remote: true,
          sourceId: scope.sourceId,
          ...(scope.localFederatedSourceIds ? { localFederatedSourceIds: scope.localFederatedSourceIds } : {}),
        } as OperationContext;

        // Remote caller bound to default cannot target side for restore or put.
        await expect(restore_page.handler(remoteCtx, {
          slug: 'notes/alpha-example',
          source_id: 'side',
          force: true,
        })).rejects.toMatchObject({ code: 'permission_denied' });
        await expect(put_page.handler(remoteCtx, {
          slug: 'notes/gamma-example',
          source_id: 'side',
          content: '---\ntitle: Gamma\n---\nDenied.\n',
        })).rejects.toMatchObject({ code: 'permission_denied' });
        expect(existsSync(join(sideRepo, 'notes/gamma-example.md'))).toBe(false);

        // Remote caller CAN restore its own tombstone in default.
        const restored = await restore_page.handler(remoteCtx, {
          slug: 'notes/alpha-example',
          force: true,
        }) as Record<string, unknown>;
        expect(restored.status).toBe('restored');
        expect(restored.source_id).toBe('default');
      });
    }, 60_000);
  });
}
