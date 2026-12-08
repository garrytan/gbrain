// smoke-format: verbatim
// First-present semantic PGLite smoke bodies for the 6.3 spend, subagent, and job-diagnostic surface.
// smoke: coalesceOnIdempotencyKey
  coalesceOnIdempotencyKey: async () => {
    // A live keyed job is returned when the authority decision coalesces; absent keys return null, while a release decision frees a dead key.
    const queue = 'smoke-63-coalesce';
    const liveKey = 'smoke-63-live-key';
    const deadKey = 'smoke-63-dead-key';
    const job = async (key: string, status: string) => Number((await engine.executeRaw<{ id: string }>(
      `INSERT INTO minion_jobs(name, queue, status, idempotency_key, submission_authority)
       VALUES ('smoke-63-coalesce', $1, $2, $3, '{"version":1,"kind":"application"}'::jsonb) RETURNING id`, [queue, status, key]))[0]!.id);
    try {
      const live = await job(liveKey, 'waiting');
      const dead = await job(deadKey, 'dead');
      const keep = { authority: {}, decide: async () => 'coalesce' } as any;
      const release = { authority: {}, decide: async () => 'release' } as any;
      expect(Number((await engine.coalesceOnIdempotencyKey(liveKey, keep))!.id)).toBe(live);
      expect(await engine.coalesceOnIdempotencyKey('smoke-63-missing-key', keep)).toBeNull();
      expect(await engine.coalesceOnIdempotencyKey(deadKey, release)).toBeNull();
      const freed = await engine.executeRaw<{ idempotency_key: string | null; released: string | null }>(
        `SELECT idempotency_key, data->>'__released_idempotency_key' AS released FROM minion_jobs WHERE id = $1`, [dead]);
      expect(freed).toEqual([{ idempotency_key: null, released: deadKey }]);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [queue]);
    }
  },
// end smoke: coalesceOnIdempotencyKey
// smoke: insertSubagentMessage
  insertSubagentMessage: async () => {
    // Messages are first-writer-wins by index, list by index (or last only), and count only their own job.
    const queue = 'smoke-63-messages';
    const makeJob = async () => Number((await engine.executeRaw<{ id: string }>(
      `INSERT INTO minion_jobs(name, queue, status, submission_authority)
       VALUES ('subagent', $1, 'waiting', '{"version":1,"kind":"application"}'::jsonb) RETURNING id`, [queue]))[0]!.id);
    try {
      const job = await makeJob();
      const other = await makeJob();
      const put = (idx: number, role: 'user' | 'assistant', text: string) => engine.insertSubagentMessage(job, {
        message_idx: idx, role, content_blocks: JSON.stringify([{ type: 'text', text }]), tokens_in: null, tokens_out: null,
        tokens_cache_read: null, tokens_cache_create: null, model: null,
      });
      await put(2, 'assistant', 'later');
      await put(0, 'user', 'first');
      await put(2, 'user', 'must not replace');
      await engine.insertSubagentMessage(other, { message_idx: 0, role: 'user', content_blocks: '[]', tokens_in: 1, tokens_out: null, tokens_cache_read: null, tokens_cache_create: null, model: 'other' });
      const all = await engine.listSubagentMessages(job);
      expect(all.map(row => [row.message_idx, row.role, (typeof row.content_blocks === 'string' ? JSON.parse(row.content_blocks) : row.content_blocks as any)[0]?.text])).toEqual([
        [0, 'user', 'first'], [2, 'assistant', 'later'],
      ]);
      expect((await engine.listSubagentMessages(job, { last: true })).map(row => row.message_idx)).toEqual([2]);
      expect(await engine.countSubagentMessages(job)).toBe(2);
      expect(await engine.countSubagentMessages(other)).toBe(1);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [queue]);
    }
  },
