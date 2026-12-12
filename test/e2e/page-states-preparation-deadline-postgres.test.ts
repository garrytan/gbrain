/**
 * Page-write preparation reads a page's stored states (`listPageStates`, from facts/file-body-guard.ts `replaceableFile`)
 * when a database-only or derived page has a stale cache file. On master that history query went through the preparer's
 * bounded `executeRaw`, so a lock on page_versions ended it at the claim clock's budget. The typed member that replaced it
 * (persistence/bounded-reads.ts `TYPED_PREPARATION_READS`) must keep that bound on the server.
 *
 * Protects, for both preparer views (managed sync with `engineReads`, page and maintenance without):
 * - after the budget ran out the read is refused as `preparation_deadline` before any SQL is sent (sqlstate null);
 * - while another session holds page_versions ACCESS EXCLUSIVE the read ends as `preparation_deadline` at the budget,
 *   and its statement is no longer active on the server;
 * - without a deadline the same read answers.
 * Fails when `listPageStates` is missing from TYPED_PREPARATION_READS or runs on the unbounded pool path.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import postgres from '#postgres';
import type { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { boundedReads, PreparationDeadlineError } from '../../src/core/persistence/bounded-reads.ts';
import { startClaimPhase } from '../../src/core/persistence/claim-phase.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { hasDatabase } from './helpers.ts';

let engine: PostgresEngine | undefined;
let databaseUrl = '';
let close: (() => Promise<void>) | undefined;

beforeAll(async () => {
  if (!hasDatabase()) return;
  const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!, 'instance', 4);
  engine = pg.engine; databaseUrl = pg.databaseUrl; close = pg.close;
  await engine.putPage('notes/states-probe', { type: 'note', title: 'States probe', compiled_truth: 'A note.', timeline: '', frontmatter: {} }, { sourceId: 'default' });
}, 120_000);
afterAll(async () => { await close?.(); });

const views = [['managed sync (engineReads)', { engineReads: true }], ['page/maintenance preparer', {}]] as const;

describe.skipIf(!hasDatabase())('the page-states read keeps the preparation deadline (Postgres)', () => {
  test('without a deadline the read answers with the live page', async () => {
    const states = await boundedReads(engine!, startClaimPhase()).listPageStates('default', 'notes/states-probe');
    expect(states.map(state => state.title)).toEqual(['States probe']);
  });

  for (const [name, opts] of views) {
    test(`${name}: an expired budget refuses the read before it is sent`, async () => {
      const reads = boundedReads(engine!, startClaimPhase(Date.now() - 2_000, undefined, 1_000), opts);
      const error = await reads.listPageStates('default', 'notes/states-probe').then(() => null, (e: unknown) => e);
      expect(error).toBeInstanceOf(PreparationDeadlineError);
      expect((error as PreparationDeadlineError).code).toBe('preparation_deadline');
      expect((error as PreparationDeadlineError).sqlstate).toBeNull();
    });

    test(`${name}: a read blocked by a page_versions lock ends at the budget and leaves nothing on the server`, async () => {
      const holder = postgres(databaseUrl, { max: 2, prepare: false, onnotice: () => {} });
      const dropped = Promise.withResolvers<void>();
      const acquired = Promise.withResolvers<void>();
      const tx = holder.begin(async sql => { await sql.unsafe('LOCK TABLE page_versions IN ACCESS EXCLUSIVE MODE'); acquired.resolve(); await dropped.promise; })
        .catch(error => { acquired.reject(error); });
      try {
        await acquired.promise;
        const budgetMs = 500;
        const started = Date.now();
        const reads = boundedReads(engine!, startClaimPhase(started, undefined, budgetMs), opts);
        // The lock is dropped well after the bound: an unbounded read would wait for it and then answer.
        const release = setTimeout(() => dropped.resolve(), 6_000);
        const error = await reads.listPageStates('default', 'notes/states-probe').then(() => null, (e: unknown) => e);
        clearTimeout(release);
        expect(error).toBeInstanceOf(PreparationDeadlineError);
        expect((error as PreparationDeadlineError).code).toBe('preparation_deadline');
        expect(Date.now() - started).toBeLessThan(budgetMs + 3_000);
        const active = await holder.unsafe(
          `SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND state='active' AND query LIKE $1`,
          ['(SELECT p.compiled_truth%']);
        expect(Array.from(active)).toEqual([]);
      } finally {
        dropped.resolve();
        await tx;
        await holder.end();
      }
    }, 30_000);
  }
});
