/**
 * token-mint.ts — legacy bearer-token mint/revoke for programmatic callers
 * (#4043 `gbrain bootstrap harness`; extracted from src/commands/auth.ts's
 * private logic, using the canonical hashToken/generateToken from utils.ts).
 *
 * Least-privilege by construction: scopes land in the original-schema
 * `access_tokens.scopes TEXT[]` column (structurally immune to the
 * permissions-object-replacement wipe class). F3: the grant lands in the
 * unified columns (source_grant, source_id, federated_read,
 * allowed_operations, takes_holders) with a `permissions` JSONB mirror for
 * older binaries; the federation grant is an array, element 0 = write floor.
 *
 * Rotation contract [C7]: mint FIRST, revoke the previous token BY ID only
 * after the new one is wired and smoke-tested. revokeLegacyTokenById never
 * touches same-name siblings — names are not unique and may belong to
 * hand-minted tokens.
 */

import type { BrainEngine } from './engine.ts';
import { MemberBindingRefused, verifiedMember } from './access/members.ts';
import { ALLOWED_SCOPES_LIST, assertAllowedScopes, hasAnyWorkScope, hasScope, workIsolatedScopes } from './scope.ts';
import { sqlQueryForEngine, type SqlQuery } from './sql-query.ts';
import { forgetWakePrincipal } from './wakeshift/forget.ts';
import { opError } from './ops/contract.ts';
import { generateToken, hashToken, isUndefinedColumnError } from './utils.ts';
import { GrantError, grantFromTokenRow, permissionsMirror, privatePagesFromColumn, tokenGrantColumnValues, tokenGrantFromPermissions, TOKEN_GRANT_COLUMNS, type GrantSources, type PrincipalGrant, type PrivatePagesGrant } from './grants/model.ts';

/** Canonical token-id shape — shared with the `auth revoke --id` CLI gate. */
export const TOKEN_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface MintLegacyTokenOpts {
  name: string;
  /** Per-token takes-holder allow-list; harness default ['world']. `[]` is stored as deny-all. */
  takesHolders: string[];
  /** Scope grant → the scopes TEXT[] column. Must be non-empty known scopes. */
  scopes: string[];
  /**
   * Federation grant → permissions.source_id (array; element 0 = write
   * floor). Omit for the historical default-source floor; `[]` is stored as
   * the explicit no-source grant.
   */
  sourceGrant?: string[];
  allowedOperations?: string[];
  /** GST-2898: also read every shared source, now and later. Needs a non-empty sourceGrant. */
  readShared?: boolean;
  /** A replacement token only: the limits that have no option of their own, by column. */
  limits?: TokenLimitColumns;
}

/** The `access_tokens` limits outside the grant columns, with their SQL type. */
const TOKEN_LIMIT_COLUMNS = {
  min_trust: 'text', member_id: 'text', may_act_for: 'text[]',
  attest_actor: 'text', attest_ops: 'text[]', attest_sources: 'text[]', attest_read: 'text',
} as const;
export type TokenLimitColumns = Partial<Record<keyof typeof TOKEN_LIMIT_COLUMNS, unknown>>;

export interface MintedLegacyToken {
  /** Plaintext token — shown/wired once, never stored. */
  token: string;
  /** Row id — the ONLY safe revocation key (names are not unique). */
  id: string;
  name: string;
  scopes: string[];
  /** Rotation only: operations this run would grant that the carried snapshot withheld. */
  withheldOperations?: string[];
  /** Rotation only (#8104): the replaced token's private-pages grant, which a rotation never carries. */
  uncarriedPrivatePages?: Exclude<PrivatePagesGrant, 'none'>;
  /** Rotation only: the replaced token's other `right` columns, which start empty (TOKEN_COLUMN_ROLES). */
  uncarriedRights?: string[];
}

/**
 * Mint a scoped legacy bearer token. Throws on unknown/empty scopes (typos
 * fail loudly at mint time — the verify path treats a filtered-empty array
 * as deny, so a silent bad write would brick the token, not widen it).
 */
