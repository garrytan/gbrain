// Seeded-PGLite smokes for 87 UNCALLED members on cut 6.8 (group g4 of 6), written on vorflux/part6-6.1-6.8 and
// checked there with all 539 smokes forward and in reverse order plus tsc (commit 5a2f77049b).

// smoke: clearPageChildOrphans
  clearPageChildOrphans: async () => {
    // Deletes the rows of a listed page-child column whose page is gone and answers how many; an unlisted table or column is refused before any SQL runs.
    const tag = 'smoke-p6-g4-orphan-tag';
    try {
      await expect(engine.clearPageChildOrphans({ table: 'pages', col: 'id' })).rejects.toThrow('not a page child column: pages.id');
      expect(await engine.clearPageChildOrphans({ table: 'tags', col: 'page_id' })).toBe(0);
      // An orphan needs a child row with no page: write it with FK triggers off, then restore the setting.
      await engine.executeRaw(`SET session_replication_role = replica`);
      try {
        await engine.executeRaw(`INSERT INTO tags(page_id, tag) VALUES (987654321, $1)`, [tag]);
      } finally {
        await engine.executeRaw(`SET session_replication_role = DEFAULT`);
      }
      expect(await engine.clearPageChildOrphans({ table: 'tags', col: 'page_id' })).toBe(1);
      const left = await engine.executeRaw<{ tag: string }>(`SELECT tag FROM tags WHERE tag = $1`, [tag]);
      expect(left).toEqual([]);
      // A second sweep finds nothing.
      expect(await engine.clearPageChildOrphans({ table: 'tags', col: 'page_id' })).toBe(0);
    } finally {
      await engine.executeRaw(`DELETE FROM tags WHERE tag = $1`, [tag]);
    }
  },
// end smoke: clearPageChildOrphans

// smoke: countPageChildOrphans
  countPageChildOrphans: async () => {
    // Counts child rows whose page no longer exists (0 on a healthy brain, +1 per orphan); a column outside the page-child list is refused.
    const tag = 'smoke-p6-g4-orphan-count';
    try {
      await expect(engine.countPageChildOrphans({ table: 'pages', col: 'id' })).rejects.toThrow('not a page child column: pages.id');
      const before = await engine.countPageChildOrphans({ table: 'tags', col: 'page_id' });
      expect(before).toBe(0);
      await engine.executeRaw(`SET session_replication_role = replica`);
      try {
        await engine.executeRaw(`INSERT INTO tags(page_id, tag) VALUES (987654322, $1)`, [tag]);
      } finally {
        await engine.executeRaw(`SET session_replication_role = DEFAULT`);
      }
      expect(await engine.countPageChildOrphans({ table: 'tags', col: 'page_id' })).toBe(before + 1);
      // The count is per column: another child table is unaffected.
      expect(await engine.countPageChildOrphans({ table: 'takes', col: 'page_id' })).toBe(0);
    } finally {
      await engine.executeRaw(`DELETE FROM tags WHERE tag = $1`, [tag]);
    }
  },
// end smoke: countPageChildOrphans

// smoke: countAccessReaderDrift
  countAccessReaderDrift: async () => {
    // Counts pages whose stored readers differ from the readers their frontmatter names: 0 when the write path keeps them in step, +1 for a page whose frontmatter names readers its stored readers lack.
    const src = 'smoke-p6-g4-drift';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const before = await engine.countAccessReaderDrift();
      expect(before).toBe(0);
      await engine.putPage('smoke-p6-g4/drift', { type: 'note', title: 'Drift', compiled_truth: 'drift body' }, { sourceId: src });
      expect(await engine.countAccessReaderDrift()).toBe(before);
      // Name a reader in the frontmatter behind the write path's back (triggers off), as a page written before the member-access migration looks.
      await engine.executeRaw(`SET session_replication_role = replica`);
      try {
        await engine.executeRaw(`UPDATE pages SET frontmatter = '{"readable_by":["alice"]}'::jsonb WHERE source_id = $1`, [src]);
      } finally {
        await engine.executeRaw(`SET session_replication_role = DEFAULT`);
      }
      expect(await engine.countAccessReaderDrift()).toBe(before + 1);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: countAccessReaderDrift

// smoke: countArchivedEmbeddingWork
  countArchivedEmbeddingWork: async () => {
    // Counts live pages of archived sources that still owe embedding work; a page in an active source never counts, and a source filter narrows it.
    const archived = 'smoke-p6-g4-arch';
    const active = 'smoke-p6-g4-act';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [archived, active]);
    try {
      await engine.putPage('smoke-p6-g4/arch', { type: 'note', title: 'Arch', compiled_truth: 'archived body' }, { sourceId: archived });
      await engine.putPage('smoke-p6-g4/act', { type: 'note', title: 'Act', compiled_truth: 'active body' }, { sourceId: active });
      const opts = { sourceId: archived, signature: null, includeNullSignature: false, includeUnsealed: true, column: 'embedding' };
      // Nothing is archived yet, so nothing is blocked.
      expect(await engine.countArchivedEmbeddingWork(opts)).toBe(0);
      await engine.executeRaw(`UPDATE sources SET archived = true WHERE id = $1`, [archived]);
      expect(await engine.countArchivedEmbeddingWork(opts)).toBe(1);
      // The active source's page is not archived work, whatever filter names it.
      expect(await engine.countArchivedEmbeddingWork({ ...opts, sourceId: active })).toBe(0);
      // A chunkless page still owes its chunks with `column` null (every chunk reads as missing its vector).
      expect(await engine.countArchivedEmbeddingWork({ ...opts, includeUnsealed: false, column: null })).toBe(1);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = ANY($1::text[])`, [[archived, active]]);
    }
  },
// end smoke: countArchivedEmbeddingWork

// smoke: countEmbedPendingProjections
  countEmbedPendingProjections: async () => {
    // Counts pages whose text projection is not yet sealed, narrowed by source and by active/archived scope; a source with no such page counts 0.
    const src = 'smoke-p6-g4-pend';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const scope = { sourceId: src, existingChunksOnly: false, activeSourcesOnly: true, stale: null };
      expect(await engine.countEmbedPendingProjections(scope)).toBe(0);
      await engine.putPage('smoke-p6-g4/pend', { type: 'note', title: 'Pend', compiled_truth: 'pending body' }, { sourceId: src });
      expect(await engine.countEmbedPendingProjections(scope)).toBe(1);
      // existingChunksOnly drops a page that has no chunk rows yet.
      expect(await engine.countEmbedPendingProjections({ ...scope, existingChunksOnly: true })).toBe(0);
      // A sealed page (projection revision equals the knowledge revision) is no longer pending.
      await engine.executeRaw(`UPDATE pages SET text_projection_revision = knowledge_revision WHERE source_id = $1`, [src]);
      expect(await engine.countEmbedPendingProjections(scope)).toBe(0);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: countEmbedPendingProjections

// smoke: listEmbedPendingProjections
  listEmbedPendingProjections: async () => {
    // Lists the pending pages of active sources by page id, at most `limit`, each as {source_id, slug, page_kind}; an archived source lists none.
    const src = 'smoke-p6-g4-plist';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const scope = { sourceId: src, existingChunksOnly: false, activeSourcesOnly: false, stale: null };
      expect(await engine.listEmbedPendingProjections(scope, 10)).toEqual([]);
      await engine.putPage('smoke-p6-g4/plist-1', { type: 'note', title: 'One', compiled_truth: 'first body' }, { sourceId: src });
      await engine.putPage('smoke-p6-g4/plist-2', { type: 'note', title: 'Two', compiled_truth: 'second body' }, { sourceId: src });
      expect(await engine.listEmbedPendingProjections(scope, 10)).toEqual([
        { source_id: src, slug: 'smoke-p6-g4/plist-1', page_kind: 'markdown' },
        { source_id: src, slug: 'smoke-p6-g4/plist-2', page_kind: 'markdown' },
      ]);
      expect((await engine.listEmbedPendingProjections(scope, 1)).map((r) => r.slug)).toEqual(['smoke-p6-g4/plist-1']);
      await engine.executeRaw(`UPDATE sources SET archived = true WHERE id = $1`, [src]);
      expect(await engine.listEmbedPendingProjections(scope, 10)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listEmbedPendingProjections

// smoke: listEmbedProjectionRepairPages
  listEmbedProjectionRepairPages: async () => {
    // Pages a rebuild can build, after a page-id cursor, by id and at most `limit`, as {slug, source_id, id}; the cursor pages through them.
    const src = 'smoke-p6-g4-repair';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const scope = { sourceId: src, existingChunksOnly: false, activeSourcesOnly: true, stale: null };
      expect(await engine.listEmbedProjectionRepairPages(scope, 0, 10)).toEqual([]);
      const a = await engine.putPage('smoke-p6-g4/repair-1', { type: 'note', title: 'One', compiled_truth: 'first body' }, { sourceId: src });
      const b = await engine.putPage('smoke-p6-g4/repair-2', { type: 'note', title: 'Two', compiled_truth: 'second body' }, { sourceId: src });
      expect(await engine.listEmbedProjectionRepairPages(scope, 0, 10)).toEqual([
        { slug: 'smoke-p6-g4/repair-1', source_id: src, id: a.id },
        { slug: 'smoke-p6-g4/repair-2', source_id: src, id: b.id },
      ]);
      expect(await engine.listEmbedProjectionRepairPages(scope, a.id, 10)).toEqual([{ slug: 'smoke-p6-g4/repair-2', source_id: src, id: b.id }]);
      expect(await engine.listEmbedProjectionRepairPages(scope, b.id, 10)).toEqual([]);
      expect(await engine.listEmbedProjectionRepairPages(scope, 0, 1)).toHaveLength(1);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listEmbedProjectionRepairPages

// smoke: readPageIsSegmented
  readPageIsSegmented: async () => {
    // True only for a page that keeps its body in segments: an inline page and an unknown id both read false.
    expect(await engine.readPageIsSegmented(fundAPageId)).toBe(false);
    expect(await engine.readPageIsSegmented(987654323)).toBe(false);
    const src = 'smoke-p6-g4-seg';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const page = await engine.putPage('smoke-p6-g4/seg', { type: 'note', title: 'Seg', compiled_truth: 'segmented body' }, { sourceId: src });
      expect(await engine.readPageIsSegmented(page.id)).toBe(false);
      // Mark the page's storage as segmented behind the write path (triggers off): the read follows the stored column.
      await engine.executeRaw(`SET session_replication_role = replica`);
      try {
        await engine.executeRaw(`UPDATE pages SET body_storage = 'segmented', compiled_truth = NULL, timeline = NULL, body_bytes = 14 WHERE id = $1`, [page.id]);
      } finally {
        await engine.executeRaw(`SET session_replication_role = DEFAULT`);
      }
      expect(await engine.readPageIsSegmented(page.id)).toBe(true);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: readPageIsSegmented

// smoke: readPageProvenanceComplete
  readPageProvenanceComplete: async () => {
    // True only when every visible chunk of the page holds a vector current for the model and width; an unknown page, another model or another width reads false.
    const src = 'smoke-p6-g4-prov';
    const model = 'openai:text-embedding-3-large';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      expect(await engine.readPageProvenanceComplete('smoke-p6-g4/missing', src, model, DIM, 'embedding')).toBe(false);
      await engine.putPage('smoke-p6-g4/prov', { type: 'note', title: 'Prov', compiled_truth: 'provenance body' }, { sourceId: src });
      await engine.upsertChunks('smoke-p6-g4/prov', [
        { chunk_index: 0, chunk_text: 'provenance body', chunk_source: 'compiled_truth', embedding: unitEmbedding(), token_count: 2 },
      ], { sourceId: src });
      // A page whose text projection is not sealed has no visible chunks yet.
      expect(await engine.readPageProvenanceComplete('smoke-p6-g4/prov', src, model, DIM, 'embedding')).toBe(false);
      await engine.executeRaw(`UPDATE pages SET text_projection_revision = knowledge_revision WHERE source_id = $1`, [src]);
      expect(await engine.readPageProvenanceComplete('smoke-p6-g4/prov', src, model, DIM, 'embedding')).toBe(true);
      expect(await engine.readPageProvenanceComplete('smoke-p6-g4/prov', src, 'other:model', DIM, 'embedding')).toBe(false);
      expect(await engine.readPageProvenanceComplete('smoke-p6-g4/prov', src, model, 768, 'embedding')).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: readPageProvenanceComplete

// smoke: lockContentDriftState
  lockContentDriftState: async () => {
    // Creates the sweep's cursor row with `initial` when absent and answers its stored value; a later call with another initial keeps the stored one.
    const key = 'smoke-p6-g4-drift-cursor';
    try {
      expect(await engine.lockContentDriftState(key, '0')).toBe('0');
      expect(await engine.lockContentDriftState(key, '999')).toBe('0');
      await engine.executeRaw(`UPDATE config SET value = '42' WHERE key = $1`, [key]);
      expect(await engine.lockContentDriftState(key, '0')).toBe('42');
    } finally {
      await engine.executeRaw(`DELETE FROM config WHERE key = $1`, [key]);
    }
  },
// end smoke: lockContentDriftState

// smoke: invalidateContentDriftChunks
  invalidateContentDriftChunks: async () => {
    // Drops the vector of each chunk whose text changed since it was embedded and reports {last_id, checked, drifted}; an invalid window is refused.
    const src = 'smoke-p6-g4-cdrift';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      await expect(engine.invalidateContentDriftChunks({ column: 'embedding', afterChunkId: 0, limit: 0 })).rejects.toThrow('invalid content-drift batch window');
      await engine.putPage('smoke-p6-g4/cdrift', { type: 'note', title: 'Drift', compiled_truth: 'drift body' }, { sourceId: src });
      await engine.upsertChunks('smoke-p6-g4/cdrift', [
        { chunk_index: 0, chunk_text: 'drift body', chunk_source: 'compiled_truth', embedding: unitEmbedding(), token_count: 2 },
      ], { sourceId: src });
      const [mine] = await engine.executeRaw<{ id: number }>(`SELECT id FROM content_chunks WHERE page_id = (SELECT id FROM pages WHERE source_id = $1)`, [src]);
      // The window is one chunk wide, starting just before this page's chunk, so the seeded chunks are never examined.
      const window = { column: 'embedding', afterChunkId: Number(mine.id) - 1, limit: 1, sourceId: src };
      // An untouched chunk's text still matches its embedded hash: examined, not drifted.
      const clean = await engine.invalidateContentDriftChunks(window);
      expect([Number(clean.checked), Number(clean.drifted)]).toEqual([1, 0]);
      await engine.executeRaw(`UPDATE content_chunks SET chunk_text = 'drift body, edited' WHERE page_id = (SELECT id FROM pages WHERE source_id = $1)`, [src]);
      const drifted = await engine.invalidateContentDriftChunks(window);
      expect([Number(drifted.checked), Number(drifted.drifted)]).toEqual([1, 1]);
      expect(Number(drifted.last_id)).toBe(Number(mine.id));
      const rows = await engine.executeRaw<{ has_vector: boolean }>(
        `SELECT embedding IS NOT NULL AS has_vector FROM content_chunks WHERE page_id = (SELECT id FROM pages WHERE source_id = $1)`, [src]);
      expect(rows).toEqual([{ has_vector: false }]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: invalidateContentDriftChunks

// smoke: countPersistenceRequestRows
  countPersistenceRequestRows: async () => {
    // The exact count is a text row count that rises by one per admitted request; the estimate answers the same {rows} shape from planner statistics.
    const src = 'smoke-p6-g4-cprr';
    const reqId = '00000000-0000-4000-8000-00000000c101';
    const before = await engine.countPersistenceRequestRows(false);
    expect(typeof before?.rows).toBe('string');
    await engine.executeRaw(`SET session_replication_role = replica`);
    try {
      await engine.executeRaw(
        `INSERT INTO persistence_requests(principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation)
         VALUES ('local_cli', 'smoke-p6-g4-cprr', $1::uuid, 'put_page', $2, $1::uuid, 'smoke-p6-g4/cprr', 'd-cprr', '{}'::jsonb, 10, 7)`,
        [reqId, src],
      );
      const after = await engine.countPersistenceRequestRows(false);
      expect(Number(after?.rows)).toBe(Number(before?.rows) + 1);
      const estimate = await engine.countPersistenceRequestRows(true);
      expect(estimate?.rows).toMatch(/^\d+$/);
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_requests WHERE source_id = $1`, [src]);
      await engine.executeRaw(`SET session_replication_role = DEFAULT`);
    }
    expect(await engine.countPersistenceRequestRows(false)).toEqual(before);
  },
// end smoke: countPersistenceRequestRows

// smoke: listLifetimeCounters
  listLifetimeCounters: async () => {
    // Lists the lifetime id total of the brain counter and every principal counter as text, ordered by key; a counter outside those two families never appears.
    const keyB = 'principal:smoke-p6-g4-lc-b';
    const keyA = 'principal:smoke-p6-g4-lc-a';
    const other = 'smoke-p6-g4-lc-other';
    try {
      await engine.executeRaw(`INSERT INTO persistence_counters(key, lifetime_ids) VALUES ($1, 5), ($2, 12), ($3, 99)`, [keyB, keyA, other]);
      const rows = await engine.listLifetimeCounters();
      const mine = rows.filter((r: { key: string }) => r.key.startsWith('principal:smoke-p6-g4-lc-'));
      expect(mine).toEqual([{ key: keyA, lifetime_ids: '12' }, { key: keyB, lifetime_ids: '5' }]);
      expect(rows.some((r: { key: string }) => r.key === other)).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_counters WHERE key IN ($1, $2, $3)`, [keyA, keyB, other]);
    }
  },
// end smoke: listLifetimeCounters

// smoke: readAdmissionSample
  readAdmissionSample: async () => {
    // Counts the recent admissions (all, or one principal's) with the oldest creation time as text; a principal with no requests samples zero and a null oldest.
    const src = 'smoke-p6-g4-adm';
    const ids = ['00000000-0000-4000-8000-00000000a101', '00000000-0000-4000-8000-00000000a102'];
    const before = await engine.readAdmissionSample(null);
    await engine.executeRaw(`SET session_replication_role = replica`);
    try {
      for (const [i, id] of ids.entries()) {
        await engine.executeRaw(
          `INSERT INTO persistence_requests(principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation)
           VALUES ('local_cli', 'smoke-p6-g4-adm', $1::uuid, 'put_page', $2, $1::uuid, $3, $4, '{}'::jsonb, 10, 7)`,
          [id, src, `smoke-p6-g4/adm${i}`, `d-adm${i}`],
        );
      }
      const mine = await engine.readAdmissionSample(['local_cli', 'smoke-p6-g4-adm']);
      expect(mine?.admissions).toBe(2);
      expect(typeof mine?.oldest).toBe('string');
      expect(await engine.readAdmissionSample(['local_cli', 'smoke-p6-g4-nobody'])).toEqual({ admissions: 0, oldest: null });
      const all = await engine.readAdmissionSample(null);
      expect(all?.admissions).toBe((before?.admissions ?? 0) + 2);
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_requests WHERE source_id = $1`, [src]);
      await engine.executeRaw(`SET session_replication_role = DEFAULT`);
    }
    expect(await engine.readAdmissionSample(null)).toEqual(before);
  },
// end smoke: readAdmissionSample

