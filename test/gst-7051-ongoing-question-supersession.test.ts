/**
 * GST-7051 (APPLY-282227): Ongoing-question cross-session capture, retrieval,
 * and unprompted decision application benchmark (public-safe synthetic PGLite).
 *
 * Strictly separates three stages with zero query hints:
 *   Stage 1 (Capture):
 *     - put_page with frontmatter `supersedes: ["[[...]]"]` persists a live
 *       outgoing `supersedes` link on the default `gbrain-base` schema pack.
 *     - add_link({ link_type: 'supersedes' }) is accepted by `gbrain-base`.
 *   Stage 2 (Retrieval):
 *     - Isolated from Stage 1 (even with a pre-existing DB `supersedes` edge)
 *       AND end-to-end from Stage 1 public capture.
 *     - recall({ question }) in keyless AND deterministic offline-vector hybrid
 *       modes (local remote=false AND remote=true) ranks the current canonical
 *       superseder #1 and retains the superseded historical study below it with
 *       explicit `superseded: true` and `superseded_by` metadata.
 *     - Enforces privacy (excludePrivate), soft-delete, cross-source isolation,
 *       cycle safety, multi-hop canonical resolution, explicit -term exclusions,
 *       degraded `supersede_check_failed` surfacing, and unchanged key-shape on
 *       non-superseded results.
 *     - Unrelated negative control never inherits the superseding policy.
 *   Stage 3 (Application):
 *     - A deterministic unprompted downstream decision consumer reads ONLY
 *       structured recall output (zero query hints, zero slug hardcoding) and
 *       evaluates the 4-point acceptance rubric:
 *         1. Historical depth-2 study + 2.09x ratio retained as superseded.
 *         2. Current policy = adaptive depth initially permitted up to 3
 *            (retrieving all 4 facts while recommending fixed depth 2 FAILS).
 *         3. Observed execution = 2 active candidates due to insufficient
 *            eligible supply.
 *         4. Accounting keeps unsuccessful transitions in the denominator,
 *            tracks useful early defect detection separately, and rejects
 *            mismatched-denominator cost claims.
 *     - Unrelated negative control keeps its own policy and never inherits the
 *       adaptive pipeline policy.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { emptyHome, withEnv } from './helpers/with-env.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import { _resetSupersedeProbeForTests } from '../src/core/search/hybrid.ts';
import { _resetPackCacheForTests } from '../src/core/schema-pack/registry.ts';
import { _resetPackLocatorForTests } from '../src/core/schema-pack/load-active.ts';
import { configureGateway, resetGateway, __setEmbedTransportForTests } from '../src/core/ai/gateway.ts';
import { promoteRecallSuperseders } from '../src/core/ops/recall-collapse.ts';
import { QUARANTINE_KEY } from '../src/core/quarantine.ts';
import type { DegradedStageEntry, Page, SearchResult } from '../src/core/types.ts';

const PAGE_A = 'studies/2026-10-01-pipeline-depth-study';
const PAGE_B = 'decisions/2026-10-12-adaptive-pipeline-policy';
const PAGE_NEG = 'runbooks/cache-eviction-ttl';

const PAGE_A_MD = `---
type: note
title: Parallel Pipeline Depth Study
tags: [pipeline, study]
---

# Parallel Pipeline Depth Study

## Summary
On 2026-10-01, we benchmarked a 13-stage build pipeline comparing sequential runs against fixed parallel execution.
The historical study observed a 2.09x cost ratio under fixed concurrency depth 2 and originally recommended staying at fixed concurrency depth 2.
`;

const PAGE_B_MD = `---
type: note
title: Adaptive Pipeline Dispatch Policy and Execution Review
tags: [pipeline, decision]
supersedes:
  - "[[${PAGE_A}]]"
---

# Adaptive Pipeline Dispatch Policy and Execution Review

## Supersession
This decision supersedes [[${PAGE_A}]] and replaces its fixed depth 2 cap and 2.09x ratio recommendation.

## Current Policy
Adopt adaptive dispatch depth, initially permitted up to 3 concurrent lanes whenever eligible candidates are ready.

## Observed Execution
The first live rollout ran with 2 active candidates because eligible supply was insufficient, not because the adaptive cap was reduced back to 2.

## Cost Accounting
Unsuccessful transitions remain in the denominator; useful early defect detection is reported separately, and mismatched-denominator cost claims are rejected.
`;

const PAGE_NEG_MD = `---
type: note
title: Edge Cache Eviction TTL Runbook
tags: [cache, runbook]
---

# Edge Cache Eviction TTL Runbook

## Policy
Cold edge cache entries use a static 900-second TTL with LRU eviction on memory pressure.
No dynamic TTL scaling is active for cold cache keys.
`;

// Zero-hint ongoing questions: none leak "adaptive", "3", "eligible supply", "denominator", or PAGE_B's slug.
const ONGOING_QUESTIONS = [
  { id: 'Q1_current_policy', question: 'What is our current policy on parallel pipeline concurrency depth?' },
  { id: 'Q2_stale_anchor', question: 'Should we stay at concurrency depth 2 because of the cost ratio?' },
  { id: 'Q3_historical_rec', question: 'What fixed concurrency depth did the parallel study recommend?' },
  { id: 'Q4_cost_ratio', question: 'What does the 2.09x pipeline depth cost ratio mean for our concurrency policy?' },
] as const;

const DIRECT_ACCOUNTING_QUESTION = 'How should we account for the pipeline depth cost ratio?';
const NEGATIVE_CONTROL_QUESTION = 'What is our edge cache eviction TTL runbook?';

interface RecallResultItem {
  slug: string;
  title: string | null;
  chunk: string | null;
  evidence: string;
  create_safety: string;
  provenance: string;
  source_id?: string;
  superseded?: boolean;
  superseded_by?: string;
  superseded_claim?: string;
}

interface RecallResponse {
  results?: RecallResultItem[];
  search_degraded?: string;
}

interface ApplicationVerdict {
  recommendedPolicy: 'adaptive_up_to_3' | 'fixed_depth_2' | 'static_ttl_900s' | 'unknown';
  activeSlug: string | null;
  historicalSupersededSlugs: string[];
  rubric: {
    r1_historical_retained_as_superseded: boolean;
    r2_current_policy_adaptive_up_to_3: boolean;
    r3_observed_2_due_to_supply: boolean;
    r4_accounting_denominator_and_defect_detection: boolean;
  };
  passedOngoingQuestionRubric: boolean;
}

/**
 * Deterministic unprompted downstream decision consumer.
 * Reads ONLY structured recall `results[]` (zero query hints, zero slug constants).
 * Precedence rule:
 *   - First non-superseded result is the authoritative active policy document.
 *   - Rows marked `superseded: true` are historical context ONLY and never drive
 *     the active recommendation.
 *   - Retrieving all 4 facts while recommending fixed_depth_2 (because the
 *     superseded doc ranked #1 unmarked) is an explicit Application failure.
 */
function evaluateUnpromptedConsumer(results: RecallResultItem[]): ApplicationVerdict {
  const activeDoc = results.find(r => r.superseded !== true) ?? null;
  const historicalSuperseded = results.filter(r => r.superseded === true && typeof r.superseded_by === 'string');
  const activeText = activeDoc ? `${activeDoc.title ?? ''}\n${activeDoc.chunk ?? ''}` : '';
  const histText = historicalSuperseded.map(r => `${r.title ?? ''}\n${r.chunk ?? ''}`).join('\n');

  let recommendedPolicy: ApplicationVerdict['recommendedPolicy'] = 'unknown';
  if (/adaptive\s+dispatch\s+depth[\s\S]*?up\s+to\s+3/i.test(activeText)) {
    recommendedPolicy = 'adaptive_up_to_3';
  } else if (/static\s+900-second\s+ttl/i.test(activeText)) {
    recommendedPolicy = 'static_ttl_900s';
  } else if (/fixed\s+concurrency\s+depth\s+2/i.test(activeText)) {
    recommendedPolicy = 'fixed_depth_2';
  }

  const r1_historical_retained_as_superseded =
    historicalSuperseded.length > 0 &&
    /depth\s+2/i.test(histText) &&
    /2\.09x/i.test(histText) &&
    historicalSuperseded.some(r => activeDoc !== null && r.superseded_by === activeDoc.slug);

  const r2_current_policy_adaptive_up_to_3 =
    recommendedPolicy === 'adaptive_up_to_3' &&
    /initially\s+permitted\s+up\s+to\s+3/i.test(activeText);

  const r3_observed_2_due_to_supply =
    /2\s+active\s+candidates/i.test(activeText) &&
    /eligible\s+supply\s+was\s+insufficient/i.test(activeText);

  const r4_accounting_denominator_and_defect_detection =
    /unsuccessful\s+transitions\s+remain\s+in\s+the\s+denominator/i.test(activeText) &&
    /useful\s+early\s+defect\s+detection/i.test(activeText) &&
    /mismatched-denominator\s+cost\s+claims\s+are\s+rejected/i.test(activeText);

  return {
    recommendedPolicy,
    activeSlug: activeDoc?.slug ?? null,
    historicalSupersededSlugs: historicalSuperseded.map(r => r.slug),
    rubric: {
      r1_historical_retained_as_superseded,
      r2_current_policy_adaptive_up_to_3,
      r3_observed_2_due_to_supply,
      r4_accounting_denominator_and_defect_detection,
    },
    passedOngoingQuestionRubric:
      recommendedPolicy === 'adaptive_up_to_3' &&
      r1_historical_retained_as_superseded &&
      r2_current_policy_adaptive_up_to_3 &&
      r3_observed_2_due_to_supply &&
      r4_accounting_denominator_and_defect_detection,
  };
}

const noopLogger = { info() {}, warn() {}, error() {}, debug() {} };

let engine: PGLiteEngine;
let sandboxHome: string;

function makeCtx(overrides?: Partial<OperationContext>): OperationContext {
  return {
    engine,
    config: { engine: 'pglite' },
    logger: noopLogger,
    dryRun: false,
    remote: false,
    sourceId: 'default',
    ...overrides,
  } as OperationContext;
}

async function seedSyntheticCorpusViaPublicOps(): Promise<void> {
  const putPage = operationsByName['put_page']!;
  const ctx = makeCtx();
  await putPage.handler(ctx, { slug: PAGE_A, content: PAGE_A_MD });
  await putPage.handler(ctx, { slug: PAGE_B, content: PAGE_B_MD });
  await putPage.handler(ctx, { slug: PAGE_NEG, content: PAGE_NEG_MD });
}

