// smoke-format: verbatim
// First-present semantic PGLite smoke bodies for the 5.7 typed engine surface.
// smoke: countDreamProvenancePages
  countDreamProvenancePages: async () => {
    // Counts only live generated pages in the requested source and excludes its summary; reports written pages retaining an earlier cycle separately.
    const p = 'smoke/countdreamprovenancepages/';
    const page = (slug: string, frontmatter: Record<string, unknown>) => engine.putPage(slug, { type: 'note', title: slug, compiled_truth: slug, frontmatter });
    await page(`${p}current`, { dream_generated: true, dream_cycle_date: '2026-05-02' });
    await page(`${p}earlier`, { dream_generated: true, dream_cycle_date: '2026-05-01' });
    await page(`${p}summary`, { dream_generated: true, dream_cycle_date: '2026-05-02' });
    await page(`${p}plain`, { dream_cycle_date: '2026-05-02' });
    await engine.softDeletePage(`${p}current`);
    expect(await engine.countDreamProvenancePages('default', '2026-05-02', `${p}summary`, [`${p}current`, `${p}earlier`, `${p}plain`])).toEqual({ found: 0, earlier: 1 });
    expect(await engine.countDreamProvenancePages('smoke-no-such-source', '2026-05-02', `${p}summary`, [`${p}earlier`])).toEqual({ found: 0, earlier: 0 });
  },
// end smoke: countDreamProvenancePages
// smoke: listDreamPageIds
  listDreamPageIds: async () => {
    // Finds the one live page under its source, while a tombstone and an unknown slug have no id.
    const p = 'smoke/listdreampageids/';
    await engine.putPage(`${p}live`, { type: 'note', title: 'live', compiled_truth: 'live' });
    await engine.putPage(`${p}gone`, { type: 'note', title: 'gone', compiled_truth: 'gone' });
    await engine.softDeletePage(`${p}gone`);
    const live = await engine.listDreamPageIds(`${p}live`, 'default');
    expect(live).toHaveLength(1);
    expect(Number(live[0]!.id)).toBeGreaterThan(0);
    expect(await engine.listDreamPageIds(`${p}gone`, 'default')).toEqual([]);
    expect(await engine.listDreamPageIds(`${p}missing`, 'default')).toEqual([]);
    expect(await engine.listDreamPageIds(`${p}live`, 'smoke-no-such-source')).toEqual([]);
  },
// end smoke: listDreamPageIds
// smoke: listDreamQueueCandidates
  listDreamQueueCandidates: async () => {
    // Selects waiting, delayed, and paused subagent synthesis/private-inline jobs, normalizing absent source ids; every other job is excluded.
    const key = 'smoke-listDreamQueueCandidates';
    const auth = '{"version":1,"kind":"application"}';
    const add = async (name: string, queue: string, status: string, idempotencyKey: string, data: string | null) =>
      Number((await engine.executeRaw<{ id: number }>(
        `INSERT INTO minion_jobs (name, queue, status, idempotency_key, data, submission_authority)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb) RETURNING id`,
        [name, queue, status, idempotencyKey, data, auth]))[0]!.id);
    const synth = await add('subagent', key, 'waiting', 'dream:synth-v2:smoke', '{"source_id":"smoke-source"}');
    const inline = await add('subagent', 'dream-inline-smoke', 'paused', 'smoke-list-dream-inline', '{"source_id":""}');
    await add('subagent', key, 'active', 'dream:synth-v2-active', '{}');
    await add('work', key, 'waiting', 'dream:synth-v2-work', '{}');
    await add('subagent', key, 'waiting', 'smoke-list-not-dream', '{}');
    const rows = (await engine.listDreamQueueCandidates()).filter(row => Number(row.id) === synth || Number(row.id) === inline)
      .map(row => ({ id: Number(row.id), queue: row.queue, status: row.status, key: row.idempotency_key, source: row.source_id }))
      .sort((a, b) => a.id - b.id);
    expect(rows).toEqual([
      { id: synth, queue: key, status: 'waiting', key: 'dream:synth-v2:smoke', source: 'smoke-source' },
      { id: inline, queue: 'dream-inline-smoke', status: 'paused', key: 'smoke-list-dream-inline', source: 'default' },
    ]);
  },
