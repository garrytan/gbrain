// smoke: pageTypeTotals
  pageTypeTotals: async () => {
    // Counts only a source's live rows, separating typed from explicitly untyped pages.
    const source = 'smoke-page-type-totals';
    await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ($1, $1)`, [source]);
    try {
      await engine.putPage('smoke/page-type-totals/note', { type: 'note', title: 'Note', compiled_truth: 'note' }, { sourceId: source });
      await engine.putPage('smoke/page-type-totals/event', { type: 'event', title: 'Event', compiled_truth: 'event' }, { sourceId: source });
      await engine.putPage('smoke/page-type-totals/untyped', { type: '' as never, title: 'Untyped', compiled_truth: 'untyped' }, { sourceId: source });
      await engine.putPage('smoke/page-type-totals/deleted', { type: 'note', title: 'Deleted', compiled_truth: 'deleted' }, { sourceId: source });
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE source_id = $1 AND slug = 'smoke/page-type-totals/deleted'`, [source]);
      expect(await engine.pageTypeTotals(source)).toEqual({ total: 3, typed: 2, untyped: 1 });
      expect(await engine.pageTypeTotals('smoke-page-type-totals-missing')).toEqual({ total: 0, typed: 0, untyped: 0 });
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [source]);
    }
  },
// end smoke: pageTypeTotals
// smoke: pagePrefixSamples
  pagePrefixSamples: async () => {
    // Returns qualifying live top-level prefixes largest first, with their nonempty types byte-sorted.
    const source = 'smoke-page-prefix-samples';
    await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ($1, $1)`, [source]);
    try {
      await engine.putPage('alpha/z', { type: 'zeta', title: 'Z', compiled_truth: 'z' }, { sourceId: source });
      await engine.putPage('alpha/a', { type: 'alpha', title: 'A', compiled_truth: 'a' }, { sourceId: source });
      await engine.putPage('beta/a', { type: 'alpha', title: 'B', compiled_truth: 'b' }, { sourceId: source });
      await engine.putPage('plain', { type: 'alpha', title: 'Plain', compiled_truth: 'plain' }, { sourceId: source });
      await engine.putPage('alpha/deleted', { type: 'alpha', title: 'Deleted', compiled_truth: 'deleted' }, { sourceId: source });
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE source_id = $1 AND slug = 'alpha/deleted'`, [source]);
      expect(await engine.pagePrefixSamples(source, 2, 10)).toEqual([{ prefix: 'alpha/', cnt: 2, sample_types: ['alpha', 'zeta'] }]);
      expect(await engine.pagePrefixSamples(source, 1, 1)).toEqual([{ prefix: 'alpha/', cnt: 2, sample_types: ['alpha', 'zeta'] }]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [source]);
    }
  },
// end smoke: pagePrefixSamples
// smoke: countPagesByTypeForSource
  countPagesByTypeForSource: async () => {
    // Counts live nonempty types for one source, ordered by count then byte order and respecting the limit.
    const source = 'smoke-count-pages-by-type-source';
    await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ($1, $1)`, [source]);
    try {
      await engine.putPage('smoke/count-type/a-one', { type: 'alpha', title: 'A1', compiled_truth: 'a1' }, { sourceId: source });
      await engine.putPage('smoke/count-type/a-two', { type: 'alpha', title: 'A2', compiled_truth: 'a2' }, { sourceId: source });
      await engine.putPage('smoke/count-type/b-one', { type: 'beta', title: 'B1', compiled_truth: 'b1' }, { sourceId: source });
      await engine.putPage('smoke/count-type/untyped', { type: '' as never, title: 'Untyped', compiled_truth: 'u' }, { sourceId: source });
      await engine.putPage('smoke/count-type/deleted', { type: 'alpha', title: 'Deleted', compiled_truth: 'd' }, { sourceId: source });
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE source_id = $1 AND slug = 'smoke/count-type/deleted'`, [source]);
      expect(await engine.countPagesByTypeForSource(source, 10)).toEqual([{ type: 'alpha', cnt: 2 }, { type: 'beta', cnt: 1 }]);
      expect(await engine.countPagesByTypeForSource(source, 1)).toEqual([{ type: 'alpha', cnt: 2 }]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [source]);
    }
  },
