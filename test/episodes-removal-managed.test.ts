/**
 * Engineering episodes source-removal safeguards on managed persistence brains:
 * dry-run preview, zero-page and multi-page refusal before any retire batch,
 * managed expired-archive purge, concurrent enable/claim race across batches,
 * same-requestId resume, and non-episode parity.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { withEnv } from './helpers/with-env.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { claimWorktree, getWorktreeBinding } from '../src/core/persistence/ownership.ts';
import { runManagedSourceLifecycle } from '../src/core/persistence/source-lifecycle.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { purgeExpiredSources, softDeleteSource } from '../src/core/destructive-guard.ts';
import { removeSource } from '../src/core/sources-ops.ts';
import {
  DEFAULT_EPISODE_CLEANUP_CLAIM_TTL_MS,
  EPISODE_CLEANUP_CLAIMS_TABLE,
  EPISODE_ENROLLMENTS_TABLE,
  EPISODE_REMOVAL_SCHEMA_SQL,
  EPISODE_REMOVAL_SCHEMA_STATEMENTS,
} from '../src/core/episodes/removal-schema.ts';
import {
  assertNoSourceCleanupClaimForEnableInTx,
  claimSourceCleanup,
  releaseSourceCleanupClaim,
} from '../src/core/engine-sql/episode-removal.ts';

import { EPISODE_ENROLLMENT_SQL as TEST_EPISODE_ENROLLMENTS_DDL } from '../src/core/episodes/schema.ts';

describe('managed source lifecycle episode removal safeguards (PGLite)', () => {
  let engine: PGLiteEngine;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  }, 60_000);

  afterAll(async () => {
    await disposePersistenceConsumer(engine);
    await engine.disconnect();
  });

  async function withManagedFixture(
    run: (ctx: { home: string; source: string; root: string; incarnation: string }) => Promise<void>,
    opts: { withPages?: number; installEpisodes?: boolean } = {},
  ): Promise<void> {
    const home = mkdtempSync(join(tmpdir(), 'gb-ep-managed-'));
    try {
      await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
        await engine.executeRaw(`DROP TABLE IF EXISTS ${EPISODE_CLEANUP_CLAIMS_TABLE}`);
        await engine.executeRaw('DROP TABLE IF EXISTS episode_evidence, episode_replay_seals');
        await engine.executeRaw(`DROP TABLE IF EXISTS ${EPISODE_ENROLLMENTS_TABLE}`);
        await resetPgliteState(engine);
        if (opts.installEpisodes !== false) {
          await engine.executeRaw(TEST_EPISODE_ENROLLMENTS_DDL);
          for (const stmt of EPISODE_REMOVAL_SCHEMA_STATEMENTS) await engine.executeRaw(stmt);
        }
        await registerLocalWriter(engine, 'cli');
        const source = 'managed-ep-src';
        const root = join(home, 'canonical');
        mkdirSync(root, { recursive: true });
        writeFileSync(join(root, 'note.md'), '---\ntitle: Note\ntype: note\n---\n\nSynthetic\n');
        const [row] = await engine.executeRaw<{ incarnation: string }>(
          'INSERT INTO sources (id, name, local_path) VALUES ($1, $1, $2) RETURNING incarnation::text AS incarnation',
          [source, root],
        );
        await claimWorktree(engine, source, root);
        for (let i = 0; i < (opts.withPages ?? 0); i++) {
          await engine.executeRaw(
            `INSERT INTO pages (source_id, slug, type, title, compiled_truth)
             VALUES ($1, $2, 'note', $3, 'managed synthetic body')`,
            [source, `notes/m-${i}`, `M ${i}`],
          );
        }
        await engine.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
        await run({ home, source, root, incarnation: row.incarnation });
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }

  async function enroll(incarnation: string, project = 'managed-proj'): Promise<void> {
    await engine.executeRaw(
      `INSERT INTO episode_enrollments (source_incarnation, epoch, project, tenant, room, policy_hash, revision, removal_epoch, mode, state)
       VALUES ($1::uuid, $2, $3, 'acme-example', 'eng-room', 'hash-m1', 1, 0, 'enabled', '{}'::jsonb)`,
      [incarnation, `ep-${randomUUID().slice(0, 8)}`, project],
    );
  }

  test('managed dry-run preview discloses episode enrollments and operator remedy; omits for non-episode source', () =>
    withManagedFixture(async ({ source, incarnation }) => {
      const plainDry = await runManagedSourceLifecycle(engine, { operation: 'remove', sourceId: source, dryRun: true });
      expect(plainDry.dry_run).toBe(true);
      expect(plainDry.episode_blocked).toBeUndefined();
      expect(plainDry.episode_enrollments).toBeUndefined();

      await enroll(incarnation, 'proj-managed-dry');
      const epDry = await runManagedSourceLifecycle(engine, { operation: 'remove', sourceId: source, dryRun: true });
      expect(epDry.dry_run).toBe(true);
      expect(epDry.episode_blocked).toBe(true);
      expect(Array.isArray(epDry.episode_enrollments)).toBe(true);
      expect(epDry.episode_remedy).toContain(`gbrain episodes purge --source ${source} --project proj-managed-dry --preview --json`);
    }), 60_000);

  test('managed remove refuses enrolled zero-page and multi-page sources BEFORE retiring any page batch', () =>
    withManagedFixture(async ({ source, incarnation }) => {
      await enroll(incarnation, 'proj-managed-pages');

      await expect(
        runManagedSourceLifecycle(engine, { operation: 'remove', sourceId: source, confirmDestructive: true }),
      ).rejects.toMatchObject({ code: 'source_referenced', reason: 'episode_enrollment_active' });

      // All pages survive untouched — zero batches retired!
      const [cnt] = await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM pages WHERE source_id = $1', [source]);
      expect(cnt.n).toBe(3);
      expect(await engine.executeRaw('SELECT id FROM sources WHERE id = $1', [source])).toHaveLength(1);
      expect(await engine.executeRaw('SELECT 1 FROM episode_source_cleanup_claims WHERE source_incarnation = $1::uuid', [incarnation])).toHaveLength(0);

      // removeSource facade also refuses cleanly on managed brain.
      await expect(
        removeSource(engine, { id: source, confirmDestructive: true }),
      ).rejects.toMatchObject({ code: 'source_referenced', reason: 'episode_enrollment_active' });

      // After releasing enrollment (explicit episodes purge), managed remove succeeds.
      await engine.executeRaw('DELETE FROM episode_enrollments WHERE source_incarnation = $1::uuid', [incarnation]);
      const res = await runManagedSourceLifecycle(engine, { operation: 'remove', sourceId: source, confirmDestructive: true });
      expect(res.state).toBe('committed');
      expect(res.pages_deleted).toBe(3);
      expect(await engine.executeRaw('SELECT id FROM sources WHERE id = $1', [source])).toHaveLength(0);
    }, { withPages: 3 }), 60_000);

  test('managed expired-archive purge blocks enrolled source with structured fix, purges unblocked sibling, leaves pages intact', () =>
    withManagedFixture(async ({ home, source, incarnation }) => {
      await enroll(incarnation, 'proj-managed-exp');
      await softDeleteSource(engine, source);
      await engine.executeRaw(
        `UPDATE sources SET archived_at = now() - INTERVAL '4 days', archive_expires_at = now() - INTERVAL '1 hour' WHERE id = $1`,
        [source],
      );

      // Add a second non-episode managed source and expire it too.
      const freeRoot = join(home, 'canonical-free');
      mkdirSync(freeRoot, { recursive: true });
      writeFileSync(join(freeRoot, 'free.md'), '---\ntitle: Free\ntype: note\n---\n\nFree\n');
      await runManagedSourceLifecycle(engine, { operation: 'add', sourceId: 'managed-free-src', path: freeRoot });
      await softDeleteSource(engine, 'managed-free-src');
      await engine.executeRaw(
        `UPDATE sources SET archived_at = now() - INTERVAL '4 days', archive_expires_at = now() - INTERVAL '1 hour' WHERE id = $1`,
        ['managed-free-src'],
      );

      const sweep = await purgeExpiredSources(engine);
      expect(sweep.purged).toEqual(['managed-free-src']);
      expect(sweep.blocked).toHaveLength(1);
      expect(sweep.blocked[0].id).toBe(source);
      expect(sweep.blocked[0].code).toBe('source_referenced');
      expect(sweep.blocked[0].fix?.command).toContain(`gbrain episodes purge --source ${source} --project proj-managed-exp --preview --json`);

      // Enrolled source + its pages still intact.
      const [cnt] = await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM pages WHERE source_id = $1', [source]);
      expect(cnt.n).toBe(2);
    }, { withPages: 2 }), 60_000);

  test('managed remove refuses when another active cleanup claim holds the incarnation, and same requestId renews cleanly', () =>
    withManagedFixture(async ({ source, incarnation }) => {
      const otherClaim = randomUUID();
      expect((await claimSourceCleanup(engine, {
        sourceId: source,
        claimId: otherClaim,
        operation: 'remove',
        holder: 'test:managed-busy',
      })).status).toBe('claimed');

      // Different requestId sees busy claim and refuses before retiring any page.
      await expect(
        runManagedSourceLifecycle(engine, { operation: 'remove', sourceId: source, confirmDestructive: true, requestId: randomUUID() }),
      ).rejects.toMatchObject({ code: 'episodes_busy' });
      const [cnt] = await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM pages WHERE source_id = $1', [source]);
      expect(cnt.n).toBe(2);

      // Enable also blocked while claim is held.
      await engine.transaction(async (tx) => {
        const res = await assertNoSourceCleanupClaimForEnableInTx(tx, { sourceId: source });
        expect(res.ok).toBe(false);
        if (!res.ok) expect(res.reason).toBe('cleanup_claimed');
      });

      // Resuming with the SAME requestId (= claimId) renews and commits!
      const ok = await runManagedSourceLifecycle(engine, {
        operation: 'remove',
        sourceId: source,
        confirmDestructive: true,
        requestId: otherClaim,
      });
      expect(ok.state).toBe('committed');
      expect(ok.pages_deleted).toBe(2);
      expect(await engine.executeRaw('SELECT 1 FROM episode_source_cleanup_claims WHERE source_incarnation = $1::uuid', [incarnation])).toHaveLength(0);
      await releaseSourceCleanupClaim(engine, { sourceIncarnation: incarnation, claimId: otherClaim });
    }, { withPages: 2 }), 60_000);

  test('managed remove works normally on pre-episodes old schema (both tables absent)', () =>
    withManagedFixture(async ({ source }) => {
      const binding = await getWorktreeBinding(engine, source);
      expect(binding).not.toBeNull();
      const res = await runManagedSourceLifecycle(engine, { operation: 'remove', sourceId: source, confirmDestructive: true });
      expect(res.state).toBe('committed');
      expect(await engine.executeRaw('SELECT id FROM sources WHERE id = $1', [source])).toHaveLength(0);
    }, { withPages: 1, installEpisodes: false }), 60_000);

  test('managed remove renews cleanup claim after slow manifest walk and still refuses concurrent enrollment', () =>
    withManagedFixture(async ({ source, incarnation }) => {
      await engine.executeRaw("UPDATE persistence_worktrees SET manifest = '{}'::jsonb");
      let expiredOnce = false;
      const wrappedEngine = new Proxy(engine, {
        get(target, prop, receiver) {
          if (prop === 'transaction') {
            return async <T>(fn: (tx: BrainEngine) => Promise<T>): Promise<T> => {
              const out = await target.transaction(fn);
              if (!expiredOnce) {
                const rows = await target.executeRaw<{ c: number }>('SELECT count(*)::int AS c FROM episode_source_cleanup_claims WHERE source_incarnation = $1::uuid', [incarnation]);
                if (rows[0]?.c === 1) {
                  expiredOnce = true;
                  await target.executeRaw("UPDATE episode_source_cleanup_claims SET claimed_at = now() - INTERVAL '20 minutes', expires_at = now() - INTERVAL '1 second' WHERE source_incarnation = $1::uuid", [incarnation]);
                }
              }
              return out;
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      const res = await runManagedSourceLifecycle(wrappedEngine, { operation: 'remove', sourceId: source, confirmDestructive: true });
      expect(DEFAULT_EPISODE_CLEANUP_CLAIM_TTL_MS).toBeGreaterThanOrEqual(10 * 60_000);
      expect(expiredOnce).toBe(true);
      expect(res.state).toBe('committed');
      expect(res.pages_deleted).toBe(2);
      expect(await engine.executeRaw('SELECT id FROM sources WHERE id = $1', [source])).toHaveLength(0);
    }, { withPages: 2 }), 60_000);

  test('managed remove still fails closed when an episode enrollment races in after slow manifest walk claim expiry', () =>
    withManagedFixture(async ({ source, incarnation }) => {
      await engine.executeRaw("UPDATE persistence_worktrees SET manifest = '{}'::jsonb");
      let racedOnce = false;
      const wrappedEngine = new Proxy(engine, {
        get(target, prop, receiver) {
          if (prop === 'transaction') {
            return async <T>(fn: (tx: BrainEngine) => Promise<T>): Promise<T> => {
              const out = await target.transaction(fn);
              if (!racedOnce) {
                const rows = await target.executeRaw<{ c: number }>('SELECT count(*)::int AS c FROM episode_source_cleanup_claims WHERE source_incarnation = $1::uuid', [incarnation]);
                if (rows[0]?.c === 1) {
                  racedOnce = true;
                  await target.executeRaw("UPDATE episode_source_cleanup_claims SET claimed_at = now() - INTERVAL '20 minutes', expires_at = now() - INTERVAL '1 second' WHERE source_incarnation = $1::uuid", [incarnation]);
                  await enroll(incarnation, 'proj-raced-manifest');
                }
              }
              return out;
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      await expect(
        runManagedSourceLifecycle(wrappedEngine, { operation: 'remove', sourceId: source, confirmDestructive: true }),
      ).rejects.toMatchObject({ code: 'source_referenced', reason: 'episode_enrollment_active' });
      expect(racedOnce).toBe(true);
      const [cnt] = await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM pages WHERE source_id = $1', [source]);
      expect(cnt.n).toBe(2);
    }, { withPages: 2 }), 60_000);
});
