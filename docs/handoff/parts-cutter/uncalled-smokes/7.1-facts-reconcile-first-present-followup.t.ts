// smoke-format: verbatim
// First-present semantic PGLite smoke bodies for the 7.1 fact lifecycle and reconciliation surface.
// smoke: expireFactInPlace
  expireFactInPlace: async () => {
    // Expiry changes liveness but preserves the fence coordinate; a fact in another source is untouched.
    const source = 'smoke-71-expire-in-place';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [source]);
    try {
      const { ids } = await engine.insertFacts([{ fact: 'smoke 71 in-place', entity_slug: null, kind: 'fact', visibility: 'private', source: 'smoke', row_num: 7, source_markdown_slug: 'smoke-71/fence', embedding: null }], { source_id: source });
      await engine.expireFactInPlace(source, ids[0]);
      let [row] = await engine.executeRaw<{ expired: boolean; row_num: number | null }>(`SELECT expired_at IS NOT NULL AS expired, row_num FROM facts WHERE id=$1`, [ids[0]]);
      expect(row).toEqual({ expired: true, row_num: 7 });
      await engine.expireFactInPlace(source, ids[0]);
      [row] = await engine.executeRaw<{ expired: boolean; row_num: number | null }>(`SELECT expired_at IS NOT NULL AS expired, row_num FROM facts WHERE id=$1`, [ids[0]]);
      expect(row).toEqual({ expired: true, row_num: 7 });
      await engine.expireFactInPlace('default', ids[0]);
      expect((await engine.executeRaw<{ source_id: string }>(`SELECT source_id FROM facts WHERE id=$1`, [ids[0]]))[0]!.source_id).toBe(source);
    } finally { await engine.executeRaw(`DELETE FROM sources WHERE id=$1`, [source]); }
  },
// end smoke: expireFactInPlace
// smoke: expireAndDetachFact
  expireAndDetachFact: async () => {
    // Detaching a struck fence fact clears only its row number and keeps its page provenance for audit.
    const source = 'smoke-71-expire-detach';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [source]);
    try {
      const { ids } = await engine.insertFacts([{ fact: 'smoke 71 detach', entity_slug: null, kind: 'fact', visibility: 'private', source: 'smoke', row_num: 4, source_markdown_slug: 'smoke-71/fence', embedding: null }], { source_id: source });
      await engine.expireAndDetachFact(source, ids[0]);
      const [row] = await engine.executeRaw<{ expired: boolean; row_num: number | null; source_markdown_slug: string | null }>(`SELECT expired_at IS NOT NULL AS expired, row_num, source_markdown_slug FROM facts WHERE id=$1`, [ids[0]]);
      expect(row).toEqual({ expired: true, row_num: null, source_markdown_slug: 'smoke-71/fence' });
      await engine.expireAndDetachFact('default', ids[0]);
      expect((await engine.executeRaw<{ row_num: number | null }>(`SELECT row_num FROM facts WHERE id=$1`, [ids[0]]))[0]!.row_num).toBeNull();
    } finally { await engine.executeRaw(`DELETE FROM sources WHERE id=$1`, [source]); }
  },
// end smoke: expireAndDetachFact
// smoke: expireFactsByIds
  expireFactsByIds: async () => {
    // Returns precisely the previously-live requested rows of one source and never changes an unrequested sibling.
    const source = 'smoke-71-expire-batch';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [source]);
    try {
      const ids = await Promise.all([1, 2, 3].map(async n => Number((await engine.insertFact({ fact: `smoke 71 batch ${n}`, entity_slug: null, visibility: 'private', source: 'smoke', embedding: null }, { source_id: source })).id)));
      await engine.expireFact(ids[1]);
      expect((await engine.expireFactsByIds(source, [ids[0], ids[1], ids[0] + 999999])).map(row => Number(row.id))).toEqual([ids[0]]);
      expect(await engine.expireFactsByIds(source, [ids[0], ids[1]])).toEqual([]);
      const state = await engine.executeRaw<{ id: number; live: boolean }>(`SELECT id, expired_at IS NULL AS live FROM facts WHERE id=ANY($1::bigint[]) ORDER BY id`, [ids]);
      expect(state.map(row => row.live)).toEqual([false, false, true]);
    } finally { await engine.executeRaw(`DELETE FROM sources WHERE id=$1`, [source]); }
  },
