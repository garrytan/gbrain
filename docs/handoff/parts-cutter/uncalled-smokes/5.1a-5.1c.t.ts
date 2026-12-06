// smoke-format: verbatim
// smoke: listHeldGenerationRows
  listHeldGenerationRows: async () => {
    // Lists the held generation rows of a kind in the given sources in id order, with hold, pin, attempts and the proposal's length (null without one), narrowed by run, owner key, id or a `since` instant; live rows, another kind and an unzoned `since` are refused or left out.
    const kind = 'smoke-listHeldGenerationRows';
    const other = 'smoke-listHeldGenerationRows-other';
    const insert = async (k: string, owner: string, state: string, o: { run: string; at: string; proposal: string | null; reason: string | null; attempts: number }) => Number((await engine.executeRaw<{ id: number }>(
      `INSERT INTO derived_generations (source_id, kind, owner_key, generation, state, run_id, operation_id, hold_id, input_pin, held_reason, proposal, proposal_bytes, attempts, item_set_hash, created_at)
       VALUES ('default', $1, $2, 1, $3, $4, 'smoke-op', $5, $6, $7, $8::text::jsonb, $9, $10, 'smoke-hash', $11::timestamptz) RETURNING id`,
      [k, owner, state, o.run, state === 'held' ? `hold-${owner}` : null, state === 'held' ? `pin-${owner}` : null, o.reason, o.proposal, o.proposal === null ? null : o.proposal.length, o.attempts, o.at]))[0]!.id);
    try {
      const k1 = await insert(kind, 'k1', 'held', { run: 'ra', at: '2026-01-01T00:00:00Z', proposal: '[{"slug":"a"},{"slug":"b"}]', reason: 'shrunk', attempts: 1 });
      const k2 = await insert(kind, 'k2', 'held', { run: 'rb', at: '2026-02-01T00:00:00Z', proposal: null, reason: 'no_proof', attempts: 2 });
      const k3 = await insert(kind, 'k3', 'held', { run: 'ra', at: '2026-03-01T00:00:00Z', proposal: '[{"slug":"c"}]', reason: 'shrunk', attempts: 0 });
      await insert(kind, 'k4', 'live', { run: 'ra', at: '2026-03-01T00:00:00Z', proposal: null, reason: null, attempts: 0 });
      const otherId = await insert(other, 'k1', 'held', { run: 'ra', at: '2026-01-01T00:00:00Z', proposal: '[]', reason: 'shrunk', attempts: 0 });
      const view = (rows: Awaited<ReturnType<typeof engine.listHeldGenerationRows>>) => rows.map((r) => [Number(r.id), r.owner_key]);
      const all = await engine.listHeldGenerationRows(['default'], kind, {});
      expect(view(all)).toEqual([[k1, 'k1'], [k2, 'k2'], [k3, 'k3']]);
      expect(all[0]).toMatchObject({ source_id: 'default', owner_key: 'k1', held_reason: 'shrunk', hold_id: 'hold-k1', input_pin: 'pin-k1' });
      expect(all.map((r) => [Number(r.attempts), r.items === null ? null : Number(r.items), r.held_reason])).toEqual([[1, 2, 'shrunk'], [2, null, 'no_proof'], [0, 1, 'shrunk']]);
      expect(all[1]!.proposal_bytes).toBeNull();
      expect(view(await engine.listHeldGenerationRows(['default'], kind, { runId: 'ra' }))).toEqual([[k1, 'k1'], [k3, 'k3']]);
      expect(view(await engine.listHeldGenerationRows(['default'], kind, { ownerKey: 'k2' }))).toEqual([[k2, 'k2']]);
      expect(view(await engine.listHeldGenerationRows(['default'], kind, { id: k3 }))).toEqual([[k3, 'k3']]);
      expect(view(await engine.listHeldGenerationRows(['default'], kind, { since: '2026-01-15T00:00:00Z' }))).toEqual([[k2, 'k2'], [k3, 'k3']]);
      expect(view(await engine.listHeldGenerationRows(['default'], kind, { runId: 'ra', since: '2026-02-15T00:00:00+00:00', ownerKey: 'k3', id: k3 }))).toEqual([[k3, 'k3']]);
      expect(await engine.listHeldGenerationRows(['default'], kind, { runId: 'rb', ownerKey: 'k1' })).toEqual([]);
      expect(view(await engine.listHeldGenerationRows(['default'], other, {}))).toEqual([[otherId, 'k1']]);
      expect(await engine.listHeldGenerationRows([], kind, {})).toEqual([]);
      expect(await engine.listHeldGenerationRows(['smoke-listHeldGenerationRows-none'], kind, {})).toEqual([]);
      await expect(engine.listHeldGenerationRows(['default'], kind, { since: '2026-01-01' })).rejects.toThrow(/since must be an ISO 8601 instant with a zone/);
    } finally {
      await engine.executeRaw(`DELETE FROM derived_generations WHERE kind LIKE 'smoke-listHeldGenerationRows%'`);
    }
  },
// end smoke: listHeldGenerationRows
// smoke: readFactActivity
  readFactActivity: async () => {
    // Whether one fact of a source is active (not expired, not past its valid-until) and the md5 of its text; another source or a missing id gives null.
    const mk = async (fact: string, extra: Record<string, unknown> = {}) =>
      Number((await engine.insertFact({ fact, entity_slug: null, visibility: 'world', source: 'cli:smoke-readfactactivity', embedding: null, ...extra } as Parameters<PGLiteEngine['insertFact']>[0], { source_id: 'default' })).id);
    const live = await mk('smoke activity live');
    const lapsed = await mk('smoke activity lapsed', { valid_until: new Date('2020-01-01T00:00:00Z') });
    const gone = await mk('smoke activity expired');
    await engine.expireFact(gone);
    const md5 = async (text: string) => (await engine.executeRaw<{ h: string }>(`SELECT md5($1) AS h`, [text]))[0].h;
    expect(await engine.readFactActivity(live, 'default')).toEqual({ active: true, text_hash: await md5('smoke activity live') });
    expect(await engine.readFactActivity(lapsed, 'default')).toEqual({ active: false, text_hash: await md5('smoke activity lapsed') });
    expect(await engine.readFactActivity(gone, 'default')).toEqual({ active: false, text_hash: await md5('smoke activity expired') });
    expect(await engine.readFactActivity(live, 'smoke-readfactactivity-other')).toBeNull();
    expect(await engine.readFactActivity(2_000_000_000, 'default')).toBeNull();
  },
// end smoke: readFactActivity
