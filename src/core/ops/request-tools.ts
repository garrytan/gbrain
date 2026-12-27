/**
 * request_tools operation cluster — pure move from operations.ts (v0.46.x
 * tranche 3): the WP4 (T9) discovery + pull-based per-client surface-unlock
 * op, its persist rate limiter (+ test seam), and the visibleOpsForCaller
 * catalog filter. Op const stays module-private; `requestToolsOperations`
 * below is spliced into the canonical `operations` array in ../operations.ts
 * at the cluster's original position. Never import from '../operations.ts'
 * here STATICALLY (cycle) — visibleOpsForCaller needs the assembled op list,
 * so it loads it via dynamic import inside the call path (the verbs.ts house
 * pattern: by the time a handler runs, operations.ts has finished loading).
 */

// WP4 (request_tools): the static imports below are runtime leaves
// relative to operations.ts (no import cycles back into it). The cyclic
// dependencies — src/mcp/surface.ts (→ brain-allowlist → operations),
// src/mcp/publish-gates.ts (→ operations), and the assembled `operations`
// array itself — are loaded via dynamic import inside the handler instead
// (the verbs.ts house pattern).
import { isUndefinedColumnError } from '../utils.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { suggestNearest } from '../levenshtein.ts';
import { hasScope, operationScopesAllowed } from '../scope.ts';
import { RateLimiter } from '../../mcp/rate-limit.ts';
import { writeSurfaceChangeAudit } from '../surface-audit.ts';
import type { Operation, OperationContext } from './contract.ts';
import { OperationError, opError } from './contract.ts';
import { hostFix, invalidParam } from './op-fix.ts';

/** stdio and legacy bearer tokens have no per-client surface row: the server's own start flag decides. */
const NO_CLIENT_SURFACE = 'no per-client surface on this transport; the server surface is set on the host with `gbrain serve --surface <verbs|core|starter|full>`';
import { opAllowedForBoundClient } from './context.ts';

// --- WP4 (T9): request_tools — discovery + pull-based per-client unlock ---

/**
 * D14.5: per-client rate limit on the persist branch (~5 surface persists /
 * hour / client). Module-level token bucket (bounded LRU — attacker-chosen
 * client ids can't grow memory); `let` + reset seam so tests don't leak
 * bucket state across files.
 */
let requestToolsPersistLimiter = new RateLimiter({ limit: 5, windowMs: 3_600_000, lruCap: 5_000 });

/** Test seam: fresh persist-rate-limit buckets. */
export function __resetRequestToolsPersistLimiterForTests(): void {
  requestToolsPersistLimiter = new RateLimiter({ limit: 5, windowMs: 3_600_000, lruCap: 5_000 });
}

/**
 * One-line catalog summary: the first sentence of an op description,
 * capped. Non-contractual rendering — full schemas come from the
 * `{tools: [...]}` branch.
 */
function firstSentenceOf(description: string): string {
  const t = description.trim();
  const m = t.match(/^.*?[.!?](?=\s|$)/);
  const s = (m ? m[0] : t).trim();
  return s.length > 160 ? `${s.slice(0, 157)}...` : s;
}

type CatalogDetail = 'summary' | 'full';
interface SummaryCatalogGroup { area: string; one_line: string; tools: string[] }
interface FullCatalogGroup { area: string; one_line: string; tools: Array<{ name: string; one_line: string }> }

/** Concise, neutral one-line summaries per catalog area (never embed hidden op names). */
const AREA_SUMMARIES: Readonly<Record<string, string>> = {
  'action-ledger': 'Outside action log, summary totals, and entries.',
  admin: 'Brain stats, health, doctor, usage, and maintenance.',
  advisor: 'Ranked read-only upkeep recommendations for the brain.',
  'agent-policy': 'Agent action policy checks, rules, and spend holds.',
  chronicle: 'Dated events, daily timeline views, and backfill.',
  code: 'Code symbol definitions, references, call graphs, and impact.',
  correct: 'Record a user correction as a standing rule and fact fix.',
  discovery: 'Tool catalog discovery and surface expansion.',
  entities: 'Extraction review and identity links.',
  facts: 'Permanent fact removal and purge operations.',
  files: 'Local file listing, upload, registration, and verification.',
  household: 'Household tasks, due items, and at-risk tracking.',
  identity: 'Brain identity and caller access info.',
  ingest: 'Ingestion activity logging and log reads.',
  insights: 'Salience, anomalies, trajectories, experts, and takeaways.',
  jobs: 'Background jobs, agent runs, and event watches.',
  links: 'Wikilinks, backlinks, graph traversal, and orphans.',
  loops: 'Open loops waiting on follow-up, close, or mute.',
  memory: 'Fact extraction, memory confirmation, and proposals.',
  'memory-settings': 'Memory writeback and per-conversation save settings.',
  'memory-verbs': 'Core memory verbs for reading, saving, and context packs.',
  onboarding: 'Onboarding status and initial job proposals.',
  ontology: 'Ontology dimensions, proposals, and conflicts.',
  other: 'Connectors, source inspection, and storage registration.',
  pages: 'Pages, edits, batch writes, uploads, versions, and receipts.',
  questions: 'Pinned questions, refresh, and status tracking.',
  schema: 'Schema packs, linting, type graphs, and mutations.',
  search: 'Keyword and hybrid retrieval, evidence, and tuning.',
  secrets: 'Reveal stored secret values.',
  skills: 'Skill catalog, assets, revisions, policies, and sync.',
  sources: 'Registered brain sources and path resolution.',
  storage: 'Archived object storage lookup, listing, and reads.',
  sync: 'Synchronize brain sources with the database.',
  tags: 'Page tag listing and updates.',
  takes: 'Editorial opinions, reasoning, scorecards, and calibration.',
  timeline: 'Timelines, dated entries, and conflict checks.',
};

