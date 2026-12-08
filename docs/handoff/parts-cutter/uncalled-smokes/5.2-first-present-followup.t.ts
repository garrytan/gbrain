// smoke-format: verbatim
// smoke: codeChunksExist
  codeChunksExist: async () => {
    // The broad probe sees an unsealed stored code chunk, scopes it to its source, and stops seeing it after deletion.
    const slug = 'smoke/code-chunks-exist';
    try {
      expect(await engine.codeChunksExist('default')).toBe(false);
      await engine.putPage(slug, { type: 'code', page_kind: 'code', title: 'code exists', compiled_truth: 'export const raw = 1;' });
      await engine.upsertChunks(slug, [{ chunk_index: 0, chunk_text: 'export const raw = 1;', chunk_source: 'compiled_truth' }]);
      expect(await engine.codeChunksExist('default')).toBe(true);
      expect(await engine.codeChunksExist('default', { sourceIds: [] })).toBe(false);
      expect(await engine.codeChunksExist('smoke-missing-source')).toBe(false);
      await engine.softDeletePage(slug);
      expect(await engine.codeChunksExist('default')).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE source_id = 'default' AND slug = $1`, [slug]);
    }
  },
// end smoke: codeChunksExist
// smoke: currentCodeChunksExist
  currentCodeChunksExist: async () => {
    // The current probe excludes an unsealed chunk, then distinguishes a sealed code chunk with no symbol from one with a symbol.
    const slug = 'smoke/current-code-chunks-exist';
    const scope = { sourceId: 'default' };
    try {
      await engine.putPage(slug, { type: 'code', page_kind: 'code', title: 'current code exists', compiled_truth: 'export const symbol = 1;' });
      await engine.upsertChunks(slug, [{ chunk_index: 0, chunk_text: 'export const symbol = 1;', chunk_source: 'compiled_truth' }]);
      expect(await engine.currentCodeChunksExist(scope, 'any')).toBe(false);
      await engine.sealChunks(slug, [{ chunk_index: 0, chunk_text: 'export const symbol = 1;', chunk_source: 'compiled_truth' }]);
      expect(await engine.currentCodeChunksExist(scope, 'any')).toBe(true);
      expect(await engine.currentCodeChunksExist(scope, 'with_symbol')).toBe(false);
      await engine.sealChunks(slug, [{ chunk_index: 0, chunk_text: 'export const symbol = 1;', chunk_source: 'compiled_truth', language: 'typescript', symbol_name: 'symbol', symbol_type: 'variable' }]);
      expect(await engine.currentCodeChunksExist(scope, 'with_symbol')).toBe(true);
      expect(await engine.currentCodeChunksExist({ sourceIds: [] }, 'any')).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE source_id = 'default' AND slug = $1`, [slug]);
    }
  },
// end smoke: currentCodeChunksExist
// smoke: readMigrationRederiveState
  readMigrationRederiveState: async () => {
    // A rederive mark travels with its live timeline row's page identity, while an event projection exposes both page identities.
    const hostSlug = 'smoke/migration-rederive-host';
    const eventSlug = 'smoke/migration-rederive-event';
    let entryId: number | undefined;
    try {
      const host = await engine.putPage(hostSlug, { type: 'note', title: 'Migration host', compiled_truth: 'host body' });
      await engine.putPage(eventSlug, { type: 'event', title: 'Migration event', compiled_truth: 'event body' });
      const [entry] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO timeline_entries (page_id, date, source, summary, detail, event_page_id)
         SELECT $1, '2026-05-01', 'smoke:migration', 'migration event', 'fixture detail', id FROM pages WHERE source_id = 'default' AND slug = $2
         RETURNING id`,
        [host.id, eventSlug],
      );
      entryId = entry!.id;
      await engine.executeRaw(
        `INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason) VALUES ('timeline_entries', $1, 'default', 'smoke_fixture')`,
        [String(entryId)],
      );
      const state = await engine.readMigrationRederiveState();
      expect(state.marks).toContainEqual(expect.objectContaining({
        derived_table: 'timeline_entries', derived_id: String(entryId), source_id: 'default', reason: 'smoke_fixture',
        tl_page_slug: hostSlug, tl_page_source_id: 'default', tl_date: '2026-05-01', tl_summary: 'migration event', tl_source: 'smoke:migration', tl_detail: 'fixture detail',
      }));
      expect(state.events).toContainEqual({
        page_slug: hostSlug, page_source_id: 'default', event_slug: eventSlug, event_source_id: 'default',
        date: '2026-05-01', source: 'smoke:migration', summary: 'migration event', detail: 'fixture detail', is_event: true, event_deleted: false,
      });
    } finally {
      if (entryId !== undefined) await engine.executeRaw(`DELETE FROM needs_rederive WHERE derived_table = 'timeline_entries' AND derived_id = $1`, [String(entryId)]);
      await engine.executeRaw(`DELETE FROM pages WHERE source_id = 'default' AND slug = ANY($1::text[])`, [[hostSlug, eventSlug]]);
    }
  },
// end smoke: readMigrationRederiveState
// smoke: readMigrationRows
  readMigrationRows: async () => {
    // The copier receives table-order columns and complete rows; a fixture fact is selected by id rather than by incidental seeded rows.
    const text = 'smoke migration rows fact';
    let factId: number | undefined;
    try {
      const [fact] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO facts (source_id, fact, kind, visibility, source) VALUES ('default', $1, 'fact', 'world', 'smoke') RETURNING id`,
        [text],
      );
      factId = fact!.id;
      const facts = await engine.readMigrationRows('facts');
      expect(facts).not.toBeNull();
      expect(facts!.columns).toEqual(expect.arrayContaining(['id', 'source_id', 'fact', 'embedding']));
      expect(facts!.rows.find((row) => Number(row.id) === factId)).toMatchObject({ id: factId, source_id: 'default', fact: text, kind: 'fact', visibility: 'world', source: 'smoke' });
      const sources = await engine.readMigrationRows('sources');
      expect(sources!.columns).toContain('config_json');
      expect(sources!.rows[0]).toEqual(expect.objectContaining({ id: 'default' }));
      expect(typeof sources!.rows[0]!.config_json).toBe('string');
    } finally {
      if (factId !== undefined) await engine.executeRaw(`DELETE FROM facts WHERE id = $1`, [factId]);
    }
  },
// end smoke: readMigrationRows
