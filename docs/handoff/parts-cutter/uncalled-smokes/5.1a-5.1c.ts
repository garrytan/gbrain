// smoke-format: verbatim
// Seeded-PGLite smokes for the 69 UNCALLED members of 5.1a-5.1c, taken byte for byte from the part 5 cutter input
// (origin vorflux/part5-1-cutter-input 497d702dbb, test/engine-surface-coverage.test.ts; Ember ruling EMBER-cutter-p5-input:2106-PST).

// smoke: adjustGitHoldSummary
  adjustGitHoldSummary: async () => {
    // A summary adjusts only once its row exists (no row, no write); the count then moves by delta and never goes below 0.
    const src = 'smoke-g00-hold-adjust';
    const inc = 'smoke-g00-inc';
    const weights = { stale: 0, images: 0, fences: 0, concurrent: 0, stalled: 0, dirty: 0, drift: 0 };
    try {
      await engine.adjustGitHoldSummary(src, inc, 5, weights);
      expect(await engine.countGitHolds(src, inc)).toBe(0);
      expect(await engine.lockGitHoldSummary(src, inc)).toBe(0);
      await engine.adjustGitHoldSummary(src, inc, 3, weights);
      expect(await engine.countGitHolds(src, inc)).toBe(3);
      await engine.adjustGitHoldSummary(src, inc, -10, weights);
      expect(await engine.countGitHolds(src, inc)).toBe(0);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE fingerprint LIKE 'smoke-g00-hold-adjust:%'`);
    }
  },

// end smoke: adjustGitHoldSummary

// smoke: clearOntologySlots
  clearOntologySlots: async () => {
    // A conversation-extractor fact keeps its row but gives up its ontology slot; any other ontology fact is untouched.
    const src = 'smoke-g00-clear-slots';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const conv = await engine.insertFact({ fact: 'smoke-g00 conversation slot', source: 'cli:extract-conversation-facts', entity_slug: 'smoke-g00/e' }, { source_id: src });
      const onto = await engine.insertFact({ fact: 'smoke-g00 ontology slot', source: 'smoke-g00', entity_slug: 'smoke-g00/e' }, { source_id: src });
      await engine.executeRaw(`UPDATE facts SET dimension='role', value='advisor', value_hash='smoke-g00-h', dim_status='ok' WHERE id = ANY($1::bigint[])`, [[conv.id, onto.id]]);
      expect(await engine.clearOntologySlots([])).toBeUndefined();
      await engine.clearOntologySlots([conv.id, onto.id]);
      const rows = await engine.executeRaw<{ id: string; dimension: string | null; value: string | null; value_hash: string | null; dim_status: string | null }>(
        `SELECT id, dimension, value, value_hash, dim_status FROM facts WHERE source_id = $1`, [src]);
      expect(rows).toHaveLength(2);
      const convRow = rows.find((r) => Number(r.id) === conv.id)!;
      expect([convRow.dimension, convRow.value, convRow.value_hash, convRow.dim_status]).toEqual([null, null, null, null]);
      const ontoRow = rows.find((r) => Number(r.id) === onto.id)!;
      expect(ontoRow.dimension).toBe('role');
      expect(ontoRow.value_hash).toBe('smoke-g00-h');
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },

// end smoke: clearOntologySlots

// smoke: countGitHolds
  countGitHolds: async () => {
    // No summary row counts as 0; the count reads back what the summary holds, per source incarnation.
    const src = 'smoke-g00-hold-count';
    const weights = { stale: 0, images: 0, fences: 0, concurrent: 0, stalled: 0, dirty: 0, drift: 0 };
    try {
      expect(await engine.countGitHolds(src, 'smoke-g00-inc-a')).toBe(0);
      await engine.lockGitHoldSummary(src, 'smoke-g00-inc-a');
      await engine.adjustGitHoldSummary(src, 'smoke-g00-inc-a', 2, weights);
      const n = await engine.countGitHolds(src, 'smoke-g00-inc-a');
      expect(typeof n).toBe('number');
      expect(n).toBe(2);
      // Another incarnation of the same source has its own summary.
      expect(await engine.countGitHolds(src, 'smoke-g00-inc-b')).toBe(0);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE fingerprint LIKE 'smoke-g00-hold-count:%'`);
    }
  },

// end smoke: countGitHolds

