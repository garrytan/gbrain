// smoke: deleteConsumerRow
  deleteConsumerRow: async () => {
    // Deleting a consumer is scoped to its complete (host, pid, nonce) identity: its same-pid replacement and another host's row remain.
    const host = '51000000-0000-4000-8000-000000000001';
    const otherHost = '51000000-0000-4000-8000-000000000002';
    const rows = [
      [host, 510101, 'smoke-delete-target'],
      [host, 510101, 'smoke-delete-reused-pid'],
      [otherHost, 510101, 'smoke-delete-other-host'],
    ] as const;
    for (const [hostId, pid, nonce] of rows) {
      await engine.executeRaw(`INSERT INTO persistence_consumers(host_id,pid,nonce,kind,mode,host_json_path,persistence_home,version)
        VALUES ($1::uuid,$2,$3,'serve','full','/smoke/delete-consumer/host.json','/smoke/delete-consumer','smoke')`, [hostId, pid, nonce]);
    }
    try {
      await engine.deleteConsumerRow({ hostId: host, pid: 510101, nonce: 'smoke-delete-target' });
      expect(await engine.executeRaw<{ host_id: string; nonce: string }>(`SELECT host_id::text AS host_id,nonce FROM persistence_consumers
        WHERE host_id = ANY($1::uuid[]) ORDER BY host_id,nonce`, [[host, otherHost]])).toEqual([
        { host_id: host, nonce: 'smoke-delete-reused-pid' },
        { host_id: otherHost, nonce: 'smoke-delete-other-host' },
      ]);
      await engine.deleteConsumerRow({ hostId: host, pid: 510101, nonce: 'smoke-missing' });
      expect(await engine.executeRaw<{ count: string }>(`SELECT count(*)::text AS count FROM persistence_consumers WHERE host_id = $1::uuid`, [host])).toEqual([{ count: '1' }]);
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_consumers WHERE host_id = ANY($1::uuid[])`, [[host, otherHost]]);
    }
  },
// end smoke: deleteConsumerRow
// smoke: renewConsumerRow
  renewConsumerRow: async () => {
    // A renewal creates the caller's full identity row, then updates its live report without changing its original start; it advertises both supported deferral capabilities.
    const hostId = '51000000-0000-4000-8000-000000000003';
    const renewal = {
      hostId, pid: 510102, nonce: 'smoke-renew-consumer', pidNs: 'pid:[smoke]', kind: 'serve', mode: 'full', restartRequired: false,
      rootBarrierAgeMs: null, pool: '{"checked_out":1,"max":4,"waiters":0}', hostJsonPath: '/smoke/renew-consumer/host.json',
      persistenceHome: '/smoke/renew-consumer', mintedUnder: '{"root":"smoke"}', version: 'smoke-v1', purgeMs: 90_000,
      bootId: 'smoke-boot', processStart: '12345',
    };
    try {
      await engine.renewConsumerRow(renewal);
      const [created] = await engine.executeRaw<{ started_at: string; mode: string; restart_required: boolean; root_barrier_age_ms: number | null; pool: unknown; version: string; capabilities: string[] }>(
        `SELECT started_at::text AS started_at,mode,restart_required,root_barrier_age_ms,pool,version,capabilities FROM persistence_consumers WHERE host_id=$1::uuid AND pid=$2 AND nonce=$3`,
        [hostId, renewal.pid, renewal.nonce]);
      expect(created).toMatchObject({ mode: 'full', restart_required: false, root_barrier_age_ms: null, pool: { checked_out: 1, max: 4, waiters: 0 }, version: 'smoke-v1',
        capabilities: ['refresh_barrier_1', 'refresh_barrier_import_1'] });
      await engine.renewConsumerRow({ ...renewal, mode: 'promoted', restartRequired: true, rootBarrierAgeMs: 17, pool: '{"checked_out":2,"max":4,"waiters":1}', version: 'smoke-v2' });
      const [renewed] = await engine.executeRaw<{ started_at: string; mode: string; restart_required: boolean; root_barrier_age_ms: number; pool: unknown; version: string }>(
        `SELECT started_at::text AS started_at,mode,restart_required,root_barrier_age_ms,pool,version FROM persistence_consumers WHERE host_id=$1::uuid AND pid=$2 AND nonce=$3`,
        [hostId, renewal.pid, renewal.nonce]);
      expect(renewed).toMatchObject({ started_at: created!.started_at, mode: 'promoted', restart_required: true, root_barrier_age_ms: 17,
        pool: { checked_out: 2, max: 4, waiters: 1 }, version: 'smoke-v2' });
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_consumers WHERE host_id = $1::uuid`, [hostId]);
    }
  },
// end smoke: renewConsumerRow
// smoke: probeLiveConsumerRows
  probeLiveConsumerRows: async () => {
    // The probe returns live full/promoted resident kinds other than the caller, excluding waiter, stale, restart-required and non-requested-kind rows in start order.
    const hostId = '51000000-0000-4000-8000-000000000004';
    const insert = async (pid: number, nonce: string, kind: string, mode: string, startedSeconds: number, renewedSeconds: number, restartRequired = false) => {
      await engine.executeRaw(`INSERT INTO persistence_consumers(host_id,pid,nonce,kind,mode,started_at,renewed_at,restart_required,host_json_path,persistence_home,version)
        VALUES ($1::uuid,$2,$3,$4,$5,now()-($6::integer*interval '1 second'),now()-($7::integer*interval '1 second'),$8,
          '/smoke/probe-consumer/host.json','/smoke/probe-consumer','smoke')`, [hostId, pid, nonce, kind, mode, startedSeconds, renewedSeconds, restartRequired]);
    };
    try {
      await insert(510103, 'smoke-probe-self', 'serve', 'full', 50, 1);
      await insert(510104, 'smoke-probe-full', 'serve', 'full', 40, 1);
      await insert(510105, 'smoke-probe-promoted', 'jobs', 'promoted', 30, 1);
      await insert(510106, 'smoke-probe-waiter', 'serve', 'waiter_only', 20, 1);
      await insert(510107, 'smoke-probe-stale', 'serve', 'full', 10, 61);
      await insert(510108, 'smoke-probe-restart', 'serve', 'full', 5, 1, true);
      await insert(510109, 'smoke-probe-other-kind', 'put', 'full', 1, 1);
      expect((await engine.probeLiveConsumerRows({ hostId, kinds: ['serve', 'jobs'], pid: 510103, nonce: 'smoke-probe-self', liveMs: 30_000 }))
        .map(row => ({ pid: row.pid, nonce: row.nonce, mode: row.mode, kind: row.kind }))).toEqual([
        { pid: 510104, nonce: 'smoke-probe-full', mode: 'full', kind: 'serve' },
        { pid: 510105, nonce: 'smoke-probe-promoted', mode: 'promoted', kind: 'jobs' },
      ]);
      expect(await engine.probeLiveConsumerRows({ hostId, kinds: ['mcp'], pid: 510103, nonce: 'smoke-probe-self', liveMs: 30_000 })).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_consumers WHERE host_id = $1::uuid`, [hostId]);
    }
  },
// end smoke: probeLiveConsumerRows
