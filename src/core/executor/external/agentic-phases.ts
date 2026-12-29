/**
 * Agentic maintenance phases for an external executor: gbrain plans the work
 * items (`plan_maintenance`), the executor's agents do them, and gbrain
 * validates and writes each result (`submit_maintenance_result`).
 *
 * The phases are the ones whose upstream run hands work to a model agent
 * (synthesize and patterns spawn subagents; drift makes judged model calls). gbrain keeps every write decision: the result shape is checked
 * per phase, pages land only under the item's slug_prefixes, a page that is not
 * this pipeline's own output is never overwritten, and every write carries the
 * derived-write trust cap of the rows the item's context exposed
 * (deriveTrust: an agent-written derived tier, lowered to the least trusted
 * input) plus its taint edges.
 *
 * Items are kept in gbrain_maintenance_items (phase, item_id): planned, then
 * submitted once. A repeated submit with the same idempotency_key returns the
 * first outcome; a planned item is re-offered until it is submitted.
 */
import type { BrainEngine } from '../../engine.ts';
import { maintenanceTransaction } from '../../persistence/attribution.ts';
import { boundedBodyPrefixSql } from '../../page-window/bounded-lead.ts';
import { assessPageForGate, DEFAULT_WRITE_GATE_CONFIG, writeGateApplies, writeGateRejectedError } from '../../write-gate.ts';
import { gateInput } from '../../trust/gate-outcomes.ts';
import type { WriteTrust } from '../../trust/tier.ts';
import { opError } from '../../ops/contract.ts';
import { executeRawJsonb } from '../../sql-query.ts';
import { validateSlug } from '../../utils.ts';
import type { PageType } from '../../types.ts';
import type { TaintRef } from '../../trust/taint.ts';

export const AGENTIC_PHASES: ReadonlySet<string> = new Set(['synthesize', 'patterns', 'drift']);
const MAX_PLAN_ITEMS = 25;
const MAX_RESULT_PAGES = 20;
const MAX_PAGE_BODY = 100_000;
const MAX_CONTEXT_CHARS = 120_000;
const READ_OPS = ['search', 'query', 'get_page', 'get_backlinks'];

export interface PlannedItem {
  item_id: string;
  instructions: string;
  context: Record<string, unknown>;
  slug_prefixes: string[];
  allowed_operations: string[];
  max_usd: number;
}

interface StoredPlan extends PlannedItem {
  source_id: string;
  taint: TaintRef[];
  meta: Record<string, unknown>;
}

interface Candidate extends StoredPlan {}

function invalid(message: string) {
  return opError('invalid_params', message, 'Fix the argument and call again; list_maintenance_phases lists the agentic phases.');
}

const PAGES_RESULT_SPEC = 'Return result = { "pages": [ { "slug": "<one of slug_prefixes>/<name>", "title": "...", "body": "<markdown>", "type": "note" (optional), "tags": [..] (optional) } ] } '
  + `with at most ${MAX_RESULT_PAGES} pages, or { "pages": [] } when nothing is worth writing. Use the allowed read operations to look up existing pages and link to them with [[slug]].`;

// ── planners ─────────────────────────────────────────────────────────

