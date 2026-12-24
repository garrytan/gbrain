import type { BrainEngine } from '../engine.ts';
import { sqlQueryForEngine, type SqlQuery } from '../sql-query.ts';
import { GrantError, grantFromRow, MEMORY_LIMITS, memoryLimitsOf, memoryOperationsOf, MOVED_LIMITS, movedLimitsOf, normalizeGrantBrain, parseMemoryLimits, storedClientGrant, stringArray, validateClientGrant, type ClientGrant, type GrantPatch, type GrantValidationContext, type InactiveGrantSources, type HeldLimits } from './model.ts';
import { hasAnyWorkScope } from '../scope.ts';
import { catalogProvenance, grantCatalog, type CatalogProvenance } from './profiles.ts';

export type GrantDatabase = BrainEngine | SqlQuery;
const query = (db: GrantDatabase): SqlQuery => typeof db === 'function' ? db : sqlQueryForEngine(db);

async function selectOauthClientRows(sql: SqlQuery, clientId: string, lock = false): Promise<Record<string, unknown>[]> {
  return lock
    ? sql`SELECT * FROM oauth_clients WHERE client_id = ${clientId} FOR UPDATE`
    : sql`SELECT * FROM oauth_clients WHERE client_id = ${clientId}`;
}

export async function readClientGrant(db: GrantDatabase, clientId: string): Promise<ClientGrant> {
  const rows = await selectOauthClientRows(query(db), clientId, false);
  if (!rows.length) throw new GrantError('client_not_found', `No OAuth client found with id "${clientId}"`);
  return grantFromRow(rows[0]);
}

async function queryGrantSources(db: GrantDatabase, ids?: readonly string[]): Promise<Array<{ id: string; archived: boolean }>> {
  const filterJson = ids ? JSON.stringify(ids) : null;
  const rows = await query(db)`SELECT id, archived FROM sources
    WHERE (${filterJson === null} AND archived = false)
       OR (${filterJson !== null} AND id = ANY(ARRAY(SELECT jsonb_array_elements_text(${filterJson ?? '[]'}::text::jsonb))))`;
  return rows.map(row => ({ id: String(row.id), archived: row.archived === true }));
}

export async function grantValidationContext(db: GrantDatabase, servingBrainId?: string): Promise<GrantValidationContext> {
  const sources = await queryGrantSources(db);
  return { ...grantCatalog(), activeSourceIds: new Set(sources.map(r => r.id)), servingBrainId };
}

export async function readGrantSourceState(db: GrantDatabase, grant: ClientGrant, includeInactiveSourceDiagnostics = false) {
  const write = !grant.sourcesNone && grant.sourceId ? [grant.sourceId] : [];
  const read = grant.sourcesNone ? [] : [...new Set(grant.federatedRead)];
  const ids = [...new Set([...write, ...read])];
  const rows = ids.length ? await queryGrantSources(db, ids) : [];
  const activeSourceIds = new Set(rows.filter(row => !row.archived).map(row => row.id));
  let inactiveSources: InactiveGrantSources | undefined;
  if (includeInactiveSourceDiagnostics === true && activeSourceIds.size < ids.length) {
    const present = new Set(rows.map(row => row.id));
    const inactive = (axis: string[]): InactiveGrantSources['read'] => axis.filter(id => !activeSourceIds.has(id))
      .map(id => ({ id, status: present.has(id) ? 'archived' : 'missing' }));
    inactiveSources = { write: inactive(write), read: inactive(read) };
  }
  return { activeSourceIds, inactiveSources };
}

export interface GrantMutationOptions {
  expectedRevision?: number;
  actor: string;
  repair?: boolean;
  dryRun?: boolean;
  servingBrainId?: string;
  includeInactiveSourceDiagnostics?: boolean;
}
export interface GrantMutationResult { before: ClientGrant; after: ClientGrant; revision: number; dryRun: boolean }
const PATCH_FIELDS = new Set<keyof GrantPatch>(['scopes', 'sourceId', 'federatedRead', 'sourcesNone', 'takesHolders', 'boundSlugPrefixes', 'allowedOperations', 'boundTools', 'boundSourceId', 'boundBrainId', 'delegatedSlugPrefixes', 'delegatedNamespace', 'boundMaxConcurrent', 'budgetUsdPerDay', 'surface', 'surfaceSetBy', 'tokenTtlSeconds', 'profile', 'repairReasons', 'privatePages', 'privateFacts', 'readShared']);
export function assertGrantPatch(patch: GrantPatch): void {
  for (const key of Object.keys(patch)) {
    if (!PATCH_FIELDS.has(key as keyof GrantPatch)) throw new GrantError('invalid_grant', `Unknown grant field: ${key}`);
  }
}

