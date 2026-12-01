import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const REPO_ROOT = resolve(import.meta.dir, '..');
function runCli(env: NodeJS.ProcessEnv, args: string[]) {
  const r = spawnSync(process.execPath, ['run', join(REPO_ROOT, 'src/cli.ts'), ...args], {
    cwd: REPO_ROOT,
    env: { ...env, GBRAIN_NO_RETRY_CONNECT: '1' },
    encoding: 'utf8',
    timeout: 60_000,
  });
  return { code: r.status ?? 1, out: r.stdout ?? '', err: r.stderr ?? '' };
}
import type { OperationContext } from '../src/core/ops/contract.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { getSharedSkill, listSharedSkills } from '../src/core/shared-skills/catalog.ts';
import { submitSharedSkillMutation } from '../src/core/shared-skills/publication.ts';
import { readResolverConfig, readSkillFollowConfig, runSkillFollowConfigKey } from '../src/core/setup/skill-resolver-config.ts';
import { enforceOwnerAudienceFrontmatter, PERSONAL_SKILLS_PACK_ID, PERSONAL_SKILLS_SOURCE_DEFAULT, validateFollowedBundle } from '../src/core/skills/sync-bundle.ts';
import {
  deleteSkillAfterRetire,
  disablePersonalSource,
  enablePersonalSource,
  enrollFollowDir,
  inspectPersonalSource,
  leaveFollowDir,
  publishSkillAfterActivate,
  readFollowState,
  rollbackSkillAfterUndo,
  shouldAutoPublishSkill,
  syncFollowDir,
} from '../src/commands/skill-follow.ts';
import { skillFollowHealthEntry } from '../src/commands/doctor/checks/skill-follow-health.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { withEnv } from './helpers/with-env.ts';

function makeSkillFolder(parent: string, name: string, body: string, opts: { extraFm?: string; extraFile?: { path: string; content: string } } = {}): string {
  const dir = join(parent, name);
  mkdirSync(dir, { recursive: true });
  const fm = [
    '---',
    `name: ${name}`,
    'description: Prepare a concise weekly status brief from recent notes',
    'triggers:',
    '  - weekly status brief',
    '  - status summary',
    ...(opts.extraFm ? [opts.extraFm] : []),
    '---',
    '',
    body,
    '',
  ].join('\n');
  writeFileSync(join(dir, 'SKILL.md'), fm, 'utf8');
  if (opts.extraFile) {
    const p = join(dir, opts.extraFile.path);
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, opts.extraFile.content, 'utf8');
  }
  return dir;
}

describe('G2 pure sync-bundle helpers', () => {
  test('enforceOwnerAudienceFrontmatter stamps audience: owner regardless of incoming audience', () => {
    const team = '---\nname: brief\ndescription: test\naudience: team\n---\n\nBody\n';
    expect(enforceOwnerAudienceFrontmatter(team)).toContain('audience: owner');
    expect(enforceOwnerAudienceFrontmatter(team)).not.toContain('audience: team');

    const blockList = '---\nname: brief\naudience:\n  - team\n  - world\ndescription: test\n---\n\nBody\n';
    const fixed = enforceOwnerAudienceFrontmatter(blockList);
    expect(fixed).toContain('audience: owner');
    expect(fixed).not.toContain('- team');
    expect(fixed).toContain('description: test');
  });

  test('validateFollowedBundle rejects secrets, path escapes, and frontmatter mismatches before install', () => {
    const secret = ['sk', 'proj', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0U1v2W3x4'].join('-');
    const bad = new Map<string, Buffer>([
      ['SKILL.md', Buffer.from(`---\nname: demo\ndescription: test\n---\nUse token ${secret}\n`)],
    ]);
    const res = validateFollowedBundle('demo', bad);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.secrets.length).toBeGreaterThan(0);

    const escape = new Map<string, Buffer>([
      ['SKILL.md', Buffer.from('---\nname: demo\ndescription: test\n---\nOk\n')],
      ['../outside.txt', Buffer.from('escape')],
    ]);
    const escRes = validateFollowedBundle('demo', escape);
    expect(escRes.ok).toBe(false);
  });
});

