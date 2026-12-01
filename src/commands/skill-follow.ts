/**
 * G2: Personal skill follow across machines and harnesses.
 *
 * - `gbrain skills personal-source [--enable | --disable] [--source <id>] [--path <dir>] [--yes] [--json]`
 * - `gbrain skills follow-dir [--enroll | --sync | --leave] [--dir <path>] [--source <id>] [--yes] [--json]`
 * - Non-blocking auto-publish on `activate`, revision-checked rollback on `undo` (uc8),
 *   and remote delete on `retire`, gated by file-plane `skills.follow.enabled` and
 *   `skills.follow.publish` (zero engine connect when disabled).
 * - Receiving machine re-validates every followed bundle (lint/size/secrets) before
 *   dot-staged swap, quarantines failures (d18), stamps `audience: owner` (d21),
 *   cleans up revoked/deleted skills fail-closed (d20), and emits a one-line notice
 *   with diff/undo commands for remote-origin revisions (d1).
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { atomicWriteTextFile } from '../core/bootstrap/atomic-write.ts';
import { flushFile } from '../core/fs-durable.ts';
import { qualifiedSkillId } from '../core/shared-skills/catalog.ts';
import { opError, OperationError } from '../core/ops/contract.ts';
import { rethrowCapabilityRefusal } from '../core/engine-capability-refusal.ts';
import { readSkillFollowConfig, setHarnessSkillDir, writeSkillFollowConfig } from '../core/setup/skill-resolver-config.ts';
import { ownerMemberId } from '../core/access/owner.ts';
import { setSharedSkillPolicy } from '../core/shared-skills/policy.ts';
import type { SharedSkillDetail, SharedSkillList, SharedSkillPolicy } from '../core/shared-skills/model.ts';
import type { MembershipSnapshot } from '../core/shared-skills/membership-types.ts';
import { skillInventory, versionHash, withModes } from '../core/skills/check.ts';
import { resolverHome } from '../core/skills/resolver/paths.ts';
import {
  buildPutSkillFiles,
  enforceOwnerAudienceFrontmatter,
  isSafeRelativeSkillPath,
  PERSONAL_SKILLS_PACK_ID,
  PERSONAL_SKILLS_SOURCE_DEFAULT,
  SKILL_SOURCE_ID_RE,
  validateFollowedBundle,
} from '../core/skills/sync-bundle.ts';
import { lockSkill, snapshotSkill } from '../core/skills/versions.ts';
import { recordSkillSave } from './skill-save-log.ts';
import {
  detectBrainSharing,
  openSkillBrain,
  provisionSkillSource,
  type OpenSkillBrainOptions,
  type SkillBrainClient,
} from './skill-brain-bridge.ts';

const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');

export const FOLLOW_STATE_VERSION = 1;
const FOLLOW_HARNESSES = ['claude-code', 'codex'] as const;

export interface FollowedSkillEntry {
  name: string;
  qualified_id: string;
  source_id: string;
  source_incarnation: string;
  pack_id: string;
  revision: string;
  inventory_sha256: string;
  synced_at: string;
  origin: 'local' | 'remote';
}

export interface QuarantinedSkillEntry {
  name: string;
  qualified_id: string;
  source_id: string;
  revision: string;
  quarantined_at: string;
  reasons: string[];
  secrets: Array<{ file: string; line: number; pattern: string }>;
  quarantine_dir: string;
}

export interface FollowState {
  version: 1;
  enrolled: boolean;
  dir: string;
  source_id: string;
  pack_id: string;
  brain_id: string | null;
  installation_id: string | null;
  enrollment_epoch: number | null;
  last_sync_at: string | null;
  last_view_cursor: string | null;
  revoked?: { at: string; code: string; message: string };
  skills: Record<string, FollowedSkillEntry>;
  quarantined: Record<string, QuarantinedSkillEntry>;
}

export interface PublishedSkillRecord {
  name: string;
  source_id: string;
  source_incarnation: string;
  pack_id: string;
  revision: string;
  inventory_sha256: string;
  local_dir: string;
  published_at: string;
  deleted?: boolean;
  history: Array<{ revision: string; inventory_sha256: string; at: string }>;
}

interface PublishedMapFile {
  version: 1;
  skills: Record<string, PublishedSkillRecord>;
}

export const defaultFollowDir = (env: NodeJS.ProcessEnv = process.env): string =>
  join(resolverHome(env), 'followed-skills');

export const followStateDir = (env: NodeJS.ProcessEnv = process.env): string =>
  join(resolverHome(env), 'skill-follow');

export const followStatePath = (env: NodeJS.ProcessEnv = process.env): string =>
  join(followStateDir(env), 'state.json');

export const publishedMapPath = (env: NodeJS.ProcessEnv = process.env): string =>
  join(followStateDir(env), 'published.json');

export const quarantineRoot = (env: NodeJS.ProcessEnv = process.env): string =>
  join(followStateDir(env), 'quarantine');

export function readFollowState(env: NodeJS.ProcessEnv = process.env): FollowState | null {
  const p = followStatePath(env);
  if (!existsSync(p)) return null;
  try {
    const parsed = JSON.parse(readFileSync(p, 'utf8')) as FollowState;
    if (!parsed || typeof parsed !== 'object' || parsed.version !== 1) return null;
    return {
      ...parsed,
      skills: parsed.skills && typeof parsed.skills === 'object' ? parsed.skills : {},
      quarantined: parsed.quarantined && typeof parsed.quarantined === 'object' ? parsed.quarantined : {},
    };
  } catch { // silent-read-ok: missing or unreadable local follow state resets to not-enrolled
    return null;
  }
}

export function writeFollowState(state: FollowState, env: NodeJS.ProcessEnv = process.env): void {
  const dir = followStateDir(env);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  atomicWriteTextFile(followStatePath(env), JSON.stringify(state, null, 2) + '\n', { freshMode: 0o600 });
}

export function readPublishedMap(env: NodeJS.ProcessEnv = process.env): Record<string, PublishedSkillRecord> {
  const p = publishedMapPath(env);
  if (!existsSync(p)) return {};
  try {
    const parsed = JSON.parse(readFileSync(p, 'utf8')) as PublishedMapFile;
    if (parsed?.version !== 1 || !parsed.skills || typeof parsed.skills !== 'object') return {};
    return parsed.skills;
  } catch { // silent-read-ok: missing or unreadable local published map resets to empty
    return {};
  }
}

export function writePublishedMap(skills: Record<string, PublishedSkillRecord>, env: NodeJS.ProcessEnv = process.env): void {
  const dir = followStateDir(env);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  atomicWriteTextFile(publishedMapPath(env), JSON.stringify({ version: 1, skills }, null, 2) + '\n', { freshMode: 0o600 });
}

/**
 * Pure file-plane check: returns true ONLY when skills.follow.enabled is true,
 * skills.follow.publish is not false, and the caller did not pass --no-publish.
 * Never touches an engine or network when disabled.
 */
