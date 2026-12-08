// smoke-format: verbatim
// smoke: blankPurgeCoreEditNotices
  blankPurgeCoreEditNotices: async () => {
    // Blanks base_text only on this source's notices whose text quotes the lowered fact, and returns how many it blanked.
    const src = 'smoke-p6-g3-blank-notices';
    const other = 'smoke-p6-g3-blank-notices-other';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
    try {
      await engine.executeRaw(
        `INSERT INTO core_edit_notices(source_id, slug, actor, base_text) VALUES
           ($1, 'smoke-p6-g3/a', 'smoke', 'Contains the SMOKE-P6-G3 claim here'),
           ($1, 'smoke-p6-g3/b', 'smoke', 'Unrelated text'),
           ($2, 'smoke-p6-g3/c', 'smoke', 'Contains the SMOKE-P6-G3 claim here')`, [src, other]);
      expect(await engine.blankPurgeCoreEditNotices(src, 'no such claim anywhere')).toBe(0);
      expect(await engine.blankPurgeCoreEditNotices(src, 'smoke-p6-g3 claim')).toBe(1);
      const rows = await engine.executeRaw<{ slug: string; base_text: string | null }>(
        `SELECT slug, base_text FROM core_edit_notices WHERE source_id IN ($1, $2) ORDER BY slug`, [src, other]);
      expect(rows.map((r) => [r.slug, r.base_text === null])).toEqual([
        ['smoke-p6-g3/a', true], ['smoke-p6-g3/b', false], ['smoke-p6-g3/c', false]]);
    } finally {
      await engine.executeRaw(`DELETE FROM core_edit_notices WHERE source_id IN ($1, $2)`, [src, other]);
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [src, other]);
    }
  },
// end smoke: blankPurgeCoreEditNotices
// smoke: claimCoalescedGitEffects
  claimCoalescedGitEffects: async () => {
    // Claims up to the limit of a worktree's ready single-file git effects for its owning host, earliest due first, each running under a fresh token stamped with the owner; grouped, scanning and versioned effects, effects not yet due and settled ones are left, and another host or an unowned worktree claims nothing.
    const src = 'smoke-p6-g6-src-cge';
    const hostId = '00000000-0000-4000-8000-0000000006c2';
    const worktreeId = '00000000-0000-4000-8000-0000000006c3';
    const wrongHost = '00000000-0000-4000-8000-0000000006c4';
    const ownerJson = JSON.stringify({ pid: 4242, nonce: 'smoke-p6-g6', start: 'now' });
    try {
      await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
      await engine.executeRaw('INSERT INTO persistence_worktrees (id, owner_host_id) VALUES ($1, $2)', [worktreeId, hostId]);
      const request = async () => (await engine.executeRaw<{ id: string }>(`INSERT INTO persistence_requests (principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, worktree_id, digest, authority, intent_bytes, terminal_reservation)
        SELECT 'local_cli', 'smoke', gen_random_uuid(), 'put_page', id, incarnation, 'smoke-p6-g6/cge', $2, 'd', '{}'::jsonb, 0, 0 FROM sources WHERE id = $1 RETURNING id`, [src, worktreeId]))[0]!.id;
      const effect = async (data: string, state: string, minutesAgo: number) => Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO persistence_effects (request_id, kind, data, source_id, source_incarnation, worktree_id, state, next_attempt_at)
         SELECT $1, 'git', $2::text::jsonb, id, incarnation, $3, $4, now() - ($5 || ' minutes')::interval FROM sources WHERE id = $6 RETURNING id`,
        [await request(), data, worktreeId, state, String(minutesAgo), src]))[0]!.id);
      const first = await effect('{"relative_path":"a.md"}', 'queued', 3);
      const second = await effect('{"relative_path":"b.md"}', 'queued', 2);
      await effect('{"relative_path":"c.md","targets":[]}', 'queued', 5);
      await effect('{"relative_path":"d.md","source_scan":true}', 'queued', 5);
      await effect('{"relative_path":"e.md","version":1}', 'queued', 5);
      await effect('{"relative_path":"f.md"}', 'committed', 5);
      await effect('{"relative_path":"g.md"}', 'queued', -10);
      const claim = (limit: number, host = hostId) => engine.claimCoalescedGitEffects<{ id: string; state: string; attempts: number; execution_token: string | null; claim_owner: { token: string; owner: unknown } }>(
        { hostId: host, worktreeId, limit, deadOwners: [], ownerJson });
      expect(await claim(5, wrongHost)).toEqual([]);
      const one = await claim(1);
      expect(one.map((r) => Number(r.id))).toEqual([first]);
      expect(one[0]).toMatchObject({ state: 'running', attempts: 1 });
      expect(one[0]!.execution_token).toMatch(/^[0-9a-f-]{36}$/);
      expect(one[0]!.claim_owner).toEqual({ token: one[0]!.execution_token!, owner: { pid: 4242, nonce: 'smoke-p6-g6', start: 'now' } });
      expect((await claim(5)).map((r) => Number(r.id))).toEqual([second]);
      expect(await claim(5)).toEqual([]);
      await expect(engine.claimCoalescedGitEffects({ hostId: 'not-a-uuid', worktreeId, limit: 1, deadOwners: [], ownerJson })).rejects.toThrow();
    } finally {
      await engine.executeRaw('DELETE FROM persistence_effects WHERE worktree_id = $1', [worktreeId]);
      await engine.executeRaw('DELETE FROM persistence_requests WHERE worktree_id = $1', [worktreeId]);
      await engine.executeRaw('DELETE FROM persistence_worktrees WHERE id = $1', [worktreeId]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: claimCoalescedGitEffects
// smoke: continueDerivationSweep
  continueDerivationSweep: async () => {
    // A source with no purge record sweeps nothing; a purge record deletes only the derivations that restate the purged claim and is then removed.
    const src = 'smoke-p6-g1-sweep';
    const req = '66666666-6666-4666-8666-666666666601';
    const lim = { batchRows: 10, totalMs: 5000, statementMs: 5000, inlineMs: 1000, finalizeWaitMs: 500 };
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      expect(await engine.continueDerivationSweep(src, {}, lim)).toEqual({ deleted: 0, work: [] });
      const pageId = Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO pages(source_id, slug, type, title, compiled_truth) VALUES ($1, 'smoke-p6-g1/sweep', 'note', 't', 'x') RETURNING id`, [src]))[0].id);
      const zero = '00'.repeat(32);
      await engine.executeRaw(
        `INSERT INTO page_segment_derivations(page_id, pipeline, occurrence_id, pipeline_version, segment_sha256, context_hash, state, output)
         VALUES ($1, 'links', 1, 1, decode($2, 'hex'), decode($2, 'hex'), 'done', '{"text":"Alice plays oboe daily"}'::jsonb),
                ($1, 'links', 2, 1, decode($2, 'hex'), decode($2, 'hex'), 'done', '{"text":"bob plays tuba"}'::jsonb)`, [pageId, zero]);
      const forms = await engine.listDerivationClaimForms(['alice plays oboe']);
      const needles = forms.map((f: string) => ` ${f} `);
      const patterns = forms.map((f: string) => '%' + f.split(' ').join('%') + '%');
      await engine.executeRaw(
        `INSERT INTO page_segment_derivation_purges(request_id, source_id, needles, patterns, page_ids) VALUES ($1, $2, $3::text[], $4::text[], $5::int[])`,
        [req, src, needles, patterns, [pageId]]);
      const swept = await engine.continueDerivationSweep(src, { first: req }, lim);
      expect(swept.deleted).toBe(1);
      expect(swept.work).toEqual([{ pageId, scanned: 2, normalized: 1, deleted: 1 }]);
      const left = await engine.executeRaw<{ occurrence_id: string }>(`SELECT occurrence_id::text FROM page_segment_derivations WHERE page_id = $1`, [pageId]);
      expect(left.map((r) => r.occurrence_id)).toEqual(['2']);
      expect(await engine.executeRaw(`SELECT 1 FROM page_segment_derivation_purges WHERE request_id = $1`, [req])).toHaveLength(0);
    } finally {
      await engine.executeRaw(`DELETE FROM page_segment_derivation_purges WHERE request_id = $1`, [req]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: continueDerivationSweep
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
// smoke: countBrainLivePages
  countBrainLivePages: async () => {
    // The count is every page that is not soft-deleted: a new page adds one, a soft delete takes it away again.
    const src = 'smoke-p6-g1-live';
    const live = async () => Number((await engine.executeRaw<{ n: string }>(`SELECT count(*)::text AS n FROM pages WHERE deleted_at IS NULL`))[0].n);
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const before = (await engine.countBrainLivePages())!;
      expect(before).toBe(await live());
      await engine.executeRaw(`INSERT INTO pages(source_id, slug, type, title, compiled_truth) VALUES ($1, 'smoke-p6-g1/live', 'note', 't', 'x')`, [src]);
      expect(await engine.countBrainLivePages()).toBe(before + 1);
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE source_id = $1`, [src]);
      expect(await engine.countBrainLivePages()).toBe(before);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: countBrainLivePages
// smoke: countConversationPipelinePages
  countConversationPipelinePages: async () => {
    // Counts live pages of the given types whose slug matches none of the LIKE patterns; soft-deleted pages and other types are not counted, and an empty type list counts 0.
    const type = 'smoke-p6-g3-conv';
    try {
      await engine.putPage('smoke-p6-g3/conv/a', { type, title: 'Smoke conv a', compiled_truth: 'a' });
      await engine.putPage('smoke-p6-g3/conv/b', { type, title: 'Smoke conv b', compiled_truth: 'b' });
      await engine.putPage('smoke-p6-g3/other/c', { type, title: 'Smoke conv c', compiled_truth: 'c' });
      await engine.putPage('smoke-p6-g3/other/d', { type, title: 'Smoke conv d', compiled_truth: 'd' });
      await engine.putPage('smoke-p6-g3/other/e', { type: 'note', title: 'Smoke conv e', compiled_truth: 'e' });
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE slug = 'smoke-p6-g3/other/d'`);
      expect(await engine.countConversationPipelinePages([type], ['smoke-p6-g3/conv/%'])).toBe(1);
      expect(await engine.countConversationPipelinePages([type], ['smoke-p6-g3/conv/%', 'smoke-p6-g3/other/%'])).toBe(0);
      expect(await engine.countConversationPipelinePages([type], ['no-match/%'])).toBe(3);
      expect(await engine.countConversationPipelinePages([], ['no-match/%'])).toBe(0);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE slug LIKE 'smoke-p6-g3/conv/%' OR slug LIKE 'smoke-p6-g3/other/%'`);
    }
  },
// end smoke: countConversationPipelinePages
// smoke: countCredentialProjectionPending
  countCredentialProjectionPending: async () => {
    // Counts live pages whose text projection is behind and whose body holds a private-key block; an ordinary page, a current projection and an unknown source count nothing.
    const src = 'smoke-p6-g2-credential';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const key = await engine.putPage('smoke/p6-g2/with-key', {
        type: 'note', title: 'Key', compiled_truth: 'smoke only\n-----BEGIN PRIVATE KEY-----\nnot a real key\n-----END PRIVATE KEY-----',
      }, { sourceId: src });
      await engine.putPage('smoke/p6-g2/no-key', { type: 'note', title: 'Plain', compiled_truth: 'nothing secret.' }, { sourceId: src });
      await engine.executeRaw(`UPDATE pages SET text_projection_revision = NULL WHERE source_id = $1`, [src]);
      expect(await engine.countCredentialProjectionPending([src])).toEqual({ rebuildable: 1, kept: 0 });
      expect(await engine.countCredentialProjectionPending(['smoke-p6-g2-no-such-source'])).toEqual({ rebuildable: 0, kept: 0 });
      await engine.executeRaw(`UPDATE pages SET text_projection_revision = knowledge_revision WHERE id = $1`, [key.id]);
      expect(await engine.countCredentialProjectionPending([src])).toEqual({ rebuildable: 0, kept: 0 });
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: countCredentialProjectionPending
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
// smoke: countLegacyUnknownBySource
  countLegacyUnknownBySource: async () => {
    // Per source sums the unknown-tier rows of live pages, facts, takes and timeline entries whose id is within each table's ceiling (null ceilings admit all), narrowed by source ids.
    const src = 'smoke-p6-g3-legacy';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const page = await engine.putPage('smoke-p6-g3/legacy', { type: 'note', title: 'Smoke legacy', compiled_truth: 'l' }, { sourceId: src });
      const a = await engine.insertFact({ fact: 'smoke-p6-g3 legacy a', source: 'smoke-p6-g3', entity_slug: 'smoke-p6-g3/e' }, { source_id: src });
      const b = await engine.insertFact({ fact: 'smoke-p6-g3 legacy b', source: 'smoke-p6-g3', entity_slug: 'smoke-p6-g3/e' }, { source_id: src });
      const c = await engine.insertFact({ fact: 'smoke-p6-g3 legacy c', source: 'smoke-p6-g3', entity_slug: 'smoke-p6-g3/e' }, { source_id: src });
      // Rows written without a declared writer land at 'unknown'; the guard only allows lowering, so lower one fact out of the count.
      await engine.executeRaw(`INSERT INTO takes(page_id, row_num, claim, kind, holder) VALUES ($1, 1, 'smoke-p6-g3 take', 'take', 'world')`, [page.id]);
      await engine.executeRaw(`INSERT INTO timeline_entries(page_id, date, summary) VALUES ($1, '2026-01-01', 'smoke legacy')`, [page.id]);
      await engine.executeRaw(`UPDATE facts SET trust_tier = 'external_untrusted' WHERE id = $1`, [c.id]);
      expect(a.id).not.toBe(b.id);
      const maxId = async (table: string) => (await engine.executeRaw<{ m: number }>(`SELECT max(id)::int AS m FROM ${table}`))[0]!.m;
      const zero = { pages: 0, facts: 0, takes: 0, timeline_entries: 0 };
      expect(await engine.countLegacyUnknownBySource(null, [src])).toEqual([{ source_id: src, n: 5 }]);
      expect(await engine.countLegacyUnknownBySource(zero, [src])).toEqual([]);
      expect(await engine.countLegacyUnknownBySource({ ...zero, facts: await maxId('facts') }, [src])).toEqual([{ source_id: src, n: 2 }]);
      expect(await engine.countLegacyUnknownBySource({ ...zero, pages: await maxId('pages') }, [src])).toEqual([{ source_id: src, n: 1 }]);
      expect(await engine.countLegacyUnknownBySource(null, ['smoke-p6-g3-legacy-no-such-source'])).toEqual([]);
      expect((await engine.countLegacyUnknownBySource(null)).find((r) => r.source_id === src)).toEqual({ source_id: src, n: 5 });
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: countLegacyUnknownBySource
// smoke: countLivePagesAtPathPrefix
  countLivePagesAtPathPrefix: async () => {
    // Counts the live pages whose source_path starts with the prefix, in any source, and skips soft-deleted ones; an unmatched prefix gives 0.
    const [srcA, srcB] = ['smoke-p6-g3-pfx-a', 'smoke-p6-g3-pfx-b'];
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [srcA, srcB]);
    try {
      await engine.putPage('smoke-p6-g3/pfx-one', { type: 'note', title: 'Smoke pfx one', compiled_truth: 'p', source_path: 'smoke-p6-g3-pfx/in/one.md' }, { sourceId: srcA });
      await engine.putPage('smoke-p6-g3/pfx-two', { type: 'note', title: 'Smoke pfx two', compiled_truth: 'p', source_path: 'smoke-p6-g3-pfx/in/two.md' }, { sourceId: srcB });
      await engine.putPage('smoke-p6-g3/pfx-out', { type: 'note', title: 'Smoke pfx out', compiled_truth: 'p', source_path: 'smoke-p6-g3-pfx/out/three.md' }, { sourceId: srcA });
      await engine.putPage('smoke-p6-g3/pfx-gone', { type: 'note', title: 'Smoke pfx gone', compiled_truth: 'p', source_path: 'smoke-p6-g3-pfx/in/gone.md' }, { sourceId: srcA });
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE source_id = $1 AND slug = 'smoke-p6-g3/pfx-gone'`, [srcA]);
      expect(await engine.countLivePagesAtPathPrefix('smoke-p6-g3-pfx/in/')).toBe(2);
      expect(await engine.countLivePagesAtPathPrefix('smoke-p6-g3-pfx/')).toBe(3);
      expect(await engine.countLivePagesAtPathPrefix('smoke-p6-g3-pfx/in/one')).toBe(1);
      expect(await engine.countLivePagesAtPathPrefix('smoke-p6-g3-pfx-nothing/')).toBe(0);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [srcA, srcB]);
    }
  },
// end smoke: countLivePagesAtPathPrefix
// smoke: countLiveSegmentedPages
  countLiveSegmentedPages: async () => {
    // Counts live segmented pages (soft-deleted and inline ones excluded); with projectionPending only those whose text projection lags the knowledge revision.
    const slugs = ['smoke-p6-g3/seg-pending', 'smoke-p6-g3/seg-current', 'smoke-p6-g3/seg-deleted', 'smoke-p6-g3/seg-inline'];
    const before = [await engine.countLiveSegmentedPages(), await engine.countLiveSegmentedPages({ projectionPending: true })];
    try {
      for (const slug of slugs) await engine.putPage(slug, { type: 'note', title: `Smoke ${slug}`, compiled_truth: 'abc' });
      await engine.executeRaw(
        `UPDATE pages SET body_storage = 'segmented', compiled_truth = NULL, timeline = NULL, body_bytes = 3, body_generation = 1
          WHERE slug IN ($1, $2, $3)`, slugs.slice(0, 3));
      await engine.executeRaw(`UPDATE pages SET text_projection_revision = knowledge_revision WHERE slug = $1`, [slugs[1]]);
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE slug = $1`, [slugs[2]]);
      expect(await engine.countLiveSegmentedPages()).toBe(before[0]! + 2);
      expect(await engine.countLiveSegmentedPages({ projectionPending: true })).toBe(before[1]! + 1);
      expect(await engine.countLiveSegmentedPages({ projectionPending: false })).toBe(before[0]! + 2);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE slug = ANY($1::text[])`, [slugs]);
    }
    expect(await engine.countLiveSegmentedPages()).toBe(before[0]);
  },
