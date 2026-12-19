/**
 * G2: Personal skill follow across machines and harnesses.
 *
 * - `gbrain skills personal-source [--enable | --disable] [--source <id>] [--path <dir>] [--yes] [--json]`
 * - `gbrain skills follow-dir [--enroll | --sync | --leave] [--dir <path>] [--source <id>] [--yes] [--json]`
 * - Non-blocking auto-publish on `activate`, revision-checked rollback on `undo` (uc8),
 *   and remote delete on `retire`, gated by file-plane `skills.follow.enabled` and
 *   `skills.follow.publish` (zero engine connect when disabled).
 */
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import type { BrainEngine } from "../core/engine.ts";
import { persistenceResidentOwner } from "../core/persistence/resident-owner.ts";
import { opError, OperationError } from "../core/ops/contract.ts";
import { rethrowCapabilityRefusal } from "../core/engine-capability-refusal.ts";
import { assertSkillConfigWriteAllowed, readSkillFollowConfig, setHarnessSkillDir, writeSkillFollowConfig } from "../core/setup/skill-resolver-config.ts";
import { ownerMemberId } from "../core/access/owner.ts";
import { setSharedSkillPolicy } from "../core/shared-skills/policy.ts";
import type { SharedSkillList, SharedSkillPolicy } from "../core/shared-skills/model.ts";
import type { MembershipSnapshot } from "../core/shared-skills/membership-types.ts";
import { resolverHome } from "../core/skills/resolver/paths.ts";
import { PERSONAL_SKILLS_PACK_ID, PERSONAL_SKILLS_SOURCE_DEFAULT } from "../core/skills/sync-bundle.ts";
import {
  detectBrainSharing,
  openSkillBrain,
  provisionSkillSource,
  type OpenSkillBrainOptions,
  type SkillBrainClient,
} from "./skill-brain-bridge.ts";
import {
  canonicalPath,
  commitFollowStateIfGeneration,
  defaultFollowDir,
  harnessUserSkillRoots,
  listAllSkillsForSource,
  lstatSafe,
  pathsOverlap,
  readFollowState,
  readLiveBundle,
  readPublishedMap,
  reconcilePendingRecord,
  removeAllTrackedFollowedSkills,
  removeConfinedQuarantineDir,
  resolvedPersonalSourceId,
  resolveRemoteRecordForLiveDir,
  runSyncWithClient,
  shouldAutoPublishSkill,
  updatePublishedMapLocked,
  verifyThinClientPersonalAccess,
  withFollowStateLock,
  writeFollowState,
  type FollowState,
  type FollowSyncResult,
  type PersonalSourceInspectResult,
  type PublishOutcome,
  type ThinWhoamiView,
} from "./skill-follow-state.ts";

export {
  defaultFollowDir,
  FOLLOW_STATE_VERSION,
  followStateDir,
  followStatePath,
  publishedMapPath,
  quarantineRoot,
  readFollowState,
  readPublishedMap,
  resolvedPersonalSourceId,
  shouldAutoPublishSkill,
  writeFollowState,
  writePublishedMap,
  type FollowedSkillEntry,
  type FollowState,
  type FollowSyncResult,
  type PersonalSourceInspectResult,
  type PublishedSkillRecord,
  type PublishOutcome,
  type QuarantinedSkillEntry,
} from "./skill-follow-state.ts";

const FOLLOW_HARNESSES = ["claude-code", "codex"] as const;

interface LocalPersonalSourceRow {
  id: string;
  incarnation: string;
  archived: boolean;
  owner_only: boolean;
  policy: SharedSkillPolicy | null;
  epoch: string | null;
}

async function readLocalPersonalSourceRow(engine: BrainEngine, sourceId: string): Promise<LocalPersonalSourceRow | null> {
  const [row] = await engine.executeRaw<LocalPersonalSourceRow>(
    `SELECT s.id, s.incarnation, s.archived, COALESCE((s.config->>'owner_only')::boolean, false) AS owner_only, p.policy, p.epoch
       FROM sources s
       LEFT JOIN shared_skill_policies p ON p.source_id=s.id AND p.source_incarnation=s.incarnation
       WHERE s.id=$1 LIMIT 1`,
    [sourceId],
  );
  return row ?? null;
}