async function planSynthesize(engine: BrainEngine, sourceId: string): Promise<Candidate[]> {
  const { loadSynthConfig } = await import('../../cycle/synthesize.ts');
  const { discoverTranscripts } = await import('../../cycle/transcript-discovery.ts');
  const { partitionCompletedSynthesis } = await import('../../cycle/synthesize-completion.ts');
  const cfg = await loadSynthConfig(engine);
  if (!cfg.enabled || !cfg.corpusDir) return [];
  const transcripts = discoverTranscripts({ corpusDir: cfg.corpusDir, meetingTranscriptsDir: cfg.meetingTranscriptsDir ?? undefined,
    minChars: cfg.minChars, excludePatterns: cfg.excludePatterns });
  const done = transcripts.length ? (await partitionCompletedSynthesis(engine, transcripts, sourceId, null, true)).completed : new Set<string>();
  const prefixes = [cfg.reflectionsPrefix, cfg.originalsPrefix];
  return transcripts.filter(t => !done.has(t.filePath)).map(t => ({
    item_id: `transcript:${t.contentHash.slice(0, 16)}`,
    instructions: 'Synthesize this conversation transcript into the brain. Write reflections (what the user thinks, feels, decided) under the first slug prefix '
      + 'and original ideas under the second. Quote the user verbatim only where the span is exact; never invent facts; attribute agent-written turns to the agent. '
      + `Include the transcript hash suffix ${t.contentHash.slice(0, 6)} in each slug. ${PAGES_RESULT_SPEC}`,
    context: { transcript: t.content.slice(0, MAX_CONTEXT_CHARS), truncated: t.content.length > MAX_CONTEXT_CHARS, basename: t.basename,
      date: t.inferredDate, ...(t.speaker ? { speaker: t.speaker } : {}) },
    slug_prefixes: prefixes,
    allowed_operations: READ_OPS,
    max_usd: 0.5,
    source_id: sourceId,
    taint: [],
    meta: { raw_source: t.filePath, content_hash: t.contentHash, meeting_dir: cfg.meetingTranscriptsDir ?? null },
  }));
}

async function planPatterns(engine: BrainEngine, sourceId: string, cycleDate: string): Promise<Candidate[]> {
  const { loadOutputRoot } = await import('../../cycle/synthesize.ts');
  const { loadPatternsOutputSlugPrefix } = await import('../../cycle/patterns.ts');
  if ((await engine.getConfig('dream.patterns.enabled')) === 'false') return [];
  const outputRoot = await loadOutputRoot(engine);
  const reflections = ((await engine.getConfig('dream.patterns.source_slug_prefix')) ?? `${outputRoot}/personal/reflections`).replace(/^\/+|\/+$/g, '');
  const lookback = Math.max(1, parseInt((await engine.getConfig('dream.patterns.lookback_days')) ?? '30', 10) || 30);
  const minEvidence = Math.max(1, parseInt((await engine.getConfig('dream.patterns.min_evidence')) ?? '3', 10) || 3);
  const rows = await engine.executeRaw<{ id: number | string; slug: string; title: string | null; body: string | null }>(
    `SELECT p.id, p.slug, p.title, left(${boundedBodyPrefixSql('p')}, 2000) AS body FROM pages p
      WHERE p.slug LIKE $1 AND p.source_id = $2 AND p.deleted_at IS NULL AND COALESCE(p.frontmatter->>'visibility','') <> 'private'
        AND p.updated_at >= now() - ($3::int * interval '1 day')
      ORDER BY updated_at DESC LIMIT 60`, [`${reflections}/%`, sourceId, lookback]);
  if (rows.length < minEvidence) return [];
  return [{
    item_id: `patterns:${sourceId}:${cycleDate}`,
    instructions: `Find themes that recur across at least ${minEvidence} of these reflections (distinct sessions). For each real pattern write one page that names it, `
      + `explains it and links every supporting reflection with [[slug]]. Do not restate a single reflection as a pattern. ${PAGES_RESULT_SPEC}`,
    context: { reflections: rows.map(r => ({ slug: r.slug, title: r.title ?? r.slug, excerpt: r.body ?? '' })), lookback_days: lookback },
    slug_prefixes: [await loadPatternsOutputSlugPrefix(engine, outputRoot)],
    allowed_operations: READ_OPS,
    max_usd: 1,
    source_id: sourceId,
    taint: rows.map(r => ({ table: 'pages' as const, id: Number(r.id) })),
    meta: { cycle_date: cycleDate },
  }];
}

