/**
 * C1 census (effect-facts.ts:117): the facts-absorb job's page check (`readFactsBackstopJobPage`) reads its write request
 * through the typed member `readWriteRequestById`, so a Rust brain checks a durable facts job against its request instead
 * of refusing raw SQL.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a job whose request is committed for this page revision gets its page; a request that is unknown, for
 *    another revision or for a page that moved on is `superseded`; an id that is not a uuid is `invalid_write_request`
 *    (nothing read); a writer grant narrowed after the put is `permission_denied`. Every arm answers the same. The page
 *    check sends no `executeRaw` of its own. On the SQL engines the member sends the statement and parameters the raw
 *    read sent at 1859a45849 (frozen below), on the same lane, with or without a transaction.
 *  - Regression: the page check sent `SELECT * FROM persistence_requests WHERE id=$1::uuid` through executeRaw, which the
 *    Rust engine never serves (engine_capability_missing, raw_sql), so a Rust brain failed every durable facts-absorb
 *    job that carried its write request.
 *  - Why existing coverage misses it: persistence-facts-backstop runs PGLite only, and c1-facts-backstop-dispatch proves
 *    the effect dispatch, not the job's own page check.
 *  - Seam: the recording case runs PostgresEngine on the recording fake (no database). The arm case uses real engines;
 *    spyOn records calls without replacing them, and the executeRaw count takes only calls from effect-facts.ts (its
 *    stack frame). The narrowed-grant case sets the grant by SQL, so it runs on the SQL arms only.
 *
 * Strict: a typed `engine_capability_missing` from any parity call fails the case.
 */
import { describe, expect, spyOn, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { GBrainConfig } from '../../src/core/config.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { submissionAuthority } from '../../src/core/persistence/authority.ts';
import { admitWrite, claimNextWrite } from '../../src/core/persistence/journal.ts';
import { localHostId, registerLocalWriter } from '../../src/core/persistence/identity.ts';
import { preparePageMutation } from '../../src/core/persistence/page-prepare.ts';
import { publishMutation } from '../../src/core/persistence/coordinator.ts';
import { readFactsBackstopJobPage } from '../../src/core/persistence/effect-facts.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';
import { LATEST_SCHEMA_VERSION } from '../../src/core/schema-migrations/latest.generated.ts';
import { makeFakeSql } from '../helpers/fake-postgres-sql.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { withEnv } from '../helpers/with-env.ts';
import { parityArms, type ParityBackend } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';

const { arms, resetArm } = parityArms(testBackends());
const SOURCE = 'default';
const SLUG = 'notes/example';
const CONTENT = `---\ntype: note\ntitle: Field notes\n---\n\n${'A useful substantive record of this project and its current status. '.repeat(4)}`;
const configFor = (backend: ParityBackend) => ({ engine: backend, embedding_disabled: true }) as unknown as GBrainConfig;

/** The request read the page check sent through executeRaw at 1859a45849, verbatim. */
const FROZEN = 'SELECT * FROM persistence_requests WHERE id=$1::uuid';
const FROZEN_SHA = '7e7bc3132f48078a592cb17db49bccdda20576aea00086dffac5a9d1a0824fdd';
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

test('the frozen statement is the 1859a45849 literal', () => {
  expect(sha(FROZEN)).toBe(FROZEN_SHA);
});

/** Runs `fn` on a recording PostgresEngine whose fake answers the request read with `row`; the trace and the result. */
async function recorded(row: Record<string, unknown> | null, fn: (engine: BrainEngine) => Promise<unknown>) {
  const fake = makeFakeSql((s: { text: string }) => (s.text === FROZEN && row ? [row] : []));
  const engine = new PostgresEngine();
  (engine as unknown as { _sql: unknown })._sql = fake.sql;
  const result = (await fn(engine)) ?? null;
  return { trace: fake.trace, result };
}

test('readWriteRequestById sends the raw read on the same lane, with or without a transaction, with the same answer', async () => {
  const id = '0b0f6c1e-2a3b-4c5d-8e9f-0a1b2c3d4e5f';
  const found = { id, state: 'committed', slug: SLUG, source_id: SOURCE };
  let cases = 0;
  for (const row of [found, null]) {
    const master = await recorded(row, async e => (await e.executeRaw(FROZEN, [id]))[0] ?? null);
    const now = await recorded(row, e => e.readWriteRequestById(id));
    expect(now).toEqual(master);
    expect(master.trace.filter(t => t.kind === 'query').map(t => (t as { text: string }).text)).toEqual([FROZEN]);
    const masterTx = await recorded(row, e => e.transaction(async tx => (await tx.executeRaw(FROZEN, [id]))[0] ?? null));
    const nowTx = await recorded(row, e => e.transaction(tx => tx.readWriteRequestById(id)));
    expect(nowTx).toEqual(masterTx);
    expect(masterTx.trace.some(t => t.kind === 'query' && t.lane === 'tx')).toBe(true);
    cases += 2;
  }
  expect(cases).toBe(4);
});

async function withHome<T>(run: () => Promise<T>): Promise<T> {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'gbrain-facts-job-page-')));
  try { return await withEnv({ GBRAIN_HOME: home }, run); }
  finally { rmSync(home, { recursive: true, force: true }); }
}

