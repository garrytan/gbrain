// Seeded-PGLite smokes for 87 UNCALLED members on cut 6.8 (group g3 of 6), written on vorflux/part6-6.1-6.8 and
// checked there with all 539 smokes forward and in reverse order plus tsc (commit 5a2f77049b).

// smoke: blankPurgeCoreEditNotices
  blankPurgeCoreEditNotices: async () => {
    // Blanks base_text only on this source's notices whose text quotes the lowered fact, and returns how many it blanked.
    const src = 'smoke-p6-g3-blank-notices';
    const other = 'smoke-p6-g3-blank-notices-other';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
    try {
      await engine.executeRaw(
        `INSERT INTO core_edit_notices(source_id, slug, actor, base_text) VALUES
           ($1, 'smoke-p6-g3/a', 'smoke', 'Contains the SMOKE-P6-G3 claim here'),
           ($1, 'smoke-p6-g3/b', 'smoke', 'Unrelated text'),
           ($2, 'smoke-p6-g3/c', 'smoke', 'Contains the SMOKE-P6-G3 claim here')`, [src, other]);
      expect(await engine.blankPurgeCoreEditNotices(src, 'no such claim anywhere')).toBe(0);
      expect(await engine.blankPurgeCoreEditNotices(src, 'smoke-p6-g3 claim')).toBe(1);
      const rows = await engine.executeRaw<{ slug: string; base_text: string | null }>(
        `SELECT slug, base_text FROM core_edit_notices WHERE source_id IN ($1, $2) ORDER BY slug`, [src, other]);
      expect(rows.map((r) => [r.slug, r.base_text === null])).toEqual([
        ['smoke-p6-g3/a', true], ['smoke-p6-g3/b', false], ['smoke-p6-g3/c', false]]);
    } finally {
      await engine.executeRaw(`DELETE FROM core_edit_notices WHERE source_id IN ($1, $2)`, [src, other]);
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [src, other]);
    }
  },
// end smoke: blankPurgeCoreEditNotices

// smoke: deletePurgeOpenLoops
  deletePurgeOpenLoops: async () => {
    // Deletes only the source's open loops that sit on the named facts and returns how many; an empty id list deletes none.
    const src = 'smoke-p6-g3-purge-loops';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const a = await engine.insertFact({ fact: 'smoke-p6-g3 loop fact a', source: 'smoke-p6-g3', entity_slug: 'smoke-p6-g3/e' }, { source_id: src });
      const b = await engine.insertFact({ fact: 'smoke-p6-g3 loop fact b', source: 'smoke-p6-g3', entity_slug: 'smoke-p6-g3/e' }, { source_id: src });
      for (const [key, id] of [['k-a', a.id], ['k-b', b.id]] as const) {
        await engine.executeRaw(
          `INSERT INTO open_loops(source_id, dedup_key, loop_type, summary, detector, fact_id) VALUES ($1, $2, 'decision_pending', 'smoke', 'manual', $3)`,
          [src, key, id]);
      }
      expect(await engine.deletePurgeOpenLoops(src, [])).toBe(0);
      expect(await engine.deletePurgeOpenLoops('smoke-p6-g3-no-such-source', [a.id])).toBe(0);
      expect(await engine.deletePurgeOpenLoops(src, [a.id])).toBe(1);
      const left = await engine.executeRaw<{ dedup_key: string }>(`SELECT dedup_key FROM open_loops WHERE source_id = $1`, [src]);
      expect(left.map((r) => r.dedup_key)).toEqual(['k-b']);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: deletePurgeOpenLoops

// smoke: deletePurgeTrustProposals
  deletePurgeTrustProposals: async () => {
    // Deletes the source's trust proposals whose target or related row is a named fact or take, and returns how many; the rest stay.
    const src = 'smoke-p6-g3-purge-trust';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      await engine.executeRaw(
        `INSERT INTO trust_proposals(action, source_id, target_table, target_id, related_table, related_id, proposer) VALUES
           ('forget', $1, 'facts', 910001, NULL, NULL, 'smoke'),
           ('forget', $1, 'timeline_entries', 5, 'facts', 910001, 'smoke'),
           ('forget', $1, 'takes', 910002, NULL, NULL, 'smoke'),
           ('forget', $1, 'facts', 910003, NULL, NULL, 'smoke')`, [src]);
      expect(await engine.deletePurgeTrustProposals(src, [], [])).toBe(0);
      // Fact 910001 is the target of one row and the related row of another; take 910002 is the target of a third.
      expect(await engine.deletePurgeTrustProposals(src, [910001], [])).toBe(2);
      expect(await engine.deletePurgeTrustProposals(src, [], [910002])).toBe(1);
      const left = await engine.executeRaw<{ target_id: string }>(`SELECT target_id FROM trust_proposals WHERE source_id = $1`, [src]);
      expect(left.map((r) => Number(r.target_id))).toEqual([910003]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: deletePurgeTrustProposals

// smoke: deletePurgeWriteGateHolds
  deletePurgeWriteGateHolds: async () => {
    // Deletes the source's held writes whose fact or claim text has the fingerprint and returns their ids as text; a held write of another claim stays.
    const src = 'smoke-p6-g3-purge-holds';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const [hash] = await engine.executeRaw<{ h: string }>(`SELECT gbrain_fact_fingerprint('smoke-p6-g3 held claim') AS h`);
      const ins = async (payload: Record<string, string>, fp: string) => (await engine.executeRaw<{ id: string }>(
        `INSERT INTO write_gate_holds(kind, source_id, fingerprint, detector_version, tier, payload) VALUES ('fact', $1, $2, 1, 'smoke', $3::jsonb) RETURNING id::text AS id`,
        [src, fp, JSON.stringify(payload)]))[0]!.id;
      const viaFact = await ins({ fact: 'smoke-p6-g3 held claim' }, 'smoke-p6-g3-fp-1');
      const viaClaim = await ins({ claim: 'smoke-p6-g3 held claim' }, 'smoke-p6-g3-fp-2');
      const keep = await ins({ fact: 'smoke-p6-g3 some other claim' }, 'smoke-p6-g3-fp-3');
      expect(await engine.deletePurgeWriteGateHolds(src, 'smoke-p6-g3-no-such-hash')).toEqual([]);
      const gone = await engine.deletePurgeWriteGateHolds(src, hash!.h);
      expect([...gone].sort()).toEqual([viaFact, viaClaim].sort());
      const left = await engine.executeRaw<{ id: string }>(`SELECT id::text AS id FROM write_gate_holds WHERE source_id = $1`, [src]);
      expect(left.map((r) => r.id)).toEqual([keep]);
    } finally {
      await engine.executeRaw(`DELETE FROM write_gate_holds WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: deletePurgeWriteGateHolds

// smoke: deletePurgeWriteGateReceipts
  deletePurgeWriteGateReceipts: async () => {
    // Deletes the gate receipts that name a listed fact, take or held write (ids as text) and returns how many; other receipts stay.
    const tag = 'smoke-p6-g3-receipt';
    try {
      await engine.executeRaw(
        `INSERT INTO write_gate_receipts(target_table, target_id, content_hash, tier, detector_version, verdict) VALUES
           ('facts', '${tag}-f1', 'h1', 'smoke', 1, 'flag'),
           ('takes', '${tag}-t1', 'h2', 'smoke', 1, 'flag'),
           ('write_gate_holds', '${tag}-h1', 'h3', 'smoke', 1, 'quarantine'),
           ('facts', '${tag}-keep', 'h4', 'smoke', 1, 'flag'),
           ('takes', '${tag}-f1', 'h5', 'smoke', 1, 'flag')`);
      expect(await engine.deletePurgeWriteGateReceipts([], [], [])).toBe(0);
      // The table qualifier matters: a takes receipt whose id equals a listed fact id is not deleted by the fact list.
      expect(await engine.deletePurgeWriteGateReceipts([`${tag}-f1`], [], [])).toBe(1);
      expect(await engine.deletePurgeWriteGateReceipts([], [`${tag}-t1`], [`${tag}-h1`])).toBe(2);
      const left = await engine.executeRaw<{ target_table: string; target_id: string }>(
        `SELECT target_table, target_id FROM write_gate_receipts WHERE target_id LIKE '${tag}-%' ORDER BY target_id`);
      expect(left.map((r) => `${r.target_table}:${r.target_id}`)).toEqual([`takes:${tag}-f1`, `facts:${tag}-keep`]);
    } finally {
      await engine.executeRaw(`DELETE FROM write_gate_receipts WHERE target_id LIKE '${tag}-%'`);
    }
  },
// end smoke: deletePurgeWriteGateReceipts

// smoke: deletePurgedChunks
  deletePurgedChunks: async () => {
    // Deletes every chunk of the named pages and returns how many pages lost chunks (a chunkless page counts 0); chunks of other pages stay.
    const slug = 'smoke-p6-g3/purge-chunks';
    const bare = 'smoke-p6-g3/purge-chunks-bare';
    try {
      const page = await engine.putPage(slug, { type: 'note', title: 'Smoke purge chunks', compiled_truth: 'smoke purge chunk body.' });
      const bareP = await engine.putPage(bare, { type: 'note', title: 'Smoke bare', compiled_truth: 'smoke bare body.' });
      await engine.upsertChunks(slug, [{ chunk_index: 0, chunk_text: 'smoke purge chunk body.', chunk_source: 'compiled_truth', token_count: 4 }]);
      const count = async (id: number) => Number((await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM content_chunks WHERE page_id = $1`, [id]))[0]!.n);
      expect(await count(page.id)).toBe(1);
      expect(await engine.deletePurgedChunks([])).toBe(0);
      expect(await engine.deletePurgedChunks([bareP.id])).toBe(0);
      expect(await count(page.id)).toBe(1);
      expect(await engine.deletePurgedChunks([page.id, bareP.id])).toBe(1);
      expect(await count(page.id)).toBe(0);
      // The seeded fund-b chunk was never named, so it is untouched.
      const [fundB] = await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM content_chunks c JOIN pages p ON p.id = c.page_id WHERE p.slug = 'wiki/vc/fund-b'`);
      expect(Number(fundB!.n)).toBe(1);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE slug IN ($1, $2)`, [slug, bare]);
    }
  },
// end smoke: deletePurgedChunks

// smoke: planFactPurgeIds
  planFactPurgeIds: async () => {
    // Lists, in id order, the ids of the source's facts with the fingerprint and visibility under the subject ('*' is any subject); another claim, visibility or source is left out.
    const src = 'smoke-p6-g3-plan-purge';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const claim = 'smoke-p6-g3 planned claim';
      const a = await engine.insertFact({ fact: claim, source: 'smoke-p6-g3', entity_slug: 'smoke-p6-g3/e1' }, { source_id: src });
      const b = await engine.insertFact({ fact: claim, source: 'smoke-p6-g3', entity_slug: 'smoke-p6-g3/e2' }, { source_id: src });
      await engine.insertFact({ fact: claim, source: 'smoke-p6-g3', entity_slug: 'smoke-p6-g3/e1', visibility: 'world' }, { source_id: src });
      await engine.insertFact({ fact: 'smoke-p6-g3 a different claim', source: 'smoke-p6-g3', entity_slug: 'smoke-p6-g3/e1' }, { source_id: src });
      const [hash] = await engine.executeRaw<{ h: string }>(`SELECT gbrain_fact_fingerprint($1) AS h`, [claim]);
      const ids = async (subject: string, visibility = 'private', h = hash!.h) =>
        (await engine.planFactPurgeIds(src, visibility, h, subject)).map((r) => Number(r.id));
      expect(await ids('*')).toEqual([a.id, b.id]);
      expect(await ids('smoke-p6-g3/e2')).toEqual([b.id]);
      expect(await ids('smoke-p6-g3/no-such-subject')).toEqual([]);
      expect(await ids('*', 'private', 'smoke-p6-g3-no-such-hash')).toEqual([]);
      expect(await engine.planFactPurgeIds('smoke-p6-g3-no-such-source', 'private', hash!.h, '*')).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: planFactPurgeIds

// smoke: findActiveSingleFact
  findActiveSingleFact: async () => {
    // Answers the lowest-id active fact with the same fingerprint, entity, visibility and page scope (the highest with newest), and null for any mismatch or an expired fact.
    const src = 'smoke-p6-g3-single-fact';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const claim = 'smoke-p6-g3 single claim';
      const first = await engine.insertFact({ fact: claim, source: 'smoke-p6-g3', entity_slug: 'smoke-p6-g3/e' }, { source_id: src });
      const second = await engine.insertFact({ fact: claim, source: 'smoke-p6-g3', entity_slug: 'smoke-p6-g3/e' }, { source_id: src });
      const q = { sourceId: src, entitySlug: 'smoke-p6-g3/e' as string | null, visibility: 'private', fact: claim, attributedTo: null, pageSlug: null, remoteFloor: false };
      expect((await engine.findActiveSingleFact(q))?.id).toBe(first.id);
      expect((await engine.findActiveSingleFact({ ...q, newest: true }))?.id).toBe(second.id);
      expect(await engine.findActiveSingleFact({ ...q, visibility: 'world' })).toBeNull();
      expect(await engine.findActiveSingleFact({ ...q, entitySlug: 'smoke-p6-g3/other' })).toBeNull();
      expect(await engine.findActiveSingleFact({ ...q, fact: 'smoke-p6-g3 another claim' })).toBeNull();
      // A named page matches only facts filed on that page; none is.
      expect(await engine.findActiveSingleFact({ ...q, pageSlug: 'smoke-p6-g3/page' })).toBeNull();
      await engine.executeRaw(`UPDATE facts SET expired_at = now() WHERE id = $1`, [first.id]);
      expect((await engine.findActiveSingleFact(q))?.id).toBe(second.id);
      await engine.executeRaw(`UPDATE facts SET expired_at = now() WHERE id = $1`, [second.id]);
      expect(await engine.findActiveSingleFact(q)).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: findActiveSingleFact

// smoke: listSingleFactMetadata
  listSingleFactMetadata: async () => {
    // Returns the fence position, trust tier and claim slot of the named facts of this source only; an empty id list and ids of another source return [].
    const src = 'smoke-p6-g3-fact-meta';
    const other = 'smoke-p6-g3-fact-meta-other';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
    try {
      const mine = await engine.insertFact({ fact: 'smoke-p6-g3 meta mine', source: 'smoke-p6-g3', claim_metric: 'smoke_metric', claim_unit: 'usd', claim_period: 'q1' }, { source_id: src });
      const theirs = await engine.insertFact({ fact: 'smoke-p6-g3 meta theirs', source: 'smoke-p6-g3' }, { source_id: other });
      expect(await engine.listSingleFactMetadata({ sourceId: src, ids: [], remoteFloor: false })).toEqual([]);
      expect(await engine.listSingleFactMetadata({ sourceId: src, ids: [theirs.id], remoteFloor: false })).toEqual([]);
      const rows = await engine.listSingleFactMetadata({ sourceId: src, ids: [mine.id, theirs.id], remoteFloor: false });
      expect(rows).toHaveLength(1);
      expect(Number(rows[0]!.id)).toBe(mine.id);
      expect(rows[0]!.source_markdown_slug).toBeNull();
      expect(rows[0]!.row_num).toBeNull();
      expect([rows[0]!.claim_metric, rows[0]!.claim_unit, rows[0]!.claim_period]).toEqual(['smoke_metric', 'usd', 'q1']);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [src, other]);
    }
  },
// end smoke: listSingleFactMetadata

// smoke: listSimilarActiveFacts
  listSimilarActiveFacts: async () => {
    // Reports the anchor's embedding flag and entity, then the same-entity, same-model active facts within minCosine, nearest first; an anchor with no embedding yields no rows and a missing anchor yields null.
    const src = 'smoke-p6-g3-similar';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const orthogonal = new Float32Array(DIM);
      orthogonal[1] = 1;
      const base = { source: 'smoke-p6-g3', entity_slug: 'smoke-p6-g3/e', embedding_model: 'smoke-p6-g3-model' };
      const anchor = await engine.insertFact({ ...base, fact: 'smoke-p6-g3 anchor', embedding: unitEmbedding() }, { source_id: src });
      const near = await engine.insertFact({ ...base, fact: 'smoke-p6-g3 near', embedding: unitEmbedding() }, { source_id: src });
      await engine.insertFact({ ...base, fact: 'smoke-p6-g3 far', embedding: orthogonal }, { source_id: src });
      const bare = await engine.insertFact({ ...base, fact: 'smoke-p6-g3 no embedding' }, { source_id: src });
      const q = { sourceId: src, factId: anchor.id, remote: false, excludePrivate: false, minCosine: 0.5, limit: 10 };
      const hit = await engine.listSimilarActiveFacts(q);
      expect(hit.anchor).toEqual({ has_embedding: true, entity_slug: 'smoke-p6-g3/e' });
      expect(hit.rows.map((r) => Number(r.id))).toEqual([near.id]);
      expect(Number(hit.rows[0]!.similarity)).toBeCloseTo(1, 4);
      expect((await engine.listSimilarActiveFacts({ ...q, minCosine: -1 })).rows).toHaveLength(2);
      // Remote readers see only world facts; every candidate here is private.
      expect((await engine.listSimilarActiveFacts({ ...q, remote: true })).rows).toEqual([]);
      expect(await engine.listSimilarActiveFacts({ ...q, factId: bare.id })).toEqual({ anchor: { has_embedding: false, entity_slug: 'smoke-p6-g3/e' }, rows: [] });
      expect(await engine.listSimilarActiveFacts({ ...q, factId: 987_654_321 })).toEqual({ anchor: null, rows: [] });
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listSimilarActiveFacts

// smoke: readPageRedactionRow
  readPageRedactionRow: async () => {
    // Reads the live page at (source, slug) as a redaction input, with its tags; a missing slug or another source gives null.
    const slug = 'smoke-p6-g3/redaction-row';
    try {
      const page = await engine.putPage(slug, { type: 'note', title: 'Smoke redaction row', compiled_truth: 'smoke redaction body.' });
      await engine.addTag(slug, 'smoke-p6-g3-tag');
      const row = await engine.readPageRedactionRow('default', slug);
      expect(row).not.toBeNull();
      expect(row!.id).toBe(page.id);
      expect([row!.source_id, row!.slug, row!.title, row!.type]).toEqual(['default', slug, 'Smoke redaction row', 'note']);
      expect(row!.compiled_truth).toBe('smoke redaction body.');
      expect(row!.tags).toEqual(['smoke-p6-g3-tag']);
      expect(typeof row!.revision).toBe('string');
      expect(await engine.readPageRedactionRow('default', 'smoke-p6-g3/no-such-page')).toBeNull();
      expect(await engine.readPageRedactionRow('smoke-p6-g3-no-such-source', slug)).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE slug = $1`, [slug]);
    }
  },
// end smoke: readPageRedactionRow

// smoke: readPageRedactionRows
  readPageRedactionRows: async () => {
    // Reads every store a redaction rewrites (timeline, facts, takes, link contexts, raw data) for the page, each in id order, and nothing for a page with no rows.
    const slug = 'smoke-p6-g3/redaction-rows';
    const bare = 'smoke-p6-g3/redaction-rows-bare';
    try {
      const page = await engine.putPage(slug, { type: 'note', title: 'Smoke redaction rows', compiled_truth: 'smoke rows body.' });
      const bareP = await engine.putPage(bare, { type: 'note', title: 'Smoke bare rows', compiled_truth: 'smoke bare body.' });
      await engine.addTimelineEntry(slug, { date: '2020-01-01', summary: 'smoke timeline one', detail: 'smoke detail', source: 'smoke-src' });
      await engine.addTimelineEntry(slug, { date: '2020-01-02', summary: 'smoke timeline two' });
      await engine.insertFact({ fact: 'smoke-p6-g3 redaction fact', source: 'smoke-p6-g3', entity_slug: slug, context: 'smoke fact context' }, { source_id: 'default' });
      await engine.addTakesBatch([{ page_id: page.id, row_num: 1, claim: 'smoke redaction take', kind: 'take', holder: 'world', weight: 0.5 }]);
      await engine.addLink(slug, 'wiki/vc/fund-b', 'smoke link context');
      await engine.putRawData(slug, 'smoke-src', { k: 'v' });
      const rows = await engine.readPageRedactionRows(page.id, 'default', slug);
      expect(rows.timeline.map((r) => r.summary)).toEqual(['smoke timeline one', 'smoke timeline two']);
      expect(rows.timeline[0]!.detail).toBe('smoke detail');
      expect(rows.timeline[0]!.source).toBe('smoke-src');
      expect(rows.facts.map((r) => [r.fact, r.context])).toEqual([['smoke-p6-g3 redaction fact', 'smoke fact context']]);
      expect(rows.takes.map((r) => r.claim)).toEqual(['smoke redaction take']);
      expect(rows.links.map((r) => r.context)).toEqual(['smoke link context']);
      expect(rows.rawData).toHaveLength(1);
      expect(rows.rawData[0]!.data).toEqual({ k: 'v' });
      for (const list of [rows.timeline, rows.facts, rows.takes, rows.links, rows.rawData]) {
        const ids = list.map((r) => r.id);
        expect(ids.every((id) => typeof id === 'number')).toBe(true);
        expect(ids).toEqual([...ids].sort((x, y) => x - y));
      }
      expect(await engine.readPageRedactionRows(bareP.id, 'default', bare)).toEqual({ timeline: [], facts: [], takes: [], links: [], rawData: [] });
    } finally {
      await engine.executeRaw(`DELETE FROM facts WHERE entity_slug = $1`, [slug]);
      await engine.executeRaw(`DELETE FROM pages WHERE slug IN ($1, $2)`, [slug, bare]);
    }
  },
// end smoke: readPageRedactionRows

// smoke: listTimelineDedupRows
  listTimelineDedupRows: async () => {
    // Lists every timeline row of the page (id, page id, date as text, summary, source) and nothing for a page with none.
    const slug = 'smoke-p6-g3/timeline-dedup';
    const bare = 'smoke-p6-g3/timeline-dedup-bare';
    try {
      const page = await engine.putPage(slug, { type: 'note', title: 'Smoke timeline dedup', compiled_truth: 'smoke dedup body.' });
      const bareP = await engine.putPage(bare, { type: 'note', title: 'Smoke bare dedup', compiled_truth: 'smoke bare body.' });
      await engine.addTimelineEntry(slug, { date: '2021-03-04', summary: 'smoke dedup entry', source: 'smoke-src' });
      const rows = await engine.listTimelineDedupRows(page.id);
      expect(rows).toHaveLength(1);
      expect(typeof rows[0]!.id).toBe('number');
      expect(rows[0]!.page_id).toBe(page.id);
      expect(rows[0]!.date).toBe('2021-03-04');
      expect(rows[0]!.summary).toBe('smoke dedup entry');
      expect(rows[0]!.source).toBe('smoke-src');
      expect(await engine.listTimelineDedupRows(bareP.id)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE slug IN ($1, $2)`, [slug, bare]);
    }
  },
// end smoke: listTimelineDedupRows

// smoke: listVersionBodiesForRedaction
  listVersionBodiesForRedaction: async () => {
    // Lists the page's retained versions in id order with their text, frontmatter and body storage; a page with none gives [].
    const slug = 'smoke-p6-g3/version-bodies';
    try {
      const page = await engine.putPage(slug, { type: 'note', title: 'Smoke version bodies', compiled_truth: 'smoke version one.', frontmatter: { smoke: 'one' } });
      expect(await engine.listVersionBodiesForRedaction(page.id)).toEqual([]);
      await engine.createVersion(slug);
      await engine.putPage(slug, { type: 'note', title: 'Smoke version bodies', compiled_truth: 'smoke version two.', frontmatter: { smoke: 'two' } });
      await engine.createVersion(slug);
      const rows = await engine.listVersionBodiesForRedaction(page.id);
      expect(rows).toHaveLength(2);
      expect(rows[0]!.id).toBeLessThan(rows[1]!.id);
      expect(rows.map((r) => r.compiled_truth)).toEqual(['smoke version one.', 'smoke version two.']);
      expect(rows.map((r) => r.frontmatter)).toEqual([{ smoke: 'one' }, { smoke: 'two' }]);
      expect(rows.every((r) => typeof r.id === 'number')).toBe(true);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE slug = $1`, [slug]);
    }
  },
// end smoke: listVersionBodiesForRedaction

// smoke: countPageVersionRows
  countPageVersionRows: async () => {
    // Counts the page's retained versions: 0 before any, one more per saved version, and 0 for an unknown page id.
    const slug = 'smoke-p6-g3/version-count';
    try {
      const page = await engine.putPage(slug, { type: 'note', title: 'Smoke version count', compiled_truth: 'smoke count body.' });
      expect(await engine.countPageVersionRows(page.id)).toBe(0);
      await engine.createVersion(slug);
      expect(await engine.countPageVersionRows(page.id)).toBe(1);
      await engine.createVersion(slug);
      expect(await engine.countPageVersionRows(page.id)).toBe(2);
      expect(await engine.countPageVersionRows(2_000_000_000)).toBe(0);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE slug = $1`, [slug]);
    }
  },
