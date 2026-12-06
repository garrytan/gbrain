// smoke-format: verbatim
// smoke: isFactWithdrawn
  isFactWithdrawn: async () => {
    // Answers whether a withdrawal or a purge tombstone of the source covers a claim, for subject '*', the entity or the member page, with a null visibility matching any; another claim, visibility, subject and source answer false.
    const src = 'smoke-p6-g2-withdrawn';
    const other = 'smoke-p6-g2-withdrawn-other';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
    try {
      await engine.executeRaw(
        `INSERT INTO fact_withdrawals(source_id, visibility, subject, fact_hash) VALUES
           ($1, 'private', '*', gbrain_fact_fingerprint('smoke-p6-g2 claim everywhere')),
           ($1, 'world', 'people/smoke-p6-g2-ent', gbrain_fact_fingerprint('smoke-p6-g2 claim of entity')),
           ($1, 'world', 'members/smoke-p6-g2', gbrain_fact_fingerprint('smoke-p6-g2 claim of member'))`, [src]);
      await engine.executeRaw(
        `INSERT INTO fact_purges(source_id, visibility, subject, fact_hash) VALUES ($1, 'world', '*', gbrain_fact_fingerprint('smoke-p6-g2 claim purged'))`, [src]);
      expect(await engine.isFactWithdrawn(src, 'private', 'smoke-p6-g2 claim everywhere', null, null)).toBe(true);
      expect(await engine.isFactWithdrawn(src, null, 'smoke-p6-g2 claim everywhere', null, null)).toBe(true);
      expect(await engine.isFactWithdrawn(src, 'world', 'smoke-p6-g2 claim everywhere', null, null)).toBe(false);
      expect(await engine.isFactWithdrawn(src, 'world', 'smoke-p6-g2 claim of entity', 'people/smoke-p6-g2-ent', null)).toBe(true);
      expect(await engine.isFactWithdrawn(src, 'world', 'smoke-p6-g2 claim of entity', 'people/smoke-p6-g2-else', null)).toBe(false);
      expect(await engine.isFactWithdrawn(src, 'world', 'smoke-p6-g2 claim of member', null, 'members/smoke-p6-g2')).toBe(true);
      expect(await engine.isFactWithdrawn(src, 'world', 'smoke-p6-g2 claim of member', null, null)).toBe(false);
      expect(await engine.isFactWithdrawn(src, 'world', 'smoke-p6-g2 claim purged', null, null)).toBe(true);
      expect(await engine.isFactWithdrawn(src, 'world', 'smoke-p6-g2 never withdrawn', null, null)).toBe(false);
      expect(await engine.isFactWithdrawn(other, null, 'smoke-p6-g2 claim everywhere', null, null)).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = ANY($1::text[])`, [[src, other]]);
    }
  },
// end smoke: isFactWithdrawn
// smoke: listActiveFactsForEntity
  listActiveFactsForEntity: async () => {
    // Returns an entity's unexpired, unlapsed facts highest confidence first, capped at the limit; expired and lapsed facts are left out.
    const src = 'smoke-p6-g5-entity-facts';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      expect(await engine.listActiveFactsForEntity(src, 'smoke-p6-g5/ent', 10)).toEqual([]);
      const base = { source: 'smoke-p6-g5', entity_slug: 'smoke-p6-g5/ent' };
      await engine.insertFact({ ...base, fact: 'smoke-p6-g5 low', confidence: 0.2, context: 'ctx-low' }, { source_id: src });
      await engine.insertFact({ ...base, fact: 'smoke-p6-g5 high', confidence: 0.9 }, { source_id: src });
      await engine.insertFact({ ...base, fact: 'smoke-p6-g5 mid', confidence: 0.5 }, { source_id: src });
      await engine.insertFact({ ...base, fact: 'smoke-p6-g5 lapsed', confidence: 1, valid_until: new Date('2020-01-01T00:00:00Z') }, { source_id: src });
      const gone = await engine.insertFact({ ...base, fact: 'smoke-p6-g5 expired', confidence: 1 }, { source_id: src });
      await engine.executeRaw(`UPDATE facts SET expired_at = '2020-01-01T00:00:00Z' WHERE id = $1`, [gone.id]);
      const all = await engine.listActiveFactsForEntity(src, 'smoke-p6-g5/ent', 10);
      expect(all.map((r) => r.fact)).toEqual(['smoke-p6-g5 high', 'smoke-p6-g5 mid', 'smoke-p6-g5 low']);
      expect(all[2]!.context).toBe('ctx-low');
      expect(all[0]!.context).toBeNull();
      expect((await engine.listActiveFactsForEntity(src, 'smoke-p6-g5/ent', 1)).map((r) => r.fact)).toEqual(['smoke-p6-g5 high']);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listActiveFactsForEntity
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