// end smoke: insertSubagentMessage
// smoke: recordSubagentToolExecutions
  recordSubagentToolExecutions: async () => {
    // Tool positions bank once, replay ordering is by turn and ordinal, and a legacy row blocks the guarded duplicate only.
    const queue = 'smoke-63-tool-ledger';
    const makeJob = async () => Number((await engine.executeRaw<{ id: string }>(
      `INSERT INTO minion_jobs(name, queue, status, submission_authority)
       VALUES ('subagent', $1, 'waiting', '{"version":1,"kind":"application"}'::jsonb) RETURNING id`, [queue]))[0]!.id);
    const row = (message_idx: number, ordinal: number | null, tool_use_id: string, tool_name: string, input: unknown, status: 'pending' | 'complete' = 'pending') =>
      ({ message_idx, ordinal, tool_use_id, tool_name, input: JSON.stringify(input), status });
    try {
      const job = await makeJob();
      await engine.recordSubagentToolExecutions(job, [
        row(2, 1, 'toolu-same', 'brain_get_page', { n: 'two-one' }),
        row(1, null, 'toolu-legacy', 'brain_get_page', { legacy: true }),
        row(1, 0, 'toolu-same', 'brain_search', { n: 'one-zero' }),
        row(3, 0, 'oneshot-smoke-63-skip', 'oneshot_skip', { skip_reason: 'empty' }, 'complete'),
        row(3, 1, 'oneshot-smoke-63-put', 'brain_put_page', { slug: 'notes/smoke-63', content: 'body', request_id: 'r63', batch_id: 'b63' }),
      ] as any);
      await engine.recordSubagentToolExecutions(job, [row(2, 1, 'toolu-replaced', 'brain_search', { no: 'replace' })] as any);
      await engine.recordSubagentToolExecutions(job, [row(1, 0, 'toolu-legacy', 'brain_get_page', { guarded: true })] as any, { legacyGuard: true });
      const replay = await engine.listSubagentToolExecutions(job, 'replay');
      expect(replay.map(r => `${r.message_idx}:${r.ordinal}:${r.tool_use_id}`)).toEqual([
        '1:null:toolu-legacy', '1:0:toolu-same', '2:1:toolu-same', '3:0:oneshot-smoke-63-skip', '3:1:oneshot-smoke-63-put',
      ]);
      expect((await engine.listSubagentToolExecutions(job, 'id')).map(r => r.id)).toEqual([...replay].sort((a, b) => a.id - b.id).map(r => r.id));
      expect(await engine.listSubagentOneshotLedger(job, 'oneshot-smoke-63-')).toEqual([
        { tool_use_id: 'oneshot-smoke-63-skip', ordinal: 0, status: 'complete', slug: null, content: null, request_id: null, skip_reason: 'empty', batch_id: null },
        { tool_use_id: 'oneshot-smoke-63-put', ordinal: 1, status: 'pending', slug: 'notes/smoke-63', content: 'body', request_id: 'r63', skip_reason: null, batch_id: 'b63' },
      ]);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [queue]);
    }
  },
// end smoke: recordSubagentToolExecutions
// smoke: startSubagentToolExecution
  startSubagentToolExecution: async () => {
    // A start mints one stable id for its position; completion and failure settle the targeted row without crossing positions.
    const queue = 'smoke-63-tool-settle';
    const stable = 'a0000000-0000-4000-8000-000000000063';
    const makeJob = async () => Number((await engine.executeRaw<{ id: string }>(
      `INSERT INTO minion_jobs(name, queue, status, submission_authority)
       VALUES ('subagent', $1, 'waiting', '{"version":1,"kind":"application"}'::jsonb) RETURNING id`, [queue]))[0]!.id);
    try {
      const job = await makeJob();
      const first = await engine.startSubagentToolExecution(job, { message_idx: 1, ordinal: 0, tool_use_id: 'toolu-63', tool_name: 'brain_get_page', input: '{"slug":"first"}', gbrain_tool_use_id: stable, provider_id: 'anthropic' });
      const replay = await engine.startSubagentToolExecution(job, { message_idx: 1, ordinal: 0, tool_use_id: 'toolu-63', tool_name: 'brain_search', input: '{"q":"changed"}', gbrain_tool_use_id: 'a0000000-0000-4000-8000-000000000064', provider_id: 'openai' });
      expect([first, replay]).toEqual([stable, stable]);
      expect(await engine.completeSubagentToolExecution({ jobId: job, messageIdx: 1, ordinal: 0, toolUseId: 'toolu-63' }, '{"ok":true}')).toBe(1);
      expect(await engine.failSubagentToolExecution({ jobId: job, messageIdx: 1, ordinal: 1, toolUseId: 'toolu-63' }, 'upstream failed', { tool_name: 'brain_put_page', input: '{"slug":"fallback"}' })).toBe(1);
      expect(await engine.failSubagentToolExecution({ jobId: job, messageIdx: 1, ordinal: 0, toolUseId: 'toolu-63' }, 'late failure')).toBe(0);
      const rows = await engine.listSubagentToolExecutions(job, 'replay');
      expect(rows.map(r => ({ ordinal: r.ordinal, status: r.status, output: r.output, error: r.error, tool_name: r.tool_name }))).toEqual([
        { ordinal: 0, status: 'complete', output: { ok: true }, error: null, tool_name: 'brain_get_page' },
        { ordinal: 1, status: 'failed', output: null, error: 'upstream failed', tool_name: 'brain_put_page' },
      ]);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [queue]);
    }
  },
