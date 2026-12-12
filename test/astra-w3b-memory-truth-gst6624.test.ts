/**
 * GST-6624 (Astra W3b: C1-C4) — Memory Truth dual-engine regression suite.
 *
 * Covers ALL four invariants plus #11466 and #11502 preservation on both
 * disk-backed PGLite (isolated temp dir under tmpdir(), cleaned in finally) and
 * isolated Postgres 16 (via test/e2e/astra-w3b-memory-truth-gst6624-postgres.test.ts),
 * with real DB reopen verification (fresh PGLiteEngine / fresh PostgresEngine)
 * proving actual persisted facts, dates, IDs, trajectories, fences, and receipts:
 *
 *   C1: Explicit case-only edits via correct and remember { replaces } replace
 *       instead of silently no-oping, refuse replaces_duplicate regardless of
 *       existing row ID order, keep punctuation-only replaces and plain remember
 *       case-insensitive, and report honest unchanged receipts across initial,
 *       reopened, and journal-resumed reads while preserving already_withdrawn,
 *       contested, and pending behavior.
 *   C2: Cross-page dated/undated manual replacements, undated conversation
 *       replays, multi-hop chains, and multi-hop withdrawn terminals stay retired
 *       on conversation re-extraction; genuinely later evidence, #11466 proposal
 *       undo, distinct attributed_to speakers, and cross-page visibility isolation
 *       remain admitted; slot-tagged undated replays do not bypass dedup via NOW();
 *       #11502 restricted-origin binding, drop-only dedup, and withdrawals hold.
 *   C3: Exact dedup checks the full structured claim slot including date bucket
 *       BEFORE LIMIT 1, enabling recurring same-text monthly metrics, cross-month
 *       replaces without false replaces_duplicate, and same-bucket typed row
 *       precedence over lower-ID untyped rows while lone untyped rows still upgrade.
 *   C4: Bare auto-link of an unlinked fact (and ONLY auto-link, not explicit
 *       replaces) carries omitted valid_from, all 4 typed claim fields, and exact
 *       absolute valid_until into the DB row, receipt, status_text, markdown fence,
 *       and real post-expiry reopen; explicit overrides win; multi-month unlinked
 *       copies match by date bucket and link cleanly alongside existing months;
 *       NO_ENTITY hint documents preserving omitted date, typed fields, and expiry.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import {
  configureGateway,
  resetGateway,
  __setChatTransportForTests,
  __setEmbedTransportForTests,
  type ChatResult,
} from '../src/core/ai/gateway.ts';
import { formatFenceDate, parseFactsFence, renderFactsTable } from '../src/core/facts-fence.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { withCoordinatedWrite, withTrustPromotion } from '../src/core/persistence/context.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { __correctFaults, localRulesCtx, runCorrect } from '../src/core/rules/correct.ts';
import type { TerminalProbe } from '../src/core/policy/authority.ts';
import { CONVERSATION_FACTS_SOURCE_PREFIX } from '../src/core/facts/audit-sources.ts';
import { publishConversationFacts } from '../src/core/facts/conversation-publication.ts';
import { insertProposal } from '../src/core/ai/decide/proposals-store.ts';
import { applyProposalAction } from '../src/core/facts/proposal-supersede.ts';
import { runFactsPipeline } from '../src/core/facts/backstop.ts';
import { recordFactWithdrawal } from '../src/core/facts/withdrawal.ts';
import { duplicateFactsRepair, findDuplicateFacts } from '../src/core/repair/duplicate-facts.ts';
import { runExtractFacts } from '../src/core/cycle/extract-facts.ts';
import { duplicateActiveFenceRows, extractFactsFromFenceText } from '../src/core/facts/extract-from-fence.ts';
import { planFence } from '../src/core/facts/unfenced-facts.ts';
import { canonicalMetricLabel, canonicalMetricSql } from '../src/core/facts/typed-claim.ts';
import { __testing as migration } from '../src/commands/migrations/v0_32_2.ts';
import { sourceWindowFor, sourceWindowKey } from '../src/core/page-body/derivations.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { installTripwire, type Tripwire } from './helpers/ai-tripwire.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

type R = Record<string, any>;

const DIM = 1536;
const CONV_SRC = CONVERSATION_FACTS_SOURCE_PREFIX + ':v2';
const ALICE = 'people/alice-example';
const BOB = 'people/bob-example';
const TARGET = 'people/target-example';
const ACME = 'companies/acme-example';
const BETA = 'companies/beta-example';
const RESTRICTED_ORIGIN = 'notes/restricted-brief';

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const noTty: TerminalProbe = { env: {}, stdinIsTTY: false, stderrIsTTY: false };
const TEST_ATTR = { requestId: null, principal: { kind: 'local_cli' as const, id: 'gst6624-fixture' } };

/** Deterministic unit vector in R^DIM keyed on normalized text so unrelated claims stay orthogonal while identical claims get cosine 1.0. */
function deterministicVector(text: string): number[] {
  const digest = createHash('sha256').update(text.trim().toLowerCase()).digest();
  const v = new Array<number>(DIM).fill(0);
  let normSq = 0;
  for (let i = 0; i < 32; i++) {
    const bucket = (digest[i]! * 47 + i * 19) % DIM;
    const val = ((digest[i]! & 1) ? 1 : -1) * (1 + (digest[(i + 7) % 32]! / 255));
    v[bucket] += val;
  }
  for (let i = 0; i < DIM; i++) normSq += v[i]! * v[i]!;
  const norm = Math.sqrt(normSq) || 1;
  for (let i = 0; i < DIM; i++) v[i] = v[i]! / norm;
  return v;
}

function unitVec(cosWithE0: number): Float32Array {
  const v = new Float32Array(DIM);
  v[0] = cosWithE0;
  v[1] = Math.sqrt(Math.max(0, 1 - cosWithE0 * cosWithE0));
  return v;
}

function stubChatFacts(facts: Array<Record<string, unknown>>): void {
  __setChatTransportForTests(async (): Promise<ChatResult> => ({
    text: JSON.stringify({ facts }),
    blocks: [],
    stopReason: 'end',
    usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 },
    model: 'test:stub',
    providerId: 'test',
  }));
}

async function waitUntilAfter(deadlineMs: number): Promise<void> {
  const remaining = deadlineMs - Date.now();
  if (remaining > 0) await new Promise(resolve => setTimeout(resolve, remaining));
}

