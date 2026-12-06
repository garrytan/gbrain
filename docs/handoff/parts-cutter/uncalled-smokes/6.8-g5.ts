// Seeded-PGLite smokes for 87 UNCALLED members on cut 6.8 (group g5 of 6), written on vorflux/part6-6.1-6.8 and
// checked there with all 539 smokes forward and in reverse order plus tsc (commit 5a2f77049b).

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

// smoke: completeSyncedRefresh
  completeSyncedRefresh: async () => {
    // A syncing refresh completes only once every member source sits at its target head; an unknown refresh or an already-completed one returns false.
    const src = 'smoke-p6-g5-synced-refresh';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    const wt = (await engine.executeRaw<{ id: string }>(`INSERT INTO persistence_worktrees(state) VALUES ('active') RETURNING id::text AS id`))[0]!.id;
    try {
      const refresh = (await engine.executeRaw<{ id: string }>(
        `INSERT INTO persistence_worktree_refreshes(worktree_id, source_ids, principal_id, owner_epoch, topology_generation, state, old_head, target_head, upstream_ref)
         VALUES ($1::uuid, ARRAY[$2]::text[], gen_random_uuid(), 0, 1, 'syncing', 'smoke-old', 'smoke-target', 'refs/smoke') RETURNING id::text AS id`, [wt, src]))[0]!.id;
      const state = async () => (await engine.executeRaw<{ state: string; done: boolean }>(`SELECT state, completed_at IS NOT NULL AS done FROM persistence_worktree_refreshes WHERE id = $1::uuid`, [refresh]))[0]!;
      expect(await engine.completeSyncedRefresh('00000000-0000-4000-8000-0000000065b0')).toBe(false);
      // The member is not at the target head yet.
      expect(await engine.completeSyncedRefresh(refresh)).toBe(false);
      expect((await state()).state).toBe('syncing');
      await engine.executeRaw(`UPDATE sources SET last_commit = 'smoke-target' WHERE id = $1`, [src]);
      expect(await engine.completeSyncedRefresh(refresh)).toBe(true);
      expect(await state()).toEqual({ state: 'completed', done: true });
      expect(await engine.completeSyncedRefresh(refresh)).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_worktree_refreshes WHERE worktree_id = $1::uuid`, [wt]);
      await engine.executeRaw(`DELETE FROM persistence_worktrees WHERE id = $1::uuid`, [wt]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: completeSyncedRefresh

// smoke: countHeldBehindImport
  countHeldBehindImport: async () => {
    // Counts the deferred writes held for a source's import and sums their intent bytes, optionally for one principal; no such writes is {count: 0, bytes: 0}.
    const src = 'smoke-p6-g5-held-import';
    await engine.executeRaw(`INSERT INTO sources(id, name, last_commit) VALUES ($1, $1, 'smoke-head')`, [src]);
    try {
      expect(await engine.countHeldBehindImport(src, null)).toEqual({ count: 0, bytes: 0 });
      const inc = (await engine.executeRaw<{ inc: string }>(`SELECT incarnation::text AS inc FROM sources WHERE id = $1`, [src]))[0]!.inc;
      const put = (principal: string, bytes: number, importFrom: string | null) => engine.executeRaw(
        `INSERT INTO persistence_requests(principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, state, intent_bytes, terminal_reservation, deferred_import_from)
         VALUES ('local_cli', $1, gen_random_uuid(), 'put_page', $2, $3::uuid, 'smoke-p6-g5/held', 'smoke-p6-g5-digest', '{}'::jsonb, 'deferred', $4, 0, $5)`, [principal, src, inc, bytes, importFrom]);
      await put('smoke-p6-g5-writer-a', 100, 'smoke-head');
      await put('smoke-p6-g5-writer-a', 20, 'smoke-head');
      await put('smoke-p6-g5-writer-b', 3, 'smoke-head');
      // Held for an import the source has already moved past: released, not counted.
      await put('smoke-p6-g5-writer-a', 7, 'smoke-older-head');
      expect(await engine.countHeldBehindImport(src, null)).toEqual({ count: 3, bytes: 123 });
      expect(await engine.countHeldBehindImport(src, { kind: 'local_cli', id: 'smoke-p6-g5-writer-a' })).toEqual({ count: 2, bytes: 120 });
      expect(await engine.countHeldBehindImport(src, { kind: 'oauth_client', id: 'smoke-p6-g5-writer-a' })).toEqual({ count: 0, bytes: 0 });
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_requests WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: countHeldBehindImport

// smoke: countOutstandingBySource
  countOutstandingBySource: async () => {
    // Counts a principal's queued/deferred/running/recovering writes per source, most first with a byte-order tie-break; committed writes and other principals do not count.
    const [s1, s2, s3] = ['smoke-p6-g5-out-a', 'smoke-p6-g5-out-b', 'smoke-p6-g5-out-c'];
    const principal = 'smoke-p6-g5-out-principal';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2), ($3, $3)`, [s1, s2, s3]);
    try {
      expect(await engine.countOutstandingBySource('local_cli', principal)).toEqual([]);
      const put = (who: string, src: string, state: string) => engine.executeRaw(
        `INSERT INTO persistence_requests(principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, state, intent_bytes, terminal_reservation)
         VALUES ('local_cli', $1, gen_random_uuid(), 'put_page', $2, gen_random_uuid(), 'smoke-p6-g5/out', 'smoke-p6-g5-digest', '{}'::jsonb, $3, 0, 0)`, [who, src, state]);
      await put(principal, s2, 'queued');
      await put(principal, s2, 'running');
      await put(principal, s1, 'deferred');
      await put(principal, s3, 'recovering');
      await put(principal, s3, 'committed');
      await put('smoke-p6-g5-out-other', s1, 'queued');
      expect(await engine.countOutstandingBySource('local_cli', principal)).toEqual([
        { source_id: s2, n: 2 }, { source_id: s1, n: 1 }, { source_id: s3, n: 1 },
      ]);
      expect(await engine.countOutstandingBySource('oauth_client', principal)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_requests WHERE source_id = ANY($1::text[])`, [[s1, s2, s3]]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = ANY($1::text[])`, [[s1, s2, s3]]);
    }
  },
// end smoke: countOutstandingBySource

// smoke: hasDeferralRoom
  hasDeferralRoom: async () => {
    // False only when a consumer renewed within the live window on the worktree's owner host lacks the capability; unknown worktrees and stale consumers leave room.
    const host = '00000000-0000-4000-8000-0000000065c1';
    const wt = (await engine.executeRaw<{ id: string }>(`INSERT INTO persistence_worktrees(owner_host_id) VALUES ($1::uuid) RETURNING id::text AS id`, [host]))[0]!.id;
    try {
      expect(await engine.hasDeferralRoom('00000000-0000-4000-8000-0000000065c2', 'smoke-cap', 60_000)).toBe(true);
      expect(await engine.hasDeferralRoom(wt, 'smoke-cap', 60_000)).toBe(true);
      await engine.executeRaw(
        `INSERT INTO persistence_consumers(host_id, pid, nonce, kind, mode, host_json_path, persistence_home, version, capabilities)
         VALUES ($1::uuid, 1, 'smoke-p6-g5-nonce', 'cli', 'full', '/smoke/host.json', '/smoke/home', 'smoke', ARRAY['smoke-cap']::text[])`, [host]);
      expect(await engine.hasDeferralRoom(wt, 'smoke-cap', 60_000)).toBe(true);
      expect(await engine.hasDeferralRoom(wt, 'smoke-other-cap', 60_000)).toBe(false);
      // A window shorter than the consumer's age does not count it as live.
      await engine.executeRaw(`UPDATE persistence_consumers SET renewed_at = now() - interval '1 hour' WHERE host_id = $1::uuid`, [host]);
      expect(await engine.hasDeferralRoom(wt, 'smoke-other-cap', 60_000)).toBe(true);
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_consumers WHERE host_id = $1::uuid`, [host]);
      await engine.executeRaw(`DELETE FROM persistence_worktrees WHERE id = $1::uuid`, [wt]);
    }
  },
// end smoke: hasDeferralRoom

// smoke: listWriteRequestsByRequestIds
  listWriteRequestsByRequestIds: async () => {
    // No ids short-circuits to []; known request ids come back in admission (sequence) order and unknown ids are omitted.
    const src = 'smoke-p6-g5-list-requests';
    const a = '00000000-0000-4000-8000-0000000065d1';
    const b = '00000000-0000-4000-8000-0000000065d2';
    try {
      expect(await engine.listWriteRequestsByRequestIds([])).toEqual([]);
      const put = (requestId: string, who: string) => engine.executeRaw(
        `INSERT INTO persistence_requests(principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation)
         VALUES ('local_cli', $2, $1::uuid, 'put_page', $3, gen_random_uuid(), 'smoke-p6-g5/list', 'smoke-p6-g5-digest', '{}'::jsonb, 0, 0)`, [requestId, who, src]);
      await put(b, 'smoke-p6-g5-writer-b');
      await put(a, 'smoke-p6-g5-writer-a');
      const rows = await engine.listWriteRequestsByRequestIds([a, b, '00000000-0000-4000-8000-0000000065d3']);
      expect(rows.map((r) => r.request_id)).toEqual([b, a]);
      expect(rows[0]).toMatchObject({ source_id: src, operation: 'put_page', state: 'queued' });
      expect((await engine.listWriteRequestsByRequestIds([a])).map((r) => r.principal_id)).toEqual(['smoke-p6-g5-writer-a']);
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_requests WHERE source_id = $1`, [src]);
    }
  },
// end smoke: listWriteRequestsByRequestIds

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

