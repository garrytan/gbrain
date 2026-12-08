// smoke-format: verbatim
// First-present semantic PGLite smoke bodies for the 6.7 checkpoint and repair surface.
// smoke: listCheckpointBlockedSources
  listCheckpointBlockedSources: async () => {
    // Only a current source's unfinished checkpoint cursor is a blocker; completed and non-checkpoint cursors are ignored.
    const op = 'managed-sync';
    const keys = ['smoke-checkpoint-blocked-open', 'smoke-checkpoint-blocked-done', 'smoke-checkpoint-blocked-other'];
    try {
      await engine.writeOpCheckpointRecord(op, keys[0], [{ sourceId: 'default', done: false, pending: { intent: { kind: 'managed_sync_checkpoint' } } }]);
      await engine.writeOpCheckpointRecord(op, keys[1], [{ sourceId: 'default', done: true, pending: { intent: { kind: 'managed_sync_checkpoint' } } }]);
      await engine.writeOpCheckpointRecord(op, keys[2], [{ sourceId: 'default', done: false, pending: { intent: { kind: 'managed_sync_import' } } }]);
      expect(await engine.listCheckpointBlockedSources(['default'])).toEqual(['default']);
      expect(await engine.listCheckpointBlockedSources(['smoke-no-such-source'])).toEqual([]);
    } finally {
      for (const key of keys) await engine.writeOpCheckpointRecord(op, key, null);
    }
    expect(await engine.listCheckpointBlockedSources(['default'])).toEqual([]);
  },
// end smoke: listCheckpointBlockedSources
// smoke: listHeldManagedAtomRows
  listHeldManagedAtomRows: async () => {
    // A held transcript of the source's live incarnation is reported once; a later successful run for its content removes it.
    const op = 'managed-atoms';
    const held = 'smoke-held-managed-atom-held';
    const cleared = 'smoke-held-managed-atom-cleared';
    const source = await engine.readSourceMembership('default');
    const entry = { sourceId: 'default', incarnation: source!.incarnation, kind: 'transcript', locator: 'smoke-held-managed-atom-locator', requestId: 'smoke-held-managed-atom-request', failure: 'extract_failed', attempts: '3', contentHash: 'smoke-held-managed-atom-hash', held: 'true' };
    try {
      await engine.writeOpCheckpointRecord(op, held, [entry]);
      const rows = await engine.listHeldManagedAtomRows(['default'], 'storage');
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ source_id: 'default', kind: 'transcript', locator: entry.locator, request_id: entry.requestId, failure: entry.failure, attempts: '3' });
      await engine.writeOpCheckpointRecord(op, cleared, [{ ...entry, requestId: 'smoke-held-managed-atom-success', held: 'false', failure: null }]);
      expect(await engine.listHeldManagedAtomRows(['default'], 'storage')).toEqual([]);
      expect(await engine.listHeldManagedAtomRows(['smoke-no-such-source'], 'storage')).toEqual([]);
    } finally {
      await engine.writeOpCheckpointRecord(op, held, null);
      await engine.writeOpCheckpointRecord(op, cleared, null);
    }
  },
// end smoke: listHeldManagedAtomRows
// smoke: listManagedSyncPassStops
  listManagedSyncPassStops: async () => {
    // A failure for the live source incarnation is a stop until a cursor with the same fingerprint exists; source filters narrow it.
    const failureOp = 'managed-sync-failure';
    const cursorOp = 'managed-sync';
    const stopped = 'smoke-managed-sync-stop';
    const resumed = 'smoke-managed-sync-resumed';
    const source = await engine.readSourceMembership('default');
    const record = (cursor_key: string) => ({ source_id: 'default', source_incarnation: source!.incarnation, path: `${cursor_key}.md`, code: 'smoke_stop', message: 'checkpoint stopped', request_id: null, run_id: 'smoke-run', target: null, cursor_key, phase: 'checkpoint', state: 'held', observation_id: `obs-${cursor_key}`, first_seen: '2026-01-01T00:00:00.000Z', attempts: 1 });
    try {
      await engine.writeOpCheckpointRecord(failureOp, stopped, [record(stopped)]);
      await engine.writeOpCheckpointRecord(failureOp, resumed, [record(resumed)]);
      await engine.writeOpCheckpointRecord(cursorOp, resumed, [{ done: false }]);
      const rows = await engine.listManagedSyncPassStops(['default']);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ fingerprint: stopped, failure: record(stopped) });
      expect(await engine.listManagedSyncPassStops(['smoke-no-such-source'])).toEqual([]);
    } finally {
      await engine.writeOpCheckpointRecord(failureOp, stopped, null);
      await engine.writeOpCheckpointRecord(failureOp, resumed, null);
      await engine.writeOpCheckpointRecord(cursorOp, resumed, null);
    }
  },
