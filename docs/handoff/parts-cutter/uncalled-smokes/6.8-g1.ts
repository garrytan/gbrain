// Seeded-PGLite smokes for 87 UNCALLED members on cut 6.8 (group g1 of 6), written on vorflux/part6-6.1-6.8 and
// checked there with all 539 smokes forward and in reverse order plus tsc (commit 5a2f77049b).

// smoke: backfillSearchVectors
  backfillSearchVectors: async () => {
    // A backfill reads every row once, checkpoints its place, resumes past it, and rescans only after the checkpoint is cleared.
    const pageKey = 'smoke-p6-g1-bf-pages';
    const chunkKey = 'smoke-p6-g1-bf-chunks';
    const count = async (table: string) => Number((await engine.executeRaw<{ n: string }>(`SELECT count(*)::text AS n FROM ${table}`))[0].n);
    try {
      const pages = await count('pages');
      const ticks: number[] = [];
      expect(await engine.backfillSearchVectors('pages', { lang: 'english', checkpoint: pageKey, tick: (n: number) => { ticks.push(n); } })).toBe(pages);
      expect(ticks).toEqual([pages]);
      expect(await engine.backfillSearchVectors('pages', { lang: 'english', checkpoint: pageKey })).toBe(0);
      await engine.executeRaw(`DELETE FROM config WHERE key = $1`, [`backfill.${pageKey}.last_id`]);
      expect(await engine.backfillSearchVectors('pages', { lang: 'english', checkpoint: pageKey })).toBe(pages);
      const chunks = await count('content_chunks');
      expect(chunks).toBeGreaterThan(0);
      expect(await engine.backfillSearchVectors('chunks', { lang: 'english', checkpoint: chunkKey })).toBe(chunks);
      expect(await engine.backfillSearchVectors('chunks', { lang: 'english', checkpoint: chunkKey })).toBe(0);
    } finally {
      await engine.executeRaw(`DELETE FROM config WHERE key LIKE 'backfill.smoke-p6-g1-bf-%'`);
    }
  },

// end smoke: backfillSearchVectors

// smoke: continueDerivationSweep
  continueDerivationSweep: async () => {
    // A source with no purge record sweeps nothing; a purge record deletes only the derivations that restate the purged claim and is then removed.
    const src = 'smoke-p6-g1-sweep';
    const req = '66666666-6666-4666-8666-666666666601';
    const lim = { batchRows: 10, totalMs: 5000, statementMs: 5000, inlineMs: 1000, finalizeWaitMs: 500 };
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      expect(await engine.continueDerivationSweep(src, {}, lim)).toEqual({ deleted: 0, work: [] });
      const pageId = Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO pages(source_id, slug, type, title, compiled_truth) VALUES ($1, 'smoke-p6-g1/sweep', 'note', 't', 'x') RETURNING id`, [src]))[0].id);
      const zero = '00'.repeat(32);
      await engine.executeRaw(
        `INSERT INTO page_segment_derivations(page_id, pipeline, occurrence_id, pipeline_version, segment_sha256, context_hash, state, output)
         VALUES ($1, 'links', 1, 1, decode($2, 'hex'), decode($2, 'hex'), 'done', '{"text":"Alice plays oboe daily"}'::jsonb),
                ($1, 'links', 2, 1, decode($2, 'hex'), decode($2, 'hex'), 'done', '{"text":"bob plays tuba"}'::jsonb)`, [pageId, zero]);
      const forms = await engine.listDerivationClaimForms(['alice plays oboe']);
      const needles = forms.map((f: string) => ` ${f} `);
      const patterns = forms.map((f: string) => '%' + f.split(' ').join('%') + '%');
      await engine.executeRaw(
        `INSERT INTO page_segment_derivation_purges(request_id, source_id, needles, patterns, page_ids) VALUES ($1, $2, $3::text[], $4::text[], $5::int[])`,
        [req, src, needles, patterns, [pageId]]);
      const swept = await engine.continueDerivationSweep(src, { first: req }, lim);
      expect(swept.deleted).toBe(1);
      expect(swept.work).toEqual([{ pageId, scanned: 2, normalized: 1, deleted: 1 }]);
      const left = await engine.executeRaw<{ occurrence_id: string }>(`SELECT occurrence_id::text FROM page_segment_derivations WHERE page_id = $1`, [pageId]);
      expect(left.map((r) => r.occurrence_id)).toEqual(['2']);
      expect(await engine.executeRaw(`SELECT 1 FROM page_segment_derivation_purges WHERE request_id = $1`, [req])).toHaveLength(0);
    } finally {
      await engine.executeRaw(`DELETE FROM page_segment_derivation_purges WHERE request_id = $1`, [req]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },

// end smoke: continueDerivationSweep

// smoke: countAbandonedTakes
  countAbandonedTakes: async () => {
    // Only an active, strong (weight 0.7 or more) take whose since date is over 12 months old counts, scoped by source or across the brain.
    const src = 'smoke-p6-g1-abandoned';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const before = await engine.countAbandonedTakes(null);
      const pageId = Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO pages(source_id, slug, type, title, compiled_truth) VALUES ($1, 'smoke-p6-g1/abandoned', 'note', 't', 'x') RETURNING id`, [src]))[0].id);
      expect(await engine.countAbandonedTakes([src])).toBe(0);
      await engine.addTakesBatch([
        { page_id: pageId, row_num: 1, claim: 'old strong', kind: 'take', holder: 'world', weight: 0.9 },
        { page_id: pageId, row_num: 2, claim: 'recent strong', kind: 'take', holder: 'world', weight: 0.9 },
        { page_id: pageId, row_num: 3, claim: 'old weak', kind: 'take', holder: 'world', weight: 0.3 },
      ] as any);
      const takes = await engine.listTakes({ page_id: pageId });
      const idOf = (claim: string) => Number(takes.find((t: any) => t.claim === claim)!.id);
      await engine.executeRaw(`UPDATE takes SET since_date = '2020-03' WHERE id = ANY($1::bigint[])`, [[idOf('old strong'), idOf('old weak')]]);
      await engine.executeRaw(`UPDATE takes SET since_date = to_char(now(), 'YYYY-MM-DD') WHERE id = $1`, [idOf('recent strong')]);
      expect(await engine.countAbandonedTakes([src])).toBe(1);
      expect(await engine.countAbandonedTakes(null)).toBe(before + 1);
      expect(await engine.countAbandonedTakes(['smoke-p6-g1-no-such-source'])).toBe(0);
    } finally {
      await engine.executeRaw(`DELETE FROM takes WHERE page_id IN (SELECT id FROM pages WHERE source_id = $1)`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },

// end smoke: countAbandonedTakes

// smoke: countAppliedTakeGrades
  countAppliedTakeGrades: async () => {
    // Only cached take grades that were applied count, scoped by source or across the brain.
    const src = 'smoke-p6-g1-grades';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const before = await engine.countAppliedTakeGrades(null);
      const pageId = Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO pages(source_id, slug, type, title, compiled_truth) VALUES ($1, 'smoke-p6-g1/grades', 'note', 't', 'x') RETURNING id`, [src]))[0].id);
      await engine.addTakesBatch([
        { page_id: pageId, row_num: 1, claim: 'graded a', kind: 'take', holder: 'world', weight: 0.5 },
        { page_id: pageId, row_num: 2, claim: 'graded b', kind: 'take', holder: 'world', weight: 0.5 },
        { page_id: pageId, row_num: 3, claim: 'graded c', kind: 'take', holder: 'world', weight: 0.5 },
      ] as any);
      const takes = await engine.listTakes({ page_id: pageId });
      expect(await engine.countAppliedTakeGrades([src])).toBe(0);
      const grade = async (claim: string, applied: boolean, sig: string) => engine.executeRaw(
        `INSERT INTO take_grade_cache(take_id, prompt_version, judge_model_id, evidence_signature, verdict, confidence, applied)
         VALUES ($1, 'v', 'm', $2, 'correct', 0.9, $3)`, [Number(takes.find((t: any) => t.claim === claim)!.id), sig, applied]);
      await grade('graded a', true, 'smoke-p6-g1-s1');
      await grade('graded b', false, 'smoke-p6-g1-s2');
      await grade('graded c', true, 'smoke-p6-g1-s3');
      expect(await engine.countAppliedTakeGrades([src])).toBe(2);
      expect(await engine.countAppliedTakeGrades(null)).toBe(before + 2);
      expect(await engine.countAppliedTakeGrades(['smoke-p6-g1-no-such-source'])).toBe(0);
    } finally {
      await engine.executeRaw(`DELETE FROM take_grade_cache WHERE take_id IN (SELECT t.id FROM takes t JOIN pages p ON p.id = t.page_id WHERE p.source_id = $1)`, [src]);
      await engine.executeRaw(`DELETE FROM takes WHERE page_id IN (SELECT id FROM pages WHERE source_id = $1)`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },

// end smoke: countAppliedTakeGrades

// smoke: countAtomExtractionBacklog
  countAtomExtractionBacklog: async () => {
    // Live pages of the wanted types and size count; a source that opted out of atom extraction counts 0 unless the policy asks for excluded sources.
    const src = 'smoke-p6-g1-atoms';
    const opts = { sourceId: src, types: ['note'], minChars: 100, maxInputChars: 100000, connectorExclusion: null };
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      expect(await engine.countAtomExtractionBacklog(opts as any)).toBe(0);
      for (const slug of ['smoke-p6-g1/atom-a', 'smoke-p6-g1/atom-b']) {
        await engine.executeRaw(
          `INSERT INTO pages(source_id, slug, type, title, compiled_truth, frontmatter, content_hash) VALUES ($1, $2, 'note', 't', repeat('word ', 40), '{}'::jsonb, 'h-' || $2)`, [src, slug]);
      }
      expect(await engine.countAtomExtractionBacklog(opts as any)).toBe(2);
      expect(await engine.countAtomExtractionBacklog({ ...opts, types: ['task'] } as any)).toBe(0);
      expect(await engine.countAtomExtractionBacklog({ ...opts, minChars: 5000 } as any)).toBe(0);
      await engine.executeRaw(`UPDATE sources SET config = '{"extract_atoms":false}'::jsonb WHERE id = $1`, [src]);
      expect(await engine.countAtomExtractionBacklog(opts as any)).toBe(0);
      expect(await engine.countAtomExtractionBacklog({ ...opts, sourcePolicy: 'excluded' } as any)).toBe(2);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },

// end smoke: countAtomExtractionBacklog

// smoke: countBrainLivePages
  countBrainLivePages: async () => {
    // The count is every page that is not soft-deleted: a new page adds one, a soft delete takes it away again.
    const src = 'smoke-p6-g1-live';
    const live = async () => Number((await engine.executeRaw<{ n: string }>(`SELECT count(*)::text AS n FROM pages WHERE deleted_at IS NULL`))[0].n);
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const before = (await engine.countBrainLivePages())!;
      expect(before).toBe(await live());
      await engine.executeRaw(`INSERT INTO pages(source_id, slug, type, title, compiled_truth) VALUES ($1, 'smoke-p6-g1/live', 'note', 't', 'x')`, [src]);
      expect(await engine.countBrainLivePages()).toBe(before + 1);
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE source_id = $1`, [src]);
      expect(await engine.countBrainLivePages()).toBe(before);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },

// end smoke: countBrainLivePages

// smoke: countChunkColumnCoverage
  countChunkColumnCoverage: async () => {
    // Coverage is the share of all chunks whose vector column is set, with the chunk total: a new chunk set moves both.
    const src = 'smoke-p6-g1-colcov';
    const raw = async () => (await engine.executeRaw<{ total: string; covered: string }>(
      `SELECT count(*)::text AS total, count(embedding_image)::text AS covered FROM content_chunks`))[0];
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const before = await engine.countChunkColumnCoverage('embedding_image');
      expect(before.total).toBe(Number((await raw()).total));
      const pageId = Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO pages(source_id, slug, type, title, compiled_truth) VALUES ($1, 'smoke-p6-g1/colcov', 'note', 't', 'x') RETURNING id`, [src]))[0].id);
      await engine.executeRaw(
        `INSERT INTO content_chunks(page_id, chunk_index, chunk_text, embedding_image)
         VALUES ($1, 0, 'a', NULL), ($1, 1, 'b', array_fill(0.1::real, ARRAY[1024])::vector), ($1, 2, 'c', NULL)`, [pageId]);
      const after = await engine.countChunkColumnCoverage('embedding_image');
      const r = await raw();
      expect(after.total).toBe(before.total + 3);
      expect(after.total).toBe(Number(r.total));
      expect(after.pct).toBeCloseTo((100 * Number(r.covered)) / Number(r.total), 6);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },

// end smoke: countChunkColumnCoverage

// smoke: countChunkVectorCoverage
  countChunkVectorCoverage: async () => {
    // Coverage is counted per source: its chunk total and how many carry the named vector column.
    const src = 'smoke-p6-g1-veccov';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const pageId = Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO pages(source_id, slug, type, title, compiled_truth) VALUES ($1, 'smoke-p6-g1/veccov', 'note', 't', 'x') RETURNING id`, [src]))[0].id);
      await engine.executeRaw(
        `INSERT INTO content_chunks(page_id, chunk_index, chunk_text, embedding_image)
         VALUES ($1, 0, 'a', NULL), ($1, 1, 'b', array_fill(0.1::real, ARRAY[1024])::vector), ($1, 2, 'c', NULL)`, [pageId]);
      const mine = (rows: Array<{ source_id: string; total: number; covered: number }>) => rows.filter((r) => r.source_id === src);
      expect(mine(await engine.countChunkVectorCoverage('embedding_image'))).toEqual([{ source_id: src, total: 3, covered: 1 }]);
      expect(mine(await engine.countChunkVectorCoverage('embedding_multimodal'))).toEqual([{ source_id: src, total: 3, covered: 0 }]);
      const all = await engine.countChunkVectorCoverage('embedding_image');
      expect(all.map((r) => r.source_id)).toEqual(all.map((r) => r.source_id).sort());
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },

// end smoke: countChunkVectorCoverage

// smoke: countContextualCoverage
  countContextualCoverage: async () => {
    // Live pages chunked below the current chunker version count as drifted and unsealed, and those with no contextual mode as mode-null.
    const src = 'smoke-p6-g1-ctxcov';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      for (const slug of ['smoke-p6-g1/ctx-a', 'smoke-p6-g1/ctx-b']) {
        await engine.executeRaw(`INSERT INTO pages(source_id, slug, type, title, compiled_truth) VALUES ($1, $2, 'note', 't', 'x')`, [src, slug]);
      }
      await engine.executeRaw(`UPDATE pages SET chunker_version = 1 WHERE source_id = $1`, [src]);
      expect(await engine.countContextualCoverage(5, [src])).toEqual({ chunker_drift: 2, unsealed: 2, unsealed_code: 0, mode_null: 2 });
      expect((await engine.countContextualCoverage(1, [src])).chunker_drift).toBe(0);
      expect((await engine.countContextualCoverage(5, null)).chunker_drift).toBeGreaterThanOrEqual(2);
      expect(await engine.countContextualCoverage(5, ['smoke-p6-g1-no-such-source'])).toEqual({ chunker_drift: 0, unsealed: 0, unsealed_code: 0, mode_null: 0 });
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },

// end smoke: countContextualCoverage

// smoke: countJobsByStatus
  countJobsByStatus: async () => {
    // Jobs are counted per status, narrowed by any of name, queue and statuses; an absent field matches everything and an unknown name matches nothing.
    const q = 'smoke-p6-g1-cjs';
    const mk = async (status: string) => engine.executeRaw(
      `INSERT INTO minion_jobs (submission_authority, name, status, queue) VALUES ('{"version":1,"kind":"application"}'::jsonb, 'smoke-p6-g1-cjs-job', $1, $2)`, [status, q]);
    try {
      await mk('waiting'); await mk('waiting'); await mk('completed');
      const byStatus = (rows: Array<{ status: string; count: number }>) => Object.fromEntries(rows.map((r) => [r.status, Number(r.count)]));
      expect(byStatus(await engine.countJobsByStatus({ name: 'smoke-p6-g1-cjs-job' }))).toEqual({ waiting: 2, completed: 1 });
      expect(byStatus(await engine.countJobsByStatus({ queue: q, statuses: ['completed'] }))).toEqual({ completed: 1 });
      expect(await engine.countJobsByStatus({ name: 'smoke-p6-g1-cjs-no-such-job' })).toEqual([]);
      const everything = byStatus(await engine.countJobsByStatus({}));
      expect(everything.waiting).toBeGreaterThanOrEqual(2);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [q]);
    }
  },

