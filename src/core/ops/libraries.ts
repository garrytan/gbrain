/**
 * Reference Library operations (`library_list`, `library_cite`) & shared retrieval
 * enrichment helper for `query`, `search`, and `recall`.
 *
 * Read-only, portable Brain-Host operations:
 * - `library_list` and `library_cite` are exposed on `CORE_OPS` & `STARTER_OPS` (D2).
 * - Admin lifecycle (inspect, attach, index, grant, revoke, disconnect, cache) stays
 *   strictly Brain-Host CLI (`gbrain library ...`).
 */
import type { Operation, OperationContext } from './contract.ts';
import { opError } from './contract.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { lacksRawSql } from '../engine-capabilities.ts';
import { recordLibrarySessionTaintSafe } from '../engine-sql/libraries.ts';
import { isMissingSchemaObject } from '../utils.ts';
import { boundIdentity } from '../access/caller.ts';
import { currentReadMode } from '../access/scope-read.ts';
import { currentCallerAccess } from '../search/private-visibility.ts';
import { resolveAuthorizedLibraries, resolveLibraryCaller, visibilityScopeOf } from '../libraries/grants.ts';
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

async function resolveCallerForOp(ctx: OperationContext) {
  const access = currentCallerAccess();
  let effectiveStdioMember = ctx.stdioMember;
  if (ctx.remote !== false && ctx.transport === 'stdio' && !ctx.auth && !effectiveStdioMember && typeof ctx.engine.getConfig === 'function') {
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
  });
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
  handler: async (ctx, p) => {
    const caller = await resolveCallerForOp(ctx);
    const libs = await resolveAuthorizedLibraries(ctx.engine, caller);
    const sid = safeTaintSessionId(ctx, p);
    if (sid && libs.length > 0 && typeof ctx.engine.executeRaw === 'function') {
      await Promise.all(libs.map((l) => recordLibrarySessionTaintSafe(ctx.engine, sid, l.library_slug)));
    }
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

  if (!explicitScope && lacksRawSql(ctx.engine)) {
    return null;
  }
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
    requestedSlugs,
    since: resolvedSince,
    until: resolvedUntil,
    libraryPins: pins,
    explicitScope,
    limitPerLibrary: opts.limitPerLibrary ?? 5,
    isolateSubprocess: ctx.remote !== false,
    sessionId: safeTaintSessionId(ctx, p),
  });

  if (explicitScope && bundle.degraded && bundle.degraded.length > 0) {
    for (const d of bundle.degraded) {
      if (ctx.remote !== false) {
        d.message = redactCredentialText(d.message.replace(/\/(?:home|Users|tmp|var|workspace|data)\/[^\s'"]+/g, '<host-path>'), []);
      }
      ctx.emitNotice?.({ code: d.reason, kind: 'degraded', why: d.message });
    }
  } else if (!explicitScope && bundle.degraded) {
    delete bundle.degraded;
  }
  return hasVisibleLibraryEvidence(bundle) ? bundle : null;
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