// end smoke: startSubagentToolExecution
// smoke: insertSpendReservation
  insertSpendReservation: async () => {
    // A client hold settles once; its settled cost appears in the job's self spend tree while an open sibling remains unsettled.
    const queue = 'smoke-63-reservations';
    const settled = 'b0000000-0000-4000-8000-000000000063';
    const pending = 'b0000000-0000-4000-8000-000000000064';
    const makeJob = async () => Number((await engine.executeRaw<{ id: string }>(
      `INSERT INTO minion_jobs(name, queue, status, submission_authority)
       VALUES ('smoke-63-reservation', $1, 'waiting', '{"version":1,"kind":"application"}'::jsonb) RETURNING id`, [queue]))[0]!.id);
    const hold = (reservation_id: string, job_id: number) => ({ reservation_id, client_id: 'smoke-63-client', budget_key: null, job_id, estimated_cents: 17, model: 'smoke-model', provider: 'smoke-provider', expires_at: new Date('2099-01-01T00:00:00Z'), estimate_known: true, usage_unknown_reason: null });
    try {
      const job = await makeJob();
      await engine.insertSpendReservation(hold(settled, job));
      await engine.insertSpendReservation(hold(pending, job));
      expect(await engine.settleSpendReservation(settled, 12.5)).toMatchObject({ outcome: 'settled', client_id: 'smoke-63-client', model: 'smoke-model' });
      expect(await engine.settleSpendReservation(settled, 99)).toEqual({ outcome: 'already_settled' });
      expect(await engine.settleSpendReservation('b0000000-0000-4000-8000-000000000099', 1)).toEqual({ outcome: 'missing' });
      expect(await engine.readJobSpendTree({ jobIds: [job], owner: null })).toEqual([
        { root: job, self: true, settled_cents: 12.5, priced: 1, unsettled: 1 },
      ]);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [queue]);
    }
  },