// end smoke: countPageVersionRows

// smoke: setRetainedVersionBody
  setRetainedVersionBody: async () => {
    // Rewrites a retained version's text and frontmatter by id (an inline version cannot be nulled) and touches no other version.
    const slug = 'smoke-p6-g3/version-set';
    try {
      const page = await engine.putPage(slug, { type: 'note', title: 'Smoke version set', compiled_truth: 'smoke secret text.', frontmatter: { secret: 'x' } });
      await engine.createVersion(slug);
      await engine.createVersion(slug);
      const [first, second] = await engine.listVersionBodiesForRedaction(page.id);
      await engine.setRetainedVersionBody(page.id, first!.id, 'smoke [redacted] text.', { secret: '[redacted]' });
      let rows = await engine.listVersionBodiesForRedaction(page.id);
      expect(rows[0]!.compiled_truth).toBe('smoke [redacted] text.');
      expect(rows[0]!.frontmatter).toEqual({ secret: '[redacted]' });
      expect(rows[1]).toMatchObject({ id: second!.id, compiled_truth: 'smoke secret text.', frontmatter: { secret: 'x' } });
      // An inline version must keep its text: null is refused by page_versions_body_chk and the row is unchanged.
      await expect(engine.setRetainedVersionBody(page.id, first!.id, null, {})).rejects.toThrow();
      rows = await engine.listVersionBodiesForRedaction(page.id);
      expect(rows[0]!.compiled_truth).toBe('smoke [redacted] text.');
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE slug = $1`, [slug]);
    }
  },
// end smoke: setRetainedVersionBody

// smoke: listChunkTextsForRedaction
  listChunkTextsForRedaction: async () => {
    // 'rewrite' reads every stored chunk of the page with its row id, 'scan' reads the texts alone; a chunkless page gives [] for both.
    const slug = 'smoke-p6-g3/chunk-texts';
    const bare = 'smoke-p6-g3/chunk-texts-bare';
    try {
      const page = await engine.putPage(slug, { type: 'note', title: 'Smoke chunk texts', compiled_truth: 'smoke chunk a. smoke chunk b.' });
      const bareP = await engine.putPage(bare, { type: 'note', title: 'Smoke bare chunks', compiled_truth: 'smoke bare.' });
      await engine.upsertChunks(slug, [
        { chunk_index: 0, chunk_text: 'smoke chunk a.', chunk_source: 'compiled_truth', token_count: 3 },
        { chunk_index: 1, chunk_text: 'smoke chunk b.', chunk_source: 'compiled_truth', token_count: 3 },
      ]);
      const rewrite = await engine.listChunkTextsForRedaction(page.id, 'rewrite');
      expect(rewrite.map((r) => r.chunk_text).sort()).toEqual(['smoke chunk a.', 'smoke chunk b.']);
      expect(rewrite.every((r) => typeof r.id === 'number' && r.doc_comment === null)).toBe(true);
      expect(new Set(rewrite.map((r) => r.id)).size).toBe(2);
      const scan = await engine.listChunkTextsForRedaction(page.id, 'scan');
      expect(scan.map((r) => r.chunk_text).sort()).toEqual(['smoke chunk a.', 'smoke chunk b.']);
      expect(scan.every((r) => !('id' in r))).toBe(true);
      expect(await engine.listChunkTextsForRedaction(bareP.id, 'rewrite')).toEqual([]);
      expect(await engine.listChunkTextsForRedaction(bareP.id, 'scan')).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE slug IN ($1, $2)`, [slug, bare]);
    }
  },
// end smoke: listChunkTextsForRedaction

// smoke: deleteChunksByIds
  deleteChunksByIds: async () => {
    // Deletes exactly the chunk rows named by id (an empty list deletes none) and leaves the page's other chunks.
    const slug = 'smoke-p6-g3/chunk-delete';
    try {
      const page = await engine.putPage(slug, { type: 'note', title: 'Smoke chunk delete', compiled_truth: 'smoke keep. smoke drop.' });
      await engine.upsertChunks(slug, [
        { chunk_index: 0, chunk_text: 'smoke keep.', chunk_source: 'compiled_truth', token_count: 2 },
        { chunk_index: 1, chunk_text: 'smoke drop.', chunk_source: 'compiled_truth', token_count: 2 },
      ]);
      const before = await engine.listChunkTextsForRedaction(page.id, 'rewrite');
      expect(before).toHaveLength(2);
      await engine.deleteChunksByIds(page.id, []);
      expect(await engine.listChunkTextsForRedaction(page.id, 'rewrite')).toHaveLength(2);
      const drop = before.find((r) => r.chunk_text === 'smoke drop.')!;
      expect(await engine.deleteChunksByIds(page.id, [drop.id!])).toBeUndefined();
      const after = await engine.listChunkTextsForRedaction(page.id, 'rewrite');
      expect(after.map((r) => r.chunk_text)).toEqual(['smoke keep.']);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE slug = $1`, [slug]);
    }
  },
// end smoke: deleteChunksByIds

// smoke: setRedactedPageFields
  setRedactedPageFields: async () => {
    // Writes the redacted title, frontmatter, body, timeline and content hash onto the page row and stamps updated_at; other pages are untouched.
    const slug = 'smoke-p6-g3/redacted-fields';
    try {
      const page = await engine.putPage(slug, { type: 'note', title: 'Smoke secret title', compiled_truth: 'smoke secret body.', frontmatter: { secret: 'x' } });
      const [before] = await engine.executeRaw<{ updated_at: Date }>(`SELECT updated_at FROM pages WHERE id = $1`, [page.id]);
      await new Promise((r) => setTimeout(r, 5));
      await engine.setRedactedPageFields(page.id, { title: 'Smoke [redacted] title', frontmatter: { secret: '[redacted]' }, compiledTruth: 'smoke [redacted] body.', timeline: 'smoke [redacted] timeline', contentHash: 'smoke-p6-g3-hash' });
      const row = await engine.readPageRedactionRow('default', slug);
      expect(row!.title).toBe('Smoke [redacted] title');
      expect(row!.frontmatter).toEqual({ secret: '[redacted]' });
      expect(row!.compiled_truth).toBe('smoke [redacted] body.');
      expect(row!.timeline).toBe('smoke [redacted] timeline');
      const [after] = await engine.executeRaw<{ content_hash: string; updated_at: Date }>(`SELECT content_hash, updated_at FROM pages WHERE id = $1`, [page.id]);
      expect(after!.content_hash).toBe('smoke-p6-g3-hash');
      expect(new Date(after!.updated_at).getTime()).toBeGreaterThan(new Date(before!.updated_at).getTime());
      const fundA = await engine.readPageRedactionRow('default', 'wiki/vc/fund-a');
      expect(fundA!.title).toBe('Fund A');
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE slug = $1`, [slug]);
    }
  },
// end smoke: setRedactedPageFields

// smoke: readRawDataValue
  readRawDataValue: async () => {
    // Reads the data of one raw data row by its id; an unknown id reads as undefined.
    const slug = 'smoke-p6-g3/raw-read';
    try {
      const page = await engine.putPage(slug, { type: 'note', title: 'Smoke raw read', compiled_truth: 'smoke raw body.' });
      await engine.putRawData(slug, 'smoke-src', { token: 'smoke-value', n: 2 });
      const [row] = await engine.executeRaw<{ id: number }>(`SELECT id FROM raw_data WHERE page_id = $1`, [page.id]);
      expect(await engine.readRawDataValue(page.id, Number(row!.id))).toEqual({ token: 'smoke-value', n: 2 });
      expect(await engine.readRawDataValue(page.id, 2_000_000_000)).toBeUndefined();
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE slug = $1`, [slug]);
    }
  },
// end smoke: readRawDataValue

// smoke: setRawDataValue
  setRawDataValue: async () => {
    // Replaces the data of one raw data row by its id; a follow-up read sees the new value and another row is untouched.
    const slug = 'smoke-p6-g3/raw-set';
    try {
      const page = await engine.putPage(slug, { type: 'note', title: 'Smoke raw set', compiled_truth: 'smoke raw body.' });
      await engine.putRawData(slug, 'smoke-src-a', { token: 'smoke-secret' });
      await engine.putRawData(slug, 'smoke-src-b', { token: 'smoke-keep' });
      const rows = await engine.executeRaw<{ id: number; source: string }>(`SELECT id, source FROM raw_data WHERE page_id = $1 ORDER BY source`, [page.id]);
      expect(rows).toHaveLength(2);
      expect(await engine.setRawDataValue(page.id, Number(rows[0]!.id), { token: '[redacted]' })).toBeUndefined();
      expect(await engine.readRawDataValue(page.id, Number(rows[0]!.id))).toEqual({ token: '[redacted]' });
      expect(await engine.readRawDataValue(page.id, Number(rows[1]!.id))).toEqual({ token: 'smoke-keep' });
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE slug = $1`, [slug]);
    }
  },
// end smoke: setRawDataValue

// smoke: setRedactedRowText
  setRedactedRowText: async () => {
    // Rewrites one text column of a row by id (a fact also loses its embedding) and rejects a column a redaction does not rewrite.
    const slug = 'smoke-p6-g3/row-text';
    try {
      const page = await engine.putPage(slug, { type: 'note', title: 'Smoke row text', compiled_truth: 'smoke row text body.' });
      const fact = await engine.insertFact({ fact: 'smoke secret fact', source: 'smoke-p6-g3', entity_slug: slug, embedding: unitEmbedding(), embedding_model: 'smoke-p6-g3-model' }, { source_id: 'default' });
      await engine.addTimelineEntry(slug, { date: '2022-02-02', summary: 'smoke secret summary' });
      await engine.addLink(slug, 'wiki/vc/fund-b', 'smoke secret context');
      const rows = await engine.readPageRedactionRows(page.id, 'default', slug);
      await engine.setRedactedRowText(page.id, 'facts', fact.id, 'fact', 'smoke [redacted] fact');
      await engine.setRedactedRowText(page.id, 'timeline_entries', rows.timeline[0]!.id, 'summary', 'smoke [redacted] summary');
      await engine.setRedactedRowText(page.id, 'links', rows.links[0]!.id, 'context', 'smoke [redacted] context');
      const after = await engine.readPageRedactionRows(page.id, 'default', slug);
      expect(after.facts.map((r) => r.fact)).toEqual(['smoke [redacted] fact']);
      expect(after.timeline.map((r) => r.summary)).toEqual(['smoke [redacted] summary']);
      expect(after.links.map((r) => r.context)).toEqual(['smoke [redacted] context']);
      const [emb] = await engine.executeRaw<{ gone: boolean }>(`SELECT (embedding IS NULL AND embedding_model IS NULL) AS gone FROM facts WHERE id = $1`, [fact.id]);
      expect(emb!.gone).toBe(true);
      await expect(engine.setRedactedRowText(page.id, 'facts', fact.id, 'source_markdown_slug', 'x')).rejects.toThrow(/not a column a redaction rewrites/);
    } finally {
      await engine.executeRaw(`DELETE FROM facts WHERE entity_slug = $1`, [slug]);
      await engine.executeRaw(`DELETE FROM pages WHERE slug = $1`, [slug]);
    }
  },
// end smoke: setRedactedRowText

// smoke: listOrphanBindings
  listOrphanBindings: async () => {
    // A binding whose source is gone reads 'source_removed' and one on a replaced incarnation reads 'incarnation_replaced' with its pending request count; a healthy binding is not listed.
    const wt = 'a3a30001-0000-4000-8000-000000000001';
    const [gone, replaced, ok] = ['smoke-p6-g3-orph-a-gone', 'smoke-p6-g3-orph-b-replaced', 'smoke-p6-g3-orph-c-ok'];
    const staleInc = 'a3a30001-0000-4000-8000-0000000000aa';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [replaced, ok]);
    await engine.executeRaw(`INSERT INTO persistence_worktrees(id, state) VALUES ($1::uuid, 'active')`, [wt]);
    try {
      await engine.executeRaw(
        `INSERT INTO persistence_source_bindings(source_id, source_incarnation, worktree_id, relative_path)
           VALUES ($1, gen_random_uuid(), $4::uuid, 'g'), ($2, $5::uuid, $4::uuid, 'r'),
                  ($3, (SELECT incarnation FROM sources WHERE id = $3), $4::uuid, 'o')`, [gone, replaced, ok, wt, staleInc]);
      await engine.executeRaw(
        `INSERT INTO persistence_requests(principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation, state)
           VALUES ('local_cli', 'smoke', gen_random_uuid(), 'put_page', $1, $2::uuid, 'smoke-p6-g3/orph', 'd', '{}'::jsonb, 0, 0, 'running')`, [replaced, staleInc]);
      const mine = (await engine.listOrphanBindings()).filter((b) => b.source_id.startsWith('smoke-p6-g3-orph-'));
      expect(mine.map((b) => [b.source_id, b.reason, b.pending_requests, b.worktree_id])).toEqual([
        [gone, 'source_removed', 0, wt], [replaced, 'incarnation_replaced', 1, wt]]);
      expect(mine[1]!.source_incarnation).toBe(staleInc);
      const limited = await engine.listOrphanBindings({ limit: 1 });
      expect(limited).toHaveLength(1);
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_requests WHERE source_id = $1`, [replaced]);
      await engine.executeRaw(`DELETE FROM persistence_source_bindings WHERE source_id IN ($1, $2, $3)`, [gone, replaced, ok]);
      await engine.executeRaw(`DELETE FROM persistence_worktrees WHERE id = $1::uuid`, [wt]);
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [replaced, ok]);
    }
  },
// end smoke: listOrphanBindings

// smoke: deleteOrphanBinding
  deleteOrphanBinding: async () => {
    // Deletes a binding only while it is still orphaned with no pending request, returning true once and false when nothing was deleted.
    const wt = 'a3a30002-0000-4000-8000-000000000002';
    const [gone, pending, ok] = ['smoke-p6-g3-delorph-gone', 'smoke-p6-g3-delorph-pending', 'smoke-p6-g3-delorph-ok'];
    const inc = 'a3a30002-0000-4000-8000-0000000000bb';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [ok]);
    await engine.executeRaw(`INSERT INTO persistence_worktrees(id, state) VALUES ($1::uuid, 'active')`, [wt]);
    const bound = async (id: string) => (await engine.executeRaw<{ n: number }>(
      `SELECT count(*)::int AS n FROM persistence_source_bindings WHERE source_id = $1`, [id]))[0]!.n;
    try {
      await engine.executeRaw(
        `INSERT INTO persistence_source_bindings(source_id, source_incarnation, worktree_id, relative_path)
           VALUES ($1, $4::uuid, $5::uuid, 'g'), ($2, $4::uuid, $5::uuid, 'p'),
                  ($3, (SELECT incarnation FROM sources WHERE id = $3), $5::uuid, 'o')`, [gone, pending, ok, inc, wt]);
      await engine.executeRaw(
        `INSERT INTO persistence_requests(principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation, state)
           VALUES ('local_cli', 'smoke', gen_random_uuid(), 'put_page', $1, $2::uuid, 'smoke-p6-g3/delorph', 'd', '{}'::jsonb, 0, 0, 'running')`, [pending, inc]);
      // A binding whose source still has that incarnation is not orphaned: kept.
      const okInc = (await engine.executeRaw<{ i: string }>(`SELECT incarnation::text AS i FROM sources WHERE id = $1`, [ok]))[0]!.i;
      expect(await engine.deleteOrphanBinding({ source_id: ok, source_incarnation: okInc })).toBe(false);
      expect(await bound(ok)).toBe(1);
      // An orphan with a pending request is kept until the request is terminal.
      expect(await engine.deleteOrphanBinding({ source_id: pending, source_incarnation: inc })).toBe(false);
      expect(await bound(pending)).toBe(1);
      await engine.executeRaw(`UPDATE persistence_requests SET state = 'cancelled' WHERE source_id = $1`, [pending]);
      expect(await engine.deleteOrphanBinding({ source_id: pending, source_incarnation: inc })).toBe(true);
      expect(await bound(pending)).toBe(0);
      // A plain orphan is deleted once; the repeat finds nothing.
      expect(await engine.deleteOrphanBinding({ source_id: gone, source_incarnation: inc })).toBe(true);
      expect(await bound(gone)).toBe(0);
      expect(await engine.deleteOrphanBinding({ source_id: gone, source_incarnation: inc })).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_requests WHERE source_id = $1`, [pending]);
      await engine.executeRaw(`DELETE FROM persistence_source_bindings WHERE source_id IN ($1, $2, $3)`, [gone, pending, ok]);
      await engine.executeRaw(`DELETE FROM persistence_worktrees WHERE id = $1::uuid`, [wt]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [ok]);
    }
  },