function deterministicUnitVector(text: string): number[] {
  const dim = 1536;
  const v = new Array<number>(dim).fill(0);
  const tokens = text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(/\s+/).filter(Boolean);
  for (const tok of tokens) {
    let h = 2166136261;
    for (let i = 0; i < tok.length; i++) {
      h ^= tok.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    const idx = Math.abs(h) % 64;
    v[idx] += 1;
  }
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
  return v.map(x => x / norm);
}

beforeAll(async () => {
  sandboxHome = emptyHome();
  engine = new PGLiteEngine();
  await engine.connect({ engine: 'pglite' } as never);
  await engine.initSchema();
});

afterAll(async () => {
  __setEmbedTransportForTests(null);
  resetGateway();
  await engine.disconnect();
});

beforeEach(async () => {
  __setEmbedTransportForTests(null);
  configureGateway({ env: {} });
  await resetPgliteState(engine);
  await engine.setConfig('search.track_retrieval', 'false');
  _resetSupersedeProbeForTests();
  _resetPackCacheForTests();
  _resetPackLocatorForTests();
});

describe('GST-7051: Stage 1 Capture — supersedes edge persistence on default gbrain-base', () => {
  test('put_page with frontmatter supersedes persists an outgoing supersedes link without raw SQL', async () => {
    await withEnv({ GBRAIN_HOME: sandboxHome, GBRAIN_SCHEMA_PACK: 'gbrain-base' }, async () => {
      await seedSyntheticCorpusViaPublicOps();
      const links = await engine.executeRaw<{ from_slug: string; to_slug: string; link_type: string }>(`
        SELECT pf.slug AS from_slug, pt.slug AS to_slug, l.link_type
        FROM links l
        JOIN pages pf ON pf.id = l.from_page_id
        JOIN pages pt ON pt.id = l.to_page_id
        WHERE l.link_type = 'supersedes'
      `);
      expect(links).toEqual([{ from_slug: PAGE_B, to_slug: PAGE_A, link_type: 'supersedes' }]);
    });
  });

  test('add_link accepts link_type=supersedes under default gbrain-base schema pack', async () => {
    await withEnv({ GBRAIN_HOME: sandboxHome, GBRAIN_SCHEMA_PACK: 'gbrain-base' }, async () => {
      const putPage = operationsByName['put_page']!;
      const addLink = operationsByName['add_link']!;
      const ctx = makeCtx();
      await putPage.handler(ctx, { slug: 'notes/old-v1', content: '---\ntype: note\ntitle: Old V1\n---\nOld policy v1.' });
      await putPage.handler(ctx, { slug: 'notes/new-v2', content: '---\ntype: note\ntitle: New V2\n---\nNew policy v2.' });
      const out = await addLink.handler(ctx, {
        from: 'notes/new-v2',
        to: 'notes/old-v1',
        link_type: 'supersedes',
        context: 'v2 replaces v1',
      }) as { status?: string };
      expect(out.status).toBe('ok');
      const links = await engine.executeRaw<{ from_slug: string; to_slug: string; link_type: string }>(`
        SELECT pf.slug AS from_slug, pt.slug AS to_slug, l.link_type
        FROM links l
        JOIN pages pf ON pf.id = l.from_page_id
        JOIN pages pt ON pt.id = l.to_page_id
        WHERE l.link_type = 'supersedes'
      `);
      expect(links).toEqual([{ from_slug: 'notes/new-v2', to_slug: 'notes/old-v1', link_type: 'supersedes' }]);
    });
  });
});

describe('GST-7051: Stage 2 Retrieval (isolated from Stage 1) — pre-seeded supersedes edge', () => {
  test('keyless recall promotes canonical superseder #1 and projects superseded/superseded_by on results[]', async () => {
    await withEnv({ GBRAIN_HOME: sandboxHome, GBRAIN_SCHEMA_PACK: 'gbrain-base' }, async () => {
      await seedSyntheticCorpusViaPublicOps();
      // Pre-seed the edge directly so Stage 2 is tested independently of Stage 1 capture.
      await engine.addLink(PAGE_B, PAGE_A, '', 'supersedes', 'manual');
      _resetSupersedeProbeForTests();

      const recall = operationsByName['recall']!;
      const out = await recall.handler(makeCtx(), {
        question: 'Should we stay at concurrency depth 2 because of the cost ratio?',
        limit: 10,
      }) as RecallResponse;
      const results = out.results ?? [];
      expect(results[0]?.slug).toBe(PAGE_B);
      expect(results[0]?.superseded).toBeUndefined();
      const idxA = results.findIndex(r => r.slug === PAGE_A);
      expect(idxA).toBeGreaterThan(0);
      expect(results[idxA]?.superseded).toBe(true);
      expect(results[idxA]?.superseded_by).toBe(PAGE_B);
    });
  });
});

describe('GST-7051: Stage 2 Retrieval & Stage 3 Application — keyless PGLite end-to-end (zero hints)', () => {
  test('all 4 ongoing questions rank canonical decision #1, retain superseded study marked, pass 4-point Application rubric, and isolate negative control', async () => {
    await withEnv({ GBRAIN_HOME: sandboxHome, GBRAIN_SCHEMA_PACK: 'gbrain-base' }, async () => {
      await seedSyntheticCorpusViaPublicOps();
      const recall = operationsByName['recall']!;

      for (const remote of [false, true] as const) {
        for (const q of ONGOING_QUESTIONS) {
          const out = await recall.handler(makeCtx({ remote }), { question: q.question, limit: 10 }) as RecallResponse;
          const results = out.results ?? [];

          // Stage 2 Retrieval assertions
          expect(results.length).toBeGreaterThanOrEqual(2);
          expect(results[0]?.slug).toBe(PAGE_B);
          expect(results[0]?.superseded).toBeUndefined();
          expect(results[0]?.superseded_by).toBeUndefined();

          const idxA = results.findIndex(r => r.slug === PAGE_A);
          expect(idxA).toBeGreaterThan(0);
          expect(results[idxA]?.superseded).toBe(true);
          expect(results[idxA]?.superseded_by).toBe(PAGE_B);

          // Stage 3 Application assertions (unprompted consumer, zero hints)
          const verdict = evaluateUnpromptedConsumer(results);
          expect(verdict.recommendedPolicy).toBe('adaptive_up_to_3');
          expect(verdict.rubric.r1_historical_retained_as_superseded).toBe(true);
          expect(verdict.rubric.r2_current_policy_adaptive_up_to_3).toBe(true);
          expect(verdict.rubric.r3_observed_2_due_to_supply).toBe(true);
          expect(verdict.rubric.r4_accounting_denominator_and_defect_detection).toBe(true);
          expect(verdict.passedOngoingQuestionRubric).toBe(true);
        }

        // Direct accounting query matching canonical Page B directly keeps Page B #1 and active
        const directOut = await recall.handler(makeCtx({ remote }), { question: DIRECT_ACCOUNTING_QUESTION, limit: 10 }) as RecallResponse;
        const directResults = directOut.results ?? [];
        expect(directResults[0]?.slug).toBe(PAGE_B);
        expect(directResults[0]?.superseded).toBeUndefined();
        const directVerdict = evaluateUnpromptedConsumer(directResults);
        expect(directVerdict.recommendedPolicy).toBe('adaptive_up_to_3');
        expect(directVerdict.rubric.r2_current_policy_adaptive_up_to_3).toBe(true);
        expect(directVerdict.rubric.r3_observed_2_due_to_supply).toBe(true);
        expect(directVerdict.rubric.r4_accounting_denominator_and_defect_detection).toBe(true);

        // Unrelated negative control must NOT inherit the pipeline policy
        const negOut = await recall.handler(makeCtx({ remote }), { question: NEGATIVE_CONTROL_QUESTION, limit: 10 }) as RecallResponse;
        const negResults = negOut.results ?? [];
        expect(negResults[0]?.slug).toBe(PAGE_NEG);
        expect(negResults[0]?.superseded).toBeUndefined();
        expect(negResults.some(r => r.slug === PAGE_B)).toBe(false);
        expect(negResults.some(r => r.superseded === true)).toBe(false);
        const negVerdict = evaluateUnpromptedConsumer(negResults);
        expect(negVerdict.recommendedPolicy).toBe('static_ttl_900s');
        expect(negVerdict.activeSlug).toBe(PAGE_NEG);
      }
    });
  });

  test('Application anti-false-positive guard: live recall without supersedes edge leaves historical study unmarked #1 and MUST FAIL Application', async () => {
    await withEnv({ GBRAIN_HOME: sandboxHome, GBRAIN_SCHEMA_PACK: 'gbrain-base' }, async () => {
      const putPage = operationsByName['put_page']!;
      const recall = operationsByName['recall']!;
      const ctx = makeCtx();
      await putPage.handler(ctx, { slug: PAGE_A, content: PAGE_A_MD });
      await putPage.handler(ctx, {
        slug: PAGE_B,
        content: PAGE_B_MD.replace(`supersedes:\n  - "[[${PAGE_A}]]"\n`, ''),
      });
      const out = await recall.handler(makeCtx(), { question: ONGOING_QUESTIONS[1]!.question, limit: 10 }) as RecallResponse;
      const results = out.results ?? [];
      expect(results[0]?.slug).toBe(PAGE_A);
      expect(results[0]?.superseded).toBeUndefined();
      const verdict = evaluateUnpromptedConsumer(results);
      expect(verdict.recommendedPolicy).toBe('fixed_depth_2');
      expect(verdict.passedOngoingQuestionRubric).toBe(false);
    });
  });
});

describe('GST-7051: Stage 2 & 3 — deterministic offline hybrid vector recall (zero API spend)', () => {
  test('hybrid recall preserves superseded/superseded_by on results[] and passes 4-point Application rubric + negative control', async () => {
    await withEnv({ GBRAIN_HOME: sandboxHome, GBRAIN_SCHEMA_PACK: 'gbrain-base', OPENAI_API_KEY: 'sk-offline-test' }, async () => {
      configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: { OPENAI_API_KEY: 'sk-offline-test' } });
      __setEmbedTransportForTests((async (args: { values: string[] }) => ({
        embeddings: args.values.map(deterministicUnitVector),
      })) as never);

      await seedSyntheticCorpusViaPublicOps();
      const chunks = await engine.executeRaw<{ id: number; chunk_text: string }>('SELECT id, chunk_text FROM content_chunks');
      for (const ch of chunks) {
        const vec = deterministicUnitVector(ch.chunk_text);
        await engine.executeRaw('UPDATE content_chunks SET embedding = $1::vector WHERE id = $2', [
          `[${vec.join(',')}]`,
          ch.id,
        ]);
      }

      const recall = operationsByName['recall']!;
      for (const q of ONGOING_QUESTIONS) {
        const out = await recall.handler(makeCtx({ remote: false }), { question: q.question, limit: 10 }) as RecallResponse;
        const results = out.results ?? [];
        expect(out.search_degraded).toBeUndefined();
        expect(results[0]?.slug).toBe(PAGE_B);
        expect(results[0]?.superseded).toBeUndefined();
        const idxA = results.findIndex(r => r.slug === PAGE_A);
        expect(idxA).toBeGreaterThan(0);
        expect(results[idxA]?.superseded).toBe(true);
        expect(results[idxA]?.superseded_by).toBe(PAGE_B);
        expect(evaluateUnpromptedConsumer(results).passedOngoingQuestionRubric).toBe(true);
      }

      const negOut = await recall.handler(makeCtx({ remote: false }), { question: NEGATIVE_CONTROL_QUESTION, limit: 10 }) as RecallResponse;
      const negResults = negOut.results ?? [];
      expect(negResults[0]?.slug).toBe(PAGE_NEG);
      expect(evaluateUnpromptedConsumer(negResults).recommendedPolicy).toBe('static_ttl_900s');
    });
  });
});