// smoke: listRunningRequestStalls
  listRunningRequestStalls: async () => {
    // Lists only requests in the running state, oldest sequence first, with no_root_progress true while nothing for that source has completed inside the window; queued requests never show.
    const src = 'smoke-p6-g4-stall';
    const running = '00000000-0000-4000-8000-00000000b101';
    const queued = '00000000-0000-4000-8000-00000000b102';
    await engine.executeRaw(`SET session_replication_role = replica`);
    try {
      for (const [id, state] of [[running, 'running'], [queued, 'queued']]) {
        await engine.executeRaw(
          `INSERT INTO persistence_requests(principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation, state)
           VALUES ('local_cli', 'smoke-p6-g4-stall', $1::uuid, 'put_page', $2, $1::uuid, $3, $4, '{}'::jsonb, 10, 7, $5)`,
          [id, src, `smoke-p6-g4/${state}`, `d-${state}`, state],
        );
      }
      const rows = await engine.listRunningRequestStalls(60_000);
      const mine = rows.filter((r: { source_id: string }) => r.source_id === src);
      expect(mine.length).toBe(1);
      expect(mine[0].request_id).toBe(running);
      expect(mine[0].state).toBe('running');
      expect(mine[0].operation).toBe('put_page');
      expect(mine[0].no_root_progress).toBe(true);
      expect(mine[0].publication_started).toBe(false);
      expect(mine[0].worktree_id).toBeNull();
      // A recent terminal request for the same source is progress: the stall is no longer reported as stuck.
      await engine.executeRaw(
        `INSERT INTO persistence_requests(principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation, state, completed_at)
         VALUES ('local_cli', 'smoke-p6-g4-stall', '00000000-0000-4000-8000-00000000b103'::uuid, 'put_page', $1, '00000000-0000-4000-8000-00000000b103'::uuid, 'smoke-p6-g4/done', 'd-done', '{}'::jsonb, 10, 7, 'committed', now())`,
        [src],
      );
      const after = (await engine.listRunningRequestStalls(60_000)).filter((r: { source_id: string }) => r.source_id === src);
      expect(after.length).toBe(1);
      expect(after[0].no_root_progress).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_requests WHERE source_id = $1`, [src]);
      await engine.executeRaw(`SET session_replication_role = DEFAULT`);
    }
  },
// end smoke: listRunningRequestStalls

// smoke: readCounterDrift
  readCounterDrift: async () => {
    // Compares each principal counter's terminal bytes with the sum its requests reserve: the counter, the request row count and byte sum come back as text, and the clamp setting is null when unset.
    const key = 'principal:local_cli:smoke-p6-g4-cd';
    const src = 'smoke-p6-g4-cd';
    await engine.executeRaw(`SET session_replication_role = replica`);
    try {
      await engine.executeRaw(`INSERT INTO persistence_counters(key, terminal_bytes) VALUES ($1, 99)`, [key]);
      for (const [i, bytes] of [7, 5].entries()) {
        await engine.executeRaw(
          `INSERT INTO persistence_requests(principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation)
           VALUES ('local_cli', 'smoke-p6-g4-cd', $1::uuid, 'put_page', $2, $1::uuid, $3, $4, '{}'::jsonb, 10, $5)`,
          [`00000000-0000-4000-8000-00000000d10${i}`, src, `smoke-p6-g4/cd${i}`, `d-cd${i}`, bytes],
        );
      }
      const rows = await engine.readCounterDrift('smoke-p6-g4.no-such-clamp-key');
      const mine = rows.filter((r: { key: string }) => r.key === key);
      expect(mine).toEqual([{ key, counter: '99', req_rows: '2', req_bytes: '12', topo_rows: '0', topo_bytes: '0', clamped: null }]);
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_requests WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM persistence_counters WHERE key = $1`, [key]);
      await engine.executeRaw(`SET session_replication_role = DEFAULT`);
    }
  },
// end smoke: readCounterDrift

// smoke: readMaxRequestSequence
  readMaxRequestSequence: async () => {
    // Answers the highest request sequence as text, null for an empty ledger, and it moves up to the newest admitted request.
    const src = 'smoke-p6-g4-seq';
    const before = await engine.readMaxRequestSequence();
    expect(before === null || /^\d+$/.test(before)).toBe(true);
    await engine.executeRaw(`SET session_replication_role = replica`);
    try {
      const seqs: bigint[] = [];
      for (const i of [0, 1]) {
        const [row] = await engine.executeRaw<{ sequence: string }>(
          `INSERT INTO persistence_requests(principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation)
           VALUES ('local_cli', 'smoke-p6-g4-seq', $1::uuid, 'put_page', $2, $1::uuid, $3, $4, '{}'::jsonb, 10, 7) RETURNING sequence::text`,
          [`00000000-0000-4000-8000-00000000e10${i}`, src, `smoke-p6-g4/seq${i}`, `d-seq${i}`],
        );
        seqs.push(BigInt(row.sequence));
        expect(await engine.readMaxRequestSequence()).toBe(row.sequence);
      }
      expect(seqs[1] > seqs[0]).toBe(true);
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_requests WHERE source_id = $1`, [src]);
      await engine.executeRaw(`SET session_replication_role = DEFAULT`);
    }
    expect(await engine.readMaxRequestSequence()).toBe(before);
  },
// end smoke: readMaxRequestSequence

// smoke: listRefusalBreakerRows
  listRefusalBreakerRows: async () => {
    // Groups recent failed submit_job requests by slug, digest and error code and keeps the groups at or above the threshold, naming the newest request and its recorded origin; another source or a higher threshold finds none.
    const src = 'smoke-p6-g4-brk';
    await engine.executeRaw(`SET session_replication_role = replica`);
    try {
      for (const i of [1, 2]) {
        await engine.executeRaw(
          `INSERT INTO persistence_requests(principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent, intent_bytes, terminal_reservation, state, error_code, error_message, error_detail, completed_at)
           VALUES ('local_cli', 'smoke-p6-g4-brk', $1::uuid, 'submit_job', $2, $1::uuid, 'smoke-p6-g4/brk', 'd-brk', '{}'::jsonb, '{"kind":"job"}'::jsonb, 10, 7, 'failed', 'smoke_boom', 'boom', '{"origin":"smoke-origin"}'::jsonb, now())`,
          [`00000000-0000-4000-8000-00000000f10${i}`, src],
        );
      }
      expect(await engine.listRefusalBreakerRows(src, 1, 2, 10)).toEqual([
        { slug: 'smoke-p6-g4/brk', error_code: 'smoke_boom', refusals: '2', last_request_id: '00000000-0000-4000-8000-00000000f102', cause: 'smoke-origin' },
      ]);
      expect(await engine.listRefusalBreakerRows(src, 1, 3, 10)).toEqual([]);
      expect(await engine.listRefusalBreakerRows('smoke-p6-g4-brk-other', 1, 2, 10)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_requests WHERE source_id = $1`, [src]);
      await engine.executeRaw(`SET session_replication_role = DEFAULT`);
    }
  },
// end smoke: listRefusalBreakerRows

// smoke: listRecentDriftReceiptSlugs
  listRecentDriftReceiptSlugs: async () => {
    // Lists the distinct slugs of source_changed conflicts with the given message whose sequence is above the floor, with the total, ordered by slug; the floor and the message both narrow it.
    const src = 'smoke-p6-g4-rdr';
    const msg = 'smoke-p6-g4 source drifted';
    await engine.executeRaw(`SET session_replication_role = replica`);
    try {
      const seqs: string[] = [];
      for (const i of [0, 1]) {
        const [row] = await engine.executeRaw<{ sequence: string }>(
          `INSERT INTO persistence_requests(principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation, state, error_code, error_message, completed_at)
           VALUES ('local_cli', 'smoke-p6-g4-rdr', $1::uuid, 'put_page', $2, $1::uuid, $3, $4, '{}'::jsonb, 10, 7, 'conflict', 'source_changed', $5, now()) RETURNING sequence::text`,
          [`00000000-0000-4000-8000-00000000a20${i}`, src, `smoke-p6-g4/rdr${i}`, `d-rdr${i}`, msg],
        );
        seqs.push(row.sequence);
      }
      expect(await engine.listRecentDriftReceiptSlugs(src, '0', msg)).toEqual([
        { slug: 'smoke-p6-g4/rdr0', total: 2 },
        { slug: 'smoke-p6-g4/rdr1', total: 2 },
      ]);
      expect(await engine.listRecentDriftReceiptSlugs(src, seqs[0], msg)).toEqual([{ slug: 'smoke-p6-g4/rdr1', total: 1 }]);
      expect(await engine.listRecentDriftReceiptSlugs(src, seqs[1], msg)).toEqual([]);
      expect(await engine.listRecentDriftReceiptSlugs(src, '0', 'a different message')).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_requests WHERE source_id = $1`, [src]);
      await engine.executeRaw(`SET session_replication_role = DEFAULT`);
    }
  },
// end smoke: listRecentDriftReceiptSlugs

// smoke: listOlderDriftReceiptSlugs
  listOlderDriftReceiptSlugs: async () => {
    // Lists the distinct slugs of source_changed conflicts with the given message whose sequence is at or below the floor, ordered by slug; it is the complement of the recent listing.
    const src = 'smoke-p6-g4-odr';
    const msg = 'smoke-p6-g4 older drift';
    await engine.executeRaw(`SET session_replication_role = replica`);
    try {
      const seqs: string[] = [];
      for (const i of [0, 1]) {
        const [row] = await engine.executeRaw<{ sequence: string }>(
          `INSERT INTO persistence_requests(principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation, state, error_code, error_message, completed_at)
           VALUES ('local_cli', 'smoke-p6-g4-odr', $1::uuid, 'put_page', $2, $1::uuid, $3, $4, '{}'::jsonb, 10, 7, 'conflict', 'source_changed', $5, now()) RETURNING sequence::text`,
          [`00000000-0000-4000-8000-00000000a30${i}`, src, `smoke-p6-g4/odr${i}`, `d-odr${i}`, msg],
        );
        seqs.push(row.sequence);
      }
      expect(await engine.listOlderDriftReceiptSlugs(src, seqs[1], msg, 5000)).toEqual([{ slug: 'smoke-p6-g4/odr0' }, { slug: 'smoke-p6-g4/odr1' }]);
      expect(await engine.listOlderDriftReceiptSlugs(src, seqs[0], msg, 5000)).toEqual([{ slug: 'smoke-p6-g4/odr0' }]);
      expect(await engine.listOlderDriftReceiptSlugs(src, '0', msg, 5000)).toEqual([]);
      expect(await engine.listOlderDriftReceiptSlugs(src, seqs[1], 'another message', 5000)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_requests WHERE source_id = $1`, [src]);
      await engine.executeRaw(`SET session_replication_role = DEFAULT`);
    }
  },
// end smoke: listOlderDriftReceiptSlugs

// smoke: readPublicationRefusals
  readPublicationRefusals: async () => {
    // Buckets the last week's failed publications into database_guard, database_trigger and opaque P0001 refusals; a committed request never counts.
    const src = 'smoke-p6-g4-pub';
    const before = await engine.readPublicationRefusals();
    await engine.executeRaw(`SET session_replication_role = replica`);
    try {
      const rows: Array<[string, string, string | null, string | null, string]> = [
        ['00000000-0000-4000-8000-00000000a401', 'failed', 'writer_coordinator_required', '{"origin":"database_guard"}', 'guard'],
        ['00000000-0000-4000-8000-00000000a402', 'failed', 'storage_error', '{"origin":"database_trigger"}', 'trigger'],
        ['00000000-0000-4000-8000-00000000a403', 'failed', 'storage_error', null, 'Publication failed (P0001) opaque'],
        ['00000000-0000-4000-8000-00000000a404', 'committed', 'writer_coordinator_required', '{"origin":"database_guard"}', 'committed'],
      ];
      for (const [id, state, code, detail, message] of rows) {
        await engine.executeRaw(
          `INSERT INTO persistence_requests(principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation, state, error_code, error_detail, error_message, completed_at)
           VALUES ('local_cli', 'smoke-p6-g4-pub', $1::uuid, 'put_page', $2, $1::uuid, $3, $4, '{}'::jsonb, 10, 7, $5, $6, $7::jsonb, $8, now())`,
          [id, src, `smoke-p6-g4/${id.slice(-3)}`, `d-${id.slice(-3)}`, state, code, detail, message],
        );
      }
      const after = await engine.readPublicationRefusals();
      expect(after).toEqual({ guard: (before?.guard ?? 0) + 1, trigger: (before?.trigger ?? 0) + 1, opaque: (before?.opaque ?? 0) + 1 });
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_requests WHERE source_id = $1`, [src]);
      await engine.executeRaw(`SET session_replication_role = DEFAULT`);
    }
    expect(await engine.readPublicationRefusals()).toEqual(before);
  },
// end smoke: readPublicationRefusals

// smoke: readLiveConsumerSummary
  readLiveConsumerSummary: async () => {
    // Counts the distinct hosts holding a full or promoted consumer lease renewed inside five minutes, with the oldest start in hours; a lapsed lease or a waiter-only consumer does not count.
    const host = '00000000-0000-4000-8000-00000000c201';
    const stale = '00000000-0000-4000-8000-00000000c202';
    const waiter = '00000000-0000-4000-8000-00000000c203';
    const before = await engine.readLiveConsumerSummary();
    try {
      await engine.executeRaw(
        `INSERT INTO persistence_consumers(host_id, pid, nonce, kind, mode, host_json_path, persistence_home, version)
         VALUES ($1::uuid, 1, 'smoke-p6-g4-live', 'cli', 'full', '/smoke-p6-g4/host.json', '/smoke-p6-g4', '1.0.0')`,
        [host],
      );
      await engine.executeRaw(
        `INSERT INTO persistence_consumers(host_id, pid, nonce, kind, mode, host_json_path, persistence_home, version, renewed_at)
         VALUES ($1::uuid, 2, 'smoke-p6-g4-stale', 'cli', 'full', '/smoke-p6-g4/host2.json', '/smoke-p6-g4', '1.0.0', now() - interval '1 hour')`,
        [stale],
      );
      await engine.executeRaw(
        `INSERT INTO persistence_consumers(host_id, pid, nonce, kind, mode, host_json_path, persistence_home, version)
         VALUES ($1::uuid, 3, 'smoke-p6-g4-waiter', 'cli', 'waiter_only', '/smoke-p6-g4/host3.json', '/smoke-p6-g4', '1.0.0')`,
        [waiter],
      );
      const after = await engine.readLiveConsumerSummary();
      expect(Number(after?.live)).toBe(Number(before?.live) + 1);
      expect(typeof after?.oldest_hours).toBe('number');
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_consumers WHERE nonce IN ('smoke-p6-g4-live', 'smoke-p6-g4-stale', 'smoke-p6-g4-waiter')`);
    }
    expect(await engine.readLiveConsumerSummary()).toEqual(before);
  },
// end smoke: readLiveConsumerSummary

// smoke: listStuckWorktreeRefreshes
  listStuckWorktreeRefreshes: async () => {
    // Lists refreshes still in a working state that were created more than the given minutes ago; a younger refresh or one already finished is not stuck.
    const principal = '00000000-0000-4000-8000-00000000c302';
    const src = 'smoke-p6-g4-stuck';
    // The refresh points at a worktree that does not exist, so write it with FK triggers off, then restore the setting.
    await engine.executeRaw(`SET session_replication_role = replica`);
    try {
      for (const [i, state, age] of [[1, 'draining', '2 hours'], [2, 'draining', '1 minute'], [3, 'completed', '2 hours']] as const) {
        await engine.executeRaw(
          `INSERT INTO persistence_worktree_refreshes(worktree_id, source_ids, principal_id, owner_epoch, topology_generation, state, old_head, target_head, upstream_ref, created_at)
           VALUES ($1::uuid, ARRAY[$2]::text[], $3::uuid, 1, 1, $4, 'aaa', 'bbb', 'origin/main', now() - $5::interval)`,
          [`00000000-0000-4000-8000-00000000c31${i}`, src, principal, state, age],
        );
      }
      const stuck = (await engine.listStuckWorktreeRefreshes(60)).filter((r: { source_ids: string[] }) => r.source_ids.includes(src));
      expect(stuck.length).toBe(1);
      expect(stuck[0].state).toBe('draining');
      expect(stuck[0].source_ids).toEqual([src]);
      const wide = (await engine.listStuckWorktreeRefreshes(0.01)).filter((r: { source_ids: string[] }) => r.source_ids.includes(src));
      expect(wide.length).toBe(2);
      expect((await engine.listStuckWorktreeRefreshes(10_000)).filter((r: { source_ids: string[] }) => r.source_ids.includes(src))).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_worktree_refreshes WHERE principal_id = $1::uuid`, [principal]);
      await engine.executeRaw(`SET session_replication_role = DEFAULT`);
    }
  },
// end smoke: listStuckWorktreeRefreshes

// smoke: listRecentWriterVersions
  listRecentWriterVersions: async () => {
    // Reports, for each committed request published inside the window, an admitter row and a consumer row keyed by principal; a request still queued contributes neither.
    const src = 'smoke-p6-g4-wv';
    await engine.executeRaw(`SET session_replication_role = replica`);
    try {
      for (const [id, state] of [['00000000-0000-4000-8000-00000000c401', 'committed'], ['00000000-0000-4000-8000-00000000c402', 'queued']]) {
        await engine.executeRaw(
          `INSERT INTO persistence_requests(principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation, state, completed_at, admitter_version, consumer_version)
           VALUES ('local_cli', $2, $1::uuid, 'put_page', $2, $1::uuid, $3, $4, '{}'::jsonb, 10, 7, $5, now(), '9.9.9-smoke', '9.9.8-smoke')`,
          [id, src, `smoke-p6-g4/${state}`, `d-${state}`, state],
        );
      }
      const rows = (await engine.listRecentWriterVersions(1)).filter((r: { principal: string }) => r.principal === `local_cli:${src}`);
      expect(rows.map((r: { role: string; version: string | null; requests: number }) => [r.role, r.version, r.requests]).sort()).toEqual([
        ['admitter', '9.9.9-smoke', 1],
        ['consumer', '9.9.8-smoke', 1],
      ]);
      // A window that closed before the request was published finds nothing of it.
      expect((await engine.listRecentWriterVersions(0)).filter((r: { principal: string }) => r.principal === `local_cli:${src}`)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_requests WHERE source_id = $1`, [src]);
      await engine.executeRaw(`SET session_replication_role = DEFAULT`);
    }
  },
// end smoke: listRecentWriterVersions

// smoke: listLocalEditAdoptions
  listLocalEditAdoptions: async () => {
    // Groups the last day's committed put_page requests that adopted a local edit by source, counting them and listing the distinct paths in order; a failed request or a request without the marker is left out.
    const src = 'smoke-p6-g4-lea';
    await engine.executeRaw(`SET session_replication_role = replica`);
    try {
      const rows: Array<[string, string, string]> = [
        ['00000000-0000-4000-8000-00000000c501', 'committed', '{"adopted_local_edit":{"path":"notes/b.md"}}'],
        ['00000000-0000-4000-8000-00000000c502', 'committed', '{"adopted_local_edit":{"path":"notes/a.md"}}'],
        ['00000000-0000-4000-8000-00000000c503', 'committed', '{"adopted_local_edit":{"path":"notes/a.md"}}'],
        ['00000000-0000-4000-8000-00000000c504', 'failed', '{"adopted_local_edit":{"path":"notes/z.md"}}'],
        ['00000000-0000-4000-8000-00000000c505', 'committed', '{"other":true}'],
      ];
      for (const [id, state, outcome] of rows) {
        await engine.executeRaw(
          `INSERT INTO persistence_requests(principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation, state, outcome, completed_at)
           VALUES ('local_cli', 'smoke-p6-g4-lea', $1::uuid, 'put_page', $2, $1::uuid, $3, $4, '{}'::jsonb, 10, 7, $5, $6::jsonb, now())`,
          [id, src, `smoke-p6-g4/${id.slice(-3)}`, `d-${id.slice(-3)}`, state, outcome],
        );
      }
      const mine = (await engine.listLocalEditAdoptions()).filter((r: { source_id: string }) => r.source_id === src);
      expect(mine).toEqual([{ source_id: src, adoptions: 3, paths: ['notes/a.md', 'notes/b.md'] }]);
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_requests WHERE source_id = $1`, [src]);
      await engine.executeRaw(`SET session_replication_role = DEFAULT`);
    }
  },
// end smoke: listLocalEditAdoptions

// smoke: listDerivationPurgeSweeps
  listDerivationPurgeSweeps: async () => {
    // Lists every derivation purge sweep with its request id, source, whether it is stalled and why; a sweep that has not stalled reports stalled=false and no reason.
    const src = 'smoke-p6-g4-dps';
    const ids = ['00000000-0000-4000-8000-00000000c601', '00000000-0000-4000-8000-00000000c602'];
    await engine.executeRaw(`SET session_replication_role = replica`);
    try {
      for (const [i, id] of ids.entries()) {
        await engine.executeRaw(
          `INSERT INTO persistence_requests(principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation)
           VALUES ('local_cli', 'smoke-p6-g4-dps', $1::uuid, 'put_page', $2, $1::uuid, $3, $4, '{}'::jsonb, 10, 7)`,
          [id, src, `smoke-p6-g4/dps${i}`, `d-dps${i}`],
        );
      }
      await engine.executeRaw(
        `INSERT INTO page_segment_derivation_purges(request_id, source_id, needles, patterns, stalled_at, stalled_reason)
         VALUES ((SELECT id FROM persistence_requests WHERE request_id = $1::uuid), $2, ARRAY['needle']::text[], ARRAY['pattern']::text[], now(), 'statement_timeout')`,
        [ids[0], src],
      );
      await engine.executeRaw(
        `INSERT INTO page_segment_derivation_purges(request_id, source_id, needles, patterns)
         VALUES ((SELECT id FROM persistence_requests WHERE request_id = $1::uuid), $2, ARRAY['needle']::text[], ARRAY['pattern']::text[])`,
        [ids[1], src],
      );
      const mine = (await engine.listDerivationPurgeSweeps()).filter((r: { source_id: string }) => r.source_id === src);
      expect(mine.length).toBe(2);
      const byRequest = new Map(mine.map((r: { request_id: string | null; stalled: boolean; reason: string | null; pending_reason: string | null }) => [r.request_id, r]));
      expect(byRequest.get(ids[0])).toMatchObject({ stalled: true, reason: 'statement_timeout', pending_reason: null });
      expect(byRequest.get(ids[1])).toMatchObject({ stalled: false, reason: null, pending_reason: null });
    } finally {
      await engine.executeRaw(`DELETE FROM page_segment_derivation_purges WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM persistence_requests WHERE source_id = $1`, [src]);
      await engine.executeRaw(`SET session_replication_role = DEFAULT`);
    }
  },
// end smoke: listDerivationPurgeSweeps

// smoke: listRetiredDeactivations
  listRetiredDeactivations: async () => {
    // Returns the recorded outcome of every committed writer_deactivate topology change; a failed deactivation or another operation is not a retired writer.
    const src = 'smoke-p6-g4-rdeact';
    const principal = '00000000-0000-4000-8000-00000000c701';
    await engine.executeRaw(`SET session_replication_role = replica`);
    try {
      const rows: Array<[string, string, string, string]> = [
        ['00000000-0000-4000-8000-00000000c711', 'writer_deactivate', 'committed', '{"brain_id":"smoke-p6-g4-brain","retired_mode_epoch":3}'],
        ['00000000-0000-4000-8000-00000000c712', 'writer_deactivate', 'failed', '{"brain_id":"smoke-p6-g4-failed"}'],
        ['00000000-0000-4000-8000-00000000c713', 'writer_activate', 'committed', '{"brain_id":"smoke-p6-g4-activate"}'],
      ];
      for (const [id, operation, state, outcome] of rows) {
        await engine.executeRaw(
          `INSERT INTO persistence_topology_changes(principal_id, request_id, digest, operation, source_id, state, outcome)
           VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7::jsonb)`,
          [principal, id, `d-${id.slice(-3)}`, operation, src, state, outcome],
        );
      }
      const ours = (await engine.listRetiredDeactivations()).filter((r: { outcome: { brain_id?: string } }) => r.outcome.brain_id?.startsWith('smoke-p6-g4-'));
      expect(ours).toEqual([{ outcome: { brain_id: 'smoke-p6-g4-brain', retired_mode_epoch: 3 } }]);
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_topology_changes WHERE source_id = $1`, [src]);
      await engine.executeRaw(`SET session_replication_role = DEFAULT`);
    }
  },