export async function mintLegacyToken(
  engine: BrainEngine,
  opts: MintLegacyTokenOpts,
): Promise<MintedLegacyToken> {
  if (!opts.name || !opts.name.trim()) {
    throw new Error('token name is required');
  }
  if (opts.scopes.length === 0) {
    throw new Error(`token scopes must be a non-empty subset of: ${ALLOWED_SCOPES_LIST.join(', ')}`);
  }
  assertAllowedScopes(opts.scopes);
  if (opts.allowedOperations !== undefined) {
    const { operations } = await import('./operations.ts');
    const names = new Set(operations.filter(op => !op.localOnly).map(op => op.name));
    if (!Array.isArray(opts.allowedOperations) || opts.allowedOperations.some(name => !names.has(name))) {
      throw new Error('allowedOperations must contain only registered remote operation names');
    }
  }
  const token = generateToken('gbrain_');
  const sources: GrantSources = opts.sourceGrant === undefined ? { kind: 'default' }
    : opts.sourceGrant.length === 0 ? { kind: 'none' }
    : { kind: 'federated', writeSource: opts.sourceGrant[0], readSources: [...opts.sourceGrant] };
  const rows = await insertUnifiedToken(engine, {
    name: opts.name, tokenHash: hashToken(token), scopes: opts.scopes,
    grant: { sources, takesHolders: opts.takesHolders, allowedOperations: opts.allowedOperations === undefined ? null : [...new Set(opts.allowedOperations)] },
    readShared: opts.readShared === true,
    limits: opts.limits,
  });
  const id = rows[0]?.id;
  if (!id) throw new Error('token insert returned no id');
  return { token, id, name: opts.name, scopes: workIsolatedScopes(opts.scopes) };
}

/**
 * Insert a token born on the unified grant shape: the grant columns at
 * revision 1 plus the `permissions` JSONB mirror older binaries read
 * (`GRANT_MIRROR_WINDOW_ENDS`). A brain whose schema predates the columns
 * refuses with `migrations_pending` instead of writing a JSONB-only grant.
 * Scopes bind as a Postgres array literal through a TEXT param + ::text[]
 * (values are allowlisted); omitted scopes stay NULL (grandfathered full
 * access). The JSONB object binds as a raw object, exactly as executeRawJsonb
 * binds it (no double-encode).
 */
export async function insertUnifiedToken(engine: BrainEngine, opts: {
  name: string; tokenHash: string; scopes?: string[];
  grant: Pick<PrincipalGrant, 'sources' | 'allowedOperations' | 'takesHolders'>;
  /** GST-2898: born with the read-shared switch on (read_shared_revision = 1, the birth revision). */
  readShared?: boolean;
  limits?: TokenLimitColumns;
}): Promise<Array<{ id: string }>> {
  // As storedClientGrant (grants/model.ts): a work token is stored with no memory scope and no source.
  if (hasAnyWorkScope(opts.scopes)) opts = { ...opts, scopes: workIsolatedScopes(opts.scopes!), grant: { ...opts.grant, sources: { kind: 'none' } }, readShared: false };
  if (opts.readShared && (opts.grant.sources.kind === 'none' || opts.grant.sources.kind === 'default')) {
    throw new GrantError('invalid_grant', 'The read-shared switch needs a write source (a key with no source list already reads every shared source, and a --sources none key reads nothing). '
      + 'Ask the user which source the key writes to, then mint it with --sources <write-source> --read-shared on.', ['read_shared_needs_source']);
  }
  const scopes = opts.scopes === undefined ? null : `{${opts.scopes.join(',')}}`;
  const { assertScopeSourceGrant, sourcesOf } = await import('./access/attest-sources.ts');
  const reads = sourcesOf(opts.grant.sources).reads;
  const limits = Object.entries(TOKEN_LIMIT_COLUMNS).map(([column, type]) => ({ column, type, value: opts.limits?.[column as keyof TokenLimitColumns] })).filter(limit => limit.value != null);
  const insert = (db: BrainEngine) => db.executeRaw<{ id: string }>(
    `INSERT INTO access_tokens (name, token_hash, scopes, permissions, ${TOKEN_GRANT_COLUMNS.join(', ')}, grant_revision${opts.readShared ? ', read_shared_revision' : ''}${limits.map(limit => `, ${limit.column}`).join('')})
     VALUES ($1, $2, $3::text[], $4::jsonb, $5, $6, $7::text[], $8::text[], $9::text[], 1${opts.readShared ? ', 1' : ''}${limits.map((limit, i) => `, $${i + 10}::${limit.type}`).join('')})
     RETURNING id`,
    [opts.name, opts.tokenHash, scopes, permissionsMirror(opts.grant, {}), ...tokenGrantColumnValues(opts.grant), ...limits.map(limit => limit.value)],
  );
  try {
    // GST-1113: a grant reading a named source checks it and inserts in one transaction, under the source row locks.
    if (!reads.some(s => s !== 'default')) return await insert(engine);
    return await engine.transaction(async tx => {
      await assertScopeSourceGrant(tx, null, reads);
      return insert(tx);
    });
  } catch (e) {
    // isUndefinedColumnError also matches message-shaped variants: some
    // driver-wrapped errors drop the SQLSTATE code.
    if (['scopes', 'permissions', 'grant_revision', 'read_shared_revision', ...TOKEN_GRANT_COLUMNS].some(column => isUndefinedColumnError(e, column))) {
      throw opError('migrations_pending',
        'This brain is missing the access-token grant columns, so it cannot mint a token.',
        'Apply the pending schema migrations on the brain host, then mint the token again.',
        { why: 'Tokens are born on the unified grant columns; a brain whose schema predates them has not run its migrations.',
          fix: { argv: ['gbrain', 'apply-migrations', '--yes'], consent: [], actor: 'agent', requires_exclusive: true,
            why: 'Applies the pending schema migrations, including the token grant columns; no user decision needed.', verify: { argv: ['gbrain', 'doctor', '--json'] } } });
    }
    throw e;
  }
}

