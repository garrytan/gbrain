import { operations } from '../operations.ts';
import { BRAIN_TOOL_ALLOWLIST } from '../minions/tools/brain-allowlist.ts';
import { hasAnyWorkScope, operationScopesAllowed } from '../scope.ts';
import { opAllowedForBoundClient } from '../ops/context.ts';
import { addedOnlyByName } from '../ops/execution-prerequisites.ts';
import { GrantError, type ClientGrant, type GrantPatch, type GrantProfileId, type GrantValidationContext, type MemoryLimits } from './model.ts';
import { VERSION } from '../../version.ts';
import { INSTALL_SURFACE_SET_BY } from '../../mcp/surface.ts';

export const RENEWABLE_GRANT_TTL_SECONDS = 3600;

/** Harness and bot profiles: a new grant calls the full surface and lists the memory verbs (INSTALL_SURFACE_SET_BY). */
const VERBS_LISTED_PROFILES: ReadonlySet<GrantProfileId> = new Set(['memory-reader', 'memory-writer', 'coding-agent']);
export const STATIC_GRANT_TTL_SECONDS = 30 * 24 * 3600;

export function grantCatalog(): Pick<GrantValidationContext, 'operationNames' | 'delegateToolNames'> {
  return {
    operationNames: new Set(operations.filter(op => !op.localOnly).map(op => op.name)),
    // The local worker allowlist includes files helpers that are not confined
    // by a remote source grant. Local-only operations never enter remote grants.
    delegateToolNames: new Set(operations.filter(op => !op.localOnly && BRAIN_TOOL_ALLOWLIST.has(op.name)).map(op => op.name)),
  };
}

/**
 * The operation catalog an operation snapshot was written against. Stored on
 * the grant's audit record when a snapshot is written, so a later diagnosis can
 * tell operations added after the snapshot from ones left out of it. Grants
 * written before this existed have none, and none is ever synthesized for them.
 */
export interface CatalogProvenance { version: 1; gbrain_version: string; operations: string[] }

export function catalogProvenance(): CatalogProvenance {
  return { version: 1, gbrain_version: VERSION, operations: [...grantCatalog().operationNames].sort() };
}

/** The executor profile's read operations: its explicit snapshot is these plus every executor-scoped op. */
export const EXECUTOR_READ_OPERATIONS: ReadonlySet<string> = new Set(['list_maintenance_phases', 'search', 'query', 'get_page', 'get_backlinks', 'sources_list']);

/**
 * Explicit profile application is a regrant; ordinary repair does not call this.
 * For an existing client, `heldLimits` is what it is limited to on memory (`heldMemoryLimits`), null when unknown.
 */
export function resolveGrantProfile(opts: {
  profile: GrantProfileId;
  sourceId?: string | null;
  federatedRead?: string[];
  boundSlugPrefixes?: string[] | null;
  delegatedSlugPrefixes?: string[] | null;
  boundTools?: string[];
  delegatedNamespace?: 'prefixes' | 'job';
  staticToken?: boolean;
  existing?: ClientGrant;
  heldLimits?: MemoryLimits | null;
}): GrantPatch {
  const scopes = {
    'memory-reader': ['read'], 'memory-writer': ['read', 'write'],
    'coding-agent': ['read', 'write'], operator: ['admin'],
    'delegating-agent': ['read', 'write', 'agent'], full: ['admin', 'agent'],
    executor: ['read', 'executor'], // an external executor (docs/guides/external-executor.md)
  }[opts.profile];
  if (!scopes) throw new GrantError('invalid_grant', `Unknown profile: ${opts.profile}`);
  const delegated = scopes.includes('agent');
  const fromWork = !!opts.existing && hasAnyWorkScope(opts.existing.scopes);
  const held = fromWork ? opts.heldLimits : opts.existing;
  if (fromWork && !opts.sourceId) throw new GrantError('invalid_grant', 'A client limited to work has no source. State which one it should use on memory: --source <id>');
  const sourceId = opts.sourceId ?? opts.existing?.sourceId ?? 'default';
  if (delegated && !(opts.boundTools ?? held?.boundTools)?.length) throw new GrantError('invalid_grant', 'Delegating profiles require explicit non-empty --bound-tools');
  const directPrefixes = opts.boundSlugPrefixes !== undefined ? opts.boundSlugPrefixes : held?.boundSlugPrefixes ?? null;
  if (opts.profile === 'coding-agent' && !directPrefixes?.length) throw new GrantError('invalid_grant', 'coding-agent requires an explicit isolated write namespace');
  const allowedOperations = operations.filter(op => !op.localOnly
    && operationScopesAllowed(scopes, op)
    && (!addedOnlyByName(op.name) || !!opts.existing?.allowedOperations?.includes(op.name))
    && opAllowedForBoundClient({ boundSlugPrefixes: directPrefixes ?? undefined }, op)
    && (opts.profile !== 'executor' || op.scope === 'executor' || EXECUTOR_READ_OPERATIONS.has(op.name))).map(op => op.name).sort();
  const grant: GrantPatch = {
    profile: opts.profile, scopes, sourceId,
    federatedRead: opts.federatedRead ?? opts.existing?.federatedRead ?? [sourceId],
    boundSlugPrefixes: directPrefixes, allowedOperations,
    surface: opts.profile === 'delegating-agent' ? 'starter' : 'full',
    surfaceSetBy: VERBS_LISTED_PROFILES.has(opts.profile) && (!opts.existing || opts.existing.surfaceSetBy === INSTALL_SURFACE_SET_BY)
      ? INSTALL_SURFACE_SET_BY : 'operator',
    boundTools: delegated ? opts.boundTools ?? held?.boundTools ?? null : null,
    boundSourceId: delegated ? sourceId : null,
    boundBrainId: null,
    delegatedSlugPrefixes: delegated ? (opts.delegatedSlugPrefixes !== undefined ? opts.delegatedSlugPrefixes : held?.delegatedSlugPrefixes ?? null) : null,
    delegatedNamespace: opts.delegatedNamespace ?? (opts.delegatedSlugPrefixes ? 'prefixes' : held?.delegatedNamespace ?? 'job'),
    boundMaxConcurrent: opts.existing?.boundMaxConcurrent ?? 1,
    budgetUsdPerDay: opts.existing?.budgetUsdPerDay ?? null,
    tokenTtlSeconds: opts.existing?.tokenTtlSeconds ?? (opts.staticToken ? STATIC_GRANT_TTL_SECONDS : RENEWABLE_GRANT_TTL_SECONDS),
    repairReasons: [],
  };
  // What the caller didn't state is left out for a work client: the change restores it from the audit record,
  // or refuses when that is gone.
  if (fromWork) {
    if (opts.boundSlugPrefixes === undefined) delete grant.boundSlugPrefixes;
    if (opts.delegatedSlugPrefixes === undefined && opts.delegatedNamespace === undefined) { delete grant.delegatedSlugPrefixes; delete grant.delegatedNamespace; }
    delete grant.boundBrainId;
  }
  return grant;
}
