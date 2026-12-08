/**
 * M11 companion pin (EMBER-L3-S5-accept:0037-PST): an admin who is not the brain owner sees only its own jobs.
 * This is the operation handler's ownership fence, not a served-wire test: the S5 whole-job route is not on this base.
 * A foreign job and a missing job both refuse; an owner-bound admin sees the whole queue as a positive control.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import { withCallerAccess } from '../src/core/search/private-visibility.ts';

let engine: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({ database_url: '' });
  await engine.initSchema();
}, 60_000);
afterAll(async () => { await engine.disconnect(); });

test('a non-owner admin lists and reads only its own jobs, not another admin or the local operator', async () => {
  const queue = new MinionQueue(engine);
  const seed = async (who: string | null) => (await queue.add('subagent', {
    prompt: `job-${who ?? 'local'}`, ...(who ? { __owner_client_id: who } : {}),
  }, { queue: 'default' }, { allowProtectedSubmit: true })).id;
  const mine = await seed('alice-example');
  const theirs = await seed('bob-example');
  const local = await seed(null);
  const ctx = {
    engine, remote: true, config: {}, dryRun: false, sourceId: 'default',
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    auth: { clientId: 'alice-example', scopes: ['admin'] },
  } as unknown as OperationContext;
  await withCallerAccess({ owner: false }, async () => {
    const rows = await operationsByName.list_jobs.handler(ctx, {}) as Array<{ id: number }>;
    expect(rows.map(row => row.id)).toEqual([mine]);
    for (const name of ['get_job', 'get_job_progress'] as const) {
      expect((await operationsByName[name].handler(ctx, { id: mine }) as { id: number }).id).toBe(mine);
      for (const id of [theirs, local, 999999]) {
        await expect(operationsByName[name].handler(ctx, { id })).rejects.toThrow(/not found/i);
      }
    }
  });
  const all = await withCallerAccess({ owner: true }, () => operationsByName.list_jobs.handler(ctx, {})) as Array<{ id: number }>;
  expect(all.map(row => row.id).sort((a, b) => a - b)).toEqual([mine, theirs, local]);
}, 60_000);