async function assertPersonalSourceEligible(
  client: SkillBrainClient,
  sourceId: string,
  opts: { engine?: BrainEngine; requireFollowPolicy?: boolean } = {},
): Promise<{ sourceIncarnation: string }> {
  if (sourceId === 'default') {
    throw opError(
      'skill_personal_source_unavailable',
      'Personal skill follow cannot target source "default".',
      'Use a dedicated owner-only personal skills source such as personal-skills.',
    );
  }
  if (client.mode === 'thin_client') {
    const verified = await verifyThinClientPersonalAccess(client, sourceId);
    if (!verified.ok) {
      throw opError(
        'skill_personal_source_unavailable',
        `Personal skills source "${sourceId}" is not eligible: ${verified.reason}`,
        verified.isShared
          ? 'Use gbrain skills share on a shared/team brain.'
          : `Enable owner-only personal skills source "${sourceId}" on the brain host and bind this credential to the owner.`,
      );
    }
    return { sourceIncarnation: verified.sourceIncarnation };
  }
  const resident = !opts.engine ? await persistenceResidentOwner(client.config) : null;
  if (resident) {
    const whoami = await client.call<ThinWhoamiView>('whoami', {});
    if (whoami?.shared !== false) {
      throw opError(
        'skill_personal_source_unavailable',
        whoami?.shared === true
          ? 'Personal skill follow is disabled on shared/team brains; nothing was changed.'
          : 'Resident brain did not confirm single-owner mode (shared !== false); refusing personal skill operation fail-closed.',
        'Use gbrain skills share on a shared/team brain.',
      );
    }
    const list = await client.call<SharedSkillList>('list_skills', { schema_version: 2, source_id: sourceId }, { source: sourceId });
    const st = list?.source_status;
    if (!st || st.source_id !== sourceId || !st.owner_only || !st.policy_enabled || (opts.requireFollowPolicy !== false && !st.allow_follow)) {
      throw opError(
        'skill_personal_source_unavailable',
        `Source "${sourceId}" is not an enabled owner-only personal skills source.`,
        `Run gbrain skills personal-source --enable --source ${sourceId} --yes first.`,
      );
    }
    return { sourceIncarnation: st.source_incarnation };
  }
  const engine = await client.localEngine();
  const sharing = await detectBrainSharing(engine);
  if (sharing.is_shared) {
    throw opError(
      'skill_personal_source_unavailable',
      'Personal skill follow is disabled on shared/team brains; nothing was changed.',
      `This brain is shared (${sharing.reasons.join('; ')}). Use gbrain skills share instead.`,
    );
  }
  const row = await readLocalPersonalSourceRow(engine, sourceId);
  if (!row || row.archived || !row.owner_only) {
    throw opError(
      'skill_personal_source_unavailable',
      `Source "${sourceId}" is not an active owner-only personal skills source.`,
      `Run gbrain skills personal-source --enable --source ${sourceId} --yes first.`,
    );
  }
  const pol = row.policy;
  if (!pol?.enabled || (opts.requireFollowPolicy !== false && !pol.allow_follow)) {
    throw opError(
      'skill_personal_source_unavailable',
      `Source "${sourceId}" does not have personal skill follow enabled.`,
      `Run gbrain skills personal-source --enable --source ${sourceId} --yes first.`,
    );
  }
  return { sourceIncarnation: row.incarnation };
}

export async function inspectPersonalSource(
  opts: OpenSkillBrainOptions & { source?: string } = {},
): Promise<PersonalSourceInspectResult> {
  const env = opts.env ?? process.env;
  const home = resolverHome(env);
  const localCfg = readSkillFollowConfig(home);
  const sourceId = resolvedPersonalSourceId(opts.source, env);
  const client = openSkillBrain(opts);
  try {
    if (client.mode === 'thin_client') {
      try {
        const verified = await verifyThinClientPersonalAccess(client, sourceId);
        if (!verified.ok) {
          return {
            source_id: sourceId,
            pack_id: PERSONAL_SKILLS_PACK_ID,
            mode: 'thin_client',
            available: false,
            reason: verified.reason,
            is_shared_brain: verified.isShared,
            shared_reasons: verified.isShared ? ['remote whoami reports shared brain'] : [],
            exists: false,
            owner_only: false,
            policy_enabled: false,
            allow_follow: false,
            skill_bundles_enabled: false,
            skills_count: 0,
            owner_member: verified.ownerMember,
            remote_access_ready: false,
            local_config: { enabled: localCfg.enabled === true, publish: localCfg.publish !== false, source: localCfg.source ?? null },
          };
        }
        return {
          source_id: sourceId,
          pack_id: PERSONAL_SKILLS_PACK_ID,
          mode: 'thin_client',
          available: true,
          is_shared_brain: false,
          shared_reasons: [],
          exists: true,
          owner_only: true,
          policy_enabled: true,
          allow_follow: true,
          skill_bundles_enabled: true,
          skills_count: verified.skillsCount,
          owner_member: verified.ownerMember,
          remote_access_ready: true,
          local_config: { enabled: localCfg.enabled === true, publish: localCfg.publish !== false, source: localCfg.source ?? null },
        };
      } catch (err) {
        return {
          source_id: sourceId,
          pack_id: PERSONAL_SKILLS_PACK_ID,
          mode: 'thin_client',
          available: false,
          reason: err instanceof Error ? err.message : String(err),
          is_shared_brain: false,
          shared_reasons: [],
          exists: false,
          owner_only: false,
          policy_enabled: false,
          allow_follow: false,
          skill_bundles_enabled: false,
          skills_count: 0,
          owner_member: null,
          remote_access_ready: false,
          local_config: { enabled: localCfg.enabled === true, publish: localCfg.publish !== false, source: localCfg.source ?? null },
        };
      }
    }

    const engine = await client.localEngine();
    const sharing = await detectBrainSharing(engine);
    const configuredOwner = await ownerMemberId(engine);
    const liveOwner = configuredOwner ? await engine.readLiveMember('member', configuredOwner) : null;
    const ownerMember = liveOwner?.id ?? null;
    const src = await readLocalPersonalSourceRow(engine, sourceId);
    const [pb] = await engine.executeRaw<{ skill_bundles_enabled: boolean }>(
      'SELECT skill_bundles_enabled FROM persistence_brain WHERE singleton=1',
    );
    let policyEnabled = false;
    let allowFollow = false;
    let skillsCount = 0;
    if (src && !src.archived) {
      policyEnabled = src.policy?.enabled === true;
      allowFollow = src.policy?.allow_follow === true;
      const [cnt] = await engine.executeRaw<{ n: number }>(
        'SELECT COUNT(*)::int AS n FROM shared_skill_heads WHERE source_id=$1 AND source_incarnation=$2::uuid AND NOT deleted',
        [sourceId, src.incarnation],
      );
      skillsCount = Number(cnt?.n ?? 0);
    }
    const available = !sharing.is_shared && !!src && !src.archived && src.owner_only && policyEnabled && allowFollow && pb?.skill_bundles_enabled === true;
    const remoteAccessReady = available && ownerMember !== null;
    return {
      source_id: sourceId,
      pack_id: PERSONAL_SKILLS_PACK_ID,
      mode: 'local_host',
      available,
      ...(sharing.is_shared ? { reason: 'Personal skill follow is off on shared/team brains; use gbrain skills share instead.' } : {}),
      is_shared_brain: sharing.is_shared,
      shared_reasons: sharing.reasons,
      exists: !!src && !src.archived,
      owner_only: src?.owner_only === true,
      policy_enabled: policyEnabled,
      allow_follow: allowFollow,
      skill_bundles_enabled: pb?.skill_bundles_enabled === true,
      skills_count: skillsCount,
      owner_member: ownerMember,
      remote_access_ready: remoteAccessReady,
      ...(!ownerMember ? { remote_access_note: 'No live owner member is bound on this host yet; local follow works, and remote thin clients require binding an owner member (gbrain access member add <id> && gbrain config set access.owner_member <id>).' } : {}),
      local_config: { enabled: localCfg.enabled === true, publish: localCfg.publish !== false, source: localCfg.source ?? null },
    };
  } finally {
    await client.close();
  }
}

