/**
 * Reference Library operations (`library_list`, `library_cite`) & shared retrieval
 * enrichment helper for `query`, `search`, and `recall`.
 *
 * Read-only, portable Brain-Host operations:
 * - `library_list` and `library_cite` are exposed on `STARTER_OPS` and `full`, not `CORE_OPS`.
 * - Admin lifecycle (inspect, attach, index, grant, revoke, disconnect, cache) stays
 *   strictly Brain-Host CLI (`gbrain library ...`).
 */
import type { Operation, OperationContext } from './contract.ts';
import { OperationError, opError } from './contract.ts';
import type { Notice } from '../agent-output.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { lacksRawSql } from '../engine-capabilities.ts';
import { LIBRARIES_ATTACHED_KEY, readLibraryCredentialLive, readWholeBrainSourceIds } from '../engine-sql/libraries.ts';
import { hashToken, isMissingSchemaObject } from '../utils.ts';
import { storedActorIdentity } from '../access/actor.ts';
import type { AudiencePrincipal } from '../access/audience.ts';
import { STDIO_MEMBER_KEY, boundIdentity, memberIdentityFor, resolveAudienceIdentities } from '../access/caller.ts';
import { readConfigRows } from '../config-values.ts';
import { currentReadMode } from '../access/scope-read.ts';
import { appliesRemoteReadPolicy, currentCallerAccess, readRemotePolicyNow, withCallerAccess } from '../search/private-visibility.ts';
import { resolveAuthorizedLibraries, resolveLibraryCaller, visibilityScopeOf, type LibraryCallerDescriptor } from '../libraries/grants.ts';
import { parseSinceParam } from '../facts/since-parse.ts';
import { redactCredentialText } from '../creds/redact.ts';
import { resolveReadEligibility } from '../eligibility/policy.ts';
import { admitsTrust, trustLabel, type TrustTier } from '../trust/tier.ts';

const MAX_TAINT_SESSION_ID_LEN = 128;

function safeTaintSessionId(ctx: OperationContext, p: Record<string, unknown>): string | null {
  // Only Brain-Host local sessions (trusted CLI or local stdio MCP) share the host's
  // transcript/hook/ContextEngine session namespace. Untrusted HTTP _meta.session_id values
  // must never write into global library_session_taint.
  if (ctx.remote !== false && ctx.transport !== 'stdio') return null;
  const fromCtx = typeof ctx.sessionId === 'string' && ctx.sessionId.trim() ? ctx.sessionId.trim() : '';
  const fromParam = typeof p.session_id === 'string' && p.session_id.trim() ? p.session_id.trim() : '';
  const raw = fromCtx || fromParam;
  if (!raw || raw.length > MAX_TAINT_SESSION_ID_LEN) return null;
  return raw;
}

/**
 * Whether the owner's connection was limited to part of the brain: some sources, some slugs, or a tool list without the
 * library tools. A connection that was never given a source list (hasSourceGrant false) was not limited by source.
 */
async function isNarrowedOwnerConnection(ctx: OperationContext, ownerMember: string): Promise<boolean> {
  const auth = ctx.auth;
  if (!auth) return false;
  if ((auth.boundSlugPrefixes?.length ?? 0) > 0 || (auth.delegatedSlugPrefixes?.length ?? 0) > 0 || (auth.boundTools?.length ?? 0) > 0 || auth.boundSourceId) return true;
  if (auth.allowedOperations && !['library_list', 'library_cite'].every((op) => auth.allowedOperations!.includes(op))) return true;
  if (auth.allowedSources === undefined && auth.hasSourceGrant === false) return false;
  const reads = new Set(auth.allowedSources ?? [auth.sourceId ?? ctx.sourceId]);
  const whole = await readWholeBrainSourceIds(ctx.engine, ownerMember);
  return whole.some((id) => !reads.has(id));
}