// end smoke: deleteOrphanBinding

// smoke: readLoopFactState
  readLoopFactState: async () => {
    // Returns the loop, its fact (expired_at as ISO) and whether another open loop shares that fact; a missing loop gives nulls and a factless loop gives a null fact.
    const src = 'smoke-p6-g3-loopfact';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    const loop = async (key: string, factId: number | null) => (await engine.executeRaw<{ id: number }>(
      `INSERT INTO open_loops(source_id, dedup_key, loop_type, summary, detector, fact_id) VALUES ($1, $2, 'decision_pending', 'smoke', 'manual', $3) RETURNING id`,
      [src, key, factId]))[0]!.id;
    try {
      const shared = await engine.insertFact({ fact: 'smoke-p6-g3 shared loop fact', source: 'smoke-p6-g3', entity_slug: 'smoke-p6-g3/e' }, { source_id: src });
      const solo = await engine.insertFact({ fact: 'smoke-p6-g3 solo loop fact', source: 'smoke-p6-g3', entity_slug: 'smoke-p6-g3/e' }, { source_id: src });
      await engine.executeRaw(`UPDATE facts SET expired_at = '2026-01-02T03:04:05Z' WHERE id = $1`, [solo.id]);
      const l1 = await loop('k1', shared.id);
      const l2 = await loop('k2', shared.id);
      const l3 = await loop('k3', solo.id);
      const l4 = await loop('k4', null);
      const s1 = await engine.readLoopFactState(l1);
      expect(s1.shared).toBe(true);
      expect(s1.loop).toMatchObject({ id: Number(l1), source_id: src, status: 'open', fact_id: shared.id });
      expect(s1.fact).toMatchObject({ id: shared.id, source_id: src, expired_at: null, fact: 'smoke-p6-g3 shared loop fact' });
      const s3 = await engine.readLoopFactState(l3, { lock: true });
      expect(s3.shared).toBe(false);
      expect(s3.fact!.expired_at).toBe('2026-01-02T03:04:05.000Z');
      expect(l2).not.toBe(l1);
      expect(await engine.readLoopFactState(l4)).toEqual({ loop: { id: Number(l4), source_id: src, status: 'open', fact_id: null }, fact: null, shared: false });
      expect(await engine.readLoopFactState(2147483000)).toEqual({ loop: null, fact: null, shared: false });
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: readLoopFactState

// smoke: expireSourceFactNow
  expireSourceFactNow: async () => {
    // Expires an active fact of the named source (true, valid_until now set); a wrong source, an unknown id or an already expired fact returns false and changes nothing.
    const src = 'smoke-p6-g3-expire-now';
    const other = 'smoke-p6-g3-expire-now-other';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
    try {
      const fact = await engine.insertFact({ fact: 'smoke-p6-g3 expire me', source: 'smoke-p6-g3', entity_slug: 'smoke-p6-g3/e' }, { source_id: src });
      const state = async () => (await engine.executeRaw<{ expired: boolean; clipped: boolean }>(
        `SELECT expired_at IS NOT NULL AS expired, valid_until IS NOT NULL AND valid_until <= now() AS clipped FROM facts WHERE id = $1`, [fact.id]))[0]!;
      expect(await engine.expireSourceFactNow(fact.id, other)).toBe(false);
      expect(await engine.expireSourceFactNow(2147483000, src)).toBe(false);
      expect(await state()).toEqual({ expired: false, clipped: false });
      expect(await engine.expireSourceFactNow(fact.id, src)).toBe(true);
      expect(await state()).toEqual({ expired: true, clipped: true });
      expect(await engine.expireSourceFactNow(fact.id, src)).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [src, other]);
    }
  },
// end smoke: expireSourceFactNow

// smoke: listConnectorSources
  listConnectorSources: async () => {
    // Lists exactly the sources whose config.kind is a connector kind, archived ones included, with incarnation text; `lock` returns the same rows.
    const [slack, archived, notes, plain] = ['smoke-p6-g3-conn-slack', 'smoke-p6-g3-conn-archived', 'smoke-p6-g3-conn-notes', 'smoke-p6-g3-conn-plain'];
    try {
      await engine.executeRaw(
        `INSERT INTO sources(id, name, config, archived) VALUES
           ($1, $1, '{"kind":"slack"}'::jsonb, false), ($2, $2, '{"kind":"github"}'::jsonb, true),
           ($3, $3, '{"kind":"notes"}'::jsonb, false), ($4, $4, '{}'::jsonb, false)`, [slack, archived, notes, plain]);
      for (const opts of [undefined, { lock: true }]) {
        const mine = (await engine.listConnectorSources(opts)).filter((s) => s.id.startsWith('smoke-p6-g3-conn-'));
        expect(mine.map((s) => [s.id, s.archived]).sort()).toEqual([[archived, true], [slack, false]]);
        expect(mine.every((s) => /^[0-9a-f-]{36}$/.test(s.incarnation) && s.local_path === null)).toBe(true);
        const cfg = mine.find((s) => s.id === slack)!.config;
        expect(typeof cfg === 'string' ? JSON.parse(cfg) : cfg).toEqual({ kind: 'slack' });
      }
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2, $3, $4)`, [slack, archived, notes, plain]);
    }
  },
// end smoke: listConnectorSources

// smoke: countConnectorCheckpointsKeyed
  countConnectorCheckpointsKeyed: async () => {
    // Counts managed-connector rows keyed by fingerprint and retry rows keyed by completed_keys[0].checkpointKey, ignoring other ops and unlisted keys; an empty alias list counts 0.
    try {
      await engine.executeRaw(
        `INSERT INTO op_checkpoints(op, fingerprint, completed_keys) VALUES
           ('managed-connector', 'smoke-p6-g3-ck-a', '[]'::jsonb),
           ('managed-connector-retry', 'smoke-p6-g3-retry-1', '[{"checkpointKey":"smoke-p6-g3-ck-b"}]'::jsonb),
           ('managed-connector-retry', 'smoke-p6-g3-ck-a', '[{"checkpointKey":"smoke-p6-g3-ck-other"}]'::jsonb),
           ('smoke-p6-g3-other-op', 'smoke-p6-g3-ck-a', '[{"checkpointKey":"smoke-p6-g3-ck-b"}]'::jsonb)`);
      expect(await engine.countConnectorCheckpointsKeyed(['smoke-p6-g3-ck-a', 'smoke-p6-g3-ck-b'])).toBe(2);
      expect(await engine.countConnectorCheckpointsKeyed(['smoke-p6-g3-ck-b'])).toBe(1);
      expect(await engine.countConnectorCheckpointsKeyed(['smoke-p6-g3-ck-other'])).toBe(1);
      expect(await engine.countConnectorCheckpointsKeyed(['smoke-p6-g3-ck-unknown'])).toBe(0);
      expect(await engine.countConnectorCheckpointsKeyed([])).toBe(0);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE fingerprint LIKE 'smoke-p6-g3-%' OR op = 'smoke-p6-g3-other-op'`);
    }
  },
// end smoke: countConnectorCheckpointsKeyed


// smoke: listPagesByOriginPath
  listPagesByOriginPath: async () => {
    // Lists only the source's live pages that record a source_path, by slug in byte order, with a head cut at 400 characters; other sources, soft-deleted and pathless pages are left out.
    const src = 'smoke-p6-g3-origin';
    const other = 'smoke-p6-g3-origin-other';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
    try {
      const long = 'x'.repeat(450);
      await engine.putPage('smoke-p6-g3/origin-b', { type: 'note', title: 'Smoke origin b', compiled_truth: long, source_path: 'notes/b.md' }, { sourceId: src });
      await engine.putPage('smoke-p6-g3/origin-a', { type: 'note', title: 'Smoke origin a', compiled_truth: 'short head', source_path: 'notes/a.md' }, { sourceId: src });
      await engine.putPage('smoke-p6-g3/origin-nopath', { type: 'note', title: 'Smoke origin nopath', compiled_truth: 'no path' }, { sourceId: src });
      await engine.putPage('smoke-p6-g3/origin-deleted', { type: 'note', title: 'Smoke origin deleted', compiled_truth: 'gone', source_path: 'notes/d.md' }, { sourceId: src });
      await engine.putPage('smoke-p6-g3/origin-elsewhere', { type: 'note', title: 'Smoke origin elsewhere', compiled_truth: 'else', source_path: 'notes/e.md' }, { sourceId: other });
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE source_id = $1 AND slug = 'smoke-p6-g3/origin-deleted'`, [src]);
      const rows = await engine.listPagesByOriginPath(src);
      expect(rows.map((r) => [r.slug, r.source_path, r.title])).toEqual([
        ['smoke-p6-g3/origin-a', 'notes/a.md', 'Smoke origin a'], ['smoke-p6-g3/origin-b', 'notes/b.md', 'Smoke origin b']]);
      expect(rows[0]!.head).toBe('short head');
      expect(rows[1]!.head).toBe('x'.repeat(400));
      expect(rows.every((r) => typeof r.id === 'number' && r.revision.length > 0)).toBe(true);
      expect(await engine.listPagesByOriginPath('smoke-p6-g3-origin-no-such-source')).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE source_id IN ($1, $2)`, [src, other]);
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [src, other]);
    }
  },
// end smoke: listPagesByOriginPath

// smoke: readDriftConflictBounds
  readDriftConflictBounds: async () => {
    // Returns null for an unknown source, and for a known one its incarnation with the newest and oldest request sequence of that incarnation only (null when it has none).
    const src = 'smoke-p6-g3-bounds';
    const empty = 'smoke-p6-g3-bounds-empty';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, empty]);
    try {
      expect(await engine.readDriftConflictBounds('smoke-p6-g3-bounds-no-such-source')).toBeNull();
      for (const slug of ['smoke-p6-g3/b1', 'smoke-p6-g3/b2']) {
        await engine.executeRaw(
          `INSERT INTO persistence_requests(principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation, state)
             SELECT 'local_cli', 'smoke', gen_random_uuid(), 'put_page', id, incarnation, $2, 'd', '{}'::jsonb, 0, 0, 'committed' FROM sources WHERE id = $1`, [src, slug]);
      }
      const inc = (await engine.executeRaw<{ i: string }>(`SELECT incarnation::text AS i FROM sources WHERE id = $1`, [src]))[0]!.i;
      const got = await engine.readDriftConflictBounds(src);
      expect(got!.incarnation).toBe(inc);
      expect(BigInt(got!.top!) > BigInt(got!.bottom!)).toBe(true);
      expect(await engine.readDriftConflictBounds(empty)).toMatchObject({ top: null, bottom: null });
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_requests WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [src, empty]);
    }
  },
// end smoke: readDriftConflictBounds

