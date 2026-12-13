/**
 * C1 carry parity: the journal read behind put_pages (persistence/page-batch.ts readBatch), on every arm (PGLite
 * always; Postgres with DATABASE_URL; Rust through test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a batch's rows are the journal rows whose request id is one of the batch's child ids, written by the
 *    caller's principal, whose batch marker names this batch, in marker index order. The SQL engines read them with
 *    one statement (kept byte for byte); an engine without raw SQL reads the same ids through the typed
 *    `listWriteRequestsByRequestIds` and keeps the caller's principal in TypeScript. On the same rows the typed read
 *    returns exactly what the statement returns: other principals, ids outside the list and repeated ids included.
 *  - Contract, put_pages on Rust: a poll for a batch the caller never sent answers not_found, as on PGLite. A batch
 *    with pages still ends on ONE whole-call refusal (never a per-page "failed" batch receipt), now at the next raw
 *    read, the write-request lookup (persistence/journal.ts getWriteRequest); its envelope is the same bytes as the
 *    refusal the batch read gave before.
 *  - Regression: readBatch read the journal through raw SQL, so every put_pages call on a Rust brain stopped there.
 *  - Why existing coverage misses it: the put_pages tests run on the SQL engines only.
 *  - Seam: none. Real engines, typed members and the MCP dispatcher.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import type { WriteRequestGroupInsert } from '../../src/core/engine-sql/persistence-journal.ts';
import type { Principal, WriteRequest } from '../../src/core/persistence/model.ts';
import * as pageBatch from '../../src/core/persistence/page-batch.ts';
import { pageBatchChildRequestId, pageBatchChildRequestIds } from '../../src/core/persistence/page-batch-id.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest, arms, resetArm } = parityArms(testBackends());

const PA = 'c0000000-0000-4000-8000-0000000000aa';
const PB = 'c0000000-0000-4000-8000-0000000000bb';
const OUTSIDE = 'c0000000-0000-4000-8000-0000000000cc';
const BATCH = 'batch-c1-read';
const child = (index: number) => pageBatchChildRequestId(BATCH, index);

/** The readBatch statement (persistence/page-batch.ts), byte for byte, to read the same rows on a SQL arm. */
const READ_BATCH_SQL = `SELECT * FROM persistence_requests
    WHERE principal_kind=$1 AND principal_id=$2 AND request_id=ANY($3::uuid[])`;

async function incarnationOf(engine: BrainEngine, backend: string): Promise<string> {
  if (backend === 'rust') {
    const { brain } = (engine as RustEngine).openStore('insertWriteRequestGroup');
    await brain.lockPersistenceCounters(['fixture-batch']);
    return (await brain.readSourceState('default')).incarnation;
  }
  await engine.lockPersistenceCounters(['fixture-batch']);
  return (await engine.readSourceMembership('default'))!.incarnation;
}

/** One journal group for `principalId`: [request id, slug, batch marker]. */
function group(principalId: string, incarnation: string, items: Array<[string, string, Record<string, unknown>]>): WriteRequestGroupInsert {
  return { principalKind: 'local_cli', principalId, operation: 'put_page', sourceId: 'default', sourceIncarnation: incarnation,
    worktreeId: null, topologyGeneration: null, authority: { attestedOp: 'put_page' }, admitterVersion: 'fixture', admitterHostId: null,
    counterKeys: ['fixture-batch'], items: items.map(([requestId, slug, marker]) => ({ requestId, pageId: null, slug, digest: `digest-${slug}`,
      intent: { content: slug, page_batch: marker }, intentBytes: 10, terminalReservation: 10000, clientRequestId: null })) };
}

/**
 * The fixture: the caller (PA) wrote children 2 and 0 of the batch, in that order, a child id whose marker names
 * another batch, and a marker of this batch under an id outside the batch's ids; another principal (PB) wrote child 1.
 */
async function seed(engine: BrainEngine, backend: string): Promise<void> {
  const incarnation = await incarnationOf(engine, backend);
  await engine.insertWriteRequestGroup(group(PA, incarnation, [
    [child(2), 'notes/two', { id: BATCH, index: 2, size: 3 }],
    [child(0), 'notes/zero', { id: BATCH, index: 0, size: 3 }],
    [child(4), 'notes/other-batch', { id: 'another-batch', index: 4, size: 5 }],
    [OUTSIDE, 'notes/outside', { id: BATCH, index: 1, size: 3 }],
  ]));
  await engine.insertWriteRequestGroup(group(PB, incarnation, [[child(1), 'notes/one', { id: BATCH, index: 1, size: 3 }]]));
}

const byRequest = (rows: WriteRequest[]) => [...rows].sort((a, b) => a.request_id < b.request_id ? -1 : a.request_id > b.request_id ? 1 : 0);
const view = (rows: WriteRequest[]) => rows.map(r => ({ request: r.request_id, principal: `${r.principal_kind}:${r.principal_id}`, slug: r.slug,
  state: r.state, intent: r.intent }));

