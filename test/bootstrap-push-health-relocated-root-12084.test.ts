/**
 * #12084: two halves of the relocated-worktree bootstrap_push_health bug:
 *   1. `relocatePhysicalRoot` (and `cleanupRetiredManagedMarkers` for hosts that
 *      already relocated on an older build) must retire stale
 *      `persistence/managed-roots/<brain>.<hash>.json` records for the old path
 *      so an enclosing parent repo is no longer classified as managed.
 *   2. Doctor `bootstrap_push_health` must recognize when a historical
 *      `writer_coordinator_required` refusal on a dirty parent repo whose
 *      managed child moved away has been superseded by a live healthy writer on
 *      the relocated canonical worktree matching its origin — while strictly
 *      preserving #6083 fail-closed warnings whenever the refusal is still
 *      active, non-coordinator, offline, unverified, or the current canonical
 *      worktree is unhealthy or out of sync with origin.
 */
import { describe, expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { bootstrapDoctorChecks } from '../src/commands/doctor/bootstrap-checks.ts';
import { configDir } from '../src/core/config.ts';
import { pushStatusPathForRoot } from '../src/core/workspace-push.ts';
import { isManagedFilesystemPath, refreshManagedFilesystemRoots } from '../src/core/persistence/filesystem-guard.ts';
import { localHostId } from '../src/core/persistence/identity.ts';
import { claimWorktree, getWorktreeBinding } from '../src/core/persistence/ownership.ts';
import { physicalRootReservationPath } from '../src/core/persistence/physical-root-record.ts';
import { recordManagedRoots, relocateManagedRootRecords } from '../src/core/persistence/root-registry.ts';
import { runManagedSourceLifecycle } from '../src/core/persistence/source-lifecycle.ts';
import { runPersistenceAdministration } from '../src/core/persistence/administration.ts';
import { writerAdminState } from '../src/core/persistence/admin-intent.ts';
import { cleanupRetiredManagedMarkers } from '../src/core/persistence/deactivation.ts';
import { activateSharedSkillPersistence } from '../src/core/persistence/skill-activation.ts';
import { startConsumerHeartbeat, type ConsumerHeartbeat } from '../src/core/persistence/consumer-heartbeat.ts';
import { declarePersistenceProtocol } from '../src/core/persistence/protocol.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { makeGitFixture } from './helpers/git-fixture.ts';

const T = 120_000;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

async function initGitRepoWithOrigin(dir: string, bareOrigin: string, fileName = 'note.md'): Promise<void> {
  mkdirSync(dir, { recursive: true });
  await makeGitFixture(dir);
  git(dir, 'branch', '-M', 'main');
  writeFileSync(join(dir, fileName), '# Fixture note\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'initial');
  git(dirname(bareOrigin), 'init', '--bare', '-b', 'main', bareOrigin);
  git(dir, 'remote', 'add', 'origin', bareOrigin);
  git(dir, 'push', '-u', 'origin', 'main');
}

function registryDir(): string {
  return join(configDir(), 'persistence', 'managed-roots');
}

function registryFileFor(brainId: string, root: string): string {
  const hash = createHash('sha256').update(root).digest('hex');
  return join(registryDir(), `${brainId}.${hash}.json`);
}

function writeRefusalStatus(repoRoot: string, opts: { code?: string; reason: string; ok?: boolean }): string {
  const file = pushStatusPathForRoot(repoRoot);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({
    ts: '2026-11-06T14:45:11.883Z',
    ok: opts.ok ?? false,
    ...(opts.code !== undefined ? { code: opts.code } : {}),
    reason: opts.reason,
    repoRoot,
  }) + '\n');
  return file;
}

async function brainRow(engine: BrainEngine): Promise<{ brain_id: string; enabled: boolean; mode_epoch: string }> {
  const [row] = await engine.executeRaw<{ brain_id: string; enabled: boolean; mode_epoch: string }>(
    'SELECT brain_id, enabled, mode_epoch::text FROM persistence_brain WHERE singleton=1',
  );
  return row!;
}

async function withLiveOwner<T>(engine: BrainEngine, fn: () => Promise<T>): Promise<T> {
  let hb: ConsumerHeartbeat | null = null;
  if (engine.kind === 'postgres') {
    hb = startConsumerHeartbeat(engine, localHostId(), {
      kind: 'serve',
      mode: 'full',
      report: () => ({ restart_required: false, root_barrier_age_ms: null, pool: null }),
    });
    await hb.renew();
  }
  try {
    return await fn();
  } finally {
    await hb?.stop();
  }
}

async function checkPushHealth(engine: BrainEngine | null) {
  const checks = await bootstrapDoctorChecks(engine);
  return checks.find((c) => c.name === 'bootstrap_push_health');
}

const backends = process.env.DATABASE_URL ? [undefined, process.env.DATABASE_URL] : [undefined];

for (const databaseUrl of backends) {
  describe(`#12084 relocated managed worktree fencing and bootstrap_push_health (${databaseUrl ? 'postgres' : 'pglite'})`, () => {
    test('relocatePhysicalRoot retires stale managed-roots entry and bootstrap_push_health clears superseded coordinator refusal once relocated writer is live and healthy', () =>
      managedBrain(async ({ engine, root }) => {
        const base = dirname(root);
        const parentRepo = join(base, 'parent-repo');
        const oldChild = join(parentRepo, 'brain');
        const relocatedRoot = join(base, 'relocated-brain');
        const originBare = join(base, 'brain-origin.git');
        const parentOriginBare = join(base, 'parent-origin.git');

        // 1. Create enclosing parent git repo (owned by another tool) with unrelated uncommitted changes.
        await initGitRepoWithOrigin(parentRepo, parentOriginBare, 'tool-state.md');
        writeFileSync(join(parentRepo, 'tool-dirty.txt'), 'uncommitted file from another tool\n');

        // 2. Create managed canonical worktree inside <parent>/brain with its own git origin.
        await initGitRepoWithOrigin(oldChild, originBare, 'alice-example.md');
        await runManagedSourceLifecycle(engine, { operation: 'add', sourceId: 'workspace', path: oldChild });
        const brain = await brainRow(engine);
        const bindingBefore = (await getWorktreeBinding(engine, 'workspace', localHostId()))!;
        expect(bindingBefore.local_path).toBe(oldChild);
        expect(existsSync(registryFileFor(brain.brain_id, oldChild))).toBe(true);
        expect(isManagedFilesystemPath(parentRepo)).toBe(true);

        // 3. Record the historical writer_coordinator_required refusal on <parent>.
        writeRefusalStatus(parentRepo, {
          code: 'writer_coordinator_required',
          reason: `writer_coordinator_required: ${oldChild} is the managed canonical worktree of source workspace; gbrain sources push is not its Git writer.`,
        });

        // While the managed worktree is STILL at <parent>/brain, #6083 guard MUST keep warning even with a live owner.
        await withLiveOwner(engine, async () => {
          const activeWarn = await checkPushHealth(engine);
          expect(activeWarn?.status).toBe('warn');
          expect(activeWarn?.message).toContain('FAILED');
        });

        // 4. Relocate <parent>/brain -> <elsewhere>/relocated-brain using the verified symlink + set-path exit.
        renameSync(oldChild, relocatedRoot);
        symlinkSync(relocatedRoot, oldChild);
        await runManagedSourceLifecycle(engine, { operation: 'rebind', sourceId: 'workspace', path: relocatedRoot });
        unlinkSync(oldChild);

        // Half 2 assertions: stale managed-roots entry for <parent>/brain is retired; <relocatedRoot> is fenced; <parent> is NOT fenced.
        expect(existsSync(physicalRootReservationPath(oldChild))).toBe(false);
        expect(existsSync(registryFileFor(brain.brain_id, oldChild))).toBe(false);
        expect(existsSync(registryFileFor(brain.brain_id, relocatedRoot))).toBe(true);
        expect(isManagedFilesystemPath(parentRepo)).toBe(false);
        expect(isManagedFilesystemPath(relocatedRoot)).toBe(true);

        // Half 1 assertions: on Postgres without a live consumer heartbeat, MUST stay warn (fail closed).
        if (engine.kind === 'postgres') {
          const noOwner = await checkPushHealth(engine);
          expect(noOwner?.status).toBe('warn');
        }

        // Offline doctor (engine = null) MUST stay warn (fail closed).
        expect((await checkPushHealth(null))?.status).toBe('warn');

        // With live healthy writer on relocated worktree matching origin, doctor resolves to ok despite dirty <parent>.
        await withLiveOwner(engine, async () => {
          const okCheck = await checkPushHealth(engine);
          expect(okCheck?.status).toBe('ok');
          expect(okCheck?.message).toContain('superseded');
          expect(okCheck?.message).toContain(relocatedRoot);

          // Fail closed if relocated worktree has uncommitted local changes.
          writeFileSync(join(relocatedRoot, 'unpushed.md'), 'dirty edit\n');
          expect((await checkPushHealth(engine))?.status).toBe('warn');
          rmSync(join(relocatedRoot, 'unpushed.md'));
          expect((await checkPushHealth(engine))?.status).toBe('ok');

          // Fail closed if relocated worktree is ahead of origin.
          writeFileSync(join(relocatedRoot, 'ahead.md'), 'local commit\n');
          git(relocatedRoot, 'add', 'ahead.md');
          git(relocatedRoot, 'commit', '-m', 'ahead commit');
          expect((await checkPushHealth(engine))?.status).toBe('warn');
          git(relocatedRoot, 'push', 'origin', 'main');
          expect((await checkPushHealth(engine))?.status).toBe('ok');

          // Fail closed if relocated worktree has a queued persistence request or unsettled git effect.
          const bindingAfter = (await getWorktreeBinding(engine, 'workspace', localHostId()))!;
          const reqId = randomUUID();
          await engine.transaction(async (tx) => {
            await declarePersistenceProtocol(tx);
            await tx.executeRaw(
              `INSERT INTO persistence_requests(request_id, principal_kind, principal_id, source_id, source_incarnation, worktree_id, topology_generation, operation, slug, intent, authority, digest, intent_bytes, terminal_reservation, state)
               VALUES($1::uuid, 'local_cli', $2, 'workspace', $3::uuid, $4::uuid, $5::bigint, 'put_page', 'notes/queued', '{}'::jsonb, '{}'::jsonb, $6, 2, 0, 'queued')`,
              [reqId, `local:cli:${randomUUID()}`, bindingAfter.source_incarnation, bindingAfter.worktree_id, bindingAfter.topology_generation, '0'.repeat(64)],
            );
          });
          expect((await checkPushHealth(engine))?.status).toBe('warn');
          await engine.transaction(async (tx) => {
            await declarePersistenceProtocol(tx);
            const [row] = await tx.executeRaw<{ id: string }>(`UPDATE persistence_requests SET state='committed' WHERE request_id=$1::uuid RETURNING id::text AS id`, [reqId]);
            await tx.executeRaw(
              `INSERT INTO persistence_effects(request_id, source_id, source_incarnation, worktree_id, kind, state, data)
               VALUES($1::uuid, 'workspace', $2::uuid, $3::uuid, 'git', 'queued', '{}'::jsonb)`,
              [row!.id, bindingAfter.source_incarnation, bindingAfter.worktree_id],
            );
          });
          expect((await checkPushHealth(engine))?.status).toBe('warn');
          await engine.transaction(async (tx) => {
            await declarePersistenceProtocol(tx);
            await tx.executeRaw('DELETE FROM persistence_effects WHERE worktree_id=$1::uuid AND kind=$2', [bindingAfter.worktree_id, 'git']);
            await tx.executeRaw('DELETE FROM persistence_requests WHERE request_id=$1::uuid', [reqId]);
          });
          expect((await checkPushHealth(engine))?.status).toBe('ok');

          // Legacy assertManagedFilesystemWrite refusal format also clears once relocated and healthy.
          writeRefusalStatus(parentRepo, {
            reason: `writer_coordinator_required: This path belongs to the managed canonical worktree ${oldChild} (source workspace).`,
          });
          expect((await checkPushHealth(engine))?.status).toBe('ok');

          // Fail closed when persistence_brain is disabled (classic mode).
          await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
          expect((await checkPushHealth(engine))?.status).toBe('warn');
          await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
          expect((await checkPushHealth(engine))?.status).toBe('ok');

          // Fail closed if the old refused path <parent>/brain still exists on disk.
          mkdirSync(oldChild);
          expect((await checkPushHealth(engine))?.status).toBe('warn');
          rmSync(oldChild, { recursive: true, force: true });
          expect((await checkPushHealth(engine))?.status).toBe('ok');

          // Fail closed if a foreign brain owns a managed-root record under <parent>.
          const foreignBrainId = randomUUID();
          const foreignRoot = join(parentRepo, 'foreign-brain');
          recordManagedRoots(foreignBrainId, [{ local_path: foreignRoot, source_id: 'foreign-src' }]);
          expect((await checkPushHealth(engine))?.status).toBe('warn');
          rmSync(registryFileFor(foreignBrainId, foreignRoot));
          expect((await checkPushHealth(engine))?.status).toBe('ok');
        });
      }, { databaseUrl }), T);

    test('cleanupRetiredManagedMarkers retires a stale pre-relocation managed-roots file left by an older build while keeping active and foreign records intact', () =>
      managedBrain(async ({ engine, root }) => {
        const base = dirname(root);
        const parentRepo = join(base, 'parent-legacy');
        const oldChild = join(parentRepo, 'brain');
        const relocatedRoot = join(base, 'relocated-legacy');
        const originBare = join(base, 'legacy-origin.git');
        const parentOriginBare = join(base, 'legacy-parent-origin.git');

        await initGitRepoWithOrigin(parentRepo, parentOriginBare, 'tool-state.md');
        writeFileSync(join(parentRepo, 'tool-dirty.txt'), 'uncommitted\n');
        await initGitRepoWithOrigin(oldChild, originBare, 'alice-example.md');
        await runManagedSourceLifecycle(engine, { operation: 'add', sourceId: 'workspace', path: oldChild });
        const brain = await brainRow(engine);

        renameSync(oldChild, relocatedRoot);
        symlinkSync(relocatedRoot, oldChild);
        await runManagedSourceLifecycle(engine, { operation: 'rebind', sourceId: 'workspace', path: relocatedRoot });
        unlinkSync(oldChild);
        const binding = (await getWorktreeBinding(engine, 'workspace', localHostId()))!;

        // Simulate a host upgraded after an older build left the stale managed-roots entry behind.
        const staleFile = registryFileFor(brain.brain_id, oldChild);
        writeFileSync(staleFile, JSON.stringify({
          version: 1,
          brain_id: brain.brain_id,
          root: oldChild,
          local_path: oldChild,
          source_id: 'workspace',
          worktree_id: binding.worktree_id,
          mode_epoch: Number(brain.mode_epoch),
        }), { mode: 0o600 });

        // Also place a foreign brain's record to prove cleanup never touches another brain.
        const foreignBrainId = randomUUID();
        const foreignRoot = join(base, 'unrelated-foreign');
        recordManagedRoots(foreignBrainId, [{ local_path: foreignRoot, source_id: 'other' }]);
        const foreignFile = registryFileFor(foreignBrainId, foreignRoot);

        // Even before cleanup runs, doctor recognizes the same-brain stale record for the vanished <parent>/brain is superseded.
        writeRefusalStatus(parentRepo, {
          code: 'writer_coordinator_required',
          reason: `writer_coordinator_required: ${oldChild} is the managed canonical worktree of source workspace; gbrain sources push is not its Git writer.`,
        });
        await withLiveOwner(engine, async () => {
          expect((await checkPushHealth(engine))?.status).toBe('ok');
        });

        // Running cleanupRetiredManagedMarkers removes the stale pre-relocation entry and leaves active + foreign records untouched.
        const report = await cleanupRetiredManagedMarkers(engine);
        expect(report.state).toBe('cleared');
        expect(report.removed).toContain(staleFile);
        expect(existsSync(staleFile)).toBe(false);
        expect(existsSync(registryFileFor(brain.brain_id, relocatedRoot))).toBe(true);
        expect(existsSync(foreignFile)).toBe(true);
        expect(isManagedFilesystemPath(parentRepo)).toBe(false);
        expect(isManagedFilesystemPath(relocatedRoot)).toBe(true);

        // Clean up the foreign file so the temp home stays tidy.
        rmSync(foreignFile);
        const remaining = readdirSync(registryDir()).filter((f) => f.startsWith(`${brain.brain_id}.`));
        expect(remaining.length).toBeGreaterThanOrEqual(2); // default + workspace relocated
      }, { databaseUrl }), T);

    test('#6083 guard: genuine active non-coordinator failure and mixed live failure still warn', () =>
      managedBrain(async ({ engine, root }) => {
        const base = dirname(root);
        const parentRepo = join(base, 'parent-unmanaged');
        const otherRepo = join(base, 'other-unmanaged');
        const relocatedRoot = join(base, 'relocated-active');
        const originBare = join(base, 'active-origin.git');
        const parentOriginBare = join(base, 'unmanaged-parent-origin.git');
        const otherOriginBare = join(base, 'other-origin.git');

        const vanishedChild = join(parentRepo, 'brain');
        await initGitRepoWithOrigin(parentRepo, parentOriginBare, 'tool-state.md');
        writeFileSync(join(parentRepo, 'tool-dirty.txt'), 'dirty\n');
        await initGitRepoWithOrigin(otherRepo, otherOriginBare, 'other.md');
        writeFileSync(join(otherRepo, 'other-dirty.txt'), 'dirty\n');
        await initGitRepoWithOrigin(vanishedChild, originBare, 'alice-example.md');
        await runManagedSourceLifecycle(engine, { operation: 'add', sourceId: 'workspace', path: vanishedChild });
        renameSync(vanishedChild, relocatedRoot);
        symlinkSync(relocatedRoot, vanishedChild);
        await runManagedSourceLifecycle(engine, { operation: 'rebind', sourceId: 'workspace', path: relocatedRoot });
        unlinkSync(vanishedChild);
        await refreshManagedFilesystemRoots(engine);

        // Non-coordinator failure on dirty parent repo MUST warn even after managed worktree relocated cleanly.
        writeRefusalStatus(parentRepo, {
          reason: 'push_failed: remote rejected non-fast-forward',
        });
        await withLiveOwner(engine, async () => {
          const c = await checkPushHealth(engine);
          expect(c?.status).toBe('warn');
          expect(c?.message).toContain('push_failed');
        });

        // Superseded coordinator refusal on parentRepo PLUS a real live failure on otherRepo MUST still warn naming otherRepo.
        writeRefusalStatus(parentRepo, {
          code: 'writer_coordinator_required',
          reason: `writer_coordinator_required: ${vanishedChild} is the managed canonical worktree of source workspace; gbrain sources push is not its Git writer.`,
        });
        writeRefusalStatus(otherRepo, {
          reason: 'push_failed: remote rejected',
        });
        await withLiveOwner(engine, async () => {
          const c = await checkPushHealth(engine);
          expect(c?.status).toBe('warn');
          expect(c?.message).toContain(otherRepo);
        });
      }, { databaseUrl }), T);

    test('fail-closed on missing refusedRoot, ambiguous multi-source marker-only refusal, and stale non-failing dirty workspace', () =>
      managedBrain(async ({ engine, root }) => {
        const base = dirname(root);
        const parentRepo = join(base, 'ambig-parent');
        const oldChild = join(parentRepo, 'brain');
        const relocatedRootA = join(base, 'relocated-a');
        const relocatedRootB = join(base, 'relocated-b');
        const otherDirtyWs = join(base, 'other-stale-ws');
        const originA = join(base, 'origin-a.git');
        const originB = join(base, 'origin-b.git');
        const parentOrigin = join(base, 'ambig-parent-origin.git');
        const otherOrigin = join(base, 'other-stale-origin.git');

        await initGitRepoWithOrigin(parentRepo, parentOrigin, 'tool.md');
        writeFileSync(join(parentRepo, 'tool-dirty.txt'), 'dirty\n');
        await initGitRepoWithOrigin(oldChild, originA, 'a.md');
        await initGitRepoWithOrigin(relocatedRootB, originB, 'b.md');
        await initGitRepoWithOrigin(otherDirtyWs, otherOrigin, 'ws.md');
        writeFileSync(join(otherDirtyWs, 'unsynced.md'), 'unpushed\n');

        await runManagedSourceLifecycle(engine, { operation: 'add', sourceId: 'workspace-a', path: oldChild });
        await runManagedSourceLifecycle(engine, { operation: 'add', sourceId: 'workspace-b', path: relocatedRootB });
        // Before relocating workspace-a from oldChild, verify that an unrelated source (workspace-b)
        // or a vanished root with no relocation provenance NEVER clears a coordinator refusal (#12084 provenance guard).
        const unrelatedVanished = join(parentRepo, 'never-belonged-to-workspace-b');
        writeRefusalStatus(parentRepo, {
          code: 'writer_coordinator_required',
          reason: `writer_coordinator_required: ${unrelatedVanished} is the managed canonical worktree of source workspace-b; gbrain sources push is not its Git writer.`,
        });
        await withLiveOwner(engine, async () => {
          const c = await checkPushHealth(engine);
          expect(c?.status).toBe('warn');
          expect(c?.message).toContain('writer_coordinator_required');
        });

        // Now genuinely relocate workspace-a from oldChild -> relocatedRootA.
        renameSync(oldChild, relocatedRootA);
        symlinkSync(relocatedRootA, oldChild);
        await runManagedSourceLifecycle(engine, { operation: 'rebind', sourceId: 'workspace-a', path: relocatedRootA });
        unlinkSync(oldChild);
        await refreshManagedFilesystemRoots(engine);

        // 1. Missing/unparseable refusedRoot MUST fail closed (never supersede without a verified enclosed vanished root).
        writeRefusalStatus(parentRepo, {
          code: 'writer_coordinator_required',
          reason: 'writer_coordinator_required: coordinator refusal with truncated reason',
        });
        await withLiveOwner(engine, async () => {
          const c = await checkPushHealth(engine);
          expect(c?.status).toBe('warn');
          expect(c?.message).toContain('writer_coordinator_required');
        });

        // 2. Marker-only refusal omitting sourceId on a multi-source brain (including when another source is bound on a remote host) MUST fail closed.
        writeRefusalStatus(parentRepo, {
          code: 'writer_coordinator_required',
          reason: `writer_coordinator_required: This path belongs to the managed canonical worktree ${oldChild}.`,
        });
        await withLiveOwner(engine, async () => {
          const c = await checkPushHealth(engine);
          expect(c?.status).toBe('warn');
          expect(c?.message).toContain('writer_coordinator_required');
        });
        // Even if workspace-b's host binding moves to another host (so this host has only 1 binding),
        // the marker-only refusal MUST still fail closed because other local sources/worktrees exist.
        const remoteHostId = randomUUID();
        const bBinding = (await getWorktreeBinding(engine, 'workspace-b', localHostId()))!;
        await engine.transaction(async (tx) => {
          await declarePersistenceProtocol(tx);
          await tx.executeRaw(
            'UPDATE persistence_host_bindings SET host_id = $1::uuid WHERE worktree_id = $2::uuid AND host_id = $3::uuid',
            [remoteHostId, bBinding.worktree_id, localHostId()],
          );
        });
        await withLiveOwner(engine, async () => {
          const c = await checkPushHealth(engine);
          expect(c?.status).toBe('warn');
          expect(c?.message).toContain('writer_coordinator_required');
        });
        await engine.transaction(async (tx) => {
          await declarePersistenceProtocol(tx);
          await tx.executeRaw(
            'UPDATE persistence_host_bindings SET host_id = $1::uuid WHERE worktree_id = $2::uuid AND host_id = $3::uuid',
            [localHostId(), bBinding.worktree_id, remoteHostId],
          );
        });

        // 3. A prepared-claim reservation beside the vanished refusedRoot MUST keep the refusal warn (fail-closed).
        writeRefusalStatus(parentRepo, {
          code: 'writer_coordinator_required',
          reason: `writer_coordinator_required: ${oldChild} is the managed canonical worktree of source workspace-a; gbrain sources push is not its Git writer.`,
        });
        const reservationFile = physicalRootReservationPath(oldChild);
        writeFileSync(reservationFile, JSON.stringify({
          version: 1,
          brainId: randomUUID(),
          worktreeId: randomUUID(),
          token: randomUUID(),
          hostId: randomUUID(),
          root: oldChild,
          coordinationPath: '/tmp/coord',
        }), { mode: 0o600 });
        await withLiveOwner(engine, async () => {
          const c = await checkPushHealth(engine);
          expect(c?.status).toBe('warn');
          expect(c?.message).toContain('writer_coordinator_required');
        });
        unlinkSync(reservationFile);

        // 3b. An unretirable stale same-brain registry record (mismatched worktree_id or orphaned child) MUST fail closed.
        const brain = await brainRow(engine);
        const orphanFile = registryFileFor(brain.brain_id, join(oldChild, 'orphan-sub'));
        writeFileSync(orphanFile, JSON.stringify({
          version: 1,
          brain_id: brain.brain_id,
          root: join(oldChild, 'orphan-sub'),
          local_path: join(oldChild, 'orphan-sub'),
          source_id: 'orphan-sub',
          mode_epoch: Number(brain.mode_epoch),
        }), { mode: 0o600 });
        await withLiveOwner(engine, async () => {
          const c = await checkPushHealth(engine);
          expect(c?.status).toBe('warn');
          expect(c?.message).toContain('writer_coordinator_required');
        });
        unlinkSync(orphanFile);

        // 4. A genuinely superseded coordinator refusal MUST NOT mask a stale dirty non-failing workspace push status.
        writeRefusalStatus(otherDirtyWs, {
          ok: true,
          reason: '',
        });
        await withLiveOwner(engine, async () => {
          const c = await checkPushHealth(engine);
          expect(c?.status).not.toBe('ok');
          expect(c?.message).toContain('>48h');
        });
        unlinkSync(pushStatusPathForRoot(otherDirtyWs));

        // 5. An archived source still bound under parentRepo MUST keep the refusal warn (fail-closed).
        const archivedChild = join(parentRepo, 'archived-brain');
        const archivedOrigin = join(base, 'archived-origin.git');
        await initGitRepoWithOrigin(archivedChild, archivedOrigin, 'arch.md');
        await runManagedSourceLifecycle(engine, { operation: 'add', sourceId: 'archived-ws', path: archivedChild });
        await runManagedSourceLifecycle(engine, { operation: 'archive', sourceId: 'archived-ws' });
        await withLiveOwner(engine, async () => {
          const c = await checkPushHealth(engine);
          expect(c?.status).toBe('warn');
          expect(c?.message).toContain('writer_coordinator_required');
        });
      }, { databaseUrl }), T);

    test('relocateManagedRootRecords unlinks child source records before their parent worktree record', () =>
      managedBrain(async ({ engine, root }) => {
        const base = dirname(root);
        const brain = await brainRow(engine);
        const wid = randomUUID();
        const oldRoot = join(base, 'order-old-root');
        const oldChild = join(oldRoot, 'child-source');
        const newRoot = join(base, 'order-new-root');
        const newChild = join(newRoot, 'child-source');
        // Mirror live relocatePhysicalRoot: oldRoot is an active symlink pointing at newRoot.
        mkdirSync(newChild, { recursive: true });
        symlinkSync(newRoot, oldRoot);

        const oldParentFile = registryFileFor(brain.brain_id, oldRoot);
        const oldChildFile = registryFileFor(brain.brain_id, oldChild);
        writeFileSync(oldParentFile, JSON.stringify({
          version: 1,
          brain_id: brain.brain_id,
          root: oldRoot,
          local_path: oldRoot,
          source_id: 'parent-src',
          worktree_id: wid,
          mode_epoch: Number(brain.mode_epoch),
        }), { mode: 0o600 });
        writeFileSync(oldChildFile, JSON.stringify({
          version: 1,
          brain_id: brain.brain_id,
          root: oldChild,
          local_path: oldChild,
          source_id: 'child-src',
          mode_epoch: Number(brain.mode_epoch),
        }), { mode: 0o600 });

        const removed = relocateManagedRootRecords(brain.brain_id, oldRoot, newRoot, wid);
        expect(removed).toContain(oldChildFile);
        expect(removed).toContain(oldParentFile);
        expect(removed.indexOf(oldChildFile)).toBeLessThan(removed.indexOf(oldParentFile));
        expect(existsSync(oldChildFile)).toBe(false);
        expect(existsSync(oldParentFile)).toBe(false);
        expect(existsSync(registryFileFor(brain.brain_id, newRoot))).toBe(true);
        expect(existsSync(registryFileFor(brain.brain_id, newChild))).toBe(true);
      }, { databaseUrl }), T);

    test('cleanupRetiredManagedMarkers retires stale pre-relocation records even after a prior deactivate/reactivate cycle and removes child before parent', () =>
      managedBrain(async ({ engine, root }) => {
        const base = dirname(root);
        const parentRepo = join(base, 'reactivated-parent');
        const oldChild = join(parentRepo, 'brain');
        const oldSubSource = join(oldChild, 'sub-source');
        const relocatedRoot = join(base, 'reactivated-relocated');
        const originBare = join(base, 'reactivated-origin.git');
        const parentOriginBare = join(base, 'reactivated-parent-origin.git');

        // Create a prior retired epoch (hasRetired === true) via deactivate + reactivate.
        await runPersistenceAdministration(engine, 'writer_deactivate' as never, {
          admin_intent: 'writer_deactivate',
          expected_state: await writerAdminState(engine),
        });
        await claimWorktree(engine, 'default', root);
        await activateSharedSkillPersistence(engine, { confirmQuiesced: true });

        await initGitRepoWithOrigin(parentRepo, parentOriginBare, 'tool.md');
        await initGitRepoWithOrigin(oldChild, originBare, 'alice-example.md');
        await runManagedSourceLifecycle(engine, { operation: 'add', sourceId: 'workspace', path: oldChild });
        const brain = await brainRow(engine);

        renameSync(oldChild, relocatedRoot);
        symlinkSync(relocatedRoot, oldChild);
        await runManagedSourceLifecycle(engine, { operation: 'rebind', sourceId: 'workspace', path: relocatedRoot });
        unlinkSync(oldChild);
        const binding = (await getWorktreeBinding(engine, 'workspace', localHostId()))!;

        // Plant stale current-epoch parent worktree + strict child source records.
        const staleParent = registryFileFor(brain.brain_id, oldChild);
        const staleChild = registryFileFor(brain.brain_id, oldSubSource);
        writeFileSync(staleParent, JSON.stringify({
          version: 1,
          brain_id: brain.brain_id,
          root: oldChild,
          local_path: oldChild,
          source_id: 'workspace',
          worktree_id: binding.worktree_id,
          mode_epoch: Number(brain.mode_epoch),
        }), { mode: 0o600 });
        writeFileSync(staleChild, JSON.stringify({
          version: 1,
          brain_id: brain.brain_id,
          root: oldSubSource,
          local_path: oldSubSource,
          source_id: 'workspace-sub',
          mode_epoch: Number(brain.mode_epoch),
        }), { mode: 0o600 });

        const report = await cleanupRetiredManagedMarkers(engine);
        expect(report.state).toBe('cleared');
        expect(report.removed).toContain(staleChild);
        expect(report.removed).toContain(staleParent);
        // Child source record must be removed BEFORE its parent worktree record.
        expect(report.removed.indexOf(staleChild)).toBeLessThan(report.removed.indexOf(staleParent));
        expect(existsSync(staleChild)).toBe(false);
        expect(existsSync(staleParent)).toBe(false);
        expect(isManagedFilesystemPath(parentRepo)).toBe(false);
        expect(isManagedFilesystemPath(relocatedRoot)).toBe(true);
      }, { databaseUrl }), T);

    test('voices2 guards: canonical-root alias collision fails closed in bootstrap_push_health and relocateManagedRootRecords never clobbers datastore or foreign target records', () =>
      managedBrain(async ({ engine, root }) => {
        const base = dirname(root);
        const parentRepo = join(base, 'collision-parent');
        const oldChild = join(parentRepo, 'brain');
        const relocatedRoot = join(base, 'collision-relocated');
        const aliasDir = join(base, 'collision-parent-alias');
        const originBare = join(base, 'collision-origin.git');
        const parentOriginBare = join(base, 'collision-parent-origin.git');

        await initGitRepoWithOrigin(parentRepo, parentOriginBare, 'tool.md');
        writeFileSync(join(parentRepo, 'dirty.txt'), 'dirty\n');
        await initGitRepoWithOrigin(oldChild, originBare, 'alice-example.md');
        await runManagedSourceLifecycle(engine, { operation: 'add', sourceId: 'workspace', path: oldChild });
        const brain = await brainRow(engine);

        renameSync(oldChild, relocatedRoot);
        symlinkSync(relocatedRoot, oldChild);
        await runManagedSourceLifecycle(engine, { operation: 'rebind', sourceId: 'workspace', path: relocatedRoot });
        unlinkSync(oldChild);
        await refreshManagedFilesystemRoots(engine);
        const binding = (await getWorktreeBinding(engine, 'workspace', localHostId()))!;

        // 1. Canonical-root alias collision: plant a symlinked alias directory pointing at parentRepo,
        // write a non-retirable datastore:true record at <aliasDir>/brain alongside a retirable record at oldChild.
        // Both canonicalize to the same path; bootstrap_push_health MUST fail closed (warn), not let the map collide.
        symlinkSync(parentRepo, aliasDir);
        const aliasChild = join(aliasDir, 'brain');
        const datastoreAliasFile = registryFileFor(brain.brain_id, aliasChild);
        const retirableFile = registryFileFor(brain.brain_id, oldChild);
        writeFileSync(datastoreAliasFile, JSON.stringify({
          version: 1,
          brain_id: brain.brain_id,
          root: aliasChild,
          local_path: aliasChild,
          datastore: true,
          mode_epoch: Number(brain.mode_epoch),
        }), { mode: 0o600 });
        writeFileSync(retirableFile, JSON.stringify({
          version: 1,
          brain_id: brain.brain_id,
          root: oldChild,
          local_path: oldChild,
          source_id: 'workspace',
          worktree_id: binding.worktree_id,
          mode_epoch: Number(brain.mode_epoch),
        }), { mode: 0o600 });

        writeRefusalStatus(parentRepo, {
          code: 'writer_coordinator_required',
          reason: `writer_coordinator_required: ${oldChild} is the managed canonical worktree of source workspace; gbrain sources push is not its Git writer.`,
        });
        await withLiveOwner(engine, async () => {
          const c = await checkPushHealth(engine);
          expect(c?.status).toBe('warn');
          expect(c?.message).toContain('writer_coordinator_required');
        });
        unlinkSync(datastoreAliasFile);
        unlinkSync(retirableFile);
        unlinkSync(aliasDir);

        // 2. relocateManagedRootRecords MUST refuse to overwrite a datastore:true or foreign-worktree target record.
        const srcRoot = join(base, 'reloc-src');
        const dstDatastore = join(base, 'reloc-dst-datastore');
        const dstForeign = join(base, 'reloc-dst-foreign');
        mkdirSync(srcRoot, { recursive: true });
        mkdirSync(dstDatastore, { recursive: true });
        mkdirSync(dstForeign, { recursive: true });
        const srcFile = registryFileFor(brain.brain_id, srcRoot);
        const dstDsFile = registryFileFor(brain.brain_id, dstDatastore);
        const dstForeignFile = registryFileFor(brain.brain_id, dstForeign);

        writeFileSync(srcFile, JSON.stringify({
          version: 1,
          brain_id: brain.brain_id,
          root: srcRoot,
          local_path: srcRoot,
          worktree_id: binding.worktree_id,
          mode_epoch: Number(brain.mode_epoch),
        }), { mode: 0o600 });
        writeFileSync(dstDsFile, JSON.stringify({
          version: 1,
          brain_id: brain.brain_id,
          root: dstDatastore,
          local_path: dstDatastore,
          datastore: true,
          mode_epoch: Number(brain.mode_epoch),
        }), { mode: 0o600 });
        writeFileSync(dstForeignFile, JSON.stringify({
          version: 1,
          brain_id: brain.brain_id,
          root: dstForeign,
          local_path: dstForeign,
          worktree_id: 'wt_other_worktree',
          mode_epoch: Number(brain.mode_epoch),
        }), { mode: 0o600 });

        expect(relocateManagedRootRecords(brain.brain_id, srcRoot, dstDatastore, binding.worktree_id)).toEqual([]);
        expect(JSON.parse(readFileSync(dstDsFile, 'utf8')).datastore).toBe(true);
        expect(existsSync(srcFile)).toBe(true);

        expect(relocateManagedRootRecords(brain.brain_id, srcRoot, dstForeign, binding.worktree_id)).toEqual([]);
        expect(JSON.parse(readFileSync(dstForeignFile, 'utf8')).worktree_id).toBe('wt_other_worktree');
        expect(existsSync(srcFile)).toBe(true);

        unlinkSync(srcFile);
        unlinkSync(dstDsFile);
        unlinkSync(dstForeignFile);
      }, { databaseUrl }), T);
  });
}