async function planDrift(engine: BrainEngine, cycleDate: string): Promise<Candidate[]> {
  if ((await engine.getConfig('dream.drift.enabled')) !== 'true') return [];
  const { findDriftCandidates, loadEvidence, buildDriftPrompt } = await import('../../cycle/drift.ts');
  const { shiftCalendarDate } = await import('../../cycle/cycle-date.ts');
  const lookback = Math.max(1, parseInt((await engine.getConfig('dream.drift.lookback_days')) ?? '30', 10) || 30);
  const maxPer = Math.max(1, parseInt((await engine.getConfig('dream.drift.max_per_cycle')) ?? '20', 10) || 20);
  const out: Candidate[] = [];
  for (const c of (await findDriftCandidates(engine, lookback, cycleDate)).slice(0, maxPer)) {
    const ev = await loadEvidence(engine, c.pageId, shiftCalendarDate(cycleDate, -lookback));
    out.push({
      item_id: `drift:${cycleDate}:take:${c.takeId}`,
      instructions: `${buildDriftPrompt(c, ev.text)}\nReturn that JSON object as result.`,
      context: { claim: c.claim, weight: c.weight, page: c.pageSlug, take_row: c.rowNum, evidence: ev.text },
      slug_prefixes: ['reports/drift-'],
      allowed_operations: [],
      max_usd: 0.05,
      source_id: 'default',
      taint: [{ table: 'pages', id: c.pageId }, { table: 'takes', id: c.takeId }, ...ev.ids.map(id => ({ table: 'timeline_entries' as const, id }))],
      meta: { cycle_date: cycleDate, take_id: c.takeId, page_slug: c.pageSlug, row_num: c.rowNum, claim: c.claim, weight: c.weight },
    });
  }
  return out;
}

// ── plan ─────────────────────────────────────────────────────────────

export interface PlanInput { phase: string; source_id?: string; max_items?: number; cursor?: string | null }
export interface PlanOutput { phase: string; items: PlannedItem[]; next_cursor: string | null; done: boolean }

function offsetOf(cursor: string | null | undefined): number {
  if (cursor === undefined || cursor === null || cursor === '') return 0;
  const m = /^o(\d{1,9})$/.exec(cursor);
  if (!m) throw invalid('cursor must be a next_cursor value returned by plan_maintenance');
  return Number(m[1]);
}

export async function planMaintenance(engine: BrainEngine, input: PlanInput): Promise<PlanOutput> {
  const phase = String(input.phase ?? '');
  if (!AGENTIC_PHASES.has(phase)) throw invalid(`${phase || '(none)'} is not an agentic phase: inline phases run through run_maintenance`);
  const sourceId = input.source_id ?? 'default';
  const { resolveCycleDate } = await import('../../cycle/cycle-date.ts');
  const cycleDate = await resolveCycleDate(engine);
  const all = phase === 'synthesize' ? await planSynthesize(engine, sourceId)
    : phase === 'patterns' ? await planPatterns(engine, sourceId, cycleDate)
    : await planDrift(engine, cycleDate);
  const submitted = all.length ? new Set((await engine.executeRaw<{ item_id: string }>(
    "SELECT item_id FROM gbrain_maintenance_items WHERE phase = $1 AND state = 'submitted' AND item_id = ANY($2::text[])",
    [phase, all.map(c => c.item_id)])).map(r => r.item_id)) : new Set<string>();
  const open = all.filter(c => !submitted.has(c.item_id));
  const offset = offsetOf(input.cursor);
  const limit = Math.max(1, Math.min(MAX_PLAN_ITEMS, Math.floor(input.max_items ?? 5)));
  const page = open.slice(offset, offset + limit);
  for (const c of page) {
    await executeRawJsonb(engine,
      `INSERT INTO gbrain_maintenance_items (phase, item_id, source_id, state, plan) VALUES ($1, $2, $3, 'planned', $4::jsonb)
       ON CONFLICT (phase, item_id) DO UPDATE SET plan = EXCLUDED.plan, planned_at = now() WHERE gbrain_maintenance_items.state = 'planned'`,
      [phase, c.item_id, c.source_id], [c]);
  }
  const more = offset + page.length < open.length;
  return {
    phase,
    items: page.map(({ item_id, instructions, context, slug_prefixes, allowed_operations, max_usd }) => ({ item_id, instructions, context, slug_prefixes, allowed_operations, max_usd })),
    next_cursor: more ? `o${offset + page.length}` : null,
    done: !more,
  };
}

// ── submit ───────────────────────────────────────────────────────────

