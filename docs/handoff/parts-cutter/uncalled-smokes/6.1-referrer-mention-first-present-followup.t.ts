// smoke-format: verbatim
// First-present semantic PGLite smoke bodies for the remaining 6.1 mention, referrer, and inbound-read surface.
// smoke: countInboundLinks
  countInboundLinks: async () => {
    // Counts non-mention links to the source-scoped target only from live origins, with the origin-source constraint applied independently.
    const [source, other] = ['smoke-61-inbound', 'smoke-61-inbound-other'];
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [source, other]);
    try {
      for (const [id, slug] of [[source, 'smoke-61/inbound/target'], [source, 'smoke-61/inbound/local'], [source, 'smoke-61/inbound/mention'], [source, 'smoke-61/inbound/gone'], [other, 'smoke-61/inbound/far']] as const) {
        await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: '', timeline: '' }, { sourceId: id });
      }
      await engine.addLink('smoke-61/inbound/local', 'smoke-61/inbound/target', '', 'cites', 'manual', undefined, undefined, { fromSourceId: source, toSourceId: source });
      await engine.addLink('smoke-61/inbound/mention', 'smoke-61/inbound/target', '', 'mentions', 'mentions', undefined, undefined, { fromSourceId: source, toSourceId: source });
      await engine.addLink('smoke-61/inbound/gone', 'smoke-61/inbound/target', '', 'cites', 'manual', undefined, undefined, { fromSourceId: source, toSourceId: source });
      await engine.addLink('smoke-61/inbound/far', 'smoke-61/inbound/target', '', 'cites', 'manual', undefined, undefined, { fromSourceId: other, toSourceId: source });
      await engine.softDeletePage('smoke-61/inbound/gone', { sourceId: source });
      expect(await engine.countInboundLinks('smoke-61/inbound/target', source, { excludePrivate: false, originSameSource: false })).toBe(1);
      expect(await engine.countInboundLinks('smoke-61/inbound/target', source, { excludePrivate: false, originSameSource: true })).toBe(1);
      expect(await engine.countInboundLinks('smoke-61/inbound/missing', source, { excludePrivate: false, originSameSource: false })).toBe(0);
    } finally { await engine.executeRaw(`DELETE FROM sources WHERE id = ANY($1::text[])`, [[source, other]]); }
  },
// end smoke: countInboundLinks
// smoke: countLivePagesInSource
  countLivePagesInSource: async () => {
    // Counts only live rows of the asked source, excluding soft-deleted and other-source pages.
    const [source, other] = ['smoke-61-live-count', 'smoke-61-live-count-other'];
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [source, other]);
    try {
      for (const [id, slug] of [[source, 'smoke-61/live-count/a'], [source, 'smoke-61/live-count/b'], [source, 'smoke-61/live-count/gone'], [other, 'smoke-61/live-count/a']] as const) {
        await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: '', timeline: '' }, { sourceId: id });
      }
      await engine.softDeletePage('smoke-61/live-count/gone', { sourceId: source });
      expect(await engine.countLivePagesInSource(source)).toBe(2);
      expect(await engine.countLivePagesInSource(other)).toBe(1);
      expect(await engine.countLivePagesInSource('smoke-61-live-count-missing')).toBe(0);
    } finally { await engine.executeRaw(`DELETE FROM sources WHERE id = ANY($1::text[])`, [[source, other]]); }
  },
// end smoke: countLivePagesInSource
// smoke: countMentionDueSince
  countMentionDueSince: async () => {
    // Counts current live pages after the text timestamp when their mention state is absent or stale, never deleted or future-bound rows.
    const source = 'smoke-61-mention-due';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [source]);
    try {
      for (const slug of ['a', 'b', 'gone']) await engine.putPage(`smoke-61/mention-due/${slug}`, { type: 'note', title: slug, compiled_truth: '', timeline: '' }, { sourceId: source });
      await engine.softDeletePage('smoke-61/mention-due/gone', { sourceId: source });
      expect(await engine.countMentionDueSince(source, '-infinity', 999)).toBe(2);
      expect(await engine.countMentionDueSince(source, '2999-01-01T00:00:00.000Z', 999)).toBe(0);
    } finally { await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [source]); }
  },
