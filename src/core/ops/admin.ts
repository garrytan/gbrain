import { readsAsNonOwner } from '../access/read-audience.ts';
import { PAGE_MUTATION_PARAMS, REASON_PARAM } from '../persistence/params.ts';
import { readPolicyOpts } from './context.ts';
import { attributeVersions, canReadWriteAttribution } from './attribution.ts';
import { GET_VERSIONS_DEFAULT_LIMIT, GET_VERSIONS_REMOTE_MAX_LIMIT, pagingLimit, reportVersionPage } from './read-paging.ts';
import { sanitizeRemoteBody } from '../remote-body.ts';
import { heldRowsForCaller, worldFenceRows } from '../eligibility/fence-overlay.ts';
import { ALL_SOURCES } from '../source-id.ts';
import { fenceTranscriptText, quotesStored } from '../search/transcript-quote.ts';
import { isOperatorAuthoredMeetingEdition } from '../search/operator-meetings.ts';
import { historyQuarantine } from './get-page-projection.ts';
import { withoutHiddenSourceBullets } from './timeline-quote.ts';
/**
 * Admin operation cluster — pure move from operations.ts (v0.46.x tranche 2).
 * Op consts stay module-private; `adminOperations` below lists them in
 * EXACTLY the order they appear in the canonical `operations` array in
 * ../operations.ts (run_doctor / get_versions / revert_version were defined
 * under the skill-catalog divider in the original file but have always
 * occupied the Admin slots of the array — the array order is the contract).
 * Never import from '../operations.ts' here (cycle).
 */

import type { Operation, OperationContext } from './contract.ts';
import { OperationError, opError } from './contract.ts';
import { enforceClientSlugFence, sourceScopeOpts } from './context.ts';
import { VERSION } from '../../version.ts';
import { resolveActiveEmbeddingColumnFromEngine } from '../search/embedding-column.ts';
import { memoizedHealth } from '../health-memo.ts';
import { remoteReadPolicySql } from '../persistence/page-visibility.ts';
import { currentCallerAccess, worldOnlyFacts } from '../search/private-visibility.ts';
import { LARGE_PAGES_CAPABILITY } from './get-page-body.ts';
import { GUEST_MARKER_CAPABILITY } from '../guests/marker.ts';
import { KNOWN_NAMES_CAPABILITY } from './known-names.ts';
import { isSegmentedPage, pageBodyBytes } from '../page-body/page-shape.ts';
import { openSegmentedBody } from '../page-body/read-range.ts';
import { segmentedReadDocument } from '../page-window/segmented.ts';
import { getVersionsKnownAsOf, KNOWN_AS_OF_PARAM, VERSIONS_DIFF_PARAM } from './known-as-of.ts';
import type { GetVersionsOpts, PageVersionRows } from '../page-state/version-types.ts';
import { scopedRawRead } from './scoped-raw-read.ts';
import { STATS_BY_PARAMS, statsBy, wantsStatsBy } from './stats-by.ts';

// --- Admin ---

/**
 * #4592: the #4433 ladder, shared by the three diagnostic aggregates
 * (get_stats / get_health / get_brain_identity). Trusted local CLI keeps the
 * brain-wide view; every remote caller is confined to sourceScopeOpts(ctx)
 * (federated array > scalar > the unmatchable __all__ sentinel, which
 * fail-closes to zeros). Aggregates leak by subtraction, so they scope like
 * reads.
 */
function diagnosticScope(ctx: OperationContext): { sourceId?: string; sourceIds?: string[] } {
  return ctx.remote === false ? {} : sourceScopeOpts(ctx);
}

const get_stats: Operation = {
  name: 'get_stats',
  mutating: false,
  idempotent: true,
  outputRedaction: 'no_stored_text',
  description: 'Brain statistics (page count, chunk count, etc.) — remote callers see counters confined to their source grant. ' +
    'Pass by (source, type or source,type), since or collapse_aliases for live page counts per group instead, with distinct-slug totals so cross-source twins are not double counted.',
  params: STATS_BY_PARAMS,
  handler: async (ctx, p) => {
    if (wantsStatsBy(p)) return statsBy(ctx, p, diagnosticScope(ctx));
    return ctx.engine.getStats(diagnosticScope(ctx));
  },
  scope: 'admin',
  cliHints: { name: 'stats' },
};