// end smoke: expireFactsByIds
// smoke: setFactSupersededBy
  setFactSupersededBy: async () => {
    // A fence row can point at its replacement and clear the link again without changing another row.
    const source = 'smoke-71-superseded';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [source]);
    try {
      const { ids } = await engine.insertFacts([1, 2].map(n => ({ fact: `smoke 71 supersession ${n}`, entity_slug: null, kind: 'fact' as const, visibility: 'private' as const, source: 'smoke', row_num: n, source_markdown_slug: 'smoke-71/fence', embedding: null })), { source_id: source });
      await engine.setFactSupersededBy(source, ids[0], ids[1]);
      expect((await engine.listFenceRowSupersession(source, 'smoke-71/fence')).find(row => Number(row.id) === ids[0])!.superseded_by).toBe(ids[1]);
      await engine.setFactSupersededBy(source, ids[0], null);
      expect((await engine.listFenceRowSupersession(source, 'smoke-71/fence')).find(row => Number(row.id) === ids[0])!.superseded_by).toBeNull();
    } finally { await engine.executeRaw(`DELETE FROM sources WHERE id=$1`, [source]); }
  },
// end smoke: setFactSupersededBy
// smoke: updateFenceFactCells
  updateFenceFactCells: async () => {
    // Reconciliation overwrites supplied cells, clears expiry on a live replacement, and preserves valid_until when told not to set it.
    const source = 'smoke-71-fence-cells';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [source]);
    try {
      const { ids } = await engine.insertFacts([{ fact: 'smoke 71 cells', entity_slug: null, kind: 'fact', visibility: 'world', source: 'old', row_num: 1, source_markdown_slug: 'smoke-71/fence', valid_until: new Date('2030-01-01T00:00:00Z'), embedding: null }], { source_id: source });
      await engine.expireFact(ids[0]);
      await engine.updateFenceFactCells(source, ids[0], { kind: 'preference', visibility: 'private', notability: 'high', context: 'reconciled', validFrom: '2026-01-02T03:04:05.000Z', setValidUntil: false, validUntil: null, expiredAt: null, source: 'fence:smoke', confidence: 0.25, claimMetric: 'arr', claimValue: 9, claimUnit: 'usd', claimPeriod: 'annual' });
      const [row] = await engine.executeRaw<{ kind: string; visibility: string; notability: string; context: string | null; source: string; confidence: number; expired: boolean; valid_until: string | null; claim_metric: string | null; claim_value: string | null }>(`SELECT kind, visibility, notability, context, source, confidence, expired_at IS NOT NULL AS expired, valid_until::text, claim_metric, claim_value::text FROM facts WHERE id=$1`, [ids[0]]);
      expect({ ...row, confidence: Number(row.confidence) }).toMatchObject({ kind: 'preference', visibility: 'private', notability: 'high', context: 'reconciled', source: 'fence:smoke', confidence: 0.25, expired: false, claim_metric: 'arr', claim_value: '9' });
      expect(row.valid_until).toContain('2030-01-01');
    } finally { await engine.executeRaw(`DELETE FROM sources WHERE id=$1`, [source]); }
  },
// end smoke: updateFenceFactCells
// smoke: listDeletedPageSlugsWithActiveFacts
  listDeletedPageSlugsWithActiveFacts: async () => {
    // Only soft-deleted pages with a live fenced row are queued, in slug order.
    const source = 'smoke-71-deleted-slugs';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [source]);
    try {
      for (const slug of ['smoke-71/gone-b', 'smoke-71/gone-a', 'smoke-71/live']) await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: '', timeline: '' }, { sourceId: source });
      const { ids } = await engine.insertFacts(['smoke-71/gone-b', 'smoke-71/gone-a', 'smoke-71/live'].map((slug, n) => ({ fact: `smoke 71 deleted ${n}`, entity_slug: null, kind: 'fact' as const, visibility: 'private' as const, source: 'smoke', row_num: 1, source_markdown_slug: slug, embedding: null })), { source_id: source });
      await engine.expireFact(ids[0]);
      await engine.softDeletePage('smoke-71/gone-b', { sourceId: source });
      await engine.softDeletePage('smoke-71/gone-a', { sourceId: source });
      expect((await engine.listDeletedPageSlugsWithActiveFacts(source)).map(row => row.slug)).toEqual(['smoke-71/gone-a']);
    } finally { await engine.executeRaw(`DELETE FROM sources WHERE id=$1`, [source]); }
  },
