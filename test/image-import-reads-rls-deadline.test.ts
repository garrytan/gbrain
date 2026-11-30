/**
 * The image import's two typed reads (the seal probe and the chunker-version read behind provenanceDistrusted) with
 * Postgres RLS source-scope binding on (GBRAIN_RLS_SCOPE_BINDING=1). A managed-sync preparation reads them through its
 * bounded view (persistence/bounded-reads.ts), which runs them under the claim clock's read deadline and signal. Master
 * issued both as `executeRaw` statements that the view bounded, so they stopped at the claim's cancel or deadline in
 * every configuration.
 *
 * Protects:
 * - with binding on, each read in a preparation whose claim already aborted refuses with the claim's reason and sends
 *   no statement;
 * - with binding on, each read in a preparation whose deadline already passed refuses with the preparation deadline
 *   error and sends no statement;
 * - with binding on, each read stalled on its connection ends at the claim's abort with the claim's reason, and its
 *   reserved connection is discarded, not released;
 * - with binding on, the chunker-version read binds `app.scopes` to the page's source, and a page the bound read cannot
 *   see fails closed (an error, so the importer never treats the page as trusted);
 * - with binding off, the chunker-version read sends exactly the statement it sent before, with no `app.scopes`;
 * - with binding on, a scoped read under a future read deadline in a request that was already cancelled refuses with
 *   an AbortError and sends no statement, and one cancelled while its statement is stalled ends with an AbortError
 *   and discards its connection (the request's cancel holds next to the claim's).
 * Fails when the scoped read path drops the claim's signal, the request's signal or the deadline, or the chunker-version read stops binding the
 * source or reads a hidden page as trusted.
 * No database: the engine runs on the recording fake.
 */
import { expect, test } from 'bun:test';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { boundedReads, PreparationDeadlineError } from '../src/core/persistence/bounded-reads.ts';
import { startClaimPhase } from '../src/core/persistence/claim-phase.ts';
import { withReadDeadline } from '../src/core/read-deadline.ts';
import { withRequestSignal } from '../src/core/request-signal.ts';
import { makeFakeSql } from './helpers/fake-postgres-sql.ts';
import { withEnv } from './helpers/with-env.ts';

const never = () => new Promise<never>(() => {});
const READS: Record<string, (engine: BrainEngine) => Promise<unknown>> = {
  readImageSealProbe: (e) => e.readImageSealProbe('default', 'images/a.png'),
  readPageChunkerVersion: (e) => e.readPageChunkerVersion(7, 'default'),
};

const rlsOn = (body: () => Promise<void>) => () => withEnv({ GBRAIN_RLS_SCOPE_BINDING: '1' }, body);
const rlsOff = (body: () => Promise<void>) => () => withEnv({ GBRAIN_RLS_SCOPE_BINDING: '0' }, body);

function engineOn(fake: ReturnType<typeof makeFakeSql>): PostgresEngine {
  const engine = new PostgresEngine();
  (engine as unknown as { _sql: unknown })._sql = fake.sql;
  return engine;
}
const settle = (p: Promise<unknown>) => Promise.race([p.then(() => 'resolved', (error: unknown) => error), Bun.sleep(1_000).then(() => 'still pending')]);