/**
 * GBRA-431: most_connected names pages, so a remote caller sees only the ones its get_page would show (a live page
 * of the slug in its scope that it can read). The counters stay as memoized per scope.
 */
async function visibleMostConnected(ctx: OperationContext, scope: { sourceId?: string; sourceIds?: string[] }, entries: Array<{ slug: string; link_count: number }>) {
  if (ctx.remote === false || !entries?.length) return entries;
  const sourceIds = scope.sourceIds ?? (scope.sourceId !== undefined ? [scope.sourceId] : null);
  const rows = await ctx.engine.executeRaw<{ slug: string }>(`SELECT DISTINCT p.slug FROM pages p
    WHERE p.slug = ANY($1::text[]) AND p.deleted_at IS NULL AND ($2::text[] IS NULL OR p.source_id = ANY($2::text[]))
      AND ${await remoteReadPolicySql(ctx.engine, 'p')}`, [entries.map(e => e.slug), sourceIds]);
  const visible = new Set(rows.map(r => r.slug));
  return entries.filter(e => visible.has(e.slug));
}

const get_health: Operation = {
  name: 'get_health',
  mutating: false,
  idempotent: true,
  outputRedaction: 'no_stored_text',
  description: 'Brain health dashboard (embed coverage, stale pages, orphans) — remote callers see counters confined to their source grant. Includes a `migrations {pending, pending_fresh_install, partial, wedged, skipped_future}` block from the host migration ledger so remote agents can detect wedged/outstanding host migrations without shelling into the brain host (pending_fresh_install = setup a new brain has not run yet, not a broken upgrade). `computed_at` is when the counters were read: a repeat call within `health.cache_ttl_ms` (default 30000; env GBRAIN_HEALTH_CACHE_TTL_MS; 0 disables) with no page or config change returns the memoized numbers.',
  params: {},
  handler: async (ctx) => {
    // The `migrations` block below stays GLOBAL for scoped callers by
    // decision: it is a host filesystem ledger with no per-source semantics,
    // and a wedged host migration is exactly what a remote agent needs to
    // see to explain degraded behavior.
    // F4a (O-ENG-13): memoized per engine, scope, config generation and page
    // clock (src/core/health-memo.ts); engine.getHealth itself stays uncached.
    const scope = diagnosticScope(ctx);
    const health = await memoizedHealth(ctx.engine, scope, async () => {
      const counters = await ctx.engine.getHealth(scope);
      // #4732: name the column embed_coverage and missing_embeddings measured
      // (the same resolution getHealth uses), so a 0% coverage on an embedded
      // brain points at a mis-routed column instead of a paid re-embed.
      const { name: embedding_column } = await resolveActiveEmbeddingColumnFromEngine(ctx.engine, { fallbackToLegacy: true });
      return { ...counters, embedding_column };
    });
    // TODOS:4063 — composed at the OP layer (not BrainEngine.getHealth):
    // the ledger is a filesystem JSONL, engine-agnostic; growing the engine
    // interface would force both engines to duplicate a file read.
    // Best-effort like the doctor's ledger read: a corrupt/unreadable ledger
    // degrades the field, never the health call.
    let migrations: unknown;
    try {
      const { declinedMigrations, migrationLedgerSummary, upgradeLedgerApplies } = await import('../migration-ledger.ts');
      const { VERSION } = await import('../../version.ts');
      const summary = migrationLedgerSummary(VERSION, await declinedMigrations(ctx.engine));
      migrations = upgradeLedgerApplies(ctx.engine) ? summary : { ...summary, pending: [] };
    } catch {
      migrations = { error: 'ledger_unreadable' };
    }
    return { ...health, most_connected: await visibleMostConnected(ctx, scope, health.most_connected), migrations };
  },
  scope: 'admin',
  cliHints: { name: 'health' },
};