export async function enablePersonalSource(
  opts: OpenSkillBrainOptions & { source?: string; rootPath?: string; yes?: boolean } = {},
) {
  const env = opts.env ?? process.env;
  const home = resolverHome(env);
  const sourceId = resolvedPersonalSourceId(opts.source, env);
  if (!opts.yes) {
    throw opError(
      'confirmation_required',
      `Enabling personal skill follow requires explicit owner approval (--yes). Nothing was changed.`,
      `Will create or enable the dedicated owner-only source "${sourceId}" (leaving the default memory source untouched), approve follow/publish policy for owner credentials only, and enable skills.follow on this machine.`,
      {
        fix: {
          argv: ['gbrain', 'skills', 'personal-source', '--enable', ...(opts.source ? ['--source', sourceId] : []), ...(opts.rootPath ? ['--path', opts.rootPath] : []), '--yes'],
          ask_user: true,
          consent: ['persistent_install'],
          actor: 'user',
          requires_exclusive: false,
          why: `Creates/enables owner-only personal skills source "${sourceId}" and turns on local skill follow.`,
          user_message: `Enable personal skill follow on source "${sourceId}" (owner-only; existing default memory source is untouched)?`,
        },
      },
    );
  }
  assertSkillConfigWriteAllowed(join(home, 'config.json'), env);

  const client = openSkillBrain(opts);
  try {
    if (client.mode === 'thin_client') {
      // Thin client verifies owner identity, non-shared brain, source grant, and list_skills before enabling local follow switches.
      let verified: Awaited<ReturnType<typeof verifyThinClientPersonalAccess>>;
      try {
        verified = await verifyThinClientPersonalAccess(client, sourceId);
      } catch (err) {
        throw opError(
          'skill_personal_source_unavailable',
          `Personal skills source "${sourceId}" is not available from this thin client (${err instanceof Error ? err.message : String(err)}).`,
          `Enable the personal source on the brain host first (gbrain skills personal-source --enable --source ${sourceId} --yes), then rerun on this machine.`,
        );
      }
      if (!verified.ok) {
        throw opError(
          'skill_personal_source_unavailable',
          `Personal skills source "${sourceId}" cannot be enabled on this thin client: ${verified.reason}`,
          verified.isShared
            ? 'Use gbrain skills share to propose skills on a shared/team brain.'
            : `Bind this machine's remote credential to the brain owner member with read access to "${sourceId}", then rerun.`,
        );
      }
      writeSkillFollowConfig(home, { enabled: true, publish: true, source: sourceId });
      return {
        enabled: true,
        mode: 'thin_client' as const,
        source_id: sourceId,
        pack_id: PERSONAL_SKILLS_PACK_ID,
        owner_member: verified.ownerMember,
        remote_access_ready: true,
        remote_access_note: undefined as string | undefined,
        default_untouched: true as const,
        config_updated: true,
      };
    }

    const engine = await client.localEngine();
    const sharing = await detectBrainSharing(engine);
    if (sharing.is_shared) {
      throw opError(
        'skill_personal_source_unavailable',
        'Personal skill follow is disabled on shared/team brains; nothing was changed.',
        `This brain is shared (${sharing.reasons.join('; ')}). Use gbrain skills share to propose team skills instead.`,
      );
    }
    const ctx = await client.localContext(sourceId);
    const provisioned = await provisionSkillSource(engine, ctx, {
      sourceId,
      name: sourceId === PERSONAL_SKILLS_SOURCE_DEFAULT ? 'Personal skills' : `Personal skills (${sourceId})`,
      ownerOnly: true,
      allowPolicyUpdate: true,
      enableRemotePublish: true,
      rootPath: opts.rootPath,
      env,
    });
    const configuredOwner = await ownerMemberId(engine);
    const liveOwner = configuredOwner ? await engine.readLiveMember('member', configuredOwner) : null;
    const ownerMember = liveOwner?.id ?? null;
    writeSkillFollowConfig(home, { enabled: true, publish: true, source: sourceId });
    return {
      enabled: true,
      mode: 'local_host' as const,
      ...provisioned,
      pack_id: PERSONAL_SKILLS_PACK_ID,
      owner_member: ownerMember,
      remote_access_ready: ownerMember !== null,
      ...(!ownerMember ? { remote_access_note: 'No live owner member is bound on this host yet; local follow works, and remote thin clients require binding an owner member (gbrain access member add <id> && gbrain config set access.owner_member <id>).' } : {}),
      config_updated: true,
    };
  } finally {
    await client.close();
  }
}

