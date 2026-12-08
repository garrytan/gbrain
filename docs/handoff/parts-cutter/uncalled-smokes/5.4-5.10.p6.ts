// smoke-format: verbatim
// smoke: bumpPageKnowledgeRevision
  bumpPageKnowledgeRevision: async () => {
    // Gives a live page or a tombstone a new knowledge revision, clears its projection seal, and leaves other pages' revisions alone.
    const src = 'smoke-p6-g5-bump';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const a = await engine.putPage('smoke-p6-g5/bump-a', { type: 'note', title: 'a', compiled_truth: 'smoke a' }, { sourceId: src });
      const b = await engine.putPage('smoke-p6-g5/bump-b', { type: 'note', title: 'b', compiled_truth: 'smoke b' }, { sourceId: src });
      const read = async (id: number) => (await engine.executeRaw<{ knowledge_revision: string; text_projection_revision: string | null; title: string }>(
        `SELECT knowledge_revision::text AS knowledge_revision, text_projection_revision::text AS text_projection_revision, title FROM pages WHERE id = $1`, [id]))[0]!;
      await engine.executeRaw(`UPDATE pages SET text_projection_revision = knowledge_revision WHERE id = $1`, [a.id]);
      const beforeA = await read(a.id);
      const beforeB = await read(b.id);
      expect(beforeA.text_projection_revision).toBe(beforeA.knowledge_revision);
      expect(await engine.bumpPageKnowledgeRevision(a.id)).toBeUndefined();
      const afterA = await read(a.id);
      expect(afterA.knowledge_revision).not.toBe(beforeA.knowledge_revision);
      expect(afterA.text_projection_revision).toBeNull();
      expect(afterA.title).toBe('a');
      expect(await read(b.id)).toEqual(beforeB);
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE id = $1`, [b.id]);
      const tomb = await read(b.id);
      await engine.bumpPageKnowledgeRevision(b.id);
      expect((await read(b.id)).knowledge_revision).not.toBe(tomb.knowledge_revision);
      // An unknown page id changes nothing and does not throw.
      await engine.bumpPageKnowledgeRevision(2147483000);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: bumpPageKnowledgeRevision
// smoke: chronicleStore
  chronicleStore: async () => {
    // Returns the chronicle store over the ledger: a campaign row queues once, claims once per lease, accumulates attempt cost once per attempt, finishes only for the attempt it holds, and the page and event reads answer from live pages.
    const src = 'smoke-p6-g5-chron';
    const campaign = 'smoke-p6-g5-campaign';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const store = await engine.chronicleStore();
      for (const name of ['queueCampaignRow', 'campaignSpentUsd', 'candidates', 'claim', 'finish', 'livePageId', 'eventProducers', 'addAttempt']) {
        expect(typeof (store as unknown as Record<string, unknown>)[name]).toBe('function');
      }
      const page = await engine.putPage('smoke-p6-g5/chron-page', { type: 'note', title: 'chron', compiled_truth: 'smoke body' }, { sourceId: src });
      const [{ content_hash: hash }] = await engine.executeRaw<{ content_hash: string }>(`SELECT content_hash FROM pages WHERE id = $1`, [page.id]) as [{ content_hash: string }];
      expect(await store.livePageId(src, 'smoke-p6-g5/chron-page')).toEqual({ id: page.id });
      expect(await store.livePageId(src, 'smoke-p6-g5/chron-none')).toBeUndefined();
      expect(await store.liveEventSlugs(src, 'day')).toEqual([]);
      expect(await store.liveEventHashes(src, ['smoke-p6-g5/chron-page', 'smoke-p6-g5/chron-none'])).toEqual([{ slug: 'smoke-p6-g5/chron-page', content_hash: hash }]);
      expect(await store.campaignSpentUsd(campaign)).toEqual({ usd: 0 });

      const queue = { sourceId: src, pageId: page.id, contentHash: hash, extractorVersion: 1, slug: 'smoke-p6-g5/chron-page', campaignId: campaign, attemptCapUsd: 1, maxAttempts: 3, pricingPolicy: 'smoke', maxUsd: 5, defaultMaxAttempts: 3 };
      expect(await store.queueCampaignRow(queue)).toBe(true);
      expect(await store.queueCampaignRow(queue)).toBe(false);
      const key = [src, page.id, hash, 1] as const;
      const candidates = await store.candidates(src, 1, false, 3, [], 10);
      expect(candidates.map((c) => c.page_id)).toEqual([page.id]);
      expect(await store.candidates(src, 2, false, 3, [], 10)).toEqual([]);

      const claimed = await store.claim(key, 60000, 'pending', 3);
      expect(claimed).not.toBeNull();
      expect(claimed!.attempts).toBe(1);
      expect(await store.claim(key, 60000, 'pending', 3)).toBeNull();
      await store.addAttemptCost(key, 0.25, 1);
      await store.addAttemptCost(key, 0.25, 1);
      expect(await store.campaignSpentUsd(campaign)).toEqual({ usd: 0.25 });
      await store.addAttemptCost(key, 0.5, 2);
      expect(await store.campaignSpentUsd(campaign)).toEqual({ usd: 0.75 });

      const finish = { state: 'extracted', reason: null, nextAttemptAt: null, unpriced: null, eventSlugs: ['smoke-p6-g5/chron-event'], eventHashes: ['smoke-hash'], attempt: 1,
        judgeInputHash: 'smoke-judge', judgeWindowChars: 10, judgeWindowHash: 'smoke-window', keepJudged: false, failures: 0 };
      await store.finish(key, { ...finish, attempt: 9 });
      expect((await engine.executeRaw<{ state: string }>(`SELECT state FROM chronicle_page_state WHERE page_id = $1`, [page.id]))[0]!.state).toBe('pending');
      await store.finish(key, finish);
      const done = (await engine.executeRaw<{ state: string; event_slugs: string[]; judge_input_hash: string }>(`SELECT state, event_slugs, judge_input_hash FROM chronicle_page_state WHERE page_id = $1`, [page.id]))[0]!;
      expect(done).toEqual({ state: 'extracted', event_slugs: ['smoke-p6-g5/chron-event'], judge_input_hash: 'smoke-judge' });
      expect(await store.eventProducers(src, page.id, ['smoke-p6-g5/chron-event'])).toEqual([{ event_slugs: ['smoke-p6-g5/chron-event'], judge_window_chars: 10, judge_window_hash: 'smoke-window' }]);
      expect(await store.eventProducers(src, page.id, ['smoke-p6-g5/chron-other'])).toEqual([]);
      expect(await store.addAttempt(key)).toEqual([{ attempts: 2 }]);
      expect(await store.inputFailures(src, page.id, 1, 'smoke-judge')).toMatchObject({ refused: false });
    } finally {
      await engine.executeRaw(`DELETE FROM chronicle_page_state WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: chronicleStore
// smoke: closedLoopWithActiveFact
  closedLoopWithActiveFact: async () => {
    // Finds a done or dropped loop whose commitment fact is still active, scoped to the source when one is given and unscoped for null; an open loop, an expired fact, another source and a missing loop answer null.
    const src = 'smoke-p6-g6-src-clw';
    const otherSrc = 'smoke-p6-g6-src-clw-o';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1), ($2, $2)', [src, otherSrc]);
    try {
      const mkFact = (text: string) => engine.insertFact({ fact: text, source: 'smoke-p6-g6', entity_slug: 'smoke-p6-g6/clw' }, { source_id: src });
      const mkLoop = async (key: string, factId: number, status: string) =>
        Number((await engine.executeRaw<{ id: string }>(
          `INSERT INTO open_loops (source_id, dedup_key, loop_type, summary, detector, fact_id, status) VALUES ($1, $2, 'commitment_owed_by_me', 'smoke', 'manual', $3, $4) RETURNING id`,
          [src, key, factId, status]))[0]!.id);
      const done = await mkFact('smoke-p6-g6 clw done');
      const dropped = await mkFact('smoke-p6-g6 clw dropped');
      const open = await mkFact('smoke-p6-g6 clw open');
      const expired = await mkFact('smoke-p6-g6 clw expired');
      const doneLoop = await mkLoop('clw-done', done.id, 'done');
      const droppedLoop = await mkLoop('clw-dropped', dropped.id, 'dropped');
      const openLoop = await mkLoop('clw-open', open.id, 'open');
      const expiredLoop = await mkLoop('clw-expired', expired.id, 'done');
      await engine.executeRaw('UPDATE facts SET expired_at = now() WHERE id = $1', [expired.id]);
      const got = await engine.closedLoopWithActiveFact(src, doneLoop);
      expect(got).toMatchObject({ status: 'done' });
      expect([Number(got!.id), Number(got!.fact_id)]).toEqual([doneLoop, done.id]);
      expect(await engine.closedLoopWithActiveFact(null, droppedLoop)).toMatchObject({ status: 'dropped' });
      expect(await engine.closedLoopWithActiveFact(otherSrc, doneLoop)).toBeNull();
      expect(await engine.closedLoopWithActiveFact(src, openLoop)).toBeNull();
      expect(await engine.closedLoopWithActiveFact(src, expiredLoop)).toBeNull();
      expect(await engine.closedLoopWithActiveFact(null, 2147000000)).toBeNull();
    } finally {
      await engine.executeRaw('DELETE FROM open_loops WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM facts WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id IN ($1, $2)', [src, otherSrc]);
    }
  },
// end smoke: closedLoopWithActiveFact
// smoke: countDeadDreamSubmissionRows
  countDeadDreamSubmissionRows: async () => {
    // Counts dead dream subagent jobs per base key as distinct queues inside the window, most deaths first; a reset time at or after the death hides it, and an old death never counts.
    const ids: number[] = [];
    const job = async (key: string, queue: string, status: string, source: string, ageHours: number, tokens = 0): Promise<void> => {
      const [r] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO minion_jobs(name, queue, status, idempotency_key, data, finished_at, tokens_input, submission_authority)
         VALUES ('subagent', $1, $2, $3, jsonb_build_object('source_id', $4::text), now() - ($5::double precision * interval '1 hour'), $6, '{"version":1,"kind":"application"}'::jsonb) RETURNING id`,
        [queue, status, key, source, ageHours, tokens]);
      ids.push(r!.id);
    };
    const spec = { keyPrefixes: ['smoke-p6-g5-syn:', 'smoke-p6-g5-pattern:'] as [string, string], patternsSourcePrefix: 'smoke-p6-g5-persrc:', synthFilePrefix: 'smoke-p6-g5-file:', resets: {}, windowHours: 24 };
    const mine = async (s: typeof spec) => (await engine.countDeadDreamSubmissionRows(s)).filter((r) => r.base_key.startsWith('smoke-p6-g5-'));
    try {
      expect(await mine(spec)).toEqual([]);
      await job('smoke-p6-g5-syn:k1:c1of2', 'smoke-p6-g5-q1', 'dead', 'default', 1);
      await job('smoke-p6-g5-syn:k1:c2of2', 'smoke-p6-g5-q2', 'dead', 'default', 2);
      await job('smoke-p6-g5-syn:old', 'smoke-p6-g5-q1', 'dead', 'default', 48);
      await job('smoke-p6-g5-syn:gone', 'smoke-p6-g5-q1', 'cancelled', 'default', 1);
      await job('smoke-p6-g5-pattern:x', 'smoke-p6-g5-q1', 'dead', 'srcA', 1);
      await job('smoke-p6-g5-pattern:y', 'smoke-p6-g5-q3', 'cancelled', 'srcA', 1, 5);
      const rows = await mine(spec);
      expect(rows.map((r) => [r.base_key, r.dead_submissions])).toEqual([['smoke-p6-g5-persrc:srcA', 2], ['smoke-p6-g5-syn:k1', 2]]);
      expect(typeof rows[0]!.last_dead_at).toBe('string');
      // A reset stamped after the deaths hides that key; one stamped before them leaves it.
      const later = new Date(Date.now() + 3_600_000).toISOString();
      expect((await mine({ ...spec, resets: { 'smoke-p6-g5-syn:k1': later } })).map((r) => r.base_key)).toEqual(['smoke-p6-g5-persrc:srcA']);
      const earlier = new Date(Date.now() - 100 * 3_600_000).toISOString();
      expect((await mine({ ...spec, resets: { 'smoke-p6-g5-syn:k1': earlier } })).map((r) => r.base_key)).toEqual(['smoke-p6-g5-persrc:srcA', 'smoke-p6-g5-syn:k1']);
      // A per-transcript row appears only once its deaths span two content keys.
      await job('smoke-p6-g5-syn:filename:a.txt:h1', 'smoke-p6-g5-q1', 'dead', 'default', 1);
      await job('smoke-p6-g5-syn:filename:b.txt:h1', 'smoke-p6-g5-q1', 'dead', 'default', 1);
      await job('smoke-p6-g5-syn:filename:a.txt:h2', 'smoke-p6-g5-q2', 'dead', 'default', 1);
      const files = (await mine(spec)).filter((r) => r.base_key.startsWith('smoke-p6-g5-file:'));
      expect(files.map((r) => [r.base_key, r.dead_submissions])).toEqual([['smoke-p6-g5-file:default:a.txt', 2]]);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE id = ANY($1::int[])`, [ids]);
    }
  },