export function shouldAutoPublishSkill(env: NodeJS.ProcessEnv = process.env, noPublish = false): boolean {
  if (noPublish) return false;
  const cfg = readSkillFollowConfig(resolverHome(env));
  return cfg.enabled === true && cfg.publish !== false;
}

export function resolvedPersonalSourceId(explicit?: string, env: NodeJS.ProcessEnv = process.env): string {
  const raw = explicit?.trim() || readSkillFollowConfig(resolverHome(env)).source || PERSONAL_SKILLS_SOURCE_DEFAULT;
  if (!SKILL_SOURCE_ID_RE.test(raw)) {
    throw opError('invalid_params', `Invalid source id "${raw}".`, 'Use lowercase letters, digits, dashes or underscores (1-64 characters).');
  }
  return raw;
}

export interface PersonalSourceInspectResult {
  source_id: string;
  pack_id: string;
  mode: 'thin_client' | 'local_host';
  available: boolean;
  reason?: string;
  is_shared_brain: boolean;
  shared_reasons: string[];
  exists: boolean;
  owner_only: boolean;
  policy_enabled: boolean;
  allow_follow: boolean;
  skill_bundles_enabled: boolean;
  skills_count: number;
  owner_member: string | null;
  remote_access_ready: boolean;
  remote_access_note?: string;
  local_config: { enabled: boolean; publish: boolean; source: string | null };
}

interface ThinWhoamiView {
  shared?: boolean | null;
  write_source?: string | null;
  read_sources?: unknown;
  access?: {
    member?: string | null;
    applied?: { relaxation?: string };
  };
}

async function verifyThinClientPersonalAccess(
  client: SkillBrainClient,
  sourceId: string,
): Promise<
  | { ok: true; ownerMember: string; skillsCount: number }
  | { ok: false; isShared: boolean; reason: string; ownerMember: string | null }