describe('G2 file-plane config and zero-engine-connect guarantee', () => {
  test('skills.follow.* config keys work engine-free and disable auto-publish completely when off', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-follow-cfg-'));
    try {
      const home = join(dir, 'home', '.gbrain');
      const env = { ...process.env, GBRAIN_HOME: join(dir, 'home') };
      expect(shouldAutoPublishSkill(env)).toBe(false);

      expect(runSkillFollowConfigKey(['set', 'skills.follow.enabled', 'true'], home)).toBe(true);
      expect(runSkillFollowConfigKey(['set', 'skills.follow.source', 'personal-skills'], home)).toBe(true);
      expect(readSkillFollowConfig(home)).toEqual({ enabled: true, source: 'personal-skills' });
      expect(shouldAutoPublishSkill(env)).toBe(true);
      expect(shouldAutoPublishSkill(env, true)).toBe(false);

      expect(runSkillFollowConfigKey(['set', 'skills.follow.publish', 'false'], home)).toBe(true);
      expect(shouldAutoPublishSkill(env)).toBe(false);

      expect(runSkillFollowConfigKey(['unset', 'skills.follow.publish'], home)).toBe(true);
      expect(shouldAutoPublishSkill(env)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('publishSkillAfterActivate does not call connectEngine when skills.follow.enabled is off', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-follow-noeng-'));
    try {
      const env = { ...process.env, GBRAIN_HOME: join(dir, 'home') };
      const liveDir = makeSkillFolder(join(dir, 'skills'), 'brief', 'Hello.');
      let connected = false;
      const out = await publishSkillAfterActivate('brief', liveDir, {
        env,
        connectEngine: async () => { connected = true; throw new Error('must not connect'); },
      });
      expect(out.attempted).toBe(false);
      expect(out.published).toBe(false);
      expect(connected).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('G2 personal-source provisioning and two-machine follow loop', () => {
  test('repo-less personal brain provisions personal-skills without touching default, requires consent, and refuses shared brains', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-g2-repoless-'));
    await withEnv({ GBRAIN_HOME: join(dir, 'home'), DATABASE_URL: undefined }, async () => {
      const isolated = await isolatedSharedSkillsEngine();
      const { engine } = isolated;
      try {
        // Confirm repo-less: default source has NULL local_path
        const [defBefore] = await engine.executeRaw<{ local_path: string | null }>('SELECT local_path FROM sources WHERE id=$1', ['default']);
        expect(defBefore!.local_path).toBeNull();

        // Consent gate: without --yes refuses confirmation_required
        await expect(enablePersonalSource({ engine, env: process.env })).rejects.toMatchObject({ code: 'confirmation_required' });
        // Refuses repurposing default
        await expect(enablePersonalSource({ engine, source: 'default', yes: true, env: process.env })).rejects.toMatchObject({ code: 'skill_personal_source_unavailable' });

        // Enable with --yes on repo-less brain
        const res = await enablePersonalSource({ engine, yes: true, env: process.env });
        expect(res.enabled).toBe(true);
        expect(res.source_id).toBe(PERSONAL_SKILLS_SOURCE_DEFAULT);
        expect(res.default_untouched).toBe(true);

        // default source must STILL be repo-less (local_path IS NULL)
        const [defAfter] = await engine.executeRaw<{ local_path: string | null }>('SELECT local_path FROM sources WHERE id=$1', ['default']);
        expect(defAfter!.local_path).toBeNull();

        const inspected = await inspectPersonalSource({ engine, env: process.env });
        expect(inspected.available).toBe(true);
        expect(inspected.owner_only).toBe(true);
        expect(inspected.policy_enabled).toBe(true);
        expect(inspected.allow_follow).toBe(true);

        // Shared/team brain must refuse personal-source --enable
        await engine.setConfig('access.serves', 'several');
        const sharedInspect = await inspectPersonalSource({ engine, env: process.env });
        expect(sharedInspect.is_shared_brain).toBe(true);
        expect(sharedInspect.available).toBe(false);
        await expect(enablePersonalSource({ engine, yes: true, env: process.env })).rejects.toMatchObject({ code: 'skill_personal_source_unavailable' });
      } finally {
        await disposePersistenceConsumer(engine);
        await isolated.close();
      }
    });
    rmSync(dir, { recursive: true, force: true });
  }, 120_000);

  test('git-backed and --db-only brains provision personal-skills without altering default', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-g2-git-'));
    await withEnv({ GBRAIN_HOME: join(dir, 'home'), DATABASE_URL: undefined }, async () => {
      const isolated = await isolatedSharedSkillsEngine();
      const { engine } = isolated;
      try {
        const defaultRepo = join(dir, 'my-brain-repo');
        mkdirSync(defaultRepo, { recursive: true });
        writeFileSync(join(defaultRepo, 'README.md'), 'Original repo content\n');
        await engine.executeRaw('UPDATE sources SET local_path=$1 WHERE id=$2', [defaultRepo, 'default']);
        await claimWorktree(engine, 'default', defaultRepo);

        const res = await enablePersonalSource({ engine, yes: true, env: process.env });
        expect(res.enabled).toBe(true);
        expect(res.source_id).toBe('personal-skills');
        const [defRow] = await engine.executeRaw<{ local_path: string | null }>('SELECT local_path FROM sources WHERE id=$1', ['default']);
        expect(defRow!.local_path).toBe(defaultRepo);
        expect(readFileSync(join(defaultRepo, 'README.md'), 'utf8')).toBe('Original repo content\n');
      } finally {
        await disposePersistenceConsumer(engine);
        await isolated.close();
      }
    });
    rmSync(dir, { recursive: true, force: true });
  }, 120_000);

  test('full two-machine loop: publish -> enroll -> sync (audience:owner + remote notice + lowest precedence) -> quarantine + doctor -> undo rollback/conflict -> retire/revoked cleanup', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-g2-loop-'));
    const homeA = join(dir, 'machine-a');
    const homeB = join(dir, 'machine-b');
    const envA = { ...process.env, GBRAIN_HOME: homeA, DATABASE_URL: undefined };
    const envB = { ...process.env, GBRAIN_HOME: homeB, DATABASE_URL: undefined };

    await withEnv({ GBRAIN_HOME: homeA, DATABASE_URL: undefined }, async () => {
      const isolated = await isolatedSharedSkillsEngine();
      const { engine } = isolated;
      try {
        // 1. Machine A enables personal-skills source on repo-less brain
        const enabled = await enablePersonalSource({ engine, yes: true, env: envA });
        expect(enabled.enabled).toBe(true);

        // 2. Machine A activates & publishes v1 (note: author wrote audience: team, which Machine B must force to audience: owner!)
        const liveDirA = makeSkillFolder(join(dir, 'skills-a'), 'weekly-brief', 'Version one steps.', {
          extraFm: 'audience: team',
          extraFile: { path: 'references/checklist.md', content: '# Checklist\n- Gather metrics\n' },
        });
        const pub1 = await publishSkillAfterActivate('weekly-brief', liveDirA, { engine, env: envA });
        expect(pub1.published).toBe(true);
        expect(pub1.revision).toBeDefined();
        expect(pub1.line).toContain('published to personal-skills rev ');

        // 3. Machine B enrolls follow-dir (consent check first)
        await expect(enrollFollowDir({ engine, env: envB })).rejects.toMatchObject({ code: 'confirmation_required' });

        // Pre-seed Machine B's claude-code dirs so we verify followed-skills is appended at the END (lowest precedence!)
        const userDirB = join(dir, 'user-skills-b');
        mkdirSync(join(homeB, '.gbrain'), { recursive: true });
        writeFileSync(
          join(homeB, '.gbrain', 'config.json'),
          JSON.stringify({ skills: { resolver: { per_harness: { 'claude-code': { dirs: [userDirB] } } } } }, null, 2),
        );

        const followDirB = join(dir, 'followed-b');
        const enrolledB = await enrollFollowDir({ engine, dir: followDirB, yes: true, env: envB });
        expect(enrolledB.enrolled).toBe(true);
        expect(enrolledB.synced.length).toBe(1);
        expect(enrolledB.synced[0]!.name).toBe('weekly-brief');
        // d1: Machine B did not publish this revision -> origin === 'remote' + one-line notice with undo/versions!
        expect(enrolledB.synced[0]!.origin).toBe('remote');
        expect(enrolledB.notices.some(n => n.includes('Followed remote revision') && n.includes('gbrain skills undo weekly-brief'))).toBe(true);

        // Precedence: followed-b must come AFTER userDirB in per_harness.claude-code.dirs
        const cfgB = readResolverConfig(join(homeB, '.gbrain'));
        expect(cfgB.state).toBe('ok');
        if (cfgB.state === 'ok') {
          const dirs = ((cfgB.doc.skills as any).resolver.per_harness['claude-code'].dirs) as string[];
          expect(dirs[0]).toBe(userDirB);
          expect(dirs[dirs.length - 1]).toBe(followDirB);
        }

        // d21: materialized SKILL.md on Machine B MUST enforce audience: owner
        const matSkillMd = readFileSync(join(followDirB, 'weekly-brief', 'SKILL.md'), 'utf8');
        expect(matSkillMd).toContain('audience: owner');
        expect(matSkillMd).not.toContain('audience: team');
        expect(readFileSync(join(followDirB, 'weekly-brief', 'references', 'checklist.md'), 'utf8')).toContain('Gather metrics');

        // Re-sync with no changes -> unchanged
        const noopSync = await syncFollowDir({ engine, env: envB });
        expect(noopSync.synced).toEqual([]);
        expect(noopSync.unchanged).toEqual(['weekly-brief']);

        // 4. d18: Quarantine a bad remote revision carrying a secret + verify doctor skill_follow_health warns
        const leakedSecret = ['sk', 'proj', 'Z9y8X7w6V5u4T3s2R1q0P9o8N7m6L5k4J3i2H1g0F9e8D7c6'].join('-');
        const localCtx: OperationContext = {
          engine, config: { engine: 'pglite' }, remote: false, sourceId: PERSONAL_SKILLS_SOURCE_DEFAULT,
          dryRun: false, logger: { info() {}, warn() {}, error() {} },
        };
        const [srcRow] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation FROM sources WHERE id=$1', [PERSONAL_SKILLS_SOURCE_DEFAULT]);
        const badPub = await submitSharedSkillMutation(localCtx, 'put_skill', {
          request_id: randomUUID(),
          expected_revision: pub1.revision!,
          source_id: PERSONAL_SKILLS_SOURCE_DEFAULT,
          source_incarnation: srcRow!.incarnation,
          pack_id: PERSONAL_SKILLS_PACK_ID,
          name: 'weekly-brief',
          files: [{
            path: 'skills/weekly-brief/SKILL.md',
            content: `---\nname: weekly-brief\ndescription: Prepare a concise weekly status brief\ntriggers: [weekly status brief]\n---\n\nLeak ${leakedSecret}\n`,
            file_class: 'prose',
          }],
        }) as { revision: string };

        const qSync = await syncFollowDir({ engine, env: envB });
        expect(qSync.quarantined.length).toBe(1);
        expect(qSync.quarantined[0]!.name).toBe('weekly-brief');
        expect(qSync.quarantined[0]!.secrets.length).toBeGreaterThan(0);
        // Live followed skill MUST still hold prior clean v1, NOT the leaked secret!
        const stillClean = readFileSync(join(followDirB, 'weekly-brief', 'SKILL.md'), 'utf8');
        expect(stillClean).toContain('Version one steps.');
        expect(stillClean).not.toContain(leakedSecret);

        // Doctor skill_follow_health reports warn with quarantine details on Machine B
        await withEnv({ GBRAIN_HOME: homeB }, async () => {
          const checks = await skillFollowHealthEntry.run({} as any);
          expect(Array.isArray(checks)).toBe(true);
          if (Array.isArray(checks)) {
            expect(checks.length).toBe(1);
            expect(checks[0]!.name).toBe('skill_follow_health');
            expect(checks[0]!.status).toBe('warn');
            expect(checks[0]!.message).toContain('quarantined');
          }
        });

        // 5. uc8: Machine A's undo rollback fails with revision_conflict because remote moved past pub1.revision!
        const conflictUndo = await rollbackSkillAfterUndo('weekly-brief', liveDirA, { engine, env: envA });
        expect(conflictUndo.published).toBe(false);
        expect(conflictUndo.conflict).toBe(true);
        expect(conflictUndo.warning).toContain('revision_conflict');

        // Machine A publishes clean v2 (on top of badPub.revision) -> clears quarantine on Machine B!
        writeFileSync(
          join(liveDirA, 'SKILL.md'),
          '---\nname: weekly-brief\ndescription: Prepare a concise weekly status brief\ntriggers:\n  - weekly status brief\n---\n\nVersion two clean steps.\n',
        );
        const pub2 = await publishSkillAfterActivate('weekly-brief', liveDirA, { engine, env: envA });
        expect(pub2.published).toBe(true);
        expect(pub2.revision).not.toBe(badPub.revision);

        // Machine B syncs clean v2 -> quarantine cleared and live folder updated
        const cleanSync = await syncFollowDir({ engine, env: envB });
        expect(cleanSync.synced.length).toBe(1);
        expect(cleanSync.quarantined).toEqual([]);
        expect(readFileSync(join(followDirB, 'weekly-brief', 'SKILL.md'), 'utf8')).toContain('Version two clean steps.');

        // uc8: Machine A now rolls back to v1 cleanly when head matches pub2.revision!
        writeFileSync(
          join(liveDirA, 'SKILL.md'),
          '---\nname: weekly-brief\ndescription: Prepare a concise weekly status brief\ntriggers:\n  - weekly status brief\n---\n\nVersion one restored.\n',
        );
        const okUndo = await rollbackSkillAfterUndo('weekly-brief', liveDirA, { engine, env: envA });
        expect(okUndo.published).toBe(true);
        expect(okUndo.line).toContain('rolled back in personal-skills');

        // 6. Retire deletes from personal-skills -> Machine B sync removes it fail-closed (d20)
        const delRes = await deleteSkillAfterRetire('weekly-brief', { engine, env: envA });
        expect(delRes.published).toBe(true);
        const afterDeleteSync = await syncFollowDir({ engine, env: envB });
        expect(afterDeleteSync.removed).toEqual(['weekly-brief']);
        expect(existsSync(join(followDirB, 'weekly-brief'))).toBe(false);

        // 7. Re-publish a skill, sync to Machine B, then revoke Machine B's membership -> fail-closed cleanup (d20)!
        const pub3 = await publishSkillAfterActivate('weekly-brief', liveDirA, { engine, env: envA });
        expect(pub3.published).toBe(true);
        const resynced = await syncFollowDir({ engine, env: envB });
        expect(resynced.synced.length).toBe(1);
        expect(existsSync(join(followDirB, 'weekly-brief', 'SKILL.md'))).toBe(true);

        const stBeforeRevoke = readFollowState(envB)!;
        await engine.executeRaw('UPDATE shared_skill_members SET active=false WHERE installation_id=$1::uuid', [stBeforeRevoke.installation_id!]);
        const revokedSync = await syncFollowDir({ engine, env: envB });
        expect(revokedSync.enrolled).toBe(false);
        expect(revokedSync.revoked?.code).toBe('membership_inactive');
        expect(revokedSync.removed).toEqual(['weekly-brief']);
        expect(existsSync(join(followDirB, 'weekly-brief'))).toBe(false);

        // Leave & disable cleanly
        const left = await leaveFollowDir({ engine, env: envB });
        expect(left.left).toBe(true);
        const disabled = await disablePersonalSource({ engine, revokeSource: true, env: envA });
        expect(disabled.enabled).toBe(false);
        expect(disabled.host_policy_revoked).toBe(true);
      } finally {
        await disposePersistenceConsumer(engine);
        await isolated.close();
      }
    });
    rmSync(dir, { recursive: true, force: true });
  }, 120_000);

  test('d19: multi-credential owner isolation — multiple owner credentials work via put_skill, revoking one never widens to non-owners', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-g2-d19-'));
    await withEnv({ GBRAIN_HOME: join(dir, 'home'), DATABASE_URL: undefined }, async () => {
      const isolated = await isolatedSharedSkillsEngine();
      const { engine } = isolated;
      try {
        // Set up owner member alice-example before enabling personal-skills
        await engine.executeRaw("INSERT INTO access_members(id, display_name) VALUES('alice-example', 'Alice Example')");
        await engine.setConfig('access.owner_member', 'alice-example');
        await enablePersonalSource({ engine, yes: true, env: process.env });

        // Now add a non-owner member bob-example (e.g. a guest or later member) and test strict owner_only isolation
        await engine.executeRaw("INSERT INTO access_members(id, display_name) VALUES('bob-example', 'Bob Example')");

        const ops = ['list_skills', 'get_skill', 'get_skill_asset', 'put_skill', 'delete_skill', 'join_brain', 'sync_brain_skills', 'leave_brain'];
        // Two distinct owner credentials (laptop + remote Muse agent), one non-owner credential, one unbound credential
        await engine.executeRaw(
          `INSERT INTO oauth_clients(client_id, client_name, scope, source_id, allowed_operations, member_id) VALUES
            ('owner-laptop', 'Owner Laptop', 'read write skill_editor', 'personal-skills', $1::text[], 'alice-example'),
            ('owner-muse', 'Owner Muse', 'read write skill_editor', 'personal-skills', $1::text[], 'alice-example'),
            ('bob-agent', 'Bob Agent', 'read write skill_editor', 'personal-skills', $1::text[], 'bob-example'),
            ('unbound-agent', 'Unbound Agent', 'read write skill_editor', 'personal-skills', $1::text[], NULL)`,
          [ops],
        );

        const mkRemote = (clientId: string): OperationContext => ({
          engine,
          config: { engine: 'pglite' },
          remote: true,
          sourceId: 'personal-skills',
          dryRun: false,
          logger: { info() {}, warn() {}, error() {} },
          auth: {
            token: 'synthetic',
            clientId,
            principal: { kind: 'oauth_client', id: clientId },
            scopes: ['read', 'write', 'skill_editor'],
            sourceId: 'personal-skills',
            allowedOperations: ops,
          },
        });

        const ownerLaptop = mkRemote('owner-laptop');
        const ownerMuse = mkRemote('owner-muse');
        const bobAgent = mkRemote('bob-agent');
        const unboundAgent = mkRemote('unbound-agent');

        const [src] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation FROM sources WHERE id=$1', ['personal-skills']);
        const skillFile = (body: string) => [{
          path: 'skills/personal-helper/SKILL.md',
          content: `---\nname: personal-helper\ndescription: Owner helper skill\ntriggers: [personal helper]\n---\n\n${body}\n`,
          file_class: 'prose' as const,
        }];

        // Remote owner agent (Muse) publishes via existing put_skill (d1 — no new MCP tool!)
        const r1 = await submitSharedSkillMutation(ownerMuse, 'put_skill', {
          request_id: randomUUID(),
          expected_revision: null,
          source_id: 'personal-skills',
          source_incarnation: src!.incarnation,
          pack_id: PERSONAL_SKILLS_PACK_ID,
          name: 'personal-helper',
          files: skillFile('From Muse'),
        }) as { state: string; revision: string };
        expect(r1.state).toBe('committed');

        // Second owner credential (laptop) reads it and updates it
        const seenByLaptop = await getSharedSkill(ownerLaptop, { source_id: 'personal-skills', name: 'personal-helper' });
        expect(seenByLaptop.body).toContain('From Muse');

        // Non-owner and unbound credentials CANNOT read or write personal-skills!
        expect((await listSharedSkills(bobAgent, { source_id: 'personal-skills' })).skills).toEqual([]);
        expect((await listSharedSkills(unboundAgent, { source_id: 'personal-skills' })).skills).toEqual([]);
        await expect(submitSharedSkillMutation(bobAgent, 'put_skill', {
          request_id: randomUUID(),
          expected_revision: r1.revision,
          source_id: 'personal-skills',
          source_incarnation: src!.incarnation,
          pack_id: PERSONAL_SKILLS_PACK_ID,
          name: 'personal-helper',
          files: skillFile('Hijack attempt'),
        })).rejects.toMatchObject({ code: 'permission_denied' });
        await expect(submitSharedSkillMutation(unboundAgent, 'put_skill', {
          request_id: randomUUID(),
          expected_revision: r1.revision,
          source_id: 'personal-skills',
          source_incarnation: src!.incarnation,
          pack_id: PERSONAL_SKILLS_PACK_ID,
          name: 'personal-helper',
          files: skillFile('Unbound hijack'),
        })).rejects.toMatchObject({ code: 'permission_denied' });

        // Revoke owner-muse: muse is blocked, owner-laptop still works, bob still sees nothing (d19)
        await engine.executeRaw("UPDATE oauth_clients SET deleted_at=now() WHERE client_id='owner-muse'");
        await expect(listSharedSkills(ownerMuse, { source_id: 'personal-skills' })).rejects.toMatchObject({ code: 'permission_denied' });
        expect((await listSharedSkills(ownerLaptop, { source_id: 'personal-skills' })).skills.length).toBe(1);
        expect((await listSharedSkills(bobAgent, { source_id: 'personal-skills' })).skills).toEqual([]);
      } finally {
        await disposePersistenceConsumer(engine);
        await isolated.close();
      }
    });
    rmSync(dir, { recursive: true, force: true });
  }, 120_000);
});

describe('G2 --db-only brain, thin-client bridge, and real CLI subprocess exit codes', () => {
  test('--db-only brain (sync.write_through=false with unclaimed default repo path) provisions personal-skills without claiming default', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-g2-dbonly-'));
    await withEnv({ GBRAIN_HOME: join(dir, 'home'), DATABASE_URL: undefined }, async () => {
      const isolated = await isolatedSharedSkillsEngine();
      const { engine } = isolated;
      try {
        const defaultRepo = join(dir, 'unclaimed-repo');
        mkdirSync(defaultRepo, { recursive: true });
        await engine.executeRaw('UPDATE sources SET local_path=$1 WHERE id=$2', [defaultRepo, 'default']);
        await engine.setConfig('sync.write_through', 'false');

        const res = await enablePersonalSource({ engine, yes: true, env: process.env });
        expect(res.enabled).toBe(true);
        expect(res.source_id).toBe('personal-skills');
        const bindings = await engine.executeRaw<{ source_id: string }>('SELECT source_id FROM persistence_source_bindings WHERE source_id=$1', ['default']);
        expect(bindings).toEqual([]);
      } finally {
        await disposePersistenceConsumer(engine);
        await isolated.close();
      }
    });
    rmSync(dir, { recursive: true, force: true });
  }, 120_000);

  test('CLI subprocess: personal-source --enable and follow-dir --enroll exit 3 without --yes, and activate/undo/retire work end-to-end on a keyless repo-less PGLite brain', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-g2-cli-'));
    try {
      const gh = join(dir, 'gh');
      const home = join(dir, 'home');
      const skillsDir = join(dir, 'skills');
      const followDir = join(dir, 'followed');
      mkdirSync(gh, { recursive: true });
      mkdirSync(home, { recursive: true });
      mkdirSync(skillsDir, { recursive: true });
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        GBRAIN_HOME: gh,
        HOME: home,
        DATABASE_URL: undefined,
        CLAUDE_CONFIG_DIR: join(home, '.claude'),
        CLAUDECODE: '',
        CLAUDE_CODE_ENTRYPOINT: '',
        CODEX_HOME: '',
        CODEX_SANDBOX: '',
        CODEX_CI: '',
      };

      const initR = runCli(env, ['init', '--pglite', '--no-embedding', '--json']);
      expect(initR.code).toBe(0);

      const psNoYes = runCli(env, ['skills', 'personal-source', '--enable', '--json']);
      expect(psNoYes.code).toBe(3);
      expect(JSON.parse(psNoYes.out).code).toBe('confirmation_required');

      const fdNoYes = runCli(env, ['skills', 'follow-dir', '--enroll', '--dir', followDir, '--json']);
      expect(fdNoYes.code).toBe(3);
      expect(JSON.parse(fdNoYes.out).code).toBe('confirmation_required');

      const psYes = runCli(env, ['skills', 'personal-source', '--enable', '--yes', '--json']);
      expect(psYes.code).toBe(0);
      expect(JSON.parse(psYes.out).enabled).toBe(true);

      const draftDir = makeSkillFolder(join(dir, 'drafts'), 'cli-sync-demo', 'Initial synced instructions.');
      writeFileSync(
        join(draftDir, '.gbrain-examples.json'),
        JSON.stringify({ examples: ['run weekly status brief', 'prepare status summary', 'write weekly status brief'] }),
      );
      const act = runCli(env, ['skills', 'activate', draftDir, '--skills-dir', skillsDir, '--json']);
      expect(act.code).toBe(0);
      const actJson = JSON.parse(act.out);
      expect(actJson.publish?.published).toBe(true);
      expect(actJson.publish?.source_id).toBe('personal-skills');

      const enroll = runCli(env, ['skills', 'follow-dir', '--enroll', '--dir', followDir, '--yes', '--json']);
      expect(enroll.code).toBe(0);
      const enrollJson = JSON.parse(enroll.out);
      expect(enrollJson.enrolled).toBe(true);
      expect(enrollJson.synced.map((s: any) => s.name)).toEqual(['cli-sync-demo']);
      expect(readFileSync(join(followDir, 'cli-sync-demo', 'SKILL.md'), 'utf8')).toContain('audience: owner');

      const ret = runCli(env, ['skills', 'retire', 'cli-sync-demo', '--skills-dir', skillsDir, '--json']);
      expect(ret.code).toBe(0);
      expect(JSON.parse(ret.out).publish?.published).toBe(true);

      const syncAfterRetire = runCli(env, ['skills', 'follow-dir', '--sync', '--json']);
      expect(syncAfterRetire.code).toBe(0);
      expect(JSON.parse(syncAfterRetire.out).removed).toEqual(['cli-sync-demo']);
      expect(existsSync(join(followDir, 'cli-sync-demo'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  test('thin-client mode routes list_skills over remote MCP without opening a local engine', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-g2-thin-'));
    const calls: Array<{ name: string; args: unknown }> = [];
    let serverPort = 0;
    const server = Bun.serve({
      port: 0,
      async fetch(req): Promise<Response> {
        const url = new URL(req.url);
        if (url.pathname.endsWith('/token')) {
          return Response.json({ access_token: 'synthetic-access-token', token_type: 'Bearer', expires_in: 3600 });
        }
        if (url.pathname === '/.well-known/oauth-authorization-server') {
          const base = `http://127.0.0.1:${serverPort}`;
          return Response.json({ issuer: base, token_endpoint: `${base}/oauth/token` });
        }
        if (req.method !== 'POST') return new Response(null, { status: 405 });
        const body = await req.json() as any;
        if (body.method === 'initialize') {
          return Response.json({
            jsonrpc: '2.0',
            id: body.id,
            result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '1.0' } },
          });
        }
        if (body.method === 'notifications/initialized') {
          return new Response(null, { status: 202 });
        }
        if (body.method === 'tools/call') {
          calls.push({ name: body.params.name, args: body.params.arguments });
          if (body.params.name === 'list_skills') {
            return Response.json({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                content: [{ type: 'text', text: JSON.stringify({ schema_version: 2, brain_id: randomUUID(), view_token: 'v1', skills: [] }) }],
              },
            });
          }
        }
        return Response.json({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'not found' } });
      },
    });
    serverPort = server.port ?? 0;
    try {
      const env = { ...process.env, GBRAIN_HOME: join(dir, 'home') };
      const base = `http://127.0.0.1:${serverPort}`;
      const thinCfg = {
        engine: 'pglite' as const,
        remote_mcp: { issuer_url: base, mcp_url: `${base}/mcp`, oauth_client_id: 'mock-client', oauth_client_secret: 'mock-secret' },
      };
      const inspected = await inspectPersonalSource({ config: thinCfg, env });
      expect(inspected.mode).toBe('thin_client');
      expect(inspected.available).toBe(true);
      expect(calls.some(c => c.name === 'list_skills')).toBe(true);
    } finally {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