// end smoke: countLiveSegmentedPages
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
// smoke: countSafeIndexPending
  countSafeIndexPending: async () => {
    // Counts live pages chunked below the safe-chunk fence in unarchived sources, split into rebuildable and kept; a current page, an unknown source and an archived source count nothing.
    const src = 'smoke-p6-g2-safe-index';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const old = await engine.putPage('smoke/p6-g2/old-chunker', { type: 'note', title: 'Old', compiled_truth: 'old chunker.' }, { sourceId: src });
      const fresh = await engine.putPage('smoke/p6-g2/new-chunker', { type: 'note', title: 'New', compiled_truth: 'new chunker.' }, { sourceId: src });
      await engine.executeRaw(`UPDATE pages SET chunker_version = 3 WHERE id = $1`, [old.id]);
      await engine.executeRaw(`UPDATE pages SET chunker_version = 4 WHERE id = $1`, [fresh.id]);
      expect(await engine.countSafeIndexPending([src])).toEqual({ rebuildable: 1, kept: 0 });
      expect(await engine.countSafeIndexPending(['smoke-p6-g2-no-such-source'])).toEqual({ rebuildable: 0, kept: 0 });
      expect((await engine.countSafeIndexPending()).rebuildable).toBeGreaterThanOrEqual(1);
      await engine.executeRaw(`UPDATE sources SET archived = true WHERE id = $1`, [src]);
      expect(await engine.countSafeIndexPending([src])).toEqual({ rebuildable: 0, kept: 0 });
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: countSafeIndexPending
// smoke: countWaitingJobs
  countWaitingJobs: async () => {
    // Counts the waiting jobs, and with the flag set leaves out the facts-absorb ones; an active job is never counted.
    try {
      const all = await engine.countWaitingJobs(false);
      const workers = await engine.countWaitingJobs(true);
      await engine.executeRaw(
        `INSERT INTO minion_jobs(name, queue, status, submission_authority) VALUES
           ('smoke-p6-g2-job', 'smoke-p6-g2-queue', 'waiting', '{}'::jsonb), ('smoke-p6-g2-job', 'smoke-p6-g2-queue', 'waiting', '{}'::jsonb),
           ('facts-absorb', 'smoke-p6-g2-queue', 'waiting', '{}'::jsonb), ('smoke-p6-g2-job', 'smoke-p6-g2-queue', 'active', '{}'::jsonb)`);
      expect(await engine.countWaitingJobs(false)).toBe(all + 3);
      expect(await engine.countWaitingJobs(true)).toBe(workers + 2);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = 'smoke-p6-g2-queue'`);
    }
  },
// end smoke: countWaitingJobs
// smoke: deleteAccessGroup
  deleteAccessGroup: async () => {
    // Deletes the group and its memberships (cascade) but not the member rows; deleting an absent group changes nothing and does not throw.
    const group = 'smoke-p6-g3-grp-del';
    const keep = 'smoke-p6-g3-grp-keep';
    const [m1, m2] = ['smoke-p6-g3-del-m1', 'smoke-p6-g3-del-m2'];
    try {
      await engine.executeRaw(`INSERT INTO access_members(id, kind) VALUES ($1, 'person'), ($2, 'person')`, [m1, m2]);
      await engine.executeRaw(`INSERT INTO access_groups(id) VALUES ($1), ($2)`, [group, keep]);
      await engine.executeRaw(`INSERT INTO access_group_members(group_id, member_id) VALUES ($1, $3), ($1, $4), ($2, $3)`, [group, keep, m1, m2]);
      await engine.deleteAccessGroup(group);
      const groups = await engine.executeRaw<{ id: string }>(`SELECT id FROM access_groups WHERE id IN ($1, $2)`, [group, keep]);
      expect(groups.map((g) => g.id)).toEqual([keep]);
      const links = await engine.executeRaw<{ group_id: string; member_id: string }>(
        `SELECT group_id, member_id FROM access_group_members WHERE member_id IN ($1, $2) ORDER BY group_id, member_id`, [m1, m2]);
      expect(links).toEqual([{ group_id: keep, member_id: m1 }]);
      const members = await engine.executeRaw(`SELECT id FROM access_members WHERE id IN ($1, $2)`, [m1, m2]);
      expect(members).toHaveLength(2);
      await engine.deleteAccessGroup('smoke-p6-g3-grp-absent');
    } finally {
      await engine.executeRaw(`DELETE FROM access_groups WHERE id IN ($1, $2)`, [group, keep]);
      await engine.executeRaw(`DELETE FROM access_members WHERE id IN ($1, $2)`, [m1, m2]);
    }
  },
// end smoke: deleteAccessGroup
// smoke: deleteOpCheckpointPaths
  deleteOpCheckpointPaths: async () => {
    // Deletes only the path rows of one (op, fingerprint) checkpoint, leaving its parent row and every other checkpoint's paths; a checkpoint with no paths is a no-op.
    const op = 'smoke-p6-g5-paths-op';
    try {
      for (const fingerprint of ['fp-one', 'fp-two']) {
        await engine.executeRaw(`INSERT INTO op_checkpoints(op, fingerprint, completed_keys) VALUES ($1, $2, '[]'::jsonb)`, [op, fingerprint]);
      }
      await engine.executeRaw(`INSERT INTO op_checkpoint_paths(op, fingerprint, path) VALUES ($1, 'fp-one', 'a.md'), ($1, 'fp-one', 'b.md'), ($1, 'fp-two', 'c.md')`, [op]);
      const paths = async () => (await engine.executeRaw<{ fingerprint: string; path: string }>(`SELECT fingerprint, path FROM op_checkpoint_paths WHERE op = $1 ORDER BY fingerprint, path`, [op])).map((r) => `${r.fingerprint}:${r.path}`);
      expect(await engine.deleteOpCheckpointPaths(op, 'fp-none')).toBeUndefined();
      expect(await paths()).toEqual(['fp-one:a.md', 'fp-one:b.md', 'fp-two:c.md']);
      await engine.deleteOpCheckpointPaths(op, 'fp-one');
      expect(await paths()).toEqual(['fp-two:c.md']);
      const parents = await engine.executeRaw<{ fingerprint: string }>(`SELECT fingerprint FROM op_checkpoints WHERE op = $1 ORDER BY fingerprint`, [op]);
      expect(parents.map((r) => r.fingerprint)).toEqual(['fp-one', 'fp-two']);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = $1`, [op]);
    }
  },
// end smoke: deleteOpCheckpointPaths
// smoke: deleteOriginHoldRows
  deleteOriginHoldRows: async () => {
    // Removes only the records of the named op for the listed pages and counts them; the other op's record for the same page, other pages and an empty list stay.
    const ids = [2147000101, 2147000102, 2147000103];
    const fp = ids.map(String);
    try {
      for (const op of ['derived-origin-park', 'owed-page-purge']) {
        for (const f of fp) await engine.executeRaw(`INSERT INTO op_checkpoints (op, fingerprint, completed_keys) VALUES ($1, $2, '[{}]'::jsonb)`, [op, f]);
      }
      const rows = async () => (await engine.executeRaw<{ op: string; fingerprint: string }>(
        'SELECT op, fingerprint FROM op_checkpoints WHERE fingerprint = ANY($1::text[]) ORDER BY op, fingerprint', [fp])).map((r) => `${r.op}:${r.fingerprint}`);
      expect(await engine.deleteOriginHoldRows('owed-page-purge', [])).toBe(0);
      expect(await engine.deleteOriginHoldRows('owed-page-purge', [ids[0]!, ids[1]!, 2147000199])).toBe(2);
      expect(await rows()).toEqual([
        ...fp.map((f) => `derived-origin-park:${f}`),
        `owed-page-purge:${fp[2]}`,
      ]);
      expect(await engine.deleteOriginHoldRows('derived-origin-park', ids)).toBe(3);
      expect(await rows()).toEqual([`owed-page-purge:${fp[2]}`]);
    } finally {
      await engine.executeRaw('DELETE FROM op_checkpoints WHERE fingerprint = ANY($1::text[])', [fp]);
    }
  },
// end smoke: deleteOriginHoldRows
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
// smoke: deletePurgeOpenLoops
  deletePurgeOpenLoops: async () => {
    // Deletes only the source's open loops that sit on the named facts and returns how many; an empty id list deletes none.
    const src = 'smoke-p6-g3-purge-loops';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const a = await engine.insertFact({ fact: 'smoke-p6-g3 loop fact a', source: 'smoke-p6-g3', entity_slug: 'smoke-p6-g3/e' }, { source_id: src });
      const b = await engine.insertFact({ fact: 'smoke-p6-g3 loop fact b', source: 'smoke-p6-g3', entity_slug: 'smoke-p6-g3/e' }, { source_id: src });
      for (const [key, id] of [['k-a', a.id], ['k-b', b.id]] as const) {
        await engine.executeRaw(
          `INSERT INTO open_loops(source_id, dedup_key, loop_type, summary, detector, fact_id) VALUES ($1, $2, 'decision_pending', 'smoke', 'manual', $3)`,
          [src, key, id]);
      }
      expect(await engine.deletePurgeOpenLoops(src, [])).toBe(0);
      expect(await engine.deletePurgeOpenLoops('smoke-p6-g3-no-such-source', [a.id])).toBe(0);
      expect(await engine.deletePurgeOpenLoops(src, [a.id])).toBe(1);
      const left = await engine.executeRaw<{ dedup_key: string }>(`SELECT dedup_key FROM open_loops WHERE source_id = $1`, [src]);
      expect(left.map((r) => r.dedup_key)).toEqual(['k-b']);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: deletePurgeOpenLoops
// smoke: deletePurgeTrustProposals
  deletePurgeTrustProposals: async () => {
    // Deletes the source's trust proposals whose target or related row is a named fact or take, and returns how many; the rest stay.
    const src = 'smoke-p6-g3-purge-trust';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      await engine.executeRaw(
        `INSERT INTO trust_proposals(action, source_id, target_table, target_id, related_table, related_id, proposer) VALUES
           ('forget', $1, 'facts', 910001, NULL, NULL, 'smoke'),
           ('forget', $1, 'timeline_entries', 5, 'facts', 910001, 'smoke'),
           ('forget', $1, 'takes', 910002, NULL, NULL, 'smoke'),
           ('forget', $1, 'facts', 910003, NULL, NULL, 'smoke')`, [src]);
      expect(await engine.deletePurgeTrustProposals(src, [], [])).toBe(0);
      // Fact 910001 is the target of one row and the related row of another; take 910002 is the target of a third.
      expect(await engine.deletePurgeTrustProposals(src, [910001], [])).toBe(2);
      expect(await engine.deletePurgeTrustProposals(src, [], [910002])).toBe(1);
      const left = await engine.executeRaw<{ target_id: string }>(`SELECT target_id FROM trust_proposals WHERE source_id = $1`, [src]);
      expect(left.map((r) => Number(r.target_id))).toEqual([910003]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: deletePurgeTrustProposals
// smoke: deletePurgeWriteGateHolds
  deletePurgeWriteGateHolds: async () => {
    // Deletes the source's held writes whose fact or claim text has the fingerprint and returns their ids as text; a held write of another claim stays.
    const src = 'smoke-p6-g3-purge-holds';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const [hash] = await engine.executeRaw<{ h: string }>(`SELECT gbrain_fact_fingerprint('smoke-p6-g3 held claim') AS h`);
      const ins = async (payload: Record<string, string>, fp: string) => (await engine.executeRaw<{ id: string }>(
        `INSERT INTO write_gate_holds(kind, source_id, fingerprint, detector_version, tier, payload) VALUES ('fact', $1, $2, 1, 'smoke', $3::jsonb) RETURNING id::text AS id`,
        [src, fp, JSON.stringify(payload)]))[0]!.id;
      const viaFact = await ins({ fact: 'smoke-p6-g3 held claim' }, 'smoke-p6-g3-fp-1');
      const viaClaim = await ins({ claim: 'smoke-p6-g3 held claim' }, 'smoke-p6-g3-fp-2');
      const keep = await ins({ fact: 'smoke-p6-g3 some other claim' }, 'smoke-p6-g3-fp-3');
      expect(await engine.deletePurgeWriteGateHolds(src, 'smoke-p6-g3-no-such-hash')).toEqual([]);
      const gone = await engine.deletePurgeWriteGateHolds(src, hash!.h);
      expect([...gone].sort()).toEqual([viaFact, viaClaim].sort());
      const left = await engine.executeRaw<{ id: string }>(`SELECT id::text AS id FROM write_gate_holds WHERE source_id = $1`, [src]);
      expect(left.map((r) => r.id)).toEqual([keep]);
    } finally {
      await engine.executeRaw(`DELETE FROM write_gate_holds WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: deletePurgeWriteGateHolds
// smoke: deletePurgeWriteGateReceipts
  deletePurgeWriteGateReceipts: async () => {
    // Deletes the gate receipts that name a listed fact, take or held write (ids as text) and returns how many; other receipts stay.
    const tag = 'smoke-p6-g3-receipt';
    try {
      await engine.executeRaw(
        `INSERT INTO write_gate_receipts(target_table, target_id, content_hash, tier, detector_version, verdict) VALUES
           ('facts', '${tag}-f1', 'h1', 'smoke', 1, 'flag'),
           ('takes', '${tag}-t1', 'h2', 'smoke', 1, 'flag'),
           ('write_gate_holds', '${tag}-h1', 'h3', 'smoke', 1, 'quarantine'),
           ('facts', '${tag}-keep', 'h4', 'smoke', 1, 'flag'),
           ('takes', '${tag}-f1', 'h5', 'smoke', 1, 'flag')`);
      expect(await engine.deletePurgeWriteGateReceipts([], [], [])).toBe(0);
      // The table qualifier matters: a takes receipt whose id equals a listed fact id is not deleted by the fact list.
      expect(await engine.deletePurgeWriteGateReceipts([`${tag}-f1`], [], [])).toBe(1);
      expect(await engine.deletePurgeWriteGateReceipts([], [`${tag}-t1`], [`${tag}-h1`])).toBe(2);
      const left = await engine.executeRaw<{ target_table: string; target_id: string }>(
        `SELECT target_table, target_id FROM write_gate_receipts WHERE target_id LIKE '${tag}-%' ORDER BY target_id`);
      expect(left.map((r) => `${r.target_table}:${r.target_id}`)).toEqual([`takes:${tag}-f1`, `facts:${tag}-keep`]);
    } finally {
      await engine.executeRaw(`DELETE FROM write_gate_receipts WHERE target_id LIKE '${tag}-%'`);
    }
  },
// end smoke: deletePurgeWriteGateReceipts
// smoke: deletePurgedChunks
  deletePurgedChunks: async () => {
    // Deletes every chunk of the named pages and returns how many pages lost chunks (a chunkless page counts 0); chunks of other pages stay.
    const slug = 'smoke-p6-g3/purge-chunks';
    const bare = 'smoke-p6-g3/purge-chunks-bare';
    try {
      const page = await engine.putPage(slug, { type: 'note', title: 'Smoke purge chunks', compiled_truth: 'smoke purge chunk body.' });
      const bareP = await engine.putPage(bare, { type: 'note', title: 'Smoke bare', compiled_truth: 'smoke bare body.' });
      await engine.upsertChunks(slug, [{ chunk_index: 0, chunk_text: 'smoke purge chunk body.', chunk_source: 'compiled_truth', token_count: 4 }]);
      const count = async (id: number) => Number((await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM content_chunks WHERE page_id = $1`, [id]))[0]!.n);
      expect(await count(page.id)).toBe(1);
      expect(await engine.deletePurgedChunks([])).toBe(0);
      expect(await engine.deletePurgedChunks([bareP.id])).toBe(0);
      expect(await count(page.id)).toBe(1);
      expect(await engine.deletePurgedChunks([page.id, bareP.id])).toBe(1);
      expect(await count(page.id)).toBe(0);
      // The seeded fund-b chunk was never named, so it is untouched.
      const [fundB] = await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM content_chunks c JOIN pages p ON p.id = c.page_id WHERE p.slug = 'wiki/vc/fund-b'`);
      expect(Number(fundB!.n)).toBe(1);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE slug IN ($1, $2)`, [slug, bare]);
    }
  },
