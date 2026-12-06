// smoke-format: verbatim
// smoke: addJobTokens
  addJobTokens: async () => {
    // Token counts add up on an active job the lock token holds; a stale token or a non-active job changes nothing (false).
    const auth = '{"version":1,"kind":"application"}';
    const ins = async (status: string, token: string | null) => {
      const rows = await engine.executeRaw<{ id: number }>(
        `INSERT INTO minion_jobs (name, queue, status, lock_token, lock_until, submission_authority)
         VALUES ('smoke-addJobTokens', 'smoke-addJobTokens', $1, $2, now() + interval '1 hour', $3::jsonb) RETURNING id`,
        [status, token, auth]);
      return Number(rows[0].id);
    };
    const read = async (id: number) =>
      (await engine.executeRaw<{ i: number; o: number; c: number }>(
        `SELECT tokens_input AS i, tokens_output AS o, tokens_cache_read AS c FROM minion_jobs WHERE id = $1`, [id]))[0];
    const id = await ins('active', 'smoke-addJobTokens:a');
    expect(await engine.addJobTokens(id, 'smoke-addJobTokens:a', { input: 10, output: 20, cache_read: 30 })).toBe(true);
    expect(await engine.addJobTokens(id, 'smoke-addJobTokens:a', { input: 1, output: 2, cache_read: 3 })).toBe(true);
    expect(await read(id)).toEqual({ i: 11, o: 22, c: 33 });
    expect(await engine.addJobTokens(id, 'smoke-addJobTokens:other', { input: 5, output: 5, cache_read: 5 })).toBe(false);
    const waiting = await ins('waiting', null);
    expect(await engine.addJobTokens(waiting, 'smoke-addJobTokens:a', { input: 1, output: 1, cache_read: 1 })).toBe(false);
    expect(await engine.addJobTokens(id + 1_000_000, 'smoke-addJobTokens:a', { input: 1, output: 0, cache_read: 0 })).toBe(false);
    expect(await read(id)).toEqual({ i: 11, o: 22, c: 33 });
    expect(await read(waiting)).toEqual({ i: 0, o: 0, c: 0 });
  },
// end smoke: addJobTokens
// smoke: addWakeCron
  addWakeCron: async () => {
    // Registers a cron name (one wake_crons row); registering it again is a no-op and does not duplicate the row.
    const name = 'smoke-addwakecron.cron';
    const count = async () => (await engine.executeRaw(`SELECT 1 FROM wake_crons WHERE name = $1`, [name])).length;
    expect(await count()).toBe(0);
    expect(await engine.addWakeCron(name)).toBeUndefined();
    expect(await count()).toBe(1);
    expect(await engine.addWakeCron(name)).toBeUndefined();
    expect(await count()).toBe(1);
    expect(await engine.hasWakeCron(name)).toBe(true);
    await engine.executeRaw(`DELETE FROM wake_crons WHERE name = $1`, [name]);
  },
// end smoke: addWakeCron
// smoke: claimNextJob
  claimNextJob: async () => {
    // Claims the lowest-priority-number waiting job of the named queue first, stamps the lease and attempt, never hands one row to two claims.
    const auth = '{"version":1,"kind":"application"}';
    const ins = async (name: string, priority: number) =>
      Number((await engine.executeRaw<{ id: number }>(
        `INSERT INTO minion_jobs (name, queue, status, priority, submission_authority)
         VALUES ($1, 'smoke-claimNextJob', 'waiting', $2, $3::jsonb) RETURNING id`, [name, priority, auth]))[0].id);
    const spec = (token: string, names: string[]) => ({
      lockToken: token, lockDurationMs: 30_000, queue: 'smoke-claimNextJob', names, handlerTimeouts: {},
      handlerLockDurations: {}, legacySpend: { groupId: '00000000-0000-4000-8000-000000000001', capUsd: 5 },
    });
    const low = await ins('smoke-claim-a', 5);
    const high = await ins('smoke-claim-b', 1);
    expect(await engine.claimNextJob(spec('smoke-claimNextJob:none', []))).toBeNull();
    expect(await engine.claimNextJob(spec('smoke-claimNextJob:x', ['smoke-claim-unknown']))).toBeNull();
    const first = await engine.claimNextJob(spec('smoke-claimNextJob:w1', ['smoke-claim-a', 'smoke-claim-b']));
    expect(Number(first?.id)).toBe(high);
    expect(first?.status).toBe('active');
    expect(first?.lock_token).toBe('smoke-claimNextJob:w1');
    expect(Number(first?.attempts_started)).toBe(1);
    expect(first?.lock_until).toBeTruthy();
    expect(first?.started_at).toBeTruthy();
    const second = await engine.claimNextJob(spec('smoke-claimNextJob:w2', ['smoke-claim-a', 'smoke-claim-b']));
    expect(Number(second?.id)).toBe(low);
    expect(second?.lock_token).toBe('smoke-claimNextJob:w2');
    expect(await engine.claimNextJob(spec('smoke-claimNextJob:w3', ['smoke-claim-a', 'smoke-claim-b']))).toBeNull();
  },
// end smoke: claimNextJob
// smoke: countLeasePressure
  countLeasePressure: async () => {
    // Counts rate-lease bounces matching every given filter field (job id, lease key, recency window).
    const auth = '{"version":1,"kind":"application"}';
    const job = async () =>
      Number((await engine.executeRaw<{ id: number }>(
        `INSERT INTO minion_jobs (name, queue, status, submission_authority) VALUES ('smoke-countLeasePressure', 'smoke-countLeasePressure', 'waiting', $1::jsonb) RETURNING id`,
        [auth]))[0].id);
    const j1 = await job();
    const j2 = await job();
    const key = 'smoke-countLeasePressure:key';
    expect(await engine.countLeasePressure({ leaseKey: key })).toBe(0);
    const bounce = (jobId: number, leaseKey: string, ageMs: number) => engine.executeRaw(
      `INSERT INTO minion_lease_pressure_log (job_id, lease_key, active_at_bounce, max_concurrent, bounced_at)
       VALUES ($1, $2, 3, 2, now() - ($3::double precision * interval '1 millisecond'))`, [jobId, leaseKey, ageMs]);
    await bounce(j1, key, 0);
    await bounce(j1, key, 7_200_000);
    await bounce(j2, key, 0);
    await bounce(j2, 'smoke-countLeasePressure:other', 0);
    expect(await engine.countLeasePressure({ leaseKey: key })).toBe(3);
    expect(await engine.countLeasePressure({ leaseKey: key, windowMs: 3_600_000 })).toBe(2);
    expect(await engine.countLeasePressure({ jobId: j1 })).toBe(2);
    expect(await engine.countLeasePressure({ jobId: j1, leaseKey: key, windowMs: 3_600_000 })).toBe(1);
    expect(await engine.countLeasePressure({ jobId: j2 })).toBe(2);
    expect(await engine.countLeasePressure({ jobId: j2, leaseKey: 'smoke-countLeasePressure:other' })).toBe(1);
    expect(await engine.countLeasePressure({ jobId: j1 + 1_000_000 })).toBe(0);
    expect(await engine.countLeasePressure()).toBeGreaterThanOrEqual(4);
  },
// end smoke: countLeasePressure
// smoke: countMcpRequestsLastDay
  countMcpRequestsLastDay: async () => {
    // Counts request-log rows of the last 24 hours: all of them, the traffic (no surface_change audit rows), or the failed traffic; older rows never count (exact deltas).
    const before = {
      all: await engine.countMcpRequestsLastDay('all'),
      traffic: await engine.countMcpRequestsLastDay('traffic'),
      errors: await engine.countMcpRequestsLastDay('errors'),
    };
    const log = (operation: string, status: string, hoursAgo: number) => engine.executeRaw(
      `INSERT INTO mcp_request_log (token_name, operation, status, created_at) VALUES ('smoke-countMcpRequestsLastDay', $1, $2, now() - ($3::double precision * interval '1 hour'))`,
      [operation, status, hoursAgo]);
    await log('search', 'success', 1);
    await log('search', 'success_with_warnings', 2);
    await log('put_page', 'accepted_pending', 3);
    await log('search', 'error', 12);
    await log('query', 'rate_limited', 1);
    await log('surface_change', 'error', 1);
    await log('surface_change', 'success', 1);
    await log('search', 'error', 72);
    const after = {
      all: await engine.countMcpRequestsLastDay('all'),
      traffic: await engine.countMcpRequestsLastDay('traffic'),
      errors: await engine.countMcpRequestsLastDay('errors'),
    };
    expect(after.all - before.all).toBe(7);
    expect(after.traffic - before.traffic).toBe(5);
    expect(after.errors - before.errors).toBe(2);
    await engine.executeRaw(`DELETE FROM mcp_request_log WHERE token_name = 'smoke-countMcpRequestsLastDay'`);
  },
// end smoke: countMcpRequestsLastDay
// smoke: countMcpRequestsLastDayByToken
  countMcpRequestsLastDayByToken: async () => {
    // Counts the last 24 hours of requests per asked token, ordered by token name; a token with none has no row and an empty ask gives [].
    const log = (token: string | null, hoursAgo: number) => engine.executeRaw(
      `INSERT INTO mcp_request_log (token_name, operation, status, created_at) VALUES ($1, 'search', 'success', now() - ($2::double precision * interval '1 hour'))`,
      [token, hoursAgo]);
    const bob = 'smoke-cmrldbt-bob';
    const alice = 'smoke-cmrldbt-alice';
    await log(bob, 1);
    await log(bob, 5);
    await log(alice, 2);
    await log(alice, 72);
    await log(null, 1);
    expect(await engine.countMcpRequestsLastDayByToken([bob, alice, 'smoke-cmrldbt-nobody'])).toEqual([
      { token_name: alice, requests: 1 }, { token_name: bob, requests: 2 },
    ]);
    expect(await engine.countMcpRequestsLastDayByToken([bob])).toEqual([{ token_name: bob, requests: 2 }]);
    expect(await engine.countMcpRequestsLastDayByToken([])).toEqual([]);
    await engine.executeRaw(`DELETE FROM mcp_request_log WHERE token_name LIKE 'smoke-cmrldbt-%'`);
  },
// end smoke: countMcpRequestsLastDayByToken
// smoke: countUnconsolidatedFactsBySource
  countUnconsolidatedFactsBySource: async () => {
    // Buckets live entity pages' active, unconsolidated, user-or-unattributed facts per (source, entity), honouring worldOnly, sourceId and minPerBucket; expired, lapsed, other-attributed and page-less facts are not counted.
    const prefix = 'smoke/countunconsolidatedfactsbysource/';
    const a = `${prefix}a`;
    const b = `${prefix}b`;
    const gone = `${prefix}gone`;
    for (const slug of [a, b, gone]) await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: slug });
    await engine.softDeletePage(gone);
    const about = async (text: string, entity: string, extra: Record<string, unknown> = {}) => {
      const out = await engine.insertFact({ fact: `smoke countUnconsolidatedFactsBySource ${text}`, entity_slug: entity, visibility: 'world', source: 'smoke-unconsolidated',
        embedding: null, kind: 'fact', ...extra } as never, { source_id: 'default' });
      return Number(out.id);
    };
    const mine = async (opts: { sourceId?: string; worldOnly: boolean; minPerBucket: number }) =>
      (await engine.countUnconsolidatedFactsBySource(opts)).filter(r => r.entity_slug?.startsWith(prefix))
        .map(r => `${r.source_id}:${r.entity_slug!.slice(prefix.length)}:${Number(r.count)}`).sort();
    try {
      await about('a1', a);
      await about('a2', a, { visibility: 'private', attributed_to: 'user' });
      await about('a3', a, { attributed_to: 'assistant' });
      await about('a4', a, { valid_until: new Date('2000-01-01T00:00:00Z') });
      const expired = await about('a5', a);
      await engine.expireFact(expired);
      await about('b1', b);
      await about('g1', gone);
      await about('n1', `${prefix}nopage`);
      expect(await mine({ worldOnly: false, minPerBucket: 1 })).toEqual(['default:a:2', 'default:b:1']);
      expect(await mine({ worldOnly: true, minPerBucket: 1 })).toEqual(['default:a:1', 'default:b:1']);
      expect(await mine({ sourceId: 'default', worldOnly: false, minPerBucket: 2 })).toEqual(['default:a:2']);
      expect(await mine({ sourceId: 'smoke-no-such-source', worldOnly: false, minPerBucket: 1 })).toEqual([]);
      expect(await mine({ worldOnly: false, minPerBucket: 3 })).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM facts WHERE source = 'smoke-unconsolidated'`);
      await engine.executeRaw(`DELETE FROM pages WHERE slug LIKE 'smoke/countunconsolidatedfactsbysource/%'`);
    }
  },
// end smoke: countUnconsolidatedFactsBySource
// smoke: countWakeWatches
  countWakeWatches: async () => {
    // Counts every watch by (state, last_error), ordered bytewise by state then last_error; the rows this smoke adds show as exact deltas.
    const err = 'smoke-countWakeWatches:err';
    const find = (rows: Array<{ state: string; last_error: string | null; n: number }>, state: string, last: string | null) =>
      rows.find((r) => r.state === state && r.last_error === last)?.n ?? 0;
    const before = await engine.countWakeWatches();
    const add = (id: string, state: string, lastError: string | null) => engine.executeRaw(
      `INSERT INTO wake_subscriptions (event, target, principal_kind, principal_id, wake_user, ws_subscription_id, state, last_error, expires_at)
       VALUES ('gbrain.job.finished', '1', 'oauth_client', 'smoke-countWakeWatches', 'abababababababababababababababab', $1, $2, $3, now() + interval '1 hour')`,
      [`smoke-countWakeWatches:${id}`, state, lastError]);
    await add('a', 'ended', err);
    await add('b', 'ended', err);
    await add('c', 'dead', err);
    await add('d', 'delivered', null);
    const after = await engine.countWakeWatches();
    expect(find(after, 'ended', err) - find(before, 'ended', err)).toBe(2);
    expect(find(after, 'dead', err) - find(before, 'dead', err)).toBe(1);
    expect(find(after, 'delivered', null) - find(before, 'delivered', null)).toBe(1);
    // Reference: src/core/engine-sql/jobs-wake.ts ORDER BY state COLLATE "C", last_error COLLATE "C" (ascending, so NULLS LAST); Rust jobs/wake.rs sorts a NULL error last too.
    const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
    const order = (x: { state: string; last_error: string | null }, y: { state: string; last_error: string | null }) =>
      cmp(x.state, y.state) || (x.last_error === y.last_error ? 0 : x.last_error === null ? 1 : y.last_error === null ? -1 : cmp(x.last_error, y.last_error));
    expect(after.map((r) => [r.state, r.last_error])).toEqual([...after].sort(order).map((r) => [r.state, r.last_error]));
    expect(after.every((r) => typeof r.n === 'number' && r.n > 0)).toBe(true);
    await engine.executeRaw(`DELETE FROM wake_subscriptions WHERE principal_id = 'smoke-countWakeWatches'`);
  },
// end smoke: countWakeWatches
// smoke: deleteEventProjections
  deleteEventProjections: async () => {
    // Deletes the timeline projections of the named live event pages of a source and leaves every other projection (a page outside the list) in place; an empty slug list deletes nothing.
    const prefix = 'smoke/deleteeventprojections/';
    const depth = `${prefix}depth`;
    const page = (title: string, type: string) => ({ type: type as never, title, compiled_truth: `${title} body.`, timeline: '' });
    try {
      await engine.putPage(depth, page('depth', 'note'));
      const a = await engine.putPage(`${prefix}event-a`, page('a', 'event'));
      const b = await engine.putPage(`${prefix}event-b`, page('b', 'event'));
      const c = await engine.putPage(`${prefix}event-c`, page('c', 'event'));
      for (const [slug, day] of [['event-a', '2026-01-01'], ['event-b', '2026-01-02'], ['event-c', '2026-01-03']]) {
        expect(await engine.upsertEventProjection({ depthSlug: depth, eventSlug: `${prefix}${slug}`, date: day!, summary: `summary ${slug}`, sourceId: 'default' })).toEqual({ projected: true });
      }
      const ids = [a.id, b.id, c.id];
      expect((await engine.listEventProjectionRows(ids)).map(r => r.summary).sort()).toEqual(['summary event-a', 'summary event-b', 'summary event-c']);
      await engine.deleteEventProjections('default', []);
      expect((await engine.listEventProjectionRows(ids)).length).toBe(3);
      await engine.deleteEventProjections('smoke-no-such-source', [`${prefix}event-a`]);
      expect((await engine.listEventProjectionRows(ids)).length).toBe(3);
      await engine.deleteEventProjections('default', [`${prefix}event-a`, `${prefix}event-b`, `${prefix}never-written`]);
      const rest = await engine.listEventProjectionRows(ids);
      expect(rest.map(r => [Number(r.event_page_id), r.summary])).toEqual([[c.id, 'summary event-c']]);
      expect(await engine.readEventProjectionId(a.id, '2026-01-01')).toBeNull();
      expect(await engine.readEventProjectionId(c.id, '2026-01-03')).not.toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM timeline_entries WHERE event_page_id IN (SELECT id FROM pages WHERE slug LIKE 'smoke/deleteeventprojections/%')`);
      await engine.executeRaw(`DELETE FROM pages WHERE slug LIKE 'smoke/deleteeventprojections/%'`);
    }
  },
// end smoke: deleteEventProjections
// smoke: deleteOauthClientRow
  deleteOauthClientRow: async () => {
    // Deletes only the named client row (soft-deleted or not); other clients stay and a missing id is a silent no-op.
    for (const id of ['smoke-deleteOauthClientRow-a', 'smoke-deleteOauthClientRow-b']) {
      await engine.executeRaw(`INSERT INTO oauth_clients (client_id, client_name) VALUES ($1, $1)`, [id]);
    }
    const ids = async () => (await engine.executeRaw<{ client_id: string }>(
      `SELECT client_id FROM oauth_clients WHERE client_id LIKE 'smoke-deleteOauthClientRow-%' ORDER BY client_id`)).map((r) => r.client_id);
    expect(await ids()).toEqual(['smoke-deleteOauthClientRow-a', 'smoke-deleteOauthClientRow-b']);
    expect(await engine.deleteOauthClientRow('smoke-deleteOauthClientRow-a')).toBeUndefined();
    expect(await ids()).toEqual(['smoke-deleteOauthClientRow-b']);
    expect(await engine.deleteOauthClientRow('smoke-deleteOauthClientRow-a')).toBeUndefined();
    await engine.executeRaw(`UPDATE oauth_clients SET deleted_at = now() WHERE client_id = 'smoke-deleteOauthClientRow-b'`);
    await engine.deleteOauthClientRow('smoke-deleteOauthClientRow-b');
    expect(await ids()).toEqual([]);
  },
