/**
 * File-plane state, locking, quarantine, dot-stage swap, and sync/reconcile
 * helpers for personal skill follow (G2). Pure client/filesystem module with
 * zero direct SQL; re-exported by skill-follow.ts.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, type Stats } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { atomicWriteTextFile } from "../core/bootstrap/atomic-write.ts";
import { flushFile } from "../core/fs-durable.ts";
import { RemoteMcpError } from "../core/remote-mcp-error.ts";
import { acquireNativeLockSync } from "../core/persistence/native-lock.ts";
import { qualifiedSkillId } from "../core/shared-skills/catalog.ts";
import { opError, OperationError } from "../core/ops/contract.ts";
import { rethrowCapabilityRefusal } from "../core/engine-capability-refusal.ts";
import { readSkillFollowConfig } from "../core/setup/skill-resolver-config.ts";
import type { SharedSkillDetail, SharedSkillList, SharedSkillSourceStatus, SharedSkillSummary } from "../core/shared-skills/model.ts";
import type { MembershipSnapshot } from "../core/shared-skills/membership-types.ts";
import { skillInventory, versionHash, withModes } from "../core/skills/check.ts";
import { resolverHome } from "../core/skills/resolver/paths.ts";
import {
  buildPutSkillFiles,
  enforceOwnerAudienceFrontmatter,
  isSafeRelativeSkillPath,
  PERSONAL_SKILLS_SOURCE_DEFAULT,
  SKILL_NAME_RE,
  SKILL_SOURCE_ID_RE,
  validateFollowedBundle,
} from "../core/skills/sync-bundle.ts";
import { lockSkill, snapshotSkill } from "../core/skills/versions.ts";
import { recordSkillSave } from "./skill-save-log.ts";
import type { SkillBrainClient } from "./skill-brain-bridge.ts";


const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');

export const FOLLOW_STATE_VERSION = 1;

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
  enrollment_generation?: string;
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
  pending_request_id?: string;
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

export function lstatSafe(p: string): Stats | null {
  try { return lstatSync(p); } catch { return null; }
}

/** Canonicalize an existing or not-yet-created path via realpathSync on its nearest existing ancestor. */
export function canonicalPath(p: string): string {
  const abs = resolve(p);
  if (existsSync(abs)) {
    try { return realpathSync(abs); } catch { return abs; }
  }
  let cur = abs;
  const tail: string[] = [];
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) return abs;
    tail.unshift(relative(parent, cur));
    cur = parent;
  }
  try {
    return tail.length ? join(realpathSync(cur), ...tail) : realpathSync(cur);
  } catch {
    return abs;
  }
}

export function withFollowStateLock<T>(env: NodeJS.ProcessEnv, fn: () => T): T {
  const dir = followStateDir(env);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lock = acquireNativeLockSync(followStatePath(env) + '.lock', { timeoutMs: 5000 });
  if (!lock) {
    throw opError('local_conflict', 'Another skill follow operation holds the follow state lock.', 'Retry after the concurrent follow operation completes.');
  }
  try { return fn(); } finally { lock.release(); }
}

export function commitFollowStateIfGeneration(
  env: NodeJS.ProcessEnv,
  expectedGen: string | undefined,
  mutate: (current: FollowState) => void,
): boolean {
  return withFollowStateLock(env, () => {
    const current = readFollowState(env);
    if (!current || !current.enrolled) return false;
    if (expectedGen !== undefined && current.enrollment_generation !== expectedGen) return false;
    mutate(current);
    writeFollowState(current, env);
    return true;
  });
}