// smoke: listDriftConflictGroups
  listDriftConflictGroups: async () => {
    // Groups only source_changed conflict receipts by slug with receipt, drift, producer and last-request detail, honouring the sequence window, slug prefixes, live-page filter and paging.
    const src = 'smoke-p6-g3-drift-groups';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    const receipt = async (slug: string, state: string, code: string | null, message: string | null, intent: string | null) => (await engine.executeRaw<{ request_id: string }>(
      `INSERT INTO persistence_requests(principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent, intent_bytes, terminal_reservation, state, error_code, error_message)
         SELECT 'local_cli', 'smoke', gen_random_uuid(), 'put_page', id, incarnation, $2, 'd', '{}'::jsonb, $6::jsonb, 0, 0, $3, $4, $5 FROM sources WHERE id = $1
         RETURNING request_id::text AS request_id`, [src, slug, state, code, message, intent]))[0]!.request_id;
    try {
      const a = 'smoke-p6-g3/drift/a';
      const b = 'smoke-p6-g3/drift/b';
      await receipt(a, 'conflict', 'source_changed', 'drift!', null);
      const lastA = await receipt(a, 'conflict', 'source_changed', 'other message', '{"kind":"tool"}');
      await receipt(b, 'conflict', 'source_changed', 'drift!', null);
      await receipt('smoke-p6-g3/drift/c', 'failed', 'source_changed', 'drift!', null);
      await receipt('smoke-p6-g3/drift/d', 'conflict', 'revision_conflict', 'drift!', null);
      const bounds = (await engine.readDriftConflictBounds(src))!;
      const base = { incarnation: bounds.incarnation, floor: '0', through: bounds.top!, requireLivePage: false, excludePrivate: false, after: '', limit: 10, driftMessage: 'drift!' };
      const all = await engine.listDriftConflictGroups(src, base);
      expect([all.slugs, all.receipts]).toEqual([2, 3]);
      expect(all.rows.map((r) => [r.slug, r.receipts, r.drift_receipts])).toEqual([[a, 2, 1], [b, 1, 1]]);
      expect(all.rows[0]!.producers).toEqual(['put_page', 'put_page:tool']);
      expect(all.rows[0]!.last_request_id).toBe(lastA);
      expect(all.rows[0]!.first_seen).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
      const paged = await engine.listDriftConflictGroups(src, { ...base, after: a, limit: 1 });
      expect(paged.rows.map((r) => r.slug)).toEqual([b]);
      expect([paged.slugs, paged.receipts]).toEqual([2, 3]);
      const fenced = await engine.listDriftConflictGroups(src, { ...base, slugPrefixes: ['smoke-p6-g3/drift/a'] });
      expect([fenced.slugs, fenced.receipts, fenced.rows.length]).toEqual([1, 2, 1]);
      const none = await engine.listDriftConflictGroups(src, { ...base, requireLivePage: true });
      expect(none).toEqual({ slugs: 0, receipts: 0, rows: [] });
      const windowed = await engine.listDriftConflictGroups(src, { ...base, floor: bounds.top! });
      expect(windowed).toEqual({ slugs: 0, receipts: 0, rows: [] });
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_requests WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listDriftConflictGroups

// smoke: readDriftConflictDetails
  readDriftConflictDetails: async () => {
    // An empty slug list short-circuits to empty lists; otherwise the newest committed receipt per slug is returned, and recorded file paths only when `paths` is set.
    const src = 'smoke-p6-g3-drift-details';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    const commit = async (slug: string, state: string) => (await engine.executeRaw<{ request_id: string }>(
      `INSERT INTO persistence_requests(principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent, intent_bytes, terminal_reservation, state, completed_at)
         SELECT 'local_cli', 'smoke', gen_random_uuid(), 'put_page', id, incarnation, $2, 'd', '{}'::jsonb, '{}'::jsonb, 0, 0, $3, '2026-01-02T03:04:05Z' FROM sources WHERE id = $1
         RETURNING request_id::text AS request_id`, [src, slug, state]))[0]!.request_id;
    try {
      expect(await engine.readDriftConflictDetails(src, [], { paths: true })).toEqual({ committed: [], recorded: [] });
      const a = 'smoke-p6-g3/details/a';
      const b = 'smoke-p6-g3/details/b';
      await commit(a, 'committed');
      const newestA = await commit(a, 'committed');
      await commit(b, 'conflict');
      await engine.putPage(a, { type: 'note', title: 'Smoke details a', compiled_truth: 'a', source_path: 'notes/a.md' }, { sourceId: src });
      const without = await engine.readDriftConflictDetails(src, [a, b], { paths: false });
      expect(without.committed).toEqual([{ slug: a, request_id: newestA, completed_at: '2026-01-02T03:04:05Z' }]);
      expect(without.recorded).toEqual([]);
      const withPaths = await engine.readDriftConflictDetails(src, [a, b], { paths: true });
      expect(withPaths.recorded).toEqual([{ slug: a, source_path: 'notes/a.md', source_uri: null }]);
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_requests WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM pages WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: readDriftConflictDetails

// smoke: listSourceHoldRecords
  listSourceHoldRecords: async () => {
    // Returns each checkpoint's first record only while it names its source's current incarnation, ordered by source then fingerprint, narrowed by source ids and run id, with the source's mirror_read_only flag.
    const op = 'smoke-p6-g3-hold';
    const [s1, s2] = ['smoke-p6-g3-hold-a', 'smoke-p6-g3-hold-b'];
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [s1]);
    await engine.executeRaw(`INSERT INTO sources(id, name, config) VALUES ($1, $1, '{"mirror_read_only":true}'::jsonb)`, [s2]);
    try {
      const inc = async (id: string) => (await engine.executeRaw<{ i: string }>(`SELECT incarnation::text AS i FROM sources WHERE id = $1`, [id]))[0]!.i;
      const [i1, i2] = [await inc(s1), await inc(s2)];
      const put = (fp: string, record: Record<string, unknown>) => engine.executeRaw(
        `INSERT INTO op_checkpoints(op, fingerprint, completed_keys) VALUES ($1, $2, $3::jsonb)`, [op, fp, JSON.stringify([record])]);
      await put('fp-2', { source_id: s2, incarnation: i2, run_id: 'run-2' });
      await put('fp-1b', { source_id: s1, incarnation: i1, run_id: 'run-1' });
      await put('fp-1a', { source_id: s1, incarnation: i1, run_id: 'run-2' });
      await put('fp-stale', { source_id: s1, incarnation: 'a3a30006-0000-4000-8000-000000000000', run_id: 'run-1' });
      const all = await engine.listSourceHoldRecords(op);
      expect(all.map((r) => [r.record.source_id, r.record.run_id, r.mirror_read_only])).toEqual([[s1, 'run-2', false], [s1, 'run-1', false], [s2, 'run-2', true]]);
      expect((await engine.listSourceHoldRecords(op, { sourceIds: [s2] })).map((r) => r.record.source_id)).toEqual([s2]);
      expect((await engine.listSourceHoldRecords(op, { runId: 'run-1' })).map((r) => r.record.run_id)).toEqual(['run-1']);
      expect(await engine.listSourceHoldRecords(op, { sourceIds: [s1], runId: 'run-9' })).toEqual([]);
      expect(await engine.listSourceHoldRecords('smoke-p6-g3-hold-no-such-op')).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = $1`, [op]);
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [s1, s2]);
    }
  },
// end smoke: listSourceHoldRecords


// smoke: countLiveSegmentedPages
  countLiveSegmentedPages: async () => {
    // Counts live segmented pages (soft-deleted and inline ones excluded); with projectionPending only those whose text projection lags the knowledge revision.
    const slugs = ['smoke-p6-g3/seg-pending', 'smoke-p6-g3/seg-current', 'smoke-p6-g3/seg-deleted', 'smoke-p6-g3/seg-inline'];
    const before = [await engine.countLiveSegmentedPages(), await engine.countLiveSegmentedPages({ projectionPending: true })];
    try {
      for (const slug of slugs) await engine.putPage(slug, { type: 'note', title: `Smoke ${slug}`, compiled_truth: 'abc' });
      await engine.executeRaw(
        `UPDATE pages SET body_storage = 'segmented', compiled_truth = NULL, timeline = NULL, body_bytes = 3, body_generation = 1
          WHERE slug IN ($1, $2, $3)`, slugs.slice(0, 3));
      await engine.executeRaw(`UPDATE pages SET text_projection_revision = knowledge_revision WHERE slug = $1`, [slugs[1]]);
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE slug = $1`, [slugs[2]]);
      expect(await engine.countLiveSegmentedPages()).toBe(before[0]! + 2);
      expect(await engine.countLiveSegmentedPages({ projectionPending: true })).toBe(before[1]! + 1);
      expect(await engine.countLiveSegmentedPages({ projectionPending: false })).toBe(before[0]! + 2);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE slug = ANY($1::text[])`, [slugs]);
    }
    expect(await engine.countLiveSegmentedPages()).toBe(before[0]);
  },
// end smoke: countLiveSegmentedPages

// smoke: countValidityLapsedFacts
  countValidityLapsedFacts: async () => {
    // Counts facts whose valid_until has passed and that are not yet expired; a future window or an expired fact does not count.
    const src = 'smoke-p6-g3-lapsed';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const before = await engine.countValidityLapsedFacts();
      const mk = async (text: string) => (await engine.insertFact({ fact: text, source: 'smoke-p6-g3', entity_slug: 'smoke-p6-g3/e' }, { source_id: src })).id;
      const lapsed = await mk('smoke-p6-g3 lapsed fact');
      const future = await mk('smoke-p6-g3 future fact');
      const expired = await mk('smoke-p6-g3 expired fact');
      await engine.executeRaw(`UPDATE facts SET valid_until = now() - interval '1 day' WHERE id IN ($1, $2)`, [lapsed, expired]);
      await engine.executeRaw(`UPDATE facts SET valid_until = now() + interval '1 day' WHERE id = $1`, [future]);
      await engine.executeRaw(`UPDATE facts SET expired_at = now() WHERE id = $1`, [expired]);
      expect(await engine.countValidityLapsedFacts()).toBe(before + 1);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: countValidityLapsedFacts

// smoke: countOrphanEventProjections
  countOrphanEventProjections: async () => {
    // Counts timeline entries whose event page is soft-deleted, within the given sources (null: all); a live event page, no event page or another source is not counted.
    const src = 'smoke-p6-g3-orphan-events';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const owner = await engine.putPage('smoke-p6-g3/ev-owner', { type: 'note', title: 'Smoke event owner', compiled_truth: 'o' }, { sourceId: src });
      const dead = await engine.putPage('smoke-p6-g3/ev-dead', { type: 'note', title: 'Smoke dead event', compiled_truth: 'd' }, { sourceId: src });
      const live = await engine.putPage('smoke-p6-g3/ev-live', { type: 'note', title: 'Smoke live event', compiled_truth: 'l' }, { sourceId: src });
      const before = await engine.countOrphanEventProjections(null);
      expect(await engine.countOrphanEventProjections([src])).toBe(0);
      await engine.executeRaw(
        `INSERT INTO timeline_entries(page_id, date, summary, event_page_id) VALUES
           ($1, '2026-01-01', 'smoke dead', $2), ($1, '2026-01-02', 'smoke live', $3), ($1, '2026-01-03', 'smoke none', NULL)`, [owner.id, dead.id, live.id]);
      expect(await engine.countOrphanEventProjections([src])).toBe(0);
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE id = $1`, [dead.id]);
      expect(await engine.countOrphanEventProjections([src])).toBe(1);
      expect(await engine.countOrphanEventProjections(['smoke-p6-g3-orphan-events-no-such-source'])).toBe(0);
      expect(await engine.countOrphanEventProjections([])).toBe(0);
      expect(await engine.countOrphanEventProjections(null)).toBe(before + 1);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: countOrphanEventProjections

// smoke: countConversationPipelinePages
  countConversationPipelinePages: async () => {
    // Counts live pages of the given types whose slug matches none of the LIKE patterns; soft-deleted pages and other types are not counted, and an empty type list counts 0.
    const type = 'smoke-p6-g3-conv';
    try {
      await engine.putPage('smoke-p6-g3/conv/a', { type, title: 'Smoke conv a', compiled_truth: 'a' });
      await engine.putPage('smoke-p6-g3/conv/b', { type, title: 'Smoke conv b', compiled_truth: 'b' });
      await engine.putPage('smoke-p6-g3/other/c', { type, title: 'Smoke conv c', compiled_truth: 'c' });
      await engine.putPage('smoke-p6-g3/other/d', { type, title: 'Smoke conv d', compiled_truth: 'd' });
      await engine.putPage('smoke-p6-g3/other/e', { type: 'note', title: 'Smoke conv e', compiled_truth: 'e' });
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE slug = 'smoke-p6-g3/other/d'`);
      expect(await engine.countConversationPipelinePages([type], ['smoke-p6-g3/conv/%'])).toBe(1);
      expect(await engine.countConversationPipelinePages([type], ['smoke-p6-g3/conv/%', 'smoke-p6-g3/other/%'])).toBe(0);
      expect(await engine.countConversationPipelinePages([type], ['no-match/%'])).toBe(3);
      expect(await engine.countConversationPipelinePages([], ['no-match/%'])).toBe(0);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE slug LIKE 'smoke-p6-g3/conv/%' OR slug LIKE 'smoke-p6-g3/other/%'`);
    }
  },
// end smoke: countConversationPipelinePages

// smoke: listPersistentWriterContention
  listPersistentWriterContention: async () => {
    // Lists per source the deferred facts writes (summary prefix = reason) that persist, i.e. more than 10 or the oldest over an hour old, unless a later completed facts-absorb job covers the page.
    const reason = 'smoke-p6-g3-reason';
    const [old, fresh, covered, many] = ['smoke-p6-g3-wc-a-old', 'smoke-p6-g3-wc-b-fresh', 'smoke-p6-g3-wc-c-covered', 'smoke-p6-g3-wc-d-many'];
    const log = (src: string, ref: string, age: string) => engine.executeRaw(
      `INSERT INTO ingest_log(source_id, source_type, source_ref, summary, created_at) VALUES ($1, 'facts:absorb', $2, $3, now() - $4::interval)`,
      [src, ref, `${reason}:deferred`, age]);
    try {
      await log(old, 'smoke-p6-g3/wc-old', '2 hours');
      await log(fresh, 'smoke-p6-g3/wc-fresh', '1 minute');
      await log(covered, 'smoke-p6-g3/wc-covered', '2 hours');
      for (let i = 0; i < 11; i++) await log(many, `smoke-p6-g3/wc-many-${i}`, '1 minute');
      await engine.executeRaw(
        `INSERT INTO minion_jobs(name, status, data, finished_at, submission_authority) VALUES ('facts-absorb', 'completed', $1::jsonb, now(), '{}'::jsonb)`,
        [JSON.stringify({ slug: 'smoke-p6-g3/wc-covered', sourceId: covered })]);
      const rows = await engine.listPersistentWriterContention(reason);
      expect(rows.map((r) => [r.source_id, r.n])).toEqual([[old, 1], [many, 11]]);
      const ageMs = Date.now() - new Date(rows[0]!.oldest).getTime();
      expect(ageMs).toBeGreaterThan(3_600_000);
      expect(ageMs).toBeLessThan(3 * 3_600_000);
      expect(await engine.listPersistentWriterContention('smoke-p6-g3-other-reason')).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE name = 'facts-absorb' AND data->>'slug' = 'smoke-p6-g3/wc-covered'`);
      await engine.executeRaw(`DELETE FROM ingest_log WHERE source_id LIKE 'smoke-p6-g3-wc-%'`);
    }
  },
// end smoke: listPersistentWriterContention

// smoke: countRowTrustTiers
  countRowTrustTiers: async () => {
    // Groups the rows of facts, takes or timeline_entries by stored trust_tier with numeric counts; rows this smoke adds raise exactly their tier's count.
    const src = 'smoke-p6-g3-tiers';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    const tally = async (table: 'facts' | 'takes' | 'timeline_entries') => {
      const rows = await engine.countRowTrustTiers(table);
      expect(rows.every((r) => typeof r.n === 'number')).toBe(true);
      return new Map(rows.map((r) => [r.tier, r.n]));
    };
    try {
      const page = await engine.putPage('smoke-p6-g3/tiers', { type: 'note', title: 'Smoke tiers', compiled_truth: 't' }, { sourceId: src });
      const before: Record<'facts' | 'takes' | 'timeline_entries', Map<string | null, number>> = {
        facts: await tally('facts'), takes: await tally('takes'), timeline_entries: await tally('timeline_entries') };
      const a = await engine.insertFact({ fact: 'smoke-p6-g3 tier a', source: 'smoke-p6-g3', entity_slug: 'smoke-p6-g3/e' }, { source_id: src });
      const b = await engine.insertFact({ fact: 'smoke-p6-g3 tier b', source: 'smoke-p6-g3', entity_slug: 'smoke-p6-g3/e' }, { source_id: src });
      await engine.executeRaw(`UPDATE facts SET trust_tier = 'external_untrusted' WHERE id IN ($1, $2)`, [a.id, b.id]);
      await engine.executeRaw(`INSERT INTO takes(page_id, row_num, claim, kind, holder) VALUES ($1, 1, 'smoke-p6-g3 take', 'take', 'world')`, [page.id]);
      await engine.executeRaw(`INSERT INTO timeline_entries(page_id, date, summary) VALUES ($1, '2026-01-01', 'smoke tier')`, [page.id]);
      // The write guard only lets a tier be lowered, so lower the new rows after inserting them.
      await engine.executeRaw(`UPDATE takes SET trust_tier = 'external_untrusted' WHERE page_id = $1`, [page.id]);
      await engine.executeRaw(`UPDATE timeline_entries SET trust_tier = 'external_untrusted' WHERE page_id = $1`, [page.id]);
      const bump = (m: Map<string | null, number>, n: number) => (m.get('external_untrusted') ?? 0) + n;
      expect((await tally('facts')).get('external_untrusted')).toBe(bump(before.facts, 2));
      expect((await tally('takes')).get('external_untrusted')).toBe(bump(before.takes, 1));
      expect((await tally('timeline_entries')).get('external_untrusted')).toBe(bump(before.timeline_entries, 1));
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: countRowTrustTiers

// smoke: countLegacyUnknownBySource
  countLegacyUnknownBySource: async () => {
    // Per source sums the unknown-tier rows of live pages, facts, takes and timeline entries whose id is within each table's ceiling (null ceilings admit all), narrowed by source ids.
    const src = 'smoke-p6-g3-legacy';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const page = await engine.putPage('smoke-p6-g3/legacy', { type: 'note', title: 'Smoke legacy', compiled_truth: 'l' }, { sourceId: src });
      const a = await engine.insertFact({ fact: 'smoke-p6-g3 legacy a', source: 'smoke-p6-g3', entity_slug: 'smoke-p6-g3/e' }, { source_id: src });
      const b = await engine.insertFact({ fact: 'smoke-p6-g3 legacy b', source: 'smoke-p6-g3', entity_slug: 'smoke-p6-g3/e' }, { source_id: src });
      const c = await engine.insertFact({ fact: 'smoke-p6-g3 legacy c', source: 'smoke-p6-g3', entity_slug: 'smoke-p6-g3/e' }, { source_id: src });
      // Rows written without a declared writer land at 'unknown'; the guard only allows lowering, so lower one fact out of the count.
      await engine.executeRaw(`INSERT INTO takes(page_id, row_num, claim, kind, holder) VALUES ($1, 1, 'smoke-p6-g3 take', 'take', 'world')`, [page.id]);
      await engine.executeRaw(`INSERT INTO timeline_entries(page_id, date, summary) VALUES ($1, '2026-01-01', 'smoke legacy')`, [page.id]);
      await engine.executeRaw(`UPDATE facts SET trust_tier = 'external_untrusted' WHERE id = $1`, [c.id]);
      expect(a.id).not.toBe(b.id);
      const maxId = async (table: string) => (await engine.executeRaw<{ m: number }>(`SELECT max(id)::int AS m FROM ${table}`))[0]!.m;
      const zero = { pages: 0, facts: 0, takes: 0, timeline_entries: 0 };
      expect(await engine.countLegacyUnknownBySource(null, [src])).toEqual([{ source_id: src, n: 5 }]);
      expect(await engine.countLegacyUnknownBySource(zero, [src])).toEqual([]);
      expect(await engine.countLegacyUnknownBySource({ ...zero, facts: await maxId('facts') }, [src])).toEqual([{ source_id: src, n: 2 }]);
      expect(await engine.countLegacyUnknownBySource({ ...zero, pages: await maxId('pages') }, [src])).toEqual([{ source_id: src, n: 1 }]);
      expect(await engine.countLegacyUnknownBySource(null, ['smoke-p6-g3-legacy-no-such-source'])).toEqual([]);
      expect((await engine.countLegacyUnknownBySource(null)).find((r) => r.source_id === src)).toEqual({ source_id: src, n: 5 });
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: countLegacyUnknownBySource

// smoke: listTrustColumns
  listTrustColumns: async () => {
    // Lists columns of only the trust-backfill tables (pages, facts, takes, timeline_entries, sources, persistence_requests, derivation_inputs), including each table's trust or config column.
    const rows = await engine.listTrustColumns();
    const allowed = new Set(['pages', 'facts', 'takes', 'timeline_entries', 'sources', 'persistence_requests', 'derivation_inputs']);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => allowed.has(r.table_name) && r.column_name.length > 0)).toBe(true);
    const has = (t: string, c: string) => rows.some((r) => r.table_name === t && r.column_name === c);
    for (const table of ['pages', 'facts', 'takes', 'timeline_entries']) expect(has(table, 'trust_tier')).toBe(true);
    expect(has('sources', 'config')).toBe(true);
    expect(has('persistence_requests', 'principal_kind')).toBe(true);
    expect(rows.some((r) => r.table_name === 'chunks')).toBe(false);
  },
// end smoke: listTrustColumns

// smoke: listTrustClaimTargets
  listTrustClaimTargets: async () => {
    // 'owned' lists every non-connector source with its claimed flag, 'named' only the named non-connector ones by id, 'claimed' only claimed non-connector ones; connector sources never appear.
    const [claimed, plain, half, conn] = ['smoke-p6-g3-trust-a-claimed', 'smoke-p6-g3-trust-b-plain', 'smoke-p6-g3-trust-c-half', 'smoke-p6-g3-trust-d-conn'];
    const mine = (rows: Array<{ id: string; claimed: boolean }>) => rows.filter((r) => r.id.startsWith('smoke-p6-g3-trust-')).map((r) => [r.id, r.claimed]);
    try {
      await engine.executeRaw(
        `INSERT INTO sources(id, name, config) VALUES
           ($1, $1, '{"trust_claimed_at":"2026-01-01","trust_tier":"operator_curated"}'::jsonb),
           ($2, $2, '{}'::jsonb),
           ($3, $3, '{"trust_claimed_at":"2026-01-01","trust_tier":"agent_written"}'::jsonb),
           ($4, $4, '{"kind":"slack","trust_claimed_at":"2026-01-01","trust_tier":"operator_curated"}'::jsonb)`, [claimed, plain, half, conn]);
      expect(mine(await engine.listTrustClaimTargets('owned')).sort()).toEqual([[claimed, true], [plain, false], [half, false]]);
      expect(mine(await engine.listTrustClaimTargets('named', [plain, conn, claimed]))).toEqual([[claimed, true], [plain, false]]);
      expect(await engine.listTrustClaimTargets('named', [])).toEqual([]);
      expect(await engine.listTrustClaimTargets('named')).toEqual([]);
      expect(mine(await engine.listTrustClaimTargets('claimed'))).toEqual([[claimed, true]]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2, $3, $4)`, [claimed, plain, half, conn]);
    }
  },
// end smoke: listTrustClaimTargets

// smoke: countClaimLiftedRows
  countClaimLiftedRows: async () => {
    // Counts rows of the table stamped write_origin.channel='trust_claim' with no owner_decision; an owner-settled row or another channel does not count.
    const src = 'smoke-p6-g3-lifted';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const page = await engine.putPage('smoke-p6-g3/lifted', { type: 'note', title: 'Smoke lifted', compiled_truth: 'l' }, { sourceId: src });
      const a = await engine.insertFact({ fact: 'smoke-p6-g3 lifted a', source: 'smoke-p6-g3', entity_slug: 'smoke-p6-g3/e' }, { source_id: src });
      const b = await engine.insertFact({ fact: 'smoke-p6-g3 lifted b', source: 'smoke-p6-g3', entity_slug: 'smoke-p6-g3/e' }, { source_id: src });
      const c = await engine.insertFact({ fact: 'smoke-p6-g3 lifted c', source: 'smoke-p6-g3', entity_slug: 'smoke-p6-g3/e' }, { source_id: src });
      await engine.executeRaw(`INSERT INTO takes(page_id, row_num, claim, kind, holder) VALUES ($1, 1, 'smoke-p6-g3 take', 'take', 'world')`, [page.id]);
      await engine.executeRaw(`INSERT INTO timeline_entries(page_id, date, summary) VALUES ($1, '2026-01-01', 'smoke lifted')`, [page.id]);
      const tables = ['pages', 'facts', 'takes', 'timeline_entries'] as const;
      const before: number[] = [];
      for (const t of tables) before.push(await engine.countClaimLiftedRows(t));
      const lift = `'{"channel":"trust_claim"}'::jsonb`;
      await engine.executeRaw(`UPDATE facts SET write_origin = ${lift} WHERE id IN ($1, $2)`, [a.id, b.id]);
      await engine.executeRaw(`UPDATE facts SET write_origin = '{"channel":"trust_claim","owner_decision":{"by":"smoke"}}'::jsonb WHERE id = $1`, [c.id]);
      await engine.executeRaw(`UPDATE pages SET write_origin = ${lift} WHERE id = $1`, [page.id]);
      await engine.executeRaw(`UPDATE takes SET write_origin = ${lift} WHERE page_id = $1`, [page.id]);
      await engine.executeRaw(`UPDATE timeline_entries SET write_origin = '{"channel":"mcp"}'::jsonb WHERE page_id = $1`, [page.id]);
      const after: number[] = [];
      for (const t of tables) after.push(await engine.countClaimLiftedRows(t));
      expect(after.map((n, i) => n - before[i]!)).toEqual([1, 2, 1, 0]);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: countClaimLiftedRows


// smoke: readPurgeSourceLocalPath
  readPurgeSourceLocalPath: async () => {
    // Returns the source's checkout path, and null for a source without one or one that does not exist.
    const [withPath, without] = ['smoke-p6-g3-localpath-with', 'smoke-p6-g3-localpath-without'];
    try {
      await engine.executeRaw(`INSERT INTO sources(id, name, local_path) VALUES ($1, $1, '/smoke-p6-g3/checkout'), ($2, $2, NULL)`, [withPath, without]);
      expect(await engine.readPurgeSourceLocalPath(withPath)).toBe('/smoke-p6-g3/checkout');
      expect(await engine.readPurgeSourceLocalPath(without)).toBeNull();
      expect(await engine.readPurgeSourceLocalPath('smoke-p6-g3-localpath-no-such-source')).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [withPath, without]);
    }
  },
// end smoke: readPurgeSourceLocalPath

// smoke: listGitEffectsCarryingReason
  listGitEffectsCarryingReason: async () => {
    // Returns the source's git-kind effects whose data carries the needle, its escaped form or the folded JSON form (with their request id and state), in id order; other kinds and sources are left out.
    const src = 'smoke-p6-g3-git-effects';
    const other = 'smoke-p6-g3-git-effects-other';
    try {
      await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
      const inc = async (id: string) => (await engine.executeRaw<{ i: string }>(`SELECT incarnation::text AS i FROM sources WHERE id = $1`, [id]))[0]!.i;
      const request = async (id: string) => (await engine.executeRaw<{ id: string; request_id: string }>(
        `INSERT INTO persistence_requests(principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation, state)
           VALUES ('local_cli', 'smoke', gen_random_uuid(), 'put_page', $1, $2::uuid, 'smoke-p6-g3/git', 'd', '{}'::jsonb, 0, 0, 'committed') RETURNING id::text AS id, request_id::text AS request_id`,
        [id, await inc(id)]))[0]!;
      const effect = async (source: string, kind: string, data: unknown) => {
        const req = await request(source);
        const id = (await engine.executeRaw<{ id: string }>(
          `INSERT INTO persistence_effects(request_id, kind, data, source_id) VALUES ($1::uuid, $2, $3::jsonb, $4) RETURNING id::text AS id`,
          [req.id, kind, JSON.stringify(data), source]))[0]!.id;
        return { id, request_id: req.request_id };
      };
      const plain = await effect(src, 'git', { message: 'Fix: Smoke-P6-G3 secret claim' });
      await effect(src, 'git', { message: 'unrelated commit' });
      const escaped = await effect(src, 'git', { message: 'has smoke-p6-g3-escaped-form inside' });
      const folded = await effect(src, 'git', { message: 'has smoke-p6-g3-folded-form inside' });
      await effect(src, 'other', { message: 'Fix: Smoke-P6-G3 secret claim' });
      await effect(other, 'git', { message: 'Fix: Smoke-P6-G3 secret claim' });
      const rows = await engine.listGitEffectsCarryingReason(src, 'smoke-p6-g3 secret claim', 'smoke-p6-g3-escaped-form', 'smoke-p6-g3-folded-form');
      expect(rows.map((r) => r.id)).toEqual([plain.id, escaped.id, folded.id]);
      expect(rows.map((r) => r.request_id)).toEqual([plain.request_id, escaped.request_id, folded.request_id]);
      expect(rows.every((r) => typeof r.state === 'string')).toBe(true);
      expect(rows[0]!.data).toEqual({ message: 'Fix: Smoke-P6-G3 secret claim' });
      expect(await engine.listGitEffectsCarryingReason(src, 'smoke-p6-g3-no-such-text', 'no-such-escaped', 'no-such-folded')).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_effects WHERE source_id IN ($1, $2)`, [src, other]);
      await engine.executeRaw(`DELETE FROM persistence_requests WHERE source_id IN ($1, $2)`, [src, other]);
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [src, other]);
    }
  },
// end smoke: listGitEffectsCarryingReason

// smoke: listPurgeMatchCandidates
  listPurgeMatchCandidates: async () => {
    // Returns the source's facts containing the text case-insensitively, in id order, at most 25, each cut to 160 characters with its expired flag; other sources are not matched.
    const src = 'smoke-p6-g3-match';
    const other = 'smoke-p6-g3-match-other';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
    try {
      const ids: number[] = [];
      for (let i = 0; i < 26; i++) {
        const fact = i === 0 ? `Smoke-P6-G3 MATCH ${'y'.repeat(200)}` : `smoke-p6-g3 match number ${i}`;
        ids.push((await engine.insertFact({ fact, source: 'smoke-p6-g3', entity_slug: 'smoke-p6-g3/e' }, { source_id: src })).id);
      }
      await engine.insertFact({ fact: 'smoke-p6-g3 match elsewhere', source: 'smoke-p6-g3', entity_slug: 'smoke-p6-g3/e' }, { source_id: other });
      await engine.insertFact({ fact: 'smoke-p6-g3 not a hit', source: 'smoke-p6-g3', entity_slug: 'smoke-p6-g3/e' }, { source_id: src });
      await engine.executeRaw(`UPDATE facts SET expired_at = now() WHERE id = $1`, [ids[1]]);
      const rows = await engine.listPurgeMatchCandidates(src, 'SMOKE-p6-G3 match');
      expect(rows).toHaveLength(25);
      expect(rows.map((r) => r.id)).toEqual(ids.slice(0, 25));
      expect(rows[0]!.fact).toHaveLength(160);
      expect(rows[0]).toMatchObject({ entity_slug: 'smoke-p6-g3/e', expired: false });
      expect(['private', 'world']).toContain(rows[0]!.visibility);
      expect(rows[1]!.expired).toBe(true);
      expect((await engine.listPurgeMatchCandidates(src, 'smoke-p6-g3 not a hit')).map((r) => r.fact)).toEqual(['smoke-p6-g3 not a hit']);
      expect(await engine.listPurgeMatchCandidates(src, 'smoke-p6-g3 no such text')).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [src, other]);
    }
  },
// end smoke: listPurgeMatchCandidates

// smoke: lockPurgeSource
  lockPurgeSource: async () => {
    // Returns the source's incarnation and archived flag, and null for a source that does not exist.
    const [live, archived] = ['smoke-p6-g3-lock-live', 'smoke-p6-g3-lock-archived'];
    try {
      await engine.executeRaw(`INSERT INTO sources(id, name, archived) VALUES ($1, $1, false), ($2, $2, true)`, [live, archived]);
      const inc = (await engine.executeRaw<{ i: string }>(`SELECT incarnation::text AS i FROM sources WHERE id = $1`, [live]))[0]!.i;
      expect(await engine.lockPurgeSource(live)).toEqual({ incarnation: inc, archived: false });
      expect((await engine.lockPurgeSource(archived))!.archived).toBe(true);
      expect(await engine.lockPurgeSource('smoke-p6-g3-lock-no-such-source')).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [live, archived]);
    }
  },
// end smoke: lockPurgeSource

// smoke: listPurgePagesById
  listPurgePagesById: async () => {
    // Returns slug, page id and knowledge revision for the source's pages with the given ids only; another source's id and an empty list return nothing.
    const src = 'smoke-p6-g3-purge-pages';
    const other = 'smoke-p6-g3-purge-pages-other';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
    try {
      const a = await engine.putPage('smoke-p6-g3/pp-a', { type: 'note', title: 'Smoke pp a', compiled_truth: 'a' }, { sourceId: src });
      const b = await engine.putPage('smoke-p6-g3/pp-b', { type: 'note', title: 'Smoke pp b', compiled_truth: 'b' }, { sourceId: src });
      const c = await engine.putPage('smoke-p6-g3/pp-c', { type: 'note', title: 'Smoke pp c', compiled_truth: 'c' }, { sourceId: other });
      const rows = (await engine.listPurgePagesById(src, [a.id, b.id, c.id])).sort((x, y) => x.slug.localeCompare(y.slug));
      expect(rows.map((r) => [r.slug, r.page_id])).toEqual([['smoke-p6-g3/pp-a', a.id], ['smoke-p6-g3/pp-b', b.id]]);
      const rev = (await engine.executeRaw<{ r: string }>(`SELECT knowledge_revision::text AS r FROM pages WHERE id = $1`, [a.id]))[0]!.r;
      expect(rows[0]!.revision).toBe(rev);
      expect(await engine.listPurgePagesById(src, [c.id])).toEqual([]);
      expect(await engine.listPurgePagesById(src, [])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE source_id IN ($1, $2)`, [src, other]);
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [src, other]);
    }
  },