// end smoke: deletePurgedChunks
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
// smoke: deleteUnstagedSegmentChunks
  deleteUnstagedSegmentChunks: async () => {
    // Deletes the page's chunks of one generation whose chunk_index is not kept; other generations, other pages and kept indexes survive.
    const slugs = ['smoke-p6-g5/seg-chunks-a', 'smoke-p6-g5/seg-chunks-b'];
    try {
      const [a, b] = await Promise.all(slugs.map((slug) => engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'smoke body' })));
      for (const [page, generation, index] of [[a!.id, 7, 0], [a!.id, 7, 1], [a!.id, 7, 2], [a!.id, 7, 3], [a!.id, 8, 10], [b!.id, 7, 0]] as const) {
        await engine.executeRaw(`INSERT INTO content_chunks(page_id, chunk_index, chunk_text, chunk_source, body_generation) VALUES ($1, $2, $3, 'compiled_truth', $4)`, [page, index, `smoke-p6-g5 chunk ${generation}/${index}`, generation]);
      }
      const left = async () => (await engine.executeRaw<{ page_id: number; body_generation: number | string; chunk_index: number }>(
        `SELECT page_id, body_generation, chunk_index FROM content_chunks WHERE page_id = ANY($1::int[]) ORDER BY page_id, body_generation, chunk_index`, [[a!.id, b!.id]]))
        .map((r) => [r.page_id === a!.id ? 'a' : 'b', Number(r.body_generation), r.chunk_index]);
      expect(await engine.deleteUnstagedSegmentChunks(a!.id, 7, [1, 3])).toBeUndefined();
      expect(await left()).toEqual([['a', 7, 1], ['a', 7, 3], ['a', 8, 10], ['b', 7, 0]]);
      await engine.deleteUnstagedSegmentChunks(a!.id, 7, []);
      expect(await left()).toEqual([['a', 8, 10], ['b', 7, 0]]);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE slug = ANY($1::text[])`, [slugs]);
    }
  },
// end smoke: deleteUnstagedSegmentChunks
// smoke: gitEffectStore
  gitEffectStore: async () => {
    // Serves the Git runner's worktree checks (a queued or running request is a pending publication; a request holding recovery makes the worktree recovering and is a publication in flight once settled), requeues claimed effects publication_pending only under their own token, and settles claimed effects committed or failed targets_parked.
    const src = 'smoke-p6-g6-src-ges';
    const worktreeId = '00000000-0000-4000-8000-0000000006c5';
    const token = '00000000-0000-4000-8000-0000000006c6';
    try {
      await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
      await engine.executeRaw('INSERT INTO persistence_worktrees (id, owner_host_id) VALUES ($1, $2)', [worktreeId, '00000000-0000-4000-8000-0000000006c2']);
      const store = await engine.gitEffectStore();
      const request = async (state: string, recovery: string | null) => (await engine.executeRaw<{ id: string }>(`INSERT INTO persistence_requests (principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, worktree_id, digest, authority, intent_bytes, terminal_reservation, state, recovery)
        SELECT 'local_cli', 'smoke', gen_random_uuid(), 'put_page', id, incarnation, 'smoke-p6-g6/ges', $2, 'd', '{}'::jsonb, 0, 0, $3, $4::text::jsonb FROM sources WHERE id = $1 RETURNING id`,
        [src, worktreeId, state, recovery]))[0]!.id;
      const effect = async (requestId: string | null, data: string) => Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO persistence_effects (request_id, kind, data, source_id, source_incarnation, worktree_id, state, execution_token, claim_expires_at)
         SELECT $1, 'git', $2::text::jsonb, id, incarnation, $3, 'running', $4::uuid, now() + interval '2 minutes' FROM sources WHERE id = $5 RETURNING id`,
        [requestId ?? await request('committed', null), data, worktreeId, token, src]))[0]!.id);
      const effectRow = async (id: number) => (await engine.executeRaw<{ state: string; execution_token: string | null; error_code: string | null; outcome: unknown; next_attempt_at: string | Date }>(
        'SELECT state, execution_token, error_code, outcome, next_attempt_at FROM persistence_effects WHERE id = $1', [id]))[0]!;

      expect(await store.publicationsPending(worktreeId)).toBe(false);
      expect(await store.worktreeRecovering(worktreeId)).toBe(false);
      expect((await store.recoveringPublications(worktreeId))?.publishing ?? null).toBeNull();
      await request('committed', null);
      expect(await store.publicationsPending(worktreeId)).toBe(false);
      const queued = await request('queued', null);
      expect(await store.publicationsPending(worktreeId)).toBe(true);
      await engine.executeRaw('UPDATE persistence_requests SET state = $2 WHERE id = $1', [queued, 'committed']);
      expect(await store.publicationsPending(worktreeId)).toBe(false);

      const held = await request('committed', '{"k":1}');
      expect(await store.worktreeRecovering(worktreeId)).toBe(true);
      expect(await store.recoveringPublications(worktreeId)).toEqual({ publishing: true });
      await engine.executeRaw('UPDATE persistence_requests SET state = $2 WHERE id = $1', [held, 'queued']);
      expect(await store.recoveringPublications(worktreeId)).toEqual({ publishing: false });
      await engine.executeRaw('UPDATE persistence_requests SET recovery = NULL, state = $2 WHERE id = $1', [held, 'committed']);
      expect(await store.worktreeRecovering(worktreeId)).toBe(false);

      const yielded = await effect(null, '{"relative_path":"a.md"}');
      await store.yieldToPublications([{ id: String(yielded), token: '00000000-0000-4000-8000-0000000006ff' }], 60000);
      expect((await effectRow(yielded)).state).toBe('running');
      await store.yieldToPublications([{ id: String(yielded), token: null }], 60000);
      expect((await effectRow(yielded)).state).toBe('running');
      await store.yieldToPublications([{ id: String(yielded), token }], 60000);
      const requeued = await effectRow(yielded);
      expect([requeued.state, requeued.execution_token, requeued.error_code]).toEqual(['queued', null, 'publication_pending']);
      expect(new Date(requeued.next_attempt_at).getTime()).toBeGreaterThan(Date.now() + 30000);

      const clean = await effect(null, '{"relative_path":"b.md","parked":[]}');
      const parked = await effect(null, '{"relative_path":"c.md","parked":["t"]}');
      await store.recordPlainOutcome([{ id: String(clean), token: '00000000-0000-4000-8000-0000000006ff' }], '{"ok":0}');
      expect((await effectRow(clean)).state).toBe('running');
      await store.recordPlainOutcome([{ id: String(clean), token }, { id: String(parked), token }], '{"ok":1}');
      const done = await effectRow(clean);
      expect([done.state, done.execution_token, done.error_code, done.outcome]).toEqual(['committed', null, null, { ok: 1 }]);
      const failed = await effectRow(parked);
      expect([failed.state, failed.execution_token, failed.error_code, failed.outcome]).toEqual(['failed', null, 'targets_parked', { ok: 1 }]);
    } finally {
      await engine.executeRaw('DELETE FROM persistence_effects WHERE worktree_id = $1', [worktreeId]);
      await engine.executeRaw('DELETE FROM persistence_requests WHERE worktree_id = $1', [worktreeId]);
      await engine.executeRaw('DELETE FROM persistence_worktrees WHERE id = $1', [worktreeId]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: gitEffectStore
// smoke: hasSegmentedHistory
  hasSegmentedHistory: async () => {
    // Answers whether the page or one of its versions is stored in segments: false for an inline page and for an unknown id, true for a segmented page or a segmented version.
    const src = 'smoke-p6-g2-segmented-history';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const page = await engine.putPage('smoke/p6-g2/seg-history', { type: 'note', title: 'History', compiled_truth: 'history.' }, { sourceId: src });
      expect(await engine.hasSegmentedHistory(page.id)).toBe(false);
      expect(await engine.hasSegmentedHistory(987_654_321)).toBe(false);
      await engine.executeRaw(
        `INSERT INTO page_versions(page_id, compiled_truth, timeline, title, type, body_storage, body_generation) VALUES ($1, NULL, NULL, 'Segmented', 'note', 'segmented', 1)`, [page.id]);
      expect(await engine.hasSegmentedHistory(page.id)).toBe(true);
      await engine.executeRaw(`DELETE FROM page_versions WHERE page_id = $1 AND body_storage = 'segmented'`, [page.id]);
      expect(await engine.hasSegmentedHistory(page.id)).toBe(false);
      await engine.executeRaw(`UPDATE pages SET body_storage = 'segmented', compiled_truth = NULL, timeline = NULL, body_bytes = 8 WHERE id = $1`, [page.id]);
      expect(await engine.hasSegmentedHistory(page.id)).toBe(true);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: hasSegmentedHistory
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
// smoke: invalidateQueryCacheRows
  invalidateQueryCacheRows: async () => {
    // Deletes one source's cached results, the unscoped ones and the federated sets that name it exactly, answering the rows deleted; with no source it deletes every row, which the smoke restores from a copy.
    const src = 'smoke-p6-g2-qcache';
    const backup = 'smoke_p6_g2_query_cache_backup';
    await engine.executeRaw(`CREATE TABLE ${backup} AS SELECT * FROM query_cache`);
    try {
      await engine.executeRaw(`DELETE FROM query_cache`);
      const put = (id: string, source: string) => engine.executeRaw(`INSERT INTO query_cache(id, query_text, source_id) VALUES ($1, 'smoke-p6-g2 query', $2)`, [id, source]);
      const seed = async () => {
        await put('smoke-p6-g2-own', src);
        await put('smoke-p6-g2-unscoped', '__unscoped__');
        await put('smoke-p6-g2-set-hit', `__set__:aaa,${src},zzz`);
        await put('smoke-p6-g2-set-prefix', `__set__:${src}-longer,zzz`);
        await put('smoke-p6-g2-elsewhere', 'smoke-p6-g2-qcache-other');
      };
      await seed();
      expect(await engine.invalidateQueryCacheRows(src)).toBe(3);
      expect((await engine.executeRaw<{ id: string }>(`SELECT id FROM query_cache ORDER BY id`)).map((r) => r.id)).toEqual(['smoke-p6-g2-elsewhere', 'smoke-p6-g2-set-prefix']);
      expect(await engine.invalidateQueryCacheRows(src)).toBe(0);
      expect(await engine.invalidateQueryCacheRows()).toBe(2);
      expect(await engine.invalidateQueryCacheRows()).toBe(0);
    } finally {
      await engine.executeRaw(`DELETE FROM query_cache`);
      await engine.executeRaw(`INSERT INTO query_cache SELECT * FROM ${backup}`);
      await engine.executeRaw(`DROP TABLE ${backup}`);
    }
  },
// end smoke: invalidateQueryCacheRows
// smoke: listActiveSourceIds
  listActiveSourceIds: async () => {
    // Lists the ids of the sources that are not archived, in byte order; an archived source drops out.
    const [a, b] = ['smoke-p6-g6-src-act-a', 'smoke-p6-g6-src-act-b'];
    try {
      await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1), ($2, $2)', [a, b]);
      const ids = (await engine.listActiveSourceIds()).map((r) => r.id);
      expect(ids).toContain('default');
      expect(ids).toContain(a);
      expect(ids).toContain(b);
      expect(ids.indexOf(a)).toBeLessThan(ids.indexOf(b));
      expect(ids).toEqual([...ids].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0)));
      await engine.executeRaw('UPDATE sources SET archived = true WHERE id = $1', [a]);
      const after = (await engine.listActiveSourceIds()).map((r) => r.id);
      expect(after).not.toContain(a);
      expect(after).toContain(b);
    } finally {
      await engine.executeRaw('DELETE FROM sources WHERE id IN ($1, $2)', [a, b]);
    }
  },
// end smoke: listActiveSourceIds
// smoke: listBeliefCarrierEvents
  listBeliefCarrierEvents: async () => {
    // Lists the source's fact, take and link events after the cursor that carry a context or resolution source, in id order; page events and empty carriers are left out.
    const src = 'smoke-p6-g6-bel-car';
    const ev = async (o: { key: string; kind?: string; subject?: string; lifetime?: string | null; value?: unknown; hash?: string | null; prior?: string | null; fp?: string | null; purged?: boolean }) =>
      Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO belief_events (event_key, source_id, source_incarnation, page_lifetime, slug, subject_kind, subject_key, event_type, trust_tier, visibility, publication_id, ord, state_hash, cause, claim_fp, value, value_hash, prior_hash, purged)
         VALUES (convert_to($1, 'UTF8'), $2, '00000000-0000-4000-8000-0000000006d0'::uuid, $3::uuid, 'smoke-p6-g6/bel', $4, $5, 'smoke', 'unknown', 'private', '00000000-0000-4000-8000-0000000006d1'::uuid, 0, 'sh', '{}'::jsonb, $6, $7::text::jsonb, $8, $9, $10) RETURNING id`,
        [`${src}:${o.key}`, src, o.lifetime ?? null, o.kind ?? 'fact', o.subject ?? o.key, o.fp ?? null, o.value === undefined ? null : JSON.stringify(o.value), o.hash ?? null, o.prior ?? null, o.purged ?? false]))[0].id);
    try {
      const f = await ev({ key: 'f', kind: 'fact', value: { context: 'ctx one' } });
      const t = await ev({ key: 't', kind: 'take', value: { resolved_source: 'src two' } });
      const l = await ev({ key: 'l', kind: 'link', value: { context: 'ctx three' } });
      await ev({ key: 'p', kind: 'page', value: { context: 'ignored page' } });
      await ev({ key: 'e', kind: 'fact', value: { context: '' } });
      await ev({ key: 'n', kind: 'fact', value: null });
      const rows = await engine.listBeliefCarrierEvents(src, 0);
      expect(rows.map((r) => Number(r.id))).toEqual([f, t, l]);
      expect(rows[0]).toMatchObject({ subject_kind: 'fact', subject_key: 'f', context: 'ctx one', resolved_source: null });
      expect(rows[1]).toMatchObject({ subject_kind: 'take', context: null, resolved_source: 'src two' });
      expect((await engine.listBeliefCarrierEvents(src, f)).map((r) => Number(r.id))).toEqual([t, l]);
      expect(await engine.listBeliefCarrierEvents(src, l)).toEqual([]);
      expect(await engine.listBeliefCarrierEvents('smoke-p6-g6-bel-car-none', 0)).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM belief_events WHERE source_id = $1', [src]);
    }
  },
// end smoke: listBeliefCarrierEvents
// smoke: listBeliefQuotingRows
  listBeliefQuotingRows: async () => {
    // Lists the source's live rows after the cursor whose carrying field is non-empty (a fact's context, a take's resolution source, a link's context), in id order; expired or empty rows and other sources are left out.
    const src = 'smoke-p6-g6-src-quo';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const mk = (slug: string) => engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'body.' }, { sourceId: src });
      const page = await mk('smoke-p6-g6/quo');
      const other = await mk('smoke-p6-g6/quo-other');
      // facts: an unexpired fact with a context counts; an expired one and one without a context do not.
      const live = await engine.insertFact({ fact: 'smoke-p6-g6 quo live', source: 'smoke-p6-g6', entity_slug: 'smoke-p6-g6/quo', context: 'quoted context' }, { source_id: src });
      const dead = await engine.insertFact({ fact: 'smoke-p6-g6 quo dead', source: 'smoke-p6-g6', entity_slug: 'smoke-p6-g6/quo', context: 'old context' }, { source_id: src });
      await engine.insertFact({ fact: 'smoke-p6-g6 quo bare', source: 'smoke-p6-g6', entity_slug: 'smoke-p6-g6/quo' }, { source_id: src });
      await engine.executeRaw('UPDATE facts SET expired_at = now() WHERE id = $1', [dead.id]);
      const facts = await engine.listBeliefQuotingRows('facts', src, 0);
      expect(facts.map((r) => [Number(r.id), r.slug, r.text])).toEqual([[live.id, 'smoke-p6-g6/quo', 'quoted context']]);
      expect(await engine.listBeliefQuotingRows('facts', src, live.id)).toEqual([]);
      // takes: only a take with a resolution source.
      await engine.addTakesBatch([1, 2].map((n) => ({ page_id: page.id, row_num: n, claim: `smoke-p6-g6 quo ${n}`, kind: 'take' as const, holder: 'world', weight: 0.5 })));
      await engine.executeRaw(`UPDATE takes SET resolved_source = 'resolved by smoke' WHERE page_id = $1 AND row_num = 1`, [page.id]);
      const takes = await engine.listBeliefQuotingRows('takes', src, 0);
      expect(takes.map((r) => [r.slug, r.text])).toEqual([['smoke-p6-g6/quo', 'resolved by smoke']]);
      // links: only a link with a context, named by its from page.
      await engine.executeRaw(`INSERT INTO links (from_page_id, to_page_id, link_type, context) VALUES ($1, $2, 'mentions', 'link context'), ($2, $1, 'mentions', '')`, [page.id, other.id]);
      const links = await engine.listBeliefQuotingRows('links', src, 0);
      expect(links.map((r) => [r.slug, r.text])).toEqual([['smoke-p6-g6/quo', 'link context']]);
      expect(await engine.listBeliefQuotingRows('links', 'smoke-p6-g6-src-quo-none', 0)).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM belief_events WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: listBeliefQuotingRows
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
// smoke: listEmbeddingStores
  listEmbeddingStores: async () => {
    // The stores with an embedding column come back in the fixed primary-store order.
    expect(await engine.listEmbeddingStores()).toEqual(['content_chunks', 'facts', 'query_cache', 'takes']);
  },
// end smoke: listEmbeddingStores
// smoke: listFactQuotedPageMatches
  listFactQuotedPageMatches: async () => {
    // No ids short-circuits to []; a fact matches the page of its source_markdown_slug when that page's type is listed, flagged changed when the page was updated after the fact, and not at all when the type is not listed.
    const src = 'smoke-p6-g5-quoted-pages';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const backstop = [['smoke-p6-g5:sync', 'sync:'], ['smoke-p6-g5:put', 'put:']] as const;
      expect(await engine.listFactQuotedPageMatches({ ids: [], pageTypes: ['meeting'], backstop })).toEqual([]);
      const page = await engine.putPage('smoke-p6-g5/meeting', { type: 'meeting', title: 'Smoke meeting', compiled_truth: 'smoke body' }, { sourceId: src });
      const { ids } = await engine.insertFacts([
        { fact: 'smoke-p6-g5 quoted fact', source: 'smoke-p6-g5', row_num: 1, source_markdown_slug: 'smoke-p6-g5/meeting' },
      ], { source_id: src });
      await engine.executeRaw(`UPDATE pages SET updated_at = now() - interval '1 day' WHERE id = $1`, [page.id]);
      await engine.executeRaw(`DELETE FROM page_versions WHERE page_id = $1`, [page.id]);
      await engine.executeRaw(`UPDATE facts SET created_at = now() WHERE id = $1`, [ids[0]!]);
      const rows = await engine.listFactQuotedPageMatches({ ids: [ids[0]!], pageTypes: ['meeting'], backstop });
      expect(rows).toEqual([{ id: ids[0]!, page_id: page.id, source_id: src, slug: 'smoke-p6-g5/meeting', type: 'meeting', changed: false }]);
      await engine.executeRaw(`UPDATE pages SET updated_at = now() + interval '1 day' WHERE id = $1`, [page.id]);
      const changed = await engine.listFactQuotedPageMatches({ ids: [ids[0]!], pageTypes: ['meeting'], backstop });
      expect(changed.map((r) => r.changed)).toEqual([true]);
      expect(await engine.listFactQuotedPageMatches({ ids: [ids[0]!], pageTypes: ['note'], backstop })).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listFactQuotedPageMatches
// smoke: listGitEffectsCarryingReason
  listGitEffectsCarryingReason: async () => {
    // Returns the source's git-kind effects whose data carries the needle, its escaped form or the folded JSON form (with their request id and state), in id order; other kinds and sources are left out.
    const src = 'smoke-p6-g3-git-effects';
    const other = 'smoke-p6-g3-git-effects-other';
    try {
      await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
      const inc = async (id: string) => (await engine.executeRaw<{ i: string }>(`SELECT incarnation::text AS i FROM sources WHERE id = $1`, [id]))[0]!.i;
      const request = async (id: string) => (await engine.executeRaw<{ id: string; request_id: string }>(
        `INSERT INTO persistence_requests(principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation, state)
           VALUES ('local_cli', 'smoke', gen_random_uuid(), 'put_page', $1, $2::uuid, 'smoke-p6-g3/git', 'd', '{}'::jsonb, 0, 0, 'committed') RETURNING id::text AS id, request_id::text AS request_id`,
        [id, await inc(id)]))[0]!;
      const effect = async (source: string, kind: string, data: unknown) => {
        const req = await request(source);
        const id = (await engine.executeRaw<{ id: string }>(
          `INSERT INTO persistence_effects(request_id, kind, data, source_id) VALUES ($1::uuid, $2, $3::jsonb, $4) RETURNING id::text AS id`,
          [req.id, kind, JSON.stringify(data), source]))[0]!.id;
        return { id, request_id: req.request_id };
      };
      const plain = await effect(src, 'git', { message: 'Fix: Smoke-P6-G3 secret claim' });
      await effect(src, 'git', { message: 'unrelated commit' });
      const escaped = await effect(src, 'git', { message: 'has smoke-p6-g3-escaped-form inside' });
      const folded = await effect(src, 'git', { message: 'has smoke-p6-g3-folded-form inside' });
      await effect(src, 'other', { message: 'Fix: Smoke-P6-G3 secret claim' });
      await effect(other, 'git', { message: 'Fix: Smoke-P6-G3 secret claim' });
      const rows = await engine.listGitEffectsCarryingReason(src, 'smoke-p6-g3 secret claim', 'smoke-p6-g3-escaped-form', 'smoke-p6-g3-folded-form');
      expect(rows.map((r) => r.id)).toEqual([plain.id, escaped.id, folded.id]);
      expect(rows.map((r) => r.request_id)).toEqual([plain.request_id, escaped.request_id, folded.request_id]);
      expect(rows.every((r) => typeof r.state === 'string')).toBe(true);
      expect(rows[0]!.data).toEqual({ message: 'Fix: Smoke-P6-G3 secret claim' });
      expect(await engine.listGitEffectsCarryingReason(src, 'smoke-p6-g3-no-such-text', 'no-such-escaped', 'no-such-folded')).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_effects WHERE source_id IN ($1, $2)`, [src, other]);
      await engine.executeRaw(`DELETE FROM persistence_requests WHERE source_id IN ($1, $2)`, [src, other]);
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [src, other]);
    }
  },
