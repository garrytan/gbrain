// smoke-format: verbatim
// smoke: applyRetrievalRatings
  applyRetrievalRatings: async () => {
    // A rating on an existing page moves its weight toward the rating (neutral 0.5, alpha 0.5, rating 5 gives 0.75) and reports newly_applied; repeating the batch reads back the same weight as not newly applied; an empty batch and a missing page give no rows.
    const src = 'smoke-p6-g3-rate';
    const eventId = 'smoke-p6-g3-rate-event';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      await engine.putPage('smoke-p6-g3/rate-page', { type: 'note', title: 'Rated', compiled_truth: 'r' }, { sourceId: src });
      await engine.executeRaw(`INSERT INTO retrieval_events(id, client_id, op) VALUES ($1, 'smoke-client', 'search')`, [eventId]);
      const batch = (targets: Array<{ kind: string; source_id: string; key: string; rating: number; content_hash: string | null }>) =>
        ({ eventId, clientId: 'smoke-client', signal: 'explicit', alpha: 0.5, targets });
      expect(await engine.applyRetrievalRatings(batch([]))).toEqual([]);
      const target = { kind: 'page', source_id: src, key: 'smoke-p6-g3/rate-page', rating: 5, content_hash: 'h1' };
      const first = await engine.applyRetrievalRatings(batch([target]));
      expect(first).toHaveLength(1);
      expect(first[0]).toMatchObject({ kind: 'page', source_id: src, key: 'smoke-p6-g3/rate-page', rating: 5, newly_applied: true });
      expect(first[0]!.weight_before).toBeCloseTo(0.5, 5);
      expect(first[0]!.weight_after).toBeCloseTo(0.75, 5);
      const again = await engine.applyRetrievalRatings(batch([target]));
      expect(again).toHaveLength(1);
      expect(again[0]!.newly_applied).toBe(false);
      expect(again[0]!.weight_after).toBeCloseTo(0.75, 5);
      const stored = await engine.executeRaw<{ weight: number; updates: number }>(
        `SELECT weight, updates FROM retrieval_weights WHERE source_id = $1 AND element_key = 'smoke-p6-g3/rate-page'`, [src]);
      expect(stored).toHaveLength(1);
      expect(Number(stored[0]!.weight)).toBeCloseTo(0.75, 5);
      expect(Number(stored[0]!.updates)).toBe(1);
      const missing = await engine.applyRetrievalRatings(batch([{ ...target, key: 'smoke-p6-g3/rate-no-such-page' }]));
      expect(missing).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM retrieval_events WHERE id = $1`, [eventId]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: applyRetrievalRatings
// smoke: clearChangedTakeResolutions
  clearChangedTakeResolutions: async () => {
    // Clears the resolution of resolved takes whose claim differs from the claim given for their row number, and keeps resolutions whose claim is unchanged or unmentioned.
    const src = 'smoke-p6-g3-clear-resolutions';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const page = await engine.putPage('smoke-p6-g3/clear-res', { type: 'note', title: 'Smoke clear res', compiled_truth: 't' }, { sourceId: src });
      await engine.executeRaw(
        `INSERT INTO takes(page_id, row_num, claim, kind, holder, resolved_at, resolved_quality, resolved_outcome, resolved_source, resolved_by) VALUES
           ($1, 1, 'claim one', 'take', 'world', now(), 'correct', true, 'smoke', 'smoke-by'),
           ($1, 2, 'claim two', 'take', 'world', now(), 'correct', true, 'smoke', 'smoke-by'),
           ($1, 3, 'claim three', 'take', 'world', now(), 'correct', true, 'smoke', 'smoke-by')`, [page.id]);
      await engine.clearChangedTakeResolutions(page.id, JSON.stringify([{ row_num: 1, claim: 'claim one CHANGED' }, { row_num: 2, claim: 'claim two' }]));
      const rows = await engine.executeRaw<{ row_num: number; resolved: boolean; quality: string | null; by: string | null }>(
        `SELECT row_num, resolved_at IS NOT NULL AS resolved, resolved_quality AS quality, resolved_by AS by FROM takes WHERE page_id = $1 ORDER BY row_num`, [page.id]);
      expect(rows).toEqual([
        { row_num: 1, resolved: false, quality: null, by: null },
        { row_num: 2, resolved: true, quality: 'correct', by: 'smoke-by' },
        { row_num: 3, resolved: true, quality: 'correct', by: 'smoke-by' }]);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: clearChangedTakeResolutions
// smoke: clearFenceCandidateParts
  clearFenceCandidateParts: async () => {
    // Dropping one part keeps the candidate's other part; a candidate left with no part is deleted; an empty list is a no-op.
    const op = 'smoke-p6-g2-fence-clear';
    const ids = { sourceId: 'smoke-p6-g2-fence-clear', incarnation: 'smoke-p6-g2-inc', key: 'smoke/p6-g2/clear' };
    const fp = (n: string) => `smoke-p6-g2-clear:${n}`;
    const base = { tier: 'deterministic' as const, reasons: ['smoke'], location: null, sha256: 'smoke-p6-g2', checked_at: '2020-01-01T00:00:00Z' };
    const page = { ...base, page_id: 1, updated_at: '2020-01-01T00:00:00Z', content_hash: null, source_path: null };
    const file = { ...base, path: 'smoke.md', mtime_ms: 1 };
    const parts = async (n: string) => {
      const rows = await engine.executeRaw<{ keys: string[] }>(
        `SELECT ARRAY(SELECT jsonb_object_keys(completed_keys->0)) AS keys FROM op_checkpoints WHERE op = $1 AND fingerprint = $2`, [op, fp(n)]);
      return rows.length === 0 ? null : rows[0]!.keys.filter((k) => k === 'page' || k === 'file').sort();
    };
    try {
      await engine.upsertFenceCandidatePart(op, fp('both'), ids, 'page', page);
      await engine.upsertFenceCandidatePart(op, fp('both'), ids, 'file', file);
      await engine.upsertFenceCandidatePart(op, fp('page-only'), ids, 'page', page);
      expect(await engine.clearFenceCandidateParts(op, [], 'page')).toBeUndefined();
      expect(await parts('both')).toEqual(['file', 'page']);
      await engine.clearFenceCandidateParts(op, [fp('both'), fp('page-only'), fp('missing')], 'page');
      expect(await parts('both')).toEqual(['file']);
      expect(await parts('page-only')).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = $1`, [op]);
    }
  },
// end smoke: clearFenceCandidateParts
// smoke: clearQueryCache
  clearQueryCache: async () => {
    // With a source it removes only that source's cached rows and returns the count; with none it empties the whole cache (here inside a transaction that is rolled back, so no other row is lost).
    const src = 'smoke-p6-g6-qc-a';
    const otherSrc = 'smoke-p6-g6-qc-b';
    const seed = async (tx: Pick<typeof engine, 'executeRaw'>, id: string, source: string) =>
      tx.executeRaw('INSERT INTO query_cache (id, query_text, source_id) VALUES ($1, $2, $3)', [id, 'smoke-p6-g6 query', source]);
    try {
      await seed(engine, 'smoke-p6-g6-qc-1', src);
      await seed(engine, 'smoke-p6-g6-qc-2', src);
      await seed(engine, 'smoke-p6-g6-qc-3', otherSrc);
      expect(await engine.clearQueryCache(src)).toBe(2);
      expect(await engine.clearQueryCache(src)).toBe(0);
      const left = await engine.executeRaw<{ id: string }>('SELECT id FROM query_cache WHERE id LIKE $1', ['smoke-p6-g6-qc-%']);
      expect(left.map((r) => r.id)).toEqual(['smoke-p6-g6-qc-3']);
      const rollback = new Error('smoke-p6-g6 rollback');
      await expect(engine.transaction(async (tx) => {
        await seed(tx, 'smoke-p6-g6-qc-4', src);
        const removed = await tx.clearQueryCache();
        expect(removed).toBeGreaterThanOrEqual(2);
        expect(await tx.executeRaw('SELECT 1 FROM query_cache')).toEqual([]);
        throw rollback;
      })).rejects.toBe(rollback);
      expect((await engine.executeRaw<{ id: string }>('SELECT id FROM query_cache WHERE id LIKE $1', ['smoke-p6-g6-qc-%'])).map((r) => r.id)).toEqual(['smoke-p6-g6-qc-3']);
    } finally {
      await engine.executeRaw('DELETE FROM query_cache WHERE id LIKE $1', ['smoke-p6-g6-qc-%']);
    }
  },
// end smoke: clearQueryCache
// smoke: completeSyncedRefresh
  completeSyncedRefresh: async () => {
    // A syncing refresh completes only once every member source sits at its target head; an unknown refresh or an already-completed one returns false.
    const src = 'smoke-p6-g5-synced-refresh';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    const wt = (await engine.executeRaw<{ id: string }>(`INSERT INTO persistence_worktrees(state) VALUES ('active') RETURNING id::text AS id`))[0]!.id;
    try {
      const refresh = (await engine.executeRaw<{ id: string }>(
        `INSERT INTO persistence_worktree_refreshes(worktree_id, source_ids, principal_id, owner_epoch, topology_generation, state, old_head, target_head, upstream_ref)
         VALUES ($1::uuid, ARRAY[$2]::text[], gen_random_uuid(), 0, 1, 'syncing', 'smoke-old', 'smoke-target', 'refs/smoke') RETURNING id::text AS id`, [wt, src]))[0]!.id;
      const state = async () => (await engine.executeRaw<{ state: string; done: boolean }>(`SELECT state, completed_at IS NOT NULL AS done FROM persistence_worktree_refreshes WHERE id = $1::uuid`, [refresh]))[0]!;
      expect(await engine.completeSyncedRefresh('00000000-0000-4000-8000-0000000065b0')).toBe(false);
      // The member is not at the target head yet.
      expect(await engine.completeSyncedRefresh(refresh)).toBe(false);
      expect((await state()).state).toBe('syncing');
      await engine.executeRaw(`UPDATE sources SET last_commit = 'smoke-target' WHERE id = $1`, [src]);
      expect(await engine.completeSyncedRefresh(refresh)).toBe(true);
      expect(await state()).toEqual({ state: 'completed', done: true });
      expect(await engine.completeSyncedRefresh(refresh)).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_worktree_refreshes WHERE worktree_id = $1::uuid`, [wt]);
      await engine.executeRaw(`DELETE FROM persistence_worktrees WHERE id = $1::uuid`, [wt]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: completeSyncedRefresh
// smoke: countHeldBehindImport
  countHeldBehindImport: async () => {
    // Counts the deferred writes held for a source's import and sums their intent bytes, optionally for one principal; no such writes is {count: 0, bytes: 0}.
    const src = 'smoke-p6-g5-held-import';
    await engine.executeRaw(`INSERT INTO sources(id, name, last_commit) VALUES ($1, $1, 'smoke-head')`, [src]);
    try {
      expect(await engine.countHeldBehindImport(src, null)).toEqual({ count: 0, bytes: 0 });
      const inc = (await engine.executeRaw<{ inc: string }>(`SELECT incarnation::text AS inc FROM sources WHERE id = $1`, [src]))[0]!.inc;
      const put = (principal: string, bytes: number, importFrom: string | null) => engine.executeRaw(
        `INSERT INTO persistence_requests(principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, state, intent_bytes, terminal_reservation, deferred_import_from)
         VALUES ('local_cli', $1, gen_random_uuid(), 'put_page', $2, $3::uuid, 'smoke-p6-g5/held', 'smoke-p6-g5-digest', '{}'::jsonb, 'deferred', $4, 0, $5)`, [principal, src, inc, bytes, importFrom]);
      await put('smoke-p6-g5-writer-a', 100, 'smoke-head');
      await put('smoke-p6-g5-writer-a', 20, 'smoke-head');
      await put('smoke-p6-g5-writer-b', 3, 'smoke-head');
      // Held for an import the source has already moved past: released, not counted.
      await put('smoke-p6-g5-writer-a', 7, 'smoke-older-head');
      expect(await engine.countHeldBehindImport(src, null)).toEqual({ count: 3, bytes: 123 });
      expect(await engine.countHeldBehindImport(src, { kind: 'local_cli', id: 'smoke-p6-g5-writer-a' })).toEqual({ count: 2, bytes: 120 });
      expect(await engine.countHeldBehindImport(src, { kind: 'oauth_client', id: 'smoke-p6-g5-writer-a' })).toEqual({ count: 0, bytes: 0 });
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_requests WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: countHeldBehindImport
// smoke: countOutstandingBySource
  countOutstandingBySource: async () => {
    // Counts a principal's queued/deferred/running/recovering writes per source, most first with a byte-order tie-break; committed writes and other principals do not count.
    const [s1, s2, s3] = ['smoke-p6-g5-out-a', 'smoke-p6-g5-out-b', 'smoke-p6-g5-out-c'];
    const principal = 'smoke-p6-g5-out-principal';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2), ($3, $3)`, [s1, s2, s3]);
    try {
      expect(await engine.countOutstandingBySource('local_cli', principal)).toEqual([]);
      const put = (who: string, src: string, state: string) => engine.executeRaw(
        `INSERT INTO persistence_requests(principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, state, intent_bytes, terminal_reservation)
         VALUES ('local_cli', $1, gen_random_uuid(), 'put_page', $2, gen_random_uuid(), 'smoke-p6-g5/out', 'smoke-p6-g5-digest', '{}'::jsonb, $3, 0, 0)`, [who, src, state]);
      await put(principal, s2, 'queued');
      await put(principal, s2, 'running');
      await put(principal, s1, 'deferred');
      await put(principal, s3, 'recovering');
      await put(principal, s3, 'committed');
      await put('smoke-p6-g5-out-other', s1, 'queued');
      expect(await engine.countOutstandingBySource('local_cli', principal)).toEqual([
        { source_id: s2, n: 2 }, { source_id: s1, n: 1 }, { source_id: s3, n: 1 },
      ]);
      expect(await engine.countOutstandingBySource('oauth_client', principal)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_requests WHERE source_id = ANY($1::text[])`, [[s1, s2, s3]]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = ANY($1::text[])`, [[s1, s2, s3]]);
    }
  },
// end smoke: countOutstandingBySource
// smoke: deleteOauthCode
  deleteOauthCode: async () => {
    // An authorization code is deleted only when both its hash and its client match; every other code is left in place.
    const client = 'smoke-p6-g1-code-client';
    const other = 'smoke-p6-g1-code-other';
    const remaining = async () => (await engine.executeRaw<{ code_hash: string }>(
      `SELECT code_hash FROM oauth_codes WHERE client_id = $1 ORDER BY code_hash`, [client])).map((r) => r.code_hash);
    await engine.executeRaw(`INSERT INTO oauth_clients(client_id, client_name) VALUES ($1, 'smoke-p6-g1')`, [client]);
    try {
      await engine.executeRaw(
        `INSERT INTO oauth_codes(code_hash, client_id, scopes, code_challenge, redirect_uri, expires_at)
         VALUES ('smoke-p6-g1-code-1', $1, '{read}', 'ch', 'http://x', 1), ('smoke-p6-g1-code-2', $1, '{read}', 'ch', 'http://x', 1)`, [client]);
      expect(await engine.deleteOauthCode('smoke-p6-g1-code-1', other)).toBeUndefined();
      expect(await remaining()).toEqual(['smoke-p6-g1-code-1', 'smoke-p6-g1-code-2']);
      await engine.deleteOauthCode('smoke-p6-g1-code-1', client);
      expect(await remaining()).toEqual(['smoke-p6-g1-code-2']);
      await engine.deleteOauthCode('smoke-p6-g1-code-1', client);
      expect(await remaining()).toEqual(['smoke-p6-g1-code-2']);
    } finally {
      await engine.executeRaw(`DELETE FROM oauth_clients WHERE client_id = $1`, [client]);
    }
  },
// end smoke: deleteOauthCode
// smoke: deletePurgedFeedbackRows
  deletePurgedFeedbackRows: async () => {
    // Deletes the source's retrieval rows that name a purged slug (page rows, link edges at either end, ratings, weights) and strips it from the eval candidates covering the source, counting each store; other slugs and other sources keep theirs, and no slugs removes nothing.
    const src = 'smoke-p6-g6-src-fbk';
    const otherSrc = 'smoke-p6-g6-src-fbk-o';
    const event = 'smoke-p6-g6-fbk-event';
    const gone = 'smoke-p6-g6/fbk-gone';
    const keep = 'smoke-p6-g6/fbk-keep';
    const edgeOut = `${gone}|mentions|${keep}`;
    const edgeIn = `${keep}|mentions|${gone}`;
    const edgeOther = `${keep}|mentions|smoke-p6-g6/fbk-else`;
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1), ($2, $2)', [src, otherSrc]);
    try {
      await engine.executeRaw(`INSERT INTO retrieval_events (id, op) VALUES ($1, 'query')`, [event]);
      for (const [source, slug] of [[src, gone], [src, keep], [otherSrc, gone]]) {
        await engine.executeRaw('INSERT INTO retrieval_event_pages (event_id, source_id, slug, rank) VALUES ($1, $2, $3, 1)', [event, source, slug]);
      }
      for (const [source, edge, to] of [[src, edgeOut, keep], [src, edgeIn, gone], [src, edgeOther, 'smoke-p6-g6/fbk-else'], [otherSrc, edgeOut, keep]]) {
        await engine.executeRaw('INSERT INTO retrieval_event_links (event_id, source_id, edge_key, to_slug) VALUES ($1, $2, $3, $4)', [event, source, edge, to]);
      }
      for (const [kind, key] of [['page', gone], ['page', keep], ['link', edgeOut]]) {
        await engine.executeRaw(
          `INSERT INTO retrieval_feedback (event_id, signal, element_kind, source_id, element_key, rating, weight_before, weight_after) VALUES ($1, 'explicit', $2, $3, $4, 4, 0.5, 0.6)`,
          [event, kind, src, key]);
        await engine.executeRaw('INSERT INTO retrieval_weights (source_id, element_kind, element_key) VALUES ($1, $2, $3)', [src, kind, key]);
      }
      await engine.executeRaw('INSERT INTO retrieval_weights (source_id, element_kind, element_key) VALUES ($1, $2, $3)', [otherSrc, 'page', gone]);
      const [cand] = await engine.executeRaw<{ id: string }>(
        `INSERT INTO eval_candidates (tool_name, query, retrieved_slugs, source_ids, vector_enabled, expansion_applied, latency_ms, remote) VALUES ('query', 'smoke-p6-g6 fbk', $1::text[], $2::text[], false, false, 1, false) RETURNING id`,
        [[gone, keep], [src]]);
      expect(await engine.deletePurgedFeedbackRows(src, [])).toEqual({
        retrieval_event_pages: 0, retrieval_event_links: 0, retrieval_feedback: 0, retrieval_weights: 0, 'eval_candidates.retrieved_slugs': 0,
      });
      expect(await engine.deletePurgedFeedbackRows(src, [gone])).toEqual({
        retrieval_event_pages: 1, retrieval_event_links: 2, retrieval_feedback: 2, retrieval_weights: 2, 'eval_candidates.retrieved_slugs': 1,
      });
      const count = async (table: string) => Number((await engine.executeRaw<{ n: string }>(`SELECT count(*) AS n FROM ${table} WHERE source_id = ANY($1::text[])`, [[src, otherSrc]]))[0]!.n);
      expect(await count('retrieval_event_pages')).toBe(2);
      expect(await count('retrieval_event_links')).toBe(2);
      expect(await count('retrieval_feedback')).toBe(1);
      expect(await count('retrieval_weights')).toBe(2);
      const [left] = await engine.executeRaw<{ retrieved_slugs: string[] }>('SELECT retrieved_slugs FROM eval_candidates WHERE id = $1', [Number(cand!.id)]);
      expect(left!.retrieved_slugs).toEqual([keep]);
      expect((await engine.executeRaw<{ source_id: string }>('SELECT source_id FROM retrieval_event_pages WHERE slug = $1', [gone])).map((r) => r.source_id)).toEqual([otherSrc]);
    } finally {
      await engine.executeRaw('DELETE FROM eval_candidates WHERE query = $1', ['smoke-p6-g6 fbk']);
      await engine.executeRaw('DELETE FROM retrieval_events WHERE id = $1', [event]);
      await engine.executeRaw('DELETE FROM sources WHERE id IN ($1, $2)', [src, otherSrc]);
    }
  },
