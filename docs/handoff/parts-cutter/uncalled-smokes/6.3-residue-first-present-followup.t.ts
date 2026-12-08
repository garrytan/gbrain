// smoke-format: verbatim
// First-present direct PGLite contracts for the remaining 6.3 job and spend members.
// smoke: listBuildSkewStacktraceLines
  listBuildSkewStacktraceLines: async () => {
    // Only the newest scanned stacktrace-bearing jobs contribute; matching lines retain array order and the prefix remains SQL LIKE syntax.
    const queue = 'smoke-63-skew';
    const insert = async (stacktrace: string[]) => Number((await engine.executeRaw<{ id: string }>(
      `INSERT INTO minion_jobs(name, queue, status, stacktrace, submission_authority)
       VALUES ('smoke-63-skew', $1, 'dead', $2::jsonb, '{"version":1,"kind":"application"}'::jsonb) RETURNING id`,
      [queue, JSON.stringify(stacktrace)]))[0]!.id);
    try {
      const oldest = await insert(['job_build_skew: oldest', 'unrelated']);
      const middle = await insert(['jobXbuildXskew: wildcard', 'job_build_skew: middle']);
      const newest = await insert(['job_build_skew: newest-a', 'job_build_skew: newest-b']);
      const prefix = 'job_build_skew:';
      expect(await engine.listBuildSkewStacktraceLines({ prefix, windowHours: 1, scanJobs: 2 })).toEqual([
        { id: newest, line: 'job_build_skew: newest-a' },
        { id: newest, line: 'job_build_skew: newest-b' },
        { id: middle, line: 'jobXbuildXskew: wildcard' },
        { id: middle, line: 'job_build_skew: middle' },
      ]);
      expect(await engine.listBuildSkewStacktraceLines({ prefix, windowHours: 1, scanJobs: 1 })).toEqual([
        { id: newest, line: 'job_build_skew: newest-a' },
        { id: newest, line: 'job_build_skew: newest-b' },
      ]);
      expect(await engine.listBuildSkewStacktraceLines({ prefix: 'not-present', windowHours: 1, scanJobs: 10 })).toEqual([]);
      expect(oldest).toBeLessThan(middle);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [queue]);
    }
  },
// end smoke: listBuildSkewStacktraceLines
// smoke: readJobInsight
  readJobInsight: async () => {
    // One snapshot reports application submitters, queue position, non-beacon holders, unfinished children, live lock beacons, and foreign completed-child tokens.
    const queue = 'smoke-63-insight';
    const beaconQueue = 'smoke-63-insight-beacons';
    const lockId = 'smoke-63-insight-lock';
    const token = 'f0000000-0000-4000-8000-000000000063';
    const authority = '{"version":1,"kind":"application","grant":{"actor":{"system":"","external_id":"","member":""},"actingFor":[]}}';
    const owner = { principal: null, clientId: 'smoke-63-owner', actor: ['', '', '', ''] as const };
    const insert = async (name: string, status: string, queueName = queue) => Number((await engine.executeRaw<{ id: string }>(
      `INSERT INTO minion_jobs(name, queue, status, submission_authority)
       VALUES ($1, $2, $3, $4::jsonb) RETURNING id`, [name, queueName, status, authority]))[0]!.id);
    try {
      const holder = await insert('holder', 'active');
      // Direct inserts isolate this snapshot reader from unrelated lifecycle calls.
      await engine.executeRaw(`UPDATE minion_jobs SET started_at = now() - interval '10 minutes', data = '{"__owner_client_id":"smoke-63-owner"}'::jsonb WHERE id = $1`, [holder]);
      const ahead = await insert('ahead', 'waiting');
      await engine.executeRaw(`UPDATE minion_jobs SET created_at = now() - interval '5 minutes' WHERE id = $1`, [ahead]);
      const described = await insert('described', 'waiting');
      await engine.executeRaw(`UPDATE minion_jobs SET data = '{"__submitter":"smoke-63-submitter","__owner_client_id":"smoke-63-owner"}'::jsonb WHERE id = $1`, [described]);
      const parent = await insert('parent', 'waiting');
      await engine.executeRaw(`UPDATE minion_jobs SET data = '{"__owner_client_id":"smoke-63-owner"}'::jsonb WHERE id = $1`, [parent]);
      const child = await insert('child', 'waiting');
      await engine.executeRaw(`UPDATE minion_jobs SET parent_job_id = $1 WHERE id = $2`, [parent, child]);
      const foreign = await insert('foreign', 'completed');
      await engine.executeRaw(`UPDATE minion_jobs SET parent_job_id = $1, data = '{"__owner_client_id":"smoke-63-foreign"}'::jsonb, tokens_input = 7, tokens_output = 11, tokens_cache_read = 13 WHERE id = $2`, [parent, foreign]);
      const beacon = Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO minion_jobs(name, queue, status, lock_token, data, submission_authority)
         VALUES ('beacon', $1, 'active', $2, $3::jsonb, $4::jsonb) RETURNING id`,
        [beaconQueue, token, JSON.stringify({ drain_lease_beacon: { kind: 'job', id: String(holder) } }), authority]))[0]!.id);
      await engine.executeRaw(
        `INSERT INTO gbrain_cycle_locks(id, holder_pid, holder_host, ttl_expires_at, acquisition_token)
         VALUES ($1, 63, 'smoke-63', now() + interval '1 hour', $2::uuid)`, [lockId, token]);
      const rows = await engine.readJobInsight({
        jobIds: [described, parent], waitingIds: [described], waitingQueues: [queue, beaconQueue], parentIds: [parent],
        lockIds: [lockId], holderQueue: beaconQueue, holderLimit: 1, owner,
      });
      expect(rows.meta).toEqual([
        { id: described, submitter: 'smoke-63-submitter', owned: true, parent_owned: false },
        { id: parent, submitter: null, owned: true, parent_owned: false },
      ]);
      expect(rows.ahead).toEqual([{ id: described, ahead: 1 }]);
      expect(rows.holders).toEqual([{ id: holder, name: 'holder', queue, owned: true }]);
      expect(rows.children).toEqual([{ id: child, parent_job_id: parent, owned: false }]);
      expect(rows.locks).toMatchObject([{ id: lockId, holder_pid: 63, holder_host: 'smoke-63', beacon: { kind: 'job', id: String(holder) }, holder_owned: true }]);
      expect(rows.locks[0]!.acquired_at).toBeInstanceOf(Date);
      expect(rows.foreign_tokens).toEqual([{ parent_job_id: parent, i: 7, o: 11, c: 13 }]);
      expect(beacon).toBeGreaterThan(0);
    } finally {
      await engine.executeRaw(`DELETE FROM gbrain_cycle_locks WHERE id = $1`, [lockId]);
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue IN ($1, $2)`, [queue, beaconQueue]);
    }
  },