// end smoke: countJobsByStatus

// smoke: countOpenJobsByOwner
  countOpenJobsByOwner: async () => {
    // A client's open count is its live (active or waiting) subagent jobs only: finished jobs, other job names and other clients do not count.
    const q = 'smoke-p6-g1-owner';
    const client = 'smoke-p6-g1-owner-client';
    const mk = async (name: string, status: string, owner: string) => Number((await engine.executeRaw<{ id: string }>(
      `INSERT INTO minion_jobs (submission_authority, name, status, queue, data, lock_token, lock_until)
       VALUES ('{"version":1,"kind":"application"}'::jsonb, $1, $2, $3, jsonb_build_object('__owner_client_id', $4::text),
               CASE WHEN $2 = 'active' THEN 'tok' END, CASE WHEN $2 = 'active' THEN now() + interval '1 minute' END) RETURNING id`,
      [name, status, q, owner]))[0].id);
    try {
      expect(await engine.countOpenJobsByOwner(client)).toBe(0);
      await mk('subagent', 'active', client);
      await mk('subagent', 'waiting', client);
      await mk('subagent', 'completed', client);
      await mk('smoke-p6-g1-owner-other', 'waiting', client);
      await mk('subagent', 'waiting', 'smoke-p6-g1-owner-client-2');
      expect(await engine.countOpenJobsByOwner(client)).toBe(2);
      expect(await engine.countOpenJobsByOwner('smoke-p6-g1-owner-client-2')).toBe(1);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [q]);
    }
  },

// end smoke: countOpenJobsByOwner

// smoke: countRecentCompletedJobs
  countRecentCompletedJobs: async () => {
    // Only jobs of the name that completed inside the window count, judged by their finish time.
    const q = 'smoke-p6-g1-rcc';
    const name = 'smoke-p6-g1-rcc-job';
    const mk = async (status: string, finished: string) => engine.executeRaw(
      `INSERT INTO minion_jobs (submission_authority, name, status, queue, finished_at) VALUES ('{"version":1,"kind":"application"}'::jsonb, $1, $2, $3, ${finished})`, [name, status, q]);
    try {
      expect(await engine.countRecentCompletedJobs(name, 60)).toBe(0);
      await mk('completed', 'now()');
      await mk('completed', `now() - interval '2 hours'`);
      await mk('failed', 'now()');
      expect(await engine.countRecentCompletedJobs(name, 60)).toBe(1);
      expect(await engine.countRecentCompletedJobs(name, 86400)).toBe(2);
      expect(await engine.countRecentCompletedJobs('smoke-p6-g1-rcc-other', 86400)).toBe(0);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [q]);
    }
  },

// end smoke: countRecentCompletedJobs

// smoke: countSegmentedMarkdownBodies
  countSegmentedMarkdownBodies: async () => {
    // A segmented page counts once its stored markdown is over 1000 characters with a heading; an inline page never does.
    const src = 'smoke-p6-g1-segmd';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const before = await engine.countSegmentedMarkdownBodies();
      const pageId = Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO pages(source_id, slug, type, title, compiled_truth) VALUES ($1, 'smoke-p6-g1/segmd', 'note', 't', 'x') RETURNING id`, [src]))[0].id);
      await engine.executeRaw(`INSERT INTO raw_data(page_id, source, data) VALUES ($1, 'smoke-p6-g1', $2::jsonb)`,
        [pageId, JSON.stringify({ content: '## Heading\n' + 'x'.repeat(1500) })]);
      expect(await engine.countSegmentedMarkdownBodies()).toBe(before);
      await engine.executeRaw(`UPDATE pages SET body_storage = 'segmented', compiled_truth = NULL, timeline = NULL, body_bytes = 1500 WHERE id = $1`, [pageId]);
      expect(await engine.countSegmentedMarkdownBodies()).toBe(before + 1);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },

// end smoke: countSegmentedMarkdownBodies

// smoke: countSegmentedRecentPages
  countSegmentedRecentPages: async () => {
    // Segmented pages are counted per source scope; an inline page and a source with no segmented page count 0.
    const src = 'smoke-p6-g1-segrecent';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const before = await engine.countSegmentedRecentPages(null);
      const pageId = Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO pages(source_id, slug, type, title, compiled_truth) VALUES ($1, 'smoke-p6-g1/segrecent', 'note', 't', 'x') RETURNING id`, [src]))[0].id);
      expect(await engine.countSegmentedRecentPages([src])).toBe(0);
      await engine.executeRaw(`UPDATE pages SET body_storage = 'segmented', compiled_truth = NULL, timeline = NULL, body_bytes = 10 WHERE id = $1`, [pageId]);
      expect(await engine.countSegmentedRecentPages([src])).toBe(1);
      expect(await engine.countSegmentedRecentPages(null)).toBe(before + 1);
      expect(await engine.countSegmentedRecentPages(['smoke-p6-g1-no-such-source'])).toBe(0);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },

// end smoke: countSegmentedRecentPages

// smoke: countTtlCancelledByName
  countTtlCancelledByName: async () => {
    // Cancelled jobs whose error text matches the pattern and that finished inside the window are counted per job name.
    const q = 'smoke-p6-g1-ttlc';
    const mk = async (name: string, text: string) => engine.executeRaw(
      `INSERT INTO minion_jobs (submission_authority, name, status, queue, error_text, finished_at) VALUES ('{"version":1,"kind":"application"}'::jsonb, $1, 'cancelled', $2, $3, now())`, [name, q, text]);
    try {
      await mk('smoke-p6-g1-ttlc-a', 'smoke-p6-g1 ttl: expired');
      await mk('smoke-p6-g1-ttlc-a', 'smoke-p6-g1 ttl: expired again');
      await mk('smoke-p6-g1-ttlc-b', 'smoke-p6-g1 other reason');
      const mine = (rows: Array<{ name: string; count: number }>) => rows.filter((r) => r.name.startsWith('smoke-p6-g1-ttlc')).map((r) => ({ name: r.name, count: Number(r.count) }));
      expect(mine(await engine.countTtlCancelledByName('smoke-p6-g1 ttl%', 600))).toEqual([{ name: 'smoke-p6-g1-ttlc-a', count: 2 }]);
      expect(mine(await engine.countTtlCancelledByName('smoke-p6-g1 ttl%', 0))).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [q]);
    }
  },

// end smoke: countTtlCancelledByName

// smoke: countTtlExpiredWaiting
  countTtlExpiredWaiting: async () => {
    // A waiting job counts once it has sat unchanged longer than the TTL in hours; a fresh job or another name does not.
    const q = 'smoke-p6-g1-ttlw';
    const name = 'smoke-p6-g1-ttlw-job';
    try {
      await engine.executeRaw(
        `INSERT INTO minion_jobs (submission_authority, name, status, queue, updated_at) VALUES ('{"version":1,"kind":"application"}'::jsonb, $1, 'waiting', $2, now() - interval '5 hours')`, [name, q]);
      await engine.executeRaw(
        `INSERT INTO minion_jobs (submission_authority, name, status, queue) VALUES ('{"version":1,"kind":"application"}'::jsonb, $1, 'waiting', $2)`, [name, q]);
      expect(await engine.countTtlExpiredWaiting(name, 2)).toBe(1);
      expect(await engine.countTtlExpiredWaiting(name, 10)).toBe(0);
      expect(await engine.countTtlExpiredWaiting('smoke-p6-g1-ttlw-none', 2)).toBe(0);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [q]);
    }
  },

// end smoke: countTtlExpiredWaiting

// smoke: delayActiveJob
  delayActiveJob: async () => {
    // An active job returns to delayed only for the token holding it, with its error text kept, its delay set and its lock cleared.
    const q = 'smoke-p6-g1-delay';
    try {
      const id = Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO minion_jobs (submission_authority, name, status, queue, lock_token, lock_until, started_at)
         VALUES ('{"version":1,"kind":"application"}'::jsonb, 'smoke-p6-g1-delay-job', 'active', $1, 'tok', now() + interval '1 minute', now()) RETURNING id`, [q]))[0].id);
      const spec = { errorText: 'smoke-p6-g1 deferred', delayMs: 60000, appendStack: true, clearTimeout: true };
      expect(await engine.delayActiveJob(id, 'wrong-token', spec)).toBeNull();
      const row: any = await engine.delayActiveJob(id, 'tok', spec);
      expect(row.status).toBe('delayed');
      expect(row.error_text).toBe('smoke-p6-g1 deferred');
      expect(row.lock_token).toBeNull();
      const wait = new Date(row.delay_until).getTime() - Date.now();
      expect(wait).toBeGreaterThan(30000);
      expect(wait).toBeLessThanOrEqual(61000);
      expect(row.stacktrace).toEqual(['smoke-p6-g1 deferred']);
      expect(await engine.delayActiveJob(id, 'tok', spec)).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [q]);
    }
  },

// end smoke: delayActiveJob

// smoke: deleteJobAttachment
  deleteJobAttachment: async () => {
    // Deleting an attachment answers true once and removes only that file; deleting it again, or a missing one, answers false.
    const q = 'smoke-p6-g1-delatt';
    try {
      const id = Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO minion_jobs (submission_authority, name, status, queue) VALUES ('{"version":1,"kind":"application"}'::jsonb, 'smoke-p6-g1-delatt-job', 'waiting', $1) RETURNING id`, [q]))[0].id);
      const att = (filename: string) => ({ filename, content_type: 'text/plain', bytes: new Uint8Array([1, 2, 3]), size_bytes: 3, sha256: 'smoke-p6-g1-sha' });
      await engine.insertJobAttachment(id, att('a.txt'));
      await engine.insertJobAttachment(id, att('b.txt'));
      expect(await engine.deleteJobAttachment(id, 'a.txt')).toBe(true);
      expect(await engine.deleteJobAttachment(id, 'a.txt')).toBe(false);
      expect(await engine.deleteJobAttachment(id, 'smoke-p6-g1-missing.txt')).toBe(false);
      expect(await engine.listJobAttachmentNames(id)).toEqual(['b.txt']);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [q]);
    }
  },

// end smoke: deleteJobAttachment

// smoke: deleteOauthCode
  deleteOauthCode: async () => {
    // An authorization code is deleted only when both its hash and its client match; every other code is left in place.
    const client = 'smoke-p6-g1-code-client';
    const other = 'smoke-p6-g1-code-other';
    const remaining = async () => (await engine.executeRaw<{ code_hash: string }>(
      `SELECT code_hash FROM oauth_codes WHERE client_id = $1 ORDER BY code_hash`, [client])).map((r) => r.code_hash);
    await engine.executeRaw(`INSERT INTO oauth_clients(client_id, client_name) VALUES ($1, 'smoke-p6-g1')`, [client]);
    try {
      await engine.executeRaw(
        `INSERT INTO oauth_codes(code_hash, client_id, scopes, code_challenge, redirect_uri, expires_at)
         VALUES ('smoke-p6-g1-code-1', $1, '{read}', 'ch', 'http://x', 1), ('smoke-p6-g1-code-2', $1, '{read}', 'ch', 'http://x', 1)`, [client]);
      expect(await engine.deleteOauthCode('smoke-p6-g1-code-1', other)).toBeUndefined();
      expect(await remaining()).toEqual(['smoke-p6-g1-code-1', 'smoke-p6-g1-code-2']);
      await engine.deleteOauthCode('smoke-p6-g1-code-1', client);
      expect(await remaining()).toEqual(['smoke-p6-g1-code-2']);
      await engine.deleteOauthCode('smoke-p6-g1-code-1', client);
      expect(await remaining()).toEqual(['smoke-p6-g1-code-2']);
    } finally {
      await engine.executeRaw(`DELETE FROM oauth_clients WHERE client_id = $1`, [client]);
    }
  },

// end smoke: deleteOauthCode

// smoke: deleteOrphanConnectorCheckpoint
  deleteOrphanConnectorCheckpoint: async () => {
    // An orphan checkpoint is deleted only while it is unloadable, unchanged since it was read and old enough; any other case leaves the row and answers false.
    const fp = 'smoke-p6-g1-orphan-fp';
    const bounds = { stateOp: 'managed-connector-state' };
    const check = (updated_at: string, fingerprint = fp) => ({ op: 'managed-connector' as const, fingerprint, updated_at });
    const present = async () => (await engine.executeRaw(`SELECT 1 FROM op_checkpoints WHERE op = 'managed-connector' AND fingerprint = $1`, [fp])).length;
    try {
      await engine.executeRaw(`INSERT INTO op_checkpoints(op, fingerprint) VALUES ('managed-connector', $1)`, [fp]);
      const read = (await engine.executeRaw<{ updated_at: string }>(`SELECT updated_at::text AS updated_at FROM op_checkpoints WHERE op = 'managed-connector' AND fingerprint = $1`, [fp]))[0].updated_at;
      expect(await engine.deleteOrphanConnectorCheckpoint(check(read, 'smoke-p6-g1-orphan-missing'), [], bounds)).toBe(false);
      expect(await engine.deleteOrphanConnectorCheckpoint(check(read), [fp], bounds)).toBe(false);
      expect(await engine.deleteOrphanConnectorCheckpoint(check('2001-01-01 00:00:00+00'), [], bounds)).toBe(false);
      expect(await engine.deleteOrphanConnectorCheckpoint(check(read), [], { ...bounds, minAgeDays: 5 })).toBe(false);
      expect(await engine.deleteOrphanConnectorCheckpoint(check(read), [], { ...bounds, before: '2001-01-01 00:00:00+00' })).toBe(false);
      expect(await present()).toBe(1);
      expect(await engine.deleteOrphanConnectorCheckpoint(check(read), [], bounds)).toBe(true);
      expect(await present()).toBe(0);
      expect(await engine.deleteOrphanConnectorCheckpoint(check(read), [], bounds)).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = 'managed-connector' AND fingerprint = $1`, [fp]);
    }
  },

// end smoke: deleteOrphanConnectorCheckpoint

// smoke: detachChildJob
  detachChildJob: async () => {
    // Detaching a child clears its parent link and leaves the job and its parent otherwise as they were.
    const q = 'smoke-p6-g1-detach';
    try {
      const mk = async (status: string, parent: number | null) => Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO minion_jobs (submission_authority, name, status, queue, parent_job_id) VALUES ('{"version":1,"kind":"application"}'::jsonb, 'smoke-p6-g1-detach-job', $1, $2, $3) RETURNING id`,
        [status, q, parent]))[0].id);
      const parent = await mk('waiting-children', null);
      const child = await mk('waiting', parent);
      const link = async () => (await engine.executeRaw<{ parent_job_id: string | null; status: string }>(`SELECT parent_job_id, status FROM minion_jobs WHERE id = $1`, [child]))[0];
      expect(Number((await link()).parent_job_id)).toBe(parent);
      expect(await engine.detachChildJob(child)).toBeUndefined();
      expect(await link()).toEqual({ parent_job_id: null, status: 'waiting' });
      expect((await engine.executeRaw<{ status: string }>(`SELECT status FROM minion_jobs WHERE id = $1`, [parent]))[0].status).toBe('waiting-children');
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [q]);
    }
  },

// end smoke: detachChildJob

