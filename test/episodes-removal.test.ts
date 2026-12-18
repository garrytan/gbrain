/**
 * Engineering episodes source-removal safeguards (unmanaged, CLI, expired archive,
 * preview, zero-page guard, cleanup-before-files, durable claim/enable races,
 * non-episode parity, old/partial schema handling, and downgrade FK backstop).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { withEnv } from './helpers/with-env.ts';
import {
  assessDestructiveImpact,
  checkDestructiveConfirmation,
  formatImpact,
  purgeExpiredSources,
  softDeleteSource,
} from '../src/core/destructive-guard.ts';
import { deleteSourceRow } from '../src/core/source-delete.ts';
import { addSource, defaultCloneDir, removeSource } from '../src/core/sources-ops.ts';
import { removeOwnedFolderThen } from '../src/core/owned-folder/remove.ts';
import { runSources } from '../src/commands/sources.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import {
  DEFAULT_EPISODE_CLEANUP_CLAIM_TTL_MS,
  EPISODE_CLEANUP_CLAIMS_TABLE,
  EPISODE_ENROLLMENTS_TABLE,
  EPISODE_REMOVAL_SCHEMA_SQL,
  EPISODE_REMOVAL_SCHEMA_STATEMENTS,
} from '../src/core/episodes/removal-schema.ts';
import {
  assertNoSourceCleanupClaimForEnableInTx,
  assertNoSourceCleanupClaimForIncarnationInTx,
  claimSourceCleanup,
  inspectSourceEpisodeEnrollments,
  readEpisodeRemovalSchemaState,
  releaseSourceCleanupClaim,
  verifyAndRenewSourceCleanupClaimInTx,
} from '../src/core/engine-sql/episode-removal.ts';

import { EPISODE_ENROLLMENT_SQL as TEST_EPISODE_ENROLLMENTS_DDL } from '../src/core/episodes/schema.ts';

async function installEpisodeTables(engine: PGLiteEngine): Promise<void> {
  await engine.executeRaw(TEST_EPISODE_ENROLLMENTS_DDL);
  for (const stmt of EPISODE_REMOVAL_SCHEMA_STATEMENTS) await engine.executeRaw(stmt);
}

async function dropEpisodeTables(engine: PGLiteEngine): Promise<void> {
  await engine.executeRaw(`DROP TABLE IF EXISTS ${EPISODE_CLEANUP_CLAIMS_TABLE}`);
  await engine.executeRaw('DROP TABLE IF EXISTS episode_evidence, episode_replay_seals');
  await engine.executeRaw(`DROP TABLE IF EXISTS ${EPISODE_ENROLLMENTS_TABLE}`);
}

async function seedSource(
  engine: PGLiteEngine,
  id: string,
  opts: { localPath?: string | null; config?: Record<string, unknown>; withPages?: number } = {},
): Promise<string> {
  const [row] = await engine.executeRaw<{ incarnation: string }>(
    `INSERT INTO sources (id, name, local_path, config)
     VALUES ($1, $1, $2, $3::text::jsonb)
     RETURNING incarnation::text AS incarnation`,
    [id, opts.localPath ?? null, JSON.stringify(opts.config ?? {})],
  );
  for (let i = 0; i < (opts.withPages ?? 0); i++) {
    await engine.executeRaw(
      `INSERT INTO pages (source_id, slug, type, title, compiled_truth)
       VALUES ($1, $2, 'note', $3, 'synthetic body')`,
      [id, `notes/page-${i}`, `Page ${i}`],
    );
  }
  return row.incarnation;
}

async function enrollSource(
  engine: PGLiteEngine,
  incarnation: string,
  opts: { epoch?: string; project?: string; tenant?: string; room?: string; mode?: string } = {},
): Promise<string> {
  const epoch = opts.epoch ?? `ep-${randomUUID().slice(0, 8)}`;
  await engine.executeRaw(
    `INSERT INTO episode_enrollments (source_incarnation, epoch, project, tenant, room, policy_hash, revision, removal_epoch, mode, state)
     VALUES ($1::uuid, $2, $3, $4, $5, 'hash-v1', 1, 0, $6, '{}'::jsonb)`,
    [incarnation, epoch, opts.project ?? 'demo-proj', opts.tenant ?? 'acme-example', opts.room ?? 'eng-room', opts.mode ?? 'enabled'],
  );
  return epoch;
}

async function releaseEnrollment(engine: PGLiteEngine, incarnation: string): Promise<void> {
  await engine.executeRaw('DELETE FROM episode_enrollments WHERE source_incarnation = $1::uuid', [incarnation]);
}

async function expireArchive(engine: PGLiteEngine, id: string): Promise<void> {
  await softDeleteSource(engine, id);
  await engine.executeRaw(
    `UPDATE sources
        SET archived_at = now() - INTERVAL '4 days',
            archive_expires_at = now() - INTERVAL '1 hour'
      WHERE id = $1`,
    [id],
  );
}

async function captureCliExit(fn: () => Promise<void>): Promise<{ exitCode: number | null; stdout: string; stderr: string; error: unknown }> {
  const out: string[] = [];
  const err: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  const origExit = process.exit;
  let exitCode: number | null = null;
  let caught: unknown = null;
  const EXIT_SENTINEL = Symbol('cli-exit');
  console.log = (...a: unknown[]) => { out.push(a.map(String).join(' ')); };
  console.error = (...a: unknown[]) => { err.push(a.map(String).join(' ')); };
  process.exit = ((code?: number) => {
    exitCode = code ?? 0;
    throw EXIT_SENTINEL;
  }) as never;
  try {
    await fn();
  } catch (e) {
    if (e !== EXIT_SENTINEL) caught = e;
  } finally {
    console.log = origLog;
    console.error = origErr;
    process.exit = origExit;
  }
  return { exitCode, stdout: out.join('\n'), stderr: err.join('\n'), error: caught };
}

describe('episode source-removal safeguards (PGLite)', () => {
  let engine: PGLiteEngine;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  }, 60_000);

  afterAll(async () => {
    await engine.disconnect();
  });

  beforeEach(async () => {
    await dropEpisodeTables(engine);
    await resetPgliteState(engine);
    await installEpisodeTables(engine);
  });

  describe('schema DDL & downgrade backstop', () => {
    test('EPISODE_REMOVAL_SCHEMA_SQL is idempotent and cascades claims when source deletes', async () => {
      for (const stmt of EPISODE_REMOVAL_SCHEMA_STATEMENTS) await engine.executeRaw(stmt);
      expect(await readEpisodeRemovalSchemaState(engine)).toBe('present');
      expect(DEFAULT_EPISODE_CLEANUP_CLAIM_TTL_MS).toBeGreaterThan(0);

      const inc = await seedSource(engine, 'ddl-cascade');
      const claimId = randomUUID();
      const claimed = await claimSourceCleanup(engine, {
        sourceId: 'ddl-cascade',
        claimId,
        operation: 'remove',
        holder: 'test:ddl',
      });
      expect(claimed.status).toBe('claimed');

      await engine.executeRaw('DELETE FROM sources WHERE id = $1', ['ddl-cascade']);
      const leftovers = await engine.executeRaw(
        'SELECT 1 FROM episode_source_cleanup_claims WHERE source_incarnation = $1::uuid',
        [inc],
      );
      expect(leftovers).toHaveLength(0);
    });

    test('downgrade backstop: unaware raw DELETE FROM sources fails with SQLSTATE 23503 while enrolled, succeeds after release', async () => {
      const inc = await seedSource(engine, 'downgrade-src');
      await enrollSource(engine, inc, { project: 'proj-downgrade' });

      let fkErr: unknown = null;
      try {
        await engine.executeRaw('DELETE FROM sources WHERE id = $1', ['downgrade-src']);
      } catch (e) {
        fkErr = e;
      }
      expect((fkErr as { code?: string })?.code).toBe('23503');
      expect(await engine.executeRaw('SELECT id FROM sources WHERE id = $1', ['downgrade-src'])).toHaveLength(1);

      await releaseEnrollment(engine, inc);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', ['downgrade-src']);
      expect(await engine.executeRaw('SELECT id FROM sources WHERE id = $1', ['downgrade-src'])).toHaveLength(0);
    });
  });

  describe('operator preview & zero-page guard', () => {
    test('zero-page episode-only source surfaces episode impact in preview and is never marked safe to remove', async () => {
      const inc = await seedSource(engine, 'ep-zero');
      const epoch = await enrollSource(engine, inc, { project: 'demo-proj', tenant: 'acme-example', room: 'eng-room', mode: 'enabled' });

      const impact = await assessDestructiveImpact(engine, 'ep-zero');
      expect(impact).not.toBeNull();
      expect(impact!.pageCount).toBe(0);
      expect(impact!.factCount).toBe(0);
      expect(impact!.episodeEnrollmentCount).toBe(1);
      expect(impact!.episodeEnrollments).toHaveLength(1);
      expect(impact!.episodeEnrollments![0]).toMatchObject({
        sourceId: 'ep-zero',
        sourceIncarnation: inc,
        epoch,
        project: 'demo-proj',
        tenant: 'acme-example',
        room: 'eng-room',
        mode: 'enabled',
      });
      expect(impact!.summary).not.toContain('safe to remove');
      expect(impact!.summary).toContain('episode enrollment');

      const rendered = formatImpact(impact!);
      expect(rendered).toContain('episode enrollment');
      expect(rendered).toContain('demo-proj');
      expect(rendered).toContain('gbrain episodes purge --source ep-zero --project demo-proj --preview --json');

      // Zero-page confirmation gate: neither bare call nor --yes bypasses an episode-only source.
      expect(checkDestructiveConfirmation(impact!, {})).not.toBeNull();
      expect(checkDestructiveConfirmation(impact!, { yes: true })).not.toBeNull();
      expect(checkDestructiveConfirmation(impact!, { dryRun: true })).toBeNull();
    });

    test('removeSource dryRun exposes episode enrollment impact and remedy; omits for non-episode source', async () => {
      const inc = await seedSource(engine, 'ep-dry');
      await enrollSource(engine, inc, { project: 'proj-dry' });
      await seedSource(engine, 'plain-dry');

      const epPreview = await removeSource(engine, { id: 'ep-dry', dryRun: true });
      expect(epPreview.dryRun).toBe(true);
      expect(epPreview.pages_deleted).toBe(0);
      expect(epPreview.episode_blocked).toBe(true);
      expect(epPreview.episode_enrollments).toHaveLength(1);
      expect(epPreview.episode_remedy).toContain('gbrain episodes purge --source ep-dry --project proj-dry --preview --json');

      const plainPreview = await removeSource(engine, { id: 'plain-dry', dryRun: true });
      expect(plainPreview.episode_blocked).toBeUndefined();
      expect(plainPreview.episode_enrollments).toBeUndefined();
      expect(plainPreview.episode_remedy).toBeUndefined();
    });

    test('zero-page episode-only source refuses removeSource with no flags, --yes, and --confirm-destructive across enabled/disabled/revoked modes', async () => {
      for (const mode of ['enabled', 'disabled', 'revoked']) {
        const id = `ep-mode-${mode}`;
        const inc = await seedSource(engine, id);
        await enrollSource(engine, inc, { project: 'proj-modes', mode });

        for (const opts of [{ id }, { id, yes: true }, { id, confirmDestructive: true }]) {
          let err: unknown = null;
          try {
            await removeSource(engine, opts);
          } catch (e) {
            err = e;
          }
          expect(err).toBeInstanceOf(OperationError);
          expect((err as OperationError).code).toBe('source_referenced');
          expect((err as OperationError).reason).toBe('episode_enrollment_active');
          expect((err as OperationError).suggestion).toContain(`gbrain episodes purge --source ${id} --project proj-modes --preview --json`);
          expect((err as OperationError).fix?.argv).toEqual([
            'gbrain', 'episodes', 'purge', '--source', id, '--project', 'proj-modes', '--preview', '--json',
          ]);
        }

        // Source still exists and no stray claim remains.
        expect(await engine.executeRaw('SELECT id FROM sources WHERE id = $1', [id])).toHaveLength(1);
        expect(await engine.executeRaw('SELECT 1 FROM episode_source_cleanup_claims WHERE source_incarnation = $1::uuid', [inc])).toHaveLength(0);
      }
    });
  });

  describe('source cleanup before files & CLI refusal', () => {
    test('removeSource keeps managed clone files intact when source is episode-enrolled', async () => {
      const home = mkdtempSync(join(tmpdir(), 'gb-ep-clone-'));
      try {
        await withEnv({ GBRAIN_HOME: home }, async () => {
          const cloneDir = defaultCloneDir('ep-clone');
          mkdirSync(cloneDir, { recursive: true });
          writeFileSync(join(cloneDir, 'sentinel.md'), 'must-stay-on-disk');
          const inc = await seedSource(engine, 'ep-clone', {
            localPath: cloneDir,
            config: { remote_url: 'https://github.com/example/ep-clone' },
          });
          await enrollSource(engine, inc, { project: 'proj-clone' });

          await expect(removeSource(engine, { id: 'ep-clone', confirmDestructive: true }))
            .rejects.toMatchObject({ code: 'source_referenced', reason: 'episode_enrollment_active' });

          expect(existsSync(join(cloneDir, 'sentinel.md'))).toBe(true);
          expect(await engine.executeRaw('SELECT id FROM sources WHERE id = $1', ['ep-clone'])).toHaveLength(1);

          // Once enrollment is purged, removal deletes DB row and then cleans managed clone dir.
          await releaseEnrollment(engine, inc);
          const removed = await removeSource(engine, { id: 'ep-clone', confirmDestructive: true });
          expect(removed.clone_removed).toBe(true);
          expect(existsSync(cloneDir)).toBe(false);
          expect(await engine.executeRaw('SELECT id FROM sources WHERE id = $1', ['ep-clone'])).toHaveLength(0);
        });
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    });

    test('removeSource keeps managed clone files intact when an active cleanup claim blocks removal', async () => {
      const home = mkdtempSync(join(tmpdir(), 'gb-ep-busy-clone-'));
      try {
        await withEnv({ GBRAIN_HOME: home }, async () => {
          const cloneDir = defaultCloneDir('ep-busy-clone');
          mkdirSync(cloneDir, { recursive: true });
          writeFileSync(join(cloneDir, 'sentinel.md'), 'must-stay-when-busy');
          const inc = await seedSource(engine, 'ep-busy-clone', {
            localPath: cloneDir,
            config: { remote_url: 'https://github.com/example/ep-busy-clone' },
          });
          const otherClaimId = randomUUID();
          const claimed = await claimSourceCleanup(engine, {
            sourceId: 'ep-busy-clone',
            claimId: otherClaimId,
            operation: 'remove',
            holder: 'test:other-remover',
          });
          expect(claimed.status).toBe('claimed');

          await expect(removeSource(engine, { id: 'ep-busy-clone', confirmDestructive: true }))
            .rejects.toMatchObject({ code: 'episodes_busy' });

          expect(existsSync(join(cloneDir, 'sentinel.md'))).toBe(true);
          expect(await engine.executeRaw('SELECT id FROM sources WHERE id = $1', ['ep-busy-clone'])).toHaveLength(1);
          await releaseSourceCleanupClaim(engine, { sourceIncarnation: inc, claimId: otherClaimId });
        });
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    });

    test('removeOwnedFolderThen refuses before executing deleteRow when source is episode-enrolled and releases claim on failure', async () => {
      const inc = await seedSource(engine, 'ep-owned');
      await enrollSource(engine, inc, { project: 'proj-owned' });
      let ranDelete = false;
      await expect(
        removeOwnedFolderThen(engine, 'ep-owned', {}, async () => {
          ranDelete = true;
          return true;
        }),
      ).rejects.toMatchObject({ code: 'source_referenced', reason: 'episode_enrollment_active' });
      expect(ranDelete).toBe(false);

      // Non-episode failure releases the durable claim so later enable/remove is unblocked.
      const inc2 = await seedSource(engine, 'ep-owned-fail');
      await expect(
        removeOwnedFolderThen(engine, 'ep-owned-fail', {}, async () => {
          throw new Error('simulated delete failure');
        }),
      ).rejects.toThrow('simulated delete failure');
      const remainingClaims = await engine.executeRaw(
        'SELECT 1 FROM episode_source_cleanup_claims WHERE source_incarnation = $1::uuid',
        [inc2],
      );
      expect(remainingClaims).toHaveLength(0);
    });

    test('CLI sources remove and sources purge <id> refuse enrolled 0-page sources with operator remedy and leave source intact', async () => {
      const inc = await seedSource(engine, 'ep-cli');
      await enrollSource(engine, inc, { project: 'proj-cli' });

      const rem = await captureCliExit(() => runSources(engine, ['remove', 'ep-cli', '--confirm-destructive']));
      expect(rem.exitCode).toBe(5);
      expect(rem.stderr).toContain('episode enrollment');
      expect(rem.stderr).toContain('gbrain episodes purge --source ep-cli --project proj-cli --preview --json');
      expect(await engine.executeRaw('SELECT id FROM sources WHERE id = $1', ['ep-cli'])).toHaveLength(1);

      const remYes = await captureCliExit(() => runSources(engine, ['remove', 'ep-cli', '--yes']));
      expect(remYes.exitCode).toBe(5);
      expect(await engine.executeRaw('SELECT id FROM sources WHERE id = $1', ['ep-cli'])).toHaveLength(1);

      await softDeleteSource(engine, 'ep-cli');
      const prg = await captureCliExit(() => runSources(engine, ['purge', 'ep-cli', '--confirm-destructive']));
      expect(prg.exitCode).toBe(5);
      expect(prg.stderr).toContain('gbrain episodes purge --source ep-cli --project proj-cli --preview --json');
      expect(await engine.executeRaw('SELECT id FROM sources WHERE id = $1', ['ep-cli'])).toHaveLength(1);

      // Release enrollment -> purge succeeds cleanly.
      await releaseEnrollment(engine, inc);
      const prgOk = await captureCliExit(() => runSources(engine, ['purge', 'ep-cli', '--confirm-destructive']));
      expect(prgOk.exitCode).toBeNull();
      expect(prgOk.error).toBeNull();
      expect(await engine.executeRaw('SELECT id FROM sources WHERE id = $1', ['ep-cli'])).toHaveLength(0);
    });

    test('deleteSourceRow refuses enrolled source with typed episode error and preserves non-episode deletes', async () => {
      const inc = await seedSource(engine, 'ep-direct');
      await enrollSource(engine, inc, { project: 'proj-direct' });

      await expect(deleteSourceRow(engine, 'ep-direct')).rejects.toMatchObject({
        code: 'source_referenced',
        reason: 'episode_enrollment_active',
      });
      expect(await engine.executeRaw('SELECT id FROM sources WHERE id = $1', ['ep-direct'])).toHaveLength(1);

      await releaseEnrollment(engine, inc);
      expect(await deleteSourceRow(engine, 'ep-direct')).toBe(true);
      expect(await engine.executeRaw('SELECT id FROM sources WHERE id = $1', ['ep-direct'])).toHaveLength(0);
    });
  });

  describe('expired archive purge safeguards', () => {
    test('purgeExpiredSources blocks enrolled expired source (keeping its files), purges unblocked sibling, and reports episode remedy', async () => {
      const home = mkdtempSync(join(tmpdir(), 'gb-ep-expired-'));
      try {
        await withEnv({ GBRAIN_HOME: home }, async () => {
          const epClone = defaultCloneDir('ep-exp-blocked-github');
          mkdirSync(epClone, { recursive: true });
          writeFileSync(join(epClone, 'keep.md'), 'keep-me');
          const incEp = await seedSource(engine, 'ep-exp-blocked', {
            localPath: epClone,
            config: { kind: 'github', gh_managed: true },
          });
          await enrollSource(engine, incEp, { project: 'proj-exp' });
          await expireArchive(engine, 'ep-exp-blocked');

          await seedSource(engine, 'ep-exp-free', { withPages: 1 });
          await expireArchive(engine, 'ep-exp-free');

          const res = await purgeExpiredSources(engine);
          expect(res.purged).toEqual(['ep-exp-free']);
          expect(res.blocked).toHaveLength(1);
          expect(res.blocked[0].id).toBe('ep-exp-blocked');
          expect(res.blocked[0].code).toBe('source_referenced');
          expect(res.blocked[0].reason).toContain('episode');
          expect(res.blocked[0].reason).not.toContain('oauth_client');
          expect(res.blocked[0].fix?.command).toContain('gbrain episodes purge --source ep-exp-blocked --project proj-exp --preview --json');

          // Enrolled expired source + its managed clone survive untouched.
          expect(existsSync(join(epClone, 'keep.md'))).toBe(true);
          expect(await engine.executeRaw('SELECT id FROM sources WHERE id = $1', ['ep-exp-blocked'])).toHaveLength(1);

          // After explicit episode purge releases the binding, next expired sweep removes both row and clone.
          await releaseEnrollment(engine, incEp);
          const res2 = await purgeExpiredSources(engine);
          expect(res2.purged).toEqual(['ep-exp-blocked']);
          expect(res2.blocked).toEqual([]);
          expect(existsSync(epClone)).toBe(false);
        });
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    });

    test('purgeExpiredSources skips busy claimed source with episodes_busy and continues sweeping other expired sources', async () => {
      const incBusy = await seedSource(engine, 'ep-exp-busy');
      await expireArchive(engine, 'ep-exp-busy');
      const otherClaim = randomUUID();
      expect((await claimSourceCleanup(engine, {
        sourceId: 'ep-exp-busy',
        claimId: otherClaim,
        operation: 'remove',
        holder: 'test:concurrent',
      })).status).toBe('claimed');

      await seedSource(engine, 'ep-exp-other');
      await expireArchive(engine, 'ep-exp-other');

      const res = await purgeExpiredSources(engine);
      expect(res.purged).toEqual(['ep-exp-other']);
      expect(res.blocked).toHaveLength(1);
      expect(res.blocked[0]).toMatchObject({ id: 'ep-exp-busy', code: 'episodes_busy' });

      await releaseSourceCleanupClaim(engine, { sourceIncarnation: incBusy, claimId: otherClaim });
    });
  });

  describe('durable claim & enable interlock races (both race orders + crash recovery)', () => {
    test('race order 1: enable wins first -> cleanup claim sees enrollment and refuses without writing a claim', async () => {
      const inc = await seedSource(engine, 'race-enable-first');

      await engine.transaction(async (tx) => {
        const check = await assertNoSourceCleanupClaimForEnableInTx(tx, { sourceId: 'race-enable-first' });
        expect(check).toEqual({ ok: true, sourceIncarnation: inc });
        await tx.executeRaw(
          `INSERT INTO episode_enrollments (source_incarnation, epoch, project, tenant, room, policy_hash, revision, removal_epoch, mode, state)
           VALUES ($1::uuid, 'ep-race-1', 'proj-r1', 'acme-example', 'room-r1', 'h1', 1, 0, 'enabled', '{}'::jsonb)`,
          [inc],
        );
      });

      const claimRes = await claimSourceCleanup(engine, {
        sourceId: 'race-enable-first',
        claimId: randomUUID(),
        operation: 'remove',
        holder: 'test:race1',
      });
      expect(claimRes.status).toBe('enrolled');
      if (claimRes.status === 'enrolled') {
        expect(claimRes.enrollment.project).toBe('proj-r1');
      }
      expect(await engine.executeRaw('SELECT 1 FROM episode_source_cleanup_claims WHERE source_incarnation = $1::uuid', [inc])).toHaveLength(0);
    });

    test('race order 2: cleanup claim wins first -> concurrent enable refuses with cleanup_claimed; delete cascades claim', async () => {
      const inc = await seedSource(engine, 'race-claim-first');
      const claimId = randomUUID();

      const claimRes = await claimSourceCleanup(engine, {
        sourceId: 'race-claim-first',
        claimId,
        operation: 'remove',
        holder: 'test:race2',
      });
      expect(claimRes.status).toBe('claimed');

      await engine.transaction(async (tx) => {
        const check = await assertNoSourceCleanupClaimForEnableInTx(tx, { sourceId: 'race-claim-first' });
        expect(check.ok).toBe(false);
        if (!check.ok) {
          expect(check.reason).toBe('cleanup_claimed');
          if (check.reason !== 'cleanup_claimed') throw new Error('missing cleanup claim');
          expect(check.sourceIncarnation).toBe(inc);
          expect(check.claim?.claimId).toBe(claimId);
        }
        // Incarnation-level helper gives identical refusal when caller already locked sources FOR UPDATE.
        const incCheck = await assertNoSourceCleanupClaimForIncarnationInTx(tx, inc);
        expect(incCheck.ok).toBe(false);
      });

      // Verify claim still held in delete tx and delete cascades it.
      await engine.transaction(async (tx) => {
        const v = await verifyAndRenewSourceCleanupClaimInTx(tx, {
          sourceId: 'race-claim-first',
          sourceIncarnation: inc,
          claimId,
        });
        expect(v.status).toBe('held');
        await deleteSourceRow(tx, 'race-claim-first', { claim: { sourceIncarnation: inc, claimId } });
      });

      expect(await engine.executeRaw('SELECT id FROM sources WHERE id = $1', ['race-claim-first'])).toHaveLength(0);
      expect(await engine.executeRaw('SELECT 1 FROM episode_source_cleanup_claims WHERE source_incarnation = $1::uuid', [inc])).toHaveLength(0);
    });

    test('crash recovery & freeze safety: expired claim is reaped by enable; frozen remover fails claim_lost and never deletes new enrollment', async () => {
      const inc = await seedSource(engine, 'race-crash-lease');
      const staleClaimId = randomUUID();

      const first = await claimSourceCleanup(engine, {
        sourceId: 'race-crash-lease',
        claimId: staleClaimId,
        operation: 'remove',
        holder: 'test:crashed',
        ttlMs: 1000,
      });
      expect(first.status).toBe('claimed');

      // Backdate expires_at to simulate lease expiry after a crashed/frozen remover.
      await engine.executeRaw(
        `UPDATE episode_source_cleanup_claims SET claimed_at = now() - INTERVAL '5 minutes', expires_at = now() - INTERVAL '1 second' WHERE source_incarnation = $1::uuid`,
        [inc],
      );

      // Enable reaps expired claim atomically and enrolls the source.
      await engine.transaction(async (tx) => {
        const check = await assertNoSourceCleanupClaimForEnableInTx(tx, { sourceId: 'race-crash-lease' });
        expect(check).toEqual({ ok: true, sourceIncarnation: inc });
        await tx.executeRaw(
          `INSERT INTO episode_enrollments (source_incarnation, epoch, project, tenant, room, policy_hash, revision, removal_epoch, mode, state)
           VALUES ($1::uuid, 'ep-reaped', 'proj-reaped', 'acme-example', 'room-reaped', 'h1', 1, 0, 'enabled', '{}'::jsonb)`,
          [inc],
        );
      });

      // Frozen remover wakes up with its old claimId -> rejected, never deletes source!
      await expect(
        deleteSourceRow(engine, 'race-crash-lease', { claim: { sourceIncarnation: inc, claimId: staleClaimId } }),
      ).rejects.toMatchObject({ code: 'source_referenced', reason: 'episode_enrollment_active' });
      expect(await engine.executeRaw('SELECT id FROM sources WHERE id = $1', ['race-crash-lease'])).toHaveLength(1);
    });

    test('frozen remover with expired claim reclaimed by another remover fails claim_lost and stale release never drops active holder', async () => {
      const inc = await seedSource(engine, 'race-reclaim');
      const claim1 = randomUUID();
      const claim2 = randomUUID();

      expect((await claimSourceCleanup(engine, { sourceId: 'race-reclaim', claimId: claim1, operation: 'remove', holder: 'test:r1' })).status).toBe('claimed');
      await engine.executeRaw(
        `UPDATE episode_source_cleanup_claims SET claimed_at = now() - INTERVAL '5 minutes', expires_at = now() - INTERVAL '1 second' WHERE source_incarnation = $1::uuid`,
        [inc],
      );

      // Second remover reclaims expired lease cleanly.
      const reclaimed = await claimSourceCleanup(engine, { sourceId: 'race-reclaim', claimId: claim2, operation: 'remove', holder: 'test:r2' });
      expect(reclaimed.status).toBe('claimed');

      // Stale release of claim1 deletes nothing; claim2 stays intact.
      expect(await releaseSourceCleanupClaim(engine, { sourceIncarnation: inc, claimId: claim1 })).toBe(false);

      // Stale remover 1 attempting deleteSourceRow with claim1 fails claim_lost.
      await expect(
        deleteSourceRow(engine, 'race-reclaim', { claim: { sourceIncarnation: inc, claimId: claim1 } }),
      ).rejects.toMatchObject({ code: 'source_changed', reason: 'episode_cleanup_claim_lost' });

      // Active holder claim2 succeeds.
      expect(await deleteSourceRow(engine, 'race-reclaim', { claim: { sourceIncarnation: inc, claimId: claim2 } })).toBe(true);
    });

    test('incarnation scoping: same source id re-added after delete gets clean slate; enable refuses archived source', async () => {
      const inc1 = await seedSource(engine, 'reused-id');
      const claim1 = randomUUID();
      expect((await claimSourceCleanup(engine, { sourceId: 'reused-id', claimId: claim1, operation: 'remove', holder: 'test:inc1' })).status).toBe('claimed');
      expect(await deleteSourceRow(engine, 'reused-id', { claim: { sourceIncarnation: inc1, claimId: claim1 } })).toBe(true);

      const inc2 = await seedSource(engine, 'reused-id');
      expect(inc2).not.toBe(inc1);
      expect(await releaseSourceCleanupClaim(engine, { sourceIncarnation: inc1, claimId: claim1 })).toBe(false);

      await engine.transaction(async (tx) => {
        expect(await assertNoSourceCleanupClaimForEnableInTx(tx, { sourceId: 'reused-id' }))
          .toEqual({ ok: true, sourceIncarnation: inc2 });
      });

      // Archived source is refused by enable interlock.
      await softDeleteSource(engine, 'reused-id');
      await engine.transaction(async (tx) => {
        const res = await assertNoSourceCleanupClaimForEnableInTx(tx, { sourceId: 'reused-id' });
        expect(res).toEqual({ ok: false, reason: 'archived', sourceIncarnation: inc2 });
      });
    });
  });

  describe('non-episode parity & old/partial schema handling', () => {
    test('non-episode source removal preserves original behavior (zero-page empty source removes cleanly)', async () => {
      await seedSource(engine, 'plain-empty');
      const impact = await assessDestructiveImpact(engine, 'plain-empty');
      expect(impact!.episodeEnrollmentCount).toBe(0);
      expect(impact!.summary).toContain('safe to remove');
      expect(formatImpact(impact!)).not.toContain('episode enrollment');
      expect(checkDestructiveConfirmation(impact!, {})).toBeNull();
      expect(checkDestructiveConfirmation(impact!, { yes: true })).toBeNull();

      const res = await removeSource(engine, { id: 'plain-empty' });
      expect(res.id).toBe('plain-empty');
      expect(res.pages_deleted).toBe(0);
      expect(await engine.executeRaw('SELECT id FROM sources WHERE id = $1', ['plain-empty'])).toHaveLength(0);
    });

    test('pre-episodes old schema (both tables absent) preserves original removal behavior without 25P02 in transactions', async () => {
      await dropEpisodeTables(engine);
      expect(await readEpisodeRemovalSchemaState(engine)).toBe('absent');

      await seedSource(engine, 'old-schema-src');
      expect(await inspectSourceEpisodeEnrollments(engine, 'old-schema-src')).toEqual([]);

      const impact = await assessDestructiveImpact(engine, 'old-schema-src');
      expect(impact!.episodeEnrollmentCount).toBe(0);
      expect(impact!.summary).toContain('safe to remove');

      // Works inside an open transaction without aborting it (no 25P02).
      await engine.transaction(async (tx) => {
        expect(await deleteSourceRow(tx, 'old-schema-src')).toBe(true);
      });
      expect(await engine.executeRaw('SELECT id FROM sources WHERE id = $1', ['old-schema-src'])).toHaveLength(0);
    });

    test('partial/broken schema (only episode_enrollments or only claims table present) fails closed with migrations_pending', async () => {
      await seedSource(engine, 'partial-schema-src');

      // Case 1: episode_enrollments exists, claims table missing -> must refuse (never skip interlock!).
      await engine.executeRaw(`DROP TABLE IF EXISTS ${EPISODE_CLEANUP_CLAIMS_TABLE}`);
      expect(await readEpisodeRemovalSchemaState(engine)).toBe('partial');

      await expect(removeSource(engine, { id: 'partial-schema-src', confirmDestructive: true }))
        .rejects.toMatchObject({ code: 'migrations_pending' });
      await expect(deleteSourceRow(engine, 'partial-schema-src'))
        .rejects.toMatchObject({ code: 'migrations_pending' });
      expect(await engine.executeRaw('SELECT id FROM sources WHERE id = $1', ['partial-schema-src'])).toHaveLength(1);

      // Case 2: claims table exists, episode_enrollments missing -> must also refuse.
      await dropEpisodeTables(engine);
      for (const stmt of EPISODE_REMOVAL_SCHEMA_STATEMENTS) await engine.executeRaw(stmt);
      expect(await readEpisodeRemovalSchemaState(engine)).toBe('partial');

      await expect(removeSource(engine, { id: 'partial-schema-src', confirmDestructive: true }))
        .rejects.toMatchObject({ code: 'migrations_pending' });
      expect(await engine.executeRaw('SELECT id FROM sources WHERE id = $1', ['partial-schema-src'])).toHaveLength(1);
    });

    test('non-missing-table DB errors propagate loudly (never swallowed as unenrolled)', async () => {
      const brokenExec = {
        executeRaw: async <T>(sql: string): Promise<T[]> => {
          if (sql.includes('to_regclass')) return [{ enrollments: true, claims: true } as T];
          throw Object.assign(new Error('permission denied for table episode_enrollments'), { code: '42501' });
        },
      };
      await expect(inspectSourceEpisodeEnrollments(brokenExec, 'any')).rejects.toThrow('permission denied');
    });

    test('claimSourceCleanup and in-tx inspection complete without deadlocking when PGLite engine.executeRaw is wrapped with .bind(engine)', async () => {
      const inc = await seedSource(engine, 'bound-spy-src');
      const claimId = randomUUID();
      const orig = engine.executeRaw.bind(engine);
      let outerCalls = 0;
      engine.executeRaw = (async (sql: string, params?: unknown[]) => {
        outerCalls += 1;
        return orig(sql, params);
      }) as typeof engine.executeRaw;
      try {
        const res = await claimSourceCleanup(engine, {
          sourceId: 'bound-spy-src',
          expectedIncarnation: inc,
          claimId,
          operation: 'remove',
          holder: 'test-holder',
        });
        expect(res.status).toBe('claimed');
        await engine.transaction(async (tx) => {
          expect(await inspectSourceEpisodeEnrollments(tx, 'bound-spy-src')).toEqual([]);
        });
        const callsBeforeRelease = outerCalls;
        expect(await releaseSourceCleanupClaim(engine, { sourceIncarnation: inc, claimId })).toBe(true);
        expect(outerCalls).toBeGreaterThan(callsBeforeRelease);
      } finally {
        delete (engine as Partial<typeof engine>).executeRaw;
      }
    });
  });
});