describe('C1 carry: the put_pages batch read', () => {
  parityTest('the batch read keeps the caller\'s rows of this batch in index order, and the typed read equals the SQL statement', {
    methods: ['lockPersistenceCounters', 'insertWriteRequestGroup', 'listWriteRequestsByRequestIds'],
  }, async (engine, backend) => {
    await seed(engine, backend);
    const caller: Principal = { kind: 'local_cli', id: PA };
    const ids = pageBatchChildRequestIds(BATCH, pageBatch.PAGE_BATCH_MAX_PAGES);
    // Repeated ids and ids no row holds read the same as the plain list.
    const listed = [...ids, child(2), child(0), child(2)];
    const typed = byRequest(await pageBatch.typedBatchRequestRows(engine, caller, listed));
    expect(typed.map(r => r.request_id)).toEqual(byRequest([child(0), child(2), child(4)].map(request_id => ({ request_id }) as WriteRequest)).map(r => r.request_id));
    if (backend !== 'rust') {
      // The typed read on SQL data returns exactly the statement's rows, every column.
      const statement = byRequest(await engine.executeRaw<WriteRequest>(READ_BATCH_SQL, ['local_cli', PA, listed]));
      expect(typed).toEqual(statement);
      expect(byRequest(await pageBatch.typedBatchRequestRows(engine, caller, ids))).toEqual(byRequest(await engine.executeRaw<WriteRequest>(READ_BATCH_SQL, ['local_cli', PA, ids])));
      expect(await pageBatch.typedBatchRequestRows(engine, { kind: 'local_stdio', id: PA }, ids)).toEqual([]);
    }
    const batch = await pageBatch.readBatchRows(engine, caller, BATCH);
    expect(batch.map(r => r.slug)).toEqual(['notes/zero', 'notes/two']);
    const other = await pageBatch.readBatchRows(engine, { kind: 'local_cli', id: PB }, BATCH);
    expect(other.map(r => r.slug)).toEqual(['notes/one']);
    return { typed: view(typed), batch: view(batch), other: view(other) };
  });
});

const STDIO = (backend: string) => ({ remote: true, transport: 'stdio', sourceId: 'default', config: { engine: backend } }) as never;
type Envelope = { content?: Array<{ text?: string }>; isError?: boolean };
const textOf = (got: unknown) => (got as Envelope).content?.[0]?.text ?? '';

describe('C1 carry: put_pages over MCP', () => {
  parityTest('a put_pages poll for a batch the caller never sent answers not_found on every arm', {
    methods: ['listWriteRequestsByRequestIds'],
  }, async (engine, backend) => {
    const poll = '7f1c2b8e-0000-4000-8000-0000000000f1';
    // The journal holds no child of that batch.
    expect(await engine.listWriteRequestsByRequestIds(pageBatchChildRequestIds(poll, pageBatch.PAGE_BATCH_MAX_PAGES))).toEqual([]);
    const got = await dispatchToolCall(engine, 'put_pages', { request_id: poll }, STDIO(backend));
    const envelope = JSON.parse(textOf(got)) as { code?: string; message?: string };
    expect({ isError: (got as Envelope).isError, code: envelope.code, message: envelope.message }).toEqual({
      isError: true, code: 'not_found', message: 'No accessible put_pages batch has that request_id, so its outcome is unknown to this caller.',
    });
    return textOf(got);
  });
});

/** The whole-call refusal a put_pages with pages answered on Rust before the batch read was served, byte for byte. */
const RAW_SQL_REFUSAL = {
  class: 'caller',
  code: 'engine_capability_missing',
  contract_version: 1,
  detail: 'member=executeRaw capability=raw_sql outcome=none written=nothing',
  docs: 'https://github.com/garrytan/gbrain/blob/master/docs/ENGINES.md#the-rust-engine-shell',
  docs_cmd: ['gbrain', 'errors', 'engine_capability_missing'],
  error: 'engine_capability_missing',
  message: "This brain's engine does not support executeRaw yet (it needs the raw_sql capability), so nothing ran.",
  reason: 'raw_sql',
  retryable: false,
  suggestion: 'Run it on a pglite or postgres brain, or wait for a gbrain release whose Rust engine supports it.',
};

/** The engine, with the caller frame of each raw SQL call recorded (the first frame outside this file). */
function recordingRaw(engine: BrainEngine, sites: string[]): BrainEngine {
  return new Proxy(engine, {
    get(next, prop, receiver) {
      const value = Reflect.get(next, prop, receiver);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        if (prop === 'executeRaw') {
          const frames = (new Error().stack ?? '').split('\n').slice(1).filter(f => !f.includes('c1-carry-page-batch-read.test.ts'));
          sites.push((frames[0] ?? '').trim().replace(/:\d+:\d+\)$/, ')').replace(/\(.*\/src\//, '(src/'));
        }
        return (value as (...a: unknown[]) => unknown).apply(engine, args);
      };
    },
  });
}

test('rust: put_pages with pages ends on one whole-call refusal at the write-request lookup, the same bytes as before', async () => {
  const arm = arms().find(a => a.backend === 'rust');
  if (!arm) return;
  await resetArm(arm);
  const sites: string[] = [];
  const pages = [{ slug: 'notes/a', content: '---\ntype: note\ntitle: A\n---\nAlpha body.\n' }, { slug: 'notes/b', content: '---\ntype: note\ntitle: B\n---\nBeta body.\n' }];
  const got = await dispatchToolCall(recordingRaw(arm.engine, sites), 'put_pages', { pages, request_id: '7f1c2b8e-0000-4000-8000-0000000000f2', wait_ms: 1000 }, STDIO('rust'));
  const text = textOf(got);
  // One error for the whole call: no batch receipt, no per-page outcome.
  expect({ isError: (got as Envelope).isError, receipt: text.includes('batch_request_id'), perPage: text.includes('fix_pages') })
    .toEqual({ isError: true, receipt: false, perPage: false });
  expect(JSON.parse(text)).toEqual(RAW_SQL_REFUSAL);
  // The first raw read the call reached is the write-request lookup, not the batch read.
  expect(sites[0]).toBe('at getWriteRequest (src/core/persistence/journal.ts)');
  // Nothing was written.
  expect((await arm.engine.listWriteRequestsByRequestIds(pageBatchChildRequestIds('7f1c2b8e-0000-4000-8000-0000000000f2', 2)))).toEqual([]);
});