// smoke: ensureFactsKeywordIndex
  ensureFactsKeywordIndex: async () => {
    // The facts keyword index is left alone when it already uses the language and swapped when it does not; the sequence ends on the language it started with.
    expect(await engine.ensureFactsKeywordIndex('english')).toBe('present');
    try {
      expect(await engine.ensureFactsKeywordIndex('simple')).toBe('swapped');
      expect(await engine.ensureFactsKeywordIndex('simple')).toBe('present');
    } finally {
      expect(await engine.ensureFactsKeywordIndex('english')).toBe('swapped');
    }
    expect(await engine.ensureFactsKeywordIndex('english')).toBe('present');
  },

// end smoke: ensureFactsKeywordIndex

// smoke: failParentJob
  failParentJob: async () => {
    // A parent waiting on its children is failed with the given text; a parent in any other status is left alone and answers null.
    const q = 'smoke-p6-g1-failpar';
    try {
      const mk = async (status: string) => Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO minion_jobs (submission_authority, name, status, queue) VALUES ('{"version":1,"kind":"application"}'::jsonb, 'smoke-p6-g1-failpar-job', $1, $2) RETURNING id`, [status, q]))[0].id);
      const waiting = await mk('waiting-children');
      const done = await mk('completed');
      expect(await engine.failParentJob(done, 'smoke-p6-g1 boom')).toBeNull();
      const row: any = await engine.failParentJob(waiting, 'smoke-p6-g1 boom');
      expect(row.status).toBe('failed');
      expect(row.error_text).toBe('smoke-p6-g1 boom');
      expect(await engine.failParentJob(waiting, 'smoke-p6-g1 again')).toBeNull();
      expect((await engine.executeRaw<{ status: string }>(`SELECT status FROM minion_jobs WHERE id = $1`, [done]))[0].status).toBe('completed');
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [q]);
    }
  },

// end smoke: failParentJob

// smoke: getFailedJobForRetry
  getFailedJobForRetry: async () => {
    // A failed job answers its name and data for a retry; a job in any other status, and a missing job, answer null.
    const q = 'smoke-p6-g1-retry';
    try {
      const mk = async (status: string) => Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO minion_jobs (submission_authority, name, status, queue, data) VALUES ('{"version":1,"kind":"application"}'::jsonb, 'smoke-p6-g1-retry-job', $1, $2, '{"k":"v"}'::jsonb) RETURNING id`, [status, q]))[0].id);
      const failed = await mk('failed');
      expect(await engine.getFailedJobForRetry(failed)).toEqual({ name: 'smoke-p6-g1-retry-job', data: { k: 'v' } });
      expect(await engine.getFailedJobForRetry(await mk('waiting'))).toBeNull();
      expect(await engine.getFailedJobForRetry(await mk('completed'))).toBeNull();
      expect(await engine.getFailedJobForRetry(2147483000)).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [q]);
    }
  },

// end smoke: getFailedJobForRetry

// smoke: getJobAttachment
  getJobAttachment: async () => {
    // An attachment reads back its metadata and content by job and filename; another filename or job answers null.
    const q = 'smoke-p6-g1-getatt';
    try {
      const mk = async () => Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO minion_jobs (submission_authority, name, status, queue) VALUES ('{"version":1,"kind":"application"}'::jsonb, 'smoke-p6-g1-getatt-job', 'waiting', $1) RETURNING id`, [q]))[0].id);
      const id = await mk();
      const other = await mk();
      expect(await engine.getJobAttachment(id, 'a.txt')).toBeNull();
      await engine.insertJobAttachment(id, { filename: 'a.txt', content_type: 'text/plain', bytes: new Uint8Array([1, 2, 3]), size_bytes: 3, sha256: 'smoke-p6-g1-sha' });
      const got: any = await engine.getJobAttachment(id, 'a.txt');
      expect(got.job_id).toBe(id);
      expect(got.filename).toBe('a.txt');
      expect(got.content_type).toBe('text/plain');
      expect(got.size_bytes).toBe(3);
      expect(got.sha256).toBe('smoke-p6-g1-sha');
      expect(Array.from(got.content as Uint8Array)).toEqual([1, 2, 3]);
      expect(await engine.getJobAttachment(id, 'b.txt')).toBeNull();
      expect(await engine.getJobAttachment(other, 'a.txt')).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [q]);
    }
  },

// end smoke: getJobAttachment

// smoke: hasSynopsisFrontmatterOverride
  hasSynopsisFrontmatterOverride: async () => {
    // A synopsis override counts only from a live markdown page of a source that trusts frontmatter overrides; the brain starts with none.
    const src = 'smoke-p6-g1-synopsis';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      expect(await engine.hasSynopsisFrontmatterOverride()).toBe(false);
      await engine.executeRaw(
        `INSERT INTO pages(source_id, slug, type, title, compiled_truth, frontmatter) VALUES ($1, 'smoke-p6-g1/synopsis', 'markdown', 't', 'x', '{"contextual_retrieval":"per_chunk_synopsis"}'::jsonb)`, [src]);
      expect(await engine.hasSynopsisFrontmatterOverride()).toBe(false);
      await engine.executeRaw(`UPDATE sources SET trust_frontmatter_overrides = true WHERE id = $1`, [src]);
      expect(await engine.hasSynopsisFrontmatterOverride()).toBe(true);
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE source_id = $1`, [src]);
      expect(await engine.hasSynopsisFrontmatterOverride()).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },

// end smoke: hasSynopsisFrontmatterOverride

// smoke: insertCanonicalTimelineRows
  insertCanonicalTimelineRows: async () => {
    // Timeline rows are inserted once per date, summary and source: a repeat keeps the first row, and an empty list writes nothing.
    const src = 'smoke-p6-g1-timeline';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const pageId = Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO pages(source_id, slug, type, title, compiled_truth) VALUES ($1, 'smoke-p6-g1/timeline', 'note', 't', 'x') RETURNING id`, [src]))[0].id);
      const rows = () => engine.executeRaw<{ date: string; summary: string; detail: string }>(
        `SELECT date::text AS date, summary, detail FROM timeline_entries WHERE page_id = $1 ORDER BY id`, [pageId]);
      expect(await engine.insertCanonicalTimelineRows(pageId, [])).toBeUndefined();
      expect(await rows()).toEqual([]);
      await engine.insertCanonicalTimelineRows(pageId, [
        { date: '2020-01-02', source: 'smoke-p6-g1', summary: 'one', detail: 'first' },
        { date: '2020-01-02', source: 'smoke-p6-g1', summary: 'one', detail: 'duplicate' },
        { date: '2020-01-03', source: 'smoke-p6-g1', summary: 'two', detail: 'second' },
      ]);
      expect(await rows()).toEqual([
        { date: '2020-01-02', summary: 'one', detail: 'first' },
        { date: '2020-01-03', summary: 'two', detail: 'second' },
      ]);
      await engine.insertCanonicalTimelineRows(pageId, [{ date: '2020-01-02', source: 'smoke-p6-g1', summary: 'one', detail: 'again' }]);
      expect(await rows()).toHaveLength(2);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },

// end smoke: insertCanonicalTimelineRows

// smoke: insertJobAttachment
  insertJobAttachment: async () => {
    // An attachment is stored with its metadata and answers that metadata without its content; a second file of the same name is refused.
    const q = 'smoke-p6-g1-insatt';
    try {
      const id = Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO minion_jobs (submission_authority, name, status, queue) VALUES ('{"version":1,"kind":"application"}'::jsonb, 'smoke-p6-g1-insatt-job', 'waiting', $1) RETURNING id`, [q]))[0].id);
      const att = { filename: 'a.txt', content_type: 'text/plain', bytes: new Uint8Array([1, 2, 3]), size_bytes: 3, sha256: 'smoke-p6-g1-sha' };
      const row: any = await engine.insertJobAttachment(id, att);
      expect(row.job_id).toBe(id);
      expect(row.filename).toBe('a.txt');
      expect(row.size_bytes).toBe(3);
      expect(row.sha256).toBe('smoke-p6-g1-sha');
      expect(row.storage_uri).toBeNull();
      expect(row.content).toBeUndefined();
      await expect(engine.insertJobAttachment(id, att)).rejects.toThrow();
      expect(await engine.listJobAttachmentNames(id)).toEqual(['a.txt']);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [q]);
    }
  },

// end smoke: insertJobAttachment

// smoke: issueOauthTokens
  issueOauthTokens: async () => {
    // Tokens are stored with their type, scopes, expiry and resource; an empty list writes nothing, a repeated hash and an unknown client are refused.
    const client = 'smoke-p6-g1-tok-client';
    const now = Math.floor(Date.now() / 1000);
    const token = { token_hash: 'smoke-p6-g1-tok-1', token_type: 'access' as const, client_id: client, scopes: ['read', 'write'], expires_at: now + 3600, resource: null, created_at: now };
    await engine.executeRaw(`INSERT INTO oauth_clients(client_id, client_name) VALUES ($1, 'smoke-p6-g1')`, [client]);
    try {
      expect(await engine.issueOauthTokens([])).toBeUndefined();
      expect(await engine.executeRaw(`SELECT 1 FROM oauth_tokens WHERE client_id = $1`, [client])).toHaveLength(0);
      await engine.issueOauthTokens([token, { ...token, token_hash: 'smoke-p6-g1-tok-2', token_type: 'refresh' as const, resource: 'http://smoke-p6-g1/r' }]);
      const rows = await engine.executeRaw<{ token_hash: string; token_type: string; scopes: string[]; expires_at: string | number; resource: string | null }>(
        `SELECT token_hash, token_type, scopes, expires_at, resource FROM oauth_tokens WHERE client_id = $1 ORDER BY token_hash`, [client]);
      expect(rows.map((r) => [r.token_hash, r.token_type, r.resource])).toEqual([['smoke-p6-g1-tok-1', 'access', null], ['smoke-p6-g1-tok-2', 'refresh', 'http://smoke-p6-g1/r']]);
      expect(rows[0].scopes).toEqual(['read', 'write']);
      expect(Number(rows[0].expires_at)).toBe(now + 3600);
      await expect(engine.issueOauthTokens([token])).rejects.toThrow();
      await expect(engine.issueOauthTokens([{ ...token, token_hash: 'smoke-p6-g1-tok-3', client_id: 'smoke-p6-g1-tok-no-client' }])).rejects.toThrow();
      expect(await engine.executeRaw(`SELECT 1 FROM oauth_tokens WHERE client_id = $1`, [client])).toHaveLength(2);
    } finally {
      await engine.executeRaw(`DELETE FROM oauth_clients WHERE client_id = $1`, [client]);
    }
  },

// end smoke: issueOauthTokens

// smoke: listAtomBacklogSourceIds
  listAtomBacklogSourceIds: async () => {
    // A source is listed once it has a live page, in byte order of its id; a source whose only page is soft-deleted is not listed.
    const live = 'smoke-p6-g1-backlog-live';
    const gone = 'smoke-p6-g1-backlog-gone';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [live, gone]);
    try {
      await engine.executeRaw(`INSERT INTO pages(source_id, slug, type, title, compiled_truth) VALUES ($1, 'smoke-p6-g1/backlog', 'note', 't', 'x')`, [live]);
      await engine.executeRaw(`INSERT INTO pages(source_id, slug, type, title, compiled_truth, deleted_at) VALUES ($1, 'smoke-p6-g1/backlog', 'note', 't', 'x', now())`, [gone]);
      const ids = (await engine.listAtomBacklogSourceIds()).map((r) => r.source_id);
      expect(ids).toContain('default');
      expect(ids).toContain(live);
      expect(ids).not.toContain(gone);
      expect(ids).toEqual([...ids].sort());
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = ANY($1::text[])`, [[live, gone]]);
    }
  },

// end smoke: listAtomBacklogSourceIds

// smoke: listClearDependents
  listClearDependents: async () => {
    // A private page's clear exposes the page that declares it in derived_from; once the label is gone nothing more is exposed.
    const src = 'smoke-p6-g1-dependents';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const mk = async (slug: string, frontmatter: string) => Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO pages(source_id, slug, type, title, compiled_truth, frontmatter) VALUES ($1, $2, 'note', 't', 'x', $3::jsonb) RETURNING id`, [src, slug, frontmatter]))[0].id);
      const origin = await mk('smoke-p6-g1/dep-origin', '{"visibility":"private"}');
      const derived = await mk('smoke-p6-g1/dep-derived', '{"derived_from":["smoke-p6-g1/dep-origin"]}');
      await mk('smoke-p6-g1/dep-plain', '{}');
      const cleared = { ids: [origin], sourceIds: [src], slugs: ['smoke-p6-g1/dep-origin'], keys: ['visibility'] };
      const rows = await engine.listClearDependents(cleared, 5000);
      expect(rows.map((r) => [Number(r.id), Number(r.cleared_id), r.category])).toEqual([[derived, origin, 'derived_from']]);
      await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter - 'visibility' WHERE id = $1`, [origin]);
      expect(await engine.listClearDependents(cleared, 5000)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },

// end smoke: listClearDependents

// smoke: listContextualRetrievalModes
  listContextualRetrievalModes: async () => {
    // Only the named pages that store a contextual-retrieval mode are listed, each with its mode.
    const src = 'smoke-p6-g1-modes';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const mk = async (slug: string) => Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO pages(source_id, slug, type, title, compiled_truth) VALUES ($1, $2, 'note', 't', 'x') RETURNING id`, [src, slug]))[0].id);
      const withMode = await mk('smoke-p6-g1/mode-a');
      const without = await mk('smoke-p6-g1/mode-b');
      expect(await engine.listContextualRetrievalModes([withMode, without], 5000)).toEqual([]);
      await engine.executeRaw(`UPDATE pages SET contextual_retrieval_mode = 'per_chunk_synopsis' WHERE id = $1`, [withMode]);
      expect(await engine.listContextualRetrievalModes([withMode, without], 5000)).toEqual([{ id: withMode, mode: 'per_chunk_synopsis' }]);
      expect(await engine.listContextualRetrievalModes([without], 5000)).toEqual([]);
      expect(await engine.listContextualRetrievalModes([], 5000)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },

// end smoke: listContextualRetrievalModes

// smoke: listEmbeddingStores
  listEmbeddingStores: async () => {
    // The stores with an embedding column come back in the fixed primary-store order.
    expect(await engine.listEmbeddingStores()).toEqual(['content_chunks', 'facts', 'query_cache', 'takes']);
  },

// end smoke: listEmbeddingStores

// smoke: listGitImageHoldCounts
  listGitImageHoldCounts: async () => {
    // A source's hold summary reports its image-hold count under the source id; sources with no summary and an empty scope report nothing.
    const src = 'smoke-p6-g1-holds';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      expect(await engine.listGitImageHoldCounts([src])).toEqual([]);
      await engine.executeRaw(
        `INSERT INTO op_checkpoints(op, fingerprint, completed_keys) SELECT 'sync-hold-summary', s.id || ':' || s.incarnation::text, '[{"images":2}]'::jsonb FROM sources s WHERE s.id = $1`, [src]);
      expect(await engine.listGitImageHoldCounts([src])).toEqual([{ source_id: src, images: 2 }]);
      expect(await engine.listGitImageHoldCounts(['default'])).toEqual([]);
      expect(await engine.listGitImageHoldCounts([])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = 'sync-hold-summary' AND fingerprint LIKE $1`, [`${src}:%`]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },

// end smoke: listGitImageHoldCounts

// smoke: listHostTopologyRows
  listHostTopologyRows: async () => {
    // A host's topology lists the worktrees bound to it with their paths, owner state and generation; an unknown host lists none.
    const host = '11111111-1111-4111-8111-111111111101';
    let wt = '';
    try {
      wt = (await engine.executeRaw<{ id: string }>(`INSERT INTO persistence_worktrees DEFAULT VALUES RETURNING id`))[0].id;
      expect(await engine.listHostTopologyRows(host)).toEqual([]);
      await engine.executeRaw(`INSERT INTO persistence_host_bindings(worktree_id, host_id, local_path, coordination_path) VALUES ($1, $2, '/smoke-p6-g1/wt', '/smoke-p6-g1/wt/.coord')`, [wt, host]);
      expect(await engine.listHostTopologyRows(host)).toEqual([
        { worktree_id: wt, owner_host_id: null, owner_epoch: 0, state: 'active', topology_generation: 1, local_path: '/smoke-p6-g1/wt', coordination_path: '/smoke-p6-g1/wt/.coord' },
      ]);
      expect(await engine.listHostTopologyRows('11111111-1111-4111-8111-111111111102')).toEqual([]);
    } finally {
      if (wt) {
        await engine.executeRaw(`DELETE FROM persistence_host_bindings WHERE worktree_id = $1`, [wt]);
        await engine.executeRaw(`DELETE FROM persistence_worktrees WHERE id = $1`, [wt]);
      }
    }
  },

// end smoke: listHostTopologyRows

// smoke: listJobAttachmentNames
  listJobAttachmentNames: async () => {
    // A missing job answers null; a job with no attachment answers an empty list; a job with files lists their names.
    const q = 'smoke-p6-g1-attnames';
    try {
      const id = Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO minion_jobs (submission_authority, name, status, queue) VALUES ('{"version":1,"kind":"application"}'::jsonb, 'smoke-p6-g1-attnames-job', 'waiting', $1) RETURNING id`, [q]))[0].id);
      expect(await engine.listJobAttachmentNames(2147483000)).toBeNull();
      expect(await engine.listJobAttachmentNames(id)).toEqual([]);
      await engine.insertJobAttachment(id, { filename: 'a.txt', content_type: 'text/plain', bytes: new Uint8Array([1]), size_bytes: 1, sha256: 'smoke-p6-g1-sha' });
      expect(await engine.listJobAttachmentNames(id)).toEqual(['a.txt']);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [q]);
    }
  },