export async function disablePersonalSource(
  opts: OpenSkillBrainOptions & { source?: string; revokeSource?: boolean } = {},
) {
  const env = opts.env ?? process.env;
  const home = resolverHome(env);
  assertSkillConfigWriteAllowed(join(home, 'config.json'), env);
  const sourceId = resolvedPersonalSourceId(opts.source, env);
  const client = opts.revokeSource ? openSkillBrain(opts) : null;
  try {
    const src = client?.mode === 'local_host' ? await readLocalPersonalSourceRow(await client.localEngine(), sourceId) : null;
    if (src && !src.archived && !src.owner_only) {
      throw opError(
        'skill_personal_source_unavailable',
        `Source "${sourceId}" is not an owner-only personal skills source. Nothing was changed.`,
        'Choose a dedicated personal skills source or disable follow on this machine without revoking the host policy.',
      );
    }
    writeSkillFollowConfig(home, { enabled: false });
    let hostPolicyRevoked = false;
    if (client && src && !src.archived) {
      const ctx = await client.localContext(sourceId);
      await setSharedSkillPolicy(ctx, sourceId, { version: 1, enabled: false, allow_follow: false, classes: ['prose'], audiences: ['readers'], requirements: [] }, src.epoch ?? null);
      hostPolicyRevoked = true;
    }
    return { enabled: false, source_id: sourceId, host_policy_revoked: hostPolicyRevoked };
  } finally {
    await client?.close();
  }
}

async function assertSafeFollowDir(
  dir: string,
  env: NodeJS.ProcessEnv,
  client: SkillBrainClient,
  opts: OpenSkillBrainOptions,
): Promise<void> {
  const st = lstatSafe(dir);
  if (st && (st.isSymbolicLink() || !st.isDirectory())) {
    throw opError('local_conflict', `Follow directory ${dir} must be a real directory, not a symlink or file.`, 'Choose a dedicated local folder for followed skills (or omit --dir for the default).');
  }
  const canon = canonicalPath(dir);
  for (const hRoot of harnessUserSkillRoots(env)) {
    if (pathsOverlap(canon, hRoot)) {
      throw opError(
        'local_conflict',
        `Follow directory ${canon} overlaps harness user skills root ${hRoot}; followed skills must stay in a dedicated lower-precedence folder.`,
        'Omit --dir to use the default followed-skills folder, or pick a dedicated directory outside harness user-skill roots.',
      );
    }
  }
  const skillSourcesRoot = canonicalPath(join(resolverHome(env), 'skill-sources'));
  if (pathsOverlap(canon, skillSourcesRoot)) {
    throw opError(
      'local_conflict',
      `Follow directory ${canon} overlaps canonical skill-sources storage ${skillSourcesRoot}.`,
      'Omit --dir to use the default followed-skills folder.',
    );
  }
  if (client.mode === 'local_host') {
    const resident = !opts.engine ? await persistenceResidentOwner(client.config) : null;
    if (!resident) {
      const engine = await client.localEngine();
      const rows = await engine.executeRaw<{ local_path: string }>(
        'SELECT local_path FROM sources WHERE NOT archived AND local_path IS NOT NULL',
      );
      for (const row of rows) {
        if (!row.local_path) continue;
        const srcRoot = canonicalPath(row.local_path);
        if (pathsOverlap(canon, srcRoot)) {
          throw opError(
            'local_conflict',
            `Follow directory ${canon} overlaps managed brain checkout ${srcRoot}.`,
            'Choose a dedicated followed-skills directory outside any brain source checkout.',
          );
        }
      }
    }
  }
}