// smoke: readWorktreeAdmission
  readWorktreeAdmission: async () => {
    // An unknown worktree reads as no worktree, no refresh, unbound; a known one reports its state and epoch, its active refresh, and whether the source binding holds.
    const src = 'smoke-p6-g5-admission';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    const wt = (await engine.executeRaw<{ id: string }>(`INSERT INTO persistence_worktrees(state) VALUES ('active') RETURNING id::text AS id`))[0]!.id;
    try {
      const inc = (await engine.executeRaw<{ inc: string }>(`SELECT incarnation::text AS inc FROM sources WHERE id = $1`, [src]))[0]!.inc;
      const key = { worktreeId: wt, sourceId: src, sourceIncarnation: inc, topologyGeneration: 1 };
      const missing = await engine.readWorktreeAdmission({ ...key, worktreeId: '00000000-0000-4000-8000-0000000065e0' });
      expect(missing).toEqual({ worktree: null, refresh: null, bound: false });
      expect(await engine.readWorktreeAdmission(key)).toEqual({ worktree: { state: 'active', owner_epoch: '0' }, refresh: null, bound: false });
      await engine.executeRaw(`INSERT INTO persistence_source_bindings(source_id, source_incarnation, worktree_id, topology_generation) VALUES ($1, $2::uuid, $3::uuid, 1)`, [src, inc, wt]);
      const refresh = (await engine.executeRaw<{ id: string }>(
        `INSERT INTO persistence_worktree_refreshes(worktree_id, source_ids, principal_id, owner_epoch, topology_generation, state, old_head, target_head, upstream_ref)
         VALUES ($1::uuid, ARRAY[$2]::text[], gen_random_uuid(), 0, 1, 'draining', 'smoke-old', 'smoke-target', 'refs/smoke') RETURNING id::text AS id`, [wt, src]))[0]!.id;
      const admitted = await engine.readWorktreeAdmission(key);
      expect(admitted.worktree).toEqual({ state: 'active', owner_epoch: '0' });
      expect(admitted.refresh).toEqual({ id: refresh, state: 'draining', source_ids: [src] });
      expect(admitted.bound).toBe(true);
      expect((await engine.readWorktreeAdmission({ ...key, topologyGeneration: 2 })).bound).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_worktree_refreshes WHERE worktree_id = $1::uuid`, [wt]);
      await engine.executeRaw(`DELETE FROM persistence_source_bindings WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM persistence_worktrees WHERE id = $1::uuid`, [wt]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: readWorktreeAdmission

// smoke: readWriteRequestProgress
  readWriteRequestProgress: async () => {
    // An unknown request id reads null; a known one reads its progress columns (state, error, deferral) as stored.
    const src = 'smoke-p6-g5-progress';
    const id = '00000000-0000-4000-8000-0000000065f1';
    try {
      expect(await engine.readWriteRequestProgress('00000000-0000-4000-8000-0000000065f2')).toBeNull();
      await engine.executeRaw(
        `INSERT INTO persistence_requests(id, principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, state, intent_bytes, terminal_reservation, error_code, error_message, blocked_reason)
         VALUES ($1::uuid, 'local_cli', 'smoke-p6-g5-writer', gen_random_uuid(), 'put_page', $2, gen_random_uuid(), 'smoke-p6-g5/progress', 'smoke-p6-g5-digest', '{}'::jsonb, 'failed', 0, 0, 'smoke_code', 'smoke message', 'smoke blocked')`, [id, src]);
      const progress = await engine.readWriteRequestProgress(id);
      expect(progress).toMatchObject({ state: 'failed', error_code: 'smoke_code', error_message: 'smoke message', blocked_reason: 'smoke blocked', outcome: null, deferred_refresh_id: null, deferred_import_from: null });
      expect(Object.keys(progress!).sort()).toEqual(['blocked_reason', 'completed_at', 'deferred_import_from', 'deferred_refresh_id', 'error_code', 'error_message', 'outcome', 'state', 'updated_at']);
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_requests WHERE source_id = $1`, [src]);
    }
  },
// end smoke: readWriteRequestProgress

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