export interface SubmitInput { phase: string; item_id: string; result: unknown; idempotency_key: string }
export interface SubmitOutput { accepted: boolean; written: string[]; reason?: string }

interface ResultPage { slug: string; title: string; body: string; type: string; tags: string[] }

function underPrefix(slug: string, prefixes: string[]): boolean {
  return prefixes.some(p => p.endsWith('-') || p.endsWith('/') ? slug.startsWith(p) : slug === p || slug.startsWith(`${p}/`));
}

export function validatePagesResult(result: unknown, prefixes: string[]): ResultPage[] {
  const pages = (result as { pages?: unknown } | null)?.pages;
  if (!Array.isArray(pages)) throw invalid('result.pages must be an array');
  if (pages.length > MAX_RESULT_PAGES) throw invalid(`result.pages holds at most ${MAX_RESULT_PAGES} pages`);
  const seen = new Set<string>();
  return pages.map((p, i) => {
    const r = p as Record<string, unknown>;
    const slug = typeof r.slug === 'string' ? r.slug.trim().replace(/^\/+|\/+$/g, '') : '';
    try { validateSlug(slug); } catch { throw invalid(`result.pages[${i}].slug is not a valid slug`); }
    if (!underPrefix(slug, prefixes)) throw invalid(`result.pages[${i}].slug ${slug} is outside the item's slug_prefixes`);
    if (seen.has(slug)) throw invalid(`result.pages[${i}].slug ${slug} appears twice`);
    seen.add(slug);
    if (typeof r.body !== 'string' || !r.body.trim() || r.body.length > MAX_PAGE_BODY) throw invalid(`result.pages[${i}].body must be non-empty markdown up to ${MAX_PAGE_BODY} characters`);
    const title = typeof r.title === 'string' && r.title.trim() ? r.title.trim().slice(0, 300) : slug.split('/').pop()!;
    const type = typeof r.type === 'string' && /^[a-z][a-z0-9_-]{0,40}$/.test(r.type) ? r.type : 'note';
    const tags = Array.isArray(r.tags) ? r.tags.filter((t): t is string => typeof t === 'string' && /^[\w-]{1,64}$/.test(t)).slice(0, 10) : [];
    return { slug, title, body: r.body, type, tags };
  });
}

/**
 * The page write gate at the derived tier, before anything is written: an
 * executor's agent output is agent-written content, so a gate verdict other
 * than allow or flag refuses the whole submission.
 */
async function gateDerivedPage(engine: BrainEngine, trust: WriteTrust, page: { title: string; compiled_truth: string; timeline?: string | null; frontmatter?: Record<string, unknown> | null }): Promise<void> {
  const cfg = (await (await import('../../import-screen.ts')).loadImportSanityConfig(engine)).writeGate ?? DEFAULT_WRITE_GATE_CONFIG;
  if (!writeGateApplies(trust.tier, cfg)) return;
  const gate = assessPageForGate(page, gateInput(trust, null), cfg);
  if (gate.verdict !== 'allow' && gate.verdict !== 'flag') throw writeGateRejectedError(gate);
}