// end smoke: countMentionDueSince
// smoke: countReferrerRows
  countReferrerRows: async () => {
    // Counts live referrers of the selected canonical or stored type, excluding the target itself and deleted referrers.
    const source = 'smoke-61-referrer-count';
    const target = 'smoke-61/referrer-count/target';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [source]);
    try {
      await engine.putPage(target, { type: 'company', title: 'Target', compiled_truth: '', timeline: '' }, { sourceId: source });
      for (const [slug, type] of [['note', 'note'], ['meeting', 'meeting'], ['gone', 'note']] as const) {
        await engine.putPage(`smoke-61/referrer-count/${slug}`, { type, title: slug, compiled_truth: '', timeline: '', effective_date: new Date('2026-01-02T00:00:00Z'), effective_date_source: 'date' }, { sourceId: source });
        await engine.addLink(`smoke-61/referrer-count/${slug}`, target, '', 'mentions', 'manual', undefined, undefined, { fromSourceId: source, toSourceId: source });
      }
      await engine.softDeletePage('smoke-61/referrer-count/gone', { sourceId: source });
      const base = { referrerSources: [source], storedTypes: ['note', 'meeting'], canonicalTypes: ['note', 'meeting'], excludePrivate: false };
      expect(await engine.countReferrerRows({ sources: [source], slugs: [target] }, { ...base, type: null })).toBe(2);
      expect(await engine.countReferrerRows({ sources: [source], slugs: [target] }, { ...base, type: 'meeting' })).toBe(1);
      expect(await engine.countReferrerRows({ sources: [source], slugs: [target] }, { ...base, type: 'missing' })).toBe(0);
    } finally { await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [source]); }
  },
// end smoke: countReferrerRows
// smoke: listAttendedOriginSlugs
  listAttendedOriginSlugs: async () => {
    // Selects only self-attended edges from accepted extraction sources, preserving the deleted origin and respecting a supplied slug set.
    const source = 'smoke-61-attended';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [source]);
    try {
      for (const slug of ['a', 'b', 'manual', 'not-self', 'gone']) await engine.putPage(`smoke-61/attended/${slug}`, { type: 'meeting', title: slug, compiled_truth: '', timeline: '' }, { sourceId: source });
      const self = (slug: string, linkSource: string) => ({ from_slug: slug, to_slug: slug, link_type: 'attended', link_source: linkSource, origin_slug: slug, from_source_id: source, to_source_id: source, origin_source_id: source });
      await engine.addLinksBatch([
        self('smoke-61/attended/a', 'markdown'), self('smoke-61/attended/b', 'frontmatter'), self('smoke-61/attended/gone', 'wikilink-resolved'),
        self('smoke-61/attended/manual', 'manual'), { ...self('smoke-61/attended/not-self', 'markdown'), to_slug: 'smoke-61/attended/a' },
      ]);
      await engine.softDeletePage('smoke-61/attended/gone', { sourceId: source });
      expect((await engine.listAttendedOriginSlugs(source)).sort()).toEqual(['smoke-61/attended/a', 'smoke-61/attended/b', 'smoke-61/attended/gone']);
      expect(await engine.listAttendedOriginSlugs(source, ['smoke-61/attended/b', 'smoke-61/attended/manual'])).toEqual(['smoke-61/attended/b']);
      expect(await engine.listAttendedOriginSlugs(source, [])).toEqual([]);
    } finally { await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [source]); }
  },