// end smoke: insertSpendReservation
// smoke: reserveClientSpend
  reserveClientSpend: async () => {
    // The lower configured cap admits holds through its exact total, then refuses the next cent; settling logs the actual cost once.
    const client = 'smoke-63-budget-client';
    const reservation = 'c0000000-0000-4000-8000-000000000063';
    const next = 'c0000000-0000-4000-8000-000000000064';
    const ask = (reservation_id: string, estimated_cents: number) => ({ reservation_id, client_id: client, estimated_cents, cap_cents: null, estimate_known: true, model: 'smoke-model', provider: 'smoke-provider', job_id: null, expires_at: new Date('2099-01-01T00:00:00Z'), day_start: new Date(Date.now() - 86_400_000) });
    try {
      await engine.insertOauthClient({ client_id: client, client_name: client, scope: 'read', budget_usd_per_day: 0.1, bound_tools: null, deleted_at: null });
      expect(await engine.readClientBudgetUsd(client)).toBe('0.10');
      expect(await engine.reserveClientSpend(ask(reservation, 10))).toEqual({ outcome: 'reserved' });
      expect(await engine.reserveClientSpend(ask(next, 0.01))).toMatchObject({ outcome: 'refused', cap_cents: 10 });
      expect(await engine.settleSpendWithLog(reservation, 3.25, 'smoke-63-operation', 'smoke-token')).toEqual({ outcome: 'settled' });
      expect(await engine.settleSpendWithLog(reservation, 9, 'smoke-63-operation', 'smoke-token')).toEqual({ outcome: 'already_settled' });
      const ledger = await engine.executeRaw<{ cents: string; operation: string }>(`SELECT spend_cents::text AS cents, operation FROM mcp_spend_log WHERE client_id = $1`, [client]);
      expect(ledger).toEqual([{ cents: '3.2500', operation: 'smoke-63-operation' }]);
      expect(await engine.updateOauthClientBudget(client, 1.25)).toBe(true);
      expect(await engine.readClientBudgetUsd(client)).toBe('1.25');
      expect(await engine.updateOauthClientBudget('smoke-63-missing-client', 1)).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM oauth_clients WHERE client_id = $1`, [client]);
    }
  },
// end smoke: reserveClientSpend
// smoke: reserveGroupSpend
  reserveGroupSpend: async () => {
    // A group reservation is bounded to the cap's remaining room, and a concurrent live hold causes pressure rather than exhaustion.
    const key = 'smoke-63-group';
    const one = 'd0000000-0000-4000-8000-000000000063';
    const two = 'd0000000-0000-4000-8000-000000000064';
    const ask = (reservation_id: string, estimated_cents: number) => ({ reservation_id, budget_key: key, estimated_cents, cap_cents: 100, estimate_known: true, model: 'smoke-model', provider: 'smoke-provider', job_id: null, expires_at: new Date('2099-01-01T00:00:00Z') });
    try {
      expect(await engine.reserveGroupSpend(ask(one, 70))).toEqual({ outcome: 'reserved', estimated_cents: 70 });
      expect(await engine.reserveGroupSpend(ask(two, 40))).toMatchObject({ outcome: 'refused', kind: 'pressure', live_cents: 70 });
      expect(await engine.settleSpendWithLog(one, 70, 'smoke-63-group-operation', null)).toEqual({ outcome: 'settled' });
      expect(await engine.reserveGroupSpend(ask(two, 80))).toEqual({ outcome: 'reserved', estimated_cents: 30 });
    } finally {
      await engine.executeRaw(`DELETE FROM mcp_spend_reservations WHERE budget_key = $1`, [key]);
      await engine.executeRaw(`DELETE FROM mcp_spend_log WHERE budget_key = $1`, [key]);
    }
  },
// end smoke: reserveGroupSpend
// smoke: insertLeasePressure
  insertLeasePressure: async () => {
    // Lease bounces retain their full metadata, count by every provided filter, and list newest first within the requested window.
    const queue = 'smoke-63-lease';
    const makeJob = async () => Number((await engine.executeRaw<{ id: string }>(
      `INSERT INTO minion_jobs(name, queue, status, submission_authority)
       VALUES ('smoke-63-lease', $1, 'waiting', '{"version":1,"kind":"application"}'::jsonb) RETURNING id`, [queue]))[0]!.id);
    try {
      const first = await makeJob();
      const second = await makeJob();
      await engine.insertLeasePressure({ job_id: first, lease_key: 'smoke-63:a', active_at_bounce: 2, max_concurrent: 2, queue_name: queue, job_name: 'subagent', model: 'm1', provider: 'p1', root_owner_id: 7 });
      await engine.insertLeasePressure({ job_id: second, lease_key: 'smoke-63:b', active_at_bounce: 3, max_concurrent: 3 });
      const rows = await engine.listRecentLeasePressure(3_600_000, 10);
      const ours = rows.filter(row => row.lease_key.startsWith('smoke-63:'));
      expect(ours.map(row => row.lease_key)).toEqual(['smoke-63:b', 'smoke-63:a']);
      expect(ours[1]).toMatchObject({ job_id: first, active_at_bounce: 2, max_concurrent: 2, queue_name: queue, job_name: 'subagent', model: 'm1', provider: 'p1', root_owner_id: 7 });
      expect(await engine.countLeasePressure({ jobId: first, leaseKey: 'smoke-63:a', windowMs: 3_600_000 })).toBe(1);
      expect(await engine.countLeasePressure({ jobId: first, leaseKey: 'smoke-63:b' })).toBe(0);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [queue]);
    }
  },
// end smoke: insertLeasePressure
// smoke: readJobSourceState
  readJobSourceState: async () => {
    // The source reader returns archive, path, config and a real creation date, while a missing source is null.
    const source = 'smoke-63-source-state';
    try {
      await engine.executeRaw(`INSERT INTO sources(id, name, archived, local_path, config) VALUES ($1, $1, true, '/smoke/63', '{"mode":"smoke"}'::jsonb)`, [source]);
      const state = await engine.readJobSourceState(source);
      expect(state).toMatchObject({ archived: true, local_path: '/smoke/63', config: { mode: 'smoke' } });
      expect(state?.created_at).toBeInstanceOf(Date);
      expect(await engine.readJobSourceState('smoke-63-source-missing')).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [source]);
    }
  },
// end smoke: readJobSourceState