export async function enrollFollowDir(
  opts: OpenSkillBrainOptions & { dir?: string; source?: string; yes?: boolean } = {},
) {
  const env = opts.env ?? process.env;
  const home = resolverHome(env);
  const sourceId = resolvedPersonalSourceId(opts.source, env);
  const rawDir = resolve(opts.dir ?? defaultFollowDir(env));
  const dir = canonicalPath(rawDir);

  if (!opts.yes) {
    throw opError(
      'confirmation_required',
      'Enrolling a followed skills folder requires explicit approval (--yes). Nothing was changed.',
      `Will enroll this machine to follow source "${sourceId}" into ${dir} and append it after user harness folders in Claude Code and Codex resolver config.`,
      {
        fix: {
          argv: ['gbrain', 'skills', 'follow-dir', '--enroll', ...(opts.source ? ['--source', sourceId] : []), ...(opts.dir ? ['--dir', dir] : []), '--yes'],
          ask_user: true,
          consent: ['persistent_install'],
          actor: 'user',
          requires_exclusive: false,
          why: `Enrolls ${dir} to follow skills from source "${sourceId}".`,
          user_message: `Enroll ${dir} to follow skills from "${sourceId}" (lowest precedence behind local harness folders)?`,
        },
      },
    );
  }
  assertSkillConfigWriteAllowed(join(home, 'config.json'), env);

  const client = openSkillBrain(opts);
  try {
    await assertSafeFollowDir(rawDir, env, client, opts);
    await assertPersonalSourceEligible(client, sourceId, { engine: opts.engine, requireFollowPolicy: true });

    const existing = readFollowState(env);
    const changedTarget = Boolean(existing?.enrolled && (canonicalPath(existing.dir) !== dir || existing.source_id !== sourceId));
    if (changedTarget && existing) {
      if (existing.installation_id && existing.enrollment_epoch != null) {
        try {
          await client.call('leave_brain', {
            installation_id: existing.installation_id,
            enrollment_epoch: existing.enrollment_epoch,
          }, { source: existing.source_id });
        } catch (err) { rethrowCapabilityRefusal(err); /* silent-read-ok: best-effort leave of prior installation before re-enrolling */ }
      }
      withFollowStateLock(env, () => {
        removeAllTrackedFollowedSkills(existing, env);
        for (const q of Object.values(existing.quarantined)) removeConfinedQuarantineDir(env, q.quarantine_dir);
        if (canonicalPath(existing.dir) !== dir) {
          for (const h of FOLLOW_HARNESSES) setHarnessSkillDir(home, h, existing.dir, false);
        }
        writeFollowState({
          ...existing,
          enrolled: false,
          enrollment_generation: randomUUID(),
          installation_id: null,
          enrollment_epoch: null,
          last_view_cursor: null,
          skills: {},
          quarantined: {},
        }, env);
      });
    }

    const joined = await client.call<MembershipSnapshot>('join_brain', {
      adapter: 'claude-code',
      follow_policy: { approved: true, source_ids: [sourceId] },
    }, { source: sourceId });

    mkdirSync(dir, { recursive: true, mode: 0o755 });
    const finalDir = canonicalPath(dir);
    const generation = randomUUID();
    const state = withFollowStateLock(env, () => {
      const latest = readFollowState(env);
      const sameBinding = Boolean(latest && canonicalPath(latest.dir) === finalDir && latest.source_id === sourceId);
      const next: FollowState = {
        version: 1,
        enrolled: true,
        enrollment_generation: generation,
        dir: finalDir,
        source_id: sourceId,
        pack_id: PERSONAL_SKILLS_PACK_ID,
        brain_id: joined.brain_id,
        installation_id: joined.installation_id,
        enrollment_epoch: joined.enrollment_epoch,
        last_sync_at: null,
        last_view_cursor: joined.view_token,
        skills: sameBinding ? latest!.skills : {},
        quarantined: sameBinding ? latest!.quarantined : {},
      };
      writeFollowState(next, env);
      return next;
    });
    writeSkillFollowConfig(home, { enabled: true, source: sourceId });
    for (const h of FOLLOW_HARNESSES) setHarnessSkillDir(home, h, finalDir, true);

    const syncResult = await runSyncWithClient(client, state, env);
    return {
      ...syncResult,
      installation_id: joined.installation_id,
      enrollment_epoch: joined.enrollment_epoch,
      harnesses_updated: [...FOLLOW_HARNESSES],
    };
  } finally {
    await client.close();
  }
}

export async function syncFollowDir(
  opts: OpenSkillBrainOptions & { source?: string } = {},
): Promise<FollowSyncResult> {
  const env = opts.env ?? process.env;
  const state = readFollowState(env);
  if (!state || !state.enrolled) {
    throw opError(
      'skill_personal_source_unavailable',
      'This machine is not enrolled to follow a personal skills source.',
      'Run gbrain skills follow-dir --enroll --yes first.',
    );
  }
  if (opts.source && opts.source.trim() !== state.source_id) {
    throw opError(
      'invalid_params',
      `This machine is enrolled to follow source "${state.source_id}", not "${opts.source.trim()}".`,
      `Omit --source to sync "${state.source_id}", or re-enroll with gbrain skills follow-dir --enroll --source ${opts.source.trim()} --yes.`,
    );
  }
  const client = openSkillBrain(opts);
  try {
    return await runSyncWithClient(client, state, env);
  } finally {
    await client.close();
  }
}

export async function leaveFollowDir(
  opts: OpenSkillBrainOptions = {},
) {
  const env = opts.env ?? process.env;
  const home = resolverHome(env);
  assertSkillConfigWriteAllowed(join(home, 'config.json'), env);
  const state = readFollowState(env);
  if (!state) {
    writeSkillFollowConfig(home, { enabled: false });
    return { left: true, removed: [] as string[], remote_left: false };
  }
  let remoteLeft = false;
  if (state.installation_id && state.enrollment_epoch != null) {
    try {
      const client = openSkillBrain(opts);
      try {
        await client.call('leave_brain', {
          installation_id: state.installation_id,
          enrollment_epoch: state.enrollment_epoch,
        }, { source: state.source_id });
        remoteLeft = true;
      } finally {
        await client.close();
      }
    } catch (err) { rethrowCapabilityRefusal(err); /* silent-read-ok: best-effort remote leave so local follow cleanup still runs offline or after revocation */ }
  }
  let removed: string[] = [];
  let dirLeft = state.dir;
  let sourceLeft = state.source_id;
  withFollowStateLock(env, () => {
    const current = readFollowState(env) ?? state;
    dirLeft = current.dir;
    sourceLeft = current.source_id;
    removed = removeAllTrackedFollowedSkills(current, env);
    for (const h of FOLLOW_HARNESSES) setHarnessSkillDir(home, h, current.dir, false);
    for (const q of Object.values(current.quarantined)) removeConfinedQuarantineDir(env, q.quarantine_dir);
    current.enrolled = false;
    current.enrollment_generation = randomUUID();
    current.installation_id = null;
    current.enrollment_epoch = null;
    current.quarantined = {};
    writeFollowState(current, env);
  });
  writeSkillFollowConfig(home, { enabled: false });
  return { left: true, dir: dirLeft, source_id: sourceLeft, removed, remote_left: remoteLeft };
}

