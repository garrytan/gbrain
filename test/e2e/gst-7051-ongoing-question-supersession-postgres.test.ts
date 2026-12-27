/**
 * Postgres 16 E2E twin of test/gst-7051-ongoing-question-supersession.test.ts.
 * Verifies Stage 1 Capture, Stage 2 Retrieval (local + remote confinement,
 * readable_by, self-edge, NFC Unicode), and Stage 3 Application on real Postgres 16.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { operationsByName, type OperationContext } from '../../src/core/operations.ts';
import { _resetSupersedeProbeForTests } from '../../src/core/search/hybrid.ts';
import { _resetPackCacheForTests } from '../../src/core/schema-pack/registry.ts';
import { _resetPackLocatorForTests } from '../../src/core/schema-pack/load-active.ts';
import { configureGateway, resetGateway, __setEmbedTransportForTests } from '../../src/core/ai/gateway.ts';
import { emptyHome, withEnv } from '../helpers/with-env.ts';
import { hasDatabase } from './helpers.ts';
import { persistencePostgresTemplate } from '../helpers/persistence-postgres.ts';

const d = hasDatabase() ? describe : describe.skip;
const PAGE_A = 'studies/2026-10-01-pipeline-depth-study';
const PAGE_B = 'decisions/2026-10-12-adaptive-pipeline-policy';
const PAGE_NEG = 'runbooks/cache-eviction-ttl';
const noopLogger = { info() {}, warn() {}, error() {}, debug() {} };

interface RecallItem {
  slug: string;
  title: string | null;
  chunk: string | null;
  superseded?: boolean;
  superseded_by?: string;
}

let template: Awaited<ReturnType<typeof persistencePostgresTemplate>>;
let engine: PostgresEngine;
let close: () => Promise<void>;
let sandboxHome: string;

function makeCtx(overrides?: Partial<OperationContext>): OperationContext {
  return {
    engine,
    config: { engine: 'postgres' },
    logger: noopLogger,
    dryRun: false,
    remote: false,
    sourceId: 'default',
    ...overrides,
  } as OperationContext;
}

d('GST-7051: Ongoing-question capture, retrieval, confinement & application (Postgres 16)', () => {
  beforeAll(async () => {
    sandboxHome = emptyHome();
    __setEmbedTransportForTests(null);
    configureGateway({ env: {} });
    template = await persistencePostgresTemplate(process.env.DATABASE_URL!);
  }, 120_000);

  afterAll(async () => {
    __setEmbedTransportForTests(null);
    resetGateway();
    await template.dispose();
  });

  beforeEach(async () => {
    ({ engine, close } = await template.clone());
    await engine.setConfig('search.track_retrieval', 'false');
    _resetSupersedeProbeForTests();
    _resetPackCacheForTests();
    _resetPackLocatorForTests();
  }, 60_000);

  afterEach(async () => {
    await close();
  });

  test('Stage 1 Capture, Stage 2 Retrieval (local + remote), Stage 3 Application, and negative control on Postgres 16', async () => {
    await withEnv({ GBRAIN_HOME: sandboxHome, GBRAIN_SCHEMA_PACK: 'gbrain-base' }, async () => {
      const putPage = operationsByName['put_page']!;
      const addLink = operationsByName['add_link']!;
      const recall = operationsByName['recall']!;
      const ctx = makeCtx();

      await putPage.handler(ctx, {
        slug: PAGE_A,
        content: `---\ntype: note\ntitle: Parallel Pipeline Depth Study\n---\n# Parallel Pipeline Depth Study\nObserved a 2.09x cost ratio under fixed concurrency depth 2 and originally recommended staying at fixed concurrency depth 2.`,
      });
      await putPage.handler(ctx, {
        slug: PAGE_B,
        content: `---\ntype: note\ntitle: Adaptive Pipeline Dispatch Policy\nsupersedes:\n  - "[[${PAGE_A}]]"\n---\n# Adaptive Pipeline Dispatch Policy\nSupersedes [[${PAGE_A}]] (2.09x fixed depth 2). Adopt adaptive dispatch depth, initially permitted up to 3 concurrent lanes. First rollout ran with 2 active candidates because eligible supply was insufficient. Unsuccessful transitions remain in the denominator; useful early defect detection is reported separately, and mismatched-denominator cost claims are rejected.`,
      });
      await putPage.handler(ctx, {
        slug: PAGE_NEG,
        content: `---\ntype: note\ntitle: Edge Cache Eviction TTL Runbook\n---\nCold edge cache entries use a static 900-second TTL with LRU eviction.`,
      });

      const links = await engine.executeRaw<{ from_slug: string; to_slug: string; link_type: string }>(`
        SELECT pf.slug AS from_slug, pt.slug AS to_slug, l.link_type
        FROM links l JOIN pages pf ON pf.id = l.from_page_id JOIN pages pt ON pt.id = l.to_page_id
        WHERE l.link_type = 'supersedes'
      `);
      expect(links).toEqual([{ from_slug: PAGE_B, to_slug: PAGE_A, link_type: 'supersedes' }]);

      // add_link accepts supersedes under gbrain-base
      const addRes = await addLink.handler(ctx, { from: PAGE_B, to: PAGE_A, link_type: 'supersedes' }) as { status?: string };
      expect(addRes.status).toBe('ok');

      for (const remote of [false, true] as const) {
        const out = await recall.handler(makeCtx({ remote }), {
          question: 'Should we stay at concurrency depth 2 because of the cost ratio?',
          limit: 10,
        }) as { results?: RecallItem[] };
        const results = out.results ?? [];
        expect(results[0]?.slug).toBe(PAGE_B);
        expect(results[0]?.superseded).toBeUndefined();
        const oldRow = results.find(r => r.slug === PAGE_A);
        expect(oldRow?.superseded).toBe(true);
        expect(oldRow?.superseded_by).toBe(PAGE_B);
        expect(results[0]?.chunk ?? '').toMatch(/initially permitted up to 3/i);
        expect(results[0]?.chunk ?? '').toMatch(/2 active candidates/i);
        expect(results[0]?.chunk ?? '').toMatch(/unsuccessful transitions remain in the denominator/i);

        const negOut = await recall.handler(makeCtx({ remote }), {
          question: 'What is our edge cache eviction TTL runbook?',
          limit: 10,
        }) as { results?: RecallItem[] };
        const negResults = negOut.results ?? [];
        expect(negResults[0]?.slug).toBe(PAGE_NEG);
        expect(negResults.some(r => r.slug === PAGE_B)).toBe(false);
      }
    });
  }, 60_000);

  test('Remote confinement (private + readable_by + owner-private), self-edge, and NFC Unicode on Postgres 16', async () => {
    await withEnv({ GBRAIN_HOME: sandboxHome, GBRAIN_SCHEMA_PACK: 'gbrain-base' }, async () => {
      const putPage = operationsByName['put_page']!;
      const recall = operationsByName['recall']!;
      const ctx = makeCtx();

      await putPage.handler(ctx, {
        slug: 'studies/open-pg-v1',
        content: '---\ntype: note\ntitle: Open PG V1\n---\nOpen Postgres baseline concurrency depth 2.',
      });
      await putPage.handler(ctx, {
        slug: 'decisions/restricted-pg-v2',
        content: `---\ntype: note\ntitle: Restricted PG V2\nreadable_by:\n  - "member:alice-example"\nsupersedes:\n  - "[[studies/open-pg-v1]]"\n---\nRestricted Postgres override.`,
      });
      await putPage.handler(ctx, {
        slug: 'decisions/private-pg-v2',
        content: `---\ntype: note\ntitle: Private PG V2\nvisibility: private\nsupersedes:\n  - "[[studies/open-pg-v1]]"\n---\nPrivate Postgres override.`,
      });
      await putPage.handler(ctx, {
        slug: 'questions/owner-pg-v2',
        content: `---\ntype: question\ntitle: Owner Private Question PG V2\nsupersedes:\n  - "[[studies/open-pg-v1]]"\n---\nOwner-private question override.`,
      });
      const remoteOut = await recall.handler(makeCtx({ remote: true }), {
        question: 'Open Postgres baseline concurrency depth 2',
        limit: 10,
      }) as { results?: RecallItem[] };
      const remoteResults = remoteOut.results ?? [];
      expect(remoteResults[0]?.slug).toBe('studies/open-pg-v1');
      expect(remoteResults[0]?.superseded).toBeUndefined();
      expect(remoteResults[0]?.superseded_by).toBeUndefined();
      expect(remoteResults.some(r => r.slug === 'decisions/restricted-pg-v2')).toBe(false);
      expect(remoteResults.some(r => r.slug === 'decisions/private-pg-v2')).toBe(false);
      expect(remoteResults.some(r => r.slug === 'questions/owner-pg-v2')).toBe(false);

      // Self-edge + NFC Unicode
      await putPage.handler(ctx, {
        slug: 'decisions/pg-self',
        content: `---\ntype: note\ntitle: PG Self\nsupersedes:\n  - "[[decisions/pg-self]]"\n---\nPG self-edge quorum test.`,
      });
      const selfCount = await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM links WHERE link_type='supersedes' AND from_page_id=to_page_id`);
      expect(selfCount[0]?.n).toBe(0);

      const nfcSlug = 'studies/caf\u00e9-pg-study';
      const nfdRef = 'studies/cafe\u0301-pg-study';
      const canonSlug = 'decisions/caf\u00e9-pg-policy';
      await putPage.handler(ctx, { slug: nfcSlug, content: '---\ntype: note\ntitle: Cafe PG Study\n---\nPostgres espresso depth 2 study.' });
      await putPage.handler(ctx, { slug: canonSlug, content: `---\ntype: note\ntitle: Cafe PG Policy\nsupersedes:\n  - "[[${nfdRef}]]"\n---\nPostgres adaptive espresso depth up to 3.` });
      const nfcOut = await recall.handler(makeCtx(), { question: 'Postgres espresso depth 2 study', limit: 10 }) as { results?: RecallItem[] };
      expect(nfcOut.results?.[0]?.slug).toBe(canonSlug);
      expect(nfcOut.results?.find(r => r.slug === nfcSlug)?.superseded).toBe(true);
    });
  }, 60_000);
});
