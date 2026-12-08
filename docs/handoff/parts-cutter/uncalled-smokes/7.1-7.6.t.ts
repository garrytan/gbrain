// smoke-format: verbatim
// smoke: countLabelFacts
  countLabelFacts: async () => {
    // Counts the active extractor facts of a page that carries a metadata label line (delta-checked), capped at `cap`.
    const src = 'cli:extract-conversation-facts:smoke-countLabelFacts';
    const args = { segmentSource: src, contextLike: '%segment 1970-01-01%', labelLine: '(^|\\n)\\*\\*(Date|Time)[[:space:]]*:\\*\\*', terminalSource: 'audit:terminal', nonExtractableSource: 'audit:non-extractable' };
    const before = await engine.countLabelFacts(['default'], 100, args);
    await engine.putPage('smoke/countlabelfacts/labelled', { type: 'note', title: 'Labelled', compiled_truth: 'a chat\n**Date:** yesterday\nmore' });
    await engine.putPage('smoke/countlabelfacts/plain', { type: 'note', title: 'Plain', compiled_truth: 'a chat with no label line' });
    const mk = (slug: string, text: string, row: number) => ({ fact: text, entity_slug: null, kind: 'fact' as const, visibility: 'private' as const, source: src, row_num: row, source_markdown_slug: slug, context: 'segment 1970-01-01 x' });
    await engine.insertFacts([mk('smoke/countlabelfacts/labelled', 'smoke label fact one', 1), mk('smoke/countlabelfacts/labelled', 'smoke label fact two', 2), mk('smoke/countlabelfacts/plain', 'smoke unlabelled fact', 1)], { source_id: 'default' });
    const after = await engine.countLabelFacts(['default'], 100, args);
    expect(after.count - before.count).toBe(2);
    expect(after.capped).toBe(false);
    expect(await engine.countLabelFacts(['default'], 1, args)).toEqual({ count: 1, capped: true });
    expect(await engine.countLabelFacts([], 100, args)).toEqual({ count: 0, capped: false });
  },
// end smoke: countLabelFacts
// smoke: countPurgedPageFacts
  countPurgedPageFacts: async () => {
    // Counts active page-extraction facts of a gone page: a purge-ledger row written after the fact makes it evidenced, no ledger row leaves it ambiguous.
    const head = (n: string) => `smoke/countpurgedpagefacts/${n}`;
    const add = (text: string, n: string) => engine.insertFact({ fact: text, entity_slug: null, visibility: 'private', source: 'mcp:put_page', context: `${head(n)} \u2014 a note`, embedding: null }, { source_id: 'default' });
    const before = await engine.countPurgedPageFacts(['default'], 1000);
    await add('smoke purged fact', 'purged');
    await add('smoke gone fact', 'gone');
    await engine.upsertPagePurges({ sourceId: 'default', contentHashes: ['smoke-countPurgedPageFacts-hash'], slug: head('purged'), requestId: null });
    const sameMs = Date.now();
    while (Date.now() <= sameMs + 1) await Bun.sleep(1);
    await add('smoke written after the purge', 'purged');
    const after = await engine.countPurgedPageFacts(['default'], 1000);
    expect(after.evidenced - before.evidenced).toBe(1);
    expect(after.ambiguous - before.ambiguous).toBe(2);
    expect(after.capped).toBe(false);
    const total = (c: { evidenced: number; ambiguous: number }) => c.evidenced + c.ambiguous;
    const capped = await engine.countPurgedPageFacts(['default'], 1);
    expect(total(capped)).toBe(1);
    expect(capped.capped).toBe(true);
    expect(await engine.countPurgedPageFacts([], 10)).toEqual({ evidenced: 0, ambiguous: 0, capped: false });
  },
// end smoke: countPurgedPageFacts
// smoke: deleteTakeHorizon
  deleteTakeHorizon: async () => {
    // Removes one take's horizon and says so: true once, then false (and false for a take that never had one).
    const page = await engine.putPage('smoke/deletetakehorizon/p', { type: 'note', title: 'P', compiled_truth: 'body' });
    await engine.addTakesBatch([
      { page_id: Number(page.id), row_num: 1, claim: 'Smoke delete one will ship by 2027', kind: 'bet', holder: 'alice-example', weight: 0.6, since_date: '2023-02-01' },
      { page_id: Number(page.id), row_num: 2, claim: 'Smoke delete two will ship by 2028', kind: 'bet', holder: 'alice-example', weight: 0.6, since_date: '2023-02-01' },
    ]);
    const one = (await engine.findTakeId(Number(page.id), 1))!;
    const two = (await engine.findTakeId(Number(page.id), 2))!;
    await engine.upsertTakeHorizon({ takeId: one, claimSha256: 'a', horizonDate: '2027-12-31', basis: 'stated' });
    await engine.upsertTakeHorizon({ takeId: two, claimSha256: 'b', horizonDate: '2028-12-31', basis: 'stated' });
    expect(await engine.deleteTakeHorizon(one)).toBe(true);
    expect(await engine.deleteTakeHorizon(one)).toBe(false);
    expect((await engine.listTakeHorizons([one, two])).map((h) => h.take_id)).toEqual([two]);
    expect(await engine.deleteTakeHorizon(two + 30000)).toBe(false);
  },
// end smoke: deleteTakeHorizon
// smoke: deriveAccessReaders
  deriveAccessReaders: async () => {
    // Stores the readers the page's frontmatter names when they differ from the stored ones (true), and reports false when nothing changed or the page has none.
    const slug = 'smoke/deriveaccessreaders/p';
    const page = await engine.putPage(slug, { type: 'note', title: 'P', compiled_truth: 'body', frontmatter: { readable_by: 'group:team-a' } });
    const plain = await engine.putPage('smoke/deriveaccessreaders/plain', { type: 'note', title: 'Plain', compiled_truth: 'body' });
    const readers = async () => (await engine.executeRaw<{ page_readers: unknown }>('SELECT page_readers FROM pages WHERE id = $1', [Number(page.id)]))[0].page_readers;
    // A trigger derives page_readers on every write; switch it off to make the stored readers drift, and back on in `finally`.
    const drift = async (id: number) => {
      await engine.executeRaw('ALTER TABLE pages DISABLE TRIGGER pages_access_derive_readers');
      try {
        await engine.executeRaw('UPDATE pages SET page_readers = NULL WHERE id = $1', [id]);
      } finally {
        await engine.executeRaw('ALTER TABLE pages ENABLE TRIGGER pages_access_derive_readers');
      }
    };
    await drift(Number(page.id));
    expect(await readers()).toBeNull();
    expect(await engine.deriveAccessReaders(Number(page.id))).toBe(true);
    const stored = await readers();
    expect(stored).not.toBeNull();
    expect(JSON.stringify(stored)).toContain('team-a');
    expect(await engine.deriveAccessReaders(Number(page.id))).toBe(false);
    expect(await engine.deriveAccessReaders(Number(plain.id))).toBe(false);
    expect(await engine.deriveAccessReaders(Number(page.id) + 30000)).toBe(false);
  },
// end smoke: deriveAccessReaders
// smoke: detachFenceRowFacts
  detachFenceRowFacts: async () => {
    // Makes the fact at a fence row of a page database-only (row number and fence page cleared) and returns its id; another row, another slug or another source changes nothing.
    const slug = 'smoke/detachfencerowfacts/p';
    const mk = (n: number) => ({ fact: `smoke detach fence row ${n}`, entity_slug: 'smoke/detachfencerowfacts/e', kind: 'fact' as const, visibility: 'private' as const, source: 'cli:smoke-detachfencerowfacts', row_num: n, source_markdown_slug: slug, embedding: null });
    const { ids } = await engine.insertFacts([mk(1), mk(2)], { source_id: 'default' });
    const state = async (id: number) => (await engine.executeRaw<{ row_num: number | null; source_markdown_slug: string | null }>('SELECT row_num, source_markdown_slug FROM facts WHERE id = $1', [id]))[0];
    expect(await engine.detachFenceRowFacts('default', slug, 9)).toEqual([]);
    expect(await engine.detachFenceRowFacts('default', slug + '-other', 1)).toEqual([]);
    expect(await engine.detachFenceRowFacts('no-such-source', slug, 1)).toEqual([]);
    expect(await state(ids[0])).toEqual({ row_num: 1, source_markdown_slug: slug });
    expect(await engine.detachFenceRowFacts('default', slug, 1)).toEqual([ids[0]]);
    expect(await state(ids[0])).toEqual({ row_num: null, source_markdown_slug: null });
    expect(await state(ids[1])).toEqual({ row_num: 2, source_markdown_slug: slug });
    expect(await engine.detachFenceRowFacts('default', slug, 1)).toEqual([]);
  },
// end smoke: detachFenceRowFacts
// smoke: expireApprovedFacts
  expireApprovedFacts: async () => {
    // Expires the named unexpired facts of the source, clears their fence row number, and returns the ids it expired; an already expired fact, an unnamed fact and another source stay as they were.
    const slug = 'smoke/expireapprovedfacts/p';
    const mk = (n: number) => ({ fact: `smoke approved fact ${n}`, entity_slug: null, kind: 'fact' as const, visibility: 'private' as const, source: 'cli:smoke-expireapprovedfacts', row_num: n, source_markdown_slug: slug, embedding: null });
    const { ids } = await engine.insertFacts([mk(1), mk(2), mk(3)], { source_id: 'default' });
    await engine.expireFact(ids[1]);
    const state = async (id: number) => (await engine.executeRaw<{ live: boolean; row_num: number | null }>('SELECT expired_at IS NULL AS live, row_num FROM facts WHERE id = $1', [id]))[0];
    expect(await engine.expireApprovedFacts('no-such-source', ids)).toEqual([]);
    expect(await state(ids[0])).toEqual({ live: true, row_num: 1 });
    expect((await engine.expireApprovedFacts('default', [ids[0], ids[1]])).sort()).toEqual([ids[0]]);
    expect(await state(ids[0])).toEqual({ live: false, row_num: null });
    expect(await state(ids[2])).toEqual({ live: true, row_num: 3 });
    expect(await engine.expireApprovedFacts('default', [ids[0], ids[1]])).toEqual([]);
  },
// end smoke: expireApprovedFacts
// smoke: expireFactWithNote
  expireFactWithNote: async () => {
    // Expires a fact of the source when it is not expired and appends the note to its context (joined with ' | ' after any existing context); true when it did, false for an already expired fact or another source.
    const src = 'cli:smoke-expirefactwithnote';
    const add = async (context: string | null) => (await engine.insertFact({ fact: `smoke note fact ${context}`, entity_slug: null, source: src, context, embedding: null }, { source_id: 'default' })).id;
    const withCtx = await add('first context');
    const bare = await add(null);
    const state = async (id: number) => (await engine.executeRaw<{ live: boolean; context: string | null }>('SELECT expired_at IS NULL AS live, context FROM facts WHERE id = $1', [id]))[0];
    expect(await engine.expireFactWithNote('no-such-source', withCtx, 'retired')).toBe(false);
    expect(await engine.expireFactWithNote('default', withCtx, 'retired by smoke')).toBe(true);
    expect(await state(withCtx)).toEqual({ live: false, context: 'first context | retired by smoke' });
    expect(await engine.expireFactWithNote('default', withCtx, 'again')).toBe(false);
    expect((await state(withCtx)).context).toBe('first context | retired by smoke');
    expect(await engine.expireFactWithNote('default', bare, 'only note')).toBe(true);
    expect(await state(bare)).toEqual({ live: false, context: 'only note' });
  },
// end smoke: expireFactWithNote
// smoke: expirePageFactsBySource
  expirePageFactsBySource: async () => {
    // Expires the page's unexpired facts whose source is one of the listed sources and answers how many; other sources, other pages, other source ids and already expired facts stay.
    const slug = 'smoke/expirepagefactsbysource/p';
    const mk = (n: number, source: string, page = slug) => ({ fact: `smoke by source ${n}`, entity_slug: null, kind: 'fact' as const, visibility: 'private' as const, source, row_num: n, source_markdown_slug: page, embedding: null });
    const a = 'audit:smoke-expirepagefactsbysource-a';
    const b = 'audit:smoke-expirepagefactsbysource-b';
    const { ids } = await engine.insertFacts([mk(1, a), mk(2, b), mk(3, 'cli:smoke-expirepagefactsbysource'), mk(4, a, slug + '-other'), mk(5, a)], { source_id: 'default' });
    await engine.expireFact(ids[4]);
    const live = async () => (await engine.listUnexpiredFactIds(ids));
    expect(await live()).toEqual(ids.filter((id) => id !== ids[4]));
    expect(await engine.expirePageFactsBySource('no-such-source', slug, [a, b])).toBe(0);
    expect(await engine.expirePageFactsBySource('default', slug, [])).toBe(0);
    expect(await engine.expirePageFactsBySource('default', slug, [a, b])).toBe(2);
    expect(await live()).toEqual([ids[2], ids[3]]);
    expect(await engine.expirePageFactsBySource('default', slug, [a, b])).toBe(0);
  },
// end smoke: expirePageFactsBySource
// smoke: factsOrAliasesMayMatch
  factsOrAliasesMayMatch: async () => {
    // True when a fact of the source is keyed under a slug segment equal to a token (or starting with it and a hyphen), or a page alias equals a listed alias; nothing listed is false.
    const slug = 'smoke/factsoraliasesmaymatch/zq-widget-example';
    await engine.putPage(slug, { type: 'note', title: 'Zq Widget', compiled_truth: 'body' });
    await engine.insertFact({ fact: 'smoke raised a seed round', entity_slug: slug, visibility: 'world', source: 'test', embedding: null }, { source_id: 'default' });
    await engine.setPageAliases(slug, 'default', ['smoke zq alias co']);
    const may = (sourceId: string, tokens: string[], aliases: string[]) => engine.factsOrAliasesMayMatch(sourceId, tokens, aliases);
    expect(await may('default', ['zq-widget-example'], [])).toBe(true);
    expect(await may('default', ['zq-widget'], [])).toBe(true);
    expect(await may('default', ['zq'], [])).toBe(true);
    expect(await may('default', ['widget'], [])).toBe(false);
    expect(await may('default', ['zq-wid'], [])).toBe(false);
    expect(await may('default', ['zz-no-such-token'], [])).toBe(false);
    expect(await may('default', ['zz-no-such-token'], ['smoke zq alias co'])).toBe(true);
    expect(await may('default', [], ['smoke zq alias co'])).toBe(true);
    expect(await may('no-such-source', ['zq-widget'], ['smoke zq alias co'])).toBe(false);
    expect(await may('default', [], [])).toBe(false);
  },
// end smoke: factsOrAliasesMayMatch
// smoke: hasActiveAuditMarker
  hasActiveAuditMarker: async () => {
    // Whether the page holds an active fact whose source is one of the listed audit sources; an expired marker, another source name, another page and another source id answer false.
    const slug = 'smoke/hasactiveauditmarker/p';
    const audit = 'audit:smoke-hasactiveauditmarker';
    expect(await engine.hasActiveAuditMarker('default', slug, [audit])).toBe(false);
    const { ids } = await engine.insertFacts([{ fact: 'smoke audit marker', entity_slug: null, kind: 'fact', visibility: 'private', source: audit, row_num: 1, source_markdown_slug: slug, embedding: null }], { source_id: 'default' });
    expect(await engine.hasActiveAuditMarker('default', slug, [audit])).toBe(true);
    expect(await engine.hasActiveAuditMarker('default', slug, ['audit:smoke-unrelated', audit])).toBe(true);
    expect(await engine.hasActiveAuditMarker('default', slug, ['audit:smoke-unrelated'])).toBe(false);
    expect(await engine.hasActiveAuditMarker('default', slug, [])).toBe(false);
    expect(await engine.hasActiveAuditMarker('default', slug + '-other', [audit])).toBe(false);
    expect(await engine.hasActiveAuditMarker('no-such-source', slug, [audit])).toBe(false);
    await engine.expireFact(ids[0]);
    expect(await engine.hasActiveAuditMarker('default', slug, [audit])).toBe(false);
  },
// end smoke: hasActiveAuditMarker
// smoke: hasActiveFactText
  hasActiveFactText: async () => {
    // Whether the page holds an unexpired fact with exactly this text and visibility; an expired fact, other text, other visibility, another page and another source id answer false.
    const slug = 'smoke/hasactivefacttext/p';
    const mk = (n: number, text: string, visibility: 'private' | 'world') => ({ fact: text, entity_slug: null, kind: 'fact' as const, visibility, source: 'cli:smoke-hasactivefacttext', row_num: n, source_markdown_slug: slug, embedding: null });
    const { ids } = await engine.insertFacts([mk(1, 'smoke active text', 'private'), mk(2, 'smoke expired text', 'private')], { source_id: 'default' });
    await engine.expireFact(ids[1]);
    expect(await engine.hasActiveFactText('default', slug, 'smoke active text', 'private')).toBe(true);
    expect(await engine.hasActiveFactText('default', slug, 'smoke active text', 'world')).toBe(false);
    expect(await engine.hasActiveFactText('default', slug, 'smoke active', 'private')).toBe(false);
    expect(await engine.hasActiveFactText('default', slug, 'smoke expired text', 'private')).toBe(false);
    expect(await engine.hasActiveFactText('default', slug + '-other', 'smoke active text', 'private')).toBe(false);
    expect(await engine.hasActiveFactText('no-such-source', slug, 'smoke active text', 'private')).toBe(false);
  },
// end smoke: hasActiveFactText
// smoke: hasDatabaseOnlyClaim
  hasDatabaseOnlyClaim: async () => {
    // Whether an entity already holds a database-only (no fence row) fact with this exact claim text; a fenced copy, another entity, other text and another source do not count.
    const entity = 'smoke/hasdatabaseonlyclaim/e';
    await engine.insertFact({ fact: 'smoke database-only claim', entity_slug: entity, source: 'cli:smoke-hasdatabaseonlyclaim', embedding: null }, { source_id: 'default' });
    await engine.insertFacts([{ fact: 'smoke fenced claim', entity_slug: entity, kind: 'fact', visibility: 'private', source: 'cli:smoke-hasdatabaseonlyclaim', row_num: 1, source_markdown_slug: entity, embedding: null }], { source_id: 'default' });
    expect(await engine.hasDatabaseOnlyClaim('default', entity, 'smoke database-only claim')).toBe(true);
    expect(await engine.hasDatabaseOnlyClaim('default', entity, 'smoke fenced claim')).toBe(false);
    expect(await engine.hasDatabaseOnlyClaim('default', entity, 'smoke database-only')).toBe(false);
    expect(await engine.hasDatabaseOnlyClaim('default', entity + '-other', 'smoke database-only claim')).toBe(false);
    expect(await engine.hasDatabaseOnlyClaim('no-such-source', entity, 'smoke database-only claim')).toBe(false);
  },
// end smoke: hasDatabaseOnlyClaim
// smoke: hasTakeClaim
  hasTakeClaim: async () => {
    // Whether a page holds a take with exactly this claim; other text, another page and an unknown page answer false.
    const a = await engine.putPage('smoke/hastakeclaim/a', { type: 'note', title: 'A', compiled_truth: 'body' });
    const b = await engine.putPage('smoke/hastakeclaim/b', { type: 'note', title: 'B', compiled_truth: 'body' });
    expect(await engine.hasTakeClaim(Number(a.id), 'Smoke claim one')).toBe(false);
    await engine.addTakesBatch([{ page_id: Number(a.id), row_num: 1, claim: 'Smoke claim one', kind: 'take', holder: 'world', weight: 0.5 }]);
    expect(await engine.hasTakeClaim(Number(a.id), 'Smoke claim one')).toBe(true);
    expect(await engine.hasTakeClaim(Number(a.id), 'Smoke claim')).toBe(false);
    expect(await engine.hasTakeClaim(Number(b.id), 'Smoke claim one')).toBe(false);
    expect(await engine.hasTakeClaim(Number(a.id) + 30000, 'Smoke claim one')).toBe(false);
  },
// end smoke: hasTakeClaim
// smoke: insertImpactLogRow
  insertImpactLogRow: async () => {
    // Writes one remediation impact-log row (metrics, source, start time, idempotency key, applier and details as a real jsonb object); a row of nulls stores nulls and an empty details object.
    const id = 'smoke-insertimpactlogrow';
    try {
      await engine.insertImpactLogRow({ remediation_id: id + '-full', metric_name: 'stale_count', metric_before: 4, metric_after: 1, job_id: null, source_id: 'default', brain_id: 'smoke-brain', started_at: '2026-01-01T00:00:00.000Z', idempotency_key: id + '-key', applied_by: 'smoke', details: { via: 'direct', nested: { n: 2 } } });
      await engine.insertImpactLogRow({ remediation_id: id + '-bare', metric_name: 'takes_count', metric_before: null, metric_after: null, job_id: null, source_id: null, brain_id: null, started_at: '2026-01-02T00:00:00.000Z', idempotency_key: null, applied_by: null, details: {} });
      const rows = await engine.executeRaw<{ remediation_id: string; metric_name: string; metric_before: string | null; metric_after: string | null; job_id: string | null; source_id: string | null; brain_id: string | null; started_at: string; idempotency_key: string | null; applied_by: string | null; kind: string; details: Record<string, unknown>; applied_at: string | null }>(
        `SELECT remediation_id, metric_name, metric_before::text, metric_after::text, job_id::text, source_id, brain_id, started_at::text, idempotency_key, applied_by, jsonb_typeof(details) AS kind, details, applied_at::text FROM migration_impact_log WHERE remediation_id LIKE $1 ORDER BY remediation_id`, [id + '-%']);
      expect(rows.map((r) => r.remediation_id)).toEqual([id + '-bare', id + '-full']);
      const [bare, full] = rows;
      expect([full.metric_name, full.metric_before, full.metric_after, full.job_id, full.source_id, full.brain_id, full.idempotency_key, full.applied_by, full.kind]).toEqual(['stale_count', '4', '1', null, 'default', 'smoke-brain', id + '-key', 'smoke', 'object']);
      expect(full.details).toEqual({ via: 'direct', nested: { n: 2 } });
      expect(new Date(full.started_at).toISOString()).toBe('2026-01-01T00:00:00.000Z');
      expect(full.applied_at).not.toBeNull();
      expect([bare.metric_name, bare.metric_before, bare.metric_after, bare.job_id, bare.source_id, bare.brain_id, bare.idempotency_key, bare.applied_by, bare.kind]).toEqual(['takes_count', null, null, null, null, null, null, null, 'object']);
      expect(bare.details).toEqual({});
    } finally {
      await engine.executeRaw(`DELETE FROM migration_impact_log WHERE remediation_id LIKE $1`, [id + '-%']);
    }
  },
// end smoke: insertImpactLogRow
// smoke: installFactEmbeddings
  installFactEmbeddings: async () => {
    // Writes each row's vector onto its fact while the fact still has the version its batch read and is still stale, under the configuration the run started with; a drifted configuration, an outdated version and a repeat install nothing, and the census drops by the installed row.
    const model = (await engine.getConfig('embedding_model'))!;
    const dimsText = (await engine.getConfig('embedding_dimensions'))!;
    const dims = Number(dimsText);
    const column = (await engine.readFactsEmbeddingColumn())!;
    const columnType = column.type as 'vector' | 'halfvec';
    const scan = { sourceId: 'default', model, dims };
    const mk = async (text: string) => Number((await engine.insertFact({ fact: text, entity_slug: null, source: 'cli:smoke-installfactembeddings', embedding: null }, { source_id: 'default' })).id);
    const a = await mk('smoke install one');
    const b = await mk('smoke install two');
    const before = await engine.readStaleFactEmbeddingCensus(scan);
    const [row] = await engine.listStaleFactEmbeddingBatch({ ...scan, afterId: String(a - 1), lastId: String(b), limit: 1 });
    expect(Number(row.id)).toBe(a);
    const embedding = `[${Array.from({ length: dims }, () => 0.25).join(',')}]`;
    const install = (expectCfg: { model: string; dims: string }, version: string) =>
      engine.transaction((tx) => tx.installFactEmbeddings({ ...scan, columnType, expect: expectCfg, rows: [{ id: row.id, version, embedding }] }));
    const current = { model, dims: dimsText };
    expect(await install({ model: 'smoke-installfactembeddings-other-model', dims: dimsText }, row.version)).toEqual({ status: 'config_changed' });
    expect(await install(current, `${row.version}0`)).toEqual({ status: 'installed', installed: 0 });
    expect((await engine.readStaleFactEmbeddingCensus(scan)).count).toBe(before.count);
    expect(await install(current, row.version)).toEqual({ status: 'installed', installed: 1 });
    expect(await install(current, row.version)).toEqual({ status: 'installed', installed: 0 });
    const after = await engine.readStaleFactEmbeddingCensus(scan);
    expect(before.count - after.count).toBe(1);
    const rest = await engine.listStaleFactEmbeddingBatch({ ...scan, afterId: String(a - 1), lastId: String(b), limit: 10 });
    expect(rest.map((r) => Number(r.id))).toEqual([b]);
    const [stamped] = await engine.executeRaw<{ embedding_model: string | null; has_vector: boolean }>(`SELECT embedding_model, embedding IS NOT NULL AS has_vector FROM facts WHERE id = $1`, [a]);
    expect(stamped).toEqual({ embedding_model: model, has_vector: true });
  },
