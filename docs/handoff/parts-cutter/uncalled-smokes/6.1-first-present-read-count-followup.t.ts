// smoke-format: verbatim
// First-present semantic PGLite smoke bodies for the 6.1 page/link read and count surface.
// smoke: countDatedMeetingPages
  countDatedMeetingPages: async () => {
    // Counts only live meeting rows with an effective date.
    const source = 'smoke-61-dated-meetings';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [source]);
    try {
      for (const [slug, date] of [['dated', '2026-01-02'], ['undated', null], ['gone', '2026-01-03']] as const) {
        await engine.putPage(`smoke-61/meetings/${slug}`, { type: 'meeting', title: slug, compiled_truth: slug, timeline: '', ...(date ? { effective_date: new Date(`${date}T00:00:00Z`), effective_date_source: 'date' } : {}) }, { sourceId: source });
      }
      await engine.softDeletePage('smoke-61/meetings/gone', { sourceId: source });
      expect(await engine.countDatedMeetingPages()).toBe(1);
    } finally { await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [source]); }
  },
// end smoke: countDatedMeetingPages
// smoke: countEntityPages
  countEntityPages: async () => {
    // Counts the requested live entity types, optionally narrowed to their source and excluding quarantine-marked rows.
    const source = 'smoke-61-entity-count-isolated';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [source]);
    try {
      const filter = { types: ['person', 'company'], per_source: [] };
      const globalVisibleBefore = await engine.countEntityPages(filter, { excludeQuarantined: true });
      expect(await engine.countEntityPages(filter, { sourceId: source })).toBe(0);
      await engine.putPage('smoke-61-entity-count/person', { type: 'person', title: 'Person', compiled_truth: '', timeline: '' }, { sourceId: source });
      await engine.putPage('smoke-61-entity-count/company', { type: 'company', title: 'Company', compiled_truth: '', timeline: '', frontmatter: { quarantine: true } }, { sourceId: source });
      await engine.putPage('smoke-61-entity-count/note', { type: 'note', title: 'Note', compiled_truth: '', timeline: '' }, { sourceId: source });
      expect(await engine.countEntityPages(filter, { sourceId: source })).toBe(2);
      expect(await engine.countEntityPages(filter, { excludeQuarantined: true })).toBe(globalVisibleBefore + 1);
      expect(await engine.countEntityPages({ types: [], per_source: [] })).toBe(0);
    } finally { await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [source]); }
  },
// end smoke: countEntityPages
// smoke: entityGraphCoverage
  entityGraphCoverage: async () => {
    // Excludes quarantined entities and fixtures while counting links at either end and distinct timeline-bearing entities.
    const source = 'smoke-61-entity-graph-isolated';
    const slugs = ['smoke-61-entity-graph/a', 'smoke-61-entity-graph/b'];
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [source]);
    try {
      // This API is intentionally brain-wide. Assert only the exact delta our isolated source contributes.
      const before = await engine.entityGraphCoverage({ types: ['person'], per_source: [] });
      for (const slug of slugs) await engine.putPage(slug, { type: 'person', title: slug, compiled_truth: '', timeline: '' }, { sourceId: source });
      await engine.putPage('tools/gbrain/test/smoke-61-ignored', { type: 'person', title: 'Ignored', compiled_truth: '', timeline: '' }, { sourceId: source });
      await engine.putPage('smoke-61-entity-graph/quarantined', { type: 'person', title: 'Quarantined', compiled_truth: '', timeline: '', frontmatter: { quarantine: { reason: 'smoke' } } }, { sourceId: source });
      await engine.addLink(slugs[0]!, slugs[1]!, '', 'cites', 'manual', undefined, undefined, { fromSourceId: source, toSourceId: source });
      await engine.addTimelineEntry(slugs[1]!, { date: '2026-01-01', summary: 'seen' }, { sourceId: source });
      expect(await engine.entityGraphCoverage({ types: ['person'], per_source: [] })).toEqual({ entities: before!.entities + 2, connected: before!.connected + 2, withTimeline: before!.withTimeline + 1 });
    } finally { await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [source]); }
  },
