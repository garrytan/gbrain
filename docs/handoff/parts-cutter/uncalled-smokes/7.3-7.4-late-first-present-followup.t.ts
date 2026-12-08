// smoke-format: verbatim
// First-present semantic PGLite smoke bodies for the 7.3/7.4 repair scan surface.
// smoke: listFileTombstones
  listFileTombstones: async () => {
    // A file-backed soft deletion is paged by descending page id; blank origins stay out, and the matching sync-delete tombstone marks only its own row.
    const source = 'smoke-73-file-tombstones';
    await engine.insertSource({ id: source, name: source, local_path: null, config: {} });
    try {
      const put = (slug: string, source_path: string) => engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `${slug} body`, timeline: '', source_path }, { sourceId: source });
      await put('smoke-73/tombstone-a', 'notes/a.md');
      await put('smoke-73/tombstone-b', 'notes/b.md');
      await put('smoke-73/blank-origin', '   ');
      await put('smoke-73/live', 'notes/live.md');
      for (const slug of ['smoke-73/tombstone-a', 'smoke-73/tombstone-b', 'smoke-73/blank-origin']) await engine.softDeletePage(slug, { sourceId: source });
      const before = await engine.listFileTombstones(source, { before: null, limit: 10 });
      expect(before.map(row => row.slug)).toEqual(['smoke-73/tombstone-b', 'smoke-73/tombstone-a']);
      expect(before.map(row => row.by_sync)).toEqual([false, false]);
      const newest = before[0]!;
      await engine.writeOpCheckpointRecord('sync-delete-tombstone', String(newest.id), [{ deleted_at: newest.deleted_at }]);
      const all = await engine.listFileTombstones(source, { before: null, limit: 10 });
      expect(all.map(row => ({ slug: row.slug, source_path: row.source_path, by_sync: row.by_sync, iso: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(row.deleted_at) }))).toEqual([
        { slug: 'smoke-73/tombstone-b', source_path: 'notes/b.md', by_sync: true, iso: true },
        { slug: 'smoke-73/tombstone-a', source_path: 'notes/a.md', by_sync: false, iso: true },
      ]);
      expect((await engine.listFileTombstones(source, { before: newest.id, limit: 10 })).map(row => row.slug)).toEqual(['smoke-73/tombstone-a']);
      expect((await engine.listFileTombstones(source, { before: null, limit: 1 })).map(row => row.slug)).toEqual(['smoke-73/tombstone-b']);
      expect(await engine.listFileTombstones('smoke-73-absent-source', { before: null, limit: 10 })).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op='sync-delete-tombstone' AND fingerprint LIKE 'smoke-73-%'`);
      await engine.executeRaw(`DELETE FROM sources WHERE id=$1`, [source]);
    }
  },
// end smoke: listFileTombstones
// smoke: listDuplicateFactRows
  listDuplicateFactRows: async () => {
    // Only active same-fingerprint facts of the requested source form a group; excluded audit rows and a second source's copies do not leak in, and a fenced duplicate sorts first.
    const source = 'smoke-74-duplicate-facts';
    const other = 'smoke-74-duplicate-other';
    await engine.insertSource({ id: source, name: source, local_path: null, config: {} });
    await engine.insertSource({ id: other, name: other, local_path: null, config: {} });
    try {
      const { ids } = await engine.insertFacts([
        { fact: 'Smoke duplicate fact', entity_slug: null, kind: 'fact', visibility: 'private', source: 'repair:smoke', row_num: null, source_markdown_slug: null, embedding: null },
        { fact: '  smoke DUPLICATE fact ', entity_slug: null, kind: 'fact', visibility: 'private', source: 'repair:smoke', row_num: 7, source_markdown_slug: 'smoke-74/fence', embedding: null },
        { fact: 'Excluded audit copy', entity_slug: null, kind: 'fact', visibility: 'private', source: 'audit:smoke-duplicate', row_num: null, source_markdown_slug: null, embedding: null },
        { fact: 'excluded AUDIT copy', entity_slug: null, kind: 'fact', visibility: 'private', source: 'audit:smoke-duplicate', row_num: null, source_markdown_slug: null, embedding: null },
      ], { source_id: source });
      await engine.insertFacts([
        { fact: 'Smoke duplicate fact', entity_slug: null, kind: 'fact', visibility: 'private', source: 'repair:smoke', row_num: null, source_markdown_slug: null, embedding: null },
        { fact: 'smoke DUPLICATE fact', entity_slug: null, kind: 'fact', visibility: 'private', source: 'repair:smoke', row_num: null, source_markdown_slug: null, embedding: null },
      ], { source_id: other });
      const rows = await engine.listDuplicateFactRows([source], ['audit:smoke-duplicate']);
      expect(rows.map(row => ({ id: Number(row.id), fenced: row.fenced, row_num: row.row_num === null ? null : Number(row.row_num), source_markdown_slug: row.source_markdown_slug, speaker: row.speaker }))).toEqual([
        { id: ids[1]!, fenced: true, row_num: 7, source_markdown_slug: 'smoke-74/fence', speaker: '' },
        { id: ids[0]!, fenced: false, row_num: null, source_markdown_slug: null, speaker: '' },
      ]);
      expect(await engine.listDuplicateFactRows([source], ['audit:smoke-duplicate', 'repair:smoke'])).toEqual([]);
      expect((await engine.listDuplicateFactRows([other], [])).map(row => row.source_id)).toEqual([other, other]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = ANY($1::text[])`, [[source, other]]);
    }
  },
