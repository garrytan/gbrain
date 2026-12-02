/**
 * Track 3 keyless write-cost overhead benchmark for 18-Papers B1 (GST-4402).
 *
 * Compares garrytan/gbrain v0.60.793.0 (pinned) vs v0.60.792.0 (via --baseline-gbrain <checkout>@v0.60.792.0)
 * across identical keyless in-memory PGLite corpora (b1-audit-gen/1 and pinned-questions-gen/1) using
 * ABBA-interleaved repeats to eliminate thermal/JIT drift.
 *
 * Asserts zero outbound HTTP/embedding calls (embedding_disabled='true' + withHermeticEnv +
 * withKeylessFetchGuard blocked-attempt counter), measures median and p95 write latency overhead
 * (bar: < 5.0%), and records PGLite database byte storage delta.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { BrainEngine } from 'gbrain/engine';
import { B1_AUDIT_DEV_SEEDS, B1_AUDIT_PILOT_SEEDS, generateB1AuditWorld } from '../../generators/b1-audit-gen.ts';
import { generatePinnedQuestionsWorld } from '../../generators/pinned-questions-gen.ts';
import { importGbrain, overlaySummary, productIdentityFor, resolveGbrainUnderTest, type GbrainUnderTest } from '../gbrain-under-test.ts';
import { gbrainPin } from '../gbrain-version.ts';
import { withHermeticEnv } from '../hermetic-env.ts';
import { BENCHMARK_VERSION, RECEIPT_SCHEMA_VERSION, noModelSpend, sourceTreeIdentity } from '../receipt.ts';
import { ingestB1AuditWorld, openKeylessAuditEngine, withKeylessFetchGuard } from '../b1-entity-audit.ts';
import type { ToolResult } from './starter-surface.ts';

export const WRITE_OVERHEAD_BAR_PCT = 5.0;
export const DEFAULT_WRITE_OVERHEAD_REPEATS = 5;
export const DEFAULT_AUDIT_OVERHEAD_SEEDS = [...B1_AUDIT_DEV_SEEDS, ...B1_AUDIT_PILOT_SEEDS] as const;
export const DEFAULT_PQ_OVERHEAD_SEEDS = [31, 32, 33] as const;

export interface SingleWriteTiming {
  repeat: number;
  build: 'baseline' | 'treatment';
  gbrain_version: string;
  audit_ms: number;
  pq_ms: number;
  total_ms: number;
  audit_db_bytes: number;
  pq_db_bytes: number;
  total_db_bytes: number;
  pages_written: number;
  facts_written: number;
  blocked_outbound_fetches: number;
}

export interface WriteOverheadSummary {
  repeats: number;
  audit_seeds: number[];
  pq_seeds: number[];
  baseline_version: string;
  treatment_version: string;
  baseline_median_ms: number;
  treatment_median_ms: number;
  median_overhead_pct: number;
  baseline_p95_ms: number;
  treatment_p95_ms: number;
  p95_overhead_pct: number;
  audit_median_overhead_pct: number;
  pq_median_overhead_pct: number;
  baseline_db_bytes_median: number;
  treatment_db_bytes_median: number;
  db_bytes_delta_pct: number;
  blocked_outbound_fetches: number;
  overhead_bar_pct: number;
  passes_overhead_bar: boolean;
  passes_zero_network: boolean;
  verdict: 'pass' | 'fail';
}

export interface WriteOverheadReceipt {
  schema_version: number;
  benchmark_version: string;
  category: 'b1-write-overhead-keyless';
  cost: ReturnType<typeof noModelSpend>['cost'];
  delivered_tokens: null;
  latency_ms: { p50: number; p95: number; n: number; basis: string };
  run_status: 'completed';
  verdict: 'pass' | 'fail';
  n_total: number;
  n_scored: number;
  completion_rate: number;
  errors: Array<{ probe_id: string; origin: 'sut' | 'harness' | 'dependency' | 'judge'; message: string }>;
  publishable: boolean;
  accounting: { planned: number; attempted: number; scored: number; errors: number; misses: number | null; source: 'runner' };
  gbrain_version: string;
  gbrain_pin: ReturnType<typeof gbrainPin>;
  execution: {
    source_tree: ReturnType<typeof sourceTreeIdentity>;
    product: ReturnType<typeof productIdentityFor>;
    baseline_product: ReturnType<typeof productIdentityFor>;
  };
  resolved_config: {
    mode: 'keyless';
    engine: 'pglite-in-memory';
    embedding_disabled: true;
    repeats: number;
    schedule: 'ABBA-interleaved';
    audit_seeds: number[];
    pq_seeds: number[];
    weekly_logs_per_entity: number;
    pq_companies: number;
    baseline_overlay: ReturnType<typeof overlaySummary>;
    treatment_overlay: ReturnType<typeof overlaySummary>;
  };
  started_at: string;
  finished_at: string;
  data: {
    summary: WriteOverheadSummary;
    timings: SingleWriteTiming[];
    corpus_sha256: string;
  };
}

export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 1) return sorted[0]!;
  const idx = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo]!;
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (idx - lo);
}

export function median(values: readonly number[]): number {
  return percentile(values, 50);
}

async function measureDbBytes(engine: BrainEngine): Promise<number> {
  const rows = await (engine as unknown as {
    executeRaw: <T>(sql: string) => Promise<T[]>;
  }).executeRaw<{ bytes: string | number }>(
    "SELECT COALESCE(SUM(pg_total_relation_size(c.oid)), 0) AS bytes FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind IN ('r','p','m')",
  );
  const val = Number(rows[0]?.bytes);
  if (!Number.isFinite(val) || val <= 0) {
    throw new Error(`measureDbBytes returned invalid byte count: ${String(rows[0]?.bytes)}`);
  }
  return val;
}

async function ingestPinnedQuestionsCorpus(
  engine: BrainEngine,
  gut: GbrainUnderTest,
  worlds: ReturnType<typeof generatePinnedQuestionsWorld>[],
): Promise<{ write_ms: number; pages: number; facts: number }> {
  const { dispatchToolCall } = await importGbrain<{
    dispatchToolCall: (
      engine: BrainEngine,
      name: string,
      params: Record<string, unknown> | undefined,
      opts?: Record<string, unknown>,
    ) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>;
  }>(gut, 'src/mcp/dispatch.ts');

  let pages = 0;
  let facts = 0;
  const t0 = performance.now();
  for (const w of worlds) {
    for (const p of w.pages) {
      const r = await dispatchToolCall(engine, 'put_page', { slug: p.slug, content: p.content }, { remote: false });
      if (r.isError) throw new Error('put_page failed on ' + p.slug + ': ' + (r.content[0]?.text ?? ''));
      pages += 1;
    }
    for (const f of w.facts) {
      const r = await dispatchToolCall(
        engine,
        'remember',
        { fact: f.text, entity: f.entity, kind: 'fact', visibility: 'world', provenance: 'b1 write-overhead' },
        { remote: false },
      );
      if (r.isError) throw new Error('remember failed on ' + f.entity + ': ' + (r.content[0]?.text ?? ''));
      facts += 1;
    }
  }
  return { write_ms: Math.round(performance.now() - t0), pages, facts };
}

async function measureBuildOnce(opts: {
  repeat: number;
  build: 'baseline' | 'treatment';
  gut: GbrainUnderTest;
  auditWorlds: ReturnType<typeof generateB1AuditWorld>[];
  pqWorlds: ReturnType<typeof generatePinnedQuestionsWorld>[];
}): Promise<SingleWriteTiming> {
  return withHermeticEnv('b1-write-overhead', async () => {
    const guarded = await withKeylessFetchGuard(async () => {
      const { dispatchToolCall } = await importGbrain<{
        dispatchToolCall: (
          engine: BrainEngine,
          name: string,
          params: Record<string, unknown> | undefined,
          opts?: Record<string, unknown>,
        ) => Promise<ToolResult>;
      }>(opts.gut, 'src/mcp/dispatch.ts');
      const bundle = { modules: { dispatchToolCall } };

      let auditMs = 0;
      let auditDbBytes = 0;
      let auditPages = 0;
      let auditFacts = 0;
      for (const world of opts.auditWorlds) {
        const engine = await openKeylessAuditEngine(opts.gut);
        try {
          const { write_ms } = await ingestB1AuditWorld(engine, world, bundle);
          auditMs += write_ms;
          auditDbBytes += await measureDbBytes(engine);
          auditPages += world.pages.length;
          auditFacts += world.simple_facts.length + world.superseded_chains.length * 2 + world.retracted_facts.length;
        } finally {
          if (typeof (engine as unknown as { disconnect?: () => Promise<void> }).disconnect === 'function') {
            await (engine as unknown as { disconnect: () => Promise<void> }).disconnect();
          }
        }
      }

      let pqMs = 0;
      let pqDbBytes = 0;
      let pqPages = 0;
      let pqFacts = 0;
      for (const world of opts.pqWorlds) {
        const engine = await openKeylessAuditEngine(opts.gut);
        try {
          const res = await ingestPinnedQuestionsCorpus(engine, opts.gut, [world]);
          pqMs += res.write_ms;
          pqDbBytes += await measureDbBytes(engine);
          pqPages += res.pages;
          pqFacts += res.facts;
        } finally {
          if (typeof (engine as unknown as { disconnect?: () => Promise<void> }).disconnect === 'function') {
            await (engine as unknown as { disconnect: () => Promise<void> }).disconnect();
          }
        }
      }

      return {
        auditMs,
        pqMs,
        auditDbBytes,
        pqDbBytes,
        pagesWritten: auditPages + pqPages,
        factsWritten: auditFacts + pqFacts,
      };
    });

    const m = guarded.value;
    return {
      repeat: opts.repeat,
      build: opts.build,
      gbrain_version: opts.gut.version,
      audit_ms: m.auditMs,
      pq_ms: m.pqMs,
      total_ms: m.auditMs + m.pqMs,
      audit_db_bytes: m.auditDbBytes,
      pq_db_bytes: m.pqDbBytes,
      total_db_bytes: m.auditDbBytes + m.pqDbBytes,
      pages_written: m.pagesWritten,
      facts_written: m.factsWritten,
      blocked_outbound_fetches: guarded.blocked_urls.length,
    };
  });
}

function pctDelta(treatment: number, baseline: number): number {
  if (baseline <= 0) return 0;
  return Number((((treatment - baseline) / baseline) * 100).toFixed(2));
}

export const EXPECTED_TRACK3_BASELINE_VERSION = '0.60.792.0';
export const EXPECTED_TRACK3_TREATMENT_VERSION = '0.60.793.0';

export async function runWriteOverheadBenchmark(opts: {
  treatmentSpec?: string | null;
  baselineSpec: string | null;
  repeats?: number;
  auditSeeds?: readonly number[];
  pqSeeds?: readonly number[];
  weeklyLogsPerEntity?: number;
  pqCompanies?: number;
  outputPath?: string;
  /** Test-only escape hatch allowing baselineSpec === null / same build in keyless unit tests; never publishable. */
  allowSameBuildForTest?: boolean;
  log?: (line: string) => void;
}): Promise<WriteOverheadReceipt> {
  const startedAt = new Date().toISOString();
  const repeats = opts.repeats ?? DEFAULT_WRITE_OVERHEAD_REPEATS;
  if (!Number.isInteger(repeats) || repeats <= 0) {
    throw new Error(`write-overhead: --repeats must be a positive integer (got ${repeats})`);
  }
  const auditSeeds = [...(opts.auditSeeds ?? DEFAULT_AUDIT_OVERHEAD_SEEDS)];
  const pqSeeds = [...(opts.pqSeeds ?? DEFAULT_PQ_OVERHEAD_SEEDS)];
  const weeklyLogsPerEntity = opts.weeklyLogsPerEntity ?? 45;
  const pqCompanies = opts.pqCompanies ?? 24;
  const log = opts.log ?? (() => {});

  if (!opts.allowSameBuildForTest && !opts.baselineSpec) {
    throw new Error(
      `write-overhead: baselineSpec (--baseline-gbrain <checkout>@v${EXPECTED_TRACK3_BASELINE_VERSION}) is required so baseline and treatment never compare the same build`,
    );
  }
  const treatmentGut = resolveGbrainUnderTest(opts.treatmentSpec ?? null);
  const baselineGut = resolveGbrainUnderTest(opts.baselineSpec);
  if (!opts.allowSameBuildForTest) {
    if (baselineGut.version === treatmentGut.version) {
      throw new Error(
        `write-overhead: baseline (${baselineGut.version}) and treatment (${treatmentGut.version}) resolved to the same gbrain version; refusing to publish a vacuous 0% overhead pass`,
      );
    }
    if (baselineGut.version !== EXPECTED_TRACK3_BASELINE_VERSION || treatmentGut.version !== EXPECTED_TRACK3_TREATMENT_VERSION) {
      throw new Error(
        `write-overhead: preregistered B1 Track 3 compares baseline v${EXPECTED_TRACK3_BASELINE_VERSION} against treatment v${EXPECTED_TRACK3_TREATMENT_VERSION}; got baseline=${baselineGut.version}, treatment=${treatmentGut.version}`,
      );
    }
  }

  const auditWorlds = auditSeeds.map(seed => generateB1AuditWorld({ seed, weeklyLogsPerEntity }));
  const pqWorlds = pqSeeds.map(seed => generatePinnedQuestionsWorld({ seed, companies: pqCompanies }));

  const corpusSha256 = createHash('sha256')
    .update(JSON.stringify({ audit: auditWorlds.map(w => w.fingerprint), pq: pqWorlds.map(w => w.fingerprint) }))
    .digest('hex');

  // Warmup pass (1 small throwaway world per build) to equalize JIT compilation before measured repeats.
  const warmupAudit = [generateB1AuditWorld({ seed: auditSeeds[0] ?? 101, weeklyLogsPerEntity: Math.min(2, weeklyLogsPerEntity) })];
  await measureBuildOnce({ repeat: 0, build: 'baseline', gut: baselineGut, auditWorlds: warmupAudit, pqWorlds: [] });
  await measureBuildOnce({ repeat: 0, build: 'treatment', gut: treatmentGut, auditWorlds: warmupAudit, pqWorlds: [] });

  const timings: SingleWriteTiming[] = [];
  for (let rep = 1; rep <= repeats; rep++) {
    // ABBA interleaving: odd repeats run baseline -> treatment, even repeats run treatment -> baseline.
    const order: Array<'baseline' | 'treatment'> = rep % 2 === 1 ? ['baseline', 'treatment'] : ['treatment', 'baseline'];
    for (const build of order) {
      const gut = build === 'treatment' ? treatmentGut : baselineGut;
      const t = await measureBuildOnce({ repeat: rep, build, gut, auditWorlds, pqWorlds });
      timings.push(t);
      log(`[write-overhead] rep ${rep}/${repeats} ${build} (${gut.version}): total=${t.total_ms}ms (audit=${t.audit_ms}ms, pq=${t.pq_ms}ms), db=${t.total_db_bytes}B, blocked=${t.blocked_outbound_fetches}`);
    }
  }

  const baseTimings = timings.filter(t => t.build === 'baseline');
  const treatTimings = timings.filter(t => t.build === 'treatment');
  const baseMed = median(baseTimings.map(t => t.total_ms));
  const treatMed = median(treatTimings.map(t => t.total_ms));
  const baseP95 = percentile(baseTimings.map(t => t.total_ms), 95);
  const treatP95 = percentile(treatTimings.map(t => t.total_ms), 95);
  const auditMedDelta = pctDelta(median(treatTimings.map(t => t.audit_ms)), median(baseTimings.map(t => t.audit_ms)));
  const pqMedDelta = pctDelta(median(treatTimings.map(t => t.pq_ms)), median(baseTimings.map(t => t.pq_ms)));
  const baseDbMed = median(baseTimings.map(t => t.total_db_bytes));
  const treatDbMed = median(treatTimings.map(t => t.total_db_bytes));
  const blockedTotal = timings.reduce((sum, t) => sum + t.blocked_outbound_fetches, 0);
  const medianOverheadPct = pctDelta(treatMed, baseMed);
  const p95OverheadPct = pctDelta(treatP95, baseP95);
  const passesOverhead = medianOverheadPct < WRITE_OVERHEAD_BAR_PCT && p95OverheadPct < WRITE_OVERHEAD_BAR_PCT;
  const passesZeroNet = blockedTotal === 0;

  const summary: WriteOverheadSummary = {
    repeats,
    audit_seeds: auditSeeds,
    pq_seeds: pqSeeds,
    baseline_version: baselineGut.version,
    treatment_version: treatmentGut.version,
    baseline_median_ms: Math.round(baseMed),
    treatment_median_ms: Math.round(treatMed),
    median_overhead_pct: medianOverheadPct,
    baseline_p95_ms: Math.round(baseP95),
    treatment_p95_ms: Math.round(treatP95),
    p95_overhead_pct: p95OverheadPct,
    audit_median_overhead_pct: auditMedDelta,
    pq_median_overhead_pct: pqMedDelta,
    baseline_db_bytes_median: Math.round(baseDbMed),
    treatment_db_bytes_median: Math.round(treatDbMed),
    db_bytes_delta_pct: pctDelta(treatDbMed, baseDbMed),
    blocked_outbound_fetches: blockedTotal,
    overhead_bar_pct: WRITE_OVERHEAD_BAR_PCT,
    passes_overhead_bar: passesOverhead,
    passes_zero_network: passesZeroNet,
    verdict: passesOverhead && passesZeroNet ? 'pass' : 'fail',
  };

  const spend = noModelSpend('keyless: in-memory PGLite with embedding_disabled=true, withHermeticEnv, and withKeylessFetchGuard; zero outbound calls');
  const nTotal = timings.length;
  const treatLatP50 = Math.round(treatMed);
  const treatLatP95 = Math.max(treatLatP50, Math.round(treatP95));
  const receipt: WriteOverheadReceipt = {
    schema_version: RECEIPT_SCHEMA_VERSION,
    benchmark_version: BENCHMARK_VERSION,
    category: 'b1-write-overhead-keyless',
    cost: spend.cost,
    delivered_tokens: null,
    latency_ms: {
      p50: treatLatP50,
      p95: treatLatP95,
      n: treatTimings.length,
      basis: 'treatment per-world full PGLite ingest wall time (ms)',
    },
    run_status: 'completed',
    verdict: summary.verdict,
    n_total: nTotal,
    n_scored: nTotal,
    completion_rate: nTotal > 0 ? 1 : 0,
    errors: [],
    publishable: passesZeroNet && !opts.allowSameBuildForTest && repeats >= DEFAULT_WRITE_OVERHEAD_REPEATS,
    accounting: {
      planned: nTotal,
      attempted: nTotal,
      scored: nTotal,
      errors: 0,
      misses: null,
      source: 'runner',
    },
    gbrain_version: treatmentGut.version,
    gbrain_pin: gbrainPin(),
    execution: {
      source_tree: sourceTreeIdentity(),
      product: productIdentityFor(treatmentGut),
      baseline_product: productIdentityFor(baselineGut),
    },
    resolved_config: {
      mode: 'keyless',
      engine: 'pglite-in-memory',
      embedding_disabled: true,
      repeats,
      schedule: 'ABBA-interleaved',
      audit_seeds: auditSeeds,
      pq_seeds: pqSeeds,
      weekly_logs_per_entity: weeklyLogsPerEntity,
      pq_companies: pqCompanies,
      baseline_overlay: overlaySummary(baselineGut),
      treatment_overlay: overlaySummary(treatmentGut),
    },
    started_at: startedAt,
    finished_at: new Date().toISOString(),
    data: {
      summary,
      timings,
      corpus_sha256: corpusSha256,
    },
  };

  if (opts.outputPath) {
    mkdirSync(dirname(opts.outputPath), { recursive: true });
    writeFileSync(opts.outputPath, JSON.stringify(receipt, null, 2) + '\n');
  }

  return receipt;
}