// end smoke: listPurgePagesById

// smoke: listPagesForPurgeRewrite
  listPagesForPurgeRewrite: async () => {
    // Returns the source's pages with the given ids as whole rows in slug byte order, each with its sorted tags as purge_tags; other sources' pages and unlisted ids are left out.
    const src = 'smoke-p6-g3-rewrite-list';
    const other = 'smoke-p6-g3-rewrite-list-other';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
    try {
      const b = await engine.putPage('smoke-p6-g3/rw-b', { type: 'note', title: 'Smoke rw b', compiled_truth: 'body b' }, { sourceId: src });
      const a = await engine.putPage('smoke-p6-g3/rw-a', { type: 'note', title: 'Smoke rw a', compiled_truth: 'body a' }, { sourceId: src });
      const skipped = await engine.putPage('smoke-p6-g3/rw-skipped', { type: 'note', title: 'Smoke rw skipped', compiled_truth: 'skipped' }, { sourceId: src });
      const c = await engine.putPage('smoke-p6-g3/rw-c', { type: 'note', title: 'Smoke rw c', compiled_truth: 'body c' }, { sourceId: other });
      await engine.executeRaw(`INSERT INTO tags(page_id, tag) VALUES ($1, 'beta'), ($1, 'alpha')`, [a.id]);
      const rows = await engine.listPagesForPurgeRewrite(src, [b.id, a.id, c.id]);
      expect(rows.map((r) => r.slug)).toEqual(['smoke-p6-g3/rw-a', 'smoke-p6-g3/rw-b']);
      expect(rows[0]).toMatchObject({ id: a.id, title: 'Smoke rw a', compiled_truth: 'body a', purge_tags: ['alpha', 'beta'] });
      expect(rows[1]!.purge_tags).toEqual([]);
      expect(rows.some((r) => r.id === skipped.id)).toBe(false);
      expect(await engine.listPagesForPurgeRewrite(src, [])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE source_id IN ($1, $2)`, [src, other]);
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [src, other]);
    }
  },
// end smoke: listPagesForPurgeRewrite

// smoke: updatePageBodyForPurge
  updatePageBodyForPurge: async () => {
    // Stores the page's new body, timeline and content hash and voids its text projection and embedding signature; a wrong source id changes nothing.
    const src = 'smoke-p6-g3-rewrite-body';
    const other = 'smoke-p6-g3-rewrite-body-other';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
    try {
      const page = await engine.putPage('smoke-p6-g3/rwb', { type: 'note', title: 'Smoke rwb', compiled_truth: 'original secret body' }, { sourceId: src });
      await engine.executeRaw(`UPDATE pages SET text_projection_revision = knowledge_revision, embedding_signature = 'smoke-sig' WHERE id = $1`, [page.id]);
      const read = async () => (await engine.executeRaw<{ compiled_truth: string; timeline: string; content_hash: string; tp: string | null; sig: string | null }>(
        `SELECT compiled_truth, timeline, content_hash, text_projection_revision::text AS tp, embedding_signature AS sig FROM pages WHERE id = $1`, [page.id]))[0]!;
      await engine.updatePageBodyForPurge(other, page.id, 'WRONG', 'WRONG', 'wronghash');
      const untouched = await read();
      expect(untouched.compiled_truth).toBe('original secret body');
      expect(untouched.tp).not.toBeNull();
      expect(untouched.sig).toBe('smoke-sig');
      await engine.updatePageBodyForPurge(src, page.id, 'purged body', '- 2026-01-01 | smoke', 'smoke-hash-1');
      expect(await read()).toEqual({ compiled_truth: 'purged body', timeline: '- 2026-01-01 | smoke', content_hash: 'smoke-hash-1', tp: null, sig: null });
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE source_id IN ($1, $2)`, [src, other]);
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [src, other]);
    }
  },
// end smoke: updatePageBodyForPurge

// smoke: purgeSubjectPageLive
  purgeSubjectPageLive: async () => {
    // True only when a live (not soft-deleted) page of that source holds the slug; a soft-deleted page, another source or an absent slug is false.
    const src = 'smoke-p6-g3-subject-live';
    const other = 'smoke-p6-g3-subject-live-other';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
    try {
      await engine.putPage('smoke-p6-g3/sl-live', { type: 'note', title: 'Smoke sl live', compiled_truth: 'l' }, { sourceId: src });
      await engine.putPage('smoke-p6-g3/sl-dead', { type: 'note', title: 'Smoke sl dead', compiled_truth: 'd' }, { sourceId: src });
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE source_id = $1 AND slug = 'smoke-p6-g3/sl-dead'`, [src]);
      expect(await engine.purgeSubjectPageLive(src, 'smoke-p6-g3/sl-live')).toBe(true);
      expect(await engine.purgeSubjectPageLive(src, 'smoke-p6-g3/sl-dead')).toBe(false);
      expect(await engine.purgeSubjectPageLive(other, 'smoke-p6-g3/sl-live')).toBe(false);
      expect(await engine.purgeSubjectPageLive(src, 'smoke-p6-g3/sl-absent')).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE source_id IN ($1, $2)`, [src, other]);
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [src, other]);
    }
  },
// end smoke: purgeSubjectPageLive

// smoke: listStagingPartEdges
  listStagingPartEdges: async () => {
    // Returns the first and last `keep` bytes of each upload part of the source's live stagings in (staging, part) order after the cursor; committed stagings are skipped and a short part returns whole.
    const src = 'smoke-p6-g3-staging-edges';
    const live = 'a3a30007-0000-4000-8000-000000000001';
    const done = 'a3a30007-0000-4000-8000-000000000002';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      for (const [id, state] of [[live, 'open'], [done, 'committed']] as const) {
        await engine.executeRaw(
          `INSERT INTO page_body_stagings(id, kind, principal_kind, principal_id, client_request_id, source_id, source_incarnation, slug, mode, declared_bytes, reserved_bytes, state, idle_expires_at, hard_expires_at)
             SELECT $1::uuid, 'upload', 'local_cli', 'smoke', gen_random_uuid(), id, incarnation, 'smoke-p6-g3/staging', 'create', 10, 10, $3, now() + interval '1 hour', now() + interval '1 hour' FROM sources WHERE id = $2`,
          [id, src, state]);
        for (const [no, hex] of [[0, '68656c6c6f776f726c64'], [1, '6162636465666768'], [2, '6162']] as const) {
          await engine.executeRaw(
            `INSERT INTO page_body_staging_parts(staging_id, part_no, byte_start, byte_len, sha256, body) VALUES ($1::uuid, $2, 0, $3, decode('00', 'hex'), decode($4, 'hex'))`,
            [id, no, hex.length / 2, hex]);
        }
      }
      const text = (b: Uint8Array) => Buffer.from(b).toString();
      const rows = await engine.listStagingPartEdges(src, 3, { id: '00000000-0000-0000-0000-000000000000', part: -1 });
      expect(rows.map((r) => [r.id, r.part_no, text(r.head), text(r.tail)])).toEqual([
        [live, 0, 'hel', 'rld'], [live, 1, 'abc', 'fgh'], [live, 2, 'ab', 'ab']]);
      const after = await engine.listStagingPartEdges(src, 3, { id: live, part: 0 });
      expect(after.map((r) => r.part_no)).toEqual([1, 2]);
      expect(await engine.listStagingPartEdges(src, 3, { id: live, part: 2 })).toEqual([]);
      expect(await engine.listStagingPartEdges('smoke-p6-g3-staging-edges-no-such-source', 3, { id: '00000000-0000-0000-0000-000000000000', part: -1 })).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listStagingPartEdges

// smoke: listStagingsHoldingClaim
  listStagingsHoldingClaim: async () => {
    // Returns the ids of the source's live stagings whose upload parts hold the claim; a staging without it, a committed staging and another source's staging are not returned.
    const src = 'smoke-p6-g3-staging-claim';
    const other = 'smoke-p6-g3-staging-claim-other';
    const ids = { holds: 'a3a30008-0000-4000-8000-000000000001', clean: 'a3a30008-0000-4000-8000-000000000002', done: 'a3a30008-0000-4000-8000-000000000003', foreign: 'a3a30008-0000-4000-8000-000000000004' };
    const claim = 'Smoke-P6-G3 Secret Claim';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
    try {
      const stage = async (id: string, source: string, state: string, body: string) => {
        await engine.executeRaw(
          `INSERT INTO page_body_stagings(id, kind, principal_kind, principal_id, client_request_id, source_id, source_incarnation, slug, mode, declared_bytes, reserved_bytes, state, idle_expires_at, hard_expires_at)
             SELECT $1::uuid, 'upload', 'local_cli', 'smoke', gen_random_uuid(), id, incarnation, 'smoke-p6-g3/staging', 'create', 10, 10, $3, now() + interval '1 hour', now() + interval '1 hour' FROM sources WHERE id = $2`,
          [id, source, state]);
        await engine.executeRaw(
          `INSERT INTO page_body_staging_parts(staging_id, part_no, byte_start, byte_len, sha256, body) VALUES ($1::uuid, 0, 0, $3, decode('00', 'hex'), convert_to($2, 'UTF8'))`,
          [id, body, Buffer.byteLength(body)]);
      };
      await stage(ids.holds, src, 'open', `before ${claim} after`);
      await stage(ids.clean, src, 'open', 'nothing sensitive here');
      await stage(ids.done, src, 'committed', `before ${claim} after`);
      await stage(ids.foreign, other, 'open', `before ${claim} after`);
      expect(await engine.listStagingsHoldingClaim(src, claim)).toEqual([ids.holds]);
      expect(await engine.listStagingsHoldingClaim(other, claim)).toEqual([ids.foreign]);
      expect(await engine.listStagingsHoldingClaim(src, 'smoke-p6-g3 claim nobody stored')).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [src, other]);
    }
  },
// end smoke: listStagingsHoldingClaim