// end smoke: listDeletedPageSlugsWithActiveFacts
// smoke: listExpirableFactIdsOfDeletedPage
  listExpirableFactIdsOfDeletedPage: async () => {
    // Finds only live fence rows on the exact deleted page id, not its expired sibling or an old coordinate.
    const source = 'smoke-71-expirable'; const slug = 'smoke-71/expirable';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [source]);
    try {
      const page = await engine.putPage(slug, { type: 'note', title: 'gone', compiled_truth: 'stored body', timeline: 'stored timeline' }, { sourceId: source });
      const { ids } = await engine.insertFacts([1, 2].map(n => ({ fact: `smoke 71 expirable ${n}`, entity_slug: null, kind: 'fact' as const, visibility: 'private' as const, source: 'smoke', row_num: n, source_markdown_slug: slug, embedding: null })), { source_id: source });
      await engine.expireFact(ids[1]); await engine.softDeletePage(slug, { sourceId: source });
      expect((await engine.listExpirableFactIdsOfDeletedPage(source, slug, Number(page.id))).map(row => Number(row.id))).toEqual([ids[0]]);
      expect(await engine.listExpirableFactIdsOfDeletedPage(source, slug, Number(page.id) + 1)).toEqual([]);
      expect(await engine.listExpirableFactIdsOfDeletedPage(source, slug, null)).toHaveLength(1);
    } finally { await engine.executeRaw(`DELETE FROM sources WHERE id=$1`, [source]); }
  },
// end smoke: listExpirableFactIdsOfDeletedPage
// smoke: readDeletedPageBody
  readDeletedPageBody: async () => {
    // The deleted-body reader exposes a soft-deleted page's persisted body and refuses the live/missing coordinates.
    const source = 'smoke-71-deleted-body'; const slug = 'smoke-71/body';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [source]);
    try {
      await engine.putPage(slug, { type: 'note', title: 'gone', compiled_truth: 'smoke body', timeline: 'smoke timeline' }, { sourceId: source });
      expect(await engine.readDeletedPageBody(source, slug)).toBeNull();
      await engine.softDeletePage(slug, { sourceId: source });
      expect(await engine.readDeletedPageBody(source, slug)).toMatchObject({ compiled_truth: 'smoke body', timeline: 'smoke timeline' });
      expect(await engine.readDeletedPageBody(source, 'smoke-71/missing')).toBeNull();
    } finally { await engine.executeRaw(`DELETE FROM sources WHERE id=$1`, [source]); }
  },
// end smoke: readDeletedPageBody
// smoke: scanUnfencedFactRows
  scanUnfencedFactRows: async () => {
    // The home scan keeps active unfenced rows and reports live, deleted and absent entity homes distinctly.
    const source = 'smoke-71-unfenced';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [source]);
    try {
      await engine.putPage('smoke-71/live', { type: 'note', title: 'live', compiled_truth: '', timeline: '' }, { sourceId: source });
      await engine.putPage('smoke-71/gone', { type: 'note', title: 'gone', compiled_truth: '', timeline: '' }, { sourceId: source });
      await engine.softDeletePage('smoke-71/gone', { sourceId: source });
      await engine.insertFact({ fact: 'smoke 71 live', entity_slug: 'smoke-71/live', visibility: 'world', source: 'smoke', embedding: null }, { source_id: source });
      await engine.insertFact({ fact: 'smoke 71 gone', entity_slug: 'smoke-71/gone', visibility: 'world', source: 'smoke', embedding: null }, { source_id: source });
      await engine.insertFact({ fact: 'smoke 71 absent', entity_slug: 'smoke-71/absent', visibility: 'world', source: 'smoke', embedding: null }, { source_id: source });
      expect((await engine.scanUnfencedFactRows(source)).map(row => [row.fact, row.page_exists, row.page_deleted])).toEqual([
        ['smoke 71 absent', false, false], ['smoke 71 gone', false, true], ['smoke 71 live', true, false],
      ]);
    } finally { await engine.executeRaw(`DELETE FROM sources WHERE id=$1`, [source]); }
  },
// end smoke: scanUnfencedFactRows
// smoke: listFencedFactsOfMissingPages
  listFencedFactsOfMissingPages: async () => {
    // A missing or soft-deleted fence page is returned, while a live page remains protected.
    const source = 'smoke-71-missing-fence';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [source]);
    try {
      await engine.putPage('smoke-71/closed', { type: 'note', title: 'closed', compiled_truth: '', timeline: '' }, { sourceId: source });
      await engine.putPage('smoke-71/live-fence', { type: 'note', title: 'live', compiled_truth: '', timeline: '' }, { sourceId: source });
      const { ids } = await engine.insertFacts(['smoke-71/closed', 'smoke-71/missing', 'smoke-71/live-fence'].map((slug, n) => ({ fact: `smoke 71 missing ${n}`, entity_slug: null, kind: 'fact' as const, visibility: 'private' as const, source: 'smoke', row_num: 1, source_markdown_slug: slug, embedding: null })), { source_id: source });
      await engine.softDeletePage('smoke-71/closed', { sourceId: source });
      expect((await engine.listFencedFactsOfMissingPages(source)).map(row => [Number(row.id), row.slug])).toEqual([[ids[0], 'smoke-71/closed'], [ids[1], 'smoke-71/missing']]);
    } finally { await engine.executeRaw(`DELETE FROM sources WHERE id=$1`, [source]); }
  },
// end smoke: listFencedFactsOfMissingPages
