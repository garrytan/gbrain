import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { disablePersonalSource, enablePersonalSource } from '../src/commands/skill-follow.ts';
import { provisionSkillSource } from '../src/commands/skill-brain-bridge.ts';
import { approveShareProposal, previewAndProposeShare, ShareStructuredError } from '../src/commands/skill-share.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { readSkillFollowConfig, writeSkillFollowConfig } from '../src/core/setup/skill-resolver-config.ts';
import * as policy from '../src/core/shared-skills/policy.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';

let home: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'skill-targets-'));
  env = { HOME: home, GBRAIN_HOME: home };
});

afterEach(() => rmSync(home, { recursive: true, force: true }));

test('disabling local follow without a host catalog still works offline', async () => {
  const state = join(home, '.gbrain');
  writeSkillFollowConfig(state, { enabled: true, source: 'my-tools' });
  expect(await disablePersonalSource({ config: null, env })).toEqual({
    enabled: false, source_id: 'my-tools', host_policy_revoked: false,
  });
  expect(readSkillFollowConfig(state)).toEqual({ enabled: false, source: 'my-tools' });
});

test('personal revoke leaves the team catalog and local follow setting alone, but accepts the configured personal catalog', async () => {
  const state = join(home, '.gbrain');
  writeSkillFollowConfig(state, { enabled: true, source: 'my-tools' });
  const engine = {
    async executeRaw(sql: string, [id]: string[]) {
      if (sql.includes('FROM sources')) {
        return [{ id, incarnation: 'current', archived: false, owner_only: id === 'my-tools', epoch: 'current-epoch' }];
      }
      if (sql.includes('FROM shared_skill_policies')) return [{ epoch: 'current-epoch' }];
      throw new Error('Unexpected query');
    },
  } as unknown as BrainEngine;
  const revoke = spyOn(policy, 'setSharedSkillPolicy').mockResolvedValue({ policy_epoch: 'next' });
  try {
    const opts = { engine, env, config: null, revokeSource: true };
    await expect(disablePersonalSource({ ...opts, source: 'team-tools' })).rejects.toMatchObject({
      code: 'skill_personal_source_unavailable',
    });
    expect(revoke).not.toHaveBeenCalled();
    expect(readSkillFollowConfig(state)).toEqual({ enabled: true, source: 'my-tools' });
    expect(await disablePersonalSource(opts)).toMatchObject({ source_id: 'my-tools', host_policy_revoked: true });
    expect(revoke).toHaveBeenCalledTimes(1);
    expect(revoke).toHaveBeenCalledWith(expect.anything(), 'my-tools', expect.objectContaining({ enabled: false }), 'current-epoch');
    expect(readSkillFollowConfig(state).enabled).toBe(false);
  } finally {
    revoke.mockRestore();
  }
});

for (const [label, current, packId, expected] of [
  ['existing pack', 'team-library', undefined, 'team-library'],
  ['explicit override', 'team-library', 'other-library', 'other-library'],
  ['new source', null, undefined, 'shared-skills'],
] as const) {
  test(`share targets the same pack in the preview, confirmation and proposal: ${label}`, async () => {
    const dir = join(home, 'weekly-notes');
    mkdirSync(dir);
    writeFileSync(join(dir, 'SKILL.md'), [
      '---', 'name: weekly-notes', 'description: Compile weekly notes from a project log',
      'triggers:', '  - compile weekly notes', '---', '# Weekly notes', 'Summarize the project log.', '',
    ].join('\n'));
    const saved: unknown[] = [];
    const engine = {
      readPersistenceBrainId: async () => 'test-brain',
      listAllSources: async () => [],
      getConfig: async () => null,
      readOwnerOnlySourceConfig: async () => null,
      async executeRaw(sql: string, params: string[]) {
        if (!sql.includes('shared_skill_packs') || params[0] !== 'team-tools') throw new Error('Unexpected query');
        return current ? [{ incarnation: 'current', pack_id: current }] : [];
      },
      async setConfig(_key: string, value: string) { saved.push(JSON.parse(value)); },
    } as unknown as BrainEngine;
    const opts = { engine, env, config: null, to: 'team-tools', packId };
    const dry = await previewAndProposeShare(dir, { ...opts, dryRun: true });
    const confirmation = await previewAndProposeShare(dir, opts).catch(e => e);
    if (!(confirmation instanceof ShareStructuredError)) throw new Error('Expected share confirmation');
    expect(confirmation.op.code).toBe('confirmation_required');
    expect(saved).toHaveLength(0);
    const { proposal } = await previewAndProposeShare(dir, { ...opts, yes: true });
    expect(saved).toEqual([proposal]);
    expect(proposal?.target_source_incarnation).toBe(current ? 'current' : undefined);
    expect(proposal?.pack_id).toBe(expected);
    expect(dry.preview.pack_id).toBe(expected);
    expect(confirmation.extra.outbound).toMatchObject({ pack_id: expected, inventory_sha256: proposal?.inventory_sha256 });
    expect(confirmation.op.fix?.user_message).toContain(expected);
    expect(confirmation.op.fix?.argv?.slice(-3)).toEqual(['--pack', expected, '--yes']);
  });
}