export async function publishSkillAfterActivate(
  name: string,
  liveDir: string,
  opts: OpenSkillBrainOptions & { noPublish?: boolean; source?: string; expectedRevision?: string | null } = {},
): Promise<PublishOutcome> {
  const env = opts.env ?? process.env;
  if (!shouldAutoPublishSkill(env, opts.noPublish)) return { attempted: false, published: false };
  const sourceId = resolvedPersonalSourceId(opts.source, env);
  const canonicalLiveDir = canonicalPath(liveDir);
  let client: SkillBrainClient | null = null;
  try {
    const { bundle, invHash } = readLiveBundle(canonicalLiveDir, name);
    client = openSkillBrain(opts);
    const eligible = await assertPersonalSourceEligible(client, sourceId, { engine: opts.engine, requireFollowPolicy: false });
    const { skills: allSkills, sourceStatus } = await listAllSkillsForSource(client, sourceId);
    const existing = allSkills.find(s => s.name === name && s.source_id === sourceId);
    const pubMapBefore = readPublishedMap(env);
    let priorRec = Object.hasOwn(pubMapBefore, name) ? pubMapBefore[name] : undefined;
    if (priorRec?.pending_request_id && priorRec.source_id === sourceId) {
      const reconciled = await reconcilePendingRecord(client, name, priorRec, env);
      priorRec = reconciled.rec;
      if (reconciled.status === 'in_flight') {
        return {
          attempted: true,
          published: false,
          source_id: sourceId,
          warning: `local skill activated, but previous publish request ${priorRec.pending_request_id} is still pending in ${sourceId}`,
        };
      }
    }
    const followState = readFollowState(env);
    const followed = followState && Object.hasOwn(followState.skills, name) ? followState.skills[name] : undefined;
    const isFollowedDir = Boolean(followState && canonicalLiveDir === canonicalPath(join(followState.dir, name)));

    // Strict local CAS base revision: never blindly overwrite an unseen newer remote revision.
    let expectedRevision: string | null;
    if (opts.expectedRevision !== undefined) {
      expectedRevision = opts.expectedRevision;
    } else if (isFollowedDir && followed && followed.source_id === sourceId) {
      expectedRevision = followed.revision;
    } else if (priorRec && priorRec.source_id === sourceId && priorRec.revision) {
      expectedRevision = priorRec.revision;
    } else {
      expectedRevision = null;
    }

    const sourceIncarnation = existing?.source_incarnation
      ?? sourceStatus?.source_incarnation
      ?? eligible.sourceIncarnation
      ?? (priorRec?.source_id === sourceId && priorRec.source_incarnation ? priorRec.source_incarnation : undefined)
      ?? (followed?.source_id === sourceId && followed.source_incarnation ? followed.source_incarnation : undefined);
    const packId = existing?.pack_id
      ?? (priorRec?.source_id === sourceId && priorRec.pack_id ? priorRec.pack_id : undefined)
      ?? (followed?.source_id === sourceId && followed.pack_id ? followed.pack_id : undefined)
      ?? PERSONAL_SKILLS_PACK_ID;

    let activeRequestId = randomUUID();
    const submitPut = (expRev: string | null, reqId: string) => client!.call<{ state?: string; revision?: string; source_incarnation?: string; request_id?: string }>('put_skill', {
      request_id: reqId,
      expected_revision: expRev,
      source_id: sourceId,
      ...(sourceIncarnation ? { source_incarnation: sourceIncarnation } : {}),
      pack_id: packId,
      name,
      description: bundle.description || `Personal skill ${name}`,
      triggers: bundle.triggers,
      files: bundle.files,
    }, { source: sourceId });

    let res: { state?: string; revision?: string; source_incarnation?: string; request_id?: string };
    try {
      res = await submitPut(expectedRevision, activeRequestId);
    } catch (firstErr) {
      if (firstErr instanceof OperationError && firstErr.code === 'write_pending') {
        const pendingId = firstErr.writeRequest?.request_id ?? activeRequestId;
        updatePublishedMapLocked(env, map => {
          const prev = Object.hasOwn(map, name) ? map[name] : undefined;
          map[name] = {
            name,
            source_id: sourceId,
            source_incarnation: sourceIncarnation ?? prev?.source_incarnation ?? '',
            pack_id: packId,
            revision: prev?.revision ?? expectedRevision ?? '',
            inventory_sha256: invHash,
            local_dir: canonicalLiveDir,
            published_at: new Date().toISOString(),
            pending_request_id: pendingId,
            history: prev?.history ?? [],
          };
        });
        return {
          attempted: true,
          published: false,
          source_id: sourceId,
          warning: `publish queued in ${sourceId} (request ${pendingId})`,
        };
      }
      const deletedRev = firstErr instanceof OperationError
        && firstErr.code === 'revision_conflict'
        && typeof firstErr.detail === 'string'
        && firstErr.detail.startsWith('deleted_revision:')
        ? firstErr.detail.slice('deleted_revision:'.length)
        : null;
      if (!existing && deletedRev && deletedRev !== expectedRevision) {
        activeRequestId = randomUUID();
        res = await submitPut(deletedRev, activeRequestId);
      } else {
        throw firstErr;
      }
    }

    const revision = res.revision;
    if (revision) {
      updatePublishedMapLocked(env, map => {
        const prevHist = Object.hasOwn(map, name) ? map[name]!.history : [];
        map[name] = {
          name,
          source_id: sourceId,
          source_incarnation: res.source_incarnation ?? sourceIncarnation ?? '',
          pack_id: packId,
          revision,
          inventory_sha256: invHash,
          local_dir: canonicalLiveDir,
          published_at: new Date().toISOString(),
          history: [...prevHist.slice(-19), { revision, inventory_sha256: invHash, at: new Date().toISOString() }],
        };
      });
      if (isFollowedDir && followState && Object.hasOwn(followState.skills, name)) {
        commitFollowStateIfGeneration(env, followState.enrollment_generation, current => {
          if (!Object.hasOwn(current.skills, name)) return;
          current.skills[name] = {
            ...current.skills[name]!,
            revision,
            inventory_sha256: invHash,
            synced_at: new Date().toISOString(),
            origin: 'local',
          };
        });
      }
      return {
        attempted: true,
        published: true,
        source_id: sourceId,
        revision,
        line: `published to ${sourceId} rev ${revision.slice(0, 8)}`,
      };
    }
    const pendingId = res.request_id ?? activeRequestId;
    updatePublishedMapLocked(env, map => {
      const prev = Object.hasOwn(map, name) ? map[name] : undefined;
      map[name] = {
        name,
        source_id: sourceId,
        source_incarnation: res.source_incarnation ?? sourceIncarnation ?? prev?.source_incarnation ?? '',
        pack_id: packId,
        revision: prev?.revision ?? expectedRevision ?? '',
        inventory_sha256: invHash,
        local_dir: canonicalLiveDir,
        published_at: new Date().toISOString(),
        pending_request_id: pendingId,
        history: prev?.history ?? [],
      };
    });
    return {
      attempted: true,
      published: false,
      source_id: sourceId,
      warning: `publish queued in ${sourceId} (state: ${res.state ?? 'pending'}, request ${pendingId})`,
    };
  } catch (err) {
    rethrowCapabilityRefusal(err);
    const code = err instanceof OperationError ? err.code : 'publish_failed';
    const msg = err instanceof Error ? err.message : String(err);
    return {
      attempted: true,
      published: false,
      source_id: sourceId,
      conflict: code === 'revision_conflict',
      warning: `local skill activated, but publish to ${sourceId} failed (${code}): ${msg}`,
    };
  } finally {
    await client?.close();
  }
}

