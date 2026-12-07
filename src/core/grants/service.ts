import type { BrainEngine } from '../engine.ts';
import type { OauthClientGrantInsert } from '../engine-sql/access-credentials.ts';
import type { OauthClientGrantPersist } from '../engine-sql/client-grants.ts';
import type { SqlQuery } from '../sql-query.ts';
import { GrantError, grantFromRow, normalizeGrantBrain, validateClientGrant, type ClientGrant, type GrantPatch, type GrantValidationContext } from './model.ts';
import { catalogProvenance, grantCatalog, type CatalogProvenance } from './profiles.ts';

export type GrantDatabase = BrainEngine | SqlQuery;

/**
 * The client's grant row. An engine reads it through the typed `readOauthClient` member (the same `SELECT *` on PGLite and
 * Postgres, and a store read on the Rust engine); a bare `SqlQuery` keeps the statement.
 */
export async function readClientGrant(db: GrantDatabase, clientId: string): Promise<ClientGrant> {
  const row: Record<string, unknown> | null = typeof db === 'function'
    ? (await db`SELECT * FROM oauth_clients WHERE client_id = ${clientId}`)[0] ?? null
    : await db.readOauthClient(clientId) as Record<string, unknown> | null;
  if (!row) throw new GrantError('client_not_found', `No OAuth client found with id "${clientId}"`);
  return grantFromRow(row);
}

/** The ids of the sources that are not archived: `listAllSources()` with no options is `archived IS NOT TRUE` (the column is NOT NULL). */
export async function grantValidationContext(db: GrantDatabase, servingBrainId?: string): Promise<GrantValidationContext> {
  const ids = typeof db === 'function'
    ? (await db`SELECT id FROM sources WHERE archived = false`).map(r => String(r.id))
    : (await db.listAllSources()).map(r => r.id);
  return { ...grantCatalog(), activeSourceIds: new Set(ids), servingBrainId };
}

export interface GrantMutationOptions {
  expectedRevision?: number;
  actor: string;
  repair?: boolean;
  dryRun?: boolean;
  servingBrainId?: string;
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
}

const operationSet = (ops: readonly string[]): string => JSON.stringify([...new Set(ops)].sort());

/**
 * The audit document for a grant write. A write that sets a new operation
 * snapshot records the catalog it was written against (`catalogProvenance`);
 * every other write leaves provenance with the audit row that wrote the snapshot.
 */
function auditDocument(after: ClientGrant, before: ClientGrant | null): string {
  const snapshotWritten = after.allowedOperations !== null
    && (before?.allowedOperations == null || operationSet(before.allowedOperations) !== operationSet(after.allowedOperations));
  return JSON.stringify(snapshotWritten ? { ...after, catalogProvenance: catalogProvenance() } : after);
}

/**
 * The catalog provenance of a client's CURRENT operation snapshot: the newest
 * audit row that recorded provenance, only while its snapshot is still the
 * grant's snapshot. Null for grants written before provenance existed, for a
 * snapshot changed without it, and when the audit table cannot be read.
 */
