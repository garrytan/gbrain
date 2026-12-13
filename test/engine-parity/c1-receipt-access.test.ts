/**
 * C1 receipt authorization: the get/list/cancel receipt paths reread their caller's current grant. A revoked,
 * missing or wrong-lane registration refuses. Source, operation and slug-prefix ceilings intersect with the
 * connection's ceilings. Locking reads keep the existing SQL FOR SHARE spelling; no credential hash is selected.
 * Regression: receiptAccess sent raw SQL even though a remember had committed on Rust. Existing progress-reader
 * tests never entered receipt authorization. These cases use real registrations and receiptAccess on all three
 * engines. The new local receipt read also proves its shadow publishes nothing, just like the old SELECT.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { renderFragment } from '../../src/core/engine-sql/fragment.ts';
import { receiptAccess } from '../../src/core/ops/persistence.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { wrapShadowEngine } from '../../src/shadow/wrapper.ts';
import { newMirrorCounters } from '../../src/shadow/mirror.ts';
import type { Invalidation } from '../../src/shadow/invalidations.ts';
import { followerEffect } from './shadow-follower-effect.ts';

const { arms, resetArm } = parityArms(testBackends());
const WRITER = 'c0480000-0000-4000-8000-000000000001';
const MISSING = 'c0480000-0000-4000-8000-000000000002';
const GRANT = { sourceIds: ['default'], operations: ['get_write_request', 'cancel_write_request'], scopes: ['read', 'write'], slugPrefixes: ['notes/'] };
const SQL = 'SELECT lane,revoked_at,grant_ceiling FROM persistence_local_writers WHERE id=$1::uuid';
const methods = (engine: BrainEngine) => engine as BrainEngine & {
  localWriterReceiptGrant(id: string, opts?: { lock?: boolean }): Promise<{ lane: string; revoked_at: unknown; grant_ceiling: typeof GRANT } | undefined>;
};
function context(engine: BrainEngine, kind = 'local_stdio', id = WRITER): OperationContext {
  return { engine, remote: kind !== 'local_cli', sourceId: 'default', config: { engine: engine.kind, embedding_disabled: true },
    auth: { principal: { kind, id }, scopes: ['read', 'write'], boundSlugPrefixes: ['notes/nested/'] },
    dryRun: false, logger: { info() {}, warn() {}, error() {} } } as unknown as OperationContext;
}
const outcome = (p: Promise<unknown>) => p.then(() => 'ok', (e: { code?: string }) => e.code ?? 'uncoded');

for (const backend of [...testBackends(), ...(process.env.GBRAIN_TEST_RUST_ARM === '1' ? ['rust'] : [])]) {
  describe(`receipt access ${backend}`, () => {
    test('a current stdio grant intersects ceilings; a missing, revoked or wrong-lane writer refuses', async () => {
      const arm = arms().find(a => a.backend === backend)!;
      await resetArm(arm);
      const { engine } = arm;
      await engine.insertLocalWriterRow({ id: WRITER, lane: 'stdio', credentialHash: 'receipt-fixture', grant: GRANT });
      const access = await receiptAccess(context(engine), 'get_write_request');
      expect(access).toEqual({ principal: { kind: 'local_stdio', id: WRITER }, operations: GRANT.operations,
        slugPrefixes: ['notes/nested/'], sourceIds: ['default'] });
      expect(await outcome(receiptAccess(context(engine), 'list_write_requests'))).toBe('permission_denied');
      expect(await outcome(receiptAccess(context(engine, 'local_cli'), 'get_write_request'))).toBe('permission_denied');
      expect(await outcome(receiptAccess(context(engine, 'local_stdio', MISSING), 'get_write_request'))).toBe('permission_denied');
      expect(await outcome(receiptAccess(context(engine, 'oauth_client', 'absent-client'), 'get_write_request'))).toBe('permission_denied');
      expect(await outcome(receiptAccess(context(engine, 'legacy_token', '12345678-1234-4234-8234-123456789abc'), 'get_write_request'))).toBe('permission_denied');
      await engine.revokeLocalWriterRow(WRITER);
      expect(await outcome(receiptAccess(context(engine), 'get_write_request'))).toBe('permission_denied');
    }, 60_000);

    test('all current grant denials keep the same code, message and suggestion, including cancellation locks', async () => {
      const arm = arms().find(a => a.backend === backend)!;
      await resetArm(arm);
      const { engine } = arm;
      const expected = { code: 'permission_denied', message: 'This writer grant does not include the requested receipt operation.',
        suggestion: 'Explicitly regrant the required receipt operation. Existing operation snapshots do not expand during upgrades.' };
      const denied = async (ctx: OperationContext) => {
        for (const lock of [false, true]) {
          const got = await receiptAccess(ctx, lock ? 'cancel_write_request' : 'get_write_request', lock).then(() => 'unexpected success',
            (e: { code: string; message: string; suggestion: string }) => ({ code: e.code, message: e.message, suggestion: e.suggestion }));
          expect(got).toEqual(expected);
        }
      };
      for (const [id, over] of [['deleted-client', {}], ['read-client', { scope: 'read' }], ['limited-client', { allowed_operations: ['remember'] }]] as const) {
        await engine.insertOauthClient({ client_id: id, client_name: id, scope: 'read write', source_id: 'default',
          federated_read: ['default'], client_id_issued_at: 1700000000, token_ttl: 600, bound_slug_prefixes: ['notes/'],
          surface: 'full', surface_set_by: 'operator', ...over } as never);
        if (id === 'deleted-client') await engine.softDeleteOauthClient(id);
        await denied(context(engine, 'oauth_client', id));
      }
      const token = await engine.insertAccessToken({ name: 'revoked-receipt', token_hash: 'receipt-test-only-hash', scopes: ['read', 'write'],
        permissions: {}, source_grant: null, source_id: null, federated_read: [], allowed_operations: null, takes_holders: null,
        revoked_at: new Date('2025-01-01T00:00:00Z') });
      await denied(context(engine, 'legacy_token', token.id));
      const invalid: unknown[] = [{}, { ...GRANT, scopes: undefined }, { ...GRANT, scopes: 'write' }, { ...GRANT, scopes: ['read'] },
        { ...GRANT, sourceIds: undefined }, { ...GRANT, sourceIds: 'default' }, { ...GRANT, slugPrefixes: [7] }, { ...GRANT, operations: [7] }];
      for (const [i, grant] of invalid.entries()) {
        const id = `c0480000-0000-4000-8000-${String(i + 100).padStart(12, '0')}`;
        await engine.insertLocalWriterRow({ id, lane: 'stdio', credentialHash: `bad-grant-${i}`, grant } as never);
        await denied(context(engine, 'local_stdio', id));
      }
      await engine.insertLocalWriterRow({ id: WRITER, lane: 'stdio', credentialHash: 'denial-writer', grant: GRANT });
      await denied(context(engine, 'local_cli'));
      await denied({ ...context(engine), remote: false });
      const cliId = 'c0480000-0000-4000-8000-000000000003';
      await engine.insertLocalWriterRow({ id: cliId, lane: 'cli', credentialHash: 'cli-denial-writer', grant: GRANT });
      await denied(context(engine, 'local_stdio', cliId));
      await denied({ ...context(engine, 'local_cli', cliId), remote: true });
      await engine.revokeLocalWriterRow(WRITER);
      await denied(context(engine));
      await denied(context(engine, 'unknown_principal'));
    }, 60_000);

    test('both SQL engines send all three original authorization statements byte-exact, plain and FOR SHARE', async () => {
      if (backend === 'rust') return;
      const arm = arms().find(a => a.backend === backend)!;
      await resetArm(arm);
      const engine = arm.engine;
      const slot = backend === 'pglite' ? 'engineSql' : 'autocommitSql';
      const own = Object.getOwnPropertyDescriptor(engine, slot);
      const base = (engine as unknown as Record<string, unknown>)[slot] as Record<string, (...args: never[]) => unknown>;
      const seen: Array<{ sql: string; params: unknown }> = [];
      const wrapped = new Proxy(base, { get(target, key) {
        if (key === 'run') return (fragment: Parameters<typeof renderFragment>[0], ...rest: never[]) => {
          const { text, params } = renderFragment(fragment); seen.push({ sql: text, params });
          return target.run(fragment as never, ...rest);
        };
        if (key === 'executeRaw') return (sql: string, params: unknown[], ...rest: never[]) => {
          seen.push({ sql, params }); return target.executeRaw(sql as never, params as never, ...rest);
        };
        const value = Reflect.get(target, key); return typeof value === 'function' ? value.bind(target) : value;
      } });
      Object.defineProperty(engine, slot, { configurable: true, get: () => wrapped });
      try {
        for (const lock of [false, true]) {
          const op = lock ? 'cancel_write_request' : 'get_write_request';
          const invoke = async (e: BrainEngine) => {
            await receiptAccess(context(e, 'oauth_client', 'capture-client'), op, lock).catch(() => {});
            await receiptAccess(context(e, 'legacy_token', MISSING), op, lock).catch(() => {});
            await receiptAccess(context(e), op, lock).catch(() => {});
          };
          await invoke(engine);
        }
      } finally {
        if (own) Object.defineProperty(engine, slot, own); else delete (engine as unknown as Record<string, unknown>)[slot];
      }
      expect(seen).toEqual([false, true].flatMap(lock => [
        { sql: 'SELECT scope,deleted_at,allowed_operations,source_id,bound_slug_prefixes FROM oauth_clients WHERE client_id=$1' + (lock ? ' FOR SHARE' : ''), params: ['capture-client'] },
        { sql: 'SELECT scopes,revoked_at FROM access_tokens WHERE id=$1' + (lock ? ' FOR SHARE' : ''), params: [MISSING] },
        { sql: SQL + (lock ? ' FOR SHARE' : ''), params: [WRITER] },
      ]));
    }, 60_000);

    test('local receipt projection omits the credential and sees its transaction; shadow effect equals the old SELECT', async () => {
      const arm = arms().find(a => a.backend === backend)!;
      await resetArm(arm);
      const { engine } = arm;
      await engine.insertLocalWriterRow({ id: WRITER, lane: 'stdio', credentialHash: 'receipt-fixture', grant: GRANT });
      expect(await methods(engine).localWriterReceiptGrant(MISSING)).toBeUndefined();
      const expected = { lane: 'stdio', revoked_at: null, grant_ceiling: GRANT };
      expect(await methods(engine).localWriterReceiptGrant(WRITER)).toEqual(expected);
      await engine.transaction(async tx => {
        expect(await methods(tx).localWriterReceiptGrant(WRITER, { lock: true })).toEqual(expected);
        await tx.revokeLocalWriterRow(WRITER);
        expect((await methods(tx).localWriterReceiptGrant(WRITER, { lock: true }))?.revoked_at).toBeInstanceOf(Date);
      });
      const batches: Array<{ items: Invalidation[] }> = [];
      const shadow = wrapShadowEngine(engine, { counters: newMirrorCounters(), offer() {}, active: () => true } as never,
        { sampleRate: 0, follow: { sink: { publish: (b: { items: Invalidation[] }) => batches.push(b) } } } as never) as BrainEngine;
      await methods(shadow).localWriterReceiptGrant(WRITER);
      await shadow.transaction(tx => methods(tx).localWriterReceiptGrant(WRITER, { lock: true }));
      await new Promise(resolve => setImmediate(resolve));
      const rawBatches: Array<{ items: Invalidation[] }> = [];
      if (backend !== 'rust') {
        const raw = wrapShadowEngine(engine, { counters: newMirrorCounters(), offer() {}, active: () => true } as never,
          { sampleRate: 0, follow: { sink: { publish: (b: { items: Invalidation[] }) => rawBatches.push(b) } } } as never) as BrainEngine;
        await raw.executeRaw(SQL, [WRITER]);
        await raw.transaction(tx => tx.executeRaw(SQL + ' FOR SHARE', [WRITER]));
        await new Promise(resolve => setImmediate(resolve));
      }
      // Master's two SELECT forms publish nothing; SQL arms verify the raw twin independently.
      expect(rawBatches).toEqual([]);
      expect(batches).toEqual(rawBatches);
      const plans = { receipts: ['persistence_local_writers', 'pages'], pagesOnly: ['pages'] };
      expect(await followerEffect(batches, plans)).toEqual(await followerEffect(rawBatches, plans));
    }, 60_000);
  });
}

test('receipt local-writer SQL keeps the original projection, parameter and optional share lock byte-for-byte', async () => {
  const { localWriterReceiptGrant } = await import('../../src/core/engine-sql/persistence-state.ts');
  const seen: Array<{ sql: string; params: unknown[] }> = [];
  const exec = { executeRaw: async (sql: string, params: unknown[]) => { seen.push({ sql, params }); return []; } };
  expect(await localWriterReceiptGrant(exec as never, WRITER)).toBeUndefined();
  expect(await localWriterReceiptGrant(exec as never, WRITER, { lock: true })).toBeUndefined();
  expect(seen).toEqual([{ sql: SQL, params: [WRITER] }, { sql: SQL + ' FOR SHARE', params: [WRITER] }]);
});

if(process.env.DATABASE_URL)test('receipt authorization keeps the same Postgres row-lock wait as its raw SELECT',async()=>{
  const postgres=(await import('#postgres')).default;
  const {isolatedPersistencePostgres}=await import('../helpers/persistence-postgres.ts');
  const fixture=await isolatedPersistencePostgres(process.env.DATABASE_URL!);
  const holder=postgres(fixture.databaseUrl,{max:1,prepare:false});
  await fixture.engine.insertLocalWriterRow({id:WRITER,lane:'stdio',credentialHash:'receipt-lock-fixture',grant:GRANT});
  const acquired=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  const holding=holder.begin(async sql=>{
    await sql.unsafe('SELECT id FROM persistence_local_writers WHERE id=$1::uuid FOR UPDATE',[WRITER]);
    acquired.resolve();await release.promise;
  });
  try{
    await acquired.promise;
    expect(await fixture.engine.localWriterReceiptGrant(WRITER)).toEqual({lane:'stdio',revoked_at:null,grant_ceiling:GRANT});
    const answers=[];
    for(const typed of [false,true]){
      const error=await fixture.engine.transaction(async tx=>{
        await tx.executeRaw("SET LOCAL lock_timeout='40ms'");
        return typed?tx.localWriterReceiptGrant(WRITER,{lock:true}):tx.executeRaw(SQL+' FOR SHARE',[WRITER]);
      }).then(()=>null,(e:any)=>({name:e.constructor.name,code:e.code,message:e.message}));
      answers.push(error);
    }
    expect(answers[1]).toEqual(answers[0]);expect(answers[0]).toMatchObject({name:'PostgresError',code:'55P03'});
  }finally{release.resolve();await holding;await holder.end();await fixture.close();}
},60000);