export async function rollbackSkillAfterUndo(
  name: string,
  liveDir: string,
  opts: OpenSkillBrainOptions & { noPublish?: boolean } = {},
): Promise<PublishOutcome> {
  const env = opts.env ?? process.env;
  if (!shouldAutoPublishSkill(env, opts.noPublish)) return { attempted: false, published: false };
  const pubMap = readPublishedMap(env);
  const followState = readFollowState(env);
  const resolved = resolveRemoteRecordForLiveDir(name, liveDir, pubMap, followState);
  let rec = resolved.rec;
  const isFollowedDir = resolved.isFollowedDir;
  if (!rec) return { attempted: false, published: false };

  let client: SkillBrainClient | null = null;
  try {
    const canonicalLiveDir = canonicalPath(liveDir);
    const { bundle, invHash } = readLiveBundle(canonicalLiveDir, name);
    client = openSkillBrain(opts);
    await assertPersonalSourceEligible(client, rec.source_id, { engine: opts.engine, requireFollowPolicy: false });
    if (rec.pending_request_id) {
      const reconciled = await reconcilePendingRecord(client, name, rec, env);
      rec = reconciled.rec;
      if (reconciled.status === 'in_flight') {
        return { attempted: true, published: false, source_id: rec.source_id, warning: `local undo succeeded, but prior write request ${rec.pending_request_id} is still pending in ${rec.source_id}` };
      }
    }
    const reqId = randomUUID();
    const res = await client.call<{ revision?: string; source_incarnation?: string; request_id?: string }>('put_skill', {
      request_id: reqId,
      expected_revision: rec.revision,
      source_id: rec.source_id,
      ...(rec.source_incarnation ? { source_incarnation: rec.source_incarnation } : {}),
      pack_id: rec.pack_id,
      name,
      description: bundle.description || `Personal skill ${name}`,
      triggers: bundle.triggers,
      files: bundle.files,
    }, { source: rec.source_id });
    if (res.revision) {
      const finalRec = rec;
      updatePublishedMapLocked(env, map => {
        const { deleted: _deleted, pending_request_id: _p, ...restRec } = finalRec;
        map[name] = {
          ...restRec,
          local_dir: canonicalLiveDir,
          revision: res.revision!,
          source_incarnation: res.source_incarnation ?? finalRec.source_incarnation,
          inventory_sha256: invHash,
          published_at: new Date().toISOString(),
          history: [...finalRec.history.slice(-19), { revision: res.revision!, inventory_sha256: invHash, at: new Date().toISOString() }],
        };
      });
      if (isFollowedDir && followState && Object.hasOwn(followState.skills, name)) {
        commitFollowStateIfGeneration(env, followState.enrollment_generation, current => {
          if (!Object.hasOwn(current.skills, name)) return;
          current.skills[name] = {
            ...current.skills[name]!,
            revision: res.revision!,
            inventory_sha256: invHash,
            synced_at: new Date().toISOString(),
            origin: 'local',
          };
        });
      }
      return {
        attempted: true,
        published: true,
        source_id: rec.source_id,
        revision: res.revision,
        line: `rolled back in ${rec.source_id} rev ${res.revision.slice(0, 8)}`,
      };
    }
    const pendingId = res.request_id ?? reqId;
    const finalRec = rec;
    updatePublishedMapLocked(env, map => {
      map[name] = { ...finalRec, local_dir: canonicalLiveDir, pending_request_id: pendingId };
    });
    return { attempted: true, published: false, source_id: rec.source_id, warning: `rollback queued in ${rec.source_id} (request ${pendingId})` };
  } catch (err) {
    rethrowCapabilityRefusal(err);
    if (err instanceof OperationError && err.code === 'write_pending') {
      const pendingId = err.writeRequest?.request_id;
      if (pendingId && rec) {
        const finalRec = rec;
        updatePublishedMapLocked(env, map => {
          map[name] = { ...finalRec, pending_request_id: pendingId };
        });
      }
      return { attempted: true, published: false, source_id: rec.source_id, warning: `rollback queued in ${rec.source_id}${pendingId ? ` (request ${pendingId})` : ''}` };
    }
    const code = err instanceof OperationError ? err.code : 'rollback_failed';
    const msg = err instanceof Error ? err.message : String(err);
    const isConflict = code === 'revision_conflict';
    return {
      attempted: true,
      published: false,
      source_id: rec.source_id,
      conflict: isConflict,
      warning: isConflict
        ? `local undo succeeded, but ${rec.source_id}/${name} moved past rev ${rec.revision.slice(0, 8)} on another machine (revision_conflict). Run gbrain skills follow-dir --sync to inspect or re-activate to publish.`
        : `local undo succeeded, but rollback in ${rec.source_id} failed (${code}): ${msg}`,
    };
  } finally {
    await client?.close();
  }
}