> {
  const whoami = await client.call<ThinWhoamiView>('whoami', {});
  if (whoami?.shared === true) {
    return {
      ok: false,
      isShared: true,
      ownerMember: typeof whoami.access?.member === 'string' ? whoami.access.member : null,
      reason: 'Personal skill follow is off on shared/team brains; use gbrain skills share instead.',
    };
  }
  const member = typeof whoami?.access?.member === 'string' && whoami.access.member.trim() ? whoami.access.member.trim() : null;
  const isOwner = whoami?.access?.applied?.relaxation === 'owner' && member !== null;
  if (!isOwner) {
    return {
      ok: false,
      isShared: false,
      ownerMember: member,
      reason: 'This remote credential is not bound to the brain owner member, so owner-only personal skills cannot be read or followed here.',
    };
  }
  const readSources = Array.isArray(whoami?.read_sources)
    ? whoami.read_sources.filter((s): s is string => typeof s === 'string')
    : [];
  const writeSource = typeof whoami?.write_source === 'string' ? whoami.write_source : null;
  if (readSources.length > 0 && !readSources.includes(sourceId) && writeSource !== sourceId) {
    return {
      ok: false,
      isShared: false,
      ownerMember: member,
      reason: `This remote credential is not granted access to source "${sourceId}".`,
    };
  }
  const list = await client.call<SharedSkillList>('list_skills', { schema_version: 2, source_id: sourceId });
  return { ok: true, ownerMember: member, skillsCount: Array.isArray(list?.skills) ? list.skills.length : 0 };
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
    const [src] = await engine.executeRaw<{ id: string; incarnation: string; archived: boolean; owner_only: boolean }>(
      "SELECT id, incarnation, archived, COALESCE((config->>'owner_only')::boolean, false) AS owner_only FROM sources WHERE id=$1",
      [sourceId],
    );
    const [pb] = await engine.executeRaw<{ skill_bundles_enabled: boolean }>(
      'SELECT skill_bundles_enabled FROM persistence_brain WHERE singleton=1',
    );
    let policyEnabled = false;
    let allowFollow = false;
    let skillsCount = 0;
    if (src && !src.archived) {
      const [pol] = await engine.executeRaw<{ policy: SharedSkillPolicy }>(
        'SELECT policy FROM shared_skill_policies WHERE source_id=$1 AND source_incarnation=$2::uuid',
        [sourceId, src.incarnation],
      );
      policyEnabled = pol?.policy?.enabled === true;
      allowFollow = pol?.policy?.allow_follow === true;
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
      name: 'Personal skills',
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
  const sourceId = resolvedPersonalSourceId(opts.source, env);
  writeSkillFollowConfig(home, { enabled: false });
  let hostPolicyRevoked = false;
  if (opts.revokeSource) {
    const client = openSkillBrain(opts);
    try {
      if (client.mode === 'local_host') {
        const engine = await client.localEngine();
        const [src] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation FROM sources WHERE id=$1 AND NOT archived', [sourceId]);
        if (src) {
          const [pol] = await engine.executeRaw<{ epoch: string }>(
            'SELECT epoch FROM shared_skill_policies WHERE source_id=$1 AND source_incarnation=$2::uuid',
            [sourceId, src.incarnation],
          );
          const ctx = await client.localContext(sourceId);
          await setSharedSkillPolicy(ctx, sourceId, { version: 1, enabled: false, allow_follow: false, classes: ['prose'], audiences: ['readers'], requirements: [] }, pol?.epoch ?? null);
          hostPolicyRevoked = true;
        }
      }
    } finally {
      await client.close();
    }
  }
  return { enabled: false, source_id: sourceId, host_policy_revoked: hostPolicyRevoked };
}

function dotStageSwap(parentDir: string, name: string, files: ReadonlyMap<string, Buffer>): void {
  mkdirSync(parentDir, { recursive: true, mode: 0o755 });
  const stage = join(parentDir, `.stage-${name}-${randomBytes(6).toString('hex')}`);
  const live = join(parentDir, name);
  const prev = join(parentDir, `.prev-${name}-${randomBytes(6).toString('hex')}`);
  try {
    mkdirSync(stage, { recursive: true, mode: 0o755 });
    for (const [rel, buf] of files) {
      const target = join(stage, rel);
      mkdirSync(dirname(target), { recursive: true, mode: 0o755 });
      writeFileSync(target, buf, { mode: 0o644 });
      flushFile(target);
    }
    const hadLive = existsSync(live);
    if (hadLive) renameSync(live, prev);
    try {
      renameSync(stage, live);
    } catch (e) {
      if (hadLive && existsSync(prev)) renameSync(prev, live);
      throw e;
    }
    if (hadLive && existsSync(prev)) rmSync(prev, { recursive: true, force: true });
  } catch (e) {
    rmSync(stage, { recursive: true, force: true });
    throw e;
  }
}

function safeQuarantineSegment(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'item';
  return cleaned === raw ? cleaned : `${cleaned}-${sha256(raw).slice(0, 8)}`;
}

function removeConfinedQuarantineDir(env: NodeJS.ProcessEnv, dirPath: string | undefined): void {
  if (!dirPath) return;
  const root = resolve(quarantineRoot(env));
  const target = resolve(dirPath);
  if (!target.startsWith(root + sep)) return;
  if (existsSync(target) && !lstatSync(target).isSymbolicLink()) {
    rmSync(target, { recursive: true, force: true });
  }
}

function writeQuarantine(
  env: NodeJS.ProcessEnv,
  name: string,
  revision: string,
  files: ReadonlyMap<string, Buffer>,
  reasons: string[],
  secrets: Array<{ file: string; line: number; pattern: string }>,
): string {
  const qRoot = resolve(quarantineRoot(env));
  mkdirSync(qRoot, { recursive: true, mode: 0o700 });
  const dir = resolve(join(qRoot, `${safeQuarantineSegment(name)}-${safeQuarantineSegment(revision.slice(0, 8))}`));
  if (!dir.startsWith(qRoot + sep)) {
    throw opError('local_conflict', 'Refused to write quarantine outside quarantine root.', 'Inspect the remote skill name and revision.');
  }
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const [rel, buf] of files) {
    if (!isSafeRelativeSkillPath(rel)) continue;
    const p = resolve(join(dir, rel));
    if (!p.startsWith(dir + sep)) continue;
    mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
    writeFileSync(p, buf, { mode: 0o600 });
  }
  atomicWriteTextFile(
    join(dir, 'quarantine.json'),
    JSON.stringify({ name, revision, quarantined_at: new Date().toISOString(), reasons, secrets }, null, 2) + '\n',
    { freshMode: 0o600 },
  );
  return dir;
}

function removeFollowedSkillDir(followDir: string, name: string): boolean {
  const target = join(followDir, name);
  if (!existsSync(target)) return false;
  const st = lstatSync(target);
  if (st.isSymbolicLink()) return false;
  rmSync(target, { recursive: true, force: true });
  return true;
}