// smoke: deleteGitHoldRow
  deleteGitHoldRow: async () => {
    // A written hold reads back; deleting it removes only that path, and deleting a missing hold is a no-op.
    const src = 'smoke-g00-hold-delete';
    const inc = 'smoke-g00-inc';
    try {
      await engine.writeGitHoldRow(src, inc, 'a.md', { source_id: src, incarnation: inc, code: 'smoke' });
      await engine.writeGitHoldRow(src, inc, 'b.md', { source_id: src, incarnation: inc, code: 'smoke' });
      expect(await engine.readGitHoldRow(src, inc, 'a.md')).toMatchObject({ code: 'smoke' });
      expect(await engine.deleteGitHoldRow(src, inc, 'a.md')).toBeUndefined();
      expect(await engine.readGitHoldRow(src, inc, 'a.md')).toBeNull();
      expect(await engine.readGitHoldRow(src, inc, 'b.md')).toMatchObject({ code: 'smoke' });
      await engine.deleteGitHoldRow(src, inc, 'a.md');
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE fingerprint LIKE 'smoke-g00-hold-delete:%'`);
    }
  },

// end smoke: deleteGitHoldRow

// smoke: deleteRekeyLosers
  deleteRekeyLosers: async () => {
    // Deletes the named ontology rows (dimension set) and leaves a named non-ontology row alone.
    const src = 'smoke-g00-delete-losers';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const onto = await engine.insertFact({ fact: 'smoke-g00 loser ontology', source: 'smoke-g00', entity_slug: 'smoke-g00/e' }, { source_id: src });
      const plain = await engine.insertFact({ fact: 'smoke-g00 loser plain', source: 'smoke-g00', entity_slug: 'smoke-g00/e' }, { source_id: src });
      await engine.executeRaw(`UPDATE facts SET dimension='role', value='advisor', value_hash='smoke-g00-h', dim_status='ok' WHERE id = $1`, [onto.id]);
      expect(await engine.deleteRekeyLosers([])).toBeUndefined();
      await engine.deleteRekeyLosers([onto.id, plain.id]);
      const left = await engine.executeRaw<{ id: string }>(`SELECT id FROM facts WHERE source_id = $1`, [src]);
      expect(left.map((r) => Number(r.id))).toEqual([plain.id]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },

// end smoke: deleteRekeyLosers

// smoke: expireFactAtDate
  expireFactAtDate: async () => {
    // Ends an active fact on the given day and expires it; an already-expired fact is left as it was.
    const src = 'smoke-g00-expire-date';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const { id } = await engine.insertFact({ fact: 'smoke-g00 expire at date', source: 'smoke-g00', valid_from: new Date('2020-01-01T12:00:00Z') }, { source_id: src });
      const read = () => engine.executeRaw<{ expired: boolean; day: string | null }>(
        `SELECT expired_at IS NOT NULL AS expired, to_char(valid_until, 'YYYY-MM-DD') AS day FROM facts WHERE id = $1`, [id]);
      expect((await read())[0]).toEqual({ expired: false, day: null });
      expect(await engine.expireFactAtDate(id, '2021-03-04')).toBeUndefined();
      expect((await read())[0]).toEqual({ expired: true, day: '2021-03-04' });
      await engine.expireFactAtDate(id, '2022-05-06');
      expect((await read())[0]).toEqual({ expired: true, day: '2021-03-04' });
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },

// end smoke: expireFactAtDate

// smoke: expireFactSuperseded
  expireFactSuperseded: async () => {
    // An explicit valid-until ends the fact there; null ends it now, never before it began; an expired fact is left alone.
    const src = 'smoke-g00-expire-superseded';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const a = await engine.insertFact({ fact: 'smoke-g00 superseded explicit', source: 'smoke-g00', valid_from: new Date('2020-01-01T00:00:00Z') }, { source_id: src });
      const b = await engine.insertFact({ fact: 'smoke-g00 superseded now', source: 'smoke-g00', valid_from: new Date('2020-01-01T00:00:00Z') }, { source_id: src });
      const read = (id: number) => engine.executeRaw<{ expired: boolean; until: string | null; before_now: boolean | null }>(
        `SELECT expired_at IS NOT NULL AS expired, to_char(valid_until AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS') AS until,
                valid_until <= now() AS before_now FROM facts WHERE id = $1`, [id]);
      expect(await engine.expireFactSuperseded(a.id, '2021-06-07T08:09:10Z')).toBeUndefined();
      expect((await read(a.id))[0]).toMatchObject({ expired: true, until: '2021-06-07T08:09:10' });
      await engine.expireFactSuperseded(b.id, null);
      expect((await read(b.id))[0]).toMatchObject({ expired: true, before_now: true });
      await engine.expireFactSuperseded(a.id, '2023-01-01T00:00:00Z');
      expect((await read(a.id))[0]!.until).toBe('2021-06-07T08:09:10');
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },

// end smoke: expireFactSuperseded

// smoke: gitDurabilityStore
  gitDurabilityStore: async () => {
    // The store carries the managed Git durability statements; on a brain with no worktrees every read is empty.
    const store = await engine.gitDurabilityStore();
    for (const fn of ['bound', 'planCatchUp', 'requeueCatchUp', 'setHostBindingDurability', 'parkedPushRequests', 'formerWorktreeHolds', 'requeueParkedEffect', 'hostBindingPaths', 'failedGitWorktrees'] as const) {
      expect(typeof store[fn]).toBe('function');
    }
    expect(await store.hostBindingPaths()).toEqual([]);
    expect(await store.failedGitWorktrees()).toEqual([]);
    expect(await store.parkedPushRequests('00000000-0000-4000-8000-0000000000a0', ['smoke-g00'])).toEqual([]);
  },

// end smoke: gitDurabilityStore

// smoke: groupPublishStore
  groupPublishStore: async () => {
    // The store carries the grouped-publication statements; unknown requests, worktrees and sources read as absent.
    const store = await engine.groupPublishStore();
    for (const fn of ['claimFollowers', 'renewClaims', 'markDispatched', 'recoveryBlocked', 'startPublication', 'completeGroup', 'hostBinding', 'requestState', 'sourceTrustConfig', 'importRoots'] as const) {
      expect(typeof store[fn]).toBe('function');
    }
    expect(await store.requestState('smoke-g00', 'smoke-g00', '00000000-0000-4000-8000-0000000000a1')).toBeNull();
    expect(await store.hostBinding('00000000-0000-4000-8000-0000000000a2')).toEqual([]);
    expect(await store.sourceTrustConfig('smoke-g00-no-such-source')).toEqual([]);
    const known = await store.sourceTrustConfig('default');
    expect(known).toHaveLength(1);
    expect(known[0]!.config).not.toBeNull();
  },

// end smoke: groupPublishStore

// smoke: hasCoveringFactWithdrawal
  hasCoveringFactWithdrawal: async () => {
    // False for a claim nothing withdrew; true once a ledger row for that claim exists, for '*' or the named subject only.
    const src = 'smoke-g00-withdrawal';
    const claim = 'smoke-g00 withdrawn claim';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const [{ h }] = await engine.executeRaw<{ h: string }>(`SELECT gbrain_fact_fingerprint($1) AS h`, [claim]);
      expect(await engine.hasCoveringFactWithdrawal(src, 'private', h, claim, 'smoke-g00/e')).toBe(false);
      expect(await engine.insertFactWithdrawal(src, 'private', claim, 'smoke-g00/e', null)).toBe(true);
      expect(await engine.hasCoveringFactWithdrawal(src, 'private', h, claim, 'smoke-g00/e')).toBe(true);
      // Another subject, another visibility, and another source are not covered.
      expect(await engine.hasCoveringFactWithdrawal(src, 'private', h, claim, 'smoke-g00/other')).toBe(false);
      expect(await engine.hasCoveringFactWithdrawal(src, 'world', h, claim, 'smoke-g00/e')).toBe(false);
      expect(await engine.hasCoveringFactWithdrawal('default', 'private', h, claim, 'smoke-g00/e')).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },

// end smoke: hasCoveringFactWithdrawal

// smoke: hasSharedSkillPack
  hasSharedSkillPack: async () => {
    // False for a source incarnation that publishes no shared skillpack, the seeded source's included.
    const [{ incarnation }] = await engine.executeRaw<{ incarnation: string }>(`SELECT incarnation::text AS incarnation FROM sources WHERE id = 'default'`);
    expect(await engine.hasSharedSkillPack('default', incarnation)).toBe(false);
    expect(await engine.hasSharedSkillPack('smoke-g00-no-such-source', '00000000-0000-4000-8000-0000000000a3')).toBe(false);
  },

// end smoke: hasSharedSkillPack

// smoke: insertRetrievalEvents
  insertRetrievalEvents: async () => {
    // An empty batch is a no-op; an event is stored with its op and client, its page by rank, and a repeat is ignored.
    const id = 'smoke-g00-retrieval-event';
    try {
      expect(await engine.insertRetrievalEvents([])).toBeUndefined();
      const event = {
        id,
        client_id: 'smoke-g00',
        op: 'search',
        pages: [
          { source_id: 'default', slug: 'wiki/vc/fund-b', content_hash: null, rank: 1, cited: true },
          { source_id: 'default', slug: 'wiki/vc/no-such-page', content_hash: null, rank: 2, cited: false },
        ],
        links: [],
      };
      await engine.insertRetrievalEvents([event]);
      await engine.insertRetrievalEvents([event]);
      const events = await engine.executeRaw<{ client_id: string; op: string }>(`SELECT client_id, op FROM retrieval_events WHERE id = $1`, [id]);
      expect(events).toEqual([{ client_id: 'smoke-g00', op: 'search' }]);
      const pages = await engine.executeRaw<{ slug: string; rank: number; cited: boolean }>(
        `SELECT slug, rank, cited FROM retrieval_event_pages WHERE event_id = $1 ORDER BY rank`, [id]);
      // The page whose row is gone is skipped.
      expect(pages).toEqual([{ slug: 'wiki/vc/fund-b', rank: 1, cited: true }]);
    } finally {
      await engine.executeRaw(`DELETE FROM retrieval_events WHERE id = $1`, [id]);
    }
  },

// end smoke: insertRetrievalEvents

// smoke: isAccessStateUnreadable
  isAccessStateUnreadable: async () => {
    // The in-memory owner role can read the folder access tables.
    expect(await engine.isAccessStateUnreadable()).toBe(false);
  },

// end smoke: isAccessStateUnreadable

// smoke: listAccessMemberRows
  listAccessMemberRows: async () => {
    // A row list either way; removed members only add to the full list, never to the live one.
    const live = await engine.listAccessMemberRows(false);
    const all = await engine.listAccessMemberRows(true);
    expect(Array.isArray(live)).toBe(true);
    expect(Array.isArray(all)).toBe(true);
    expect(all.length).toBeGreaterThanOrEqual(live.length);
    for (const row of live) {
      expect(typeof row.id).toBe('string');
      expect(row.tombstoned_at).toBeNull();
      expect(Array.isArray(row.groups)).toBe(true);
    }
  },

// end smoke: listAccessMemberRows

// smoke: listDerivedOriginParks
  listDerivedOriginParks: async () => {
    // Only a park whose page is still a tombstone is listed: an unknown op is empty, and a park for a page that is not there is skipped.
    const op = 'smoke-g00-derived-origin';
    try {
      expect(await engine.listDerivedOriginParks(op)).toEqual([]);
      await engine.writeOpCheckpointRecords(op, [{ fingerprint: '2147483000', record: { smoke: 'g00' } }]);
      expect(await engine.listDerivedOriginParks(op)).toEqual([]);
      // A live seeded page is no tombstone either.
      await engine.writeOpCheckpointRecords(op, [{ fingerprint: String(fundAPageId), record: { smoke: 'g00' } }]);
      expect(await engine.listDerivedOriginParks(op)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = $1`, [op]);
    }
  },

// end smoke: listDerivedOriginParks

// smoke: listFenceCensusSources
  listFenceCensusSources: async () => {
    // Live sources with an incarnation, by id; a source list narrows it, an unknown id matches nothing.
    const all = await engine.listFenceCensusSources(null);
    const def = all.find((s) => s.id === 'default');
    expect(def).toBeDefined();
    expect(def!.incarnation).toMatch(/^[0-9a-f-]{36}$/);
    expect(def!.local_path).toBeNull();
    expect(all.map((s) => s.id)).toEqual([...all.map((s) => s.id)].sort());
    expect((await engine.listFenceCensusSources(['default'])).map((s) => s.id)).toEqual(['default']);
    expect(await engine.listFenceCensusSources(['smoke-g00-no-such-source'])).toEqual([]);
    expect(await engine.listFenceCensusSources([])).toEqual([]);
  },

// end smoke: listFenceCensusSources

// smoke: listFenceRetireCandidates
  listFenceRetireCandidates: async () => {
    // A fact the incoming fence does not hold at the same row number, claim and visibility is a candidate; a matching one is not.
    const src = 'smoke-g00-fence-retire';
    const slug = 'smoke-g00/fence-page';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const out = await engine.insertFacts(
        [
          { row_num: 1, source_markdown_slug: slug, fact: 'smoke-g00 fence fact one', source: 'smoke-g00', visibility: 'private' },
          { row_num: 2, source_markdown_slug: slug, fact: 'smoke-g00 fence fact two', source: 'smoke-g00', visibility: 'private' },
        ],
        { source_id: src });
      expect(out.inserted).toBe(2);
      // No incoming fence: both rows would retire, in row-number order.
      const none = await engine.listFenceRetireCandidates({ sourceId: src, slug, incoming: '[]' });
      expect(none.map((c) => c.id)).toEqual(out.ids);
      expect(none.map((c) => c.row_num)).toEqual([1, 2]);
      // The fence holds row 1 unchanged: only row 2 is a candidate.
      const held = await engine.listFenceRetireCandidates({
        sourceId: src, slug, incoming: JSON.stringify([{ row_num: 1, fact: 'smoke-g00 fence fact one', visibility: 'private' }]) });
      expect(held.map((c) => c.id)).toEqual([out.ids[1]]);
      // Another slug has no facts.
      expect(await engine.listFenceRetireCandidates({ sourceId: src, slug: 'smoke-g00/other', incoming: '[]' })).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },

// end smoke: listFenceRetireCandidates

// smoke: listLiveSlugSourceIds
  listLiveSlugSourceIds: async () => {
    // The sources holding a live page at the slug; an unknown slug has none.
    expect(await engine.listLiveSlugSourceIds('wiki/vc/fund-a')).toEqual(['default']);
    expect(await engine.listLiveSlugSourceIds('smoke-g00/no-such-page')).toEqual([]);
  },

// end smoke: listLiveSlugSourceIds

// smoke: listRekeyLosers
  listRekeyLosers: async () => {
    // Of two ontology facts that would share a key once one moves onto the other's entity, the expired one loses to the active one.
    const src = 'smoke-g00-rekey-losers';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const from = await engine.insertFact({ fact: 'smoke-g00 rekey moving', source: 'smoke-g00', entity_slug: 'smoke-g00/from', valid_from: new Date('2020-01-01T00:00:00Z') }, { source_id: src });
      const to = await engine.insertFact({ fact: 'smoke-g00 rekey at target', source: 'smoke-g00', entity_slug: 'smoke-g00/to', valid_from: new Date('2020-01-01T00:00:00Z') }, { source_id: src });
      await engine.executeRaw(`UPDATE facts SET dimension='role', value='advisor', value_hash='smoke-g00-h', dim_status='ok', source_markdown_slug='smoke-g00/page' WHERE id = ANY($1::bigint[])`, [[from.id, to.id]]);
      await engine.executeRaw(`UPDATE facts SET expired_at = now() WHERE id = $1`, [to.id]);
      const move = { where: 'f.entity_slug = $2', entity: '$3::text', sms: 'f.source_markdown_slug', params: ['smoke-g00/from', 'smoke-g00/to'] as [unknown, unknown] };
      const losers = await engine.listRekeyLosers(src, move);
      expect(losers.map((l) => ({ id: Number(l.id), keep: Number(l.keep) }))).toEqual([{ id: to.id, keep: from.id }]);
      // A move that selects nothing drops nothing, and an unknown source has no losers.
      expect(await engine.listRekeyLosers(src, { ...move, params: ['smoke-g00/none', 'smoke-g00/to'] })).toEqual([]);
      expect(await engine.listRekeyLosers('smoke-g00-no-such-source', move)).toEqual([]);
      // A shape outside the closed set is refused.
      await expect(engine.listRekeyLosers(src, { ...move, where: 'true' })).rejects.toThrow(/supported shapes/);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },

// end smoke: listRekeyLosers

// smoke: listRequestsForSlugs
  listRequestsForSlugs: async () => {
    // Requests that still hold an intent under the slugs; none exist for the seeded pages or for no slugs.
    expect(await engine.listRequestsForSlugs('default', ['wiki/vc/fund-a', 'wiki/vc/fund-b'], 10, '0')).toEqual([]);
    expect(await engine.listRequestsForSlugs('default', [], 10, '0')).toEqual([]);
    expect(await engine.listRequestsForSlugs('smoke-g00-no-such-source', ['wiki/vc/fund-a'], 10, '0')).toEqual([]);
  },

// end smoke: listRequestsForSlugs

// smoke: listRevivalPages
  listRevivalPages: async () => {
    // Lists the soft-deleted pages at a slug, by source; a live page and an unknown slug list none.
    const src = 'smoke-g00-revival';
    const slug = 'smoke-g00/revival-page';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      expect(await engine.listRevivalPages('wiki/vc/fund-a', null)).toEqual([]);
      const page = await engine.putPage(slug, { type: 'note', title: 'Revival', compiled_truth: 'smoke-g00 revival.' }, { sourceId: src });
      expect(await engine.listRevivalPages(slug, null)).toEqual([]);
      await engine.softDeletePage(slug, { sourceId: src });
      expect(await engine.listRevivalPages(slug, null)).toEqual([{ id: page.id, source_id: src }]);
      expect(await engine.listRevivalPages(slug, src)).toEqual([{ id: page.id, source_id: src }]);
      expect(await engine.listRevivalPages(slug, 'default')).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },

// end smoke: listRevivalPages

// smoke: listSourceCheckpointRecords
  listSourceCheckpointRecords: async () => {
    // The first record of each checkpoint of the op, by fingerprint; a source list keeps the records naming those sources.
    const op = 'smoke-g00-source-checkpoints';
    try {
      expect(await engine.listSourceCheckpointRecords(op, null)).toEqual([]);
      await engine.writeOpCheckpointRecords(op, [
        { fingerprint: 'smoke-g00:b', record: { source_id: 'smoke-g00-s1', n: 2 } },
        { fingerprint: 'smoke-g00:a', record: { source_id: 'smoke-g00-s2', n: 1 } },
      ]);
      const all = await engine.listSourceCheckpointRecords<{ source_id: string; n: number }>(op, null);
      expect(all.map((r) => r.fingerprint)).toEqual(['smoke-g00:a', 'smoke-g00:b']);
      expect(all[0]!.record).toEqual({ source_id: 'smoke-g00-s2', n: 1 });
      const one = await engine.listSourceCheckpointRecords<{ source_id: string; n: number }>(op, ['smoke-g00-s1']);
      expect(one).toEqual([{ fingerprint: 'smoke-g00:b', record: { source_id: 'smoke-g00-s1', n: 2 } }]);
      expect(await engine.listSourceCheckpointRecords(op, [])).toEqual([]);
      expect(await engine.listSourceCheckpointRecords('smoke-g00-other-op', null)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = $1`, [op]);
    }
  },

// end smoke: listSourceCheckpointRecords

// smoke: listUnattributedFacts
  listUnattributedFacts: async () => {
    // Active facts with no entity in the listed sources, newest id first; worldOnly keeps world-visible ones; paging cuts the list.
    const src = 'smoke-g00-unattributed';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const opts = { sourceIds: [src], worldOnly: false, excludePrivateProvenance: false, limit: 10, offset: 0 };
      expect(await engine.listUnattributedFacts(opts)).toEqual([]);
      const world = await engine.insertFact({ fact: 'smoke-g00 unattributed world', source: 'smoke-g00', visibility: 'world' }, { source_id: src });
      const priv = await engine.insertFact({ fact: 'smoke-g00 unattributed private', source: 'smoke-g00', visibility: 'private' }, { source_id: src });
      await engine.insertFact({ fact: 'smoke-g00 attributed', source: 'smoke-g00', entity_slug: 'smoke-g00/e' }, { source_id: src });
      const rows = await engine.listUnattributedFacts(opts);
      expect(rows.map((r) => Number(r.id))).toEqual([priv.id, world.id].sort((a, b) => b - a));
      expect(rows.every((r) => r.source_id === src)).toBe(true);
      expect(rows.map((r) => r.fact).sort()).toEqual(['smoke-g00 unattributed private', 'smoke-g00 unattributed world']);
      const worldOnly = await engine.listUnattributedFacts({ ...opts, worldOnly: true });
      expect(worldOnly.map((r) => Number(r.id))).toEqual([world.id]);
      expect(worldOnly[0]!.visibility).toBe('world');
      expect(await engine.listUnattributedFacts({ ...opts, limit: 1, offset: 1 })).toHaveLength(1);
      expect(await engine.listUnattributedFacts({ ...opts, offset: 2 })).toEqual([]);
      // The seeded source holds none of these facts.
      expect((await engine.listUnattributedFacts({ ...opts, sourceIds: ['default'] })).some((r) => r.fact.startsWith('smoke-g00'))).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },

// end smoke: listUnattributedFacts

// smoke: listWantedPages
  listWantedPages: async () => {
    // Missing link targets with how many pages reference them; a target that has a live page is no longer wanted.
    const src = 'smoke-g00-wanted';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      expect(await engine.listWantedPages({ sourceId: src, limit: 10, offset: 0 })).toEqual({ total: 0, rows: [] });
      const origin = await engine.putPage('smoke-g00/wanted-origin', { type: 'note', title: 'Origin', compiled_truth: 'smoke-g00 wanted.' }, { sourceId: src });
      await engine.executeRaw(
        `INSERT INTO wanted_links(origin_page_id, source_id, producer, ref_kind, target_source_id, target_ref, link_type, checked_at)
         VALUES ($1, $2, 'body', 'slug', $2, 'smoke-g00/missing-target', 'mentions', now())`, [origin.id, src]);
      const wanted = await engine.listWantedPages({ sourceId: src, limit: 10, offset: 0 });
      expect(wanted.total).toBe(1);
      expect(wanted.rows).toHaveLength(1);
      expect(wanted.rows[0]).toMatchObject({
        target: 'smoke-g00/missing-target', target_source_id: src, ref_kind: 'slug', referenced_by: 1,
        sample_origins: [{ slug: 'smoke-g00/wanted-origin', source_id: src }], link_types: ['mentions'], existing_matches: [],
      });
      expect(await engine.listWantedPages({ sourceIds: [src], limit: 10, offset: 1 })).toMatchObject({ total: 1, rows: [] });
      // Scoped to the seeded source, this source's wants do not show.
      const seeded = await engine.listWantedPages({ sourceId: 'default', limit: 10, offset: 0 });
      expect(seeded.rows.some((r) => r.target === 'smoke-g00/missing-target')).toBe(false);
      // Once the target page exists it is no longer wanted.
      await engine.putPage('smoke-g00/missing-target', { type: 'note', title: 'Target', compiled_truth: 'smoke-g00 target.' }, { sourceId: src });
      expect(await engine.listWantedPages({ sourceId: src, limit: 10, offset: 0 })).toEqual({ total: 0, rows: [] });
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listWantedPages

// smoke: lockGitHoldSummary
  lockGitHoldSummary: async () => {
    // Creates the summary row when missing (count 0), touches it otherwise; adjustGitHoldSummary moves the count
    // the next lock returns. Keyed by (source, incarnation) text only, so no source row is needed.
    const src = 'smoke-g01-lock';
    const inc = 'smoke-g01-inc';
    try {
      expect(await engine.lockGitHoldSummary(src, inc)).toBe(0);
      expect(await engine.countGitHolds(src, inc)).toBe(0);
      await engine.adjustGitHoldSummary(src, inc, 2, { stale: 0, images: 0, fences: 0, concurrent: 0, stalled: 0, dirty: 0, drift: 0 });
      expect(await engine.lockGitHoldSummary(src, inc)).toBe(2);
      // Another incarnation of the same source is a separate summary row.
      expect(await engine.lockGitHoldSummary(src, 'smoke-g01-inc-other')).toBe(0);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE fingerprint LIKE 'smoke-g01-lock:%'`);
    }
  },