// end smoke: installFactEmbeddings
// smoke: linkStruckDuplicateFacts
  linkStruckDuplicateFacts: async () => {
    // Links the struck (already expired, unsuperseded) copies to the kept fact and returns the ids it changed; an active copy, an already linked copy and another source are left alone.
    const src = 'cli:smoke-linkstruckduplicatefacts';
    const add = async (text: string) => (await engine.insertFact({ fact: text, entity_slug: null, source: src, embedding: null }, { source_id: 'default' })).id;
    const kept = await add('smoke struck kept');
    const struck = await add('smoke struck copy');
    const active = await add('smoke struck still active');
    const linked = await add('smoke struck already linked');
    await engine.expireFact(struck);
    await engine.expireFact(linked);
    await engine.executeRaw('UPDATE facts SET superseded_by = $1 WHERE id = $2', [active, linked]);
    const pointer = async (id: number) => (await engine.executeRaw<{ superseded_by: number | null }>('SELECT superseded_by FROM facts WHERE id = $1', [id]))[0].superseded_by;
    expect(await engine.linkStruckDuplicateFacts('no-such-source', [struck], kept)).toEqual([]);
    expect(await engine.linkStruckDuplicateFacts('default', [struck, active, linked], kept)).toEqual([struck]);
    expect([await pointer(struck), await pointer(active), await pointer(linked)]).toEqual([kept, null, active]);
    expect(await engine.linkStruckDuplicateFacts('default', [struck], kept)).toEqual([]);
  },
// end smoke: linkStruckDuplicateFacts
// smoke: listAcceptedTakeRemovals
  listAcceptedTakeRemovals: async () => {
    // An accepted forget proposal on a take joined to the committed takes_remove request that applied it, by proposal id; proposalId narrows, other sources and pending proposals are left out.
    const slug = 'smoke/listacceptedtakeremovals/p';
    const page = await engine.putPage(slug, { type: 'note', title: 'P', compiled_truth: 'body' });
    const pageId = Number(page.id);
    await engine.addTakesBatch([{ page_id: pageId, row_num: 2, claim: 'Smoke removed take', kind: 'take', holder: 'world', weight: 0.5 }]);
    const takeId = (await engine.findTakeId(pageId, 2))!;
    const proposal = async (status: string, change: string) => {
      const [row] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO trust_proposals (action, source_id, target_table, target_id, before_state, proposer, status)
         VALUES ('forget', 'default', 'takes', $1, $2::jsonb, 'smoke', $3) RETURNING id::int AS id`, [takeId, JSON.stringify({ change, writer_tier: 'agent' }), status]);
      return row.id;
    };
    const request = (proposalId: number, rowNum: string) => engine.executeRaw(
      `INSERT INTO persistence_requests (principal_kind, principal_id, request_id, operation, source_id, source_incarnation, page_id, slug, digest, authority, intent, intent_bytes, terminal_reservation, state)
       VALUES ('local_cli', 'smoke', gen_random_uuid(), 'takes_remove', 'default', gen_random_uuid(), $1, $2, 'smoke-digest', '{}'::jsonb, $3::jsonb, 2, 0, 'committed')`,
      [pageId, slug, JSON.stringify({ trust_accept: String(proposalId), row_num: rowNum })]);
    const accepted = await proposal('accepted', 'deactivated');
    const pending = await proposal('pending', 'deactivated');
    const kept = await proposal('accepted', 'kept');
    await request(accepted, '2');
    await request(pending, '2');
    await request(kept, '2');
    const mine = (await engine.listAcceptedTakeRemovals(['default'], null)).filter((r) => r.slug === slug);
    expect(mine.map((r) => [r.proposal_id, r.source_id, r.page_id, r.row_num, r.change, r.writer_tier])).toEqual([[accepted, 'default', pageId, 2, 'deactivated', 'agent']]);
    expect(mine[0].receipt_id).toMatch(/^[0-9a-f-]{36}$/);
    expect((await engine.listAcceptedTakeRemovals(['default'], accepted)).map((r) => r.proposal_id)).toEqual([accepted]);
    expect(await engine.listAcceptedTakeRemovals(['default'], pending)).toEqual([]);
    expect(await engine.listAcceptedTakeRemovals(['no-such-source'], null)).toEqual([]);
  },
// end smoke: listAcceptedTakeRemovals
// smoke: listAccessReaderDrift
  listAccessReaderDrift: async () => {
    // Pages of the sources after an id whose stored readers differ from the readers their frontmatter names, by id; a derived page and a page with no readers are not drift.
    const drifted = await engine.putPage('smoke/listaccessreaderdrift/drifted', { type: 'note', title: 'D', compiled_truth: 'body', frontmatter: { readable_by: 'group:team-a' } });
    const fine = await engine.putPage('smoke/listaccessreaderdrift/fine', { type: 'note', title: 'F', compiled_truth: 'body', frontmatter: { readable_by: 'group:team-b' } });
    const plain = await engine.putPage('smoke/listaccessreaderdrift/plain', { type: 'note', title: 'P', compiled_truth: 'body' });
    // A trigger derives page_readers on every write; switch it off to make the stored readers drift, and back on in `finally`.
    await engine.executeRaw('ALTER TABLE pages DISABLE TRIGGER pages_access_derive_readers');
    try {
      await engine.executeRaw('UPDATE pages SET page_readers = NULL WHERE id = $1', [Number(drifted.id)]);
    } finally {
      await engine.executeRaw('ALTER TABLE pages ENABLE TRIGGER pages_access_derive_readers');
    }
    const mine = async (afterId: number, sources: string[] = ['default']) => (await engine.listAccessReaderDrift(sources, afterId)).filter((p) => p.slug.startsWith('smoke/listaccessreaderdrift/'));
    expect(await mine(0)).toEqual([{ id: Number(drifted.id), source_id: 'default', slug: 'smoke/listaccessreaderdrift/drifted' }]);
    expect(await mine(Number(drifted.id))).toEqual([]);
    expect(await mine(0, ['no-such-source'])).toEqual([]);
    expect(await engine.deriveAccessReaders(Number(drifted.id))).toBe(true);
    expect(await mine(0)).toEqual([]);
    void fine; void plain;
  },
// end smoke: listAccessReaderDrift
// smoke: listActivePositionedFactIds
  listActivePositionedFactIds: async () => {
    // Of the named facts, the ids that are active and hold a fence row number; an expired fact, a database-only fact and an unknown id are left out.
    const slug = 'smoke/listactivepositionedfactids/p';
    const mk = (n: number) => ({ fact: `smoke positioned ${n}`, entity_slug: null, kind: 'fact' as const, visibility: 'private' as const, source: 'cli:smoke-listactivepositionedfactids', row_num: n, source_markdown_slug: slug, embedding: null });
    const { ids } = await engine.insertFacts([mk(1), mk(2)], { source_id: 'default' });
    const dbOnly = (await engine.insertFact({ fact: 'smoke positioned database-only', entity_slug: null, source: 'cli:smoke-listactivepositionedfactids', embedding: null }, { source_id: 'default' })).id;
    const ask = async (list: number[]) => (await engine.listActivePositionedFactIds(list)).sort((a, b) => a - b);
    expect(await ask([ids[0], ids[1], dbOnly, ids[1] + 30000])).toEqual([ids[0], ids[1]]);
    await engine.expireFact(ids[1]);
    expect(await ask([ids[0], ids[1], dbOnly])).toEqual([ids[0]]);
    expect(await ask([])).toEqual([]);
  },
// end smoke: listActivePositionedFactIds
// smoke: listCommittedRestorePages
  listCommittedRestorePages: async () => {
    // The distinct (source, slug) pairs of committed submit_job requests that carry the preview hash or one of the named request ids, among the given slugs; queued requests, other hashes and other slugs are left out.
    const slugs = ['smoke/listcommittedrestorepages/a', 'smoke/listcommittedrestorepages/b', 'smoke/listcommittedrestorepages/c'];
    const hash = 'smoke-listcommittedrestorepages-hash';
    const req = async (slug: string, state: string, intent: Record<string, unknown>, op = 'submit_job') => (await engine.executeRaw<{ request_id: string }>(
      `INSERT INTO persistence_requests (principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent, intent_bytes, terminal_reservation, state)
       VALUES ('local_cli', 'smoke', gen_random_uuid(), $1, 'default', gen_random_uuid(), $2, 'smoke-digest', '{}'::jsonb, $3::jsonb, 2, 0, $4) RETURNING request_id::text AS request_id`,
      [op, slug, JSON.stringify(intent), state]))[0].request_id;
    const none = '00000000-0000-4000-8000-000000000000';
    expect(await engine.listCommittedRestorePages(['default'], slugs, hash, [none])).toEqual([]);
    await req(slugs[0], 'committed', { preview_hash: hash });
    await req(slugs[0], 'committed', { preview_hash: hash });
    await req(slugs[1], 'queued', { preview_hash: hash });
    await req(slugs[2], 'committed', { preview_hash: 'smoke-other-hash' });
    const byId = await req(slugs[1], 'committed', { preview_hash: 'smoke-another-hash' });
    await req(slugs[2], 'committed', { preview_hash: hash }, 'put_page');
    expect(await engine.listCommittedRestorePages(['default'], slugs, hash, [none])).toEqual([{ source_id: 'default', slug: slugs[0] }]);
    const both = await engine.listCommittedRestorePages(['default'], slugs, hash, [byId]);
    expect(both.map((r) => r.slug).sort()).toEqual([slugs[0], slugs[1]]);
    expect(await engine.listCommittedRestorePages(['default'], [slugs[2]], hash, [none])).toEqual([]);
    expect(await engine.listCommittedRestorePages(['no-such-source'], slugs, hash, [byId])).toEqual([]);
  },
// end smoke: listCommittedRestorePages
// smoke: listConnectorFencePages
  listConnectorFencePages: async () => {
    // The live pages of the sources whose source config kind is one of the listed kinds: pages whose timeline holds a facts or takes fence marker, or with segmented set the segmented pages; other kinds, plain pages and soft-deleted pages are left out. Runs on its own temporary source.
    const id = 'smoke-listconnectorfencepages';
    const kind = 'smoke-connector-kind';
    const del = async () => {
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [id]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [id]);
    };
    await del();
    try {
      await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ($1, $1, $2::jsonb)`, [id, JSON.stringify({ kind })]);
      const put = async (slug: string, truth: string, timeline: string) => engine.putPage(slug, { type: 'note', title: slug, compiled_truth: truth, timeline }, { sourceId: id });
      const facts = await put('fenced-facts', 'Body.', '- 2026-01-02: Entry.\n<!--- gbrain:facts:begin -->\n<!--- gbrain:facts:end -->');
      const takes = await put('fenced-takes', 'Body.', '<!--- gbrain:takes:begin -->\n<!--- gbrain:takes:end -->');
      await put('plain', 'Body.', '- 2026-01-02: Entry.');
      await put('gone', 'Body.', '<!--- gbrain:facts:begin -->');
      await engine.softDeletePage('gone', { sourceId: id });
      const seg = await put('segmented', 'Body.', '');
      await engine.executeRaw(`UPDATE pages SET body_storage = 'segmented', compiled_truth = NULL, timeline = NULL, body_bytes = 0 WHERE id = $1`, [Number(seg.id)]);
      const fenced = await engine.listConnectorFencePages([id], [kind], false);
      expect(fenced.map((r) => [r.id, r.slug, r.source_id])).toEqual([[Number(facts.id), 'fenced-facts', id], [Number(takes.id), 'fenced-takes', id]]);
      expect(fenced[0].timeline).toContain('gbrain:facts:begin');
      expect((await engine.listConnectorFencePages([id], [kind], true)).map((r) => [r.id, r.slug, r.compiled_truth, r.timeline])).toEqual([[Number(seg.id), 'segmented', null, null]]);
      expect(await engine.listConnectorFencePages([id], ['smoke-other-kind'], false)).toEqual([]);
      expect(await engine.listConnectorFencePages([id], [], true)).toEqual([]);
      expect(await engine.listConnectorFencePages(['default'], [kind], false)).toEqual([]);
    } finally {
      await del();
    }
    expect(await engine.listConnectorFencePages([id], ['smoke-connector-kind'], false)).toEqual([]);
  },
// end smoke: listConnectorFencePages
// smoke: listContactRowPages
  listContactRowPages: async () => {
    // The live inline pages of the sources with two or more frontmatter contact rows, by id, after an id, narrowed by slug and capped by limit; one contact row or none is left out.
    const p = 'smoke/listcontactrowpages/';
    const many = await engine.putPage(p + 'many', { type: 'person', title: 'Many', compiled_truth: 'body', frontmatter: { contacts: [{ email: 'a@example.com' }, { email: 'b@example.com' }] } });
    const one = await engine.putPage(p + 'one', { type: 'person', title: 'One', compiled_truth: 'body', frontmatter: { contacts: [{ email: 'a@example.com' }] } });
    const more = await engine.putPage(p + 'more', { type: 'person', title: 'More', compiled_truth: 'body', frontmatter: { contacts: [{ email: 'a@example.com' }, { email: 'b@example.com' }, { email: 'c@example.com' }] } });
    await engine.putPage(p + 'none', { type: 'person', title: 'None', compiled_truth: 'body' });
    const slugs = [p + 'many', p + 'one', p + 'more', p + 'none'];
    const list = async (q: { afterId: number; limit: number; slugs: string[] }, sources = ['default']) => (await engine.listContactRowPages(sources, q)).map((r) => r.slug);
    expect(await list({ afterId: 0, limit: 10, slugs })).toEqual([p + 'many', p + 'more']);
    expect(await list({ afterId: Number(many.id), limit: 10, slugs })).toEqual([p + 'more']);
    expect(await list({ afterId: 0, limit: 1, slugs })).toEqual([p + 'many']);
    expect(await list({ afterId: 0, limit: 10, slugs: [p + 'one'] })).toEqual([]);
    expect(await list({ afterId: 0, limit: 10, slugs: [p + 'more'] })).toEqual([p + 'more']);
    expect(await list({ afterId: 0, limit: 10, slugs }, ['no-such-source'])).toEqual([]);
    expect((await engine.listContactRowPages(['default'], { afterId: 0, limit: 1, slugs: [p + 'many'] }))[0]).toEqual({ id: Number(many.id), source_id: 'default', slug: p + 'many' });
    void one; void more;
  },
// end smoke: listContactRowPages
// smoke: listDateBulletPages
  listDateBulletPages: async () => {
    // The live inline pages after an id whose body holds a dated bullet ('- **YYYY-MM-DD**'), narrowed by slug when slugs are given and capped by the limit, by id; a page with no dated bullet, a soft-deleted page and another source id are left out.
    const p = 'smoke/listdatebulletpages/';
    const bullet = '- **2026-01-02** Something happened.';
    const a = await engine.putPage(p + 'timeline', { type: 'note', title: 'T', compiled_truth: 'Body.', timeline: bullet });
    const b = await engine.putPage(p + 'truth', { type: 'note', title: 'B', compiled_truth: `Body.\n${bullet}` });
    await engine.putPage(p + 'plain', { type: 'note', title: 'P', compiled_truth: '- **not a date** nothing.', timeline: '- 2026-01-02: Entry.' });
    await engine.putPage(p + 'gone', { type: 'note', title: 'G', compiled_truth: bullet });
    await engine.softDeletePage(p + 'gone');
    const all = [p + 'timeline', p + 'truth', p + 'plain', p + 'gone'];
    const mine = async (after: number, slugs: string[], limit: number, sources = ['default']) => (await engine.listDateBulletPages(sources, after, slugs, limit)).filter((r) => r.slug.startsWith(p));
    const rows = await mine(0, all, 50);
    expect(rows.map((r) => [r.id, r.slug])).toEqual([[Number(a.id), p + 'timeline'], [Number(b.id), p + 'truth']]);
    expect(rows[0].timeline).toBe(bullet);
    expect((await mine(Number(a.id), all, 50)).map((r) => r.slug)).toEqual([p + 'truth']);
    expect((await mine(0, all, 1)).map((r) => r.slug)).toEqual([p + 'timeline']);
    expect((await mine(0, [p + 'truth'], 50)).map((r) => r.slug)).toEqual([p + 'truth']);
    expect(await mine(0, [p + 'plain'], 50)).toEqual([]);
    expect(await mine(0, all, 50, ['no-such-source'])).toEqual([]);
  },
// end smoke: listDateBulletPages
// smoke: listExpiredArchivedSources
  listExpiredArchivedSources: async () => {
    // The archives whose recovery window has passed (real archive times, expiry in the past), by id, with incarnation, config and local path; a fresh archive, an active source and one with unreal times are left out.
    const p = 'smoke-listexpiredarchivedsources-';
    const ids = ['expired-b', 'expired-a', 'fresh', 'active', 'untimed'].map((s) => p + s);
    try {
      for (const id of ids) await engine.executeRaw(`INSERT INTO sources (id, name, config, local_path) VALUES ($1, $1, '{"federated":true}'::jsonb, $2)`, [id, id.endsWith('a') ? '/smoke/expired-a' : null]);
      await engine.executeRaw(`UPDATE sources SET archived = true, archived_at = now() - interval '5 days', archive_expires_at = now() - interval '2 days' WHERE id = ANY($1::text[])`, [[p + 'expired-a', p + 'expired-b']]);
      await engine.archiveSource(p + 'fresh', 72);
      await engine.executeRaw(`UPDATE sources SET archived = true WHERE id = $1`, [p + 'untimed']);
      const mine = async () => (await engine.listExpiredArchivedSources()).filter((r) => r.id.startsWith(p));
      const rows = await mine();
      expect(rows.map((r) => r.id)).toEqual([p + 'expired-a', p + 'expired-b']);
      expect(rows.map((r) => r.local_path)).toEqual(['/smoke/expired-a', null]);
      expect(rows.every((r) => typeof r.incarnation === 'string' && r.incarnation.length > 0)).toBe(true);
      const config = (c: unknown) => (typeof c === 'string' ? JSON.parse(c) : c) as Record<string, unknown>;
      expect(rows.map((r) => config(r.config).federated)).toEqual([true, true]);
      await engine.restoreArchivedSource(p + 'expired-a', false);
      expect((await mine()).map((r) => r.id)).toEqual([p + 'expired-b']);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = ANY($1::text[])`, [ids]);
    }
  },
// end smoke: listExpiredArchivedSources
// smoke: listFactRowsByIds
  listFactRowsByIds: async () => {
    // Lists the whole fact rows of the given ids within the given sources (the row fields read back, the embedding column included); an id in another source, an id nobody holds and an empty source or id list give no row.
    const other = 'smoke-listfactrowsbyids-other';
    const slug = 'smoke/listfactrowsbyids/p';
    const mk = (fact: string, extra: Record<string, unknown>) => ({ fact, entity_slug: null, kind: 'fact' as const, visibility: 'private' as const, source: 'smoke-listFactRowsByIds', row_num: null, source_markdown_slug: slug, embedding: null, ...extra });
    try {
      await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ($1, $1)`, [other]);
      const { ids: dids } = await engine.insertFacts([
        mk('smoke row one', { confidence: 0.7, claim_metric: 'arr', claim_value: 2.5, claim_unit: 'usd', claim_period: 'q2', context: 'ctx' }),
        mk('smoke row two', { entity_slug: 'companies/smoke-listfactrowsbyids' }),
        mk('smoke row three', {}),
      ] as never, { source_id: 'default' });
      const { ids: oids } = await engine.insertFacts([mk('smoke other source row', {})] as never, { source_id: other });
      const [one, two, three] = dids.map(Number) as [number, number, number];
      const [foreign] = oids.map(Number) as [number];
      const byId = <R extends { id: number | string | bigint }>(rows: R[]) => [...rows].sort((x, y) => Number(x.id) - Number(y.id));
      const rows = byId(await engine.listFactRowsByIds(['default'], [three, one, two, foreign, one + 900_000_000]));
      expect(rows.map((r) => Number(r.id))).toEqual([one, two, three]);
      expect(rows.map((r) => r.fact)).toEqual(['smoke row one', 'smoke row two', 'smoke row three']);
      expect(rows[0]).toMatchObject({ source_id: 'default', source: 'smoke-listFactRowsByIds', kind: 'fact', visibility: 'private', entity_slug: null, claim_metric: 'arr', claim_unit: 'usd', claim_period: 'q2', context: 'ctx', source_markdown_slug: slug });
      expect(Number(rows[0]!.confidence)).toBeCloseTo(0.7, 5);
      expect(Number(rows[0]!.claim_value)).toBeCloseTo(2.5, 5);
      expect(rows[1]!.entity_slug).toBe('companies/smoke-listfactrowsbyids');
      expect(rows[0]!.embedding ?? null).toBeNull();
      expect(rows[0]!.expired_at ?? null).toBeNull();
      expect((await engine.listFactRowsByIds([other], [one, foreign])).map((r) => [Number(r.id), r.source_id, r.fact])).toEqual([[foreign, other, 'smoke other source row']]);
      expect(byId(await engine.listFactRowsByIds(['default', other], [one, foreign])).map((r) => Number(r.id))).toEqual([one, foreign].sort((x, y) => x - y));
      expect(await engine.listFactRowsByIds(['smoke-listfactrowsbyids-no-source'], [one, two, three, foreign])).toEqual([]);
      expect(await engine.listFactRowsByIds(['default'], [])).toEqual([]);
      expect(await engine.listFactRowsByIds([], [one, two, three])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM facts WHERE source_markdown_slug = $1`, [slug]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [other]);
    }
  },
// end smoke: listFactRowsByIds
// smoke: listFactsHomeCandidates
  listFactsHomeCandidates: async () => {
    // Active facts with no fence position, entity first, each with whether its entity has a live page and a deleted page; an expired fact, a fenced row and another source are left out.
    const p = 'smoke/listfactshomecandidates/';
    try {
      await engine.putPage(p + 'live', { type: 'note', title: 'Live', compiled_truth: 'body' });
      await engine.putPage(p + 'deleted', { type: 'note', title: 'Deleted', compiled_truth: 'body' });
      await engine.softDeletePage(p + 'deleted');
      const add = async (entity: string | null, text: string) => (await engine.insertFact({ fact: text, entity_slug: entity, visibility: 'private', source: 'cli:smoke-listfactshomecandidates', embedding: null }, { source_id: 'default' })).id;
      const noEntity = await add(null, 'smoke home no entity');
      const onLive = await add(p + 'live', 'smoke home live entity');
      const onDeleted = await add(p + 'deleted', 'smoke home deleted entity');
      const onMissing = await add(p + 'missing', 'smoke home missing entity');
      const expired = await add(p + 'live', 'smoke home expired');
      await engine.expireFact(expired);
      await engine.insertFacts([{ fact: 'smoke home fenced', entity_slug: p + 'live', kind: 'fact', visibility: 'private', source: 'cli:smoke-listfactshomecandidates', row_num: 1, source_markdown_slug: p + 'live', embedding: null }], { source_id: 'default' });
      const mine = async (source = 'default') => (await engine.listFactsHomeCandidates(source)).filter((r) => r.source === 'cli:smoke-listfactshomecandidates');
      const rows = await mine();
      expect(rows.map((r) => [Number(r.id), r.entity_slug, r.page_exists, r.page_deleted])).toEqual([
        [noEntity, null, false, false],
        [onDeleted, p + 'deleted', false, true],
        [onLive, p + 'live', true, false],
        [onMissing, p + 'missing', false, false],
      ]);
      expect(rows[2]).toMatchObject({ fact: 'smoke home live entity', visibility: 'private', source_id: 'default' });
      expect(await mine('no-such-source')).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM facts WHERE source = 'cli:smoke-listfactshomecandidates' OR source_markdown_slug LIKE $1 OR entity_slug LIKE $1`, [p + '%']);
      await engine.executeRaw(`DELETE FROM pages WHERE source_id = 'default' AND slug LIKE $1`, [p + '%']);
    }
  },