// end smoke: deleteOauthClientRow
// smoke: deleteTerminalJob
  deleteTerminalJob: async () => {
    // Deletes a completed, failed, dead or cancelled job (and its attachments); waiting, active and missing jobs are refused (false).
    const ins = async (status: string) => Number((await engine.executeRaw<{ id: number }>(
      `INSERT INTO minion_jobs (name, queue, status, submission_authority) VALUES ('smoke-deleteTerminalJob', 'smoke-deleteTerminalJob', $1, '{"version":1,"kind":"application"}'::jsonb) RETURNING id`,
      [status]))[0].id);
    const exists = async (id: number) => (await engine.executeRaw(`SELECT id FROM minion_jobs WHERE id = $1`, [id])).length === 1;
    for (const status of ['completed', 'failed', 'dead', 'cancelled']) {
      const id = await ins(status);
      expect(await engine.deleteTerminalJob(id)).toBe(true);
      expect(await exists(id)).toBe(false);
      expect(await engine.deleteTerminalJob(id)).toBe(false);
    }
    for (const status of ['waiting', 'active', 'delayed', 'paused']) {
      const id = await ins(status);
      expect(await engine.deleteTerminalJob(id)).toBe(false);
      expect(await exists(id)).toBe(true);
    }
    const done = await ins('completed');
    await engine.executeRaw(
      `INSERT INTO minion_attachments (job_id, filename, content_type, content, size_bytes, sha256) VALUES ($1, 'x.txt', 'text/plain', $2, 1, 'abc')`,
      [done, new Uint8Array([1])]);
    expect(await engine.deleteTerminalJob(done)).toBe(true);
    expect(await engine.executeRaw(`SELECT id FROM minion_attachments WHERE job_id = $1`, [done])).toEqual([]);
  },
// end smoke: deleteTerminalJob
// smoke: detachPageOrigin
  detachPageOrigin: async () => {
    // Forgets the page's recorded file (source_path, source_uri) and marks it database-only with the given reason, keeping the knowledge revision and content; another page keeps its file and an unknown id changes nothing.
    const slug = 'smoke/detachpageorigin/page';
    const twin = 'smoke/detachpageorigin/kept';
    try {
      const page = await engine.putPage(slug, { type: 'note', title: 'detach', compiled_truth: 'detach body', source_path: 'smoke/detachpageorigin/page.md', source_uri: 'file:smoke/detachpageorigin/page.md' });
      const kept = await engine.putPage(twin, { type: 'note', title: 'kept', compiled_truth: 'kept body', source_path: 'smoke/detachpageorigin/kept.md' });
      expect(await engine.readPageDatabaseOnlyReason('default', slug)).toBeNull();
      const row = async (s: string) => (await engine.executeRaw<{ source_path: string | null; source_uri: string | null; r: string }>(
        `SELECT source_path, source_uri, knowledge_revision::text AS r FROM pages WHERE slug = $1`, [s]))[0]!;
      const before = await row(slug);
      expect(before.source_path).toBe('smoke/detachpageorigin/page.md');
      await engine.detachPageOrigin(page.id, 'smoke_detached');
      await engine.detachPageOrigin(page.id + kept.id + 1_000_000, 'smoke_detached');
      expect(await row(slug)).toEqual({ source_path: null, source_uri: null, r: before.r });
      expect(await engine.readPageDatabaseOnlyReason('default', slug)).toBe('smoke_detached');
      expect((await row(twin)).source_path).toBe('smoke/detachpageorigin/kept.md');
      expect(await engine.readPageDatabaseOnlyReason('default', twin)).toBeNull();
      expect((await engine.getPage(slug))!.compiled_truth).toBe('detach body');
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE slug LIKE 'smoke/detachpageorigin/%'`);
    }
  },
// end smoke: detachPageOrigin
// smoke: hasCodeEdgesSymbol
  hasCodeEdgesSymbol: async () => {
    // Says whether a source owns an unresolved (symbol-target) code edge: true once the source has one, false for a source with only a resolved edge, an empty source and an unknown source.
    const mine = 'smoke-codeedges-owner';
    const resolvedOnly = 'smoke-codeedges-resolved';
    const empty = 'smoke-codeedges-empty';
    const seed = async (sourceId: string, tag: string) => {
      await engine.insertSource({ id: sourceId, name: sourceId, local_path: null, config: {} });
      const slug = `smoke/hascodeedgessymbol/${tag}`;
      await engine.putPage(slug, { type: 'code', page_kind: 'code', title: `${slug} (typescript)`, compiled_truth: 'function run() {}\nfunction other() {}', timeline: '' }, { sourceId });
      await engine.sealChunks(slug, [0, 1].map(i => ({ chunk_index: i, chunk_text: i === 0 ? 'function run() {}' : 'function other() {}', chunk_source: 'compiled_truth' as const, language: 'typescript',
        symbol_name: i === 0 ? 'run' : 'other', symbol_type: 'function', symbol_name_qualified: i === 0 ? 'run' : 'other', embedding: unitEmbedding(), model: 'openai:text-embedding-3-large', token_count: 4 })) as never, { sourceId });
      return (await engine.getChunks(slug, { sourceId })).map(c => c.id);
    };
    const edge = (from: number, to: number | null, source_id: string) =>
      ({ from_chunk_id: from, to_chunk_id: to, from_symbol_qualified: 'run', to_symbol_qualified: 'ext.log', edge_type: 'calls', source_id });
    try {
      const own = await seed(mine, 'own');
      const res = await seed(resolvedOnly, 'resolved');
      await seed(empty, 'empty');
      expect(await engine.hasCodeEdgesSymbol(mine)).toBe(false);
      await engine.addCodeEdges([edge(res[0]!, res[1]!, resolvedOnly)]);
      expect(await engine.hasCodeEdgesSymbol(resolvedOnly)).toBe(false);
      await engine.addCodeEdges([edge(own[0]!, own[1]!, mine), edge(own[0]!, null, mine)]);
      expect(await engine.hasCodeEdgesSymbol(mine)).toBe(true);
      expect(await engine.hasCodeEdgesSymbol(resolvedOnly)).toBe(false);
      expect(await engine.hasCodeEdgesSymbol(empty)).toBe(false);
      expect(await engine.hasCodeEdgesSymbol('smoke-codeedges-unknown')).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM code_edges_symbol WHERE source_id IN ('smoke-codeedges-owner', 'smoke-codeedges-resolved', 'smoke-codeedges-empty')`);
      await engine.executeRaw(`DELETE FROM code_edges_chunk WHERE source_id IN ('smoke-codeedges-owner', 'smoke-codeedges-resolved', 'smoke-codeedges-empty')`);
      await engine.executeRaw(`DELETE FROM pages WHERE slug LIKE 'smoke/hascodeedgessymbol/%'`);
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ('smoke-codeedges-owner', 'smoke-codeedges-resolved', 'smoke-codeedges-empty')`);
    }
  },
// end smoke: hasCodeEdgesSymbol
// smoke: hasWakeCron
  hasWakeCron: async () => {
    // True exactly for a registered cron name; an unregistered or near-miss name is false.
    const name = 'smoke-haswakecron.cron';
    expect(await engine.hasWakeCron(name)).toBe(false);
    await engine.executeRaw(`INSERT INTO wake_crons (name) VALUES ($1)`, [name]);
    expect(await engine.hasWakeCron(name)).toBe(true);
    expect(await engine.hasWakeCron(`${name}.x`)).toBe(false);
    expect(await engine.hasWakeCron(name.toUpperCase())).toBe(false);
    await engine.executeRaw(`DELETE FROM wake_crons WHERE name = $1`, [name]);
    expect(await engine.hasWakeCron(name)).toBe(false);
  },
// end smoke: hasWakeCron
// smoke: hasWakeTermsAcceptance
  hasWakeTermsAcceptance: async () => {
    // True only for the exact (principal key, terms version) pair that was recorded.
    const principal = 'member:smoke-hasWakeTermsAcceptance';
    const v1 = '00000000000000a1';
    const v2 = '00000000000000a2';
    expect(await engine.hasWakeTermsAcceptance(principal, v1)).toBe(false);
    await engine.executeRaw(`INSERT INTO wake_terms_acceptances (principal_key, terms_version) VALUES ($1, $2)`, [principal, v1]);
    expect(await engine.hasWakeTermsAcceptance(principal, v1)).toBe(true);
    expect(await engine.hasWakeTermsAcceptance(principal, v2)).toBe(false);
    expect(await engine.hasWakeTermsAcceptance('member:smoke-hasWakeTermsAcceptance-other', v1)).toBe(false);
    await engine.executeRaw(`DELETE FROM wake_terms_acceptances WHERE principal_key = $1`, [principal]);
  },
// end smoke: hasWakeTermsAcceptance
// smoke: insertOauthGrantAudit
  insertOauthGrantAudit: async () => {
    // Appends one grant-audit row; the JSON-text before/after documents are stored as JSON and read back as objects, in append order.
    const client = 'smoke-insertOauthGrantAudit-client';
    expect(await engine.listOauthGrantAudit(client)).toEqual([]);
    expect(await engine.insertOauthGrantAudit({
      client_id: client, actor: 'admin', action: 'grant', revision: 1, before_grant: '{}', after_grant: '{"tools":["search"]}',
    })).toBeUndefined();
    await engine.insertOauthGrantAudit({
      client_id: client, actor: 'admin', action: 'revoke', revision: 2, before_grant: '{"tools":["search"]}', after_grant: '{}',
    });
    const rows = await engine.listOauthGrantAudit(client);
    expect(rows.map((r) => [r.action, r.actor, r.revision])).toEqual([['grant', 'admin', 1], ['revoke', 'admin', 2]]);
    expect(rows[0].after_grant).toEqual({ tools: ['search'] });
    expect(rows[1].before_grant).toEqual({ tools: ['search'] });
    expect(rows[0].created_at).toBeInstanceOf(Date);
    expect((await engine.listOauthGrantAudit(`${client}-other`)).length).toBe(0);
    await engine.executeRaw(`DELETE FROM oauth_grant_audit WHERE client_id = $1`, [client]);
  },
// end smoke: insertOauthGrantAudit
// smoke: listActiveWorktreeRefreshRows
  listActiveWorktreeRefreshRows: async () => {
    // Lists the worktree refreshes still in flight (draining, fenced, merged, syncing, recovery_required), oldest first, each with its worktree's owner host and the count of writes deferred behind it; a completed or aborted refresh and a refresh of another source are not listed.
    const src = 'smoke-activerefresh';
    const host = '00000000-0000-4000-8000-0000000a0001';
    const wtOf = (n: number) => `00000000-0000-4000-8000-0000000a030${n}`;
    const wt = wtOf(2);
    const q = <T = unknown>(sql: string, params?: unknown[]) => engine.executeRaw<T>(sql, params);
    try {
      await engine.insertSource({ id: src, name: src, local_path: null, config: {} });
      const inc = (await q<{ i: string }>(`SELECT incarnation::text AS i FROM sources WHERE id = $1`, [src]))[0]!.i;
      for (const n of [1, 2, 3, 4, 5]) await q(`INSERT INTO persistence_worktrees (id, owner_host_id, owner_epoch) VALUES ($1::uuid, $2::uuid, 4)`, [wtOf(n), host]);
      const refresh = (n: number, state: string, sources: string[], age: number) => q(
        `INSERT INTO persistence_worktree_refreshes (id, worktree_id, source_ids, principal_id, owner_epoch, topology_generation, state, old_head, target_head, upstream_ref, created_at)
         VALUES ($1::uuid, $2::uuid, $3::text[], $4::uuid, 4, 1, $5, 'old', 'new', 'origin/main', now() - ($6::int * interval '1 minute'))`,
        [`00000000-0000-4000-8000-0000000a010${n}`, wtOf(n), sources, host, state, age]);
      await refresh(1, 'syncing', [src], 10);
      await refresh(2, 'draining', [src, 'smoke-activerefresh-peer'], 30);
      await refresh(3, 'completed', [src], 40);
      await refresh(4, 'aborted', [src], 50);
      await refresh(5, 'fenced', ['smoke-activerefresh-other'], 20);
      await q(`INSERT INTO persistence_requests (id, principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, worktree_id, digest, authority, intent_bytes, terminal_reservation, state, deferred_refresh_id)
        VALUES ($1::uuid, 'application', 'smoke-activerefresh', $1::uuid, 'put_page', $2, $3::uuid, 'smoke/activerefresh/page', $4::uuid, 'd', '{}'::jsonb, 0, 0, 'deferred', $5::uuid)`,
        ['00000000-0000-4000-8000-0000000a0201', src, inc, wt, '00000000-0000-4000-8000-0000000a0102']);
      const rows = await engine.listActiveWorktreeRefreshRows(src);
      expect(rows.map(r => [r.id, r.state])).toEqual([['00000000-0000-4000-8000-0000000a0102', 'draining'], ['00000000-0000-4000-8000-0000000a0101', 'syncing']]);
      expect(rows[0]).toMatchObject({ worktree_id: wt, owner_host_id: host, old_head: 'old', target_head: 'new', upstream_ref: 'origin/main', deferred_count: 1 });
      expect(Number(rows[0]!.deferred_oldest_ms)).toBeGreaterThanOrEqual(0);
      expect(rows[1]).toMatchObject({ owner_host_id: host, deferred_count: 0, deferred_oldest_ms: null });
      const all = (await engine.listActiveWorktreeRefreshRows(null)).map(r => r.id).filter(id => id.startsWith('00000000-0000-4000-8000-0000000a01'));
      expect(all).toEqual(['00000000-0000-4000-8000-0000000a0102', '00000000-0000-4000-8000-0000000a0105', '00000000-0000-4000-8000-0000000a0101']);
      expect(await engine.listActiveWorktreeRefreshRows('smoke-activerefresh-none')).toEqual([]);
    } finally {
      await q(`DELETE FROM persistence_requests WHERE principal_id = 'smoke-activerefresh'`);
      await q(`DELETE FROM persistence_worktree_refreshes WHERE id::text LIKE '00000000-0000-4000-8000-0000000a01%'`);
      await q(`DELETE FROM persistence_worktrees WHERE id::text LIKE '00000000-0000-4000-8000-0000000a03%'`);
      await q(`DELETE FROM sources WHERE id = 'smoke-activerefresh'`);
    }
  },
// end smoke: listActiveWorktreeRefreshRows
// smoke: listAdminClientRows
  listAdminClientRows: async () => {
    // Lists the inspection columns of every client, soft-deleted ones included, newest first then by byte order of client id.
    const put = (id: string, ageSeconds: number, deleted: boolean) => engine.executeRaw(
      `INSERT INTO oauth_clients (client_id, client_name, scope, created_at, deleted_at, grant_revision)
       VALUES ($1, $2, 'read', now() - ($3::double precision * interval '1 second'), CASE WHEN $4::boolean THEN now() END, 3)`,
      [id, `Name of ${id}`, ageSeconds, deleted]);
    await put('smoke-lacr-old', 100, false);
    await put('smoke-lacr-b', 10, false);
    await put('smoke-lacr-a', 10, true);
    const rows = (await engine.listAdminClientRows()).filter((r) => String(r.client_id).startsWith('smoke-lacr-'));
    expect(rows.map((r) => r.client_id)).toEqual(['smoke-lacr-a', 'smoke-lacr-b', 'smoke-lacr-old']);
    expect(rows[0].deleted_at).toBeTruthy();
    expect(rows[1].deleted_at).toBeNull();
    expect(rows[2]).toMatchObject({ client_name: 'Name of smoke-lacr-old', scope: 'read', grant_revision: 3 });
    for (const col of ['client_id', 'client_name', 'redirect_uris', 'grant_types', 'created_at', 'deleted_at', 'federated_read', 'bound_max_concurrent', 'grant_repair_reasons']) {
      expect(col in rows[2]).toBe(true);
    }
    expect('client_secret_hash' in rows[2]).toBe(false);
    await engine.executeRaw(`DELETE FROM oauth_clients WHERE client_id LIKE 'smoke-lacr-%'`);
  },
// end smoke: listAdminClientRows
// smoke: listBlockingEffectRows
  listBlockingEffectRows: async () => {
    // Lists the effects that keep the brain from quiescing, by id and at most the limit: queued and running effects and any effect holding a recovery record, flagged as recovering when it holds one; a committed or failed effect with no recovery is not listed, recoveringOnly keeps only the held ones, and a source filter scopes the list.
    const src = 'smoke-blockingeffects';
    const q = <T = unknown>(sql: string, params?: unknown[]) => engine.executeRaw<T>(sql, params);
    try {
      await engine.insertSource({ id: src, name: src, local_path: null, config: {} });
      const inc = (await q<{ i: string }>(`SELECT incarnation::text AS i FROM sources WHERE id = $1`, [src]))[0]!.i;
      const effect = async (n: number, kind: string, state: string, recovery: string | null) => {
        const request = `00000000-0000-4000-8000-0000000b030${n}`;
        await q(`INSERT INTO persistence_requests (id, principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation)
          VALUES ($1::uuid, 'application', 'smoke-blockingeffects', $1::uuid, 'put_page', $2, $3::uuid, $4, 'd', '{}'::jsonb, 0, 0)`, [request, src, inc, `smoke/blockingeffects/p${n}`]);
        const [row] = await q<{ id: string }>(`INSERT INTO persistence_effects (request_id, kind, data, state, source_id, source_incarnation, attempts, recovery)
          VALUES ($1::uuid, $2, '{}'::jsonb, $3, $4, $5::uuid, $6, $7::jsonb) RETURNING id::text AS id`, [request, kind, state, src, inc, n, recovery]);
        return row!.id;
      };
      const queued = await effect(1, 'git', 'queued', null);
      const running = await effect(2, 'embedding', 'running', null);
      await effect(3, 'git', 'committed', null);
      await effect(4, 'git', 'failed', null);
      const held = await effect(5, 'git', 'failed', '{"phase":"smoke"}');
      const heldQueued = await effect(6, 'git', 'queued', '{"phase":"smoke"}');
      const all = await engine.listBlockingEffectRows(src, 10, false);
      expect(all.map(r => [r.effect_id, r.kind, r.state, r.recovering, r.slug, r.attempts])).toEqual([
        [queued, 'git', 'queued', false, 'smoke/blockingeffects/p1', 1], [running, 'embedding', 'running', false, 'smoke/blockingeffects/p2', 2],
        [held, 'git', 'failed', true, 'smoke/blockingeffects/p5', 5], [heldQueued, 'git', 'queued', true, 'smoke/blockingeffects/p6', 6]]);
      expect(all.every(r => r.source_id === src)).toBe(true);
      expect(all[0]!.request_id).toBe('00000000-0000-4000-8000-0000000b0301');
      expect((await engine.listBlockingEffectRows(src, 2, false)).map(r => r.effect_id)).toEqual([queued, running]);
      expect((await engine.listBlockingEffectRows(src, 10, true)).map(r => r.effect_id)).toEqual([held, heldQueued]);
      expect(await engine.listBlockingEffectRows('smoke-blockingeffects-none', 10, false)).toEqual([]);
      expect((await engine.listBlockingEffectRows(null, 1000, false)).filter(r => r.source_id === src).length).toBe(4);
    } finally {
      await q(`DELETE FROM persistence_effects WHERE source_id = 'smoke-blockingeffects'`);
      await q(`DELETE FROM persistence_requests WHERE principal_id = 'smoke-blockingeffects'`);
      await q(`DELETE FROM sources WHERE id = 'smoke-blockingeffects'`);
    }
  },
// end smoke: listBlockingEffectRows
// smoke: listClosedConsolidationTies
  listClosedConsolidationTies: async () => {
    // Lists the active typed facts consolidation closed at their own instant (valid_until = valid_from) with the ids of the facts of their take that state the same claim then (null for none), in id order; an open fact, an unconsolidated one and another source are out.
    const entity = 'companies/smoke-listclosedconsolidationties';
    const at = new Date('2026-01-01T00:00:00.000Z');
    const tie = { row_num: null, source_markdown_slug: 'smoke/listclosedconsolidationties/seed', entity_slug: entity, kind: 'fact' as const, visibility: 'private' as const, claim_metric: 'arr', claim_unit: 'usd', claim_period: '2026', valid_from: at, valid_until: at, source: 'smoke-listClosedConsolidationTies', embedding: null };
    try {
      const { ids } = await engine.insertFacts([
        { ...tie, fact: 'smoke tie one is 5' }, { ...tie, fact: 'smoke tie two is 6' }, { ...tie, claim_unit: 'eur', fact: 'smoke tie three is 7 eur' },
        { ...tie, valid_until: null, fact: 'smoke tie four is 8' }, { ...tie, fact: 'smoke tie five is 9 and never consolidated' },
      ] as never, { source_id: 'default' });
      const [one, two, three, four, five] = ids.map(Number) as [number, number, number, number, number];
      for (const id of [one, two, three]) await engine.consolidateFact(id, 700007);
      const mine = async (sources: string[]) => (await engine.listClosedConsolidationTies(sources)).filter((r) => r.entity_slug === entity);
      const rows = await mine(['default']);
      expect(rows.map((r) => [Number(r.id), r.partners?.map(Number) ?? null])).toEqual([[one, [two]], [two, [one]], [three, null]]);
      expect(rows.map((r) => r.source_id)).toEqual(['default', 'default', 'default']);
      expect(rows.map((r) => Number(r.take_id))).toEqual([700007, 700007, 700007]);
      expect(String(rows[0]!.valid_from)).toContain('2026-01-01');
      expect(rows.map((r) => Number(r.id))).not.toContain(four);
      expect(rows.map((r) => Number(r.id))).not.toContain(five);
      expect(await mine(['smoke-listclosedconsolidationties-none'])).toEqual([]);
      expect(await mine([])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM facts WHERE entity_slug = $1`, [entity]);
    }
  },