// end smoke: lockGitHoldSummary

// smoke: nextLivePageAfter
  nextLivePageAfter: async () => {
    // The first live page past an id, in id order; null once no live page is left.
    const next = await engine.nextLivePageAfter(fundAPageId - 1);
    expect(next).not.toBeNull();
    expect(next!.id).toBeGreaterThanOrEqual(fundAPageId);
    expect(typeof next!.slug).toBe('string');
    expect(next!.source_id).toBe('default');
    const following = await engine.nextLivePageAfter(next!.id);
    if (following) expect(following.id).toBeGreaterThan(next!.id);
    expect(await engine.nextLivePageAfter(1_000_000_000)).toBeNull();
  },
// end smoke: nextLivePageAfter

// smoke: readAdmittedWriteRequests
  readAdmittedWriteRequests: async () => {
    // No journal row of this principal: [] for either filter, and an empty id list short-circuits in SQL to [].
    const ids = ['00000000-0000-4000-8000-0000000091a1'];
    expect(await engine.readAdmittedWriteRequests('smoke-g01-principal', 'smoke-g01-id', ids, false)).toEqual([]);
    expect(await engine.readAdmittedWriteRequests('smoke-g01-principal', 'smoke-g01-id', ids, true)).toEqual([]);
    expect(await engine.readAdmittedWriteRequests('smoke-g01-principal', 'smoke-g01-id', [], false)).toEqual([]);
  },
// end smoke: readAdmittedWriteRequests

// smoke: readBeliefTombstones
  readBeliefTombstones: async () => {
    // Fact and take purge fingerprints of the source come back (either list names them); unnamed or other-source ones do not.
    const src = 'smoke-g01-tomb';
    await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ($1, $1)`, [src]);
    try {
      expect(await engine.readBeliefTombstones(src, ['smoke-g01-fact'], ['smoke-g01-take'])).toEqual([]);
      await engine.executeRaw(`INSERT INTO fact_purges (source_id, visibility, subject, fact_hash) VALUES ($1, 'private', '*', 'smoke-g01-fact')`, [src]);
      await engine.executeRaw(`INSERT INTO take_purges (source_id, subject, claim_hash) VALUES ($1, '*', 'smoke-g01-take')`, [src]);
      const hit = await engine.readBeliefTombstones(src, ['smoke-g01-fact', 'smoke-g01-unpurged'], ['smoke-g01-take']);
      expect([...hit].sort()).toEqual(['smoke-g01-fact', 'smoke-g01-take']);
      expect(await engine.readBeliefTombstones(src, ['smoke-g01-unpurged'], [])).toEqual([]);
      expect(await engine.readBeliefTombstones('default', ['smoke-g01-fact'], ['smoke-g01-take'])).toEqual([]);
      expect(await engine.readBeliefTombstones(src, [], [])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]); // cascades the purge rows
    }
  },
// end smoke: readBeliefTombstones

// smoke: readCallerPageAccess
  readCallerPageAccess: async () => {
    // One row per (source, slug) that names a page row; a slug with no row is absent. The local caller reads the seeded pages.
    const pages = [
      { source_id: 'default', slug: 'wiki/vc/fund-a' },
      { source_id: 'default', slug: 'smoke-g01/missing' },
    ];
    for (const policy of ['read', 'access'] as const) {
      const rows = await engine.readCallerPageAccess(pages, { policy });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toEqual({ source_id: 'default', slug: 'wiki/vc/fund-a', readable: true });
    }
    expect(await engine.readCallerPageAccess([], { policy: 'read' })).toEqual([]);
  },
// end smoke: readCallerPageAccess

// smoke: readDatabaseClock
  readDatabaseClock: async () => {
    // A UTC ISO string with microseconds that tracks the wall clock.
    const at = await engine.readDatabaseClock();
    expect(at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
    expect(Math.abs(Date.parse(at) - Date.now())).toBeLessThan(5 * 60_000);
    expect(Date.parse(await engine.readDatabaseClock())).toBeGreaterThanOrEqual(Date.parse(at));
  },
// end smoke: readDatabaseClock

// smoke: readGitHoldCodeCountRows
  readGitHoldCodeCountRows: async () => {
    // Current-incarnation holds of a listed source counted per code (null code for a record without one).
    const src = 'smoke-g01-codes';
    await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ($1, $1)`, [src]);
    try {
      const [{ inc }] = await engine.executeRaw<{ inc: string }>(`SELECT incarnation::text AS inc FROM sources WHERE id = $1`, [src]);
      expect(await engine.readGitHoldCodeCountRows([])).toEqual([]);
      expect(await engine.readGitHoldCodeCountRows([src])).toEqual([]);
      await engine.writeGitHoldRow(src, inc, 'a.md', { source_id: src, incarnation: inc, path: 'a.md', code: 'smoke_g01_code' });
      await engine.writeGitHoldRow(src, inc, 'b.md', { source_id: src, incarnation: inc, path: 'b.md', code: 'smoke_g01_code' });
      await engine.writeGitHoldRow(src, inc, 'c.md', { source_id: src, incarnation: inc, path: 'c.md' });
      // A hold of a stale incarnation is not counted.
      await engine.writeGitHoldRow(src, 'smoke-g01-old-inc', 'd.md', { source_id: src, incarnation: 'smoke-g01-old-inc', path: 'd.md', code: 'smoke_g01_code' });
      const rows = await engine.readGitHoldCodeCountRows([src]);
      expect(rows).toHaveLength(2);
      expect(rows.find(r => r.code === 'smoke_g01_code')).toEqual({ source_id: src, code: 'smoke_g01_code', n: 2 });
      expect(rows.find(r => r.code === null)).toEqual({ source_id: src, code: null, n: 1 });
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE fingerprint LIKE $1`, [`${src}:%`]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: readGitHoldCodeCountRows

// smoke: readGitHoldListingRows
  readGitHoldListingRows: async () => {
    // A source with outstanding holds (summary count above 0) lists its first `limit` records by fingerprint; none listed -> one null-record row.
    const src = 'smoke-g01-listing';
    await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ($1, $1)`, [src]);
    try {
      const [{ inc }] = await engine.executeRaw<{ inc: string }>(`SELECT incarnation::text AS inc FROM sources WHERE id = $1`, [src]);
      const weights = { stale: 0, images: 0, fences: 0, concurrent: 0, stalled: 0, dirty: 0, drift: 0 };
      expect(await engine.readGitHoldListingRows([], 5)).toEqual([]);
      expect(await engine.readGitHoldListingRows([src], 5)).toEqual([]); // no summary, no row
      await engine.lockGitHoldSummary(src, inc);
      expect(await engine.readGitHoldListingRows([src], 5)).toEqual([]); // count 0 is not outstanding
      await engine.writeGitHoldRow(src, inc, 'b.md', { source_id: src, incarnation: inc, path: 'b.md' });
      await engine.writeGitHoldRow(src, inc, 'a.md', { source_id: src, incarnation: inc, path: 'a.md' });
      await engine.adjustGitHoldSummary(src, inc, 2, weights);
      const rows = await engine.readGitHoldListingRows<{ path: string }>([src], 5);
      expect(rows.map(r => r.record?.path)).toEqual(['a.md', 'b.md']);
      for (const r of rows) {
        expect(r.source_id).toBe(src);
        expect(r.incarnation).toBe(inc);
        expect(r.count).toBe(2);
      }
      const limited = await engine.readGitHoldListingRows<{ path: string }>([src], 1);
      expect(limited.map(r => r.record?.path)).toEqual(['a.md']);
      const none = await engine.readGitHoldListingRows([src], 0);
      expect(none).toEqual([{ source_id: src, incarnation: inc, count: 2, record: null }]);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE fingerprint LIKE $1`, [`${src}:%`]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: readGitHoldListingRows

// smoke: readGitHoldRecords
  readGitHoldRecords: async () => {
    // The hold records of each listed source's current incarnation, optionally narrowed to one run.
    const src = 'smoke-g01-records';
    await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ($1, $1)`, [src]);
    try {
      const [{ inc }] = await engine.executeRaw<{ inc: string }>(`SELECT incarnation::text AS inc FROM sources WHERE id = $1`, [src]);
      expect(await engine.readGitHoldRecords({ sourceIds: [src] })).toEqual([]);
      await engine.writeGitHoldRow(src, inc, 'b.md', { source_id: src, incarnation: inc, path: 'b.md', run_id: 'smoke-g01-run-2' });
      await engine.writeGitHoldRow(src, inc, 'a.md', { source_id: src, incarnation: inc, path: 'a.md', run_id: 'smoke-g01-run-1' });
      await engine.writeGitHoldRow(src, 'smoke-g01-old-inc', 'z.md', { source_id: src, incarnation: 'smoke-g01-old-inc', path: 'z.md' });
      const all = await engine.readGitHoldRecords<{ path: string }>({ sourceIds: [src] });
      expect(all.map(r => r.record.path)).toEqual(['a.md', 'b.md']);
      const byRun = await engine.readGitHoldRecords<{ path: string }>({ sourceIds: [src], runId: 'smoke-g01-run-2' });
      expect(byRun.map(r => r.record.path)).toEqual(['b.md']);
      expect(await engine.readGitHoldRecords({ sourceIds: [src], runId: 'smoke-g01-no-run' })).toEqual([]);
      // No filter reads every source; ours is among them.
      const everyone = await engine.readGitHoldRecords<{ source_id: string }>();
      expect(everyone.filter(r => r.record.source_id === src)).toHaveLength(2);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE fingerprint LIKE $1`, [`${src}:%`]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: readGitHoldRecords

// smoke: readGitHoldReportInputs
  readGitHoldReportInputs: async () => {
    // The summary counters (null without a summary row) and the source's mirror_read_only flag text (null when unset or absent).
    const src = 'smoke-g01-report';
    await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ($1, $1, '{"mirror_read_only": true}'::jsonb)`, [src]);
    try {
      const [{ inc }] = await engine.executeRaw<{ inc: string }>(`SELECT incarnation::text AS inc FROM sources WHERE id = $1`, [src]);
      const fp = `${src}:${inc}`;
      expect(await engine.readGitHoldReportInputs(src, fp)).toEqual({ summary: null, mirror: 'true' });
      await engine.lockGitHoldSummary(src, inc);
      await engine.adjustGitHoldSummary(src, inc, 3, { stale: 0, images: 2, fences: 1, concurrent: 0, stalled: 0, dirty: 0, drift: 0 });
      const { summary, mirror } = await engine.readGitHoldReportInputs(src, fp);
      expect(mirror).toBe('true');
      expect(summary).not.toBeNull();
      expect(Number(summary!.count)).toBe(3);
      expect(Number(summary!.images)).toBe(2);
      expect(Number(summary!.fences)).toBe(1);
      expect(Number(summary!.drift)).toBe(0);
      // An unknown source has no mirror flag; the default source does not set one.
      expect(await engine.readGitHoldReportInputs('smoke-g01-no-source', 'smoke-g01-no-source:x')).toEqual({ summary: null, mirror: null });
      expect((await engine.readGitHoldReportInputs('default', 'default:x')).mirror).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE fingerprint LIKE $1`, [`${src}:%`]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: readGitHoldReportInputs

// smoke: readGitHoldRetryRequest
  readGitHoldRetryRequest: async () => {
    // The retry request's keys for a source incarnation fingerprint; null when none is pending.
    const fp = 'smoke-g01-retry:inc';
    try {
      expect(await engine.readGitHoldRetryRequest(fp)).toBeNull();
      await engine.executeRaw(`INSERT INTO op_checkpoints(op, fingerprint, completed_keys) VALUES ('sync-hold-retry', $1, $2::text::jsonb)`,
        [fp, JSON.stringify([{ paths: ['a.md', 'b.md'] }])]);
      expect(await engine.readGitHoldRetryRequest(fp)).toEqual([{ paths: ['a.md', 'b.md'] }]);
      expect(await engine.readGitHoldRetryRequest('smoke-g01-retry:other')).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE fingerprint = $1`, [fp]);
    }
  },
