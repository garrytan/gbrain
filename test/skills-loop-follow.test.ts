import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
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
import { createHash } from 'node:crypto';
import { getSharedSkill, listSharedSkills } from '../src/core/shared-skills/catalog.ts';
import { joinBrain } from '../src/core/shared-skills/membership.ts';
import { detectBrainSharing, provisionSkillSource } from '../src/commands/skill-brain-bridge.ts';
import { prepareSharedSkillMutation, submitSharedSkillMutation } from '../src/core/shared-skills/publication.ts';
import { parseSkillDoc } from '../src/core/skills/resolver/frontmatter.ts';
import { withCallerAccess } from '../src/core/search/private-visibility.ts';
import { readResolverConfig, readSkillFollowConfig, runSkillFollowConfigKey } from '../src/core/setup/skill-resolver-config.ts';
import { enforceOwnerAudienceFrontmatter, PERSONAL_SKILLS_PACK_ID, PERSONAL_SKILLS_SOURCE_DEFAULT, validateFollowedBundle } from '../src/core/skills/sync-bundle.ts';
import {
  deleteSkillAfterRetire,
  disablePersonalSource,
  enablePersonalSource,
  enrollFollowDir,
  inspectPersonalSource,
  leaveFollowDir,
  publishedMapPath,
  publishSkillAfterActivate,
  quarantineRoot,
  readFollowState,
  readPublishedMap,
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

        // Machine A attempting to publish without syncing past badPub.revision hits CAS revision_conflict (never silently clobbers remote head!)
        writeFileSync(
          join(liveDirA, 'SKILL.md'),
          '---\nname: weekly-brief\ndescription: Prepare a concise weekly status brief\ntriggers:\n  - weekly status brief\n---\n\nVersion two clean steps.\n',
        );
        const pub2Conflict = await publishSkillAfterActivate('weekly-brief', liveDirA, { engine, env: envA });
        expect(pub2Conflict.published).toBe(false);
        expect(pub2Conflict.conflict).toBe(true);
        // Once Machine A supplies the inspected base revision (badPub.revision), publishing clean v2 succeeds -> clears quarantine on Machine B!
        const pub2 = await publishSkillAfterActivate('weekly-brief', liveDirA, { engine, env: envA, expectedRevision: badPub.revision });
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
          if (body.params.name === 'whoami') {
            return Response.json({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                content: [{ type: 'text', text: JSON.stringify(mockWhoami) }],
              },
            });
          }
          if (body.params.name === 'list_skills') {
            return Response.json({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                content: [{ type: 'text', text: JSON.stringify({
                  schema_version: 2,
                  brain_id: randomUUID(),
                  view_token: 'v1',
                  skills: [],
                  source_status: {
                    source_id: PERSONAL_SKILLS_SOURCE_DEFAULT,
                    source_incarnation: 'inc-thin-mock-1',
                    owner_only: true,
                    policy_enabled: true,
                    allow_follow: true,
                  },
                }) }],
              },
            });
          }
        }
        return Response.json({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'not found' } });
      },
    });
    let mockWhoami: Record<string, unknown> = {
      transport: 'oauth',
      shared: false,
      write_source: PERSONAL_SKILLS_SOURCE_DEFAULT,
      read_sources: [PERSONAL_SKILLS_SOURCE_DEFAULT],
      access: { member: 'owner-1', groups: [], bound_by: 'credential', applied: { relaxation: 'owner' } },
    };
    serverPort = server.port ?? 0;
    try {
      const env = { ...process.env, GBRAIN_HOME: join(dir, 'home') };
      const base = `http://127.0.0.1:${serverPort}`;
      const thinCfg = {
        engine: 'pglite' as const,
        remote_mcp: { issuer_url: base, mcp_url: `${base}/mcp`, oauth_client_id: 'mock-client', oauth_client_secret: 'mock-secret' },
      };
      // Owner-bound personal brain succeeds
      const inspected = await inspectPersonalSource({ config: thinCfg, env });
      expect(inspected.mode).toBe('thin_client');
      expect(inspected.available).toBe(true);
      expect(inspected.owner_member).toBe('owner-1');
      expect(inspected.remote_access_ready).toBe(true);
      expect(calls.some(c => c.name === 'whoami')).toBe(true);
      expect(calls.some(c => c.name === 'list_skills')).toBe(true);

      // Unbound credential fails closed even when list_skills would return []
      mockWhoami = {
        transport: 'oauth',
        shared: false,
        read_sources: [PERSONAL_SKILLS_SOURCE_DEFAULT],
        access: { member: null, groups: [], bound_by: 'none', applied: { relaxation: 'none' } },
      };
      const unboundInspected = await inspectPersonalSource({ config: thinCfg, env });
      expect(unboundInspected.available).toBe(false);
      await expect(enablePersonalSource({ config: thinCfg, yes: true, env })).rejects.toMatchObject({ code: 'skill_personal_source_unavailable' });

      // Shared brain fails closed on thin client
      mockWhoami = {
        transport: 'oauth',
        shared: true,
        read_sources: [PERSONAL_SKILLS_SOURCE_DEFAULT],
        access: { member: 'owner-1', groups: [], bound_by: 'credential', applied: { relaxation: 'owner' } },
      };
      const sharedInspected = await inspectPersonalSource({ config: thinCfg, env });
      expect(sharedInspected.available).toBe(false);
      expect(sharedInspected.is_shared_brain).toBe(true);
      await expect(enablePersonalSource({ config: thinCfg, yes: true, env })).rejects.toMatchObject({ code: 'skill_personal_source_unavailable' });

      // Owner credential without source grant fails closed
      mockWhoami = {
        transport: 'oauth',
        shared: false,
        write_source: 'default',
        read_sources: ['default'],
        access: { member: 'owner-1', groups: [], bound_by: 'credential', applied: { relaxation: 'owner' } },
      };
      const wrongSourceInspected = await inspectPersonalSource({ config: thinCfg, env });
      expect(wrongSourceInspected.available).toBe(false);
    } finally {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test('Pass 1 regressions: frontmatter trailing-space/list hardening, remote owner_only fail-closed & attested non-owner refusal', async () => {
    // 1. Trailing whitespace on ---, case-variant Audience:, and unindented YAML list audience
    const tricky = [
      '---   ',
      'name: tricky-skill',
      'description: Hardened audience test',
      'audience:',
      '- public',
      '- team',
      'Audience: readers',
      '---   ',
      '# Tricky',
      'Body text.',
    ].join('\n');
    const enforced = enforceOwnerAudienceFrontmatter(tricky);
    expect(enforced).not.toContain('- public');
    expect(enforced).not.toContain('Audience: readers');
    expect(parseSkillDoc(enforced).audience).toBe('owner');
    const validRes = validateFollowedBundle('tricky-skill', new Map([['SKILL.md', Buffer.from(enforced, 'utf8')]]), { requireOwnerAudience: true });
    expect(validRes.ok).toBe(true);
    // Rejects bundle that bypassed audience enforcement
    const unEnforcedRes = validateFollowedBundle('tricky-skill', new Map([['SKILL.md', Buffer.from('---\nname: tricky-skill\ndescription: x\naudience: public\n---\nbody\n', 'utf8')]]), { requireOwnerAudience: true });
    expect(unEnforcedRes.ok).toBe(false);

    // 2. Remote owner_only fail-closed when access.owner_member is unset or disabled, and attested non-owner / room audience refusal
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-g2-p1-auth-'));
    await withEnv({ GBRAIN_HOME: join(dir, 'home'), DATABASE_URL: undefined }, async () => {
      const isolated = await isolatedSharedSkillsEngine();
      const { engine } = isolated;
      try {
        await enablePersonalSource({ engine, yes: true, env: process.env });
        const skillDir = makeSkillFolder(join(dir, 'skills'), 'owner-only-check', 'Private owner checklist.');
        const pub = await publishSkillAfterActivate('owner-only-check', skillDir, { engine, env: process.env });
        expect(pub.published).toBe(true);

        const ops = ['list_skills', 'get_skill', 'get_skill_asset', 'put_skill', 'delete_skill'];
        const mkRemote = (clientId: string): OperationContext => ({
          engine,
          config: { engine: 'pglite' },
          remote: true,
          sourceId: PERSONAL_SKILLS_SOURCE_DEFAULT,
          dryRun: false,
          logger: { info() {}, warn() {}, error() {} },
          auth: {
            token: 'synthetic',
            clientId,
            principal: { kind: 'oauth_client', id: clientId },
            scopes: ['read', 'write', 'skill_editor'],
            sourceId: PERSONAL_SKILLS_SOURCE_DEFAULT,
            allowedOperations: ops,
          },
        });
        const [psSrc] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation FROM sources WHERE id=$1', [PERSONAL_SKILLS_SOURCE_DEFAULT]);
        const putArgs = (desc: string) => ({
          request_id: randomUUID(),
          expected_revision: pub.revision,
          source_id: PERSONAL_SKILLS_SOURCE_DEFAULT,
          source_incarnation: psSrc!.incarnation,
          pack_id: PERSONAL_SKILLS_PACK_ID,
          name: 'owner-only-check',
          description: desc,
          triggers: [],
          files: [{ path: 'skills/owner-only-check/SKILL.md', content: '---\nname: owner-only-check\ndescription: x\n---\n', file_class: 'prose' as const }],
        });

        await engine.executeRaw(
          "INSERT INTO oauth_clients(client_id, client_name, scope, source_id, allowed_operations) VALUES('owner-client', 'Owner Client', 'read write skill_editor', 'personal-skills', $1::text[]) ON CONFLICT(client_id) DO NOTHING",
          [ops],
        );

        // 1. When access.owner_member is unset, remote owner_only reads and writes MUST fail closed!
        const unsetOwnerCtx = mkRemote('owner-client');
        const unsetList = await listSharedSkills(unsetOwnerCtx, { source_id: PERSONAL_SKILLS_SOURCE_DEFAULT });
        expect(unsetList.skills.filter(s => s.source_id === PERSONAL_SKILLS_SOURCE_DEFAULT)).toEqual([]);
        await expect(submitSharedSkillMutation(unsetOwnerCtx, 'put_skill', putArgs('Unset owner write'))).rejects.toMatchObject({ code: 'permission_denied' });

        // Register active owner and guest member, bind owner-client -> owner-member-1
        const ownerId = 'owner-member-1';
        await engine.executeRaw(
          "INSERT INTO access_members(id, display_name) VALUES($1, 'Owner Member'), ($2, 'Guest Member') ON CONFLICT(id) DO NOTHING",
          [ownerId, 'guest-member-1'],
        );
        await engine.executeRaw('UPDATE oauth_clients SET member_id=$1 WHERE client_id=$2', [ownerId, 'owner-client']);
        await engine.setConfig('access.owner_member', ownerId);

        // 2. Attested non-owner actor or room audience on a personal brain MUST be refused on list_skills, put_skill, AND prepareSharedSkillMutation!
        const nonOwnerCtx = mkRemote('owner-client');
        await withCallerAccess({
          identity: ['member:guest-member-1'],
          audience: ['member:guest-member-1'],
          actor: { system: 'slack', external_id: 'U_GUEST', member: 'guest-member-1' },
          owner: false,
          ownerReads: false,
        }, async () => {
          const nonOwnerList = await listSharedSkills(nonOwnerCtx, { source_id: PERSONAL_SKILLS_SOURCE_DEFAULT });
          expect(nonOwnerList.skills.filter(s => s.source_id === PERSONAL_SKILLS_SOURCE_DEFAULT)).toEqual([]);
          await expect(submitSharedSkillMutation(nonOwnerCtx, 'put_skill', putArgs('Tamper attempt'))).rejects.toMatchObject({ code: 'permission_denied' });
          // Direct prepareSharedSkillMutation with a remote non-owner stored WriteRequest must also fail closed!
          await expect(prepareSharedSkillMutation(engine, {
            id: randomUUID(),
            request_id: randomUUID(),
            operation: 'put_skill',
            target_kind: 'skill_bundle',
            protocol_version: 2,
            source_id: PERSONAL_SKILLS_SOURCE_DEFAULT,
            source_incarnation: psSrc!.incarnation,
            principal_kind: 'oauth_client',
            principal_id: 'owner-client',
            authority: {
              remote: true,
              principal: { kind: 'oauth_client', id: 'owner-client' },
              scopes: ['read', 'write', 'skill_editor'],
              allowed_operations: ops,
              source_id: PERSONAL_SKILLS_SOURCE_DEFAULT,
              actor: { system: 'slack', external_id: 'U_GUEST', member: 'guest-member-1' },
            },
            intent: {
              name: 'owner-only-check',
              pack_id: PERSONAL_SKILLS_PACK_ID,
              expected_revision: pub.revision,
              description: 'Direct prepare tamper',
              triggers: [],
              files: [{ path: 'skills/owner-only-check/SKILL.md', content: '---\nname: owner-only-check\ndescription: x\n---\n', file_class: 'prose' }],
            },
          } as any, { engine: 'pglite' })).rejects.toMatchObject({ code: 'permission_denied' });
        });
        // Multi-member room audience (even containing owner) MUST also be refused!
        await withCallerAccess({
          identity: [],
          audience: ['member:owner-member-1', 'member:guest-member-1'],
          owner: false,
          ownerReads: false,
        }, async () => {
          const roomList = await listSharedSkills(nonOwnerCtx, { source_id: PERSONAL_SKILLS_SOURCE_DEFAULT });
          expect(roomList.skills.filter(s => s.source_id === PERSONAL_SKILLS_SOURCE_DEFAULT)).toEqual([]);
          await expect(submitSharedSkillMutation(nonOwnerCtx, 'put_skill', putArgs('Room write attempt'))).rejects.toMatchObject({ code: 'permission_denied' });
        });

        // 3. Disabling access.owner_member row must fail CLOSED even for the formerly-owner remote credential!
        await engine.executeRaw("UPDATE access_members SET disabled_at=now() WHERE id=$1", [ownerId]);
        const disabledOwnerCtx = mkRemote('owner-client');
        const disabledList = await listSharedSkills(disabledOwnerCtx, { source_id: PERSONAL_SKILLS_SOURCE_DEFAULT });
        expect(disabledList.skills.filter(s => s.source_id === PERSONAL_SKILLS_SOURCE_DEFAULT)).toEqual([]);
        await expect(submitSharedSkillMutation(disabledOwnerCtx, 'put_skill', putArgs('Disabled owner write'))).rejects.toMatchObject({ code: 'permission_denied' });
      } finally {
        await disposePersistenceConsumer(engine);
        await isolated.close();
      }
    });
    rmSync(dir, { recursive: true, force: true });
  }, 120_000);

  test('Pass 1 regressions: unmanaged git refusal leaves zero orphans, enclosing git worktree refused, default locked down before mcp.publish_skills, leave_brain deactivates member, and doctor matrix + stale quarantine sweep', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-g2-p1-life-'));
    const env = { ...process.env, GBRAIN_HOME: join(dir, 'home'), DATABASE_URL: undefined };
    await withEnv({ GBRAIN_HOME: join(dir, 'home'), DATABASE_URL: undefined }, async () => {
      const isolated = await isolatedSharedSkillsEngine();
      const { engine } = isolated;
      try {
        // 1. Unmanaged git-backed brain with unclaimed default refuses BEFORE inserting source or creating dir
        const unclaimedRepo = join(dir, 'unclaimed-repo');
        mkdirSync(join(unclaimedRepo, '.git'), { recursive: true });
        await engine.executeRaw('UPDATE sources SET local_path=$1 WHERE id=$2', [unclaimedRepo, 'default']);
        await expect(enablePersonalSource({ engine, yes: true, env })).rejects.toMatchObject({ code: 'writer_registration_required' });
        const [orphanSrc] = await engine.executeRaw<{ id: string }>('SELECT id FROM sources WHERE id=$1', [PERSONAL_SKILLS_SOURCE_DEFAULT]);
        expect(orphanSrc).toBeUndefined();

        // 2. Restore repo-less default; verify enclosing git worktree rootPath is refused
        await engine.executeRaw('UPDATE sources SET local_path=NULL WHERE id=$1', ['default']);
        await expect(enablePersonalSource({ engine, yes: true, rootPath: join(unclaimedRepo, 'nested-skills'), env })).rejects.toMatchObject({ code: 'local_conflict' });

        // 3. Provision cleanly -> verify default got explicit disabled shared_skill_policies row before mcp.publish_skills=true
        const enabled = await enablePersonalSource({ engine, yes: true, env });
        expect(enabled.enabled).toBe(true);
        const [defPol] = await engine.executeRaw<{ policy: { enabled: boolean; allow_follow: boolean } }>(
          'SELECT policy FROM shared_skill_policies WHERE source_id=$1',
          ['default'],
        );
        expect(defPol?.policy.enabled).toBe(false);
        expect(defPol?.policy.allow_follow).toBe(false);

        // 4. Doctor state-matrix cell 1: unenrolled -> ok
        const checkUnenrolled = await skillFollowHealthEntry.run({ env } as any);
        expect(Array.isArray(checkUnenrolled) && checkUnenrolled[0]?.status).toBe('ok');

        // 5. Enroll, check doctor cell 2 (healthy enrolled -> ok), verify --sync --source mismatch refuses
        const dirA = join(dir, 'follow-a');
        const dirB = join(dir, 'follow-b');
        const skillDir = makeSkillFolder(join(dir, 'skills'), 'matrix-skill', 'Step one.');
        const pub = await publishSkillAfterActivate('matrix-skill', skillDir, { engine, env });
        expect(pub.published).toBe(true);

        const enrolledA = await enrollFollowDir({ engine, dir: dirA, yes: true, env });
        expect(enrolledA.synced.map(s => s.name)).toEqual(['matrix-skill']);
        const checkHealthy = await skillFollowHealthEntry.run({ env } as any);
        expect(Array.isArray(checkHealthy) && checkHealthy[0]?.status).toBe('ok');
        await expect(syncFollowDir({ engine, source: 'other-source', env })).rejects.toMatchObject({ code: 'invalid_params' });

        // 6. Re-enroll into dirB -> cleans dirA and unregisters dirA from per_harness
        const enrolledB = await enrollFollowDir({ engine, dir: dirB, yes: true, env });
        expect(existsSync(join(dirA, 'matrix-skill'))).toBe(false);
        expect(existsSync(join(dirB, 'matrix-skill', 'SKILL.md'))).toBe(true);
        const cfg = readResolverConfig(join(dir, 'home', '.gbrain'));
        expect(cfg.state).toBe('ok');
        const dirs = cfg.state === 'ok' ? (((cfg.doc.skills as any).resolver.per_harness['claude-code'].dirs) as string[]) : [];
        expect(dirs).not.toContain(dirA);
        expect(dirs).toContain(dirB);

        // 7. Follow-dir direct rollback & retire fallback when published.json is cleared (mode 0o755/0o644)
        rmSync(publishedMapPath(env), { force: true });
        writeFileSync(join(dirB, 'matrix-skill', 'SKILL.md'), '---\nname: matrix-skill\ndescription: Rolled back\naudience: owner\n---\n# Rolled back\n');
        const rb = await rollbackSkillAfterUndo('matrix-skill', join(dirB, 'matrix-skill'), { engine, env });
        expect(rb.published).toBe(true);

        // 7b. FollowQuarantine state-matrix cells (#5 new_skill_quarantined x deleted, #6 existing_skill_quarantined x deleted, #7 new_skill_quarantined x fixed)
        const [psRow] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation FROM sources WHERE id=$1', [PERSONAL_SKILLS_SOURCE_DEFAULT]);
        const localCtx: OperationContext = {
          engine,
          config: { engine: 'pglite' },
          remote: false,
          sourceId: PERSONAL_SKILLS_SOURCE_DEFAULT,
          dryRun: false,
          logger: { info() {}, warn() {}, error() {} },
        };
        const fakePat = 'gh' + 'p_' + '1234567890abcdef1234567890abcdef1234';
        const badSecretBody = `---\nname: %NAME%\ndescription: Bad secret skill\n---\nUse token ${fakePat}\n`;
        const goodBody = '---\nname: %NAME%\ndescription: Clean skill\n---\n# Clean\n';
        // Cell #5: new_skill_quarantined -> deleted from source clears state.quarantined + quarantine dir + doctor returns ok
        const badNew = await submitSharedSkillMutation(localCtx, 'put_skill', {
          request_id: randomUUID(), expected_revision: null, source_id: PERSONAL_SKILLS_SOURCE_DEFAULT,
          source_incarnation: psRow!.incarnation, pack_id: PERSONAL_SKILLS_PACK_ID, name: 'q-new-del',
          description: 'Bad new', triggers: [],
          files: [{ path: 'skills/q-new-del/SKILL.md', content: badSecretBody.replace('%NAME%', 'q-new-del'), file_class: 'prose' }],
        }) as { revision: string };
        const sQ1 = await syncFollowDir({ engine, env });
        expect(sQ1.quarantined.map(q => q.name)).toContain('q-new-del');
        const qDir1 = readFollowState(env)!.quarantined['q-new-del']!.quarantine_dir;
        expect(existsSync(qDir1)).toBe(true);
        const docWarn = await skillFollowHealthEntry.run({ env } as any);
        expect(Array.isArray(docWarn) && docWarn[0]?.status).toBe('warn');
        await submitSharedSkillMutation(localCtx, 'delete_skill', {
          request_id: randomUUID(), expected_revision: badNew.revision, source_id: PERSONAL_SKILLS_SOURCE_DEFAULT,
          source_incarnation: psRow!.incarnation, pack_id: PERSONAL_SKILLS_PACK_ID, name: 'q-new-del',
        });
        await syncFollowDir({ engine, env });
        expect(readFollowState(env)!.quarantined['q-new-del']).toBeUndefined();
        expect(existsSync(qDir1)).toBe(false);
        const docCleared = await skillFollowHealthEntry.run({ env } as any);
        expect(Array.isArray(docCleared) && docCleared[0]?.status).toBe('ok');

        // Cell #7: new_skill_quarantined -> fixed revision installs cleanly and clears state.quarantined
        const badFix = await submitSharedSkillMutation(localCtx, 'put_skill', {
          request_id: randomUUID(), expected_revision: null, source_id: PERSONAL_SKILLS_SOURCE_DEFAULT,
          source_incarnation: psRow!.incarnation, pack_id: PERSONAL_SKILLS_PACK_ID, name: 'q-new-fix',
          description: 'Bad new', triggers: [],
          files: [{ path: 'skills/q-new-fix/SKILL.md', content: badSecretBody.replace('%NAME%', 'q-new-fix'), file_class: 'prose' }],
        }) as { revision: string };
        await syncFollowDir({ engine, env });
        expect(readFollowState(env)!.quarantined['q-new-fix']).toBeDefined();
        expect(existsSync(join(dirB, 'q-new-fix'))).toBe(false);
        await submitSharedSkillMutation(localCtx, 'put_skill', {
          request_id: randomUUID(), expected_revision: badFix.revision, source_id: PERSONAL_SKILLS_SOURCE_DEFAULT,
          source_incarnation: psRow!.incarnation, pack_id: PERSONAL_SKILLS_PACK_ID, name: 'q-new-fix',
          description: 'Fixed clean', triggers: [],
          files: [{ path: 'skills/q-new-fix/SKILL.md', content: goodBody.replace('%NAME%', 'q-new-fix'), file_class: 'prose' }],
        });
        await syncFollowDir({ engine, env });
        expect(readFollowState(env)!.quarantined['q-new-fix']).toBeUndefined();
        expect(existsSync(join(dirB, 'q-new-fix', 'SKILL.md'))).toBe(true);

        // Cell #6: existing_skill_quarantined -> deleted from source removes live folder AND clears state.quarantined
        const qFixRev = readFollowState(env)!.skills['q-new-fix']!.revision;
        const badUpd = await submitSharedSkillMutation(localCtx, 'put_skill', {
          request_id: randomUUID(), expected_revision: qFixRev, source_id: PERSONAL_SKILLS_SOURCE_DEFAULT,
          source_incarnation: psRow!.incarnation, pack_id: PERSONAL_SKILLS_PACK_ID, name: 'q-new-fix',
          description: 'Bad update', triggers: [],
          files: [{ path: 'skills/q-new-fix/SKILL.md', content: badSecretBody.replace('%NAME%', 'q-new-fix'), file_class: 'prose' }],
        }) as { revision: string };
        await syncFollowDir({ engine, env });
        expect(readFollowState(env)!.quarantined['q-new-fix']).toBeDefined();
        expect(existsSync(join(dirB, 'q-new-fix', 'SKILL.md'))).toBe(true);
        await submitSharedSkillMutation(localCtx, 'delete_skill', {
          request_id: randomUUID(), expected_revision: badUpd.revision, source_id: PERSONAL_SKILLS_SOURCE_DEFAULT,
          source_incarnation: psRow!.incarnation, pack_id: PERSONAL_SKILLS_PACK_ID, name: 'q-new-fix',
        });
        await syncFollowDir({ engine, env });
        expect(existsSync(join(dirB, 'q-new-fix'))).toBe(false);
        expect(readFollowState(env)!.skills['q-new-fix']).toBeUndefined();
        expect(readFollowState(env)!.quarantined['q-new-fix']).toBeUndefined();

        // 8. Leave revokes remote membership (remote_left=true AND shared_skill_members.active=false)
        const left = await leaveFollowDir({ engine, env });
        expect(left.remote_left).toBe(true);
        const [memRow] = await engine.executeRaw<{ active: boolean }>(
          'SELECT active FROM shared_skill_members WHERE installation_id=$1',
          [enrolledB.installation_id],
        );
        expect(memRow?.active).toBe(false);
      } finally {
        await disposePersistenceConsumer(engine);
        await isolated.close();
      }
    });
    rmSync(dir, { recursive: true, force: true });
  }, 120_000);

  test('Pass 1 regressions (thin client): >64 files pre-fetch cap, mid-sync error isolation, quarantine path confinement, and tombstone retry without local SQL', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-g2-p1-thin-'));
    const env = { ...process.env, GBRAIN_HOME: join(dir, 'home') };
    const assetCalls: string[] = [];
    const putExpectedRevs: Array<string | null> = [];
    const brainId = randomUUID();
    const goodSkillMd = '---\nname: good-skill\ndescription: Good skill\n---\n# Good\n';
    const goodSha = new Bun.CryptoHasher('sha256').update(goodSkillMd).digest('hex');
    const manyFiles = Array.from({ length: 65 }, (_, i) => ({
      path: `skills/../evil-name/file-${i}.txt`,
      file_class: 'reference_markdown',
      audience: ['readers'],
      media_type: 'text/plain',
      size: 10,
      sha256: '0'.repeat(64),
      depends_on: [],
    }));
    let serverPort = 0;
    const server = Bun.serve({
      port: 0,
      async fetch(req): Promise<Response> {
        const url = new URL(req.url);
        if (url.pathname.endsWith('/token')) {
          return Response.json({ access_token: 'synthetic-token', token_type: 'Bearer', expires_in: 3600 });
        }
        if (url.pathname === '/.well-known/oauth-authorization-server') {
          const base = `http://127.0.0.1:${serverPort}`;
          return Response.json({ issuer: base, token_endpoint: `${base}/oauth/token` });
        }
        if (req.method !== 'POST') return new Response(null, { status: 405 });
        const body = await req.json() as any;
        if (body.method === 'initialize') {
          return Response.json({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '1.0' } } });
        }
        if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
        if (body.method === 'tools/call') {
          const name = body.params.name;
          const args = body.params.arguments ?? {};
          const ok = (payload: unknown) => Response.json({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: JSON.stringify(payload) }] } });
          if (name === 'whoami') {
            return ok({
              transport: 'oauth',
              shared: false,
              write_source: 'personal-skills',
              read_sources: ['personal-skills'],
              access: { member: 'owner-1', groups: [], bound_by: 'credential', applied: { relaxation: 'owner' } },
            });
          }
          if (name === 'join_brain') {
            return ok({ brain_id: brainId, installation_id: 'inst-thin-1', enrollment_epoch: 1, view_token: 'v1' });
          }
          if (name === 'sync_brain_skills') {
            return ok({
              complete: true,
              brain_id: brainId,
              installation_id: 'inst-thin-1',
              enrollment_epoch: 1,
              view_token: 'v2',
              skills: [
                { name: 'good-skill', qualified_id: 'personal-skills:personal-skills:good-skill', source_id: 'personal-skills', source_incarnation: 'inc-1', pack_id: 'personal-skills', revision: 'rev-good-1111' },
                { name: '../evil-name', qualified_id: 'personal-skills:personal-skills:../evil-name', source_id: 'personal-skills', source_incarnation: 'inc-1', pack_id: 'personal-skills', revision: 'rev-evil-2222' },
                { name: 'flaky-skill', qualified_id: 'personal-skills:personal-skills:flaky-skill', source_id: 'personal-skills', source_incarnation: 'inc-1', pack_id: 'personal-skills', revision: 'rev-flaky-3333' },
              ],
            });
          }
          if (name === 'list_skills') {
            return ok({
              schema_version: 2,
              brain_id: brainId,
              view_token: 'v2',
              source_status: {
                source_id: 'personal-skills',
                source_incarnation: 'inc-1',
                owner_only: true,
                policy_enabled: true,
                allow_follow: true,
              },
              skills: [
                { name: 'good-skill', qualified_id: 'personal-skills:personal-skills:good-skill', source_id: 'personal-skills', source_incarnation: 'inc-1', pack_id: 'personal-skills', revision: 'rev-good-1111' },
                { name: '../evil-name', qualified_id: 'personal-skills:personal-skills:../evil-name', source_id: 'personal-skills', source_incarnation: 'inc-1', pack_id: 'personal-skills', revision: 'rev-evil-2222' },
                { name: 'flaky-skill', qualified_id: 'personal-skills:personal-skills:flaky-skill', source_id: 'personal-skills', source_incarnation: 'inc-1', pack_id: 'personal-skills', revision: 'rev-flaky-3333' },
              ],
            });
          }
          if (name === 'get_skill') {
            if (args.qualified_id.endsWith(':good-skill')) {
              return ok({ body: goodSkillMd, files: [{ path: 'skills/good-skill/SKILL.md', file_class: 'skill_markdown', audience: ['readers'], media_type: 'text/markdown', size: goodSkillMd.length, sha256: goodSha, depends_on: [] }] });
            }
            if (args.qualified_id.includes('evil-name')) {
              return ok({ body: '---\nname: evil\ndescription: bad\n---\n', files: manyFiles });
            }
            return Response.json({ jsonrpc: '2.0', id: body.id, result: { isError: true, content: [{ type: 'text', text: JSON.stringify({ code: 'revision_unavailable', message: 'Temporary fetch failure' }) }] } });
          }
          if (name === 'get_skill_asset') {
            assetCalls.push(String(args.path));
            return ok({ content: '', sha256: '0'.repeat(64) });
          }
          if (name === 'put_skill') {
            putExpectedRevs.push(args.expected_revision ?? null);
            if (args.expected_revision == null) {
              return Response.json({
                jsonrpc: '2.0',
                id: body.id,
                result: {
                  isError: true,
                  content: [{ type: 'text', text: JSON.stringify({ code: 'revision_conflict', message: 'Skill revision does not match current head.', detail: 'deleted_revision:rev-tomb-9999' }) }],
                },
              });
            }
            return ok({ state: 'committed', revision: 'rev-reborn-1234', source_incarnation: 'inc-1' });
          }
        }
        return Response.json({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'not found' } });
      },
    });
    serverPort = server.port ?? 0;
    try {
      const base = `http://127.0.0.1:${serverPort}`;
      const thinCfg = {
        engine: 'pglite' as const,
        remote_mcp: { issuer_url: base, mcp_url: `${base}/mcp`, oauth_client_id: 'mock-client', oauth_client_secret: 'mock-secret' },
      };
      const followDir = join(dir, 'followed');
      const enrolled = await enrollFollowDir({ config: thinCfg, dir: followDir, yes: true, env });
      // good-skill persisted incrementally even though flaky-skill errored!
      expect(enrolled.synced.map(s => s.name)).toEqual(['good-skill']);
      expect(readFollowState(env)?.skills['good-skill']?.revision).toBe('rev-good-1111');
      // >64 files quarantined BEFORE any get_skill_asset RPC!
      expect(assetCalls).toEqual([]);
      expect(enrolled.quarantined.length).toBe(1);
      // Quarantine path confined strictly under quarantine root (no ../ escape)!
      const qRoot = resolve(quarantineRoot(env));
      expect(resolve(enrolled.quarantined[0]!.quarantine_dir).startsWith(qRoot + '/')).toBe(true);
      // Flaky error recorded as notice, did not abort sync!
      expect(enrolled.notices.some(n => n.includes('flaky-skill'))).toBe(true);

      // Tombstone retry on re-activate over thin client (no local SQL!)
      const liveSkill = makeSkillFolder(join(dir, 'local-skills'), 'reborn-skill', 'Reborn steps.');
      const pub = await publishSkillAfterActivate('reborn-skill', liveSkill, { config: thinCfg, env });
      expect(pub.published).toBe(true);
      expect(pub.revision).toBe('rev-reborn-1234');
      expect(putExpectedRevs).toEqual([null, 'rev-tomb-9999']);
    } finally {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test('Pass 2 regressions: live bound_slug_prefixes hides owner_only skills, enrollFollowDir target change cleans & persists unenrolled before join_brain, retire/undo scoped by liveDir, malformed bundle quarantined, and YAML audience/size edge cases', async () => {
    // 1. YAML quoted audience keys, parameterized block scalar, inline comment, and 16 KiB post-stamp headroom (p2/red-team#7)
    const quotedAndBlock = [
      '---',
      'name: edge-yaml',
      'description: Edge YAML test',
      '"audience": |2- # sneaky comment',
      '  public',
      '  team',
      "'audience': # inline comment block",
      '  - all',
      '---',
      '# Edge',
    ].join('\n');
    const stamped = enforceOwnerAudienceFrontmatter(quotedAndBlock);
    expect(stamped).not.toContain('public');
    expect(stamped).not.toContain('- all');
    expect(parseSkillDoc(stamped).audience).toBe('owner');
    const maxBody = '---\nname: exact-16k\ndescription: Max size test\n---\n' + 'x'.repeat(16 * 1024 - 60);
    expect(Buffer.byteLength(maxBody, 'utf8')).toBeLessThanOrEqual(16 * 1024);
    const stampedMax = enforceOwnerAudienceFrontmatter(maxBody);
    expect(validateFollowedBundle('exact-16k', new Map([['SKILL.md', Buffer.from(stampedMax, 'utf8')]]), { requireOwnerAudience: true }).ok).toBe(true);

    // 2. Host inspect/enable surfaces owner_member/remote_access_ready, live bound_slug_prefixes blocks owner_only reads,
    //    enrollFollowDir cleans + persists unenrolled before join_brain, and retire/undo scoped by liveDir.
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-g2-p2-'));
    const env = { ...process.env, GBRAIN_HOME: join(dir, 'home'), DATABASE_URL: undefined };
    await withEnv({ GBRAIN_HOME: join(dir, 'home'), DATABASE_URL: undefined }, async () => {
      const isolated = await isolatedSharedSkillsEngine();
      const { engine } = isolated;
      try {
        // 2a. Host enable/inspect surfaces remote_access_ready=false when no owner member is bound (p2/red-team#6)
        const enabledNoOwner = await enablePersonalSource({ engine, yes: true, env });
        expect(enabledNoOwner.remote_access_ready).toBe(false);
        expect(enabledNoOwner.owner_member).toBeNull();
        expect(enabledNoOwner.remote_access_note).toBeTruthy();

        const skillDir = makeSkillFolder(join(dir, 'skills'), 'p2-skill', 'Version one.');
        const pub = await publishSkillAfterActivate('p2-skill', skillDir, { engine, env });
        expect(pub.published).toBe(true);

        // Bind live owner member -> remote_access_ready flips true
        await engine.executeRaw("INSERT INTO access_members(id, display_name) VALUES('owner-p2', 'Owner P2') ON CONFLICT(id) DO NOTHING");
        await engine.setConfig('access.owner_member', 'owner-p2');
        const inspectedOwner = await inspectPersonalSource({ engine, env });
        expect(inspectedOwner.remote_access_ready).toBe(true);
        expect(inspectedOwner.owner_member).toBe('owner-p2');

        // 2b. Live bound_slug_prefixes in oauth_clients blocks owner_only reads even when ctx.auth.boundSlugPrefixes is unset (p2/specialist-batched#1)
        const ops = ['list_skills', 'get_skill', 'get_skill_asset'];
        await engine.executeRaw(
          `INSERT INTO oauth_clients(client_id, client_name, redirect_uris, scope, source_id, allowed_operations, member_id, bound_slug_prefixes) VALUES($1, 'Fenced Owner', ARRAY['http://127.0.0.1/cb'], 'read', $2, $3::text[], 'owner-p2', ARRAY['notes/']) ON CONFLICT(client_id) DO NOTHING`,
          ['fenced-owner-client', PERSONAL_SKILLS_SOURCE_DEFAULT, ops],
        );
        const fencedCtx: OperationContext = {
          engine,
          config: { engine: 'pglite' },
          remote: true,
          sourceId: PERSONAL_SKILLS_SOURCE_DEFAULT,
          dryRun: false,
          logger: { info() {}, warn() {}, error() {} },
          auth: {
            token: 'synthetic',
            clientId: 'fenced-owner-client',
            principal: { kind: 'oauth_client', id: 'fenced-owner-client' },
            scopes: ['read'],
            sourceId: PERSONAL_SKILLS_SOURCE_DEFAULT,
            allowedOperations: ops,
          },
        };
        const fencedList = await listSharedSkills(fencedCtx, { source_id: PERSONAL_SKILLS_SOURCE_DEFAULT });
        expect(fencedList.skills.filter(s => s.source_id === PERSONAL_SKILLS_SOURCE_DEFAULT)).toEqual([]);

        // Clearing live bound_slug_prefixes restores owner access
        await engine.executeRaw('UPDATE oauth_clients SET bound_slug_prefixes=NULL WHERE client_id=$1', ['fenced-owner-client']);
        const unfencedList = await listSharedSkills(fencedCtx, { source_id: PERSONAL_SKILLS_SOURCE_DEFAULT });
        expect(unfencedList.skills.some(s => s.name === 'p2-skill')).toBe(true);

        // 2c. enrollFollowDir switching source at SAME dir removes old tracked skills + persists unenrolled BEFORE join_brain (p2/red-team#2)
        const followDir = join(dir, 'follow-same');
        await enrollFollowDir({ engine, dir: followDir, yes: true, env });
        expect(existsSync(join(followDir, 'p2-skill', 'SKILL.md'))).toBe(true);
        // Enrolling an unprovisioned/non-owner-only source fails closed!
        await expect(enrollFollowDir({ engine, dir: followDir, source: 'other-empty-source', yes: true, env })).rejects.toMatchObject({ code: 'skill_personal_source_unavailable' });
        // Provision other-empty-source as an owner-only personal source, then switch source at the SAME dir -> old tracked skills from personal-skills MUST be deleted even though dir did not change!
        await enablePersonalSource({ engine, source: 'other-empty-source', yes: true, env });
        await enrollFollowDir({ engine, dir: followDir, source: 'other-empty-source', yes: true, env });
        expect(existsSync(join(followDir, 'p2-skill'))).toBe(false);
        expect(readFollowState(env)?.source_id).toBe('other-empty-source');

        // Re-enroll cleanly into followDir on personal-skills for liveDir scoping tests
        await enrollFollowDir({ engine, dir: followDir, source: PERSONAL_SKILLS_SOURCE_DEFAULT, yes: true, env });
        expect(existsSync(join(followDir, 'p2-skill', 'SKILL.md'))).toBe(true);

        // 2d. Retiring/undoing an unpublished local override folder MUST NOT delete or mutate the followed remote skill (p2/red-team#3)
        const overrideDir = makeSkillFolder(join(dir, 'local-override'), 'p2-skill', 'Local unpublished override.');
        const retireOverride = await deleteSkillAfterRetire('p2-skill', { engine, liveDir: overrideDir, env });
        expect(retireOverride.attempted).toBe(false);
        const undoOverride = await rollbackSkillAfterUndo('p2-skill', overrideDir, { engine, env });
        expect(undoOverride.attempted).toBe(false);
        const stillLive = await listSharedSkills(fencedCtx, { source_id: PERSONAL_SKILLS_SOURCE_DEFAULT });
        expect(stillLive.skills.some(s => s.name === 'p2-skill')).toBe(true);

        // Undo inside followDir uses followState's newer revision even when published.json has a stale revision!
        const followedDirSkill = join(followDir, 'p2-skill');
        const v2SkillDir = makeSkillFolder(join(dir, 'skills-v2'), 'p2-skill', 'Version two from machine B.');
        const staleRev = readPublishedMap(env)['p2-skill']!.revision;
        const [psRow] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation FROM sources WHERE id=$1', [PERSONAL_SKILLS_SOURCE_DEFAULT]);
        const v2Res = await submitSharedSkillMutation({
          engine, config: { engine: 'pglite' }, remote: false, sourceId: PERSONAL_SKILLS_SOURCE_DEFAULT,
          dryRun: false, logger: { info() {}, warn() {}, error() {} },
        }, 'put_skill', {
          request_id: randomUUID(), expected_revision: staleRev, source_id: PERSONAL_SKILLS_SOURCE_DEFAULT,
          source_incarnation: psRow!.incarnation, pack_id: PERSONAL_SKILLS_PACK_ID, name: 'p2-skill',
          description: 'Version two from machine B.', triggers: [],
          files: [{ path: 'skills/p2-skill/SKILL.md', content: readFileSync(join(v2SkillDir, 'SKILL.md'), 'utf8'), file_class: 'prose' }],
        }) as { revision: string };
        await syncFollowDir({ engine, env });
        expect(readFollowState(env)!.skills['p2-skill']!.revision).toBe(v2Res.revision);
        expect(readPublishedMap(env)['p2-skill']!.revision).toBe(staleRev);
        writeFileSync(join(followedDirSkill, 'SKILL.md'), '---\nname: p2-skill\ndescription: Rolled back from followDir\naudience: owner\n---\n# Rolled back\n');
        const rbFollow = await rollbackSkillAfterUndo('p2-skill', followedDirSkill, { engine, env });
        expect(rbFollow.published).toBe(true);
      } finally {
        await disposePersistenceConsumer(engine);
        await isolated.close();
      }
    });

    // 3. Malformed remote get_skill metadata (non-string body, null size) is quarantined instead of aborting sync (p2/red-team#7)
    //    AND failed join_brain on source-switch leaves state.json cleanly unenrolled with prior quarantine cleared (p2/red-team#2)
    const dirM = mkdtempSync(join(tmpdir(), 'gbrain-g2-malformed-'));
    let mPort = 0;
    let failJoin = false;
    const mServer = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === '/oauth/token') return Response.json({ access_token: 'tok', token_type: 'Bearer', expires_in: 3600 });
        if (url.pathname === '/.well-known/oauth-authorization-server') {
          const base = `http://127.0.0.1:${mPort}`;
          return Response.json({ issuer: base, token_endpoint: `${base}/oauth/token` });
        }
        if (req.method !== 'POST') return new Response(null, { status: 405 });
        const body = await req.json() as any;
        if (body.method === 'initialize') return Response.json({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '1.0' } } });
        if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
        if (body.method === 'tools/call') {
          const tool = body.params.name;
          const wrap = (obj: unknown) => Response.json({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: JSON.stringify(obj) }] } });
          if (tool === 'whoami') return wrap({
            transport: 'oauth', shared: false, write_source: PERSONAL_SKILLS_SOURCE_DEFAULT,
            read_sources: [PERSONAL_SKILLS_SOURCE_DEFAULT, 'other-source'],
            access: { member: 'owner-1', groups: [], bound_by: 'credential', applied: { relaxation: 'owner' } },
          });
          if (tool === 'join_brain') {
            if (failJoin) return Response.json({ jsonrpc: '2.0', id: body.id, result: { isError: true, content: [{ type: 'text', text: JSON.stringify({ code: 'permission_denied', message: 'join refused' }) }] } });
            return wrap({ brain_id: 'b1', installation_id: 'i1', enrollment_epoch: 1, view_token: 'v1' });
          }
          if (tool === 'sync_brain_skills') return wrap({ complete: true, brain_id: 'b1', installation_id: 'i1', enrollment_epoch: 1, active: true, view_token: 'v1', skills: [{ name: 'bad-meta', source_id: PERSONAL_SKILLS_SOURCE_DEFAULT, source_incarnation: '00000000-0000-0000-0000-000000000001', pack_id: PERSONAL_SKILLS_PACK_ID, revision: 'rev-bad-1', description: 'Bad', triggers: [] }] });
          if (tool === 'leave_brain') return wrap({ ok: true });
          if (tool === 'list_skills') {
            const reqSource = String(body.params.arguments?.source_id ?? PERSONAL_SKILLS_SOURCE_DEFAULT);
            return wrap({
              schema_version: 2, brain_id: 'b1', view_token: 'v1',
              source_status: {
                source_id: reqSource,
                source_incarnation: '00000000-0000-0000-0000-000000000001',
                owner_only: true,
                policy_enabled: true,
                allow_follow: true,
              },
              skills: reqSource === PERSONAL_SKILLS_SOURCE_DEFAULT
                ? [{ name: 'bad-meta', source_id: PERSONAL_SKILLS_SOURCE_DEFAULT, source_incarnation: '00000000-0000-0000-0000-000000000001', pack_id: PERSONAL_SKILLS_PACK_ID, revision: 'rev-bad-1', description: 'Bad', triggers: [] }]
                : [],
            });
          }
          if (tool === 'get_skill') return wrap({ body: null, files: [{ path: 'skills/bad-meta/SKILL.md', sha256: 'abc', size: null }] });
        }
        return Response.json({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'not found' } });
      },
    });
    mPort = mServer.port ?? 0;
    try {
      const mEnv = { ...process.env, GBRAIN_HOME: join(dirM, 'home') };
      const base = `http://127.0.0.1:${mPort}`;
      const thinCfg = { engine: 'pglite' as const, remote_mcp: { issuer_url: base, mcp_url: `${base}/mcp`, oauth_client_id: 'c', oauth_client_secret: 's' } };
      const res = await enrollFollowDir({ config: thinCfg, dir: join(dirM, 'follow'), yes: true, env: mEnv });
      expect(res.quarantined.map(q => q.name)).toContain('bad-meta');
      expect(res.synced).toEqual([]);
      const qDir = readFollowState(mEnv)?.quarantined['bad-meta']?.quarantine_dir;
      expect(qDir && existsSync(qDir)).toBe(true);
      // Now switch source with failing join_brain -> prior quarantine cleared AND state persisted enrolled: false!
      failJoin = true;
      await expect(enrollFollowDir({ config: thinCfg, dir: join(dirM, 'follow'), source: 'other-source', yes: true, env: mEnv })).rejects.toThrow();
      expect(qDir && existsSync(qDir)).toBe(false);
      expect(readFollowState(mEnv)?.enrolled).toBe(false);
      expect(readFollowState(mEnv)?.quarantined).toEqual({});
    } finally {
      mServer.stop(true);
      rmSync(dirM, { recursive: true, force: true });
    }
    rmSync(dir, { recursive: true, force: true });
  }, 120_000);

  test('Pass 3 regressions: policy/membership owner_only isolation, source_status, default/shared fail-closed, bundle hardening, thin-client pagination/pending/401-revoke, script 0o755, untracked dir & root safety', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-g2-p3-'));
    const home = join(dir, 'home');
    const env = { ...process.env, GBRAIN_HOME: home, HOME: join(dir, 'user-home'), DATABASE_URL: undefined };
    mkdirSync(join(dir, 'user-home', '.claude', 'skills'), { recursive: true });

    // Group 5: validateFollowedBundle rejects case collisions, nested SKILL.md, file/dir prefix collisions, and binary/NUL files
    const goodMd = Buffer.from('---\nname: bundle-sec\ndescription: Clean bundle\naudience: owner\n---\n# Ok\n', 'utf8');
    expect(validateFollowedBundle('bundle-sec', new Map([['SKILL.md', goodMd], ['notes.md', Buffer.from('a')], ['Notes.md', Buffer.from('b')]])).ok).toBe(false);
    expect(validateFollowedBundle('bundle-sec', new Map([['SKILL.md', goodMd], ['sub/SKILL.md', goodMd]])).ok).toBe(false);
    expect(validateFollowedBundle('bundle-sec', new Map([['SKILL.md', goodMd], ['docs', Buffer.from('a')], ['docs/extra.md', Buffer.from('b')]])).ok).toBe(false);
    expect(validateFollowedBundle('bundle-sec', new Map([['SKILL.md', goodMd], ['bin/data.bin', Buffer.from([0x00, 0x01, 0x02])]])).ok).toBe(false);

    // Group 3: config set skills.follow.source default rejected (exit 2)
    mkdirSync(join(home, '.gbrain'), { recursive: true });
    expect(runSkillFollowConfigKey(['set', 'skills.follow.source', 'default'], join(home, '.gbrain'))).toBe(true);
    expect(readSkillFollowConfig(join(home, '.gbrain')).source).toBeUndefined();

    await withEnv({ GBRAIN_HOME: home, HOME: join(dir, 'user-home'), DATABASE_URL: undefined }, async () => {
      const isolated = await isolatedSharedSkillsEngine();
      const { engine } = isolated;
      try {
        await engine.executeRaw("INSERT INTO access_members(id, display_name) VALUES('owner-1', 'Owner') ON CONFLICT DO NOTHING");
        await engine.setConfig('access.owner_member', 'owner-1');
        await enablePersonalSource({ engine, yes: true, env });
        const skillDir = makeSkillFolder(join(dir, 'src-skills'), 'p3-skill', 'Initial steps.');
        const pub = await publishSkillAfterActivate('p3-skill', skillDir, { engine, env });
        expect(pub.published).toBe(true);

        // Group 1a: empty allowedSlugPrefixes: [] hides owner_only skills AND source_status returns null!
        await engine.executeRaw(
          "INSERT INTO oauth_clients(client_id, client_name, scope, source_id, federated_read, allowed_operations, member_id) VALUES('owner-cli-p3', 'Owner', 'read skills_member_self', $1, ARRAY[$1]::text[], ARRAY['list_skills','join_brain','sync_brain_skills'], 'owner-1') ON CONFLICT DO NOTHING",
          [PERSONAL_SKILLS_SOURCE_DEFAULT],
        );
        const ownerAuth = {
          token: 't',
          clientId: 'owner-cli-p3',
          principal: { kind: 'oauth_client' as const, id: 'owner-cli-p3' },
          scopes: ['read', 'skills_member_self'],
          sourceId: PERSONAL_SKILLS_SOURCE_DEFAULT,
          allowedOperations: ['list_skills', 'join_brain', 'sync_brain_skills'],
        };
        const emptyFenceCtx: OperationContext = {
          engine, config: { engine: 'pglite' }, remote: true, sourceId: PERSONAL_SKILLS_SOURCE_DEFAULT,
          dryRun: false, logger: { info() {}, warn() {}, error() {} },
          allowedSlugPrefixes: [],
          auth: ownerAuth,
        };
        const fencedRes = await listSharedSkills(emptyFenceCtx, { source_id: PERSONAL_SKILLS_SOURCE_DEFAULT });
        expect(fencedRes.skills).toEqual([]);
        expect(fencedRes.source_status).toBeNull();

        // Group 2: unfenced live owner gets authoritative source_status on listSharedSkills(source_id)
        const ownerCtx: OperationContext = { ...emptyFenceCtx, allowedSlugPrefixes: undefined };
        const ownerRes = await listSharedSkills(ownerCtx, { source_id: PERSONAL_SKILLS_SOURCE_DEFAULT });
        expect(ownerRes.skills.some(s => s.name === 'p3-skill')).toBe(true);
        expect(ownerRes.source_status).toMatchObject({
          source_id: PERSONAL_SKILLS_SOURCE_DEFAULT,
          owner_only: true,
          policy_enabled: true,
          allow_follow: true,
        });

        // Group 1b: non-owner joinBrain does NOT bind owner_only source in shared_skill_members.follow_policy!
        await engine.executeRaw(
          "INSERT INTO oauth_clients(client_id, client_name, scope, source_id, federated_read, allowed_operations, member_id) VALUES('guest-cli-p3', 'Guest', 'read skills_member_self', $1, ARRAY[$1]::text[], ARRAY['list_skills','join_brain','sync_brain_skills'], NULL) ON CONFLICT DO NOTHING",
          [PERSONAL_SKILLS_SOURCE_DEFAULT],
        );
        const guestCtx: OperationContext = {
          engine, config: { engine: 'pglite' }, remote: true, sourceId: PERSONAL_SKILLS_SOURCE_DEFAULT,
          dryRun: false, logger: { info() {}, warn() {}, error() {} },
          auth: {
            token: 't',
            clientId: 'guest-cli-p3',
            principal: { kind: 'oauth_client', id: 'guest-cli-p3' },
            scopes: ['read', 'skills_member_self'],
            sourceId: PERSONAL_SKILLS_SOURCE_DEFAULT,
            allowedOperations: ['list_skills', 'join_brain', 'sync_brain_skills'],
          },
        };
        const guestJoin = await joinBrain(guestCtx, { adapter: 'claude-code', follow_policy: { approved: true, source_ids: [PERSONAL_SKILLS_SOURCE_DEFAULT] } });
        const [memberRow] = await engine.executeRaw<{ follow_policy: { sources: Record<string, string> } }>(
          'SELECT follow_policy FROM shared_skill_members WHERE installation_id=$1::uuid',
          [guestJoin.installation_id],
        );
        expect(memberRow?.follow_policy.sources[PERSONAL_SKILLS_SOURCE_DEFAULT]).toBeUndefined();
        const guestList = await listSharedSkills(guestCtx, { source_id: PERSONAL_SKILLS_SOURCE_DEFAULT });
        expect(guestList.source_status).toBeNull();

        // Group 4a: detectBrainSharing does NOT swallow non-schema DB errors
        const brokenEngine = {
          ...engine,
          executeRaw: async () => { throw new Error('simulated connection reset'); },
          getConfig: async () => { throw new Error('simulated connection reset'); },
          hasNonOwnerAccessHolder: async () => { throw new Error('simulated connection reset'); },
        } as any;
        await expect(detectBrainSharing(brokenEngine)).rejects.toThrow('simulated connection reset');

        // Group 4b: provisionSkillSource for shared team source sets least-privilege initial policy (allow_follow: false, classes limited)
        const localCtx: OperationContext = {
          engine, config: { engine: 'pglite' }, remote: false, sourceId: 'team-p3',
          dryRun: false, logger: { info() {}, warn() {}, error() {} },
        };
        const teamProv = await provisionSkillSource(engine, localCtx, {
          sourceId: 'team-p3',
          ownerOnly: false,
          initialClasses: ['prose', 'reference'],
          env,
        });
        const [teamPol] = await engine.executeRaw<{ policy: { enabled: boolean; allow_follow: boolean; classes: string[] } }>(
          'SELECT policy FROM shared_skill_policies WHERE source_id=$1 AND source_incarnation=$2::uuid',
          ['team-p3', teamProv.source_incarnation],
        );
        expect(teamPol?.policy.enabled).toBe(true);
        expect(teamPol?.policy.allow_follow).toBe(false);
        expect(teamPol?.policy.classes).toEqual(['prose', 'reference']);

        // Group 4c: flipping mcp.publish_skills from false -> true refuses when another source already has an enabled policy!
        await engine.setConfig('mcp.publish_skills', 'false');
        await expect(provisionSkillSource(engine, localCtx, {
          sourceId: 'personal-p3-b',
          ownerOnly: true,
          enableRemotePublish: true,
          env,
        })).rejects.toMatchObject({ code: 'local_conflict' });
        await engine.setConfig('mcp.publish_skills', 'true');

        // Group 7: enrollFollowDir rejects harness user-skill roots and managed source checkouts
        await expect(enrollFollowDir({ engine, dir: join(dir, 'user-home', '.claude', 'skills'), yes: true, env })).rejects.toMatchObject({ code: 'local_conflict' });
        await expect(enrollFollowDir({ engine, dir: teamProv.root, yes: true, env })).rejects.toMatchObject({ code: 'local_conflict' });

        // Group 7: symlink path alias resolves cleanly via canonicalPath in rollbackSkillAfterUndo
        const aliasRoot = join(dir, 'alias-link');
        symlinkSync(join(dir, 'src-skills'), aliasRoot);
        writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: p3-skill\ndescription: Updated via alias\n---\n# Alias\n');
        const rbAlias = await rollbackSkillAfterUndo('p3-skill', join(aliasRoot, 'p3-skill'), { engine, env });
        expect(rbAlias.published).toBe(true);

        // Group 3: shared brain refuses enrollFollowDir, publishSkillAfterActivate, rollbackSkillAfterUndo, deleteSkillAfterRetire
        await engine.executeRaw("INSERT INTO access_members(id, display_name) VALUES('bob-example', 'Bob') ON CONFLICT DO NOTHING");
        await expect(enrollFollowDir({ engine, dir: join(dir, 'follow-shared'), yes: true, env })).rejects.toMatchObject({ code: 'skill_personal_source_unavailable' });
        const pubShared = await publishSkillAfterActivate('p3-skill', skillDir, { engine, env });
        expect(pubShared.published).toBe(false);
        expect(pubShared.warning).toContain('skill_personal_source_unavailable');
        const rbShared = await rollbackSkillAfterUndo('p3-skill', skillDir, { engine, env });
        expect(rbShared.published).toBe(false);
        expect(rbShared.warning).toContain('skill_personal_source_unavailable');
        const delShared = await deleteSkillAfterRetire('p3-skill', { engine, env });
        expect(delShared.published).toBe(false);
        expect(delShared.warning).toContain('skill_personal_source_unavailable');
      } finally {
        await disposePersistenceConsumer(engine);
        await isolated.close();
      }
    });

    // Groups 3, 6, 7 thin-client matrix: whoami.shared=null fails closed, source_status.owner_only=false fails closed,
    // pagination across next_cursor, brand-new source_incarnation, write_pending reconciliation, incomplete snapshot,
    // HTTP 401 fail-closed revocation, untracked dir preserved, script 0o755, symlink isolation.
    const thinDir = mkdtempSync(join(tmpdir(), 'gbrain-g2-p3-thin-'));
    const thinEnv = { ...process.env, GBRAIN_HOME: join(thinDir, 'home'), HOME: join(thinDir, 'u'), DATABASE_URL: undefined };
    const scriptBody = '#!/usr/bin/env sh\necho hi\n';
    const scriptMd = '---\nname: scripted-skill\ndescription: Skill with executable script\naudience: owner\n---\n# Script\n';
    const mdSha = createHash('sha256').update(scriptMd).digest('hex');
    const shSha = createHash('sha256').update(scriptBody).digest('hex');
    let whoamiShared: boolean | null = false;
    let sourceStatusOwnerOnly = true;
    let syncMode: 'ok' | 'incomplete' | 'http401' = 'ok';
    let listPagesSeen = 0;
    const putSeenIncarnations: Array<string | undefined> = [];
    let pendingState: 'queued' | 'committed' = 'queued';
    let returnPendingOnPut = false;
    let port = 0;
    const srv = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === '/oauth/token') {
          if (syncMode === 'http401') return Response.json({ error: 'invalid_client' }, { status: 401 });
          return Response.json({ access_token: 'tok-p3', token_type: 'Bearer', expires_in: 3600 });
        }
        if (url.pathname === '/.well-known/oauth-authorization-server') {
          const base = `http://127.0.0.1:${port}`;
          return Response.json({ issuer: base, token_endpoint: `${base}/oauth/token` });
        }
        if (syncMode === 'http401') return new Response('Unauthorized', { status: 401 });
        if (req.method !== 'POST') return new Response(null, { status: 405 });
        const body = await req.json() as any;
        if (body.method === 'initialize') return Response.json({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '1.0' } } });
        if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
        const wrap = (obj: unknown) => Response.json({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: JSON.stringify(obj) }] } });
        if (body.method === 'tools/call') {
          const name = body.params.name;
          const args = body.params.arguments ?? {};
          if (name === 'whoami') return wrap({
            transport: 'oauth', shared: whoamiShared, write_source: 'personal-skills', read_sources: ['personal-skills'],
            access: { member: 'owner-1', groups: [], bound_by: 'credential', applied: { relaxation: 'owner' } },
          });
          if (name === 'list_skills') {
            listPagesSeen++;
            if (!args.cursor) {
              return wrap({
                schema_version: 2, brain_id: 'b-p3', view_token: 'v1',
                source_status: {
                  source_id: 'personal-skills',
                  source_incarnation: '00000000-0000-0000-0000-000000000099',
                  owner_only: sourceStatusOwnerOnly,
                  policy_enabled: true,
                  allow_follow: true,
                },
                skills: [{ name: 'page1-skill', qualified_id: 'q1', source_id: 'personal-skills', source_incarnation: '00000000-0000-0000-0000-000000000099', pack_id: PERSONAL_SKILLS_PACK_ID, revision: 'rev-p1' }],
                next_cursor: 'page-2',
              });
            }
            return wrap({
              schema_version: 2, brain_id: 'b-p3', view_token: 'v1',
              skills: [{ name: 'page2-skill', qualified_id: 'q2', source_id: 'personal-skills', source_incarnation: '00000000-0000-0000-0000-000000000099', pack_id: PERSONAL_SKILLS_PACK_ID, revision: 'rev-p2' }],
            });
          }
          if (name === 'join_brain') return wrap({ complete: true, brain_id: 'b-p3', installation_id: 'inst-p3', enrollment_epoch: 1, view_token: 'v1', skills: [] });
          if (name === 'sync_brain_skills') {
            if (syncMode === 'incomplete') return wrap({ complete: false, brain_id: 'b-p3', installation_id: 'inst-p3', enrollment_epoch: 1, view_token: 'v2', skills: [] });
            return wrap({
              complete: true, brain_id: 'b-p3', installation_id: 'inst-p3', enrollment_epoch: 1, view_token: 'v2',
              skills: [
                { name: 'untracked-collision', qualified_id: 'q-untracked', source_id: 'personal-skills', source_incarnation: '00000000-0000-0000-0000-000000000099', pack_id: PERSONAL_SKILLS_PACK_ID, revision: 'rev-u1' },
                { name: 'scripted-skill', qualified_id: 'q-script', source_id: 'personal-skills', source_incarnation: '00000000-0000-0000-0000-000000000099', pack_id: PERSONAL_SKILLS_PACK_ID, revision: 'rev-s1' },
              ],
            });
          }
          if (name === 'get_skill') {
            return wrap({
              body: scriptMd,
              files: [
                { path: 'skills/scripted-skill/SKILL.md', file_class: 'prose', audience: ['readers'], media_type: 'text/markdown', size: scriptMd.length, sha256: mdSha, depends_on: [] },
                { path: 'skills/scripted-skill/scripts/run.sh', file_class: 'script', audience: ['readers'], media_type: 'text/x-shellscript', size: scriptBody.length, sha256: shSha, depends_on: [] },
              ],
            });
          }
          if (name === 'get_skill_asset') {
            return wrap({ content: Buffer.from(scriptBody, 'utf8').toString('base64'), sha256: shSha });
          }
          if (name === 'put_skill') {
            putSeenIncarnations.push(args.source_incarnation);
            if (returnPendingOnPut) {
              return wrap({ state: 'queued', request_id: args.request_id });
            }
            return wrap({ state: 'committed', revision: 'rev-new-1', source_incarnation: args.source_incarnation });
          }
          if (name === 'get_write_request') {
            return wrap({ state: pendingState, outcome: pendingState === 'committed' ? { revision: 'rev-settled-9', source_incarnation: '00000000-0000-0000-0000-000000000099' } : null });
          }
        }
        return Response.json({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'not found' } });
      },
    });
    port = srv.port ?? 0;
    try {
      const base = `http://127.0.0.1:${port}`;
      const thinCfg = { engine: 'pglite' as const, remote_mcp: { issuer_url: base, mcp_url: `${base}/mcp`, oauth_client_id: 'c3', oauth_client_secret: 's3' } };

      // whoami.shared === null fails closed
      whoamiShared = null;
      expect((await inspectPersonalSource({ config: thinCfg, env: thinEnv })).available).toBe(false);
      whoamiShared = false;

      // source_status.owner_only === false fails closed
      sourceStatusOwnerOnly = false;
      expect((await inspectPersonalSource({ config: thinCfg, env: thinEnv })).available).toBe(false);
      sourceStatusOwnerOnly = true;

      // Pre-seed untracked dir in followDir -> sync refuses overwriting it, while still syncing scripted-skill with 0o755!
      const fDir = join(thinDir, 'followed');
      mkdirSync(join(fDir, 'untracked-collision'), { recursive: true });
      writeFileSync(join(fDir, 'untracked-collision', 'keep.txt'), 'do not clobber');
      const enrolled = await enrollFollowDir({ config: thinCfg, dir: fDir, yes: true, env: thinEnv });
      expect(readFileSync(join(fDir, 'untracked-collision', 'keep.txt'), 'utf8')).toBe('do not clobber');
      expect(enrolled.notices.some(n => n.includes('untracked-collision'))).toBe(true);
      expect(enrolled.synced.map(s => s.name)).toEqual(['scripted-skill']);
      expect(statSync(join(fDir, 'scripted-skill', 'scripts', 'run.sh')).mode & 0o111).not.toBe(0);

      // Incomplete snapshot refuses without deleting scripted-skill!
      syncMode = 'incomplete';
      await expect(syncFollowDir({ config: thinCfg, env: thinEnv })).rejects.toMatchObject({ code: 'catalog_unavailable' });
      expect(existsSync(join(fDir, 'scripted-skill', 'SKILL.md'))).toBe(true);

      // Brand-new thin-client skill paginates list_skills, sends source_incarnation from source_status, persists pending_request_id, and reconciles when committed!
      syncMode = 'ok';
      const brandNew = makeSkillFolder(join(thinDir, 'local'), 'brand-new-p3', 'New skill body.');
      returnPendingOnPut = true;
      listPagesSeen = 0;
      const queuedPub = await publishSkillAfterActivate('brand-new-p3', brandNew, { config: thinCfg, env: thinEnv });
      expect(queuedPub.published).toBe(false);
      expect(listPagesSeen).toBeGreaterThanOrEqual(2);
      expect(putSeenIncarnations[0]).toBe('00000000-0000-0000-0000-000000000099');
      expect(readPublishedMap(thinEnv)['brand-new-p3']?.pending_request_id).toBeTruthy();

      // While still queued, second publish notices in-flight request instead of double-submitting
      const stillPending = await publishSkillAfterActivate('brand-new-p3', brandNew, { config: thinCfg, env: thinEnv });
      expect(stillPending.published).toBe(false);
      expect(stillPending.warning).toContain('still pending');

      // Once committed, reconciliation advances revision and clears pending_request_id before publishing next revision!
      pendingState = 'committed';
      returnPendingOnPut = false;
      const afterSettle = await publishSkillAfterActivate('brand-new-p3', brandNew, { config: thinCfg, env: thinEnv });
      expect(afterSettle.published).toBe(true);
      expect(readPublishedMap(thinEnv)['brand-new-p3']?.pending_request_id).toBeUndefined();

      // HTTP 401 revocation triggers fail-closed cleanup of scripted-skill!
      syncMode = 'http401';
      const revoked = await syncFollowDir({ config: thinCfg, env: thinEnv });
      expect(revoked.enrolled).toBe(false);
      expect(revoked.removed).toEqual(['scripted-skill']);
      expect(existsSync(join(fDir, 'scripted-skill'))).toBe(false);
    } finally {
      srv.stop(true);
      rmSync(thinDir, { recursive: true, force: true });
    }
    rmSync(dir, { recursive: true, force: true });
  }, 120_000);
});