function removeAllTrackedFollowedSkills(state: FollowState, env: NodeJS.ProcessEnv): string[] {
  const removed: string[] = [];
  for (const entry of Object.values(state.skills)) {
    if (removeFollowedSkillDir(state.dir, entry.name)) {
      removed.push(entry.name);
      try {
        recordSkillSave({
          saver: 'gbrain-follow',
          event: 'deleted',
          dir: join(state.dir, entry.name),
          extra: {
            skill: entry.name,
            target: { kind: 'brain_source', source_id: entry.source_id, pack_id: entry.pack_id },
            origin: { kind: 'followed', qualified_id: entry.qualified_id, revision: entry.revision },
          },
          env,
        });
      } catch { /* best-effort save log */ }
    }
  }
  state.skills = {};
  return removed;
}

export interface FollowSyncResult {
  enrolled: boolean;
  dir: string;
  source_id: string;
  brain_id: string | null;
  synced: Array<{ name: string; revision: string; origin: 'local' | 'remote'; inventory_sha256: string }>;
  unchanged: string[];
  removed: string[];
  quarantined: QuarantinedSkillEntry[];
  notices: string[];
  revoked?: { code: string; message: string; removed: string[] };
}

const MAX_REMOTE_FILES = 64;
const MAX_REMOTE_BYTES = 1024 * 1024;

type FetchBundleOutcome =
  | { kind: 'ok'; fileMap: Map<string, Buffer> }
  | { kind: 'reject'; reason: string; fileMap: Map<string, Buffer> }
  | { kind: 'transient_error'; message: string };

async function fetchFollowedSkillBundle(
  client: SkillBrainClient,
  sourceId: string,
  item: { name: string; revision: string },
  qid: string,
): Promise<FetchBundleOutcome> {
  let detail: SharedSkillDetail;
  try {
    detail = await client.call<SharedSkillDetail>('get_skill', {
      schema_version: 2,
      qualified_id: qid,
      revision: item.revision,
    }, { source: sourceId });
  } catch (err) {
    rethrowCapabilityRefusal(err);
    return { kind: 'transient_error', message: err instanceof Error ? err.message : String(err) };
  }

  const prefix = `skills/${item.name}/`;
  const fileMap = new Map<string, Buffer>();
  if (!detail || typeof detail !== 'object' || typeof detail.body !== 'string') {
    return { kind: 'reject', reason: 'malformed skill detail: body must be a string', fileMap };
  }
  if (!Array.isArray(detail.files) || detail.files.length === 0) {
    return { kind: 'reject', reason: 'empty skill bundle', fileMap };
  }
  if (detail.files.length > MAX_REMOTE_FILES) {
    return { kind: 'reject', reason: `bundle declares ${detail.files.length} files (limit ${MAX_REMOTE_FILES})`, fileMap };
  }
  let declaredBytes = 0;
  for (const f of detail.files) {
    if (!f || typeof f !== 'object' || typeof f.path !== 'string' || typeof f.sha256 !== 'string' || typeof f.size !== 'number' || !Number.isFinite(f.size) || f.size < 0) {
      return { kind: 'reject', reason: 'malformed skill file entry (path, sha256, or finite size missing)', fileMap };
    }
    if (!f.path.startsWith(prefix)) {
      return { kind: 'reject', reason: `file path "${f.path}" escapes skill prefix "${prefix}"`, fileMap };
    }
    const rel = f.path.slice(prefix.length);
    if (!isSafeRelativeSkillPath(rel)) {
      return { kind: 'reject', reason: `unsafe file path "${rel}"`, fileMap };
    }
    declaredBytes += f.size;
    if (declaredBytes > MAX_REMOTE_BYTES) {
      return { kind: 'reject', reason: `bundle declares ${declaredBytes} bytes (limit ${MAX_REMOTE_BYTES})`, fileMap };
    }
  }

  let fetchedBytes = 0;
  for (const f of detail.files) {
    const rel = f.path.slice(prefix.length);
    let buf: Buffer;
    if (rel === 'SKILL.md') {
      buf = Buffer.from(detail.body, 'utf8');
    } else {
      try {
        const asset = await client.call<{ content: unknown; sha256?: unknown }>('get_skill_asset', {
          qualified_id: qid,
          revision: item.revision,
          path: f.path,
        }, { source: sourceId });
        if (!asset || typeof asset.content !== 'string') {
          return { kind: 'reject', reason: `malformed asset payload for ${rel}`, fileMap };
        }
        buf = Buffer.from(asset.content, 'base64');
      } catch (err) {
        rethrowCapabilityRefusal(err);
        return { kind: 'transient_error', message: err instanceof Error ? err.message : String(err) };
      }
    }
    fetchedBytes += buf.length;
    if (fetchedBytes > MAX_REMOTE_BYTES) {
      return { kind: 'reject', reason: `bundle exceeds ${MAX_REMOTE_BYTES} bytes`, fileMap };
    }
    if (sha256(buf) !== f.sha256) {
      return { kind: 'reject', reason: `sha256 mismatch on ${rel} (expected ${f.sha256.slice(0, 12)})`, fileMap };
    }
    if (rel === 'SKILL.md') {
      // d21: guarantee audience: owner survives on materialized followed files.
      buf = Buffer.from(enforceOwnerAudienceFrontmatter(buf.toString('utf8')), 'utf8');
    }
    fileMap.set(rel, buf);
  }
  return { kind: 'ok', fileMap };
}