// end smoke: readGitHoldRetryRequest

// smoke: readGitHoldRow
  readGitHoldRow: async () => {
    // The record stored at a path, as written; null for another path, incarnation or source.
    const src = 'smoke-g01-row';
    const inc = 'smoke-g01-inc';
    const record = { source_id: src, incarnation: inc, path: 'a.md', code: 'smoke_g01_code', n: 1 };
    try {
      expect(await engine.readGitHoldRow(src, inc, 'a.md')).toBeNull();
      await engine.writeGitHoldRow(src, inc, 'a.md', record);
      expect(await engine.readGitHoldRow<typeof record>(src, inc, 'a.md')).toEqual(record);
      expect(await engine.readGitHoldRow(src, inc, 'b.md')).toBeNull();
      expect(await engine.readGitHoldRow(src, 'smoke-g01-inc-other', 'a.md')).toBeNull();
      expect(await engine.readGitHoldRow('smoke-g01-row-other', inc, 'a.md')).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE fingerprint LIKE 'smoke-g01-row:%'`);
    }
  },
// end smoke: readGitHoldRow

// smoke: readGitImageHoldCountRows
  readGitImageHoldCountRows: async () => {
    // A listed source whose current-incarnation summary counts unsupported-image holds, with that count; others are absent.
    const src = 'smoke-g01-images';
    await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ($1, $1)`, [src]);
    try {
      const [{ inc }] = await engine.executeRaw<{ inc: string }>(`SELECT incarnation::text AS inc FROM sources WHERE id = $1`, [src]);
      expect(await engine.readGitImageHoldCountRows([])).toEqual([]);
      await engine.lockGitHoldSummary(src, inc);
      expect(await engine.readGitImageHoldCountRows([src])).toEqual([]); // summary exists but counts no images
      await engine.adjustGitHoldSummary(src, inc, 2, { stale: 0, images: 2, fences: 0, concurrent: 0, stalled: 0, dirty: 0, drift: 0 });
      expect(await engine.readGitImageHoldCountRows([src])).toEqual([{ source_id: src, images: 2 }]);
      expect(await engine.readGitImageHoldCountRows(['default'])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE fingerprint LIKE $1`, [`${src}:%`]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: readGitImageHoldCountRows

// smoke: readIncompleteSyncReceipt
  readIncompleteSyncReceipt: async () => {
    // No request journal row names this worktree: no blocking receipt (null), whatever the superseded list and settled ranges say.
    const worktreeId = '00000000-0000-4000-8000-0000000091a2';
    expect(await engine.readIncompleteSyncReceipt({ worktreeId, runId: 'smoke-g01-run', superseded: [], ranges: [] })).toBeNull();
    expect(await engine.readIncompleteSyncReceipt({
      worktreeId, runId: 'smoke-g01-run', superseded: ['00000000-0000-4000-8000-0000000091a3'], ranges: [[0, 4]],
    })).toBeNull();
  },
// end smoke: readIncompleteSyncReceipt

// smoke: readIncompleteSyncReceiptRows
  readIncompleteSyncReceiptRows: async () => {
    // Same spec as readIncompleteSyncReceipt; the list form answers [] when nothing blocks.
    const worktreeId = '00000000-0000-4000-8000-0000000091a2';
    expect(await engine.readIncompleteSyncReceiptRows({ worktreeId, runId: 'smoke-g01-run', superseded: [], ranges: [] })).toEqual([]);
    expect(await engine.readIncompleteSyncReceiptRows({
      worktreeId, runId: 'smoke-g01-run', superseded: ['00000000-0000-4000-8000-0000000091a3'], ranges: [[0, 4]],
    })).toEqual([]);
  },
// end smoke: readIncompleteSyncReceiptRows

// smoke: readLatestVersionId
  readLatestVersionId: async () => {
    // The page's newest version id (max of its versions), null when it keeps none or the page id is unknown.
    const versions = await engine.getVersions('wiki/vc/fund-a');
    const newest = versions.length ? Math.max(...versions.map(v => Number(v.id))) : null;
    expect(await engine.readLatestVersionId(fundAPageId)).toBe(newest);
    expect(await engine.readLatestVersionId(2_000_000_000)).toBeNull();
  },
// end smoke: readLatestVersionId

// smoke: readLegacyClaimFingerprints
  readLegacyClaimFingerprints: async () => {
    // Only a claim whose pre-v353 fingerprint differs AND names a recorded belief event of the source is returned:
    // empty input short-circuits, and a claim with no event of this source is absent.
    expect(await engine.readLegacyClaimFingerprints('default', [])).toEqual([]);
    expect(await engine.readLegacyClaimFingerprints('default', ['smoke-g01 claim', 'smoke-g01\u00a0claim'])).toEqual([]);
    expect(await engine.readLegacyClaimFingerprints('smoke-g01-no-source', ['smoke-g01 claim'])).toEqual([]);
  },
// end smoke: readLegacyClaimFingerprints

// smoke: readLiveSyncPassRows
  readLiveSyncPassRows: async () => {
    // The pass rows of the sources' live incarnations (null: every source) with the stored value, stamp and database clock.
    const src = 'smoke-g01-pass';
    await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ($1, $1)`, [src]);
    try {
      const [{ inc }] = await engine.executeRaw<{ inc: string }>(`SELECT incarnation::text AS inc FROM sources WHERE id = $1`, [src]);
      expect(await engine.readLiveSyncPassRows([])).toEqual([]);
      expect(await engine.readLiveSyncPassRows([src])).toEqual([]);
      expect(await engine.writeSyncPassRow(src, inc, { lease_token: 'smoke-g01-lease' }, { pin: true })).toBe(true);
      const rows = await engine.readLiveSyncPassRows<{ lease_token: string }>([src]);
      expect(rows).toHaveLength(1);
      expect(rows[0].source_id).toBe(src);
      expect(rows[0].value).toEqual({ lease_token: 'smoke-g01-lease' });
      expect(Number.isNaN(new Date(rows[0].updated_at).getTime())).toBe(false);
      expect(Number.isNaN(new Date(rows[0].read_at).getTime())).toBe(false);
      // A pass row of a stale incarnation is not live; null reads every source, ours included.
      await engine.writeSyncPassRow(src, 'smoke-g01-old-inc', { lease_token: 'smoke-g01-stale' }, { pin: true });
      expect(await engine.readLiveSyncPassRows([src])).toHaveLength(1);
      const every = await engine.readLiveSyncPassRows(null);
      expect(every.some(r => r.source_id === src)).toBe(true);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE fingerprint LIKE $1`, [`${src}:%`]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: readLiveSyncPassRows

// smoke: readOpCheckpointRecord
  readOpCheckpointRecord: async () => {
    // One checkpoint parent with its stored JSON, an ISO millisecond stamp and the freshness flag (null when not asked); null when absent.
    const op = 'smoke-g01-op-record';
    try {
      expect(await engine.readOpCheckpointRecord(op, 'fp1')).toBeNull();
      await engine.writeOpCheckpointRecords(op, [{ fingerprint: 'fp1', record: { a: 1 } }]);
      const asked = await engine.readOpCheckpointRecord(op, 'fp1', { freshWithinDays: 1 });
      expect(asked).not.toBeNull();
      expect(asked!.completed_keys).toEqual([{ a: 1 }]);
      expect(asked!.updated_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      expect(asked!.fresh).toBe(true);
      const unasked = await engine.readOpCheckpointRecord(op, 'fp1');
      expect(unasked!.fresh).toBeNull();
      expect(await engine.readOpCheckpointRecord(op, 'fp-missing')).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = $1`, [op]);
    }
  },