// end smoke: listClosedConsolidationTies
// smoke: listDriftLiveRows
  listDriftLiveRows: async () => {
    // Lists a source's live pages after a page id, in id order, with revision, tier and write attribution, or the one live page at a slug; a soft-deleted page, an unknown slug and another source give nothing.
    const prefix = 'smoke/listdriftliverows/';
    const put = (slug: string, frontmatter: Record<string, unknown>) =>
      engine.putPage(`${prefix}${slug}`, { type: 'note', title: slug, compiled_truth: `${slug} body.`, timeline: '', frontmatter });
    try {
      const schema = await engine.readDriftSchema();
      const first = await put('first', { tag: 'one' });
      const second = await put('second', { tag: 'two' });
      await put('gone', {});
      await engine.softDeletePage(`${prefix}gone`);
      const live = await engine.listDriftLiveRows(schema, 'default', { after: first.id - 1 });
      expect(live.slice(0, 2).map(r => r.slug)).toEqual([`${prefix}first`, `${prefix}second`]);
      expect(live.some(r => r.slug === `${prefix}gone`)).toBe(false);
      expect(live.map(r => Number(r.id))).toEqual([...live.map(r => Number(r.id))].sort((x, y) => x - y));
      expect(Number(live[0]!.id)).toBe(first.id);
      expect(live[0]).toMatchObject({ frontmatter: { tag: 'one' }, req: null, kind: null, remote: null });
      expect(typeof live[0]!.revision).toBe('string');
      expect(live[0]!.revision.length).toBeGreaterThan(0);
      const later = await engine.listDriftLiveRows(schema, 'default', { after: first.id });
      expect(Number(later[0]!.id)).toBe(second.id);
      const bySlug = await engine.listDriftLiveRows(schema, 'default', { slug: `${prefix}second` });
      expect(bySlug.map(r => [Number(r.id), r.slug])).toEqual([[second.id, `${prefix}second`]]);
      expect(await engine.listDriftLiveRows(schema, 'default', { slug: `${prefix}gone` })).toEqual([]);
      expect(await engine.listDriftLiveRows(schema, 'default', { slug: `${prefix}missing` })).toEqual([]);
      expect(await engine.listDriftLiveRows(schema, 'smoke-no-such-source', { after: 0 })).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE slug LIKE 'smoke/listdriftliverows/%'`);
    }
  },
// end smoke: listDriftLiveRows
// smoke: listDriftVersionRows
  listDriftVersionRows: async () => {
    // Lists the archived versions of the given page ids with the frontmatter each held and its write attribution, in archive order; a page with no archived version and an empty id list give nothing.
    const prefix = 'smoke/listdriftversionrows/';
    const page = (title: string, frontmatter: Record<string, unknown>) => ({ type: 'note' as const, title, compiled_truth: `${title} body.`, timeline: '', frontmatter });
    try {
      const schema = await engine.readDriftSchema();
      const edited = await engine.putPage(`${prefix}edited`, page('edited', { tag: 'one' }));
      const untouched = await engine.putPage(`${prefix}untouched`, page('untouched', { tag: 'solo' }));
      await engine.createVersion(`${prefix}edited`);
      await engine.putPage(`${prefix}edited`, page('edited', { tag: 'two' }));
      await engine.createVersion(`${prefix}edited`);
      const rows = await engine.listDriftVersionRows(schema, [untouched.id, edited.id]);
      expect(rows.map(r => Number(r.page_id))).toEqual([edited.id, edited.id]);
      expect(rows.map(r => (r.frontmatter as { tag: string }).tag)).toEqual(['one', 'two']);
      expect(rows[0]).toMatchObject({ req: null, kind: null, remote: null });
      expect(await engine.listDriftVersionRows(schema, [untouched.id])).toEqual([]);
      expect(await engine.listDriftVersionRows(schema, [])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE slug LIKE 'smoke/listdriftversionrows/%'`);
    }
  },
// end smoke: listDriftVersionRows
// smoke: listFactsForPage
  listFactsForPage: async () => {
    // Lists the fence-owned fact rows of one page coordinate by row number (rows with none last): a cli: row, a soft-expired row with no row number, another page and another source are left out, and the row fields read back.
    const slug = 'smoke/listfactsforpage/p';
    const mk = (fact: string, extra: Record<string, unknown>) => ({ fact, entity_slug: null, kind: 'fact' as const, visibility: 'private' as const, source: 'fence', row_num: null, source_markdown_slug: slug, embedding: null, ...extra });
    try {
      await engine.insertFacts([
        mk('smoke row two', { row_num: 2, confidence: 0.8, claim_metric: 'arr', claim_value: 1.5, claim_unit: 'usd', claim_period: 'q1', context: 'ctx', notability: 'high' }),
        mk('smoke row one expired', { row_num: 1, expired_at: new Date('2020-01-01T00:00:00Z'), valid_from: new Date('2019-01-01T00:00:00Z') }),
        mk('smoke chat row', { row_num: 7, source: 'cli:extract-conversation-facts' }),
        mk('smoke other page', { row_num: 1, source_markdown_slug: 'smoke/listfactsforpage/other' }),
        mk('smoke unfenced live', {}),
        mk('smoke unfenced expired', { expired_at: new Date('2020-01-01T00:00:00Z') }),
      ] as never, { source_id: 'default' });
      const rows = await engine.listFactsForPage('default', slug);
      expect(rows.map((r) => `${r.row_num === null ? 'unfenced' : Number(r.row_num)}:${r.fact}`)).toEqual(['1:smoke row one expired', '2:smoke row two', 'unfenced:smoke unfenced live']);
      expect(rows[0]!.expired_at).toBeInstanceOf(Date);
      expect(rows[1]).toMatchObject({ source: 'fence', kind: 'fact', visibility: 'private', claim_metric: 'arr', claim_unit: 'usd', claim_period: 'q1', context: 'ctx', notability: 'high', has_embedding: false });
      expect(Number(rows[1]!.confidence)).toBeCloseTo(0.8, 5);
      expect(Number(rows[1]!.claim_value)).toBeCloseTo(1.5, 5);
      expect(rows[1]!.expired_at).toBeNull();
      expect(await engine.listFactsForPage('default', 'smoke/listfactsforpage/none')).toEqual([]);
      expect(await engine.listFactsForPage('smoke-listfactsforpage-no-source', slug)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM facts WHERE source_markdown_slug LIKE 'smoke/listfactsforpage/%'`);
    }
  },
// end smoke: listFactsForPage
// smoke: listGitPushHoldRows
  listGitPushHoldRows: async () => {
    // Groups the held Git effects of the named codes by source and worktree: queued and running ones count as retrying, failed ones as parked (a targets_parked effect counts under the code of its parked target), with the checkout root, whether the worktree is a former binding of the source, the codes and the oldest request; an effect with another code, a settled one and one under recovery are not counted.
    const bound = 'smoke-pushholds-bound';
    const loose = 'smoke-pushholds-loose';
    const wt = '00000000-0000-4000-8000-0000000c0002';
    const host = '00000000-0000-4000-8000-0000000c0001';
    const q = <T = unknown>(sql: string, params?: unknown[]) => engine.executeRaw<T>(sql, params);
    try {
      for (const id of [bound, loose]) await engine.insertSource({ id, name: id, local_path: null, config: {} });
      const inc = async (id: string) => (await q<{ i: string }>(`SELECT incarnation::text AS i FROM sources WHERE id = $1`, [id]))[0]!.i;
      await q(`INSERT INTO persistence_worktrees (id, owner_host_id, owner_epoch) VALUES ($1::uuid, $2::uuid, 1)`, [wt, host]);
      await q(`INSERT INTO persistence_host_bindings (worktree_id, host_id, local_path, coordination_path) VALUES ($1::uuid, $2::uuid, '/smoke/pushholds/checkout', '/smoke/pushholds/coord')`, [wt, host]);
      await q(`INSERT INTO persistence_source_bindings (source_id, source_incarnation, worktree_id) VALUES ($1, $2::uuid, $3::uuid)`, [bound, await inc(bound), wt]);
      const effect = async (n: number, source: string, worktree: string | null, state: string, code: string | null, data: Record<string, unknown>, age: number, recovery: string | null = null) => {
        const request = `00000000-0000-4000-8000-0000000c030${n}`;
        await q(`INSERT INTO persistence_requests (id, principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, worktree_id, digest, authority, intent_bytes, terminal_reservation, created_at)
          VALUES ($1::uuid, 'application', 'smoke-pushholds', $1::uuid, 'put_page', $2, $3::uuid, $4, $5::uuid, 'd', '{}'::jsonb, 0, 0, now() - ($6::int * interval '1 minute'))`,
          [request, source, await inc(source), `smoke/pushholds/p${n}`, worktree, age]);
        await q(`INSERT INTO persistence_effects (request_id, kind, data, state, source_id, source_incarnation, worktree_id, error_code, recovery)
          VALUES ($1::uuid, 'git', $2::jsonb, $3, $4, $5::uuid, $6::uuid, $7, $8::jsonb)`, [request, JSON.stringify(data), state, source, await inc(source), worktree, code, recovery]);
      };
      await effect(1, bound, wt, 'queued', 'git_push_held', { relative_path: 'a.md' }, 30);
      await effect(2, bound, wt, 'failed', 'git_push_held', { relative_path: 'b.md' }, 20);
      await effect(3, bound, wt, 'failed', 'targets_parked', { relative_path: 'c.md', parked: [{ error_code: 'git_push_held' }] }, 10);
      await effect(4, bound, wt, 'queued', 'something_else', { relative_path: 'd.md' }, 40);
      await effect(5, bound, wt, 'queued', 'git_push_held', { relative_path: 'e.md', settled: true }, 50);
      await effect(6, bound, wt, 'queued', 'git_push_held', { relative_path: 'f.md' }, 60, '{"phase":"smoke"}');
      await effect(7, loose, null, 'running', 'git_push_held', { relative_path: 'g.md' }, 5);
      const codes = ['git_push_held'];
      const rows = await engine.listGitPushHoldRows(codes, [bound, loose]);
      expect(rows.map(r => ({ source_id: r.source_id, root: r.root, former_worktree: r.former_worktree, retrying: r.retrying, parked: r.parked, codes: r.codes }))).toEqual([
        { source_id: bound, root: '/smoke/pushholds/checkout', former_worktree: false, retrying: 1, parked: 2, codes: ['git_push_held'] },
        { source_id: loose, root: null, former_worktree: true, retrying: 1, parked: 0, codes: ['git_push_held'] }]);
      expect(new Date(rows[0]!.oldest_at).getTime()).toBeLessThan(Date.now() - 29 * 60_000);
      expect(new Date(rows[0]!.oldest_at).getTime()).toBeGreaterThan(Date.now() - 31 * 60_000);
      expect((await engine.listGitPushHoldRows(codes, [loose])).map(r => r.source_id)).toEqual([loose]);
      expect(await engine.listGitPushHoldRows([], [bound, loose])).toEqual([]);
      expect(await engine.listGitPushHoldRows(['unheld_code'], [bound, loose])).toEqual([]);
    } finally {
      await q(`DELETE FROM persistence_effects WHERE source_id IN ('smoke-pushholds-bound', 'smoke-pushholds-loose')`);
      await q(`DELETE FROM persistence_requests WHERE principal_id = 'smoke-pushholds'`);
      await q(`DELETE FROM persistence_source_bindings WHERE source_id = 'smoke-pushholds-bound'`);
      await q(`DELETE FROM persistence_host_bindings WHERE worktree_id = '00000000-0000-4000-8000-0000000c0002'::uuid`);
      await q(`DELETE FROM persistence_worktrees WHERE id = '00000000-0000-4000-8000-0000000c0002'::uuid`);
      await q(`DELETE FROM sources WHERE id IN ('smoke-pushholds-bound', 'smoke-pushholds-loose')`);
    }
  },
// end smoke: listGitPushHoldRows
// smoke: listHostRepositoryRoots
  listHostRepositoryRoots: async () => {
    // Lists every checkout path a host binds, by byte path, each with the source its worktree binding names (null for an unbound worktree); another host's bindings are not listed and an unknown host has none.
    const host = '00000000-0000-4000-8000-0000000d0001';
    const peer = '00000000-0000-4000-8000-0000000d0009';
    const wts = ['1', '2', '3'].map(n => `00000000-0000-4000-8000-0000000d002${n}`);
    const q = <T = unknown>(sql: string, params?: unknown[]) => engine.executeRaw<T>(sql, params);
    try {
      await engine.insertSource({ id: 'smoke-hostroots', name: 'smoke-hostroots', local_path: null, config: {} });
      const inc = (await q<{ i: string }>(`SELECT incarnation::text AS i FROM sources WHERE id = 'smoke-hostroots'`))[0]!.i;
      for (const wt of wts) await q(`INSERT INTO persistence_worktrees (id) VALUES ($1::uuid)`, [wt]);
      const bind = (wt: string, h: string, path: string) => q(`INSERT INTO persistence_host_bindings (worktree_id, host_id, local_path, coordination_path) VALUES ($1::uuid, $2::uuid, $3, $3 || '/.coord')`, [wt, h, path]);
      await bind(wts[0]!, host, '/smoke/hostroots/zeta');
      await bind(wts[1]!, host, '/smoke/hostroots/Alpha');
      await bind(wts[2]!, peer, '/smoke/hostroots/elsewhere');
      await q(`INSERT INTO persistence_source_bindings (source_id, source_incarnation, worktree_id) VALUES ('smoke-hostroots', $1::uuid, $2::uuid)`, [inc, wts[0]]);
      expect(await engine.listHostRepositoryRoots(host)).toEqual([{ local_path: '/smoke/hostroots/Alpha', source_id: null }, { local_path: '/smoke/hostroots/zeta', source_id: 'smoke-hostroots' }]);
      expect(await engine.listHostRepositoryRoots(peer)).toEqual([{ local_path: '/smoke/hostroots/elsewhere', source_id: null }]);
      expect(await engine.listHostRepositoryRoots('00000000-0000-4000-8000-0000000d00ff')).toEqual([]);
    } finally {
      await q(`DELETE FROM persistence_source_bindings WHERE source_id = 'smoke-hostroots'`);
      await q(`DELETE FROM persistence_host_bindings WHERE host_id IN ('00000000-0000-4000-8000-0000000d0001'::uuid, '00000000-0000-4000-8000-0000000d0009'::uuid)`);
      await q(`DELETE FROM persistence_worktrees WHERE id IN ('00000000-0000-4000-8000-0000000d0021'::uuid, '00000000-0000-4000-8000-0000000d0022'::uuid, '00000000-0000-4000-8000-0000000d0023'::uuid)`);
      await q(`DELETE FROM sources WHERE id = 'smoke-hostroots'`);
    }
  },
// end smoke: listHostRepositoryRoots
// smoke: listJobs
  listJobs: async () => {
    // Lists jobs matching every given filter (status, queue, name, owner client), newest first, with limit and offset paging.
    const ins = async (name: string, status: string, ageSeconds: number, owner?: string) => Number((await engine.executeRaw<{ id: number }>(
      `INSERT INTO minion_jobs (name, queue, status, data, created_at, submission_authority)
       VALUES ($1, 'smoke-listJobs', $2, $3::jsonb, now() - ($4::double precision * interval '1 second'), '{"version":1,"kind":"application"}'::jsonb) RETURNING id`,
      [name, status, JSON.stringify(owner ? { __owner_client_id: owner } : {}), ageSeconds]))[0].id);
    const a = await ins('smoke-lj-a', 'waiting', 300, 'smoke-listJobs-client');
    const b = await ins('smoke-lj-b', 'completed', 200);
    const c = await ins('smoke-lj-a', 'completed', 100, 'smoke-listJobs-client');
    const d = await ins('smoke-lj-b', 'waiting', 50);
    const ids = (rows: Array<Record<string, unknown>>) => rows.map((r) => Number(r.id));
    expect(ids(await engine.listJobs({ queue: 'smoke-listJobs' }))).toEqual([d, c, b, a]);
    expect(ids(await engine.listJobs({ queue: 'smoke-listJobs', status: 'completed' }))).toEqual([c, b]);
    expect(ids(await engine.listJobs({ queue: 'smoke-listJobs', name: 'smoke-lj-a' }))).toEqual([c, a]);
    expect(ids(await engine.listJobs({ queue: 'smoke-listJobs', name: 'smoke-lj-a', status: 'waiting' }))).toEqual([a]);
    expect(ids(await engine.listJobs({ ownerClientId: 'smoke-listJobs-client' }))).toEqual([c, a]);
    expect(ids(await engine.listJobs({ queue: 'smoke-listJobs', limit: 2 }))).toEqual([d, c]);
    expect(ids(await engine.listJobs({ queue: 'smoke-listJobs', limit: 2, offset: 2 }))).toEqual([b, a]);
    expect(await engine.listJobs({ queue: 'smoke-listJobs-none' })).toEqual([]);
    const row = (await engine.listJobs({ queue: 'smoke-listJobs', limit: 1 }))[0];
    expect(row.name).toBe('smoke-lj-b');
    expect(row.status).toBe('waiting');
  },
// end smoke: listJobs
// smoke: listOauthGrantAudit
  listOauthGrantAudit: async () => {
    // Returns one client's grant-audit rows in append (id) order with parsed documents and Date times; another client's rows and an unknown client are excluded/empty.
    const client = 'smoke-listOauthGrantAudit-client';
    const put = (clientId: string, action: string, revision: number, before: string | null, after: string, ageSeconds: number) => engine.executeRaw(
      `INSERT INTO oauth_grant_audit (client_id, actor, action, revision, before_grant, after_grant, created_at)
       VALUES ($1, 'ops', $2, $3, $4::text::jsonb, $5::text::jsonb, now() - ($6::double precision * interval '1 second'))`,
      [clientId, action, revision, before, after, ageSeconds]);
    await put(client, 'create', 1, null, '{"v":1}', 30);
    await put(client, 'update', 2, '{"v":1}', '{"v":2}', 10);
    await put(`${client}-other`, 'create', 1, null, '{"v":9}', 20);
    const rows = await engine.listOauthGrantAudit(client);
    expect(rows.map((r) => r.action)).toEqual(['create', 'update']);
    expect(rows[0]).toMatchObject({ client_id: client, actor: 'ops', revision: 1, before_grant: null, after_grant: { v: 1 } });
    expect(rows[1].before_grant).toEqual({ v: 1 });
    expect(rows[1].after_grant).toEqual({ v: 2 });
    expect(typeof rows[0].id).toBe('number');
    expect(rows[0].created_at.getTime()).toBeLessThan(rows[1].created_at.getTime());
    expect(await engine.listOauthGrantAudit('smoke-listOauthGrantAudit-none')).toEqual([]);
    await engine.executeRaw(`DELETE FROM oauth_grant_audit WHERE client_id LIKE 'smoke-listOauthGrantAudit-%'`);
  },
// end smoke: listOauthGrantAudit
// smoke: listOwnerCredentialRows
  listOwnerCredentialRows: async () => {
    // Lists a member's live OAuth clients and access tokens, clients before tokens and each kind by byte order of name, with the grant row of each and no secret or token hash; a deleted client, a revoked token, another member's credential and an unbound client are not listed.
    const owner = 'smoke-owner-credentials';
    const secret = 'smoke-secret-hash-value';
    const grant = { scopes: ['read'], permissions: {}, source_grant: 'default', source_id: null, federated_read: null, allowed_operations: null, takes_holders: null };
    try {
      for (const name of ['zed', 'Zed', 'apple']) await engine.insertOauthClient({ client_id: `smoke-oc-${name}`, client_name: name, client_secret_hash: secret, member_id: owner });
      await engine.insertOauthClient({ client_id: 'smoke-oc-gone', client_name: 'gone', member_id: owner, deleted_at: new Date('2026-01-02T03:04:05Z') });
      await engine.insertOauthClient({ client_id: 'smoke-oc-other', client_name: 'other', member_id: 'smoke-other-owner' });
      await engine.insertOauthClient({ client_id: 'smoke-oc-unbound', client_name: 'unbound' });
      for (const name of ['smoke-tok-b', 'Smoke-tok-c', 'smoke-tok-a']) await engine.insertAccessToken({ name, token_hash: `${secret}-${name}`, member_id: owner, ...grant } as never);
      await engine.insertAccessToken({ name: 'smoke-tok-revoked', token_hash: `${secret}-r`, member_id: owner, revoked_at: new Date('2026-01-02T03:04:05Z'), ...grant } as never);
      await engine.insertAccessToken({ name: 'smoke-tok-other', token_hash: `${secret}-o`, member_id: 'smoke-other-owner', ...grant } as never);
      const rows = await engine.listOwnerCredentialRows(owner);
      expect(rows.map(r => `${r.kind}:${r.name}`)).toEqual(['client:Zed', 'client:apple', 'client:zed', 'token:Smoke-tok-c', 'token:smoke-tok-a', 'token:smoke-tok-b']);
      expect(rows[0]!.id).toBe('smoke-oc-Zed');
      expect(rows[0]!.row).toMatchObject({ client_id: 'smoke-oc-Zed', member_id: owner, client_name: 'Zed' });
      expect(rows[3]!.row).toMatchObject({ scopes: ['read'] });
      expect(JSON.stringify(rows)).not.toContain(secret);
      expect(await engine.listOwnerCredentialRows('smoke-owner-nobody')).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM oauth_clients WHERE client_id LIKE 'smoke-oc-%'`);
      await engine.executeRaw(`DELETE FROM access_tokens WHERE name LIKE 'smoke-tok-%' OR name LIKE 'Smoke-tok-%'`);
    }
  },