// end smoke: listAttendedOriginSlugs
// smoke: listOversizedPages
  listOversizedPages: async () => {
    // Returns live unmarked inline bodies strictly over the byte threshold, largest first; multibyte characters count by bytes.
    const source = 'smoke-61-oversized';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [source]);
    try {
      await engine.putPage('smoke-61/oversized/ascii', { type: 'note', title: 'ascii', compiled_truth: 'a'.repeat(61), timeline: 't'.repeat(10) }, { sourceId: source });
      await engine.putPage('smoke-61/oversized/unicode', { type: 'note', title: 'unicode', compiled_truth: 'é'.repeat(40), timeline: '' }, { sourceId: source });
      await engine.putPage('smoke-61/oversized/skipped', { type: 'note', title: 'skipped', compiled_truth: 'z'.repeat(500), timeline: '', frontmatter: { embed_skip: null } }, { sourceId: source });
      await engine.putPage('smoke-61/oversized/gone', { type: 'note', title: 'gone', compiled_truth: 'z'.repeat(300), timeline: '' }, { sourceId: source });
      await engine.softDeletePage('smoke-61/oversized/gone', { sourceId: source });
      expect((await engine.listOversizedPages(60)).filter(r => r.source_id === source).map(r => `${r.slug}:${r.bytes}`)).toEqual([
        'smoke-61/oversized/unicode:80', 'smoke-61/oversized/ascii:71',
      ]);
    } finally { await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [source]); }
  },
// end smoke: listOversizedPages
// smoke: listReferrerTargetSources
  listReferrerTargetSources: async () => {
    // Lists only requested sources holding a live page at the slug, excluding a deleted duplicate and an unrequested source.
    const sources = ['smoke-61-target-a', 'smoke-61-target-b', 'smoke-61-target-gone', 'smoke-61-target-extra'];
    await engine.executeRaw(`INSERT INTO sources(id, name) SELECT x, x FROM unnest($1::text[]) AS x`, [sources]);
    try {
      for (const source of sources) await engine.putPage('smoke-61/target-sources/shared', { type: 'note', title: source, compiled_truth: '', timeline: '' }, { sourceId: source });
      await engine.softDeletePage('smoke-61/target-sources/shared', { sourceId: 'smoke-61-target-gone' });
      expect((await engine.listReferrerTargetSources('smoke-61/target-sources/shared', sources.slice(0, 3))).sort()).toEqual(['smoke-61-target-a', 'smoke-61-target-b']);
      expect(await engine.listReferrerTargetSources('smoke-61/target-sources/missing', sources)).toEqual([]);
    } finally { await engine.executeRaw(`DELETE FROM sources WHERE id = ANY($1::text[])`, [sources]); }
  },
// end smoke: listReferrerTargetSources
// smoke: readMentionIndexStatus
  readMentionIndexStatus: async () => {
    // Reads only named status rows and preserves a microsecond counted timestamp and nullable last-pass field.
    const [source, other] = ['smoke-61-mention-status', 'smoke-61-mention-status-other'];
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [source, other]);
    try {
      await engine.executeRaw(`INSERT INTO mention_index_status(source_id, state, pending, counted_at, policy_fingerprint) VALUES ($1, 'complete', 3, '2026-01-02T03:04:05.123456Z', 'smoke-fingerprint'), ($2, 'failed', 9, '2026-01-03T00:00:00Z', 'other')`, [source, other]);
      const rows = await engine.readMentionIndexStatus([source, 'smoke-61-mention-status-missing']);
      expect(rows.map(r => ({ source_id: r.source_id, state: r.state, pending: Number(r.pending), counted_at: r.counted_at, last_pass_at: r.last_pass_at, policy_fingerprint: r.policy_fingerprint }))).toEqual([
        { source_id: source, state: 'complete', pending: 3, counted_at: '2026-01-02T03:04:05.123456Z', last_pass_at: null, policy_fingerprint: 'smoke-fingerprint' },
      ]);
    } finally { await engine.executeRaw(`DELETE FROM sources WHERE id = ANY($1::text[])`, [[source, other]]); }
  },