// end smoke: listJobAttachmentNames

// smoke: listJobAttachments
  listJobAttachments: async () => {
    // A job's attachments list their metadata oldest first, without the content; another job lists none.
    const q = 'smoke-p6-g1-atts';
    try {
      const mk = async () => Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO minion_jobs (submission_authority, name, status, queue) VALUES ('{"version":1,"kind":"application"}'::jsonb, 'smoke-p6-g1-atts-job', 'waiting', $1) RETURNING id`, [q]))[0].id);
      const id = await mk();
      const other = await mk();
      expect(await engine.listJobAttachments(id)).toEqual([]);
      await engine.insertJobAttachment(id, { filename: 'a.txt', content_type: 'text/plain', bytes: new Uint8Array([1, 2]), size_bytes: 2, sha256: 'smoke-p6-g1-sha-a' });
      await engine.insertJobAttachment(id, { filename: 'b.bin', content_type: 'application/octet-stream', bytes: new Uint8Array([3]), size_bytes: 1, sha256: 'smoke-p6-g1-sha-b' });
      const rows: any[] = await engine.listJobAttachments(id);
      expect(rows.map((r) => [r.filename, r.content_type, r.size_bytes, r.sha256])).toEqual([
        ['a.txt', 'text/plain', 2, 'smoke-p6-g1-sha-a'],
        ['b.bin', 'application/octet-stream', 1, 'smoke-p6-g1-sha-b'],
      ]);
      expect(rows.every((r) => r.content === undefined && r.job_id === id)).toBe(true);
      expect(await engine.listJobAttachments(other)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [q]);
    }
  },

// end smoke: listJobAttachments

// smoke: listJobPage
  listJobPage: async () => {
    // Jobs page newest first and a cursor of the last row's micros and id continues after it; name and status filters narrow the page.
    const q = 'smoke-p6-g1-page';
    const name = 'smoke-p6-g1-page-job';
    try {
      const mk = async (status: string) => Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO minion_jobs (submission_authority, name, status, queue) VALUES ('{"version":1,"kind":"application"}'::jsonb, $1, $2, $3) RETURNING id`, [name, status, q]))[0].id);
      const ids = [await mk('waiting'), await mk('failed'), await mk('waiting')];
      const first: any[] = await engine.listJobPage({ name, limit: 2 } as any);
      expect(first.map((r) => Number(r.id))).toEqual([ids[2], ids[1]]);
      const last = first[first.length - 1];
      expect(typeof last.created_us).toBe('string');
      const next: any[] = await engine.listJobPage({ name, limit: 2, cursor: { micros: last.created_us, id: last.id } } as any);
      expect(next.map((r) => Number(r.id))).toEqual([ids[0]]);
      expect((await engine.listJobPage({ name, status: 'failed', limit: 5 } as any)).map((r: any) => Number(r.id))).toEqual([ids[1]]);
      expect(await engine.listJobPage({ name: 'smoke-p6-g1-page-none', limit: 5 } as any)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [q]);
    }
  },

// end smoke: listJobPage

// smoke: listLabelledPages
  listLabelledPages: async () => {
    // Live pages of the sources that carry a private label are listed after a page id, optionally narrowed to given ids; public pages never are.
    const src = 'smoke-p6-g1-labelled';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const mk = async (slug: string, frontmatter: string, deleted = false) => Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO pages(source_id, slug, type, title, compiled_truth, frontmatter, deleted_at) VALUES ($1, $2, 'note', 't', 'x', $3::jsonb, CASE WHEN $4 THEN now() END) RETURNING id`,
        [src, slug, frontmatter, deleted]))[0].id);
      const priv = await mk('smoke-p6-g1/label-priv', '{"visibility":"private"}');
      const pub = await mk('smoke-p6-g1/label-pub', '{}');
      await mk('smoke-p6-g1/label-gone', '{"visibility":"private"}', true);
      const rows = await engine.listLabelledPages([src], 0, null, 5000);
      expect(rows.map((r) => [r.id, r.source_id, r.slug, r.type])).toEqual([[priv, src, 'smoke-p6-g1/label-priv', 'note']]);
      expect(rows[0].frontmatter).toEqual({ visibility: 'private' });
      expect(rows[0].git).toBe(false);
      expect(rows[0].chars).toBe(0);
      expect(typeof rows[0].revision).toBe('string');
      expect(await engine.listLabelledPages([src], priv, null, 5000)).toEqual([]);
      expect(await engine.listLabelledPages([src], 0, [pub], 5000)).toEqual([]);
      expect((await engine.listLabelledPages([src], 0, [priv, pub], 5000)).map((r) => r.id)).toEqual([priv]);
      expect(await engine.listLabelledPages(['smoke-p6-g1-no-such-source'], 0, null, 5000)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },

// end smoke: listLabelledPages

// smoke: listLiveLabelRows
  listLiveLabelRows: async () => {
    // The named live pages come back in id order with their label fields; a missing or soft-deleted page is absent.
    const src = 'smoke-p6-g1-liverows';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const mk = async (slug: string, frontmatter: string, deleted = false) => Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO pages(source_id, slug, type, title, compiled_truth, frontmatter, deleted_at) VALUES ($1, $2, 'note', 't', 'x', $3::jsonb, CASE WHEN $4 THEN now() END) RETURNING id`,
        [src, slug, frontmatter, deleted]))[0].id);
      const a = await mk('smoke-p6-g1/live-a', '{"visibility":"private"}');
      const b = await mk('smoke-p6-g1/live-b', '{}');
      const gone = await mk('smoke-p6-g1/live-gone', '{}', true);
      const rows = await engine.listLiveLabelRows([b, a, gone, 2147483000], 5000);
      expect(rows.map((r) => [r.id, r.slug, r.source_id])).toEqual([[a, 'smoke-p6-g1/live-a', src], [b, 'smoke-p6-g1/live-b', src]]);
      expect(rows[0].frontmatter).toEqual({ visibility: 'private' });
      expect(await engine.listLiveLabelRows([], 5000)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },

// end smoke: listLiveLabelRows

// smoke: listOpenJobIdsInQueue
  listOpenJobIdsInQueue: async () => {
    // A queue's open jobs (waiting, active, delayed, waiting-children, paused) are listed by id; finished jobs and other queues' jobs are not.
    const q = 'smoke-p6-g1-open';
    try {
      const mk = async (status: string, queue: string) => Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO minion_jobs (submission_authority, name, status, queue, lock_token, lock_until)
         VALUES ('{"version":1,"kind":"application"}'::jsonb, 'smoke-p6-g1-open-job', $1, $2, CASE WHEN $1 = 'active' THEN 'tok' END, CASE WHEN $1 = 'active' THEN now() + interval '1 minute' END) RETURNING id`, [status, queue]))[0].id);
      expect(await engine.listOpenJobIdsInQueue(q)).toEqual([]);
      const open = [await mk('waiting', q), await mk('active', q), await mk('delayed', q), await mk('waiting-children', q), await mk('paused', q)];
      await mk('completed', q); await mk('failed', q); await mk('cancelled', q);
      await mk('waiting', `${q}-other`);
      expect(await engine.listOpenJobIdsInQueue(q)).toEqual(open);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue LIKE 'smoke-p6-g1-open%'`);
    }
  },

// end smoke: listOpenJobIdsInQueue

// smoke: listOpenPassCheckpointBlockers
  listOpenPassCheckpointBlockers: async () => {
    // An open pass checkpoint blocks its worktree when a queued checkpoint request of that pass exists; the scope narrows by source.
    const src = 'smoke-p6-g1-passblock';
    const op = 'smoke-p6-g1-pass-op';
    let wt = '';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const inc = (await engine.executeRaw<{ incarnation: string }>(`SELECT incarnation::text AS incarnation FROM sources WHERE id = $1`, [src]))[0].incarnation;
      wt = (await engine.executeRaw<{ id: string }>(`INSERT INTO persistence_worktrees DEFAULT VALUES RETURNING id`))[0].id;
      await engine.executeRaw(`INSERT INTO persistence_source_bindings(source_id, source_incarnation, worktree_id, relative_path) VALUES ($1, $2, $3, 'rel/p')`, [src, inc, wt]);
      expect(await engine.listOpenPassCheckpointBlockers(op, [src])).toEqual([]);
      await engine.executeRaw(`INSERT INTO op_checkpoints(op, fingerprint, completed_keys) VALUES ($1, $2, $3::jsonb)`,
        [op, `${src}:${inc}`, JSON.stringify([{ telemetry: { outcome: 'open', pass_id: 'pass-1' } }])]);
      expect(await engine.listOpenPassCheckpointBlockers(op, [src])).toEqual([]);
      const requestId = (await engine.executeRaw<{ request_id: string }>(
        `INSERT INTO persistence_requests(principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, worktree_id, digest, authority, intent_bytes, terminal_reservation, state, intent)
         VALUES ('application', 'smoke-p6-g1', gen_random_uuid(), 'put_page', $1, $2, 'smoke-p6-g1/cp', $3, 'smoke-p6-g1-digest', '{}'::jsonb, 10, 100, 'queued', '{"kind":"managed_sync_checkpoint","passId":"pass-1"}'::jsonb)
         RETURNING request_id::text AS request_id`, [src, inc, wt]))[0].request_id;
      expect(await engine.listOpenPassCheckpointBlockers(op, [src])).toEqual([{ source_id: src, worktree_id: wt, checkpoint: requestId }]);
      expect(await engine.listOpenPassCheckpointBlockers(op, null)).toContainEqual({ source_id: src, worktree_id: wt, checkpoint: requestId });
      expect(await engine.listOpenPassCheckpointBlockers(op, ['smoke-p6-g1-no-such-source'])).toEqual([]);
      expect(await engine.listOpenPassCheckpointBlockers('smoke-p6-g1-other-op', [src])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = $1`, [op]);
      if (wt) {
        await engine.executeRaw(`DELETE FROM persistence_requests WHERE worktree_id = $1`, [wt]);
        await engine.executeRaw(`DELETE FROM persistence_source_bindings WHERE worktree_id = $1`, [wt]);
        await engine.executeRaw(`DELETE FROM persistence_worktrees WHERE id = $1`, [wt]);
      }
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },

// end smoke: listOpenPassCheckpointBlockers

// smoke: listOwnedPrivateQueues
  listOwnedPrivateQueues: async () => {
    // Only dream-inline queues with an open job that carries owner or lease metadata are listed; a plain queue and an ownerless dream-inline queue are not.
    const owned = 'dream-inline-smoke-p6-g1-owned';
    const bare = 'dream-inline-smoke-p6-g1-bare';
    const plain = 'smoke-p6-g1-plain';
    try {
      const mk = async (queue: string, status: string, owner: number | null) => Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO minion_jobs (submission_authority, name, status, queue, lock_token, lock_until, private_queue_owner_job_id, private_queue_owner_token, private_queue_lease_until)
         VALUES ('{"version":1,"kind":"application"}'::jsonb, 'smoke-p6-g1-owned-job', $1, $2, CASE WHEN $1 = 'active' THEN 'tok' END, CASE WHEN $1 = 'active' THEN now() + interval '1 minute' END,
                 $3::integer, CASE WHEN $3::integer IS NOT NULL THEN 'owner-tok' END, CASE WHEN $3::integer IS NOT NULL THEN now() + interval '1 minute' END) RETURNING id`,
        [status, queue, owner]))[0].id);
      const owner = await mk(owned, 'active', null);
      await mk(owned, 'waiting', owner);
      await mk(bare, 'waiting', null);
      await mk(plain, 'waiting', null);
      const listed = await engine.listOwnedPrivateQueues(1000);
      expect(listed).toContain(owned);
      expect(listed).not.toContain(bare);
      expect(listed).not.toContain(plain);
      expect(listed.every((name) => name.startsWith('dream-inline-'))).toBe(true);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = ANY($1::text[])`, [[owned, bare, plain]]);
    }
  },

// end smoke: listOwnedPrivateQueues

// smoke: listPageAccessKeys
  listPageAccessKeys: async () => {
    // Each named page lists the readers, folder rule and readable_by it carries, and whether it is world-readable; a missing id is absent.
    const src = 'smoke-p6-g1-access';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const mk = async (slug: string, frontmatter: string) => Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO pages(source_id, slug, type, title, compiled_truth, frontmatter) VALUES ($1, $2, 'note', 't', 'x', $3::jsonb) RETURNING id`, [src, slug, frontmatter]))[0].id);
      const restricted = await mk('smoke-p6-g1/access-restricted', '{"readable_by":["alice"]}');
      const open = await mk('smoke-p6-g1/access-open', '{}');
      expect(await engine.listPageAccessKeys([])).toEqual([]);
      const rows = await engine.listPageAccessKeys([restricted, open, 2147483000]);
      const byId = new Map(rows.map((r) => [Number(r.id), r]));
      expect(byId.size).toBe(2);
      expect(byId.get(restricted)).toMatchObject({ readers: ['member:alice'], folder: null, readable_by: ['alice'], world: true });
      expect(byId.get(open)).toMatchObject({ readers: null, folder: null, readable_by: null, world: true });
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },

// end smoke: listPageAccessKeys

