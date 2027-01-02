/**
 * Life Chronicle + ontology operation cluster — pure move from operations.ts
 * (v0.46.x tranche 3): the v0.42.x (#2390) timeline reads, the ontology
 * read/write ops, volunteer_chronicle, and the chronicle_backfill sweep. Op
 * consts stay module-private; `chronicleOperations` below lists them in
 * EXACTLY the order they appear in the canonical `operations` array in
 * ../operations.ts. Never import from '../operations.ts' here (cycle).
 */

import type { Operation, OperationContext } from './contract.ts';
import type { ChronicleTimelineOpts, ChronicleTimelineRow, OntologyValue } from '../types.ts';
import { lacksRawSql } from '../engine-capabilities.ts';
import { localFederatedScope, readPolicyOpts, requireWritablePage, sourceScopeOpts } from './context.ts';
import { appliesRemoteReadPolicy, currentCallerAccess, privateFactFilterForReader, withFolderRestricted, worldOnlyFacts } from '../search/private-visibility.ts';
import { factVisibilitySql } from '../access/member-facts.ts';
import { NOT_CONVERSATION_SLOT_SQL } from '../chronicle/ontology.ts';
import { projectionEligibleSql } from '../eligibility/sql.ts';
import { scopedRawRead, withScopedEngineRead } from './scoped-raw-read.ts';
import { invalidParam, rejectDryRun } from './op-fix.ts';
import { legacySpellings } from './slug-params.ts';
import { quoteTimelineRows } from './timeline-quote.ts';
import { quoteFacts, quotePageText, quotesStored, unquoteAnyTranscriptText, unquoteFactText } from '../search/transcript-quote.ts';
import { hasUnambiguousTranscriptLine, loadOperatorMeetingsByIds } from '../search/operator-meetings.ts';

// ── Remote diary redaction (fail-closed) ─────────────────────────────────
// The exact mechanism the ontology siblings use (`ctx.remote !== false` →
// life/diary provenance is redacted; only strictly-local `remote: false`
// sees it). A timeline row is diary-sourced when its depth page OR its
// event page lives under life/diary/, or its `source` provenance
// references a life/diary page.
const DIARY_PREFIX = 'life/diary/';
const isDiarySlug = (slug: string | null | undefined): boolean => (slug ?? '').toLowerCase().startsWith(DIARY_PREFIX);
const hasDiaryRef = (value: string | null | undefined): boolean => (value ?? '').toLowerCase().includes(DIARY_PREFIX);
function redactDiaryTimeline<
  T extends { page_slug?: string | null; event_slug?: string | null; source?: string | null },
>(ctx: OperationContext, rows: T[]): T[] {
  if (!appliesRemoteReadPolicy(ctx.remote)) return rows;
  return rows.filter((r) =>
    !isDiarySlug(r.page_slug) &&
    !isDiarySlug(r.event_slug) &&
    !hasDiaryRef(r.source));
}
/**
 * The rows a remote reader gets: diary rows redacted, then each entry below the owner's tier quoted as its own page's (GST-687),
 * and an event projection's `kind` (its event page's frontmatter) quoted by that event page's type and tier (#8384).
 */