// end smoke: listFactsHomeCandidates
// smoke: listFactsOnValidDay
  listFactsOnValidDay: async () => {
    // The active facts of a source whose valid_from falls on a UTC day, by id, with valid_until as a day; another day, an expired fact, an undated fact and other sources are left out.
    const src = 'cli:smoke-listfactsonvalidday';
    const add = async (text: string, from: Date | null, until: Date | null = null) => (await engine.insertFact({ fact: text, entity_slug: null, source: src, valid_from: from, valid_until: until, embedding: null }, { source_id: 'default' })).id;
    const a = await add('smoke day first', new Date('2031-03-04T01:00:00Z'), new Date('2031-04-01T00:00:00Z'));
    const b = await add('smoke day second', new Date('2031-03-04T23:30:00Z'));
    await add('smoke day other', new Date('2031-03-05T00:30:00Z'));
    await add('smoke day undated', null);
    const expired = await add('smoke day expired', new Date('2031-03-04T12:00:00Z'));
    await engine.expireFact(expired);
    const mine = async (day: string, source = 'default') => (await engine.listFactsOnValidDay(source, day)).filter((r) => r.fact.startsWith('smoke day'));
    const rows = await mine('2031-03-04');
    expect(rows.map((r) => [Number(r.id), r.fact, r.valid_until_day, r.row_num, r.entity_slug])).toEqual([[a, 'smoke day first', '2031-04-01', null, null], [b, 'smoke day second', null, null, null]]);
    expect(rows[0].valid_from).toContain('2031-03-04');
    expect((await mine('2031-03-05')).map((r) => r.fact)).toEqual(['smoke day other']);
    expect(await mine('2031-03-06')).toEqual([]);
    expect(await mine('2031-03-04', 'no-such-source')).toEqual([]);
  },
// end smoke: listFactsOnValidDay
// smoke: listFactsToRetireFromPage
  listFactsToRetireFromPage: async () => {
    // The active facts of a source extracted under a session, or whose context is the page slug or matches the LIKE pattern, in id order with row number, page and entity; expired, unrelated and other-source facts are left out.
    const n = 'smoke/listfactstoretirefrompage';
    const session = 'smoke-listfactstoretirefrompage-s1';
    const add = async (fact: string, extra: Record<string, unknown>) =>
      Number((await engine.insertFact({ fact, entity_slug: n + '/e', source: 'cli:smoke-listfactstoretirefrompage', embedding: null, ...extra } as Parameters<PGLiteEngine['insertFact']>[0], { source_id: 'default' })).id);
    const bySession = await add('smoke by session', { source_session: session });
    const byContext = await add('smoke by exact context', { context: n + '/page' });
    const byPattern = await add('smoke by context pattern', { context: n + '/page#section' });
    await add('smoke unrelated', { context: n + '/other', source_session: 'smoke-listfactstoretirefrompage-s2' });
    const expired = await add('smoke already expired', { source_session: session });
    await engine.expireFact(expired);
    const read = async (sid: string, sess: string, slug: string, pattern: string) => await engine.listFactsToRetireFromPage(sid, sess, slug, pattern);
    const all = await read('default', session, n + '/page', n + '/page#%');
    expect(all.map((r) => Number(r.id))).toEqual([bySession, byContext, byPattern]);
    expect(all.map((r) => r.entity_slug)).toEqual([n + '/e', n + '/e', n + '/e']);
    expect(all.map((r) => r.row_num)).toEqual([null, null, null]);
    expect((await read('default', session, 'smoke-none', 'smoke-none%')).map((r) => Number(r.id))).toEqual([bySession]);
    expect((await read('default', 'smoke-listfactstoretirefrompage-s9', n + '/page', 'smoke-none%')).map((r) => Number(r.id))).toEqual([byContext]);
    expect(await read('default', 'smoke-listfactstoretirefrompage-s9', 'smoke-none', 'smoke-none%')).toEqual([]);
    expect(await read('smoke-listfactstoretirefrompage-other', session, n + '/page', n + '/page#%')).toEqual([]);
  },
// end smoke: listFactsToRetireFromPage
// smoke: listFailedWriteRequests
  listFailedWriteRequests: async () => {
    // The refused requests of the sources by sequence: guard refusals and drift conflicts, plus moved-entity fact refusals when asked; an id narrows to one request, and a fact request a later committed one recovered is left out.
    const p = 'smoke/listfailedwriterequests/';
    const moved = 'The fact entity changed after extraction admission.';
    const q = { replayable: ['put_page', 'add_timeline_entry', 'remember'] };
    const uuids = new Map<string, string>();
    const settle = async (tag: string, operation: string, slug: string, intent: Record<string, unknown>, state: string, code: string | null, message: string | null, detail: Record<string, unknown> | null = null) => {
      const [row] = await engine.executeRaw<{ id: string }>(
        `INSERT INTO persistence_requests (principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent, intent_bytes, terminal_reservation, state, error_code, error_message, error_detail)
         VALUES ('local_cli', 'smoke-listfailedwriterequests', gen_random_uuid(), $1, 'default', gen_random_uuid(), $2, $3, '{"scopes":["write"]}'::jsonb, $4::jsonb, 2, 0, $5, $6, $7, $8::jsonb) RETURNING id::text AS id`,
        [operation, p + slug, 'd'.repeat(64), JSON.stringify(intent), state, code, message, detail ? JSON.stringify(detail) : null]);
      uuids.set(tag, row.id);
    };
    const list = async (query: { replayable: string[]; factsMovedMessages?: string[]; id?: string }, sources = ['default']) =>
      (await engine.listFailedWriteRequests(sources, query)).filter((r) => r.slug.startsWith(p));
    const tags = (rows: Array<{ id: string }>) => rows.map((r) => [...uuids.entries()].find(([, v]) => v === r.id)![0]);
    expect(await list({ ...q, factsMovedMessages: [moved] })).toEqual([]);
    await settle('guard', 'put_page', 'a', { slug: 'a' }, 'failed', 'writer_coordinator_required', 'refused', { origin: 'pending_import' });
    await settle('drift', 'put_page', 'a', { kind: 'managed_sync_import' }, 'conflict', 'source_changed', 'drifted');
    await settle('publication', 'remember', 'a', { fact: 'a' }, 'failed', 'storage_error', 'Publication failed (P0001): guard');
    await settle('diskfull', 'remember', 'a', { fact: 'b' }, 'failed', 'storage_error', 'disk full');
    await settle('moved1', 'extract_facts', 'people', { kind: 'managed_facts_entity', inputDigest: 'd1', batchKey: 'k1' }, 'conflict', 'revision_conflict', moved);
    await settle('moved2', 'extract_facts', 'people', { kind: 'managed_facts_entity', inputDigest: 'd2', batchKey: 'k1' }, 'conflict', 'revision_conflict', moved);
    await settle('recovery', 'extract_facts', 'people', { kind: 'managed_facts_entity', inputDigest: 'd2', batchKey: 'k2' }, 'committed', null, null);
    const plain = await list(q);
    expect(tags(plain)).toEqual(['guard', 'drift', 'publication']);
    expect(plain.map((r) => [r.operation, r.state, r.error_code, r.producer, r.origin])).toEqual([
      ['put_page', 'failed', 'writer_coordinator_required', null, 'pending_import'],
      ['put_page', 'conflict', 'source_changed', 'put_page:managed_sync_import', null],
      ['remember', 'failed', 'storage_error', null, null],
    ]);
    expect(plain[0].intent).toEqual({ slug: 'a' });
    expect(plain[0].authority).toEqual({ scopes: ['write'] });
    expect(plain[0].digest).toBe('d'.repeat(64));
    expect(plain[0].created_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    expect(plain[0].sequence).toMatch(/^\d+$/);
    // The moved-entity refusals join in when asked; the one a later committed request of the same extraction recovered stays out.
    expect(tags(await list({ ...q, factsMovedMessages: [moved] }))).toEqual(['guard', 'drift', 'publication', 'moved1']);
    expect(tags(await list({ ...q, factsMovedMessages: [moved], id: uuids.get('moved2')! }))).toEqual(['moved2']);
    expect(tags(await list({ ...q, id: uuids.get('guard')! }))).toEqual(['guard']);
    expect(await list({ ...q, id: uuids.get('diskfull')! })).toEqual([]);
    expect(await list(q, ['no-such-source'])).toEqual([]);
  },
// end smoke: listFailedWriteRequests
// smoke: listFenceFactRowNums
  listFenceFactRowNums: async () => {
    // The fence row number of every fact (expired or not) the page holds, ascending; database-only facts, another page and another source id add none.
    const slug = 'smoke/listfencefactrownums/p';
    const mk = (n: number, page = slug) => ({ fact: `smoke fence row ${n}`, entity_slug: null, kind: 'fact' as const, visibility: 'private' as const, source: 'cli:smoke-listfencefactrownums', row_num: n, source_markdown_slug: page, embedding: null });
    expect(await engine.listFenceFactRowNums('default', slug)).toEqual([]);
    const { ids } = await engine.insertFacts([mk(5), mk(2), mk(9), mk(1, slug + '-other')], { source_id: 'default' });
    await engine.insertFact({ fact: 'smoke fence database-only', entity_slug: slug, source: 'cli:smoke-listfencefactrownums', embedding: null }, { source_id: 'default' });
    expect(await engine.listFenceFactRowNums('default', slug)).toEqual([2, 5, 9]);
    await engine.expireFact(ids[2]);
    expect(await engine.listFenceFactRowNums('default', slug)).toEqual([2, 5, 9]);
    expect(await engine.listFenceFactRowNums('no-such-source', slug)).toEqual([]);
  },
// end smoke: listFenceFactRowNums
// smoke: listHeldHomeRows
  listHeldHomeRows: async () => {
    // The fence rows held on a memory/unattributed holding page that name a real entity (page_exists, held_since, and old once older than the day count), ordered by entity; rows naming a holding slug or held elsewhere, expired rows and other sources are left out.
    const p = 'smoke/listheldhomerows/';
    try {
      const holding = p + 'memory/unattributed';
      await engine.putPage(holding, { type: 'note', title: 'Held', compiled_truth: 'body' });
      await engine.putPage(p + 'elsewhere', { type: 'note', title: 'Elsewhere', compiled_truth: 'body' });
      await engine.putPage(p + 'alice', { type: 'person', title: 'Alice', compiled_truth: 'body' });
      const mk = (entity: string | null, text: string, row: number, page = holding) => ({ fact: text, entity_slug: entity, kind: 'fact' as const, visibility: 'private' as const, source: 'cli:smoke-listheldhomerows', row_num: row, source_markdown_slug: page, embedding: null });
      const { ids } = await engine.insertFacts([
        mk(p + 'bob', 'smoke held for bob', 1), mk(p + 'alice', 'smoke held for alice', 2), mk(holding, 'smoke held names the holding slug', 3), mk(null, 'smoke held no entity', 4),
        mk(p + 'alice', 'smoke held elsewhere', 1, p + 'elsewhere'), mk(p + 'alice', 'smoke held expired', 5),
      ], { source_id: 'default' });
      await engine.expireFact(ids[5]);
      await engine.executeRaw(`UPDATE facts SET created_at = now() - interval '100 days' WHERE id = $1`, [ids[0]]);
      const mine = async (days: number, source = 'default') => (await engine.listHeldHomeRows(source, days)).filter((r) => r.source === 'cli:smoke-listheldhomerows');
      const rows = await mine(30);
      expect(rows.map((r) => [Number(r.id), r.entity_slug, r.page_exists, r.old, r.from_slug])).toEqual([
        [ids[1], p + 'alice', true, false, holding],
        [ids[0], p + 'bob', false, true, holding],
      ]);
      expect(rows[0].held_since).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
      expect((await mine(200)).map((r) => r.old)).toEqual([false, false]);
      expect(await mine(30, 'no-such-source')).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM facts WHERE source = 'cli:smoke-listheldhomerows' OR source_markdown_slug LIKE $1 OR entity_slug LIKE $1`, [p + '%']);
      await engine.executeRaw(`DELETE FROM pages WHERE source_id = 'default' AND slug LIKE $1`, [p + '%']);
    }
  },
// end smoke: listHeldHomeRows
// smoke: listHorizonScanRows
  listHorizonScanRows: async () => {
    // Every take on a live page of the source, by take id, with its horizon fields (null when it has none); a soft-deleted page and a missing source give nothing.
    const page = await engine.putPage('smoke/listhorizonscanrows/p', { type: 'note', title: 'P', compiled_truth: 'body' });
    const gone = await engine.putPage('smoke/listhorizonscanrows/gone', { type: 'note', title: 'G', compiled_truth: 'body' });
    await engine.addTakesBatch([
      { page_id: Number(page.id), row_num: 1, claim: 'Smoke scan with horizon', kind: 'bet', holder: 'alice-example', weight: 0.6, since_date: '2023-02-01' },
      { page_id: Number(page.id), row_num: 2, claim: 'Smoke scan without horizon', kind: 'bet', holder: 'alice-example', weight: 0.6 },
      { page_id: Number(gone.id), row_num: 1, claim: 'Smoke scan on a deleted page', kind: 'bet', holder: 'alice-example', weight: 0.6 },
    ]);
    const one = (await engine.findTakeId(Number(page.id), 1))!;
    await engine.upsertTakeHorizon({ takeId: one, claimSha256: 'sha-scan', horizonDate: '2027-12-31', basis: 'stated' });
    await engine.softDeletePage('smoke/listhorizonscanrows/gone');
    const mine = (await engine.listHorizonScanRows('default')).filter((r) => r.claim.startsWith('Smoke scan'));
    expect(mine.map((r) => r.claim)).toEqual(['Smoke scan with horizon', 'Smoke scan without horizon']);
    expect(mine[0]).toEqual({ id: one, claim: 'Smoke scan with horizon', since_date: '2023-02-01', basis: 'stated', claim_sha256: 'sha-scan', horizon_date: '2027-12-31' });
    expect(mine[1]).toMatchObject({ basis: null, claim_sha256: null, horizon_date: null, since_date: null });
    expect((await engine.listHorizonScanRows(null)).filter((r) => r.claim.startsWith('Smoke scan')).length).toBe(2);
    expect(await engine.listHorizonScanRows('no-such-source')).toEqual([]);
  },
// end smoke: listHorizonScanRows
// smoke: listInlineVersionTexts
  listInlineVersionTexts: async () => {
    // The page's versions with an inline body (id, body and timeline), by id; a page with no version and an unknown page read nothing.
    const slug = 'smoke/listinlineversiontexts/p';
    const page = await engine.putPage(slug, { type: 'note', title: 'P', compiled_truth: 'Smoke inline v1.', timeline: '- 2026-01-02: One.' });
    const pageId = Number(page.id);
    expect(await engine.listInlineVersionTexts(pageId)).toEqual([]);
    await engine.createVersion(slug);
    await engine.putPage(slug, { type: 'note', title: 'P', compiled_truth: 'Smoke inline v2.', timeline: '- 2026-01-03: Two.' });
    await engine.createVersion(slug);
    const rows = await engine.listInlineVersionTexts(pageId);
    expect(rows.map((r) => [r.compiled_truth, r.timeline])).toEqual([['Smoke inline v1.', '- 2026-01-02: One.'], ['Smoke inline v2.', '- 2026-01-03: Two.']]);
    expect(rows[0].id).toBeLessThan(rows[1].id);
    expect(await engine.listInlineVersionTexts(pageId + 30000)).toEqual([]);
  },
// end smoke: listInlineVersionTexts
// smoke: listLabelFactCandidates
  listLabelFactCandidates: async () => {
    // Every active segment-extractor fact on a live page whose text has a label line, in page then id order, flagged superseded, withdrawn, referenced, open_loop and outcome_stamped (a stamped audit row on the page); a page without the label line, another extractor source, an expired fact and another source id are left out, and a slug narrows to one page.
    const p = 'smoke/listlabelfactcandidates/';
    try {
      const args = { segmentSource: 'cli:extract-conversation-facts:smoke-listlabelfactcandidates', labelLine: '(^|\\n)smoke-label: ', terminalSource: 'audit:smoke-llfc-terminal', nonExtractableSource: 'audit:smoke-llfc-nonextractable' };
      await engine.putPage(p + 'labelled', { type: 'note', title: 'L', compiled_truth: 'Intro.\nsmoke-label: conversation 42\nMore.' });
      await engine.putPage(p + 'stamped', { type: 'note', title: 'S', compiled_truth: 'smoke-label: conversation 43' });
      await engine.putPage(p + 'plain', { type: 'note', title: 'P', compiled_truth: 'No label here.' });
      const mk = (page: string, text: string, n: number, source = args.segmentSource, extra: Record<string, unknown> = {}) => ({ fact: text, entity_slug: null, kind: 'fact' as const, visibility: 'private' as const, source, row_num: n, source_markdown_slug: page, embedding: null, ...extra });
      const { ids } = await engine.insertFacts([
        mk(p + 'labelled', 'smoke label candidate one', 1), mk(p + 'labelled', 'smoke label candidate two', 2), mk(p + 'labelled', 'smoke label candidate three', 3),
        mk(p + 'labelled', 'smoke label candidate expired', 4), mk(p + 'labelled', 'smoke label other extractor', 5, 'cli:smoke-other-extractor'),
        mk(p + 'stamped', 'smoke label candidate stamped', 1), mk(p + 'stamped', 'smoke label stamp', 2, args.terminalSource, { context: 'extractor_version=3' }),
        mk(p + 'plain', 'smoke label candidate plain', 1),
      ], { source_id: 'default' });
      await engine.expireFact(ids[3]);
      await engine.executeRaw('UPDATE facts SET superseded_by = $1 WHERE id = $2', [ids[2], ids[0]]);
      const mine = async (sources: string[], slug: string | null = null) => (await engine.listLabelFactCandidates(sources, slug, args)).filter((r) => r.slug.startsWith(p));
      const rows = await mine(['default']);
      expect(rows.map((r) => [r.id, r.slug, r.outcome_stamped, r.superseded, r.referenced])).toEqual([
        [ids[0], p + 'labelled', false, true, false], [ids[1], p + 'labelled', false, false, false], [ids[2], p + 'labelled', false, false, true], [ids[5], p + 'stamped', true, false, false],
      ]);
      expect(rows[1]).toMatchObject({ source_id: 'default', fact: 'smoke label candidate two', visibility: 'private', entity_slug: null, withdrawn: false, open_loop: false });
      expect((await mine(['default'], p + 'stamped')).map((r) => r.id)).toEqual([ids[5]]);
      expect(await mine(['default'], p + 'plain')).toEqual([]);
      expect(await mine(['no-such-source'])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM facts WHERE source_markdown_slug LIKE $1 OR entity_slug LIKE $1`, [p + '%']);
      await engine.executeRaw(`DELETE FROM pages WHERE source_id = 'default' AND slug LIKE $1`, [p + '%']);
    }
  },
