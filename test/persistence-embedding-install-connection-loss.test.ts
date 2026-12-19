/**
 * An embedding effect pays the provider and then installs the vectors in one transaction. A connection dropped in
 * between discarded the vectors, so the effect's next claim bought the same page again. The install is now offered
 * again on a fresh transaction while the claim is held.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { submissionAuthority } from '../src/core/persistence/authority.ts';
import { publishMutation } from '../src/core/persistence/coordinator.ts';
import { runPersistenceEffects } from '../src/core/persistence/effects.ts';
import { localHostId, registerLocalWriter } from '../src/core/persistence/identity.ts';
import { admitWrite, claimNextWrite } from '../src/core/persistence/journal.ts';
import { installPageProjection, readProjectionSnapshot } from '../src/core/page-state/projections.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const dropped = () => Object.assign(new Error('write CONNECTION_CLOSED 192.0.2.1:5432'), { code: 'CONNECTION_CLOSED', errno: 'CONNECTION_CLOSED', address: '192.0.2.1', port: 5432 });

/** What happens to the first transaction opened after the provider answered. */
type Fault = 'before_it_runs' | 'twice_before_it_runs' | 'after_it_committed';

for (const kind of testBackends()) describe(`an embedding effect whose install loses its connection [${kind}]`, () => {
  let engine: BrainEngine;
  let scratch: string;
  let close: (() => Promise<void>) | undefined;
  let dimensions = 0;
  beforeAll(async () => {
    scratch = mkdtempSync(join(tmpdir(), 'gbrain-embedding-install-loss-'));
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else {
      engine = new PGLiteEngine();
      await engine.connect({ database_path: join(scratch, 'brain') }); await engine.initSchema();
    }
    await withEnv({ GBRAIN_HOME: scratch }, () => registerLocalWriter(engine, 'cli'));
    const [column] = await engine.executeRaw<{ dims: number }>("SELECT atttypmod::int AS dims FROM pg_attribute WHERE attrelid='content_chunks'::regclass AND attname='embedding'");
    dimensions = column!.dims;
  }, 120_000);
  afterAll(async () => {
    await engine?.disconnect();
    if (close) await close();
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  });

  async function fixture() {
    const sourceId = `install-loss-${randomUUID()}`;
    const [source] = await engine.executeRaw<{ incarnation: string }>('INSERT INTO sources(id,name) VALUES($1,$1) RETURNING incarnation', [sourceId]);
    const ctx: OperationContext = { engine, config: { engine: engine.kind }, remote: false, dryRun: false, sourceId, logger: { info() {}, warn() {}, error() {} } };
    const authority = await submissionAuthority(ctx, 'put_page', sourceId, source!.incarnation, 'page');
    await admitWrite(engine, { principal: authority.principal, authority, operation: 'put_page', sourceId,
      sourceIncarnation: source!.incarnation, slug: 'page', requestId: randomUUID(), callerIntent: {}, intent: {} });
    const row = (await claimNextWrite(engine, localHostId()))!;
    await publishMutation(engine, row, { observedRevision: null, apply: async tx => {
      await tx.putPage('page', { type: 'note', title: 'Example', compiled_truth: 'Current', timeline: '', frontmatter: {} }, { sourceId }); return {};
    } }, localHostId());
    const prepared = (await readProjectionSnapshot(engine, 'page', sourceId, { allowUnsealed: true }))!;
    await installPageProjection(engine, prepared, [{ chunk_index: 0, chunk_source: 'compiled_truth', chunk_text: 'Current' }], { seal: true });
    await engine.executeRaw("UPDATE persistence_effects SET next_attempt_at=now()+interval '1 hour'");
    const [effect] = await engine.executeRaw<{ id: string }>("UPDATE persistence_effects SET next_attempt_at=now() WHERE request_id=$1::uuid AND kind='embedding' RETURNING id", [row.id]);
    return { effectId: effect!.id, pageId: prepared.snapshot.page.id };
  }

  async function drain(effectId: string, fault: Fault, error: () => Error) {
    let calls = 0, left = 0, faults = 0;
    const flaky = new Proxy(engine, {
      get(target, prop) {
        if (prop === 'transaction') return async (fn: never, opts: never) => {
          if (!left) return target.transaction(fn, opts);
          left--; faults++;
          if (fault === 'after_it_committed') await target.transaction(fn, opts);
          throw error();
        };
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as BrainEngine;
    const embed = async (texts: string[]) => {
      if (++calls === 1) left = fault === 'twice_before_it_runs' ? 2 : 1;
      return texts.map(() => new Float32Array(dimensions).fill(0.1));
    };
    // Passes until the effect leaves the queue, as the consumer would run them.
    let effect = { state: 'queued', attempts: 0, error_code: null as string | null };
    for (let pass = 0; pass < 3 && effect.state === 'queued'; pass++) {
      await engine.executeRaw('UPDATE persistence_effects SET next_attempt_at=now() WHERE id=$1', [effectId]);
      await runPersistenceEffects(flaky, { engine: engine.kind, embedding_disabled: false },
        { hostId: localHostId(), limit: 1, embedding: { signature: `test:model:${dimensions}`, model: 'test:model', embed: embed as never } });
      [effect] = await engine.executeRaw<typeof effect>('SELECT state,attempts,error_code FROM persistence_effects WHERE id=$1', [effectId]) as [typeof effect];
    }
    return { calls, faults, effect };
  }

  const cases: Array<[string, Fault, number]> = [
    ['one drop before the install runs', 'before_it_runs', 1],
    ['two drops in a row before the install runs', 'twice_before_it_runs', 2],
    ['a drop that swallows the reply of a committed install', 'after_it_committed', 1],
  ];
  for (const [name, fault, faults] of cases) test(`${name}: one provider call, vectors installed, one claim`, () => withEnv({ GBRAIN_HOME: scratch }, async () => {
    const f = await fixture();
    expect(await drain(f.effectId, fault, dropped)).toEqual({ calls: 1, faults, effect: { state: 'committed', attempts: 1, error_code: null } });
    const [row] = await engine.executeRaw<{ embedded: number }>('SELECT count(*)::int AS embedded FROM content_chunks WHERE page_id=$1 AND embedding IS NOT NULL', [f.pageId]);
    expect(row!.embedded).toBe(1);
  }), 120_000);

  test('an install that fails for a reason of its own is not offered again in the same claim', () => withEnv({ GBRAIN_HOME: scratch }, async () => {
    const f = await fixture();
    const result = await drain(f.effectId, 'before_it_runs', () => Object.assign(new Error('duplicate key'), { code: '23505' }));
    expect(result).toEqual({ calls: 2, faults: 1, effect: { state: 'committed', attempts: 2, error_code: null } });
  }), 120_000);
});