// smoke: listPageQuoteTiers
  listPageQuoteTiers: async () => {
    // Pages are looked up by id, or by slug within listed sources (live only); each answers its type and trust tier, and an empty id list answers nothing.
    const src = 'smoke-p6-g1-quote';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const mk = async (slug: string, deleted: boolean) => Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO pages(source_id, slug, type, title, compiled_truth, deleted_at) VALUES ($1, $2, 'note', 't', 'x', CASE WHEN $3 THEN now() END) RETURNING id`, [src, slug, deleted]))[0].id);
      const live = await mk('smoke-p6-g1/quote-live', false);
      const gone = await mk('smoke-p6-g1/quote-gone', true);
      const byIds = await engine.listPageQuoteTiers({ ids: [live, gone] });
      expect(byIds.map((r) => [Number(r.id), r.type, r.trust_tier]).sort()).toEqual([[live, 'note', 'unknown']].concat([[gone, 'note', 'unknown']]).sort());
      expect((await engine.listPageQuoteTiers({ slug: 'smoke-p6-g1/quote-live', sourceIds: [src] })).map((r) => Number(r.id))).toEqual([live]);
      expect(await engine.listPageQuoteTiers({ slug: 'smoke-p6-g1/quote-gone', sourceIds: [src] })).toEqual([]);
      expect(await engine.listPageQuoteTiers({ slug: 'smoke-p6-g1/quote-live', sourceIds: ['smoke-p6-g1-no-such-source'] })).toEqual([]);
      expect(await engine.listPageQuoteTiers({ ids: [] })).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },

// end smoke: listPageQuoteTiers

// smoke: listPageTypePairs
  listPageTypePairs: async () => {
    // Each (source, type) pair of the brain's pages is listed: the seeded note pages and a new source's new type.
    const src = 'smoke-p6-g1-typepairs';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const pairs = async () => (await engine.listPageTypePairs()).map((r) => `${r.source_id}/${r.type}`);
      expect(await pairs()).toContain('default/note');
      expect(await pairs()).not.toContain(`${src}/smoke-p6-g1-type`);
      await engine.executeRaw(`INSERT INTO pages(source_id, slug, type, title, compiled_truth) VALUES ($1, 'smoke-p6-g1/typepairs', 'smoke-p6-g1-type', 't', 'x')`, [src]);
      const after = await pairs();
      expect(after).toContain(`${src}/smoke-p6-g1-type`);
      expect(after).toContain('default/note');
      expect(new Set(after).size).toBe(after.length);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },

// end smoke: listPageTypePairs

// smoke: listRecentFailedJobErrors
  listRecentFailedJobErrors: async () => {
    // Failed and dead jobs updated inside the window are listed with their last error; completed jobs and older failures are not.
    const q = 'smoke-p6-g1-failerr';
    try {
      const mk = async (status: string, text: string, age: string) => Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO minion_jobs (submission_authority, name, status, queue, error_text, updated_at)
         VALUES ('{"version":1,"kind":"application"}'::jsonb, 'smoke-p6-g1-failerr-job', $1, $2, $3, now() - $4::interval) RETURNING id`, [status, q, text, age]))[0].id);
      const failed = await mk('failed', 'smoke-p6-g1 failed error', '0 seconds');
      const dead = await mk('dead', 'smoke-p6-g1 dead error', '0 seconds');
      await mk('completed', 'smoke-p6-g1 completed error', '0 seconds');
      await mk('failed', 'smoke-p6-g1 old error', '2 days');
      const mine = (await engine.listRecentFailedJobErrors(600)).filter((r) => String(r.last_error ?? '').startsWith('smoke-p6-g1'));
      expect(mine.map((r) => [Number(r.id), r.last_error]).sort()).toEqual([[failed, 'smoke-p6-g1 failed error'], [dead, 'smoke-p6-g1 dead error']].sort());
      const wider = (await engine.listRecentFailedJobErrors(3 * 86400)).filter((r) => String(r.last_error ?? '').startsWith('smoke-p6-g1'));
      expect(wider).toHaveLength(3);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [q]);
    }
  },

// end smoke: listRecentFailedJobErrors

// smoke: listRecentPageBodies
  listRecentPageBodies: async () => {
    // A source scope lists only that source's live page bodies (compiled truth and timeline); soft-deleted pages are left out.
    const src = 'smoke-p6-g1-bodies';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      expect(await engine.listRecentPageBodies([src])).toEqual([]);
      await engine.executeRaw(`INSERT INTO pages(source_id, slug, type, title, compiled_truth, timeline) VALUES ($1, 'smoke-p6-g1/body-a', 'note', 't', 'smoke-p6-g1 truth a', 'smoke-p6-g1 timeline a')`, [src]);
      await engine.executeRaw(`INSERT INTO pages(source_id, slug, type, title, compiled_truth, timeline) VALUES ($1, 'smoke-p6-g1/body-b', 'note', 't', 'smoke-p6-g1 truth b', '')`, [src]);
      await engine.executeRaw(`INSERT INTO pages(source_id, slug, type, title, compiled_truth, timeline, deleted_at) VALUES ($1, 'smoke-p6-g1/body-c', 'note', 't', 'smoke-p6-g1 truth c', '', now())`, [src]);
      const scoped = await engine.listRecentPageBodies([src]);
      expect(scoped.map((r) => [r.compiled_truth, r.timeline]).sort()).toEqual([['smoke-p6-g1 truth a', 'smoke-p6-g1 timeline a'], ['smoke-p6-g1 truth b', '']]);
      const all = await engine.listRecentPageBodies(null);
      expect(all.map((r) => r.compiled_truth)).toContain('smoke-p6-g1 truth a');
      expect(all.map((r) => r.compiled_truth)).not.toContain('smoke-p6-g1 truth c');
      expect(all.length).toBeGreaterThan(scoped.length);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },

// end smoke: listRecentPageBodies

// smoke: listRecentSynthesisCompletions
  listRecentSynthesisCompletions: async () => {
    // Completed v2 synthesis keys of a source are listed with their finish time from live jobs and from the archive, inside the window only.
    const src = 'smoke-p6-g1-synthrecent';
    const q = 'smoke-p6-g1-synthrecent-q';
    try {
      const mk = async (key: string, age: string) => engine.executeRaw(
        `INSERT INTO minion_jobs (submission_authority, name, status, queue, data, idempotency_key, finished_at)
         VALUES ('{"version":1,"kind":"application"}'::jsonb, 'subagent', 'completed', $1, jsonb_build_object('source_id', $2::text), $3, now() - $4::interval)`, [q, src, key, age]);
      await mk('dream:synth-v2:smoke-p6-g1-recent', '0 seconds');
      await mk('dream:synth-v2:smoke-p6-g1-stale', '5 hours');
      await mk('dream:synth:smoke-p6-g1-v1', '0 seconds');
      await engine.executeRaw(`INSERT INTO dream_synthesis_completions(source_id, idempotency_key, completed_at) VALUES ($1, 'dream:synth-v2:smoke-p6-g1-archived', now())`, [src]);
      const rows = await engine.listRecentSynthesisCompletions(src, 1);
      expect(rows.map((r) => r.idempotency_key).sort()).toEqual(['dream:synth-v2:smoke-p6-g1-archived', 'dream:synth-v2:smoke-p6-g1-recent']);
      expect(rows.every((r) => r.at instanceof Date && Math.abs(r.at.getTime() - Date.now()) < 600000)).toBe(true);
      expect((await engine.listRecentSynthesisCompletions(src, 10)).map((r) => r.idempotency_key)).toContain('dream:synth-v2:smoke-p6-g1-stale');
      expect(await engine.listRecentSynthesisCompletions('smoke-p6-g1-synthrecent-none', 10)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [q]);
      await engine.executeRaw(`DELETE FROM dream_synthesis_completions WHERE source_id = $1`, [src]);
    }
  },

// end smoke: listRecentSynthesisCompletions

// smoke: listStaleWaitingJobIds
  listStaleWaitingJobIds: async () => {
    // Waiting jobs of the name unchanged for longer than the hours are listed up to the limit; fresh jobs and other names are not.
    const q = 'smoke-p6-g1-stale';
    const name = 'smoke-p6-g1-stale-job';
    try {
      const mk = async (jobName: string, age: string) => Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO minion_jobs (submission_authority, name, status, queue, updated_at) VALUES ('{"version":1,"kind":"application"}'::jsonb, $1, 'waiting', $2, now() - $3::interval) RETURNING id`, [jobName, q, age]))[0].id);
      const old1 = await mk(name, '5 hours');
      const old2 = await mk(name, '6 hours');
      await mk(name, '0 seconds');
      await mk('smoke-p6-g1-stale-other', '5 hours');
      expect((await engine.listStaleWaitingJobIds(name, 2, 10)).map(Number).sort((a, b) => a - b)).toEqual([old1, old2]);
      expect(await engine.listStaleWaitingJobIds(name, 2, 1)).toHaveLength(1);
      expect(await engine.listStaleWaitingJobIds(name, 10, 10)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [q]);
    }
  },

// end smoke: listStaleWaitingJobIds

// smoke: listSynthesisCompletionKeys
  listSynthesisCompletionKeys: async () => {
    // A source's completed synthesis keys with the prefix come from live jobs and the archive; another prefix or source lists none.
    const src = 'smoke-p6-g1-synthkeys';
    const q = 'smoke-p6-g1-synthkeys-q';
    try {
      await engine.executeRaw(
        `INSERT INTO minion_jobs (submission_authority, name, status, queue, data, idempotency_key, finished_at)
         VALUES ('{"version":1,"kind":"application"}'::jsonb, 'subagent', 'completed', $1, jsonb_build_object('source_id', $2::text), 'dream:synth-v2:smoke-p6-g1-live', now())`, [q, src]);
      await engine.executeRaw(`INSERT INTO dream_synthesis_completions(source_id, idempotency_key, completed_at) VALUES ($1, 'dream:synth-v2:smoke-p6-g1-archived', now())`, [src]);
      expect((await engine.listSynthesisCompletionKeys(src, 'dream:synth-v2:')).sort()).toEqual(['dream:synth-v2:smoke-p6-g1-archived', 'dream:synth-v2:smoke-p6-g1-live']);
      expect(await engine.listSynthesisCompletionKeys(src, 'dream:synth:')).toEqual([]);
      expect(await engine.listSynthesisCompletionKeys('smoke-p6-g1-synthkeys-none', 'dream:synth-v2:')).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [q]);
      await engine.executeRaw(`DELETE FROM dream_synthesis_completions WHERE source_id = $1`, [src]);
    }
  },

// end smoke: listSynthesisCompletionKeys

// smoke: listTerminalFailureBatch
  listTerminalFailureBatch: async () => {
    // A source's terminally failed persistence requests inside the window are listed with their operation, code and later-state facts; a source with none lists nothing.
    const src = 'smoke-p6-g1-termbatch';
    let wt = '';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const inc = (await engine.executeRaw<{ incarnation: string }>(`SELECT incarnation::text AS incarnation FROM sources WHERE id = $1`, [src]))[0].incarnation;
      wt = (await engine.executeRaw<{ id: string }>(`INSERT INTO persistence_worktrees DEFAULT VALUES RETURNING id`))[0].id;
      expect(await engine.listTerminalFailureBatch({ sourceId: src, windowDays: 7, before: null, limit: 5 })).toEqual([]);
      const requestId = (await engine.executeRaw<{ request_id: string }>(
        `INSERT INTO persistence_requests(principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, worktree_id, digest, authority, intent_bytes, terminal_reservation, state, intent, error_code)
         VALUES ('application', 'smoke-p6-g1', gen_random_uuid(), 'put_page', $1, $2, 'smoke-p6-g1/failed', $3, 'smoke-p6-g1-digest', '{}'::jsonb, 10, 100, 'failed', '{}'::jsonb, 'storage_error')
         RETURNING request_id::text AS request_id`, [src, inc, wt]))[0].request_id;
      const rows = await engine.listTerminalFailureBatch({ sourceId: src, windowDays: 7, before: null, limit: 5 });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ request_id: requestId, source_id: src, slug: 'smoke-p6-g1/failed', operation: 'put_page', state: 'failed', error_code: 'storage_error', later_state: null, same_intent: null });
      expect(await engine.listTerminalFailureBatch({ sourceId: 'smoke-p6-g1-termbatch-none', windowDays: 7, before: null, limit: 5 })).toEqual([]);
    } finally {
      if (wt) {
        await engine.executeRaw(`DELETE FROM persistence_requests WHERE worktree_id = $1`, [wt]);
        await engine.executeRaw(`DELETE FROM persistence_worktrees WHERE id = $1`, [wt]);
      }
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },

// end smoke: listTerminalFailureBatch

// smoke: listTruncatedMarkdownBodies
  listTruncatedMarkdownBodies: async () => {
    // A page whose stored body is under 30% of its raw markdown (which has a heading and is over 1000 characters) is listed with both lengths.
    const src = 'smoke-p6-g1-truncated';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const mine = async () => (await engine.listTruncatedMarkdownBodies()).filter((r) => r.slug.startsWith('smoke-p6-g1/trunc'));
      const mk = async (slug: string, body: string, content: string) => {
        const id = Number((await engine.executeRaw<{ id: string }>(
          `INSERT INTO pages(source_id, slug, type, title, compiled_truth) VALUES ($1, $2, 'note', 't', $3) RETURNING id`, [src, slug, body]))[0].id);
        await engine.executeRaw(`INSERT INTO raw_data(page_id, source, data) VALUES ($1, 'smoke-p6-g1', $2::jsonb)`, [id, JSON.stringify({ content })]);
      };
      const raw = '## Heading\n' + 'x'.repeat(1500);
      await mk('smoke-p6-g1/trunc-short', 'short', raw);
      await mk('smoke-p6-g1/trunc-full', raw, raw);
      await mk('smoke-p6-g1/trunc-small-raw', 'short', '## Heading\nsmall');
      expect((await mine()).map((r) => [r.slug, Number(r.body_len), Number(r.raw_len)])).toEqual([['smoke-p6-g1/trunc-short', 5, raw.length]]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },

// end smoke: listTruncatedMarkdownBodies

// smoke: listUnembeddedChunkPages
  listUnembeddedChunkPages: async () => {
    // Of the named pages, only those with a chunk that has no vector yet are listed, once each.
    const src = 'smoke-p6-g1-unembedded';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const mk = async (slug: string) => Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO pages(source_id, slug, type, title, compiled_truth) VALUES ($1, $2, 'note', 't', 'x') RETURNING id`, [src, slug]))[0].id);
      const none = await mk('smoke-p6-g1/unemb-none');
      const partial = await mk('smoke-p6-g1/unemb-partial');
      const full = await mk('smoke-p6-g1/unemb-full');
      await engine.executeRaw(
        `INSERT INTO content_chunks(page_id, chunk_index, chunk_text, embedding) VALUES
           ($1, 0, 'a', NULL), ($1, 1, 'b', NULL),
           ($2, 0, 'a', NULL), ($2, 1, 'b', array_fill(0.1::real, ARRAY[${DIM}])::vector),
           ($3, 0, 'a', array_fill(0.1::real, ARRAY[${DIM}])::vector)`, [none, partial, full]);
      expect((await engine.listUnembeddedChunkPages([none, partial, full], 5000)).sort((a, b) => a - b)).toEqual([none, partial]);
      expect(await engine.listUnembeddedChunkPages([full], 5000)).toEqual([]);
      expect(await engine.listUnembeddedChunkPages([], 5000)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },

// end smoke: listUnembeddedChunkPages