// end smoke: listLabelFactCandidates
// smoke: listLexicalContestCandidates
  listLexicalContestCandidates: async () => {
    // The active facts on an entity, kind and visibility slot that are more trusted than the writer, newest first; a page slug narrows to that page's facts, and expired, other-kind, other-visibility and other-entity facts never appear.
    const n = 'smoke/listlexicalcontestcandidates';
    try {
      const ent = n + '/e';
      const slot = { entity_slug: ent, kind: 'fact' as const, visibility: 'private' as const, source: 'cli:smoke-listlexicalcontestcandidates', embedding: null };
      await engine.putPage(n + '/page', { type: 'note', title: 'Contest page', compiled_truth: 'x' });
      const add = async (fact: string, extra: Record<string, unknown> = {}) =>
        Number((await engine.insertFact({ ...slot, fact, ...extra } as Parameters<PGLiteEngine['insertFact']>[0], { source_id: 'default' })).id);
      const first = await add('Smoke contest first');
      const second = await add('Smoke contest second');
      const gone = await add('Smoke contest expired');
      await engine.expireFact(gone);
      await add('Smoke contest other kind', { kind: 'preference' });
      await add('Smoke contest other visibility', { visibility: 'world' });
      await add('Smoke contest other entity', { entity_slug: n + '/other' });
      await engine.insertFacts([{ ...slot, fact: 'Smoke contest on page', source: 'fence', source_markdown_slug: n + '/page', row_num: 1 }] as never, { source_id: 'default' });
      const read = async (writer: 'external_untrusted' | 'unknown' | 'user_confirmed', pageSlug?: string) =>
        await engine.listLexicalContestCandidates({ sourceId: 'default', entitySlug: ent, kind: 'fact', visibility: 'private', pageSlug, writer });
      const lower = await read('external_untrusted');
      expect(lower.map((r) => r.fact)).toEqual(['Smoke contest on page', 'Smoke contest second', 'Smoke contest first']);
      expect(lower.slice(1).map((r) => Number(r.id))).toEqual([second, first]);
      expect(lower.map((r) => r.trust_tier)).toEqual(['unknown', 'unknown', 'unknown']);
      expect((await read('external_untrusted', n + '/page')).map((r) => r.fact)).toEqual(['Smoke contest on page']);
      expect(await read('external_untrusted', n + '/no-such-page')).toEqual([]);
      expect(await read('unknown')).toEqual([]);
      expect(await read('user_confirmed')).toEqual([]);
      expect(await engine.listLexicalContestCandidates({ sourceId: 'smoke-listlexicalcontestcandidates-other', entitySlug: ent, kind: 'fact', visibility: 'private', writer: 'external_untrusted' })).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM facts WHERE source = 'cli:smoke-listlexicalcontestcandidates' OR source_markdown_slug LIKE $1 OR entity_slug LIKE $1`, [n + '/%']);
      await engine.executeRaw(`DELETE FROM pages WHERE source_id = 'default' AND slug LIKE $1`, [n + '/%']);
    }
  },
// end smoke: listLexicalContestCandidates
// smoke: listLiveDuplicateRows
  listLiveDuplicateRows: async () => {
    // The named facts still active, unsuperseded and stating the group's claim (visibility and fingerprint), with entity, row number and fence page; an expired, superseded, differently worded or differently scoped fact is left out.
    const src = 'cli:smoke-listliveduplicaterows';
    const text = 'smoke duplicate group claim';
    const add = async (fact: string, visibility: 'private' | 'world' = 'private') => (await engine.insertFact({ fact, entity_slug: 'smoke/listliveduplicaterows/e', visibility, source: src, embedding: null }, { source_id: 'default' })).id;
    const live = await add(text);
    const expired = await add(text);
    const superseded = await add(text);
    const other = await add('smoke a different claim');
    const world = await add(text, 'world');
    await engine.expireFact(expired);
    await engine.executeRaw('UPDATE facts SET superseded_by = $1 WHERE id = $2', [live, superseded]);
    const [{ fp }] = await engine.executeRaw<{ fp: string }>('SELECT gbrain_fact_fingerprint($1) AS fp', [text]);
    const all = [live, expired, superseded, other, world];
    expect(await engine.listLiveDuplicateRows('default', all, 'private', fp)).toEqual([{ id: live, entity_slug: 'smoke/listliveduplicaterows/e', row_num: null, source_markdown_slug: null }]);
    expect((await engine.listLiveDuplicateRows('default', all, 'world', fp)).map((r) => r.id)).toEqual([world]);
    expect(await engine.listLiveDuplicateRows('default', all, 'private', 'no-such-fingerprint')).toEqual([]);
    expect(await engine.listLiveDuplicateRows('no-such-source', all, 'private', fp)).toEqual([]);
    expect(await engine.listLiveDuplicateRows('default', [], 'private', fp)).toEqual([]);
  },
// end smoke: listLiveDuplicateRows
// smoke: listLiveEntityPages
  listLiveEntityPages: async () => {
    // The slug, title and type of each named live, non-retired page of the source, with whether every reader may read it; deleted, retired, missing and other-source pages are left out.
    const p = 'smoke/listliveentitypages/';
    const page = (slug: string, title: string, type: 'person' | 'company', frontmatter: Record<string, unknown> = {}) =>
      engine.putPage(p + slug, { type, title, compiled_truth: 'x', frontmatter });
    await page('alice', 'Alice Smoke', 'person');
    await page('bob', 'Bob Smoke', 'person');
    await page('carol', 'Carol Smoke', 'person', { visibility: 'private' });
    await page('acme', 'Acme Smoke', 'company');
    await page('old', 'Old Smoke', 'person', { merged_into: p + 'alice' });
    await engine.softDeletePage(p + 'bob');
    const slugs = ['alice', 'bob', 'carol', 'acme', 'old', 'missing'].map((s) => p + s);
    const rows = await engine.listLiveEntityPages('default', slugs);
    expect(rows.map((r) => [r.slug, r.title, r.type, r.world_readable]).sort()).toEqual([
      [p + 'acme', 'Acme Smoke', 'company', true],
      [p + 'alice', 'Alice Smoke', 'person', true],
      [p + 'carol', 'Carol Smoke', 'person', false],
    ]);
    expect(await engine.listLiveEntityPages('default', [])).toEqual([]);
    expect(await engine.listLiveEntityPages('smoke-listliveentitypages-other', slugs)).toEqual([]);
  },
// end smoke: listLiveEntityPages
// smoke: listLivePersonTitles
  listLivePersonTitles: async () => {
    // The slug and title of each named live, non-retired person page of the source; company, deleted, retired, missing and other-source pages are left out.
    const p = 'smoke/listlivepersontitles/';
    const page = (slug: string, title: string, type: 'person' | 'company', frontmatter: Record<string, unknown> = {}) =>
      engine.putPage(p + slug, { type, title, compiled_truth: 'x', frontmatter });
    await page('alice', 'Alice Smoke', 'person');
    await page('bob', 'Bob Smoke', 'person');
    await page('carol', 'Carol Smoke', 'person', { visibility: 'private' });
    await page('acme', 'Acme Smoke', 'company');
    await page('old', 'Old Smoke', 'person', { superseded_by: p + 'alice' });
    await engine.softDeletePage(p + 'bob');
    const slugs = ['alice', 'bob', 'carol', 'acme', 'old', 'missing'].map((s) => p + s);
    const rows = await engine.listLivePersonTitles('default', slugs);
    expect(rows.map((r) => [r.slug, r.title]).sort()).toEqual([[p + 'alice', 'Alice Smoke'], [p + 'carol', 'Carol Smoke']]);
    expect(await engine.listLivePersonTitles('default', [])).toEqual([]);
    expect(await engine.listLivePersonTitles('smoke-listlivepersontitles-other', slugs)).toEqual([]);
  },
// end smoke: listLivePersonTitles
// smoke: listMaterializedMarkerPages
  listMaterializedMarkerPages: async () => {
    // The live pages of the sources after an id whose compiled truth or timeline holds a materialized-row marker, by id, with their bodies; a page without it, a soft-deleted page and another source id are left out.
    const p = 'smoke/listmaterializedmarkerpages/';
    const marker = '<!-- gbrain:materialized -->';
    const a = await engine.putPage(p + 'truth', { type: 'note', title: 'T', compiled_truth: `Body.\n${marker}`, timeline: '- 2026-01-02: Entry.' });
    const b = await engine.putPage(p + 'timeline', { type: 'note', title: 'L', compiled_truth: 'Body.', timeline: `- 2026-01-02: Entry.\n${marker}` });
    await engine.putPage(p + 'plain', { type: 'note', title: 'P', compiled_truth: 'Body.', timeline: '- 2026-01-02: Entry.' });
    await engine.putPage(p + 'gone', { type: 'note', title: 'G', compiled_truth: `Body.\n${marker}` });
    await engine.softDeletePage(p + 'gone');
    const mine = async (after: number, sources = ['default']) => (await engine.listMaterializedMarkerPages(sources, after)).filter((r) => r.slug.startsWith(p));
    const rows = await mine(0);
    expect(rows.map((r) => [r.id, r.slug, r.source_id])).toEqual([[Number(a.id), p + 'truth', 'default'], [Number(b.id), p + 'timeline', 'default']]);
    expect(rows[0].compiled_truth).toContain(marker);
    expect(rows[1].timeline).toContain(marker);
    expect((await mine(Number(a.id))).map((r) => r.slug)).toEqual([p + 'timeline']);
    expect(await mine(Number(b.id))).toEqual([]);
    expect(await mine(0, ['no-such-source'])).toEqual([]);
  },
// end smoke: listMaterializedMarkerPages
// smoke: listOrphanedFenceRows
  listOrphanedFenceRows: async () => {
    // The active fence rows of a source whose page is not live, with that page's slug, by id; rows on a live page, expired rows, unfenced facts and other sources are left out, and soft-deleting the page orphans its rows.
    const p = 'smoke/listorphanedfencerows/';
    await engine.putPage(p + 'live', { type: 'note', title: 'Live', compiled_truth: 'body' });
    const mk = (page: string, text: string, row: number) => ({ fact: text, entity_slug: null, kind: 'fact' as const, visibility: 'private' as const, source: 'cli:smoke-listorphanedfencerows', row_num: row, source_markdown_slug: page, embedding: null });
    const { ids } = await engine.insertFacts([mk(p + 'live', 'smoke orphan live row', 1), mk(p + 'missing', 'smoke orphan missing page', 1), mk(p + 'missing', 'smoke orphan expired', 2)], { source_id: 'default' });
    await engine.expireFact(ids[2]);
    await engine.insertFact({ fact: 'smoke orphan unfenced', entity_slug: p + 'missing', source: 'cli:smoke-listorphanedfencerows', embedding: null }, { source_id: 'default' });
    const mine = async (source = 'default') => (await engine.listOrphanedFenceRows(source)).filter((r) => (r.slug ?? '').startsWith(p)).map((r) => [Number(r.id), r.slug]);
    expect(await mine()).toEqual([[ids[1], p + 'missing']]);
    await engine.softDeletePage(p + 'live');
    expect(await mine()).toEqual([[ids[0], p + 'live'], [ids[1], p + 'missing']]);
    expect(await mine('no-such-source')).toEqual([]);
  },
// end smoke: listOrphanedFenceRows
// smoke: listPageTruths
  listPageTruths: async () => {
    // The compiled truth of each page id asked for (in no set order); an unknown id is left out and an empty id list reads nothing.
    const a = await engine.putPage('smoke/listpagetruths/a', { type: 'note', title: 'A', compiled_truth: 'Truth of page A.' });
    const b = await engine.putPage('smoke/listpagetruths/b', { type: 'note', title: 'B', compiled_truth: 'Truth of page B.' });
    const rows = await engine.listPageTruths([Number(a.id), Number(b.id), Number(b.id) + 30000]);
    expect(rows.map((r) => [r.id, r.body]).sort((x, y) => Number(x[0]) - Number(y[0]))).toEqual([[Number(a.id), 'Truth of page A.'], [Number(b.id), 'Truth of page B.']]);
    expect(await engine.listPageTruths([Number(b.id)], { timeoutMs: 5000 })).toEqual([{ id: Number(b.id), body: 'Truth of page B.' }]);
    expect(await engine.listPageTruths([])).toEqual([]);
  },
// end smoke: listPageTruths
// smoke: listProjectedFenceRows
  listProjectedFenceRows: async () => {
    // The row numbers (ascending) of the page's active facts whose number is among the given row numbers and text among the given texts; a wrong text, an unlisted row, an expired row and another page are left out.
    const slug = 'smoke/listprojectedfencerows/p';
    const mk = (n: number, text: string, page = slug) => ({ fact: text, entity_slug: null, kind: 'fact' as const, visibility: 'private' as const, source: 'cli:smoke-listprojectedfencerows', row_num: n, source_markdown_slug: page, embedding: null });
    const { ids } = await engine.insertFacts([mk(3, 'smoke projected three'), mk(1, 'smoke projected one'), mk(2, 'smoke projected two'), mk(4, 'smoke projected four'), mk(5, 'smoke projected one', slug + '-other')], { source_id: 'default' });
    await engine.expireFact(ids[2]);
    const texts = ['smoke projected one', 'smoke projected two', 'smoke projected three'];
    expect(await engine.listProjectedFenceRows('default', slug, [1, 2, 3, 4, 9], texts)).toEqual([1, 3]);
    expect(await engine.listProjectedFenceRows('default', slug, [1, 2, 3], ['smoke projected three'])).toEqual([3]);
    expect(await engine.listProjectedFenceRows('default', slug, [4], texts)).toEqual([]);
    expect(await engine.listProjectedFenceRows('default', slug, [], texts)).toEqual([]);
    expect(await engine.listProjectedFenceRows('no-such-source', slug, [1, 3], texts)).toEqual([]);
  },
// end smoke: listProjectedFenceRows
// smoke: listPurgedPageFactCandidates
  listPurgedPageFactCandidates: async () => {
    // Active page-extraction facts of a gone page, with their exclusion flags and whether a purge-ledger row written after the fact names the page; ids narrow, and a live page's facts, other sources and a null-less empty source list read nothing.
    const head = (n: string) => `smoke/listpurgedpagefactcandidates/${n}`;
    try {
      const add = async (text: string, n: string) => (await engine.insertFact({ fact: text, entity_slug: null, visibility: 'private', source: 'mcp:put_page', context: `${head(n)} \u2014 a note`, embedding: null }, { source_id: 'default' })).id;
      const purged = await add('smoke candidate purged', 'purged');
      const gone = await add('smoke candidate gone', 'gone');
      const old = await add('smoke candidate superseded', 'gone');
      const newer = await add('smoke candidate replacement', 'gone');
      await engine.putPage(head('live'), { type: 'note', title: 'Live', compiled_truth: 'body' });
      const live = await add('smoke candidate live page', 'live');
      await engine.upsertPagePurges({ sourceId: 'default', contentHashes: ['smoke-listPurgedPageFactCandidates-hash'], slug: head('purged'), requestId: null });
      await engine.executeRaw('UPDATE facts SET superseded_by = $1 WHERE id = $2', [newer, old]);
      const mine = async (ids: number[] | null, sources = ['default']) => (await engine.listPurgedPageFactCandidates(sources, ids)).filter((r) => r.slug.startsWith('smoke/listpurgedpagefactcandidates/'));
      const rows = await mine(null);
      expect(rows.map((r) => [Number(r.id), r.slug]).sort((a, b) => Number(a[0]) - Number(b[0]))).toEqual([[purged, head('purged')], [gone, head('gone')], [old, head('gone')], [newer, head('gone')]]);
      const by = new Map(rows.map((r) => [Number(r.id), r]));
      expect(by.get(purged)!.purged).toBe(true);
      expect(by.get(gone)!.purged).toBe(false);
      expect([by.get(old)!.superseded, by.get(newer)!.superseded, by.get(newer)!.referenced, by.get(gone)!.referenced]).toEqual([true, false, true, false]);
      expect([by.get(purged)!.withdrawn, by.get(purged)!.open_loop, by.get(purged)!.visibility, by.get(purged)!.source, by.get(purged)!.fact]).toEqual([false, false, 'private', 'mcp:put_page', 'smoke candidate purged']);
      expect((await mine([gone, live])).map((r) => Number(r.id))).toEqual([gone]);
      expect(await mine(null, ['no-such-source'])).toEqual([]);
      expect(await mine([])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM facts WHERE context LIKE $1 OR source_markdown_slug LIKE $1 OR entity_slug LIKE $1`, [head('') + '%']);
      await engine.executeRaw(`DELETE FROM pages WHERE source_id = 'default' AND slug LIKE $1`, [head('') + '%']);
      await engine.executeRaw(`DELETE FROM page_purges WHERE source_id = 'default' AND slug LIKE $1`, [head('') + '%']);
    }
  },
// end smoke: listPurgedPageFactCandidates
// smoke: listReadablePageSlugs
  listReadablePageSlugs: async () => {
    // Of the named slugs in a source, the live pages the read scope admits, at most the limit; deleted, quarantined and missing pages, a trust floor above the page tier and another source's slugs give none, and the scope's own source filter is ignored.
    const p = 'smoke/listreadablepageslugs/';
    const page = (slug: string, frontmatter: Record<string, unknown> = {}) => engine.putPage(p + slug, { type: 'person', title: slug, compiled_truth: 'x', frontmatter });
    await page('a');
    await page('b');
    await page('gone');
    await page('held', { quarantine: { reason: 'smoke' } });
    await engine.softDeletePage(p + 'gone');
    const asked = ['gone', 'held', 'missing', 'b', 'a'].map((s) => p + s);
    expect((await engine.listReadablePageSlugs('default', asked, {}, 10)).sort()).toEqual([p + 'a', p + 'b']);
    expect(await engine.listReadablePageSlugs('default', asked, {}, 1)).toHaveLength(1);
    expect((await engine.listReadablePageSlugs('default', asked, { sourceId: 'smoke-listreadablepageslugs-other', sourceIds: ['smoke-listreadablepageslugs-other'] }, 10)).sort()).toEqual([p + 'a', p + 'b']);
    expect(await engine.listReadablePageSlugs('default', [p + 'a'], { minTrust: 'operator_curated' }, 10)).toEqual([]);
    expect(await engine.listReadablePageSlugs('smoke-listreadablepageslugs-other', asked, {}, 10)).toEqual([]);
    expect(await engine.listReadablePageSlugs('default', [], {}, 2)).toEqual([]);
  },
// end smoke: listReadablePageSlugs
// smoke: listRedactedFactCandidates
  listRedactedFactCandidates: async () => {
    // Every active, unsuperseded fact of the sources (or of the named ids) whose text holds '[redacted', by id, with its scope fields; plain, expired and superseded facts and other sources are left out.
    const src = 'cli:smoke-listredactedfactcandidates';
    const slug = 'smoke/listredactedfactcandidates/p';
    const { ids } = await engine.insertFacts([
      { fact: 'Smoke One [redacted](A) text', entity_slug: null, kind: 'fact', visibility: 'world', source: src, context: 'ctx', row_num: 1, source_markdown_slug: slug, embedding: null },
      { fact: 'Smoke Two [redacted](B) text', entity_slug: 'smoke/listredactedfactcandidates/e', kind: 'fact', visibility: 'private', source: src, row_num: 2, source_markdown_slug: slug, embedding: null },
      { fact: 'Smoke three plain text', entity_slug: null, kind: 'fact', visibility: 'private', source: src, row_num: 3, source_markdown_slug: slug, embedding: null },
      { fact: 'Smoke four [redacted](C) expired', entity_slug: null, kind: 'fact', visibility: 'private', source: src, row_num: 4, source_markdown_slug: slug, embedding: null },
      { fact: 'Smoke five [redacted](D) superseded', entity_slug: null, kind: 'fact', visibility: 'private', source: src, row_num: 5, source_markdown_slug: slug, embedding: null },
    ], { source_id: 'default' });
    await engine.expireFact(ids[3]);
    await engine.executeRaw('UPDATE facts SET superseded_by = $1 WHERE id = $2', [ids[2], ids[4]]);
    const mine = async (list: number[] | null, sources = ['default']) => (await engine.listRedactedFactCandidates(sources, list)).filter((r) => r.source === src);
    const rows = await mine(null);
    expect(rows.map((r) => r.id)).toEqual([ids[0], ids[1]]);
    expect(rows[0]).toMatchObject({ source_id: 'default', fact: 'Smoke One [redacted](A) text', visibility: 'world', entity_slug: null, row_num: 1, source_markdown_slug: slug, context: 'ctx', source: src });
    expect(rows[1]).toMatchObject({ entity_slug: 'smoke/listredactedfactcandidates/e', visibility: 'private', context: null });
    expect((await mine([ids[1], ids[2], ids[3]])).map((r) => r.id)).toEqual([ids[1]]);
    expect(await mine([])).toEqual([]);
    expect(await mine(null, ['no-such-source'])).toEqual([]);
  },
// end smoke: listRedactedFactCandidates
// smoke: listRestatedPrivateCopies
  listRestatedPrivateCopies: async () => {
    // The newest active non-world copy of a claim on an entity that is more trusted than the writer, unless an active world copy on the same entity states it; another entity, an equal-or-higher writer and an expired copy give nothing.
    const n = 'smoke/listrestatedprivatecopies';
    const add = async (fact: string, entity: string | null, visibility: 'private' | 'world') =>
      Number((await engine.insertFact({ fact, entity_slug: entity, visibility, source: 'cli:smoke-listrestatedprivatecopies', embedding: null }, { source_id: 'default' })).id);
    const read = async (claim: string, entity: string | null, writer: 'external_untrusted' | 'unknown' | 'user_confirmed' = 'external_untrusted') =>
      await engine.listRestatedPrivateCopies({ sourceId: 'default', claim, entity, writer });
    const pat = await add('Smoke Pat owns the Acme account', n + '/pat', 'private');
    await add('Smoke Sam owns the Beta account', n + '/sam', 'private');
    const world = await add('Smoke Sam owns the Beta account', n + '/sam', 'world');
    const loose = await add('Smoke unattached claim', null, 'private');
    const stale = await add('Smoke expired claim', n + '/pat', 'private');
    await engine.expireFact(stale);
    expect((await read('Smoke Pat owns the Acme account', n + '/pat')).map((r) => [Number(r.id), r.visibility, r.trust_tier])).toEqual([[pat, 'private', 'unknown']]);
    expect(await read('Smoke Sam owns the Beta account', n + '/sam')).toEqual([]);
    expect((await read('Smoke unattached claim', null)).map((r) => Number(r.id))).toEqual([loose]);
    expect(await read('Smoke Pat owns the Acme account', n + '/sam')).toEqual([]);
    expect(await read('Smoke Pat owns the Acme account', n + '/pat', 'unknown')).toEqual([]);
    expect(await read('Smoke Pat owns the Acme account', n + '/pat', 'user_confirmed')).toEqual([]);
    expect(await read('Smoke expired claim', n + '/pat')).toEqual([]);
    await engine.expireFact(world);
    expect((await read('Smoke Sam owns the Beta account', n + '/sam')).map((r) => r.visibility)).toEqual(['private']);
  },
// end smoke: listRestatedPrivateCopies
// smoke: listRetainedVersionBodies
  listRetainedVersionBodies: async () => {
    // The page's versions whose body is stored inline, newest first and capped by the limit; a page with no version and an unknown page read nothing.
    const slug = 'smoke/listretainedversionbodies/p';
    const page = await engine.putPage(slug, { type: 'note', title: 'P', compiled_truth: 'Smoke retained v1.' });
    const pageId = Number(page.id);
    expect(await engine.listRetainedVersionBodies(pageId, 10)).toEqual([]);
    await engine.createVersion(slug);
    await engine.putPage(slug, { type: 'note', title: 'P', compiled_truth: 'Smoke retained v2.' });
    await engine.createVersion(slug);
    const all = await engine.listRetainedVersionBodies(pageId, 50);
    expect(all.map((v) => v.compiled_truth)).toEqual(['Smoke retained v2.', 'Smoke retained v1.']);
    expect(all[0].id).toBeGreaterThan(all[1].id);
    expect((await engine.listRetainedVersionBodies(pageId, 1)).map((v) => v.compiled_truth)).toEqual(['Smoke retained v2.']);
    expect(await engine.listRetainedVersionBodies(pageId + 30000, 10)).toEqual([]);
  },
// end smoke: listRetainedVersionBodies
// smoke: listRetiredFenceItems
  listRetiredFenceItems: async () => {
    // The retired fence items of the sources' fact and take fence generations (kind, source, page slug, retired_at, preimage) for pages whose generation is not held and carries no proof, optionally narrowed to one page; held and proven generations, kept items and other source ids are left out.
    const p = 'smoke/listretiredfenceitems/';
    const made: number[] = [];
    const generation = async (kind: string, slug: string, state: string, completeness: Record<string, unknown>, items: Array<{ key: string; action: string; preimage: Record<string, unknown> | null }>) => {
      const [g] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO derived_generations (source_id, kind, owner_key, generation, state, operation_id, completeness, item_set_hash)
         VALUES ('default', $1, $2, 1, $3, 'smoke-listretiredfenceitems', $4::jsonb, $5) RETURNING id`, [kind, 'page:' + slug, state, JSON.stringify(completeness), 'f'.repeat(64)]);
      made.push(Number(g.id));
      for (const it of items) {
        await engine.executeRaw(`INSERT INTO derived_generation_items (generation_id, item_key, identity_hash, action, preimage) VALUES ($1, $2, $3, $4, $5::jsonb)`,
          [g.id, it.key, 'a'.repeat(64), it.action, it.preimage === null ? null : JSON.stringify(it.preimage)]);
      }
    };
    try {
      await generation('fact_fence', p + 'facts', 'live', {}, [{ key: 'fact:2', action: 'retired', preimage: { id: 2, fact: 'smoke b' } }, { key: 'fact:1', action: 'retired', preimage: { id: 1, fact: 'smoke a' } }, { key: 'fact:3', action: 'kept', preimage: { id: 3 } }, { key: 'fact:4', action: 'retired', preimage: null }]);
      await generation('take_fence', p + 'takes', 'superseded', { proof: '' }, [{ key: 'take:1', action: 'retired', preimage: { claim: 'smoke take' } }]);
      await generation('fact_fence', p + 'held', 'held', {}, [{ key: 'fact:9', action: 'retired', preimage: { id: 9 } }]);
      await generation('fact_fence', p + 'proven', 'live', { proof: 'sha' }, [{ key: 'fact:8', action: 'retired', preimage: { id: 8 } }]);
      await generation('other_fence', p + 'other', 'live', {}, [{ key: 'fact:7', action: 'retired', preimage: { id: 7 } }]);
      const mine = async (sources: string[], only: { source_id: string; slug: string } | null = null) => (await engine.listRetiredFenceItems(sources, only)).filter((r) => r.slug.startsWith(p));
      const rows = await mine(['default']);
      expect(rows.map((r) => [r.kind, r.source_id, r.slug, r.preimage])).toEqual([
        ['fact_fence', 'default', p + 'facts', { id: 1, fact: 'smoke a' }], ['fact_fence', 'default', p + 'facts', { id: 2, fact: 'smoke b' }], ['take_fence', 'default', p + 'takes', { claim: 'smoke take' }],
      ]);
      expect(typeof rows[0].retired_at).toBe('string');
      expect((await mine(['default'], { source_id: 'default', slug: p + 'takes' })).map((r) => r.kind)).toEqual(['take_fence']);
      expect(await mine(['default'], { source_id: 'default', slug: p + 'held' })).toEqual([]);
      expect(await mine(['default'], { source_id: 'other', slug: p + 'facts' })).toEqual([]);
      expect(await mine(['no-such-source'])).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM derived_generation_items WHERE generation_id = ANY($1::bigint[])', [made]);
      await engine.executeRaw('DELETE FROM derived_generations WHERE id = ANY($1::bigint[])', [made]);
    }
  },
// end smoke: listRetiredFenceItems
// smoke: listSegmentedLabelPages
  listSegmentedLabelPages: async () => {
    // The segmented live pages with active segment-extractor facts that no stamped audit row decided, with the fact count, in page order; an inline page, a stamped page and another source id are left out.
    const p = 'smoke/listsegmentedlabelpages/';
    const args = { segmentSource: 'cli:extract-conversation-facts:smoke-listsegmentedlabelpages', terminalSource: 'audit:smoke-lsl-terminal', nonExtractableSource: 'audit:smoke-lsl-nonextractable' };
    const pages = new Map<string, number>();
    for (const n of ['open', 'stamped', 'inline']) pages.set(n, Number((await engine.putPage(p + n, { type: 'note', title: n, compiled_truth: 'body' })).id));
    const segment = (n: string) => engine.executeRaw(`UPDATE pages SET body_storage = 'segmented', compiled_truth = NULL, timeline = NULL, body_bytes = 0 WHERE id = $1`, [pages.get(n)]);
    await segment('open');
    await segment('stamped');
    const mk = (page: string, text: string, n: number, source = args.segmentSource, extra: Record<string, unknown> = {}) => ({ fact: text, entity_slug: null, kind: 'fact' as const, visibility: 'private' as const, source, row_num: n, source_markdown_slug: page, embedding: null, ...extra });
    try {
      const { ids } = await engine.insertFacts([
        mk(p + 'open', 'smoke segmented one', 1), mk(p + 'open', 'smoke segmented two', 2), mk(p + 'open', 'smoke segmented expired', 3),
        mk(p + 'stamped', 'smoke segmented stamped', 1), mk(p + 'stamped', 'smoke segmented stamp', 2, args.nonExtractableSource, { context: 'extractor_version=2' }),
        mk(p + 'inline', 'smoke segmented inline page', 1),
      ], { source_id: 'default' });
      await engine.expireFact(ids[2]);
      const mine = async (sources: string[]) => (await engine.listSegmentedLabelPages(sources, args)).filter((r) => r.slug.startsWith(p));
      expect(await mine(['default'])).toEqual([{ source_id: 'default', slug: p + 'open', n: 2 }]);
      expect(await mine(['no-such-source'])).toEqual([]);
      await engine.expireFact(ids[0]);
      await engine.expireFact(ids[1]);
      expect(await mine(['default'])).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM pages WHERE id = ANY($1::int[])', [[...pages.values()]]);
    }
  },
// end smoke: listSegmentedLabelPages
// smoke: listSessionFactTwins
  listSessionFactTwins: async () => {
    // Per fact id: whether an owner twin exists outside the capture lanes, and the sessions of its capture-lane twins.
    const LANE = 'hook:agent-session';
    const ent = 'smoke/listsessionfacttwins/e';
    const add = async (text: string, session: string | null, extra: Record<string, unknown> = {}) => {
      const out = await engine.insertFact({ fact: text, entity_slug: ent, visibility: 'private', source: LANE, embedding: null, ...(session === null ? {} : { source_session: session }), ...extra } as Parameters<PGLiteEngine['insertFact']>[0], { source_id: 'default' });
      return Number(out.id);
    };
    const a = await add('Smoke Alice moved to Paris', 's2');
    await add('smoke  ALICE moved to paris', 's1');
    const c = await add('Smoke Alice moved to Paris', null);
    await add('Smoke Alice moved to Paris', 's1', { attributed_to: 'assistant' });
    await add('Smoke Alice moved to Paris', 'owner', { source: 'mcp:remember', visibility: 'world' });
    const lone = await add('Smoke only one', 's3');
    const view = (rows: Awaited<ReturnType<PGLiteEngine['listSessionFactTwins']>>) => rows.map((r) => ({ id: Number(r.id), owner_twin: r.owner_twin, twin_sessions: [...(r.twin_sessions ?? [])].sort() }));
    const rows = view(await engine.listSessionFactTwins([lone, c, a, a, 999_999_999], [LANE, 'hook:agent-session-raw']));
    expect(rows.map((r) => r.id)).toEqual([a, c, lone]);
    expect(rows.map((r) => r.owner_twin)).toEqual([true, true, false]);
    expect(rows.map((r) => r.twin_sessions)).toEqual([['', 's1'], ['s1', 's2'], []]);
    expect(view(await engine.listSessionFactTwins([a], []))).toEqual([{ id: a, owner_twin: true, twin_sessions: [] }]);
    expect(await engine.listSessionFactTwins([], [LANE])).toEqual([]);
  },
// end smoke: listSessionFactTwins
// smoke: listSourceOAuthClients
  listSourceOAuthClients: async () => {
    // The OAuth clients that name a source, revoked ones included and flagged, by client id in byte order (upper case first); another source's client and an unknown source give none.
    const id = 'smoke-listsourceoauthclients';
    const other = id + '-other';
    const clients = ['zed', 'amy', 'Max', 'bob'].map((c) => `${id}-${c}-app`);
    try {
      for (const s of [id, other]) await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ($1, $1, '{}'::jsonb)`, [s]);
      await engine.insertOauthClient({ client_id: clients[0], client_name: 'Zed', source_id: id });
      await engine.insertOauthClient({ client_id: clients[1], client_name: 'Amy', source_id: id, deleted_at: new Date('2026-01-01T00:00:00Z') });
      await engine.insertOauthClient({ client_id: clients[2], client_name: 'Max', source_id: id });
      await engine.insertOauthClient({ client_id: clients[3], client_name: 'Bob', source_id: other });
      expect(await engine.listSourceOAuthClients(id)).toEqual([
        { client_id: clients[1], client_name: 'Amy', deleted: true },
        { client_id: clients[2], client_name: 'Max', deleted: false },
        { client_id: clients[0], client_name: 'Zed', deleted: false },
      ].sort((a, b) => (a.client_id < b.client_id ? -1 : 1)));
      expect(await engine.listSourceOAuthClients(other)).toEqual([{ client_id: clients[3], client_name: 'Bob', deleted: false }]);
      expect(await engine.listSourceOAuthClients(id + '-missing')).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM oauth_clients WHERE client_id = ANY($1::text[])`, [clients]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = ANY($1::text[])`, [[id, other]]);
    }
  },