// end smoke: readMentionIndexStatus
// smoke: readReferrerGroupRows
  readReferrerGroupRows: async () => {
    // Groups live referrers by canonical type, reports the full group total, and retains only the newest row at the cap.
    const source = 'smoke-61-referrer-groups';
    const target = 'smoke-61/referrer-groups/target';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [source]);
    try {
      await engine.putPage(target, { type: 'company', title: 'target', compiled_truth: '', timeline: '' }, { sourceId: source });
      for (const [slug, date] of [['older', '2026-01-01'], ['newer', '2026-02-01'], ['meeting', '2026-03-01']] as const) {
        const type = slug === 'meeting' ? 'meeting' : 'note';
        await engine.putPage(`smoke-61/referrer-groups/${slug}`, { type, title: slug, compiled_truth: '', timeline: '', effective_date: new Date(`${date}T00:00:00Z`), effective_date_source: 'date' }, { sourceId: source });
        await engine.addLink(`smoke-61/referrer-groups/${slug}`, target, '', 'mentions', 'manual', undefined, undefined, { fromSourceId: source, toSourceId: source });
      }
      const rows = await engine.readReferrerGroupRows({ sources: [source], slugs: [target] }, { referrerSources: [source], storedTypes: ['note', 'meeting'], canonicalTypes: ['note', 'meeting'], excludePrivate: false, perGroup: 1 });
      expect(rows.map(r => [r.canonical_type, r.slug, Number(r.gtotal)])).toEqual([
        ['meeting', 'smoke-61/referrer-groups/meeting', 1], ['note', 'smoke-61/referrer-groups/newer', 2],
      ]);
    } finally { await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [source]); }
  },
// end smoke: readReferrerGroupRows
// smoke: readReferrerPageDetails
  readReferrerPageDetails: async () => {
    // Hydrates existing ids (including deleted pages) with a bounded body prefix and date-source choice, without inventing an absent id.
    const source = 'smoke-61-referrer-details';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [source]);
    try {
      const page = await engine.putPage('smoke-61/referrer-details/page', { type: 'note', title: 'Detail title', compiled_truth: 'x'.repeat(4_100), timeline: '', effective_date: new Date('2026-01-02T00:00:00Z'), effective_date_source: 'published', frontmatter: { status: 'done' } }, { sourceId: source });
      await engine.softDeletePage('smoke-61/referrer-details/page', { sourceId: source });
      const rows = await engine.readReferrerPageDetails([page!.id, 999_999_999]);
      expect(rows.map(r => ({ id: r.id, title: r.title, body: r.body, date_source: r.date_source, frontmatter: r.frontmatter }))).toEqual([
        { id: page!.id, title: 'Detail title', body: 'x'.repeat(4_000), date_source: 'published', frontmatter: { status: 'done' } },
      ]);
    } finally { await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [source]); }
  },
// end smoke: readReferrerPageDetails
// smoke: readReferrerRecordCandidates
  readReferrerRecordCandidates: async () => {
    // Keeps the newest requested canonical record type per target index, excluding non-record types and honoring the per-target cap.
    const source = 'smoke-61-record-candidates';
    const target = 'smoke-61/record-candidates/target';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [source]);
    try {
      await engine.putPage(target, { type: 'company', title: 'target', compiled_truth: '', timeline: '' }, { sourceId: source });
      for (const [slug, type, date] of [['old-note', 'note', '2026-01-01'], ['new-note', 'note', '2026-03-01'], ['meeting', 'meeting', '2026-04-01']] as const) {
        await engine.putPage(`smoke-61/record-candidates/${slug}`, { type, title: slug, compiled_truth: '', timeline: '', effective_date: new Date(`${date}T00:00:00Z`), effective_date_source: 'date' }, { sourceId: source });
        await engine.addLink(`smoke-61/record-candidates/${slug}`, target, '', 'mentions', 'manual', undefined, undefined, { fromSourceId: source, toSourceId: source });
      }
      const rows = await engine.readReferrerRecordCandidates({ sources: [source], slugs: [target], indexes: [7] }, { referrerSources: [source], storedTypes: ['note', 'meeting'], canonicalTypes: ['note', 'meeting'], recordTypes: ['note'], excludePrivate: false, perTarget: 1 });
      expect(rows.map(r => ({ i: Number(r.i), slug: r.slug, canonical_type: r.canonical_type, d: r.d }))).toEqual([
        { i: 7, slug: 'smoke-61/record-candidates/new-note', canonical_type: 'note', d: '2026-03-01T00:00:00.000000Z' },
      ]);
    } finally { await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [source]); }
  },