// end smoke: entityGraphCoverage
// smoke: inboundLinkCoverage
  inboundLinkCoverage: async () => {
    // Counts live target pages with any inbound link, while the source filter changes both numerator and denominator.
    const source = 'smoke-61-inbound-coverage';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [source]);
    try {
      for (const slug of ['a', 'b', 'gone']) await engine.putPage(`smoke-61/inbound/${slug}`, { type: 'note', title: slug, compiled_truth: '', timeline: '' }, { sourceId: source });
      await engine.addLink('smoke-61/inbound/a', 'smoke-61/inbound/b', '', 'cites', 'manual', undefined, undefined, { fromSourceId: source, toSourceId: source });
      await engine.softDeletePage('smoke-61/inbound/gone', { sourceId: source });
      expect(await engine.inboundLinkCoverage({ sourceIds: [source] })).toEqual({ livePages: 2, linkedPages: 1 });
      expect(await engine.inboundLinkCoverage({ sourceIds: [] })).toEqual({ livePages: 0, linkedPages: 0 });
    } finally { await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [source]); }
  },
// end smoke: inboundLinkCoverage
// smoke: countForeignEdges
  countForeignEdges: async () => {
    // Counts an edge once for each requested direction when its two endpoints belong to different sources.
    const [left, right] = ['smoke-61-foreign-left', 'smoke-61-foreign-right'];
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [left, right]);
    try {
      await engine.putPage('smoke-61/foreign/root', { type: 'note', title: 'root', compiled_truth: '', timeline: '' }, { sourceId: left });
      await engine.putPage('smoke-61/foreign/far', { type: 'note', title: 'far', compiled_truth: '', timeline: '' }, { sourceId: right });
      await engine.addLink('smoke-61/foreign/root', 'smoke-61/foreign/far', '', 'cites', 'manual', undefined, undefined, { fromSourceId: left, toSourceId: right });
      expect(await engine.countForeignEdges('smoke-61/foreign/root', left, 'out')).toBe(1);
      expect(await engine.countForeignEdges('smoke-61/foreign/root', left, 'in')).toBe(0);
      expect(await engine.countForeignEdges('smoke-61/foreign/root', left, 'both')).toBe(1);
    } finally { await engine.executeRaw(`DELETE FROM sources WHERE id = ANY($1::text[])`, [[left, right]]); }
  },
// end smoke: countForeignEdges
// smoke: countPagesWithMentionLinks
  countPagesWithMentionLinks: async () => {
    // Counts each live origin once when it has one or more outgoing mentions links, excluding other link kinds and deleted origins.
    const source = 'smoke-61-mention-links';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [source]);
    try {
      for (const slug of ['a', 'b', 'c', 'target']) await engine.putPage(`smoke-61/mentions/${slug}`, { type: 'note', title: slug, compiled_truth: '', timeline: '' }, { sourceId: source });
      await engine.addLink('smoke-61/mentions/a', 'smoke-61/mentions/target', '', 'mentions', 'mentions', undefined, undefined, { fromSourceId: source, toSourceId: source });
      await engine.addLink('smoke-61/mentions/a', 'smoke-61/mentions/b', '', 'mentions', 'mentions', undefined, undefined, { fromSourceId: source, toSourceId: source });
      await engine.addLink('smoke-61/mentions/c', 'smoke-61/mentions/target', '', 'cites', 'manual', undefined, undefined, { fromSourceId: source, toSourceId: source });
      expect(await engine.countPagesWithMentionLinks()).toBe(1);
    } finally { await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [source]); }
  },