// end smoke: listSourceOAuthClients
// smoke: listSplitFactsPages
  listSplitFactsPages: async () => {
    // The live pages of the sources that hold a facts fence in both the compiled truth and the timeline, as inline and segmented lists; a page with the fence in one section only is left out.
    const p = 'smoke/listsplitfactspages/';
    const fence = '<!--- gbrain:facts:begin -->\n| # | claim |\n<!--- gbrain:facts:end -->';
    await engine.putPage(p + 'both', { type: 'note', title: 'Both', compiled_truth: `Body.\n${fence}`, timeline: `- 2026-01-02: Entry.\n${fence}` });
    await engine.putPage(p + 'truth-only', { type: 'note', title: 'Truth', compiled_truth: `Body.\n${fence}`, timeline: '- 2026-01-02: Entry.' });
    await engine.putPage(p + 'timeline-only', { type: 'note', title: 'Timeline', compiled_truth: 'Body.', timeline: `- 2026-01-02: Entry.\n${fence}` });
    const mine = async (sources: string[]) => {
      const r = await engine.listSplitFactsPages(sources);
      return { inline: r.inline.filter((x) => x.slug.startsWith(p)).map((x) => [x.source_id, x.slug]), segmented: r.segmented.filter((x) => x.slug.startsWith(p)) };
    };
    expect(await mine(['default'])).toEqual({ inline: [['default', p + 'both']], segmented: [] });
    expect(await mine(['no-such-source'])).toEqual({ inline: [], segmented: [] });
    await engine.softDeletePage(p + 'both');
    expect((await mine(['default'])).inline).toEqual([]);
    // A segmented page counts when the live manifest of both its truth and timeline regions carries a facts fence; one region alone does not.
    const seg = async (name: string, regions: string[]) => {
      const page = await engine.putPage(p + name, { type: 'note', title: name, compiled_truth: 'Body.', timeline: '- 2026-01-02: Entry.' });
      await engine.executeRaw(`UPDATE pages SET body_storage = 'segmented', compiled_truth = NULL, timeline = NULL, body_bytes = 0 WHERE id = $1`, [Number(page.id)]);
      for (const [i, region] of regions.entries()) {
        await engine.executeRaw(
          `INSERT INTO page_segment_texts (source_id, sha256, byte_len, line_count, body) VALUES ('default', sha256(convert_to($1, 'UTF8')), octet_length($1), 1, convert_to($1, 'UTF8')) ON CONFLICT DO NOTHING`, [p + name + i]);
        await engine.executeRaw(
          `INSERT INTO page_body_manifest (page_id, occurrence_id, gen_from, seq, region, source_id, sha256, byte_start, byte_len, line_start, line_count, cut_kind, entry_state, protected_regions, static_proj_bytes, static_proj_lines, hash_state)
           VALUES ($1, $2::bigint, 1, $2::int, $3, 'default', sha256(convert_to($4, 'UTF8')), 0, 1, 0, 1, 'eof', '{}'::jsonb, '[{"kind":"facts"}]'::jsonb, 0, 0, 'x'::bytea)`, [Number(page.id), i + 1, region, p + name + i]);
      }
      return Number(page.id);
    };
    const ids: number[] = [];
    try {
      ids.push(await seg('seg-both', ['truth', 'timeline']), await seg('seg-truth', ['truth']));
      const found = await mine(['default']);
      expect(found.segmented).toEqual([{ source_id: 'default', slug: p + 'seg-both' }]);
      expect(found.inline).toEqual([]);
      expect((await mine(['no-such-source'])).segmented).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM pages WHERE id = ANY($1::int[])', [ids]);
      await engine.executeRaw(`DELETE FROM page_segment_texts WHERE source_id = 'default' AND sha256 = ANY(ARRAY[sha256(convert_to($1, 'UTF8')), sha256(convert_to($2, 'UTF8')), sha256(convert_to($3, 'UTF8'))])`, [p + 'seg-both0', p + 'seg-both1', p + 'seg-truth0']);
    }
  },
// end smoke: listSplitFactsPages
// smoke: listStaleFactEmbeddingBatch
  listStaleFactEmbeddingBatch: async () => {
    // The stale embeddable facts of a source in an id window (after the first id, up to the last), by id and at most the limit, each with its text and a version token; an empty window, an expired fact and another source give none.
    const model = (await engine.getConfig('embedding_model'))!;
    const dims = Number((await engine.getConfig('embedding_dimensions'))!);
    const scan = { sourceId: 'default', model, dims };
    const mk = async (text: string) => Number((await engine.insertFact({ fact: text, entity_slug: null, source: 'cli:smoke-liststalefactembeddingbatch', embedding: null }, { source_id: 'default' })).id);
    const a = await mk('smoke batch one');
    const b = await mk('smoke batch two');
    const gone = await mk('smoke batch expired');
    const c = await mk('smoke batch three');
    await engine.expireFact(gone);
    const last = String(c);
    const window = await engine.listStaleFactEmbeddingBatch({ ...scan, afterId: String(a - 1), lastId: last, limit: 10 });
    expect(window.map((r) => [Number(r.id), r.fact])).toEqual([[a, 'smoke batch one'], [b, 'smoke batch two'], [c, 'smoke batch three']]);
    expect(window.every((r) => /^\d+$/.test(r.version))).toBe(true);
    const page = await engine.listStaleFactEmbeddingBatch({ ...scan, afterId: String(a), lastId: last, limit: 1 });
    expect(page.map((r) => Number(r.id))).toEqual([b]);
    expect(await engine.listStaleFactEmbeddingBatch({ ...scan, afterId: last, lastId: last, limit: 10 })).toEqual([]);
    expect(await engine.listStaleFactEmbeddingBatch({ ...scan, afterId: String(a - 1), lastId: String(a), limit: 10 })).toHaveLength(1);
    expect(await engine.listStaleFactEmbeddingBatch({ ...scan, sourceId: 'smoke-liststalefactembeddingbatch-none', afterId: String(a - 1), lastId: last, limit: 10 })).toEqual([]);
  },
// end smoke: listStaleFactEmbeddingBatch
// smoke: listTakeHorizons
  listTakeHorizons: async () => {
    // Horizons of the asked take ids (null asks every take), by take id, each with its take's claim now.
    const page = await engine.putPage('smoke/listtakehorizons/p', { type: 'note', title: 'P', compiled_truth: 'body' });
    await engine.addTakesBatch([
      { page_id: Number(page.id), row_num: 1, claim: 'Smoke list one by 2027', kind: 'bet', holder: 'alice-example', weight: 0.6, since_date: '2023-02-01' },
      { page_id: Number(page.id), row_num: 2, claim: 'Smoke list two by 2028', kind: 'bet', holder: 'alice-example', weight: 0.6, since_date: '2023-02-01' },
      { page_id: Number(page.id), row_num: 3, claim: 'Smoke list three has none', kind: 'bet', holder: 'alice-example', weight: 0.6, since_date: '2023-02-01' },
    ]);
    const [one, two, three] = [(await engine.findTakeId(Number(page.id), 1))!, (await engine.findTakeId(Number(page.id), 2))!, (await engine.findTakeId(Number(page.id), 3))!];
    await engine.upsertTakeHorizon({ takeId: two, claimSha256: 'bb', horizonDate: '2028-12-31', basis: 'stated_relative' });
    await engine.upsertTakeHorizon({ takeId: one, claimSha256: 'aa', horizonDate: '2027-12-31', basis: 'owner' });
    const some = await engine.listTakeHorizons([two, three, one, 999_999_999]);
    expect(some.map((h) => [h.take_id, h.horizon_date, h.basis, h.claim_sha256, h.claim])).toEqual([
      [one, '2027-12-31', 'owner', 'aa', 'Smoke list one by 2027'],
      [two, '2028-12-31', 'stated_relative', 'bb', 'Smoke list two by 2028'],
    ]);
    expect(await engine.listTakeHorizons([])).toEqual([]);
    const every = await engine.listTakeHorizons(null);
    expect(every.map((h) => h.take_id).filter((id) => id === one || id === two || id === three)).toEqual([one, two]);
  },
// end smoke: listTakeHorizons
// smoke: listTakePointers
  listTakePointers: async () => {
    // The row number and stored superseded_by of every take on the page; a page with no takes lists none.
    const page = await engine.putPage('smoke/listtakepointers/p', { type: 'note', title: 'P', compiled_truth: 'body' });
    const empty = await engine.putPage('smoke/listtakepointers/empty', { type: 'note', title: 'E', compiled_truth: 'body' });
    await engine.addTakesBatch([1, 2, 3].map((n) => ({ page_id: Number(page.id), row_num: n, claim: `Smoke pointer ${n}`, kind: 'take' as const, holder: 'world', weight: 0.5 })));
    const rows = (await engine.listTakePointers(Number(page.id))).sort((a, b) => a.row_num - b.row_num);
    expect(rows).toEqual([{ row_num: 1, superseded_by: null }, { row_num: 2, superseded_by: null }, { row_num: 3, superseded_by: null }]);
    await engine.setTakeSupersededBy(Number(page.id), 1, 2);
    expect((await engine.listTakePointers(Number(page.id))).sort((a, b) => a.row_num - b.row_num).map((r) => r.superseded_by)).toEqual([2, null, null]);
    expect(await engine.listTakePointers(Number(empty.id))).toEqual([]);
  },
// end smoke: listTakePointers
// smoke: listTakeRowNums
  listTakeRowNums: async () => {
    // The row number of every take of a page, ascending; a page with none, another page and an unknown page read nothing.
    const a = await engine.putPage('smoke/listtakerownums/a', { type: 'note', title: 'A', compiled_truth: 'body' });
    const b = await engine.putPage('smoke/listtakerownums/b', { type: 'note', title: 'B', compiled_truth: 'body' });
    expect(await engine.listTakeRowNums(Number(a.id))).toEqual([]);
    await engine.addTakesBatch([4, 1, 7].map((n) => ({ page_id: Number(a.id), row_num: n, claim: `Smoke row ${n}`, kind: 'take' as const, holder: 'world', weight: 0.5 })));
    await engine.addTakesBatch([{ page_id: Number(b.id), row_num: 2, claim: 'Smoke other page row', kind: 'take', holder: 'world', weight: 0.5 }]);
    expect(await engine.listTakeRowNums(Number(a.id))).toEqual([1, 4, 7]);
    expect(await engine.listTakeRowNums(Number(b.id))).toEqual([2]);
    expect(await engine.listTakeRowNums(Number(a.id) + 30000)).toEqual([]);
  },
// end smoke: listTakeRowNums
// smoke: listTakeSupersedeReceipts
  listTakeSupersedeReceipts: async () => {
    // The old_row/new_row outcome text of the committed takes_supersede requests of the page (or, with no page recorded, of its slug); queued and other-page requests are left out.
    const slug = 'smoke/listtakesupersedereceipts/p';
    const page = await engine.putPage(slug, { type: 'note', title: 'P', compiled_truth: 'body' });
    const pageId = Number(page.id);
    const req = (pid: number | null, s: string, state: string, outcome: string) => engine.executeRaw(
      `INSERT INTO persistence_requests (principal_kind, principal_id, request_id, operation, source_id, source_incarnation, page_id, slug, digest, authority, intent_bytes, terminal_reservation, state, outcome)
       VALUES ('local_cli', 'smoke', gen_random_uuid(), 'takes_supersede', 'default', gen_random_uuid(), $1, $2, 'smoke-digest', '{}'::jsonb, 2, 0, $3, $4::jsonb)`, [pid, s, state, outcome]);
    expect(await engine.listTakeSupersedeReceipts('default', pageId, slug)).toEqual([]);
    await req(pageId, slug, 'committed', '{"old_row":"1","new_row":"2"}');
    await req(null, slug, 'committed', '{"old_row":"2","new_row":"3"}');
    await req(pageId, slug, 'queued', '{"old_row":"7","new_row":"8"}');
    await req(pageId + 30000, 'smoke/listtakesupersedereceipts/other', 'committed', '{"old_row":"5","new_row":"6"}');
    const rows = (await engine.listTakeSupersedeReceipts('default', pageId, slug)).sort((a, b) => String(a.old_row).localeCompare(String(b.old_row)));
    expect(rows).toEqual([{ old_row: '1', new_row: '2' }, { old_row: '2', new_row: '3' }]);
    expect(await engine.listTakeSupersedeReceipts('no-such-source', pageId, slug)).toEqual([]);
  },
// end smoke: listTakeSupersedeReceipts
// smoke: listTimelineMarkupRows
  listTimelineMarkupRows: async () => {
    // The non-event timeline rows on live pages whose summary, source or detail carries HTML comment markup, by page then row id; a query by page id or by sources after a page id, with clean rows, event rows and soft-deleted pages left out.
    const p = 'smoke/listtimelinemarkuprows/';
    const a = await engine.putPage(p + 'a', { type: 'note', title: 'A', compiled_truth: 'Body.' });
    const b = await engine.putPage(p + 'b', { type: 'note', title: 'B', compiled_truth: 'Body.' });
    const gone = await engine.putPage(p + 'gone', { type: 'note', title: 'G', compiled_truth: 'Body.' });
    const add = async (page: { id: number | string }, date: string, source: string, summary: string, detail: string) => (await engine.executeRaw<{ id: number }>(
      `INSERT INTO timeline_entries (page_id, date, source, summary, detail) VALUES ($1, $2::date, $3, $4, $5) RETURNING id`, [Number(page.id), date, source, summary, detail]))[0].id;
    const r1 = await add(a, '2026-01-02', 'src', 'Summary <!-- hidden -->', 'detail');
    const r2 = await add(a, '2026-01-03', 'src <!--', 'Second', '');
    await add(a, '2026-01-04', 'src', 'Clean', 'clean detail');
    const r4 = await add(b, '2026-02-01', 'src', 'Third', 'detail -->');
    await add(gone, '2026-03-01', 'src', 'Gone <!-- x -->', '');
    await engine.softDeletePage(p + 'gone');
    const byPage = await engine.listTimelineMarkupRows({ pageId: Number(a.id) });
    expect(byPage.map((r) => [Number(r.id), r.slug, r.date, r.body_storage])).toEqual([[Number(r1), p + 'a', '2026-01-02', 'inline'], [Number(r2), p + 'a', '2026-01-03', 'inline']]);
    expect(byPage[0]).toMatchObject({ page_id: Number(a.id), source_id: 'default', source: 'src', summary: 'Summary <!-- hidden -->', detail: 'detail' });
    const scan = async (afterId: number, sources = ['default']) => (await engine.listTimelineMarkupRows({ sourceIds: sources, afterId })).filter((r) => r.slug.startsWith(p)).map((r) => Number(r.id));
    expect(await scan(0)).toEqual([Number(r1), Number(r2), Number(r4)]);
    expect(await scan(Number(a.id))).toEqual([Number(r4)]);
    expect(await scan(0, ['no-such-source'])).toEqual([]);
    expect(await engine.listTimelineMarkupRows({ pageId: Number(gone.id) })).toEqual([]);
  },
// end smoke: listTimelineMarkupRows
// smoke: listUnexpiredFactIds
  listUnexpiredFactIds: async () => {
    // Of the named facts, the ids that are not expired, ascending; an expired fact and an unknown id are left out.
    const add = async (text: string) => (await engine.insertFact({ fact: text, entity_slug: null, source: 'cli:smoke-listunexpiredfactids', embedding: null }, { source_id: 'default' })).id;
    const a = await add('smoke unexpired a');
    const b = await add('smoke unexpired b');
    const c = await add('smoke unexpired c');
    await engine.expireFact(b);
    expect(await engine.listUnexpiredFactIds([c, b, a, c + 30000])).toEqual([a, c]);
    expect(await engine.listUnexpiredFactIds([b])).toEqual([]);
    expect(await engine.listUnexpiredFactIds([])).toEqual([]);
  },
// end smoke: listUnexpiredFactIds
// smoke: listUnverifiedArchivedSourceIds
  listUnverifiedArchivedSourceIds: async () => {
    // The ids of archives whose times are missing or not real (null or before 1970-01-02), by id; a properly timed archive, an expired one and an active source are left out.
    const p = 'smoke-listunverifiedarchivedsourceids-';
    const ids = ['null-times', 'epoch-times', 'half-timed', 'fresh', 'expired', 'active'].map((s) => p + s);
    try {
      for (const id of ids) await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ($1, $1, '{}'::jsonb)`, [id]);
      await engine.executeRaw(`UPDATE sources SET archived = true WHERE id = $1`, [p + 'null-times']);
      await engine.executeRaw(`UPDATE sources SET archived = true, archived_at = to_timestamp(0), archive_expires_at = to_timestamp(0) WHERE id = $1`, [p + 'epoch-times']);
      await engine.executeRaw(`UPDATE sources SET archived = true, archived_at = now() WHERE id = $1`, [p + 'half-timed']);
      await engine.archiveSource(p + 'fresh', 72);
      await engine.executeRaw(`UPDATE sources SET archived = true, archived_at = now() - interval '5 days', archive_expires_at = now() - interval '2 days' WHERE id = $1`, [p + 'expired']);
      const mine = async () => (await engine.listUnverifiedArchivedSourceIds()).filter((id) => id.startsWith(p));
      expect(await mine()).toEqual([p + 'epoch-times', p + 'half-timed', p + 'null-times']);
      await engine.executeRaw(`UPDATE sources SET archived_at = now() - interval '1 day', archive_expires_at = now() + interval '1 day' WHERE id = $1`, [p + 'half-timed']);
      expect(await mine()).toEqual([p + 'epoch-times', p + 'null-times']);
      await engine.executeRaw(`UPDATE sources SET archived = false WHERE id = $1`, [p + 'null-times']);
      expect(await mine()).toEqual([p + 'epoch-times']);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = ANY($1::text[])`, [ids]);
    }
  },