// smoke: listVectorlessChunkIndexes
  listVectorlessChunkIndexes: async () => {
    // A page's chunk indexes with no value in the named vector column are listed in order; another column lists its own gaps.
    const src = 'smoke-p6-g1-vectorless';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const pageId = Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO pages(source_id, slug, type, title, compiled_truth) VALUES ($1, 'smoke-p6-g1/vectorless', 'note', 't', 'x') RETURNING id`, [src]))[0].id);
      expect(await engine.listVectorlessChunkIndexes(pageId, 'embedding_image')).toEqual([]);
      await engine.executeRaw(
        `INSERT INTO content_chunks(page_id, chunk_index, chunk_text, embedding_image)
         VALUES ($1, 0, 'a', NULL), ($1, 1, 'b', array_fill(0.1::real, ARRAY[1024])::vector), ($1, 2, 'c', NULL)`, [pageId]);
      expect(await engine.listVectorlessChunkIndexes(pageId, 'embedding_image')).toEqual([0, 2]);
      expect(await engine.listVectorlessChunkIndexes(pageId, 'embedding')).toEqual([0, 1, 2]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },

// end smoke: listVectorlessChunkIndexes

// smoke: listWorktreeBlockerRequests
  listWorktreeBlockerRequests: async () => {
    // A worktree's blockers are its queued managed-sync requests, one row each, leaving out the checkpoint request that is named.
    const src = 'smoke-p6-g1-wtblockers';
    let wt = '';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const inc = (await engine.executeRaw<{ incarnation: string }>(`SELECT incarnation::text AS incarnation FROM sources WHERE id = $1`, [src]))[0].incarnation;
      wt = (await engine.executeRaw<{ id: string }>(`INSERT INTO persistence_worktrees DEFAULT VALUES RETURNING id`))[0].id;
      const mk = async (slug: string, intent: string) => (await engine.executeRaw<{ request_id: string }>(
        `INSERT INTO persistence_requests(principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, worktree_id, digest, authority, intent_bytes, terminal_reservation, state, intent)
         VALUES ('application', 'smoke-p6-g1', gen_random_uuid(), 'put_page', $1, $2, $3, $4, 'd-' || $3, '{}'::jsonb, 10, 100, 'queued', $5::jsonb) RETURNING request_id::text AS request_id`,
        [src, inc, slug, wt, intent]))[0].request_id;
      expect(await engine.listWorktreeBlockerRequests(wt, '00000000-0000-4000-8000-000000000000')).toEqual([]);
      const checkpoint = await mk('smoke-p6-g1/blk-cp', '{"kind":"managed_sync_checkpoint","passId":"pass-1"}');
      const imported = await mk('smoke-p6-g1/blk-import', '{"kind":"managed_sync_import"}');
      const all = await engine.listWorktreeBlockerRequests(wt, '00000000-0000-4000-8000-000000000000');
      expect(all.map((r) => [r.request_id, r.slug, r.state]).sort()).toEqual([[checkpoint, 'smoke-p6-g1/blk-cp', 'queued'], [imported, 'smoke-p6-g1/blk-import', 'queued']].sort());
      const rest = await engine.listWorktreeBlockerRequests(wt, checkpoint);
      expect(rest.map((r) => [r.request_id, r.slug, r.state])).toEqual([[imported, 'smoke-p6-g1/blk-import', 'queued']]);
    } finally {
      if (wt) {
        await engine.executeRaw(`DELETE FROM persistence_requests WHERE worktree_id = $1`, [wt]);
        await engine.executeRaw(`DELETE FROM persistence_worktrees WHERE id = $1`, [wt]);
      }
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },

// end smoke: listWorktreeBlockerRequests

// smoke: listWorktreeMembers
  listWorktreeMembers: async () => {
    // A worktree lists the sources bound into it with their relative paths; a worktree with no binding lists none.
    const src = 'smoke-p6-g1-members';
    let wt = '';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const inc = (await engine.executeRaw<{ incarnation: string }>(`SELECT incarnation::text AS incarnation FROM sources WHERE id = $1`, [src]))[0].incarnation;
      wt = (await engine.executeRaw<{ id: string }>(`INSERT INTO persistence_worktrees DEFAULT VALUES RETURNING id`))[0].id;
      expect(await engine.listWorktreeMembers(wt)).toEqual([]);
      await engine.executeRaw(`INSERT INTO persistence_source_bindings(source_id, source_incarnation, worktree_id, relative_path) VALUES ($1, $2, $3, 'rel/members')`, [src, inc, wt]);
      expect(await engine.listWorktreeMembers(wt)).toEqual([{ source_id: src, relative_path: 'rel/members' }]);
    } finally {
      if (wt) {
        await engine.executeRaw(`DELETE FROM persistence_source_bindings WHERE worktree_id = $1`, [wt]);
        await engine.executeRaw(`DELETE FROM persistence_worktrees WHERE id = $1`, [wt]);
      }
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },

// end smoke: listWorktreeMembers

// smoke: lockOAuthClient
  lockOAuthClient: async () => {
    // Locking a client takes its row lock for the statement and answers nothing, whether the client exists or not.
    const client = 'smoke-p6-g1-lock-client';
    await engine.executeRaw(`INSERT INTO oauth_clients(client_id, client_name) VALUES ($1, 'smoke-p6-g1')`, [client]);
    try {
      expect(await engine.lockOAuthClient(client)).toBeUndefined();
      expect(await engine.lockOAuthClient('smoke-p6-g1-lock-missing')).toBeUndefined();
      expect(await engine.executeRaw(`SELECT 1 FROM oauth_clients WHERE client_id = $1`, [client])).toHaveLength(1);
    } finally {
      await engine.executeRaw(`DELETE FROM oauth_clients WHERE client_id = $1`, [client]);
    }
  },

// end smoke: lockOAuthClient

// smoke: markJobWatchdogSuspect
  markJobWatchdogSuspect: async () => {
    // A job is marked as a watchdog suspect once: the mark lands in its stacktrace and a second call adds nothing.
    const q = 'smoke-p6-g1-suspect';
    try {
      const id = Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO minion_jobs (submission_authority, name, status, queue) VALUES ('{"version":1,"kind":"application"}'::jsonb, 'smoke-p6-g1-suspect-job', 'waiting', $1) RETURNING id`, [q]))[0].id);
      const stack = async () => (await engine.executeRaw<{ stacktrace: string[] | null }>(`SELECT stacktrace FROM minion_jobs WHERE id = $1`, [id]))[0].stacktrace ?? [];
      expect(await stack()).toEqual([]);
      expect(await engine.markJobWatchdogSuspect(id)).toBeUndefined();
      const marked = await stack();
      expect(marked).toHaveLength(1);
      expect(marked[0]).toContain('rss_watchdog_suspect');
      await engine.markJobWatchdogSuspect(id);
      expect(await stack()).toEqual(marked);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [q]);
    }
  },

// end smoke: markJobWatchdogSuspect

// smoke: postInboxMessage
  postInboxMessage: async () => {
    // A posted message answers its stored row, unread, with the job, sender and payload given.
    const q = 'smoke-p6-g1-post';
    try {
      const id = Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO minion_jobs (submission_authority, name, status, queue) VALUES ('{"version":1,"kind":"application"}'::jsonb, 'smoke-p6-g1-post-job', 'waiting', $1) RETURNING id`, [q]))[0].id);
      const first: any = await engine.postInboxMessage(id, 'smoke-p6-g1-sender', { hello: 'world' });
      const second: any = await engine.postInboxMessage(id, 'smoke-p6-g1-sender', { n: 2 });
      expect(first).toMatchObject({ job_id: id, sender: 'smoke-p6-g1-sender', payload: { hello: 'world' }, read_at: null });
      expect(first.sent_at).toBeDefined();
      expect(Number(second.id)).toBeGreaterThan(Number(first.id));
      expect(await engine.executeRaw(`SELECT 1 FROM minion_inbox WHERE job_id = $1`, [id])).toHaveLength(2);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [q]);
    }
  },

// end smoke: postInboxMessage

// smoke: pruneJobs
  pruneJobs: async () => {
    // Jobs in the listed statuses last updated before the cutoff are counted on a dry run and deleted for real; a completed dream synthesis key moves to the archive.
    const q = 'smoke-p6-g1-prune';
    const src = 'smoke-p6-g1-prune-src';
    const cutoff = new Date('2002-01-01T00:00:00Z');
    try {
      const mk = async (name: string, status: string, key: string | null) => Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO minion_jobs (submission_authority, name, status, queue, data, idempotency_key, finished_at, updated_at)
         VALUES ('{"version":1,"kind":"application"}'::jsonb, $1, $2, $3, jsonb_build_object('source_id', $4::text), $5, '2001-01-01', '2001-01-01') RETURNING id`, [name, status, q, src, key]))[0].id);
      const plain = await mk('smoke-p6-g1-prune-job', 'completed', null);
      const synth = await mk('subagent', 'completed', 'dream:synth-v2:smoke-p6-g1-pruned');
      const failed = await mk('smoke-p6-g1-prune-job', 'failed', null);
      const left = async () => (await engine.executeRaw<{ id: string }>(`SELECT id FROM minion_jobs WHERE queue = $1 ORDER BY id`, [q])).map((r) => Number(r.id));
      expect(await engine.pruneJobs({ statuses: ['completed'], olderThan: cutoff, dryRun: true })).toBe(2);
      expect(await left()).toEqual([plain, synth, failed]);
      expect(await engine.pruneJobs({ statuses: ['completed'], olderThan: new Date('2000-01-01T00:00:00Z') })).toBe(0);
      expect(await engine.pruneJobs({ statuses: ['completed'], olderThan: cutoff })).toBe(2);
      expect(await left()).toEqual([failed]);
      expect(await engine.listSynthesisCompletionKeys(src, 'dream:synth-v2:')).toEqual(['dream:synth-v2:smoke-p6-g1-pruned']);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [q]);
      await engine.executeRaw(`DELETE FROM dream_synthesis_completions WHERE source_id = $1`, [src]);
    }
  },

// end smoke: pruneJobs

// smoke: readChatUsage
  readChatUsage: async () => {
    // Chat usage inside the window is summed per model and phase (calls, tokens, cost, calls with no price); older rows are left out.
    const model = 'smoke-p6-g1-model';
    try {
      await engine.executeRaw(
        `INSERT INTO chat_usage_log(model, provider, phase, input_tokens, output_tokens, cost_usd)
         VALUES ($1, 'x', 'smoke-p6-g1-phase', 10, 5, 0.5), ($1, 'x', 'smoke-p6-g1-phase', 1, 1, NULL), ($1, 'x', 'smoke-p6-g1-phase', 4, 4, 0.25)`, [model]);
      await engine.executeRaw(`INSERT INTO chat_usage_log(model, phase, input_tokens, created_at) VALUES ($1, 'smoke-p6-g1-old-phase', 99, now() - interval '40 days')`, [model]);
      const today = await engine.readChatUsage(1);
      const mine = today.rows.filter((r) => r.model === model);
      expect(mine).toHaveLength(1);
      expect(mine[0]).toMatchObject({ phase: 'smoke-p6-g1-phase', calls: 3, input_tokens: 15, output_tokens: 10, unpriced_calls: 1 });
      expect(Number(mine[0].cost_usd)).toBeCloseTo(0.75, 6);
      expect(typeof today.logged_since).toBe('string');
      const wide = (await engine.readChatUsage(60)).rows.filter((r) => r.model === model);
      expect(wide.map((r) => r.phase).sort()).toEqual(['smoke-p6-g1-old-phase', 'smoke-p6-g1-phase']);
    } finally {
      await engine.executeRaw(`DELETE FROM chat_usage_log WHERE model = $1`, [model]);
    }
  },

// end smoke: readChatUsage

// smoke: readChunkColumnTypes
  readChunkColumnTypes: async () => {
    // Each named content_chunks column answers its formatted type; a name with no column has no row.
    const rows = await engine.readChunkColumnTypes(['embedding', 'chunk_text', 'smoke_p6_g1_no_such_column']);
    expect(rows.map((r) => r.attname).sort()).toEqual(['chunk_text', 'embedding']);
    expect(rows.find((r) => r.attname === 'chunk_text')!.formatted).toBe('text');
    expect(rows.find((r) => r.attname === 'embedding')!.formatted).toBe(`vector(${DIM})`);
    expect(await engine.readChunkColumnTypes([])).toEqual([]);
  },

// end smoke: readChunkColumnTypes

// smoke: readChunkVectorColumn
  readChunkVectorColumn: async () => {
    // A vector column answers its declared width; a column that does not exist answers it does not.
    expect(await engine.readChunkVectorColumn('embedding')).toEqual({ exists: true, dims: DIM });
    expect(await engine.readChunkVectorColumn('embedding_image')).toEqual({ exists: true, dims: 1024 });
    expect(await engine.readChunkVectorColumn('smoke_p6_g1_no_such_column')).toEqual({ exists: false, dims: null });
  },

// end smoke: readChunkVectorColumn

// smoke: readEffectBytes
  readEffectBytes: async () => {
    // A request's effect size is the bytes its effect rows take; a request with no effect rows, or an unknown one, answers 0.
    const src = 'smoke-p6-g1-effects';
    let wt = '';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const inc = (await engine.executeRaw<{ incarnation: string }>(`SELECT incarnation::text AS incarnation FROM sources WHERE id = $1`, [src]))[0].incarnation;
      wt = (await engine.executeRaw<{ id: string }>(`INSERT INTO persistence_worktrees DEFAULT VALUES RETURNING id`))[0].id;
      const mk = async (slug: string) => (await engine.executeRaw<{ id: string }>(
        `INSERT INTO persistence_requests(principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, worktree_id, digest, authority, intent_bytes, terminal_reservation, state, intent)
         VALUES ('application', 'smoke-p6-g1', gen_random_uuid(), 'put_page', $1, $2, $3, $4, 'd-' || $3, '{}'::jsonb, 10, 100, 'queued', '{}'::jsonb) RETURNING id`, [src, inc, slug, wt]))[0].id;
      const withEffects = await mk('smoke-p6-g1/effects-a');
      const without = await mk('smoke-p6-g1/effects-b');
      expect(await engine.readEffectBytes(withEffects)).toBe(0);
      await engine.executeRaw(`INSERT INTO persistence_effects(request_id, kind, data) VALUES ($1, 'a', '{"x":1}'::jsonb), ($1, 'b', '{}'::jsonb)`, [withEffects]);
      const bytes = await engine.readEffectBytes(withEffects);
      expect(typeof bytes).toBe('number');
      expect(bytes).toBeGreaterThan(0);
      expect(await engine.readEffectBytes(without)).toBe(0);
      expect(await engine.readEffectBytes('33333333-3333-4333-8333-333333333333')).toBe(0);
    } finally {
      if (wt) {
        await engine.executeRaw(`DELETE FROM persistence_effects WHERE request_id IN (SELECT id FROM persistence_requests WHERE worktree_id = $1)`, [wt]);
        await engine.executeRaw(`DELETE FROM persistence_requests WHERE worktree_id = $1`, [wt]);
        await engine.executeRaw(`DELETE FROM persistence_worktrees WHERE id = $1`, [wt]);
      }
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },

// end smoke: readEffectBytes

// smoke: readEmbedBackfillBySource
  readEmbedBackfillBySource: async () => {
    // Each named source with embed-backfill jobs answers its queued and active counts and last completion; a source with none, or an empty list, answers nothing.
    const q = 'smoke-p6-g1-embbf';
    const src = 'smoke-p6-g1-embbf-src';
    try {
      const mk = async (status: string) => engine.executeRaw(
        `INSERT INTO minion_jobs (submission_authority, name, status, queue, data, finished_at, lock_token, lock_until)
         VALUES ('{"version":1,"kind":"application"}'::jsonb, 'embed-backfill', $1, $2, jsonb_build_object('sourceId', $3::text),
                 CASE WHEN $1 = 'completed' THEN now() END, CASE WHEN $1 = 'active' THEN 'tok' END, CASE WHEN $1 = 'active' THEN now() + interval '1 minute' END)`, [status, q, src]);
      expect(await engine.readEmbedBackfillBySource([])).toEqual([]);
      expect(await engine.readEmbedBackfillBySource([src])).toEqual([]);
      await mk('waiting'); await mk('waiting'); await mk('active'); await mk('completed');
      const rows = await engine.readEmbedBackfillBySource([src, 'smoke-p6-g1-embbf-none']);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ source_id: src, queued: 2, active: 1 });
      expect(rows[0].last_completed_at).not.toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [q]);
    }
  },

// end smoke: readEmbedBackfillBySource

// smoke: readEmbeddingIdentity
  readEmbeddingIdentity: async () => {
    // The brain's embedding identity is the configured model and the dimensions of its stored vector column.
    expect(await engine.readEmbeddingIdentity()).toEqual({ model: 'openai:text-embedding-3-large', dimensions: DIM });
  },

// end smoke: readEmbeddingIdentity