// end smoke: listGitEffectsCarryingReason
// smoke: listKnownBeliefSubjectKeys
  listKnownBeliefSubjectKeys: async () => {
    // Answers the subject keys among the given ones that have an event in the source, each once; other sources' events and no keys answer none.
    const src = 'smoke-p6-g6-bel-key';
    const ev = async (o: { key: string; kind?: string; subject?: string; lifetime?: string | null; value?: unknown; hash?: string | null; prior?: string | null; fp?: string | null; purged?: boolean }) =>
      Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO belief_events (event_key, source_id, source_incarnation, page_lifetime, slug, subject_kind, subject_key, event_type, trust_tier, visibility, publication_id, ord, state_hash, cause, claim_fp, value, value_hash, prior_hash, purged)
         VALUES (convert_to($1, 'UTF8'), $2, '00000000-0000-4000-8000-0000000006d0'::uuid, $3::uuid, 'smoke-p6-g6/bel', $4, $5, 'smoke', 'unknown', 'private', '00000000-0000-4000-8000-0000000006d1'::uuid, 0, 'sh', '{}'::jsonb, $6, $7::text::jsonb, $8, $9, $10) RETURNING id`,
        [`${src}:${o.key}`, src, o.lifetime ?? null, o.kind ?? 'fact', o.subject ?? o.key, o.fp ?? null, o.value === undefined ? null : JSON.stringify(o.value), o.hash ?? null, o.prior ?? null, o.purged ?? false]))[0].id);
    try {
      await ev({ key: 'a1', subject: 'subject-a' });
      await ev({ key: 'a2', subject: 'subject-a' });
      await ev({ key: 'b1', subject: 'subject-b' });
      expect((await engine.listKnownBeliefSubjectKeys(src, ['subject-a', 'subject-b', 'subject-none'])).sort()).toEqual(['subject-a', 'subject-b']);
      expect(await engine.listKnownBeliefSubjectKeys(src, ['subject-a'])).toEqual(['subject-a']);
      expect(await engine.listKnownBeliefSubjectKeys('smoke-p6-g6-bel-key-none', ['subject-a'])).toEqual([]);
      expect(await engine.listKnownBeliefSubjectKeys(src, [])).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM belief_events WHERE source_id = $1', [src]);
    }
  },
// end smoke: listKnownBeliefSubjectKeys
// smoke: listLifetimeClaimEvents
  listLifetimeClaimEvents: async () => {
    // Lists fact and take events of the given lifetimes after the cursor in id order, with the recorded claim (fact, else claim) and fingerprint; page events and other lifetimes are left out.
    const src = 'smoke-p6-g6-bel-life';
    const ev = async (o: { key: string; kind?: string; subject?: string; lifetime?: string | null; value?: unknown; hash?: string | null; prior?: string | null; fp?: string | null; purged?: boolean }) =>
      Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO belief_events (event_key, source_id, source_incarnation, page_lifetime, slug, subject_kind, subject_key, event_type, trust_tier, visibility, publication_id, ord, state_hash, cause, claim_fp, value, value_hash, prior_hash, purged)
         VALUES (convert_to($1, 'UTF8'), $2, '00000000-0000-4000-8000-0000000006d0'::uuid, $3::uuid, 'smoke-p6-g6/bel', $4, $5, 'smoke', 'unknown', 'private', '00000000-0000-4000-8000-0000000006d1'::uuid, 0, 'sh', '{}'::jsonb, $6, $7::text::jsonb, $8, $9, $10) RETURNING id`,
        [`${src}:${o.key}`, src, o.lifetime ?? null, o.kind ?? 'fact', o.subject ?? o.key, o.fp ?? null, o.value === undefined ? null : JSON.stringify(o.value), o.hash ?? null, o.prior ?? null, o.purged ?? false]))[0].id);
    try {
      const [l1, l2] = ['00000000-0000-4000-8000-0000000006e1', '00000000-0000-4000-8000-0000000006e2'];
      const f = await ev({ key: 'f', kind: 'fact', lifetime: l1, value: { fact: 'claim from fact' }, fp: 'fp-f' });
      const t = await ev({ key: 't', kind: 'take', lifetime: l1, value: { claim: 'claim from take' }, fp: 'fp-t' });
      await ev({ key: 'p', kind: 'page', lifetime: l1, value: { fact: 'page event' } });
      await ev({ key: 'o', kind: 'fact', lifetime: l2, value: { fact: 'other lifetime' } });
      const bare = await ev({ key: 'b', kind: 'fact', lifetime: l1, value: null });
      const rows = await engine.listLifetimeClaimEvents(src, [l1], 0);
      expect(rows.map((r) => [Number(r.id), r.claim, r.claim_fp])).toEqual([[f, 'claim from fact', 'fp-f'], [t, 'claim from take', 'fp-t'], [bare, null, null]]);
      expect((await engine.listLifetimeClaimEvents(src, [l1], t)).map((r) => Number(r.id))).toEqual([bare]);
      expect(await engine.listLifetimeClaimEvents(src, [], 0)).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM belief_events WHERE source_id = $1', [src]);
    }
  },