async function remoteTimeline(ctx: OperationContext, rows: ChronicleTimelineRow[], scope: { sourceId?: string; sourceIds?: string[] }) {
  const quoted = await quoteTimelineRows(ctx, r => r.page_slug, redactDiaryTimeline(ctx, rows), scope);
  const events = quoted.flatMap(r => (r.kind ? [Number(r.event_page_id)] : []));
  if (!appliesRemoteReadPolicy(ctx.remote) || events.length === 0) return quoted;
  const { pages, own } = await withScopedEngineRead(ctx.engine, scope, async (tx) => {
    const pageMap = new Map((await tx.executeRaw<{ id: number | string; type: string | null; trust_tier: string | null }>(
      'SELECT id, type, trust_tier FROM pages WHERE id = ANY($1::bigint[])', [[...new Set(events)]])).map(p => [Number(p.id), p]));
    // GST-4961: an event page that is a verified operator-authored meeting is quoted by its tier alone.
    const ownMeetings = await loadOperatorMeetingsByIds(tx, [...pageMap.values()].filter(p => p.type === 'meeting').map(p => Number(p.id)));
    return { pages: pageMap, own: ownMeetings };
  });
  return quoted.map(r => {
    if (!r.kind) return r;
    const page = pages.get(Number(r.event_page_id));
    const hasPage = page !== undefined;
    const pageType = hasPage ? page.type : 'conversation';
    const operatorMeeting = hasPage && own.ids.has(Number(r.event_page_id)) && !hasUnambiguousTranscriptLine(r.kind);
    return !hasPage || quotesStored(pageType, page.trust_tier, operatorMeeting)
      ? { ...r, kind: quotePageText(r.kind, r.event_slug ?? r.page_slug, pageType, operatorMeeting), quoted: 'transcript' as const } : r;
  });
}
/** #8384: ontology values a remote reader gets, each quoted by its fact's stored tier as recall quotes the fact (quoteFacts). */
async function remoteOntology<V extends Pick<OntologyValue, 'value' | 'source' | 'fact_id'>>(ctx: OperationContext, values: V[]): Promise<Array<V & { quoted?: 'transcript' }>> {
  if (!appliesRemoteReadPolicy(ctx.remote) || values.length === 0) return values;
  const facts = await quoteFacts(ctx.engine, values.map(v => ({ id: v.fact_id, fact: v.value, source: v.source })), true);
  return values.map((v, i) => facts[i]!.quoted ? { ...v, value: facts[i]!.fact, quoted: 'transcript' as const } : v);
}

// ── v0.42.x — Life Chronicle (#2390) timeline read ops ───────────────────
// CLI names avoid the existing `timeline` (get_timeline, a page's own timeline):
// `gbrain day <date>` / `gbrain since <date>` / `gbrain last-seen <entity>`.
// All route through sourceScopeOpts(ctx) so reads honor source isolation.
async function readChronicleList(
  ctx: OperationContext, op: Operation, params: Record<string, unknown>, defaultLimit: number,
  read: (opts: ChronicleTimelineOpts) => Promise<ChronicleTimelineRow[]>,
  defaultDate?: string,
) {
  const scope = await readPolicyOpts(ctx, localFederatedScope(ctx));
  const limit = typeof params.limit === 'number' ? params.limit : defaultLimit;
  const probe = Number.isSafeInteger(limit) && limit >= 0;
  const rows = await read({
    ...scope,
    ...(appliesRemoteReadPolicy(ctx.remote) ? { excludeDiary: true } : {}),
    limit: probe ? limit + 1 : limit,
  });
  if (!probe || rows.length <= limit) return remoteTimeline(ctx, rows, scope);

  // Only a visible extra row is evidence the caller's list was cut.
  if (redactDiaryTimeline(ctx, rows.slice(limit)).length) {
    // The event instant used to sort can differ from the date used to filter.
    // Widen the same window so neither a tied day nor a reordered row is skipped.
    const next = { limit: Math.max(1, limit * 2), ...(defaultDate && { date: defaultDate }) };
    ctx.emitResponseMeta?.('pagination', { limit, truncated: true, next });
    if (ctx.remote === false) {
      if (params.limit == null) {
        const dateArg = defaultDate ? ` --date ${defaultDate}` : '';
        console.error(`[${op.name}] More than the default ${limit} entries match. Pass --limit ${next.limit}${dateArg} for more.`);
      }
    } else {
      const filters = Object.fromEntries(Object.keys(op.params).filter(k => params[k] != null).map(k => [k, params[k]]));
      ctx.emitNotice?.({
        code: 'listing_truncated', kind: 'info', why: `More than ${limit} entries match this Chronicle read.`,
        fix: {
          mcp: { tool: op.name, arguments: { ...filters, ...next } },
          consent: [], actor: 'agent', requires_exclusive: false,
          why: 'Reads the same window with a larger limit, including the entries already returned.',
        },
      });
    }
  }
  return remoteTimeline(ctx, rows.slice(0, limit), scope);
}

