// smoke-format: verbatim
// Standalone semantic PGLite smoke bodies for every previously unmarked 6.3 spend and subagent reader/settler.
// smoke: completeSubagentToolExecution
  completeSubagentToolExecution: async () => {
    const queue = 'smoke-63-direct-complete';
    const stable = 'c6300000-0000-4000-8000-000000000001';
    try {
      const job = Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO minion_jobs(name, queue, status, submission_authority)
         VALUES ('subagent', $1, 'waiting', '{"version":1,"kind":"application"}'::jsonb) RETURNING id`, [queue]))[0]!.id);
      await engine.startSubagentToolExecution(job, { message_idx: 0, ordinal: 0, tool_use_id: 'toolu-direct-complete', tool_name: 'brain_get_page', input: '{"slug":"direct"}', gbrain_tool_use_id: stable, provider_id: 'smoke' });
      expect(await engine.completeSubagentToolExecution({ gbrainToolUseId: stable }, '{"saved":true}')).toBe(1);
      expect(await engine.completeSubagentToolExecution({ gbrainToolUseId: stable }, '{"saved":false}')).toBe(1);
      expect((await engine.listSubagentToolExecutions(job, 'replay')).map(row => ({ status: row.status, output: row.output }))).toEqual([{ status: 'complete', output: { saved: false } }]);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [queue]);
    }
  },
// end smoke: completeSubagentToolExecution
// smoke: countSubagentMessages
  countSubagentMessages: async () => {
    const queue = 'smoke-63-direct-message-count';
    try {
      const job = Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO minion_jobs(name, queue, status, submission_authority)
         VALUES ('subagent', $1, 'waiting', '{"version":1,"kind":"application"}'::jsonb) RETURNING id`, [queue]))[0]!.id);
      await engine.insertSubagentMessage(job, { message_idx: 0, role: 'user', content_blocks: '[]', tokens_in: null, tokens_out: null, tokens_cache_read: null, tokens_cache_create: null, model: null });
      await engine.insertSubagentMessage(job, { message_idx: 1, role: 'assistant', content_blocks: '[]', tokens_in: null, tokens_out: null, tokens_cache_read: null, tokens_cache_create: null, model: null });
      expect(await engine.countSubagentMessages(job)).toBe(2);
      expect(await engine.countSubagentMessages(job + 100_000)).toBe(0);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [queue]);
    }
  },
// end smoke: countSubagentMessages
// smoke: failSubagentToolExecution
  failSubagentToolExecution: async () => {
    const queue = 'smoke-63-direct-fail';
    try {
      const job = Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO minion_jobs(name, queue, status, submission_authority)
         VALUES ('subagent', $1, 'waiting', '{"version":1,"kind":"application"}'::jsonb) RETURNING id`, [queue]))[0]!.id);
      const target = { jobId: job, messageIdx: 4, ordinal: 2, toolUseId: 'toolu-direct-fail' };
      expect(await engine.failSubagentToolExecution(target, 'network failed', { tool_name: 'brain_put_page', input: '{"slug":"direct-failure"}' })).toBe(1);
      expect(await engine.failSubagentToolExecution(target, 'retry failed')).toBe(1);
      expect((await engine.listSubagentToolExecutions(job, 'replay')).map(row => ({ status: row.status, error: row.error, tool_name: row.tool_name }))).toEqual([
        { status: 'failed', error: 'retry failed', tool_name: 'brain_put_page' },
      ]);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [queue]);
    }
  },
// end smoke: failSubagentToolExecution
// smoke: listRecentLeasePressure
  listRecentLeasePressure: async () => {
    const queue = 'smoke-63-direct-pressure';
    try {
      const job = Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO minion_jobs(name, queue, status, submission_authority)
         VALUES ('subagent', $1, 'waiting', '{"version":1,"kind":"application"}'::jsonb) RETURNING id`, [queue]))[0]!.id);
      await engine.insertLeasePressure({ job_id: job, lease_key: 'smoke-63-direct-pressure', active_at_bounce: 3, max_concurrent: 4, queue_name: queue, job_name: 'subagent', model: 'smoke', provider: 'smoke', root_owner_id: 9 });
      const rows = await engine.listRecentLeasePressure(3_600_000, 10);
      expect(rows.filter(row => row.lease_key === 'smoke-63-direct-pressure')).toMatchObject([{ job_id: job, active_at_bounce: 3, max_concurrent: 4, queue_name: queue, root_owner_id: 9 }]);
      expect(await engine.listRecentLeasePressure(3_600_000, 0)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [queue]);
    }
  },