export interface GrantClientMetadata {
  secretHash: string | null;
  redirectUris: string[];
  grantTypes: string[];
  authMethod: string;
  issuedAt: number;
  /** The profile, list and holders a new work client gets when it moves to memory. Left out, they are the ones it is created with. */
  onMemory?: Pick<HeldLimits, typeof MOVED_LIMITS[number]>;
}

const operationSet = (ops: readonly string[]): string => JSON.stringify([...new Set(ops)].sort());

/**
 * The audit document for a grant write. A write that sets a new operation
 * snapshot records the catalog it was written against (`catalogProvenance`);
 * every other write leaves provenance with the audit row that wrote the snapshot.
 * A work grant records the memory limits it is stored without.
 */
function auditDocument(after: ClientGrant, before: ClientGrant | null, memoryLimits: HeldLimits | null): string {
  const snapshotWritten = after.allowedOperations !== null
    && (before?.allowedOperations == null || operationSet(before.allowedOperations) !== operationSet(after.allowedOperations));
  return JSON.stringify({ ...after, ...(snapshotWritten ? { catalogProvenance: catalogProvenance() } : {}), ...(memoryLimits ? { memoryLimits } : {}) });
}

/** Changes that leave a client's limits alone, so their audit rows carry no record of them. */
const KEEPS_LIMITS = new Set(['invalidate-tokens', 'clamp_token_ttl']);

/**
 * What a client is limited to on memory: its own limits, or for a work client the ones recorded when it moved.
 * Null when they can't be known for sure: every change since the newest record needs an audit row that shows it left the limits alone.
 */
export async function heldMemoryLimits(db: GrantDatabase, grant: ClientGrant): Promise<HeldLimits | null> {
  if (!hasAnyWorkScope(grant.scopes)) return { ...memoryLimitsOf(grant), ...movedLimitsOf(grant) };
  const rows = await query(db)`SELECT revision, action, after_grant->'scopes' AS scopes, after_grant->'memoryLimits' AS limits
    FROM oauth_grant_audit WHERE client_id = ${grant.clientId} AND revision <= ${grant.revision} ORDER BY revision DESC, id DESC`;
  let revision = grant.revision;
  for (const row of rows) {
    if (!stringArray(auditJson(row.scopes))) continue;
    if (Number(row.revision) !== revision) return null;
    if (row.limits != null) return parseMemoryLimits(auditJson(row.limits));
    if (!KEEPS_LIMITS.has(String(row.action))) return null;
    revision--;
  }
  return null;
}

function auditJson(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return null; }
}

/** Without a record, a client could end up on memory with fewer limits than it had, so the operator has to state them. */
function assertMemoryLimitsStated(before: ClientGrant, changes: GrantPatch): void {
  const unstated = [
    changes.boundSlugPrefixes === undefined ? '--bound-slug-prefixes <prefix/,...|none>' : null,
    changes.boundBrainId === undefined ? '--bound-brain <id|current>' : null,
    changes.delegatedSlugPrefixes === undefined ? '--delegated-slug-prefixes <prefix/,...|none>' : null,
    changes.allowedOperations !== null && memoryOperationsOf(changes.allowedOperations ?? before.allowedOperations) === null ? '--operations <op,...|all|none>' : null,
    changes.takesHolders === undefined && before.takesHolders === null ? '--takes-holders <world|holder,...|none>' : null,
  ].filter(Boolean);
  if (unstated.length) {
    throw new GrantError('invalid_grant', `Client "${before.clientName}" is limited to work, and the record of the limits it had on memory is missing or unreadable. `
      + `Ask the user which limits it should have, then state them in this change: ${unstated.join(' ')}`, ['memory_limits_unknown']);
  }
}

/**
 * The catalog provenance of a client's CURRENT operation snapshot: the newest
 * audit row that recorded provenance, only while its snapshot is still the
 * grant's snapshot. Null for grants written before provenance existed, for a
 * snapshot changed without it, and when the audit table cannot be read.
 */