/**
 * v0.31.1 (Issue #734): lightweight identity packet for the thin-client
 * banner. Read-scope so any authenticated client can surface "thin-client →
 * <host> · brain: 102k pages, 265k chunks · v0.31.1" without needing admin.
 *
 * Reuses engine.getStats() for counters (banner cache TTL bounds frequency
 * to ≤1/60s per CLI process; well below the Fly.io health-check cadence
 * that motivated the `getStats` cost warning in CLAUDE.md).
 *
 * No CLI surface (no cliHints) — this op exists only for thin-client banner
 * data. `last_sync_iso` deferred (no canonical source field today; would
 * need autopilot cycle to write a config key — TODO in v0.31.x).
 */
const get_brain_identity: Operation = {
  name: 'get_brain_identity',
  mutating: false,
  idempotent: true,
  outputRedaction: 'no_stored_text',
  description: 'Brain identity + counters for thin-client banner — remote callers see counters confined to their source grant. Returns version, engine kind, page/chunk counts and capabilities (large_pages_v1: windowed get_page; known_names_v1: the known_names op). Read-scope.',
  params: {},
  handler: async (ctx) => {
    // #4592: read-scope + unscoped counters made this op the quiet third
    // aggregate leak (the issue named only stats/health). Same ladder.
    const stats = await ctx.engine.getStats(diagnosticScope(ctx));
    // v0.42 self-upgrade: surface a pending update on the thin-client banner
    // (bonus channel; the CLI stderr marker + `gbrain self-upgrade` are the
    // load-bearing surface). Cache-read-only, no network, fail-open.
    let update_available = false;
    let latest_version: string | null = null;
    try {
      const su = await import('../self-upgrade.ts');
      // Shared stale/foreign-cache guard (pendingUpgradeVersion): only an
      // upgrade strictly newer than the RUNNING version counts.
      const latest = su.pendingUpgradeVersion(VERSION, Date.now());
      if (latest) {
        update_available = true;
        latest_version = latest;
      }
    } catch {
      /* never let the banner break the op */
    }
    return {
      version: VERSION,
      engine: ctx.engine.kind,
      page_count: stats.page_count,
      chunk_count: stats.chunk_count,
      last_sync_iso: null as string | null,
      update_available,
      latest_version,
      capabilities: [LARGE_PAGES_CAPABILITY, GUEST_MARKER_CAPABILITY, KNOWN_NAMES_CAPABILITY],
    };
  },
  scope: 'read',
  // intentionally no cliHints — banner-only op
};

/**
 * Multi-topology v1 (Tier B): structured doctor report for remote callers.
 *
 * First read-only diagnostic op exposed over HTTP MCP. Wraps the focused
 * thin-client check set in `src/commands/doctor.ts:doctorReportRemote()` and
 * returns the structured `DoctorReport` JSON verbatim. The matching client-
 * side renderer lives in `src/commands/remote.ts` (used by `gbrain remote
 * doctor`). Local doctor is unchanged — operators on the host still get the
 * full check set.
 *
 * scope=admin because some checks expose system-state (queue depth, schema
 * version) that read-only consumers don't need. localOnly=false so HTTP
 * callers can invoke it. No mutation; safe to call repeatedly.
 *
 * Precedent: doctor only. Generalizing to lint/integrity/orphans is filed as
 * follow-up work pending demand.
 */
const run_doctor: Operation = {
  name: 'run_doctor',
  mutating: false,
  idempotent: true,
  outputRedaction: 'no_stored_text',
  description: 'Run brain health checks and return a structured DoctorReport (thin-client doctor surface). tier "ops": only the operational sections under a 4 s deadline; only: just the named checks.',
  params: {
    tier: { type: 'string', enum: ['ops'], description: 'ops: capacity, write failures, embedding state, sync movement, compaction, serve build and schema pack, under one 4 s deadline. Omit for the focused remote report.' },
    only: { type: 'array', minItems: 1, items: { type: 'string' }, description: 'Run just these checks (doctor check names, for example persistence_capacity).' },
  },
  handler: async (ctx, p) => {
    if (p.tier !== undefined || p.only !== undefined) return (await import('../../commands/doctor/remote-tier.ts')).runRemoteDoctorTier(ctx, p);
    const { doctorReportRemote } = await import('../../commands/doctor.ts');
    // Source isolation (cross-model P1): a source-bound caller's report must
    // not aggregate other sources' activity. Scope-aware checks (connection,
    // brain_score, chronicle_projection_health, multi_source_drift,
    // volunteer_channels, extract_atoms_backlog,
    // contextual_retrieval_coverage) filter on these ids;
    // unscoped ctx = brain-wide.
    const scope = sourceScopeOpts(ctx);
    const sourceIds = scope.sourceIds ?? (scope.sourceId ? [scope.sourceId] : undefined);
    const transport = ctx.remote === false ? 'cli' : ctx.transport ?? 'http';
    return doctorReportRemote(ctx.engine, { sourceIds, remote: ctx.remote,
      render: { transport, isCallable: (op) => op === 'run_doctor', preapproved: () => false } });
  },
  scope: 'admin',
  localOnly: false,
};