// end smoke: listManagedSyncPassStops
// smoke: listOrphanConnectorCheckpoints
  listOrphanConnectorCheckpoints: async () => {
    // Connector parents and retry parents whose keys are not loadable are sorted by operation and fingerprint; a loadable key is protected.
    const connector = 'managed-connector';
    const retry = 'managed-connector-retry';
    const orphan = 'smoke-orphan-connector-a';
    const protectedKey = 'smoke-orphan-connector-z';
    const retryRow = 'smoke-orphan-connector-retry';
    const bounds = { before: new Date(Date.now() + 60_000).toISOString(), minAgeDays: null, stateOp: 'smoke-connector-state' };
    try {
      await engine.writeOpCheckpointRecord(connector, protectedKey, [{ generation: 1 }]);
      await engine.writeOpCheckpointRecord(connector, orphan, [{ generation: 1 }]);
      await engine.writeOpCheckpointRecord(retry, retryRow, [{ checkpointKey: orphan }]);
      const rows = await engine.listOrphanConnectorCheckpoints([protectedKey], bounds, 10);
      expect(rows.map(row => [row.op, row.fingerprint])).toEqual([
        [connector, orphan],
        [retry, retryRow],
      ]);
      expect(await engine.listOrphanConnectorCheckpoints([protectedKey, orphan], bounds, 10)).toEqual([]);
    } finally {
      await engine.writeOpCheckpointRecord(connector, protectedKey, null);
      await engine.writeOpCheckpointRecord(connector, orphan, null);
      await engine.writeOpCheckpointRecord(retry, retryRow, null);
    }
  },
// end smoke: listOrphanConnectorCheckpoints
// smoke: listOverwriteCandidates
  listOverwriteCandidates: async () => {
    // A committed database edit archived by a committed managed-sync import is returned for its live page; a slug filter and a different source exclude it.
    const slug = 'smoke/listoverwritecandidates/page';
    const keys = ['smoke-list-overwrite-candidates'];
    const request = async (requestId: string, operation: string, intent: unknown, outcome: unknown) => {
      const source = await engine.readSourceMembership('default');
      await engine.lockPersistenceCounters(keys);
      const row = await engine.insertWriteRequest({ principalKind: 'local_cli', principalId: 'smoke-listoverwritecandidates', requestId, operation, sourceId: 'default', sourceIncarnation: source!.incarnation, pageId: null, slug, worktreeId: null, topologyGeneration: null, digest: 'f'.repeat(64), intent, authority: { scopes: ['write'] }, intentBytes: 10, terminalReservation: 4096, targetKind: 'page', protocolVersion: 1, admitterVersion: 'smoke', admitterHostId: null, counterKeys: keys, clientRequestId: null, state: 'queued', deferredRefreshId: null });
      await engine.completeWriteRow({ id: row.id, state: 'committed', outcome, errorCode: null, errorMessage: null, consumerVersion: 'smoke', consumerHostId: null, errorDetail: null, resultBytes: 100, counterKeys: keys, intentBytes: 10, retainedBytes: 100, terminalReservation: 4096, probePurges: false });
      return row.id;
    };
    const dbRequestId = '5b000000-0000-4000-8000-000000006701';
    const importRequestId = '5b000000-0000-4000-8000-000000006702';
    let pageId: number | null = null;
    try {
      const db = await request(dbRequestId, 'put_page', { kind: 'put_page' }, { persistence: { mode: 'database' } });
      const imported = await request(importRequestId, 'submit_job', { kind: 'managed_sync_import' }, { imported_file: true });
      pageId = Number((await engine.putPage(slug, { type: 'note', title: 'Overwritten', compiled_truth: 'the database edit', timeline: '' })).id);
      await engine.createVersion(slug);
      await engine.executeRaw('UPDATE page_versions SET write_request_id = $1::uuid, archived_write_request_id = $2::uuid WHERE page_id = $3', [db, imported, pageId]);
      await engine.executeRaw('UPDATE pages SET revision_write_request_id = $1::uuid WHERE id = $2', [imported, pageId]);
      const rows = await engine.listOverwriteCandidates('default', [slug], 10);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ page_id: pageId, slug, db_request_id: db, import_request_id: imported, db_outcome_known: true, compiled_truth: 'the database edit' });
      expect(await engine.listOverwriteCandidates('default', ['smoke/listoverwritecandidates/missing'], 10)).toEqual([]);
      expect(await engine.listOverwriteCandidates('smoke-no-such-source', null, 10)).toEqual([]);
    } finally {
      if (pageId !== null) await engine.executeRaw('DELETE FROM pages WHERE id = $1', [pageId]);
      await engine.executeRaw('DELETE FROM persistence_requests WHERE request_id::text = ANY($1::text[])', [[dbRequestId, importRequestId]]);
    }
  },
// end smoke: listOverwriteCandidates
// smoke: listUnfinishedManagedSyncCursors
  listUnfinishedManagedSyncCursors: async () => {
    // An unfinished cursor is listed unless a newer failure supersedes it; completed cursors are excluded.
    const cursor = 'managed-sync';
    const failure = 'managed-sync-failure';
    const open = 'smoke-unfinished-sync-open';
    const superseded = 'smoke-unfinished-sync-superseded';
    const done = 'smoke-unfinished-sync-done';
    try {
      await engine.writeOpCheckpointRecord(cursor, open, [{ done: false }]);
      await engine.writeOpCheckpointRecord(cursor, superseded, [{ done: false }]);
      await engine.writeOpCheckpointRecord(cursor, done, [{ done: true }]);
      await engine.writeOpCheckpointRecord(failure, superseded, [{ code: 'smoke_newer_failure' }]);
      expect(await engine.listUnfinishedManagedSyncCursors()).toEqual(expect.arrayContaining([open]));
      expect(await engine.listUnfinishedManagedSyncCursors()).not.toEqual(expect.arrayContaining([superseded, done]));
    } finally {
      for (const key of [open, superseded, done]) await engine.writeOpCheckpointRecord(cursor, key, null);
      await engine.writeOpCheckpointRecord(failure, superseded, null);
    }
  },
// end smoke: listUnfinishedManagedSyncCursors