const chronicle_day: Operation = {
  name: 'chronicle_day',
  mutating: false,
  idempotent: true,
  outputRedaction: 'retrieval',
  description:
    'Life Chronicle: events + timeline entries on a given day (or its ISO week when week=true), ' +
    "ordered chronologically; each row backlinks to its depth page. Distinct from `get_timeline`/" +
    "`gbrain timeline <slug>`, which shows ONE page's timeline. CLI: `gbrain day <date>`.",
  scope: 'read',
  params: {
    date: { type: 'string', required: true, description: 'Day as YYYY-MM-DD.' },
    week: { type: 'boolean', description: 'Expand to the ISO week (Mon–Sun) containing the date.' },
    limit: { type: 'number', description: 'Max rows (default 200).' },
    narrative: { type: 'boolean', description: 'Also return a prose day-by-day narrative.' },
  },
  handler: async (ctx, p) => {
    const rows = await readChronicleList(ctx, chronicle_day, p, 200, opts =>
      ctx.engine.getTimelineForDate(String(p.date), { ...opts, week: p.week === true }));
    if (p.narrative === true) {
      const { renderTimelineNarrative } = await import('../chronicle/narrative.ts');
      return { date: String(p.date), narrative: renderTimelineNarrative(rows), events: rows };
    }
    return rows;
  },
  cliHints: { name: 'day', positional: ['date'] },
};

async function chronicleToday(ctx: OperationContext): Promise<string> {
  // SQL uses the session's current_date. The native store's calendar is UTC.
  if (lacksRawSql(ctx.engine)) return (await ctx.engine.readDatabaseClock()).slice(0, 10);
  const [row] = await scopedRawRead<{ day: string }>(ctx.engine, localFederatedScope(ctx),
    "SELECT to_char(current_date, 'YYYY-MM-DD') AS day", []);
  return row!.day;
}

const chronicle_on_this_day: Operation = {
  name: 'chronicle_on_this_day',
  mutating: false,
  idempotent: true,
  outputRedaction: 'retrieval',
  description:
    'Life Chronicle: events from the same calendar day in PRIOR years ("on this day"). ' +
    'CLI: `gbrain on-this-day [--date YYYY-MM-DD]`.',
  scope: 'read',
  params: {
    date: { type: 'string', description: 'Anchor day YYYY-MM-DD (default today); matches its month-day in prior years.' },
    limit: { type: 'number', description: 'Max rows (default 50).' },
  },
  handler: async (ctx, p) => {
    const requestedDate = typeof p.date === 'string' && p.date ? p.date : undefined;
    const date = requestedDate ?? await chronicleToday(ctx);
    return readChronicleList(ctx, chronicle_on_this_day, p, 50,
      opts => ctx.engine.getOnThisDay({ ...opts, date }), requestedDate ? undefined : date);
  },
  cliHints: { name: 'on-this-day' },
};

const chronicle_since: Operation = {
  name: 'chronicle_since',
  mutating: false,
  idempotent: true,
  outputRedaction: 'retrieval',
  description:
    'Life Chronicle: events + timeline entries on or after a date, optionally filtered by event kind. ' +
    'CLI: `gbrain since <date> [--kind commitment]`.',
  scope: 'read',
  params: {
    date: { type: 'string', required: true, description: 'Lower-bound day as YYYY-MM-DD (inclusive).' },
    kind: { type: 'string', description: "Filter event projections by event.kind (e.g. 'commitment')." },
    limit: { type: 'number', description: 'Max rows (default 200).' },
  },
  handler: (ctx, p) => readChronicleList(ctx, chronicle_since, p, 200, opts =>
    ctx.engine.getSince(String(p.date), {
      ...opts,
      kind: typeof p.kind !== 'string' ? undefined : ctx.remote === false ? p.kind : unquoteAnyTranscriptText(p.kind),
    })),
  cliHints: { name: 'since', positional: ['date'] },
};

