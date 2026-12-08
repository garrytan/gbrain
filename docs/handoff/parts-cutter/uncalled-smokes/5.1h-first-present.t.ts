// smoke: countLivePagesBySource
  countLivePagesBySource: async () => {
    // Reports each source with live pages only; soft-deleted pages do not contribute.
    const [live, deleted] = ['smoke-5.1h-live-pages', 'smoke-5.1h-deleted-pages'];
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [live, deleted]);
    try {
      await engine.executeRaw(
        `INSERT INTO pages(source_id, slug, type, title, compiled_truth) VALUES
           ($1, 'smoke-5.1h/live-one', 'note', 'one', 'one'),
           ($1, 'smoke-5.1h/live-two', 'note', 'two', 'two'),
           ($2, 'smoke-5.1h/deleted', 'note', 'deleted', 'deleted')`,
        [live, deleted],
      );
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE source_id = $1`, [deleted]);
      const mine = (await engine.countLivePagesBySource()).filter((row) => row.source_id === live || row.source_id === deleted);
      expect(mine).toEqual([{ source_id: live, n: 2 }]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = ANY($1::text[])`, [[live, deleted]]);
    }
  },
// end smoke: countLivePagesBySource
// smoke: countChunksBySource
  countChunksBySource: async () => {
    // Counts all chunks of live pages and only those whose requested vector column is set; chunks on a deleted page are absent.
    const [live, deleted] = ['smoke-5.1h-live-chunks', 'smoke-5.1h-deleted-chunks'];
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [live, deleted]);
    try {
      const ids = await engine.executeRaw<{ id: number }>(
        `INSERT INTO pages(source_id, slug, type, title, compiled_truth) VALUES
           ($1, 'smoke-5.1h/chunks-live', 'note', 'live', 'body'),
           ($2, 'smoke-5.1h/chunks-deleted', 'note', 'deleted', 'body')
         RETURNING id`,
        [live, deleted],
      );
      await engine.executeRaw(
        `INSERT INTO content_chunks(page_id, chunk_index, chunk_text, embedding) VALUES
           ($1, 0, 'unembedded', NULL),
           ($1, 1, 'embedded', array_fill(0.1::real, ARRAY[${DIM}])::vector),
           ($2, 0, 'deleted page chunk', array_fill(0.1::real, ARRAY[${DIM}])::vector)`,
        [ids[0]!.id, ids[1]!.id],
      );
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE id = $1`, [ids[1]!.id]);
      const mine = (await engine.countChunksBySource('embedding')).filter((row) => row.source_id === live || row.source_id === deleted);
      expect(mine).toEqual([{ source_id: live, total: 2, embedded: 1 }]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = ANY($1::text[])`, [[live, deleted]]);
    }
  },
// end smoke: countChunksBySource
// smoke: readBrainMaturity
  readBrainMaturity: async () => {
    // Counts only live pages and active facts, while the earliest source timestamp supplies the maturity origin.
    const source = 'smoke-5.1h-maturity';
    const before = (await engine.readBrainMaturity())!;
    await engine.executeRaw(`INSERT INTO sources(id, name, created_at) VALUES ($1, $1, '2000-01-01T00:00:00Z')`, [source]);
    try {
      await engine.executeRaw(
        `INSERT INTO pages(source_id, slug, type, title, compiled_truth, created_at, deleted_at) VALUES
           ($1, 'smoke-5.1h/maturity-live', 'note', 'live', 'body', '2001-01-01T00:00:00Z', NULL),
           ($1, 'smoke-5.1h/maturity-deleted', 'note', 'deleted', 'body', '2001-01-02T00:00:00Z', now())`,
        [source],
      );
      await engine.executeRaw(
        `INSERT INTO facts(source_id, fact, source, expired_at) VALUES
           ($1, 'active maturity fact', 'smoke', NULL),
           ($1, 'expired maturity fact', 'smoke', now())`,
        [source],
      );
      const maturity = (await engine.readBrainMaturity())!;
      expect(maturity.pages).toBe(before.pages + 1);
      expect(maturity.facts).toBe(before.facts + 1);
      expect(new Date(maturity.since!).toISOString()).toBe('2000-01-01T00:00:00.000Z');
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [source]);
    }
  },
// end smoke: readBrainMaturity
// smoke: pingStore
  pingStore: async () => {
    // Both the normal and direct SQL lanes complete the liveness round trip without returning a row to callers.
    expect(await engine.pingStore()).toBeUndefined();
    expect(await engine.pingStore({ direct: true })).toBeUndefined();
  },
// end smoke: pingStore
