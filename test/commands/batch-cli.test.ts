/**
 * #9820: `gbrain batch`, the batch route's owner surface. allow prints the
 * retention warning and changes nothing without --yes; the grant is bound to
 * the source as it exists now and revoke removes it; status lists batches with
 * their next step; pickup --wait polls until no batch is waiting, reopening the
 * engine for every poll, and applies the stored answers.
 *
 * PGLite in-memory ($0); the provider is an in-memory fake.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { batchAllow, batchPickup, batchRevoke, batchStatus, BATCH_POLL_MS } from '../../src/commands/batch.ts';
import { RETENTION_WARNING } from '../../src/core/ai/batch/lane.ts';
import * as ledger from '../../src/core/ai/batch/ledger.ts';
import { runPhaseExtractAtoms } from '../../src/core/cycle/extract-atoms.ts';
import { EXTRACT_ATOMS_ROUTE_KEY } from '../../src/core/cycle/extract-atoms-batch-route.ts';
import { resetPgliteState } from '../helpers/reset-pglite.ts';
import { FakeBatches, anthropicMessage } from '../helpers/fake-anthropic-batches.ts';

const MODEL = 'anthropic:claude-haiku-5-5';
let engine: PGLiteEngine;
beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }, 60_000);
afterAll(async () => { await engine.disconnect(); resetGateway(); });
beforeEach(async () => {
  await resetPgliteState(engine);
  resetGateway();
  configureGateway({ chat_model: MODEL, env: { ANTHROPIC_API_KEY: 'sk-test' } } as never);
  process.exitCode = 0;
});

async function stdout(fn: () => Promise<void>): Promise<string> {
  const write = process.stdout.write.bind(process.stdout);
  let out = '';
  process.stdout.write = ((chunk: string) => { out += chunk; return true; }) as typeof process.stdout.write;
  try { await fn(); } finally { process.stdout.write = write; }
  return out;
}

describe('gbrain batch', () => {
  test('allow without --yes prints the retention warning and changes nothing; --yes grants; revoke removes it', async () => {
    const preview = await stdout(() => batchAllow(engine, ['allow', 'default']));
    expect(preview).toContain(RETENTION_WARNING);
    expect(preview).toContain('Nothing changed');
    expect(await ledger.hasSourceGrant(engine, 'default')).toBe(false);
    await stdout(() => batchAllow(engine, ['allow', 'default', '--yes']));
    expect(await ledger.hasSourceGrant(engine, 'default')).toBe(true);
    expect(await stdout(() => batchRevoke(engine, ['revoke', 'default']))).toContain('Revoked');
    expect(await ledger.hasSourceGrant(engine, 'default')).toBe(false);
  });

  test('allow refuses an unknown source', async () => {
    await stdout(() => batchAllow(engine, ['allow', 'no-such-source', '--yes']));
    expect(process.exitCode).toBe(1);
    process.exitCode = 0;
  });

  test('status --json lists each batch with its next step; pickup --wait polls with a fresh engine until it ends, then applies', async () => {
    const fake = new FakeBatches();
    await engine.setConfig('models.dream.extract_atoms', MODEL);
    await engine.setConfig(EXTRACT_ATOMS_ROUTE_KEY, 'batch');
    await engine.putPage('notes/one', { type: 'note', title: 'one', compiled_truth: 'A long enough note body about a durable insight. '.repeat(20), timeline: '' } as never, { sourceId: 'default' });
    await runPhaseExtractAtoms(engine, { sourceId: 'default', _transcripts: [], _batchDeps: { transport: () => fake } });

    const status = JSON.parse(await stdout(() => batchStatus(engine, ['status', '--json'])));
    expect(status.batches).toHaveLength(1);
    expect(status.batches[0]).toMatchObject({ state: 'in_progress', requests: 1 });
    expect(status.batches[0].next).toContain('gbrain batch pickup');
    expect(status.held_usd).toBeGreaterThan(0);

    let connects = 0, releases = 0;
    const sleeps: number[] = [];
    const atoms = JSON.stringify({ atoms: [{ title: 'A durable insight', atom_type: 'insight', body: 'The insight body prose.', concepts: ['durable-insight'] }] });
    const out = await stdout(() => batchPickup(async () => { connects++; return engine; }, async () => { releases++; }, ['pickup', '--wait', '600'],
      async ms => { sleeps.push(ms); fake.end('msgbatch_0', () => ({ type: 'succeeded', message: anthropicMessage(atoms) })); }, { transport: () => fake }));
    expect(sleeps).toEqual([BATCH_POLL_MS]);
    expect(connects).toBe(2);
    expect(releases).toBe(2);
    expect(out).toContain('Collected 1 batch(es), stored 1 answer(s), applied 1');
    expect(fake.deleted).toEqual(['msgbatch_0']);
  });
});