// end smoke: listUnverifiedArchivedSourceIds
// smoke: listUnwithdrawnFacts
  listUnwithdrawnFacts: async () => {
    // The facts a fence generation retired that are now expired database-only rows and that no withdrawal covers, by page then id, with withdrawn, active_duplicate and page flags; a withdrawn fact is flagged, a fact still on the page is flagged as an active duplicate, and a held generation, a fact whose text changed and another kind read nothing.
    const p = 'smoke/listunwithdrawnfacts/';
    const slug = p + 'p';
    const page = await engine.putPage(slug, { type: 'note', title: 'P', compiled_truth: 'body' });
    const made: number[] = [];
    const generation = async (state: string, items: Array<{ id: number; fact: string; visibility: string }>, kind = 'fact_fence') => {
      const [g] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO derived_generations (source_id, kind, owner_key, generation, state, operation_id, completeness, item_set_hash)
         VALUES ('default', $1, $2, $3, $4, 'smoke-listunwithdrawnfacts', '{}'::jsonb, $5) RETURNING id`, [kind, 'page:' + slug, made.length + 1, state, 'e'.repeat(64)]);
      made.push(Number(g.id));
      for (const it of items) {
        await engine.executeRaw(`INSERT INTO derived_generation_items (generation_id, item_key, identity_hash, action, preimage) VALUES ($1, $2, $3, 'retired', $4::jsonb)`,
          [g.id, `fact:${it.id}`, 'a'.repeat(64), JSON.stringify({ id: it.id, fact: it.fact, visibility: it.visibility, row_num: 1, expired_at: null })]);
      }
    };
    const add = async (text: string, visibility: 'private' | 'world' = 'private') => (await engine.insertFact({ fact: text, entity_slug: null, visibility, source: 'cli:smoke-listunwithdrawnfacts', embedding: null }, { source_id: 'default' })).id;
    const plain = await add('smoke unwithdrawn plain');
    const dup = await add('smoke unwithdrawn duplicated');
    const covered = await add('smoke unwithdrawn withdrawn');
    const changed = await add('smoke unwithdrawn changed text');
    const live = await add('smoke unwithdrawn never expired');
    for (const id of [plain, dup, covered, changed]) await engine.expireFact(id);
    await engine.insertFacts([{ fact: 'smoke unwithdrawn duplicated', entity_slug: null, kind: 'fact', visibility: 'private', source: 'cli:smoke-listunwithdrawnfacts', row_num: 1, source_markdown_slug: slug, embedding: null }], { source_id: 'default' });
    expect(await engine.insertFactWithdrawal('default', 'private', 'smoke unwithdrawn withdrawn', '*', null)).toBe(true);
    try {
      await generation('live', [
        { id: plain, fact: 'smoke unwithdrawn plain', visibility: 'private' }, { id: dup, fact: 'smoke unwithdrawn duplicated', visibility: 'private' },
        { id: covered, fact: 'smoke unwithdrawn withdrawn', visibility: 'private' }, { id: changed, fact: 'a different text', visibility: 'private' },
        { id: live, fact: 'smoke unwithdrawn never expired', visibility: 'private' },
      ]);
      const mine = async (sources: string[], only: string | null = null, kind = 'fact_fence') => (await engine.listUnwithdrawnFacts(sources, only, kind)).filter((r) => r.slug.startsWith(p));
      const rows = await mine(['default']);
      expect(rows.map((r) => [Number(r.id), r.withdrawn, r.active_duplicate])).toEqual([[plain, false, false], [dup, false, true], [covered, true, false]]);
      expect(rows[0]).toMatchObject({ source_id: 'default', slug, fact: 'smoke unwithdrawn plain', visibility: 'private', entity_slug: null, superseded: false, page_id: Number(page.id), page_deleted: false });
      expect(rows[0].preimage).toMatchObject({ id: plain, row_num: 1 });
      expect(typeof rows[0].fingerprint).toBe('string');
      expect((await mine(['default'], slug)).length).toBe(3);
      expect(await mine(['default'], p + 'other')).toEqual([]);
      expect(await mine(['default'], null, 'take_fence')).toEqual([]);
      expect(await mine(['no-such-source'])).toEqual([]);
      await engine.executeRaw(`UPDATE derived_generations SET state = 'held' WHERE id = ANY($1::bigint[])`, [made]);
      expect(await mine(['default'])).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM derived_generation_items WHERE generation_id = ANY($1::bigint[])', [made]);
      await engine.executeRaw('DELETE FROM derived_generations WHERE id = ANY($1::bigint[])', [made]);
      await engine.executeRaw(`DELETE FROM facts WHERE source = 'cli:smoke-listunwithdrawnfacts' OR source_markdown_slug LIKE $1`, [p + '%']);
      await engine.executeRaw(`DELETE FROM pages WHERE source_id = 'default' AND slug LIKE $1`, [p + '%']);
      await engine.executeRaw(`DELETE FROM fact_withdrawals WHERE source_id = 'default' AND visibility = 'private' AND subject = '*' AND fact_hash = gbrain_fact_fingerprint('smoke unwithdrawn withdrawn')`);
    }
  },
// end smoke: listUnwithdrawnFacts
// smoke: listVersionsByChangeReason
  listVersionsByChangeReason: async () => {
    // The versions of the source's pages whose change reason is one of the listed texts, by version id, with slug and reason; another reason, another page's version and another source read nothing.
    const slug = 'smoke/listversionsbychangereason/p';
    const reason = 'smoke purged reason text';
    const page = await engine.putPage(slug, { type: 'note', title: 'P', compiled_truth: 'v1' });
    await engine.createVersion(slug);
    await engine.putPage(slug, { type: 'note', title: 'P', compiled_truth: 'v2' });
    await engine.createVersion(slug);
    const versions = (await engine.executeRaw<{ id: number }>('SELECT id FROM page_versions WHERE page_id = $1 ORDER BY id', [Number(page.id)])).map((v) => Number(v.id));
    expect(versions.length).toBe(2);
    expect(await engine.listVersionsByChangeReason('default', [reason])).toEqual([]);
    await engine.executeRaw('UPDATE page_versions SET change_reason = $2 WHERE id = $1', [versions[0], reason]);
    await engine.executeRaw('UPDATE page_versions SET change_reason = $2 WHERE id = $1', [versions[1], 'smoke some other reason']);
    const rows = await engine.listVersionsByChangeReason('default', [reason, 'smoke some other reason']);
    expect(rows.map((r) => [r.id, r.slug, r.reason])).toEqual([[versions[0], slug, reason], [versions[1], slug, 'smoke some other reason']]);
    expect((await engine.listVersionsByChangeReason('default', [reason])).map((r) => r.id)).toEqual([versions[0]]);
    expect(await engine.listVersionsByChangeReason('default', [])).toEqual([]);
    expect(await engine.listVersionsByChangeReason('no-such-source', [reason])).toEqual([]);
  },
// end smoke: listVersionsByChangeReason
// smoke: lockAgentWritebackSetting
  lockAgentWritebackSetting: async () => {
    // Takes the advisory lock serializing one memory setting for the caller's transaction and returns nothing, for any setting name, repeated or not; the transaction's own write still commits.
    const slug = 'smoke/lockagentwritebacksetting/page';
    const out = await engine.transaction(async (tx) => {
      const first = await tx.lockAgentWritebackSetting('smoke.lockagentwritebacksetting');
      const again = await tx.lockAgentWritebackSetting('smoke.lockagentwritebacksetting');
      const other = await tx.lockAgentWritebackSetting('a setting that was never set');
      await tx.putPage(slug, { type: 'note', title: 'Lock setting', compiled_truth: 'written under the lock' });
      return { first, again, other };
    });
    expect(out).toEqual({ first: undefined, again: undefined, other: undefined });
    expect((await engine.getPage(slug))?.title).toBe('Lock setting');
    expect(await engine.lockAgentWritebackSetting('smoke.lockagentwritebacksetting')).toBeUndefined();
  },
// end smoke: lockAgentWritebackSetting
// smoke: lockApprovedFacts
  lockApprovedFacts: async () => {
    // Locks the named facts of the source for the rest of the transaction without changing them, and resolves with nothing for an empty or unknown id list.
    const id = (await engine.insertFact({ fact: 'smoke lock approved fact', entity_slug: null, source: 'cli:smoke-lockapprovedfacts', embedding: null }, { source_id: 'default' })).id;
    const read = async () => (await engine.executeRaw<{ fact: string; live: boolean }>('SELECT fact, expired_at IS NULL AS live FROM facts WHERE id = $1', [id]))[0];
    const before = await read();
    const result = await engine.transaction(async (tx) => {
      const a = await tx.lockApprovedFacts('default', [id]);
      const b = await tx.lockApprovedFacts('default', []);
      const c = await tx.lockApprovedFacts('no-such-source', [id, id + 30000]);
      return [a, b, c];
    });
    expect(result).toEqual([undefined, undefined, undefined]);
    expect(await read()).toEqual(before);
    expect(before).toEqual({ fact: 'smoke lock approved fact', live: true });
  },
// end smoke: lockApprovedFacts
// smoke: lockFactRows
  lockFactRows: async () => {
    // Locks the named facts of the source for the rest of the transaction without changing them; resolves with nothing for an empty list, unknown ids or another source.
    const id = (await engine.insertFact({ fact: 'smoke lock fact row', entity_slug: null, source: 'cli:smoke-lockfactrows', embedding: null }, { source_id: 'default' })).id;
    const read = async () => (await engine.executeRaw<{ fact: string; live: boolean }>('SELECT fact, expired_at IS NULL AS live FROM facts WHERE id = $1', [id]))[0];
    const result = await engine.transaction(async (tx) => [await tx.lockFactRows('default', [id]), await tx.lockFactRows('default', []), await tx.lockFactRows('no-such-source', [id, id + 30000])]);
    expect(result).toEqual([undefined, undefined, undefined]);
    expect(await read()).toEqual({ fact: 'smoke lock fact row', live: true });
  },
// end smoke: lockFactRows
// smoke: lockSourceShared
  lockSourceShared: async () => {
    // Takes a shared row lock on a source for the caller's transaction and returns nothing; an unknown source locks nothing and is no error, and the transaction goes on to commit its write.
    const slug = 'smoke/locksourceshared/page';
    const out = await engine.transaction(async (tx) => {
      const known = await tx.lockSourceShared('default');
      const unknown = await tx.lockSourceShared('smoke-locksourceshared-no-such-source');
      await tx.putPage(slug, { type: 'note', title: 'Lock source shared', compiled_truth: 'written under the lock' });
      return { known, unknown };
    });
    expect(out).toEqual({ known: undefined, unknown: undefined });
    expect((await engine.getPage(slug))?.title).toBe('Lock source shared');
    expect(await engine.lockSourceShared('default')).toBeUndefined();
  },
// end smoke: lockSourceShared
// smoke: moveFactClaimDates
  moveFactClaimDates: async () => {
    // Moves each named active database-only fact still at its previewed valid_from to UTC midnight of its claim day, returning the moved ids; a changed valid_from, an expired fact, a fenced fact and another source do not move.
    const src = 'cli:smoke-movefactclaimdates';
    const add = async (text: string, from: string) => (await engine.insertFact({ fact: text, entity_slug: null, source: src, valid_from: new Date(from), embedding: null }, { source_id: 'default' })).id;
    const moves = await add('smoke move a', '2032-05-06T15:30:00Z');
    const stale = await add('smoke move stale', '2032-05-06T16:00:00Z');
    const expired = await add('smoke move expired', '2032-05-06T17:00:00Z');
    const { ids: [fenced] } = await engine.insertFacts([{ fact: 'smoke move fenced', entity_slug: null, kind: 'fact', visibility: 'private', source: src, valid_from: new Date('2032-05-06T18:00:00Z'), row_num: 1, source_markdown_slug: 'smoke/movefactclaimdates/p', embedding: null }], { source_id: 'default' });
    await engine.expireFact(expired);
    const from = async (id: number) => (await engine.executeRaw<{ v: string }>(`SELECT to_char(valid_from AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS v FROM facts WHERE id = $1`, [id]))[0].v;
    const row = async (id: number, date: string, valid_from?: string) => ({ id, date, valid_from: valid_from ?? (await from(id)) });
    const asked = [await row(moves, '2032-05-04'), await row(stale, '2032-05-04', '2032-05-06T16:01:00Z'), await row(expired, '2032-05-04'), await row(fenced, '2032-05-04')];
    expect(await engine.moveFactClaimDates('no-such-source', asked)).toEqual([]);
    expect(await engine.moveFactClaimDates('default', asked)).toEqual([moves]);
    expect(await from(moves)).toBe('2032-05-04T00:00:00Z');
    expect([await from(stale), await from(expired), await from(fenced)]).toEqual(['2032-05-06T16:00:00Z', '2032-05-06T17:00:00Z', '2032-05-06T18:00:00Z']);
    expect(await engine.moveFactClaimDates('default', asked)).toEqual([]);
    expect(await engine.moveFactClaimDates('default', [])).toEqual([]);
  },
// end smoke: moveFactClaimDates
// smoke: pruneHoldingPageVersions
  pruneHoldingPageVersions: async () => {
    // Keeps a page's newest five inline versions, deletes the older ones (answering how many), marks the page as having a history gap; a page within the limit, a repeat and an unknown page prune nothing.
    const slug = 'smoke/pruneholdingpageversions/held';
    await engine.putPage(slug, { type: 'note', title: 'Held', compiled_truth: 'Held body.', timeline: '' });
    const labels = new Map<string, string>();
    for (let i = 1; i <= 8; i++) labels.set(String((await engine.createVersion(slug)).id), `v${i}`);
    const pageId = Number((await engine.getPage(slug))!.id);
    const kept = async () => (await engine.getVersions(slug, { includeBody: false })).map((v) => labels.get(String(v.id)) ?? 'unlabelled');
    const gap = async () => (await engine.executeRaw<{ gap: boolean }>(`SELECT version_history_gap_at IS NOT NULL AS gap FROM pages WHERE id = $1`, [pageId]))[0].gap;
    expect(await kept()).toHaveLength(8);
    expect(await gap()).toBe(false);
    expect(await engine.pruneHoldingPageVersions(pageId)).toBe(3);
    expect(await kept()).toEqual(['v8', 'v7', 'v6', 'v5', 'v4']);
    expect(await gap()).toBe(true);
    expect(await engine.pruneHoldingPageVersions(pageId)).toBe(0);
    expect(await engine.pruneHoldingPageVersions(2_000_000_000)).toBe(0);
    const few = 'smoke/pruneholdingpageversions/few';
    await engine.putPage(few, { type: 'note', title: 'Few', compiled_truth: 'Few.', timeline: '' });
    await engine.createVersion(few);
    expect(await engine.pruneHoldingPageVersions(Number((await engine.getPage(few))!.id))).toBe(0);
    expect(await engine.getVersions(few)).toHaveLength(1);
  },
// end smoke: pruneHoldingPageVersions
// smoke: readArchivedVersionBody
  readArchivedVersionBody: async () => {
    // The newest version of a page that a given request archived (id and inline body columns); null for another request id, another page or no version.
    const slug = 'smoke/readarchivedversionbody/p';
    const page = await engine.putPage(slug, { type: 'note', title: 'P', compiled_truth: 'Smoke archived v1.', timeline: '- 2026-01-02: One.' });
    const pageId = Number(page.id);
    const receipt = '00000000-0000-4000-8000-0000000b1201';
    expect(await engine.readArchivedVersionBody(pageId, receipt)).toBeNull();
    await engine.createVersion(slug);
    await engine.putPage(slug, { type: 'note', title: 'P', compiled_truth: 'Smoke archived v2.' });
    await engine.createVersion(slug);
    const versions = (await engine.executeRaw<{ id: number }>('SELECT id FROM page_versions WHERE page_id = $1 ORDER BY id', [pageId])).map((v) => Number(v.id));
    await engine.executeRaw('UPDATE page_versions SET archived_write_request_id = $2::uuid WHERE id = $1', [versions[0], receipt]);
    expect(await engine.readArchivedVersionBody(pageId, receipt)).toEqual({ id: versions[0], body_storage: 'inline', compiled_truth: 'Smoke archived v1.', timeline: '- 2026-01-02: One.' });
    await engine.executeRaw('UPDATE page_versions SET archived_write_request_id = $2::uuid WHERE id = $1', [versions[1], receipt]);
    expect((await engine.readArchivedVersionBody(pageId, receipt))!.compiled_truth).toBe('Smoke archived v2.');
    expect(await engine.readArchivedVersionBody(pageId, '00000000-0000-4000-8000-0000000b1202')).toBeNull();
    expect(await engine.readArchivedVersionBody(pageId + 30000, receipt)).toBeNull();
  },
// end smoke: readArchivedVersionBody
// smoke: readClaimWithdrawal
  readClaimWithdrawal: async () => {
    // The withdrawal a save of a forgotten claim meets: the most specific subject first, then the newest; a remote caller is told hidden when every withdrawn row sits on a private page, but sees its own page's withdrawal, and a never-forgotten claim or another source gives no row.
    const n = 'smoke/readclaimwithdrawal';
    const own = n + '/own';
    await engine.putPage(own, { type: 'note', title: 'Own', compiled_truth: 'x', frontmatter: { readable_by: ['smoke-readclaimwithdrawal'] } });
    await engine.putPage(n + '/hidden', { type: 'note', title: 'Hidden', compiled_truth: 'x', frontmatter: { visibility: 'private' } });
    const fence = (fact: string, page: string, row: number, visibility: 'world' | 'private', entity: string | null = n + '/a') =>
      ({ fact, entity_slug: entity, kind: 'fact' as const, visibility, source: 'fence', row_num: row, source_markdown_slug: page, embedding: null });
    await engine.insertFacts([
      fence('Smoke claim open', n + '/open', 1, 'world'), fence('Smoke claim hidden', n + '/hidden', 1, 'private'), fence('Smoke claim own', own, 1, 'private', null),
    ], { source_id: 'default' });
    const claims = ['Smoke claim open', 'Smoke claim hidden', 'Smoke claim own', 'Smoke claim unbacked'];
    try {
      const rows: Array<[string, string, string, string]> = [
        ['world', 'Smoke claim open', '*', '2026-06-01T00:00:00Z'], ['world', 'Smoke claim open', n + '/a', '2026-06-02T00:00:00Z'],
        ['private', 'Smoke claim hidden', '*', '2026-06-03T00:00:00Z'], ['private', 'Smoke claim own', own, '2026-06-04T00:00:00Z'],
        ['private', 'Smoke claim own', '*', '2026-06-05T00:00:00Z'], ['world', 'Smoke claim unbacked', n + '/z', '2026-06-06T00:00:00Z'],
      ];
      for (const [visibility, fact, subject, at] of rows) {
        expect(await engine.insertFactWithdrawal('default', visibility, fact, subject, at)).toBe(true);
        // `expireFactsByWithdrawal` is scheduled later than this cut. Reproduce the fixture's matching expiry directly,
        // so readClaimWithdrawal's private-backing branch still observes a withdrawn fact without calling that later API.
        await engine.executeRaw(`UPDATE facts SET expired_at = now(), valid_until = LEAST(COALESCE(valid_until, now()), now()) WHERE source_id = $1 AND visibility = $2 AND fact = $3 AND expired_at IS NULL`, ['default', visibility, fact]);
      }
      const ask = async (visibility: string, fact: string, entitySlug: string | null, ownPage: string | null, excludePrivate?: boolean, sourceId = 'default') => {
        const got = await engine.readClaimWithdrawal({ sourceId, visibility, fact, entitySlug, ownPage, excludePrivate });
        return { hidden: got.hidden, row: got.row && { subject: got.row.subject, visibility: got.row.visibility, at: new Date(got.row.withdrawn_at).toISOString() } };
      };
      const row = (subject: string, visibility: 'private' | 'world', day: string) => ({ hidden: false, row: { subject, visibility, at: `2026-06-${day}T00:00:00.000Z` } });
      expect(await ask('world', 'Smoke claim open', n + '/a', null)).toEqual(row(n + '/a', 'world', '02'));
      expect(await ask('world', 'Smoke claim open', n + '/a', null, true)).toEqual(row(n + '/a', 'world', '02'));
      expect(await ask('world', 'Smoke claim open', null, null)).toEqual(row('*', 'world', '01'));
      expect(await ask('private', 'Smoke claim hidden', n + '/a', null)).toEqual(row('*', 'private', '03'));
      expect(await ask('private', 'Smoke claim hidden', n + '/a', null, true)).toEqual({ hidden: true, row: null });
      expect(await ask('private', 'Smoke claim own', null, null)).toEqual(row('*', 'private', '05'));
      expect(await ask('private', 'Smoke claim own', null, own)).toEqual(row(own, 'private', '04'));
      expect(await ask('private', 'Smoke claim own', null, null, true)).toEqual({ hidden: true, row: null });
      expect(await ask('private', 'Smoke claim own', null, own, true)).toEqual(row(own, 'private', '04'));
      expect(await ask('world', 'Smoke claim unbacked', n + '/z', null, true)).toEqual(row(n + '/z', 'world', '06'));
      expect(await ask('world', 'Smoke claim unbacked', null, null)).toEqual({ hidden: false, row: null });
      expect(await ask('world', 'Smoke claim never forgotten', n + '/a', null)).toEqual({ hidden: false, row: null });
      expect(await ask('world', 'Smoke claim open', n + '/a', null, false, 'smoke-readclaimwithdrawal-other')).toEqual({ hidden: false, row: null });
    } finally {
      await engine.executeRaw(`DELETE FROM fact_withdrawals WHERE fact_hash IN (SELECT gbrain_fact_fingerprint(t) FROM unnest($1::text[]) t UNION SELECT gbrain_fact_fingerprint_v1(t) FROM unnest($1::text[]) t UNION SELECT gbrain_fact_fingerprint_v2(t) FROM unnest($1::text[]) t)`, [claims]);
    }
  },
// end smoke: readClaimWithdrawal
// smoke: readConfigForUpdate
  readConfigForUpdate: async () => {
    // The config value under a key, read inside a transaction with the row locked; null when the key has no row.
    const key = 'smoke.readconfigforupdate.key';
    try {
      await engine.setConfig(key, 'v1');
      const seen = await engine.transaction(async (tx) => [await tx.readConfigForUpdate(key), await tx.readConfigForUpdate(key + '.none')]);
      expect(seen).toEqual(['v1', null]);
      await engine.setConfig(key, 'v2');
      expect(await engine.transaction(async (tx) => tx.readConfigForUpdate(key))).toBe('v2');
    } finally {
      await engine.executeRaw('DELETE FROM config WHERE key = $1', [key]);
    }
    expect(await engine.getConfig(key)).toBeNull();
  },
// end smoke: readConfigForUpdate
// smoke: readContentReceiptBinding
  readContentReceiptBinding: async () => {
    // A source's content receipt joined to its worktree owner binding (incarnation, brain id, receipt key and value, owner host, manifest, worktree root, relative path); null when the source has no receipt or binding.
    const id = 'smoke-readcontentreceiptbinding';
    const del = async () => {
      await engine.executeRaw('DELETE FROM config WHERE key LIKE $1', [`shared_skills.content.v1.${id}.%`]);
      await engine.executeRaw('DELETE FROM persistence_source_bindings WHERE source_id = $1', [id]);
      await engine.executeRaw(`DELETE FROM persistence_host_bindings WHERE worktree_id IN (SELECT id FROM persistence_worktrees WHERE manifest->>'smoke' = $1)`, [id]);
      await engine.executeRaw(`DELETE FROM persistence_worktrees WHERE manifest->>'smoke' = $1`, [id]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [id]);
    };
    const hadBrain = (await engine.executeRaw('SELECT 1 FROM persistence_brain WHERE singleton = 1')).length > 0;
    await del();
    try {
      expect(await engine.readContentReceiptBinding(id)).toBeNull();
      await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [id]);
      expect(await engine.readContentReceiptBinding(id)).toBeNull();
      if (!hadBrain) await engine.executeRaw('INSERT INTO persistence_brain (singleton) VALUES (1)');
      const [src] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation::text AS incarnation FROM sources WHERE id = $1', [id]);
      const [host] = await engine.executeRaw<{ host_id: string }>('SELECT gen_random_uuid()::text AS host_id');
      const [tree] = await engine.executeRaw<{ id: string }>(
        `INSERT INTO persistence_worktrees (owner_host_id, manifest) VALUES ($1::uuid, $2::jsonb) RETURNING id::text AS id`, [host.host_id, JSON.stringify({ smoke: id, files: 1 })]);
      await engine.executeRaw(`INSERT INTO persistence_host_bindings (worktree_id, host_id, local_path, coordination_path) VALUES ($1::uuid, $2::uuid, '/smoke/root', '/smoke/coord')`, [tree.id, host.host_id]);
      expect(await engine.readContentReceiptBinding(id)).toBeNull();
      await engine.executeRaw(`INSERT INTO persistence_source_bindings (source_id, source_incarnation, worktree_id, relative_path) VALUES ($1, $2::uuid, $3::uuid, 'sub/dir')`, [id, src.incarnation, tree.id]);
      expect(await engine.readContentReceiptBinding(id)).toBeNull();
      const key = `shared_skills.content.v1.${id}.${src.incarnation}`;
      await engine.setConfig(key, 'receipt-v1');
      const binding = await engine.readContentReceiptBinding(id);
      expect(binding).not.toBeNull();
      expect(binding!.incarnation).toBe(src.incarnation);
      expect(binding!.key).toBe(key);
      expect(binding!.value).toBe('receipt-v1');
      expect(binding!.owner_host_id).toBe(host.host_id);
      expect(binding!.worktree_root).toBe('/smoke/root');
      expect(binding!.relative_path).toBe('sub/dir');
      expect(binding!.manifest as unknown).toEqual({ smoke: id, files: 1 });
      expect(String(binding!.brain_id)).toMatch(/^[0-9a-f-]{36}$/);
    } finally {
      await del();
      if (!hadBrain) await engine.executeRaw('DELETE FROM persistence_brain WHERE singleton = 1');
    }
    expect(await engine.readContentReceiptBinding(id)).toBeNull();
  },
// end smoke: readContentReceiptBinding
// smoke: readFactForForget
  readFactForForget: async () => {
    // The columns a forget decides on for one fact by id, any source: entity, row number, page, expiry and visibility; a missing id gives null.
    const slug = 'smoke/readfactforforget/page';
    await engine.putPage(slug, { type: 'note', title: 'Forget page', compiled_truth: 'x' });
    const { ids } = await engine.insertFacts([{ fact: 'smoke forget fenced', entity_slug: 'smoke/readfactforforget/e', kind: 'fact', visibility: 'world', source: 'fence', row_num: 7, source_markdown_slug: slug, embedding: null }], { source_id: 'default' });
    const typed = Number((await engine.insertFact({ fact: 'smoke forget typed', entity_slug: null, visibility: 'private', source: 'cli:smoke-readfactforforget', embedding: null }, { source_id: 'default' })).id);
    const fenced = await engine.readFactForForget(Number(ids[0]));
    expect(fenced).toMatchObject({ source_id: 'default', entity_slug: 'smoke/readfactforforget/e', row_num: 7, source_markdown_slug: slug, expired_at: null, visibility: 'world' });
    expect(Number(fenced!.id)).toBe(Number(ids[0]));
    expect(await engine.readFactForForget(typed)).toMatchObject({ entity_slug: null, row_num: null, source_markdown_slug: null, expired_at: null, visibility: 'private' });
    await engine.expireFact(typed);
    expect((await engine.readFactForForget(typed))!.expired_at).not.toBeNull();
    expect(await engine.readFactForForget(2_000_000_000)).toBeNull();
  },
// end smoke: readFactForForget
// smoke: readFactRestorePage
  readFactRestorePage: async () => {
    // The live page at a slug with its body and the largest fact row number it holds (null when it holds none); null for a missing, soft-deleted or other-source page.
    const slug = 'smoke/readfactrestorepage/p';
    const page = await engine.putPage(slug, { type: 'note', title: 'P', compiled_truth: 'Smoke restore page body.' });
    expect(await engine.readFactRestorePage('default', slug)).toEqual({ id: Number(page.id), compiled_truth: 'Smoke restore page body.', max_row: null });
    const mk = (n: number) => ({ fact: `smoke restore row ${n}`, entity_slug: null, kind: 'fact' as const, visibility: 'private' as const, source: 'cli:smoke-readfactrestorepage', row_num: n, source_markdown_slug: slug, embedding: null });
    await engine.insertFacts([mk(2), mk(7), mk(4)], { source_id: 'default' });
    expect(await engine.readFactRestorePage('default', slug)).toEqual({ id: Number(page.id), compiled_truth: 'Smoke restore page body.', max_row: 7 });
    expect(await engine.readFactRestorePage('default', slug + '-missing')).toBeNull();
    expect(await engine.readFactRestorePage('no-such-source', slug)).toBeNull();
    await engine.softDeletePage(slug);
    expect(await engine.readFactRestorePage('default', slug)).toBeNull();
  },
// end smoke: readFactRestorePage
// smoke: readFactTrustTier
  readFactTrustTier: async () => {
    // The stored trust tier of a fact; null for an unknown fact id.
    const id = (await engine.insertFact({ fact: 'smoke trust tier fact', entity_slug: null, source: 'cli:smoke-readfacttrusttier', embedding: null }, { source_id: 'default' })).id;
    const first = await engine.readFactTrustTier(id);
    expect(first).toBe('unknown');
    await engine.executeRaw(`UPDATE facts SET trust_tier = 'external_untrusted' WHERE id = $1`, [id]);
    expect(await engine.readFactTrustTier(id)).toBe('external_untrusted');
    expect(await engine.readFactTrustTier(id + 30000)).toBeNull();
  },
// end smoke: readFactTrustTier
// smoke: readFactVisibility
  readFactVisibility: async () => {
    // The visibility of one fact of a source, world or private; a fact of another source or a missing id gives null.
    const mk = (fact: string, visibility: 'world' | 'private') => engine.insertFact({ fact, entity_slug: null, visibility, source: 'cli:smoke-readfactvisibility', embedding: null }, { source_id: 'default' });
    const world = Number((await mk('smoke visibility world', 'world')).id);
    const priv = Number((await mk('smoke visibility private', 'private')).id);
    expect(await engine.readFactVisibility(world, 'default')).toEqual({ visibility: 'world' });
    expect(await engine.readFactVisibility(priv, 'default')).toEqual({ visibility: 'private' });
    expect(await engine.readFactVisibility(world, 'smoke-readfactvisibility-other')).toBeNull();
    expect(await engine.readFactVisibility(2_000_000_000, 'default')).toBeNull();
    await engine.expireFact(priv);
    expect(await engine.readFactVisibility(priv, 'default')).toEqual({ visibility: 'private' });
  },
// end smoke: readFactVisibility
// smoke: readLiveFactEntityPage
  readLiveFactEntityPage: async () => {
    // Reads one live page of a source as slug and type, any type; none for a deleted, missing or other-source page, and none under the privacy floor for a private page.
    const p = 'smoke/readlivefactentitypage/';
    await engine.putPage(p + 'dana', { type: 'person', title: 'Dana', compiled_truth: 'x' });
    await engine.putPage(p + 'erin', { type: 'person', title: 'Erin', compiled_truth: 'x' });
    await engine.putPage(p + 'fred', { type: 'person', title: 'Fred', compiled_truth: 'x', frontmatter: { visibility: 'private' } });
    await engine.putPage(p + 'globex', { type: 'company', title: 'Globex', compiled_truth: 'x' });
    await engine.softDeletePage(p + 'erin');
    expect(await engine.readLiveFactEntityPage('default', p + 'dana')).toEqual({ slug: p + 'dana', type: 'person' });
    expect(await engine.readLiveFactEntityPage('default', p + 'dana', true)).toEqual({ slug: p + 'dana', type: 'person' });
    expect(await engine.readLiveFactEntityPage('default', p + 'globex')).toEqual({ slug: p + 'globex', type: 'company' });
    expect(await engine.readLiveFactEntityPage('default', p + 'fred')).toEqual({ slug: p + 'fred', type: 'person' });
    expect(await engine.readLiveFactEntityPage('default', p + 'fred', true)).toBeNull();
    expect(await engine.readLiveFactEntityPage('default', p + 'erin')).toBeNull();
    expect(await engine.readLiveFactEntityPage('default', p + 'missing')).toBeNull();
    expect(await engine.readLiveFactEntityPage('smoke-readlivefactentitypage-other', p + 'dana')).toBeNull();
  },
// end smoke: readLiveFactEntityPage
// smoke: readLiveFactRowTier
  readLiveFactRowTier: async () => {
    // The id and tier of the page's unexpired fact at a row number with this text; null for another row, other text, an expired fact, another page or another source id.
    const slug = 'smoke/readlivefactrowtier/p';
    const mk = (n: number, text: string) => ({ fact: text, entity_slug: null, kind: 'fact' as const, visibility: 'private' as const, source: 'cli:smoke-readlivefactrowtier', row_num: n, source_markdown_slug: slug, embedding: null });
    const { ids } = await engine.insertFacts([mk(1, 'smoke live row one'), mk(2, 'smoke live row two')], { source_id: 'default' });
    await engine.executeRaw(`UPDATE facts SET trust_tier = 'external_untrusted' WHERE id = $1`, [ids[0]]);
    expect(await engine.readLiveFactRowTier('default', slug, 1, 'smoke live row one')).toEqual({ id: ids[0], trust_tier: 'external_untrusted' });
    expect(await engine.readLiveFactRowTier('default', slug, 2, 'smoke live row two')).toEqual({ id: ids[1], trust_tier: 'unknown' });
    expect(await engine.readLiveFactRowTier('default', slug, 2, 'smoke live row one')).toBeNull();
    expect(await engine.readLiveFactRowTier('default', slug, 1, 'smoke live row')).toBeNull();
    expect(await engine.readLiveFactRowTier('default', slug + '-other', 1, 'smoke live row one')).toBeNull();
    expect(await engine.readLiveFactRowTier('no-such-source', slug, 1, 'smoke live row one')).toBeNull();
    await engine.expireFact(ids[0]);
    expect(await engine.readLiveFactRowTier('default', slug, 1, 'smoke live row one')).toBeNull();
  },
// end smoke: readLiveFactRowTier
// smoke: readLivePageByPath
  readLivePageByPath: async () => {
    // The live page of a source recorded at a path (id and slug); null for an unknown path, another source, or after the page is soft-deleted.
    const slug = 'smoke/readlivepagebypath/p';
    const path = 'smoke/readlivepagebypath/p.md';
    const page = await engine.putPage(slug, { type: 'note', title: 'P', compiled_truth: 'body', source_path: path } as never);
    expect(await engine.readLivePageByPath('default', path)).toEqual({ id: Number(page.id), slug });
    expect(await engine.readLivePageByPath('default', path + '.missing')).toBeNull();
    expect(await engine.readLivePageByPath('no-such-source', path)).toBeNull();
    await engine.softDeletePage(slug);
    expect(await engine.readLivePageByPath('default', path)).toBeNull();
  },
// end smoke: readLivePageByPath
// smoke: readMaxFactRowNum
  readMaxFactRowNum: async () => {
    // The largest fence row number of any fact (expired or not) the page holds; null for a page with none or another source.
    const slug = 'smoke/readmaxfactrownum/p';
    const mk = (n: number) => ({ fact: `smoke max row ${n}`, entity_slug: null, kind: 'fact' as const, visibility: 'private' as const, source: 'cli:smoke-readmaxfactrownum', row_num: n, source_markdown_slug: slug, embedding: null });
    expect(await engine.readMaxFactRowNum('default', slug)).toBeNull();
    const { ids } = await engine.insertFacts([mk(2), mk(8), mk(5)], { source_id: 'default' });
    expect(await engine.readMaxFactRowNum('default', slug)).toBe(8);
    await engine.expireFact(ids[1]);
    expect(await engine.readMaxFactRowNum('default', slug)).toBe(8);
    expect(await engine.readMaxFactRowNum('no-such-source', slug)).toBeNull();
    expect(await engine.readMaxFactRowNum('default', slug + '-other')).toBeNull();
  },
// end smoke: readMaxFactRowNum
// smoke: readMemberPageWithdrawal
  readMemberPageWithdrawal: async () => {
    // The withdrawal a save onto a member page meets: the page's own subject first, another subject only for a withdrawn row the page's member reads; a row on a page the member cannot read, a wrong visibility, an unknown claim and another source give null.
    const n = 'smoke/readmemberpagewithdrawal';
    const page = 'memory/members/smoke-readmemberpagewithdrawal';
    await engine.putPage(n + '/bob-only', { type: 'note', title: 'Bob only', compiled_truth: 'x', frontmatter: { readable_by: ['bob-example'] } });
    const claims = ['Smoke member own subject', 'Smoke member wildcard', 'Smoke member on bob page', 'Smoke member on open page'];
    const fence = (fact: string, on: string, row: number, visibility: 'world' | 'private') =>
      ({ fact, entity_slug: n + '/a', kind: 'fact' as const, visibility, source: 'fence', row_num: row, source_markdown_slug: on, embedding: null });
    const { ids } = await engine.insertFacts([
      fence(claims[0], page, 1, 'private'), fence(claims[1], page, 2, 'world'), fence(claims[2], n + '/bob-only', 1, 'world'), fence(claims[3], n + '/open', 1, 'world'),
    ], { source_id: 'default' });
    try {
      for (const id of ids) await engine.expireFact(Number(id));
      const at = '2026-06-01T00:00:00Z';
      await engine.insertFactWithdrawal('default', 'private', claims[0], page, at);
      await engine.insertFactWithdrawal('default', 'world', claims[1], '*', at);
      await engine.insertFactWithdrawal('default', 'world', claims[2], n + '/a', at);
      await engine.insertFactWithdrawal('default', 'world', claims[3], n + '/a', at);
      const ask = async (fact: string, visibility: string, extra: Record<string, unknown> = {}) => {
        const got = await engine.readMemberPageWithdrawal({ sourceId: 'default', visibility, fact, entitySlug: n + '/a', page, owner: false, identity: ['member:alice-example'], satisfied: [], ...extra });
        return got && { subject: got.subject, visibility: got.visibility };
      };
      expect(await ask(claims[0], 'private')).toEqual({ subject: page, visibility: 'private' });
      expect(await ask(claims[1], 'world')).toEqual({ subject: '*', visibility: 'world' });
      expect(await ask(claims[2], 'world')).toBeNull();
      expect(await ask(claims[3], 'world')).toEqual({ subject: n + '/a', visibility: 'world' });
      expect(await ask(claims[3], 'world', { entitySlug: null })).toBeNull();
      expect(await ask(claims[3], 'world', { owner: true })).toEqual({ subject: n + '/a', visibility: 'world' });
      expect(await ask(claims[1], 'private')).toBeNull();
      expect(await ask('Smoke member never withdrawn', 'world')).toBeNull();
      expect(await ask(claims[1], 'world', { sourceId: 'smoke-readmemberpagewithdrawal-other' })).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM fact_withdrawals WHERE fact_hash IN (SELECT gbrain_fact_fingerprint(t) FROM unnest($1::text[]) t UNION SELECT gbrain_fact_fingerprint_v1(t) FROM unnest($1::text[]) t UNION SELECT gbrain_fact_fingerprint_v2(t) FROM unnest($1::text[]) t)`, [claims]);
    }
  },