test('PGLite: personal revoke refuses an active team catalog without modifying its policy or local follow, and still revokes personal-skills', async () => {
  const isolated = await isolatedSharedSkillsEngine();
  const { engine } = isolated;
  try {
    const enabledPersonal = await enablePersonalSource({ engine, env, yes: true });
    expect(enabledPersonal.enabled).toBe(true);
    if (enabledPersonal.mode !== 'local_host') throw new Error('Expected local_host mode');
    const localCtx: OperationContext = {
      engine, config: { engine: 'pglite' }, remote: false, sourceId: 'team-skills',
      dryRun: false, logger: { info() {}, warn() {}, error() {} },
    };
    const teamProv = await provisionSkillSource(engine, localCtx, {
      sourceId: 'team-skills',
      ownerOnly: false,
      env,
    });
    const state = join(home, '.gbrain');
    expect(readSkillFollowConfig(state).enabled).toBe(true);

    await expect(
      disablePersonalSource({ engine, env, source: 'team-skills', revokeSource: true }),
    ).rejects.toMatchObject({ code: 'skill_personal_source_unavailable' });

    const [teamPolAfterRefusal] = await engine.executeRaw<{ policy: { enabled: boolean } }>(
      'SELECT policy FROM shared_skill_policies WHERE source_id=$1 AND source_incarnation=$2::uuid',
      ['team-skills', teamProv.source_incarnation],
    );
    expect(teamPolAfterRefusal?.policy.enabled).toBe(true);
    expect(readSkillFollowConfig(state).enabled).toBe(true);

    const revoked = await disablePersonalSource({ engine, env, source: 'personal-skills', revokeSource: true });
    expect(revoked).toEqual({ enabled: false, source_id: 'personal-skills', host_policy_revoked: true });
    expect(readSkillFollowConfig(state).enabled).toBe(false);

    const [personalPol] = await engine.executeRaw<{ policy: { enabled: boolean; allow_follow: boolean } }>(
      'SELECT policy FROM shared_skill_policies WHERE source_id=$1 AND source_incarnation=$2::uuid',
      ['personal-skills', enabledPersonal.source_incarnation],
    );
    expect(personalPol?.policy.enabled).toBe(false);
    expect(personalPol?.policy.allow_follow).toBe(false);

    const [teamPolAfterPersonalRevoke] = await engine.executeRaw<{ policy: { enabled: boolean } }>(
      'SELECT policy FROM shared_skill_policies WHERE source_id=$1 AND source_incarnation=$2::uuid',
      ['team-skills', teamProv.source_incarnation],
    );
    expect(teamPolAfterPersonalRevoke?.policy.enabled).toBe(true);
  } finally {
    await disposePersistenceConsumer(engine);
    await isolated.close();
  }
});

test('PGLite: direct share dry-run, confirmation, and proposal all resolve existing custom-pack and respect explicit --pack', async () => {
  const isolated = await isolatedSharedSkillsEngine();
  const { engine } = isolated;
  try {
    const seedDir = join(home, 'seed-skill');
    mkdirSync(seedDir);
    writeFileSync(join(seedDir, 'SKILL.md'), [
      '---', 'name: seed-skill', 'description: Seed an active custom pack on team-skills',
      'triggers:', '  - seed custom pack', '---', '# Seed', 'Seed skill body.', '',
    ].join('\n'));
    const seeded = await previewAndProposeShare(seedDir, { engine, env, to: 'team-skills', packId: 'custom-pack', yes: true });
    const approvedSeed = await approveShareProposal(seeded.proposal!.proposal_id, {
      engine, env, expectHash: seeded.proposal!.inventory_sha256, yes: true,
    });
    expect(approvedSeed.status).toBe('published');
    expect(approvedSeed.pack_id).toBe('custom-pack');

    const gardenDir = join(home, 'garden-check');
    mkdirSync(gardenDir);
    writeFileSync(join(gardenDir, 'SKILL.md'), [
      '---', 'name: garden-check', 'description: Inspect a clean project garden checklist',
      'triggers:', '  - run garden check', '---', '# Garden Check', 'Verify project garden status.', '',
    ].join('\n'));

    const dry = await previewAndProposeShare(gardenDir, { engine, env, to: 'team-skills', dryRun: true });
    expect(dry.preview.pack_id).toBe('custom-pack');

    const confirmErr = await previewAndProposeShare(gardenDir, { engine, env, to: 'team-skills' }).catch(e => e);
    if (!(confirmErr instanceof ShareStructuredError)) throw new Error('Expected ShareStructuredError');
    expect(confirmErr.op.code).toBe('confirmation_required');
    expect(confirmErr.extra.outbound).toMatchObject({ pack_id: 'custom-pack', inventory_sha256: dry.preview.inventory_sha256 });
    expect(confirmErr.op.fix?.user_message).toContain('custom-pack');
    expect(confirmErr.op.fix?.argv?.slice(-3)).toEqual(['--pack', 'custom-pack', '--yes']);

    const proposed = await previewAndProposeShare(gardenDir, { engine, env, to: 'team-skills', yes: true });
    expect(proposed.preview.pack_id).toBe('custom-pack');
    expect(proposed.proposal?.pack_id).toBe('custom-pack');

    const approved = await approveShareProposal(proposed.proposal!.proposal_id, {
      engine, env, expectHash: proposed.proposal!.inventory_sha256, yes: true,
    });
    expect(approved.status).toBe('published');
    expect(approved.pack_id).toBe('custom-pack');

    const overrideDry = await previewAndProposeShare(gardenDir, { engine, env, to: 'team-skills', packId: 'override-pack', dryRun: true });
    expect(overrideDry.preview.pack_id).toBe('override-pack');
    const overrideConfirm = await previewAndProposeShare(gardenDir, { engine, env, to: 'team-skills', packId: 'override-pack' }).catch(e => e);
    if (!(overrideConfirm instanceof ShareStructuredError)) throw new Error('Expected ShareStructuredError for override');
    expect(overrideConfirm.extra.outbound).toMatchObject({ pack_id: 'override-pack' });
    expect(overrideConfirm.op.fix?.argv?.slice(-3)).toEqual(['--pack', 'override-pack', '--yes']);
  } finally {
    await disposePersistenceConsumer(engine);
    await isolated.close();
  }
});