// smoke: readJobInbox
  readJobInbox: async () => {
    // A job's inbox is read once by the token holding the job: a wrong token reads nothing, the messages come back marked read, and a second read is empty.
    const q = 'smoke-p6-g1-inbox';
    try {
      const id = Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO minion_jobs (submission_authority, name, status, queue, lock_token, lock_until, started_at)
         VALUES ('{"version":1,"kind":"application"}'::jsonb, 'smoke-p6-g1-inbox-job', 'active', $1, 'tok', now() + interval '1 minute', now()) RETURNING id`, [q]))[0].id);
      await engine.postInboxMessage(id, 'smoke-p6-g1-sender', { n: 1 });
      await engine.postInboxMessage(id, 'smoke-p6-g1-sender', { n: 2 });
      expect(await engine.readJobInbox(id, 'wrong-token')).toEqual([]);
      const read: any[] = await engine.readJobInbox(id, 'tok');
      expect(read.map((m) => m.payload)).toEqual([{ n: 1 }, { n: 2 }]);
      expect(read.every((m) => m.read_at !== null && m.sender === 'smoke-p6-g1-sender')).toBe(true);
      expect(await engine.readJobInbox(id, 'tok')).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [q]);
    }
  },

// end smoke: readJobInbox

// smoke: readJobStats
  readJobStats: async () => {
    // Job stats summarize a window and queue: per-name totals by outcome, the waiting depth, and the wedge facts of active, waiting and last-completed jobs.
    const q = 'smoke-p6-g1-stats';
    const name = 'smoke-p6-g1-stats-job';
    try {
      const mk = async (status: string, age: string) => engine.executeRaw(
        `INSERT INTO minion_jobs (submission_authority, name, status, queue, created_at, finished_at, lock_token, lock_until, started_at)
         VALUES ('{"version":1,"kind":"application"}'::jsonb, $1, $2, $3, now() - $4::interval, CASE WHEN $2 IN ('completed','failed') THEN now() END,
                 CASE WHEN $2 = 'active' THEN 'tok' END, CASE WHEN $2 = 'active' THEN now() + interval '1 minute' END, CASE WHEN $2 IN ('active','completed') THEN now() - interval '2 seconds' END)`, [name, status, q, age]);
      await mk('waiting', '100 seconds'); await mk('active', '10 seconds'); await mk('completed', '10 seconds'); await mk('failed', '10 seconds');
      const stats: any = await engine.readJobStats(new Date(Date.now() - 3600000), q);
      const type = stats.types.find((t: any) => t.name === name);
      expect([type.total, type.completed, type.failed, type.dead].map(Number)).toEqual([4, 1, 1, 0]);
      const depth = stats.depth.find((d: any) => d.name === name);
      expect(Number(depth.waiting_now)).toBe(1);
      expect(Number(depth.oldest_waiting_seconds)).toBeGreaterThanOrEqual(99);
      expect(stats.by_status.map((s: any) => s.status)).toEqual(expect.arrayContaining(['waiting', 'active', 'completed', 'failed']));
      expect(Number(stats.wedge.active_healthy)).toBeGreaterThanOrEqual(1);
      expect(Number(stats.wedge.waiting)).toBeGreaterThanOrEqual(1);
      expect(stats.wedge.last_completed).not.toBeNull();
      const old: any = await engine.readJobStats(new Date(Date.now() + 3600000), q);
      expect(old.types.find((t: any) => t.name === name)).toBeUndefined();
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [q]);
    }
  },

// end smoke: readJobStats

// smoke: readLastAutopilotCycles
  readLastAutopilotCycles: async () => {
    // The newest completed full cycle and the newest completed autopilot job of any kind each answer their name, status and times.
    const q = 'smoke-p6-g1-autopilot';
    try {
      const mk = async (name: string, hours: number) => engine.executeRaw(
        `INSERT INTO minion_jobs (submission_authority, name, status, queue, started_at, finished_at, result)
         VALUES ('{"version":1,"kind":"application"}'::jsonb, $1, 'completed', $2, now() + $3 * interval '1 hour', now() + $3 * interval '1 hour', '{"smoke":"p6-g1"}'::jsonb)`, [name, q, hours]);
      await mk('autopilot-cycle', 1000);
      await mk('autopilot-smoke-p6-g1', 1001);
      const cycles: any = await engine.readLastAutopilotCycles();
      expect(cycles.full).toMatchObject({ name: 'autopilot-cycle', status: 'completed' });
      expect(cycles.targeted).toMatchObject({ name: 'autopilot-smoke-p6-g1', status: 'completed' });
      expect(new Date(cycles.targeted.finished_at).getTime()).toBeGreaterThan(new Date(cycles.full.finished_at).getTime());
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [q]);
    }
  },

// end smoke: readLastAutopilotCycles

// smoke: readLastCompletedJobAt
  readLastCompletedJobAt: async () => {
    // The last-completed time is the latest update time among completed jobs.
    const q = 'smoke-p6-g1-lastdone';
    try {
      await engine.executeRaw(
        `INSERT INTO minion_jobs (submission_authority, name, status, queue, finished_at, updated_at)
         VALUES ('{"version":1,"kind":"application"}'::jsonb, 'smoke-p6-g1-lastdone-job', 'completed', $1, now() + interval '1000 hours', now() + interval '1000 hours')`, [q]);
      const at = await engine.readLastCompletedJobAt();
      expect(at).not.toBeNull();
      const wait = new Date(at as any).getTime() - Date.now();
      expect(wait).toBeGreaterThan(999 * 3600000);
      expect(wait).toBeLessThan(1001 * 3600000);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [q]);
    }
  },

// end smoke: readLastCompletedJobAt

// smoke: readPrivateQueueState
  readPrivateQueueState: async () => {
    // A plain queue reports no private-queue owner; an owned dream-inline queue reports its owner, metadata rows and live lease.
    const owned = 'dream-inline-smoke-p6-g1-state';
    const plain = 'smoke-p6-g1-state-plain';
    try {
      const mk = async (queue: string, status: string, owner: number | null) => Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO minion_jobs (submission_authority, name, status, queue, lock_token, lock_until, private_queue_owner_job_id, private_queue_owner_token, private_queue_lease_until)
         VALUES ('{"version":1,"kind":"application"}'::jsonb, 'smoke-p6-g1-state-job', $1, $2, CASE WHEN $1 = 'active' THEN 'tok' END, CASE WHEN $1 = 'active' THEN now() + interval '1 minute' END,
                 $3::integer, CASE WHEN $3::integer IS NOT NULL THEN 'owner-tok' END, CASE WHEN $3::integer IS NOT NULL THEN now() + interval '1 minute' END) RETURNING id`,
        [status, queue, owner]))[0].id);
      await mk(plain, 'waiting', null);
      const none: any = await engine.readPrivateQueueState(plain);
      expect(none).toMatchObject({ active_healthy: 0, owner_ids: [], metadata_rows: 0, live_owner_rows: 0, nonterminal_owner_rows: 0, max_lease_until: null, future_lease_rows: 0 });
      const owner = await mk(owned, 'active', null);
      await mk(owned, 'waiting', owner);
      const state: any = await engine.readPrivateQueueState(owned);
      expect(state).toMatchObject({ active_healthy: 1, owner_ids: [owner], metadata_rows: 1, live_owner_rows: 1, nonterminal_owner_rows: 1, future_lease_rows: 1 });
      expect(state.max_lease_until).not.toBeNull();
      expect(Number(state.recently_touched)).toBe(2);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = ANY($1::text[])`, [[owned, plain]]);
    }
  },

// end smoke: readPrivateQueueState

// smoke: readQueueFamilyStats
  readQueueFamilyStats: async () => {
    // Queues report their waiting, active and windowed outcome counts by name, and every dream-inline queue folds into one dream-inline family.
    const plain = 'smoke-p6-g1-family';
    const inline = 'dream-inline-smoke-p6-g1-family';
    try {
      const since = new Date(Date.now() - 3600000);
      const family = async (name: string) => (await engine.readQueueFamilyStats(since)).find((r) => r.queue === name);
      const beforeInline = await family('dream-inline');
      const mk = async (queue: string, status: string) => engine.executeRaw(
        `INSERT INTO minion_jobs (submission_authority, name, status, queue, lock_token, lock_until)
         VALUES ('{"version":1,"kind":"application"}'::jsonb, 'smoke-p6-g1-family-job', $1, $2, CASE WHEN $1 = 'active' THEN 'tok' END, CASE WHEN $1 = 'active' THEN now() + interval '1 minute' END)`, [status, queue]);
      expect(await family(plain)).toBeUndefined();
      await mk(plain, 'waiting'); await mk(plain, 'active'); await mk(plain, 'completed'); await mk(plain, 'failed'); await mk(plain, 'dead');
      expect(await family(plain)).toEqual({ queue: plain, queues: 1, waiting_now: 1, active_now: 1, total: 5, completed: 1, failed: 1, dead: 1 });
      await mk(inline, 'waiting');
      const afterInline = await family('dream-inline');
      expect(afterInline!.waiting_now).toBe((beforeInline?.waiting_now ?? 0) + 1);
      expect(afterInline!.total).toBe((beforeInline?.total ?? 0) + 1);
      expect(await family(inline)).toBeUndefined();
      expect(await family('smoke-p6-g1-family-none')).toBeUndefined();
      const future = await engine.readQueueFamilyStats(new Date(Date.now() + 3600000));
      expect(future.find((r) => r.queue === plain)).toEqual({ queue: plain, queues: 1, waiting_now: 1, active_now: 1, total: 0, completed: 0, failed: 0, dead: 0 });
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = ANY($1::text[])`, [[plain, inline]]);
    }
  },

// end smoke: readQueueFamilyStats

// smoke: readQueuedPageChars
  readQueuedPageChars: async () => {
    // The average body length of the pages that waiting jobs of a name point at; no matching job answers null.
    const q = 'smoke-p6-g1-chars';
    const name = 'smoke-p6-g1-chars-job';
    const src = 'smoke-p6-g1-chars-src';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      await engine.executeRaw(`INSERT INTO pages(source_id, slug, type, title, compiled_truth) VALUES ($1, 'smoke-p6-g1/chars-a', 'note', 't', repeat('x', 100)), ($1, 'smoke-p6-g1/chars-b', 'note', 't', repeat('x', 300))`, [src]);
      const mk = async (slug: string) => engine.executeRaw(
        `INSERT INTO minion_jobs (submission_authority, name, status, queue, data) VALUES ('{"version":1,"kind":"application"}'::jsonb, $1, 'waiting', $2, jsonb_build_object('slug', $3::text, 'sourceId', $4::text))`, [name, q, slug, src]);
      expect(await engine.readQueuedPageChars({ name, queue: q, maxChars: 1000 })).toBeNull();
      await mk('smoke-p6-g1/chars-a');
      expect(await engine.readQueuedPageChars({ name, queue: q, maxChars: 1000 })).toBe(100);
      await mk('smoke-p6-g1/chars-b');
      expect(await engine.readQueuedPageChars({ name, queue: q, maxChars: 1000 })).toBe(200);
      expect(await engine.readQueuedPageChars({ name: 'smoke-p6-g1-chars-none', queue: q, maxChars: 1000 })).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [q]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },

// end smoke: readQueuedPageChars

// smoke: readSoftDeletedAliasCounts
  readSoftDeletedAliasCounts: async () => {
    // The counts are the slug redirects and page aliases that point at a soft-deleted page; the same aliases to a live page do not count.
    const src = 'smoke-p6-g1-aliases';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const before = await engine.readSoftDeletedAliasCounts();
      await engine.executeRaw(`INSERT INTO pages(source_id, slug, type, title, compiled_truth) VALUES ($1, 'smoke-p6-g1/alias-target', 'note', 't', 'x')`, [src]);
      await engine.executeRaw(`INSERT INTO slug_aliases(source_id, alias_slug, canonical_slug) VALUES ($1, 'smoke-p6-g1/alias-old', 'smoke-p6-g1/alias-target')`, [src]);
      await engine.executeRaw(`INSERT INTO page_aliases(source_id, alias_norm, slug) VALUES ($1, 'smoke-p6-g1-alias', 'smoke-p6-g1/alias-target')`, [src]);
      expect(await engine.readSoftDeletedAliasCounts()).toEqual(before);
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE source_id = $1`, [src]);
      expect(await engine.readSoftDeletedAliasCounts()).toEqual({ slug_redirects: before.slug_redirects + 1, page_aliases: before.page_aliases + 1 });
    } finally {
      await engine.executeRaw(`DELETE FROM slug_aliases WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM page_aliases WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },

// end smoke: readSoftDeletedAliasCounts

// smoke: readSourceJobCounts
  readSourceJobCounts: async () => {
    // Per source, sync and embed-backfill jobs report recent failures, queue depth and backfill activity; a source with no such job is absent.
    const q = 'smoke-p6-g1-srcjobs';
    const src = 'smoke-p6-g1-srcjobs-src';
    try {
      const mk = async (name: string, status: string) => engine.executeRaw(
        `INSERT INTO minion_jobs (submission_authority, name, status, queue, data, lock_token, lock_until)
         VALUES ('{"version":1,"kind":"application"}'::jsonb, $1, $2, $3, jsonb_build_object('sourceId', $4::text), CASE WHEN $2 = 'active' THEN 'tok' END, CASE WHEN $2 = 'active' THEN now() + interval '1 minute' END)`, [name, status, q, src]);
      const mine = async (secs: number) => (await engine.readSourceJobCounts(secs)).filter((r) => r.source_id === src);
      expect(await mine(600)).toEqual([]);
      await mk('sync', 'failed'); await mk('embed-backfill', 'waiting'); await mk('embed-backfill', 'active'); await mk('embed-backfill', 'completed');
      const rows = await mine(600);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ source_id: src, failed_24h: 1, backfill_active: 1, backfill_queued: 1 });
      expect(Number(rows[0].queue_depth)).toBeGreaterThanOrEqual(1);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [q]);
    }
  },

// end smoke: readSourceJobCounts

// smoke: readTerminalFailureGroups
  readTerminalFailureGroups: async () => {
    // Terminal failures are grouped by state, code and operation with window counts, plus one source-total row; a source with none reports nothing.
    const src = 'smoke-p6-g1-termgroups';
    let wt = '';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const inc = (await engine.executeRaw<{ incarnation: string }>(`SELECT incarnation::text AS incarnation FROM sources WHERE id = $1`, [src]))[0].incarnation;
      wt = (await engine.executeRaw<{ id: string }>(`INSERT INTO persistence_worktrees DEFAULT VALUES RETURNING id`))[0].id;
      const query = { spanDays: 7, windowDays: 7, sourceIds: [src] };
      expect(await engine.readTerminalFailureGroups(query)).toEqual([]);
      await engine.executeRaw(
        `INSERT INTO persistence_requests(principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, worktree_id, digest, authority, intent_bytes, terminal_reservation, state, intent, error_code)
         VALUES ('application', 'smoke-p6-g1', gen_random_uuid(), 'put_page', $1, $2, 'smoke-p6-g1/group', $3, 'smoke-p6-g1-digest', '{}'::jsonb, 10, 100, 'failed', '{}'::jsonb, 'storage_error')`, [src, inc, wt]);
      const rows: any[] = await engine.readTerminalFailureGroups(query);
      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatchObject({ set: 0, state: 'failed', error_code: 'storage_error', operation: 'put_page', resolved: false, rows: 1, in_window: 1, n_24h: 1, distinct_slugs: 1, distinct_intents: 1 });
      expect(rows[1]).toMatchObject({ set: 1, rows: 1 });
      expect(await engine.readTerminalFailureGroups({ ...query, sourceIds: ['smoke-p6-g1-termgroups-none'] })).toEqual([]);
    } finally {
      if (wt) {
        await engine.executeRaw(`DELETE FROM persistence_requests WHERE worktree_id = $1`, [wt]);
        await engine.executeRaw(`DELETE FROM persistence_worktrees WHERE id = $1`, [wt]);
      }
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },

// end smoke: readTerminalFailureGroups