function areaOneLine(area: string, areaOps: Operation[]): string {
  if (Object.hasOwn(AREA_SUMMARIES, area)) return AREA_SUMMARIES[area];
  const fallback = firstSentenceOf(areaOps[0]?.description ?? area);
  return fallback.length > 120 ? `${fallback.slice(0, 117)}...` : fallback;
}

function buildCatalog(ops: Operation[], full: boolean): SummaryCatalogGroup[] | FullCatalogGroup[] {
  const groups = new Map<string, Operation[]>();
  for (const op of ops) {
    // Area names are non-contractual grouping labels (amendment 22).
    const area = op.area ?? 'other';
    const bucket = groups.get(area) ?? [];
    bucket.push(op);
    groups.set(area, bucket);
  }
  const sorted = [...groups.entries()].sort(([a], [b]) => a.localeCompare(b));
  if (full) {
    return sorted.map(([area, areaOps]) => ({
      area,
      one_line: areaOneLine(area, areaOps),
      tools: areaOps.map(op => ({ name: op.name, one_line: firstSentenceOf(op.description) })),
    }));
  }
  return sorted.map(([area, areaOps]) => ({
    area,
    one_line: areaOneLine(area, areaOps),
    tools: areaOps.map(op => op.name),
  }));
}

/**
 * The set of ops VISIBLE to this caller (never leak hidden names — C8/
 * amendment 11 class): bounded by the server ceiling (ops above it can
 * never be served, so naming them would recreate listed-but-denied at the
 * persist level), minus localOnly on network transports (stdio and the
 * trusted local CLI keep them — D7), minus ops outside the caller's scopes
 * (agent-callable carve-out per FOV-4), minus bound-client-fenced ops (same
 * predicate as tools/list, ENG-3), minus publish-gated ops whose gate is off.
 * Two DISTINCT caller axes here: localOnly visibility is the transport-
 * LOCALITY axis (stdio pipe or trusted local CLI can call localOnly ops, D7),
 * while publish gates are the owner-CONSENT axis and exempt ONLY
 * ctx.remote === false (assertPublishEnabled + the advisor inline gate) —
 * stdio dispatches remote:true, so its catalog subtracts gate-off ops or it
 * advertises tools that deny at call time. A failed gate read hides the gated
 * ops, fail-closed.
 */
async function visibleOpsForCaller(
  ctx: OperationContext,
  ceiling: 'verbs' | 'core' | 'starter' | 'full',
): Promise<Operation[]> {
  // The assembled op list lives in ../operations.ts, which spreads THIS
  // module's array — so it must never be imported statically here. Loaded
  // lazily instead (the verbs.ts house pattern); by the time any handler
  // runs, operations.ts has finished evaluating.
  const { operations } = await import('../operations.ts');
  const { filterOpsForSurface } = await import('../../mcp/surface.ts');
  // Locality axis: the stdio pipe or the local CLI (remote strictly false)
  // CAN call localOnly ops, so hiding those would make the catalog dishonest.
  const canSeeLocalOnly = ctx.transport === 'stdio' || ctx.remote === false;
  // Consent axis: publish-gate enforcement exempts ONLY remote === false —
  // stdio is remote:true, so it is gate-subject like every other agent caller.
  const gateExempt = ctx.remote === false;

  let gateDisabled: ReadonlySet<string> = new Set();
  if (!gateExempt) {
    try {
      const { disabledOpsForPublishGates } = await import('../../mcp/publish-gates.ts');
      gateDisabled = await disabledOpsForPublishGates(ctx.engine, ctx.config, { transport: ctx.transport, auth: ctx.auth, checkCaller: true });
    } catch {
      // Fail-closed: if the resolver can't even load, hide every gated op.
      gateDisabled = new Set(operations.filter(o => o.publishGateKey).map(o => o.name));
    }
  }

  // Local stdio without ctx.auth reads the verified local writer grant (matching stdioVisibleTools).
  let stdioScopes: readonly string[] | null = null;
  let stdioAllowedOps: readonly string[] | null = null;
  if (ctx.transport === 'stdio' && !ctx.auth && ctx.remote !== false) {
    try {
      const { isEngineDegraded } = await import('../degraded-marker.ts');
      if (!isEngineDegraded(ctx.engine)) {
        const { readLocalWriter, verifyLocalWriter } = await import('../persistence/identity.ts');
        const verified = await verifyLocalWriter(ctx.engine, await readLocalWriter(ctx.engine, 'stdio'));
        if (verified.remote) {
          stdioScopes = verified.grant.scopes.filter(s => s !== 'agent');
          stdioAllowedOps = verified.grant.operations;
        }
      }
    } catch (err) { // silent-read-ok: fail closed to no local-writer requiredScopes grants when writer identity cannot be read
      rethrowCapabilityRefusal(err);
    }
  }
  const { readTrustHandling } = await import('../eligibility/registry.ts');

  // Auth-less transports (stdio) and grandfathered legacy bearer tokens
  // (empty scopes array — that transport does no call-time scope checks
  // either) skip scope filtering for ordinary ops, while still honoring
  // verified local writer scopes for capability-scoped ops.
  const scopes = ctx.auth?.scopes && ctx.auth.scopes.length > 0 ? ctx.auth.scopes : stdioScopes;
  const authAllowedOps = ctx.auth?.allowedOperations ?? null;
  const minTrust = ctx.auth?.minTrust;

  return filterOpsForSurface(operations, ceiling, undefined, ctx.stdioSurface?.enabledPackOps.size ? ctx.stdioSurface.enabledPackOps : undefined).filter(op =>
    (canSeeLocalOnly || !op.localOnly)
    && !(ctx.remote !== false && ctx.transport === 'stdio' && !ctx.auth && op.scope === 'agent')
    && (ctx.remote === false || (scopes === null && !op.requiredScopes?.length)
      || (ctx.transport === 'stdio' && !ctx.auth && !op.requiredScopes?.length)
      || operationScopesAllowed(scopes ?? [], op))
    && (authAllowedOps == null || authAllowedOps.includes(op.name))
    && (!op.requiredScopes?.length || ctx.auth != null || stdioAllowedOps == null || stdioAllowedOps.includes(op.name))
    && !(minTrust && (op.scope ?? 'read') === 'read' && readTrustHandling(op) === 'labeled')
    && opAllowedForBoundClient(ctx.auth, op)
    && !gateDisabled.has(op.name),
  );
}

