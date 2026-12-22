import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { opError, OperationError, type OperationContext } from '../ops/contract.ts';
import { hostFix } from '../ops/op-fix.ts';
import { catalogFix, skillHeadFix } from './fixes.ts';
import { localFederatedScope, sourceScopeOpts } from '../ops/context.ts';
import { appliesRemoteReadPolicy } from '../search/private-visibility.ts';
import { sha256, stableJson } from '../persistence/digest.ts';
import { hasScope, skillsReadOnly } from '../scope.ts';
import { approvedFiles, authorizeSkillRead, legacySharedSkillPolicy, normalizePolicy, publicationEnabled, readSharedSkillPolicy, sharedSkillPolicyHistory, skillPrincipal } from './policy.ts';
import { skillContentDigest, skillName, skillPath, skillToolsDeclared } from './manifest.ts';
import { SHARED_SKILL_LIMITS, type SkillDependencyRef, type SharedSkillDetail, type SharedSkillFile, type SharedSkillKey, type SharedSkillList, type SharedSkillSelector,
  type SharedSkillSourceStatus, type SharedSkillSummary, type SharedSkillPolicy, type StoredSkillRevision } from './model.ts';

export function qualifiedSkillId(key: SharedSkillKey): string {
  return `skill:${[key.brain_id, key.source_id, key.source_incarnation, key.pack_id, key.name].map(encodeURIComponent).join(':')}`;
}
const QUALIFIED_ID_HINT = 'Pass qualified_id exactly as list_skills (schema_version 2) returned it; it is an opaque, URL-encoded key, never built by hand.';
export function parseQualifiedSkillId(value: string): SharedSkillKey {
  const parts = value.split(':');
  if (parts.length !== 6 || parts.shift() !== 'skill') throw opError('invalid_params', 'Invalid qualified skill key.', QUALIFIED_ID_HINT, { fix: catalogFix() });
  try {
    const [brain_id, source_id, source_incarnation, pack_id, name] = parts.map(decodeURIComponent);
    skillName(pack_id, 'pack_id'); skillName(name);
    return { brain_id, source_id, source_incarnation, pack_id, name };
  } catch { throw opError('invalid_params', 'Invalid qualified skill key.', QUALIFIED_ID_HINT, { fix: catalogFix() }); }
}
async function identity(ctx: OperationContext) {
  const [row] = await ctx.engine.executeRaw<{ brain_id: string; token_secret: string; serving_epoch: string }>(
    'SELECT b.brain_id,s.token_secret,s.serving_epoch FROM persistence_brain b CROSS JOIN shared_skill_state s WHERE b.singleton=1 AND s.singleton=1');
  if (!row) throw new OperationError('catalog_unavailable', 'Shared skill storage is not initialized.', 'Apply host migrations before retrying.');
  return row;
}
function opaque(secret: string, value: unknown): string { return createHmac('sha256', Buffer.from(secret, 'hex')).update(stableJson(value)).digest('base64url'); }
function encodeCursor(secret: string, value: unknown): string {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(secret, 'hex'), nonce, { authTagLength: 16 });
  const content = Buffer.concat([cipher.update(stableJson(value), 'utf8'), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), content]).toString('base64url');
}
function decodeCursor(secret: string, value: string): { auth: string; view: string; offset: number; limit: number; expires: number } {
  try {
    if (value.length > 4096) throw new Error();
    const data = Buffer.from(value, 'base64url');
    if (data.length < 28) throw new Error();
    const decipher = createDecipheriv('aes-256-gcm', Buffer.from(secret, 'hex'), data.subarray(0, 12), { authTagLength: 16 });
    decipher.setAuthTag(data.subarray(12, 28));
    return JSON.parse(Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString());
  } catch {
    throw opError('full_resync_required', 'The catalog cursor is invalid or expired.',
      'Restart enumeration: call list_skills with schema_version 2 and no cursor, and replace every page read so far with the new snapshot.', { fix: catalogFix() });
  }
}
/** A visible skill before its files are read; the page or detail that returns it adds what depends on them. */
type SnapshotSkill = Omit<SharedSkillSummary, 'content_digest' | 'assets_manifest'>;
function fileFields(files: SharedSkillFile[]): Pick<SharedSkillSummary, 'content_digest' | 'assets_manifest'> {
  return { content_digest: skillContentDigest(files), assets_manifest: files.filter(f => f.file_class !== 'prose').map(f => ({
    path: f.path, file_class: f.file_class, media_type: f.media_type, size: f.size, sha256: f.sha256, content_digest: `sha256:${f.sha256}` })) };
}
async function readSnapshot(ctx: OperationContext, selector: SharedSkillSelector = {}) {
  const remoteRead = appliesRemoteReadPolicy(ctx.remote);
  const ids = remoteRead && ctx.remote === false ? localFederatedScope(ctx) : sourceScopeOpts(ctx);
  const sourceIds = ids.sourceIds ?? (ids.sourceId ? [ids.sourceId] : null);
  const rows = await ctx.engine.executeRaw<Omit<StoredSkillRevision, 'files'> & { current_policy: SharedSkillPolicy | null; current_epoch: string | null }>(`SELECT h.*,p.policy AS current_policy,p.epoch AS current_epoch FROM shared_skill_heads h
    JOIN sources s ON s.id=h.source_id AND s.incarnation=h.source_incarnation
    LEFT JOIN shared_skill_policies p ON p.source_id=h.source_id AND p.source_incarnation=h.source_incarnation
    WHERE NOT h.deleted AND NOT s.archived AND ($1::text[] IS NULL OR h.source_id=ANY($1::text[]))
    AND ($3::text IS NULL OR h.source_id=$3) AND ($4::text IS NULL OR h.source_incarnation::text=$4)
    AND ($5::text IS NULL OR h.pack_id=$5) AND ($6::text IS NULL OR h.name=$6)
    AND ($7::boolean=false OR COALESCE((h.metadata->>'private')::boolean,false)=false)
    ORDER BY h.source_id,h.source_incarnation,h.pack_id,h.name LIMIT $2`,
  [sourceIds, SHARED_SKILL_LIMITS.catalogSkills + 1, selector.source_id ?? null, selector.source_incarnation ?? null, selector.pack_id ?? null, selector.name ?? null, remoteRead]);
  if (rows.length > SHARED_SKILL_LIMITS.catalogSkills) {
    throw opError('catalog_unavailable', 'The authorized catalog exceeds its bounded snapshot limit.',
      `More than ${SHARED_SKILL_LIMITS.catalogSkills} skills match; narrow the request to one source with source_id (and pack_id or name where known).`);
  }
  const brain = await identity(ctx);
  const enabled = await publicationEnabled(ctx);
  if (remoteRead && !enabled) {
    const skillsOnly = skillsReadOnly(ctx.auth?.scopes);
    throw opError(skillsOnly ? 'skill_revoked' : 'permission_denied', 'Shared skills are not published by this brain.',
      'The brain owner has not enabled mcp.publish_skills, so connections like this one see no shared skills. Ask the user whether the owner wants to publish them; only the brain host can turn it on.',
      { ...(skillsOnly ? { legacy_error: 'permission_denied' } : {}), fix: hostFix(ctx, ['gbrain', 'config', 'set', 'mcp.publish_skills', 'true'], 'Publishes the owner-approved shared skills to authenticated MCP connections; each source\'s publication policy still limits what they see.', { consent: ['egress'] }) });
  }
  const principal = skillPrincipal(ctx);
  const { sharedSkillToolAccess } = await import('./tool-access.ts');
  const availableTools = new Set(await sharedSkillToolAccess(ctx));
  const skills: SnapshotSkill[] = [];
  const policies = new Map<string, SharedSkillPolicy>();
  for (const row of rows) {
    const policy = row.current_policy ? { epoch: row.current_epoch!, policy: normalizePolicy(row.current_policy) } : legacySharedSkillPolicy(enabled);
    if (!policy.policy.enabled || remoteRead && row.metadata.private ||
      !row.metadata.audience.some(a => (a === 'readers' || a === principal) && policy!.policy.audiences.includes(a))) continue;
    policies.set(`${row.source_id}:${row.source_incarnation}`, policy.policy);
    const skillKey = { brain_id: brain.brain_id, source_id: row.source_id, source_incarnation: row.source_incarnation, pack_id: row.pack_id, name: row.name };
    const { file_policy, tools_declared: _toolsDeclared, depends_on, private: isPrivate, ...metadata } = row.metadata;
    const inherits = !skillToolsDeclared(row.metadata, null);
    const complete = file_policy.every(f => policy!.policy.classes.includes(f.file_class) && f.audience.some(a => (a === 'readers' || a === principal) && policy!.policy.audiences.includes(a)));
    const tools = metadata.requirements.filter(r => r.startsWith('tool:')).map(r => r.slice(5));
    const unavailable = metadata.requirements.filter(r => !r.startsWith('tool:') || !availableTools.has(r.slice(5)) ||
      row.current_policy !== null && !policy.policy.requirements.includes(r));
    skills.push({ ...skillKey, ...metadata, ...(skillsReadOnly(ctx.auth?.scopes) ? {} : { private: isPrivate }), audience: metadata.audience.filter(a => a === 'readers' || a === principal), qualified_id: qualifiedSkillId(skillKey), revision: row.revision,
      policy_epoch: policy.epoch, allow_follow: policy.policy.allow_follow,
      delivery: complete ? 'complete' : 'prose_only', usable: complete && unavailable.length === 0,
      usable_tools: inherits ? [...availableTools] : tools.filter(t => availableTools.has(t)), unavailable_tools: inherits ? [] : tools.filter(t => !availableTools.has(t)), unavailable_requirements: unavailable,
      declared_tools: tools, depends_on: depends_on ?? [], trust: 'untrusted_remote', grants_execution_authority: false });
  }
  const auth = opaque(brain.token_secret, { principal, sources: sourceIds, scopes: ctx.auth?.scopes,
    operations: ctx.auth?.allowedOperations, surface: ctx.auth?.effectiveSurface, grant_revision: ctx.auth?.grantRevision, serving_epoch: brain.serving_epoch });
  const view = opaque(brain.token_secret, { auth, skills });
  return { brain, auth, view, skills, policies, enabled, principal };
}
type CatalogSnapshot = Awaited<ReturnType<typeof readSnapshot>>;
const revisionKey = (r: Pick<SnapshotSkill, 'source_id' | 'source_incarnation' | 'pack_id' | 'name' | 'revision'>) => [r.source_id, r.source_incarnation, r.pack_id, r.name, r.revision].join('\0');
/** Adds the digests and manifest of the files this caller may read, without loading any file's content. */
async function withFiles(ctx: OperationContext, snapshot: CatalogSnapshot, skills: SnapshotSkill[]): Promise<SharedSkillSummary[]> {
  if (!skills.length) return [];
  const rows = await (await ctx.engine.sharedSkillCatalogStore()).listRevisionFiles(skills.map(skill => skill.revision));
  const stored = new Map(rows.map(row => [revisionKey(row), row.files ?? []]));
  return skills.map(skill => {
    const files = stored.get(revisionKey(skill));
    if (!files) {
      throw opError('catalog_unavailable', 'A published skill has no stored files.',
        `The current revision of ${skill.pack_id}/${skill.name} is missing its files on the brain host. Ask its operator to publish the skill again.`);
    }
    return { ...skill, ...fileFields(approvedFiles(files, snapshot.policies.get(`${skill.source_id}:${skill.source_incarnation}`)!, snapshot.principal)) };
  });
}
/**
 * Whether a caller may read this revision of a visible skill. A connection that holds `skills_read` reads the current head
 * only, whatever else it holds, so publishing over a skill withdraws the old one. Any other may read a retained revision.
 */
