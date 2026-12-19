/**
 * An embedding effect has five attempts for a provider that keeps failing. Every claim counted as one, so a claim that
 * lost its database connection before the provider was ever called spent the budget too: five drops ended the effect
 * `embedding_attempts_exhausted` without a single provider call, and the page stayed unembedded until an operator retry.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { MAX_RATE_LIMIT_RETRIES } from '../src/core/embed-retry.ts';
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

for (const kind of testBackends()) describe(`an embedding effect's attempts and lost connections [${kind}]`, () => {
  let engine: BrainEngine;
  let scratch: string;
  let close: (() => Promise<void>) | undefined;
  let dimensions = 0;
  beforeAll(async () => {
    scratch = mkdtempSync(join(tmpdir(), 'gbrain-embedding-charge-'));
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
    const sourceId = `charge-${randomUUID()}`;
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
    return effect!.id;
  }

  /** One pass over the effect. `drop` fails the page read that precedes the provider call; `provider` is what a call does. */
  async function pass(effectId: string, drop: boolean, provider: () => void) {
    await engine.executeRaw('UPDATE persistence_effects SET next_attempt_at=now() WHERE id=$1', [effectId]);
    const flaky = !drop ? engine : new Proxy(engine, {
      get(target, prop) {
        if (prop === 'readPageSnapshot') return async () => { throw dropped(); };
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as BrainEngine;
    let calls = 0;
    const embed = async (texts: string[]) => { calls++; provider(); return texts.map(() => new Float32Array(dimensions).fill(0.1)); };
    await runPersistenceEffects(flaky, { engine: engine.kind, embedding_disabled: false },
      { hostId: localHostId(), limit: 1, embedding: { signature: `test:model:${dimensions}`, model: 'test:model', embed: embed as never } });
    const [effect] = await engine.executeRaw<{ state: string; error_code: string | null }>('SELECT state,error_code FROM persistence_effects WHERE id=$1', [effectId]);
    return { calls, ...effect! };
  }
  const ok = () => {};
  const failing = () => { throw new Error('the provider failed this batch'); };

  test('drops before the provider call, more of them than the attempt limit, leave the effect queued; it then embeds', () => withEnv({ GBRAIN_HOME: scratch }, async () => {
    const id = await fixture();
    for (let i = 0; i < MAX_RATE_LIMIT_RETRIES + 3; i++) expect(await pass(id, true, ok)).toMatchObject({ calls: 0, state: 'queued' });
    expect(await pass(id, false, ok)).toEqual({ calls: 1, state: 'committed', error_code: null });
  }), 120_000);

  test('a provider that keeps failing still ends the effect at the limit, with drops in between', () => withEnv({ GBRAIN_HOME: scratch }, async () => {
    const id = await fixture();
    let calls = 0;
    for (let i = 1; i <= MAX_RATE_LIMIT_RETRIES; i++) {
      expect(await pass(id, true, ok)).toMatchObject({ calls: 0, state: 'queued' });
      const result = await pass(id, false, failing);
      calls += result.calls;
      expect(result).toMatchObject(i < MAX_RATE_LIMIT_RETRIES ? { state: 'queued' } : { state: 'failed', error_code: 'embedding_attempts_exhausted' });
    }
    expect(calls).toBe(MAX_RATE_LIMIT_RETRIES);
  }), 120_000);

  test('a connection dropped after the provider was called is still charged', () => withEnv({ GBRAIN_HOME: scratch }, async () => {
    const id = await fixture();
    const drop = () => { throw dropped(); };
    for (let i = 1; i <= MAX_RATE_LIMIT_RETRIES; i++) {
      expect(await pass(id, false, drop)).toMatchObject({ calls: 1, ...(i < MAX_RATE_LIMIT_RETRIES ? { state: 'queued' } : { state: 'failed', error_code: 'embedding_attempts_exhausted' }) });
    }
  }), 120_000);
});
