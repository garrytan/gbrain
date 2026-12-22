/**
 * Pure cross-process library authorization & principal-intersection logic (D3).
 *
 * Security invariants:
 * - Zero in-process grant caching: every call reads live `libraries` + `library_grants`
 *   rows from the database so cross-process `revoke` or `disconnect` takes effect immediately.
 * - Single-user local stdio MCP (`remote !== false`, `transport === 'stdio'`, `!access.restricted`,
 *   no `on_behalf_of` audience) is authorized for attached local libraries (Round 2 #2 refinement)
 *   so solo Claude Code / Codex users never suffer silent library lockout.
 * - Multi-tenant / HTTP / restricted brains enforce exact principal grants; `on_behalf_of`
 *   computes strict intersection across ALL audience members AND the calling credential, failing
 *   closed for guests, unbound credentials, or disabled members.
 * - Unknown, revoked, or disconnected libraries collapse to an indistinguishable empty/not-found
 *   result (zero existence oracle).
 */
import type { BrainEngine } from '../engine.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { appliesRemoteReadPolicy, currentCallerAccess } from '../search/private-visibility.ts';
import { isMissingSchemaObject } from '../utils.ts';
import type { AuthInfo, OperationContext } from '../ops/contract.ts';
import {
  selectActiveLibraryGrantsForIds,
  selectAllLibraries,
  type RawLibraryGrantRow,
  type RawLibraryRow,
} from '../engine-sql/libraries.ts';
import type { LibraryPinToken, LibraryRecord } from './types.ts';

export type LibraryVisibilityScope = 'private' | 'shared' | 'grant_only';

export interface LibraryCallerDescriptor {
  isTrustedLocalCli: boolean;
  isUnrestrictedLocalStdio: boolean;
  /** Every principal set that MUST independently hold access (length > 1 for multi-member on_behalf_of). */
  requiredPrincipalSets: string[][];
  isOwner: boolean;
  /** Whether the owner's connection was limited to part of the brain, asked only when a library is attached: it then opens only libraries granted to it. */
  narrowedOwner?: () => Promise<boolean>;
  restricted: boolean;
  /** The reader is a token or another person, not the host's own session: losing access can then leave the host's untouched. */
  overConnection?: boolean;
}

function toIsoString(v: unknown): string {
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'string') return v;
  return new Date().toISOString();
}

export function rowToLibraryRecord(row: RawLibraryRow): LibraryRecord {
  const meta = typeof row.metadata_json === 'string'
    ? (JSON.parse(row.metadata_json) as Record<string, unknown>)
    : ((row.metadata_json as Record<string, unknown> | null) ?? {});
  return {
    library_id: row.library_id,
    library_slug: row.library_slug,
    title: row.title,
    backend: row.backend,
    endpoint: row.endpoint,
    region: row.region,
    bucket: row.bucket,
    prefix: row.prefix,
    local_path: row.local_path,
    credential_ref: row.credential_ref,
    adapter_id: row.adapter_id,
    manifest_path: row.manifest_path,
    status: row.status,
    access_epoch: Number(row.access_epoch),
    disconnect_epoch: Number(row.disconnect_epoch),
    active_snapshot_id: row.active_snapshot_id,
    metadata_json: meta,
    attached_at: toIsoString(row.attached_at),
    updated_at: toIsoString(row.updated_at),
    disconnected_at: row.disconnected_at ? toIsoString(row.disconnected_at) : null,
  };
}

export function visibilityScopeOf(lib: LibraryRecord): LibraryVisibilityScope {
  const raw = lib.metadata_json?.visibility_scope;
  if (raw === 'shared' || raw === 'grant_only' || raw === 'private') return raw;
  return 'private';
}

