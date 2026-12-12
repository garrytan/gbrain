/**
 * Part 7b: the doctor's label-fact, session/captured-fact, unwithdrawn-fact, lost-caller-write, uncommitted-deletion, fence-repair, extract-health, fact-vector, unfenced-fact, bulk-day, facts-home and fence-hold checks read through the
 * doctor's deadline-bound `executeRaw` on master. The typed members that replaced those reads must end at the same deadline:
 * on Postgres each member, run inside `withStatementDeadline` through `deadlineBoundEngine`, rejects near the deadline
 * while its table is locked, marks the scope expired and leaves no backend waiting on the lock. PGLite has one connection
 * and no cancellation: it refuses a member called after the deadline and otherwise returns what the unbounded call returns.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import postgres from '#postgres';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { BULK_DAY_RULE } from '../src/core/facts/bulk-days.ts';
import { countLabelFacts } from '../src/core/repair/conversation-labels.ts';
import { StatementDeadlineError, deadlineBoundEngine, deadlineFailure, withStatementDeadline, type StatementDeadline } from '../src/core/statement-deadline.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const DEADLINE_MS = 400;
const LOCK_MS = 2_000;
const LANES = ['claude-cli', 'paste'];
const CASES: Array<{ member: string; table: string; call: (engine: BrainEngine) => Promise<unknown> }> = [
  { member: 'countLabelFacts', table: 'facts', call: (e) => countLabelFacts(e, ['default'], 1_000) },
  { member: 'listSessionFactsForClassification', table: 'facts', call: (e) => e.listSessionFactsForClassification(['default'], LANES, null) },
  { member: 'listSessionFactTwins', table: 'facts', call: (e) => e.listSessionFactTwins([1], LANES) },
  { member: 'listCapturedFactsForClassification', table: 'facts', call: (e) => e.listCapturedFactsForClassification(['default'], LANES, null) },
  { member: 'readPageInlineBody', table: 'pages', call: (e) => e.readPageInlineBody(1) },
  { member: 'listRecordedFenceItemKeys', table: 'derived_generation_items', call: (e) => e.listRecordedFenceItemKeys({ sourceId: 'default', kind: 'fact_fence', ownerKey: 'page:notes/x' }, ['k1']) },
  { member: 'hasBodylessPageVersion', table: 'page_versions', call: (e) => e.hasBodylessPageVersion('default', 'notes/x') },
  { member: 'listFenceVersionBodies', table: 'page_versions', call: (e) => e.listFenceVersionBodies('default', 'notes/x', null, 25) },
  { member: 'listLostCallerWrites', table: 'persistence_requests', call: (e) => e.listLostCallerWrites(['default'], ['put_page', 'remember']) },
  { member: 'countCompactedCallerRefusals', table: 'persistence_requests', call: (e) => e.countCompactedCallerRefusals(['default'], ['remember']) },
  { member: 'listCommittedSlugSpans', table: 'persistence_requests', call: (e) => e.listCommittedSlugSpans(['default'], ['notes/x'], ['delete_page']) },
  { member: 'listCommittedDigestSpans', table: 'persistence_requests', call: (e) => e.listCommittedDigestSpans(['default'], ['notes/x'], ['d1']) },
  { member: 'listRequestStatesByIds', table: 'persistence_requests', call: (e) => e.listRequestStatesByIds(['00000000-0000-0000-0000-000000000001']) },
  { member: 'listFileTombstones', table: 'pages', call: (e) => e.listFileTombstones('default', { before: null, limit: 10 }) },
  { member: 'readLastFinishedJobAt', table: 'minion_jobs', call: (e) => e.readLastFinishedJobAt('autopilot-global-maintenance') },
  { member: 'listFactsReconcileBacklog', table: 'page_facts_reconcile', call: (e) => e.listFactsReconcileBacklog() },
  { member: 'listOversizedStaleFacts', table: 'facts', call: (e) => e.listOversizedStaleFacts({ model: 'text-embedding-3-large', dims: 1536, maxTokens: 100 }) },
  { member: 'countUnfencedFactGroups', table: 'facts', call: (e) => e.countUnfencedFactGroups({}) },
  { member: 'listUnfencedFactRows', table: 'facts', call: (e) => e.listUnfencedFactRows({ fenceableSourceIds: ['default'] }) },
  { member: 'findBulkFactDays', table: 'facts', call: (e) => e.findBulkFactDays(['default'], BULK_DAY_RULE) },
  { member: 'listHeldHomeRows', table: 'facts', call: (e) => e.listHeldHomeRows('default', 30) },
  { member: 'listOrphanedFenceRows', table: 'facts', call: (e) => e.listOrphanedFenceRows('default') },
  { member: 'listFenceRowClaims', table: 'facts', call: (e) => e.listFenceRowClaims('default', 'people/a') },
  { member: 'listHeldFenceFactRows', table: 'facts', call: (e) => e.listHeldFenceFactRows('default', 'people/a') },
  { member: 'listOrphanedFenceHoldRows', table: 'derived_generations', call: (e) => e.listOrphanedFenceHoldRows(['default'], ['facts_fence']) },
  { member: 'readFenceHoldFiles', table: 'pages', call: (e) => e.readFenceHoldFiles(['default'], ['people/a']) },
  { member: 'listFenceHoldRows', table: 'derived_generations', call: (e) => e.listFenceHoldRows(['default'], ['facts_fence'], 'page:people/a') },
  { member: 'listAtomFenceCandidates', table: 'pages', call: (e) => e.listAtomFenceCandidates(['default'], { atomId: null, afterId: 0, limit: 10 }) },
  { member: 'listPageTruths', table: 'pages', call: (e) => e.listPageTruths([1]) },
];

/** Members whose statement reads only the catalog, which a table lock does not hold: the test checks that the statement itself carries the doctor deadline. */
const CATALOG_CASES: Array<{ member: string; call: (engine: BrainEngine) => Promise<unknown> }> = [
  { member: 'readFactsEmbeddingColumn', call: (e) => e.readFactsEmbeddingColumn() },
];