/**
 * #10586: a slug only a rename or merge alias names reads the surviving page's history, as get_page opens it. The alias
 * is resolved by the page read get_page uses, in the caller's scope and privacy, and an exact page in the alias's source
 * keeps the slug even when the caller cannot see it. The history read then applies every scope, privacy and readers
 * predicate to the surviving page, so an old slug never shows more than that page's own slug would.
 */
async function versionsThroughAlias<B extends boolean = true>(ctx: OperationContext, slug: string, opts: GetVersionsOpts<B>, hideDeleted: boolean) {
  if (opts.sourceIds?.length === 0) return [] as unknown as PageVersionRows<B>;
  let rows = await ctx.engine.getVersions<B>(slug, opts);
  if (hideDeleted && rows.length > 0) {
    const ids = [...new Set(rows.map(r => r.page_id).filter(id => id != null).map(String))];
    if (ids.length > 0) {
      const scopeParams: unknown[] = [ids, slug];
      const scopeSql = opts.sourceIds && opts.sourceIds.length > 0
        ? (scopeParams.push(opts.sourceIds), 'AND source_id = ANY($3::text[])')
        : opts.sourceId ? (scopeParams.push(opts.sourceId), 'AND source_id = $3') : '';
      const pageRows = await scopedRawRead<{ id: number | string | null; source_id: string | null; deleted_at: unknown; present: boolean }>(
        ctx.engine,
        opts,
        `SELECT id, source_id, deleted_at, TRUE AS present FROM pages WHERE id = ANY($1::bigint[]) OR (slug = $2 AND deleted_at IS NULL ${scopeSql})
         UNION ALL
         SELECT NULL::bigint, NULL::text, NULL::timestamptz, FALSE AS present`,
        scopeParams,
      );
      if (pageRows.length > 0) {
        const liveRows = pageRows.filter(r => r.present && r.deleted_at == null && r.id != null && r.source_id != null);
        const liveIds = new Set(liveRows.map(r => String(r.id)));
        if (rows.some(r => r.page_id != null && !liveIds.has(String(r.page_id)))) {
          const liveSources = [...new Set(liveRows.map(r => r.source_id as string))];
          rows = liveSources.length > 0
            ? (await ctx.engine.getVersions<B>(slug, { ...opts, sourceId: undefined, sourceIds: liveSources }))
                .filter(r => r.page_id != null && liveIds.has(String(r.page_id))) as unknown as PageVersionRows<B>
            : [] as unknown as PageVersionRows<B>;
        }
      }
    }
  }
  if (rows.length > 0) return rows;
  const snapshot = await ctx.engine.readPageSnapshot(slug, { sourceId: opts.sourceId, sourceIds: opts.sourceIds, excludePrivate: opts.excludePrivate,
    resolveAlias: true, preserveExactIdentity: true, requireLiveSource: true });
  const page = snapshot?.page;
  if (!page || page.slug === slug) return rows;
  return ctx.engine.getVersions<B>(page.slug, { ...opts, sourceId: page.source_id, sourceIds: undefined });
}