// smoke: countDerivedFactTaint
  countDerivedFactTaint: async () => {
    // Counts facts whose write origin carries taint_inputs, and how many of those are external_untrusted; adding one of each moves the counts by exactly one.
    const src = 'smoke-p6-g5-taint';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const before = await engine.countDerivedFactTaint();
      expect(Number.isInteger(before.derived)).toBe(true);
      expect(before.external).toBeLessThanOrEqual(before.derived);
      const a = await engine.insertFact({ fact: 'smoke-p6-g5 tainted external', source: 'smoke-p6-g5' }, { source_id: src });
      const b = await engine.insertFact({ fact: 'smoke-p6-g5 tainted kept', source: 'smoke-p6-g5' }, { source_id: src });
      await engine.insertFact({ fact: 'smoke-p6-g5 untainted', source: 'smoke-p6-g5' }, { source_id: src });
      // A raw write may only lower a tier (a raise is refused), so one row is lowered and the other keeps its stamped default.
      await engine.executeRaw(`UPDATE facts SET write_origin = '{"taint_inputs":["x"]}'::jsonb, trust_tier = 'external_untrusted' WHERE id = $1`, [a.id]);
      await engine.executeRaw(`UPDATE facts SET write_origin = '{"taint_inputs":["x"]}'::jsonb WHERE id = $1`, [b.id]);
      const after = await engine.countDerivedFactTaint();
      expect(after.derived).toBe(before.derived + 2);
      expect(after.external).toBe(before.external + 1);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: countDerivedFactTaint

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

// smoke: listActiveFactIdsOfPage
  listActiveFactIdsOfPage: async () => {
    // Returns the ids of a page coordinate's unexpired facts only; an expired fact, another page, or an unknown page never appears.
    const src = 'smoke-p6-g5-active-ids';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const { ids } = await engine.insertFacts([
        { fact: 'smoke-p6-g5 active one', source: 'smoke-p6-g5', row_num: 1, source_markdown_slug: 'smoke-p6-g5/page' },
        { fact: 'smoke-p6-g5 expired two', source: 'smoke-p6-g5', row_num: 2, source_markdown_slug: 'smoke-p6-g5/page', expired_at: new Date('2020-01-01T00:00:00Z') },
        { fact: 'smoke-p6-g5 other page', source: 'smoke-p6-g5', row_num: 1, source_markdown_slug: 'smoke-p6-g5/other' },
      ], { source_id: src });
      const got = await engine.listActiveFactIdsOfPage(src, 'smoke-p6-g5/page');
      expect(got.map((r) => Number(r.id))).toEqual([ids[0]!]);
      expect(await engine.listActiveFactIdsOfPage(src, 'smoke-p6-g5/missing')).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listActiveFactIdsOfPage

// smoke: listActiveFactsForEntity
  listActiveFactsForEntity: async () => {
    // Returns an entity's unexpired, unlapsed facts highest confidence first, capped at the limit; expired and lapsed facts are left out.
    const src = 'smoke-p6-g5-entity-facts';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      expect(await engine.listActiveFactsForEntity(src, 'smoke-p6-g5/ent', 10)).toEqual([]);
      const base = { source: 'smoke-p6-g5', entity_slug: 'smoke-p6-g5/ent' };
      await engine.insertFact({ ...base, fact: 'smoke-p6-g5 low', confidence: 0.2, context: 'ctx-low' }, { source_id: src });
      await engine.insertFact({ ...base, fact: 'smoke-p6-g5 high', confidence: 0.9 }, { source_id: src });
      await engine.insertFact({ ...base, fact: 'smoke-p6-g5 mid', confidence: 0.5 }, { source_id: src });
      await engine.insertFact({ ...base, fact: 'smoke-p6-g5 lapsed', confidence: 1, valid_until: new Date('2020-01-01T00:00:00Z') }, { source_id: src });
      const gone = await engine.insertFact({ ...base, fact: 'smoke-p6-g5 expired', confidence: 1 }, { source_id: src });
      await engine.executeRaw(`UPDATE facts SET expired_at = '2020-01-01T00:00:00Z' WHERE id = $1`, [gone.id]);
      const all = await engine.listActiveFactsForEntity(src, 'smoke-p6-g5/ent', 10);
      expect(all.map((r) => r.fact)).toEqual(['smoke-p6-g5 high', 'smoke-p6-g5 mid', 'smoke-p6-g5 low']);
      expect(all[2]!.context).toBe('ctx-low');
      expect(all[0]!.context).toBeNull();
      expect((await engine.listActiveFactsForEntity(src, 'smoke-p6-g5/ent', 1)).map((r) => r.fact)).toEqual(['smoke-p6-g5 high']);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listActiveFactsForEntity

// smoke: listCanonicalFenceRowNums
  listCanonicalFenceRowNums: async () => {
    // Returns the fence row numbers a page coordinate's facts hold (expired ones too); facts with no row number, other pages and unknown pages add none.
    const src = 'smoke-p6-g5-fence-rows';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      expect(await engine.listCanonicalFenceRowNums(src, 'smoke-p6-g5/page')).toEqual([]);
      await engine.insertFacts([
        { fact: 'smoke-p6-g5 row three', source: 'smoke-p6-g5', row_num: 3, source_markdown_slug: 'smoke-p6-g5/page' },
        { fact: 'smoke-p6-g5 row one', source: 'smoke-p6-g5', row_num: 1, source_markdown_slug: 'smoke-p6-g5/page', expired_at: new Date('2020-01-01T00:00:00Z') },
        { fact: 'smoke-p6-g5 row other', source: 'smoke-p6-g5', row_num: 7, source_markdown_slug: 'smoke-p6-g5/other' },
      ], { source_id: src });
      await engine.insertFact({ fact: 'smoke-p6-g5 no row', source: 'smoke-p6-g5', entity_slug: 'smoke-p6-g5/page' }, { source_id: src });
      const rows = await engine.listCanonicalFenceRowNums(src, 'smoke-p6-g5/page');
      expect(rows.map((r) => r.row_num).sort((a, b) => a - b)).toEqual([1, 3]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listCanonicalFenceRowNums

// smoke: listFactIdsStillOnPage
  listFactIdsStillOnPage: async () => {
    // Of the given fact ids, returns only the unexpired ones now on the named page; expired facts, facts on another page and unknown ids are dropped.
    const src = 'smoke-p6-g5-still-on-page';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const { ids } = await engine.insertFacts([
        { fact: 'smoke-p6-g5 here', source: 'smoke-p6-g5', row_num: 1, source_markdown_slug: 'smoke-p6-g5/page' },
        { fact: 'smoke-p6-g5 expired here', source: 'smoke-p6-g5', row_num: 2, source_markdown_slug: 'smoke-p6-g5/page', expired_at: new Date('2020-01-01T00:00:00Z') },
        { fact: 'smoke-p6-g5 elsewhere', source: 'smoke-p6-g5', row_num: 1, source_markdown_slug: 'smoke-p6-g5/other' },
      ], { source_id: src });
      expect(await engine.listFactIdsStillOnPage([], 'smoke-p6-g5/page')).toEqual([]);
      const got = await engine.listFactIdsStillOnPage([...ids, 999_999_999], 'smoke-p6-g5/page');
      expect(got.map((r) => Number(r.id))).toEqual([ids[0]!]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listFactIdsStillOnPage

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

// smoke: listFactsForRelevance
  listFactsForRelevance: async () => {
    // The entity arm pools a named entity's active facts, the entity_ended arm its ended ones, and the keyword arm facts that match the terms; with no vector similarity is null.
    const src = 'smoke-p6-g5-relevance';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const scope = { sourceId: src, worldOnly: false, excludePrivate: false };
      const entity = { sourceId: src, slug: 'smoke-p6-g5/ent' };
      expect(await engine.listFactsForRelevance({ arm: 'entity', scope, vector: null, entity, limit: 10 })).toEqual([]);
      const base = { source: 'smoke-p6-g5', entity_slug: 'smoke-p6-g5/ent', valid_from: new Date('2020-01-01T00:00:00Z') };
      await engine.insertFact({ ...base, fact: 'smoke-p6-g5 zebra stripes are active' }, { source_id: src });
      await engine.insertFact({ ...base, fact: 'smoke-p6-g5 ended claim', valid_until: new Date('2021-01-01T00:00:00Z') }, { source_id: src });
      await engine.insertFact({ ...base, fact: 'smoke-p6-g5 other entity', entity_slug: 'smoke-p6-g5/other' }, { source_id: src });
      const active = await engine.listFactsForRelevance({ arm: 'entity', scope, vector: null, entity, limit: 10 });
      expect(active.map((r) => r.fact)).toEqual(['smoke-p6-g5 zebra stripes are active']);
      expect(active[0]).toMatchObject({ source_id: src, entity_slug: 'smoke-p6-g5/ent', similarity: null });
      const ended = await engine.listFactsForRelevance({ arm: 'entity_ended', scope, vector: null, entity, limit: 10 });
      expect(ended.map((r) => r.fact)).toEqual(['smoke-p6-g5 ended claim']);
      const keyword = await engine.listFactsForRelevance({ arm: 'keyword', scope, vector: null, terms: 'zebra', limit: 10 });
      expect(keyword.map((r) => r.fact)).toEqual(['smoke-p6-g5 zebra stripes are active']);
      expect(await engine.listFactsForRelevance({ arm: 'keyword', scope, vector: null, terms: 'qqqnomatch', limit: 10 })).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listFactsForRelevance

// smoke: listLinkIdsOnPage
  listLinkIdsOnPage: async () => {
    // Of the given link ids, returns those that start at the page; the seeded fund-a to fund-b link starts at fund-a and not at fund-b, and unknown ids are dropped.
    const link = (await engine.executeRaw<{ id: number }>(
      `SELECT l.id FROM links l JOIN pages f ON f.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id WHERE f.slug = 'wiki/vc/fund-a' AND t.slug = 'wiki/vc/fund-b'`))[0]!.id;
    expect(await engine.listLinkIdsOnPage([link, 999_999_999], fundAPageId)).toEqual([{ id: link }]);
    expect(await engine.listLinkIdsOnPage([link], String(fundAPageId))).toEqual([{ id: link }]);
    expect(await engine.listLinkIdsOnPage([link], 999_999_999)).toEqual([]);
    expect(await engine.listLinkIdsOnPage([], fundAPageId)).toEqual([]);
  },
// end smoke: listLinkIdsOnPage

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

// smoke: listOwnLinkIds
  listOwnLinkIds: async () => {
    // Returns the ids of the links a page itself owns: the seeded fund-a page owns its one link to fund-b, fund-b and an unknown page own none.
    const link = (await engine.executeRaw<{ id: number }>(
      `SELECT l.id FROM links l JOIN pages f ON f.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id WHERE f.slug = 'wiki/vc/fund-a' AND t.slug = 'wiki/vc/fund-b'`))[0]!.id;
    expect(await engine.listOwnLinkIds(fundAPageId)).toEqual([{ id: link }]);
    expect(await engine.listOwnLinkIds(String(fundAPageId))).toEqual([{ id: link }]);
    const fundB = (await engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE slug = 'wiki/vc/fund-b'`))[0]!.id;
    expect(await engine.listOwnLinkIds(fundB)).toEqual([]);
    expect(await engine.listOwnLinkIds(999_999_999)).toEqual([]);
  },
// end smoke: listOwnLinkIds

// smoke: listOwnerTierFacts
  listOwnerTierFacts: async () => {
    // Of the given fact ids, returns those whose stored trust tier ranks at or above the floor; no ids gives [], an unknown floor is refused.
    const src = 'smoke-p6-g5-owner-tier';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const hi = await engine.insertFact({ fact: 'smoke-p6-g5 default tier', source: 'smoke-p6-g5' }, { source_id: src });
      const lo = await engine.insertFact({ fact: 'smoke-p6-g5 untrusted', source: 'smoke-p6-g5' }, { source_id: src });
      // A raw write may only lower a tier, so `lo` is lowered and `hi` keeps the default tier a fresh fact is stamped with.
      await engine.executeRaw(`UPDATE facts SET trust_tier = 'external_untrusted' WHERE id = $1`, [lo.id]);
      expect(await engine.listOwnerTierFacts({ ids: [], floor: 'unknown' })).toEqual([]);
      expect(await engine.listOwnerTierFacts({ ids: [hi.id, lo.id, 999_999_999], floor: 'unknown' })).toEqual([hi.id]);
      expect((await engine.listOwnerTierFacts({ ids: [hi.id, lo.id], floor: 'external_untrusted' })).sort((a, b) => a - b)).toEqual([hi.id, lo.id].sort((a, b) => a - b));
      expect(await engine.listOwnerTierFacts({ ids: [hi.id, lo.id], floor: 'user_confirmed' })).toEqual([]);
      await expect(engine.listOwnerTierFacts({ ids: [hi.id], floor: 'no_such_tier' as unknown as 'unknown' })).rejects.toThrow('unknown trust tier');
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listOwnerTierFacts

// smoke: listPhantomFactRows
  listPhantomFactRows: async () => {
    // Returns every facts row of a page coordinate (expired too) with its fence row number, null when it has none; other pages and unknown pages add nothing.
    const src = 'smoke-p6-g5-phantom-rows';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      expect(await engine.listPhantomFactRows(src, 'smoke-p6-g5/page')).toEqual([]);
      const { ids } = await engine.insertFacts([
        { fact: 'smoke-p6-g5 row two', source: 'smoke-p6-g5', row_num: 2, source_markdown_slug: 'smoke-p6-g5/page' },
        { fact: 'smoke-p6-g5 row nine expired', source: 'smoke-p6-g5', row_num: 9, source_markdown_slug: 'smoke-p6-g5/page', expired_at: new Date('2020-01-01T00:00:00Z') },
        { fact: 'smoke-p6-g5 row other', source: 'smoke-p6-g5', row_num: 4, source_markdown_slug: 'smoke-p6-g5/other' },
      ], { source_id: src });
      const rows = await engine.listPhantomFactRows(src, 'smoke-p6-g5/page');
      expect(rows.map((r) => [Number(r.id), r.row_num]).sort((a, b) => a[0]! - b[0]!)).toEqual([[ids[0]!, 2], [ids[1]!, 9]]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listPhantomFactRows

// smoke: listRootPageSlugsAfter
  listRootPageSlugsAfter: async () => {
    // Returns the source's live root-level slugs past the cursor in byte order, skipping held slugs and slugs with a slash, at most `take`; a deleted page is skipped.
    const src = 'smoke-p6-g5-root-slugs';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      expect(await engine.listRootPageSlugsAfter(src, 10, [], '')).toEqual([]);
      for (const slug of ['smoke-p6-g5-b', 'smoke-p6-g5-a', 'smoke-p6-g5-c', 'smoke-p6-g5-d', 'smoke-p6-g5/nested']) {
        await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'smoke body' }, { sourceId: src });
      }
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE source_id = $1 AND slug = 'smoke-p6-g5-d'`, [src]);
      expect((await engine.listRootPageSlugsAfter(src, 10, [], '')).map((r) => r.slug)).toEqual(['smoke-p6-g5-a', 'smoke-p6-g5-b', 'smoke-p6-g5-c']);
      expect((await engine.listRootPageSlugsAfter(src, 10, ['smoke-p6-g5-b'], 'smoke-p6-g5-a')).map((r) => r.slug)).toEqual(['smoke-p6-g5-c']);
      expect((await engine.listRootPageSlugsAfter(src, 2, [], '')).map((r) => r.slug)).toEqual(['smoke-p6-g5-a', 'smoke-p6-g5-b']);
      expect(await engine.listRootPageSlugsAfter(src, 10, [], 'smoke-p6-g5-c')).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listRootPageSlugsAfter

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

// smoke: matchSavedFacts
  matchSavedFacts: async () => {
    // Returns active facts of the listed sources that share the query's words, with the matched word indexes; expired facts, other sources and non-matching words are left out.
    const src = 'smoke-p6-g5-saved-facts';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const query = { sources: [src], terms: ['quokka'], pats: [null], cue: 'smoke-p6-g5-never-matches-cue', supersede: false, excludePrivate: false, worldOnly: false };
      expect(await engine.matchSavedFacts(query)).toEqual([]);
      const live = await engine.insertFact({ fact: 'smoke-p6-g5 the quokka lives on an island', source: 'smoke-p6-g5', entity_slug: 'smoke-p6-g5/animal' }, { source_id: src });
      const gone = await engine.insertFact({ fact: 'smoke-p6-g5 an expired quokka claim', source: 'smoke-p6-g5' }, { source_id: src });
      await engine.executeRaw(`UPDATE facts SET expired_at = '2020-01-01T00:00:00Z' WHERE id = $1`, [gone.id]);
      await engine.insertFact({ fact: 'smoke-p6-g5 unrelated claim about wombats', source: 'smoke-p6-g5' }, { source_id: src });
      const rows = await engine.matchSavedFacts(query);
      expect(rows.map((r) => Number(r.id))).toEqual([live.id]);
      expect(rows[0]).toMatchObject({ fact: 'smoke-p6-g5 the quokka lives on an island', entity_slug: 'smoke-p6-g5/animal', cue: false });
      expect(rows[0]!.matched).toEqual([1]);
      expect(await engine.matchSavedFacts({ ...query, sources: ['smoke-p6-g5-no-such-source'] })).toEqual([]);
      expect(await engine.matchSavedFacts({ ...query, terms: ['wombat'] })).toHaveLength(1);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: matchSavedFacts

// smoke: maxFenceRowNumOfPage
  maxFenceRowNumOfPage: async () => {
    // Returns the largest fence row number a page coordinate's facts hold, 0 for a page with none; other pages do not count.
    const src = 'smoke-p6-g5-max-fence';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      expect(await engine.maxFenceRowNumOfPage(src, 'smoke-p6-g5/page')).toBe(0);
      await engine.insertFacts([
        { fact: 'smoke-p6-g5 row two', source: 'smoke-p6-g5', row_num: 2, source_markdown_slug: 'smoke-p6-g5/page' },
        { fact: 'smoke-p6-g5 row six', source: 'smoke-p6-g5', row_num: 6, source_markdown_slug: 'smoke-p6-g5/page' },
        { fact: 'smoke-p6-g5 row other', source: 'smoke-p6-g5', row_num: 40, source_markdown_slug: 'smoke-p6-g5/other' },
      ], { source_id: src });
      expect(await engine.maxFenceRowNumOfPage(src, 'smoke-p6-g5/page')).toBe(6);
      expect(await engine.maxFenceRowNumOfPage(src, 'smoke-p6-g5/other')).toBe(40);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: maxFenceRowNumOfPage

// smoke: moveFactToPage
  moveFactToPage: async () => {
    // Points a fact at another page under a row number; with a null row number it leaves the fence and is expired; a fact of another source is not touched.
    const src = 'smoke-p6-g5-move-fact';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const { ids } = await engine.insertFacts([
        { fact: 'smoke-p6-g5 movable', source: 'smoke-p6-g5', entity_slug: 'smoke-p6-g5/from', row_num: 1, source_markdown_slug: 'smoke-p6-g5/from' },
      ], { source_id: src });
      const read = async () => (await engine.executeRaw<{ entity_slug: string; slug: string; row_num: number | null; expired: boolean }>(
        `SELECT entity_slug, source_markdown_slug AS slug, row_num, expired_at IS NOT NULL AS expired FROM facts WHERE id = $1`, [ids[0]!]))[0]!;
      expect(await engine.moveFactToPage('smoke-p6-g5-no-such-source', ids[0]!, 'smoke-p6-g5/elsewhere', 4)).toBeUndefined();
      expect(await read()).toEqual({ entity_slug: 'smoke-p6-g5/from', slug: 'smoke-p6-g5/from', row_num: 1, expired: false });
      await engine.moveFactToPage(src, ids[0]!, 'smoke-p6-g5/to', 4);
      expect(await read()).toEqual({ entity_slug: 'smoke-p6-g5/to', slug: 'smoke-p6-g5/to', row_num: 4, expired: false });
      await engine.moveFactToPage(src, ids[0]!, 'smoke-p6-g5/to', null);
      expect(await read()).toEqual({ entity_slug: 'smoke-p6-g5/to', slug: 'smoke-p6-g5/to', row_num: null, expired: true });
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: moveFactToPage

// smoke: pageHasTimelineEntries
  pageHasTimelineEntries: async () => {
    // True once a page has a timeline entry, false before; a null or unknown page has none.
    const slug = 'smoke-p6-g5/timeline-page';
    try {
      const page = await engine.putPage(slug, { type: 'note', title: 'Smoke timeline page', compiled_truth: 'smoke body' });
      expect(await engine.pageHasTimelineEntries(page.id)).toBe(false);
      expect(await engine.pageHasTimelineEntries(null)).toBe(false);
      expect(await engine.pageHasTimelineEntries(999_999_999)).toBe(false);
      await engine.executeRaw(`INSERT INTO timeline_entries(page_id, date, summary) VALUES ($1, '2020-01-01', 'smoke entry')`, [page.id]);
      expect(await engine.pageHasTimelineEntries(page.id)).toBe(true);
      expect(await engine.pageHasTimelineEntries(String(page.id))).toBe(true);
      expect(await engine.pageHasTimelineEntries(fundAPageId)).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE slug = $1`, [slug]);
    }
  },
// end smoke: pageHasTimelineEntries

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

// smoke: readFactForOwnerAction
  readFactForOwnerAction: async () => {
    // Returns the stored row an owner action targets (source, tier, claim, entity, expiry), or null when no fact has the id.
    const src = 'smoke-p6-g5-owner-action';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      expect(await engine.readFactForOwnerAction(999_999_999)).toBeNull();
      const fact = await engine.insertFact({ fact: 'smoke-p6-g5 owner target', source: 'smoke-p6-g5', entity_slug: 'smoke-p6-g5/ent', kind: 'preference' }, { source_id: src });
      const row = await engine.readFactForOwnerAction(fact.id);
      expect(row).toMatchObject({ source_id: src, fact: 'smoke-p6-g5 owner target', entity_slug: 'smoke-p6-g5/ent', kind: 'preference', expired_at: null, superseded_by: null });
      expect(Number(row!.id)).toBe(fact.id);
      expect(typeof row!.trust_tier).toBe('string');
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: readFactForOwnerAction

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

// smoke: repointInboundLinks
  repointInboundLinks: async () => {
    // Moves the links that point at the phantom page onto the canonical page, skipping one the canonical page already has.
    const slugs = ['smoke-p6-g5/in-phantom', 'smoke-p6-g5/in-canonical', 'smoke-p6-g5/in-src-a', 'smoke-p6-g5/in-src-b'];
    try {
      const [phantom, canonical, a, b] = await Promise.all(slugs.map((slug) => engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'smoke body' })));
      await engine.executeRaw(`INSERT INTO links(from_page_id, to_page_id, link_type) VALUES ($1, $2, 'mentions'), ($3, $2, 'mentions'), ($3, $4, 'mentions')`, [a!.id, phantom!.id, b!.id, canonical!.id]);
      const targets = async (from: number) => (await engine.executeRaw<{ to_page_id: number }>(`SELECT to_page_id FROM links WHERE from_page_id = $1 ORDER BY to_page_id`, [from])).map((r) => r.to_page_id);
      expect(await engine.repointInboundLinks(phantom!.id, canonical!.id)).toBeUndefined();
      expect(await targets(a!.id)).toEqual([canonical!.id]);
      // b already linked to the canonical page, so its link to the phantom is the duplicate that stays put.
      expect(await targets(b!.id)).toEqual([phantom!.id, canonical!.id].sort((x, y) => x - y));
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE slug = ANY($1::text[])`, [slugs]);
    }
  },
// end smoke: repointInboundLinks

// smoke: repointOutboundLinks
  repointOutboundLinks: async () => {
    // Moves the links that start at the phantom page onto the canonical page, skipping one the canonical page already has.
    const slugs = ['smoke-p6-g5/out-phantom', 'smoke-p6-g5/out-canonical', 'smoke-p6-g5/out-x', 'smoke-p6-g5/out-y'];
    try {
      const [phantom, canonical, x, y] = await Promise.all(slugs.map((slug) => engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'smoke body' })));
      await engine.executeRaw(`INSERT INTO links(from_page_id, to_page_id, link_type) VALUES ($1, $2, 'mentions'), ($1, $3, 'mentions'), ($4, $3, 'mentions')`, [phantom!.id, x!.id, y!.id, canonical!.id]);
      const from = async (to: number) => (await engine.executeRaw<{ from_page_id: number }>(`SELECT from_page_id FROM links WHERE to_page_id = $1 ORDER BY from_page_id`, [to])).map((r) => r.from_page_id);
      expect(await engine.repointOutboundLinks(phantom!.id, canonical!.id)).toBeUndefined();
      expect(await from(x!.id)).toEqual([canonical!.id]);
      // The canonical page already linked to y, so the phantom's duplicate stays put.
      expect((await from(y!.id)).sort((p, q) => p - q)).toEqual([phantom!.id, canonical!.id].sort((p, q) => p - q));
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE slug = ANY($1::text[])`, [slugs]);
    }
  },
// end smoke: repointOutboundLinks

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

// smoke: countDeadDreamSubmissionRows
  countDeadDreamSubmissionRows: async () => {
    // Counts dead dream subagent jobs per base key as distinct queues inside the window, most deaths first; a reset time at or after the death hides it, and an old death never counts.
    const ids: number[] = [];
    const job = async (key: string, queue: string, status: string, source: string, ageHours: number, tokens = 0): Promise<void> => {
      const [r] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO minion_jobs(name, queue, status, idempotency_key, data, finished_at, tokens_input, submission_authority)
         VALUES ('subagent', $1, $2, $3, jsonb_build_object('source_id', $4::text), now() - ($5::double precision * interval '1 hour'), $6, '{"version":1,"kind":"application"}'::jsonb) RETURNING id`,
        [queue, status, key, source, ageHours, tokens]);
      ids.push(r!.id);
    };
    const spec = { keyPrefixes: ['smoke-p6-g5-syn:', 'smoke-p6-g5-pattern:'] as [string, string], patternsSourcePrefix: 'smoke-p6-g5-persrc:', synthFilePrefix: 'smoke-p6-g5-file:', resets: {}, windowHours: 24 };
    const mine = async (s: typeof spec) => (await engine.countDeadDreamSubmissionRows(s)).filter((r) => r.base_key.startsWith('smoke-p6-g5-'));
    try {
      expect(await mine(spec)).toEqual([]);
      await job('smoke-p6-g5-syn:k1:c1of2', 'smoke-p6-g5-q1', 'dead', 'default', 1);
      await job('smoke-p6-g5-syn:k1:c2of2', 'smoke-p6-g5-q2', 'dead', 'default', 2);
      await job('smoke-p6-g5-syn:old', 'smoke-p6-g5-q1', 'dead', 'default', 48);
      await job('smoke-p6-g5-syn:gone', 'smoke-p6-g5-q1', 'cancelled', 'default', 1);
      await job('smoke-p6-g5-pattern:x', 'smoke-p6-g5-q1', 'dead', 'srcA', 1);
      await job('smoke-p6-g5-pattern:y', 'smoke-p6-g5-q3', 'cancelled', 'srcA', 1, 5);
      const rows = await mine(spec);
      expect(rows.map((r) => [r.base_key, r.dead_submissions])).toEqual([['smoke-p6-g5-persrc:srcA', 2], ['smoke-p6-g5-syn:k1', 2]]);
      expect(typeof rows[0]!.last_dead_at).toBe('string');
      // A reset stamped after the deaths hides that key; one stamped before them leaves it.
      const later = new Date(Date.now() + 3_600_000).toISOString();
      expect((await mine({ ...spec, resets: { 'smoke-p6-g5-syn:k1': later } })).map((r) => r.base_key)).toEqual(['smoke-p6-g5-persrc:srcA']);
      const earlier = new Date(Date.now() - 100 * 3_600_000).toISOString();
      expect((await mine({ ...spec, resets: { 'smoke-p6-g5-syn:k1': earlier } })).map((r) => r.base_key)).toEqual(['smoke-p6-g5-persrc:srcA', 'smoke-p6-g5-syn:k1']);
      // A per-transcript row appears only once its deaths span two content keys.
      await job('smoke-p6-g5-syn:filename:a.txt:h1', 'smoke-p6-g5-q1', 'dead', 'default', 1);
      await job('smoke-p6-g5-syn:filename:b.txt:h1', 'smoke-p6-g5-q1', 'dead', 'default', 1);
      await job('smoke-p6-g5-syn:filename:a.txt:h2', 'smoke-p6-g5-q2', 'dead', 'default', 1);
      const files = (await mine(spec)).filter((r) => r.base_key.startsWith('smoke-p6-g5-file:'));
      expect(files.map((r) => [r.base_key, r.dead_submissions])).toEqual([['smoke-p6-g5-file:default:a.txt', 2]]);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE id = ANY($1::int[])`, [ids]);
    }
  },
// end smoke: countDeadDreamSubmissionRows

// smoke: killTimedOutJobs
  killTimedOutJobs: async () => {
    // Dead-letters only active jobs past timeout_at that still hold a live lease, counting the attempt and clearing the lock; unexpired, lapsed-lease, drain-lease and non-active jobs are left alone.
    const ids: number[] = [];
    const job = async (status: string, queue: string, timeoutAt: string, lockUntil: string): Promise<number> => {
      const [r] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO minion_jobs(name, queue, status, submission_authority, attempts_started, lock_token, lock_until, timeout_at, started_at)
         VALUES ('smoke-p6-g5-timeout', $1, $2, '{"version":1,"kind":"application"}'::jsonb, 1, 'smoke-p6-g5-token', now() + ($4::double precision * interval '1 minute'), now() + ($3::double precision * interval '1 minute'), now() - interval '1 hour') RETURNING id`,
        [queue, status, timeoutAt, lockUntil]);
      ids.push(r!.id);
      return r!.id;
    };
    try {
      expect(await engine.killTimedOutJobs()).toEqual([]);
      const victim = await job('active', 'smoke-p6-g5-q', '-5', '5');
      const future = await job('active', 'smoke-p6-g5-q', '5', '5');
      const lapsed = await job('active', 'smoke-p6-g5-q', '-5', '-5');
      const drain = await job('active', 'gbrain-drain-lease', '-5', '5');
      const waiting = await job('waiting', 'smoke-p6-g5-q', '-5', '5');
      const killed = await engine.killTimedOutJobs();
      expect(killed.map((r) => Number(r.id))).toEqual([victim]);
      expect(killed[0]).toMatchObject({ status: 'dead', error_text: 'timeout exceeded', attempts_made: 1, lock_token: null });
      const state = await engine.executeRaw<{ id: number; status: string }>(`SELECT id, status FROM minion_jobs WHERE id = ANY($1::int[]) ORDER BY id`, [[victim, future, lapsed, drain, waiting]]);
      expect(state.map((r) => [r.id, r.status])).toEqual([[victim, 'dead'], [future, 'active'], [lapsed, 'active'], [drain, 'active'], [waiting, 'waiting']]);
      expect(await engine.killTimedOutJobs()).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE id = ANY($1::int[])`, [ids]);
    }
  },
// end smoke: killTimedOutJobs

// smoke: killWallClockJobs
  killWallClockJobs: async () => {
    // Dead-letters active jobs running past twice their timeout_ms (else twice the lease times max_stalled), counting the attempt; a job inside its threshold, a not-yet-started job and the drain lease survive.
    const ids: number[] = [];
    const job = async (queue: string, timeoutMs: number | null, startedAgoMin: number | null): Promise<number> => {
      const [r] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO minion_jobs(name, queue, status, submission_authority, attempts_started, lock_token, lock_until, timeout_ms, max_stalled, started_at)
         VALUES ('smoke-p6-g5-wall', $1, 'active', '{"version":1,"kind":"application"}'::jsonb, 1, 'smoke-p6-g5-token', now() + interval '5 minutes', $2, 1,
                 CASE WHEN $3::double precision IS NULL THEN NULL ELSE now() - ($3::double precision * interval '1 minute') END) RETURNING id`,
        [queue, timeoutMs, startedAgoMin]);
      ids.push(r!.id);
      return r!.id;
    };
    try {
      expect(await engine.killWallClockJobs(1_000)).toEqual([]);
      const explicit = await job('smoke-p6-g5-q', 1_000, 60);
      const byLease = await job('smoke-p6-g5-q', null, 60);
      const roomy = await job('smoke-p6-g5-q', 10_000_000, 60);
      const unstarted = await job('smoke-p6-g5-q', 1_000, null);
      const drain = await job('gbrain-drain-lease', 1_000, 60);
      // A one-hour-old job with no timeout_ms is inside twice a one-day lease, so only the explicit-timeout job dies.
      const first = await engine.killWallClockJobs(86_400_000);
      expect(first.map((r) => Number(r.id))).toEqual([explicit]);
      expect(first[0]).toMatchObject({ status: 'dead', error_text: 'wall-clock timeout exceeded', attempts_made: 1, lock_token: null });
      const second = await engine.killWallClockJobs(1_000);
      expect(second.map((r) => Number(r.id))).toEqual([byLease]);
      const state = await engine.executeRaw<{ id: number; status: string }>(`SELECT id, status FROM minion_jobs WHERE id = ANY($1::int[]) ORDER BY id`, [[explicit, byLease, roomy, unstarted, drain]]);
      expect(state.map((r) => [r.id, r.status])).toEqual([[explicit, 'dead'], [byLease, 'dead'], [roomy, 'active'], [unstarted, 'active'], [drain, 'active']]);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE id = ANY($1::int[])`, [ids]);
    }
  },
// end smoke: killWallClockJobs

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

// smoke: deleteTakesByIds
  deleteTakesByIds: async () => {
    // Deletes exactly the listed takes whatever their page, leaving the page's other takes; an empty list deletes nothing.
    const slugs = ['smoke-p6-g5/del-takes-a', 'smoke-p6-g5/del-takes-b'];
    try {
      const [a, b] = await Promise.all(slugs.map((slug) => engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'smoke body' })));
      await engine.addTakesBatch([
        { page_id: a!.id, row_num: 1, claim: 'smoke-p6-g5 a1', kind: 'take', holder: 'world' },
        { page_id: a!.id, row_num: 2, claim: 'smoke-p6-g5 a2', kind: 'take', holder: 'world' },
        { page_id: b!.id, row_num: 1, claim: 'smoke-p6-g5 b1', kind: 'take', holder: 'world' },
      ]);
      const claims = async () => (await engine.executeRaw<{ claim: string }>(`SELECT claim FROM takes WHERE page_id = ANY($1::int[]) ORDER BY claim`, [[a!.id, b!.id]])).map((r) => r.claim);
      const ids = Object.fromEntries((await engine.executeRaw<{ id: number; claim: string }>(`SELECT id, claim FROM takes WHERE page_id = ANY($1::int[])`, [[a!.id, b!.id]])).map((r) => [r.claim, Number(r.id)]));
      expect(await engine.deleteTakesByIds([])).toBeUndefined();
      expect(await claims()).toEqual(['smoke-p6-g5 a1', 'smoke-p6-g5 a2', 'smoke-p6-g5 b1']);
      await engine.deleteTakesByIds([ids['smoke-p6-g5 a1']!, ids['smoke-p6-g5 b1']!, 999_999_999]);
      expect(await claims()).toEqual(['smoke-p6-g5 a2']);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE slug = ANY($1::text[])`, [slugs]);
    }
  },
// end smoke: deleteTakesByIds

// smoke: listTakeIdsLeavingFence
  listTakeIdsLeavingFence: async () => {
    // Names the page's takes a reconcile would drop: 'removed' keeps only the listed row numbers, 'replaced' keeps only takes stated at the same row with the same claim; other pages never count.
    const slugs = ['smoke-p6-g5/fence-takes-a', 'smoke-p6-g5/fence-takes-b'];
    try {
      const [a, b] = await Promise.all(slugs.map((slug) => engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'smoke body' })));
      await engine.addTakesBatch([
        { page_id: a!.id, row_num: 1, claim: 'smoke-p6-g5 one', kind: 'take', holder: 'world' },
        { page_id: a!.id, row_num: 2, claim: 'smoke-p6-g5 two', kind: 'take', holder: 'world' },
        { page_id: a!.id, row_num: 3, claim: 'smoke-p6-g5 three', kind: 'take', holder: 'world' },
        { page_id: b!.id, row_num: 9, claim: 'smoke-p6-g5 other page', kind: 'take', holder: 'world' },
      ]);
      const id = Object.fromEntries((await engine.executeRaw<{ id: number; row_num: number }>(`SELECT id, row_num FROM takes WHERE page_id = $1`, [a!.id])).map((r) => [r.row_num, Number(r.id)]));
      const sorted = (xs: number[]) => [...xs].sort((x, y) => x - y);
      expect(sorted(await engine.listTakeIdsLeavingFence(a!.id, { change: 'removed', rowNums: [1, 3] }))).toEqual([id[2]!]);
      expect(await engine.listTakeIdsLeavingFence(a!.id, { change: 'removed', rowNums: [1, 2, 3] })).toEqual([]);
      expect(sorted(await engine.listTakeIdsLeavingFence(a!.id, { change: 'removed', rowNums: [] }))).toEqual(sorted([id[1]!, id[2]!, id[3]!]));
      const replaced = await engine.listTakeIdsLeavingFence(a!.id, { change: 'replaced', rows: [{ row_num: 1, claim: 'smoke-p6-g5 one' }, { row_num: 2, claim: 'smoke-p6-g5 reworded' }, { row_num: 4, claim: 'smoke-p6-g5 three' }] });
      expect(sorted(replaced)).toEqual(sorted([id[2]!, id[3]!]));
      expect(await engine.listTakeIdsLeavingFence(999_999_999, { change: 'removed', rowNums: [] })).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE slug = ANY($1::text[])`, [slugs]);
    }
  },
// end smoke: listTakeIdsLeavingFence

// smoke: pageHasFrontmatterKey
  pageHasFrontmatterKey: async () => {
    // True only when the page's frontmatter has the top-level key, deleted page or not; a missing key, a nested key or an unknown page is false.
    const slug = 'smoke-p6-g5/fm-key';
    try {
      const page = await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'smoke body', frontmatter: { 'smoke-p6-g5-key': true, nested: { 'smoke-p6-g5-inner': 1 } } });
      expect(await engine.pageHasFrontmatterKey(page.id, 'smoke-p6-g5-key')).toBe(true);
      expect(await engine.pageHasFrontmatterKey(page.id, 'smoke-p6-g5-absent')).toBe(false);
      expect(await engine.pageHasFrontmatterKey(page.id, 'smoke-p6-g5-inner')).toBe(false);
      expect(await engine.pageHasFrontmatterKey(999_999_999, 'smoke-p6-g5-key')).toBe(false);
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE id = $1`, [page.id]);
      expect(await engine.pageHasFrontmatterKey(page.id, 'smoke-p6-g5-key')).toBe(true);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE slug = $1`, [slug]);
    }
  },
// end smoke: pageHasFrontmatterKey

// smoke: readPageTierRef
  readPageTierRef: async () => {
    // Returns a page's source, slug and stored trust tier even when it is soft-deleted, and null for an unknown id.
    const src = 'smoke-p6-g5-tier-ref';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const page = await engine.putPage('smoke-p6-g5/tier-ref', { type: 'note', title: 'tier ref', compiled_truth: 'smoke body' }, { sourceId: src });
      const stored = (await engine.executeRaw<{ trust_tier: string }>(`SELECT trust_tier FROM pages WHERE id = $1`, [page.id]))[0]!.trust_tier;
      expect<unknown>(await engine.readPageTierRef(page.id)).toEqual({ source_id: src, slug: 'smoke-p6-g5/tier-ref', trust_tier: stored });
      // A raw write may only lower a tier.
      await engine.executeRaw(`UPDATE pages SET trust_tier = 'external_untrusted', deleted_at = now() WHERE id = $1`, [page.id]);
      expect(await engine.readPageTierRef(page.id)).toEqual({ source_id: src, slug: 'smoke-p6-g5/tier-ref', trust_tier: 'external_untrusted' });
      expect(await engine.readPageTierRef(999_999_999)).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: readPageTierRef

// smoke: readPageTierRows
  readPageTierRows: async () => {
    // Returns one row per existing page id, deleted ones included, with source, slug and stored tier; unknown ids and an empty list add nothing.
    const src = 'smoke-p6-g5-tier-rows';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const a = await engine.putPage('smoke-p6-g5/tier-rows-a', { type: 'note', title: 'a', compiled_truth: 'smoke body' }, { sourceId: src });
      const b = await engine.putPage('smoke-p6-g5/tier-rows-b', { type: 'note', title: 'b', compiled_truth: 'smoke body' }, { sourceId: src });
      await engine.executeRaw(`UPDATE pages SET trust_tier = 'external_untrusted', deleted_at = now() WHERE id = $1`, [b.id]);
      expect(await engine.readPageTierRows([])).toEqual([]);
      const rows = await engine.readPageTierRows([b.id, a.id, 999_999_999]);
      expect(rows).toHaveLength(2);
      const byId = new Map(rows.map((r) => [r.id, r]));
      expect(byId.get(a.id)).toEqual({ id: a.id, source_id: src, slug: 'smoke-p6-g5/tier-rows-a', trust_tier: (await engine.readPageTierRef(a.id))!.trust_tier });
      expect(byId.get(b.id)).toEqual({ id: b.id, source_id: src, slug: 'smoke-p6-g5/tier-rows-b', trust_tier: 'external_untrusted' });
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: readPageTierRows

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

// smoke: readSourceWriteRow
  readSourceWriteRow: async () => {
    // Returns the source's incarnation, archived flag, checkout path and config kind and role; a source with none of them reads null fields, and an unknown id gives null.
    const plain = 'smoke-p6-g5-write-row-plain';
    const rich = 'smoke-p6-g5-write-row-rich';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [plain]);
    await engine.executeRaw(`INSERT INTO sources(id, name, local_path, archived, config) VALUES ($1, $1, '/smoke-p6-g5/checkout', true, '{"kind":"memory","role":"scratch"}'::jsonb)`, [rich]);
    try {
      const expected = async (id: string) => (await engine.executeRaw<{ incarnation: string }>(`SELECT incarnation::text AS incarnation FROM sources WHERE id = $1`, [id]))[0]!.incarnation;
      expect(await engine.readSourceWriteRow(plain)).toEqual({ incarnation: await expected(plain), archived: false, local_path: null, kind: null, role: null });
      expect(await engine.readSourceWriteRow(rich)).toEqual({ incarnation: await expected(rich), archived: true, local_path: '/smoke-p6-g5/checkout', kind: 'memory', role: 'scratch' });
      expect(await engine.readSourceWriteRow('smoke-p6-g5-write-row-nobody')).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = ANY($1::text[])`, [[plain, rich]]);
    }
  },
// end smoke: readSourceWriteRow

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

// smoke: readCycleListingInstant
  readCycleListingInstant: async () => {
    // Returns the cycle's listing instant as UTC ISO text with microseconds, never later than now and never more than ten minutes back.
    const before = Date.now();
    const at = await engine.readCycleListingInstant();
    const after = Date.now();
    expect(at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
    const ms = Date.parse(at!);
    expect(ms).toBeLessThanOrEqual(after + 1000);
    expect(ms).toBeGreaterThanOrEqual(before - 10 * 60_000 - 1000);
  },
// end smoke: readCycleListingInstant

// smoke: listSourceChangedPagesAfter
  listSourceChangedPagesAfter: async () => {
    // Lists a source's live pages after the (updated_at, slug) cursor by time then slug bytes, capped at the limit; null since gives every live page, and deleted pages and other sources stay out.
    const src = 'smoke-p6-g5-changed';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const at = new Map<string, string>([
        ['smoke-p6-g5/p-early', '2021-01-01T00:00:00.000001Z'], ['smoke-p6-g5/p-tie-b', '2021-01-02T00:00:00.500000Z'], ['smoke-p6-g5/p-tie-a', '2021-01-02T00:00:00.500000Z'],
        ['smoke-p6-g5/p-late', '2021-01-03T00:00:00.000000Z'], ['smoke-p6-g5/p-deleted', '2021-01-04T00:00:00.000000Z'],
      ]);
      for (const [slug, ts] of at) {
        const p = await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'smoke body' }, { sourceId: src });
        await engine.executeRaw(`UPDATE pages SET updated_at = $2::timestamptz WHERE id = $1`, [p.id, ts]);
      }
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE source_id = $1 AND slug = 'smoke-p6-g5/p-deleted'`, [src]);
      const slugs = async (since: string | null, slug: string, limit: number) => (await engine.listSourceChangedPagesAfter(src, since, slug, limit)).map((r) => r.slug);
      expect(await slugs(null, '', 10)).toEqual(['smoke-p6-g5/p-early', 'smoke-p6-g5/p-tie-a', 'smoke-p6-g5/p-tie-b', 'smoke-p6-g5/p-late']);
      expect(await slugs(null, '', 2)).toEqual(['smoke-p6-g5/p-early', 'smoke-p6-g5/p-tie-a']);
      const page = await engine.listSourceChangedPagesAfter(src, null, '', 2);
      expect(page[1]).toEqual({ slug: 'smoke-p6-g5/p-tie-a', updated_at: '2021-01-02T00:00:00.500000Z' });
      // The cursor is exclusive on (time, slug): the tie's second page follows its first.
      expect(await slugs(page[1]!.updated_at, page[1]!.slug, 10)).toEqual(['smoke-p6-g5/p-tie-b', 'smoke-p6-g5/p-late']);
      expect(await slugs('2021-01-03T00:00:00.000000Z', 'smoke-p6-g5/p-late', 10)).toEqual([]);
      expect(await engine.listSourceChangedPagesAfter('smoke-p6-g5-changed-nobody', null, '', 10)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listSourceChangedPagesAfter

// smoke: listOrphanLifetimes
  listOrphanLifetimes: async () => {
    // Samples a source's open page lifetimes with no page at their slug (ended ones and ones with a page are fine), sorted by slug and capped at the limit with the full count; deep also reports events naming a lifetime that does not exist.
    const src = 'smoke-p6-g5-orphans';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      await engine.putPage('smoke-p6-g5/has-page', { type: 'note', title: 'has page', compiled_truth: 'smoke body' }, { sourceId: src });
      const lifetime = async (slug: string, ended: boolean): Promise<string> => (await engine.executeRaw<{ id: string }>(
        `INSERT INTO belief_page_lifetimes(page_lifetime, source_id, source_incarnation, slug, ended_at)
         SELECT gen_random_uuid(), s.id, s.incarnation, $2, CASE WHEN $3::boolean THEN now() END FROM sources s WHERE s.id = $1 RETURNING page_lifetime::text AS id`, [src, slug, ended]))[0]!.id;
      expect(await engine.listOrphanLifetimes(src, 10, false)).toEqual({ count: 0, samples: [] });
      const zed = await lifetime('smoke-p6-g5/zed-orphan', false);
      const alpha = await lifetime('smoke-p6-g5/alpha-orphan', false);
      await lifetime('smoke-p6-g5/has-page', false);
      await lifetime('smoke-p6-g5/ended-orphan', true);
      expect(await engine.listOrphanLifetimes(src, 10, false)).toEqual({
        count: 2,
        samples: [{ slug: 'smoke-p6-g5/alpha-orphan', page_lifetime: alpha, reason: 'no_page' }, { slug: 'smoke-p6-g5/zed-orphan', page_lifetime: zed, reason: 'no_page' }],
      });
      // Events: one names a lifetime that exists, one a lifetime that does not, one names none. Only the middle one is an orphan, and only on a deep read.
      const event = (slug: string, lifetimeSql: string) => engine.executeRaw(
        `INSERT INTO belief_events(event_key, source_id, source_incarnation, page_lifetime, slug, subject_kind, subject_key, event_type, trust_tier, visibility, publication_id, ord, state_hash, cause)
         SELECT gen_random_uuid()::text::bytea, s.id, s.incarnation, ${lifetimeSql}, $2, 'page', 'smoke-p6-g5-key', 'write', 'unknown', 'private', gen_random_uuid(), 0, 'smoke-p6-g5-hash', '{}'::jsonb FROM sources s WHERE s.id = $1`, [src, slug]);
      await event('smoke-p6-g5/event-known', `'${alpha}'::uuid`);
      await event('smoke-p6-g5/event-unknown', 'gen_random_uuid()');
      await event('smoke-p6-g5/event-none', 'NULL');
      const deep = await engine.listOrphanLifetimes(src, 10, true);
      expect(deep.count).toBe(3);
      expect(deep.samples.map((s) => [s.slug, s.reason])).toEqual([['smoke-p6-g5/alpha-orphan', 'no_page'], ['smoke-p6-g5/event-unknown', 'no_lifetime'], ['smoke-p6-g5/zed-orphan', 'no_page']]);
      expect((await engine.listOrphanLifetimes(src, 10, false)).count).toBe(2);
      const capped = await engine.listOrphanLifetimes(src, 1, true);
      expect(capped.count).toBe(3);
      expect(capped.samples.map((s) => s.slug)).toEqual(['smoke-p6-g5/alpha-orphan']);
      expect((await engine.listOrphanLifetimes(src, 0, false)).samples).toHaveLength(1);
      expect(await engine.listOrphanLifetimes('smoke-p6-g5-orphans-nobody', 10, true)).toEqual({ count: 0, samples: [] });
    } finally {
      // Belief events are not removed with their source.
      await engine.executeRaw(`DELETE FROM belief_events WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listOrphanLifetimes

// smoke: listSourceIncarnations
  listSourceIncarnations: async () => {
    // Returns each known listed source's id and incarnation text in byte order of id; unknown ids and an empty list add nothing.
    const upper = 'smoke-p6-g5-inc-B';
    const lower = 'smoke-p6-g5-inc-a';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [upper, lower]);
    try {
      const stored = Object.fromEntries((await engine.executeRaw<{ id: string; incarnation: string }>(`SELECT id, incarnation::text AS incarnation FROM sources WHERE id = ANY($1::text[])`, [[upper, lower]])).map((r) => [r.id, r.incarnation]));
      const rows = await engine.listSourceIncarnations([lower, 'smoke-p6-g5-inc-nobody', upper]);
      expect(rows).toEqual([{ id: upper, incarnation: stored[upper]! }, { id: lower, incarnation: stored[lower]! }]);
      expect(rows[0]!.incarnation).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
      expect(rows[0]!.incarnation).not.toBe(rows[1]!.incarnation);
      expect(await engine.listSourceIncarnations([])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = ANY($1::text[])`, [[upper, lower]]);
    }
  },
// end smoke: listSourceIncarnations

// smoke: listFileRowsForVerify
  listFileRowsForVerify: async () => {
    // Returns file rows ordered by storage path in byte order and never more than 1000 of them.
    try {
      await engine.executeRaw(
        `INSERT INTO files(filename, storage_path, mime_type, size_bytes, content_hash) VALUES ('b.txt', 'smoke-p6-g5/B-upper', 'text/plain', 3, 'smoke-p6-g5-h1'), ('a.txt', 'smoke-p6-g5/a-lower', 'text/plain', 4, 'smoke-p6-g5-h2')`);
      const mine = (await engine.listFileRowsForVerify()).filter((r) => String(r.storage_path).startsWith('smoke-p6-g5/'));
      expect(mine.map((r) => String(r.storage_path))).toEqual(['smoke-p6-g5/B-upper', 'smoke-p6-g5/a-lower']);
      expect(mine[0]).toMatchObject({ filename: 'b.txt', mime_type: 'text/plain', content_hash: 'smoke-p6-g5-h1' });
      expect(Number(mine[1]!.size_bytes)).toBe(4);
      await engine.executeRaw(
        `INSERT INTO files(filename, storage_path, content_hash) SELECT 'f.bin', 'smoke-p6-g5/cap/' || lpad(g::text, 4, '0'), 'smoke-p6-g5-cap' FROM generate_series(0, 1000) g`);
      const capped = await engine.listFileRowsForVerify();
      expect(capped).toHaveLength(1000);
      const paths = capped.map((r) => String(r.storage_path));
      expect(paths).toEqual([...paths].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0)));
    } finally {
      await engine.executeRaw(`DELETE FROM files WHERE storage_path LIKE 'smoke-p6-g5/%'`);
    }
  },
// end smoke: listFileRowsForVerify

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

// smoke: readSynopsisTierSources
  readSynopsisTierSources: async () => {
    // Lists live sources whose own mode is per_chunk_synopsis in byte order, and reports a frontmatter pick only from a trusted live markdown page and only when the check is not skipped.
    const first = 'smoke-p6-g5-syn-B';
    const second = 'smoke-p6-g5-syn-a';
    const archived = 'smoke-p6-g5-syn-archived';
    const plain = 'smoke-p6-g5-syn-plain';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2), ($3, $3), ($4, $4)`, [first, second, archived, plain]);
    try {
      await engine.executeRaw(`UPDATE sources SET contextual_retrieval_mode = 'per_chunk_synopsis' WHERE id = ANY($1::text[])`, [[first, second, archived]]);
      await engine.executeRaw(`UPDATE sources SET archived = true WHERE id = $1`, [archived]);
      const mine = async (skip: boolean) => {
        const r = await engine.readSynopsisTierSources(skip);
        return { ids: r.sourceIds.filter((id) => id.startsWith('smoke-p6-g5-')), picks: r.frontmatterPicks };
      };
      const base = await mine(false);
      expect(base).toEqual({ ids: [first, second], picks: false });
      // A page whose frontmatter picks the tier counts only in a source that trusts frontmatter overrides.
      const page = await engine.putPage('smoke-p6-g5/synopsis-pick', { type: 'note', title: 'pick', compiled_truth: 'smoke body', frontmatter: { contextual_retrieval: 'per_chunk_synopsis' } }, { sourceId: plain });
      expect((await mine(false)).picks).toBe(false);
      await engine.executeRaw(`UPDATE sources SET trust_frontmatter_overrides = true WHERE id = $1`, [plain]);
      expect(await mine(false)).toEqual({ ids: [first, second], picks: true });
      expect(await mine(true)).toEqual({ ids: [first, second], picks: false });
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE id = $1`, [page.id]);
      expect((await mine(false)).picks).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = ANY($1::text[])`, [[first, second, archived, plain]]);
    }
  },