// end smoke: listDreamQueueCandidates
// smoke: readSecretStoreSnapshot
  readSecretStoreSnapshot: async () => {
    // Returns stored entries plus their page occurrence with the page's current slug, and returns neither when the id is absent.
    const p = 'smoke/readsecretstoresnapshot/';
    const entryId = `ss_${'ab'.repeat(6)}`;
    const page = await engine.putPage(`${p}before`, { type: 'note', title: 'secret holder', compiled_truth: 'holder' });
    expect(await engine.insertSecretEntry({ id: entryId, sourceId: 'default', rule: 'smoke_rule', ciphertext: 'ciphertext', nonce: 'nonce', tag: 'tag', keyId: 'ab'.repeat(8), keyHost: 'smoke-host', valueMac: 'cd'.repeat(32) }, 'any')).toBe(entryId);
    await engine.insertSecretOccurrence({ entryId, sourceId: 'default', pageId: Number(page.id), slug: `${p}before`, field: 'compiled_truth', origin: 'repair', commit: null, path: null, line: null, preFieldSha256: null, createdBy: 'smoke' });
    await engine.updateSlug(`${p}before`, `${p}after`, { sourceId: 'default' });
    const snapshot = await engine.readSecretStoreSnapshot();
    const entry = snapshot.entries.find(row => row.id === entryId);
    const occurrence = snapshot.occurrences.find(row => row.entry_id === entryId);
    expect(entry).toMatchObject({ id: entryId, source_id: 'default', rule: 'smoke_rule', status: 'active', value_mac: 'cd'.repeat(32) });
    expect(occurrence).toMatchObject({ entry_id: entryId, source_id: 'default', page_id: Number(page.id), slug: `${p}after`, field: 'compiled_truth', origin: 'repair', commit_sha: null });
    expect(snapshot.entries.some(row => row.id === 'ss_smoke_snapshot_missing')).toBe(false);
    expect(snapshot.occurrences.some(row => row.entry_id === 'ss_smoke_snapshot_missing')).toBe(false);
  },
// end smoke: readSecretStoreSnapshot
// smoke: stampDreamPageProvenance
  stampDreamPageProvenance: async () => {
    // Merges a provenance stamp, drops seat when asked, preserves the first cycle date, and refuses to stamp a page older than the child write.
    const p = 'smoke/stampdreampageprovenance/';
    await engine.putPage(`${p}kept`, { type: 'note', title: 'kept', compiled_truth: 'kept', frontmatter: { seat: 'old', dream_cycle_date: '2026-05-01', dream_generated: true } });
    await engine.putPage(`${p}old`, { type: 'note', title: 'old', compiled_truth: 'old', frontmatter: {} });
    await engine.stampDreamPageProvenance({ slug: `${p}kept`, sourceId: 'default', cycleDate: '2026-05-02', firstWriteAt: null, clearSeat: true, frontmatter: { dream_generated: true, raw_source: '/smoke/kept.txt' } });
    await engine.stampDreamPageProvenance({ slug: `${p}old`, sourceId: 'default', cycleDate: '2026-05-02', firstWriteAt: new Date('2999-01-01T00:00:00Z'), clearSeat: false, frontmatter: { dream_generated: true } });
    const kept = (await engine.getPage(`${p}kept`))!.frontmatter as Record<string, unknown>;
    const old = (await engine.getPage(`${p}old`))!.frontmatter as Record<string, unknown>;
    expect(kept).toMatchObject({ dream_generated: true, raw_source: '/smoke/kept.txt', dream_cycle_date: '2026-05-01', dream_created_cycle_date: '2026-05-01' });
    expect(kept).not.toHaveProperty('seat');
    expect(old).toEqual({});
  },
// end smoke: stampDreamPageProvenance
// smoke: writeCheckpointManifest
  writeCheckpointManifest: async () => {
    // Creates a checkpoint-only row with default cursor fields, then atomically replaces rather than appends its manifest.
    const session = 'smoke-writeCheckpointManifest';
    const first = [{ slug: 'notes/a', nested: { n: 1 } }];
    const replacement = [{ slug: 'notes/b' }, { slug: 'notes/c', tags: ['smoke'] }];
    expect(await engine.readCheckpointManifestRow('default', 'local', session)).toBeNull();
    expect(await engine.writeCheckpointManifest('default', 'local', session, first)).toBeUndefined();
    expect(await engine.readCheckpointManifestRow('default', 'local', session)).toEqual({ checkpoint_manifest: first });
    expect(await engine.readSessionCursor('default', 'local', session)).toEqual({ standing_entities: [], surfaced_slugs: [], last_wake_at: null });
    await engine.writeCheckpointManifest('default', 'local', session, replacement);
    expect(await engine.readCheckpointManifestRow('default', 'local', session)).toEqual({ checkpoint_manifest: replacement });
  },
// end smoke: writeCheckpointManifest