export function updatePublishedMapLocked<T>(
  env: NodeJS.ProcessEnv,
  mutate: (map: Record<string, PublishedSkillRecord>) => T,
): T {
  const dir = followStateDir(env);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lock = acquireNativeLockSync(publishedMapPath(env) + '.lock', { timeoutMs: 5000 });
  if (!lock) {
    throw opError('local_conflict', 'Another skill publish operation holds the published-map lock.', 'Retry after the concurrent publish completes.');
  }
  try {
    const map = readPublishedMap(env);
    const result = mutate(map);
    writePublishedMap(map, env);
    return result;
  } finally {
    lock.release();
  }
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
  if (raw === 'default') {
    throw opError(
      'skill_personal_source_unavailable',
      'Personal skill follow requires a dedicated skills source so the default memory source stays untouched.',
      'Omit --source or choose a dedicated personal skills source id such as personal-skills.',
    );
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

export interface ThinWhoamiView {
  shared?: boolean | null;
  write_source?: string | null;
  read_sources?: unknown;
  access?: {
    member?: string | null;
    applied?: { relaxation?: string };
  };
}

const MAX_SKILL_CATALOG_PAGES = 50;

export async function listAllSkillsForSource(
  client: SkillBrainClient,
  sourceId: string,
): Promise<{ skills: SharedSkillSummary[]; sourceStatus: SharedSkillSourceStatus | null }> {
  const skills: SharedSkillSummary[] = [];
  let cursor: string | undefined;
  let sourceStatus: SharedSkillSourceStatus | null = null;
  for (let page = 0; page < MAX_SKILL_CATALOG_PAGES; page++) {
    const res = await client.call<SharedSkillList>('list_skills', {
      schema_version: 2,
      source_id: sourceId,
      ...(cursor ? { cursor } : {}),
    }, { source: sourceId });
    if (page === 0) {
      sourceStatus = res?.source_status && typeof res.source_status === 'object' ? res.source_status : null;
    }
    if (Array.isArray(res?.skills)) skills.push(...res.skills);
    if (!res?.next_cursor) return { skills, sourceStatus };
    cursor = res.next_cursor;
  }
  throw opError('catalog_unavailable', `list_skills for source "${sourceId}" exceeded ${MAX_SKILL_CATALOG_PAGES} pages.`, 'Inspect the source skill count or retry.');
}

export async function verifyThinClientPersonalAccess(
  client: SkillBrainClient,
  sourceId: string,
): Promise<
  | { ok: true; ownerMember: string; skillsCount: number; sourceIncarnation: string }
  | { ok: false; isShared: boolean; reason: string; ownerMember: string | null }
> {
  const whoami = await client.call<ThinWhoamiView>('whoami', {});
  const member = typeof whoami?.access?.member === 'string' && whoami.access.member.trim() ? whoami.access.member.trim() : null;
  if (whoami?.shared === true) {
    return {
      ok: false,
      isShared: true,
      ownerMember: member,
      reason: 'Personal skill follow is off on shared/team brains; use gbrain skills share instead.',
    };
  }
  if (whoami?.shared !== false) {
    return {
      ok: false,
      isShared: false,
      ownerMember: member,
      reason: 'Remote whoami did not confirm this brain is single-owner (shared !== false); refusing personal skill follow fail-closed.',
    };
  }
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
  const list = await client.call<SharedSkillList>('list_skills', { schema_version: 2, source_id: sourceId }, { source: sourceId });
  const st = list?.source_status;
  if (!st || st.source_id !== sourceId || typeof st.source_incarnation !== 'string' || !st.source_incarnation) {
    return {
      ok: false,
      isShared: false,
      ownerMember: member,
      reason: `Personal skills source "${sourceId}" is missing, archived, or inaccessible on the remote brain.`,
    };
  }
  if (st.owner_only !== true) {
    return {
      ok: false,
      isShared: false,
      ownerMember: member,
      reason: `Source "${sourceId}" is not marked owner_only; personal skill follow only targets owner-only sources.`,
    };
  }
  if (st.policy_enabled !== true || st.allow_follow !== true) {
    return {
      ok: false,
      isShared: false,
      ownerMember: member,
      reason: `Source "${sourceId}" does not have personal skill follow policy enabled.`,
    };
  }
  return {
    ok: true,
    ownerMember: member,
    skillsCount: Array.isArray(list?.skills) ? list.skills.length : 0,
    sourceIncarnation: st.source_incarnation,
  };
}

function dotStageSwap(
  parentDir: string,
  name: string,
  files: ReadonlyMap<string, Buffer>,
  scriptPaths?: ReadonlySet<string>,
): void {
  if (!SKILL_NAME_RE.test(name)) {
    throw opError('invalid_params', `Invalid followed skill name "${name}".`, 'Skill names must match lowercase slug format.');
  }
  const parentStat = lstatSafe(parentDir);
  if (parentStat && (parentStat.isSymbolicLink() || !parentStat.isDirectory())) {
    throw opError('local_conflict', `Follow directory ${parentDir} must be a real directory, not a symlink.`, 'Point follow-dir at a real local folder.');
  }
  mkdirSync(parentDir, { recursive: true, mode: 0o755 });
  const realParent = canonicalPath(parentDir);
  const stage = join(realParent, `.stage-${name}-${randomBytes(6).toString('hex')}`);
  const live = join(realParent, name);
  const prev = join(realParent, `.prev-${name}-${randomBytes(6).toString('hex')}`);
  const liveStat = lstatSafe(live);
  if (liveStat && liveStat.isSymbolicLink()) {
    throw opError('local_conflict', `Refused to overwrite symlink at ${live}.`, 'Remove the symlink manually before syncing.');
  }
  try {
    mkdirSync(stage, { recursive: true, mode: 0o755 });
    for (const [rel, buf] of files) {
      const target = join(stage, rel);
      mkdirSync(dirname(target), { recursive: true, mode: 0o755 });
      const mode = scriptPaths?.has(rel) ? 0o755 : 0o644;
      writeFileSync(target, buf, { mode });
      flushFile(target);
    }
    const hadLive = liveStat !== null;
    if (hadLive) renameSync(live, prev);
    try {
      renameSync(stage, live);
    } catch (e) {
      if (hadLive && lstatSafe(prev) !== null) renameSync(prev, live);
      throw e;
    }
    if (hadLive && lstatSafe(prev) !== null) rmSync(prev, { recursive: true, force: true });
  } catch (e) {
    rmSync(stage, { recursive: true, force: true });
    throw e;
  }
}

function safeQuarantineSegment(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'item';
  return cleaned === raw ? cleaned : `${cleaned}-${sha256(raw).slice(0, 8)}`;
}

export function removeConfinedQuarantineDir(env: NodeJS.ProcessEnv, dirPath: string | undefined): void {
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
  if (!SKILL_NAME_RE.test(name)) return false;
  const root = canonicalPath(followDir);
  const target = resolve(root, name);
  if (!target.startsWith(root + sep) || dirname(target) !== root) return false;
  const st = lstatSafe(target);
  if (!st || st.isSymbolicLink()) return false;
  rmSync(target, { recursive: true, force: true });
  return true;
}

export function removeAllTrackedFollowedSkills(state: FollowState, env: NodeJS.ProcessEnv): string[] {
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
  | { kind: 'ok'; fileMap: Map<string, Buffer>; scriptPaths: Set<string> }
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
  const scriptPaths = new Set<string>();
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
    if (f.file_class === 'script') scriptPaths.add(rel);
    fileMap.set(rel, buf);
  }
  return { kind: 'ok', fileMap, scriptPaths };
}

export async function runSyncWithClient(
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

  const expectedGen = state.enrollment_generation;
  const revokeFailClosed = (code: string, msg: string, notice: string): FollowSyncResult => {
    let cleaned: string[] = [];
    let remainingQuarantined: QuarantinedSkillEntry[] = [];
    withFollowStateLock(env, () => {
      const current = readFollowState(env);
      if (current && (!expectedGen || current.enrollment_generation === expectedGen)) {
        cleaned = removeAllTrackedFollowedSkills(current, env);
        current.enrolled = false;
        current.revoked = { at: new Date().toISOString(), code, message: msg };
        writeFollowState(current, env);
        remainingQuarantined = Object.values(current.quarantined);
      } else {
        cleaned = removeAllTrackedFollowedSkills(state, env);
        remainingQuarantined = Object.values(state.quarantined);
      }
    });
    return {
      enrolled: false,
      dir: state.dir,
      source_id: state.source_id,
      brain_id: state.brain_id,
      synced: [],
      unchanged: [],
      removed: cleaned,
      quarantined: remainingQuarantined,
      notices: [notice.replace('{n}', String(cleaned.length))],
      revoked: { code, message: msg, removed: cleaned },
    };
  };

  let snapshot: MembershipSnapshot;
  try {
    snapshot = await client.call<MembershipSnapshot>('sync_brain_skills', {
      installation_id: state.installation_id,
      enrollment_epoch: state.enrollment_epoch,
    }, { source: state.source_id });
  } catch (err) {
    const isRemoteAuthRevoke = err instanceof RemoteMcpError
      && (err.reason === 'auth' || err.reason === 'auth_after_refresh' || err.detail?.status === 401 || err.detail?.status === 403);
    const code = err instanceof OperationError
      ? err.code
      : (isRemoteAuthRevoke ? 'permission_denied' : 'sync_failed');
    const msg = err instanceof Error ? err.message : String(err);
    // d20: fail-closed cleanup on revoked/stale/changed membership, permission denial, or remote MCP auth/forbidden rejection.
    if (isRemoteAuthRevoke || ['permission_denied', 'membership_inactive', 'membership_not_found', 'source_changed'].includes(code)) {
      return revokeFailClosed(code, msg, `Follow view revoked (${code}): removed {n} followed skill(s) fail-closed.`);
    }
    throw err;
  }

  // Validate complete authoritative snapshot before removing or mutating any local followed skill.
  if (!snapshot || typeof snapshot !== 'object' || snapshot.complete !== true || !Array.isArray(snapshot.skills)) {
    throw opError(
      'catalog_unavailable',
      'sync_brain_skills returned an incomplete or malformed snapshot; preserving local followed skills.',
      'Retry gbrain skills follow-dir --sync once the brain catalog is reachable.',
    );
  }

  // d20: verify brain_id has not shifted underneath us.
  if (state.brain_id && snapshot.brain_id !== state.brain_id) {
    return revokeFailClosed('membership_inactive', 'Brain identity changed.', 'Brain identity changed: removed {n} followed skill(s) fail-closed.');
  }

  const accepted = snapshot.skills.filter(s => s && typeof s.name === 'string' && s.source_id === state.source_id);
  const acceptedNames = new Set(accepted.map(s => s.name));
  const publishedMap = readPublishedMap(env);

  // d20: remove skills and stale quarantine entries no longer in the accepted view (under follow state lock & generation check).
  const stillActive = commitFollowStateIfGeneration(env, expectedGen, current => {
    for (const existingName of Object.keys(current.skills)) {
      if (acceptedNames.has(existingName)) continue;
      const prev = current.skills[existingName]!;
      if (removeFollowedSkillDir(current.dir, existingName)) {
        removed.push(existingName);
        try {
          recordSkillSave({
            saver: 'gbrain-follow',
            event: 'deleted',
            dir: join(current.dir, existingName),
            extra: {
              skill: existingName,
              target: { kind: 'brain_source', source_id: prev.source_id, pack_id: prev.pack_id },
              origin: { kind: 'followed', qualified_id: prev.qualified_id, revision: prev.revision },
            },
            env,
          });
        } catch { /* best-effort */ }
      }
      if (Object.hasOwn(current.quarantined, existingName)) {
        removeConfinedQuarantineDir(env, current.quarantined[existingName]?.quarantine_dir);
        delete current.quarantined[existingName];
      }
      delete current.skills[existingName];
      delete state.skills[existingName];
      delete state.quarantined[existingName];
    }
    for (const qName of Object.keys(current.quarantined)) {
      if (acceptedNames.has(qName)) continue;
      removeConfinedQuarantineDir(env, current.quarantined[qName]?.quarantine_dir);
      delete current.quarantined[qName];
      delete state.quarantined[qName];
    }
  });
  if (!stillActive) {
    return {
      enrolled: false,
      dir: state.dir,
      source_id: state.source_id,
      brain_id: state.brain_id,
      synced: [],
      unchanged: [],
      removed,
      quarantined: [],
      notices: ['Follow enrollment changed concurrently during sync; aborted without overwriting newer state.'],
    };
  }

  // Download, validate, enforce audience: owner, and dot-stage swap each changed skill.
  for (const item of accepted) {
    const qid = typeof item.qualified_id === 'string' ? item.qualified_id : qualifiedSkillId(item);
    const hasPrior = Object.hasOwn(state.skills, item.name);
    const prior = hasPrior ? state.skills[item.name] : undefined;
    if (!SKILL_NAME_RE.test(item.name)) {
      const qDir = writeQuarantine(env, item.name, item.revision, new Map(), [`invalid skill name "${item.name}"`], []);
      const qEntry: QuarantinedSkillEntry = {
        name: item.name,
        qualified_id: qid,
        source_id: item.source_id,
        revision: item.revision,
        quarantined_at: new Date().toISOString(),
        reasons: [`invalid skill name "${item.name}"`],
        secrets: [],
        quarantine_dir: qDir,
      };
      state.quarantined[item.name] = qEntry;
      commitFollowStateIfGeneration(env, expectedGen, current => { current.quarantined[item.name] = qEntry; });
      quarantinedNow.push(qEntry);
      notices.push(`Quarantined followed skill "${item.name}" rev ${item.revision.slice(0, 8)}: invalid skill name.`);
      continue;
    }

    const liveDir = join(state.dir, item.name);
    if (prior && prior.revision === item.revision && existsSync(join(liveDir, 'SKILL.md'))) {
      unchanged.push(item.name);
      continue;
    }
    // Never clobber a pre-existing untracked file/directory/symlink in the follow folder on first sync.
    if (!hasPrior && lstatSafe(liveDir) !== null) {
      notices.push(`Skipped followed skill "${item.name}": pre-existing untracked entry at ${liveDir} will not be overwritten.`);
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
      commitFollowStateIfGeneration(env, expectedGen, current => { current.quarantined[item.name] = qEntry; });
      quarantinedNow.push(qEntry);
      notices.push(`Quarantined followed skill "${item.name}" rev ${item.revision.slice(0, 8)}: ${validation.reasons.join('; ')}.`);
      continue;
    }

    const pubRec = Object.hasOwn(publishedMap, item.name) ? publishedMap[item.name] : undefined;
    const isLocalOrigin = !!pubRec && (pubRec.revision === item.revision || pubRec.history.some(h => h.revision === item.revision));
    const origin: 'local' | 'remote' = isLocalOrigin ? 'local' : 'remote';

    // Isolate per-skill filesystem/lock failures so one broken skill never aborts syncing the rest.
    try {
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
        dotStageSwap(state.dir, item.name, fileMap, fetched.kind === 'ok' ? fetched.scriptPaths : undefined);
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
    } catch (swapErr) {
      notices.push(`Skipped followed skill "${item.name}" rev ${item.revision.slice(0, 8)}: ${swapErr instanceof Error ? swapErr.message : String(swapErr)}`);
      continue;
    }

    if (Object.hasOwn(state.quarantined, item.name)) {
      removeConfinedQuarantineDir(env, state.quarantined[item.name]?.quarantine_dir);
      delete state.quarantined[item.name];
    }
    const nextEntry: FollowedSkillEntry = {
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
    state.skills[item.name] = nextEntry;
    const committed = commitFollowStateIfGeneration(env, expectedGen, current => {
      if (Object.hasOwn(current.quarantined, item.name)) {
        removeConfinedQuarantineDir(env, current.quarantined[item.name]?.quarantine_dir);
        delete current.quarantined[item.name];
      }
      current.skills[item.name] = nextEntry;
    });
    if (!committed) {
      notices.push('Follow enrollment changed concurrently during sync; stopped committing remaining skills.');
      break;
    }
    synced.push({ name: item.name, revision: item.revision, origin, inventory_sha256: validation.inventory_sha256 });
    if (origin === 'remote') {
      // d1: one-line notice for remote-origin revisions with diff/undo commands.
      notices.push(`Followed remote revision of "${item.name}" (${item.revision.slice(0, 8)}) from ${item.source_id}. Inspect: gbrain skills versions ${item.name} --skills-dir ${state.dir} | Revert: gbrain skills undo ${item.name} --skills-dir ${state.dir}`);
    }
  }

  commitFollowStateIfGeneration(env, expectedGen, current => {
    current.last_sync_at = new Date().toISOString();
    current.last_view_cursor = snapshot.view_token;
    delete current.revoked;
  });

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

export function harnessUserSkillRoots(env: NodeJS.ProcessEnv): string[] {
  const userHome = env.HOME?.trim() || homedir();
  const raw = [
    join(userHome, '.claude', 'skills'),
    join(userHome, '.agents', 'skills'),
    join(userHome, '.codex', 'skills'),
    join(userHome, '.openclaw', 'skills'),
    join(userHome, '.cursor', 'skills'),
    ...(env.CLAUDE_CONFIG_DIR?.trim() ? [join(env.CLAUDE_CONFIG_DIR.trim(), 'skills')] : []),
    ...(env.CODEX_HOME?.trim() ? [join(env.CODEX_HOME.trim(), 'skills')] : []),
  ];
  return raw.map(canonicalPath);
}

export function pathsOverlap(a: string, b: string): boolean {
  return a === b || a.startsWith(b + sep) || b.startsWith(a + sep);
}

export function readLiveBundle(liveDir: string, name: string) {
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
export async function reconcilePendingRecord(
  client: SkillBrainClient,
  name: string,
  rec: PublishedSkillRecord,
  env: NodeJS.ProcessEnv,
): Promise<{ status: 'settled' | 'in_flight'; rec: PublishedSkillRecord }> {
  const reqId = rec.pending_request_id;
  if (!reqId) return { status: 'settled', rec };
  try {
    const wr = await client.call<{ state?: string; outcome?: { revision?: unknown; source_incarnation?: unknown; deleted?: unknown } | null }>(
      'get_write_request',
      { request_id: reqId },
      { source: rec.source_id },
    );
    const state = typeof wr?.state === 'string' ? wr.state : '';
    if (state === 'committed') {
      const committedRev = typeof wr?.outcome?.revision === 'string' ? wr.outcome.revision : rec.revision;
      const committedInc = typeof wr?.outcome?.source_incarnation === 'string' ? wr.outcome.source_incarnation : rec.source_incarnation;
      const wasDelete = wr?.outcome?.deleted === true;
      const updated = updatePublishedMapLocked(env, map => {
        const base = Object.hasOwn(map, name) ? map[name]! : rec;
        const { pending_request_id: _p, ...rest } = base;
        const next: PublishedSkillRecord = {
          ...rest,
          revision: committedRev,
          source_incarnation: committedInc,
          ...(wasDelete ? { deleted: true } : {}),
          published_at: new Date().toISOString(),
          history: committedRev && !base.history.some(h => h.revision === committedRev)
            ? [...base.history.slice(-19), { revision: committedRev, inventory_sha256: wasDelete ? 'deleted' : base.inventory_sha256, at: new Date().toISOString() }]
            : base.history,
        };
        map[name] = next;
        return next;
      });
      return { status: 'settled', rec: updated };
    }
    if (state === 'failed' || state === 'cancelled' || state === 'conflict') {
      const cleared = updatePublishedMapLocked(env, map => {
        const base = Object.hasOwn(map, name) ? map[name]! : rec;
        const { pending_request_id: _p, ...rest } = base;
        map[name] = rest;
        return rest;
      });
      return { status: 'settled', rec: cleared };
    }
    return { status: 'in_flight', rec };
  } catch (err) {
    rethrowCapabilityRefusal(err);
    if (err instanceof OperationError && err.code === 'not_found') {
      const cleared = updatePublishedMapLocked(env, map => {
        const base = Object.hasOwn(map, name) ? map[name]! : rec;
        const { pending_request_id: _p, ...rest } = base;
        map[name] = rest;
        return rest;
      });
      return { status: 'settled', rec: cleared };
    }
    return { status: 'in_flight', rec };
  }
}

/**
 * uc8: Revision-checked rollback on `gbrain skills undo` when the skill was
 * previously published to the personal source. Refuses silently clobbering a
 * newer remote revision by passing the last locally-published `expected_revision`.
 */
export function resolveRemoteRecordForLiveDir(
  name: string,
  liveDir: string | undefined,
  pubMap: Record<string, PublishedSkillRecord>,
  followState: FollowState | null,
): { rec?: PublishedSkillRecord; isFollowedDir: boolean } {
  const canonicalLive = liveDir ? canonicalPath(liveDir) : undefined;
  const followed = followState && Object.hasOwn(followState.skills, name) ? followState.skills[name] : undefined;
  const isFollowedDir = Boolean(followState && canonicalLive && canonicalLive === canonicalPath(join(followState.dir, name)));
  if (isFollowedDir) {
    if (!followed) return { isFollowedDir: true };
    const existingPub = Object.hasOwn(pubMap, name) ? pubMap[name] : undefined;
    return {
      isFollowedDir: true,
      rec: {
        name,
        source_id: followed.source_id,
        source_incarnation: followed.source_incarnation,
        pack_id: followed.pack_id,
        revision: followed.revision,
        inventory_sha256: followed.inventory_sha256,
        local_dir: canonicalLive!,
        published_at: followed.synced_at,
        ...(existingPub?.pending_request_id ? { pending_request_id: existingPub.pending_request_id } : {}),
        history: existingPub?.history?.length
          ? existingPub.history
          : [{ revision: followed.revision, inventory_sha256: followed.inventory_sha256, at: followed.synced_at }],
      },
    };
  }
  const pub = Object.hasOwn(pubMap, name) ? pubMap[name] : undefined;
  if (!pub) return { isFollowedDir: false };
  if (canonicalLive && pub.local_dir && canonicalPath(pub.local_dir) !== canonicalLive) {
    return { isFollowedDir: false };
  }
  return { rec: pub, isFollowedDir: false };
}