export async function readClientCatalogProvenance(db: GrantDatabase, clientId: string, snapshot: readonly string[]): Promise<CatalogProvenance | null> {
  try {
    const rows = await query(db)`SELECT after_grant FROM oauth_grant_audit
      WHERE client_id = ${clientId} AND after_grant->'catalogProvenance' IS NOT NULL ORDER BY id DESC LIMIT 1`;
    const raw = rows[0]?.after_grant;
    const doc = (typeof raw === 'string' ? JSON.parse(raw) : raw) as { allowedOperations?: unknown; catalogProvenance?: CatalogProvenance } | null;
    const provenance = doc?.catalogProvenance;
    if (!Array.isArray(doc?.allowedOperations) || provenance?.version !== 1 || !Array.isArray(provenance.operations)) return null;
    return operationSet(doc.allowedOperations as string[]) === operationSet(snapshot) ? provenance : null;
  } catch {
    return null;
  }
}

/** Called after validation. Never exposes the credential in the audit document. */
export async function insertClientGrant(sql: SqlQuery, grant: ClientGrant, metadata: GrantClientMetadata, actor = 'operator'): Promise<void> {
  const memoryLimits = hasAnyWorkScope(grant.scopes) ? { ...memoryLimitsOf(grant), ...(metadata.onMemory ?? { ...movedLimitsOf(grant), allowedOperations: memoryOperationsOf(grant.allowedOperations) }) } : null;
  grant = storedClientGrant(grant);
  const { assertScopeSourceGrant, clientGrantReads } = await import('../access/attest-sources.ts');
  await assertScopeSourceGrant(sql, null, clientGrantReads(grant));
  await sql`
    WITH created AS (
      INSERT INTO oauth_clients (client_id, client_name, client_secret_hash, redirect_uris, grant_types,
        token_endpoint_auth_method, client_id_issued_at, scope, source_id, federated_read,
        bound_slug_prefixes, allowed_operations, bound_tools, bound_source_id, bound_brain_id,
        delegated_slug_prefixes, delegated_namespace, bound_max_concurrent, budget_usd_per_day,
        surface, surface_set_by, token_ttl, grant_profile, grant_revision, grant_repair_reasons)
      VALUES (${grant.clientId}, ${grant.clientName}, ${metadata.secretHash},
        ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(metadata.redirectUris)}::text::jsonb)),
        ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(metadata.grantTypes)}::text::jsonb)),
        ${metadata.authMethod}, ${metadata.issuedAt}, ${grant.scopes.join(' ')}, ${grant.sourceId},
        ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(grant.federatedRead)}::text::jsonb)),
        CASE WHEN ${grant.boundSlugPrefixes === null} THEN NULL ELSE ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(grant.boundSlugPrefixes ?? [])}::text::jsonb)) END,
        CASE WHEN ${grant.allowedOperations === null} THEN NULL ELSE ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(grant.allowedOperations ?? [])}::text::jsonb)) END,
        CASE WHEN ${grant.boundTools === null} THEN NULL ELSE ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(grant.boundTools ?? [])}::text::jsonb)) END,
        ${grant.boundSourceId}, ${grant.boundBrainId},
        CASE WHEN ${grant.delegatedSlugPrefixes === null} THEN NULL ELSE ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(grant.delegatedSlugPrefixes ?? [])}::text::jsonb)) END,
        ${grant.delegatedNamespace}, ${grant.boundMaxConcurrent}, ${grant.budgetUsdPerDay}, ${grant.surface}, ${grant.surfaceSetBy},
        ${grant.tokenTtlSeconds}, ${grant.profile}, ${grant.revision},
        ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(grant.repairReasons)}::text::jsonb)))
      RETURNING client_id
    ) INSERT INTO oauth_grant_audit (client_id, actor, action, revision, before_grant, after_grant)
      SELECT client_id, ${actor}, 'register', ${grant.revision}, NULL, ${auditDocument(grant, null, memoryLimits)}::text::jsonb FROM created
  `;
  if (grant.takesHolders != null || grant.sourcesNone === true) {
    await sql`UPDATE oauth_clients SET source_grant = ${grant.sourcesNone === true ? 'none' : null},
      takes_holders = CASE WHEN ${grant.takesHolders == null} THEN NULL ELSE ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(grant.takesHolders ?? [])}::text::jsonb)) END
      WHERE client_id = ${grant.clientId}`;
  }
  await stampPrivateGrants(sql, grant.clientId, grant, {});
  await stampReadShared(sql, grant.clientId, grant.readShared === true, grant.revision, false);
}