/**
 * MCP clients (initialize `clientInfo.name`) that build the model's tool list
 * once and never take a tool request_tools adds in the same turn, read from
 * their source: Codex 0.170 logs tools/list_changed and drops it (its refresh
 * is the off-by-default `mcp_tool_list_changed` feature, read per turn), and
 * OpenClaw 2026.11 drops its cached catalog on tools/list_changed but builds a
 * run's tools when the run starts. For these clients request_tools says so
 * instead of telling the model to call the new tools now.
 */
const NO_MIDTURN_RELOAD: Readonly<Record<string, string>> = {
  'codex-mcp-client': 'Codex does not reload its tool list after tools/list_changed (unless its experimental mcp_tool_list_changed feature is on, and then only from the next turn), so you cannot call these tools in this turn. Answer with the tools already in your list. For every tool from the start of a session, the user re-registers gbrain with `gbrain setup codex --surface full`.',
  'openclaw-bundle-mcp': "OpenClaw builds its tool list when a run starts, so these tools become callable from the user's next message in this session, not in this run. Answer now with the tools already in your list. For every tool from the start of a session, the user moves gbrain's OpenClaw entry to `serve --surface full` (`gbrain setup openclaw` prints the command).",
};

function midTurnReloadNote(ctx: OperationContext): string | undefined {
  const client = ctx.mcpCaller?.client;
  return client && Object.hasOwn(NO_MIDTURN_RELOAD, client) ? NO_MIDTURN_RELOAD[client] : undefined;
}

/**
 * Stdio branch of the {surface} call: widen this session's allow-set (the
 * one tools/list and dispatch share), never past `--access read-only` or
 * GBRAIN_MCP_FORCE_SURFACE, then answer with the newly allowed tools'
 * schemas so a client that ignores `tools/list_changed` can call them by
 * name. Nothing is written; a new session starts at the registered surface.
 */
/**
 * GST-4055: a client that opens a new MCP session for every call and keeps the tool list it read at registration (QM
 * does both) never sees a session widen or a later tools/list. Nothing persists a stdio widen (stdio has no client
 * identity to bind it to), so the registration has to carry the surface.
 */
const STATELESS_CLIENT_NOTE = (surface: string) =>
  `A client that opens a new session for every call, or never re-reads tools/list, gets these tools only when gbrain is registered with them: --surface ${surface} --advertise ${surface} (a narrower --advertise or mcp.advertised_surface still hides them from tools/list).`;

/** How many tools this stdio session serves and tools/list leaves out. */
async function unlistedCount(ctx: OperationContext, surface: 'verbs' | 'core' | 'starter' | 'full'): Promise<number> {
  const isListed = ctx.toolAccess?.isListed;
  if (!isListed) return 0;
  const listed = await Promise.all((await visibleOpsForCaller(ctx, surface)).map(op => isListed(op)));
  return listed.filter(shown => !shown).length;
}

async function widenStdioSession(ctx: OperationContext, requested: 'verbs' | 'core' | 'starter' | 'full'): Promise<Record<string, unknown>> {
  const session = ctx.stdioSurface!;
  const { clampSurface, LOAD_BY_NAME_NOTE, sessionWidenAllowed, surfaceWiderThan } = await import('../../mcp/surface.ts');
  session.widenAllowed = await sessionWidenAllowed(ctx.engine, ctx.config);
  const persistent = `For a lasting change, set GBRAIN_SURFACE=${requested} in the env of this harness's MCP server entry for gbrain (or re-register the server with --surface ${requested}) and start a new session.`;
  const target = clampSurface(requested);
  const wider = surfaceWiderThan(target, session.surface);
  if (wider && !session.widenAllowed) {
    throw opError('permission_denied',
      'Session widening is off on this brain (mcp.allow_session_widen is false), so request_tools cannot add tools to this stdio session.',
      `${persistent} The user can turn session widening back on with \`gbrain config set mcp.allow_session_widen true\`.`,
      { fix: hostFix(ctx, ['gbrain', 'config', 'set', 'mcp.allow_session_widen', 'true'],
        `Turns stdio session widening back on (the brain owner turned it off). ${persistent}`) });
  }
  if (!wider) {
    const lasting = session.surface === session.registered
      ? 'in this session and in every new one'
      : `in this session, which was widened earlier; a new session starts at the registered surface ('${session.registered}') again`;
    return { persisted: false, scope: 'session', surface: session.surface, widened: false,
      note: target !== requested
        ? `GBRAIN_MCP_FORCE_SURFACE caps this server at '${target}', so this session stays at '${session.surface}'.`
        : `This session already serves '${session.surface}', which includes everything in '${requested}'. Its tools are callable by name ${lasting}, even when tools/list shows fewer (a server started with --advertise lists only part of it). ${await unlistedCount(ctx, session.surface) > 0 ? `${LOAD_BY_NAME_NOTE} ` : ''}${STATELESS_CLIENT_NOTE(requested)}` };
  }
  if (ctx.dryRun) return { persisted: false, scope: 'session', dry_run: true, surface: target, previous: session.surface };
  const change = session.widen(target);
  const added = new Set(change.added);
  const { buildToolDefs } = await import('../../mcp/tool-defs.ts');
  const { resolveStrictParamsMode } = await import('../../mcp/validate-params.ts');
  const strictParams = (await resolveStrictParamsMode(ctx.engine, ctx.config)) === 'reject';
  const allVisible = await visibleOpsForCaller(ctx, target);
  const callableNames = new Set(allVisible.map(op => op.name));
  const visible = allVisible.filter(op => added.has(op.name));
  return {
    persisted: false, scope: 'session', surface: target, previous: change.from,
    tools: buildToolDefs(visible, { strictParams, isCallable: n => callableNames.has(n) }),
    note: `This session now serves '${target}' (tools/list_changed was sent). ${midTurnReloadNote(ctx) ?? 'Call the new tools by name now; their schemas are above.'} A new session starts at the registered surface again. ${STATELESS_CLIENT_NOTE(requested)} ${persistent}`,
  };
}