// end smoke: listDuplicateFactRows
// smoke: readRepairBusyRows
  readRepairBusyRows: async () => {
    // The repair busy read returns an open request by sequence, unfinished matching-incarnation cursors by fingerprint, and their held paths by fingerprint; finished and foreign-incarnation rows do not count.
    const source = 'smoke-74-repair-busy';
    await engine.insertSource({ id: source, name: source, local_path: null, config: {} });
    try {
      const incarnation = (await engine.readSourceIncarnation(source))!.incarnation;
      await engine.executeRaw(`INSERT INTO persistence_requests (principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, intent, authority, intent_bytes, terminal_reservation, state)
        VALUES ('local_cli', $1, '00000000-0000-4000-8000-000000007401', 'put_page', $1, $2::uuid, 'smoke-74/new', 'smoke-74-digest',
          '{"path":"notes/new.md","sourcePath":"origin/new.md","renameFrom":{"slug":"smoke-74/old","sourcePath":"origin/old.md"}}'::jsonb, '{}'::jsonb, 1, 0, 'queued')`, [source, incarnation]);
      await engine.writeOpCheckpointRecord('managed-sync', 'smoke-74-z-cursor', [{ sourceId: source, incarnation, runId: 'run-z', index: 1, done: false }]);
      await engine.writeOpCheckpointRecord('managed-sync', 'smoke-74-B-cursor', [{ sourceId: source, incarnation, runId: 'run-b', index: 0, done: false }]);
      await engine.writeOpCheckpointRecord('managed-sync', 'smoke-74-finished', [{ sourceId: source, incarnation, runId: 'run-finished', index: 0, done: true }]);
      await engine.writeOpCheckpointRecord('managed-sync', 'smoke-74-old-incarnation', [{ sourceId: source, incarnation: '00000000-0000-4000-8000-000000000000', runId: 'run-old', index: 0, done: false }]);
      await engine.writeOpCheckpointRecord('sync-hold', 'smoke-74-z-hold', [{ source_id: source, incarnation, path: 'z/held.md' }]);
      await engine.writeOpCheckpointRecord('sync-hold', 'smoke-74-A-hold', [{ source_id: source, incarnation, path: 'A/held.md' }]);
      expect(await engine.readRepairBusyRows(source, incarnation)).toEqual({
        pending: [{ slug: 'smoke-74/new', path: 'notes/new.md', source_path: 'origin/new.md', rename_slug: 'smoke-74/old', rename_source_path: 'origin/old.md' }],
        cursors: [{ run_id: 'run-b', index: '0' }, { run_id: 'run-z', index: '1' }],
        held: ['A/held.md', 'z/held.md'],
      });
      expect(await engine.readRepairBusyRows(source, '00000000-0000-4000-8000-000000000001')).toEqual({ pending: [{ slug: 'smoke-74/new', path: 'notes/new.md', source_path: 'origin/new.md', rename_slug: 'smoke-74/old', rename_source_path: 'origin/old.md' }], cursors: [], held: [] });
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_requests WHERE source_id=$1`, [source]);
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE fingerprint LIKE 'smoke-74-%'`);
      await engine.executeRaw(`DELETE FROM sources WHERE id=$1`, [source]);
    }
  },
// end smoke: readRepairBusyRows
