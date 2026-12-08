// smoke-format: verbatim
// smoke: applyManagedSyncRetireLimits
  applyManagedSyncRetireLimits: async () => {
    // Inside a transaction it sets a two-second lock wait and a synchronous commit; the settings end with that transaction.
    const inside = await engine.transaction(async (tx) => {
      await tx.applyManagedSyncRetireLimits();
      return tx.executeRaw<{ lt: string; sc: string }>(`SELECT current_setting('lock_timeout') AS lt, current_setting('synchronous_commit') AS sc`);
    });
    expect(inside[0]!.lt).toBe('2s');
    expect(inside[0]!.sc).toBe('on');
    const after = await engine.executeRaw<{ lt: string }>(`SELECT current_setting('lock_timeout') AS lt`);
    expect(after[0]!.lt).not.toBe('2s');
  },
// end smoke: applyManagedSyncRetireLimits
// smoke: backfillSearchVectors
  backfillSearchVectors: async () => {
    // A backfill reads every row once, checkpoints its place, resumes past it, and rescans only after the checkpoint is cleared.
    const pageKey = 'smoke-p6-g1-bf-pages';
    const chunkKey = 'smoke-p6-g1-bf-chunks';
    const count = async (table: string) => Number((await engine.executeRaw<{ n: string }>(`SELECT count(*)::text AS n FROM ${table}`))[0].n);
    try {
      const pages = await count('pages');
      const ticks: number[] = [];
      expect(await engine.backfillSearchVectors('pages', { lang: 'english', checkpoint: pageKey, tick: (n: number) => { ticks.push(n); } })).toBe(pages);
      expect(ticks).toEqual([pages]);
      expect(await engine.backfillSearchVectors('pages', { lang: 'english', checkpoint: pageKey })).toBe(0);
      await engine.executeRaw(`DELETE FROM config WHERE key = $1`, [`backfill.${pageKey}.last_id`]);
      expect(await engine.backfillSearchVectors('pages', { lang: 'english', checkpoint: pageKey })).toBe(pages);
      const chunks = await count('content_chunks');
      expect(chunks).toBeGreaterThan(0);
      expect(await engine.backfillSearchVectors('chunks', { lang: 'english', checkpoint: chunkKey })).toBe(chunks);
      expect(await engine.backfillSearchVectors('chunks', { lang: 'english', checkpoint: chunkKey })).toBe(0);
    } finally {
      await engine.executeRaw(`DELETE FROM config WHERE key LIKE 'backfill.smoke-p6-g1-bf-%'`);
    }
  },