/** Caller may supply a transaction engine; use the InTransaction export there. */
export async function rescopeClientGrant(engine: BrainEngine, clientId: string, patch: GrantPatch, opts: GrantMutationOptions): Promise<GrantMutationResult> {
  return engine.transaction(tx => rescopeClientGrantInTransaction(tx, clientId, patch, opts));
}

export async function rescopeClientGrantInTransaction(db: GrantDatabase, clientId: string, patch: GrantPatch, opts: GrantMutationOptions): Promise<GrantMutationResult> {
  assertGrantPatch(patch);
  const sql = query(db);
  const rows = await selectOauthClientRows(sql, clientId, !opts.dryRun);
  if (!rows.length) throw new GrantError('client_not_found', `No OAuth client found with id "${clientId}"`);
  if (!('grant_revision' in rows[0]) || !('takes_holders' in rows[0])) throw new GrantError('grant_schema_required', 'Run gbrain apply-migrations --yes before changing client grants');
  if (patch.privatePages !== undefined && !('private_pages' in rows[0])) throw new GrantError('grant_schema_required', 'Run gbrain apply-migrations --yes before changing the private-pages grant');
  if (patch.privateFacts !== undefined && !('private_facts' in rows[0])) throw new GrantError('grant_schema_required', 'Run gbrain apply-migrations --yes before changing the private-facts grant');
  if (patch.readShared !== undefined && !('read_shared_revision' in rows[0])) throw new GrantError('grant_schema_required', 'Run gbrain apply-migrations --yes before changing the read-shared switch');
  const before = grantFromRow(rows[0]);
  if (opts.expectedRevision !== undefined && before.revision !== opts.expectedRevision) {
    throw new GrantError('grant_conflict', `Grant changed (expected revision ${opts.expectedRevision}, current ${before.revision}); review a fresh preview`);
  }
  const wasWork = hasAnyWorkScope(before.scopes);
  const held = await heldMemoryLimits(sql, before);
  const current: ClientGrant = { ...before, ...held };
  if (wasWork) {
    current.profile = before.profile ?? held?.profile ?? null;
    current.allowedOperations = memoryOperationsOf(before.allowedOperations) ?? held?.allowedOperations ?? null;
    current.takesHolders = before.takesHolders ?? held?.takesHolders ?? null;
  }
  // Repair only fills missing pieces; explicitly changing a populated field
  // is a regrant. This prevents a profile default from replacing an old cap.
  const changes = Object.fromEntries(Object.entries(patch).filter(([key, value]) => {
    if (value === undefined) return false;
    if (!opts.repair || key === 'repairReasons') return true;
    if (!held && ([...MEMORY_LIMITS, ...MOVED_LIMITS] as readonly string[]).includes(key)) return false;
    const prior = before[key as keyof ClientGrant] ?? current[key as keyof ClientGrant];
    // Empty authority ceilings are deliberate deny-all, not missing data.
    // Only incomplete delegated tool/path bindings are fillable empty lists.
    return prior == null || ((key === 'boundTools' || key === 'delegatedSlugPrefixes') && Array.isArray(prior) && prior.length === 0);
  })) as GrantPatch;
  // Restoring delegation explicitly requested by repair may add only agent;
  // it never imports a profile's broader direct scopes or operation catalog.
  if (opts.repair && patch.scopes?.includes('agent') && before.repairReasons.length > 0) {
    changes.scopes = [...new Set([...before.scopes, 'agent'])];
  }
  const isWork = hasAnyWorkScope(changes.scopes ?? before.scopes);
  let after: ClientGrant = { ...current, ...movedLimits(before, current, isWork), ...changes, revision: before.revision + 1, repairReasons: [] };
  if (changes.sourceId != null && changes.sourcesNone === undefined) after.sourcesNone = false;
  after.boundBrainId = normalizeGrantBrain(after.boundBrainId);
  const statesLimits = MEMORY_LIMITS.some(key => changes[key] !== undefined);
  if (!held && (!isWork || statesLimits)) assertMemoryLimitsStated(before, changes);
  // What is set on the way to work, or on work, belongs to the work client. The record keeps what it had on memory.
  const memoryLimits = isWork && (held || statesLimits) ? { ...memoryLimitsOf(after), ...movedLimitsOf(wasWork ? held ?? after : before) } : null;
  after = storedClientGrant(after);
  if (after.sourcesNone === true && after.readShared === true && patch.readShared !== true) throw (await import('./read-shared.ts')).readSharedNoSourceRefusal('client', before.clientId);
  const { activeSourceIds, inactiveSources } = await readGrantSourceState(db, after, opts.includeInactiveSourceDiagnostics);
  try {
    validateClientGrant(after, {
      ...grantCatalog(), activeSourceIds, servingBrainId: opts.servingBrainId,
      ...(current.allowedOperations ? { retainedOperationNames: new Set(current.allowedOperations) } : {}),
    });
  } catch (error) {
    if (error instanceof GrantError && inactiveSources && (error.reasons.includes('source_inactive') || error.reasons.includes('read_source_inactive'))) {
      error.inactiveSources = inactiveSources;
    }
    throw error;
  }
  const limitsKept = !wasWork || !memoryLimits || JSON.stringify(memoryLimits) === JSON.stringify(held);
  if (limitsKept && JSON.stringify({ ...after, revision: before.revision }) === JSON.stringify(before)) {
    return { before, after: before, revision: before.revision, dryRun: opts.dryRun === true };
  }
  if (opts.dryRun) return { before, after, revision: before.revision, dryRun: true };
  await persistGrant(sql, before, after, opts.actor, opts.repair ? 'repair' : 'rescope', memoryLimits);
  if (wasWork !== isWork) await dropClientAuthorizations(sql, clientId);
  return { before, after, revision: after.revision, dryRun: false };
}

