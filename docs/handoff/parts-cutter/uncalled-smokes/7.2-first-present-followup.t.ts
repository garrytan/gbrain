// smoke-format: verbatim
// First-present semantic PGLite smoke bodies for the 7.2 facts relink, unfenced and supersession surface.
// smoke: countRelinkCandidates
  countRelinkCandidates: async () => {
    // A relink candidate count is the active entity-less work already owned by a fence or page, scoped to its source.
    const source = 'smoke-72-relink-count-isolated';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [source]);
    try {
      expect(await engine.countRelinkCandidates(source)).toBe(0);
      await engine.insertFacts([
        { fact: 'smoke 72 row owned', entity_slug: null, kind: 'fact', visibility: 'private', source: 'smoke', row_num: 1, source_markdown_slug: 'smoke-72-relink/fence', embedding: null },
        { fact: 'smoke 72 page owned', entity_slug: null, kind: 'fact', visibility: 'private', source: 'smoke', row_num: null, source_markdown_slug: 'smoke-72-relink/page', embedding: null },
        { fact: 'smoke 72 loose', entity_slug: null, kind: 'fact', visibility: 'private', source: 'smoke', row_num: null, source_markdown_slug: null, embedding: null },
        { fact: 'smoke 72 entity owned', entity_slug: 'people/smoke-72', kind: 'fact', visibility: 'private', source: 'smoke', row_num: 2, source_markdown_slug: 'smoke-72-relink/fence', embedding: null },
      ], { source_id: source });
      const expired = await engine.insertFact({ fact: 'smoke 72 expired owned', entity_slug: null, visibility: 'private', source: 'smoke', embedding: null }, { source_id: source });
      await engine.executeRaw(`UPDATE facts SET row_num=3, source_markdown_slug='smoke-72-relink/fence' WHERE id=$1`, [expired.id]);
      await engine.expireFact(expired.id);
      expect(await engine.countRelinkCandidates(source)).toBe(2);
    } finally { await engine.executeRaw(`DELETE FROM sources WHERE id=$1`, [source]); }
  },
// end smoke: countRelinkCandidates
// smoke: countUnfencedFactGroups
  countUnfencedFactGroups: async () => {
    // Groups include only live, non-fence, non-ontology rows and distinguish live entity homes from missing homes.
    const source = 'smoke-72-unfenced-groups';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [source]);
    try {
      await engine.putPage('people/smoke-72-live', { type: 'note', title: 'live', compiled_truth: '', timeline: '' }, { sourceId: source });
      await engine.insertFacts([
        { fact: 'smoke 72 loose a', entity_slug: null, kind: 'fact', visibility: 'private', source: 'smoke', embedding: null },
        { fact: 'smoke 72 loose b', entity_slug: null, kind: 'fact', visibility: 'private', source: 'smoke', embedding: null },
        { fact: 'smoke 72 live home', entity_slug: 'people/smoke-72-live', kind: 'fact', visibility: 'private', source: 'smoke', embedding: null },
        { fact: 'smoke 72 absent home', entity_slug: 'people/smoke-72-absent', kind: 'fact', visibility: 'private', source: 'smoke', embedding: null },
        { fact: 'smoke 72 fenced', entity_slug: 'people/smoke-72-live', kind: 'fact', visibility: 'private', source: 'smoke', row_num: 1, source_markdown_slug: 'smoke-72/fence', embedding: null },
      ], { source_id: source });
      await engine.mergeOntologyFact({ entitySlug: 'people/smoke-72-live', dimension: 'role', value: 'tester', source: 'smoke', sourceId: source } as never);
      const groups = (await engine.countUnfencedFactGroups({ sourceId: source }))
        .map(({ has_entity, page_exists, n }) => [has_entity, page_exists, Number(n)])
        .sort((a, b) => String(a).localeCompare(String(b)));
      expect(groups).toEqual([[false, false, 2], [true, false, 1], [true, true, 1]]);
      expect(await engine.countUnfencedFactGroups({ sourceId: 'smoke-72-no-source' })).toEqual([]);
    } finally { await engine.executeRaw(`DELETE FROM sources WHERE id=$1`, [source]); }
  },
// end smoke: countUnfencedFactGroups
// smoke: linkSupersededFact
  linkSupersededFact: async () => {
    // Linking points precisely the replaced row at its existing successor, and the paired replacement read exposes the same fence page.
    const source = 'smoke-72-superseded-link';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [source]);
    try {
      const { ids } = await engine.insertFacts([1, 2].map(n => ({ fact: `smoke 72 supersession ${n}`, entity_slug: 'people/smoke-72', kind: 'fact' as const, visibility: 'private' as const, source: 'smoke', row_num: n, source_markdown_slug: 'smoke-72/fence', valid_from: new Date(`2026-01-0${n}T00:00:00.000Z`), embedding: null })), { source_id: source });
      await engine.linkSupersededFact(ids[0], ids[1]);
      expect((await engine.executeRaw<{ superseded_by: number | string | null }>(`SELECT superseded_by FROM facts WHERE id=$1`, [ids[0]]))[0]!.superseded_by).toBe(ids[1]);
      expect(await engine.readSupersessionReplacement(ids[1], ids[0])).toMatchObject({ row_num: 2, same_page: true });
    } finally { await engine.executeRaw(`DELETE FROM sources WHERE id=$1`, [source]); }
  },