const get_versions: Operation = {
  name: 'get_versions',
  mutating: false,
  idempotent: true,
  outputRedaction: { exempt: 'full page version snapshots by slug; a page read governed by visibility like get_page (CEO-17)' },
  description: `Page version history, newest snapshot first: metadata only (id, snapshot_at, title, type, tags, frontmatter) for the newest ${GET_VERSIONS_DEFAULT_LIMIT} versions by default. Pass include_body: true for each version's compiled_truth and timeline, and a larger limit (at most ${GET_VERSIONS_REMOTE_MAX_LIMIT} over MCP) for older versions. Trusted local and admin callers also get written_by and archived_by (who wrote each snapshot and whose write archived it). replaced_because is the reason given for the write that replaced the snapshot (null when none was given). revert_version takes the id field.`,
  params: {
    slug: { type: 'string', required: true, description: 'Slug of the page whose version history to list.' },
    limit: { type: 'number', minimum: 1, description: `Return only the newest N versions (a positive integer). Default ${GET_VERSIONS_DEFAULT_LIMIT}; MCP callers are capped at ${GET_VERSIONS_REMOTE_MAX_LIMIT}.` },
    include_body: { type: 'boolean', description: 'true adds compiled_truth and timeline to every version. Default false (metadata only).' },
    known_as_of: { ...KNOWN_AS_OF_PARAM, description: 'Recorded time: the validity intervals this brain had recorded by this ISO 8601 instant, from the belief ledger. Not as_of, which is valid time (a date).' },
    diff: VERSIONS_DIFF_PARAM,
    source_id: { type: 'string', description: 'With known_as_of: the source.', fullSurfaceOnly: true },
  },
  handler: async (ctx, p) => {
    // #5234: the bound and the body projection run in SQL, after the scope and
    // privacy predicates, so a bounded or metadata-only read never loads more
    // than it returns and never widens what the caller may see.
    // Large pages: metadata only and the newest 20 by default (100 per MCP
    // call); one probe row past the limit says whether older versions exist.
    const { limit, clampedFrom } = pagingLimit(ctx, 'get_versions', p.limit, GET_VERSIONS_DEFAULT_LIMIT, GET_VERSIONS_REMOTE_MAX_LIMIT);
    if (p.known_as_of !== undefined) return getVersionsKnownAsOf(ctx, p, limit);
    if (p.diff !== undefined || p.source_id !== undefined) throw opError('invalid_params', 'get_versions: diff and source_id need known_as_of.', 'Pass known_as_of (an ISO 8601 instant) with them, or drop them for the snapshot list.');
    const opts = { ...(await readPolicyOpts(ctx)), limit: limit + 1 };
    const caller = currentCallerAccess();
    const hideDeleted = (ctx.remote !== false || caller.applyRemoteReadPolicy || opts.excludePrivate === true) && !caller.owner;
    const page = <T>(rows: T[]): T[] => {
      reportVersionPage(ctx, p, { limit, clampedFrom, truncated: rows.length > limit });
      return rows.slice(0, limit);
    };
    if (p.include_body !== true) {
      // An adapter that ignores includeBody never leaks an unsanitized body through the metadata default.
      const metadata = page(await versionsThroughAlias(ctx, p.slug as string, { ...opts, includeBody: false }, hideDeleted))
        .map(v => { const { compiled_truth: _b, timeline: _t, ...rest } = v as typeof v & { compiled_truth?: unknown; timeline?: unknown }; return rest; });
      const sized = [];
      const reason = await remoteReasons(ctx, String(p.slug), metadata);
      for (const v of metadata) sized.push({ ...await remoteVersionSize(ctx, v), ...reason(v) });
      return canReadWriteAttribution(ctx) ? attributeVersions(ctx.engine, sized) : sized;
    }
    const plain = page(await versionsThroughAlias(ctx, p.slug as string, opts, hideDeleted));
    const versions = canReadWriteAttribution(ctx) ? await attributeVersions(ctx.engine, plain) : plain;
    // Wave B: a segmented version's body is never returned whole; body_ref names its size (no read serves an older segmented body yet, #7800).
    const out = [];
    // A member preview (`--as`, remote false with applyRemoteReadPolicy) answers through the same body
    // projection a remote reader gets — chronicle.ts's asRemote pattern (mirror of claims.ts / find-pages.ts).
    const asRemote = ctx.remote !== false || caller.applyRemoteReadPolicy === true;
    const snapshotTiers = !asRemote || versions.length === 0 ? new Map<number, unknown>() : new Map((await ctx.engine.listVersionTrustTiers(versions.map(v => Number(v.id)))).map(r => [r.id, r.trust_tier] as const));
    const reason = await remoteReasons(ctx, String(p.slug), versions);
    const versionRows = !asRemote || versions.length === 0 ? [] : await ctx.engine.executeRaw<{ version_id: number | string | null; id: number | string; slug: string; source_id: string; frontmatter: Record<string, unknown>; write_origin: unknown }>(
      'SELECT pv.id AS version_id, p.id, p.slug, p.source_id, p.frontmatter, pv.write_origin FROM pages p LEFT JOIN page_versions pv ON pv.page_id = p.id AND pv.id = ANY($2::bigint[]) WHERE p.id = ANY($1::bigint[])',
      [[...new Set(versions.map(v => Number(v.page_id)))], versions.map(v => Number(v.id))]);
    const lives = new Map(versionRows.map(row => [Number(row.id), row] as const));
    const versionOrigins = new Map(versionRows.flatMap(row => (row.version_id != null ? [[Number(row.version_id), row.write_origin] as const] : [])));
    const quarantines = new Map([...lives.values()].map(live => [Number(live.id), historyQuarantine(ctx, live)] as const));
    for (const v of versions) {
      const quarantined = quarantines.get(Number(v.page_id))?.(v.frontmatter as Record<string, unknown> | null) ?? null;
      if (quarantined?.body_omitted) {
        const { compiled_truth: _b, timeline: _t, ...rest } = v;
        out.push({ ...rest, ...reason(v), quarantined });
        continue;
      }
      if (isSegmentedPage(v)) {
        const sized = await remoteVersionSize(ctx, v);
        const { compiled_truth: _b, timeline: _t, ...rest } = sized;
        out.push({ ...rest, ...reason(v), ...('body_unreadable' in sized || readsAsNonOwner(ctx) ? {} : { body_ref: { version_id: v.id, total_bytes: 'total_bytes' in sized ? sized.total_bytes : pageBodyBytes(v) } }) });
        continue;
      }
      if (asRemote === false) { out.push(v); continue; }
      // #8042: a third-party page's version reaches an untrusted reader quoted, as get_page's current body does;
      // GST-687: so does one whose snapshot tier is below the owner's (a version with no snapshot reads as unknown).
      // GST-4961: a version verified as the operator's own meeting notes (its stored text, its own write_origin, and the live page's trust) is quoted by tier alone.
      const tier = snapshotTiers.get(Number(v.id));
      const quote = quotesStored(v.type, tier, v.type === 'meeting' && await isOperatorAuthoredMeetingEdition(ctx.engine, { pageId: Number(v.page_id) }, v, tier, { historical: true, writeOrigin: versionOrigins.get(Number(v.id)) }));
      const live = lives.get(Number(v.page_id));
      const sourceId = live?.source_id ?? (ctx.sourceId === ALL_SOURCES ? undefined : ctx.sourceId);
      const omitRows = sourceId !== undefined
        ? await heldRowsForCaller(ctx.engine, asRemote, { sourceId, slug: live?.slug ?? String(p.slug), compiled_truth: v.compiled_truth, timeline: v.timeline })
        : worldOnlyFacts(asRemote) ? new Set([...worldFenceRows(v.compiled_truth), ...worldFenceRows(v.timeline)].map(row => row.rowNum)) : undefined;
      const body = async (text: string) => {
        const clean = sanitizeRemoteBody(text, { omitRows });
        // The version body answers through the same hidden-source filter as the live page (ops/pages.ts): a public
        // parent's citation of a page this caller cannot read never reaches a remote reader through history either.
        // Purge race (declared fail-closed): this body branch only runs for a remote-equivalent caller, and when
        // the page's row is already gone under a federated scope no source resolves to filter against — the body
        // blanks instead of returning the raw stored text.
        const visible = typeof sourceId === 'string' ? await withoutHiddenSourceBullets(ctx, sourceId, clean) : '';
        return quote && visible ? fenceTranscriptText(visible, String(p.slug)) : visible;
      };
      out.push({ ...v, compiled_truth: await body(v.compiled_truth), ...reason(v),
        ...(typeof v.timeline === 'string' ? { timeline: await body(v.timeline) } : {}), ...(quote ? { quoted: 'transcript' } : {}) });
    }
    return out;
  },
  scope: 'read',
  cliHints: { name: 'history', positional: ['slug'] },
};