async function lockTable(url: string, table: string, holdMs: number): Promise<{ release: () => Promise<void> }> {
  const locker = postgres(url, { max: 1, prepare: false });
  let locked!: () => void;
  const isLocked = new Promise<void>((resolve) => { locked = resolve; });
  const held = locker.begin(async (sql) => {
    await sql.unsafe(`LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE`);
    locked();
    await new Promise((r) => setTimeout(r, holdMs));
  });
  await isLocked;
  return { release: async () => { await held.catch(() => undefined); await locker.end(); } };
}

for (const kind of testBackends()) {
  describe(`doctor-bounded fact and journal reads (${kind})`, () => {
    let engine: BrainEngine;
    let databaseUrl = '';
    let close: () => Promise<void> = async () => undefined;
    beforeAll(async () => {
      if (kind === 'pglite') {
        const pglite = new PGLiteEngine();
        await pglite.connect({});
        await pglite.initSchema();
        engine = pglite;
        close = () => pglite.disconnect();
      } else {
        const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
        engine = pg.engine; databaseUrl = pg.databaseUrl; close = pg.close;
      }
    }, 120_000);
    afterAll(async () => { await close(); });
    const scopeFor = (deadlineMs: number): StatementDeadline => ({ startedAt: Date.now(), deadlineAt: Date.now() + deadlineMs, expired: false });

    if (kind === 'pglite') {
      for (const { member, call } of [...CASES, ...CATALOG_CASES]) {
        test(`${member}: PGLite runs it unchanged inside the deadline and refuses it after`, async () => {
          const bound = deadlineBoundEngine(engine);
          const plain = await call(engine);
          expect(await withStatementDeadline(scopeFor(5_000), () => call(bound))).toEqual(plain);
          const past = scopeFor(-1);
          await expect(withStatementDeadline(past, async () => call(bound))).rejects.toBeInstanceOf(StatementDeadlineError);
          expect(past.expired).toBe(true);
        });
      }
    } else {
      for (const { member, table, call } of CASES) {
        test(`${member} ends at the doctor deadline while ${table} is locked`, async () => {
          const bound = deadlineBoundEngine(engine);
          const lock = await lockTable(databaseUrl, table, LOCK_MS);
          try {
            const scope = scopeFor(DEADLINE_MS);
            const error = await withStatementDeadline(scope, async () => call(bound)).then(() => null, (e: unknown) => e ?? new Error('rejected with nothing'));
            expect(error, `${member} returned instead of ending at the deadline`).not.toBeNull();
            expect(deadlineFailure(error), String(error)).toBe(true);
            expect(Date.now() - scope.startedAt).toBeLessThan(DEADLINE_MS + 1_200);
            expect(scope.expired).toBe(true);
            await new Promise((r) => setTimeout(r, 500));
            const [{ n }] = await engine.executeRaw<{ n: number }>(
              "SELECT count(*)::int AS n FROM pg_stat_activity WHERE pid <> pg_backend_pid() AND datname = current_database() AND wait_event_type = 'Lock'");
            expect(n, `a backend still waits on the lock for ${member}`).toBe(0);
          } finally {
            await lock.release();
          }
        }, 30_000);
      }
      for (const { member, call } of CATALOG_CASES) {
        test(`${member} sends its statement with the doctor deadline`, async () => {
          const bound = deadlineBoundEngine(engine);
          const spy = spyOn(engine, 'executeRaw');
          try {
            const scope = scopeFor(5_000);
            await withStatementDeadline(scope, async () => call(bound));
            const carried = spy.mock.calls.filter((args) => (args[2] as { deadlineAt?: number } | undefined)?.deadlineAt === scope.deadlineAt);
            expect(carried.length, `${member} sent no statement under the doctor deadline`).toBeGreaterThan(0);
          } finally {
            spy.mockRestore();
          }
        });
      }
    }
  });
}