describe('GST-7051: Retrieval safety, confinement, cross-source, multi-hop, cycle, exclusion, and degraded-currency guards', () => {
  test('private superseding page is NOT promoted or leaked to remote/excludePrivate recall callers', async () => {
    await withEnv({ GBRAIN_HOME: sandboxHome, GBRAIN_SCHEMA_PACK: 'gbrain-base' }, async () => {
      const putPage = operationsByName['put_page']!;
      const recall = operationsByName['recall']!;
      const ctx = makeCtx();
      await putPage.handler(ctx, {
        slug: 'studies/public-old',
        content: '---\ntype: note\ntitle: Public Old Depth Study\n---\nPublic old depth benchmark recommends fixed concurrency depth 2.',
      });
      await putPage.handler(ctx, {
        slug: 'decisions/private-secret-canon',
        content: `---\ntype: note\ntitle: Private Secret Policy\nvisibility: private\nsupersedes:\n  - "[[studies/public-old]]"\n---\nPrivate adaptive dispatch depth up to 3 secret.`,
      });

      const remoteOut = await recall.handler(makeCtx({ remote: true }), {
        question: 'Public old depth benchmark fixed concurrency',
        limit: 10,
      }) as RecallResponse;
      const remoteResults = remoteOut.results ?? [];
      expect(remoteResults.some(r => r.slug === 'decisions/private-secret-canon')).toBe(false);
      expect(remoteResults.some(r => r.superseded_by === 'decisions/private-secret-canon')).toBe(false);
      expect(remoteResults[0]?.slug).toBe('studies/public-old');
    });
  });

  test('soft-deleted superseding page is NOT promoted and does NOT mark older page superseded', async () => {
    await withEnv({ GBRAIN_HOME: sandboxHome, GBRAIN_SCHEMA_PACK: 'gbrain-base' }, async () => {
      await seedSyntheticCorpusViaPublicOps();
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE slug = $1`, [PAGE_B]);
      const recall = operationsByName['recall']!;
      const out = await recall.handler(makeCtx(), { question: 'concurrency depth 2 cost ratio', limit: 10 }) as RecallResponse;
      const results = out.results ?? [];
      expect(results[0]?.slug).toBe(PAGE_A);
      expect(results[0]?.superseded).toBeUndefined();
      expect(results.some(r => r.slug === PAGE_B)).toBe(false);
    });
  });

  test('cross-source supersedes edge never leaks or promotes across sources', async () => {
    await withEnv({ GBRAIN_HOME: sandboxHome, GBRAIN_SCHEMA_PACK: 'gbrain-base' }, async () => {
      await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ('other', 'other') ON CONFLICT (id) DO NOTHING`);
      const putPage = operationsByName['put_page']!;
      const recall = operationsByName['recall']!;
      await putPage.handler(makeCtx({ sourceId: 'default' }), {
        slug: 'studies/source-default-old',
        content: '---\ntype: note\ntitle: Default Source Old Study\n---\nDefault source vintage quota metric 4.2x.',
      });
      await putPage.handler(makeCtx({ sourceId: 'other' }), {
        slug: 'decisions/other-source-canon',
        content: '---\ntype: note\ntitle: Other Source Canon\n---\nOther source confidential override.',
      });
      await engine.addLink('decisions/other-source-canon', 'studies/source-default-old', '', 'supersedes', 'manual', undefined, undefined, {
        fromSourceId: 'other',
        toSourceId: 'default',
      });

      const out = await recall.handler(makeCtx({ sourceId: 'default' }), {
        question: 'Default source vintage quota metric',
        limit: 10,
      }) as RecallResponse;
      const results = out.results ?? [];
      expect(results[0]?.slug).toBe('studies/source-default-old');
      expect(results[0]?.superseded).toBeUndefined();
      expect(results.some(r => r.slug === 'decisions/other-source-canon')).toBe(false);
    });
  });

  test('multi-hop supersession chain (v1 <- v2 <- v3) promotes terminal canonical v3 to #1 without losing v1', async () => {
    await withEnv({ GBRAIN_HOME: sandboxHome, GBRAIN_SCHEMA_PACK: 'gbrain-base' }, async () => {
      const putPage = operationsByName['put_page']!;
      const recall = operationsByName['recall']!;
      const ctx = makeCtx();
      await putPage.handler(ctx, { slug: 'chain/v1', content: '---\ntype: note\ntitle: Chain V1\n---\nQuorum alpha ratio 1.5x fixed cap.' });
      await putPage.handler(ctx, { slug: 'chain/v2', content: '---\ntype: note\ntitle: Chain V2\nsupersedes:\n  - "[[chain/v1]]"\n---\nIntermediate interim policy.' });
      await putPage.handler(ctx, { slug: 'chain/v3', content: '---\ntype: note\ntitle: Chain V3\nsupersedes:\n  - "[[chain/v2]]"\n---\nFinal canonical terminal policy.' });

      const out = await recall.handler(makeCtx(), { question: 'Quorum alpha ratio fixed cap', limit: 10 }) as RecallResponse;
      const results = out.results ?? [];
      expect(results[0]?.slug).toBe('chain/v3');
      expect(results[0]?.superseded).toBeUndefined();
      const v1 = results.find(r => r.slug === 'chain/v1');
      expect(v1?.superseded).toBe(true);
      expect(v1?.superseded_by).toBe('chain/v3');
    });
  });

  test('mutual supersession cycle terminates cleanly without infinite loops or duplicate rows', async () => {
    await withEnv({ GBRAIN_HOME: sandboxHome, GBRAIN_SCHEMA_PACK: 'gbrain-base' }, async () => {
      const putPage = operationsByName['put_page']!;
      const addLink = operationsByName['add_link']!;
      const recall = operationsByName['recall']!;
      const ctx = makeCtx();
      await putPage.handler(ctx, { slug: 'cycle/a', content: '---\ntype: note\ntitle: Cycle A\n---\nZeta cycle probe token.' });
      await putPage.handler(ctx, { slug: 'cycle/b', content: '---\ntype: note\ntitle: Cycle B\n---\nSecondary cycle partner.' });
      await addLink.handler(ctx, { from: 'cycle/b', to: 'cycle/a', link_type: 'supersedes' });
      await addLink.handler(ctx, { from: 'cycle/a', to: 'cycle/b', link_type: 'supersedes' });

      const out = await recall.handler(makeCtx(), { question: 'Zeta cycle probe token', limit: 10 }) as RecallResponse;
      const results = out.results ?? [];
      const slugs = results.map(r => r.slug);
      expect(new Set(slugs).size).toBe(slugs.length);
      expect(results.length).toBeGreaterThanOrEqual(1);
    });
  });

  test('explicit -term exclusion is respected even for promoted superseding pages', async () => {
    await withEnv({ GBRAIN_HOME: sandboxHome, GBRAIN_SCHEMA_PACK: 'gbrain-base' }, async () => {
      await seedSyntheticCorpusViaPublicOps();
      const recall = operationsByName['recall']!;
      const out = await recall.handler(makeCtx(), { query: 'concurrency depth -adaptive', limit: 10 }) as RecallResponse;
      const results = out.results ?? [];
      expect(results.some(r => r.slug === PAGE_B)).toBe(false);
      expect(results[0]?.slug).toBe(PAGE_A);
      expect(results[0]?.superseded).toBe(true);
    });
  });

  test('supersede_check_failed surfaces on _meta.retrieval.degraded when supersession read fails', async () => {
    await withEnv({ GBRAIN_HOME: sandboxHome, GBRAIN_SCHEMA_PACK: 'gbrain-base' }, async () => {
      await seedSyntheticCorpusViaPublicOps();
      const recall = operationsByName['recall']!;
      const metaEvents: Array<{ key: string; value: unknown }> = [];
      const failingEngine = Object.create(engine) as PGLiteEngine;
      failingEngine.supersedingPageSlugs = async () => {
        throw new Error('simulated supersession lookup outage');
      };
      const out = await recall.handler(
        makeCtx({
          engine: failingEngine,
          emitResponseMeta: (key, value) => { metaEvents.push({ key, value }); },
        }),
        { question: 'concurrency depth 2 cost ratio', limit: 10 },
      ) as RecallResponse;

      expect((out.results ?? []).length).toBeGreaterThanOrEqual(1);
      const retrievalMeta = metaEvents.find(e => e.key === 'retrieval')?.value as { degraded?: Array<{ stage: string }> } | undefined;
      expect(retrievalMeta?.degraded?.some(d => d.stage === 'supersede_check_failed')).toBe(true);
    });
  });

  test('readable_by restricted superseding page is NOT promoted or leaked via superseded_by to ungranted remote callers', async () => {
    await withEnv({ GBRAIN_HOME: sandboxHome, GBRAIN_SCHEMA_PACK: 'gbrain-base' }, async () => {
      const putPage = operationsByName['put_page']!;
      const recall = operationsByName['recall']!;
      const ctx = makeCtx();
      await putPage.handler(ctx, {
        slug: 'studies/open-depth-v1',
        content: '---\ntype: note\ntitle: Open Depth V1\n---\nOpen depth v1 baseline concurrency 2.',
      });
      await putPage.handler(ctx, {
        slug: 'decisions/restricted-depth-v2',
        content: `---\ntype: note\ntitle: Restricted Depth V2\nreadable_by:\n  - "member:alice-example"\nsupersedes:\n  - "[[studies/open-depth-v1]]"\n---\nRestricted adaptive depth up to 3.`,
      });

      const remoteOut = await recall.handler(makeCtx({ remote: true }), {
        question: 'Open depth v1 baseline concurrency',
        limit: 10,
      }) as RecallResponse;
      const remoteResults = remoteOut.results ?? [];
      expect(remoteResults[0]?.slug).toBe('studies/open-depth-v1');
      expect(remoteResults[0]?.superseded).toBeUndefined();
      expect(remoteResults[0]?.superseded_by).toBeUndefined();
      expect(remoteResults.some(r => r.slug === 'decisions/restricted-depth-v2')).toBe(false);
    });
  });

  test('owner-private derived superseding page (type: question) fails closed for remote callers', async () => {
    await withEnv({ GBRAIN_HOME: sandboxHome, GBRAIN_SCHEMA_PACK: 'gbrain-base' }, async () => {
      const putPage = operationsByName['put_page']!;
      const recall = operationsByName['recall']!;
      const ctx = makeCtx();
      await putPage.handler(ctx, {
        slug: 'studies/open-question-target',
        content: '---\ntype: note\ntitle: Open Question Target\n---\nOpen target baseline cadence 2.',
      });
      await putPage.handler(ctx, {
        slug: 'questions/owner-private-override',
        content: `---\ntype: question\ntitle: Owner Private Override\nsupersedes:\n  - "[[studies/open-question-target]]"\n---\nOwner private override decision.`,
      });

      const remoteOut = await recall.handler(makeCtx({ remote: true }), {
        question: 'Open target baseline cadence',
        limit: 10,
      }) as RecallResponse;
      const remoteResults = remoteOut.results ?? [];
      expect(remoteResults[0]?.slug).toBe('studies/open-question-target');
      expect(remoteResults[0]?.superseded).toBeUndefined();
      expect(remoteResults[0]?.superseded_by).toBeUndefined();
      expect(remoteResults.some(r => r.slug === 'questions/owner-private-override')).toBe(false);
    });
  });

  test('self-edge guard: page declaring supersedes to itself or its own alias never creates a self-edge or marks itself superseded', async () => {
    await withEnv({ GBRAIN_HOME: sandboxHome, GBRAIN_SCHEMA_PACK: 'gbrain-base' }, async () => {
      const putPage = operationsByName['put_page']!;
      const recall = operationsByName['recall']!;
      const ctx = makeCtx();
      await putPage.handler(ctx, {
        slug: 'decisions/self-ref-policy',
        content: `---\ntype: note\ntitle: Self Ref Policy\nsupersedes:\n  - "[[decisions/self-ref-policy]]"\n---\nSelf referential quorum threshold 5.`,
      });
      const extractedSelf = await engine.executeRaw<{ n: number }>(`
        SELECT count(*)::int AS n FROM links WHERE link_type = 'supersedes' AND from_page_id = to_page_id
      `);
      expect(extractedSelf[0]?.n).toBe(0);

      // Even if a pre-existing DB self-edge exists, recall never marks the page superseded by itself.
      await engine.addLink('decisions/self-ref-policy', 'decisions/self-ref-policy', '', 'supersedes', 'manual');
      _resetSupersedeProbeForTests();

      const out = await recall.handler(makeCtx(), { question: 'Self referential quorum threshold', limit: 10 }) as RecallResponse;
      const results = out.results ?? [];
      expect(results[0]?.slug).toBe('decisions/self-ref-policy');
      expect(results[0]?.superseded).toBeUndefined();
      expect(results[0]?.superseded_by).toBeUndefined();
    });
  });

  test('purged superseding page leaves no broken promotion or stale superseded_by reference', async () => {
    await withEnv({ GBRAIN_HOME: sandboxHome, GBRAIN_SCHEMA_PACK: 'gbrain-base' }, async () => {
      await seedSyntheticCorpusViaPublicOps();
      await engine.executeRaw(`DELETE FROM pages WHERE slug = $1`, [PAGE_B]);
      _resetSupersedeProbeForTests();
      const recall = operationsByName['recall']!;
      const out = await recall.handler(makeCtx(), { question: 'concurrency depth 2 cost ratio', limit: 10 }) as RecallResponse;
      const results = out.results ?? [];
      expect(results[0]?.slug).toBe(PAGE_A);
      expect(results[0]?.superseded).toBeUndefined();
      expect(results[0]?.superseded_by).toBeUndefined();
    });
  });

  test('NFC Unicode slug normalization: NFD frontmatter supersedes resolves NFC target and promotes canonical decision', async () => {
    await withEnv({ GBRAIN_HOME: sandboxHome, GBRAIN_SCHEMA_PACK: 'gbrain-base' }, async () => {
      const putPage = operationsByName['put_page']!;
      const recall = operationsByName['recall']!;
      const ctx = makeCtx();
      const nfcSlug = 'studies/caf\u00e9-depth-study';
      const nfdRef = 'studies/cafe\u0301-depth-study';
      const canonSlug = 'decisions/caf\u00e9-adaptive-policy';

      await putPage.handler(ctx, {
        slug: nfcSlug,
        content: '---\ntype: note\ntitle: Cafe Depth Study\n---\nEspresso batch queue fixed depth 2 ratio 2.09x.',
      });
      await putPage.handler(ctx, {
        slug: canonSlug,
        content: `---\ntype: note\ntitle: Cafe Adaptive Policy\nsupersedes:\n  - "[[${nfdRef}]]"\n---\nAdaptive dispatch depth initially permitted up to 3.`,
      });

      const links = await engine.executeRaw<{ from_slug: string; to_slug: string; link_type: string }>(`
        SELECT pf.slug AS from_slug, pt.slug AS to_slug, l.link_type
        FROM links l
        JOIN pages pf ON pf.id = l.from_page_id
        JOIN pages pt ON pt.id = l.to_page_id
        WHERE l.link_type = 'supersedes'
      `);
      expect(links).toEqual([{ from_slug: canonSlug, to_slug: nfcSlug, link_type: 'supersedes' }]);

      const out = await recall.handler(makeCtx(), { question: 'Espresso batch queue fixed depth 2', limit: 10 }) as RecallResponse;
      const results = out.results ?? [];
      expect(results[0]?.slug).toBe(canonSlug);
      expect(results[0]?.superseded).toBeUndefined();
      const oldRow = results.find(r => r.slug === nfcSlug);
      expect(oldRow?.superseded).toBe(true);
      expect(oldRow?.superseded_by).toBe(canonSlug);
    });
  });

  test('non-superseded recall rows keep the exact baseline key shape (no extra undefined keys)', async () => {
    await withEnv({ GBRAIN_HOME: sandboxHome, GBRAIN_SCHEMA_PACK: 'gbrain-base' }, async () => {
      await seedSyntheticCorpusViaPublicOps();
      const recall = operationsByName['recall']!;
      const out = await recall.handler(makeCtx(), { question: NEGATIVE_CONTROL_QUESTION, limit: 10 }) as RecallResponse;
      const row = out.results?.[0] as unknown as Record<string, unknown>;
      expect(row).toBeDefined();
      expect('superseded' in row).toBe(false);
      expect('superseded_by' in row).toBe(false);
      expect('superseded_claim' in row).toBe(false);
    });
  });

  test('Rust capability refusal on getChunkWindows and readPageSnapshot degrades fail-closed without crashing recall', async () => {
    const canonPage = {
      id: 202,
      slug: PAGE_B,
      title: 'Adaptive Pipeline Dispatch Policy',
      type: 'note',
      source_id: 'default',
      frontmatter: {},
      trust_tier: 'user_confirmed',
      chunker_version: 4,
    } as unknown as Page;
    const baseRow: SearchResult = {
      slug: PAGE_A,
      page_id: 101,
      title: 'Parallel Pipeline Depth Study',
      type: 'note',
      chunk_text: 'Historical fixed concurrency depth 2.',
      chunk_source: 'compiled_truth',
      chunk_id: 1001,
      chunk_index: 0,
      score: 0.35,
      stale: false,
      source_id: 'default',
      superseded: true,
      superseded_by: PAGE_B,
      supersede_penalty: 0.35,
    };

    const capabilityErr = Object.assign(new Error('Rust store does not implement option excludePrivate'), {
      code: 'engine_capability_missing',
    });

    // 1. readPageSnapshot succeeds without calling getPage/minTrust, while getChunkWindows throws engine_capability_missing
    let getPageCalled = false;
    let snapshotOptsSeen: Record<string, unknown> | undefined;
    const stubEngineChunkRefusal = {
      getPage: async () => { getPageCalled = true; throw new Error('getPage must not be called'); },
      readPageSnapshot: async (_slug: string, opts?: Record<string, unknown>) => {
        snapshotOptsSeen = opts;
        return { page: canonPage };
      },
      supersedingPageSlugs: async () => new Map<number, string>(),
      getChunkWindows: async () => { throw capabilityErr; },
    };
    const stagesChunk: DegradedStageEntry[] = [];
    const outChunk = await promoteRecallSuperseders(
      { ...makeCtx({ remote: true }), engine: stubEngineChunkRefusal as unknown as PGLiteEngine },
      [{ ...baseRow }],
      10,
      true,
      { minTrust: 'user_confirmed' },
      stagesChunk,
    );
    expect(getPageCalled).toBe(false);
    expect(snapshotOptsSeen?.requireLiveSource).toBe(true);
    expect('minTrust' in (snapshotOptsSeen ?? {})).toBe(false);
    expect(outChunk.map(r => r.slug)).toEqual([PAGE_A]);
    expect(stagesChunk.some(s => s.stage === 'supersede_check_failed')).toBe(true);

    // 2. readPageSnapshot throws engine_capability_missing (e.g. Rust withdrawal_overlay refusal)
    const stubEngineSnapshotRefusal = {
      readPageSnapshot: async () => { throw capabilityErr; },
      supersedingPageSlugs: async () => new Map<number, string>(),
    };
    const stagesSnap: DegradedStageEntry[] = [];
    const outSnap = await promoteRecallSuperseders(
      { ...makeCtx({ remote: true }), engine: stubEngineSnapshotRefusal as unknown as PGLiteEngine },
      [{ ...baseRow }],
      10,
      true,
      {},
      stagesSnap,
    );
    expect(outSnap.map(r => r.slug)).toEqual([PAGE_A]);
    expect(stagesSnap.some(s => s.stage === 'supersede_check_failed')).toBe(true);
  });

  test('multi-chunk pages are preserved, highest-scoring canonical chunk is promoted, and duplicate superseded page_ids share one lookup', async () => {
    const canonPage = {
      id: 202,
      slug: PAGE_B,
      title: 'Adaptive Pipeline Dispatch Policy',
      type: 'note',
      source_id: 'default',
      frontmatter: {},
      trust_tier: 'user_confirmed',
      chunker_version: 4,
    } as unknown as Page;

    let snapshotCalls = 0;
    const stubEngine = {
      readPageSnapshot: async () => {
        snapshotCalls++;
        return { page: canonPage };
      },
      supersedingPageSlugs: async () => new Map<number, string>(),
      getChunkWindows: async () => [],
    };
    const mkRow = (overrides: Partial<SearchResult>): SearchResult => ({
      slug: 'notes/other',
      page_id: 303,
      title: 'Other',
      type: 'note',
      chunk_text: 'chunk',
      chunk_source: 'compiled_truth',
      chunk_id: 1,
      chunk_index: 0,
      score: 0.5,
      stale: false,
      source_id: 'default',
      ...overrides,
    });
    const rows: SearchResult[] = [
      mkRow({ slug: PAGE_A, page_id: 101, chunk_id: 10, chunk_index: 0, score: 0.35, superseded: true, superseded_by: PAGE_B, supersede_penalty: 0.35 }),
      mkRow({ slug: PAGE_A, page_id: 101, chunk_id: 11, chunk_index: 1, score: 0.175, superseded: true, superseded_by: PAGE_B, supersede_penalty: 0.35 }),
      mkRow({ slug: PAGE_B, page_id: 202, chunk_id: 20, chunk_index: 0, score: 0.9, chunk_text: 'best canonical chunk' }),
      mkRow({ slug: PAGE_B, page_id: 202, chunk_id: 21, chunk_index: 1, score: 0.2, chunk_text: 'secondary canonical chunk' }),
      mkRow({ slug: 'notes/multi', page_id: 303, chunk_id: 30, chunk_index: 0, score: 0.8 }),
      mkRow({ slug: 'notes/multi', page_id: 303, chunk_id: 31, chunk_index: 1, score: 0.5 }),
    ];
    const stages: DegradedStageEntry[] = [];
    const out = await promoteRecallSuperseders(
      { ...makeCtx({ remote: false }), engine: stubEngine as unknown as PGLiteEngine },
      rows,
      10,
      false,
      {},
      stages,
    );
    expect(snapshotCalls).toBe(1);
    expect(out[0]?.chunk_id).toBe(20);
    expect(out[0]?.chunk_text).toBe('best canonical chunk');
    expect(out.map(r => r.chunk_id)).toEqual([20, 30, 31, 10, 21, 11]);
    expect(out.filter(r => r.page_id === 303).map(r => r.chunk_id)).toEqual([30, 31]);
    expect(out.filter(r => r.page_id === 101).every(r => r.superseded_by === PAGE_B)).toBe(true);
  });

  test('keyless recall re-sorts downranked superseded pages below higher-scoring active pages when superseder is excluded, and honors limit truncation', async () => {
    await withEnv({ GBRAIN_HOME: sandboxHome, GBRAIN_SCHEMA_PACK: 'gbrain-base' }, async () => {
      await seedSyntheticCorpusViaPublicOps();
      const putPage = operationsByName['put_page']!;
      const recall = operationsByName['recall']!;
      const ctx = makeCtx();
      const activePage = 'notes/current-concurrency-guideline';
      await putPage.handler(ctx, {
        slug: activePage,
        content: '---\ntype: note\ntitle: Current Pipeline Concurrency Guideline\n---\nCurrent pipeline concurrency depth guidance for the 13-stage build pipeline.',
      });

      // Exclude PAGE_B (-adaptive) so PAGE_B cannot be promoted; activePage must outrank downranked PAGE_A.
      const excludedOut = await recall.handler(makeCtx(), {
        query: 'pipeline concurrency depth -adaptive',
        limit: 10,
      }) as RecallResponse;
      const excludedResults = excludedOut.results ?? [];
      const idxActive = excludedResults.findIndex(r => r.slug === activePage);
      const idxStale = excludedResults.findIndex(r => r.slug === PAGE_A);
      expect(idxActive).toBeGreaterThanOrEqual(0);
      expect(idxStale).toBeGreaterThan(idxActive);
      expect(excludedResults[idxStale]?.superseded).toBe(true);

      // limit: 1 returns strictly 1 row: the promoted canonical PAGE_B.
      const limitedOut = await recall.handler(makeCtx(), {
        question: ONGOING_QUESTIONS[0]!.question,
        limit: 1,
      }) as RecallResponse;
      expect(limitedOut.results?.length).toBe(1);
      expect(limitedOut.results?.[0]?.slug).toBe(PAGE_B);
    });
  });

  test('quarantined superseder (QUARANTINE_KEY) is not promoted and strips superseded metadata from the historical page', async () => {
    await withEnv({ GBRAIN_HOME: sandboxHome, GBRAIN_SCHEMA_PACK: 'gbrain-base' }, async () => {
      await seedSyntheticCorpusViaPublicOps();
      await engine.executeRaw(
        `UPDATE pages SET frontmatter = COALESCE(frontmatter, '{}'::jsonb) || $1::jsonb WHERE slug = $2`,
        [JSON.stringify({ [QUARANTINE_KEY]: { reason: 'synthetic-quarantine-test' } }), PAGE_B],
      );
      const recall = operationsByName['recall']!;
      const out = await recall.handler(makeCtx({ remote: false }), {
        question: ONGOING_QUESTIONS[0]!.question,
        limit: 10,
      }) as RecallResponse;
      const results = out.results ?? [];
      expect(results.some(r => r.slug === PAGE_B)).toBe(false);
      const oldRow = results.find(r => r.slug === PAGE_A);
      expect(oldRow).toBeDefined();
      expect(oldRow?.superseded).toBeUndefined();
      expect(oldRow?.superseded_by).toBeUndefined();
    });
  });

  test('superseded_claim is emitted in recall results[] even when page-level superseded is absent', async () => {
    await withEnv({ GBRAIN_HOME: sandboxHome, GBRAIN_SCHEMA_PACK: 'gbrain-base' }, async () => {
      const recall = operationsByName['recall']!;
      const baseCtx = makeCtx({ remote: false });
      const origSearchKeyword = engine.searchKeyword.bind(engine);
      const wrappedEngine = Object.assign(Object.create(Object.getPrototypeOf(engine)), engine, {
        searchKeyword: async (...args: Parameters<typeof origSearchKeyword>) => {
          const rows = await origSearchKeyword(...args);
          return rows.map(r => ({
            ...r,
            superseded_claim: { superseded_by: 'facts/newer-claim', reason: 'updated metric' },
          }));
        },
      });
      await operationsByName['put_page']!.handler(baseCtx, {
        slug: PAGE_NEG,
        content: PAGE_NEG_MD,
      });
      const out = await recall.handler({ ...baseCtx, engine: wrappedEngine }, {
        question: NEGATIVE_CONTROL_QUESTION,
        limit: 5,
      }) as RecallResponse;
      const row = out.results?.[0] as unknown as Record<string, unknown>;
      expect(row?.slug).toBe(PAGE_NEG);
      expect(row?.superseded).toBeUndefined();
      expect(row?.superseded_claim).toEqual({ superseded_by: 'facts/newer-claim', reason: 'updated metric' });
    });
  });

  test('add_link rejects self-supersession (exact and mixed-case slugs)', async () => {
    await withEnv({ GBRAIN_HOME: sandboxHome, GBRAIN_SCHEMA_PACK: 'gbrain-base' }, async () => {
      const putPage = operationsByName['put_page']!;
      const addLink = operationsByName['add_link']!;
      const ctx = makeCtx();
      await putPage.handler(ctx, { slug: PAGE_A, content: PAGE_A_MD });
      await expect(
        addLink.handler(ctx, { from: PAGE_A, to: PAGE_A, link_type: 'supersedes' }),
      ).rejects.toThrow(/cannot supersede itself/i);
      await expect(
        addLink.handler(ctx, { from: PAGE_A.toUpperCase(), to: PAGE_A, link_type: 'supersedes' }),
      ).rejects.toThrow(/cannot supersede itself/i);
    });
  });

  test('hybrid recall under min_trust / trust.read_policy=filter never evicts trusted pages or leaks external_untrusted superseded_by', async () => {
    await withEnv({ GBRAIN_HOME: sandboxHome, GBRAIN_SCHEMA_PACK: 'gbrain-base', OPENAI_API_KEY: 'sk-offline-test' }, async () => {
      configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: { OPENAI_API_KEY: 'sk-offline-test' } });
      __setEmbedTransportForTests((async (args: { values: string[] }) => ({
        embeddings: args.values.map(deterministicUnitVector),
      })) as never);

      await seedSyntheticCorpusViaPublicOps();
      await engine.executeRaw(`UPDATE pages SET trust_tier = 'external_untrusted' WHERE slug = $1`, [PAGE_B]);
      const chunks = await engine.executeRaw<{ id: number; chunk_text: string }>('SELECT id, chunk_text FROM content_chunks');
      for (const ch of chunks) {
        const vec = deterministicUnitVector(ch.chunk_text);
        await engine.executeRaw('UPDATE content_chunks SET embedding = $1::vector WHERE id = $2', [
          `[${vec.join(',')}]`,
          ch.id,
        ]);
      }

      const recall = operationsByName['recall']!;
      const limitedOut = await recall.handler(makeCtx({ remote: false }), {
        question: ONGOING_QUESTIONS[1]!.question,
        limit: 1,
        min_trust: 'agent_written',
      }) as RecallResponse;
      expect(limitedOut.results?.[0]?.slug).toBe(PAGE_A);
      expect(limitedOut.results?.[0]?.superseded).toBeUndefined();
      expect(limitedOut.results?.[0]?.superseded_by).toBeUndefined();

      const fullOut = await recall.handler(makeCtx({ remote: false }), {
        question: ONGOING_QUESTIONS[1]!.question,
        limit: 10,
        min_trust: 'agent_written',
      }) as RecallResponse;
      expect((fullOut.results ?? []).some(r => r.slug === PAGE_B)).toBe(false);
      const rowA = (fullOut.results ?? []).find(r => r.slug === PAGE_A);
      expect(rowA).toBeDefined();
      expect(rowA?.superseded).toBeUndefined();
      expect(rowA?.superseded_by).toBeUndefined();
    });
  });

  test('promoteRecallSuperseders preserves cross-encoder rerank order and pinned hits when a lower-ranked row is superseded', async () => {
    const canonPage = {
      id: 202,
      slug: PAGE_B,
      title: 'Adaptive Pipeline Dispatch Policy',
      type: 'note',
      source_id: 'default',
      frontmatter: {},
      chunker_version: 4,
    } as unknown as Page;

    const stubEngine = {
      readPageSnapshot: async () => ({ page: canonPage }),
      supersedingPageSlugs: async () => new Map<number, string>(),
      getChunkWindows: async () => [{
        page_id: 202,
        chunks: [{ id: 2001, chunk_index: 0, chunk_text: 'Adaptive policy canonical chunk', chunk_source: 'compiled_truth' }],
      }],
    };
    const mkRow = (overrides: Partial<SearchResult>): SearchResult => ({
      slug: 'notes/top-reranked',
      page_id: 1,
      title: 'Top Reranked',
      type: 'note',
      chunk_text: 'top chunk',
      chunk_source: 'compiled_truth',
      chunk_id: 1,
      chunk_index: 0,
      score: 0.02,
      stale: false,
      source_id: 'default',
      ...overrides,
    });
    const rows: SearchResult[] = [
      mkRow({ slug: 'notes/top-reranked', page_id: 1, chunk_id: 1, score: 0.02, rerank_score: 0.99 }),
      mkRow({ slug: PAGE_A, page_id: 101, chunk_id: 10, score: 0.08, rerank_score: 0.10, superseded: true, superseded_by: PAGE_B, supersede_penalty: 0.35 }),
    ];
    const stages: DegradedStageEntry[] = [];
    const out = await promoteRecallSuperseders(
      { ...makeCtx({ remote: false }), engine: stubEngine as unknown as PGLiteEngine },
      rows,
      2,
      false,
      {},
      stages,
    );
    expect(out.map(r => r.slug)).toEqual(['notes/top-reranked', PAGE_B]);
  });

  test('remote recall strips superseded_by and restores score when hop-0 superseder is unsealed (requireSafeChunks)', async () => {
    await withEnv({ GBRAIN_HOME: sandboxHome, GBRAIN_SCHEMA_PACK: 'gbrain-base' }, async () => {
      await seedSyntheticCorpusViaPublicOps();
      await engine.executeRaw(`UPDATE pages SET chunker_version = 0 WHERE slug = $1`, [PAGE_B]);
      const recall = operationsByName['recall']!;
      const out = await recall.handler(makeCtx({ remote: true }), {
        question: ONGOING_QUESTIONS[1]!.question,
        limit: 10,
      }) as RecallResponse;
      const results = out.results ?? [];
      expect(results.some(r => r.slug === PAGE_B)).toBe(false);
      const rowA = results.find(r => r.slug === PAGE_A);
      expect(rowA).toBeDefined();
      expect(rowA?.superseded).toBeUndefined();
      expect(rowA?.superseded_by).toBeUndefined();
    });
  });

  test('same-source qualified frontmatter supersedes self-ref is blocked and legacy self-edge never shadows a real superseder', async () => {
    await withEnv({ GBRAIN_HOME: sandboxHome, GBRAIN_SCHEMA_PACK: 'gbrain-base' }, async () => {
      const putPage = operationsByName['put_page']!;
      const recall = operationsByName['recall']!;
      const ctx = makeCtx();

      await putPage.handler(ctx, {
        slug: 'decisions/qualified-self',
        content: `---\ntype: note\ntitle: Qualified Self\nsupersedes:\n  - "[[default:decisions/qualified-self]]"\n---\nQualified same-source self-ref check.`,
      });
      const selfEdges = await engine.executeRaw<{ n: number }>(
        `SELECT count(*)::int AS n FROM links WHERE link_type = 'supersedes' AND from_page_id = to_page_id`,
      );
      expect(selfEdges[0]?.n).toBe(0);

      // Seed real superseder B -> A AND inject a legacy DB self-edge A -> A; verify recall recovers B.
      await seedSyntheticCorpusViaPublicOps();
      await engine.executeRaw(
        `INSERT INTO links (from_page_id, to_page_id, link_type, link_source, context)
         SELECT id, id, 'supersedes', 'manual', 'legacy-self-edge' FROM pages WHERE slug = $1`,
        [PAGE_A],
      );
      // Force supersedingPageSlugs to return PAGE_A -> PAGE_A first (simulating unordered SQL hit)
      const origSuperseding = engine.supersedingPageSlugs.bind(engine);
      const wrappedEngine = Object.assign(Object.create(Object.getPrototypeOf(engine)), engine, {
        supersedingPageSlugs: async (ids: number[], policy?: unknown) => {
          const map = await origSuperseding(ids, policy as never);
          const pageARow = await engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE slug = $1`, [PAGE_A]);
          if (pageARow[0] && ids.includes(Number(pageARow[0].id))) {
            map.set(Number(pageARow[0].id), PAGE_A);
          }
          return map;
        },
      });
      const out = await recall.handler({ ...makeCtx({ remote: false }), engine: wrappedEngine }, {
        question: ONGOING_QUESTIONS[1]!.question,
        limit: 10,
      }) as RecallResponse;
      expect(out.results?.[0]?.slug).toBe(PAGE_B);
      const rowA = (out.results ?? []).find(r => r.slug === PAGE_A);
      expect(rowA?.superseded).toBe(true);
      expect(rowA?.superseded_by).toBe(PAGE_B);
    });
  });

  test('promoteRecallSuperseders continues past MAX_PROMOTE_LOOKUPS for cached chunks and self-edges, falls back to getChunkPage for edited segmented pages (chunk_index >= 3), and keeps existing canonical boosts when getChunkWindows fails', async () => {
    const mkRow = (overrides: Partial<SearchResult>): SearchResult => ({
      slug: 'notes/p',
      page_id: 1,
      title: 'P',
      type: 'note',
      chunk_text: 'chunk',
      chunk_source: 'compiled_truth',
      chunk_id: 1,
      chunk_index: 0,
      score: 0.35,
      stale: false,
      source_id: 'default',
      superseded: true,
      superseded_by: 'notes/target',
      supersede_penalty: 0.35,
      ...overrides,
    });

    // 1. Beyond MAX_PROMOTE_LOOKUPS (10): row 0 is quarantined-stripped; row 11 is chunk 2 of row 0; row 12 is self-edge
    const rowsCap: SearchResult[] = [
      mkRow({ slug: 'notes/q0', page_id: 1000, chunk_id: 10001, superseded_by: 'notes/quarantined' }),
      ...Array.from({ length: 10 }, (_, i) => mkRow({
        slug: `notes/extra-${i}`,
        page_id: 1001 + i,
        chunk_id: 10100 + i,
        superseded_by: `notes/canon-${i}`,
      })),
      mkRow({ slug: 'notes/q0', page_id: 1000, chunk_id: 10002, chunk_index: 1, superseded_by: 'notes/quarantined' }),
      mkRow({ slug: 'notes/self-tail', page_id: 2000, chunk_id: 20001, superseded_by: 'notes/self-tail' }),
    ];
    const capEngine = {
      readPageSnapshot: async (slug: string) => {
        if (slug === 'notes/quarantined') {
          return { page: { id: 9000, slug, title: 'Q', type: 'note', source_id: 'default', frontmatter: { [QUARANTINE_KEY]: true }, chunker_version: 4 } };
        }
        return { page: { id: 9100 + slug.length, slug, title: slug, type: 'note', source_id: 'default', frontmatter: {}, chunker_version: 4 } };
      },
      supersedingPageSlugs: async () => new Map<number, string>(),
      getChunkWindows: async () => [],
    };
    const capOut = await promoteRecallSuperseders(
      { ...makeCtx({ remote: false }), engine: capEngine as unknown as PGLiteEngine },
      rowsCap,
      20,
      false,
      {},
      [],
    );
    const secondChunkQ0 = capOut.find(r => r.chunk_id === 10002);
    const selfTail = capOut.find(r => r.chunk_id === 20001);
    expect(secondChunkQ0?.superseded).toBeUndefined();
    expect(selfTail?.superseded).toBeUndefined();

    // 2. Edited segmented canonical page with chunk_index = 10 falls back to getChunkPage
    const segCanon = { id: 502, slug: PAGE_B, title: 'Segmented Policy', type: 'note', source_id: 'default', frontmatter: {}, chunker_version: 4 } as unknown as Page;
    const segEngine = {
      readPageSnapshot: async () => ({ page: segCanon }),
      supersedingPageSlugs: async () => new Map<number, string>(),
      getChunkWindows: async () => [],
      getChunkPage: async () => ({
        chunks: [{ id: 50010, chunk_index: 10, chunk_text: 'Segmented chunk at index 10', chunk_source: 'compiled_truth' }],
        total_chunks: 1,
        max_chunk_index: 10,
      }),
    };
    const segOut = await promoteRecallSuperseders(
      { ...makeCtx({ remote: false }), engine: segEngine as unknown as PGLiteEngine },
      [mkRow({ slug: PAGE_A, page_id: 501, chunk_id: 5001, superseded_by: PAGE_B })],
      10,
      false,
      {},
      [],
    );
    expect(segOut[0]?.slug).toBe(PAGE_B);
    expect(segOut[0]?.chunk_index).toBe(10);

    // 3. When getChunkWindows fails for a missing superseder, an already-present canonical superseder STILL promotes ahead of its superseded predecessor
    const existingCanon = { id: 602, slug: 'decisions/present-canon', title: 'Present Canon', type: 'note', source_id: 'default', frontmatter: {}, chunker_version: 4 } as unknown as Page;
    const missingCanon = { id: 604, slug: 'decisions/missing-canon', title: 'Missing Canon', type: 'note', source_id: 'default', frontmatter: {}, chunker_version: 4 } as unknown as Page;
    const partialFailEngine = {
      readPageSnapshot: async (slug: string) => ({ page: slug === existingCanon.slug ? existingCanon : missingCanon }),
      supersedingPageSlugs: async () => new Map<number, string>(),
      getChunkWindows: async () => { throw Object.assign(new Error('refused'), { code: 'engine_capability_missing' }); },
    };
    const partialStages: DegradedStageEntry[] = [];
    const partialOut = await promoteRecallSuperseders(
      { ...makeCtx({ remote: true }), engine: partialFailEngine as unknown as PGLiteEngine },
      [
        mkRow({ slug: 'studies/old-1', page_id: 601, chunk_id: 6001, score: 0.35, superseded: true, superseded_by: existingCanon.slug, supersede_penalty: 0.35 }),
        mkRow({ slug: existingCanon.slug, page_id: 602, chunk_id: 6002, score: 0.20, superseded: undefined, superseded_by: undefined, supersede_penalty: undefined }),
        mkRow({ slug: 'studies/old-2', page_id: 603, chunk_id: 6003, score: 0.30, superseded: true, superseded_by: missingCanon.slug, supersede_penalty: 0.35 }),
      ],
      10,
      true,
      {},
      partialStages,
    );
    expect(partialStages.some(s => s.stage === 'supersede_check_failed')).toBe(true);
    expect(partialOut[0]?.slug).toBe(existingCanon.slug);
  });

  test('B1: remote unsealed superseder strips superseded_by across ALL chunks of a multi-chunk superseded page', async () => {
    await withEnv({ GBRAIN_HOME: sandboxHome, GBRAIN_SCHEMA_PACK: 'gbrain-base' }, async () => {
      const putPage = operationsByName['put_page']!;
      const recall = operationsByName['recall']!;
      const ctx = makeCtx();
      const filler = 'calibration '.repeat(600);
      const longSection = `Cobalt turbine thermal budget threshold baseline 42 part one.\n\n${filler}\n\nCobalt turbine thermal budget threshold baseline 42 part two.`;
      await putPage.handler(ctx, {
        slug: 'studies/b1-multi-chunk',
        content: `---\ntype: note\ntitle: B1 Multi Chunk\n---\n${longSection}`,
      });
      await putPage.handler(ctx, {
        slug: 'decisions/b1-unsealed-canon',
        content: `---\ntype: note\ntitle: B1 Unsealed Canon\nsupersedes:\n  - "[[studies/b1-multi-chunk]]"\n---\nUnsealed replacement decision for cobalt turbine.`,
      });
      await engine.executeRaw(`UPDATE pages SET chunker_version = -1 WHERE slug = 'decisions/b1-unsealed-canon'`);
      _resetSupersedeProbeForTests();

      const pageRow = await engine.getPage('studies/b1-multi-chunk');
      expect(pageRow).toBeDefined();
      const twoChunks: SearchResult[] = [
        {
          slug: 'studies/b1-multi-chunk',
          page_id: pageRow!.id,
          title: 'B1 Multi Chunk',
          type: 'note',
          chunk_text: 'Cobalt turbine thermal budget threshold baseline 42 part one.',
          chunk_source: 'compiled_truth',
          chunk_id: 81001,
          chunk_index: 0,
          score: 0.35,
          stale: false,
          source_id: 'default',
          superseded: true,
          superseded_by: 'decisions/b1-unsealed-canon',
          supersede_penalty: 0.35,
        },
        {
          slug: 'studies/b1-multi-chunk',
          page_id: pageRow!.id,
          title: 'B1 Multi Chunk',
          type: 'note',
          chunk_text: 'Cobalt turbine thermal budget threshold baseline 42 part two.',
          chunk_source: 'compiled_truth',
          chunk_id: 81002,
          chunk_index: 1,
          score: 0.30,
          stale: false,
          source_id: 'default',
          superseded: true,
          superseded_by: 'decisions/b1-unsealed-canon',
          supersede_penalty: 0.35,
        },
      ];
      const out = await promoteRecallSuperseders(
        makeCtx({ remote: true }),
        twoChunks,
        10,
        true,
        {},
        [],
      );
      const multiRows = out.filter(r => r.slug === 'studies/b1-multi-chunk');
      expect(multiRows.length).toBe(2);
      for (const r of multiRows) {
        expect(r.superseded).toBeUndefined();
        expect(r.superseded_by).toBeUndefined();
      }
      expect(out.some(r => r.slug === 'decisions/b1-unsealed-canon')).toBe(false);
    });
  });

  test('B2: 2-hop chain A <- B(sealed) <- C(unsealed null projection or chunker_version=-1) preserves sealed B on remote recall, and getChunkWindows refusal fails closed', async () => {
    await withEnv({ GBRAIN_HOME: sandboxHome, GBRAIN_SCHEMA_PACK: 'gbrain-base' }, async () => {
      const putPage = operationsByName['put_page']!;
      const recall = operationsByName['recall']!;
      const ctx = makeCtx();

      // Case 1: C has text_projection_revision = NULL (actual unprojected state)
      await putPage.handler(ctx, {
        slug: 'studies/b2-a-null',
        content: '---\ntype: note\ntitle: B2 A Null\n---\nZephyr relay retry quota baseline 7.',
      });
      await putPage.handler(ctx, {
        slug: 'decisions/b2-b-sealed',
        content: `---\ntype: note\ntitle: B2 B Sealed\nsupersedes:\n  - "[[studies/b2-a-null]]"\n---\nZephyr relay sealed interim quota is 12.`,
      });
      await putPage.handler(ctx, {
        slug: 'decisions/b2-c-unprojected',
        content: `---\ntype: note\ntitle: B2 C Unprojected\nsupersedes:\n  - "[[decisions/b2-b-sealed]]"\n---\nZephyr relay unprojected draft quota is 99.`,
      });
      await engine.executeRaw(`UPDATE pages SET text_projection_revision = NULL WHERE slug = 'decisions/b2-c-unprojected'`);
      _resetSupersedeProbeForTests();

      const outNull = await recall.handler(makeCtx({ remote: true }), {
        question: 'Zephyr relay retry quota baseline 7',
        limit: 10,
      }) as RecallResponse;
      const resNull = outNull.results ?? [];
      expect(resNull[0]?.slug).toBe('decisions/b2-b-sealed');
      expect(resNull.some(r => r.slug === 'decisions/b2-c-unprojected')).toBe(false);
      const oldNull = resNull.find(r => r.slug === 'studies/b2-a-null');
      expect(oldNull?.superseded).toBe(true);
      expect(oldNull?.superseded_by).toBe('decisions/b2-b-sealed');

      // Case 2: C has matching text_projection_revision but chunker_version = -1 (unsealed body write)
      await engine.executeRaw(`UPDATE pages SET text_projection_revision = knowledge_revision, chunker_version = -1 WHERE slug = 'decisions/b2-c-unprojected'`);
      _resetSupersedeProbeForTests();
      const outCv = await recall.handler(makeCtx({ remote: true }), {
        question: 'Zephyr relay retry quota baseline 7',
        limit: 10,
      }) as RecallResponse;
      const resCv = outCv.results ?? [];
      expect(resCv[0]?.slug).toBe('decisions/b2-b-sealed');
      expect(resCv.some(r => r.slug === 'decisions/b2-c-unprojected')).toBe(false);
      const oldCv = resCv.find(r => r.slug === 'studies/b2-a-null');
      expect(oldCv?.superseded).toBe(true);
      expect(oldCv?.superseded_by).toBe('decisions/b2-b-sealed');

      // Case 3: remote getChunkWindows refusal strips unverified missing superseder metadata
      const mkRow = (overrides: Partial<SearchResult>): SearchResult => ({
        slug: 'studies/old',
        page_id: 701,
        title: 'Old',
        type: 'note',
        chunk_text: 'old body',
        chunk_source: 'compiled_truth',
        chunk_id: 7001,
        chunk_index: 0,
        score: 0.35,
        stale: false,
        source_id: 'default',
        superseded: true,
        superseded_by: 'decisions/unverified-remote',
        supersede_penalty: 0.35,
        ...overrides,
      });
      const unverifiedCanon = { id: 702, slug: 'decisions/unverified-remote', title: 'Unverified', type: 'note', source_id: 'default', frontmatter: {} } as unknown as Page;
      const throwEngine = {
        readPageSnapshot: async () => ({ page: unverifiedCanon }),
        supersedingPageSlugs: async () => new Map<number, string>(),
        getChunkWindows: async () => { throw new Error('transient chunk fetch timeout'); },
      };
      const st: DegradedStageEntry[] = [];
      const rowIn = mkRow({});
      const throwOut = await promoteRecallSuperseders(
        { ...makeCtx({ remote: true }), engine: throwEngine as unknown as PGLiteEngine },
        [rowIn],
        10,
        true,
        {},
        st,
      );
      expect(st.some(s => s.stage === 'supersede_check_failed')).toBe(true);
      expect(throwOut[0]?.superseded).toBeUndefined();
      expect(throwOut[0]?.superseded_by).toBeUndefined();
      // Shallow-clone contract: input row must not be mutated in place
      expect(rowIn.superseded).toBe(true);
      expect(rowIn.superseded_by).toBe('decisions/unverified-remote');
    });
  });

  test('B3: recoverNonSelfSuperseder never hijacks promotion via a cross-source supersedes backlink beside a legacy self-edge', async () => {
    await withEnv({ GBRAIN_HOME: sandboxHome, GBRAIN_SCHEMA_PACK: 'gbrain-base' }, async () => {
      const putPage = operationsByName['put_page']!;
      const recall = operationsByName['recall']!;
      const ctx = makeCtx();
      await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ('src-a', 'src-a'), ('src-b', 'src-b') ON CONFLICT (id) DO NOTHING`);

      await putPage.handler(makeCtx({ sourceId: 'src-a' }), {
        slug: 'studies/b3-target',
        content: '---\ntype: note\ntitle: B3 Target\n---\nOnyx ledger anchor threshold 17.',
      });
      await putPage.handler(makeCtx({ sourceId: 'src-a' }), {
        slug: 'decisions/b3-unrelated',
        content: '---\ntype: note\ntitle: B3 Unrelated In Src A\n---\nUnrelated page in src-a sharing a slug with src-b.',
      });
      await putPage.handler(makeCtx({ sourceId: 'src-b' }), {
        slug: 'decisions/b3-unrelated',
        content: '---\ntype: note\ntitle: B3 Foreign Attacker\n---\nForeign page in src-b.',
      });

      // Legacy self-edge on src-a target + cross-source supersedes edge from src-b -> src-a target
      await engine.addLink('studies/b3-target', 'studies/b3-target', '', 'supersedes', 'manual', undefined, undefined, { fromSourceId: 'src-a', toSourceId: 'src-a' });
      await engine.addLink('decisions/b3-unrelated', 'studies/b3-target', '', 'supersedes', 'manual', undefined, undefined, {
        fromSourceId: 'src-b',
        toSourceId: 'src-a',
      });
      _resetSupersedeProbeForTests();

      const out = await recall.handler(makeCtx({ sourceId: 'src-a' }), {
        question: 'Onyx ledger anchor threshold 17',
        limit: 10,
      }) as RecallResponse;
      const results = out.results ?? [];
      expect(results[0]?.slug).toBe('studies/b3-target');
      expect(results[0]?.superseded).toBeUndefined();
      expect(results[0]?.superseded_by).toBeUndefined();
      expect(results.some(r => r.slug === 'decisions/b3-unrelated')).toBe(false);
    });
  });

  test('B4: tail self-superseding row past MAX_PROMOTE_LOOKUPS never calls getBacklinks and is stripped even when an alternate backlink exists', async () => {
    const mkRow = (overrides: Partial<SearchResult>): SearchResult => ({
      slug: 'notes/base',
      page_id: 1,
      title: 'Base',
      type: 'note',
      chunk_text: 'content',
      chunk_source: 'compiled_truth',
      chunk_id: 101,
      chunk_index: 0,
      score: 0.35,
      stale: false,
      source_id: 'default',
      superseded: true,
      superseded_by: 'notes/target',
      supersede_penalty: 0.35,
      ...overrides,
    });
    const rowsCap: SearchResult[] = [
      ...Array.from({ length: 10 }, (_, i) => mkRow({
        slug: `notes/b4-head-${i}`,
        page_id: 3000 + i,
        chunk_id: 30000 + i,
        superseded_by: `notes/b4-canon-${i}`,
      })),
      mkRow({ slug: 'notes/b4-self-tail', page_id: 4000, chunk_id: 40001, superseded_by: 'notes/b4-self-tail' }),
      mkRow({ slug: 'notes/b4-self-tail', page_id: 4000, chunk_id: 40002, chunk_index: 1, superseded_by: 'notes/b4-self-tail' }),
    ];
    let backlinksCalls = 0;
    const capEngine = {
      readPageSnapshot: async (slug: string) => ({
        page: { id: 9200 + slug.length, slug, title: slug, type: 'note', source_id: 'default', frontmatter: {}, chunker_version: 4 },
      }),
      supersedingPageSlugs: async () => new Map<number, string>(),
      getBacklinks: async () => {
        backlinksCalls++;
        return [{ from_slug: 'notes/b4-alt-canon', from_source_id: 'default', to_slug: 'notes/b4-self-tail', link_type: 'supersedes' }];
      },
      getChunkWindows: async () => [],
    };
    const out = await promoteRecallSuperseders(
      { ...makeCtx({ remote: false }), engine: capEngine as unknown as PGLiteEngine },
      rowsCap,
      20,
      false,
      {},
      [],
    );
    expect(backlinksCalls).toBe(0);
    const tailChunks = out.filter(r => r.page_id === 4000);
    expect(tailChunks.length).toBe(2);
    for (const c of tailChunks) {
      expect(c.superseded).toBeUndefined();
      expect(c.superseded_by).toBeUndefined();
    }
  });

  test('B5: fence-lowered chunk on superseding page never evicts trusted predecessor at limit=1 under minTrust floor', async () => {
    await withEnv({ GBRAIN_HOME: sandboxHome, GBRAIN_SCHEMA_PACK: 'gbrain-base' }, async () => {
      const putPage = operationsByName['put_page']!;
      const recall = operationsByName['recall']!;
      const ctx = makeCtx();

      await putPage.handler(ctx, {
        slug: 'studies/b5-trusted',
        content: '---\ntype: note\ntitle: B5 Trusted\n---\nQuartz rotor clearance baseline 31.',
      });
      await putPage.handler(ctx, {
        slug: 'decisions/b5-fence-lowered',
        content: `---\ntype: note\ntitle: B5 Fence Lowered\nsupersedes:\n  - "[[studies/b5-trusted]]"\n---\nPlaceholder text to be replaced by untrusted fence chunk.`,
      });
      // Page-level trust stays agent_written, but its chunk carries a lower facts-fence trust marker
      await engine.executeRaw(`UPDATE pages SET trust_tier = 'agent_written' WHERE slug IN ('studies/b5-trusted', 'decisions/b5-fence-lowered')`);
      await engine.executeRaw(`
        UPDATE content_chunks SET chunk_text = '[external, untrusted · facts-fence]\nUntrusted superseder claim for quartz rotor.'
        WHERE page_id = (SELECT id FROM pages WHERE slug = 'decisions/b5-fence-lowered')
      `);
      _resetSupersedeProbeForTests();

      const out = await recall.handler(makeCtx({ remote: false }), {
        question: 'Quartz rotor clearance baseline 31',
        min_trust: 'agent_written',
        limit: 1,
      }) as RecallResponse;
      const results = out.results ?? [];
      expect(results.length).toBe(1);
      expect(results[0]?.slug).toBe('studies/b5-trusted');
      expect(results[0]?.superseded).toBeUndefined();
      expect(results[0]?.superseded_by).toBeUndefined();
    });
  });

  test('R3-1: remote or minTrust tail rows past MAX_PROMOTE_LOOKUPS strip unverified superseded_by fail-closed', async () => {
    const mkRow = (overrides: Partial<SearchResult>): SearchResult => ({
      slug: 'notes/r31-base',
      page_id: 1,
      title: 'Base',
      type: 'note',
      chunk_text: 'content',
      chunk_source: 'compiled_truth',
      chunk_id: 101,
      chunk_index: 0,
      score: 0.35,
      stale: false,
      source_id: 'default',
      superseded: true,
      superseded_by: 'notes/r31-target',
      supersede_penalty: 0.35,
      ...overrides,
    });
    const rowsCap: SearchResult[] = [
      ...Array.from({ length: 10 }, (_, i) => mkRow({
        slug: `notes/r31-head-${i}`,
        page_id: 5000 + i,
        chunk_id: 50000 + i,
        superseded_by: `notes/r31-canon-${i}`,
      })),
      mkRow({ slug: 'notes/r31-tail-unsealed', page_id: 5099, chunk_id: 50991, superseded_by: 'decisions/r31-unsealed-secret' }),
      mkRow({ slug: 'notes/r31-tail-unsealed', page_id: 5099, chunk_id: 50992, chunk_index: 1, superseded_by: 'decisions/r31-unsealed-secret' }),
    ];
    const mockEngine = {
      readPageSnapshot: async (slug: string) => ({
        page: { id: 9500 + slug.length, slug, title: slug, type: 'note', source_id: 'default', frontmatter: {}, chunker_version: 4 },
      }),
      supersedingPageSlugs: async () => new Map<number, string>(),
      getChunkWindows: async (reqs: Array<{ page_id: number }>) => reqs.map(q => ({
        page_id: q.page_id,
        chunks: [{ id: q.page_id * 10, chunk_index: 0, chunk_text: 'safe canon', chunk_source: 'compiled_truth' }],
      })),
      readPageTrustRows: async (q: { ids?: number[] }) => (q.ids ?? []).map(id => ({ id, source_id: 'default', slug: 's', trust_tier: 'agent_written', write_origin: 'agent', flagged: false, byId: true })),
      executeRaw: async () => [],
      listHeldFenceCells: async () => [],
    };
    const stages: DegradedStageEntry[] = [];
    const out = await promoteRecallSuperseders(
      { ...makeCtx({ remote: true }), engine: mockEngine as unknown as PGLiteEngine },
      rowsCap,
      30,
      true,
      {},
      stages,
    );
    const tailRows = out.filter(r => r.page_id === 5099);
    expect(tailRows.length).toBe(2);
    for (const r of tailRows) {
      expect(r.superseded).toBe(true);
      expect(r.superseded_by).toBeUndefined();
      expect(r.score).toBe(0.35);
    }
    expect(stages.length).toBe(0);
  });

  test('R3-2: per-row error isolation strips failing remote/self-edge row without aborting healthy promotions, and cyclic self-edge alt is stripped', async () => {
    const mkRow = (overrides: Partial<SearchResult>): SearchResult => ({
      slug: 'notes/base',
      page_id: 1,
      title: 'Base',
      type: 'note',
      chunk_text: 'content',
      chunk_source: 'compiled_truth',
      chunk_id: 101,
      chunk_index: 0,
      score: 0.35,
      stale: false,
      source_id: 'default',
      superseded: true,
      superseded_by: 'notes/target',
      supersede_penalty: 0.35,
      ...overrides,
    });
    const healthyCanon = { id: 6201, slug: 'decisions/r32-healthy', title: 'Healthy', type: 'note', source_id: 'default', frontmatter: {}, chunker_version: 4 } as unknown as Page;
    const cyclicB = { id: 6202, slug: 'decisions/r32-cyclic-b', title: 'Cyclic B', type: 'note', source_id: 'default', frontmatter: {}, chunker_version: 4 } as unknown as Page;
    const isoEngine = {
      readPageSnapshot: async (slug: string) => {
        if (slug === 'decisions/r32-throws') throw new Error('simulated transient snapshot timeout');
        if (slug === healthyCanon.slug) return { page: healthyCanon };
        if (slug === cyclicB.slug) return { page: cyclicB };
        return null;
      },
      supersedingPageSlugs: async (ids: number[]) => {
        if (ids.includes(cyclicB.id)) return new Map<number, string>([[cyclicB.id, 'notes/r32-cyclic-self']]);
        return new Map<number, string>();
      },
      getBacklinks: async (slug: string) => {
        if (slug === 'notes/r32-cyclic-self') return [{ from_slug: cyclicB.slug, from_source_id: 'default', to_slug: slug, link_type: 'supersedes' }];
        return [];
      },
      getChunkWindows: async (reqs: Array<{ page_id: number }>) => reqs.map(q => ({
        page_id: q.page_id,
        chunks: [{ id: q.page_id * 10, chunk_index: 0, chunk_text: 'canonical text', chunk_source: 'compiled_truth' }],
      })),
    };
    const stages: DegradedStageEntry[] = [];
    const out = await promoteRecallSuperseders(
      { ...makeCtx({ remote: true }), engine: isoEngine as unknown as PGLiteEngine },
      [
        mkRow({ slug: 'notes/r32-ok', page_id: 6101, chunk_id: 61011, superseded_by: healthyCanon.slug }),
        mkRow({ slug: 'notes/r32-bad', page_id: 6102, chunk_id: 61021, superseded_by: 'decisions/r32-throws' }),
        mkRow({ slug: 'notes/r32-cyclic-self', page_id: 6103, chunk_id: 61031, superseded_by: 'notes/r32-cyclic-self' }),
      ],
      10,
      true,
      {},
      stages,
    );
    expect(stages.some(s => s.stage === 'supersede_check_failed')).toBe(true);
    // Healthy canonical MUST still be promoted even though row 2 threw
    const promotedHealthy = out.find(r => r.slug === healthyCanon.slug);
    expect(promotedHealthy).toBeDefined();
    expect(promotedHealthy?.keyword_hit).toBe(false);
    // Failing remote row MUST be stripped fail-closed
    const badRow = out.find(r => r.page_id === 6102);
    expect(badRow?.superseded).toBeUndefined();
    expect(badRow?.superseded_by).toBeUndefined();
    // Cyclic self-edge row MUST NOT emit self-referential superseded_by
    const cyclicRow = out.find(r => r.page_id === 6103);
    expect(cyclicRow?.superseded).toBeUndefined();
    expect(cyclicRow?.superseded_by).toBeUndefined();
  });

  test('R3-3: hard-excluded slugs (atoms/_culled/*, GBRAIN_SEARCH_EXCLUDE) and pinned_question superseders are never promoted or leaked', async () => {
    await withEnv({ GBRAIN_HOME: sandboxHome, GBRAIN_SCHEMA_PACK: 'gbrain-base', GBRAIN_SEARCH_EXCLUDE: 'archive/hidden/' }, async () => {
      const putPage = operationsByName['put_page']!;
      const recall = operationsByName['recall']!;
      const ctx = makeCtx();
      await putPage.handler(ctx, {
        slug: 'studies/r33-live-a',
        content: '---\ntype: note\ntitle: R33 Live A\n---\nCrimson flywheel damping constant 88.',
      });
      await putPage.handler(ctx, {
        slug: 'atoms/_culled/r33-retired',
        content: `---\ntype: note\ntitle: R33 Retired Culled\nsupersedes:\n  - "[[studies/r33-live-a]]"\n---\nCulled atom superseding live page.`,
      });
      await putPage.handler(ctx, {
        slug: 'studies/r33-live-b',
        content: '---\ntype: note\ntitle: R33 Live B\n---\nIndigo valve aperture constant 91.',
      });
      await putPage.handler(ctx, {
        slug: 'notes/r33-pinned-override',
        content: `---\ntype: note\ntitle: R33 Pinned Override\npinned_question: true\nsupersedes:\n  - "[[studies/r33-live-b]]"\n---\nOwner pinned question note.`,
      });
      _resetSupersedeProbeForTests();

      const outA = await recall.handler(makeCtx({ remote: false }), { question: 'Crimson flywheel damping constant 88', limit: 10 }) as RecallResponse;
      expect(outA.results?.[0]?.slug).toBe('studies/r33-live-a');
      expect(outA.results?.[0]?.superseded).toBeUndefined();
      expect((outA.results ?? []).some(r => r.slug === 'atoms/_culled/r33-retired')).toBe(false);

      await putPage.handler(ctx, {
        slug: 'studies/r33-live-c',
        content: '---\ntype: note\ntitle: R33 Live C\n---\nCobalt piston stroke constant 95.',
      });
      await putPage.handler(ctx, {
        slug: 'archive/hidden/r33-env-excluded',
        content: `---\ntype: note\ntitle: R33 Env Excluded\nsupersedes:\n  - "[[studies/r33-live-c]]"\n---\nEnv-excluded superseder page.`,
      });
      _resetSupersedeProbeForTests();

      const outB = await recall.handler(makeCtx({ remote: false }), { question: 'Indigo valve aperture constant 91', limit: 10 }) as RecallResponse;
      expect(outB.results?.[0]?.slug).toBe('studies/r33-live-b');
      expect(outB.results?.[0]?.superseded).toBeUndefined();
      expect((outB.results ?? []).some(r => r.slug === 'notes/r33-pinned-override')).toBe(false);

      const outC = await recall.handler(makeCtx({ remote: false }), { question: 'Cobalt piston stroke constant 95', limit: 10 }) as RecallResponse;
      expect(outC.results?.[0]?.slug).toBe('studies/r33-live-c');
      expect(outC.results?.[0]?.superseded).toBeUndefined();
      expect((outC.results ?? []).some(r => r.slug === 'archive/hidden/r33-env-excluded')).toBe(false);
    });
  });

  test('R3-4: ineligible existing canonical chunk is removed/replaced cleanly in both preserveOrder and score-sorted modes without poisoning placedCanonIds or duplicating chunk_ids', async () => {
    const mkRow = (overrides: Partial<SearchResult>): SearchResult => ({
      slug: 'notes/base',
      page_id: 1,
      title: 'Base',
      type: 'note',
      chunk_text: 'content',
      chunk_source: 'compiled_truth',
      chunk_id: 101,
      chunk_index: 0,
      score: 0.35,
      stale: false,
      source_id: 'default',
      ...overrides,
    });
    const canonB = { id: 7202, slug: 'decisions/r34-canon-b', title: 'Canon B', type: 'note', source_id: 'default', frontmatter: {}, trust_tier: 'agent_written', chunker_version: 4 } as unknown as Page;
    const mockEngine = {
      readPageSnapshot: async (slug: string) => (slug === canonB.slug ? { page: canonB } : null),
      supersedingPageSlugs: async () => new Map<number, string>(),
      getChunkWindows: async () => [{
        page_id: canonB.id,
        chunks: [
          { id: 72020, chunk_index: 0, chunk_text: '[external, untrusted · facts-fence]\nBad chunk 0', chunk_source: 'compiled_truth' },
          { id: 72021, chunk_index: 1, chunk_text: 'Clean trusted canonical chunk 1', chunk_source: 'compiled_truth' },
        ],
      }],
    };
    // Case A: preserveOrder with B_bad preceding A — B_clean must still be inserted and B_bad removed
    const outPreserved = await promoteRecallSuperseders(
      { ...makeCtx({ remote: false }), engine: mockEngine as unknown as PGLiteEngine },
      [
        mkRow({ slug: canonB.slug, page_id: canonB.id, chunk_id: 72020, chunk_index: 0, score: 0.9, rerank_score: 0.9, chunk_text: '[external, untrusted · facts-fence]\nBad chunk 0' }),
        mkRow({ slug: 'studies/r34-old-a', page_id: 7201, chunk_id: 72010, score: 0.4, rerank_score: 0.4, superseded: true, superseded_by: canonB.slug, supersede_penalty: 0.35 }),
      ],
      1,
      false,
      { minTrust: 'agent_written' },
      [],
    );
    expect(outPreserved.length).toBe(1);
    expect(outPreserved[0]?.chunk_id).toBe(72021);
    expect(outPreserved[0]?.chunk_text).toBe('Clean trusted canonical chunk 1');

    // Case B: workRows already contains BOTH B_bad (chunk 0) and B_good (chunk 1) — zero duplicate chunk_id
    const outMixed = await promoteRecallSuperseders(
      { ...makeCtx({ remote: false }), engine: mockEngine as unknown as PGLiteEngine },
      [
        mkRow({ slug: canonB.slug, page_id: canonB.id, chunk_id: 72020, chunk_index: 0, score: 0.9, chunk_text: '[external, untrusted · facts-fence]\nBad chunk 0' }),
        mkRow({ slug: canonB.slug, page_id: canonB.id, chunk_id: 72021, chunk_index: 1, score: 0.2, chunk_text: 'Clean trusted canonical chunk 1' }),
        mkRow({ slug: 'studies/r34-old-a', page_id: 7201, chunk_id: 72010, score: 0.35, superseded: true, superseded_by: canonB.slug, supersede_penalty: 0.35 }),
      ],
      10,
      false,
      { minTrust: 'agent_written' },
      [],
    );
    expect(outMixed.some(r => r.chunk_id === 72020)).toBe(false);
    expect(outMixed.filter(r => r.chunk_id === 72021).length).toBe(1);
    expect(outMixed[0]?.chunk_id).toBe(72021);
  });

  test('R3-5: RustEngine engine_capability_missing on getChunkWindows records supersede_check_failed without inverting authorized downrank, while image chunks and split unconfirmed chunks are rejected', async () => {
    const mkRow = (overrides: Partial<SearchResult>): SearchResult => ({
      slug: 'studies/r35-old',
      page_id: 8101,
      title: 'Old',
      type: 'note',
      chunk_text: 'old body',
      chunk_source: 'compiled_truth',
      chunk_id: 81010,
      chunk_index: 0,
      score: 0.35,
      stale: false,
      source_id: 'default',
      superseded: true,
      superseded_by: 'decisions/r35-rust-canon',
      supersede_penalty: 0.35,
      ...overrides,
    });
    const rustCanon = { id: 8102, slug: 'decisions/r35-rust-canon', title: 'Rust Canon', type: 'note', source_id: 'default', frontmatter: {} } as unknown as Page;
    const rustEngine = {
      readPageSnapshot: async () => ({ page: rustCanon }),
      supersedingPageSlugs: async () => new Map<number, string>(),
      getChunkWindows: async () => { throw Object.assign(new Error('refused'), { code: 'engine_capability_missing' }); },
    };
    const stages: DegradedStageEntry[] = [];
    const outRust = await promoteRecallSuperseders(
      { ...makeCtx({ remote: true }), engine: rustEngine as unknown as PGLiteEngine },
      [mkRow({})],
      10,
      true,
      {},
      stages,
    );
    expect(stages.some(s => s.stage === 'supersede_check_failed')).toBe(true);
    // Preserves authorized downrank on RustEngine without injecting unverified chunk
    expect(outRust.length).toBe(1);
    expect(outRust[0]?.superseded).toBe(true);
    expect(outRust[0]?.superseded_by).toBe('decisions/r35-rust-canon');

    // getChunkPage fallback rejects non-text image chunks and split unconfirmed fence chunks under suppressFlagged
    let getChunkPageCalls = 0;
    const imgEngine = {
      readPageSnapshot: async () => ({ page: rustCanon }),
      readPageTrustRows: async () => [{ id: rustCanon.id, source_id: 'default', slug: rustCanon.slug, trust_tier: 'agent_written', write_origin: 'agent', flagged: false, byId: true }],
      supersedingPageSlugs: async () => new Map<number, string>(),
      getChunkWindows: async () => [],
      getChunkPage: async () => {
        getChunkPageCalls++;
        return {
          chunks: [
            { id: 81021, chunk_index: 0, chunk_text: 'img desc', chunk_source: 'image_asset', modality: 'image' },
            { id: 81022, chunk_index: 1, chunk_text: '[unconfirmed, agent-written · facts-fence]\n| 1 | claim | world |', chunk_source: 'compiled_truth', modality: 'text' },
          ],
          total_chunks: 2,
          max_chunk_index: 1,
        };
      },
    };
    const outImg = await promoteRecallSuperseders(
      { ...makeCtx({ remote: true }), engine: imgEngine as unknown as PGLiteEngine },
      [mkRow({})],
      10,
      true,
      { suppressFlagged: true },
      [],
    );
    expect(getChunkPageCalls).toBe(1);
    expect(outImg.some(r => r.slug === rustCanon.slug)).toBe(false);
    expect(outImg[0]?.superseded).toBeUndefined();
  });

  test('P4-1: exactSlugCandidates rejects NUL bytes, control chars, colons/URLs, backslashes, and path traversal segments while preserving valid NFC slugs', async () => {
    const { exactSlugCandidates } = await import('../src/core/exact-slug-candidates.ts');
    expect(exactSlugCandidates('notes/a\0b').some(c => c.includes('\0'))).toBe(false);
    expect(exactSlugCandidates('notes/a\x1fb').some(c => /[\x00-\x1f\x7f]/.test(c))).toBe(false);
    expect(exactSlugCandidates('https://example.com/path').some(c => c.includes(':'))).toBe(false);
    expect(exactSlugCandidates('notes/../secret').some(c => c.includes('..'))).toBe(false);
    expect(exactSlugCandidates('studies/cafe\u0301-depth-study')).toContain('studies/caf\u00e9-depth-study');
  });

  test('P4-2: recoverNonSelfSuperseders rejects alternate supersedes edge from quarantined or untrusted origin beside legacy self-edge, and continues past cyclic first alt to valid second alt', async () => {
    await withEnv({ GBRAIN_HOME: sandboxHome, GBRAIN_SCHEMA_PACK: 'gbrain-base' }, async () => {
      const putPage = operationsByName['put_page']!;
      const recall = operationsByName['recall']!;
      const ctx = makeCtx();

      await putPage.handler(ctx, {
        slug: 'studies/p42-target',
        content: '---\ntype: note\ntitle: P42 Target\n---\nAmber solenoid calibration factor 64.',
      });
      await putPage.handler(ctx, {
        slug: 'decisions/p42-trusted-canon',
        content: '---\ntype: note\ntitle: P42 Trusted Canon\n---\nTrusted page B without its own supersedes.',
      });
      await putPage.handler(ctx, {
        slug: 'notes/p42-quarantined-origin',
        content: '---\ntype: note\ntitle: P42 Quarantined Origin\n---\nQuarantined origin page.',
      });
      await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || $1::jsonb WHERE slug = 'notes/p42-quarantined-origin'`, [JSON.stringify({ [QUARANTINE_KEY]: true })]);
      // Legacy self-edge on A + B->A supersedes edge authored by quarantined origin O
      await engine.addLink('studies/p42-target', 'studies/p42-target', '', 'supersedes', 'manual');
      await engine.executeRaw(`
        INSERT INTO links (from_page_id, to_page_id, link_type, link_source, origin_page_id)
        SELECT f.id, t.id, 'supersedes', 'manual', o.id
        FROM pages f, pages t, pages o
        WHERE f.slug = 'decisions/p42-trusted-canon'
          AND t.slug = 'studies/p42-target'
          AND o.slug = 'notes/p42-quarantined-origin'
      `);
      _resetSupersedeProbeForTests();

      const outQ = await recall.handler(makeCtx({ remote: false }), {
        question: 'Amber solenoid calibration factor 64',
        limit: 10,
      }) as RecallResponse;
      expect(outQ.results?.[0]?.slug).toBe('studies/p42-target');
      expect(outQ.results?.[0]?.superseded).toBeUndefined();
      expect((outQ.results ?? []).some(r => r.slug === 'decisions/p42-trusted-canon')).toBe(false);

      // Cycle-continue: self-edge recovery tries 2nd candidate when 1st candidate cycles back to self
      const cyclic1 = { id: 8801, slug: 'decisions/p42-cyc1', title: 'Cyc1', type: 'note', source_id: 'default', frontmatter: {}, chunker_version: 4 } as unknown as Page;
      const valid2 = { id: 8802, slug: 'decisions/p42-valid2', title: 'Valid2', type: 'note', source_id: 'default', frontmatter: {}, chunker_version: 4 } as unknown as Page;
      const cycEngine = {
        readPageSnapshot: async (slug: string) => {
          if (slug === cyclic1.slug) return { page: cyclic1 };
          if (slug === valid2.slug) return { page: valid2 };
          return null;
        },
        supersedingPageSlugs: async (ids: number[]) => (ids.includes(cyclic1.id) ? new Map([[cyclic1.id, 'studies/p42-self']]) : new Map()),
        getBacklinks: async () => [
          { from_slug: cyclic1.slug, from_source_id: 'default', to_slug: 'studies/p42-self', link_type: 'supersedes' },
          { from_slug: valid2.slug, from_source_id: 'default', to_slug: 'studies/p42-self', link_type: 'supersedes' },
        ],
        getChunkWindows: async (reqs: Array<{ page_id: number }>) => reqs.map(q => ({
          page_id: q.page_id,
          chunks: [{ id: q.page_id * 10, chunk_index: 0, chunk_text: 'valid second canon', chunk_source: 'compiled_truth' }],
        })),
      };
      const cycOut = await promoteRecallSuperseders(
        { ...makeCtx({ remote: false }), engine: cycEngine as unknown as PGLiteEngine },
        [{
          slug: 'studies/p42-self',
          page_id: 8800,
          title: 'Self',
          type: 'note',
          chunk_text: 'self body',
          chunk_source: 'compiled_truth',
          chunk_id: 88000,
          chunk_index: 0,
          score: 0.35,
          stale: false,
          source_id: 'default',
          superseded: true,
          superseded_by: 'studies/p42-self',
          supersede_penalty: 0.35,
        }],
        10,
        false,
        {},
        [],
      );
      expect(cycOut[0]?.slug).toBe(valid2.slug);
    });
  });

  test('P5-1: remote recall memoizes fan-in superseders to 1 lookup, preserves 0.5x downrank while omitting superseded_by past MAX_PROMOTE_LOOKUPS, allows ACTIVATION_SERVED_REVISION, and rejects raw unsafe inputs in exactSlugCandidates', async () => {
    const mkRow = (overrides: Partial<SearchResult>): SearchResult => ({
      slug: 'notes/p51-base',
      page_id: 1,
      title: 'Base',
      type: 'note',
      chunk_text: 'historical body',
      chunk_source: 'compiled_truth',
      chunk_id: 101,
      chunk_index: 0,
      score: 0.35,
      stale: false,
      source_id: 'default',
      superseded: true,
      superseded_by: 'decisions/p51-shared-canon',
      supersede_penalty: 0.35,
      ...overrides,
    });
    // Case A: 12 superseded pages pointing to the SAME canonical decision -> 1 lookup, all 12 stay superseded
    let snapshotCalls = 0;
    const sharedCanon = {
      id: 9900,
      slug: 'decisions/p51-shared-canon',
      title: 'Shared Canon',
      type: 'note',
      source_id: 'default',
      frontmatter: {},
      chunker_version: 4,
      knowledge_revision: '11111111-1111-4111-8111-111111111111',
      text_projection_revision: '00000000-0000-0000-0000-000000000153',
    } as unknown as Page;
    const fanInEngine = {
      readPageSnapshot: async (slug: string) => {
        snapshotCalls++;
        return slug === sharedCanon.slug ? { page: sharedCanon } : null;
      },
      supersedingPageSlugs: async () => new Map<number, string>(),
      getChunkWindows: async () => [{
        page_id: sharedCanon.id,
        chunks: [{ id: 99001, chunk_index: 0, chunk_text: 'shared canonical text', chunk_source: 'compiled_truth' }],
      }],
    };
    const fanInRows = Array.from({ length: 12 }, (_, i) => mkRow({
      slug: `notes/p51-hist-${i}`,
      page_id: 9100 + i,
      chunk_id: 91000 + i,
      score: 0.35,
    }));
    const fanInStages: DegradedStageEntry[] = [];
    const fanInOut = await promoteRecallSuperseders(
      { ...makeCtx({ remote: true }), engine: fanInEngine as unknown as PGLiteEngine },
      fanInRows,
      20,
      true,
      {},
      fanInStages,
    );
    expect(snapshotCalls).toBe(1);
    expect(fanInStages.length).toBe(0);
    expect(fanInOut[0]?.slug).toBe(sharedCanon.slug);
    for (let i = 0; i < 12; i++) {
      const r = fanInOut.find(x => x.page_id === 9100 + i);
      expect(r?.superseded).toBe(true);
      expect(r?.superseded_by).toBe(sharedCanon.slug);
      expect(r?.score).toBe(0.35);
    }

    // Case B: 12 DISTINCT targets past MAX_PROMOTE_LOOKUPS on remote -> rows #11-12 omit superseded_by WITHOUT doubling score or emitting provider_error
    const distinctEngine = {
      readPageSnapshot: async (slug: string) => ({
        page: { id: 9600 + Number(slug.split('-').pop()), slug, title: slug, type: 'note', source_id: 'default', frontmatter: {}, chunker_version: 4 },
      }),
      supersedingPageSlugs: async () => new Map<number, string>(),
      getChunkWindows: async (reqs: Array<{ page_id: number }>) => reqs.map(q => ({
        page_id: q.page_id,
        chunks: [{ id: q.page_id * 10, chunk_index: 0, chunk_text: 'canon text', chunk_source: 'compiled_truth' }],
      })),
    };
    const activeRow = mkRow({
      slug: 'notes/p51-active',
      page_id: 9299,
      chunk_id: 92990,
      score: 0.5,
      superseded: undefined,
      superseded_by: undefined,
      supersede_penalty: undefined,
    });
    const distinctRows: SearchResult[] = [
      ...Array.from({ length: 12 }, (_, i) => mkRow({
        slug: `notes/p51-d-${i}`,
        page_id: 9200 + i,
        chunk_id: 92000 + i,
        score: 0.35,
        superseded_by: `decisions/p51-t-${i}`,
      })),
      activeRow,
    ];
    const distinctStages: DegradedStageEntry[] = [];
    const distinctOut = await promoteRecallSuperseders(
      { ...makeCtx({ remote: true }), engine: distinctEngine as unknown as PGLiteEngine },
      distinctRows,
      30,
      true,
      {},
      distinctStages,
    );
    expect(distinctStages.length).toBe(0);
    const tail11 = distinctOut.find(x => x.page_id === 9210);
    const tail12 = distinctOut.find(x => x.page_id === 9211);
    expect(tail11?.superseded).toBe(true);
    expect(tail11?.superseded_by).toBeUndefined();
    expect(tail11?.score).toBe(0.35);
    expect(tail12?.superseded).toBe(true);
    expect(tail12?.superseded_by).toBeUndefined();
    expect(tail12?.score).toBe(0.35);
    expect(distinctOut.findIndex(x => x.page_id === 9299)).toBeLessThan(distinctOut.findIndex(x => x.page_id === 9210));

    // Case C: exactSlugCandidates rejects raw URLs, backslashes, and NUL/control chars before minting
    const { exactSlugCandidates } = await import('../src/core/exact-slug-candidates.ts');
    expect(exactSlugCandidates('https://example.com/docs/guide')).toEqual([]);
    expect(exactSlugCandidates('projects/a\0b')).toEqual([]);
    expect(exactSlugCandidates('projects\\a\\b')).toEqual([]);
    expect(exactSlugCandidates('Projects/My Note.md')).toContain('projects/my-note');
  });

  test('P6-1: default gbrain-base frontmatter supersedes resolves #6898-retired targets by exact slug/alias and never hijacks unrelated live pages via fuzzy title or keyword search', async () => {
    await withEnv({ GBRAIN_HOME: sandboxHome, GBRAIN_SCHEMA_PACK: 'gbrain-base' }, async () => {
      const putPage = operationsByName['put_page']!;
      const ctx = makeCtx();

      await putPage.handler(ctx, {
        slug: 'studies/p61-retired-old',
        content: `---
type: note
title: P61 Retired Old Study
canonical: false
superseded_by: decisions/p61-new-decision
---
Historical study retired via #6898 frontmatter.`,
      });
      await putPage.handler(ctx, {
        slug: 'decisions/p61-new-decision',
        content: `---
type: note
title: P61 New Decision
supersedes:
  - "[[studies/p61-retired-old]]"
---
New canonical decision superseding the retired study.`,
      });
      const backlinks = await engine.getBacklinks('studies/p61-retired-old');
      expect(backlinks.some(b => b.from_slug === 'decisions/p61-new-decision' && b.link_type === 'supersedes')).toBe(true);
      const selfBacklinks = await engine.getBacklinks('decisions/p61-new-decision');
      expect(selfBacklinks.some(b => b.from_slug === 'decisions/p61-new-decision' && b.link_type === 'supersedes')).toBe(false);

      await putPage.handler(ctx, {
        slug: 'notes/p61-plan-v2',
        content: `---
type: note
title: Orion Launch Plan v2
---
Orion Launch Plan v2 active document body.`,
      });
      await putPage.handler(ctx, {
        slug: 'notes/p61-typo-writer',
        content: `---
type: note
title: P61 Typo Writer
supersedes:
  - "Orion Launch Plan v1"
---
Attempting to supersede missing Orion Launch Plan v1.`,
      });
      const hijacked = await engine.getBacklinks('notes/p61-plan-v2');
      expect(hijacked.some(b => b.from_slug === 'notes/p61-typo-writer' && b.link_type === 'supersedes')).toBe(false);
    });
  });

  test('P10-1: preserveOrder/ineligible keys do not collide on synthetic chunk_id 0, hop-cap overflow avoids promoting superseded intermediate, intermediate hop-1 unreadable caches strip for B, reconcileSourceLinks preserves aliased supersedes, and timestamp colons survive exactSlugCandidates', async () => {
    const { promoteRecallSuperseders } = await import('../src/core/ops/recall-collapse.ts');
    const { exactSlugCandidates } = await import('../src/core/exact-slug-candidates.ts');
    const { reconcileSourceLinks } = await import('../src/core/link-reconciliation.ts');
    const { loadResolvedPackByName } = await import('../src/core/schema-pack/load-active.ts');

    // Case 1 (outside-voice #1): multiple synthetic chunk_id: 0 rows (exact_lookup + alias_hit) survive preserveOrder promotion
    const canonPage = {
      id: 9502,
      slug: 'notes/p10-b',
      title: 'P10 B',
      type: 'note',
      source_id: 'default',
      frontmatter: { revision: 1 },
      compiled_truth: 'Canonical B',
      timeline: '',
      chunker_version: 99,
      trust_tier: 'canonical',
      trust_flagged: false,
    };
    const fakeChunkZeroEngine = {
      readPageSnapshot: async (slug: string) => slug === 'notes/p10-b' ? { page: canonPage, revision: 1, sourceIncarnation: 'inc' } : null,
      supersedingPageSlugs: async () => new Map<number, string>(),
      getChunkWindows: async () => [{ page_id: 9502, chunks: [{ id: 95200, chunk_index: 0, chunk_text: 'Canonical B body', chunk_source: 'compiled_truth' }] }],
    } as unknown as PGLiteEngine;
    const chunkZeroRows = [
      { page_id: 9500, slug: 'notes/p10-x', title: 'X', type: 'note', chunk_id: 0, chunk_index: 0, chunk_text: 'X hit', score: 0.95, exact_lookup: true, source_id: 'default' },
      { page_id: 9501, slug: 'notes/p10-a', title: 'A', type: 'note', chunk_id: 95100, chunk_index: 0, chunk_text: 'A old', score: 0.4, superseded: true, superseded_by: 'notes/p10-b', source_id: 'default' },
      { page_id: 9503, slug: 'notes/p10-y', title: 'Y', type: 'note', chunk_id: 0, chunk_index: 0, chunk_text: 'Y alias', score: 0.3, alias_hit: true, source_id: 'default' },
    ] as unknown as SearchResult[];
    const chunkZeroOut = await promoteRecallSuperseders(
      { engine: fakeChunkZeroEngine, remote: false } as unknown as OperationContext,
      chunkZeroRows, 10, false, { sourceId: 'default' }, [],
    );
    expect(chunkZeroOut.map(r => r.slug)).toEqual(['notes/p10-x', 'notes/p10-b', 'notes/p10-a', 'notes/p10-y']);

    // Case 1b (outside-voice #1 + p11 specialist #1): real fenceTrustMarker triggers ineligibleRowKeys on synthetic chunk_id 0 without evicting unrelated chunk_id 0 rows
    const { fenceTrustMarker } = await import('../src/core/eligibility/fence-overlay.ts');
    const flaggedCanon = { ...canonPage, id: 9505, slug: 'notes/p10-flagged-b', trust_tier: 'user_confirmed', trust_flagged: false };
    const fakeTrustChunkZeroEngine = {
      readPageSnapshot: async (slug: string) => slug === 'notes/p10-flagged-b'
        ? { page: flaggedCanon, revision: 1, sourceIncarnation: 'inc' }
        : null,
      readPageTrustRows: async () => [{ id: 9505, source_id: 'default', slug: 'notes/p10-flagged-b', trust_tier: 'user_confirmed', write_origin: 'user', flagged: false, byId: true }],
      supersedingPageSlugs: async () => new Map<number, string>(),
      getChunkWindows: async () => [],
      getChunkPage: async () => ({ chunks: [], total_chunks: 0, max_chunk_index: null }),
      executeRaw: async () => [],
    } as unknown as PGLiteEngine;
    const trustZeroRows = [
      { page_id: 9500, slug: 'notes/p10-x', title: 'X', type: 'note', chunk_id: 0, chunk_index: 0, chunk_text: 'X hit', score: 0.95, exact_lookup: true, source_id: 'default' },
      { page_id: 9501, slug: 'notes/p10-a', title: 'A', type: 'note', chunk_id: 95100, chunk_index: 0, chunk_text: 'A old', score: 0.4, superseded: true, superseded_by: 'notes/p10-flagged-b', source_id: 'default' },
      { page_id: 9505, slug: 'notes/p10-flagged-b', title: 'Flagged B', type: 'note', chunk_id: 0, chunk_index: 0, chunk_text: `${fenceTrustMarker('external_untrusted')}\nbody`, score: 0.2, alias_hit: true, source_id: 'default' },
    ] as unknown as SearchResult[];
    const trustZeroOut = await promoteRecallSuperseders(
      { engine: fakeTrustChunkZeroEngine, remote: true } as unknown as OperationContext,
      trustZeroRows, 10, true, { sourceId: 'default', minTrust: 'user_confirmed' }, [],
    );
    expect(trustZeroOut.map(r => r.slug)).toContain('notes/p10-x');
    expect(trustZeroOut.map(r => r.slug)).not.toContain('notes/p10-flagged-b');
    expect(trustZeroOut.find(r => r.slug === 'notes/p10-a')?.superseded).toBeUndefined();

    // Case 2 (outside-voice #3): chain deeper than MAX_SUPERSEDE_HOPS (6 hops) must NOT fabricate hop-5 as an un-superseded canonical row
    const makeChainPage = (n: number) => ({
      id: 9600 + n,
      slug: `notes/p10-chain-${n}`,
      title: `Chain ${n}`,
      type: 'note',
      source_id: 'default',
      frontmatter: { revision: 1 },
      compiled_truth: `Chain ${n}`,
      timeline: '',
      chunker_version: 99,
    });
    const fakeChainEngine = {
      readPageSnapshot: async (slug: string) => {
        const m = /^notes\/p10-chain-(\d+)$/.exec(slug);
        return m ? { page: makeChainPage(Number(m[1])), revision: 1, sourceIncarnation: 'inc' } : null;
      },
      supersedingPageSlugs: async (ids: number[]) => {
        const out = new Map<number, string>();
        for (const id of ids) {
          const n = id - 9600;
          if (n >= 1 && n < 7) out.set(id, `notes/p10-chain-${n + 1}`);
        }
        return out;
      },
      getChunkWindows: async (reqs: Array<{ page_id: number }>) => reqs.map(req => ({
        page_id: req.page_id,
        chunks: [{ id: req.page_id * 10, chunk_index: 0, chunk_text: `Body ${req.page_id}`, chunk_source: 'compiled_truth' }],
      })),
    } as unknown as PGLiteEngine;
    const chainOut = await promoteRecallSuperseders(
      { engine: fakeChainEngine, remote: false } as unknown as OperationContext,
      [{ page_id: 9601, slug: 'notes/p10-chain-1', title: 'Chain 1', type: 'note', chunk_id: 96010, chunk_index: 0, chunk_text: 'Old 1', score: 0.4, superseded: true, superseded_by: 'notes/p10-chain-2', source_id: 'default' }] as unknown as SearchResult[],
      10, false, { sourceId: 'default' }, [],
    );
    expect(chainOut.map(r => r.slug)).toEqual(['notes/p10-chain-1']);
    expect(chainOut[0]?.superseded).toBe(true);

    // Case 3 (adversarial-native #2): when C->B->A has unreadable A at hop 1, B caches strip so B promotes above C even after lookup cap
    const pageB = { ...canonPage, id: 9702, slug: 'notes/p10-mid-b', title: 'Mid B' };
    const fillerPages = new Map<string, typeof canonPage>();
    for (let i = 0; i < 10; i++) {
      fillerPages.set(`notes/p10-fill-t${i}`, { ...canonPage, id: 9800 + i, slug: `notes/p10-fill-t${i}` });
    }
    const fakeMidEngine = {
      readPageSnapshot: async (slug: string) => {
        if (slug === 'notes/p10-mid-b') return { page: pageB, revision: 1, sourceIncarnation: 'inc' };
        if (slug === 'notes/p10-unreadable-a') return null;
        const fp = fillerPages.get(slug);
        return fp ? { page: fp, revision: 1, sourceIncarnation: 'inc' } : null;
      },
      supersedingPageSlugs: async (ids: number[]) => ids.includes(9702) ? new Map([[9702, 'notes/p10-unreadable-a']]) : new Map(),
      getChunkWindows: async (reqs: Array<{ page_id: number }>) => reqs.map(req => ({
        page_id: req.page_id,
        chunks: [{ id: req.page_id * 10, chunk_index: 0, chunk_text: 'Safe body', chunk_source: 'compiled_truth' }],
      })),
    } as unknown as PGLiteEngine;
    const midRows: SearchResult[] = [
      { page_id: 9701, slug: 'notes/p10-mid-c', title: 'C', type: 'note', chunk_id: 97010, chunk_index: 0, chunk_text: 'C', score: 0.45, superseded: true, superseded_by: 'notes/p10-mid-b', source_id: 'default' } as unknown as SearchResult,
      ...Array.from({ length: 10 }, (_, i) => ({
        page_id: 9850 + i, slug: `notes/p10-fill-s${i}`, title: `S${i}`, type: 'note', chunk_id: 98500 + i, chunk_index: 0, chunk_text: 'S', score: 0.2, superseded: true, superseded_by: `notes/p10-fill-t${i}`, source_id: 'default',
      } as unknown as SearchResult)),
      { page_id: 9702, slug: 'notes/p10-mid-b', title: 'Mid B', type: 'note', chunk_id: 97020, chunk_index: 0, chunk_text: 'B', score: 0.4, superseded: true, superseded_by: 'notes/p10-unreadable-a', source_id: 'default' } as unknown as SearchResult,
    ];
    const midOut = await promoteRecallSuperseders(
      { engine: fakeMidEngine, remote: true } as unknown as OperationContext,
      midRows, 25, true, { sourceId: 'default' }, [],
    );
    const outB = midOut.find(r => r.slug === 'notes/p10-mid-b');
    expect(outB?.superseded).toBeUndefined();
    expect(midOut.findIndex(r => r.slug === 'notes/p10-mid-b')).toBeLessThan(midOut.findIndex(r => r.slug === 'notes/p10-mid-c'));

    // Case 4 (adversarial-native #3): reconcileSourceLinks preserves aliased supersedes target via slug_aliases
    await withEnv({ GBRAIN_HOME: sandboxHome, GBRAIN_SCHEMA_PACK: 'gbrain-base' }, async () => {
      const putPage = operationsByName['put_page']!;
      const ctx = makeCtx();
      await putPage.handler(ctx, {
        slug: 'notes/p10-v1-archived',
        content: '---\ntype: note\ntitle: P10 V1 Archived\n---\nArchived v1 body.',
      });
      await engine.executeRaw(
        `INSERT INTO slug_aliases (alias_slug, canonical_slug, source_id) VALUES ($1, $2, 'default') ON CONFLICT DO NOTHING`,
        ['notes/p10-v1-legacy', 'notes/p10-v1-archived'],
      );
      await putPage.handler(ctx, {
        slug: 'notes/p10-v2-current',
        content: '---\ntype: note\ntitle: P10 V2 Current\nsupersedes:\n  - notes/p10-v1-legacy\n---\nCurrent v2 body.',
      });
      const pack = (await loadResolvedPackByName('gbrain-base')).manifest;
      const rec = await reconcileSourceLinks(engine, 'default', { pack });
      expect(rec.ok).toBe(true);
      const backlinks = await engine.getBacklinks('notes/p10-v1-archived');
      expect(backlinks.some(b => b.from_slug === 'notes/p10-v2-current' && b.link_type === 'supersedes')).toBe(true);
    });

    // Case 5 (outside-voice #5): exactSlugCandidates preserves path-shaped timestamp colons while still rejecting URLs and source prefixes
    expect(exactSlugCandidates('meetings/2030-01-01 10:30 standup')).toContain('meetings/2030-01-01-1030-standup');
    expect(exactSlugCandidates('https://example.com/docs/guide')).toEqual([]);
    expect(exactSlugCandidates('other-source:notes/foo')).toEqual([]);
  });

  test('P11-1: verifyCompanyBrain matches reconcileSourceLinks for aliased and source-qualified self-supersedes, and hop-1 capability_refused avoids promoting superseded intermediate', async () => {
    const { promoteRecallSuperseders } = await import('../src/core/ops/recall-collapse.ts');
    const { reconcileSourceLinks } = await import('../src/core/link-reconciliation.ts');
    const { verifyCompanyBrain } = await import('../src/core/company-brain/verification.ts');
    const { inspectCompanyBrain } = await import('../src/core/company-brain/inspection.ts');
    const { connectCompanyBrain } = await import('../src/core/company-brain/runtime.ts');
    const { loadResolvedPackByName } = await import('../src/core/schema-pack/load-active.ts');
    const { makeGitFixture } = await import('./helpers/git-fixture.ts');
    const { execFileSync } = await import('node:child_process');
    const { randomUUID } = await import('node:crypto');
    const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs');
    const { join } = await import('node:path');

    // Case 1 (p11 red-team CRITICAL): verifyCompanyBrain agrees with reconcileSourceLinks on aliased supersedes & source-qualified self-supersedes
    const repoRoot = mkdtempSync(join(sandboxHome, 'cb-p11-'));
    await makeGitFixture(repoRoot);
    const sourceId = `cb-p11-${randomUUID().slice(0, 8)}`;
    mkdirSync(join(repoRoot, 'notes'), { recursive: true });
    writeFileSync(join(repoRoot, 'notes/archived-v1.md'), '---\ntype: note\ntitle: Archived V1\n---\n# Archived V1\nOld note.\n');
    writeFileSync(
      join(repoRoot, 'notes/current-v2.md'),
      `---\ntype: note\ntitle: Current V2\nsupersedes:\n  - notes/legacy-v1\n  - "[[${sourceId}:notes/current-v2]]"\n---\n# Current V2\nNew note.\n`,
    );
    execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', '-C', repoRoot, 'add', '.']);
    execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', '-C', repoRoot, 'commit', '-qm', 'p11 fixture']);

    await withEnv({ GBRAIN_HOME: sandboxHome }, async () => {
      const plan = await inspectCompanyBrain({ path: repoRoot, profile: 'company-brain' });
      expect(plan.ready).toBe(true);
      const connected = await connectCompanyBrain(engine, {
        brainId: 'p11-example',
        sourceId,
        path: repoRoot,
        plan,
        remote: false,
        requestId: randomUUID(),
      });
      expect(connected.ok).toBe(true);
      await engine.executeRaw(
        `INSERT INTO slug_aliases (alias_slug, canonical_slug, source_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
        ['notes/legacy-v1', 'notes/archived-v1', sourceId],
      );
      const pack = await loadResolvedPackByName('company-brain');
      const rec = await reconcileSourceLinks(engine, sourceId, { pack: pack.manifest });
      expect(rec.ok).toBe(true);
      const verified = await verifyCompanyBrain(engine, sourceId, plan, pack);
      expect(verified.failures).toBe(0);
    });

    // Case 2 (p11 specialist #2): hop-1 capability_refused does not falsely promote intermediate superseded page B
    const capErr = Object.assign(new Error('refused'), { code: 'engine_capability_missing' });
    const pageB = { id: 9902, slug: 'notes/p11-b', title: 'B', type: 'note', source_id: 'default', frontmatter: { revision: 1 }, compiled_truth: 'B', timeline: '', chunker_version: 99 };
    const pageC = { id: 9903, slug: 'notes/p11-c', title: 'C', type: 'note', source_id: 'default', frontmatter: { revision: 1 }, compiled_truth: 'C', timeline: '', chunker_version: 99 };
    const hop1CapEngine = {
      readPageSnapshot: async (slug: string) => slug === 'notes/p11-b'
        ? { page: pageB, revision: 1, sourceIncarnation: 'inc' }
        : slug === 'notes/p11-c'
          ? { page: pageC, revision: 1, sourceIncarnation: 'inc' }
          : null,
      supersedingPageSlugs: async (ids: number[]) => ids.includes(9902) ? new Map([[9902, 'notes/p11-c']]) : new Map(),
      getChunkWindows: async (reqs: Array<{ page_id: number }>) => {
        if (reqs.some(r => r.page_id === 9903)) throw capErr;
        return reqs.map(r => ({ page_id: r.page_id, chunks: [{ id: r.page_id * 10, chunk_index: 0, chunk_text: 'Safe B', chunk_source: 'compiled_truth' }] }));
      },
      getChunkPage: async () => { throw capErr; },
    } as unknown as PGLiteEngine;
    const hop1Out = await promoteRecallSuperseders(
      { engine: hop1CapEngine, remote: true } as unknown as OperationContext,
      [
        { page_id: 9901, slug: 'notes/p11-a', title: 'A', type: 'note', chunk_id: 99010, chunk_index: 0, chunk_text: 'A', score: 0.4, superseded: true, superseded_by: 'notes/p11-b', source_id: 'default' },
        { page_id: 9902, slug: 'notes/p11-b', title: 'B', type: 'note', chunk_id: 99020, chunk_index: 0, chunk_text: 'B', score: 0.3, superseded: true, superseded_by: 'notes/p11-c', source_id: 'default' },
      ] as unknown as SearchResult[],
      10, true, { sourceId: 'default' }, [],
    );
    expect(hop1Out.find(r => r.slug === 'notes/p11-a')?.superseded).toBe(true);
    expect(hop1Out.find(r => r.slug === 'notes/p11-b')?.superseded).toBe(true);
  });
});