/**
 * Revoke exactly one token by row id. Returns false when no ACTIVE row with
 * that id exists (already revoked or never existed) — callers treat that as
 * already-done, not failure.
 */
export async function revokeLegacyTokenById(sql: SqlQuery, id: string): Promise<boolean> {
  if (!TOKEN_ID_RE.test(id)) {
    throw new Error(`not a token id (expected a UUID): ${id}`);
  }
  const rows = await sql`
    UPDATE access_tokens SET revoked_at = now()
    WHERE id = ${id}::uuid AND revoked_at IS NULL
    RETURNING 1 AS ok
  `;
  if (rows.length > 0) await forgetWakePrincipal(sql, { kind: 'legacy_token', id });
  return rows.length > 0;
}

/**
 * #5893 rotation carry-over: the grants a rotated harness token inherits from
 * the token it replaces. Takes holders and the source grant are carried as
 * stored, explicit empty lists included (an explicit `--source` on this run
 * wins over the stored source grant). A stored operation snapshot is carried
 * as stored, narrowed to the operations this run would grant, plus only the
 * operations a skills-policy change adds; `[]` stays `[]`. Operations new
 * since the snapshot are withheld (reported, never silently granted): widen
 * with `gbrain auth rescope --token <name> --refresh-operations`.
 *
 * F3: the prior grant is read from its `permissions` JSONB through the shared
 * parser. On a unified row that JSONB mirrors the columns. On a drifted row
 * (an older gbrain edited the JSONB after migration) the edit is the newest
 * operator intent, so rotation carries it, the same resolution as
 * `auth rescope --adopt-permissions`; the replacement is born unified and the
 * drifted row is revoked after the swap.
 */
export function carryLegacyGrant(priorRaw: unknown, fresh: {
  sourceGrant?: string[]; explicitSource: boolean; allowedOperations: string[]; policyAdded: string[];
}): { takesHolders: string[]; sourceGrant?: string[]; allowedOperations: string[]; withheldOperations: string[] } {
  const prior = tokenGrantFromPermissions(priorRaw);
  const takesHolders = prior.takesHolders ?? ['world'];
  const stored = prior.sources;
  const storedSource = stored.kind === 'default' ? undefined : stored.kind === 'none' ? []
    : stored.kind === 'scalar' ? [stored.writeSource] : stored.readSources;
  const sourceGrant = fresh.explicitSource ? fresh.sourceGrant : storedSource;
  const priorOps = prior.allowedOperations ?? undefined;
  if (priorOps === undefined) return { takesHolders, sourceGrant, allowedOperations: fresh.allowedOperations, withheldOperations: [] };
  const allowedOperations = priorOps.length === 0 ? [] : [...new Set([
    ...priorOps.filter(op => fresh.allowedOperations.includes(op)), ...fresh.policyAdded,
  ])].sort();
  return { takesHolders, sourceGrant, allowedOperations,
    withheldOperations: fresh.allowedOperations.filter(op => !allowedOperations.includes(op)) };
}

