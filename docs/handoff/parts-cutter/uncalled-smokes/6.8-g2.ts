// Seeded-PGLite smokes for 87 UNCALLED members on cut 6.8 (group g2 of 6), written on vorflux/part6-6.1-6.8 and
// checked there with all 539 smokes forward and in reverse order plus tsc (commit 5a2f77049b).

// smoke: clearFenceCandidateParts
  clearFenceCandidateParts: async () => {
    // Dropping one part keeps the candidate's other part; a candidate left with no part is deleted; an empty list is a no-op.
    const op = 'smoke-p6-g2-fence-clear';
    const ids = { sourceId: 'smoke-p6-g2-fence-clear', incarnation: 'smoke-p6-g2-inc', key: 'smoke/p6-g2/clear' };
    const fp = (n: string) => `smoke-p6-g2-clear:${n}`;
    const base = { tier: 'deterministic' as const, reasons: ['smoke'], location: null, sha256: 'smoke-p6-g2', checked_at: '2020-01-01T00:00:00Z' };
    const page = { ...base, page_id: 1, updated_at: '2020-01-01T00:00:00Z', content_hash: null, source_path: null };
    const file = { ...base, path: 'smoke.md', mtime_ms: 1 };
    const parts = async (n: string) => {
      const rows = await engine.executeRaw<{ keys: string[] }>(
        `SELECT ARRAY(SELECT jsonb_object_keys(completed_keys->0)) AS keys FROM op_checkpoints WHERE op = $1 AND fingerprint = $2`, [op, fp(n)]);
      return rows.length === 0 ? null : rows[0]!.keys.filter((k) => k === 'page' || k === 'file').sort();
    };
    try {
      await engine.upsertFenceCandidatePart(op, fp('both'), ids, 'page', page);
      await engine.upsertFenceCandidatePart(op, fp('both'), ids, 'file', file);
      await engine.upsertFenceCandidatePart(op, fp('page-only'), ids, 'page', page);
      expect(await engine.clearFenceCandidateParts(op, [], 'page')).toBeUndefined();
      expect(await parts('both')).toEqual(['file', 'page']);
      await engine.clearFenceCandidateParts(op, [fp('both'), fp('page-only'), fp('missing')], 'page');
      expect(await parts('both')).toEqual(['file']);
      expect(await parts('page-only')).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = $1`, [op]);
    }
  },
// end smoke: clearFenceCandidateParts

// smoke: upsertFenceCandidatePart
  upsertFenceCandidatePart: async () => {
    // A judged part is stored under its candidate with the ids; a second part is added beside the first, and a repeat of one part replaces it.
    const op = 'smoke-p6-g2-fence-upsert';
    const ids = { sourceId: 'smoke-p6-g2-fence-upsert', incarnation: 'smoke-p6-g2-inc', key: 'smoke/p6-g2/upsert' };
    const base = { tier: 'manual' as const, reasons: ['smoke'], location: null, sha256: 'smoke-p6-g2', checked_at: '2020-01-01T00:00:00Z' };
    const page = { ...base, page_id: 7, updated_at: '2020-01-01T00:00:00Z', content_hash: null, source_path: null };
    const read = () => engine.executeRaw<{ record: Record<string, unknown> }>(
      `SELECT completed_keys->0 AS record FROM op_checkpoints WHERE op = $1 AND fingerprint = 'smoke-p6-g2-upsert:a'`, [op]);
    try {
      expect(await read()).toEqual([]);
      expect(await engine.upsertFenceCandidatePart(op, 'smoke-p6-g2-upsert:a', ids, 'page', page)).toBeUndefined();
      const first = (await read())[0]!.record;
      expect(first).toMatchObject({ version: 1, source_id: ids.sourceId, incarnation: ids.incarnation, key: ids.key, page: { page_id: 7, tier: 'manual' } });
      expect(first.file).toBeUndefined();
      await engine.upsertFenceCandidatePart(op, 'smoke-p6-g2-upsert:a', ids, 'file', { ...base, path: 'a.md', mtime_ms: 5 });
      await engine.upsertFenceCandidatePart(op, 'smoke-p6-g2-upsert:a', ids, 'page', { ...page, page_id: 8 });
      const second = (await read())[0]!.record;
      expect(second).toMatchObject({ key: ids.key, page: { page_id: 8 }, file: { path: 'a.md', mtime_ms: 5 } });
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = $1`, [op]);
    }
  },
// end smoke: upsertFenceCandidatePart

// smoke: readFenceScanRecord
  readFenceScanRecord: async () => {
    // A missing (op, fingerprint) reads null; a stored record reads back whole and is keyed by both op and fingerprint.
    const op = 'smoke-p6-g2-fence-scan-read';
    const record = {
      version: 1 as const, source_id: 'smoke-p6-g2-scan', incarnation: 'smoke-p6-g2-inc', rules: 'smoke-p6-g2-rules',
      pages: { watermark: null, pass: null, backfill: { after_id: 3, done: false, started_at: '2020-01-01T00:00:00Z' } },
      files: null, census: { complete: false, fresh_at: null, checked_at: '2020-01-01T00:00:00Z' },
    };
    try {
      expect(await engine.readFenceScanRecord(op, 'smoke-p6-g2-scan:inc')).toBeNull();
      await engine.writeFenceScanRecord(op, 'smoke-p6-g2-scan:inc', record);
      expect(await engine.readFenceScanRecord(op, 'smoke-p6-g2-scan:inc')).toEqual(record);
      expect(await engine.readFenceScanRecord(op, 'smoke-p6-g2-scan:other')).toBeNull();
      expect(await engine.readFenceScanRecord('smoke-p6-g2-other-op', 'smoke-p6-g2-scan:inc')).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = $1`, [op]);
    }
  },
// end smoke: readFenceScanRecord

// smoke: writeFenceScanRecord
  writeFenceScanRecord: async () => {
    // The record is stored as the one element of completed_keys, and a second write at the same (op, fingerprint) replaces it.
    const op = 'smoke-p6-g2-fence-scan-write';
    const mk = (afterId: number) => ({
      version: 1 as const, source_id: 'smoke-p6-g2-write', incarnation: 'smoke-p6-g2-inc', rules: 'smoke-p6-g2-rules',
      pages: { watermark: null, pass: null, backfill: { after_id: afterId, done: false, started_at: '2020-01-01T00:00:00Z' } },
      files: null, census: { complete: false, fresh_at: null, checked_at: '2020-01-01T00:00:00Z' },
    });
    try {
      expect(await engine.writeFenceScanRecord(op, 'smoke-p6-g2-write:inc', mk(1))).toBeUndefined();
      await engine.writeFenceScanRecord(op, 'smoke-p6-g2-write:inc', mk(2));
      const rows = await engine.executeRaw<{ n: number; after_id: number }>(
        `SELECT jsonb_array_length(completed_keys) AS n, (completed_keys->0->'pages'->'backfill'->>'after_id')::int AS after_id
           FROM op_checkpoints WHERE op = $1`, [op]);
      expect(rows).toEqual([{ n: 1, after_id: 2 }]);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = $1`, [op]);
    }
  },
// end smoke: writeFenceScanRecord