/**
 * GBRA-217: a remote reader's `replaced_because` goes through the same sanitizer as the version bodies. GBRA-286
 * (#8042, GST-687): it is quoted when the write that gave it (the next snapshot, or the live page when none) is of a
 * third-party type or below the owner's tier, as that write's text is. A trusted local reader gets it as stored.
 */
async function remoteReasons(ctx: OperationContext, slug: string, versions: ReadonlyArray<{ id: number; replaced_because?: string | null }>):
  Promise<(v: { id: number; replaced_because?: string | null }) => { replaced_because?: string }> {
  const ids = versions.filter(v => typeof v.replaced_because === 'string').map(v => Number(v.id));
  if (ctx.remote === false || ids.length === 0) return () => ({});
  const writers = new Map((await ctx.engine.listVersionReasonWriters(ids)).map(r => [r.id, r] as const));
  return v => {
    if (typeof v.replaced_because !== 'string') return {};
    const clean = sanitizeRemoteBody(v.replaced_because);
    const writer = writers.get(Number(v.id));
    return { replaced_because: clean && quotesStored(writer?.type, writer?.tier) ? fenceTranscriptText(clean, slug) : clean };
  };
}

/**
 * A segmented version as a remote caller sees it: the size of its read projection (`total_bytes`, what get_page reports
 * for a segmented page), never the stored body_bytes, whose difference would say how much text the projection hides.
 * #10002: a version whose generation's rows no longer tile (repair segmented-tiling keeps the damaged generation as a
 * version) is listed with `body_unreadable: true` and no size, instead of refusing the whole list.
 */