// end smoke: backfillSearchVectors
// smoke: carryConceptIncomingLinks
  carryConceptIncomingLinks: async () => {
    // Carries the listed incoming links onto the live page at the slug (answers its id and how many it inserted; a repeat inserts none); no live page there is null.
    const src = 'smoke-p6-g6-src-carry';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const mk = (slug: string) => engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'body.' }, { sourceId: src });
      const from = await mk('smoke-p6-g6/carry-from');
      const old = await mk('smoke-p6-g6/carry-old');
      const fresh = await mk('smoke-p6-g6/carry-fresh');
      await engine.executeRaw(`INSERT INTO links (from_page_id, to_page_id, link_type, context, origin_page_id, origin_field) VALUES ($1, $2, 'mentions', 'ctx', $2, 'compiled_truth')`, [from.id, old.id]);
      const incoming = await engine.listConceptIncomingLinks(old.id);
      expect(incoming).toHaveLength(1);
      const out = await engine.carryConceptIncomingLinks(src, 'smoke-p6-g6/carry-fresh', incoming, old.id);
      expect(out).toEqual({ id: fresh.id, carried: 1 });
      const carried = await engine.executeRaw<{ from_page_id: number; origin_page_id: number | null; link_type: string; context: string }>(
        'SELECT from_page_id, origin_page_id, link_type, context FROM links WHERE to_page_id = $1', [fresh.id]);
      // The origin that named the old row now names the fresh row.
      expect(carried).toEqual([{ from_page_id: from.id, origin_page_id: fresh.id, link_type: 'mentions', context: 'ctx' }]);
      expect(await engine.carryConceptIncomingLinks(src, 'smoke-p6-g6/carry-fresh', incoming, old.id)).toEqual({ id: fresh.id, carried: 0 });
      expect(await engine.carryConceptIncomingLinks(src, 'smoke-p6-g6/carry-absent', incoming, old.id)).toBeNull();
    } finally {
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: carryConceptIncomingLinks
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
// smoke: computeFactFingerprints
  computeFactFingerprints: async () => {
    // One fingerprint per text, in input order: equal texts match, different texts differ, and no texts gives [].
    expect(await engine.computeFactFingerprints([])).toEqual([]);
    const fps = await engine.computeFactFingerprints(['smoke-p6-g5 alpha claim', 'smoke-p6-g5 beta claim', 'smoke-p6-g5 alpha claim']);
    expect(fps).toHaveLength(3);
    for (const fp of fps) expect(typeof fp).toBe('string');
    expect(fps[0]).toBe(fps[2]);
    expect(fps[0]).not.toBe(fps[1]);
    expect(await engine.computeFactFingerprints(['smoke-p6-g5 beta claim'])).toEqual([fps[1]!]);
  },
// end smoke: computeFactFingerprints
// smoke: countAbandonedTakes
  countAbandonedTakes: async () => {
    // Only an active, strong (weight 0.7 or more) take whose since date is over 12 months old counts, scoped by source or across the brain.
    const src = 'smoke-p6-g1-abandoned';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const before = await engine.countAbandonedTakes(null);
      const pageId = Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO pages(source_id, slug, type, title, compiled_truth) VALUES ($1, 'smoke-p6-g1/abandoned', 'note', 't', 'x') RETURNING id`, [src]))[0].id);
      expect(await engine.countAbandonedTakes([src])).toBe(0);
      await engine.addTakesBatch([
        { page_id: pageId, row_num: 1, claim: 'old strong', kind: 'take', holder: 'world', weight: 0.9 },
        { page_id: pageId, row_num: 2, claim: 'recent strong', kind: 'take', holder: 'world', weight: 0.9 },
        { page_id: pageId, row_num: 3, claim: 'old weak', kind: 'take', holder: 'world', weight: 0.3 },
      ] as any);
      const takes = await engine.listTakes({ page_id: pageId });
      const idOf = (claim: string) => Number(takes.find((t: any) => t.claim === claim)!.id);
      await engine.executeRaw(`UPDATE takes SET since_date = '2020-03' WHERE id = ANY($1::bigint[])`, [[idOf('old strong'), idOf('old weak')]]);
      await engine.executeRaw(`UPDATE takes SET since_date = to_char(now(), 'YYYY-MM-DD') WHERE id = $1`, [idOf('recent strong')]);
      expect(await engine.countAbandonedTakes([src])).toBe(1);
      expect(await engine.countAbandonedTakes(null)).toBe(before + 1);
      expect(await engine.countAbandonedTakes(['smoke-p6-g1-no-such-source'])).toBe(0);
    } finally {
      await engine.executeRaw(`DELETE FROM takes WHERE page_id IN (SELECT id FROM pages WHERE source_id = $1)`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: countAbandonedTakes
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
// smoke: countAppliedTakeGrades
  countAppliedTakeGrades: async () => {
    // Only cached take grades that were applied count, scoped by source or across the brain.
    const src = 'smoke-p6-g1-grades';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const before = await engine.countAppliedTakeGrades(null);
      const pageId = Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO pages(source_id, slug, type, title, compiled_truth) VALUES ($1, 'smoke-p6-g1/grades', 'note', 't', 'x') RETURNING id`, [src]))[0].id);
      await engine.addTakesBatch([
        { page_id: pageId, row_num: 1, claim: 'graded a', kind: 'take', holder: 'world', weight: 0.5 },
        { page_id: pageId, row_num: 2, claim: 'graded b', kind: 'take', holder: 'world', weight: 0.5 },
        { page_id: pageId, row_num: 3, claim: 'graded c', kind: 'take', holder: 'world', weight: 0.5 },
      ] as any);
      const takes = await engine.listTakes({ page_id: pageId });
      expect(await engine.countAppliedTakeGrades([src])).toBe(0);
      const grade = async (claim: string, applied: boolean, sig: string) => engine.executeRaw(
        `INSERT INTO take_grade_cache(take_id, prompt_version, judge_model_id, evidence_signature, verdict, confidence, applied)
         VALUES ($1, 'v', 'm', $2, 'correct', 0.9, $3)`, [Number(takes.find((t: any) => t.claim === claim)!.id), sig, applied]);
      await grade('graded a', true, 'smoke-p6-g1-s1');
      await grade('graded b', false, 'smoke-p6-g1-s2');
      await grade('graded c', true, 'smoke-p6-g1-s3');
      expect(await engine.countAppliedTakeGrades([src])).toBe(2);
      expect(await engine.countAppliedTakeGrades(null)).toBe(before + 2);
      expect(await engine.countAppliedTakeGrades(['smoke-p6-g1-no-such-source'])).toBe(0);
    } finally {
      await engine.executeRaw(`DELETE FROM take_grade_cache WHERE take_id IN (SELECT t.id FROM takes t JOIN pages p ON p.id = t.page_id WHERE p.source_id = $1)`, [src]);
      await engine.executeRaw(`DELETE FROM takes WHERE page_id IN (SELECT id FROM pages WHERE source_id = $1)`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: countAppliedTakeGrades
// smoke: countAtomExtractionBacklog
  countAtomExtractionBacklog: async () => {
    // Live pages of the wanted types and size count; a source that opted out of atom extraction counts 0 unless the policy asks for excluded sources.
    const src = 'smoke-p6-g1-atoms';
    const opts = { sourceId: src, types: ['note'], minChars: 100, maxInputChars: 100000, connectorExclusion: null };
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      expect(await engine.countAtomExtractionBacklog(opts as any)).toBe(0);
      for (const slug of ['smoke-p6-g1/atom-a', 'smoke-p6-g1/atom-b']) {
        await engine.executeRaw(
          `INSERT INTO pages(source_id, slug, type, title, compiled_truth, frontmatter, content_hash) VALUES ($1, $2, 'note', 't', repeat('word ', 40), '{}'::jsonb, 'h-' || $2)`, [src, slug]);
      }
      expect(await engine.countAtomExtractionBacklog(opts as any)).toBe(2);
      expect(await engine.countAtomExtractionBacklog({ ...opts, types: ['task'] } as any)).toBe(0);
      expect(await engine.countAtomExtractionBacklog({ ...opts, minChars: 5000 } as any)).toBe(0);
      await engine.executeRaw(`UPDATE sources SET config = '{"extract_atoms":false}'::jsonb WHERE id = $1`, [src]);
      expect(await engine.countAtomExtractionBacklog(opts as any)).toBe(0);
      expect(await engine.countAtomExtractionBacklog({ ...opts, sourcePolicy: 'excluded' } as any)).toBe(2);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: countAtomExtractionBacklog
// smoke: countAtomFacts
  countAtomFacts: async () => {
    // Counts unexpired facts that name an atoms/ page (by source slug or context) in any source, and leaves expired and ordinary facts out.
    const src = 'smoke-p6-g2-atoms';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const before = await engine.countAtomFacts();
      expect(typeof before).toBe('number');
      const mk = (fact: string) => engine.insertFact({ fact, source: 'smoke-p6-g2', embedding: unitEmbedding() }, { source_id: src });
      const bySlug = await mk('smoke-p6-g2 atom by slug');
      const byContext = await mk('smoke-p6-g2 atom by context');
      const expired = await mk('smoke-p6-g2 atom expired');
      await mk('smoke-p6-g2 ordinary fact');
      await engine.executeRaw(`UPDATE facts SET source_markdown_slug = 'atoms/smoke-p6-g2' WHERE id = $1`, [bySlug.id]);
      await engine.executeRaw(`UPDATE facts SET context = 'atoms/smoke-p6-g2' WHERE id = $1`, [byContext.id]);
      await engine.executeRaw(`UPDATE facts SET context = 'atoms/smoke-p6-g2', expired_at = now() WHERE id = $1`, [expired.id]);
      expect(await engine.countAtomFacts()).toBe(before + 2);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: countAtomFacts
// smoke: countChunkColumnCoverage
  countChunkColumnCoverage: async () => {
    // Coverage is the share of all chunks whose vector column is set, with the chunk total: a new chunk set moves both.
    const src = 'smoke-p6-g1-colcov';
    const raw = async () => (await engine.executeRaw<{ total: string; covered: string }>(
      `SELECT count(*)::text AS total, count(embedding_image)::text AS covered FROM content_chunks`))[0];
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const before = await engine.countChunkColumnCoverage('embedding_image');
      expect(before.total).toBe(Number((await raw()).total));
      const pageId = Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO pages(source_id, slug, type, title, compiled_truth) VALUES ($1, 'smoke-p6-g1/colcov', 'note', 't', 'x') RETURNING id`, [src]))[0].id);
      await engine.executeRaw(
        `INSERT INTO content_chunks(page_id, chunk_index, chunk_text, embedding_image)
         VALUES ($1, 0, 'a', NULL), ($1, 1, 'b', array_fill(0.1::real, ARRAY[1024])::vector), ($1, 2, 'c', NULL)`, [pageId]);
      const after = await engine.countChunkColumnCoverage('embedding_image');
      const r = await raw();
      expect(after.total).toBe(before.total + 3);
      expect(after.total).toBe(Number(r.total));
      expect(after.pct).toBeCloseTo((100 * Number(r.covered)) / Number(r.total), 6);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: countChunkColumnCoverage
// smoke: countChunkVectorCoverage
  countChunkVectorCoverage: async () => {
    // Coverage is counted per source: its chunk total and how many carry the named vector column.
    const src = 'smoke-p6-g1-veccov';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const pageId = Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO pages(source_id, slug, type, title, compiled_truth) VALUES ($1, 'smoke-p6-g1/veccov', 'note', 't', 'x') RETURNING id`, [src]))[0].id);
      await engine.executeRaw(
        `INSERT INTO content_chunks(page_id, chunk_index, chunk_text, embedding_image)
         VALUES ($1, 0, 'a', NULL), ($1, 1, 'b', array_fill(0.1::real, ARRAY[1024])::vector), ($1, 2, 'c', NULL)`, [pageId]);
      const mine = (rows: Array<{ source_id: string; total: number; covered: number }>) => rows.filter((r) => r.source_id === src);
      expect(mine(await engine.countChunkVectorCoverage('embedding_image'))).toEqual([{ source_id: src, total: 3, covered: 1 }]);
      expect(mine(await engine.countChunkVectorCoverage('embedding_multimodal'))).toEqual([{ source_id: src, total: 3, covered: 0 }]);
      const all = await engine.countChunkVectorCoverage('embedding_image');
      expect(all.map((r) => r.source_id)).toEqual(all.map((r) => r.source_id).sort());
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: countChunkVectorCoverage
// smoke: countClaimLiftedRows
  countClaimLiftedRows: async () => {
    // Counts rows of the table stamped write_origin.channel='trust_claim' with no owner_decision; an owner-settled row or another channel does not count.
    const src = 'smoke-p6-g3-lifted';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const page = await engine.putPage('smoke-p6-g3/lifted', { type: 'note', title: 'Smoke lifted', compiled_truth: 'l' }, { sourceId: src });
      const a = await engine.insertFact({ fact: 'smoke-p6-g3 lifted a', source: 'smoke-p6-g3', entity_slug: 'smoke-p6-g3/e' }, { source_id: src });
      const b = await engine.insertFact({ fact: 'smoke-p6-g3 lifted b', source: 'smoke-p6-g3', entity_slug: 'smoke-p6-g3/e' }, { source_id: src });
      const c = await engine.insertFact({ fact: 'smoke-p6-g3 lifted c', source: 'smoke-p6-g3', entity_slug: 'smoke-p6-g3/e' }, { source_id: src });
      await engine.executeRaw(`INSERT INTO takes(page_id, row_num, claim, kind, holder) VALUES ($1, 1, 'smoke-p6-g3 take', 'take', 'world')`, [page.id]);
      await engine.executeRaw(`INSERT INTO timeline_entries(page_id, date, summary) VALUES ($1, '2026-01-01', 'smoke lifted')`, [page.id]);
      const tables = ['pages', 'facts', 'takes', 'timeline_entries'] as const;
      const before: number[] = [];
      for (const t of tables) before.push(await engine.countClaimLiftedRows(t));
      const lift = `'{"channel":"trust_claim"}'::jsonb`;
      await engine.executeRaw(`UPDATE facts SET write_origin = ${lift} WHERE id IN ($1, $2)`, [a.id, b.id]);
      await engine.executeRaw(`UPDATE facts SET write_origin = '{"channel":"trust_claim","owner_decision":{"by":"smoke"}}'::jsonb WHERE id = $1`, [c.id]);
      await engine.executeRaw(`UPDATE pages SET write_origin = ${lift} WHERE id = $1`, [page.id]);
      await engine.executeRaw(`UPDATE takes SET write_origin = ${lift} WHERE page_id = $1`, [page.id]);
      await engine.executeRaw(`UPDATE timeline_entries SET write_origin = '{"channel":"mcp"}'::jsonb WHERE page_id = $1`, [page.id]);
      const after: number[] = [];
      for (const t of tables) after.push(await engine.countClaimLiftedRows(t));
      expect(after.map((n, i) => n - before[i]!)).toEqual([1, 2, 1, 0]);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: countClaimLiftedRows
// smoke: countConnectorCheckpointsKeyed
  countConnectorCheckpointsKeyed: async () => {
    // Counts managed-connector rows keyed by fingerprint and retry rows keyed by completed_keys[0].checkpointKey, ignoring other ops and unlisted keys; an empty alias list counts 0.
    try {
      await engine.executeRaw(
        `INSERT INTO op_checkpoints(op, fingerprint, completed_keys) VALUES
           ('managed-connector', 'smoke-p6-g3-ck-a', '[]'::jsonb),
           ('managed-connector-retry', 'smoke-p6-g3-retry-1', '[{"checkpointKey":"smoke-p6-g3-ck-b"}]'::jsonb),
           ('managed-connector-retry', 'smoke-p6-g3-ck-a', '[{"checkpointKey":"smoke-p6-g3-ck-other"}]'::jsonb),
           ('smoke-p6-g3-other-op', 'smoke-p6-g3-ck-a', '[{"checkpointKey":"smoke-p6-g3-ck-b"}]'::jsonb)`);
      expect(await engine.countConnectorCheckpointsKeyed(['smoke-p6-g3-ck-a', 'smoke-p6-g3-ck-b'])).toBe(2);
      expect(await engine.countConnectorCheckpointsKeyed(['smoke-p6-g3-ck-b'])).toBe(1);
      expect(await engine.countConnectorCheckpointsKeyed(['smoke-p6-g3-ck-other'])).toBe(1);
      expect(await engine.countConnectorCheckpointsKeyed(['smoke-p6-g3-ck-unknown'])).toBe(0);
      expect(await engine.countConnectorCheckpointsKeyed([])).toBe(0);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE fingerprint LIKE 'smoke-p6-g3-%' OR op = 'smoke-p6-g3-other-op'`);
    }
  },
// end smoke: countConnectorCheckpointsKeyed
// smoke: countContextualCoverage
  countContextualCoverage: async () => {
    // Live pages chunked below the current chunker version count as drifted and unsealed, and those with no contextual mode as mode-null.
    const src = 'smoke-p6-g1-ctxcov';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      for (const slug of ['smoke-p6-g1/ctx-a', 'smoke-p6-g1/ctx-b']) {
        await engine.executeRaw(`INSERT INTO pages(source_id, slug, type, title, compiled_truth) VALUES ($1, $2, 'note', 't', 'x')`, [src, slug]);
      }
      await engine.executeRaw(`UPDATE pages SET chunker_version = 1 WHERE source_id = $1`, [src]);
      expect(await engine.countContextualCoverage(5, [src])).toEqual({ chunker_drift: 2, unsealed: 2, unsealed_code: 0, mode_null: 2 });
      expect((await engine.countContextualCoverage(1, [src])).chunker_drift).toBe(0);
      expect((await engine.countContextualCoverage(5, null)).chunker_drift).toBeGreaterThanOrEqual(2);
      expect(await engine.countContextualCoverage(5, ['smoke-p6-g1-no-such-source'])).toEqual({ chunker_drift: 0, unsealed: 0, unsealed_code: 0, mode_null: 0 });
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: countContextualCoverage
// smoke: countDefaultSourceFiles
  countDefaultSourceFiles: async () => {
    // Counts the default source's live pages and, of those, the ones backed by a source path; a deleted page leaves both counts.
    const slug = 'smoke-p6-g6/cdsf';
    const before = await engine.countDefaultSourceFiles();
    expect(before.live).toBeGreaterThanOrEqual(3); // the seeded pages
    expect(before.file_backed).toBeLessThanOrEqual(before.live);
    try {
      await engine.putPage(slug, { type: 'note', title: 'Cdsf', compiled_truth: 'c.' });
      expect(await engine.countDefaultSourceFiles()).toEqual({ live: before.live + 1, file_backed: before.file_backed });
      await engine.executeRaw(`UPDATE pages SET source_path = 'smoke-p6-g6/cdsf.md' WHERE source_id = 'default' AND slug = $1`, [slug]);
      expect(await engine.countDefaultSourceFiles()).toEqual({ live: before.live + 1, file_backed: before.file_backed + 1 });
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE source_id = 'default' AND slug = $1`, [slug]);
      expect(await engine.countDefaultSourceFiles()).toEqual(before);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE source_id = 'default' AND slug = $1`, [slug]);
    }
  },
// end smoke: countDefaultSourceFiles
// smoke: countFactEmbeddingCoverage
  countFactEmbeddingCoverage: async () => {
    // Per source: a fact with no vector counts as missing and stale, a fact whose vector was made by another model counts as stale only, and a current vector counts as neither.
    const src = 'smoke-p6-g2-coverage';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const current = await engine.insertFact({ fact: 'smoke-p6-g2 coverage current', source: 'smoke-p6-g2', embedding: unitEmbedding() }, { source_id: src });
      await engine.insertFact({ fact: 'smoke-p6-g2 coverage current two', source: 'smoke-p6-g2', embedding: unitEmbedding() }, { source_id: src });
      await engine.executeRaw(`UPDATE facts SET embedding_model = 'smoke-p6-g2-model', embedded_text_hash = md5(fact) WHERE id = $1`, [current.id]);
      await engine.executeRaw(`UPDATE facts SET embedding_model = 'smoke-p6-g2-other-model', embedded_text_hash = md5(fact) WHERE source_id = $1 AND id <> $2`, [src, current.id]);
      const gap = await engine.insertFact({ fact: 'smoke-p6-g2 coverage gap', source: 'smoke-p6-g2', embedding: unitEmbedding() }, { source_id: src });
      await engine.executeRaw(`UPDATE facts SET embedding = NULL WHERE id = $1`, [gap.id]);
      const rows = await engine.countFactEmbeddingCoverage({ sourceId: src, model: 'smoke-p6-g2-model', dims: DIM });
      expect(rows).toEqual([{ source_id: src, missing: 1, stale: 2, partial: 0 }]);
      expect(await engine.countFactEmbeddingCoverage({ sourceId: 'smoke-p6-g2-no-such-source', model: 'smoke-p6-g2-model', dims: DIM })).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: countFactEmbeddingCoverage
// smoke: countFactRelinkOutcomes
  countFactRelinkOutcomes: async () => {
    // Counts relink attempts of the named sources by outcome and tier: every no_subject, the recent linked ones, never an old linked one or another source.
    const src = 'smoke-p6-g2-relink-outcomes';
    const ins = (source: string, id: number, outcome: string, tier: string | null, at: string) => engine.executeRaw(
      `INSERT INTO fact_relink_attempts(source_id, fact_id, outcome, tier, attempted_at) VALUES ($1, $2, $3, $4, $5::timestamptz)`, [source, id, outcome, tier, at]);
    try {
      expect(await engine.countFactRelinkOutcomes([])).toEqual([]);
      await ins(src, 1, 'no_subject', null, '2020-01-01T00:00:00Z');
      await ins(src, 2, 'no_subject', null, '2020-01-01T00:00:00Z');
      await ins(src, 3, 'linked', 'page', new Date().toISOString());
      await ins(src, 4, 'linked', 'page', '2020-01-01T00:00:00Z');
      await ins(`${src}-other`, 5, 'no_subject', null, '2020-01-01T00:00:00Z');
      const rows = await engine.countFactRelinkOutcomes([src]);
      expect(rows.map((r) => ({ outcome: r.outcome, tier: r.tier, n: Number(r.n) })).sort((x, y) => x.outcome.localeCompare(y.outcome)))
        .toEqual([{ outcome: 'linked', tier: 'page', n: 1 }, { outcome: 'no_subject', tier: null, n: 2 }]);
    } finally {
      await engine.executeRaw(`DELETE FROM fact_relink_attempts WHERE source_id LIKE 'smoke-p6-g2-relink-outcomes%'`);
    }
  },
// end smoke: countFactRelinkOutcomes
// smoke: countJobsByStatus
  countJobsByStatus: async () => {
    // Jobs are counted per status, narrowed by any of name, queue and statuses; an absent field matches everything and an unknown name matches nothing.
    const q = 'smoke-p6-g1-cjs';
    const mk = async (status: string) => engine.executeRaw(
      `INSERT INTO minion_jobs (submission_authority, name, status, queue) VALUES ('{"version":1,"kind":"application"}'::jsonb, 'smoke-p6-g1-cjs-job', $1, $2)`, [status, q]);
    try {
      await mk('waiting'); await mk('waiting'); await mk('completed');
      const byStatus = (rows: Array<{ status: string; count: number }>) => Object.fromEntries(rows.map((r) => [r.status, Number(r.count)]));
      expect(byStatus(await engine.countJobsByStatus({ name: 'smoke-p6-g1-cjs-job' }))).toEqual({ waiting: 2, completed: 1 });
      expect(byStatus(await engine.countJobsByStatus({ queue: q, statuses: ['completed'] }))).toEqual({ completed: 1 });
      expect(await engine.countJobsByStatus({ name: 'smoke-p6-g1-cjs-no-such-job' })).toEqual([]);
      const everything = byStatus(await engine.countJobsByStatus({}));
      expect(everything.waiting).toBeGreaterThanOrEqual(2);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [q]);
    }
  },
// end smoke: countJobsByStatus
// smoke: countLedgerCoveredAtomRetirements
  countLedgerCoveredAtomRetirements: async () => {
    // Counts a source's restorable retirements that a live generation's ledger also records; with no ledger entry the count is 0.
    const src = 'smoke-p6-g2-ledger-covered';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const page = await engine.putPage('smoke/p6-g2/ledger-atom', { type: 'atom', title: 'Ledger', compiled_truth: 'retired atom.' }, { sourceId: src });
      await engine.executeRaw(`UPDATE pages SET deleted_at = '2021-01-01T00:00:00Z', frontmatter = $2::text::jsonb WHERE id = $1`, [page.id, JSON.stringify({
        retired_by: 'managed-reextract', source_path: 'smoke/p6-g2/ledger.md', source_hash: 'smoke-p6-g2-hash', retired_at: '2021-01-01T00:00:00Z',
      })]);
      expect(await engine.countLedgerCoveredAtomRetirements([src])).toBe(0);
      const [gen] = await engine.executeRaw<{ id: string }>(
        `INSERT INTO derived_generations(source_id, kind, owner_key, generation, state, operation_id, item_set_hash) VALUES ($1, 'atom', 'smoke-p6-g2-owner', 1, 'live', 'smoke-p6-g2-op', 'smoke-p6-g2-set') RETURNING id::text AS id`, [src]);
      await engine.executeRaw(`INSERT INTO derived_generation_items(generation_id, item_key, identity_hash, action) VALUES ($1::bigint, 'smoke/p6-g2/ledger-atom', 'smoke-p6-g2-id', 'retired')`, [gen!.id]);
      expect(await engine.countLedgerCoveredAtomRetirements([src])).toBe(1);
      expect(await engine.countLedgerCoveredAtomRetirements(['smoke-p6-g2-no-such-source'])).toBe(0);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: countLedgerCoveredAtomRetirements
// smoke: countOpenJobsByOwner
  countOpenJobsByOwner: async () => {
    // A client's open count is its live (active or waiting) subagent jobs only: finished jobs, other job names and other clients do not count.
    const q = 'smoke-p6-g1-owner';
    const client = 'smoke-p6-g1-owner-client';
    const mk = async (name: string, status: string, owner: string) => Number((await engine.executeRaw<{ id: string }>(
      `INSERT INTO minion_jobs (submission_authority, name, status, queue, data, lock_token, lock_until)
       VALUES ('{"version":1,"kind":"application"}'::jsonb, $1, $2, $3, jsonb_build_object('__owner_client_id', $4::text),
               CASE WHEN $2 = 'active' THEN 'tok' END, CASE WHEN $2 = 'active' THEN now() + interval '1 minute' END) RETURNING id`,
      [name, status, q, owner]))[0].id);
    try {
      expect(await engine.countOpenJobsByOwner(client)).toBe(0);
      await mk('subagent', 'active', client);
      await mk('subagent', 'waiting', client);
      await mk('subagent', 'completed', client);
      await mk('smoke-p6-g1-owner-other', 'waiting', client);
      await mk('subagent', 'waiting', 'smoke-p6-g1-owner-client-2');
      expect(await engine.countOpenJobsByOwner(client)).toBe(2);
      expect(await engine.countOpenJobsByOwner('smoke-p6-g1-owner-client-2')).toBe(1);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [q]);
    }
  },
// end smoke: countOpenJobsByOwner
// smoke: countOrphanEventProjections
  countOrphanEventProjections: async () => {
    // Counts timeline entries whose event page is soft-deleted, within the given sources (null: all); a live event page, no event page or another source is not counted.
    const src = 'smoke-p6-g3-orphan-events';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const owner = await engine.putPage('smoke-p6-g3/ev-owner', { type: 'note', title: 'Smoke event owner', compiled_truth: 'o' }, { sourceId: src });
      const dead = await engine.putPage('smoke-p6-g3/ev-dead', { type: 'note', title: 'Smoke dead event', compiled_truth: 'd' }, { sourceId: src });
      const live = await engine.putPage('smoke-p6-g3/ev-live', { type: 'note', title: 'Smoke live event', compiled_truth: 'l' }, { sourceId: src });
      const before = await engine.countOrphanEventProjections(null);
      expect(await engine.countOrphanEventProjections([src])).toBe(0);
      await engine.executeRaw(
        `INSERT INTO timeline_entries(page_id, date, summary, event_page_id) VALUES
           ($1, '2026-01-01', 'smoke dead', $2), ($1, '2026-01-02', 'smoke live', $3), ($1, '2026-01-03', 'smoke none', NULL)`, [owner.id, dead.id, live.id]);
      expect(await engine.countOrphanEventProjections([src])).toBe(0);
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE id = $1`, [dead.id]);
      expect(await engine.countOrphanEventProjections([src])).toBe(1);
      expect(await engine.countOrphanEventProjections(['smoke-p6-g3-orphan-events-no-such-source'])).toBe(0);
      expect(await engine.countOrphanEventProjections([])).toBe(0);
      expect(await engine.countOrphanEventProjections(null)).toBe(before + 1);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: countOrphanEventProjections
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
// smoke: countReadersNoncanonicalHolds
  countReadersNoncanonicalHolds: async () => {
    // Counts a hold op's readers_noncanonical checkpoints whose source and incarnation still match a non-archived source, optionally limited to listed sources; other codes, other ops and archived sources never count.
    const live = 'smoke-p6-g5-readers-live';
    const sibling = 'smoke-p6-g5-readers-sibling';
    const archived = 'smoke-p6-g5-readers-archived';
    const op = 'smoke-p6-g5-hold';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2), ($3, $3)`, [live, sibling, archived]);
    await engine.executeRaw(`UPDATE sources SET archived = true WHERE id = $1`, [archived]);
    try {
      const hold = async (holdOp: string, sourceId: string, code: string, fingerprint: string, incarnation?: string): Promise<void> => {
        await engine.executeRaw(
          `INSERT INTO op_checkpoints(op, fingerprint, completed_keys)
           SELECT $1, $2, jsonb_build_array(jsonb_build_object('source_id', s.id, 'incarnation', COALESCE($5::text, s.incarnation::text), 'code', $4::text)) FROM sources s WHERE s.id = $3`,
          [holdOp, fingerprint, sourceId, code, incarnation ?? null]);
      };
      expect(await engine.countReadersNoncanonicalHolds(op, null)).toBe(0);
      await hold(op, live, 'readers_noncanonical', 'f1');
      await hold(op, live, 'readers_noncanonical', 'f2');
      await hold(op, sibling, 'readers_noncanonical', 'f3');
      await hold(op, live, 'visibility_noncanonical', 'f4');
      await hold('smoke-p6-g5-other-hold', live, 'readers_noncanonical', 'f5');
      await hold(op, archived, 'readers_noncanonical', 'f6');
      await hold(op, live, 'readers_noncanonical', 'f7', '00000000-0000-4000-8000-0000000065b2');
      expect(await engine.countReadersNoncanonicalHolds(op, null)).toBe(3);
      expect(await engine.countReadersNoncanonicalHolds(op, [live])).toBe(2);
      expect(await engine.countReadersNoncanonicalHolds(op, [sibling, archived])).toBe(1);
      expect(await engine.countReadersNoncanonicalHolds(op, [])).toBe(0);
      expect(await engine.countReadersNoncanonicalHolds('smoke-p6-g5-no-such-hold', null)).toBe(0);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = ANY($1::text[])`, [[op, 'smoke-p6-g5-other-hold']]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = ANY($1::text[])`, [[live, sibling, archived]]);
    }
  },
// end smoke: countReadersNoncanonicalHolds
// smoke: countRecentCompletedJobs
  countRecentCompletedJobs: async () => {
    // Only jobs of the name that completed inside the window count, judged by their finish time.
    const q = 'smoke-p6-g1-rcc';
    const name = 'smoke-p6-g1-rcc-job';
    const mk = async (status: string, finished: string) => engine.executeRaw(
      `INSERT INTO minion_jobs (submission_authority, name, status, queue, finished_at) VALUES ('{"version":1,"kind":"application"}'::jsonb, $1, $2, $3, ${finished})`, [name, status, q]);
    try {
      expect(await engine.countRecentCompletedJobs(name, 60)).toBe(0);
      await mk('completed', 'now()');
      await mk('completed', `now() - interval '2 hours'`);
      await mk('failed', 'now()');
      expect(await engine.countRecentCompletedJobs(name, 60)).toBe(1);
      expect(await engine.countRecentCompletedJobs(name, 86400)).toBe(2);
      expect(await engine.countRecentCompletedJobs('smoke-p6-g1-rcc-other', 86400)).toBe(0);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [q]);
    }
  },
// end smoke: countRecentCompletedJobs
// smoke: countRedactedFacts
  countRedactedFacts: async () => {
    // Counts active facts holding a redaction marker in live sources, narrowed to the named sources; expired facts and archived sources do not count.
    const src = 'smoke-p6-g2-redacted';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const mk = (fact: string) => engine.insertFact({ fact, source: 'smoke-p6-g2', embedding: unitEmbedding() }, { source_id: src });
      expect(await engine.countRedactedFacts([src])).toBe(0);
      await mk('smoke-p6-g2 [redacted] active');
      const gone = await mk('smoke-p6-g2 [redacted] expired');
      await mk('smoke-p6-g2 nothing hidden');
      await engine.executeRaw(`UPDATE facts SET expired_at = now() WHERE id = $1`, [gone.id]);
      expect(await engine.countRedactedFacts([src])).toBe(1);
      expect(await engine.countRedactedFacts(['smoke-p6-g2-no-such-source'])).toBe(0);
      expect(await engine.countRedactedFacts()).toBeGreaterThanOrEqual(1);
      await engine.executeRaw(`UPDATE sources SET archived = true WHERE id = $1`, [src]);
      expect(await engine.countRedactedFacts([src])).toBe(0);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: countRedactedFacts
// smoke: countReusedManagedAtoms
  countReusedManagedAtoms: async () => {
    // Counts the drifted managed atoms whose page a run last completed with atoms it reused; an unmanaged atom and a page with no such checkpoint are not counted.
    const src = 'smoke-p6-g2-reused-atoms';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const before = await engine.countReusedManagedAtoms();
      const origin = await engine.putPage('smoke/p6-g2/reused-origin', { type: 'note', title: 'Origin', compiled_truth: 'origin.' }, { sourceId: src });
      await engine.executeRaw(`UPDATE pages SET content_hash = 'smoke-p6-g2-content-hash' WHERE id = $1`, [origin.id]);
      const atom = await engine.putPage('smoke/p6-g2/reused-atom', { type: 'atom', title: 'Atom', compiled_truth: 'atom.' }, { sourceId: src });
      const setFrontmatter = (managed: boolean) => engine.executeRaw(`UPDATE pages SET frontmatter = $2::text::jsonb WHERE id = $1`, [atom.id, JSON.stringify(
        { source_hash: '0123456789abcdef', source_slug: 'smoke/p6-g2/reused-origin', ...(managed ? { managed_extraction: 'true' } : {}) })]);
      await setFrontmatter(true);
      expect(await engine.countReusedManagedAtoms()).toBe(before);
      await engine.executeRaw(
        `INSERT INTO op_checkpoints(op, fingerprint, completed_keys, updated_at)
           SELECT 'managed-atoms', 'smoke-p6-g2-reused', jsonb_build_array(jsonb_build_object('sourceId', s.id, 'incarnation', s.incarnation::text, 'kind', 'page',
                    'pageId', $2::int, 'contentHash', 'smoke-p6-g2-content-hash', 'atomsContentHash', '0123456789abcdef0000')), now()
             FROM sources s WHERE s.id = $1`, [src, origin.id]);
      expect(await engine.countReusedManagedAtoms()).toBe(before + 1);
      await setFrontmatter(false);
      expect(await engine.countReusedManagedAtoms()).toBe(before);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = 'managed-atoms' AND fingerprint = 'smoke-p6-g2-reused'`);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: countReusedManagedAtoms
// smoke: countRowTrustTiers
  countRowTrustTiers: async () => {
    // Groups the rows of facts, takes or timeline_entries by stored trust_tier with numeric counts; rows this smoke adds raise exactly their tier's count.
    const src = 'smoke-p6-g3-tiers';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    const tally = async (table: 'facts' | 'takes' | 'timeline_entries') => {
      const rows = await engine.countRowTrustTiers(table);
      expect(rows.every((r) => typeof r.n === 'number')).toBe(true);
      return new Map(rows.map((r) => [r.tier, r.n]));
    };
    try {
      const page = await engine.putPage('smoke-p6-g3/tiers', { type: 'note', title: 'Smoke tiers', compiled_truth: 't' }, { sourceId: src });
      const before: Record<'facts' | 'takes' | 'timeline_entries', Map<string | null, number>> = {
        facts: await tally('facts'), takes: await tally('takes'), timeline_entries: await tally('timeline_entries') };
      const a = await engine.insertFact({ fact: 'smoke-p6-g3 tier a', source: 'smoke-p6-g3', entity_slug: 'smoke-p6-g3/e' }, { source_id: src });
      const b = await engine.insertFact({ fact: 'smoke-p6-g3 tier b', source: 'smoke-p6-g3', entity_slug: 'smoke-p6-g3/e' }, { source_id: src });
      await engine.executeRaw(`UPDATE facts SET trust_tier = 'external_untrusted' WHERE id IN ($1, $2)`, [a.id, b.id]);
      await engine.executeRaw(`INSERT INTO takes(page_id, row_num, claim, kind, holder) VALUES ($1, 1, 'smoke-p6-g3 take', 'take', 'world')`, [page.id]);
      await engine.executeRaw(`INSERT INTO timeline_entries(page_id, date, summary) VALUES ($1, '2026-01-01', 'smoke tier')`, [page.id]);
      // The write guard only lets a tier be lowered, so lower the new rows after inserting them.
      await engine.executeRaw(`UPDATE takes SET trust_tier = 'external_untrusted' WHERE page_id = $1`, [page.id]);
      await engine.executeRaw(`UPDATE timeline_entries SET trust_tier = 'external_untrusted' WHERE page_id = $1`, [page.id]);
      const bump = (m: Map<string | null, number>, n: number) => (m.get('external_untrusted') ?? 0) + n;
      expect((await tally('facts')).get('external_untrusted')).toBe(bump(before.facts, 2));
      expect((await tally('takes')).get('external_untrusted')).toBe(bump(before.takes, 1));
      expect((await tally('timeline_entries')).get('external_untrusted')).toBe(bump(before.timeline_entries, 1));
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: countRowTrustTiers
// smoke: countSegmentedCensusPages
  countSegmentedCensusPages: async () => {
    // Counts live segmented markdown pages of the named sources that have no walked file: no source path, or a source outside the checked-out list.
    const src = 'smoke-p6-g2-segmented-census';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      expect(await engine.countSegmentedCensusPages([src], [])).toEqual({ n: 0 });
      const page = await engine.putPage('smoke/p6-g2/segmented', { type: 'note', title: 'Segmented', compiled_truth: 'body.' }, { sourceId: src });
      await engine.executeRaw(`UPDATE pages SET body_storage = 'segmented', compiled_truth = NULL, timeline = NULL, body_bytes = 5 WHERE id = $1`, [page.id]);
      expect(await engine.countSegmentedCensusPages([src], [])).toEqual({ n: 1 });
      expect(await engine.countSegmentedCensusPages([src], [src])).toEqual({ n: 1 });
      await engine.executeRaw(`UPDATE pages SET source_path = 'smoke/p6-g2/segmented.md' WHERE id = $1`, [page.id]);
      expect(await engine.countSegmentedCensusPages([src], [src])).toEqual({ n: 0 });
      expect(await engine.countSegmentedCensusPages([src], [])).toEqual({ n: 1 });
      expect(await engine.countSegmentedCensusPages([], [])).toEqual({ n: 0 });
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: countSegmentedCensusPages
// smoke: countSegmentedMarkdownBodies
  countSegmentedMarkdownBodies: async () => {
    // A segmented page counts once its stored markdown is over 1000 characters with a heading; an inline page never does.
    const src = 'smoke-p6-g1-segmd';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const before = await engine.countSegmentedMarkdownBodies();
      const pageId = Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO pages(source_id, slug, type, title, compiled_truth) VALUES ($1, 'smoke-p6-g1/segmd', 'note', 't', 'x') RETURNING id`, [src]))[0].id);
      await engine.executeRaw(`INSERT INTO raw_data(page_id, source, data) VALUES ($1, 'smoke-p6-g1', $2::jsonb)`,
        [pageId, JSON.stringify({ content: '## Heading\n' + 'x'.repeat(1500) })]);
      expect(await engine.countSegmentedMarkdownBodies()).toBe(before);
      await engine.executeRaw(`UPDATE pages SET body_storage = 'segmented', compiled_truth = NULL, timeline = NULL, body_bytes = 1500 WHERE id = $1`, [pageId]);
      expect(await engine.countSegmentedMarkdownBodies()).toBe(before + 1);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: countSegmentedMarkdownBodies
// smoke: countSegmentedRecentPages
  countSegmentedRecentPages: async () => {
    // Segmented pages are counted per source scope; an inline page and a source with no segmented page count 0.
    const src = 'smoke-p6-g1-segrecent';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const before = await engine.countSegmentedRecentPages(null);
      const pageId = Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO pages(source_id, slug, type, title, compiled_truth) VALUES ($1, 'smoke-p6-g1/segrecent', 'note', 't', 'x') RETURNING id`, [src]))[0].id);
      expect(await engine.countSegmentedRecentPages([src])).toBe(0);
      await engine.executeRaw(`UPDATE pages SET body_storage = 'segmented', compiled_truth = NULL, timeline = NULL, body_bytes = 10 WHERE id = $1`, [pageId]);
      expect(await engine.countSegmentedRecentPages([src])).toBe(1);
      expect(await engine.countSegmentedRecentPages(null)).toBe(before + 1);
      expect(await engine.countSegmentedRecentPages(['smoke-p6-g1-no-such-source'])).toBe(0);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: countSegmentedRecentPages
// smoke: countStaleFactEmbeddings
  countStaleFactEmbeddings: async () => {
    // Counts the embeddable facts whose vector is not current for the model and width, with their total text length; a current model leaves only the unembedded one.
    const src = 'smoke-p6-g2-stale';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const a = await engine.insertFact({ fact: 'smoke-p6-g2 stale a', source: 'smoke-p6-g2', embedding: unitEmbedding() }, { source_id: src });
      const b = await engine.insertFact({ fact: 'smoke-p6-g2 stale bb', source: 'smoke-p6-g2', embedding: unitEmbedding() }, { source_id: src });
      await engine.executeRaw(`UPDATE facts SET embedding_model = 'smoke-p6-g2-model', embedded_text_hash = md5(fact) WHERE id = $1`, [a.id]);
      await engine.executeRaw(`UPDATE facts SET embedding = NULL WHERE id = $1`, [b.id]);
      expect(await engine.countStaleFactEmbeddings({ model: 'smoke-p6-g2-model', dims: DIM, sourceId: src })).toEqual({ count: 1, chars: 'smoke-p6-g2 stale bb'.length });
      expect(await engine.countStaleFactEmbeddings({ model: 'smoke-p6-g2-other', dims: DIM, sourceId: src }))
        .toEqual({ count: 2, chars: 'smoke-p6-g2 stale a'.length + 'smoke-p6-g2 stale bb'.length });
      expect(await engine.countStaleFactEmbeddings({ model: 'smoke-p6-g2-model', dims: DIM, sourceId: 'smoke-p6-g2-no-such-source' })).toEqual({ count: 0, chars: 0 });
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: countStaleFactEmbeddings
// smoke: countTtlCancelledByName
  countTtlCancelledByName: async () => {
    // Cancelled jobs whose error text matches the pattern and that finished inside the window are counted per job name.
    const q = 'smoke-p6-g1-ttlc';
    const mk = async (name: string, text: string) => engine.executeRaw(
      `INSERT INTO minion_jobs (submission_authority, name, status, queue, error_text, finished_at) VALUES ('{"version":1,"kind":"application"}'::jsonb, $1, 'cancelled', $2, $3, now())`, [name, q, text]);
    try {
      await mk('smoke-p6-g1-ttlc-a', 'smoke-p6-g1 ttl: expired');
      await mk('smoke-p6-g1-ttlc-a', 'smoke-p6-g1 ttl: expired again');
      await mk('smoke-p6-g1-ttlc-b', 'smoke-p6-g1 other reason');
      const mine = (rows: Array<{ name: string; count: number }>) => rows.filter((r) => r.name.startsWith('smoke-p6-g1-ttlc')).map((r) => ({ name: r.name, count: Number(r.count) }));
      expect(mine(await engine.countTtlCancelledByName('smoke-p6-g1 ttl%', 600))).toEqual([{ name: 'smoke-p6-g1-ttlc-a', count: 2 }]);
      expect(mine(await engine.countTtlCancelledByName('smoke-p6-g1 ttl%', 0))).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [q]);
    }
  },
// end smoke: countTtlCancelledByName
// smoke: countTtlExpiredWaiting
  countTtlExpiredWaiting: async () => {
    // A waiting job counts once it has sat unchanged longer than the TTL in hours; a fresh job or another name does not.
    const q = 'smoke-p6-g1-ttlw';
    const name = 'smoke-p6-g1-ttlw-job';
    try {
      await engine.executeRaw(
        `INSERT INTO minion_jobs (submission_authority, name, status, queue, updated_at) VALUES ('{"version":1,"kind":"application"}'::jsonb, $1, 'waiting', $2, now() - interval '5 hours')`, [name, q]);
      await engine.executeRaw(
        `INSERT INTO minion_jobs (submission_authority, name, status, queue) VALUES ('{"version":1,"kind":"application"}'::jsonb, $1, 'waiting', $2)`, [name, q]);
      expect(await engine.countTtlExpiredWaiting(name, 2)).toBe(1);
      expect(await engine.countTtlExpiredWaiting(name, 10)).toBe(0);
      expect(await engine.countTtlExpiredWaiting('smoke-p6-g1-ttlw-none', 2)).toBe(0);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [q]);
    }
  },
// end smoke: countTtlExpiredWaiting
// smoke: countUnlinkedFactStats
  countUnlinkedFactStats: async () => {
    // Over the named sources' active facts of the last 7 days: the total, those with no entity, and the write-time inference tiers; audit-row sources and old facts are left out.
    const src = 'smoke-p6-g2-unlinked-stats';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const mk = (fact: string, entity: string | null, context: string | null, source = 'smoke-p6-g2') =>
        engine.insertFact({ fact, source, entity_slug: entity, context, embedding: unitEmbedding() }, { source_id: src });
      await mk('smoke-p6-g2 stats linked', 'smoke-p6-g2/e', null);
      await mk('smoke-p6-g2 stats unlinked', null, null);
      await mk('smoke-p6-g2 stats inferred', null, 'entity inferred from page');
      await mk('smoke-p6-g2 stats audit', null, null, 'cli:extract-conversation-facts:terminal:v2');
      const old = await mk('smoke-p6-g2 stats old', null, null);
      await engine.executeRaw(`UPDATE facts SET created_at = now() - interval '30 days' WHERE id = $1`, [old.id]);
      const stats = await engine.countUnlinkedFactStats({ sourceIds: [src], auditSources: ['cli:extract-conversation-facts:terminal:v2'], hasAttempts: false });
      expect(stats).toMatchObject({ facts: 3, unlinked: 2, no_subject: 0, conversation_unresolved: 0, inferred_page: 1, inferred_mention: 0 });
      expect(await engine.countUnlinkedFactStats({ sourceIds: ['smoke-p6-g2-no-such-source'], auditSources: [], hasAttempts: false })).toMatchObject({ facts: 0, unlinked: 0 });
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: countUnlinkedFactStats
// smoke: countUnlinkedFactsByOrigin
  countUnlinkedFactsByOrigin: async () => {
    // Groups each named source's newest active facts by write origin with the unlinked share; the window caps how many facts per source are counted.
    const src = 'smoke-p6-g2-unlinked-origin';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const mk = (fact: string, entity: string | null, source: string) =>
        engine.insertFact({ fact, source, entity_slug: entity, embedding: unitEmbedding() }, { source_id: src });
      await mk('smoke-p6-g2 origin remember linked', 'smoke-p6-g2/e', 'smoke-p6-g2');
      await mk('smoke-p6-g2 origin remember unlinked', null, 'smoke-p6-g2');
      await mk('smoke-p6-g2 origin put page unlinked', null, 'mcp:put_page');
      const opts = { sourceIds: [src], auditSources: [], windowPerSource: 50, hasAttempts: false };
      const rows = (await engine.countUnlinkedFactsByOrigin(opts)).map((r) => ({ source_id: r.source_id, origin: r.origin, active: Number(r.active), unlinked: Number(r.unlinked) }));
      expect(rows.sort((x, y) => x.origin.localeCompare(y.origin))).toEqual([
        { source_id: src, origin: 'mcp:put_page', active: 1, unlinked: 1 },
        { source_id: src, origin: 'remember', active: 2, unlinked: 1 },
      ]);
      const capped = await engine.countUnlinkedFactsByOrigin({ ...opts, windowPerSource: 1 });
      expect(capped.reduce((n, r) => n + Number(r.active), 0)).toBe(1);
      expect(await engine.countUnlinkedFactsByOrigin({ ...opts, sourceIds: [] })).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: countUnlinkedFactsByOrigin
// smoke: countValidityLapsedFacts
  countValidityLapsedFacts: async () => {
    // Counts facts whose valid_until has passed and that are not yet expired; a future window or an expired fact does not count.
    const src = 'smoke-p6-g3-lapsed';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const before = await engine.countValidityLapsedFacts();
      const mk = async (text: string) => (await engine.insertFact({ fact: text, source: 'smoke-p6-g3', entity_slug: 'smoke-p6-g3/e' }, { source_id: src })).id;
      const lapsed = await mk('smoke-p6-g3 lapsed fact');
      const future = await mk('smoke-p6-g3 future fact');
      const expired = await mk('smoke-p6-g3 expired fact');
      await engine.executeRaw(`UPDATE facts SET valid_until = now() - interval '1 day' WHERE id IN ($1, $2)`, [lapsed, expired]);
      await engine.executeRaw(`UPDATE facts SET valid_until = now() + interval '1 day' WHERE id = $1`, [future]);
      await engine.executeRaw(`UPDATE facts SET expired_at = now() WHERE id = $1`, [expired]);
      expect(await engine.countValidityLapsedFacts()).toBe(before + 1);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: countValidityLapsedFacts
// smoke: countWorldFacts
  countWorldFacts: async () => {
    // Counts a source's unexpired facts of the named entities; worldOnly keeps world-visible facts, and expired facts or other entities never count.
    const src = 'smoke-p6-g5-world-facts';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const opts = { sourceId: src, entitySlugs: ['smoke-p6-g5/ent'], worldOnly: false, excludePrivate: false };
      expect(await engine.countWorldFacts(opts)).toBe(0);
      await engine.insertFact({ fact: 'smoke-p6-g5 world fact', source: 'smoke-p6-g5', entity_slug: 'smoke-p6-g5/ent', visibility: 'world' }, { source_id: src });
      await engine.insertFact({ fact: 'smoke-p6-g5 private fact', source: 'smoke-p6-g5', entity_slug: 'smoke-p6-g5/ent', visibility: 'private' }, { source_id: src });
      const gone = await engine.insertFact({ fact: 'smoke-p6-g5 expired fact', source: 'smoke-p6-g5', entity_slug: 'smoke-p6-g5/ent', visibility: 'world' }, { source_id: src });
      await engine.executeRaw(`UPDATE facts SET expired_at = '2020-01-01T00:00:00Z' WHERE id = $1`, [gone.id]);
      await engine.insertFact({ fact: 'smoke-p6-g5 other entity', source: 'smoke-p6-g5', entity_slug: 'smoke-p6-g5/other', visibility: 'world' }, { source_id: src });
      expect(await engine.countWorldFacts(opts)).toBe(2);
      expect(await engine.countWorldFacts({ ...opts, worldOnly: true })).toBe(1);
      expect(await engine.countWorldFacts({ ...opts, entitySlugs: [] })).toBe(0);
      expect(await engine.countWorldFacts({ ...opts, sourceId: 'smoke-p6-g5-no-such-source' })).toBe(0);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: countWorldFacts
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
// smoke: deleteFactRelinkMemos
  deleteFactRelinkMemos: async () => {
    // Deletes only the source's attempts of the given tier that name the target slug; other tiers, other slugs and other sources keep theirs, and a repeat deletes nothing more.
    const src = 'smoke-p6-g6-relink-del';
    const otherSrc = 'smoke-p6-g6-relink-del-o';
    const mk = (source: string, factId: number, tier: string, slug: string) =>
      engine.upsertFactRelinkAttempt(source, { factId, outcome: 'memo', reason: null, tier, model: null, targetSlug: slug, runId: null });
    try {
      await mk(src, 2147000211, 'paid', 'smoke-p6-g6/relink-t');
      await mk(src, 2147000212, 'paid', 'smoke-p6-g6/relink-t');
      await mk(src, 2147000213, 'free', 'smoke-p6-g6/relink-t');
      await mk(src, 2147000214, 'paid', 'smoke-p6-g6/relink-u');
      await mk(otherSrc, 2147000211, 'paid', 'smoke-p6-g6/relink-t');
      expect(await engine.deleteFactRelinkMemos(src, 'paid', 'smoke-p6-g6/relink-t')).toBeUndefined();
      const left = async () => (await engine.executeRaw<{ source_id: string; fact_id: string }>(
        'SELECT source_id, fact_id FROM fact_relink_attempts WHERE source_id IN ($1, $2) ORDER BY source_id, fact_id', [src, otherSrc])).map((r) => `${r.source_id}:${r.fact_id}`);
      const expected = [`${src}:2147000213`, `${src}:2147000214`, `${otherSrc}:2147000211`];
      expect(await left()).toEqual(expected);
      await engine.deleteFactRelinkMemos(src, 'paid', 'smoke-p6-g6/relink-t');
      expect(await left()).toEqual(expected);
    } finally {
      await engine.executeRaw('DELETE FROM fact_relink_attempts WHERE source_id IN ($1, $2)', [src, otherSrc]);
    }
  },
// end smoke: deleteFactRelinkMemos
// smoke: deleteManagedSyncFailureObservation
  deleteManagedSyncFailureObservation: async () => {
    // Deletes the failure row only while it still records the observation id; a gone row or another observation returns false.
    const key = 'smoke-p6-g5-obs-key';
    try {
      expect(await engine.deleteManagedSyncFailureObservation(key, 'obs-1')).toBe(false);
      await engine.executeRaw(`INSERT INTO op_checkpoints(op, fingerprint, completed_keys) VALUES ('managed-sync-failure', $1, $2::jsonb)`, [key, JSON.stringify([{ observation_id: 'obs-1' }])]);
      expect(await engine.deleteManagedSyncFailureObservation(key, 'obs-other')).toBe(false);
      expect(await engine.listManagedSyncFailureKeys([key])).toEqual([key]);
      expect(await engine.deleteManagedSyncFailureObservation(key, 'obs-1')).toBe(true);
      expect(await engine.listManagedSyncFailureKeys([key])).toEqual([]);
      expect(await engine.deleteManagedSyncFailureObservation(key, 'obs-1')).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE fingerprint LIKE 'smoke-p6-g5-obs-key%'`);
    }
  },
// end smoke: deleteManagedSyncFailureObservation
// smoke: deleteManagedSyncFailureRow
  deleteManagedSyncFailureRow: async () => {
    // A failure row is kept while a managed-sync cursor shares its key; with `retired` it also needs the source active under another incarnation.
    const src = 'smoke-p6-g5-fail-row';
    const key = 'smoke-p6-g5-fail-row-key';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const inc = (await engine.executeRaw<{ inc: string }>(`SELECT incarnation::text AS inc FROM sources WHERE id = $1`, [src]))[0]!.inc;
      const putFailure = (incarnation: string) => engine.executeRaw(
        `INSERT INTO op_checkpoints(op, fingerprint, completed_keys) VALUES ('managed-sync-failure', $1, $2::jsonb) ON CONFLICT (op, fingerprint) DO UPDATE SET completed_keys = EXCLUDED.completed_keys`,
        [key, JSON.stringify([{ source_id: src, source_incarnation: incarnation }])]);
      // No row: nothing deleted.
      expect(await engine.deleteManagedSyncFailureRow(key, false)).toBe(false);
      // A cursor under the same key keeps the row.
      await putFailure(inc);
      await engine.executeRaw(`INSERT INTO op_checkpoints(op, fingerprint, completed_keys) VALUES ('managed-sync', $1, $2::jsonb)`, [key, JSON.stringify([{ sourceId: src, incarnation: inc }])]);
      expect(await engine.deleteManagedSyncFailureRow(key, false)).toBe(false);
      expect(await engine.listManagedSyncFailureKeys([key])).toEqual([key]);
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = 'managed-sync' AND fingerprint = $1`, [key]);
      // Retired: the row recording the current incarnation is not a retired one, so it stays.
      expect(await engine.deleteManagedSyncFailureRow(key, true)).toBe(false);
      await putFailure('smoke-p6-g5-old-incarnation');
      expect(await engine.deleteManagedSyncFailureRow(key, true)).toBe(true);
      expect(await engine.listManagedSyncFailureKeys([key])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE fingerprint LIKE 'smoke-p6-g5-fail-row%'`);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: deleteManagedSyncFailureRow
// smoke: deleteManagedSyncManifest
  deleteManagedSyncManifest: async () => {
    // A run's manifest row is kept while a managed-sync cursor names the run, and deleted once none does.
    const run = 'smoke-p6-g5-manifest-run';
    try {
      expect(await engine.deleteManagedSyncManifest(run)).toBe(false);
      await engine.executeRaw(`INSERT INTO op_checkpoints(op, fingerprint, completed_keys) VALUES ('managed-sync-manifest', $1, '[]'::jsonb)`, [run]);
      await engine.executeRaw(`INSERT INTO op_checkpoints(op, fingerprint, completed_keys) VALUES ('managed-sync', 'smoke-p6-g5-manifest-cursor', $1::jsonb)`, [JSON.stringify([{ runId: run }])]);
      expect(await engine.deleteManagedSyncManifest(run)).toBe(false);
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = 'managed-sync' AND fingerprint = 'smoke-p6-g5-manifest-cursor'`);
      expect(await engine.deleteManagedSyncManifest(run)).toBe(true);
      const left = await engine.executeRaw(`SELECT 1 FROM op_checkpoints WHERE op = 'managed-sync-manifest' AND fingerprint = $1`, [run]);
      expect(left).toHaveLength(0);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE fingerprint LIKE 'smoke-p6-g5-manifest%'`);
    }
  },
// end smoke: deleteManagedSyncManifest
// smoke: deleteOrphanBinding
  deleteOrphanBinding: async () => {
    // Deletes a binding only while it is still orphaned with no pending request, returning true once and false when nothing was deleted.
    const wt = 'a3a30002-0000-4000-8000-000000000002';
    const [gone, pending, ok] = ['smoke-p6-g3-delorph-gone', 'smoke-p6-g3-delorph-pending', 'smoke-p6-g3-delorph-ok'];
    const inc = 'a3a30002-0000-4000-8000-0000000000bb';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [ok]);
    await engine.executeRaw(`INSERT INTO persistence_worktrees(id, state) VALUES ($1::uuid, 'active')`, [wt]);
    const bound = async (id: string) => (await engine.executeRaw<{ n: number }>(
      `SELECT count(*)::int AS n FROM persistence_source_bindings WHERE source_id = $1`, [id]))[0]!.n;
    try {
      await engine.executeRaw(
        `INSERT INTO persistence_source_bindings(source_id, source_incarnation, worktree_id, relative_path)
           VALUES ($1, $4::uuid, $5::uuid, 'g'), ($2, $4::uuid, $5::uuid, 'p'),
                  ($3, (SELECT incarnation FROM sources WHERE id = $3), $5::uuid, 'o')`, [gone, pending, ok, inc, wt]);
      await engine.executeRaw(
        `INSERT INTO persistence_requests(principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation, state)
           VALUES ('local_cli', 'smoke', gen_random_uuid(), 'put_page', $1, $2::uuid, 'smoke-p6-g3/delorph', 'd', '{}'::jsonb, 0, 0, 'running')`, [pending, inc]);
      // A binding whose source still has that incarnation is not orphaned: kept.
      const okInc = (await engine.executeRaw<{ i: string }>(`SELECT incarnation::text AS i FROM sources WHERE id = $1`, [ok]))[0]!.i;
      expect(await engine.deleteOrphanBinding({ source_id: ok, source_incarnation: okInc })).toBe(false);
      expect(await bound(ok)).toBe(1);
      // An orphan with a pending request is kept until the request is terminal.
      expect(await engine.deleteOrphanBinding({ source_id: pending, source_incarnation: inc })).toBe(false);
      expect(await bound(pending)).toBe(1);
      await engine.executeRaw(`UPDATE persistence_requests SET state = 'cancelled' WHERE source_id = $1`, [pending]);
      expect(await engine.deleteOrphanBinding({ source_id: pending, source_incarnation: inc })).toBe(true);
      expect(await bound(pending)).toBe(0);
      // A plain orphan is deleted once; the repeat finds nothing.
      expect(await engine.deleteOrphanBinding({ source_id: gone, source_incarnation: inc })).toBe(true);
      expect(await bound(gone)).toBe(0);
      expect(await engine.deleteOrphanBinding({ source_id: gone, source_incarnation: inc })).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_requests WHERE source_id = $1`, [pending]);
      await engine.executeRaw(`DELETE FROM persistence_source_bindings WHERE source_id IN ($1, $2, $3)`, [gone, pending, ok]);
      await engine.executeRaw(`DELETE FROM persistence_worktrees WHERE id = $1::uuid`, [wt]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [ok]);
    }
  },
// end smoke: deleteOrphanBinding
// smoke: deleteOrphanConnectorCheckpoint
  deleteOrphanConnectorCheckpoint: async () => {
    // An orphan checkpoint is deleted only while it is unloadable, unchanged since it was read and old enough; any other case leaves the row and answers false.
    const fp = 'smoke-p6-g1-orphan-fp';
    const bounds = { stateOp: 'managed-connector-state' };
    const check = (updated_at: string, fingerprint = fp) => ({ op: 'managed-connector' as const, fingerprint, updated_at });
    const present = async () => (await engine.executeRaw(`SELECT 1 FROM op_checkpoints WHERE op = 'managed-connector' AND fingerprint = $1`, [fp])).length;
    try {
      await engine.executeRaw(`INSERT INTO op_checkpoints(op, fingerprint) VALUES ('managed-connector', $1)`, [fp]);
      const read = (await engine.executeRaw<{ updated_at: string }>(`SELECT updated_at::text AS updated_at FROM op_checkpoints WHERE op = 'managed-connector' AND fingerprint = $1`, [fp]))[0].updated_at;
      expect(await engine.deleteOrphanConnectorCheckpoint(check(read, 'smoke-p6-g1-orphan-missing'), [], bounds)).toBe(false);
      expect(await engine.deleteOrphanConnectorCheckpoint(check(read), [fp], bounds)).toBe(false);
      expect(await engine.deleteOrphanConnectorCheckpoint(check('2001-01-01 00:00:00+00'), [], bounds)).toBe(false);
      expect(await engine.deleteOrphanConnectorCheckpoint(check(read), [], { ...bounds, minAgeDays: 5 })).toBe(false);
      expect(await engine.deleteOrphanConnectorCheckpoint(check(read), [], { ...bounds, before: '2001-01-01 00:00:00+00' })).toBe(false);
      expect(await present()).toBe(1);
      expect(await engine.deleteOrphanConnectorCheckpoint(check(read), [], bounds)).toBe(true);
      expect(await present()).toBe(0);
      expect(await engine.deleteOrphanConnectorCheckpoint(check(read), [], bounds)).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = 'managed-connector' AND fingerprint = $1`, [fp]);
    }
  },
// end smoke: deleteOrphanConnectorCheckpoint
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
// smoke: deleteStalePageWriteGateReceipts
  deleteStalePageWriteGateReceipts: async () => {
    // Deletes the write-gate receipts of one page whose content hash differs from the given one (all of them when the hash is null) and leaves the matching hash and other pages' receipts alone.
    const src = 'smoke-p6-g3-stale';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    let ids: string[] = [];
    try {
      const page = await engine.putPage('smoke-p6-g3/stale-page', { type: 'note', title: 'Stale', compiled_truth: 's' }, { sourceId: src });
      const other = await engine.putPage('smoke-p6-g3/stale-other', { type: 'note', title: 'Other', compiled_truth: 'o' }, { sourceId: src });
      ids = [String(page.id), String(other.id)];
      const seed = async () => {
        await engine.executeRaw(`DELETE FROM write_gate_receipts WHERE target_table = 'pages' AND target_id = ANY($1::text[])`, [ids]);
        await engine.executeRaw(
          `INSERT INTO write_gate_receipts(target_table, target_id, content_hash, tier, detector_version, verdict) VALUES
             ('pages', $1, 'hash-old', 'unknown', 1, 'flag'), ('pages', $1, 'hash-new', 'unknown', 1, 'flag'), ('pages', $2, 'hash-old', 'unknown', 1, 'flag')`, ids);
      };
      const left = async () => (await engine.executeRaw<{ target_id: string; content_hash: string }>(
        `SELECT target_id, content_hash FROM write_gate_receipts WHERE target_table = 'pages' AND target_id = ANY($1::text[]) ORDER BY target_id, content_hash`, [ids])).map((r) => [r.target_id, r.content_hash]);
      await seed();
      await engine.deleteStalePageWriteGateReceipts(src, 'smoke-p6-g3/stale-page', 'hash-new');
      expect(await left()).toEqual([[ids[0], 'hash-new'], [ids[1], 'hash-old']].sort((a, b) => (a[0]! < b[0]! ? -1 : 1)));
      await seed();
      await engine.deleteStalePageWriteGateReceipts(src, 'smoke-p6-g3/stale-page', null);
      expect(await left()).toEqual([[ids[1], 'hash-old']]);
      await engine.deleteStalePageWriteGateReceipts(src, 'smoke-p6-g3/stale-no-such-page', null);
      expect(await left()).toEqual([[ids[1], 'hash-old']]);
    } finally {
      await engine.executeRaw(`DELETE FROM write_gate_receipts WHERE target_table = 'pages' AND target_id = ANY($1::text[])`, [ids]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: deleteStalePageWriteGateReceipts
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
// smoke: ensureFactsKeywordIndex
  ensureFactsKeywordIndex: async () => {
    // The facts keyword index is left alone when it already uses the language and swapped when it does not; the sequence ends on the language it started with.
    expect(await engine.ensureFactsKeywordIndex('english')).toBe('present');
    try {
      expect(await engine.ensureFactsKeywordIndex('simple')).toBe('swapped');
      expect(await engine.ensureFactsKeywordIndex('simple')).toBe('present');
    } finally {
      expect(await engine.ensureFactsKeywordIndex('english')).toBe('swapped');
    }
    expect(await engine.ensureFactsKeywordIndex('english')).toBe('present');
  },
// end smoke: ensureFactsKeywordIndex
// smoke: expireSourceFactNow
  expireSourceFactNow: async () => {
    // Expires an active fact of the named source (true, valid_until now set); a wrong source, an unknown id or an already expired fact returns false and changes nothing.
    const src = 'smoke-p6-g3-expire-now';
    const other = 'smoke-p6-g3-expire-now-other';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
    try {
      const fact = await engine.insertFact({ fact: 'smoke-p6-g3 expire me', source: 'smoke-p6-g3', entity_slug: 'smoke-p6-g3/e' }, { source_id: src });
      const state = async () => (await engine.executeRaw<{ expired: boolean; clipped: boolean }>(
        `SELECT expired_at IS NOT NULL AS expired, valid_until IS NOT NULL AND valid_until <= now() AS clipped FROM facts WHERE id = $1`, [fact.id]))[0]!;
      expect(await engine.expireSourceFactNow(fact.id, other)).toBe(false);
      expect(await engine.expireSourceFactNow(2147483000, src)).toBe(false);
      expect(await state()).toEqual({ expired: false, clipped: false });
      expect(await engine.expireSourceFactNow(fact.id, src)).toBe(true);
      expect(await state()).toEqual({ expired: true, clipped: true });
      expect(await engine.expireSourceFactNow(fact.id, src)).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [src, other]);
    }
  },
// end smoke: expireSourceFactNow
// smoke: factReadableUnder
  factReadableUnder: async () => {
    // A fact reads under the owner's any-visibility rule or the world-only rule, hidden by a trust floor above its tier or a soft-deleted entity page, and never across sources or for an unknown id.
    const src = 'smoke-p6-g5-readable';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      await engine.putPage('smoke-p6-g5/readable-entity', { type: 'note', title: 'entity', compiled_truth: 'smoke body' }, { sourceId: src });
      const world = await engine.insertFact({ fact: 'smoke-p6-g5 world', source: 'smoke-p6-g5', visibility: 'world', entity_slug: 'smoke-p6-g5/readable-entity' }, { source_id: src });
      const priv = await engine.insertFact({ fact: 'smoke-p6-g5 private', source: 'smoke-p6-g5', visibility: 'private', entity_slug: 'smoke-p6-g5/readable-entity' }, { source_id: src });
      const spec = (id: number, o: Partial<{ anyVisibility: boolean; excludePrivate: boolean; floor: 'unknown' | 'agent_written' }> = {}) =>
        ({ id, sourceId: src, anyVisibility: o.anyVisibility ?? false, excludePrivate: o.excludePrivate ?? false, eligibility: o.floor ? { floor: o.floor } : undefined });
      expect(await engine.factReadableUnder(spec(world.id))).toBe(true);
      expect(await engine.factReadableUnder(spec(priv.id))).toBe(false);
      expect(await engine.factReadableUnder(spec(priv.id, { anyVisibility: true }))).toBe(true);
      expect(await engine.factReadableUnder(spec(world.id, { excludePrivate: true }))).toBe(true);
      expect(await engine.factReadableUnder({ ...spec(world.id), sourceId: 'smoke-p6-g5-readable-other' })).toBe(false);
      expect(await engine.factReadableUnder(spec(999_999_999, { anyVisibility: true }))).toBe(false);
      // A fresh fact is stamped `unknown`: a floor at that tier admits it, one above it hides it.
      expect(await engine.factReadableUnder(spec(world.id, { floor: 'unknown' }))).toBe(true);
      expect(await engine.factReadableUnder(spec(world.id, { floor: 'agent_written' }))).toBe(false);
      // A fact about a soft-deleted page is hidden from every reader, the owner too, until the page returns.
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE source_id = $1 AND slug = 'smoke-p6-g5/readable-entity'`, [src]);
      expect(await engine.factReadableUnder(spec(world.id, { anyVisibility: true }))).toBe(false);
      await engine.executeRaw(`UPDATE pages SET deleted_at = NULL WHERE source_id = $1 AND slug = 'smoke-p6-g5/readable-entity'`, [src]);
      expect(await engine.factReadableUnder(spec(world.id, { anyVisibility: true }))).toBe(true);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: factReadableUnder
// smoke: findActiveSingleFact
  findActiveSingleFact: async () => {
    // Answers the lowest-id active fact with the same fingerprint, entity, visibility and page scope (the highest with newest), and null for any mismatch or an expired fact.
    const src = 'smoke-p6-g3-single-fact';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const claim = 'smoke-p6-g3 single claim';
      const first = await engine.insertFact({ fact: claim, source: 'smoke-p6-g3', entity_slug: 'smoke-p6-g3/e' }, { source_id: src });
      const second = await engine.insertFact({ fact: claim, source: 'smoke-p6-g3', entity_slug: 'smoke-p6-g3/e' }, { source_id: src });
      const q = { sourceId: src, entitySlug: 'smoke-p6-g3/e' as string | null, visibility: 'private', fact: claim, attributedTo: null, pageSlug: null, remoteFloor: false };
      expect((await engine.findActiveSingleFact(q))?.id).toBe(first.id);
      expect((await engine.findActiveSingleFact({ ...q, newest: true }))?.id).toBe(second.id);
      expect(await engine.findActiveSingleFact({ ...q, visibility: 'world' })).toBeNull();
      expect(await engine.findActiveSingleFact({ ...q, entitySlug: 'smoke-p6-g3/other' })).toBeNull();
      expect(await engine.findActiveSingleFact({ ...q, fact: 'smoke-p6-g3 another claim' })).toBeNull();
      // A named page matches only facts filed on that page; none is.
      expect(await engine.findActiveSingleFact({ ...q, pageSlug: 'smoke-p6-g3/page' })).toBeNull();
      await engine.executeRaw(`UPDATE facts SET expired_at = now() WHERE id = $1`, [first.id]);
      expect((await engine.findActiveSingleFact(q))?.id).toBe(second.id);
      await engine.executeRaw(`UPDATE facts SET expired_at = now() WHERE id = $1`, [second.id]);
      expect(await engine.findActiveSingleFact(q)).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: findActiveSingleFact
// smoke: getFailedJobForRetry
  getFailedJobForRetry: async () => {
    // A failed job answers its name and data for a retry; a job in any other status, and a missing job, answer null.
    const q = 'smoke-p6-g1-retry';
    try {
      const mk = async (status: string) => Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO minion_jobs (submission_authority, name, status, queue, data) VALUES ('{"version":1,"kind":"application"}'::jsonb, 'smoke-p6-g1-retry-job', $1, $2, '{"k":"v"}'::jsonb) RETURNING id`, [status, q]))[0].id);
      const failed = await mk('failed');
      expect(await engine.getFailedJobForRetry(failed)).toEqual({ name: 'smoke-p6-g1-retry-job', data: { k: 'v' } });
      expect(await engine.getFailedJobForRetry(await mk('waiting'))).toBeNull();
      expect(await engine.getFailedJobForRetry(await mk('completed'))).toBeNull();
      expect(await engine.getFailedJobForRetry(2147483000)).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [q]);
    }
  },
// end smoke: getFailedJobForRetry
// smoke: hasLiveFileBackedPage
  hasLiveFileBackedPage: async () => {
    // True only when a live page of the source among the slugs has a source file; a page with no file, a soft-deleted one, another source's page and no slugs are false.
    const src = 'smoke-p6-g5-file-backed';
    const other = 'smoke-p6-g5-file-backed-other';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
    try {
      const page = (slug: string, sourceId: string) => engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'smoke body' }, { sourceId });
      const filed = await page('smoke-p6-g5/filed', src);
      await page('smoke-p6-g5/unfiled', src);
      const gone = await page('smoke-p6-g5/gone', src);
      const foreign = await page('smoke-p6-g5/foreign', other);
      await engine.executeRaw(`UPDATE pages SET source_path = slug || '.md' WHERE id = ANY($1::int[])`, [[filed.id, gone.id, foreign.id]]);
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE id = $1`, [gone.id]);
      expect(await engine.hasLiveFileBackedPage(src, ['smoke-p6-g5/unfiled', 'smoke-p6-g5/gone', 'smoke-p6-g5/foreign', 'smoke-p6-g5/missing'])).toBe(false);
      expect(await engine.hasLiveFileBackedPage(src, ['smoke-p6-g5/unfiled', 'smoke-p6-g5/filed'])).toBe(true);
      expect(await engine.hasLiveFileBackedPage(src, [])).toBe(false);
      expect(await engine.hasLiveFileBackedPage(other, ['smoke-p6-g5/foreign'])).toBe(true);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = ANY($1::text[])`, [[src, other]]);
    }
  },
// end smoke: hasLiveFileBackedPage
// smoke: isConceptStillHeld
  isConceptStillHeld: async () => {
    // A held concept tombstone is still held at its own delete instant only; another instant, a live page or an owed purge is not.
    const src = 'smoke-p6-g6-src-ish';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    let owed: string | null = null;
    try {
      const page = await engine.putPage('smoke-p6-g6/ish', { type: 'concept', title: 'Ish', compiled_truth: 'c.', frontmatter: { synthesized_by: 'synthesize_concepts-v1' } }, { sourceId: src });
      await engine.executeRaw('UPDATE pages SET deleted_at = now() WHERE id = $1', [page.id]);
      await engine.executeRaw(`INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason, marked_at) SELECT 'pages', id::text, source_id, 'smoke', deleted_at FROM pages WHERE id = $1`, [page.id]);
      const held = (await engine.readHeldConcept(page.id))!;
      expect(await engine.isConceptStillHeld(page.id, held.deleted_us)).toBe(true);
      expect(await engine.isConceptStillHeld(page.id, String(BigInt(held.deleted_us) + 1n))).toBe(false);
      expect(await engine.isConceptStillHeld(999_999_999, held.deleted_us)).toBe(false);
      owed = String(page.id);
      await engine.writeOpCheckpointRecords('owed-page-purge', [{ fingerprint: owed, record: { owed: true } }]);
      expect(await engine.isConceptStillHeld(page.id, held.deleted_us)).toBe(false);
    } finally {
      if (owed) await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = 'owed-page-purge' AND fingerprint = $1`, [owed]);
      await engine.executeRaw(`DELETE FROM needs_rederive WHERE source_id = $1`, [src]);
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: isConceptStillHeld
// smoke: listAmbiguousExtractionInputs
  listAmbiguousExtractionInputs: async () => {
    // Lists the conversation pages held for an undetected format with their grammar counts and the total; another truncation kind and another pipeline are not listed.
    const src = 'smoke-p6-g2-ambiguous';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const before = await engine.listAmbiguousExtractionInputs();
      const mk = (slug: string) => engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'conversation.' }, { sourceId: src });
      const held = await mk('smoke/p6-g2/ambiguous');
      const other = await mk('smoke/p6-g2/other-kind');
      await engine.executeRaw(`INSERT INTO page_extraction_state(page_id, pipeline, pipeline_version, input_truncated) VALUES
        ($1, 'conversation_facts', 1, '{"kind":"detection_ambiguous","grammars":{"smoke-p6-g2":2}}'::jsonb),
        ($2, 'conversation_facts', 1, '{"kind":"grammar_chosen"}'::jsonb),
        ($2, 'extract_atoms', 1, '{"kind":"detection_ambiguous"}'::jsonb)`, [held.id, other.id]);
      const rows = await engine.listAmbiguousExtractionInputs();
      expect(rows).toHaveLength(before.length + 1);
      expect(rows.find((r) => r.page === `${src}:smoke/p6-g2/ambiguous`)).toMatchObject({ grammars: { 'smoke-p6-g2': 2 }, total: before.length + 1 });
      expect(rows.some((r) => r.page === `${src}:smoke/p6-g2/other-kind`)).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listAmbiguousExtractionInputs
// smoke: listArchivedSourceIds
  listArchivedSourceIds: async () => {
    // Lists archived sources only: an archived source appears, an active one and the seeded default do not.
    const arch = 'smoke-p6-g5-archived-src';
    const live = 'smoke-p6-g5-active-src';
    await engine.executeRaw(`INSERT INTO sources(id, name, archived) VALUES ($1, $1, true), ($2, $2, false)`, [arch, live]);
    try {
      const ids = await engine.listArchivedSourceIds();
      expect(ids).toContain(arch);
      expect(ids).not.toContain(live);
      expect(ids).not.toContain('default');
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = ANY($1::text[])`, [[arch, live]]);
    }
  },
// end smoke: listArchivedSourceIds
// smoke: listAtomBacklogSourceIds
  listAtomBacklogSourceIds: async () => {
    // A source is listed once it has a live page, in byte order of its id; a source whose only page is soft-deleted is not listed.
    const live = 'smoke-p6-g1-backlog-live';
    const gone = 'smoke-p6-g1-backlog-gone';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [live, gone]);
    try {
      await engine.executeRaw(`INSERT INTO pages(source_id, slug, type, title, compiled_truth) VALUES ($1, 'smoke-p6-g1/backlog', 'note', 't', 'x')`, [live]);
      await engine.executeRaw(`INSERT INTO pages(source_id, slug, type, title, compiled_truth, deleted_at) VALUES ($1, 'smoke-p6-g1/backlog', 'note', 't', 'x', now())`, [gone]);
      const ids = (await engine.listAtomBacklogSourceIds()).map((r) => r.source_id);
      expect(ids).toContain('default');
      expect(ids).toContain(live);
      expect(ids).not.toContain(gone);
      expect(ids).toEqual([...ids].sort());
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = ANY($1::text[])`, [[live, gone]]);
    }
  },
// end smoke: listAtomBacklogSourceIds
// smoke: listBodyRecheckGroups
  listBodyRecheckGroups: async () => {
    // Groups the drifted atoms of live inline pages by page and source hash when the hash names no live page of their source; a managed atom a run reused at the page's current content is not drift.
    const src = 'smoke-p6-g2-recheck-groups';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const origin = await engine.putPage('smoke/p6-g2/recheck-origin', { type: 'note', title: 'Origin', compiled_truth: 'origin.' }, { sourceId: src });
      await engine.executeRaw(`UPDATE pages SET content_hash = 'smoke-p6-g2-content-hash' WHERE id = $1`, [origin.id]);
      const atom = await engine.putPage('smoke/p6-g2/recheck-atom', { type: 'atom', title: 'Atom', compiled_truth: 'atom.' }, { sourceId: src });
      const setFrontmatter = (managed: boolean) => engine.executeRaw(`UPDATE pages SET frontmatter = $2::text::jsonb WHERE id = $1`, [atom.id, JSON.stringify(
        { source_hash: '0123456789abcdef', source_slug: 'smoke/p6-g2/recheck-origin', ...(managed ? { managed_extraction: 'true' } : {}) })]);
      await setFrontmatter(false);
      expect(await engine.listBodyRecheckGroups()).toEqual([{ page_id: origin.id, sh: '0123456789abcdef', n: 1 }]);
      // A reused-at-current-content checkpoint spares only a managed atom.
      await engine.executeRaw(
        `INSERT INTO op_checkpoints(op, fingerprint, completed_keys, updated_at)
           SELECT 'managed-atoms', 'smoke-p6-g2-recheck', jsonb_build_array(jsonb_build_object('sourceId', s.id, 'incarnation', s.incarnation::text, 'kind', 'page',
                    'pageId', $2::int, 'contentHash', 'smoke-p6-g2-content-hash', 'atomsContentHash', '0123456789abcdef0000')), now()
             FROM sources s WHERE s.id = $1`, [src, origin.id]);
      expect(await engine.listBodyRecheckGroups()).toEqual([{ page_id: origin.id, sh: '0123456789abcdef', n: 1 }]);
      await setFrontmatter(true);
      expect(await engine.listBodyRecheckGroups()).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = 'managed-atoms' AND fingerprint = 'smoke-p6-g2-recheck'`);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listBodyRecheckGroups
// smoke: listBodyRecheckVersions
  listBodyRecheckVersions: async () => {
    // Lists a page's inline versions that hold a body, newest first; a segmented version, a page with no versions and an unknown page list nothing.
    const src = 'smoke-p6-g2-recheck-versions';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const page = await engine.putPage('smoke/p6-g2/recheck-versions', { type: 'note', title: 'Versions', compiled_truth: 'now.' }, { sourceId: src });
      await engine.executeRaw(`DELETE FROM page_versions WHERE page_id = $1`, [page.id]);
      expect(await engine.listBodyRecheckVersions(page.id)).toEqual([]);
      await engine.executeRaw(
        `INSERT INTO page_versions(page_id, compiled_truth, timeline, title, type, frontmatter) VALUES ($1, 'version one', 't1', 'Title One', 'note', '{"v":1}'::jsonb)`, [page.id]);
      await engine.executeRaw(
        `INSERT INTO page_versions(page_id, compiled_truth, timeline, title, type, frontmatter) VALUES ($1, 'version two', 't2', 'Title Two', 'note', '{"v":2}'::jsonb)`, [page.id]);
      await engine.executeRaw(
        `INSERT INTO page_versions(page_id, compiled_truth, timeline, title, type, body_storage, body_generation) VALUES ($1, NULL, NULL, 'Segmented', 'note', 'segmented', 1)`, [page.id]);
      const rows = await engine.listBodyRecheckVersions(page.id);
      expect(rows.map((r) => ({ compiled_truth: r.compiled_truth, timeline: r.timeline, title: r.title, type: r.type, frontmatter: r.frontmatter }))).toEqual([
        { compiled_truth: 'version two', timeline: 't2', title: 'Title Two', type: 'note', frontmatter: { v: 2 } },
        { compiled_truth: 'version one', timeline: 't1', title: 'Title One', type: 'note', frontmatter: { v: 1 } },
      ]);
      expect(await engine.listBodyRecheckVersions(987_654_321)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listBodyRecheckVersions
// smoke: listBudgetLimitedRows
  listBudgetLimitedRows: async () => {
    // Lists held and capped pages that still wait for vectors, by source, state and reason, with their chunk and character counts; an open budget and another source are left out.
    const src = 'smoke-p6-g2-budget-rows';
    const other = 'smoke-p6-g2-budget-rows-other';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
    try {
      const held = await engine.putPage('smoke/p6-g2/held', { type: 'note', title: 'Held', compiled_truth: 'held.' }, { sourceId: src });
      const open = await engine.putPage('smoke/p6-g2/open', { type: 'note', title: 'Open', compiled_truth: 'open.' }, { sourceId: src });
      const elsewhere = await engine.putPage('smoke/p6-g2/elsewhere', { type: 'note', title: 'Else', compiled_truth: 'else.' }, { sourceId: other });
      for (const [slug, id, text, source] of [['smoke/p6-g2/held', held.id, 'held chunk text', src], ['smoke/p6-g2/open', open.id, 'open chunk', src], ['smoke/p6-g2/elsewhere', elsewhere.id, 'else', other]] as const) {
        await engine.upsertChunks(slug, [{ chunk_index: 0, chunk_text: text, chunk_source: 'compiled_truth' }], { sourceId: source });
        await engine.executeRaw(`INSERT INTO page_embedding_budget(page_id, state, reason) VALUES ($1, $2, 'archive_backfill')`, [id, id === open.id ? 'open' : 'held']);
      }
      const norm = (rows: Awaited<ReturnType<typeof engine.listBudgetLimitedRows>>) =>
        rows.map((r) => ({ source_id: r.source_id, state: r.state, reason: r.reason, pages: Number(r.pages), chunks: Number(r.chunks), chars: Number(r.chars) }));
      expect(norm(await engine.listBudgetLimitedRows({ column: 'embedding', sourceId: src, signature: null })))
        .toEqual([{ source_id: src, state: 'held', reason: 'archive_backfill', pages: 1, chunks: 1, chars: 'held chunk text'.length }]);
      const all = norm(await engine.listBudgetLimitedRows({ column: 'embedding', signature: null }));
      expect(all.map((r) => r.source_id).sort()).toEqual([src, other]);
      expect(await engine.listBudgetLimitedRows({ column: 'embedding', sourceId: 'smoke-p6-g2-no-such-source', signature: null })).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = ANY($1::text[])`, [[src, other]]);
    }
  },
// end smoke: listBudgetLimitedRows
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
// smoke: listCheckoutRoots
  listCheckoutRoots: async () => {
    // Lists live sources' roots with their ids, plus the roots this host's worktree bindings hold (no id); an archived source's root and another host's binding are left out.
    const [live, dead] = ['smoke-p6-g6-src-root-live', 'smoke-p6-g6-src-root-dead'];
    const hostId = '00000000-0000-4000-8000-0000000006a1';
    const worktreeId = '00000000-0000-4000-8000-0000000006a2';
    try {
      await engine.executeRaw(`INSERT INTO sources (id, name, local_path) VALUES ($1, $1, '/smoke-p6-g6/live'), ($2, $2, '/smoke-p6-g6/dead')`, [live, dead]);
      await engine.executeRaw('UPDATE sources SET archived = true WHERE id = $1', [dead]);
      await engine.executeRaw('INSERT INTO persistence_worktrees (id) VALUES ($1)', [worktreeId]);
      await engine.executeRaw(`INSERT INTO persistence_host_bindings (worktree_id, host_id, local_path, coordination_path) VALUES ($1, $2, '/smoke-p6-g6/host', '/smoke-p6-g6/coord')`, [worktreeId, hostId]);
      const mine = (rows: Array<{ root: string; source_id: string | null }>) => rows.filter((r) => r.root.startsWith('/smoke-p6-g6/')).sort((x, y) => (x.root < y.root ? -1 : 1));
      expect(mine(await engine.listCheckoutRoots(hostId))).toEqual([{ root: '/smoke-p6-g6/host', source_id: null }, { root: '/smoke-p6-g6/live', source_id: live }]);
      // Another host (or none) holds no worktree root.
      expect(mine(await engine.listCheckoutRoots(null))).toEqual([{ root: '/smoke-p6-g6/live', source_id: live }]);
    } finally {
      await engine.executeRaw('DELETE FROM persistence_host_bindings WHERE worktree_id = $1', [worktreeId]);
      await engine.executeRaw('DELETE FROM persistence_worktrees WHERE id = $1', [worktreeId]);
      await engine.executeRaw('DELETE FROM sources WHERE id IN ($1, $2)', [live, dead]);
    }
  },
// end smoke: listCheckoutRoots
// smoke: listConceptIncomingLinks
  listConceptIncomingLinks: async () => {
    // Lists links into the page from other live pages as row objects; self links, deleted sources and concept provenance are left out.
    const src = 'smoke-p6-g6-src-cil';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const mk = (slug: string) => engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'body.' }, { sourceId: src });
      const target = await mk('smoke-p6-g6/cil-target');
      const live = await mk('smoke-p6-g6/cil-live');
      const gone = await mk('smoke-p6-g6/cil-gone');
      const prov = await mk('smoke-p6-g6/cil-prov');
      expect(await engine.listConceptIncomingLinks(target.id)).toEqual([]);
      await engine.executeRaw(`INSERT INTO links (from_page_id, to_page_id, link_type, context) VALUES ($1, $4, 'mentions', 'live'), ($2, $4, 'mentions', 'gone'), ($3, $4, 'mentions', 'prov'), ($4, $4, 'mentions', 'self')`, [live.id, gone.id, prov.id, target.id]);
      await engine.executeRaw(`UPDATE links SET link_source = 'concept-provenance' WHERE from_page_id = $1 AND to_page_id = $2`, [prov.id, target.id]);
      await engine.executeRaw('UPDATE pages SET deleted_at = now() WHERE id = $1', [gone.id]);
      const rows = (await engine.listConceptIncomingLinks(target.id)) as Array<{ from_page_id: number; to_page_id: number; context: string }>;
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ from_page_id: live.id, to_page_id: target.id, context: 'live' });
    } finally {
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: listConceptIncomingLinks
// smoke: listConnectorSources
  listConnectorSources: async () => {
    // Lists exactly the sources whose config.kind is a connector kind, archived ones included, with incarnation text; `lock` returns the same rows.
    const [slack, archived, notes, plain] = ['smoke-p6-g3-conn-slack', 'smoke-p6-g3-conn-archived', 'smoke-p6-g3-conn-notes', 'smoke-p6-g3-conn-plain'];
    try {
      await engine.executeRaw(
        `INSERT INTO sources(id, name, config, archived) VALUES
           ($1, $1, '{"kind":"slack"}'::jsonb, false), ($2, $2, '{"kind":"github"}'::jsonb, true),
           ($3, $3, '{"kind":"notes"}'::jsonb, false), ($4, $4, '{}'::jsonb, false)`, [slack, archived, notes, plain]);
      for (const opts of [undefined, { lock: true }]) {
        const mine = (await engine.listConnectorSources(opts)).filter((s) => s.id.startsWith('smoke-p6-g3-conn-'));
        expect(mine.map((s) => [s.id, s.archived]).sort()).toEqual([[archived, true], [slack, false]]);
        expect(mine.every((s) => /^[0-9a-f-]{36}$/.test(s.incarnation) && s.local_path === null)).toBe(true);
        const cfg = mine.find((s) => s.id === slack)!.config;
        expect(typeof cfg === 'string' ? JSON.parse(cfg) : cfg).toEqual({ kind: 'slack' });
      }
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2, $3, $4)`, [slack, archived, notes, plain]);
    }
  },
// end smoke: listConnectorSources
// smoke: listConversationFactRows
  listConversationFactRows: async () => {
    // Returns the newest unexpired extraction-outcome rows of the named sources, newest first, at most the limit; ordinary facts, expired rows and other sources are left out.
    const src = 'smoke-p6-g2-conv-rows';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const mk = (fact: string, source: string) => engine.insertFact({ fact, source, embedding: unitEmbedding() }, { source_id: src });
      const first = await mk('EXTRACTION_COMPLETE', 'cli:extract-conversation-facts:terminal:v2');
      const second = await mk('EXTRACTION_NOT_APPLICABLE', 'cli:extract-conversation-facts:non-extractable:v2');
      const expired = await mk('EXTRACTION_COMPLETE', 'cli:extract-conversation-facts:terminal:v2');
      await mk('smoke-p6-g2 ordinary', 'smoke-p6-g2');
      await engine.executeRaw(`UPDATE facts SET expired_at = now() WHERE id = $1`, [expired.id]);
      await engine.executeRaw(`UPDATE facts SET source_markdown_slug = 'smoke/p6-g2/conv-a', context = 'smoke-p6-g2-context' WHERE id = $1`, [first.id]);
      const rows = await engine.listConversationFactRows([src], 10);
      expect(rows).toEqual([
        { source_id: src, slug: null, context: null },
        { source_id: src, slug: 'smoke/p6-g2/conv-a', context: 'smoke-p6-g2-context' },
      ]);
      expect(second.id).toBeGreaterThan(first.id);
      expect(await engine.listConversationFactRows([src], 1)).toHaveLength(1);
      expect(await engine.listConversationFactRows(['smoke-p6-g2-no-such-source'], 10)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listConversationFactRows
// smoke: listDeadFactsAbsorbJobsByKeys
  listDeadFactsAbsorbJobsByKeys: async () => {
    // Returns the dead facts-absorb jobs whose idempotency key is listed, by id, with slug and source (default when none); live jobs, unlisted keys and other job names never appear.
    const ids: number[] = [];
    const job = async (name: string, status: string, key: string, data: object): Promise<number> => {
      const [r] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO minion_jobs(name, status, idempotency_key, data, error_text, finished_at, submission_authority)
         VALUES ($1, $2, $3, $4::jsonb, 'boom', now(), '{"version":1,"kind":"application"}'::jsonb) RETURNING id`,
        [name, status, key, JSON.stringify(data)]);
      ids.push(r!.id);
      return r!.id;
    };
    try {
      expect(await engine.listDeadFactsAbsorbJobsByKeys([])).toEqual([]);
      const a = await job('facts-absorb', 'dead', 'smoke-p6-g5-fa:a', { slug: 'smoke-p6-g5/a' });
      const b = await job('facts-absorb', 'dead', 'smoke-p6-g5-fa:b', { slug: 'smoke-p6-g5/b', sourceId: 'smoke-p6-g5-src' });
      await job('facts-absorb', 'dead', 'smoke-p6-g5-fa:unlisted', {});
      await job('facts-absorb', 'failed', 'smoke-p6-g5-fa:failed', {});
      await job('other-name', 'dead', 'smoke-p6-g5-fa:other', {});
      const keys = ['smoke-p6-g5-fa:b', 'smoke-p6-g5-fa:a', 'smoke-p6-g5-fa:failed', 'smoke-p6-g5-fa:other', 'smoke-p6-g5-fa:nobody'];
      const rows = await engine.listDeadFactsAbsorbJobsByKeys(keys);
      expect(rows.map((r) => r.id)).toEqual([a, b]);
      expect(rows[0]).toMatchObject({ idempotency_key: 'smoke-p6-g5-fa:a', status: 'dead', error_text: 'boom', slug: 'smoke-p6-g5/a', source_id: 'default' });
      expect(rows[1]).toMatchObject({ slug: 'smoke-p6-g5/b', source_id: 'smoke-p6-g5-src' });
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE id = ANY($1::int[])`, [ids]);
    }
  },
// end smoke: listDeadFactsAbsorbJobsByKeys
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
// smoke: listDriftConflictGroups
  listDriftConflictGroups: async () => {
    // Groups only source_changed conflict receipts by slug with receipt, drift, producer and last-request detail, honouring the sequence window, slug prefixes, live-page filter and paging.
    const src = 'smoke-p6-g3-drift-groups';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    const receipt = async (slug: string, state: string, code: string | null, message: string | null, intent: string | null) => (await engine.executeRaw<{ request_id: string }>(
      `INSERT INTO persistence_requests(principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent, intent_bytes, terminal_reservation, state, error_code, error_message)
         SELECT 'local_cli', 'smoke', gen_random_uuid(), 'put_page', id, incarnation, $2, 'd', '{}'::jsonb, $6::jsonb, 0, 0, $3, $4, $5 FROM sources WHERE id = $1
         RETURNING request_id::text AS request_id`, [src, slug, state, code, message, intent]))[0]!.request_id;
    try {
      const a = 'smoke-p6-g3/drift/a';
      const b = 'smoke-p6-g3/drift/b';
      await receipt(a, 'conflict', 'source_changed', 'drift!', null);
      const lastA = await receipt(a, 'conflict', 'source_changed', 'other message', '{"kind":"tool"}');
      await receipt(b, 'conflict', 'source_changed', 'drift!', null);
      await receipt('smoke-p6-g3/drift/c', 'failed', 'source_changed', 'drift!', null);
      await receipt('smoke-p6-g3/drift/d', 'conflict', 'revision_conflict', 'drift!', null);
      const bounds = (await engine.readDriftConflictBounds(src))!;
      const base = { incarnation: bounds.incarnation, floor: '0', through: bounds.top!, requireLivePage: false, excludePrivate: false, after: '', limit: 10, driftMessage: 'drift!' };
      const all = await engine.listDriftConflictGroups(src, base);
      expect([all.slugs, all.receipts]).toEqual([2, 3]);
      expect(all.rows.map((r) => [r.slug, r.receipts, r.drift_receipts])).toEqual([[a, 2, 1], [b, 1, 1]]);
      expect(all.rows[0]!.producers).toEqual(['put_page', 'put_page:tool']);
      expect(all.rows[0]!.last_request_id).toBe(lastA);
      expect(all.rows[0]!.first_seen).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
      const paged = await engine.listDriftConflictGroups(src, { ...base, after: a, limit: 1 });
      expect(paged.rows.map((r) => r.slug)).toEqual([b]);
      expect([paged.slugs, paged.receipts]).toEqual([2, 3]);
      const fenced = await engine.listDriftConflictGroups(src, { ...base, slugPrefixes: ['smoke-p6-g3/drift/a'] });
      expect([fenced.slugs, fenced.receipts, fenced.rows.length]).toEqual([1, 2, 1]);
      const none = await engine.listDriftConflictGroups(src, { ...base, requireLivePage: true });
      expect(none).toEqual({ slugs: 0, receipts: 0, rows: [] });
      const windowed = await engine.listDriftConflictGroups(src, { ...base, floor: bounds.top! });
      expect(windowed).toEqual({ slugs: 0, receipts: 0, rows: [] });
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_requests WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listDriftConflictGroups
// smoke: listExtractionInputReceipts
  listExtractionInputReceipts: async () => {
    // Groups the receipts of partly read extraction inputs by pipeline and kind with their pages and samples; the ambiguous-format and grammar-chosen kinds are not receipts.
    const src = 'smoke-p6-g2-receipts';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const mk = (slug: string) => engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'receipt.' }, { sourceId: src });
      const a = await mk('smoke/p6-g2/receipt-a');
      const b = await mk('smoke/p6-g2/receipt-b');
      await engine.executeRaw(`INSERT INTO page_extraction_state(page_id, pipeline, pipeline_version, input_truncated) VALUES
        ($1, 'extract_atoms', 1, '{"kind":"smoke_p6_g2_cut"}'::jsonb),
        ($2, 'extract_atoms', 1, '{"kind":"smoke_p6_g2_cut"}'::jsonb),
        ($2, 'conversation_facts', 1, '{"kind":"grammar_chosen"}'::jsonb)`, [a.id, b.id]);
      const rows = await engine.listExtractionInputReceipts();
      const mine = rows.filter((r) => r.kind.startsWith('smoke_p6_g2'));
      expect(mine).toHaveLength(1);
      expect(mine[0]).toMatchObject({ pipeline: 'extract_atoms', kind: 'smoke_p6_g2_cut', pages: 2 });
      expect([...mine[0]!.samples].sort()).toEqual([`${src}:smoke/p6-g2/receipt-a`, `${src}:smoke/p6-g2/receipt-b`]);
      expect(rows.some((r) => r.kind === 'grammar_chosen')).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listExtractionInputReceipts
// smoke: listFactsAbsorbJobsByKeyPrefix
  listFactsAbsorbJobsByKeyPrefix: async () => {
    // Returns the facts-absorb jobs under a key prefix that are dead or whose key is tracked, by id; a live untracked job, another prefix and another job name are left out.
    const ids: number[] = [];
    const job = async (name: string, status: string, key: string): Promise<number> => {
      const [r] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO minion_jobs(name, status, idempotency_key, data, finished_at, submission_authority)
         VALUES ($1, $2, $3, '{"slug":"smoke-p6-g5/p"}'::jsonb, now(), '{"version":1,"kind":"application"}'::jsonb) RETURNING id`,
        [name, status, key]);
      ids.push(r!.id);
      return r!.id;
    };
    try {
      expect(await engine.listFactsAbsorbJobsByKeyPrefix({ prefix: 'smoke-p6-g5-kp:', keys: [] })).toEqual([]);
      const dead = await job('facts-absorb', 'dead', 'smoke-p6-g5-kp:dead');
      const tracked = await job('facts-absorb', 'completed', 'smoke-p6-g5-kp:tracked');
      await job('facts-absorb', 'completed', 'smoke-p6-g5-kp:untracked');
      await job('facts-absorb', 'dead', 'smoke-p6-g5-other:dead');
      await job('other-name', 'dead', 'smoke-p6-g5-kp:other-name');
      const rows = await engine.listFactsAbsorbJobsByKeyPrefix({ prefix: 'smoke-p6-g5-kp:', keys: ['smoke-p6-g5-kp:tracked', 'smoke-p6-g5-other:dead'] });
      expect(rows.map((r) => [r.id, r.status])).toEqual([[dead, 'dead'], [tracked, 'completed']]);
      expect(rows[0]).toMatchObject({ idempotency_key: 'smoke-p6-g5-kp:dead', slug: 'smoke-p6-g5/p', source_id: 'default' });
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE id = ANY($1::int[])`, [ids]);
    }
  },
// end smoke: listFactsAbsorbJobsByKeyPrefix
// smoke: listFactsAbsorbJobsStillDead
  listFactsAbsorbJobsStillDead: async () => {
    // Lists facts-absorb jobs that died or failed inside the window with no later completed job for the same page, newest first, capped at limit while total counts them all.
    const ids: number[] = [];
    const job = async (status: string, slug: string, ageHours: number): Promise<number> => {
      const [r] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO minion_jobs(name, status, data, finished_at, submission_authority)
         VALUES ('facts-absorb', $1, jsonb_build_object('slug', $2::text), now() - ($3::double precision * interval '1 hour'), '{"version":1,"kind":"application"}'::jsonb) RETURNING id`,
        [status, slug, ageHours]);
      ids.push(r!.id);
      return r!.id;
    };
    const mine = <T extends { id: number }>(jobs: T[]): T[] => jobs.filter((j) => ids.includes(j.id));
    try {
      const base = await engine.listFactsAbsorbJobsStillDead({ hours: 24, limit: 100 });
      const healed = await job('dead', 'smoke-p6-g5/healed', 2);
      const healedBy = await job('completed', 'smoke-p6-g5/healed', 1);
      const stuckDead = await job('dead', 'smoke-p6-g5/stuck', 2);
      const stuckFailed = await job('failed', 'smoke-p6-g5/failed', 1);
      const old = await job('dead', 'smoke-p6-g5/old', 100);
      const got = await engine.listFactsAbsorbJobsStillDead({ hours: 24, limit: 100 });
      expect(got.total).toBe(base.total + 2);
      expect(mine(got.jobs).map((j) => [j.id, j.status, j.slug, j.source_id])).toEqual([[stuckFailed, 'failed', 'smoke-p6-g5/failed', 'default'], [stuckDead, 'dead', 'smoke-p6-g5/stuck', 'default']]);
      expect([healed, healedBy, old].some((id) => got.jobs.some((j) => j.id === id))).toBe(false);
      const capped = await engine.listFactsAbsorbJobsStillDead({ hours: 24, limit: 1 });
      expect(capped.total).toBe(got.total);
      expect(capped.jobs).toHaveLength(1);
      expect(capped.jobs[0]!.id).toBe(got.jobs[0]!.id);
      expect((await engine.listFactsAbsorbJobsStillDead({ hours: 1000, limit: 100 })).total).toBe(got.total + 1);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE id = ANY($1::int[])`, [ids]);
    }
  },
// end smoke: listFactsAbsorbJobsStillDead
// smoke: listFreshnessTargets
  listFreshnessTargets: async () => {
    // Lists a worktree's committed import targets from the last window hours, newest receipt first, at least one and at most the limit; working-tree imports, other kinds and receipts outside the window are left out.
    const src = 'smoke-p6-g2-freshness';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    const [worktree] = await engine.executeRaw<{ id: string }>(`INSERT INTO persistence_worktrees DEFAULT VALUES RETURNING id::text AS id`);
    try {
      const [inc] = await engine.executeRaw<{ incarnation: string }>(`SELECT incarnation::text AS incarnation FROM sources WHERE id = $1`, [src]);
      const receipt = (target: string, intent: Record<string, unknown>, hoursAgo: number) => engine.executeRaw(
        `INSERT INTO persistence_requests(principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, worktree_id, digest, intent, authority,
            intent_bytes, terminal_reservation, state, completed_at)
           VALUES ('local_cli', 'smoke-p6-g2', gen_random_uuid(), 'put', $1, $2::uuid, $3, $4::uuid, 'smoke-p6-g2-digest', $5::text::jsonb, '{}'::jsonb, 1, 1, 'committed',
                   now() - ($6 || ' hours')::interval)`,
        [src, inc!.incarnation, `smoke/p6-g2/${target}`, worktree!.id, JSON.stringify(intent), String(hoursAgo)]);
      await receipt('r1', { kind: 'managed_sync_import', target: 'commit-old', from: 'base' }, 5);
      await receipt('r2', { kind: 'managed_sync_import', target: 'commit-new', from: 'base' }, 1);
      await receipt('r3', { kind: 'managed_sync_import', target: 'commit-outside-window', from: 'base' }, 100);
      await receipt('r4', { kind: 'managed_sync_import', target: 'commit-working', from: 'base', working: 'true' }, 1);
      await receipt('r5', { kind: 'managed_sync_other', target: 'commit-other-kind', from: 'base' }, 1);
      await receipt('r6', { kind: 'managed_sync_import', target: 'commit-no-from' }, 1);
      expect(await engine.listFreshnessTargets(worktree!.id, inc!.incarnation, 24, 10)).toEqual(['commit-new', 'commit-old']);
      expect(await engine.listFreshnessTargets(worktree!.id, inc!.incarnation, 24, 1)).toEqual(['commit-new']);
      // A limit below 1 still yields one target.
      expect(await engine.listFreshnessTargets(worktree!.id, inc!.incarnation, 24, 0)).toEqual(['commit-new']);
      expect(await engine.listFreshnessTargets(worktree!.id, inc!.incarnation, 200, 10)).toHaveLength(3);
      expect(await engine.listFreshnessTargets('00000000-0000-4000-8000-00000000b2f1', inc!.incarnation, 24, 10)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_requests WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM persistence_worktrees WHERE id = $1::uuid`, [worktree!.id]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listFreshnessTargets
// smoke: listGitImageHoldCounts
  listGitImageHoldCounts: async () => {
    // A source's hold summary reports its image-hold count under the source id; sources with no summary and an empty scope report nothing.
    const src = 'smoke-p6-g1-holds';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      expect(await engine.listGitImageHoldCounts([src])).toEqual([]);
      await engine.executeRaw(
        `INSERT INTO op_checkpoints(op, fingerprint, completed_keys) SELECT 'sync-hold-summary', s.id || ':' || s.incarnation::text, '[{"images":2}]'::jsonb FROM sources s WHERE s.id = $1`, [src]);
      expect(await engine.listGitImageHoldCounts([src])).toEqual([{ source_id: src, images: 2 }]);
      expect(await engine.listGitImageHoldCounts(['default'])).toEqual([]);
      expect(await engine.listGitImageHoldCounts([])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = 'sync-hold-summary' AND fingerprint LIKE $1`, [`${src}:%`]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listGitImageHoldCounts
// smoke: listGuestSourceRows
  listGuestSourceRows: async () => {
    // Lists the sources whose config says guest or that have a guest_sources row (with its writers and ceiling), by id; ordinary sources are left out.
    const [marked, rowed, plain] = ['smoke-p6-g6-src-gr-a', 'smoke-p6-g6-src-gr-b', 'smoke-p6-g6-src-gr-c'];
    try {
      await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ($1, $1, '{"guest": true}'::jsonb), ($2, $2, '{}'::jsonb), ($3, $3, '{}'::jsonb)`, [marked, rowed, plain]);
      await engine.executeRaw(`INSERT INTO guest_sources (source_id, writers, trust_ceiling) VALUES ($1, ARRAY['alice','bob'], 'external_untrusted')`, [rowed]);
      const rows = (await engine.listGuestSourceRows()).filter((r) => r.id.startsWith('smoke-p6-g6-src-gr-'));
      expect(rows.map((r) => r.id)).toEqual([marked, rowed]);
      expect(rows[0]).toMatchObject({ id: marked, local_path: null, writers: null, ceiling: null });
      expect(rows[1]).toMatchObject({ id: rowed, writers: ['alice', 'bob'], ceiling: 'external_untrusted' });
    } finally {
      await engine.executeRaw('DELETE FROM sources WHERE id IN ($1, $2, $3)', [marked, rowed, plain]);
    }
  },