for (const [member, call] of Object.entries(READS)) {
  test(`RLS on: ${member} in a preparation whose claim already aborted refuses with the claim's reason and sends no statement`, rlsOn(async () => {
    const fake = makeFakeSql(() => []);
    const controller = new AbortController();
    const reason = { code: 'claim_cancelled' };
    controller.abort(reason);
    const outcome = await settle(call(boundedReads(engineOn(fake), startClaimPhase(Date.now(), controller.signal, 60_000))));
    expect(outcome).toBe(reason);
    expect(fake.statements().length).toBe(0);
  }));

  test(`RLS on: ${member} in a preparation whose deadline already passed refuses with the deadline error and sends no statement`, rlsOn(async () => {
    const fake = makeFakeSql(() => []);
    const outcome = await settle(call(boundedReads(engineOn(fake), startClaimPhase(Date.now() - 1_000, new AbortController().signal, 1))));
    expect(outcome).toBeInstanceOf(PreparationDeadlineError);
    expect(fake.statements().length).toBe(0);
  }));

  test(`RLS on: ${member} stalled on its connection ends at the claim's abort and discards the connection`, rlsOn(async () => {
    const counts = { discards: 0, releases: 0 };
    const fake = makeFakeSql(() => never());
    const reserve = fake.sql.reserve;
    fake.sql.reserve = async () => {
      const r = await reserve();
      r.discard = () => { counts.discards++; };
      const release = r.release;
      r.release = () => { counts.releases++; release(); };
      return r;
    };
    const controller = new AbortController();
    const reason = { code: 'preparation_deadline' };
    const pending = call(boundedReads(engineOn(fake), startClaimPhase(Date.now(), controller.signal, 60_000)));
    setTimeout(() => controller.abort(reason), 20);
    expect(await settle(pending)).toBe(reason);
    expect(counts).toEqual({ discards: 1, releases: 0 });
  }));
}

test("RLS on: readPageChunkerVersion binds app.scopes to the page's source", rlsOn(async () => {
  const fake = makeFakeSql((stmt) => (stmt.text.includes('chunker_version FROM pages') ? [{ chunker_version: -5 }] : []));
  expect(await engineOn(fake).readPageChunkerVersion(7, 'src-a')).toEqual({ chunker_version: -5 });
  const bind = fake.statements().find((s) => s.text.includes("set_config('app.scopes'"));
  expect(bind?.params).toContain('src-a');
}));

test('RLS on: readPageChunkerVersion fails closed when the bound read cannot see the page', rlsOn(async () => {
  const fake = makeFakeSql(() => []);
  const outcome = await settle(engineOn(fake).readPageChunkerVersion(7, 'src-a'));
  expect(outcome).toBeInstanceOf(Error);
  expect((outcome as { code?: string }).code).toBe('provenance_unverified');
}));

test('RLS off: readPageChunkerVersion sends exactly the statement it sent before, with no app.scopes', rlsOff(async () => {
  const fake = makeFakeSql(() => []);
  expect(await engineOn(fake).readPageChunkerVersion(7, 'src-a')).toBeNull();
  expect(fake.statements().map((s) => [s.text, s.params])).toEqual([['SELECT chunker_version FROM pages WHERE id = $1', [7]]]);
}));

test('RLS on: a scoped read under a future read deadline in an already-cancelled request refuses and sends no statement', rlsOn(async () => {
  const fake = makeFakeSql(() => []);
  const engine = engineOn(fake);
  const request = new AbortController();
  request.abort();
  const outcome = await settle(withRequestSignal(request.signal, () => withReadDeadline(Date.now() + 60_000, () => engine.readPageSnapshot('a', { sourceId: 'default' }))));
  expect((outcome as { name?: string }).name).toBe('AbortError');
  expect(fake.statements().length).toBe(0);
}));

test('RLS on: a scoped read under a future read deadline ends when its request is cancelled mid-read and discards the connection', rlsOn(async () => {
  const counts = { discards: 0, releases: 0 };
  const fake = makeFakeSql(() => never());
  const reserve = fake.sql.reserve;
  fake.sql.reserve = async () => {
    const r = await reserve();
    r.discard = () => { counts.discards++; };
    const release = r.release;
    r.release = () => { counts.releases++; release(); };
    return r;
  };
  const engine = engineOn(fake);
  const request = new AbortController();
  const pending = withRequestSignal(request.signal, () => withReadDeadline(Date.now() + 60_000, () => engine.readPageSnapshot('a', { sourceId: 'default' })));
  setTimeout(() => request.abort(), 20);
  expect(((await settle(pending)) as { name?: string }).name).toBe('AbortError');
  expect(counts).toEqual({ discards: 1, releases: 0 });
}));