async function runSyncWithClient(
  client: SkillBrainClient,
  state: FollowState,
  env: NodeJS.ProcessEnv,
): Promise<FollowSyncResult> {
  const notices: string[] = [];
  const synced: FollowSyncResult['synced'] = [];
  const unchanged: string[] = [];
  const removed: string[] = [];
  const quarantinedNow: QuarantinedSkillEntry[] = [];

  if (!state.enrolled || !state.installation_id || state.enrollment_epoch == null) {
    throw opError(
      'skill_personal_source_unavailable',
      'This machine is not enrolled to follow a personal skills source.',
      'Run gbrain skills follow-dir --enroll --yes first.',
    );
  }

  let snapshot: MembershipSnapshot;
  try {
    snapshot = await client.call<MembershipSnapshot>('sync_brain_skills', {
      installation_id: state.installation_id,
      enrollment_epoch: state.enrollment_epoch,
    }, { source: state.source_id });
  } catch (err) {
    const code = err instanceof OperationError ? err.code : 'sync_failed';
    const msg = err instanceof Error ? err.message : String(err);
    // d20: fail-closed cleanup on revoked/stale/changed membership or permission denial.
    if (['permission_denied', 'membership_inactive', 'membership_not_found', 'source_changed'].includes(code)) {
      const cleaned = removeAllTrackedFollowedSkills(state, env);
      state.enrolled = false;
      state.revoked = { at: new Date().toISOString(), code, message: msg };
      writeFollowState(state, env);
      return {
        enrolled: false,
        dir: state.dir,
        source_id: state.source_id,
        brain_id: state.brain_id,
        synced: [],
        unchanged: [],
        removed: cleaned,
        quarantined: Object.values(state.quarantined),
        notices: [`Follow view revoked (${code}): removed ${cleaned.length} followed skill(s) fail-closed.`],
        revoked: { code, message: msg, removed: cleaned },
      };
    }
    throw err;
  }

  // d20: verify brain_id has not shifted underneath us.
  if (state.brain_id && snapshot.brain_id !== state.brain_id) {
    const cleaned = removeAllTrackedFollowedSkills(state, env);
    state.enrolled = false;
    state.revoked = { at: new Date().toISOString(), code: 'membership_inactive', message: 'Brain identity changed.' };
    writeFollowState(state, env);
    return {
      enrolled: false,
      dir: state.dir,
      source_id: state.source_id,
      brain_id: state.brain_id,
      synced: [],
      unchanged: [],
      removed: cleaned,
      quarantined: Object.values(state.quarantined),
      notices: [`Brain identity changed: removed ${cleaned.length} followed skill(s) fail-closed.`],
      revoked: { code: 'membership_inactive', message: 'Brain identity changed.', removed: cleaned },
    };
  }

  const accepted = (snapshot.skills ?? []).filter(s => s.source_id === state.source_id);
  const acceptedNames = new Set(accepted.map(s => s.name));
  const publishedMap = readPublishedMap(env);

  // d20: remove skills and stale quarantine entries no longer in the accepted view.
  let stateChanged = false;
  for (const existingName of Object.keys(state.skills)) {
    if (acceptedNames.has(existingName)) continue;
    const prev = state.skills[existingName]!;
    if (removeFollowedSkillDir(state.dir, existingName)) {
      removed.push(existingName);
      try {
        recordSkillSave({
          saver: 'gbrain-follow',
          event: 'deleted',
          dir: join(state.dir, existingName),
          extra: {
            skill: existingName,
            target: { kind: 'brain_source', source_id: prev.source_id, pack_id: prev.pack_id },
            origin: { kind: 'followed', qualified_id: prev.qualified_id, revision: prev.revision },
          },
          env,
        });
      } catch { /* best-effort */ }
    }
    removeConfinedQuarantineDir(env, state.quarantined[existingName]?.quarantine_dir);
    delete state.skills[existingName];
    delete state.quarantined[existingName];
    stateChanged = true;
  }
  for (const qName of Object.keys(state.quarantined)) {
    if (acceptedNames.has(qName)) continue;
    removeConfinedQuarantineDir(env, state.quarantined[qName]?.quarantine_dir);
    delete state.quarantined[qName];
    stateChanged = true;
  }
  if (stateChanged) writeFollowState(state, env);

  // Download, validate, enforce audience: owner, and dot-stage swap each changed skill.
  for (const item of accepted) {
    const qid = typeof item.qualified_id === 'string' ? item.qualified_id : qualifiedSkillId(item);
    const prior = state.skills[item.name];
    const liveDir = join(state.dir, item.name);
    if (prior && prior.revision === item.revision && existsSync(join(liveDir, 'SKILL.md'))) {
      unchanged.push(item.name);
      continue;
    }

    const fetched = await fetchFollowedSkillBundle(client, state.source_id, item, qid);
    if (fetched.kind === 'transient_error') {
      notices.push(`Skipped followed skill "${item.name}" rev ${item.revision.slice(0, 8)} due to fetch error: ${fetched.message}`);
      continue;
    }
    const fileMap = fetched.fileMap;

    // d18: receiving-machine lint, size, path and secret check before install.
    const validation = fetched.kind === 'reject'
      ? { ok: false as const, reasons: [fetched.reason], secrets: [] }
      : validateFollowedBundle(item.name, fileMap, { requireOwnerAudience: true });

    if (!validation.ok) {
      const qDir = writeQuarantine(env, item.name, item.revision, fileMap, validation.reasons, validation.secrets);
      const qEntry: QuarantinedSkillEntry = {
        name: item.name,
        qualified_id: qid,
        source_id: item.source_id,
        revision: item.revision,
        quarantined_at: new Date().toISOString(),
        reasons: validation.reasons,
        secrets: validation.secrets,
        quarantine_dir: qDir,
      };
      state.quarantined[item.name] = qEntry;
      writeFollowState(state, env);
      quarantinedNow.push(qEntry);
      notices.push(`Quarantined followed skill "${item.name}" rev ${item.revision.slice(0, 8)}: ${validation.reasons.join('; ')}.`);
      continue;
    }

    const pubRec = publishedMap[item.name];
    const isLocalOrigin = !!pubRec && (pubRec.revision === item.revision || pubRec.history.some(h => h.revision === item.revision));
    const origin: 'local' | 'remote' = isLocalOrigin ? 'local' : 'remote';

    // Snapshot previous version under skill lock so `gbrain skills undo` works on remote updates (d1).
    const held = lockSkill(item.name, env);
    try {
      const existed = existsSync(join(liveDir, 'SKILL.md'));
      const prevSha = existed ? sha256(readFileSync(join(liveDir, 'SKILL.md'))) : null;
      if (existed) {
        try {
          snapshotSkill(item.name, realpathSync(liveDir), 'activated', env);
        } catch { /* best-effort snapshot */ }
      }
      dotStageSwap(state.dir, item.name, fileMap);
      const canonicalLive = existsSync(liveDir) ? realpathSync(liveDir) : liveDir;
      try {
        snapshotSkill(item.name, canonicalLive, 'activated', env);
      } catch { /* best-effort snapshot */ }
      try {
        recordSkillSave({
          saver: 'gbrain-follow',
          event: 'saved',
          dir: canonicalLive,
          existed,
          extra: {
            skill: item.name,
            prev_skill_md_sha256: prevSha,
            target: { kind: 'brain_source', source_id: item.source_id, pack_id: item.pack_id },
            origin: { kind: origin === 'remote' ? 'remote' : 'followed', qualified_id: qid, revision: item.revision },
          },
          env,
        });
      } catch { /* best-effort */ }
    } finally {
      held.release();
    }

    removeConfinedQuarantineDir(env, state.quarantined[item.name]?.quarantine_dir);
    delete state.quarantined[item.name];
    state.skills[item.name] = {
      name: item.name,
      qualified_id: qid,
      source_id: item.source_id,
      source_incarnation: item.source_incarnation,
      pack_id: item.pack_id,
      revision: item.revision,
      inventory_sha256: validation.inventory_sha256,
      synced_at: new Date().toISOString(),
      origin,
    };
    writeFollowState(state, env);
    synced.push({ name: item.name, revision: item.revision, origin, inventory_sha256: validation.inventory_sha256 });
    if (origin === 'remote') {
      // d1: one-line notice for remote-origin revisions with diff/undo commands.
      notices.push(`Followed remote revision of "${item.name}" (${item.revision.slice(0, 8)}) from ${item.source_id}. Inspect: gbrain skills versions ${item.name} --skills-dir ${state.dir} | Revert: gbrain skills undo ${item.name} --skills-dir ${state.dir}`);
    }
  }

  state.last_sync_at = new Date().toISOString();
  state.last_view_cursor = snapshot.view_token;
  delete state.revoked;
  writeFollowState(state, env);

  return {
    enrolled: true,
    dir: state.dir,
    source_id: state.source_id,
    brain_id: state.brain_id,
    synced,
    unchanged,
    removed,
    quarantined: quarantinedNow,
    notices,
  };
}