// smoke: listRequestsCarryingClaim
  listRequestsCarryingClaim: async () => {
    // Returns the source's requests whose intent, outcome or error text carries the claim in any needle form, in sequence order and capped by limit; other sources' and clean requests are not returned.
    const src = 'smoke-p6-g3-req-claim';
    const other = 'smoke-p6-g3-req-claim-other';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
    const req = async (source: string, intent: unknown, message: string | null) => (await engine.executeRaw<{ id: string }>(
      `INSERT INTO persistence_requests(principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent, intent_bytes, terminal_reservation, state, error_message)
         SELECT 'oauth_client', 'smoke-client', gen_random_uuid(), 'put_page', id, incarnation, 'smoke-p6-g3/rc', 'd', '{}'::jsonb, $2::jsonb, 0, 0, 'failed', $3 FROM sources WHERE id = $1 RETURNING id::text AS id`,
      [source, JSON.stringify(intent), message]))[0]!.id;
    try {
      const a = await req(src, { text: 'The Smoke-P6-G3 Claim is here' }, null);
      const b = await req(src, { text: 'clean' }, 'refused: smoke-p6-g3-reason-form');
      await req(src, { text: 'clean too' }, null);
      await req(other, { text: 'The Smoke-P6-G3 Claim is here' }, null);
      const q = { sourceId: src, claimLower: 'smoke-p6-g3 claim', claimJson: 'smoke-p6-g3 \\"claim\\"', reason: 'smoke-p6-g3-reason-form', limit: 10 };
      const rows = await engine.listRequestsCarryingClaim(q);
      expect(rows).toEqual([{ id: a, principal_kind: 'oauth_client', principal_id: 'smoke-client' }, { id: b, principal_kind: 'oauth_client', principal_id: 'smoke-client' }]);
      expect((await engine.listRequestsCarryingClaim({ ...q, limit: 1 })).map((r) => r.id)).toEqual([a]);
      expect(await engine.listRequestsCarryingClaim({ ...q, claimLower: 'smoke-p6-g3 absent', reason: 'smoke-p6-g3-absent-reason' })).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_requests WHERE source_id IN ($1, $2)`, [src, other]);
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [src, other]);
    }
  },
// end smoke: listRequestsCarryingClaim


// smoke: listQuotedTakeRows
  listQuotedTakeRows: async () => {
    // Returns the page's stored takes at exactly the quoted row numbers with their claims; unknown rows, an empty list and another page's rows return nothing extra.
    const src = 'smoke-p6-g3-quoted-takes';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const page = await engine.putPage('smoke-p6-g3/quoted', { type: 'note', title: 'Smoke quoted', compiled_truth: 'q' }, { sourceId: src });
      const other = await engine.putPage('smoke-p6-g3/quoted-other', { type: 'note', title: 'Smoke quoted other', compiled_truth: 'q' }, { sourceId: src });
      await engine.executeRaw(
        `INSERT INTO takes(page_id, row_num, claim, kind, holder) VALUES ($1, 1, 'claim one', 'take', 'world'), ($1, 2, 'claim two', 'take', 'world'), ($1, 3, 'claim three', 'take', 'world'), ($2, 1, 'other page claim', 'take', 'world')`,
        [page.id, other.id]);
      const rows = await engine.listQuotedTakeRows(page.id, [3, 1, 9]);
      expect(rows.map((r) => [r.row_num, r.claim]).sort()).toEqual([[1, 'claim one'], [3, 'claim three']]);
      expect(await engine.listQuotedTakeRows(page.id, [])).toEqual([]);
      expect(await engine.listQuotedTakeRows(page.id, [9])).toEqual([]);
      expect(await engine.listQuotedTakeRows(other.id, [2])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listQuotedTakeRows

// smoke: listPageFenceFactCells
  listPageFenceFactCells: async () => {
    // Lists every positioned fact (row_num set) of the page, expired ones too, with row number, claim and visibility; unpositioned facts and other pages' facts are left out.
    const src = 'smoke-p6-g3-fence-cells';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const slug = 'smoke-p6-g3/cells';
      const mk = async (text: string) => (await engine.insertFact({ fact: text, source: 'smoke-p6-g3', entity_slug: 'smoke-p6-g3/e' }, { source_id: src })).id;
      const live = await mk('smoke-p6-g3 cell live');
      const expired = await mk('smoke-p6-g3 cell expired');
      const loose = await mk('smoke-p6-g3 cell unpositioned');
      const elsewhere = await mk('smoke-p6-g3 cell elsewhere');
      await engine.executeRaw(`UPDATE facts SET source_markdown_slug = $2, row_num = 1 WHERE id = $1`, [live, slug]);
      await engine.executeRaw(`UPDATE facts SET source_markdown_slug = $2, row_num = 2, expired_at = now() WHERE id = $1`, [expired, slug]);
      await engine.executeRaw(`UPDATE facts SET source_markdown_slug = $2 WHERE id = $1`, [loose, slug]);
      await engine.executeRaw(`UPDATE facts SET source_markdown_slug = 'smoke-p6-g3/cells-other', row_num = 1 WHERE id = $1`, [elsewhere]);
      const rows = (await engine.listPageFenceFactCells(src, slug)).sort((a, b) => a.row_num - b.row_num);
      expect(rows.map((r) => [r.row_num, r.fact])).toEqual([[1, 'smoke-p6-g3 cell live'], [2, 'smoke-p6-g3 cell expired']]);
      expect(rows.every((r) => r.visibility === 'private' || r.visibility === 'world')).toBe(true);
      expect(await engine.listPageFenceFactCells(src, 'smoke-p6-g3/cells-absent')).toEqual([]);
      expect(await engine.listPageFenceFactCells('smoke-p6-g3-fence-cells-no-such-source', slug)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listPageFenceFactCells

// smoke: hasPositionedPageFacts
  hasPositionedPageFacts: async () => {
    // True only when the page has a positioned fact that is not a conversation-extractor row; unpositioned facts, extractor rows and other pages do not count.
    const src = 'smoke-p6-g3-positioned';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const mk = async (text: string, source: string, slug: string, row: number | null) => {
        const f = await engine.insertFact({ fact: text, source, entity_slug: 'smoke-p6-g3/e' }, { source_id: src });
        await engine.executeRaw(`UPDATE facts SET source_markdown_slug = $2, row_num = $3 WHERE id = $1`, [f.id, slug, row]);
      };
      await mk('smoke-p6-g3 positioned', 'smoke-p6-g3', 'smoke-p6-g3/pos-yes', 1);
      await mk('smoke-p6-g3 extractor only', 'cli:extract-conversation-facts:smoke', 'smoke-p6-g3/pos-extractor', 1);
      await mk('smoke-p6-g3 unpositioned', 'smoke-p6-g3', 'smoke-p6-g3/pos-loose', null);
      expect(await engine.hasPositionedPageFacts(src, 'smoke-p6-g3/pos-yes')).toBe(true);
      expect(await engine.hasPositionedPageFacts(src, 'smoke-p6-g3/pos-extractor')).toBe(false);
      expect(await engine.hasPositionedPageFacts(src, 'smoke-p6-g3/pos-loose')).toBe(false);
      expect(await engine.hasPositionedPageFacts(src, 'smoke-p6-g3/pos-absent')).toBe(false);
      expect(await engine.hasPositionedPageFacts('smoke-p6-g3-positioned-no-such-source', 'smoke-p6-g3/pos-yes')).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: hasPositionedPageFacts

// smoke: hasFenceAbsentHold
  hasFenceAbsentHold: async () => {
    // True only for a derived generation of that source, kind and owner key that is held with reason fence_absent; a live generation, another reason or another key is false.
    const src = 'smoke-p6-g3-fence-hold';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const gen = (owner: string, state: string, reason: string | null) => engine.executeRaw(
        `INSERT INTO derived_generations(source_id, kind, owner_key, state, operation_id, item_set_hash, held_reason) VALUES ($1, 'facts', $2, $3, 'smoke-op', 'smoke-hash', $4)`,
        [src, owner, state, reason]);
      await gen('smoke-p6-g3/held-absent', 'held', 'fence_absent');
      await gen('smoke-p6-g3/held-shrunk', 'held', 'shrunk');
      await gen('smoke-p6-g3/live', 'live', null);
      expect(await engine.hasFenceAbsentHold(src, 'facts', 'smoke-p6-g3/held-absent')).toBe(true);
      expect(await engine.hasFenceAbsentHold(src, 'facts', 'smoke-p6-g3/held-shrunk')).toBe(false);
      expect(await engine.hasFenceAbsentHold(src, 'facts', 'smoke-p6-g3/live')).toBe(false);
      expect(await engine.hasFenceAbsentHold(src, 'takes', 'smoke-p6-g3/held-absent')).toBe(false);
      expect(await engine.hasFenceAbsentHold('smoke-p6-g3-fence-hold-no-such-source', 'facts', 'smoke-p6-g3/held-absent')).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: hasFenceAbsentHold

// smoke: listPageTakeRowNums
  listPageTakeRowNums: async () => {
    // Returns the row number of every take of the page as numbers, and an empty list for a page without takes.
    const src = 'smoke-p6-g3-take-rows';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const page = await engine.putPage('smoke-p6-g3/take-rows', { type: 'note', title: 'Smoke take rows', compiled_truth: 't' }, { sourceId: src });
      const bare = await engine.putPage('smoke-p6-g3/take-rows-bare', { type: 'note', title: 'Smoke take rows bare', compiled_truth: 't' }, { sourceId: src });
      await engine.executeRaw(
        `INSERT INTO takes(page_id, row_num, claim, kind, holder) VALUES ($1, 4, 'c4', 'take', 'world'), ($1, 2, 'c2', 'take', 'world'), ($1, 7, 'c7', 'take', 'world')`, [page.id]);
      expect((await engine.listPageTakeRowNums(page.id)).sort((a, b) => a - b)).toEqual([2, 4, 7]);
      expect(await engine.listPageTakeRowNums(bare.id)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listPageTakeRowNums

// smoke: expireFenceFacts
  expireFenceFacts: async () => {
    // Expires and detaches the listed positioned facts the incoming fence does not restate, keeping restated rows, unlisted rows and unclaimed conversation-extractor rows.
    const src = 'smoke-p6-g3-expire-fence';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const slug = 'smoke-p6-g3/expire-fence';
      const mk = async (text: string, row: number, source = 'smoke-p6-g3') => {
        const f = await engine.insertFact({ fact: text, source, entity_slug: 'smoke-p6-g3/e' }, { source_id: src });
        await engine.executeRaw(`UPDATE facts SET source_markdown_slug = $2, row_num = $3 WHERE id = $1`, [f.id, slug, row]);
        return f.id;
      };
      const vis = async (id: number) => (await engine.executeRaw<{ visibility: string }>(`SELECT visibility FROM facts WHERE id = $1`, [id]))[0]!.visibility;
      const kept = await mk('smoke-p6-g3 fence kept', 1);
      const edited = await mk('smoke-p6-g3 fence edited', 2);
      const dropped = await mk('smoke-p6-g3 fence dropped', 3);
      const unlisted = await mk('smoke-p6-g3 fence unlisted', 4);
      const extractor = await mk('smoke-p6-g3 fence extractor', 5, 'cli:extract-conversation-facts:smoke');
      const incoming = JSON.stringify([
        { row_num: 1, fact: 'smoke-p6-g3 fence kept', visibility: await vis(kept) },
        { row_num: 2, fact: 'smoke-p6-g3 fence edited NEW TEXT', visibility: await vis(edited) },
      ]);
      await engine.expireFenceFacts(src, slug, incoming, [kept, edited, dropped, extractor]);
      const state = async (id: number) => (await engine.executeRaw<{ expired: boolean; row_num: number | null }>(
        `SELECT expired_at IS NOT NULL AS expired, row_num FROM facts WHERE id = $1`, [id]))[0]!;
      expect(await state(kept)).toEqual({ expired: false, row_num: 1 });
      expect(await state(edited)).toEqual({ expired: true, row_num: null });
      expect(await state(dropped)).toEqual({ expired: true, row_num: null });
      expect(await state(unlisted)).toEqual({ expired: false, row_num: 4 });
      expect(await state(extractor)).toEqual({ expired: false, row_num: 5 });
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: expireFenceFacts

// smoke: refreshFenceFactFields
  refreshFenceFactFields: async () => {
    // Writes the fence row's cells onto the page's fact at that row number and leaves facts at other row numbers unchanged.
    const src = 'smoke-p6-g3-refresh-fence';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const slug = 'smoke-p6-g3/refresh-fence';
      const mk = async (text: string, row: number) => {
        const f = await engine.insertFact({ fact: text, source: 'smoke-p6-g3', entity_slug: 'smoke-p6-g3/e' }, { source_id: src });
        await engine.executeRaw(`UPDATE facts SET source_markdown_slug = $2, row_num = $3, kind = 'fact', notability = 'medium', context = 'old context' WHERE id = $1`, [f.id, slug, row]);
        return f.id;
      };
      const one = await mk('smoke-p6-g3 refresh one', 1);
      const two = await mk('smoke-p6-g3 refresh two', 2);
      const rows = JSON.stringify([{ row_num: 1, kind: 'event', notability: 'high', context: 'new context', valid_from: null, valid_until: null, until_cell: false,
        expired_at: null, source: 'smoke-p6-g3-new-source', confidence: 0.5, claim_metric: null, claim_value: null, claim_unit: null, claim_period: null, attributed_to: null }]);
      await engine.refreshFenceFactFields(src, slug, rows);
      const read = async (id: number) => (await engine.executeRaw<{ kind: string; notability: string; context: string; source: string; confidence: number | null }>(
        `SELECT kind, notability, context, source, confidence FROM facts WHERE id = $1`, [id]))[0]!;
      expect(await read(one)).toEqual({ kind: 'event', notability: 'high', context: 'new context', source: 'smoke-p6-g3-new-source', confidence: 0.5 });
      expect(await read(two)).toMatchObject({ kind: 'fact', notability: 'medium', context: 'old context', source: 'smoke-p6-g3' });
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: refreshFenceFactFields

// smoke: clearChangedTakeResolutions
  clearChangedTakeResolutions: async () => {
    // Clears the resolution of resolved takes whose claim differs from the claim given for their row number, and keeps resolutions whose claim is unchanged or unmentioned.
    const src = 'smoke-p6-g3-clear-resolutions';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const page = await engine.putPage('smoke-p6-g3/clear-res', { type: 'note', title: 'Smoke clear res', compiled_truth: 't' }, { sourceId: src });
      await engine.executeRaw(
        `INSERT INTO takes(page_id, row_num, claim, kind, holder, resolved_at, resolved_quality, resolved_outcome, resolved_source, resolved_by) VALUES
           ($1, 1, 'claim one', 'take', 'world', now(), 'correct', true, 'smoke', 'smoke-by'),
           ($1, 2, 'claim two', 'take', 'world', now(), 'correct', true, 'smoke', 'smoke-by'),
           ($1, 3, 'claim three', 'take', 'world', now(), 'correct', true, 'smoke', 'smoke-by')`, [page.id]);
      await engine.clearChangedTakeResolutions(page.id, JSON.stringify([{ row_num: 1, claim: 'claim one CHANGED' }, { row_num: 2, claim: 'claim two' }]));
      const rows = await engine.executeRaw<{ row_num: number; resolved: boolean; quality: string | null; by: string | null }>(
        `SELECT row_num, resolved_at IS NOT NULL AS resolved, resolved_quality AS quality, resolved_by AS by FROM takes WHERE page_id = $1 ORDER BY row_num`, [page.id]);
      expect(rows).toEqual([
        { row_num: 1, resolved: false, quality: null, by: null },
        { row_num: 2, resolved: true, quality: 'correct', by: 'smoke-by' },
        { row_num: 3, resolved: true, quality: 'correct', by: 'smoke-by' }]);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: clearChangedTakeResolutions

// smoke: writeFenceTakeResolutions
  writeFenceTakeResolutions: async () => {
    // Writes each fence row's resolution cells onto the page's take at that row number, leaving takes at other row numbers untouched.
    const src = 'smoke-p6-g3-write-resolutions';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const page = await engine.putPage('smoke-p6-g3/write-res', { type: 'note', title: 'Smoke write res', compiled_truth: 't' }, { sourceId: src });
      await engine.executeRaw(
        `INSERT INTO takes(page_id, row_num, claim, kind, holder) VALUES ($1, 1, 'claim one', 'take', 'world'), ($1, 2, 'claim two', 'take', 'world')`, [page.id]);
      await engine.writeFenceTakeResolutions(page.id, JSON.stringify([{ row_num: 1, resolved_at: '2026-01-02T03:04:05Z', resolved_quality: 'incorrect',
        resolved_outcome: false, resolved_source: 'smoke-source', resolved_value: null, resolved_unit: null, resolved_by: 'smoke-by' }]));
      const rows = await engine.executeRaw<{ row_num: number; at: string | null; quality: string | null; outcome: boolean | null; src: string | null; by: string | null }>(
        `SELECT row_num, to_char(resolved_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS at, resolved_quality AS quality, resolved_outcome AS outcome, resolved_source AS src, resolved_by AS by
           FROM takes WHERE page_id = $1 ORDER BY row_num`, [page.id]);
      expect(rows).toEqual([
        { row_num: 1, at: '2026-01-02T03:04:05Z', quality: 'incorrect', outcome: false, src: 'smoke-source', by: 'smoke-by' },
        { row_num: 2, at: null, quality: null, outcome: null, src: null, by: null }]);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: writeFenceTakeResolutions

// smoke: readPageInlineBody
  readPageInlineBody: async () => {
    // Returns the page's id, compiled truth, timeline and body_storage by id, null columns for a segmented body, and null when no page has the id.
    const slugs = ['smoke-p6-g3/inline-body', 'smoke-p6-g3/inline-body-seg'];
    try {
      const inline = await engine.putPage(slugs[0]!, { type: 'note', title: 'Smoke inline body', compiled_truth: 'inline truth text' });
      const seg = await engine.putPage(slugs[1]!, { type: 'note', title: 'Smoke segmented body', compiled_truth: 'to be segmented' });
      await engine.executeRaw(`UPDATE pages SET body_storage = 'segmented', compiled_truth = NULL, timeline = NULL, body_bytes = 15, body_generation = 1 WHERE id = $1`, [seg.id]);
      const got = await engine.readPageInlineBody(inline.id);
      expect(got).toMatchObject({ id: inline.id, compiled_truth: 'inline truth text', body_storage: 'inline' });
      expect(typeof got!.timeline).toBe('string');
      expect(await engine.readPageInlineBody(seg.id)).toEqual({ id: seg.id, compiled_truth: null, timeline: null, body_storage: 'segmented' });
      expect(await engine.readPageInlineBody(2147483000)).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE slug = ANY($1::text[])`, [slugs]);
    }
  },
// end smoke: readPageInlineBody


// smoke: deleteAccessGroup
  deleteAccessGroup: async () => {
    // Deletes the group and its memberships (cascade) but not the member rows; deleting an absent group changes nothing and does not throw.
    const group = 'smoke-p6-g3-grp-del';
    const keep = 'smoke-p6-g3-grp-keep';
    const [m1, m2] = ['smoke-p6-g3-del-m1', 'smoke-p6-g3-del-m2'];
    try {
      await engine.executeRaw(`INSERT INTO access_members(id, kind) VALUES ($1, 'person'), ($2, 'person')`, [m1, m2]);
      await engine.executeRaw(`INSERT INTO access_groups(id) VALUES ($1), ($2)`, [group, keep]);
      await engine.executeRaw(`INSERT INTO access_group_members(group_id, member_id) VALUES ($1, $3), ($1, $4), ($2, $3)`, [group, keep, m1, m2]);
      await engine.deleteAccessGroup(group);
      const groups = await engine.executeRaw<{ id: string }>(`SELECT id FROM access_groups WHERE id IN ($1, $2)`, [group, keep]);
      expect(groups.map((g) => g.id)).toEqual([keep]);
      const links = await engine.executeRaw<{ group_id: string; member_id: string }>(
        `SELECT group_id, member_id FROM access_group_members WHERE member_id IN ($1, $2) ORDER BY group_id, member_id`, [m1, m2]);
      expect(links).toEqual([{ group_id: keep, member_id: m1 }]);
      const members = await engine.executeRaw(`SELECT id FROM access_members WHERE id IN ($1, $2)`, [m1, m2]);
      expect(members).toHaveLength(2);
      await engine.deleteAccessGroup('smoke-p6-g3-grp-absent');
    } finally {
      await engine.executeRaw(`DELETE FROM access_groups WHERE id IN ($1, $2)`, [group, keep]);
      await engine.executeRaw(`DELETE FROM access_members WHERE id IN ($1, $2)`, [m1, m2]);
    }
  },
// end smoke: deleteAccessGroup

// smoke: removeAccessGroupMembers
  removeAccessGroupMembers: async () => {
    // Drops exactly the named members from the one group; an empty list, a non-member and other groups' memberships change nothing.
    const [g1, g2] = ['smoke-p6-g3-rm-g1', 'smoke-p6-g3-rm-g2'];
    const [a, b, c] = ['smoke-p6-g3-rm-a', 'smoke-p6-g3-rm-b', 'smoke-p6-g3-rm-c'];
    const left = async (group: string) => (await engine.executeRaw<{ member_id: string }>(
      `SELECT member_id FROM access_group_members WHERE group_id = $1 ORDER BY member_id`, [group])).map((r) => r.member_id);
    try {
      await engine.executeRaw(`INSERT INTO access_members(id, kind) VALUES ($1, 'person'), ($2, 'person'), ($3, 'person')`, [a, b, c]);
      await engine.executeRaw(`INSERT INTO access_groups(id) VALUES ($1), ($2)`, [g1, g2]);
      await engine.executeRaw(`INSERT INTO access_group_members(group_id, member_id) VALUES ($1, $3), ($1, $4), ($1, $5), ($2, $3)`, [g1, g2, a, b, c]);
      await engine.removeAccessGroupMembers(g1, []);
      expect(await left(g1)).toEqual([a, b, c]);
      await engine.removeAccessGroupMembers(g1, [a, c, 'smoke-p6-g3-rm-not-a-member']);
      expect(await left(g1)).toEqual([b]);
      expect(await left(g2)).toEqual([a]);
      expect((await engine.executeRaw(`SELECT id FROM access_members WHERE id IN ($1, $2, $3)`, [a, b, c]))).toHaveLength(3);
    } finally {
      await engine.executeRaw(`DELETE FROM access_groups WHERE id IN ($1, $2)`, [g1, g2]);
      await engine.executeRaw(`DELETE FROM access_members WHERE id IN ($1, $2, $3)`, [a, b, c]);
    }
  },
// end smoke: removeAccessGroupMembers

// smoke: setAccessMemberKind
  setAccessMemberKind: async () => {
    // Sets the kind of a live member and bumps updated_at; a removed (tombstoned) member and an absent id are left unchanged.
    const [live, gone] = ['smoke-p6-g3-kind-live', 'smoke-p6-g3-kind-gone'];
    const read = async (id: string) => (await engine.executeRaw<{ kind: string; bumped: boolean }>(
      `SELECT kind, updated_at > '2001-01-01' AS bumped FROM access_members WHERE id = $1`, [id]))[0]!;
    try {
      await engine.executeRaw(`INSERT INTO access_members(id, kind, tombstoned_at) VALUES ($1, 'person', NULL), ($2, 'person', now())`, [live, gone]);
      await engine.executeRaw(`UPDATE access_members SET updated_at = '2000-01-01' WHERE id IN ($1, $2)`, [live, gone]);
      await engine.setAccessMemberKind(live, 'audience');
      await engine.setAccessMemberKind(gone, 'audience');
      await engine.setAccessMemberKind('smoke-p6-g3-kind-absent', 'audience');
      expect(await read(live)).toEqual({ kind: 'audience', bumped: true });
      expect(await read(gone)).toEqual({ kind: 'person', bumped: false });
      await engine.setAccessMemberKind(live, 'person');
      expect((await read(live)).kind).toBe('person');
    } finally {
      await engine.executeRaw(`DELETE FROM access_members WHERE id IN ($1, $2)`, [live, gone]);
    }
  },
// end smoke: setAccessMemberKind