async function resolveCallerForOp(ctx: OperationContext, live?: { stdioMember: string | undefined }) {
  const access = currentCallerAccess();
  let effectiveStdioMember = live ? live.stdioMember : ctx.stdioMember;
  if (!live && ctx.remote !== false && ctx.transport === 'stdio' && !ctx.auth && !effectiveStdioMember && typeof ctx.engine.getConfig === 'function') {
    const cfgMember = await ctx.engine.getConfig('mcp.stdio_member').catch((e) => {
      rethrowCapabilityRefusal(e);
      if (isMissingSchemaObject(e, 'table', ['config'])) return null;
      throw e;
    });
    if (typeof cfgMember === 'string' && cfgMember.trim()) effectiveStdioMember = cfgMember.trim();
  }
  let callerPrincipals: string[] | undefined;
  if (ctx.remote !== false && ctx.transport === 'stdio' && !ctx.auth) {
    const hasAud = Array.isArray(access.audience) && access.audience.length > 0 && !access.owner;
    if (hasAud || (effectiveStdioMember && access.identity.length === 0)) {
      callerPrincipals = await boundIdentity(ctx.engine, undefined, 'stdio', effectiveStdioMember);
    }
  }
  return resolveLibraryCaller({
    remote: ctx.remote,
    auth: ctx.auth,
    transport: ctx.transport,
    stdioMember: effectiveStdioMember,
    readMode: currentReadMode() ?? null,
    callerPrincipals,
    narrowedOwner: () => isNarrowedOwnerConnection(ctx, access.remotePolicy?.ownerMember ?? ''),
  });
}

/**
 * The same caller, worked out again from the database just before archive text goes out: the credential, its member and
 * groups, whom it speaks for, the owner setting and the access rules can all have changed while the search or download
 * ran. Null when the request no longer stands. It can only lose access, never gain any.
 */
async function resolveCallerAgain(ctx: OperationContext): Promise<LibraryCallerDescriptor | null> {
  if (!appliesRemoteReadPolicy(ctx.remote)) return resolveCallerForOp(ctx);
  const access = currentCallerAccess();
  const principal = ctx.auth?.principal;
  if (principal && !await readLibraryCredentialLive(ctx.engine, { ...principal, tokenHash: hashToken(ctx.auth!.token) })) return null;
  const policy = await readRemotePolicyNow(ctx.engine);
  const stdioMember = ctx.stdioMember
    ?? ((await readConfigRows(ctx.engine, [STDIO_MEMBER_KEY]))[0]?.value.trim() || undefined);
  const memberNow = (id: string) => memberIdentityFor(ctx.engine, { principal: { kind: 'local_stdio', id }, stdioMember: id });
  const bound = principal ? await memberIdentityFor(ctx.engine, { principal })
    : ctx.auth ? (ctx.auth.member ? await memberNow(ctx.auth.member.id) : [])
    : ctx.transport === 'stdio' && stdioMember ? await memberNow(stdioMember) : [];
  const memberOf = (identity: readonly string[]) => identity.find((p) => p.startsWith('member:'))?.slice('member:'.length);
  const boundMember = memberOf(bound);
  if (ctx.auth?.member && boundMember !== ctx.auth.member.id) return null;
  const auth = ctx.auth && {
    ...ctx.auth,
    member: boundMember ? { id: boundMember, groups: bound.filter((p) => p.startsWith('group:')).map((p) => p.slice('group:'.length)) } : null,
  };
  let identities: string[][];
  try {
    if (access.actor) {
      if (!principal) return null;
      identities = [await storedActorIdentity(ctx.engine, principal, access.actor)];
    } else if (access.audience?.length) {
      identities = await resolveAudienceIdentities(ctx.engine, { ...(ctx.auth ? { auth: { ...ctx.auth, member: undefined } } : {}), transport: ctx.transport }, access.audience as AudiencePrincipal[]);
    } else {
      const previewed = memberOf(access.identity);
      identities = [ctx.auth || ctx.transport === 'stdio' ? bound : previewed ? await memberNow(previewed) : []];
      if (!access.restricted && !policy.restricted && !policy.ownerMember) identities = [[]];
    }
  } catch (e) {
    if (e instanceof OperationError && /^(on_behalf_of_|actor_)/.test(String(e.code))) return null;
    throw e;
  }
  const isOwner = access.owner && !!policy.ownerMember && [bound, ...identities].every((ids) => ids.includes(`member:${policy.ownerMember}`));
  return withCallerAccess({
    ...access,
    identity: identities.length === 1 ? identities[0]! : [],
    audienceIdentities: access.audience?.length && identities.length > 1 ? identities : [],
    owner: isOwner,
    restricted: access.restricted || policy.restricted,
    remotePolicy: policy,
  }, () => resolveCallerForOp({ ...ctx, ...(auth ? { auth } : {}) }, { stdioMember }));
}
import {
  hasVisibleLibraryEvidence,
  parseLibraryPinsParam,
  parseLibrarySlugsParam,
} from '../libraries/render.ts';
import type { LibraryEvidenceBundle } from '../libraries/types.ts';