const chronicle_last_seen: Operation = {
  name: 'chronicle_last_seen',
  mutating: false,
  idempotent: true,
  outputRedaction: 'retrieval',
  description:
    "Life Chronicle: when an entity was last seen — its own timeline rows OR an event's `who`. " +
    'Returns last_date, the event slug, and days_ago. CLI: `gbrain last-seen <entity-slug>`.',
  scope: 'read',
  params: {
    entity: { type: 'string', required: true, description: 'Entity page slug (e.g. people/sarah-chen).' },
    asof: { type: 'string', description: 'Reference day YYYY-MM-DD for days_ago (default today).' },
  },
  handler: async (ctx, p) => {
    const remotePolicy = appliesRemoteReadPolicy(ctx.remote);
    const entitySlug = String(p.entity);
    const scope = await readPolicyOpts(ctx, localFederatedScope(ctx));
    if (remotePolicy && isDiarySlug(entitySlug)) {
      return { entity_slug: entitySlug, last_date: null, last_event_slug: null, days_ago: null };
    }
    const res = await ctx.engine.getLastSeen(entitySlug, {
      asof: typeof p.asof === 'string' ? p.asof : undefined,
      ...(remotePolicy ? { excludeDiary: true } : {}),
      ...scope,
    });
    if (remotePolicy && isDiarySlug(res.last_event_slug)) {
      return { ...res, last_date: null, last_event_slug: null, days_ago: null };
    }
    return res;
  },
  cliHints: { name: 'last-seen', positional: ['entity'] },
};

/** One row per dimension across per-spelling reads: newest valid_from (none last), then confidence, then fact id, as the engine query orders them. */
function resolveOntologyRows(reads: OntologyValue[][]): OntologyValue[] {
  if (reads.length === 1) return reads[0]!;
  const time = (r: OntologyValue) => (r.valid_from === null ? Number.NEGATIVE_INFINITY : new Date(r.valid_from).getTime());
  const best = new Map<string, OntologyValue>();
  for (const row of reads.flat()) {
    const held = best.get(row.dimension);
    if (!held || time(row) - time(held) > 0 || (time(row) === time(held) && (row.confidence > held.confidence || (row.confidence === held.confidence && row.fact_id > held.fact_id)))) best.set(row.dimension, row);
  }
  return [...best.values()].sort((a, b) => (a.dimension < b.dimension ? -1 : a.dimension > b.dimension ? 1 : 0));
}

const ontology_get: Operation = {
  name: 'ontology_get',
  mutating: false,
  idempotent: true,
  outputRedaction: 'retrieval',
  description:
    "Life Chronicle: the current resolved per-entity ontology (dimension → value) at `asof` " +
    "(default now), with provenance + confidence + validity. CLI: `gbrain ontology <entity> [--asof YYYY-MM-DD]`.",
  scope: 'read',
  params: {
    entity: { type: 'string', required: true, description: 'Entity page slug (e.g. people/sarah-chen).' },
    asof: { type: 'string', description: 'Valid-time as-of day YYYY-MM-DD (time-travel; default now).' },
    min_confidence: { type: 'number', description: 'Only return observations at/above this confidence (0..1).' },
    include_quarantined: { type: 'boolean', description: 'Include quarantined novel dimensions (default false).' },
  },
  handler: async (ctx, p) => {
    const read = {
      asof: typeof p.asof === 'string' ? p.asof : undefined,
      minConfidence: typeof p.min_confidence === 'number' ? p.min_confidence : undefined,
      includeQuarantined: p.include_quarantined === true,
      visibility: worldOnlyFacts(ctx.remote) ? ['world' as const] : undefined,
      excludeDiary: appliesRemoteReadPolicy(ctx.remote),
      ...await readPolicyOpts(ctx),
    };
    // Facts keep the spelling they were written under, so every spelling the caller may mean is read, then resolved per dimension.
    const rows = resolveOntologyRows(await Promise.all(legacySpellings(String(p.entity)).map(slug => ctx.engine.getOntology(slug, read))));
    // Remote redaction: the visibility recall reads (worldOnlyFacts), resolved before
    // DISTINCT ON; never surface diary-sourced ontology to untrusted callers.
    return appliesRemoteReadPolicy(ctx.remote) ? remoteOntology(ctx, rows.filter((r) => !(r.source ?? '').startsWith('life/diary/'))) : rows;
  },
  cliHints: { name: 'ontology', positional: ['entity'] },
};