// end smoke: countDeadDreamSubmissionRows
// smoke: countDerivedFactTaint
  countDerivedFactTaint: async () => {
    // Counts facts whose write origin carries taint_inputs, and how many of those are external_untrusted; adding one of each moves the counts by exactly one.
    const src = 'smoke-p6-g5-taint';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const before = await engine.countDerivedFactTaint();
      expect(Number.isInteger(before.derived)).toBe(true);
      expect(before.external).toBeLessThanOrEqual(before.derived);
      const a = await engine.insertFact({ fact: 'smoke-p6-g5 tainted external', source: 'smoke-p6-g5' }, { source_id: src });
      const b = await engine.insertFact({ fact: 'smoke-p6-g5 tainted kept', source: 'smoke-p6-g5' }, { source_id: src });
      await engine.insertFact({ fact: 'smoke-p6-g5 untainted', source: 'smoke-p6-g5' }, { source_id: src });
      // A raw write may only lower a tier (a raise is refused), so one row is lowered and the other keeps its stamped default.
      await engine.executeRaw(`UPDATE facts SET write_origin = '{"taint_inputs":["x"]}'::jsonb, trust_tier = 'external_untrusted' WHERE id = $1`, [a.id]);
      await engine.executeRaw(`UPDATE facts SET write_origin = '{"taint_inputs":["x"]}'::jsonb WHERE id = $1`, [b.id]);
      const after = await engine.countDerivedFactTaint();
      expect(after.derived).toBe(before.derived + 2);
      expect(after.external).toBe(before.external + 1);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: countDerivedFactTaint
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
// smoke: countOpenFactReasons
  countOpenFactReasons: async () => {
    // Counts a source's private facts by class and by the reason each stays private ('eligible' when none), ordered by class then reason; the cut, the id list and the source scope the count.
    const src = 'smoke-p6-g4-cofr';
    const slug = 'smoke-p6-g4/cofr-pub';
    // The 'default' source count is read before seeding: seeding another source must not change it.
    const defaultBefore = await engine.countOpenFactReasons({ sourceId: 'default', createdBefore: '2100-01-01T00:00:00Z', ids: null }, 30000);
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      await engine.putPage(slug, { type: 'note', title: 'Public', compiled_truth: 'public' }, { sourceId: src });
      await engine.putPage('smoke-p6-g4/cofr-priv', { type: 'note', title: 'Private', compiled_truth: 'private', frontmatter: { visibility: 'private' } }, { sourceId: src });
      const fenced = (n: number, onSlug: string) => ({ fact: `F${n}`, row_num: n, source_markdown_slug: onSlug, source: 'smoke' });
      const facts: Array<{ fact: string; row_num?: number; source_markdown_slug?: string; source: string }> = [
        fenced(1, slug),
        { fact: 'F2', source: 'mcp:put_page' },
        fenced(3, slug),
        fenced(4, slug),
        fenced(5, 'smoke-p6-g4/cofr-priv'),
        fenced(6, 'smoke-p6-g4/cofr-gone'),
        { fact: 'F7', source_markdown_slug: slug, source: 'smoke' },
        fenced(8, slug),
        fenced(9, 'memory/members/abc'),
        fenced(10, slug),
      ];
      for (const f of facts) {
        if (f.row_num !== undefined && f.source_markdown_slug !== undefined) await engine.insertFacts([{ ...f, row_num: f.row_num, source_markdown_slug: f.source_markdown_slug }], { source_id: src });
        else {
          await engine.insertFact(f, { source_id: src });
          // insertFact does not store the holding page: an unfenced fact's slug is set directly.
          if (f.source_markdown_slug !== undefined) await engine.executeRaw(`UPDATE facts SET source_markdown_slug = $3 WHERE source_id = $1 AND fact = $2`, [src, f.fact, f.source_markdown_slug]);
        }
      }
      const id: Record<number, number> = {};
      for (let n = 1; n <= 10; n++) id[n] = (await engine.executeRaw<{ id: number }>(`SELECT id FROM facts WHERE source_id = $1 AND fact = $2`, [src, `F${n}`]))[0].id;
      await engine.executeRaw(`UPDATE facts SET expired_at = now() WHERE id = $1`, [id[3]]);
      await engine.executeRaw(`UPDATE facts SET superseded_by = $2 WHERE id = $1`, [id[4], id[1]]);
      await engine.insertTrustProposal({ action: 'confirm', sourceId: src, target: { table: 'facts', id: id[8] }, before: {}, after: {}, proposer: 'smoke' });
      await engine.executeRaw(`SET session_replication_role = replica`);
      try {
        await engine.executeRaw(`INSERT INTO fact_purges(source_id, visibility, subject, fact_hash) VALUES ($1, 'private', '*', gbrain_fact_fingerprint('F10'))`, [src]);
      } finally {
        await engine.executeRaw(`SET session_replication_role = DEFAULT`);
      }
      await engine.executeRaw(`UPDATE facts SET created_at = '2001-01-01T00:00:00Z' WHERE id = $1`, [id[1]]);
      const sel = { sourceId: src, createdBefore: '2100-01-01T00:00:00Z', ids: null };
      expect(await engine.countOpenFactReasons(sel, 30000)).toEqual([
        { cls: 'fenced', reason: 'contested', n: 1 },
        { cls: 'fenced', reason: 'eligible', n: 1 },
        { cls: 'fenced', reason: 'expired', n: 1 },
        { cls: 'fenced', reason: 'holding_page_missing', n: 1 },
        { cls: 'fenced', reason: 'holding_page_private', n: 1 },
        { cls: 'fenced', reason: 'member_page', n: 1 },
        { cls: 'fenced', reason: 'superseded', n: 1 },
        { cls: 'fenced', reason: 'withdrawn', n: 1 },
        { cls: 'unfenced', reason: 'eligible', n: 1 },
        { cls: 'unpaged:mcp:put_page', reason: 'eligible', n: 1 },
      ]);
      expect(await engine.countOpenFactReasons({ ...sel, createdBefore: '2002-01-01T00:00:00Z' }, 30000)).toEqual([{ cls: 'fenced', reason: 'eligible', n: 1 }]);
      expect(await engine.countOpenFactReasons({ ...sel, ids: [id[3], id[7]] }, 30000)).toEqual([
        { cls: 'fenced', reason: 'expired', n: 1 }, { cls: 'unfenced', reason: 'eligible', n: 1 },
      ]);
      expect(await engine.countOpenFactReasons({ ...sel, sourceId: 'default' }, 30000)).toEqual(defaultBefore);
    } finally {
      await engine.executeRaw(`DELETE FROM fact_purges WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM trust_proposals WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM facts WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: countOpenFactReasons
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
// smoke: deleteUnreferencedSecretEntry
  deleteUnreferencedSecretEntry: async () => {
    // Deletes an entry only while no occurrence references it; an unknown id or a referenced entry stays and answers false.
    const src = 'smoke-p6-g6-src-del';
    const mac = 'a'.repeat(64);
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      expect(await engine.insertSecretEntry({ id: 'ss_a6a600000001', sourceId: src, rule: 'smoke_rule', ciphertext: 'c', nonce: 'n', tag: 't', keyId: '1'.repeat(16), keyHost: 'h', valueMac: mac }, 'value')).toBe('ss_a6a600000001');
      await engine.insertSecretOccurrence({ entryId: 'ss_a6a600000001', sourceId: src, pageId: null, slug: null, field: 'compiled_truth', origin: 'capture', commit: null, path: null, line: null, preFieldSha256: null, createdBy: 'smoke' });
      expect(await engine.deleteUnreferencedSecretEntry('ss_a6a600000001')).toBe(false);
      expect(await engine.secretEntryExists('ss_a6a600000001')).toBe(true);
      await engine.executeRaw('DELETE FROM secret_store_occurrence WHERE entry_id = $1', ['ss_a6a600000001']);
      expect(await engine.deleteUnreferencedSecretEntry('ss_a6a600000001')).toBe(true);
      expect(await engine.secretEntryExists('ss_a6a600000001')).toBe(false);
      expect(await engine.deleteUnreferencedSecretEntry('ss_a6a600000001')).toBe(false);
    } finally {
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: deleteUnreferencedSecretEntry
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
// smoke: findSecretEntryByMac
  findSecretEntryByMac: async () => {
    // Finds the entry id holding a (source, value MAC); another source or an unknown MAC answers null.
    const [a, b] = ['smoke-p6-g6-src-mac-a', 'smoke-p6-g6-src-mac-b'];
    const mac = 'b'.repeat(64);
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1), ($2, $2)', [a, b]);
    try {
      expect(await engine.findSecretEntryByMac(a, mac)).toBeNull();
      await engine.insertSecretEntry({ id: 'ss_a6a600000002', sourceId: a, rule: 'smoke_rule', ciphertext: 'c', nonce: 'n', tag: 't', keyId: '1'.repeat(16), keyHost: 'h', valueMac: mac }, 'value');
      expect(await engine.findSecretEntryByMac(a, mac)).toBe('ss_a6a600000002');
      expect(await engine.findSecretEntryByMac(b, mac)).toBeNull();
      expect(await engine.findSecretEntryByMac(a, 'c'.repeat(64))).toBeNull();
    } finally {
      await engine.executeRaw('DELETE FROM sources WHERE id IN ($1, $2)', [a, b]);
    }
  },
// end smoke: findSecretEntryByMac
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
// smoke: hasGuestSource
  hasGuestSource: async () => {
    // false while no source is a guest; true once a source's config marks it a guest, and false again when that source is gone.
    const src = 'smoke-p6-g6-src-guest';
    expect(await engine.hasGuestSource()).toBe(false);
    try {
      await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ($1, $1, '{"guest": true}'::jsonb)`, [src]);
      expect(await engine.hasGuestSource()).toBe(true);
    } finally {
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
    expect(await engine.hasGuestSource()).toBe(false);
  },
// end smoke: hasGuestSource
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
// smoke: insertBackupSecretEntry
  insertBackupSecretEntry: async () => {
    // Writes a backed-up entry (status and timestamps as given) once; a held id or a source this brain lacks writes nothing.
    const src = 'smoke-p6-g6-src-bk';
    const row = { id: 'ss_a6a600000003', source_id: src, rule: 'smoke_rule', ciphertext: 'c', nonce: 'n', tag: 't', key_id: '2'.repeat(16), key_host: 'h', value_mac: 'd'.repeat(64), status: 'allowed' as const, created_at: '2026-01-02T03:04:05.678Z', updated_at: '2026-02-03T04:05:06.789Z' };
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      expect(await engine.insertBackupSecretEntry({ ...row, id: 'ss_a6a600000004', source_id: 'smoke-p6-g6-src-bk-missing' })).toBe(false);
      expect(await engine.secretEntryExists('ss_a6a600000004')).toBe(false);
      expect(await engine.insertBackupSecretEntry(row)).toBe(true);
      expect(await engine.insertBackupSecretEntry(row)).toBe(false);
      const [stored] = await engine.executeRaw<{ status: string; created: string; updated: string }>(
        `SELECT status, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created, to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS updated FROM secret_store WHERE id = $1`, [row.id]);
      expect(stored).toEqual({ status: 'allowed', created: row.created_at, updated: row.updated_at });
    } finally {
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: insertBackupSecretEntry
// smoke: insertBackupSecretOccurrence
  insertBackupSecretOccurrence: async () => {
    // Writes a backed-up occurrence once (an identical row is not written twice); a page place whose page does not hold the slug is refused.
    const src = 'smoke-p6-g6-src-bko';
    const slug = 'smoke-p6-g6/bko-page';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const page = await engine.putPage(slug, { type: 'note', title: 'Bko', compiled_truth: 'body.' }, { sourceId: src });
      await engine.insertBackupSecretEntry({ id: 'ss_a6a600000005', source_id: src, rule: 'smoke_rule', ciphertext: 'c', nonce: 'n', tag: 't', key_id: '3'.repeat(16), key_host: 'h', value_mac: 'e'.repeat(64), status: 'active', created_at: '2026-01-02T03:04:05.678Z', updated_at: '2026-01-02T03:04:05.678Z' });
      const occ = { entry_id: 'ss_a6a600000005', source_id: src, page_id: page.id, slug, field: 'compiled_truth', origin: 'capture' as const, commit_sha: null, path: null, line: null, pre_field_sha256: null, created_by: 'smoke', created_at: '2026-01-02T03:04:05.678Z' };
      expect(await engine.insertBackupSecretOccurrence(occ, page.id)).toBe(true);
      expect(await engine.insertBackupSecretOccurrence(occ, page.id)).toBe(false);
      expect(await engine.insertBackupSecretOccurrence({ ...occ, slug: 'smoke-p6-g6/other-slug', field: 'title' }, page.id)).toBe(false);
      const rows = await engine.listSecretOccurrences('ss_a6a600000005');
      expect(rows).toHaveLength(1);
      expect(rows[0].page_id).toBe(page.id);
      expect(rows[0].slug).toBe(slug);
      // A commit place needs no page.
      expect(await engine.insertBackupSecretOccurrence({ ...occ, page_id: null, slug: null, field: 'body', commit_sha: 'abc123', path: 'x.md', line: 3 }, null)).toBe(true);
      expect(await engine.listSecretOccurrences('ss_a6a600000005')).toHaveLength(2);
    } finally {
      await engine.executeRaw('DELETE FROM secret_store_occurrence WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: insertBackupSecretOccurrence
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
// smoke: insertSecretEntry
  insertSecretEntry: async () => {
    // Answers the id when it wrote; 'value' skips a (source, value) another id holds, and an id clash writes nothing.
    const src = 'smoke-p6-g6-src-ins';
    const base = { sourceId: src, rule: 'smoke_rule', ciphertext: 'c', nonce: 'n', tag: 't', keyId: '4'.repeat(16), keyHost: 'h' };
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      expect(await engine.insertSecretEntry({ ...base, id: 'ss_a6a600000006', valueMac: 'f'.repeat(64) }, 'value')).toBe('ss_a6a600000006');
      // Same value under another id: skipped.
      expect(await engine.insertSecretEntry({ ...base, id: 'ss_a6a600000007', valueMac: 'f'.repeat(64) }, 'value')).toBeNull();
      expect(await engine.secretEntryExists('ss_a6a600000007')).toBe(false);
      // Same value, 'any': the conflict on any key skips it too.
      expect(await engine.insertSecretEntry({ ...base, id: 'ss_a6a600000007', valueMac: 'f'.repeat(64) }, 'any')).toBeNull();
      // A different value under a fresh id lands; a clash on the id alone writes nothing under 'any'.
      expect(await engine.insertSecretEntry({ ...base, id: 'ss_a6a600000007', valueMac: '0'.repeat(64) }, 'any')).toBe('ss_a6a600000007');
      expect(await engine.insertSecretEntry({ ...base, id: 'ss_a6a600000007', valueMac: '9'.repeat(64) }, 'any')).toBeNull();
      const entry = await engine.readSecretEntry('ss_a6a600000006');
      expect(entry).toMatchObject({ id: 'ss_a6a600000006', source_id: src, rule: 'smoke_rule', status: 'active', key_id: '4'.repeat(16) });
    } finally {
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: insertSecretEntry
// smoke: insertSecretOccurrence
  insertSecretOccurrence: async () => {
    // Records one place of an entry; a read lists it back with the columns as given, and an unknown entry is refused by the key.
    const src = 'smoke-p6-g6-src-occ';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      await engine.insertSecretEntry({ id: 'ss_a6a600000008', sourceId: src, rule: 'smoke_rule', ciphertext: 'c', nonce: 'n', tag: 't', keyId: '5'.repeat(16), keyHost: 'h', valueMac: '1'.repeat(64) }, 'value');
      const o = { entryId: 'ss_a6a600000008', sourceId: src, pageId: null, slug: 'smoke-p6-g6/occ', field: 'timeline', origin: 'transcript' as const, commit: 'deadbeef', path: 'a/b.md', line: 7, preFieldSha256: '2'.repeat(64), createdBy: 'smoke' };
      expect(await engine.insertSecretOccurrence(o)).toBeUndefined();
      const rows = await engine.listSecretOccurrences('ss_a6a600000008');
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ page_id: null, source_id: src, slug: 'smoke-p6-g6/occ', field: 'timeline', origin: 'transcript', commit_sha: 'deadbeef', path: 'a/b.md', line: 7 });
      await expect(engine.insertSecretOccurrence({ ...o, entryId: 'ss_a6a6ffffffff' })).rejects.toThrow();
    } finally {
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: insertSecretOccurrence
// smoke: invalidateContentDriftChunks
  invalidateContentDriftChunks: async () => {
    // Drops the vector of each chunk whose text changed since it was embedded and reports {last_id, checked, drifted}; an invalid window is refused.
    const src = 'smoke-p6-g4-cdrift';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      await expect(engine.invalidateContentDriftChunks({ column: 'embedding', afterChunkId: 0, limit: 0 })).rejects.toThrow('invalid content-drift batch window');
      await engine.putPage('smoke-p6-g4/cdrift', { type: 'note', title: 'Drift', compiled_truth: 'drift body' }, { sourceId: src });
      await engine.upsertChunks('smoke-p6-g4/cdrift', [
        { chunk_index: 0, chunk_text: 'drift body', chunk_source: 'compiled_truth', embedding: unitEmbedding(), token_count: 2 },
      ], { sourceId: src });
      const [mine] = await engine.executeRaw<{ id: number }>(`SELECT id FROM content_chunks WHERE page_id = (SELECT id FROM pages WHERE source_id = $1)`, [src]);
      // The window is one chunk wide, starting just before this page's chunk, so the seeded chunks are never examined.
      const window = { column: 'embedding', afterChunkId: Number(mine.id) - 1, limit: 1, sourceId: src };
      // An untouched chunk's text still matches its embedded hash: examined, not drifted.
      const clean = await engine.invalidateContentDriftChunks(window);
      expect([Number(clean.checked), Number(clean.drifted)]).toEqual([1, 0]);
      await engine.executeRaw(`UPDATE content_chunks SET chunk_text = 'drift body, edited' WHERE page_id = (SELECT id FROM pages WHERE source_id = $1)`, [src]);
      const drifted = await engine.invalidateContentDriftChunks(window);
      expect([Number(drifted.checked), Number(drifted.drifted)]).toEqual([1, 1]);
      expect(Number(drifted.last_id)).toBe(Number(mine.id));
      const rows = await engine.executeRaw<{ has_vector: boolean }>(
        `SELECT embedding IS NOT NULL AS has_vector FROM content_chunks WHERE page_id = (SELECT id FROM pages WHERE source_id = $1)`, [src]);
      expect(rows).toEqual([{ has_vector: false }]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: invalidateContentDriftChunks
// smoke: isCalibrationProfileUnchanged
  isCalibrationProfileUnchanged: async () => {
    // True only when the newest stored profile for the source and holder matches the scorecard and model exactly (null scores match null scores); no profile, another holder, a changed number or another model is false.
    const src = 'smoke-p6-g4-cal';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const spec = { sourceId: src, holder: 'smoke-holder', totalResolved: 10, brier: 0.25, accuracy: 0.75, partialRate: null, modelId: 'smoke-model' };
      expect(await engine.isCalibrationProfileUnchanged(spec)).toBe(false);
      const row = { sourceId: src, holder: 'smoke-holder', totalResolved: 10, brier: 0.25, accuracy: 0.75, partialRate: null, gradeCompletion: 1, domainScorecards: {}, patternStatements: [], voiceGatePassed: true, voiceGateAttempts: 1, activeBiasTags: [], modelId: 'smoke-model' };
      await engine.insertCalibrationProfile({ ...row, generatedAt: new Date(Date.now() - 60_000) });
      expect(await engine.isCalibrationProfileUnchanged(spec)).toBe(true);
      expect(await engine.isCalibrationProfileUnchanged({ ...spec, holder: 'smoke-other-holder' })).toBe(false);
      expect(await engine.isCalibrationProfileUnchanged({ ...spec, totalResolved: 11 })).toBe(false);
      expect(await engine.isCalibrationProfileUnchanged({ ...spec, brier: 0.5 })).toBe(false);
      expect(await engine.isCalibrationProfileUnchanged({ ...spec, partialRate: 0.1 })).toBe(false);
      expect(await engine.isCalibrationProfileUnchanged({ ...spec, modelId: 'another-model' })).toBe(false);
      // Only the newest profile counts: a later one with a different score makes the older match stale.
      await engine.insertCalibrationProfile({ ...row, totalResolved: 12, generatedAt: new Date() });
      expect(await engine.isCalibrationProfileUnchanged(spec)).toBe(false);
      expect(await engine.isCalibrationProfileUnchanged({ ...spec, totalResolved: 12 })).toBe(true);
    } finally {
      await engine.executeRaw(`DELETE FROM calibration_profiles WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: isCalibrationProfileUnchanged
// smoke: killTimedOutJobs
  killTimedOutJobs: async () => {
    // Dead-letters only active jobs past timeout_at that still hold a live lease, counting the attempt and clearing the lock; unexpired, lapsed-lease, drain-lease and non-active jobs are left alone.
    const ids: number[] = [];
    const job = async (status: string, queue: string, timeoutAt: string, lockUntil: string): Promise<number> => {
      const [r] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO minion_jobs(name, queue, status, submission_authority, attempts_started, lock_token, lock_until, timeout_at, started_at)
         VALUES ('smoke-p6-g5-timeout', $1, $2, '{"version":1,"kind":"application"}'::jsonb, 1, 'smoke-p6-g5-token', now() + ($4::double precision * interval '1 minute'), now() + ($3::double precision * interval '1 minute'), now() - interval '1 hour') RETURNING id`,
        [queue, status, timeoutAt, lockUntil]);
      ids.push(r!.id);
      return r!.id;
    };
    try {
      expect(await engine.killTimedOutJobs()).toEqual([]);
      const victim = await job('active', 'smoke-p6-g5-q', '-5', '5');
      const future = await job('active', 'smoke-p6-g5-q', '5', '5');
      const lapsed = await job('active', 'smoke-p6-g5-q', '-5', '-5');
      const drain = await job('active', 'gbrain-drain-lease', '-5', '5');
      const waiting = await job('waiting', 'smoke-p6-g5-q', '-5', '5');
      const killed = await engine.killTimedOutJobs();
      expect(killed.map((r) => Number(r.id))).toEqual([victim]);
      expect(killed[0]).toMatchObject({ status: 'dead', error_text: 'timeout exceeded', attempts_made: 1, lock_token: null });
      const state = await engine.executeRaw<{ id: number; status: string }>(`SELECT id, status FROM minion_jobs WHERE id = ANY($1::int[]) ORDER BY id`, [[victim, future, lapsed, drain, waiting]]);
      expect(state.map((r) => [r.id, r.status])).toEqual([[victim, 'dead'], [future, 'active'], [lapsed, 'active'], [drain, 'active'], [waiting, 'waiting']]);
      expect(await engine.killTimedOutJobs()).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE id = ANY($1::int[])`, [ids]);
    }
  },
// end smoke: killTimedOutJobs
// smoke: killWallClockJobs
  killWallClockJobs: async () => {
    // Dead-letters active jobs running past twice their timeout_ms (else twice the lease times max_stalled), counting the attempt; a job inside its threshold, a not-yet-started job and the drain lease survive.
    const ids: number[] = [];
    const job = async (queue: string, timeoutMs: number | null, startedAgoMin: number | null): Promise<number> => {
      const [r] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO minion_jobs(name, queue, status, submission_authority, attempts_started, lock_token, lock_until, timeout_ms, max_stalled, started_at)
         VALUES ('smoke-p6-g5-wall', $1, 'active', '{"version":1,"kind":"application"}'::jsonb, 1, 'smoke-p6-g5-token', now() + interval '5 minutes', $2, 1,
                 CASE WHEN $3::double precision IS NULL THEN NULL ELSE now() - ($3::double precision * interval '1 minute') END) RETURNING id`,
        [queue, timeoutMs, startedAgoMin]);
      ids.push(r!.id);
      return r!.id;
    };
    try {
      expect(await engine.killWallClockJobs(1_000)).toEqual([]);
      const explicit = await job('smoke-p6-g5-q', 1_000, 60);
      const byLease = await job('smoke-p6-g5-q', null, 60);
      const roomy = await job('smoke-p6-g5-q', 10_000_000, 60);
      const unstarted = await job('smoke-p6-g5-q', 1_000, null);
      const drain = await job('gbrain-drain-lease', 1_000, 60);
      // A one-hour-old job with no timeout_ms is inside twice a one-day lease, so only the explicit-timeout job dies.
      const first = await engine.killWallClockJobs(86_400_000);
      expect(first.map((r) => Number(r.id))).toEqual([explicit]);
      expect(first[0]).toMatchObject({ status: 'dead', error_text: 'wall-clock timeout exceeded', attempts_made: 1, lock_token: null });
      const second = await engine.killWallClockJobs(1_000);
      expect(second.map((r) => Number(r.id))).toEqual([byLease]);
      const state = await engine.executeRaw<{ id: number; status: string }>(`SELECT id, status FROM minion_jobs WHERE id = ANY($1::int[]) ORDER BY id`, [[explicit, byLease, roomy, unstarted, drain]]);
      expect(state.map((r) => [r.id, r.status])).toEqual([[explicit, 'dead'], [byLease, 'dead'], [roomy, 'active'], [unstarted, 'active'], [drain, 'active']]);
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE id = ANY($1::int[])`, [ids]);
    }
  },
// end smoke: killWallClockJobs
// smoke: listActiveFactIdsOfPage
  listActiveFactIdsOfPage: async () => {
    // Returns the ids of a page coordinate's unexpired facts only; an expired fact, another page, or an unknown page never appears.
    const src = 'smoke-p6-g5-active-ids';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const { ids } = await engine.insertFacts([
        { fact: 'smoke-p6-g5 active one', source: 'smoke-p6-g5', row_num: 1, source_markdown_slug: 'smoke-p6-g5/page' },
        { fact: 'smoke-p6-g5 expired two', source: 'smoke-p6-g5', row_num: 2, source_markdown_slug: 'smoke-p6-g5/page', expired_at: new Date('2020-01-01T00:00:00Z') },
        { fact: 'smoke-p6-g5 other page', source: 'smoke-p6-g5', row_num: 1, source_markdown_slug: 'smoke-p6-g5/other' },
      ], { source_id: src });
      const got = await engine.listActiveFactIdsOfPage(src, 'smoke-p6-g5/page');
      expect(got.map((r) => Number(r.id))).toEqual([ids[0]!]);
      expect(await engine.listActiveFactIdsOfPage(src, 'smoke-p6-g5/missing')).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listActiveFactIdsOfPage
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
// smoke: listAllowedSecretMacs
  listAllowedSecretMacs: async () => {
    // Lists only the restored (allowed) values: of one source, or of every source in key order; active entries are left out.
    const [a, b] = ['smoke-p6-g6-src-al-a', 'smoke-p6-g6-src-al-b'];
    const base = { rule: 'smoke_rule', ciphertext: 'c', nonce: 'n', tag: 't', keyHost: 'h' };
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1), ($2, $2)', [a, b]);
    try {
      await engine.insertSecretEntry({ ...base, id: 'ss_a6a600000009', sourceId: a, keyId: '6'.repeat(16), valueMac: '3'.repeat(64) }, 'value');
      await engine.insertSecretEntry({ ...base, id: 'ss_a6a60000000a', sourceId: a, keyId: '6'.repeat(16), valueMac: '4'.repeat(64) }, 'value');
      await engine.insertSecretEntry({ ...base, id: 'ss_a6a60000000b', sourceId: b, keyId: '7'.repeat(16), valueMac: '5'.repeat(64) }, 'value');
      expect(await engine.listAllowedSecretMacs(a)).toEqual([]);
      await engine.executeRaw(`UPDATE secret_store SET status = 'allowed', updated_at = now() WHERE id IN ('ss_a6a600000009', 'ss_a6a60000000b')`);
      expect(await engine.listAllowedSecretMacs(a)).toEqual([{ key_id: '6'.repeat(16), value_mac: '3'.repeat(64) }]);
      expect(await engine.listAllowedSecretMacs('smoke-p6-g6-src-al-none')).toEqual([]);
      const all = await engine.listAllowedSecretMacs(null);
      const mine = all.filter((m) => [a, b].length && ['3'.repeat(64), '4'.repeat(64), '5'.repeat(64)].includes(m.value_mac));
      expect(mine).toEqual([{ key_id: '6'.repeat(16), value_mac: '3'.repeat(64) }, { key_id: '7'.repeat(16), value_mac: '5'.repeat(64) }]);
    } finally {
      await engine.executeRaw('DELETE FROM sources WHERE id IN ($1, $2)', [a, b]);
    }
  },
// end smoke: listAllowedSecretMacs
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
// smoke: listCanonicalFenceRowNums
  listCanonicalFenceRowNums: async () => {
    // Returns the fence row numbers a page coordinate's facts hold (expired ones too); facts with no row number, other pages and unknown pages add none.
    const src = 'smoke-p6-g5-fence-rows';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      expect(await engine.listCanonicalFenceRowNums(src, 'smoke-p6-g5/page')).toEqual([]);
      await engine.insertFacts([
        { fact: 'smoke-p6-g5 row three', source: 'smoke-p6-g5', row_num: 3, source_markdown_slug: 'smoke-p6-g5/page' },
        { fact: 'smoke-p6-g5 row one', source: 'smoke-p6-g5', row_num: 1, source_markdown_slug: 'smoke-p6-g5/page', expired_at: new Date('2020-01-01T00:00:00Z') },
        { fact: 'smoke-p6-g5 row other', source: 'smoke-p6-g5', row_num: 7, source_markdown_slug: 'smoke-p6-g5/other' },
      ], { source_id: src });
      await engine.insertFact({ fact: 'smoke-p6-g5 no row', source: 'smoke-p6-g5', entity_slug: 'smoke-p6-g5/page' }, { source_id: src });
      const rows = await engine.listCanonicalFenceRowNums(src, 'smoke-p6-g5/page');
      expect(rows.map((r) => r.row_num).sort((a, b) => a - b)).toEqual([1, 3]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listCanonicalFenceRowNums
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
// smoke: listConceptInputRows
  listConceptInputRows: async () => {
    // Lists each (concept, atom) input: linked when a concept-provenance link joins them, unlinked when only the atom's concepts list names the concept; a deleted atom and a non-atom are not inputs, and no concepts list nothing.
    const src = 'smoke-p6-g6-src-cin';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const mk = (slug: string, type: string, frontmatter: Record<string, unknown>) =>
        engine.putPage(slug, { type, title: slug, compiled_truth: 'body.', frontmatter }, { sourceId: src });
      const concept = await mk('concepts/smoke-p6-g6-cin', 'concept', { synthesized_by: 'synthesize_concepts-v1' });
      const both = await mk('smoke-p6-g6/cin-both', 'atom', { concepts: ['concepts/smoke-p6-g6-cin'] });
      const refOnly = await mk('smoke-p6-g6/cin-ref', 'atom', { concepts: ['concepts/smoke-p6-g6-cin'] });
      const linkOnly = await mk('smoke-p6-g6/cin-link', 'atom', {});
      const deadAtom = await mk('smoke-p6-g6/cin-dead', 'atom', { concepts: ['concepts/smoke-p6-g6-cin'] });
      await mk('smoke-p6-g6/cin-note', 'note', { concepts: ['concepts/smoke-p6-g6-cin'] });
      await engine.executeRaw('UPDATE pages SET deleted_at = now() WHERE id = $1', [deadAtom.id]);
      for (const atom of [both, linkOnly]) {
        await engine.executeRaw(`INSERT INTO links (from_page_id, to_page_id, link_type, link_source) VALUES ($1, $2, 'synthesized_from', 'concept-provenance')`, [concept.id, atom.id]);
      }
      expect(await engine.listConceptInputRows([], 5000)).toEqual([]);
      const rows = await engine.listConceptInputRows([concept.id], 5000);
      expect(rows.map((r) => [Number(r.concept_id), Number(r.atom_id), r.linked]).sort((x, y) => (x[1] as number) - (y[1] as number))).toEqual([
        [concept.id, both.id, true],
        [concept.id, refOnly.id, false],
        [concept.id, linkOnly.id, true],
      ].sort((x, y) => (x[1] as number) - (y[1] as number)));
    } finally {
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: listConceptInputRows
// smoke: listConceptLineageRows
  listConceptLineageRows: async () => {
    // Lists the live synthesized concepts of the sources (only the named ids when given) in id order with stored visibility and size; a plain concept, a deleted one and another source's are left out.
    const src = 'smoke-p6-g6-src-cln';
    const otherSrc = 'smoke-p6-g6-src-cln-o';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1), ($2, $2)', [src, otherSrc]);
    try {
      const mk = (source: string, slug: string, frontmatter: Record<string, unknown>) =>
        engine.putPage(slug, { type: 'concept', title: slug, compiled_truth: 'twelve chars', frontmatter }, { sourceId: source });
      const open = await mk(src, 'concepts/smoke-p6-g6-cln-open', { synthesized_by: 'synthesize_concepts-v1' });
      const priv = await mk(src, 'concepts/smoke-p6-g6-cln-priv', { synthesized_by: 'synthesize_concepts-v1', visibility: 'private' });
      await mk(src, 'concepts/smoke-p6-g6-cln-plain', {});
      const dead = await mk(src, 'concepts/smoke-p6-g6-cln-dead', { synthesized_by: 'synthesize_concepts-v1' });
      await mk(otherSrc, 'concepts/smoke-p6-g6-cln-foreign', { synthesized_by: 'synthesize_concepts-v1' });
      await engine.executeRaw('UPDATE pages SET deleted_at = now() WHERE id = $1', [dead.id]);
      const rows = await engine.listConceptLineageRows([src], null, 5000);
      expect(rows.map((r) => [Number(r.id), r.source_id, r.slug, r.type, r.visibility, Number(r.chars)])).toEqual([
        [open.id, src, 'concepts/smoke-p6-g6-cln-open', 'concept', null, 12],
        [priv.id, src, 'concepts/smoke-p6-g6-cln-priv', 'concept', 'private', 12],
      ]);
      expect((await engine.listConceptLineageRows([src], [priv.id, dead.id], 5000)).map((r) => Number(r.id))).toEqual([priv.id]);
      expect(await engine.listConceptLineageRows([src], [], 5000)).toEqual([]);
      expect(await engine.listConceptLineageRows([], null, 5000)).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM pages WHERE source_id IN ($1, $2)', [src, otherSrc]);
      await engine.executeRaw('DELETE FROM sources WHERE id IN ($1, $2)', [src, otherSrc]);
    }
  },
// end smoke: listConceptLineageRows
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
// smoke: listFactIdsStillOnPage
  listFactIdsStillOnPage: async () => {
    // Of the given fact ids, returns only the unexpired ones now on the named page; expired facts, facts on another page and unknown ids are dropped.
    const src = 'smoke-p6-g5-still-on-page';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const { ids } = await engine.insertFacts([
        { fact: 'smoke-p6-g5 here', source: 'smoke-p6-g5', row_num: 1, source_markdown_slug: 'smoke-p6-g5/page' },
        { fact: 'smoke-p6-g5 expired here', source: 'smoke-p6-g5', row_num: 2, source_markdown_slug: 'smoke-p6-g5/page', expired_at: new Date('2020-01-01T00:00:00Z') },
        { fact: 'smoke-p6-g5 elsewhere', source: 'smoke-p6-g5', row_num: 1, source_markdown_slug: 'smoke-p6-g5/other' },
      ], { source_id: src });
      expect(await engine.listFactIdsStillOnPage([], 'smoke-p6-g5/page')).toEqual([]);
      const got = await engine.listFactIdsStillOnPage([...ids, 999_999_999], 'smoke-p6-g5/page');
      expect(got.map((r) => Number(r.id))).toEqual([ids[0]!]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listFactIdsStillOnPage
// smoke: listFenceRowTrust
  listFenceRowTrust: async () => {
    // For each fence row key answers the stored tier of the live fact at that row (an expired fact is skipped), ordered by slug and row; a key with no live fact has no row and an empty key list reads nothing.
    const src = 'smoke-p6-g4-lfrt';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      expect(await engine.listFenceRowTrust([])).toEqual([]);
      await engine.putPage('smoke-p6-g4/fence', { type: 'note', title: 'Fence', compiled_truth: 'fence body' }, { sourceId: src });
      const slug = 'smoke-p6-g4/fence';
      const first = await engine.insertFacts([{ fact: 'first claim', row_num: 3, source_markdown_slug: slug, source: 'smoke' }, { fact: 'other row claim', row_num: 4, source_markdown_slug: slug, source: 'smoke' }], { source_id: src });
      expect(first.inserted).toBe(2);
      // A tier raise is refused by the trust trigger on the write path, so stamp the tiers with triggers off, then restore the setting.
      const stamp = async (id: number, tier: string) => {
        await engine.executeRaw(`SET session_replication_role = replica`);
        try {
          await engine.executeRaw(`UPDATE facts SET trust_tier = $2 WHERE id = $1`, [id, tier]);
        } finally {
          await engine.executeRaw(`SET session_replication_role = DEFAULT`);
        }
      };
      await stamp(first.ids[0], 'agent_written');
      await stamp(first.ids[1], 'tool_observed');
      const keys = [{ source_id: src, slug, row_num: 4 }, { source_id: src, slug, row_num: 3 }, { source_id: src, slug, row_num: 9 }];
      expect(await engine.listFenceRowTrust(keys)).toEqual([
        { source_id: src, slug, row_num: 3, trust_tier: 'agent_written', flagged: false, contested: null },
        { source_id: src, slug, row_num: 4, trust_tier: 'tool_observed', flagged: false, contested: null },
      ]);
      // An expired fact is skipped: with the row-3 fact retired, the key has no live fact and no row.
      await engine.executeRaw(`UPDATE facts SET expired_at = now() WHERE id = $1`, [first.ids[0]]);
      expect(await engine.listFenceRowTrust([{ source_id: src, slug, row_num: 3 }])).toEqual([]);
      expect(await engine.listFenceRowTrust(keys)).toEqual([
        { source_id: src, slug, row_num: 4, trust_tier: 'tool_observed', flagged: false, contested: null },
      ]);
      // The same slug and row in another source is a different key.
      expect(await engine.listFenceRowTrust([{ source_id: 'default', slug, row_num: 3 }])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM facts WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listFenceRowTrust
// smoke: listFileRowsForVerify
  listFileRowsForVerify: async () => {
    // Returns file rows ordered by storage path in byte order and never more than 1000 of them.
    try {
      await engine.executeRaw(
        `INSERT INTO files(filename, storage_path, mime_type, size_bytes, content_hash) VALUES ('b.txt', 'smoke-p6-g5/B-upper', 'text/plain', 3, 'smoke-p6-g5-h1'), ('a.txt', 'smoke-p6-g5/a-lower', 'text/plain', 4, 'smoke-p6-g5-h2')`);
      const mine = (await engine.listFileRowsForVerify()).filter((r) => String(r.storage_path).startsWith('smoke-p6-g5/'));
      expect(mine.map((r) => String(r.storage_path))).toEqual(['smoke-p6-g5/B-upper', 'smoke-p6-g5/a-lower']);
      expect(mine[0]).toMatchObject({ filename: 'b.txt', mime_type: 'text/plain', content_hash: 'smoke-p6-g5-h1' });
      expect(Number(mine[1]!.size_bytes)).toBe(4);
      await engine.executeRaw(
        `INSERT INTO files(filename, storage_path, content_hash) SELECT 'f.bin', 'smoke-p6-g5/cap/' || lpad(g::text, 4, '0'), 'smoke-p6-g5-cap' FROM generate_series(0, 1000) g`);
      const capped = await engine.listFileRowsForVerify();
      expect(capped).toHaveLength(1000);
      const paths = capped.map((r) => String(r.storage_path));
      expect(paths).toEqual([...paths].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0)));
    } finally {
      await engine.executeRaw(`DELETE FROM files WHERE storage_path LIKE 'smoke-p6-g5/%'`);
    }
  },
// end smoke: listFileRowsForVerify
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
// smoke: listLinkIdsOnPage
  listLinkIdsOnPage: async () => {
    // Of the given link ids, returns those that start at the page; the seeded fund-a to fund-b link starts at fund-a and not at fund-b, and unknown ids are dropped.
    const link = (await engine.executeRaw<{ id: number }>(
      `SELECT l.id FROM links l JOIN pages f ON f.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id WHERE f.slug = 'wiki/vc/fund-a' AND t.slug = 'wiki/vc/fund-b'`))[0]!.id;
    expect(await engine.listLinkIdsOnPage([link, 999_999_999], fundAPageId)).toEqual([{ id: link }]);
    expect(await engine.listLinkIdsOnPage([link], String(fundAPageId))).toEqual([{ id: link }]);
    expect(await engine.listLinkIdsOnPage([link], 999_999_999)).toEqual([]);
    expect(await engine.listLinkIdsOnPage([], fundAPageId)).toEqual([]);
  },
// end smoke: listLinkIdsOnPage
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
// smoke: listNamedVisibilityRows
  listNamedVisibilityRows: async () => {
    // Lists the live pages of the sources named by slug in id order with stored visibility, size and whether a label guard is raised; a deleted page, an unnamed slug and another source's page are left out.
    const src = 'smoke-p6-g6-src-nvr';
    const otherSrc = 'smoke-p6-g6-src-nvr-o';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1), ($2, $2)', [src, otherSrc]);
    try {
      const mk = (source: string, slug: string, frontmatter: Record<string, unknown>) =>
        engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'body.', frontmatter }, { sourceId: source });
      const plain = await mk(src, 'smoke-p6-g6/nvr-plain', {});
      const guarded = await mk(src, 'smoke-p6-g6/nvr-guarded', { visibility: 'private' });
      const dead = await mk(src, 'smoke-p6-g6/nvr-dead', {});
      await mk(src, 'smoke-p6-g6/nvr-unnamed', {});
      await mk(otherSrc, 'smoke-p6-g6/nvr-plain', {});
      await engine.executeRaw('UPDATE pages SET deleted_at = now() WHERE id = $1', [dead.id]);
      await engine.executeRaw(`INSERT INTO page_label_guards (page_id, tier) VALUES ($1, 'unknown')`, [guarded.id]);
      const slugs = ['smoke-p6-g6/nvr-plain', 'smoke-p6-g6/nvr-guarded', 'smoke-p6-g6/nvr-dead', 'smoke-p6-g6/nvr-missing'];
      const rows = await engine.listNamedVisibilityRows([src], slugs, 5000);
      expect(rows.map((r) => [Number(r.id), r.source_id, r.slug, r.type, r.visibility, r.guarded])).toEqual([
        [plain.id, src, 'smoke-p6-g6/nvr-plain', 'note', null, false],
        [guarded.id, src, 'smoke-p6-g6/nvr-guarded', 'note', 'private', true],
      ]);
      const [size] = await engine.executeRaw<{ body_bytes: string | null }>('SELECT body_bytes FROM pages WHERE id = $1', [plain.id]);
      expect(Number(rows[0]!.chars)).toBe(Number(size!.body_bytes ?? 0));
      expect(await engine.listNamedVisibilityRows([src], [], 5000)).toEqual([]);
      expect(await engine.listNamedVisibilityRows([], slugs, 5000)).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM page_label_guards WHERE page_id IN (SELECT id FROM pages WHERE source_id IN ($1, $2))', [src, otherSrc]);
      await engine.executeRaw('DELETE FROM pages WHERE source_id IN ($1, $2)', [src, otherSrc]);
      await engine.executeRaw('DELETE FROM sources WHERE id IN ($1, $2)', [src, otherSrc]);
    }
  },
// end smoke: listNamedVisibilityRows
// smoke: listOpenFactsWindow
  listOpenFactsWindow: async () => {
    // Lists one keyset window of a source's private facts that may open (ids in (after, upper], in the chosen classes, none of the exclusions applying, created before the cut), ascending by id, each with its class; excluded, other-class, out-of-window and later-created facts are left out.
    const src = 'smoke-p6-g4-lofw';
    const slug = 'smoke-p6-g4/lofw-pub';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      await engine.putPage(slug, { type: 'note', title: 'Public', compiled_truth: 'public' }, { sourceId: src });
      await engine.putPage('smoke-p6-g4/lofw-priv', { type: 'note', title: 'Private', compiled_truth: 'private', frontmatter: { visibility: 'private' } }, { sourceId: src });
      const fenced = (n: number, onSlug: string) => ({ fact: `F${n}`, row_num: n, source_markdown_slug: onSlug, source: 'smoke' });
      const facts: Array<{ fact: string; row_num?: number; source_markdown_slug?: string; source: string }> = [
        fenced(1, slug),
        { fact: 'F2', source: 'mcp:put_page' },
        fenced(3, slug),
        fenced(4, slug),
        fenced(5, 'smoke-p6-g4/lofw-priv'),
        fenced(6, 'smoke-p6-g4/lofw-gone'),
        { fact: 'F7', source_markdown_slug: slug, source: 'smoke' },
        fenced(8, slug),
        fenced(9, 'memory/members/abc'),
        { fact: 'F10', source: 'transcript:x' },
        fenced(11, slug),
      ];
      for (const f of facts) {
        if (f.row_num !== undefined && f.source_markdown_slug !== undefined) await engine.insertFacts([{ ...f, row_num: f.row_num, source_markdown_slug: f.source_markdown_slug }], { source_id: src });
        else {
          await engine.insertFact(f, { source_id: src });
          // insertFact does not store the holding page: an unfenced fact's slug is set directly.
          if (f.source_markdown_slug !== undefined) await engine.executeRaw(`UPDATE facts SET source_markdown_slug = $3 WHERE source_id = $1 AND fact = $2`, [src, f.fact, f.source_markdown_slug]);
        }
      }
      const idOf = async (n: number) => (await engine.executeRaw<{ id: number }>(`SELECT id FROM facts WHERE source_id = $1 AND fact = $2`, [src, `F${n}`]))[0].id;
      const id: Record<number, number> = {};
      for (let n = 1; n <= 11; n++) id[n] = await idOf(n);
      await engine.executeRaw(`UPDATE facts SET expired_at = now() WHERE id = $1`, [id[3]]);
      await engine.executeRaw(`UPDATE facts SET superseded_by = $2 WHERE id = $1`, [id[4], id[1]]);
      await engine.insertTrustProposal({ action: 'confirm', sourceId: src, target: { table: 'facts', id: id[8] }, before: {}, after: {}, proposer: 'smoke' });
      await engine.executeRaw(`UPDATE facts SET created_at = '2001-01-01T00:00:00Z' WHERE id = $1`, [id[11]]);
      const sel = { sourceId: src, createdBefore: '2100-01-01T00:00:00Z', ids: null };
      const all = ['fenced', 'unfenced', 'unpaged:mcp:put_page', 'unpaged:transcript:x'];
      // Eligible: 1 (fenced), 2 (unpaged), 7 (unfenced), 10 (transcript lane), 11 (fenced); expired, superseded, private page, missing page, member page and contested facts stay out.
      const everything = await engine.listOpenFactsWindow(sel, 0, null, all, 100, 30000);
      expect(everything.map(r => [r.id, r.cls])).toEqual([[id[1], 'fenced'], [id[2], 'unpaged:mcp:put_page'], [id[7], 'unfenced'], [id[10], 'unpaged:transcript:x'], [id[11], 'fenced']]);
      expect(everything[0]).toEqual({ id: id[1], row_num: 1, fact: 'F1', source_markdown_slug: slug, cls: 'fenced' });
      expect(everything[2].row_num).toBeNull();
      expect((await engine.listOpenFactsWindow(sel, 0, null, ['unfenced'], 100, 30000)).map(r => r.id)).toEqual([id[7]]);
      expect(await engine.listOpenFactsWindow(sel, 0, null, [], 100, 30000)).toEqual([]);
      expect((await engine.listOpenFactsWindow({ ...sel, ids: [id[1], id[3], id[7]] }, 0, null, all, 100, 30000)).map(r => r.id)).toEqual([id[1], id[7]]);
      expect((await engine.listOpenFactsWindow(sel, id[1], id[10], all, 100, 30000)).map(r => r.id)).toEqual([id[2], id[7], id[10]]);
      expect((await engine.listOpenFactsWindow(sel, id[2], null, all, 2, 30000)).map(r => r.id)).toEqual([id[7], id[10]]);
      expect((await engine.listOpenFactsWindow({ ...sel, createdBefore: '2002-01-01T00:00:00Z' }, 0, null, all, 100, 30000)).map(r => r.id)).toEqual([id[11]]);
      expect(await engine.listOpenFactsWindow({ ...sel, sourceId: 'default' }, 0, null, all, 100, 30000)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM trust_proposals WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM facts WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listOpenFactsWindow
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
// smoke: listOpenTwinRows
  listOpenTwinRows: async () => {
    // Lists the live same-slug pages in other sources that an outside identity could read, by (source, slug) with the twinned source and the total; a private twin, a reader-restricted twin, a twin that is itself changed and no outside identity list nothing.
    const src = 'smoke-p6-g6-twin-a';
    const twinSrc = 'smoke-p6-g6-twin-b';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1), ($2, $2)', [src, twinSrc]);
    try {
      const mk = (source: string, slug: string, frontmatter: Record<string, unknown> = {}) =>
        engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'body.', frontmatter }, { sourceId: source });
      for (const slug of ['open', 'private', 'readers', 'both-changed']) await mk(src, `smoke-p6-g6/twin-${slug}`);
      await mk(twinSrc, 'smoke-p6-g6/twin-open');
      await mk(twinSrc, 'smoke-p6-g6/twin-private', { visibility: 'private' });
      await mk(twinSrc, 'smoke-p6-g6/twin-readers', { readable_by: ['member:smoke-p6-g6-reader'] });
      await mk(twinSrc, 'smoke-p6-g6/twin-both-changed');
      const outsider = { identity: [] as string[], satisfied: [] as string[] };
      const pages = ['open', 'private', 'readers', 'both-changed'].map((s) => ({ source_id: src, slug: `smoke-p6-g6/twin-${s}` }));
      expect(await engine.listOpenTwinRows([], [outsider])).toEqual([]);
      expect(await engine.listOpenTwinRows(pages, [outsider])).toEqual([
        { source_id: twinSrc, slug: 'smoke-p6-g6/twin-both-changed', twin_of: src, n: 2 },
        { source_id: twinSrc, slug: 'smoke-p6-g6/twin-open', twin_of: src, n: 2 },
      ]);
      // A twin that is itself part of the change is not a twin.
      const withTwinChanged = [...pages, { source_id: twinSrc, slug: 'smoke-p6-g6/twin-both-changed' }];
      expect((await engine.listOpenTwinRows(withTwinChanged, [outsider])).map((r) => r.slug)).toEqual(['smoke-p6-g6/twin-open']);
      // An outside identity named among the readers can read the restricted twin.
      const reader = { identity: ['member:smoke-p6-g6-reader'], satisfied: [] as string[] };
      expect((await engine.listOpenTwinRows(pages, [reader])).map((r) => r.slug)).toEqual(['smoke-p6-g6/twin-both-changed', 'smoke-p6-g6/twin-open', 'smoke-p6-g6/twin-readers']);
    } finally {
      await engine.executeRaw('DELETE FROM pages WHERE source_id IN ($1, $2)', [src, twinSrc]);
      await engine.executeRaw('DELETE FROM sources WHERE id IN ($1, $2)', [src, twinSrc]);
    }
  },
// end smoke: listOpenTwinRows
// smoke: listOrphanLifetimes
  listOrphanLifetimes: async () => {
    // Samples a source's open page lifetimes with no page at their slug (ended ones and ones with a page are fine), sorted by slug and capped at the limit with the full count; deep also reports events naming a lifetime that does not exist.
    const src = 'smoke-p6-g5-orphans';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      await engine.putPage('smoke-p6-g5/has-page', { type: 'note', title: 'has page', compiled_truth: 'smoke body' }, { sourceId: src });
      const lifetime = async (slug: string, ended: boolean): Promise<string> => (await engine.executeRaw<{ id: string }>(
        `INSERT INTO belief_page_lifetimes(page_lifetime, source_id, source_incarnation, slug, ended_at)
         SELECT gen_random_uuid(), s.id, s.incarnation, $2, CASE WHEN $3::boolean THEN now() END FROM sources s WHERE s.id = $1 RETURNING page_lifetime::text AS id`, [src, slug, ended]))[0]!.id;
      expect(await engine.listOrphanLifetimes(src, 10, false)).toEqual({ count: 0, samples: [] });
      const zed = await lifetime('smoke-p6-g5/zed-orphan', false);
      const alpha = await lifetime('smoke-p6-g5/alpha-orphan', false);
      await lifetime('smoke-p6-g5/has-page', false);
      await lifetime('smoke-p6-g5/ended-orphan', true);
      expect(await engine.listOrphanLifetimes(src, 10, false)).toEqual({
        count: 2,
        samples: [{ slug: 'smoke-p6-g5/alpha-orphan', page_lifetime: alpha, reason: 'no_page' }, { slug: 'smoke-p6-g5/zed-orphan', page_lifetime: zed, reason: 'no_page' }],
      });
      // Events: one names a lifetime that exists, one a lifetime that does not, one names none. Only the middle one is an orphan, and only on a deep read.
      const event = (slug: string, lifetimeSql: string) => engine.executeRaw(
        `INSERT INTO belief_events(event_key, source_id, source_incarnation, page_lifetime, slug, subject_kind, subject_key, event_type, trust_tier, visibility, publication_id, ord, state_hash, cause)
         SELECT gen_random_uuid()::text::bytea, s.id, s.incarnation, ${lifetimeSql}, $2, 'page', 'smoke-p6-g5-key', 'write', 'unknown', 'private', gen_random_uuid(), 0, 'smoke-p6-g5-hash', '{}'::jsonb FROM sources s WHERE s.id = $1`, [src, slug]);
      await event('smoke-p6-g5/event-known', `'${alpha}'::uuid`);
      await event('smoke-p6-g5/event-unknown', 'gen_random_uuid()');
      await event('smoke-p6-g5/event-none', 'NULL');
      const deep = await engine.listOrphanLifetimes(src, 10, true);
      expect(deep.count).toBe(3);
      expect(deep.samples.map((s) => [s.slug, s.reason])).toEqual([['smoke-p6-g5/alpha-orphan', 'no_page'], ['smoke-p6-g5/event-unknown', 'no_lifetime'], ['smoke-p6-g5/zed-orphan', 'no_page']]);
      expect((await engine.listOrphanLifetimes(src, 10, false)).count).toBe(2);
      const capped = await engine.listOrphanLifetimes(src, 1, true);
      expect(capped.count).toBe(3);
      expect(capped.samples.map((s) => s.slug)).toEqual(['smoke-p6-g5/alpha-orphan']);
      expect((await engine.listOrphanLifetimes(src, 0, false)).samples).toHaveLength(1);
      expect(await engine.listOrphanLifetimes('smoke-p6-g5-orphans-nobody', 10, true)).toEqual({ count: 0, samples: [] });
    } finally {
      // Belief events are not removed with their source.
      await engine.executeRaw(`DELETE FROM belief_events WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listOrphanLifetimes
// smoke: listOwnLinkIds
  listOwnLinkIds: async () => {
    // Returns the ids of the links a page itself owns: the seeded fund-a page owns its one link to fund-b, fund-b and an unknown page own none.
    const link = (await engine.executeRaw<{ id: number }>(
      `SELECT l.id FROM links l JOIN pages f ON f.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id WHERE f.slug = 'wiki/vc/fund-a' AND t.slug = 'wiki/vc/fund-b'`))[0]!.id;
    expect(await engine.listOwnLinkIds(fundAPageId)).toEqual([{ id: link }]);
    expect(await engine.listOwnLinkIds(String(fundAPageId))).toEqual([{ id: link }]);
    const fundB = (await engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE slug = 'wiki/vc/fund-b'`))[0]!.id;
    expect(await engine.listOwnLinkIds(fundB)).toEqual([]);
    expect(await engine.listOwnLinkIds(999_999_999)).toEqual([]);
  },
// end smoke: listOwnLinkIds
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
// smoke: listOwnerTierFacts
  listOwnerTierFacts: async () => {
    // Of the given fact ids, returns those whose stored trust tier ranks at or above the floor; no ids gives [], an unknown floor is refused.
    const src = 'smoke-p6-g5-owner-tier';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const hi = await engine.insertFact({ fact: 'smoke-p6-g5 default tier', source: 'smoke-p6-g5' }, { source_id: src });
      const lo = await engine.insertFact({ fact: 'smoke-p6-g5 untrusted', source: 'smoke-p6-g5' }, { source_id: src });
      // A raw write may only lower a tier, so `lo` is lowered and `hi` keeps the default tier a fresh fact is stamped with.
      await engine.executeRaw(`UPDATE facts SET trust_tier = 'external_untrusted' WHERE id = $1`, [lo.id]);
      expect(await engine.listOwnerTierFacts({ ids: [], floor: 'unknown' })).toEqual([]);
      expect(await engine.listOwnerTierFacts({ ids: [hi.id, lo.id, 999_999_999], floor: 'unknown' })).toEqual([hi.id]);
      expect((await engine.listOwnerTierFacts({ ids: [hi.id, lo.id], floor: 'external_untrusted' })).sort((a, b) => a - b)).toEqual([hi.id, lo.id].sort((a, b) => a - b));
      expect(await engine.listOwnerTierFacts({ ids: [hi.id, lo.id], floor: 'user_confirmed' })).toEqual([]);
      await expect(engine.listOwnerTierFacts({ ids: [hi.id], floor: 'no_such_tier' as unknown as 'unknown' })).rejects.toThrow('unknown trust tier');
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listOwnerTierFacts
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
// smoke: listPhantomFactRows
  listPhantomFactRows: async () => {
    // Returns every facts row of a page coordinate (expired too) with its fence row number, null when it has none; other pages and unknown pages add nothing.
    const src = 'smoke-p6-g5-phantom-rows';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      expect(await engine.listPhantomFactRows(src, 'smoke-p6-g5/page')).toEqual([]);
      const { ids } = await engine.insertFacts([
        { fact: 'smoke-p6-g5 row two', source: 'smoke-p6-g5', row_num: 2, source_markdown_slug: 'smoke-p6-g5/page' },
        { fact: 'smoke-p6-g5 row nine expired', source: 'smoke-p6-g5', row_num: 9, source_markdown_slug: 'smoke-p6-g5/page', expired_at: new Date('2020-01-01T00:00:00Z') },
        { fact: 'smoke-p6-g5 row other', source: 'smoke-p6-g5', row_num: 4, source_markdown_slug: 'smoke-p6-g5/other' },
      ], { source_id: src });
      const rows = await engine.listPhantomFactRows(src, 'smoke-p6-g5/page');
      expect(rows.map((r) => [Number(r.id), r.row_num]).sort((a, b) => a[0]! - b[0]!)).toEqual([[ids[0]!, 2], [ids[1]!, 9]]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listPhantomFactRows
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
// smoke: listRepairScanPages
  listRepairScanPages: async () => {
    // Reads the source's pages by one of three queries, by id: a cursor page of live pages (the legacy form keeps blank-origin pages without a database-only stamp), live pages at slugs that record a non-blank origin, and named ids in any state.
    const src = 'smoke-p6-g6-src-rsp';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const mk = async (slug: string, path: string | null, extra: { reason?: string; deleted?: boolean } = {}) => {
        const page = await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'scan body.' }, { sourceId: src });
        await engine.executeRaw('UPDATE pages SET source_path = $2, database_only_reason = $3 WHERE id = $1', [page.id, path, extra.reason ?? null]);
        if (extra.deleted) await engine.executeRaw('UPDATE pages SET deleted_at = now() WHERE id = $1', [page.id]);
        return page.id;
      };
      const withPath = await mk('smoke-p6-g6/rsp-a', 'smoke-p6-g6/a.md');
      const second = await mk('smoke-p6-g6/rsp-b', 'smoke-p6-g6/b.md');
      const bare = await mk('smoke-p6-g6/rsp-bare', null);
      const blank = await mk('smoke-p6-g6/rsp-blank', '  ');
      const stamped = await mk('smoke-p6-g6/rsp-stamped', null, { reason: 'smoke-p6-g6 database only' });
      const dead = await mk('smoke-p6-g6/rsp-dead', 'smoke-p6-g6/dead.md', { deleted: true });
      const ids = (rows: Array<{ id: number }>) => rows.map((r) => r.id);
      const live = [withPath, second, bare, blank, stamped];
      expect(ids(await engine.listRepairScanPages(src, { afterId: withPath - 1, limit: 100 }))).toEqual(live);
      expect(ids(await engine.listRepairScanPages(src, { afterId: withPath - 1, limit: 3 }))).toEqual([withPath, second, bare]);
      expect(ids(await engine.listRepairScanPages(src, { afterId: bare, limit: 100 }))).toEqual([blank, stamped]);
      expect(ids(await engine.listRepairScanPages(src, { afterId: withPath - 1, limit: 100, legacy: true }))).toEqual([bare, blank]);
      expect(ids(await engine.listRepairScanPages(src, { slugs: ['smoke-p6-g6/rsp-b', 'smoke-p6-g6/rsp-bare', 'smoke-p6-g6/rsp-blank', 'smoke-p6-g6/rsp-dead'] }))).toEqual([second]);
      const named = await engine.listRepairScanPages(src, { ids: [dead, withPath, 2147000000] });
      expect(named.map((r) => [r.id, r.deleted])).toEqual([[withPath, false], [dead, true]]);
      const [truth] = await engine.executeRaw<{ revision: string; content_hash: string | null }>('SELECT knowledge_revision::text AS revision, content_hash FROM pages WHERE id = $1', [withPath]);
      expect(named[0]).toMatchObject({ slug: 'smoke-p6-g6/rsp-a', revision: truth!.revision, content_hash: truth!.content_hash, source_path: 'smoke-p6-g6/a.md', source_uri: null, database_only_reason: null });
      expect(typeof named[0]!.updated_ms).toBe('number');
      expect(Math.abs(named[0]!.updated_ms - Date.now())).toBeLessThan(10 * 60 * 1000);
      expect((await engine.listRepairScanPages(src, { ids: [stamped] }))[0]!.database_only_reason).toBe('smoke-p6-g6 database only');
      expect(await engine.listRepairScanPages('smoke-p6-g6-src-rsp-none', { afterId: 0, limit: 10 })).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: listRepairScanPages
// smoke: listRootPageSlugsAfter
  listRootPageSlugsAfter: async () => {
    // Returns the source's live root-level slugs past the cursor in byte order, skipping held slugs and slugs with a slash, at most `take`; a deleted page is skipped.
    const src = 'smoke-p6-g5-root-slugs';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      expect(await engine.listRootPageSlugsAfter(src, 10, [], '')).toEqual([]);
      for (const slug of ['smoke-p6-g5-b', 'smoke-p6-g5-a', 'smoke-p6-g5-c', 'smoke-p6-g5-d', 'smoke-p6-g5/nested']) {
        await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'smoke body' }, { sourceId: src });
      }
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE source_id = $1 AND slug = 'smoke-p6-g5-d'`, [src]);
      expect((await engine.listRootPageSlugsAfter(src, 10, [], '')).map((r) => r.slug)).toEqual(['smoke-p6-g5-a', 'smoke-p6-g5-b', 'smoke-p6-g5-c']);
      expect((await engine.listRootPageSlugsAfter(src, 10, ['smoke-p6-g5-b'], 'smoke-p6-g5-a')).map((r) => r.slug)).toEqual(['smoke-p6-g5-c']);
      expect((await engine.listRootPageSlugsAfter(src, 2, [], '')).map((r) => r.slug)).toEqual(['smoke-p6-g5-a', 'smoke-p6-g5-b']);
      expect(await engine.listRootPageSlugsAfter(src, 10, [], 'smoke-p6-g5-c')).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listRootPageSlugsAfter
// smoke: listSecretEntrySummaries
  listSecretEntrySummaries: async () => {
    // Entries with their occurrence count and distinct slugs (never a value), filtered by source and slug, honoring the limit.
    const src = 'smoke-p6-g6-src-sum';
    const base = { sourceId: src, rule: 'smoke_rule', ciphertext: 'c', nonce: 'n', tag: 't', keyId: '8'.repeat(16), keyHost: 'h' };
    const occ = (entryId: string, slug: string | null, field: string) => ({ entryId, sourceId: src, pageId: null, slug, field, origin: 'capture' as const, commit: null, path: null, line: null, preFieldSha256: null, createdBy: 'smoke' });
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      expect(await engine.listSecretEntrySummaries({ sourceId: src, slug: null, limit: 10 })).toEqual([]);
      await engine.insertSecretEntry({ ...base, id: 'ss_a6a60000000c', valueMac: '6'.repeat(64) }, 'value');
      await engine.insertSecretEntry({ ...base, id: 'ss_a6a60000000d', valueMac: '7'.repeat(64) }, 'value');
      await engine.insertSecretOccurrence(occ('ss_a6a60000000c', 'smoke-p6-g6/s1', 'title'));
      await engine.insertSecretOccurrence(occ('ss_a6a60000000c', 'smoke-p6-g6/s1', 'compiled_truth'));
      await engine.insertSecretOccurrence(occ('ss_a6a60000000c', 'smoke-p6-g6/s2', 'title'));
      const all = await engine.listSecretEntrySummaries({ sourceId: src, slug: null, limit: 10 });
      expect(all.map((r) => r.id).sort()).toEqual(['ss_a6a60000000c', 'ss_a6a60000000d']);
      const first = all.find((r) => r.id === 'ss_a6a60000000c')!;
      expect(first).toMatchObject({ source_id: src, rule: 'smoke_rule', status: 'active', occurrences: 3, slugs: ['smoke-p6-g6/s1', 'smoke-p6-g6/s2'] });
      expect(all.find((r) => r.id === 'ss_a6a60000000d')).toMatchObject({ occurrences: 0, slugs: [] });
      expect(Object.keys(first)).not.toContain('ciphertext');
      const bySlug = await engine.listSecretEntrySummaries({ sourceId: src, slug: 'smoke-p6-g6/s2', limit: 10 });
      expect(bySlug.map((r) => r.id)).toEqual(['ss_a6a60000000c']);
      expect(await engine.listSecretEntrySummaries({ sourceId: src, slug: null, limit: 1 })).toHaveLength(1);
    } finally {
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: listSecretEntrySummaries
// smoke: listSecretHoldingPages
  listSecretHoldingPages: async () => {
    // Lists the source's pages at the slugs with whether their stores hold the entry's marker; unknown slugs and other sources are left out.
    const src = 'smoke-p6-g6-src-hold';
    const id = 'ss_a6a60000000e';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const withMarker = await engine.putPage('smoke-p6-g6/holds', { type: 'note', title: 'Holds', compiled_truth: `token <REDACTED:smoke_rule:${id}> here` }, { sourceId: src });
      const clean = await engine.putPage('smoke-p6-g6/clean', { type: 'note', title: 'Clean', compiled_truth: 'nothing secret.' }, { sourceId: src });
      const rows = await engine.listSecretHoldingPages(src, ['smoke-p6-g6/holds', 'smoke-p6-g6/clean', 'smoke-p6-g6/absent'], id);
      expect(rows.map((r) => r.slug).sort()).toEqual(['smoke-p6-g6/clean', 'smoke-p6-g6/holds']);
      expect(rows.find((r) => r.slug === 'smoke-p6-g6/holds')).toEqual({ id: withMarker.id, slug: 'smoke-p6-g6/holds', segmented: false, holds: true });
      expect(rows.find((r) => r.slug === 'smoke-p6-g6/clean')).toEqual({ id: clean.id, slug: 'smoke-p6-g6/clean', segmented: false, holds: false });
      // A different entry id does not match the marker.
      const other = await engine.listSecretHoldingPages(src, ['smoke-p6-g6/holds'], 'ss_a6a6ffffffff');
      expect(other.map((r) => r.holds)).toEqual([false]);
      expect(await engine.listSecretHoldingPages('smoke-p6-g6-src-hold-none', ['smoke-p6-g6/holds'], id)).toEqual([]);
      expect(await engine.listSecretHoldingPages(src, [], id)).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: listSecretHoldingPages
// smoke: listSecretOccurrences
  listSecretOccurrences: async () => {
    // Lists one entry's recorded places in recording order; an entry with none (or an unknown id) lists nothing.
    const src = 'smoke-p6-g6-src-lo';
    const occ = (field: string, line: number) => ({ entryId: 'ss_a6a60000000f', sourceId: src, pageId: null, slug: 'smoke-p6-g6/lo', field, origin: 'archive' as const, commit: null, path: null, line, preFieldSha256: null, createdBy: 'smoke' });
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      await engine.insertSecretEntry({ id: 'ss_a6a60000000f', sourceId: src, rule: 'smoke_rule', ciphertext: 'c', nonce: 'n', tag: 't', keyId: '9'.repeat(16), keyHost: 'h', valueMac: '8'.repeat(64) }, 'value');
      expect(await engine.listSecretOccurrences('ss_a6a60000000f')).toEqual([]);
      await engine.insertSecretOccurrence(occ('zeta', 1));
      await engine.insertSecretOccurrence(occ('alpha', 2));
      const rows = await engine.listSecretOccurrences('ss_a6a60000000f');
      expect(rows.map((r) => [r.field, r.line])).toEqual([['zeta', 1], ['alpha', 2]]);
      expect(rows[0].origin).toBe('archive');
      expect(typeof rows[0].created_at).toBe('string');
      expect(await engine.listSecretOccurrences('ss_a6a6ffffffff')).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: listSecretOccurrences
// smoke: listSourceChangedPagesAfter
  listSourceChangedPagesAfter: async () => {
    // Lists a source's live pages after the (updated_at, slug) cursor by time then slug bytes, capped at the limit; null since gives every live page, and deleted pages and other sources stay out.
    const src = 'smoke-p6-g5-changed';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const at = new Map<string, string>([
        ['smoke-p6-g5/p-early', '2021-01-01T00:00:00.000001Z'], ['smoke-p6-g5/p-tie-b', '2021-01-02T00:00:00.500000Z'], ['smoke-p6-g5/p-tie-a', '2021-01-02T00:00:00.500000Z'],
        ['smoke-p6-g5/p-late', '2021-01-03T00:00:00.000000Z'], ['smoke-p6-g5/p-deleted', '2021-01-04T00:00:00.000000Z'],
      ]);
      for (const [slug, ts] of at) {
        const p = await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'smoke body' }, { sourceId: src });
        await engine.executeRaw(`UPDATE pages SET updated_at = $2::timestamptz WHERE id = $1`, [p.id, ts]);
      }
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE source_id = $1 AND slug = 'smoke-p6-g5/p-deleted'`, [src]);
      const slugs = async (since: string | null, slug: string, limit: number) => (await engine.listSourceChangedPagesAfter(src, since, slug, limit)).map((r) => r.slug);
      expect(await slugs(null, '', 10)).toEqual(['smoke-p6-g5/p-early', 'smoke-p6-g5/p-tie-a', 'smoke-p6-g5/p-tie-b', 'smoke-p6-g5/p-late']);
      expect(await slugs(null, '', 2)).toEqual(['smoke-p6-g5/p-early', 'smoke-p6-g5/p-tie-a']);
      const page = await engine.listSourceChangedPagesAfter(src, null, '', 2);
      expect(page[1]).toEqual({ slug: 'smoke-p6-g5/p-tie-a', updated_at: '2021-01-02T00:00:00.500000Z' });
      // The cursor is exclusive on (time, slug): the tie's second page follows its first.
      expect(await slugs(page[1]!.updated_at, page[1]!.slug, 10)).toEqual(['smoke-p6-g5/p-tie-b', 'smoke-p6-g5/p-late']);
      expect(await slugs('2021-01-03T00:00:00.000000Z', 'smoke-p6-g5/p-late', 10)).toEqual([]);
      expect(await engine.listSourceChangedPagesAfter('smoke-p6-g5-changed-nobody', null, '', 10)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: listSourceChangedPagesAfter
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
// smoke: listSourceIncarnations
  listSourceIncarnations: async () => {
    // Returns each known listed source's id and incarnation text in byte order of id; unknown ids and an empty list add nothing.
    const upper = 'smoke-p6-g5-inc-B';
    const lower = 'smoke-p6-g5-inc-a';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [upper, lower]);
    try {
      const stored = Object.fromEntries((await engine.executeRaw<{ id: string; incarnation: string }>(`SELECT id, incarnation::text AS incarnation FROM sources WHERE id = ANY($1::text[])`, [[upper, lower]])).map((r) => [r.id, r.incarnation]));
      const rows = await engine.listSourceIncarnations([lower, 'smoke-p6-g5-inc-nobody', upper]);
      expect(rows).toEqual([{ id: upper, incarnation: stored[upper]! }, { id: lower, incarnation: stored[lower]! }]);
      expect(rows[0]!.incarnation).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
      expect(rows[0]!.incarnation).not.toBe(rows[1]!.incarnation);
      expect(await engine.listSourceIncarnations([])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = ANY($1::text[])`, [[upper, lower]]);
    }
  },
// end smoke: listSourceIncarnations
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
// smoke: loopFactDrift
  loopFactDrift: async () => {
    // Lists closed loops of the sources whose commitment fact is still active and that no other open loop references, in loop id order, with the fact's slug; an expired fact, a still-referenced fact, another source and a loop id filter narrow it.
    const src = 'smoke-p6-g6-src-lfd';
    const otherSrc = 'smoke-p6-g6-src-lfd-o';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1), ($2, $2)', [src, otherSrc]);
    try {
      const mkFact = async (text: string, slug: string | null) => {
        const f = await engine.insertFact({ fact: text, source: 'smoke-p6-g6', entity_slug: 'smoke-p6-g6/lfd' }, { source_id: src });
        if (slug) await engine.executeRaw('UPDATE facts SET source_markdown_slug = $2 WHERE id = $1', [f.id, slug]);
        return f;
      };
      const mkLoop = async (key: string, factId: number, status: string) =>
        Number((await engine.executeRaw<{ id: string }>(
          `INSERT INTO open_loops (source_id, dedup_key, loop_type, summary, detector, fact_id, status) VALUES ($1, $2, 'commitment_owed_by_me', 'smoke', 'manual', $3, $4) RETURNING id`,
          [src, key, factId, status]))[0]!.id);
      const a = await mkFact('smoke-p6-g6 lfd a', 'smoke-p6-g6/lfd-page');
      const b = await mkFact('smoke-p6-g6 lfd b', null);
      const shared = await mkFact('smoke-p6-g6 lfd shared', null);
      const gone = await mkFact('smoke-p6-g6 lfd gone', null);
      const loopA = await mkLoop('lfd-a', a.id, 'done');
      const loopB = await mkLoop('lfd-b', b.id, 'dropped');
      await mkLoop('lfd-shared-closed', shared.id, 'done');
      await mkLoop('lfd-shared-open', shared.id, 'open');
      await mkLoop('lfd-gone', gone.id, 'done');
      await engine.executeRaw('UPDATE facts SET expired_at = now() WHERE id = $1', [gone.id]);
      expect(await engine.loopFactDrift([], null)).toEqual([]);
      const rows = await engine.loopFactDrift([src], null);
      expect(rows.map((r) => [Number(r.loop_id), r.source_id, Number(r.fact_id), r.status, r.slug])).toEqual([
        [loopA, src, a.id, 'done', 'smoke-p6-g6/lfd-page'],
        [loopB, src, b.id, 'dropped', null],
      ]);
      expect((await engine.loopFactDrift([src], loopB)).map((r) => Number(r.loop_id))).toEqual([loopB]);
      expect(await engine.loopFactDrift([otherSrc], null)).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM open_loops WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM facts WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id IN ($1, $2)', [src, otherSrc]);
    }
  },
// end smoke: loopFactDrift
// smoke: markSecretEntryAllowed
  markSecretEntryAllowed: async () => {
    // Flips an active entry to allowed (and re-dates updated_at); an unknown id changes nothing.
    const src = 'smoke-p6-g6-src-mk';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      await engine.insertSecretEntry({ id: 'ss_a6a600000010', sourceId: src, rule: 'smoke_rule', ciphertext: 'c', nonce: 'n', tag: 't', keyId: 'a'.repeat(16), keyHost: 'h', valueMac: '9'.repeat(64) }, 'value');
      expect((await engine.readSecretEntry('ss_a6a600000010'))!.status).toBe('active');
      expect(await engine.markSecretEntryAllowed('ss_a6a600000010')).toBeUndefined();
      expect((await engine.readSecretEntry('ss_a6a600000010'))!.status).toBe('allowed');
      expect(await engine.markSecretEntryAllowed('ss_a6a6ffffffff')).toBeUndefined();
      expect(await engine.secretEntryExists('ss_a6a6ffffffff')).toBe(false);
    } finally {
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: markSecretEntryAllowed
// smoke: maxFenceRowNumOfPage
  maxFenceRowNumOfPage: async () => {
    // Returns the largest fence row number a page coordinate's facts hold, 0 for a page with none; other pages do not count.
    const src = 'smoke-p6-g5-max-fence';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      expect(await engine.maxFenceRowNumOfPage(src, 'smoke-p6-g5/page')).toBe(0);
      await engine.insertFacts([
        { fact: 'smoke-p6-g5 row two', source: 'smoke-p6-g5', row_num: 2, source_markdown_slug: 'smoke-p6-g5/page' },
        { fact: 'smoke-p6-g5 row six', source: 'smoke-p6-g5', row_num: 6, source_markdown_slug: 'smoke-p6-g5/page' },
        { fact: 'smoke-p6-g5 row other', source: 'smoke-p6-g5', row_num: 40, source_markdown_slug: 'smoke-p6-g5/other' },
      ], { source_id: src });
      expect(await engine.maxFenceRowNumOfPage(src, 'smoke-p6-g5/page')).toBe(6);
      expect(await engine.maxFenceRowNumOfPage(src, 'smoke-p6-g5/other')).toBe(40);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: maxFenceRowNumOfPage
// smoke: moveFactToPage
  moveFactToPage: async () => {
    // Points a fact at another page under a row number; with a null row number it leaves the fence and is expired; a fact of another source is not touched.
    const src = 'smoke-p6-g5-move-fact';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const { ids } = await engine.insertFacts([
        { fact: 'smoke-p6-g5 movable', source: 'smoke-p6-g5', entity_slug: 'smoke-p6-g5/from', row_num: 1, source_markdown_slug: 'smoke-p6-g5/from' },
      ], { source_id: src });
      const read = async () => (await engine.executeRaw<{ entity_slug: string; slug: string; row_num: number | null; expired: boolean }>(
        `SELECT entity_slug, source_markdown_slug AS slug, row_num, expired_at IS NOT NULL AS expired FROM facts WHERE id = $1`, [ids[0]!]))[0]!;
      expect(await engine.moveFactToPage('smoke-p6-g5-no-such-source', ids[0]!, 'smoke-p6-g5/elsewhere', 4)).toBeUndefined();
      expect(await read()).toEqual({ entity_slug: 'smoke-p6-g5/from', slug: 'smoke-p6-g5/from', row_num: 1, expired: false });
      await engine.moveFactToPage(src, ids[0]!, 'smoke-p6-g5/to', 4);
      expect(await read()).toEqual({ entity_slug: 'smoke-p6-g5/to', slug: 'smoke-p6-g5/to', row_num: 4, expired: false });
      await engine.moveFactToPage(src, ids[0]!, 'smoke-p6-g5/to', null);
      expect(await read()).toEqual({ entity_slug: 'smoke-p6-g5/to', slug: 'smoke-p6-g5/to', row_num: null, expired: true });
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: moveFactToPage
// smoke: pageHasTimelineEntries
  pageHasTimelineEntries: async () => {
    // True once a page has a timeline entry, false before; a null or unknown page has none.
    const slug = 'smoke-p6-g5/timeline-page';
    try {
      const page = await engine.putPage(slug, { type: 'note', title: 'Smoke timeline page', compiled_truth: 'smoke body' });
      expect(await engine.pageHasTimelineEntries(page.id)).toBe(false);
      expect(await engine.pageHasTimelineEntries(null)).toBe(false);
      expect(await engine.pageHasTimelineEntries(999_999_999)).toBe(false);
      await engine.executeRaw(`INSERT INTO timeline_entries(page_id, date, summary) VALUES ($1, '2020-01-01', 'smoke entry')`, [page.id]);
      expect(await engine.pageHasTimelineEntries(page.id)).toBe(true);
      expect(await engine.pageHasTimelineEntries(String(page.id))).toBe(true);
      expect(await engine.pageHasTimelineEntries(fundAPageId)).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE slug = $1`, [slug]);
    }
  },
// end smoke: pageHasTimelineEntries
// smoke: pendingTrustProposalsFor
  pendingTrustProposalsFor: async () => {
    // Lists the pending trust proposals that name a row as target or as related row, oldest first; a decided proposal or another row is not returned.
    const src = 'smoke-p6-g4-ptp';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const page = await engine.putPage('smoke-p6-g4/ptp', { type: 'note', title: 'Ptp', compiled_truth: 'ptp body' }, { sourceId: src });
      expect(await engine.pendingTrustProposalsFor('pages', page.id)).toEqual([]);
      const asTarget = await engine.insertTrustProposal({ action: 'lower_page', sourceId: src, target: { table: 'pages', id: page.id }, before: { prior_tier: 'agent_written' }, after: {}, proposer: 'smoke-p6-g4' });
      const asRelated = await engine.insertTrustProposal({ action: 'lower_page', sourceId: src, target: { table: 'pages', id: page.id + 100000 }, related: { table: 'pages', id: page.id }, before: {}, after: {}, proposer: 'smoke-p6-g4' });
      const decided = await engine.insertTrustProposal({ action: 'confirm', sourceId: src, target: { table: 'pages', id: page.id }, before: {}, after: {}, proposer: 'smoke-p6-g4-other' });
      expect(decided.id).not.toBe(asTarget.id);
      await engine.executeRaw(`UPDATE trust_proposals SET status = 'accepted', decided_at = now() WHERE id = $1`, [decided.id]);
      const pending = await engine.pendingTrustProposalsFor('pages', page.id);
      expect(pending.map((p: { id: number }) => p.id)).toEqual([asTarget.id, asRelated.id]);
      expect(pending[0]).toMatchObject({ action: 'lower_page', source_id: src, target_table: 'pages', target_id: page.id, related_table: null, status: 'pending', proposer: 'smoke-p6-g4', before_state: { prior_tier: 'agent_written' } });
      expect(pending[1]).toMatchObject({ target_id: page.id + 100000, related_table: 'pages', related_id: page.id });
      expect(await engine.pendingTrustProposalsFor('pages', fundAPageId)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM trust_proposals WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: pendingTrustProposalsFor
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
// smoke: readBackupEntryHold
  readBackupEntryHold: async () => {
    // true when the row under the id holds this (source, value MAC), false when it holds another, null when no row has the id.
    const src = 'smoke-p6-g6-src-rbh';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      await engine.insertSecretEntry({ id: 'ss_a6a600000011', sourceId: src, rule: 'smoke_rule', ciphertext: 'c', nonce: 'n', tag: 't', keyId: 'b'.repeat(16), keyHost: 'h', valueMac: 'a1'.repeat(32) }, 'value');
      expect(await engine.readBackupEntryHold('ss_a6a600000011', src, 'a1'.repeat(32))).toBe(true);
      expect(await engine.readBackupEntryHold('ss_a6a600000011', src, 'a2'.repeat(32))).toBe(false);
      expect(await engine.readBackupEntryHold('ss_a6a600000011', 'smoke-p6-g6-src-rbh-other', 'a1'.repeat(32))).toBe(false);
      expect(await engine.readBackupEntryHold('ss_a6a6ffffffff', src, 'a1'.repeat(32))).toBeNull();
    } finally {
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: readBackupEntryHold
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
// smoke: readCycleListingInstant
  readCycleListingInstant: async () => {
    // Returns the cycle's listing instant as UTC ISO text with microseconds, never later than now and never more than ten minutes back.
    const before = Date.now();
    const at = await engine.readCycleListingInstant();
    const after = Date.now();
    expect(at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
    const ms = Date.parse(at!);
    expect(ms).toBeLessThanOrEqual(after + 1000);
    expect(ms).toBeGreaterThanOrEqual(before - 10 * 60_000 - 1000);
  },
// end smoke: readCycleListingInstant
// smoke: readFactForOwnerAction
  readFactForOwnerAction: async () => {
    // Returns the stored row an owner action targets (source, tier, claim, entity, expiry), or null when no fact has the id.
    const src = 'smoke-p6-g5-owner-action';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      expect(await engine.readFactForOwnerAction(999_999_999)).toBeNull();
      const fact = await engine.insertFact({ fact: 'smoke-p6-g5 owner target', source: 'smoke-p6-g5', entity_slug: 'smoke-p6-g5/ent', kind: 'preference' }, { source_id: src });
      const row = await engine.readFactForOwnerAction(fact.id);
      expect(row).toMatchObject({ source_id: src, fact: 'smoke-p6-g5 owner target', entity_slug: 'smoke-p6-g5/ent', kind: 'preference', expired_at: null, superseded_by: null });
      expect(Number(row!.id)).toBe(fact.id);
      expect(typeof row!.trust_tier).toBe('string');
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: readFactForOwnerAction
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
// smoke: readLabelGuardTiers
  readLabelGuardTiers: async () => {
    // Reads the owner-set tier of a page's guard and the prior tiers of its unresolved lower_page proposals; a page with neither reads {owner_set: null, priors: []}, and an accepted proposal no longer counts.
    const src = 'smoke-p6-g4-rlgt';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const page = await engine.putPage('smoke-p6-g4/tiers', { type: 'note', title: 'Tiers', compiled_truth: 'tiers body' }, { sourceId: src });
      expect(await engine.readLabelGuardTiers(page.id)).toEqual({ owner_set: null, priors: [] });
      await engine.writePageLabelGuard(page.id, 'operator_curated');
      const proposal = await engine.insertTrustProposal({ action: 'lower_page', sourceId: src, target: { table: 'pages', id: page.id }, before: { prior_tier: 'user_confirmed' }, after: {}, proposer: 'smoke-p6-g4' });
      expect(await engine.readLabelGuardTiers(page.id)).toEqual({ owner_set: 'operator_curated', priors: ['user_confirmed'] });
      // A proposal resolved as accepted is behind the guard: its prior tier is no longer pending.
      await engine.executeRaw(`UPDATE trust_proposals SET status = 'accepted', decided_at = now() WHERE id = $1`, [proposal.id]);
      expect(await engine.readLabelGuardTiers(page.id)).toEqual({ owner_set: 'operator_curated', priors: [] });
      // Another page is untouched.
      expect(await engine.readLabelGuardTiers(fundAPageId)).toEqual({ owner_set: null, priors: [] });
    } finally {
      await engine.executeRaw(`DELETE FROM trust_proposals WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: readLabelGuardTiers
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
// smoke: readRestorePageHit
  readRestorePageHit: async () => {
    // Answers the live page's revision and whether the marker is still in its stores; no live page at the slug (absent or deleted) is null.
    const src = 'smoke-p6-g6-src-rph';
    const slug = 'smoke-p6-g6/rph';
    const marker = '<REDACTED:smoke_rule:ss_a6a600000012>';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      await engine.putPage(slug, { type: 'note', title: 'Rph', compiled_truth: `has ${marker} inside` }, { sourceId: src });
      const hit = await engine.readRestorePageHit(src, slug, marker);
      expect(hit!.hit).toBe(true);
      expect(typeof hit!.revision).toBe('string');
      expect(hit!.revision).toMatch(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
      expect((await engine.readRestorePageHit(src, slug, '<REDACTED:smoke_rule:ss_a6a6ffffffff>'))!.hit).toBe(false);
      expect(await engine.readRestorePageHit(src, 'smoke-p6-g6/rph-absent', marker)).toBeNull();
      expect(await engine.readRestorePageHit('smoke-p6-g6-src-rph-none', slug, marker)).toBeNull();
      await engine.executeRaw('UPDATE pages SET deleted_at = now() WHERE source_id = $1 AND slug = $2', [src, slug]);
      expect(await engine.readRestorePageHit(src, slug, marker)).toBeNull();
    } finally {
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: readRestorePageHit
// smoke: readSecretEntry
  readSecretEntry: async () => {
    // Reads the entry row as stored (ciphertext, MAC, status, timestamp text); an unknown id is null.
    const src = 'smoke-p6-g6-src-rse';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      expect(await engine.readSecretEntry('ss_a6a600000013')).toBeNull();
      await engine.insertSecretEntry({ id: 'ss_a6a600000013', sourceId: src, rule: 'smoke_rule', ciphertext: 'ct', nonce: 'nn', tag: 'tg', keyId: 'c'.repeat(16), keyHost: 'host-x', valueMac: 'b1'.repeat(32) }, 'value');
      const row = (await engine.readSecretEntry('ss_a6a600000013'))!;
      expect(row).toMatchObject({ id: 'ss_a6a600000013', source_id: src, rule: 'smoke_rule', ciphertext: 'ct', nonce: 'nn', tag: 'tg', key_id: 'c'.repeat(16), key_host: 'host-x', value_mac: 'b1'.repeat(32), status: 'active' });
      expect(typeof row.created_at).toBe('string');
      expect(Number.isNaN(Date.parse(row.created_at))).toBe(false);
    } finally {
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: readSecretEntry
// smoke: readSynopsisTierSources
  readSynopsisTierSources: async () => {
    // Lists live sources whose own mode is per_chunk_synopsis in byte order, and reports a frontmatter pick only from a trusted live markdown page and only when the check is not skipped.
    const first = 'smoke-p6-g5-syn-B';
    const second = 'smoke-p6-g5-syn-a';
    const archived = 'smoke-p6-g5-syn-archived';
    const plain = 'smoke-p6-g5-syn-plain';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2), ($3, $3), ($4, $4)`, [first, second, archived, plain]);
    try {
      await engine.executeRaw(`UPDATE sources SET contextual_retrieval_mode = 'per_chunk_synopsis' WHERE id = ANY($1::text[])`, [[first, second, archived]]);
      await engine.executeRaw(`UPDATE sources SET archived = true WHERE id = $1`, [archived]);
      const mine = async (skip: boolean) => {
        const r = await engine.readSynopsisTierSources(skip);
        return { ids: r.sourceIds.filter((id) => id.startsWith('smoke-p6-g5-')), picks: r.frontmatterPicks };
      };
      const base = await mine(false);
      expect(base).toEqual({ ids: [first, second], picks: false });
      // A page whose frontmatter picks the tier counts only in a source that trusts frontmatter overrides.
      const page = await engine.putPage('smoke-p6-g5/synopsis-pick', { type: 'note', title: 'pick', compiled_truth: 'smoke body', frontmatter: { contextual_retrieval: 'per_chunk_synopsis' } }, { sourceId: plain });
      expect((await mine(false)).picks).toBe(false);
      await engine.executeRaw(`UPDATE sources SET trust_frontmatter_overrides = true WHERE id = $1`, [plain]);
      expect(await mine(false)).toEqual({ ids: [first, second], picks: true });
      expect(await mine(true)).toEqual({ ids: [first, second], picks: false });
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE id = $1`, [page.id]);
      expect((await mine(false)).picks).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = ANY($1::text[])`, [[first, second, archived, plain]]);
    }
  },
// end smoke: readSynopsisTierSources
// smoke: readTierProjectionPage
  readTierProjectionPage: async () => {
    // Names the page whose chunks render a row (a take's page, a fact's markdown page, the page itself); a fact with no markdown page, a missing row or an unknown table is null or refused.
    const src = 'smoke-p6-g6-src-rtp';
    const slug = 'smoke-p6-g6/rtp';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const { ids } = await engine.insertFacts([{ fact: 'smoke-p6-g6 rtp fence', source: 'smoke-p6-g6', row_num: 1, source_markdown_slug: slug }], { source_id: src });
      const loose = await engine.insertFact({ fact: 'smoke-p6-g6 rtp loose', source: 'smoke-p6-g6' }, { source_id: src });
      expect(await engine.readTierProjectionPage('facts', ids[0])).toEqual({ source_id: src, slug });
      expect(await engine.readTierProjectionPage('facts', loose.id)).toBeNull();
      expect(await engine.readTierProjectionPage('facts', 999_999_999)).toBeNull();
      // Read-only on the seeded rows: a take of fund-a and fund-a itself.
      expect(await engine.readTierProjectionPage('takes', fundATakeId)).toEqual({ source_id: 'default', slug: 'wiki/vc/fund-a' });
      expect(await engine.readTierProjectionPage('pages', fundAPageId)).toEqual({ source_id: 'default', slug: 'wiki/vc/fund-a' });
      await expect(engine.readTierProjectionPage('links' as unknown as 'facts', 1)).rejects.toThrow(/unknown table/);
    } finally {
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: readTierProjectionPage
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
// smoke: removePageFrontmatterKeys
  removePageFrontmatterKeys: async () => {
    // Removes the named keys from a live page of the named source and bumps its revision only when a key was held; a tombstone, another source's page and a keyless page keep their frontmatter and revision.
    const src = 'smoke-p6-g5-fmkeys';
    const other = 'smoke-p6-g5-fmkeys-other';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
    try {
      const fm = { keep: 'yes', drop: 'a', drop2: 'b' };
      const live = await engine.putPage('smoke-p6-g5/fm-live', { type: 'note', title: 'live', compiled_truth: 'smoke', frontmatter: fm }, { sourceId: src });
      const tomb = await engine.putPage('smoke-p6-g5/fm-tomb', { type: 'note', title: 'tomb', compiled_truth: 'smoke', frontmatter: fm }, { sourceId: src });
      const foreign = await engine.putPage('smoke-p6-g5/fm-foreign', { type: 'note', title: 'foreign', compiled_truth: 'smoke', frontmatter: fm }, { sourceId: other });
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE id = $1`, [tomb.id]);
      const read = async (id: number) => (await engine.executeRaw<{ frontmatter: Record<string, unknown>; rev: string }>(`SELECT frontmatter, knowledge_revision::text AS rev FROM pages WHERE id = $1`, [id]))[0]!;
      const tombBefore = await read(tomb.id);
      const foreignBefore = await read(foreign.id);
      const liveBefore = await read(live.id);
      expect(await engine.removePageFrontmatterKeys(src, tomb.id, ['drop'])).toBeUndefined();
      expect(await read(tomb.id)).toEqual(tombBefore);
      await engine.removePageFrontmatterKeys(src, foreign.id, ['drop']);
      expect(await read(foreign.id)).toEqual(foreignBefore);
      await engine.removePageFrontmatterKeys(src, live.id, ['absent-key']);
      expect(await read(live.id)).toEqual(liveBefore);
      await engine.removePageFrontmatterKeys(src, live.id, []);
      expect(await read(live.id)).toEqual(liveBefore);
      await engine.removePageFrontmatterKeys(src, live.id, ['drop', 'drop2', 'absent-key']);
      const after = await read(live.id);
      expect(after.frontmatter).toEqual({ keep: 'yes' });
      expect(after.rev).not.toBe(liveBefore.rev);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = ANY($1::text[])`, [[src, other]]);
    }
  },
// end smoke: removePageFrontmatterKeys
// smoke: repointInboundLinks
  repointInboundLinks: async () => {
    // Moves the links that point at the phantom page onto the canonical page, skipping one the canonical page already has.
    const slugs = ['smoke-p6-g5/in-phantom', 'smoke-p6-g5/in-canonical', 'smoke-p6-g5/in-src-a', 'smoke-p6-g5/in-src-b'];
    try {
      const [phantom, canonical, a, b] = await Promise.all(slugs.map((slug) => engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'smoke body' })));
      await engine.executeRaw(`INSERT INTO links(from_page_id, to_page_id, link_type) VALUES ($1, $2, 'mentions'), ($3, $2, 'mentions'), ($3, $4, 'mentions')`, [a!.id, phantom!.id, b!.id, canonical!.id]);
      const targets = async (from: number) => (await engine.executeRaw<{ to_page_id: number }>(`SELECT to_page_id FROM links WHERE from_page_id = $1 ORDER BY to_page_id`, [from])).map((r) => r.to_page_id);
      expect(await engine.repointInboundLinks(phantom!.id, canonical!.id)).toBeUndefined();
      expect(await targets(a!.id)).toEqual([canonical!.id]);
      // b already linked to the canonical page, so its link to the phantom is the duplicate that stays put.
      expect(await targets(b!.id)).toEqual([phantom!.id, canonical!.id].sort((x, y) => x - y));
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE slug = ANY($1::text[])`, [slugs]);
    }
  },
// end smoke: repointInboundLinks
// smoke: repointOutboundLinks
  repointOutboundLinks: async () => {
    // Moves the links that start at the phantom page onto the canonical page, skipping one the canonical page already has.
    const slugs = ['smoke-p6-g5/out-phantom', 'smoke-p6-g5/out-canonical', 'smoke-p6-g5/out-x', 'smoke-p6-g5/out-y'];
    try {
      const [phantom, canonical, x, y] = await Promise.all(slugs.map((slug) => engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'smoke body' })));
      await engine.executeRaw(`INSERT INTO links(from_page_id, to_page_id, link_type) VALUES ($1, $2, 'mentions'), ($1, $3, 'mentions'), ($4, $3, 'mentions')`, [phantom!.id, x!.id, y!.id, canonical!.id]);
      const from = async (to: number) => (await engine.executeRaw<{ from_page_id: number }>(`SELECT from_page_id FROM links WHERE to_page_id = $1 ORDER BY from_page_id`, [to])).map((r) => r.from_page_id);
      expect(await engine.repointOutboundLinks(phantom!.id, canonical!.id)).toBeUndefined();
      expect(await from(x!.id)).toEqual([canonical!.id]);
      // The canonical page already linked to y, so the phantom's duplicate stays put.
      expect((await from(y!.id)).sort((p, q) => p - q)).toEqual([phantom!.id, canonical!.id].sort((p, q) => p - q));
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE slug = ANY($1::text[])`, [slugs]);
    }
  },
// end smoke: repointOutboundLinks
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
// smoke: secretEntryExists
  secretEntryExists: async () => {
    // true once an entry row has the id, false for an unknown id, and false again after it is deleted.
    const src = 'smoke-p6-g6-src-see';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      expect(await engine.secretEntryExists('ss_a6a600000014')).toBe(false);
      await engine.insertSecretEntry({ id: 'ss_a6a600000014', sourceId: src, rule: 'smoke_rule', ciphertext: 'c', nonce: 'n', tag: 't', keyId: 'd'.repeat(16), keyHost: 'h', valueMac: 'c1'.repeat(32) }, 'any');
      expect(await engine.secretEntryExists('ss_a6a600000014')).toBe(true);
      await engine.executeRaw('DELETE FROM secret_store WHERE id = $1', ['ss_a6a600000014']);
      expect(await engine.secretEntryExists('ss_a6a600000014')).toBe(false);
    } finally {
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: secretEntryExists
// smoke: setPageType
  setPageType: async () => {
    // Sets the type of the page a slug names in one source (live or a tombstone), bumps the revision only when the type changed, and leaves a same-slug page in another source untouched.
    const src = 'smoke-p6-g5-settype';
    const other = 'smoke-p6-g5-settype-other';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
    try {
      const slug = 'smoke-p6-g5/set-type';
      const mine = await engine.putPage(slug, { type: 'note', title: 'mine', compiled_truth: 'smoke' }, { sourceId: src });
      const theirs = await engine.putPage(slug, { type: 'note', title: 'theirs', compiled_truth: 'smoke' }, { sourceId: other });
      const read = async (id: number) => (await engine.executeRaw<{ type: string; rev: string }>(`SELECT type, knowledge_revision::text AS rev FROM pages WHERE id = $1`, [id]))[0]!;
      const before = await read(mine.id);
      const theirsBefore = await read(theirs.id);
      await engine.setPageType(src, slug, 'note');
      expect(await read(mine.id)).toEqual(before);
      expect(await engine.setPageType(src, slug, 'concept')).toBeUndefined();
      const changed = await read(mine.id);
      expect(changed.type).toBe('concept');
      expect(changed.rev).not.toBe(before.rev);
      expect(await read(theirs.id)).toEqual(theirsBefore);
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE id = $1`, [mine.id]);
      await engine.setPageType(src, slug, 'person');
      expect((await read(mine.id)).type).toBe('person');
      await engine.setPageType(src, 'smoke-p6-g5/no-such-page', 'person');
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = ANY($1::text[])`, [[src, other]]);
    }
  },
// end smoke: setPageType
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