// end smoke: countPagesByTypeForSource
// smoke: countLivePagesByType
  countLivePagesByType: async () => {
    // Groups live rows in the requested source scope and excludes both another source and a deleted page.
    const source = 'smoke-count-live-pages-by-type';
    const other = 'smoke-count-live-pages-by-type-other';
    await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ($1, $1), ($2, $2)`, [source, other]);
    try {
      await engine.putPage('smoke/count-live-type/a-one', { type: 'alpha', title: 'A1', compiled_truth: 'a1' }, { sourceId: source });
      await engine.putPage('smoke/count-live-type/a-two', { type: 'alpha', title: 'A2', compiled_truth: 'a2' }, { sourceId: source });
      await engine.putPage('smoke/count-live-type/untyped', { type: '' as never, title: 'Untyped', compiled_truth: 'u' }, { sourceId: source });
      await engine.putPage('smoke/count-live-type/deleted', { type: 'beta', title: 'Deleted', compiled_truth: 'd' }, { sourceId: source });
      await engine.putPage('smoke/count-live-type/other', { type: 'beta', title: 'Other', compiled_truth: 'o' }, { sourceId: other });
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE source_id = $1 AND slug = 'smoke/count-live-type/deleted'`, [source]);
      const rows = await engine.countLivePagesByType({ sourceId: source });
      expect([...rows].sort((a, b) => String(a.type).localeCompare(String(b.type)))).toEqual([
        { type: '', n: '1' }, { type: 'alpha', n: '2' },
      ]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = ANY($1::text[])`, [[source, other]]);
    }
  },
// end smoke: countLivePagesByType
// smoke: listAliasCandidatePages
  listAliasCandidatePages: async () => {
    // Selects a source's live pages of the requested type in byte slug order, returning their alias input fields.
    const source = 'smoke-list-alias-candidates';
    const other = 'smoke-list-alias-candidates-other';
    await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ($1, $1), ($2, $2)`, [source, other]);
    try {
      await engine.putPage('zeta', { type: 'candidate', title: 'Z', compiled_truth: 'z truth', frontmatter: { marker: 'z' } }, { sourceId: source });
      await engine.putPage('alpha', { type: 'candidate', title: 'A', compiled_truth: 'a truth', frontmatter: { marker: 'a' } }, { sourceId: source });
      await engine.putPage('deleted', { type: 'candidate', title: 'Deleted', compiled_truth: 'deleted' }, { sourceId: source });
      await engine.putPage('other', { type: 'candidate', title: 'Other', compiled_truth: 'other' }, { sourceId: other });
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE source_id = $1 AND slug = 'deleted'`, [source]);
      expect(await engine.listAliasCandidatePages('candidate', source, 1)).toEqual([{ slug: 'alpha', compiled_truth: 'a truth', frontmatter: { marker: 'a' } }]);
      expect((await engine.listAliasCandidatePages('candidate', source, 10)).map((row) => row.slug)).toEqual(['alpha', 'zeta']);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = ANY($1::text[])`, [[source, other]]);
    }
  },
// end smoke: listAliasCandidatePages
// smoke: listLinkCandidatePages
  listLinkCandidatePages: async () => {
    // Lists live candidates in byte order, optionally narrowing the otherwise cross-source result to one source.
    const source = 'smoke-list-link-candidates';
    const other = 'smoke-list-link-candidates-other';
    await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ($1, $1), ($2, $2)`, [source, other]);
    try {
      await engine.putPage('zeta', { type: 'candidate', title: 'Z', compiled_truth: 'z' }, { sourceId: source });
      await engine.putPage('beta', { type: 'candidate', title: 'B', compiled_truth: 'b' }, { sourceId: source });
      await engine.putPage('alpha', { type: 'candidate', title: 'A', compiled_truth: 'a' }, { sourceId: other });
      await engine.putPage('deleted', { type: 'candidate', title: 'Deleted', compiled_truth: 'deleted' }, { sourceId: source });
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE source_id = $1 AND slug = 'deleted'`, [source]);
      expect((await engine.listLinkCandidatePages('candidate', source, 10)).map((row) => row.slug)).toEqual(['beta', 'zeta']);
      expect((await engine.listLinkCandidatePages('candidate', undefined, 2)).map((row) => row.slug)).toEqual(['alpha', 'beta']);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = ANY($1::text[])`, [[source, other]]);
    }
  },
// end smoke: listLinkCandidatePages
// smoke: listTypeOrphanRows
  listTypeOrphanRows: async () => {
    // Returns only untyped or declared-undeclared live pages in source/slug order and applies its row limit.
    const source = 'smoke-list-type-orphans';
    const other = 'smoke-list-type-orphans-other';
    await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ($1, $1), ($2, $2)`, [source, other]);
    try {
      await engine.putPage('alpha/undeclared', { type: 'legacy', title: 'Legacy', compiled_truth: 'legacy' }, { sourceId: source });
      await engine.putPage('alpha/untyped', { type: '' as never, title: 'Untyped', compiled_truth: 'untyped' }, { sourceId: source });
      await engine.putPage('beta/declared', { type: 'known', title: 'Known', compiled_truth: 'known' }, { sourceId: source });
      await engine.putPage('alpha/deleted', { type: 'legacy', title: 'Deleted', compiled_truth: 'deleted' }, { sourceId: source });
      await engine.putPage('alpha/other', { type: 'legacy', title: 'Other', compiled_truth: 'other' }, { sourceId: other });
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE source_id = $1 AND slug = 'alpha/deleted'`, [source]);
      expect(await engine.listTypeOrphanRows({ sourceId: source }, ['legacy'], 10)).toEqual([
        { slug: 'alpha/undeclared', source_id: source, type: 'legacy' },
        { slug: 'alpha/untyped', source_id: source, type: '' },
      ]);
      expect(await engine.listTypeOrphanRows({ sourceId: source }, ['legacy'], 1)).toEqual([
        { slug: 'alpha/undeclared', source_id: source, type: 'legacy' },
      ]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = ANY($1::text[])`, [[source, other]]);
    }
  },
// end smoke: listTypeOrphanRows
// smoke: readSourceIncarnationArchived
  readSourceIncarnationArchived: async () => {
    // Returns the source incarnation with its archive mark, and null for a source that does not exist.
    const source = 'smoke-read-source-incarnation-archived';
    await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ($1, $1)`, [source]);
    try {
      expect(await engine.readSourceIncarnationArchived('smoke-read-source-incarnation-archived-missing')).toBeNull();
      const live = await engine.readSourceIncarnationArchived(source);
      expect(live).toMatchObject({ incarnation: expect.stringMatching(/^[0-9a-f-]{36}$/), archived: false });
      await engine.executeRaw(`UPDATE sources SET archived = true WHERE id = $1`, [source]);
      expect(await engine.readSourceIncarnationArchived(source)).toEqual({ incarnation: live!.incarnation, archived: true });
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [source]);
    }
  },
// end smoke: readSourceIncarnationArchived