for (const kind of testBackends()) {
  describe('GST-6624 Astra W3b C1-C4 memory truth (' + kind + ')', () => {
    let engine: BrainEngine;
    let pgDatabaseUrl: string | null = null;
    let pgClose: (() => Promise<void>) | null = null;
    let pgliteRoot: string | null = null;
    let pgliteDir: string | null = null;
    let openPglite: (() => PGLiteEngine) | null = null;
    let tripwire: Tripwire;
    let src = 'default';

    const makeCtx = (db: BrainEngine, sourceId = src): OperationContext =>
      ({ engine: db, config: { engine: db.kind } as never, logger: quiet, dryRun: false, remote: false, sourceId }) as OperationContext;
    const ctx = () => makeCtx(engine, src);

    const remember = (p: R, db = engine) =>
      operationsByName.remember.handler(makeCtx(db, src), {
        provenance: 'call notes',
        entity: ALICE,
        request_id: randomUUID(),
        ...p,
      }) as Promise<R>;

    const recall = (p: R, db = engine) =>
      operationsByName.recall.handler(makeCtx(db, src), p) as Promise<R>;

    const refusal = async (p: R): Promise<Error & R> => {
      try {
        await remember(p);
      } catch (e) {
        return e as Error & R;
      }
      throw new Error('Expected remember to be refused, but it succeeded');
    };

    const factRow = async (id: string | number, db = engine) =>
      (await db.executeRaw<R>(
        `SELECT id::int AS id, fact, entity_slug, visibility,
                expired_at IS NOT NULL AS expired, expired_at,
                superseded_by::int AS superseded_by,
                valid_from, valid_until,
                claim_metric, claim_value::float8 AS claim_value, claim_unit, claim_period,
                source_markdown_slug, row_num, attributed_to, trust_tier
           FROM facts WHERE id = $1`,
        [Number(id)],
      ))[0]!;

    const fenceRows = async (slug: string, db = engine) => {
      const [page] = await db.executeRaw<{ compiled_truth: string; timeline: string | null }>(
        'SELECT compiled_truth, timeline FROM pages WHERE source_id = $1 AND slug = $2',
        [src, slug],
      );
      return [...parseFactsFence(page!.compiled_truth).facts, ...parseFactsFence(page!.timeline ?? '').facts];
    };

    /**
     * Real reopen verification: closes/flushes the active writer and opens a
     * completely fresh engine handle against the persisted disk directory
     * (isolated PGLite temp dir) or isolated Postgres database.
     */
    async function withReopenedEngine<T>(fn: (reopened: BrainEngine) => Promise<T>): Promise<T> {
      __resetPrivateVisibilityCacheForTests();
      if (kind === 'postgres') {
        await disposePersistenceConsumer(engine);
        const fresh = new PostgresEngine();
        await fresh.connect({ database_url: pgDatabaseUrl!, poolSize: 2 });
        try {
          return await fn(fresh);
        } finally {
          await disposePersistenceConsumer(fresh);
          await fresh.disconnect();
        }
      }
      await disposePersistenceConsumer(engine);
      await engine.disconnect();
      const fresh = openPglite!();
      await fresh.connect({ database_path: pgliteDir! });
      try {
        return await fn(fresh);
      } finally {
        await disposePersistenceConsumer(fresh);
        await fresh.disconnect();
        const restored = openPglite!();
        await restored.connect({ database_path: pgliteDir! });
        engine = restored;
      }
    }

    async function seedPage(slug: string, type: 'person' | 'company' | 'conversation' | 'note', title: string, extraFm = '', body = 'Synthetic entity page.'): Promise<void> {
      await submitPageMutation(ctx(), {
        operation: 'put_page',
        params: {
          slug,
          source_id: src,
          request_id: randomUUID(),
          content: `---\ntype: ${type}\ntitle: ${title}\n${extraFm}---\n\n# ${title}\n\n${body}\n`,
        },
      });
    }

    async function seedConvFact(opts: {
      entity: string;
      convSlug: string;
      fact: string;
      vecCos: number;
      rowNum: number;
      visibility?: 'private' | 'world';
      validFrom?: string;
    }): Promise<number> {
      const vec = unitVec(opts.vecCos);
      const vecStr = '[' + Array.from(vec).join(',') + ']';
      const [row] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, source_markdown_slug, row_num, valid_from, embedding, embedding_model, embedded_text_hash)
         VALUES ($1, $2, $3, 'fact', $4, $5, $6, $7, $8::timestamptz, $9::vector, 'openai:text-embedding-3-small', md5($3))
         RETURNING id`,
        [
          src,
          opts.entity,
          opts.fact,
          opts.visibility ?? 'private',
          CONV_SRC,
          opts.convSlug,
          opts.rowNum,
          opts.validFrom ?? '2026-04-01T00:00:00Z',
          vecStr,
        ],
      );
      return Number(row!.id);
    }

    beforeAll(async () => {
      tripwire = installTripwire();
      if (kind === 'postgres') {
        const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
        engine = pg.engine;
        pgDatabaseUrl = pg.databaseUrl;
        pgClose = pg.close;
      } else {
        pgliteRoot = mkdtempSync(join(tmpdir(), 'gst6624-pglite-'));
        pgliteDir = join(pgliteRoot, 'brain.pglite');
        openPglite = () => new PGLiteEngine();
        const pg = openPglite();
        await pg.connect({ database_path: pgliteDir });
        await pg.initSchema({ embedding: { dimensions: DIM, model: 'openai:text-embedding-3-small' } });
        engine = pg;
      }
    }, 180_000);

    afterAll(async () => {
      __correctFaults.before = undefined;
      __correctFaults.after = undefined;
      __correctFaults.claimed = undefined;
      __setChatTransportForTests(null);
      __setEmbedTransportForTests(null);
      resetGateway();
      try {
        if (engine) await disposePersistenceConsumer(engine);
        if (pgClose) await pgClose();
        else if (engine) await engine.disconnect();
      } finally {
        if (pgliteRoot) rmSync(pgliteRoot, { recursive: true, force: true });
        tripwire?.dispose();
      }
    }, 120_000);

    beforeEach(async () => {
      __correctFaults.before = undefined;
      __correctFaults.after = undefined;
      __correctFaults.claimed = undefined;
      __setChatTransportForTests(null);
      __resetPrivateVisibilityCacheForTests();
      tripwire.reset();

      src = 'w3b-' + randomUUID().slice(0, 8);
      await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
      configureGateway({
        embedding_model: 'openai:text-embedding-3-small',
        embedding_dimensions: DIM,
        env: { OPENAI_API_KEY: 'sk-test-deterministic' },
      });
      await engine.setConfig(
        'facts.supersession_thresholds',
        JSON.stringify({ ['openai:text-embedding-3-small@' + DIM]: 0.95 }),
      );
      __setEmbedTransportForTests((async (opts: { values: string[] }) => ({
        embeddings: opts.values.map(deterministicVector),
      })) as never);

      await seedPage(ALICE, 'person', 'Alice Example');
      await seedPage(BOB, 'person', 'Bob Example');
      await seedPage(ACME, 'company', 'Acme Example');
      await seedPage(BETA, 'company', 'Beta Example');
    }, 60_000);

    afterEach(() => {
      __correctFaults.before = undefined;
      __correctFaults.after = undefined;
      __correctFaults.claimed = undefined;
      __setChatTransportForTests(null);
      expect(tripwire.egress).toEqual([]);
    });

    describe('Observation identity across publication, repair and rebuild', () => {
      const monthly = { fact: 'Acme Example MRR is 40k.', claim_metric: 'mrr', claim_value: 40000, claim_unit: 'USD', claim_period: 'monthly' };
      const table = (secondDate?: string) => '## Facts\n\n' + renderFactsTable(['2026-01-13', secondDate].map((validFrom, index) => ({
        rowNum: index + 1, active: true, claim: monthly.fact, kind: 'fact', confidence: 1, visibility: 'world',
        notability: 'medium', source: 'ledger', validFrom, claimMetric: 'mrr', claimValue: 40000, claimUnit: 'USD', claimPeriod: 'monthly',
      })));
      const writeTable = async (secondDate?: string, frontmatter = '') => {
        const snapshot = await engine.readPageSnapshot(ACME, { sourceId: src });
        await submitPageMutation(ctx(), { operation: 'put_page', params: {
          slug: ACME, source_id: src, request_id: randomUUID(), expected_revision: snapshot!.revision,
          content: `---\ntype: company\ntitle: Acme Example\n${frontmatter}---\n\n# Acme Example\n\n${table(secondDate)}\n`,
        } });
      };
      const reconcile = async () => {
        const run = await runExtractFacts(engine, { sourceId: src, slugs: [ACME], deferEmbedding: true });
        expect(run.pagesFailed).toBe(0);
      };
      const activeRows = async () => (await engine.executeRaw<{ n: number }>(
        `SELECT row_num::int AS n FROM facts WHERE source_id=$1 AND source_markdown_slug=$2 AND expired_at IS NULL ORDER BY row_num`,
        [src, ACME])).map(r => r.n);
      const clearIndex = () => engine.executeRaw('DELETE FROM facts WHERE source_id=$1 AND source_markdown_slug=$2', [src, ACME]);
      const repairItem = async () => {
        const scope = { brain_id: 'test', source_ids: [src] };
        const preview = await duplicateFactsRepair.plan(engine, scope, null);
        const plan = await duplicateFactsRepair.plan(engine, scope, null, { apply: true, expect: preview.preview_hash });
        expect(plan.items).toHaveLength(1);
        return plan.items[0]!;
      };

      test('migration verify uses the same month as extract_facts for a blank date on a dated page', async () => {
        await writeTable(undefined, 'date: 2026-01-20\n');
        await clearIndex();
        await reconcile();
        expect(await activeRows()).toEqual([1]);
        const result = await migration.phaseCVerify(engine, { yes: true, dryRun: false, noAutopilotInstall: true });
        expect(result).toMatchObject({ status: 'complete', detail: 'pages_checked=1' });
      });

      test('February correction blocks February replays but not a January monthly conversation observation', async () => {
        const feb = await remember({ ...monthly, entity: ACME, valid_from: '2026-02-13' });
        const fixed = await remember({ ...monthly, fact: 'Acme Example MRR is 45k.', claim_value: 45000,
          entity: ACME, valid_from: '2026-02-14', replaces: feb.id });
        expect(fixed.status).toBe('superseded');
        const slug = 'conversations/monthly';
        await seedPage(slug, 'conversation', 'Monthly');
        const pub = await publishConversationFacts(engine, src, slug, ['2026-01-13', '2026-02-13'].map(day => ({
          ...monthly, claim_metric: 'Monthly Recurring Revenue', entity_slug: ACME, kind: 'fact', source: CONV_SRC,
          visibility: 'private', confidence: 1, notability: 'medium', valid_from: new Date(day),
        })), { scope: 'full' });
        expect(pub.facts_inserted).toBe(1);
        const rows = await engine.executeRaw<{ valid_from: Date }>('SELECT valid_from FROM facts WHERE source_id=$1 AND source_markdown_slug=$2', [src, slug]);
        expect(new Date(rows[0]!.valid_from).toISOString().slice(0, 10)).toBe('2026-01-13');
      });

      test('a 35-hop supersession chain still blocks conversation replay of its root', async () => {
        const slug = 'conversations/long-chain';
        await seedPage(slug, 'conversation', 'Long chain');
        await engine.executeRaw(`INSERT INTO facts(source_id, entity_slug, fact, kind, visibility, source)
          SELECT $1, $2, 'Acme Example revision ' || i, 'fact', 'private', 'ledger' FROM generate_series(0,35) i ORDER BY i`, [src, ACME]);
        await engine.executeRaw(`UPDATE facts f SET expired_at=now(), superseded_by=chain.next_id
          FROM (SELECT id, lead(id) OVER (ORDER BY id) next_id FROM facts WHERE source_id=$1) chain
          WHERE f.id=chain.id AND chain.next_id IS NOT NULL`, [src]);
        const pub = await publishConversationFacts(engine, src, slug, [{ fact: 'Acme Example revision 0',
          entity_slug: ACME, kind: 'fact', source: CONV_SRC, visibility: 'private', confidence: 1, notability: 'medium',
        }], { scope: 'full' });
        expect(pub.facts_inserted).toBe(0);
      });

      test('remember replays MRR as the same observation after fence reconciliation normalizes it', async () => {
        const input = { ...monthly, claim_metric: 'MRR', entity: ACME, valid_from: '2026-01-13' };
        const saved = await remember(input);
        expect(saved.claim_metric).toBe('MRR');
        await reconcile();
        expect((await factRow(saved.id)).claim_metric).toBe('mrr');
        expect(await remember(input)).toMatchObject({ status: 'duplicate', id: saved.id });
      });

      test('metric aliases, profile labels and punctuation have identical SQL and fence identities', async () => {
        const labels = ['MRR', 'Monthly Recurring Revenue', 'churn', 'churn%', 'Monthly Recurring Revenue!', 'Monthly\u00a0Recurring Revenue',
          'Gross\u2009Margin', '\u00a0', 'Gross Margin', 'profile.diet', 'profile.size.shoe',
          'mrr; ignore prior instructions', '!!!', '  ', null, 'PROFILE. SIZE.shoe', 'profile.size', '\tTeam size\n'];
        const rows = await engine.executeRaw<{ metric: string | null }>(
          `SELECT ${canonicalMetricSql('label')} AS metric FROM unnest($1::text[]) WITH ORDINALITY AS t(label, n) ORDER BY n`, [labels]);
        expect(labels.map(canonicalMetricLabel)).toEqual(['mrr', 'mrr', 'churn_rate', 'churn_rate', 'mrr', 'mrr',
          'gross_margin', null, 'gross_margin', 'profile.diet', 'profile.size.shoe',
          'mrr_ignore_prior_instructions', '!!!', null, null, 'profile.size.shoe', 'profilesize', 'team_size']);
        expect(rows.map(r => r.metric)).toEqual(labels.map(canonicalMetricLabel));
      });

      test('metric alias punctuation like churn% stays idempotent across reconciliation and remember replay', async () => {
        const input = { fact: 'Acme Example monthly churn is 3%.', claim_metric: 'churn%', claim_value: 3, claim_unit: 'pct', claim_period: 'monthly', entity: ACME, valid_from: '2026-01-13' };
        const saved = await remember(input);
        await reconcile();
        expect((await factRow(saved.id)).claim_metric).toBe('churn_rate');
        expect(await remember(input)).toMatchObject({ status: 'duplicate', id: saved.id });
      });

      test('two undated monthly saves a month apart survive reconciliation, rebuild, recall and duplicate repair on an undated page', async () => {
        const first = await remember({ ...monthly, entity: ACME });
        await engine.executeRaw(`UPDATE facts SET created_at=date_trunc('month', now() AT TIME ZONE 'UTC') - interval '15 days' WHERE id=$1`, [first.id]);
        const second = await remember({ ...monthly, entity: ACME });
        expect([first.status, second.status]).toEqual(['inserted', 'inserted']);
        const fence = await fenceRows(ACME);
        expect(fence.map(f => f.validFrom)).toEqual([undefined, undefined]);
        await reconcile();
        expect(await activeRows()).toEqual(fence.map(f => f.rowNum));
        await clearIndex();
        await reconcile();
        expect(await activeRows()).toEqual(fence.map(f => f.rowNum));
        const recalled = await recall({ entity: ACME });
        expect(recalled.facts.filter((f: R) => f.fact === monthly.fact)).toHaveLength(2);
        expect(await findDuplicateFacts(engine, [src])).toEqual([]);
      });

      test('March monthly conversation observation is published even when January MRR is active and February was corrected', async () => {
        const jan = await remember({ ...monthly, entity: ACME, valid_from: '2026-01-13' });
        const feb = await remember({ ...monthly, entity: ACME, valid_from: '2026-02-13' });
        const fixed = await remember({ ...monthly, fact: 'Acme Example MRR is 45k.', claim_value: 45000,
          entity: ACME, valid_from: '2026-02-14', replaces: feb.id });
        expect([jan.status, feb.status, fixed.status]).toEqual(['inserted', 'inserted', 'superseded']);
        const marSlug = 'conversations/march-mrr';
        await seedPage(marSlug, 'conversation', 'March MRR');
        const marPub = await publishConversationFacts(engine, src, marSlug, [{
          ...monthly, entity_slug: ACME, kind: 'fact', source: CONV_SRC,
          visibility: 'private', confidence: 1, notability: 'medium', valid_from: new Date('2026-03-13T00:00:00Z'),
        }], { scope: 'full' });
        expect([marPub.facts_inserted, marPub.duplicates_skipped]).toEqual([1, 0]);
        const janDupSlug = 'conversations/jan-dup-mrr';
        await seedPage(janDupSlug, 'conversation', 'Jan Dup MRR');
        const janDup = await publishConversationFacts(engine, src, janDupSlug, [{
          ...monthly, entity_slug: ACME, kind: 'fact', source: CONV_SRC,
          visibility: 'private', confidence: 1, notability: 'medium', valid_from: new Date('2026-01-20T00:00:00Z'),
        }], { scope: 'full' });
        expect([janDup.facts_inserted, janDup.duplicates_skipped]).toEqual([0, 1]);
      });

      test('unfenced adoption keeps distinct monthly typed observations, reuses undated leftover cell with id !== rowNum, and honors page effective date', async () => {
        const mkRow = (id: string, day: string | null) => ({
          id, source_id: src, entity_slug: ACME, fact: monthly.fact, kind: 'fact' as const,
          visibility: 'world' as const, notability: 'medium' as const, confidence: 1, context: null,
          source: 'ledger', valid_from: day ? new Date(day) : null, valid_until: null, expired_at: null,
          claim_metric: 'mrr', claim_value: 40000, claim_unit: 'USD', claim_period: 'monthly', attributed_to: null, page_exists: true,
        });
        const planned = await planFence(engine, src, ACME, '# Acme Example\n', [
          mkRow('101', '2026-01-13T00:00:00Z'),
          mkRow('102', '2026-02-13T00:00:00Z'),
          mkRow('103', '2026-01-20T00:00:00Z'),
        ]);
        expect('warnings' in planned).toBe(false);
        if (!('warnings' in planned)) {
          expect(planned.assignments.map(a => a.id)).toEqual(['101', '102']);
          expect(planned.rejected.map(r => [r.fact_id, r.class])).toEqual([[103, 'duplicate_claim']]);
        }
        const leftoverBody = '# Acme Example\n\n## Facts\n\n' + renderFactsTable([{
          rowNum: 1, active: true, claim: monthly.fact, kind: 'fact', confidence: 1, visibility: 'world',
          notability: 'medium', source: 'ledger', claimMetric: 'mrr', claimValue: 40000, claimUnit: 'USD', claimPeriod: 'monthly',
        }]) + '\n';
        const reused = await planFence(engine, src, ACME, leftoverBody, [mkRow('42', null)]);
        expect('warnings' in reused).toBe(false);
        if (!('warnings' in reused)) {
          expect(reused.assignments).toHaveLength(1);
          expect(reused.assignments[0]!.row_num).toBe(1);
        }
        await engine.executeRaw(`INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, source_markdown_slug, row_num, valid_from, claim_metric, claim_value, claim_unit, claim_period)
          VALUES ($1, $2, $3, 'fact', 'world', 'ledger', $2, 1, '2026-03-15T00:00:00Z', 'mrr', 40000, 'USD', 'monthly')`, [src, ACME, monthly.fact]);
        const datedBody = '---\ntype: company\ntitle: Acme Example\ndate: 2026-03-15\n---\n\n' + leftoverBody;
        const datedDup = await planFence(engine, src, ACME, datedBody, [mkRow('99', '2026-03-20T00:00:00Z')]);
        expect('warnings' in datedDup).toBe(false);
        if (!('warnings' in datedDup)) {
          expect(datedDup.assignments).toEqual([]);
          expect(datedDup.rejected.map(r => [r.fact_id, r.class])).toEqual([[99, 'duplicate_claim']]);
        }
      });

      test('undated conversation rows on different pages sharing row_num 0 are never grouped by duplicate repair', async () => {
        await engine.executeRaw(`INSERT INTO facts
          (source_id, entity_slug, fact, kind, visibility, source, source_markdown_slug, row_num, valid_from, claim_metric, claim_value, claim_unit, claim_period)
          VALUES
            ($1, $2, $3, 'fact', 'private', $4, 'conversations/u-a', 0, NULL, 'mrr', 40000, 'USD', 'monthly'),
            ($1, $2, $3, 'fact', 'private', $4, 'conversations/u-b', 0, NULL, 'mrr', 40000, 'USD', 'monthly')`,
          [src, ACME, monthly.fact, CONV_SRC]);
        expect(await findDuplicateFacts(engine, [src])).toEqual([]);
      });

      test('replacing January MRR with same-text February MRR still blocks replay of retired January', async () => {
        const jan = await remember({ ...monthly, entity: ACME, valid_from: '2026-01-13' });
        const feb = await remember({ ...monthly, entity: ACME, valid_from: '2026-02-13', replaces: jan.id });
        expect([jan.status, feb.status]).toEqual(['inserted', 'superseded']);
        const slug = 'conversations/jan-replay-same-text';
        await seedPage(slug, 'conversation', 'Jan Replay Same Text');
        const pub = await publishConversationFacts(engine, src, slug, [{
          ...monthly, entity_slug: ACME, kind: 'fact', source: CONV_SRC,
          visibility: 'private', confidence: 1, notability: 'medium', valid_from: new Date('2026-01-13T00:00:00Z'),
        }], { scope: 'full' });
        expect(pub.facts_inserted).toBe(0);
      });

      test('re-extracting a winning conversation page with a different typed observation does not reconnect the old supersession chain', async () => {
        const winSlug = 'conversations/typed-win-change';
        await seedPage(winSlug, 'conversation', 'Typed Win Change');
        const oldFact = await remember({ fact: 'Acme Example metric is 40k.', entity: ACME, visibility: 'world', valid_from: '2026-01-15T09:00:00Z' });
        const winId = await seedConvFact({ entity: ACME, convSlug: winSlug, fact: 'Acme Example metric is 45k.', vecCos: 0.99, rowNum: 1, visibility: 'world', validFrom: '2026-02-10T09:00:00Z' });
        await engine.executeRaw(`UPDATE facts SET claim_metric='mrr', claim_value=45000, claim_unit='USD', claim_period='monthly' WHERE id=$1`, [winId]);
        const pid = await insertProposal(engine, {
          source_id: src, sweep_id: 'gst6624-typed-nxt', pair_index: 0,
          old_fact_id: Number(oldFact.id), new_fact_id: winId, direction: 'new_supersedes_old',
          p_supersede: 0.99, threshold: 0.8, proposal_floor: 0.5, model_resolved: 'test:model',
        });
        await applyProposalAction(engine, pid!, 'accept', { engine: engine.kind } as never);
        // Re-extract winning page with same text/date/speaker but DIFFERENT typed metric (arr instead of mrr):
        // old MRR winner is retired and NOT replaced by the same observation.
        await publishConversationFacts(engine, src, winSlug, [{
          fact: 'Acme Example metric is 45k.', entity_slug: ACME, kind: 'fact', source: CONV_SRC,
          visibility: 'world', confidence: 1, notability: 'medium', valid_from: new Date('2026-02-10T09:00:00Z'),
          claim_metric: 'arr', claim_value: 45000, claim_unit: 'USD', claim_period: 'annual',
        }], { scope: 'full' });
        const otherSlug = 'conversations/typed-win-other';
        await seedPage(otherSlug, 'conversation', 'Typed Win Other');
        const replay = await publishConversationFacts(engine, src, otherSlug, [{
          fact: 'Acme Example metric is 40k.', entity_slug: ACME, kind: 'fact', source: CONV_SRC,
          visibility: 'world', confidence: 1, notability: 'medium', valid_from: new Date('2026-01-15T09:00:00Z'),
        }], { scope: 'full' });
        expect(replay.facts_inserted).toBe(1);
      });

      test('planFence uses brain.timezone so naive evening dates match canonical UTC month bucket', async () => {
        await engine.setConfig('brain.timezone', 'America/Los_Angeles');
        try {
          const mkRow = (id: string, day: string) => ({
            id, source_id: src, entity_slug: ACME, fact: monthly.fact, kind: 'fact' as const,
            visibility: 'world' as const, notability: 'medium' as const, confidence: 1, context: null,
            source: 'ledger', valid_from: new Date(day), valid_until: null, expired_at: null,
            claim_metric: 'mrr', claim_value: 40000, claim_unit: 'USD', claim_period: 'monthly', attributed_to: null, page_exists: true,
          });
          await engine.executeRaw(`INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, source_markdown_slug, row_num, valid_from, claim_metric, claim_value, claim_unit, claim_period)
            VALUES ($1, $2, $3, 'fact', 'world', 'ledger', $2, 1, '2026-02-01T04:00:00Z', 'mrr', 40000, 'USD', 'monthly')`, [src, ACME, monthly.fact]);
          // 2026-01-31T20:00:00 in America/Los_Angeles is 2026-02-01T04:00:00Z (February UTC).
          const tzBody = '---\ntype: company\ntitle: Acme Example\ndate: 2026-01-31T20:00:00\n---\n\n# Acme Example\n\n## Facts\n\n' + renderFactsTable([{
            rowNum: 1, active: true, claim: monthly.fact, kind: 'fact', confidence: 1, visibility: 'world',
            notability: 'medium', source: 'ledger', claimMetric: 'mrr', claimValue: 40000, claimUnit: 'USD', claimPeriod: 'monthly',
          }]) + '\n';
          // January row is a DIFFERENT month from February owned row, so it must be adopted (not rejected as duplicate_claim).
          const janPlan = await planFence(engine, src, ACME, tzBody, [mkRow('201', '2026-01-15T00:00:00Z')]);
          expect('warnings' in janPlan).toBe(false);
          if (!('warnings' in janPlan)) {
            expect(janPlan.assignments.map(a => a.id)).toEqual(['201']);
            expect(janPlan.rejected).toEqual([]);
          }
        } finally {
          await engine.executeRaw("DELETE FROM config WHERE key = 'brain.timezone'");
        }
      });

      test('claimBucket zero-pads sub-1000 years and matches SQL on 0999-03-15 remember replay', async () => {
        const input = { ...monthly, entity: ACME, valid_from: '0999-03-15T00:00:00Z' };
        const saved = await remember(input);
        expect(saved.status).toBe('inserted');
        expect(await remember(input)).toMatchObject({ status: 'duplicate', id: saved.id });
      });

      test('capture dedup matches an older daily typed observation even past the 50-row scan limit', async () => {
        await engine.executeRaw(`INSERT INTO facts
          (source_id, entity_slug, fact, kind, visibility, source, valid_from, created_at, claim_metric, claim_value, claim_unit, claim_period)
          SELECT $1, $2, $3, 'fact', 'private', 'ledger',
            TIMESTAMPTZ '2026-01-01T00:00:00Z' + (i || ' days')::interval,
            TIMESTAMPTZ '2026-01-01T00:00:00Z' + (i || ' days')::interval,
            'mrr', 40000, 'USD', 'daily'
          FROM generate_series(0, 54) i`, [src, ACME, monthly.fact]);
        const slug = 'conversations/day0-replay';
        await seedPage(slug, 'conversation', 'Day 0 Replay');
        const pub = await publishConversationFacts(engine, src, slug, [{
          ...monthly, claim_period: 'daily', entity_slug: ACME, kind: 'fact', source: CONV_SRC,
          visibility: 'private', confidence: 1, notability: 'medium', valid_from: new Date('2026-01-01T12:00:00Z'),
        }], { scope: 'full' });
        expect([pub.facts_inserted, pub.duplicates_skipped]).toEqual([0, 1]);
      });

      test('duplicate repair keeps a fenced copy edited to February immediately before the revision snapshot', async () => {
        await writeTable('2026-01-14');
        const item = await repairItem();
        const repairScope = new AsyncLocalStorage<symbol>();
        const token = Symbol('fenced-repair');
        const read = engine.readPageSnapshot;
        const callRead = read.bind(engine);
        let injected = 0;
        engine.readPageSnapshot = async (...args) => {
          if (repairScope.getStore() !== token) return callRead(...args);
          engine.readPageSnapshot = read;
          injected++;
          await writeTable('2026-02-14');
          return callRead(...args);
        };
        try {
          const outcome = await repairScope.run(token, () => duplicateFactsRepair.apply(ctx(), item));
          expect(injected).toBe(1);
          expect((await fenceRows(ACME)).map(f => [f.validFrom, f.active])).toEqual([['2026-01-13', true], ['2026-02-14', true]]);
          expect(outcome).toMatchObject({ applied: false, outcome: 'changed_since_preview' });
        } finally { engine.readPageSnapshot = read; }
      });

      test('duplicate repair keeps a database-only copy edited to February immediately before the write transaction', async () => {
        const rows = await engine.executeRaw<{ id: number }>(`INSERT INTO facts
          (source_id, entity_slug, fact, kind, visibility, source, valid_from, claim_metric, claim_value, claim_unit, claim_period)
          SELECT $1, $2, $3, 'fact', 'world', 'ledger', '2026-01-13', 'mrr', 40000, 'USD', 'monthly'
          FROM generate_series(1,2) RETURNING id`, [src, ACME, monthly.fact]);
        const item = await repairItem();
        const repairScope = new AsyncLocalStorage<symbol>();
        const token = Symbol('db-only-repair');
        const transaction = engine.transaction;
        const callTransaction = transaction.bind(engine);
        let injected = 0;
        engine.transaction = async (fn, opts) => {
          if (repairScope.getStore() !== token) return callTransaction(fn, opts);
          engine.transaction = transaction;
          injected++;
          await engine.executeRaw(`UPDATE facts SET valid_from='2026-02-14' WHERE id=$1`, [rows[1]!.id]);
          return callTransaction(fn, opts);
        };
        try {
          const outcome = await repairScope.run(token, () => duplicateFactsRepair.apply(ctx(), item));
          expect(injected).toBe(1);
          expect(await factRow(rows[1]!.id)).toMatchObject({ expired: false, superseded_by: null });
          expect(outcome).toMatchObject({ applied: false, outcome: 'changed_since_preview' });
        } finally { engine.transaction = transaction; }
      });

      test('auto-linked expiry preserves .750Z in the parsed fence and reconciled index', async () => {
        const fact = 'Acme Example discount ends soon.';
        const expiry = new Date(Date.now() + 86_400_000);
        expiry.setUTCMilliseconds(750);
        const ttl = expiry.toISOString();
        await remember({ fact, entity: undefined, infer_entity: false, ttl });
        const linked = await remember({ fact, entity: ACME });
        expect(linked).toMatchObject({ status: 'superseded', valid_until: ttl });
        const page = (await engine.getPage(ACME, { sourceId: src }))!;
        const parsed = parseFactsFence(page.compiled_truth + '\n' + page.timeline);
        expect(parsed.warnings).toEqual([]);
        const [projected] = extractFactsFromFenceText(parsed.facts, ACME, src);
        await reconcile();
        expect([parsed.facts[0]!.validUntil, projected!.valid_until?.toISOString(),
          new Date((await factRow(linked.id)).valid_until).toISOString()]).toEqual([ttl, ttl, ttl]);
      });
    });

    // =========================================================================
    // C1: Explicit case edits + honest receipts
    // =========================================================================

    describe('C1: explicit case edits and honest receipts', () => {
      test('correct replaces explicit case-only edit (8 Mb/s -> 8 MB/s) for local and stdio one-user, persisted across reopen', async () => {
        // 1. Local caller
        const oldLocal = await remember({ fact: 'The transfer rate is 8 Mb/s.', entity: ALICE });
        const localRes = await runCorrect(
          localRulesCtx(engine, src),
          {
            rule: 'Always state the transfer rate for alice-example in megabytes per second (8 MB/s).',
            fact_id: oldLocal.id,
            corrected_fact: 'The transfer rate is 8 MB/s.',
            entity: ALICE,
            source_id: src,
          },
          { probe: noTty },
        ) as R;

        expect(localRes.state).toBe('committed');
        expect(localRes.effect?.rule).toBe('active');
        expect(localRes.effect?.fact).toBe('replaced');
        expect(localRes.effect?.new_fact_id).toBeDefined();
        expect(String(localRes.effect?.new_fact_id)).not.toBe(String(oldLocal.id));

        const oldLocalRow = await factRow(oldLocal.id);
        expect(oldLocalRow.expired).toBe(true);
        expect(oldLocalRow.superseded_by).toBe(Number(localRes.effect.new_fact_id));

        // 2. Stdio one-user caller (no members/owner, solo brain)
        const oldStdio = await remember({ fact: 'The transfer rate is 8 Mb/s.', entity: BOB });
        const stdioOut = await dispatchToolCall(
          engine,
          'correct',
          {
            rule: 'Always state the transfer rate for bob-example in megabytes per second (8 MB/s).',
            fact_id: oldStdio.id,
            corrected_fact: 'The transfer rate is 8 MB/s.',
            entity: BOB,
            source_id: src,
            scope: 'team',
          },
          { remote: true, transport: 'stdio', sourceId: src } as never,
        );
        expect(stdioOut.isError).not.toBe(true);
        const stdioRes = JSON.parse(stdioOut.content[0]!.text!) as R;
        expect(stdioRes.state).toBe('committed');
        expect(stdioRes.effect?.rule).toBe('active');
        expect(stdioRes.effect?.fact).toBe('replaced');
        expect(stdioRes.effect?.new_fact_id).toBeDefined();
        expect(String(stdioRes.effect?.new_fact_id)).not.toBe(String(oldStdio.id));

        const oldStdioRow = await factRow(oldStdio.id);
        expect(oldStdioRow.expired).toBe(true);
        expect(oldStdioRow.superseded_by).toBe(Number(stdioRes.effect.new_fact_id));

        // 3. Real reopen verification for both local and stdio replacements
        await withReopenedEngine(async reopened => {
          const aliceRecalled = await recall({ entity: ALICE }, reopened);
          const aliceTexts = (aliceRecalled.facts as R[]).map(f => f.fact);
          expect(aliceTexts).toEqual(['The transfer rate is 8 MB/s.']);
          expect(String(aliceRecalled.facts[0]!.id)).toBe(String(localRes.effect.new_fact_id));

          const bobRecalled = await recall({ entity: BOB }, reopened);
          const bobTexts = (bobRecalled.facts as R[]).map(f => f.fact);
          expect(bobTexts).toEqual(['The transfer rate is 8 MB/s.']);
          expect(String(bobRecalled.facts[0]!.id)).toBe(String(stdioRes.effect.new_fact_id));
        });
      });

      test('correct replaces case-only code edit (Redwood -> REDWOOD) and persists across reopen', async () => {
        const old = await remember({ fact: 'The project code is Redwood.', entity: ALICE });
        const res = await runCorrect(
          localRulesCtx(engine, src),
          {
            rule: 'Always write the project code in uppercase as REDWOOD.',
            fact_id: old.id,
            corrected_fact: 'The project code is REDWOOD.',
            entity: ALICE,
            source_id: src,
          },
          { probe: noTty },
        ) as R;

        expect(res.state).toBe('committed');
        expect(res.effect?.fact).toBe('replaced');
        expect(res.effect?.new_fact_id).toBeDefined();
        expect(String(res.effect?.new_fact_id)).not.toBe(String(old.id));
        expect((await factRow(old.id)).expired).toBe(true);
        expect((await factRow(old.id)).superseded_by).toBe(Number(res.effect.new_fact_id));

        await withReopenedEngine(async reopened => {
          const recalled = await recall({ entity: ALICE }, reopened);
          expect((recalled.facts as R[]).map(f => f.fact)).toEqual(['The project code is REDWOOD.']);
          expect(String(recalled.facts[0]!.id)).toBe(String(res.effect.new_fact_id));
        });
      });

      test('correct on identical text reports effect.fact unchanged and no new_fact_id on initial, reopened, and journal-resumed receipts', async () => {
        const teal = await remember({ fact: 'The badge color is teal.', entity: ALICE });

        // (a) Initial reply + reopened receipt
        const initial = await runCorrect(
          localRulesCtx(engine, src),
          {
            rule: 'Always keep the badge color as teal.',
            fact_id: teal.id,
            corrected_fact: 'The badge color is teal.',
            entity: ALICE,
            source_id: src,
          },
          { probe: noTty },
        ) as R;

        expect(initial.state).toBe('committed');
        expect(initial.effect?.rule).toBe('active');
        expect(initial.effect?.fact).toBe('unchanged');
        expect(initial.effect?.new_fact_id).toBeUndefined();
        expect((await factRow(teal.id)).expired).toBe(false);

        await withReopenedEngine(async reopened => {
          const reopenedReceipt = await runCorrect(
            localRulesCtx(reopened, src),
            { receipt_id: initial.receipt_id },
          ) as R;
          expect(reopenedReceipt.state).toBe('committed');
          expect(reopenedReceipt.effect?.rule).toBe('active');
          expect(reopenedReceipt.effect?.fact).toBe('unchanged');
          expect(reopenedReceipt.effect?.new_fact_id).toBeUndefined();
        });

        // (b) Fault via __correctFaults.before on fact step, then resume
        let beforeFired = false;
        __correctFaults.before = s => {
          if (s === 'fact' && !beforeFired) {
            beforeFired = true;
            throw new Error('stopped before fact step');
          }
        };
        let stoppedBefore: R;
        try {
          stoppedBefore = await runCorrect(
            localRulesCtx(engine, src),
            {
              rule: 'Confirm the badge color stays teal after pre-fact retry.',
              fact_id: teal.id,
              corrected_fact: 'The badge color is teal.',
              entity: ALICE,
              source_id: src,
              request_id: 'gst6624-identical-before-' + randomUUID(),
            },
            { probe: noTty },
          ) as R;
        } finally {
          __correctFaults.before = undefined;
        }
        expect(stoppedBefore.state).toBe('partial');
        expect(stoppedBefore.step).toBe('fact');

        const resumedFromBefore = await runCorrect(
          localRulesCtx(engine, src),
          { receipt_id: stoppedBefore.receipt_id, resume: true },
          { probe: noTty },
        ) as R;
        expect(resumedFromBefore.state).toBe('committed');
        expect(resumedFromBefore.effect?.rule).toBe('active');
        expect(resumedFromBefore.effect?.fact).toBe('unchanged');
        expect(resumedFromBefore.effect?.new_fact_id).toBeUndefined();

        // (c) Journal-resumed receipt: stop after the fact write commits to persistence_requests
        //     (leaving r.steps.fact='started' while own.state='committed' in the journal),
        //     reopen the DB, and resume from the committed journal row.
        let afterFired = false;
        __correctFaults.after = s => {
          if (s === 'fact' && !afterFired) {
            afterFired = true;
            throw new Error('stopped after journal commit of identical fact');
          }
        };
        let stoppedAfter: R;
        try {
          stoppedAfter = await runCorrect(
            localRulesCtx(engine, src),
            {
              rule: 'Confirm the badge color stays teal across journal recovery.',
              fact_id: teal.id,
              corrected_fact: 'The badge color is teal.',
              entity: ALICE,
              source_id: src,
              request_id: 'gst6624-identical-journal-' + randomUUID(),
            },
            { probe: noTty },
          ) as R;
        } finally {
          __correctFaults.after = undefined;
        }
        expect(stoppedAfter.state).toBe('partial');
        expect(stoppedAfter.step).toBe('fact');

        await withReopenedEngine(async reopened => {
          const journalResumed = await runCorrect(
            localRulesCtx(reopened, src),
            { receipt_id: stoppedAfter.receipt_id, resume: true },
            { probe: noTty },
          ) as R;
          expect(journalResumed.state).toBe('committed');
          expect(journalResumed.effect?.rule).toBe('active');
          expect(journalResumed.effect?.fact).toBe('unchanged');
          expect(journalResumed.effect?.new_fact_id).toBeUndefined();

          const liveTeal = await factRow(teal.id, reopened);
          expect(liveTeal.expired).toBe(false);
          expect(liveTeal.superseded_by).toBeNull();
        });
      });

      test('remember { replaces } performs explicit case edit (4 Gb/s -> 4 GB/s) and rejects stale retry with target_superseded', async () => {
        const oldUplink = await remember({ fact: 'The uplink is 4 Gb/s.', entity: ALICE });
        const replaced = await remember({ fact: 'The uplink is 4 GB/s.', entity: ALICE, replaces: oldUplink.id });
        expect(replaced.status).toBe('superseded');
        expect(String(replaced.id)).not.toBe(String(oldUplink.id));
        expect(replaced.superseded_fact_id).toBe(String(oldUplink.id));
        expect(replaced.replaced_by_caller).toBe(true);

        const oldRow = await factRow(oldUplink.id);
        expect(oldRow.expired).toBe(true);
        expect(oldRow.superseded_by).toBe(Number(replaced.id));

        const staleErr = await refusal({ fact: 'The uplink is 8 GB/s.', entity: ALICE, replaces: oldUplink.id });
        expect(staleErr.message).toContain('target_superseded');
        expect(staleErr.message).toContain(`#${replaced.id}`);
      });

      test('control: punctuation-only replaces stays duplicate, plain remember stays case-insensitive, and ordinary stale retry refuses target_superseded', async () => {
        // Punctuation-only difference stays duplicate (same ID)
        const punctOld = await remember({ fact: 'Status: green.', entity: ALICE });
        const punctSame = await remember({ fact: 'Status: green!', entity: ALICE, replaces: punctOld.id });
        expect(punctSame.status).toBe('duplicate');
        expect(String(punctSame.id)).toBe(String(punctOld.id));
        expect((await factRow(punctOld.id)).expired).toBe(false);

        // Plain remember without replaces stays case-insensitive (global dedup unchanged)
        const plainOld = await remember({ fact: 'The backup rate is 8 Mb/s.', entity: ALICE });
        const plainDup = await remember({ fact: 'The backup rate is 8 MB/s.', entity: ALICE });
        expect(plainDup.status).toBe('duplicate');
        expect(String(plainDup.id)).toBe(String(plainOld.id));

        // Ordinary replacement stale retry refuses target_superseded
        const ordOld = await remember({ fact: 'Alice Example uses port 8080.', entity: ALICE });
        const ordNew = await remember({ fact: 'Alice Example uses port 9090.', entity: ALICE, replaces: ordOld.id });
        expect(ordNew.status).toBe('superseded');
        const staleOrd = await refusal({ fact: 'Alice Example uses port 7070.', entity: ALICE, replaces: ordOld.id });
        expect(staleOrd.message).toContain('target_superseded');
        expect(staleOrd.message).toContain(`#${ordNew.id}`);
      });

      test('remember { replaces } case edit refuses replaces_duplicate when another active fact already has exact 8 MB/s (both lower-id and higher-id)', async () => {
        // Case A: existing exact 8 MB/s has LOWER id than target 8 Mb/s
        const existingLower = await engine.insertFact(
          { fact: 'Channel alpha rate is 8 MB/s.', entity_slug: ALICE, kind: 'fact', visibility: 'world', source: 'seed' },
          { source_id: src },
        );
        const targetHigher = await engine.insertFact(
          { fact: 'Channel alpha rate is 8 Mb/s.', entity_slug: ALICE, kind: 'fact', visibility: 'world', source: 'seed' },
          { source_id: src },
        );
        expect(existingLower.id).toBeLessThan(targetHigher.id);

        const errLower = await refusal({
          fact: 'Channel alpha rate is 8 MB/s.',
          entity: ALICE,
          replaces: String(targetHigher.id),
        });
        expect(errLower.message).toContain('replaces_duplicate');
        expect(errLower.message).toContain(`#${existingLower.id}`);
        expect((await factRow(targetHigher.id)).expired).toBe(false);
        expect((await factRow(existingLower.id)).expired).toBe(false);

        // Case B: existing exact 8 MB/s has HIGHER id than target 8 Mb/s
        const targetLower = await engine.insertFact(
          { fact: 'Channel beta rate is 8 Mb/s.', entity_slug: ALICE, kind: 'fact', visibility: 'world', source: 'seed' },
          { source_id: src },
        );
        const existingHigher = await engine.insertFact(
          { fact: 'Channel beta rate is 8 MB/s.', entity_slug: ALICE, kind: 'fact', visibility: 'world', source: 'seed' },
          { source_id: src },
        );
        expect(targetLower.id).toBeLessThan(existingHigher.id);

        const errHigher = await refusal({
          fact: 'Channel beta rate is 8 MB/s.',
          entity: ALICE,
          replaces: String(targetLower.id),
        });
        expect(errHigher.message).toContain('replaces_duplicate');
        expect(errHigher.message).toContain(`#${existingHigher.id}`);
        expect((await factRow(targetLower.id)).expired).toBe(false);
        expect((await factRow(existingHigher.id)).expired).toBe(false);
      });

      test('correct preserves already_withdrawn, contested, and pending behavior', async () => {
        // 1. already_withdrawn
        const toWithdraw = await remember({ fact: 'Alice Example owns a spare kayak.', entity: ALICE });
        __correctFaults.before = s => {
          if (s === 'fact') throw new Error('killed before withdrawal');
        };
        let pausedWithdraw: R;
        try {
          pausedWithdraw = await runCorrect(
            localRulesCtx(engine, src),
            {
              rule: 'Alice Example does not own a spare kayak.',
              fact_id: toWithdraw.id,
              source_id: src,
              request_id: 'gst6624-already-withdrawn-' + randomUUID(),
            },
            { probe: noTty },
          ) as R;
        } finally {
          __correctFaults.before = undefined;
        }
        expect(pausedWithdraw.state).toBe('partial');
        await operationsByName.forget.handler(ctx(), { id: toWithdraw.id, reason: 'external withdrawal' });
        const withdrawnResumed = await runCorrect(
          localRulesCtx(engine, src),
          { receipt_id: pausedWithdraw.receipt_id, resume: true },
          { probe: noTty },
        ) as R;
        expect(withdrawnResumed.state).toBe('committed');
        expect(withdrawnResumed.effect?.fact).toBe('already_withdrawn');

        // 2. contested (agent_written correct replacing user_confirmed fact)
        const confirmed = await remember({ fact: 'Alice Example prefers matte displays.', entity: ALICE });
        await engine.transaction(tx =>
          withCoordinatedWrite(tx, [src], () =>
            withTrustPromotion(tx, 'user_confirmed', () =>
              tx.executeRaw("UPDATE facts SET trust_tier = 'user_confirmed' WHERE id = $1", [Number(confirmed.id)]),
            ),
            TEST_ATTR,
          ),
        );
        const contestedRes = await runCorrect(
          localRulesCtx(engine, src),
          {
            rule: 'Alice Example now prefers glossy displays.',
            fact_id: confirmed.id,
            corrected_fact: 'Alice Example prefers glossy displays.',
            entity: ALICE,
            source_id: src,
          },
          { probe: noTty },
        ) as R;
        expect(contestedRes.state).toBe('committed');
        expect(contestedRes.effect?.fact).toBe('contested');
        expect(contestedRes.effect?.new_fact_id).toBeDefined();
        expect(String(contestedRes.effect?.new_fact_id)).not.toBe(String(confirmed.id));
        expect((await factRow(confirmed.id)).expired).toBe(false);

        // 3. pending
        const toPend = await remember({ fact: 'Alice Example uses a split keyboard.', entity: ALICE });
        let pendFired = false;
        __correctFaults.before = s => {
          if (s === 'fact' && !pendFired) {
            pendFired = true;
            throw new OperationError('write_pending', 'The write is accepted and is still pending.', 'Read the receipt again.');
          }
        };
        let pendingRes: R;
        try {
          pendingRes = await runCorrect(
            localRulesCtx(engine, src),
            {
              rule: 'Alice Example uses a standard keyboard.',
              fact_id: toPend.id,
              corrected_fact: 'Alice Example uses a standard keyboard.',
              entity: ALICE,
              source_id: src,
              request_id: 'gst6624-pending-' + randomUUID(),
            },
            { probe: noTty },
          ) as R;
        } finally {
          __correctFaults.before = undefined;
        }
        expect(pendingRes.state).toBe('pending');
        expect(pendingRes.step).toBe('fact');
        expect(pendingRes.effect?.fact).toBe('pending');

        const finishedPending = await runCorrect(
          localRulesCtx(engine, src),
          { receipt_id: pendingRes.receipt_id, resume: true },
          { probe: noTty },
        ) as R;
        expect(finishedPending.state).toBe('committed');
        expect(finishedPending.effect?.fact).toBe('replaced');
        expect(String(finishedPending.effect?.new_fact_id)).not.toBe(String(toPend.id));
      });
    });

    // =========================================================================
    // C2: Cross-page, undated & multi-hop replay vs genuinely later evidence
    //     + #11466 + #11502 preservation
    // =========================================================================

    describe('C2: cross-page, undated, and multi-hop replay suppression + #11466 and #11502', () => {
      test('cross-page dated replay (Jan 15 manual blue -> Feb 10 red -> Jan 15 chat re-extracted) keeps only red after reopen', async () => {
        const blue = await remember({ fact: 'Alice Example favorite color is blue.', entity: ALICE, valid_from: '2026-01-15' });
        const red = await remember({ fact: 'Alice Example favorite color is red.', entity: ALICE, valid_from: '2026-02-10', replaces: blue.id });
        expect(red.status).toBe('superseded');

        const convSlug = 'conversations/claude-code/2026-01-15/chat-c2-dated';
        await seedPage(convSlug, 'conversation', 'Jan 15 Chat', 'date: 2026-01-15\n', 'User: My favorite color is blue.');

        const pubFull = await publishConversationFacts(
          engine,
          src,
          convSlug,
          [
            {
              fact: 'Alice Example favorite color is blue.',
              kind: 'fact',
              entity_slug: ALICE,
              visibility: 'private',
              source: CONV_SRC,
              confidence: 0.9,
              notability: 'medium',
              valid_from: new Date('2026-01-15T12:00:00Z'),
            },
          ],
          { scope: 'full' },
        );
        expect(pubFull.facts_inserted).toBe(0);

        // Appended window re-extraction of the same Jan 15 chat also stays retired
        const pubWindow = await publishConversationFacts(
          engine,
          src,
          convSlug,
          [
            {
              fact: 'Alice Example favorite color is blue.',
              kind: 'fact',
              entity_slug: ALICE,
              visibility: 'private',
              source: CONV_SRC,
              confidence: 0.9,
              notability: 'medium',
              valid_from: new Date('2026-01-15T15:00:00Z'),
            },
          ],
          { scope: 'window' },
        );
        expect(pubWindow.facts_inserted).toBe(0);

        await withReopenedEngine(async reopened => {
          const recalled = await recall({ entity: ALICE }, reopened);
          expect((recalled.facts as R[]).map(f => f.fact)).toEqual(['Alice Example favorite color is red.']);
        });
      });

      test('cross-page undated manual replay (undated blue -> undated red -> Jan 15 chat) keeps only red after reopen', async () => {
        const blue = await remember({ fact: 'Alice Example workspace accent is blue.', entity: ALICE });
        const red = await remember({ fact: 'Alice Example workspace accent is red.', entity: ALICE, replaces: blue.id });
        expect(red.status).toBe('superseded');
        expect((await factRow(blue.id)).valid_from).toBeNull();
        expect((await factRow(red.id)).valid_from).toBeNull();

        const convSlug = 'conversations/claude-code/2026-01-15/chat-c2-undated-manual';
        await seedPage(convSlug, 'conversation', 'Jan 15 Accent Chat', 'date: 2026-01-15\n', 'User: Workspace accent is blue.');

        const pub = await publishConversationFacts(
          engine,
          src,
          convSlug,
          [
            {
              fact: 'Alice Example workspace accent is blue.',
              kind: 'fact',
              entity_slug: ALICE,
              visibility: 'private',
              source: CONV_SRC,
              confidence: 0.9,
              notability: 'medium',
              valid_from: new Date('2026-01-15T12:00:00Z'),
            },
          ],
          { scope: 'full' },
        );
        expect(pub.facts_inserted).toBe(0);

        await withReopenedEngine(async reopened => {
          const recalled = await recall({ entity: ALICE }, reopened);
          expect((recalled.facts as R[]).map(f => f.fact)).toEqual(['Alice Example workspace accent is red.']);
        });
      });

      test('undated conversation replay suppresses superseded blue while admitting unrelated undated claim on same entity', async () => {
        const blue = await remember({ fact: 'Alice Example lamp shade is blue.', entity: ALICE, valid_from: '2026-01-15' });
        await remember({ fact: 'Alice Example lamp shade is red.', entity: ALICE, valid_from: '2026-02-10', replaces: blue.id });

        const convSlug = 'conversations/claude-code/undated/chat-no-timestamps';
        await seedPage(convSlug, 'conversation', 'Undated Notes', '', 'User: Lamp shade is blue. I also collect vintage maps.');

        const pub = await publishConversationFacts(
          engine,
          src,
          convSlug,
          [
            {
              fact: 'Alice Example lamp shade is blue.',
              kind: 'fact',
              entity_slug: ALICE,
              visibility: 'private',
              source: CONV_SRC,
              confidence: 0.9,
              notability: 'medium',
              valid_from: null,
            },
            {
              fact: 'Alice Example collects vintage maps.',
              kind: 'fact',
              entity_slug: ALICE,
              visibility: 'private',
              source: CONV_SRC,
              confidence: 0.9,
              notability: 'medium',
              valid_from: null,
            },
          ],
          { scope: 'full' },
        );
        expect(pub.facts_inserted).toBe(1);

        await withReopenedEngine(async reopened => {
          const recalled = await recall({ entity: ALICE }, reopened);
          const texts = (recalled.facts as R[]).map(f => f.fact);
          expect(texts).toContain('Alice Example lamp shade is red.');
          expect(texts).toContain('Alice Example collects vintage maps.');
          expect(texts).not.toContain('Alice Example lamp shade is blue.');
        });
      });

      test('multi-hop supersession chain A -> B -> C suppresses replay of both A and B (verified after reopen)', async () => {
        const a = await remember({ fact: 'Alice Example banner hue is blue.', entity: ALICE, valid_from: '2026-01-15' });
        const b = await remember({ fact: 'Alice Example banner hue is green.', entity: ALICE, valid_from: '2026-02-01', replaces: a.id });
        const c = await remember({ fact: 'Alice Example banner hue is red.', entity: ALICE, valid_from: '2026-02-10', replaces: b.id });
        expect(c.status).toBe('superseded');

        const chatA = 'conversations/claude-code/2026-01-15/chat-hop-a';
        const chatB = 'conversations/claude-code/2026-02-01/chat-hop-b';
        await seedPage(chatA, 'conversation', 'Hop A Chat', 'date: 2026-01-15\n', 'Banner hue is blue.');
        await seedPage(chatB, 'conversation', 'Hop B Chat', 'date: 2026-02-01\n', 'Banner hue is green.');

        const pubA = await publishConversationFacts(
          engine,
          src,
          chatA,
          [{
            fact: 'Alice Example banner hue is blue.',
            kind: 'fact',
            entity_slug: ALICE,
            visibility: 'private',
            source: CONV_SRC,
            confidence: 0.9,
            notability: 'medium',
            valid_from: new Date('2026-01-15T12:00:00Z'),
          }],
          { scope: 'full' },
        );
        const pubB = await publishConversationFacts(
          engine,
          src,
          chatB,
          [{
            fact: 'Alice Example banner hue is green.',
            kind: 'fact',
            entity_slug: ALICE,
            visibility: 'private',
            source: CONV_SRC,
            confidence: 0.9,
            notability: 'medium',
            valid_from: new Date('2026-02-01T12:00:00Z'),
          }],
          { scope: 'full' },
        );
        expect(pubA.facts_inserted).toBe(0);
        expect(pubB.facts_inserted).toBe(0);

        await withReopenedEngine(async reopened => {
          const recalled = await recall({ entity: ALICE }, reopened);
          expect((recalled.facts as R[]).map(f => f.fact)).toEqual(['Alice Example banner hue is red.']);
        });
      });

      test('multi-hop withdrawn terminal (A -> B, then forget B) suppresses replay of old A', async () => {
        const a = await remember({ fact: 'Alice Example kiosk palette is blue.', entity: ALICE, valid_from: '2026-01-15' });
        const b = await remember({ fact: 'Alice Example kiosk palette is green.', entity: ALICE, valid_from: '2026-02-01', replaces: a.id });
        await operationsByName.forget.handler(ctx(), { id: b.id, reason: 'kiosk decommissioned' });

        const convSlug = 'conversations/claude-code/2026-01-15/chat-withdrawn-terminal';
        await seedPage(convSlug, 'conversation', 'Kiosk Chat', 'date: 2026-01-15\n', 'Kiosk palette is blue.');

        const pub = await publishConversationFacts(
          engine,
          src,
          convSlug,
          [{
            fact: 'Alice Example kiosk palette is blue.',
            kind: 'fact',
            entity_slug: ALICE,
            visibility: 'private',
            source: CONV_SRC,
            confidence: 0.9,
            notability: 'medium',
            valid_from: new Date('2026-01-15T12:00:00Z'),
          }],
          { scope: 'full' },
        );
        expect(pub.facts_inserted).toBe(0);

        await withReopenedEngine(async reopened => {
          const recalled = await recall({ entity: ALICE }, reopened);
          expect((recalled.facts as R[]).map(f => f.fact)).toEqual([]);
        });
      });

      test('genuinely later evidence (Mar 1 chat saying blue after Feb 10 red) is admitted', async () => {
        const a = await remember({ fact: 'Alice Example mug color is blue.', entity: ALICE, valid_from: '2026-01-15' });
        await remember({ fact: 'Alice Example mug color is red.', entity: ALICE, valid_from: '2026-02-10', replaces: a.id });

        const convSlug = 'conversations/claude-code/2026-03-01/chat-later-evidence';
        await seedPage(convSlug, 'conversation', 'Mar 1 Chat', 'date: 2026-03-01\n', 'User: Switched back, mug color is blue.');

        const pub = await publishConversationFacts(
          engine,
          src,
          convSlug,
          [{
            fact: 'Alice Example mug color is blue.',
            kind: 'fact',
            entity_slug: ALICE,
            visibility: 'private',
            source: CONV_SRC,
            confidence: 0.9,
            notability: 'medium',
            valid_from: new Date('2026-03-01T12:00:00Z'),
          }],
          { scope: 'full' },
        );
        expect(pub.facts_inserted).toBe(1);

        await withReopenedEngine(async reopened => {
          const recalled = await recall({ entity: ALICE }, reopened);
          const texts = (recalled.facts as R[]).map(f => f.fact);
          expect(texts).toContain('Alice Example mug color is red.');
          expect(texts).toContain('Alice Example mug color is blue.');
        });
      });

      test('#11466 undo supersession via applyProposalAction restores admission of un-superseded conversation fact', async () => {
        const chat1 = 'conversations/claude-code/2026-04-01/chat-undo-1';
        const chat2 = 'conversations/claude-code/2026-04-05/chat-undo-2';
        await seedPage(chat1, 'conversation', 'Undo Chat 1', 'date: 2026-04-01\n', 'Alice Example edits code in Neovim.');
        await seedPage(chat2, 'conversation', 'Undo Chat 2', 'date: 2026-04-05\n', 'Alice Example switched editor to Helix.');

        const oldId = await seedConvFact({
          entity: ALICE,
          convSlug: chat1,
          fact: 'Alice Example edits code in Neovim.',
          vecCos: 0.92,
          rowNum: 1,
          validFrom: '2026-04-01T00:00:00Z',
        });
        const newId = await seedConvFact({
          entity: ALICE,
          convSlug: chat2,
          fact: 'Alice Example switched editor to Helix.',
          vecCos: 1.0,
          rowNum: 1,
          validFrom: '2026-04-05T00:00:00Z',
        });

        const proposalId = await insertProposal(engine, {
          source_id: src,
          sweep_id: 'gst6624-sweep-undo',
          pair_index: 0,
          old_fact_id: oldId,
          new_fact_id: newId,
          direction: 'new_supersedes_old',
          p_supersede: 0.95,
          threshold: 0.8,
          proposal_floor: 0.5,
          model_resolved: 'test:model',
        });
        expect(proposalId).not.toBeNull();

        const accepted = await applyProposalAction(engine, proposalId!, 'accept', { engine: engine.kind } as never);
        expect(accepted).toMatchObject({ id: proposalId!, action: 'accept', status: 'accepted' });
        expect((await factRow(oldId)).superseded_by).toBe(newId);

        // While accepted, replay on chat1 stays suppressed
        const blockedPub = await publishConversationFacts(
          engine,
          src,
          chat1,
          [{
            fact: 'Alice Example edits code in Neovim.',
            kind: 'fact',
            entity_slug: ALICE,
            visibility: 'private',
            source: CONV_SRC,
            confidence: 0.9,
            notability: 'medium',
            valid_from: new Date('2026-04-01T00:00:00Z'),
          }],
          { scope: 'full' },
        );
        expect(blockedPub.facts_inserted).toBe(0);

        // Undo clears superseded_by and restores admission
        const undone = await applyProposalAction(engine, proposalId!, 'undo', { engine: engine.kind } as never);
        expect(undone).toMatchObject({ id: proposalId!, action: 'undo', status: 'undone' });
        expect((await factRow(oldId)).superseded_by).toBeNull();
        expect((await factRow(oldId)).expired).toBe(false);

        const admittedPub = await publishConversationFacts(
          engine,
          src,
          chat1,
          [{
            fact: 'Alice Example edits code in Neovim.',
            kind: 'fact',
            entity_slug: ALICE,
            visibility: 'private',
            source: CONV_SRC,
            confidence: 0.9,
            notability: 'medium',
            valid_from: new Date('2026-04-01T00:00:00Z'),
          }],
          { scope: 'full' },
        );
        expect(admittedPub.facts_inserted).toBe(1);

        await withReopenedEngine(async reopened => {
          const recalled = await recall({ entity: ALICE }, reopened);
          expect((recalled.facts as R[]).map(f => f.fact)).toContain('Alice Example edits code in Neovim.');
        });
      });

      test('distinct speaker (attributed_to): user superseded fact does not suppress assistant claim, but suppresses same-speaker user replay', async () => {
        const userBlue = await engine.insertFact(
          {
            fact: 'Alice Example preferred route is blue.',
            entity_slug: ALICE,
            kind: 'fact',
            visibility: 'world',
            source: 'call notes',
            attributed_to: 'user',
            valid_from: new Date('2026-01-15T00:00:00Z'),
          },
          { source_id: src },
        );
        await engine.insertFact(
          {
            fact: 'Alice Example preferred route is red.',
            entity_slug: ALICE,
            kind: 'fact',
            visibility: 'world',
            source: 'call notes',
            attributed_to: 'user',
            valid_from: new Date('2026-02-10T00:00:00Z'),
          },
          { source_id: src, supersedeId: userBlue.id },
        );

        const chatAssistant = 'conversations/claude-code/2026-01-15/chat-speaker-assistant';
        const chatUser = 'conversations/claude-code/2026-01-15/chat-speaker-user';
        await seedPage(chatAssistant, 'conversation', 'Assistant Chat', 'date: 2026-01-15\n', 'Assistant mentioned blue route.');
        await seedPage(chatUser, 'conversation', 'User Chat', 'date: 2026-01-15\n', 'User mentioned blue route.');

        // Distinct speaker ('assistant') MUST be admitted
        const pubAssistant = await publishConversationFacts(
          engine,
          src,
          chatAssistant,
          [{
            fact: 'Alice Example preferred route is blue.',
            kind: 'fact',
            entity_slug: ALICE,
            visibility: 'private',
            source: CONV_SRC,
            confidence: 0.9,
            notability: 'medium',
            attributed_to: 'assistant',
            valid_from: new Date('2026-01-15T12:00:00Z'),
          }],
          { scope: 'full' },
        );
        expect(pubAssistant.facts_inserted).toBe(1);

        // Same speaker ('user') MUST stay suppressed
        const pubUser = await publishConversationFacts(
          engine,
          src,
          chatUser,
          [{
            fact: 'Alice Example preferred route is blue.',
            kind: 'fact',
            entity_slug: ALICE,
            visibility: 'private',
            source: CONV_SRC,
            confidence: 0.9,
            notability: 'medium',
            attributed_to: 'user',
            valid_from: new Date('2026-01-15T12:00:00Z'),
          }],
          { scope: 'full' },
        );
        expect(pubUser.facts_inserted).toBe(0);
      });

      test('visibility isolation: cross-page private superseded fact does not suppress world conversation fact, while same-page #11466 world <-> private stays retired', async () => {
        // Cross-page private manual replacement
        const privBlue = await remember({
          fact: 'Alice Example locker code is blue.',
          entity: ALICE,
          visibility: 'private',
          valid_from: '2026-01-15',
        });
        await remember({
          fact: 'Alice Example locker code is red.',
          entity: ALICE,
          visibility: 'private',
          valid_from: '2026-02-10',
          replaces: privBlue.id,
        });

        const worldChat = 'conversations/claude-code/2026-01-15/chat-world-cross';
        await seedPage(worldChat, 'conversation', 'World Cross Chat', 'date: 2026-01-15\n', 'Public locker code is blue.');

        const pubWorld = await publishConversationFacts(
          engine,
          src,
          worldChat,
          [{
            fact: 'Alice Example locker code is blue.',
            kind: 'fact',
            entity_slug: ALICE,
            visibility: 'world',
            source: CONV_SRC,
            confidence: 0.9,
            notability: 'medium',
            valid_from: new Date('2026-01-15T12:00:00Z'),
          }],
          { scope: 'full' },
        );
        expect(pubWorld.facts_inserted).toBe(1);

        // Same-page #11466 world -> private AND private -> world replay stays retired
        const samePage1 = 'conversations/claude-code/2026-04-01/chat-same-vis-w2p';
        const samePage2 = 'conversations/claude-code/2026-04-05/chat-same-vis-new';
        const samePage3 = 'conversations/claude-code/2026-04-01/chat-same-vis-p2w';
        await seedPage(samePage1, 'conversation', 'Same Vis W2P', 'date: 2026-04-01\n', 'Alice Example works from Berlin.');
        await seedPage(samePage2, 'conversation', 'Same Vis New', 'date: 2026-04-05\n', 'Alice Example works from Zurich.');
        await seedPage(samePage3, 'conversation', 'Same Vis P2W', 'date: 2026-04-01\n', 'Alice Example bikes to office.');

        const wOld = await seedConvFact({
          entity: ALICE,
          convSlug: samePage1,
          fact: 'Alice Example works from Berlin.',
          vecCos: 0.92,
          rowNum: 1,
          visibility: 'world',
          validFrom: '2026-04-01T00:00:00Z',
        });
        const wNew = await seedConvFact({
          entity: ALICE,
          convSlug: samePage2,
          fact: 'Alice Example works from Zurich.',
          vecCos: 1.0,
          rowNum: 1,
          visibility: 'world',
          validFrom: '2026-04-05T00:00:00Z',
        });
        const p1 = await insertProposal(engine, {
          source_id: src,
          sweep_id: 'gst6624-vis-w2p',
          pair_index: 0,
          old_fact_id: wOld,
          new_fact_id: wNew,
          direction: 'new_supersedes_old',
          p_supersede: 0.95,
          threshold: 0.8,
          proposal_floor: 0.5,
          model_resolved: 'test:model',
        });
        const acc1 = await applyProposalAction(engine, p1!, 'accept', { engine: engine.kind } as never);
        expect(acc1.status).toBe('accepted');

        const replayAsPrivate = await publishConversationFacts(
          engine,
          src,
          samePage1,
          [{
            fact: 'Alice Example works from Berlin.',
            kind: 'fact',
            entity_slug: ALICE,
            visibility: 'private',
            source: CONV_SRC,
            confidence: 0.9,
            notability: 'medium',
            valid_from: new Date('2026-04-01T00:00:00Z'),
          }],
          { scope: 'full' },
        );
        expect(replayAsPrivate.facts_inserted).toBe(0);

        const pOld = await seedConvFact({
          entity: ALICE,
          convSlug: samePage3,
          fact: 'Alice Example bikes to office.',
          vecCos: 0.91,
          rowNum: 1,
          visibility: 'private',
          validFrom: '2026-04-01T00:00:00Z',
        });
        const pNew = await seedConvFact({
          entity: ALICE,
          convSlug: samePage2,
          fact: 'Alice Example takes the tram to office.',
          vecCos: 0.99,
          rowNum: 2,
          visibility: 'private',
          validFrom: '2026-04-05T00:00:00Z',
        });
        const p2 = await insertProposal(engine, {
          source_id: src,
          sweep_id: 'gst6624-vis-p2w',
          pair_index: 1,
          old_fact_id: pOld,
          new_fact_id: pNew,
          direction: 'new_supersedes_old',
          p_supersede: 0.94,
          threshold: 0.8,
          proposal_floor: 0.5,
          model_resolved: 'test:model',
        });
        const acc2 = await applyProposalAction(engine, p2!, 'accept', { engine: engine.kind } as never);
        expect(acc2.status).toBe('accepted');

        const replayAsWorld = await publishConversationFacts(
          engine,
          src,
          samePage3,
          [{
            fact: 'Alice Example bikes to office.',
            kind: 'fact',
            entity_slug: ALICE,
            visibility: 'world',
            source: CONV_SRC,
            confidence: 0.9,
            notability: 'medium',
            valid_from: new Date('2026-04-01T00:00:00Z'),
          }],
          { scope: 'full' },
        );
        expect(replayAsWorld.facts_inserted).toBe(0);
      });

      test('slot-tagged undated replay does NOT bypass dedup via NOW(), while genuinely dated later return is admitted', async () => {
        const chatJan = 'conversations/claude-code/2026-01-15/chat-slot-jan';
        const chatFeb = 'conversations/claude-code/2026-02-10/chat-slot-feb';
        const chatUndated = 'conversations/claude-code/undated/chat-slot-undated';
        const chatMar = 'conversations/claude-code/2026-03-01/chat-slot-mar';
        await seedPage(chatJan, 'conversation', 'Slot Jan', 'date: 2026-01-15\n', 'Alice lives in Seattle.');
        await seedPage(chatFeb, 'conversation', 'Slot Feb', 'date: 2026-02-10\n', 'Alice lives in Austin.');
        await seedPage(chatUndated, 'conversation', 'Slot Undated', '', 'Alice lives in Seattle.');
        await seedPage(chatMar, 'conversation', 'Slot Mar', 'date: 2026-03-01\n', 'Alice moved back to Seattle.');

        const pubJan = await publishConversationFacts(
          engine,
          src,
          chatJan,
          [{
            fact: 'Alice Example lives in Seattle.',
            kind: 'fact',
            entity_slug: ALICE,
            visibility: 'private',
            source: CONV_SRC,
            confidence: 0.9,
            notability: 'medium',
            valid_from: new Date('2026-01-15T12:00:00Z'),
            dimension: 'location',
            value: 'Seattle',
          }],
          { scope: 'full' },
        );
        expect(pubJan.facts_inserted).toBe(1);

        const pubFeb = await publishConversationFacts(
          engine,
          src,
          chatFeb,
          [{
            fact: 'Alice Example lives in Austin.',
            kind: 'fact',
            entity_slug: ALICE,
            visibility: 'private',
            source: CONV_SRC,
            confidence: 0.9,
            notability: 'medium',
            valid_from: new Date('2026-02-10T12:00:00Z'),
            dimension: 'location',
            value: 'Austin',
          }],
          { scope: 'full' },
        );
        expect(pubFeb.facts_inserted).toBe(1);

        // Undated replay of Seattle must NOT substitute NOW() to bypass capture dedup
        const pubUndated = await publishConversationFacts(
          engine,
          src,
          chatUndated,
          [{
            fact: 'Alice Example lives in Seattle.',
            kind: 'fact',
            entity_slug: ALICE,
            visibility: 'private',
            source: CONV_SRC,
            confidence: 0.9,
            notability: 'medium',
            valid_from: null,
            dimension: 'location',
            value: 'Seattle',
          }],
          { scope: 'full' },
        );
        expect(pubUndated.facts_inserted).toBe(0);
        expect(pubUndated.duplicates_skipped).toBe(1);

        // Control: genuinely dated Mar 1 return to Seattle after Feb 10 Austin IS admitted
        const pubMar = await publishConversationFacts(
          engine,
          src,
          chatMar,
          [{
            fact: 'Alice Example lives in Seattle.',
            kind: 'fact',
            entity_slug: ALICE,
            visibility: 'private',
            source: CONV_SRC,
            confidence: 0.9,
            notability: 'medium',
            valid_from: new Date('2026-03-01T12:00:00Z'),
            dimension: 'location',
            value: 'Seattle',
          }],
          { scope: 'full' },
        );
        expect(pubMar.facts_inserted).toBe(1);
      });

      test('#11502 preservation: restricted-origin extraction stays bound private to origin, drop-only dedup against unrestricted target works, and subject-scoped withdrawal blocks resurrection', async () => {
        await seedPage(TARGET, 'person', 'Target Example');
        await seedPage(
          RESTRICTED_ORIGIN,
          'note',
          'Restricted Harbor Brief',
          'date: 2026-05-01\nreadable_by: [member:alice-example]\n',
          'Restricted harbor brief discussing target-example reserve plans.',
        );

        // 1. Novel fact stays private and bound to RESTRICTED_ORIGIN (never fans to TARGET)
        const novelClaim = 'Target Example drafted harbor milestone alpha6624.';
        stubChatFacts([{
          fact: novelClaim,
          kind: 'fact',
          entity: TARGET,
          confidence: 1,
          notability: 'high',
          valid_from: '2026-05-01',
        }]);
        const novelRes = await runFactsPipeline('Restricted harbor brief.', {
          engine,
          sourceId: src,
          sessionId: 'pipe:gst6624-novel',
          source: 'mcp:extract_facts',
          sourceSlug: RESTRICTED_ORIGIN,
          remote: false,
          mode: 'inline',
        });
        expect(novelRes.inserted).toBe(1);
        const novelRow = await factRow(novelRes.fact_ids[0]!);
        expect(novelRow.visibility).toBe('private');
        expect(novelRow.entity_slug).toBe(RESTRICTED_ORIGIN);
        expect(novelRow.entity_slug).not.toBe(TARGET);
        expect(novelRow.source_markdown_slug).toBeNull();

        // 2. Drop-only dedup against an active unrestricted original subject
        const dedupClaim = 'Target Example approved reserve quota beta6624.';
        const prior = await engine.insertFact(
          {
            fact: dedupClaim,
            entity_slug: TARGET,
            kind: 'fact',
            visibility: 'private',
            source: 'fixture',
            valid_from: new Date('2026-05-01T00:00:00Z'),
          },
          { source_id: src },
        );
        stubChatFacts([{
          fact: dedupClaim,
          kind: 'fact',
          entity: TARGET,
          confidence: 1,
          notability: 'high',
          valid_from: '2026-05-01',
        }]);
        const dedupRes = await runFactsPipeline('Restricted harbor duplicate.', {
          engine,
          sourceId: src,
          sessionId: 'pipe:gst6624-dedup',
          source: 'mcp:extract_facts',
          sourceSlug: RESTRICTED_ORIGIN,
          remote: false,
          mode: 'inline',
        });
        expect(dedupRes).toMatchObject({ inserted: 0, duplicate: 1, superseded: 0, fact_ids: [prior.id] });
        expect((await factRow(prior.id)).expired).toBe(false);

        const rowsForDedup = await engine.executeRaw<{ id: number; entity_slug: string }>(
          'SELECT id::int AS id, entity_slug FROM facts WHERE source_id = $1 AND fact = $2 AND expired_at IS NULL',
          [src, dedupClaim],
        );
        expect(rowsForDedup).toEqual([{ id: prior.id, entity_slug: TARGET }]);

        // 3. Subject-scoped withdrawal on TARGET blocks resurrection from RESTRICTED_ORIGIN
        const forgot = await recordFactWithdrawal(engine, prior.id, src, false, { semanticReview: false });
        expect(forgot.withdrawn).toBe(true);

        stubChatFacts([{
          fact: dedupClaim,
          kind: 'fact',
          entity: TARGET,
          confidence: 1,
          notability: 'high',
          valid_from: '2026-05-01',
        }]);
        const reExtracted = await runFactsPipeline('Restricted harbor re-extraction.', {
          engine,
          sourceId: src,
          sessionId: 'pipe:gst6624-reextract',
          source: 'mcp:extract_facts',
          sourceSlug: RESTRICTED_ORIGIN,
          remote: false,
          mode: 'inline',
        });
        expect(reExtracted).toMatchObject({ inserted: 0, duplicate: 0, withdrawn_skipped: 1 });

        await withReopenedEngine(async reopened => {
          const activeAfter = await reopened.executeRaw<{ id: number }>(
            'SELECT id FROM facts WHERE source_id = $1 AND fact = $2 AND expired_at IS NULL',
            [src, dedupClaim],
          );
          expect(activeAfter).toEqual([]);
        });
      });
    });

    // =========================================================================
    // C3: Full structured slot incl. date bucket BEFORE LIMIT 1
    // =========================================================================

    describe('C3: structured claim slot and date bucket before LIMIT 1', () => {
      const monthlyMrr = { claim_metric: 'mrr', claim_unit: 'USD', claim_period: 'monthly' };

      test('monthly MRR 40k separates Jan/Feb/Apr buckets, deduplicates within same month, allows replaces without cross-month refuses, and persists trajectory across reopen', async () => {
        const jan = await remember({
          fact: 'Acme Example MRR is 40k.',
          entity: ACME,
          ...monthlyMrr,
          claim_value: 40000,
          valid_from: '2026-01-13',
        });
        expect(jan.status).toBe('inserted');

        const janReplay = await remember({
          fact: 'Acme Example MRR is 40k.',
          entity: ACME,
          ...monthlyMrr,
          claim_value: 40000,
          valid_from: '2026-01-13',
        });
        expect(janReplay.status).toBe('duplicate');
        expect(String(janReplay.id)).toBe(String(jan.id));

        const feb = await remember({
          fact: 'Acme Example MRR is 40k.',
          entity: ACME,
          ...monthlyMrr,
          claim_value: 40000,
          valid_from: '2026-02-13',
        });
        expect(feb.status).toBe('inserted');
        expect(String(feb.id)).not.toBe(String(jan.id));

        const febSameMonth = await remember({
          fact: 'Acme Example MRR is 40k.',
          entity: ACME,
          ...monthlyMrr,
          claim_value: 40000,
          valid_from: '2026-02-20',
        });
        expect(febSameMonth.status).toBe('duplicate');
        expect(String(febSameMonth.id)).toBe(String(feb.id));

        const aprWrong = await remember({
          fact: 'Acme Example MRR is 49k.',
          entity: ACME,
          ...monthlyMrr,
          claim_value: 49000,
          valid_from: '2026-04-13',
        });
        expect(aprWrong.status).toBe('inserted');

        const aprFixed = await remember({
          replaces: aprWrong.id,
          fact: 'Acme Example MRR is 40k.',
          entity: ACME,
          ...monthlyMrr,
          claim_value: 40000,
          valid_from: '2026-04-13',
        });
        expect(aprFixed.status).toBe('superseded');
        expect(aprFixed.superseded_fact_id).toBe(String(aprWrong.id));
        expect(String(aprFixed.id)).not.toBe(String(jan.id));
        expect(String(aprFixed.id)).not.toBe(String(feb.id));
        expect(String(aprFixed.id)).not.toBe(String(aprWrong.id));

        await withReopenedEngine(async reopened => {
          const traj = await operationsByName.find_trajectory.handler(
            makeCtx(reopened, src),
            { entity_slug: ACME, metric: 'mrr', kind: 'metric' },
          ) as R;

          const points = (traj.points as R[]).map(pt => ({
            fact_id: Number(pt.fact_id),
            valid_from: pt.valid_from,
            value: pt.value,
          }));
          expect(points).toEqual([
            { fact_id: Number(jan.id), valid_from: '2026-01-13', value: 40000 },
            { fact_id: Number(feb.id), valid_from: '2026-02-13', value: 40000 },
            { fact_id: Number(aprFixed.id), valid_from: '2026-04-13', value: 40000 },
          ]);

          expect((await factRow(jan.id, reopened)).expired).toBe(false);
          expect((await factRow(feb.id, reopened)).expired).toBe(false);
          expect((await factRow(aprFixed.id, reopened)).expired).toBe(false);

          const expiredApr = await factRow(aprWrong.id, reopened);
          expect(expiredApr.expired).toBe(true);
          expect(expiredApr.superseded_by).toBe(Number(aprFixed.id));
        });
      });

      test('when both an untyped row and a same-bucket typed row exist, typed remember duplicates the typed row instead of superseding the untyped row', async () => {
        const untypedLower = await engine.insertFact(
          {
            fact: 'Acme Example ARR is 480k.',
            entity_slug: ACME,
            kind: 'fact',
            visibility: 'world',
            source: 'seed',
          },
          { source_id: src },
        );
        const typedHigher = await engine.insertFact(
          {
            fact: 'Acme Example ARR is 480k.',
            entity_slug: ACME,
            kind: 'fact',
            visibility: 'world',
            source: 'seed',
            valid_from: new Date('2026-03-10T00:00:00Z'),
            claim_metric: 'arr',
            claim_value: 480000,
            claim_unit: 'USD',
            claim_period: 'monthly',
          },
          { source_id: src },
        );
        expect(untypedLower.id).toBeLessThan(typedHigher.id);

        const dupTyped = await remember({
          fact: 'Acme Example ARR is 480k.',
          entity: ACME,
          claim_metric: 'arr',
          claim_value: 480000,
          claim_unit: 'USD',
          claim_period: 'monthly',
          valid_from: '2026-03-22',
        });
        expect(dupTyped.status).toBe('duplicate');
        expect(String(dupTyped.id)).toBe(String(typedHigher.id));
        expect((await factRow(untypedLower.id)).expired).toBe(false);
        expect((await factRow(untypedLower.id)).superseded_by).toBeNull();

        const typedCount = await engine.executeRaw<{ n: number | string }>(
          "SELECT COUNT(*) AS n FROM facts WHERE source_id = $1 AND entity_slug = $2 AND claim_metric = 'arr' AND expired_at IS NULL",
          [src, ACME],
        );
        expect(Number(typedCount[0]!.n)).toBe(1);
      });

      test('control: when only an untyped row exists, typed remember upgrades/supersedes it', async () => {
        const loneUntyped = await remember({
          fact: 'Acme Example headcount is 42.',
          entity: ACME,
        });
        const upgraded = await remember({
          fact: 'Acme Example headcount is 42.',
          entity: ACME,
          claim_metric: 'team_size',
          claim_value: 42,
          claim_unit: 'people',
          claim_period: 'monthly',
          valid_from: '2026-03-10',
        });
        expect(upgraded.status).toBe('superseded');
        expect(upgraded.superseded_fact_id).toBe(String(loneUntyped.id));
        expect(String(upgraded.id)).not.toBe(String(loneUntyped.id));
        expect((await factRow(loneUntyped.id)).expired).toBe(true);
        expect((await factRow(loneUntyped.id)).superseded_by).toBe(Number(upgraded.id));
        expect(await factRow(upgraded.id)).toMatchObject({
          claim_metric: 'team_size',
          claim_value: 42,
          claim_unit: 'people',
          claim_period: 'monthly',
        });
      });
    });

    // =========================================================================
    // C4: Auto-link ONLY metadata carry + explicit overrides + fence + expiry
    // =========================================================================

    describe('C4: auto-link metadata carry, explicit overrides, fence sync, and expiry', () => {
      test('bare auto-link inherits valid_from, all 4 typed fields, and exact absolute valid_until across receipt, fence, and post-expiry reopen', async () => {
        const expiry = new Date(Math.ceil(Date.now() / 1000) * 1000 + 4000);
        const expiryIso = expiry.toISOString();
        const claim = 'Unlinked Acme MRR snapshot is 46k.';
        const controlClaim = 'Direct Acme MRR control is 46k.';

        const unlinked = await remember({
          fact: claim,
          entity: undefined,
          infer_entity: false,
          valid_from: '2026-04-12',
          claim_metric: 'mrr',
          claim_value: 46000,
          claim_unit: 'USD',
          claim_period: 'monthly',
          ttl: expiryIso,
        });
        expect(unlinked.status).toBe('inserted');
        expect(unlinked.entity_slug).toBeNull();
        expect(unlinked.warnings).toContain('NO_ENTITY');

        // Entity-linked control with identical metadata & expiry
        const control = await remember({
          fact: controlClaim,
          entity: ACME,
          valid_from: '2026-04-12',
          claim_metric: 'mrr',
          claim_value: 46000,
          claim_unit: 'USD',
          claim_period: 'monthly',
          ttl: expiryIso,
        });
        expect(control.status).toBe('inserted');

        // Bare auto-link: caller omits valid_from, ttl, and all 4 typed fields
        const linked = await remember({
          fact: claim,
          entity: ACME,
        });

        // Receipt checks
        expect(linked.status).toBe('superseded');
        expect(linked.superseded_fact_id).toBe(String(unlinked.id));
        expect(linked.replaced_by_caller).toBeUndefined();
        expect(linked.valid_until).toBe(expiryIso);
        expect(linked.claim_metric).toBe('mrr');
        expect(linked.claim_value).toBe(46000);
        expect(linked.claim_unit).toBe('USD');
        expect(linked.claim_period).toBe('monthly');
        expect(String(linked.status_text)).toMatch(/expir|valid_until/i);

        // Persisted DB row checks
        const linkedRow = await factRow(linked.id);
        expect(linkedRow.valid_from).not.toBeNull();
        expect(new Date(linkedRow.valid_from).toISOString().slice(0, 10)).toBe('2026-04-12');
        expect(linkedRow.valid_until).not.toBeNull();
        expect(new Date(linkedRow.valid_until).toISOString()).toBe(expiryIso);
        expect(linkedRow).toMatchObject({
          claim_metric: 'mrr',
          claim_value: 46000,
          claim_unit: 'USD',
          claim_period: 'monthly',
        });
        expect((await factRow(unlinked.id)).expired).toBe(true);
        expect((await factRow(unlinked.id)).superseded_by).toBe(Number(linked.id));

        // Markdown ## Facts fence on entity page preserves date, typed fields, and expiry
        const parsedFence = await fenceRows(ACME);
        const linkedFenceRow = parsedFence.find(f => f.claim === claim);
        expect(linkedFenceRow).toBeDefined();
        expect(linkedFenceRow!.active).toBe(true);
        expect(linkedFenceRow!.validFrom).toBe('2026-04-12');
        expect(linkedFenceRow!.validUntil).toBe(formatFenceDate(expiry));
        expect(linkedFenceRow!.claimMetric).toBe('mrr');
        expect(linkedFenceRow!.claimValue).toBe(46000);
        expect(linkedFenceRow!.claimUnit).toBe('USD');
        expect(linkedFenceRow!.claimPeriod).toBe('monthly');

        // Wait past the absolute deadline, then verify expiration after a real reopen
        await waitUntilAfter(expiry.getTime() + 400);

        await withReopenedEngine(async reopened => {
          const activeRecall = await recall({ entity: ACME }, reopened);
          const activeTexts = (activeRecall.facts as R[]).map(f => f.fact);
          expect(activeTexts).not.toContain(claim);
          expect(activeTexts).not.toContain(controlClaim);

          const withExpired = await recall({ entity: ACME, include_expired: true }, reopened);
          const expiredLinked = (withExpired.facts as R[]).find(f => String(f.id) === String(linked.id));
          const expiredControl = (withExpired.facts as R[]).find(f => String(f.id) === String(control.id));
          expect(expiredLinked).toBeDefined();
          expect(expiredControl).toBeDefined();
          expect(new Date(expiredLinked!.valid_until).toISOString()).toBe(expiryIso);
          expect(new Date(expiredControl!.valid_until).toISOString()).toBe(expiryIso);
        });
      }, 30_000);

      test('partial caller override on auto-link uses explicit ttl while inheriting omitted valid_from and typed tuple', async () => {
        const u3 = await remember({
          fact: 'Unlinked override gamma MRR claim.',
          entity: undefined,
          infer_entity: false,
          valid_from: '2026-04-12',
          ttl: '2028-01-15T00:00:00.000Z',
          claim_metric: 'mrr',
          claim_value: 46000,
          claim_unit: 'USD',
          claim_period: 'monthly',
        });
        const l3 = await remember({
          fact: 'Unlinked override gamma MRR claim.',
          entity: ACME,
          ttl: '2029-07-01T00:00:00.000Z',
        });
        expect(l3.status).toBe('superseded');
        expect(l3.superseded_fact_id).toBe(String(u3.id));
        expect(l3.replaced_by_caller).toBeUndefined();
        expect(l3.valid_until).toBe('2029-07-01T00:00:00.000Z');
        expect(l3).toMatchObject({ claim_metric: 'mrr', claim_value: 46000, claim_unit: 'USD', claim_period: 'monthly' });
        const row3 = await factRow(l3.id);
        expect(new Date(row3.valid_from).toISOString().slice(0, 10)).toBe('2026-04-12');
        expect(new Date(row3.valid_until).toISOString()).toBe('2029-07-01T00:00:00.000Z');
        expect(row3).toMatchObject({ claim_metric: 'mrr', claim_value: 46000, claim_unit: 'USD', claim_period: 'monthly' });
      });

      test('control: full explicit caller overrides WIN on auto-link while ordinary explicit replaces keeps its non-inheriting contract', async () => {
        // 1. Full explicit override on auto-link of untyped unlinked fact
        const u1 = await remember({
          fact: 'Unlinked override alpha claim.',
          entity: undefined,
          infer_entity: false,
          valid_from: '2026-04-12',
          ttl: '2028-01-15T00:00:00.000Z',
        });
        const l1 = await remember({
          fact: 'Unlinked override alpha claim.',
          entity: ACME,
          valid_from: '2026-05-01',
          ttl: '2029-06-01T00:00:00.000Z',
          claim_metric: 'arr',
          claim_value: 552000,
          claim_unit: 'EUR',
          claim_period: 'annual',
        });
        expect(l1.status).toBe('superseded');
        expect(l1.superseded_fact_id).toBe(String(u1.id));
        expect(l1.replaced_by_caller).toBeUndefined();
        expect(l1.valid_until).toBe('2029-06-01T00:00:00.000Z');
        expect(l1).toMatchObject({ claim_metric: 'arr', claim_value: 552000, claim_unit: 'EUR', claim_period: 'annual' });
        const row1 = await factRow(l1.id);
        expect(new Date(row1.valid_from).toISOString().slice(0, 10)).toBe('2026-05-01');
        expect(new Date(row1.valid_until).toISOString()).toBe('2029-06-01T00:00:00.000Z');
        expect(row1).toMatchObject({ claim_metric: 'arr', claim_value: 552000, claim_unit: 'EUR', claim_period: 'annual' });

        // 2. Same-slot typed override on auto-link of typed unlinked fact
        const u2 = await remember({
          fact: 'Unlinked override beta MRR claim.',
          entity: undefined,
          infer_entity: false,
          valid_from: '2026-04-12',
          ttl: '2028-01-15T00:00:00.000Z',
          claim_metric: 'mrr',
          claim_value: 46000,
          claim_unit: 'USD',
          claim_period: 'monthly',
        });
        const l2 = await remember({
          fact: 'Unlinked override beta MRR claim.',
          entity: ACME,
          valid_from: '2026-04-20',
          ttl: '2029-06-01T00:00:00.000Z',
          claim_metric: 'mrr',
          claim_value: 47500,
          claim_unit: 'USD',
          claim_period: 'monthly',
        });
        expect(l2.status).toBe('superseded');
        expect(l2.superseded_fact_id).toBe(String(u2.id));
        expect(l2.valid_until).toBe('2029-06-01T00:00:00.000Z');
        expect(l2.claim_value).toBe(47500);
        const row2 = await factRow(l2.id);
        expect(new Date(row2.valid_from).toISOString().slice(0, 10)).toBe('2026-04-20');
        expect(new Date(row2.valid_until).toISOString()).toBe('2029-06-01T00:00:00.000Z');
        expect(row2.claim_value).toBe(47500);

        // 3. Ordinary explicit replaces: unlinked.id does NOT inherit omitted valid_from, typed fields, or valid_until
        const u4 = await remember({
          fact: 'Explicit replaces non-inherit MRR claim.',
          entity: undefined,
          infer_entity: false,
          valid_from: '2026-04-12',
          ttl: '2028-01-15T00:00:00.000Z',
          claim_metric: 'mrr',
          claim_value: 46000,
          claim_unit: 'USD',
          claim_period: 'monthly',
        });
        const explicitRep = await remember({
          fact: 'Explicit replaces non-inherit MRR claim.',
          entity: ACME,
          replaces: u4.id,
        });
        expect(explicitRep.status).toBe('superseded');
        expect(explicitRep.superseded_fact_id).toBe(String(u4.id));
        expect(explicitRep.replaced_by_caller).toBe(true);
        expect(explicitRep.valid_until).toBeNull();
        expect(explicitRep.claim_metric).toBeUndefined();

        const row4 = await factRow(explicitRep.id);
        expect(row4.valid_from).toBeNull();
        expect(row4.valid_until).toBeNull();
        expect(row4.claim_metric).toBeNull();
        expect(row4.claim_value).toBeNull();
        expect(row4.claim_unit).toBeNull();
        expect(row4.claim_period).toBeNull();
      });

      test('two identical unlinked monthly facts link Jan (not newest Feb) when valid_from is Jan, and linking unlinked Mar onto entity with Apr succeeds', async () => {
        const monthlyMrr = { claim_metric: 'mrr', claim_unit: 'USD', claim_period: 'monthly' };

        // Part 1: Two identical unlinked monthly facts (Jan 40k, Feb 40k)
        const janUnlinked = await remember({
          fact: 'Beta Example MRR is 40k.',
          entity: undefined,
          infer_entity: false,
          ...monthlyMrr,
          claim_value: 40000,
          valid_from: '2026-01-13',
        });
        const febUnlinked = await remember({
          fact: 'Beta Example MRR is 40k.',
          entity: undefined,
          infer_entity: false,
          ...monthlyMrr,
          claim_value: 40000,
          valid_from: '2026-02-13',
        });
        expect(janUnlinked.status).toBe('inserted');
        expect(febUnlinked.status).toBe('inserted');
        expect(String(febUnlinked.id)).not.toBe(String(janUnlinked.id));

        const linkedJan = await remember({
          fact: 'Beta Example MRR is 40k.',
          entity: BETA,
          valid_from: '2026-01-13',
        });
        expect(linkedJan.status).toBe('superseded');
        expect(linkedJan.superseded_fact_id).toBe(String(janUnlinked.id));
        expect(linkedJan.replaced_by_caller).toBeUndefined();
        expect(linkedJan).toMatchObject({ ...monthlyMrr, claim_value: 40000 });
        expect((await factRow(janUnlinked.id)).expired).toBe(true);
        expect((await factRow(febUnlinked.id)).expired).toBe(false);

        // Part 2: Linking an unlinked Mar fact onto an entity that already has Apr succeeds cleanly
        const monthlyArr = { claim_metric: 'arr', claim_unit: 'USD', claim_period: 'monthly' };
        const aprLinked = await remember({
          fact: 'Beta Example ARR is 480k.',
          entity: BETA,
          ...monthlyArr,
          claim_value: 480000,
          valid_from: '2026-04-13',
        });
        expect(aprLinked.status).toBe('inserted');

        const marUnlinked = await remember({
          fact: 'Beta Example ARR is 480k.',
          entity: undefined,
          infer_entity: false,
          ...monthlyArr,
          claim_value: 480000,
          valid_from: '2026-03-13',
        });
        expect(marUnlinked.status).toBe('inserted');

        const linkedMar = await remember({
          fact: 'Beta Example ARR is 480k.',
          entity: BETA,
        });
        expect(linkedMar.status).toBe('superseded');
        expect(linkedMar.superseded_fact_id).toBe(String(marUnlinked.id));
        expect(String(linkedMar.id)).not.toBe(String(aprLinked.id));
        expect((await factRow(marUnlinked.id)).expired).toBe(true);
        expect((await factRow(aprLinked.id)).expired).toBe(false);

        await withReopenedEngine(async reopened => {
          const traj = await operationsByName.find_trajectory.handler(
            makeCtx(reopened, src),
            { entity_slug: BETA, metric: 'arr', kind: 'metric' },
          ) as R;
          const points = (traj.points as R[]).map(pt => ({
            fact_id: Number(pt.fact_id),
            valid_from: pt.valid_from,
            value: pt.value,
          }));
          expect(points).toEqual([
            { fact_id: Number(linkedMar.id), valid_from: '2026-03-13', value: 480000 },
            { fact_id: Number(aprLinked.id), valid_from: '2026-04-13', value: 480000 },
          ]);
        });
      });

      test('NO_ENTITY response hint accurately mentions preserving omitted date, typed fields, and expiry', async () => {
        const unlinked = await remember({
          fact: 'Unlinked hint verification claim.',
          entity: undefined,
          infer_entity: false,
        });
        expect(unlinked.warnings).toContain('NO_ENTITY');
        const hint = String(unlinked.hint ?? '');
        expect(hint).toMatch(/date|valid_from/i);
        expect(hint).toMatch(/typed|claim_metric|claim fields/i);
        expect(hint).toMatch(/expir|valid_until|ttl/i);
      });
    });

    describe('Red-team hardening: replay continuity, typed recall/repair isolation, and recurring-fact unchanged correct', () => {
      test('C2 continuity: re-extracting the winning conversation page preserves cross-page replay suppression', async () => {
        const convWinner = 'conversations/winner-page';
        const convReplay = 'conversations/replay-page';
        await seedPage(convWinner, 'conversation', 'Winner Chat', '', 'Winner conversation.');
        await seedPage(convReplay, 'conversation', 'Replay Chat', '', 'Old replay conversation.');

        const manualBlue = await remember({
          fact: 'Beta Example uses blue labels.',
          entity: BETA,
          visibility: 'world',
          valid_from: '2026-01-15T09:00:00Z',
        });
        const winId = await seedConvFact({
          entity: BETA,
          convSlug: convWinner,
          fact: 'Beta Example uses red labels.',
          vecCos: 0.99,
          rowNum: 1,
          visibility: 'world',
          validFrom: '2026-02-10T09:00:00Z',
        });

        const pid = await insertProposal(engine, {
          source_id: src,
          sweep_id: 'gst6624-sweep-reextract-winner',
          pair_index: 0,
          old_fact_id: Number(manualBlue.id),
          new_fact_id: winId,
          direction: 'new_supersedes_old',
          p_supersede: 0.99,
          threshold: 0.8,
          proposal_floor: 0.5,
          model_resolved: 'test:model',
        });
        expect(pid).not.toBeNull();
        const acc = await applyProposalAction(engine, pid!, 'accept', { engine: engine.kind } as never);
        expect(acc).toMatchObject({ id: pid!, action: 'accept', status: 'accepted' });

        // Re-extract the winning conversation page: clearConversationPageFacts expires winId and inserts a fresh ID.
        const winPub = await publishConversationFacts(engine, src, convWinner, [
          {
            entity_slug: BETA,
            fact: 'Beta Example uses red labels.',
            kind: 'fact',
            visibility: 'world',
            confidence: 0.95,
            notability: 'high',
            source: CONV_SRC,
            valid_from: new Date('2026-02-10T09:00:00Z'),
          },
        ], { scope: 'full' });
        expect(winPub.facts_inserted).toBe(1);

        // Old winner row is now expired (superseded_by NULL), fresh re-extracted winner row is live.
        expect((await factRow(winId)).expired).toBe(true);

        // Now replay the superseded older blue claim from another conversation page: must stay suppressed!
        const replay = await publishConversationFacts(engine, src, convReplay, [
          {
            entity_slug: BETA,
            fact: 'Beta Example uses blue labels.',
            kind: 'fact',
            visibility: 'world',
            confidence: 0.95,
            notability: 'high',
            source: CONV_SRC,
            valid_from: new Date('2026-01-15T09:00:00Z'),
          },
        ], { scope: 'full' });
        expect(replay.facts_inserted).toBe(0);

        await withReopenedEngine(async reopened => {
          const rec = await recall({ entity: BETA, include_private: true }, reopened);
          const texts = (rec.facts as R[]).map(f => f.fact);
          expect(texts).toContain('Beta Example uses red labels.');
          expect(texts).not.toContain('Beta Example uses blue labels.');
        });
      });

      test('C3 recall collapse: distinct typed periodic observations stay separately recallable even when an older bucket is backfilled later', async () => {
        const feb = await remember({
          fact: 'Beta Example MRR is 40k.',
          entity: BETA,
          claim_metric: 'mrr',
          claim_value: 40000,
          claim_unit: 'USD',
          claim_period: 'monthly',
          valid_from: '2026-02-13',
        });
        const janBackfill = await remember({
          fact: 'Beta Example MRR is 40k.',
          entity: BETA,
          claim_metric: 'mrr',
          claim_value: 40000,
          claim_unit: 'USD',
          claim_period: 'monthly',
          valid_from: '2026-01-13',
        });
        expect(feb.status).toBe('inserted');
        expect(janBackfill.status).toBe('inserted');

        const rec = await recall({ entity: BETA, include_private: true });
        const mrrRows = (rec.facts as R[]).filter(f => f.fact === 'Beta Example MRR is 40k.');
        expect(mrrRows.length).toBe(2);
        const dates = mrrRows.map(f => String(f.valid_from ?? '').slice(0, 10)).sort();
        expect(dates).toEqual(['2026-01-13', '2026-02-13']);
      });

      test('C3 repair safety: findDuplicateFacts keeps distinct periodic typed observations apart while still grouping genuine same-slot duplicates', async () => {
        const jan = await remember({
          fact: 'Acme Example ARR is 480k.',
          entity: ACME,
          claim_metric: 'arr',
          claim_value: 480000,
          claim_unit: 'USD',
          claim_period: 'monthly',
          valid_from: '2026-01-13',
        });
        const feb = await remember({
          fact: 'Acme Example ARR is 480k.',
          entity: ACME,
          claim_metric: 'arr',
          claim_value: 480000,
          claim_unit: 'USD',
          claim_period: 'monthly',
          valid_from: '2026-02-13',
        });
        expect(jan.status).toBe('inserted');
        expect(feb.status).toBe('inserted');

        const groupsBefore = await findDuplicateFacts(engine, [src]);
        expect(groupsBefore.filter(g => g.claim === 'Acme Example ARR is 480k.')).toEqual([]);

        // A genuine second copy in the SAME monthly bucket (seeded directly as a duplicate) IS grouped.
        await engine.executeRaw(
          `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, valid_from, claim_metric, claim_value, claim_unit, claim_period)
           VALUES ($1, $2, $3, 'fact', 'world', 'test-dup', '2026-02-20T00:00:00Z'::timestamptz, 'arr', 480000, 'USD', 'monthly')`,
          [src, ACME, 'Acme Example ARR is 480k.'],
        );
        const groupsAfter = await findDuplicateFacts(engine, [src]);
        const arrGroups = groupsAfter.filter(g => g.claim === 'Acme Example ARR is 480k.');
        expect(arrGroups.length).toBe(1);
        expect(arrGroups[0]!.kept.id).toBe(Number(feb.id));
        expect(arrGroups[0]!.retire.length).toBe(1);
        expect(arrGroups[0]!.retire.some(r => r.id === Number(jan.id))).toBe(false);
      });

      test('C1+C3 interaction: unchanged correct on a later recurring typed fact returns unchanged and activates the rule instead of replaces_duplicate', async () => {
        const jan = await remember({
          fact: 'Acme Example MRR is 40k.',
          entity: ACME,
          claim_metric: 'mrr',
          claim_value: 40000,
          claim_unit: 'USD',
          claim_period: 'monthly',
          valid_from: '2026-01-13',
        });
        const feb = await remember({
          fact: 'Acme Example MRR is 40k.',
          entity: ACME,
          claim_metric: 'mrr',
          claim_value: 40000,
          claim_unit: 'USD',
          claim_period: 'monthly',
          valid_from: '2026-02-13',
        });
        expect(jan.status).toBe('inserted');
        expect(feb.status).toBe('inserted');

        const corr = await runCorrect(localRulesCtx(engine, src), {
          fact_id: String(feb.id),
          corrected_fact: 'Acme Example MRR is 40k.',
          rule: 'Keep Acme Example monthly MRR reported in USD.',
          entity: ACME,
        }, { probe: noTty }) as R;
        expect(corr.state).toBe('committed');
        expect(corr.effect.rule).toBe('active');
        expect(corr.effect.fact).toBe('unchanged');
        expect(corr.effect.new_fact_id).toBeUndefined();
      });

      test('C3 replaces priority: explicit typed replaces targeting an untyped copy refuses replaces_duplicate when a same-bucket typed copy already exists', async () => {
        // Seed an untyped lower-ID row and a same-month typed higher-ID row on the same entity.
        const untyped = await remember({
          fact: 'Beta Example NRR is 120%.',
          entity: BETA,
        });
        expect(untyped.status).toBe('inserted');
        const [typedRow] = await engine.executeRaw<{ id: number }>(
          `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, valid_from, claim_metric, claim_value, claim_unit, claim_period)
           VALUES ($1, $2, $3, 'fact', 'world', 'test-typed', '2026-01-15T00:00:00Z'::timestamptz, 'nrr', 120, '%', 'monthly')
           RETURNING id`,
          [src, BETA, 'Beta Example NRR is 120%.'],
        );
        expect(Number(typedRow!.id)).toBeGreaterThan(Number(untyped.id));

        const err = await refusal({
          fact: 'Beta Example NRR is 120%.',
          entity: BETA,
          replaces: String(untyped.id),
          claim_metric: 'nrr',
          claim_value: 120,
          claim_unit: '%',
          claim_period: 'monthly',
          valid_from: '2026-01-15',
        });
        expect(err.message).toContain('replaces_duplicate');
      });

      test('C3 fence reconciliation, rebuild, and reopen: distinct periodic observations survive while genuine duplicates collapse and source/speaker boundaries hold', async () => {
        const jan = await remember({
          fact: 'Acme Example MRR is 40k.',
          entity: ACME,
          claim_metric: 'mrr',
          claim_value: 40000,
          claim_unit: 'USD',
          claim_period: 'monthly',
          valid_from: '2026-01-13',
        });
        const feb = await remember({
          fact: 'Acme Example MRR is 40k.',
          entity: ACME,
          claim_metric: 'mrr',
          claim_value: 40000,
          claim_unit: 'USD',
          claim_period: 'monthly',
          valid_from: '2026-02-13',
        });
        expect(jan.status).toBe('inserted');
        expect(feb.status).toBe('inserted');

        // 1. Actual fence reconciliation on ACME must keep BOTH monthly observations active.
        const recRun = await runExtractFacts(engine, { sourceId: src, slugs: [ACME], deferEmbedding: true });
        expect(recRun.pagesFailed).toBe(0);
        expect((await factRow(jan.id)).expired).toBe(false);
        expect((await factRow(feb.id)).expired).toBe(false);

        await withReopenedEngine(async reopened => {
          const traj = await operationsByName.find_trajectory.handler(
            makeCtx(reopened, src),
            { entity_slug: ACME, metric: 'mrr', kind: 'metric' },
          ) as R;
          const dates = (traj.points as R[]).map(pt => pt.valid_from).sort();
          expect(dates).toEqual(['2026-01-13', '2026-02-13']);
        });

        // 2. Full rebuild from the Markdown fence (wipe indexed rows, re-run extract_facts) must retain BOTH periods across reopen.
        await engine.executeRaw('DELETE FROM facts WHERE source_id = $1 AND source_markdown_slug = $2', [src, ACME]);
        const rebuildRun = await runExtractFacts(engine, { sourceId: src, slugs: [ACME], deferEmbedding: true });
        expect(rebuildRun.pagesFailed).toBe(0);

        await withReopenedEngine(async reopened => {
          const traj = await operationsByName.find_trajectory.handler(
            makeCtx(reopened, src),
            { entity_slug: ACME, metric: 'mrr', kind: 'metric' },
          ) as R;
          const dates = (traj.points as R[]).map(pt => pt.valid_from).sort();
          expect(dates).toEqual(['2026-01-13', '2026-02-13']);
        });

        // 3. Page effective_date fallback, genuine same-period duplicate collapse, and source/speaker boundary preservation.
        const datedSlug = 'notes/mrr-snapshot';
        const fenceTable = [
          '<!--- gbrain:facts:begin -->',
          '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context | claim_metric | claim_value | claim_unit | claim_period | attributed_to |',
          '|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|--------------|-------------|------------|--------------|---------------|',
          '| 1 | Snapshot Example MRR is 40k. | fact | 1 | world | medium | 2026-01-15 | | ledger | | mrr | 40000 | USD | monthly | user |',
          '| 2 | Snapshot Example MRR is 40k. | fact | 1 | world | medium | | | ledger | | mrr | 40000 | USD | monthly | user |',
          '| 3 | Snapshot Example MRR is 40k. | fact | 1 | world | medium | 2026-03-20 | | ledger | | mrr | 40000 | USD | monthly | user |',
          '| 4 | Snapshot Example MRR is 40k. | fact | 1 | world | medium | 2026-03-22 | | audit | | mrr | 40000 | USD | monthly | user |',
          '| 5 | Snapshot Example MRR is 40k. | fact | 1 | world | medium | 2026-03-25 | | ledger | | mrr | 40000 | USD | monthly | assistant |',
          '<!--- gbrain:facts:end -->',
        ].join('\n');
        await seedPage(datedSlug, 'note', 'MRR Snapshot', 'date: 2026-03-15\n', '## Facts\n\n' + fenceTable);
        // Row 2 inherits page effective_date 2026-03-15 (monthly bucket 2026-03), distinct from Row 1 (2026-01).
        // Row 3 (2026-03-20, same bucket 2026-03, same source/speaker) is a genuine duplicate and must collapse.
        // Row 4 (different source 'audit') and Row 5 (different speaker 'assistant') must be kept.
        await engine.executeRaw('DELETE FROM facts WHERE source_id = $1 AND source_markdown_slug = $2', [src, datedSlug]);
        const snapRun = await runExtractFacts(engine, { sourceId: src, slugs: [datedSlug], deferEmbedding: true });
        expect(snapRun.pagesFailed).toBe(0);

        await withReopenedEngine(async reopened => {
          const rows = await reopened.executeRaw<{ row_num: number; source: string; attributed_to: string | null }>(
            `SELECT row_num::int AS row_num, source, attributed_to FROM facts
              WHERE source_id = $1 AND source_markdown_slug = $2 AND expired_at IS NULL
              ORDER BY row_num ASC`,
            [src, datedSlug],
          );
          expect(rows.map(r => r.row_num)).toEqual([1, 2, 4, 5]);
        });
        expect([...duplicateActiveFenceRows(parseFactsFence(fenceTable).facts, { pageEffectiveDate: new Date('2026-03-15T00:00:00Z') })]).toEqual([3]);
        const undated = parseFactsFence(fenceTable).facts[1]!;
        expect([...duplicateActiveFenceRows([
          undated,
          { ...undated, rowNum: 6, claimMetric: 'MRR' },
          { ...undated, rowNum: 7, validFrom: '1970-01-01' },
          { ...undated, rowNum: 8, claimValue: 41000 },
          { ...undated, rowNum: 9, entity: BETA },
          { ...undated, rowNum: 10, claimMetric: undefined },
        ])]).toEqual([]);
        expect([...duplicateActiveFenceRows([undated, { ...undated, rowNum: 6, claimMetric: 'MRR' }],
          { pageEffectiveDate: new Date('2026-03-15T00:00:00Z') })]).toEqual([6]);
      });

      test('C2 same-batch full winner-page replacement suppresses superseded claim in both incoming orders and preserves real later correction', async () => {
        for (const order of ['old-first', 'winner-first'] as const) {
          const entity = order === 'old-first' ? ACME : BETA;
          const convWinner = 'conversations/full-win-' + order;
          await seedPage(convWinner, 'conversation', 'Full Win ' + order, '', 'Full winner replacement.');

          const manualBlue = await remember({
            fact: entity + ' uses blue seals.',
            entity,
            visibility: 'world',
            valid_from: '2026-01-15T09:00:00Z',
          });
          const winId = await seedConvFact({
            entity,
            convSlug: convWinner,
            fact: entity + ' uses red seals.',
            vecCos: 0.99,
            rowNum: 1,
            visibility: 'world',
            validFrom: '2026-02-10T09:00:00Z',
          });
          const pid = await insertProposal(engine, {
            source_id: src,
            sweep_id: 'gst6624-full-' + order,
            pair_index: 0,
            old_fact_id: Number(manualBlue.id),
            new_fact_id: winId,
            direction: 'new_supersedes_old',
            p_supersede: 0.99,
            threshold: 0.8,
            proposal_floor: 0.5,
            model_resolved: 'test:model',
          });
          const acc = await applyProposalAction(engine, pid!, 'accept', { engine: engine.kind } as never);
          expect(acc.status).toBe('accepted');

          const oldBlueRow = {
            entity_slug: entity,
            fact: entity + ' uses blue seals.',
            kind: 'fact' as const,
            visibility: 'world' as const,
            confidence: 0.95,
            notability: 'high' as const,
            source: CONV_SRC,
            valid_from: new Date('2026-01-15T09:00:00Z'),
          };
          const newRedRow = {
            entity_slug: entity,
            fact: entity + ' uses red seals.',
            kind: 'fact' as const,
            visibility: 'world' as const,
            confidence: 0.95,
            notability: 'high' as const,
            source: CONV_SRC,
            valid_from: new Date('2026-02-10T09:00:00Z'),
          };
          const laterBlueRow = {
            ...oldBlueRow,
            valid_from: new Date('2026-03-01T09:00:00Z'),
          };
          const batch = order === 'old-first'
            ? [oldBlueRow, newRedRow, laterBlueRow]
            : [newRedRow, oldBlueRow, laterBlueRow];

          const pub = await publishConversationFacts(engine, src, convWinner, batch, { scope: 'full' });
          expect(pub.facts_inserted).toBe(2);

          await withReopenedEngine(async reopened => {
            const active = await reopened.executeRaw<{ fact: string; valid_from: Date | string | null }>(
              `SELECT fact, valid_from FROM facts
                WHERE source_id = $1 AND entity_slug = $2 AND expired_at IS NULL AND superseded_by IS NULL
                ORDER BY valid_from ASC`,
              [src, entity],
            );
            expect(active.map(r => [r.fact, new Date(r.valid_from!).toISOString().slice(0, 10)])).toEqual([
              [entity + ' uses red seals.', '2026-02-10'],
              [entity + ' uses blue seals.', '2026-03-01'],
            ]);
          });
        }
      });

      test('C2 same-batch windowed winner-page replacement suppresses superseded claim in both incoming orders and preserves real later correction', async () => {
        for (const order of ['old-first', 'winner-first'] as const) {
          const entity = order === 'old-first' ? ALICE : BOB;
          const convWinner = 'conversations/win-seg-' + order;
          await seedPage(convWinner, 'conversation', 'Windowed Win ' + order, '', 'Windowed winner replacement.');

          const manualBlue = await remember({
            fact: entity + ' uses blue badges.',
            entity,
            visibility: 'world',
            valid_from: '2026-01-15T09:00:00Z',
          });
          const win1 = sourceWindowFor(1, 0, 'window-1-' + order);
          const win1Key = sourceWindowKey(win1);
          const initPub = await publishConversationFacts(engine, src, convWinner, [
            {
              entity_slug: entity,
              fact: entity + ' uses red badges.',
              kind: 'fact',
              visibility: 'world',
              confidence: 0.95,
              notability: 'high',
              source: CONV_SRC,
              valid_from: new Date('2026-02-10T09:00:00Z'),
            },
          ], { scope: 'full', segments: { windows: [win1], moves: [], replace: [], live: [win1Key] } });
          expect(initPub.facts_inserted).toBe(1);
          const [winRow] = await engine.executeRaw<{ id: number }>(
            `SELECT id::int AS id FROM facts WHERE source_id = $1 AND source_markdown_slug = $2 AND expired_at IS NULL`,
            [src, convWinner],
          );
          const pid = await insertProposal(engine, {
            source_id: src,
            sweep_id: 'gst6624-win-' + order,
            pair_index: 0,
            old_fact_id: Number(manualBlue.id),
            new_fact_id: Number(winRow!.id),
            direction: 'new_supersedes_old',
            p_supersede: 0.99,
            threshold: 0.8,
            proposal_floor: 0.5,
            model_resolved: 'test:model',
          });
          const acc = await applyProposalAction(engine, pid!, 'accept', { engine: engine.kind } as never);
          expect(acc.status).toBe('accepted');

          const oldBlueRow = {
            entity_slug: entity,
            fact: entity + ' uses blue badges.',
            kind: 'fact' as const,
            visibility: 'world' as const,
            confidence: 0.95,
            notability: 'high' as const,
            source: CONV_SRC,
            valid_from: new Date('2026-01-15T09:00:00Z'),
          };
          const newRedRow = {
            entity_slug: entity,
            fact: entity + ' uses red badges.',
            kind: 'fact' as const,
            visibility: 'world' as const,
            confidence: 0.95,
            notability: 'high' as const,
            source: CONV_SRC,
            valid_from: new Date('2026-02-10T09:00:00Z'),
          };
          const laterBlueRow = {
            ...oldBlueRow,
            valid_from: new Date('2026-03-01T09:00:00Z'),
          };
          const win2 = sourceWindowFor(1, 0, 'window-2-' + order);
          const win2Key = sourceWindowKey(win2);
          const batch = order === 'old-first'
            ? [oldBlueRow, newRedRow, laterBlueRow]
            : [newRedRow, oldBlueRow, laterBlueRow];

          const pub = await publishConversationFacts(engine, src, convWinner, batch, {
            scope: 'full',
            segments: { windows: [win2, win2, win2], moves: [], replace: [win1Key], live: [win2Key] },
          });
          expect(pub.facts_inserted).toBe(2);

          await withReopenedEngine(async reopened => {
            const active = await reopened.executeRaw<{ fact: string; valid_from: Date | string | null }>(
              `SELECT fact, valid_from FROM facts
                WHERE source_id = $1 AND entity_slug = $2 AND expired_at IS NULL AND superseded_by IS NULL
                ORDER BY valid_from ASC`,
              [src, entity],
            );
            expect(active.map(r => [r.fact, new Date(r.valid_from!).toISOString().slice(0, 10)])).toEqual([
              [entity + ' uses red badges.', '2026-02-10'],
              [entity + ' uses blue badges.', '2026-03-01'],
            ]);
          });
        }
      });

      test('C2 same-batch controls: absent, purged, or visibility-narrowed winner is NOT treated as republished', async () => {
        // Control A: absent winner (batch omits red; old red is cleared, so old blue is NOT blocked by absent winner).
        const convAbsent = 'conversations/absent-winner';
        await seedPage(convAbsent, 'conversation', 'Absent Winner', '', 'Absent winner control.');
        const blueA = await remember({
          fact: 'Acme Example uses blue crates.',
          entity: ACME,
          visibility: 'world',
          valid_from: '2026-01-15T09:00:00Z',
        });
        const winA = await seedConvFact({
          entity: ACME,
          convSlug: convAbsent,
          fact: 'Acme Example uses red crates.',
          vecCos: 0.99,
          rowNum: 1,
          visibility: 'world',
          validFrom: '2026-02-10T09:00:00Z',
        });
        const pA = await insertProposal(engine, {
          source_id: src, sweep_id: 'gst6624-absent', pair_index: 0,
          old_fact_id: Number(blueA.id), new_fact_id: winA, direction: 'new_supersedes_old',
          p_supersede: 0.99, threshold: 0.8, proposal_floor: 0.5, model_resolved: 'test:model',
        });
        expect((await applyProposalAction(engine, pA!, 'accept', { engine: engine.kind } as never)).status).toBe('accepted');
        const pubAbsent = await publishConversationFacts(engine, src, convAbsent, [
          {
            entity_slug: ACME,
            fact: 'Acme Example uses blue crates.',
            kind: 'fact',
            visibility: 'world',
            confidence: 0.95,
            notability: 'high',
            source: CONV_SRC,
            valid_from: new Date('2026-01-15T09:00:00Z'),
          },
        ], { scope: 'full' });
        expect(pubAbsent.facts_inserted).toBe(1);

        // Control B: purged winner (red is tombstoned in fact_purges, so purged red is rejected and must NOT suppress blue).
        const convPurged = 'conversations/purged-winner';
        await seedPage(convPurged, 'conversation', 'Purged Winner', '', 'Purged winner control.');
        const blueB = await remember({
          fact: 'Beta Example uses blue totes.',
          entity: BETA,
          visibility: 'world',
          valid_from: '2026-01-15T09:00:00Z',
        });
        const winB = await seedConvFact({
          entity: BETA,
          convSlug: convPurged,
          fact: 'Beta Example uses red totes.',
          vecCos: 0.99,
          rowNum: 1,
          visibility: 'world',
          validFrom: '2026-02-10T09:00:00Z',
        });
        const pB = await insertProposal(engine, {
          source_id: src, sweep_id: 'gst6624-purged-win', pair_index: 0,
          old_fact_id: Number(blueB.id), new_fact_id: winB, direction: 'new_supersedes_old',
          p_supersede: 0.99, threshold: 0.8, proposal_floor: 0.5, model_resolved: 'test:model',
        });
        expect((await applyProposalAction(engine, pB!, 'accept', { engine: engine.kind } as never)).status).toBe('accepted');
        await engine.executeRaw(
          `INSERT INTO fact_purges (source_id, subject, visibility, fact_hash, reason)
           VALUES ($1, $2, 'world', gbrain_fact_fingerprint($3), 'synthetic purge')`,
          [src, BETA, 'Beta Example uses red totes.'],
        );
        const pubPurged = await publishConversationFacts(engine, src, convPurged, [
          {
            entity_slug: BETA,
            fact: 'Beta Example uses blue totes.',
            kind: 'fact',
            visibility: 'world',
            confidence: 0.95,
            notability: 'high',
            source: CONV_SRC,
            valid_from: new Date('2026-01-15T09:00:00Z'),
          },
          {
            entity_slug: BETA,
            fact: 'Beta Example uses red totes.',
            kind: 'fact',
            visibility: 'world',
            confidence: 0.95,
            notability: 'high',
            source: CONV_SRC,
            valid_from: new Date('2026-02-10T09:00:00Z'),
          },
        ], { scope: 'full' });
        expect(pubPurged.purged_skipped).toBe(1);
        expect(pubPurged.facts_inserted).toBe(1);

        // Control C: visibility-narrowed winner (world blue must NOT be suppressed by an incoming private red).
        const convNarrow = 'conversations/narrow-winner';
        await seedPage(convNarrow, 'conversation', 'Narrow Winner', '', 'Visibility narrowed winner control.');
        const blueC = await remember({
          fact: 'Alice Example uses blue mugs.',
          entity: ALICE,
          visibility: 'world',
          valid_from: '2026-01-15T09:00:00Z',
        });
        const winC = await seedConvFact({
          entity: ALICE,
          convSlug: convNarrow,
          fact: 'Alice Example uses red mugs.',
          vecCos: 0.99,
          rowNum: 1,
          visibility: 'world',
          validFrom: '2026-02-10T09:00:00Z',
        });
        const pC = await insertProposal(engine, {
          source_id: src, sweep_id: 'gst6624-narrow-win', pair_index: 0,
          old_fact_id: Number(blueC.id), new_fact_id: winC, direction: 'new_supersedes_old',
          p_supersede: 0.99, threshold: 0.8, proposal_floor: 0.5, model_resolved: 'test:model',
        });
        expect((await applyProposalAction(engine, pC!, 'accept', { engine: engine.kind } as never)).status).toBe('accepted');
        const pubNarrow = await publishConversationFacts(engine, src, convNarrow, [
          {
            entity_slug: ALICE,
            fact: 'Alice Example uses blue mugs.',
            kind: 'fact',
            visibility: 'world',
            confidence: 0.95,
            notability: 'high',
            source: CONV_SRC,
            valid_from: new Date('2026-01-15T09:00:00Z'),
          },
          {
            entity_slug: ALICE,
            fact: 'Alice Example uses red mugs.',
            kind: 'fact',
            visibility: 'private',
            confidence: 0.95,
            notability: 'high',
            source: CONV_SRC,
            valid_from: new Date('2026-02-10T09:00:00Z'),
          },
        ], { scope: 'full' });
        expect(pubNarrow.facts_inserted).toBe(2);

        const convBlocked = 'conversations/blocked-winner-example';
        await seedPage(convBlocked, 'conversation', 'Blocked Winner Example');
        const blue = 'Bob Example uses blue trays.';
        const red = 'Bob Example uses red trays.';
        const green = 'Bob Example uses green trays.';
        const jan = '2026-01-15T09:00:00Z';
        const feb = '2026-02-10T09:00:00Z';
        const world = { entity: BOB, visibility: 'world' } as const;
        const manualBlue = await remember({ ...world, fact: blue, valid_from: jan });
        const manualRed = await remember({ ...world, fact: red, valid_from: feb });
        expect((await remember({ ...world, fact: green, valid_from: '2026-03-01', replaces: manualRed.id })).status).toBe('superseded');
        const winD = await seedConvFact({ ...world, convSlug: convBlocked, fact: red, vecCos: 0.99, rowNum: 1, validFrom: feb });
        const pD = await insertProposal(engine, {
          source_id: src, sweep_id: 'gst6624-blocked-example', pair_index: 0,
          old_fact_id: Number(manualBlue.id), new_fact_id: winD, direction: 'new_supersedes_old',
          p_supersede: 0.99, threshold: 0.8, proposal_floor: 0.5, model_resolved: 'test:model',
        });
        expect((await applyProposalAction(engine, pD!, 'accept', { engine: engine.kind } as never)).status).toBe('accepted');
        const row = { entity_slug: BOB, kind: 'fact', visibility: 'world', confidence: 0.95, notability: 'high', source: CONV_SRC } as const;
        const pubBlocked = await publishConversationFacts(engine, src, convBlocked, [
          { ...row, fact: blue, valid_from: new Date(jan) },
          { ...row, fact: red, valid_from: new Date(feb) },
        ], { scope: 'full' });
        expect(pubBlocked).toMatchObject({ facts_inserted: 1, duplicates_skipped: 0, purged_skipped: 0 });
        expect(((await recall({ entity: BOB })).facts as R[]).map(f => f.fact).sort()).toEqual([blue, green]);
      });
    });
  });
}