// end smoke: deletePurgedFeedbackRows
// smoke: deletePurgedNameStoreRows
  deletePurgedNameStoreRows: async () => {
    // Deletes the source's volunteer log rows and gazetteer entries of the purged slugs and counts each store; other slugs and other sources keep theirs, and no slugs removes nothing.
    const src = 'smoke-p6-g6-src-nms';
    const otherSrc = 'smoke-p6-g6-src-nms-o';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1), ($2, $2)', [src, otherSrc]);
    try {
      for (const [source, slug] of [[src, 'smoke-p6-g6/nms-gone'], [src, 'smoke-p6-g6/nms-gone'], [src, 'smoke-p6-g6/nms-keep'], [otherSrc, 'smoke-p6-g6/nms-gone']]) {
        await engine.executeRaw(`INSERT INTO context_volunteer_events (source_id, slug, confidence, match_arm) VALUES ($1, $2, 0.9, 'smoke')`, [source, slug]);
      }
      for (const [source, name, slug] of [[src, 'gone one', 'smoke-p6-g6/nms-gone'], [src, 'keep one', 'smoke-p6-g6/nms-keep'], [otherSrc, 'gone one', 'smoke-p6-g6/nms-gone']]) {
        await engine.executeRaw('INSERT INTO mention_gazetteer_entries (source_id, name_norm, target_slug) VALUES ($1, $2, $3)', [source, name, slug]);
      }
      expect(await engine.deletePurgedNameStoreRows(src, [])).toEqual({ context_volunteer_events: 0, mention_gazetteer_entries: 0 });
      expect(await engine.deletePurgedNameStoreRows(src, ['smoke-p6-g6/nms-gone'])).toEqual({ context_volunteer_events: 2, mention_gazetteer_entries: 1 });
      expect(await engine.deletePurgedNameStoreRows(src, ['smoke-p6-g6/nms-gone'])).toEqual({ context_volunteer_events: 0, mention_gazetteer_entries: 0 });
      const left = await engine.executeRaw<{ source_id: string; slug: string }>('SELECT source_id, slug FROM context_volunteer_events WHERE source_id IN ($1, $2) ORDER BY source_id', [src, otherSrc]);
      expect(left.map((r) => [r.source_id, r.slug])).toEqual([[src, 'smoke-p6-g6/nms-keep'], [otherSrc, 'smoke-p6-g6/nms-gone']]);
      const gaz = await engine.executeRaw<{ source_id: string }>('SELECT source_id FROM mention_gazetteer_entries WHERE source_id IN ($1, $2) ORDER BY source_id', [src, otherSrc]);
      expect(gaz).toHaveLength(2);
    } finally {
      await engine.executeRaw('DELETE FROM context_volunteer_events WHERE source_id IN ($1, $2)', [src, otherSrc]);
      await engine.executeRaw('DELETE FROM sources WHERE id IN ($1, $2)', [src, otherSrc]);
    }
  },
// end smoke: deletePurgedNameStoreRows
// smoke: deletePurgedPageTrustProposals
  deletePurgedPageTrustProposals: async () => {
    // Deletes the source's trust proposals that name the page, one of the given facts or one of the given takes as target or related row, and answers how many; an unrelated proposal survives.
    const src = 'smoke-p6-g4-dptp';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const page = await engine.putPage('smoke-p6-g4/dptp', { type: 'note', title: 'Trust', compiled_truth: 'trust body' }, { sourceId: src });
      const file = (action: 'forget' | 'confirm', target: { table: 'pages' | 'facts' | 'takes'; id: number }, related?: { table: 'pages' | 'facts' | 'takes'; id: number }) =>
        engine.insertTrustProposal({ action, sourceId: src, target, related, before: {}, after: {}, proposer: 'smoke' });
      await file('forget', { table: 'pages', id: page.id });
      await file('confirm', { table: 'facts', id: 888001 }, { table: 'pages', id: 999992 });
      await file('confirm', { table: 'takes', id: 888002 });
      await file('confirm', { table: 'facts', id: 888100 }, { table: 'takes', id: 888003 });
      await file('confirm', { table: 'facts', id: 888099 });
      expect(await engine.deletePurgedPageTrustProposals(src, page.id, [], [])).toBe(1);
      expect(await engine.deletePurgedPageTrustProposals(src, page.id, [888001], [888002, 888003])).toBe(3);
      const left = await engine.executeRaw<{ target_table: string; target_id: string }>(`SELECT target_table, target_id::text AS target_id FROM trust_proposals WHERE source_id = $1`, [src]);
      expect(left).toEqual([{ target_table: 'facts', target_id: '888099' }]);
      expect(await engine.deletePurgedPageTrustProposals('default', page.id, [888099], [])).toBe(0);
      expect(await engine.deletePurgedPageTrustProposals(src, page.id, [888099], [])).toBe(1);
    } finally {
      await engine.executeRaw(`DELETE FROM trust_proposals WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: deletePurgedPageTrustProposals
// smoke: deletePurgedSlugHolds
  deletePurgedSlugHolds: async () => {
    // Deletes the unbound write holds filed at a purged slug, with those holds' receipts, honouring the page's deletion cut-off (holds seen after it stay); a page row still at the slug protects them, holds bound to a page or filed under another slug are never touched, and no pages deletes nothing.
    const src = 'smoke-p6-g4-dpsh';
    const slug = 'smoke-p6-g4/dpsh';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const page = await engine.putPage(slug, { type: 'note', title: 'Holds', compiled_truth: 'holds body' }, { sourceId: src });
      const hold = async (fingerprint: string, holdSlug: string, pageId: number | null, seen: string) => (await engine.executeRaw<{ id: string }>(
        `INSERT INTO write_gate_holds(kind, source_id, slug, fingerprint, detector_version, tier, payload, page_id, created_at, last_seen_at)
         VALUES ('fact', $1, $2, $3, 1, 't', '{}'::jsonb, $4, '2020-01-01T00:00:00Z', $5::timestamptz) RETURNING id::text AS id`, [src, holdSlug, fingerprint, pageId, seen]))[0].id;
      const unbound = await hold('unbound', slug, null, '2020-01-02T00:00:00Z');
      const late = await hold('late', slug, null, '2030-01-01T00:00:00Z');
      await hold('other-slug', 'smoke-p6-g4/dpsh-other', null, '2020-01-02T00:00:00Z');
      await hold('bound', slug, 999991, '2020-01-02T00:00:00Z');
      for (const id of [unbound, late]) {
        await engine.executeRaw(`INSERT INTO write_gate_receipts(target_table, target_id, content_hash, tier, detector_version, verdict) VALUES ('write_gate_holds', $1, 'smoke-p6-g4-dpsh', 't', 1, 'flag')`, [id]);
      }
      await engine.executeRaw(`INSERT INTO write_gate_receipts(target_table, target_id, content_hash, tier, detector_version, verdict) VALUES ('facts', '999993', 'smoke-p6-g4-dpsh', 't', 1, 'flag')`);
      const holds = async () => (await engine.executeRaw<{ fingerprint: string }>(`SELECT fingerprint FROM write_gate_holds WHERE source_id = $1 ORDER BY fingerprint`, [src])).map(r => r.fingerprint);
      const receipts = async () => (await engine.executeRaw<{ target_id: string }>(`SELECT target_id FROM write_gate_receipts WHERE content_hash = 'smoke-p6-g4-dpsh' ORDER BY target_id`)).map(r => r.target_id);
      expect(await engine.deletePurgedSlugHolds(src, [])).toEqual({ write_gate_holds: 0, write_gate_receipts: 0 });
      // A page row still at the slug is a survivor: its unbound holds are not the purged page's.
      expect(await engine.deletePurgedSlugHolds(src, [{ slug }])).toEqual({ write_gate_holds: 0, write_gate_receipts: 0 });
      expect(await holds()).toEqual(['bound', 'late', 'other-slug', 'unbound']);
      await engine.executeRaw(`DELETE FROM pages WHERE id = $1`, [page.id]);
      // The cut-off keeps the hold seen after the page's deletion.
      expect(await engine.deletePurgedSlugHolds(src, [{ slug, deletedAt: '2025-01-01T00:00:00Z' }])).toEqual({ write_gate_holds: 1, write_gate_receipts: 1 });
      expect(await holds()).toEqual(['bound', 'late', 'other-slug']);
      expect(await receipts()).toEqual([late, '999993'].sort());
      expect(await engine.deletePurgedSlugHolds(src, [{ slug }])).toEqual({ write_gate_holds: 1, write_gate_receipts: 1 });
      expect(await holds()).toEqual(['bound', 'other-slug']);
      expect(await receipts()).toEqual(['999993']);
      expect(await engine.deletePurgedSlugHolds(src, [{ slug }])).toEqual({ write_gate_holds: 0, write_gate_receipts: 0 });
    } finally {
      await engine.executeRaw(`DELETE FROM write_gate_receipts WHERE content_hash = 'smoke-p6-g4-dpsh'`);
      await engine.executeRaw(`DELETE FROM write_gate_holds WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: deletePurgedSlugHolds
// smoke: deletePurgedSlugStoreRows
  deletePurgedSlugStoreRows: async () => {
    // Deletes the listed slugs' rows from each slug-keyed store (take proposals, open loops, edit notices, aliases, rename history) of the source and answers the rows removed per store; other slugs, other sources and the stores' other slug columns are kept, and no slugs removes nothing.
    const src = 'smoke-p6-g4-dpsr';
    const other = 'smoke-p6-g4-dpsr-other';
    const gone = ['smoke-p6-g4/dpsr-a', 'smoke-p6-g4/dpsr-b'];
    const keep = 'smoke-p6-g4/dpsr-keep';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
    const counts = async () => (await engine.executeRaw<Record<string, number>>(
      `SELECT (SELECT count(*) FROM take_proposals WHERE source_id = ANY($1::text[]))::int AS take_proposals,
              (SELECT count(*) FROM open_loops WHERE source_id = ANY($1::text[]))::int AS open_loops,
              (SELECT count(*) FROM core_edit_notices WHERE source_id = ANY($1::text[]))::int AS core_edit_notices,
              (SELECT count(*) FROM page_aliases WHERE source_id = ANY($1::text[]))::int AS page_aliases,
              (SELECT count(*) FROM slug_aliases WHERE source_id = ANY($1::text[]))::int AS slug_aliases,
              (SELECT count(*) FROM slug_rename_history WHERE source_id = ANY($1::text[]))::int AS slug_rename_history`, [[src, other]]))[0];
    try {
      const seed = async (sourceId: string, slug: string, tag: string) => {
        await engine.executeRaw(`INSERT INTO take_proposals(source_id, page_slug, content_hash, prompt_version, proposal_run_id, claim_text, kind, holder, weight, model_id) VALUES ($1, $2, $3, 'v', 'r', 'c', 'take', 'world', 0.5, 'm')`, [sourceId, slug, tag]);
        await engine.executeRaw(`INSERT INTO open_loops(source_id, dedup_key, loop_type, summary, detector, page_slug) VALUES ($1, $3, 'decision_pending', 's', 'manual', $2)`, [sourceId, slug, tag]);
        await engine.executeRaw(`INSERT INTO core_edit_notices(source_id, slug, actor) VALUES ($1, $2, 'smoke')`, [sourceId, slug]);
        await engine.executeRaw(`INSERT INTO page_aliases(source_id, alias_norm, slug) VALUES ($1, $3, $2)`, [sourceId, slug, `alias-${tag}`]);
        await engine.executeRaw(`INSERT INTO slug_aliases(source_id, alias_slug, canonical_slug) VALUES ($1, $3, $2)`, [sourceId, slug, `old-${tag}`]);
        await engine.executeRaw(`INSERT INTO slug_rename_history(source_id, old_slug, new_slug) VALUES ($1, $3, $2)`, [sourceId, slug, `old-${tag}`]);
      };
      const before = await counts();
      for (const slug of gone) await seed(src, slug, slug);
      await seed(src, keep, keep);
      await seed(other, gone[0], 'other');
      // The slug sits in a different column: alias_slug / old_slug are not the purged side, so these two survive.
      await engine.executeRaw(`INSERT INTO slug_aliases(source_id, alias_slug, canonical_slug) VALUES ($1, $2, 'smoke-p6-g4/dpsr-target')`, [src, gone[0]]);
      await engine.executeRaw(`INSERT INTO slug_rename_history(source_id, old_slug, new_slug) VALUES ($1, $2, 'smoke-p6-g4/dpsr-target')`, [src, gone[0]]);
      expect(await engine.deletePurgedSlugStoreRows(src, [])).toEqual({ removed: {}, secretStore: true });
      expect(await counts()).toEqual({ take_proposals: before.take_proposals + 4, open_loops: before.open_loops + 4, core_edit_notices: before.core_edit_notices + 4, page_aliases: before.page_aliases + 4, slug_aliases: before.slug_aliases + 5, slug_rename_history: before.slug_rename_history + 5 });
      expect(await engine.deletePurgedSlugStoreRows(src, gone)).toEqual({
        removed: { take_proposals: 2, open_loops: 2, core_edit_notices: 2, page_aliases: 2, slug_aliases: 2, slug_rename_history: 2 }, secretStore: true,
      });
      expect(await counts()).toEqual({ take_proposals: before.take_proposals + 2, open_loops: before.open_loops + 2, core_edit_notices: before.core_edit_notices + 2, page_aliases: before.page_aliases + 2, slug_aliases: before.slug_aliases + 3, slug_rename_history: before.slug_rename_history + 3 });
      expect(await engine.deletePurgedSlugStoreRows(src, [keep], { ifPresent: true })).toEqual({
        removed: { take_proposals: 1, open_loops: 1, core_edit_notices: 1, page_aliases: 1, slug_aliases: 1, slug_rename_history: 1 }, secretStore: true,
      });
    } finally {
      await engine.executeRaw(`DELETE FROM core_edit_notices WHERE source_id IN ($1, $2)`, [src, other]);
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [src, other]);
    }
  },
// end smoke: deletePurgedSlugStoreRows
// smoke: deleteTakesByIds
  deleteTakesByIds: async () => {
    // Deletes exactly the listed takes whatever their page, leaving the page's other takes; an empty list deletes nothing.
    const slugs = ['smoke-p6-g5/del-takes-a', 'smoke-p6-g5/del-takes-b'];
    try {
      const [a, b] = await Promise.all(slugs.map((slug) => engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'smoke body' })));
      await engine.addTakesBatch([
        { page_id: a!.id, row_num: 1, claim: 'smoke-p6-g5 a1', kind: 'take', holder: 'world' },
        { page_id: a!.id, row_num: 2, claim: 'smoke-p6-g5 a2', kind: 'take', holder: 'world' },
        { page_id: b!.id, row_num: 1, claim: 'smoke-p6-g5 b1', kind: 'take', holder: 'world' },
      ]);
      const claims = async () => (await engine.executeRaw<{ claim: string }>(`SELECT claim FROM takes WHERE page_id = ANY($1::int[]) ORDER BY claim`, [[a!.id, b!.id]])).map((r) => r.claim);
      const ids = Object.fromEntries((await engine.executeRaw<{ id: number; claim: string }>(`SELECT id, claim FROM takes WHERE page_id = ANY($1::int[])`, [[a!.id, b!.id]])).map((r) => [r.claim, Number(r.id)]));
      expect(await engine.deleteTakesByIds([])).toBeUndefined();
      expect(await claims()).toEqual(['smoke-p6-g5 a1', 'smoke-p6-g5 a2', 'smoke-p6-g5 b1']);
      await engine.deleteTakesByIds([ids['smoke-p6-g5 a1']!, ids['smoke-p6-g5 b1']!, 999_999_999]);
      expect(await claims()).toEqual(['smoke-p6-g5 a2']);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE slug = ANY($1::text[])`, [slugs]);
    }
  },
// end smoke: deleteTakesByIds
// smoke: detachFenceFactRows
  detachFenceFactRows: async () => {
    // Clears the fence row number of exactly the named facts (they keep existing); empty input detaches nothing.
    const src = 'smoke-p6-g6-src-det';
    const slug = 'smoke-p6-g6/det';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const { ids } = await engine.insertFacts([
        { fact: 'smoke-p6-g6 det one', source: 'smoke-p6-g6', row_num: 1, source_markdown_slug: slug },
        { fact: 'smoke-p6-g6 det two', source: 'smoke-p6-g6', row_num: 2, source_markdown_slug: slug },
      ], { source_id: src });
      expect(await engine.detachFenceFactRows([])).toBeUndefined();
      expect((await engine.listOccupiedFenceRowNums(src, slug)).sort()).toEqual([1, 2]);
      expect(await engine.detachFenceFactRows([ids[0]])).toBeUndefined();
      expect(await engine.listOccupiedFenceRowNums(src, slug)).toEqual([2]);
      const rows = await engine.executeRaw<{ id: string; row_num: number | null }>('SELECT id, row_num FROM facts WHERE source_id = $1 ORDER BY id', [src]);
      expect(rows.map((r) => [Number(r.id), r.row_num])).toEqual([[ids[0], null], [ids[1], 2]]);
    } finally {
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: detachFenceFactRows
// smoke: expireFenceFacts
  expireFenceFacts: async () => {
    // Expires and detaches the listed positioned facts the incoming fence does not restate, keeping restated rows, unlisted rows and unclaimed conversation-extractor rows.
    const src = 'smoke-p6-g3-expire-fence';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const slug = 'smoke-p6-g3/expire-fence';
      const mk = async (text: string, row: number, source = 'smoke-p6-g3') => {
        const f = await engine.insertFact({ fact: text, source, entity_slug: 'smoke-p6-g3/e' }, { source_id: src });
        await engine.executeRaw(`UPDATE facts SET source_markdown_slug = $2, row_num = $3 WHERE id = $1`, [f.id, slug, row]);
        return f.id;
      };
      const vis = async (id: number) => (await engine.executeRaw<{ visibility: string }>(`SELECT visibility FROM facts WHERE id = $1`, [id]))[0]!.visibility;
      const kept = await mk('smoke-p6-g3 fence kept', 1);
      const edited = await mk('smoke-p6-g3 fence edited', 2);
      const dropped = await mk('smoke-p6-g3 fence dropped', 3);
      const unlisted = await mk('smoke-p6-g3 fence unlisted', 4);
      const extractor = await mk('smoke-p6-g3 fence extractor', 5, 'cli:extract-conversation-facts:smoke');
      const incoming = JSON.stringify([
        { row_num: 1, fact: 'smoke-p6-g3 fence kept', visibility: await vis(kept) },
        { row_num: 2, fact: 'smoke-p6-g3 fence edited NEW TEXT', visibility: await vis(edited) },
      ]);
      await engine.expireFenceFacts(src, slug, incoming, [kept, edited, dropped, extractor]);
      const state = async (id: number) => (await engine.executeRaw<{ expired: boolean; row_num: number | null }>(
        `SELECT expired_at IS NOT NULL AS expired, row_num FROM facts WHERE id = $1`, [id]))[0]!;
      expect(await state(kept)).toEqual({ expired: false, row_num: 1 });
      expect(await state(edited)).toEqual({ expired: true, row_num: null });
      expect(await state(dropped)).toEqual({ expired: true, row_num: null });
      expect(await state(unlisted)).toEqual({ expired: false, row_num: 4 });
      expect(await state(extractor)).toEqual({ expired: false, row_num: 5 });
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: expireFenceFacts
// smoke: hasDeferralRoom
  hasDeferralRoom: async () => {
    // False only when a consumer renewed within the live window on the worktree's owner host lacks the capability; unknown worktrees and stale consumers leave room.
    const host = '00000000-0000-4000-8000-0000000065c1';
    const wt = (await engine.executeRaw<{ id: string }>(`INSERT INTO persistence_worktrees(owner_host_id) VALUES ($1::uuid) RETURNING id::text AS id`, [host]))[0]!.id;
    try {
      expect(await engine.hasDeferralRoom('00000000-0000-4000-8000-0000000065c2', 'smoke-cap', 60_000)).toBe(true);
      expect(await engine.hasDeferralRoom(wt, 'smoke-cap', 60_000)).toBe(true);
      await engine.executeRaw(
        `INSERT INTO persistence_consumers(host_id, pid, nonce, kind, mode, host_json_path, persistence_home, version, capabilities)
         VALUES ($1::uuid, 1, 'smoke-p6-g5-nonce', 'cli', 'full', '/smoke/host.json', '/smoke/home', 'smoke', ARRAY['smoke-cap']::text[])`, [host]);
      expect(await engine.hasDeferralRoom(wt, 'smoke-cap', 60_000)).toBe(true);
      expect(await engine.hasDeferralRoom(wt, 'smoke-other-cap', 60_000)).toBe(false);
      // A window shorter than the consumer's age does not count it as live.
      await engine.executeRaw(`UPDATE persistence_consumers SET renewed_at = now() - interval '1 hour' WHERE host_id = $1::uuid`, [host]);
      expect(await engine.hasDeferralRoom(wt, 'smoke-other-cap', 60_000)).toBe(true);
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_consumers WHERE host_id = $1::uuid`, [host]);
      await engine.executeRaw(`DELETE FROM persistence_worktrees WHERE id = $1::uuid`, [wt]);
    }
  },
