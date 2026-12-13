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
 *  - Contract, put_pages on Rust: a poll for a batch the caller never sent answers not_found, as on PGLite.
 *    A batch with pages ends on a terminal failed batch receipt: both pages fail at publication, no page is written.
 *    The shared receipt builder keeps top-level keys; per-page keys reflect each page outcome.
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
    methods: ['insertWriteRequestGroup', 'listWriteRequestsByRequestIds', 'readWriteRequestsByRequestIds'],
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

/** The whole-call refusal before the batch read was served. */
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

const PUBLICATION_FAILED = {
  error: RAW_SQL_REFUSAL.error, code: RAW_SQL_REFUSAL.code, message: RAW_SQL_REFUSAL.message,
  suggestion: 'The put_page write (request_id <child-id>) ended failed with engine_capability_missing; it will not publish. Read the receipt and the current state before deciding to submit again; a new attempt needs a new request_id.',
  write_request: { request_id: '<child-id>', state: 'failed', retry_after_ms: null, outcome: {}, created_at: '<timestamp>', updated_at: '<timestamp>' },
  write_error: 'storage_error',
};

test('rust: put_pages with pages ends on a terminal failed batch receipt, both pages failed at publication, no page written', async () => {
  const arm = arms().find(a => a.backend === 'rust');
  if (!arm) return;
  await resetArm(arm);
  const sites: string[] = [];
  const pages = [{ slug: 'notes/a', content: '# A\n' }, { slug: 'notes/b', content: '# B\n' }];
  const requestId = '7f1c2b8e-0000-4000-8000-0000000000f2';
  const got = await dispatchToolCall(recordingRaw(arm.engine, sites), 'put_pages', { pages, request_id: requestId, wait_ms: 1000 }, STDIO('rust'));
  const receipt = JSON.parse(textOf(got));
  expect((got as Envelope).isError).toBeUndefined();
  const childIds = pageBatchChildRequestIds(requestId, 2);
  // Normalize only pages[*].request_id, child ids in error.suggestion/error.write_request.request_id,
  // and error.write_request.created_at/updated_at. The fixed batch id stays unchanged.
  const normalized = structuredClone(receipt);
  for (const [index, page] of normalized.pages.entries()) {
    expect(page.request_id).toBe(childIds[index]);
    expect(page.error.write_request.request_id).toBe(childIds[index]);
    for (const key of ['created_at', 'updated_at']) {
      expect(Number.isFinite(Date.parse(page.error.write_request[key]))).toBe(true);
      page.error.write_request[key] = '<timestamp>';
    }
    page.request_id = '<child-id>';
    page.error.suggestion = page.error.suggestion.replace(childIds[index], '<child-id>');
    page.error.write_request.request_id = '<child-id>';
    expect(page.error).toEqual(PUBLICATION_FAILED);
  }
  expect(normalized).toEqual({
    batch_request_id: requestId, source_id: 'default', state: 'failed', terminal: true,
    counts: { total: 2, committed: 0, pending: 0, failed: 2 },
    next: { action: 'fix_pages', why: '2 page(s) did not commit. Each carries its own error with what to change. Resubmit only those pages, corrected, in a new put_pages call with a new request_id; committed pages are done.' },
    links: { state: 'off', why: 'No mention-link pass was queued: links are built only for remote writes while auto_link and mcp.remote_auto_links are on. Add links with add_link if you need them.' },
    pages: pages.map((page, index) => ({ index, slug: page.slug, request_id: '<child-id>', state: 'failed', error: PUBLICATION_FAILED })),
  });
  // The recorder first sees background projection upkeep; the preserved census records the publication stop at valid-time-advisory.ts:25:30.
  expect(sites[0]).toBe('at rebuildPendingSegmentedProjections (src/core/page-body/projection.ts)');
  const rows = await arm.engine.listWriteRequestsByRequestIds(childIds);
  expect(rows).toHaveLength(2);
  for (const row of rows) expect({ state: row.state, code: row.error_code }).toEqual({ state: 'failed', code: 'engine_capability_missing' });
  // Typed reads on Rust prove no canonical page or dependent rows were published.
  for (const { slug } of pages) {
    expect(await arm.engine.getPage(slug)).toBeNull();
    expect(await arm.engine.getChunks(slug)).toEqual([]);
    expect(await arm.engine.getLinks(slug)).toEqual([]);
    expect(await arm.engine.getTags(slug)).toEqual([]);
    expect(await arm.engine.getVersions(slug)).toEqual([]);
  }
  for (const sqlArm of arms().filter(a => a.backend !== 'rust')) {
    await resetArm(sqlArm);
    const sql = JSON.parse(textOf(await dispatchToolCall(sqlArm.engine, 'put_pages', { pages, request_id: requestId, wait_ms: 1000 }, STDIO(sqlArm.backend))));
    expect(Object.keys(receipt).sort()).toEqual(Object.keys(sql).sort());
    // SQL commits this fixture and Rust fails it; the shared builder shapes page keys by outcome (SQL failed shape: refuse-lowering-10859.test.ts).
    expect(Object.keys(receipt.pages[0]).sort()).toEqual(['error', 'index', 'request_id', 'slug', 'state']);
    expect(Object.keys(sql.pages[0]).sort()).toEqual(['embedding_state', 'index', 'request_id', 'revision', 'slug', 'state', 'status']);
  }
}, 120_000);