const library_list: Operation = {
  name: 'library_list',
  idempotent: true,
  mutating: false,
  scope: 'read',
  outputRedaction: 'no_stored_text',
  description: 'List attached external reference libraries authorized for this caller (read-only).',
  params: {},
  annotations: { title: 'list reference libraries', readOnlyHint: true },
  handler: async (ctx) => {
    const caller = await resolveCallerForOp(ctx);
    const libs = await resolveAuthorizedLibraries(ctx.engine, caller);
    return {
      libraries: libs.map((l) => ({
        library_slug: l.library_slug,
        title: l.title,
        adapter_id: l.adapter_id,
        adapter_version: typeof l.metadata_json?.adapter_version === 'string' ? l.metadata_json.adapter_version : '1.0.0',
        active_snapshot_id: l.active_snapshot_id,
        indexed: l.active_snapshot_id !== null,
        visibility_scope: visibilityScopeOf(l),
        access_epoch: l.access_epoch,
        attached_at: l.attached_at,
      })),
      total: libs.length,
    };
  },
};

const library_cite: Operation = {
  name: 'library_cite',
  idempotent: true,
  mutating: false,
  scope: 'read',
  outputRedaction: 'retrieval',
  description: 'Reopen and cryptographically verify a cit:v1 reference-library citation from read-only storage or local cache.',
  params: {
    citation_id: {
      type: 'string',
      required: true,
      description: 'Portable cit:v1 citation ID returned by query, search, or recall.',
    },
    session_id: {
      type: 'string',
      description: 'Optional session ID for taint tracking.',
      fullSurfaceOnly: true,
    },
  },
  annotations: { title: 'reopen library citation', readOnlyHint: true },
  handler: async (ctx, p) => {
    const citationId = typeof p.citation_id === 'string' ? p.citation_id.trim() : '';
    if (!citationId) {
      throw opError(
        'invalid_params',
        'citation_id must be a non-empty cit:v1 string.',
        'Pass a citation_id from library_evidence returned by query, search, or recall.',
      );
    }
    const { floor } = await resolveReadEligibility(ctx);
    if (floor && !admitsTrust('external_untrusted', floor)) {
      throw opError(
        'permission_denied',
        `library_cite cannot satisfy the active trust floor (${trustLabel(floor)} or higher).`,
        'Switch trust.read_policy to label or use a connection whose trust floor admits external_untrusted.',
        { why: 'External reference libraries are untrusted archive content (external_untrusted) and cannot be reopened under a stricter trust floor.' },
      );
    }
    const caller = await resolveCallerForOp(ctx);
    const { reopenCitationHost } = await import('../../libraries/runtime.ts');
    return reopenCitationHost(ctx.engine, {
      citationId,
      caller,
      callerNow: () => resolveCallerAgain(ctx),
      sessionId: safeTaintSessionId(ctx, p),
    });
  },
};

export const libraryOperations: Operation[] = [library_list, library_cite];

/** Shared optional params added cleanly to query, search, and recall. */
export const LIBRARY_QUERY_PARAMS = {
  libraries: {
    type: 'array' as const,
    items: { type: 'string' as const },
    description: 'Scope search to specific reference library slugs.',
    fullSurfaceOnly: true,
  },
  include_libraries: {
    type: 'boolean' as const,
    description: 'Include attached reference libraries (default true; pass false for personal brain only).',
    fullSurfaceOnly: true,
  },
  library_pins: {
    type: 'array' as const,
    items: { type: 'object' as const },
    description: 'Stateless follow-up pins from a prior library_evidence response.',
    fullSurfaceOnly: true,
  },
};