// end smoke: listGuestSourceRows
// smoke: listHeldGenerations
  listHeldGenerations: async () => {
    // Groups the held derived generations of the named sources by kind and reason; a live generation and an unknown source are left out.
    const src = 'smoke-p6-g2-held-gens';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const gen = (owner: string, state: string, reason: string | null) => engine.executeRaw(
        `INSERT INTO derived_generations(source_id, kind, owner_key, generation, state, operation_id, item_set_hash, held_reason)
           VALUES ($1, 'atom', $2, 1, $3, 'smoke-p6-g2-op', 'smoke-p6-g2-set', $4)`, [src, owner, state, reason]);
      await gen('held-a', 'held', 'shrunk');
      await gen('held-b', 'held', 'shrunk');
      await gen('held-c', 'held', 'oversize');
      await gen('live-d', 'live', null);
      const rows = await engine.listHeldGenerations([src]);
      expect(rows.map((r) => ({ source_id: r.source_id, kind: r.kind, held_reason: r.held_reason, count: Number(r.count) }))).toEqual([
        { source_id: src, kind: 'atom', held_reason: 'oversize', count: 1 },
        { source_id: src, kind: 'atom', held_reason: 'shrunk', count: 2 },
      ]);
      expect(typeof rows[0]!.oldest).toBe('string');
      expect(await engine.listHeldGenerations(['smoke-p6-g2-no-such-source'])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listHeldGenerations
// smoke: listImageAssetFiles
  listImageAssetFiles: async () => {
    // Lists the image file rows with their source root and page source path, in id order; a non-image file is left out.
    const src = 'smoke-p6-g2-image-files';
    await engine.executeRaw(`INSERT INTO sources(id, name, local_path) VALUES ($1, $1, '/smoke-p6-g2/root')`, [src]);
    try {
      const page = await engine.putPage('smoke/p6-g2/image-owner', { type: 'note', title: 'Owner', compiled_truth: 'owner.' }, { sourceId: src });
      await engine.executeRaw(`UPDATE pages SET source_path = 'smoke/p6-g2/owner.md' WHERE id = $1`, [page.id]);
      await engine.executeRaw(
        `INSERT INTO files(source_id, page_id, filename, storage_path, mime_type, content_hash) VALUES
           ($1, $2, 'a.png', 'smoke-p6-g2/a.png', 'image/png', 'smoke-p6-g2-a'),
           ($1, NULL, 'b.txt', 'smoke-p6-g2/b.txt', 'text/plain', 'smoke-p6-g2-b'),
           ($1, NULL, 'c.jpg', 'smoke-p6-g2/c.jpg', 'image/jpeg', 'smoke-p6-g2-c')`, [src, page.id]);
      const rows = (await engine.listImageAssetFiles()).filter((r) => r.storage_path.startsWith('smoke-p6-g2/'));
      expect(rows.map((r) => r.storage_path)).toEqual(['smoke-p6-g2/a.png', 'smoke-p6-g2/c.jpg']);
      expect(rows[0]).toMatchObject({ source_local_path: '/smoke-p6-g2/root', page_source_path: 'smoke/p6-g2/owner.md' });
      expect(rows[1]).toMatchObject({ source_local_path: '/smoke-p6-g2/root', page_source_path: null });
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listImageAssetFiles
// smoke: listJobPage
  listJobPage: async () => {
    // Jobs page newest first and a cursor of the last row's micros and id continues after it; name and status filters narrow the page.
    const q = 'smoke-p6-g1-page';
    const name = 'smoke-p6-g1-page-job';
    try {
      const mk = async (status: string) => Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO minion_jobs (submission_authority, name, status, queue) VALUES ('{"version":1,"kind":"application"}'::jsonb, $1, $2, $3) RETURNING id`, [name, status, q]))[0].id);
      const ids = [await mk('waiting'), await mk('failed'), await mk('waiting')];
      const first: any[] = await engine.listJobPage({ name, limit: 2 } as any);
      expect(first.map((r) => Number(r.id))).toEqual([ids[2], ids[1]]);
      const last = first[first.length - 1];
      expect(typeof last.created_us).toBe('string');
      const next: any[] = await engine.listJobPage({ name, limit: 2, cursor: { micros: last.created_us, id: last.id } } as any);
      expect(next.map((r) => Number(r.id))).toEqual([ids[0]]);
      expect((await engine.listJobPage({ name, status: 'failed', limit: 5 } as any)).map((r: any) => Number(r.id))).toEqual([ids[1]]);
      expect(await engine.listJobPage({ name: 'smoke-p6-g1-page-none', limit: 5 } as any)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [q]);
    }
  },
// end smoke: listJobPage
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
// smoke: listLiveConceptMemberRevisions
  listLiveConceptMemberRevisions: async () => {
    // Lists the live pages among the slugs with their revision text (a repeated slug once); deleted or absent slugs and empty input list nothing.
    const src = 'smoke-p6-g6-src-llm';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      await engine.putPage('smoke-p6-g6/llm-a', { type: 'note', title: 'A', compiled_truth: 'a.' }, { sourceId: src });
      await engine.putPage('smoke-p6-g6/llm-dead', { type: 'note', title: 'D', compiled_truth: 'd.' }, { sourceId: src });
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE source_id = $1 AND slug = 'smoke-p6-g6/llm-dead'`, [src]);
      const rows = await engine.listLiveConceptMemberRevisions(src, ['smoke-p6-g6/llm-a', 'smoke-p6-g6/llm-a', 'smoke-p6-g6/llm-dead', 'smoke-p6-g6/llm-none']);
      expect(rows).toHaveLength(1);
      expect(rows[0].slug).toBe('smoke-p6-g6/llm-a');
      expect(rows[0].revision).toMatch(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
      expect(await engine.listLiveConceptMemberRevisions('smoke-p6-g6-src-llm-none', ['smoke-p6-g6/llm-a'])).toEqual([]);
      expect(await engine.listLiveConceptMemberRevisions(src, [])).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: listLiveConceptMemberRevisions
// smoke: listLiveGenerationRetirements
  listLiveGenerationRetirements: async () => {
    // Lists live generations that retired items within the restore window, by source and kind; an older generation, a held one and an unknown source are left out.
    const src = 'smoke-p6-g2-gen-retire';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const gen = async (owner: string, state: string, daysOld: number) => {
        const [row] = await engine.executeRaw<{ id: string }>(
          `INSERT INTO derived_generations(source_id, kind, owner_key, generation, state, operation_id, item_set_hash, created_at)
             VALUES ($1, 'atom', $2, 1, $3, 'smoke-p6-g2-op', 'smoke-p6-g2-set', now() - ($4 || ' days')::interval) RETURNING id::text AS id`, [src, owner, state, String(daysOld)]);
        await engine.executeRaw(`INSERT INTO derived_generation_items(generation_id, item_key, identity_hash, action) VALUES ($1::bigint, $2, 'smoke-p6-g2-id', 'retired')`, [row!.id, `smoke/p6-g2/${owner}`]);
      };
      await gen('recent-live', 'live', 3);
      await gen('old-live', 'live', 40);
      await gen('recent-held', 'held', 3);
      const rows = await engine.listLiveGenerationRetirements([src], 7);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ source_id: src, kind: 'atom', keys: 1, items: 1 });
      expect(typeof rows[0]!.oldest).toBe('string');
      expect(await engine.listLiveGenerationRetirements([src], 1)).toEqual([]);
      expect((await engine.listLiveGenerationRetirements([src], 60))[0]).toMatchObject({ keys: 2, items: 2 });
      expect(await engine.listLiveGenerationRetirements(['smoke-p6-g2-no-such-source'], 60)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listLiveGenerationRetirements
// smoke: listLiveOriginPages
  listLiveOriginPages: async () => {
    // Lists the source's live pages recording any of the paths as {id, source_path} in id order; a deleted page, a page of another source, an unlisted path and no paths list nothing.
    const src = 'smoke-p6-g6-src-lop';
    const otherSrc = 'smoke-p6-g6-src-lop-o';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1), ($2, $2)', [src, otherSrc]);
    try {
      const mk = async (source: string, slug: string, path: string) => {
        const page = await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'body.' }, { sourceId: source });
        await engine.executeRaw('UPDATE pages SET source_path = $2 WHERE id = $1', [page.id, path]);
        return page;
      };
      const a = await mk(src, 'smoke-p6-g6/lop-a', 'smoke-p6-g6/a.md');
      const b = await mk(src, 'smoke-p6-g6/lop-b', 'smoke-p6-g6/b.md');
      const gone = await mk(src, 'smoke-p6-g6/lop-gone', 'smoke-p6-g6/gone.md');
      await mk(src, 'smoke-p6-g6/lop-other', 'smoke-p6-g6/other.md');
      await mk(otherSrc, 'smoke-p6-g6/lop-a', 'smoke-p6-g6/a.md');
      await engine.executeRaw('UPDATE pages SET deleted_at = now() WHERE id = $1', [gone.id]);
      const rows = await engine.listLiveOriginPages(src, ['smoke-p6-g6/b.md', 'smoke-p6-g6/a.md', 'smoke-p6-g6/gone.md', 'smoke-p6-g6/none.md']);
      expect(rows).toEqual([{ id: a.id, source_path: 'smoke-p6-g6/a.md' }, { id: b.id, source_path: 'smoke-p6-g6/b.md' }]);
      expect(await engine.listLiveOriginPages(src, [])).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM pages WHERE source_id IN ($1, $2)', [src, otherSrc]);
      await engine.executeRaw('DELETE FROM sources WHERE id IN ($1, $2)', [src, otherSrc]);
    }
  },
// end smoke: listLiveOriginPages
// smoke: listLivePageTitles
  listLivePageTitles: async () => {
    // Returns the slug and title of each named live page of the source; unknown slugs and another source's pages are left out.
    const rows = await engine.listLivePageTitles('default', ['wiki/vc/fund-a', 'wiki/biology/cells', 'smoke-p6-g5/missing']);
    expect([...rows].sort((a, b) => a.slug.localeCompare(b.slug))).toEqual([
      { slug: 'wiki/biology/cells', title: 'Cells' },
      { slug: 'wiki/vc/fund-a', title: 'Fund A' },
    ]);
    expect(await engine.listLivePageTitles('smoke-p6-g5-no-such-source', ['wiki/vc/fund-a'])).toEqual([]);
    expect(await engine.listLivePageTitles('default', [])).toEqual([]);
  },
// end smoke: listLivePageTitles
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
// smoke: listManagedSyncFailureKeys
  listManagedSyncFailureKeys: async () => {
    // Returns only the requested keys that have a managed-sync-failure row; another op under the same key does not count; no keys gives [].
    const a = 'smoke-p6-g5-fkeys-a';
    const b = 'smoke-p6-g5-fkeys-b';
    const c = 'smoke-p6-g5-fkeys-c';
    try {
      expect(await engine.listManagedSyncFailureKeys([])).toEqual([]);
      await engine.executeRaw(`INSERT INTO op_checkpoints(op, fingerprint) VALUES ('managed-sync-failure', $1), ('managed-sync-failure', $2), ('managed-sync', $3)`, [a, b, c]);
      const got = await engine.listManagedSyncFailureKeys([a, c, 'smoke-p6-g5-fkeys-none']);
      expect(got).toEqual([a]);
      expect([...(await engine.listManagedSyncFailureKeys([a, b, c]))].sort()).toEqual([a, b]);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE fingerprint LIKE 'smoke-p6-g5-fkeys-%'`);
    }
  },
// end smoke: listManagedSyncFailureKeys
// smoke: listManagedSyncOrphanRows
  listManagedSyncOrphanRows: async () => {
    // Classifies the named source's unfinished cursor and its keyless failure row; an empty source list reads nothing, and a finished cursor is not listed.
    const src = 'smoke-p6-g5-orphan-src';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const inc = (await engine.executeRaw<{ inc: string }>(`SELECT incarnation::text AS inc FROM sources WHERE id = $1`, [src]))[0]!.inc;
      await engine.executeRaw(`INSERT INTO op_checkpoints(op, fingerprint, completed_keys) VALUES ('managed-sync', 'smoke-p6-g5-orphan-cursor', $1::jsonb), ('managed-sync', 'smoke-p6-g5-orphan-done', $2::jsonb), ('managed-sync-failure', 'smoke-p6-g5-orphan-failure', $3::jsonb)`, [
        JSON.stringify([{ sourceId: src, incarnation: inc, runId: 'smoke-p6-g5-run' }]),
        JSON.stringify([{ sourceId: src, incarnation: inc, done: 'true' }]),
        JSON.stringify([{ source_id: src, source_incarnation: inc, run_id: 'smoke-p6-g5-run', request_id: 'smoke-p6-g5-req' }]),
      ]);
      const rows = await engine.listManagedSyncOrphanRows([src]);
      expect(rows.cursors.map((r) => r.cursor_key)).toEqual(['smoke-p6-g5-orphan-cursor']);
      expect(rows.cursors[0]).toMatchObject({ source_id: src, source_incarnation: inc, run_id: 'smoke-p6-g5-run', has_sync_options: false, pending_request_id: null, superseded: false, checkpoint_moved: false, slug_mode_refused: false });
      expect(rows.failures.map((r) => r.cursor_key)).toEqual(['smoke-p6-g5-orphan-failure']);
      expect(rows.failures[0]).toMatchObject({ source_id: src, source_incarnation: inc, run_id: 'smoke-p6-g5-run', request_id: 'smoke-p6-g5-req' });
      expect(rows.passes).toEqual([]);
      expect(rows.retiredCursors).toEqual([]);
      expect(rows.retiredFailures).toEqual([]);
      const none = await engine.listManagedSyncOrphanRows([]);
      expect(none).toEqual({ cursors: [], failures: [], passes: [], retiredCursors: [], retiredFailures: [] });
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE fingerprint LIKE 'smoke-p6-g5-orphan-%'`);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listManagedSyncOrphanRows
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
// smoke: listOpenPassCheckpointBlockers
  listOpenPassCheckpointBlockers: async () => {
    // An open pass checkpoint blocks its worktree when a queued checkpoint request of that pass exists; the scope narrows by source.
    const src = 'smoke-p6-g1-passblock';
    const op = 'smoke-p6-g1-pass-op';
    let wt = '';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const inc = (await engine.executeRaw<{ incarnation: string }>(`SELECT incarnation::text AS incarnation FROM sources WHERE id = $1`, [src]))[0].incarnation;
      wt = (await engine.executeRaw<{ id: string }>(`INSERT INTO persistence_worktrees DEFAULT VALUES RETURNING id`))[0].id;
      await engine.executeRaw(`INSERT INTO persistence_source_bindings(source_id, source_incarnation, worktree_id, relative_path) VALUES ($1, $2, $3, 'rel/p')`, [src, inc, wt]);
      expect(await engine.listOpenPassCheckpointBlockers(op, [src])).toEqual([]);
      await engine.executeRaw(`INSERT INTO op_checkpoints(op, fingerprint, completed_keys) VALUES ($1, $2, $3::jsonb)`,
        [op, `${src}:${inc}`, JSON.stringify([{ telemetry: { outcome: 'open', pass_id: 'pass-1' } }])]);
      expect(await engine.listOpenPassCheckpointBlockers(op, [src])).toEqual([]);
      const requestId = (await engine.executeRaw<{ request_id: string }>(
        `INSERT INTO persistence_requests(principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, worktree_id, digest, authority, intent_bytes, terminal_reservation, state, intent)
         VALUES ('application', 'smoke-p6-g1', gen_random_uuid(), 'put_page', $1, $2, 'smoke-p6-g1/cp', $3, 'smoke-p6-g1-digest', '{}'::jsonb, 10, 100, 'queued', '{"kind":"managed_sync_checkpoint","passId":"pass-1"}'::jsonb)
         RETURNING request_id::text AS request_id`, [src, inc, wt]))[0].request_id;
      expect(await engine.listOpenPassCheckpointBlockers(op, [src])).toEqual([{ source_id: src, worktree_id: wt, checkpoint: requestId }]);
      expect(await engine.listOpenPassCheckpointBlockers(op, null)).toContainEqual({ source_id: src, worktree_id: wt, checkpoint: requestId });
      expect(await engine.listOpenPassCheckpointBlockers(op, ['smoke-p6-g1-no-such-source'])).toEqual([]);
      expect(await engine.listOpenPassCheckpointBlockers('smoke-p6-g1-other-op', [src])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = $1`, [op]);
      if (wt) {
        await engine.executeRaw(`DELETE FROM persistence_requests WHERE worktree_id = $1`, [wt]);
        await engine.executeRaw(`DELETE FROM persistence_source_bindings WHERE worktree_id = $1`, [wt]);
        await engine.executeRaw(`DELETE FROM persistence_worktrees WHERE id = $1`, [wt]);
      }
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listOpenPassCheckpointBlockers
// smoke: listOriginClaimants
  listOriginClaimants: async () => {
    // Lists the verdict inputs of the source's live pages among the ids in id order (revision, inline body digest, frontmatter id, tier, no-caller policy, guard, withdrawal key); a deleted page and another source's id are left out.
    const src = 'smoke-p6-g6-src-ocl';
    const otherSrc = 'smoke-p6-g6-src-ocl-o';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1), ($2, $2)', [src, otherSrc]);
    try {
      const mk = (source: string, slug: string, frontmatter: Record<string, unknown>) =>
        engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'claimant body.', timeline: '- 2024-01-01 claim', frontmatter }, { sourceId: source });
      const plain = await mk(src, 'smoke-p6-g6/ocl-plain', { id: 'fm-ocl-1' });
      const hidden = await mk(src, 'smoke-p6-g6/ocl-hidden', { visibility: 'private' });
      const withheld = await mk(src, 'smoke-p6-g6/ocl-withheld', {});
      const dead = await mk(src, 'smoke-p6-g6/ocl-dead', {});
      const foreign = await mk(otherSrc, 'smoke-p6-g6/ocl-foreign', {});
      await engine.executeRaw('UPDATE pages SET deleted_at = now() WHERE id = $1', [dead.id]);
      await engine.executeRaw(`INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash) VALUES ($1, 'private', 'smoke-p6-g6/ocl-withheld', 'smoke-p6-g6-hash')`, [src]);
      const ids = [foreign.id, dead.id, withheld.id, hidden.id, plain.id];
      const rows = await engine.listOriginClaimants(src, ids);
      expect(rows.map((r) => r.id)).toEqual([plain.id, hidden.id, withheld.id].sort((a, b) => a - b));
      const truth = await engine.executeRaw<{ id: string; revision: string; digest: string; trust_tier: string | null }>(
        `SELECT id, knowledge_revision::text AS revision, md5(compiled_truth) || md5(COALESCE(timeline, '')) AS digest, trust_tier::text AS trust_tier FROM pages WHERE id = ANY($1::int[])`, [[plain.id, hidden.id, withheld.id]]);
      for (const row of rows) {
        const want = truth.find((t) => Number(t.id) === row.id)!;
        expect(row).toMatchObject({ revision: want.revision, body_hash: want.digest, trust_tier: want.trust_tier });
      }
      const by = new Map(rows.map((r) => [r.id, r]));
      expect(by.get(plain.id)).toMatchObject({ slug: 'smoke-p6-g6/ocl-plain', fm_id: 'fm-ocl-1', private: true, guarded: false, restricted: false });
      expect(by.get(hidden.id)).toMatchObject({ fm_id: null, private: false, guarded: true, restricted: false });
      expect(by.get(withheld.id)).toMatchObject({ private: true, guarded: false, restricted: true });
      expect(await engine.listOriginClaimants(src, [])).toEqual([]);
      expect(await engine.listOriginClaimants(src, [foreign.id, dead.id])).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM fact_withdrawals WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM pages WHERE source_id IN ($1, $2)', [src, otherSrc]);
      await engine.executeRaw('DELETE FROM sources WHERE id IN ($1, $2)', [src, otherSrc]);
    }
  },
// end smoke: listOriginClaimants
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
// smoke: listOrphanBindings
  listOrphanBindings: async () => {
    // A binding whose source is gone reads 'source_removed' and one on a replaced incarnation reads 'incarnation_replaced' with its pending request count; a healthy binding is not listed.
    const wt = 'a3a30001-0000-4000-8000-000000000001';
    const [gone, replaced, ok] = ['smoke-p6-g3-orph-a-gone', 'smoke-p6-g3-orph-b-replaced', 'smoke-p6-g3-orph-c-ok'];
    const staleInc = 'a3a30001-0000-4000-8000-0000000000aa';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [replaced, ok]);
    await engine.executeRaw(`INSERT INTO persistence_worktrees(id, state) VALUES ($1::uuid, 'active')`, [wt]);
    try {
      await engine.executeRaw(
        `INSERT INTO persistence_source_bindings(source_id, source_incarnation, worktree_id, relative_path)
           VALUES ($1, gen_random_uuid(), $4::uuid, 'g'), ($2, $5::uuid, $4::uuid, 'r'),
                  ($3, (SELECT incarnation FROM sources WHERE id = $3), $4::uuid, 'o')`, [gone, replaced, ok, wt, staleInc]);
      await engine.executeRaw(
        `INSERT INTO persistence_requests(principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation, state)
           VALUES ('local_cli', 'smoke', gen_random_uuid(), 'put_page', $1, $2::uuid, 'smoke-p6-g3/orph', 'd', '{}'::jsonb, 0, 0, 'running')`, [replaced, staleInc]);
      const mine = (await engine.listOrphanBindings()).filter((b) => b.source_id.startsWith('smoke-p6-g3-orph-'));
      expect(mine.map((b) => [b.source_id, b.reason, b.pending_requests, b.worktree_id])).toEqual([
        [gone, 'source_removed', 0, wt], [replaced, 'incarnation_replaced', 1, wt]]);
      expect(mine[1]!.source_incarnation).toBe(staleInc);
      const limited = await engine.listOrphanBindings({ limit: 1 });
      expect(limited).toHaveLength(1);
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_requests WHERE source_id = $1`, [replaced]);
      await engine.executeRaw(`DELETE FROM persistence_source_bindings WHERE source_id IN ($1, $2, $3)`, [gone, replaced, ok]);
      await engine.executeRaw(`DELETE FROM persistence_worktrees WHERE id = $1::uuid`, [wt]);
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [replaced, ok]);
    }
  },
// end smoke: listOrphanBindings
// smoke: listOrphanGenerationCandidates
  listOrphanGenerationCandidates: async () => {
    // Lists pages a pending activation's create member wrote that no live generation owns, narrowed by kind; an activation that happened and an unknown source list nothing.
    const src = 'smoke-p6-g2-orphans';
    const activation = '00000000-0000-4000-8000-00000000b2a1';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      await engine.putPage('smoke/p6-g2/orphan-page', { type: 'note', title: 'Orphan', compiled_truth: 'orphan.' }, { sourceId: src });
      await engine.executeRaw(
        `INSERT INTO derived_generation_activations(id, source_id, kind, owner_key, expected_generation, item_set_hash, state, members)
           VALUES ($1, $2, 'atom', 'smoke-p6-g2-owner', 0, 'smoke-p6-g2-set', 'pending',
                   '[{"action":"create","slug":"smoke/p6-g2/orphan-page"},{"action":"create","slug":"smoke/p6-g2/never-written"}]'::jsonb)`, [activation, src]);
      const rows = await engine.listOrphanGenerationCandidates([src], null);
      expect(rows.map((r) => ({ source_id: r.source_id, kind: r.kind, owner_key: r.owner_key, activation_id: r.activation_id, slug: r.slug })))
        .toEqual([{ source_id: src, kind: 'atom', owner_key: 'smoke-p6-g2-owner', activation_id: activation, slug: 'smoke/p6-g2/orphan-page' }]);
      expect(await engine.listOrphanGenerationCandidates([src], 'atom')).toHaveLength(1);
      expect(await engine.listOrphanGenerationCandidates([src], 'smoke-p6-g2-other-kind')).toEqual([]);
      expect(await engine.listOrphanGenerationCandidates(['smoke-p6-g2-no-such-source'], null)).toEqual([]);
      await engine.executeRaw(`UPDATE derived_generation_activations SET state = 'activated' WHERE id = $1`, [activation]);
      expect(await engine.listOrphanGenerationCandidates([src], null)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listOrphanGenerationCandidates
// smoke: listOversizedStaleFacts
  listOversizedStaleFacts: async () => {
    // Returns the source's stale, embeddable facts longer than maxTokens in id order (id as text); short facts and expired facts are left out.
    const src = 'smoke-p6-g5-oversized';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const opts = { sourceId: src, model: 'smoke-model', dims: 8, maxTokens: 20 };
      expect(await engine.listOversizedStaleFacts(opts)).toEqual([]);
      const long = await engine.insertFact({ fact: 'smoke-p6-g5 this fact is long enough to pass the byte limit', source: 'smoke-p6-g5' }, { source_id: src });
      await engine.insertFact({ fact: 'smoke-p6-g5 short', source: 'smoke-p6-g5' }, { source_id: src });
      const gone = await engine.insertFact({ fact: 'smoke-p6-g5 this expired fact is also long enough to pass the limit', source: 'smoke-p6-g5' }, { source_id: src });
      await engine.executeRaw(`UPDATE facts SET expired_at = '2020-01-01T00:00:00Z' WHERE id = $1`, [gone.id]);
      const rows = await engine.listOversizedStaleFacts(opts);
      expect(rows).toEqual([{ id: String(long.id), source_id: src, slug: null, fact: 'smoke-p6-g5 this fact is long enough to pass the byte limit' }]);
      expect(await engine.listOversizedStaleFacts({ ...opts, maxTokens: 1000 })).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listOversizedStaleFacts
// smoke: listOverwriteLivePages
  listOverwriteLivePages: async () => {
    // Reads each named page's revision, writing request, content columns and its tags in tag order ([] with none), deleted pages included, and names nothing for ids that match no page.
    const src = 'smoke-p6-g6-src-olp';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const tagged = await engine.putPage('smoke-p6-g6/olp-tagged', { type: 'note', title: 'Tagged', compiled_truth: 'tagged body.', timeline: 'tagged timeline.', frontmatter: { k: 'v' } }, { sourceId: src });
      const bare = await engine.putPage('smoke-p6-g6/olp-bare', { type: 'person', title: 'Bare', compiled_truth: 'bare body.' }, { sourceId: src });
      await engine.executeRaw(`INSERT INTO tags (page_id, tag) VALUES ($1, 'smoke-zeta'), ($1, 'smoke-alpha')`, [tagged.id]);
      await engine.executeRaw('UPDATE pages SET deleted_at = now() WHERE id = $1', [bare.id]);
      const rows = await engine.listOverwriteLivePages([bare.id, tagged.id, 2147483000]);
      expect(rows.length).toBe(2);
      const t = rows.find((r) => Number(r.page_id) === tagged.id)!;
      const b = rows.find((r) => Number(r.page_id) === bare.id)!;
      expect(t.tags).toEqual(['smoke-alpha', 'smoke-zeta']);
      expect([t.title, t.type, t.compiled_truth, t.timeline, t.frontmatter]).toEqual(['Tagged', 'note', 'tagged body.', 'tagged timeline.', expect.objectContaining({ k: 'v' })]);
      expect(typeof t.revision).toBe('string');
      expect(b.tags).toEqual([]);
      expect([b.title, b.type]).toEqual(['Bare', 'person']);
      expect(await engine.listOverwriteLivePages([])).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM tags WHERE page_id IN (SELECT id FROM pages WHERE source_id = $1)', [src]);
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: listOverwriteLivePages
// smoke: listPageAccessKeys
  listPageAccessKeys: async () => {
    // Each named page lists the readers, folder rule and readable_by it carries, and whether it is world-readable; a missing id is absent.
    const src = 'smoke-p6-g1-access';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const mk = async (slug: string, frontmatter: string) => Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO pages(source_id, slug, type, title, compiled_truth, frontmatter) VALUES ($1, $2, 'note', 't', 'x', $3::jsonb) RETURNING id`, [src, slug, frontmatter]))[0].id);
      const restricted = await mk('smoke-p6-g1/access-restricted', '{"readable_by":["alice"]}');
      const open = await mk('smoke-p6-g1/access-open', '{}');
      expect(await engine.listPageAccessKeys([])).toEqual([]);
      const rows = await engine.listPageAccessKeys([restricted, open, 2147483000]);
      const byId = new Map(rows.map((r) => [Number(r.id), r]));
      expect(byId.size).toBe(2);
      expect(byId.get(restricted)).toMatchObject({ readers: ['member:alice'], folder: null, readable_by: ['alice'], world: true });
      expect(byId.get(open)).toMatchObject({ readers: null, folder: null, readable_by: null, world: true });
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listPageAccessKeys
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
// smoke: listPageTypePairs
  listPageTypePairs: async () => {
    // Each (source, type) pair of the brain's pages is listed: the seeded note pages and a new source's new type.
    const src = 'smoke-p6-g1-typepairs';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const pairs = async () => (await engine.listPageTypePairs()).map((r) => `${r.source_id}/${r.type}`);
      expect(await pairs()).toContain('default/note');
      expect(await pairs()).not.toContain(`${src}/smoke-p6-g1-type`);
      await engine.executeRaw(`INSERT INTO pages(source_id, slug, type, title, compiled_truth) VALUES ($1, 'smoke-p6-g1/typepairs', 'smoke-p6-g1-type', 't', 'x')`, [src]);
      const after = await pairs();
      expect(after).toContain(`${src}/smoke-p6-g1-type`);
      expect(after).toContain('default/note');
      expect(new Set(after).size).toBe(after.length);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listPageTypePairs
// smoke: listPendingRoster
  listPendingRoster: async () => {
    // Lists live sources that have a path or a worktree binding (with the root this host reads), by id; sourceIds confines it and an archived source is left out.
    const [pathy, bound, dead, bare] = ['smoke-p6-g6-src-pr-a', 'smoke-p6-g6-src-pr-b', 'smoke-p6-g6-src-pr-c', 'smoke-p6-g6-src-pr-d'];
    const hostId = '00000000-0000-4000-8000-0000000006b1';
    const worktreeId = '00000000-0000-4000-8000-0000000006b2';
    try {
      await engine.executeRaw(`INSERT INTO sources (id, name, local_path) VALUES ($1, $1, '/smoke-p6-g6/pr-a'), ($2, $2, NULL), ($3, $3, '/smoke-p6-g6/pr-c'), ($4, $4, NULL)`, [pathy, bound, dead, bare]);
      await engine.executeRaw('UPDATE sources SET archived = true WHERE id = $1', [dead]);
      await engine.executeRaw('INSERT INTO persistence_worktrees (id) VALUES ($1)', [worktreeId]);
      await engine.executeRaw(`INSERT INTO persistence_host_bindings (worktree_id, host_id, local_path, coordination_path) VALUES ($1, $2, '/smoke-p6-g6/pr-b-host', '/smoke-p6-g6/coord')`, [worktreeId, hostId]);
      await engine.executeRaw(`INSERT INTO persistence_source_bindings (source_id, source_incarnation, worktree_id) SELECT id, incarnation, $2 FROM sources WHERE id = $1`, [bound, worktreeId]);
      const ids = [pathy, bound, dead, bare];
      const rows = await engine.listPendingRoster(ids, hostId);
      expect(rows.map((r) => [r.id, r.managed, r.root])).toEqual([[pathy, false, '/smoke-p6-g6/pr-a'], [bound, true, '/smoke-p6-g6/pr-b-host']]);
      // Another host reads the bound source at no root.
      const other = await engine.listPendingRoster([bound], null);
      expect(other.map((r) => [r.id, r.managed, r.root])).toEqual([[bound, true, null]]);
      // null reads every live source: the unconfined list holds both of mine.
      const all = (await engine.listPendingRoster(null, hostId)).map((r) => r.id);
      expect(all).toContain(pathy);
      expect(all).toContain(bound);
      expect(all).not.toContain(dead);
      expect(await engine.listPendingRoster([], hostId)).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM persistence_source_bindings WHERE worktree_id = $1', [worktreeId]);
      await engine.executeRaw('DELETE FROM persistence_host_bindings WHERE worktree_id = $1', [worktreeId]);
      await engine.executeRaw('DELETE FROM persistence_worktrees WHERE id = $1', [worktreeId]);
      await engine.executeRaw('DELETE FROM sources WHERE id IN ($1, $2, $3, $4)', [pathy, bound, dead, bare]);
    }
  },
// end smoke: listPendingRoster
// smoke: listPersistentWriterContention
  listPersistentWriterContention: async () => {
    // Lists per source the deferred facts writes (summary prefix = reason) that persist, i.e. more than 10 or the oldest over an hour old, unless a later completed facts-absorb job covers the page.
    const reason = 'smoke-p6-g3-reason';
    const [old, fresh, covered, many] = ['smoke-p6-g3-wc-a-old', 'smoke-p6-g3-wc-b-fresh', 'smoke-p6-g3-wc-c-covered', 'smoke-p6-g3-wc-d-many'];
    const log = (src: string, ref: string, age: string) => engine.executeRaw(
      `INSERT INTO ingest_log(source_id, source_type, source_ref, summary, created_at) VALUES ($1, 'facts:absorb', $2, $3, now() - $4::interval)`,
      [src, ref, `${reason}:deferred`, age]);
    try {
      await log(old, 'smoke-p6-g3/wc-old', '2 hours');
      await log(fresh, 'smoke-p6-g3/wc-fresh', '1 minute');
      await log(covered, 'smoke-p6-g3/wc-covered', '2 hours');
      for (let i = 0; i < 11; i++) await log(many, `smoke-p6-g3/wc-many-${i}`, '1 minute');
      await engine.executeRaw(
        `INSERT INTO minion_jobs(name, status, data, finished_at, submission_authority) VALUES ('facts-absorb', 'completed', $1::jsonb, now(), '{}'::jsonb)`,
        [JSON.stringify({ slug: 'smoke-p6-g3/wc-covered', sourceId: covered })]);
      const rows = await engine.listPersistentWriterContention(reason);
      expect(rows.map((r) => [r.source_id, r.n])).toEqual([[old, 1], [many, 11]]);
      const ageMs = Date.now() - new Date(rows[0]!.oldest).getTime();
      expect(ageMs).toBeGreaterThan(3_600_000);
      expect(ageMs).toBeLessThan(3 * 3_600_000);
      expect(await engine.listPersistentWriterContention('smoke-p6-g3-other-reason')).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE name = 'facts-absorb' AND data->>'slug' = 'smoke-p6-g3/wc-covered'`);
      await engine.executeRaw(`DELETE FROM ingest_log WHERE source_id LIKE 'smoke-p6-g3-wc-%'`);
    }
  },
// end smoke: listPersistentWriterContention
// smoke: listReaderCandidatePages
  listReaderCandidatePages: async () => {
    // Lists live pages of non-archived sources whose frontmatter spells readable_by another way (case, dashes, spaces), sorted by source then slug; the canonical key, a deleted page and an archived source are left out.
    const live = 'smoke-p6-g5-cand-live';
    const archived = 'smoke-p6-g5-cand-archived';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [live, archived]);
    try {
      const page = (slug: string, sourceId: string, frontmatter: Record<string, unknown>) => engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'smoke body', frontmatter }, { sourceId });
      await page('smoke-p6-g5/b-dashed', live, { 'Readable-By': ['x'] });
      await page('smoke-p6-g5/a-spaced', live, { 'readable by': ['y'], other: 1 });
      await page('smoke-p6-g5/c-canonical', live, { readable_by: ['z'] });
      await page('smoke-p6-g5/d-unrelated', live, { title_only: true });
      const gone = await page('smoke-p6-g5/e-deleted', live, { readableby: ['q'] });
      await page('smoke-p6-g5/f-archived', archived, { READABLEBY: ['w'] });
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE id = $1`, [gone.id]);
      await engine.executeRaw(`UPDATE sources SET archived = true WHERE id = $1`, [archived]);
      const rows = await engine.listReaderCandidatePages([live, archived]);
      expect(rows.map((r) => [r.source_id, r.slug])).toEqual([[live, 'smoke-p6-g5/a-spaced'], [live, 'smoke-p6-g5/b-dashed']]);
      expect(rows[1]!.frontmatter).toMatchObject({ 'Readable-By': ['x'] });
      expect(await engine.listReaderCandidatePages([archived])).toEqual([]);
      expect(await engine.listReaderCandidatePages([])).toEqual([]);
      expect((await engine.listReaderCandidatePages(null)).filter((r) => r.source_id.startsWith('smoke-p6-g5-')).map((r) => r.slug)).toEqual(['smoke-p6-g5/a-spaced', 'smoke-p6-g5/b-dashed']);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = ANY($1::text[])`, [[live, archived]]);
    }
  },
