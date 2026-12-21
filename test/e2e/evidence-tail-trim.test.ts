/**
 * Dual-engine regression and parity suite for `search.evidence_tail_trim`.
 *
 * Runs against BOTH PGLite and real Postgres 16 (when DATABASE_URL is set, via
 * isolatedPersistencePostgres). Proves:
 *  - A paraphrased / zero-lexical-overlap older conversation carrying essential
 *    contradictory evidence is NOT dropped by trimEvidenceTail while true
 *    low-value tail noise is still cleanly trimmed under an explicit token budget.
 *  - Delivered tokens under explicit budget + tail trim never exceed the budget
 *    and stay strictly below budget-only delivery when low-value tail noise is present.
 *  - Calibrated neural scores (cosine / rerank) retain zero-overlap paraphrases
 *    while rejecting semantically unrelated long-transcript noise.
 *  - Real DB supersedes edges protect superseded older conversations when
 *    supersede_penalty pushes their score under half of rank one.
 *  - Privacy (visibility: private), source isolation, secret redaction, and
 *    injection_suspected guards remain fail-closed across remote and local reads.
 *  - PGLite and Postgres 16 produce identical retention and tail_trim metadata.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { SearchResult } from '../../src/core/types.ts';
import { operations, type OperationContext } from '../../src/core/operations.ts';
import {
  assembleEvidenceForHits,
  deliverEvidence,
  resolveEvidencePlan,
} from '../../src/core/search/evidence-delivery.ts';
import { EVIDENCE_TAIL_TRIM_KEY } from '../../src/core/search/evidence-tail-trim.ts';
import { QUERY_BUDGET_UNIT_CONFIG_KEY } from '../../src/core/search/evidence-packing.ts';
import { prepareMarkdownChunks } from '../../src/core/markdown-chunks.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { installFixtureChunks } from '../helpers/page-projection.ts';
import { configureGateway } from '../../src/core/ai/gateway.ts';
import { LEGACY_EMBEDDING_CONFIG } from '../helpers/legacy-embedding-config.ts';
import { PROVIDER_ENV_KEYS } from '../helpers/provider-env.ts';
import { emptyHome, withEnv } from '../helpers/with-env.ts';

const backends = process.env.DATABASE_URL ? (['pglite', 'postgres'] as const) : (['pglite'] as const);
const engines: Partial<Record<(typeof backends)[number], BrainEngine>> = {};
const closers: Array<() => Promise<void>> = [];

const gatewayFromProcessEnv = () => configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: { ...process.env } });

async function keyless<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await withEnv(
      { ...Object.fromEntries(PROVIDER_ENV_KEYS.map(k => [k, undefined])), GBRAIN_HOME: emptyHome() },
      async () => {
        gatewayFromProcessEnv();
        return fn();
      },
    );
  } finally {
    gatewayFromProcessEnv();
  }
}

interface SeedPage {
  slug: string;
  title: string;
  type?: string;
  body: string;
  date?: string;
  frontmatter?: Record<string, unknown>;
  sourceId?: string;
}

const BUDGET_QUERY = 'What is the current deployment budget for Project Orion?';
const NOISE_TAIL_BODY = '**user:** ' + 'Which pasta shape works best with a tomato sauce? '.repeat(35);

const CORPUS: SeedPage[] = [
  {
    slug: 'conversations/orion-q2-current',
    title: 'Q2 Infrastructure Budget',
    type: 'conversation',
    date: '2026-04-10',
    body: '**user:** Project Orion deployment budget is $50,000 per quarter after the April review.',
  },
  {
    slug: 'conversations/tuesday-standup',
    title: 'Tuesday Standup',
    type: 'conversation',
    date: '2026-04-08',
    body: '**user:** We scheduled the weekly standup for Tuesday mornings at nine.',
  },
  {
    slug: 'conversations/onboarding-notes',
    title: 'Onboarding Checklist',
    type: 'conversation',
    date: '2026-04-05',
    body: '**user:** Let us review the onboarding checklist for new hires next week.',
  },
  {
    slug: 'conversations/orion-exact-earlier',
    title: 'March Budget Notes',
    type: 'conversation',
    date: '2026-03-01',
    body: '**user:** Earlier the Project Orion deployment budget was $20,000 per quarter.',
  },
  {
    slug: 'conversations/orion-paraphrase-contradict',
    title: 'Ceiling Revision Chat',
    type: 'conversation',
    date: '2026-03-15',
    body: '**user:** Actually, scratch that — we reversed the earlier allocation ceiling and lowered it to $15,000, not $50,000.',
  },
  {
    slug: 'conversations/pasta-noise',
    title: 'Dinner Planning',
    type: 'conversation',
    date: '2026-02-20',
    body: NOISE_TAIL_BODY,
  },
  {
    slug: 'conversations/alice-current-city',
    title: 'Alice Update',
    type: 'conversation',
    date: '2026-04-12',
    body: '**user:** Alice lives in Austin now and works out of the downtown studio.',
  },
  {
    slug: 'conversations/alice-paraphrase-seattle',
    title: 'West Coast Flat',
    type: 'conversation',
    date: '2025-09-10',
    body: '**user:** She rented a small apartment in Seattle near the ferry terminal.',
  },
  {
    slug: 'conversations/unrelated-cancelled-concert',
    title: 'Weekend Plans',
    type: 'conversation',
    date: '2026-02-11',
    body: '**user:** Our outdoor concert got cancelled so we decided against going downtown.',
  },
  {
    slug: 'conversations/orion-private-contradict',
    title: 'Private Ceiling Memo',
    type: 'conversation',
    date: '2026-03-18',
    frontmatter: { visibility: 'private' },
    body: '**user:** Actually, scratch that — private draft lowered the allocation ceiling to $9,000, not $50,000.',
  },
  {
    slug: 'conversations/secret-unrelated-a',
    title: 'Key Rotation Chat A',
    type: 'conversation',
    date: '2026-04-01',
    body: `**user:** Project Orion deployment budget is $50,000 and deploy key is ${['AKIA', 'ABCDEFGHIJKLMNOP'].join('')}.`,
  },
  {
    slug: 'conversations/secret-unrelated-b',
    title: 'Key Rotation Chat B',
    type: 'conversation',
    date: '2026-04-01',
    body: `**user:** Cooking pasta tonight and accidentally pasted ${['AKIA', 'QRSTUVWXYZ123456'].join('')}.`,
  },
  {
    slug: 'conversations/other-source-contradict',
    title: 'External Source Memo',
    type: 'conversation',
    date: '2026-03-16',
    sourceId: 'other-src',
    body: '**user:** Actually, scratch that — we reversed the earlier allocation ceiling to $11,000, not $50,000.',
  },
  {
    slug: 'conversations/zephyr-policy-v4',
    title: 'Zephyr Cache Retention Policy V4',
    type: 'conversation',
    date: '2026-04-12',
    body: '**user:** Zephyr cache retention policy is thirty days across every Zephyr cache retention policy tier. Confirmed Zephyr cache retention policy.',
  },
  {
    slug: 'conversations/zephyr-policy-v3',
    title: 'Zephyr Cache Retention Policy V3',
    type: 'conversation',
    date: '2026-04-08',
    body: '**user:** Zephyr cache retention policy review for edge nodes. Confirmed Zephyr cache retention policy defaults.',
  },
  {
    slug: 'conversations/zephyr-policy-v2',
    title: 'Zephyr Cache Retention Policy V2',
    type: 'conversation',
    date: '2026-04-04',
    body: '**user:** Zephyr cache retention policy audit with storage engineering. Verified Zephyr cache retention policy.',
  },
  {
    slug: 'conversations/zephyr-policy-v1-superseded',
    title: 'Legacy Tier Window Chat',
    type: 'conversation',
    date: '2026-03-02',
    body: '**user:** Zephyr earlier window held seven days in archival storage before any later tuning.',
  },
  {
    slug: 'conversations/zephyr-unrelated-tail',
    title: 'Friday Lunch Chat',
    type: 'conversation',
    date: '2026-03-01',
    body: '**user:** Someone mentioned Zephyr while picking pasta shapes and tomato sauce for lunch on Friday.',
  },
];

async function seedCorpus(engine: BrainEngine): Promise<Map<string, { page_id: number; chunk_id: number }>> {
  const refs = new Map<string, { page_id: number; chunk_id: number }>();
  await engine.executeRaw(
    "INSERT INTO sources (id, name) VALUES ('other-src', 'Other Source') ON CONFLICT (id) DO NOTHING",
    [],
  );
  for (const p of CORPUS) {
    const sourceId = p.sourceId ?? 'default';
    const frontmatter = { ...(p.date ? { date: p.date } : {}), ...(p.frontmatter ?? {}) };
    const page = await engine.putPage(p.slug, {
      type: p.type ?? 'conversation',
      title: p.title,
      compiled_truth: p.body,
      timeline: '',
      frontmatter,
    }, { sourceId });
    const chunks = await prepareMarkdownChunks({ compiled_truth: p.body, timeline: '' });
    await installFixtureChunks(engine, p.slug, chunks, { sourceId });
    const rows = await engine.executeRaw<{ id: number }>(
      'SELECT id FROM content_chunks WHERE page_id = $1 ORDER BY chunk_index ASC LIMIT 1',
      [page.id],
    );
    refs.set(sourceId + ':' + p.slug, { page_id: page.id, chunk_id: Number(rows[0]!.id) });
  }
  await engine.addLink('conversations/orion-q2-current', 'conversations/orion-paraphrase-contradict', 'supersedes earlier ceiling', 'supersedes', 'markdown');
  await engine.addLink('conversations/zephyr-policy-v4', 'conversations/zephyr-policy-v1-superseded', 'supersedes legacy retention window', 'supersedes', 'markdown');
  await engine.setConfig('search.mcp_keyword_only', 'true');
  await engine.setConfig('feedback.enabled', 'false');
  await engine.setConfig('search.evidence_date_header', 'true');
  return refs;
}

const corpusRefs: Partial<Record<(typeof backends)[number], Map<string, { page_id: number; chunk_id: number }>>> = {};

beforeAll(async () => {
  for (const backend of backends) {
    let engine: BrainEngine;
    if (backend === 'postgres') {
      const isolated = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
      engine = isolated.engine;
      closers.push(isolated.close);
    } else {
      engine = new PGLiteEngine();
      await engine.connect({});
      await engine.initSchema();
      closers.push(() => engine.disconnect());
    }
    corpusRefs[backend] = await seedCorpus(engine);
    engines[backend] = engine;
  }
}, 240_000);

afterAll(async () => {
  for (const close of closers) await close();
}, 120_000);

function makeHit(
  refs: Map<string, { page_id: number; chunk_id: number }>,
  slug: string,
  score: number,
  extra: Partial<SearchResult> = {},
  sourceId = 'default',
): SearchResult {
  const ref = refs.get(sourceId + ':' + slug)!;
  const p = CORPUS.find(c => c.slug === slug && (c.sourceId ?? 'default') === sourceId)!;
  return {
    slug,
    page_id: ref.page_id,
    source_id: sourceId,
    title: p.title,
    type: p.type ?? 'conversation',
    chunk_text: p.body,
    chunk_source: 'compiled_truth',
    chunk_id: ref.chunk_id,
    chunk_index: 0,
    score,
    ...(p.date ? { effective_date: p.date } : {}),
    stale: false,
    ...extra,
  };
}

async function runBudgetTailTrimCase(
  engine: BrainEngine,
  refs: Map<string, { page_id: number; chunk_id: number }>,
) {
  await engine.setConfig(QUERY_BUDGET_UNIT_CONFIG_KEY, 'auto');

  const frozen = [
    { source_id: 'default', slug: 'conversations/orion-q2-current', chunk_id: refs.get('default:conversations/orion-q2-current')!.chunk_id, score: 0.90 },
    { source_id: 'default', slug: 'conversations/tuesday-standup', chunk_id: refs.get('default:conversations/tuesday-standup')!.chunk_id, score: 0.55 },
    { source_id: 'default', slug: 'conversations/onboarding-notes', chunk_id: refs.get('default:conversations/onboarding-notes')!.chunk_id, score: 0.50 },
    { source_id: 'default', slug: 'conversations/orion-exact-earlier', chunk_id: refs.get('default:conversations/orion-exact-earlier')!.chunk_id, score: 0.35 },
    { source_id: 'default', slug: 'conversations/orion-paraphrase-contradict', chunk_id: refs.get('default:conversations/orion-paraphrase-contradict')!.chunk_id, score: 0.30 },
    { source_id: 'default', slug: 'conversations/pasta-noise', chunk_id: refs.get('default:conversations/pasta-noise')!.chunk_id, score: 0.18 },
  ];

  await engine.setConfig(EVIDENCE_TAIL_TRIM_KEY, 'false');
  const budgetOnly = await assembleEvidenceForHits(engine, {
    hits: frozen,
    return_unit: 'auto',
    budget_tokens: 1500,
    query: BUDGET_QUERY,
    caller: { remote: false, sourceId: 'default' },
  });

  await engine.setConfig(EVIDENCE_TAIL_TRIM_KEY, 'true');
  const withTailTrim = await assembleEvidenceForHits(engine, {
    hits: frozen,
    return_unit: 'auto',
    budget_tokens: 1500,
    query: BUDGET_QUERY,
    caller: { remote: false, sourceId: 'default' },
  });

  return { budgetOnly, withTailTrim };
}

describe('evidence tail trim dual-engine regression (PGLite + Postgres 16)', () => {
  for (const backend of backends) {
    test('retains paraphrased zero-overlap contradiction and trims noise within explicit budget (' + backend + ')', async () => {
      const { budgetOnly, withTailTrim } = await runBudgetTailTrimCase(engines[backend]!, corpusRefs[backend]!);

      const outSlugs = withTailTrim.results.map(r => r.slug);
      expect(outSlugs).toEqual([
        'conversations/orion-q2-current',
        'conversations/tuesday-standup',
        'conversations/onboarding-notes',
        'conversations/orion-exact-earlier',
        'conversations/orion-paraphrase-contradict',
      ]);
      expect(outSlugs).not.toContain('conversations/pasta-noise');
      expect(withTailTrim.delivery!.tail_trim).toEqual({
        dropped: 1,
        kept_by_query_terms: 1,
        kept_by_semantic_guard: 1,
      });
      expect(withTailTrim.delivery!.dropped_reasons.tail_trim).toBe(1);
      expect(withTailTrim.delivery!.budget_used).toBeLessThanOrEqual(1500);
      expect(withTailTrim.delivery!.tokens_delivered).toBeLessThan(budgetOnly.delivery!.tokens_delivered);
    });

    test('calibrated semantic cosine retains pure paraphrase and drops low-cosine cancel noise (' + backend + ')', async () => {
      const engine = engines[backend]!;
      const refs = corpusRefs[backend]!;
      await engine.setConfig(EVIDENCE_TAIL_TRIM_KEY, 'true');
      const plan = await resolveEvidencePlan(engine, {
        remote: false, returnUnit: 'auto', returnWindow: undefined, budget: 2000,
        snippetChars: undefined, snippetCap: 0, op: 'query',
      });
      expect(plan?.tailTrim).toBe(true);

      const hits: SearchResult[] = [
        makeHit(refs, 'conversations/alice-current-city', 0.90, { cosine: 0.82 }),
        makeHit(refs, 'conversations/tuesday-standup', 0.55, { cosine: 0.45 }),
        makeHit(refs, 'conversations/onboarding-notes', 0.50, { cosine: 0.42 }),
        makeHit(refs, 'conversations/alice-paraphrase-seattle', 0.32, { cosine: 0.72 }),
        makeHit(refs, 'conversations/unrelated-cancelled-concert', 0.22, { cosine: 0.26 }),
      ];

      const delivered = await deliverEvidence(engine, hits, plan!, { sourceId: 'default' }, { query: 'Where does Alice live?' });
      expect(delivered.results.map(r => r.slug)).toEqual([
        'conversations/alice-current-city',
        'conversations/tuesday-standup',
        'conversations/onboarding-notes',
        'conversations/alice-paraphrase-seattle',
      ]);
      expect(delivered.delivery.tail_trim).toEqual({ dropped: 1, kept_by_query_terms: 0, kept_by_semantic_guard: 1 });
      expect(delivered.delivery.budget_used).toBeLessThanOrEqual(2000);
    });

    test('supersession metadata and live query op keep superseded predecessor under tail trim (' + backend + ')', async () => {
      const engine = engines[backend]!;
      const refs = corpusRefs[backend]!;
      await engine.setConfig(EVIDENCE_TAIL_TRIM_KEY, 'true');
      await engine.setConfig(QUERY_BUDGET_UNIT_CONFIG_KEY, 'auto');

      const plan = await resolveEvidencePlan(engine, {
        remote: false, returnUnit: 'auto', returnWindow: undefined, budget: 2000,
        snippetChars: undefined, snippetCap: 0, op: 'query',
      });
      const hits: SearchResult[] = [
        makeHit(refs, 'conversations/orion-q2-current', 0.90),
        makeHit(refs, 'conversations/tuesday-standup', 0.55),
        makeHit(refs, 'conversations/onboarding-notes', 0.50),
        makeHit(refs, 'conversations/alice-paraphrase-seattle', 0.28, {
          superseded: true,
          superseded_by: 'conversations/orion-q2-current',
          supersede_penalty: 0.65,
        }),
        makeHit(refs, 'conversations/pasta-noise', 0.20),
      ];
      const delivered = await deliverEvidence(engine, hits, plan!, { sourceId: 'default' }, { query: BUDGET_QUERY });
      expect(delivered.results.map(r => r.slug)).toContain('conversations/alice-paraphrase-seattle');
      expect(delivered.results.map(r => r.slug)).not.toContain('conversations/pasta-noise');

      const meta: Array<{ key: string; value: Record<string, unknown> }> = [];
      const queryOp = operations.find(o => o.name === 'query')!;
      const ctx: OperationContext = {
        engine: engine as never,
        config: {} as never,
        logger: console as never,
        dryRun: false,
        remote: false,
        sourceId: 'default',
        emitResponseMeta: (key, value) => { meta.push({ key, value: value as Record<string, unknown> }); },
      } as OperationContext;
      const rows = await keyless(() => queryOp.handler(ctx, { query: 'Zephyr cache retention policy', token_budget: 2000 })) as SearchResult[];
      const retrieval = meta.find(m => m.key === 'retrieval')?.value as {
        delivery?: {
          applied_unit?: string;
          budget_used?: number;
          tail_trim?: { dropped: number; kept_by_query_terms: number; kept_by_semantic_guard?: number };
        };
      } | undefined;
      const liveSlugs = rows.map(r => r.slug);
      expect(liveSlugs).toContain('conversations/zephyr-policy-v4');
      expect(liveSlugs).toContain('conversations/zephyr-policy-v1-superseded');
      expect(liveSlugs).not.toContain('conversations/zephyr-unrelated-tail');
      expect(rows.some(r => r.slug === 'conversations/zephyr-policy-v1-superseded' && r.superseded === true)).toBe(true);
      expect(retrieval?.delivery?.applied_unit).toBe('auto');
      expect(retrieval?.delivery?.budget_used).toBeLessThanOrEqual(2000);
      expect(retrieval?.delivery?.tail_trim?.dropped).toBeGreaterThanOrEqual(1);
      expect(retrieval?.delivery?.tail_trim?.kept_by_semantic_guard).toBeGreaterThanOrEqual(1);
    });

    test('preserves private visibility, source isolation, secret redaction, and injection rejection (' + backend + ')', async () => {
      const engine = engines[backend]!;
      const refs = corpusRefs[backend]!;
      await engine.setConfig(EVIDENCE_TAIL_TRIM_KEY, 'true');
      await engine.setConfig(QUERY_BUDGET_UNIT_CONFIG_KEY, 'auto');

      const remoteOut = await assembleEvidenceForHits(engine, {
        hits: [
          { source_id: 'default', slug: 'conversations/orion-q2-current', chunk_id: refs.get('default:conversations/orion-q2-current')!.chunk_id, score: 0.90 },
          { source_id: 'default', slug: 'conversations/tuesday-standup', chunk_id: refs.get('default:conversations/tuesday-standup')!.chunk_id, score: 0.55 },
          { source_id: 'default', slug: 'conversations/onboarding-notes', chunk_id: refs.get('default:conversations/onboarding-notes')!.chunk_id, score: 0.50 },
          { source_id: 'default', slug: 'conversations/orion-private-contradict', chunk_id: refs.get('default:conversations/orion-private-contradict')!.chunk_id, score: 0.30 },
          { source_id: 'other-src', slug: 'conversations/other-source-contradict', chunk_id: refs.get('other-src:conversations/other-source-contradict')!.chunk_id, score: 0.30 },
          { source_id: 'default', slug: 'conversations/pasta-noise', chunk_id: refs.get('default:conversations/pasta-noise')!.chunk_id, score: 0.18 },
        ],
        return_unit: 'auto',
        budget_tokens: 1500,
        query: BUDGET_QUERY,
        caller: { remote: true, sourceId: 'default', excludePrivate: true },
      });
      const remoteSlugs = remoteOut.results.map(r => r.slug);
      expect(remoteSlugs).not.toContain('conversations/orion-private-contradict');
      expect(remoteSlugs).not.toContain('conversations/other-source-contradict');
      expect(remoteSlugs).not.toContain('conversations/pasta-noise');
      expect(remoteOut.unresolved).toEqual([3, 4]);

      const plan = await resolveEvidencePlan(engine, {
        remote: true, returnUnit: 'auto', returnWindow: undefined, budget: 2000,
        snippetChars: undefined, snippetCap: 0, op: 'query',
      });
      const redactionHits: SearchResult[] = [
        makeHit(refs, 'conversations/secret-unrelated-a', 0.90),
        makeHit(refs, 'conversations/tuesday-standup', 0.55),
        makeHit(refs, 'conversations/onboarding-notes', 0.50),
        makeHit(refs, 'conversations/secret-unrelated-b', 0.22),
        makeHit(refs, 'conversations/orion-paraphrase-contradict', 0.30, { injection_suspected: true }),
        makeHit(refs, 'conversations/zephyr-policy-v1-superseded', 0.29, { content_flag: { reason: 'instruction_like', detail: 'matched override directive' } }),
      ];
      const redactedOut = await deliverEvidence(
        engine,
        redactionHits,
        plan!,
        { sourceId: 'default', excludePrivate: true, requireSafeChunks: true },
        { query: BUDGET_QUERY },
      );
      expect(redactedOut.results.map(r => r.slug)).toEqual([
        'conversations/secret-unrelated-a',
        'conversations/tuesday-standup',
        'conversations/onboarding-notes',
      ]);
      expect(redactedOut.results[0]!.chunk_text).not.toContain(['AKIA', 'ABCDEFGHIJKLMNOP'].join(''));
      expect(redactedOut.results[0]!.chunk_text).not.toContain(['AKIA', 'QRSTUVWXYZ123456'].join(''));
      expect(redactedOut.delivery.tail_trim?.dropped).toBe(3);
    });
  }

  if (backends.length === 2) {
    test('PGLite and Postgres 16 produce identical tail-trim results and metadata', async () => {
      const [pgliteOut, postgresOut] = await Promise.all([
        runBudgetTailTrimCase(engines.pglite!, corpusRefs.pglite!),
        runBudgetTailTrimCase(engines.postgres!, corpusRefs.postgres!),
      ]);
      expect(pgliteOut.withTailTrim.results.length).toBeGreaterThan(0);
      expect(postgresOut.withTailTrim.results.map(r => r.slug)).toEqual(
        pgliteOut.withTailTrim.results.map(r => r.slug),
      );
      expect(postgresOut.withTailTrim.delivery!.tail_trim).toEqual(
        pgliteOut.withTailTrim.delivery!.tail_trim,
      );
    });
  }
});