// end smoke: readReferrerRecordCandidates
// smoke: readReferrerRecordPages
  readReferrerRecordPages: async () => {
    // Returns title and effective-date source for requested existing records even after soft deletion.
    const source = 'smoke-61-record-pages';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [source]);
    try {
      const dated = await engine.putPage('smoke-61/record-pages/dated', { type: 'note', title: 'Dated', compiled_truth: '', timeline: '', effective_date: new Date('2026-01-02T00:00:00Z'), effective_date_source: 'date' }, { sourceId: source });
      const plain = await engine.putPage('smoke-61/record-pages/plain', { type: 'note', title: 'Plain', compiled_truth: '', timeline: '' }, { sourceId: source });
      await engine.softDeletePage('smoke-61/record-pages/plain', { sourceId: source });
      const rows = await engine.readReferrerRecordPages([plain!.id, 999_999_999, dated!.id]);
      expect(rows.map(r => ({ id: r.id, title: r.title, date_source: r.date_source })).sort((a, b) => a.id - b.id)).toEqual([
        { id: dated!.id, title: 'Dated', date_source: 'date' }, { id: plain!.id, title: 'Plain', date_source: 'updated_at' },
      ]);
    } finally { await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [source]); }
  },
// end smoke: readReferrerRecordPages
// smoke: readReferrerRows
  readReferrerRows: async () => {
    // Orders by date descending then slugs, applies the cursor strictly after its tuple, and filters on canonical type.
    const source = 'smoke-61-referrer-rows';
    const target = 'smoke-61/referrer-rows/target';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [source]);
    try {
      await engine.putPage(target, { type: 'company', title: 'target', compiled_truth: '', timeline: '' }, { sourceId: source });
      for (const [slug, date, type] of [['a-tie', '2026-02-01', 'note'], ['b-tie', '2026-02-01', 'note'], ['old', '2026-01-01', 'note'], ['meeting', '2026-03-01', 'meeting']] as const) {
        await engine.putPage(`smoke-61/referrer-rows/${slug}`, { type, title: slug, compiled_truth: '', timeline: '', effective_date: new Date(`${date}T00:00:00Z`), effective_date_source: 'date' }, { sourceId: source });
        await engine.addLink(`smoke-61/referrer-rows/${slug}`, target, '', 'mentions', 'manual', undefined, undefined, { fromSourceId: source, toSourceId: source });
      }
      const base = { referrerSources: [source], storedTypes: ['note', 'meeting'], canonicalTypes: ['note', 'meeting'], excludePrivate: false, type: 'note' };
      const first = await engine.readReferrerRows({ sources: [source], slugs: [target] }, { ...base, cursor: null, limit: 2 });
      const next = await engine.readReferrerRows({ sources: [source], slugs: [target] }, { ...base, cursor: [first[1]!.d, first[1]!.source_id, first[1]!.slug], limit: 2 });
      expect(first.map(r => r.slug)).toEqual(['smoke-61/referrer-rows/a-tie', 'smoke-61/referrer-rows/b-tie']);
      expect(next.map(r => r.slug)).toEqual(['smoke-61/referrer-rows/old']);
    } finally { await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [source]); }
  },
