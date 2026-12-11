/**
 * #10357: shared-skill bundle publications (`adoptSharedSkillpack`, `put_skill`,
 * `delete_skill`) on a git-backed canonical worktree queue coordinated Git
 * effects that commit and push `skillpack.json`, `skills/`, and `LICENSE`
 * through the persistence writer so `git status` stays clean and
 * `assessBackupRepository` verifies the canonical repo as `ok` / `verified`.
 */
import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { claimWorktree, getWorktreeBinding } from '../src/core/persistence/ownership.ts';
import { activateSharedSkillPersistence } from '../src/core/persistence/skill-activation.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { runPersistenceEffects } from '../src/core/persistence/effects.ts';
import { localHostId } from '../src/core/persistence/identity.ts';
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

          // put_skill update commits & pushes cleanly.
          const [headRow] = await engine.executeRaw<{ revision: string }>("SELECT revision FROM shared_skill_heads WHERE name='alpha'");
          await submitSharedSkillMutation(ctx, 'put_skill', {
            pack_id: 'brain-skills',
            name: 'alpha',
            expected_revision: headRow!.revision,
            files: [{ path: 'skills/alpha/SKILL.md', content: skillBody('v2'), file_class: 'prose' }],
          });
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

          await adoptSharedSkillpack(ctx, 'default', {
            pack_id: 'brain-skills',
            policy: POLICY,
            skills: [{ pack_id: 'brain-skills', name: 'beta', expected_revision: null, files: [{ path: 'skills/beta/SKILL.md', content: '---\nname: beta\ndescription: Beta\ntriggers: [beta]\n---\n\n# Beta\n', file_class: 'prose' }] }],
          });

          const hostId = localHostId();
          for (let i = 0; i < 4; i++) {
            if (!(await runPersistenceEffects(engine, ctx.config, { hostId, limit: 10 }))) break;
          }
          // Durability was off -> skipped and planned for catch-up.
          const liveBinding = (await getWorktreeBinding(engine, 'default', hostId))!;
          const plan = await planGitDurabilityCatchUp(engine, liveBinding);
          expect(plan.length).toBeGreaterThanOrEqual(1);

          await engine.transaction(async (tx) => {
            await declarePersistenceProtocol(tx);
            await tx.executeRaw("UPDATE persistence_host_bindings SET git_durability='enabled' WHERE worktree_id=$1::uuid", [binding.worktree_id]);
            await requeueGitDurabilityCatchUp(tx, liveBinding, plan.map((e) => e.id));
          });
          for (let i = 0; i < 4; i++) {
            if (!(await runPersistenceEffects(engine, ctx.config, { hostId, limit: 10 }))) break;
          }
          expect(git(root, 'status', '--porcelain')).toBe('');
          const afterCatchUp = await assessBackupRepository(root, 'source_repo', 'default', new Date('2026-10-01T12:00:00Z'), { remaining: 4 });
          expect(afterCatchUp.state).toBe('ok');
          expect(afterCatchUp.verification?.state).toBe('verified');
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