const ontology_propose: Operation = {
  name: 'ontology_propose',
  idempotent: false,
  outputRedaction: 'retrieval',
  description:
    'Life Chronicle: record one ontology observation (entity has dimension=value), sourced + ' +
    'confidence-weighted + bi-temporal. Idempotent on (entity,dimension,value,source). A new value ' +
    'supersedes the prior; a backdated conflict is flagged not rewritten. CLI: `gbrain ontology-add <entity> <dimension> <value>`.',
  scope: 'write',
  mutating: true,
  params: {
    entity: { type: 'string', required: true, description: 'Entity page slug.' },
    dimension: { type: 'string', required: true, description: 'Dimension (e.g. role, risk_tolerance). Normalized at write.' },
    value: { type: 'string', required: true, description: 'The resolved value (e.g. advisor).' },
    confidence: { type: 'number', description: '0..1; default 0.7.' },
    source: { type: 'string', description: 'Provenance (page slug / uri); default "manual".' },
    valid_from: { type: 'string', description: 'ISO date the value became true (default: now).' },
    valid_to: { type: 'string', description: 'ISO date the value stopped being true (default: open).' },
    visibility: { type: 'string', enum: ['private', 'world'], description: 'Default private.' },
  },
  handler: async (ctx, p) => {
    rejectDryRun(ctx, p, 'ontology_propose', 'Use ontology_get to check the current values for this entity.');
    const { isStrictIsoDateTime } = await import('../utils.ts');
    if (p.valid_from !== undefined && !isStrictIsoDateTime(p.valid_from)) {
      throw invalidParam(
        ctx,
        'ontology_propose',
        'valid_from',
        `ontology_propose: valid_from must be an ISO 8601 date or time in years 0001-9999 (got ${JSON.stringify(p.valid_from)}); nothing was recorded.`,
        { def: ontology_propose.params.valid_from, example: '2026-03-01' },
      );
    }
    if (p.valid_to !== undefined && !isStrictIsoDateTime(p.valid_to)) {
      throw invalidParam(
        ctx,
        'ontology_propose',
        'valid_to',
        `ontology_propose: valid_to must be an ISO 8601 date or time in years 0001-9999 (got ${JSON.stringify(p.valid_to)}); nothing was recorded.`,
        { def: ontology_propose.params.valid_to, example: '2026-06-01' },
      );
    }
    const normalizeIsoUtc = (s: string): string =>
      !s.includes('T') ? `${s}T00:00:00Z` : /(?:Z|[+-]\d{2}:\d{2})$/.test(s) ? s : `${s}Z`;
    const validFrom = typeof p.valid_from === 'string' ? normalizeIsoUtc(p.valid_from) : undefined;
    const validTo = typeof p.valid_to === 'string' ? normalizeIsoUtc(p.valid_to) : undefined;
    const fromMs = validFrom !== undefined ? Date.parse(validFrom) : Date.now();
    const toMs = validTo !== undefined ? Date.parse(validTo) : null;
    if (toMs !== null && toMs <= fromMs) {
      const nextDay = new Date(fromMs + 86_400_000);
      const example = nextDay.getUTCFullYear() <= 9999 ? nextDay.toISOString().slice(0, 10) : '9999-12-31';
      throw invalidParam(
        ctx,
        'ontology_propose',
        'valid_to',
        `ontology_propose: valid_to ${p.valid_to} is on or before valid_from ${typeof p.valid_from === 'string' ? p.valid_from : '(now)'}, so the value would never be true and would still end the current ${String(p.dimension)}; nothing was recorded.`,
        { def: ontology_propose.params.valid_to, example },
      );
    }
    // [ENG-8] Same unset-vs-explicit ladder as extract_facts: explicit
    // caller visibility wins; unset resolves facts.default_visibility.
    const { resolveVisibilityParam } = await import('../facts/visibility.ts');
    const { coordinatedDatabaseWrite } = await import('../persistence/database-write.ts');
    const entitySlug = String(p.entity);
    let visibility = await resolveVisibilityParam(ctx.engine, p.visibility);
    // GBRA-431: a remote caller writes an observation only onto an entity page it can read (a hidden page answers as
    // put_page's create on it does), and the observation is never wider than that page, as remember and extract_facts.
    if (ctx.remote !== false) {
      await requireWritablePage(ctx, entitySlug, 'ontology_propose', 'page', true);
      const page = await ctx.engine.getPage(entitySlug, { sourceId: ctx.sourceId ?? 'default' });
      if (page) {
        const { tightenToPage } = await import('../facts/visibility.ts');
        visibility = tightenToPage(visibility, await withFolderRestricted(ctx.engine, page));
      }
    }
    const merge = (engine: typeof ctx.engine, sourceId: string | undefined) => engine.mergeOntologyFact({
      entitySlug,
      dimension: String(p.dimension),
      // #8384: a value copied out of a quoted ontology read is stored without the fence.
      value: ctx.remote === false ? String(p.value) : unquoteFactText(String(p.value)),
      confidence: typeof p.confidence === 'number' ? p.confidence : undefined,
      source: typeof p.source === 'string' && p.source ? p.source : 'manual',
      validFrom,
      validTo,
      visibility,
      sourceId,
    });
    // A managed brain commits the observation as a coordinated database-only
    // write serialized on the entity's page key; unmanaged brains write directly.
    // #5575: an agent observation never closes a more trusted stint; it is stored contested for the owner (A5).
    const { ontologyWriteTrust, contestOntologySupersession } = await import('../trust/supersede-handlers.ts');
    const trust = ontologyWriteTrust(ctx);
    const guarded = async (engine: typeof ctx.engine, sourceId: string | undefined) => {
      const result = await merge(engine, sourceId);
      return { ...result, ...await contestOntologySupersession(engine, sourceId ?? 'default', entitySlug, String(p.dimension), result) };
    };
    // W1 #6783 §5.1: the observation's rows live in its provenance's stream and in the closed stint's, so those keys are held too.
    const { ontologyStreamSlugs, beliefTransaction } = await import('../belief/writers.ts');
    const { withWriteAttribution } = await import('../persistence/context.ts');
    const { maintenanceAttribution } = await import('../persistence/attribution.ts');
    const sourceId = ctx.sourceId ?? 'default';
    const slugs = await ontologyStreamSlugs(ctx.engine, sourceId, entitySlug, String(p.dimension), typeof p.source === 'string' && p.source ? p.source : 'manual');
    const managed = await coordinatedDatabaseWrite(ctx, 'ontology_propose', entitySlug, slugs, guarded, trust);
    if (managed) return managed.value;
    const attribution = { ...await maintenanceAttribution(ctx.engine), trust };
    return beliefTransaction(ctx.engine, { sourceId, slugs, publicationId: crypto.randomUUID(), op: 'ontology_propose', remote: ctx.remote !== false },
      tx => guarded(tx, ctx.sourceId), (tx, run) => withWriteAttribution(tx, attribution, run));
  },
  cliHints: { name: 'ontology-add', positional: ['entity', 'dimension', 'value'] },
};