// end smoke: listOwnerCredentialRows
// smoke: listParkedGroupRows
  listParkedGroupRows: async () => {
    // Groups the parked Git targets of failed targets_parked effects by source, target error code and former binding (null while the effect's worktree is still the source's binding, binding_changed when the source has since moved to another worktree, source_replaced when the source was recreated), counting effects and targets and naming the smallest rule and the requests; an effect that is settled or not parked is not counted.
    const src = 'smoke-parkedgroups';
    const wt = '00000000-0000-4000-8000-0000000f0002';
    const moved = '00000000-0000-4000-8000-0000000f0003';
    const q = <T = unknown>(sql: string, params?: unknown[]) => engine.executeRaw<T>(sql, params);
    try {
      await engine.insertSource({ id: src, name: src, local_path: null, config: {} });
      const inc = (await q<{ i: string }>(`SELECT incarnation::text AS i FROM sources WHERE id = $1`, [src]))[0]!.i;
      for (const id of [wt, moved]) await q(`INSERT INTO persistence_worktrees (id) VALUES ($1::uuid)`, [id]);
      await q(`INSERT INTO persistence_source_bindings (source_id, source_incarnation, worktree_id) VALUES ($1, $2::uuid, $3::uuid)`, [src, inc, wt]);
      const effect = async (n: number, worktree: string, incarnation: string, state: string, code: string, data: Record<string, unknown>) => {
        const request = `00000000-0000-4000-8000-0000000f030${n}`;
        await q(`INSERT INTO persistence_requests (id, principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, worktree_id, digest, authority, intent_bytes, terminal_reservation)
          VALUES ($1::uuid, 'application', 'smoke-parkedgroups', $1::uuid, 'put_page', $2, $3::uuid, $4, $5::uuid, 'd', '{}'::jsonb, 0, 0)`, [request, src, incarnation, `smoke/parkedgroups/p${n}`, worktree]);
        await q(`INSERT INTO persistence_effects (request_id, kind, data, state, source_id, source_incarnation, worktree_id, error_code) VALUES ($1::uuid, 'git', $2::jsonb, $3, $4, $5::uuid, $6::uuid, $7)`,
          [request, JSON.stringify(data), state, src, incarnation, worktree, code]);
      };
      const parked = (...targets: Array<{ error_code: string; rule?: string }>) => ({ relative_path: 'x.md', parked: targets });
      await effect(1, wt, inc, 'failed', 'targets_parked', parked({ error_code: 'held_by_rule', rule: 'r-1' }, { error_code: 'held_by_rule', rule: 'r-0' }));
      await effect(2, moved, inc, 'failed', 'targets_parked', parked({ error_code: 'secret_found' }));
      await effect(3, moved, '00000000-0000-4000-8000-0000000f00aa', 'failed', 'targets_parked', parked({ error_code: 'secret_found' }));
      await effect(4, wt, inc, 'failed', 'targets_parked', { ...parked({ error_code: 'held_by_rule', rule: 'r-9' }), settled: true });
      await effect(5, wt, inc, 'queued', 'targets_parked', parked({ error_code: 'held_by_rule', rule: 'r-8' }));
      await effect(6, wt, inc, 'failed', 'other_failure', parked({ error_code: 'held_by_rule', rule: 'r-7' }));
      const rows = await engine.listParkedGroupRows([src]);
      expect(rows.map(r => ({ code: r.code, former: r.former, effects: r.effects, targets: r.targets, rule: r.rule, worktree_ids: r.worktree_ids, current: r.current_worktree_id, requests: r.requests }))).toEqual([
        { code: 'held_by_rule', former: null, effects: 1, targets: 2, rule: 'r-0', worktree_ids: [wt], current: wt, requests: ['00000000-0000-4000-8000-0000000f0301'] },
        { code: 'secret_found', former: 'binding_changed', effects: 1, targets: 1, rule: null, worktree_ids: [moved], current: wt, requests: ['00000000-0000-4000-8000-0000000f0302'] },
        { code: 'secret_found', former: 'source_replaced', effects: 1, targets: 1, rule: null, worktree_ids: [moved], current: wt, requests: ['00000000-0000-4000-8000-0000000f0303'] }]);
      expect(rows.every(r => r.source_id === src)).toBe(true);
      expect((await engine.listParkedGroupRows(null)).filter(r => r.source_id === src).length).toBe(3);
      expect(await engine.listParkedGroupRows(['smoke-parkedgroups-none'])).toEqual([]);
    } finally {
      await q(`DELETE FROM persistence_effects WHERE source_id = 'smoke-parkedgroups'`);
      await q(`DELETE FROM persistence_requests WHERE principal_id = 'smoke-parkedgroups'`);
      await q(`DELETE FROM persistence_source_bindings WHERE source_id = 'smoke-parkedgroups'`);
      await q(`DELETE FROM persistence_worktrees WHERE id IN ('00000000-0000-4000-8000-0000000f0002'::uuid, '00000000-0000-4000-8000-0000000f0003'::uuid)`);
      await q(`DELETE FROM sources WHERE id = 'smoke-parkedgroups'`);
    }
  },
// end smoke: listParkedGroupRows
// smoke: listPendingGitEffectPaths
  listPendingGitEffectPaths: async () => {
    // Lists the queued and running Git effects that name a relative path with their source's local path and the host's checkout path of their worktree (null when the effect names none, or the host does not bind it); a committed effect, a non-Git effect and a Git effect with no relative path are not listed.
    const src = 'smoke-pendinggit';
    const host = '00000000-0000-4000-8000-0000000a1001';
    const peer = '00000000-0000-4000-8000-0000000a1009';
    const wt = '00000000-0000-4000-8000-0000000a1002';
    const q = <T = unknown>(sql: string, params?: unknown[]) => engine.executeRaw<T>(sql, params);
    try {
      await engine.insertSource({ id: src, name: src, local_path: '/smoke/pendinggit/source', config: {} });
      const inc = (await q<{ i: string }>(`SELECT incarnation::text AS i FROM sources WHERE id = $1`, [src]))[0]!.i;
      await q(`INSERT INTO persistence_worktrees (id) VALUES ($1::uuid)`, [wt]);
      await q(`INSERT INTO persistence_host_bindings (worktree_id, host_id, local_path, coordination_path) VALUES ($1::uuid, $2::uuid, '/smoke/pendinggit/checkout', '/smoke/pendinggit/coord')`, [wt, host]);
      const effect = async (n: number, kind: string, state: string, worktree: string | null, data: Record<string, unknown>) => {
        const request = `00000000-0000-4000-8000-0000000a130${n}`;
        await q(`INSERT INTO persistence_requests (id, principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation)
          VALUES ($1::uuid, 'application', 'smoke-pendinggit', $1::uuid, 'put_page', $2, $3::uuid, $4, 'd', '{}'::jsonb, 0, 0)`, [request, src, inc, `smoke/pendinggit/p${n}`]);
        await q(`INSERT INTO persistence_effects (request_id, kind, data, state, source_id, source_incarnation, worktree_id) VALUES ($1::uuid, $2, $3::jsonb, $4, $5, $6::uuid, $7::uuid)`,
          [request, kind, JSON.stringify(data), state, src, inc, worktree]);
      };
      await effect(1, 'git', 'queued', wt, { relative_path: 'smoke/pendinggit/queued.md' });
      await effect(2, 'git', 'running', null, { relative_path: 'smoke/pendinggit/running.md' });
      await effect(3, 'git', 'committed', wt, { relative_path: 'smoke/pendinggit/committed.md' });
      await effect(4, 'embedding', 'queued', wt, { relative_path: 'smoke/pendinggit/embedding.md' });
      await effect(5, 'git', 'queued', wt, { note: 'no relative path' });
      const mine = (rows: Array<{ rel: string; source_path: string | null; worktree_path: string | null }>) => rows.filter(r => r.rel.startsWith('smoke/pendinggit/')).sort((a, b) => a.rel.localeCompare(b.rel));
      expect(mine(await engine.listPendingGitEffectPaths(host))).toEqual([
        { rel: 'smoke/pendinggit/queued.md', source_path: '/smoke/pendinggit/source', worktree_path: '/smoke/pendinggit/checkout' },
        { rel: 'smoke/pendinggit/running.md', source_path: '/smoke/pendinggit/source', worktree_path: null }]);
      expect(mine(await engine.listPendingGitEffectPaths(peer)).map(r => r.worktree_path)).toEqual([null, null]);
      expect(mine(await engine.listPendingGitEffectPaths(null)).map(r => r.rel)).toEqual(['smoke/pendinggit/queued.md', 'smoke/pendinggit/running.md']);
    } finally {
      await q(`DELETE FROM persistence_effects WHERE source_id = 'smoke-pendinggit'`);
      await q(`DELETE FROM persistence_requests WHERE principal_id = 'smoke-pendinggit'`);
      await q(`DELETE FROM persistence_host_bindings WHERE worktree_id = '00000000-0000-4000-8000-0000000a1002'::uuid`);
      await q(`DELETE FROM persistence_worktrees WHERE id = '00000000-0000-4000-8000-0000000a1002'::uuid`);
      await q(`DELETE FROM sources WHERE id = 'smoke-pendinggit'`);
    }
  },
// end smoke: listPendingGitEffectPaths
// smoke: listSubagentPutPageSlugs
  listSubagentPutPageSlugs: async () => {
    // The distinct slugs of the jobs' completed brain_put_page calls come back in byte order (also from a double-encoded input), a slugless call as null last; failed, pending, other-tool and other-job calls stay out.
    const job = async () => Number((await engine.executeRaw<{ id: number }>(
      `INSERT INTO minion_jobs (submission_authority, name, status) VALUES ('{}'::jsonb, 'smoke-lspps', 'completed') RETURNING id`))[0]!.id);
    const a = await job();
    const b = await job();
    const c = await job();
    let n = 0;
    const tool = (jobId: number, name: string, status: string, input: string) =>
      engine.executeRaw(
        `INSERT INTO subagent_tool_executions (job_id, message_idx, tool_use_id, tool_name, input, status, ordinal) VALUES ($1, 1, 'toolu_smoke', $2, $3::text::jsonb, $4, $5)`,
        [jobId, name, input, status, n++]);
    const put = (jobId: number, input: unknown, status = 'complete', name = 'brain_put_page') => tool(jobId, name, status, JSON.stringify(input));
    await put(a, { slug: 'notes/b' });
    await put(a, { slug: 'notes/a' });
    await put(a, { slug: 'notes/b' });
    await put(a, { slug: 'Notes/Z' });
    await put(a, { content: 'no slug' });
    await put(a, { slug: 'notes/failed' }, 'failed');
    await put(a, { slug: 'notes/pending' }, 'pending');
    await put(a, { slug: 'notes/read' }, 'complete', 'brain_get_page');
    await tool(a, 'brain_put_page', 'complete', JSON.stringify(JSON.stringify({ slug: 'notes/double' })));
    await put(b, { slug: 'notes/other-job' });
    expect(await engine.listSubagentPutPageSlugs([a])).toEqual(['Notes/Z', 'notes/a', 'notes/b', 'notes/double', null]);
    expect(await engine.listSubagentPutPageSlugs([a, b])).toEqual(['Notes/Z', 'notes/a', 'notes/b', 'notes/double', 'notes/other-job', null]);
    expect(await engine.listSubagentPutPageSlugs([c])).toEqual([]);
    expect(await engine.listSubagentPutPageSlugs([])).toEqual([]);
  },