// end smoke: readSynopsisTierSources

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

// smoke: bumpPageKnowledgeRevision
  bumpPageKnowledgeRevision: async () => {
    // Gives a live page or a tombstone a new knowledge revision, clears its projection seal, and leaves other pages' revisions alone.
    const src = 'smoke-p6-g5-bump';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const a = await engine.putPage('smoke-p6-g5/bump-a', { type: 'note', title: 'a', compiled_truth: 'smoke a' }, { sourceId: src });
      const b = await engine.putPage('smoke-p6-g5/bump-b', { type: 'note', title: 'b', compiled_truth: 'smoke b' }, { sourceId: src });
      const read = async (id: number) => (await engine.executeRaw<{ knowledge_revision: string; text_projection_revision: string | null; title: string }>(
        `SELECT knowledge_revision::text AS knowledge_revision, text_projection_revision::text AS text_projection_revision, title FROM pages WHERE id = $1`, [id]))[0]!;
      await engine.executeRaw(`UPDATE pages SET text_projection_revision = knowledge_revision WHERE id = $1`, [a.id]);
      const beforeA = await read(a.id);
      const beforeB = await read(b.id);
      expect(beforeA.text_projection_revision).toBe(beforeA.knowledge_revision);
      expect(await engine.bumpPageKnowledgeRevision(a.id)).toBeUndefined();
      const afterA = await read(a.id);
      expect(afterA.knowledge_revision).not.toBe(beforeA.knowledge_revision);
      expect(afterA.text_projection_revision).toBeNull();
      expect(afterA.title).toBe('a');
      expect(await read(b.id)).toEqual(beforeB);
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE id = $1`, [b.id]);
      const tomb = await read(b.id);
      await engine.bumpPageKnowledgeRevision(b.id);
      expect((await read(b.id)).knowledge_revision).not.toBe(tomb.knowledge_revision);
      // An unknown page id changes nothing and does not throw.
      await engine.bumpPageKnowledgeRevision(2147483000);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: bumpPageKnowledgeRevision

// smoke: removePageFrontmatterKeys
  removePageFrontmatterKeys: async () => {
    // Removes the named keys from a live page of the named source and bumps its revision only when a key was held; a tombstone, another source's page and a keyless page keep their frontmatter and revision.
    const src = 'smoke-p6-g5-fmkeys';
    const other = 'smoke-p6-g5-fmkeys-other';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
    try {
      const fm = { keep: 'yes', drop: 'a', drop2: 'b' };
      const live = await engine.putPage('smoke-p6-g5/fm-live', { type: 'note', title: 'live', compiled_truth: 'smoke', frontmatter: fm }, { sourceId: src });
      const tomb = await engine.putPage('smoke-p6-g5/fm-tomb', { type: 'note', title: 'tomb', compiled_truth: 'smoke', frontmatter: fm }, { sourceId: src });
      const foreign = await engine.putPage('smoke-p6-g5/fm-foreign', { type: 'note', title: 'foreign', compiled_truth: 'smoke', frontmatter: fm }, { sourceId: other });
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE id = $1`, [tomb.id]);
      const read = async (id: number) => (await engine.executeRaw<{ frontmatter: Record<string, unknown>; rev: string }>(`SELECT frontmatter, knowledge_revision::text AS rev FROM pages WHERE id = $1`, [id]))[0]!;
      const tombBefore = await read(tomb.id);
      const foreignBefore = await read(foreign.id);
      const liveBefore = await read(live.id);
      expect(await engine.removePageFrontmatterKeys(src, tomb.id, ['drop'])).toBeUndefined();
      expect(await read(tomb.id)).toEqual(tombBefore);
      await engine.removePageFrontmatterKeys(src, foreign.id, ['drop']);
      expect(await read(foreign.id)).toEqual(foreignBefore);
      await engine.removePageFrontmatterKeys(src, live.id, ['absent-key']);
      expect(await read(live.id)).toEqual(liveBefore);
      await engine.removePageFrontmatterKeys(src, live.id, []);
      expect(await read(live.id)).toEqual(liveBefore);
      await engine.removePageFrontmatterKeys(src, live.id, ['drop', 'drop2', 'absent-key']);
      const after = await read(live.id);
      expect(after.frontmatter).toEqual({ keep: 'yes' });
      expect(after.rev).not.toBe(liveBefore.rev);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = ANY($1::text[])`, [[src, other]]);
    }
  },
// end smoke: removePageFrontmatterKeys

// smoke: setPageType
  setPageType: async () => {
    // Sets the type of the page a slug names in one source (live or a tombstone), bumps the revision only when the type changed, and leaves a same-slug page in another source untouched.
    const src = 'smoke-p6-g5-settype';
    const other = 'smoke-p6-g5-settype-other';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
    try {
      const slug = 'smoke-p6-g5/set-type';
      const mine = await engine.putPage(slug, { type: 'note', title: 'mine', compiled_truth: 'smoke' }, { sourceId: src });
      const theirs = await engine.putPage(slug, { type: 'note', title: 'theirs', compiled_truth: 'smoke' }, { sourceId: other });
      const read = async (id: number) => (await engine.executeRaw<{ type: string; rev: string }>(`SELECT type, knowledge_revision::text AS rev FROM pages WHERE id = $1`, [id]))[0]!;
      const before = await read(mine.id);
      const theirsBefore = await read(theirs.id);
      await engine.setPageType(src, slug, 'note');
      expect(await read(mine.id)).toEqual(before);
      expect(await engine.setPageType(src, slug, 'concept')).toBeUndefined();
      const changed = await read(mine.id);
      expect(changed.type).toBe('concept');
      expect(changed.rev).not.toBe(before.rev);
      expect(await read(theirs.id)).toEqual(theirsBefore);
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE id = $1`, [mine.id]);
      await engine.setPageType(src, slug, 'person');
      expect((await read(mine.id)).type).toBe('person');
      await engine.setPageType(src, 'smoke-p6-g5/no-such-page', 'person');
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = ANY($1::text[])`, [[src, other]]);
    }
  },
// end smoke: setPageType

// smoke: persistOauthClientGrant
  persistOauthClientGrant: async () => {
    // Persists a grant only when the client still holds the expected revision: then it rewrites the grant columns, audits the change, hands open legacy subagent jobs a delegation grant, and sets the private grants; a stale revision or unknown client writes nothing and returns false.
    const clientId = 'smoke-p6-g5-client';
    const src = 'smoke-p6-g5-grant-src';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    const grant = (revision: number) => ({
      client_id: clientId, expected_revision: revision, scope: 'read write', source_id: src as string | null, federated_read: [src], source_grant: null,
      takes_holders: ['world'] as string[] | null, bound_slug_prefixes: ['wiki/*'] as string[] | null, allowed_operations: null as string[] | null,
      bound_tools: ['search'] as string[] | null, bound_source_id: null as string | null, bound_brain_id: null as string | null,
      delegated_slug_prefixes: null as string[] | null, delegated_namespace: 'job', bound_max_concurrent: 3, budget_usd_per_day: '1.5' as string | null,
      surface: null as string | null, surface_set_by: null as string | null, token_ttl: 600 as number | null, grant_profile: null as string | null,
      grant_revision: revision + 1, grant_repair_reasons: [] as string[],
      legacy_jobs: { brain_id: null as string | null, federated_read: [src], scopes: ['read'], allowed_operations: null as string[] | null, max_concurrent: 2, budget_usd_per_day: null as string | null },
      audit: { actor: 'smoke-p6-g5-actor', action: 'smoke-update', before_grant: '{"v":1}', after_grant: '{"v":2}' },
    });
    const jobIds: number[] = [];
    try {
      await engine.executeRaw(`INSERT INTO oauth_clients(client_id, client_name, redirect_uris, grant_types, scope, grant_revision) VALUES ($1, 'smoke-p6-g5 client', '{}', '{client_credentials}', 'read', 4)`, [clientId]);
      for (const [status, owner] of [['waiting', clientId], ['waiting', 'smoke-p6-g5-someone-else'], ['completed', clientId]] as const) {
        const [r] = await engine.executeRaw<{ id: number }>(
          `INSERT INTO minion_jobs(name, queue, status, data, submission_authority) VALUES ('subagent', 'smoke-p6-g5-q', $1, jsonb_build_object('__owner_client_id', $2::text, 'source_id', $3::text), '{"version":1,"kind":"application"}'::jsonb) RETURNING id`,
          [status, owner, src]);
        jobIds.push(r!.id);
      }
      const row = async () => (await engine.executeRaw<{ scope: string; source_id: string | null; federated_read: string[]; takes_holders: string[] | null; bound_tools: string[] | null; bound_max_concurrent: number; token_ttl: number | null; grant_revision: number; private_pages: string; private_facts: string }>(
        `SELECT scope, source_id, federated_read, takes_holders, bound_tools, bound_max_concurrent, token_ttl, grant_revision, private_pages, private_facts FROM oauth_clients WHERE client_id = $1`, [clientId]))[0]!;
      const audits = async () => engine.executeRaw<{ actor: string; action: string; revision: number }>(`SELECT actor, action, revision FROM oauth_grant_audit WHERE client_id = $1 ORDER BY id`, [clientId]);
      const delegation = async (id: number) => (await engine.executeRaw<{ g: Record<string, unknown> | null }>(`SELECT data->'__delegation_grant' AS g FROM minion_jobs WHERE id = $1`, [id]))[0]!.g;
      const before = await row();
      // A stale revision and an unknown client write nothing.
      expect(await engine.persistOauthClientGrant(grant(3))).toBe(false);
      expect(await engine.persistOauthClientGrant({ ...grant(4), client_id: 'smoke-p6-g5-nobody' })).toBe(false);
      expect(await row()).toEqual(before);
      expect(await audits()).toEqual([]);
      expect(await delegation(jobIds[0]!)).toBeNull();
      // The matching revision persists.
      expect(await engine.persistOauthClientGrant({ ...grant(4), private_pages: 'granted_sources', private_facts: 'granted_sources' })).toBe(true);
      expect(await row()).toEqual({ scope: 'read write', source_id: src, federated_read: [src], takes_holders: ['world'], bound_tools: ['search'], bound_max_concurrent: 3, token_ttl: 600, grant_revision: 5, private_pages: 'granted_sources', private_facts: 'granted_sources' });
      expect(await audits()).toEqual([{ actor: 'smoke-p6-g5-actor', action: 'smoke-update', revision: 5 }]);
      const delegated = await delegation(jobIds[0]!);
      expect(delegated).toMatchObject({ clientId, sourceId: src, scopes: ['read'], maxConcurrent: 2, readSources: [src], namespace: 'job' });
      expect(await delegation(jobIds[1]!)).toBeNull();
      expect(await delegation(jobIds[2]!)).toBeNull();
      // The old revision is now stale.
      expect(await engine.persistOauthClientGrant(grant(4))).toBe(false);
      expect((await audits()).length).toBe(1);
    } finally {
      if (jobIds.length) await engine.executeRaw(`DELETE FROM minion_jobs WHERE id = ANY($1::int[])`, [jobIds]);
      await engine.executeRaw(`DELETE FROM oauth_grant_audit WHERE client_id = $1`, [clientId]);
      await engine.executeRaw(`DELETE FROM oauth_clients WHERE client_id = $1`, [clientId]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: persistOauthClientGrant

// smoke: chronicleStore
  chronicleStore: async () => {
    // Returns the chronicle store over the ledger: a campaign row queues once, claims once per lease, accumulates attempt cost once per attempt, finishes only for the attempt it holds, and the page and event reads answer from live pages.
    const src = 'smoke-p6-g5-chron';
    const campaign = 'smoke-p6-g5-campaign';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const store = await engine.chronicleStore();
      for (const name of ['queueCampaignRow', 'campaignSpentUsd', 'candidates', 'claim', 'finish', 'livePageId', 'eventProducers', 'addAttempt']) {
        expect(typeof (store as unknown as Record<string, unknown>)[name]).toBe('function');
      }
      const page = await engine.putPage('smoke-p6-g5/chron-page', { type: 'note', title: 'chron', compiled_truth: 'smoke body' }, { sourceId: src });
      const [{ content_hash: hash }] = await engine.executeRaw<{ content_hash: string }>(`SELECT content_hash FROM pages WHERE id = $1`, [page.id]) as [{ content_hash: string }];
      expect(await store.livePageId(src, 'smoke-p6-g5/chron-page')).toEqual({ id: page.id });
      expect(await store.livePageId(src, 'smoke-p6-g5/chron-none')).toBeUndefined();
      expect(await store.liveEventSlugs(src, 'day')).toEqual([]);
      expect(await store.liveEventHashes(src, ['smoke-p6-g5/chron-page', 'smoke-p6-g5/chron-none'])).toEqual([{ slug: 'smoke-p6-g5/chron-page', content_hash: hash }]);
      expect(await store.campaignSpentUsd(campaign)).toEqual({ usd: 0 });

      const queue = { sourceId: src, pageId: page.id, contentHash: hash, extractorVersion: 1, slug: 'smoke-p6-g5/chron-page', campaignId: campaign, attemptCapUsd: 1, maxAttempts: 3, pricingPolicy: 'smoke', maxUsd: 5, defaultMaxAttempts: 3 };
      expect(await store.queueCampaignRow(queue)).toBe(true);
      expect(await store.queueCampaignRow(queue)).toBe(false);
      const key = [src, page.id, hash, 1] as const;
      const candidates = await store.candidates(src, 1, false, 3, [], 10);
      expect(candidates.map((c) => c.page_id)).toEqual([page.id]);
      expect(await store.candidates(src, 2, false, 3, [], 10)).toEqual([]);

      const claimed = await store.claim(key, 60000, 'pending', 3);
      expect(claimed).not.toBeNull();
      expect(claimed!.attempts).toBe(1);
      expect(await store.claim(key, 60000, 'pending', 3)).toBeNull();
      await store.addAttemptCost(key, 0.25, 1);
      await store.addAttemptCost(key, 0.25, 1);
      expect(await store.campaignSpentUsd(campaign)).toEqual({ usd: 0.25 });
      await store.addAttemptCost(key, 0.5, 2);
      expect(await store.campaignSpentUsd(campaign)).toEqual({ usd: 0.75 });

      const finish = { state: 'extracted', reason: null, nextAttemptAt: null, unpriced: null, eventSlugs: ['smoke-p6-g5/chron-event'], eventHashes: ['smoke-hash'], attempt: 1,
        judgeInputHash: 'smoke-judge', judgeWindowChars: 10, judgeWindowHash: 'smoke-window', keepJudged: false, failures: 0 };
      await store.finish(key, { ...finish, attempt: 9 });
      expect((await engine.executeRaw<{ state: string }>(`SELECT state FROM chronicle_page_state WHERE page_id = $1`, [page.id]))[0]!.state).toBe('pending');
      await store.finish(key, finish);
      const done = (await engine.executeRaw<{ state: string; event_slugs: string[]; judge_input_hash: string }>(`SELECT state, event_slugs, judge_input_hash FROM chronicle_page_state WHERE page_id = $1`, [page.id]))[0]!;
      expect(done).toEqual({ state: 'extracted', event_slugs: ['smoke-p6-g5/chron-event'], judge_input_hash: 'smoke-judge' });
      expect(await store.eventProducers(src, page.id, ['smoke-p6-g5/chron-event'])).toEqual([{ event_slugs: ['smoke-p6-g5/chron-event'], judge_window_chars: 10, judge_window_hash: 'smoke-window' }]);
      expect(await store.eventProducers(src, page.id, ['smoke-p6-g5/chron-other'])).toEqual([]);
      expect(await store.addAttempt(key)).toEqual([{ attempts: 2 }]);
      expect(await store.inputFailures(src, page.id, 1, 'smoke-judge')).toMatchObject({ refused: false });
    } finally {
      await engine.executeRaw(`DELETE FROM chronicle_page_state WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: chronicleStore
