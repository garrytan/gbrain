/**
 * Keyless ingestion, deterministic verification, and seed-commitment tooling for the 18-Papers B1
 * entity-audit corpus (docs/benchmarks/2026-12-01-b1-citations-entity-views-preregistration.md).
 *
 * Uses gbrain's real PGLiteEngine, real put_page / remember (--replaces) / forget handlers, and
 * real starter-surface MCP dispatch (find_conflicts, entity_timeline, recall) with zero outbound
 * network calls and embeddings disabled.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { BrainEngine } from 'gbrain/engine';
import {
  B1_AUDIT_COUNTED_SEEDS,
  B1_AUDIT_DEV_SEEDS,
  B1_AUDIT_GENERATOR_VERSION,
  B1_AUDIT_INTERIM_COUNT,
  B1_AUDIT_PILOT_SEEDS,
  generateB1AuditWorld,
  type B1AuditWorld,
} from '../generators/b1-audit-gen.ts';
import { gbrainSpecFrom, importGbrain, resolveGbrainUnderTest, type GbrainUnderTest } from './gbrain-under-test.ts';
import { withHermeticEnv } from './hermetic-env.ts';
import { generatePinnedQuestionsWorld, PINNED_QUESTIONS_GENERATOR_VERSION } from '../generators/pinned-questions-gen.ts';
import { B1_STAGE_SEEDS as B1_PQ_STAGE_SEEDS } from './pinned-questions-paid.ts';
import {
  buildStarterSurface,
  dispatchStarterToolCall,
  PARAM_NOT_ON_SURFACE_CODE,
  type StarterSurfaceBundle,
  type ToolResult,
} from './b1-audit/starter-surface.ts';

export const B1_SEED_COMMITMENTS_PATH = 'eval/data/b1-citations-entity-views/seed-commitments.json';

export interface B1WorldVerification {
  seed: number;
  pages_written: number;
  treatment_ops_count: number;
  baseline_ops_count: number;
  conflicts_expected: number;
  conflicts_found_by_view: number;
  false_positive_conflicts: number;
  superseded_pairs_expected: number;
  superseded_pairs_found_by_view: number;
  retracted_leaks_in_view: number;
  retracted_leaks_in_recall_or_search: number;
  get_page_shows_retracted_audit_trail: boolean;
  get_page_shows_superseded_facts_table: boolean;
  milestones_expected: number;
  milestones_found_by_view: number;
  conflict_citations_anchored: boolean;
  timeline_citations_anchored: boolean;
  baseline_recall_blocked_include_expired: boolean;
  baseline_recall_blocked_supersessions: boolean;
  baseline_find_conflicts_blocked: boolean;
  baseline_entity_timeline_blocked: boolean;
  treatment_instructions_name_views: boolean;
  baseline_instructions_omit_views: boolean;
  write_overhead_ms: number;
  pass: boolean;
  problems: string[];
}

export interface B1SeedCommitmentEntry {
  track: 'pinned-questions' | 'entity-audit';
  stage: 'dev' | 'pilot' | 'judge-check' | 'counted' | 'counted-interim';
  seeds: number[];
  generator_version: string;
  world_fingerprints_sha256: string;
  tasks_fingerprints_sha256: string;
}

export interface B1SeedCommitmentsFile {
  schema_version: 1;
  experiment_id: 'b1-citations-entity-views';
  generated_from_code: true;
  entries: B1SeedCommitmentEntry[];
}

function parseToolJson(result: ToolResult): Record<string, unknown> {
  const text = result.content[0]?.text ?? '';
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return { raw: text, isError: result.isError };
  }
}

export async function openKeylessAuditEngine(gut: GbrainUnderTest): Promise<BrainEngine> {
  const { PGLiteEngine } = await importGbrain<{
    PGLiteEngine: new () => BrainEngine & {
      connect(o: Record<string, unknown>): Promise<void>;
      initSchema(): Promise<void>;
      setConfig(key: string, value: string): Promise<void>;
    };
  }>(gut, 'src/core/pglite-engine.ts');
  const engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.setConfig('embedding_disabled', 'true');
  return engine;
}

async function withKeylessFetchGuard<T>(fn: () => Promise<T>): Promise<T> {
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    throw new Error('Keyless B1 audit verifier refused outbound network request to ' + url);
  }) as unknown as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = origFetch;
  }
}

export async function ingestB1AuditWorld(
  engine: BrainEngine,
  world: B1AuditWorld,
  bundle: StarterSurfaceBundle,
): Promise<{ write_ms: number }> {
  const dispatch = bundle.modules.dispatchToolCall;
  const t0 = performance.now();

  for (const page of world.pages) {
    const r = await dispatch(engine, 'put_page', { slug: page.slug, content: page.content }, { remote: false });
    if (r.isError) throw new Error('put_page failed for ' + page.slug + ': ' + (r.content[0]?.text ?? ''));
  }

  for (const entry of world.timeline_entries) {
    const r = await dispatch(engine, 'add_timeline_entry', { slug: entry.page_slug, date: entry.date, summary: entry.summary }, { remote: false });
    if (r.isError) throw new Error('add_timeline_entry failed for ' + entry.page_slug + ': ' + (r.content[0]?.text ?? ''));
  }

  const factIdOf = (parsed: Record<string, unknown>): string | undefined => {
    const raw = parsed.fact_id ?? parsed.id ?? (parsed.fact as Record<string, unknown> | undefined)?.id;
    return raw !== undefined && raw !== null ? String(raw) : undefined;
  };

  for (const fact of world.simple_facts) {
    const r = await dispatch(engine, 'remember', { fact: fact.text, entity: fact.entity, provenance: 'audit baseline log 2025-02-01' }, { remote: false });
    if (r.isError) throw new Error('remember failed for ' + fact.entity + ': ' + (r.content[0]?.text ?? ''));
  }

  for (const chain of world.superseded_chains) {
    const r1 = await dispatch(engine, 'remember', { fact: chain.old_text, entity: chain.entity, provenance: 'operations ledger 2024-09-01', valid_from: '2024-09-01' }, { remote: false });
    if (r1.isError) throw new Error('remember(old) failed for ' + chain.entity + ': ' + (r1.content[0]?.text ?? ''));
    const p1 = parseToolJson(r1);
    const oldId = factIdOf(p1);
    if (!oldId) throw new Error('remember(old) did not return a fact id: ' + JSON.stringify(p1));
    const r2 = await dispatch(engine, 'remember', { fact: chain.new_text, entity: chain.entity, provenance: 'operations ledger 2025-07-01', valid_from: '2025-07-01', replaces: oldId }, { remote: false });
    if (r2.isError) throw new Error('remember(replaces) failed for ' + chain.entity + ': ' + (r2.content[0]?.text ?? ''));
  }

  for (const retracted of world.retracted_facts) {
    const r1 = await dispatch(engine, 'remember', { fact: retracted.text, entity: retracted.entity, provenance: 'erroneous import 2024-11-15', valid_from: '2024-11-15' }, { remote: false });
    if (r1.isError) throw new Error('remember(retracted) failed for ' + retracted.entity + ': ' + (r1.content[0]?.text ?? ''));
    const p1 = parseToolJson(r1);
    const id = factIdOf(p1);
    if (!id) throw new Error('remember(retracted) did not return a fact id: ' + JSON.stringify(p1));
    const r2 = await dispatch(engine, 'forget', { id, reason: 'retracted erroneous audit entry' }, { remote: false });
    if (r2.isError) throw new Error('forget failed for ' + id + ': ' + (r2.content[0]?.text ?? ''));
  }

  return { write_ms: Math.round(performance.now() - t0) };
}

export async function verifyB1AuditWorld(opts: {
  seed: number;
  weeklyLogsPerEntity?: number;
  gbrainSpec?: string | null;
}): Promise<B1WorldVerification> {
  return withHermeticEnv('b1-entity-audit', () => withKeylessFetchGuard(async () => {
    const gut = resolveGbrainUnderTest(opts.gbrainSpec ?? null);
    const world = generateB1AuditWorld({ seed: opts.seed, weeklyLogsPerEntity: opts.weeklyLogsPerEntity });
    const [treatment, baseline] = await Promise.all([
      buildStarterSurface('treatment-793-starter', gut),
      buildStarterSurface('baseline-792-starter', gut),
    ]);
    const engine = await openKeylessAuditEngine(gut);
    const problems: string[] = [];

    try {
    const { write_ms } = await ingestB1AuditWorld(engine, world, treatment);

    let conflictsExpected = 0;
    let conflictsFound = 0;
    let falsePositiveConflicts = 0;
    let supersededExpected = 0;
    let supersededFound = 0;
    let retractedLeaks = 0;
    let retractedLeaksInRecallOrSearch = 0;
    let getPageShowsRetractedAuditTrail = false;
    let getPageShowsSupersededFactsTable = false;
    let milestonesExpected = 0;
    let milestonesFound = 0;
    let conflictCitationsAnchored = true;
    let timelineCitationsAnchored = true;

    for (const ent of world.entities) {
      const confRes = await dispatchStarterToolCall(engine, treatment, 'find_conflicts', { slug: ent.slug });
      if (confRes.isError) {
        problems.push('find_conflicts error on ' + ent.slug + ': ' + (confRes.content[0]?.text ?? ''));
        continue;
      }
      const confBody = confRes.content[0]?.text ?? '';
      const confJson = parseToolJson(confRes);
      const returnedConflicts = Array.isArray(confJson.conflicts) ? confJson.conflicts : [];

      if (ent.conflicts.length === 0) {
        if (returnedConflicts.length > 0) {
          falsePositiveConflicts += returnedConflicts.length;
          problems.push('false-positive conflicts on ' + ent.role + ' (' + ent.slug + '): ' + JSON.stringify(returnedConflicts));
        }
      } else {
        conflictsExpected += ent.conflicts.length;
        for (const gold of ent.conflicts) {
          const hasOld = confBody.toLowerCase().includes(gold.older_value.toLowerCase());
          const hasNew = confBody.toLowerCase().includes(gold.newer_value.toLowerCase());
          if (hasOld && hasNew) conflictsFound += 1;
          else problems.push('find_conflicts missed ' + ent.slug + ' ' + gold.attribute + ' (' + gold.older_value + ' vs ' + gold.newer_value + ')');
        }
        for (const c of returnedConflicts as Array<{ values?: Array<{ citations?: Array<{ anchor?: string | null; paragraph_id?: string | null }> }> }>) {
          for (const v of c.values ?? []) {
            for (const cite of v.citations ?? []) {
              if (!cite.anchor || !cite.paragraph_id) {
                conflictCitationsAnchored = false;
                problems.push('find_conflicts citation missing paragraph anchor on ' + ent.slug);
              }
            }
          }
        }
        if (returnedConflicts.length > ent.conflicts.length) {
          const extra = returnedConflicts.length - ent.conflicts.length;
          falsePositiveConflicts += extra;
          problems.push('extra conflicts on ' + ent.slug + ': expected ' + ent.conflicts.length + ', got ' + returnedConflicts.length);
        }
      }

      if (ent.superseded_facts.length > 0 || ent.retracted_facts.length > 0 || ent.milestones.length > 0) {
        const tlRes = await dispatchStarterToolCall(engine, treatment, 'entity_timeline', { slug: ent.slug });
        if (tlRes.isError) {
          problems.push('entity_timeline error on ' + ent.slug + ': ' + (tlRes.content[0]?.text ?? ''));
          continue;
        }
        const tlBody = tlRes.content[0]?.text ?? '';
        const tlJson = parseToolJson(tlRes);
        const tlEvents = Array.isArray(tlJson.events) ? (tlJson.events as Array<{ kind?: string; citation?: { anchor?: string | null; paragraph_id?: string | null } }>) : [];
        for (const ev of tlEvents) {
          if (ev.kind === 'timeline' && (!ev.citation?.anchor || !ev.citation?.paragraph_id)) {
            timelineCitationsAnchored = false;
            problems.push('entity_timeline milestone missing paragraph anchor on ' + ent.slug);
          }
        }
        for (const chain of ent.superseded_facts) {
          supersededExpected += 1;
          if (tlBody.includes(chain.old_value) && tlBody.includes(chain.new_value)) supersededFound += 1;
          else problems.push('entity_timeline missed superseded pair ' + chain.old_value + ' -> ' + chain.new_value + ' on ' + ent.slug);
        }
        for (const r of ent.retracted_facts) {
          if (tlBody.includes(r.token)) {
            retractedLeaks += 1;
            problems.push('entity_timeline leaked forget-retracted token ' + r.token + ' on ' + ent.slug);
          }
          const recRes = await dispatchStarterToolCall(engine, baseline, 'recall', { query: r.token });
          const srchRes = await dispatchStarterToolCall(engine, baseline, 'search', { query: r.token });
          const recText = recRes.content[0]?.text ?? '';
          const srchText = srchRes.content[0]?.text ?? '';
          const recJson = parseToolJson(recRes);
          const srchJson = parseToolJson(srchRes);
          if (recRes.isError || recText.trim().length === 0 || recJson.error !== undefined) {
            problems.push('recall negative probe failed on ' + ent.slug + ': ' + recText);
          } else if (recText.includes(r.token)) {
            retractedLeaksInRecallOrSearch += 1;
            problems.push('recall leaked forget-retracted token ' + r.token + ' on ' + ent.slug);
          }
          if (srchRes.isError || srchText.trim().length === 0 || srchJson.error !== undefined) {
            problems.push('search negative probe failed on ' + ent.slug + ': ' + srchText);
          } else if (srchText.includes(r.token)) {
            retractedLeaksInRecallOrSearch += 1;
            problems.push('search leaked forget-retracted token ' + r.token + ' on ' + ent.slug);
          }
        }
        const gpRes = await dispatchStarterToolCall(engine, baseline, 'get_page', { slug: ent.slug, include_content: true });
        const gpBody = gpRes.content[0]?.text ?? '';
        if (gpRes.isError || gpBody.trim().length === 0) {
          problems.push('get_page probe failed on ' + ent.slug + ': ' + gpBody);
        }
        if (ent.retracted_facts.some(r => gpBody.includes(r.token))) getPageShowsRetractedAuditTrail = true;
        if (ent.superseded_facts.some(f => gpBody.includes(f.old_value))) getPageShowsSupersededFactsTable = true;
        for (const m of ent.milestones) {
          milestonesExpected += 1;
          if (tlBody.includes(m.token) && tlBody.includes(m.date)) milestonesFound += 1;
          else problems.push('entity_timeline missed milestone ' + m.date + ' / ' + m.token + ' on ' + ent.slug);
        }
      }
    }

    const sampleTimelineSlug = world.entities.find(e => e.role === 'timelineA')!.slug;
    const blockExp = await dispatchStarterToolCall(engine, baseline, 'recall', { query: sampleTimelineSlug, include_expired: true });
    const blockSup = await dispatchStarterToolCall(engine, baseline, 'recall', { query: sampleTimelineSlug, supersessions: true });
    const blockFc = await dispatchStarterToolCall(engine, baseline, 'find_conflicts', { slug: sampleTimelineSlug });
    const blockTl = await dispatchStarterToolCall(engine, baseline, 'entity_timeline', { slug: sampleTimelineSlug });

    const baselineRecallBlockedIncludeExpired = blockExp.isError === true && (blockExp.content[0]?.text ?? '').includes(PARAM_NOT_ON_SURFACE_CODE);
    const baselineRecallBlockedSupersessions = blockSup.isError === true && (blockSup.content[0]?.text ?? '').includes(PARAM_NOT_ON_SURFACE_CODE);
    const baselineFindConflictsBlocked = blockFc.isError === true;
    const baselineEntityTimelineBlocked = blockTl.isError === true;

    const treatmentInstructionsNameViews = treatment.instructions.includes('find_conflicts') && treatment.instructions.includes('entity_timeline');
    const baselineInstructionsOmitViews = !baseline.instructions.includes('find_conflicts') && !baseline.instructions.includes('entity_timeline');

    if (!baselineRecallBlockedIncludeExpired) problems.push('baseline recall(include_expired: true) was not blocked with ' + PARAM_NOT_ON_SURFACE_CODE);
    if (!baselineRecallBlockedSupersessions) problems.push('baseline recall(supersessions: true) was not blocked with ' + PARAM_NOT_ON_SURFACE_CODE);
    if (!baselineFindConflictsBlocked) problems.push('baseline find_conflicts was not blocked');
    if (!baselineEntityTimelineBlocked) problems.push('baseline entity_timeline was not blocked');
    if (!treatmentInstructionsNameViews) problems.push('treatment instructions did not name find_conflicts and entity_timeline');
    if (!baselineInstructionsOmitViews) problems.push('baseline instructions unexpectedly named find_conflicts or entity_timeline');

    return {
      seed: world.seed,
      pages_written: world.pages.length,
      treatment_ops_count: treatment.ops.length,
      baseline_ops_count: baseline.ops.length,
      conflicts_expected: conflictsExpected,
      conflicts_found_by_view: conflictsFound,
      false_positive_conflicts: falsePositiveConflicts,
      superseded_pairs_expected: supersededExpected,
      superseded_pairs_found_by_view: supersededFound,
      retracted_leaks_in_view: retractedLeaks,
      retracted_leaks_in_recall_or_search: retractedLeaksInRecallOrSearch,
      get_page_shows_retracted_audit_trail: getPageShowsRetractedAuditTrail,
      get_page_shows_superseded_facts_table: getPageShowsSupersededFactsTable,
      milestones_expected: milestonesExpected,
      milestones_found_by_view: milestonesFound,
      conflict_citations_anchored: conflictCitationsAnchored,
      timeline_citations_anchored: timelineCitationsAnchored,
      baseline_recall_blocked_include_expired: baselineRecallBlockedIncludeExpired,
      baseline_recall_blocked_supersessions: baselineRecallBlockedSupersessions,
      baseline_find_conflicts_blocked: baselineFindConflictsBlocked,
      baseline_entity_timeline_blocked: baselineEntityTimelineBlocked,
      treatment_instructions_name_views: treatmentInstructionsNameViews,
      baseline_instructions_omit_views: baselineInstructionsOmitViews,
      write_overhead_ms: write_ms,
      pass: problems.length === 0,
      problems,
    };
    } finally {
      if (typeof (engine as unknown as { disconnect?: () => Promise<void> }).disconnect === 'function') await (engine as unknown as { disconnect: () => Promise<void> }).disconnect();
    }
  }));
}

function sha256List(items: string[]): string {
  return createHash('sha256').update(items.join('\n') + '\n').digest('hex');
}

export function buildB1SeedCommitments(): B1SeedCommitmentsFile {
  const pqStages: Array<{ stage: B1SeedCommitmentEntry['stage']; seeds: readonly number[] }> = [
    { stage: 'pilot', seeds: B1_PQ_STAGE_SEEDS.pilot },
    { stage: 'judge-check', seeds: B1_PQ_STAGE_SEEDS['judge-check'] },
    { stage: 'counted', seeds: B1_PQ_STAGE_SEEDS.counted },
  ];

  const auditStages: Array<{ stage: B1SeedCommitmentEntry['stage']; seeds: readonly number[] }> = [
    { stage: 'dev', seeds: B1_AUDIT_DEV_SEEDS },
    { stage: 'pilot', seeds: B1_AUDIT_PILOT_SEEDS },
    { stage: 'counted-interim', seeds: B1_AUDIT_COUNTED_SEEDS.slice(0, B1_AUDIT_INTERIM_COUNT) },
    { stage: 'counted', seeds: B1_AUDIT_COUNTED_SEEDS },
  ];

  const entries: B1SeedCommitmentEntry[] = [];

  for (const { stage, seeds } of pqStages) {
    const worlds = seeds.map(seed => generatePinnedQuestionsWorld({ seed }));
    entries.push({
      track: 'pinned-questions',
      stage,
      seeds: [...seeds],
      generator_version: PINNED_QUESTIONS_GENERATOR_VERSION,
      world_fingerprints_sha256: sha256List(worlds.map(w => w.seed + ':' + w.fingerprint)),
      tasks_fingerprints_sha256: sha256List(worlds.map(w => w.seed + ':' + createHash('sha256').update(JSON.stringify(w.companies.map(c => c.question))).digest('hex'))),
    });
  }

  for (const { stage, seeds } of auditStages) {
    const worlds = seeds.map(seed => generateB1AuditWorld({ seed }));
    entries.push({
      track: 'entity-audit',
      stage,
      seeds: [...seeds],
      generator_version: B1_AUDIT_GENERATOR_VERSION,
      world_fingerprints_sha256: sha256List(worlds.map(w => w.seed + ':' + w.fingerprint)),
      tasks_fingerprints_sha256: sha256List(worlds.map(w => w.seed + ':' + w.tasks_fingerprint)),
    });
  }

  return {
    schema_version: 1,
    experiment_id: 'b1-citations-entity-views',
    generated_from_code: true,
    entries,
  };
}

export function writeB1SeedCommitments(outPath = B1_SEED_COMMITMENTS_PATH): B1SeedCommitmentsFile {
  const data = buildB1SeedCommitments();
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(data, null, 2) + '\n');
  return data;
}

export function verifyB1SeedCommitments(path = B1_SEED_COMMITMENTS_PATH): { ok: boolean; mismatches: string[] } {
  const onDisk = JSON.parse(readFileSync(path, 'utf8')) as B1SeedCommitmentsFile;
  const fresh = buildB1SeedCommitments();
  const mismatches: string[] = [];
  if (JSON.stringify(onDisk) !== JSON.stringify(fresh)) {
    mismatches.push('seed-commitments.json differs from freshly generated deterministic fingerprints');
  }
  return { ok: mismatches.length === 0, mismatches };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.includes('--paid')) {
    console.error('Refused: counted paid entity-audit runner launches on the results branch with --budget-run-id and an open paid window (preregistration harness is keyless).');
    process.exit(2);
  }
  if (args.includes('--write-commitments')) {
    const out = writeB1SeedCommitments();
    console.log('Wrote ' + B1_SEED_COMMITMENTS_PATH + ' (' + out.entries.length + ' stage commitments)');
    process.exit(0);
  }
  if (args.includes('--verify-commitments')) {
    const check = verifyB1SeedCommitments();
    if (!check.ok) {
      console.error(check.mismatches.join('\n'));
      process.exit(1);
    }
    console.log('Verified ' + B1_SEED_COMMITMENTS_PATH + ': exact match');
    process.exit(0);
  }
  const seedIdx = args.indexOf('--seed');
  const seed = seedIdx >= 0 ? Number(args[seedIdx + 1]) : 101;
  const gbrainSpec = gbrainSpecFrom(args);
  const res = await verifyB1AuditWorld({ seed, gbrainSpec });
  console.log(JSON.stringify(res, null, 2));
  process.exit(res.pass ? 0 : 1);
}