// end smoke: listSubagentPutPageSlugs
// smoke: listSubagentPutPageWrites
  listSubagentPutPageWrites: async () => {
    // Each completed brain_put_page call of the jobs comes back in call-row order with its job, slug (null when none) and start time; failed, other-tool and other-job calls stay out.
    const job = async () => Number((await engine.executeRaw<{ id: number }>(
      `INSERT INTO minion_jobs (submission_authority, name, status) VALUES ('{}'::jsonb, 'smoke-lsppw', 'completed') RETURNING id`))[0]!.id);
    const a = await job();
    const b = await job();
    const c = await job();
    let n = 0;
    const tool = (jobId: number, name: string, status: string, input: unknown, at: string | null) =>
      engine.executeRaw(
        `INSERT INTO subagent_tool_executions (job_id, message_idx, tool_use_id, tool_name, input, status, ordinal, started_at) VALUES ($1, 1, 'toolu_smoke', $2, $3::text::jsonb, $4, $5, $6::timestamptz)`,
        [jobId, name, JSON.stringify(input), status, n++, at]);
    await tool(a, 'brain_put_page', 'complete', { slug: 'notes/z' }, '2097-01-03T00:00:00Z');
    await tool(a, 'brain_put_page', 'complete', { slug: 'notes/a' }, '2097-01-01T00:00:00Z');
    await tool(a, 'brain_put_page', 'complete', { content: 'no slug' }, '2097-01-02T00:00:00Z');
    await tool(a, 'brain_put_page', 'failed', { slug: 'notes/failed' }, '2097-01-04T00:00:00Z');
    await tool(a, 'brain_get_page', 'complete', { slug: 'notes/read' }, '2097-01-05T00:00:00Z');
    await tool(b, 'brain_put_page', 'complete', { slug: 'notes/b' }, '2097-02-01T00:00:00Z');
    const rows = await engine.listSubagentPutPageWrites([b, a]);
    expect(rows.map((r) => [r.job_id, r.slug])).toEqual([[a, 'notes/z'], [a, 'notes/a'], [a, null], [b, 'notes/b']]);
    expect(rows.map((r) => new Date(r.started_at).toISOString())).toEqual([
      '2097-01-03T00:00:00.000Z', '2097-01-01T00:00:00.000Z', '2097-01-02T00:00:00.000Z', '2097-02-01T00:00:00.000Z',
    ]);
    expect((await engine.listSubagentPutPageWrites([b])).map((r) => r.slug)).toEqual(['notes/b']);
    expect(await engine.listSubagentPutPageWrites([c])).toEqual([]);
    expect(await engine.listSubagentPutPageWrites([])).toEqual([]);
  },
// end smoke: listSubagentPutPageWrites
// smoke: listSubagentRetainedPutPages
  listSubagentRetainedPutPages: async () => {
    // Completed brain_put_page calls whose output state is committed come back in call-row order with the job's idempotency key, input and output; other states, failed calls and other jobs stay out.
    const job = async (key: string | null) => Number((await engine.executeRaw<{ id: number }>(
      `INSERT INTO minion_jobs (submission_authority, name, status, idempotency_key) VALUES ('{}'::jsonb, 'smoke-lsrpp', 'completed', $1) RETURNING id`, [key]))[0]!.id);
    const a = await job('smoke-lsrpp-key-a');
    const b = await job(null);
    const c = await job('smoke-lsrpp-key-c');
    let n = 0;
    const tool = (jobId: number, status: string, input: unknown, output: unknown, name = 'brain_put_page') =>
      engine.executeRaw(
        `INSERT INTO subagent_tool_executions (job_id, message_idx, tool_use_id, tool_name, input, status, output, ordinal, started_at) VALUES ($1, 1, 'toolu_smoke', $2, $3::text::jsonb, $4, $5::text::jsonb, $6, '2097-01-01T00:00:00Z')`,
        [jobId, name, JSON.stringify(input), status, JSON.stringify(output), n++]);
    await tool(a, 'complete', { slug: 'notes/one' }, { state: 'committed', slug: 'notes/one' });
    await tool(a, 'complete', { slug: 'notes/staged' }, { state: 'staged' });
    await tool(a, 'complete', { slug: 'notes/two' }, { state: 'committed', slug: 'notes/two' });
    await tool(a, 'failed', { slug: 'notes/failed' }, { state: 'committed' });
    await tool(a, 'complete', { slug: 'notes/read' }, { state: 'committed' }, 'brain_get_page');
    await tool(b, 'complete', { slug: 'notes/keyless' }, { state: 'committed' });
    const rows = await engine.listSubagentRetainedPutPages([b, a]);
    expect(rows.map((r) => [r.job_id, r.job_key, r.output])).toEqual([
      [a, 'smoke-lsrpp-key-a', { state: 'committed', slug: 'notes/one' }],
      [a, 'smoke-lsrpp-key-a', { state: 'committed', slug: 'notes/two' }],
      [b, null, { state: 'committed' }],
    ]);
    expect(rows.map((r) => r.input)).toEqual([{ slug: 'notes/one' }, { slug: 'notes/two' }, { slug: 'notes/keyless' }]);
    expect(rows[0]!.started_at).toEqual(new Date('2097-01-01T00:00:00Z'));
    expect(await engine.listSubagentRetainedPutPages([c])).toEqual([]);
    expect(await engine.listSubagentRetainedPutPages([])).toEqual([]);
  },
// end smoke: listSubagentRetainedPutPages
// smoke: listSubagentStagedPages
  listSubagentStagedPages: async () => {
    // Per output slug the last completed staged brain_put_page wins (output content, else input content), slugs in byte order with a slugless one last; non-staged, failed and other-job calls stay out.
    const job = async () => Number((await engine.executeRaw<{ id: number }>(
      `INSERT INTO minion_jobs (submission_authority, name, status) VALUES ('{}'::jsonb, 'smoke-lssp', 'completed') RETURNING id`))[0]!.id);
    const a = await job();
    const b = await job();
    let n = 0;
    const tool = (jobId: number, input: unknown, output: unknown, status = 'complete', name = 'brain_put_page') =>
      engine.executeRaw(
        `INSERT INTO subagent_tool_executions (job_id, message_idx, tool_use_id, tool_name, input, status, output, ordinal) VALUES ($1, 1, 'toolu_smoke', $2, $3::text::jsonb, $4, $5::text::jsonb, $6)`,
        [jobId, name, JSON.stringify(input), status, output === null ? null : JSON.stringify(output), n++]);
    const staged = (slug: string | null, content?: string) => ({ status: 'staged', ...(slug === null ? {} : { slug }), ...(content === undefined ? {} : { content }) });
    await tool(a, { slug: 'notes/b', content: 'b input 1' }, staged('notes/b', 'b output 1'));
    await tool(a, { slug: 'notes/a', content: 'a input' }, staged('notes/a'));
    await tool(a, { slug: 'notes/b', content: 'b input 2' }, staged('notes/b', 'b output 2'));
    await tool(a, { slug: 'Notes/Z', content: 'z input' }, staged('Notes/Z', 'z output'));
    await tool(a, { slug: 'notes/c', content: 'c input' }, { status: 'ok', slug: 'notes/c', content: 'written' });
    await tool(a, { slug: 'notes/b', content: 'b input 3' }, staged('notes/b'));
    await tool(a, { slug: 'notes/gone', content: 'failed' }, null, 'failed');
    await tool(a, { slug: 'notes/read', content: 'read' }, staged('notes/read', 'a read'), 'complete', 'brain_get_page');
    await tool(a, { content: 'no slug' }, staged(null, 'slugless output'));
    await tool(b, { slug: 'notes/b', content: 'other job' }, staged('notes/b', 'b of the other job'));
    expect(await engine.listSubagentStagedPages(a)).toEqual([
      { slug: 'Notes/Z', content: 'z output' }, { slug: 'notes/a', content: 'a input' }, { slug: 'notes/b', content: 'b input 3' },
      { slug: null, content: 'slugless output' },
    ]);
    expect(await engine.listSubagentStagedPages(b)).toEqual([{ slug: 'notes/b', content: 'b of the other job' }]);
    expect(await engine.listSubagentStagedPages(b + 100_000)).toEqual([]);
  },
