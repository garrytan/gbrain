// smoke: bumpPageRetrievals
  bumpPageRetrievals: async () => {
    // Only existing page ids gain one retrieval row; an empty batch and an unknown id leave no row behind.
    const sourceId = 'smoke-5-1h-retrievals';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [sourceId]);
    try {
      const page = await engine.putPage('smoke/5-1h/retrieval', { type: 'note', title: 'Retrieval', compiled_truth: 'retrieval body' }, { sourceId });
      await engine.bumpPageRetrievals([]);
      await engine.bumpPageRetrievals([page.id, -800001]);
      expect(await engine.executeRaw<{ page_id: number }>(`SELECT page_id FROM page_retrievals WHERE page_id = $1`, [page.id])).toEqual([{ page_id: page.id }]);
      expect(await engine.executeRaw(`SELECT page_id FROM page_retrievals WHERE page_id = -800001`)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [sourceId]);
    }
  },
// end smoke: bumpPageRetrievals
// smoke: listEnabledLabelledOnlyMemberIds
  listEnabledLabelledOnlyMemberIds: async () => {
    // Returns only enabled, untombstoned labelled-only members in byte order, excluding ordinary, disabled and tombstoned members.
    const ids = ['smoke-5-1h-labelled-a', 'smoke-5-1h-labelled-b', 'smoke-5-1h-labelled-disabled', 'smoke-5-1h-labelled-tombstoned', 'smoke-5-1h-labelled-ordinary'];
    try {
      await engine.executeRaw(`INSERT INTO access_members(id, kind, labelled_only, disabled_at, tombstoned_at) VALUES
        ($1, 'person', true, NULL, NULL), ($2, 'person', true, NULL, NULL), ($3, 'person', true, now(), NULL),
        ($4, 'person', true, NULL, now()), ($5, 'person', false, NULL, NULL)`, ids);
      const found = await engine.listEnabledLabelledOnlyMemberIds();
      expect(found.filter(id => ids.includes(id))).toEqual(ids.slice(0, 2));
    } finally {
      await engine.executeRaw(`DELETE FROM access_members WHERE id = ANY($1::text[])`, [ids]);
    }
  },
// end smoke: listEnabledLabelledOnlyMemberIds
// smoke: listWithdrawalChunks
  listWithdrawalChunks: async () => {
    // A key requires every lowered pattern and observes its subject restriction, source, cursor and result limit.
    const sourceId = 'smoke-5-1h-withdrawals';
    const otherSourceId = 'smoke-5-1h-withdrawals-other';
    const targetSlug = 'smoke/5-1h/withdrawals-target';
    const otherSlug = 'smoke/5-1h/withdrawals-other';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [sourceId, otherSourceId]);
    try {
      const target = await engine.putPage(targetSlug, { type: 'note', title: 'Target', compiled_truth: 'target' }, { sourceId });
      const other = await engine.putPage(otherSlug, { type: 'note', title: 'Other', compiled_truth: 'other' }, { sourceId });
      const foreign = await engine.putPage('smoke/5-1h/withdrawals-foreign', { type: 'note', title: 'Foreign', compiled_truth: 'foreign' }, { sourceId: otherSourceId });
      await engine.executeRaw(`INSERT INTO content_chunks(page_id, chunk_index, chunk_text, chunk_source) VALUES
        ($1, 0, 'Alpha matching phrase', 'compiled_truth'), ($1, 1, 'alpha without the second word', 'compiled_truth'),
        ($2, 0, 'alpha matching phrase', 'compiled_truth'), ($3, 0, 'alpha matching phrase', 'compiled_truth')`, [target.id, other.id, foreign.id]);
      const rows = await engine.listWithdrawalChunks(sourceId, [{ subject: targetSlug, patterns: ['%alpha%', '%phrase%'] }], { after: 0, limit: 10, subjects: [targetSlug, otherSlug] });
      expect(rows.map(row => [row.page_id, row.slug, row.chunk_text])).toEqual([[target.id, targetSlug, 'Alpha matching phrase']]);
      expect((await engine.listWithdrawalChunks(sourceId, [{ subject: '*', patterns: ['%alpha%'] }], { after: rows[0]!.id, limit: 10, subjects: [targetSlug] })).map(row => row.chunk_text)).toEqual(['alpha without the second word']);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = ANY($1::text[])`, [[sourceId, otherSourceId]]);
    }
  },
// end smoke: listWithdrawalChunks
// smoke: probeRetypeRows
  probeRetypeRows: async () => {
    // Counts live rows of the requested type and returns the first ten slugs in byte order after all optional filters.
    const sourceId = 'smoke-5-1h-retype';
    const otherSourceId = 'smoke-5-1h-retype-other';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [sourceId, otherSourceId]);
    try {
      await engine.putPage('smoke/5-1h/retype-z', { type: 'note', title: 'Z', compiled_truth: 'z', source_path: 'rules/in/z.md' }, { sourceId });
      await engine.putPage('smoke/5-1h/retype-a', { type: 'note', title: 'A', compiled_truth: 'a', source_path: 'rules/in/a.md' }, { sourceId });
      await engine.putPage('smoke/5-1h/retype-wrong-path', { type: 'note', title: 'Wrong path', compiled_truth: 'x', source_path: 'elsewhere/x.md' }, { sourceId });
      await engine.putPage('smoke/5-1h/retype-foreign', { type: 'note', title: 'Foreign', compiled_truth: 'x', source_path: 'rules/in/f.md' }, { sourceId: otherSourceId });
      await engine.putPage('smoke/5-1h/retype-type', { type: 'person', title: 'Different type', compiled_truth: 'x', source_path: 'rules/in/p.md' }, { sourceId });
      expect(await engine.probeRetypeRows({ fromType: 'note', sourceId, pathFilter: 'rules/%', slugFilter: 'smoke/5-1h/retype-%' })).toEqual({ count: 2, sample: ['smoke/5-1h/retype-a', 'smoke/5-1h/retype-z'] });
      expect(await engine.probeRetypeRows({ fromType: 'note', sourceId, pathFilter: 'missing/%' })).toEqual({ count: 0, sample: [] });
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = ANY($1::text[])`, [[sourceId, otherSourceId]]);
    }
  },