// end smoke: readOpCheckpointRecord

// smoke: readOpCheckpointRecords
  readOpCheckpointRecords: async () => {
    // The first record of each named parent, in no stated order; unknown fingerprints add nothing; empty input is [].
    const op = 'smoke-g01-op-records';
    try {
      expect(await engine.readOpCheckpointRecords(op, [])).toEqual([]);
      expect(await engine.readOpCheckpointRecords(op, ['fp1'])).toEqual([]);
      await engine.writeOpCheckpointRecords(op, [
        { fingerprint: 'fp1', record: { n: 1 } },
        { fingerprint: 'fp2', record: { n: 2 } },
      ]);
      const got = (await engine.readOpCheckpointRecords(op, ['fp1', 'fp2', 'fp-missing'])) as Array<{ n: number }>;
      expect(got.map(r => r.n).sort()).toEqual([1, 2]);
      expect(await engine.readOpCheckpointRecords(op, ['fp2'])).toEqual([{ n: 2 }]);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = $1`, [op]);
    }
  },
// end smoke: readOpCheckpointRecords

// smoke: readOpenPassWork
  readOpenPassWork: async () => {
    // No request journal row names this worktree: nothing blocks a pass stamp (null), with or without the own-recovery exemption.
    const worktreeId = '00000000-0000-4000-8000-0000000091a2';
    const selfRequestId = '00000000-0000-4000-8000-0000000091a4';
    expect(await engine.readOpenPassWork({ worktreeId, selfRequestId, ownRecovery: false })).toBeNull();
    expect(await engine.readOpenPassWork({ worktreeId, selfRequestId, ownRecovery: true })).toBeNull();
  },
// end smoke: readOpenPassWork

// smoke: readPageHiddenFromCaller
  readPageHiddenFromCaller: async () => {
    // A page row failing the caller's policy answers true; a readable page and a page that does not exist answer false.
    for (const policy of ['read', 'access'] as const) {
      expect(await engine.readPageHiddenFromCaller('default', 'wiki/vc/fund-a', { policy })).toBe(false);
      expect(await engine.readPageHiddenFromCaller('default', 'smoke-g01/missing', { policy })).toBe(false);
      expect(await engine.readPageHiddenFromCaller('smoke-g01-no-source', 'wiki/vc/fund-a', { policy })).toBe(false);
    }
  },
// end smoke: readPageHiddenFromCaller

// smoke: readPageWorldVisible
  readPageWorldVisible: async () => {
    // Seeded live default-source page with no privacy marks is world-visible; unknown slug / source is not.
    expect(await engine.readPageWorldVisible('default', 'wiki/vc/fund-a')).toBe(true);
    expect(await engine.readPageWorldVisible('default', 'smoke-g02-missing')).toBe(false);
    expect(await engine.readPageWorldVisible('smoke-g02-no-source', 'wiki/vc/fund-a')).toBe(false);
  },

// end smoke: readPageWorldVisible

// smoke: readPrivateOnlySlugs
  readPrivateOnlySlugs: async () => {
    // Empty input short-circuits; seeded public pages are never private-only; unknown slugs are not named.
    expect(await engine.readPrivateOnlySlugs([])).toEqual([]);
    expect(await engine.readPrivateOnlySlugs(['wiki/vc/fund-a', 'smoke-g02-missing'])).toEqual([]);
    expect(await engine.readPrivateOnlySlugs(['wiki/vc/fund-a'], { sourceId: 'default' }, { includeDeleted: true })).toEqual([]);
  },

// end smoke: readPrivateOnlySlugs

// smoke: readRefreshTiming
  readRefreshTiming: async () => {
    // No such refresh row: null (uuid-typed key, so use a well-formed unknown uuid).
    expect(await engine.readRefreshTiming('00000000-0000-4000-8000-000000000200')).toBeNull();
  },

// end smoke: readRefreshTiming

// smoke: readRequestIndexStates
  readRequestIndexStates: async () => {
    // One row per name in the given order; a missing index reads valid null with no build phase; empty in, empty out.
    const rows = await engine.readRequestIndexStates(['smoke_g02_no_such_index_b', 'smoke_g02_no_such_index_a']);
    expect(rows.map((r) => r.name)).toEqual(['smoke_g02_no_such_index_b', 'smoke_g02_no_such_index_a']);
    for (const r of rows) {
      expect(r.valid).toBeNull();
      expect(r.phase).toBeNull();
    }
    expect(await engine.readRequestIndexStates([])).toEqual([]);
  },

// end smoke: readRequestIndexStates

// smoke: readSyncAdmissionEffects
  readSyncAdmissionEffects: async () => {
    // No pass row and no request for this source: neither effect is live.
    const out = await engine.readSyncAdmissionEffects({
      lockId: 'smoke-g02-lock',
      passOp: 'smoke-g02-pass-op',
      passKey: 'smoke-g02-pass-key',
      setAt: null,
      sourceId: 'smoke-g02-src',
      incarnation: '00000000-0000-4000-8000-000000000201',
      kinds: ['delete'],
    });
    expect(out).toEqual({ pinned: false, destructive: false });
  },

// end smoke: readSyncAdmissionEffects

// smoke: readSyncAdmissionSettingRow
  readSyncAdmissionSettingRow: async () => {
    // Unknown config key and unknown dating row: all-null record. After writeSyncAdmissionStamp, row_value/set_at read back.
    const op = 'smoke-g02-admission-op';
    const fp = 'smoke-g02-admission-fp';
    expect(await engine.readSyncAdmissionSettingRow('smoke-g02.no_such_key', op, fp)).toEqual({
      stored: null,
      row_value: null,
      set_at: null,
    });
    try {
      await engine.writeSyncAdmissionStamp(op, fp, 'restricted');
      const row = await engine.readSyncAdmissionSettingRow('smoke-g02.no_such_key', op, fp);
      expect(row.stored).toBeNull();
      expect(row.row_value).toBe('restricted');
      expect(typeof row.set_at).toBe('string');
    } finally {
      await engine.executeRaw('DELETE FROM op_checkpoints WHERE op = $1 AND fingerprint = $2', [op, fp]);
    }
  },

// end smoke: readSyncAdmissionSettingRow

// smoke: readSyncConversionRows
  readSyncConversionRows: async () => {
    // Empty source list short-circuits; a source with no conversion log row is absent.
    expect(await engine.readSyncConversionRows([])).toEqual([]);
    expect(await engine.readSyncConversionRows(['smoke-g02-missing-src'])).toEqual([]);
    expect(await engine.readSyncConversionRows(['default'])).toEqual([]);
  },

// end smoke: readSyncConversionRows

// smoke: readSyncPassRow
  readSyncPassRow: async () => {
    // No pass has run on this incarnation: null.
    expect(await engine.readSyncPassRow('smoke-g02-src', '00000000-0000-4000-8000-000000000202')).toBeNull();
  },

// end smoke: readSyncPassRow

// smoke: recordRenameAlias
  recordRenameAlias: async () => {
    // Isolated slugs (no such pages): the alias row and the rename-history row land; same-slug rename is a no-op.
    const sourceId = 'default';
    const oldSlug = 'smoke-g02/old-name';
    const newSlug = 'smoke-g02/new-name';
    try {
      expect(await engine.recordRenameAlias(sourceId, oldSlug, oldSlug)).toBeUndefined();
      await engine.recordRenameAlias(sourceId, oldSlug, newSlug);
      const alias = await engine.executeRaw<{ canonical_slug: string }>(
        'SELECT canonical_slug FROM slug_aliases WHERE source_id = $1 AND alias_slug = $2',
        [sourceId, oldSlug],
      );
      expect(alias.map((r) => r.canonical_slug)).toEqual([newSlug]);
      const hist = await engine.executeRaw<{ new_slug: string }>(
        'SELECT new_slug FROM slug_rename_history WHERE source_id = $1 AND old_slug = $2',
        [sourceId, oldSlug],
      );
      expect(hist.map((r) => r.new_slug)).toEqual([newSlug]);
    } finally {
      await engine.executeRaw('DELETE FROM slug_aliases WHERE source_id = $1 AND alias_slug = $2', [sourceId, oldSlug]);
      await engine.executeRaw('DELETE FROM slug_rename_history WHERE source_id = $1 AND old_slug = $2', [sourceId, oldSlug]);
    }
  },

// end smoke: recordRenameAlias

// smoke: recordSyncConversion
  recordSyncConversion: async () => {
    // Needs a live source row to read back: use an isolated source, newest conversion first, then clean up.
    const sourceId = 'smoke-g02-src';
    try {
      await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [sourceId]);
      const [{ incarnation }] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation::text AS incarnation FROM sources WHERE id = $1', [sourceId]);
      const conv = (id: string) => ({ request_id: id, path: `${id}.md`, slug: null, run_id: 'smoke-g02-run', outcome: 'held' as const, converted_at: '2026-01-01T00:00:00.000Z' });
      await engine.recordSyncConversion(sourceId, incarnation, conv('r1'));
      await engine.recordSyncConversion(sourceId, incarnation, conv('r2'));
      const rows = await engine.readSyncConversionRows<{ request_id: string }>([sourceId]);
      expect(rows).toHaveLength(1);
      expect(rows[0].source_id).toBe(sourceId);
      expect(rows[0].conversions!.map((c) => c.request_id)).toEqual(['r2', 'r1']);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = 'sync-conversions' AND fingerprint LIKE $1`, [`${sourceId}:%`]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [sourceId]);
    }
  },