function authPrincipals(auth?: AuthInfo): string[] {
  const out: string[] = [];
  if (auth?.member?.id) {
    out.push(`member:${auth.member.id}`);
    for (const g of auth.member.groups ?? []) out.push(`group:${g}`);
  }
  const p = auth?.principal;
  if (p?.kind && p.id) out.push(`${p.kind}:${p.id}`, `client:${p.id}`);
  // Only the durable id names a credential: over HTTP a bearer token's clientId is its display name, which another token can reuse.
  else if (auth?.clientId) out.push(`client:${auth.clientId}`);
  return [...new Set(out)];
}

/**
 * Derive the caller descriptor from OperationContext + live AsyncLocalStorage CallerAccess.
 */
export function resolveLibraryCaller(ctx: Parameters<typeof libraryCaller>[0]): LibraryCallerDescriptor {
  const caller = libraryCaller(ctx);
  const access = currentCallerAccess();
  const host = caller.isTrustedLocalCli || (ctx.transport === 'stdio' && !ctx.auth && !access.audience?.length && !access.actor);
  return host ? caller : { ...caller, overConnection: true };
}

function libraryCaller(
  ctx: Pick<OperationContext, 'remote' | 'auth'> & {
    transport?: string;
    stdioMember?: string;
    enforcedMember?: boolean;
    narrowedOwner?: () => Promise<boolean>;
    readMode?: 'scope' | 'person' | null;
    callerPrincipals?: readonly string[];
    explicitPrincipals?: readonly string[];
  },
): LibraryCallerDescriptor {
  if (ctx.explicitPrincipals && ctx.explicitPrincipals.length > 0) {
    return {
      isTrustedLocalCli: false,
      isUnrestrictedLocalStdio: false,
      requiredPrincipalSets: [[...ctx.explicitPrincipals]],
      isOwner: false,
      restricted: true,
    };
  }

  // Attested scope reads deliberately strip member identity and never bypass library grants.
  if (ctx.readMode === 'scope') {
    return {
      isTrustedLocalCli: false,
      isUnrestrictedLocalStdio: false,
      requiredPrincipalSets: [[]],
      isOwner: false,
      restricted: true,
    };
  }

  // Respect local CLI --as <member> preview (applyRemoteReadPolicy: true) instead of short-circuiting.
  if (!appliesRemoteReadPolicy(ctx.remote)) {
    return {
      isTrustedLocalCli: true,
      isUnrestrictedLocalStdio: false,
      requiredPrincipalSets: [],
      isOwner: true,
      restricted: false,
    };
  }

  const access = currentCallerAccess();
  const hasAudience = Array.isArray(access.audience) && access.audience.length > 0;
  const hasActor = Boolean(access.actor);
  const isStrictScoped = access.strictScopedPrivacy === true || access.labelledOnly === true;
  // Fail closed whenever access.restricted is true (including unwrapped default currentCallerAccess()),
  // when remotePolicy restricts access or declares an owner/multi-user/unknown brain (even during grace),
  // or when applyRemoteReadPolicy is set.
  const hasConfiguredPolicy =
    access.restricted === true
    || access.applyRemoteReadPolicy === true
    || (access.remotePolicy !== null && (
      access.remotePolicy.restricted === true
      || Boolean(access.remotePolicy.ownerMember)
      || access.remotePolicy.serves?.several === true
      || access.remotePolicy.servesUnknown === true
    ));
  const hasBoundStdioContext = Boolean(ctx.stdioMember) || ctx.enforcedMember === true;

  // Single-user local stdio MCP ONLY when transport is explicitly 'stdio', no HTTP/token auth,
  // no --stdio-member / GBRAIN_ENFORCED_MEMBER, no access restrictions / owner_member, no --as preview,
  // no audience/actor, and not strictly scoped. Disabled --stdio-member fails closed here!
  const isUnrestrictedStdio =
    ctx.transport === 'stdio'
    && !ctx.auth
    && !hasBoundStdioContext
    && !hasConfiguredPolicy
    && !hasAudience
    && !hasActor
    && !isStrictScoped
    && access.identity.length === 0;

  if (isUnrestrictedStdio) {
    return {
      isTrustedLocalCli: false,
      isUnrestrictedLocalStdio: true,
      requiredPrincipalSets: [],
      isOwner: access.owner === true,
      restricted: false,
    };
  }

  // Multi-tenant / HTTP / restricted / on_behalf_of: strict intersection sets.
  // CRITICAL: audienceCallerAccess stores single-entry on_behalf_of in access.identity and sets
  // audienceIdentities = [] when identities.length <= 1, so NEVER merge access.identity into authSet!
  const authSet = authPrincipals(ctx.auth);
  if (hasAudience) {
    if (access.audience!.includes('guest')) {
      return {
        isTrustedLocalCli: false,
        isUnrestrictedLocalStdio: false,
        requiredPrincipalSets: [[]],
        isOwner: false,
        restricted: true,
      };
    }
    const sets: string[][] = access.audienceIdentities.length > 0
      ? access.audienceIdentities.map((ids) => [...ids])
      : (access.audience!.length === 1 && access.identity.length > 0 ? [[...access.identity]] : [[]]);
    if (!access.owner) {
      if (ctx.auth) {
        sets.push(authSet);
      } else if (ctx.callerPrincipals && ctx.callerPrincipals.length > 0) {
        sets.push([...ctx.callerPrincipals]);
      } else {
        sets.push([]);
      }
    }
    return {
      isTrustedLocalCli: false,
      isUnrestrictedLocalStdio: false,
      requiredPrincipalSets: sets,
      isOwner: access.owner === true && !isStrictScoped && access.audience!.length === 1 && access.identity.length > 0,
      restricted: true,
    };
  }

  if (hasActor) {
    const actorSet = [...access.identity];
    const sets = ctx.auth ? [actorSet, authSet] : [actorSet];
    return {
      isTrustedLocalCli: false,
      isUnrestrictedLocalStdio: false,
      requiredPrincipalSets: sets,
      isOwner: false,
      restricted: true,
    };
  }

  const callerSet = [...new Set([...access.identity, ...authSet, ...(ctx.callerPrincipals ?? [])])];
  const isUnscopedOwner =
    access.owner === true
    && !isStrictScoped
    && ctx.enforcedMember !== true
    && access.applyRemoteReadPolicy !== true;
  return {
    isTrustedLocalCli: false,
    isUnrestrictedLocalStdio: false,
    requiredPrincipalSets: [callerSet],
    isOwner: isUnscopedOwner,
    ...(isUnscopedOwner && ctx.narrowedOwner ? { narrowedOwner: ctx.narrowedOwner } : {}),
    restricted: isUnscopedOwner
      ? false
      : (access.restricted === true || isStrictScoped || hasBoundStdioContext || access.applyRemoteReadPolicy === true),
  };
}