/**
 * #8104: an active token's private-pages grant. Rotation does not carry it (the replacement starts at `none`), so the
 * harness names the rescope that grants it again. `none` when the token is gone or the brain predates the column.
 */
export async function readActiveTokenPrivatePages(engine: BrainEngine, id: string): Promise<PrivatePagesGrant> {
  if (!TOKEN_ID_RE.test(id)) return 'none';
  try {
    const [row] = await engine.executeRaw<{ private_pages: unknown }>(
      'SELECT private_pages FROM access_tokens WHERE id = $1::uuid AND revoked_at IS NULL', [id]);
    return privatePagesFromColumn(row?.private_pages);
  } catch (e) {
    if (isUndefinedColumnError(e, 'private_pages')) return 'none';
    throw e;
  }
}

/** #8104: the note a rotation prints beside the withheld-operations note when the replaced token had a private-pages grant. */
export function uncarriedPrivatePagesNote(name: string, mode: Exclude<PrivatePagesGrant, 'none'>): string {
  return `token ${name}: private-pages grant not carried; run \`gbrain auth rescope --token ${name} --private-pages ${mode.replace('_', '-')}\` to grant it again.`;
}

/**
 * Every column of `access_tokens` and what a new token that replaces an old one does with it: `limit` is copied (it
 * says what the token may do), `right` starts empty and is reported (it only ever opens more), `own` belongs to the one
 * row. A column missing here fails test/bootstrap-damaged-record.test.ts, so a limit added later cannot be left behind.
 */
export const TOKEN_COLUMN_ROLES: Readonly<Record<string, 'own' | 'limit' | 'right'>> = {
  id: 'own', name: 'own', token_hash: 'own', created_at: 'own', last_used_at: 'own', revoked_at: 'own', grant_revision: 'own',
  scopes: 'limit', permissions: 'limit', source_grant: 'limit', source_id: 'limit', federated_read: 'limit', allowed_operations: 'limit',
  takes_holders: 'limit', read_shared_revision: 'limit', min_trust: 'limit', member_id: 'limit', may_act_for: 'limit',
  attest_actor: 'limit', attest_ops: 'limit', attest_sources: 'limit', attest_read: 'limit',
  private_pages: 'right', private_facts: 'right', reads_unscoped: 'right',
};

/** The stored row of a token, revoked or not, by its id or by its secret; undefined when the brain does not have it. */
export async function readStoredToken(engine: BrainEngine, ref: { id: string } | { bearer: string }): Promise<Record<string, unknown> | undefined> {
  const [row] = await engine.executeRaw<Record<string, unknown>>('SELECT * FROM access_tokens WHERE id::text = $1 OR token_hash = $1',
    ['id' in ref ? ref.id.toLowerCase() : hashToken(ref.bearer)]);
  return row;
}

/** A stored token whose limits cannot be taken over; the message says why and what settles it. */
export class TokenLimitsUnreadable extends Error {
  constructor(row: Record<string, unknown>, problem: string, repair: string) {
    super(`Token ${row.id} ${problem}. ` + (row.revoked_at == null ? `${repair} Then run this again.`
      : 'It is revoked, so its settings cannot be changed: make a token with gbrain auth create <name> and the settings you want, then run this again with --token <that token>.'));
  }
}

/**
 * Mint the token that takes over from a stored one: every `limit` column comes from that row, and only what this run
 * names (`explicitSource`, the operations and scope a skills-policy change adds) replaces its one limit. A revoked row
 * counts too: the new token gets what the old one could do, never more.
 */