const ontology_dimensions: Operation = {
  name: 'ontology_dimensions',
  mutating: false,
  idempotent: true,
  outputRedaction: 'no_stored_text',
  description:
    'Life Chronicle meta-ontology: which dimensions the brain tracks across entities, with ' +
    'entity + observation counts. CLI: `gbrain ontology-dimensions`.',
  scope: 'read',
  params: {},
  handler: async (ctx) => {
    const policy = await readPolicyOpts(ctx);
    const caller = currentCallerAccess();
    const asRemote = ctx.remote !== false || caller.applyRemoteReadPolicy;
    if (!asRemote && !policy.excludePrivate) {
      return ctx.engine.discoverOntologyDimensions(sourceScopeOpts(ctx));
    }
    if (policy.sourceIds?.length === 0) return [];
    const params: unknown[] = [];
    const where: string[] = [
      'dimension IS NOT NULL',
      'expired_at IS NULL',
      NOT_CONVERSATION_SLOT_SQL,
      projectionEligibleSql('facts', 'facts', undefined),
    ];
    if (policy.sourceIds && policy.sourceIds.length > 0) {
      params.push(policy.sourceIds);
      where.push(`source_id = ANY($${params.length}::text[])`);
    } else if (policy.sourceId) {
      params.push(policy.sourceId);
      where.push(`source_id = $${params.length}`);
    }
    if (policy.excludePrivate) where.push(privateFactFilterForReader('facts'));
    if (ctx.remote !== false || (caller.applyRemoteReadPolicy && !caller.owner)) {
      where.push(
        `NOT starts_with(COALESCE(source_markdown_slug, ''), '${DIARY_PREFIX}')`,
        `NOT starts_with(COALESCE(entity_slug, ''), '${DIARY_PREFIX}')`,
      );
    }
    if (asRemote && !caller.owner) {
      where.push(factVisibilitySql('facts', ['world']));
    }
    const rows = await scopedRawRead<{ dimension: string; entities: number; observations: number }>(
      ctx.engine,
      policy,
      `SELECT dimension, count(DISTINCT entity_slug)::int AS entities, count(*)::int AS observations
       FROM facts
       WHERE ${where.join(' AND ')}
       GROUP BY dimension
       ORDER BY entities DESC, dimension`,
      params,
    );
    return rows.map((row) => ({
      dimension: row.dimension,
      entities: Number(row.entities),
      observations: Number(row.observations),
    }));
  },
  cliHints: { name: 'ontology-dimensions' },
};

