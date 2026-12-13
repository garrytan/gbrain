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
 *    A batch with pages commits both pages and reports queued mention-link effects.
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

test('put_pages commits both pages with equal full first and terminal receipts across arms', async () => {
  const pages = [{ slug: 'notes/a', content: '# A\n' }, { slug: 'notes/b', content: '# B\n' }];
  const requestId = '7f1c2b8e-0000-4000-8000-0000000000f2';
  const childIds = pageBatchChildRequestIds(requestId, 2);
  const results: any[] = [];
  const { disposePersistenceConsumer, startPersistenceConsumer } = await import('../../src/core/persistence/service.ts');
  for (const arm of arms()) {
    await resetArm(arm); const engine = arm.engine; const sites: string[] = [];
    const raw=engine.executeRaw;const refusals:any[]=[];
    engine.executeRaw=(async function(this:BrainEngine,...args:unknown[]){try{return await raw.apply(this,args as never);}catch(error){refusals.push({sql:args[0],stack:new Error().stack,code:(error as any).code});throw error;}}) as typeof raw;
    const recorded=recordingRaw(engine,sites);
    const consumer=startPersistenceConsumer(recorded,{engine:arm.backend} as never) as any;
    try {
      await consumer.withBackgroundEffectsPaused(async()=>{
      const got = await dispatchToolCall(recorded, 'put_pages', { pages, request_id: requestId, wait_ms: 1000 }, STDIO(arm.backend));
      expect(got.isError).toBeUndefined();
      const first = await dispatchToolCall(engine, 'put_pages', { request_id: requestId }, STDIO(arm.backend));
      const terminal = await dispatchToolCall(engine, 'put_pages', { request_id: requestId, wait_ms: 1000 }, STDIO(arm.backend));
      expect(first.isError).toBeUndefined(); expect(terminal.isError).toBeUndefined();
      const f = JSON.parse(textOf(first)), t = JSON.parse(textOf(terminal));
      for (const [i, page] of f.pages.entries()) {
        expect(page.request_id).toBe(childIds[i]);
        expect(page.revision).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
        expect(t.pages[i].revision).toBe(page.revision);
        const stored = await engine.getPage(pages[i].slug); expect(stored).not.toBeNull();
        if (stored && 'revision' in stored) expect(stored.revision).toBe(page.revision);
        expect(await engine.getChunks(pages[i].slug)).toHaveLength(1);
        expect(await engine.getLinks(pages[i].slug)).toEqual([]);
        expect(await engine.getTags(pages[i].slug)).toEqual([]);
        expect(await engine.getVersions(pages[i].slug)).toEqual([]);
      }
      const rows = await engine.listWriteRequestsByRequestIds(childIds); expect(rows).toHaveLength(2);
      for (const row of rows) {
        expect({state:row.state,code:row.error_code}).toEqual({state:'committed',code:null});
        expect((await engine.readRequestEffects(row.id)).find(e=>e.kind==='links')).toEqual({kind:'links',state:'queued',error_code:null,outcome:null,recovering:false});
      }
      if(arm.backend==='rust') expect(sites[0]).toBe('at rebuildPendingSegmentedProjections (src/core/page-body/projection.ts)');
      results.push({backend:arm.backend,first:f,terminal:t});
      });
      const finalRows=await engine.listWriteRequestsByRequestIds(childIds);
      const deadline=Date.now()+30000;let effects:any[]=[];
      do { effects=await Promise.all(finalRows.map(async row=>(await engine.readRequestEffects(row.id)).find(e=>e.kind==='links')));
        if(effects.every(e=>['committed','failed','cancelled'].includes(e?.state)))break;
        await new Promise<void>(resolve=>setImmediate(resolve));
      }while(Date.now()<deadline);
      const final={effects,links:await Promise.all(pages.map(p=>engine.getLinks(p.slug))),backlinks:await Promise.all(pages.map(p=>engine.getBacklinks(p.slug))),receipt:JSON.parse(textOf(await dispatchToolCall(recorded,'put_pages',{request_id:requestId},STDIO(arm.backend))))};
      console.log('FINAL LINK STATE',arm.backend,JSON.stringify(final));
      results[results.length-1].final=final;
      if(arm.backend==='rust'){
        // TODO LINKS-WORKER-1 (owner: this lane, next slice): fresh Rust mention-link effects never drain through raw_sql.
        expect(final.effects).toEqual(pages.map(()=>({kind:'links',state:'queued',error_code:null,outcome:null,recovering:false})));
        expect(final.receipt.links).toEqual({state:'queued',pages:2,added:0,why:'Mention links from [[wikilinks]] to existing pages are built after commit; read this batch again with put_pages {request_id} to see them settle. Do not add them by hand.'});
        const {runPersistenceEffects}=await import('../../src/core/persistence/effects.ts');
        const {hostIdFor}=await import('../../src/core/persistence/identity.ts');
        try{await runPersistenceEffects(recorded,{engine:'rust'} as never,{hostId:hostIdFor(engine),limit:20});throw new Error('LINKS-WORKER-1 unexpectedly served');}
        catch(error){console.log('LINKS-WORKER-1 GATE',JSON.stringify({stack:(error as Error).stack,...JSON.parse(JSON.stringify(error))}));expect(error).toMatchObject({code:'engine_capability_missing',reason:'raw_sql',detail:'member=hasRearmableTargets capability=raw_sql outcome=none written=nothing'});expect((error as Error).stack).toContain('requireLegacyPart5Sql');}

      }else{
        expect(final.effects).toEqual(pages.map(()=>({kind:'links',state:'committed',error_code:null,outcome:{added:0,links:'committed',removed:0,skipped_targets:[]},recovering:false})));
        expect(final.receipt.links).toEqual({state:'committed',pages:2,added:0});
      }
      expect(final.links).toEqual([[],[]]);expect(final.backlinks).toEqual([[],[]]);
    } finally { await disposePersistenceConsumer(recorded);engine.executeRaw=raw; }
  }
  const vary = pages.map((_,i)=>new Set(results.map(r=>r.first.pages[i].revision)).size>1);
  for (const result of results) for (const phase of ['first','terminal']) {
    const receipt = structuredClone(result[phase]);
    receipt.pages.forEach((p:any,i:number)=>{p.request_id='<child-id>'; if(vary[i])p.revision='<revision>';});
    expect(receipt).toEqual({batch_request_id:requestId,source_id:'default',state:'committed',terminal:true,
      counts:{total:2,committed:2,pending:0,failed:0},next:{action:'done'},
      links:{state:'queued',pages:2,added:0,why:'Mention links from [[wikilinks]] to existing pages are built after commit; read this batch again with put_pages {request_id} to see them settle. Do not add them by hand.'},
      pages:pages.map((page,index)=>({index,slug:page.slug,request_id:'<child-id>',state:'committed',revision:vary[index]?'<revision>':results[0].first.pages[index].revision,status:'created_or_updated',embedding_state:'queued'}))});
    result[phase]=receipt;
  }
  for(const phase of ['first','terminal']) for(const result of results) expect(JSON.stringify(result[phase])).toBe(JSON.stringify(results[0][phase]));
  console.log('REVISION CASE batch: '+vary.map((v,i)=>`page ${i}: ${v?'varied; valid UUID checked, stable first/terminal, masked':'byte-equal; exact comparison'}`).join('; '));
},120_000);