async function writeDerivedPages(engine: BrainEngine, plan: StoredPlan, phase: string, pages: ResultPage[]): Promise<string[]> {
  const { deriveTrust, lowerToDerivedTier, recordTaintEdges } = await import('../../trust/taint.ts');
  // The same tiers the Minions pipeline gives these outputs (dream-taint.ts): a transcript's own cap, else the least trusted input row.
  const derivation = phase === 'synthesize' && plan.meta.raw_source
    ? await (await import('../../cycle/dream-taint.ts')).transcriptDerivation(engine,
      { filePath: String(plan.meta.raw_source), content: String(plan.context.transcript ?? '') }, (plan.meta.meeting_dir as string | null) ?? null)
    : await deriveTrust(engine, plan.taint, { channel: `derive:${phase}`, lowerTo: plan.taint.length ? [] : ['unknown'] });
  for (const page of pages) await gateDerivedPage(engine, derivation.trust, { title: page.title, compiled_truth: page.body });
  const written: string[] = [];
  for (const page of pages) {
    const ok = await maintenanceTransaction(engine, async tx => {
      const [prior] = await tx.executeRaw<{ id: number; generated: string | null; item: string | null; body_storage: string | null }>(
        "SELECT id, frontmatter->>'dream_generated' AS generated, frontmatter->>'maintenance_item' AS item, body_storage FROM pages WHERE source_id = $1 AND slug = $2 AND deleted_at IS NULL",
        [plan.source_id, page.slug]);
      // Never overwrite a page this pipeline did not write, nor a segmented page (this writer is inline-only).
      if (prior && ((prior.generated !== 'true' && !prior.item) || prior.body_storage === 'segmented')) return false;
      if (prior) await tx.createVersion(page.slug, { sourceId: plan.source_id });
      const saved = await tx.putPage(page.slug, { type: page.type as PageType, title: page.title, compiled_truth: page.body, timeline: '',
        frontmatter: { maintenance_phase: phase, maintenance_item: plan.item_id, written_by: 'external_executor' } }, { sourceId: plan.source_id });
      for (const tag of page.tags) await tx.addTag(page.slug, tag, { sourceId: plan.source_id, tagSource: 'frontmatter' });
      await lowerToDerivedTier(tx as never, 'pages', [Number(saved.id)], derivation.trust);
      await recordTaintEdges(tx, { table: 'pages', id: Number(saved.id), sourceId: plan.source_id }, derivation.inputs);
      return true;
    });
    if (ok) written.push(page.slug);
  }
  if (written.length && (phase === 'synthesize' || phase === 'patterns')) {
    const { stampDreamProvenance } = await import('../../cycle/dream-provenance.ts');
    const { resolveCycleDate } = await import('../../cycle/cycle-date.ts');
    await stampDreamProvenance(engine, written.map(slug => ({ slug, source_id: plan.source_id,
      ...(plan.meta.raw_source ? { raw_source: String(plan.meta.raw_source) } : { raw_trace_exempt_reason: `external_${phase}` }), derivation })),
      await resolveCycleDate(engine));
  }
  return written;
}

function validateDrift(result: unknown): { drifted: boolean; confidence: number; reasoning: string; suggested_weight?: number } {
  const r = (result ?? {}) as Record<string, unknown>;
  if (typeof r.drifted !== 'boolean') throw invalid('result.drifted must be a boolean');
  const confidence = Number(r.confidence);
  if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) throw invalid('result.confidence must be a number in [0,1]');
  const sw = r.suggested_weight === undefined ? undefined : Number(r.suggested_weight);
  if (sw !== undefined && (!Number.isFinite(sw) || sw < 0 || sw > 1)) throw invalid('result.suggested_weight must be a number in [0,1]');
  return { drifted: r.drifted, confidence, reasoning: typeof r.reasoning === 'string' ? r.reasoning.slice(0, 600) : '', ...(sw !== undefined ? { suggested_weight: sw } : {}) };
}