/**
 * A memory client's operation list names no work tool, so it would block all of them. It is cleared on the way to work,
 * with the profile that needs it and the takes holders. An empty list forbids everything and stays. On the way back to
 * memory they return from the record of that move, unless the work client got its own. A list of work tools stays behind.
 */
function movedLimits(before: ClientGrant, current: ClientGrant, toWork: boolean): Pick<ClientGrant, typeof MOVED_LIMITS[number]> {
  if (hasAnyWorkScope(before.scopes) === toWork) return movedLimitsOf(before);
  if (!toWork) return movedLimitsOf(current);
  return {
    profile: null,
    allowedOperations: before.allowedOperations?.length === 0 ? [] : null,
    takesHolders: before.takesHolders?.length === 0 ? [] : null,
  };
}

/** A client moving between memory and work starts over: nothing issued under the other kind of grant survives. */
async function dropClientAuthorizations(sql: SqlQuery, clientId: string): Promise<void> {
  await sql`DELETE FROM oauth_codes WHERE client_id = ${clientId}`;
  await sql`DELETE FROM oauth_tokens WHERE client_id = ${clientId}`;
  const [table] = await sql`SELECT to_regclass('oauth_refresh_rotations') IS NOT NULL AS ready`;
  if (table?.ready === true) await sql`DELETE FROM oauth_refresh_rotations WHERE client_id = ${clientId}`;
}

/**
 * #6202: whether a client already holds a code or token. A first consent is
 * offered and recorded only while it holds neither, so a client approved by a
 * server that predates the consent transition (revision still 0) never has its
 * source moved under tokens it already holds.
 */
export async function clientHoldsAuthorization(db: GrantDatabase, clientId: string): Promise<boolean> {
  const [row] = await query(db)`SELECT EXISTS (SELECT 1 FROM oauth_tokens WHERE client_id = ${clientId})
    OR EXISTS (SELECT 1 FROM oauth_codes WHERE client_id = ${clientId}) AS held`;
  return row?.held === true;
}

/**
 * #6202: the first owner consent of a self-registered client, run in the
 * caller's transaction beside the authorization-code insert. Always persists:
 * the revision moves 0 → 1 with an `action='consent'` audit row even when the
 * source is unchanged, so the client is never offered the choice again and a
 * second pending request fails its policy check. A new `sourceId` lands in
 * `source_id` + `federated_read`; nothing else in the grant changes. The
 * final grant is validated on every first consent, and its source is
 * share-locked and must be active, changed or not.
 */
