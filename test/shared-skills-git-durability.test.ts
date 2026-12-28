/**
 * #10357: shared-skill bundle publications (`adoptSharedSkillpack`, `put_skill`,
 * `delete_skill`) on a git-backed canonical worktree queue coordinated Git
 * effects that commit and push `skillpack.json`, `skills/`, and `LICENSE`
 * through the persistence writer so `git status` stays clean and
 * `assessBackupRepository` verifies the canonical repo as `ok` / `verified`.
 */
import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { claimWorktree, getWorktreeBinding } from '../src/core/persistence/ownership.ts';
import { activateSharedSkillPersistence } from '../src/core/persistence/skill-activation.ts';
import { disposePersistenceConsumer, startPersistenceConsumer } from '../src/core/persistence/service.ts';
import { runPersistenceEffects } from '../src/core/persistence/effects.ts';
import { localHostId } from '../src/core/persistence/identity.ts';
import { CONSUMER_CAPABILITIES } from '../src/core/persistence/consumer-heartbeat.ts';
import { planGitDurabilityCatchUp, requeueGitDurabilityCatchUp } from '../src/core/persistence/git-durability-policy.ts';
import { declarePersistenceProtocol } from '../src/core/persistence/protocol.ts';
import { adoptSharedSkillpack, submitSharedSkillMutation } from '../src/core/shared-skills/publication.ts';
import type { SharedSkillPolicy } from '../src/core/shared-skills/model.ts';
import { assessBackupRepository } from '../src/core/backup/repository.ts';
import { makeGitFixture } from './helpers/git-fixture.ts';
import { withEnv } from './helpers/with-env.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';

const POLICY: SharedSkillPolicy = {
  version: 1,
  enabled: true,
  classes: ['prose', 'reference'],
  audiences: ['readers'],
  requirements: [],
  allow_follow: true,
};