// end smoke: countPagesWithMentionLinks
// smoke: listLivePageSummaries
  listLivePageSummaries: async () => {
    // Returns only live pages in the requested source with type and quarantine state.
    const source = 'smoke-61-live-summaries';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [source]);
    try {
      await engine.putPage('smoke-61/live/open', { type: 'note', title: 'open', compiled_truth: '', timeline: '' }, { sourceId: source });
      await engine.putPage('smoke-61/live/quarantined', { type: 'person', title: 'q', compiled_truth: '', timeline: '', frontmatter: { quarantine: true } }, { sourceId: source });
      await engine.putPage('smoke-61/live/gone', { type: 'note', title: 'gone', compiled_truth: '', timeline: '' }, { sourceId: source });
      await engine.softDeletePage('smoke-61/live/gone', { sourceId: source });
      expect((await engine.listLivePageSummaries({ sourceId: source })).map(r => ({ slug: r.slug, type: r.type, quarantined: r.quarantined })).sort((a, b) => a.slug.localeCompare(b.slug))).toEqual([
        { slug: 'smoke-61/live/open', type: 'note', quarantined: false }, { slug: 'smoke-61/live/quarantined', type: 'person', quarantined: true },
      ]);
    } finally { await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [source]); }
  },
// end smoke: listLivePageSummaries
// smoke: listLinkEndpointPages
  listLinkEndpointPages: async () => {
    // Returns an origin-source row first, then a same-slug row from another source only when the origin lacks it or it is explicitly cross-source.
    const [own, other] = ['smoke-61-endpoint-own', 'smoke-61-endpoint-other'];
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [own, other]);
    try {
      for (const [source, slug] of [[own, 'present'], [other, 'present'], [other, 'missing']] as const) await engine.putPage(`smoke-61/endpoints/${slug}`, { type: 'note', title: `${source}/${slug}`, compiled_truth: '', timeline: '' }, { sourceId: source });
      const rows = await engine.listLinkEndpointPages(own, ['smoke-61/endpoints/present', 'smoke-61/endpoints/missing'], ['smoke-61/endpoints/present']);
      expect(rows.map(r => `${r.source_id}:${r.slug}:${r.updated_at_iso === null ? 'other' : 'own'}`)).toEqual([
        `${own}:smoke-61/endpoints/present:own`, `${other}:smoke-61/endpoints/present:other`, `${other}:smoke-61/endpoints/missing:other`,
      ]);
    } finally { await engine.executeRaw(`DELETE FROM sources WHERE id = ANY($1::text[])`, [[own, other]]); }
  },
// end smoke: listLinkEndpointPages
// smoke: listLinkPageMetadataForSlugs
  listLinkPageMetadataForSlugs: async () => {
    // Filters to named live pages in one source, deduplicating asks and preserving stored aliases.
    const source = 'smoke-61-link-metadata';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [source]);
    try {
      await engine.putPage('smoke-61/meta/a', { type: 'note', title: 'A', compiled_truth: '', timeline: '' }, { sourceId: source });
      await engine.putPage('smoke-61/meta/b', { type: 'note', title: 'B', compiled_truth: '', timeline: '', frontmatter: { aliases: ['Bee'] } }, { sourceId: source });
      await engine.putPage('smoke-61/meta/gone', { type: 'note', title: 'Gone', compiled_truth: '', timeline: '' }, { sourceId: source });
      await engine.softDeletePage('smoke-61/meta/gone', { sourceId: source });
      const rows = await engine.listLinkPageMetadataForSlugs(source, ['smoke-61/meta/b', 'smoke-61/meta/a', 'smoke-61/meta/b', 'missing', 'smoke-61/meta/gone']);
      expect(rows.map(r => ({ slug: r.slug, title: r.title, aliases: r.aliases ?? null }))).toEqual([{ slug: 'smoke-61/meta/a', title: 'A', aliases: null }, { slug: 'smoke-61/meta/b', title: 'B', aliases: ['Bee'] }]);
      expect(await engine.listLinkPageMetadataForSlugs(source, [])).toEqual([]);
    } finally { await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [source]); }
  },
