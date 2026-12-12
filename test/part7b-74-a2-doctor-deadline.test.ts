/**
 * Part 7b (7.4, a2): the extractor-facts, unwithdrawn-facts and ontology-facts doctor checks ran their candidate statements
 * through the doctor's deadline-bound `executeRaw` on master. The typed members that replaced them must end at the same
 * deadline: on Postgres each member, run inside `withStatementDeadline` through `deadlineBoundEngine`, rejects near the
 * deadline while its table is locked, marks the scope expired and leaves no backend waiting on the lock. PGLite has one
 * connection and no cancellation: it refuses a member called after the deadline and otherwise runs it unchanged.
 * The purged_page_facts check is held to the same bound: on master it read its source list and its fact counts through
 * that `executeRaw`, and it now reads them through `listAllSources` and `countPurgedPageFacts`.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import postgres from '#postgres';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { StatementDeadlineError, deadlineBoundEngine, deadlineFailure, withStatementDeadline, type StatementDeadline } from '../src/core/statement-deadline.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const DEADLINE_MS = 400;
const LOCK_MS = 2_000;
const CASES: Array<{ member: string; table: string; call: (engine: BrainEngine) => Promise<unknown>; fresh?: unknown }> = [
  { member: 'listExtractorFactsForClassification', table: 'facts', call: (e) => e.listExtractorFactsForClassification(['default'], null) },
  { member: 'listUnwithdrawnFacts', table: 'derived_generations', call: (e) => e.listUnwithdrawnFacts(['default'], null, 'fact_fence') },
  { member: 'listOntologyFactCandidates', table: 'facts', call: (e) => e.listOntologyFactCandidates(['default']) },
  { member: 'listAllSources', table: 'sources', call: (e) => e.listAllSources(), fresh: [expect.objectContaining({ id: 'default' })] },
  { member: 'countPurgedPageFacts', table: 'facts', call: (e) => e.countPurgedPageFacts(['default'], 10_000), fresh: { evidenced: 0, ambiguous: 0, capped: false } },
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
  describe(`a2 doctor-bounded typed reads (${kind})`, () => {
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
      for (const { member, call, fresh = [] } of CASES) {
        test(`${member}: PGLite runs it unchanged inside the deadline and refuses it after`, async () => {
          const bound = deadlineBoundEngine(engine);
          expect(await withStatementDeadline(scopeFor(5_000), () => call(bound))).toEqual(fresh);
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
    }
  });
}