// end smoke: listReaderCandidatePages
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
// smoke: listRecentFailedJobErrors
  listRecentFailedJobErrors: async () => {
    // Failed and dead jobs updated inside the window are listed with their last error; completed jobs and older failures are not.
    const q = 'smoke-p6-g1-failerr';
    try {
      const mk = async (status: string, text: string, age: string) => Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO minion_jobs (submission_authority, name, status, queue, error_text, updated_at)
         VALUES ('{"version":1,"kind":"application"}'::jsonb, 'smoke-p6-g1-failerr-job', $1, $2, $3, now() - $4::interval) RETURNING id`, [status, q, text, age]))[0].id);
      const failed = await mk('failed', 'smoke-p6-g1 failed error', '0 seconds');
      const dead = await mk('dead', 'smoke-p6-g1 dead error', '0 seconds');
      await mk('completed', 'smoke-p6-g1 completed error', '0 seconds');
      await mk('failed', 'smoke-p6-g1 old error', '2 days');
      const mine = (await engine.listRecentFailedJobErrors(600)).filter((r) => String(r.last_error ?? '').startsWith('smoke-p6-g1'));
      expect(mine.map((r) => [Number(r.id), r.last_error]).sort()).toEqual([[failed, 'smoke-p6-g1 failed error'], [dead, 'smoke-p6-g1 dead error']].sort());
      const wider = (await engine.listRecentFailedJobErrors(3 * 86400)).filter((r) => String(r.last_error ?? '').startsWith('smoke-p6-g1'));
      expect(wider).toHaveLength(3);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [q]);
    }
  },
// end smoke: listRecentFailedJobErrors
// smoke: listRecentPageBodies
  listRecentPageBodies: async () => {
    // A source scope lists only that source's live page bodies (compiled truth and timeline); soft-deleted pages are left out.
    const src = 'smoke-p6-g1-bodies';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      expect(await engine.listRecentPageBodies([src])).toEqual([]);
      await engine.executeRaw(`INSERT INTO pages(source_id, slug, type, title, compiled_truth, timeline) VALUES ($1, 'smoke-p6-g1/body-a', 'note', 't', 'smoke-p6-g1 truth a', 'smoke-p6-g1 timeline a')`, [src]);
      await engine.executeRaw(`INSERT INTO pages(source_id, slug, type, title, compiled_truth, timeline) VALUES ($1, 'smoke-p6-g1/body-b', 'note', 't', 'smoke-p6-g1 truth b', '')`, [src]);
      await engine.executeRaw(`INSERT INTO pages(source_id, slug, type, title, compiled_truth, timeline, deleted_at) VALUES ($1, 'smoke-p6-g1/body-c', 'note', 't', 'smoke-p6-g1 truth c', '', now())`, [src]);
      const scoped = await engine.listRecentPageBodies([src]);
      expect(scoped.map((r) => [r.compiled_truth, r.timeline]).sort()).toEqual([['smoke-p6-g1 truth a', 'smoke-p6-g1 timeline a'], ['smoke-p6-g1 truth b', '']]);
      const all = await engine.listRecentPageBodies(null);
      expect(all.map((r) => r.compiled_truth)).toContain('smoke-p6-g1 truth a');
      expect(all.map((r) => r.compiled_truth)).not.toContain('smoke-p6-g1 truth c');
      expect(all.length).toBeGreaterThan(scoped.length);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listRecentPageBodies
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
// smoke: listRecordedHaltReasons7d
  listRecordedHaltReasons7d: async () => {
    // Sums the recorded halt reasons of the last 7 UTC days per kind and reason; a reason older than the window is left out.
    try {
      await engine.executeRaw(
        `INSERT INTO extract_rollup_7d(kind, source_id, day, halt_reasons) VALUES
           ('smoke-p6-g2-kind', 'smoke-p6-g2-a', (now() AT TIME ZONE 'UTC')::date - 1, '{"budget":2,"valve":1}'::jsonb),
           ('smoke-p6-g2-kind', 'smoke-p6-g2-b', (now() AT TIME ZONE 'UTC')::date - 3, '{"budget":3}'::jsonb),
           ('smoke-p6-g2-kind', 'smoke-p6-g2-c', (now() AT TIME ZONE 'UTC')::date - 30, '{"stale":5}'::jsonb)`);
      const rows = (await engine.listRecordedHaltReasons7d()).filter((r) => r.kind.startsWith('smoke-p6-g2'));
      expect(rows.map((r) => ({ kind: r.kind, reason: r.reason, n: Number(r.n) })).sort((a, b) => a.reason.localeCompare(b.reason)))
        .toEqual([{ kind: 'smoke-p6-g2-kind', reason: 'budget', n: 5 }, { kind: 'smoke-p6-g2-kind', reason: 'valve', n: 1 }]);
    } finally {
      await engine.executeRaw(`DELETE FROM extract_rollup_7d WHERE kind LIKE 'smoke-p6-g2%'`);
    }
  },
// end smoke: listRecordedHaltReasons7d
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
// smoke: listRestorableAtomRetirements
  listRestorableAtomRetirements: async () => {
    // Lists a source's restorable re-extraction retirements with their origin count, dates and the end of the purge hold; an unknown source and an atom retired by another writer are not listed.
    const src = 'smoke-p6-g2-retirements';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const mk = async (slug: string, retiredBy: string) => {
        const page = await engine.putPage(slug, { type: 'atom', title: slug, compiled_truth: 'retired atom.' }, { sourceId: src });
        await engine.executeRaw(`UPDATE pages SET deleted_at = '2021-01-01T00:00:00Z', frontmatter = $2::text::jsonb WHERE id = $1`, [page.id, JSON.stringify({
          retired_by: retiredBy, source_path: `smoke/p6-g2/${slug.split('/').pop()}.md`, source_hash: 'smoke-p6-g2-hash', retired_at: '2021-01-01T00:00:00Z',
        })]);
      };
      await mk('smoke/p6-g2/retired-atom', 'managed-reextract');
      await mk('smoke/p6-g2/other-writer', 'extract-atoms');
      expect(await engine.listRestorableAtomRetirements([src])).toEqual([
        { source_id: src, count: 1, origins: 1, oldest: '2021-01-01T00:00:00Z', newest: '2021-01-01T00:00:00Z', hold_until: '2021-01-31T00:00:00Z' },
      ]);
      expect(await engine.listRestorableAtomRetirements(['smoke-p6-g2-no-such-source'])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listRestorableAtomRetirements
// smoke: listRetryTrackedEffects
  listRetryTrackedEffects: async () => {
    // Lists the effects of one request a parked-effect retry tracks, in byte order of kind: git or mirror effects that carry parked data, and (unless parked-only) failed non-embedding effects, source_changed embeddings and the failed git codes given; untracked effects stay out.
    const src = 'smoke-p6-g3-retry';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const request = async () => (await engine.executeRaw<{ id: string }>(
        `INSERT INTO persistence_requests(principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation)
           SELECT 'local_cli', 'smoke', gen_random_uuid(), 'put_page', id, incarnation, 'smoke-p6-g3/retry', 'd', '{}'::jsonb, 0, 0 FROM sources WHERE id = $1 RETURNING id::text AS id`, [src]))[0]!.id;
      const effect = (req: string, kind: string, state: string, errorCode: string | null, data: unknown) => engine.executeRaw(
        `INSERT INTO persistence_effects(request_id, kind, state, error_code, data, source_id) VALUES ($1::uuid, $2, $3, $4, $5::jsonb, $6)`,
        [req, kind, state, errorCode, JSON.stringify(data), src]);
      const kinds = async (req: string, parkedOnly: boolean, codes: string[]) => (await engine.listRetryTrackedEffects<{ kind: string }>(req, parkedOnly, codes)).map((r) => r.kind);
      const mixed = await request();
      await effect(mixed, 'git', 'failed', 'push_failed', { parked: [] });
      await effect(mixed, 'withdrawal-mirror', 'queued', null, { retried: true });
      await effect(mixed, 'zeta', 'failed', 'boom', {});
      await effect(mixed, 'embedding', 'failed', 'other_code', {});
      await effect(mixed, 'alpha', 'queued', null, {});
      await effect(mixed, 'beta', 'committed', null, { parked: [] });
      expect(await kinds(mixed, false, [])).toEqual(['git', 'withdrawal-mirror', 'zeta']);
      expect(await kinds(mixed, true, [])).toEqual(['git', 'withdrawal-mirror']);
      const gitFailed = await request();
      await effect(gitFailed, 'git', 'failed', 'push_rejected', {});
      expect(await kinds(gitFailed, true, [])).toEqual([]);
      expect(await kinds(gitFailed, true, ['push_rejected'])).toEqual(['git']);
      expect(await kinds(gitFailed, true, ['other'])).toEqual([]);
      const embed = await request();
      await effect(embed, 'embedding', 'failed', 'source_changed', {});
      expect(await kinds(embed, false, [])).toEqual(['embedding']);
      expect(await kinds(embed, true, [])).toEqual([]);
      const parkedEmbed = await request();
      await effect(parkedEmbed, 'embedding', 'queued', null, { parked: [] });
      expect(await kinds(parkedEmbed, false, [])).toEqual(['embedding']);
      expect(await kinds('00000000-0000-4000-8000-000000000000', false, [])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_effects WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM persistence_requests WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listRetryTrackedEffects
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
// smoke: listSingleFactMetadata
  listSingleFactMetadata: async () => {
    // Returns the fence position, trust tier and claim slot of the named facts of this source only; an empty id list and ids of another source return [].
    const src = 'smoke-p6-g3-fact-meta';
    const other = 'smoke-p6-g3-fact-meta-other';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
    try {
      const mine = await engine.insertFact({ fact: 'smoke-p6-g3 meta mine', source: 'smoke-p6-g3', claim_metric: 'smoke_metric', claim_unit: 'usd', claim_period: 'q1' }, { source_id: src });
      const theirs = await engine.insertFact({ fact: 'smoke-p6-g3 meta theirs', source: 'smoke-p6-g3' }, { source_id: other });
      expect(await engine.listSingleFactMetadata({ sourceId: src, ids: [], remoteFloor: false })).toEqual([]);
      expect(await engine.listSingleFactMetadata({ sourceId: src, ids: [theirs.id], remoteFloor: false })).toEqual([]);
      const rows = await engine.listSingleFactMetadata({ sourceId: src, ids: [mine.id, theirs.id], remoteFloor: false });
      expect(rows).toHaveLength(1);
      expect(Number(rows[0]!.id)).toBe(mine.id);
      expect(rows[0]!.source_markdown_slug).toBeNull();
      expect(rows[0]!.row_num).toBeNull();
      expect([rows[0]!.claim_metric, rows[0]!.claim_unit, rows[0]!.claim_period]).toEqual(['smoke_metric', 'usd', 'q1']);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [src, other]);
    }
  },
// end smoke: listSingleFactMetadata
// smoke: listSourceManagedSyncFailures
  listSourceManagedSyncFailures: async () => {
    // Returns the source's failure rows by key with the record and whether an unfinished cursor shares the key; another source's rows are not returned.
    const src = 'smoke-p6-g5-src-failures';
    try {
      expect(await engine.listSourceManagedSyncFailures(src)).toEqual([]);
      await engine.executeRaw(`INSERT INTO op_checkpoints(op, fingerprint, completed_keys) VALUES
        ('managed-sync-failure', 'smoke-p6-g5-sf-b', $1::jsonb), ('managed-sync-failure', 'smoke-p6-g5-sf-a', $1::jsonb),
        ('managed-sync-failure', 'smoke-p6-g5-sf-other', $2::jsonb), ('managed-sync', 'smoke-p6-g5-sf-a', $3::jsonb)`, [
        JSON.stringify([{ source_id: src, note: 'x' }]),
        JSON.stringify([{ source_id: 'smoke-p6-g5-other-src' }]),
        JSON.stringify([{ sourceId: src }]),
      ]);
      const rows = await engine.listSourceManagedSyncFailures<{ source_id: string; note: string }>(src);
      expect(rows.map((r) => r.key)).toEqual(['smoke-p6-g5-sf-a', 'smoke-p6-g5-sf-b']);
      expect(rows[0]).toMatchObject({ unfinished: true, failure: { source_id: src, note: 'x' } });
      expect(rows[1]!.unfinished).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE fingerprint LIKE 'smoke-p6-g5-sf-%'`);
    }
  },