/**
 * Run authorized reference-library search alongside query/search/recall.
 *
 * - Fast path: if `include_libraries === false` OR zero attached libraries exist in DB,
 *   returns `null` immediately with ~0ms overhead and byte-identical personal responses!
 * - Default-ON: when attached libraries exist and caller is authorized, searches locally
 *   indexed FTS5 snapshots with zero storage egress, deterministic relevance gating,
 *   and live Layer 2 pre-delivery revocation checking.
 */
export async function maybeSearchAttachedLibraries(
  ctx: OperationContext,
  p: Record<string, unknown>,
  opts: {
    queryText: string;
    since?: string | null;
    until?: string | null;
    limitPerLibrary?: number;
    trustFloor?: TrustTier;
  },
): Promise<LibraryEvidenceBundle | null> {
  if (p.include_libraries === false) return null;
  const queryText = opts.queryText.trim();
  const pins = parseLibraryPinsParam(p.library_pins);
  const requestedSlugs = parseLibrarySlugsParam(p.libraries);
  if (!queryText && pins.length === 0) return null;

  const explicitScope = Boolean((requestedSlugs && requestedSlugs.length > 0) || pins.length > 0 || p.include_libraries === true);
  const floor = 'trustFloor' in opts
    ? opts.trustFloor
    : (await resolveReadEligibility(ctx, { minTrust: p.min_trust })).floor;
  if (floor && !admitsTrust('external_untrusted', floor)) {
    if (explicitScope && ctx.auth?.minTrust && !admitsTrust('external_untrusted', ctx.auth.minTrust)) {
      throw opError(
        'permission_denied',
        `External reference libraries cannot satisfy this connection's trust floor (${trustLabel(ctx.auth.minTrust)} or higher).`,
        'Remove explicit libraries or library_pins, or use a connection whose trust floor admits external_untrusted.',
        { why: 'External reference libraries are untrusted archive content (external_untrusted) and cannot be read under a stricter connection trust floor.' },
      );
    }
    return null;
  }

  // A Rust brain holds no libraries, also when another process serves it and lists its SQL support here.
  if (!explicitScope && (lacksRawSql(ctx.engine) || ctx.engine.kind === 'rust')) {
    return null;
  }
  if (!explicitScope && !(await ctx.engine.getConfig(LIBRARIES_ATTACHED_KEY))) return null;
  const caller = await resolveCallerForOp(ctx);

  // Fast check: if caller has zero authorized attached libraries, return null immediately
  // (avoids reading libraries.default_search config on brains with zero attached libraries).
  const authorized = await resolveAuthorizedLibraries(ctx.engine, caller, {
    requestedSlugs,
  });
  if (authorized.length === 0) return null;

  if (!explicitScope && p.include_libraries !== true) {
    let defaultSearchRaw: unknown = (ctx.config as unknown as { libraries?: { default_search?: unknown } } | undefined)?.libraries?.default_search;
    if (defaultSearchRaw === undefined && typeof ctx.engine.getConfig === 'function') {
      defaultSearchRaw = await ctx.engine.getConfig('libraries.default_search').catch((e) => { rethrowCapabilityRefusal(e); return null; }); // silent-read-ok: optional config knob falls back to default true
    }
    if (defaultSearchRaw === false || defaultSearchRaw === 'false' || defaultSearchRaw === '0') {
      return null;
    }
  }

  const rawSince = opts.since ?? (typeof p.since === 'string' ? p.since : null);
  const parsedSince = rawSince ? parseSinceParam(rawSince) : null;
  const resolvedSince = parsedSince ? parsedSince.toISOString() : rawSince;
  const rawUntil = opts.until ?? (typeof p.until === 'string' ? p.until : null);
  const parsedUntil = rawUntil ? parseSinceParam(rawUntil) : null;
  const resolvedUntil = parsedUntil ? parsedUntil.toISOString() : rawUntil;

  const { searchLibrariesHost } = await import('../../libraries/runtime.ts');
  const bundle = await searchLibrariesHost(ctx.engine, {
    query: queryText,
    caller,
    callerNow: () => resolveCallerAgain(ctx),
    requestedSlugs,
    since: resolvedSince,
    until: resolvedUntil,
    libraryPins: pins,
    explicitScope,
    limitPerLibrary: opts.limitPerLibrary ?? 5,
    isolateSubprocess: ctx.remote !== false,
    sessionId: safeTaintSessionId(ctx, p),
  });

  if (bundle.degraded && bundle.degraded.length > 0) {
    for (const d of bundle.degraded) {
      if (ctx.remote !== false) {
        d.message = redactCredentialText(d.message.replace(/\/(?:home|Users|tmp|var|workspace|data)\/[^\s'"]+/g, '<host-path>'), []);
      }
      ctx.emitNotice?.({ code: d.reason, kind: 'degraded', why: d.message });
    }
    if (!explicitScope) delete bundle.degraded;
  }
  const { maybe_related: maybeRelated, ...evidence } = bundle;
  if (maybeRelated) ctx.emitNotice?.(libraryMaybeRelatedNotice(maybeRelated, queryText));
  return hasVisibleLibraryEvidence(evidence) ? evidence : null;
}

/** One notice per session: later questions about the library need `libraries` too, which is why it says so. */
function libraryMaybeRelatedNotice(slugs: readonly string[], query: string): Notice {
  const names = slugs.map((s) => `"${s}"`).join(', ');
  return {
    code: 'library_maybe_related', kind: 'info', dedupe_key: slugs.join('|'),
    why: `Reference ${slugs.length > 1 ? 'libraries' : 'library'} ${names} ${slugs.length > 1 ? 'have' : 'has'} passages with some of these words, probably by chance, so none are shown. When a question is about that archive, now or later in this session, pass libraries: [${names}].`,
    fix: {
      argv: ['gbrain', 'query', query, '--libraries', JSON.stringify(slugs)],
      mcp: { tool: 'query', arguments: { query, libraries: [...slugs] } },
      consent: [], actor: 'agent', requires_exclusive: false,
      why: 'Only if the question is about that archive: searches it by name and shows the best passages.',
    },
  };
}

/**
 * Shared fail-safe wrapper for query/search/recall: rethrows capability refusals,
 * emits a formal degraded bundle when explicit library scope fails, and stays silent
 * when default-ON ambient search fails outside explicit scope.
 */
export async function searchAttachedLibrariesForOp(
  ctx: OperationContext,
  p: Record<string, unknown>,
  opts: {
    queryText: string;
    since?: string | null;
    until?: string | null;
    limitPerLibrary?: number;
    trustFloor?: TrustTier;
  },
): Promise<LibraryEvidenceBundle | null> {
  const explicitLibScope = Boolean(p.libraries || p.library_pins || p.include_libraries === true);
  try {
    return await maybeSearchAttachedLibraries(ctx, p, opts);
  } catch (err) {
    rethrowCapabilityRefusal(err);
    if ((err as { code?: string })?.code === 'permission_denied') throw err;
    if (!explicitLibScope) return null;
    const rawMsg = err instanceof Error ? err.message : String(err);
    const safeMsg = ctx.remote !== false
      ? redactCredentialText(rawMsg.replace(/\/(?:home|Users|tmp|var|workspace|data)\/[^\s'"]+/g, '<host-path>'), [])
      : redactCredentialText(rawMsg, []);
    ctx.emitNotice?.({ code: 'library_index_unavailable', kind: 'degraded', why: safeMsg });
    return {
      groups: [],
      items: [],
      coverage: [],
      pins: [],
      degraded: [{
        library_slug: 'libraries',
        reason: 'library_index_unavailable',
        message: safeMsg,
      }],
    };
  }
}

export function attachLibraryEvidenceToMeta(
  responseMeta: Record<string, unknown>,
  libEvidence: LibraryEvidenceBundle | null,
): void {
  if (!libEvidence) return;
  responseMeta.library_evidence = libEvidence;
  if (libEvidence.degraded && libEvidence.degraded.length > 0) {
    const existingDeg = Array.isArray(responseMeta.degraded) ? [...responseMeta.degraded] : [];
    for (const d of libEvidence.degraded) {
      existingDeg.push({ stage: d.reason, library_slug: d.library_slug, message: d.message });
    }
    responseMeta.degraded = existingDeg;
  }
}