// end smoke: readMemberPageWithdrawal
// smoke: readPendingWriteReceipt
  readPendingWriteReceipt: async () => {
    // The durable receipt of a write still queued, running or recovering, found by principal and request id; a settled, foreign or unknown request gives null.
    const principal = 'smoke-readpendingwritereceipt';
    const ids = new Map<string, string>();
    try {
      for (const state of ['queued', 'running', 'recovering', 'committed']) {
        const [row] = await engine.executeRaw<{ id: string }>(
          `INSERT INTO persistence_requests (principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent, intent_bytes, terminal_reservation, state)
           VALUES ('local_cli', $1, gen_random_uuid(), 'put_page', 'default', gen_random_uuid(), $2, $3, '{"scopes":["write"]}'::jsonb, '{"slug":"a"}'::jsonb, 2, 0, $4) RETURNING request_id::text AS id`,
          [principal, `smoke/readpendingwritereceipt/${state}`, 'd'.repeat(64), state]);
        ids.set(state, row.id);
      }
      for (const state of ['queued', 'running', 'recovering']) {
        expect(await engine.readPendingWriteReceipt('local_cli', principal, ids.get(state)!)).toEqual({ request_id: ids.get(state)!, state });
      }
      expect(await engine.readPendingWriteReceipt('local_cli', principal, ids.get('committed')!)).toBeNull();
      expect(await engine.readPendingWriteReceipt('mcp', principal, ids.get('queued')!)).toBeNull();
      expect(await engine.readPendingWriteReceipt('local_cli', 'smoke-someone-else', ids.get('queued')!)).toBeNull();
      expect(await engine.readPendingWriteReceipt('local_cli', principal, '00000000-0000-4000-8000-000000000000')).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_requests WHERE principal_id = $1`, [principal]);
    }
  },
// end smoke: readPendingWriteReceipt
// smoke: readPurgeReplaySchema
  readPurgeReplaySchema: async () => {
    // Which of the listed stores exist (in the order given, unknown names dropped) and whether page_versions has change_reason and persistence_brain, derivation_inputs and belief_events exist; the live schema has every one.
    const stores = ['page_versions', 'smoke_readpurgereplayschema_missing', 'pages', 'facts', 'Smoke_Not_A_Table'];
    const out = await engine.readPurgeReplaySchema(stores);
    expect(out).toEqual({ stores: ['page_versions', 'pages', 'facts'], changeReason: true, persistenceBrain: true, derivationInputs: true, beliefEvents: true });
    expect(await engine.readPurgeReplaySchema([])).toEqual({ stores: [], changeReason: true, persistenceBrain: true, derivationInputs: true, beliefEvents: true });
    expect((await engine.readPurgeReplaySchema(['smoke_readpurgereplayschema_missing'])).stores).toEqual([]);
    expect((await engine.readPurgeReplaySchema(['belief_events', 'page_purges'])).stores).toEqual(['belief_events', 'page_purges']);
  },
// end smoke: readPurgeReplaySchema
// smoke: readReindexSpendInputs
  readReindexSpendInputs: async () => {
    // How many live markdown pages a reindex would re-chunk (chunker version below the fence, or contextual mode never decided) and the summed length of their body and timeline, optionally for one page type; a decided page at the fence, a deleted page and an unused type are left out.
    const type = 'smokereindexspendtype';
    const put = (slug: string, body: string, timeline: string) => engine.putPage(`smoke/readreindexspendinputs/${slug}`, { type, title: slug, compiled_truth: body, timeline } as never);
    expect(await engine.readReindexSpendInputs(30000, type)).toEqual({ pages: 0, chars: 0 });
    await put('a', 'Some text to embed.', '');
    await put('b', 'More words here.', 'and a timeline');
    await put('decided', 'Decided page text.', '');
    await put('gone', 'Deleted page text.', '');
    await engine.updatePageContextualRetrievalState('smoke/readreindexspendinputs/decided', 'default', 'title', 'gen-smoke-readreindexspendinputs');
    await engine.softDeletePage('smoke/readreindexspendinputs/gone');
    expect(await engine.readReindexSpendInputs(30000, type)).toEqual({ pages: 3, chars: 19 + 16 + 14 + 18 });
    expect(await engine.readReindexSpendInputs(0, type)).toEqual({ pages: 2, chars: 19 + 16 + 14 });
    expect(await engine.readReindexSpendInputs(30000, 'smokereindexspendmissingtype')).toEqual({ pages: 0, chars: 0 });
    const everyType = await engine.readReindexSpendInputs(30000, null);
    expect(everyType.pages).toBeGreaterThanOrEqual(3);
    expect(everyType.chars).toBeGreaterThanOrEqual(19 + 16 + 14 + 18);
  },
// end smoke: readReindexSpendInputs
// smoke: readReplacementTarget
  readReplacementTarget: async () => {
    // The fact a remember-replaces names, with whether the withdrawal ledger covers it; a remote caller meets the privacy floor (a private page's row is hidden unless it is the caller's own page), another source or a missing id gives null, and a transaction can take the row lock.
    const n = 'smoke/readreplacementtarget';
    const own = n + '/own';
    const claim = 'Smoke replacement withdrawn row';
    await engine.putPage(own, { type: 'note', title: 'Own', compiled_truth: 'x', frontmatter: { readable_by: ['smoke-readreplacementtarget'] } });
    await engine.putPage(n + '/hidden', { type: 'note', title: 'Hidden', compiled_truth: 'x', frontmatter: { visibility: 'private' } });
    const fence = (fact: string, page: string, row: number, visibility: 'world' | 'private') =>
      ({ fact, entity_slug: n + '/e', kind: 'fact' as const, visibility, source: 'fence', row_num: row, source_markdown_slug: page, embedding: null });
    const { ids } = await engine.insertFacts([
      fence('Smoke replacement open row', n + '/open', 1, 'world'), fence('Smoke replacement hidden row', n + '/hidden', 1, 'private'),
      fence('Smoke replacement own row', own, 1, 'private'), fence(claim, n + '/open', 2, 'world'),
    ], { source_id: 'default' });
    const [open, hidden, ownRow, withdrawn] = ids.map(Number);
    try {
      expect(await engine.insertFactWithdrawal('default', 'world', claim, '*', '2026-06-01T00:00:00Z')).toBe(true);
      const view = (r: Awaited<ReturnType<PGLiteEngine['readReplacementTarget']>>) => r === null ? null : { fact: r.fact, visibility: r.visibility, expired: r.expired_at != null, withdrawn: r.withdrawn, page: r.source_markdown_slug };
      const ask = async (targetId: number, extra: { excludePrivate?: boolean; ownPage?: string | null; sourceId?: string } = {}) =>
        view(await engine.readReplacementTarget({ targetId, sourceId: 'default', ownPage: null, ...extra }));
      expect(await ask(open)).toEqual({ fact: 'Smoke replacement open row', visibility: 'world', expired: false, withdrawn: false, page: n + '/open' });
      expect(await ask(withdrawn)).toMatchObject({ fact: claim, withdrawn: true });
      expect(await ask(open, { excludePrivate: true })).toMatchObject({ fact: 'Smoke replacement open row' });
      expect(await ask(hidden)).toMatchObject({ visibility: 'private', withdrawn: false });
      expect(await ask(hidden, { excludePrivate: true })).toBeNull();
      expect(await ask(ownRow, { excludePrivate: true })).toBeNull();
      expect(await ask(ownRow, { excludePrivate: true, ownPage: own })).toMatchObject({ fact: 'Smoke replacement own row', page: own });
      expect(await ask(open, { sourceId: 'smoke-readreplacementtarget-other' })).toBeNull();
      expect(await ask(2_000_000_000)).toBeNull();
      expect(await engine.transaction(async (tx) => view(await tx.readReplacementTarget({ targetId: open, sourceId: 'default', ownPage: null, lock: true })))).toMatchObject({ fact: 'Smoke replacement open row' });
      await engine.expireFact(open);
      expect((await ask(open))?.expired).toBe(true);
    } finally {
      await engine.executeRaw(`DELETE FROM fact_withdrawals WHERE fact_hash IN (SELECT gbrain_fact_fingerprint($1::text) UNION SELECT gbrain_fact_fingerprint_v1($1::text) UNION SELECT gbrain_fact_fingerprint_v2($1::text))`, [claim]);
    }
  },
// end smoke: readReplacementTarget
// smoke: readReviewAcceptedMark
  readReviewAcceptedMark: async () => {
    // The fact id when the fact is expired and its context carries the review mark; an active fact, another mark, no context, another source and a missing id give null.
    const mk = async (fact: string, context: string | null) =>
      Number((await engine.insertFact({ fact, entity_slug: null, visibility: 'private', source: 'cli:smoke-readreviewacceptedmark', embedding: null, ...(context === null ? {} : { context }) } as Parameters<PGLiteEngine['insertFact']>[0], { source_id: 'default' })).id);
    const mark = 'review:smoke-readreviewacceptedmark-7';
    const marked = await mk('smoke review marked expired', `forgotten: ${mark}`);
    const active = await mk('smoke review marked active', `forgotten: ${mark}`);
    const plain = await mk('smoke review unmarked expired', 'something else');
    const bare = await mk('smoke review no context expired', null);
    for (const id of [marked, plain, bare]) await engine.expireFact(id);
    expect(await engine.readReviewAcceptedMark(marked, 'default', mark)).toEqual({ id: marked });
    expect(await engine.readReviewAcceptedMark(active, 'default', mark)).toBeNull();
    expect(await engine.readReviewAcceptedMark(marked, 'default', 'review:smoke-readreviewacceptedmark-8')).toBeNull();
    expect(await engine.readReviewAcceptedMark(plain, 'default', mark)).toBeNull();
    expect(await engine.readReviewAcceptedMark(bare, 'default', mark)).toBeNull();
    expect(await engine.readReviewAcceptedMark(marked, 'smoke-readreviewacceptedmark-other', mark)).toBeNull();
    expect(await engine.readReviewAcceptedMark(2_000_000_000, 'default', mark)).toBeNull();
  },
// end smoke: readReviewAcceptedMark
// smoke: readSourceCloneRow
  readSourceCloneRow: async () => {
    // A source's checkout path and config as stored; null for an unknown source.
    const [stored] = await engine.executeRaw<{ local_path: string | null; config: unknown }>(`SELECT local_path, config FROM sources WHERE id = 'default'`);
    const row = await engine.readSourceCloneRow('default');
    expect(row).not.toBeNull();
    expect(row).toEqual({ local_path: stored.local_path, config: stored.config });
    expect(typeof row!.config).toBe('object');
    expect(await engine.readSourceCloneRow('smoke-readsourceclonerow-missing')).toBeNull();
  },
// end smoke: readSourceCloneRow
// smoke: readStaleFactEmbeddingCensus
  readStaleFactEmbeddingCensus: async () => {
    // How many embeddable facts of a source lack a current vector for the model and width, and the largest such id ('0' for none); embedding a fact or expiring it takes it out of the census.
    const model = (await engine.getConfig('embedding_model'))!;
    const dims = Number((await engine.getConfig('embedding_dimensions'))!);
    const scan = { sourceId: 'default', model, dims };
    const mk = async (text: string) => Number((await engine.insertFact({ fact: text, entity_slug: null, source: 'cli:smoke-readstalefactembeddingcensus', embedding: null }, { source_id: 'default' })).id);
    const before = await engine.readStaleFactEmbeddingCensus(scan);
    const ids = [await mk('smoke census one'), await mk('smoke census two'), await mk('smoke census three')];
    const after = await engine.readStaleFactEmbeddingCensus(scan);
    expect(after.count - before.count).toBe(3);
    expect(after.lastId).toBe(String(ids[2]));
    expect(Number(before.lastId)).toBeLessThan(ids[0]);
    await engine.expireFact(ids[2]);
    const expired = await engine.readStaleFactEmbeddingCensus(scan);
    expect(expired.count - before.count).toBe(2);
    expect(Number(expired.lastId)).toBe(ids[1]);
    const none = await engine.readStaleFactEmbeddingCensus({ sourceId: 'smoke-readstalefactembeddingcensus-none', model, dims });
    expect(none).toEqual({ count: 0, lastId: '0' });
  },
// end smoke: readStaleFactEmbeddingCensus
// smoke: readTakeClaim
  readTakeClaim: async () => {
    // A take's claim text by id; an id no take has reads as null.
    const page = await engine.putPage('smoke/readtakeclaim/p', { type: 'note', title: 'P', compiled_truth: 'body' });
    await engine.addTakesBatch([{ page_id: Number(page.id), row_num: 1, claim: 'Smoke claim will ship by 2027', kind: 'bet', holder: 'alice-example', weight: 0.6, since_date: '2023-02-01' }]);
    const id = (await engine.findTakeId(Number(page.id), 1))!;
    expect(await engine.readTakeClaim(id)).toBe('Smoke claim will ship by 2027');
    expect(await engine.readTakeClaim(id + 30000)).toBeNull();
  },
// end smoke: readTakeClaim
// smoke: readTakeRowTier
  readTakeRowTier: async () => {
    // The id and stored trust tier of the take at a page row; a missing row reads as null.
    const page = await engine.putPage('smoke/readtakerowtier/p', { type: 'note', title: 'P', compiled_truth: 'body' });
    const pageId = Number(page.id);
    await engine.addTakesBatch([{ page_id: pageId, row_num: 4, claim: 'Smoke tier take', kind: 'take', holder: 'world', weight: 0.5 }]);
    const id = (await engine.findTakeId(pageId, 4))!;
    const row = await engine.readTakeRowTier(pageId, 4);
    expect(row).toEqual({ id, trust_tier: 'unknown' });
    expect(await engine.readTakeRowTier(pageId, 5)).toBeNull();
    expect(await engine.readTakeRowTier(pageId + 30000, 4)).toBeNull();
  },
// end smoke: readTakeRowTier
// smoke: readTakeRowTierByClaim
  readTakeRowTierByClaim: async () => {
    // The id and tier of the take at a row number of a page with this claim; null for another row, other claim text or another page.
    const a = await engine.putPage('smoke/readtakerowtierbyclaim/a', { type: 'note', title: 'A', compiled_truth: 'body' });
    const b = await engine.putPage('smoke/readtakerowtierbyclaim/b', { type: 'note', title: 'B', compiled_truth: 'body' });
    await engine.addTakesBatch([{ page_id: Number(a.id), row_num: 3, claim: 'Smoke tier claim', kind: 'take', holder: 'world', weight: 0.5 }]);
    const takeId = (await engine.findTakeId(Number(a.id), 3))!;
    expect(await engine.readTakeRowTierByClaim(Number(a.id), 3, 'Smoke tier claim')).toEqual({ id: takeId, trust_tier: 'unknown' });
    await engine.executeRaw(`UPDATE takes SET trust_tier = 'external_untrusted' WHERE id = $1`, [takeId]);
    expect(await engine.readTakeRowTierByClaim(Number(a.id), 3, 'Smoke tier claim')).toEqual({ id: takeId, trust_tier: 'external_untrusted' });
    expect(await engine.readTakeRowTierByClaim(Number(a.id), 4, 'Smoke tier claim')).toBeNull();
    expect(await engine.readTakeRowTierByClaim(Number(a.id), 3, 'Smoke tier')).toBeNull();
    expect(await engine.readTakeRowTierByClaim(Number(b.id), 3, 'Smoke tier claim')).toBeNull();
  },
// end smoke: readTakeRowTierByClaim
// smoke: readVersionContent
  readVersionContent: async () => {
    // The content columns of one version of a page (body storage, title, type, truth, timeline, frontmatter, tags); null for another page's version id or an unknown version.
    const slug = 'smoke/readversioncontent/p';
    const page = await engine.putPage(slug, { type: 'note', title: 'Smoke Version', compiled_truth: 'Smoke version body.', timeline: '- 2026-01-02: Entry.', frontmatter: { shade: 'blue' } });
    const other = await engine.putPage('smoke/readversioncontent/other', { type: 'note', title: 'Other', compiled_truth: 'Other body.' });
    await engine.createVersion(slug);
    const [{ id }] = await engine.executeRaw<{ id: number }>('SELECT id FROM page_versions WHERE page_id = $1 ORDER BY id DESC LIMIT 1', [Number(page.id)]);
    const row = await engine.readVersionContent(id, Number(page.id));
    expect(row).toMatchObject({ body_storage: 'inline', title: 'Smoke Version', type: 'note', compiled_truth: 'Smoke version body.', timeline: '- 2026-01-02: Entry.' });
    expect(row!.frontmatter).toMatchObject({ shade: 'blue' });
    expect(await engine.readVersionContent(id, Number(other.id))).toBeNull();
    expect(await engine.readVersionContent(id + 30000, Number(page.id))).toBeNull();
  },
// end smoke: readVersionContent
// smoke: readWithdrawalAnchor
  readWithdrawalAnchor: async () => {
    // Whether the withdrawal ledger covers one fact of a source: an entity-scoped or source-wide withdrawal of the same visibility does, a withdrawal of another entity, another visibility or no row does not; a missing fact or other source gives null.
    const n = 'smoke/readwithdrawalanchor';
    const claims = ['Smoke anchor ana plays cello', 'Smoke anchor ben plays cello', 'Smoke anchor cy keeps bees', 'Smoke anchor kayak', 'Smoke anchor eve paints'];
    const mk = async (fact: string, entity: string, visibility: 'world' | 'private') =>
      Number((await engine.insertFact({ fact, entity_slug: entity, visibility, source: 'cli:smoke-readwithdrawalanchor', embedding: null }, { source_id: 'default' })).id);
    try {
      const ana = await mk(claims[0], n + '/ana', 'world');
      const ben = await mk(claims[1], n + '/ben', 'world');
      const cy = await mk(claims[2], n + '/cy', 'world');
      const kayak = await mk(claims[3], n + '/ana', 'private');
      const eve = await mk(claims[4], n + '/eve', 'world');
      const plain = await mk('Smoke anchor boat', n + '/ana', 'world');
      expect(await engine.insertFactWithdrawal('default', 'world', '  SMOKE anchor ANA plays   cello ', n + '/ana', '2026-06-01T00:00:00Z')).toBe(true);
      expect(await engine.insertFactWithdrawal('default', 'world', claims[2], '*', '2026-06-01T00:00:00Z')).toBe(true);
      expect(await engine.insertFactWithdrawal('default', 'world', claims[3], '*', '2026-06-01T00:00:00Z')).toBe(true);
      expect(await engine.insertFactWithdrawal('default', 'world', claims[4], n + '/eve', '2026-06-01T00:00:00Z')).toBe(true);
      await engine.expireFact(eve);
      for (const [id, withdrawn] of [[ana, true], [ben, false], [cy, true], [kayak, false], [eve, true], [plain, false]] as const) {
        expect(await engine.readWithdrawalAnchor(id, 'default')).toEqual({ withdrawn });
      }
      expect(await engine.readWithdrawalAnchor(ana, 'smoke-readwithdrawalanchor-other')).toBeNull();
      expect(await engine.readWithdrawalAnchor(2_000_000_000, 'default')).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM fact_withdrawals WHERE fact_hash IN (SELECT gbrain_fact_fingerprint(t) FROM unnest($1::text[]) t UNION SELECT gbrain_fact_fingerprint_v1(t) FROM unnest($1::text[]) t UNION SELECT gbrain_fact_fingerprint_v2(t) FROM unnest($1::text[]) t)`, [claims]);
    }
  },