async function remoteVersionSize<V extends { page_id: number; body_storage?: string; body_generation?: number; body_bytes?: number }>(ctx: OperationContext, v: V):
  Promise<V | Omit<V, 'body_bytes'> & ({ total_bytes: number } | { body_unreadable: true } | Record<never, never>)> {
  if (v.body_storage === 'segmented' && readsAsNonOwner(ctx)) {
    // A non-owner is told no size of a body stored in segments, not even the projection's: the answer is the same for every such version.
    const { body_bytes: _stored, ...rest } = v;
    return rest;
  }
  if (ctx.remote === false || v.body_storage !== 'segmented') return v;
  const { body_bytes: _stored, ...rest } = v;
  try {
    const body = await openSegmentedBody(ctx.engine, { pageId: v.page_id, generation: v.body_generation, hideHeld: worldOnlyFacts(ctx.remote) });
    return { ...rest, total_bytes: (await segmentedReadDocument(ctx.engine, body)).total };
  } catch (error) {
    if (error instanceof OperationError && error.code === 'page_body_rows_unreadable') return { ...rest, body_unreadable: true };
    throw error;
  }
}

const revert_version: Operation = {
  name: 'revert_version',
  idempotent: true,
  outputRedaction: 'no_stored_text',
  description: 'Restore a page to an earlier version from its history (a new revision; history is kept). Use when an edit must be undone. Needs write scope. On a revision conflict: re-read the page with get_page and resubmit with its revision.',
  params: {
    ...PAGE_MUTATION_PARAMS,
    slug: { type: 'string', required: true, description: 'Slug of the page to revert.' },
    version_id: { type: 'number', required: true, description: 'Numeric version id to revert to, as returned by get_versions. Not a version NUMBER offset — pass the id field.' },
    reason: REASON_PARAM,
  },
  mutating: true,
  scope: 'write',
  handler: async (ctx, p) => {
    const { pageMutationSource, submitPageMutation } = await import('../persistence/page-mutations.ts');
    pageMutationSource(ctx, p, 'revert_version');
    enforceClientSlugFence(ctx, p.slug as string, 'revert_version');
    if (ctx.dryRun) return { dry_run: true, action: 'revert_version', slug: p.slug, version_id: p.version_id };
    return submitPageMutation(ctx, { operation: 'revert_version', params: p, includeDanglingLinks: true });
  },
  cliHints: { name: 'revert', positional: ['slug', 'version_id'] },
};