export async function readClientCatalogProvenance(db: GrantDatabase, clientId: string, snapshot: readonly string[]): Promise<CatalogProvenance | null> {
  try {
    // An engine reads the audit row through the typed member; a bare SqlQuery keeps the statement.
    const raw = typeof db === 'function'
      ? (await db`SELECT after_grant FROM oauth_grant_audit
      WHERE client_id = ${clientId} AND after_grant->'catalogProvenance' IS NOT NULL ORDER BY id DESC LIMIT 1`)[0]?.after_grant
      : await db.readLatestCatalogProvenanceAudit(clientId);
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
      SELECT client_id, ${actor}, 'register', ${grant.revision}, NULL, ${auditDocument(grant, null)}::text::jsonb FROM created
  `;
  await stampReadShared(sql, grant.clientId, grant.readShared === true, grant.revision, false);
}

/**
 * The engine-neutral row `BrainEngine.insertOauthClientGrant` writes: the same columns and audit row insertClientGrant
 * sends (engine-sql/access-credentials.ts CREDENTIAL_SQL.client_grant_insert is its text). The caller checks scope
 * sources first (assertScopeSourceGrant), as insertClientGrant does.
 */
export function clientGrantInsert(grant: ClientGrant, metadata: GrantClientMetadata, actor = 'operator'): OauthClientGrantInsert {
  return {
    client_id: grant.clientId, client_name: grant.clientName, client_secret_hash: metadata.secretHash,
    redirect_uris: metadata.redirectUris, grant_types: metadata.grantTypes, token_endpoint_auth_method: metadata.authMethod,
    client_id_issued_at: metadata.issuedAt, scope: grant.scopes.join(' '), source_id: grant.sourceId, federated_read: grant.federatedRead,
    bound_slug_prefixes: grant.boundSlugPrefixes, allowed_operations: grant.allowedOperations, bound_tools: grant.boundTools,
    bound_source_id: grant.boundSourceId, bound_brain_id: grant.boundBrainId, delegated_slug_prefixes: grant.delegatedSlugPrefixes,
    delegated_namespace: grant.delegatedNamespace, bound_max_concurrent: grant.boundMaxConcurrent, budget_usd_per_day: grant.budgetUsdPerDay,
    surface: grant.surface, surface_set_by: grant.surfaceSetBy, token_ttl: grant.tokenTtlSeconds, grant_profile: grant.profile,
    grant_revision: grant.revision, grant_repair_reasons: grant.repairReasons,
    audit: { actor, after_grant: auditDocument(grant, null) },
  };
}

/** Caller may supply a transaction engine; use the InTransaction export there. */
export async function rescopeClientGrant(engine: BrainEngine, clientId: string, patch: GrantPatch, opts: GrantMutationOptions): Promise<GrantMutationResult> {
  return engine.transaction(tx => rescopeClientGrantInTransaction(tx, clientId, patch, opts));
}

export async function rescopeClientGrantInTransaction(db: GrantDatabase, clientId: string, patch: GrantPatch, opts: GrantMutationOptions): Promise<GrantMutationResult> {
  assertGrantPatch(patch);
  const row = await lockedClientRow(db, clientId);
  if (!row) throw new GrantError('client_not_found', `No OAuth client found with id "${clientId}"`);
  if (!('grant_revision' in row) || !('takes_holders' in row)) throw new GrantError('grant_schema_required', 'Run gbrain apply-migrations --yes before changing client grants');
  if (patch.privatePages !== undefined && !('private_pages' in row)) throw new GrantError('grant_schema_required', 'Run gbrain apply-migrations --yes before changing the private-pages grant');
  if (patch.privateFacts !== undefined && !('private_facts' in row)) throw new GrantError('grant_schema_required', 'Run gbrain apply-migrations --yes before changing the private-facts grant');
  if (patch.readShared !== undefined && !('read_shared_revision' in row)) throw new GrantError('grant_schema_required', 'Run gbrain apply-migrations --yes before changing the read-shared switch');
  const before = grantFromRow(row);
  if (opts.expectedRevision !== undefined && before.revision !== opts.expectedRevision) {
    throw new GrantError('grant_conflict', `Grant changed (expected revision ${opts.expectedRevision}, current ${before.revision}); review a fresh preview`);
  }
  // Repair only fills missing pieces; explicitly changing a populated field
  // is a regrant. This prevents a profile default from replacing an old cap.
  const changes = Object.fromEntries(Object.entries(patch).filter(([key, value]) => {
    if (value === undefined) return false;
    if (!opts.repair || key === 'repairReasons') return true;
    const prior = before[key as keyof ClientGrant];
    // Empty authority ceilings are deliberate deny-all, not missing data.
    // Only incomplete delegated tool/path bindings are fillable empty lists.
    return prior == null || ((key === 'boundTools' || key === 'delegatedSlugPrefixes') && Array.isArray(prior) && prior.length === 0);
  })) as GrantPatch;
  // Restoring delegation explicitly requested by repair may add only agent;
  // it never imports a profile's broader direct scopes or operation catalog.
  if (opts.repair && patch.scopes?.includes('agent') && before.repairReasons.length > 0) {
    changes.scopes = [...new Set([...before.scopes, 'agent'])];
  }
  const after: ClientGrant = { ...before, ...changes, revision: before.revision + 1, repairReasons: [] };
  if (changes.sourceId != null && changes.sourcesNone === undefined) after.sourcesNone = false;
  after.boundBrainId = normalizeGrantBrain(after.boundBrainId);
  if (after.sourcesNone === true && after.readShared === true && patch.readShared !== true) throw (await import('./read-shared.ts')).readSharedNoSourceRefusal('client', before.clientId);
  const validationCtx = await grantValidationContext(db, opts.servingBrainId);
  validateClientGrant(after, {
    ...validationCtx,
    ...(before.allowedOperations ? { retainedOperationNames: new Set(before.allowedOperations) } : {}),
  });
  if (JSON.stringify({ ...after, revision: before.revision }) === JSON.stringify(before)) {
    return { before, after: before, revision: before.revision, dryRun: opts.dryRun === true };
  }
  if (opts.dryRun) return { before, after, revision: before.revision, dryRun: true };
  await persistGrant(db, before, after, opts.actor, opts.repair ? 'repair' : 'rescope');
  return { before, after, revision: after.revision, dryRun: false };
}

/** The client's whole row read FOR UPDATE in the caller's transaction: through the typed member on an engine, the statement on a bare SqlQuery. */
async function lockedClientRow(db: GrantDatabase, clientId: string): Promise<Record<string, unknown> | null> {
  if (typeof db !== 'function') return await db.readOauthClientForUpdate(clientId) as unknown as Record<string, unknown> | null;
  return (await db`SELECT * FROM oauth_clients WHERE client_id = ${clientId} FOR UPDATE`)[0] ?? null;
}

/**
 * #6202: whether a client already holds a code or token. A first consent is
 * offered and recorded only while it holds neither, so a client approved by a
 * server that predates the consent transition (revision still 0) never has its
 * source moved under tokens it already holds.
 */
export async function clientHoldsAuthorization(db: GrantDatabase, clientId: string): Promise<boolean> {
  if (typeof db !== 'function') return db.oauthClientHoldsAuthorization(clientId);
  const [row] = await db`SELECT EXISTS (SELECT 1 FROM oauth_tokens WHERE client_id = ${clientId})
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
  const row = await lockedClientRow(db, clientId);
  if (!row) throw new GrantError('client_not_found', `No OAuth client found with id "${clientId}"`);
  if (!('grant_revision' in row) || !('takes_holders' in row)) throw new GrantError('grant_schema_required', 'Run gbrain apply-migrations --yes before changing client grants');
  const before = grantFromRow(row);
  if (before.revision !== 0) throw new GrantError('grant_conflict', `Grant changed (expected revision 0, current ${before.revision}); review a fresh request`);
  if (await clientHoldsAuthorization(db, clientId)) throw new GrantError('grant_conflict', 'The client already holds an authorization; review a fresh request');
  const after: ClientGrant = { ...before, revision: 1 };
  if (sourceId !== undefined && sourceId !== before.sourceId) Object.assign(after, { sourceId, federatedRead: [sourceId], sourcesNone: false });
  // Share-lock the final source through commit, so it cannot be archived between this check and the code insert.
  if (after.sourceId != null) {
    const archived = typeof db === 'function'
      ? await db`SELECT archived FROM sources WHERE id = ${after.sourceId} FOR SHARE`.then(([source]) => source ? source.archived === true : null)
      : await db.readSourceArchivedForShare(after.sourceId);
    if (archived !== false) throw new GrantError('invalid_grant', `Source "${after.sourceId}" is not active; review a fresh request`);
  }
  const consentCtx = await grantValidationContext(db);
  validateClientGrant(after, {
    ...consentCtx,
    ...(before.allowedOperations ? { retainedOperationNames: new Set(before.allowedOperations) } : {}),
  });
  await persistGrant(db, before, after, actor, 'consent');
  return { before, after, revision: 1, dryRun: false };
}

/**
 * One UPDATE+audit statement: SQL-only provider callers get atomicity too. An engine writes it through the typed
 * `persistOauthClientGrant` member (the same statement on PGLite and Postgres, a store write on the Rust engine); a bare
 * SqlQuery keeps the statement, which engine-sql/client-grants.ts CLIENT_GRANT_SQL.persist carries byte for byte.
 */
export async function persistGrant(db: GrantDatabase, before: ClientGrant, after: ClientGrant, actor: string, action: string): Promise<void> {
  const { assertScopeSourceGrant, clientGrantReads } = await import('../access/attest-sources.ts');
  const widened = clientGrantReads(after).filter(s => !clientGrantReads(before).includes(s));
  await assertScopeSourceGrant(db, { kind: 'client', id: before.clientId }, widened, {
    privatePages: after.privatePages === 'granted_sources' && before.privatePages !== 'granted_sources',
    privateFacts: after.privateFacts === 'granted_sources' && before.privateFacts !== 'granted_sources', writeSource: after.sourcesNone === true ? null : after.sourceId ?? 'default',
  });
  if (typeof db !== 'function') {
    if (!await db.persistOauthClientGrant(grantPersist(before, after, actor, action))) throw new GrantError('grant_conflict', 'Client grant changed; review a fresh preview');
    await stampReadShared(db, before.clientId, after.readShared === true, after.revision, before.readShared === true);
    return;
  }
  const sql = db;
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
      SELECT client_id, ${actor}, ${action}, ${after.revision}, ${JSON.stringify(before)}::text::jsonb, ${auditDocument(after, before)}::text::jsonb FROM updated
      RETURNING client_id
    ) SELECT client_id FROM audited
  `;
  if (!result.length) throw new GrantError('grant_conflict', 'Client grant changed; review a fresh preview');
  if ((after.privatePages ?? 'none') !== (before.privatePages ?? 'none')) {
    await sql`UPDATE oauth_clients SET private_pages = ${after.privatePages} WHERE client_id = ${before.clientId}`;
  }
  if ((after.privateFacts ?? 'none') !== (before.privateFacts ?? 'none')) {
    await sql`UPDATE oauth_clients SET private_facts = ${after.privateFacts} WHERE client_id = ${before.clientId}`;
  }
  await stampReadShared(sql, before.clientId, after.readShared === true, after.revision, before.readShared === true);
}

/**
 * GST-2898: re-stamp the client's read-shared switch at its new grant revision, or clear it, beside the grant write
 * that moved the revision. Skipped when the switch is off before and after, so a brain without the column (migration
 * pending) is never touched.
 */
export async function stampReadShared(db: GrantDatabase, clientId: string, on: boolean, revision: number, wasOn: boolean): Promise<void> {
  if (!on && !wasOn) return;
  if (typeof db !== 'function') {
    await db.setOauthClientReadSharedRevision(clientId, on ? revision : null);
    return;
  }
  await db`UPDATE oauth_clients SET read_shared_revision = ${on ? revision : null} WHERE client_id = ${clientId}`;
}

function grantPersist(before: ClientGrant, after: ClientGrant, actor: string, action: string): OauthClientGrantPersist {
  return {
    client_id: before.clientId, expected_revision: before.revision, scope: after.scopes.join(' '), source_id: after.sourceId,
    federated_read: after.federatedRead, source_grant: after.sourcesNone === true ? 'none' : null, takes_holders: after.takesHolders ?? null,
    bound_slug_prefixes: after.boundSlugPrefixes, allowed_operations: after.allowedOperations, bound_tools: after.boundTools,
    bound_source_id: after.boundSourceId, bound_brain_id: after.boundBrainId, delegated_slug_prefixes: after.delegatedSlugPrefixes,
    delegated_namespace: after.delegatedNamespace, bound_max_concurrent: after.boundMaxConcurrent, budget_usd_per_day: after.budgetUsdPerDay,
    surface: after.surface, surface_set_by: after.surfaceSetBy, token_ttl: after.tokenTtlSeconds, grant_profile: after.profile,
    grant_revision: after.revision, grant_repair_reasons: after.repairReasons,
    legacy_jobs: { brain_id: before.boundBrainId, federated_read: before.federatedRead, scopes: before.scopes, allowed_operations: before.allowedOperations,
      max_concurrent: before.boundMaxConcurrent, budget_usd_per_day: before.budgetUsdPerDay },
    audit: { actor, action, before_grant: JSON.stringify(before), after_grant: auditDocument(after, before) },
    ...((after.privatePages ?? 'none') !== (before.privatePages ?? 'none') ? { private_pages: after.privatePages } : {}),
    ...((after.privateFacts ?? 'none') !== (before.privateFacts ?? 'none') ? { private_facts: after.privateFacts } : {}),
  };
}

export { GrantError, grantFromRow, validateClientGrant, delegationReasons, intersectGrantedScopes } from './model.ts';
export type { ClientGrant, GrantPatch, GrantProfileId, GrantValidationContext } from './model.ts';
export { resolveGrantProfile, grantCatalog, catalogProvenance, RENEWABLE_GRANT_TTL_SECONDS, STATIC_GRANT_TTL_SECONDS } from './profiles.ts';
export type { CatalogProvenance } from './profiles.ts';