export function resolveRoomLibraryCaller(access: {
  owner?: boolean;
  audience?: readonly string[] | null;
  audienceIdentities?: readonly (readonly string[])[];
  identity?: readonly string[];
}): LibraryCallerDescriptor {
  if (access.owner === true) {
    return {
      isTrustedLocalCli: false,
      isUnrestrictedLocalStdio: false,
      requiredPrincipalSets: [access.identity ? [...access.identity] : []],
      isOwner: true,
      restricted: false,
    };
  }
  const aud = access.audience ?? [];
  if (aud.includes('guest')) {
    return {
      isTrustedLocalCli: false,
      isUnrestrictedLocalStdio: false,
      requiredPrincipalSets: [[]],
      isOwner: false,
      restricted: true,
    };
  }
  const sets: string[][] = access.audienceIdentities && access.audienceIdentities.length > 0
    ? access.audienceIdentities.map((ids) => [...ids])
    : (aud.length <= 1 && access.identity && access.identity.length > 0 ? [[...access.identity]] : [[]]);
  return {
    isTrustedLocalCli: false,
    isUnrestrictedLocalStdio: false,
    requiredPrincipalSets: sets,
    isOwner: false,
    restricted: true,
  };
}

function principalSetSatisfiesGrants(
  principals: readonly string[],
  activeGrants: readonly RawLibraryGrantRow[],
): boolean {
  if (principals.length === 0) return false;
  const grantedSet = new Set(activeGrants.filter((g) => !g.revoked_at).map((g) => g.principal));
  for (const p of principals) {
    if (grantedSet.has(p)) return true;
  }
  return false;
}

