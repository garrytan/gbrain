/**
 * GST-4330: safe local-only checkout identity rebind on `recovery_required` (exit 16).
 *
 * Verifies:
 *   1. Read-only `--strategy code` sources auto-rebind on trusted local CLI sync when a
 *      container/worktree rebuild recreates the checkout directory at the exact registered
 *      `local_path` (both when the reservation survives and when both markers were lost).
 *   2. Writable sources never auto-rebind without `--rebind-checkout`.
 *   3. Explicit local `--rebind-checkout` succeeds when DB ownership, zero pending writes/effects,
 *      git ancestry of all authored commits, and uncommitted local file hashes all verify.
 *   4. Untrusted/remote/MCP callers (`remote: true` / `drainHolder.kind === 'mcp'`) can never
 *      trigger auto-rebind or invoke `--rebind-checkout`.
 *   5. Snapshot restores that drop gbrain-authored git-first commits (from `persistence_requests`
 *      or `persistence_effects`, even beyond `sources.last_commit`) or uncommitted
 *      `durability_not_enabled` file writes are refused without mutating markers.
 *   6. Pending requests, pending/unsettled git effects, foreign ownership markers, moved stamps,
 *      shared writable worktrees, and `--dry-run` all fail closed without mutating markers.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import { sha256 } from '../src/core/persistence/digest.ts';
import { acquireWorktree, claimWorktree } from '../src/core/persistence/ownership.ts';
import { PHYSICAL_ROOT_MARKER, physicalRootReservationPath, readPhysicalRootReservation, readPhysicalRootStamp, reservePhysicalRootRecord, writePhysicalRootStamp } from '../src/core/persistence/physical-root-record.ts';
import { inspectLivePhysicalRootForRebind } from '../src/core/persistence/physical-root-recovery.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { parseSyncFlags } from '../src/commands/sync/args.ts';
import { assertHardenedGitArgs, hardenedGitAsync } from '../src/core/hardened-git.ts';
import { maybeRebindLocalCheckout } from '../src/core/persistence/checkout-rebind.ts';
import { hasLegacyDurabilityHookSafe } from '../src/core/persistence/physical-root-recovery.ts';
import { managedSyncAuthority } from '../src/core/persistence/sync-authority.ts';
import { resolveManagedSyncContext } from '../src/core/persistence/sync-discovery.ts';
import { SYNC_FLAGS } from '../src/core/sync-flags.ts';
import { NON_PLAIN_SYNC_FLAGS } from '../src/core/persistence/soak-counters.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test Author',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test Author',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { env: GIT_ENV, stdio: ['ignore', 'pipe', 'pipe'] }).toString('utf8').trim();
}

function initRepo(dir: string, files: Record<string, string>): string {
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-b', 'main']);
  for (const [rel, body] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, body);
  }
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'initial commit']);
  return git(dir, ['rev-parse', 'HEAD']);
}

function commitFiles(dir: string, files: Record<string, string>, message: string): string {
  for (const [rel, body] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, body);
  }
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', message]);
  return git(dir, ['rev-parse', 'HEAD']);
}

function recreateCheckoutDirectory(
  repoDir: string,
  opts: { keepStamp?: boolean; dropReservation?: boolean; resetTo?: string; addCommit?: { files: Record<string, string>; message: string } } = {},
): { beforeIno: bigint; afterIno: bigint; head: string } {
  const beforeIno = statSync(repoDir, { bigint: true }).ino;
  const staging = `${repoDir}.recreate-${randomUUID().slice(0, 8)}`;
  // Create staging while repoDir still holds beforeIno so renameSync guarantees a distinct inode on ext4/tmpfs/APFS.
  cpSync(repoDir, staging, { recursive: true });
  if (!opts.keepStamp) rmSync(join(staging, PHYSICAL_ROOT_MARKER), { force: true });
  if (opts.dropReservation) rmSync(physicalRootReservationPath(repoDir), { force: true });
  rmSync(repoDir, { recursive: true, force: true });
  renameSync(staging, repoDir);
  if (opts.resetTo) git(repoDir, ['reset', '--hard', opts.resetTo]);
  if (opts.addCommit) commitFiles(repoDir, opts.addCommit.files, opts.addCommit.message);
  const afterIno = statSync(repoDir, { bigint: true }).ino;
  const head = git(repoDir, ['rev-parse', 'HEAD']);
  return { beforeIno, afterIno, head };
}

test('CLI flag registration for --rebind-checkout stays local-only and hardened git restricts rev-list to -1 --stdin', () => {
  expect(SYNC_FLAGS['--rebind-checkout']).toEqual({ arity: 'boolean', field: 'rebindCheckout', type: 'boolean', serve: 'refuse', owner: 'refuse' });
  expect(NON_PLAIN_SYNC_FLAGS).toContain('--rebind-checkout');
  expect(parseSyncFlags(['--rebind-checkout']).rebindCheckout).toBe(true);
  expect(parseSyncFlags(['--no-pull']).rebindCheckout).toBe(false);
  expect(() => assertHardenedGitArgs(['rev-list', '-1', '--stdin'])).not.toThrow();
  expect(() => assertHardenedGitArgs(['rev-list', '--stdin'])).toThrow(/hardened git refuses/);
  expect(() => assertHardenedGitArgs(['rev-list', '-1', '--stdin', '--objects'])).toThrow(/hardened git refuses/);
});

for (const kind of testBackends()) describe(`safe local checkout identity rebind (GST-4330, ${kind})`, () => {
  const suiteDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'gbrain-gst4330-')));
  let engine: BrainEngine;
  let close: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }
  }, 120_000);

  afterAll(async () => {
    await withEnv({ GBRAIN_HOME: suiteDir }, () => disposePersistenceConsumer(engine));
    if (close) await close();
    else await engine.disconnect();
    rmSync(suiteDir, { recursive: true, force: true });
  });

  async function withManagedSource(
    opts: { files: Record<string, string>; config?: Record<string, unknown> },
    fn: (ctx: {
      home: string;
      root: string;
      sourceId: string;
      incarnation: string;
      worktreeId: string;
      hostId: string;
      initialHead: string;
      binding: Awaited<ReturnType<typeof claimWorktree>>;
    }) => Promise<void>,
  ) {
    const home = join(suiteDir, randomUUID());
    const root = join(home, 'work', 'repo');
    const sourceId = `src-${randomUUID().slice(0, 8)}`;
    mkdirSync(join(home, 'work'), { recursive: true });
    const initialHead = initRepo(root, opts.files);
    await withEnv({
      GBRAIN_HOME: home,
      GBRAIN_BRAIN_ID: 'host',
      GBRAIN_SOURCE: undefined,
      OPENAI_API_KEY: undefined,
      ANTHROPIC_API_KEY: undefined,
    }, async () => {
      await disposePersistenceConsumer(engine);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await engine.executeRaw(
        'INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)',
        [sourceId, root, JSON.stringify(opts.config ?? {})],
      );
      const binding = await claimWorktree(engine, sourceId, root);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      const [srcRow] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation::text AS incarnation FROM sources WHERE id=$1', [sourceId]);
      const [wtRow] = await engine.executeRaw<{ owner_host_id: string }>('SELECT owner_host_id::text AS owner_host_id FROM persistence_worktrees WHERE id=$1::uuid', [binding.worktree_id]);
      try {
        await fn({ home, root, sourceId, incarnation: srcRow.incarnation, worktreeId: binding.worktree_id, hostId: wtRow.owner_host_id, initialHead, binding });
      } finally {
        await disposePersistenceConsumer(engine);
      }
    });
  }

  test('code-strategy source auto-rebinds on local CLI sync when stamp is dropped and reservation survives (rebuilt-container)', async () => {
    await withManagedSource({ files: { 'test/assets.test.ts': 'export const ok = 1;\n' }, config: { strategy: 'code' } }, async (f) => {
      const first = await performManagedSync(engine, { sourceId: f.sourceId, noPull: true, noEmbed: true, noExtract: true, strategy: 'code' });
      expect(['first_sync', 'synced']).toContain(first.status);
      const beforeToken = readPhysicalRootReservation(f.root)!.token;

      const { beforeIno, afterIno } = recreateCheckoutDirectory(f.root, {
        keepStamp: false,
        dropReservation: false,
        addCommit: { files: { 'test/assets.test.ts': 'export const ok = 2;\n' }, message: 'ticket 10 update' },
      });
      expect(afterIno).not.toBe(beforeIno);

      const second = await performManagedSync(engine, { sourceId: f.sourceId, noPull: true, noEmbed: true, noExtract: true, strategy: 'code' });
      expect(second.status).toBe('synced');
      const res = readPhysicalRootReservation(f.root)!;
      const stamp = readPhysicalRootStamp(f.root)!;
      expect(res.token).toBe(beforeToken);
      expect(res.initialInode).toBe(afterIno.toString());
      expect(stamp.inode).toBe(afterIno.toString());
      expect(stamp.token).toBe(beforeToken);
      await disposePersistenceConsumer(engine);
      const lock = await acquireWorktree(f.binding, 5_000, undefined, engine);
      expect(lock).not.toBeNull();
      lock!.release();
    });
  }, 60_000);

  test('code-strategy source auto-rebinds when both reservation and stamp are lost in ephemeral container rebuild', async () => {
    await withManagedSource({ files: { 'src/index.ts': 'export const v = 1;\n' }, config: { strategy: 'code' } }, async (f) => {
      const first = await performManagedSync(engine, { sourceId: f.sourceId, noPull: true, noEmbed: true, noExtract: true, strategy: 'code' });
      expect(['first_sync', 'synced']).toContain(first.status);

      const { beforeIno, afterIno } = recreateCheckoutDirectory(f.root, {
        keepStamp: false,
        dropReservation: true,
        addCommit: { files: { 'src/index.ts': 'export const v = 2;\n' }, message: 'rebuild update' },
      });
      expect(afterIno).not.toBe(beforeIno);
      expect(existsSync(physicalRootReservationPath(f.root))).toBe(false);
      expect(existsSync(join(f.root, PHYSICAL_ROOT_MARKER))).toBe(false);

      const second = await performManagedSync(engine, { sourceId: f.sourceId, noPull: true, noEmbed: true, noExtract: true, strategy: 'code' });
      expect(second.status).toBe('synced');
      expect(readPhysicalRootReservation(f.root)?.initialInode).toBe(afterIno.toString());
      expect(readPhysicalRootStamp(f.root)?.inode).toBe(afterIno.toString());
    });
  }, 60_000);

  test('writable markdown source does NOT auto-rebind without --rebind-checkout, and succeeds with --rebind-checkout', async () => {
    await withManagedSource({ files: { 'notes/a.md': '# A\n\nhello\n' }, config: { strategy: 'markdown' } }, async (f) => {
      const first = await performManagedSync(engine, { sourceId: f.sourceId, noPull: true, noEmbed: true, noExtract: true });
      expect(['first_sync', 'synced']).toContain(first.status);
      const beforeRes = readPhysicalRootReservation(f.root)!;

      const { afterIno } = recreateCheckoutDirectory(f.root, {
        keepStamp: true,
        addCommit: { files: { 'notes/a.md': '# A\n\nupdated\n' }, message: 'update note' },
      });

      const withoutFlag = await performManagedSync(engine, { sourceId: f.sourceId, noPull: true, noEmbed: true, noExtract: true });
      expect(withoutFlag.status).toBe('blocked_by_failures');
      expect(readPhysicalRootReservation(f.root)!.initialInode).toBe(beforeRes.initialInode);

      const withFlag = await performManagedSync(engine, { sourceId: f.sourceId, noPull: true, noEmbed: true, noExtract: true, rebindCheckout: true });
      expect(withFlag.status).toBe('synced');
      expect(readPhysicalRootReservation(f.root)!.initialInode).toBe(afterIno.toString());
      expect(readPhysicalRootStamp(f.root)!.inode).toBe(afterIno.toString());
      // #7671: another copy of the checkout, whose reservation does not carry this confirmation, is refused.
      const binding = (await engine.getWorktreeBinding(f.sourceId, f.hostId))!, { adoption, ...before } = readPhysicalRootReservation(f.root)!;
      expect(adoption).toBe(binding.adoption!);
      writeFileSync(physicalRootReservationPath(f.root), JSON.stringify(before), { mode: 0o600 });
      await expect(acquireWorktree(binding)).rejects.toMatchObject({ detail: 'physical_root_directory_changed' });
    });
  }, 60_000);

  test('remote/MCP callers never trigger auto-rebind and are refused on rebindCheckout: true', async () => {
    await withManagedSource({ files: { 'src/app.ts': 'export const a = 1;\n' }, config: { strategy: 'code' } }, async (f) => {
      await performManagedSync(engine, { sourceId: f.sourceId, noPull: true, noEmbed: true, noExtract: true, strategy: 'code' });
      const beforeIno = readPhysicalRootReservation(f.root)!.initialInode;
      recreateCheckoutDirectory(f.root, { keepStamp: false, addCommit: { files: { 'src/app.ts': 'export const a = 2;\n' }, message: 'v2' } });

      await expect(
        performManagedSync(engine, { sourceId: f.sourceId, noPull: true, noEmbed: true, noExtract: true, strategy: 'code', remote: true, rebindCheckout: true }),
      ).rejects.toMatchObject({ code: 'permission_denied' });
      expect(readPhysicalRootReservation(f.root)!.initialInode).toBe(beforeIno);
      expect(existsSync(join(f.root, PHYSICAL_ROOT_MARKER))).toBe(false);

      await expect(
        performManagedSync(engine, { sourceId: f.sourceId, noPull: true, noEmbed: true, noExtract: true, strategy: 'code', drainHolder: { kind: 'mcp', id: null }, rebindCheckout: true }),
      ).rejects.toMatchObject({ code: 'permission_denied' });

      // Even without rebindCheckout, a remote/MCP caller must not trigger auto-rebind on a code source.
      const remoteAuto = await performManagedSync(engine, { sourceId: f.sourceId, noPull: true, noEmbed: true, noExtract: true, strategy: 'code', remote: true });
      expect(remoteAuto.status).toBe('blocked_by_failures');
      expect(readPhysicalRootReservation(f.root)!.initialInode).toBe(beforeIno);
      expect(existsSync(join(f.root, PHYSICAL_ROOT_MARKER))).toBe(false);
    });
  }, 60_000);

  test('refuses --rebind-checkout when snapshot restore drops an authored git-first commit beyond sources.last_commit', async () => {
    await withManagedSource({ files: { 'notes/page.md': '# Page\n\nv1\n' }, config: { strategy: 'markdown', canonical: 'git' } }, async (f) => {
      await performManagedSync(engine, { sourceId: f.sourceId, noPull: true, noEmbed: true, noExtract: true });
      const authoredSha = commitFiles(f.root, { 'notes/page.md': '# Page\n\nv2 from put_page\n' }, 'git-first put_page');
      // Simulate a git-first put_page request committed after sources.last_commit (the GBRA-950 Red Team scenario).
      const reqId = randomUUID();
      await engine.executeRaw(
        `INSERT INTO persistence_requests(id,principal_kind,principal_id,request_id,operation,source_id,source_incarnation,slug,worktree_id,digest,authority,state,intent_bytes,terminal_reservation,outcome)
         VALUES($1::uuid,'local_cli',$2,$3::uuid,'put_page',$4,$5::uuid,'notes/page',$6::uuid,'d','{}'::jsonb,'committed',1,1,$7::text::jsonb)`,
        [reqId, randomUUID(), randomUUID(), f.sourceId, f.incarnation, f.worktreeId, JSON.stringify({ persistence: { file_written: true, git_commit: authoredSha } })],
      );
      const beforeIno = readPhysicalRootReservation(f.root)!.initialInode;
      // Snapshot restore rolls back to initialHead (dropping authoredSha) while changing directory inode.
      recreateCheckoutDirectory(f.root, { keepStamp: false, resetTo: f.initialHead });

      let caught: unknown;
      try {
        await performManagedSync(engine, { sourceId: f.sourceId, noPull: true, noEmbed: true, noExtract: true, rebindCheckout: true });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(OperationError);
      expect((caught as OperationError).code).toBe('recovery_required');
      expect((caught as OperationError).detail).toBe('checkout_missing_authored_commits');
      expect(readPhysicalRootReservation(f.root)!.initialInode).toBe(beforeIno);
      expect(existsSync(join(f.root, PHYSICAL_ROOT_MARKER))).toBe(false);
    });
  }, 60_000);

  test('refuses --rebind-checkout when a committed git effect commit is missing from restored HEAD', async () => {
    await withManagedSource({ files: { 'notes/eff.md': '# Eff\n\nv1\n' }, config: { strategy: 'markdown' } }, async (f) => {
      await performManagedSync(engine, { sourceId: f.sourceId, noPull: true, noEmbed: true, noExtract: true });
      const effectSha = commitFiles(f.root, { 'notes/eff.md': '# Eff\n\nv2 from effect\n' }, 'git effect commit');
      const reqId = randomUUID();
      await engine.executeRaw(
        `INSERT INTO persistence_requests(id,principal_kind,principal_id,request_id,operation,source_id,source_incarnation,slug,worktree_id,digest,authority,state,intent_bytes,terminal_reservation,outcome)
         VALUES($1::uuid,'local_cli',$2,$3::uuid,'put_page',$4,$5::uuid,'notes/eff',$6::uuid,'d','{}'::jsonb,'committed',1,1,'{}'::jsonb)`,
        [reqId, randomUUID(), randomUUID(), f.sourceId, f.incarnation, f.worktreeId],
      );
      await engine.executeRaw(
        `INSERT INTO persistence_effects(request_id,kind,data,state,source_id,source_incarnation,worktree_id,outcome)
         VALUES($1::uuid,'git','{}'::jsonb,'committed',$2,$3::uuid,$4::uuid,$5::text::jsonb)`,
        [reqId, f.sourceId, f.incarnation, f.worktreeId, JSON.stringify({ git: 'committed', commit: effectSha })],
      );
      recreateCheckoutDirectory(f.root, { keepStamp: false, resetTo: f.initialHead });

      await expect(
        performManagedSync(engine, { sourceId: f.sourceId, noPull: true, noEmbed: true, noExtract: true, rebindCheckout: true }),
      ).rejects.toMatchObject({ code: 'recovery_required', detail: 'checkout_missing_authored_commits' });
    });
  }, 60_000);

  test('refuses --rebind-checkout when pending persistence requests or pending/failed git effects exist', async () => {
    await withManagedSource({ files: { 'notes/p.md': '# P\n\nv1\n' }, config: { strategy: 'markdown' } }, async (f) => {
      await performManagedSync(engine, { sourceId: f.sourceId, noPull: true, noEmbed: true, noExtract: true });
      recreateCheckoutDirectory(f.root, { keepStamp: false });

      await disposePersistenceConsumer(engine);
      const pendingReqId = randomUUID();
      await engine.executeRaw(
        `INSERT INTO persistence_requests(id,principal_kind,principal_id,request_id,operation,source_id,source_incarnation,slug,worktree_id,digest,authority,state,recovery,intent_bytes,terminal_reservation)
         VALUES($1::uuid,'local_cli',$2,$3::uuid,'put_page',$4,$5::uuid,'notes/p',$6::uuid,'d','{}'::jsonb,'recovering','{"stage":"pending"}'::jsonb,1,1)`,
        [pendingReqId, randomUUID(), randomUUID(), f.sourceId, f.incarnation, f.worktreeId],
      );
      await expect(
        performManagedSync(engine, { sourceId: f.sourceId, noPull: true, noEmbed: true, noExtract: true, rebindCheckout: true }),
      ).rejects.toMatchObject({ code: 'recovery_required', detail: 'pending_writes_exist' });

      await engine.executeRaw(`UPDATE persistence_requests SET state='committed', recovery=NULL WHERE id=$1::uuid`, [pendingReqId]);
      await engine.executeRaw(
        `INSERT INTO persistence_effects(request_id,kind,data,state,source_id,source_incarnation,worktree_id)
         VALUES($1::uuid,'git','{}'::jsonb,'queued',$2,$3::uuid,$4::uuid)`,
        [pendingReqId, f.sourceId, f.incarnation, f.worktreeId],
      );
      await expect(
        performManagedSync(engine, { sourceId: f.sourceId, noPull: true, noEmbed: true, noExtract: true, rebindCheckout: true }),
      ).rejects.toMatchObject({ code: 'recovery_required', detail: 'pending_git_effects_exist' });
    });
  }, 60_000);

  test('protects uncommitted durability_not_enabled local writes: refuses if rolled back, succeeds if bytes match', async () => {
    await withManagedSource({ files: { 'notes/local.md': '# Local\n\nv1\n' }, config: { strategy: 'markdown' } }, async (f) => {
      await performManagedSync(engine, { sourceId: f.sourceId, noPull: true, noEmbed: true, noExtract: true });
      const [page] = await engine.executeRaw<{ knowledge_revision: string }>(`SELECT knowledge_revision::text AS knowledge_revision FROM pages WHERE source_id=$1 AND slug='notes/local'`, [f.sourceId]);
      const expectedBody = '# Local\n\nuncommitted local edit\n';
      const expectedHash = sha256(expectedBody);
      const reqId = randomUUID();
      await engine.executeRaw(
        `INSERT INTO persistence_requests(id,principal_kind,principal_id,request_id,operation,source_id,source_incarnation,slug,worktree_id,digest,authority,state,intent_bytes,terminal_reservation,outcome)
         VALUES($1::uuid,'local_cli',$2,$3::uuid,'put_page',$4,$5::uuid,'notes/local',$6::uuid,'d','{}'::jsonb,'committed',1,1,'{"persistence":{"file_written":true}}'::jsonb)`,
        [reqId, randomUUID(), randomUUID(), f.sourceId, f.incarnation, f.worktreeId],
      );
      await engine.executeRaw(
        `INSERT INTO persistence_effects(request_id,kind,revision,data,state,source_id,source_incarnation,worktree_id,outcome)
         VALUES($1::uuid,'git',$2::uuid,$3::text::jsonb,'committed',$4,$5::uuid,$6::uuid,'{"git":"skipped","reason":"durability_not_enabled","push":"skipped"}'::jsonb)`,
        [reqId, page.knowledge_revision, JSON.stringify({ relative_path: 'notes/local.md', expected_hash: expectedHash }), f.sourceId, f.incarnation, f.worktreeId],
      );
      // Recreate directory with OLD v1 bytes (missing the uncommitted local edit).
      recreateCheckoutDirectory(f.root, { keepStamp: false });
      await expect(
        performManagedSync(engine, { sourceId: f.sourceId, noPull: true, noEmbed: true, noExtract: true, rebindCheckout: true }),
      ).rejects.toMatchObject({ code: 'recovery_required', detail: 'checkout_missing_uncommitted_writes' });

      // Restore the exact uncommitted edit on disk -> --rebind-checkout now succeeds.
      writeFileSync(join(f.root, 'notes/local.md'), expectedBody);
      const ok = await performManagedSync(engine, { sourceId: f.sourceId, noPull: true, noEmbed: true, noExtract: true, rebindCheckout: true });
      expect(['synced', 'up_to_date']).toContain(ok.status);
    });
  }, 60_000);

  test('refuses foreign ownership marker, symlink checkout, and moved stamp without touching markers', async () => {
    await withManagedSource({ files: { 'src/x.ts': 'export const x = 1;\n' }, config: { strategy: 'code' } }, async (f) => {
      await performManagedSync(engine, { sourceId: f.sourceId, noPull: true, noEmbed: true, noExtract: true, strategy: 'code' });
      recreateCheckoutDirectory(f.root, { keepStamp: false, dropReservation: true });

      // Plant another brain's ownership markers at the same directory.
      const foreignBrainId = randomUUID();
      const foreignWorktreeId = randomUUID();
      const foreignLock = join(f.home, 'foreign.lock');
      const foreignRes = reservePhysicalRootRecord(f.root, { brainId: foreignBrainId, worktreeId: foreignWorktreeId, hostId: randomUUID(), coordinationPath: foreignLock });
      writePhysicalRootStamp(f.root, foreignRes);

      await expect(
        performManagedSync(engine, { sourceId: f.sourceId, noPull: true, noEmbed: true, noExtract: true, strategy: 'code' }),
      ).rejects.toMatchObject({ code: 'recovery_required', detail: 'foreign_ownership_marker' });
      await expect(
        performManagedSync(engine, { sourceId: f.sourceId, noPull: true, noEmbed: true, noExtract: true, strategy: 'code', rebindCheckout: true }),
      ).rejects.toMatchObject({ code: 'recovery_required', detail: 'foreign_ownership_marker' });
      expect(readPhysicalRootReservation(f.root)?.brainId).toBe(foreignBrainId);

      // Remove foreign markers and test moved-stamp refusal (stamp.root !== live root).
      rmSync(physicalRootReservationPath(f.root), { force: true });
      rmSync(join(f.root, PHYSICAL_ROOT_MARKER), { force: true });
      const [brain] = await engine.executeRaw<{ brain_id: string }>('SELECT brain_id::text AS brain_id FROM persistence_brain WHERE singleton=1');
      writeFileSync(
        join(f.root, PHYSICAL_ROOT_MARKER),
        JSON.stringify({ version: 1, token: randomUUID(), brainId: brain.brain_id, worktreeId: f.worktreeId, root: join(f.home, 'work', 'other-place'), device: '1', inode: '1', birth: '0' }),
        { mode: 0o600 },
      );
      await expect(
        performManagedSync(engine, { sourceId: f.sourceId, noPull: true, noEmbed: true, noExtract: true, rebindCheckout: true }),
      ).rejects.toMatchObject({ code: 'recovery_required' });

      // Remove moved stamp and test symlink refusal (both low-level rebind guard and managed sync).
      rmSync(join(f.root, PHYSICAL_ROOT_MARKER), { force: true });
      const realTarget = join(f.home, 'work', 'elsewhere');
      cpSync(f.root, realTarget, { recursive: true });
      rmSync(f.root, { recursive: true, force: true });
      symlinkSync(realTarget, f.root);
      expect(() => inspectLivePhysicalRootForRebind(f.root, {
        brainId: brain.brain_id,
        worktreeId: f.worktreeId,
        hostId: f.hostId,
        coordinationPath: f.binding.coordination_path!,
      })).toThrow(OperationError);
      await expect(
        performManagedSync(engine, { sourceId: f.sourceId, noPull: true, noEmbed: true, noExtract: true, rebindCheckout: true }),
      ).rejects.toMatchObject({ code: 'source_changed' });
    });
  }, 60_000);

  test('code source sharing a worktree with a writable source or historical file writes never auto-rebinds, and --dry-run never mutates markers', async () => {
    await withManagedSource({ files: { 'src/a.ts': 'export const a = 1;\n', 'docs/b.md': '# B\n' }, config: { strategy: 'code' } }, async (f) => {
      await performManagedSync(engine, { sourceId: f.sourceId, noPull: true, noEmbed: true, noExtract: true, strategy: 'code' });
      const beforeIno = readPhysicalRootReservation(f.root)!.initialInode;
      recreateCheckoutDirectory(f.root, { keepStamp: false, addCommit: { files: { 'src/a.ts': 'export const a = 2;\n' }, message: 'c2' } });

      // Dry-run must NEVER mutate ownership markers even with --rebind-checkout.
      await performManagedSync(engine, { sourceId: f.sourceId, noPull: true, noEmbed: true, noExtract: true, strategy: 'code', dryRun: true, rebindCheckout: true });
      expect(readPhysicalRootReservation(f.root)!.initialInode).toBe(beforeIno);
      expect(existsSync(join(f.root, PHYSICAL_ROOT_MARKER))).toBe(false);

      // Record a historical file write on this worktree -> auto-rebind must decline.
      await engine.executeRaw(
        `INSERT INTO persistence_requests(id,principal_kind,principal_id,request_id,operation,source_id,source_incarnation,slug,worktree_id,digest,authority,state,intent_bytes,terminal_reservation,outcome)
         VALUES($1::uuid,'local_cli',$2,$3::uuid,'put_page',$4,$5::uuid,'docs/b',$6::uuid,'d','{}'::jsonb,'committed',1,1,'{"persistence":{"file_written":true}}'::jsonb)`,
        [randomUUID(), randomUUID(), randomUUID(), f.sourceId, f.incarnation, f.worktreeId],
      );
      const autoDeclined = await performManagedSync(engine, { sourceId: f.sourceId, noPull: true, noEmbed: true, noExtract: true, strategy: 'code' });
      expect(autoDeclined.status).toBe('blocked_by_failures');
      expect(readPhysicalRootReservation(f.root)!.initialInode).toBe(beforeIno);
      expect(existsSync(join(f.root, PHYSICAL_ROOT_MARKER))).toBe(false);

      // Even without historical writes, sharing the worktree with an active writable source must decline auto-rebind.
      await disposePersistenceConsumer(engine);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await engine.executeRaw('DELETE FROM persistence_requests WHERE worktree_id=$1::uuid AND operation=\'put_page\'', [f.worktreeId]);
      const siblingId = `sib-${randomUUID().slice(0, 8)}`;
      await engine.executeRaw(
        'INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,\'{"strategy":"markdown"}\'::jsonb)',
        [siblingId, join(f.root, 'docs')],
      );
      const [sib] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation::text AS incarnation FROM sources WHERE id=$1', [siblingId]);
      await engine.executeRaw(
        'INSERT INTO persistence_source_bindings(source_id,source_incarnation,worktree_id,relative_path) VALUES($1,$2::uuid,$3::uuid,\'docs\')',
        [siblingId, sib.incarnation, f.worktreeId],
      );
      await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      const sharedDeclined = await performManagedSync(engine, { sourceId: f.sourceId, noPull: true, noEmbed: true, noExtract: true, strategy: 'code' });
      expect(sharedDeclined.status).toBe('blocked_by_failures');
      expect(readPhysicalRootReservation(f.root)!.initialInode).toBe(beforeIno);
      expect(existsSync(join(f.root, PHYSICAL_ROOT_MARKER))).toBe(false);
    });
  }, 60_000);

  test('CLI --strategy code override on a persisted markdown source and non-CLI cycle drain holders never trigger rebind', async () => {
    await withManagedSource({ files: { 'notes/m.md': '# M\n\nv1\n' }, config: { strategy: 'markdown' } }, async (f) => {
      await performManagedSync(engine, { sourceId: f.sourceId, noPull: true, noEmbed: true, noExtract: true });
      const beforeIno = readPhysicalRootReservation(f.root)!.initialInode;
      recreateCheckoutDirectory(f.root, { keepStamp: false, addCommit: { files: { 'notes/m.md': '# M\n\nv2\n' }, message: 'v2' } });

      // One-off --strategy code flag on a persisted markdown source must NOT trigger auto-rebind.
      const overrideSync = await performManagedSync(engine, { sourceId: f.sourceId, noPull: true, noEmbed: true, noExtract: true, strategy: 'code' });
      expect(overrideSync.status).toBe('blocked_by_failures');
      expect(readPhysicalRootReservation(f.root)!.initialInode).toBe(beforeIno);
      expect(existsSync(join(f.root, PHYSICAL_ROOT_MARKER))).toBe(false);
    });

    await withManagedSource({ files: { 'src/c.ts': 'export const c = 1;\n' }, config: { strategy: 'code' } }, async (f) => {
      await performManagedSync(engine, { sourceId: f.sourceId, noPull: true, noEmbed: true, noExtract: true, strategy: 'code' });
      const beforeIno = readPhysicalRootReservation(f.root)!.initialInode;
      recreateCheckoutDirectory(f.root, { keepStamp: false, addCommit: { files: { 'src/c.ts': 'export const c = 2;\n' }, message: 'v2' } });

      // Unattended cycle drain holder must never auto-rebind or invoke --rebind-checkout.
      const cycleAuto = await performManagedSync(engine, {
        sourceId: f.sourceId, noPull: true, noEmbed: true, noExtract: true, strategy: 'code', drainHolder: { kind: 'cycle', id: null },
      });
      expect(cycleAuto.status).toBe('blocked_by_failures');
      expect(readPhysicalRootReservation(f.root)!.initialInode).toBe(beforeIno);
      await expect(
        performManagedSync(engine, {
          sourceId: f.sourceId, noPull: true, noEmbed: true, noExtract: true, strategy: 'code', drainHolder: { kind: 'cycle', id: null }, rebindCheckout: true,
        }),
      ).rejects.toMatchObject({ code: 'permission_denied' });
    });
  }, 60_000);

  test('code source auto-rebind refuses when an unrelated repository is mounted at the same path (last_commit continuity)', async () => {
    await withManagedSource({ files: { 'src/orig.ts': 'export const orig = 1;\n' }, config: { strategy: 'code' } }, async (f) => {
      const first = await performManagedSync(engine, { sourceId: f.sourceId, noPull: true, noEmbed: true, noExtract: true, strategy: 'code' });
      expect(['first_sync', 'synced']).toContain(first.status);

      // Replace the checkout directory with a completely unrelated repository (and drop both ownership markers).
      rmSync(physicalRootReservationPath(f.root), { force: true });
      rmSync(f.root, { recursive: true, force: true });
      initRepo(f.root, { 'src/other.ts': 'export const other = 99;\n' });

      const autoResult = await performManagedSync(engine, { sourceId: f.sourceId, noPull: true, noEmbed: true, noExtract: true, strategy: 'code' });
      expect(autoResult.status).toBe('blocked_by_failures');
      expect(existsSync(physicalRootReservationPath(f.root))).toBe(false);
      expect(existsSync(join(f.root, PHYSICAL_ROOT_MARKER))).toBe(false);

      await expect(
        performManagedSync(engine, { sourceId: f.sourceId, noPull: true, noEmbed: true, noExtract: true, strategy: 'code', rebindCheckout: true }),
      ).rejects.toMatchObject({ code: 'recovery_required', detail: 'checkout_missing_authored_commits' });
    });
  }, 60_000);

  test('refuses --rebind-checkout when unverifiable local-only writes (v2 multi-page targets or skill bundle) exist', async () => {
    await withManagedSource({ files: { 'notes/multi.md': '# Multi\n\nv1\n' }, config: { strategy: 'markdown' } }, async (f) => {
      await performManagedSync(engine, { sourceId: f.sourceId, noPull: true, noEmbed: true, noExtract: true });
      const reqId = randomUUID();
      await engine.executeRaw(
        `INSERT INTO persistence_requests(id,principal_kind,principal_id,request_id,operation,source_id,source_incarnation,slug,worktree_id,digest,authority,state,intent_bytes,terminal_reservation,outcome)
         VALUES($1::uuid,'local_cli',$2,$3::uuid,'put_page',$4,$5::uuid,'notes/multi',$6::uuid,'d','{}'::jsonb,'committed',1,1,'{"persistence":{"file_written":true}}'::jsonb)`,
        [reqId, randomUUID(), randomUUID(), f.sourceId, f.incarnation, f.worktreeId],
      );
      await engine.executeRaw(
        `INSERT INTO persistence_effects(request_id,kind,data,state,source_id,source_incarnation,worktree_id,outcome)
         VALUES($1::uuid,'git','{"version":2,"targets":[{"relative_path":"notes/multi.md"}]}'::jsonb,'committed',$2,$3::uuid,$4::uuid,'{"git":"skipped","reason":"durability_not_enabled","push":"skipped"}'::jsonb)`,
        [reqId, f.sourceId, f.incarnation, f.worktreeId],
      );
      recreateCheckoutDirectory(f.root, { keepStamp: false });

      await expect(
        performManagedSync(engine, { sourceId: f.sourceId, noPull: true, noEmbed: true, noExtract: true, rebindCheckout: true }),
      ).rejects.toMatchObject({ code: 'recovery_required', detail: 'checkout_unverifiable_local_writes' });
    });

    // Also covers durability-enabled v2 targets effects whose outcome has no commit SHA.
    await withManagedSource({ files: { 'notes/multi2.md': '# Multi2\n\nv1\n' }, config: { strategy: 'markdown' } }, async (f) => {
      await performManagedSync(engine, { sourceId: f.sourceId, noPull: true, noEmbed: true, noExtract: true });
      const reqId = randomUUID();
      await engine.executeRaw(
        `INSERT INTO persistence_requests(id,principal_kind,principal_id,request_id,operation,source_id,source_incarnation,slug,worktree_id,digest,authority,state,intent_bytes,terminal_reservation,outcome)
         VALUES($1::uuid,'local_cli',$2,$3::uuid,'put_page',$4,$5::uuid,'notes/multi2',$6::uuid,'d','{}'::jsonb,'committed',1,1,'{"persistence":{"file_written":true}}'::jsonb)`,
        [reqId, randomUUID(), randomUUID(), f.sourceId, f.incarnation, f.worktreeId],
      );
      await engine.executeRaw(
        `INSERT INTO persistence_effects(request_id,kind,data,state,source_id,source_incarnation,worktree_id,outcome)
         VALUES($1::uuid,'git','{"version":2,"targets":[{"relative_path":"notes/multi2.md"}]}'::jsonb,'committed',$2,$3::uuid,$4::uuid,'{"git":"committed","push":"skipped"}'::jsonb)`,
        [reqId, f.sourceId, f.incarnation, f.worktreeId],
      );
      recreateCheckoutDirectory(f.root, { keepStamp: false });

      await expect(
        performManagedSync(engine, { sourceId: f.sourceId, noPull: true, noEmbed: true, noExtract: true, rebindCheckout: true }),
      ).rejects.toMatchObject({ code: 'recovery_required', detail: 'checkout_unverifiable_local_writes' });
    });
  }, 60_000);

  test('protects local-only deletes after page purge, refuses unsynced auto-rebind, and detects mid-rebind mutation under FOR UPDATE', async () => {
    // 1. Unsynced code source (last_commit IS NULL) never auto-rebinds without an existing bookmark.
    await withManagedSource({ files: { 'src/fresh.ts': 'export const f = 1;\n' }, config: { strategy: 'code' } }, async (f) => {
      const beforeIno = readPhysicalRootReservation(f.root)!.initialInode;
      recreateCheckoutDirectory(f.root, { keepStamp: false });
      const unsynced = await performManagedSync(engine, { sourceId: f.sourceId, noPull: true, noEmbed: true, noExtract: true, strategy: 'code' });
      expect(unsynced.status).toBe('blocked_by_failures');
      expect(readPhysicalRootReservation(f.root)!.initialInode).toBe(beforeIno);
    });

    // 2. Local-only delete (expected_hash: null) whose page row was purged still refuses if restored backup brings the file back.
    await withManagedSource({ files: { 'notes/gone.md': '# Gone\n\nsecret\n' }, config: { strategy: 'markdown' } }, async (f) => {
      await performManagedSync(engine, { sourceId: f.sourceId, noPull: true, noEmbed: true, noExtract: true });
      const reqId = randomUUID();
      await engine.executeRaw(
        `INSERT INTO persistence_requests(id,principal_kind,principal_id,request_id,operation,source_id,source_incarnation,slug,worktree_id,digest,authority,state,intent_bytes,terminal_reservation,outcome)
         VALUES($1::uuid,'local_cli',$2,$3::uuid,'delete_page',$4,$5::uuid,'notes/gone',$6::uuid,'d','{}'::jsonb,'committed',1,1,'{"persistence":{"file_written":true}}'::jsonb)`,
        [reqId, randomUUID(), randomUUID(), f.sourceId, f.incarnation, f.worktreeId],
      );
      await engine.executeRaw(
        `INSERT INTO persistence_effects(request_id,kind,data,state,source_id,source_incarnation,worktree_id,outcome)
         VALUES($1::uuid,'git','{"relative_path":"notes/gone.md","expected_hash":null}'::jsonb,'committed',$2,$3::uuid,$4::uuid,'{"git":"skipped","reason":"durability_not_enabled","push":"skipped"}'::jsonb)`,
        [reqId, f.sourceId, f.incarnation, f.worktreeId],
      );
      // Simulate page row purged after retention window while backup restores notes/gone.md.
      await disposePersistenceConsumer(engine);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await engine.executeRaw(`DELETE FROM pages WHERE source_id=$1 AND slug='notes/gone'`, [f.sourceId]);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      recreateCheckoutDirectory(f.root, { keepStamp: false });

      await expect(
        performManagedSync(engine, { sourceId: f.sourceId, noPull: true, noEmbed: true, noExtract: true, rebindCheckout: true }),
      ).rejects.toMatchObject({ code: 'recovery_required', detail: 'checkout_missing_uncommitted_writes' });
    });

    // 3. hardenedGitAsync maps already-aborted AbortSignal to timeout and unknown SHA to exit.
    await withManagedSource({ files: { 'notes/async.md': '# Async\n' }, config: { strategy: 'markdown' } }, async (f) => {
      const ac = new AbortController();
      ac.abort();
      const aborted = await hardenedGitAsync(f.root, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { timeoutMs: 5_000, maxBytes: 4096, signal: ac.signal });
      expect(aborted).toEqual({ ok: false, reason: 'timeout' });
      const missing = await hardenedGitAsync(f.root, ['rev-parse', '--verify', '--quiet', `${'0'.repeat(40)}^{commit}`], { timeoutMs: 5_000, maxBytes: 4096, stderr: true });
      expect(missing.ok).toBe(false);
      if (!missing.ok) expect(missing.reason).toBe('exit');
    });

    // 4. Mid-rebind file mutation between first verification and FOR UPDATE publication refuses with rebind_state_changed.
    await withManagedSource({ files: { 'notes/race.md': '# Race\n\nv1\n' }, config: { strategy: 'markdown' } }, async (f) => {
      await performManagedSync(engine, { sourceId: f.sourceId, noPull: true, noEmbed: true, noExtract: true });
      const expectedBody = '# Race\n\nv2 uncommitted\n';
      const reqId = randomUUID();
      await engine.executeRaw(
        `INSERT INTO persistence_requests(id,principal_kind,principal_id,request_id,operation,source_id,source_incarnation,slug,worktree_id,digest,authority,state,intent_bytes,terminal_reservation,outcome)
         VALUES($1::uuid,'local_cli',$2,$3::uuid,'put_page',$4,$5::uuid,'notes/race',$6::uuid,'d','{}'::jsonb,'committed',1,1,'{"persistence":{"file_written":true}}'::jsonb)`,
        [reqId, randomUUID(), randomUUID(), f.sourceId, f.incarnation, f.worktreeId],
      );
      await engine.executeRaw(
        `INSERT INTO persistence_effects(request_id,kind,data,state,source_id,source_incarnation,worktree_id,outcome)
         VALUES($1::uuid,'git',$2::text::jsonb,'committed',$3,$4::uuid,$5::uuid,'{"git":"skipped","reason":"durability_not_enabled","push":"skipped"}'::jsonb)`,
        [reqId, JSON.stringify({ relative_path: 'notes/race.md', expected_hash: sha256(expectedBody) }), f.sourceId, f.incarnation, f.worktreeId],
      );
      const beforeIno = readPhysicalRootReservation(f.root)!.initialInode;
      recreateCheckoutDirectory(f.root, { keepStamp: false });
      writeFileSync(join(f.root, 'notes/race.md'), expectedBody);

      const origTx = engine.transaction;
      const hadOwnTx = Object.prototype.hasOwnProperty.call(engine, 'transaction');
      let rebindTxCalls = 0;
      (engine as { transaction: typeof engine.transaction }).transaction = (async function (this: BrainEngine, fn: any, opts?: any) {
        if (this === engine) {
          rebindTxCalls += 1;
          // On the second outermost transaction (Phase C FOR UPDATE re-check), mutate the verified file on disk.
          if (rebindTxCalls === 2) writeFileSync(join(f.root, 'notes/race.md'), '# Race\n\nmutated mid-rebind\n');
        }
        return origTx.call(this, fn, opts);
      }) as typeof engine.transaction;
      try {
        await expect(
          performManagedSync(engine, { sourceId: f.sourceId, noPull: true, noEmbed: true, noExtract: true, rebindCheckout: true }),
        ).rejects.toMatchObject({ code: 'recovery_required', detail: 'rebind_state_changed' });
      } finally {
        if (hadOwnTx) (engine as { transaction: typeof engine.transaction }).transaction = origTx;
        else delete (engine as Partial<BrainEngine>).transaction;
      }
      expect(readPhysicalRootReservation(f.root)!.initialInode).toBe(beforeIno);
      expect(existsSync(join(f.root, PHYSICAL_ROOT_MARKER))).toBe(false);
    });
  }, 60_000);

  test('covers push-retry commit-less effects, request-level git-first v2 targets, and non-blocking FIFO hook probes', async () => {
    // 1. Push-retry git effect ({ git: "unchanged", push: "committed" }) without a commit SHA still enforces disk-hash parity.
    await withManagedSource({ files: { 'notes/retry.md': '# Retry\n\nv1\n' }, config: { strategy: 'markdown' } }, async (f) => {
      await performManagedSync(engine, { sourceId: f.sourceId, noPull: true, noEmbed: true, noExtract: true });
      const expectedBody = '# Retry\n\nv2 push-retried\n';
      const reqId = randomUUID();
      await engine.executeRaw(
        `INSERT INTO persistence_requests(id,principal_kind,principal_id,request_id,operation,source_id,source_incarnation,slug,worktree_id,digest,authority,state,intent_bytes,terminal_reservation,outcome)
         VALUES($1::uuid,'local_cli',$2,$3::uuid,'put_page',$4,$5::uuid,'notes/retry',$6::uuid,'d','{}'::jsonb,'committed',1,1,'{"persistence":{"file_written":true}}'::jsonb)`,
        [reqId, randomUUID(), randomUUID(), f.sourceId, f.incarnation, f.worktreeId],
      );
      await engine.executeRaw(
        `INSERT INTO persistence_effects(request_id,kind,data,state,source_id,source_incarnation,worktree_id,outcome)
         VALUES($1::uuid,'git',$2::text::jsonb,'committed',$3,$4::uuid,$5::uuid,'{"git":"unchanged","push":"committed"}'::jsonb)`,
        [reqId, JSON.stringify({ relative_path: 'notes/retry.md', expected_hash: sha256(expectedBody) }), f.sourceId, f.incarnation, f.worktreeId],
      );
      recreateCheckoutDirectory(f.root, { keepStamp: false });
      await expect(
        performManagedSync(engine, { sourceId: f.sourceId, noPull: true, noEmbed: true, noExtract: true, rebindCheckout: true }),
      ).rejects.toMatchObject({ code: 'recovery_required', detail: 'checkout_missing_uncommitted_writes' });
      writeFileSync(join(f.root, 'notes/retry.md'), expectedBody);
      const ok = await performManagedSync(engine, { sourceId: f.sourceId, noPull: true, noEmbed: true, noExtract: true, rebindCheckout: true });
      expect(['first_sync', 'synced', 'up_to_date']).toContain(ok.status);
    });

    // 2. Git-first multi-page (targets) push-only effect whose request already recorded outcome.persistence.git_commit rebinds cleanly when commit is in HEAD.
    await withManagedSource({ files: { 'notes/multi.md': '# Multi\n\nv1\n' }, config: { strategy: 'markdown' } }, async (f) => {
      await performManagedSync(engine, { sourceId: f.sourceId, noPull: true, noEmbed: true, noExtract: true });
      const { head: headAfter } = recreateCheckoutDirectory(f.root, {
        keepStamp: false,
        addCommit: { files: { 'notes/multi.md': '# Multi\n\nv2\n' }, message: 'git-first multi-page' },
      });
      const reqId = randomUUID();
      await engine.executeRaw(
        `INSERT INTO persistence_requests(id,principal_kind,principal_id,request_id,operation,source_id,source_incarnation,slug,worktree_id,digest,authority,state,intent_bytes,terminal_reservation,outcome)
         VALUES($1::uuid,'local_cli',$2,$3::uuid,'put_page',$4,$5::uuid,'notes/multi',$6::uuid,'d','{}'::jsonb,'committed',1,1,$7::text::jsonb)`,
        [reqId, randomUUID(), randomUUID(), f.sourceId, f.incarnation, f.worktreeId, JSON.stringify({ persistence: { file_written: true, git_commit: headAfter } })],
      );
      await engine.executeRaw(
        `INSERT INTO persistence_effects(request_id,kind,data,state,source_id,source_incarnation,worktree_id,outcome)
         VALUES($1::uuid,'git',$2::text::jsonb,'committed',$3,$4::uuid,$5::uuid,'{"git":"unchanged","push":"committed"}'::jsonb)`,
        [reqId, JSON.stringify({ v: 2, targets: [{ relative_path: 'notes/multi.md' }] }), f.sourceId, f.incarnation, f.worktreeId],
      );
      const res = await performManagedSync(engine, { sourceId: f.sourceId, noPull: true, noEmbed: true, noExtract: true, rebindCheckout: true });
      expect(['first_sync', 'synced']).toContain(res.status);
    });

    // 3. A non-regular FIFO at .git/hooks/post-commit when git_durability is NULL fails closed immediately without blocking auto-rebind.
    await withManagedSource({ files: { 'src/a.ts': 'export const a = 1;\n' }, config: { strategy: 'code' } }, async (f) => {
      await performManagedSync(engine, { sourceId: f.sourceId, noPull: true, noEmbed: true, noExtract: true, strategy: 'code' });
      await engine.executeRaw('UPDATE persistence_host_bindings SET git_durability=NULL WHERE worktree_id=$1::uuid', [f.worktreeId]);
      recreateCheckoutDirectory(f.root, { keepStamp: false });
      const hookPath = join(f.root, '.git', 'hooks', 'post-commit');
      rmSync(hookPath, { force: true });
      const mkfifo = spawnSync('mkfifo', [hookPath], { encoding: 'utf8' });
      if (mkfifo.status === 0) {
        const start = Date.now();
        expect(hasLegacyDurabilityHookSafe(f.root, '.git')).toBe(true);
        const [brainRow] = await engine.executeRaw<{ brain_id: string }>('SELECT brain_id::text AS brain_id FROM persistence_brain WHERE singleton=1');
        const opts = { sourceId: f.sourceId, noPull: true, noEmbed: true, noExtract: true, strategy: 'code' as const };
        const context = (await resolveManagedSyncContext(engine, opts))!;
        const authority = await managedSyncAuthority(engine, context.sourceId, context.incarnation, context.root, brainRow.brain_id);
        const result = await maybeRebindLocalCheckout(engine, { context, authority, opts, brainId: brainRow.brain_id });
        expect(result).toEqual({ rebound: false });
        expect(Date.now() - start).toBeLessThan(5_000);
        expect(existsSync(join(f.root, PHYSICAL_ROOT_MARKER))).toBe(false);
      }
    });
  }, 60_000);
});