export async function recordFirstConsentInTransaction(db: GrantDatabase, clientId: string, sourceId: string | undefined, actor: string): Promise<GrantMutationResult> {
  const sql = query(db);
  const rows = await sql`SELECT * FROM oauth_clients WHERE client_id = ${clientId} FOR UPDATE`;
  if (!rows.length) throw new GrantError('client_not_found', `No OAuth client found with id "${clientId}"`);
  if (!('grant_revision' in rows[0]) || !('takes_holders' in rows[0])) throw new GrantError('grant_schema_required', 'Run gbrain apply-migrations --yes before changing client grants');
  const before = grantFromRow(rows[0]);
  if (before.revision !== 0) throw new GrantError('grant_conflict', `Grant changed (expected revision 0, current ${before.revision}); review a fresh request`);
  if (await clientHoldsAuthorization(sql, clientId)) throw new GrantError('grant_conflict', 'The client already holds an authorization; review a fresh request');
  const after: ClientGrant = { ...before, revision: 1 };
  if (sourceId !== undefined && sourceId !== before.sourceId) Object.assign(after, { sourceId, federatedRead: [sourceId], sourcesNone: false });
  // Share-lock the final source through commit, so it cannot be archived between this check and the code insert.
  if (after.sourceId != null) {
    const [source] = await sql`SELECT archived FROM sources WHERE id = ${after.sourceId} FOR SHARE`;
    if (!source || source.archived === true) throw new GrantError('invalid_grant', 'Invalid client grant: source_inactive', ['source_inactive']);
  }
  const consentCtx = await grantValidationContext(db);
  validateClientGrant(after, {
    ...consentCtx,
    ...(before.allowedOperations ? { retainedOperationNames: new Set(before.allowedOperations) } : {}),
  });
  await persistGrant(sql, before, after, actor, 'consent');
  return { before, after, revision: 1, dryRun: false };
}

/** One UPDATE+audit statement: SQL-only provider callers get atomicity too. */
export async function persistGrant(sql: SqlQuery, before: ClientGrant, after: ClientGrant, actor: string, action: string, memoryLimits: HeldLimits | null = null): Promise<void> {
  const { assertScopeSourceGrant, clientGrantReads } = await import('../access/attest-sources.ts');
  const widened = clientGrantReads(after).filter(s => !clientGrantReads(before).includes(s));
  await assertScopeSourceGrant(sql, { kind: 'client', id: before.clientId }, widened, {
    privatePages: after.privatePages === 'granted_sources' && before.privatePages !== 'granted_sources',
    privateFacts: after.privateFacts === 'granted_sources' && before.privateFacts !== 'granted_sources', writeSource: after.sourcesNone === true ? null : after.sourceId ?? 'default',
  });
  const result = await sql`
    WITH updated AS (
      UPDATE oauth_clients SET
        scope = ${after.scopes.join(' ')}, source_id = ${after.sourceId},
        federated_read = ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(after.federatedRead)}::text::jsonb)),
        source_grant = ${after.sourcesNone === true ? 'none' : null},
        takes_holders = CASE WHEN ${after.takesHolders == null} THEN NULL ELSE ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(after.takesHolders ?? [])}::text::jsonb)) END,
        bound_slug_prefixes = CASE WHEN ${after.boundSlugPrefixes === null} THEN NULL ELSE ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(after.boundSlugPrefixes ?? [])}::text::jsonb)) END,
        allowed_operations = CASE WHEN ${after.allowedOperations === null} THEN NULL ELSE ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(after.allowedOperations ?? [])}::text::jsonb)) END,
        bound_tools = CASE WHEN ${after.boundTools === null} THEN NULL ELSE ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(after.boundTools ?? [])}::text::jsonb)) END,
        bound_source_id = ${after.boundSourceId}, bound_brain_id = ${after.boundBrainId},
        delegated_slug_prefixes = CASE WHEN ${after.delegatedSlugPrefixes === null} THEN NULL ELSE ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(after.delegatedSlugPrefixes ?? [])}::text::jsonb)) END,
        delegated_namespace = ${after.delegatedNamespace}, bound_max_concurrent = ${after.boundMaxConcurrent}, budget_usd_per_day = ${after.budgetUsdPerDay},
        surface = ${after.surface}, surface_set_by = ${after.surfaceSetBy}, token_ttl = ${after.tokenTtlSeconds},
        grant_profile = ${after.profile}, grant_revision = ${after.revision},
        grant_repair_reasons = ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(after.repairReasons)}::text::jsonb))
      WHERE client_id = ${before.clientId} AND grant_revision = ${before.revision}
      RETURNING client_id
    ), legacy_jobs AS (
      UPDATE minion_jobs j SET data = jsonb_set(j.data, '{__delegation_grant}', jsonb_build_object(
        'clientId', ${before.clientId}::text, 'sourceId', j.data->>'source_id',
        'brainId', ${before.boundBrainId}::text, 'tools', j.data->'allowed_tools',
        'slugPrefixes', CASE WHEN COALESCE(j.data->'allowed_slug_prefixes', '[]'::jsonb) NOT IN ('[]'::jsonb, 'null'::jsonb)
          THEN j.data->'allowed_slug_prefixes' ELSE '["wiki/agents/{job_id}/*"]'::jsonb END,
        'namespace', CASE WHEN COALESCE(j.data->'allowed_slug_prefixes', '[]'::jsonb) NOT IN ('[]'::jsonb, 'null'::jsonb) THEN 'prefixes' ELSE 'job' END,
        'readSources', CASE WHEN j.data->>'source_id' IN (SELECT jsonb_array_elements_text(${JSON.stringify(before.federatedRead)}::text::jsonb))
          THEN jsonb_build_array(j.data->>'source_id') ELSE '[]'::jsonb END,
        'scopes', ${JSON.stringify(before.scopes)}::text::jsonb,
        'allowedOperations', ${JSON.stringify(before.allowedOperations)}::text::jsonb,
        'maxConcurrent', ${before.boundMaxConcurrent}::integer, 'budgetUsdPerDay', ${before.budgetUsdPerDay}::text
      ))
      WHERE j.name = 'subagent' AND j.status IN ('waiting', 'active', 'waiting-children', 'delayed', 'paused')
        AND j.data->>'__owner_client_id' = ${before.clientId} AND NOT (j.data ? '__delegation_grant')
        AND EXISTS (SELECT 1 FROM updated)
      RETURNING j.id
    ), audited AS (
      INSERT INTO oauth_grant_audit (client_id, actor, action, revision, before_grant, after_grant)
      SELECT client_id, ${actor}, ${action}, ${after.revision}, ${JSON.stringify(before)}::text::jsonb, ${auditDocument(after, before, memoryLimits)}::text::jsonb FROM updated
      RETURNING client_id
    ) SELECT client_id FROM audited
  `;
  if (!result.length) throw new GrantError('grant_conflict', 'Client grant changed; review a fresh preview');
  await stampPrivateGrants(sql, before.clientId, after, before);
  await stampReadShared(sql, before.clientId, after.readShared === true, after.revision, before.readShared === true);
}