// end smoke: listRecentLeasePressure
// smoke: listSubagentMessages
  listSubagentMessages: async () => {
    const queue = 'smoke-63-direct-message-list';
    try {
      const job = Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO minion_jobs(name, queue, status, submission_authority)
         VALUES ('subagent', $1, 'waiting', '{"version":1,"kind":"application"}'::jsonb) RETURNING id`, [queue]))[0]!.id);
      for (const [message_idx, role] of [[2, 'assistant'], [0, 'user']] as const) {
        await engine.insertSubagentMessage(job, { message_idx, role, content_blocks: JSON.stringify([{ type: 'text', text: String(message_idx) }]), tokens_in: null, tokens_out: null, tokens_cache_read: null, tokens_cache_create: null, model: null });
      }
      expect((await engine.listSubagentMessages(job)).map(row => [row.message_idx, row.role])).toEqual([[0, 'user'], [2, 'assistant']]);
      expect((await engine.listSubagentMessages(job, { last: true })).map(row => row.message_idx)).toEqual([2]);
      expect(await engine.listSubagentMessages(job + 100_000)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [queue]);
    }
  },
// end smoke: listSubagentMessages
// smoke: listSubagentOneshotLedger
  listSubagentOneshotLedger: async () => {
    const queue = 'smoke-63-direct-oneshot';
    try {
      const job = Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO minion_jobs(name, queue, status, submission_authority)
         VALUES ('subagent', $1, 'waiting', '{"version":1,"kind":"application"}'::jsonb) RETURNING id`, [queue]))[0]!.id);
      await engine.recordSubagentToolExecutions(job, [
        { message_idx: 1, ordinal: 0, tool_use_id: 'oneshot-direct-skip', tool_name: 'oneshot_skip', input: '{"skip_reason":"blank"}', status: 'complete' },
        { message_idx: 1, ordinal: 1, tool_use_id: 'oneshot-direct-write', tool_name: 'brain_put_page', input: '{"slug":"notes/direct","content":"body","request_id":"r","batch_id":"b"}', status: 'pending' },
        { message_idx: 1, ordinal: 2, tool_use_id: 'toolu-not-oneshot', tool_name: 'brain_get_page', input: '{}', status: 'pending' },
      ] as any);
      expect((await engine.listSubagentOneshotLedger(job, 'oneshot-direct-')).map(row => ({ tool_use_id: row.tool_use_id, ordinal: row.ordinal, slug: row.slug, skip_reason: row.skip_reason }))).toEqual([
        { tool_use_id: 'oneshot-direct-skip', ordinal: 0, slug: null, skip_reason: 'blank' },
        { tool_use_id: 'oneshot-direct-write', ordinal: 1, slug: 'notes/direct', skip_reason: null },
      ]);
      expect(await engine.listSubagentOneshotLedger(job, 'missing-')).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [queue]);
    }
  },
// end smoke: listSubagentOneshotLedger
// smoke: listSubagentToolExecutions
  listSubagentToolExecutions: async () => {
    const queue = 'smoke-63-direct-tool-list';
    try {
      const job = Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO minion_jobs(name, queue, status, submission_authority)
         VALUES ('subagent', $1, 'waiting', '{"version":1,"kind":"application"}'::jsonb) RETURNING id`, [queue]))[0]!.id);
      await engine.recordSubagentToolExecutions(job, [
        { message_idx: 2, ordinal: 0, tool_use_id: 'toolu-direct-late', tool_name: 'brain_get_page', input: '{}', status: 'pending' },
        { message_idx: 1, ordinal: 1, tool_use_id: 'toolu-direct-early', tool_name: 'brain_search', input: '{}', status: 'pending' },
      ] as any);
      const replay = await engine.listSubagentToolExecutions(job, 'replay');
      expect(replay.map(row => row.tool_use_id)).toEqual(['toolu-direct-early', 'toolu-direct-late']);
      expect((await engine.listSubagentToolExecutions(job, 'id')).map(row => row.id)).toEqual([...replay].sort((a, b) => a.id - b.id).map(row => row.id));
      expect(await engine.listSubagentToolExecutions(job + 100_000, 'replay')).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [queue]);
    }
  },
// end smoke: listSubagentToolExecutions
// smoke: readClientBudgetUsd
  readClientBudgetUsd: async () => {
    const client = 'smoke-63-direct-budget-read';
    try {
      await engine.insertOauthClient({ client_id: client, client_name: client, scope: 'read', budget_usd_per_day: 2.5, bound_tools: null, deleted_at: null });
      expect(await engine.readClientBudgetUsd(client)).toBe('2.50');
      expect(await engine.readClientBudgetUsd('smoke-63-direct-budget-missing')).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM oauth_clients WHERE client_id = $1`, [client]);
    }
  },
