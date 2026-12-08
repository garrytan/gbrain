// smoke: deletePurgedFacts
  deletePurgedFacts: async () => {
    // Deletes only the named facts in the requested source and reports the number removed.
    const source = 'smoke-delete-purged-facts';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [source]);
    try {
      const first = await engine.insertFact({ fact: 'smoke delete fact one', source: 'smoke', entity_slug: null }, { source_id: source });
      const second = await engine.insertFact({ fact: 'smoke delete fact two', source: 'smoke', entity_slug: null }, { source_id: source });
      expect(await engine.deletePurgedFacts([first.id], source)).toBe(1);
      expect(await engine.deletePurgedFacts([first.id], source)).toBe(0);
      expect((await engine.executeRaw<{ id: number }>(`SELECT id FROM facts WHERE source_id = $1 ORDER BY id`, [source])).map((row) => Number(row.id))).toEqual([second.id]);
      expect(await engine.deletePurgedFacts([second.id], 'default')).toBe(0);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [source]);
    }
  },
// end smoke: deletePurgedFacts
// smoke: deletePurgedTakes
  deletePurgedTakes: async () => {
    // Deletes the selected take row, reports its count, and leaves another take on the same page intact.
    const page = await engine.putPage('smoke/delete-purged-takes', { type: 'note', title: 'Purge takes', compiled_truth: 'body' });
    try {
      await engine.addTakesBatch([
        { page_id: Number(page.id), row_num: 1, claim: 'smoke delete take one', kind: 'take', holder: 'world' },
        { page_id: Number(page.id), row_num: 2, claim: 'smoke delete take two', kind: 'take', holder: 'world' },
      ]);
      const takes = await engine.listTakes({ page_id: Number(page.id) });
      const first = takes.find((take) => take.row_num === 1)!;
      expect(await engine.deletePurgedTakes([first.id])).toBe(1);
      expect(await engine.deletePurgedTakes([first.id])).toBe(0);
      expect((await engine.listTakes({ page_id: Number(page.id) })).map((take) => take.row_num)).toEqual([2]);
    } finally {
      await engine.deletePage('smoke/delete-purged-takes');
    }
  },
// end smoke: deletePurgedTakes
// smoke: listPendingSegmentedProjections
  listPendingSegmentedProjections: async () => {
    // An empty projection queue has no pending segmented work for either retry policy.
    expect(await engine.listPendingSegmentedProjections({ limit: 10, retryCooldown: false })).toEqual([]);
    expect(await engine.listPendingSegmentedProjections({ limit: 10, retryCooldown: true })).toEqual([]);
  },
// end smoke: listPendingSegmentedProjections
// smoke: selectProjectionWindowJobs
  selectProjectionWindowJobs: async () => {
    // The seeded queue yields ordered recent/window rows and gives every row
    // the same high-water marker for the next scan cursor.
    const rows = await engine.selectProjectionWindowJobs({ after: { source_incarnation: 'ffffffff-ffff-ffff-ffff-ffffffffffff', slug: '\uffff' }, highWater: null }, true);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.map((row) => row.high_water)).toEqual(Array(rows.length).fill(rows[0]!.high_water));
    expect(typeof rows[0]!.high_water).toBe('string');
    for (const row of rows) {
      expect(['recent', 'window', null]).toContain(row.lane);
      if (row.lane === null) expect(row).toMatchObject({ ord: null, source_incarnation: null, slug: null, revision: null });
      else expect(row).toMatchObject({ source_incarnation: expect.any(String), slug: expect.any(String), revision: expect.any(String) });
    }
  },
// end smoke: selectProjectionWindowJobs