// end smoke: recordSyncConversion

// smoke: releaseTerminalBytes
  releaseTerminalBytes: async () => {
    // Lowers an isolated counter row's terminal_bytes by at most what it holds (never below zero).
    const key = 'smoke-g02-counter';
    try {
      await engine.executeRaw('INSERT INTO persistence_counters (key, terminal_bytes) VALUES ($1, 100) ON CONFLICT (key) DO UPDATE SET terminal_bytes = 100', [key]);
      const read = async () => Number((await engine.executeRaw<{ t: string }>('SELECT terminal_bytes::text AS t FROM persistence_counters WHERE key = $1', [key]))[0].t);
      await engine.releaseTerminalBytes(key, 30);
      expect(await read()).toBe(70);
      await engine.releaseTerminalBytes(key, 1_000);
      expect(await read()).toBe(0);
      // Unknown counter key: resolves without touching anything.
      expect(await engine.releaseTerminalBytes('smoke-g02-no-such-counter', 5)).toBeUndefined();
    } finally {
      await engine.executeRaw('DELETE FROM persistence_counters WHERE key = $1', [key]);
    }
  },

// end smoke: releaseTerminalBytes

// smoke: replaceGitHoldRow
  replaceGitHoldRow: async () => {
    // Compare-and-set: lands only while the stored record still equals `expected`.
    const [src, inc, path] = ['smoke-g02-src', '00000000-0000-4000-8000-000000000203', 'smoke-g02/a.md'];
    const fp = `${src}:${inc}:${path}`;
    try {
      expect(await engine.replaceGitHoldRow(src, inc, path, { code: 'x' }, { code: 'y' })).toBe(false); // no row yet
      await engine.writeGitHoldRow(src, inc, path, { code: 'x' });
      expect(await engine.replaceGitHoldRow(src, inc, path, { code: 'stale' }, { code: 'y' })).toBe(false);
      expect(await engine.replaceGitHoldRow(src, inc, path, { code: 'x' }, { code: 'y' })).toBe(true);
      expect(await engine.readOpCheckpointRecords('sync-hold', [fp])).toEqual([{ code: 'y' }]);
    } finally {
      await engine.executeRaw('DELETE FROM op_checkpoints WHERE fingerprint = $1', [fp]);
    }
  },

// end smoke: replaceGitHoldRow

// smoke: repointSupersededToKept
  repointSupersededToKept: async () => {
    // Empty id/keep lists match no fact: resolves undefined and leaves the facts table untouched.
    const count = async () => Number((await engine.executeRaw<{ n: string }>('SELECT count(*)::text AS n FROM facts'))[0].n);
    const before = await count();
    expect(await engine.repointSupersededToKept([], [])).toBeUndefined();
    expect(await engine.repointSupersededToKept([999_999_001], [999_999_002])).toBeUndefined();
    expect(await count()).toBe(before);
  },

// end smoke: repointSupersededToKept