// end smoke: listSourceManagedSyncFailures
// smoke: listSourceRequestsByRequestId
  listSourceRequestsByRequestId: async () => {
    // Lists the source's journal requests admitted under one client request id, at most two (two rows mean the id is ambiguous); another source or an unknown id gives [].
    const [src, other] = ['smoke-p6-g3-reqcid', 'smoke-p6-g3-reqcid-other'];
    const clientId = 'a3a30011-0000-4000-8000-000000000011';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
    try {
      const admit = (source: string, principal: string) => engine.executeRaw(
        `INSERT INTO persistence_requests(principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation)
           SELECT 'local_cli', $2, $3::uuid, 'put_page', id, incarnation, 'smoke-p6-g3/reqcid', 'd', '{}'::jsonb, 0, 0 FROM sources WHERE id = $1`, [source, principal, clientId]);
      await admit(src, 'smoke-1');
      expect((await engine.listSourceRequestsByRequestId(src, clientId)).map((r) => [r.source_id, r.request_id, r.principal_id])).toEqual([[src, clientId, 'smoke-1']]);
      await admit(src, 'smoke-2');
      await admit(src, 'smoke-3');
      await admit(other, 'smoke-4');
      expect(await engine.listSourceRequestsByRequestId(src, clientId)).toHaveLength(2);
      expect((await engine.listSourceRequestsByRequestId(other, clientId)).map((r) => r.principal_id)).toEqual(['smoke-4']);
      expect(await engine.listSourceRequestsByRequestId(src, 'a3a30011-0000-4000-8000-0000000000ff')).toEqual([]);
      expect(await engine.listSourceRequestsByRequestId('smoke-p6-g3-reqcid-missing', clientId)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_requests WHERE source_id IN ($1, $2)`, [src, other]);
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [src, other]);
    }
  },
// end smoke: listSourceRequestsByRequestId
// smoke: listStalledEmbedBackfillSources
  listStalledEmbedBackfillSources: async () => {
    // Lists each distinct source of embed-backfill jobs that failed or died with a stall record, bytewise sorted with a source-less job last; a completed job, a failed one without a stall record and other job names add nothing.
    const ids: number[] = [];
    const job = async (name: string, status: string, sourceId: string | null, progress: object): Promise<void> => {
      const [r] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO minion_jobs(name, status, data, progress, submission_authority)
         VALUES ($1, $2, CASE WHEN $3::text IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('sourceId', $3::text) END, $4::jsonb, '{"version":1,"kind":"application"}'::jsonb) RETURNING id`,
        [name, status, sourceId, JSON.stringify(progress)]);
      ids.push(r!.id);
    };
    const mine = async () => (await engine.listStalledEmbedBackfillSources()).filter((s) => s === null || s.startsWith('smoke-p6-g5-'));
    try {
      expect(await mine()).toEqual([]);
      await job('embed-backfill', 'failed', 'smoke-p6-g5-stall-b', { stall: { at: 1 } });
      await job('embed-backfill', 'dead', 'smoke-p6-g5-stall-a', { stall: { at: 2 } });
      await job('embed-backfill', 'failed', 'smoke-p6-g5-stall-b', { stall: { at: 3 } });
      await job('embed-backfill', 'completed', 'smoke-p6-g5-stall-done', { stall: { at: 4 } });
      await job('embed-backfill', 'failed', 'smoke-p6-g5-stall-clean', { done: 1 });
      await job('other-name', 'failed', 'smoke-p6-g5-stall-other', { stall: { at: 5 } });
      expect(await mine()).toEqual(['smoke-p6-g5-stall-a', 'smoke-p6-g5-stall-b']);
      await job('embed-backfill', 'dead', null, { stall: { at: 6 } });
      expect(await mine()).toEqual(['smoke-p6-g5-stall-a', 'smoke-p6-g5-stall-b', null]);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE id = ANY($1::int[])`, [ids]);
    }
  },
// end smoke: listStalledEmbedBackfillSources
// smoke: listStoredFenceFactRows
  listStoredFenceFactRows: async () => {
    // Returns a page coordinate's facts that hold a row number, oldest id first, each with its row number and claim; facts with no row number and other pages are left out.
    const src = 'smoke-p6-g5-stored-fence';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      expect(await engine.listStoredFenceFactRows(src, 'smoke-p6-g5/page')).toEqual([]);
      await engine.insertFacts([
        { fact: 'smoke-p6-g5 row five', source: 'smoke-p6-g5', row_num: 5, source_markdown_slug: 'smoke-p6-g5/page' },
        { fact: 'smoke-p6-g5 row one', source: 'smoke-p6-g5', row_num: 1, source_markdown_slug: 'smoke-p6-g5/page' },
        { fact: 'smoke-p6-g5 row other', source: 'smoke-p6-g5', row_num: 3, source_markdown_slug: 'smoke-p6-g5/other' },
      ], { source_id: src });
      await engine.insertFact({ fact: 'smoke-p6-g5 no row', source: 'smoke-p6-g5', entity_slug: 'smoke-p6-g5/page' }, { source_id: src });
      expect(await engine.listStoredFenceFactRows(src, 'smoke-p6-g5/page')).toEqual([
        { row_num: 5, fact: 'smoke-p6-g5 row five' }, { row_num: 1, fact: 'smoke-p6-g5 row one' },
      ]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listStoredFenceFactRows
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
// smoke: listTerminalFailureBatch
  listTerminalFailureBatch: async () => {
    // A source's terminally failed persistence requests inside the window are listed with their operation, code and later-state facts; a source with none lists nothing.
    const src = 'smoke-p6-g1-termbatch';
    let wt = '';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const inc = (await engine.executeRaw<{ incarnation: string }>(`SELECT incarnation::text AS incarnation FROM sources WHERE id = $1`, [src]))[0].incarnation;
      wt = (await engine.executeRaw<{ id: string }>(`INSERT INTO persistence_worktrees DEFAULT VALUES RETURNING id`))[0].id;
      expect(await engine.listTerminalFailureBatch({ sourceId: src, windowDays: 7, before: null, limit: 5 })).toEqual([]);
      const requestId = (await engine.executeRaw<{ request_id: string }>(
        `INSERT INTO persistence_requests(principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, worktree_id, digest, authority, intent_bytes, terminal_reservation, state, intent, error_code)
         VALUES ('application', 'smoke-p6-g1', gen_random_uuid(), 'put_page', $1, $2, 'smoke-p6-g1/failed', $3, 'smoke-p6-g1-digest', '{}'::jsonb, 10, 100, 'failed', '{}'::jsonb, 'storage_error')
         RETURNING request_id::text AS request_id`, [src, inc, wt]))[0].request_id;
      const rows = await engine.listTerminalFailureBatch({ sourceId: src, windowDays: 7, before: null, limit: 5 });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ request_id: requestId, source_id: src, slug: 'smoke-p6-g1/failed', operation: 'put_page', state: 'failed', error_code: 'storage_error', later_state: null, same_intent: null });
      expect(await engine.listTerminalFailureBatch({ sourceId: 'smoke-p6-g1-termbatch-none', windowDays: 7, before: null, limit: 5 })).toEqual([]);
    } finally {
      if (wt) {
        await engine.executeRaw(`DELETE FROM persistence_requests WHERE worktree_id = $1`, [wt]);
        await engine.executeRaw(`DELETE FROM persistence_worktrees WHERE id = $1`, [wt]);
      }
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listTerminalFailureBatch
// smoke: listTimelineHistoryBatch
  listTimelineHistoryBatch: async () => {
    // Lists inline pages of the named sources that carry a timeline row no event page owns, after the id cursor; a page with no timeline row and another source are left out.
    const src = 'smoke-p6-g2-timeline-batch';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const withRow = await engine.putPage('smoke/p6-g2/with-timeline', { type: 'note', title: 'With', compiled_truth: 'truth.' }, { sourceId: src });
      await engine.putPage('smoke/p6-g2/without-timeline', { type: 'note', title: 'Without', compiled_truth: 'truth.' }, { sourceId: src });
      await engine.executeRaw(`INSERT INTO timeline_entries(page_id, date, source, summary) VALUES ($1, '2020-01-01', 'smoke-p6-g2', 'smoke event')`, [withRow.id]);
      const rows = await engine.listTimelineHistoryBatch([src], 0);
      expect(rows.map((r) => ({ id: Number(r.id), source_id: r.source_id, slug: r.slug, compiled_truth: r.compiled_truth })))
        .toEqual([{ id: withRow.id, source_id: src, slug: 'smoke/p6-g2/with-timeline', compiled_truth: 'truth.' }]);
      expect(await engine.listTimelineHistoryBatch([src], withRow.id)).toEqual([]);
      expect(await engine.listTimelineHistoryBatch(['smoke-p6-g2-no-such-source'], 0)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listTimelineHistoryBatch
// smoke: listTruncatedMarkdownBodies
  listTruncatedMarkdownBodies: async () => {
    // A page whose stored body is under 30% of its raw markdown (which has a heading and is over 1000 characters) is listed with both lengths.
    const src = 'smoke-p6-g1-truncated';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const mine = async () => (await engine.listTruncatedMarkdownBodies()).filter((r) => r.slug.startsWith('smoke-p6-g1/trunc'));
      const mk = async (slug: string, body: string, content: string) => {
        const id = Number((await engine.executeRaw<{ id: string }>(
          `INSERT INTO pages(source_id, slug, type, title, compiled_truth) VALUES ($1, $2, 'note', 't', $3) RETURNING id`, [src, slug, body]))[0].id);
        await engine.executeRaw(`INSERT INTO raw_data(page_id, source, data) VALUES ($1, 'smoke-p6-g1', $2::jsonb)`, [id, JSON.stringify({ content })]);
      };
      const raw = '## Heading\n' + 'x'.repeat(1500);
      await mk('smoke-p6-g1/trunc-short', 'short', raw);
      await mk('smoke-p6-g1/trunc-full', raw, raw);
      await mk('smoke-p6-g1/trunc-small-raw', 'short', '## Heading\nsmall');
      expect((await mine()).map((r) => [r.slug, Number(r.body_len), Number(r.raw_len)])).toEqual([['smoke-p6-g1/trunc-short', 5, raw.length]]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listTruncatedMarkdownBodies
// smoke: listTrustClaimTargets
  listTrustClaimTargets: async () => {
    // 'owned' lists every non-connector source with its claimed flag, 'named' only the named non-connector ones by id, 'claimed' only claimed non-connector ones; connector sources never appear.
    const [claimed, plain, half, conn] = ['smoke-p6-g3-trust-a-claimed', 'smoke-p6-g3-trust-b-plain', 'smoke-p6-g3-trust-c-half', 'smoke-p6-g3-trust-d-conn'];
    const mine = (rows: Array<{ id: string; claimed: boolean }>) => rows.filter((r) => r.id.startsWith('smoke-p6-g3-trust-')).map((r) => [r.id, r.claimed]);
    try {
      await engine.executeRaw(
        `INSERT INTO sources(id, name, config) VALUES
           ($1, $1, '{"trust_claimed_at":"2026-01-01","trust_tier":"operator_curated"}'::jsonb),
           ($2, $2, '{}'::jsonb),
           ($3, $3, '{"trust_claimed_at":"2026-01-01","trust_tier":"agent_written"}'::jsonb),
           ($4, $4, '{"kind":"slack","trust_claimed_at":"2026-01-01","trust_tier":"operator_curated"}'::jsonb)`, [claimed, plain, half, conn]);
      expect(mine(await engine.listTrustClaimTargets('owned')).sort()).toEqual([[claimed, true], [plain, false], [half, false]]);
      expect(mine(await engine.listTrustClaimTargets('named', [plain, conn, claimed]))).toEqual([[claimed, true], [plain, false]]);
      expect(await engine.listTrustClaimTargets('named', [])).toEqual([]);
      expect(await engine.listTrustClaimTargets('named')).toEqual([]);
      expect(mine(await engine.listTrustClaimTargets('claimed'))).toEqual([[claimed, true]]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2, $3, $4)`, [claimed, plain, half, conn]);
    }
  },
// end smoke: listTrustClaimTargets
// smoke: listTrustColumns
  listTrustColumns: async () => {
    // Lists columns of only the trust-backfill tables (pages, facts, takes, timeline_entries, sources, persistence_requests, derivation_inputs), including each table's trust or config column.
    const rows = await engine.listTrustColumns();
    const allowed = new Set(['pages', 'facts', 'takes', 'timeline_entries', 'sources', 'persistence_requests', 'derivation_inputs']);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => allowed.has(r.table_name) && r.column_name.length > 0)).toBe(true);
    const has = (t: string, c: string) => rows.some((r) => r.table_name === t && r.column_name === c);
    for (const table of ['pages', 'facts', 'takes', 'timeline_entries']) expect(has(table, 'trust_tier')).toBe(true);
    expect(has('sources', 'config')).toBe(true);
    expect(has('persistence_requests', 'principal_kind')).toBe(true);
    expect(rows.some((r) => r.table_name === 'chunks')).toBe(false);
  },