function git(root: string, ...args: string[]): string {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

async function withPausedBackgroundEffects<T>(
  engine: OperationContext['engine'],
  config: OperationContext['config'],
  fn: () => Promise<T>,
): Promise<T> {
  const consumer = startPersistenceConsumer(engine, config) as unknown as {
    withBackgroundEffectsPaused: <R>(inner: () => Promise<R>) => Promise<R>;
  };
  return consumer.withBackgroundEffectsPaused(fn);
}

describe('#10357: shared-skill bundle publications queue coordinated Git effects', () => {
  test('adopt, put_skill, and delete_skill commit and push bundle files cleanly with backup verified', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-skill-git-10357-'));
    try {
      await withEnv({ GBRAIN_HOME: join(dir, 'home'), DATABASE_URL: undefined }, async () => {
        const isolated = await isolatedSharedSkillsEngine();
        const engine = isolated.engine;
        try {
          const root = join(dir, 'brain');
          const remote = join(dir, 'origin.git');
          mkdirSync(root);
          await makeGitFixture(root);
          git(root, 'branch', '-M', 'main');
          writeFileSync(join(root, 'README.md'), '# Fixture brain\n');
          git(root, 'add', '.');
          git(root, 'commit', '-m', 'initial');
          git(dir, 'init', '--bare', '-b', 'main', remote);
          git(root, 'remote', 'add', 'origin', remote);
          git(root, 'push', '-u', 'origin', 'main');

          await engine.executeRaw('UPDATE sources SET local_path=$1 WHERE id=$2', [root, 'default']);
          const binding = await claimWorktree(engine, 'default', root);
          await engine.transaction(async (tx) => {
            await declarePersistenceProtocol(tx);
            await tx.executeRaw("UPDATE persistence_host_bindings SET git_durability='enabled' WHERE worktree_id=$1::uuid", [binding.worktree_id]);
          });
          await activateSharedSkillPersistence(engine, { confirmQuiesced: true });

          const ctx: OperationContext = {
            engine,
            config: { engine: 'pglite', embedding_disabled: true } as never,
            logger: { info() {}, warn() {}, error() {} },
            dryRun: false,
            remote: false,
            sourceId: 'default',
          };

          await withPausedBackgroundEffects(engine, ctx.config, async () => {
          const skillBody = (v: string) => `---\nname: alpha\ndescription: Synthetic skill ${v}\ntriggers: [alpha task]\n---\n\n# Alpha ${v}\n`;
          await adoptSharedSkillpack(ctx, 'default', {
            pack_id: 'brain-skills',
            policy: POLICY,
            skills: [{ pack_id: 'brain-skills', name: 'alpha', expected_revision: null, files: [{ path: 'skills/alpha/SKILL.md', content: skillBody('v1'), file_class: 'prose' }] }],
            initial_files: { LICENSE: 'MIT License\n' },
          });

          const hostId = localHostId();
          for (let i = 0; i < 4; i++) {
            if (!(await runPersistenceEffects(engine, ctx.config, { hostId, limit: 10 }))) break;
          }

          expect(git(root, 'status', '--porcelain')).toBe('');
          const now = new Date('2026-10-01T12:00:00Z');
          const afterAdopt = await assessBackupRepository(root, 'source_repo', 'default', now, { remaining: 4 });
          expect(afterAdopt.state).toBe('ok');
          expect(afterAdopt.verification?.state).toBe('verified');
          expect(git(remote, 'ls-tree', '-r', '--name-only', 'main')).toContain('skillpack.json');
          expect(git(remote, 'ls-tree', '-r', '--name-only', 'main')).toContain('skills/alpha/SKILL.md');
          expect(git(remote, 'ls-tree', '-r', '--name-only', 'main')).toContain('LICENSE');

          // put_skill update stamps persistence.git_state === 'queued' and commits & pushes cleanly.
          const [headRow] = await engine.executeRaw<{ revision: string }>("SELECT revision FROM shared_skill_heads WHERE name='alpha'");
          const putRes = await submitSharedSkillMutation(ctx, 'put_skill', {
            pack_id: 'brain-skills',
            name: 'alpha',
            expected_revision: headRow!.revision,
            files: [{ path: 'skills/alpha/SKILL.md', content: skillBody('v2'), file_class: 'prose' }],
          });
          expect((putRes as { persistence?: { git_state?: string } }).persistence?.git_state).toBe('queued');
          for (let i = 0; i < 4; i++) {
            if (!(await runPersistenceEffects(engine, ctx.config, { hostId, limit: 10 }))) break;
          }
          expect(git(root, 'status', '--porcelain')).toBe('');
          const afterPut = await assessBackupRepository(root, 'source_repo', 'default', now, { remaining: 4 });
          expect(afterPut.state).toBe('ok');
          expect(afterPut.verification?.state).toBe('verified');

          // delete_skill removes skill file + updates skillpack.json cleanly in Git.
          const [headRow2] = await engine.executeRaw<{ revision: string }>("SELECT revision FROM shared_skill_heads WHERE name='alpha'");
          await submitSharedSkillMutation(ctx, 'delete_skill', {
            pack_id: 'brain-skills',
            name: 'alpha',
            expected_revision: headRow2!.revision,
          });
          for (let i = 0; i < 4; i++) {
            if (!(await runPersistenceEffects(engine, ctx.config, { hostId, limit: 10 }))) break;
          }
          expect(git(root, 'status', '--porcelain')).toBe('');
          const afterDelete = await assessBackupRepository(root, 'source_repo', 'default', now, { remaining: 4 });
          expect(afterDelete.state).toBe('ok');
          expect(afterDelete.verification?.state).toBe('verified');
          expect(git(remote, 'ls-tree', '-r', '--name-only', 'main')).not.toContain('skills/alpha/SKILL.md');
          });
        } finally {
          await disposePersistenceConsumer(engine);
          await isolated.close();
        }
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test('durability catch-up picks up skill_bundle Git effects skipped while durability was disabled', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-skill-catchup-10357-'));
    try {
      await withEnv({ GBRAIN_HOME: join(dir, 'home'), DATABASE_URL: undefined }, async () => {
        const isolated = await isolatedSharedSkillsEngine();
        const engine = isolated.engine;
        try {
          const root = join(dir, 'brain');
          const remote = join(dir, 'origin.git');
          mkdirSync(root);
          await makeGitFixture(root);
          git(root, 'branch', '-M', 'main');
          writeFileSync(join(root, 'README.md'), '# Fixture brain\n');
          git(root, 'add', '.');
          git(root, 'commit', '-m', 'initial');
          git(dir, 'init', '--bare', '-b', 'main', remote);
          git(root, 'remote', 'add', 'origin', remote);
          git(root, 'push', '-u', 'origin', 'main');

          await engine.executeRaw('UPDATE sources SET local_path=$1 WHERE id=$2', [root, 'default']);
          const binding = await claimWorktree(engine, 'default', root);
          await activateSharedSkillPersistence(engine, { confirmQuiesced: true });

          const ctx: OperationContext = {
            engine,
            config: { engine: 'pglite', embedding_disabled: true } as never,
            logger: { info() {}, warn() {}, error() {} },
            dryRun: false,
            remote: false,
            sourceId: 'default',
          };

          await withPausedBackgroundEffects(engine, ctx.config, async () => {
          await adoptSharedSkillpack(ctx, 'default', {
            pack_id: 'brain-skills',
            policy: POLICY,
            skills: [
              { pack_id: 'brain-skills', name: 'beta', expected_revision: null, files: [{ path: 'skills/beta/SKILL.md', content: '---\nname: beta\ndescription: Beta v1\ntriggers: [beta]\n---\n\n# Beta v1\n', file_class: 'prose' }] },
              { pack_id: 'brain-skills', name: 'gamma', expected_revision: null, files: [{ path: 'skills/gamma/SKILL.md', content: '---\nname: gamma\ndescription: Gamma\ntriggers: [gamma]\n---\n\n# Gamma\n', file_class: 'prose' }] },
            ],
            initial_files: { LICENSE: 'MIT\n' },
          });
          // Update one adopted skill while durability is off (superseding BOTH beta and skillpack.json, leaving gamma + LICENSE intact):
          // catch-up must commit unchanged siblings from adoption AND the updated beta + latest manifest.
          const [betaHead] = await engine.executeRaw<{ revision: string }>("SELECT revision FROM shared_skill_heads WHERE name='beta'");
          await submitSharedSkillMutation(ctx, 'put_skill', {
            pack_id: 'brain-skills',
            name: 'beta',
            expected_revision: betaHead!.revision,
            files: [{ path: 'skills/beta/SKILL.md', content: '---\nname: beta\ndescription: Beta v2\ntriggers: [beta]\n---\n\n# Beta v2\n', file_class: 'prose' }],
          });

          const hostId = localHostId();
          for (let i = 0; i < 6; i++) {
            if (!(await runPersistenceEffects(engine, ctx.config, { hostId, limit: 10 }))) break;
          }
          // Durability was off -> both skill_bundle effects skipped and both planned for catch-up.
          const liveBinding = (await getWorktreeBinding(engine, 'default', hostId))!;
          const plan = await planGitDurabilityCatchUp(engine, liveBinding);
          expect(plan.length).toBe(2);

          await engine.transaction(async (tx) => {
            await declarePersistenceProtocol(tx);
            await tx.executeRaw("UPDATE persistence_host_bindings SET git_durability='enabled' WHERE worktree_id=$1::uuid", [binding.worktree_id]);
            await requeueGitDurabilityCatchUp(tx, liveBinding, plan.map((e) => e.id));
          });
          for (let i = 0; i < 6; i++) {
            if (!(await runPersistenceEffects(engine, ctx.config, { hostId, limit: 10 }))) break;
          }
          expect(git(root, 'status', '--porcelain')).toBe('');
          const remoteTree = git(remote, 'ls-tree', '-r', '--name-only', 'main');
          expect(remoteTree).toContain('skills/beta/SKILL.md');
          expect(remoteTree).toContain('skills/gamma/SKILL.md');
          expect(remoteTree).toContain('LICENSE');
          expect(remoteTree).toContain('skillpack.json');
          const afterCatchUp = await assessBackupRepository(root, 'source_repo', 'default', new Date('2026-10-01T12:00:00Z'), { remaining: 4 });
          expect(afterCatchUp.state).toBe('ok');
          expect(afterCatchUp.verification?.state).toBe('verified');
          });
        } finally {
          await disposePersistenceConsumer(engine);
          await isolated.close();
        }
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test('preserves user staged index edit on skillpack.json instead of overwriting it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-skill-staged-10357-'));
    try {
      await withEnv({ GBRAIN_HOME: join(dir, 'home'), DATABASE_URL: undefined }, async () => {
        const isolated = await isolatedSharedSkillsEngine();
        const engine = isolated.engine;
        try {
          const root = join(dir, 'brain');
          const remote = join(dir, 'origin.git');
          mkdirSync(root);
          await makeGitFixture(root);
          git(root, 'branch', '-M', 'main');
          writeFileSync(join(root, 'README.md'), '# Fixture brain\n');
          git(root, 'add', '.');
          git(root, 'commit', '-m', 'initial');
          git(dir, 'init', '--bare', '-b', 'main', remote);
          git(root, 'remote', 'add', 'origin', remote);
          git(root, 'push', '-u', 'origin', 'main');

          await engine.executeRaw('UPDATE sources SET local_path=$1 WHERE id=$2', [root, 'default']);
          const binding = await claimWorktree(engine, 'default', root);
          await engine.transaction(async (tx) => {
            await declarePersistenceProtocol(tx);
            await tx.executeRaw("UPDATE persistence_host_bindings SET git_durability='enabled' WHERE worktree_id=$1::uuid", [binding.worktree_id]);
          });
          await activateSharedSkillPersistence(engine, { confirmQuiesced: true });
          const ctx: OperationContext = {
            engine,
            config: { engine: 'pglite', embedding_disabled: true } as never,
            logger: { info() {}, warn() {}, error() {} },
            dryRun: false,
            remote: false,
            sourceId: 'default',
          };

          await withPausedBackgroundEffects(engine, ctx.config, async () => {
          await adoptSharedSkillpack(ctx, 'default', {
            pack_id: 'brain-skills',
            policy: POLICY,
            skills: [{ pack_id: 'brain-skills', name: 'alpha', expected_revision: null, files: [{ path: 'skills/alpha/SKILL.md', content: '---\nname: alpha\ndescription: Alpha\ntriggers: [alpha]\n---\n\n# Alpha\n', file_class: 'prose' }] }],
          });
          const hostId = localHostId();
          for (let i = 0; i < 4; i++) {
            if (!(await runPersistenceEffects(engine, ctx.config, { hostId, limit: 10 }))) break;
          }
          expect(git(root, 'status', '--porcelain')).toBe('');

          const headManifest = git(root, 'show', 'HEAD:skillpack.json');
          writeFileSync(join(root, 'skillpack.json'), '{"user_staged_edit":true}\n');
          git(root, 'add', 'skillpack.json');
          const stagedBlob = git(root, 'rev-parse', ':skillpack.json');
          writeFileSync(join(root, 'skillpack.json'), headManifest + '\n');

          await submitSharedSkillMutation(ctx, 'put_skill', {
            pack_id: 'brain-skills',
            name: 'delta',
            expected_revision: null,
            files: [{ path: 'skills/delta/SKILL.md', content: '---\nname: delta\ndescription: Delta\ntriggers: [delta]\n---\n\n# Delta\n', file_class: 'prose' }],
          });
          await runPersistenceEffects(engine, ctx.config, { hostId, limit: 10 });

          expect(git(root, 'rev-parse', ':skillpack.json')).toBe(stagedBlob);
          // Bundle commit is atomic: unaffected skills/delta/SKILL.md must NOT have been committed either.
          expect(git(root, 'ls-tree', '-r', '--name-only', 'HEAD')).not.toContain('skills/delta/SKILL.md');
          const [eff] = await engine.executeRaw<{ state: string; error_code: string | null; data: { parked?: Array<{ error_code?: string }> } }>(
            "SELECT state, error_code, data FROM persistence_effects WHERE kind='git' ORDER BY id DESC LIMIT 1",
          );
          expect(eff?.state).toBe('failed');
          expect(eff?.error_code).toBe('targets_parked');
          expect(eff?.data?.parked?.some((p) => p.error_code === 'git_target_changed')).toBe(true);

          // Partial mismatch: clear staged index conflict (keeping published delta files on disk matching DB), publish epsilon, then tamper with epsilon's SKILL.md while leaving skillpack.json matching -> must NOT commit manifest alone.
          git(root, 'reset', 'HEAD', '--', 'skillpack.json');
          const headBeforeEps = git(root, 'rev-parse', 'HEAD');
          await submitSharedSkillMutation(ctx, 'put_skill', {
            pack_id: 'brain-skills',
            name: 'epsilon',
            expected_revision: null,
            files: [{ path: 'skills/epsilon/SKILL.md', content: '---\nname: epsilon\ndescription: Epsilon\ntriggers: [epsilon]\n---\n\n# Epsilon\n', file_class: 'prose' }],
          });
          writeFileSync(join(root, 'skills/epsilon/SKILL.md'), '---\nname: epsilon\ndescription: Tampered\ntriggers: [epsilon]\n---\n\n# Tampered\n');
          await runPersistenceEffects(engine, ctx.config, { hostId, limit: 10 });
          expect(git(root, 'rev-parse', 'HEAD')).toBe(headBeforeEps);
          const [partialEff] = await engine.executeRaw<{ state: string; error_code: string | null; data: { parked?: Array<{ error_code?: string }> } }>(
            "SELECT state, error_code, data FROM persistence_effects WHERE kind='git' ORDER BY id DESC LIMIT 1",
          );
          expect(partialEff?.state).toBe('failed');
          expect(partialEff?.error_code).toBe('targets_parked');
          expect(partialEff?.data?.parked?.some((p) => p.error_code === 'git_target_changed')).toBe(true);
          });
        } finally {
          await disposePersistenceConsumer(engine);
          await isolated.close();
        }
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test('tracked subdirectory binding commits bundle, push retry still pushes superseded local commit, and rolling upgrade gates emission', async () => {
    expect(CONSUMER_CAPABILITIES).toContain('skill_bundle_git_1');
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-skill-subdir-10357-'));
    try {
      await withEnv({ GBRAIN_HOME: join(dir, 'home'), DATABASE_URL: undefined }, async () => {
        const isolated = await isolatedSharedSkillsEngine();
        const engine = isolated.engine;
        try {
          const repo = join(dir, 'repo');
          const sub = join(repo, 'brain');
          const remote = join(dir, 'origin.git');
          mkdirSync(sub, { recursive: true });
          await makeGitFixture(repo);
          git(repo, 'branch', '-M', 'main');
          writeFileSync(join(sub, 'README.md'), '# Tracked subdir brain\n');
          git(repo, 'add', '.');
          git(repo, 'commit', '-m', 'initial tracked subdir');
          git(dir, 'init', '--bare', '-b', 'main', remote);
          git(repo, 'remote', 'add', 'origin', remote);
          git(repo, 'push', '-u', 'origin', 'main');

          await engine.executeRaw('UPDATE sources SET local_path=$1 WHERE id=$2', [sub, 'default']);
          const binding = await claimWorktree(engine, 'default', sub);
          await engine.transaction(async (tx) => {
            await declarePersistenceProtocol(tx);
            await tx.executeRaw("UPDATE persistence_host_bindings SET git_durability='enabled' WHERE worktree_id=$1::uuid", [binding.worktree_id]);
          });
          await activateSharedSkillPersistence(engine, { confirmQuiesced: true });
          const ctx: OperationContext = {
            engine,
            config: { engine: 'pglite', embedding_disabled: true } as never,
            logger: { info() {}, warn() {}, error() {} },
            dryRun: false,
            remote: false,
            sourceId: 'default',
          };

          const hostId = localHostId();
          await engine.executeRaw(
            "INSERT INTO persistence_consumers(host_id,kind,pid,nonce,mode,host_json_path,persistence_home,version,capabilities,started_at,renewed_at) VALUES($1::uuid,'serve',999998,'old-skill-nonce','full','/tmp/old.json','/tmp','0.60.0',ARRAY['refresh_barrier_1']::text[],now(),now())",
            [hostId],
          );
          await expect(adoptSharedSkillpack(ctx, 'default', {
            pack_id: 'brain-skills',
            policy: POLICY,
            skills: [{ pack_id: 'brain-skills', name: 'sub1', expected_revision: null, files: [{ path: 'skills/sub1/SKILL.md', content: '---\nname: sub1\ndescription: Sub1\ntriggers: [sub1]\n---\n\n# Sub1\n', file_class: 'prose' }] }],
          })).rejects.toThrow(/skill-bundle Git durability|writer_not_quiesced/);
          const suppressedEffects = await engine.executeRaw<{ id: string }>("SELECT id::text AS id FROM persistence_effects WHERE kind='git'");
          expect(suppressedEffects).toHaveLength(0);

          await engine.executeRaw("DELETE FROM persistence_consumers WHERE nonce='old-skill-nonce'");
          await withPausedBackgroundEffects(engine, ctx.config, async () => {
          await submitSharedSkillMutation(ctx, 'put_skill', {
            pack_id: 'brain-skills',
            name: 'sub1',
            expected_revision: null,
            files: [{ path: 'skills/sub1/SKILL.md', content: '---\nname: sub1\ndescription: Sub1\ntriggers: [sub1]\n---\n\n# Sub1\n', file_class: 'prose' }],
          });
          for (let i = 0; i < 4; i++) {
            if (!(await runPersistenceEffects(engine, ctx.config, { hostId, limit: 10 }))) break;
          }
          expect(git(remote, 'ls-tree', '-r', '--name-only', 'main')).toContain('brain/skills/sub1/SKILL.md');
          const brokenRemote = join(dir, 'missing-remote.git');
          git(repo, 'remote', 'set-url', 'origin', brokenRemote);
          await submitSharedSkillMutation(ctx, 'put_skill', {
            pack_id: 'brain-skills',
            name: 'sub2',
            expected_revision: null,
            files: [{ path: 'skills/sub2/SKILL.md', content: '---\nname: sub2\ndescription: Sub2\ntriggers: [sub2]\n---\n\n# Sub2\n', file_class: 'prose' }],
          });
          await runPersistenceEffects(engine, ctx.config, { hostId, limit: 10 });
          expect(Number(git(repo, 'rev-list', '--count', 'origin/main..HEAD'))).toBeGreaterThanOrEqual(1);
          const committedSha = git(repo, 'rev-parse', 'HEAD');

          writeFileSync(join(sub, 'skills/sub2/SKILL.md'), '---\nname: sub2\ndescription: Edited\ntriggers: [sub2]\n---\n\n# Edited\n');
          writeFileSync(join(sub, 'skillpack.json'), '{"mutated":true}\n');
          git(repo, 'remote', 'set-url', 'origin', remote);
          await engine.transaction(async (tx) => {
            await declarePersistenceProtocol(tx);
            await tx.executeRaw("UPDATE persistence_effects SET next_attempt_at=now()-interval '1 second' WHERE kind='git' AND state='queued'");
          });
          await runPersistenceEffects(engine, ctx.config, { hostId, limit: 10 });

          expect(git(remote, 'rev-parse', 'refs/heads/main')).toBe(committedSha);
          expect(git(remote, 'ls-tree', '-r', '--name-only', 'main')).toContain('brain/skills/sub2/SKILL.md');
          });
        } finally {
          await disposePersistenceConsumer(engine);
          await isolated.close();
        }
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test('refuses skill publication fail-closed when HEAD tracks a bundle path as a tree entry', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-skill-tree-10357-'));
    try {
      await withEnv({ GBRAIN_HOME: join(dir, 'home'), DATABASE_URL: undefined }, async () => {
        const isolated = await isolatedSharedSkillsEngine();
        const engine = isolated.engine;
        try {
          const root = join(dir, 'brain');
          mkdirSync(join(root, 'skills', 'treeclash', 'SKILL.md'), { recursive: true });
          await makeGitFixture(root);
          git(root, 'branch', '-M', 'main');
          writeFileSync(join(root, 'skills', 'treeclash', 'SKILL.md', 'nested.txt'), 'tree collision\n');
          git(root, 'add', '.');
          git(root, 'commit', '-m', 'commit directory at SKILL.md');
          // Remove from working tree so publication reaches attachSkillBundleHeadPins and sees tree entry in HEAD.
          rmSync(join(root, 'skills', 'treeclash', 'SKILL.md'), { recursive: true, force: true });

          await engine.executeRaw('UPDATE sources SET local_path=$1 WHERE id=$2', [root, 'default']);
          await claimWorktree(engine, 'default', root);
          await activateSharedSkillPersistence(engine, { confirmQuiesced: true });
          const ctx: OperationContext = {
            engine,
            config: { engine: 'pglite', embedding_disabled: true } as never,
            logger: { info() {}, warn() {}, error() {} },
            dryRun: false,
            remote: false,
            sourceId: 'default',
          };

          await expect(adoptSharedSkillpack(ctx, 'default', {
            pack_id: 'brain-skills',
            policy: POLICY,
            skills: [{ pack_id: 'brain-skills', name: 'treeclash', expected_revision: null, files: [{ path: 'skills/treeclash/SKILL.md', content: '---\nname: treeclash\ndescription: Clash\ntriggers: [clash]\n---\n\n# Clash\n', file_class: 'prose' }] }],
          })).rejects.toThrow(/Git HEAD baseline|source_changed/);
          const effects = await engine.executeRaw<{ id: string }>("SELECT id::text AS id FROM persistence_effects WHERE kind='git'");
          expect(effects).toHaveLength(0);
        } finally {
          await disposePersistenceConsumer(engine);
          await isolated.close();
        }
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test('parks unexplained all-mismatched bundle instead of superseding, and unblocks after settling failed bundle', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-skill-superseded-10357-'));
    try {
      await withEnv({ GBRAIN_HOME: join(dir, 'home'), DATABASE_URL: undefined }, async () => {
        const isolated = await isolatedSharedSkillsEngine();
        const engine = isolated.engine;
        try {
          const root = join(dir, 'brain');
          const remote = join(dir, 'origin.git');
          mkdirSync(root);
          await makeGitFixture(root);
          git(root, 'branch', '-M', 'main');
          writeFileSync(join(root, 'README.md'), '# Fixture brain\n');
          git(root, 'add', '.');
          git(root, 'commit', '-m', 'initial');
          git(dir, 'init', '--bare', '-b', 'main', remote);
          git(root, 'remote', 'add', 'origin', remote);
          git(root, 'push', '-u', 'origin', 'main');

          await engine.executeRaw('UPDATE sources SET local_path=$1 WHERE id=$2', [root, 'default']);
          const binding = await claimWorktree(engine, 'default', root);
          await engine.transaction(async (tx) => {
            await declarePersistenceProtocol(tx);
            await tx.executeRaw("UPDATE persistence_host_bindings SET git_durability='enabled' WHERE worktree_id=$1::uuid", [binding.worktree_id]);
          });
          await activateSharedSkillPersistence(engine, { confirmQuiesced: true });
          const ctx: OperationContext = {
            engine,
            config: { engine: 'pglite', embedding_disabled: true } as never,
            logger: { info() {}, warn() {}, error() {} },
            dryRun: false,
            remote: false,
            sourceId: 'default',
          };

          await withPausedBackgroundEffects(engine, ctx.config, async () => {
            await adoptSharedSkillpack(ctx, 'default', {
              pack_id: 'brain-skills',
              policy: POLICY,
              skills: [{ pack_id: 'brain-skills', name: 'base-skill', expected_revision: null, files: [{ path: 'skills/base-skill/SKILL.md', content: '---\nname: base-skill\ndescription: Base\ntriggers: [base]\n---\n\n# Base\n', file_class: 'prose' }] }],
            });
            const hostId = localHostId();
            for (let i = 0; i < 4; i++) {
              if (!(await runPersistenceEffects(engine, ctx.config, { hostId, limit: 10 }))) break;
            }
            const headAfterBase = git(root, 'rev-parse', 'HEAD');

            // Publish two new skills while background Git effects are paused, then delete skill-one locally so BOTH targets of effect 1 mismatch.
            await submitSharedSkillMutation(ctx, 'put_skill', {
              pack_id: 'brain-skills',
              name: 'skill-one',
              expected_revision: null,
              files: [{ path: 'skills/skill-one/SKILL.md', content: '---\nname: skill-one\ndescription: One\ntriggers: [one]\n---\n\n# One\n', file_class: 'prose' }],
            });
            await submitSharedSkillMutation(ctx, 'put_skill', {
              pack_id: 'brain-skills',
              name: 'skill-two',
              expected_revision: null,
              files: [{ path: 'skills/skill-two/SKILL.md', content: '---\nname: skill-two\ndescription: Two\ntriggers: [two]\n---\n\n# Two\n', file_class: 'prose' }],
            });
            unlinkSync(join(root, 'skills/skill-one/SKILL.md'));

            for (let i = 0; i < 6; i++) {
              if (!(await runPersistenceEffects(engine, ctx.config, { hostId, limit: 10 }))) break;
            }
            // Effect 1 MUST park (unexplained missing skill-one) instead of completing as superseded,
            // and Effect 2 MUST NOT push a manifest referencing missing skill-one.
            expect(git(root, 'rev-parse', 'HEAD')).toBe(headAfterBase);
            const bundleEffects = await engine.executeRaw<{ id: string; state: string; error_code: string | null }>(
              "SELECT id::text AS id, state, error_code FROM persistence_effects WHERE kind='git' ORDER BY id ASC",
            );
            expect(bundleEffects[1]?.state).toBe('failed');
            expect(bundleEffects[2]?.state).toBe('failed');

            // Settling/retiring the earlier failed bundle effects unblocks a subsequent clean publication.
            await engine.transaction(async (tx) => {
              await declarePersistenceProtocol(tx);
              await tx.executeRaw(`UPDATE persistence_effects SET data = data || '{"settled":{"by":"operator"}}'::jsonb WHERE state='failed'`);
            });
            // Clean untracked leftover skill-two from the retired effect before publishing base-skill v2.
            rmSync(join(root, 'skills/skill-two'), { recursive: true, force: true });
            const [baseHead] = await engine.executeRaw<{ revision: string }>(
              "SELECT revision::text AS revision FROM shared_skill_heads WHERE name='base-skill'",
            );
            await submitSharedSkillMutation(ctx, 'put_skill', {
              pack_id: 'brain-skills',
              name: 'base-skill',
              expected_revision: baseHead!.revision,
              files: [{ path: 'skills/base-skill/SKILL.md', content: '---\nname: base-skill\ndescription: Base v2\ntriggers: [base]\n---\n\n# Base v2\n', file_class: 'prose' }],
            });
            for (let i = 0; i < 4; i++) {
              if (!(await runPersistenceEffects(engine, ctx.config, { hostId, limit: 10 }))) break;
            }
            const [latest] = await engine.executeRaw<{ state: string }>(
              "SELECT state FROM persistence_effects WHERE kind='git' ORDER BY id DESC LIMIT 1",
            );
            expect(latest?.state).toBe('committed');
            expect(git(root, 'status', '--porcelain')).toBe('');
          });
        } finally {
          await disposePersistenceConsumer(engine);
          await isolated.close();
        }
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test('enforces skill_bundle_git_1 at admission and fences Git-backed requests against pre-upgrade consumers', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-skill-fence-10357-'));
    try {
      await withEnv({ GBRAIN_HOME: join(dir, 'home'), DATABASE_URL: undefined }, async () => {
        const isolated = await isolatedSharedSkillsEngine();
        const engine = isolated.engine;
        try {
          const root = join(dir, 'brain');
          mkdirSync(root);
          await makeGitFixture(root);
          git(root, 'branch', '-M', 'main');
          writeFileSync(join(root, 'README.md'), '# Fixture brain\n');
          git(root, 'add', '.');
          git(root, 'commit', '-m', 'initial');

          await engine.executeRaw('UPDATE sources SET local_path=$1 WHERE id=$2', [root, 'default']);
          await claimWorktree(engine, 'default', root);
          await activateSharedSkillPersistence(engine, { confirmQuiesced: true });
          const hostId = localHostId();
          const ctx: OperationContext = {
            engine,
            config: { engine: 'pglite', embedding_disabled: true } as never,
            logger: { info() {}, warn() {}, error() {} },
            dryRun: false,
            remote: false,
            sourceId: 'default',
          };

          // Simulate a live pre-upgrade consumer without skill_bundle_git_1 on the owner host.
          await engine.executeRaw(
            "INSERT INTO persistence_consumers(host_id,kind,pid,nonce,mode,host_json_path,persistence_home,version,capabilities,started_at,renewed_at) VALUES($1::uuid,'serve',99999,'legacy-nonce','full','/tmp/legacy.json','/tmp','0.60.0',ARRAY['refresh_barrier_1']::text[],now(),now())",
            [hostId],
          );
          await expect(adoptSharedSkillpack(ctx, 'default', {
            pack_id: 'brain-skills',
            policy: POLICY,
            skills: [{ pack_id: 'brain-skills', name: 'blocked', expected_revision: null, files: [{ path: 'skills/blocked/SKILL.md', content: '---\nname: blocked\ndescription: Blocked\ntriggers: [blocked]\n---\n\n# Blocked\n', file_class: 'prose' }] }],
          })).rejects.toThrow(/skill-bundle Git durability|writer_not_quiesced/);
          // Refused BEFORE admission: zero persistence_requests rows were written.
          const admittedWhileOld = await engine.executeRaw<{ id: string }>('SELECT id::text AS id FROM persistence_requests');
          expect(admittedWhileOld).toHaveLength(0);

          // Remove pre-upgrade consumer: admission now succeeds using the durable fenced Git operation.
          await engine.executeRaw("DELETE FROM persistence_consumers WHERE nonce='legacy-nonce'");
          await submitSharedSkillMutation(ctx, 'put_skill', {
            pack_id: 'brain-skills',
            name: 'fenced',
            expected_revision: null,
            files: [{ path: 'skills/fenced/SKILL.md', content: '---\nname: fenced\ndescription: Fenced\ntriggers: [fenced]\n---\n\n# Fenced\n', file_class: 'prose' }],
          });
          const [req] = await engine.executeRaw<{ operation: string; state: string }>(
            'SELECT operation, state FROM persistence_requests ORDER BY sequence DESC LIMIT 1',
          );
          expect(req).toEqual({ operation: 'put_skill_git', state: 'committed' });

          // Idempotent replay with the same request_id still succeeds even though persisted operation is put_skill_git.
          const replay = await submitSharedSkillMutation(ctx, 'put_skill', {
            request_id: randomUUID(),
            pack_id: 'brain-skills',
            name: 'second',
            expected_revision: null,
            files: [{ path: 'skills/second/SKILL.md', content: '---\nname: second\ndescription: Second\ntriggers: [second]\n---\n\n# Second\n', file_class: 'prose' }],
          }) as { write_request?: { request_id?: string; state?: string } };
          expect(replay.write_request?.state).toBe('committed');
          const replayed = await submitSharedSkillMutation(ctx, 'put_skill', {
            request_id: replay.write_request!.request_id!,
            pack_id: 'brain-skills',
            name: 'second',
            expected_revision: null,
            files: [{ path: 'skills/second/SKILL.md', content: '---\nname: second\ndescription: Second\ntriggers: [second]\n---\n\n# Second\n', file_class: 'prose' }],
          }) as { write_request?: { request_id?: string; state?: string } };
          expect(replayed.write_request?.request_id).toBe(replay.write_request?.request_id);
          expect(replayed.write_request?.state).toBe('committed');
        } finally {
          await disposePersistenceConsumer(engine);
          await isolated.close();
        }
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