const ontology_conflicts: Operation = {
  name: 'ontology_conflicts',
  mutating: false,
  idempotent: true,
  outputRedaction: 'retrieval',
  description:
    'Life Chronicle: dimensions with ≥2 distinct current values from ≥2 provenances (genuine ' +
    'disagreement, not temporal supersession). CLI: `gbrain ontology-contradictions`.',
  scope: 'read',
  params: {
    min_confidence: { type: 'number', description: 'Only consider observations at/above this confidence (0..1).' },
  },
  handler: async (ctx, p) => {
    const conflicts = await ctx.engine.findOntologyConflicts({
      minConfidence: typeof p.min_confidence === 'number' ? p.min_confidence : undefined,
      visibility: worldOnlyFacts(ctx.remote) ? ['world'] : undefined,
      excludeDiary: appliesRemoteReadPolicy(ctx.remote),
      ...await readPolicyOpts(ctx),
    });
    if (!appliesRemoteReadPolicy(ctx.remote)) return conflicts;
    // Remote: redact diary-sourced values; drop conflicts that no longer have
    // ≥2 distinct values once diary provenance is removed (no leak via conflicts).
    const kept = conflicts
      .map((c) => ({ ...c, values: c.values.filter((v) => !(v.source ?? '').startsWith('life/diary/')) }))
      .filter((c) => new Set(c.values.map((v) => v.value)).size >= 2);
    const quoted = await remoteOntology(ctx, kept.flatMap((c) => c.values));
    let at = 0;
    return kept.map((c) => ({ ...c, values: c.values.map(() => quoted[at++]!) }));
  },
  cliHints: { name: 'ontology-contradictions' },
};

const volunteer_chronicle: Operation = {
  name: 'volunteer_chronicle',
  mutating: false,
  idempotent: true,
  outputRedaction: 'retrieval',
  description:
    'Life Chronicle agent-orientation: the recent timeline (last N days) + the current ' +
    'validity-resolved ontology for the named entities, in one zero-LLM payload, so an agent ' +
    'orients before acting. Diary-sourced ontology is redacted for remote callers. ' +
    'CLI: `gbrain orient [--days 7] [--entities people/a,people/b]`.',
  scope: 'read',
  params: {
    days: { type: 'number', description: 'Recent-timeline lookback in days (default 7).' },
    entities: { type: 'string', description: 'Comma-separated entity slugs to resolve ontology for.' },
    limit: { type: 'number', description: 'Max timeline rows (default 50).' },
  },
  handler: async (ctx, p) => {
    const { loadChronicleContext } = await import('../context/chronicle-context.ts');
    const entities = typeof p.entities === 'string'
      ? p.entities.split(',').map((s) => s.trim()).filter(Boolean)
      : undefined;
    const scope = await readPolicyOpts(ctx);
    const result = await loadChronicleContext(ctx.engine, {
      days: typeof p.days === 'number' ? p.days : undefined,
      entities,
      limit: typeof p.limit === 'number' ? p.limit : undefined,
      remote: appliesRemoteReadPolicy(ctx.remote),
      ...scope,
    });
    // Same fail-closed diary redaction as the timeline reads: the loader
    // redacts diary-sourced ONTOLOGY; the recent timeline is redacted here.
    const ontologies = Object.fromEntries(await Promise.all(Object.entries(result.ontologies).map(async ([slug, values]) => [slug, await remoteOntology(ctx, values)] as const)));
    return { ...result, recent_timeline: await remoteTimeline(ctx, result.recent_timeline, scope), ontologies };
  },
  cliHints: { name: 'orient' },
};