/**
 * CLI→MCP gap-closure wave — read-only view of the content-quality gate
 * (issue #1699). User story: an operator/agent reviewing what the gate hid or
 * flagged, remotely or via a thin-client CLI. Admin scope: enumerates
 * deliberately-hidden page slugs (the run_doctor posture). `quarantine scan`
 * (bulk re-import + re-embed) and `quarantine clear` (the trust decision —
 * same class as extraction_review) stay CLI-only.
 */
const quarantine_list: Operation = {
  name: 'quarantine_list',
  mutating: false,
  idempotent: true,
  outputRedaction: 'retrieval',
  description:
    'List quarantined (hidden) and optionally content-flagged pages by scanning page ' +
    'frontmatter, newest-updated first. When truncated is true, count is a LOWER BOUND — ' +
    'raise max_scan/limit or run the quarantine list command on the brain host for the full ' +
    'set. Clearing a marker is a local-only trust decision (CLI).',
  params: {
    include_flagged: { type: 'boolean', required: false, description: 'Also list content_flag pages (searchable-but-warned). Default false.' },
    limit: { type: 'number', required: false, description: 'Max rows returned (default 200, cap 1000).' },
    max_scan: { type: 'number', required: false, description: 'Max pages scanned (default 20000, cap 100000).' },
  },
  scope: 'admin',
  area: 'admin',
  handler: async (ctx, p) => {
    const {
      collectQuarantineRows,
      QUARANTINE_LIST_DEFAULT_LIMIT, QUARANTINE_LIST_MAX_LIMIT,
      QUARANTINE_SCAN_DEFAULT, QUARANTINE_SCAN_MAX,
    } = await import('../../commands/quarantine.ts');
    const rawLimit = typeof p.limit === 'number' && Number.isFinite(p.limit) ? p.limit : QUARANTINE_LIST_DEFAULT_LIMIT;
    const rawScan = typeof p.max_scan === 'number' && Number.isFinite(p.max_scan) ? p.max_scan : QUARANTINE_SCAN_DEFAULT;
    const { rows, scanned, truncated } = await collectQuarantineRows(ctx.engine, {
      includeFlagged: p.include_flagged === true,
      limit: Math.max(1, Math.min(QUARANTINE_LIST_MAX_LIMIT, rawLimit)),
      maxScan: Math.max(1, Math.min(QUARANTINE_SCAN_MAX, rawScan)),
      ...sourceScopeOpts(ctx),
    });
    return { schema_version: 1, count: rows.length, truncated, scanned, rows };
  },
};

/**
 * #6696 B2 (Garry decision d2b): banded brain health for any read-scope caller,
 * the `verify.mcp` of every write-capacity fix. Capacity band with a days band,
 * write-failure, ghost-page and unsearchable-chunk counts as bands, scoped to
 * the sources the caller may read; no slugs, paths or exact counters.
 */
const get_brain_health: Operation = {
  name: 'get_brain_health',
  mutating: false,
  idempotent: true,
  outputRedaction: 'no_stored_text',
  description: 'Brain health as bands for agents without admin scope: write capacity (ok, low or critical, with a days band) and counts of write failures, ghost pages and unsearchable chunks as bands, for the sources you can read. No slugs. Cached 60 s.',
  params: {},
  handler: async (ctx) => {
    const scope = sourceScopeOpts(ctx);
    const sourceIds = scope.sourceIds ?? (scope.sourceId ? [scope.sourceId] : undefined);
    return (await import('../../commands/doctor/brain-health-bands.ts')).readBrainHealthBands(ctx.engine, { sourceIds });
  },
  scope: 'read',
};

// Ops in EXACTLY the canonical `operations` array order.
export const adminOperations: Operation[] = [
  get_stats, get_health, run_doctor, get_brain_health, get_versions, revert_version,
  get_brain_identity, quarantine_list,
];