// end smoke: listLifetimeClaimEvents
// smoke: listLivePagesByFileName
  listLivePagesByFileName: async () => {
    // Lists at most five other live pages of the source whose recorded path is the file name or ends in /name, by slug; a longer name, a soft-deleted page, the excluded page and another source are left out.
    const src = 'smoke-p6-g2-by-file-name';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const mk = async (slug: string, path: string, deleted = false) => {
        const page = await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'file name.' }, { sourceId: src });
        await engine.executeRaw(`UPDATE pages SET source_path = $2, deleted_at = CASE WHEN $3::boolean THEN now() ELSE NULL END WHERE id = $1`, [page.id, path, deleted]);
        return page;
      };
      const self = await mk('smoke/p6-g2/fn-self', 'a/same.md');
      await mk('smoke/p6-g2/fn-bare', 'same.md');
      await mk('smoke/p6-g2/fn-nested', 'deep/er/same.md');
      await mk('smoke/p6-g2/fn-longer', 'a/notsame.md');
      await mk('smoke/p6-g2/fn-deleted', 'b/same.md', true);
      expect(await engine.listLivePagesByFileName(src, self.id, 'same.md')).toEqual([
        { slug: 'smoke/p6-g2/fn-bare', source_path: 'same.md' },
        { slug: 'smoke/p6-g2/fn-nested', source_path: 'deep/er/same.md' },
      ]);
      expect(await engine.listLivePagesByFileName('smoke-p6-g2-no-such-source', self.id, 'same.md')).toEqual([]);
      for (let i = 0; i < 6; i++) await mk(`smoke/p6-g2/fn-many-${i}`, `many${i}/lots.md`);
      expect((await engine.listLivePagesByFileName(src, self.id, 'lots.md')).map((r) => r.slug))
        .toEqual([0, 1, 2, 3, 4].map((i) => `smoke/p6-g2/fn-many-${i}`));
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listLivePagesByFileName
// smoke: listLivePagesBySourcePaths
  listLivePagesBySourcePaths: async () => {
    // Lists the live pages of the source (but the excluded id) whose recorded path is one of the paths, by id with their revision; a soft-deleted page, the excluded page and an empty path list list nothing.
    const src = 'smoke-p6-g2-by-source-paths';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const mk = async (slug: string, path: string, deleted = false) => {
        const page = await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'source path.' }, { sourceId: src });
        await engine.executeRaw(`UPDATE pages SET source_path = $2, deleted_at = CASE WHEN $3::boolean THEN now() ELSE NULL END WHERE id = $1`, [page.id, path, deleted]);
        return page;
      };
      const first = await mk('smoke/p6-g2/sp-first', 'sp/first.md');
      const second = await mk('smoke/p6-g2/sp-second', 'sp/second.md');
      await mk('smoke/p6-g2/sp-gone', 'sp/gone.md', true);
      const rows = await engine.listLivePagesBySourcePaths(src, second.id, ['sp/first.md', 'sp/second.md', 'sp/gone.md']);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ id: first.id, slug: 'smoke/p6-g2/sp-first', source_path: 'sp/first.md' });
      expect(rows[0]!.revision).toMatch(/^[0-9a-f]{8}-/);
      expect((await engine.listLivePagesBySourcePaths(src, 987_654_321, ['sp/second.md', 'sp/first.md'])).map((r) => r.id)).toEqual([first.id, second.id]);
      expect(await engine.listLivePagesBySourcePaths(src, second.id, [])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listLivePagesBySourcePaths
// smoke: listLivePagesSharingFrontmatterId
  listLivePagesSharingFrontmatterId: async () => {
    // Lists the slugs of the other live pages of the source that share a page's frontmatter id, by slug; a page with no id, a soft-deleted twin and another source list nothing.
    const src = 'smoke-p6-g2-sharing-id';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const mk = async (slug: string, frontmatter: Record<string, unknown>, deleted = false) => {
        const page = await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'sharing id.' }, { sourceId: src });
        await engine.executeRaw(`UPDATE pages SET frontmatter = $2::text::jsonb, deleted_at = CASE WHEN $3::boolean THEN now() ELSE NULL END WHERE id = $1`, [page.id, JSON.stringify(frontmatter), deleted]);
        return page;
      };
      const mine = await mk('smoke/p6-g2/id-mine', { id: 'smoke-p6-g2-shared-id' });
      await mk('smoke/p6-g2/id-twin-b', { id: 'smoke-p6-g2-shared-id' });
      await mk('smoke/p6-g2/id-twin-a', { id: 'smoke-p6-g2-shared-id' });
      await mk('smoke/p6-g2/id-twin-gone', { id: 'smoke-p6-g2-shared-id' }, true);
      await mk('smoke/p6-g2/id-different', { id: 'smoke-p6-g2-other-id' });
      const idless = await mk('smoke/p6-g2/id-less', {});
      expect(await engine.listLivePagesSharingFrontmatterId(src, mine.id)).toEqual(['smoke/p6-g2/id-twin-a', 'smoke/p6-g2/id-twin-b']);
      expect(await engine.listLivePagesSharingFrontmatterId(src, idless.id)).toEqual([]);
      expect(await engine.listLivePagesSharingFrontmatterId('smoke-p6-g2-no-such-source', mine.id)).toEqual([]);
      expect(await engine.listLivePagesSharingFrontmatterId(src, 987_654_321)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listLivePagesSharingFrontmatterId
// smoke: listMissingPreimages
  listMissingPreimages: async () => {
    // Answers the 1-based positions of the (page, revision) pairs no version of the page holds; held pairs and empty input answer none.
    const src = 'smoke-p6-g6-src-mpi';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const page = await engine.putPage('smoke-p6-g6/mpi', { type: 'note', title: 'Mpi', compiled_truth: 'body.' }, { sourceId: src });
      await engine.createVersion('smoke-p6-g6/mpi', { sourceId: src });
      const [held] = await engine.executeRaw<{ revision: string }>('SELECT knowledge_revision::text AS revision FROM page_versions WHERE page_id = $1', [page.id]);
      const absent = '00000000-0000-4000-8000-0000000006f1';
      expect(await engine.listMissingPreimages([page.id, page.id], [held.revision, absent])).toEqual([2]);
      expect(await engine.listMissingPreimages([page.id], [held.revision])).toEqual([]);
      expect(await engine.listMissingPreimages([page.id + 999_999, page.id], [held.revision, held.revision])).toEqual([1]);
      expect(await engine.listMissingPreimages([], [])).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM belief_events WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: listMissingPreimages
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
// smoke: listPageBeliefLifetimes
  listPageBeliefLifetimes: async () => {
    // Lists the page's lifetimes: the open one at the slug with no page hint, and every one hinted at the page; other slugs and sources are left out.
    const src = 'smoke-p6-g6-bel-lt';
    try {
      const [open, hinted, otherSlug, otherSource] = ['00000000-0000-4000-8000-000000000701', '00000000-0000-4000-8000-000000000702', '00000000-0000-4000-8000-000000000703', '00000000-0000-4000-8000-000000000704'];
      const inc = '00000000-0000-4000-8000-0000000006d0';
      await engine.executeRaw(
        `INSERT INTO belief_page_lifetimes (page_lifetime, source_id, source_incarnation, slug, page_id, ended_at) VALUES
           ($1::uuid, $5, $6::uuid, 'smoke-p6-g6/lt', NULL, NULL),
           ($2::uuid, $5, $6::uuid, 'smoke-p6-g6/lt-old', 424242, now()),
           ($3::uuid, $5, $6::uuid, 'smoke-p6-g6/lt-other', NULL, NULL),
           ($4::uuid, 'smoke-p6-g6-bel-lt-other', $6::uuid, 'smoke-p6-g6/lt', NULL, now())`, [open, hinted, otherSlug, otherSource, src, inc]);
      expect((await engine.listPageBeliefLifetimes(src, 'smoke-p6-g6/lt', 424242)).sort()).toEqual([open, hinted].sort());
      expect(await engine.listPageBeliefLifetimes(src, 'smoke-p6-g6/lt', 7)).toEqual([open]);
      expect(await engine.listPageBeliefLifetimes(src, 'smoke-p6-g6/lt-absent', 7)).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM belief_page_lifetimes WHERE source_id = $1', [src]);
    }
  },
// end smoke: listPageBeliefLifetimes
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
// smoke: listPagePurgeLiveClaims
  listPagePurgeLiveClaims: async () => {
    // Lists each distinct claim of the page's fenced facts and its takes with its gbrain_fact_fingerprint, as one union; another page's facts and no-match slugs list nothing.
    const src = 'smoke-p6-g6-src-plc';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const page = await engine.putPage('smoke-p6-g6/plc', { type: 'note', title: 'Plc', compiled_truth: 'body.' }, { sourceId: src });
      const fact = await engine.insertFact({ fact: 'smoke-p6-g6 plc shared claim', source: 'smoke-p6-g6', entity_slug: 'smoke-p6-g6/plc' }, { source_id: src });
      const stray = await engine.insertFact({ fact: 'smoke-p6-g6 plc other page claim', source: 'smoke-p6-g6', entity_slug: 'smoke-p6-g6/plc' }, { source_id: src });
      await engine.executeRaw('UPDATE facts SET source_markdown_slug = $2 WHERE id = $1', [fact.id, 'smoke-p6-g6/plc']);
      await engine.executeRaw('UPDATE facts SET source_markdown_slug = $2 WHERE id = $1', [stray.id, 'smoke-p6-g6/plc-other']);
      await engine.addTakesBatch([
        { page_id: page.id, row_num: 1, claim: 'smoke-p6-g6 plc shared claim', kind: 'take', holder: 'world', weight: 0.5 },
        { page_id: page.id, row_num: 2, claim: 'smoke-p6-g6 plc take only', kind: 'take', holder: 'world', weight: 0.5 },
      ]);
      const rows = await engine.listPagePurgeLiveClaims(src, 'smoke-p6-g6/plc', page.id);
      expect([...rows.map((r) => r.claim)].sort()).toEqual(['smoke-p6-g6 plc shared claim', 'smoke-p6-g6 plc take only']);
      for (const r of rows) {
        const [fp] = await engine.executeRaw<{ fp: string }>('SELECT gbrain_fact_fingerprint($1) AS fp', [r.claim]);
        expect(r.fp).toBe(fp!.fp);
      }
      expect(await engine.listPagePurgeLiveClaims(src, 'smoke-p6-g6/plc-none', 2147483000)).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM facts WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: listPagePurgeLiveClaims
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
// smoke: listPageVersionFenceBodies
  listPageVersionFenceBodies: async () => {
    // Lists the page's versions after the cursor in id order as {id, compiled_truth, timeline}; a cursor at the last id or a page with no versions lists nothing.
    const src = 'smoke-p6-g6-src-pvf';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const slug = 'smoke-p6-g6/pvf';
      const page = await engine.putPage(slug, { type: 'note', title: 'Pvf', compiled_truth: 'first body.', timeline: '- 2024-01-01 first' }, { sourceId: src });
      const v1 = await engine.createVersion(slug, { sourceId: src });
      await engine.putPage(slug, { type: 'note', title: 'Pvf', compiled_truth: 'second body.', timeline: '- 2024-02-02 second' }, { sourceId: src });
      const v2 = await engine.createVersion(slug, { sourceId: src });
      const all = await engine.listPageVersionFenceBodies(page.id, 0);
      const mine = all.filter((r) => [v1.id, v2.id].includes(Number(r.id)));
      expect(mine.map((r) => Number(r.id))).toEqual([v1.id, v2.id].sort((a, b) => a - b));
      expect(all.map((r) => Number(r.id))).toEqual([...all.map((r) => Number(r.id))].sort((a, b) => a - b));
      expect(Object.keys(all[0]!).sort()).toEqual(['compiled_truth', 'id', 'timeline']);
      expect(mine.some((r) => r.compiled_truth === 'first body.')).toBe(true);
      const lo = Math.min(v1.id, v2.id);
      const hi = Math.max(v1.id, v2.id);
      expect((await engine.listPageVersionFenceBodies(page.id, lo)).map((r) => Number(r.id))).toContain(hi);
      expect((await engine.listPageVersionFenceBodies(page.id, lo)).map((r) => Number(r.id))).not.toContain(lo);
      expect(await engine.listPageVersionFenceBodies(page.id, hi)).toEqual([]);
      expect(await engine.listPageVersionFenceBodies(2147483000, 0)).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: listPageVersionFenceBodies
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
// smoke: listPagesForPurgeRewrite
  listPagesForPurgeRewrite: async () => {
    // Returns the source's pages with the given ids as whole rows in slug byte order, each with its sorted tags as purge_tags; other sources' pages and unlisted ids are left out.
    const src = 'smoke-p6-g3-rewrite-list';
    const other = 'smoke-p6-g3-rewrite-list-other';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
    try {
      const b = await engine.putPage('smoke-p6-g3/rw-b', { type: 'note', title: 'Smoke rw b', compiled_truth: 'body b' }, { sourceId: src });
      const a = await engine.putPage('smoke-p6-g3/rw-a', { type: 'note', title: 'Smoke rw a', compiled_truth: 'body a' }, { sourceId: src });
      const skipped = await engine.putPage('smoke-p6-g3/rw-skipped', { type: 'note', title: 'Smoke rw skipped', compiled_truth: 'skipped' }, { sourceId: src });
      const c = await engine.putPage('smoke-p6-g3/rw-c', { type: 'note', title: 'Smoke rw c', compiled_truth: 'body c' }, { sourceId: other });
      await engine.executeRaw(`INSERT INTO tags(page_id, tag) VALUES ($1, 'beta'), ($1, 'alpha')`, [a.id]);
      const rows = await engine.listPagesForPurgeRewrite(src, [b.id, a.id, c.id]);
      expect(rows.map((r) => r.slug)).toEqual(['smoke-p6-g3/rw-a', 'smoke-p6-g3/rw-b']);
      expect(rows[0]).toMatchObject({ id: a.id, title: 'Smoke rw a', compiled_truth: 'body a', purge_tags: ['alpha', 'beta'] });
      expect(rows[1]!.purge_tags).toEqual([]);
      expect(rows.some((r) => r.id === skipped.id)).toBe(false);
      expect(await engine.listPagesForPurgeRewrite(src, [])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE source_id IN ($1, $2)`, [src, other]);
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [src, other]);
    }
  },
// end smoke: listPagesForPurgeRewrite
// smoke: listPurgeCarrierVersions
  listPurgeCarrierVersions: async () => {
    // Lists the source's versions among the ids in id order with their page, slug, no-caller visibility and bodies; another source's version and no ids list nothing.
    const src = 'smoke-p6-g6-src-pcv';
    const otherSrc = 'smoke-p6-g6-src-pcv-o';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1), ($2, $2)', [src, otherSrc]);
    try {
      const mine = await engine.putPage('smoke-p6-g6/pcv', { type: 'note', title: 'Pcv', compiled_truth: 'carrier body.', timeline: '- 2024-01-01 carrier' }, { sourceId: src });
      await engine.putPage('smoke-p6-g6/pcv-other', { type: 'note', title: 'Pcv other', compiled_truth: 'foreign body.' }, { sourceId: otherSrc });
      const v = await engine.createVersion('smoke-p6-g6/pcv', { sourceId: src });
      const foreign = await engine.createVersion('smoke-p6-g6/pcv-other', { sourceId: otherSrc });
      const rows = await engine.listPurgeCarrierVersions(src, [v.id, foreign.id]);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ slug: 'smoke-p6-g6/pcv', visible: true, compiled_truth: 'carrier body.', timeline: '- 2024-01-01 carrier' });
      expect(Number(rows[0]!.page_id)).toBe(mine.id);
      expect(await engine.listPurgeCarrierVersions(src, [])).toEqual([]);
      expect(await engine.listPurgeCarrierVersions(src, [foreign.id])).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM pages WHERE source_id IN ($1, $2)', [src, otherSrc]);
      await engine.executeRaw('DELETE FROM sources WHERE id IN ($1, $2)', [src, otherSrc]);
    }
  },
// end smoke: listPurgeCarrierVersions
// smoke: listPurgeMatchCandidates
  listPurgeMatchCandidates: async () => {
    // Returns the source's facts containing the text case-insensitively, in id order, at most 25, each cut to 160 characters with its expired flag; other sources are not matched.
    const src = 'smoke-p6-g3-match';
    const other = 'smoke-p6-g3-match-other';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
    try {
      const ids: number[] = [];
      for (let i = 0; i < 26; i++) {
        const fact = i === 0 ? `Smoke-P6-G3 MATCH ${'y'.repeat(200)}` : `smoke-p6-g3 match number ${i}`;
        ids.push((await engine.insertFact({ fact, source: 'smoke-p6-g3', entity_slug: 'smoke-p6-g3/e' }, { source_id: src })).id);
      }
      await engine.insertFact({ fact: 'smoke-p6-g3 match elsewhere', source: 'smoke-p6-g3', entity_slug: 'smoke-p6-g3/e' }, { source_id: other });
      await engine.insertFact({ fact: 'smoke-p6-g3 not a hit', source: 'smoke-p6-g3', entity_slug: 'smoke-p6-g3/e' }, { source_id: src });
      await engine.executeRaw(`UPDATE facts SET expired_at = now() WHERE id = $1`, [ids[1]]);
      const rows = await engine.listPurgeMatchCandidates(src, 'SMOKE-p6-G3 match');
      expect(rows).toHaveLength(25);
      expect(rows.map((r) => r.id)).toEqual(ids.slice(0, 25));
      expect(rows[0]!.fact).toHaveLength(160);
      expect(rows[0]).toMatchObject({ entity_slug: 'smoke-p6-g3/e', expired: false });
      expect(['private', 'world']).toContain(rows[0]!.visibility);
      expect(rows[1]!.expired).toBe(true);
      expect((await engine.listPurgeMatchCandidates(src, 'smoke-p6-g3 not a hit')).map((r) => r.fact)).toEqual(['smoke-p6-g3 not a hit']);
      expect(await engine.listPurgeMatchCandidates(src, 'smoke-p6-g3 no such text')).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [src, other]);
    }
  },
// end smoke: listPurgeMatchCandidates
// smoke: listPurgePagesById
  listPurgePagesById: async () => {
    // Returns slug, page id and knowledge revision for the source's pages with the given ids only; another source's id and an empty list return nothing.
    const src = 'smoke-p6-g3-purge-pages';
    const other = 'smoke-p6-g3-purge-pages-other';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
    try {
      const a = await engine.putPage('smoke-p6-g3/pp-a', { type: 'note', title: 'Smoke pp a', compiled_truth: 'a' }, { sourceId: src });
      const b = await engine.putPage('smoke-p6-g3/pp-b', { type: 'note', title: 'Smoke pp b', compiled_truth: 'b' }, { sourceId: src });
      const c = await engine.putPage('smoke-p6-g3/pp-c', { type: 'note', title: 'Smoke pp c', compiled_truth: 'c' }, { sourceId: other });
      const rows = (await engine.listPurgePagesById(src, [a.id, b.id, c.id])).sort((x, y) => x.slug.localeCompare(y.slug));
      expect(rows.map((r) => [r.slug, r.page_id])).toEqual([['smoke-p6-g3/pp-a', a.id], ['smoke-p6-g3/pp-b', b.id]]);
      const rev = (await engine.executeRaw<{ r: string }>(`SELECT knowledge_revision::text AS r FROM pages WHERE id = $1`, [a.id]))[0]!.r;
      expect(rows[0]!.revision).toBe(rev);
      expect(await engine.listPurgePagesById(src, [c.id])).toEqual([]);
      expect(await engine.listPurgePagesById(src, [])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE source_id IN ($1, $2)`, [src, other]);
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [src, other]);
    }
  },
// end smoke: listPurgePagesById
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
// smoke: listPurgeVersionBodies
  listPurgeVersionBodies: async () => {
    // Reads a source's inline page versions in id order after the cursor: every version of a listed page, plus other versions whose text, title or frontmatter carries the claim; other sources and non-inline bodies are left out.
    const src = 'smoke-p6-g5-purge-src';
    const other = 'smoke-p6-g5-purge-other';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
    try {
      const listed = await engine.putPage('smoke-p6-g5/purge-listed', { type: 'note', title: 'listed', compiled_truth: 'smoke body' }, { sourceId: src });
      const bystander = await engine.putPage('smoke-p6-g5/purge-bystander', { type: 'note', title: 'bystander', compiled_truth: 'smoke body' }, { sourceId: src });
      const foreign = await engine.putPage('smoke-p6-g5/purge-foreign', { type: 'note', title: 'foreign', compiled_truth: 'smoke body' }, { sourceId: other });
      const version = async (pageId: number, body: string, o: { title?: string; frontmatter?: object; storage?: string } = {}): Promise<number> => {
        const [r] = await engine.executeRaw<{ id: number }>(
          `INSERT INTO page_versions(page_id, compiled_truth, timeline, title, frontmatter, body_storage, body_generation)
           VALUES ($1, CASE WHEN $5 = 'inline' THEN $2 END, CASE WHEN $5 = 'inline' THEN 'smoke tl' END, $3, $4::jsonb, $5, CASE WHEN $5 = 'inline' THEN NULL ELSE 1 END) RETURNING id`,
          [pageId, body, o.title ?? 'plain', JSON.stringify(o.frontmatter ?? {}), o.storage ?? 'inline']);
        return r!.id;
      };
      const ofListed = await version(listed.id, 'smoke unrelated text');
      const carriesBody = await version(bystander.id, 'about the Smoke-Needle here');
      const carriesTitle = await version(bystander.id, 'clean body', { title: 'a smoke-needle title' });
      const carriesFrontmatter = await version(bystander.id, 'clean body', { frontmatter: { note: 'smoke-needle' } });
      await version(bystander.id, 'nothing relevant');
      await version(listed.id, 'listed but not inline', { storage: 'segmented' });
      await version(foreign.id, 'foreign smoke-needle');
      const query = { sourceId: src, pageIds: [listed.id], after: 0, needle: 'smoke-needle', escaped: 'smoke-needle' };
      const rows = await engine.listPurgeVersionBodies(query);
      expect(rows.map((r) => Number(r.id))).toEqual([ofListed, carriesBody, carriesTitle, carriesFrontmatter]);
      expect(rows.map((r) => r.slug)).toEqual(['smoke-p6-g5/purge-listed', 'smoke-p6-g5/purge-bystander', 'smoke-p6-g5/purge-bystander', 'smoke-p6-g5/purge-bystander']);
      expect(rows[1]).toMatchObject({ compiled_truth: 'about the Smoke-Needle here', timeline: 'smoke tl', metadata: false });
      expect(rows.map((r) => r.metadata)).toEqual([false, false, true, true]);
      expect((await engine.listPurgeVersionBodies({ ...query, after: carriesBody })).map((r) => Number(r.id))).toEqual([carriesTitle, carriesFrontmatter]);
      expect(await engine.listPurgeVersionBodies({ ...query, sourceId: 'smoke-p6-g5-purge-nobody' })).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = ANY($1::text[])`, [[src, other]]);
    }
  },
// end smoke: listPurgeVersionBodies
// smoke: listRecordedTombstones
  listRecordedTombstones: async () => {
    // Lists soft-deleted pages older than the retention in a source the belief ledger records, oldest first; a recent deletion, a source with no ledger and an unrecorded slot are left out.
    const src = 'smoke-p6-g2-tombstones';
    const bare = 'smoke-p6-g2-tombstones-bare';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, bare]);
    try {
      const old = await engine.putPage('smoke/p6-g2/old-tomb', { type: 'note', title: 'Old', compiled_truth: 'gone.' }, { sourceId: src });
      const recent = await engine.putPage('smoke/p6-g2/recent-tomb', { type: 'note', title: 'Recent', compiled_truth: 'gone.' }, { sourceId: src });
      const noLedger = await engine.putPage('smoke/p6-g2/no-ledger-tomb', { type: 'note', title: 'Bare', compiled_truth: 'gone.' }, { sourceId: bare });
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() - interval '10 days' WHERE id = ANY($1::int[])`, [[old.id, noLedger.id]]);
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE id = $1`, [recent.id]);
      expect(await engine.listRecordedTombstones('1', [])).toEqual([]);
      await engine.executeRaw(
        `INSERT INTO belief_events(event_key, source_id, source_incarnation, slug, subject_kind, subject_key, event_type, trust_tier, visibility, publication_id, ord, state_hash, cause)
           SELECT '\\x01'::bytea, s.id, s.incarnation, 'smoke/p6-g2/coverage', 'coverage', 'smoke-p6-g2', 'smoke', 'unknown', 'private', gen_random_uuid(), 0, 'smoke-p6-g2', '{}'::jsonb
             FROM sources s WHERE s.id = $1`, [src]);
      const rows = await engine.listRecordedTombstones('1', []);
      expect(rows.map((r) => ({ id: Number(r.id), source_id: r.source_id, slug: r.slug }))).toEqual([{ id: old.id, source_id: src, slug: 'smoke/p6-g2/old-tomb' }]);
      expect(typeof rows[0]!.deleted_us).toBe('string');
      expect(await engine.listRecordedTombstones('100000', [])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM belief_events WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = ANY($1::text[])`, [[src, bare]]);
    }
  },
// end smoke: listRecordedTombstones
// smoke: listRequestsCarryingClaim
  listRequestsCarryingClaim: async () => {
    // Returns the source's requests whose intent, outcome or error text carries the claim in any needle form, in sequence order and capped by limit; other sources' and clean requests are not returned.
    const src = 'smoke-p6-g3-req-claim';
    const other = 'smoke-p6-g3-req-claim-other';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
    const req = async (source: string, intent: unknown, message: string | null) => (await engine.executeRaw<{ id: string }>(
      `INSERT INTO persistence_requests(principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent, intent_bytes, terminal_reservation, state, error_message)
         SELECT 'oauth_client', 'smoke-client', gen_random_uuid(), 'put_page', id, incarnation, 'smoke-p6-g3/rc', 'd', '{}'::jsonb, $2::jsonb, 0, 0, 'failed', $3 FROM sources WHERE id = $1 RETURNING id::text AS id`,
      [source, JSON.stringify(intent), message]))[0]!.id;
    try {
      const a = await req(src, { text: 'The Smoke-P6-G3 Claim is here' }, null);
      const b = await req(src, { text: 'clean' }, 'refused: smoke-p6-g3-reason-form');
      await req(src, { text: 'clean too' }, null);
      await req(other, { text: 'The Smoke-P6-G3 Claim is here' }, null);
      const q = { sourceId: src, claimLower: 'smoke-p6-g3 claim', claimJson: 'smoke-p6-g3 \\"claim\\"', reason: 'smoke-p6-g3-reason-form', limit: 10 };
      const rows = await engine.listRequestsCarryingClaim(q);
      expect(rows).toEqual([{ id: a, principal_kind: 'oauth_client', principal_id: 'smoke-client' }, { id: b, principal_kind: 'oauth_client', principal_id: 'smoke-client' }]);
      expect((await engine.listRequestsCarryingClaim({ ...q, limit: 1 })).map((r) => r.id)).toEqual([a]);
      expect(await engine.listRequestsCarryingClaim({ ...q, claimLower: 'smoke-p6-g3 absent', reason: 'smoke-p6-g3-absent-reason' })).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_requests WHERE source_id IN ($1, $2)`, [src, other]);
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [src, other]);
    }
  },
// end smoke: listRequestsCarryingClaim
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
// smoke: listSafeChunksPending
  listSafeChunksPending: async () => {
    // Lists the sources' live pages below the safe chunker version in id order with page kind, whether the re-seal can rebuild them and their body size; a current page, a deleted page and another source's page are left out.
    const src = 'smoke-p6-g6-src-scp';
    const otherSrc = 'smoke-p6-g6-src-scp-o';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1), ($2, $2)', [src, otherSrc]);
    try {
      const mk = async (source: string, slug: string, version: number, extra: { kind?: string; path?: string; deleted?: boolean } = {}) => {
        const page = await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'twelve chars', timeline: '- 2024-01-01 abcde' }, { sourceId: source });
        await engine.executeRaw('UPDATE pages SET chunker_version = $2, page_kind = $3, source_path = $4 WHERE id = $1', [page.id, version, extra.kind ?? 'markdown', extra.path ?? null]);
        if (extra.deleted) await engine.executeRaw('UPDATE pages SET deleted_at = now() WHERE id = $1', [page.id]);
        return page.id;
      };
      const stale = await mk(src, 'smoke-p6-g6/scp-stale', 3);
      const code = await mk(src, 'smoke-p6-g6/scp-code', 1, { kind: 'code', path: 'smoke-p6-g6/x.ts' });
      const codeNoFile = await mk(src, 'smoke-p6-g6/scp-code-nofile', 2, { kind: 'code' });
      await mk(src, 'smoke-p6-g6/scp-current', 4);
      await mk(src, 'smoke-p6-g6/scp-dead', 3, { deleted: true });
      await mk(otherSrc, 'smoke-p6-g6/scp-foreign', 3);
      const rows = await engine.listSafeChunksPending([src]);
      expect(rows.map((r) => [r.id, r.page_kind, r.rebuildable, r.chars])).toEqual([
        [stale, 'markdown', true, 'twelve chars'.length + '- 2024-01-01 abcde'.length],
        [code, 'code', true, 30],
        [codeNoFile, 'code', false, 30],
      ]);
      expect(rows.every((r) => r.source_id === src && typeof r.id === 'number' && typeof r.chars === 'number')).toBe(true);
      expect((await engine.listSafeChunksPending([src, otherSrc])).map((r) => r.slug)).toEqual([
        'smoke-p6-g6/scp-stale', 'smoke-p6-g6/scp-code', 'smoke-p6-g6/scp-code-nofile', 'smoke-p6-g6/scp-foreign']);
      expect(await engine.listSafeChunksPending([])).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM pages WHERE source_id IN ($1, $2)', [src, otherSrc]);
      await engine.executeRaw('DELETE FROM sources WHERE id IN ($1, $2)', [src, otherSrc]);
    }
  },
// end smoke: listSafeChunksPending
// smoke: listSimilarActiveFacts
  listSimilarActiveFacts: async () => {
    // Reports the anchor's embedding flag and entity, then the same-entity, same-model active facts within minCosine, nearest first; an anchor with no embedding yields no rows and a missing anchor yields null.
    const src = 'smoke-p6-g3-similar';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const orthogonal = new Float32Array(DIM);
      orthogonal[1] = 1;
      const base = { source: 'smoke-p6-g3', entity_slug: 'smoke-p6-g3/e', embedding_model: 'smoke-p6-g3-model' };
      const anchor = await engine.insertFact({ ...base, fact: 'smoke-p6-g3 anchor', embedding: unitEmbedding() }, { source_id: src });
      const near = await engine.insertFact({ ...base, fact: 'smoke-p6-g3 near', embedding: unitEmbedding() }, { source_id: src });
      await engine.insertFact({ ...base, fact: 'smoke-p6-g3 far', embedding: orthogonal }, { source_id: src });
      const bare = await engine.insertFact({ ...base, fact: 'smoke-p6-g3 no embedding' }, { source_id: src });
      const q = { sourceId: src, factId: anchor.id, remote: false, excludePrivate: false, minCosine: 0.5, limit: 10 };
      const hit = await engine.listSimilarActiveFacts(q);
      expect(hit.anchor).toEqual({ has_embedding: true, entity_slug: 'smoke-p6-g3/e' });
      expect(hit.rows.map((r) => Number(r.id))).toEqual([near.id]);
      expect(Number(hit.rows[0]!.similarity)).toBeCloseTo(1, 4);
      expect((await engine.listSimilarActiveFacts({ ...q, minCosine: -1 })).rows).toHaveLength(2);
      // Remote readers see only world facts; every candidate here is private.
      expect((await engine.listSimilarActiveFacts({ ...q, remote: true })).rows).toEqual([]);
      expect(await engine.listSimilarActiveFacts({ ...q, factId: bare.id })).toEqual({ anchor: { has_embedding: false, entity_slug: 'smoke-p6-g3/e' }, rows: [] });
      expect(await engine.listSimilarActiveFacts({ ...q, factId: 987_654_321 })).toEqual({ anchor: null, rows: [] });
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listSimilarActiveFacts
// smoke: listStagingPartEdges
  listStagingPartEdges: async () => {
    // Returns the first and last `keep` bytes of each upload part of the source's live stagings in (staging, part) order after the cursor; committed stagings are skipped and a short part returns whole.
    const src = 'smoke-p6-g3-staging-edges';
    const live = 'a3a30007-0000-4000-8000-000000000001';
    const done = 'a3a30007-0000-4000-8000-000000000002';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      for (const [id, state] of [[live, 'open'], [done, 'committed']] as const) {
        await engine.executeRaw(
          `INSERT INTO page_body_stagings(id, kind, principal_kind, principal_id, client_request_id, source_id, source_incarnation, slug, mode, declared_bytes, reserved_bytes, state, idle_expires_at, hard_expires_at)
             SELECT $1::uuid, 'upload', 'local_cli', 'smoke', gen_random_uuid(), id, incarnation, 'smoke-p6-g3/staging', 'create', 10, 10, $3, now() + interval '1 hour', now() + interval '1 hour' FROM sources WHERE id = $2`,
          [id, src, state]);
        for (const [no, hex] of [[0, '68656c6c6f776f726c64'], [1, '6162636465666768'], [2, '6162']] as const) {
          await engine.executeRaw(
            `INSERT INTO page_body_staging_parts(staging_id, part_no, byte_start, byte_len, sha256, body) VALUES ($1::uuid, $2, 0, $3, decode('00', 'hex'), decode($4, 'hex'))`,
            [id, no, hex.length / 2, hex]);
        }
      }
      const text = (b: Uint8Array) => Buffer.from(b).toString();
      const rows = await engine.listStagingPartEdges(src, 3, { id: '00000000-0000-0000-0000-000000000000', part: -1 });
      expect(rows.map((r) => [r.id, r.part_no, text(r.head), text(r.tail)])).toEqual([
        [live, 0, 'hel', 'rld'], [live, 1, 'abc', 'fgh'], [live, 2, 'ab', 'ab']]);
      const after = await engine.listStagingPartEdges(src, 3, { id: live, part: 0 });
      expect(after.map((r) => r.part_no)).toEqual([1, 2]);
      expect(await engine.listStagingPartEdges(src, 3, { id: live, part: 2 })).toEqual([]);
      expect(await engine.listStagingPartEdges('smoke-p6-g3-staging-edges-no-such-source', 3, { id: '00000000-0000-0000-0000-000000000000', part: -1 })).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listStagingPartEdges
// smoke: listStagingsHoldingClaim
  listStagingsHoldingClaim: async () => {
    // Returns the ids of the source's live stagings whose upload parts hold the claim; a staging without it, a committed staging and another source's staging are not returned.
    const src = 'smoke-p6-g3-staging-claim';
    const other = 'smoke-p6-g3-staging-claim-other';
    const ids = { holds: 'a3a30008-0000-4000-8000-000000000001', clean: 'a3a30008-0000-4000-8000-000000000002', done: 'a3a30008-0000-4000-8000-000000000003', foreign: 'a3a30008-0000-4000-8000-000000000004' };
    const claim = 'Smoke-P6-G3 Secret Claim';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
    try {
      const stage = async (id: string, source: string, state: string, body: string) => {
        await engine.executeRaw(
          `INSERT INTO page_body_stagings(id, kind, principal_kind, principal_id, client_request_id, source_id, source_incarnation, slug, mode, declared_bytes, reserved_bytes, state, idle_expires_at, hard_expires_at)
             SELECT $1::uuid, 'upload', 'local_cli', 'smoke', gen_random_uuid(), id, incarnation, 'smoke-p6-g3/staging', 'create', 10, 10, $3, now() + interval '1 hour', now() + interval '1 hour' FROM sources WHERE id = $2`,
          [id, source, state]);
        await engine.executeRaw(
          `INSERT INTO page_body_staging_parts(staging_id, part_no, byte_start, byte_len, sha256, body) VALUES ($1::uuid, 0, 0, $3, decode('00', 'hex'), convert_to($2, 'UTF8'))`,
          [id, body, Buffer.byteLength(body)]);
      };
      await stage(ids.holds, src, 'open', `before ${claim} after`);
      await stage(ids.clean, src, 'open', 'nothing sensitive here');
      await stage(ids.done, src, 'committed', `before ${claim} after`);
      await stage(ids.foreign, other, 'open', `before ${claim} after`);
      expect(await engine.listStagingsHoldingClaim(src, claim)).toEqual([ids.holds]);
      expect(await engine.listStagingsHoldingClaim(other, claim)).toEqual([ids.foreign]);
      expect(await engine.listStagingsHoldingClaim(src, 'smoke-p6-g3 claim nobody stored')).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [src, other]);
    }
  },
// end smoke: listStagingsHoldingClaim
// smoke: listStaleAtoms
  listStaleAtoms: async () => {
    // Lists the live atoms whose origin page is gone (nothing else bound) or changed past them with an unmanaged atom already extracted from the new content, gone first and then by id; imported, origin-less, managed-uncompleted and current atoms are left out, and an atom id narrows to that atom.
    const src = 'smoke-p6-g6-src-lsa';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const origin = await engine.putPage('smoke-p6-g6/lsa-origin', { type: 'note', title: 'Origin', compiled_truth: 'origin body.' }, { sourceId: src });
      const [{ content_hash: originHash, incarnation }] = await engine.executeRaw<{ content_hash: string; incarnation: string }>(
        'SELECT p.content_hash, s.incarnation::text AS incarnation FROM pages p JOIN sources s ON s.id = p.source_id WHERE p.id = $1', [origin.id]);
      const prefix = originHash.slice(0, 16);
      const atom = (slug: string, frontmatter: Record<string, unknown>) =>
        engine.putPage(slug, { type: 'atom', title: slug, compiled_truth: `atom ${slug}`, frontmatter }, { sourceId: src });
      const changed = await atom('smoke-p6-g6/lsa-changed', { source_slug: 'smoke-p6-g6/lsa-origin', source_hash: 'ffffffffffffffff' });
      const current = await atom('smoke-p6-g6/lsa-current', { source_slug: 'smoke-p6-g6/lsa-origin', source_hash: prefix });
      const gone = await atom('smoke-p6-g6/lsa-gone', { source_slug: 'smoke-p6-g6/lsa-missing', source_hash: 'ffffffffffffffff' });
      await atom('smoke-p6-g6/lsa-imported', { source_slug: 'smoke-p6-g6/lsa-missing', imported_from: 'elsewhere' });
      await atom('smoke-p6-g6/lsa-no-origin', { source_slug: '' });
      await atom('smoke-p6-g6/lsa-managed', { source_slug: 'smoke-p6-g6/lsa-origin', source_hash: 'ffffffffffffffff', managed_extraction: 'true' });
      const rows = await engine.listStaleAtoms([src], null);
      expect(rows.map((r) => [r.id, r.class, r.managed, r.slug])).toEqual([
        [gone.id, 'origin_gone', false, 'smoke-p6-g6/lsa-gone'],
        [changed.id, 'origin_changed', false, 'smoke-p6-g6/lsa-changed'],
      ]);
      expect(rows[0]).toMatchObject({ source_id: src, incarnation, origin_slug: 'smoke-p6-g6/lsa-missing', origin_page_id: null, origin_hash: null, evidence: null });
      expect(rows[1]).toMatchObject({ origin_slug: 'smoke-p6-g6/lsa-origin', origin_page_id: origin.id, origin_hash: originHash, evidence: `unmanaged:${current.id}` });
      expect(typeof rows[1]!.revision).toBe('string');
      expect(rows[1]!.chars).toBe('atom smoke-p6-g6/lsa-changed'.length);
      expect((await engine.listStaleAtoms([src], changed.id)).map((r) => r.id)).toEqual([changed.id]);
      expect(await engine.listStaleAtoms([src], current.id)).toEqual([]);
      expect(await engine.listStaleAtoms([], null)).toEqual([]);
      await engine.executeRaw('UPDATE pages SET deleted_at = now() WHERE id = $1', [origin.id]);
      expect((await engine.listStaleAtoms([src], null)).map((r) => [r.class, r.origin_hash]).filter((r) => r[0] === 'origin_gone').length).toBe(4);
    } finally {
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: listStaleAtoms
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
// smoke: listUnreviewedSyncTombstones
  listUnreviewedSyncTombstones: async () => {
    // Lists the managed-sync tombstones whose content no live page of their source holds, oldest first, marking those older than the cutoff expired; a tombstone no sync made and one a live twin backs are left out.
    const src = 'smoke-p6-g6-src-ust';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const mk = async (slug: string, hash: string, ageHours: number | null, syncMade: boolean) => {
        const page = await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `body of ${slug}` }, { sourceId: src });
        await engine.executeRaw('UPDATE pages SET content_hash = $2 WHERE id = $1', [page.id, hash]);
        if (ageHours !== null) {
          await engine.executeRaw(`UPDATE pages SET deleted_at = now() - ($2 || ' hours')::interval WHERE id = $1`, [page.id, String(ageHours)]);
          if (syncMade) {
            await engine.executeRaw(
              `INSERT INTO op_checkpoints (op, fingerprint, completed_keys) SELECT 'sync-delete-tombstone', id::text, jsonb_build_array(jsonb_build_object('deleted_at', deleted_at)) FROM pages WHERE id = $1`, [page.id]);
          }
        }
        return page.id;
      };
      const old = await mk('smoke-p6-g6/ust-old', 'smoke-p6-g6-ust-h1', 48, true);
      const fresh = await mk('smoke-p6-g6/ust-fresh', 'smoke-p6-g6-ust-h2', 1, true);
      await mk('smoke-p6-g6/ust-manual', 'smoke-p6-g6-ust-h3', 5, false);
      await mk('smoke-p6-g6/ust-backed', 'smoke-p6-g6-ust-h4', 5, true);
      await mk('smoke-p6-g6/ust-twin', 'smoke-p6-g6-ust-h4', null, false);
      const mine = async (hours: number) => (await engine.listUnreviewedSyncTombstones(hours)).filter((r) => r.source_id === src);
      expect((await mine(24)).map((r) => [r.id, r.slug, r.expired])).toEqual([[old, 'smoke-p6-g6/ust-old', true], [fresh, 'smoke-p6-g6/ust-fresh', false]]);
      expect((await mine(0)).map((r) => r.expired)).toEqual([true, true]);
      expect((await mine(100000)).map((r) => r.expired)).toEqual([false, false]);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = 'sync-delete-tombstone' AND fingerprint IN (SELECT id::text FROM pages WHERE source_id = $1)`, [src]);
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: listUnreviewedSyncTombstones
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
// smoke: lockBodyStagingState
  lockBodyStagingState: async () => {
    // Reads a body staging's current state by id, so a state change shows on the next read; an unknown staging id gives null.
    const src = 'smoke-p6-g5-staging';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const [staging] = await engine.executeRaw<{ id: string }>(
        `INSERT INTO page_body_stagings(id, kind, principal_kind, principal_id, client_request_id, source_id, source_incarnation, slug, mode, declared_bytes, reserved_bytes, idle_expires_at, hard_expires_at)
         SELECT gen_random_uuid(), 'put', 'local_cli', 'smoke-p6-g5', gen_random_uuid(), s.id, s.incarnation, 'smoke-p6-g5/staged', 'create', 10, 10, now() + interval '1 hour', now() + interval '2 hours'
           FROM sources s WHERE s.id = $1 RETURNING id::text AS id`, [src]);
      const id = staging!.id;
      expect(await engine.lockBodyStagingState(id)).toBe('open');
      await engine.executeRaw(`UPDATE page_body_stagings SET state = 'sealed' WHERE id = $1::uuid`, [id]);
      expect(await engine.lockBodyStagingState(id)).toBe('sealed');
      // Inside a transaction the read answers the same (the row lock itself is not observable on a single PGLite connection).
      expect(await engine.transaction((tx) => tx.lockBodyStagingState(id))).toBe('sealed');
      expect(await engine.lockBodyStagingState('00000000-0000-4000-8000-0000000065b1')).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: lockBodyStagingState
// smoke: lockPurgeSource
  lockPurgeSource: async () => {
    // Returns the source's incarnation and archived flag, and null for a source that does not exist.
    const [live, archived] = ['smoke-p6-g3-lock-live', 'smoke-p6-g3-lock-archived'];
    try {
      await engine.executeRaw(`INSERT INTO sources(id, name, archived) VALUES ($1, $1, false), ($2, $2, true)`, [live, archived]);
      const inc = (await engine.executeRaw<{ i: string }>(`SELECT incarnation::text AS i FROM sources WHERE id = $1`, [live]))[0]!.i;
      expect(await engine.lockPurgeSource(live)).toEqual({ incarnation: inc, archived: false });
      expect((await engine.lockPurgeSource(archived))!.archived).toBe(true);
      expect(await engine.lockPurgeSource('smoke-p6-g3-lock-no-such-source')).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [live, archived]);
    }
  },
// end smoke: lockPurgeSource
// smoke: patchOauthClient
  patchOauthClient: async () => {
    // Patches only the named columns and returns the row after with the five patchable columns before (null clears, an omitted key is untouched); the guards (live, unless_surface_set_by, client_secret_hash_is) and an unknown client give null without writing, and a CHECK-refused value throws.
    const id = 'smoke-p6-g3-oauth-patch';
    const gone = 'smoke-p6-g3-oauth-patch-gone';
    await engine.executeRaw(`INSERT INTO oauth_clients(client_id, client_name, client_secret_hash, token_ttl, surface, surface_set_by) VALUES ($1, $1, 'hash-1', 300, 'cli', 'smoke-setter')`, [id]);
    await engine.executeRaw(`INSERT INTO oauth_clients(client_id, client_name, client_secret_hash, deleted_at) VALUES ($1, $1, 'hash-gone', now())`, [gone]);
    const read = async (clientId: string) => (await engine.executeRaw<Record<string, unknown>>(`SELECT client_secret_hash, token_ttl, min_trust, surface, surface_set_by FROM oauth_clients WHERE client_id = $1`, [clientId]))[0]!;
    try {
      const first = await engine.patchOauthClient(id, { token_ttl: 600, min_trust: 'agent_written' });
      expect(first!.before).toEqual({ client_secret_hash: 'hash-1', token_ttl: 300, min_trust: null, surface: 'cli', surface_set_by: 'smoke-setter' });
      expect(first!.row).toMatchObject({ client_id: id, token_ttl: 600, min_trust: 'agent_written', client_secret_hash: 'hash-1', surface: 'cli' });
      expect(await read(id)).toEqual({ client_secret_hash: 'hash-1', token_ttl: 600, min_trust: 'agent_written', surface: 'cli', surface_set_by: 'smoke-setter' });
      const cleared = await engine.patchOauthClient(id, { surface: null, token_ttl: undefined });
      expect(cleared!.before.surface).toBe('cli');
      expect((await read(id)).surface).toBeNull();
      expect((await read(id)).token_ttl).toBe(600);
      expect(await engine.patchOauthClient(id, { surface: 'web' }, { unless_surface_set_by: 'smoke-setter' })).toBeNull();
      expect((await read(id)).surface).toBeNull();
      expect(await engine.patchOauthClient(id, { client_secret_hash: 'hash-2' }, { client_secret_hash_is: 'stale-hash' })).toBeNull();
      expect((await read(id)).client_secret_hash).toBe('hash-1');
      const swapped = await engine.patchOauthClient(id, { client_secret_hash: 'hash-2' }, { client_secret_hash_is: 'hash-1', live: true });
      expect(swapped!.row.client_secret_hash).toBe('hash-2');
      expect(await engine.patchOauthClient(gone, { token_ttl: 1 }, { live: true })).toBeNull();
      expect((await engine.patchOauthClient(gone, { token_ttl: 1 }))!.row.token_ttl).toBe(1);
      expect(await engine.patchOauthClient('smoke-p6-g3-oauth-patch-missing', { token_ttl: 1 })).toBeNull();
      await expect(engine.patchOauthClient(id, { min_trust: 'smoke-not-a-tier' })).rejects.toThrow();
      expect((await read(id)).min_trust).toBe('agent_written');
    } finally {
      await engine.executeRaw(`DELETE FROM oauth_clients WHERE client_id IN ($1, $2)`, [id, gone]);
    }
  },
// end smoke: patchOauthClient
// smoke: probeUntypedPathPrefix
  probeUntypedPathPrefix: async () => {
    // Counts the live untyped pages under a path prefix and samples their slugs in byte order, narrowed to one source when given; no match gives { count: 0, sample: [] }.
    const [srcA, srcB] = ['smoke-p6-g3-untyped-a', 'smoke-p6-g3-untyped-b'];
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [srcA, srcB]);
    try {
      const mk = (slug: string, src: string, type: string, path: string) =>
        engine.putPage(slug, { type, title: slug, compiled_truth: 'u', source_path: path }, { sourceId: src });
      await mk('smoke-p6-g3/untyped-b', srcA, 'note', 'smoke-p6-g3-untyped/b.md');
      await mk('smoke-p6-g3/untyped-a', srcA, 'note', 'smoke-p6-g3-untyped/a.md');
      await mk('smoke-p6-g3/untyped-typed', srcA, 'note', 'smoke-p6-g3-untyped/typed.md');
      await mk('smoke-p6-g3/untyped-other-source', srcB, 'note', 'smoke-p6-g3-untyped/c.md');
      await mk('smoke-p6-g3/untyped-gone', srcA, 'note', 'smoke-p6-g3-untyped/gone.md');
      await engine.executeRaw(
        `UPDATE pages SET type = '' WHERE slug IN ('smoke-p6-g3/untyped-a', 'smoke-p6-g3/untyped-b', 'smoke-p6-g3/untyped-other-source', 'smoke-p6-g3/untyped-gone') AND source_id IN ($1, $2)`, [srcA, srcB]);
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE source_id = $1 AND slug = 'smoke-p6-g3/untyped-gone'`, [srcA]);
      expect(await engine.probeUntypedPathPrefix('smoke-p6-g3-untyped/')).toEqual({
        count: 3, sample: ['smoke-p6-g3/untyped-a', 'smoke-p6-g3/untyped-b', 'smoke-p6-g3/untyped-other-source'] });
      expect(await engine.probeUntypedPathPrefix('smoke-p6-g3-untyped/', srcA)).toEqual({
        count: 2, sample: ['smoke-p6-g3/untyped-a', 'smoke-p6-g3/untyped-b'] });
      expect(await engine.probeUntypedPathPrefix('smoke-p6-g3-untyped/typed')).toEqual({ count: 0, sample: [] });
      expect(await engine.probeUntypedPathPrefix('smoke-p6-g3-untyped-nothing/')).toEqual({ count: 0, sample: [] });
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [srcA, srcB]);
    }
  },
// end smoke: probeUntypedPathPrefix
// smoke: readChunkVectorColumn
  readChunkVectorColumn: async () => {
    // A vector column answers its declared width; a column that does not exist answers it does not.
    expect(await engine.readChunkVectorColumn('embedding')).toEqual({ exists: true, dims: DIM });
    expect(await engine.readChunkVectorColumn('embedding_image')).toEqual({ exists: true, dims: 1024 });
    expect(await engine.readChunkVectorColumn('smoke_p6_g1_no_such_column')).toEqual({ exists: false, dims: null });
  },
// end smoke: readChunkVectorColumn
// smoke: readClientOpUsage
  readClientOpUsage: async () => {
    // Counts the successful requests of the trailing days per token and operation with the newest request time; a failed request, an older request and a request with no token are not counted.
    try {
      const log = (status: string, daysAgo: number, token: string | null = 'smoke-p6-g2-token') => engine.executeRaw(
        `INSERT INTO mcp_request_log(token_name, operation, status, created_at) VALUES ($1, 'smoke-p6-g2-op', $2, now() - ($3 || ' days')::interval)`, [token, status, String(daysAgo)]);
      await log('success', 0);
      await log('success_with_warnings', 0);
      await log('accepted_pending', 0);
      await log('error', 0);
      await log('success', 10);
      await log('success', 0, null);
      const mine = async (days: number) => (await engine.readClientOpUsage(days)).filter((r) => r.operation === 'smoke-p6-g2-op');
      const recent = await mine(1);
      expect(recent).toHaveLength(1);
      expect(recent[0]).toMatchObject({ token_name: 'smoke-p6-g2-token', operation: 'smoke-p6-g2-op' });
      expect(Number(recent[0]!.n)).toBe(3);
      expect(Date.now() - new Date(recent[0]!.last_seen as string | Date).getTime()).toBeLessThan(60_000);
      expect(Number((await mine(30))[0]!.n)).toBe(4);
    } finally {
      await engine.executeRaw(`DELETE FROM mcp_request_log WHERE operation = 'smoke-p6-g2-op'`);
    }
  },
// end smoke: readClientOpUsage
// smoke: readEffectBytes
  readEffectBytes: async () => {
    // A request's effect size is the bytes its effect rows take; a request with no effect rows, or an unknown one, answers 0.
    const src = 'smoke-p6-g1-effects';
    let wt = '';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const inc = (await engine.executeRaw<{ incarnation: string }>(`SELECT incarnation::text AS incarnation FROM sources WHERE id = $1`, [src]))[0].incarnation;
      wt = (await engine.executeRaw<{ id: string }>(`INSERT INTO persistence_worktrees DEFAULT VALUES RETURNING id`))[0].id;
      const mk = async (slug: string) => (await engine.executeRaw<{ id: string }>(
        `INSERT INTO persistence_requests(principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, worktree_id, digest, authority, intent_bytes, terminal_reservation, state, intent)
         VALUES ('application', 'smoke-p6-g1', gen_random_uuid(), 'put_page', $1, $2, $3, $4, 'd-' || $3, '{}'::jsonb, 10, 100, 'queued', '{}'::jsonb) RETURNING id`, [src, inc, slug, wt]))[0].id;
      const withEffects = await mk('smoke-p6-g1/effects-a');
      const without = await mk('smoke-p6-g1/effects-b');
      expect(await engine.readEffectBytes(withEffects)).toBe(0);
      await engine.executeRaw(`INSERT INTO persistence_effects(request_id, kind, data) VALUES ($1, 'a', '{"x":1}'::jsonb), ($1, 'b', '{}'::jsonb)`, [withEffects]);
      const bytes = await engine.readEffectBytes(withEffects);
      expect(typeof bytes).toBe('number');
      expect(bytes).toBeGreaterThan(0);
      expect(await engine.readEffectBytes(without)).toBe(0);
      expect(await engine.readEffectBytes('33333333-3333-4333-8333-333333333333')).toBe(0);
    } finally {
      if (wt) {
        await engine.executeRaw(`DELETE FROM persistence_effects WHERE request_id IN (SELECT id FROM persistence_requests WHERE worktree_id = $1)`, [wt]);
        await engine.executeRaw(`DELETE FROM persistence_requests WHERE worktree_id = $1`, [wt]);
        await engine.executeRaw(`DELETE FROM persistence_worktrees WHERE id = $1`, [wt]);
      }
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: readEffectBytes
// smoke: readEmbeddingIdentity
  readEmbeddingIdentity: async () => {
    // The brain's embedding identity is the configured model and the dimensions of its stored vector column.
    expect(await engine.readEmbeddingIdentity()).toEqual({ model: 'openai:text-embedding-3-large', dimensions: DIM });
  },
// end smoke: readEmbeddingIdentity
// smoke: readFactsFtsIndexState
  readFactsFtsIndexState: async () => {
    // Returns null for an index that does not exist and, for the live facts full-text index, whether it is valid and its definition.
    expect(await engine.readFactsFtsIndexState('smoke_p6_g5_no_such_index')).toBeNull();
    const state = await engine.readFactsFtsIndexState('idx_facts_fts');
    expect(state).not.toBeNull();
    expect(state!.valid).toBe(true);
    expect(state!.def).toContain('idx_facts_fts');
    expect(state!.def).toContain('ON public.facts');
  },
// end smoke: readFactsFtsIndexState
// smoke: readHeldConcept
  readHeldConcept: async () => {
    // A synthesized concept tombstone with an open needs_rederive mark reads its delete instant (microsecond text); a live page, a missing id or a lapsed mark read null.
    const src = 'smoke-p6-g6-src-rhc';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      expect(await engine.readHeldConcept(999_999_999)).toBeNull();
      const page = await engine.putPage('smoke-p6-g6/rhc', { type: 'concept', title: 'Rhc', compiled_truth: 'c.', frontmatter: { synthesized_by: 'synthesize_concepts-v1' } }, { sourceId: src });
      expect(await engine.readHeldConcept(page.id)).toBeNull(); // live
      await engine.executeRaw('UPDATE pages SET deleted_at = now() WHERE id = $1', [page.id]);
      expect(await engine.readHeldConcept(page.id)).toBeNull(); // no rederive mark
      await engine.executeRaw(`INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason, marked_at) SELECT 'pages', id::text, source_id, 'smoke', deleted_at FROM pages WHERE id = $1`, [page.id]);
      const held = await engine.readHeldConcept(page.id);
      expect(held!.deleted_us).toMatch(/^\d{14,}$/);
      const [check] = await engine.executeRaw<{ us: string }>('SELECT floor(extract(epoch FROM deleted_at)*1000000)::bigint::text AS us FROM pages WHERE id = $1', [page.id]);
      expect(held!.deleted_us).toBe(check.us);
      await engine.executeRaw(`UPDATE needs_rederive SET marked_at = marked_at - interval '1 second' WHERE source_id = $1`, [src]);
      expect(await engine.readHeldConcept(page.id)).toBeNull(); // the mark no longer sits at the delete
    } finally {
      await engine.executeRaw(`DELETE FROM needs_rederive WHERE source_id = $1`, [src]);
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: readHeldConcept
// smoke: readLivePagesByIds
  readLivePagesByIds: async () => {
    // Reads the named live pages of the source with their revision and recorded path; a soft-deleted page, an unknown id, another source and an empty id list read nothing.
    const src = 'smoke-p6-g2-live-by-ids';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const live = await engine.putPage('smoke/p6-g2/ids-live', { type: 'note', title: 'Live', compiled_truth: 'live.' }, { sourceId: src });
      const gone = await engine.putPage('smoke/p6-g2/ids-gone', { type: 'note', title: 'Gone', compiled_truth: 'gone.' }, { sourceId: src });
      await engine.executeRaw(`UPDATE pages SET source_path = 'ids/live.md' WHERE id = $1`, [live.id]);
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE id = $1`, [gone.id]);
      const rows = await engine.readLivePagesByIds(src, [live.id, gone.id, 987_654_321]);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ id: live.id, slug: 'smoke/p6-g2/ids-live', source_path: 'ids/live.md' });
      expect(rows[0]!.revision).toMatch(/^[0-9a-f]{8}-/);
      expect(await engine.readLivePagesByIds('smoke-p6-g2-no-such-source', [live.id])).toEqual([]);
      expect(await engine.readLivePagesByIds(src, [])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: readLivePagesByIds
// smoke: readMcpRollupPrunedBefore
  readMcpRollupPrunedBefore: async () => {
    // Reads the newest pruned_through of the request log tally with the database clock; a row pruned later moves it, and removing that row restores the earlier answer.
    try {
      const before = await engine.readMcpRollupPrunedBefore();
      expect(Math.abs(new Date(before.now as string | Date).getTime() - Date.now())).toBeLessThan(120_000);
      await engine.executeRaw(`INSERT INTO mcp_request_log_rollup(token_name, requests, last_used_at, pruned_through) VALUES ('smoke-p6-g2-token', 1, '2999-01-01T00:00:00Z', '2999-01-01T00:00:00Z')`);
      const after = await engine.readMcpRollupPrunedBefore();
      expect(new Date(after.pruned_before as string | Date).toISOString()).toBe('2999-01-01T00:00:00.000Z');
      await engine.executeRaw(`DELETE FROM mcp_request_log_rollup WHERE token_name = 'smoke-p6-g2-token'`);
      const restored = await engine.readMcpRollupPrunedBefore();
      expect(restored.pruned_before === null ? null : new Date(restored.pruned_before as string | Date).toISOString())
        .toBe(before.pruned_before === null ? null : new Date(before.pruned_before as string | Date).toISOString());
    } finally {
      await engine.executeRaw(`DELETE FROM mcp_request_log_rollup WHERE token_name LIKE 'smoke-p6-g2%'`);
    }
  },
// end smoke: readMcpRollupPrunedBefore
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
// smoke: readPurgeSourceLocalPath
  readPurgeSourceLocalPath: async () => {
    // Returns the source's checkout path, and null for a source without one or one that does not exist.
    const [withPath, without] = ['smoke-p6-g3-localpath-with', 'smoke-p6-g3-localpath-without'];
    try {
      await engine.executeRaw(`INSERT INTO sources(id, name, local_path) VALUES ($1, $1, '/smoke-p6-g3/checkout'), ($2, $2, NULL)`, [withPath, without]);
      expect(await engine.readPurgeSourceLocalPath(withPath)).toBe('/smoke-p6-g3/checkout');
      expect(await engine.readPurgeSourceLocalPath(without)).toBeNull();
      expect(await engine.readPurgeSourceLocalPath('smoke-p6-g3-localpath-no-such-source')).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [withPath, without]);
    }
  },