export async function mintReplacementToken(engine: BrainEngine, prior: Record<string, unknown>, fresh: {
  name: string; scopes: string[]; sourceGrant?: string[]; explicitSource: boolean; allowedOperations: string[]; policyAdded: string[];
}): Promise<MintedLegacyToken> {
  await assertTokenLimitsReadable(engine, prior);
  const grant = grantFromTokenRow(prior);
  const { withheldOperations, ...carried } = carryLegacyGrant(prior.permissions, fresh);
  const scopes = fresh.scopes.filter(scope => hasScope(grant.scopes, scope) || (scope === 'skills_member_self' && fresh.policyAdded.length > 0));
  const minted = await mintLegacyToken(engine, { name: fresh.name, scopes, ...carried,
    readShared: grant.readShared === true && !fresh.explicitSource && (carried.sourceGrant?.length ?? 0) > 0,
    limits: prior });
  const uncarriedRights = [
    ...(grant.privateFacts === 'granted_sources' ? ['private facts (--private-facts granted-sources)'] : []),
    ...(prior.reads_unscoped != null ? ['reading for nobody in particular (--reads-unscoped --yes)'] : []),
  ];
  return { ...minted, withheldOperations, ...(uncarriedRights.length ? { uncarriedRights } : {}),
    ...(grant.privatePages !== 'none' ? { uncarriedPrivatePages: grant.privatePages } : {}) };
}

/** Throws TokenLimitsUnreadable when a stored row does not fully say what its token may do, or names a member who is gone. */
export async function assertTokenLimitsReadable(engine: BrainEngine, row: Record<string, unknown>): Promise<void> {
  const rescope = `gbrain auth rescope --id ${row.id}`;
  if (tokenGrantFromPermissions(row.permissions).malformed) {
    throw new TokenLimitsUnreadable(row, 'has damaged settings', `Set them again with ${rescope} ${row.source_grant == null ? '--sources <ids> --takes-holders world --operations <op1,op2,...>' : '--adopt-columns'}.`);
  }
  const { scopes } = grantFromTokenRow(row);
  if (!hasScope(scopes, 'read') && !hasScope(scopes, 'write')) {
    throw new TokenLimitsUnreadable(row, 'can neither read nor write', `Set what it may do with ${rescope} --scopes read (or read,write).`);
  }
  try {
    await verifiedMember(sqlQueryForEngine(engine), row.member_id);
  } catch (e) {
    if (!(e instanceof MemberBindingRefused)) throw e;
    throw new TokenLimitsUnreadable(row, `belongs to member "${e.memberId}", which is ${e.reason === 'malformed' ? 'not a valid member id' : e.reason}`,
      (e.reason === 'disabled' ? `Enable the member with gbrain access member enable ${e.memberId}, or choose` : 'Choose') + ` another one with ${rescope} --member <id>.`);
  }
}

/** One line: what a freshly minted token may do. */
export function describeTokenLimits(row: Record<string, unknown>): string {
  const grant = grantFromTokenRow(row);
  const s = grant.sources;
  const sources = s.kind === 'default' ? 'no source list (the default and every shared source)' : s.kind === 'none' ? 'none' : s.kind === 'scalar' ? s.writeSource : s.readSources.join(', ');
  const list = (value: unknown) => Array.isArray(value) && value.length ? value.join(', ') : 'none';
  return `${hasScope(grant.scopes, 'write') ? 'can read and write' : hasScope(grant.scopes, 'read') ? 'read-only' : 'cannot read'}; sources: ${sources}${grant.readShared ? ', plus every shared source' : ''}; `
    + `operations: ${grant.allowedOperations === null ? 'all' : grant.allowedOperations.length}; takes marked: ${list(grant.takesHolders ?? ['world'])}; `
    + `trust floor: ${row.min_trust ?? 'none'}; member: ${row.member_id ?? 'none'}${row.may_act_for == null ? '' : `; may act for: ${list(row.may_act_for)}`}${row.attest_actor == null ? '' : `; names callers for: ${row.attest_actor}${row.attest_read == null ? '' : ` (reads as ${row.attest_read})`}`}`;
}