/** Stores the private-pages and private-facts grants beside the grant write. An unchanged one is not written, so a brain without its column (migration pending) is never touched. */
async function stampPrivateGrants(sql: SqlQuery, clientId: string, after: ClientGrant, before: Partial<ClientGrant>): Promise<void> {
  if ((after.privatePages ?? 'none') !== (before.privatePages ?? 'none')) {
    await sql`UPDATE oauth_clients SET private_pages = ${after.privatePages} WHERE client_id = ${clientId}`;
  }
  if ((after.privateFacts ?? 'none') !== (before.privateFacts ?? 'none')) {
    await sql`UPDATE oauth_clients SET private_facts = ${after.privateFacts} WHERE client_id = ${clientId}`;
  }
}

/**
 * GST-2898: re-stamp the client's read-shared switch at its new grant revision, or clear it, beside the grant write
 * that moved the revision. Skipped when the switch is off before and after, so a brain without the column (migration
 * pending) is never touched.
 */
export async function stampReadShared(sql: SqlQuery, clientId: string, on: boolean, revision: number, wasOn: boolean): Promise<void> {
  if (!on && !wasOn) return;
  await sql`UPDATE oauth_clients SET read_shared_revision = ${on ? revision : null} WHERE client_id = ${clientId}`;
}

export { GrantError, grantFromRow, validateClientGrant, delegationReasons, intersectGrantedScopes } from './model.ts';
export type { ClientGrant, GrantPatch, GrantProfileId, GrantValidationContext } from './model.ts';
export { resolveGrantProfile, grantCatalog, catalogProvenance, RENEWABLE_GRANT_TTL_SECONDS, STATIC_GRANT_TTL_SECONDS } from './profiles.ts';
export type { CatalogProvenance } from './profiles.ts';