// end smoke: readPurgeSourceLocalPath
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
// smoke: readSourceLocalPath
  readSourceLocalPath: async () => {
    // Returns a source's checkout path; a source with no path and an unknown id both give null.
    const withPath = 'smoke-p6-g5-local-path';
    const without = 'smoke-p6-g5-no-local-path';
    await engine.executeRaw(`INSERT INTO sources(id, name, local_path) VALUES ($1, $1, '/smoke-p6-g5/repo')`, [withPath]);
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [without]);
    try {
      expect(await engine.readSourceLocalPath(withPath)).toBe('/smoke-p6-g5/repo');
      expect(await engine.readSourceLocalPath(without)).toBeNull();
      expect(await engine.readSourceLocalPath('smoke-p6-g5-local-path-nobody')).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = ANY($1::text[])`, [[withPath, without]]);
    }
  },
// end smoke: readSourceLocalPath
// smoke: rechainBeliefPriorHash
  rechainBeliefPriorHash: async () => {
    // Re-points the subject's events after the cursor whose prior hash is the old hash to the new hash; earlier events, other hashes and other subjects keep theirs.
    const src = 'smoke-p6-g6-bel-rch';
    const ev = async (key: string, subject: string, prior: string | null) =>
      Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO belief_events (event_key, source_id, source_incarnation, slug, subject_kind, subject_key, event_type, trust_tier, visibility, publication_id, ord, state_hash, cause, prior_hash)
         VALUES (convert_to($1, 'UTF8'), $2, '00000000-0000-4000-8000-0000000006d0'::uuid, 'smoke-p6-g6/bel', 'fact', $3, 'smoke', 'unknown', 'private', '00000000-0000-4000-8000-0000000006d1'::uuid, 0, 'sh', '{}'::jsonb, $4) RETURNING id`,
        [`${src}:${key}`, src, subject, prior]))[0]!.id);
    try {
      const early = await ev('early', 'rch-a', 'old-h');
      const later = await ev('later', 'rch-a', 'old-h');
      const differs = await ev('differs', 'rch-a', 'other-h');
      const foreign = await ev('foreign', 'rch-b', 'old-h');
      expect(await engine.rechainBeliefPriorHash({ sourceId: src, subjectKey: 'rch-a', oldHash: 'old-h', newHash: 'new-h', afterId: early })).toBeUndefined();
      const rows = await engine.executeRaw<{ id: string; prior_hash: string | null }>('SELECT id, prior_hash FROM belief_events WHERE source_id = $1', [src]);
      const prior = new Map(rows.map((r) => [Number(r.id), r.prior_hash]));
      expect(prior.get(early)).toBe('old-h');
      expect(prior.get(later)).toBe('new-h');
      expect(prior.get(differs)).toBe('other-h');
      expect(prior.get(foreign)).toBe('old-h');
    } finally {
      await engine.executeRaw('DELETE FROM belief_events WHERE source_id = $1', [src]);
    }
  },