// end smoke: listTrustColumns
// smoke: listTwinMergeLosers
  listTwinMergeLosers: async () => {
    // Reads what moving the twin into the survivor would land on: link rows on a shared key (with whether they agree), transition rows, the twin's timeline entries whose detail differs from the survivor's and the raw-data sources whose payload differs; a pair with no clash lists nothing.
    const src = 'smoke-p6-g6-src-tml';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const mk = (slug: string) => engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'body.' }, { sourceId: src });
      const survivor = await mk('smoke-p6-g6/tml-survivor');
      const twin = await mk('smoke-p6-g6/tml-twin');
      const same = await mk('smoke-p6-g6/tml-same');
      const differs = await mk('smoke-p6-g6/tml-differs');
      const quiet = await mk('smoke-p6-g6/tml-quiet');
      const link = async (from: number, to: number, context: string) =>
        Number((await engine.executeRaw<{ id: string }>(
          `INSERT INTO links (from_page_id, to_page_id, link_type, link_source, context) VALUES ($1, $2, 'mentions', 'markdown', $3) RETURNING id`, [from, to, context]))[0]!.id);
      const twinSame = await link(twin.id, same.id, 'identical');
      await link(survivor.id, same.id, 'identical');
      const twinDiffers = await link(twin.id, differs.id, 'twin says');
      await link(survivor.id, differs.id, 'survivor says');
      await link(twin.id, quiet.id, 'no clash');
      const transition = async (from: number, precision: string) =>
        Number((await engine.executeRaw<{ id: string }>(
          `INSERT INTO link_transitions (source_id, from_page_id, to_page_id, link_type, kind, occurred_on, date_precision, producer) VALUES ($1, $2, $3, 'works_at', 'start', '2024-01-01', $4, 'manual') RETURNING id`,
          [src, from, same.id, precision]))[0]!.id);
      const twinTransition = await transition(twin.id, 'month');
      await transition(survivor.id, 'day');
      const entry = async (page: number, detail: string, summary: string) =>
        Number((await engine.executeRaw<{ id: string }>(
          `INSERT INTO timeline_entries (page_id, date, source, summary, detail) VALUES ($1, '2024-02-02', 'smoke', $2, $3) RETURNING id`, [page, summary, detail]))[0]!.id);
      const twinEntry = await entry(twin.id, 'twin detail', 'shared summary');
      await entry(survivor.id, 'survivor detail', 'shared summary');
      await entry(twin.id, 'same detail', 'agreeing summary');
      await entry(survivor.id, 'same detail', 'agreeing summary');
      const raw = (page: number, source: string, data: string) => engine.executeRaw('INSERT INTO raw_data (page_id, source, data) VALUES ($1, $2, $3::text::jsonb)', [page, source, data]);
      await raw(twin.id, 'smoke-b', '{"v":1}');
      await raw(survivor.id, 'smoke-b', '{"v":2}');
      await raw(twin.id, 'smoke-a', '{"v":1}');
      await raw(survivor.id, 'smoke-a', '{"v":1}');
      await raw(twin.id, 'smoke-c', '{"v":3}');
      const losers = await engine.listTwinMergeLosers(survivor.id, twin.id);
      expect(losers.links.map((l) => [l.id, l.link_source, l.same])).toEqual([[twinSame, 'markdown', true], [twinDiffers, 'markdown', false]].sort((a, b) => (a[0] as number) - (b[0] as number)));
      expect(losers.transitions).toEqual([{ id: twinTransition, producer: 'manual', same: false }]);
      expect(losers.timeline).toEqual([{ id: twinEntry }]);
      expect(losers.raw_data).toEqual([{ source: 'smoke-b' }]);
      const lone = await mk('smoke-p6-g6/tml-lone');
      expect(await engine.listTwinMergeLosers(quiet.id, lone.id)).toEqual({ links: [], transitions: [], timeline: [], raw_data: [] });
    } finally {
      await engine.executeRaw('DELETE FROM link_transitions WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: listTwinMergeLosers
// smoke: listUnlinkedConversationSlugs
  listUnlinkedConversationSlugs: async () => {
    // Lists the pages holding unlinked conversation-derived facts, most rows first; a fix kind that needs a tried relink finds none when the brain keeps no attempts.
    const src = 'smoke-p6-g2-conv-slugs';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const mk = async (fact: string, slug: string, entity: string | null) => {
        const { id } = await engine.insertFact({ fact, source: 'cli:extract-conversation-facts', entity_slug: entity, embedding: unitEmbedding() }, { source_id: src });
        await engine.executeRaw(`UPDATE facts SET source_markdown_slug = $2 WHERE id = $1`, [id, slug]);
      };
      await mk('smoke-p6-g2 slug one a', 'smoke/p6-g2/conv-one', null);
      await mk('smoke-p6-g2 slug one b', 'smoke/p6-g2/conv-one', null);
      await mk('smoke-p6-g2 slug two', 'smoke/p6-g2/conv-two', null);
      await mk('smoke-p6-g2 slug linked', 'smoke/p6-g2/conv-linked', 'smoke-p6-g2/e');
      const opts = { sourceId: src, auditSources: [], windowPerSource: 50, fix: 'relink' as const, hasAttempts: false };
      expect(await engine.listUnlinkedConversationSlugs(opts)).toEqual([{ slug: 'smoke/p6-g2/conv-one' }, { slug: 'smoke/p6-g2/conv-two' }]);
      expect(await engine.listUnlinkedConversationSlugs({ ...opts, fix: 'reextract' })).toEqual([]);
      expect(await engine.listUnlinkedConversationSlugs({ ...opts, sourceId: 'smoke-p6-g2-no-such-source' })).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listUnlinkedConversationSlugs
// smoke: listUnpricedDerivationModels
  listUnpricedDerivationModels: async () => {
    // Lists the models whose derivation receipts say they had no price, with their pipelines, page count and sample pages; a priced receipt is left out.
    const src = 'smoke-p6-g2-unpriced';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const page = await engine.putPage('smoke/p6-g2/unpriced', { type: 'note', title: 'Unpriced', compiled_truth: 'unpriced.' }, { sourceId: src });
      await engine.executeRaw(`INSERT INTO page_segment_derivations(page_id, pipeline, occurrence_id, pipeline_version, segment_sha256, context_hash, state, receipt) VALUES
        ($1, 'synopsis', 1, 1, decode(repeat('00', 32), 'hex'), decode(repeat('00', 32), 'hex'), 'done', '{"kind":"unpriced_model","model":"smoke-p6-g2-model"}'::jsonb),
        ($1, 'links', 1, 1, decode(repeat('00', 32), 'hex'), decode(repeat('00', 32), 'hex'), 'done', '{"kind":"priced","model":"smoke-p6-g2-priced"}'::jsonb)`, [page.id]);
      const rows = (await engine.listUnpricedDerivationModels()).filter((r) => r.model.startsWith('smoke-p6-g2'));
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ model: 'smoke-p6-g2-model', pipelines: ['synopsis'], pages: 1, samples: [`${src}:smoke/p6-g2/unpriced`] });
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listUnpricedDerivationModels
// smoke: listUntiledSegmentedPageRows
  listUntiledSegmentedPageRows: async () => {
    // A live segmented page whose manifest rows do not cover its body bytes is listed with its coverage; an inline page, an unmatched slug filter and an empty limit list nothing.
    const src = 'smoke-p6-g2-untiled';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const seg = await engine.putPage('smoke/p6-g2/untiled', { type: 'note', title: 'Untiled', compiled_truth: 'body.' }, { sourceId: src });
      await engine.putPage('smoke/p6-g2/inline', { type: 'note', title: 'Inline', compiled_truth: 'inline.' }, { sourceId: src });
      await engine.executeRaw(`UPDATE pages SET body_storage = 'segmented', compiled_truth = NULL, timeline = NULL, body_bytes = 5 WHERE id = $1`, [seg.id]);
      const rows = await engine.listUntiledSegmentedPageRows([src], null, 10);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ source_id: src, slug: 'smoke/p6-g2/untiled', gapless: true });
      expect(Number(rows[0]!.id)).toBe(seg.id);
      expect(Number(rows[0]!.n)).toBe(0);
      expect(Number(rows[0]!.covered)).toBe(0);
      expect(Number(rows[0]!.body_bytes)).toBe(5);
      expect(await engine.listUntiledSegmentedPageRows([src], ['smoke/p6-g2/untiled'], 10)).toHaveLength(1);
      expect(await engine.listUntiledSegmentedPageRows([src], ['smoke/p6-g2/inline'], 10)).toEqual([]);
      expect(await engine.listUntiledSegmentedPageRows([src], null, 0)).toEqual([]);
      await engine.executeRaw(`UPDATE pages SET body_bytes = 0 WHERE id = $1`, [seg.id]);
      expect(await engine.listUntiledSegmentedPageRows([src], null, 10)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listUntiledSegmentedPageRows
// smoke: listVersionsAfter
  listVersionsAfter: async () => {
    // Lists the page versions of the named pages with an id over the cursor, in id order, carrying the content columns; an id at or past the last version, other pages and no pages list nothing.
    const src = 'smoke-p6-g6-src-lva';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const one = await engine.putPage('smoke-p6-g6/lva-one', { type: 'note', title: 'One', compiled_truth: 'first.' }, { sourceId: src });
      const other = await engine.putPage('smoke-p6-g6/lva-other', { type: 'note', title: 'Other', compiled_truth: 'other.' }, { sourceId: src });
      const v1 = await engine.createVersion('smoke-p6-g6/lva-one', { sourceId: src });
      await engine.putPage('smoke-p6-g6/lva-one', { type: 'note', title: 'One', compiled_truth: 'second.' }, { sourceId: src });
      const v2 = await engine.createVersion('smoke-p6-g6/lva-one', { sourceId: src });
      const vOther = await engine.createVersion('smoke-p6-g6/lva-other', { sourceId: src });
      expect(Number(v2.id)).toBeGreaterThan(Number(v1.id));
      const all = await engine.listVersionsAfter([one.id], Number(v1.id) - 1);
      expect(all.map((r) => [Number(r.id), Number(r.page_id), r.compiled_truth])).toEqual([[Number(v1.id), one.id, 'first.'], [Number(v2.id), one.id, 'second.']]);
      expect(all[0]!.title).toBe('One');
      expect(all[0]!.write_request_id ?? null).toBeNull();
      expect((await engine.listVersionsAfter([one.id], Number(v1.id))).map((r) => Number(r.id))).toEqual([Number(v2.id)]);
      expect((await engine.listVersionsAfter([one.id, other.id], Number(v2.id) - 1)).map((r) => Number(r.id))).toEqual([Number(v2.id), Number(vOther.id)].sort((a, b) => a - b));
      expect(await engine.listVersionsAfter([one.id], Number(v2.id))).toEqual([]);
      expect(await engine.listVersionsAfter([], 0)).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM page_versions WHERE page_id IN (SELECT id FROM pages WHERE source_id = $1)', [src]);
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: listVersionsAfter
// smoke: listWorktreeBlockerRequests
  listWorktreeBlockerRequests: async () => {
    // A worktree's blockers are its queued managed-sync requests, one row each, leaving out the checkpoint request that is named.
    const src = 'smoke-p6-g1-wtblockers';
    let wt = '';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const inc = (await engine.executeRaw<{ incarnation: string }>(`SELECT incarnation::text AS incarnation FROM sources WHERE id = $1`, [src]))[0].incarnation;
      wt = (await engine.executeRaw<{ id: string }>(`INSERT INTO persistence_worktrees DEFAULT VALUES RETURNING id`))[0].id;
      const mk = async (slug: string, intent: string) => (await engine.executeRaw<{ request_id: string }>(
        `INSERT INTO persistence_requests(principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, worktree_id, digest, authority, intent_bytes, terminal_reservation, state, intent)
         VALUES ('application', 'smoke-p6-g1', gen_random_uuid(), 'put_page', $1, $2, $3, $4, 'd-' || $3, '{}'::jsonb, 10, 100, 'queued', $5::jsonb) RETURNING request_id::text AS request_id`,
        [src, inc, slug, wt, intent]))[0].request_id;
      expect(await engine.listWorktreeBlockerRequests(wt, '00000000-0000-4000-8000-000000000000')).toEqual([]);
      const checkpoint = await mk('smoke-p6-g1/blk-cp', '{"kind":"managed_sync_checkpoint","passId":"pass-1"}');
      const imported = await mk('smoke-p6-g1/blk-import', '{"kind":"managed_sync_import"}');
      const all = await engine.listWorktreeBlockerRequests(wt, '00000000-0000-4000-8000-000000000000');
      expect(all.map((r) => [r.request_id, r.slug, r.state]).sort()).toEqual([[checkpoint, 'smoke-p6-g1/blk-cp', 'queued'], [imported, 'smoke-p6-g1/blk-import', 'queued']].sort());
      const rest = await engine.listWorktreeBlockerRequests(wt, checkpoint);
      expect(rest.map((r) => [r.request_id, r.slug, r.state])).toEqual([[imported, 'smoke-p6-g1/blk-import', 'queued']]);
    } finally {
      if (wt) {
        await engine.executeRaw(`DELETE FROM persistence_requests WHERE worktree_id = $1`, [wt]);
        await engine.executeRaw(`DELETE FROM persistence_worktrees WHERE id = $1`, [wt]);
      }
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listWorktreeBlockerRequests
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
// smoke: lockEffectRow
  lockEffectRow: async () => {
    // Reads one effect row by id (SELECT * FOR UPDATE), taking the id as a number or a numeric string, and gives null when no effect has the id.
    const src = 'smoke-p6-g3-lockeff';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const [req] = await engine.executeRaw<{ id: string }>(
        `INSERT INTO persistence_requests(principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation)
           SELECT 'local_cli', 'smoke', gen_random_uuid(), 'put_page', id, incarnation, 'smoke-p6-g3/lockeff', 'd', '{}'::jsonb, 0, 0 FROM sources WHERE id = $1 RETURNING id::text AS id`, [src]);
      const [effect] = await engine.executeRaw<{ id: string | number }>(
        `INSERT INTO persistence_effects(request_id, kind, state, data, source_id) VALUES ($1::uuid, 'git', 'queued', '{"smoke":"lock"}'::jsonb, $2) RETURNING id`, [req!.id, src]);
      const id = Number(effect!.id);
      const byNumber = await engine.lockEffectRow<{ id: string | number; request_id: string; kind: string; state: string; source_id: string; data: unknown }>(id);
      expect(byNumber).toMatchObject({ request_id: req!.id, kind: 'git', state: 'queued', source_id: src, data: { smoke: 'lock' } });
      expect(Number(byNumber!.id)).toBe(id);
      expect(Number((await engine.lockEffectRow<{ id: string | number }>(String(id)))!.id)).toBe(id);
      expect(await engine.lockEffectRow(-1)).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_effects WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM persistence_requests WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: lockEffectRow
// smoke: lockFactForWithdrawal
  lockFactForWithdrawal: async () => {
    // Locks the source's fact a withdrawal admits and answers its visibility, text and withdrawal subject; a world-only lock refuses a private fact, and another source and an unknown id lock nothing.
    const src = 'smoke-p6-g2-lock-fact';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const world = await engine.insertFact({ fact: 'smoke-p6-g2 lock world', visibility: 'world', source: 'smoke-p6-g2', entity_slug: 'people/smoke-p6-g2-lock', embedding: unitEmbedding() }, { source_id: src });
      const priv = await engine.insertFact({ fact: 'smoke-p6-g2 lock private', visibility: 'private', source: 'smoke-p6-g2', embedding: unitEmbedding() }, { source_id: src });
      const spec = (id: number, extra: Partial<{ sourceId: string; worldOnly: boolean; remoteFloor: boolean }> = {}) =>
        ({ id, sourceId: src, worldOnly: false, memberPage: null, remoteFloor: false, ...extra });
      const locked = await engine.lockFactForWithdrawal(spec(world.id));
      expect(locked).toMatchObject({ visibility: 'world', fact: 'smoke-p6-g2 lock world' });
      expect(typeof locked!.subject).toBe('string');
      expect(await engine.lockFactForWithdrawal(spec(priv.id))).toMatchObject({ visibility: 'private', fact: 'smoke-p6-g2 lock private' });
      expect(await engine.lockFactForWithdrawal(spec(priv.id, { worldOnly: true }))).toBeNull();
      expect(await engine.lockFactForWithdrawal(spec(world.id, { worldOnly: true }))).toMatchObject({ visibility: 'world' });
      expect(await engine.lockFactForWithdrawal(spec(world.id, { remoteFloor: true }))).toMatchObject({ fact: 'smoke-p6-g2 lock world' });
      expect(await engine.lockFactForWithdrawal(spec(world.id, { sourceId: 'smoke-p6-g2-no-such-source' }))).toBeNull();
      expect(await engine.lockFactForWithdrawal(spec(987_654_321))).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: lockFactForWithdrawal
// smoke: lockHeldConcept
  lockHeldConcept: async () => {
    // Locks the tombstone only while it is held at the given delete instant under the same source and slug; anything else answers false.
    const src = 'smoke-p6-g6-src-lhc';
    const slug = 'smoke-p6-g6/lhc';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const live = await engine.putPage(slug, { type: 'concept', title: 'Lhc', compiled_truth: 'c.', frontmatter: { synthesized_by: 'synthesize_concepts-v1' } }, { sourceId: src });
      expect(await engine.lockHeldConcept(live.id, src, slug, '1')).toBe(false); // not a tombstone
      await engine.executeRaw('UPDATE pages SET deleted_at = now() WHERE id = $1', [live.id]);
      await engine.executeRaw(`INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason, marked_at) SELECT 'pages', id::text, source_id, 'smoke', deleted_at FROM pages WHERE id = $1`, [live.id]);
      const held = (await engine.readHeldConcept(live.id))!;
      expect(await engine.lockHeldConcept(live.id, src, slug, held.deleted_us)).toBe(true);
      expect(await engine.lockHeldConcept(live.id, src, slug, String(BigInt(held.deleted_us) - 1n))).toBe(false);
      expect(await engine.lockHeldConcept(live.id, src, 'smoke-p6-g6/lhc-other', held.deleted_us)).toBe(false);
      expect(await engine.lockHeldConcept(live.id, 'smoke-p6-g6-src-lhc-other', slug, held.deleted_us)).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM needs_rederive WHERE source_id = $1`, [src]);
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: lockHeldConcept
// smoke: lockLiveConceptMembers
  lockLiveConceptMembers: async () => {
    // Counts the members that are live at the revision given; a wrong revision, a deleted page or no members count 0.
    const src = 'smoke-p6-g6-src-llcm';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      await engine.putPage('smoke-p6-g6/llcm-a', { type: 'note', title: 'A', compiled_truth: 'a.' }, { sourceId: src });
      await engine.putPage('smoke-p6-g6/llcm-b', { type: 'note', title: 'B', compiled_truth: 'b.' }, { sourceId: src });
      const revs = await engine.listLiveConceptMemberRevisions(src, ['smoke-p6-g6/llcm-a', 'smoke-p6-g6/llcm-b']);
      expect(revs).toHaveLength(2);
      expect(await engine.lockLiveConceptMembers(src, revs)).toBe(2);
      expect(await engine.lockLiveConceptMembers(src, [{ slug: revs[0].slug, revision: '00000000-0000-4000-8000-000000000000' }, revs[1]])).toBe(1);
      expect(await engine.lockLiveConceptMembers(src, [])).toBe(0);
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE source_id = $1 AND slug = 'smoke-p6-g6/llcm-a'`, [src]);
      expect(await engine.lockLiveConceptMembers(src, revs)).toBe(1);
      expect(await engine.lockLiveConceptMembers('smoke-p6-g6-src-llcm-none', revs)).toBe(0);
    } finally {
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: lockLiveConceptMembers
// smoke: lockOAuthClient
  lockOAuthClient: async () => {
    // Locking a client takes its row lock for the statement and answers nothing, whether the client exists or not.
    const client = 'smoke-p6-g1-lock-client';
    await engine.executeRaw(`INSERT INTO oauth_clients(client_id, client_name) VALUES ($1, 'smoke-p6-g1')`, [client]);
    try {
      expect(await engine.lockOAuthClient(client)).toBeUndefined();
      expect(await engine.lockOAuthClient('smoke-p6-g1-lock-missing')).toBeUndefined();
      expect(await engine.executeRaw(`SELECT 1 FROM oauth_clients WHERE client_id = $1`, [client])).toHaveLength(1);
    } finally {
      await engine.executeRaw(`DELETE FROM oauth_clients WHERE client_id = $1`, [client]);
    }
  },
// end smoke: lockOAuthClient
// smoke: manualLinkStore
  manualLinkStore: async () => {
    // Gives the managed link-edit store: it projects fenced links and their dated statements, reads them back by page, counts and drops a relationship's edges (fenced ones only on request), removes row statements, and tells that the identity index carries link_source.
    const src = 'smoke-p6-g2-link-store';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const store = await engine.manualLinkStore();
      const mk = (slug: string) => engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `${slug}.` }, { sourceId: src });
      const from = await mk('smoke/p6-g2/store-from');
      const t1 = await mk('smoke/p6-g2/store-t1');
      const t2 = await mk('smoke/p6-g2/store-t2');
      const gone = await mk('smoke/p6-g2/store-gone');
      expect((await store.pageIds(src, ['smoke/p6-g2/store-t1', 'smoke/p6-g2/store-nope'])).map((r) => r.slug)).toEqual(['smoke/p6-g2/store-t1']);
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE id = $1`, [gone.id]);
      expect(await store.pageIds(src, ['smoke/p6-g2/store-gone'])).toEqual([]);

      const edge = (to: number, context: string) => ({ to_page_id: to, link_type: 'smoke_p6_g2_cites', context, link_source: 'smoke-p6-g2' });
      await store.insertFenceLinks(from.id, 'links_fence', [edge(t2.id, 'second'), edge(t1.id, 'first'), edge(gone.id, 'gone')]);
      expect((await store.fencedEdges(from.id, 'links_fence')).map((e) => ({ to: e.to, type: e.type, source: e.source, context: e.context }))).toEqual([
        { to: 'smoke/p6-g2/store-gone', type: 'smoke_p6_g2_cites', source: 'smoke-p6-g2', context: 'gone' },
        { to: 'smoke/p6-g2/store-t1', type: 'smoke_p6_g2_cites', source: 'smoke-p6-g2', context: 'first' },
        { to: 'smoke/p6-g2/store-t2', type: 'smoke_p6_g2_cites', source: 'smoke-p6-g2', context: 'second' },
      ]);
      expect((await store.fencedTargets(from.id, 'links_fence')).sort((a, b) => a.slug.localeCompare(b.slug))).toEqual([
        { slug: 'smoke/p6-g2/store-gone', deleted: true }, { slug: 'smoke/p6-g2/store-t1', deleted: false }, { slug: 'smoke/p6-g2/store-t2', deleted: false },
      ]);
      expect(await store.fencedEdges(from.id, 'other_fence')).toEqual([]);

      // Re-projecting an edge updates its context instead of adding a row.
      const stored = await store.fenceEdges(from.id, 'links_fence');
      expect(stored).toHaveLength(3);
      await store.updateContexts(from.id, [{ id: stored.find((e) => e.to_page_id === t1.id)!.id, context: 'first, edited' }]);
      expect((await store.fenceEdges(from.id, 'links_fence')).find((e) => e.to_page_id === t1.id)!.context).toBe('first, edited');
      await store.insertFenceLinks(from.id, 'links_fence', [edge(t1.id, 'first, again')]);
      expect(await store.fenceEdges(from.id, 'links_fence')).toHaveLength(3);

      await store.insertTransitions(src, from.id, [{ to_page_id: t1.id, link_type: 'smoke_p6_g2_cites', link_source: 'smoke-p6-g2', kind: 'start', occurred_on: '2020-01-01' }]);
      expect(await store.manualStatements(from.id)).toEqual([{ to_page_id: t1.id, type: 'smoke_p6_g2_cites', source: 'smoke-p6-g2', kind: 'start', on: '2020-01-01' }]);
      const transitions = await store.fenceTransitions(from.id);
      expect(transitions).toHaveLength(1);
      expect(transitions[0]).toMatchObject({ to_page_id: t1.id, kind: 'start', occurred_on: '2020-01-01' });
      await store.deleteTransitions([transitions[0]!.id]);
      expect(await store.manualStatements(from.id)).toEqual([]);

      const rel = (to: string, managedSources: string[] = []) => ({ pageId: from.id, sourceId: src, to, managedSources, linkType: null, linkSource: null });
      expect(await store.countRelationship(rel('smoke/p6-g2/store-t1'))).toBe(1);
      expect(await store.derivedEdges(rel('smoke/p6-g2/store-t1', ['smoke-p6-g2']))).toEqual([{ link_type: 'smoke_p6_g2_cites', link_source: 'smoke-p6-g2' }]);
      expect(await store.derivedEdges(rel('smoke/p6-g2/store-t1', ['smoke-p6-g2-other']))).toEqual([]);

      // A database-only edge goes with add_link; a fenced edge stays until remove_link asks for it.
      await engine.executeRaw(`INSERT INTO links(from_page_id, to_page_id, link_type, link_source) VALUES ($1, $2, 'smoke_p6_g2_cites', 'smoke-p6-g2-db')`, [from.id, t2.id]);
      expect(await store.countRelationship(rel('smoke/p6-g2/store-t2'))).toBe(2);
      await store.deleteDatabaseOnly(rel('smoke/p6-g2/store-t2'));
      expect(await store.countRelationship(rel('smoke/p6-g2/store-t2'))).toBe(1);
      expect(await store.dropRelationship(rel('smoke/p6-g2/store-t1'), false)).toEqual([]);
      expect(await store.dropRelationship(rel('smoke/p6-g2/store-t1'), true)).toEqual([{ to_page_id: t1.id, link_type: 'smoke_p6_g2_cites', link_source: 'smoke-p6-g2', fenced: true }]);
      expect(await store.countRelationship(rel('smoke/p6-g2/store-t1'))).toBe(0);

      await store.insertTransitions(src, from.id, [{ to_page_id: t2.id, link_type: 'smoke_p6_g2_cites', link_source: 'smoke-p6-g2', kind: 'end', occurred_on: '2021-02-03' }]);
      expect(await store.deleteRowTransitions(from.id, 'links_fence', [{ to_page_id: t2.id, link_type: 'smoke_p6_g2_cites', link_source: 'smoke-p6-g2' }]))
        .toEqual([{ from_page_id: from.id, to_page_id: t2.id, link_type: 'smoke_p6_g2_cites' }]);
      expect(await store.manualStatements(from.id)).toEqual([]);

      await store.deleteLinks(from.id, (await store.fenceEdges(from.id, 'links_fence')).map((e) => e.id));
      expect(await store.fenceEdges(from.id, 'links_fence')).toEqual([]);
      expect(await store.identityHasSource('link_transitions_identity_idx')).toBe(true);
      expect(await store.identityHasSource('smoke_p6_g2_no_such_index')).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: manualLinkStore
// smoke: markJobWatchdogSuspect
  markJobWatchdogSuspect: async () => {
    // A job is marked as a watchdog suspect once: the mark lands in its stacktrace and a second call adds nothing.
    const q = 'smoke-p6-g1-suspect';
    try {
      const id = Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO minion_jobs (submission_authority, name, status, queue) VALUES ('{"version":1,"kind":"application"}'::jsonb, 'smoke-p6-g1-suspect-job', 'waiting', $1) RETURNING id`, [q]))[0].id);
      const stack = async () => (await engine.executeRaw<{ stacktrace: string[] | null }>(`SELECT stacktrace FROM minion_jobs WHERE id = $1`, [id]))[0].stacktrace ?? [];
      expect(await stack()).toEqual([]);
      expect(await engine.markJobWatchdogSuspect(id)).toBeUndefined();
      const marked = await stack();
      expect(marked).toHaveLength(1);
      expect(marked[0]).toContain('rss_watchdog_suspect');
      await engine.markJobWatchdogSuspect(id);
      expect(await stack()).toEqual(marked);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [q]);
    }
  },
// end smoke: markJobWatchdogSuspect
// smoke: movePageVersions
  movePageVersions: async () => {
    // Moves every page version of one page to another and answers the moved version ids in id order; a page with no versions moves none.
    const src = 'smoke-p6-g2-move-versions';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const mk = (slug: string) => engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `${slug}.` }, { sourceId: src });
      const from = await mk('smoke/p6-g2/versions-from');
      const to = await mk('smoke/p6-g2/versions-to');
      await engine.executeRaw(`DELETE FROM page_versions WHERE page_id = ANY($1::int[])`, [[from.id, to.id]]);
      const version = async (page: number, body: string) => Number((await engine.executeRaw<{ id: number }>(
        `INSERT INTO page_versions(page_id, compiled_truth, timeline, title, type) VALUES ($1, $2, '', 'V', 'note') RETURNING id`, [page, body]))[0]!.id);
      const resident = await version(to.id, 'already here');
      const first = await version(from.id, 'first');
      const second = await version(from.id, 'second');
      expect(await engine.movePageVersions(from.id, to.id)).toEqual([first, second]);
      const owned = async (page: number) => (await engine.executeRaw<{ id: number }>(`SELECT id FROM page_versions WHERE page_id = $1 ORDER BY id`, [page])).map((r) => Number(r.id));
      expect(await owned(from.id)).toEqual([]);
      expect(await owned(to.id)).toEqual([resident, first, second]);
      expect(await engine.movePageVersions(from.id, to.id)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: movePageVersions
// smoke: moveTwinFacts
  moveTwinFacts: async () => {
    // Rekeys the facts other pages assert about the twin's slug to the survivor's slug and answers their ids; a fact held on the twin's own page, an unrelated entity and another source's fact stay.
    const src = 'smoke-p6-g2-twin-facts';
    const other = 'smoke-p6-g2-twin-facts-other';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
    try {
      const mk = (fact: string, entity: string, source = src) => engine.insertFact({ fact, source: 'smoke-p6-g2', entity_slug: entity, embedding: unitEmbedding() }, { source_id: source });
      const asserted = await mk('smoke-p6-g2 asserted elsewhere', 'people/smoke-p6-g2-twin');
      const own = await mk('smoke-p6-g2 held on the twin', 'people/smoke-p6-g2-twin');
      const unrelated = await mk('smoke-p6-g2 unrelated entity', 'people/smoke-p6-g2-someone');
      const foreign = await mk('smoke-p6-g2 other source', 'people/smoke-p6-g2-twin', other);
      await engine.executeRaw(`UPDATE facts SET source_markdown_slug = 'notes/smoke-p6-g2-elsewhere' WHERE id = $1`, [asserted.id]);
      await engine.executeRaw(`UPDATE facts SET source_markdown_slug = 'people/smoke-p6-g2-twin' WHERE id = $1`, [own.id]);
      const entity = async (id: number) => (await engine.executeRaw<{ entity_slug: string }>(`SELECT entity_slug FROM facts WHERE id = $1`, [id]))[0]!.entity_slug;
      expect(await engine.moveTwinFacts(src, 'people/smoke-p6-g2-twin', 'people/smoke-p6-g2-survivor')).toEqual([asserted.id]);
      expect(await entity(asserted.id)).toBe('people/smoke-p6-g2-survivor');
      expect(await entity(own.id)).toBe('people/smoke-p6-g2-twin');
      expect(await entity(unrelated.id)).toBe('people/smoke-p6-g2-someone');
      expect(await entity(foreign.id)).toBe('people/smoke-p6-g2-twin');
      expect(await engine.moveTwinFacts(src, 'people/smoke-p6-g2-twin', 'people/smoke-p6-g2-survivor')).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = ANY($1::text[])`, [[src, other]]);
    }
  },
// end smoke: moveTwinFacts
// smoke: moveTwinPageChildren
  moveTwinPageChildren: async () => {
    // Moves the twin's timeline rows (dropping the survivor's exact duplicates), raw data the survivor lacks, user-added tags, file attachments and free-text aliases onto the survivor, answering the tags moved; frontmatter tags stay.
    const src = 'smoke-p6-g2-twin-children';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const mk = (slug: string) => engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `${slug}.` }, { sourceId: src });
      const twin = await mk('smoke/p6-g2/child-twin');
      const survivor = await mk('smoke/p6-g2/child-survivor');
      const entry = (page: number, summary: string) => engine.executeRaw(`INSERT INTO timeline_entries(page_id, date, source, summary) VALUES ($1, '2020-01-01', 'smoke-p6-g2', $2)`, [page, summary]);
      await entry(twin.id, 'shared row');
      await entry(twin.id, 'twin only row');
      await entry(survivor.id, 'shared row');
      await engine.executeRaw(`INSERT INTO raw_data(page_id, source, data) VALUES ($1, 'smoke-p6-g2-raw', '{"from":"twin"}'::jsonb), ($1, 'smoke-p6-g2-raw-shared', '{"from":"twin"}'::jsonb), ($2, 'smoke-p6-g2-raw-shared', '{"from":"survivor"}'::jsonb)`, [twin.id, survivor.id]);
      await engine.executeRaw(`INSERT INTO tags(page_id, tag, tag_source) VALUES ($1, 'smoke-p6-g2-added', 'added'), ($1, 'smoke-p6-g2-imported', 'frontmatter'), ($2, 'smoke-p6-g2-held', 'added')`, [twin.id, survivor.id]);
      await engine.executeRaw(`INSERT INTO files(source_id, page_id, filename, storage_path, mime_type, content_hash) VALUES ($1, $2, 'child.png', 'smoke-p6-g2/child.png', 'image/png', 'smoke-p6-g2-file')`, [src, twin.id]);
      await engine.executeRaw(`INSERT INTO page_aliases(source_id, alias_norm, slug) VALUES ($1, 'smoke-p6-g2-child-alias', 'smoke/p6-g2/child-twin')`, [src]);
      const tags = await engine.moveTwinPageChildren({ twinId: twin.id, survivorId: survivor.id, sourceId: src, twinSlug: 'smoke/p6-g2/child-twin', survivorSlug: 'smoke/p6-g2/child-survivor' });
      expect(tags).toEqual(['smoke-p6-g2-added']);
      const summaries = async (page: number) => (await engine.executeRaw<{ summary: string }>(`SELECT summary FROM timeline_entries WHERE page_id = $1 ORDER BY summary`, [page])).map((r) => r.summary);
      expect(await summaries(survivor.id)).toEqual(['shared row', 'twin only row']);
      expect(await summaries(twin.id)).toEqual([]);
      const raw = await engine.executeRaw<{ page_id: number; source: string }>(`SELECT page_id, source FROM raw_data WHERE page_id = ANY($1::int[]) ORDER BY source, page_id`, [[twin.id, survivor.id]]);
      expect(raw.map((r) => `${r.source}@${r.page_id === survivor.id ? 'survivor' : 'twin'}`).sort()).toEqual([
        'smoke-p6-g2-raw-shared@survivor', 'smoke-p6-g2-raw-shared@twin', 'smoke-p6-g2-raw@survivor']);
      const heldTags = await engine.executeRaw<{ tag: string }>(`SELECT tag FROM tags WHERE page_id = $1 ORDER BY tag`, [survivor.id]);
      expect(heldTags.map((r) => r.tag)).toEqual(['smoke-p6-g2-added', 'smoke-p6-g2-held']);
      expect((await engine.executeRaw<{ tag: string }>(`SELECT tag FROM tags WHERE page_id = $1`, [twin.id])).map((r) => r.tag)).toEqual(['smoke-p6-g2-imported']);
      expect(await engine.executeRaw(`SELECT 1 FROM files WHERE source_id = $1 AND page_id = $2 AND page_slug = 'smoke/p6-g2/child-survivor'`, [src, survivor.id])).toHaveLength(1);
      expect((await engine.executeRaw<{ slug: string }>(`SELECT slug FROM page_aliases WHERE source_id = $1`, [src]))[0]!.slug).toBe('smoke/p6-g2/child-survivor');
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: moveTwinPageChildren
// smoke: moveTwinRelationships
  moveTwinRelationships: async () => {
    // Moves the twin's links and link transitions onto the survivor, dropping a link that would land on the survivor's own key, and reports the keys before and after, the moved link ids and the transition and duplicate counts.
    const src = 'smoke-p6-g2-twin-links';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const mk = (slug: string) => engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `${slug}.` }, { sourceId: src });
      const twin = await mk('smoke/p6-g2/twin');
      const survivor = await mk('smoke/p6-g2/survivor');
      const shared = await mk('smoke/p6-g2/shared-target');
      const other = await mk('smoke/p6-g2/other-target');
      const link = async (from: number, to: number) => Number((await engine.executeRaw<{ id: number }>(
        `INSERT INTO links(from_page_id, to_page_id, link_type, link_source) VALUES ($1, $2, 'smoke_p6_g2_cites', 'smoke-p6-g2') RETURNING id`, [from, to]))[0]!.id);
      const colliding = await link(twin.id, shared.id);
      await link(survivor.id, shared.id);
      const outgoing = await link(twin.id, other.id);
      const incoming = await link(other.id, twin.id);
      await engine.executeRaw(
        `INSERT INTO link_transitions(source_id, from_page_id, to_page_id, link_type, kind, occurred_on, producer) VALUES ($1, $2, $3, 'smoke_p6_g2_cites', 'start', '2020-01-01', 'timeline')`,
        [src, twin.id, other.id]);
      const key = (k: { from_page_id: number; to_page_id: number; link_type: string }) => `${k.from_page_id}>${k.to_page_id}:${k.link_type}`;
      const moved = await engine.moveTwinRelationships({ twinId: twin.id, survivorId: survivor.id });
      expect(moved.deduplicated).toBe(1);
      expect([...moved.linksMoved].sort((a, b) => a - b)).toEqual([outgoing, incoming].sort((a, b) => a - b));
      expect(moved.linksMoved).not.toContain(colliding);
      expect(moved.transitionsMoved).toBe(1);
      expect(new Set(moved.before.map(key))).toEqual(new Set([
        `${twin.id}>${shared.id}:smoke_p6_g2_cites`, `${twin.id}>${other.id}:smoke_p6_g2_cites`, `${other.id}>${twin.id}:smoke_p6_g2_cites`]));
      expect(new Set(moved.after.map(key))).toEqual(new Set([
        `${survivor.id}>${shared.id}:smoke_p6_g2_cites`, `${survivor.id}>${other.id}:smoke_p6_g2_cites`, `${other.id}>${survivor.id}:smoke_p6_g2_cites`]));
      const left = await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM links WHERE from_page_id = $1 OR to_page_id = $1`, [twin.id]);
      expect(Number(left[0]!.n)).toBe(0);
      // Nothing is left to move the second time.
      expect(await engine.moveTwinRelationships({ twinId: twin.id, survivorId: survivor.id })).toMatchObject({ linksMoved: [], transitionsMoved: 0, deduplicated: 0 });
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: moveTwinRelationships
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
// smoke: readAtomGeneration
  readAtomGeneration: async () => {
    // Reads the generation a page's atom ledger holds for a content: 0 with no ledger row, the keep generation for the kept content and the current generation for any other.
    const pageId = 2147480001;
    const ledger = (keys: string) => engine.executeRaw(
      `INSERT INTO op_checkpoints (op, fingerprint, completed_keys) VALUES ('managed-atoms-generation', $1, $2::text::jsonb)`, [String(pageId), keys]);
    try {
      expect(await engine.readAtomGeneration(pageId, 'smoke-p6-g6-hash')).toBe(0);
      await ledger('[{"generation":5,"keep":"smoke-p6-g6-kept","keep_generation":3}]');
      expect(await engine.readAtomGeneration(pageId, 'smoke-p6-g6-kept')).toBe(3);
      expect(await engine.readAtomGeneration(pageId, 'smoke-p6-g6-other')).toBe(5);
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = 'managed-atoms-generation' AND fingerprint = $1`, [String(pageId)]);
      await ledger('[{"generation":2,"keep":null,"keep_generation":null}]');
      expect(await engine.readAtomGeneration(pageId, 'smoke-p6-g6-kept')).toBe(2);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = 'managed-atoms-generation' AND fingerprint = $1`, [String(pageId)]);
    }
  },
// end smoke: readAtomGeneration
// smoke: readBeliefRedactions
  readBeliefRedactions: async () => {
    // Lists the source's suppressions matching a subject key or a field hash, with the numeric id and uuid text; another source's row and empty filters list nothing.
    const src = 'smoke-p6-g6-bel-red';
    const otherSrc = 'smoke-p6-g6-bel-red-o';
    const req = '00000000-0000-4000-8000-0000000006e1';
    try {
      const ins = async (source: string, subject: string, hash: string) =>
        Number((await engine.executeRaw<{ id: string }>(
          `INSERT INTO belief_redactions (source_id, subject_key, field, purge_request, field_hash) VALUES ($1, $2, 'context', $3::uuid, $4) RETURNING id`,
          [source, subject, req, hash]))[0]!.id);
      const bySubject = await ins(src, 'red-subject-a', 'red-hash-a');
      const byHash = await ins(src, 'red-subject-b', 'red-hash-b');
      await ins(src, 'red-subject-c', 'red-hash-c');
      await ins(otherSrc, 'red-subject-a', 'red-hash-a');
      const rows = await engine.readBeliefRedactions(src, ['red-subject-a'], ['red-hash-b']);
      expect([...rows.map((r) => r.id)].sort((a, b) => a - b)).toEqual([bySubject, byHash].sort((a, b) => a - b));
      expect(rows.every((r) => typeof r.id === 'number')).toBe(true);
      expect(rows.find((r) => r.id === bySubject)).toMatchObject({ subject_key: 'red-subject-a', field: 'context', purge_request: req, field_hash: 'red-hash-a', released_hash: null });
      expect(await engine.readBeliefRedactions(src, [], [])).toEqual([]);
      expect(await engine.readBeliefRedactions(src, ['red-subject-none'], ['red-hash-none'])).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM belief_redactions WHERE source_id IN ($1, $2)', [src, otherSrc]);
    }
  },
// end smoke: readBeliefRedactions
// smoke: readBodyRecheckPage
  readBodyRecheckPage: async () => {
    // Reads a page's body storage and body columns by id, null for an unknown id, and null body columns for a segmented page.
    const src = 'smoke-p6-g2-recheck-page';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const page = await engine.putPage('smoke/p6-g2/recheck-page', { type: 'note', title: 'Page', compiled_truth: 'recheck body.' }, { sourceId: src });
      expect(await engine.readBodyRecheckPage(page.id)).toEqual({ body_storage: 'inline', compiled_truth: 'recheck body.', timeline: '' });
      expect(await engine.readBodyRecheckPage(987_654_321)).toBeNull();
      await engine.executeRaw(`UPDATE pages SET body_storage = 'segmented', compiled_truth = NULL, timeline = NULL, body_bytes = 13 WHERE id = $1`, [page.id]);
      expect(await engine.readBodyRecheckPage(page.id)).toEqual({ body_storage: 'segmented', compiled_truth: null, timeline: null });
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: readBodyRecheckPage
// smoke: readBudgetHoldAge
  readBudgetHoldAge: async () => {
    // Counts the applying budget holds older than a day and reports the oldest update time; a fresh hold adds to neither.
    const src = 'smoke-p6-g2-budget-age';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const before = await engine.readBudgetHoldAge();
      expect(before).toBeDefined();
      const stale = await engine.putPage('smoke/p6-g2/stale-hold', { type: 'note', title: 'Stale', compiled_truth: 'stale.' }, { sourceId: src });
      const fresh = await engine.putPage('smoke/p6-g2/fresh-hold', { type: 'note', title: 'Fresh', compiled_truth: 'fresh.' }, { sourceId: src });
      await engine.executeRaw(`INSERT INTO page_embedding_budget(page_id, state, reason, updated_at) VALUES ($1, 'held', 'archive_backfill', now() - interval '3 days')`, [stale.id]);
      await engine.executeRaw(`INSERT INTO page_embedding_budget(page_id, state, reason) VALUES ($1, 'held', 'archive_backfill')`, [fresh.id]);
      const after = await engine.readBudgetHoldAge();
      expect(Number(after!.stale)).toBe(Number(before!.stale) + 1);
      expect(after!.oldest).not.toBeNull();
      expect(Date.now() - new Date(after!.oldest as string | Date).getTime()).toBeGreaterThan(2 * 86_400_000);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: readBudgetHoldAge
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
// smoke: readChunkColumnTypes
  readChunkColumnTypes: async () => {
    // Each named content_chunks column answers its formatted type; a name with no column has no row.
    const rows = await engine.readChunkColumnTypes(['embedding', 'chunk_text', 'smoke_p6_g1_no_such_column']);
    expect(rows.map((r) => r.attname).sort()).toEqual(['chunk_text', 'embedding']);
    expect(rows.find((r) => r.attname === 'chunk_text')!.formatted).toBe('text');
    expect(rows.find((r) => r.attname === 'embedding')!.formatted).toBe(`vector(${DIM})`);
    expect(await engine.readChunkColumnTypes([])).toEqual([]);
  },
// end smoke: readChunkColumnTypes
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
// smoke: readDriftConflictBounds
  readDriftConflictBounds: async () => {
    // Returns null for an unknown source, and for a known one its incarnation with the newest and oldest request sequence of that incarnation only (null when it has none).
    const src = 'smoke-p6-g3-bounds';
    const empty = 'smoke-p6-g3-bounds-empty';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, empty]);
    try {
      expect(await engine.readDriftConflictBounds('smoke-p6-g3-bounds-no-such-source')).toBeNull();
      for (const slug of ['smoke-p6-g3/b1', 'smoke-p6-g3/b2']) {
        await engine.executeRaw(
          `INSERT INTO persistence_requests(principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation, state)
             SELECT 'local_cli', 'smoke', gen_random_uuid(), 'put_page', id, incarnation, $2, 'd', '{}'::jsonb, 0, 0, 'committed' FROM sources WHERE id = $1`, [src, slug]);
      }
      const inc = (await engine.executeRaw<{ i: string }>(`SELECT incarnation::text AS i FROM sources WHERE id = $1`, [src]))[0]!.i;
      const got = await engine.readDriftConflictBounds(src);
      expect(got!.incarnation).toBe(inc);
      expect(BigInt(got!.top!) > BigInt(got!.bottom!)).toBe(true);
      expect(await engine.readDriftConflictBounds(empty)).toMatchObject({ top: null, bottom: null });
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_requests WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [src, empty]);
    }
  },