// end smoke: readClientBudgetUsd
// smoke: readJobSpendTree
  readJobSpendTree: async () => {
    const queue = 'smoke-63-direct-spend-tree';
    const reservation = 'c6300000-0000-4000-8000-000000000009';
    try {
      const job = Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO minion_jobs(name, queue, status, submission_authority)
         VALUES ('subagent', $1, 'waiting', '{"version":1,"kind":"application"}'::jsonb) RETURNING id`, [queue]))[0]!.id);
      await engine.insertSpendReservation({ reservation_id: reservation, client_id: 'smoke-63-direct-tree-client', budget_key: null, job_id: job, estimated_cents: 10, model: 'smoke', provider: 'smoke', expires_at: new Date('2099-01-01T00:00:00Z'), estimate_known: true, usage_unknown_reason: null });
      await engine.settleSpendReservation(reservation, 7.5);
      expect(await engine.readJobSpendTree({ jobIds: [job], owner: null })).toEqual([{ root: job, self: true, settled_cents: 7.5, priced: 1, unsettled: 0 }]);
      expect(await engine.readJobSpendTree({ jobIds: [], owner: null })).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [queue]);
    }
  },
// end smoke: readJobSpendTree
// smoke: settleSpendReservation
  settleSpendReservation: async () => {
    const reservation = 'c6300000-0000-4000-8000-000000000010';
    const key = 'smoke-63-direct-settle';
    try {
      await engine.insertSpendReservation({ reservation_id: reservation, client_id: null, budget_key: key, job_id: null, estimated_cents: 8, model: 'smoke', provider: 'smoke', expires_at: new Date('2099-01-01T00:00:00Z'), estimate_known: true, usage_unknown_reason: null });
      expect(await engine.settleSpendReservation(reservation, 6.25)).toMatchObject({ outcome: 'settled', budget_key: key, client_id: null, model: 'smoke', provider: 'smoke' });
      expect(await engine.settleSpendReservation(reservation, 1)).toEqual({ outcome: 'already_settled' });
      expect(await engine.settleSpendReservation('c6300000-0000-4000-8000-000000000099', 1)).toEqual({ outcome: 'missing' });
    } finally {
      await engine.executeRaw(`DELETE FROM mcp_spend_reservations WHERE budget_key = $1`, [key]);
    }
  },
// end smoke: settleSpendReservation
// smoke: settleSpendWithLog
  settleSpendWithLog: async () => {
    const client = 'smoke-63-direct-settle-log';
    const reservation = 'c6300000-0000-4000-8000-000000000011';
    try {
      await engine.insertOauthClient({ client_id: client, client_name: client, scope: 'read', budget_usd_per_day: 10, bound_tools: null, deleted_at: null });
      await engine.insertSpendReservation({ reservation_id: reservation, client_id: client, budget_key: null, job_id: null, estimated_cents: 20, model: 'smoke-model', provider: 'smoke-provider', expires_at: new Date('2099-01-01T00:00:00Z'), estimate_known: true, usage_unknown_reason: null });
      expect(await engine.settleSpendWithLog(reservation, 3.125, 'smoke-direct-operation', 'smoke-token')).toEqual({ outcome: 'settled' });
      expect(await engine.settleSpendWithLog(reservation, 9, 'smoke-direct-operation', 'smoke-token')).toEqual({ outcome: 'already_settled' });
      expect(await engine.executeRaw<{ cents: string; operation: string; token_name: string | null }>(`SELECT spend_cents::text AS cents, operation, token_name FROM mcp_spend_log WHERE client_id = $1`, [client])).toEqual([{ cents: '3.1250', operation: 'smoke-direct-operation', token_name: 'smoke-token' }]);
    } finally {
      await engine.executeRaw(`DELETE FROM oauth_clients WHERE client_id = $1`, [client]);
    }
  },
// end smoke: settleSpendWithLog
// smoke: updateOauthClientBudget
  updateOauthClientBudget: async () => {
    const client = 'smoke-63-direct-budget-write';
    try {
      await engine.insertOauthClient({ client_id: client, client_name: client, scope: 'read', budget_usd_per_day: 1, bound_tools: null, deleted_at: null });
      expect(await engine.updateOauthClientBudget(client, 3.07)).toBe(true);
      expect(await engine.readClientBudgetUsd(client)).toBe('3.07');
      expect(await engine.updateOauthClientBudget(client, null)).toBe(true);
      expect(await engine.readClientBudgetUsd(client)).toBeNull();
      expect(await engine.updateOauthClientBudget('smoke-63-direct-budget-missing', 1)).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM oauth_clients WHERE client_id = $1`, [client]);
    }
  },
// end smoke: updateOauthClientBudget