export async function enrollFollowDir(
  opts: OpenSkillBrainOptions & { dir?: string; source?: string; yes?: boolean } = {},
) {
  const env = opts.env ?? process.env;
  const home = resolverHome(env);
  const sourceId = resolvedPersonalSourceId(opts.source, env);
  const dir = resolve(opts.dir ?? defaultFollowDir(env));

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

  const client = openSkillBrain(opts);
  try {
    const existing = readFollowState(env);
    const changedTarget = Boolean(existing?.enrolled && (resolve(existing.dir) !== resolve(dir) || existing.source_id !== sourceId));
    if (changedTarget && existing) {
      if (existing.installation_id && existing.enrollment_epoch != null) {
        try {
          await client.call('leave_brain', {
            installation_id: existing.installation_id,
            enrollment_epoch: existing.enrollment_epoch,
          }, { source: existing.source_id });
        } catch (err) { rethrowCapabilityRefusal(err); /* silent-read-ok: best-effort leave of prior installation before re-enrolling */ }
      }
      removeAllTrackedFollowedSkills(existing, env);
      for (const q of Object.values(existing.quarantined)) removeConfinedQuarantineDir(env, q.quarantine_dir);
      if (resolve(existing.dir) !== resolve(dir)) {
        for (const h of FOLLOW_HARNESSES) setHarnessSkillDir(home, h, existing.dir, false);
      }
      writeFollowState({
        ...existing,
        enrolled: false,
        installation_id: null,
        enrollment_epoch: null,
        last_view_cursor: null,
        skills: {},
        quarantined: {},
      }, env);
    }

    const joined = await client.call<MembershipSnapshot>('join_brain', {
      adapter: 'claude-code',
      follow_policy: { approved: true, source_ids: [sourceId] },
    }, { source: sourceId });

    mkdirSync(dir, { recursive: true, mode: 0o755 });
    const sameBinding = Boolean(existing && resolve(existing.dir) === resolve(dir) && existing.source_id === sourceId);
    const state: FollowState = {
      version: 1,
      enrolled: true,
      dir,
      source_id: sourceId,
      pack_id: PERSONAL_SKILLS_PACK_ID,
      brain_id: joined.brain_id,
      installation_id: joined.installation_id,
      enrollment_epoch: joined.enrollment_epoch,
      last_sync_at: null,
      last_view_cursor: joined.view_token,
      skills: sameBinding ? existing!.skills : {},
      quarantined: sameBinding ? existing!.quarantined : {},
    };
    writeFollowState(state, env);
    writeSkillFollowConfig(home, { enabled: true, source: sourceId });
    for (const h of FOLLOW_HARNESSES) setHarnessSkillDir(home, h, dir, true);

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
  const removed = removeAllTrackedFollowedSkills(state, env);
  for (const h of FOLLOW_HARNESSES) setHarnessSkillDir(home, h, state.dir, false);
  writeSkillFollowConfig(home, { enabled: false });
  for (const q of Object.values(state.quarantined)) removeConfinedQuarantineDir(env, q.quarantine_dir);
  state.enrolled = false;
  state.installation_id = null;
  state.enrollment_epoch = null;
  state.quarantined = {};
  writeFollowState(state, env);
  return { left: true, dir: state.dir, source_id: state.source_id, removed, remote_left: remoteLeft };
}

function readLiveBundle(liveDir: string, name: string) {
  const inv = skillInventory(liveDir, { live: true });
  const errs = inv.lint.filter(l => l.level === 'error');
  if (errs.length > 0) {
    throw opError('skill_check_failed', `Cannot package "${name}" for publish: ${errs.map(e => e.message).join('; ')}.`, 'Fix the skill folder and retry.');
  }
  const modes = new Map<string, number>();
  for (const f of inv.files) {
    try { modes.set(f.path, statSync(join(liveDir, f.path)).mode & 0o777); } catch { /* ignore */ }
  }
  const bundle = buildPutSkillFiles(name, inv.files, inv.contents, { modes, audience: ['readers'] });
  const invHash = versionHash(withModes(liveDir, inv.files));
  return { bundle, invHash };
}

export interface PublishOutcome {
  attempted: boolean;
  published: boolean;
  source_id?: string;
  revision?: string;
  conflict?: boolean;
  warning?: string;
  line?: string;
}

/**
 * Non-blocking publish after local `gbrain skills activate`.
 * Local activation has already succeeded; if publishing fails (offline, lock,
 * revision conflict), returns `published: false` with a warning instead of
 * failing the local activation.
 */
export async function publishSkillAfterActivate(
  name: string,
  liveDir: string,
  opts: OpenSkillBrainOptions & { noPublish?: boolean; source?: string } = {},
): Promise<PublishOutcome> {
  const env = opts.env ?? process.env;
  if (!shouldAutoPublishSkill(env, opts.noPublish)) return { attempted: false, published: false };
  const sourceId = resolvedPersonalSourceId(opts.source, env);
  let client: SkillBrainClient | null = null;
  try {
    const { bundle, invHash } = readLiveBundle(liveDir, name);
    client = openSkillBrain(opts);
    const catalog = await client.call<SharedSkillList>('list_skills', { schema_version: 2, source_id: sourceId }, { source: sourceId });
    const existing = catalog.skills.find(s => s.name === name && s.source_id === sourceId);
    const pubMapBefore = readPublishedMap(env);
    const priorRec = pubMapBefore[name];
    let expectedRevision: string | null = existing?.revision ?? null;
    let sourceIncarnation: string | undefined = existing?.source_incarnation;
    let packId = existing?.pack_id ?? PERSONAL_SKILLS_PACK_ID;
    // A previously deleted skill leaves a tombstone revision in shared_skill_heads that put_skill CAS-checks.
    if (!existing && priorRec?.deleted && priorRec.source_id === sourceId && priorRec.revision) {
      expectedRevision = priorRec.revision;
      if (priorRec.source_incarnation) sourceIncarnation = priorRec.source_incarnation;
      packId = priorRec.pack_id || packId;
    }
    const submitPut = (expRev: string | null) => client!.call<{ state?: string; revision?: string; source_incarnation?: string }>('put_skill', {
      request_id: randomUUID(),
      expected_revision: expRev,
      source_id: sourceId,
      ...(sourceIncarnation ? { source_incarnation: sourceIncarnation } : {}),
      pack_id: packId,
      name,
      description: bundle.description || `Personal skill ${name}`,
      triggers: bundle.triggers,
      files: bundle.files,
    }, { source: sourceId });
    let res: { state?: string; revision?: string; source_incarnation?: string };
    try {
      res = await submitPut(expectedRevision);
    } catch (firstErr) {
      const deletedRev = firstErr instanceof OperationError
        && firstErr.code === 'revision_conflict'
        && typeof firstErr.detail === 'string'
        && firstErr.detail.startsWith('deleted_revision:')
        ? firstErr.detail.slice('deleted_revision:'.length)
        : null;
      if (!existing && deletedRev && deletedRev !== expectedRevision) {
        res = await submitPut(deletedRev);
      } else {
        throw firstErr;
      }
    }

    const revision = res.revision;
    if (revision) {
      const pubMap = readPublishedMap(env);
      const prevHist = pubMap[name]?.history ?? [];
      pubMap[name] = {
        name,
        source_id: sourceId,
        source_incarnation: res.source_incarnation ?? existing?.source_incarnation ?? '',
        pack_id: packId,
        revision,
        inventory_sha256: invHash,
        local_dir: liveDir,
        published_at: new Date().toISOString(),
        history: [...prevHist.slice(-19), { revision, inventory_sha256: invHash, at: new Date().toISOString() }],
      };
      writePublishedMap(pubMap, env);
      return {
        attempted: true,
        published: true,
        source_id: sourceId,
        revision,
        line: `published to ${sourceId} rev ${revision.slice(0, 8)}`,
      };
    }
    return {
      attempted: true,
      published: false,
      source_id: sourceId,
      warning: `publish queued in ${sourceId} (state: ${res.state ?? 'pending'})`,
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

/**
 * uc8: Revision-checked rollback on `gbrain skills undo` when the skill was
 * previously published to the personal source. Refuses silently clobbering a
 * newer remote revision by passing the last locally-published `expected_revision`.
 */
function resolveRemoteRecordForLiveDir(
  name: string,
  liveDir: string | undefined,
  pubMap: Record<string, PublishedSkillRecord>,
  followState: FollowState | null,
): { rec?: PublishedSkillRecord; isFollowedDir: boolean } {
  const followed = followState?.skills[name];
  const isFollowedDir = Boolean(followState && liveDir && resolve(liveDir) === resolve(join(followState.dir, name)));
  if (isFollowedDir) {
    if (!followed) return { isFollowedDir: true };
    const existingPub = pubMap[name];
    return {
      isFollowedDir: true,
      rec: {
        name,
        source_id: followed.source_id,
        source_incarnation: followed.source_incarnation,
        pack_id: followed.pack_id,
        revision: followed.revision,
        inventory_sha256: followed.inventory_sha256,
        local_dir: liveDir!,
        published_at: followed.synced_at,
        history: existingPub?.history?.length
          ? existingPub.history
          : [{ revision: followed.revision, inventory_sha256: followed.inventory_sha256, at: followed.synced_at }],
      },
    };
  }
  const pub = pubMap[name];
  if (!pub) return { isFollowedDir: false };
  if (liveDir && pub.local_dir && resolve(pub.local_dir) !== resolve(liveDir)) {
    return { isFollowedDir: false };
  }
  return { rec: pub, isFollowedDir: false };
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
  const { rec, isFollowedDir } = resolveRemoteRecordForLiveDir(name, liveDir, pubMap, followState);
  if (!rec) return { attempted: false, published: false };

  let client: SkillBrainClient | null = null;
  try {
    const { bundle, invHash } = readLiveBundle(liveDir, name);
    client = openSkillBrain(opts);
    const res = await client.call<{ revision?: string; source_incarnation?: string }>('put_skill', {
      request_id: randomUUID(),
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
      const { deleted: _deleted, ...restRec } = rec;
      pubMap[name] = {
        ...restRec,
        revision: res.revision,
        source_incarnation: res.source_incarnation ?? rec.source_incarnation,
        inventory_sha256: invHash,
        published_at: new Date().toISOString(),
        history: [...rec.history.slice(-19), { revision: res.revision, inventory_sha256: invHash, at: new Date().toISOString() }],
      };
      writePublishedMap(pubMap, env);
      if (isFollowedDir && followState && followState.skills[name]) {
        followState.skills[name] = {
          ...followState.skills[name]!,
          revision: res.revision,
          inventory_sha256: invHash,
          synced_at: new Date().toISOString(),
          origin: 'local',
        };
        writeFollowState(followState, env);
      }
      return {
        attempted: true,
        published: true,
        source_id: rec.source_id,
        revision: res.revision,
        line: `rolled back in ${rec.source_id} rev ${res.revision.slice(0, 8)}`,
      };
    }
    return { attempted: true, published: false, source_id: rec.source_id, warning: `rollback queued in ${rec.source_id}` };
  } catch (err) {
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
  const { rec, isFollowedDir } = resolveRemoteRecordForLiveDir(name, opts.liveDir, pubMap, followState);
  if (!rec) return { attempted: false, published: false };

  let client: SkillBrainClient | null = null;
  try {
    client = openSkillBrain(opts);
    const res = await client.call<{ revision?: string; source_incarnation?: string }>('delete_skill', {
      request_id: randomUUID(),
      expected_revision: rec.revision,
      source_id: rec.source_id,
      ...(rec.source_incarnation ? { source_incarnation: rec.source_incarnation } : {}),
      pack_id: rec.pack_id,
      name,
    }, { source: rec.source_id });
    if (res.revision) {
      pubMap[name] = {
        ...rec,
        deleted: true,
        revision: res.revision,
        source_incarnation: res.source_incarnation ?? rec.source_incarnation,
        published_at: new Date().toISOString(),
        history: [...rec.history.slice(-19), { revision: res.revision, inventory_sha256: 'deleted', at: new Date().toISOString() }],
      };
    } else {
      delete pubMap[name];
    }
    writePublishedMap(pubMap, env);
    if (isFollowedDir && followState && followState.skills[name]) {
      delete followState.skills[name];
      delete followState.quarantined[name];
      writeFollowState(followState, env);
    }
    return {
      attempted: true,
      published: true,
      source_id: rec.source_id,
      revision: res.revision,
      line: `deleted from ${rec.source_id}${res.revision ? ' rev ' + res.revision.slice(0, 8) : ''}`,
    };
  } catch (err) {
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