/**
 * Revision-checked remote delete on `gbrain skills retire` when the skill was
 * published to the personal source.
 */
export async function deleteSkillAfterRetire(
  name: string,
  opts: OpenSkillBrainOptions & { noPublish?: boolean; liveDir?: string } = {},
): Promise<PublishOutcome> {
  const env = opts.env ?? process.env;
  if (!shouldAutoPublishSkill(env, opts.noPublish)) return { attempted: false, published: false };
  const pubMap = readPublishedMap(env);
  const followState = readFollowState(env);
  const resolved = resolveRemoteRecordForLiveDir(name, opts.liveDir, pubMap, followState);
  let rec = resolved.rec;
  const isFollowedDir = resolved.isFollowedDir;
  if (!rec) return { attempted: false, published: false };

  let client: SkillBrainClient | null = null;
  try {
    client = openSkillBrain(opts);
    await assertPersonalSourceEligible(client, rec.source_id, { engine: opts.engine, requireFollowPolicy: false });
    if (rec.pending_request_id) {
      const reconciled = await reconcilePendingRecord(client, name, rec, env);
      rec = reconciled.rec;
      if (reconciled.status === 'in_flight') {
        return { attempted: true, published: false, source_id: rec.source_id, warning: `local retire succeeded, but prior write request ${rec.pending_request_id} is still pending in ${rec.source_id}` };
      }
    }
    const reqId = randomUUID();
    const res = await client.call<{ revision?: string; source_incarnation?: string; request_id?: string }>('delete_skill', {
      request_id: reqId,
      expected_revision: rec.revision,
      source_id: rec.source_id,
      ...(rec.source_incarnation ? { source_incarnation: rec.source_incarnation } : {}),
      pack_id: rec.pack_id,
      name,
    }, { source: rec.source_id });
    if (res.revision) {
      const finalRec = rec;
      updatePublishedMapLocked(env, map => {
        const { pending_request_id: _p, ...restRec } = finalRec;
        map[name] = {
          ...restRec,
          deleted: true,
          revision: res.revision!,
          source_incarnation: res.source_incarnation ?? finalRec.source_incarnation,
          published_at: new Date().toISOString(),
          history: [...finalRec.history.slice(-19), { revision: res.revision!, inventory_sha256: 'deleted', at: new Date().toISOString() }],
        };
      });
      if (isFollowedDir && followState && Object.hasOwn(followState.skills, name)) {
        commitFollowStateIfGeneration(env, followState.enrollment_generation, current => {
          delete current.skills[name];
          delete current.quarantined[name];
        });
      }
      return {
        attempted: true,
        published: true,
        source_id: rec.source_id,
        revision: res.revision,
        line: `deleted from ${rec.source_id} rev ${res.revision.slice(0, 8)}`,
      };
    }
    const pendingId = res.request_id ?? reqId;
    const finalRec = rec;
    updatePublishedMapLocked(env, map => {
      map[name] = { ...finalRec, pending_request_id: pendingId };
    });
    return {
      attempted: true,
      published: false,
      source_id: rec.source_id,
      warning: `delete queued in ${rec.source_id} (request ${pendingId})`,
    };
  } catch (err) {
    rethrowCapabilityRefusal(err);
    if (err instanceof OperationError && err.code === 'write_pending') {
      const pendingId = err.writeRequest?.request_id;
      if (pendingId && rec) {
        const finalRec = rec;
        updatePublishedMapLocked(env, map => {
          map[name] = { ...finalRec, pending_request_id: pendingId };
        });
      }
      return { attempted: true, published: false, source_id: rec.source_id, warning: `delete queued in ${rec.source_id}${pendingId ? ` (request ${pendingId})` : ''}` };
    }
    const code = err instanceof OperationError ? err.code : 'delete_failed';
    const msg = err instanceof Error ? err.message : String(err);
    return {
      attempted: true,
      published: false,
      source_id: rec.source_id,
      conflict: code === 'revision_conflict',
      warning: `local retire succeeded, but deleting ${rec.source_id}/${name} failed (${code}): ${msg}`,
    };
  } finally {
    await client?.close();
  }
}