// smoke: setAccessMemberLabelledOnly
  setAccessMemberLabelledOnly: async () => {
    // Sets and clears the labelled-only grant of a live member and bumps updated_at; a removed (tombstoned) member and an absent id are left unchanged.
    const [live, gone] = ['smoke-p6-g3-labelled-live', 'smoke-p6-g3-labelled-gone'];
    const read = async (id: string) => (await engine.executeRaw<{ labelled_only: boolean; bumped: boolean }>(
      `SELECT labelled_only, updated_at > '2001-01-01' AS bumped FROM access_members WHERE id = $1`, [id]))[0]!;
    try {
      await engine.executeRaw(`INSERT INTO access_members(id, kind, tombstoned_at) VALUES ($1, 'person', NULL), ($2, 'person', now())`, [live, gone]);
      await engine.executeRaw(`UPDATE access_members SET updated_at = '2000-01-01' WHERE id IN ($1, $2)`, [live, gone]);
      expect((await read(live)).labelled_only).toBe(false);
      await engine.setAccessMemberLabelledOnly(live, true);
      await engine.setAccessMemberLabelledOnly(gone, true);
      await engine.setAccessMemberLabelledOnly('smoke-p6-g3-labelled-absent', true);
      expect(await read(live)).toEqual({ labelled_only: true, bumped: true });
      expect(await read(gone)).toEqual({ labelled_only: false, bumped: false });
      await engine.setAccessMemberLabelledOnly(live, false);
      expect((await read(live)).labelled_only).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM access_members WHERE id IN ($1, $2)`, [live, gone]);
    }
  },
// end smoke: setAccessMemberLabelledOnly

// smoke: writeCredentialReadsUnscoped
  writeCredentialReadsUnscoped: async () => {
    // Sets reads_unscoped to now for true and clears it for false, on a token (by id text) or an OAuth client (by client_id), touching no other credential.
    const clientId = 'smoke-p6-g3-reads-client';
    try {
      const tokens = await engine.executeRaw<{ id: string }>(
        `INSERT INTO access_tokens(name, token_hash) VALUES ('smoke-p6-g3-reads-token-a', 'smoke-p6-g3-hash-a'), ('smoke-p6-g3-reads-token-b', 'smoke-p6-g3-hash-b') RETURNING id::text AS id`);
      await engine.executeRaw(`INSERT INTO oauth_clients(client_id, client_name) VALUES ($1, 'Smoke reads client'), ('smoke-p6-g3-reads-client-b', 'Smoke reads client b')`, [clientId]);
      const [a, b] = [tokens[0]!.id, tokens[1]!.id];
      const set = async (table: 'access_tokens' | 'oauth_clients', key: string) => (await engine.executeRaw<{ flag: boolean }>(
        table === 'access_tokens' ? `SELECT reads_unscoped IS NOT NULL AS flag FROM access_tokens WHERE id::text = $1` : `SELECT reads_unscoped IS NOT NULL AS flag FROM oauth_clients WHERE client_id = $1`, [key]))[0]!.flag;
      await engine.writeCredentialReadsUnscoped({ kind: 'token', id: a }, true);
      expect([await set('access_tokens', a), await set('access_tokens', b)]).toEqual([true, false]);
      await engine.writeCredentialReadsUnscoped({ kind: 'token', id: a }, false);
      expect(await set('access_tokens', a)).toBe(false);
      await engine.writeCredentialReadsUnscoped({ kind: 'client', id: clientId }, true);
      expect([await set('oauth_clients', clientId), await set('oauth_clients', 'smoke-p6-g3-reads-client-b')]).toEqual([true, false]);
      await engine.writeCredentialReadsUnscoped({ kind: 'client', id: clientId }, false);
      expect(await set('oauth_clients', clientId)).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM access_tokens WHERE name LIKE 'smoke-p6-g3-reads-token-%'`);
      await engine.executeRaw(`DELETE FROM oauth_clients WHERE client_id LIKE 'smoke-p6-g3-reads-client%'`);
    }
  },
// end smoke: writeCredentialReadsUnscoped


// smoke: countLivePagesAtPathPrefix
  countLivePagesAtPathPrefix: async () => {
    // Counts the live pages whose source_path starts with the prefix, in any source, and skips soft-deleted ones; an unmatched prefix gives 0.
    const [srcA, srcB] = ['smoke-p6-g3-pfx-a', 'smoke-p6-g3-pfx-b'];
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [srcA, srcB]);
    try {
      await engine.putPage('smoke-p6-g3/pfx-one', { type: 'note', title: 'Smoke pfx one', compiled_truth: 'p', source_path: 'smoke-p6-g3-pfx/in/one.md' }, { sourceId: srcA });
      await engine.putPage('smoke-p6-g3/pfx-two', { type: 'note', title: 'Smoke pfx two', compiled_truth: 'p', source_path: 'smoke-p6-g3-pfx/in/two.md' }, { sourceId: srcB });
      await engine.putPage('smoke-p6-g3/pfx-out', { type: 'note', title: 'Smoke pfx out', compiled_truth: 'p', source_path: 'smoke-p6-g3-pfx/out/three.md' }, { sourceId: srcA });
      await engine.putPage('smoke-p6-g3/pfx-gone', { type: 'note', title: 'Smoke pfx gone', compiled_truth: 'p', source_path: 'smoke-p6-g3-pfx/in/gone.md' }, { sourceId: srcA });
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE source_id = $1 AND slug = 'smoke-p6-g3/pfx-gone'`, [srcA]);
      expect(await engine.countLivePagesAtPathPrefix('smoke-p6-g3-pfx/in/')).toBe(2);
      expect(await engine.countLivePagesAtPathPrefix('smoke-p6-g3-pfx/')).toBe(3);
      expect(await engine.countLivePagesAtPathPrefix('smoke-p6-g3-pfx/in/one')).toBe(1);
      expect(await engine.countLivePagesAtPathPrefix('smoke-p6-g3-pfx-nothing/')).toBe(0);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [srcA, srcB]);
    }
  },
// end smoke: countLivePagesAtPathPrefix

// smoke: probeUntypedPathPrefix
  probeUntypedPathPrefix: async () => {
    // Counts the live untyped pages under a path prefix and samples their slugs in byte order, narrowed to one source when given; no match gives { count: 0, sample: [] }.
    const [srcA, srcB] = ['smoke-p6-g3-untyped-a', 'smoke-p6-g3-untyped-b'];
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [srcA, srcB]);
    try {
      const mk = (slug: string, src: string, type: string, path: string) =>
        engine.putPage(slug, { type, title: slug, compiled_truth: 'u', source_path: path }, { sourceId: src });
      await mk('smoke-p6-g3/untyped-b', srcA, 'note', 'smoke-p6-g3-untyped/b.md');
      await mk('smoke-p6-g3/untyped-a', srcA, 'note', 'smoke-p6-g3-untyped/a.md');
      await mk('smoke-p6-g3/untyped-typed', srcA, 'note', 'smoke-p6-g3-untyped/typed.md');
      await mk('smoke-p6-g3/untyped-other-source', srcB, 'note', 'smoke-p6-g3-untyped/c.md');
      await mk('smoke-p6-g3/untyped-gone', srcA, 'note', 'smoke-p6-g3-untyped/gone.md');
      await engine.executeRaw(
        `UPDATE pages SET type = '' WHERE slug IN ('smoke-p6-g3/untyped-a', 'smoke-p6-g3/untyped-b', 'smoke-p6-g3/untyped-other-source', 'smoke-p6-g3/untyped-gone') AND source_id IN ($1, $2)`, [srcA, srcB]);
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE source_id = $1 AND slug = 'smoke-p6-g3/untyped-gone'`, [srcA]);
      expect(await engine.probeUntypedPathPrefix('smoke-p6-g3-untyped/')).toEqual({
        count: 3, sample: ['smoke-p6-g3/untyped-a', 'smoke-p6-g3/untyped-b', 'smoke-p6-g3/untyped-other-source'] });
      expect(await engine.probeUntypedPathPrefix('smoke-p6-g3-untyped/', srcA)).toEqual({
        count: 2, sample: ['smoke-p6-g3/untyped-a', 'smoke-p6-g3/untyped-b'] });
      expect(await engine.probeUntypedPathPrefix('smoke-p6-g3-untyped/typed')).toEqual({ count: 0, sample: [] });
      expect(await engine.probeUntypedPathPrefix('smoke-p6-g3-untyped-nothing/')).toEqual({ count: 0, sample: [] });
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [srcA, srcB]);
    }
  },
// end smoke: probeUntypedPathPrefix

// smoke: listAliasOnlyPrivatePages
  listAliasOnlyPrivatePages: async () => {
    // Lists live pages that only a privacy alias (access or confidentiality, trimmed and case-folded) makes private, by id; explicit visibility, atoms, deleted pages and other sources stay out, and ids narrow the scan.
    const src = 'smoke-p6-g3-alias';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const mk = (slug: string, type: string, frontmatter: Record<string, unknown>) =>
        engine.putPage(`smoke-p6-g3/${slug}`, { type, title: slug, compiled_truth: 'alias body', frontmatter }, { sourceId: src });
      const access = await mk('alias-access', 'note', { access: ' Restricted ' });
      const conf = await mk('alias-conf', 'note', { confidentiality: 'SECRET' });
      await mk('alias-public', 'note', { access: 'public' });
      await mk('alias-visible', 'note', { access: 'private', visibility: 'world' });
      await mk('alias-atom', 'atom', { access: 'private' });
      const gone = await mk('alias-gone', 'note', { access: 'private' });
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE id = $1`, [gone.id]);
      const rows = await engine.listAliasOnlyPrivatePages([src], null, 5000);
      expect(rows.map((r) => r.id)).toEqual([access.id, conf.id].sort((a, b) => a - b));
      const byId = new Map(rows.map((r) => [r.id, r]));
      expect(byId.get(access.id)).toMatchObject({ source_id: src, slug: 'smoke-p6-g3/alias-access', type: 'note', visibility: null, chars: 'alias body'.length });
      expect((await engine.listAliasOnlyPrivatePages([src], [conf.id], 5000)).map((r) => r.id)).toEqual([conf.id]);
      expect(await engine.listAliasOnlyPrivatePages([src], [], 5000)).toEqual([]);
      expect(await engine.listAliasOnlyPrivatePages([], null, 5000)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listAliasOnlyPrivatePages

// smoke: listAtomLineageRows
  listAtomLineageRows: async () => {
    // Lists the live atoms of the given sources by id with their origin page found by source_slug (null origin when none) and the private-origin flags; ids narrow the scan and a non-atom page is never listed.
    const src = 'smoke-p6-g3-lineage';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const origin = await engine.putPage('smoke-p6-g3/lineage-origin', { type: 'note', title: 'Origin', compiled_truth: 'origin', frontmatter: { visibility: 'private' } }, { sourceId: src });
      const withOrigin = await engine.putPage('smoke-p6-g3/lineage-atom', { type: 'atom', title: 'Atom', compiled_truth: 'atom text', frontmatter: { source_slug: 'smoke-p6-g3/lineage-origin' } }, { sourceId: src });
      const orphan = await engine.putPage('smoke-p6-g3/lineage-orphan-atom', { type: 'atom', title: 'Orphan atom', compiled_truth: 'x' }, { sourceId: src });
      await engine.putPage('smoke-p6-g3/lineage-plain', { type: 'note', title: 'Plain', compiled_truth: 'plain' }, { sourceId: src });
      const rows = await engine.listAtomLineageRows([src], null, 5000);
      expect(rows.map((r) => r.id)).toEqual([withOrigin.id, orphan.id].sort((a, b) => a - b));
      const linked = rows.find((r) => r.id === withOrigin.id)!;
      expect(linked).toMatchObject({
        source_id: src, slug: 'smoke-p6-g3/lineage-atom', type: 'atom', visibility: null, chars: 'atom text'.length,
        source_slug: 'smoke-p6-g3/lineage-origin', origin_id: origin.id, origin_type: 'note', origin_moved_private: false });
      expect(linked.origin_frontmatter).toMatchObject({ visibility: 'private' });
      expect(rows.find((r) => r.id === orphan.id)).toMatchObject({ source_slug: null, origin_id: null, origin_type: null, origin_frontmatter: null });
      expect((await engine.listAtomLineageRows([src], [orphan.id], 5000)).map((r) => r.id)).toEqual([orphan.id]);
      expect(await engine.listAtomLineageRows([src], [], 5000)).toEqual([]);
      expect(await engine.listAtomLineageRows([], null, 5000)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listAtomLineageRows

// smoke: listChronicleEventVisibilityRows
  listChronicleEventVisibilityRows: async () => {
    // Lists the live Life Chronicle events of the given sources that are not already private, by id, each with the page its event.depth names (null origin when none); other events and private ones stay out and ids narrow the scan.
    const src = 'smoke-p6-g3-chronicle';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const origin = await engine.putPage('smoke-p6-g3/chron-origin', { type: 'note', title: 'Origin', compiled_truth: 'o' }, { sourceId: src });
      const mk = (slug: string, frontmatter: Record<string, unknown>, type = 'event') =>
        engine.putPage(`smoke-p6-g3/${slug}`, { type, title: slug, compiled_truth: 'event text', frontmatter }, { sourceId: src });
      const linked = await mk('chron-linked', { captured_via: 'life-chronicle:test', event: { depth: 'smoke-p6-g3/chron-origin' } });
      const lone = await mk('chron-lone', { captured_via: 'life-chronicle:test' });
      await mk('chron-private', { captured_via: 'life-chronicle:test', visibility: 'private' });
      await mk('chron-other-capture', { captured_via: 'manual' });
      await mk('chron-not-event', { captured_via: 'life-chronicle:test' }, 'note');
      const rows = await engine.listChronicleEventVisibilityRows([src], null, 5000);
      expect(rows.map((r) => r.id)).toEqual([linked.id, lone.id].sort((a, b) => a - b));
      expect(rows.find((r) => r.id === linked.id)).toMatchObject({ source_id: src, type: 'event', chars: 'event text'.length, origin_id: origin.id, origin_type: 'note' });
      expect(rows.find((r) => r.id === lone.id)).toMatchObject({ origin_id: null, origin_type: null, origin_frontmatter: null });
      expect((await engine.listChronicleEventVisibilityRows([src], [lone.id], 5000)).map((r) => r.id)).toEqual([lone.id]);
      expect(await engine.listChronicleEventVisibilityRows([src], [], 5000)).toEqual([]);
      expect(await engine.listChronicleEventVisibilityRows([], null, 5000)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listChronicleEventVisibilityRows

// smoke: readRetrievalEvent
  readRetrievalEvent: async () => {
    // Reads one retrieval event with its pages in rank order and its links in byte order, or null for an unknown id.
    const src = 'smoke-p6-g3-revt';
    const eventId = 'smoke-p6-g3-revt-event';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      await engine.putPage('smoke-p6-g3/revt-a', { type: 'note', title: 'A', compiled_truth: 'a' }, { sourceId: src });
      await engine.putPage('smoke-p6-g3/revt-b', { type: 'note', title: 'B', compiled_truth: 'b' }, { sourceId: src });
      await engine.executeRaw(`INSERT INTO retrieval_events(id, client_id, op) VALUES ($1, 'smoke-client', 'search')`, [eventId]);
      await engine.executeRaw(
        `INSERT INTO retrieval_event_pages(event_id, source_id, slug, content_hash, rank, cited) VALUES
           ($1, $2, 'smoke-p6-g3/revt-b', NULL, 2, false), ($1, $2, 'smoke-p6-g3/revt-a', 'hash-a', 1, true)`, [eventId, src]);
      await engine.executeRaw(
        `INSERT INTO retrieval_event_links(event_id, source_id, edge_key, to_slug) VALUES
           ($1, $2, 'smoke-p6-g3/revt-b|x', 'smoke-p6-g3/revt-a'), ($1, $2, 'smoke-p6-g3/revt-a|x', 'smoke-p6-g3/revt-b')`, [eventId, src]);
      const event = await engine.readRetrievalEvent(eventId);
      expect(event).toMatchObject({ id: eventId, client_id: 'smoke-client', op: 'search' });
      expect(event!.pages).toEqual([
        { source_id: src, slug: 'smoke-p6-g3/revt-a', content_hash: 'hash-a', rank: 1, cited: true },
        { source_id: src, slug: 'smoke-p6-g3/revt-b', content_hash: null, rank: 2, cited: false }]);
      expect(event!.links.map((l) => l.edge_key)).toEqual(['smoke-p6-g3/revt-a|x', 'smoke-p6-g3/revt-b|x']);
      expect(await engine.readRetrievalEvent('smoke-p6-g3-revt-no-such-event')).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM retrieval_events WHERE id = $1`, [eventId]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: readRetrievalEvent

// smoke: applyRetrievalRatings
  applyRetrievalRatings: async () => {
    // A rating on an existing page moves its weight toward the rating (neutral 0.5, alpha 0.5, rating 5 gives 0.75) and reports newly_applied; repeating the batch reads back the same weight as not newly applied; an empty batch and a missing page give no rows.
    const src = 'smoke-p6-g3-rate';
    const eventId = 'smoke-p6-g3-rate-event';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      await engine.putPage('smoke-p6-g3/rate-page', { type: 'note', title: 'Rated', compiled_truth: 'r' }, { sourceId: src });
      await engine.executeRaw(`INSERT INTO retrieval_events(id, client_id, op) VALUES ($1, 'smoke-client', 'search')`, [eventId]);
      const batch = (targets: Array<{ kind: string; source_id: string; key: string; rating: number; content_hash: string | null }>) =>
        ({ eventId, clientId: 'smoke-client', signal: 'explicit', alpha: 0.5, targets });
      expect(await engine.applyRetrievalRatings(batch([]))).toEqual([]);
      const target = { kind: 'page', source_id: src, key: 'smoke-p6-g3/rate-page', rating: 5, content_hash: 'h1' };
      const first = await engine.applyRetrievalRatings(batch([target]));
      expect(first).toHaveLength(1);
      expect(first[0]).toMatchObject({ kind: 'page', source_id: src, key: 'smoke-p6-g3/rate-page', rating: 5, newly_applied: true });
      expect(first[0]!.weight_before).toBeCloseTo(0.5, 5);
      expect(first[0]!.weight_after).toBeCloseTo(0.75, 5);
      const again = await engine.applyRetrievalRatings(batch([target]));
      expect(again).toHaveLength(1);
      expect(again[0]!.newly_applied).toBe(false);
      expect(again[0]!.weight_after).toBeCloseTo(0.75, 5);
      const stored = await engine.executeRaw<{ weight: number; updates: number }>(
        `SELECT weight, updates FROM retrieval_weights WHERE source_id = $1 AND element_key = 'smoke-p6-g3/rate-page'`, [src]);
      expect(stored).toHaveLength(1);
      expect(Number(stored[0]!.weight)).toBeCloseTo(0.75, 5);
      expect(Number(stored[0]!.updates)).toBe(1);
      const missing = await engine.applyRetrievalRatings(batch([{ ...target, key: 'smoke-p6-g3/rate-no-such-page' }]));
      expect(missing).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM retrieval_events WHERE id = $1`, [eventId]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: applyRetrievalRatings

// smoke: deleteStalePageWriteGateReceipts
  deleteStalePageWriteGateReceipts: async () => {
    // Deletes the write-gate receipts of one page whose content hash differs from the given one (all of them when the hash is null) and leaves the matching hash and other pages' receipts alone.
    const src = 'smoke-p6-g3-stale';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    let ids: string[] = [];
    try {
      const page = await engine.putPage('smoke-p6-g3/stale-page', { type: 'note', title: 'Stale', compiled_truth: 's' }, { sourceId: src });
      const other = await engine.putPage('smoke-p6-g3/stale-other', { type: 'note', title: 'Other', compiled_truth: 'o' }, { sourceId: src });
      ids = [String(page.id), String(other.id)];
      const seed = async () => {
        await engine.executeRaw(`DELETE FROM write_gate_receipts WHERE target_table = 'pages' AND target_id = ANY($1::text[])`, [ids]);
        await engine.executeRaw(
          `INSERT INTO write_gate_receipts(target_table, target_id, content_hash, tier, detector_version, verdict) VALUES
             ('pages', $1, 'hash-old', 'unknown', 1, 'flag'), ('pages', $1, 'hash-new', 'unknown', 1, 'flag'), ('pages', $2, 'hash-old', 'unknown', 1, 'flag')`, ids);
      };
      const left = async () => (await engine.executeRaw<{ target_id: string; content_hash: string }>(
        `SELECT target_id, content_hash FROM write_gate_receipts WHERE target_table = 'pages' AND target_id = ANY($1::text[]) ORDER BY target_id, content_hash`, [ids])).map((r) => [r.target_id, r.content_hash]);
      await seed();
      await engine.deleteStalePageWriteGateReceipts(src, 'smoke-p6-g3/stale-page', 'hash-new');
      expect(await left()).toEqual([[ids[0], 'hash-new'], [ids[1], 'hash-old']].sort((a, b) => (a[0]! < b[0]! ? -1 : 1)));
      await seed();
      await engine.deleteStalePageWriteGateReceipts(src, 'smoke-p6-g3/stale-page', null);
      expect(await left()).toEqual([[ids[1], 'hash-old']]);
      await engine.deleteStalePageWriteGateReceipts(src, 'smoke-p6-g3/stale-no-such-page', null);
      expect(await left()).toEqual([[ids[1], 'hash-old']]);
    } finally {
      await engine.executeRaw(`DELETE FROM write_gate_receipts WHERE target_table = 'pages' AND target_id = ANY($1::text[])`, [ids]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: deleteStalePageWriteGateReceipts

// smoke: readTrustAllowRule
  readTrustAllowRule: async () => {
    // Reads one allow rule by id as stored, whether active or removed, and returns null for an unknown id.
    const src = 'smoke-p6-g3-allow';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const [inserted] = await engine.executeRaw<{ id: string | number }>(
        `INSERT INTO trust_allow_rules(source_id, uri_prefix, reason_family, created_by, reason) VALUES ($1, 'https://smoke.example/', 'override', 'smoke-owner', 'smoke reason') RETURNING id`, [src]);
      const id = Number(inserted!.id);
      const active = await engine.readTrustAllowRule(id);
      expect(active).toMatchObject({ source_id: src, uri_prefix: 'https://smoke.example/', reason_family: 'override', created_by: 'smoke-owner', reason: 'smoke reason', removed_at: null, removed_by: null });
      expect(Number(active!.id)).toBe(id);
      await engine.executeRaw(`UPDATE trust_allow_rules SET removed_at = now(), removed_by = 'smoke-remover' WHERE id = $1`, [id]);
      const removed = await engine.readTrustAllowRule(id);
      expect(removed).toMatchObject({ source_id: src, removed_by: 'smoke-remover' });
      expect(removed!.removed_at).not.toBeNull();
      expect(await engine.readTrustAllowRule(-1)).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM trust_allow_rules WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: readTrustAllowRule

// smoke: listArchivedSourceRows
  listArchivedSourceRows: async () => {
    // Lists only archived sources with their page count (soft-deleted pages included), newest archive first; an active source is not listed.
    const [older, newer, active] = ['smoke-p6-g3-arch-older', 'smoke-p6-g3-arch-newer', 'smoke-p6-g3-arch-active'];
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2), ($3, $3)`, [older, newer, active]);
    try {
      await engine.putPage('smoke-p6-g3/arch-live', { type: 'note', title: 'Live', compiled_truth: 'l' }, { sourceId: older });
      const gone = await engine.putPage('smoke-p6-g3/arch-gone', { type: 'note', title: 'Gone', compiled_truth: 'g' }, { sourceId: older });
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE id = $1`, [gone.id]);
      await engine.putPage('smoke-p6-g3/arch-active-page', { type: 'note', title: 'Active', compiled_truth: 'a' }, { sourceId: active });
      await engine.executeRaw(`UPDATE sources SET archived = true, archived_at = now() - interval '2 days', archive_expires_at = now() + interval '5 days' WHERE id = $1`, [older]);
      await engine.executeRaw(`UPDATE sources SET archived = true, archived_at = now() - interval '1 day', archive_expires_at = now() + interval '6 days' WHERE id = $1`, [newer]);
      const rows = await engine.listArchivedSourceRows();
      const mine = rows.filter((r) => r.id.startsWith('smoke-p6-g3-arch-'));
      expect(mine.map((r) => [r.id, r.name, r.page_count])).toEqual([[newer, newer, 0], [older, older, 2]]);
      expect(mine[0]!.archived_at).toBeTruthy();
      expect(mine[0]!.archive_expires_at).toBeTruthy();
      expect(rows.every((r) => r.id !== active)).toBe(true);
      expect(rows.map((r) => r.id).indexOf(newer)).toBeLessThan(rows.map((r) => r.id).indexOf(older));
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2, $3)`, [older, newer, active]);
    }
  },