// end smoke: listLinkPageMetadataForSlugs
// smoke: readPageTitlesById
  readPageTitlesById: async () => {
    // Resolves requested ids regardless of deletion, with no synthetic row for an absent id.
    const source = 'smoke-61-page-titles';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [source]);
    try {
      const ids = await engine.executeRaw<{ id: number }>(`INSERT INTO pages(source_id, slug, type, title, compiled_truth) VALUES ($1, 'smoke-61/titles/live', 'note', 'Live title', ''), ($1, 'smoke-61/titles/gone', 'note', 'Gone title', '') RETURNING id`, [source]);
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE id = $1`, [ids[1]!.id]);
      const titles = await engine.readPageTitlesById([ids[1]!.id, 999999999, ids[0]!.id]);
      expect(titles.map(r => ({ id: Number(r.id), title: r.title })).sort((a, b) => a.id - b.id)).toEqual([{ id: ids[0]!.id, title: 'Live title' }, { id: ids[1]!.id, title: 'Gone title' }]);
    } finally { await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [source]); }
  },
// end smoke: readPageTitlesById
// smoke: readPageReferenceDate
  readPageReferenceDate: async () => {
    // Uses the effective date when present, otherwise update time, and refuses deleted or missing pages.
    const source = 'smoke-61-reference-date';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [source]);
    try {
      await engine.putPage('smoke-61/date/dated', { type: 'note', title: 'dated', compiled_truth: '', timeline: '', effective_date: new Date('2026-03-04T05:06:07Z'), effective_date_source: 'date' }, { sourceId: source });
      await engine.putPage('smoke-61/date/gone', { type: 'note', title: 'gone', compiled_truth: '', timeline: '' }, { sourceId: source });
      await engine.softDeletePage('smoke-61/date/gone', { sourceId: source });
      expect(await engine.readPageReferenceDate(source, 'smoke-61/date/dated')).toBe('2026-03-04T05:06:07.000000Z');
      expect(await engine.readPageReferenceDate(source, 'smoke-61/date/gone')).toBeNull();
      expect(await engine.readPageReferenceDate(source, 'missing')).toBeNull();
    } finally { await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [source]); }
  },
// end smoke: readPageReferenceDate
// smoke: probePageTypes
  probePageTypes: async () => {
    // Marks every requested type set independently and exposes available live types only when a nonempty set misses.
    const source = 'smoke-61-type-probe';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [source]);
    try {
      await engine.putPage('smoke-61/probe/person', { type: 'person', title: 'person', compiled_truth: '', timeline: '' }, { sourceId: source });
      await engine.putPage('smoke-61/probe/note', { type: 'note', title: 'note', compiled_truth: '', timeline: '' }, { sourceId: source });
      expect(await engine.probePageTypes([['person'], []], { sourceId: source })).toEqual({ present: [true, false], available: null });
      const miss = await engine.probePageTypes([['person'], ['memo']], { sourceId: source });
      expect({ ...miss, available: miss.available?.sort() }).toEqual({ present: [true, false], available: ['note', 'person'] });
    } finally { await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [source]); }
  },
// end smoke: probePageTypes
// smoke: readPrefixAnchoredPages
  readPrefixAnchoredPages: async () => {
    // Anchors only live, eligible pages under a literal slug prefix; excluded question and pinned pages never appear.
    const source = 'smoke-61-prefix-anchor';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [source]);
    try {
      for (const [slug, type, frontmatter] of [['smoke-61/projects/a', 'note', {}], ['smoke-61/projects/b', 'note', {}], ['smoke-61/projects/question', 'question', {}], ['smoke-61/projects/pinned', 'note', { pinned_question: true }], ['smoke-61/projectsx/no', 'note', {}]] as const) {
        await engine.putPage(slug, { type, title: slug, compiled_truth: '', timeline: '', frontmatter }, { sourceId: source });
      }
      const rows = await engine.readPrefixAnchoredPages(source, 'smoke-61/projects/');
      expect(rows.map(r => r.slug).sort()).toEqual(['smoke-61/projects/a', 'smoke-61/projects/b']);
    } finally { await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [source]); }
  },
// end smoke: readPrefixAnchoredPages
// smoke: readEntityAnchoredPages
  readEntityAnchoredPages: async () => {
    // Returns a live entity and other eligible source pages that name its title as a word or link to it.
    const source = 'smoke-61-entity-anchor';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [source]);
    try {
      await engine.putPage('smoke-61/people/nova-example', { type: 'person', title: 'Nova Example', compiled_truth: '', timeline: '' }, { sourceId: source });
      await engine.sealChunks('smoke-61/people/nova-example', [{ chunk_index: 0, chunk_text: 'Nova Example', chunk_source: 'compiled_truth' }], { sourceId: source });
      await engine.putPage('smoke-61/notes/word', { type: 'note', title: 'word', compiled_truth: 'Nova Example leads the work.', timeline: '' }, { sourceId: source });
      await engine.sealChunks('smoke-61/notes/word', [{ chunk_index: 0, chunk_text: 'Nova Example leads the work.', chunk_source: 'compiled_truth' }], { sourceId: source });
      await engine.putPage('smoke-61/notes/link', { type: 'note', title: 'link', compiled_truth: '', timeline: '' }, { sourceId: source });
      await engine.sealChunks('smoke-61/notes/link', [{ chunk_index: 0, chunk_text: 'quiet', chunk_source: 'compiled_truth' }], { sourceId: source });
      await engine.putPage('smoke-61/questions/hidden', { type: 'question', title: 'question', compiled_truth: 'Nova', timeline: '' }, { sourceId: source });
      await engine.addLink('smoke-61/notes/link', 'smoke-61/people/nova-example', '', 'cites', 'manual', undefined, undefined, { fromSourceId: source, toSourceId: source });
      const found = await engine.readEntityAnchoredPages(source, 'smoke-61/people/nova-example');
      expect({ title: found.entity?.title, slugs: found.pages.map(r => r.slug).sort() }).toEqual({ title: 'Nova Example', slugs: ['smoke-61/notes/link', 'smoke-61/notes/word'] });
      expect(await engine.readEntityAnchoredPages(source, 'missing')).toEqual({ entity: null, pages: [] });
    } finally { await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [source]); }
  },
// end smoke: readEntityAnchoredPages
// smoke: readLongPageSizes
  readLongPageSizes: async () => {
    // Measures characters and UTF-8 bytes from served text, adding timeline only when requested and filtering to the scoped source.
    const source = 'smoke-61-long-page';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [source]);
    try {
      const page = await engine.putPage('smoke-61/long/euro', { type: 'note', title: 'euro', compiled_truth: 'é', timeline: 'xy' }, { sourceId: source });
      await engine.sealChunks('smoke-61/long/euro', [{ chunk_index: 0, chunk_text: 'é', chunk_source: 'compiled_truth' }], { sourceId: source });
      const row = page;
      expect(await engine.readLongPageSizes([row!.id], { sourceId: source }, { includeTimeline: false })).toEqual([{ id: row!.id, chars: 1, bytes: 4 }]);
      expect(await engine.readLongPageSizes([row!.id], { sourceId: source }, { includeTimeline: true })).toEqual([{ id: row!.id, chars: 24, bytes: 25 }]);
      expect(await engine.readLongPageSizes([row!.id], { sourceId: 'other' }, { includeTimeline: true })).toEqual([]);
    } finally { await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [source]); }
  },
// end smoke: readLongPageSizes
// smoke: readImageSealProbe
  readImageSealProbe: async () => {
    // Reports a sealed image row only at or beyond the safe chunker fence, distinguishing visual from text-only chunks.
    const source = 'smoke-61-image-seal';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [source]);
    try {
      const ids = await engine.executeRaw<{ id: number }>(`INSERT INTO pages(source_id, slug, type, title, compiled_truth, chunker_version) VALUES ($1, 'smoke-61/images/visual', 'note', 'visual', '', 4), ($1, 'smoke-61/images/old', 'note', 'old', '', 3) RETURNING id`, [source]);
      const vector = `[${Array(1024).fill('0.1').join(',')}]`;
      await engine.executeRaw(`INSERT INTO content_chunks(page_id, chunk_index, chunk_source, chunk_text, embedding_image) VALUES ($1, 0, 'compiled_truth', 'visual', $3::vector), ($2, 0, 'compiled_truth', 'old', $3::vector)`, [ids[0]!.id, ids[1]!.id, vector]);
      expect(await engine.readImageSealProbe(source, 'smoke-61/images/visual')).toEqual({ has_visual: true });
      expect(await engine.readImageSealProbe(source, 'smoke-61/images/old')).toBeNull();
      expect(await engine.readImageSealProbe(source, 'missing')).toBeNull();
    } finally { await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [source]); }
  },
// end smoke: readImageSealProbe