const chronicle_backfill: Operation = {
  name: 'chronicle_backfill',
  idempotent: false,
  outputRedaction: 'no_stored_text',
  description:
    'Life Chronicle: queue existing meeting/conversation/calendar pages (by type or under meetings/, conversations/, ' +
    'cal/, calendar/) for timeline-event extraction. One paid chat call per page, so it needs --yes; --dry-run ' +
    'reports the candidates, an estimated cost and skip reasons. The chronicle_page_state ledger skips content ' +
    'already extracted or queued, so repeats never pay twice. Queued pages run in the `chronicle` cycle phase ' +
    '(`gbrain dream --phase chronicle`), exempt from the daily limit. --max-usd is a hard bound counting retries: ' +
    'pages queue only while their worst case fits, and an unpriced chat model then refuses with no_pricing. Local-only bulk op. ' +
    'CLI: `gbrain chronicle-backfill [--since YYYY-MM-DD] [--dated-since YYYY-MM-DD] [--recent] [--limit N] [--max-usd USD] [--dry-run | --yes]`.',
  scope: 'admin',
  mutating: true,
  localOnly: true,
  params: {
    since: { type: 'string', description: 'Only pages UPDATED on/after this date (YYYY-MM-DD, or an age like 7d). Use --dated-since for the page\'s own date.' },
    dated_since: { type: 'string', description: "Only pages whose own date (authored effective date, else frontmatter date/start) is on/after this date (YYYY-MM-DD, or an age like 7d)." },
    recent: { type: 'boolean', description: 'Only pages within chronicle.auto_recent_days (the automatic path\'s window).' },
    limit: { type: 'number', description: 'Max pages queued in this run, across all types and sources (default 1000).' },
    dry_run: { type: 'boolean', description: 'Count candidates, estimate cost and report skip reasons without queuing.' },
    yes: { type: 'boolean', description: 'Consent to queue paid extraction (one chat call per page). Ask the user first.' },
    max_usd: { type: 'number', description: 'Hard spend bound in USD for everything this run queues, retries included; pages beyond it are not queued (cap_reached). From a release on or after 2027-01-12 on, GBrain passes it to the owner\'s spend.hook program instead of keeping it, and refuses it when there is none.' },
  },
  handler: async (ctx, p) => {
    const { runChronicleBackfill } = await import('../chronicle/backfill.ts');
    const { getChatModel } = await import('../ai/gateway.ts');
    let model: string | undefined;
    try { model = getChatModel(); } catch { model = undefined; }
    const scope = sourceScopeOpts(ctx);
    if (p.max_usd !== undefined && !(typeof p.max_usd === 'number' && Number.isFinite(p.max_usd) && p.max_usd > 0)) {
      throw invalidParam(ctx, 'chronicle_backfill', 'max_usd', 'chronicle_backfill: max_usd must be a positive number of US dollars.', { example: 5 });
    }
    return runChronicleBackfill(ctx.engine, {
      since: typeof p.since === 'string' ? p.since : undefined,
      datedSince: typeof p.dated_since === 'string' ? p.dated_since : undefined,
      recent: p.recent === true,
      limit: typeof p.limit === 'number' ? p.limit : undefined,
      dryRun: ctx.dryRun || p.dry_run === true,
      yes: p.yes === true,
      sourceId: scope.sourceId,
      sourceIds: scope.sourceIds,
      model,
      maxUsd: typeof p.max_usd === 'number' ? p.max_usd : undefined,
    });
  },
  cliHints: { name: 'chronicle-backfill' },
};

export const chronicleOperations: Operation[] = [
  chronicle_day, chronicle_on_this_day, chronicle_since, chronicle_last_seen,
  ontology_get, ontology_propose, ontology_dimensions, ontology_conflicts,
  volunteer_chronicle, chronicle_backfill,
];