// end smoke: readWithdrawalAnchor
// smoke: replaceVersionChangeReasons
  replaceVersionChangeReasons: async () => {
    // Replaces the change reason of each named version of the source's pages only while it still holds the reason it is named with, returning the ids that took it; a stale reason, another source and an empty list change nothing.
    const slug = 'smoke/replaceversionchangereasons/p';
    const page = await engine.putPage(slug, { type: 'note', title: 'P', compiled_truth: 'v1' });
    await engine.createVersion(slug);
    await engine.putPage(slug, { type: 'note', title: 'P', compiled_truth: 'v2' });
    await engine.createVersion(slug);
    const versions = (await engine.executeRaw<{ id: number }>('SELECT id FROM page_versions WHERE page_id = $1 ORDER BY id', [Number(page.id)])).map((v) => Number(v.id));
    await engine.executeRaw('UPDATE page_versions SET change_reason = $2 WHERE id = $1', [versions[0], 'smoke reason one']);
    await engine.executeRaw('UPDATE page_versions SET change_reason = $2 WHERE id = $1', [versions[1], 'smoke reason two']);
    const reason = async (id: number) => (await engine.executeRaw<{ change_reason: string | null }>('SELECT change_reason FROM page_versions WHERE id = $1', [id]))[0].change_reason;
    expect(await engine.replaceVersionChangeReasons('default', [], 'smoke replaced')).toEqual([]);
    expect(await engine.replaceVersionChangeReasons('no-such-source', [{ id: versions[0], reason: 'smoke reason one' }], 'smoke replaced')).toEqual([]);
    const took = await engine.replaceVersionChangeReasons('default', [{ id: versions[0], reason: 'smoke reason one' }, { id: versions[1], reason: 'smoke stale reason' }], 'smoke replaced');
    expect(took).toEqual([versions[0]]);
    expect([await reason(versions[0]), await reason(versions[1])]).toEqual(['smoke replaced', 'smoke reason two']);
    expect(await engine.replaceVersionChangeReasons('default', [{ id: versions[0], reason: 'smoke reason one' }], 'smoke replaced')).toEqual([]);
  },
// end smoke: replaceVersionChangeReasons
// smoke: replayPagePurges
  replayPagePurges: async () => {
    // Writes one page-purge tombstone per content hash under the slug and request; a hash already tombstoned takes the new slug and request and keeps its purge time, an empty hash list writes nothing.
    const src = 'default';
    const hashes = ['smoke-replaypagepurges-h1', 'smoke-replaypagepurges-h2'];
    const reqA = '11111111-1111-4111-8111-111111111111';
    const reqB = '22222222-2222-4222-8222-222222222222';
    const read = async () => await engine.executeRaw<{ content_hash: string; slug: string; request_id: string | null; purged_at: string }>(
      `SELECT content_hash, slug, request_id::text AS request_id, purged_at::text AS purged_at FROM page_purges WHERE source_id = $1 AND content_hash LIKE 'smoke-replaypagepurges-%' ORDER BY content_hash`, [src]);
    try {
      expect(await read()).toEqual([]);
      await engine.replayPagePurges({ sourceId: src, contentHashes: hashes, slug: 'smoke/replaypagepurges/first', requestId: reqA });
      const first = await read();
      expect(first.map((r) => [r.content_hash, r.slug, r.request_id])).toEqual(hashes.map((h) => [h, 'smoke/replaypagepurges/first', reqA]));
      await engine.replayPagePurges({ sourceId: src, contentHashes: [hashes[0]], slug: 'smoke/replaypagepurges/second', requestId: null });
      const second = await read();
      expect(second.map((r) => [r.content_hash, r.slug, r.request_id])).toEqual([[hashes[0], 'smoke/replaypagepurges/second', null], [hashes[1], 'smoke/replaypagepurges/first', reqA]]);
      expect(second.map((r) => r.purged_at)).toEqual(first.map((r) => r.purged_at));
      await engine.replayPagePurges({ sourceId: src, contentHashes: [], slug: 'smoke/replaypagepurges/none', requestId: reqB });
      expect(await read()).toEqual(second);
    } finally {
      await engine.executeRaw(`DELETE FROM page_purges WHERE source_id = $1 AND content_hash LIKE 'smoke-replaypagepurges-%'`, [src]);
    }
  },
// end smoke: replayPagePurges
// smoke: restoreArchivedSource
  restoreArchivedSource: async () => {
    // Un-archives an archived source, clears both archive times and sets config.federated (other config kept); true when one was restored, false for an active, already restored or unknown source.
    const id = 'smoke-restorearchivedsource';
    const read = async () => (await engine.executeRaw<{ archived: boolean; archived_at: string | null; archive_expires_at: string | null; config: Record<string, unknown> }>(
      `SELECT archived, archived_at::text, archive_expires_at::text, config FROM sources WHERE id = $1`, [id]))[0];
    try {
      await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ($1, $1, '{"kind":"local","keep":"me"}'::jsonb)`, [id]);
      expect(await engine.restoreArchivedSource(id, true)).toBe(false);
      expect((await read()).config).toEqual({ kind: 'local', keep: 'me' });
      expect((await engine.archiveSource(id, 72))?.id).toBe(id);
      const archived = await read();
      expect(archived.archived).toBe(true);
      expect(archived.archived_at).not.toBeNull();
      expect(archived.archive_expires_at).not.toBeNull();
      expect(archived.config.federated).toBe(false);
      expect(await engine.restoreArchivedSource(id, true)).toBe(true);
      const restored = await read();
      expect(restored).toMatchObject({ archived: false, archived_at: null, archive_expires_at: null });
      expect(restored.config).toEqual({ kind: 'local', keep: 'me', federated: true });
      expect(await engine.restoreArchivedSource(id, true)).toBe(false);
      await engine.archiveSource(id, 72);
      expect(await engine.restoreArchivedSource(id, false)).toBe(true);
      expect((await read()).config).toEqual({ kind: 'local', keep: 'me', federated: false });
      expect(await engine.restoreArchivedSource('smoke-restorearchivedsource-missing', true)).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [id]);
    }
  },
// end smoke: restoreArchivedSource
// smoke: restoreExtractorFact
  restoreExtractorFact: async () => {
    // Restores one expired, unpositioned, unsuperseded fact at a fence row number when its expiry text still matches; true when it did, false for a stale expiry, a superseded fact, a live fact or another source, and a second restore finds it live.
    const src = 'cli:smoke-restoreextractorfact';
    const add = async (text: string) => (await engine.insertFact({ fact: text, entity_slug: null, source: src, embedding: null }, { source_id: 'default' })).id;
    const expiredAt = async (id: number) => (await engine.executeRaw<{ v: string }>(`SELECT to_char(expired_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS v FROM facts WHERE id = $1`, [id]))[0].v;
    const state = async (id: number) => (await engine.executeRaw<{ live: boolean; row_num: number | null }>('SELECT expired_at IS NULL AS live, row_num FROM facts WHERE id = $1', [id]))[0];
    const fact = await add('smoke restore extractor fact');
    const replaced = await add('smoke restore extractor superseded');
    const live = await add('smoke restore extractor live');
    await engine.expireFact(fact);
    await engine.expireFact(replaced);
    await engine.executeRaw('UPDATE facts SET superseded_by = $1 WHERE id = $2', [live, replaced]);
    const stamp = await expiredAt(fact);
    expect(await engine.restoreExtractorFact('default', fact, 3, '1999-01-01T00:00:00.000000Z')).toBe(false);
    expect(await engine.restoreExtractorFact('no-such-source', fact, 3, stamp)).toBe(false);
    expect(await engine.restoreExtractorFact('default', replaced, 3, await expiredAt(replaced))).toBe(false);
    expect(await engine.restoreExtractorFact('default', live, 3, stamp)).toBe(false);
    expect(await state(fact)).toEqual({ live: false, row_num: null });
    expect(await engine.restoreExtractorFact('default', fact, 3, stamp)).toBe(true);
    expect(await state(fact)).toEqual({ live: true, row_num: 3 });
    expect(await engine.restoreExtractorFact('default', fact, 4, stamp)).toBe(false);
  },
// end smoke: restoreExtractorFact
// smoke: restoreRedactedFactTexts
  restoreRedactedFactTexts: async () => {
    // Rewrites each row of the source still exactly as previewed (text, visibility, entity, fence page and row) and appends the marker to its context, returning the ids rewritten; a changed row, a fenced row from a non-conversation source, an expired row and another source are left alone.
    const conv = 'cli:extract-conversation-facts:smoke-restoreredactedfacttexts';
    const slug = 'smoke/restoreredactedfacttexts/p';
    const { ids } = await engine.insertFacts([
      { fact: 'Smoke One [redacted](A) text', entity_slug: null, kind: 'fact', visibility: 'world', source: conv, context: 'ctx', row_num: 1, source_markdown_slug: slug, embedding: null },
      { fact: 'Smoke Fence [redacted](F) text', entity_slug: null, kind: 'fact', visibility: 'world', source: 'fence', row_num: 2, source_markdown_slug: slug, embedding: null },
    ], { source_id: 'default' });
    const dbOnly = (await engine.insertFact({ fact: 'Smoke Two [redacted](B) text', entity_slug: null, visibility: 'private', source: 'mcp:put_page', embedding: null }, { source_id: 'default' })).id;
    const row = (id: number, from: string, to: string, visibility: string, page: string | null, rowNum: number | null) => ({ id, from_text: from, to_text: to, visibility, entity_slug: null, source_markdown_slug: page, row_num: rowNum });
    const state = async (id: number) => (await engine.executeRaw<{ fact: string; context: string | null }>('SELECT fact, context FROM facts WHERE id = $1', [id]))[0];
    const asked = [
      row(ids[0], 'Smoke One [redacted](A) text', 'Smoke One Alpha (A) text', 'world', slug, 1),
      row(ids[1], 'Smoke Fence [redacted](F) text', 'Smoke Fence Phi (F) text', 'world', slug, 2),
      row(dbOnly, 'Smoke Two [redacted](B) text', 'Smoke Two Beta (B) text', 'world', null, null),
    ];
    expect(await engine.restoreRedactedFactTexts('default', [], 'restored by smoke')).toEqual([]);
    expect(await engine.restoreRedactedFactTexts('no-such-source', asked, 'restored by smoke')).toEqual([]);
    expect(await engine.restoreRedactedFactTexts('default', asked, 'restored by smoke')).toEqual([ids[0]]);
    expect(await state(ids[0])).toEqual({ fact: 'Smoke One Alpha (A) text', context: 'ctx | restored by smoke' });
    expect(await state(ids[1])).toEqual({ fact: 'Smoke Fence [redacted](F) text', context: null });
    expect(await state(dbOnly)).toEqual({ fact: 'Smoke Two [redacted](B) text', context: null });
    const fixed = row(dbOnly, 'Smoke Two [redacted](B) text', 'Smoke Two Beta (B) text', 'private', null, null);
    expect(await engine.restoreRedactedFactTexts('default', [fixed], 'restored again')).toEqual([dbOnly]);
    expect(await state(dbOnly)).toEqual({ fact: 'Smoke Two Beta (B) text', context: 'restored again' });
    expect(await engine.restoreRedactedFactTexts('default', [fixed], 'restored again')).toEqual([]);
  },
// end smoke: restoreRedactedFactTexts
// smoke: rewriteTimelineRow
  rewriteTimelineRow: async () => {
    // Sets the source, summary and detail of the page's own timeline row; a row of another page is left alone, and the rewritten row no longer lists as markup.
    const p = 'smoke/rewritetimelinerow/';
    const a = await engine.putPage(p + 'a', { type: 'note', title: 'A', compiled_truth: 'Body.' });
    const b = await engine.putPage(p + 'b', { type: 'note', title: 'B', compiled_truth: 'Body.' });
    const row = async (id: number) => (await engine.executeRaw<{ source: string; summary: string; detail: string }>('SELECT source, summary, detail FROM timeline_entries WHERE id = $1', [id]))[0];
    const [{ id }] = await engine.executeRaw<{ id: number }>(
      `INSERT INTO timeline_entries (page_id, date, source, summary, detail) VALUES ($1, '2026-01-02', 'src <!--', 'Summary <!-- x -->', 'detail -->') RETURNING id`, [Number(a.id)]);
    const rewrite = { id: Number(id), source: 'src', summary: 'Summary x', detail: 'detail' };
    expect((await engine.listTimelineMarkupRows({ pageId: Number(a.id) })).length).toBe(1);
    expect(await engine.rewriteTimelineRow(Number(b.id), rewrite)).toBeUndefined();
    expect(await row(id)).toEqual({ source: 'src <!--', summary: 'Summary <!-- x -->', detail: 'detail -->' });
    await engine.rewriteTimelineRow(Number(a.id), rewrite);
    expect(await row(id)).toEqual({ source: 'src', summary: 'Summary x', detail: 'detail' });
    expect(await engine.listTimelineMarkupRows({ pageId: Number(a.id) })).toEqual([]);
  },
// end smoke: rewriteTimelineRow
// smoke: setTakeSupersededBy
  setTakeSupersededBy: async () => {
    // Sets one take's pointer (read back through listTakePointers) and clears it with null; a missing row changes nothing.
    const page = await engine.putPage('smoke/settakesupersededby/p', { type: 'note', title: 'P', compiled_truth: 'body' });
    const pageId = Number(page.id);
    await engine.addTakesBatch([1, 2].map((n) => ({ page_id: pageId, row_num: n, claim: `Smoke supersede ${n}`, kind: 'take' as const, holder: 'world', weight: 0.5 })));
    const pointers = async () => (await engine.listTakePointers(pageId)).sort((a, b) => a.row_num - b.row_num).map((r) => r.superseded_by);
    await engine.setTakeSupersededBy(pageId, 1, 2);
    expect(await pointers()).toEqual([2, null]);
    await engine.setTakeSupersededBy(pageId, 9, 2);
    expect(await pointers()).toEqual([2, null]);
    await engine.setTakeSupersededBy(pageId, 1, null);
    expect(await pointers()).toEqual([null, null]);
    expect((await engine.listTakes({ page_id: pageId })).map((t) => t.claim).sort()).toEqual(['Smoke supersede 1', 'Smoke supersede 2']);
  },
// end smoke: setTakeSupersededBy
// smoke: supersedeDuplicateFacts
  supersedeDuplicateFacts: async () => {
    // Expires the named database-only copies as superseded by the kept fact while the kept fact is active, for facts stating the claim (visibility and fingerprint), and returns the ids it changed; a differently worded copy, an expired kept fact and another source change nothing.
    const src = 'cli:smoke-supersededuplicatefacts';
    const text = 'smoke supersede duplicate claim';
    const add = async (fact: string) => (await engine.insertFact({ fact, entity_slug: null, source: src, embedding: null }, { source_id: 'default' })).id;
    const kept = await add(text);
    const copy = await add(text);
    const worded = await add('smoke supersede different wording');
    const [{ fp }] = await engine.executeRaw<{ fp: string }>('SELECT gbrain_fact_fingerprint($1) AS fp', [text]);
    const state = async (id: number) => (await engine.executeRaw<{ live: boolean; superseded_by: number | null }>('SELECT expired_at IS NULL AS live, superseded_by FROM facts WHERE id = $1', [id]))[0];
    expect(await engine.supersedeDuplicateFacts('no-such-source', [copy], kept, 'private', fp)).toEqual([]);
    expect(await engine.supersedeDuplicateFacts('default', [copy], kept, 'world', fp)).toEqual([]);
    expect(await engine.supersedeDuplicateFacts('default', [worded], kept, 'private', fp)).toEqual([]);
    expect(await state(copy)).toEqual({ live: true, superseded_by: null });
    expect(await engine.supersedeDuplicateFacts('default', [copy, worded], kept, 'private', fp)).toEqual([copy]);
    expect(await state(copy)).toEqual({ live: false, superseded_by: kept });
    expect(await state(worded)).toEqual({ live: true, superseded_by: null });
    expect(await engine.supersedeDuplicateFacts('default', [copy], kept, 'private', fp)).toEqual([]);
    const other = await add(text);
    await engine.expireFact(kept);
    expect(await engine.supersedeDuplicateFacts('default', [other], kept, 'private', fp)).toEqual([]);
  },
// end smoke: supersedeDuplicateFacts
// smoke: upsertTakeHorizon
  upsertTakeHorizon: async () => {
    // Sets a take's horizon (read back through listTakeHorizons), replaces it on a second call, and refuses a take that does not exist.
    const page = await engine.putPage('smoke/upserttakehorizon/p', { type: 'note', title: 'P', compiled_truth: 'body' });
    await engine.addTakesBatch([{ page_id: Number(page.id), row_num: 1, claim: 'Smoke upsert will ship by 2027', kind: 'bet', holder: 'alice-example', weight: 0.6, since_date: '2023-02-01' }]);
    const id = (await engine.findTakeId(Number(page.id), 1))!;
    expect(await engine.listTakeHorizons([id])).toEqual([]);
    await engine.upsertTakeHorizon({ takeId: id, claimSha256: 'sha-one', horizonDate: '2027-12-31', basis: 'stated' });
    const [first] = await engine.listTakeHorizons([id]);
    expect(first).toMatchObject({ take_id: id, horizon_date: '2027-12-31', basis: 'stated', claim_sha256: 'sha-one', claim: 'Smoke upsert will ship by 2027' });
    expect(first.set_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    await engine.upsertTakeHorizon({ takeId: id, claimSha256: 'sha-two', horizonDate: '2028-06-30', basis: 'owner' });
    const rows = await engine.listTakeHorizons([id]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ horizon_date: '2028-06-30', basis: 'owner', claim_sha256: 'sha-two' });
    const refused = await engine.upsertTakeHorizon({ takeId: id + 30000, claimSha256: 'x', horizonDate: '2027-12-31', basis: 'owner' }).then(() => 'ok', (e: Error) => e.message);
    expect(refused).toContain('take_horizons_take_id_fkey');
  },
// end smoke: upsertTakeHorizon