// end smoke: readDriftConflictBounds
// smoke: readDriftConflictDetails
  readDriftConflictDetails: async () => {
    // An empty slug list short-circuits to empty lists; otherwise the newest committed receipt per slug is returned, and recorded file paths only when `paths` is set.
    const src = 'smoke-p6-g3-drift-details';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    const commit = async (slug: string, state: string) => (await engine.executeRaw<{ request_id: string }>(
      `INSERT INTO persistence_requests(principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent, intent_bytes, terminal_reservation, state, completed_at)
         SELECT 'local_cli', 'smoke', gen_random_uuid(), 'put_page', id, incarnation, $2, 'd', '{}'::jsonb, '{}'::jsonb, 0, 0, $3, '2026-01-02T03:04:05Z' FROM sources WHERE id = $1
         RETURNING request_id::text AS request_id`, [src, slug, state]))[0]!.request_id;
    try {
      expect(await engine.readDriftConflictDetails(src, [], { paths: true })).toEqual({ committed: [], recorded: [] });
      const a = 'smoke-p6-g3/details/a';
      const b = 'smoke-p6-g3/details/b';
      await commit(a, 'committed');
      const newestA = await commit(a, 'committed');
      await commit(b, 'conflict');
      await engine.putPage(a, { type: 'note', title: 'Smoke details a', compiled_truth: 'a', source_path: 'notes/a.md' }, { sourceId: src });
      const without = await engine.readDriftConflictDetails(src, [a, b], { paths: false });
      expect(without.committed).toEqual([{ slug: a, request_id: newestA, completed_at: '2026-01-02T03:04:05Z' }]);
      expect(without.recorded).toEqual([]);
      const withPaths = await engine.readDriftConflictDetails(src, [a, b], { paths: true });
      expect(withPaths.recorded).toEqual([{ slug: a, source_path: 'notes/a.md', source_uri: null }]);
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_requests WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM pages WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: readDriftConflictDetails
// smoke: readEmbedBackfillBySource
  readEmbedBackfillBySource: async () => {
    // Each named source with embed-backfill jobs answers its queued and active counts and last completion; a source with none, or an empty list, answers nothing.
    const q = 'smoke-p6-g1-embbf';
    const src = 'smoke-p6-g1-embbf-src';
    try {
      const mk = async (status: string) => engine.executeRaw(
        `INSERT INTO minion_jobs (submission_authority, name, status, queue, data, finished_at, lock_token, lock_until)
         VALUES ('{"version":1,"kind":"application"}'::jsonb, 'embed-backfill', $1, $2, jsonb_build_object('sourceId', $3::text),
                 CASE WHEN $1 = 'completed' THEN now() END, CASE WHEN $1 = 'active' THEN 'tok' END, CASE WHEN $1 = 'active' THEN now() + interval '1 minute' END)`, [status, q, src]);
      expect(await engine.readEmbedBackfillBySource([])).toEqual([]);
      expect(await engine.readEmbedBackfillBySource([src])).toEqual([]);
      await mk('waiting'); await mk('waiting'); await mk('active'); await mk('completed');
      const rows = await engine.readEmbedBackfillBySource([src, 'smoke-p6-g1-embbf-none']);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ source_id: src, queued: 2, active: 1 });
      expect(rows[0].last_completed_at).not.toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [q]);
    }
  },
// end smoke: readEmbedBackfillBySource
// smoke: readExtractRollup7d
  readExtractRollup7d: async () => {
    // Sums the last 7 UTC days of the extract rollup per kind with the age of the last halt; the expected-limit column reads 0 for a brain without it, and a day outside the window is left out.
    const mine = (rows: Awaited<ReturnType<typeof engine.readExtractRollup7d>>) => rows.filter((r) => r.kind.startsWith('smoke-p6-g2'));
    try {
      await engine.executeRaw(
        `INSERT INTO extract_rollup_7d(kind, source_id, day, cost_usd, halt_count, eval_fail_count, eval_pass_count, round_completed_count, expected_limit_count)
           VALUES ('smoke-p6-g2-kind', 'smoke-p6-g2-a', (now() AT TIME ZONE 'UTC')::date - 2, 0.5, 2, 1, 3, 4, 7),
                  ('smoke-p6-g2-kind', 'smoke-p6-g2-b', (now() AT TIME ZONE 'UTC')::date - 1, 0.25, 0, 0, 1, 1, 1),
                  ('smoke-p6-g2-old-kind', 'smoke-p6-g2-a', (now() AT TIME ZONE 'UTC')::date - 30, 9, 9, 9, 9, 9, 9)`);
      const rows = mine(await engine.readExtractRollup7d(true));
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ kind: 'smoke-p6-g2-kind' });
      expect(Number(rows[0]!.cost_7d_usd)).toBeCloseTo(0.75);
      expect([rows[0]!.halt_count, rows[0]!.eval_fail_count, rows[0]!.eval_pass_count, rows[0]!.round_completed_count, rows[0]!.expected_limit_count].map(Number)).toEqual([2, 1, 4, 5, 8]);
      expect(Number(rows[0]!.last_halt_age_days)).toBe(2);
      expect(Number(mine(await engine.readExtractRollup7d(false))[0]!.expected_limit_count)).toBe(0);
    } finally {
      await engine.executeRaw(`DELETE FROM extract_rollup_7d WHERE kind LIKE 'smoke-p6-g2%'`);
    }
  },
// end smoke: readExtractRollup7d
// smoke: readFactEntitySlug
  readFactEntitySlug: async () => {
    // Returns the entity slug a fact of the named source is keyed under; a fact with none, another source's view of it and an unknown id all give null.
    const src = 'smoke-p6-g5-fact-slug';
    const other = 'smoke-p6-g5-fact-slug-other';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
    try {
      const keyed = await engine.insertFact({ fact: 'smoke-p6-g5 keyed', source: 'smoke-p6-g5', entity_slug: 'smoke-p6-g5/entity' }, { source_id: src });
      const bare = await engine.insertFact({ fact: 'smoke-p6-g5 bare', source: 'smoke-p6-g5' }, { source_id: src });
      expect(await engine.readFactEntitySlug(keyed.id, src)).toBe('smoke-p6-g5/entity');
      expect(await engine.readFactEntitySlug(bare.id, src)).toBeNull();
      expect(await engine.readFactEntitySlug(keyed.id, other)).toBeNull();
      expect(await engine.readFactEntitySlug(999_999_999, src)).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = ANY($1::text[])`, [[src, other]]);
    }
  },
// end smoke: readFactEntitySlug
// smoke: readFactEntitySlugById
  readFactEntitySlugById: async () => {
    // Returns the entity slug a fact is stored with, null for a fact without one and for an unknown id.
    const src = 'smoke-p6-g5-entity-slug-by-id';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const withSlug = await engine.insertFact({ fact: 'smoke-p6-g5 has slug', source: 'smoke-p6-g5', entity_slug: 'smoke-p6-g5/ent' }, { source_id: src });
      const without = await engine.insertFact({ fact: 'smoke-p6-g5 has no slug', source: 'smoke-p6-g5' }, { source_id: src });
      expect(await engine.readFactEntitySlugById(withSlug.id)).toBe('smoke-p6-g5/ent');
      expect(await engine.readFactEntitySlugById(without.id)).toBeNull();
      expect(await engine.readFactEntitySlugById(999_999_999)).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: readFactEntitySlugById
// smoke: readFactSubject
  readFactSubject: async () => {
    // Returns the source and page slug of a fact (its fence page, else its entity), null slug when it has neither, and null for an unknown id.
    const src = 'smoke-p6-g5-fact-subject';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      expect(await engine.readFactSubject(999_999_999)).toBeNull();
      const { ids } = await engine.insertFacts([
        { fact: 'smoke-p6-g5 fenced', source: 'smoke-p6-g5', entity_slug: 'smoke-p6-g5/entity', row_num: 1, source_markdown_slug: 'smoke-p6-g5/fence' },
      ], { source_id: src });
      const entityOnly = await engine.insertFact({ fact: 'smoke-p6-g5 entity only', source: 'smoke-p6-g5', entity_slug: 'smoke-p6-g5/entity' }, { source_id: src });
      const neither = await engine.insertFact({ fact: 'smoke-p6-g5 neither', source: 'smoke-p6-g5' }, { source_id: src });
      expect(await engine.readFactSubject(ids[0]!)).toEqual({ source_id: src, slug: 'smoke-p6-g5/fence' });
      expect(await engine.readFactSubject(entityOnly.id)).toEqual({ source_id: src, slug: 'smoke-p6-g5/entity' });
      expect(await engine.readFactSubject(neither.id)).toEqual({ source_id: src, slug: null });
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: readFactSubject
// smoke: readFactTableCatalog
  readFactTableCatalog: async () => {
    // The catalog names the facts and fact_relink_attempts tables the brain has, so the unlinked-fact checks know their statements run.
    expect(await engine.readFactTableCatalog()).toEqual({ facts: 'facts', attempts: 'fact_relink_attempts' });
  },
// end smoke: readFactTableCatalog
// smoke: readGlobalMaintenanceDeaths
  readGlobalMaintenanceDeaths: async () => {
    // Returns the last N finished maintenance jobs newest first, and flags a dream phase only when its last N finished children all died at the subagent timeout.
    const ids: number[] = [];
    const job = async (name: string, status: string, key: string | null, error: string | null, ageMinutes: number): Promise<number> => {
      const [r] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO minion_jobs(name, status, idempotency_key, error_text, finished_at, submission_authority)
         VALUES ($1, $2, $3, $4, now() - ($5::double precision * interval '1 minute'), '{"version":1,"kind":"application"}'::jsonb) RETURNING id`,
        [name, status, key, error, ageMinutes]);
      ids.push(r!.id);
      return r!.id;
    };
    try {
      const oldest = await job('autopilot-global-maintenance', 'failed', null, 'first', 30);
      const middle = await job('autopilot-global-maintenance', 'dead', null, 'second', 20);
      const newest = await job('autopilot-global-maintenance', 'completed', null, null, 10);
      await job('autopilot-global-maintenance', 'waiting', null, null, 0);
      await job('smoke-p6-g5-other', 'completed', null, null, 1);
      const out = await engine.readGlobalMaintenanceDeaths({ deaths: 2 });
      expect(out.recent).toEqual([{ id: newest, status: 'completed', error_text: null }, { id: middle, status: 'dead', error_text: 'second' }]);
      expect(out.recent.some((r) => r.id === oldest)).toBe(false);
      // Patterns: two newest children both died at the timeout. Synthesize: its newest child completed.
      await job('subagent', 'dead', 'dream:patterns:smoke-p6-g5-1', 'timeout exceeded', 5);
      await job('subagent', 'dead', 'dream:patterns:smoke-p6-g5-2', 'timeout exceeded', 4);
      await job('subagent', 'dead', 'dream:synth:smoke-p6-g5-1', 'timeout exceeded', 6);
      await job('subagent', 'completed', 'dream:synth:smoke-p6-g5-2', null, 3);
      const after = await engine.readGlobalMaintenanceDeaths({ deaths: 2 });
      expect(after.child_timeouts.map((c) => [c.phase, c.deaths])).toEqual([['patterns', 2]]);
      expect(typeof after.child_timeouts[0]!.last_at).toBe('string');
      expect((await engine.readGlobalMaintenanceDeaths({ deaths: 3 })).child_timeouts).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE id = ANY($1::int[])`, [ids]);
    }
  },
// end smoke: readGlobalMaintenanceDeaths
// smoke: readHeldHitRows
  readHeldHitRows: async () => {
    // No hits reads back the single summary row (no record, could_affect 0); a current-incarnation hold on a page returns its record, the page revision, and counts as could-affect.
    const src = 'smoke-p6-g5-held-hits';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const query = { pageIds: [String(fundAPageId)], sourceIds: [src], types: [] as string[], patterns: [] as string[] };
      const empty = await engine.readHeldHitRows(query);
      expect(empty).toHaveLength(1);
      expect(empty[0]).toMatchObject({ record: null, revision: null });
      expect(Number(empty[0]!.could_affect)).toBe(0);
      const inc = (await engine.executeRaw<{ inc: string }>(`SELECT incarnation::text AS inc FROM sources WHERE id = $1`, [src]))[0]!.inc;
      await engine.executeRaw(`INSERT INTO op_checkpoints(op, fingerprint, completed_keys) VALUES ('sync-hold', 'smoke-p6-g5-held-hit', $1::jsonb)`, [
        JSON.stringify([{ source_id: src, incarnation: inc, page_id: String(fundAPageId), path: 'smoke-p6-g5/held.md', code: 'smoke' }])]);
      const rows = await engine.readHeldHitRows<{ path: string; code: string }>(query);
      expect(rows).toHaveLength(2);
      expect(rows[0]!.record).toMatchObject({ path: 'smoke-p6-g5/held.md', code: 'smoke' });
      expect(typeof rows[0]!.revision).toBe('string');
      expect(rows[1]!.record).toBeNull();
      expect(Number(rows[1]!.could_affect)).toBe(1);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE fingerprint LIKE 'smoke-p6-g5-held-hit%'`);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: readHeldHitRows
// smoke: readIgnoredPrivacyLabelCounts
  readIgnoredPrivacyLabelCounts: async () => {
    // Counts live pages whose access or confidentiality label the visibility rules ignore, by key and raw value; a recognised label is not counted, and alias values count only when aliases are not honoured.
    const src = 'smoke-p6-g2-privacy-label';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const put = async (slug: string, frontmatter: Record<string, unknown>) => {
        const page = await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'label.' }, { sourceId: src });
        await engine.executeRaw(`UPDATE pages SET frontmatter = $2::text::jsonb WHERE id = $1`, [page.id, JSON.stringify(frontmatter)]);
      };
      expect(await engine.readIgnoredPrivacyLabelCounts({ sourceIds: [src], timeoutMs: 5000 })).toEqual([]);
      await put('smoke/p6-g2/label-bogus-a', { access: 'smoke-p6-g2-bogus' });
      await put('smoke/p6-g2/label-bogus-b', { access: 'smoke-p6-g2-bogus' });
      await put('smoke/p6-g2/label-visible', { access: 'smoke-p6-g2-bogus', visibility: 'private' });
      await put('smoke/p6-g2/label-none', {});
      const rows = await engine.readIgnoredPrivacyLabelCounts({ sourceIds: [src], timeoutMs: 5000 });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ key: 'access', raw: 'smoke-p6-g2-bogus', is_string: true, pages: 2, scanned: 2, groups: 1 });
      expect(await engine.readIgnoredPrivacyLabelCounts({ sourceIds: ['smoke-p6-g2-no-such-source'], timeoutMs: 5000 })).toEqual([]);
      const all = await engine.readIgnoredPrivacyLabelCounts({ timeoutMs: 5000, honorAliases: false });
      expect(all.some((r) => r.key === 'access' && r.raw === 'smoke-p6-g2-bogus' && r.pages === 2)).toBe(true);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: readIgnoredPrivacyLabelCounts
// smoke: readLastAutopilotCycles
  readLastAutopilotCycles: async () => {
    // The newest completed full cycle and the newest completed autopilot job of any kind each answer their name, status and times.
    const q = 'smoke-p6-g1-autopilot';
    try {
      const mk = async (name: string, hours: number) => engine.executeRaw(
        `INSERT INTO minion_jobs (submission_authority, name, status, queue, started_at, finished_at, result)
         VALUES ('{"version":1,"kind":"application"}'::jsonb, $1, 'completed', $2, now() + $3 * interval '1 hour', now() + $3 * interval '1 hour', '{"smoke":"p6-g1"}'::jsonb)`, [name, q, hours]);
      await mk('autopilot-cycle', 1000);
      await mk('autopilot-smoke-p6-g1', 1001);
      const cycles: any = await engine.readLastAutopilotCycles();
      expect(cycles.full).toMatchObject({ name: 'autopilot-cycle', status: 'completed' });
      expect(cycles.targeted).toMatchObject({ name: 'autopilot-smoke-p6-g1', status: 'completed' });
      expect(new Date(cycles.targeted.finished_at).getTime()).toBeGreaterThan(new Date(cycles.full.finished_at).getTime());
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [q]);
    }
  },
// end smoke: readLastAutopilotCycles
// smoke: readLastCompletedJobAt
  readLastCompletedJobAt: async () => {
    // The last-completed time is the latest update time among completed jobs.
    const q = 'smoke-p6-g1-lastdone';
    try {
      await engine.executeRaw(
        `INSERT INTO minion_jobs (submission_authority, name, status, queue, finished_at, updated_at)
         VALUES ('{"version":1,"kind":"application"}'::jsonb, 'smoke-p6-g1-lastdone-job', 'completed', $1, now() + interval '1000 hours', now() + interval '1000 hours')`, [q]);
      const at = await engine.readLastCompletedJobAt();
      expect(at).not.toBeNull();
      const wait = new Date(at as any).getTime() - Date.now();
      expect(wait).toBeGreaterThan(999 * 3600000);
      expect(wait).toBeLessThan(1001 * 3600000);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [q]);
    }
  },
// end smoke: readLastCompletedJobAt
// smoke: readLastFailedGlobalMaintenanceJob
  readLastFailedGlobalMaintenanceJob: async () => {
    // Returns the newest maintenance job that failed, died or was cancelled after `since` with the failure count; a completed job or one before `since` is ignored, and no match gives null.
    const ids: number[] = [];
    const job = async (status: string, finishedAt: string): Promise<number> => {
      const [r] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO minion_jobs(name, status, error_text, finished_at, submission_authority)
         VALUES ('autopilot-global-maintenance', $1, $1 || ' text', $2::timestamptz, '{"version":1,"kind":"application"}'::jsonb) RETURNING id`,
        [status, finishedAt]);
      ids.push(r!.id);
      return r!.id;
    };
    try {
      expect(await engine.readLastFailedGlobalMaintenanceJob(null)).toBeNull();
      await job('dead', '2020-01-01T00:00:00Z');
      const newest = await job('failed', '2020-01-02T00:00:00Z');
      await job('completed', '2020-01-03T00:00:00Z');
      const all = await engine.readLastFailedGlobalMaintenanceJob(null);
      expect(all).toMatchObject({ id: newest, status: 'failed', error_text: 'failed text', total: 2 });
      expect(new Date(all!.since!).toISOString()).toBe('2020-01-01T00:00:00.000Z');
      const recent = await engine.readLastFailedGlobalMaintenanceJob('2020-01-01T12:00:00Z');
      expect(recent).toMatchObject({ id: newest, total: 1 });
      expect(await engine.readLastFailedGlobalMaintenanceJob('2020-06-01T00:00:00Z')).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE id = ANY($1::int[])`, [ids]);
    }
  },
// end smoke: readLastFailedGlobalMaintenanceJob
// smoke: readLegacyJobAuthority
  readLegacyJobAuthority: async () => {
    // Reports live jobs whose authority is not exactly the application authority (SQL NULL told from JSONB null), the first active job ids, and finished keyed jobs with SQL NULL authority by status.
    const ids: number[] = [];
    const app = '{"version":1,"kind":"application"}';
    const job = async (status: string, authoritySql: string, key: string | null): Promise<number> => {
      const [r] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO minion_jobs(name, status, idempotency_key, submission_authority, attempts_started) VALUES ('smoke-p6-g5-legacy', $1, $2, $3::jsonb, 1) RETURNING id`,
        [status, key, app]);
      const id = r!.id;
      ids.push(id);
      // The queue-protocol trigger refuses a NULL authority at insert, so a legacy row is made by rewriting the authority afterwards.
      if (authoritySql !== app) await engine.executeRaw(`UPDATE minion_jobs SET submission_authority = ${authoritySql} WHERE id = $1`, [id]);
      return id;
    };
    try {
      const before = await engine.readLegacyJobAuthority();
      const legacyNull = await job('waiting', 'NULL', null);
      const jsonNull = await job('delayed', `'null'::jsonb`, null);
      const exact = await job('waiting', `'${app}'::jsonb`, null);
      const active = await job('active', `'${app}'::jsonb`, null);
      await job('completed', 'NULL', 'smoke-p6-g5-legacy-key-1');
      await job('completed', 'NULL', 'smoke-p6-g5-legacy-key-2');
      await job('dead', 'NULL', 'smoke-p6-g5-legacy-key-3');
      await job('completed', 'NULL', null);
      await job('completed', `'${app}'::jsonb`, 'smoke-p6-g5-legacy-key-4');
      const after = await engine.readLegacyJobAuthority();
      const liveMine = after.live.filter((r) => ids.includes(r.id));
      expect(liveMine.map((r) => [r.id, r.status, r.legacy_authority_is_null])).toEqual([[legacyNull, 'waiting', true], [jsonNull, 'delayed', false]]);
      expect(liveMine.some((r) => r.id === exact || r.id === active)).toBe(false);
      expect(after.live).toHaveLength(before.live.length + 2);
      expect(after.active_ids.includes(active) || after.active_ids.length === 10).toBe(true);
      const count = (r: typeof before, status: string) => r.terminal_keyed.find((t) => t.status === status)?.count ?? 0;
      expect(count(after, 'completed')).toBe(count(before, 'completed') + 2);
      expect(count(after, 'dead')).toBe(count(before, 'dead') + 1);
      expect(count(after, 'failed')).toBe(count(before, 'failed'));
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE id = ANY($1::int[])`, [ids]);
    }
  },