// end smoke: listSubagentStagedPages
// smoke: listSubagentTimelineAppendCalls
  listSubagentTimelineAppendCalls: async () => {
    // brain_add_timeline_entry calls join to committed, ok add_timeline_entry requests of the asked source in call-row order, matching a double-encoded input too; skipped, failed, queued, other-source, other-operation, unknown-request and other-tool calls stay out.
    const src = 'smoke-lstac-src';
    const rid = (n: number) => `5e000000-0000-4000-8000-0000000b09${String(n).padStart(2, '0')}`;
    const job = async () => Number((await engine.executeRaw<{ id: number }>(
      `INSERT INTO minion_jobs (submission_authority, name, status) VALUES ('{}'::jsonb, 'smoke-lstac', 'completed') RETURNING id`))[0]!.id);
    const a = await job();
    const b = await job();
    try {
      const request = (n: number, slug: string, opts: { source?: string; operation?: string; state?: string; outcome?: unknown } = {}) =>
        engine.executeRaw(
          `INSERT INTO persistence_requests (principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, state, outcome, intent_bytes, terminal_reservation)
           VALUES ('application', 'smoke-lstac', $1::uuid, $2, $3, $4::uuid, $5, 'smoke', '{}'::jsonb, $6, $7::text::jsonb, 1, 1)`,
          [rid(n), opts.operation ?? 'add_timeline_entry', opts.source ?? src, '5e000000-0000-4000-8000-0000000b0999', slug,
            opts.state ?? 'committed', JSON.stringify('outcome' in opts ? opts.outcome : { status: 'ok' })]);
      await request(1, 'notes/one');
      await request(2, 'notes/two');
      await request(3, 'notes/skipped', { outcome: { status: 'skipped' } });
      await request(4, 'notes/failed', { state: 'failed', outcome: null });
      await request(5, 'notes/queued', { state: 'queued', outcome: null });
      await request(6, 'notes/other-source', { source: 'smoke-lstac-other' });
      await request(7, 'notes/put', { operation: 'put_page' });
      await request(8, 'notes/double');
      let n = 0;
      const call = (jobId: number, input: string, name = 'brain_add_timeline_entry') =>
        engine.executeRaw(
          `INSERT INTO subagent_tool_executions (job_id, message_idx, tool_use_id, tool_name, input, status, ordinal) VALUES ($1, 1, 'toolu_smoke', $2, $3::text::jsonb, 'complete', $4)`,
          [jobId, name, input, n++]);
      const entry = (k: number, slug: string, extra: Record<string, unknown> = {}) => JSON.stringify({ slug, summary: `entry ${k}`, request_id: rid(k), ...extra });
      await call(a, entry(2, 'notes/two', { detail: 'later request first' }));
      await call(a, entry(1, 'notes/one'));
      await call(a, entry(3, 'notes/skipped'));
      await call(a, entry(4, 'notes/failed'));
      await call(a, entry(5, 'notes/queued'));
      await call(a, entry(6, 'notes/other-source'));
      await call(a, entry(7, 'notes/put'));
      await call(a, JSON.stringify(JSON.stringify({ slug: 'notes/double', request_id: rid(8) })));
      await call(a, JSON.stringify({ slug: 'notes/none', summary: 'no request id' }));
      await call(a, entry(9, 'notes/unknown-request'));
      await call(a, entry(2, 'notes/two'), 'brain_put_page');
      await call(b, entry(1, 'notes/one', { summary: 'another job' }));
      const view = (rows: Array<{ request_id: string; slug: string; input: unknown }>) => rows.map((r) => [r.request_id, r.slug]);
      const rowsA = await engine.listSubagentTimelineAppendCalls([a], src);
      expect(view(rowsA)).toEqual([[rid(2), 'notes/two'], [rid(1), 'notes/one'], [rid(8), 'notes/double']]);
      expect(rowsA[0]!.input).toEqual({ slug: 'notes/two', summary: 'entry 2', request_id: rid(2), detail: 'later request first' });
      expect(view(await engine.listSubagentTimelineAppendCalls([a, b], src))).toEqual([
        [rid(2), 'notes/two'], [rid(1), 'notes/one'], [rid(8), 'notes/double'], [rid(1), 'notes/one'],
      ]);
      expect(view(await engine.listSubagentTimelineAppendCalls([a], 'smoke-lstac-other'))).toEqual([[rid(6), 'notes/other-source']]);
      expect(await engine.listSubagentTimelineAppendCalls([a], 'smoke-lstac-nope')).toEqual([]);
      expect(await engine.listSubagentTimelineAppendCalls([], src)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_requests WHERE principal_id = 'smoke-lstac'`);
    }
  },
// end smoke: listSubagentTimelineAppendCalls
// smoke: listWakeCrons
  listWakeCrons: async () => {
    // Registered crons list in byte order of name, each with its newest run's status and time (a later row wins a tie, none gives nulls); filtered to own names.
    const names = ['smoke-lwc.b', 'smoke-lwc-a', 'smoke-lwc.a', 'smoke-lwc.none'];
    try {
      for (const n of names) await engine.executeRaw('INSERT INTO wake_crons (name) VALUES ($1)', [n]);
      const run = (n: string, status: string, at: string) =>
        engine.executeRaw('INSERT INTO wake_cron_runs (name, status, finished_at) VALUES ($1, $2, $3::timestamptz)', [n, status, at]);
      await run('smoke-lwc.a', 'ok', '2097-01-01T00:00:00Z');
      await run('smoke-lwc.a', 'failed', '2097-01-02T00:00:00Z');
      await run('smoke-lwc.b', 'ok', '2097-03-01T00:00:00Z');
      await run('smoke-lwc.b', 'failed', '2097-03-01T00:00:00Z');
      await run('smoke-lwc.unregistered', 'ok', '2097-05-01T00:00:00Z');
      const listed = (await engine.listWakeCrons()).filter((c) => c.name.startsWith('smoke-lwc'));
      expect(listed.map((c) => c.name)).toEqual(['smoke-lwc-a', 'smoke-lwc.a', 'smoke-lwc.b', 'smoke-lwc.none']);
      expect(listed.map((c) => c.last_status)).toEqual([null, 'failed', 'failed', null]);
      expect(listed[1]!.last_finished_at).toEqual(new Date('2097-01-02T00:00:00Z'));
      expect(listed[2]!.last_finished_at).toEqual(new Date('2097-03-01T00:00:00Z'));
      expect(listed[0]!.last_finished_at).toBeNull();
      expect(listed.every((c) => c.created_at instanceof Date)).toBe(true);
    } finally {
      await engine.executeRaw(`DELETE FROM wake_cron_runs WHERE name LIKE 'smoke-lwc%'`);
      await engine.executeRaw(`DELETE FROM wake_crons WHERE name LIKE 'smoke-lwc%'`);
    }
  },
// end smoke: listWakeCrons
// smoke: listWorldFactsFromPrivateSources
  listWorldFactsFromPrivateSources: async () => {
    // Active world facts held by (or extracted from) a private page come back in id order with a readable flag; facts of open pages, private facts, expired facts, other sources and ids outside the filter stay out.
    const slug = (n: string) => `smoke/listworldfactsfromprivatesources/${n}`;
    await engine.putPage(slug('open'), { type: 'note', title: 'Open', compiled_truth: 'x' });
    await engine.putPage(slug('private'), { type: 'note', title: 'Private', compiled_truth: 'x', frontmatter: { visibility: 'private' } });
    await engine.putPage(slug('readers'), { type: 'note', title: 'Readers', compiled_truth: 'x', frontmatter: { readable_by: ['someone'] } });
    let row = 0;
    const held = async (n: string, extra: Record<string, unknown> = {}) =>
      Number((await engine.insertFacts(
        [{ fact: `held by ${n}`, entity_slug: null, kind: 'fact', visibility: 'world', source: 'fence', embedding: null, row_num: ++row, source_markdown_slug: slug(n), ...extra }],
        { source_id: 'default' })).ids[0]);
    const open = await held('open');
    const priv = await held('private');
    const priv2 = await held('private');
    const expired = await held('private');
    await engine.executeRaw(`UPDATE facts SET expired_at = now() WHERE id = $1`, [expired]);
    const privateVisibility = await held('private', { visibility: 'private' });
    const readers = await held('readers');
    const mine = [open, priv, priv2, expired, privateVisibility, readers];
    const view = async (ids: number[] | null, sources = ['default']) =>
      (await engine.listWorldFactsFromPrivateSources(sources, ids)).map((r) => ({ ...r, id: Number(r.id) })).filter((r) => mine.includes(r.id));
    const all = await view(null);
    expect(all.map((r) => r.id)).toEqual([priv, priv2, readers]);
    expect(all.map((r) => r.readable)).toEqual([false, false, true]);
    expect(all[0]).toMatchObject({ source_id: 'default', source_markdown_slug: slug('private'), row_num: expect.any(Number) as number });
    expect((await view([readers, open, priv2])).map((r) => r.id)).toEqual([priv2, readers]);
    expect(await view([])).toEqual([]);
    expect(await view(null, [])).toEqual([]);
    expect(await view(null, ['smoke-lwfps-other-source'])).toEqual([]);
  },
// end smoke: listWorldFactsFromPrivateSources
// smoke: lowerTrustTier
  lowerTrustTier: async () => {
    // Rows ranked above the target tier are lowered to it and stamped with the write origin, and their ids come back; rows already at or below it, rows outside the list and an empty list change nothing, and an unknown tier is refused.
    const at = (text: string, tier: 'user_confirmed' | 'tool_observed' | 'external_untrusted') =>
      engine.transaction(async (tx) => {
        await tx.applyTransactionSettings(['gbrain.write_trust_tier', 'gbrain.write_trust_promotion', 'gbrain.write_origin'], [tier, tier, JSON.stringify({ channel: tier })]);
        return Number((await tx.insertFact({ fact: `lowerTrustTier ${text}`, entity_slug: null, visibility: 'private', source: 'smoke', embedding: null }, { source_id: 'default' })).id);
      });
    const top = await at('top', 'user_confirmed');
    const mid = await at('mid', 'tool_observed');
    const low = await at('low', 'external_untrusted');
    const unlisted = await at('unlisted', 'user_confirmed');
    const read = async (id: number) =>
      (await engine.executeRaw<{ trust_tier: string; write_origin: Record<string, unknown> | null }>(`SELECT trust_tier, write_origin FROM facts WHERE id = $1`, [id]))[0]!;
    const origin = { channel: 'smoke-lowerTrustTier' };
    expect((await engine.lowerTrustTier('facts', [top, mid, low], 'agent_written', origin)).sort((a, b) => a - b)).toEqual([top, mid]);
    expect(await read(top)).toEqual({ trust_tier: 'agent_written', write_origin: origin });
    expect(await read(mid)).toEqual({ trust_tier: 'agent_written', write_origin: origin });
    expect((await read(low)).trust_tier).toBe('external_untrusted');
    expect((await read(unlisted)).trust_tier).toBe('user_confirmed');
    expect(await engine.lowerTrustTier('facts', [top, mid, low], 'agent_written', origin)).toEqual([]);
    expect(await engine.lowerTrustTier('facts', [], 'agent_written', origin)).toEqual([]);
    expect(await engine.lowerTrustTier('facts', [unlisted], 'unknown', null)).toEqual([unlisted]);
    expect(await read(unlisted)).toEqual({ trust_tier: 'unknown', write_origin: null });
    await expect(engine.lowerTrustTier('facts', [unlisted], 'not-a-tier' as Parameters<PGLiteEngine['lowerTrustTier']>[2], null)).rejects.toThrow(/unknown trust tier/);
  },
// end smoke: lowerTrustTier
// smoke: markSpendUsageUnknown
  markSpendUsageUnknown: async () => {
    // A pending or expired hold takes the unknown-usage reason and the call says true; a settled hold keeps its row untouched and a missing id says false.
    const ids = {
      pending: '5e000000-0000-4000-8000-0000000b0901',
      expired: '5e000000-0000-4000-8000-0000000b0902',
      settled: '5e000000-0000-4000-8000-0000000b0903',
      missing: '5e000000-0000-4000-8000-0000000b0904',
    };
    try {
      for (const status of ['pending', 'expired', 'settled'] as const) {
        await engine.executeRaw(
          `INSERT INTO mcp_spend_reservations (reservation_id, client_id, estimated_cents, model, provider, status, expires_at)
           VALUES ($1, 'smoke-msuu-client', 5, 'm', 'p', $2, now() + interval '1 hour')`, [ids[status], status]);
      }
      expect(await engine.markSpendUsageUnknown(ids.pending, 'no usage reported')).toBe(true);
      expect(await engine.markSpendUsageUnknown(ids.expired, 'timed out')).toBe(true);
      expect(await engine.markSpendUsageUnknown(ids.settled, 'too late')).toBe(false);
      expect(await engine.markSpendUsageUnknown(ids.missing, 'none')).toBe(false);
      const rows = await engine.executeRaw<{ status: string; usage_unknown_reason: string | null }>(
        `SELECT status, usage_unknown_reason FROM mcp_spend_reservations WHERE client_id = 'smoke-msuu-client' ORDER BY status`);
      expect(rows).toEqual([
        { status: 'expired', usage_unknown_reason: 'timed out' },
        { status: 'pending', usage_unknown_reason: 'no usage reported' },
        { status: 'settled', usage_unknown_reason: null },
      ]);
      expect(await engine.markSpendUsageUnknown(ids.pending, 'second reason')).toBe(true);
      const again = await engine.executeRaw<{ usage_unknown_reason: string | null }>(
        `SELECT usage_unknown_reason FROM mcp_spend_reservations WHERE reservation_id = $1`, [ids.pending]);
      expect(again).toEqual([{ usage_unknown_reason: 'second reason' }]);
    } finally {
      await engine.executeRaw(`DELETE FROM mcp_spend_reservations WHERE client_id = 'smoke-msuu-client'`);
    }
  },
// end smoke: markSpendUsageUnknown
// smoke: openWakeWatch
  openWakeWatch: async () => {
    // Opening a watch returns its new id and stores the open row; reopening the same wake user and subscription id returns the same id with the expiry moved, and a malformed event is refused.
    const watch: Parameters<PGLiteEngine['openWakeWatch']>[0] = {
      event: 'gbrain.cron.finished', target: 'smoke-oww-cron', targetRef: null, principalKind: 'oauth_client',
      principalId: 'smoke-oww-client', memberId: null, wakeUser: 'a1'.repeat(16), wsSubscriptionId: 'smoke-oww-sub',
      expiresAt: '2097-01-01T00:00:00Z',
    };
    try {
      const id = await engine.openWakeWatch(watch);
      expect(typeof id).toBe('number');
      const again = await engine.openWakeWatch({ ...watch, expiresAt: '2098-01-01T00:00:00Z' });
      expect(again).toBe(id);
      const rows = await engine.executeRaw<{ id: number | string; state: string; target: string; principal_id: string; attempts: number; expires_at: Date }>(
        `SELECT id, state, target, principal_id, attempts, expires_at FROM wake_subscriptions WHERE ws_subscription_id = 'smoke-oww-sub'`);
      expect(rows.map((r) => ({ id: Number(r.id), state: r.state, target: r.target, principal_id: r.principal_id, attempts: Number(r.attempts) })))
        .toEqual([{ id, state: 'open', target: 'smoke-oww-cron', principal_id: 'smoke-oww-client', attempts: 0 }]);
      expect(rows[0]!.expires_at).toEqual(new Date('2098-01-01T00:00:00Z'));
      const other = await engine.openWakeWatch({ ...watch, wsSubscriptionId: 'smoke-oww-sub-2' });
      expect(other).toBeGreaterThan(id);
      await expect(engine.openWakeWatch({ ...watch, event: 'Not An Event', wsSubscriptionId: 'smoke-oww-sub-3' })).rejects.toThrow();
    } finally {
      await engine.executeRaw(`UPDATE wake_subscriptions SET state = 'ended' WHERE ws_subscription_id LIKE 'smoke-oww-sub%'`);
    }
  },
// end smoke: openWakeWatch
// smoke: promoteDelayedJobs
  promoteDelayedJobs: async () => {
    // A delayed job whose delay passed goes back to waiting with the delay cleared; one still in the future stays delayed.
    const mk = async (delay: string) => Number((await engine.executeRaw<{ id: number }>(
      `INSERT INTO minion_jobs (submission_authority, name, status, delay_until) VALUES ('{}'::jsonb, 'smoke-promoteDelayedJobs', 'delayed', now() + $1::interval) RETURNING id`, [delay]))[0]!.id);
    const due = await mk('-1 minute');
    const later = await mk('1 hour');
    const promoted = await engine.promoteDelayedJobs();
    const mine = promoted.filter(r => Number(r.id) === due || Number(r.id) === later);
    expect(mine.map(r => Number(r.id))).toEqual([due]);
    expect(mine[0]!.status).toBe('waiting');
    expect(mine[0]!.delay_until).toBeNull();
    const rows = await engine.executeRaw<{ id: number; status: string; delay_until: unknown }>(
      `SELECT id, status, delay_until FROM minion_jobs WHERE id = ANY($1::int[]) ORDER BY id`, [[due, later]]);
    expect(rows.map(r => r.status)).toEqual(['waiting', 'delayed']);
    expect(rows[1]!.delay_until).not.toBeNull();
  },
// end smoke: promoteDelayedJobs
// smoke: readAgentClientSpend
  readAgentClientSpend: async () => {
    // Live agent-scoped or tool-bound clients list by name then id in byte order with cap, today's ledger cents, pending hold cents, unknown holds and open subagent jobs; plain, deleted and other clients stay out.
    const c = (id: string) => `smoke-racs-${id}`;
    try {
      // The agent scope needs a complete grant (bound tools, source 'default', job delegation); a tool-bound client needs none.
      const client = (id: string, name: string, scope: string | null, bound: string[] | null, cap: number | null, deleted = false) =>
        engine.executeRaw(
          `INSERT INTO oauth_clients (client_id, client_name, scope, bound_tools, budget_usd_per_day, deleted_at, source_id, bound_source_id, federated_read, delegated_namespace)
           VALUES ($1, $2, $3, $4::text[], $5, ${deleted ? 'now()' : 'NULL'}, $6, $6, $7::text[], $8)`,
          [c(id), name, scope, bound, cap, scope?.split(' ').includes('agent') ? 'default' : null,
            scope?.split(' ').includes('agent') ? ['default'] : [], 'job']);
      await client('b', 'smoke-racs-B', 'read agent', ['get_page'], 2.5);
      await client('a2', 'smoke-racs-A', 'agent', ['get_page'], null);
      await client('a1', 'smoke-racs-A', 'write', ['get_page'], 10);
      await client('plain', 'smoke-racs-0', 'read write agents', null, null);
      await client('gone', 'smoke-racs-1', 'agent', ['get_page'], null, true);
      const log = (id: string, cents: number, ago: string) =>
        engine.executeRaw(`INSERT INTO mcp_spend_log (client_id, operation, spend_cents, created_at) VALUES ($1, 'smoke', $2, now() - $3::interval)`, [c(id), cents, ago]);
      await log('b', 3.5, '0 seconds');
      await log('b', 1.25, '0 seconds');
      await log('b', 99, '3 days');
      const hold = (n: number, id: string, status: string, cents: number, known: boolean) =>
        engine.executeRaw(
          `INSERT INTO mcp_spend_reservations (reservation_id, client_id, estimated_cents, model, provider, status, expires_at, estimate_known)
           VALUES ($1, $2, $3, 'm', 'p', $4, now() + interval '1 hour', $5)`,
          [`5e000000-0000-4000-8000-0000000b091${n}`, c(id), cents, status, known]);
      await hold(1, 'b', 'pending', 10, true);
      await hold(2, 'b', 'expired', 4, false);
      await hold(3, 'b', 'settled', 50, false);
      const job = (id: string, status: string, name = 'subagent') =>
        engine.executeRaw(
          `INSERT INTO minion_jobs (submission_authority, name, status, data) VALUES ('{}'::jsonb, $1, $2, $3::text::jsonb)`,
          [name, status, JSON.stringify({ __owner_client_id: c(id) })]);
      await job('b', 'waiting');
      await job('b', 'active');
      await job('b', 'completed');
      await job('b', 'waiting', 'smoke-racs-not-subagent');
      const rows = (await engine.readAgentClientSpend()).filter((r) => r.client_id.startsWith('smoke-racs-'));
      expect(rows.map((r) => r.client_id)).toEqual([c('a1'), c('a2'), c('b')]);
      expect(rows[0]).toEqual({ client_id: c('a1'), client_name: 'smoke-racs-A', cap_usd_per_day: 10, spent_cents_today: 0, pending_cents: 0, unknown_count: 0, inflight_count: 0 });
      expect(rows[1]).toEqual({ client_id: c('a2'), client_name: 'smoke-racs-A', cap_usd_per_day: null, spent_cents_today: 0, pending_cents: 0, unknown_count: 0, inflight_count: 0 });
      expect(rows[2]).toEqual({ client_id: c('b'), client_name: 'smoke-racs-B', cap_usd_per_day: 2.5, spent_cents_today: 4.75, pending_cents: 14, unknown_count: 1, inflight_count: 2 });
    } finally {
      await engine.executeRaw(`DELETE FROM mcp_spend_reservations WHERE client_id LIKE 'smoke-racs-%'`);
      await engine.executeRaw(`DELETE FROM mcp_spend_log WHERE client_id LIKE 'smoke-racs-%'`);
      await engine.executeRaw(`DELETE FROM oauth_clients WHERE client_id LIKE 'smoke-racs-%'`);
    }
  },
// end smoke: readAgentClientSpend
// smoke: readChronicleDuplicateEvents
  readChronicleDuplicateEvents: async () => {
    // A page with two ledger rows whose older row still names a live event page that the newest extraction no longer produced counts one page and one surplus event, by delta; once the older event page is gone the count returns to where it was.
    const slug = (n: string) => `smoke/readchronicleduplicateevents/${n}`;
    const page = await engine.putPage(slug('page'), { type: 'note', title: 'Chronicle', compiled_truth: 'x' });
    const oldEvent = await engine.putPage(slug('old-event'), { type: 'note', title: 'Old event', compiled_truth: 'old event body' });
    const newEvent = await engine.putPage(slug('new-event'), { type: 'note', title: 'New event', compiled_truth: 'new event body' });
    const hash = async (s: string) => (await engine.executeRaw<{ content_hash: string }>(`SELECT content_hash FROM pages WHERE source_id = 'default' AND slug = $1`, [s]))[0]!.content_hash;
    const before = await engine.readChronicleDuplicateEvents();
    const row = (contentHash: string, version: number, slugs: string[], hashes: string[], decided: string) =>
      engine.executeRaw(
        `INSERT INTO chronicle_page_state (source_id, page_id, content_hash, extractor_version, slug, state, trigger, event_slugs, event_hashes, decided_at, updated_at)
         VALUES ('default', $1, $2, $3, $4, 'extracted', 'auto', $5::text[], $6::text[], $7::timestamptz, $7::timestamptz)`,
        [page.id, contentHash, version, slug('page'), slugs, hashes, decided]);
    try {
      await row('smoke-rcde-old', 1, [slug('old-event')], [await hash(slug('old-event'))], '2026-01-01T00:00:00Z');
      await row('smoke-rcde-new', 2, [slug('new-event')], [await hash(slug('new-event'))], '2026-02-01T00:00:00Z');
      const after = await engine.readChronicleDuplicateEvents();
      expect({ pages: after.pages - before.pages, surplus: after.surplus - before.surplus }).toEqual({ pages: 1, surplus: 1 });
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE id = $1`, [oldEvent.id]);
      const gone = await engine.readChronicleDuplicateEvents();
      expect({ pages: gone.pages - before.pages, surplus: gone.surplus - before.surplus }).toEqual({ pages: 0, surplus: 0 });
      expect(newEvent.id).toBeGreaterThan(0);
    } finally {
      await engine.executeRaw(`DELETE FROM chronicle_page_state WHERE content_hash LIKE 'smoke-rcde-%'`);
    }
  },
// end smoke: readChronicleDuplicateEvents
// smoke: readChronicleLedgerStats
  readChronicleLedgerStats: async () => {
    // Automatic ledger rows move the rollups by delta: pending, 7-day extracted, failed and skipped counts, reasons, priced spend and unpriced calls, plus the 24-hour judge reservations per principal; backfill rows, old rows and older reservations add nothing.
    const slug = 'smoke/readchronicleledgerstats/page';
    const page = await engine.putPage(slug, { type: 'note', title: 'Chronicle', compiled_truth: 'x' });
    const before = await engine.readChronicleLedgerStats();
    expect(before.available).toBe(true);
    let n = 0;
    const state = (st: string, o: { trigger?: string; reason?: string | null; cost?: number | null; unpriced?: boolean; age?: string; attempts?: number; principal?: string } = {}) =>
      engine.executeRaw(
        `INSERT INTO chronicle_page_state (source_id, page_id, content_hash, extractor_version, slug, state, reason, trigger, principal_kind, principal_id, cost_usd, unpriced, attempts, updated_at)
         VALUES ('default', $1, $2, 1, $3, $4, $5, $6, 'oauth_client', $7, $8, $9, $10, now() - $11::interval)`,
        [page.id, `smoke-rcls-${++n}`, slug, st, o.reason ?? null, o.trigger ?? 'auto', o.principal ?? 'smoke-rcls', o.cost ?? null, o.unpriced ?? false, o.attempts ?? 1, o.age ?? '0 seconds']);
    await state('pending');
    await state('pending');
    await state('pending', { trigger: 'backfill' });
    await state('extracted', { cost: 0.25 });
    await state('extracted', { cost: 0.5 });
    await state('extracted', { cost: 9, age: '10 days' });
    await state('extracted', { unpriced: true });
    await state('failed', { reason: 'smoke-rcls-failure', cost: 1 });
    await state('skipped', { reason: 'smoke-rcls-skip' });
    await state('skipped', { reason: 'smoke-rcls-skip' });
    for (const [i, age] of ['1 hour', '2 hours', '3 days'].entries()) {
      await engine.executeRaw(
        `INSERT INTO chronicle_judge_reservations (reserved_at, source_id, page_id, content_hash) VALUES (now() - $1::interval, 'default', $2, $3)`,
        [age, page.id, `smoke-rcls-${i + 1}`]);
    }
    const after = await engine.readChronicleLedgerStats();
    try {
      expect(after.pending - before.pending).toBe(2);
      expect(after.last7d.extracted - before.last7d.extracted).toBe(3);
      expect(after.last7d.failed - before.last7d.failed).toBe(1);
      expect(after.last7d.skipped - before.last7d.skipped).toBe(2);
      expect((after.last7d.reasons['smoke-rcls-skip'] ?? 0) - (before.last7d.reasons['smoke-rcls-skip'] ?? 0)).toBe(2);
      expect(after.last7d.failedReasons['smoke-rcls-failure']).toBe(1);
      expect(after.last7d.failedReasons['smoke-rcls-skip']).toBeUndefined();
      expect(after.spend7d.knownUsd - before.spend7d.knownUsd).toBeCloseTo(1.75, 6);
      expect(after.spend7d.unpricedCalls - before.spend7d.unpricedCalls).toBe(1);
      expect(after.autoCalls24h - before.autoCalls24h).toBe(2);
      const mine = after.principals24h.find((p) => p.principal === 'oauth_client:smoke-rcls');
      expect(mine).toBeDefined();
      expect(mine!.calls).toBe(2);
    } finally {
      await engine.executeRaw(`DELETE FROM chronicle_judge_reservations WHERE content_hash LIKE 'smoke-rcls-%'`);
      await engine.executeRaw(`DELETE FROM chronicle_page_state WHERE content_hash LIKE 'smoke-rcls-%'`);
    }
  },
// end smoke: readChronicleLedgerStats
// smoke: readDriftSchema
  readDriftSchema: async () => {
    // A fully migrated brain has the trust-tier and write-attribution columns, so the provenance scan schema reads current.
    const cols = await engine.executeRaw<{ table_name: string; column_name: string }>(
      `SELECT table_name, column_name FROM information_schema.columns
        WHERE (table_name = 'pages' AND column_name IN ('trust_tier', 'revision_write_request_id'))
           OR (table_name = 'page_versions' AND column_name = 'archived_write_request_id')`);
    expect(cols.map((c) => `${c.table_name}.${c.column_name}`).sort()).toEqual([
      'page_versions.archived_write_request_id', 'pages.revision_write_request_id', 'pages.trust_tier',
    ]);
    expect(await engine.readDriftSchema()).toBe('current');
  },
// end smoke: readDriftSchema
// smoke: readFactLiveVisibility
  readFactLiveVisibility: async () => {
    // A fact's visibility and whether it is unexpired come back for any fact id; an unknown id gives undefined.
    const ins = async (text: string, visibility: 'world' | 'private') =>
      Number((await engine.insertFact({ fact: text, entity_slug: null, visibility, source: 'smoke', embedding: null }, { source_id: 'default' })).id);
    const world = await ins('readFactLiveVisibility world', 'world');
    const priv = await ins('readFactLiveVisibility private', 'private');
    expect(await engine.readFactLiveVisibility(world)).toEqual({ visibility: 'world', live: true });
    expect(await engine.readFactLiveVisibility(priv)).toEqual({ visibility: 'private', live: true });
    expect(await engine.expireFact(world)).toBe(true);
    expect(await engine.readFactLiveVisibility(world)).toEqual({ visibility: 'world', live: false });
    expect(await engine.readFactLiveVisibility(world + priv + 1_000_000)).toBeUndefined();
  },