// end smoke: hasDeferralRoom
// smoke: hasFenceAbsentHold
  hasFenceAbsentHold: async () => {
    // True only for a derived generation of that source, kind and owner key that is held with reason fence_absent; a live generation, another reason or another key is false.
    const src = 'smoke-p6-g3-fence-hold';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const gen = (owner: string, state: string, reason: string | null) => engine.executeRaw(
        `INSERT INTO derived_generations(source_id, kind, owner_key, state, operation_id, item_set_hash, held_reason) VALUES ($1, 'facts', $2, $3, 'smoke-op', 'smoke-hash', $4)`,
        [src, owner, state, reason]);
      await gen('smoke-p6-g3/held-absent', 'held', 'fence_absent');
      await gen('smoke-p6-g3/held-shrunk', 'held', 'shrunk');
      await gen('smoke-p6-g3/live', 'live', null);
      expect(await engine.hasFenceAbsentHold(src, 'facts', 'smoke-p6-g3/held-absent')).toBe(true);
      expect(await engine.hasFenceAbsentHold(src, 'facts', 'smoke-p6-g3/held-shrunk')).toBe(false);
      expect(await engine.hasFenceAbsentHold(src, 'facts', 'smoke-p6-g3/live')).toBe(false);
      expect(await engine.hasFenceAbsentHold(src, 'takes', 'smoke-p6-g3/held-absent')).toBe(false);
      expect(await engine.hasFenceAbsentHold('smoke-p6-g3-fence-hold-no-such-source', 'facts', 'smoke-p6-g3/held-absent')).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: hasFenceAbsentHold
// smoke: hasPositionedPageFacts
  hasPositionedPageFacts: async () => {
    // True only when the page has a positioned fact that is not a conversation-extractor row; unpositioned facts, extractor rows and other pages do not count.
    const src = 'smoke-p6-g3-positioned';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const mk = async (text: string, source: string, slug: string, row: number | null) => {
        const f = await engine.insertFact({ fact: text, source, entity_slug: 'smoke-p6-g3/e' }, { source_id: src });
        await engine.executeRaw(`UPDATE facts SET source_markdown_slug = $2, row_num = $3 WHERE id = $1`, [f.id, slug, row]);
      };
      await mk('smoke-p6-g3 positioned', 'smoke-p6-g3', 'smoke-p6-g3/pos-yes', 1);
      await mk('smoke-p6-g3 extractor only', 'cli:extract-conversation-facts:smoke', 'smoke-p6-g3/pos-extractor', 1);
      await mk('smoke-p6-g3 unpositioned', 'smoke-p6-g3', 'smoke-p6-g3/pos-loose', null);
      expect(await engine.hasPositionedPageFacts(src, 'smoke-p6-g3/pos-yes')).toBe(true);
      expect(await engine.hasPositionedPageFacts(src, 'smoke-p6-g3/pos-extractor')).toBe(false);
      expect(await engine.hasPositionedPageFacts(src, 'smoke-p6-g3/pos-loose')).toBe(false);
      expect(await engine.hasPositionedPageFacts(src, 'smoke-p6-g3/pos-absent')).toBe(false);
      expect(await engine.hasPositionedPageFacts('smoke-p6-g3-positioned-no-such-source', 'smoke-p6-g3/pos-yes')).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: hasPositionedPageFacts
// smoke: insertCanonicalTimelineRows
  insertCanonicalTimelineRows: async () => {
    // Timeline rows are inserted once per date, summary and source: a repeat keeps the first row, and an empty list writes nothing.
    const src = 'smoke-p6-g1-timeline';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const pageId = Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO pages(source_id, slug, type, title, compiled_truth) VALUES ($1, 'smoke-p6-g1/timeline', 'note', 't', 'x') RETURNING id`, [src]))[0].id);
      const rows = () => engine.executeRaw<{ date: string; summary: string; detail: string }>(
        `SELECT date::text AS date, summary, detail FROM timeline_entries WHERE page_id = $1 ORDER BY id`, [pageId]);
      expect(await engine.insertCanonicalTimelineRows(pageId, [])).toBeUndefined();
      expect(await rows()).toEqual([]);
      await engine.insertCanonicalTimelineRows(pageId, [
        { date: '2020-01-02', source: 'smoke-p6-g1', summary: 'one', detail: 'first' },
        { date: '2020-01-02', source: 'smoke-p6-g1', summary: 'one', detail: 'duplicate' },
        { date: '2020-01-03', source: 'smoke-p6-g1', summary: 'two', detail: 'second' },
      ]);
      expect(await rows()).toEqual([
        { date: '2020-01-02', summary: 'one', detail: 'first' },
        { date: '2020-01-03', summary: 'two', detail: 'second' },
      ]);
      await engine.insertCanonicalTimelineRows(pageId, [{ date: '2020-01-02', source: 'smoke-p6-g1', summary: 'one', detail: 'again' }]);
      expect(await rows()).toHaveLength(2);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: insertCanonicalTimelineRows
// smoke: issueOauthTokens
  issueOauthTokens: async () => {
    // Tokens are stored with their type, scopes, expiry and resource; an empty list writes nothing, a repeated hash and an unknown client are refused.
    const client = 'smoke-p6-g1-tok-client';
    const now = Math.floor(Date.now() / 1000);
    const token = { token_hash: 'smoke-p6-g1-tok-1', token_type: 'access' as const, client_id: client, scopes: ['read', 'write'], expires_at: now + 3600, resource: null, created_at: now };
    await engine.executeRaw(`INSERT INTO oauth_clients(client_id, client_name) VALUES ($1, 'smoke-p6-g1')`, [client]);
    try {
      expect(await engine.issueOauthTokens([])).toBeUndefined();
      expect(await engine.executeRaw(`SELECT 1 FROM oauth_tokens WHERE client_id = $1`, [client])).toHaveLength(0);
      await engine.issueOauthTokens([token, { ...token, token_hash: 'smoke-p6-g1-tok-2', token_type: 'refresh' as const, resource: 'http://smoke-p6-g1/r' }]);
      const rows = await engine.executeRaw<{ token_hash: string; token_type: string; scopes: string[]; expires_at: string | number; resource: string | null }>(
        `SELECT token_hash, token_type, scopes, expires_at, resource FROM oauth_tokens WHERE client_id = $1 ORDER BY token_hash`, [client]);
      expect(rows.map((r) => [r.token_hash, r.token_type, r.resource])).toEqual([['smoke-p6-g1-tok-1', 'access', null], ['smoke-p6-g1-tok-2', 'refresh', 'http://smoke-p6-g1/r']]);
      expect(rows[0].scopes).toEqual(['read', 'write']);
      expect(Number(rows[0].expires_at)).toBe(now + 3600);
      await expect(engine.issueOauthTokens([token])).rejects.toThrow();
      await expect(engine.issueOauthTokens([{ ...token, token_hash: 'smoke-p6-g1-tok-3', client_id: 'smoke-p6-g1-tok-no-client' }])).rejects.toThrow();
      expect(await engine.executeRaw(`SELECT 1 FROM oauth_tokens WHERE client_id = $1`, [client])).toHaveLength(2);
    } finally {
      await engine.executeRaw(`DELETE FROM oauth_clients WHERE client_id = $1`, [client]);
    }
  },
// end smoke: issueOauthTokens
// smoke: listArchivedSourceRows
  listArchivedSourceRows: async () => {
    // Lists only archived sources with their page count (soft-deleted pages included), newest archive first; an active source is not listed.
    const [older, newer, active] = ['smoke-p6-g3-arch-older', 'smoke-p6-g3-arch-newer', 'smoke-p6-g3-arch-active'];
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2), ($3, $3)`, [older, newer, active]);
    try {
      await engine.putPage('smoke-p6-g3/arch-live', { type: 'note', title: 'Live', compiled_truth: 'l' }, { sourceId: older });
      const gone = await engine.putPage('smoke-p6-g3/arch-gone', { type: 'note', title: 'Gone', compiled_truth: 'g' }, { sourceId: older });
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE id = $1`, [gone.id]);
      await engine.putPage('smoke-p6-g3/arch-active-page', { type: 'note', title: 'Active', compiled_truth: 'a' }, { sourceId: active });
      await engine.executeRaw(`UPDATE sources SET archived = true, archived_at = now() - interval '2 days', archive_expires_at = now() + interval '5 days' WHERE id = $1`, [older]);
      await engine.executeRaw(`UPDATE sources SET archived = true, archived_at = now() - interval '1 day', archive_expires_at = now() + interval '6 days' WHERE id = $1`, [newer]);
      const rows = await engine.listArchivedSourceRows();
      const mine = rows.filter((r) => r.id.startsWith('smoke-p6-g3-arch-'));
      expect(mine.map((r) => [r.id, r.name, r.page_count])).toEqual([[newer, newer, 0], [older, older, 2]]);
      expect(mine[0]!.archived_at).toBeTruthy();
      expect(mine[0]!.archive_expires_at).toBeTruthy();
      expect(rows.every((r) => r.id !== active)).toBe(true);
      expect(rows.map((r) => r.id).indexOf(newer)).toBeLessThan(rows.map((r) => r.id).indexOf(older));
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2, $3)`, [older, newer, active]);
    }
  },