async function enableStdioPack(ctx: OperationContext, pack: import('../../mcp/packs.ts').ToolPackName): Promise<Record<string, unknown>> {
  const session = ctx.stdioSurface!;
  const { isReadOnlyOperation, packOps, readForceSurfaceEnv, sessionWidenAllowed } = await import('../../mcp/surface.ts');
  const persistent = 'For a lasting full tool surface, set GBRAIN_SURFACE=full in the env of this harness\'s MCP server entry for gbrain (or re-register with --surface full) and start a new session.';
  const packSet = packOps(pack);
  const visiblePackOps = (await visibleOpsForCaller(ctx, 'full')).filter(op =>
    packSet.has(op.name) && (!session.readOnly || isReadOnlyOperation(op)),
  );
  if (session.surface === 'full') {
    if (ctx.dryRun) {
      return { persisted: false, scope: 'session', dry_run: true, pack, already_available: true, surface: session.surface, enabled_packs: [...session.enabledPacks] };
    }
    const { buildToolDefs } = await import('../../mcp/tool-defs.ts');
    const { resolveStrictParamsMode } = await import('../../mcp/validate-params.ts');
    const strictParams = (await resolveStrictParamsMode(ctx.engine, ctx.config)) === 'reject';
    if (visiblePackOps.length > 0) ctx.revealTools?.(visiblePackOps.map(op => op.name));
    const fullVisibleNames = new Set((await visibleOpsForCaller(ctx, 'full')).filter(op => !session.readOnly || isReadOnlyOperation(op)).map(op => op.name));
    return {
      persisted: false, scope: 'session', pack, enabled: visiblePackOps.length > 0, already_available: true,
      surface: session.surface, enabled_packs: [...session.enabledPacks],
      tools: buildToolDefs(visiblePackOps, { strictParams, isCallable: n => fullVisibleNames.has(n) }),
      note: visiblePackOps.length > 0
        ? `This session already serves 'full', which includes every callable tool in the '${pack}' pack.`
        : `No tools from the '${pack}' pack are callable on this connection right now (check publish gates, read-only access, or granted scopes).`,
    };
  }
  session.widenAllowed = await sessionWidenAllowed(ctx.engine, ctx.config);
  if (!session.widenAllowed) {
    throw opError('permission_denied',
      'Session widening is off on this brain (mcp.allow_session_widen is false), so request_tools cannot load opt-in packs into this stdio session.',
      `${persistent} The user can turn session widening back on with \`gbrain config set mcp.allow_session_widen true\`.`,
      { fix: hostFix(ctx, ['gbrain', 'config', 'set', 'mcp.allow_session_widen', 'true'],
        `Turns stdio session widening back on (the brain owner turned it off). ${persistent}`) });
  }
  const forced = readForceSurfaceEnv();
  if (forced && forced !== 'full') {
    return {
      persisted: false, scope: 'session', pack, enabled: false, surface: session.surface,
      enabled_packs: [...session.enabledPacks], tools: [],
      note: `GBRAIN_MCP_FORCE_SURFACE caps this server at '${forced}', so opt-in pack '${pack}' cannot be enabled in this session.`,
    };
  }
  if (ctx.dryRun) {
    return { persisted: false, scope: 'session', dry_run: true, pack, surface: session.surface, enabled_packs: [...session.enabledPacks] };
  }
  const { buildToolDefs } = await import('../../mcp/tool-defs.ts');
  const { resolveStrictParamsMode } = await import('../../mcp/validate-params.ts');
  const strictParams = (await resolveStrictParamsMode(ctx.engine, ctx.config)) === 'reject';
  if (visiblePackOps.length === 0) {
    return {
      persisted: false, scope: 'session', pack, enabled: false, surface: session.surface,
      enabled_packs: [...session.enabledPacks], tools: [],
      note: `No tools from the '${pack}' pack are callable on this connection right now (check publish gates, read-only access, or granted scopes).`,
    };
  }
  const grantedNames = visiblePackOps.map(op => op.name);
  session.enablePack(pack, grantedNames);
  ctx.revealTools?.(grantedNames);
  const currentCallable = new Set([
    ...(await visibleOpsForCaller(ctx, session.surface)).filter(op => !session.readOnly || isReadOnlyOperation(op)).map(op => op.name),
    ...grantedNames,
  ]);
  return {
    persisted: false, scope: 'session', pack, enabled: true, surface: session.surface,
    enabled_packs: [...session.enabledPacks],
    tools: buildToolDefs(visiblePackOps, { strictParams, isCallable: n => currentCallable.has(n) }),
    note: `Opt-in pack '${pack}' is now enabled for this session (tools/list_changed was sent). ${midTurnReloadNote(ctx) ?? 'Call its tools by name now; their schemas are above.'} A new session starts at the registered surface again. ${persistent}`,
  };
}