/**
 * Evaluate live DB authorization for every attached library.
 * Always reads fresh DB state (zero in-process grant cache).
 */
export async function resolveAuthorizedLibraries(
  engine: Pick<BrainEngine, 'executeRaw'>,
  caller: LibraryCallerDescriptor,
  opts?: { requestedSlugs?: readonly string[] },
): Promise<LibraryRecord[]> {
  let rows: RawLibraryRow[];
  try {
    rows = await selectAllLibraries(engine);
  } catch (err) { // silent-read-ok: pre-v360 schemas lack the libraries table
    rethrowCapabilityRefusal(err);
    if (isMissingSchemaObject(err, 'table', ['libraries'])) return [];
    throw err;
  }

  const slugFilter = opts?.requestedSlugs && opts.requestedSlugs.length > 0
    ? new Set(opts.requestedSlugs)
    : null;

  const candidates = rows
    .filter((r) => r.status === 'attached')
    .filter((r) => !slugFilter || slugFilter.has(r.library_slug));
  if (candidates.length === 0) return [];

  const opensAsOwner = caller.isOwner && !caller.restricted && !await caller.narrowedOwner?.();
  const needGrantCheck: LibraryRecord[] = [];
  const authorized: LibraryRecord[] = [];
  for (const row of candidates) {
    const lib = rowToLibraryRecord(row);
    const vis = visibilityScopeOf(lib);
    if (caller.isTrustedLocalCli) {
      authorized.push(lib);
      continue;
    }
    if (caller.isUnrestrictedLocalStdio && vis !== 'grant_only') {
      authorized.push(lib);
      continue;
    }
    if (opensAsOwner && vis !== 'grant_only') {
      authorized.push(lib);
      continue;
    }
    needGrantCheck.push(lib);
  }

  if (needGrantCheck.length > 0 && caller.requiredPrincipalSets.length > 0) {
    const grantsByLib = await selectActiveLibraryGrantsForIds(
      engine,
      needGrantCheck.map((l) => l.library_id),
    );
    for (const lib of needGrantCheck) {
      const activeGrants = grantsByLib.get(lib.library_id) ?? [];
      if (caller.requiredPrincipalSets.every((pset) => principalSetSatisfiesGrants(pset, activeGrants))) {
        authorized.push(lib);
      }
    }
  }

  return authorized;
}

/**
 * Filter caller-supplied library_pins against currently authorized libraries & epochs.
 */
export function filterAuthorizedLibraryPins(
  pins: readonly LibraryPinToken[] | undefined,
  authorizedLibraries: readonly LibraryRecord[],
): LibraryPinToken[] {
  if (!pins || pins.length === 0) return [];
  const bySlug = new Map(authorizedLibraries.map((l) => [l.library_slug, l]));
  return pins.filter((pin) => {
    const lib = bySlug.get(pin.library_slug);
    if (!lib) return false;
    if (pin.grant_epoch !== undefined && pin.grant_epoch < lib.access_epoch) {
      return false;
    }
    return true;
  });
}

/**
 * Compute deterministic authorization fingerprint for ContextEngine TurnMemory / prompt-cache invalidation.
 */
export function libraryAccessFingerprint(authorizedLibraries: readonly LibraryRecord[]): string {
  if (authorizedLibraries.length === 0) return 'none';
  return authorizedLibraries
    .map((l) => `${l.library_slug}@${l.access_epoch}:${l.disconnect_epoch}:${l.active_snapshot_id ?? ''}`)
    .sort()
    .join('|');
}