// end smoke: linkSupersededFact
// smoke: listCaptureDuplicateCandidates
  listCaptureDuplicateCandidates: async () => {
    // Candidate capture normalizes text, honors visibility/attribution, excludes lapsed rows, and caps newest results.
    const source = 'smoke-72-capture-dupes'; const text = 'Smoke 72 duplicate text';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [source]);
    try {
      const inserted = await Promise.all([
        engine.insertFact({ fact: text, entity_slug: null, visibility: 'world', source: 'smoke', embedding: null }, { source_id: source }),
        engine.insertFact({ fact: 'smoke  72 DUPLICATE text', entity_slug: null, visibility: 'private', source: 'smoke', attributed_to: 'user', embedding: null }, { source_id: source }),
        engine.insertFact({ fact: text, entity_slug: null, visibility: 'private', source: 'smoke', attributed_to: 'other', embedding: null }, { source_id: source }),
        engine.insertFact({ fact: text, entity_slug: null, visibility: 'private', source: 'smoke', valid_until: new Date('2020-01-01T00:00:00.000Z'), embedding: null }, { source_id: source }),
      ]);
      const ids = inserted.map(row => Number(row.id));
      const all = await engine.listCaptureDuplicateCandidates({ sourceId: source, visibilities: ['world', 'private'], fact: text, attributedTo: null, replacingPage: null, scanLimit: 10 });
      expect(all.map(row => Number(row.id)).sort((a, b) => a - b)).toEqual(ids.slice(0, 3));
      const user = await engine.listCaptureDuplicateCandidates({ sourceId: source, visibilities: ['private'], fact: text, attributedTo: 'user', replacingPage: null, scanLimit: 10 });
      expect(user.map(row => Number(row.id))).toEqual([ids[1]]);
      const capped = await engine.listCaptureDuplicateCandidates({ sourceId: source, visibilities: ['world', 'private'], fact: text, attributedTo: null, replacingPage: null, scanLimit: 2 });
      expect(capped).toHaveLength(2);
    } finally { await engine.executeRaw(`DELETE FROM sources WHERE id=$1`, [source]); }
  },
// end smoke: listCaptureDuplicateCandidates
// smoke: listPageAliasNames
  listPageAliasNames: async () => {
    // Alias names are source-scoped and only the requested page slugs are returned, including a soft-deleted page's stored aliases.
    const source = 'smoke-72-page-aliases'; const other = 'smoke-72-page-aliases-other';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [source, other]);
    try {
      await engine.putPage('people/smoke-72-a', { type: 'note', title: 'A', compiled_truth: '', timeline: '' }, { sourceId: source });
      await engine.putPage('people/smoke-72-gone', { type: 'note', title: 'Gone', compiled_truth: '', timeline: '' }, { sourceId: source });
      await engine.putPage('people/smoke-72-a', { type: 'note', title: 'Other', compiled_truth: '', timeline: '' }, { sourceId: other });
      await engine.setPageAliases('people/smoke-72-a', source, ['smoke a', 'smoke alias']);
      await engine.setPageAliases('people/smoke-72-gone', source, ['smoke gone']);
      await engine.setPageAliases('people/smoke-72-a', other, ['other alias']);
      await engine.softDeletePage('people/smoke-72-gone', { sourceId: source });
      const aliases = await engine.listPageAliasNames(source, ['people/smoke-72-a', 'people/smoke-72-gone', 'people/smoke-72-missing']);
      expect(aliases.map(row => `${row.slug}:${row.alias_norm}`).sort()).toEqual(['people/smoke-72-a:smoke a', 'people/smoke-72-a:smoke alias', 'people/smoke-72-gone:smoke gone']);
      expect(await engine.listPageAliasNames(other, ['people/smoke-72-a'])).toEqual([{ slug: 'people/smoke-72-a', alias_norm: 'other alias' }]);
    } finally { await engine.executeRaw(`DELETE FROM sources WHERE id=ANY($1::text[])`, [[source, other]]); }
  },
