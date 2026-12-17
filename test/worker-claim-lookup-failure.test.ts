/**
 * A name lookup that fails for now (EAI_AGAIN, what Docker's resolver answers for a database container while it
 * restarts) opens no connection, so a job claim that meets it sent nothing. The worker took it for an unknown error and
 * stopped: `gbrain jobs work` exited, and the jobs it was running ran again once their locks lapsed. pg-access-classify
 * already calls the code transient (`dns_failed`).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { MinionWorker } from '../src/core/minions/worker.ts';
import { isClaimConnectionError, recoverCommittedClaim } from '../src/core/minions/claim-readback.ts';

const lookupFailed = () => Object.assign(new Error('getaddrinfo EAI_AGAIN db.example.invalid'),
  { code: 'EAI_AGAIN', errno: -3001, syscall: 'getaddrinfo', hostname: 'db.example.invalid' });

describe('worker: a job claim that meets a temporary name-lookup failure', () => {
  let engine: PGLiteEngine;
  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  });
  afterAll(async () => { await engine.disconnect(); });

  test('the worker keeps polling and runs the job once the lookup answers', async () => {
    const queue = new MinionQueue(engine);
    const job = await queue.add('lookup-fixture', {}, { queue: 'lookup-claim', max_attempts: 1 });
    const direct = engine.executeRawDirect.bind(engine);
    let failures = 0;
    engine.executeRawDirect = (async (...args: Parameters<PGLiteEngine['executeRawDirect']>) => {
      const [sql, params] = args;
      if (failures < 2 && params?.[2] === 'lookup-claim' && sql.includes('claim_generation = claim_generation + 1')) { failures++; throw lookupFailed(); }
      return direct(...args);
    }) as PGLiteEngine['executeRawDirect'];
    const worker = new MinionWorker(engine, { queue: 'lookup-claim', pollInterval: 20, healthCheckInterval: 0, stalledInterval: 60_000 });
    let runs = 0;
    worker.register('lookup-fixture', async () => { runs++; return {}; });
    let stopped: unknown = null;
    const run = worker.start().catch(error => { stopped = error; });
    try {
      for (let i = 0; i < 500 && stopped === null && (await queue.getJob(job.id))?.status !== 'completed'; i++) await new Promise(r => setTimeout(r, 10));
    } finally {
      worker.stop();
      await run;
      engine.executeRawDirect = direct;
    }
    expect(stopped).toBeNull();
    expect(failures).toBe(2);
    expect((await queue.getJob(job.id))?.status).toBe('completed');
    expect(runs).toBe(1);
  });

  test('claim recovery reads nothing back after a failed lookup: no statement was sent', async () => {
    let reads = 0;
    const engineDouble = { executeRawDirect: async () => { reads++; return []; } };
    expect(isClaimConnectionError(lookupFailed())).toBe(true);
    expect(await recoverCommittedClaim(engineDouble as never, 'lookup-claim', 'token-example', 30_000, lookupFailed(), async () => {})).toBeNull();
    expect(reads).toBe(0);
  });
});