// end smoke: readFactLiveVisibility
// smoke: readIdentityDowngradeRows
  readIdentityDowngradeRows: async () => {
    // Open identity-downgrade records whose old page is still soft-deleted at the recorded instant come back oldest-recorded first with the live slugs at the new path (null when none); closed, stale and other-source records stay out, and an empty source list gives nothing.
    const slug = (n: string) => `smoke/readidentitydowngraderows/${n}`;
    const ids: number[] = [];
    try {
      const old = async (n: string, to: string, recordedAt: string, extra: Record<string, unknown> = {}) => {
        const page = await engine.putPage(slug(n), { type: 'note', title: n, compiled_truth: 'x', source_path: `${slug(n)}.md` });
        await engine.softDeletePage(slug(n));
        const [d] = await engine.executeRaw<{ deleted_at: string }>(`SELECT deleted_at::text AS deleted_at FROM pages WHERE id = $1`, [page.id]);
        const record = { source_id: 'default', old_slug: slug(n), old_page_id: Number(page.id), old_deleted_at: d!.deleted_at, from: `${slug(n)}.md`, to, recorded_at: recordedAt, ...extra };
        await engine.executeRaw(
          `INSERT INTO op_checkpoints (op, fingerprint, completed_keys, updated_at) VALUES ('sync-identity-downgrade', $1, $2::text::jsonb, now())`, [String(page.id), JSON.stringify([record])]);
        ids.push(Number(page.id));
      };
      await engine.putPage(slug('new'), { type: 'note', title: 'new', compiled_truth: 'x', source_path: `${slug('moved')}.md` });
      await old('first', `${slug('moved')}.md`, '2026-01-02T00:00:00.000Z');
      await old('second', `${slug('never')}.md`, '2026-01-01T00:00:00.000Z');
      await old('closed', `${slug('moved')}.md`, '2026-01-04T00:00:00.000Z', { disposition: { kind: 'closed', at: '2026-01-05T00:00:00.000Z' } });
      await old('stale', `${slug('moved')}.md`, '2026-01-04T00:00:00.000Z', { old_deleted_at: '2000-01-01 00:00:00+00' });
      await old('elsewhere', `${slug('moved')}.md`, '2026-01-04T00:00:00.000Z', { source_id: 'smoke-ridr-other-source' });
      const mine = async (sources: string[] | null) =>
        (await engine.readIdentityDowngradeRows(sources))
          .map((r) => ({ record: (typeof r.record === 'string' ? JSON.parse(r.record) : r.record) as Record<string, unknown>, new_slugs: r.new_slugs }))
          .filter((r) => String(r.record.old_slug).startsWith('smoke/readidentitydowngraderows/'))
          .map((r) => [r.record.old_slug, r.record.source_id, r.new_slugs]);
      expect(await mine(null)).toEqual([[slug('second'), 'default', null], [slug('first'), 'default', [slug('new')]]]);
      expect(await mine(['default'])).toEqual([[slug('second'), 'default', null], [slug('first'), 'default', [slug('new')]]]);
      expect(await mine(['smoke-ridr-other-source'])).toEqual([]);
      expect(await mine([])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = 'sync-identity-downgrade' AND fingerprint = ANY($1::text[])`, [ids.map(String)]);
    }
  },
// end smoke: readIdentityDowngradeRows
// smoke: readKnowledgeRevisionNotNull
  readKnowledgeRevisionNotNull: async () => {
    // The pages table has its knowledge revision column and it is NOT NULL (true, never the absent-column null), matching a direct catalog read.
    const direct = await engine.executeRaw<{ attnotnull: boolean }>(
      `SELECT attnotnull FROM pg_attribute WHERE attrelid = to_regclass('pages') AND attname = 'knowledge_revision' AND NOT attisdropped`);
    expect(direct).toHaveLength(1);
    expect(await engine.readKnowledgeRevisionNotNull()).toBe(direct[0]!.attnotnull);
    expect(typeof (await engine.readKnowledgeRevisionNotNull())).toBe('boolean');
  },
// end smoke: readKnowledgeRevisionNotNull
// smoke: readLivePageTypes
  readLivePageTypes: async () => {
    // Of the asked slugs the live pages of the source come back with their type (once each); a soft-deleted page, an unknown slug and another source are left out, and the remote floor hides a private page that no privacy filter would.
    const slug = (n: string) => `smoke/readlivepagetypes/${n}`;
    await engine.putPage(slug('person'), { type: 'person', title: 'Person', compiled_truth: 'x' });
    await engine.putPage(slug('company'), { type: 'company', title: 'Company', compiled_truth: 'x' });
    await engine.putPage(slug('secret'), { type: 'note', title: 'Secret', compiled_truth: 'x', frontmatter: { visibility: 'private' } });
    await engine.putPage(slug('gone'), { type: 'note', title: 'Gone', compiled_truth: 'x' });
    await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE source_id = 'default' AND slug = $1`, [slug('gone')]);
    const asked = [slug('person'), slug('company'), slug('secret'), slug('gone'), slug('missing')];
    const view = async (privacy: Parameters<PGLiteEngine['readLivePageTypes']>[2], slugs = asked) =>
      (await engine.readLivePageTypes('default', slugs, privacy)).map((r) => `${r.slug}=${r.type}`).sort();
    expect(await view('none')).toEqual([`${slug('company')}=company`, `${slug('person')}=person`, `${slug('secret')}=note`]);
    const floor = await view('floor');
    expect(floor).toContain(`${slug('person')}=person`);
    expect(floor).not.toContain(`${slug('secret')}=note`);
    expect(await view('none', [slug('person'), slug('person')])).toEqual([`${slug('person')}=person`]);
    expect(await view('none', [])).toEqual([]);
    expect(await engine.readLivePageTypes('smoke-rlpt-other-source', asked, 'none')).toEqual([]);
  },
// end smoke: readLivePageTypes
// smoke: readSyncStatusSourceRow
  readSyncStatusSourceRow: async () => {
    // A live source reads back its incarnation, empty sync state (no commit, no drain lock, no pass or withheld record), its config and the Apple Contacts review record stored for it alone; a missing or archived source gives null.
    const id = 'smoke-rsssr';
    try {
      await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ($1, $1, '{"syncEnabled":true}'::jsonb)`, [id]);
      await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ('smoke-rsssr-plain', 'smoke-rsssr-plain')`);
      await engine.writeOpCheckpointKeys('apple-contacts-identity-review', id, ['people-b']);
      const row = await engine.readSyncStatusSourceRow(id);
      const state = await engine.readSourceState(id);
      expect(row).toMatchObject({
        incarnation: String(state!.incarnation), last_commit: null, last_sync_at: null, drain_lock: false, pass_value: null, pass_updated_at: null,
        withheld: null, writeback_failed: null, refresh: null, identity_reviews: ['people-b'], held_deletes: null, config: { syncEnabled: true },
      });
      expect(row!.pass_read_at).toBeInstanceOf(Date);
      expect(await engine.readSyncStatusSourceRow('smoke-rsssr-plain')).toMatchObject({ identity_reviews: null, held_deletes: null });
      expect(await engine.readSyncStatusSourceRow('smoke-rsssr-missing')).toBeNull();
      await engine.executeRaw(`UPDATE sources SET archived = true WHERE id = $1`, [id]);
      expect(await engine.readSyncStatusSourceRow(id)).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = 'apple-contacts-identity-review' AND fingerprint = $1`, [id]);
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, 'smoke-rsssr-plain')`, [id]);
    }
  },
// end smoke: readSyncStatusSourceRow
// smoke: readTakePreimages
  readTakePreimages: async () => {
    // Reads the full before-state of the takes a write deletes (by id or by row number) and of the takes an incoming row would replace, in row order with a gone flag; a take of another page or an unchanged incoming row is out, and a fractional row number is refused.
    const page = await engine.putPage('smoke/readtakepreimages/p', { type: 'note', title: 'P', compiled_truth: 'body' });
    const other = await engine.putPage('smoke/readtakepreimages/other', { type: 'note', title: 'O', compiled_truth: 'body' });
    const pageId = Number(page.id);
    await engine.addTakesBatch([
      { page_id: pageId, row_num: 1, claim: 'smoke first', kind: 'take', holder: 'garry' },
      { page_id: pageId, row_num: 2, claim: 'smoke second', kind: 'bet', holder: 'garry', weight: 0.35 },
      { page_id: pageId, row_num: 3, claim: 'smoke third', kind: 'take', holder: 'garry', weight: 0.7, since_date: '2026-01-10', source: 'meeting' },
      { page_id: Number(other.id), row_num: 1, claim: 'smoke elsewhere', kind: 'take', holder: 'garry' },
    ]);
    const takes = await engine.listTakes({ page_id: pageId, active: true });
    const idOf = (claim: string) => Number(takes.find((t) => t.claim === claim)!.id);
    const incoming = (row_num: number, claim: string, kind = 'take', holder = 'garry') => ({ row_num, claim, kind, holder });
    const byId = await engine.readTakePreimages({ pageId, by: 'id', gone: [idOf('smoke first')], incoming: [incoming(3, 'smoke changed'), incoming(2, 'smoke second', 'bet'), incoming(9, 'smoke new')] });
    expect(byId.map((r) => [r.preimage.claim, r.gone])).toEqual([['smoke first', true], ['smoke third', false]]);
    expect(byId[1]!.preimage).toMatchObject({ id: idOf('smoke third'), page_id: pageId, row_num: 3, kind: 'take', holder: 'garry', since_date: '2026-01-10', until_date: null, source: 'meeting', superseded_by: null, active: true, resolved_at: null, resolved_quality: null });
    expect(Number(byId[1]!.preimage.weight)).toBeCloseTo(0.7, 5);
    const byRow = await engine.readTakePreimages({ pageId, by: 'row_num', gone: [1, 2], incoming: [incoming(1, 'smoke first'), incoming(1, 'smoke x'), incoming(3, 'smoke third', 'take', 'someone')] });
    expect(byRow.map((r) => [r.preimage.claim, r.gone])).toEqual([['smoke first', true], ['smoke first', true], ['smoke second', true], ['smoke third', false]]);
    expect(byRow[2]!.preimage).toMatchObject({ kind: 'bet', row_num: 2 });
    expect(await engine.readTakePreimages({ pageId, by: 'id', gone: [], incoming: [] })).toEqual([]);
    expect(await engine.readTakePreimages({ pageId: Number(other.id), by: 'id', gone: [idOf('smoke first')], incoming: [] })).toEqual([]);
    await expect(engine.readTakePreimages({ pageId, by: 'row_num', gone: [1.5], incoming: [] })).rejects.toThrow(/take row numbers must be whole numbers in range: 1\.5/);
  },
// end smoke: readTakePreimages
// smoke: readTextMentionPages
  readTextMentionPages: async () => {
    // The live pages at the asked slugs in the asked sources come back with source, title, type, frontmatter and a date (effective date, else update time); soft-deleted pages, unknown slugs and other sources are left out.
    const slug = (n: string) => `smoke/readtextmentionpages/${n}`;
    await engine.putPage(slug('dated'), { type: 'person', title: 'Dated', compiled_truth: 'x', frontmatter: { role: 'founder' } });
    await engine.putPage(slug('undated'), { type: 'company', title: 'Undated', compiled_truth: 'x' });
    await engine.putPage(slug('gone'), { type: 'note', title: 'Gone', compiled_truth: 'x' });
    await engine.executeRaw(`UPDATE pages SET effective_date = '2024-05-06' WHERE source_id = 'default' AND slug = $1`, [slug('dated')]);
    await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE source_id = 'default' AND slug = $1`, [slug('gone')]);
    const rows = await engine.readTextMentionPages(['default'], [slug('dated'), slug('undated'), slug('gone'), slug('missing')]);
    const byslug = Object.fromEntries(rows.map((r) => [r.slug, r]));
    expect(Object.keys(byslug).sort()).toEqual([slug('dated'), slug('undated')]);
    expect(byslug[slug('dated')]).toMatchObject({ source_id: 'default', title: 'Dated', type: 'person', frontmatter: { role: 'founder' } });
    expect(new Date(byslug[slug('dated')]!.date as string).toISOString().slice(0, 10)).toBe('2024-05-06');
    expect(byslug[slug('undated')]).toMatchObject({ title: 'Undated', type: 'company' });
    expect(Date.now() - new Date(byslug[slug('undated')]!.date as string).getTime()).toBeLessThan(10 * 60_000);
    expect(await engine.readTextMentionPages(['smoke-rtmp-other-source'], [slug('dated')])).toEqual([]);
    expect(await engine.readTextMentionPages(['default'], [])).toEqual([]);
    expect(await engine.readTextMentionPages([], [slug('dated')])).toEqual([]);
  },
// end smoke: readTextMentionPages
// smoke: readWriterStatusRows
  readWriterStatusRows: async () => {
    // Source bindings come back by source id in byte order with their worktree, path, topology generation, owner and the asked host's local path and git durability state (on, off or unknown), narrowed by source; a stopped remove request shows in the topology list and a committed one does not.
    const wt = '5e000000-0000-4000-8000-0000000b0d01';
    const host = '5e000000-0000-4000-8000-0000000b0d0a';
    try {
      await engine.executeRaw(`INSERT INTO persistence_worktrees (id, owner_epoch) VALUES ($1::uuid, 4)`, [wt]);
      await engine.executeRaw(
        `INSERT INTO persistence_host_bindings (worktree_id, host_id, local_path, coordination_path, git_durability) VALUES ($1::uuid, $2::uuid, '/smoke/rwsr', '/smoke/rwsr.lock', 'enabled')`, [wt, host]);
      const bind = (source: string, path: string) =>
        engine.executeRaw(`INSERT INTO persistence_source_bindings (source_id, source_incarnation, worktree_id, relative_path) VALUES ($1, gen_random_uuid(), $2::uuid, $3)`, [source, wt, path]);
      await bind('smoke-rwsr-b', 'notes/b');
      await bind('smoke-rwsr-A', '');
      const topo = (n: number, operation: string, state: string, outcome: Record<string, unknown> | null) =>
        engine.executeRaw(
          `INSERT INTO persistence_topology_changes (principal_id, request_id, digest, operation, source_id, state, outcome)
           VALUES ('5e000000-0000-4000-8000-0000000b0d00'::uuid, $1::uuid, 'digest', $2, 'smoke-rwsr-b', $3, $4::text::jsonb)`,
          [`5e000000-0000-4000-8000-0000000b0d1${n}`, operation, state, outcome === null ? null : JSON.stringify(outcome)]);
      await topo(1, 'remove', 'recovering', null);
      await topo(2, 'purge', 'failed', { error: 'source_retire_superseded' });
      await topo(3, 'remove', 'committed', { status: 'ok' });
      await topo(4, 'remove', 'failed', { error: 'other' });
      const own = (rows: Awaited<ReturnType<PGLiteEngine['readWriterStatusRows']>>['bindings']) => rows.filter((r) => r.source_id.startsWith('smoke-rwsr-'));
      const rows = await engine.readWriterStatusRows(host, null);
      expect(own(rows.bindings).map((r) => [r.source_id, r.relative_path, r.worktree_id, r.owner_epoch, r.state, r.local_path, r.git_durability, r.git_durability_state])).toEqual([
        ['smoke-rwsr-A', '', wt, '4', 'active', '/smoke/rwsr', 'enabled', 'on'], ['smoke-rwsr-b', 'notes/b', wt, '4', 'active', '/smoke/rwsr', 'enabled', 'on'],
      ]);
      expect(own(rows.bindings)[0]!.topology_generation).toBe('1');
      const unknownHost = await engine.readWriterStatusRows('5e000000-0000-4000-8000-0000000b0d0b', 'smoke-rwsr-b');
      expect(unknownHost.bindings.map((r) => [r.source_id, r.local_path, r.git_durability_state])).toEqual([['smoke-rwsr-b', null, 'unknown']]);
      expect((await engine.readWriterStatusRows(null, 'smoke-rwsr-A')).bindings.map((r) => r.source_id)).toEqual(['smoke-rwsr-A']);
      expect((await engine.readWriterStatusRows(host, 'smoke-rwsr-none')).bindings).toEqual([]);
      const stopped = (await engine.readWriterStatusRows(host, 'smoke-rwsr-b')).topology_requests;
      expect(stopped.map((r) => [r.operation, r.state, r.error]).sort()).toEqual([['purge', 'failed', 'source_retire_superseded'], ['remove', 'recovering', null]]);
      expect((await engine.readWriterStatusRows(host, 'smoke-rwsr-A')).topology_requests).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_topology_changes WHERE source_id = 'smoke-rwsr-b'`);
      await engine.executeRaw(`DELETE FROM persistence_source_bindings WHERE source_id LIKE 'smoke-rwsr-%'`);
      await engine.executeRaw(`DELETE FROM persistence_host_bindings WHERE worktree_id = $1::uuid`, [wt]);
      await engine.executeRaw(`DELETE FROM persistence_worktrees WHERE id = $1::uuid`, [wt]);
    }
  },
// end smoke: readWriterStatusRows
// smoke: reclaimStalledJobs
  reclaimStalledJobs: async () => {
    // An active job whose lease expired past the grace requeues with one stall counted, or goes dead at max_stalled; a healthy lease or one inside the grace is left alone.
    const mk = async (lock: string, stalled: number) => Number((await engine.executeRaw<{ id: number }>(
      `INSERT INTO minion_jobs (submission_authority, name, status, lock_token, lock_until, stalled_counter, max_stalled, attempts_started)
         VALUES ('{}'::jsonb, 'smoke-reclaimStalledJobs', 'active', 'smoke-tok', now() + $1::interval, $2, 5, 1) RETURNING id`, [lock, stalled]))[0]!.id);
    const requeue = await mk('-1 hour', 0);
    const dying = await mk('-1 hour', 4);
    const healthy = await mk('1 hour', 0);
    const graced = await mk('-1 second', 0);
    const out = await engine.reclaimStalledJobs(60_000);
    expect(out.requeued.map(r => Number(r.id)).filter(id => id === requeue || id === dying || id === healthy || id === graced)).toEqual([requeue]);
    expect(out.dead.map(r => Number(r.id)).filter(id => id === requeue || id === dying || id === healthy || id === graced)).toEqual([dying]);
    const rows = await engine.executeRaw<{ id: number; status: string; stalled_counter: number; error_text: string | null; lock_token: string | null }>(
      `SELECT id, status, stalled_counter, error_text, lock_token FROM minion_jobs WHERE id = ANY($1::int[]) ORDER BY id`, [[requeue, dying, healthy, graced]]);
    expect(rows.map(r => [r.status, Number(r.stalled_counter)])).toEqual([['waiting', 1], ['dead', 5], ['active', 0], ['active', 0]]);
    expect(rows[0]!.lock_token).toBeNull();
    expect(rows[1]!.error_text).toBe('max stalled count exceeded');
    expect(rows[2]!.lock_token).toBe('smoke-tok');
  },