// end smoke: rechainBeliefPriorHash
// smoke: recordOwedPurgeRows
  recordOwedPurgeRows: async () => {
    // Records an owed purge only for a tombstoned page and only once per tombstone, and binds a park that holds the same request to that tombstone; a live page records nothing.
    const src = 'smoke-p6-g6-src-owe';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const live = await engine.putPage('smoke-p6-g6/owe-live', { type: 'note', title: 'Live', compiled_truth: 'body.' }, { sourceId: src });
      const dead = await engine.putPage('smoke-p6-g6/owe-dead', { type: 'note', title: 'Dead', compiled_truth: 'body.' }, { sourceId: src });
      await engine.executeRaw('UPDATE pages SET deleted_at = now() WHERE id = $1', [dead.id]);
      expect(await engine.recordOwedPurgeRows(live.id, 'req-live')).toEqual({ owed: 0, held: 0 });
      expect(await engine.recordOwedPurgeRows(dead.id, 'req-dead')).toEqual({ owed: 1, held: 0 });
      const doc = async () => (await engine.executeRaw<{ doc: Record<string, unknown> }>(
        `SELECT completed_keys->0 AS doc FROM op_checkpoints WHERE op = $1 AND fingerprint = $2`, ['owed-page-purge', String(dead.id)]))[0]?.doc;
      const [stamp] = await engine.executeRaw<{ us: string }>(`SELECT floor(extract(epoch FROM deleted_at)*1000000)::bigint::text AS us FROM pages WHERE id = $1`, [dead.id]);
      expect(await doc()).toMatchObject({ source_id: src, request_id: 'req-dead', deleted_us: stamp!.us });
      expect(Number((await doc())!.page_id)).toBe(dead.id);
      // The same tombstone keeps its record, whoever asks again.
      expect(await engine.recordOwedPurgeRows(dead.id, 'req-other')).toEqual({ owed: 0, held: 0 });
      expect(await doc()).toMatchObject({ request_id: 'req-dead' });
      expect(await engine.executeRaw('SELECT 1 FROM op_checkpoints WHERE op = $1 AND fingerprint = $2', ['owed-page-purge', String(live.id)])).toEqual([]);
      // A park holding the same request is bound to the tombstone.
      await engine.upsertDerivedOriginPark(dead.id, { source_id: src, slug: 'smoke-p6-g6/owe-dead', page_id: dead.id, blocking_slug: null, code: null, reason: 'held', parked_at: '2026-01-01T00:00:00.000Z', held_request_id: 'req-dead' });
      expect(await engine.recordOwedPurgeRows(dead.id, 'req-dead')).toEqual({ owed: 0, held: 1 });
      const [park] = await engine.executeRaw<{ doc: Record<string, unknown> }>(`SELECT completed_keys->0 AS doc FROM op_checkpoints WHERE op = 'derived-origin-park' AND fingerprint = $1`, [String(dead.id)]);
      expect(park!.doc).toMatchObject({ held_request_id: 'req-dead', held_deleted_us: stamp!.us });
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op IN ('owed-page-purge', 'derived-origin-park') AND fingerprint IN (SELECT id::text FROM pages WHERE source_id = $1)`, [src]);
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: recordOwedPurgeRows
// smoke: redactPurgedBeliefKeys
  redactPurgedBeliefKeys: async () => {
    // Clears value, value hash and prior hash and marks purged on the source's fact and take events with a purged fingerprint and on every event of the purged lifetimes, answering how many it marked; a second run, other sources and the legacy-claims form of the call change nothing more.
    const src = 'smoke-p6-g6-bel-red2';
    const otherSrc = 'smoke-p6-g6-bel-red2-o';
    const life = '00000000-0000-4000-8000-0000000006f1';
    const ev = async (source: string, key: string, kind: string, fp: string | null, lifetime: string | null) =>
      Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO belief_events (event_key, source_id, source_incarnation, page_lifetime, slug, subject_kind, subject_key, event_type, trust_tier, visibility, publication_id, ord, state_hash, cause, claim_fp, value, value_hash, prior_hash)
         VALUES (convert_to($1, 'UTF8'), $2, '00000000-0000-4000-8000-0000000006d0'::uuid, $3::uuid, 'smoke-p6-g6/bel', $4, $5, 'smoke', 'unknown', 'private', '00000000-0000-4000-8000-0000000006d1'::uuid, 0, 'sh', '{}'::jsonb, $6, '{"fact":"x"}'::jsonb, 'vh', 'ph') RETURNING id`,
        [`${source}:${key}`, source, lifetime, kind, key, fp]))[0]!.id);
    try {
      const factHit = await ev(src, 'f-hit', 'fact', 'purged-fp', null);
      const takeHit = await ev(src, 't-hit', 'take', 'purged-fp', null);
      const lifeHit = await ev(src, 'l-hit', 'page', null, life);
      const miss = await ev(src, 'f-miss', 'fact', 'kept-fp', null);
      const linkMiss = await ev(src, 'link-miss', 'link', 'purged-fp', null);
      const foreign = await ev(otherSrc, 'f-foreign', 'fact', 'purged-fp', null);
      const input = { sourceId: src, claimFps: ['purged-fp'], lifetimes: [life], legacyClaims: [] as string[] };
      expect(await engine.redactPurgedBeliefKeys(input)).toBe(3);
      const read = async () => new Map((await engine.executeRaw<{ id: string; value: unknown; value_hash: string | null; prior_hash: string | null; purged: boolean }>(
        'SELECT id, value, value_hash, prior_hash, purged FROM belief_events WHERE source_id IN ($1, $2)', [src, otherSrc])).map((r) => [Number(r.id), r]));
      let rows = await read();
      for (const id of [factHit, takeHit, lifeHit]) expect(rows.get(id)).toMatchObject({ value: null, value_hash: null, prior_hash: null, purged: true });
      for (const id of [miss, linkMiss, foreign]) expect(rows.get(id)).toMatchObject({ value_hash: 'vh', prior_hash: 'ph', purged: false });
      // Already cleared events are skipped, so a repeat marks none.
      expect(await engine.redactPurgedBeliefKeys(input)).toBe(0);
      // The legacy-claims form runs the same clearing (on PGLite the old and current fingerprints agree) and redacts nothing else.
      expect(await engine.redactPurgedBeliefKeys({ ...input, legacyClaims: ['smoke-p6-g6 legacy claim'] })).toBe(0);
      rows = await read();
      expect(rows.get(miss)).toMatchObject({ value_hash: 'vh', purged: false });
      const other = await ev(src, 'f-second', 'fact', 'second-fp', null);
      expect(await engine.redactPurgedBeliefKeys({ sourceId: src, claimFps: ['second-fp'], lifetimes: [], legacyClaims: ['smoke-p6-g6 legacy claim'] })).toBe(1);
      expect((await read()).get(other)).toMatchObject({ value: null, purged: true });
    } finally {
      await engine.executeRaw('DELETE FROM belief_events WHERE source_id IN ($1, $2)', [src, otherSrc]);
    }
  },