// end smoke: readLegacyJobAuthority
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
// smoke: readLoopFactState
  readLoopFactState: async () => {
    // Returns the loop, its fact (expired_at as ISO) and whether another open loop shares that fact; a missing loop gives nulls and a factless loop gives a null fact.
    const src = 'smoke-p6-g3-loopfact';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    const loop = async (key: string, factId: number | null) => (await engine.executeRaw<{ id: number }>(
      `INSERT INTO open_loops(source_id, dedup_key, loop_type, summary, detector, fact_id) VALUES ($1, $2, 'decision_pending', 'smoke', 'manual', $3) RETURNING id`,
      [src, key, factId]))[0]!.id;
    try {
      const shared = await engine.insertFact({ fact: 'smoke-p6-g3 shared loop fact', source: 'smoke-p6-g3', entity_slug: 'smoke-p6-g3/e' }, { source_id: src });
      const solo = await engine.insertFact({ fact: 'smoke-p6-g3 solo loop fact', source: 'smoke-p6-g3', entity_slug: 'smoke-p6-g3/e' }, { source_id: src });
      await engine.executeRaw(`UPDATE facts SET expired_at = '2026-01-02T03:04:05Z' WHERE id = $1`, [solo.id]);
      const l1 = await loop('k1', shared.id);
      const l2 = await loop('k2', shared.id);
      const l3 = await loop('k3', solo.id);
      const l4 = await loop('k4', null);
      const s1 = await engine.readLoopFactState(l1);
      expect(s1.shared).toBe(true);
      expect(s1.loop).toMatchObject({ id: Number(l1), source_id: src, status: 'open', fact_id: shared.id });
      expect(s1.fact).toMatchObject({ id: shared.id, source_id: src, expired_at: null, fact: 'smoke-p6-g3 shared loop fact' });
      const s3 = await engine.readLoopFactState(l3, { lock: true });
      expect(s3.shared).toBe(false);
      expect(s3.fact!.expired_at).toBe('2026-01-02T03:04:05.000Z');
      expect(l2).not.toBe(l1);
      expect(await engine.readLoopFactState(l4)).toEqual({ loop: { id: Number(l4), source_id: src, status: 'open', fact_id: null }, fact: null, shared: false });
      expect(await engine.readLoopFactState(2147483000)).toEqual({ loop: null, fact: null, shared: false });
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: readLoopFactState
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
// smoke: readPageCompiledTruths
  readPageCompiledTruths: async () => {
    // Returns the compiled text of the pages asked for by id and nothing for an unknown id; an empty id list returns an empty list, and a deadline does not change the answer.
    const src = 'smoke-p6-g2-compiled';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const page = await engine.putPage('smoke/p6-g2/compiled', { type: 'note', title: 'Compiled', compiled_truth: 'smoke compiled text.' }, { sourceId: src });
      expect(await engine.readPageCompiledTruths([])).toEqual([]);
      expect(await engine.readPageCompiledTruths([page.id, 987_654_321])).toEqual([{ id: page.id, body: 'smoke compiled text.' }]);
      expect(await engine.readPageCompiledTruths([page.id], 5000)).toEqual([{ id: page.id, body: 'smoke compiled text.' }]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: readPageCompiledTruths
// smoke: readPageInlineBody
  readPageInlineBody: async () => {
    // Returns the page's id, compiled truth, timeline and body_storage by id, null columns for a segmented body, and null when no page has the id.
    const slugs = ['smoke-p6-g3/inline-body', 'smoke-p6-g3/inline-body-seg'];
    try {
      const inline = await engine.putPage(slugs[0]!, { type: 'note', title: 'Smoke inline body', compiled_truth: 'inline truth text' });
      const seg = await engine.putPage(slugs[1]!, { type: 'note', title: 'Smoke segmented body', compiled_truth: 'to be segmented' });
      await engine.executeRaw(`UPDATE pages SET body_storage = 'segmented', compiled_truth = NULL, timeline = NULL, body_bytes = 15, body_generation = 1 WHERE id = $1`, [seg.id]);
      const got = await engine.readPageInlineBody(inline.id);
      expect(got).toMatchObject({ id: inline.id, compiled_truth: 'inline truth text', body_storage: 'inline' });
      expect(typeof got!.timeline).toBe('string');
      expect(await engine.readPageInlineBody(seg.id)).toEqual({ id: seg.id, compiled_truth: null, timeline: null, body_storage: 'segmented' });
      expect(await engine.readPageInlineBody(2147483000)).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE slug = ANY($1::text[])`, [slugs]);
    }
  },
// end smoke: readPageInlineBody
// smoke: readPageRevisions
  readPageRevisions: async () => {
    // Reads the id, slug and knowledge revision of the named pages; an unknown id and an empty list read nothing.
    const src = 'smoke-p6-g2-page-revisions';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const a = await engine.putPage('smoke/p6-g2/rev-a', { type: 'note', title: 'A', compiled_truth: 'a.' }, { sourceId: src });
      const b = await engine.putPage('smoke/p6-g2/rev-b', { type: 'note', title: 'B', compiled_truth: 'b.' }, { sourceId: src });
      const rows = (await engine.readPageRevisions([b.id, a.id, 987_654_321])).sort((x, y) => x.id - y.id);
      expect(rows.map((r) => ({ id: r.id, slug: r.slug }))).toEqual([{ id: a.id, slug: 'smoke/p6-g2/rev-a' }, { id: b.id, slug: 'smoke/p6-g2/rev-b' }]);
      expect(rows[0]!.knowledge_revision).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-/);
      expect(rows[0]!.knowledge_revision).not.toBe(rows[1]!.knowledge_revision);
      const [stored] = await engine.executeRaw<{ revision: string }>(`SELECT knowledge_revision::text AS revision FROM pages WHERE id = $1`, [a.id]);
      expect(String(rows[0]!.knowledge_revision)).toBe(stored!.revision);
      expect(await engine.readPageRevisions([])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: readPageRevisions
// smoke: readPageVersionRow
  readPageVersionRow: async () => {
    // Reads the whole page_versions row of a version of the named page; the same id under another page, and an id no row holds, read null.
    const src = 'smoke-p6-g6-src-rpv';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const page = await engine.putPage('smoke-p6-g6/rpv-page', { type: 'note', title: 'Versioned', compiled_truth: 'versioned body.' }, { sourceId: src });
      const other = await engine.putPage('smoke-p6-g6/rpv-other', { type: 'note', title: 'Other', compiled_truth: 'other body.' }, { sourceId: src });
      const version = await engine.createVersion('smoke-p6-g6/rpv-page', { sourceId: src });
      const row = await engine.readPageVersionRow(Number(version.id), page.id);
      expect(row).not.toBeNull();
      expect([Number(row!.id), Number(row!.page_id), row!.compiled_truth]).toEqual([Number(version.id), page.id, 'versioned body.']);
      expect(row!.title).toBe('Versioned');
      expect(await engine.readPageVersionRow(Number(version.id), other.id)).toBeNull();
      expect(await engine.readPageVersionRow(Number(version.id) + 1000000, page.id)).toBeNull();
    } finally {
      await engine.executeRaw('DELETE FROM page_versions WHERE page_id IN (SELECT id FROM pages WHERE source_id = $1)', [src]);
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: readPageVersionRow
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
// smoke: readQueuedPageChars
  readQueuedPageChars: async () => {
    // The average body length of the pages that waiting jobs of a name point at; no matching job answers null.
    const q = 'smoke-p6-g1-chars';
    const name = 'smoke-p6-g1-chars-job';
    const src = 'smoke-p6-g1-chars-src';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      await engine.executeRaw(`INSERT INTO pages(source_id, slug, type, title, compiled_truth) VALUES ($1, 'smoke-p6-g1/chars-a', 'note', 't', repeat('x', 100)), ($1, 'smoke-p6-g1/chars-b', 'note', 't', repeat('x', 300))`, [src]);
      const mk = async (slug: string) => engine.executeRaw(
        `INSERT INTO minion_jobs (submission_authority, name, status, queue, data) VALUES ('{"version":1,"kind":"application"}'::jsonb, $1, 'waiting', $2, jsonb_build_object('slug', $3::text, 'sourceId', $4::text))`, [name, q, slug, src]);
      expect(await engine.readQueuedPageChars({ name, queue: q, maxChars: 1000 })).toBeNull();
      await mk('smoke-p6-g1/chars-a');
      expect(await engine.readQueuedPageChars({ name, queue: q, maxChars: 1000 })).toBe(100);
      await mk('smoke-p6-g1/chars-b');
      expect(await engine.readQueuedPageChars({ name, queue: q, maxChars: 1000 })).toBe(200);
      expect(await engine.readQueuedPageChars({ name: 'smoke-p6-g1-chars-none', queue: q, maxChars: 1000 })).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [q]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: readQueuedPageChars
// smoke: readQueuedSpendRows
  readQueuedSpendRows: async () => {
    // Groups queued jobs by name and spend basis (recorded kind, legacy_default by key prefix, else unrecorded) and lists spend-authorized waiting jobs older than waitMs.
    const ids: number[] = [];
    const job = async (status: string, key: string | null, spend: object | null, ageMs: number): Promise<number> => {
      const [r] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO minion_jobs(name, status, idempotency_key, spend_authorization, submission_authority, updated_at)
         VALUES ('smoke-p6-g5-spend', $1, $2, $3::jsonb, '{"version":1,"kind":"application"}'::jsonb, now() - ($4::double precision * interval '1 millisecond')) RETURNING id`,
        [status, key, spend === null ? null : JSON.stringify(spend), ageMs]);
      ids.push(r!.id);
      return r!.id;
    };
    const spec: { legacyPrefixes: Record<string, readonly string[]>; waitMs: number } = { legacyPrefixes: { 'smoke-p6-g5-spend': ['smoke-p6-g5-pre:'] }, waitMs: 60_000 };
    const mineBasis = async (s: typeof spec) => (await engine.readQueuedSpendRows(s)).by_basis.filter((r) => r.name === 'smoke-p6-g5-spend');
    try {
      expect(await mineBasis(spec)).toEqual([]);
      await job('waiting', 'smoke-p6-g5-pre:a', null, 0);
      await job('delayed', 'smoke-p6-g5-pre:b', null, 0);
      await job('waiting', 'smoke-p6-g5-nopre:c', null, 0);
      await job('paused', null, null, 0);
      const stale = await job('waiting', null, { kind: 'owner' }, 120_000);
      const fresh = await job('waiting', null, { kind: 'owner' }, 0);
      await job('active', 'smoke-p6-g5-pre:d', null, 0);
      await job('completed', 'smoke-p6-g5-pre:e', null, 0);
      expect(await mineBasis(spec)).toEqual([
        { name: 'smoke-p6-g5-spend', basis: 'legacy_default', n: 2 },
        { name: 'smoke-p6-g5-spend', basis: 'owner', n: 2 },
        { name: 'smoke-p6-g5-spend', basis: 'unrecorded', n: 2 },
      ]);
      const out = await engine.readQueuedSpendRows(spec);
      expect(out.waiting_ids.filter((id) => ids.includes(id))).toEqual([stale]);
      expect((await engine.readQueuedSpendRows({ ...spec, waitMs: 0 })).waiting_ids.filter((id) => ids.includes(id))).toEqual([stale, fresh]);
      expect(await mineBasis({ ...spec, legacyPrefixes: {} })).toEqual([
        { name: 'smoke-p6-g5-spend', basis: 'owner', n: 2 },
        { name: 'smoke-p6-g5-spend', basis: 'unrecorded', n: 4 },
      ]);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE id = ANY($1::int[])`, [ids]);
    }
  },
// end smoke: readQueuedSpendRows
// smoke: readSoftDeletedAliasCounts
  readSoftDeletedAliasCounts: async () => {
    // The counts are the slug redirects and page aliases that point at a soft-deleted page; the same aliases to a live page do not count.
    const src = 'smoke-p6-g1-aliases';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const before = await engine.readSoftDeletedAliasCounts();
      await engine.executeRaw(`INSERT INTO pages(source_id, slug, type, title, compiled_truth) VALUES ($1, 'smoke-p6-g1/alias-target', 'note', 't', 'x')`, [src]);
      await engine.executeRaw(`INSERT INTO slug_aliases(source_id, alias_slug, canonical_slug) VALUES ($1, 'smoke-p6-g1/alias-old', 'smoke-p6-g1/alias-target')`, [src]);
      await engine.executeRaw(`INSERT INTO page_aliases(source_id, alias_norm, slug) VALUES ($1, 'smoke-p6-g1-alias', 'smoke-p6-g1/alias-target')`, [src]);
      expect(await engine.readSoftDeletedAliasCounts()).toEqual(before);
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE source_id = $1`, [src]);
      expect(await engine.readSoftDeletedAliasCounts()).toEqual({ slug_redirects: before.slug_redirects + 1, page_aliases: before.page_aliases + 1 });
    } finally {
      await engine.executeRaw(`DELETE FROM slug_aliases WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM page_aliases WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: readSoftDeletedAliasCounts
// smoke: readSourceJobCounts
  readSourceJobCounts: async () => {
    // Per source, sync and embed-backfill jobs report recent failures, queue depth and backfill activity; a source with no such job is absent.
    const q = 'smoke-p6-g1-srcjobs';
    const src = 'smoke-p6-g1-srcjobs-src';
    try {
      const mk = async (name: string, status: string) => engine.executeRaw(
        `INSERT INTO minion_jobs (submission_authority, name, status, queue, data, lock_token, lock_until)
         VALUES ('{"version":1,"kind":"application"}'::jsonb, $1, $2, $3, jsonb_build_object('sourceId', $4::text), CASE WHEN $2 = 'active' THEN 'tok' END, CASE WHEN $2 = 'active' THEN now() + interval '1 minute' END)`, [name, status, q, src]);
      const mine = async (secs: number) => (await engine.readSourceJobCounts(secs)).filter((r) => r.source_id === src);
      expect(await mine(600)).toEqual([]);
      await mk('sync', 'failed'); await mk('embed-backfill', 'waiting'); await mk('embed-backfill', 'active'); await mk('embed-backfill', 'completed');
      const rows = await mine(600);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ source_id: src, failed_24h: 1, backfill_active: 1, backfill_queued: 1 });
      expect(Number(rows[0].queue_depth)).toBeGreaterThanOrEqual(1);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [q]);
    }
  },
// end smoke: readSourceJobCounts
// smoke: readSourceRequestById
  readSourceRequestById: async () => {
    // Reads one journal request row by source and journal id (SELECT *), and gives null for another source's id or an unknown id; an id that is not a uuid refuses.
    const [src, other] = ['smoke-p6-g3-reqid', 'smoke-p6-g3-reqid-other'];
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
    try {
      const [row] = await engine.executeRaw<{ id: string; request_id: string }>(
        `INSERT INTO persistence_requests(principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation)
           SELECT 'local_cli', 'smoke', gen_random_uuid(), 'put_page', id, incarnation, 'smoke-p6-g3/reqid', 'digest-1', '{}'::jsonb, 0, 0 FROM sources WHERE id = $1
           RETURNING id::text AS id, request_id::text AS request_id`, [src]);
      const found = await engine.readSourceRequestById<{ id: string; request_id: string; source_id: string; slug: string; operation: string; digest: string }>(src, row!.id);
      expect(found).toMatchObject({ id: row!.id, request_id: row!.request_id, source_id: src, slug: 'smoke-p6-g3/reqid', operation: 'put_page', digest: 'digest-1' });
      expect(await engine.readSourceRequestById(other, row!.id)).toBeNull();
      expect(await engine.readSourceRequestById(src, '00000000-0000-4000-8000-000000000000')).toBeNull();
      await expect(engine.readSourceRequestById(src, 'smoke-not-a-uuid')).rejects.toThrow();
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_requests WHERE source_id IN ($1, $2)`, [src, other]);
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [src, other]);
    }
  },
// end smoke: readSourceRequestById
// smoke: readTakeRowTrust
  readTakeRowTrust: async () => {
    // Returns the take at a page's row number with its id, claim and stored tier; another row, another page or an unknown page gives null.
    const slug = 'smoke-p6-g5/take-trust';
    try {
      const page = await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'smoke body' });
      await engine.addTakesBatch([{ page_id: page.id, row_num: 4, claim: 'smoke-p6-g5 trusted claim', kind: 'take', holder: 'world' }]);
      const take = (await engine.executeRaw<{ id: number; trust_tier: string }>(`SELECT id, trust_tier FROM takes WHERE page_id = $1 AND row_num = 4`, [page.id]))[0]!;
      expect(await engine.readTakeRowTrust(page.id, 4)).toEqual({ id: Number(take.id), claim: 'smoke-p6-g5 trusted claim', trust_tier: take.trust_tier });
      await engine.executeRaw(`UPDATE takes SET trust_tier = 'external_untrusted' WHERE id = $1`, [take.id]);
      expect((await engine.readTakeRowTrust(page.id, 4))!.trust_tier).toBe('external_untrusted');
      expect(await engine.readTakeRowTrust(page.id, 5)).toBeNull();
      expect(await engine.readTakeRowTrust(999_999_999, 4)).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE slug = $1`, [slug]);
    }
  },
// end smoke: readTakeRowTrust
// smoke: readTerminalFailureGroups
  readTerminalFailureGroups: async () => {
    // Terminal failures are grouped by state, code and operation with window counts, plus one source-total row; a source with none reports nothing.
    const src = 'smoke-p6-g1-termgroups';
    let wt = '';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const inc = (await engine.executeRaw<{ incarnation: string }>(`SELECT incarnation::text AS incarnation FROM sources WHERE id = $1`, [src]))[0].incarnation;
      wt = (await engine.executeRaw<{ id: string }>(`INSERT INTO persistence_worktrees DEFAULT VALUES RETURNING id`))[0].id;
      const query = { spanDays: 7, windowDays: 7, sourceIds: [src] };
      expect(await engine.readTerminalFailureGroups(query)).toEqual([]);
      await engine.executeRaw(
        `INSERT INTO persistence_requests(principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, worktree_id, digest, authority, intent_bytes, terminal_reservation, state, intent, error_code)
         VALUES ('application', 'smoke-p6-g1', gen_random_uuid(), 'put_page', $1, $2, 'smoke-p6-g1/group', $3, 'smoke-p6-g1-digest', '{}'::jsonb, 10, 100, 'failed', '{}'::jsonb, 'storage_error')`, [src, inc, wt]);
      const rows: any[] = await engine.readTerminalFailureGroups(query);
      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatchObject({ set: 0, state: 'failed', error_code: 'storage_error', operation: 'put_page', resolved: false, rows: 1, in_window: 1, n_24h: 1, distinct_slugs: 1, distinct_intents: 1 });
      expect(rows[1]).toMatchObject({ set: 1, rows: 1 });
      expect(await engine.readTerminalFailureGroups({ ...query, sourceIds: ['smoke-p6-g1-termgroups-none'] })).toEqual([]);
    } finally {
      if (wt) {
        await engine.executeRaw(`DELETE FROM persistence_requests WHERE worktree_id = $1`, [wt]);
        await engine.executeRaw(`DELETE FROM persistence_worktrees WHERE id = $1`, [wt]);
      }
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: readTerminalFailureGroups
// smoke: readTombstoneWindow
  readTombstoneWindow: async () => {
    // A tombstone's recovery window ends at its delete plus the hours (UTC, to the second) and says whether that passed; a live or missing page is null.
    const src = 'smoke-p6-g6-src-rtw';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const page = await engine.putPage('smoke-p6-g6/rtw', { type: 'note', title: 'Rtw', compiled_truth: 'c.' }, { sourceId: src });
      expect(await engine.readTombstoneWindow(page.id, 24)).toBeNull();
      await engine.executeRaw(`UPDATE pages SET deleted_at = '2020-01-01T00:00:00Z' WHERE id = $1`, [page.id]);
      expect(await engine.readTombstoneWindow(page.id, 24)).toEqual({ until: '2020-01-02T00:00:00Z', past: true });
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE id = $1`, [page.id]);
      const open = (await engine.readTombstoneWindow(page.id, 100_000))!;
      expect(open.past).toBe(false);
      expect(open.until).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
      expect(await engine.readTombstoneWindow(999_999_999, 24)).toBeNull();
    } finally {
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: readTombstoneWindow
// smoke: readTrustAllowRule
  readTrustAllowRule: async () => {
    // Reads one allow rule by id as stored, whether active or removed, and returns null for an unknown id.
    const src = 'smoke-p6-g3-allow';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const [inserted] = await engine.executeRaw<{ id: string | number }>(
        `INSERT INTO trust_allow_rules(source_id, uri_prefix, reason_family, created_by, reason) VALUES ($1, 'https://smoke.example/', 'override', 'smoke-owner', 'smoke reason') RETURNING id`, [src]);
      const id = Number(inserted!.id);
      const active = await engine.readTrustAllowRule(id);
      expect(active).toMatchObject({ source_id: src, uri_prefix: 'https://smoke.example/', reason_family: 'override', created_by: 'smoke-owner', reason: 'smoke reason', removed_at: null, removed_by: null });
      expect(Number(active!.id)).toBe(id);
      await engine.executeRaw(`UPDATE trust_allow_rules SET removed_at = now(), removed_by = 'smoke-remover' WHERE id = $1`, [id]);
      const removed = await engine.readTrustAllowRule(id);
      expect(removed).toMatchObject({ source_id: src, removed_by: 'smoke-remover' });
      expect(removed!.removed_at).not.toBeNull();
      expect(await engine.readTrustAllowRule(-1)).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM trust_allow_rules WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: readTrustAllowRule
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
// smoke: readWaitingQueueDepths
  readWaitingQueueDepths: async () => {
    // Each queue with waiting jobs reports its depth and the age in seconds of its oldest waiting job; other statuses do not count.
    const q = 'smoke-p6-g1-depth';
    try {
      const mk = async (status: string, age: string) => engine.executeRaw(
        `INSERT INTO minion_jobs (submission_authority, name, status, queue, created_at) VALUES ('{"version":1,"kind":"application"}'::jsonb, 'smoke-p6-g1-depth-job', $1, $2, now() - $3::interval)`, [status, q, age]);
      const mine = async () => (await engine.readWaitingQueueDepths()).filter((r) => r.queue === q);
      expect(await mine()).toEqual([]);
      await mk('waiting', '200 seconds'); await mk('waiting', '10 seconds'); await mk('completed', '1000 seconds'); await mk('failed', '1000 seconds');
      const rows = await mine();
      expect(rows).toHaveLength(1);
      expect(Number(rows[0].depth)).toBe(2);
      expect(Number(rows[0].oldest_waiting_age_seconds)).toBeGreaterThanOrEqual(199);
      expect(Number(rows[0].oldest_waiting_age_seconds)).toBeLessThan(260);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [q]);
    }
  },
// end smoke: readWaitingQueueDepths
// smoke: readWaitingScopeState
  readWaitingScopeState: async () => {
    // A job's scope state counts the waiting jobs in its source scope, and names itself live with its age in minutes only while it is active with a live lease.
    const q = 'smoke-p6-g1-scope';
    const name = 'smoke-p6-g1-scope-job';
    try {
      const mk = async (status: string, data: string, lease: string) => Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO minion_jobs (submission_authority, name, status, queue, data, lock_token, lock_until, started_at)
         VALUES ('{"version":1,"kind":"application"}'::jsonb, $1, $2, $3, $4::jsonb, CASE WHEN $2 = 'active' THEN 'tok' END, CASE WHEN $2 = 'active' THEN now() + $5::interval END, CASE WHEN $2 = 'active' THEN now() - interval '3 minutes' END) RETURNING id`,
        [name, status, q, data, lease]))[0].id);
      const w1 = await mk('waiting', '{"sourceId":"smoke-p6-g1-s1"}', '0 seconds');
      await mk('waiting', '{"source_id":"smoke-p6-g1-s1"}', '0 seconds');
      await mk('waiting', '{"sourceId":"smoke-p6-g1-s2"}', '0 seconds');
      const live = await mk('active', '{"sourceId":"smoke-p6-g1-s1"}', '1 minute');
      const expired = await mk('active', '{"sourceId":"smoke-p6-g1-s1"}', '-1 minute');
      expect(await engine.readWaitingScopeState({ name, queue: q, jobId: w1 })).toEqual({ waiting: 2, live_id: null, age_min: null });
      expect(await engine.readWaitingScopeState({ name, queue: q, jobId: live })).toEqual({ waiting: 2, live_id: live, age_min: 3 });
      expect(await engine.readWaitingScopeState({ name, queue: q, jobId: expired })).toEqual({ waiting: 2, live_id: null, age_min: null });
      expect(await engine.readWaitingScopeState({ name: 'smoke-p6-g1-scope-none', queue: q, jobId: w1 })).toEqual({ waiting: 0, live_id: null, age_min: null });
      expect(await engine.readWaitingScopeState({ name, queue: q, jobId: 2147483000 })).toEqual({ waiting: 0, live_id: null, age_min: null });
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [q]);
    }
  },
// end smoke: readWaitingScopeState
// smoke: recordAtomGenerationBump
  recordAtomGenerationBump: async () => {
    // Starts a page's atom generation at 1 and increments it on each bump, stores the kept content and its generation, and drops the extraction state and the managed-atoms runs of every other content while the kept content's (and other pages') are left.
    const src = 'smoke-p6-g6-src-agb';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const page = await engine.putPage('smoke-p6-g6/agb-page', { type: 'note', title: 'Origin', compiled_truth: 'origin body.' }, { sourceId: src });
      const twin = await engine.putPage('smoke-p6-g6/agb-twin', { type: 'note', title: 'Twin', compiled_truth: 'twin body.' }, { sourceId: src });
      const [{ incarnation }] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation::text AS incarnation FROM sources WHERE id = $1', [src]);
      const state = (pageId: number, hash: string) => engine.executeRaw(
        'INSERT INTO extract_atoms_page_state (source_incarnation, page_id, content_hash) VALUES ($1::uuid, $2, $3)', [incarnation, pageId, hash]);
      const run = (pageId: number, hash: string) => engine.executeRaw(
        `INSERT INTO op_checkpoints (op, fingerprint, completed_keys) VALUES ('managed-atoms', $1, $2::text::jsonb)`,
        [`smoke-p6-g6-run-${pageId}-${hash}`, JSON.stringify([{ sourceId: src, kind: 'page', pageId: String(pageId), contentHash: hash }])]);
      await state(page.id, 'smoke-p6-g6-keep');
      await state(page.id, 'smoke-p6-g6-drop');
      await state(twin.id, 'smoke-p6-g6-drop');
      await run(page.id, 'smoke-p6-g6-keep');
      await run(page.id, 'smoke-p6-g6-drop');
      await run(twin.id, 'smoke-p6-g6-drop');
      await engine.recordAtomGenerationBump(src, incarnation, page.id, 'smoke-p6-g6-keep', 4);
      expect(await engine.readAtomGeneration(page.id, 'smoke-p6-g6-keep')).toBe(4);
      expect(await engine.readAtomGeneration(page.id, 'smoke-p6-g6-drop')).toBe(1);
      const states = await engine.executeRaw<{ page_id: number; content_hash: string }>(
        'SELECT page_id, content_hash FROM extract_atoms_page_state WHERE source_incarnation = $1::uuid ORDER BY page_id, content_hash', [incarnation]);
      expect(states.map((r) => [r.page_id, r.content_hash])).toEqual([[page.id, 'smoke-p6-g6-keep'], [twin.id, 'smoke-p6-g6-drop']]);
      const runs = await engine.executeRaw<{ fingerprint: string }>(`SELECT fingerprint FROM op_checkpoints WHERE op = 'managed-atoms' AND fingerprint LIKE 'smoke-p6-g6-run-%' ORDER BY fingerprint`);
      expect(runs.map((r) => r.fingerprint).sort()).toEqual([`smoke-p6-g6-run-${page.id}-smoke-p6-g6-keep`, `smoke-p6-g6-run-${twin.id}-smoke-p6-g6-drop`].sort());
      await engine.recordAtomGenerationBump(src, incarnation, page.id, null, null);
      expect(await engine.readAtomGeneration(page.id, 'smoke-p6-g6-anything')).toBe(2);
      expect(await engine.executeRaw('SELECT 1 FROM extract_atoms_page_state WHERE source_incarnation = $1::uuid AND page_id = $2', [incarnation, page.id])).toEqual([]);
      expect((await engine.executeRaw(`SELECT 1 FROM op_checkpoints WHERE op = 'managed-atoms' AND fingerprint LIKE $1`, [`smoke-p6-g6-run-${page.id}-%`])).length).toBe(0);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = 'managed-atoms' AND fingerprint LIKE 'smoke-p6-g6-run-%'`);
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = 'managed-atoms-generation' AND fingerprint IN (SELECT id::text FROM pages WHERE source_id = $1)`, [src]);
      await engine.executeRaw('DELETE FROM extract_atoms_page_state WHERE page_id IN (SELECT id FROM pages WHERE source_id = $1)', [src]);
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: recordAtomGenerationBump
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
// smoke: replaceSearchVectorTriggerFunction
  replaceSearchVectorTriggerFunction: async () => {
    // Recreates the pages or chunks keyword trigger function under the given language and nothing else: the definition carries the new language and the hardened search_path, and rebuilding it under the original language restores the original definition exactly.
    const defOf = async (fn: string) => (await engine.executeRaw<{ d: string }>(`SELECT pg_get_functiondef(p.oid) AS d FROM pg_proc p WHERE p.proname = $1`, [fn])).map((r) => r.d);
    const targets = [['pages', 'update_page_search_vector'], ['chunks', 'update_chunk_search_vector']] as const;
    const before = new Map<string, string[]>();
    for (const [, fn] of targets) before.set(fn, await defOf(fn));
    const lang = (fn: string) => /to_tsvector\('([a-z_]+)'/.exec(before.get(fn)![0]!)?.[1];
    try {
      for (const [target, fn] of targets) {
        expect(before.get(fn)).toHaveLength(1);
        expect(lang(fn)).toBeTruthy();
        const other = lang(fn) === 'simple' ? 'english' : 'simple';
        await engine.replaceSearchVectorTriggerFunction(target, other);
        const swapped = await defOf(fn);
        expect(swapped).toHaveLength(1);
        expect(swapped[0]).toContain(`to_tsvector('${other}'`);
        expect(swapped[0]).not.toContain(`to_tsvector('${lang(fn)}'`);
        expect(swapped[0]).toMatch(/SET search_path TO 'pg_catalog', 'public', 'pg_temp'/);
        await engine.replaceSearchVectorTriggerFunction(target, lang(fn)!);
        expect(await defOf(fn)).toEqual(before.get(fn)!);
      }
    } finally {
      for (const [target, fn] of targets) {
        if ((await defOf(fn))[0] !== before.get(fn)![0]) await engine.replaceSearchVectorTriggerFunction(target, lang(fn)!);
      }
    }
  },
// end smoke: replaceSearchVectorTriggerFunction
// smoke: retireManagedSyncCursor
  retireManagedSyncCursor: async () => {
    // Mode 'retired' deletes an unfinished cursor of an incarnation its source no longer has and returns its pending intent (null when none); a current-incarnation cursor is kept (null).
    const src = 'smoke-p6-g5-retire-cursor';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const inc = (await engine.executeRaw<{ inc: string }>(`SELECT incarnation::text AS inc FROM sources WHERE id = $1`, [src]))[0]!.inc;
      const put = (key: string, incarnation: string, pending?: unknown) => engine.executeRaw(
        `INSERT INTO op_checkpoints(op, fingerprint, completed_keys) VALUES ('managed-sync', $1, $2::jsonb)`,
        [key, JSON.stringify([{ sourceId: src, incarnation, ...(pending ? { pending } : {}) }])]);
      const target = (key: string, incarnation: string) => ({ cursorKey: key, sourceId: src, incarnation, runId: null, requestId: null });
      const present = async (key: string) => (await engine.executeRaw(`SELECT 1 FROM op_checkpoints WHERE op = 'managed-sync' AND fingerprint = $1`, [key])).length;
      expect(await engine.retireManagedSyncCursor(target('smoke-p6-g5-rc-missing', 'x'), 'retired')).toBeNull();
      await put('smoke-p6-g5-rc-current', inc);
      expect(await engine.retireManagedSyncCursor(target('smoke-p6-g5-rc-current', inc), 'retired')).toBeNull();
      expect(await present('smoke-p6-g5-rc-current')).toBe(1);
      await put('smoke-p6-g5-rc-old', 'smoke-p6-g5-old-incarnation');
      expect(await engine.retireManagedSyncCursor(target('smoke-p6-g5-rc-old', 'smoke-p6-g5-old-incarnation'), 'retired')).toEqual({ intent: null });
      expect(await present('smoke-p6-g5-rc-old')).toBe(0);
      await put('smoke-p6-g5-rc-intent', 'smoke-p6-g5-old-incarnation', { intent: { kind: 'smoke' } });
      expect(await engine.retireManagedSyncCursor(target('smoke-p6-g5-rc-intent', 'smoke-p6-g5-old-incarnation'), 'retired')).toEqual({ intent: { kind: 'smoke' } });
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE fingerprint LIKE 'smoke-p6-g5-rc-%'`);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: retireManagedSyncCursor
// smoke: retireManagedSyncPassSlugMode
  retireManagedSyncPassSlugMode: async () => {
    // A live drain lease or a pass row that no longer qualifies changes nothing (false); a refused pass row loses its slug_mode obligation (true) once.
    const src = 'smoke-p6-g5-retire-pass';
    const lock = 'smoke-p6-g5-retire-pass-lock';
    const passId = 'smoke-p6-g5-pass';
    const reqId = '00000000-0000-4000-8000-0000000065a5';
    await engine.executeRaw(`INSERT INTO sources(id, name, config) VALUES ($1, $1, '{"slug_root_mode":"b"}'::jsonb)`, [src]);
    try {
      const inc = (await engine.executeRaw<{ inc: string }>(`SELECT incarnation::text AS inc FROM sources WHERE id = $1`, [src]))[0]!.inc;
      const key = `${src}:${inc}`;
      const target = { cursorKey: key, sourceId: src, incarnation: inc, runId: passId, requestId: reqId };
      expect(await engine.retireManagedSyncPassSlugMode(target, lock)).toBe(false);
      await engine.executeRaw(`INSERT INTO op_checkpoints(op, fingerprint, completed_keys) VALUES ('managed-sync-pass', $1, $2::jsonb)`, [
        key, JSON.stringify([{ obligations: { slug_mode: 'a' }, telemetry: { pass_id: passId } }])]);
      await engine.executeRaw(`INSERT INTO persistence_requests(principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, intent, authority, state, intent_bytes, terminal_reservation, error_code)
        VALUES ('local_cli', 'smoke-p6-g5-writer', $1::uuid, 'put_page', $2, $3::uuid, 'smoke-p6-g5/page', 'smoke-p6-g5-digest', $4::jsonb, '{}'::jsonb, 'failed', 0, 0, 'slug_root_mode_mismatch')`, [
        reqId, src, inc, JSON.stringify({ kind: 'managed_sync_checkpoint', passId })]);
      // A live lease on the source's drain lock blocks the retirement.
      await engine.executeRaw(`INSERT INTO gbrain_cycle_locks(id, holder_pid, ttl_expires_at) VALUES ($1, 1, now() + interval '1 hour')`, [lock]);
      expect(await engine.retireManagedSyncPassSlugMode(target, lock)).toBe(false);
      await engine.executeRaw(`DELETE FROM gbrain_cycle_locks WHERE id = $1`, [lock]);
      // A target naming another request does not qualify.
      expect(await engine.retireManagedSyncPassSlugMode({ ...target, requestId: '00000000-0000-4000-8000-0000000065a6' }, lock)).toBe(false);
      const obligations = async () => (await engine.executeRaw<{ slug_mode: string | null }>(`SELECT completed_keys->0->'obligations'->>'slug_mode' AS slug_mode FROM op_checkpoints WHERE op = 'managed-sync-pass' AND fingerprint = $1`, [key]))[0]!.slug_mode;
      expect(await obligations()).toBe('a');
      expect(await engine.retireManagedSyncPassSlugMode(target, lock)).toBe(true);
      expect(await obligations()).toBeNull();
      expect(await engine.retireManagedSyncPassSlugMode(target, lock)).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM gbrain_cycle_locks WHERE id = $1`, [lock]);
      await engine.executeRaw(`DELETE FROM persistence_requests WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE fingerprint LIKE 'smoke-p6-g5-retire-pass:%'`);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: retireManagedSyncPassSlugMode
// smoke: retireSupersededFact
  retireSupersededFact: async () => {
    // Expires the old fact now, links it to the new one and ends it at `until` when given; returns the rows touched, 0 for an already-expired fact or another source.
    const src = 'smoke-p6-g5-retire-fact';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const oldFact = await engine.insertFact({ fact: 'smoke-p6-g5 old claim', source: 'smoke-p6-g5', valid_from: new Date('2020-01-01T00:00:00Z') }, { source_id: src });
      const newFact = await engine.insertFact({ fact: 'smoke-p6-g5 new claim', source: 'smoke-p6-g5' }, { source_id: src });
      const read = async () => (await engine.executeRaw<{ expired: boolean; by: string | null; day: string | null }>(
        `SELECT expired_at IS NOT NULL AS expired, superseded_by::text AS by, to_char(valid_until AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day FROM facts WHERE id = $1`, [oldFact.id]))[0]!;
      expect(await engine.retireSupersededFact({ oldId: oldFact.id, sourceId: 'smoke-p6-g5-no-such-source', newId: newFact.id, until: null })).toBe(0);
      expect(await read()).toEqual({ expired: false, by: null, day: null });
      expect(await engine.retireSupersededFact({ oldId: oldFact.id, sourceId: src, newId: newFact.id, until: new Date('2021-02-03T00:00:00Z') })).toBe(1);
      expect(await read()).toEqual({ expired: true, by: String(newFact.id), day: '2021-02-03' });
      expect(await engine.retireSupersededFact({ oldId: String(oldFact.id), sourceId: src, newId: newFact.id, until: null })).toBe(0);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: retireSupersededFact
// smoke: setAccessTokenMinTrust
  setAccessTokenMinTrust: async () => {
    // Sets one token's read floor by row id and clears it with null, leaving another token alone; a tier outside the six is refused by the check constraint.
    const id = '00000000-0000-4000-8000-00000000b2a4';
    const bystander = '00000000-0000-4000-8000-00000000b2a5';
    const floor = async (token: string) => (await engine.executeRaw<{ min_trust: string | null }>(`SELECT min_trust FROM access_tokens WHERE id = $1::uuid`, [token]))[0]!.min_trust;
    try {
      await engine.executeRaw(`INSERT INTO access_tokens(id, name, token_hash) VALUES ($1::uuid, 'smoke-p6-g2-token', 'smoke-p6-g2-hash-a'), ($2::uuid, 'smoke-p6-g2-bystander', 'smoke-p6-g2-hash-b')`, [id, bystander]);
      expect(await floor(id)).toBeNull();
      await engine.setAccessTokenMinTrust(id, 'operator_curated');
      expect(await floor(id)).toBe('operator_curated');
      expect(await floor(bystander)).toBeNull();
      await engine.setAccessTokenMinTrust(id, null);
      expect(await floor(id)).toBeNull();
      await expect(engine.setAccessTokenMinTrust(id, 'smoke-p6-g2-not-a-tier')).rejects.toThrow();
      expect(await floor(id)).toBeNull();
      // An unknown id changes nothing and does not throw.
      await engine.setAccessTokenMinTrust('00000000-0000-4000-8000-00000000b2a6', 'agent_written');
    } finally {
      await engine.executeRaw(`DELETE FROM access_tokens WHERE id = ANY($1::uuid[])`, [[id, bystander]]);
    }
  },
// end smoke: setAccessTokenMinTrust
// smoke: upsertExtractRollupDay
  upsertExtractRollupDay: async () => {
    // Inserts a day's rollup row, then adds later deltas to it (counts, cost and the named halt reason's bucket); the pre-v141 shape folds expected limits into halts and leaves halt reasons alone.
    const kind = 'smoke-p6-g5-kind';
    const delta = { kind, source_id: 'smoke-p6-g5-rollup', day: '2021-03-04', cost_usd: 0.5, halt_count: 2, eval_fail_count: 1, eval_pass_count: 3, round_completed_count: 4, expected_limit_count: 5, rollup_write_failures: 0, halt_reason: 'budget' as string | null };
    const row = async (day: string) => (await engine.executeRaw<{ cost_usd: number; halt_count: number; eval_fail_count: number; eval_pass_count: number; round_completed_count: number; expected_limit_count: number; halt_reasons: Record<string, number> }>(
      `SELECT cost_usd, halt_count, eval_fail_count, eval_pass_count, round_completed_count, expected_limit_count, halt_reasons FROM extract_rollup_7d WHERE kind = $1 AND day = $2::date`, [kind, day]));
    try {
      expect(await engine.upsertExtractRollupDay(delta)).toBeUndefined();
      expect(await row('2021-03-04')).toEqual([{ cost_usd: 0.5, halt_count: 2, eval_fail_count: 1, eval_pass_count: 3, round_completed_count: 4, expected_limit_count: 5, halt_reasons: { budget: 2 } }]);
      await engine.upsertExtractRollupDay({ ...delta, cost_usd: 0.25, halt_count: 1, eval_fail_count: 0, round_completed_count: 1, expected_limit_count: 1 });
      await engine.upsertExtractRollupDay({ ...delta, halt_count: 0, halt_reason: null, cost_usd: 0, eval_pass_count: 0 });
      expect(await row('2021-03-04')).toEqual([{ cost_usd: 0.75, halt_count: 3, eval_fail_count: 2, eval_pass_count: 6, round_completed_count: 9, expected_limit_count: 11, halt_reasons: { budget: 3 } }]);
      // The pre-v141 shape adds expected limits to halts.
      await engine.upsertExtractRollupDay({ ...delta, day: '2021-03-05' }, { preV141: true });
      const old = await row('2021-03-05');
      expect(old).toHaveLength(1);
      expect(old[0]).toMatchObject({ cost_usd: 0.5, halt_count: 7, eval_pass_count: 3 });
      expect(old[0]!.halt_reasons).toEqual({});
    } finally {
      await engine.executeRaw(`DELETE FROM extract_rollup_7d WHERE kind = $1`, [kind]);
    }
  },
// end smoke: upsertExtractRollupDay
// smoke: upsertFactRelinkAttempt
  upsertFactRelinkAttempt: async () => {
    // Records one attempt per (source, fact) and replaces it on a repeat; with keepModelAndRun a repeat keeps the stored model and run id while the outcome moves.
    const src = 'smoke-p6-g6-relink-up';
    const factId = 2147000201;
    const read = async () => (await engine.executeRaw<{ outcome: string; reason: string | null; tier: string | null; model: string | null; target_slug: string | null; run_id: string | null }>(
      'SELECT outcome, reason, tier, model, target_slug, run_id FROM fact_relink_attempts WHERE source_id = $1 AND fact_id = $2', [src, factId]));
    try {
      expect(await read()).toEqual([]);
      const first = { factId, outcome: 'linked', reason: null, tier: 'a', model: 'model-1', targetSlug: 'smoke-p6-g6/relink-1', runId: 'run-1' };
      expect(await engine.upsertFactRelinkAttempt(src, first)).toBeUndefined();
      expect(await read()).toEqual([{ outcome: 'linked', reason: null, tier: 'a', model: 'model-1', target_slug: 'smoke-p6-g6/relink-1', run_id: 'run-1' }]);
      await engine.upsertFactRelinkAttempt(src, { ...first, outcome: 'deduped', reason: 'twin', model: 'model-2', runId: 'run-2' });
      expect(await read()).toEqual([{ outcome: 'deduped', reason: 'twin', tier: 'a', model: 'model-2', target_slug: 'smoke-p6-g6/relink-1', run_id: 'run-2' }]);
      await engine.upsertFactRelinkAttempt(src, { ...first, outcome: 'memo', reason: 'kept', tier: 'b', model: 'model-3', targetSlug: 'smoke-p6-g6/relink-2', runId: 'run-3' }, { keepModelAndRun: true });
      expect(await read()).toEqual([{ outcome: 'memo', reason: 'kept', tier: 'b', model: 'model-2', target_slug: 'smoke-p6-g6/relink-2', run_id: 'run-2' }]);
      expect(await engine.executeRaw('SELECT 1 FROM fact_relink_attempts WHERE source_id = $1', [src])).toHaveLength(1);
    } finally {
      await engine.executeRaw('DELETE FROM fact_relink_attempts WHERE source_id = $1', [src]);
    }
  },
// end smoke: upsertFactRelinkAttempt