// smoke: readWaitingQueueDepths
  readWaitingQueueDepths: async () => {
    // Each queue with waiting jobs reports its depth and the age in seconds of its oldest waiting job; other statuses do not count.
    const q = 'smoke-p6-g1-depth';
    try {
      const mk = async (status: string, age: string) => engine.executeRaw(
        `INSERT INTO minion_jobs (submission_authority, name, status, queue, created_at) VALUES ('{"version":1,"kind":"application"}'::jsonb, 'smoke-p6-g1-depth-job', $1, $2, now() - $3::interval)`, [status, q, age]);
      const mine = async () => (await engine.readWaitingQueueDepths()).filter((r) => r.queue === q);
      expect(await mine()).toEqual([]);
      await mk('waiting', '200 seconds'); await mk('waiting', '10 seconds'); await mk('completed', '1000 seconds'); await mk('failed', '1000 seconds');
      const rows = await mine();
      expect(rows).toHaveLength(1);
      expect(Number(rows[0].depth)).toBe(2);
      expect(Number(rows[0].oldest_waiting_age_seconds)).toBeGreaterThanOrEqual(199);
      expect(Number(rows[0].oldest_waiting_age_seconds)).toBeLessThan(260);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [q]);
    }
  },

// end smoke: readWaitingQueueDepths

// smoke: readWaitingScopeState
  readWaitingScopeState: async () => {
    // A job's scope state counts the waiting jobs in its source scope, and names itself live with its age in minutes only while it is active with a live lease.
    const q = 'smoke-p6-g1-scope';
    const name = 'smoke-p6-g1-scope-job';
    try {
      const mk = async (status: string, data: string, lease: string) => Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO minion_jobs (submission_authority, name, status, queue, data, lock_token, lock_until, started_at)
         VALUES ('{"version":1,"kind":"application"}'::jsonb, $1, $2, $3, $4::jsonb, CASE WHEN $2 = 'active' THEN 'tok' END, CASE WHEN $2 = 'active' THEN now() + $5::interval END, CASE WHEN $2 = 'active' THEN now() - interval '3 minutes' END) RETURNING id`,
        [name, status, q, data, lease]))[0].id);
      const w1 = await mk('waiting', '{"sourceId":"smoke-p6-g1-s1"}', '0 seconds');
      await mk('waiting', '{"source_id":"smoke-p6-g1-s1"}', '0 seconds');
      await mk('waiting', '{"sourceId":"smoke-p6-g1-s2"}', '0 seconds');
      const live = await mk('active', '{"sourceId":"smoke-p6-g1-s1"}', '1 minute');
      const expired = await mk('active', '{"sourceId":"smoke-p6-g1-s1"}', '-1 minute');
      expect(await engine.readWaitingScopeState({ name, queue: q, jobId: w1 })).toEqual({ waiting: 2, live_id: null, age_min: null });
      expect(await engine.readWaitingScopeState({ name, queue: q, jobId: live })).toEqual({ waiting: 2, live_id: live, age_min: 3 });
      expect(await engine.readWaitingScopeState({ name, queue: q, jobId: expired })).toEqual({ waiting: 2, live_id: null, age_min: null });
      expect(await engine.readWaitingScopeState({ name: 'smoke-p6-g1-scope-none', queue: q, jobId: w1 })).toEqual({ waiting: 0, live_id: null, age_min: null });
      expect(await engine.readWaitingScopeState({ name, queue: q, jobId: 2147483000 })).toEqual({ waiting: 0, live_id: null, age_min: null });
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [q]);
    }
  },

// end smoke: readWaitingScopeState

// smoke: redactWriteRequestRow
  redactWriteRequestRow: async () => {
    // A redacted request keeps its row but drops its intent and error message, is marked compacted, and records the terminal reservation, outcome and error detail.
    const src = 'smoke-p6-g1-redact';
    let wt = '';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const inc = (await engine.executeRaw<{ incarnation: string }>(`SELECT incarnation::text AS incarnation FROM sources WHERE id = $1`, [src]))[0].incarnation;
      wt = (await engine.executeRaw<{ id: string }>(`INSERT INTO persistence_worktrees DEFAULT VALUES RETURNING id`))[0].id;
      const id = (await engine.executeRaw<{ id: string }>(
        `INSERT INTO persistence_requests(principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, worktree_id, digest, authority, intent_bytes, terminal_reservation, state, intent, error_code, error_message)
         VALUES ('application', 'smoke-p6-g1', gen_random_uuid(), 'put_page', $1, $2, 'smoke-p6-g1/redact', $3, 'smoke-p6-g1-digest', '{}'::jsonb, 10, 100, 'failed', '{"secret":"x"}'::jsonb, 'storage_error', 'smoke-p6-g1 boom')
         RETURNING id`, [src, inc, wt]))[0].id;
      const read = async () => (await engine.executeRaw<any>(
        `SELECT intent, compacted, error_message, terminal_reservation, outcome, error_detail FROM persistence_requests WHERE id = $1`, [id]))[0];
      expect(await read()).toMatchObject({ intent: { secret: 'x' }, compacted: false, error_message: 'smoke-p6-g1 boom', terminal_reservation: 100 });
      expect(await engine.redactWriteRequestRow({ id, terminalReservation: 7, outcome: { a: 1 }, errorDetail: { b: 2 } } as any)).toBeUndefined();
      const after = await read();
      expect(after.intent).toBeNull();
      expect(after.compacted).toBe(true);
      expect(after.error_message).toBeNull();
      expect(Number(after.terminal_reservation)).toBe(7);
      expect(after.outcome).toEqual({ a: 1 });
      expect(after.error_detail).toEqual({ b: 2 });
    } finally {
      if (wt) {
        await engine.executeRaw(`DELETE FROM persistence_requests WHERE worktree_id = $1`, [wt]);
        await engine.executeRaw(`DELETE FROM persistence_worktrees WHERE id = $1`, [wt]);
      }
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },

// end smoke: redactWriteRequestRow

// smoke: refreshStore
  refreshStore: async () => {
    // A worktree refresh moves draining, fenced, completed under its status guards, allows one open refresh per worktree, and reads back by id and worktree.
    const src = 'smoke-p6-g1-refresh';
    const principal = '55555555-5555-4555-8555-555555555501';
    const unknown = '44444444-4444-4444-8444-444444444401';
    const oldHead = 'a'.repeat(40);
    const targetHead = 'b'.repeat(40);
    const replanned = 'c'.repeat(40);
    let wt = '';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      wt = (await engine.executeRaw<{ id: string }>(`INSERT INTO persistence_worktrees DEFAULT VALUES RETURNING id`))[0].id;
      const store: any = await engine.refreshStore();
      const spec = { worktreeId: wt, sourceIds: [src], principalId: principal, ownerEpoch: '0', topologyGeneration: '1', oldHead, targetHead, upstreamRef: 'refs/smoke-p6-g1', preserved: [], outcome: {} };
      expect(await store.readActive(wt)).toBeNull();
      const row = await store.insertDraining(spec);
      expect(row.state).toBe('draining');
      expect(await store.insertDraining(spec).then(() => null, (e: any) => e.code)).toBe('23505');
      expect((await store.readActive(wt)).id).toBe(row.id);
      expect((await store.read(row.id)).state).toBe('draining');
      expect(await store.read(unknown)).toBeNull();
      expect(await store.readActive(unknown)).toBeNull();
      expect(await store.newest(wt)).toMatchObject({ state: 'draining', source_ids: [src] });
      expect(await store.blocking(wt)).toMatchObject({ id: row.id, state: 'draining' });
      expect(await store.transition(row.id, ['fenced'], 'merged', {}, false)).toBe(false);
      expect(await store.transition(row.id, ['draining'], 'fenced', { a: 1 }, false)).toBe(true);
      expect((await store.replan(row.id, oldHead, replanned)).target_head).toBe(replanned);
      expect(await store.transition(row.id, ['fenced'], 'completed', {}, true)).toBe(true);
      expect((await store.read(row.id)).completed_at).not.toBeNull();
      expect(await store.completedTargets(wt, 'refs/smoke-p6-g1')).toEqual([replanned]);
      expect(await store.readActive(wt)).toBeNull();
    } finally {
      if (wt) {
        await engine.executeRaw(`DELETE FROM persistence_worktree_refreshes WHERE worktree_id = $1`, [wt]);
        await engine.executeRaw(`DELETE FROM persistence_worktrees WHERE id = $1`, [wt]);
      }
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },

// end smoke: refreshStore

// smoke: releaseWatchdogClaim
  releaseWatchdogClaim: async () => {
    // A watchdog co-runner goes back to waiting only for the token holding it, with its error recorded, its lock cleared and the suspect mark added once.
    const q = 'smoke-p6-g1-release';
    try {
      const id = Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO minion_jobs (submission_authority, name, status, queue, lock_token, lock_until, started_at)
         VALUES ('{"version":1,"kind":"application"}'::jsonb, 'smoke-p6-g1-release-job', 'active', $1, 'tok', now() + interval '1 minute', now()) RETURNING id`, [q]))[0].id);
      const read = async () => (await engine.executeRaw<{ status: string; lock_token: string | null; error_text: string | null; stacktrace: string[] }>(
        `SELECT status, lock_token, error_text, stacktrace FROM minion_jobs WHERE id = $1`, [id]))[0];
      expect(await engine.releaseWatchdogClaim(id, 'wrong-token', 'smoke-p6-g1 drained')).toBe(false);
      expect((await read()).status).toBe('active');
      expect(await engine.releaseWatchdogClaim(id, 'tok', 'smoke-p6-g1 drained')).toBe(true);
      const row = await read();
      expect(row.status).toBe('waiting');
      expect(row.lock_token).toBeNull();
      expect(row.error_text).toBe('smoke-p6-g1 drained');
      expect(row.stacktrace).toHaveLength(1);
      expect(row.stacktrace[0]).toContain('rss_watchdog_suspect');
      expect(await engine.releaseWatchdogClaim(id, 'tok', 'smoke-p6-g1 drained')).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [q]);
    }
  },

// end smoke: releaseWatchdogClaim

// smoke: resolveParentJob
  resolveParentJob: async () => {
    // A parent waiting on children with none left alive returns to waiting and answers its row; a parent still waiting on a live child is left alone.
    const q = 'smoke-p6-g1-resolve';
    try {
      const mk = async (status: string, parent: number | null) => Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO minion_jobs (submission_authority, name, status, queue, parent_job_id) VALUES ('{"version":1,"kind":"application"}'::jsonb, 'smoke-p6-g1-resolve-job', $1, $2, $3) RETURNING id`, [status, q, parent]))[0].id);
      const done = await mk('waiting-children', null);
      await mk('completed', done);
      const busy = await mk('waiting-children', null);
      await mk('waiting', busy);
      const row: any = await engine.resolveParentJob(done);
      expect(row.status).toBe('waiting');
      expect(Number(row.id)).toBe(done);
      const status = async (id: number) => (await engine.executeRaw<{ status: string }>(`SELECT status FROM minion_jobs WHERE id = $1`, [id]))[0].status;
      expect(await engine.resolveParentJob(busy)).toBeNull();
      expect(await status(busy)).toBe('waiting-children');
      expect(await engine.resolveParentJob(done)).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [q]);
    }
  },

// end smoke: resolveParentJob

// smoke: resolveStrandedParents
  resolveStrandedParents: async () => {
    // A parent waiting on children whose children have all ended is returned to waiting; a parent with a live child stays.
    const q = 'smoke-p6-g1-stranded';
    try {
      const mk = async (status: string, parent: number | null) => Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO minion_jobs (submission_authority, name, status, queue, parent_job_id) VALUES ('{"version":1,"kind":"application"}'::jsonb, 'smoke-p6-g1-stranded-job', $1, $2, $3) RETURNING id`, [status, q, parent]))[0].id);
      const stranded = await mk('waiting-children', null);
      await mk('failed', stranded);
      const busy = await mk('waiting-children', null);
      await mk('waiting', busy);
      const status = async (id: number) => (await engine.executeRaw<{ status: string }>(`SELECT status FROM minion_jobs WHERE id = $1`, [id]))[0].status;
      expect(Number(await engine.resolveStrandedParents())).toBeGreaterThanOrEqual(1);
      expect(await status(stranded)).toBe('waiting');
      expect(await status(busy)).toBe('waiting-children');
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [q]);
    }
  },

// end smoke: resolveStrandedParents

// smoke: restoreConsolidationTie
  restoreConsolidationTie: async () => {
    // A consolidated fact's tie is restored only when it still points at the given take with the given valid_from; the restore clears valid_until and a repeat does nothing.
    const src = 'smoke-p6-g1-tie';
    const from = '2020-01-01T00:00:00Z';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const fact = await engine.insertFact({ fact: 'smoke-p6-g1 tie', source: 'smoke-p6-g1', entity_slug: 'smoke-p6-g1/tie' }, { source_id: src });
      await engine.executeRaw(`UPDATE facts SET consolidated_into = 777, valid_from = $2, valid_until = $2 WHERE id = $1`, [fact.id, from]);
      const row = { source_id: src, id: fact.id, entity_slug: 'smoke-p6-g1/tie', take_id: 777, valid_from: from };
      const validUntil = async () => (await engine.executeRaw<{ valid_until: string | null }>(`SELECT valid_until FROM facts WHERE id = $1`, [fact.id]))[0].valid_until;
      expect(await engine.restoreConsolidationTie({ ...row, take_id: 778 })).toBe(false);
      expect(await engine.restoreConsolidationTie({ ...row, valid_from: '2021-01-01T00:00:00Z' })).toBe(false);
      expect(await validUntil()).not.toBeNull();
      expect(await engine.restoreConsolidationTie(row)).toBe(true);
      expect(await validUntil()).toBeNull();
      expect(await engine.restoreConsolidationTie(row)).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM facts WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },

// end smoke: restoreConsolidationTie

// smoke: tightenDatabaseFactVisibility
  tightenDatabaseFactVisibility: async () => {
    // Named facts of the source that are not yet private are made private and their ids answered; a second call and an empty list change nothing.
    const src = 'smoke-p6-g1-tighten';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const fact = await engine.insertFact({ fact: 'smoke-p6-g1 tighten', source: 'smoke-p6-g1', entity_slug: 'smoke-p6-g1/tighten' }, { source_id: src });
      await engine.executeRaw(`UPDATE facts SET visibility = 'world' WHERE id = $1`, [fact.id]);
      const visibility = async () => (await engine.executeRaw<{ visibility: string }>(`SELECT visibility FROM facts WHERE id = $1`, [fact.id]))[0].visibility;
      expect(await engine.tightenDatabaseFactVisibility(src, [])).toEqual([]);
      expect(await visibility()).toBe('world');
      expect(await engine.tightenDatabaseFactVisibility('smoke-p6-g1-tighten-none', [fact.id])).toEqual([]);
      expect(await visibility()).toBe('world');
      expect((await engine.tightenDatabaseFactVisibility(src, [fact.id])).map(Number)).toEqual([fact.id]);
      expect(await visibility()).toBe('private');
      expect(await engine.tightenDatabaseFactVisibility(src, [fact.id])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM facts WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },

// end smoke: tightenDatabaseFactVisibility

// smoke: updateJobProgress
  updateJobProgress: async () => {
    // An active job's progress is stored only for the token holding it, answering true; a wrong token or a job that is not active answers false and stores nothing.
    const q = 'smoke-p6-g1-progress';
    try {
      const mk = async (status: string) => Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO minion_jobs (submission_authority, name, status, queue, lock_token, lock_until, started_at)
         VALUES ('{"version":1,"kind":"application"}'::jsonb, 'smoke-p6-g1-progress-job', $1, $2, 'tok', now() + interval '1 minute', now()) RETURNING id`, [status, q]))[0].id);
      const active = await mk('active');
      const waiting = await mk('waiting');
      const progress = async (id: number) => (await engine.executeRaw<{ progress: unknown }>(`SELECT progress FROM minion_jobs WHERE id = $1`, [id]))[0].progress;
      expect(await engine.updateJobProgress(active, 'wrong-token', { pct: 1 })).toBe(false);
      expect(await progress(active)).toBeNull();
      expect(await engine.updateJobProgress(active, 'tok', { pct: 5 })).toBe(true);
      expect(await progress(active)).toEqual({ pct: 5 });
      expect(await engine.updateJobProgress(waiting, 'tok', { pct: 5 })).toBe(false);
      expect(await progress(waiting)).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [q]);
    }
  },

// end smoke: updateJobProgress