// smoke: readFenceTrendRecords
  readFenceTrendRecords: async () => {
    // Returns the stored trend rows of the named sources from fromDay inclusive; other sources, earlier days and an empty source list return nothing.
    const op = 'smoke-p6-g2-fence-trend';
    const put = (fp: string, row: object) => engine.executeRaw(
      `INSERT INTO op_checkpoints(op, fingerprint, completed_keys, updated_at) VALUES ($1, $2, $3::text::jsonb, now())`, [op, fp, JSON.stringify([row])]);
    try {
      await put('t1', { source_id: 'smoke-p6-g2-trend-a', day: '2020-01-02', count: 3 });
      await put('t2', { source_id: 'smoke-p6-g2-trend-a', day: '2020-01-01', count: 1 });
      await put('t3', { source_id: 'smoke-p6-g2-trend-b', day: '2020-01-05', count: 9 });
      const rows = await engine.readFenceTrendRecords(op, ['smoke-p6-g2-trend-a'], '2020-01-02');
      expect(rows).toEqual([{ source_id: 'smoke-p6-g2-trend-a', day: '2020-01-02', count: 3 }]);
      const both = await engine.readFenceTrendRecords(op, ['smoke-p6-g2-trend-a', 'smoke-p6-g2-trend-b'], '2020-01-01');
      expect(both.map((r) => r.count).sort()).toEqual([1, 3, 9]);
      expect(await engine.readFenceTrendRecords(op, [], '2020-01-01')).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = $1`, [op]);
    }
  },
// end smoke: readFenceTrendRecords

// smoke: readFencePassHorizon
  readFencePassHorizon: async () => {
    // The pass horizon is a timestamp text at or before now; a larger grace reaches strictly further back, and a negative grace is clamped to zero.
    const at = async (grace: number) => new Date((await engine.readFencePassHorizon(grace)).replace(' ', 'T').replace(/([+-]\d\d)$/, '$1:00')).getTime();
    const now = Date.now();
    const zero = await at(0);
    expect(Number.isNaN(zero)).toBe(false);
    expect(zero).toBeLessThanOrEqual(now + 1000);
    const hour = await at(3_600_000);
    expect(zero - hour).toBeGreaterThan(3_590_000);
    expect(zero - hour).toBeLessThan(3_610_000);
    expect(Math.abs((await at(-5000)) - zero)).toBeLessThan(2000);
  },
// end smoke: readFencePassHorizon

// smoke: listLiveFencePageIds
  listLiveFencePageIds: async () => {
    // Empty input short-circuits; only the ids of pages that exist and are not soft-deleted come back.
    const src = 'smoke-p6-g2-fence-live';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const live = await engine.putPage('smoke/p6-g2/live', { type: 'note', title: 'Live', compiled_truth: 'live.' }, { sourceId: src });
      const dead = await engine.putPage('smoke/p6-g2/dead', { type: 'note', title: 'Dead', compiled_truth: 'dead.' }, { sourceId: src });
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE id = $1`, [dead.id]);
      expect(await engine.listLiveFencePageIds([])).toEqual([]);
      expect(await engine.listLiveFencePageIds([live.id, dead.id, 987_654_321])).toEqual([live.id]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listLiveFencePageIds

// smoke: listFenceCensusPagesById
  listFenceCensusPagesById: async () => {
    // A source's pages come back by id after the cursor, at most the limit; the bodies are returned only for a live page that mentions a fence marker.
    const src = 'smoke-p6-g2-fence-byid';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const plain = await engine.putPage('smoke/p6-g2/plain', { type: 'note', title: 'Plain', compiled_truth: 'no marker here.' }, { sourceId: src });
      const fenced = await engine.putPage('smoke/p6-g2/fenced', { type: 'note', title: 'Fenced', compiled_truth: 'x\n<!--- gbrain:facts:begin -->\ny' }, { sourceId: src });
      const rows = await engine.listFenceCensusPagesById(src, 0, 10);
      expect(rows.map((r) => r.slug)).toEqual(['smoke/p6-g2/plain', 'smoke/p6-g2/fenced']);
      expect(rows.map((r) => Number(r.id))).toEqual([plain.id, fenced.id]);
      expect(rows[0]).toMatchObject({ live: true, compiled_truth: null, timeline: null });
      expect(rows[1]!.live).toBe(true);
      expect(rows[1]!.compiled_truth).toContain('gbrain:facts:');
      expect((await engine.listFenceCensusPagesById(src, plain.id, 10)).map((r) => r.slug)).toEqual(['smoke/p6-g2/fenced']);
      expect(await engine.listFenceCensusPagesById(src, 0, 1)).toHaveLength(1);
      expect(await engine.listFenceCensusPagesById('smoke-p6-g2-no-such-source', 0, 10)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listFenceCensusPagesById

// smoke: listFenceCensusPagesUpdated
  listFenceCensusPagesUpdated: async () => {
    // Pages updated at or after the lower bound come back by (updated_at, id), resuming strictly after the cursor, at most the limit.
    const src = 'smoke-p6-g2-fence-updated';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const a = await engine.putPage('smoke/p6-g2/old', { type: 'note', title: 'Old', compiled_truth: 'old.' }, { sourceId: src });
      const b = await engine.putPage('smoke/p6-g2/mid', { type: 'note', title: 'Mid', compiled_truth: 'mid.' }, { sourceId: src });
      const c = await engine.putPage('smoke/p6-g2/new', { type: 'note', title: 'New', compiled_truth: 'new.' }, { sourceId: src });
      await engine.executeRaw(`UPDATE pages SET updated_at = '2020-01-01T00:00:00Z' WHERE id = $1`, [a.id]);
      await engine.executeRaw(`UPDATE pages SET updated_at = '2020-01-02T00:00:00Z' WHERE id = $1`, [b.id]);
      await engine.executeRaw(`UPDATE pages SET updated_at = '2020-01-03T00:00:00Z' WHERE id = $1`, [c.id]);
      const all = await engine.listFenceCensusPagesUpdated(src, '2020-01-01T00:00:00Z', null, 10);
      expect(all.map((r) => Number(r.id))).toEqual([a.id, b.id, c.id]);
      const later = await engine.listFenceCensusPagesUpdated(src, '2020-01-02T00:00:00Z', null, 10);
      expect(later.map((r) => Number(r.id))).toEqual([b.id, c.id]);
      const after = await engine.listFenceCensusPagesUpdated(src, '2020-01-01T00:00:00Z', { at: '2020-01-02T00:00:00Z', id: b.id }, 10);
      expect(after.map((r) => Number(r.id))).toEqual([c.id]);
      expect(await engine.listFenceCensusPagesUpdated(src, '2020-01-01T00:00:00Z', null, 2)).toHaveLength(2);
      expect(await engine.listFenceCensusPagesUpdated(src, '2030-01-01T00:00:00Z', null, 10)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listFenceCensusPagesUpdated

// smoke: countAtomFacts
  countAtomFacts: async () => {
    // Counts unexpired facts that name an atoms/ page (by source slug or context) in any source, and leaves expired and ordinary facts out.
    const src = 'smoke-p6-g2-atoms';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const before = await engine.countAtomFacts();
      expect(typeof before).toBe('number');
      const mk = (fact: string) => engine.insertFact({ fact, source: 'smoke-p6-g2', embedding: unitEmbedding() }, { source_id: src });
      const bySlug = await mk('smoke-p6-g2 atom by slug');
      const byContext = await mk('smoke-p6-g2 atom by context');
      const expired = await mk('smoke-p6-g2 atom expired');
      await mk('smoke-p6-g2 ordinary fact');
      await engine.executeRaw(`UPDATE facts SET source_markdown_slug = 'atoms/smoke-p6-g2' WHERE id = $1`, [bySlug.id]);
      await engine.executeRaw(`UPDATE facts SET context = 'atoms/smoke-p6-g2' WHERE id = $1`, [byContext.id]);
      await engine.executeRaw(`UPDATE facts SET context = 'atoms/smoke-p6-g2', expired_at = now() WHERE id = $1`, [expired.id]);
      expect(await engine.countAtomFacts()).toBe(before + 2);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: countAtomFacts

// smoke: countRedactedFacts
  countRedactedFacts: async () => {
    // Counts active facts holding a redaction marker in live sources, narrowed to the named sources; expired facts and archived sources do not count.
    const src = 'smoke-p6-g2-redacted';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const mk = (fact: string) => engine.insertFact({ fact, source: 'smoke-p6-g2', embedding: unitEmbedding() }, { source_id: src });
      expect(await engine.countRedactedFacts([src])).toBe(0);
      await mk('smoke-p6-g2 [redacted] active');
      const gone = await mk('smoke-p6-g2 [redacted] expired');
      await mk('smoke-p6-g2 nothing hidden');
      await engine.executeRaw(`UPDATE facts SET expired_at = now() WHERE id = $1`, [gone.id]);
      expect(await engine.countRedactedFacts([src])).toBe(1);
      expect(await engine.countRedactedFacts(['smoke-p6-g2-no-such-source'])).toBe(0);
      expect(await engine.countRedactedFacts()).toBeGreaterThanOrEqual(1);
      await engine.executeRaw(`UPDATE sources SET archived = true WHERE id = $1`, [src]);
      expect(await engine.countRedactedFacts([src])).toBe(0);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: countRedactedFacts

// smoke: countFactEmbeddingCoverage
  countFactEmbeddingCoverage: async () => {
    // Per source: a fact with no vector counts as missing and stale, a fact whose vector was made by another model counts as stale only, and a current vector counts as neither.
    const src = 'smoke-p6-g2-coverage';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const current = await engine.insertFact({ fact: 'smoke-p6-g2 coverage current', source: 'smoke-p6-g2', embedding: unitEmbedding() }, { source_id: src });
      await engine.insertFact({ fact: 'smoke-p6-g2 coverage current two', source: 'smoke-p6-g2', embedding: unitEmbedding() }, { source_id: src });
      await engine.executeRaw(`UPDATE facts SET embedding_model = 'smoke-p6-g2-model', embedded_text_hash = md5(fact) WHERE id = $1`, [current.id]);
      await engine.executeRaw(`UPDATE facts SET embedding_model = 'smoke-p6-g2-other-model', embedded_text_hash = md5(fact) WHERE source_id = $1 AND id <> $2`, [src, current.id]);
      const gap = await engine.insertFact({ fact: 'smoke-p6-g2 coverage gap', source: 'smoke-p6-g2', embedding: unitEmbedding() }, { source_id: src });
      await engine.executeRaw(`UPDATE facts SET embedding = NULL WHERE id = $1`, [gap.id]);
      const rows = await engine.countFactEmbeddingCoverage({ sourceId: src, model: 'smoke-p6-g2-model', dims: DIM });
      expect(rows).toEqual([{ source_id: src, missing: 1, stale: 2, partial: 0 }]);
      expect(await engine.countFactEmbeddingCoverage({ sourceId: 'smoke-p6-g2-no-such-source', model: 'smoke-p6-g2-model', dims: DIM })).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: countFactEmbeddingCoverage

// smoke: countStaleFactEmbeddings
  countStaleFactEmbeddings: async () => {
    // Counts the embeddable facts whose vector is not current for the model and width, with their total text length; a current model leaves only the unembedded one.
    const src = 'smoke-p6-g2-stale';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const a = await engine.insertFact({ fact: 'smoke-p6-g2 stale a', source: 'smoke-p6-g2', embedding: unitEmbedding() }, { source_id: src });
      const b = await engine.insertFact({ fact: 'smoke-p6-g2 stale bb', source: 'smoke-p6-g2', embedding: unitEmbedding() }, { source_id: src });
      await engine.executeRaw(`UPDATE facts SET embedding_model = 'smoke-p6-g2-model', embedded_text_hash = md5(fact) WHERE id = $1`, [a.id]);
      await engine.executeRaw(`UPDATE facts SET embedding = NULL WHERE id = $1`, [b.id]);
      expect(await engine.countStaleFactEmbeddings({ model: 'smoke-p6-g2-model', dims: DIM, sourceId: src })).toEqual({ count: 1, chars: 'smoke-p6-g2 stale bb'.length });
      expect(await engine.countStaleFactEmbeddings({ model: 'smoke-p6-g2-other', dims: DIM, sourceId: src }))
        .toEqual({ count: 2, chars: 'smoke-p6-g2 stale a'.length + 'smoke-p6-g2 stale bb'.length });
      expect(await engine.countStaleFactEmbeddings({ model: 'smoke-p6-g2-model', dims: DIM, sourceId: 'smoke-p6-g2-no-such-source' })).toEqual({ count: 0, chars: 0 });
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: countStaleFactEmbeddings

// smoke: countFactRelinkOutcomes
  countFactRelinkOutcomes: async () => {
    // Counts relink attempts of the named sources by outcome and tier: every no_subject, the recent linked ones, never an old linked one or another source.
    const src = 'smoke-p6-g2-relink-outcomes';
    const ins = (source: string, id: number, outcome: string, tier: string | null, at: string) => engine.executeRaw(
      `INSERT INTO fact_relink_attempts(source_id, fact_id, outcome, tier, attempted_at) VALUES ($1, $2, $3, $4, $5::timestamptz)`, [source, id, outcome, tier, at]);
    try {
      expect(await engine.countFactRelinkOutcomes([])).toEqual([]);
      await ins(src, 1, 'no_subject', null, '2020-01-01T00:00:00Z');
      await ins(src, 2, 'no_subject', null, '2020-01-01T00:00:00Z');
      await ins(src, 3, 'linked', 'page', new Date().toISOString());
      await ins(src, 4, 'linked', 'page', '2020-01-01T00:00:00Z');
      await ins(`${src}-other`, 5, 'no_subject', null, '2020-01-01T00:00:00Z');
      const rows = await engine.countFactRelinkOutcomes([src]);
      expect(rows.map((r) => ({ outcome: r.outcome, tier: r.tier, n: Number(r.n) })).sort((x, y) => x.outcome.localeCompare(y.outcome)))
        .toEqual([{ outcome: 'linked', tier: 'page', n: 1 }, { outcome: 'no_subject', tier: null, n: 2 }]);
    } finally {
      await engine.executeRaw(`DELETE FROM fact_relink_attempts WHERE source_id LIKE 'smoke-p6-g2-relink-outcomes%'`);
    }
  },
// end smoke: countFactRelinkOutcomes

// smoke: countUnlinkedFactStats
  countUnlinkedFactStats: async () => {
    // Over the named sources' active facts of the last 7 days: the total, those with no entity, and the write-time inference tiers; audit-row sources and old facts are left out.
    const src = 'smoke-p6-g2-unlinked-stats';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const mk = (fact: string, entity: string | null, context: string | null, source = 'smoke-p6-g2') =>
        engine.insertFact({ fact, source, entity_slug: entity, context, embedding: unitEmbedding() }, { source_id: src });
      await mk('smoke-p6-g2 stats linked', 'smoke-p6-g2/e', null);
      await mk('smoke-p6-g2 stats unlinked', null, null);
      await mk('smoke-p6-g2 stats inferred', null, 'entity inferred from page');
      await mk('smoke-p6-g2 stats audit', null, null, 'cli:extract-conversation-facts:terminal:v2');
      const old = await mk('smoke-p6-g2 stats old', null, null);
      await engine.executeRaw(`UPDATE facts SET created_at = now() - interval '30 days' WHERE id = $1`, [old.id]);
      const stats = await engine.countUnlinkedFactStats({ sourceIds: [src], auditSources: ['cli:extract-conversation-facts:terminal:v2'], hasAttempts: false });
      expect(stats).toMatchObject({ facts: 3, unlinked: 2, no_subject: 0, conversation_unresolved: 0, inferred_page: 1, inferred_mention: 0 });
      expect(await engine.countUnlinkedFactStats({ sourceIds: ['smoke-p6-g2-no-such-source'], auditSources: [], hasAttempts: false })).toMatchObject({ facts: 0, unlinked: 0 });
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: countUnlinkedFactStats

// smoke: countUnlinkedFactsByOrigin
  countUnlinkedFactsByOrigin: async () => {
    // Groups each named source's newest active facts by write origin with the unlinked share; the window caps how many facts per source are counted.
    const src = 'smoke-p6-g2-unlinked-origin';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const mk = (fact: string, entity: string | null, source: string) =>
        engine.insertFact({ fact, source, entity_slug: entity, embedding: unitEmbedding() }, { source_id: src });
      await mk('smoke-p6-g2 origin remember linked', 'smoke-p6-g2/e', 'smoke-p6-g2');
      await mk('smoke-p6-g2 origin remember unlinked', null, 'smoke-p6-g2');
      await mk('smoke-p6-g2 origin put page unlinked', null, 'mcp:put_page');
      const opts = { sourceIds: [src], auditSources: [], windowPerSource: 50, hasAttempts: false };
      const rows = (await engine.countUnlinkedFactsByOrigin(opts)).map((r) => ({ source_id: r.source_id, origin: r.origin, active: Number(r.active), unlinked: Number(r.unlinked) }));
      expect(rows.sort((x, y) => x.origin.localeCompare(y.origin))).toEqual([
        { source_id: src, origin: 'mcp:put_page', active: 1, unlinked: 1 },
        { source_id: src, origin: 'remember', active: 2, unlinked: 1 },
      ]);
      const capped = await engine.countUnlinkedFactsByOrigin({ ...opts, windowPerSource: 1 });
      expect(capped.reduce((n, r) => n + Number(r.active), 0)).toBe(1);
      expect(await engine.countUnlinkedFactsByOrigin({ ...opts, sourceIds: [] })).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: countUnlinkedFactsByOrigin

// smoke: listConversationFactRows
  listConversationFactRows: async () => {
    // Returns the newest unexpired extraction-outcome rows of the named sources, newest first, at most the limit; ordinary facts, expired rows and other sources are left out.
    const src = 'smoke-p6-g2-conv-rows';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const mk = (fact: string, source: string) => engine.insertFact({ fact, source, embedding: unitEmbedding() }, { source_id: src });
      const first = await mk('EXTRACTION_COMPLETE', 'cli:extract-conversation-facts:terminal:v2');
      const second = await mk('EXTRACTION_NOT_APPLICABLE', 'cli:extract-conversation-facts:non-extractable:v2');
      const expired = await mk('EXTRACTION_COMPLETE', 'cli:extract-conversation-facts:terminal:v2');
      await mk('smoke-p6-g2 ordinary', 'smoke-p6-g2');
      await engine.executeRaw(`UPDATE facts SET expired_at = now() WHERE id = $1`, [expired.id]);
      await engine.executeRaw(`UPDATE facts SET source_markdown_slug = 'smoke/p6-g2/conv-a', context = 'smoke-p6-g2-context' WHERE id = $1`, [first.id]);
      const rows = await engine.listConversationFactRows([src], 10);
      expect(rows).toEqual([
        { source_id: src, slug: null, context: null },
        { source_id: src, slug: 'smoke/p6-g2/conv-a', context: 'smoke-p6-g2-context' },
      ]);
      expect(second.id).toBeGreaterThan(first.id);
      expect(await engine.listConversationFactRows([src], 1)).toHaveLength(1);
      expect(await engine.listConversationFactRows(['smoke-p6-g2-no-such-source'], 10)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listConversationFactRows

// smoke: listUnlinkedConversationSlugs
  listUnlinkedConversationSlugs: async () => {
    // Lists the pages holding unlinked conversation-derived facts, most rows first; a fix kind that needs a tried relink finds none when the brain keeps no attempts.
    const src = 'smoke-p6-g2-conv-slugs';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const mk = async (fact: string, slug: string, entity: string | null) => {
        const { id } = await engine.insertFact({ fact, source: 'cli:extract-conversation-facts', entity_slug: entity, embedding: unitEmbedding() }, { source_id: src });
        await engine.executeRaw(`UPDATE facts SET source_markdown_slug = $2 WHERE id = $1`, [id, slug]);
      };
      await mk('smoke-p6-g2 slug one a', 'smoke/p6-g2/conv-one', null);
      await mk('smoke-p6-g2 slug one b', 'smoke/p6-g2/conv-one', null);
      await mk('smoke-p6-g2 slug two', 'smoke/p6-g2/conv-two', null);
      await mk('smoke-p6-g2 slug linked', 'smoke/p6-g2/conv-linked', 'smoke-p6-g2/e');
      const opts = { sourceId: src, auditSources: [], windowPerSource: 50, fix: 'relink' as const, hasAttempts: false };
      expect(await engine.listUnlinkedConversationSlugs(opts)).toEqual([{ slug: 'smoke/p6-g2/conv-one' }, { slug: 'smoke/p6-g2/conv-two' }]);
      expect(await engine.listUnlinkedConversationSlugs({ ...opts, fix: 'reextract' })).toEqual([]);
      expect(await engine.listUnlinkedConversationSlugs({ ...opts, sourceId: 'smoke-p6-g2-no-such-source' })).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listUnlinkedConversationSlugs

// smoke: countSegmentedCensusPages
  countSegmentedCensusPages: async () => {
    // Counts live segmented markdown pages of the named sources that have no walked file: no source path, or a source outside the checked-out list.
    const src = 'smoke-p6-g2-segmented-census';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      expect(await engine.countSegmentedCensusPages([src], [])).toEqual({ n: 0 });
      const page = await engine.putPage('smoke/p6-g2/segmented', { type: 'note', title: 'Segmented', compiled_truth: 'body.' }, { sourceId: src });
      await engine.executeRaw(`UPDATE pages SET body_storage = 'segmented', compiled_truth = NULL, timeline = NULL, body_bytes = 5 WHERE id = $1`, [page.id]);
      expect(await engine.countSegmentedCensusPages([src], [])).toEqual({ n: 1 });
      expect(await engine.countSegmentedCensusPages([src], [src])).toEqual({ n: 1 });
      await engine.executeRaw(`UPDATE pages SET source_path = 'smoke/p6-g2/segmented.md' WHERE id = $1`, [page.id]);
      expect(await engine.countSegmentedCensusPages([src], [src])).toEqual({ n: 0 });
      expect(await engine.countSegmentedCensusPages([src], [])).toEqual({ n: 1 });
      expect(await engine.countSegmentedCensusPages([], [])).toEqual({ n: 0 });
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: countSegmentedCensusPages

// smoke: readFactTableCatalog
  readFactTableCatalog: async () => {
    // The catalog names the facts and fact_relink_attempts tables the brain has, so the unlinked-fact checks know their statements run.
    expect(await engine.readFactTableCatalog()).toEqual({ facts: 'facts', attempts: 'fact_relink_attempts' });
  },
// end smoke: readFactTableCatalog

// smoke: countSafeIndexPending
  countSafeIndexPending: async () => {
    // Counts live pages chunked below the safe-chunk fence in unarchived sources, split into rebuildable and kept; a current page, an unknown source and an archived source count nothing.
    const src = 'smoke-p6-g2-safe-index';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const old = await engine.putPage('smoke/p6-g2/old-chunker', { type: 'note', title: 'Old', compiled_truth: 'old chunker.' }, { sourceId: src });
      const fresh = await engine.putPage('smoke/p6-g2/new-chunker', { type: 'note', title: 'New', compiled_truth: 'new chunker.' }, { sourceId: src });
      await engine.executeRaw(`UPDATE pages SET chunker_version = 3 WHERE id = $1`, [old.id]);
      await engine.executeRaw(`UPDATE pages SET chunker_version = 4 WHERE id = $1`, [fresh.id]);
      expect(await engine.countSafeIndexPending([src])).toEqual({ rebuildable: 1, kept: 0 });
      expect(await engine.countSafeIndexPending(['smoke-p6-g2-no-such-source'])).toEqual({ rebuildable: 0, kept: 0 });
      expect((await engine.countSafeIndexPending()).rebuildable).toBeGreaterThanOrEqual(1);
      await engine.executeRaw(`UPDATE sources SET archived = true WHERE id = $1`, [src]);
      expect(await engine.countSafeIndexPending([src])).toEqual({ rebuildable: 0, kept: 0 });
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: countSafeIndexPending

// smoke: countCredentialProjectionPending
  countCredentialProjectionPending: async () => {
    // Counts live pages whose text projection is behind and whose body holds a private-key block; an ordinary page, a current projection and an unknown source count nothing.
    const src = 'smoke-p6-g2-credential';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const key = await engine.putPage('smoke/p6-g2/with-key', {
        type: 'note', title: 'Key', compiled_truth: 'smoke only\n-----BEGIN PRIVATE KEY-----\nnot a real key\n-----END PRIVATE KEY-----',
      }, { sourceId: src });
      await engine.putPage('smoke/p6-g2/no-key', { type: 'note', title: 'Plain', compiled_truth: 'nothing secret.' }, { sourceId: src });
      await engine.executeRaw(`UPDATE pages SET text_projection_revision = NULL WHERE source_id = $1`, [src]);
      expect(await engine.countCredentialProjectionPending([src])).toEqual({ rebuildable: 1, kept: 0 });
      expect(await engine.countCredentialProjectionPending(['smoke-p6-g2-no-such-source'])).toEqual({ rebuildable: 0, kept: 0 });
      await engine.executeRaw(`UPDATE pages SET text_projection_revision = knowledge_revision WHERE id = $1`, [key.id]);
      expect(await engine.countCredentialProjectionPending([src])).toEqual({ rebuildable: 0, kept: 0 });
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: countCredentialProjectionPending

// smoke: countDerivedVisibility
  countDerivedVisibility: async () => {
    // Counts a source's derived pages (atoms, synthesized concepts) that carry no visibility stamp, and a world atom whose origin page is gone as looser; a private atom and another source count nothing.
    const src = 'smoke-p6-g2-derived-vis';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const put = async (slug: string, type: string, frontmatter: Record<string, unknown>) => {
        const page = await engine.putPage(slug, { type, title: slug, compiled_truth: 'derived.' }, { sourceId: src });
        await engine.executeRaw(`UPDATE pages SET frontmatter = $2::text::jsonb WHERE id = $1`, [page.id, JSON.stringify(frontmatter)]);
      };
      await put('smoke/p6-g2/atom-unstamped', 'atom', {});
      await put('smoke/p6-g2/atom-private', 'atom', { visibility: 'private' });
      await put('smoke/p6-g2/concept-unstamped', 'concept', { synthesized_by: 'smoke-p6-g2' });
      await put('smoke/p6-g2/atom-world-orphan', 'atom', { visibility: 'world', source_slug: 'smoke/p6-g2/origin-gone' });
      const counts = await engine.countDerivedVisibility([src], 5000);
      expect(counts).toMatchObject({ unstamped_atoms: 1, unstamped_concepts: 1, looser_atoms: 1, looser_concepts: 0, looser_events: 0 });
      expect(await engine.countDerivedVisibility(['smoke-p6-g2-no-such-source'], 5000)).toMatchObject({
        unstamped_atoms: 0, unstamped_concepts: 0, looser_atoms: 0, looser_concepts: 0, looser_events: 0,
      });
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: countDerivedVisibility

// smoke: listUntiledSegmentedPageRows
  listUntiledSegmentedPageRows: async () => {
    // A live segmented page whose manifest rows do not cover its body bytes is listed with its coverage; an inline page, an unmatched slug filter and an empty limit list nothing.
    const src = 'smoke-p6-g2-untiled';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const seg = await engine.putPage('smoke/p6-g2/untiled', { type: 'note', title: 'Untiled', compiled_truth: 'body.' }, { sourceId: src });
      await engine.putPage('smoke/p6-g2/inline', { type: 'note', title: 'Inline', compiled_truth: 'inline.' }, { sourceId: src });
      await engine.executeRaw(`UPDATE pages SET body_storage = 'segmented', compiled_truth = NULL, timeline = NULL, body_bytes = 5 WHERE id = $1`, [seg.id]);
      const rows = await engine.listUntiledSegmentedPageRows([src], null, 10);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ source_id: src, slug: 'smoke/p6-g2/untiled', gapless: true });
      expect(Number(rows[0]!.id)).toBe(seg.id);
      expect(Number(rows[0]!.n)).toBe(0);
      expect(Number(rows[0]!.covered)).toBe(0);
      expect(Number(rows[0]!.body_bytes)).toBe(5);
      expect(await engine.listUntiledSegmentedPageRows([src], ['smoke/p6-g2/untiled'], 10)).toHaveLength(1);
      expect(await engine.listUntiledSegmentedPageRows([src], ['smoke/p6-g2/inline'], 10)).toEqual([]);
      expect(await engine.listUntiledSegmentedPageRows([src], null, 0)).toEqual([]);
      await engine.executeRaw(`UPDATE pages SET body_bytes = 0 WHERE id = $1`, [seg.id]);
      expect(await engine.listUntiledSegmentedPageRows([src], null, 10)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listUntiledSegmentedPageRows

// smoke: listTimelineHistoryBatch
  listTimelineHistoryBatch: async () => {
    // Lists inline pages of the named sources that carry a timeline row no event page owns, after the id cursor; a page with no timeline row and another source are left out.
    const src = 'smoke-p6-g2-timeline-batch';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const withRow = await engine.putPage('smoke/p6-g2/with-timeline', { type: 'note', title: 'With', compiled_truth: 'truth.' }, { sourceId: src });
      await engine.putPage('smoke/p6-g2/without-timeline', { type: 'note', title: 'Without', compiled_truth: 'truth.' }, { sourceId: src });
      await engine.executeRaw(`INSERT INTO timeline_entries(page_id, date, source, summary) VALUES ($1, '2020-01-01', 'smoke-p6-g2', 'smoke event')`, [withRow.id]);
      const rows = await engine.listTimelineHistoryBatch([src], 0);
      expect(rows.map((r) => ({ id: Number(r.id), source_id: r.source_id, slug: r.slug, compiled_truth: r.compiled_truth })))
        .toEqual([{ id: withRow.id, source_id: src, slug: 'smoke/p6-g2/with-timeline', compiled_truth: 'truth.' }]);
      expect(await engine.listTimelineHistoryBatch([src], withRow.id)).toEqual([]);
      expect(await engine.listTimelineHistoryBatch(['smoke-p6-g2-no-such-source'], 0)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listTimelineHistoryBatch

// smoke: readPageCompiledTruths
  readPageCompiledTruths: async () => {
    // Returns the compiled text of the pages asked for by id and nothing for an unknown id; an empty id list returns an empty list, and a deadline does not change the answer.
    const src = 'smoke-p6-g2-compiled';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const page = await engine.putPage('smoke/p6-g2/compiled', { type: 'note', title: 'Compiled', compiled_truth: 'smoke compiled text.' }, { sourceId: src });
      expect(await engine.readPageCompiledTruths([])).toEqual([]);
      expect(await engine.readPageCompiledTruths([page.id, 987_654_321])).toEqual([{ id: page.id, body: 'smoke compiled text.' }]);
      expect(await engine.readPageCompiledTruths([page.id], 5000)).toEqual([{ id: page.id, body: 'smoke compiled text.' }]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: readPageCompiledTruths

// smoke: readIgnoredPrivacyLabelCounts
  readIgnoredPrivacyLabelCounts: async () => {
    // Counts live pages whose access or confidentiality label the visibility rules ignore, by key and raw value; a recognised label is not counted, and alias values count only when aliases are not honoured.
    const src = 'smoke-p6-g2-privacy-label';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const put = async (slug: string, frontmatter: Record<string, unknown>) => {
        const page = await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'label.' }, { sourceId: src });
        await engine.executeRaw(`UPDATE pages SET frontmatter = $2::text::jsonb WHERE id = $1`, [page.id, JSON.stringify(frontmatter)]);
      };
      expect(await engine.readIgnoredPrivacyLabelCounts({ sourceIds: [src], timeoutMs: 5000 })).toEqual([]);
      await put('smoke/p6-g2/label-bogus-a', { access: 'smoke-p6-g2-bogus' });
      await put('smoke/p6-g2/label-bogus-b', { access: 'smoke-p6-g2-bogus' });
      await put('smoke/p6-g2/label-visible', { access: 'smoke-p6-g2-bogus', visibility: 'private' });
      await put('smoke/p6-g2/label-none', {});
      const rows = await engine.readIgnoredPrivacyLabelCounts({ sourceIds: [src], timeoutMs: 5000 });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ key: 'access', raw: 'smoke-p6-g2-bogus', is_string: true, pages: 2, scanned: 2, groups: 1 });
      expect(await engine.readIgnoredPrivacyLabelCounts({ sourceIds: ['smoke-p6-g2-no-such-source'], timeoutMs: 5000 })).toEqual([]);
      const all = await engine.readIgnoredPrivacyLabelCounts({ timeoutMs: 5000, honorAliases: false });
      expect(all.some((r) => r.key === 'access' && r.raw === 'smoke-p6-g2-bogus' && r.pages === 2)).toBe(true);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: readIgnoredPrivacyLabelCounts

// smoke: listRecordedTombstones
  listRecordedTombstones: async () => {
    // Lists soft-deleted pages older than the retention in a source the belief ledger records, oldest first; a recent deletion, a source with no ledger and an unrecorded slot are left out.
    const src = 'smoke-p6-g2-tombstones';
    const bare = 'smoke-p6-g2-tombstones-bare';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, bare]);
    try {
      const old = await engine.putPage('smoke/p6-g2/old-tomb', { type: 'note', title: 'Old', compiled_truth: 'gone.' }, { sourceId: src });
      const recent = await engine.putPage('smoke/p6-g2/recent-tomb', { type: 'note', title: 'Recent', compiled_truth: 'gone.' }, { sourceId: src });
      const noLedger = await engine.putPage('smoke/p6-g2/no-ledger-tomb', { type: 'note', title: 'Bare', compiled_truth: 'gone.' }, { sourceId: bare });
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() - interval '10 days' WHERE id = ANY($1::int[])`, [[old.id, noLedger.id]]);
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE id = $1`, [recent.id]);
      expect(await engine.listRecordedTombstones('1', [])).toEqual([]);
      await engine.executeRaw(
        `INSERT INTO belief_events(event_key, source_id, source_incarnation, slug, subject_kind, subject_key, event_type, trust_tier, visibility, publication_id, ord, state_hash, cause)
           SELECT '\\x01'::bytea, s.id, s.incarnation, 'smoke/p6-g2/coverage', 'coverage', 'smoke-p6-g2', 'smoke', 'unknown', 'private', gen_random_uuid(), 0, 'smoke-p6-g2', '{}'::jsonb
             FROM sources s WHERE s.id = $1`, [src]);
      const rows = await engine.listRecordedTombstones('1', []);
      expect(rows.map((r) => ({ id: Number(r.id), source_id: r.source_id, slug: r.slug }))).toEqual([{ id: old.id, source_id: src, slug: 'smoke/p6-g2/old-tomb' }]);
      expect(typeof rows[0]!.deleted_us).toBe('string');
      expect(await engine.listRecordedTombstones('100000', [])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM belief_events WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = ANY($1::text[])`, [[src, bare]]);
    }
  },
// end smoke: listRecordedTombstones

// smoke: listBudgetLimitedRows
  listBudgetLimitedRows: async () => {
    // Lists held and capped pages that still wait for vectors, by source, state and reason, with their chunk and character counts; an open budget and another source are left out.
    const src = 'smoke-p6-g2-budget-rows';
    const other = 'smoke-p6-g2-budget-rows-other';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
    try {
      const held = await engine.putPage('smoke/p6-g2/held', { type: 'note', title: 'Held', compiled_truth: 'held.' }, { sourceId: src });
      const open = await engine.putPage('smoke/p6-g2/open', { type: 'note', title: 'Open', compiled_truth: 'open.' }, { sourceId: src });
      const elsewhere = await engine.putPage('smoke/p6-g2/elsewhere', { type: 'note', title: 'Else', compiled_truth: 'else.' }, { sourceId: other });
      for (const [slug, id, text, source] of [['smoke/p6-g2/held', held.id, 'held chunk text', src], ['smoke/p6-g2/open', open.id, 'open chunk', src], ['smoke/p6-g2/elsewhere', elsewhere.id, 'else', other]] as const) {
        await engine.upsertChunks(slug, [{ chunk_index: 0, chunk_text: text, chunk_source: 'compiled_truth' }], { sourceId: source });
        await engine.executeRaw(`INSERT INTO page_embedding_budget(page_id, state, reason) VALUES ($1, $2, 'archive_backfill')`, [id, id === open.id ? 'open' : 'held']);
      }
      const norm = (rows: Awaited<ReturnType<typeof engine.listBudgetLimitedRows>>) =>
        rows.map((r) => ({ source_id: r.source_id, state: r.state, reason: r.reason, pages: Number(r.pages), chunks: Number(r.chunks), chars: Number(r.chars) }));
      expect(norm(await engine.listBudgetLimitedRows({ column: 'embedding', sourceId: src, signature: null })))
        .toEqual([{ source_id: src, state: 'held', reason: 'archive_backfill', pages: 1, chunks: 1, chars: 'held chunk text'.length }]);
      const all = norm(await engine.listBudgetLimitedRows({ column: 'embedding', signature: null }));
      expect(all.map((r) => r.source_id).sort()).toEqual([src, other]);
      expect(await engine.listBudgetLimitedRows({ column: 'embedding', sourceId: 'smoke-p6-g2-no-such-source', signature: null })).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = ANY($1::text[])`, [[src, other]]);
    }
  },
// end smoke: listBudgetLimitedRows

// smoke: readBudgetHoldAge
  readBudgetHoldAge: async () => {
    // Counts the applying budget holds older than a day and reports the oldest update time; a fresh hold adds to neither.
    const src = 'smoke-p6-g2-budget-age';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const before = await engine.readBudgetHoldAge();
      expect(before).toBeDefined();
      const stale = await engine.putPage('smoke/p6-g2/stale-hold', { type: 'note', title: 'Stale', compiled_truth: 'stale.' }, { sourceId: src });
      const fresh = await engine.putPage('smoke/p6-g2/fresh-hold', { type: 'note', title: 'Fresh', compiled_truth: 'fresh.' }, { sourceId: src });
      await engine.executeRaw(`INSERT INTO page_embedding_budget(page_id, state, reason, updated_at) VALUES ($1, 'held', 'archive_backfill', now() - interval '3 days')`, [stale.id]);
      await engine.executeRaw(`INSERT INTO page_embedding_budget(page_id, state, reason) VALUES ($1, 'held', 'archive_backfill')`, [fresh.id]);
      const after = await engine.readBudgetHoldAge();
      expect(Number(after!.stale)).toBe(Number(before!.stale) + 1);
      expect(after!.oldest).not.toBeNull();
      expect(Date.now() - new Date(after!.oldest as string | Date).getTime()).toBeGreaterThan(2 * 86_400_000);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: readBudgetHoldAge

// smoke: listImageAssetFiles
  listImageAssetFiles: async () => {
    // Lists the image file rows with their source root and page source path, in id order; a non-image file is left out.
    const src = 'smoke-p6-g2-image-files';
    await engine.executeRaw(`INSERT INTO sources(id, name, local_path) VALUES ($1, $1, '/smoke-p6-g2/root')`, [src]);
    try {
      const page = await engine.putPage('smoke/p6-g2/image-owner', { type: 'note', title: 'Owner', compiled_truth: 'owner.' }, { sourceId: src });
      await engine.executeRaw(`UPDATE pages SET source_path = 'smoke/p6-g2/owner.md' WHERE id = $1`, [page.id]);
      await engine.executeRaw(
        `INSERT INTO files(source_id, page_id, filename, storage_path, mime_type, content_hash) VALUES
           ($1, $2, 'a.png', 'smoke-p6-g2/a.png', 'image/png', 'smoke-p6-g2-a'),
           ($1, NULL, 'b.txt', 'smoke-p6-g2/b.txt', 'text/plain', 'smoke-p6-g2-b'),
           ($1, NULL, 'c.jpg', 'smoke-p6-g2/c.jpg', 'image/jpeg', 'smoke-p6-g2-c')`, [src, page.id]);
      const rows = (await engine.listImageAssetFiles()).filter((r) => r.storage_path.startsWith('smoke-p6-g2/'));
      expect(rows.map((r) => r.storage_path)).toEqual(['smoke-p6-g2/a.png', 'smoke-p6-g2/c.jpg']);
      expect(rows[0]).toMatchObject({ source_local_path: '/smoke-p6-g2/root', page_source_path: 'smoke/p6-g2/owner.md' });
      expect(rows[1]).toMatchObject({ source_local_path: '/smoke-p6-g2/root', page_source_path: null });
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listImageAssetFiles

// smoke: listAmbiguousExtractionInputs
  listAmbiguousExtractionInputs: async () => {
    // Lists the conversation pages held for an undetected format with their grammar counts and the total; another truncation kind and another pipeline are not listed.
    const src = 'smoke-p6-g2-ambiguous';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const before = await engine.listAmbiguousExtractionInputs();
      const mk = (slug: string) => engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'conversation.' }, { sourceId: src });
      const held = await mk('smoke/p6-g2/ambiguous');
      const other = await mk('smoke/p6-g2/other-kind');
      await engine.executeRaw(`INSERT INTO page_extraction_state(page_id, pipeline, pipeline_version, input_truncated) VALUES
        ($1, 'conversation_facts', 1, '{"kind":"detection_ambiguous","grammars":{"smoke-p6-g2":2}}'::jsonb),
        ($2, 'conversation_facts', 1, '{"kind":"grammar_chosen"}'::jsonb),
        ($2, 'extract_atoms', 1, '{"kind":"detection_ambiguous"}'::jsonb)`, [held.id, other.id]);
      const rows = await engine.listAmbiguousExtractionInputs();
      expect(rows).toHaveLength(before.length + 1);
      expect(rows.find((r) => r.page === `${src}:smoke/p6-g2/ambiguous`)).toMatchObject({ grammars: { 'smoke-p6-g2': 2 }, total: before.length + 1 });
      expect(rows.some((r) => r.page === `${src}:smoke/p6-g2/other-kind`)).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listAmbiguousExtractionInputs

// smoke: listExtractionInputReceipts
  listExtractionInputReceipts: async () => {
    // Groups the receipts of partly read extraction inputs by pipeline and kind with their pages and samples; the ambiguous-format and grammar-chosen kinds are not receipts.
    const src = 'smoke-p6-g2-receipts';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const mk = (slug: string) => engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'receipt.' }, { sourceId: src });
      const a = await mk('smoke/p6-g2/receipt-a');
      const b = await mk('smoke/p6-g2/receipt-b');
      await engine.executeRaw(`INSERT INTO page_extraction_state(page_id, pipeline, pipeline_version, input_truncated) VALUES
        ($1, 'extract_atoms', 1, '{"kind":"smoke_p6_g2_cut"}'::jsonb),
        ($2, 'extract_atoms', 1, '{"kind":"smoke_p6_g2_cut"}'::jsonb),
        ($2, 'conversation_facts', 1, '{"kind":"grammar_chosen"}'::jsonb)`, [a.id, b.id]);
      const rows = await engine.listExtractionInputReceipts();
      const mine = rows.filter((r) => r.kind.startsWith('smoke_p6_g2'));
      expect(mine).toHaveLength(1);
      expect(mine[0]).toMatchObject({ pipeline: 'extract_atoms', kind: 'smoke_p6_g2_cut', pages: 2 });
      expect([...mine[0]!.samples].sort()).toEqual([`${src}:smoke/p6-g2/receipt-a`, `${src}:smoke/p6-g2/receipt-b`]);
      expect(rows.some((r) => r.kind === 'grammar_chosen')).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listExtractionInputReceipts

// smoke: listUnpricedDerivationModels
  listUnpricedDerivationModels: async () => {
    // Lists the models whose derivation receipts say they had no price, with their pipelines, page count and sample pages; a priced receipt is left out.
    const src = 'smoke-p6-g2-unpriced';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const page = await engine.putPage('smoke/p6-g2/unpriced', { type: 'note', title: 'Unpriced', compiled_truth: 'unpriced.' }, { sourceId: src });
      await engine.executeRaw(`INSERT INTO page_segment_derivations(page_id, pipeline, occurrence_id, pipeline_version, segment_sha256, context_hash, state, receipt) VALUES
        ($1, 'synopsis', 1, 1, decode(repeat('00', 32), 'hex'), decode(repeat('00', 32), 'hex'), 'done', '{"kind":"unpriced_model","model":"smoke-p6-g2-model"}'::jsonb),
        ($1, 'links', 1, 1, decode(repeat('00', 32), 'hex'), decode(repeat('00', 32), 'hex'), 'done', '{"kind":"priced","model":"smoke-p6-g2-priced"}'::jsonb)`, [page.id]);
      const rows = (await engine.listUnpricedDerivationModels()).filter((r) => r.model.startsWith('smoke-p6-g2'));
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ model: 'smoke-p6-g2-model', pipelines: ['synopsis'], pages: 1, samples: [`${src}:smoke/p6-g2/unpriced`] });
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listUnpricedDerivationModels

// smoke: listRestorableAtomRetirements
  listRestorableAtomRetirements: async () => {
    // Lists a source's restorable re-extraction retirements with their origin count, dates and the end of the purge hold; an unknown source and an atom retired by another writer are not listed.
    const src = 'smoke-p6-g2-retirements';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const mk = async (slug: string, retiredBy: string) => {
        const page = await engine.putPage(slug, { type: 'atom', title: slug, compiled_truth: 'retired atom.' }, { sourceId: src });
        await engine.executeRaw(`UPDATE pages SET deleted_at = '2021-01-01T00:00:00Z', frontmatter = $2::text::jsonb WHERE id = $1`, [page.id, JSON.stringify({
          retired_by: retiredBy, source_path: `smoke/p6-g2/${slug.split('/').pop()}.md`, source_hash: 'smoke-p6-g2-hash', retired_at: '2021-01-01T00:00:00Z',
        })]);
      };
      await mk('smoke/p6-g2/retired-atom', 'managed-reextract');
      await mk('smoke/p6-g2/other-writer', 'extract-atoms');
      expect(await engine.listRestorableAtomRetirements([src])).toEqual([
        { source_id: src, count: 1, origins: 1, oldest: '2021-01-01T00:00:00Z', newest: '2021-01-01T00:00:00Z', hold_until: '2021-01-31T00:00:00Z' },
      ]);
      expect(await engine.listRestorableAtomRetirements(['smoke-p6-g2-no-such-source'])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listRestorableAtomRetirements

// smoke: countLedgerCoveredAtomRetirements
  countLedgerCoveredAtomRetirements: async () => {
    // Counts a source's restorable retirements that a live generation's ledger also records; with no ledger entry the count is 0.
    const src = 'smoke-p6-g2-ledger-covered';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const page = await engine.putPage('smoke/p6-g2/ledger-atom', { type: 'atom', title: 'Ledger', compiled_truth: 'retired atom.' }, { sourceId: src });
      await engine.executeRaw(`UPDATE pages SET deleted_at = '2021-01-01T00:00:00Z', frontmatter = $2::text::jsonb WHERE id = $1`, [page.id, JSON.stringify({
        retired_by: 'managed-reextract', source_path: 'smoke/p6-g2/ledger.md', source_hash: 'smoke-p6-g2-hash', retired_at: '2021-01-01T00:00:00Z',
      })]);
      expect(await engine.countLedgerCoveredAtomRetirements([src])).toBe(0);
      const [gen] = await engine.executeRaw<{ id: string }>(
        `INSERT INTO derived_generations(source_id, kind, owner_key, generation, state, operation_id, item_set_hash) VALUES ($1, 'atom', 'smoke-p6-g2-owner', 1, 'live', 'smoke-p6-g2-op', 'smoke-p6-g2-set') RETURNING id::text AS id`, [src]);
      await engine.executeRaw(`INSERT INTO derived_generation_items(generation_id, item_key, identity_hash, action) VALUES ($1::bigint, 'smoke/p6-g2/ledger-atom', 'smoke-p6-g2-id', 'retired')`, [gen!.id]);
      expect(await engine.countLedgerCoveredAtomRetirements([src])).toBe(1);
      expect(await engine.countLedgerCoveredAtomRetirements(['smoke-p6-g2-no-such-source'])).toBe(0);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: countLedgerCoveredAtomRetirements

// smoke: listLiveGenerationRetirements
  listLiveGenerationRetirements: async () => {
    // Lists live generations that retired items within the restore window, by source and kind; an older generation, a held one and an unknown source are left out.
    const src = 'smoke-p6-g2-gen-retire';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const gen = async (owner: string, state: string, daysOld: number) => {
        const [row] = await engine.executeRaw<{ id: string }>(
          `INSERT INTO derived_generations(source_id, kind, owner_key, generation, state, operation_id, item_set_hash, created_at)
             VALUES ($1, 'atom', $2, 1, $3, 'smoke-p6-g2-op', 'smoke-p6-g2-set', now() - ($4 || ' days')::interval) RETURNING id::text AS id`, [src, owner, state, String(daysOld)]);
        await engine.executeRaw(`INSERT INTO derived_generation_items(generation_id, item_key, identity_hash, action) VALUES ($1::bigint, $2, 'smoke-p6-g2-id', 'retired')`, [row!.id, `smoke/p6-g2/${owner}`]);
      };
      await gen('recent-live', 'live', 3);
      await gen('old-live', 'live', 40);
      await gen('recent-held', 'held', 3);
      const rows = await engine.listLiveGenerationRetirements([src], 7);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ source_id: src, kind: 'atom', keys: 1, items: 1 });
      expect(typeof rows[0]!.oldest).toBe('string');
      expect(await engine.listLiveGenerationRetirements([src], 1)).toEqual([]);
      expect((await engine.listLiveGenerationRetirements([src], 60))[0]).toMatchObject({ keys: 2, items: 2 });
      expect(await engine.listLiveGenerationRetirements(['smoke-p6-g2-no-such-source'], 60)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listLiveGenerationRetirements

// smoke: listHeldGenerations
  listHeldGenerations: async () => {
    // Groups the held derived generations of the named sources by kind and reason; a live generation and an unknown source are left out.
    const src = 'smoke-p6-g2-held-gens';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const gen = (owner: string, state: string, reason: string | null) => engine.executeRaw(
        `INSERT INTO derived_generations(source_id, kind, owner_key, generation, state, operation_id, item_set_hash, held_reason)
           VALUES ($1, 'atom', $2, 1, $3, 'smoke-p6-g2-op', 'smoke-p6-g2-set', $4)`, [src, owner, state, reason]);
      await gen('held-a', 'held', 'shrunk');
      await gen('held-b', 'held', 'shrunk');
      await gen('held-c', 'held', 'oversize');
      await gen('live-d', 'live', null);
      const rows = await engine.listHeldGenerations([src]);
      expect(rows.map((r) => ({ source_id: r.source_id, kind: r.kind, held_reason: r.held_reason, count: Number(r.count) }))).toEqual([
        { source_id: src, kind: 'atom', held_reason: 'oversize', count: 1 },
        { source_id: src, kind: 'atom', held_reason: 'shrunk', count: 2 },
      ]);
      expect(typeof rows[0]!.oldest).toBe('string');
      expect(await engine.listHeldGenerations(['smoke-p6-g2-no-such-source'])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listHeldGenerations

// smoke: listOrphanGenerationCandidates
  listOrphanGenerationCandidates: async () => {
    // Lists pages a pending activation's create member wrote that no live generation owns, narrowed by kind; an activation that happened and an unknown source list nothing.
    const src = 'smoke-p6-g2-orphans';
    const activation = '00000000-0000-4000-8000-00000000b2a1';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      await engine.putPage('smoke/p6-g2/orphan-page', { type: 'note', title: 'Orphan', compiled_truth: 'orphan.' }, { sourceId: src });
      await engine.executeRaw(
        `INSERT INTO derived_generation_activations(id, source_id, kind, owner_key, expected_generation, item_set_hash, state, members)
           VALUES ($1, $2, 'atom', 'smoke-p6-g2-owner', 0, 'smoke-p6-g2-set', 'pending',
                   '[{"action":"create","slug":"smoke/p6-g2/orphan-page"},{"action":"create","slug":"smoke/p6-g2/never-written"}]'::jsonb)`, [activation, src]);
      const rows = await engine.listOrphanGenerationCandidates([src], null);
      expect(rows.map((r) => ({ source_id: r.source_id, kind: r.kind, owner_key: r.owner_key, activation_id: r.activation_id, slug: r.slug })))
        .toEqual([{ source_id: src, kind: 'atom', owner_key: 'smoke-p6-g2-owner', activation_id: activation, slug: 'smoke/p6-g2/orphan-page' }]);
      expect(await engine.listOrphanGenerationCandidates([src], 'atom')).toHaveLength(1);
      expect(await engine.listOrphanGenerationCandidates([src], 'smoke-p6-g2-other-kind')).toEqual([]);
      expect(await engine.listOrphanGenerationCandidates(['smoke-p6-g2-no-such-source'], null)).toEqual([]);
      await engine.executeRaw(`UPDATE derived_generation_activations SET state = 'activated' WHERE id = $1`, [activation]);
      expect(await engine.listOrphanGenerationCandidates([src], null)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listOrphanGenerationCandidates

// smoke: readExtractRollup7d
  readExtractRollup7d: async () => {
    // Sums the last 7 UTC days of the extract rollup per kind with the age of the last halt; the expected-limit column reads 0 for a brain without it, and a day outside the window is left out.
    const mine = (rows: Awaited<ReturnType<typeof engine.readExtractRollup7d>>) => rows.filter((r) => r.kind.startsWith('smoke-p6-g2'));
    try {
      await engine.executeRaw(
        `INSERT INTO extract_rollup_7d(kind, source_id, day, cost_usd, halt_count, eval_fail_count, eval_pass_count, round_completed_count, expected_limit_count)
           VALUES ('smoke-p6-g2-kind', 'smoke-p6-g2-a', (now() AT TIME ZONE 'UTC')::date - 2, 0.5, 2, 1, 3, 4, 7),
                  ('smoke-p6-g2-kind', 'smoke-p6-g2-b', (now() AT TIME ZONE 'UTC')::date - 1, 0.25, 0, 0, 1, 1, 1),
                  ('smoke-p6-g2-old-kind', 'smoke-p6-g2-a', (now() AT TIME ZONE 'UTC')::date - 30, 9, 9, 9, 9, 9, 9)`);
      const rows = mine(await engine.readExtractRollup7d(true));
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ kind: 'smoke-p6-g2-kind' });
      expect(Number(rows[0]!.cost_7d_usd)).toBeCloseTo(0.75);
      expect([rows[0]!.halt_count, rows[0]!.eval_fail_count, rows[0]!.eval_pass_count, rows[0]!.round_completed_count, rows[0]!.expected_limit_count].map(Number)).toEqual([2, 1, 4, 5, 8]);
      expect(Number(rows[0]!.last_halt_age_days)).toBe(2);
      expect(Number(mine(await engine.readExtractRollup7d(false))[0]!.expected_limit_count)).toBe(0);
    } finally {
      await engine.executeRaw(`DELETE FROM extract_rollup_7d WHERE kind LIKE 'smoke-p6-g2%'`);
    }
  },
// end smoke: readExtractRollup7d

// smoke: listRecordedHaltReasons7d
  listRecordedHaltReasons7d: async () => {
    // Sums the recorded halt reasons of the last 7 UTC days per kind and reason; a reason older than the window is left out.
    try {
      await engine.executeRaw(
        `INSERT INTO extract_rollup_7d(kind, source_id, day, halt_reasons) VALUES
           ('smoke-p6-g2-kind', 'smoke-p6-g2-a', (now() AT TIME ZONE 'UTC')::date - 1, '{"budget":2,"valve":1}'::jsonb),
           ('smoke-p6-g2-kind', 'smoke-p6-g2-b', (now() AT TIME ZONE 'UTC')::date - 3, '{"budget":3}'::jsonb),
           ('smoke-p6-g2-kind', 'smoke-p6-g2-c', (now() AT TIME ZONE 'UTC')::date - 30, '{"stale":5}'::jsonb)`);
      const rows = (await engine.listRecordedHaltReasons7d()).filter((r) => r.kind.startsWith('smoke-p6-g2'));
      expect(rows.map((r) => ({ kind: r.kind, reason: r.reason, n: Number(r.n) })).sort((a, b) => a.reason.localeCompare(b.reason)))
        .toEqual([{ kind: 'smoke-p6-g2-kind', reason: 'budget', n: 5 }, { kind: 'smoke-p6-g2-kind', reason: 'valve', n: 1 }]);
    } finally {
      await engine.executeRaw(`DELETE FROM extract_rollup_7d WHERE kind LIKE 'smoke-p6-g2%'`);
    }
  },
// end smoke: listRecordedHaltReasons7d

// smoke: listBodyRecheckGroups
  listBodyRecheckGroups: async () => {
    // Groups the drifted atoms of live inline pages by page and source hash when the hash names no live page of their source; a managed atom a run reused at the page's current content is not drift.
    const src = 'smoke-p6-g2-recheck-groups';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const origin = await engine.putPage('smoke/p6-g2/recheck-origin', { type: 'note', title: 'Origin', compiled_truth: 'origin.' }, { sourceId: src });
      await engine.executeRaw(`UPDATE pages SET content_hash = 'smoke-p6-g2-content-hash' WHERE id = $1`, [origin.id]);
      const atom = await engine.putPage('smoke/p6-g2/recheck-atom', { type: 'atom', title: 'Atom', compiled_truth: 'atom.' }, { sourceId: src });
      const setFrontmatter = (managed: boolean) => engine.executeRaw(`UPDATE pages SET frontmatter = $2::text::jsonb WHERE id = $1`, [atom.id, JSON.stringify(
        { source_hash: '0123456789abcdef', source_slug: 'smoke/p6-g2/recheck-origin', ...(managed ? { managed_extraction: 'true' } : {}) })]);
      await setFrontmatter(false);
      expect(await engine.listBodyRecheckGroups()).toEqual([{ page_id: origin.id, sh: '0123456789abcdef', n: 1 }]);
      // A reused-at-current-content checkpoint spares only a managed atom.
      await engine.executeRaw(
        `INSERT INTO op_checkpoints(op, fingerprint, completed_keys, updated_at)
           SELECT 'managed-atoms', 'smoke-p6-g2-recheck', jsonb_build_array(jsonb_build_object('sourceId', s.id, 'incarnation', s.incarnation::text, 'kind', 'page',
                    'pageId', $2::int, 'contentHash', 'smoke-p6-g2-content-hash', 'atomsContentHash', '0123456789abcdef0000')), now()
             FROM sources s WHERE s.id = $1`, [src, origin.id]);
      expect(await engine.listBodyRecheckGroups()).toEqual([{ page_id: origin.id, sh: '0123456789abcdef', n: 1 }]);
      await setFrontmatter(true);
      expect(await engine.listBodyRecheckGroups()).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = 'managed-atoms' AND fingerprint = 'smoke-p6-g2-recheck'`);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listBodyRecheckGroups

// smoke: countReusedManagedAtoms
  countReusedManagedAtoms: async () => {
    // Counts the drifted managed atoms whose page a run last completed with atoms it reused; an unmanaged atom and a page with no such checkpoint are not counted.
    const src = 'smoke-p6-g2-reused-atoms';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const before = await engine.countReusedManagedAtoms();
      const origin = await engine.putPage('smoke/p6-g2/reused-origin', { type: 'note', title: 'Origin', compiled_truth: 'origin.' }, { sourceId: src });
      await engine.executeRaw(`UPDATE pages SET content_hash = 'smoke-p6-g2-content-hash' WHERE id = $1`, [origin.id]);
      const atom = await engine.putPage('smoke/p6-g2/reused-atom', { type: 'atom', title: 'Atom', compiled_truth: 'atom.' }, { sourceId: src });
      const setFrontmatter = (managed: boolean) => engine.executeRaw(`UPDATE pages SET frontmatter = $2::text::jsonb WHERE id = $1`, [atom.id, JSON.stringify(
        { source_hash: '0123456789abcdef', source_slug: 'smoke/p6-g2/reused-origin', ...(managed ? { managed_extraction: 'true' } : {}) })]);
      await setFrontmatter(true);
      expect(await engine.countReusedManagedAtoms()).toBe(before);
      await engine.executeRaw(
        `INSERT INTO op_checkpoints(op, fingerprint, completed_keys, updated_at)
           SELECT 'managed-atoms', 'smoke-p6-g2-reused', jsonb_build_array(jsonb_build_object('sourceId', s.id, 'incarnation', s.incarnation::text, 'kind', 'page',
                    'pageId', $2::int, 'contentHash', 'smoke-p6-g2-content-hash', 'atomsContentHash', '0123456789abcdef0000')), now()
             FROM sources s WHERE s.id = $1`, [src, origin.id]);
      expect(await engine.countReusedManagedAtoms()).toBe(before + 1);
      await setFrontmatter(false);
      expect(await engine.countReusedManagedAtoms()).toBe(before);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = 'managed-atoms' AND fingerprint = 'smoke-p6-g2-reused'`);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: countReusedManagedAtoms

// smoke: readBodyRecheckPage
  readBodyRecheckPage: async () => {
    // Reads a page's body storage and body columns by id, null for an unknown id, and null body columns for a segmented page.
    const src = 'smoke-p6-g2-recheck-page';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const page = await engine.putPage('smoke/p6-g2/recheck-page', { type: 'note', title: 'Page', compiled_truth: 'recheck body.' }, { sourceId: src });
      expect(await engine.readBodyRecheckPage(page.id)).toEqual({ body_storage: 'inline', compiled_truth: 'recheck body.', timeline: '' });
      expect(await engine.readBodyRecheckPage(987_654_321)).toBeNull();
      await engine.executeRaw(`UPDATE pages SET body_storage = 'segmented', compiled_truth = NULL, timeline = NULL, body_bytes = 13 WHERE id = $1`, [page.id]);
      expect(await engine.readBodyRecheckPage(page.id)).toEqual({ body_storage: 'segmented', compiled_truth: null, timeline: null });
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: readBodyRecheckPage

// smoke: listBodyRecheckVersions
  listBodyRecheckVersions: async () => {
    // Lists a page's inline versions that hold a body, newest first; a segmented version, a page with no versions and an unknown page list nothing.
    const src = 'smoke-p6-g2-recheck-versions';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const page = await engine.putPage('smoke/p6-g2/recheck-versions', { type: 'note', title: 'Versions', compiled_truth: 'now.' }, { sourceId: src });
      await engine.executeRaw(`DELETE FROM page_versions WHERE page_id = $1`, [page.id]);
      expect(await engine.listBodyRecheckVersions(page.id)).toEqual([]);
      await engine.executeRaw(
        `INSERT INTO page_versions(page_id, compiled_truth, timeline, title, type, frontmatter) VALUES ($1, 'version one', 't1', 'Title One', 'note', '{"v":1}'::jsonb)`, [page.id]);
      await engine.executeRaw(
        `INSERT INTO page_versions(page_id, compiled_truth, timeline, title, type, frontmatter) VALUES ($1, 'version two', 't2', 'Title Two', 'note', '{"v":2}'::jsonb)`, [page.id]);
      await engine.executeRaw(
        `INSERT INTO page_versions(page_id, compiled_truth, timeline, title, type, body_storage, body_generation) VALUES ($1, NULL, NULL, 'Segmented', 'note', 'segmented', 1)`, [page.id]);
      const rows = await engine.listBodyRecheckVersions(page.id);
      expect(rows.map((r) => ({ compiled_truth: r.compiled_truth, timeline: r.timeline, title: r.title, type: r.type, frontmatter: r.frontmatter }))).toEqual([
        { compiled_truth: 'version two', timeline: 't2', title: 'Title Two', type: 'note', frontmatter: { v: 2 } },
        { compiled_truth: 'version one', timeline: 't1', title: 'Title One', type: 'note', frontmatter: { v: 1 } },
      ]);
      expect(await engine.listBodyRecheckVersions(987_654_321)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listBodyRecheckVersions

// smoke: countIdentityDowngradeCarry
  countIdentityDowngradeCarry: async () => {
    // Counts what an old page carries: the source's facts about its slug, the links from or to its id and the source's aliases of its slug; a page with none carries 0 of each.
    const src = 'smoke-p6-g2-carry';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const old = await engine.putPage('smoke/p6-g2/carry-old', { type: 'note', title: 'Old', compiled_truth: 'old.' }, { sourceId: src });
      const peer = await engine.putPage('smoke/p6-g2/carry-peer', { type: 'note', title: 'Peer', compiled_truth: 'peer.' }, { sourceId: src });
      expect(await engine.countIdentityDowngradeCarry(src, 'smoke/p6-g2/carry-old', old.id)).toEqual({ facts: 0, links: 0, aliases: 0 });
      await engine.insertFact({ fact: 'smoke-p6-g2 carry fact', source: 'smoke-p6-g2', entity_slug: 'smoke/p6-g2/carry-old', embedding: unitEmbedding() }, { source_id: src });
      await engine.insertFact({ fact: 'smoke-p6-g2 carry other entity', source: 'smoke-p6-g2', entity_slug: 'smoke/p6-g2/carry-peer', embedding: unitEmbedding() }, { source_id: src });
      await engine.executeRaw(`INSERT INTO links(from_page_id, to_page_id) VALUES ($1, $2), ($2, $1)`, [old.id, peer.id]);
      await engine.executeRaw(`INSERT INTO page_aliases(source_id, alias_norm, slug) VALUES ($1, 'smoke-p6-g2-carry-alias', 'smoke/p6-g2/carry-old')`, [src]);
      const carry = await engine.countIdentityDowngradeCarry(src, 'smoke/p6-g2/carry-old', old.id);
      expect({ facts: Number(carry.facts), links: Number(carry.links), aliases: Number(carry.aliases) }).toEqual({ facts: 1, links: 2, aliases: 1 });
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: countIdentityDowngradeCarry

// smoke: listFreshnessTargets
  listFreshnessTargets: async () => {
    // Lists a worktree's committed import targets from the last window hours, newest receipt first, at least one and at most the limit; working-tree imports, other kinds and receipts outside the window are left out.
    const src = 'smoke-p6-g2-freshness';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    const [worktree] = await engine.executeRaw<{ id: string }>(`INSERT INTO persistence_worktrees DEFAULT VALUES RETURNING id::text AS id`);
    try {
      const [inc] = await engine.executeRaw<{ incarnation: string }>(`SELECT incarnation::text AS incarnation FROM sources WHERE id = $1`, [src]);
      const receipt = (target: string, intent: Record<string, unknown>, hoursAgo: number) => engine.executeRaw(
        `INSERT INTO persistence_requests(principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, worktree_id, digest, intent, authority,
            intent_bytes, terminal_reservation, state, completed_at)
           VALUES ('local_cli', 'smoke-p6-g2', gen_random_uuid(), 'put', $1, $2::uuid, $3, $4::uuid, 'smoke-p6-g2-digest', $5::text::jsonb, '{}'::jsonb, 1, 1, 'committed',
                   now() - ($6 || ' hours')::interval)`,
        [src, inc!.incarnation, `smoke/p6-g2/${target}`, worktree!.id, JSON.stringify(intent), String(hoursAgo)]);
      await receipt('r1', { kind: 'managed_sync_import', target: 'commit-old', from: 'base' }, 5);
      await receipt('r2', { kind: 'managed_sync_import', target: 'commit-new', from: 'base' }, 1);
      await receipt('r3', { kind: 'managed_sync_import', target: 'commit-outside-window', from: 'base' }, 100);
      await receipt('r4', { kind: 'managed_sync_import', target: 'commit-working', from: 'base', working: 'true' }, 1);
      await receipt('r5', { kind: 'managed_sync_other', target: 'commit-other-kind', from: 'base' }, 1);
      await receipt('r6', { kind: 'managed_sync_import', target: 'commit-no-from' }, 1);
      expect(await engine.listFreshnessTargets(worktree!.id, inc!.incarnation, 24, 10)).toEqual(['commit-new', 'commit-old']);
      expect(await engine.listFreshnessTargets(worktree!.id, inc!.incarnation, 24, 1)).toEqual(['commit-new']);
      // A limit below 1 still yields one target.
      expect(await engine.listFreshnessTargets(worktree!.id, inc!.incarnation, 24, 0)).toEqual(['commit-new']);
      expect(await engine.listFreshnessTargets(worktree!.id, inc!.incarnation, 200, 10)).toHaveLength(3);
      expect(await engine.listFreshnessTargets('00000000-0000-4000-8000-00000000b2f1', inc!.incarnation, 24, 10)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_requests WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM persistence_worktrees WHERE id = $1::uuid`, [worktree!.id]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listFreshnessTargets

// smoke: readIdentityDowngradeOldPage
  readIdentityDowngradeOldPage: async () => {
    // Reads the most recently soft-deleted page of the source that recorded the path (or recording none, sits at the slug); a live page, another source and an unknown path read null.
    const src = 'smoke-p6-g2-old-page';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const mk = async (slug: string, path: string | null, deletedAt: string | null) => {
        const page = await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'old page.' }, { sourceId: src });
        await engine.executeRaw(`UPDATE pages SET source_path = $2, deleted_at = $3::timestamptz WHERE id = $1`, [page.id, path, deletedAt]);
        return page;
      };
      const older = await mk('smoke/p6-g2/old-a', 'smoke/p6-g2/moved.md', '2022-03-01T12:00:00Z');
      const newer = await mk('smoke/p6-g2/old-b', 'smoke/p6-g2/moved.md', '2022-03-02T12:00:00Z');
      await mk('smoke/p6-g2/old-live', 'smoke/p6-g2/live.md', null);
      const bySlug = await mk('smoke/p6-g2/old-no-path', null, '2022-03-03T12:00:00Z');
      const hit = await engine.readIdentityDowngradeOldPage(src, 'smoke/p6-g2/moved.md', 'smoke/p6-g2/unrelated');
      expect(hit).toMatchObject({ id: newer.id, slug: 'smoke/p6-g2/old-b' });
      expect(hit!.id).not.toBe(older.id);
      expect(hit!.deleted_at.startsWith('2022-03-02')).toBe(true);
      expect(await engine.readIdentityDowngradeOldPage(src, 'smoke/p6-g2/other.md', 'smoke/p6-g2/old-no-path')).toMatchObject({ id: bySlug.id, slug: 'smoke/p6-g2/old-no-path' });
      expect(await engine.readIdentityDowngradeOldPage(src, 'smoke/p6-g2/live.md', 'smoke/p6-g2/old-live')).toBeNull();
      expect(await engine.readIdentityDowngradeOldPage('smoke-p6-g2-no-such-source', 'smoke/p6-g2/moved.md', 'smoke/p6-g2/old-b')).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: readIdentityDowngradeOldPage

// smoke: readIdentityRemedySide
  readIdentityRemedySide: async () => {
    // Reads one page of the source by id or by slug with its revision and a deleted flag, soft-deleted pages included; another source and an unknown key read null.
    const src = 'smoke-p6-g2-remedy-side';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const live = await engine.putPage('smoke/p6-g2/side-live', { type: 'note', title: 'Live', compiled_truth: 'live.' }, { sourceId: src });
      const gone = await engine.putPage('smoke/p6-g2/side-gone', { type: 'note', title: 'Gone', compiled_truth: 'gone.' }, { sourceId: src });
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE id = $1`, [gone.id]);
      const byId = await engine.readIdentityRemedySide(src, { pageId: live.id });
      expect(byId).toMatchObject({ id: live.id, slug: 'smoke/p6-g2/side-live', deleted: false });
      expect(byId!.revision).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-/);
      expect(await engine.readIdentityRemedySide(src, { slug: 'smoke/p6-g2/side-live' })).toEqual(byId);
      expect(await engine.readIdentityRemedySide(src, { slug: 'smoke/p6-g2/side-gone' })).toMatchObject({ id: gone.id, deleted: true });
      expect(await engine.readIdentityRemedySide(src, { pageId: 987_654_321 })).toBeNull();
      expect(await engine.readIdentityRemedySide('smoke-p6-g2-no-such-source', { pageId: live.id })).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: readIdentityRemedySide

// smoke: countWaitingJobs
  countWaitingJobs: async () => {
    // Counts the waiting jobs, and with the flag set leaves out the facts-absorb ones; an active job is never counted.
    try {
      const all = await engine.countWaitingJobs(false);
      const workers = await engine.countWaitingJobs(true);
      await engine.executeRaw(
        `INSERT INTO minion_jobs(name, queue, status, submission_authority) VALUES
           ('smoke-p6-g2-job', 'smoke-p6-g2-queue', 'waiting', '{}'::jsonb), ('smoke-p6-g2-job', 'smoke-p6-g2-queue', 'waiting', '{}'::jsonb),
           ('facts-absorb', 'smoke-p6-g2-queue', 'waiting', '{}'::jsonb), ('smoke-p6-g2-job', 'smoke-p6-g2-queue', 'active', '{}'::jsonb)`);
      expect(await engine.countWaitingJobs(false)).toBe(all + 3);
      expect(await engine.countWaitingJobs(true)).toBe(workers + 2);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = 'smoke-p6-g2-queue'`);
    }
  },
// end smoke: countWaitingJobs

// smoke: listAliasTargets
  listAliasTargets: async () => {
    // Lists the alias targets of the named sources whose page is missing or soft-deleted with their row counts by source then slug; a live page's target and another source are not listed.
    const src = 'smoke-p6-g2-alias-targets';
    const other = 'smoke-p6-g2-alias-targets-other';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
    try {
      await engine.putPage('smoke/p6-g2/alias-live', { type: 'note', title: 'Live', compiled_truth: 'live.' }, { sourceId: src });
      const deleted = await engine.putPage('smoke/p6-g2/alias-deleted', { type: 'note', title: 'Deleted', compiled_truth: 'deleted.' }, { sourceId: src });
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE id = $1`, [deleted.id]);
      await engine.executeRaw(
        `INSERT INTO page_aliases(source_id, alias_norm, slug) VALUES
           ($1, 'smoke-p6-g2-a1', 'smoke/p6-g2/alias-live'), ($1, 'smoke-p6-g2-a2', 'smoke/p6-g2/alias-deleted'),
           ($1, 'smoke-p6-g2-a3', 'smoke/p6-g2/alias-missing'), ($1, 'smoke-p6-g2-a4', 'smoke/p6-g2/alias-missing'), ($2, 'smoke-p6-g2-a5', 'smoke/p6-g2/alias-elsewhere')`, [src, other]);
      await engine.executeRaw(
        `INSERT INTO slug_aliases(source_id, alias_slug, canonical_slug) VALUES ($1, 'smoke/p6-g2/old-name', 'smoke/p6-g2/alias-missing')`, [src]);
      expect(await engine.listAliasTargets([src])).toEqual([
        { source_id: src, slug: 'smoke/p6-g2/alias-deleted', page: 'soft_deleted', page_aliases: 1, slug_redirects: 0 },
        { source_id: src, slug: 'smoke/p6-g2/alias-missing', page: 'missing', page_aliases: 2, slug_redirects: 1 },
      ]);
      expect((await engine.listAliasTargets([src, other])).map((t) => t.source_id)).toEqual([src, src, other]);
      expect(await engine.listAliasTargets(['smoke-p6-g2-no-such-source'])).toEqual([]);
      expect((await engine.listAliasTargets(null)).filter((t) => t.source_id.startsWith('smoke-p6-g2-alias-targets'))).toHaveLength(3);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = ANY($1::text[])`, [[src, other]]);
    }
  },
// end smoke: listAliasTargets

// smoke: deleteOrphanedAliases
  deleteOrphanedAliases: async () => {
    // Deletes every alias row and redirect that resolves to a slug with no page row and answers how many went; a soft-deleted page keeps its rows and a redirect named by its alias_slug is never touched.
    const src = 'smoke-p6-g2-alias-delete';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const deleted = await engine.putPage('smoke/p6-g2/alias-soft', { type: 'note', title: 'Soft', compiled_truth: 'soft.' }, { sourceId: src });
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE id = $1`, [deleted.id]);
      await engine.executeRaw(
        `INSERT INTO page_aliases(source_id, alias_norm, slug) VALUES
           ($1, 'smoke-p6-g2-d1', 'smoke/p6-g2/alias-soft'), ($1, 'smoke-p6-g2-d2', 'smoke/p6-g2/alias-gone'), ($1, 'smoke-p6-g2-d3', 'smoke/p6-g2/alias-gone')`, [src]);
      await engine.executeRaw(
        `INSERT INTO slug_aliases(source_id, alias_slug, canonical_slug) VALUES
           ($1, 'smoke/p6-g2/older-name', 'smoke/p6-g2/alias-gone'), ($1, 'smoke/p6-g2/alias-gone', 'smoke/p6-g2/newer-home')`, [src]);
      const count = async (table: string) => Number((await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE source_id = $1`, [src]))[0]!.n);
      // A page row, even soft-deleted, keeps its rows.
      expect(await engine.deleteOrphanedAliases(src, 'smoke/p6-g2/alias-soft')).toBe(0);
      expect(await count('page_aliases')).toBe(3);
      expect(await engine.deleteOrphanedAliases(src, 'smoke/p6-g2/alias-gone')).toBe(3);
      expect(await count('page_aliases')).toBe(1);
      expect(await count('slug_aliases')).toBe(1);
      expect((await engine.executeRaw<{ canonical_slug: string }>(`SELECT canonical_slug FROM slug_aliases WHERE source_id = $1`, [src]))[0]!.canonical_slug).toBe('smoke/p6-g2/newer-home');
      expect(await engine.deleteOrphanedAliases(src, 'smoke/p6-g2/alias-gone')).toBe(0);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: deleteOrphanedAliases

// smoke: hasSegmentedHistory
  hasSegmentedHistory: async () => {
    // Answers whether the page or one of its versions is stored in segments: false for an inline page and for an unknown id, true for a segmented page or a segmented version.
    const src = 'smoke-p6-g2-segmented-history';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const page = await engine.putPage('smoke/p6-g2/seg-history', { type: 'note', title: 'History', compiled_truth: 'history.' }, { sourceId: src });
      expect(await engine.hasSegmentedHistory(page.id)).toBe(false);
      expect(await engine.hasSegmentedHistory(987_654_321)).toBe(false);
      await engine.executeRaw(
        `INSERT INTO page_versions(page_id, compiled_truth, timeline, title, type, body_storage, body_generation) VALUES ($1, NULL, NULL, 'Segmented', 'note', 'segmented', 1)`, [page.id]);
      expect(await engine.hasSegmentedHistory(page.id)).toBe(true);
      await engine.executeRaw(`DELETE FROM page_versions WHERE page_id = $1 AND body_storage = 'segmented'`, [page.id]);
      expect(await engine.hasSegmentedHistory(page.id)).toBe(false);
      await engine.executeRaw(`UPDATE pages SET body_storage = 'segmented', compiled_truth = NULL, timeline = NULL, body_bytes = 8 WHERE id = $1`, [page.id]);
      expect(await engine.hasSegmentedHistory(page.id)).toBe(true);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: hasSegmentedHistory

// smoke: listLivePagesByFileName
  listLivePagesByFileName: async () => {
    // Lists at most five other live pages of the source whose recorded path is the file name or ends in /name, by slug; a longer name, a soft-deleted page, the excluded page and another source are left out.
    const src = 'smoke-p6-g2-by-file-name';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const mk = async (slug: string, path: string, deleted = false) => {
        const page = await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'file name.' }, { sourceId: src });
        await engine.executeRaw(`UPDATE pages SET source_path = $2, deleted_at = CASE WHEN $3::boolean THEN now() ELSE NULL END WHERE id = $1`, [page.id, path, deleted]);
        return page;
      };
      const self = await mk('smoke/p6-g2/fn-self', 'a/same.md');
      await mk('smoke/p6-g2/fn-bare', 'same.md');
      await mk('smoke/p6-g2/fn-nested', 'deep/er/same.md');
      await mk('smoke/p6-g2/fn-longer', 'a/notsame.md');
      await mk('smoke/p6-g2/fn-deleted', 'b/same.md', true);
      expect(await engine.listLivePagesByFileName(src, self.id, 'same.md')).toEqual([
        { slug: 'smoke/p6-g2/fn-bare', source_path: 'same.md' },
        { slug: 'smoke/p6-g2/fn-nested', source_path: 'deep/er/same.md' },
      ]);
      expect(await engine.listLivePagesByFileName('smoke-p6-g2-no-such-source', self.id, 'same.md')).toEqual([]);
      for (let i = 0; i < 6; i++) await mk(`smoke/p6-g2/fn-many-${i}`, `many${i}/lots.md`);
      expect((await engine.listLivePagesByFileName(src, self.id, 'lots.md')).map((r) => r.slug))
        .toEqual([0, 1, 2, 3, 4].map((i) => `smoke/p6-g2/fn-many-${i}`));
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listLivePagesByFileName

// smoke: listLivePagesBySourcePaths
  listLivePagesBySourcePaths: async () => {
    // Lists the live pages of the source (but the excluded id) whose recorded path is one of the paths, by id with their revision; a soft-deleted page, the excluded page and an empty path list list nothing.
    const src = 'smoke-p6-g2-by-source-paths';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const mk = async (slug: string, path: string, deleted = false) => {
        const page = await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'source path.' }, { sourceId: src });
        await engine.executeRaw(`UPDATE pages SET source_path = $2, deleted_at = CASE WHEN $3::boolean THEN now() ELSE NULL END WHERE id = $1`, [page.id, path, deleted]);
        return page;
      };
      const first = await mk('smoke/p6-g2/sp-first', 'sp/first.md');
      const second = await mk('smoke/p6-g2/sp-second', 'sp/second.md');
      await mk('smoke/p6-g2/sp-gone', 'sp/gone.md', true);
      const rows = await engine.listLivePagesBySourcePaths(src, second.id, ['sp/first.md', 'sp/second.md', 'sp/gone.md']);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ id: first.id, slug: 'smoke/p6-g2/sp-first', source_path: 'sp/first.md' });
      expect(rows[0]!.revision).toMatch(/^[0-9a-f]{8}-/);
      expect((await engine.listLivePagesBySourcePaths(src, 987_654_321, ['sp/second.md', 'sp/first.md'])).map((r) => r.id)).toEqual([first.id, second.id]);
      expect(await engine.listLivePagesBySourcePaths(src, second.id, [])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listLivePagesBySourcePaths

// smoke: listLivePagesSharingFrontmatterId
  listLivePagesSharingFrontmatterId: async () => {
    // Lists the slugs of the other live pages of the source that share a page's frontmatter id, by slug; a page with no id, a soft-deleted twin and another source list nothing.
    const src = 'smoke-p6-g2-sharing-id';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const mk = async (slug: string, frontmatter: Record<string, unknown>, deleted = false) => {
        const page = await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'sharing id.' }, { sourceId: src });
        await engine.executeRaw(`UPDATE pages SET frontmatter = $2::text::jsonb, deleted_at = CASE WHEN $3::boolean THEN now() ELSE NULL END WHERE id = $1`, [page.id, JSON.stringify(frontmatter), deleted]);
        return page;
      };
      const mine = await mk('smoke/p6-g2/id-mine', { id: 'smoke-p6-g2-shared-id' });
      await mk('smoke/p6-g2/id-twin-b', { id: 'smoke-p6-g2-shared-id' });
      await mk('smoke/p6-g2/id-twin-a', { id: 'smoke-p6-g2-shared-id' });
      await mk('smoke/p6-g2/id-twin-gone', { id: 'smoke-p6-g2-shared-id' }, true);
      await mk('smoke/p6-g2/id-different', { id: 'smoke-p6-g2-other-id' });
      const idless = await mk('smoke/p6-g2/id-less', {});
      expect(await engine.listLivePagesSharingFrontmatterId(src, mine.id)).toEqual(['smoke/p6-g2/id-twin-a', 'smoke/p6-g2/id-twin-b']);
      expect(await engine.listLivePagesSharingFrontmatterId(src, idless.id)).toEqual([]);
      expect(await engine.listLivePagesSharingFrontmatterId('smoke-p6-g2-no-such-source', mine.id)).toEqual([]);
      expect(await engine.listLivePagesSharingFrontmatterId(src, 987_654_321)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listLivePagesSharingFrontmatterId

// smoke: readLivePagesByIds
  readLivePagesByIds: async () => {
    // Reads the named live pages of the source with their revision and recorded path; a soft-deleted page, an unknown id, another source and an empty id list read nothing.
    const src = 'smoke-p6-g2-live-by-ids';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const live = await engine.putPage('smoke/p6-g2/ids-live', { type: 'note', title: 'Live', compiled_truth: 'live.' }, { sourceId: src });
      const gone = await engine.putPage('smoke/p6-g2/ids-gone', { type: 'note', title: 'Gone', compiled_truth: 'gone.' }, { sourceId: src });
      await engine.executeRaw(`UPDATE pages SET source_path = 'ids/live.md' WHERE id = $1`, [live.id]);
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE id = $1`, [gone.id]);
      const rows = await engine.readLivePagesByIds(src, [live.id, gone.id, 987_654_321]);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ id: live.id, slug: 'smoke/p6-g2/ids-live', source_path: 'ids/live.md' });
      expect(rows[0]!.revision).toMatch(/^[0-9a-f]{8}-/);
      expect(await engine.readLivePagesByIds('smoke-p6-g2-no-such-source', [live.id])).toEqual([]);
      expect(await engine.readLivePagesByIds(src, [])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: readLivePagesByIds

// smoke: invalidateQueryCacheRows
  invalidateQueryCacheRows: async () => {
    // Deletes one source's cached results, the unscoped ones and the federated sets that name it exactly, answering the rows deleted; with no source it deletes every row, which the smoke restores from a copy.
    const src = 'smoke-p6-g2-qcache';
    const backup = 'smoke_p6_g2_query_cache_backup';
    await engine.executeRaw(`CREATE TABLE ${backup} AS SELECT * FROM query_cache`);
    try {
      await engine.executeRaw(`DELETE FROM query_cache`);
      const put = (id: string, source: string) => engine.executeRaw(`INSERT INTO query_cache(id, query_text, source_id) VALUES ($1, 'smoke-p6-g2 query', $2)`, [id, source]);
      const seed = async () => {
        await put('smoke-p6-g2-own', src);
        await put('smoke-p6-g2-unscoped', '__unscoped__');
        await put('smoke-p6-g2-set-hit', `__set__:aaa,${src},zzz`);
        await put('smoke-p6-g2-set-prefix', `__set__:${src}-longer,zzz`);
        await put('smoke-p6-g2-elsewhere', 'smoke-p6-g2-qcache-other');
      };
      await seed();
      expect(await engine.invalidateQueryCacheRows(src)).toBe(3);
      expect((await engine.executeRaw<{ id: string }>(`SELECT id FROM query_cache ORDER BY id`)).map((r) => r.id)).toEqual(['smoke-p6-g2-elsewhere', 'smoke-p6-g2-set-prefix']);
      expect(await engine.invalidateQueryCacheRows(src)).toBe(0);
      expect(await engine.invalidateQueryCacheRows()).toBe(2);
      expect(await engine.invalidateQueryCacheRows()).toBe(0);
    } finally {
      await engine.executeRaw(`DELETE FROM query_cache`);
      await engine.executeRaw(`INSERT INTO query_cache SELECT * FROM ${backup}`);
      await engine.executeRaw(`DROP TABLE ${backup}`);
    }
  },
// end smoke: invalidateQueryCacheRows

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

// smoke: lockFactForWithdrawal
  lockFactForWithdrawal: async () => {
    // Locks the source's fact a withdrawal admits and answers its visibility, text and withdrawal subject; a world-only lock refuses a private fact, and another source and an unknown id lock nothing.
    const src = 'smoke-p6-g2-lock-fact';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const world = await engine.insertFact({ fact: 'smoke-p6-g2 lock world', visibility: 'world', source: 'smoke-p6-g2', entity_slug: 'people/smoke-p6-g2-lock', embedding: unitEmbedding() }, { source_id: src });
      const priv = await engine.insertFact({ fact: 'smoke-p6-g2 lock private', visibility: 'private', source: 'smoke-p6-g2', embedding: unitEmbedding() }, { source_id: src });
      const spec = (id: number, extra: Partial<{ sourceId: string; worldOnly: boolean; remoteFloor: boolean }> = {}) =>
        ({ id, sourceId: src, worldOnly: false, memberPage: null, remoteFloor: false, ...extra });
      const locked = await engine.lockFactForWithdrawal(spec(world.id));
      expect(locked).toMatchObject({ visibility: 'world', fact: 'smoke-p6-g2 lock world' });
      expect(typeof locked!.subject).toBe('string');
      expect(await engine.lockFactForWithdrawal(spec(priv.id))).toMatchObject({ visibility: 'private', fact: 'smoke-p6-g2 lock private' });
      expect(await engine.lockFactForWithdrawal(spec(priv.id, { worldOnly: true }))).toBeNull();
      expect(await engine.lockFactForWithdrawal(spec(world.id, { worldOnly: true }))).toMatchObject({ visibility: 'world' });
      expect(await engine.lockFactForWithdrawal(spec(world.id, { remoteFloor: true }))).toMatchObject({ fact: 'smoke-p6-g2 lock world' });
      expect(await engine.lockFactForWithdrawal(spec(world.id, { sourceId: 'smoke-p6-g2-no-such-source' }))).toBeNull();
      expect(await engine.lockFactForWithdrawal(spec(987_654_321))).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: lockFactForWithdrawal

// smoke: readPageRevisions
  readPageRevisions: async () => {
    // Reads the id, slug and knowledge revision of the named pages; an unknown id and an empty list read nothing.
    const src = 'smoke-p6-g2-page-revisions';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const a = await engine.putPage('smoke/p6-g2/rev-a', { type: 'note', title: 'A', compiled_truth: 'a.' }, { sourceId: src });
      const b = await engine.putPage('smoke/p6-g2/rev-b', { type: 'note', title: 'B', compiled_truth: 'b.' }, { sourceId: src });
      const rows = (await engine.readPageRevisions([b.id, a.id, 987_654_321])).sort((x, y) => x.id - y.id);
      expect(rows.map((r) => ({ id: r.id, slug: r.slug }))).toEqual([{ id: a.id, slug: 'smoke/p6-g2/rev-a' }, { id: b.id, slug: 'smoke/p6-g2/rev-b' }]);
      expect(rows[0]!.knowledge_revision).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-/);
      expect(rows[0]!.knowledge_revision).not.toBe(rows[1]!.knowledge_revision);
      const [stored] = await engine.executeRaw<{ revision: string }>(`SELECT knowledge_revision::text AS revision FROM pages WHERE id = $1`, [a.id]);
      expect(String(rows[0]!.knowledge_revision)).toBe(stored!.revision);
      expect(await engine.readPageRevisions([])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: readPageRevisions

// smoke: readFactsEmbeddingColumn
  readFactsEmbeddingColumn: async () => {
    // Reads the type and declared dimensions of the facts embedding column, which hold the schema's 1536-dimension vector.
    const column = await engine.readFactsEmbeddingColumn();
    expect(column).not.toBeNull();
    expect(['vector', 'halfvec']).toContain(column!.type);
    expect(Number(column!.dims)).toBe(DIM);
  },
// end smoke: readFactsEmbeddingColumn

// smoke: listNearestFacts
  listNearestFacts: async () => {
    // Lists the pool facts nearest the query vector, closest first, with similarity, at most the limit; a fact of another model or source, an expired fact and an un-embedded fact are left out.
    const src = 'smoke-p6-g2-nearest';
    const other = 'smoke-p6-g2-nearest-other';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
    try {
      const column = (await engine.readFactsEmbeddingColumn())!;
      const axis = (i: number) => { const e = new Float32Array(DIM); e[i] = 1; return e; };
      const mk = (fact: string, i: number, model: string, source = src) =>
        engine.insertFact({ fact, source: 'smoke-p6-g2', embedding: axis(i), embedding_model: model }, { source_id: source });
      const near = await mk('smoke-p6-g2 nearest same axis', 0, 'smoke-p6-g2-model');
      const far = await mk('smoke-p6-g2 nearest orthogonal', 1, 'smoke-p6-g2-model');
      await mk('smoke-p6-g2 nearest other model', 0, 'smoke-p6-g2-other-model');
      await mk('smoke-p6-g2 nearest other source', 0, 'smoke-p6-g2-model', other);
      const gone = await mk('smoke-p6-g2 nearest expired', 0, 'smoke-p6-g2-model');
      await engine.executeRaw(`UPDATE facts SET expired_at = now() WHERE id = $1`, [gone.id]);
      const bare = await mk('smoke-p6-g2 nearest no vector', 0, 'smoke-p6-g2-model');
      await engine.executeRaw(`UPDATE facts SET embedding = NULL WHERE id = $1`, [bare.id]);
      const query = (limit: number, extra: Record<string, unknown> = {}) => ({
        scope: { sourceId: src, worldOnly: false, excludePrivate: false },
        vector: { literal: `[${Array.from(axis(0)).join(',')}]`, type: column.type as 'vector' | 'halfvec', model: 'smoke-p6-g2-model', dims: DIM },
        declared: column.dims > 0, limit, ...extra,
      });
      const rows = await engine.listNearestFacts(query(10));
      expect(rows.map((r) => Number(r.id))).toEqual([near.id, far.id]);
      expect(Number(rows[0]!.similarity)).toBeCloseTo(1, 3);
      expect(Number(rows[1]!.similarity)).toBeCloseTo(0, 3);
      expect((await engine.listNearestFacts(query(1))).map((r) => Number(r.id))).toEqual([near.id]);
      expect((await engine.listNearestFacts(query(10, { hnswIterativeScan: 'off' }))).map((r) => Number(r.id))).toEqual([near.id, far.id]);
      expect(await engine.listNearestFacts(query(10, { scope: { sourceId: 'smoke-p6-g2-no-such-source', worldOnly: false, excludePrivate: false } }))).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = ANY($1::text[])`, [[src, other]]);
    }
  },
// end smoke: listNearestFacts

// smoke: listPoolUnbackedKeys
  listPoolUnbackedKeys: async () => {
    // Lists the asked entity keys that hold an active pool fact and have no live page, by source then slug and at most the limit; a backed key, an expired fact's key and an unasked key are left out.
    const src = 'smoke-p6-g2-unbacked';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      await engine.putPage('people/smoke-p6-g2-backed', { type: 'person', title: 'Backed', compiled_truth: 'backed.' }, { sourceId: src });
      const mk = (entity: string) => engine.insertFact({ fact: `smoke-p6-g2 about ${entity}`, source: 'smoke-p6-g2', entity_slug: entity, embedding: unitEmbedding() }, { source_id: src });
      await mk('people/smoke-p6-g2-backed');
      await mk('people/smoke-p6-g2-ghost-b');
      await mk('people/smoke-p6-g2-ghost-a');
      await mk('people/smoke-p6-g2-unasked');
      const expired = await mk('people/smoke-p6-g2-ghost-expired');
      await engine.executeRaw(`UPDATE facts SET expired_at = now() WHERE id = $1`, [expired.id]);
      const scope = { sourceId: src, worldOnly: false, excludePrivate: false };
      const keys = ['people/smoke-p6-g2-backed', 'people/smoke-p6-g2-ghost-b', 'people/smoke-p6-g2-ghost-a', 'people/smoke-p6-g2-ghost-expired'];
      expect(await engine.listPoolUnbackedKeys(scope, keys, 10)).toEqual([
        { source_id: src, entity_slug: 'people/smoke-p6-g2-ghost-a' },
        { source_id: src, entity_slug: 'people/smoke-p6-g2-ghost-b' },
      ]);
      expect(await engine.listPoolUnbackedKeys(scope, keys, 1)).toEqual([{ source_id: src, entity_slug: 'people/smoke-p6-g2-ghost-a' }]);
      expect(await engine.listPoolUnbackedKeys(scope, [], 10)).toEqual([]);
      expect(await engine.listPoolUnbackedKeys({ ...scope, sourceId: 'smoke-p6-g2-no-such-source' }, keys, 10)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listPoolUnbackedKeys

// smoke: listCallOffCueFacts
  listCallOffCueFacts: async () => {
    // Lists the active dated pool facts of the asked (source, entity) pairs whose text calls something off; an ordinary fact, an undated cue, an expired cue and an unasked entity are left out.
    const src = 'smoke-p6-g2-call-off';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const mk = (fact: string, entity: string, extra: Record<string, unknown> = {}) => engine.insertFact(
        { fact, source: 'smoke-p6-g2', entity_slug: entity, valid_from: new Date('2024-01-01T00:00:00Z'), embedding: unitEmbedding(), ...extra }, { source_id: src });
      const cue = await mk('smoke-p6-g2 the launch was cancelled last week', 'projects/smoke-p6-g2-launch');
      await mk('smoke-p6-g2 the launch is on track', 'projects/smoke-p6-g2-launch');
      await mk('smoke-p6-g2 the undated launch was cancelled', 'projects/smoke-p6-g2-launch', { valid_from: undefined });
      const expired = await mk('smoke-p6-g2 the old launch was called off', 'projects/smoke-p6-g2-launch');
      await engine.executeRaw(`UPDATE facts SET expired_at = now() WHERE id = $1`, [expired.id]);
      await mk('smoke-p6-g2 the other launch was cancelled', 'projects/smoke-p6-g2-other');
      const scope = { sourceId: src, worldOnly: false, excludePrivate: false };
      const rows = await engine.listCallOffCueFacts(scope, [{ source_id: src, entity_slug: 'projects/smoke-p6-g2-launch' }]);
      expect(rows.map((r) => Number(r.id))).toEqual([cue.id]);
      expect(rows[0]).toMatchObject({ fact: 'smoke-p6-g2 the launch was cancelled last week', entity_slug: 'projects/smoke-p6-g2-launch' });
      expect(await engine.listCallOffCueFacts(scope, [])).toEqual([]);
      expect(await engine.listCallOffCueFacts(scope, [{ source_id: src, entity_slug: 'projects/smoke-p6-g2-unrelated' }])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listCallOffCueFacts

// smoke: listPoolEntityPairs
  listPoolEntityPairs: async () => {
    // Lists the distinct (source, entity) pairs with an active fact in the filtered pool, by source then slug; a fact with no entity, an expired fact and an entity outside the filter are left out.
    const src = 'smoke-p6-g2-entity-pairs';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const mk = (fact: string, entity: string | null) => engine.insertFact({ fact, source: 'smoke-p6-g2', entity_slug: entity, embedding: unitEmbedding() }, { source_id: src });
      await mk('smoke-p6-g2 pair b one', 'people/smoke-p6-g2-b');
      await mk('smoke-p6-g2 pair b two', 'people/smoke-p6-g2-b');
      await mk('smoke-p6-g2 pair a', 'people/smoke-p6-g2-a');
      await mk('smoke-p6-g2 no entity', null);
      const expired = await mk('smoke-p6-g2 pair expired', 'people/smoke-p6-g2-expired');
      await engine.executeRaw(`UPDATE facts SET expired_at = now() WHERE id = $1`, [expired.id]);
      const scope = { sourceId: src, worldOnly: false, excludePrivate: false };
      expect(await engine.listPoolEntityPairs(scope, {})).toEqual([
        { source_id: src, entity_slug: 'people/smoke-p6-g2-a' },
        { source_id: src, entity_slug: 'people/smoke-p6-g2-b' },
      ]);
      expect(await engine.listPoolEntityPairs(scope, { entities: [{ sourceId: src, slug: 'people/smoke-p6-g2-b' }] })).toEqual([{ source_id: src, entity_slug: 'people/smoke-p6-g2-b' }]);
      expect((await engine.listPoolEntityPairs(scope, { includeExpired: true })).map((p) => p.entity_slug)).toContain('people/smoke-p6-g2-expired');
      expect(await engine.listPoolEntityPairs({ ...scope, sourceId: 'smoke-p6-g2-no-such-source' }, {})).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listPoolEntityPairs

// smoke: listPooledFactRows
  listPooledFactRows: async () => {
    // Re-reads the named facts under the pool's read policy and filters, whole rows; a fact that expired or left the filter after the pool read, an unknown id and another source are not returned.
    const src = 'smoke-p6-g2-pooled-rows';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const mk = (fact: string, entity: string) => engine.insertFact({ fact, source: 'smoke-p6-g2', entity_slug: entity, embedding: unitEmbedding() }, { source_id: src });
      const kept = await mk('smoke-p6-g2 pooled kept', 'people/smoke-p6-g2-kept');
      const narrowed = await mk('smoke-p6-g2 pooled narrowed', 'people/smoke-p6-g2-narrowed');
      const expired = await mk('smoke-p6-g2 pooled expired', 'people/smoke-p6-g2-kept');
      await engine.executeRaw(`UPDATE facts SET expired_at = now() WHERE id = $1`, [expired.id]);
      const scope = { sourceId: src, worldOnly: false, excludePrivate: false };
      const ids = [kept.id, narrowed.id, expired.id, 987_654_321];
      const rows = await engine.listPooledFactRows(scope, undefined, ids);
      expect(rows.map((r) => Number(r.id)).sort((a, b) => a - b)).toEqual([kept.id, narrowed.id].sort((a, b) => a - b));
      expect(rows.find((r) => Number(r.id) === kept.id)).toMatchObject({ fact: 'smoke-p6-g2 pooled kept', entity_slug: 'people/smoke-p6-g2-kept', source_id: src });
      const filtered = await engine.listPooledFactRows(scope, { entities: [{ sourceId: src, slug: 'people/smoke-p6-g2-kept' }] }, ids);
      expect(filtered.map((r) => Number(r.id))).toEqual([kept.id]);
      expect((await engine.listPooledFactRows(scope, { includeExpired: true }, ids)).map((r) => Number(r.id))).toContain(expired.id);
      expect(await engine.listPooledFactRows({ ...scope, sourceId: 'smoke-p6-g2-no-such-source' }, undefined, ids)).toEqual([]);
      expect(await engine.listPooledFactRows(scope, undefined, [])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listPooledFactRows

// smoke: listRelationshipNoteRows
  listRelationshipNoteRows: async () => {
    // Lists the state relations of the asked subject pages with live targets and the temporal columns; an event relation, a soft-deleted target and an empty subject list list nothing.
    const src = 'smoke-p6-g2-rel-notes';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const mk = (slug: string, title: string) => engine.putPage(slug, { type: 'note', title, compiled_truth: `${title}.` }, { sourceId: src });
      const subject = await mk('smoke/p6-g2/rel-subject', 'Subject');
      const live = await mk('smoke/p6-g2/rel-live', 'Live Target');
      const gone = await mk('smoke/p6-g2/rel-gone', 'Gone Target');
      const event = await mk('smoke/p6-g2/rel-event', 'Event Target');
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE id = $1`, [gone.id]);
      for (const [target, type] of [[live, 'smoke_p6_g2_state'], [gone, 'smoke_p6_g2_state'], [event, 'smoke_p6_g2_event']] as const) {
        await engine.executeRaw(`INSERT INTO links(from_page_id, to_page_id, link_type) VALUES ($1, $2, $3)`, [subject.id, target.id, type]);
        await engine.executeRaw(
          `INSERT INTO link_relationships(from_page_id, to_page_id, link_type, scope, source_id, semantics, valid_ranges, status_now, first_start, evidence_hash)
             VALUES ($1, $2, $3, 'all', $4, $5, '{[2020-01-01,2021-01-01)}'::datemultirange, 'ended', '2020-01-01', 'smoke-p6-g2-evidence')`,
          [subject.id, target.id, type, src, type.endsWith('event') ? 'event' : 'state']);
      }
      const rows = await engine.listRelationshipNoteRows([{ slug: 'smoke/p6-g2/rel-subject', source_id: src }], { excludePrivate: false });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ from_slug: 'smoke/p6-g2/rel-subject', source_id: src, to_slug: 'smoke/p6-g2/rel-live', to_title: 'Live Target', link_type: 'smoke_p6_g2_state',
        temporal_semantics: 'state', end_upper_bound: false });
      expect(String(rows[0]!.temporal_ranges)).toContain('2020-01-01');
      expect(await engine.listRelationshipNoteRows([{ slug: 'smoke/p6-g2/rel-subject', source_id: 'smoke-p6-g2-no-such-source' }], { excludePrivate: false })).toEqual([]);
      expect(await engine.listRelationshipNoteRows([], { excludePrivate: false })).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listRelationshipNoteRows

// smoke: listTimelineHistoryPages
  listTimelineHistoryPages: async () => {
    // Lists the live inline pages of the named sources past an id that hold non-event timeline rows, by id and at most the limit, or the live inline pages of the named ids; a segmented page, a page with no rows and another source are left out.
    const src = 'smoke-p6-g2-timeline-pages';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const mk = async (slug: string, withRow: boolean) => {
        const page = await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `${slug} body.` }, { sourceId: src });
        if (withRow) await engine.executeRaw(`INSERT INTO timeline_entries(page_id, date, source, summary) VALUES ($1, '2020-01-01', 'smoke-p6-g2', 'a dated row')`, [page.id]);
        return page;
      };
      const first = await mk('smoke/p6-g2/tl-first', true);
      const second = await mk('smoke/p6-g2/tl-second', true);
      const empty = await mk('smoke/p6-g2/tl-empty', false);
      const segmented = await mk('smoke/p6-g2/tl-segmented', true);
      await engine.executeRaw(`UPDATE pages SET body_storage = 'segmented', compiled_truth = NULL, timeline = NULL, body_bytes = 5 WHERE id = $1`, [segmented.id]);
      const found = await engine.listTimelineHistoryPages([src], { afterId: 0, limit: 10 });
      expect(found.map((p) => p.id)).toEqual([first.id, second.id]);
      expect(found[0]).toMatchObject({ source_id: src, slug: 'smoke/p6-g2/tl-first', compiled_truth: 'smoke/p6-g2/tl-first body.' });
      expect((await engine.listTimelineHistoryPages([src], { afterId: first.id, limit: 10 })).map((p) => p.id)).toEqual([second.id]);
      expect((await engine.listTimelineHistoryPages([src], { afterId: 0, limit: 1 })).map((p) => p.id)).toEqual([first.id]);
      // Named ids read the live inline pages whether or not they hold rows.
      expect((await engine.listTimelineHistoryPages([src], { ids: [empty.id, second.id, segmented.id] })).map((p) => p.id).sort((a, b) => a - b)).toEqual([second.id, empty.id].sort((a, b) => a - b));
      expect(await engine.listTimelineHistoryPages(['smoke-p6-g2-no-such-source'], { afterId: 0, limit: 10 })).toEqual([]);
      expect(await engine.listTimelineHistoryPages([src], { ids: [] })).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listTimelineHistoryPages

// smoke: listTimelineVersionWitnesses
  listTimelineVersionWitnesses: async () => {
    // Lists the stored versions of the page at (source, slug) in any state, newest first, with body storage, generation and content hash; an unknown slug or source lists nothing.
    const src = 'smoke-p6-g2-version-witnesses';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const page = await engine.putPage('smoke/p6-g2/witness', { type: 'note', title: 'Witness', compiled_truth: 'now.' }, { sourceId: src });
      await engine.executeRaw(`DELETE FROM page_versions WHERE page_id = $1`, [page.id]);
      expect(await engine.listTimelineVersionWitnesses(src, 'smoke/p6-g2/witness')).toEqual([]);
      const [older] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO page_versions(page_id, compiled_truth, timeline, title, type, content_hash) VALUES ($1, 'older', '', 'Older', 'note', 'smoke-p6-g2-hash-1') RETURNING id`, [page.id]);
      const [newer] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO page_versions(page_id, compiled_truth, timeline, title, type, body_storage, body_generation, content_hash) VALUES ($1, NULL, NULL, 'Newer', 'note', 'segmented', 3, 'smoke-p6-g2-hash-2') RETURNING id`, [page.id]);
      const rows = await engine.listTimelineVersionWitnesses(src, 'smoke/p6-g2/witness');
      expect(rows.map((r) => r.id)).toEqual([Number(newer!.id), Number(older!.id)]);
      expect(rows[0]).toMatchObject({ body_storage: 'segmented', page_id: page.id, generation: 3, content_hash: 'smoke-p6-g2-hash-2' });
      expect(rows[1]).toMatchObject({ body_storage: 'inline', page_id: page.id, content_hash: 'smoke-p6-g2-hash-1' });
      expect(await engine.listTimelineVersionWitnesses(src, 'smoke/p6-g2/no-such-slug')).toEqual([]);
      expect(await engine.listTimelineVersionWitnesses('smoke-p6-g2-no-such-source', 'smoke/p6-g2/witness')).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listTimelineVersionWitnesses

// smoke: readTimelineVersionBody
  readTimelineVersionBody: async () => {
    // Reads one version of a page with its bodies and the md5 of each part, an empty timeline hashing as the empty string; a version of another page and an unknown version read null.
    const src = 'smoke-p6-g2-version-body';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const mk = (slug: string) => engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'now.' }, { sourceId: src });
      const page = await mk('smoke/p6-g2/body-page');
      const stranger = await mk('smoke/p6-g2/body-stranger');
      const [version] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO page_versions(page_id, compiled_truth, timeline, title, type) VALUES ($1, 'version body', NULL, 'Version', 'note') RETURNING id`, [page.id]);
      const md5 = async (text: string) => (await engine.executeRaw<{ h: string }>(`SELECT md5($1::text) AS h`, [text]))[0]!.h;
      expect(await engine.readTimelineVersionBody(page.id, Number(version!.id))).toEqual({
        compiled_truth: 'version body', timeline: null, head: await md5('version body'), tail: await md5(''),
      });
      expect(await engine.readTimelineVersionBody(stranger.id, Number(version!.id))).toBeNull();
      expect(await engine.readTimelineVersionBody(page.id, 987_654_321)).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: readTimelineVersionBody

// smoke: readLatestVersionIdAtTier
  readLatestVersionIdAtTier: async () => {
    // Reads the id of the page's newest version stamped with a trust tier; a tier no version carries and an unknown page read null.
    const src = 'smoke-p6-g2-version-tier';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const page = await engine.putPage('smoke/p6-g2/tier-page', { type: 'note', title: 'Tier', compiled_truth: 'now.' }, { sourceId: src });
      await engine.executeRaw(`DELETE FROM page_versions WHERE page_id = $1`, [page.id]);
      // The insert trigger stamps the page's own tier, so a version's tier is set after the insert.
      const version = async (tier: string | null) => {
        const [row] = await engine.executeRaw<{ id: number }>(`INSERT INTO page_versions(page_id, compiled_truth, timeline, title, type) VALUES ($1, 'v', '', 'V', 'note') RETURNING id`, [page.id]);
        await engine.executeRaw(`UPDATE page_versions SET trust_tier = $2 WHERE id = $1`, [row!.id, tier]);
        return Number(row!.id);
      };
      const firstUser = await version('user_confirmed');
      const agent = await version('agent_written');
      const secondUser = await version('user_confirmed');
      await version(null);
      expect(await engine.readLatestVersionIdAtTier(page.id, 'user_confirmed')).toBe(secondUser);
      expect(secondUser).toBeGreaterThan(firstUser);
      expect(await engine.readLatestVersionIdAtTier(page.id, 'agent_written')).toBe(agent);
      expect(await engine.readLatestVersionIdAtTier(page.id, 'operator_curated')).toBeNull();
      expect(await engine.readLatestVersionIdAtTier(987_654_321, 'user_confirmed')).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: readLatestVersionIdAtTier

// smoke: readLiveAccessTokenScope
  readLiveAccessTokenScope: async () => {
    // Reads the reads_unscoped and created_at of the token the id names while it is not revoked; a revoked token and an unknown id read null.
    const id = '00000000-0000-4000-8000-00000000b2a2';
    try {
      await engine.executeRaw(`INSERT INTO access_tokens(id, name, token_hash, reads_unscoped) VALUES ($1::uuid, 'smoke-p6-g2-token', 'smoke-p6-g2-hash', '2024-05-01T12:00:00Z')`, [id]);
      const live = await engine.readLiveAccessTokenScope(id);
      expect(live).not.toBeNull();
      expect(new Date(live!.reads_unscoped as string | Date).toISOString()).toBe('2024-05-01T12:00:00.000Z');
      expect(live!.created_at).toBeTruthy();
      await engine.executeRaw(`UPDATE access_tokens SET reads_unscoped = NULL WHERE id = $1::uuid`, [id]);
      expect((await engine.readLiveAccessTokenScope(id))!.reads_unscoped).toBeNull();
      await engine.executeRaw(`UPDATE access_tokens SET revoked_at = now() WHERE id = $1::uuid`, [id]);
      expect(await engine.readLiveAccessTokenScope(id)).toBeNull();
      expect(await engine.readLiveAccessTokenScope('00000000-0000-4000-8000-00000000b2a3')).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM access_tokens WHERE id = $1::uuid`, [id]);
    }
  },
// end smoke: readLiveAccessTokenScope

// smoke: setAccessTokenMinTrust
  setAccessTokenMinTrust: async () => {
    // Sets one token's read floor by row id and clears it with null, leaving another token alone; a tier outside the six is refused by the check constraint.
    const id = '00000000-0000-4000-8000-00000000b2a4';
    const bystander = '00000000-0000-4000-8000-00000000b2a5';
    const floor = async (token: string) => (await engine.executeRaw<{ min_trust: string | null }>(`SELECT min_trust FROM access_tokens WHERE id = $1::uuid`, [token]))[0]!.min_trust;
    try {
      await engine.executeRaw(`INSERT INTO access_tokens(id, name, token_hash) VALUES ($1::uuid, 'smoke-p6-g2-token', 'smoke-p6-g2-hash-a'), ($2::uuid, 'smoke-p6-g2-bystander', 'smoke-p6-g2-hash-b')`, [id, bystander]);
      expect(await floor(id)).toBeNull();
      await engine.setAccessTokenMinTrust(id, 'operator_curated');
      expect(await floor(id)).toBe('operator_curated');
      expect(await floor(bystander)).toBeNull();
      await engine.setAccessTokenMinTrust(id, null);
      expect(await floor(id)).toBeNull();
      await expect(engine.setAccessTokenMinTrust(id, 'smoke-p6-g2-not-a-tier')).rejects.toThrow();
      expect(await floor(id)).toBeNull();
      // An unknown id changes nothing and does not throw.
      await engine.setAccessTokenMinTrust('00000000-0000-4000-8000-00000000b2a6', 'agent_written');
    } finally {
      await engine.executeRaw(`DELETE FROM access_tokens WHERE id = ANY($1::uuid[])`, [[id, bystander]]);
    }
  },
// end smoke: setAccessTokenMinTrust

// smoke: relationExists
  relationExists: async () => {
    // Answers whether a relation name resolves on the connection's search path: a real table is true, a name nothing owns is false.
    expect(await engine.relationExists('pages')).toBe(true);
    expect(await engine.relationExists('facts')).toBe(true);
    expect(await engine.relationExists('smoke_p6_g2_no_such_relation')).toBe(false);
  },
// end smoke: relationExists

// smoke: manualLinkStore
  manualLinkStore: async () => {
    // Gives the managed link-edit store: it projects fenced links and their dated statements, reads them back by page, counts and drops a relationship's edges (fenced ones only on request), removes row statements, and tells that the identity index carries link_source.
    const src = 'smoke-p6-g2-link-store';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const store = await engine.manualLinkStore();
      const mk = (slug: string) => engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `${slug}.` }, { sourceId: src });
      const from = await mk('smoke/p6-g2/store-from');
      const t1 = await mk('smoke/p6-g2/store-t1');
      const t2 = await mk('smoke/p6-g2/store-t2');
      const gone = await mk('smoke/p6-g2/store-gone');
      expect((await store.pageIds(src, ['smoke/p6-g2/store-t1', 'smoke/p6-g2/store-nope'])).map((r) => r.slug)).toEqual(['smoke/p6-g2/store-t1']);
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE id = $1`, [gone.id]);
      expect(await store.pageIds(src, ['smoke/p6-g2/store-gone'])).toEqual([]);

      const edge = (to: number, context: string) => ({ to_page_id: to, link_type: 'smoke_p6_g2_cites', context, link_source: 'smoke-p6-g2' });
      await store.insertFenceLinks(from.id, 'links_fence', [edge(t2.id, 'second'), edge(t1.id, 'first'), edge(gone.id, 'gone')]);
      expect((await store.fencedEdges(from.id, 'links_fence')).map((e) => ({ to: e.to, type: e.type, source: e.source, context: e.context }))).toEqual([
        { to: 'smoke/p6-g2/store-gone', type: 'smoke_p6_g2_cites', source: 'smoke-p6-g2', context: 'gone' },
        { to: 'smoke/p6-g2/store-t1', type: 'smoke_p6_g2_cites', source: 'smoke-p6-g2', context: 'first' },
        { to: 'smoke/p6-g2/store-t2', type: 'smoke_p6_g2_cites', source: 'smoke-p6-g2', context: 'second' },
      ]);
      expect((await store.fencedTargets(from.id, 'links_fence')).sort((a, b) => a.slug.localeCompare(b.slug))).toEqual([
        { slug: 'smoke/p6-g2/store-gone', deleted: true }, { slug: 'smoke/p6-g2/store-t1', deleted: false }, { slug: 'smoke/p6-g2/store-t2', deleted: false },
      ]);
      expect(await store.fencedEdges(from.id, 'other_fence')).toEqual([]);

      // Re-projecting an edge updates its context instead of adding a row.
      const stored = await store.fenceEdges(from.id, 'links_fence');
      expect(stored).toHaveLength(3);
      await store.updateContexts(from.id, [{ id: stored.find((e) => e.to_page_id === t1.id)!.id, context: 'first, edited' }]);
      expect((await store.fenceEdges(from.id, 'links_fence')).find((e) => e.to_page_id === t1.id)!.context).toBe('first, edited');
      await store.insertFenceLinks(from.id, 'links_fence', [edge(t1.id, 'first, again')]);
      expect(await store.fenceEdges(from.id, 'links_fence')).toHaveLength(3);

      await store.insertTransitions(src, from.id, [{ to_page_id: t1.id, link_type: 'smoke_p6_g2_cites', link_source: 'smoke-p6-g2', kind: 'start', occurred_on: '2020-01-01' }]);
      expect(await store.manualStatements(from.id)).toEqual([{ to_page_id: t1.id, type: 'smoke_p6_g2_cites', source: 'smoke-p6-g2', kind: 'start', on: '2020-01-01' }]);
      const transitions = await store.fenceTransitions(from.id);
      expect(transitions).toHaveLength(1);
      expect(transitions[0]).toMatchObject({ to_page_id: t1.id, kind: 'start', occurred_on: '2020-01-01' });
      await store.deleteTransitions([transitions[0]!.id]);
      expect(await store.manualStatements(from.id)).toEqual([]);

      const rel = (to: string, managedSources: string[] = []) => ({ pageId: from.id, sourceId: src, to, managedSources, linkType: null, linkSource: null });
      expect(await store.countRelationship(rel('smoke/p6-g2/store-t1'))).toBe(1);
      expect(await store.derivedEdges(rel('smoke/p6-g2/store-t1', ['smoke-p6-g2']))).toEqual([{ link_type: 'smoke_p6_g2_cites', link_source: 'smoke-p6-g2' }]);
      expect(await store.derivedEdges(rel('smoke/p6-g2/store-t1', ['smoke-p6-g2-other']))).toEqual([]);

      // A database-only edge goes with add_link; a fenced edge stays until remove_link asks for it.
      await engine.executeRaw(`INSERT INTO links(from_page_id, to_page_id, link_type, link_source) VALUES ($1, $2, 'smoke_p6_g2_cites', 'smoke-p6-g2-db')`, [from.id, t2.id]);
      expect(await store.countRelationship(rel('smoke/p6-g2/store-t2'))).toBe(2);
      await store.deleteDatabaseOnly(rel('smoke/p6-g2/store-t2'));
      expect(await store.countRelationship(rel('smoke/p6-g2/store-t2'))).toBe(1);
      expect(await store.dropRelationship(rel('smoke/p6-g2/store-t1'), false)).toEqual([]);
      expect(await store.dropRelationship(rel('smoke/p6-g2/store-t1'), true)).toEqual([{ to_page_id: t1.id, link_type: 'smoke_p6_g2_cites', link_source: 'smoke-p6-g2', fenced: true }]);
      expect(await store.countRelationship(rel('smoke/p6-g2/store-t1'))).toBe(0);

      await store.insertTransitions(src, from.id, [{ to_page_id: t2.id, link_type: 'smoke_p6_g2_cites', link_source: 'smoke-p6-g2', kind: 'end', occurred_on: '2021-02-03' }]);
      expect(await store.deleteRowTransitions(from.id, 'links_fence', [{ to_page_id: t2.id, link_type: 'smoke_p6_g2_cites', link_source: 'smoke-p6-g2' }]))
        .toEqual([{ from_page_id: from.id, to_page_id: t2.id, link_type: 'smoke_p6_g2_cites' }]);
      expect(await store.manualStatements(from.id)).toEqual([]);

      await store.deleteLinks(from.id, (await store.fenceEdges(from.id, 'links_fence')).map((e) => e.id));
      expect(await store.fenceEdges(from.id, 'links_fence')).toEqual([]);
      expect(await store.identityHasSource('link_transitions_identity_idx')).toBe(true);
      expect(await store.identityHasSource('smoke_p6_g2_no_such_index')).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: manualLinkStore

// smoke: moveTwinRelationships
  moveTwinRelationships: async () => {
    // Moves the twin's links and link transitions onto the survivor, dropping a link that would land on the survivor's own key, and reports the keys before and after, the moved link ids and the transition and duplicate counts.
    const src = 'smoke-p6-g2-twin-links';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const mk = (slug: string) => engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `${slug}.` }, { sourceId: src });
      const twin = await mk('smoke/p6-g2/twin');
      const survivor = await mk('smoke/p6-g2/survivor');
      const shared = await mk('smoke/p6-g2/shared-target');
      const other = await mk('smoke/p6-g2/other-target');
      const link = async (from: number, to: number) => Number((await engine.executeRaw<{ id: number }>(
        `INSERT INTO links(from_page_id, to_page_id, link_type, link_source) VALUES ($1, $2, 'smoke_p6_g2_cites', 'smoke-p6-g2') RETURNING id`, [from, to]))[0]!.id);
      const colliding = await link(twin.id, shared.id);
      await link(survivor.id, shared.id);
      const outgoing = await link(twin.id, other.id);
      const incoming = await link(other.id, twin.id);
      await engine.executeRaw(
        `INSERT INTO link_transitions(source_id, from_page_id, to_page_id, link_type, kind, occurred_on, producer) VALUES ($1, $2, $3, 'smoke_p6_g2_cites', 'start', '2020-01-01', 'timeline')`,
        [src, twin.id, other.id]);
      const key = (k: { from_page_id: number; to_page_id: number; link_type: string }) => `${k.from_page_id}>${k.to_page_id}:${k.link_type}`;
      const moved = await engine.moveTwinRelationships({ twinId: twin.id, survivorId: survivor.id });
      expect(moved.deduplicated).toBe(1);
      expect([...moved.linksMoved].sort((a, b) => a - b)).toEqual([outgoing, incoming].sort((a, b) => a - b));
      expect(moved.linksMoved).not.toContain(colliding);
      expect(moved.transitionsMoved).toBe(1);
      expect(new Set(moved.before.map(key))).toEqual(new Set([
        `${twin.id}>${shared.id}:smoke_p6_g2_cites`, `${twin.id}>${other.id}:smoke_p6_g2_cites`, `${other.id}>${twin.id}:smoke_p6_g2_cites`]));
      expect(new Set(moved.after.map(key))).toEqual(new Set([
        `${survivor.id}>${shared.id}:smoke_p6_g2_cites`, `${survivor.id}>${other.id}:smoke_p6_g2_cites`, `${other.id}>${survivor.id}:smoke_p6_g2_cites`]));
      const left = await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM links WHERE from_page_id = $1 OR to_page_id = $1`, [twin.id]);
      expect(Number(left[0]!.n)).toBe(0);
      // Nothing is left to move the second time.
      expect(await engine.moveTwinRelationships({ twinId: twin.id, survivorId: survivor.id })).toMatchObject({ linksMoved: [], transitionsMoved: 0, deduplicated: 0 });
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: moveTwinRelationships

// smoke: moveTwinPageChildren
  moveTwinPageChildren: async () => {
    // Moves the twin's timeline rows (dropping the survivor's exact duplicates), raw data the survivor lacks, user-added tags, file attachments and free-text aliases onto the survivor, answering the tags moved; frontmatter tags stay.
    const src = 'smoke-p6-g2-twin-children';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const mk = (slug: string) => engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `${slug}.` }, { sourceId: src });
      const twin = await mk('smoke/p6-g2/child-twin');
      const survivor = await mk('smoke/p6-g2/child-survivor');
      const entry = (page: number, summary: string) => engine.executeRaw(`INSERT INTO timeline_entries(page_id, date, source, summary) VALUES ($1, '2020-01-01', 'smoke-p6-g2', $2)`, [page, summary]);
      await entry(twin.id, 'shared row');
      await entry(twin.id, 'twin only row');
      await entry(survivor.id, 'shared row');
      await engine.executeRaw(`INSERT INTO raw_data(page_id, source, data) VALUES ($1, 'smoke-p6-g2-raw', '{"from":"twin"}'::jsonb), ($1, 'smoke-p6-g2-raw-shared', '{"from":"twin"}'::jsonb), ($2, 'smoke-p6-g2-raw-shared', '{"from":"survivor"}'::jsonb)`, [twin.id, survivor.id]);
      await engine.executeRaw(`INSERT INTO tags(page_id, tag, tag_source) VALUES ($1, 'smoke-p6-g2-added', 'added'), ($1, 'smoke-p6-g2-imported', 'frontmatter'), ($2, 'smoke-p6-g2-held', 'added')`, [twin.id, survivor.id]);
      await engine.executeRaw(`INSERT INTO files(source_id, page_id, filename, storage_path, mime_type, content_hash) VALUES ($1, $2, 'child.png', 'smoke-p6-g2/child.png', 'image/png', 'smoke-p6-g2-file')`, [src, twin.id]);
      await engine.executeRaw(`INSERT INTO page_aliases(source_id, alias_norm, slug) VALUES ($1, 'smoke-p6-g2-child-alias', 'smoke/p6-g2/child-twin')`, [src]);
      const tags = await engine.moveTwinPageChildren({ twinId: twin.id, survivorId: survivor.id, sourceId: src, twinSlug: 'smoke/p6-g2/child-twin', survivorSlug: 'smoke/p6-g2/child-survivor' });
      expect(tags).toEqual(['smoke-p6-g2-added']);
      const summaries = async (page: number) => (await engine.executeRaw<{ summary: string }>(`SELECT summary FROM timeline_entries WHERE page_id = $1 ORDER BY summary`, [page])).map((r) => r.summary);
      expect(await summaries(survivor.id)).toEqual(['shared row', 'twin only row']);
      expect(await summaries(twin.id)).toEqual([]);
      const raw = await engine.executeRaw<{ page_id: number; source: string }>(`SELECT page_id, source FROM raw_data WHERE page_id = ANY($1::int[]) ORDER BY source, page_id`, [[twin.id, survivor.id]]);
      expect(raw.map((r) => `${r.source}@${r.page_id === survivor.id ? 'survivor' : 'twin'}`).sort()).toEqual([
        'smoke-p6-g2-raw-shared@survivor', 'smoke-p6-g2-raw-shared@twin', 'smoke-p6-g2-raw@survivor']);
      const heldTags = await engine.executeRaw<{ tag: string }>(`SELECT tag FROM tags WHERE page_id = $1 ORDER BY tag`, [survivor.id]);
      expect(heldTags.map((r) => r.tag)).toEqual(['smoke-p6-g2-added', 'smoke-p6-g2-held']);
      expect((await engine.executeRaw<{ tag: string }>(`SELECT tag FROM tags WHERE page_id = $1`, [twin.id])).map((r) => r.tag)).toEqual(['smoke-p6-g2-imported']);
      expect(await engine.executeRaw(`SELECT 1 FROM files WHERE source_id = $1 AND page_id = $2 AND page_slug = 'smoke/p6-g2/child-survivor'`, [src, survivor.id])).toHaveLength(1);
      expect((await engine.executeRaw<{ slug: string }>(`SELECT slug FROM page_aliases WHERE source_id = $1`, [src]))[0]!.slug).toBe('smoke/p6-g2/child-survivor');
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: moveTwinPageChildren

// smoke: moveTwinFacts
  moveTwinFacts: async () => {
    // Rekeys the facts other pages assert about the twin's slug to the survivor's slug and answers their ids; a fact held on the twin's own page, an unrelated entity and another source's fact stay.
    const src = 'smoke-p6-g2-twin-facts';
    const other = 'smoke-p6-g2-twin-facts-other';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
    try {
      const mk = (fact: string, entity: string, source = src) => engine.insertFact({ fact, source: 'smoke-p6-g2', entity_slug: entity, embedding: unitEmbedding() }, { source_id: source });
      const asserted = await mk('smoke-p6-g2 asserted elsewhere', 'people/smoke-p6-g2-twin');
      const own = await mk('smoke-p6-g2 held on the twin', 'people/smoke-p6-g2-twin');
      const unrelated = await mk('smoke-p6-g2 unrelated entity', 'people/smoke-p6-g2-someone');
      const foreign = await mk('smoke-p6-g2 other source', 'people/smoke-p6-g2-twin', other);
      await engine.executeRaw(`UPDATE facts SET source_markdown_slug = 'notes/smoke-p6-g2-elsewhere' WHERE id = $1`, [asserted.id]);
      await engine.executeRaw(`UPDATE facts SET source_markdown_slug = 'people/smoke-p6-g2-twin' WHERE id = $1`, [own.id]);
      const entity = async (id: number) => (await engine.executeRaw<{ entity_slug: string }>(`SELECT entity_slug FROM facts WHERE id = $1`, [id]))[0]!.entity_slug;
      expect(await engine.moveTwinFacts(src, 'people/smoke-p6-g2-twin', 'people/smoke-p6-g2-survivor')).toEqual([asserted.id]);
      expect(await entity(asserted.id)).toBe('people/smoke-p6-g2-survivor');
      expect(await entity(own.id)).toBe('people/smoke-p6-g2-twin');
      expect(await entity(unrelated.id)).toBe('people/smoke-p6-g2-someone');
      expect(await entity(foreign.id)).toBe('people/smoke-p6-g2-twin');
      expect(await engine.moveTwinFacts(src, 'people/smoke-p6-g2-twin', 'people/smoke-p6-g2-survivor')).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = ANY($1::text[])`, [[src, other]]);
    }
  },
// end smoke: moveTwinFacts

// smoke: movePageVersions
  movePageVersions: async () => {
    // Moves every page version of one page to another and answers the moved version ids in id order; a page with no versions moves none.
    const src = 'smoke-p6-g2-move-versions';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const mk = (slug: string) => engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `${slug}.` }, { sourceId: src });
      const from = await mk('smoke/p6-g2/versions-from');
      const to = await mk('smoke/p6-g2/versions-to');
      await engine.executeRaw(`DELETE FROM page_versions WHERE page_id = ANY($1::int[])`, [[from.id, to.id]]);
      const version = async (page: number, body: string) => Number((await engine.executeRaw<{ id: number }>(
        `INSERT INTO page_versions(page_id, compiled_truth, timeline, title, type) VALUES ($1, $2, '', 'V', 'note') RETURNING id`, [page, body]))[0]!.id);
      const resident = await version(to.id, 'already here');
      const first = await version(from.id, 'first');
      const second = await version(from.id, 'second');
      expect(await engine.movePageVersions(from.id, to.id)).toEqual([first, second]);
      const owned = async (page: number) => (await engine.executeRaw<{ id: number }>(`SELECT id FROM page_versions WHERE page_id = $1 ORDER BY id`, [page])).map((r) => Number(r.id));
      expect(await owned(from.id)).toEqual([]);
      expect(await owned(to.id)).toEqual([resident, first, second]);
      expect(await engine.movePageVersions(from.id, to.id)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: movePageVersions

// smoke: recordSearchTelemetry
  recordSearchTelemetry: async () => {
    // Adds one bucket to its (date, mode, intent) row and a second bucket for the same key adds to the sums instead of replacing them; another key gets its own row.
    const row = async (intent: string) => (await engine.executeRaw<Record<string, number | string>>(
      `SELECT count, sum_results, sum_tokens, sum_budget_dropped, cache_hit, cache_miss, sum_rank1_score, count_rank1, rank1_lt_solid, rank1_solid, rank1_high, first_seen, last_seen
         FROM search_telemetry WHERE date = '2000-01-01' AND mode = 'smoke-p6-g2-mode' AND intent = $1`, [intent]))[0];
    const bucket = (intent: string) => ({ date: '2000-01-01', mode: 'smoke-p6-g2-mode', intent, count: 2, sum_results: 10, sum_tokens: 300, sum_budget_dropped: 1, cache_hit: 1, cache_miss: 1,
      sum_rank1_score: 1.5, count_rank1: 2, rank1_lt_solid: 1, rank1_solid: 1, rank1_high: 0 });
    try {
      expect(await row('smoke-p6-g2-intent')).toBeUndefined();
      await engine.recordSearchTelemetry(bucket('smoke-p6-g2-intent'));
      const once = (await row('smoke-p6-g2-intent'))!;
      expect([once.count, once.sum_results, once.sum_tokens, once.cache_hit, once.count_rank1].map(Number)).toEqual([2, 10, 300, 1, 2]);
      expect(Number(once.sum_rank1_score)).toBeCloseTo(1.5);
      await engine.recordSearchTelemetry(bucket('smoke-p6-g2-intent'));
      const twice = (await row('smoke-p6-g2-intent'))!;
      expect([twice.count, twice.sum_results, twice.sum_tokens, twice.sum_budget_dropped, twice.cache_hit, twice.cache_miss, twice.count_rank1, twice.rank1_lt_solid, twice.rank1_solid, twice.rank1_high].map(Number))
        .toEqual([4, 20, 600, 2, 2, 2, 4, 2, 2, 0]);
      expect(Number(twice.sum_rank1_score)).toBeCloseTo(3);
      expect(String(twice.first_seen)).toBe(String(once.first_seen));
      expect(await row('smoke-p6-g2-intent-two')).toBeUndefined();
      await engine.recordSearchTelemetry(bucket('smoke-p6-g2-intent-two'));
      expect(Number((await row('smoke-p6-g2-intent-two'))!.count)).toBe(2);
    } finally {
      await engine.executeRaw(`DELETE FROM search_telemetry WHERE mode = 'smoke-p6-g2-mode'`);
    }
  },
// end smoke: recordSearchTelemetry

// smoke: readSearchStats
  readSearchStats: async () => {
    // Sums the search telemetry rows dated on or after the cutoff per (mode, intent), with the first and last seen; a row dated before the cutoff is left out.
    try {
      const put = (date: string, count: number, score: number) => engine.executeRaw(
        `INSERT INTO search_telemetry(date, mode, intent, count, sum_results, sum_tokens, sum_budget_dropped, cache_hit, cache_miss, sum_rank1_score, count_rank1, rank1_lt_solid, rank1_solid, rank1_high)
           VALUES ($1, 'smoke-p6-g2-mode', 'smoke-p6-g2-intent', $2, $2 * 2, $2 * 3, 0, $2, 0, $3, $2, 0, $2, 0)`, [date, count, score]);
      await put('2000-01-01', 100, 50);
      await put('2000-02-01', 1, 0.5);
      await put('2000-02-02', 2, 1);
      const mine = async (cutoff: string) => (await engine.readSearchStats(cutoff)).filter((r) => r.mode === 'smoke-p6-g2-mode');
      const all = await mine('2000-01-01');
      expect(all).toHaveLength(1);
      expect([all[0]!.count, all[0]!.sum_results, all[0]!.sum_tokens, all[0]!.cache_hit, all[0]!.count_rank1, all[0]!.rank1_solid]).toEqual([103, 206, 309, 103, 103, 103]);
      expect(all[0]!.sum_rank1_score).toBeCloseTo(51.5);
      expect(all[0]).toMatchObject({ mode: 'smoke-p6-g2-mode', intent: 'smoke-p6-g2-intent' });
      expect(typeof all[0]!.first_seen).toBe('string');
      expect(typeof all[0]!.last_seen).toBe('string');
      const recent = await mine('2000-02-01');
      expect(recent).toHaveLength(1);
      expect([recent[0]!.count, recent[0]!.sum_results]).toEqual([3, 6]);
      expect(recent[0]!.sum_rank1_score).toBeCloseTo(1.5);
      expect(await mine('2000-03-01')).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM search_telemetry WHERE mode = 'smoke-p6-g2-mode'`);
    }
  },
// end smoke: readSearchStats

// smoke: readClientOpUsage
  readClientOpUsage: async () => {
    // Counts the successful requests of the trailing days per token and operation with the newest request time; a failed request, an older request and a request with no token are not counted.
    try {
      const log = (status: string, daysAgo: number, token: string | null = 'smoke-p6-g2-token') => engine.executeRaw(
        `INSERT INTO mcp_request_log(token_name, operation, status, created_at) VALUES ($1, 'smoke-p6-g2-op', $2, now() - ($3 || ' days')::interval)`, [token, status, String(daysAgo)]);
      await log('success', 0);
      await log('success_with_warnings', 0);
      await log('accepted_pending', 0);
      await log('error', 0);
      await log('success', 10);
      await log('success', 0, null);
      const mine = async (days: number) => (await engine.readClientOpUsage(days)).filter((r) => r.operation === 'smoke-p6-g2-op');
      const recent = await mine(1);
      expect(recent).toHaveLength(1);
      expect(recent[0]).toMatchObject({ token_name: 'smoke-p6-g2-token', operation: 'smoke-p6-g2-op' });
      expect(Number(recent[0]!.n)).toBe(3);
      expect(Date.now() - new Date(recent[0]!.last_seen as string | Date).getTime()).toBeLessThan(60_000);
      expect(Number((await mine(30))[0]!.n)).toBe(4);
    } finally {
      await engine.executeRaw(`DELETE FROM mcp_request_log WHERE operation = 'smoke-p6-g2-op'`);
    }
  },
// end smoke: readClientOpUsage

// smoke: readMcpLifetimeUsage
  readMcpLifetimeUsage: async () => {
    // Reads the lifetime request count and last use per asked token as the kept log rows plus the pruned tally, in byte order of token; a token with no rows and an empty ask read nothing, and the tally's empty token matches only when asked.
    try {
      await engine.executeRaw(`INSERT INTO mcp_request_log(token_name, operation, status, created_at) VALUES
        ('smoke-p6-g2-b', 'smoke-p6-g2-op', 'success', '2000-03-01T00:00:00Z'), ('smoke-p6-g2-b', 'smoke-p6-g2-op', 'error', '2000-03-02T00:00:00Z'),
        ('smoke-p6-g2-a', 'smoke-p6-g2-op', 'success', '2000-03-03T00:00:00Z'), (NULL, 'smoke-p6-g2-op', 'success', '2000-03-04T00:00:00Z')`);
      await engine.executeRaw(`INSERT INTO mcp_request_log_rollup(token_name, requests, last_used_at, pruned_through) VALUES ('smoke-p6-g2-b', 5, '2000-03-05T00:00:00Z', '2000-03-05T00:00:00Z')`);
      const rows = await engine.readMcpLifetimeUsage(['smoke-p6-g2-b', 'smoke-p6-g2-a', 'smoke-p6-g2-none']);
      expect(rows.map((r) => ({ token_name: r.token_name, requests: r.requests, last: new Date(r.last_used_at as string | Date).toISOString() }))).toEqual([
        { token_name: 'smoke-p6-g2-a', requests: 1, last: '2000-03-03T00:00:00.000Z' },
        { token_name: 'smoke-p6-g2-b', requests: 7, last: '2000-03-05T00:00:00.000Z' },
      ]);
      expect(await engine.readMcpLifetimeUsage([])).toEqual([]);
      expect(await engine.readMcpLifetimeUsage(['smoke-p6-g2-none'])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM mcp_request_log WHERE operation = 'smoke-p6-g2-op'`);
      await engine.executeRaw(`DELETE FROM mcp_request_log_rollup WHERE token_name LIKE 'smoke-p6-g2%'`);
    }
  },
// end smoke: readMcpLifetimeUsage

// smoke: readMcpLogPruneCutoff
  readMcpLogPruneCutoff: async () => {
    // Reads whether the request log tally table exists and the retention cutoff of now minus the days on the database clock; a larger window gives an earlier cutoff.
    const at = async (days: number) => {
      const read = await engine.readMcpLogPruneCutoff(days);
      return { present: read.rollup_present, ms: new Date(read.cutoff as string | Date).getTime() };
    };
    const thirty = await at(30);
    expect(thirty.present).toBe(true);
    expect(Math.abs(thirty.ms - (Date.now() - 30 * 86_400_000))).toBeLessThan(120_000);
    const ninety = await at(90);
    expect(Math.round((thirty.ms - ninety.ms) / 86_400_000)).toBe(60);
    expect(Math.abs((await at(0)).ms - Date.now())).toBeLessThan(120_000);
  },
// end smoke: readMcpLogPruneCutoff

// smoke: readMcpRollupPrunedBefore
  readMcpRollupPrunedBefore: async () => {
    // Reads the newest pruned_through of the request log tally with the database clock; a row pruned later moves it, and removing that row restores the earlier answer.
    try {
      const before = await engine.readMcpRollupPrunedBefore();
      expect(Math.abs(new Date(before.now as string | Date).getTime() - Date.now())).toBeLessThan(120_000);
      await engine.executeRaw(`INSERT INTO mcp_request_log_rollup(token_name, requests, last_used_at, pruned_through) VALUES ('smoke-p6-g2-token', 1, '2999-01-01T00:00:00Z', '2999-01-01T00:00:00Z')`);
      const after = await engine.readMcpRollupPrunedBefore();
      expect(new Date(after.pruned_before as string | Date).toISOString()).toBe('2999-01-01T00:00:00.000Z');
      await engine.executeRaw(`DELETE FROM mcp_request_log_rollup WHERE token_name = 'smoke-p6-g2-token'`);
      const restored = await engine.readMcpRollupPrunedBefore();
      expect(restored.pruned_before === null ? null : new Date(restored.pruned_before as string | Date).toISOString())
        .toBe(before.pruned_before === null ? null : new Date(before.pruned_before as string | Date).toISOString());
    } finally {
      await engine.executeRaw(`DELETE FROM mcp_request_log_rollup WHERE token_name LIKE 'smoke-p6-g2%'`);
    }
  },
// end smoke: readMcpRollupPrunedBefore

// smoke: pruneMcpRequestLogBatch
  pruneMcpRequestLogBatch: async () => {
    // Deletes the oldest limit request-log rows older than the cutoff whose operation is not kept and adds them to the per-token tally in one statement; newer rows, kept operations and the rows past the limit stay, and a null token tallies under the empty name.
    try {
      const cutoff = '2001-01-01T00:00:00Z';
      await engine.executeRaw(`INSERT INTO mcp_request_log(token_name, operation, status, created_at) VALUES
        ('smoke-p6-g2-token', 'smoke-p6-g2-op', 'success', '2000-01-01T00:00:00Z'), ('smoke-p6-g2-token', 'smoke-p6-g2-op', 'success', '2000-01-02T00:00:00Z'),
        (NULL, 'smoke-p6-g2-op', 'success', '2000-01-03T00:00:00Z'), ('smoke-p6-g2-token', 'smoke-p6-g2-op', 'success', '2000-01-04T00:00:00Z'),
        ('smoke-p6-g2-token', 'smoke-p6-g2-kept-op', 'success', '2000-01-05T00:00:00Z'), ('smoke-p6-g2-token', 'smoke-p6-g2-op', 'success', '2002-01-01T00:00:00Z')`);
      const left = async () => (await engine.executeRaw<{ created_at: string | Date }>(
        `SELECT created_at FROM mcp_request_log WHERE operation LIKE 'smoke-p6-g2%' ORDER BY created_at`)).map((r) => new Date(r.created_at).toISOString().slice(0, 10));
      const first = await engine.pruneMcpRequestLogBatch(cutoff, ['smoke-p6-g2-kept-op'], 2);
      expect(first.deleted).toBe(2);
      expect(new Date(first.newest as string | Date).toISOString()).toBe('2000-01-02T00:00:00.000Z');
      expect(await left()).toEqual(['2000-01-03', '2000-01-04', '2000-01-05', '2002-01-01']);
      const second = await engine.pruneMcpRequestLogBatch(cutoff, ['smoke-p6-g2-kept-op'], 10);
      expect(second.deleted).toBe(2);
      expect(await left()).toEqual(['2000-01-05', '2002-01-01']);
      expect(await engine.pruneMcpRequestLogBatch(cutoff, ['smoke-p6-g2-kept-op'], 10)).toEqual({ deleted: 0, newest: null });
      const tally = await engine.executeRaw<{ token_name: string; requests: number | string }>(
        `SELECT token_name, requests FROM mcp_request_log_rollup WHERE token_name IN ('', 'smoke-p6-g2-token') ORDER BY token_name`);
      expect(tally.map((t) => t.token_name)).toContain('smoke-p6-g2-token');
      expect(Number(tally.find((t) => t.token_name === 'smoke-p6-g2-token')!.requests)).toBe(3);
    } finally {
      await engine.executeRaw(`DELETE FROM mcp_request_log WHERE operation LIKE 'smoke-p6-g2%'`);
      await engine.executeRaw(`DELETE FROM mcp_request_log_rollup WHERE token_name = 'smoke-p6-g2-token'`);
    }
  },
// end smoke: pruneMcpRequestLogBatch