function revisionOpen(ctx: OperationContext, skill: Pick<SnapshotSkill, 'revision'>, revision: string): boolean {
  return !hasScope(ctx.auth?.scopes ?? [], 'skills_read') || skill.revision.toLowerCase() === revision.toLowerCase();
}
/** A pinned dependency as this caller may use it now. `requires` is null when it may not read that revision as pinned. */
interface DependencyPin { listed: boolean; requires: SkillDependencyRef[] | null }
const pinKey = (ref: SkillDependencyRef) => [ref.qualified_id, ref.source_incarnation, ref.revision, ref.content_digest].join('\0');
/** Loads every pin reachable from `refs`, one query for each level. `whole` says `snapshot` is the caller's entire catalog. */
async function loadDependencyPins(ctx: OperationContext, refs: SkillDependencyRef[], snapshot: CatalogSnapshot, whole: boolean): Promise<Map<string, DependencyPin>> {
  const pins = new Map<string, DependencyPin>();
  const heads = new Map<string, { head: SnapshotSkill; catalog: CatalogSnapshot } | null>(snapshot.skills.map(head => [head.qualified_id, { head, catalog: snapshot }]));
  const store = await ctx.engine.sharedSkillCatalogStore();
  for (let depth = 1, level = refs; level.length && depth <= SHARED_SKILL_LIMITS.closureDepth; depth++) {
    const open: Array<{ ref: SkillDependencyRef; head: SnapshotSkill; catalog: CatalogSnapshot; pin: DependencyPin }> = [];
    for (const ref of level) {
      if (pins.has(pinKey(ref))) continue;
      const pin: DependencyPin = { listed: false, requires: null };
      pins.set(pinKey(ref), pin);
      if (!whole && !heads.has(ref.qualified_id)) {
        let key: SharedSkillKey;
        try { key = parseQualifiedSkillId(ref.qualified_id); } catch { continue; }
        const catalog = await readSnapshot(ctx, key);
        const head = catalog.skills.find(skill => skill.qualified_id === ref.qualified_id);
        heads.set(ref.qualified_id, head ? { head, catalog } : null);
      }
      const known = heads.get(ref.qualified_id);
      if (!known) continue;
      const { head, catalog } = known;
      pin.listed = true;
      if (head.source_incarnation === ref.source_incarnation && isRevision(ref.revision) && revisionOpen(ctx, head, ref.revision)) open.push({ ref, head, catalog, pin });
    }
    const rows = open.length ? new Map((await store.listRevisionManifests(open.map(({ ref }) => ref.revision))).map(row => [revisionKey(row), row])) : null;
    level = [];
    for (const { ref, head, catalog, pin } of open) {
      const row = rows?.get(revisionKey({ ...head, revision: ref.revision.toLowerCase() }));
      if (!row || appliesRemoteReadPolicy(ctx.remote) && row.metadata.private) continue;
      const files = approvedFiles(row.files, catalog.policies.get(`${head.source_id}:${head.source_incarnation}`)!, catalog.principal);
      if (!files.some(f => f.path === `skills/${head.name}/SKILL.md`) || skillContentDigest(files) !== ref.content_digest) continue;
      pin.requires = row.metadata.depends_on ?? [];
      level.push(...pin.requires);
    }
  }
  return pins;
}
/**
 * The one decision the listing and the reads share: which dependencies this caller may use, and which required ones block the
 * skill. A dependency counts only when every one it requires in turn does; a cycle or a chain over the bounds never does.
 */