// end smoke: listArchivedSourceRows
// smoke: listCallOffCueFacts
  listCallOffCueFacts: async () => {
    // Lists the active dated pool facts of the asked (source, entity) pairs whose text calls something off; an ordinary fact, an undated cue, an expired cue and an unasked entity are left out.
    const src = 'smoke-p6-g2-call-off';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const mk = (fact: string, entity: string, extra: Record<string, unknown> = {}) => engine.insertFact(
        { fact, source: 'smoke-p6-g2', entity_slug: entity, valid_from: new Date('2024-01-01T00:00:00Z'), embedding: unitEmbedding(), ...extra }, { source_id: src });
      const cue = await mk('smoke-p6-g2 the launch was cancelled last week', 'projects/smoke-p6-g2-launch');
      await mk('smoke-p6-g2 the launch is on track', 'projects/smoke-p6-g2-launch');
      await mk('smoke-p6-g2 the undated launch was cancelled', 'projects/smoke-p6-g2-launch', { valid_from: undefined });
      const expired = await mk('smoke-p6-g2 the old launch was called off', 'projects/smoke-p6-g2-launch');
      await engine.executeRaw(`UPDATE facts SET expired_at = now() WHERE id = $1`, [expired.id]);
      await mk('smoke-p6-g2 the other launch was cancelled', 'projects/smoke-p6-g2-other');
      const scope = { sourceId: src, worldOnly: false, excludePrivate: false };
      const rows = await engine.listCallOffCueFacts(scope, [{ source_id: src, entity_slug: 'projects/smoke-p6-g2-launch' }]);
      expect(rows.map((r) => Number(r.id))).toEqual([cue.id]);
      expect(rows[0]).toMatchObject({ fact: 'smoke-p6-g2 the launch was cancelled last week', entity_slug: 'projects/smoke-p6-g2-launch' });
      expect(await engine.listCallOffCueFacts(scope, [])).toEqual([]);
      expect(await engine.listCallOffCueFacts(scope, [{ source_id: src, entity_slug: 'projects/smoke-p6-g2-unrelated' }])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listCallOffCueFacts
// smoke: listDerivedStreamSlugs
  listDerivedStreamSlugs: async () => {
    // Maps fact, take and page ids of the source to their stream refs and slugs; ids of another source or no ids list nothing.
    const src = 'smoke-p6-g6-src-dss';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const page = await engine.putPage('smoke-p6-g6/dss', { type: 'note', title: 'Dss', compiled_truth: 'body.' }, { sourceId: src });
      const fact = await engine.insertFact({ fact: 'smoke-p6-g6 dss fact', source: 'smoke-p6-g6', entity_slug: 'smoke-p6-g6/dss-entity' }, { source_id: src });
      await engine.addTakesBatch([{ page_id: page.id, row_num: 1, claim: 'smoke-p6-g6 dss take', kind: 'take', holder: 'world', weight: 0.5 }]);
      const take = (await engine.listTakes({ page_id: page.id }))[0];
      const rows = await engine.listDerivedStreamSlugs(src, [fact.id], [take.id], [page.id]);
      expect([...rows].sort((a, b) => (a.ref < b.ref ? -1 : 1))).toEqual([
        { ref: `facts:${fact.id}`, slug: 'smoke-p6-g6/dss-entity' },
        { ref: `pages:${page.id}`, slug: 'smoke-p6-g6/dss' },
        { ref: `takes:${take.id}`, slug: 'smoke-p6-g6/dss' },
      ]);
      expect(await engine.listDerivedStreamSlugs('smoke-p6-g6-src-dss-none', [fact.id], [take.id], [page.id])).toEqual([]);
      expect(await engine.listDerivedStreamSlugs(src, [], [], [])).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM belief_events WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: listDerivedStreamSlugs
// smoke: listFactsAboveWriter
  listFactsAboveWriter: async () => {
    // Lists the page's live positioned facts ranked above the transaction's declared writer tier; nothing is above an undeclared writer, and expired or detached rows never count.
    const src = 'smoke-p6-g6-src-faw';
    const slug = 'smoke-p6-g6/faw';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const { ids } = await engine.insertFacts([
        { fact: 'smoke-p6-g6 faw one', source: 'smoke-p6-g6', row_num: 1, source_markdown_slug: slug },
        { fact: 'smoke-p6-g6 faw two', source: 'smoke-p6-g6', row_num: 2, source_markdown_slug: slug },
        { fact: 'smoke-p6-g6 faw three', source: 'smoke-p6-g6', row_num: 3, source_markdown_slug: slug },
      ], { source_id: src });
      await engine.executeRaw('UPDATE facts SET expired_at = now() WHERE id = $1', [ids[1]]);
      await engine.detachFenceFactRows([ids[2]]);
      expect(await engine.listFactsAboveWriter(src, slug)).toEqual([]); // stored `unknown` is not above an undeclared (`unknown`) writer
      await engine.transaction(async (tx) => {
        await tx.executeRaw(`SELECT set_config('gbrain.write_trust_tier', 'external_untrusted', true)`);
        expect(await tx.listFactsAboveWriter(src, slug)).toEqual([{ id: ids[0], trust_tier: 'unknown' }]);
        expect(await tx.listFactsAboveWriter(src, 'smoke-p6-g6/faw-other')).toEqual([]);
      });
    } finally {
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: listFactsAboveWriter
// smoke: listFactsForRelevance
  listFactsForRelevance: async () => {
    // The entity arm pools a named entity's active facts, the entity_ended arm its ended ones, and the keyword arm facts that match the terms; with no vector similarity is null.
    const src = 'smoke-p6-g5-relevance';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const scope = { sourceId: src, worldOnly: false, excludePrivate: false };
      const entity = { sourceId: src, slug: 'smoke-p6-g5/ent' };
      expect(await engine.listFactsForRelevance({ arm: 'entity', scope, vector: null, entity, limit: 10 })).toEqual([]);
      const base = { source: 'smoke-p6-g5', entity_slug: 'smoke-p6-g5/ent', valid_from: new Date('2020-01-01T00:00:00Z') };
      await engine.insertFact({ ...base, fact: 'smoke-p6-g5 zebra stripes are active' }, { source_id: src });
      await engine.insertFact({ ...base, fact: 'smoke-p6-g5 ended claim', valid_until: new Date('2021-01-01T00:00:00Z') }, { source_id: src });
      await engine.insertFact({ ...base, fact: 'smoke-p6-g5 other entity', entity_slug: 'smoke-p6-g5/other' }, { source_id: src });
      const active = await engine.listFactsForRelevance({ arm: 'entity', scope, vector: null, entity, limit: 10 });
      expect(active.map((r) => r.fact)).toEqual(['smoke-p6-g5 zebra stripes are active']);
      expect(active[0]).toMatchObject({ source_id: src, entity_slug: 'smoke-p6-g5/ent', similarity: null });
      const ended = await engine.listFactsForRelevance({ arm: 'entity_ended', scope, vector: null, entity, limit: 10 });
      expect(ended.map((r) => r.fact)).toEqual(['smoke-p6-g5 ended claim']);
      const keyword = await engine.listFactsForRelevance({ arm: 'keyword', scope, vector: null, terms: 'zebra', limit: 10 });
      expect(keyword.map((r) => r.fact)).toEqual(['smoke-p6-g5 zebra stripes are active']);
      expect(await engine.listFactsForRelevance({ arm: 'keyword', scope, vector: null, terms: 'qqqnomatch', limit: 10 })).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listFactsForRelevance
// smoke: listFenceCensusPagesById
  listFenceCensusPagesById: async () => {
    // A source's pages come back by id after the cursor, at most the limit; the bodies are returned only for a live page that mentions a fence marker.
    const src = 'smoke-p6-g2-fence-byid';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const plain = await engine.putPage('smoke/p6-g2/plain', { type: 'note', title: 'Plain', compiled_truth: 'no marker here.' }, { sourceId: src });
      const fenced = await engine.putPage('smoke/p6-g2/fenced', { type: 'note', title: 'Fenced', compiled_truth: 'x\n<!--- gbrain:facts:begin -->\ny' }, { sourceId: src });
      const rows = await engine.listFenceCensusPagesById(src, 0, 10);
      expect(rows.map((r) => r.slug)).toEqual(['smoke/p6-g2/plain', 'smoke/p6-g2/fenced']);
      expect(rows.map((r) => Number(r.id))).toEqual([plain.id, fenced.id]);
      expect(rows[0]).toMatchObject({ live: true, compiled_truth: null, timeline: null });
      expect(rows[1]!.live).toBe(true);
      expect(rows[1]!.compiled_truth).toContain('gbrain:facts:');
      expect((await engine.listFenceCensusPagesById(src, plain.id, 10)).map((r) => r.slug)).toEqual(['smoke/p6-g2/fenced']);
      expect(await engine.listFenceCensusPagesById(src, 0, 1)).toHaveLength(1);
      expect(await engine.listFenceCensusPagesById('smoke-p6-g2-no-such-source', 0, 10)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listFenceCensusPagesById
// smoke: listFenceCensusPagesUpdated
  listFenceCensusPagesUpdated: async () => {
    // Pages updated at or after the lower bound come back by (updated_at, id), resuming strictly after the cursor, at most the limit.
    const src = 'smoke-p6-g2-fence-updated';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const a = await engine.putPage('smoke/p6-g2/old', { type: 'note', title: 'Old', compiled_truth: 'old.' }, { sourceId: src });
      const b = await engine.putPage('smoke/p6-g2/mid', { type: 'note', title: 'Mid', compiled_truth: 'mid.' }, { sourceId: src });
      const c = await engine.putPage('smoke/p6-g2/new', { type: 'note', title: 'New', compiled_truth: 'new.' }, { sourceId: src });
      await engine.executeRaw(`UPDATE pages SET updated_at = '2020-01-01T00:00:00Z' WHERE id = $1`, [a.id]);
      await engine.executeRaw(`UPDATE pages SET updated_at = '2020-01-02T00:00:00Z' WHERE id = $1`, [b.id]);
      await engine.executeRaw(`UPDATE pages SET updated_at = '2020-01-03T00:00:00Z' WHERE id = $1`, [c.id]);
      const all = await engine.listFenceCensusPagesUpdated(src, '2020-01-01T00:00:00Z', null, 10);
      expect(all.map((r) => Number(r.id))).toEqual([a.id, b.id, c.id]);
      const later = await engine.listFenceCensusPagesUpdated(src, '2020-01-02T00:00:00Z', null, 10);
      expect(later.map((r) => Number(r.id))).toEqual([b.id, c.id]);
      const after = await engine.listFenceCensusPagesUpdated(src, '2020-01-01T00:00:00Z', { at: '2020-01-02T00:00:00Z', id: b.id }, 10);
      expect(after.map((r) => Number(r.id))).toEqual([c.id]);
      expect(await engine.listFenceCensusPagesUpdated(src, '2020-01-01T00:00:00Z', null, 2)).toHaveLength(2);
      expect(await engine.listFenceCensusPagesUpdated(src, '2030-01-01T00:00:00Z', null, 10)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listFenceCensusPagesUpdated
// smoke: listFenceFactRows
  listFenceFactRows: async () => {
    // Under a lower declared writer, lists the page's live fence rows the incoming fence does not restate as they are (above: true); an undeclared writer holds none, and a restated row is left out.
    const src = 'smoke-p6-g6-src-ffr';
    const slug = 'smoke-p6-g6/ffr';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const { ids } = await engine.insertFacts([
        { fact: 'smoke-p6-g6 ffr one', source: 'smoke-p6-g6', visibility: 'private', row_num: 1, source_markdown_slug: slug },
        { fact: 'smoke-p6-g6 ffr two', source: 'smoke-p6-g6', visibility: 'private', row_num: 2, source_markdown_slug: slug },
      ], { source_id: src });
      const incoming = JSON.stringify([{ row_num: 1, fact: 'smoke-p6-g6 ffr one', visibility: 'private' }]);
      const target = { sourceId: src, slug, incoming };
      expect(await engine.listFenceFactRows(target)).toEqual([]);
      await engine.transaction(async (tx) => {
        await tx.executeRaw(`SELECT set_config('gbrain.write_trust_tier', 'external_untrusted', true)`);
        // Row 1 is restated unchanged; row 2 is not stated and sits above the writer.
        const rows = await tx.listFenceFactRows(target);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ id: ids[1], row_num: 2, fact: 'smoke-p6-g6 ffr two', visibility: 'private', trust_tier: 'unknown', above: true, opened: false });
        const none = await tx.listFenceFactRows({ ...target, incoming: JSON.stringify([]) });
        expect(none.map((r) => r.row_num)).toEqual([1, 2]);
        expect(await tx.listFenceFactRows({ ...target, slug: 'smoke-p6-g6/ffr-other' })).toEqual([]);
      });
    } finally {
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: listFenceFactRows
// smoke: listGuardedTakeRows
  listGuardedTakeRows: async () => {
    // Under a lower declared writer, lists the takes a batch would remove, replace or deactivate, by page and row; an empty batch or an undeclared writer reads none.
    const slug = 'smoke-p6-g6/gtr';
    try {
      const page = await engine.putPage(slug, { type: 'note', title: 'Gtr', compiled_truth: 'c.' });
      await engine.addTakesBatch([1, 2, 3].map((n) => ({ page_id: page.id, row_num: n, claim: `smoke-p6-g6 gtr ${n}`, kind: 'take' as const, holder: 'world', weight: 0.5 })));
      const takes = await engine.listTakes({ page_id: page.id });
      const idOf = (row: number) => takes.find((t) => t.row_num === row)!.id;
      const q = {
        incoming: [
          { page_id: page.id, row_num: 1, claim: 'smoke-p6-g6 gtr changed', kind: 'take', holder: 'world', active: true },
          { page_id: page.id, row_num: 3, claim: 'smoke-p6-g6 gtr 3', kind: 'take', holder: 'world', active: false },
        ],
        gone: [{ page_id: page.id, row_num: 2 }],
      };
      expect(await engine.listGuardedTakeRows({ incoming: [], gone: [] })).toEqual([]);
      expect(await engine.listGuardedTakeRows(q)).toEqual([]);
      await engine.transaction(async (tx) => {
        await tx.executeRaw(`SELECT set_config('gbrain.write_trust_tier', 'external_untrusted', true)`);
        expect(await tx.listGuardedTakeRows(q)).toEqual([
          { id: idOf(1), page_id: page.id, row_num: 1, trust_tier: 'unknown', change: 'replaced' },
          { id: idOf(2), page_id: page.id, row_num: 2, trust_tier: 'unknown', change: 'removed' },
          { id: idOf(3), page_id: page.id, row_num: 3, trust_tier: 'unknown', change: 'deactivated' },
        ]);
        // A row the batch restates unchanged is not listed.
        expect(await tx.listGuardedTakeRows({ incoming: [{ page_id: page.id, row_num: 1, claim: 'smoke-p6-g6 gtr 1', kind: 'take', holder: 'world', active: true }], gone: [] })).toEqual([]);
      });
    } finally {
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1 AND slug = $2', ['default', slug]);
    }
  },
// end smoke: listGuardedTakeRows
// smoke: listHeldRows
  listHeldRows: async () => {
    // Lists the page's take or timeline rows ranked above the named writer (id order, with the stored tier); an equal or higher writer, other ids, no ids and an unknown table list nothing or refuse.
    const slug = 'smoke-p6-g6/hr';
    try {
      const page = await engine.putPage(slug, { type: 'note', title: 'Hr', compiled_truth: 'c.' });
      await engine.addTakesBatch([1, 2].map((n) => ({ page_id: page.id, row_num: n, claim: `smoke-p6-g6 hr ${n}`, kind: 'take' as const, holder: 'world', weight: 0.5 })));
      const ids = (await engine.listTakes({ page_id: page.id })).map((t) => t.id).sort((a, b) => a - b);
      const q = { table: 'takes' as const, pageId: page.id, ids };
      expect(await engine.listHeldRows({ ...q, writer: 'external_untrusted' })).toEqual(ids.map((id) => ({ id, trust_tier: 'unknown' })));
      expect(await engine.listHeldRows({ ...q, writer: 'unknown' })).toEqual([]);
      expect(await engine.listHeldRows({ ...q, writer: 'user_confirmed' })).toEqual([]);
      expect(await engine.listHeldRows({ ...q })).toEqual([]); // the undeclared writer is `unknown`
      expect(await engine.listHeldRows({ ...q, ids: [ids[0]], writer: 'external_untrusted' })).toEqual([{ id: ids[0], trust_tier: 'unknown' }]);
      expect(await engine.listHeldRows({ ...q, pageId: page.id + 999_999, writer: 'external_untrusted' })).toEqual([]);
      expect(await engine.listHeldRows({ ...q, ids: [], writer: 'external_untrusted' })).toEqual([]);
      await engine.addTimelineEntry(slug, { date: '2024-01-02', source: 'smoke', summary: 'hr entry' });
      const [entry] = await engine.executeRaw<{ id: string }>('SELECT id FROM timeline_entries WHERE page_id = $1', [page.id]);
      expect(await engine.listHeldRows({ table: 'timeline_entries', pageId: page.id, ids: [Number(entry.id)], writer: 'external_untrusted' })).toEqual([{ id: Number(entry.id), trust_tier: 'unknown' }]);
      await expect(engine.listHeldRows({ table: 'pages' as unknown as 'takes', pageId: page.id, ids })).rejects.toThrow(/unknown table/);
    } finally {
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1 AND slug = $2', ['default', slug]);
    }
  },
// end smoke: listHeldRows
// smoke: listLiveFencePageIds
  listLiveFencePageIds: async () => {
    // Empty input short-circuits; only the ids of pages that exist and are not soft-deleted come back.
    const src = 'smoke-p6-g2-fence-live';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const live = await engine.putPage('smoke/p6-g2/live', { type: 'note', title: 'Live', compiled_truth: 'live.' }, { sourceId: src });
      const dead = await engine.putPage('smoke/p6-g2/dead', { type: 'note', title: 'Dead', compiled_truth: 'dead.' }, { sourceId: src });
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE id = $1`, [dead.id]);
      expect(await engine.listLiveFencePageIds([])).toEqual([]);
      expect(await engine.listLiveFencePageIds([live.id, dead.id, 987_654_321])).toEqual([live.id]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listLiveFencePageIds
// smoke: listNearestFacts
  listNearestFacts: async () => {
    // Lists the pool facts nearest the query vector, closest first, with similarity, at most the limit; a fact of another model or source, an expired fact and an un-embedded fact are left out.
    const src = 'smoke-p6-g2-nearest';
    const other = 'smoke-p6-g2-nearest-other';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
    try {
      const column = (await engine.readFactsEmbeddingColumn())!;
      const axis = (i: number) => { const e = new Float32Array(DIM); e[i] = 1; return e; };
      const mk = (fact: string, i: number, model: string, source = src) =>
        engine.insertFact({ fact, source: 'smoke-p6-g2', embedding: axis(i), embedding_model: model }, { source_id: source });
      const near = await mk('smoke-p6-g2 nearest same axis', 0, 'smoke-p6-g2-model');
      const far = await mk('smoke-p6-g2 nearest orthogonal', 1, 'smoke-p6-g2-model');
      await mk('smoke-p6-g2 nearest other model', 0, 'smoke-p6-g2-other-model');
      await mk('smoke-p6-g2 nearest other source', 0, 'smoke-p6-g2-model', other);
      const gone = await mk('smoke-p6-g2 nearest expired', 0, 'smoke-p6-g2-model');
      await engine.executeRaw(`UPDATE facts SET expired_at = now() WHERE id = $1`, [gone.id]);
      const bare = await mk('smoke-p6-g2 nearest no vector', 0, 'smoke-p6-g2-model');
      await engine.executeRaw(`UPDATE facts SET embedding = NULL WHERE id = $1`, [bare.id]);
      const query = (limit: number, extra: Record<string, unknown> = {}) => ({
        scope: { sourceId: src, worldOnly: false, excludePrivate: false },
        vector: { literal: `[${Array.from(axis(0)).join(',')}]`, type: column.type as 'vector' | 'halfvec', model: 'smoke-p6-g2-model', dims: DIM },
        declared: column.dims > 0, limit, ...extra,
      });
      const rows = await engine.listNearestFacts(query(10));
      expect(rows.map((r) => Number(r.id))).toEqual([near.id, far.id]);
      expect(Number(rows[0]!.similarity)).toBeCloseTo(1, 3);
      expect(Number(rows[1]!.similarity)).toBeCloseTo(0, 3);
      expect((await engine.listNearestFacts(query(1))).map((r) => Number(r.id))).toEqual([near.id]);
      expect((await engine.listNearestFacts(query(10, { hnswIterativeScan: 'off' }))).map((r) => Number(r.id))).toEqual([near.id, far.id]);
      expect(await engine.listNearestFacts(query(10, { scope: { sourceId: 'smoke-p6-g2-no-such-source', worldOnly: false, excludePrivate: false } }))).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = ANY($1::text[])`, [[src, other]]);
    }
  },
// end smoke: listNearestFacts
// smoke: listOccupiedFenceRowNums
  listOccupiedFenceRowNums: async () => {
    // Lists the row numbers of the page's live positioned facts; expired, detached and other-page rows do not hold a number.
    const src = 'smoke-p6-g6-src-ofr';
    const slug = 'smoke-p6-g6/ofr';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      expect(await engine.listOccupiedFenceRowNums(src, slug)).toEqual([]);
      const { ids } = await engine.insertFacts([
        { fact: 'smoke-p6-g6 ofr one', source: 'smoke-p6-g6', row_num: 1, source_markdown_slug: slug },
        { fact: 'smoke-p6-g6 ofr two', source: 'smoke-p6-g6', row_num: 2, source_markdown_slug: slug },
        { fact: 'smoke-p6-g6 ofr three', source: 'smoke-p6-g6', row_num: 3, source_markdown_slug: slug },
        { fact: 'smoke-p6-g6 ofr four', source: 'smoke-p6-g6', row_num: 4, source_markdown_slug: slug },
        { fact: 'smoke-p6-g6 ofr other', source: 'smoke-p6-g6', row_num: 1, source_markdown_slug: 'smoke-p6-g6/ofr-other' },
      ], { source_id: src });
      await engine.executeRaw('UPDATE facts SET expired_at = now() WHERE id = $1', [ids[1]]);
      await engine.detachFenceFactRows([ids[2]]);
      expect((await engine.listOccupiedFenceRowNums(src, slug)).sort()).toEqual([1, 4]);
      expect(await engine.listOccupiedFenceRowNums('smoke-p6-g6-src-ofr-none', slug)).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: listOccupiedFenceRowNums
// smoke: listPageFenceFactCells
  listPageFenceFactCells: async () => {
    // Lists every positioned fact (row_num set) of the page, expired ones too, with row number, claim and visibility; unpositioned facts and other pages' facts are left out.
    const src = 'smoke-p6-g3-fence-cells';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const slug = 'smoke-p6-g3/cells';
      const mk = async (text: string) => (await engine.insertFact({ fact: text, source: 'smoke-p6-g3', entity_slug: 'smoke-p6-g3/e' }, { source_id: src })).id;
      const live = await mk('smoke-p6-g3 cell live');
      const expired = await mk('smoke-p6-g3 cell expired');
      const loose = await mk('smoke-p6-g3 cell unpositioned');
      const elsewhere = await mk('smoke-p6-g3 cell elsewhere');
      await engine.executeRaw(`UPDATE facts SET source_markdown_slug = $2, row_num = 1 WHERE id = $1`, [live, slug]);
      await engine.executeRaw(`UPDATE facts SET source_markdown_slug = $2, row_num = 2, expired_at = now() WHERE id = $1`, [expired, slug]);
      await engine.executeRaw(`UPDATE facts SET source_markdown_slug = $2 WHERE id = $1`, [loose, slug]);
      await engine.executeRaw(`UPDATE facts SET source_markdown_slug = 'smoke-p6-g3/cells-other', row_num = 1 WHERE id = $1`, [elsewhere]);
      const rows = (await engine.listPageFenceFactCells(src, slug)).sort((a, b) => a.row_num - b.row_num);
      expect(rows.map((r) => [r.row_num, r.fact])).toEqual([[1, 'smoke-p6-g3 cell live'], [2, 'smoke-p6-g3 cell expired']]);
      expect(rows.every((r) => r.visibility === 'private' || r.visibility === 'world')).toBe(true);
      expect(await engine.listPageFenceFactCells(src, 'smoke-p6-g3/cells-absent')).toEqual([]);
      expect(await engine.listPageFenceFactCells('smoke-p6-g3-fence-cells-no-such-source', slug)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listPageFenceFactCells
// smoke: listPageSecretOccurrences
  listPageSecretOccurrences: async () => {
    // Lists the uncommitted page-level secret occurrences (id as text, page id) of the given pages; committed occurrences, other pages' and no pages read nothing.
    const src = 'smoke-p6-g4-lpso';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const a = await engine.putPage('smoke-p6-g4/lpso-a', { type: 'note', title: 'A', compiled_truth: 'a' }, { sourceId: src });
      const b = await engine.putPage('smoke-p6-g4/lpso-b', { type: 'note', title: 'B', compiled_truth: 'b' }, { sourceId: src });
      expect(await engine.listPageSecretOccurrences([a.id, b.id])).toEqual([]);
      await engine.executeRaw(`INSERT INTO secret_store(id, source_id, rule, ciphertext, nonce, tag, key_id, value_mac) VALUES ('ss_5a0e6a4c0001', $1, 'rule', 'c', 'n', 't', $2, $3)`, [src, '0123456789abcdef', 'a'.repeat(64)]);
      const occurrence = async (pageId: number, commit: string | null) => (await engine.executeRaw<{ id: string }>(
        `INSERT INTO secret_store_occurrence(entry_id, source_id, page_id, field, origin, commit_sha) VALUES ('ss_5a0e6a4c0001', $1, $2, 'compiled_truth', 'capture', $3) RETURNING id::text AS id`, [src, pageId, commit]))[0].id;
      const open = await occurrence(a.id, null);
      await occurrence(a.id, 'abc123');
      const bOpen = await occurrence(b.id, null);
      expect(await engine.listPageSecretOccurrences([a.id])).toEqual([{ id: open, page_id: a.id }]);
      expect((await engine.listPageSecretOccurrences([a.id, b.id])).map(o => o.id).sort()).toEqual([open, bOpen].sort());
      expect(await engine.listPageSecretOccurrences([987654332])).toEqual([]);
      expect(await engine.listPageSecretOccurrences([])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM secret_store WHERE id = 'ss_5a0e6a4c0001'`);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listPageSecretOccurrences
// smoke: listPageTakeRowNums
  listPageTakeRowNums: async () => {
    // Returns the row number of every take of the page as numbers, and an empty list for a page without takes.
    const src = 'smoke-p6-g3-take-rows';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const page = await engine.putPage('smoke-p6-g3/take-rows', { type: 'note', title: 'Smoke take rows', compiled_truth: 't' }, { sourceId: src });
      const bare = await engine.putPage('smoke-p6-g3/take-rows-bare', { type: 'note', title: 'Smoke take rows bare', compiled_truth: 't' }, { sourceId: src });
      await engine.executeRaw(
        `INSERT INTO takes(page_id, row_num, claim, kind, holder) VALUES ($1, 4, 'c4', 'take', 'world'), ($1, 2, 'c2', 'take', 'world'), ($1, 7, 'c7', 'take', 'world')`, [page.id]);
      expect((await engine.listPageTakeRowNums(page.id)).sort((a, b) => a - b)).toEqual([2, 4, 7]);
      expect(await engine.listPageTakeRowNums(bare.id)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listPageTakeRowNums
// smoke: listPagesByOriginPath
  listPagesByOriginPath: async () => {
    // Lists only the source's live pages that record a source_path, by slug in byte order, with a head cut at 400 characters; other sources, soft-deleted and pathless pages are left out.
    const src = 'smoke-p6-g3-origin';
    const other = 'smoke-p6-g3-origin-other';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
    try {
      const long = 'x'.repeat(450);
      await engine.putPage('smoke-p6-g3/origin-b', { type: 'note', title: 'Smoke origin b', compiled_truth: long, source_path: 'notes/b.md' }, { sourceId: src });
      await engine.putPage('smoke-p6-g3/origin-a', { type: 'note', title: 'Smoke origin a', compiled_truth: 'short head', source_path: 'notes/a.md' }, { sourceId: src });
      await engine.putPage('smoke-p6-g3/origin-nopath', { type: 'note', title: 'Smoke origin nopath', compiled_truth: 'no path' }, { sourceId: src });
      await engine.putPage('smoke-p6-g3/origin-deleted', { type: 'note', title: 'Smoke origin deleted', compiled_truth: 'gone', source_path: 'notes/d.md' }, { sourceId: src });
      await engine.putPage('smoke-p6-g3/origin-elsewhere', { type: 'note', title: 'Smoke origin elsewhere', compiled_truth: 'else', source_path: 'notes/e.md' }, { sourceId: other });
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE source_id = $1 AND slug = 'smoke-p6-g3/origin-deleted'`, [src]);
      const rows = await engine.listPagesByOriginPath(src);
      expect(rows.map((r) => [r.slug, r.source_path, r.title])).toEqual([
        ['smoke-p6-g3/origin-a', 'notes/a.md', 'Smoke origin a'], ['smoke-p6-g3/origin-b', 'notes/b.md', 'Smoke origin b']]);
      expect(rows[0]!.head).toBe('short head');
      expect(rows[1]!.head).toBe('x'.repeat(400));
      expect(rows.every((r) => typeof r.id === 'number' && r.revision.length > 0)).toBe(true);
      expect(await engine.listPagesByOriginPath('smoke-p6-g3-origin-no-such-source')).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE source_id IN ($1, $2)`, [src, other]);
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [src, other]);
    }
  },
// end smoke: listPagesByOriginPath
// smoke: listPoolEntityPairs
  listPoolEntityPairs: async () => {
    // Lists the distinct (source, entity) pairs with an active fact in the filtered pool, by source then slug; a fact with no entity, an expired fact and an entity outside the filter are left out.
    const src = 'smoke-p6-g2-entity-pairs';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const mk = (fact: string, entity: string | null) => engine.insertFact({ fact, source: 'smoke-p6-g2', entity_slug: entity, embedding: unitEmbedding() }, { source_id: src });
      await mk('smoke-p6-g2 pair b one', 'people/smoke-p6-g2-b');
      await mk('smoke-p6-g2 pair b two', 'people/smoke-p6-g2-b');
      await mk('smoke-p6-g2 pair a', 'people/smoke-p6-g2-a');
      await mk('smoke-p6-g2 no entity', null);
      const expired = await mk('smoke-p6-g2 pair expired', 'people/smoke-p6-g2-expired');
      await engine.executeRaw(`UPDATE facts SET expired_at = now() WHERE id = $1`, [expired.id]);
      const scope = { sourceId: src, worldOnly: false, excludePrivate: false };
      expect(await engine.listPoolEntityPairs(scope, {})).toEqual([
        { source_id: src, entity_slug: 'people/smoke-p6-g2-a' },
        { source_id: src, entity_slug: 'people/smoke-p6-g2-b' },
      ]);
      expect(await engine.listPoolEntityPairs(scope, { entities: [{ sourceId: src, slug: 'people/smoke-p6-g2-b' }] })).toEqual([{ source_id: src, entity_slug: 'people/smoke-p6-g2-b' }]);
      expect((await engine.listPoolEntityPairs(scope, { includeExpired: true })).map((p) => p.entity_slug)).toContain('people/smoke-p6-g2-expired');
      expect(await engine.listPoolEntityPairs({ ...scope, sourceId: 'smoke-p6-g2-no-such-source' }, {})).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listPoolEntityPairs
// smoke: listPoolUnbackedKeys
  listPoolUnbackedKeys: async () => {
    // Lists the asked entity keys that hold an active pool fact and have no live page, by source then slug and at most the limit; a backed key, an expired fact's key and an unasked key are left out.
    const src = 'smoke-p6-g2-unbacked';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      await engine.putPage('people/smoke-p6-g2-backed', { type: 'person', title: 'Backed', compiled_truth: 'backed.' }, { sourceId: src });
      const mk = (entity: string) => engine.insertFact({ fact: `smoke-p6-g2 about ${entity}`, source: 'smoke-p6-g2', entity_slug: entity, embedding: unitEmbedding() }, { source_id: src });
      await mk('people/smoke-p6-g2-backed');
      await mk('people/smoke-p6-g2-ghost-b');
      await mk('people/smoke-p6-g2-ghost-a');
      await mk('people/smoke-p6-g2-unasked');
      const expired = await mk('people/smoke-p6-g2-ghost-expired');
      await engine.executeRaw(`UPDATE facts SET expired_at = now() WHERE id = $1`, [expired.id]);
      const scope = { sourceId: src, worldOnly: false, excludePrivate: false };
      const keys = ['people/smoke-p6-g2-backed', 'people/smoke-p6-g2-ghost-b', 'people/smoke-p6-g2-ghost-a', 'people/smoke-p6-g2-ghost-expired'];
      expect(await engine.listPoolUnbackedKeys(scope, keys, 10)).toEqual([
        { source_id: src, entity_slug: 'people/smoke-p6-g2-ghost-a' },
        { source_id: src, entity_slug: 'people/smoke-p6-g2-ghost-b' },
      ]);
      expect(await engine.listPoolUnbackedKeys(scope, keys, 1)).toEqual([{ source_id: src, entity_slug: 'people/smoke-p6-g2-ghost-a' }]);
      expect(await engine.listPoolUnbackedKeys(scope, [], 10)).toEqual([]);
      expect(await engine.listPoolUnbackedKeys({ ...scope, sourceId: 'smoke-p6-g2-no-such-source' }, keys, 10)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listPoolUnbackedKeys
// smoke: listPooledFactRows
  listPooledFactRows: async () => {
    // Re-reads the named facts under the pool's read policy and filters, whole rows; a fact that expired or left the filter after the pool read, an unknown id and another source are not returned.
    const src = 'smoke-p6-g2-pooled-rows';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const mk = (fact: string, entity: string) => engine.insertFact({ fact, source: 'smoke-p6-g2', entity_slug: entity, embedding: unitEmbedding() }, { source_id: src });
      const kept = await mk('smoke-p6-g2 pooled kept', 'people/smoke-p6-g2-kept');
      const narrowed = await mk('smoke-p6-g2 pooled narrowed', 'people/smoke-p6-g2-narrowed');
      const expired = await mk('smoke-p6-g2 pooled expired', 'people/smoke-p6-g2-kept');
      await engine.executeRaw(`UPDATE facts SET expired_at = now() WHERE id = $1`, [expired.id]);
      const scope = { sourceId: src, worldOnly: false, excludePrivate: false };
      const ids = [kept.id, narrowed.id, expired.id, 987_654_321];
      const rows = await engine.listPooledFactRows(scope, undefined, ids);
      expect(rows.map((r) => Number(r.id)).sort((a, b) => a - b)).toEqual([kept.id, narrowed.id].sort((a, b) => a - b));
      expect(rows.find((r) => Number(r.id) === kept.id)).toMatchObject({ fact: 'smoke-p6-g2 pooled kept', entity_slug: 'people/smoke-p6-g2-kept', source_id: src });
      const filtered = await engine.listPooledFactRows(scope, { entities: [{ sourceId: src, slug: 'people/smoke-p6-g2-kept' }] }, ids);
      expect(filtered.map((r) => Number(r.id))).toEqual([kept.id]);
      expect((await engine.listPooledFactRows(scope, { includeExpired: true }, ids)).map((r) => Number(r.id))).toContain(expired.id);
      expect(await engine.listPooledFactRows({ ...scope, sourceId: 'smoke-p6-g2-no-such-source' }, undefined, ids)).toEqual([]);
      expect(await engine.listPooledFactRows(scope, undefined, [])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listPooledFactRows
// smoke: listPurgeOrigins
  listPurgeOrigins: async () => {
    // Lists the pages among the ids that are privacy origins (an atom or a page the privacy rules hide) in id order, leaving out ones an origin park already holds unless the park is rechecked; a plain page and no ids list nothing.
    const src = 'smoke-p6-g6-src-pgo';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const mk = (slug: string, type: string, frontmatter: Record<string, unknown> = {}) =>
        engine.putPage(slug, { type, title: slug, compiled_truth: 'body.', frontmatter }, { sourceId: src });
      const plain = await mk('smoke-p6-g6/pgo-plain', 'note');
      const atom = await mk('smoke-p6-g6/pgo-atom', 'atom');
      const hidden = await mk('smoke-p6-g6/pgo-hidden', 'note', { visibility: 'private' });
      const ids = [hidden.id, atom.id, plain.id];
      const want = [{ id: atom.id, source_id: src, slug: 'smoke-p6-g6/pgo-atom' }, { id: hidden.id, source_id: src, slug: 'smoke-p6-g6/pgo-hidden' }].sort((a, b) => a.id - b.id);
      expect(await engine.listPurgeOrigins([], true)).toEqual([]);
      expect(await engine.listPurgeOrigins(ids, false)).toEqual(want);
      await engine.executeRaw(`INSERT INTO op_checkpoints(op, fingerprint, completed_keys) VALUES ('derived-origin-park', $1, $2::text::jsonb)`,
        [String(atom.id), JSON.stringify([{ source_id: src, slug: 'smoke-p6-g6/pgo-atom', page_id: atom.id, blocking_slug: null, code: null, reason: 'parked', parked_at: '2026-01-01T00:00:00.000Z' }])]);
      expect(await engine.listPurgeOrigins(ids, false)).toEqual(want.filter((r) => r.id !== atom.id));
      expect(await engine.listPurgeOrigins(ids, true)).toEqual(want);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = 'derived-origin-park' AND fingerprint IN (SELECT id::text FROM pages WHERE source_id = $1)`, [src]);
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: listPurgeOrigins
// smoke: listQuotedTakeRows
  listQuotedTakeRows: async () => {
    // Returns the page's stored takes at exactly the quoted row numbers with their claims; unknown rows, an empty list and another page's rows return nothing extra.
    const src = 'smoke-p6-g3-quoted-takes';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const page = await engine.putPage('smoke-p6-g3/quoted', { type: 'note', title: 'Smoke quoted', compiled_truth: 'q' }, { sourceId: src });
      const other = await engine.putPage('smoke-p6-g3/quoted-other', { type: 'note', title: 'Smoke quoted other', compiled_truth: 'q' }, { sourceId: src });
      await engine.executeRaw(
        `INSERT INTO takes(page_id, row_num, claim, kind, holder) VALUES ($1, 1, 'claim one', 'take', 'world'), ($1, 2, 'claim two', 'take', 'world'), ($1, 3, 'claim three', 'take', 'world'), ($2, 1, 'other page claim', 'take', 'world')`,
        [page.id, other.id]);
      const rows = await engine.listQuotedTakeRows(page.id, [3, 1, 9]);
      expect(rows.map((r) => [r.row_num, r.claim]).sort()).toEqual([[1, 'claim one'], [3, 'claim three']]);
      expect(await engine.listQuotedTakeRows(page.id, [])).toEqual([]);
      expect(await engine.listQuotedTakeRows(page.id, [9])).toEqual([]);
      expect(await engine.listQuotedTakeRows(other.id, [2])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listQuotedTakeRows
// smoke: listStoredTimelineRows
  listStoredTimelineRows: async () => {
    // Lists a page's stored timeline rows (date as YYYY-MM-DD, summary, detail, source) scoped to the source and slug; a page without rows or an unknown slug lists none.
    const src = 'smoke-p6-g6-src-tl';
    const slug = 'smoke-p6-g6/tl';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      await engine.putPage(slug, { type: 'note', title: 'Tl', compiled_truth: 'c.' }, { sourceId: src });
      expect(await engine.listStoredTimelineRows(src, slug)).toEqual([]);
      expect(await engine.addTimelineEntry(slug, { date: '2024-03-05', source: 'smoke', summary: 'Did a thing', detail: 'with detail' }, { sourceId: src })).toBe(true);
      const rows = await engine.listStoredTimelineRows(src, slug);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ date: '2024-03-05', source: 'smoke', summary: 'Did a thing', detail: 'with detail' });
      expect(typeof rows[0].id).toBe('number');
      expect(await engine.listStoredTimelineRows(src, 'smoke-p6-g6/tl-absent')).toEqual([]);
      expect(await engine.listStoredTimelineRows('default', slug)).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: listStoredTimelineRows
// smoke: listTakeIdsLeavingFence
  listTakeIdsLeavingFence: async () => {
    // Names the page's takes a reconcile would drop: 'removed' keeps only the listed row numbers, 'replaced' keeps only takes stated at the same row with the same claim; other pages never count.
    const slugs = ['smoke-p6-g5/fence-takes-a', 'smoke-p6-g5/fence-takes-b'];
    try {
      const [a, b] = await Promise.all(slugs.map((slug) => engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'smoke body' })));
      await engine.addTakesBatch([
        { page_id: a!.id, row_num: 1, claim: 'smoke-p6-g5 one', kind: 'take', holder: 'world' },
        { page_id: a!.id, row_num: 2, claim: 'smoke-p6-g5 two', kind: 'take', holder: 'world' },
        { page_id: a!.id, row_num: 3, claim: 'smoke-p6-g5 three', kind: 'take', holder: 'world' },
        { page_id: b!.id, row_num: 9, claim: 'smoke-p6-g5 other page', kind: 'take', holder: 'world' },
      ]);
      const id = Object.fromEntries((await engine.executeRaw<{ id: number; row_num: number }>(`SELECT id, row_num FROM takes WHERE page_id = $1`, [a!.id])).map((r) => [r.row_num, Number(r.id)]));
      const sorted = (xs: number[]) => [...xs].sort((x, y) => x - y);
      expect(sorted(await engine.listTakeIdsLeavingFence(a!.id, { change: 'removed', rowNums: [1, 3] }))).toEqual([id[2]!]);
      expect(await engine.listTakeIdsLeavingFence(a!.id, { change: 'removed', rowNums: [1, 2, 3] })).toEqual([]);
      expect(sorted(await engine.listTakeIdsLeavingFence(a!.id, { change: 'removed', rowNums: [] }))).toEqual(sorted([id[1]!, id[2]!, id[3]!]));
      const replaced = await engine.listTakeIdsLeavingFence(a!.id, { change: 'replaced', rows: [{ row_num: 1, claim: 'smoke-p6-g5 one' }, { row_num: 2, claim: 'smoke-p6-g5 reworded' }, { row_num: 4, claim: 'smoke-p6-g5 three' }] });
      expect(sorted(replaced)).toEqual(sorted([id[2]!, id[3]!]));
      expect(await engine.listTakeIdsLeavingFence(999_999_999, { change: 'removed', rowNums: [] })).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE slug = ANY($1::text[])`, [slugs]);
    }
  },
// end smoke: listTakeIdsLeavingFence
// smoke: listTimelineHistoryPages
  listTimelineHistoryPages: async () => {
    // Lists the live inline pages of the named sources past an id that hold non-event timeline rows, by id and at most the limit, or the live inline pages of the named ids; a segmented page, a page with no rows and another source are left out.
    const src = 'smoke-p6-g2-timeline-pages';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const mk = async (slug: string, withRow: boolean) => {
        const page = await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `${slug} body.` }, { sourceId: src });
        if (withRow) await engine.executeRaw(`INSERT INTO timeline_entries(page_id, date, source, summary) VALUES ($1, '2020-01-01', 'smoke-p6-g2', 'a dated row')`, [page.id]);
        return page;
      };
      const first = await mk('smoke/p6-g2/tl-first', true);
      const second = await mk('smoke/p6-g2/tl-second', true);
      const empty = await mk('smoke/p6-g2/tl-empty', false);
      const segmented = await mk('smoke/p6-g2/tl-segmented', true);
      await engine.executeRaw(`UPDATE pages SET body_storage = 'segmented', compiled_truth = NULL, timeline = NULL, body_bytes = 5 WHERE id = $1`, [segmented.id]);
      const found = await engine.listTimelineHistoryPages([src], { afterId: 0, limit: 10 });
      expect(found.map((p) => p.id)).toEqual([first.id, second.id]);
      expect(found[0]).toMatchObject({ source_id: src, slug: 'smoke/p6-g2/tl-first', compiled_truth: 'smoke/p6-g2/tl-first body.' });
      expect((await engine.listTimelineHistoryPages([src], { afterId: first.id, limit: 10 })).map((p) => p.id)).toEqual([second.id]);
      expect((await engine.listTimelineHistoryPages([src], { afterId: 0, limit: 1 })).map((p) => p.id)).toEqual([first.id]);
      // Named ids read the live inline pages whether or not they hold rows.
      expect((await engine.listTimelineHistoryPages([src], { ids: [empty.id, second.id, segmented.id] })).map((p) => p.id).sort((a, b) => a - b)).toEqual([second.id, empty.id].sort((a, b) => a - b));
      expect(await engine.listTimelineHistoryPages(['smoke-p6-g2-no-such-source'], { afterId: 0, limit: 10 })).toEqual([]);
      expect(await engine.listTimelineHistoryPages([src], { ids: [] })).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listTimelineHistoryPages
// smoke: listTimelineVersionWitnesses
  listTimelineVersionWitnesses: async () => {
    // Lists the stored versions of the page at (source, slug) in any state, newest first, with body storage, generation and content hash; an unknown slug or source lists nothing.
    const src = 'smoke-p6-g2-version-witnesses';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const page = await engine.putPage('smoke/p6-g2/witness', { type: 'note', title: 'Witness', compiled_truth: 'now.' }, { sourceId: src });
      await engine.executeRaw(`DELETE FROM page_versions WHERE page_id = $1`, [page.id]);
      expect(await engine.listTimelineVersionWitnesses(src, 'smoke/p6-g2/witness')).toEqual([]);
      const [older] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO page_versions(page_id, compiled_truth, timeline, title, type, content_hash) VALUES ($1, 'older', '', 'Older', 'note', 'smoke-p6-g2-hash-1') RETURNING id`, [page.id]);
      const [newer] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO page_versions(page_id, compiled_truth, timeline, title, type, body_storage, body_generation, content_hash) VALUES ($1, NULL, NULL, 'Newer', 'note', 'segmented', 3, 'smoke-p6-g2-hash-2') RETURNING id`, [page.id]);
      const rows = await engine.listTimelineVersionWitnesses(src, 'smoke/p6-g2/witness');
      expect(rows.map((r) => r.id)).toEqual([Number(newer!.id), Number(older!.id)]);
      expect(rows[0]).toMatchObject({ body_storage: 'segmented', page_id: page.id, generation: 3, content_hash: 'smoke-p6-g2-hash-2' });
      expect(rows[1]).toMatchObject({ body_storage: 'inline', page_id: page.id, content_hash: 'smoke-p6-g2-hash-1' });
      expect(await engine.listTimelineVersionWitnesses(src, 'smoke/p6-g2/no-such-slug')).toEqual([]);
      expect(await engine.listTimelineVersionWitnesses('smoke-p6-g2-no-such-source', 'smoke/p6-g2/witness')).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listTimelineVersionWitnesses
// smoke: listTrustedPrivateCopies
  listTrustedPrivateCopies: async () => {
    // For a world restatement, finds the page's narrower copy ranked above the writer (the declared tier); an undeclared writer finds none, and a live world fact stating the claim hides the copy.
    const src = 'smoke-p6-g6-src-tpc';
    const slug = 'smoke-p6-g6/tpc';
    const restated = [{ row_num: 7, fact: 'smoke-p6-g6 tpc claim', entity: null }];
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const { ids } = await engine.insertFacts([
        { fact: 'smoke-p6-g6 tpc claim', source: 'smoke-p6-g6', visibility: 'private', row_num: 1, source_markdown_slug: slug },
      ], { source_id: src });
      expect(await engine.listTrustedPrivateCopies(src, slug, restated)).toEqual([]);
      await engine.transaction(async (tx) => {
        await tx.executeRaw(`SELECT set_config('gbrain.write_trust_tier', 'external_untrusted', true)`);
        expect(await tx.listTrustedPrivateCopies(src, slug, restated)).toEqual([{ row_num: 7, id: ids[0], visibility: 'private', trust_tier: 'unknown' }]);
        expect(await tx.listTrustedPrivateCopies(src, slug, [])).toEqual([]);
        expect(await tx.listTrustedPrivateCopies(src, slug, [{ row_num: 7, fact: 'smoke-p6-g6 tpc other', entity: null }])).toEqual([]);
      });
      // A live world fact of the page that states the claim means nothing is left to widen.
      await engine.insertFacts([{ fact: 'smoke-p6-g6 tpc claim', source: 'smoke-p6-g6', visibility: 'world', row_num: 2, source_markdown_slug: slug }], { source_id: src });
      await engine.transaction(async (tx) => {
        await tx.executeRaw(`SELECT set_config('gbrain.write_trust_tier', 'external_untrusted', true)`);
        expect(await tx.listTrustedPrivateCopies(src, slug, restated)).toEqual([]);
      });
    } finally {
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: listTrustedPrivateCopies
// smoke: listVectorlessChunkIndexes
  listVectorlessChunkIndexes: async () => {
    // A page's chunk indexes with no value in the named vector column are listed in order; another column lists its own gaps.
    const src = 'smoke-p6-g1-vectorless';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const pageId = Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO pages(source_id, slug, type, title, compiled_truth) VALUES ($1, 'smoke-p6-g1/vectorless', 'note', 't', 'x') RETURNING id`, [src]))[0].id);
      expect(await engine.listVectorlessChunkIndexes(pageId, 'embedding_image')).toEqual([]);
      await engine.executeRaw(
        `INSERT INTO content_chunks(page_id, chunk_index, chunk_text, embedding_image)
         VALUES ($1, 0, 'a', NULL), ($1, 1, 'b', array_fill(0.1::real, ARRAY[1024])::vector), ($1, 2, 'c', NULL)`, [pageId]);
      expect(await engine.listVectorlessChunkIndexes(pageId, 'embedding_image')).toEqual([0, 2]);
      expect(await engine.listVectorlessChunkIndexes(pageId, 'embedding')).toEqual([0, 1, 2]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listVectorlessChunkIndexes
// smoke: listWriteRequestsByRequestIds
  listWriteRequestsByRequestIds: async () => {
    // No ids short-circuits to []; known request ids come back in admission (sequence) order and unknown ids are omitted.
    const src = 'smoke-p6-g5-list-requests';
    const a = '00000000-0000-4000-8000-0000000065d1';
    const b = '00000000-0000-4000-8000-0000000065d2';
    try {
      expect(await engine.listWriteRequestsByRequestIds([])).toEqual([]);
      const put = (requestId: string, who: string) => engine.executeRaw(
        `INSERT INTO persistence_requests(principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation)
         VALUES ('local_cli', $2, $1::uuid, 'put_page', $3, gen_random_uuid(), 'smoke-p6-g5/list', 'smoke-p6-g5-digest', '{}'::jsonb, 0, 0)`, [requestId, who, src]);
      await put(b, 'smoke-p6-g5-writer-b');
      await put(a, 'smoke-p6-g5-writer-a');
      const rows = await engine.listWriteRequestsByRequestIds([a, b, '00000000-0000-4000-8000-0000000065d3']);
      expect(rows.map((r) => r.request_id)).toEqual([b, a]);
      expect(rows[0]).toMatchObject({ source_id: src, operation: 'put_page', state: 'queued' });
      expect((await engine.listWriteRequestsByRequestIds([a])).map((r) => r.principal_id)).toEqual(['smoke-p6-g5-writer-a']);
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_requests WHERE source_id = $1`, [src]);
    }
  },
// end smoke: listWriteRequestsByRequestIds
// smoke: matchSavedFacts
  matchSavedFacts: async () => {
    // Returns active facts of the listed sources that share the query's words, with the matched word indexes; expired facts, other sources and non-matching words are left out.
    const src = 'smoke-p6-g5-saved-facts';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const query = { sources: [src], terms: ['quokka'], pats: [null], cue: 'smoke-p6-g5-never-matches-cue', supersede: false, excludePrivate: false, worldOnly: false };
      expect(await engine.matchSavedFacts(query)).toEqual([]);
      const live = await engine.insertFact({ fact: 'smoke-p6-g5 the quokka lives on an island', source: 'smoke-p6-g5', entity_slug: 'smoke-p6-g5/animal' }, { source_id: src });
      const gone = await engine.insertFact({ fact: 'smoke-p6-g5 an expired quokka claim', source: 'smoke-p6-g5' }, { source_id: src });
      await engine.executeRaw(`UPDATE facts SET expired_at = '2020-01-01T00:00:00Z' WHERE id = $1`, [gone.id]);
      await engine.insertFact({ fact: 'smoke-p6-g5 unrelated claim about wombats', source: 'smoke-p6-g5' }, { source_id: src });
      const rows = await engine.matchSavedFacts(query);
      expect(rows.map((r) => Number(r.id))).toEqual([live.id]);
      expect(rows[0]).toMatchObject({ fact: 'smoke-p6-g5 the quokka lives on an island', entity_slug: 'smoke-p6-g5/animal', cue: false });
      expect(rows[0]!.matched).toEqual([1]);
      expect(await engine.matchSavedFacts({ ...query, sources: ['smoke-p6-g5-no-such-source'] })).toEqual([]);
      expect(await engine.matchSavedFacts({ ...query, terms: ['wombat'] })).toHaveLength(1);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: matchSavedFacts
// smoke: moveGuardedFenceRows
  moveGuardedFenceRows: async () => {
    // Moves each named fact to its new row number and visibility in one statement; other facts stay and an empty batch moves nothing.
    const src = 'smoke-p6-g6-src-mov';
    const slug = 'smoke-p6-g6/mov';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const { ids } = await engine.insertFacts([
        { fact: 'smoke-p6-g6 mov one', source: 'smoke-p6-g6', visibility: 'private', row_num: 1, source_markdown_slug: slug },
        { fact: 'smoke-p6-g6 mov two', source: 'smoke-p6-g6', visibility: 'private', row_num: 2, source_markdown_slug: slug },
      ], { source_id: src });
      expect(await engine.moveGuardedFenceRows([])).toBeUndefined();
      expect((await engine.listOccupiedFenceRowNums(src, slug)).sort()).toEqual([1, 2]);
      await engine.moveGuardedFenceRows([{ id: ids[0], row_num: 9, visibility: 'world' }]);
      const rows = await engine.executeRaw<{ id: string; row_num: number; visibility: string }>('SELECT id, row_num, visibility FROM facts WHERE source_id = $1 ORDER BY id', [src]);
      expect(rows.map((r) => [Number(r.id), r.row_num, r.visibility])).toEqual([[ids[0], 9, 'world'], [ids[1], 2, 'private']]);
      expect(await engine.readLiveFenceFactAt(src, slug, 9)).toMatchObject({ id: ids[0] });
      expect(await engine.readLiveFenceFactAt(src, slug, 1)).toBeNull();
    } finally {
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: moveGuardedFenceRows
// smoke: pageHasFrontmatterKey
  pageHasFrontmatterKey: async () => {
    // True only when the page's frontmatter has the top-level key, deleted page or not; a missing key, a nested key or an unknown page is false.
    const slug = 'smoke-p6-g5/fm-key';
    try {
      const page = await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'smoke body', frontmatter: { 'smoke-p6-g5-key': true, nested: { 'smoke-p6-g5-inner': 1 } } });
      expect(await engine.pageHasFrontmatterKey(page.id, 'smoke-p6-g5-key')).toBe(true);
      expect(await engine.pageHasFrontmatterKey(page.id, 'smoke-p6-g5-absent')).toBe(false);
      expect(await engine.pageHasFrontmatterKey(page.id, 'smoke-p6-g5-inner')).toBe(false);
      expect(await engine.pageHasFrontmatterKey(999_999_999, 'smoke-p6-g5-key')).toBe(false);
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE id = $1`, [page.id]);
      expect(await engine.pageHasFrontmatterKey(page.id, 'smoke-p6-g5-key')).toBe(true);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE slug = $1`, [slug]);
    }
  },
// end smoke: pageHasFrontmatterKey
// smoke: persistOauthClientGrant
  persistOauthClientGrant: async () => {
    // Persists a grant only when the client still holds the expected revision: then it rewrites the grant columns, audits the change, hands open legacy subagent jobs a delegation grant, and sets the private grants; a stale revision or unknown client writes nothing and returns false.
    const clientId = 'smoke-p6-g5-client';
    const src = 'smoke-p6-g5-grant-src';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    const grant = (revision: number) => ({
      client_id: clientId, expected_revision: revision, scope: 'read write', source_id: src as string | null, federated_read: [src], source_grant: null,
      takes_holders: ['world'] as string[] | null, bound_slug_prefixes: ['wiki/*'] as string[] | null, allowed_operations: null as string[] | null,
      bound_tools: ['search'] as string[] | null, bound_source_id: null as string | null, bound_brain_id: null as string | null,
      delegated_slug_prefixes: null as string[] | null, delegated_namespace: 'job', bound_max_concurrent: 3, budget_usd_per_day: '1.5' as string | null,
      surface: null as string | null, surface_set_by: null as string | null, token_ttl: 600 as number | null, grant_profile: null as string | null,
      grant_revision: revision + 1, grant_repair_reasons: [] as string[],
      legacy_jobs: { brain_id: null as string | null, federated_read: [src], scopes: ['read'], allowed_operations: null as string[] | null, max_concurrent: 2, budget_usd_per_day: null as string | null },
      audit: { actor: 'smoke-p6-g5-actor', action: 'smoke-update', before_grant: '{"v":1}', after_grant: '{"v":2}' },
    });
    const jobIds: number[] = [];
    try {
      await engine.executeRaw(`INSERT INTO oauth_clients(client_id, client_name, redirect_uris, grant_types, scope, grant_revision) VALUES ($1, 'smoke-p6-g5 client', '{}', '{client_credentials}', 'read', 4)`, [clientId]);
      for (const [status, owner] of [['waiting', clientId], ['waiting', 'smoke-p6-g5-someone-else'], ['completed', clientId]] as const) {
        const [r] = await engine.executeRaw<{ id: number }>(
          `INSERT INTO minion_jobs(name, queue, status, data, submission_authority) VALUES ('subagent', 'smoke-p6-g5-q', $1, jsonb_build_object('__owner_client_id', $2::text, 'source_id', $3::text), '{"version":1,"kind":"application"}'::jsonb) RETURNING id`,
          [status, owner, src]);
        jobIds.push(r!.id);
      }
      const row = async () => (await engine.executeRaw<{ scope: string; source_id: string | null; federated_read: string[]; takes_holders: string[] | null; bound_tools: string[] | null; bound_max_concurrent: number; token_ttl: number | null; grant_revision: number; private_pages: string; private_facts: string }>(
        `SELECT scope, source_id, federated_read, takes_holders, bound_tools, bound_max_concurrent, token_ttl, grant_revision, private_pages, private_facts FROM oauth_clients WHERE client_id = $1`, [clientId]))[0]!;
      const audits = async () => engine.executeRaw<{ actor: string; action: string; revision: number }>(`SELECT actor, action, revision FROM oauth_grant_audit WHERE client_id = $1 ORDER BY id`, [clientId]);
      const delegation = async (id: number) => (await engine.executeRaw<{ g: Record<string, unknown> | null }>(`SELECT data->'__delegation_grant' AS g FROM minion_jobs WHERE id = $1`, [id]))[0]!.g;
      const before = await row();
      // A stale revision and an unknown client write nothing.
      expect(await engine.persistOauthClientGrant(grant(3))).toBe(false);
      expect(await engine.persistOauthClientGrant({ ...grant(4), client_id: 'smoke-p6-g5-nobody' })).toBe(false);
      expect(await row()).toEqual(before);
      expect(await audits()).toEqual([]);
      expect(await delegation(jobIds[0]!)).toBeNull();
      // The matching revision persists.
      expect(await engine.persistOauthClientGrant({ ...grant(4), private_pages: 'granted_sources', private_facts: 'granted_sources' })).toBe(true);
      expect(await row()).toEqual({ scope: 'read write', source_id: src, federated_read: [src], takes_holders: ['world'], bound_tools: ['search'], bound_max_concurrent: 3, token_ttl: 600, grant_revision: 5, private_pages: 'granted_sources', private_facts: 'granted_sources' });
      expect(await audits()).toEqual([{ actor: 'smoke-p6-g5-actor', action: 'smoke-update', revision: 5 }]);
      const delegated = await delegation(jobIds[0]!);
      expect(delegated).toMatchObject({ clientId, sourceId: src, scopes: ['read'], maxConcurrent: 2, readSources: [src], namespace: 'job' });
      expect(await delegation(jobIds[1]!)).toBeNull();
      expect(await delegation(jobIds[2]!)).toBeNull();
      // The old revision is now stale.
      expect(await engine.persistOauthClientGrant(grant(4))).toBe(false);
      expect((await audits()).length).toBe(1);
    } finally {
      if (jobIds.length) await engine.executeRaw(`DELETE FROM minion_jobs WHERE id = ANY($1::int[])`, [jobIds]);
      await engine.executeRaw(`DELETE FROM oauth_grant_audit WHERE client_id = $1`, [clientId]);
      await engine.executeRaw(`DELETE FROM oauth_clients WHERE client_id = $1`, [clientId]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: persistOauthClientGrant
// smoke: planFactPurgeIds
  planFactPurgeIds: async () => {
    // Lists, in id order, the ids of the source's facts with the fingerprint and visibility under the subject ('*' is any subject); another claim, visibility or source is left out.
    const src = 'smoke-p6-g3-plan-purge';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const claim = 'smoke-p6-g3 planned claim';
      const a = await engine.insertFact({ fact: claim, source: 'smoke-p6-g3', entity_slug: 'smoke-p6-g3/e1' }, { source_id: src });
      const b = await engine.insertFact({ fact: claim, source: 'smoke-p6-g3', entity_slug: 'smoke-p6-g3/e2' }, { source_id: src });
      await engine.insertFact({ fact: claim, source: 'smoke-p6-g3', entity_slug: 'smoke-p6-g3/e1', visibility: 'world' }, { source_id: src });
      await engine.insertFact({ fact: 'smoke-p6-g3 a different claim', source: 'smoke-p6-g3', entity_slug: 'smoke-p6-g3/e1' }, { source_id: src });
      const [hash] = await engine.executeRaw<{ h: string }>(`SELECT gbrain_fact_fingerprint($1) AS h`, [claim]);
      const ids = async (subject: string, visibility = 'private', h = hash!.h) =>
        (await engine.planFactPurgeIds(src, visibility, h, subject)).map((r) => Number(r.id));
      expect(await ids('*')).toEqual([a.id, b.id]);
      expect(await ids('smoke-p6-g3/e2')).toEqual([b.id]);
      expect(await ids('smoke-p6-g3/no-such-subject')).toEqual([]);
      expect(await ids('*', 'private', 'smoke-p6-g3-no-such-hash')).toEqual([]);
      expect(await engine.planFactPurgeIds('smoke-p6-g3-no-such-source', 'private', hash!.h, '*')).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: planFactPurgeIds
// smoke: purgeSubjectPageLive
  purgeSubjectPageLive: async () => {
    // True only when a live (not soft-deleted) page of that source holds the slug; a soft-deleted page, another source or an absent slug is false.
    const src = 'smoke-p6-g3-subject-live';
    const other = 'smoke-p6-g3-subject-live-other';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
    try {
      await engine.putPage('smoke-p6-g3/sl-live', { type: 'note', title: 'Smoke sl live', compiled_truth: 'l' }, { sourceId: src });
      await engine.putPage('smoke-p6-g3/sl-dead', { type: 'note', title: 'Smoke sl dead', compiled_truth: 'd' }, { sourceId: src });
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE source_id = $1 AND slug = 'smoke-p6-g3/sl-dead'`, [src]);
      expect(await engine.purgeSubjectPageLive(src, 'smoke-p6-g3/sl-live')).toBe(true);
      expect(await engine.purgeSubjectPageLive(src, 'smoke-p6-g3/sl-dead')).toBe(false);
      expect(await engine.purgeSubjectPageLive(other, 'smoke-p6-g3/sl-live')).toBe(false);
      expect(await engine.purgeSubjectPageLive(src, 'smoke-p6-g3/sl-absent')).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE source_id IN ($1, $2)`, [src, other]);
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [src, other]);
    }
  },
// end smoke: purgeSubjectPageLive
// smoke: readBeliefEventValue
  readBeliefEventValue: async () => {
    // Reads one event's value, value hash and redacted fields by id (the source argument only names it); a missing id is null.
    const src = 'smoke-p6-g6-bel-rev';
    try {
      const [row] = await engine.executeRaw<{ id: string }>(
        `INSERT INTO belief_events (event_key, source_id, source_incarnation, slug, subject_kind, subject_key, event_type, trust_tier, visibility, publication_id, ord, state_hash, cause, value, value_hash, redacted_fields)
         VALUES (convert_to($1, 'UTF8'), $2, '00000000-0000-4000-8000-0000000006d0'::uuid, 'smoke-p6-g6/bel', 'fact', 'rev-key', 'smoke', 'unknown', 'private', '00000000-0000-4000-8000-0000000006d1'::uuid, 0, 'sh', '{}'::jsonb, '{"fact":"smoke rev"}'::jsonb, 'hash-rev', ARRAY['context']::text[]) RETURNING id`,
        [`${src}:rev`, src]);
      const id = Number(row!.id);
      const got = await engine.readBeliefEventValue(src, id);
      expect(got).toEqual({ value: { fact: 'smoke rev' }, value_hash: 'hash-rev', redacted_fields: ['context'] });
      // The statement reads by id, whatever source is named.
      expect(await engine.readBeliefEventValue('smoke-p6-g6-bel-rev-named-other', id)).toEqual(got);
      expect(await engine.readBeliefEventValue(src, 2147483000)).toBeNull();
    } finally {
      await engine.executeRaw('DELETE FROM belief_events WHERE source_id = $1', [src]);
    }
  },
// end smoke: readBeliefEventValue
// smoke: readFactsEmbeddingColumn
  readFactsEmbeddingColumn: async () => {
    // Reads the type and declared dimensions of the facts embedding column, which hold the schema's 1536-dimension vector.
    const column = await engine.readFactsEmbeddingColumn();
    expect(column).not.toBeNull();
    expect(['vector', 'halfvec']).toContain(column!.type);
    expect(Number(column!.dims)).toBe(DIM);
  },
// end smoke: readFactsEmbeddingColumn
// smoke: readFencePassHorizon
  readFencePassHorizon: async () => {
    // The pass horizon is a timestamp text at or before now; a larger grace reaches strictly further back, and a negative grace is clamped to zero.
    const at = async (grace: number) => new Date((await engine.readFencePassHorizon(grace)).replace(' ', 'T').replace(/([+-]\d\d)$/, '$1:00')).getTime();
    const now = Date.now();
    const zero = await at(0);
    expect(Number.isNaN(zero)).toBe(false);
    expect(zero).toBeLessThanOrEqual(now + 1000);
    const hour = await at(3_600_000);
    expect(zero - hour).toBeGreaterThan(3_590_000);
    expect(zero - hour).toBeLessThan(3_610_000);
    expect(Math.abs((await at(-5000)) - zero)).toBeLessThan(2000);
  },
// end smoke: readFencePassHorizon
// smoke: readFenceScanRecord
  readFenceScanRecord: async () => {
    // A missing (op, fingerprint) reads null; a stored record reads back whole and is keyed by both op and fingerprint.
    const op = 'smoke-p6-g2-fence-scan-read';
    const record = {
      version: 1 as const, source_id: 'smoke-p6-g2-scan', incarnation: 'smoke-p6-g2-inc', rules: 'smoke-p6-g2-rules',
      pages: { watermark: null, pass: null, backfill: { after_id: 3, done: false, started_at: '2020-01-01T00:00:00Z' } },
      files: null, census: { complete: false, fresh_at: null, checked_at: '2020-01-01T00:00:00Z' },
    };
    try {
      expect(await engine.readFenceScanRecord(op, 'smoke-p6-g2-scan:inc')).toBeNull();
      await engine.writeFenceScanRecord(op, 'smoke-p6-g2-scan:inc', record);
      expect(await engine.readFenceScanRecord(op, 'smoke-p6-g2-scan:inc')).toEqual(record);
      expect(await engine.readFenceScanRecord(op, 'smoke-p6-g2-scan:other')).toBeNull();
      expect(await engine.readFenceScanRecord('smoke-p6-g2-other-op', 'smoke-p6-g2-scan:inc')).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = $1`, [op]);
    }
  },
// end smoke: readFenceScanRecord
// smoke: readFenceTrendRecords
  readFenceTrendRecords: async () => {
    // Returns the stored trend rows of the named sources from fromDay inclusive; other sources, earlier days and an empty source list return nothing.
    const op = 'smoke-p6-g2-fence-trend';
    const put = (fp: string, row: object) => engine.executeRaw(
      `INSERT INTO op_checkpoints(op, fingerprint, completed_keys, updated_at) VALUES ($1, $2, $3::text::jsonb, now())`, [op, fp, JSON.stringify([row])]);
    try {
      await put('t1', { source_id: 'smoke-p6-g2-trend-a', day: '2020-01-02', count: 3 });
      await put('t2', { source_id: 'smoke-p6-g2-trend-a', day: '2020-01-01', count: 1 });
      await put('t3', { source_id: 'smoke-p6-g2-trend-b', day: '2020-01-05', count: 9 });
      const rows = await engine.readFenceTrendRecords(op, ['smoke-p6-g2-trend-a'], '2020-01-02');
      expect(rows).toEqual([{ source_id: 'smoke-p6-g2-trend-a', day: '2020-01-02', count: 3 }]);
      const both = await engine.readFenceTrendRecords(op, ['smoke-p6-g2-trend-a', 'smoke-p6-g2-trend-b'], '2020-01-01');
      expect(both.map((r) => r.count).sort()).toEqual([1, 3, 9]);
      expect(await engine.readFenceTrendRecords(op, [], '2020-01-01')).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = $1`, [op]);
    }
  },
// end smoke: readFenceTrendRecords
// smoke: readLiveFenceFactAt
  readLiveFenceFactAt: async () => {
    // Answers the id and stored tier of the page's live fact at a row number; an empty position, an expired row or another page is null.
    const src = 'smoke-p6-g6-src-rlf';
    const slug = 'smoke-p6-g6/rlf';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const { ids } = await engine.insertFacts([
        { fact: 'smoke-p6-g6 rlf one', source: 'smoke-p6-g6', row_num: 1, source_markdown_slug: slug },
        { fact: 'smoke-p6-g6 rlf two', source: 'smoke-p6-g6', row_num: 2, source_markdown_slug: slug },
      ], { source_id: src });
      expect(await engine.readLiveFenceFactAt(src, slug, 1)).toEqual({ id: ids[0], trust_tier: 'unknown' });
      expect(await engine.readLiveFenceFactAt(src, slug, 3)).toBeNull();
      expect(await engine.readLiveFenceFactAt(src, 'smoke-p6-g6/rlf-other', 1)).toBeNull();
      await engine.executeRaw('UPDATE facts SET expired_at = now() WHERE id = $1', [ids[1]]);
      expect(await engine.readLiveFenceFactAt(src, slug, 2)).toBeNull();
    } finally {
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: readLiveFenceFactAt
// smoke: readMcpLifetimeUsage
  readMcpLifetimeUsage: async () => {
    // Reads the lifetime request count and last use per asked token as the kept log rows plus the pruned tally, in byte order of token; a token with no rows and an empty ask read nothing, and the tally's empty token matches only when asked.
    try {
      await engine.executeRaw(`INSERT INTO mcp_request_log(token_name, operation, status, created_at) VALUES
        ('smoke-p6-g2-b', 'smoke-p6-g2-op', 'success', '2000-03-01T00:00:00Z'), ('smoke-p6-g2-b', 'smoke-p6-g2-op', 'error', '2000-03-02T00:00:00Z'),
        ('smoke-p6-g2-a', 'smoke-p6-g2-op', 'success', '2000-03-03T00:00:00Z'), (NULL, 'smoke-p6-g2-op', 'success', '2000-03-04T00:00:00Z')`);
      await engine.executeRaw(`INSERT INTO mcp_request_log_rollup(token_name, requests, last_used_at, pruned_through) VALUES ('smoke-p6-g2-b', 5, '2000-03-05T00:00:00Z', '2000-03-05T00:00:00Z')`);
      const rows = await engine.readMcpLifetimeUsage(['smoke-p6-g2-b', 'smoke-p6-g2-a', 'smoke-p6-g2-none']);
      expect(rows.map((r) => ({ token_name: r.token_name, requests: r.requests, last: new Date(r.last_used_at as string | Date).toISOString() }))).toEqual([
        { token_name: 'smoke-p6-g2-a', requests: 1, last: '2000-03-03T00:00:00.000Z' },
        { token_name: 'smoke-p6-g2-b', requests: 7, last: '2000-03-05T00:00:00.000Z' },
      ]);
      expect(await engine.readMcpLifetimeUsage([])).toEqual([]);
      expect(await engine.readMcpLifetimeUsage(['smoke-p6-g2-none'])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM mcp_request_log WHERE operation = 'smoke-p6-g2-op'`);
      await engine.executeRaw(`DELETE FROM mcp_request_log_rollup WHERE token_name LIKE 'smoke-p6-g2%'`);
    }
  },
// end smoke: readMcpLifetimeUsage
// smoke: readPageTierRef
  readPageTierRef: async () => {
    // Returns a page's source, slug and stored trust tier even when it is soft-deleted, and null for an unknown id.
    const src = 'smoke-p6-g5-tier-ref';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const page = await engine.putPage('smoke-p6-g5/tier-ref', { type: 'note', title: 'tier ref', compiled_truth: 'smoke body' }, { sourceId: src });
      const stored = (await engine.executeRaw<{ trust_tier: string }>(`SELECT trust_tier FROM pages WHERE id = $1`, [page.id]))[0]!.trust_tier;
      expect<unknown>(await engine.readPageTierRef(page.id)).toEqual({ source_id: src, slug: 'smoke-p6-g5/tier-ref', trust_tier: stored });
      // A raw write may only lower a tier.
      await engine.executeRaw(`UPDATE pages SET trust_tier = 'external_untrusted', deleted_at = now() WHERE id = $1`, [page.id]);
      expect(await engine.readPageTierRef(page.id)).toEqual({ source_id: src, slug: 'smoke-p6-g5/tier-ref', trust_tier: 'external_untrusted' });
      expect(await engine.readPageTierRef(999_999_999)).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: readPageTierRef
// smoke: readPageTierRows
  readPageTierRows: async () => {
    // Returns one row per existing page id, deleted ones included, with source, slug and stored tier; unknown ids and an empty list add nothing.
    const src = 'smoke-p6-g5-tier-rows';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const a = await engine.putPage('smoke-p6-g5/tier-rows-a', { type: 'note', title: 'a', compiled_truth: 'smoke body' }, { sourceId: src });
      const b = await engine.putPage('smoke-p6-g5/tier-rows-b', { type: 'note', title: 'b', compiled_truth: 'smoke body' }, { sourceId: src });
      await engine.executeRaw(`UPDATE pages SET trust_tier = 'external_untrusted', deleted_at = now() WHERE id = $1`, [b.id]);
      expect(await engine.readPageTierRows([])).toEqual([]);
      const rows = await engine.readPageTierRows([b.id, a.id, 999_999_999]);
      expect(rows).toHaveLength(2);
      const byId = new Map(rows.map((r) => [r.id, r]));
      expect(byId.get(a.id)).toEqual({ id: a.id, source_id: src, slug: 'smoke-p6-g5/tier-rows-a', trust_tier: (await engine.readPageTierRef(a.id))!.trust_tier });
      expect(byId.get(b.id)).toEqual({ id: b.id, source_id: src, slug: 'smoke-p6-g5/tier-rows-b', trust_tier: 'external_untrusted' });
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: readPageTierRows
// smoke: readRetainedSources
  readRetainedSources: async () => {
    // Answers the sources among the ids that a worktree binding ties to a request holding recovery work, in byte order; empty input and unbound sources answer [].
    const [held, quiet] = ['smoke-p6-g6-src-ret-a', 'smoke-p6-g6-src-ret-b'];
    const worktreeId = '00000000-0000-4000-8000-0000000006c1';
    expect(await engine.readRetainedSources([])).toEqual([]);
    try {
      await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1), ($2, $2)', [held, quiet]);
      expect(await engine.readRetainedSources([held, quiet])).toEqual([]);
      await engine.executeRaw('INSERT INTO persistence_worktrees (id) VALUES ($1)', [worktreeId]);
      await engine.executeRaw(`INSERT INTO persistence_source_bindings (source_id, source_incarnation, worktree_id) SELECT id, incarnation, $2 FROM sources WHERE id = $1`, [held, worktreeId]);
      expect(await engine.readRetainedSources([held, quiet])).toEqual([]); // bound, but no recovery request yet
      await engine.executeRaw(`INSERT INTO persistence_requests (principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, worktree_id, digest, authority, intent_bytes, terminal_reservation, recovery)
        SELECT 'local_cli', 'smoke', gen_random_uuid(), 'put_page', id, incarnation, 'smoke-p6-g6/ret', $2, 'd', '{}'::jsonb, 0, 0, '{"k":1}'::jsonb FROM sources WHERE id = $1`, [held, worktreeId]);
      expect(await engine.readRetainedSources([quiet, held])).toEqual([held]);
      expect(await engine.readRetainedSources([quiet])).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM persistence_requests WHERE worktree_id = $1', [worktreeId]);
      await engine.executeRaw('DELETE FROM persistence_source_bindings WHERE worktree_id = $1', [worktreeId]);
      await engine.executeRaw('DELETE FROM persistence_worktrees WHERE id = $1', [worktreeId]);
      await engine.executeRaw('DELETE FROM sources WHERE id IN ($1, $2)', [held, quiet]);
    }
  },
// end smoke: readRetainedSources
// smoke: readSearchStats
  readSearchStats: async () => {
    // Sums the search telemetry rows dated on or after the cutoff per (mode, intent), with the first and last seen; a row dated before the cutoff is left out.
    try {
      const put = (date: string, count: number, score: number) => engine.executeRaw(
        `INSERT INTO search_telemetry(date, mode, intent, count, sum_results, sum_tokens, sum_budget_dropped, cache_hit, cache_miss, sum_rank1_score, count_rank1, rank1_lt_solid, rank1_solid, rank1_high)
           VALUES ($1, 'smoke-p6-g2-mode', 'smoke-p6-g2-intent', $2, $2 * 2, $2 * 3, 0, $2, 0, $3, $2, 0, $2, 0)`, [date, count, score]);
      await put('2000-01-01', 100, 50);
      await put('2000-02-01', 1, 0.5);
      await put('2000-02-02', 2, 1);
      const mine = async (cutoff: string) => (await engine.readSearchStats(cutoff)).filter((r) => r.mode === 'smoke-p6-g2-mode');
      const all = await mine('2000-01-01');
      expect(all).toHaveLength(1);
      expect([all[0]!.count, all[0]!.sum_results, all[0]!.sum_tokens, all[0]!.cache_hit, all[0]!.count_rank1, all[0]!.rank1_solid]).toEqual([103, 206, 309, 103, 103, 103]);
      expect(all[0]!.sum_rank1_score).toBeCloseTo(51.5);
      expect(all[0]).toMatchObject({ mode: 'smoke-p6-g2-mode', intent: 'smoke-p6-g2-intent' });
      expect(typeof all[0]!.first_seen).toBe('string');
      expect(typeof all[0]!.last_seen).toBe('string');
      const recent = await mine('2000-02-01');
      expect(recent).toHaveLength(1);
      expect([recent[0]!.count, recent[0]!.sum_results]).toEqual([3, 6]);
      expect(recent[0]!.sum_rank1_score).toBeCloseTo(1.5);
      expect(await mine('2000-03-01')).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM search_telemetry WHERE mode = 'smoke-p6-g2-mode'`);
    }
  },
// end smoke: readSearchStats
// smoke: readSourceWriteRow
  readSourceWriteRow: async () => {
    // Returns the source's incarnation, archived flag, checkout path and config kind and role; a source with none of them reads null fields, and an unknown id gives null.
    const plain = 'smoke-p6-g5-write-row-plain';
    const rich = 'smoke-p6-g5-write-row-rich';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [plain]);
    await engine.executeRaw(`INSERT INTO sources(id, name, local_path, archived, config) VALUES ($1, $1, '/smoke-p6-g5/checkout', true, '{"kind":"memory","role":"scratch"}'::jsonb)`, [rich]);
    try {
      const expected = async (id: string) => (await engine.executeRaw<{ incarnation: string }>(`SELECT incarnation::text AS incarnation FROM sources WHERE id = $1`, [id]))[0]!.incarnation;
      expect(await engine.readSourceWriteRow(plain)).toEqual({ incarnation: await expected(plain), archived: false, local_path: null, kind: null, role: null });
      expect(await engine.readSourceWriteRow(rich)).toEqual({ incarnation: await expected(rich), archived: true, local_path: '/smoke-p6-g5/checkout', kind: 'memory', role: 'scratch' });
      expect(await engine.readSourceWriteRow('smoke-p6-g5-write-row-nobody')).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = ANY($1::text[])`, [[plain, rich]]);
    }
  },
// end smoke: readSourceWriteRow
// smoke: readTimelineVersionBody
  readTimelineVersionBody: async () => {
    // Reads one version of a page with its bodies and the md5 of each part, an empty timeline hashing as the empty string; a version of another page and an unknown version read null.
    const src = 'smoke-p6-g2-version-body';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const mk = (slug: string) => engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'now.' }, { sourceId: src });
      const page = await mk('smoke/p6-g2/body-page');
      const stranger = await mk('smoke/p6-g2/body-stranger');
      const [version] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO page_versions(page_id, compiled_truth, timeline, title, type) VALUES ($1, 'version body', NULL, 'Version', 'note') RETURNING id`, [page.id]);
      const md5 = async (text: string) => (await engine.executeRaw<{ h: string }>(`SELECT md5($1::text) AS h`, [text]))[0]!.h;
      expect(await engine.readTimelineVersionBody(page.id, Number(version!.id))).toEqual({
        compiled_truth: 'version body', timeline: null, head: await md5('version body'), tail: await md5(''),
      });
      expect(await engine.readTimelineVersionBody(stranger.id, Number(version!.id))).toBeNull();
      expect(await engine.readTimelineVersionBody(page.id, 987_654_321)).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: readTimelineVersionBody
// smoke: readWorktreeAdmission
  readWorktreeAdmission: async () => {
    // An unknown worktree reads as no worktree, no refresh, unbound; a known one reports its state and epoch, its active refresh, and whether the source binding holds.
    const src = 'smoke-p6-g5-admission';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    const wt = (await engine.executeRaw<{ id: string }>(`INSERT INTO persistence_worktrees(state) VALUES ('active') RETURNING id::text AS id`))[0]!.id;
    try {
      const inc = (await engine.executeRaw<{ inc: string }>(`SELECT incarnation::text AS inc FROM sources WHERE id = $1`, [src]))[0]!.inc;
      const key = { worktreeId: wt, sourceId: src, sourceIncarnation: inc, topologyGeneration: 1 };
      const missing = await engine.readWorktreeAdmission({ ...key, worktreeId: '00000000-0000-4000-8000-0000000065e0' });
      expect(missing).toEqual({ worktree: null, refresh: null, bound: false });
      expect(await engine.readWorktreeAdmission(key)).toEqual({ worktree: { state: 'active', owner_epoch: '0' }, refresh: null, bound: false });
      await engine.executeRaw(`INSERT INTO persistence_source_bindings(source_id, source_incarnation, worktree_id, topology_generation) VALUES ($1, $2::uuid, $3::uuid, 1)`, [src, inc, wt]);
      const refresh = (await engine.executeRaw<{ id: string }>(
        `INSERT INTO persistence_worktree_refreshes(worktree_id, source_ids, principal_id, owner_epoch, topology_generation, state, old_head, target_head, upstream_ref)
         VALUES ($1::uuid, ARRAY[$2]::text[], gen_random_uuid(), 0, 1, 'draining', 'smoke-old', 'smoke-target', 'refs/smoke') RETURNING id::text AS id`, [wt, src]))[0]!.id;
      const admitted = await engine.readWorktreeAdmission(key);
      expect(admitted.worktree).toEqual({ state: 'active', owner_epoch: '0' });
      expect(admitted.refresh).toEqual({ id: refresh, state: 'draining', source_ids: [src] });
      expect(admitted.bound).toBe(true);
      expect((await engine.readWorktreeAdmission({ ...key, topologyGeneration: 2 })).bound).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_worktree_refreshes WHERE worktree_id = $1::uuid`, [wt]);
      await engine.executeRaw(`DELETE FROM persistence_source_bindings WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM persistence_worktrees WHERE id = $1::uuid`, [wt]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: readWorktreeAdmission
// smoke: readWriteRequestProgress
  readWriteRequestProgress: async () => {
    // An unknown request id reads null; a known one reads its progress columns (state, error, deferral) as stored.
    const src = 'smoke-p6-g5-progress';
    const id = '00000000-0000-4000-8000-0000000065f1';
    try {
      expect(await engine.readWriteRequestProgress('00000000-0000-4000-8000-0000000065f2')).toBeNull();
      await engine.executeRaw(
        `INSERT INTO persistence_requests(id, principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, state, intent_bytes, terminal_reservation, error_code, error_message, blocked_reason)
         VALUES ($1::uuid, 'local_cli', 'smoke-p6-g5-writer', gen_random_uuid(), 'put_page', $2, gen_random_uuid(), 'smoke-p6-g5/progress', 'smoke-p6-g5-digest', '{}'::jsonb, 'failed', 0, 0, 'smoke_code', 'smoke message', 'smoke blocked')`, [id, src]);
      const progress = await engine.readWriteRequestProgress(id);
      expect(progress).toMatchObject({ state: 'failed', error_code: 'smoke_code', error_message: 'smoke message', blocked_reason: 'smoke blocked', outcome: null, deferred_refresh_id: null, deferred_import_from: null });
      expect(Object.keys(progress!).sort()).toEqual(['blocked_reason', 'completed_at', 'deferred_import_from', 'deferred_refresh_id', 'error_code', 'error_message', 'outcome', 'state', 'updated_at']);
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_requests WHERE source_id = $1`, [src]);
    }
  },
// end smoke: readWriteRequestProgress
// smoke: recordSearchTelemetry
  recordSearchTelemetry: async () => {
    // Adds one bucket to its (date, mode, intent) row and a second bucket for the same key adds to the sums instead of replacing them; another key gets its own row.
    const row = async (intent: string) => (await engine.executeRaw<Record<string, number | string>>(
      `SELECT count, sum_results, sum_tokens, sum_budget_dropped, cache_hit, cache_miss, sum_rank1_score, count_rank1, rank1_lt_solid, rank1_solid, rank1_high, first_seen, last_seen
         FROM search_telemetry WHERE date = '2000-01-01' AND mode = 'smoke-p6-g2-mode' AND intent = $1`, [intent]))[0];
    const bucket = (intent: string) => ({ date: '2000-01-01', mode: 'smoke-p6-g2-mode', intent, count: 2, sum_results: 10, sum_tokens: 300, sum_budget_dropped: 1, cache_hit: 1, cache_miss: 1,
      sum_rank1_score: 1.5, count_rank1: 2, rank1_lt_solid: 1, rank1_solid: 1, rank1_high: 0 });
    try {
      expect(await row('smoke-p6-g2-intent')).toBeUndefined();
      await engine.recordSearchTelemetry(bucket('smoke-p6-g2-intent'));
      const once = (await row('smoke-p6-g2-intent'))!;
      expect([once.count, once.sum_results, once.sum_tokens, once.cache_hit, once.count_rank1].map(Number)).toEqual([2, 10, 300, 1, 2]);
      expect(Number(once.sum_rank1_score)).toBeCloseTo(1.5);
      await engine.recordSearchTelemetry(bucket('smoke-p6-g2-intent'));
      const twice = (await row('smoke-p6-g2-intent'))!;
      expect([twice.count, twice.sum_results, twice.sum_tokens, twice.sum_budget_dropped, twice.cache_hit, twice.cache_miss, twice.count_rank1, twice.rank1_lt_solid, twice.rank1_solid, twice.rank1_high].map(Number))
        .toEqual([4, 20, 600, 2, 2, 2, 4, 2, 2, 0]);
      expect(Number(twice.sum_rank1_score)).toBeCloseTo(3);
      expect(String(twice.first_seen)).toBe(String(once.first_seen));
      expect(await row('smoke-p6-g2-intent-two')).toBeUndefined();
      await engine.recordSearchTelemetry(bucket('smoke-p6-g2-intent-two'));
      expect(Number((await row('smoke-p6-g2-intent-two'))!.count)).toBe(2);
    } finally {
      await engine.executeRaw(`DELETE FROM search_telemetry WHERE mode = 'smoke-p6-g2-mode'`);
    }
  },
// end smoke: recordSearchTelemetry
// smoke: refreshFenceFactFields
  refreshFenceFactFields: async () => {
    // Writes the fence row's cells onto the page's fact at that row number and leaves facts at other row numbers unchanged.
    const src = 'smoke-p6-g3-refresh-fence';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const slug = 'smoke-p6-g3/refresh-fence';
      const mk = async (text: string, row: number) => {
        const f = await engine.insertFact({ fact: text, source: 'smoke-p6-g3', entity_slug: 'smoke-p6-g3/e' }, { source_id: src });
        await engine.executeRaw(`UPDATE facts SET source_markdown_slug = $2, row_num = $3, kind = 'fact', notability = 'medium', context = 'old context' WHERE id = $1`, [f.id, slug, row]);
        return f.id;
      };
      const one = await mk('smoke-p6-g3 refresh one', 1);
      const two = await mk('smoke-p6-g3 refresh two', 2);
      const rows = JSON.stringify([{ row_num: 1, kind: 'event', notability: 'high', context: 'new context', valid_from: null, valid_until: null, until_cell: false,
        expired_at: null, source: 'smoke-p6-g3-new-source', confidence: 0.5, claim_metric: null, claim_value: null, claim_unit: null, claim_period: null, attributed_to: null }]);
      await engine.refreshFenceFactFields(src, slug, rows);
      const read = async (id: number) => (await engine.executeRaw<{ kind: string; notability: string; context: string; source: string; confidence: number | null }>(
        `SELECT kind, notability, context, source, confidence FROM facts WHERE id = $1`, [id]))[0]!;
      expect(await read(one)).toEqual({ kind: 'event', notability: 'high', context: 'new context', source: 'smoke-p6-g3-new-source', confidence: 0.5 });
      expect(await read(two)).toMatchObject({ kind: 'fact', notability: 'medium', context: 'old context', source: 'smoke-p6-g3' });
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: refreshFenceFactFields
// smoke: relationExists
  relationExists: async () => {
    // Answers whether a relation name resolves on the connection's search path: a real table is true, a name nothing owns is false.
    expect(await engine.relationExists('pages')).toBe(true);
    expect(await engine.relationExists('facts')).toBe(true);
    expect(await engine.relationExists('smoke_p6_g2_no_such_relation')).toBe(false);
  },
// end smoke: relationExists
// smoke: upsertFenceCandidatePart
  upsertFenceCandidatePart: async () => {
    // A judged part is stored under its candidate with the ids; a second part is added beside the first, and a repeat of one part replaces it.
    const op = 'smoke-p6-g2-fence-upsert';
    const ids = { sourceId: 'smoke-p6-g2-fence-upsert', incarnation: 'smoke-p6-g2-inc', key: 'smoke/p6-g2/upsert' };
    const base = { tier: 'manual' as const, reasons: ['smoke'], location: null, sha256: 'smoke-p6-g2', checked_at: '2020-01-01T00:00:00Z' };
    const page = { ...base, page_id: 7, updated_at: '2020-01-01T00:00:00Z', content_hash: null, source_path: null };
    const read = () => engine.executeRaw<{ record: Record<string, unknown> }>(
      `SELECT completed_keys->0 AS record FROM op_checkpoints WHERE op = $1 AND fingerprint = 'smoke-p6-g2-upsert:a'`, [op]);
    try {
      expect(await read()).toEqual([]);
      expect(await engine.upsertFenceCandidatePart(op, 'smoke-p6-g2-upsert:a', ids, 'page', page)).toBeUndefined();
      const first = (await read())[0]!.record;
      expect(first).toMatchObject({ version: 1, source_id: ids.sourceId, incarnation: ids.incarnation, key: ids.key, page: { page_id: 7, tier: 'manual' } });
      expect(first.file).toBeUndefined();
      await engine.upsertFenceCandidatePart(op, 'smoke-p6-g2-upsert:a', ids, 'file', { ...base, path: 'a.md', mtime_ms: 5 });
      await engine.upsertFenceCandidatePart(op, 'smoke-p6-g2-upsert:a', ids, 'page', { ...page, page_id: 8 });
      const second = (await read())[0]!.record;
      expect(second).toMatchObject({ key: ids.key, page: { page_id: 8 }, file: { path: 'a.md', mtime_ms: 5 } });
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = $1`, [op]);
    }
  },
// end smoke: upsertFenceCandidatePart
// smoke: upsertFenceTrendRunRecord
  upsertFenceTrendRunRecord: async () => {
    // Stores a sync run's trend record as the one record of a new parent, and on a rewrite replaces the record but keeps the day the first write recorded, so a run counts once.
    const op = 'smoke-p6-g6-fence-trend';
    const fingerprint = 'smoke-p6-g6-run';
    const read = async () => (await engine.executeRaw<{ completed_keys: unknown }>('SELECT completed_keys FROM op_checkpoints WHERE op = $1 AND fingerprint = $2', [op, fingerprint])).map((r) => r.completed_keys);
    try {
      await engine.upsertFenceTrendRunRecord(op, fingerprint, { day: '2024-01-01', n: 1 });
      expect(await read()).toEqual([[{ day: '2024-01-01', n: 1 }]]);
      await engine.upsertFenceTrendRunRecord(op, fingerprint, { day: '2024-03-03', n: 2 });
      expect(await read()).toEqual([[{ day: '2024-01-01', n: 2 }]]);
      await engine.upsertFenceTrendRunRecord(op, `${fingerprint}-b`, { day: '2024-05-05', n: 3 });
      expect((await engine.executeRaw('SELECT 1 FROM op_checkpoints WHERE op = $1', [op])).length).toBe(2);
    } finally {
      await engine.executeRaw('DELETE FROM op_checkpoints WHERE op = $1', [op]);
    }
  },
// end smoke: upsertFenceTrendRunRecord
// smoke: writeFenceScanRecord
  writeFenceScanRecord: async () => {
    // The record is stored as the one element of completed_keys, and a second write at the same (op, fingerprint) replaces it.
    const op = 'smoke-p6-g2-fence-scan-write';
    const mk = (afterId: number) => ({
      version: 1 as const, source_id: 'smoke-p6-g2-write', incarnation: 'smoke-p6-g2-inc', rules: 'smoke-p6-g2-rules',
      pages: { watermark: null, pass: null, backfill: { after_id: afterId, done: false, started_at: '2020-01-01T00:00:00Z' } },
      files: null, census: { complete: false, fresh_at: null, checked_at: '2020-01-01T00:00:00Z' },
    });
    try {
      expect(await engine.writeFenceScanRecord(op, 'smoke-p6-g2-write:inc', mk(1))).toBeUndefined();
      await engine.writeFenceScanRecord(op, 'smoke-p6-g2-write:inc', mk(2));
      const rows = await engine.executeRaw<{ n: number; after_id: number }>(
        `SELECT jsonb_array_length(completed_keys) AS n, (completed_keys->0->'pages'->'backfill'->>'after_id')::int AS after_id
           FROM op_checkpoints WHERE op = $1`, [op]);
      expect(rows).toEqual([{ n: 1, after_id: 2 }]);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = $1`, [op]);
    }
  },
// end smoke: writeFenceScanRecord
// smoke: writeFenceTakeResolutions
  writeFenceTakeResolutions: async () => {
    // Writes each fence row's resolution cells onto the page's take at that row number, leaving takes at other row numbers untouched.
    const src = 'smoke-p6-g3-write-resolutions';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const page = await engine.putPage('smoke-p6-g3/write-res', { type: 'note', title: 'Smoke write res', compiled_truth: 't' }, { sourceId: src });
      await engine.executeRaw(
        `INSERT INTO takes(page_id, row_num, claim, kind, holder) VALUES ($1, 1, 'claim one', 'take', 'world'), ($1, 2, 'claim two', 'take', 'world')`, [page.id]);
      await engine.writeFenceTakeResolutions(page.id, JSON.stringify([{ row_num: 1, resolved_at: '2026-01-02T03:04:05Z', resolved_quality: 'incorrect',
        resolved_outcome: false, resolved_source: 'smoke-source', resolved_value: null, resolved_unit: null, resolved_by: 'smoke-by' }]));
      const rows = await engine.executeRaw<{ row_num: number; at: string | null; quality: string | null; outcome: boolean | null; src: string | null; by: string | null }>(
        `SELECT row_num, to_char(resolved_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS at, resolved_quality AS quality, resolved_outcome AS outcome, resolved_source AS src, resolved_by AS by
           FROM takes WHERE page_id = $1 ORDER BY row_num`, [page.id]);
      expect(rows).toEqual([
        { row_num: 1, at: '2026-01-02T03:04:05Z', quality: 'incorrect', outcome: false, src: 'smoke-source', by: 'smoke-by' },
        { row_num: 2, at: null, quality: null, outcome: null, src: null, by: null }]);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: writeFenceTakeResolutions