// smoke: requestGitHoldRetry
  requestGitHoldRetry: async () => {
    // Paths merge without duplicates in byte order; the request is stamped with the latest requestedAt.
    const [src, inc] = ['smoke-g02-src', '00000000-0000-4000-8000-000000000204'];
    const fp = `${src}:${inc}`;
    try {
      await engine.requestGitHoldRetry(src, inc, ['b.md', 'a.md'], '2026-01-01T00:00:00.000Z');
      await engine.requestGitHoldRetry(src, inc, ['c.md', 'a.md'], '2026-01-02T00:00:00.000Z');
      const [rec] = (await engine.readOpCheckpointRecords('sync-hold-retry', [fp])) as Array<{ paths: string[]; requested_at: string; source_id: string }>;
      expect(rec.source_id).toBe(src);
      expect(rec.paths).toEqual(['a.md', 'b.md', 'c.md']);
      expect(rec.requested_at).toBe('2026-01-02T00:00:00.000Z');
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = 'sync-hold-retry' AND fingerprint = $1`, [fp]);
    }
  },

// end smoke: requestGitHoldRetry

// smoke: resolveChainAnchorRows
  resolveChainAnchorRows: async () => {
    // Every readable live copy of a slug, with its page id and source; unknown slug is [].
    const rows = await engine.resolveChainAnchorRows('wiki/vc/fund-a', {});
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(fundAPageId);
    expect(rows[0].source_id).toBe('default');
    expect(await engine.resolveChainAnchorRows('smoke-g02-missing', {})).toEqual([]);
    expect(await engine.resolveChainAnchorRows('wiki/vc/fund-a', { sourceId: 'smoke-g02-no-source' })).toEqual([]);
  },

// end smoke: resolveChainAnchorRows

// smoke: runSyncStatement
  runSyncStatement: async () => {
    // A named read statement runs its text on the engine's executeRaw with the given binds.
    const hit = await engine.runSyncStatement<{ one: number }>('slug_prefix_probe', ['default', 'wiki/vc/%']);
    expect(hit.map((r) => Number(r.one))).toEqual([1]);
    expect(await engine.runSyncStatement('slug_prefix_probe', ['default', 'smoke-g02-none/%'])).toEqual([]);
    // Also runs inside a transaction (the engine's executeRaw is the transaction's).
    await engine.transaction(async (tx) => {
      const inTx = await tx.runSyncStatement<{ one: number }>('slug_prefix_probe', ['default', 'wiki/biology/%']);
      expect(inTx.map((r) => Number(r.one))).toEqual([1]);
    });
  },

// end smoke: runSyncStatement

// smoke: scanExactBatch
  scanExactBatch: async () => {
    // One batch of the exact-phrase scan: a phrase with no searchable word is null; a seeded word finds pages after the cursor.
    const opts = { phrase: 'cells', excludeSlugPrefixes: [] as string[], excludePrivate: false, remote: false, limit: 50, deadlineMs: 10_000 };
    const rows = await engine.scanExactBatch(opts, 0, 50, 10_000);
    expect(Array.isArray(rows)).toBe(true);
    expect(rows!.some((r) => r.slug === 'wiki/biology/cells')).toBe(true);
    expect(rows!.every((r) => typeof r.page_id === 'number')).toBe(true);
    // Cursor past every page: nothing left to scan.
    expect(await engine.scanExactBatch(opts, 999_999_999, 50, 10_000)).toEqual([]);
    expect(await engine.scanExactBatch({ ...opts, phrase: '' }, 0, 50, 10_000)).toBeNull();
  },

// end smoke: scanExactBatch

// smoke: setLocalStatementTimeout
  setLocalStatementTimeout: async () => {
    // Sets the transaction-local timeout; invalid values are refused before any SQL; the setting ends with the transaction.
    await engine.transaction(async (tx) => {
      await tx.setLocalStatementTimeout(12_345);
      const [row] = await tx.executeRaw<{ t: string }>(`SELECT current_setting('statement_timeout') AS t`);
      expect(row.t).toBe('12345ms');
    });
    await expect(engine.setLocalStatementTimeout(-1)).rejects.toThrow(/non-negative integer/);
    await expect(engine.setLocalStatementTimeout(1.5)).rejects.toThrow(/non-negative integer/);
    const [after] = await engine.executeRaw<{ t: string }>(`SELECT current_setting('statement_timeout') AS t`);
    expect(after.t).not.toBe('12345ms');
  },

// end smoke: setLocalStatementTimeout

// smoke: stampVersionChangeReason
  stampVersionChangeReason: async () => {
    // Stamps the reason on versions of the page newer than `afterVersionId`; answers how many took it.
    // Isolated source + page so no seeded page grows a version.
    const sourceId = 'smoke-g02-src';
    const slug = 'smoke-g02/versioned';
    try {
      await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [sourceId]);
      const first = await engine.putPage(slug, { type: 'note', title: 'V1', compiled_truth: 'one.' }, { sourceId });
      expect(await engine.readLatestVersionId(first.id)).toBeNull();
      await engine.createVersion(slug, { sourceId });
      const before = (await engine.readLatestVersionId(first.id))!;
      const added = await engine.createVersion(slug, { sourceId });
      const latest = (await engine.readLatestVersionId(first.id))!;
      expect(latest).toBe(added.id);
      expect(latest).toBeGreaterThan(before);
      expect(await engine.stampVersionChangeReason({ pageId: first.id, afterVersionId: latest, reason: 'smoke-g02' })).toBe(0);
      expect(await engine.stampVersionChangeReason({ pageId: first.id, afterVersionId: before, reason: 'smoke-g02' })).toBe(1);
      const reasons = await engine.executeRaw<{ change_reason: string | null }>('SELECT change_reason FROM page_versions WHERE id = $1', [latest]);
      expect(reasons[0].change_reason).toBe('smoke-g02');
      // Unknown page: nothing to stamp.
      expect(await engine.stampVersionChangeReason({ pageId: 999_999_999, afterVersionId: 0, reason: 'smoke-g02' })).toBe(0);
    } finally {
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [sourceId]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [sourceId]);
    }
  },

// end smoke: stampVersionChangeReason

// smoke: writeGitHoldRow
  writeGitHoldRow: async () => {
    // Stores the record at the path, replacing any earlier one; read back via the op checkpoint record read.
    const [src, inc, path] = ['smoke-g02-src', '00000000-0000-4000-8000-000000000205', 'smoke-g02/b.md'];
    const fp = `${src}:${inc}:${path}`;
    try {
      await engine.writeGitHoldRow(src, inc, path, { code: 'first', n: 1 });
      await engine.writeGitHoldRow(src, inc, path, { code: 'second', n: 2 });
      expect(await engine.readOpCheckpointRecords('sync-hold', [fp, 'smoke-g02-absent'])).toEqual([{ code: 'second', n: 2 }]);
    } finally {
      await engine.executeRaw('DELETE FROM op_checkpoints WHERE fingerprint = $1', [fp]);
    }
  },

// end smoke: writeGitHoldRow

// smoke: writeOpCheckpointRecords
  writeOpCheckpointRecords: async () => {
    // Each row's parent becomes the one-element array [record]; a re-write replaces; empty input is a no-op.
    const op = 'smoke-g02-records-op';
    try {
      expect(await engine.writeOpCheckpointRecords(op, [])).toBeUndefined();
      await engine.writeOpCheckpointRecords(op, [
        { fingerprint: 'fp1', record: { v: 1 } },
        { fingerprint: 'fp2', record: { v: 2 } },
      ]);
      expect(await engine.readOpCheckpointRecords(op, ['fp1', 'fp2'])).toEqual([{ v: 1 }, { v: 2 }]);
      await engine.writeOpCheckpointRecords(op, [{ fingerprint: 'fp1', record: { v: 3 } }]);
      expect(await engine.readOpCheckpointRecords(op, ['fp1'])).toEqual([{ v: 3 }]);
    } finally {
      await engine.executeRaw('DELETE FROM op_checkpoints WHERE op = $1', [op]);
    }
  },

// end smoke: writeOpCheckpointRecords

// smoke: writeSyncAdmissionStamp
  writeSyncAdmissionStamp: async () => {
    // Returns set_at as stored (an ISO-ish timestamp text); a second write for the same key replaces the value and re-dates it.
    const op = 'smoke-g02-stamp-op';
    const fp = 'smoke-g02-stamp-fp';
    try {
      const first = await engine.writeSyncAdmissionStamp(op, fp, 'restricted');
      expect(typeof first).toBe('string');
      expect(Number.isNaN(Date.parse(first))).toBe(false);
      const second = await engine.writeSyncAdmissionStamp(op, fp, 'open');
      expect(Date.parse(second)).toBeGreaterThanOrEqual(Date.parse(first));
      const rows = await engine.executeRaw<{ n: string; value: string }>(
        `SELECT jsonb_array_length(completed_keys)::text AS n, completed_keys->0->>'value' AS value FROM op_checkpoints WHERE op = $1 AND fingerprint = $2`,
        [op, fp],
      );
      expect(rows).toEqual([{ n: '1', value: 'open' }]);
    } finally {
      await engine.executeRaw('DELETE FROM op_checkpoints WHERE op = $1 AND fingerprint = $2', [op, fp]);
    }
  },

// end smoke: writeSyncAdmissionStamp

// smoke: writeSyncPassRow
  writeSyncPassRow: async () => {
    // Lands when pinned (or when the stored row carries the value's lease_token); a foreign lease token is refused.
    const [src, inc] = ['smoke-g02-src', '00000000-0000-4000-8000-000000000206'];
    const pass = (token: string, outcome: string) => ({ lease_token: token, telemetry: { outcome } });
    try {
      expect(await engine.writeSyncPassRow(src, inc, pass('t1', 'open'))).toBe(true); // no row: inserts
      expect(await engine.writeSyncPassRow(src, inc, pass('other', 'open'))).toBe(false); // foreign lease
      expect(await engine.writeSyncPassRow(src, inc, pass('t1', 'open'), { clock: true })).toBe(true);
      const read = await engine.readSyncPassRow<{ lease_token: string; telemetry: { outcome: string; started_at?: string } }>(src, inc);
      expect(read!.value!.lease_token).toBe('t1');
      expect(typeof read!.value!.telemetry.started_at).toBe('string');
      expect(await engine.writeSyncPassRow(src, inc, pass('other', 'closed'), { pin: true })).toBe(true);
      // onlyOpen refuses a row whose outcome is no longer open.
      expect(await engine.writeSyncPassRow(src, inc, pass('other', 'open'), { onlyOpen: true })).toBe(false);
      const after = await engine.readSyncPassRow<{ lease_token: string }>(src, inc);
      expect(after!.value!.lease_token).toBe('other');
    } finally {
      await engine.executeRaw('DELETE FROM op_checkpoints WHERE fingerprint = $1', [`${src}:${inc}`]);
    }
  },
// end smoke: writeSyncPassRow