function checkDependencies(pins: Map<string, DependencyPin>, refs: SkillDependencyRef[], checked = new Map<string, boolean>(), depth = 1): { usable: SkillDependencyRef[]; blocking: SkillDependencyRef[] } {
  const usable: SkillDependencyRef[] = []; const blocking: SkillDependencyRef[] = [];
  for (const ref of refs) {
    const key = pinKey(ref);
    let allowed = checked.get(key);
    if (allowed === undefined) {
      checked.set(key, false);
      const requires = pins.get(key)?.requires;
      allowed = !!requires && depth <= SHARED_SKILL_LIMITS.closureDepth && checked.size <= SHARED_SKILL_LIMITS.files && !checkDependencies(pins, requires, checked, depth + 1).blocking.length;
      checked.set(key, allowed);
    }
    if (allowed) usable.push(ref); else if (ref.required) blocking.push(ref);
  }
  return { usable, blocking };
}
/** The blocking dependencies this caller can list. One it cannot list is never named. */
function namedBlockers(pins: Map<string, DependencyPin>, blocking: SkillDependencyRef[]): string[] {
  return [...new Set(blocking.filter(ref => pins.get(pinKey(ref))?.listed).map(ref => ref.qualified_id))];
}
/** Lists only dependencies this caller may use, and a skill get_skill would refuse for one as not usable. */
async function withUsableDependencies(ctx: OperationContext, catalog: CatalogSnapshot, skills: SharedSkillSummary[]): Promise<SharedSkillSummary[]> {
  const pins = await loadDependencyPins(ctx, skills.flatMap(skill => skill.depends_on), catalog, true);
  return skills.map(skill => {
    const { usable: depends_on, blocking } = checkDependencies(pins, skill.depends_on);
    return blocking.length
      ? { ...skill, depends_on, usable: false, unavailable_requirements: [...skill.unavailable_requirements, 'dependency', ...namedBlockers(pins, blocking)] } : { ...skill, depends_on };
  });
}
function aggregatePolicyEpoch(skills: SnapshotSkill[]): string {
  return `sha256:${sha256([...new Set(skills.map(skill => skill.policy_epoch))].sort().join(':') || 'empty')}`;
}
function sameToken(a: string, b: string): boolean { return timingSafeEqual(Buffer.from(sha256(a), 'hex'), Buffer.from(sha256(b), 'hex')); }
async function catalogRead<T>(ctx: OperationContext, operation: string, run: (ctx: OperationContext) => Promise<T>): Promise<T> {
  try {
    return await ctx.engine.transaction(async tx => run(await authorizeSkillRead({ ...ctx, engine: tx }, operation)));
  } catch (error) {
    if (error instanceof OperationError) throw error;
    throw new OperationError('catalog_unavailable', 'The authoritative catalog could not be read.', 'Retry without advancing a cursor or deleting installed files.');
  }
}
export async function listSharedSkills(ctx: OperationContext, params: { limit?: number; cursor?: string; source_id?: string; if_view_token?: string } = {}): Promise<SharedSkillList> {
  return catalogRead(ctx, 'list_skills', async active => {
    if (params.if_view_token !== undefined && params.cursor) {
      throw opError('invalid_params', 'if_view_token applies to a whole catalog, not to one page.', 'Pass if_view_token without cursor, or continue the pages with cursor alone.');
    }
    const snapshot = await readSnapshot(active, { source_id: params.source_id });
    const limit = params.limit ?? 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > SHARED_SKILL_LIMITS.pageSize) {
      throw opError('invalid_params', 'Catalog limit must be 1-100.', `Pass limit as a whole number from 1 to ${SHARED_SKILL_LIMITS.pageSize}, or omit it for 50.`);
    }
    const skills = params.source_id ? snapshot.skills.filter(s => s.source_id === params.source_id) : snapshot.skills;
    // One source's skills may require another's, so a skill with dependencies is judged against the caller's whole catalog.
    const catalog = params.source_id && skills.some(skill => skill.depends_on.length) ? await readSnapshot(active) : snapshot;
    const view = opaque(snapshot.brain.token_secret, { view: snapshot.view, catalog: catalog.view, source: params.source_id ?? null });
    const epochs = { policy_epoch: aggregatePolicyEpoch(skills), serving_epoch: snapshot.brain.serving_epoch };
    if (params.if_view_token !== undefined && sameToken(params.if_view_token, view)) {
      return { schema_version: 2, brain_id: snapshot.brain.brain_id, not_modified: true, view_token: view, ...epochs, skills: [] };
    }
    let offset = 0;
    if (params.cursor) {
      const cursor = decodeCursor(snapshot.brain.token_secret, params.cursor);
      if (cursor.auth !== snapshot.auth || cursor.view !== view || cursor.limit !== limit || cursor.expires < Date.now() || !Number.isSafeInteger(cursor.offset) || cursor.offset < 0) {
        throw opError('full_resync_required', 'The authorized catalog changed; restart enumeration.',
          'The catalog or this connection\'s grant changed since the cursor was issued (or it expired after 15 minutes). Restart with list_skills schema_version 2, the same limit and no cursor, and replace every page read so far.',
          { fix: catalogFix(params.source_id) });
      }
      offset = cursor.offset;
    }
    let sourceStatus: SharedSkillSourceStatus | null | undefined;
    if (params.source_id && !params.cursor) {
      const remoteRead = appliesRemoteReadPolicy(active.remote);
      const activeScope = remoteRead && active.remote === false ? localFederatedScope(active) : sourceScopeOpts(active);
      const activeAllowed = activeScope.sourceIds ?? (activeScope.sourceId ? [activeScope.sourceId] : null);
      const permitted = (activeAllowed === null || activeAllowed.includes(params.source_id))
        && (!remoteRead || snapshot.enabled);
      if (permitted) {
        const [srcRow] = await active.engine.executeRaw<{
          id: string;
          incarnation: string;
          owner_only: boolean;
          current_policy: SharedSkillPolicy | null;
        }>(
          `SELECT s.id, s.incarnation, COALESCE((s.config->>'owner_only')::boolean, false) AS owner_only, p.policy AS current_policy
             FROM sources s
             LEFT JOIN shared_skill_policies p ON p.source_id=s.id AND p.source_incarnation=s.incarnation
             WHERE s.id=$1 AND NOT s.archived LIMIT 1`,
          [params.source_id],
        );
        if (srcRow) {
          const effectivePolicy = srcRow.current_policy
            ? normalizePolicy(srcRow.current_policy)
            : legacySharedSkillPolicy(snapshot.enabled).policy;
          sourceStatus = {
            source_id: srcRow.id,
            source_incarnation: srcRow.incarnation,
            owner_only: srcRow.owner_only === true,
            policy_enabled: effectivePolicy.enabled === true,
            allow_follow: effectivePolicy.allow_follow === true,
          };
        } else {
          sourceStatus = null;
        }
      } else {
        sourceStatus = null;
      }
    }
    const page = await withUsableDependencies(active, catalog, await withFiles(active, snapshot, skills.slice(offset, offset + limit)));
    return { schema_version: 2, brain_id: snapshot.brain.brain_id, not_modified: false, view_token: view, ...epochs, skills: page,
      ...(sourceStatus !== undefined ? { source_status: sourceStatus } : {}),
      ...(offset + limit < skills.length ? { next_cursor: encodeCursor(snapshot.brain.token_secret,
        { auth: snapshot.auth, view, offset: offset + limit, limit, expires: Date.now() + 15 * 60_000 }) } : {}) };
  });
}
const DIGEST_HINT = 'Pass it exactly as list_skills or get_skill returned it, or omit it.';
function revisionMismatch(message: string): OperationError {
  return opError('skill_revision_mismatch', message, 'No other revision was substituted. List the catalog again with schema_version 2 and pin the revision and content_digest it returns.',
    { legacy_error: 'revision_unavailable', fix: catalogFix() });
}
function policyChanged(): OperationError {
  return opError('skill_policy_changed', 'The publication policy no longer lets this connection read the pinned skill as it was listed.',
    'Delete the cached copy and list the catalog again with schema_version 2.', { legacy_error: 'permission_denied', fix: catalogFix() });
}
/**
 * Why a `skills_read` caller's pinned skill is no longer in its catalog. It answers only for a revision this caller could
 * once read in a source it still holds; anything else stays `skill_not_found`, so a pin never proves that a hidden skill exists.
 */