const request_tools: Operation = {
  name: 'request_tools',
  idempotent: false,
  outputRedaction: 'no_stored_text',
  description: 'Tools: {} lists catalog; {tools} schemas; {pack} opt-in pack; {surface} widens.',
  area: 'discovery',
  // FOV-4: callable by read OR agent scope — discovery for every token class.
  agentCallable: true,
  params: {
    tools: {
      type: 'array',
      items: { type: 'string' },
      description: 'Tool names.',
    },
    pack: {
      type: 'string',
      enum: ['household', 'action-policy', 'skills'],
      description: 'Opt-in pack.',
    },
    surface: {
      type: 'string',
      enum: ['verbs', 'starter', 'full'],
      description: 'New surface.',
    },
    area: {
      type: 'string',
      description: 'Area.',
      fullSurfaceOnly: true,
    },
    detail: {
      type: 'string',
      enum: ['summary', 'full'],
      description: 'Level.',
      fullSurfaceOnly: true,
    },
  },
  scope: 'read',
  // D9: mutating because the persist branch writes oauth_clients.surface.
  // The bound-client fence exempts it via BOUND_CLIENT_META_OPS (see the
  // carve-out comment at opAllowedForBoundClient); the persist branch
  // self-enforces ceiling + operator lock + scopes + rate limit.
  mutating: true,
  handler: async (ctx, p) => {
    const { grantedCompatOpsForAuth, surfaceWiderThan, isMcpSurface, clampSurface, isToolPackName, packForOp, packOps, TOOL_PACK_NAMES, TOOL_PACKS } = await import('../../mcp/surface.ts');
    const rawDetail = p.detail as string | undefined;
    if (rawDetail !== undefined && rawDetail !== 'summary' && rawDetail !== 'full') {
      throw invalidParam(ctx, 'request_tools', 'detail', 'detail must be one of: summary, full (got an unrecognized value)', { choices: ['summary', 'full'] });
    }
    const detailMode = rawDetail as CatalogDetail | undefined;

    // Unset ceiling (local CLI / direct dispatch) = 'full' — trusted-local
    // callers were never surface-bounded.
    const ceiling = ctx.surfaceCeiling ?? 'full';

    // Validate pack before any combined surface mutation so invalid pack never widens a session.
    if (p.pack !== undefined && !isToolPackName(p.pack)) {
      throw invalidParam(ctx, 'request_tools', 'pack', `pack must be one of: ${TOOL_PACK_NAMES.join(', ')} (got an unrecognized value)`, { choices: [...TOOL_PACK_NAMES] });
    }

    // Combined {surface, pack} / {surface, tools} / {pack, tools} calls apply the surface or pack change first.
    if (p.surface !== undefined && (p.pack !== undefined || p.tools !== undefined)) {
      const surfaceChange = await request_tools.handler(ctx, { surface: p.surface }) as Record<string, unknown>;
      const changed = !surfaceChange.dry_run && (surfaceChange.persisted === true || surfaceChange.scope === 'session') && isMcpSurface(surfaceChange.surface as string);
      const nextCtx = changed ? { ...ctx, surface: surfaceChange.surface as OperationContext['surface'] } : ctx;
      const rest: Record<string, unknown> = {};
      if (p.pack !== undefined) rest.pack = p.pack;
      if (p.tools !== undefined) rest.tools = p.tools;
      if (detailMode !== undefined) rest.detail = detailMode;
      return { ...(await request_tools.handler(nextCtx, rest) as Record<string, unknown>), surface_change: surfaceChange };
    }
    if (p.pack !== undefined && p.tools !== undefined) {
      const packChange = await request_tools.handler(ctx, { pack: p.pack }) as Record<string, unknown>;
      const nextParams: Record<string, unknown> = { tools: p.tools };
      if (detailMode !== undefined) nextParams.detail = detailMode;
      return { ...(await request_tools.handler(ctx, nextParams) as Record<string, unknown>), pack_change: packChange };
    }

    // ── opt-in pack branch ({pack}) ─────────────────────────────────────
    if (p.pack !== undefined) {
      const pack = p.pack;
      const clientId = ctx.auth?.clientId;
      if (!clientId && ctx.transport === 'stdio' && ctx.stdioSurface) return enableStdioPack(ctx, pack);
      const packSet = packOps(pack);
      const visibleAtCeiling = await visibleOpsForCaller(ctx, ceiling);
      const visiblePackOps = visibleAtCeiling.filter(op => packSet.has(op.name));
      const { buildToolDefs } = await import('../../mcp/tool-defs.ts');
      const { resolveStrictParamsMode } = await import('../../mcp/validate-params.ts');
      const strictParams = (await resolveStrictParamsMode(ctx.engine, ctx.config)) === 'reject';
      const effectiveSurface = ctx.surface ?? (ctx.remote === false ? 'full' : ceiling);
      const grantedCompat = grantedCompatOpsForAuth(ctx.auth, effectiveSurface, ceiling);
      const alreadyAvailable = effectiveSurface === 'full' || ctx.remote === false
        || (visiblePackOps.length > 0 && visiblePackOps.every(op => grantedCompat.has(op.name)));
      if (visiblePackOps.length === 0) {
        return {
          persisted: false, pack, enabled: false, surface: effectiveSurface, tools: [],
          note: `No tools from the '${pack}' pack are available within this connection's '${ceiling}' ceiling and current scopes or publish gates.`,
        };
      }
      const compatNames = alreadyAvailable ? [] : visiblePackOps.filter(op => grantedCompat.has(op.name)).map(op => op.name);
      const partialPrefix = compatNames.length > 0
        ? `Granted starter-compatible tools from '${pack}' (${compatNames.join(', ')}) are already callable on this connection. `
        : '';
      const effectiveCallable = new Set([
        ...(effectiveSurface === ceiling ? visibleAtCeiling : await visibleOpsForCaller(ctx, effectiveSurface)).map(op => op.name),
        ...compatNames,
      ]);
      return {
        persisted: false, pack, enabled: alreadyAvailable,
        ...(alreadyAvailable ? { already_available: true } : {}),
        surface: effectiveSurface,
        tools: buildToolDefs(visiblePackOps, { strictParams, isCallable: n => effectiveCallable.has(n) }),
        note: alreadyAvailable
          ? `This connection already serves '${effectiveSurface}', which includes every callable tool in the '${pack}' pack.`
          : `${partialPrefix}The rest of opt-in pack '${pack}' is outside this connection's '${effectiveSurface}' surface; call request_tools {"surface":"full"} to persist the full surface for this client (within the server ceiling), then re-issue tools/list.`,
      };
    }

    // ── persist branch ({surface}) ──────────────────────────────────────
    if (p.surface !== undefined) {
      const requested = p.surface as string;
      if (requested !== 'verbs' && requested !== 'starter' && requested !== 'full') {
        // Backstop for direct handler calls — MCP dispatch already rejects
        // via the enum in validateParams (invalid_params naming the valid set).
        throw invalidParam(ctx, 'request_tools', 'surface', 'surface must be one of: verbs, starter, full (got an unrecognized value)', { choices: ['verbs', 'starter', 'full'] });
      }
      const clientId = ctx.auth?.clientId;
      if (!clientId && ctx.transport === 'stdio' && ctx.stdioSurface) return widenStdioSession(ctx, requested);
      if (!clientId) {
        // No per-token identity and no stdio session: a surface persist has nowhere to land.
        return { persisted: false, reason: NO_CLIENT_SURFACE };
      }
      if (surfaceWiderThan(requested, ceiling)) {
        const e = opError(
          'permission_denied',
          `surface '${requested}' is above this server's ceiling '${ceiling}' (D2: per-client surfaces narrow, never widen).`,
          `The brain host's operator caps this server at surface '${ceiling}'; a wider surface needs that server restarted with \`gbrain serve --surface ${requested}\`. Tools outside '${ceiling}' stay unavailable on this connection until then.`,
          { fix: hostFix(ctx, ['gbrain', 'serve', '--surface', requested], 'The surface ceiling is a server start flag; only the host that runs the server can widen it.') },
        );
        e.detail = `ceiling=${ceiling}`; // amendment 4 key=value denial grammar; ENG-11 assign-after
        throw e;
      }
      let rows: Record<string, unknown>[];
      try {
        rows = await ctx.engine.executeRaw(
          `SELECT surface, surface_set_by FROM oauth_clients WHERE client_id = $1`,
          [clientId],
        );
      } catch (err) {
        if (isUndefinedColumnError(err, 'surface') || isUndefinedColumnError(err, 'surface_set_by')) {
          // D5: a capability-negotiation op never returns internal_error for
          // a pre-migration brain — report the gap and keep serving.
          return { persisted: false, reason: 'migration pending' };
        }
        throw err;
      }
      if (rows.length === 0) {
        // Legacy bearer tokens carry a clientId that is not an oauth_clients row.
        return { persisted: false, reason: NO_CLIENT_SURFACE };
      }
      const current = rows[0] as { surface?: string | null; surface_set_by?: string | null };
      const operatorLocked = () => {
        const e = opError(
          'permission_denied',
          "this client's surface is operator-pinned and cannot be self-changed (amendment 19).",
          `Ask the brain operator to change it: gbrain auth rescope-client ${clientId} --surface ${requested}`,
          { fix: hostFix(ctx, ['gbrain', 'auth', 'rescope-client', clientId, '--surface', requested],
            'The operator pinned this client\'s surface; only the brain host\'s operator can change a pin.') },
        );
        e.detail = 'locked_by=operator';
        return e;
      };
      if (current.surface_set_by === 'operator') throw operatorLocked();
      // A dry-run preview exercises every denial above but must not consume
      // the persist budget — the limiter meters actual writes only.
      if (ctx.dryRun) {
        return { persisted: false, dry_run: true, surface: requested, reason: 'dry_run' };
      }
      const rl = requestToolsPersistLimiter.check(clientId);
      if (!rl.allowed) {
        throw opError(
          'rate_limited',
          'surface persistence is rate-limited to ~5 changes per hour per client (D14.5).',
          `Nothing changed. Call request_tools with this surface again after ~${rl.retryAfter ?? 60}s.`,
        );
      }
      // Atomic re-check: a concurrent operator pin between the SELECT and
      // this UPDATE must still win.
      const updated = await ctx.engine.executeRaw(
        `UPDATE oauth_clients SET surface = $1, surface_set_by = 'self'
         WHERE client_id = $2 AND (surface_set_by IS DISTINCT FROM 'operator')
         RETURNING client_id`,
        [requested, clientId],
      );
      if (updated.length === 0) {
        // Concurrent operator pin won the race: the denial must not consume
        // the client's persist budget (the limiter meters actual writes).
        requestToolsPersistLimiter.refund(clientId);
        throw operatorLocked();
      }
      await writeSurfaceChangeAudit(ctx.engine, {
        actor: clientId,
        client_id: clientId,
        old: (current.surface as string | null) ?? null,
        new: requested,
        via: 'request_tools',
      });
      if (!ctx.notifyToolListChanged) return { persisted: true, surface: requested, note: 're-issue tools/list to see the new catalog' };
      const sent = await ctx.notifyToolListChanged().then(() => true, () => false);
      return { persisted: true, surface: requested, note: sent ? 'tools/list_changed was sent; re-issue tools/list to see the new catalog' : 're-issue tools/list to see the new catalog' };
    }

    // A widenable stdio session lists what request_tools {surface} can add, not only what it serves now.
    const session = ctx.transport === 'stdio' ? ctx.stdioSurface : undefined;
    const catalogCeiling = session && session.widenAllowed && !session.readOnly ? clampSurface('full') : ceiling;
    const visible = await visibleOpsForCaller(ctx, catalogCeiling);

    const catalog = (full = detailMode === 'full' || (detailMode === undefined && ctx.legacyBridgeCatalog === true)) => buildCatalog(visible, full);
    const visiblePacks = TOOL_PACK_NAMES.flatMap(name => {
      const spec = TOOL_PACKS[name];
      const tools = visible.filter(op => spec.ops.has(op.name)).map(op => op.name).sort();
      return tools.length > 0 ? [{ pack: spec.name, summary: spec.summary, tools }] : [];
    });
    const packArgHint = visiblePacks.length > 0
      ? `{pack: ${visiblePacks.map(pack => `"${pack.pack}"`).join('|')}}`
      : '';
    const catalogNote = session
      ? (!surfaceWiderThan(catalogCeiling, session.surface) && await unlistedCount(ctx, session.surface) > 0
        ? `Call request_tools {tools: ["name", ...]} for full schemas; it also adds those tools to your tool list${packArgHint ? `, as ${packArgHint} does for a pack` : ''}. {area: "name"} or {detail: "full"} gives per-tool summaries.`
        : session.widenAllowed
        ? `Call request_tools ${packArgHint ? `${packArgHint} to load an opt-in pack, ` : ''}{tools: ["name", ...]} for full schemas, {area: "name"} or {detail: "full"} for per-tool summaries, or {surface: "starter"|"full"} to add all tools to this session (nothing is written).`
        : 'Call request_tools {tools: ["name", ...]} for full schemas, or {area: "name"} or {detail: "full"} for per-tool summaries.')
      : `Call request_tools {tools: ["name", ...]} for full schemas${packArgHint ? `, ${packArgHint} for pack schemas` : ''}, {area: "name"} or {detail: "full"} for per-tool summaries, or {surface: "starter"|"full"} to persist a wider tool surface for your OAuth client (within the server ceiling), then re-issue tools/list.`;

    // ── descriptor branch (D5: read-only) ───────────────────────────────
    if (p.tools !== undefined) {
      const requested = (p.tools as unknown[]).filter((t): t is string => typeof t === 'string');
      // Registry definitions less the params dispatch refuses on this connection's surface (#9669): a starter op keeps the
      // full-surface-only params on its reviewed list (STARTER_CALLABLE_PARAMS) and drops the rest.
      const { operations } = await import('../operations.ts');
      const { filterCallableNestedParamDef, paramCallable } = await import('../../mcp/surface.ts');
      const callerSurface = ctx.surface ?? 'full';
      const surfaceParams = (op: Operation): Operation => ({
        ...op,
        params: Object.fromEntries(Object.entries(op.params)
          .filter(([key]) => paramCallable(op, key, callerSurface))
          .map(([key, def]) => [key, filterCallableNestedParamDef(op, def, key, callerSurface)])),
      });
      const visibleSet = new Set(visible.map(o => o.name));
      const byName = new Map(operations.filter(o => visibleSet.has(o.name)).map(o => [o.name, o]));
      const picked: Operation[] = [];
      const seen = new Set<string>();
      for (const name of requested) {
        if (seen.has(name)) continue;
        seen.add(name);
        const op = byName.get(name);
        if (op) picked.push(surfaceParams(op)); // invisible names silently omitted (D5)
      }
      if (picked.length === 0) {
        // D1: an empty or unknown-only list gets the catalog instead of `{tools: []}`.
        // Suggestions come only from the caller-visible set and requested names are
        // never echoed, so an existing-but-invisible name and a nonexistent one
        // produce the same bytes (no existence oracle).
        const visibleNames = visible.map(o => o.name);
        const didYouMean = [...new Set([...seen].map(name => suggestNearest(name, visibleNames)).filter((n): n is string => n !== null))].sort();
        return {
          tools: [],
          ...(didYouMean.length ? { did_you_mean: didYouMean } : {}),
          catalog: catalog(),
          total_tools: visible.length,
          note: `${seen.size ? 'None of the requested names is a tool this connection can call. ' : ''}${didYouMean.length ? 'The closest callable names are in did_you_mean; the' : 'The'} catalog lists every tool you can call. ${catalogNote}`,
        };
      }
      const { buildToolDefs } = await import('../../mcp/tool-defs.ts');
      const { resolveStrictParamsMode } = await import('../../mcp/validate-params.ts');
      const strictParams = (await resolveStrictParamsMode(ctx.engine, ctx.config)) === 'reject';
      // A widenable session's catalog reaches past what it serves; filter cross-references against the caller's effective callable set in every branch.
      const effectiveSurface = ctx.surface ?? (ctx.remote === false ? 'full' : ceiling);
      const baseCallable = catalogCeiling === effectiveSurface ? visibleSet : new Set((await visibleOpsForCaller(ctx, effectiveSurface)).map(o => o.name));
      const compat = grantedCompatOpsForAuth(ctx.auth, effectiveSurface, ceiling);
      const callable = new Set([
        ...baseCallable,
        ...[...compat].filter(n => visibleSet.has(n)),
        ...(session?.allowedOps ? [...session.allowedOps].filter(n => visibleSet.has(n)) : []),
      ]);
      if (ctx.revealTools && !ctx.dryRun) {
        const reachableOps = picked.filter(o => callable.has(o.name));
        const reachable = reachableOps.map(o => o.name);
        const outsideOps = picked.filter(o => !callable.has(o.name));
        const outside = outsideOps.map(o => `\`${o.name}\``);
        const outsidePacks = [...new Set(outsideOps.map(o => packForOp(o.name)).filter((n): n is NonNullable<typeof n> => n !== null))];
        const packHint = outsideOps.length > 0 && outsidePacks.length === 1 && outsideOps.every(o => packForOp(o.name) === outsidePacks[0])
          ? `request_tools {"pack":"${outsidePacks[0]}"} loads the ${outsidePacks[0]} pack (or request_tools {"surface":"full"} adds all tools)`
          : `request_tools {"surface":"full"} adds ${outside.length === 1 ? 'it' : 'them'}`;
        const reload = midTurnReloadNote(ctx);
        if (reload) {
          // Only a tool the client's latest tools/list answer carried is callable now; anything else waits for its next tool list.
          const served = ctx.toolAccess?.servedToClient, isListed = ctx.toolAccess?.isListed;
          const grows = isListed ? (await Promise.all(reachableOps.map(o => isListed(o)))).some(listed => !listed) : reachable.length > 0;
          if (reachable.length) ctx.revealTools(reachable);
          const tick = (names: string[]) => names.map(n => `\`${n}\``).join(', ');
          const fresh = reachable.filter(n => !served?.(n)), already = reachable.filter(n => served?.(n) === true);
          const parts = [
            fresh.length ? `${tick(fresh)} ${fresh.length === 1 ? 'is' : 'are'} now listed by this server${grows ? ' (tools/list_changed was sent)' : ''}.` : '',
            already.length ? `${tick(already)} ${already.length === 1 ? 'is' : 'are'} already in your tool list; call ${already.length === 1 ? 'it' : 'them'} directly.` : '',
            outside.length ? `${outside.join(', ')} ${outside.length === 1 ? 'is' : 'are'} outside this session's '${ceiling}' surface, so ${outside.length === 1 ? 'it is' : 'they are'} not listed; ${packHint} to this session.` : '',
            fresh.length || outside.length ? reload : '',
          ];
          return { tools: buildToolDefs(picked, { strictParams, isCallable: n => callable.has(n) }), listed: !outside.length, note: parts.filter(Boolean).join(' ') };
        }
        if (reachable.length) ctx.revealTools(reachable);
        if (!outside.length) return { tools: buildToolDefs(picked, { strictParams, isCallable: n => callable.has(n) }), listed: true, note: 'These tools are now in your tool list (tools/list_changed was sent); call them directly.' };
        return {
          tools: buildToolDefs(picked, { strictParams, isCallable: n => callable.has(n) }), listed: false,
          note: `${reachable.length ? `${reachable.map(n => `\`${n}\``).join(', ')} are now in your tool list (tools/list_changed was sent). ` : ''}${outside.join(', ')} are outside this session's '${ceiling}' surface, so they are not listed and cannot be called yet: call ${packHint} to this session, then call them by name.`,
        };
      }
      return { tools: buildToolDefs(picked, { strictParams, isCallable: n => callable.has(n) }) };
    }

    // ── single-area drill-down ({area}) ─────────────────────────────────
    if (p.area !== undefined) {
      const requestedArea = typeof p.area === 'string' ? p.area.trim().toLowerCase() : '';
      const areaOps = requestedArea ? visible.filter(op => (op.area ?? 'other') === requestedArea) : [];
      if (areaOps.length > 0) {
        return { catalog: buildCatalog(areaOps, detailMode !== 'summary'), total_tools: areaOps.length, note: catalogNote };
      }
      const visibleAreas = [...new Set(visible.map(op => op.area ?? 'other'))].sort();
      const nearest = requestedArea ? suggestNearest(requestedArea, visibleAreas) : null;
      return {
        ...(nearest ? { did_you_mean: [nearest] } : {}),
        catalog: catalog(),
        total_tools: visible.length,
        note: `${requestedArea ? 'No callable tools in that area. ' : ''}${nearest ? 'The closest available area is in did_you_mean; the' : 'The'} catalog lists every tool you can call. ${catalogNote}`,
      };
    }

    // ── catalog branch (no args or {detail}) ────────────────────────────
    return { catalog: catalog(), packs: visiblePacks, total_tools: visible.length, note: catalogNote };
  },
};

export const requestToolsOperations: Operation[] = [request_tools];