// end smoke: listArchivedSourceRows

// smoke: readPageViewDigest
  readPageViewDigest: async () => {
    // Reads the cached digest of one (page, revision, view, audience) as numbers with its sha256, or null on any key miss.
    const src = 'smoke-p6-g3-digest-read';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const page = await engine.putPage('smoke-p6-g3/digest-read', { type: 'note', title: 'Digest', compiled_truth: 'd' }, { sourceId: src });
      const key = { pageId: page.id, revision: 'rev-1', view: 'markdown' as const, audience: 'trusted' };
      expect(await engine.readPageViewDigest(key)).toBeNull();
      await engine.executeRaw(
        `INSERT INTO page_view_digests(page_id, revision, view, audience, total_bytes, total_lines, sha256) VALUES ($1, 'rev-1', 'markdown', 'trusted', 1234, 56, 'abc123'), ($1, 'rev-1', 'read', 'trusted', 7, 3, NULL)`, [page.id]);
      expect(await engine.readPageViewDigest(key)).toEqual({ total_bytes: 1234, total_lines: 56, sha256: 'abc123' });
      expect(await engine.readPageViewDigest({ ...key, view: 'read' })).toEqual({ total_bytes: 7, total_lines: 3, sha256: null });
      expect(await engine.readPageViewDigest({ ...key, revision: 'rev-2' })).toBeNull();
      expect(await engine.readPageViewDigest({ ...key, audience: 'remote' })).toBeNull();
      expect(await engine.readPageViewDigest({ ...key, pageId: page.id + 100000 })).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: readPageViewDigest

// smoke: writePageViewDigest
  writePageViewDigest: async () => {
    // Stores one view digest that a read sees, overwrites the same key in place, and drops the page's rows of every other revision while leaving other pages' rows alone.
    const src = 'smoke-p6-g3-digest-write';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const page = await engine.putPage('smoke-p6-g3/digest-write', { type: 'note', title: 'Digest', compiled_truth: 'd' }, { sourceId: src });
      const other = await engine.putPage('smoke-p6-g3/digest-write-other', { type: 'note', title: 'Digest other', compiled_truth: 'd' }, { sourceId: src });
      const key = { pageId: page.id, revision: 'rev-1', view: 'markdown' as const, audience: 'remote' };
      await engine.writePageViewDigest({ ...key, pageId: other.id, revision: 'rev-old' }, { total_bytes: 1, total_lines: 1, sha256: null });
      await engine.writePageViewDigest(key, { total_bytes: 100, total_lines: 10, sha256: 'sha-one' });
      expect(await engine.readPageViewDigest(key)).toEqual({ total_bytes: 100, total_lines: 10, sha256: 'sha-one' });
      await engine.writePageViewDigest(key, { total_bytes: 200, total_lines: 20, sha256: 'sha-two' });
      expect(await engine.readPageViewDigest(key)).toEqual({ total_bytes: 200, total_lines: 20, sha256: 'sha-two' });
      await engine.writePageViewDigest({ ...key, view: 'read', audience: 'trusted' }, { total_bytes: 5, total_lines: 2, sha256: null });
      const count = async (id: number) => Number((await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM page_view_digests WHERE page_id = $1`, [id]))[0]!.n);
      expect(await count(page.id)).toBe(2);
      await engine.writePageViewDigest({ ...key, revision: 'rev-2' }, { total_bytes: 300, total_lines: 30, sha256: 'sha-three' });
      expect(await engine.readPageViewDigest(key)).toBeNull();
      expect(await engine.readPageViewDigest({ ...key, revision: 'rev-2' })).toEqual({ total_bytes: 300, total_lines: 30, sha256: 'sha-three' });
      expect(await count(page.id)).toBe(1);
      expect(await count(other.id)).toBe(1);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: writePageViewDigest

// smoke: patchOauthClient
  patchOauthClient: async () => {
    // Patches only the named columns and returns the row after with the five patchable columns before (null clears, an omitted key is untouched); the guards (live, unless_surface_set_by, client_secret_hash_is) and an unknown client give null without writing, and a CHECK-refused value throws.
    const id = 'smoke-p6-g3-oauth-patch';
    const gone = 'smoke-p6-g3-oauth-patch-gone';
    await engine.executeRaw(`INSERT INTO oauth_clients(client_id, client_name, client_secret_hash, token_ttl, surface, surface_set_by) VALUES ($1, $1, 'hash-1', 300, 'cli', 'smoke-setter')`, [id]);
    await engine.executeRaw(`INSERT INTO oauth_clients(client_id, client_name, client_secret_hash, deleted_at) VALUES ($1, $1, 'hash-gone', now())`, [gone]);
    const read = async (clientId: string) => (await engine.executeRaw<Record<string, unknown>>(`SELECT client_secret_hash, token_ttl, min_trust, surface, surface_set_by FROM oauth_clients WHERE client_id = $1`, [clientId]))[0]!;
    try {
      const first = await engine.patchOauthClient(id, { token_ttl: 600, min_trust: 'agent_written' });
      expect(first!.before).toEqual({ client_secret_hash: 'hash-1', token_ttl: 300, min_trust: null, surface: 'cli', surface_set_by: 'smoke-setter' });
      expect(first!.row).toMatchObject({ client_id: id, token_ttl: 600, min_trust: 'agent_written', client_secret_hash: 'hash-1', surface: 'cli' });
      expect(await read(id)).toEqual({ client_secret_hash: 'hash-1', token_ttl: 600, min_trust: 'agent_written', surface: 'cli', surface_set_by: 'smoke-setter' });
      const cleared = await engine.patchOauthClient(id, { surface: null, token_ttl: undefined });
      expect(cleared!.before.surface).toBe('cli');
      expect((await read(id)).surface).toBeNull();
      expect((await read(id)).token_ttl).toBe(600);
      expect(await engine.patchOauthClient(id, { surface: 'web' }, { unless_surface_set_by: 'smoke-setter' })).toBeNull();
      expect((await read(id)).surface).toBeNull();
      expect(await engine.patchOauthClient(id, { client_secret_hash: 'hash-2' }, { client_secret_hash_is: 'stale-hash' })).toBeNull();
      expect((await read(id)).client_secret_hash).toBe('hash-1');
      const swapped = await engine.patchOauthClient(id, { client_secret_hash: 'hash-2' }, { client_secret_hash_is: 'hash-1', live: true });
      expect(swapped!.row.client_secret_hash).toBe('hash-2');
      expect(await engine.patchOauthClient(gone, { token_ttl: 1 }, { live: true })).toBeNull();
      expect((await engine.patchOauthClient(gone, { token_ttl: 1 }))!.row.token_ttl).toBe(1);
      expect(await engine.patchOauthClient('smoke-p6-g3-oauth-patch-missing', { token_ttl: 1 })).toBeNull();
      await expect(engine.patchOauthClient(id, { min_trust: 'smoke-not-a-tier' })).rejects.toThrow();
      expect((await read(id)).min_trust).toBe('agent_written');
    } finally {
      await engine.executeRaw(`DELETE FROM oauth_clients WHERE client_id IN ($1, $2)`, [id, gone]);
    }
  },
// end smoke: patchOauthClient

// smoke: replaceSearchVectorTriggerFunction
  replaceSearchVectorTriggerFunction: async () => {
    // Recreates the pages or chunks keyword trigger function under the given language and nothing else: the definition carries the new language and the hardened search_path, and rebuilding it under the original language restores the original definition exactly.
    const defOf = async (fn: string) => (await engine.executeRaw<{ d: string }>(`SELECT pg_get_functiondef(p.oid) AS d FROM pg_proc p WHERE p.proname = $1`, [fn])).map((r) => r.d);
    const targets = [['pages', 'update_page_search_vector'], ['chunks', 'update_chunk_search_vector']] as const;
    const before = new Map<string, string[]>();
    for (const [, fn] of targets) before.set(fn, await defOf(fn));
    const lang = (fn: string) => /to_tsvector\('([a-z_]+)'/.exec(before.get(fn)![0]!)?.[1];
    try {
      for (const [target, fn] of targets) {
        expect(before.get(fn)).toHaveLength(1);
        expect(lang(fn)).toBeTruthy();
        const other = lang(fn) === 'simple' ? 'english' : 'simple';
        await engine.replaceSearchVectorTriggerFunction(target, other);
        const swapped = await defOf(fn);
        expect(swapped).toHaveLength(1);
        expect(swapped[0]).toContain(`to_tsvector('${other}'`);
        expect(swapped[0]).not.toContain(`to_tsvector('${lang(fn)}'`);
        expect(swapped[0]).toMatch(/SET search_path TO 'pg_catalog', 'public', 'pg_temp'/);
        await engine.replaceSearchVectorTriggerFunction(target, lang(fn)!);
        expect(await defOf(fn)).toEqual(before.get(fn)!);
      }
    } finally {
      for (const [target, fn] of targets) {
        if ((await defOf(fn))[0] !== before.get(fn)![0]) await engine.replaceSearchVectorTriggerFunction(target, lang(fn)!);
      }
    }
  },
// end smoke: replaceSearchVectorTriggerFunction

// smoke: readSourceRequestById
  readSourceRequestById: async () => {
    // Reads one journal request row by source and journal id (SELECT *), and gives null for another source's id or an unknown id; an id that is not a uuid refuses.
    const [src, other] = ['smoke-p6-g3-reqid', 'smoke-p6-g3-reqid-other'];
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
    try {
      const [row] = await engine.executeRaw<{ id: string; request_id: string }>(
        `INSERT INTO persistence_requests(principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation)
           SELECT 'local_cli', 'smoke', gen_random_uuid(), 'put_page', id, incarnation, 'smoke-p6-g3/reqid', 'digest-1', '{}'::jsonb, 0, 0 FROM sources WHERE id = $1
           RETURNING id::text AS id, request_id::text AS request_id`, [src]);
      const found = await engine.readSourceRequestById<{ id: string; request_id: string; source_id: string; slug: string; operation: string; digest: string }>(src, row!.id);
      expect(found).toMatchObject({ id: row!.id, request_id: row!.request_id, source_id: src, slug: 'smoke-p6-g3/reqid', operation: 'put_page', digest: 'digest-1' });
      expect(await engine.readSourceRequestById(other, row!.id)).toBeNull();
      expect(await engine.readSourceRequestById(src, '00000000-0000-4000-8000-000000000000')).toBeNull();
      await expect(engine.readSourceRequestById(src, 'smoke-not-a-uuid')).rejects.toThrow();
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_requests WHERE source_id IN ($1, $2)`, [src, other]);
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [src, other]);
    }
  },
// end smoke: readSourceRequestById

// smoke: listSourceRequestsByRequestId
  listSourceRequestsByRequestId: async () => {
    // Lists the source's journal requests admitted under one client request id, at most two (two rows mean the id is ambiguous); another source or an unknown id gives [].
    const [src, other] = ['smoke-p6-g3-reqcid', 'smoke-p6-g3-reqcid-other'];
    const clientId = 'a3a30011-0000-4000-8000-000000000011';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
    try {
      const admit = (source: string, principal: string) => engine.executeRaw(
        `INSERT INTO persistence_requests(principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation)
           SELECT 'local_cli', $2, $3::uuid, 'put_page', id, incarnation, 'smoke-p6-g3/reqcid', 'd', '{}'::jsonb, 0, 0 FROM sources WHERE id = $1`, [source, principal, clientId]);
      await admit(src, 'smoke-1');
      expect((await engine.listSourceRequestsByRequestId(src, clientId)).map((r) => [r.source_id, r.request_id, r.principal_id])).toEqual([[src, clientId, 'smoke-1']]);
      await admit(src, 'smoke-2');
      await admit(src, 'smoke-3');
      await admit(other, 'smoke-4');
      expect(await engine.listSourceRequestsByRequestId(src, clientId)).toHaveLength(2);
      expect((await engine.listSourceRequestsByRequestId(other, clientId)).map((r) => r.principal_id)).toEqual(['smoke-4']);
      expect(await engine.listSourceRequestsByRequestId(src, 'a3a30011-0000-4000-8000-0000000000ff')).toEqual([]);
      expect(await engine.listSourceRequestsByRequestId('smoke-p6-g3-reqcid-missing', clientId)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_requests WHERE source_id IN ($1, $2)`, [src, other]);
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [src, other]);
    }
  },
// end smoke: listSourceRequestsByRequestId

// smoke: listRetryTrackedEffects
  listRetryTrackedEffects: async () => {
    // Lists the effects of one request a parked-effect retry tracks, in byte order of kind: git or mirror effects that carry parked data, and (unless parked-only) failed non-embedding effects, source_changed embeddings and the failed git codes given; untracked effects stay out.
    const src = 'smoke-p6-g3-retry';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const request = async () => (await engine.executeRaw<{ id: string }>(
        `INSERT INTO persistence_requests(principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation)
           SELECT 'local_cli', 'smoke', gen_random_uuid(), 'put_page', id, incarnation, 'smoke-p6-g3/retry', 'd', '{}'::jsonb, 0, 0 FROM sources WHERE id = $1 RETURNING id::text AS id`, [src]))[0]!.id;
      const effect = (req: string, kind: string, state: string, errorCode: string | null, data: unknown) => engine.executeRaw(
        `INSERT INTO persistence_effects(request_id, kind, state, error_code, data, source_id) VALUES ($1::uuid, $2, $3, $4, $5::jsonb, $6)`,
        [req, kind, state, errorCode, JSON.stringify(data), src]);
      const kinds = async (req: string, parkedOnly: boolean, codes: string[]) => (await engine.listRetryTrackedEffects<{ kind: string }>(req, parkedOnly, codes)).map((r) => r.kind);
      const mixed = await request();
      await effect(mixed, 'git', 'failed', 'push_failed', { parked: [] });
      await effect(mixed, 'withdrawal-mirror', 'queued', null, { retried: true });
      await effect(mixed, 'zeta', 'failed', 'boom', {});
      await effect(mixed, 'embedding', 'failed', 'other_code', {});
      await effect(mixed, 'alpha', 'queued', null, {});
      await effect(mixed, 'beta', 'committed', null, { parked: [] });
      expect(await kinds(mixed, false, [])).toEqual(['git', 'withdrawal-mirror', 'zeta']);
      expect(await kinds(mixed, true, [])).toEqual(['git', 'withdrawal-mirror']);
      const gitFailed = await request();
      await effect(gitFailed, 'git', 'failed', 'push_rejected', {});
      expect(await kinds(gitFailed, true, [])).toEqual([]);
      expect(await kinds(gitFailed, true, ['push_rejected'])).toEqual(['git']);
      expect(await kinds(gitFailed, true, ['other'])).toEqual([]);
      const embed = await request();
      await effect(embed, 'embedding', 'failed', 'source_changed', {});
      expect(await kinds(embed, false, [])).toEqual(['embedding']);
      expect(await kinds(embed, true, [])).toEqual([]);
      const parkedEmbed = await request();
      await effect(parkedEmbed, 'embedding', 'queued', null, { parked: [] });
      expect(await kinds(parkedEmbed, false, [])).toEqual(['embedding']);
      expect(await kinds('00000000-0000-4000-8000-000000000000', false, [])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_effects WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM persistence_requests WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listRetryTrackedEffects

// smoke: lockEffectRow
  lockEffectRow: async () => {
    // Reads one effect row by id (SELECT * FOR UPDATE), taking the id as a number or a numeric string, and gives null when no effect has the id.
    const src = 'smoke-p6-g3-lockeff';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const [req] = await engine.executeRaw<{ id: string }>(
        `INSERT INTO persistence_requests(principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation)
           SELECT 'local_cli', 'smoke', gen_random_uuid(), 'put_page', id, incarnation, 'smoke-p6-g3/lockeff', 'd', '{}'::jsonb, 0, 0 FROM sources WHERE id = $1 RETURNING id::text AS id`, [src]);
      const [effect] = await engine.executeRaw<{ id: string | number }>(
        `INSERT INTO persistence_effects(request_id, kind, state, data, source_id) VALUES ($1::uuid, 'git', 'queued', '{"smoke":"lock"}'::jsonb, $2) RETURNING id`, [req!.id, src]);
      const id = Number(effect!.id);
      const byNumber = await engine.lockEffectRow<{ id: string | number; request_id: string; kind: string; state: string; source_id: string; data: unknown }>(id);
      expect(byNumber).toMatchObject({ request_id: req!.id, kind: 'git', state: 'queued', source_id: src, data: { smoke: 'lock' } });
      expect(Number(byNumber!.id)).toBe(id);
      expect(Number((await engine.lockEffectRow<{ id: string | number }>(String(id)))!.id)).toBe(id);
      expect(await engine.lockEffectRow(-1)).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_effects WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM persistence_requests WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: lockEffectRow

