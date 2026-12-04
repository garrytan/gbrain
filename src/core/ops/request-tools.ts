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
import { requireOauthClientColumns } from '../engine-sql/oauth-clients.ts';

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
      gateDisabled = await disabledOpsForPublishGates(ctx.engine, ctx.config, { transport: ctx.transport });
    } catch {
      // Fail-closed: if the resolver can't even load, hide every gated op.
      gateDisabled = new Set(operations.filter(o => o.publishGateKey).map(o => o.name));
    }
  }

  // Auth-less transports (stdio) and grandfathered legacy bearer tokens
  // (empty scopes array — that transport does no call-time scope checks
  // either) skip scope filtering: for them the whole surface IS callable,
  // so hiding by scope would make the catalog LESS honest, not more.
  const scopes = ctx.auth?.scopes && ctx.auth.scopes.length > 0 ? ctx.auth.scopes : null;

  return filterOpsForSurface(operations, ceiling).filter(op =>
    (canSeeLocalOnly || !op.localOnly)
    && (ctx.remote === false || (scopes === null && !op.requiredScopes?.length)
      || operationScopesAllowed(scopes ?? [], op))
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

async function widenStdioSession(ctx: OperationContext, requested: 'verbs' | 'core' | 'starter' | 'full'): Promise<Record<string, unknown>> {
  const session = ctx.stdioSurface!;
  const { clampSurface, sessionWidenAllowed, surfaceWiderThan } = await import('../../mcp/surface.ts');
  session.widenAllowed = await sessionWidenAllowed(ctx.engine, ctx.config);
  const persistent = `For a lasting change, set GBRAIN_SURFACE=${requested} in the env of this harness's MCP server entry for gbrain (or re-register the server with --surface ${requested}) and start a new session.`;
  if (!session.widenAllowed) {
    throw opError('permission_denied',
      'Session widening is off on this brain (mcp.allow_session_widen is false), so request_tools cannot add tools to this stdio session.',
      `${persistent} The user can turn session widening back on with \`gbrain config set mcp.allow_session_widen true\`.`,
      { fix: hostFix(ctx, ['gbrain', 'config', 'set', 'mcp.allow_session_widen', 'true'],
        `Turns stdio session widening back on (the brain owner turned it off). ${persistent}`) });
  }
  const target = clampSurface(requested);
  if (!surfaceWiderThan(target, session.surface)) {
    const lasting = session.surface === session.registered
      ? 'in this session and in every new one'
      : `in this session, which was widened earlier; a new session starts at the registered surface ('${session.registered}') again`;
    return { persisted: false, scope: 'session', surface: session.surface, widened: false,
      note: target !== requested
        ? `GBRAIN_MCP_FORCE_SURFACE caps this server at '${target}', so this session stays at '${session.surface}'.`
        : `This session already serves '${session.surface}', which includes everything in '${requested}'. Its tools are callable by name ${lasting}, even when tools/list shows fewer (a server started with --advertise lists only part of it). ${STATELESS_CLIENT_NOTE(requested)}` };
  }
  if (ctx.dryRun) return { persisted: false, scope: 'session', dry_run: true, surface: target, previous: session.surface };
  const change = session.widen(target);
  const added = new Set(change.added);
  const { buildToolDefs } = await import('../../mcp/tool-defs.ts');
  const { resolveStrictParamsMode } = await import('../../mcp/validate-params.ts');
  const strictParams = (await resolveStrictParamsMode(ctx.engine, ctx.config)) === 'reject';
  const visible = (await visibleOpsForCaller(ctx, target)).filter(op => added.has(op.name));
  return {
    persisted: false, scope: 'session', surface: target, previous: change.from,
    tools: buildToolDefs(visible, { strictParams }),
    note: `This session now serves '${target}' (tools/list_changed was sent). ${midTurnReloadNote(ctx) ?? 'Call the new tools by name now; their schemas are above.'} A new session starts at the registered surface again. ${STATELESS_CLIENT_NOTE(requested)} ${persistent}`,
  };
}

/**
 * The answer to a persisted surface: runs the caller's tools/list_changed hook when it has one. A served client of a
 * multi-user Rust brain server calls it too, after the server ran the persist (rust-engine/served/remote-whole-ops.ts).
 */
export async function persistedSurfaceAnswer(ctx: OperationContext, surface: string): Promise<Record<string, unknown>> {
  if (!ctx.notifyToolListChanged) return { persisted: true, surface, note: 're-issue tools/list to see the new catalog' };
  const sent = await ctx.notifyToolListChanged().then(() => true, () => false);
  return { persisted: true, surface, note: sent ? 'tools/list_changed was sent; re-issue tools/list to see the new catalog' : 're-issue tools/list to see the new catalog' };
}

const request_tools: Operation = {
  name: 'request_tools',
  idempotent: false,
  outputRedaction: 'no_stored_text',
  description: 'Tools: {} lists catalog; {tools} gets schemas; {surface} widens.',
  area: 'discovery',
  // FOV-4: callable by read OR agent scope — discovery for every token class.
  agentCallable: true,
  params: {
    tools: {
      type: 'array',
      items: { type: 'string' },
      description: 'Tool names.',
    },
    surface: {
      type: 'string',
      enum: ['verbs', 'starter', 'full'],
      description: 'New surface.',
    },
    area: {
      type: 'string',
      description: 'Area.',
    },
    detail: {
      type: 'string',
      enum: ['summary', 'full'],
      description: 'Level.',
    },
  },
  scope: 'read',
  // D9: mutating because the persist branch writes oauth_clients.surface.
  // The bound-client fence exempts it via BOUND_CLIENT_META_OPS (see the
  // carve-out comment at opAllowedForBoundClient); the persist branch
  // self-enforces ceiling + operator lock + scopes + rate limit.
  mutating: true,
  handler: async (ctx, p) => {
    const { surfaceWiderThan, isMcpSurface, clampSurface } = await import('../../mcp/surface.ts');
    const rawDetail = p.detail as string | undefined;
    if (rawDetail !== undefined && rawDetail !== 'summary' && rawDetail !== 'full') {
      throw invalidParam(ctx, 'request_tools', 'detail', 'detail must be one of: summary, full (got an unrecognized value)', { choices: ['summary', 'full'] });
    }
    const detailMode = rawDetail as CatalogDetail | undefined;

    // Unset ceiling (local CLI / direct dispatch) = 'full' — trusted-local
    // callers were never surface-bounded.
    const ceiling = ctx.surfaceCeiling ?? 'full';

    // GBRA-449: {surface, tools} together runs the surface branch exactly as a surface-only call (its refusals
    // included), then the descriptor branch against the resulting surface; surface_change carries the first answer.
    if (p.surface !== undefined && p.tools !== undefined) {
      const surfaceChange = await request_tools.handler(ctx, { surface: p.surface }) as Record<string, unknown>;
      const changed = !surfaceChange.dry_run && (surfaceChange.persisted === true || surfaceChange.scope === 'session') && isMcpSurface(surfaceChange.surface as string);
      const described = changed ? { ...ctx, surface: surfaceChange.surface as OperationContext['surface'] } : ctx;
      const nextParams: Record<string, unknown> = { tools: p.tools };
      if (detailMode !== undefined) nextParams.detail = detailMode;
      return { ...(await request_tools.handler(described, nextParams) as Record<string, unknown>), surface_change: surfaceChange };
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
      // The surface lands on the caller's own OAuth client only: a claimed client id the credential is not (a served
      // client's claim, served/remote-claim.ts) never sets another client's surface, and a legacy token has no surface.
      const principal = ctx.auth?.principal;
      if (principal?.kind === 'legacy_token') return { persisted: false, reason: NO_CLIENT_SURFACE };
      if (principal && (principal.kind !== 'oauth_client' || principal.id !== clientId)) {
        throw opError('permission_denied', 'request_tools sets only the calling OAuth client\'s own surface; this call names another client, so nothing changed.',
          'Call request_tools with the credential of the client whose surface should change.',
          { reason: 'client_mismatch', retryable: false, detail: 'member=request_tools reason=client_mismatch written=nothing' });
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
      let client: Record<string, unknown> | null;
      try {
        const found = await ctx.engine.readOauthClient(clientId);
        client = found && requireOauthClientColumns(found as unknown as Record<string, unknown>, ['surface', 'surface_set_by']);
      } catch (err) {
        if (isUndefinedColumnError(err, 'surface') || isUndefinedColumnError(err, 'surface_set_by')) {
          // D5: a capability-negotiation op never returns internal_error for
          // a pre-migration brain — report the gap and keep serving.
          return { persisted: false, reason: 'migration pending' };
        }
        throw err;
      }
      if (!client) {
        // Legacy bearer tokens carry a clientId that is not an oauth_clients row.
        return { persisted: false, reason: NO_CLIENT_SURFACE };
      }
      const current = client as { surface?: string | null; surface_set_by?: string | null };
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
      const updated = await ctx.engine.patchOauthClient(clientId, { surface: requested, surface_set_by: 'self' }, { unless_surface_set_by: 'operator' });
      if (!updated) {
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
      return persistedSurfaceAnswer(ctx, requested);
    }

    // A widenable stdio session lists what request_tools {surface} can add, not only what it serves now.
    const session = ctx.transport === 'stdio' ? ctx.stdioSurface : undefined;
    const catalogCeiling = session && session.widenAllowed && !session.readOnly ? clampSurface('full') : ceiling;
    const visible = await visibleOpsForCaller(ctx, catalogCeiling);

    const catalog = (full = detailMode === 'full' || (detailMode === undefined && ctx.legacyBridgeCatalog === true)) => buildCatalog(visible, full);
    const catalogNote = session
      ? (session.widenAllowed
        ? 'Call request_tools {tools: ["name", ...]} for full schemas, {area: "name"} or {detail: "full"} for per-tool summaries, or {surface: "starter"|"full"} to add those tools to this session (nothing is written).'
        : 'Call request_tools {tools: ["name", ...]} for full schemas, or {area: "name"} or {detail: "full"} for per-tool summaries.')
      : 'Call request_tools {tools: ["name", ...]} for full schemas, {area: "name"} or {detail: "full"} for per-tool summaries, or {surface: "starter"|"full"} to persist a wider tool surface for your OAuth client (within the server ceiling), then re-issue tools/list.';

    // ── descriptor branch (D5: read-only) ───────────────────────────────
    if (p.tools !== undefined) {
      const requested = (p.tools as unknown[]).filter((t): t is string => typeof t === 'string');
      // Registry definitions less the params dispatch refuses on this connection's surface (#9669): a starter op keeps the
      // full-surface-only params on its reviewed list (STARTER_CALLABLE_PARAMS) and drops the rest.
      const { operations } = await import('../operations.ts');
      const { paramCallable } = await import('../../mcp/surface.ts');
      const surfaceParams = (op: Operation): Operation => ({ ...op, params: Object.fromEntries(Object.entries(op.params).filter(([key]) => paramCallable(op, key, ctx.surface ?? 'full'))) });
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
      if (ctx.revealTools) {
        // A widenable session's catalog reaches past what it serves; only tools it can call now are listed.
        const callable = catalogCeiling === ceiling ? visibleSet : new Set((await visibleOpsForCaller(ctx, ceiling)).map(o => o.name));
        const reachableOps = picked.filter(o => callable.has(o.name));
        const reachable = reachableOps.map(o => o.name);
        const outside = picked.filter(o => !callable.has(o.name)).map(o => `\`${o.name}\``);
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
            outside.length ? `${outside.join(', ')} ${outside.length === 1 ? 'is' : 'are'} outside this session's '${ceiling}' surface, so ${outside.length === 1 ? 'it is' : 'they are'} not listed; request_tools {"surface":"full"} adds ${outside.length === 1 ? 'it' : 'them'} to this session.` : '',
            fresh.length || outside.length ? reload : '',
          ];
          return { tools: buildToolDefs(picked, { strictParams }), listed: !outside.length, note: parts.filter(Boolean).join(' ') };
        }
        if (reachable.length) ctx.revealTools(reachable);
        if (!outside.length) return { tools: buildToolDefs(picked, { strictParams }), listed: true, note: 'These tools are now in your tool list (tools/list_changed was sent); call them directly.' };
        return {
          tools: buildToolDefs(picked, { strictParams }), listed: false,
          note: `${reachable.length ? `${reachable.map(n => `\`${n}\``).join(', ')} are now in your tool list (tools/list_changed was sent). ` : ''}${outside.join(', ')} are outside this session's '${ceiling}' surface, so they are not listed and cannot be called yet: call request_tools {"surface":"full"} to add them to this session, then call them by name.`,
        };
      }
      return { tools: buildToolDefs(picked, { strictParams }) };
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
    return { catalog: catalog(), total_tools: visible.length, note: catalogNote };
  },
};

export const requestToolsOperations: Operation[] = [request_tools];