// end smoke: probeRetypeRows
// smoke: readContentSetupSource
  readContentSetupSource: async () => {
    // Returns a registered live source's id, incarnation and path but hides unknown and archived sources.
    const sourceId = 'smoke-5-1h-content-setup-source';
    await engine.executeRaw(`INSERT INTO sources(id, name, local_path) VALUES ($1, $1, '/smoke/content-setup')`, [sourceId]);
    try {
      expect(await engine.readContentSetupSource('smoke-5-1h-content-setup-missing')).toBeNull();
      expect(await engine.readContentSetupSource(sourceId)).toMatchObject({ id: sourceId, local_path: '/smoke/content-setup', incarnation: expect.any(String) });
      await engine.executeRaw(`UPDATE sources SET archived = true WHERE id = $1`, [sourceId]);
      expect(await engine.readContentSetupSource(sourceId)).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [sourceId]);
    }
  },
// end smoke: readContentSetupSource
// smoke: readFreshContentDatabase
  readFreshContentDatabase: async () => {
    // The seeded engine already has its pages, config and persistence schema, so it is not an init-time fresh database.
    expect(await engine.readFreshContentDatabase()).toBe(false);
  },
// end smoke: readFreshContentDatabase
// smoke: hasStoredVectors
  hasStoredVectors: async () => {
    // The store-wide predicate observes a seeded vector, then continues to do so after a separately-created chunk gains one.
    const slug = 'smoke/5-1h/stored-vectors';
    await engine.putPage(slug, { type: 'note', title: 'Stored vectors', compiled_truth: 'vector body' });
    await engine.upsertChunks(slug, [{ chunk_index: 0, chunk_text: 'vector body', chunk_source: 'compiled_truth', token_count: 2 }]);
    try {
      expect(await engine.hasStoredVectors('content_chunks')).toBe(true);
      await engine.executeRaw(`UPDATE content_chunks SET embedding = array_fill(0.1::real, ARRAY[1536])::vector WHERE page_id = (SELECT id FROM pages WHERE source_id = 'default' AND slug = $1)`, [slug]);
      expect(await engine.hasStoredVectors('content_chunks')).toBe(true);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE source_id = 'default' AND slug = $1`, [slug]);
    }
  },
// end smoke: hasStoredVectors
// smoke: readDoctorSources
  readDoctorSources: async () => {
    // The relative-path variant returns live non-default path sources in byte order and omits archived sources.
    const live = 'smoke-5-1h-doctor-source-live';
    const archived = 'smoke-5-1h-doctor-source-archived';
    await engine.executeRaw(`INSERT INTO sources(id, name, local_path) VALUES ($1, $1, 'relative/live'), ($2, $2, 'relative/archived')`, [live, archived]);
    try {
      await engine.executeRaw(`UPDATE sources SET archived = true WHERE id = $1`, [archived]);
      const rows = await engine.readDoctorSources('relative_paths');
      expect(rows.filter(row => row.id === live || row.id === archived)).toEqual([{ id: live, local_path: 'relative/live' }]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = ANY($1::text[])`, [[live, archived]]);
    }
  },
// end smoke: readDoctorSources