// end smoke: readReferrerRows
// smoke: readReferrerTargetCounts
  readReferrerTargetCounts: async () => {
    // Returns each populated target index's total and selected record-type subtotal, while an unlinked index has no row.
    const source = 'smoke-61-target-counts';
    const target = 'smoke-61/target-counts/target';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [source]);
    try {
      await engine.putPage(target, { type: 'company', title: 'target', compiled_truth: '', timeline: '' }, { sourceId: source });
      for (const [slug, type] of [['note', 'note'], ['meeting', 'meeting']] as const) {
        await engine.putPage(`smoke-61/target-counts/${slug}`, { type, title: slug, compiled_truth: '', timeline: '' }, { sourceId: source });
        await engine.addLink(`smoke-61/target-counts/${slug}`, target, '', 'mentions', 'manual', undefined, undefined, { fromSourceId: source, toSourceId: source });
      }
      const rows = await engine.readReferrerTargetCounts({ sources: [source, source], slugs: [target, 'smoke-61/target-counts/missing'], indexes: [4, 9] }, { referrerSources: [source], storedTypes: ['note', 'meeting'], canonicalTypes: ['note', 'meeting'], recordTypes: ['meeting'], excludePrivate: false });
      expect(rows.map(r => [Number(r.i), r.canonical_type, Number(r.n)]).sort((a, b) => Number(a[0]) - Number(b[0]))).toEqual([[4, null, 2], [4, 'meeting', 1]]);
    } finally { await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [source]); }
  },
// end smoke: readReferrerTargetCounts
// smoke: readReferrerTypes
  readReferrerTypes: async () => {
    // Exposes each observed stored/canonical type pair among live referrers and leaves out deleted rows.
    const source = 'smoke-61-referrer-types';
    const target = 'smoke-61/referrer-types/target';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [source]);
    try {
      await engine.putPage(target, { type: 'company', title: 'target', compiled_truth: '', timeline: '' }, { sourceId: source });
      for (const [slug, type] of [['note', 'note'], ['meeting', 'meeting'], ['gone', 'note']] as const) {
        await engine.putPage(`smoke-61/referrer-types/${slug}`, { type, title: slug, compiled_truth: '', timeline: '' }, { sourceId: source });
        await engine.addLink(`smoke-61/referrer-types/${slug}`, target, '', 'mentions', 'manual', undefined, undefined, { fromSourceId: source, toSourceId: source });
      }
      await engine.softDeletePage('smoke-61/referrer-types/gone', { sourceId: source });
      const rows = await engine.readReferrerTypes({ sources: [source], slugs: [target] }, { referrerSources: [source], storedTypes: ['note', 'meeting'], canonicalTypes: ['note', 'meeting'], excludePrivate: false });
      expect(rows.map(r => [r.canonical_type, r.type]).sort()).toEqual([['meeting', 'meeting'], ['note', 'note']]);
    } finally { await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [source]); }
  },
// end smoke: readReferrerTypes
// smoke: recountMentionIndexStatus
  recountMentionIndexStatus: async () => {
    // Compare-and-set updates only the matching status row, saves the requested count/fingerprint, and turns complete into pending for nonzero work.
    const source = 'smoke-61-mention-recount';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [source]);
    try {
      await engine.executeRaw(`INSERT INTO mention_index_status(source_id, state, pending, counted_at, policy_fingerprint) VALUES ($1, 'complete', 1, '2026-01-01T00:00:00Z', 'old')`, [source]);
      await engine.recountMentionIndexStatus(source, { pending: 8, fingerprint: 'ignored', expectedFingerprint: 'moved', countedAt: '2026-01-03T04:05:06.123456Z' });
      expect((await engine.readMentionIndexStatus([source]))[0]).toMatchObject({ state: 'complete', pending: 1, policy_fingerprint: 'old' });
      await engine.recountMentionIndexStatus(source, { pending: 8, fingerprint: 'new', expectedFingerprint: 'old', countedAt: '2026-01-03T04:05:06.123456Z' });
      const row = (await engine.readMentionIndexStatus([source]))[0]!;
      expect({ state: row.state, pending: Number(row.pending), policy_fingerprint: row.policy_fingerprint, counted_at: row.counted_at }).toEqual({ state: 'pending', pending: 8, policy_fingerprint: 'new', counted_at: '2026-01-03T04:05:01.123456Z' });
    } finally { await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [source]); }
  },
// end smoke: recountMentionIndexStatus