// end smoke: reclaimStalledJobs
// smoke: recordWakeCronRun
  recordWakeCronRun: async () => {
    // A run is stored under its name and reports whether the cron is registered; a repeat of the same name, status and instant is stored once, a null instant stamps now, and a run older than 30 days is pruned.
    try {
      await engine.executeRaw(`INSERT INTO wake_crons (name) VALUES ('smoke-rwcr.reg')`);
      const registered = await engine.recordWakeCronRun({ name: 'smoke-rwcr.reg', status: 'failed', finishedAt: null });
      const unregistered = await engine.recordWakeCronRun({ name: 'smoke-rwcr.other', status: 'ok', finishedAt: null });
      expect(registered).toEqual({ registered: true });
      expect(unregistered).toEqual({ registered: false });
      const at = '2097-02-03T04:05:06.000Z';
      await engine.recordWakeCronRun({ name: 'smoke-rwcr.reg', status: 'ok', finishedAt: at });
      await engine.recordWakeCronRun({ name: 'smoke-rwcr.reg', status: 'ok', finishedAt: at });
      await engine.recordWakeCronRun({ name: 'smoke-rwcr.reg', status: 'failed', finishedAt: at });
      const old = new Date(Date.now() - 40 * 86_400_000).toISOString();
      await engine.recordWakeCronRun({ name: 'smoke-rwcr.reg', status: 'ok', finishedAt: old });
      const runs = await engine.executeRaw<{ status: string; finished_at: Date }>(
        `SELECT status, finished_at FROM wake_cron_runs WHERE name = 'smoke-rwcr.reg' ORDER BY finished_at, id`);
      expect(runs.map((r) => r.status)).toEqual(['failed', 'ok', 'failed']);
      expect(runs[0]!.finished_at.getTime()).toBeGreaterThan(Date.now() - 60_000);
      expect(runs[1]!.finished_at).toEqual(new Date(at));
      const other = await engine.executeRaw<{ status: string }>(`SELECT status FROM wake_cron_runs WHERE name = 'smoke-rwcr.other'`);
      expect(other).toEqual([{ status: 'ok' }]);
    } finally {
      await engine.executeRaw(`DELETE FROM wake_cron_runs WHERE name LIKE 'smoke-rwcr%'`);
      await engine.executeRaw(`DELETE FROM wake_crons WHERE name LIKE 'smoke-rwcr%'`);
    }
  },
// end smoke: recordWakeCronRun
// smoke: recordWakeTermsAcceptance
  recordWakeTermsAcceptance: async () => {
    // An acceptance is stored once per principal key and terms version (a repeat is a no-op), and a malformed version is refused.
    const key = 'member:smoke-rwta';
    const v1 = 'a1b2c3d4e5f60718';
    const count = async (version: string) =>
      (await engine.executeRaw(`SELECT 1 FROM wake_terms_acceptances WHERE principal_key = $1 AND terms_version = $2`, [key, version])).length;
    try {
      expect(await count(v1)).toBe(0);
      await engine.recordWakeTermsAcceptance(key, v1);
      await engine.recordWakeTermsAcceptance(key, v1);
      expect(await count(v1)).toBe(1);
      expect(await count('0000000000000000')).toBe(0);
      await engine.recordWakeTermsAcceptance(key, '0000000000000000');
      expect(await count('0000000000000000')).toBe(1);
      await expect(engine.recordWakeTermsAcceptance(key, 'xyz')).rejects.toThrow();
      await expect(engine.recordWakeTermsAcceptance(key, 'A1B2C3D4E5F60718')).rejects.toThrow();
    } finally {
      await engine.executeRaw(`DELETE FROM wake_terms_acceptances WHERE principal_key = $1`, [key]);
    }
  },
// end smoke: recordWakeTermsAcceptance
// smoke: removeWakeCron
  removeWakeCron: async () => {
    // Removing a cron deletes its registration and ends only its open cron-finished watches (returning their ids and subscription ids); other targets, other events and an unknown name are untouched.
    const open = (event: string, target: string, sub: string) =>
      engine.openWakeWatch({
        event, target, targetRef: null, principalKind: 'oauth_client', principalId: 'smoke-rmwc-client', memberId: null,
        wakeUser: 'b2'.repeat(16), wsSubscriptionId: sub, expiresAt: '2097-01-01T00:00:00Z',
      });
    try {
      await engine.executeRaw(`INSERT INTO wake_crons (name) VALUES ('smoke-rmwc.a'), ('smoke-rmwc.b')`);
      const hit = await open('gbrain.cron.finished', 'smoke-rmwc.a', 'smoke-rmwc-sub-hit');
      await open('gbrain.cron.finished', 'smoke-rmwc.b', 'smoke-rmwc-sub-other-target');
      await open('gbrain.job.finished', 'smoke-rmwc.a', 'smoke-rmwc-sub-other-event');
      const ended = await engine.removeWakeCron('smoke-rmwc.a');
      expect(ended).toEqual([{ id: hit, wake_user: 'b2'.repeat(16), ws_subscription_id: 'smoke-rmwc-sub-hit' }]);
      const names = await engine.executeRaw<{ name: string }>(`SELECT name FROM wake_crons WHERE name LIKE 'smoke-rmwc.%' ORDER BY name`);
      expect(names).toEqual([{ name: 'smoke-rmwc.b' }]);
      const states = await engine.executeRaw<{ ws_subscription_id: string; state: string; last_error: string | null }>(
        `SELECT ws_subscription_id, state, last_error FROM wake_subscriptions WHERE ws_subscription_id LIKE 'smoke-rmwc-sub-%' ORDER BY ws_subscription_id`);
      expect(states).toEqual([
        { ws_subscription_id: 'smoke-rmwc-sub-hit', state: 'ended', last_error: 'cron_removed' },
        { ws_subscription_id: 'smoke-rmwc-sub-other-event', state: 'open', last_error: null },
        { ws_subscription_id: 'smoke-rmwc-sub-other-target', state: 'open', last_error: null },
      ]);
      expect(await engine.removeWakeCron('smoke-rmwc.a')).toEqual([]);
      expect(await engine.removeWakeCron('smoke-rmwc.never')).toEqual([]);
    } finally {
      await engine.executeRaw(`UPDATE wake_subscriptions SET state = 'ended' WHERE ws_subscription_id LIKE 'smoke-rmwc-sub-%'`);
      await engine.executeRaw(`DELETE FROM wake_crons WHERE name LIKE 'smoke-rmwc.%'`);
    }
  },
// end smoke: removeWakeCron
// smoke: renewJobLease
  renewJobLease: async () => {
    // Extends the lease of an active job the token holds and answers true; a stale token or a non-active job answers false and keeps its lease.
    const mk = async (status: string) => Number((await engine.executeRaw<{ id: number }>(
      `INSERT INTO minion_jobs (submission_authority, name, status, lock_token, lock_until) VALUES ('{}'::jsonb, 'smoke-renewJobLease', $1, 'smoke-tok', now() + interval '1 second') RETURNING id`, [status]))[0]!.id);
    const longer = async (id: number) => (await engine.executeRaw<{ ok: boolean }>(`SELECT lock_until > now() + interval '9 minutes' AS ok FROM minion_jobs WHERE id = $1`, [id]))[0]!.ok;
    const active = await mk('active');
    expect(await engine.renewJobLease(active, 'wrong-token', 600_000)).toBe(false);
    expect(await longer(active)).toBe(false);
    expect(await engine.renewJobLease(active, 'smoke-tok', 600_000)).toBe(true);
    expect(await longer(active)).toBe(true);
    const waiting = await mk('waiting');
    expect(await engine.renewJobLease(waiting, 'smoke-tok', 600_000)).toBe(false);
    expect(await longer(waiting)).toBe(false);
  },
// end smoke: renewJobLease
// smoke: setOauthClientRevision
  setOauthClientRevision: async () => {
    // Setting the grant revision stores it on that client only; with revoke it also soft-deletes the client (keeping an earlier delete time); an unknown client changes nothing.
    const a = 'smoke-socr-a';
    const b = 'smoke-socr-b';
    try {
      for (const id of [a, b]) await engine.executeRaw(`INSERT INTO oauth_clients (client_id, client_name) VALUES ($1, $1)`, [id]);
      const read = async (id: string) =>
        (await engine.executeRaw<{ grant_revision: number; deleted: boolean; deleted_at: Date | null }>(
          `SELECT grant_revision, deleted_at IS NOT NULL AS deleted, deleted_at FROM oauth_clients WHERE client_id = $1`, [id]))[0]!;
      expect(await read(a)).toMatchObject({ grant_revision: 0, deleted: false });
      await engine.setOauthClientRevision(a, 3, false);
      expect(await read(a)).toMatchObject({ grant_revision: 3, deleted: false });
      expect(await read(b)).toMatchObject({ grant_revision: 0, deleted: false });
      await engine.setOauthClientRevision(a, 4, true);
      const first = await read(a);
      expect(first).toMatchObject({ grant_revision: 4, deleted: true });
      await engine.setOauthClientRevision(a, 5, true);
      const second = await read(a);
      expect(second.grant_revision).toBe(5);
      expect(second.deleted_at).toEqual(first.deleted_at);
      await engine.setOauthClientRevision('smoke-socr-missing', 9, true);
      expect(await read(b)).toMatchObject({ grant_revision: 0, deleted: false });
    } finally {
      await engine.executeRaw(`DELETE FROM oauth_clients WHERE client_id IN ($1, $2)`, [a, b]);
    }
  },
// end smoke: setOauthClientRevision
// smoke: stampPageFrontmatter
  stampPageFrontmatter: async () => {
    // A retired stamp merges retired_by and retired_at into the soft-deleted listed pages only; an atom source-hash stamp merges source_hash into the live listed atom pages only; an unknown match is refused.
    const slug = (n: string) => `smoke/stamppagefrontmatter/${n}`;
    const mk = async (n: string, type: 'note' | 'atom', frontmatter: Record<string, unknown>, deleted: boolean) => {
      await engine.putPage(slug(n), { type, title: n, compiled_truth: 'x', frontmatter });
      if (deleted) await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE source_id = 'default' AND slug = $1`, [slug(n)]);
    };
    await mk('gone', 'note', { keep: 1 }, true);
    await mk('gone-unlisted', 'note', {}, true);
    await mk('live', 'note', {}, false);
    await mk('atom', 'atom', { keep: 2 }, false);
    await mk('atom-note', 'note', {}, false);
    await mk('atom-gone', 'atom', {}, true);
    const fm = async (n: string) => (await engine.executeRaw<{ frontmatter: Record<string, unknown> }>(`SELECT frontmatter FROM pages WHERE source_id = 'default' AND slug = $1`, [slug(n)]))[0]!.frontmatter;
    const all = ['gone', 'live', 'atom', 'atom-note', 'atom-gone'].map(slug);
    await engine.stampPageFrontmatter({ match: 'retired', sourceId: 'default', slugs: all, retiredBy: 'smoke-spf', retiredAt: '2026-01-02T03:04:05Z' });
    expect(await fm('gone')).toEqual({ keep: 1, retired_by: 'smoke-spf', retired_at: '2026-01-02T03:04:05Z' });
    expect(await fm('atom-gone')).toEqual({ retired_by: 'smoke-spf', retired_at: '2026-01-02T03:04:05Z' });
    expect(await fm('gone-unlisted')).toEqual({});
    expect(await fm('live')).toEqual({});
    await engine.stampPageFrontmatter({ match: 'atom_source_hash', sourceId: 'default', slugs: all, sourceHash: 'hash-1' });
    expect(await fm('atom')).toEqual({ keep: 2, source_hash: 'hash-1' });
    expect(await fm('atom-note')).toEqual({});
    expect(await fm('atom-gone')).toEqual({ retired_by: 'smoke-spf', retired_at: '2026-01-02T03:04:05Z' });
    await engine.stampPageFrontmatter({ match: 'atom_source_hash', sourceId: 'smoke-spf-other-source', slugs: all, sourceHash: 'hash-2' });
    expect((await fm('atom')).source_hash).toBe('hash-1');
    await expect(engine.stampPageFrontmatter({ match: 'bogus' } as unknown as Parameters<PGLiteEngine['stampPageFrontmatter']>[0])).rejects.toThrow(/unknown match/);
  },
// end smoke: stampPageFrontmatter
// smoke: sumClientSpendSince
  sumClientSpendSince: async () => {
    // Sums one client's ledger spend in cents from an instant on (rows at or after it only), 0 for a client with no rows or a later instant.
    const client = 'smoke-sumClientSpendSince';
    const log = (id: string, cents: number, ago: string) => engine.executeRaw(`INSERT INTO mcp_spend_log (client_id, operation, spend_cents, created_at) VALUES ($1, 'smoke', $2, now() - $3::interval)`, [id, cents, ago]);
    try {
      await log(client, 10.5, '1 minute');
      await log(client, 4.25, '2 hours');
      await log(client, 99, '3 days');
      await log(`${client}-other`, 1000, '1 minute');
      const ago = (ms: number) => new Date(Date.now() - ms);
      expect(await engine.sumClientSpendSince(client, ago(24 * 3600_000))).toBeCloseTo(14.75, 4);
      expect(await engine.sumClientSpendSince(client, ago(90 * 60_000))).toBeCloseTo(10.5, 4);
      expect(await engine.sumClientSpendSince(client, ago(4 * 24 * 3600_000))).toBeCloseTo(113.75, 4);
      expect(await engine.sumClientSpendSince(client, new Date(Date.now() + 3600_000))).toBe(0);
      expect(await engine.sumClientSpendSince(`${client}-nobody`, ago(4 * 24 * 3600_000))).toBe(0);
    } finally {
      await engine.executeRaw(`DELETE FROM mcp_spend_log WHERE client_id LIKE 'smoke-sumClientSpendSince%'`);
    }
  },
// end smoke: sumClientSpendSince
// smoke: summarizeSubagentToolExecutions
  summarizeSubagentToolExecutions: async () => {
    // The summary counts a tool's rows in one status across the jobs and sums their jsonb output text bytes (a null output adds none); other tools, statuses and jobs stay out, and no jobs or no rows give zeros.
    const job = async () => Number((await engine.executeRaw<{ id: number }>(
      `INSERT INTO minion_jobs (submission_authority, name, status) VALUES ('{}'::jsonb, 'smoke-sste', 'completed') RETURNING id`))[0]!.id);
    const a = await job();
    const b = await job();
    const c = await job();
    let n = 0;
    const tool = (jobId: number, name: string, status: string, output: unknown) =>
      engine.executeRaw(
        `INSERT INTO subagent_tool_executions (job_id, message_idx, tool_use_id, tool_name, input, status, output, ordinal) VALUES ($1, 1, 'toolu_smoke', $2, '{}'::jsonb, $3, $4::text::jsonb, $5)`,
        [jobId, name, status, output === null ? null : JSON.stringify(output), n++]);
    const bytes = async (output: unknown) =>
      Number((await engine.executeRaw<{ n: number }>(`SELECT octet_length($1::text::jsonb::text) AS n`, [JSON.stringify(output)]))[0]!.n);
    const o1 = { text: 'one' };
    const o2 = { text: 'two two' };
    await tool(a, 'brain_get_page', 'complete', o1);
    await tool(a, 'brain_get_page', 'complete', null);
    await tool(a, 'brain_get_page', 'pending', null);
    await tool(a, 'brain_get_page', 'failed', null);
    await tool(a, 'brain_search', 'complete', { text: 'search output' });
    await tool(b, 'brain_get_page', 'complete', o2);
    const reads = { toolName: 'brain_get_page', status: 'complete' };
    expect(await engine.summarizeSubagentToolExecutions([a], reads)).toEqual({ count: 2, output_bytes: await bytes(o1) });
    expect(await engine.summarizeSubagentToolExecutions([b], reads)).toEqual({ count: 1, output_bytes: await bytes(o2) });
    expect(await engine.summarizeSubagentToolExecutions([a, b, c], reads)).toEqual({ count: 3, output_bytes: (await bytes(o1)) + (await bytes(o2)) });
    expect(await engine.summarizeSubagentToolExecutions([a, b], { toolName: 'brain_get_page', status: 'pending' })).toEqual({ count: 1, output_bytes: 0 });
    expect(await engine.summarizeSubagentToolExecutions([c], reads)).toEqual({ count: 0, output_bytes: 0 });
    expect(await engine.summarizeSubagentToolExecutions([], reads)).toEqual({ count: 0, output_bytes: 0 });
  },
// end smoke: summarizeSubagentToolExecutions
// smoke: tightenFencedFactVisibility
  tightenFencedFactVisibility: async () => {
    // The unexpired world fact of the source at its fence row turns private and its id comes back; a wrong row number, an expired fact, an already private fact and another source change nothing.
    const slug = 'smoke/tightenfencedfactvisibility/page';
    const ins = async (text: string, row: number) =>
      Number((await engine.insertFacts(
        [{ fact: text, entity_slug: null, kind: 'fact', visibility: 'world', source: 'fence', embedding: null, row_num: row, source_markdown_slug: slug }] as never, { source_id: 'default' })).ids[0]);
    const a = await ins('tffv a', 1);
    const b = await ins('tffv b', 2);
    const c = await ins('tffv c', 3);
    await engine.executeRaw(`UPDATE facts SET expired_at = now() WHERE id = $1`, [c]);
    const vis = async (id: number) => (await engine.readFactLiveVisibility(id))?.visibility;
    expect(await engine.tightenFencedFactVisibility('default', a, 2)).toEqual([]);
    expect(await engine.tightenFencedFactVisibility('smoke-tffv-other-source', a, 1)).toEqual([]);
    expect(await engine.tightenFencedFactVisibility('default', c, 3)).toEqual([]);
    expect([await vis(a), await vis(b), await vis(c)]).toEqual(['world', 'world', 'world']);
    expect(await engine.tightenFencedFactVisibility('default', a, 1)).toEqual([a]);
    expect([await vis(a), await vis(b)]).toEqual(['private', 'world']);
    expect(await engine.tightenFencedFactVisibility('default', a, 1)).toEqual([]);
  },
// end smoke: tightenFencedFactVisibility