// end smoke: readJobInsight
// smoke: readUntakenWaitingJobs
  readUntakenWaitingJobs: async () => {
    // The oldest unserved queue wins, while a queue with a fresh active worker is excluded and a longer threshold makes the same rows fresh.
    const idle = 'smoke-63-untaken-idle';
    const served = 'smoke-63-untaken-served';
    const insert = (queue: string, status: string, name = 'smoke-63-untaken') => engine.executeRaw(
      `INSERT INTO minion_jobs(name, queue, status, submission_authority, updated_at, started_at, lock_until)
       VALUES ($1, $2, $3, '{"version":1,"kind":"application"}'::jsonb,
               now() - interval '2 hours', CASE WHEN $3 = 'active' THEN now() ELSE NULL END,
               CASE WHEN $3 = 'active' THEN now() + interval '1 hour' ELSE NULL END)`, [name, queue, status]);
    try {
      await insert(idle, 'waiting');
      await insert(idle, 'waiting');
      await insert(served, 'waiting');
      await insert(served, 'active', 'smoke-63-unrelated-worker');
      const row = await engine.readUntakenWaitingJobs('smoke-63-untaken', 1);
      expect(row).toMatchObject({ queue: idle, waiting: 2 });
      expect(row?.oldest_age_seconds).toBeGreaterThanOrEqual(7_200);
      expect(await engine.readUntakenWaitingJobs('smoke-63-untaken', 24)).toBeNull();
      expect(await engine.readUntakenWaitingJobs('smoke-63-absent', 1)).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue IN ($1, $2)`, [idle, served]);
    }
  },
// end smoke: readUntakenWaitingJobs
// smoke: insertSpendLog
  insertSpendLog: async () => {
    // Direct ledger insertion preserves nullable attribution, four-decimal cents, provider/model, and the database creation timestamp.
    const client = 'smoke-63-direct-ledger-client';
    const token = 'smoke-63-direct-ledger-token';
    try {
      await engine.insertSpendLog({ client_id: client, token_name: null, operation: 'smoke-63-direct-a', spend_cents: 0.125, provider: 'smoke-provider', model: 'smoke-model' });
      await engine.insertSpendLog({ client_id: null, token_name: token, operation: 'smoke-63-direct-b', spend_cents: 2, provider: null, model: null });
      const rows = await engine.executeRaw<{ client_id: string | null; token_name: string | null; operation: string; cents: string; provider: string | null; model: string | null; stamped: boolean }>(
        `SELECT client_id, token_name, operation, spend_cents::text AS cents, provider, model, created_at IS NOT NULL AS stamped
           FROM mcp_spend_log WHERE operation IN ('smoke-63-direct-a', 'smoke-63-direct-b') ORDER BY operation`);
      expect(rows).toEqual([
        { client_id: client, token_name: null, operation: 'smoke-63-direct-a', cents: '0.1250', provider: 'smoke-provider', model: 'smoke-model', stamped: true },
        { client_id: null, token_name: token, operation: 'smoke-63-direct-b', cents: '2.0000', provider: null, model: null, stamped: true },
      ]);
    } finally {
      await engine.executeRaw(`DELETE FROM mcp_spend_log WHERE operation IN ('smoke-63-direct-a', 'smoke-63-direct-b')`);
    }
  },
// end smoke: insertSpendLog