/** A local CLI put_page of CONTENT, admitted, claimed and published; resolves the committed request and its writer. */
async function cliPutPage(engine: BrainEngine, backend: ParityBackend): Promise<{ requestId: string; writerId: string }> {
  const config = configFor(backend);
  await engine.setConfig('version', String(LATEST_SCHEMA_VERSION));
  const writer = await registerLocalWriter(engine, 'cli');
  const incarnation = String((await engine.readSourceState(SOURCE))!.incarnation);
  const ctx = { engine, config, dryRun: false, remote: false, sourceId: SOURCE, logger: { info() {}, warn() {}, error() {} } } as unknown as OperationContext;
  const authority = await submissionAuthority(ctx, 'put_page', SOURCE, incarnation, SLUG);
  await admitWrite(engine, { principal: authority.principal, authority, operation: 'put_page', sourceId: SOURCE, sourceIncarnation: incarnation,
    slug: SLUG, pageId: null, requestId: randomUUID(), callerIntent: { content: CONTENT }, intent: { content: CONTENT } } as never);
  const row = (await claimNextWrite(engine, localHostId()))!;
  const committed = await publishMutation(engine, row, await preparePageMutation(engine, row, config)) as { id: string };
  return { requestId: committed.id, writerId: writer.id };
}

const failure = (caught: unknown) => `${(caught as { code?: unknown }).code ?? 'no code'}: ${(caught as Error).message}`;
/** The page check's answer, with the page reduced to the fields every arm shares. */
const check = (engine: BrainEngine, data: Record<string, unknown>) => readFactsBackstopJobPage(engine, data).then(
  r => ('page' in r && r.page ? { page: { id: Number(r.page.id), slug: r.page.slug } } : r),
  caught => ({ error: failure(caught) }));

/** Sets an own `key` on `target` that reports its arguments to `seen`, then calls the method it shadows; returns the undo. */
function wrapOwn(target: object, key: string, seen: (args: unknown[]) => void): () => void {
  const t = target as Record<string, unknown>;
  const own = Object.prototype.hasOwnProperty.call(t, key);
  const original = t[key] as (...a: unknown[]) => unknown;
  t[key] = function (this: unknown, ...args: unknown[]) { seen(args); return original.apply(this, args); };
  return () => { if (own) t[key] = original; else delete t[key]; };
}

type Seen = { forms: Record<string, unknown>; asked: unknown[]; raw: string[]; sent: unknown[] };

