// smoke: listOccurrenceChunks
  listOccurrenceChunks: async () => {
    // Only occurrences in the page's live manifest and at its live generation appear, ordered by occurrence then local ordinal.
    const slug = 'smoke/list-occurrence-chunks';
    const { id: pageId } = await engine.createSegmentedPageShell(slug, { type: 'note', title: 'Occurrence chunks' } as never, { sourceId: 'default' });
    try {
      await engine.executeRaw(`INSERT INTO page_segment_texts(source_id, sha256, byte_len, line_count, body) VALUES ('default', decode(repeat('c', 64), 'hex'), 4, 1, 'text')`);
      await engine.executeRaw(`INSERT INTO page_body_manifest(page_id, occurrence_id, gen_from, seq, region, source_id, sha256, byte_start, byte_len, line_start, line_count, cut_kind, entry_state, static_proj_bytes, static_proj_lines, hash_state)
        VALUES ($1, 710001, 0, 0, 'truth', 'default', decode(repeat('c', 64), 'hex'), 0, 4, 1, 1, 'eof', '{}'::jsonb, 4, 1, decode(repeat('d', 64), 'hex'))`, [pageId]);
      await engine.executeRaw(`INSERT INTO content_chunks(page_id, occurrence_id, chunk_index, local_ordinal, chunk_text, chunk_source, body_generation, raw_byte_start, raw_byte_end, projected_byte_start, projected_byte_end)
        VALUES ($1, 710001, 2, 1, 'second', 'compiled_truth', 0, 6, 12, 6, 12),
               ($1, 710001, 1, 0, 'first', 'compiled_truth', 0, 0, 5, 0, 5),
               ($1, 710002, 3, 0, 'not-live', 'compiled_truth', 0, 0, 8, 0, 8)`, [pageId]);
      const rows = await engine.listOccurrenceChunks(pageId, [710002, 710001]);
      expect(rows.map(row => ({ occurrence: Number(row.occurrence_id), text: row.chunk_text, raw: [Number(row.raw_byte_start), Number(row.raw_byte_end)], projected: [Number(row.projected_byte_start), Number(row.projected_byte_end)] }))).toEqual([
        { occurrence: 710001, text: 'first', raw: [0, 5], projected: [0, 5] },
        { occurrence: 710001, text: 'second', raw: [6, 12], projected: [6, 12] },
      ]);
      expect(await engine.listOccurrenceChunks(pageId, [])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE id = $1`, [pageId]);
    }
  },
// end smoke: listOccurrenceChunks
// smoke: listSegmentedRechunkCandidates
  listSegmentedRechunkCandidates: async () => {
    // Only sealed, live segmented pages below the requested chunker version qualify, in slug order and within either scope.
    const prefix = 'smoke/rechunk-candidate/';
    const shell = async (slug: string) => engine.createSegmentedPageShell(`${prefix}${slug}`, { type: 'note', title: slug } as never, { sourceId: 'default' });
    const b = await shell('b');
    const a = await shell('a');
    const current = await shell('current');
    const unsealed = await shell('unsealed');
    try {
      await engine.executeRaw(`UPDATE pages SET chunker_version = 1, text_projection_revision = knowledge_revision WHERE id = ANY($1::bigint[])`, [[a.id, b.id]]);
      await engine.executeRaw(`UPDATE pages SET chunker_version = 2, text_projection_revision = knowledge_revision WHERE id = $1`, [current.id]);
      await engine.executeRaw(`UPDATE pages SET chunker_version = 1 WHERE id = $1`, [unsealed.id]);
      expect(await engine.listSegmentedRechunkCandidates(2)).toEqual([a.id, b.id]);
      expect(await engine.listSegmentedRechunkCandidates(2, { sourceId: 'default', slug: `${prefix}b` })).toEqual([b.id]);
      expect(await engine.listSegmentedRechunkCandidates(2, { sourceId: 'default', slug: `${prefix}missing` })).toEqual([]);
      expect(await engine.listSegmentedRechunkCandidates(2, { sourceId: 'smoke-missing-source' })).toEqual([]);
      expect(await engine.listSegmentedRechunkCandidates(1)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE slug LIKE $1`, [`${prefix}%`]);
    }
  },
// end smoke: listSegmentedRechunkCandidates
// smoke: readMaterializingRevision
  readMaterializingRevision: async () => {
    // Reads the transaction-local materialization revision exactly after it is set through the database setting.
    const revision = '00000000-0000-4000-8000-000000000054';
    await engine.transaction(async tx => {
      await tx.executeRaw(`SELECT set_config('gbrain.materializing_revision', $1, true)`, [revision]);
      expect(await tx.readMaterializingRevision()).toBe(revision);
    });
  },
// end smoke: readMaterializingRevision
// smoke: readSegmentedProjectionPage
  readSegmentedProjectionPage: async () => {
    // A live segmented shell is readable by its exact source and slug; inline, missing and soft-deleted pages are not.
    const segmented = 'smoke/read-segmented-projection';
    const inline = 'smoke/read-segmented-projection-inline';
    const { id } = await engine.createSegmentedPageShell(segmented, { type: 'note', title: 'Segmented projection' } as never, { sourceId: 'default' });
    await engine.putPage(inline, { type: 'note', title: 'Inline projection', compiled_truth: 'inline body' });
    try {
      const row = await engine.readSegmentedProjectionPage('default', segmented);
      expect(row).toMatchObject({ id, title: 'Segmented projection', body_generation: 0 });
      expect(await engine.readSegmentedProjectionPage('default', inline)).toBeNull();
      expect(await engine.readSegmentedProjectionPage('default', 'smoke/missing-segmented-projection')).toBeNull();
      expect(await engine.readSegmentedProjectionPage('smoke-missing-source', segmented)).toBeNull();
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE id = $1`, [id]);
      expect(await engine.readSegmentedProjectionPage('default', segmented)).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE slug = ANY($1::text[])`, [[segmented, inline]]);
    }
  },
// end smoke: readSegmentedProjectionPage
// smoke: retireStaleSegmentChunks
  retireStaleSegmentChunks: async () => {
    // Retirement keeps the newest live occurrence generation, removes stale rows in its bounded batches, and reports each deletion count.
    const slug = 'smoke/retire-stale-segment-chunks';
    const { id: pageId } = await engine.createSegmentedPageShell(slug, { type: 'note', title: 'Retire chunks' } as never, { sourceId: 'default' });
    try {
      await engine.executeRaw(`INSERT INTO content_chunks(page_id, occurrence_id, chunk_index, chunk_text, chunk_source, body_generation)
        VALUES ($1, 720001, 1, 'old-live-occurrence', 'compiled_truth', 0),
               ($1, 720001, 2, 'new-live-occurrence', 'compiled_truth', 1),
               ($1, 720002, 3, 'other-occurrence', 'compiled_truth', 1)`, [pageId]);
      expect(await engine.retireStaleSegmentChunks(pageId, 1, [720001], 1)).toBe(1);
      expect(await engine.retireStaleSegmentChunks(pageId, 1, [720001], 10)).toBe(1);
      expect(await engine.retireStaleSegmentChunks(pageId, 1, [720001], 10)).toBe(0);
      expect(await engine.executeRaw(`SELECT chunk_text FROM content_chunks WHERE page_id = $1 ORDER BY chunk_index`, [pageId])).toEqual([{ chunk_text: 'new-live-occurrence' }]);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE id = $1`, [pageId]);
    }
  },
// end smoke: retireStaleSegmentChunks