// end smoke: listPageAliasNames
// smoke: listRelinkCandidateRows
  listRelinkCandidateRows: async () => {
    // The relink scan contains only loose active facts after its cursor, source-scoped and in increasing id order.
    const source = 'smoke-72-relink-rows';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [source]);
    try {
      const first = await engine.insertFact({ fact: 'smoke 72 loose first', entity_slug: null, visibility: 'world', source: 'smoke', embedding: null }, { source_id: source });
      const second = await engine.insertFact({ fact: 'smoke 72 loose second', entity_slug: null, visibility: 'private', source: 'smoke', context: 'smoke context', embedding: null }, { source_id: source });
      await engine.insertFacts([{ fact: 'smoke 72 fenced', entity_slug: null, kind: 'fact', visibility: 'private', source: 'smoke', row_num: 1, source_markdown_slug: 'smoke-72/fence', embedding: null }], { source_id: source });
      await engine.insertFact({ fact: 'smoke 72 entity', entity_slug: 'people/smoke-72', visibility: 'private', source: 'smoke', embedding: null }, { source_id: source });
      const all = await engine.listRelinkCandidateRows({ sourceId: source, afterId: 0, since: null, limit: 10 });
      expect(all.map(row => Number(row.id))).toEqual([Number(first.id), Number(second.id)]);
      expect(all[1]).toMatchObject({ fact: 'smoke 72 loose second', visibility: 'private', context: 'smoke context' });
      expect(await engine.listRelinkCandidateRows({ sourceId: source, afterId: Number(first.id), since: null, limit: 1 })).toMatchObject([{ id: second.id }]);
      expect(await engine.listRelinkCandidateRows({ sourceId: source, afterId: 0, since: new Date('2999-01-01T00:00:00.000Z'), limit: 10 })).toEqual([]);
    } finally { await engine.executeRaw(`DELETE FROM sources WHERE id=$1`, [source]); }
  },
// end smoke: listRelinkCandidateRows
// smoke: listUnfencedFactRows
  listUnfencedFactRows: async () => {
    // The unfenced scan reports live homes, ignores fence and ontology rows, and its fenceable mode returns only adoptable rows.
    const source = 'smoke-72-unfenced-rows';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [source]);
    try {
      await engine.putPage('people/smoke-72-live', { type: 'note', title: 'live', compiled_truth: '', timeline: '' }, { sourceId: source });
      await engine.insertFacts([
        { fact: 'smoke 72 adoptable', entity_slug: 'people/smoke-72-live', kind: 'fact', visibility: 'world', source: 'smoke', embedding: null },
        { fact: 'smoke 72 missing', entity_slug: 'people/smoke-72-missing', kind: 'fact', visibility: 'private', source: 'smoke', embedding: null },
        { fact: 'smoke 72 loose row', entity_slug: null, kind: 'fact', visibility: 'private', source: 'smoke', embedding: null },
        { fact: 'smoke 72 fenced row', entity_slug: 'people/smoke-72-live', kind: 'fact', visibility: 'private', source: 'smoke', row_num: 1, source_markdown_slug: 'smoke-72/fence', embedding: null },
      ], { source_id: source });
      await engine.mergeOntologyFact({ entitySlug: 'people/smoke-72-live', dimension: 'role', value: 'tester', source: 'smoke', sourceId: source } as never);
      const all = await engine.listUnfencedFactRows({ sourceId: source });
      expect(all.map(row => [row.fact, row.page_exists])).toEqual([
        ['smoke 72 adoptable', true], ['smoke 72 missing', false], ['smoke 72 loose row', false],
      ]);
      expect((await engine.listUnfencedFactRows({ sourceId: source, fenceableSourceIds: [source] })).map(row => row.fact)).toEqual(['smoke 72 adoptable']);
      expect(await engine.listUnfencedFactRows({ sourceId: source, fenceableSourceIds: [] })).toEqual([]);
    } finally { await engine.executeRaw(`DELETE FROM sources WHERE id=$1`, [source]); }
  },
// end smoke: listUnfencedFactRows
// smoke: readSupersessionReplacement
  readSupersessionReplacement: async () => {
    // Replacement lookup returns its row coordinate and validity pair, distinguishes pages, and returns null when either fact is absent.
    const source = 'smoke-72-supersession-read';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [source]);
    try {
      const { ids } = await engine.insertFacts([
        { fact: 'smoke 72 old', entity_slug: 'people/smoke-72', kind: 'fact', visibility: 'private', source: 'smoke', row_num: 1, source_markdown_slug: 'smoke-72/fence', valid_from: new Date('2026-01-01T00:00:00.000Z'), valid_until: new Date('2026-02-01T00:00:00.000Z'), embedding: null },
        { fact: 'smoke 72 new same', entity_slug: 'people/smoke-72', kind: 'fact', visibility: 'private', source: 'smoke', row_num: 2, source_markdown_slug: 'smoke-72/fence', valid_from: new Date('2026-02-01T00:00:00.000Z'), embedding: null },
        { fact: 'smoke 72 new elsewhere', entity_slug: 'people/smoke-72', kind: 'fact', visibility: 'private', source: 'smoke', row_num: 3, source_markdown_slug: 'smoke-72/other', valid_from: new Date('2026-03-01T00:00:00.000Z'), embedding: null },
      ], { source_id: source });
      expect(await engine.readSupersessionReplacement(ids[1], ids[0])).toMatchObject({ row_num: 2, same_page: true, old_until: expect.anything() });
      expect(await engine.readSupersessionReplacement(ids[2], ids[0])).toMatchObject({ row_num: 3, same_page: false });
      expect(await engine.readSupersessionReplacement(999_999, ids[0])).toBeNull();
      expect(await engine.readSupersessionReplacement(ids[1], 999_999)).toBeNull();
    } finally { await engine.executeRaw(`DELETE FROM sources WHERE id=$1`, [source]); }
  },
// end smoke: readSupersessionReplacement