/** Rewrites the day's drift report from every submitted drift verdict of that day (report-only, like the upstream phase). */
async function writeDriftReport(engine: BrainEngine, cycleDate: string): Promise<string[]> {
  const rows = await engine.executeRaw<{ plan: StoredPlan | string; outcome: { verdict?: ReturnType<typeof validateDrift> } | string }>(
    "SELECT plan, outcome FROM gbrain_maintenance_items WHERE phase = 'drift' AND state = 'submitted' AND item_id LIKE $1 ORDER BY item_id", [`drift:${cycleDate}:%`]);
  const parsed = rows.map(r => ({ plan: (typeof r.plan === 'string' ? JSON.parse(r.plan) : r.plan) as StoredPlan,
    verdict: ((typeof r.outcome === 'string' ? JSON.parse(r.outcome) : r.outcome) as { verdict: ReturnType<typeof validateDrift> }).verdict }));
  const drifted = parsed.filter(p => p.verdict.drifted).length;
  const lines = [`Drift check by the external executor over soft-band takes with recent timeline evidence.`, '',
    '**Report-only:** no takes were modified.', '', `${drifted} of ${parsed.length} judged take(s) look drifted.`, ''];
  for (const { plan, verdict } of parsed) {
    lines.push(`## ${verdict.drifted ? 'DRIFTED' : 'stable'} — ${plan.meta.page_slug} (take #${plan.meta.row_num})`, `- Claim: ${plan.meta.claim}`,
      `- Weight: ${plan.meta.weight}${verdict.suggested_weight !== undefined ? ` → suggested ${verdict.suggested_weight}` : ''}`,
      `- Confidence: ${verdict.confidence.toFixed(2)}`, ...(verdict.reasoning ? [`- Reasoning: ${verdict.reasoning}`] : []), '');
  }
  const { deriveTrust } = await import('../../trust/taint.ts');
  const { DRIFT_REPORT_KIND, publishSinglePage } = await import('../../generations/adapters/single-page.ts');
  const slug = `reports/drift-${cycleDate}`;
  const derivation = await deriveTrust(engine, parsed.flatMap(p => p.plan.taint), { channel: 'derive:drift' });
  const revision = (await engine.readPageSnapshot(slug, { sourceId: 'default', includeDeleted: true }))?.revision ?? null;
  await publishSinglePage(engine, { kind: DRIFT_REPORT_KIND, sourceId: 'default', slug, expectedRevision: revision, derivation,
    page: { type: 'note', frontmatter: { report_type: 'drift' }, title: `Drift report ${cycleDate}`, compiled_truth: lines.join('\n') } });
  return [slug];
}

export async function submitMaintenanceResult(engine: BrainEngine, input: SubmitInput): Promise<SubmitOutput> {
  const phase = String(input.phase ?? '');
  if (!AGENTIC_PHASES.has(phase)) throw invalid(`${phase || '(none)'} is not an agentic phase`);
  if (typeof input.item_id !== 'string' || !input.item_id) throw invalid('item_id is required');
  if (typeof input.idempotency_key !== 'string' || !input.idempotency_key || input.idempotency_key.length > 512) throw invalid('idempotency_key is required (1..512 characters)');
  if (input.result === null || typeof input.result !== 'object' || Array.isArray(input.result)) throw invalid('result must be an object');
  const [row] = await engine.executeRaw<{ state: string; plan: StoredPlan | string; idempotency_key: string | null; outcome: SubmitOutput | string | null }>(
    'SELECT state, plan, idempotency_key, outcome FROM gbrain_maintenance_items WHERE phase = $1 AND item_id = $2', [phase, input.item_id]);
  if (!row) throw opError('not_found', `No planned ${phase} item ${input.item_id}.`, 'Call plan_maintenance for this phase and submit one of the item_ids it returns.');
  const parse = <T>(v: T | string): T => (typeof v === 'string' ? JSON.parse(v) as T : v);
  if (row.state === 'submitted') {
    const prior = parse(row.outcome ?? { accepted: false, written: [] }) as SubmitOutput & { verdict?: unknown };
    if (row.idempotency_key === input.idempotency_key) return { accepted: prior.accepted, written: prior.written };
    return { accepted: false, written: [], reason: 'already_submitted' };
  }
  const plan = parse(row.plan);
  let written: string[];
  let extra: Record<string, unknown> = {};
  if (phase === 'drift') {
    const verdict = validateDrift(input.result);
    extra = { verdict };
    await markSubmitted(engine, phase, input, { accepted: true, written: [], ...extra });
    written = await writeDriftReport(engine, String(plan.meta.cycle_date));
  } else {
    written = await writeDerivedPages(engine, plan, phase, validatePagesResult(input.result, plan.slug_prefixes));
  }
  const out: SubmitOutput = { accepted: true, written };
  await markSubmitted(engine, phase, input, { ...out, ...extra });
  return out;
}

async function markSubmitted(engine: BrainEngine, phase: string, input: SubmitInput, outcome: Record<string, unknown>): Promise<void> {
  await executeRawJsonb(engine,
    `UPDATE gbrain_maintenance_items SET state = 'submitted', submitted_at = now(), idempotency_key = $3, outcome = $4::jsonb
      WHERE phase = $1 AND item_id = $2`, [phase, input.item_id, input.idempotency_key], [outcome]);
}