// end smoke: listRetiredDeactivations

// smoke: listManagedRoots
  listManagedRoots: async () => {
    // Lists the checkout root of every live source with a local path, paired with its id; an archived source or one without a local path is not a managed root.
    const live = 'smoke-p6-g4-root-live';
    const archived = 'smoke-p6-g4-root-arch';
    const bare = 'smoke-p6-g4-root-bare';
    try {
      await engine.executeRaw(`INSERT INTO sources(id, name, local_path) VALUES ($1, $1, '/smoke-p6-g4/live')`, [live]);
      await engine.executeRaw(`INSERT INTO sources(id, name, local_path, archived) VALUES ($1, $1, '/smoke-p6-g4/archived', true)`, [archived]);
      await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [bare]);
      const roots = await engine.listManagedRoots(null);
      const mine = roots.filter((r: { root: string; source_id: string | null }) => r.root.startsWith('/smoke-p6-g4/') || (r.source_id ?? '').startsWith('smoke-p6-g4-root-'));
      expect(mine).toEqual([{ root: '/smoke-p6-g4/live', source_id: live }]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2, $3)`, [live, archived, bare]);
    }
  },
// end smoke: listManagedRoots

// smoke: readPersistenceBrainIdText
  readPersistenceBrainIdText: async () => {
    // Answers the persistence brain id as uuid text, the same value the singleton row holds, and stays the same across reads.
    const first = await engine.readPersistenceBrainIdText();
    expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    const [row] = await engine.executeRaw<{ brain_id: string }>(`SELECT brain_id::text AS brain_id FROM persistence_brain WHERE singleton = 1`);
    expect(first).toBe(row.brain_id);
    expect(await engine.readPersistenceBrainIdText()).toBe(first);
  },
// end smoke: readPersistenceBrainIdText

// smoke: readCatalogSchemaVersion
  readCatalogSchemaVersion: async () => {
    // Answers the schema version recorded in config as a number, the same value the config row holds, and it is the latest migration, never null on an initialised brain.
    const version = await engine.readCatalogSchemaVersion();
    expect(typeof version).toBe('number');
    const [row] = await engine.executeRaw<{ value: string }>(`SELECT value FROM config WHERE key = 'version'`);
    expect(version).toBe(Number(row.value));
    expect(version as number).toBeGreaterThan(300);
  },
// end smoke: readCatalogSchemaVersion

// smoke: listCatalogRelations
  listCatalogRelations: async () => {
    // Lists every table and view of the schema, sorted by name, classing views as view and the rest as table; a table or view created for the check shows up and disappears when dropped.
    const table = 'smoke_p6_g4_cat_rel';
    const view = 'smoke_p6_g4_cat_view';
    const names = (c: { store: string; relations?: Array<{ relation: string; kind: string }> }) => (c.relations ?? []).map(r => r.relation);
    const before = await engine.listCatalogRelations();
    expect(before.store).toBe('sql');
    expect(names(before)).toContain('pages');
    expect(names(before)).not.toContain(table);
    try {
      await engine.executeRaw(`CREATE TABLE ${table}(id integer PRIMARY KEY)`);
      await engine.executeRaw(`CREATE VIEW ${view} AS SELECT id FROM ${table}`);
      const after = await engine.listCatalogRelations();
      if (after.store !== 'sql') throw new Error('expected the sql store');
      expect(after.relations.find(r => r.relation === table)).toEqual({ relation: table, kind: 'table' });
      expect(after.relations.find(r => r.relation === view)).toEqual({ relation: view, kind: 'view' });
      expect(after.relations.find(r => r.relation === 'pages')?.kind).toBe('table');
      const sorted = [...names(after)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      expect(names(after)).toEqual(sorted);
      expect(after.relations.length).toBe(names(before).length + 2);
    } finally {
      await engine.executeRaw(`DROP VIEW IF EXISTS ${view}`);
      await engine.executeRaw(`DROP TABLE IF EXISTS ${table}`);
    }
    expect(names(await engine.listCatalogRelations())).toEqual(names(before));
  },
// end smoke: listCatalogRelations

// smoke: listCatalogForeignKeys
  listCatalogForeignKeys: async () => {
    // Lists each foreign key with its child and parent table and ordered column names, including a composite key's columns in declaration order; a key created for the check shows up and disappears when its tables are dropped.
    const parent = 'smoke_p6_g4_fk_parent';
    const child = 'smoke_p6_g4_fk_child';
    const before = await engine.listCatalogForeignKeys();
    expect(before.find(k => k.name === 'content_chunks_page_id_fkey')).toEqual({
      name: 'content_chunks_page_id_fkey', child: 'content_chunks', parent: 'pages', childColumns: ['page_id'], parentColumns: ['id'],
    });
    try {
      await engine.executeRaw(`CREATE TABLE ${parent}(a integer, b integer, PRIMARY KEY (a, b))`);
      await engine.executeRaw(`CREATE TABLE ${child}(x integer, y integer, CONSTRAINT smoke_p6_g4_fk FOREIGN KEY (y, x) REFERENCES ${parent}(b, a))`);
      const after = await engine.listCatalogForeignKeys();
      expect(after.find(k => k.name === 'smoke_p6_g4_fk')).toEqual({ name: 'smoke_p6_g4_fk', child, parent, childColumns: ['y', 'x'], parentColumns: ['b', 'a'] });
      expect(after.length).toBe(before.length + 1);
    } finally {
      await engine.executeRaw(`DROP TABLE IF EXISTS ${child}`);
      await engine.executeRaw(`DROP TABLE IF EXISTS ${parent}`);
    }
    expect((await engine.listCatalogForeignKeys()).length).toBe(before.length);
  },
// end smoke: listCatalogForeignKeys

// smoke: readSharedSkillCatalogIdentity
  readSharedSkillCatalogIdentity: async () => {
    // Joins the persistence brain id with the shared-skill token secret and serving epoch: the brain id is the persistence brain's, and a repeat read answers the same identity.
    const identity = await engine.readSharedSkillCatalogIdentity();
    expect(identity).toBeDefined();
    const brainId = await engine.readPersistenceBrainId();
    expect(brainId).toBeTruthy();
    expect(identity?.brain_id).toBe(brainId ?? undefined);
    expect(typeof identity?.token_secret).toBe('string');
    expect((identity?.token_secret ?? '').length).toBeGreaterThan(0);
    expect(identity?.serving_epoch).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(await engine.readSharedSkillCatalogIdentity()).toEqual(identity);
  },
// end smoke: readSharedSkillCatalogIdentity

// smoke: readSharedSkillPolicyRow
  readSharedSkillPolicyRow: async () => {
    // Reads a source incarnation's shared-skill policy with its epoch (shared or locked read alike), and answers undefined for a source with none or for a different incarnation.
    const src = 'smoke-p6-g4-spr';
    const epoch = '00000000-0000-4000-8000-00000000d101';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const [{ incarnation }] = await engine.executeRaw<{ incarnation: string }>(`SELECT incarnation::text AS incarnation FROM sources WHERE id = $1`, [src]);
      expect(await engine.readSharedSkillPolicyRow(src, incarnation, false)).toBeUndefined();
      await engine.executeRaw(`INSERT INTO shared_skill_policies(source_id, source_incarnation, epoch, policy) VALUES ($1, $2::uuid, $3::uuid, '{"share":"all"}'::jsonb)`, [src, incarnation, epoch]);
      expect(await engine.readSharedSkillPolicyRow(src, incarnation, false)).toEqual({ epoch, policy: { share: 'all' } });
      expect(await engine.readSharedSkillPolicyRow(src, incarnation, true)).toEqual({ epoch, policy: { share: 'all' } });
      expect(await engine.readSharedSkillPolicyRow(src, '00000000-0000-4000-8000-00000000d1ff', false)).toBeUndefined();
      expect(await engine.readSharedSkillPolicyRow('smoke-p6-g4-spr-other', incarnation, false)).toBeUndefined();
    } finally {
      await engine.executeRaw(`DELETE FROM shared_skill_policies WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: readSharedSkillPolicyRow

// smoke: writeSharedSkillPolicy
  writeSharedSkillPolicy: async () => {
    // Stores a source's shared-skill policy and epoch and appends one audit row naming the principal and the previous epoch; writing again replaces the policy in place and adds a second audit row.
    const src = 'smoke-p6-g4-wsp';
    const e1 = '00000000-0000-4000-8000-00000000d201';
    const e2 = '00000000-0000-4000-8000-00000000d202';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const [{ incarnation }] = await engine.executeRaw<{ incarnation: string }>(`SELECT incarnation::text AS incarnation FROM sources WHERE id = $1`, [src]);
      await engine.writeSharedSkillPolicy({ sourceId: src, incarnation, epoch: e1, policy: { mode: 'first' }, principalKind: 'local_cli', principalId: 'smoke-p6-g4-p', previousEpoch: e1 });
      expect(await engine.readSharedSkillPolicyRow(src, incarnation, false)).toEqual({ epoch: e1, policy: { mode: 'first' } });
      await engine.writeSharedSkillPolicy({ sourceId: src, incarnation, epoch: e2, policy: { mode: 'second' }, principalKind: 'local_cli', principalId: 'smoke-p6-g4-p', previousEpoch: e1 });
      expect(await engine.readSharedSkillPolicyRow(src, incarnation, false)).toEqual({ epoch: e2, policy: { mode: 'second' } });
      const policies = await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM shared_skill_policies WHERE source_id = $1`, [src]);
      expect(policies[0].n).toBe(1);
      const audit = await engine.executeRaw<{ previous_epoch: string; epoch: string; principal_id: string; policy: unknown }>(
        `SELECT previous_epoch::text AS previous_epoch, epoch::text AS epoch, principal_id, policy FROM shared_skill_policy_audit WHERE source_id = $1 ORDER BY epoch::text`,
        [src],
      );
      expect(audit).toEqual([
        { previous_epoch: e1, epoch: e1, principal_id: 'smoke-p6-g4-p', policy: { mode: 'first' } },
        { previous_epoch: e1, epoch: e2, principal_id: 'smoke-p6-g4-p', policy: { mode: 'second' } },
      ]);
    } finally {
      await engine.executeRaw(`DELETE FROM shared_skill_policy_audit WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM shared_skill_policies WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: writeSharedSkillPolicy

// smoke: readSharedSkillPackRow
  readSharedSkillPackRow: async () => {
    // Reads a source incarnation's skill pack (id, revision as text, manifest, manifest hash); a different incarnation or source has none.
    const src = 'smoke-p6-g4-spk';
    const revision = '00000000-0000-4000-8000-00000000d301';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const [{ incarnation }] = await engine.executeRaw<{ incarnation: string }>(`SELECT incarnation::text AS incarnation FROM sources WHERE id = $1`, [src]);
      expect(await engine.readSharedSkillPackRow(src, incarnation)).toBeUndefined();
      // The pack tables take writes only from a protocol-2 writer; write the row with the publication triggers off, then restore the setting.
      await engine.executeRaw(`SET session_replication_role = replica`);
      try {
        await engine.executeRaw(
          `INSERT INTO shared_skill_packs(source_id, source_incarnation, pack_id, revision, manifest, manifest_hash) VALUES ($1, $2::uuid, 'smoke-pack', $3::uuid, '{"skills":["a"]}'::jsonb, 'smoke-hash')`,
          [src, incarnation, revision],
        );
      } finally {
        await engine.executeRaw(`SET session_replication_role = DEFAULT`);
      }
      expect(await engine.readSharedSkillPackRow(src, incarnation)).toEqual({ pack_id: 'smoke-pack', revision, manifest: { skills: ['a'] }, manifest_hash: 'smoke-hash' });
      expect(await engine.readSharedSkillPackRow(src, '00000000-0000-4000-8000-00000000d3ff')).toBeUndefined();
      expect(await engine.readSharedSkillPackRow('smoke-p6-g4-spk-other', incarnation)).toBeUndefined();
    } finally {
      await engine.executeRaw(`SET session_replication_role = replica`);
      try {
        await engine.executeRaw(`DELETE FROM shared_skill_packs WHERE source_id = $1`, [src]);
      } finally {
        await engine.executeRaw(`SET session_replication_role = DEFAULT`);
      }
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: readSharedSkillPackRow

// smoke: writeSharedSkillRevision
  writeSharedSkillRevision: async () => {
    // Appends a skill revision and moves the skill's head to it; on a brain that has not graduated to writer protocol 2 the publication guard refuses the write with writer_upgrade_required and stores nothing.
    const src = 'smoke-p6-g4-wsr';
    const epoch = '00000000-0000-4000-8000-00000000d401';
    const rev1 = '00000000-0000-4000-8000-00000000d411';
    const rev2 = '00000000-0000-4000-8000-00000000d412';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const [{ incarnation }] = await engine.executeRaw<{ incarnation: string }>(`SELECT incarnation::text AS incarnation FROM sources WHERE id = $1`, [src]);
      const write = (revision: string, requestId: string, metadata: Record<string, unknown>, files: unknown[]) =>
        engine.writeSharedSkillRevision({ sourceId: src, incarnation, packId: 'smoke-pack', name: 'smoke-skill', revision, metadata, files, deleted: false, policyEpoch: epoch, requestId });
      await expect(write(rev1, '00000000-0000-4000-8000-00000000d421', { v: 1 }, [])).rejects.toThrow('writer_upgrade_required');
      const refused = await engine.executeRaw<{ n: number }>(`SELECT (SELECT count(*) FROM shared_skill_revisions WHERE source_id = $1)::int + (SELECT count(*) FROM shared_skill_heads WHERE source_id = $1)::int AS n`, [src]);
      expect(refused[0].n).toBe(0);
      // With the publication triggers off the write itself runs: the revision is appended and the head follows the newest one.
      await engine.executeRaw(`SET session_replication_role = replica`);
      try {
        await write(rev1, '00000000-0000-4000-8000-00000000d421', { v: 1 }, [{ path: 'SKILL.md' }]);
        await write(rev2, '00000000-0000-4000-8000-00000000d422', { v: 2 }, []);
        const revisions = await engine.executeRaw<{ revision: string; request_id: string; files: unknown }>(
          `SELECT revision::text AS revision, request_id::text AS request_id, files FROM shared_skill_revisions WHERE source_id = $1 ORDER BY revision`, [src]);
        expect(revisions).toEqual([
          { revision: rev1, request_id: '00000000-0000-4000-8000-00000000d421', files: [{ path: 'SKILL.md' }] },
          { revision: rev2, request_id: '00000000-0000-4000-8000-00000000d422', files: [] },
        ]);
        const heads = await engine.executeRaw<{ revision: string; metadata: unknown; deleted: boolean; policy_epoch: string }>(
          `SELECT revision::text AS revision, metadata, deleted, policy_epoch FROM shared_skill_heads WHERE source_id = $1`, [src]);
        expect(heads).toEqual([{ revision: rev2, metadata: { v: 2 }, deleted: false, policy_epoch: epoch }]);
      } finally {
        await engine.executeRaw(`DELETE FROM shared_skill_heads WHERE source_id = $1`, [src]);
        await engine.executeRaw(`DELETE FROM shared_skill_revisions WHERE source_id = $1`, [src]);
        await engine.executeRaw(`SET session_replication_role = DEFAULT`);
      }
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: writeSharedSkillRevision

// smoke: isCalibrationProfileUnchanged
  isCalibrationProfileUnchanged: async () => {
    // True only when the newest stored profile for the source and holder matches the scorecard and model exactly (null scores match null scores); no profile, another holder, a changed number or another model is false.
    const src = 'smoke-p6-g4-cal';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const spec = { sourceId: src, holder: 'smoke-holder', totalResolved: 10, brier: 0.25, accuracy: 0.75, partialRate: null, modelId: 'smoke-model' };
      expect(await engine.isCalibrationProfileUnchanged(spec)).toBe(false);
      const row = { sourceId: src, holder: 'smoke-holder', totalResolved: 10, brier: 0.25, accuracy: 0.75, partialRate: null, gradeCompletion: 1, domainScorecards: {}, patternStatements: [], voiceGatePassed: true, voiceGateAttempts: 1, activeBiasTags: [], modelId: 'smoke-model' };
      await engine.insertCalibrationProfile({ ...row, generatedAt: new Date(Date.now() - 60_000) });
      expect(await engine.isCalibrationProfileUnchanged(spec)).toBe(true);
      expect(await engine.isCalibrationProfileUnchanged({ ...spec, holder: 'smoke-other-holder' })).toBe(false);
      expect(await engine.isCalibrationProfileUnchanged({ ...spec, totalResolved: 11 })).toBe(false);
      expect(await engine.isCalibrationProfileUnchanged({ ...spec, brier: 0.5 })).toBe(false);
      expect(await engine.isCalibrationProfileUnchanged({ ...spec, partialRate: 0.1 })).toBe(false);
      expect(await engine.isCalibrationProfileUnchanged({ ...spec, modelId: 'another-model' })).toBe(false);
      // Only the newest profile counts: a later one with a different score makes the older match stale.
      await engine.insertCalibrationProfile({ ...row, totalResolved: 12, generatedAt: new Date() });
      expect(await engine.isCalibrationProfileUnchanged(spec)).toBe(false);
      expect(await engine.isCalibrationProfileUnchanged({ ...spec, totalResolved: 12 })).toBe(true);
    } finally {
      await engine.executeRaw(`DELETE FROM calibration_profiles WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: isCalibrationProfileUnchanged

// smoke: readVoiceGateHealth
  readVoiceGateHealth: async () => {
    // Counts the last week's calibration profiles and how many failed the voice gate, narrowed to the listed sources (an empty list matches nothing); a profile older than seven days is ignored.
    const src = 'smoke-p6-g4-vgh';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      expect(await engine.readVoiceGateHealth({ sourceIds: [src] })).toEqual({ total: 0, failures: 0 });
      const row = { sourceId: src, holder: 'smoke-holder', totalResolved: 3, brier: null, accuracy: null, partialRate: null, gradeCompletion: 1, domainScorecards: {}, patternStatements: [], voiceGateAttempts: 1, activeBiasTags: [], modelId: 'smoke-model' };
      const day = 24 * 3600 * 1000;
      await engine.insertCalibrationProfile({ ...row, voiceGatePassed: true, generatedAt: new Date(Date.now() - 1000) });
      await engine.insertCalibrationProfile({ ...row, voiceGatePassed: false, generatedAt: new Date(Date.now() - 2000) });
      await engine.insertCalibrationProfile({ ...row, voiceGatePassed: false, generatedAt: new Date(Date.now() - 3000) });
      await engine.insertCalibrationProfile({ ...row, voiceGatePassed: false, generatedAt: new Date(Date.now() - 10 * day) });
      expect(await engine.readVoiceGateHealth({ sourceIds: [src] })).toEqual({ total: 3, failures: 2 });
      expect(await engine.readVoiceGateHealth({ sourceIds: [] })).toEqual({ total: 0, failures: 0 });
      expect(await engine.readVoiceGateHealth({ sourceIds: ['smoke-p6-g4-vgh-other'] })).toEqual({ total: 0, failures: 0 });
      const everywhere = await engine.readVoiceGateHealth({});
      expect(everywhere.total).toBeGreaterThanOrEqual(3);
      expect(everywhere.failures).toBeGreaterThanOrEqual(2);
    } finally {
      await engine.executeRaw(`DELETE FROM calibration_profiles WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: readVoiceGateHealth

// smoke: setSourceContextualMode
  setSourceContextualMode: async () => {
    // Sets a source's contextual-retrieval mode (read back through getSource) and answers true, clears it with null, and answers false for an unknown source without writing anything.
    const src = 'smoke-p6-g4-scm';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      expect((await engine.getSource(src))?.contextual_retrieval_mode ?? null).toBeNull();
      expect(await engine.setSourceContextualMode(src, 'per_chunk_synopsis')).toBe(true);
      expect((await engine.getSource(src))?.contextual_retrieval_mode).toBe('per_chunk_synopsis');
      expect(await engine.setSourceContextualMode(src, null)).toBe(true);
      expect((await engine.getSource(src))?.contextual_retrieval_mode ?? null).toBeNull();
      expect(await engine.setSourceContextualMode('smoke-p6-g4-scm-unknown', 'per_chunk_synopsis')).toBe(false);
      expect(await engine.getSource('smoke-p6-g4-scm-unknown')).toBeNull();
      // The write is scoped to the one source: the default source keeps its own mode.
      const def = await engine.getSource('default');
      expect(def?.contextual_retrieval_mode ?? null).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: setSourceContextualMode

// smoke: readPrivacyOrigin
  readPrivacyOrigin: async () => {
    // Answers {id, deleted} for a page that is private (explicit visibility) and null for a public page or a missing slug; soft-deleting the private page flips deleted.
    const src = 'smoke-p6-g4-rpo';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const priv = await engine.putPage('smoke-p6-g4/priv', { type: 'note', title: 'Private', compiled_truth: 'private body', frontmatter: { visibility: 'private' } }, { sourceId: src });
      await engine.putPage('smoke-p6-g4/pub', { type: 'note', title: 'Public', compiled_truth: 'public body' }, { sourceId: src });
      expect(await engine.readPrivacyOrigin(src, 'smoke-p6-g4/priv')).toEqual({ id: priv.id, deleted: false });
      expect(await engine.readPrivacyOrigin(src, 'smoke-p6-g4/pub')).toBeNull();
      expect(await engine.readPrivacyOrigin(src, 'smoke-p6-g4/missing')).toBeNull();
      expect(await engine.readPrivacyOrigin('default', 'smoke-p6-g4/priv')).toBeNull();
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE id = $1`, [priv.id]);
      expect(await engine.readPrivacyOrigin(src, 'smoke-p6-g4/priv')).toEqual({ id: priv.id, deleted: true });
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: readPrivacyOrigin

// smoke: readPageLabelRow
  readPageLabelRow: async () => {
    // Reads a page's id and frontmatter by source and slug, soft-deleted pages included; a missing slug or another source's slug is null.
    const src = 'smoke-p6-g4-rplr';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const page = await engine.putPage('smoke-p6-g4/label', { type: 'note', title: 'Label', compiled_truth: 'label body', frontmatter: { visibility: 'private', tier: 'x' } }, { sourceId: src });
      expect(await engine.readPageLabelRow(src, 'smoke-p6-g4/label')).toEqual({ id: page.id, frontmatter: { visibility: 'private', tier: 'x' } });
      expect(await engine.readPageLabelRow(src, 'smoke-p6-g4/missing')).toBeNull();
      expect(await engine.readPageLabelRow('default', 'smoke-p6-g4/label')).toBeNull();
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE id = $1`, [page.id]);
      expect((await engine.readPageLabelRow(src, 'smoke-p6-g4/label'))?.id).toBe(page.id);
      // The seeded page reads back with its own id.
      expect((await engine.readPageLabelRow('default', 'wiki/vc/fund-a'))?.id).toBe(fundAPageId);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: readPageLabelRow

// smoke: writePageLabelGuard
  writePageLabelGuard: async () => {
    // Sets a page's owner label tier, replaces it on a second write, and clears it with null; a value outside the trust tiers is refused by the table.
    const src = 'smoke-p6-g4-wplg';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const page = await engine.putPage('smoke-p6-g4/guard', { type: 'note', title: 'Guard', compiled_truth: 'guard body' }, { sourceId: src });
      const tier = async () => (await engine.executeRaw<{ tier: string }>(`SELECT tier FROM page_label_guards WHERE page_id = $1`, [page.id]))[0]?.tier ?? null;
      await engine.writePageLabelGuard(page.id, 'operator_curated');
      expect(await tier()).toBe('operator_curated');
      await engine.writePageLabelGuard(page.id, 'tool_observed');
      expect(await tier()).toBe('tool_observed');
      const rows = await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM page_label_guards WHERE page_id = $1`, [page.id]);
      expect(rows[0].n).toBe(1);
      await expect(engine.writePageLabelGuard(page.id, 'not_a_tier' as 'unknown')).rejects.toThrow('page_label_guards_tier_check');
      expect(await tier()).toBe('tool_observed');
      await engine.writePageLabelGuard(page.id, null);
      expect(await tier()).toBeNull();
      // Clearing a guard that is not there is a no-op.
      await engine.writePageLabelGuard(page.id, null);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: writePageLabelGuard

// smoke: readLabelGuardTiers
  readLabelGuardTiers: async () => {
    // Reads the owner-set tier of a page's guard and the prior tiers of its unresolved lower_page proposals; a page with neither reads {owner_set: null, priors: []}, and an accepted proposal no longer counts.
    const src = 'smoke-p6-g4-rlgt';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const page = await engine.putPage('smoke-p6-g4/tiers', { type: 'note', title: 'Tiers', compiled_truth: 'tiers body' }, { sourceId: src });
      expect(await engine.readLabelGuardTiers(page.id)).toEqual({ owner_set: null, priors: [] });
      await engine.writePageLabelGuard(page.id, 'operator_curated');
      const proposal = await engine.insertTrustProposal({ action: 'lower_page', sourceId: src, target: { table: 'pages', id: page.id }, before: { prior_tier: 'user_confirmed' }, after: {}, proposer: 'smoke-p6-g4' });
      expect(await engine.readLabelGuardTiers(page.id)).toEqual({ owner_set: 'operator_curated', priors: ['user_confirmed'] });
      // A proposal resolved as accepted is behind the guard: its prior tier is no longer pending.
      await engine.executeRaw(`UPDATE trust_proposals SET status = 'accepted', decided_at = now() WHERE id = $1`, [proposal.id]);
      expect(await engine.readLabelGuardTiers(page.id)).toEqual({ owner_set: 'operator_curated', priors: [] });
      // Another page is untouched.
      expect(await engine.readLabelGuardTiers(fundAPageId)).toEqual({ owner_set: null, priors: [] });
    } finally {
      await engine.executeRaw(`DELETE FROM trust_proposals WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: readLabelGuardTiers

// smoke: pendingTrustProposalsFor
  pendingTrustProposalsFor: async () => {
    // Lists the pending trust proposals that name a row as target or as related row, oldest first; a decided proposal or another row is not returned.
    const src = 'smoke-p6-g4-ptp';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const page = await engine.putPage('smoke-p6-g4/ptp', { type: 'note', title: 'Ptp', compiled_truth: 'ptp body' }, { sourceId: src });
      expect(await engine.pendingTrustProposalsFor('pages', page.id)).toEqual([]);
      const asTarget = await engine.insertTrustProposal({ action: 'lower_page', sourceId: src, target: { table: 'pages', id: page.id }, before: { prior_tier: 'agent_written' }, after: {}, proposer: 'smoke-p6-g4' });
      const asRelated = await engine.insertTrustProposal({ action: 'lower_page', sourceId: src, target: { table: 'pages', id: page.id + 100000 }, related: { table: 'pages', id: page.id }, before: {}, after: {}, proposer: 'smoke-p6-g4' });
      const decided = await engine.insertTrustProposal({ action: 'confirm', sourceId: src, target: { table: 'pages', id: page.id }, before: {}, after: {}, proposer: 'smoke-p6-g4-other' });
      expect(decided.id).not.toBe(asTarget.id);
      await engine.executeRaw(`UPDATE trust_proposals SET status = 'accepted', decided_at = now() WHERE id = $1`, [decided.id]);
      const pending = await engine.pendingTrustProposalsFor('pages', page.id);
      expect(pending.map((p: { id: number }) => p.id)).toEqual([asTarget.id, asRelated.id]);
      expect(pending[0]).toMatchObject({ action: 'lower_page', source_id: src, target_table: 'pages', target_id: page.id, related_table: null, status: 'pending', proposer: 'smoke-p6-g4', before_state: { prior_tier: 'agent_written' } });
      expect(pending[1]).toMatchObject({ target_id: page.id + 100000, related_table: 'pages', related_id: page.id });
      expect(await engine.pendingTrustProposalsFor('pages', fundAPageId)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM trust_proposals WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: pendingTrustProposalsFor

// smoke: listOriginDependents
  listOriginDependents: async () => {
    // Lists the live pages that a removal of the given origin pages would open to readers (an atom or note derived from a private origin), with the origin's id as cleared_id; an empty origin list, a public origin, or an unrelated page reads nothing.
    const src = 'smoke-p6-g4-lod';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      expect(await engine.listOriginDependents([])).toEqual([]);
      const origin = await engine.putPage('smoke-p6-g4/origin', { type: 'note', title: 'Origin', compiled_truth: 'origin body', frontmatter: { visibility: 'private' } }, { sourceId: src });
      const publicOrigin = await engine.putPage('smoke-p6-g4/public-origin', { type: 'note', title: 'Public origin', compiled_truth: 'public body' }, { sourceId: src });
      const atom = await engine.putPage('smoke-p6-g4/atom', { type: 'atom', title: 'Atom', compiled_truth: 'atom body', frontmatter: { source_slug: 'smoke-p6-g4/origin', visibility: 'world' } }, { sourceId: src });
      const note = await engine.putPage('smoke-p6-g4/derived', { type: 'note', title: 'Derived', compiled_truth: 'derived body', frontmatter: { derived_from: ['smoke-p6-g4/origin'], visibility: 'world' } }, { sourceId: src });
      await engine.putPage('smoke-p6-g4/unrelated', { type: 'note', title: 'Unrelated', compiled_truth: 'unrelated body', frontmatter: { visibility: 'world' } }, { sourceId: src });
      const deps = await engine.listOriginDependents([{ id: origin.id, source_id: src, slug: 'smoke-p6-g4/origin' }]);
      expect(deps).toEqual([
        { id: atom.id, cleared_id: origin.id, source_id: src, slug: 'smoke-p6-g4/atom', deleted: false },
        { id: note.id, cleared_id: origin.id, source_id: src, slug: 'smoke-p6-g4/derived', deleted: false },
      ]);
      expect(await engine.listOriginDependents([{ id: publicOrigin.id, source_id: src, slug: 'smoke-p6-g4/public-origin' }])).toEqual([]);
      // The same slug in another source names no dependents of this one.
      expect(await engine.listOriginDependents([{ id: fundAPageId, source_id: 'default', slug: 'wiki/vc/fund-a' }])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listOriginDependents

// smoke: listCheckoutFiles
  listCheckoutFiles: async () => {
    // Lists, per page id, the stored source path with its source's local checkout path, ordered by page id; a page with no source path, an unknown id and an empty list read nothing.
    const withRoot = 'smoke-p6-g4-lcf-a';
    const bare = 'smoke-p6-g4-lcf-b';
    await engine.executeRaw(`INSERT INTO sources(id, name, local_path) VALUES ($1, $1, '/smoke-p6-g4/checkout')`, [withRoot]);
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [bare]);
    try {
      expect(await engine.listCheckoutFiles([])).toEqual([]);
      const a = await engine.putPage('smoke-p6-g4/a', { type: 'note', title: 'A', compiled_truth: 'a body' }, { sourceId: withRoot });
      const b = await engine.putPage('smoke-p6-g4/b', { type: 'note', title: 'B', compiled_truth: 'b body' }, { sourceId: bare });
      const noPath = await engine.putPage('smoke-p6-g4/c', { type: 'note', title: 'C', compiled_truth: 'c body' }, { sourceId: withRoot });
      await engine.executeRaw(`UPDATE pages SET source_path = 'notes/a.md' WHERE id = $1`, [a.id]);
      await engine.executeRaw(`UPDATE pages SET source_path = 'notes/b.md' WHERE id = $1`, [b.id]);
      expect(await engine.listCheckoutFiles([b.id, a.id, noPath.id, 987654324])).toEqual([
        { id: a.id, source_id: withRoot, source_path: 'notes/a.md', local_path: '/smoke-p6-g4/checkout' },
        { id: b.id, source_id: bare, source_path: 'notes/b.md', local_path: null },
      ]);
      expect(await engine.listCheckoutFiles([fundAPageId])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [withRoot, bare]);
    }
  },
// end smoke: listCheckoutFiles

// smoke: listFenceRowTrust
  listFenceRowTrust: async () => {
    // For each fence row key answers the stored tier of the live fact at that row (an expired fact is skipped), ordered by slug and row; a key with no live fact has no row and an empty key list reads nothing.
    const src = 'smoke-p6-g4-lfrt';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      expect(await engine.listFenceRowTrust([])).toEqual([]);
      await engine.putPage('smoke-p6-g4/fence', { type: 'note', title: 'Fence', compiled_truth: 'fence body' }, { sourceId: src });
      const slug = 'smoke-p6-g4/fence';
      const first = await engine.insertFacts([{ fact: 'first claim', row_num: 3, source_markdown_slug: slug, source: 'smoke' }, { fact: 'other row claim', row_num: 4, source_markdown_slug: slug, source: 'smoke' }], { source_id: src });
      expect(first.inserted).toBe(2);
      // A tier raise is refused by the trust trigger on the write path, so stamp the tiers with triggers off, then restore the setting.
      const stamp = async (id: number, tier: string) => {
        await engine.executeRaw(`SET session_replication_role = replica`);
        try {
          await engine.executeRaw(`UPDATE facts SET trust_tier = $2 WHERE id = $1`, [id, tier]);
        } finally {
          await engine.executeRaw(`SET session_replication_role = DEFAULT`);
        }
      };
      await stamp(first.ids[0], 'agent_written');
      await stamp(first.ids[1], 'tool_observed');
      const keys = [{ source_id: src, slug, row_num: 4 }, { source_id: src, slug, row_num: 3 }, { source_id: src, slug, row_num: 9 }];
      expect(await engine.listFenceRowTrust(keys)).toEqual([
        { source_id: src, slug, row_num: 3, trust_tier: 'agent_written', flagged: false, contested: null },
        { source_id: src, slug, row_num: 4, trust_tier: 'tool_observed', flagged: false, contested: null },
      ]);
      // An expired fact is skipped: with the row-3 fact retired, the key has no live fact and no row.
      await engine.executeRaw(`UPDATE facts SET expired_at = now() WHERE id = $1`, [first.ids[0]]);
      expect(await engine.listFenceRowTrust([{ source_id: src, slug, row_num: 3 }])).toEqual([]);
      expect(await engine.listFenceRowTrust(keys)).toEqual([
        { source_id: src, slug, row_num: 4, trust_tier: 'tool_observed', flagged: false, contested: null },
      ]);
      // The same slug and row in another source is a different key.
      expect(await engine.listFenceRowTrust([{ source_id: 'default', slug, row_num: 3 }])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM facts WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listFenceRowTrust

// smoke: readOriginIndexState
  readOriginIndexState: async () => {
    // Reports whether the live-origin unique index exists ('present') or has gone ('missing'); the index is dropped for the check and recreated from its stored definition afterwards.
    const [row] = await engine.executeRaw<{ indexdef: string }>(`SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'pages_live_origin_key'`);
    expect(await engine.readOriginIndexState()).toBe('present');
    expect(row.indexdef).toContain('CREATE UNIQUE INDEX pages_live_origin_key');
    try {
      await engine.executeRaw(`DROP INDEX pages_live_origin_key`);
      expect(await engine.readOriginIndexState()).toBe('missing');
    } finally {
      await engine.executeRaw(`CREATE UNIQUE INDEX IF NOT EXISTS pages_live_origin_key ON pages USING btree (source_id, source_path) WHERE ((deleted_at IS NULL) AND (source_path IS NOT NULL))`);
    }
    expect(await engine.readOriginIndexState()).toBe('present');
    const [after] = await engine.executeRaw<{ indexdef: string }>(`SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'pages_live_origin_key'`);
    expect(after.indexdef).toBe(row.indexdef);
  },
// end smoke: readOriginIndexState

// smoke: listOriginTwinCounts
  listOriginTwinCounts: async () => {
    // Counts, per source, the groups of live pages that share one stored origin path and the extra twins in them; the unique origin index normally forbids twins, so it is dropped for the check and recreated afterwards.
    const src = 'smoke-p6-g4-lotc';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    const [def] = await engine.executeRaw<{ indexdef: string }>(`SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'pages_live_origin_key'`);
    try {
      expect(await engine.listOriginTwinCounts(100)).toEqual([]);
      await engine.executeRaw(`DROP INDEX pages_live_origin_key`);
      const ids: number[] = [];
      for (const slug of ['smoke-p6-g4/t1', 'smoke-p6-g4/t2', 'smoke-p6-g4/t3', 'smoke-p6-g4/solo']) {
        ids.push((await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `body ${slug}` }, { sourceId: src })).id);
      }
      await engine.executeRaw(`UPDATE pages SET source_path = 'dup/one.md' WHERE id = ANY($1::int[])`, [ids.slice(0, 3)]);
      await engine.executeRaw(`UPDATE pages SET source_path = 'dup/solo.md' WHERE id = $1`, [ids[3]]);
      expect(await engine.listOriginTwinCounts(100)).toEqual([{ source_id: src, groups: 1, twins: 2 }]);
      // A soft-deleted page is no live twin: with one of the three gone the group has one twin left.
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE id = $1`, [ids[2]]);
      expect(await engine.listOriginTwinCounts(100)).toEqual([{ source_id: src, groups: 1, twins: 1 }]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
      await engine.executeRaw(def.indexdef.replace('CREATE UNIQUE INDEX', 'CREATE UNIQUE INDEX IF NOT EXISTS'));
    }
    expect(await engine.listOriginTwinCounts(100)).toEqual([]);
    expect(await engine.readOriginIndexState()).toBe('present');
  },
// end smoke: listOriginTwinCounts

// smoke: probeTornPages
  probeTornPages: async () => {
    // Reads every page body, timeline and frontmatter back and names the ones that cannot be read: a healthy brain, including a freshly written page, probes {count: 0, named: []}. (Only the healthy path is pinned: a torn TOAST value cannot be made in PGLite.)
    const src = 'smoke-p6-g4-torn';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      expect(await engine.probeTornPages()).toEqual({ count: 0, named: [] });
      await engine.putPage('smoke-p6-g4/torn', { type: 'note', title: 'Torn', compiled_truth: 'x'.repeat(20_000), timeline: 'line\n'.repeat(500), frontmatter: { k: 'v' } }, { sourceId: src });
      expect(await engine.probeTornPages()).toEqual({ count: 0, named: [] });
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: probeTornPages

// smoke: insertPageFactPurges
  insertPageFactPurges: async () => {
    // Writes one fact_purges tombstone per distinct (visibility, subject, fingerprint) of the page's claims, tagged with the request and actor; a repeat insert adds nothing.
    const src = 'smoke-p6-g4-ipfp';
    const slug = 'smoke-p6-g4/ipfp';
    const requestId = '00000000-0000-4000-8000-00000000b201';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      await engine.putPage(slug, { type: 'note', title: 'Purge facts', compiled_truth: 'purge facts body' }, { sourceId: src });
      await engine.insertFacts([
        { fact: 'Alice likes tea', row_num: 1, source_markdown_slug: slug, source: 'smoke', entity_slug: 'alice', visibility: 'world' },
        { fact: 'Bob likes coffee', row_num: 2, source_markdown_slug: slug, source: 'smoke' },
        { fact: 'Alice likes tea', row_num: 3, source_markdown_slug: slug, source: 'smoke', entity_slug: 'alice', visibility: 'world' },
      ], { source_id: src });
      await engine.insertPageFactPurges(src, slug, requestId, 'smoke-actor');
      const rows = await engine.executeRaw<{ visibility: string; subject: string; fact_hash: string; request_id: string; actor: string; reason: string }>(
        `SELECT visibility, subject, fact_hash, request_id::text AS request_id, actor, reason FROM fact_purges WHERE source_id = $1 ORDER BY subject`, [src]);
      expect(rows.length).toBe(2);
      expect(rows.map(r => [r.visibility, r.subject])).toEqual([['private', '*'], ['world', 'alice']]);
      for (const r of rows) {
        expect(r.request_id).toBe(requestId);
        expect(r.actor).toBe('smoke-actor');
        expect(r.reason).toBe('page purge');
        expect(r.fact_hash).toMatch(/^[0-9a-f]{64}$/);
      }
      // The tombstone hashes are the page mirror's fingerprints.
      const mirror = await engine.listPageMirrorFacts(src, slug);
      expect(mirror.map(m => m.fact_hash).sort()).toEqual(rows.map(r => r.fact_hash).sort());
      await engine.insertPageFactPurges(src, slug, requestId, 'smoke-actor');
      const again = await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM fact_purges WHERE source_id = $1`, [src]);
      expect(again[0].n).toBe(2);
    } finally {
      await engine.executeRaw(`DELETE FROM fact_purges WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM facts WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: insertPageFactPurges

// smoke: deleteFactPurgesByRequests
  deleteFactPurgesByRequests: async () => {
    // Deletes the fact tombstones of a source that carry any of the listed request ids and answers how many went; other requests, other sources and an empty list are left alone.
    const src = 'smoke-p6-g4-dfpr';
    const other = 'smoke-p6-g4-dfpr-other';
    const r1 = '00000000-0000-4000-8000-00000000b301';
    const r2 = '00000000-0000-4000-8000-00000000b302';
    const r3 = '00000000-0000-4000-8000-00000000b303';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
    try {
      const rows: Array<[string, string, string]> = [[src, 'h1', r1], [src, 'h2', r1], [src, 'h3', r2], [src, 'h4', r3], [other, 'h5', r1]];
      for (const [source, hash, request] of rows) {
        await engine.executeRaw(`INSERT INTO fact_purges(source_id, visibility, subject, fact_hash, request_id) VALUES ($1, 'private', '*', $2, $3::uuid)`, [source, hash, request]);
      }
      expect(await engine.deleteFactPurgesByRequests(src, [])).toBe(0);
      expect(await engine.deleteFactPurgesByRequests(src, ['00000000-0000-4000-8000-00000000b3ff'])).toBe(0);
      expect(await engine.deleteFactPurgesByRequests(src, [r1, r2])).toBe(3);
      const left = await engine.executeRaw<{ source_id: string; fact_hash: string }>(`SELECT source_id, fact_hash FROM fact_purges WHERE source_id IN ($1, $2) ORDER BY fact_hash`, [src, other]);
      expect(left).toEqual([{ source_id: src, fact_hash: 'h4' }, { source_id: other, fact_hash: 'h5' }]);
      expect(await engine.deleteFactPurgesByRequests(src, [r1, r2])).toBe(0);
    } finally {
      await engine.executeRaw(`DELETE FROM fact_purges WHERE source_id IN ($1, $2)`, [src, other]);
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [src, other]);
    }
  },
// end smoke: deleteFactPurgesByRequests

// smoke: deleteTakePurgesByRequests
  deleteTakePurgesByRequests: async () => {
    // Deletes the take tombstones of a source that carry any of the listed request ids and answers how many went; other requests, tombstones with no request, other sources and an empty list are left alone.
    const src = 'smoke-p6-g4-dtpr';
    const other = 'smoke-p6-g4-dtpr-other';
    const r1 = '00000000-0000-4000-8000-00000000b401';
    const r2 = '00000000-0000-4000-8000-00000000b402';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
    try {
      const rows: Array<[string, string, string | null]> = [[src, 'c1', r1], [src, 'c2', r1], [src, 'c3', r2], [src, 'c4', null], [other, 'c5', r1]];
      for (const [source, hash, request] of rows) {
        await engine.executeRaw(`INSERT INTO take_purges(source_id, claim_hash, request_id) VALUES ($1, $2, $3::uuid)`, [source, hash, request]);
      }
      expect(await engine.deleteTakePurgesByRequests(src, [])).toBe(0);
      expect(await engine.deleteTakePurgesByRequests(src, [r1])).toBe(2);
      const left = await engine.executeRaw<{ source_id: string; claim_hash: string }>(`SELECT source_id, claim_hash FROM take_purges WHERE source_id IN ($1, $2) ORDER BY claim_hash`, [src, other]);
      expect(left).toEqual([{ source_id: src, claim_hash: 'c3' }, { source_id: src, claim_hash: 'c4' }, { source_id: other, claim_hash: 'c5' }]);
      expect(await engine.deleteTakePurgesByRequests(src, [r1])).toBe(0);
    } finally {
      await engine.executeRaw(`DELETE FROM take_purges WHERE source_id IN ($1, $2)`, [src, other]);
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [src, other]);
    }
  },
// end smoke: deleteTakePurgesByRequests

// smoke: listPageMirrorFacts
  listPageMirrorFacts: async () => {
    // Lists the distinct (fingerprint, visibility, subject) triples of a page's claims, ordered, collapsing a repeated claim and leaving out other pages' facts; a page with none reads [].
    const src = 'smoke-p6-g4-lpmf';
    const slug = 'smoke-p6-g4/lpmf';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      expect(await engine.listPageMirrorFacts(src, slug)).toEqual([]);
      await engine.putPage(slug, { type: 'note', title: 'Mirror', compiled_truth: 'mirror body' }, { sourceId: src });
      await engine.insertFacts([
        { fact: 'Alice likes tea', row_num: 1, source_markdown_slug: slug, source: 'smoke', entity_slug: 'alice', visibility: 'world' },
        { fact: 'Bob likes coffee', row_num: 2, source_markdown_slug: slug, source: 'smoke' },
        { fact: 'Alice likes tea', row_num: 3, source_markdown_slug: slug, source: 'smoke', entity_slug: 'alice', visibility: 'world' },
        { fact: 'Elsewhere fact', row_num: 5, source_markdown_slug: 'smoke-p6-g4/elsewhere', source: 'smoke' },
      ], { source_id: src });
      const mirror = await engine.listPageMirrorFacts(src, slug);
      expect(mirror.length).toBe(2);
      expect(mirror.map(m => [m.visibility, m.subject]).sort()).toEqual([['private', '*'], ['world', 'alice']]);
      expect(mirror.map(m => m.fact_hash)).toEqual([...mirror.map(m => m.fact_hash)].sort());
      for (const m of mirror) expect(m.fact_hash).toMatch(/^[0-9a-f]{64}$/);
      // The fingerprint is the database's own for the claim text.
      const [alice] = await engine.executeRaw<{ h: string }>(`SELECT gbrain_fact_fingerprint('Alice likes tea') AS h`);
      expect(mirror.find(m => m.subject === 'alice')?.fact_hash).toBe(alice.h);
      expect(await engine.listPageMirrorFacts('default', slug)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM facts WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listPageMirrorFacts

// smoke: listPageMirrorTakeHashes
  listPageMirrorTakeHashes: async () => {
    // Lists the distinct claim fingerprints of a page's takes, sorted; the seeded page answers its one take's hash, a page with no takes answers [], and a duplicate claim collapses to one hash.
    const src = 'smoke-p6-g4-lpmt';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const [seed] = await engine.executeRaw<{ h: string }>(`SELECT gbrain_fact_fingerprint('Fund A is focused') AS h`);
      expect(await engine.listPageMirrorTakeHashes(fundAPageId)).toEqual([seed.h]);
      const page = await engine.putPage('smoke-p6-g4/lpmt', { type: 'note', title: 'Takes', compiled_truth: 'takes body' }, { sourceId: src });
      expect(await engine.listPageMirrorTakeHashes(page.id)).toEqual([]);
      await engine.addTakesBatch([
        { page_id: page.id, row_num: 1, claim: 'Smoke take one', kind: 'take', holder: 'world' },
        { page_id: page.id, row_num: 2, claim: 'Smoke take two', kind: 'take', holder: 'world' },
        { page_id: page.id, row_num: 3, claim: 'Smoke take one', kind: 'take', holder: 'world' },
      ]);
      const hashes = await engine.listPageMirrorTakeHashes(page.id);
      expect(hashes.length).toBe(2);
      expect(hashes).toEqual([...hashes].sort());
      const [one] = await engine.executeRaw<{ h: string }>(`SELECT gbrain_fact_fingerprint('Smoke take one') AS h`);
      expect(hashes).toContain(one.h);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listPageMirrorTakeHashes

// smoke: listPurgeSegmentClaims
  listPurgeSegmentClaims: async () => {
    // Lists the sorted, de-duplicated claim texts of a page's facts and takes (the text a segment sweep must find), leaving out other pages' claims.
    const src = 'smoke-p6-g4-lpsc';
    const slug = 'smoke-p6-g4/lpsc';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const page = await engine.putPage(slug, { type: 'note', title: 'Claims', compiled_truth: 'claims body' }, { sourceId: src });
      expect(await engine.listPurgeSegmentClaims(src, slug, page.id)).toEqual([]);
      await engine.insertFacts([
        { fact: 'Zed fact', row_num: 1, source_markdown_slug: slug, source: 'smoke' },
        { fact: 'Shared claim', row_num: 2, source_markdown_slug: slug, source: 'smoke' },
        { fact: 'Other page fact', row_num: 4, source_markdown_slug: 'smoke-p6-g4/lpsc-other', source: 'smoke' },
      ], { source_id: src });
      await engine.addTakesBatch([
        { page_id: page.id, row_num: 1, claim: 'Shared claim', kind: 'take', holder: 'world' },
        { page_id: page.id, row_num: 2, claim: 'Alpha take', kind: 'take', holder: 'world' },
      ]);
      expect(await engine.listPurgeSegmentClaims(src, slug, page.id)).toEqual(['Alpha take', 'Shared claim', 'Zed fact']);
      expect(await engine.listPurgeSegmentClaims(src, 'smoke-p6-g4/lpsc-none', 987654325)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM facts WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listPurgeSegmentClaims

// smoke: deletePurgedPageFacts
  deletePurgedPageFacts: async () => {
    // Deletes every fact filed on the page (and the facts extracted from it that are filed on no page) and answers how many; facts of other pages and other sources survive.
    const src = 'smoke-p6-g4-dppf';
    const other = 'smoke-p6-g4-dppf-other';
    const slug = 'smoke-p6-g4/dppf';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
    try {
      expect(await engine.deletePurgedPageFacts(src, slug)).toBe(0);
      await engine.putPage(slug, { type: 'note', title: 'Del facts', compiled_truth: 'del facts body' }, { sourceId: src });
      await engine.insertFacts([
        { fact: 'Filed one', row_num: 1, source_markdown_slug: slug, source: 'smoke' },
        { fact: 'Filed two', row_num: 2, source_markdown_slug: slug, source: 'smoke' },
        { fact: 'Neighbour fact', row_num: 3, source_markdown_slug: 'smoke-p6-g4/dppf-neighbour', source: 'smoke' },
      ], { source_id: src });
      await engine.insertFacts([{ fact: 'Same slug elsewhere', row_num: 1, source_markdown_slug: slug, source: 'smoke' }], { source_id: other });
      // A fact filed on no page, extracted from this page, is the page's too.
      await engine.executeRaw(`INSERT INTO facts(source_id, fact, source, context) VALUES ($1, 'Extracted loose', 'mcp:put_page', $2)`, [src, slug]);
      expect(await engine.deletePurgedPageFacts(src, slug)).toBe(3);
      const left = await engine.executeRaw<{ source_id: string; fact: string }>(`SELECT source_id, fact FROM facts WHERE source_id IN ($1, $2) ORDER BY fact`, [src, other]);
      expect(left).toEqual([{ source_id: src, fact: 'Neighbour fact' }, { source_id: other, fact: 'Same slug elsewhere' }]);
      expect(await engine.deletePurgedPageFacts(src, slug)).toBe(0);
    } finally {
      await engine.executeRaw(`DELETE FROM facts WHERE source_id IN ($1, $2)`, [src, other]);
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [src, other]);
    }
  },
// end smoke: deletePurgedPageFacts

// smoke: readPurgePageBody
  readPurgePageBody: async () => {
    // Reads a page's content hash and body generation by id; the hash follows a rewrite, and an unknown id is null.
    const src = 'smoke-p6-g4-rppb';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      expect(await engine.readPurgePageBody(987654326)).toBeNull();
      const page = await engine.putPage('smoke-p6-g4/rppb', { type: 'note', title: 'Body', compiled_truth: 'first body' }, { sourceId: src });
      const first = await engine.readPurgePageBody(page.id);
      expect(first?.content_hash).toMatch(/^[0-9a-f]{64}$/);
      expect(first?.body_generation).toBe(0);
      await engine.putPage('smoke-p6-g4/rppb', { type: 'note', title: 'Body', compiled_truth: 'second body' }, { sourceId: src });
      const second = await engine.readPurgePageBody(page.id);
      expect(second?.content_hash).toMatch(/^[0-9a-f]{64}$/);
      expect(second?.content_hash).not.toBe(first?.content_hash);
      const [stored] = await engine.executeRaw<{ content_hash: string }>(`SELECT content_hash FROM pages WHERE id = $1`, [page.id]);
      expect(second?.content_hash).toBe(stored.content_hash);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: readPurgePageBody

// smoke: countPageCascadeRows
  countPageCascadeRows: async () => {
    // Counts the chunks, versions, takes and timeline entries that deleting a page would cascade over; a fresh page counts all zero, each kind of child counts only itself, and an unknown id is all zero.
    const src = 'smoke-p6-g4-cpcr';
    const slug = 'smoke-p6-g4/cpcr';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const page = await engine.putPage(slug, { type: 'note', title: 'Cascade', compiled_truth: 'cascade body' }, { sourceId: src });
      expect(await engine.countPageCascadeRows(page.id)).toEqual({ chunks: 0, versions: 0, takes: 0, timeline: 0 });
      await engine.upsertChunks(slug, [{ chunk_index: 0, chunk_text: 'cascade body', chunk_source: 'compiled_truth', token_count: 2 }], { sourceId: src });
      expect(await engine.countPageCascadeRows(page.id)).toEqual({ chunks: 1, versions: 0, takes: 0, timeline: 0 });
      await engine.createVersion(slug, { sourceId: src });
      await engine.createVersion(slug, { sourceId: src });
      expect(await engine.countPageCascadeRows(page.id)).toEqual({ chunks: 1, versions: 2, takes: 0, timeline: 0 });
      await engine.addTakesBatch([{ page_id: page.id, row_num: 1, claim: 'Cascade take', kind: 'take', holder: 'world' }]);
      await engine.addTimelineEntry(slug, { date: '2020-01-01', summary: 'cascade entry', source: 'smoke', detail: '' }, { sourceId: src });
      expect(await engine.countPageCascadeRows(page.id)).toEqual({ chunks: 1, versions: 2, takes: 1, timeline: 1 });
      expect(await engine.countPageCascadeRows(987654327)).toEqual({ chunks: 0, versions: 0, takes: 0, timeline: 0 });
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: countPageCascadeRows

// smoke: listPageVersionBodiesForPurge
  listPageVersionBodiesForPurge: async () => {
    // Lists every stored version body of a page (title, type, text, timeline, frontmatter, tags, storage, generation, hash), newest first; a page with no versions reads [].
    const src = 'smoke-p6-g4-lpvb';
    const slug = 'smoke-p6-g4/lpvb';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const page = await engine.putPage(slug, { type: 'note', title: 'Version one', compiled_truth: 'version one body' }, { sourceId: src });
      expect(await engine.listPageVersionBodiesForPurge(page.id)).toEqual([]);
      await engine.createVersion(slug, { sourceId: src });
      await engine.putPage(slug, { type: 'note', title: 'Version two', compiled_truth: 'version two body' }, { sourceId: src });
      await engine.createVersion(slug, { sourceId: src });
      const bodies = await engine.listPageVersionBodiesForPurge(page.id);
      expect(bodies.map(b => [b.title, b.compiled_truth])).toEqual([['Version two', 'version two body'], ['Version one', 'version one body']]);
      expect(bodies[0]).toMatchObject({ type: 'note', body_storage: 'inline', frontmatter: {}, tags: [] });
      expect(Object.keys(bodies[0]).sort()).toEqual(['body_generation', 'body_storage', 'compiled_truth', 'content_hash', 'frontmatter', 'tags', 'timeline', 'title', 'type']);
      expect(await engine.listPageVersionBodiesForPurge(fundAPageId)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listPageVersionBodiesForPurge

// smoke: listPageVersionSourcePaths
  listPageVersionSourcePaths: async () => {
    // Lists the distinct, sorted source paths recorded on a page's versions and skips versions with no path; a page with none reads [].
    const src = 'smoke-p6-g4-lpvsp';
    const slug = 'smoke-p6-g4/lpvsp';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const page = await engine.putPage(slug, { type: 'note', title: 'Paths', compiled_truth: 'paths body' }, { sourceId: src });
      expect(await engine.listPageVersionSourcePaths(page.id)).toEqual([]);
      for (const _ of [1, 2, 3, 4]) await engine.createVersion(slug, { sourceId: src });
      const ids = (await engine.executeRaw<{ id: number }>(`SELECT id FROM page_versions WHERE page_id = $1 ORDER BY id`, [page.id])).map(r => r.id);
      const paths: Array<string | null> = ['notes/z.md', 'notes/a.md', 'notes/z.md', null];
      for (const [i, p] of paths.entries()) await engine.executeRaw(`UPDATE page_versions SET source_path = $2 WHERE id = $1`, [ids[i], p]);
      expect(await engine.listPageVersionSourcePaths(page.id)).toEqual(['notes/a.md', 'notes/z.md']);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listPageVersionSourcePaths

// smoke: listPagePurgeRows
  listPagePurgeRows: async () => {
    // Lists page purge tombstones newest first (optionally for one source) with their request id as text, honouring the limit; a source with none reads [].
    const src = 'smoke-p6-g4-lppr';
    const other = 'smoke-p6-g4-lppr-other';
    const request = '00000000-0000-4000-8000-00000000b501';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
    try {
      expect(await engine.listPagePurgeRows(src, 10)).toEqual([]);
      const stamps: Array<[string, string, string, string | null, string]> = [
        [src, 'smoke-p6-g4/old', 'hash-old', null, '2020-01-01T00:00:00Z'],
        [src, 'smoke-p6-g4/new', 'hash-new', request, '2020-01-03T00:00:00Z'],
        [src, 'smoke-p6-g4/mid', 'hash-mid', null, '2020-01-02T00:00:00Z'],
        [other, 'smoke-p6-g4/elsewhere', 'hash-other', null, '2020-01-04T00:00:00Z'],
      ];
      for (const [source, slug, hash, req, at] of stamps) {
        await engine.executeRaw(`INSERT INTO page_purges(source_id, content_hash, slug, request_id, purged_at) VALUES ($1, $2, $3, $4::uuid, $5::timestamptz)`, [source, hash, slug, req, at]);
      }
      const rows = await engine.listPagePurgeRows(src, 10);
      expect(rows.map(r => [r.slug, r.content_hash, r.request_id])).toEqual([
        ['smoke-p6-g4/new', 'hash-new', request], ['smoke-p6-g4/mid', 'hash-mid', null], ['smoke-p6-g4/old', 'hash-old', null],
      ]);
      expect(new Date(rows[0].purged_at as string).toISOString()).toBe('2020-01-03T00:00:00.000Z');
      expect((await engine.listPagePurgeRows(src, 2)).map(r => r.slug)).toEqual(['smoke-p6-g4/new', 'smoke-p6-g4/mid']);
      expect((await engine.listPagePurgeRows(null, 1000)).slice(0, 1).map(r => r.slug).concat((await engine.listPagePurgeRows(null, 1000)).filter(r => r.source_id === other).map(r => r.slug))).toContain('smoke-p6-g4/elsewhere');
      expect((await engine.listPagePurgeRows(other, 10)).map(r => r.slug)).toEqual(['smoke-p6-g4/elsewhere']);
    } finally {
      await engine.executeRaw(`DELETE FROM page_purges WHERE source_id IN ($1, $2)`, [src, other]);
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [src, other]);
    }
  },
// end smoke: listPagePurgeRows

// smoke: deletePagePurgeTombstones
  deletePagePurgeTombstones: async () => {
    // Deletes a page's tombstones: with no scope all of them (answering each request id, null where none), with a scope only those whose request or content hash matches (answering the request id only for request matches); other pages' tombstones survive.
    const src = 'smoke-p6-g4-dppt';
    const slug = 'smoke-p6-g4/dppt';
    const req = '00000000-0000-4000-8000-00000000b601';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    const seed = async () => {
      await engine.executeRaw(`DELETE FROM page_purges WHERE source_id = $1`, [src]);
      for (const [s, hash, r] of [[slug, 'h1', req], [slug, 'h2', null], [slug, 'h3', null], ['smoke-p6-g4/dppt-other', 'h4', null]] as const) {
        await engine.executeRaw(`INSERT INTO page_purges(source_id, content_hash, slug, request_id) VALUES ($1, $2, $3, $4::uuid)`, [src, hash, s, r]);
      }
    };
    const remaining = async () => (await engine.executeRaw<{ content_hash: string }>(`SELECT content_hash FROM page_purges WHERE source_id = $1 ORDER BY content_hash`, [src])).map(r => r.content_hash);
    try {
      await seed();
      expect((await engine.deletePagePurgeTombstones(src, slug)).sort()).toEqual([req, null, null].sort());
      expect(await remaining()).toEqual(['h4']);
      await seed();
      expect(await engine.deletePagePurgeTombstones(src, slug, { requestId: req })).toEqual([req]);
      expect(await remaining()).toEqual(['h2', 'h3', 'h4']);
      expect(await engine.deletePagePurgeTombstones(src, slug, { contentHashes: ['h2'] })).toEqual([null]);
      expect(await remaining()).toEqual(['h3', 'h4']);
      expect(await engine.deletePagePurgeTombstones(src, slug, { contentHashes: [] })).toEqual([]);
      expect(await engine.deletePagePurgeTombstones(src, 'smoke-p6-g4/dppt-none')).toEqual([]);
      expect(await remaining()).toEqual(['h3', 'h4']);
    } finally {
      await engine.executeRaw(`DELETE FROM page_purges WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: deletePagePurgeTombstones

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

// smoke: deletePurgedPageHolds
  deletePurgedPageHolds: async () => {
    // Deletes the write holds bound to the page and the unbound holds filed under its slug, answering their ids in numeric order; holds of another slug or another page are kept.
    const src = 'smoke-p6-g4-dpph';
    const slug = 'smoke-p6-g4/dpph';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const page = await engine.putPage(slug, { type: 'note', title: 'Holds', compiled_truth: 'holds body' }, { sourceId: src });
      expect(await engine.deletePurgedPageHolds(src, slug, page.id)).toEqual([]);
      const ids = await engine.executeRaw<{ id: string; fingerprint: string }>(
        `INSERT INTO write_gate_holds(kind, source_id, slug, fingerprint, detector_version, tier, payload, page_id) VALUES
           ('fact', $1, $2, 'bound', 1, 't', '{}'::jsonb, $3),
           ('fact', $1, $2, 'unbound', 1, 't', '{}'::jsonb, NULL),
           ('fact', $1, 'smoke-p6-g4/dpph-other', 'other-slug', 1, 't', '{}'::jsonb, NULL),
           ('take', $1, 'smoke-p6-g4/dpph-else', 'other-page', 1, 't', '{}'::jsonb, $4)
         RETURNING id::text AS id, fingerprint`, [src, slug, page.id, 999991]);
      const mine = ids.filter(r => r.fingerprint === 'bound' || r.fingerprint === 'unbound').map(r => r.id).sort((a, b) => Number(a) - Number(b));
      expect(await engine.deletePurgedPageHolds(src, slug, page.id)).toEqual(mine);
      const left = await engine.executeRaw<{ fingerprint: string }>(`SELECT fingerprint FROM write_gate_holds WHERE source_id = $1 ORDER BY fingerprint`, [src]);
      expect(left.map(r => r.fingerprint)).toEqual(['other-page', 'other-slug']);
      expect(await engine.deletePurgedPageHolds(src, slug, page.id)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM write_gate_holds WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: deletePurgedPageHolds

// smoke: deletePurgedPageGateReceipts
  deletePurgedPageGateReceipts: async () => {
    // Deletes the gate receipts that name the page, one of the given facts or takes, or one of the given holds, and answers how many; receipts of other targets survive.
    const pageKey = '777000';
    const targets: Array<[string, string]> = [['pages', pageKey], ['facts', '777001'], ['takes', '777002'], ['write_gate_holds', '777003'], ['facts', '777009'], ['pages', '777010']];
    try {
      for (const [table, id] of targets) {
        await engine.executeRaw(`INSERT INTO write_gate_receipts(target_table, target_id, content_hash, tier, detector_version, verdict) VALUES ($1, $2, 'smoke-p6-g4', 't', 1, 'flag')`, [table, id]);
      }
      expect(await engine.deletePurgedPageGateReceipts(777000, [], [], [])).toBe(1);
      expect(await engine.deletePurgedPageGateReceipts(777000, [777001], [777002], ['777003'])).toBe(3);
      const left = await engine.executeRaw<{ target_table: string; target_id: string }>(`SELECT target_table, target_id FROM write_gate_receipts WHERE content_hash = 'smoke-p6-g4' ORDER BY target_id`);
      expect(left).toEqual([{ target_table: 'facts', target_id: '777009' }, { target_table: 'pages', target_id: '777010' }]);
      expect(await engine.deletePurgedPageGateReceipts(777000, [777001], [777002], ['777003'])).toBe(0);
    } finally {
      await engine.executeRaw(`DELETE FROM write_gate_receipts WHERE content_hash = 'smoke-p6-g4'`);
    }
  },
// end smoke: deletePurgedPageGateReceipts

// smoke: deletePurgedPageFiles
  deletePurgedPageFiles: async () => {
    // Deletes the file records attached to the page and those detached from it that still name its slug (in the source or in none), answering their storage paths sorted; files of another slug or another source are kept.
    const src = 'smoke-p6-g4-dppfl';
    const other = 'smoke-p6-g4-dppfl-other';
    const slug = 'smoke-p6-g4/dppfl';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
    try {
      const page = await engine.putPage(slug, { type: 'note', title: 'Files', compiled_truth: 'files body' }, { sourceId: src });
      expect(await engine.deletePurgedPageFiles(src, slug, page.id)).toEqual([]);
      const rows: Array<[string, string | null, number | null, string]> = [
        [src, slug, page.id, 'smoke-p6-g4/z-attached'],
        [src, slug, null, 'smoke-p6-g4/b-detached'],
        [src, 'smoke-p6-g4/dppfl-other', null, 'smoke-p6-g4/c-other-slug'],
        [other, slug, null, 'smoke-p6-g4/d-other-source'],
      ];
      for (const [source, pageSlug, pageId, path] of rows) {
        await engine.executeRaw(`INSERT INTO files(source_id, page_slug, page_id, filename, storage_path, content_hash) VALUES ($1, $2, $3, 'f', $4, 'h')`, [source, pageSlug, pageId, path]);
      }
      expect(await engine.deletePurgedPageFiles(src, slug, page.id)).toEqual(['smoke-p6-g4/b-detached', 'smoke-p6-g4/z-attached']);
      const left = await engine.executeRaw<{ storage_path: string }>(`SELECT storage_path FROM files WHERE source_id IN ($1, $2) ORDER BY storage_path`, [src, other]);
      expect(left.map(r => r.storage_path)).toEqual(['smoke-p6-g4/c-other-slug', 'smoke-p6-g4/d-other-source']);
    } finally {
      await engine.executeRaw(`DELETE FROM files WHERE source_id IN ($1, $2)`, [src, other]);
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [src, other]);
    }
  },
// end smoke: deletePurgedPageFiles

// smoke: listPageSegmentShas
  listPageSegmentShas: async () => {
    // Lists, once each and sorted, the sha256 (hex) of every text the page's manifest names or its stagings recorded in the source; another page's, another source's and unreferenced texts are left out.
    const src = 'smoke-p6-g4-lpss';
    const other = 'smoke-p6-g4-lpss-other';
    const slug = 'smoke-p6-g4/lpss';
    const sha = (c: string) => `decode(repeat('${c}', 32), 'hex')`;
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
    try {
      const page = await engine.putPage(slug, { type: 'note', title: 'Shas', compiled_truth: 'shas body' }, { sourceId: src });
      expect(await engine.listPageSegmentShas(src, slug, page.id)).toEqual([]);
      for (const c of ['aa', 'bb', 'cc', 'dd']) {
        await engine.executeRaw(`INSERT INTO page_segment_texts(source_id, sha256, byte_len, line_count, body) VALUES ($1, ${sha(c)}, 5, 1, convert_to($2, 'UTF8'))`, [src, c]);
      }
      await engine.executeRaw(`INSERT INTO page_segment_texts(source_id, sha256, byte_len, line_count, body) VALUES ($1, ${sha('ee')}, 5, 1, convert_to('ee', 'UTF8'))`, [other]);
      await engine.executeRaw(
        `INSERT INTO page_body_manifest(page_id, occurrence_id, gen_from, seq, region, source_id, sha256, byte_start, byte_len, line_start, line_count, cut_kind, entry_state, static_proj_bytes, static_proj_lines, hash_state)
         VALUES ($1, 1, 0, 0, 'truth', $2, ${sha('bb')}, 0, 5, 0, 1, 'eof', '{}'::jsonb, 5, 1, '\\x00')`, [page.id, src]);
      const stage = async (id: string, request: string, bySlug: string, shaChar: string, srcId: string) => {
        await engine.executeRaw(
          `INSERT INTO page_body_stagings(id, kind, principal_kind, principal_id, client_request_id, source_id, source_incarnation, slug, page_id, mode, declared_bytes, reserved_bytes, idle_expires_at, hard_expires_at)
           VALUES ($1::uuid, 'put', 'local_cli', 'smoke', $2::uuid, $3, '00000000-0000-4000-8000-00000000d003', $4, NULL, 'create', 5, 5, now() + interval '1 hour', now() + interval '1 hour')`, [id, request, srcId, bySlug]);
        await engine.executeRaw(`INSERT INTO page_body_staging_texts(staging_id, source_id, sha256) VALUES ($1::uuid, $2, ${sha(shaChar)})`, [id, srcId]);
      };
      await stage('00000000-0000-4000-8000-00000000d101', '00000000-0000-4000-8000-00000000d201', slug, 'cc', src);
      await stage('00000000-0000-4000-8000-00000000d102', '00000000-0000-4000-8000-00000000d202', slug, 'bb', src);
      await stage('00000000-0000-4000-8000-00000000d103', '00000000-0000-4000-8000-00000000d203', 'smoke-p6-g4/lpss-else', 'dd', src);
      await stage('00000000-0000-4000-8000-00000000d104', '00000000-0000-4000-8000-00000000d204', slug, 'ee', other);
      // bb is named by the manifest and a staging (once), cc by a staging alone; dd belongs to another slug's staging, ee to another source's.
      expect(await engine.listPageSegmentShas(src, slug, page.id)).toEqual(['bb'.repeat(32), 'cc'.repeat(32)]);
      expect(await engine.listPageSegmentShas(other, slug, page.id)).toEqual(['bb'.repeat(32), 'ee'.repeat(32)]);
    } finally {
      await engine.executeRaw(`DELETE FROM page_body_manifest WHERE source_id IN ($1, $2)`, [src, other]);
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [src, other]);
    }
  },
// end smoke: listPageSegmentShas

// smoke: countPageManifestRows
  countPageManifestRows: async () => {
    // Counts a page's manifest rows across every generation; a page with none and an unknown page count 0, and another page's rows are not counted.
    const src = 'smoke-p6-g4-cpmr';
    const sha = `decode(repeat('aa', 32), 'hex')`;
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const page = await engine.putPage('smoke-p6-g4/cpmr', { type: 'note', title: 'Manifest', compiled_truth: 'manifest body' }, { sourceId: src });
      const neighbour = await engine.putPage('smoke-p6-g4/cpmr-neighbour', { type: 'note', title: 'Neighbour', compiled_truth: 'neighbour body' }, { sourceId: src });
      expect(await engine.countPageManifestRows(page.id)).toBe(0);
      await engine.executeRaw(`INSERT INTO page_segment_texts(source_id, sha256, byte_len, line_count, body) VALUES ($1, ${sha}, 5, 1, convert_to('aa', 'UTF8'))`, [src]);
      const add = (pageId: number, occurrence: number, from: number, to: number | null, seq: number) => engine.executeRaw(
        `INSERT INTO page_body_manifest(page_id, occurrence_id, gen_from, gen_to, seq, region, source_id, sha256, byte_start, byte_len, line_start, line_count, cut_kind, entry_state, static_proj_bytes, static_proj_lines, hash_state)
         VALUES ($1, $2, $3, $4, $5, 'truth', $6, ${sha}, 0, 5, 0, 1, 'eof', '{}'::jsonb, 5, 1, '\\x00')`, [pageId, occurrence, from, to, seq, src]);
      await add(page.id, 1, 0, 1, 0);
      await add(page.id, 2, 1, null, 0);
      await add(page.id, 3, 1, null, 1);
      await add(neighbour.id, 1, 0, null, 0);
      expect(await engine.countPageManifestRows(page.id)).toBe(3);
      expect(await engine.countPageManifestRows(neighbour.id)).toBe(1);
      expect(await engine.countPageManifestRows(987654328)).toBe(0);
    } finally {
      await engine.executeRaw(`DELETE FROM page_body_manifest WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: countPageManifestRows

// smoke: deletePageStagings
  deletePageStagings: async () => {
    // Deletes the source's stagings of the slug or of the page, with the texts they recorded, answering how many; another slug's or another source's stagings survive.
    const src = 'smoke-p6-g4-dps';
    const other = 'smoke-p6-g4-dps-other';
    const slug = 'smoke-p6-g4/dps';
    const sha = `decode(repeat('ab', 32), 'hex')`;
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
    try {
      const page = await engine.putPage(slug, { type: 'note', title: 'Stagings', compiled_truth: 'stagings body' }, { sourceId: src });
      expect(await engine.deletePageStagings(src, slug, page.id)).toBe(0);
      const stage = async (n: number, srcId: string, bySlug: string, pageId: number | null) => {
        const id = `00000000-0000-4000-8000-00000000e10${n}`;
        await engine.executeRaw(
          `INSERT INTO page_body_stagings(id, kind, principal_kind, principal_id, client_request_id, source_id, source_incarnation, slug, page_id, mode, declared_bytes, reserved_bytes, idle_expires_at, hard_expires_at)
           VALUES ($1::uuid, 'put', 'local_cli', 'smoke', $2::uuid, $3, '00000000-0000-4000-8000-00000000e003', $4, $5, 'create', 5, 5, now() + interval '1 hour', now() + interval '1 hour')`,
          [id, `00000000-0000-4000-8000-00000000e20${n}`, srcId, bySlug, pageId]);
        await engine.executeRaw(`INSERT INTO page_body_staging_texts(staging_id, source_id, sha256) VALUES ($1::uuid, $2, ${sha})`, [id, srcId]);
      };
      await stage(1, src, slug, null);
      await stage(2, src, 'smoke-p6-g4/dps-renamed', page.id);
      await stage(3, src, 'smoke-p6-g4/dps-else', null);
      await stage(4, other, slug, null);
      expect(await engine.deletePageStagings(src, slug, page.id)).toBe(2);
      const left = await engine.executeRaw<{ source_id: string; slug: string }>(`SELECT source_id, slug FROM page_body_stagings WHERE source_id IN ($1, $2) ORDER BY source_id, slug`, [src, other]);
      expect(left).toEqual([{ source_id: src, slug: 'smoke-p6-g4/dps-else' }, { source_id: other, slug }]);
      const texts = await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM page_body_staging_texts WHERE source_id IN ($1, $2)`, [src, other]);
      expect(texts[0].n).toBe(2);
      expect(await engine.deletePageStagings(src, slug, page.id)).toBe(0);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [src, other]);
    }
  },
// end smoke: deletePageStagings

// smoke: deletePageSegmentTexts
  deletePageSegmentTexts: async () => {
    // Deletes the source's listed segment texts that no manifest row names and no live staging recorded, answering how many; named, staged and unlisted texts and another source's copies survive.
    const src = 'smoke-p6-g4-dpst';
    const other = 'smoke-p6-g4-dpst-other';
    const sha = (c: string) => `decode(repeat('${c}', 32), 'hex')`;
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
    try {
      const page = await engine.putPage('smoke-p6-g4/dpst', { type: 'note', title: 'Texts', compiled_truth: 'texts body' }, { sourceId: src });
      for (const c of ['aa', 'bb', 'cc', 'dd']) {
        await engine.executeRaw(`INSERT INTO page_segment_texts(source_id, sha256, byte_len, line_count, body) VALUES ($1, ${sha(c)}, 5, 1, convert_to($2, 'UTF8'))`, [src, c]);
      }
      await engine.executeRaw(`INSERT INTO page_segment_texts(source_id, sha256, byte_len, line_count, body) VALUES ($1, ${sha('aa')}, 5, 1, convert_to('aa', 'UTF8'))`, [other]);
      await engine.executeRaw(
        `INSERT INTO page_body_manifest(page_id, occurrence_id, gen_from, seq, region, source_id, sha256, byte_start, byte_len, line_start, line_count, cut_kind, entry_state, static_proj_bytes, static_proj_lines, hash_state)
         VALUES ($1, 1, 0, 0, 'truth', $2, ${sha('bb')}, 0, 5, 0, 1, 'eof', '{}'::jsonb, 5, 1, '\\x00')`, [page.id, src]);
      await engine.executeRaw(
        `INSERT INTO page_body_stagings(id, kind, principal_kind, principal_id, client_request_id, source_id, source_incarnation, slug, mode, declared_bytes, reserved_bytes, idle_expires_at, hard_expires_at)
         VALUES ('00000000-0000-4000-8000-00000000f101', 'put', 'local_cli', 'smoke', '00000000-0000-4000-8000-00000000f201', $1, '00000000-0000-4000-8000-00000000f003', 'smoke-p6-g4/dpst', 'create', 5, 5, now() + interval '1 hour', now() + interval '1 hour')`, [src]);
      await engine.executeRaw(`INSERT INTO page_body_staging_texts(staging_id, source_id, sha256) VALUES ('00000000-0000-4000-8000-00000000f101', $1, ${sha('cc')})`, [src]);
      const hex = (c: string) => c.repeat(32);
      expect(await engine.deletePageSegmentTexts(src, [])).toBe(0);
      expect(await engine.deletePageSegmentTexts(src, [hex('aa'), hex('bb'), hex('cc')])).toBe(1);
      const left = async (s: string) => (await engine.executeRaw<{ sha: string }>(`SELECT encode(sha256, 'hex') AS sha FROM page_segment_texts WHERE source_id = $1 ORDER BY 1`, [s])).map(r => r.sha);
      expect(await left(src)).toEqual([hex('bb'), hex('cc'), hex('dd')]);
      expect(await left(other)).toEqual([hex('aa')]);
      // Once the staging that held cc is gone, cc is deletable.
      await engine.executeRaw(`DELETE FROM page_body_stagings WHERE id = '00000000-0000-4000-8000-00000000f101'`);
      expect(await engine.deletePageSegmentTexts(src, [hex('bb'), hex('cc')])).toBe(1);
      expect(await left(src)).toEqual([hex('bb'), hex('dd')]);
    } finally {
      await engine.executeRaw(`DELETE FROM page_body_manifest WHERE source_id IN ($1, $2)`, [src, other]);
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [src, other]);
    }
  },
// end smoke: deletePageSegmentTexts

// smoke: sweepPageTextsForClaims
  sweepPageTextsForClaims: async () => {
    // One claim-sweep step reads the source's unreferenced texts after the cursor in sha order within the byte budget, deletes those holding a claim form (case-insensitively), and answers the last sha read and the deleted shas; manifest-named, staged and other-source texts are never deleted.
    const src = 'smoke-p6-g4-spc';
    const other = 'smoke-p6-g4-spc-other';
    const sha = (c: string) => `decode(repeat('${c}', 32), 'hex')`;
    const hex = (c: string) => c.repeat(32);
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
    try {
      const page = await engine.putPage('smoke-p6-g4/spc', { type: 'note', title: 'Sweep', compiled_truth: 'sweep body' }, { sourceId: src });
      const text = async (srcId: string, c: string, body: string) => {
        await engine.executeRaw(`INSERT INTO page_segment_texts(source_id, sha256, byte_len, line_count, body) VALUES ($1, ${sha(c)}, 10, 1, convert_to($2, 'UTF8'))`, [srcId, body]);
      };
      await text(src, 'aa', 'The Secret Claim is here');
      await text(src, 'bb', 'a secret claim kept by the manifest');
      await text(src, 'cc', 'secret claim held by a live staging');
      await text(src, 'dd', 'nothing of note');
      await text(src, 'ee', 'SECRET CLAIM shouted');
      await text(other, 'aa', 'the secret claim in another source');
      await engine.executeRaw(
        `INSERT INTO page_body_manifest(page_id, occurrence_id, gen_from, seq, region, source_id, sha256, byte_start, byte_len, line_start, line_count, cut_kind, entry_state, static_proj_bytes, static_proj_lines, hash_state)
         VALUES ($1, 1, 0, 0, 'truth', $2, ${sha('bb')}, 0, 5, 0, 1, 'eof', '{}'::jsonb, 5, 1, '\\x00')`, [page.id, src]);
      await engine.executeRaw(
        `INSERT INTO page_body_stagings(id, kind, principal_kind, principal_id, client_request_id, source_id, source_incarnation, slug, mode, declared_bytes, reserved_bytes, idle_expires_at, hard_expires_at)
         VALUES ('00000000-0000-4000-8000-00000000f102', 'put', 'local_cli', 'smoke', '00000000-0000-4000-8000-00000000f202', $1, '00000000-0000-4000-8000-00000000f003', 'smoke-p6-g4/spc', 'create', 5, 5, now() + interval '1 hour', now() + interval '1 hour')`, [src]);
      await engine.executeRaw(`INSERT INTO page_body_staging_texts(staging_id, source_id, sha256) VALUES ('00000000-0000-4000-8000-00000000f102', $1, ${sha('cc')})`, [src]);
      const shas = async (s: string) => (await engine.executeRaw<{ sha: string }>(`SELECT encode(sha256, 'hex') AS sha FROM page_segment_texts WHERE source_id = $1 ORDER BY 1`, [s])).map(r => r.sha);
      // A 15-byte budget reads two 10-byte texts (aa, cc: the manifest-named bb is not read); only aa goes, since cc is staged.
      expect(await engine.sweepPageTextsForClaims(src, '', ['secret claim'], 15)).toEqual({ last: hex('cc'), deleted: [hex('aa')] });
      expect(await shas(src)).toEqual([hex('bb'), hex('cc'), hex('dd'), hex('ee')]);
      // Resume from the cursor: dd and ee are read, ee goes.
      expect(await engine.sweepPageTextsForClaims(src, hex('cc'), ['secret claim'], 15)).toEqual({ last: hex('ee'), deleted: [hex('ee')] });
      // Nothing is left after the last sha.
      expect(await engine.sweepPageTextsForClaims(src, hex('ee'), ['secret claim'], 1000)).toEqual({ last: null, deleted: [] });
      expect(await engine.sweepPageTextsForClaims(src, '', [], 1000)).toEqual({ last: hex('dd'), deleted: [] });
      expect(await shas(src)).toEqual([hex('bb'), hex('cc'), hex('dd')]);
      expect(await shas(other)).toEqual([hex('aa')]);
    } finally {
      await engine.executeRaw(`DELETE FROM page_body_manifest WHERE source_id IN ($1, $2)`, [src, other]);
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [src, other]);
    }
  },
// end smoke: sweepPageTextsForClaims

// smoke: listOpenFactsWindow
  listOpenFactsWindow: async () => {
    // Lists one keyset window of a source's private facts that may open (ids in (after, upper], in the chosen classes, none of the exclusions applying, created before the cut), ascending by id, each with its class; excluded, other-class, out-of-window and later-created facts are left out.
    const src = 'smoke-p6-g4-lofw';
    const slug = 'smoke-p6-g4/lofw-pub';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      await engine.putPage(slug, { type: 'note', title: 'Public', compiled_truth: 'public' }, { sourceId: src });
      await engine.putPage('smoke-p6-g4/lofw-priv', { type: 'note', title: 'Private', compiled_truth: 'private', frontmatter: { visibility: 'private' } }, { sourceId: src });
      const fenced = (n: number, onSlug: string) => ({ fact: `F${n}`, row_num: n, source_markdown_slug: onSlug, source: 'smoke' });
      const facts: Array<{ fact: string; row_num?: number; source_markdown_slug?: string; source: string }> = [
        fenced(1, slug),
        { fact: 'F2', source: 'mcp:put_page' },
        fenced(3, slug),
        fenced(4, slug),
        fenced(5, 'smoke-p6-g4/lofw-priv'),
        fenced(6, 'smoke-p6-g4/lofw-gone'),
        { fact: 'F7', source_markdown_slug: slug, source: 'smoke' },
        fenced(8, slug),
        fenced(9, 'memory/members/abc'),
        { fact: 'F10', source: 'transcript:x' },
        fenced(11, slug),
      ];
      for (const f of facts) {
        if (f.row_num !== undefined && f.source_markdown_slug !== undefined) await engine.insertFacts([{ ...f, row_num: f.row_num, source_markdown_slug: f.source_markdown_slug }], { source_id: src });
        else {
          await engine.insertFact(f, { source_id: src });
          // insertFact does not store the holding page: an unfenced fact's slug is set directly.
          if (f.source_markdown_slug !== undefined) await engine.executeRaw(`UPDATE facts SET source_markdown_slug = $3 WHERE source_id = $1 AND fact = $2`, [src, f.fact, f.source_markdown_slug]);
        }
      }
      const idOf = async (n: number) => (await engine.executeRaw<{ id: number }>(`SELECT id FROM facts WHERE source_id = $1 AND fact = $2`, [src, `F${n}`]))[0].id;
      const id: Record<number, number> = {};
      for (let n = 1; n <= 11; n++) id[n] = await idOf(n);
      await engine.executeRaw(`UPDATE facts SET expired_at = now() WHERE id = $1`, [id[3]]);
      await engine.executeRaw(`UPDATE facts SET superseded_by = $2 WHERE id = $1`, [id[4], id[1]]);
      await engine.insertTrustProposal({ action: 'confirm', sourceId: src, target: { table: 'facts', id: id[8] }, before: {}, after: {}, proposer: 'smoke' });
      await engine.executeRaw(`UPDATE facts SET created_at = '2001-01-01T00:00:00Z' WHERE id = $1`, [id[11]]);
      const sel = { sourceId: src, createdBefore: '2100-01-01T00:00:00Z', ids: null };
      const all = ['fenced', 'unfenced', 'unpaged:mcp:put_page', 'unpaged:transcript:x'];
      // Eligible: 1 (fenced), 2 (unpaged), 7 (unfenced), 10 (transcript lane), 11 (fenced); expired, superseded, private page, missing page, member page and contested facts stay out.
      const everything = await engine.listOpenFactsWindow(sel, 0, null, all, 100, 30000);
      expect(everything.map(r => [r.id, r.cls])).toEqual([[id[1], 'fenced'], [id[2], 'unpaged:mcp:put_page'], [id[7], 'unfenced'], [id[10], 'unpaged:transcript:x'], [id[11], 'fenced']]);
      expect(everything[0]).toEqual({ id: id[1], row_num: 1, fact: 'F1', source_markdown_slug: slug, cls: 'fenced' });
      expect(everything[2].row_num).toBeNull();
      expect((await engine.listOpenFactsWindow(sel, 0, null, ['unfenced'], 100, 30000)).map(r => r.id)).toEqual([id[7]]);
      expect(await engine.listOpenFactsWindow(sel, 0, null, [], 100, 30000)).toEqual([]);
      expect((await engine.listOpenFactsWindow({ ...sel, ids: [id[1], id[3], id[7]] }, 0, null, all, 100, 30000)).map(r => r.id)).toEqual([id[1], id[7]]);
      expect((await engine.listOpenFactsWindow(sel, id[1], id[10], all, 100, 30000)).map(r => r.id)).toEqual([id[2], id[7], id[10]]);
      expect((await engine.listOpenFactsWindow(sel, id[2], null, all, 2, 30000)).map(r => r.id)).toEqual([id[7], id[10]]);
      expect((await engine.listOpenFactsWindow({ ...sel, createdBefore: '2002-01-01T00:00:00Z' }, 0, null, all, 100, 30000)).map(r => r.id)).toEqual([id[11]]);
      expect(await engine.listOpenFactsWindow({ ...sel, sourceId: 'default' }, 0, null, all, 100, 30000)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM trust_proposals WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM facts WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listOpenFactsWindow

// smoke: countOpenFactReasons
  countOpenFactReasons: async () => {
    // Counts a source's private facts by class and by the reason each stays private ('eligible' when none), ordered by class then reason; the cut, the id list and the source scope the count.
    const src = 'smoke-p6-g4-cofr';
    const slug = 'smoke-p6-g4/cofr-pub';
    // The 'default' source count is read before seeding: seeding another source must not change it.
    const defaultBefore = await engine.countOpenFactReasons({ sourceId: 'default', createdBefore: '2100-01-01T00:00:00Z', ids: null }, 30000);
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      await engine.putPage(slug, { type: 'note', title: 'Public', compiled_truth: 'public' }, { sourceId: src });
      await engine.putPage('smoke-p6-g4/cofr-priv', { type: 'note', title: 'Private', compiled_truth: 'private', frontmatter: { visibility: 'private' } }, { sourceId: src });
      const fenced = (n: number, onSlug: string) => ({ fact: `F${n}`, row_num: n, source_markdown_slug: onSlug, source: 'smoke' });
      const facts: Array<{ fact: string; row_num?: number; source_markdown_slug?: string; source: string }> = [
        fenced(1, slug),
        { fact: 'F2', source: 'mcp:put_page' },
        fenced(3, slug),
        fenced(4, slug),
        fenced(5, 'smoke-p6-g4/cofr-priv'),
        fenced(6, 'smoke-p6-g4/cofr-gone'),
        { fact: 'F7', source_markdown_slug: slug, source: 'smoke' },
        fenced(8, slug),
        fenced(9, 'memory/members/abc'),
        fenced(10, slug),
      ];
      for (const f of facts) {
        if (f.row_num !== undefined && f.source_markdown_slug !== undefined) await engine.insertFacts([{ ...f, row_num: f.row_num, source_markdown_slug: f.source_markdown_slug }], { source_id: src });
        else {
          await engine.insertFact(f, { source_id: src });
          // insertFact does not store the holding page: an unfenced fact's slug is set directly.
          if (f.source_markdown_slug !== undefined) await engine.executeRaw(`UPDATE facts SET source_markdown_slug = $3 WHERE source_id = $1 AND fact = $2`, [src, f.fact, f.source_markdown_slug]);
        }
      }
      const id: Record<number, number> = {};
      for (let n = 1; n <= 10; n++) id[n] = (await engine.executeRaw<{ id: number }>(`SELECT id FROM facts WHERE source_id = $1 AND fact = $2`, [src, `F${n}`]))[0].id;
      await engine.executeRaw(`UPDATE facts SET expired_at = now() WHERE id = $1`, [id[3]]);
      await engine.executeRaw(`UPDATE facts SET superseded_by = $2 WHERE id = $1`, [id[4], id[1]]);
      await engine.insertTrustProposal({ action: 'confirm', sourceId: src, target: { table: 'facts', id: id[8] }, before: {}, after: {}, proposer: 'smoke' });
      await engine.executeRaw(`SET session_replication_role = replica`);
      try {
        await engine.executeRaw(`INSERT INTO fact_purges(source_id, visibility, subject, fact_hash) VALUES ($1, 'private', '*', gbrain_fact_fingerprint('F10'))`, [src]);
      } finally {
        await engine.executeRaw(`SET session_replication_role = DEFAULT`);
      }
      await engine.executeRaw(`UPDATE facts SET created_at = '2001-01-01T00:00:00Z' WHERE id = $1`, [id[1]]);
      const sel = { sourceId: src, createdBefore: '2100-01-01T00:00:00Z', ids: null };
      expect(await engine.countOpenFactReasons(sel, 30000)).toEqual([
        { cls: 'fenced', reason: 'contested', n: 1 },
        { cls: 'fenced', reason: 'eligible', n: 1 },
        { cls: 'fenced', reason: 'expired', n: 1 },
        { cls: 'fenced', reason: 'holding_page_missing', n: 1 },
        { cls: 'fenced', reason: 'holding_page_private', n: 1 },
        { cls: 'fenced', reason: 'member_page', n: 1 },
        { cls: 'fenced', reason: 'superseded', n: 1 },
        { cls: 'fenced', reason: 'withdrawn', n: 1 },
        { cls: 'unfenced', reason: 'eligible', n: 1 },
        { cls: 'unpaged:mcp:put_page', reason: 'eligible', n: 1 },
      ]);
      expect(await engine.countOpenFactReasons({ ...sel, createdBefore: '2002-01-01T00:00:00Z' }, 30000)).toEqual([{ cls: 'fenced', reason: 'eligible', n: 1 }]);
      expect(await engine.countOpenFactReasons({ ...sel, ids: [id[3], id[7]] }, 30000)).toEqual([
        { cls: 'fenced', reason: 'expired', n: 1 }, { cls: 'unfenced', reason: 'eligible', n: 1 },
      ]);
      expect(await engine.countOpenFactReasons({ ...sel, sourceId: 'default' }, 30000)).toEqual(defaultBefore);
    } finally {
      await engine.executeRaw(`DELETE FROM fact_purges WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM trust_proposals WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM facts WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: countOpenFactReasons

// smoke: listRestorableAtoms
  listRestorableAtoms: async () => {
    // Lists, in id order, the re-extraction retirements of the given sources that an atoms-restore may bring back (origin live, not replaced by a live atom of another hash, the origin's latest retirement), each with its origin, de-prefixed hash and restore version; atomId narrows to that one atom, and a kept retirement, an unknown id or no sources read [].
    const src = 'smoke-p6-g4-lra';
    const pre = 'smoke-p6-g4/lra-';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const origins: Record<string, number> = {};
      for (const o of ['x', 'y', 'w']) origins[o] = (await engine.putPage(`${pre}origin-${o}`, { type: 'note', title: o, compiled_truth: `origin ${o}` }, { sourceId: src })).id;
      const atom = async (name: string, origin: string, hash: string, retiredAt: string | null) => {
        const page = await engine.putPage(pre + name, { type: 'atom', title: name, compiled_truth: `atom ${name}`, frontmatter: { source_slug: pre + origin, source_hash: hash } }, { sourceId: src });
        if (retiredAt) {
          await engine.createVersion(pre + name, { sourceId: src });
          await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || jsonb_build_object('retired_by', 'managed-reextract', 'retired_at', $2::text), deleted_at = now() WHERE id = $1`, [page.id, retiredAt]);
        }
        return page.id;
      };
      const older = await atom('older', 'origin-x', 'h1', '2020-01-01T00:00:00Z');
      const newer = await atom('newer', 'origin-x', 'h2', '2021-01-01T00:00:00Z');
      const replaced = await atom('replaced', 'origin-y', 'h3', '2020-01-01T00:00:00Z');
      await atom('live', 'origin-y', 'h4', null);
      const gone = await atom('gone', 'origin-missing', 'h6', '2020-01-01T00:00:00Z');
      const pending = await atom('pending', 'origin-w', 'pending:h5', '2020-01-01T00:00:00Z');
      // origin-x keeps its latest retirement only, origin-y's is replaced by a live atom, origin-missing has no live origin; the pending: prefix is stripped.
      const list = await engine.listRestorableAtoms([src], null);
      expect(list.map(r => [r.id, r.slug, r.origin, r.origin_page_id, r.hash, r.retired_at, r.origin_kind, r.source_id])).toEqual([
        [newer, `${pre}newer`, `${pre}origin-x`, origins.x, 'h2', '2021-01-01T00:00:00Z', 'page', src],
        [pending, `${pre}pending`, `${pre}origin-w`, origins.w, 'h5', '2020-01-01T00:00:00Z', 'page', src],
      ]);
      const [srcRow] = await engine.executeRaw<{ incarnation: string }>(`SELECT incarnation::text AS incarnation FROM sources WHERE id = $1`, [src]);
      const [rev] = await engine.executeRaw<{ revision: string }>(`SELECT knowledge_revision::text AS revision FROM pages WHERE id = $1`, [newer]);
      const [version] = await engine.executeRaw<{ id: number }>(`SELECT id FROM page_versions WHERE page_id = $1 AND is_deleted = false AND frontmatter->>'retired_by' IS NULL ORDER BY id DESC LIMIT 1`, [newer]);
      expect(list[0].incarnation).toBe(srcRow.incarnation);
      expect(list[0].revision).toBe(rev.revision);
      expect(list[0].version_id).toBe(version.id);
      expect(await engine.listRestorableAtoms([src], newer)).toEqual([list[0]]);
      expect(await engine.listRestorableAtoms([src], older)).toEqual([]);
      expect(await engine.listRestorableAtoms([src], replaced)).toEqual([]);
      expect(await engine.listRestorableAtoms([src], gone)).toEqual([]);
      expect(await engine.listRestorableAtoms([src], 987654329)).toEqual([]);
      expect(await engine.listRestorableAtoms([], null)).toEqual([]);
      expect(await engine.listRestorableAtoms(['default'], null)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listRestorableAtoms

// smoke: countKeptAtomRetirements
  countKeptAtomRetirements: async () => {
    // Counts the re-extraction retirements of the given sources that the restore rule keeps, by reason (origin gone, replaced by a live atom, an older generation of its origin); a restorable retirement counts under none, and no sources or another source count 0.
    const src = 'smoke-p6-g4-cka';
    const pre = 'smoke-p6-g4/cka-';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      for (const o of ['x', 'y', 'w']) await engine.putPage(`${pre}origin-${o}`, { type: 'note', title: o, compiled_truth: `origin ${o}` }, { sourceId: src });
      const atom = async (name: string, origin: string, hash: string, retiredAt: string | null) => {
        const page = await engine.putPage(pre + name, { type: 'atom', title: name, compiled_truth: `atom ${name}`, frontmatter: { source_slug: pre + origin, source_hash: hash } }, { sourceId: src });
        if (retiredAt) {
          await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || jsonb_build_object('retired_by', 'managed-reextract', 'retired_at', $2::text), deleted_at = now() WHERE id = $1`, [page.id, retiredAt]);
        }
      };
      const none = { origin_gone: 0, replaced: 0, older_generation: 0 };
      expect(await engine.countKeptAtomRetirements([src])).toEqual(none);
      await atom('older', 'origin-x', 'h1', '2020-01-01T00:00:00Z');
      expect(await engine.countKeptAtomRetirements([src])).toEqual(none);
      await atom('newer', 'origin-x', 'h2', '2021-01-01T00:00:00Z');
      expect(await engine.countKeptAtomRetirements([src])).toEqual({ ...none, older_generation: 1 });
      await atom('replaced', 'origin-y', 'h3', '2020-01-01T00:00:00Z');
      await atom('live', 'origin-y', 'h4', null);
      expect(await engine.countKeptAtomRetirements([src])).toEqual({ ...none, replaced: 1, older_generation: 1 });
      await atom('gone', 'origin-missing', 'h6', '2020-01-01T00:00:00Z');
      await atom('pending', 'origin-w', 'pending:h5', '2020-01-01T00:00:00Z');
      expect(await engine.countKeptAtomRetirements([src])).toEqual({ origin_gone: 1, replaced: 1, older_generation: 1 });
      expect(await engine.countKeptAtomRetirements([])).toEqual(none);
      expect(await engine.countKeptAtomRetirements(['default'])).toEqual(none);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: countKeptAtomRetirements

// smoke: listSymbolLanguages
  listSymbolLanguages: async () => {
    // Lists the distinct languages, in byte order, of the chunks of a source's served live pages that define the qualified symbol; chunks without a language, other symbols, other sources and unserved pages are left out.
    const src = 'smoke-p6-g4-lsl';
    const other = 'smoke-p6-g4-lsl-other';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
    try {
      const chunk = (index: number, symbol: string, language?: string) => ({ chunk_index: index, chunk_text: `body ${symbol} ${language ?? 'none'}`, chunk_source: 'fenced_code' as const, language, symbol_name: symbol, symbol_name_qualified: symbol, symbol_type: 'function' });
      const put = async (srcId: string, slug: string, chunks: ReturnType<typeof chunk>[]) => {
        const page = await engine.putPage(slug, { type: 'code', title: slug, compiled_truth: `code ${slug}` }, { sourceId: srcId });
        await engine.upsertChunks(slug, chunks, { sourceId: srcId });
        await engine.executeRaw(`UPDATE pages SET text_projection_revision = knowledge_revision WHERE id = $1`, [page.id]);
        return page.id;
      };
      await put(src, 'smoke-p6-g4/lsl-one', [chunk(0, 'Mod.Foo', 'typescript'), chunk(1, 'Mod.Bar', 'go')]);
      const second = await put(src, 'smoke-p6-g4/lsl-two', [chunk(0, 'Mod.Foo', 'python'), chunk(1, 'Mod.Foo'), chunk(2, 'Mod.Foo', 'python')]);
      await put(other, 'smoke-p6-g4/lsl-three', [chunk(0, 'Mod.Foo', 'rust')]);
      expect(await engine.listSymbolLanguages(src, 'Mod.Foo')).toEqual(['python', 'typescript']);
      expect(await engine.listSymbolLanguages(src, 'Mod.Bar')).toEqual(['go']);
      expect(await engine.listSymbolLanguages(other, 'Mod.Foo')).toEqual(['rust']);
      expect(await engine.listSymbolLanguages(src, 'Mod.Missing')).toEqual([]);
      // A page whose text projection is not current stops being served.
      await engine.executeRaw(`UPDATE pages SET text_projection_revision = NULL WHERE id = $1`, [second]);
      expect(await engine.listSymbolLanguages(src, 'Mod.Foo')).toEqual(['typescript']);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [src, other]);
    }
  },
// end smoke: listSymbolLanguages

// smoke: listSupportedChunkIds
  listSupportedChunkIds: async () => {
    // Answers, ascending by id, which of the given chunk ids are written in one of the given languages, whatever order they are asked in; unknown ids, chunks of other languages and chunks without a language are left out, and an empty id or language list reads [].
    const src = 'smoke-p6-g4-lsc';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      await engine.putPage('smoke-p6-g4/lsc', { type: 'code', title: 'Langs', compiled_truth: 'code langs' }, { sourceId: src });
      const languages: Array<string | undefined> = ['typescript', 'python', undefined, 'rust', 'python'];
      await engine.upsertChunks('smoke-p6-g4/lsc', languages.map((language, i) => ({ chunk_index: i, chunk_text: `chunk ${i}`, chunk_source: 'fenced_code' as const, language })), { sourceId: src });
      const rows = await engine.executeRaw<{ id: number; chunk_index: number }>(
        `SELECT cc.id, cc.chunk_index FROM content_chunks cc JOIN pages p ON p.id = cc.page_id WHERE p.source_id = $1 ORDER BY cc.chunk_index`, [src]);
      const id = rows.map(r => r.id);
      expect(id.length).toBe(5);
      expect(await engine.listSupportedChunkIds([id[4], id[3], id[2], id[1], id[0], 987654330], ['python', 'rust'])).toEqual([id[1], id[3], id[4]]);
      expect(await engine.listSupportedChunkIds(id, ['typescript'])).toEqual([id[0]]);
      expect(await engine.listSupportedChunkIds(id, ['go'])).toEqual([]);
      expect(await engine.listSupportedChunkIds(id, [])).toEqual([]);
      expect(await engine.listSupportedChunkIds([], ['python'])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listSupportedChunkIds

// smoke: listSymbolChunkIds
  listSymbolChunkIds: async () => {
    // Looks up chunks by qualified symbol name in page source/slug then chunk-index order, capped at 50: near_symbol reads only the first symbol, edge_targets any of them; a source id restricts to its pages and no symbols reads [].
    const src = 'smoke-p6-g4-lsci';
    const other = 'smoke-p6-g4-lsci-other';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
    try {
      const chunk = (index: number, symbol: string) => ({ chunk_index: index, chunk_text: `body ${symbol} ${index}`, chunk_source: 'fenced_code' as const, symbol_name: symbol, symbol_name_qualified: symbol, symbol_type: 'function' });
      const put = async (srcId: string, slug: string, chunks: ReturnType<typeof chunk>[]) => {
        await engine.putPage(slug, { type: 'code', title: slug, compiled_truth: `code ${slug}` }, { sourceId: srcId });
        await engine.upsertChunks(slug, chunks, { sourceId: srcId });
      };
      // The later-written page has the earlier slug, so id order and slug order differ.
      await put(src, 'smoke-p6-g4/lsci-b', [chunk(0, 'Smk.Foo'), chunk(1, 'Smk.Bar')]);
      await put(src, 'smoke-p6-g4/lsci-a', [chunk(0, 'Smk.Foo'), chunk(1, 'Smk.Foo')]);
      await put(other, 'smoke-p6-g4/lsci-c', [chunk(0, 'Smk.Foo')]);
      const at = async (srcId: string, slug: string, index: number) => (await engine.executeRaw<{ id: number }>(
        `SELECT cc.id FROM content_chunks cc JOIN pages p ON p.id = cc.page_id WHERE p.source_id = $1 AND p.slug = $2 AND cc.chunk_index = $3`, [srcId, slug, index]))[0].id;
      const a0 = await at(src, 'smoke-p6-g4/lsci-a', 0);
      const a1 = await at(src, 'smoke-p6-g4/lsci-a', 1);
      const b0 = await at(src, 'smoke-p6-g4/lsci-b', 0);
      const b1 = await at(src, 'smoke-p6-g4/lsci-b', 1);
      const c0 = await at(other, 'smoke-p6-g4/lsci-c', 0);
      expect(await engine.listSymbolChunkIds('near_symbol', ['Smk.Foo', 'Smk.Bar'], src)).toEqual([a0, a1, b0]);
      expect(await engine.listSymbolChunkIds('edge_targets', ['Smk.Foo', 'Smk.Bar'], src)).toEqual([a0, a1, b0, b1]);
      expect(await engine.listSymbolChunkIds('edge_targets', ['Smk.Bar'], src)).toEqual([b1]);
      expect(await engine.listSymbolChunkIds('edge_targets', ['Smk.Foo'])).toEqual([a0, a1, b0, c0]);
      expect(await engine.listSymbolChunkIds('near_symbol', ['Smk.Foo'], other)).toEqual([c0]);
      expect(await engine.listSymbolChunkIds('near_symbol', ['Smk.Missing'], src)).toEqual([]);
      expect(await engine.listSymbolChunkIds('near_symbol', [], src)).toEqual([]);
      expect(await engine.listSymbolChunkIds('edge_targets', [])).toEqual([]);
      // The per-hop cap is 50.
      await put(src, 'smoke-p6-g4/lsci-many', Array.from({ length: 60 }, (_, i) => chunk(i, 'Smk.Many')));
      expect((await engine.listSymbolChunkIds('edge_targets', ['Smk.Many'], src)).length).toBe(50);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [src, other]);
    }
  },
// end smoke: listSymbolChunkIds

// smoke: listWalkChunkRows
  listWalkChunkRows: async () => {
    // Hydrates the visible chunks among the given ids with their pages, in the order the ids were given; unknown ids and chunks of unserved pages return no row, and no ids reads [].
    const src = 'smoke-p6-g4-lwcr';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const pages: Record<string, number> = {};
      for (const slug of ['smoke-p6-g4/lwcr-a', 'smoke-p6-g4/lwcr-b']) {
        const page = await engine.putPage(slug, { type: 'code', title: `Title ${slug}`, compiled_truth: `code ${slug}` }, { sourceId: src });
        await engine.upsertChunks(slug, [0, 1].map(i => ({ chunk_index: i, chunk_text: `text ${slug} ${i}`, chunk_source: 'fenced_code' as const })), { sourceId: src });
        await engine.executeRaw(`UPDATE pages SET text_projection_revision = knowledge_revision WHERE id = $1`, [page.id]);
        pages[slug] = page.id;
      }
      const at = async (slug: string, index: number) => (await engine.executeRaw<{ id: number }>(
        `SELECT cc.id FROM content_chunks cc JOIN pages p ON p.id = cc.page_id WHERE p.source_id = $1 AND p.slug = $2 AND cc.chunk_index = $3`, [src, slug, index]))[0].id;
      const a0 = await at('smoke-p6-g4/lwcr-a', 0);
      const a1 = await at('smoke-p6-g4/lwcr-a', 1);
      const b0 = await at('smoke-p6-g4/lwcr-b', 0);
      const rows = await engine.listWalkChunkRows([b0, a1, 987654331, a0]);
      expect(rows.map(r => r.chunk_id)).toEqual([b0, a1, a0]);
      expect(rows[0]).toEqual({
        slug: 'smoke-p6-g4/lwcr-b', page_id: pages['smoke-p6-g4/lwcr-b'], title: 'Title smoke-p6-g4/lwcr-b', type: 'code', source_id: src,
        chunk_id: b0, chunk_index: 0, chunk_text: 'text smoke-p6-g4/lwcr-b 0', chunk_source: 'fenced_code',
      });
      expect((await engine.listWalkChunkRows([a0, b0])).map(r => r.chunk_id)).toEqual([a0, b0]);
      await engine.executeRaw(`UPDATE pages SET text_projection_revision = NULL WHERE id = $1`, [pages['smoke-p6-g4/lwcr-a']]);
      expect((await engine.listWalkChunkRows([a0, b0, a1])).map(r => r.chunk_id)).toEqual([b0]);
      expect(await engine.listWalkChunkRows([])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listWalkChunkRows

// smoke: registerPurgeRedaction
  registerPurgeRedaction: async () => {
    // Records a purge suppression (source, subject, field, purge request, field hash) unless the identical one is already recorded; a different hash, request, field or subject adds a row, and the new row starts unreleased.
    const src = 'smoke-p6-g4-rpr';
    const r1 = '00000000-0000-4000-8000-00000000a101';
    const r2 = '00000000-0000-4000-8000-00000000a102';
    const rows = async () => engine.executeRaw<{ subject_key: string; field: string; purge_request: string; field_hash: string; released_by: string | null; released_hash: string | null }>(
      `SELECT subject_key, field, purge_request::text AS purge_request, field_hash, released_by::text AS released_by, released_hash FROM belief_redactions WHERE source_id = $1 ORDER BY subject_key, field, purge_request, field_hash`, [src]);
    try {
      expect(await rows()).toEqual([]);
      const base = { sourceId: src, subjectKey: 'people/alice', field: 'title', purgeRequest: r1, fieldHash: 'hash-1' };
      await engine.registerPurgeRedaction(base);
      await engine.registerPurgeRedaction(base);
      expect(await rows()).toEqual([{ subject_key: 'people/alice', field: 'title', purge_request: r1, field_hash: 'hash-1', released_by: null, released_hash: null }]);
      await engine.registerPurgeRedaction({ ...base, fieldHash: 'hash-2' });
      await engine.registerPurgeRedaction({ ...base, purgeRequest: r2 });
      await engine.registerPurgeRedaction({ ...base, field: 'summary' });
      await engine.registerPurgeRedaction({ ...base, subjectKey: 'people/bob' });
      await engine.registerPurgeRedaction({ ...base, fieldHash: 'hash-2' });
      expect((await rows()).map(r => [r.subject_key, r.field, r.purge_request, r.field_hash])).toEqual([
        ['people/alice', 'summary', r1, 'hash-1'],
        ['people/alice', 'title', r1, 'hash-1'],
        ['people/alice', 'title', r1, 'hash-2'],
        ['people/alice', 'title', r2, 'hash-1'],
        ['people/bob', 'title', r1, 'hash-1'],
      ]);
    } finally {
      await engine.executeRaw(`DELETE FROM belief_redactions WHERE source_id = $1`, [src]);
    }
  },
// end smoke: registerPurgeRedaction

// smoke: releasePurgeRedactionsForField
  releasePurgeRedactionsForField: async () => {
    // Releases a field's suppressions on a subject to the field's current hash: every one not already released to that hash and whose redacted text is not that hash is stamped and its purge request answered; the one redacted as that hash, other fields, subjects and sources, and a repeat release change nothing.
    const src = 'smoke-p6-g4-rrf';
    const other = 'smoke-p6-g4-rrf-other';
    const [r1, r2, r3, r4] = ['a201', 'a202', 'a203', 'a204'].map(n => `00000000-0000-4000-8000-00000000${n}`);
    const release = '00000000-0000-4000-8000-00000000a2f1';
    const release2 = '00000000-0000-4000-8000-00000000a2f2';
    try {
      const add = (sourceId: string, subjectKey: string, field: string, purgeRequest: string, fieldHash: string) =>
        engine.registerPurgeRedaction({ sourceId, subjectKey, field, purgeRequest, fieldHash });
      await add(src, 'people/alice', 'title', r1, 'hash-1');
      await add(src, 'people/alice', 'title', r2, 'hash-2');
      await add(src, 'people/alice', 'summary', r3, 'hash-3');
      await add(src, 'people/bob', 'title', r4, 'hash-4');
      await add(other, 'people/alice', 'title', r4, 'hash-5');
      const target = { sourceId: src, subjectKey: 'people/alice', field: 'title' };
      expect(await engine.releasePurgeRedactionsForField({ ...target, releasedBy: release, releasedHash: 'hash-1' })).toEqual([r2]);
      expect(await engine.releasePurgeRedactionsForField({ ...target, releasedBy: release, releasedHash: 'hash-1' })).toEqual([]);
      const state = async () => engine.executeRaw<{ source_id: string; subject_key: string; field: string; purge_request: string; released_by: string | null; released_hash: string | null }>(
        `SELECT source_id, subject_key, field, purge_request::text AS purge_request, released_by::text AS released_by, released_hash FROM belief_redactions WHERE source_id IN ($1, $2) ORDER BY purge_request`, [src, other]);
      expect((await state()).map(r => [r.purge_request, r.released_by, r.released_hash])).toEqual([
        [r1, null, null], [r2, release, 'hash-1'], [r3, null, null], [r4, null, null], [r4, null, null],
      ]);
      // A later release to hash-2 takes the rows whose redacted text is not hash-2: r1, though r2 (redacted as hash-2) keeps its earlier release.
      expect(await engine.releasePurgeRedactionsForField({ ...target, releasedBy: release2, releasedHash: 'hash-2' })).toEqual([r1]);
      expect((await state()).filter(r => r.field === 'title' && r.subject_key === 'people/alice' && r.source_id === src).map(r => [r.purge_request, r.released_by, r.released_hash])).toEqual([
        [r1, release2, 'hash-2'], [r2, release, 'hash-1'],
      ]);
      expect((await state()).filter(r => r.released_by === null).length).toBe(3);
      expect(await engine.releasePurgeRedactionsForField({ ...target, sourceId: 'smoke-p6-g4-rrf-none', releasedBy: release, releasedHash: 'hash-9' })).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM belief_redactions WHERE source_id IN ($1, $2)`, [src, other]);
    }
  },
// end smoke: releasePurgeRedactionsForField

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

// smoke: listPageTimelineReceipts
  listPageTimelineReceipts: async () => {
    // Lists the add_timeline_entry receipts (and, with withDiffs, the edit_page receipts that kept a diff) of the given slugs in one source in sequence order after the cursor, capped at the limit, each with its entry text, bullet and diff; other operations, receipts without the entry or diff, other slugs and other sources are left out.
    const src = 'smoke-p6-g4-lptr';
    const other = 'smoke-p6-g4-lptr-other';
    const slugA = 'smoke-p6-g4/lptr-a';
    const slugB = 'smoke-p6-g4/lptr-b';
    const sequences: string[] = [];
    await engine.executeRaw(`SET session_replication_role = replica`);
    try {
      let n = 0;
      const receipt = async (sourceId: string, slug: string, operation: string, outcome: object) => {
        n += 1;
        const id = `00000000-0000-4000-8000-00000000c3${String(n).padStart(2, '0')}`;
        const [row] = await engine.executeRaw<{ sequence: string; id: string }>(
          `INSERT INTO persistence_requests(principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation, outcome)
           VALUES ('local_cli', 'smoke-p6-g4-lptr', $1::uuid, $2, $3, $1::uuid, $4, $5, '{}'::jsonb, 10, 7, $6::jsonb) RETURNING sequence::text AS sequence, id::text AS id`,
          [id, operation, sourceId, slug, `d-lptr-${n}`, JSON.stringify(outcome)]);
        sequences.push(row.sequence);
        return row;
      };
      const t1 = await receipt(src, slugA, 'add_timeline_entry', { entry: { summary: 'first entry', source: 'cli' }, bullet: '- first' });
      await receipt(src, slugA, 'add_timeline_entry', { note: 'no entry kept' });
      const e1 = await receipt(src, slugA, 'edit_page', { diff: '@@ -1 +1 @@\n-old\n+new', bullet: null });
      await receipt(src, slugA, 'edit_page', { note: 'no diff kept' });
      await receipt(src, slugA, 'put_page', { entry: { summary: 'not a timeline op' }, diff: 'not an edit op' });
      const t2 = await receipt(src, slugB, 'add_timeline_entry', { entry: { summary: 'second entry' } });
      await receipt(src, 'smoke-p6-g4/lptr-c', 'add_timeline_entry', { entry: { summary: 'other slug' } });
      await receipt(other, slugA, 'add_timeline_entry', { entry: { summary: 'other source' } });
      const t3 = await receipt(src, slugA, 'add_timeline_entry', { entry: { summary: 'third entry', source: 'mcp' } });
      const slugs = [slugA, slugB];
      const justTimeline = await engine.listPageTimelineReceipts(src, slugs, 100, '0', false);
      expect(justTimeline.map(r => [r.id, r.summary])).toEqual([[t1.id, 'first entry'], [t2.id, 'second entry'], [t3.id, 'third entry']]);
      expect(justTimeline[0]).toEqual({ id: t1.id, principal_kind: 'local_cli', principal_id: 'smoke-p6-g4-lptr', sequence: t1.sequence, summary: 'first entry', source: 'cli', bullet: '- first', diff: null });
      expect(justTimeline[1]).toMatchObject({ source: null, bullet: null, diff: null });
      const withDiffs = await engine.listPageTimelineReceipts(src, slugs, 100, '0', true);
      expect(withDiffs.map(r => r.id)).toEqual([t1.id, e1.id, t2.id, t3.id]);
      expect(withDiffs[1]).toMatchObject({ summary: null, source: null, diff: '@@ -1 +1 @@\n-old\n+new' });
      expect((await engine.listPageTimelineReceipts(src, [slugA], 100, '0', true)).map(r => r.id)).toEqual([t1.id, e1.id, t3.id]);
      expect((await engine.listPageTimelineReceipts(src, slugs, 100, t1.sequence, true)).map(r => r.id)).toEqual([e1.id, t2.id, t3.id]);
      expect((await engine.listPageTimelineReceipts(src, slugs, 2, t1.sequence, true)).map(r => r.id)).toEqual([e1.id, t2.id]);
      expect(await engine.listPageTimelineReceipts(src, slugs, 100, t3.sequence, true)).toEqual([]);
      expect(await engine.listPageTimelineReceipts(src, [], 100, '0', true)).toEqual([]);
      expect(await engine.listPageTimelineReceipts('default', slugs, 100, '0', true)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_requests WHERE source_id IN ($1, $2)`, [src, other]);
      await engine.executeRaw(`SET session_replication_role = DEFAULT`);
    }
  },
// end smoke: listPageTimelineReceipts