describe('engine parity: the facts-absorb job page check', () => {
  test('a committed, unknown, stale, malformed and moved-on request answer the same on every arm', async () => {
    const seen: Record<string, Seen> = {};
    for (const arm of arms()) {
      await resetArm(arm);
      const { engine, backend } = arm;
      seen[backend] = await withHome(async () => {
        try {
          const { requestId } = await cliPutPage(engine, backend);
          const snapshot = (await engine.readPageSnapshot(SLUG, { sourceId: SOURCE }))!;
          const data = { slug: SLUG, sourceId: SOURCE, persistence_request_id: requestId, page_id: snapshot.page.id, revision: snapshot.revision };
          const asked = spyOn(engine, 'readWriteRequestById');
          const raw: string[] = [];
          const restoreRaw = wrapOwn(engine, 'executeRaw', a => {
            if (((new Error().stack ?? '').split('\n')[3] ?? '').includes('src/core/persistence/effect-facts.ts')) raw.push(String(a[0]));
          });
          // What the SQL engines send for the request read (Postgres runUnsafe, PGLite db.query); the Rust arm sends no SQL.
          const sent: unknown[] = [];
          const record = (sql: unknown, params: unknown) => { if (sql === FROZEN) sent.push({ sql, params }); };
          const restoreSql = backend === 'postgres' ? wrapOwn(engine, 'runUnsafe', a => record(a[1], a[2]))
            : backend === 'pglite' ? wrapOwn((engine as unknown as { db: object }).db, 'query', a => record(a[0], a[1]))
              : () => {};
          const forms: Record<string, unknown> = {};
          try {
            forms.committed = await check(engine, data);
            forms.unknown = await check(engine, { ...data, persistence_request_id: randomUUID() });
            forms.staleRevision = await check(engine, { ...data, revision: Number(data.revision) + 1 });
            forms.malformed = await check(engine, { ...data, persistence_request_id: 'not-a-uuid' });
            await engine.putPage(SLUG, { type: 'note', title: 'Moved on', compiled_truth: 'Rewritten.', timeline: '', frontmatter: {} } as never, { sourceId: SOURCE } as never);
            forms.movedOn = await check(engine, data);
          } finally {
            restoreSql();
            restoreRaw();
          }
          const askedIds = asked.mock.calls.map(c => c[0]);
          asked.mockRestore();
          return { forms, asked: askedIds.map(id => (id === requestId ? 'request' : 'other')), raw, sent: sent.map(s => ({ ...(s as object), params: (s as { params: unknown[] }).params.map(p => (p === requestId ? 'request' : 'other')) })) };
        } finally { await disposePersistenceConsumer(engine); }
      });
    }
    const sql = seen.pglite;
    expect(sql.forms).toEqual({
      committed: { page: { id: expect.any(Number), slug: SLUG } },
      unknown: { skipped: 'superseded' },
      staleRevision: { skipped: 'superseded' },
      malformed: { skipped: 'invalid_write_request' },
      movedOn: { skipped: 'superseded' },
    });
    // Every arm answers every form the same (before the change, the Rust arm refused raw_sql on all but the malformed id).
    for (const backend of Object.keys(seen)) expect({ backend, forms: seen[backend].forms }).toEqual({ backend, forms: sql.forms });
    // The malformed id is refused before any read; the other four forms read their request once each, through the member.
    const frozenSent = [{ sql: FROZEN, params: ['request'] }, { sql: FROZEN, params: ['other'] }, { sql: FROZEN, params: ['request'] }, { sql: FROZEN, params: ['request'] }];
    for (const backend of Object.keys(seen)) {
      expect({ backend, asked: seen[backend].asked, raw: seen[backend].raw }).toEqual({ backend, asked: ['request', 'other', 'request', 'request'], raw: [] });
      expect({ backend, sent: seen[backend].sent }).toEqual({ backend, sent: backend === 'rust' ? [] : frozenSent });
    }
    expect(Object.keys(seen).sort()).toEqual(['pglite', ...('postgres' in seen ? ['postgres'] : []), ...(rustArmRequested() ? ['rust'] : [])].sort());
  }, 120_000);
});

for (const backend of testBackends()) {
  test(`facts-absorb job page check ${backend}: a writer grant narrowed after the put skips the extraction (permission_denied)`, async () => {
    const arm = arms().find(a => a.backend === backend)!;
    await resetArm(arm);
    const engine = arm.engine;
    await withHome(async () => {
      try {
        const { requestId, writerId } = await cliPutPage(engine, backend);
        const snapshot = (await engine.readPageSnapshot(SLUG, { sourceId: SOURCE }))!;
        await engine.executeRaw("UPDATE persistence_local_writers SET grant_ceiling=jsonb_set(grant_ceiling,'{slugPrefixes}','[\"notes/\"]'::jsonb) WHERE id=$1::uuid", [writerId]);
        expect(await check(engine, { slug: SLUG, sourceId: SOURCE, persistence_request_id: requestId, page_id: snapshot.page.id, revision: snapshot.revision }))
          .toEqual({ skipped: 'permission_denied' });
      } finally { await disposePersistenceConsumer(engine); }
    });
  }, 60_000);
}