async function pinnedSkillGone(ctx: OperationContext, key: SharedSkillSelector, revision: string): Promise<OperationError | null> {
  const scope = sourceScopeOpts(ctx);
  const sources = scope.sourceIds ?? (scope.sourceId ? [scope.sourceId] : []);
  if (key.source_id && !sources.includes(key.source_id)) return null;
  const store = await ctx.engine.sharedSkillCatalogStore();
  const row = await store.findPinnedRevision(revision, sources, key);
  if (!row) {
    if (!key.source_id || !key.source_incarnation) return null;
    const incarnation = await store.readLiveSourceIncarnation(key.source_id);
    return incarnation !== null && incarnation !== key.source_incarnation ? revisionMismatch('The pinned source incarnation is no longer current.') : null;
  }
  const principal = skillPrincipal(ctx);
  const history = await sharedSkillPolicyHistory(ctx.engine, row.source_id, row.source_incarnation, await publicationEnabled(ctx));
  if (row.metadata.private || !history.some(policy => policy.enabled && row.metadata.audience.some(a => (a === 'readers' || a === principal) && policy.audiences.includes(a)))) return null;
  if (row.source_incarnation !== row.current_incarnation) return revisionMismatch('The pinned source incarnation is no longer current.');
  if (row.head_deleted !== false) {
    return opError('skill_revoked', 'The pinned skill was deleted.', 'Delete the cached copy; do not fall back to a cached or local one.', { legacy_error: 'permission_denied', fix: catalogFix(row.source_id) });
  }
  return policyChanged();
}
const isRevision = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value);
/** Fails closed unless every required dependency, and theirs in turn, is usable by this caller now. Returns those it may see. */
async function authorizeDependencies(ctx: OperationContext, snapshot: CatalogSnapshot, refs: SkillDependencyRef[]): Promise<SkillDependencyRef[]> {
  const pins = await loadDependencyPins(ctx, refs, snapshot, false);
  const { usable, blocking } = checkDependencies(pins, refs);
  if (!blocking.length) return usable;
  const named = namedBlockers(pins, blocking);
  throw opError('skill_dependency_denied', 'A skill this one requires is not readable by this connection at its pinned revision.',
    'Nothing was returned. Do not run the skill without its dependency; ask the skill owner to publish the dependency to this connection or repin it.',
    { legacy_error: 'permission_denied', ...(named.length ? { why: `Not usable as pinned: ${named.join(', ')}.` } : {}) });
}
function selectSkill(skills: SnapshotSkill[], params: SharedSkillSelector, skillsOnly: boolean): SnapshotSkill {
  const supplied: SharedSkillSelector = params.qualified_id ? parseQualifiedSkillId(params.qualified_id) : params;
  if (!supplied.name) {
    throw opError('invalid_params', 'name or qualified_id is required.',
      'Pass the qualified_id list_skills (schema_version 2) returned, or name with pack_id and source_id.', { fix: catalogFix(params.source_id) });
  }
  skillName(supplied.name);
  const conflicts = params.qualified_id ? Object.entries(supplied).filter(([key, value]) => params[key as keyof SharedSkillSelector] !== undefined && params[key as keyof SharedSkillSelector] !== value) : [];
  // Decided from the request alone, so the refusal is the same whether or not the skill or its source exists.
  if (skillsOnly && conflicts.length === 1 && conflicts[0]![0] === 'source_incarnation') throw revisionMismatch('The pinned source incarnation disagrees with the qualified id.');
  if (conflicts.length) {
    throw opError('invalid_params', 'Qualified key disagrees with selector fields.',
      'Pass qualified_id alone, or selector fields (source_id, source_incarnation, pack_id, name) that match it; drop the conflicting fields.');
  }
  const matches = skills.filter(skill => ['brain_id', 'source_id', 'source_incarnation', 'pack_id', 'name'].every(key =>
    supplied[key as keyof SharedSkillSelector] === undefined || supplied[key as keyof SharedSkillSelector] === skill[key as keyof SnapshotSkill]));
  if (!matches.length) {
    throw opError('skill_not_found', 'No authorized published skill matches this key.',
      'No published skill this connection may read matches the selector. List the catalog for the exact name, pack_id and source_id.', { fix: catalogFix(supplied.source_id) });
  }
  if (matches.length > 1) throw new OperationError('ambiguous_skill', 'This name belongs to multiple authorized sources.', 'Use a qualified_id from list_skills schema_version=2.');
  return matches[0];
}
async function detail(active: OperationContext, params: SharedSkillSelector) {
  const skillsOnly = skillsReadOnly(active.auth?.scopes);
  if (skillsOnly && !params.revision) {
    throw opError('invalid_params', 'A skills_read connection reads an exact revision.',
      'Pass the revision (and content_digest as expected_content_digest) list_skills returned; the current head is never assumed.', { fix: catalogFix(params.source_id) });
  }
  if (params.expected_content_digest !== undefined && !/^sha256:[0-9a-f]{64}$/.test(params.expected_content_digest)) {
    throw opError('invalid_params', 'expected_content_digest must be sha256: and 64 lowercase hex characters.', DIGEST_HINT);
  }
  const selector = params.qualified_id ? parseQualifiedSkillId(params.qualified_id) : params;
  const snapshot = await readSnapshot(active, selector);
  let selected: SnapshotSkill;
  try { selected = selectSkill(snapshot.skills, params, skillsOnly); }
  catch (error) {
    if (!skillsOnly || !(error instanceof OperationError) || error.code !== 'skill_not_found' || !isRevision(params.revision)) throw error;
    throw await pinnedSkillGone(active, selector, params.revision) ?? error;
  }
  const revision = params.revision ?? selected.revision;
  if (typeof revision !== 'string' || !/^[0-9a-f-]{36}$/i.test(revision)) {
    throw opError('invalid_params', 'Invalid skill revision.', 'Pass revision as the UUID list_skills or get_skill returned, or omit it for the current head.',
      { fix: skillHeadFix(selected.source_id, selected.pack_id, selected.name) });
  }
  if (!revisionOpen(active, selected, revision)) throw revisionMismatch('The pinned revision is not the current revision of this skill.');
  const row = await (await active.engine.sharedSkillCatalogStore()).readRevision({ ...selected, revision });
  if (!row || appliesRemoteReadPolicy(active.remote) && row.metadata.private) {
    if (skillsOnly) throw revisionMismatch('The pinned revision is not a retained revision this connection may read.');
    throw opError('revision_unavailable', 'The exact authorized revision is unavailable.',
      `That revision of ${selected.pack_id}/${selected.name} was deleted, pruned or is private. Read the current head instead (omit revision).`,
      { fix: skillHeadFix(selected.source_id, selected.pack_id, selected.name) });
  }
  const { epoch, policy } = await readSharedSkillPolicy(active.engine, selected.source_id, selected.source_incarnation, snapshot.enabled);
  const files = approvedFiles(row.files, policy, snapshot.principal);
  const main = files.find(f => f.path === `skills/${selected.name}/SKILL.md`);
  if (!main) {
    const gone = skillsOnly ? await pinnedSkillGone(active, selected, revision) : null;
    if (gone) throw gone;
    throw opError('skill_not_found', 'This skill is not published to the current audience.',
      `${selected.pack_id}/${selected.name}'s SKILL.md is not approved for this connection's audience under source ${selected.source_id}'s policy; only the publisher can change that.`,
      { fix: catalogFix(selected.source_id) });
  }
  if (params.expected_content_digest !== undefined && params.expected_content_digest !== skillContentDigest(files)) {
    const history = await sharedSkillPolicyHistory(active.engine, selected.source_id, selected.source_incarnation, snapshot.enabled);
    throw history.some(earlier => skillContentDigest(approvedFiles(row.files, earlier, snapshot.principal)) === params.expected_content_digest)
      ? policyChanged() : revisionMismatch('The pinned content digest does not match this revision.');
  }
  const depends_on = await authorizeDependencies(active, snapshot, row.metadata.depends_on ?? []);
  const visible = new Set(files.map(f => f.path));
  const complete = files.length === row.files.length && files.every(f => f.depends_on.every(d => visible.has(d)));
  const { file_policy: _filePolicy, tools_declared: _toolsDeclared, depends_on: _dependsOn, private: isPrivate, ...metadata } = row.metadata;
  const { when_to_use: _headWhenToUse, ...head } = selected;
  const { sharedSkillToolAccess } = await import('./tool-access.ts');
  const access = await sharedSkillToolAccess(active);
  const tools = new Set(access);
  const body = Buffer.from(main.content, 'base64').toString('utf8');
  const inherits = !skillToolsDeclared(row.metadata, body);
  const declaredTools = metadata.requirements.filter(r => r.startsWith('tool:')).map(r => r.slice(5));
  const unavailable = metadata.requirements.filter(r => !r.startsWith('tool:') || !tools.has(r.slice(5)) ||
    !['legacy-prose', 'consent-required'].includes(epoch) && !policy.requirements.includes(r));
  const result: SharedSkillDetail = { ...head, ...metadata, ...(skillsOnly ? {} : { private: isPrivate }), ...fileFields(files), depends_on, declared_tools: declaredTools, audience: metadata.audience.filter(a => a === 'readers' || a === snapshot.principal), revision: row.revision, schema_version: 2,
    delivery: complete ? 'complete' : 'prose_only', body, body_sha256: main.sha256,
    usable_tools: inherits ? access : declaredTools.filter(t => tools.has(t)), unavailable_tools: inherits ? [] : declaredTools.filter(t => !tools.has(t)),
    unavailable_requirements: unavailable, usable: complete && unavailable.length === 0,
    files: files.map(({ content: _content, ...file }) => ({ ...file, content_digest: `sha256:${file.sha256}`, audience: file.audience.filter(a => a === 'readers' || a === snapshot.principal), depends_on: file.depends_on.filter(d => visible.has(d)) })) };
  return { result, files };
}
export async function getSharedSkill(ctx: OperationContext, params: SharedSkillSelector): Promise<SharedSkillDetail> {
  return catalogRead(ctx, 'get_skill', async active => (await detail(active, params)).result);
}
export async function getSharedSkillAsset(ctx: OperationContext, params: SharedSkillSelector & { path: string; expected_sha256?: string }) {
  return catalogRead(ctx, 'get_skill_asset', async active => {
    if (!params.revision) {
      throw opError('invalid_params', 'Asset reads require the exact approved revision.',
        'Pass revision from get_skill (schema_version 2) for this skill; asset reads never follow the moving head.',
        params.source_id && params.pack_id && params.name ? { fix: skillHeadFix(params.source_id, params.pack_id, params.name) } : {});
    }
    skillPath(params.path);
    if (params.expected_sha256 !== undefined && !/^[0-9a-f]{64}$/.test(params.expected_sha256)) {
      throw opError('invalid_params', 'expected_sha256 must be 64 lowercase hex characters.', DIGEST_HINT);
    }
    const { result, files } = await detail(active, params);
    const file = files.find(f => f.path === params.path);
    if (!file) {
      throw opError('skill_asset_not_found', 'The requested file is not in the approved revision manifest.',
        `Request one of the paths in the files list get_skill returns for revision ${result.revision} of ${result.pack_id}/${result.name}; other paths are not approved for this connection.`,
        { fix: skillHeadFix(result.source_id, result.pack_id, result.name, result.revision) });
    }
    if (params.expected_sha256 !== undefined && params.expected_sha256 !== file.sha256) throw revisionMismatch('The pinned file digest does not match this revision.');
    return { schema_version: 2 as const, brain_id: result.brain_id, qualified_id: result.qualified_id, source_id: result.source_id, source_incarnation: result.source_incarnation,
      pack_id: result.pack_id, name: result.name, revision: result.revision, path: file.path,
      encoding: 'base64' as const, content: file.content, sha256: file.sha256, content_digest: `sha256:${file.sha256}`, size: file.size, media_type: file.media_type,
      trust: 'untrusted_remote' as const, grants_execution_authority: false as const };
  });
}
export { submitSharedSkillMutation, adoptSharedSkillpack, importSharedSkillProposal } from './publication.ts';