// end smoke: redactPurgedBeliefKeys
// smoke: redactWriteRequestRow
  redactWriteRequestRow: async () => {
    // A redacted request keeps its row but drops its intent and error message, is marked compacted, and records the terminal reservation, outcome and error detail.
    const src = 'smoke-p6-g1-redact';
    let wt = '';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const inc = (await engine.executeRaw<{ incarnation: string }>(`SELECT incarnation::text AS incarnation FROM sources WHERE id = $1`, [src]))[0].incarnation;
      wt = (await engine.executeRaw<{ id: string }>(`INSERT INTO persistence_worktrees DEFAULT VALUES RETURNING id`))[0].id;
      const id = (await engine.executeRaw<{ id: string }>(
        `INSERT INTO persistence_requests(principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, worktree_id, digest, authority, intent_bytes, terminal_reservation, state, intent, error_code, error_message)
         VALUES ('application', 'smoke-p6-g1', gen_random_uuid(), 'put_page', $1, $2, 'smoke-p6-g1/redact', $3, 'smoke-p6-g1-digest', '{}'::jsonb, 10, 100, 'failed', '{"secret":"x"}'::jsonb, 'storage_error', 'smoke-p6-g1 boom')
         RETURNING id`, [src, inc, wt]))[0].id;
      const read = async () => (await engine.executeRaw<any>(
        `SELECT intent, compacted, error_message, terminal_reservation, outcome, error_detail FROM persistence_requests WHERE id = $1`, [id]))[0];
      expect(await read()).toMatchObject({ intent: { secret: 'x' }, compacted: false, error_message: 'smoke-p6-g1 boom', terminal_reservation: 100 });
      expect(await engine.redactWriteRequestRow({ id, terminalReservation: 7, outcome: { a: 1 }, errorDetail: { b: 2 } } as any)).toBeUndefined();
      const after = await read();
      expect(after.intent).toBeNull();
      expect(after.compacted).toBe(true);
      expect(after.error_message).toBeNull();
      expect(Number(after.terminal_reservation)).toBe(7);
      expect(after.outcome).toEqual({ a: 1 });
      expect(after.error_detail).toEqual({ b: 2 });
    } finally {
      if (wt) {
        await engine.executeRaw(`DELETE FROM persistence_requests WHERE worktree_id = $1`, [wt]);
        await engine.executeRaw(`DELETE FROM persistence_worktrees WHERE id = $1`, [wt]);
      }
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: redactWriteRequestRow
// smoke: refreshStore
  refreshStore: async () => {
    // A worktree refresh moves draining, fenced, completed under its status guards, allows one open refresh per worktree, and reads back by id and worktree.
    const src = 'smoke-p6-g1-refresh';
    const principal = '55555555-5555-4555-8555-555555555501';
    const unknown = '44444444-4444-4444-8444-444444444401';
    const oldHead = 'a'.repeat(40);
    const targetHead = 'b'.repeat(40);
    const replanned = 'c'.repeat(40);
    let wt = '';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      wt = (await engine.executeRaw<{ id: string }>(`INSERT INTO persistence_worktrees DEFAULT VALUES RETURNING id`))[0].id;
      const store: any = await engine.refreshStore();
      const spec = { worktreeId: wt, sourceIds: [src], principalId: principal, ownerEpoch: '0', topologyGeneration: '1', oldHead, targetHead, upstreamRef: 'refs/smoke-p6-g1', preserved: [], outcome: {} };
      expect(await store.readActive(wt)).toBeNull();
      const row = await store.insertDraining(spec);
      expect(row.state).toBe('draining');
      expect(await store.insertDraining(spec).then(() => null, (e: any) => e.code)).toBe('23505');
      expect((await store.readActive(wt)).id).toBe(row.id);
      expect((await store.read(row.id)).state).toBe('draining');
      expect(await store.read(unknown)).toBeNull();
      expect(await store.readActive(unknown)).toBeNull();
      expect(await store.newest(wt)).toMatchObject({ state: 'draining', source_ids: [src] });
      expect(await store.blocking(wt)).toMatchObject({ id: row.id, state: 'draining' });
      expect(await store.transition(row.id, ['fenced'], 'merged', {}, false)).toBe(false);
      expect(await store.transition(row.id, ['draining'], 'fenced', { a: 1 }, false)).toBe(true);
      expect((await store.replan(row.id, oldHead, replanned)).target_head).toBe(replanned);
      expect(await store.transition(row.id, ['fenced'], 'completed', {}, true)).toBe(true);
      expect((await store.read(row.id)).completed_at).not.toBeNull();
      expect(await store.completedTargets(wt, 'refs/smoke-p6-g1')).toEqual([replanned]);
      expect(await store.readActive(wt)).toBeNull();
    } finally {
      if (wt) {
        await engine.executeRaw(`DELETE FROM persistence_worktree_refreshes WHERE worktree_id = $1`, [wt]);
        await engine.executeRaw(`DELETE FROM persistence_worktrees WHERE id = $1`, [wt]);
      }
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: refreshStore
// smoke: removeAccessGroupMembers
  removeAccessGroupMembers: async () => {
    // Drops exactly the named members from the one group; an empty list, a non-member and other groups' memberships change nothing.
    const [g1, g2] = ['smoke-p6-g3-rm-g1', 'smoke-p6-g3-rm-g2'];
    const [a, b, c] = ['smoke-p6-g3-rm-a', 'smoke-p6-g3-rm-b', 'smoke-p6-g3-rm-c'];
    const left = async (group: string) => (await engine.executeRaw<{ member_id: string }>(
      `SELECT member_id FROM access_group_members WHERE group_id = $1 ORDER BY member_id`, [group])).map((r) => r.member_id);
    try {
      await engine.executeRaw(`INSERT INTO access_members(id, kind) VALUES ($1, 'person'), ($2, 'person'), ($3, 'person')`, [a, b, c]);
      await engine.executeRaw(`INSERT INTO access_groups(id) VALUES ($1), ($2)`, [g1, g2]);
      await engine.executeRaw(`INSERT INTO access_group_members(group_id, member_id) VALUES ($1, $3), ($1, $4), ($1, $5), ($2, $3)`, [g1, g2, a, b, c]);
      await engine.removeAccessGroupMembers(g1, []);
      expect(await left(g1)).toEqual([a, b, c]);
      await engine.removeAccessGroupMembers(g1, [a, c, 'smoke-p6-g3-rm-not-a-member']);
      expect(await left(g1)).toEqual([b]);
      expect(await left(g2)).toEqual([a]);
      expect((await engine.executeRaw(`SELECT id FROM access_members WHERE id IN ($1, $2, $3)`, [a, b, c]))).toHaveLength(3);
    } finally {
      await engine.executeRaw(`DELETE FROM access_groups WHERE id IN ($1, $2)`, [g1, g2]);
      await engine.executeRaw(`DELETE FROM access_members WHERE id IN ($1, $2, $3)`, [a, b, c]);
    }
  },
// end smoke: removeAccessGroupMembers
// smoke: restorePageTrust
  restorePageTrust: async () => {
    // Writes the page's trust tier and write origin back (a null origin clears it); raising the tier without the owner's promotion is refused by the trigger and leaves the page as it was.
    const src = 'smoke-p6-g6-src-rpt';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const page = await engine.putPage('smoke-p6-g6/rpt', { type: 'note', title: 'Rpt', compiled_truth: 'c.' }, { sourceId: src });
      const read = () => engine.executeRaw<{ trust_tier: string; write_origin: unknown }>('SELECT trust_tier, write_origin FROM pages WHERE id = $1', [page.id]);
      expect((await read())[0].trust_tier).toBe('unknown');
      expect(await engine.restorePageTrust({ pageId: page.id, trustTier: 'external_untrusted', writeOrigin: '{"smoke":"g6"}' })).toBeUndefined();
      expect(await read()).toEqual([{ trust_tier: 'external_untrusted', write_origin: { smoke: 'g6' } }]);
      await engine.restorePageTrust({ pageId: page.id, trustTier: 'external_untrusted', writeOrigin: null });
      expect((await read())[0].write_origin).toBeNull();
      await expect(engine.restorePageTrust({ pageId: page.id, trustTier: 'user_confirmed', writeOrigin: null })).rejects.toThrow(/trust_raise_refused/);
      expect((await read())[0].trust_tier).toBe('external_untrusted');
    } finally {
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: restorePageTrust
// smoke: rewriteBeliefEventFields
  rewriteBeliefEventFields: async () => {
    // Rewrites one event's value, value hash and redacted fields by id, keeping its prior hash only while an earlier event of the same subject still has that value hash.
    const src = 'smoke-p6-g6-bel-rwf';
    const ev = async (key: string, hash: string | null, prior: string | null) =>
      Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO belief_events (event_key, source_id, source_incarnation, slug, subject_kind, subject_key, event_type, trust_tier, visibility, publication_id, ord, state_hash, cause, value, value_hash, prior_hash)
         VALUES (convert_to($1, 'UTF8'), $2, '00000000-0000-4000-8000-0000000006d0'::uuid, 'smoke-p6-g6/bel', 'fact', 'rwf-key', 'smoke', 'unknown', 'private', '00000000-0000-4000-8000-0000000006d1'::uuid, 0, 'sh', '{}'::jsonb, '{"fact":"old"}'::jsonb, $3, $4) RETURNING id`,
        [`${src}:${key}`, src, hash, prior]))[0]!.id);
    try {
      const first = await ev('first', 'h1', null);
      const chained = await ev('chained', 'h2', 'h1');
      const dangling = await ev('dangling', 'h3', 'h-gone');
      expect(await engine.rewriteBeliefEventFields({ sourceId: src, id: chained, value: '{"fact":"new","context":"[redacted]"}', valueHash: 'h2-new', redactedFields: ['context'] })).toBeUndefined();
      expect(await engine.readBeliefEventValue(src, chained)).toEqual({ value: { fact: 'new', context: '[redacted]' }, value_hash: 'h2-new', redacted_fields: ['context'] });
      await engine.rewriteBeliefEventFields({ sourceId: src, id: dangling, value: '{"fact":"new3"}', valueHash: 'h3-new', redactedFields: [] });
      expect(await engine.readBeliefEventValue(src, dangling)).toEqual({ value: { fact: 'new3' }, value_hash: 'h3-new', redacted_fields: [] });
      const prior = new Map((await engine.executeRaw<{ id: string; prior_hash: string | null }>('SELECT id, prior_hash FROM belief_events WHERE source_id = $1', [src])).map((r) => [Number(r.id), r.prior_hash]));
      expect(prior.get(chained)).toBe('h1');
      expect(prior.get(dangling)).toBeNull();
      expect(prior.get(first)).toBeNull();
      expect((await engine.readBeliefEventValue(src, first))!.value_hash).toBe('h1');
    } finally {
      await engine.executeRaw('DELETE FROM belief_events WHERE source_id = $1', [src]);
    }
  },
// end smoke: rewriteBeliefEventFields
// smoke: setAccessMemberKind
  setAccessMemberKind: async () => {
    // Sets the kind of a live member and bumps updated_at; a removed (tombstoned) member and an absent id are left unchanged.
    const [live, gone] = ['smoke-p6-g3-kind-live', 'smoke-p6-g3-kind-gone'];
    const read = async (id: string) => (await engine.executeRaw<{ kind: string; bumped: boolean }>(
      `SELECT kind, updated_at > '2001-01-01' AS bumped FROM access_members WHERE id = $1`, [id]))[0]!;
    try {
      await engine.executeRaw(`INSERT INTO access_members(id, kind, tombstoned_at) VALUES ($1, 'person', NULL), ($2, 'person', now())`, [live, gone]);
      await engine.executeRaw(`UPDATE access_members SET updated_at = '2000-01-01' WHERE id IN ($1, $2)`, [live, gone]);
      await engine.setAccessMemberKind(live, 'audience');
      await engine.setAccessMemberKind(gone, 'audience');
      await engine.setAccessMemberKind('smoke-p6-g3-kind-absent', 'audience');
      expect(await read(live)).toEqual({ kind: 'audience', bumped: true });
      expect(await read(gone)).toEqual({ kind: 'person', bumped: false });
      await engine.setAccessMemberKind(live, 'person');
      expect((await read(live)).kind).toBe('person');
    } finally {
      await engine.executeRaw(`DELETE FROM access_members WHERE id IN ($1, $2)`, [live, gone]);
    }
  },
// end smoke: setAccessMemberKind
// smoke: setAccessMemberLabelledOnly
  setAccessMemberLabelledOnly: async () => {
    // Sets and clears the labelled-only grant of a live member and bumps updated_at; a removed (tombstoned) member and an absent id are left unchanged.
    const [live, gone] = ['smoke-p6-g3-labelled-live', 'smoke-p6-g3-labelled-gone'];
    const read = async (id: string) => (await engine.executeRaw<{ labelled_only: boolean; bumped: boolean }>(
      `SELECT labelled_only, updated_at > '2001-01-01' AS bumped FROM access_members WHERE id = $1`, [id]))[0]!;
    try {
      await engine.executeRaw(`INSERT INTO access_members(id, kind, tombstoned_at) VALUES ($1, 'person', NULL), ($2, 'person', now())`, [live, gone]);
      await engine.executeRaw(`UPDATE access_members SET updated_at = '2000-01-01' WHERE id IN ($1, $2)`, [live, gone]);
      expect((await read(live)).labelled_only).toBe(false);
      await engine.setAccessMemberLabelledOnly(live, true);
      await engine.setAccessMemberLabelledOnly(gone, true);
      await engine.setAccessMemberLabelledOnly('smoke-p6-g3-labelled-absent', true);
      expect(await read(live)).toEqual({ labelled_only: true, bumped: true });
      expect(await read(gone)).toEqual({ labelled_only: false, bumped: false });
      await engine.setAccessMemberLabelledOnly(live, false);
      expect((await read(live)).labelled_only).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM access_members WHERE id IN ($1, $2)`, [live, gone]);
    }
  },
// end smoke: setAccessMemberLabelledOnly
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
// smoke: swapFactsFtsIndex
  swapFactsFtsIndex: async () => {
    // Renames the next index into place and the live one aside; run inside a transaction that is rolled back, so the live index is untouched afterwards.
    const rollback = new Error('smoke-p6-g5 rollback');
    const before = await engine.readFactsFtsIndexState('idx_facts_fts');
    expect(before).not.toBeNull();
    await expect(engine.transaction(async (tx) => {
      await tx.executeRaw(`CREATE INDEX idx_facts_fts_next ON facts (id)`);
      expect(await tx.swapFactsFtsIndex()).toBeUndefined();
      const live = await tx.readFactsFtsIndexState('idx_facts_fts');
      expect(live!.def).toContain('idx_facts_fts ON public.facts USING btree (id)');
      const old = await tx.readFactsFtsIndexState('idx_facts_fts_old');
      expect(old!.def).toBe(before!.def.replace('idx_facts_fts ', 'idx_facts_fts_old '));
      expect(await tx.readFactsFtsIndexState('idx_facts_fts_next')).toBeNull();
      throw rollback;
    })).rejects.toBe(rollback);
    expect(await engine.readFactsFtsIndexState('idx_facts_fts')).toEqual(before);
    expect(await engine.readFactsFtsIndexState('idx_facts_fts_old')).toBeNull();
    expect(await engine.readFactsFtsIndexState('idx_facts_fts_next')).toBeNull();
  },
// end smoke: swapFactsFtsIndex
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
// smoke: updatePageBodyForPurge
  updatePageBodyForPurge: async () => {
    // Stores the page's new body, timeline and content hash and voids its text projection and embedding signature; a wrong source id changes nothing.
    const src = 'smoke-p6-g3-rewrite-body';
    const other = 'smoke-p6-g3-rewrite-body-other';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
    try {
      const page = await engine.putPage('smoke-p6-g3/rwb', { type: 'note', title: 'Smoke rwb', compiled_truth: 'original secret body' }, { sourceId: src });
      await engine.executeRaw(`UPDATE pages SET text_projection_revision = knowledge_revision, embedding_signature = 'smoke-sig' WHERE id = $1`, [page.id]);
      const read = async () => (await engine.executeRaw<{ compiled_truth: string; timeline: string; content_hash: string; tp: string | null; sig: string | null }>(
        `SELECT compiled_truth, timeline, content_hash, text_projection_revision::text AS tp, embedding_signature AS sig FROM pages WHERE id = $1`, [page.id]))[0]!;
      await engine.updatePageBodyForPurge(other, page.id, 'WRONG', 'WRONG', 'wronghash');
      const untouched = await read();
      expect(untouched.compiled_truth).toBe('original secret body');
      expect(untouched.tp).not.toBeNull();
      expect(untouched.sig).toBe('smoke-sig');
      await engine.updatePageBodyForPurge(src, page.id, 'purged body', '- 2026-01-01 | smoke', 'smoke-hash-1');
      expect(await read()).toEqual({ compiled_truth: 'purged body', timeline: '- 2026-01-01 | smoke', content_hash: 'smoke-hash-1', tp: null, sig: null });
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE source_id IN ($1, $2)`, [src, other]);
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [src, other]);
    }
  },
// end smoke: updatePageBodyForPurge
// smoke: upsertDerivedOriginPark
  upsertDerivedOriginPark: async () => {
    // Writes the park document at the page id; a re-park that names no held request keeps the held request and its tombstone stamp, and one that names a request replaces them.
    const pageId = 2147000111;
    const base = { source_id: 'smoke-p6-g6-park', slug: 'smoke-p6-g6/park', page_id: pageId, blocking_slug: null, code: 'derived_origin_parked', reason: 'first', parked_at: '2026-01-01T00:00:00.000Z' };
    const read = async () => (await engine.executeRaw<{ doc: Record<string, unknown> }>(
      `SELECT completed_keys->0 AS doc FROM op_checkpoints WHERE op = 'derived-origin-park' AND fingerprint = $1`, [String(pageId)]))[0]?.doc;
    try {
      expect(await read()).toBeUndefined();
      expect(await engine.upsertDerivedOriginPark(pageId, { ...base, held_request_id: 'req-one', held_deleted_us: '123' })).toBeUndefined();
      expect(await read()).toMatchObject({ reason: 'first', held_request_id: 'req-one', held_deleted_us: '123', slug: 'smoke-p6-g6/park' });
      await engine.upsertDerivedOriginPark(pageId, { ...base, reason: 'second' });
      expect(await read()).toMatchObject({ reason: 'second', held_request_id: 'req-one', held_deleted_us: '123' });
      await engine.upsertDerivedOriginPark(pageId, { ...base, reason: 'third', held_request_id: 'req-two' });
      const third = await read();
      expect(third).toMatchObject({ reason: 'third', held_request_id: 'req-two' });
      expect(third).not.toHaveProperty('held_deleted_us');
      expect((await engine.executeRaw('SELECT 1 FROM op_checkpoints WHERE op = $1 AND fingerprint = $2', ['derived-origin-park', String(pageId)]))).toHaveLength(1);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = 'derived-origin-park' AND fingerprint = $1`, [String(pageId)]);
    }
  },
// end smoke: upsertDerivedOriginPark
// smoke: writeCredentialReadsUnscoped
  writeCredentialReadsUnscoped: async () => {
    // Sets reads_unscoped to now for true and clears it for false, on a token (by id text) or an OAuth client (by client_id), touching no other credential.
    const clientId = 'smoke-p6-g3-reads-client';
    try {
      const tokens = await engine.executeRaw<{ id: string }>(
        `INSERT INTO access_tokens(name, token_hash) VALUES ('smoke-p6-g3-reads-token-a', 'smoke-p6-g3-hash-a'), ('smoke-p6-g3-reads-token-b', 'smoke-p6-g3-hash-b') RETURNING id::text AS id`);
      await engine.executeRaw(`INSERT INTO oauth_clients(client_id, client_name) VALUES ($1, 'Smoke reads client'), ('smoke-p6-g3-reads-client-b', 'Smoke reads client b')`, [clientId]);
      const [a, b] = [tokens[0]!.id, tokens[1]!.id];
      const set = async (table: 'access_tokens' | 'oauth_clients', key: string) => (await engine.executeRaw<{ flag: boolean }>(
        table === 'access_tokens' ? `SELECT reads_unscoped IS NOT NULL AS flag FROM access_tokens WHERE id::text = $1` : `SELECT reads_unscoped IS NOT NULL AS flag FROM oauth_clients WHERE client_id = $1`, [key]))[0]!.flag;
      await engine.writeCredentialReadsUnscoped({ kind: 'token', id: a }, true);
      expect([await set('access_tokens', a), await set('access_tokens', b)]).toEqual([true, false]);
      await engine.writeCredentialReadsUnscoped({ kind: 'token', id: a }, false);
      expect(await set('access_tokens', a)).toBe(false);
      await engine.writeCredentialReadsUnscoped({ kind: 'client', id: clientId }, true);
      expect([await set('oauth_clients', clientId), await set('oauth_clients', 'smoke-p6-g3-reads-client-b')]).toEqual([true, false]);
      await engine.writeCredentialReadsUnscoped({ kind: 'client', id: clientId }, false);
      expect(await set('oauth_clients', clientId)).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM access_tokens WHERE name LIKE 'smoke-p6-g3-reads-token-%'`);
      await engine.executeRaw(`DELETE FROM oauth_clients WHERE client_id LIKE 'smoke-p6-g3-reads-client%'`);
    }
  },
// end smoke: writeCredentialReadsUnscoped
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
