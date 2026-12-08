// smoke-format: verbatim
// smoke: addAccessGroupMembers
  addAccessGroupMembers: async () => {
    // Creates the missing group (true once, false when it exists), adds each member once, refuses an unknown member (FK 23503).
    const keys = ['access.restrictions_present', 'access.serves_derived', 'access.serves_since'];
    const saved = await Promise.all(keys.map((k) => engine.getConfig(k)));
    const group = 'smoke-add-access-group-members';
    const ids = ['smoke-addagm-alice', 'smoke-addagm-bob'];
    try {
      for (const id of ids) {
        await engine.insertAccessMember({ id, displayName: null, email: null, kind: 'person', groups: [], bindTokenId: null });
      }
      expect(await engine.addAccessGroupMembers(group, ids)).toBe(true);
      expect(await engine.addAccessGroupMembers(group, [ids[0]])).toBe(false);
      const rows = await engine.executeRaw<{ member_id: string }>(
        'SELECT member_id FROM access_group_members WHERE group_id = $1 ORDER BY member_id',
        [group],
      );
      expect(rows.map((r) => r.member_id)).toEqual(ids);
      let code: unknown = null;
      try {
        await engine.addAccessGroupMembers(group, ['smoke-addagm-nobody']);
      } catch (e) {
        code = (e as { code?: unknown }).code;
      }
      expect(code).toBe('23503');
    } finally {
      await engine.executeRaw('DELETE FROM access_groups WHERE id = $1', [group]);
      await engine.executeRaw('DELETE FROM access_members WHERE id = ANY($1::text[])', [ids]);
      for (let i = 0; i < keys.length; i++) {
        if (saved[i] === null) await engine.unsetConfig(keys[i]);
        else await engine.setConfig(keys[i], saved[i] as string);
      }
    }
  },
// end smoke: addAccessGroupMembers
// smoke: ageOutSessionState
  ageOutSessionState: async () => {
    // Deletes the session rows last written more than N days ago and keeps the newer ones (cursor columns untouched).
    const client = 'smoke-age-out-session-state';
    const write = {
      standingEntities: [],
      surfacedSlugs: ['smoke/ageOutSessionState/seen'],
      lastWakeAt: null,
      replaceStanding: true,
      replaceCursorSlug: true,
      factsCursorAt: null,
      factsCursorId: null,
      degradedWakes: 'keep' as const,
    };
    const left = () =>
      engine.executeRaw<{ session_id: string; surfaced_slugs: unknown }>(
        `SELECT session_id, surfaced_slugs FROM session_context_state WHERE source_id = 'default' AND client_id = $1 ORDER BY session_id`,
        [client],
      );
    try {
      await engine.upsertSessionState('default', client, 'old', write);
      await engine.upsertSessionState('default', client, 'young', write);
      await engine.executeRaw(
        `UPDATE session_context_state SET updated_at = now() - interval '10 days' WHERE client_id = $1 AND session_id = 'old'`,
        [client],
      );
      await engine.executeRaw(
        `UPDATE session_context_state SET updated_at = now() - interval '1 day' WHERE client_id = $1 AND session_id = 'young'`,
        [client],
      );
      expect((await left()).map((r) => r.session_id)).toEqual(['old', 'young']);
      await engine.ageOutSessionState(7);
      const after = await left();
      expect(after.map((r) => r.session_id)).toEqual(['young']);
      expect(after[0].surfaced_slugs).toEqual(['smoke/ageOutSessionState/seen']);
      // A one-day window now reaches the remaining row too.
      await engine.executeRaw(
        `UPDATE session_context_state SET updated_at = now() - interval '3 days' WHERE client_id = $1 AND session_id = 'young'`,
        [client],
      );
      await engine.ageOutSessionState(2);
      expect(await left()).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM session_context_state WHERE client_id = $1', [client]);
    }
  },
// end smoke: ageOutSessionState
// smoke: appendOpCheckpointPaths
  appendOpCheckpointPaths: async () => {
    // Creates the parent checkpoint with no keys and banks each path once; re-appending a banked path is a no-op.
    const op = 'smoke-append-op-checkpoint-paths';
    const fp = 'fp-1';
    const paths = () =>
      engine.executeRaw<{ path: string }>('SELECT path FROM op_checkpoint_paths WHERE op = $1 AND fingerprint = $2 ORDER BY path', [op, fp]);
    try {
      await engine.appendOpCheckpointPaths(op, fp, ['b.md', 'a.md']);
      expect((await paths()).map((r) => r.path)).toEqual(['a.md', 'b.md']);
      const parent = await engine.executeRaw<{ completed_keys: unknown }>(
        'SELECT completed_keys FROM op_checkpoints WHERE op = $1 AND fingerprint = $2',
        [op, fp],
      );
      expect(parent.length).toBe(1);
      expect(parent[0].completed_keys).toEqual([]);
      await engine.appendOpCheckpointPaths(op, fp, ['a.md', 'c.md']);
      expect((await paths()).map((r) => r.path)).toEqual(['a.md', 'b.md', 'c.md']);
      await engine.appendOpCheckpointPaths(op, 'fp-other', ['z.md']);
      expect((await paths()).length).toBe(3);
    } finally {
      await engine.executeRaw('DELETE FROM op_checkpoints WHERE op = $1', [op]);
    }
  },
// end smoke: appendOpCheckpointPaths
// smoke: capSessionStatePerClient
  capSessionStatePerClient: async () => {
    // Keeps the newest N rows of each (source, client) lane, evicts the older ones, and leaves a smaller lane alone.
    const lane = 'smoke-cap-session-state-lane';
    const other = 'smoke-cap-session-state-other';
    const write = {
      standingEntities: [],
      surfacedSlugs: [],
      lastWakeAt: null,
      replaceStanding: true,
      replaceCursorSlug: true,
      factsCursorAt: null,
      factsCursorId: null,
      degradedWakes: 'keep' as const,
    };
    const left = (client: string) =>
      engine.executeRaw<{ session_id: string }>(
        `SELECT session_id FROM session_context_state WHERE source_id = 'default' AND client_id = $1 ORDER BY session_id`,
        [client],
      );
    try {
      for (const [session, minutes] of [['s1', 30], ['s2', 20], ['s3', 10]] as const) {
        await engine.upsertSessionState('default', lane, session, write);
        await engine.executeRaw(
          `UPDATE session_context_state SET updated_at = now() - ($1 || ' minutes')::interval WHERE client_id = $2 AND session_id = $3`,
          [String(minutes), lane, session],
        );
      }
      await engine.upsertSessionState('default', other, 'only', write);
      await engine.capSessionStatePerClient(2);
      expect((await left(lane)).map((r) => r.session_id)).toEqual(['s2', 's3']);
      expect((await left(other)).map((r) => r.session_id)).toEqual(['only']);
      // Already at the cap: nothing more goes.
      await engine.capSessionStatePerClient(2);
      expect((await left(lane)).length).toBe(2);
    } finally {
      await engine.executeRaw('DELETE FROM session_context_state WHERE client_id = ANY($1::text[])', [[lane, other]]);
    }
  },
// end smoke: capSessionStatePerClient
// smoke: countEmbeddingHeldPages
  countEmbeddingHeldPages: async () => {
    // Counts pages in scope with a held or capped budget row that still applies, excluding embed_skip pages; an open row does not count, could_affect follows the relevance.
    const type = 'smoke-ceh-type';
    const all = { all: true, types: [], patterns: [], pageIds: [], exactTopPageId: null, imageArm: false };
    try {
      expect(await engine.countEmbeddingHeldPages({ types: [type] }, all)).toEqual({ total: 0, could_affect: 0, capped: false });
      const ids: Record<string, number> = {};
      for (const name of ['held', 'capped', 'open', 'skipped', 'none']) {
        const page = await engine.putPage(`smoke/countembeddingheldpages/${name}`, {
          type: type as never,
          title: name,
          compiled_truth: 'small body',
          frontmatter: name === 'skipped' ? { embed_skip: { reason: 'test' } } : {},
        });
        ids[name] = (await engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE slug = $1 AND source_id = 'default'`, [page.slug]))[0].id;
      }
      for (const [name, state] of [['held', 'held'], ['capped', 'capped'], ['open', 'open'], ['skipped', 'held']] as const) {
        await engine.executeRaw(`INSERT INTO page_embedding_budget (page_id, state, reason) VALUES ($1, $2, 'call_import')`, [ids[name], state]);
      }
      expect(await engine.countEmbeddingHeldPages({ types: [type] }, all)).toEqual({ total: 2, could_affect: 2, capped: false });
      expect(await engine.countEmbeddingHeldPages({ types: [type] }, { ...all, all: false, pageIds: [ids.held] })).toEqual({ total: 2, could_affect: 1, capped: false });
      expect(await engine.countEmbeddingHeldPages({ types: [type] }, { ...all, all: false })).toEqual({ total: 2, could_affect: 0, capped: false });
      expect(await engine.countEmbeddingHeldPages({ types: ['smoke-ceh-other-type'] }, all)).toEqual({ total: 0, could_affect: 0, capped: false });
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE id = $1`, [ids.held]);
      expect(await engine.countEmbeddingHeldPages({ types: [type] }, all)).toEqual({ total: 1, could_affect: 1, capped: false });
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE slug LIKE 'smoke/countembeddingheldpages/%'`);
    }
  },
// end smoke: countEmbeddingHeldPages
// smoke: countLiveTimelineEntries
  countLiveTimelineEntries: async () => {
    // Counts timeline rows of live pages; rows of a deleted page, or pointing at a deleted event page, are out.
    const prefix = 'smoke/countlivetimelineentries/';
    try {
      const before = await engine.countLiveTimelineEntries();
      const ids: Record<string, number> = {};
      for (const name of ['a', 'b', 'event']) {
        const page = await engine.putPage(`${prefix}${name}`, { type: 'note', title: name, compiled_truth: 'body' });
        ids[name] = (await engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE slug = $1 AND source_id = 'default'`, [page.slug]))[0].id;
      }
      const add = (pageId: number, summary: string, eventPageId: number | null = null) =>
        engine.executeRaw(`INSERT INTO timeline_entries (page_id, date, summary, event_page_id) VALUES ($1, '2026-01-02', $2, $3)`, [pageId, summary, eventPageId]);
      await add(ids.a, 'one');
      await add(ids.a, 'two');
      await add(ids.b, 'three', ids.event);
      expect(await engine.countLiveTimelineEntries()).toBe(before + 3);
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE id = $1`, [ids.event]);
      expect(await engine.countLiveTimelineEntries()).toBe(before + 2);
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE id = $1`, [ids.a]);
      expect(await engine.countLiveTimelineEntries()).toBe(before);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE slug LIKE 'smoke/countlivetimelineentries/%'`);
    }
  },
// end smoke: countLiveTimelineEntries
// smoke: countMemberBoundCredentials
  countMemberBoundCredentials: async () => {
    // Counts the member's access tokens that are not revoked plus the OAuth clients bound to it; another member's rows and revoked tokens are not counted.
    const member = 'smoke-cmbc-member';
    const other = 'smoke-cmbc-other';
    try {
      expect(await engine.countMemberBoundCredentials(member)).toBe(0);
      const token = (name: string, memberId: string, revoked: boolean) =>
        engine.executeRaw(
          `INSERT INTO access_tokens (name, token_hash, member_id, revoked_at) VALUES ($1, $2, $3, ${revoked ? 'now()' : 'NULL'})`,
          [`smoke-cmbc-${name}`, `smoke-cmbc-hash-${name}`, memberId],
        );
      await token('live-1', member, false);
      await token('live-2', member, false);
      await token('revoked', member, true);
      await token('other', other, false);
      await engine.executeRaw(`INSERT INTO oauth_clients (client_id, client_name, member_id) VALUES ('smoke-cmbc-client', 'smoke', $1)`, [member]);
      await engine.executeRaw(`INSERT INTO oauth_clients (client_id, client_name, member_id) VALUES ('smoke-cmbc-client-other', 'smoke', $1)`, [other]);
      expect(await engine.countMemberBoundCredentials(member)).toBe(3);
      expect(await engine.countMemberBoundCredentials(other)).toBe(2);
      await engine.executeRaw(`UPDATE access_tokens SET revoked_at = now() WHERE token_hash = 'smoke-cmbc-hash-live-1'`);
      expect(await engine.countMemberBoundCredentials(member)).toBe(2);
      expect(await engine.countMemberBoundCredentials('smoke-cmbc-nobody')).toBe(0);
    } finally {
      await engine.executeRaw(`DELETE FROM access_tokens WHERE name LIKE 'smoke-cmbc-%'`);
      await engine.executeRaw(`DELETE FROM oauth_clients WHERE client_id LIKE 'smoke-cmbc-client%'`);
    }
  },
// end smoke: countMemberBoundCredentials
// smoke: countMemberPage
  countMemberPage: async () => {
    // Counts live pages with exactly this slug in any source; a soft-deleted page and a different slug are not counted.
    const slug = 'smoke/countmemberpage/page';
    try {
      expect(await engine.countMemberPage(slug)).toBe(0);
      await engine.putPage(slug, { type: 'note', title: 'p', compiled_truth: 'body' });
      await engine.putPage('smoke/countmemberpage/other', { type: 'note', title: 'o', compiled_truth: 'body' });
      expect(await engine.countMemberPage(slug)).toBe(1);
      expect(await engine.countMemberPage('smoke/countmemberpage/')).toBe(0);
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE slug = $1`, [slug]);
      expect(await engine.countMemberPage(slug)).toBe(0);
      expect(await engine.countMemberPage('smoke/countmemberpage/other')).toBe(1);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE slug LIKE 'smoke/countmemberpage/%'`);
    }
  },
// end smoke: countMemberPage
// smoke: countMemberPageFacts
  countMemberPageFacts: async () => {
    // Counts the facts filed on a live page by source_markdown_slug; facts of another page, unfiled facts, and facts of a deleted page are not counted.
    const slug = 'smoke/countmemberpagefacts/page';
    const other = 'smoke/countmemberpagefacts/other';
    try {
      await engine.putPage(slug, { type: 'note', title: 'p', compiled_truth: 'body' });
      await engine.putPage(other, { type: 'note', title: 'o', compiled_truth: 'body' });
      const fact = (text: string, markdownSlug: string | null) =>
        engine.executeRaw(`INSERT INTO facts (source_id, fact, source, source_markdown_slug) VALUES ('default', $1, 'test', $2)`, [`smoke-cmpf ${text}`, markdownSlug]);
      expect(await engine.countMemberPageFacts(slug)).toBe(0);
      await fact('one', slug);
      await fact('two', slug);
      await fact('three', other);
      await fact('unfiled', null);
      expect(await engine.countMemberPageFacts(slug)).toBe(2);
      expect(await engine.countMemberPageFacts(other)).toBe(1);
      expect(await engine.countMemberPageFacts('smoke/countmemberpagefacts/missing')).toBe(0);
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE slug = $1`, [slug]);
      expect(await engine.countMemberPageFacts(slug)).toBe(0);
    } finally {
      await engine.executeRaw(`DELETE FROM facts WHERE fact LIKE 'smoke-cmpf %'`);
      await engine.executeRaw(`DELETE FROM pages WHERE slug LIKE 'smoke/countmemberpagefacts/%'`);
    }
  },
// end smoke: countMemberPageFacts
// smoke: countPendingProjectionPages
  countPendingProjectionPages: async () => {
    // Counts live pages in scope still waiting for a text projection (unsealed text pages of unarchived sources), with could_affect following the relevance; sealed and deleted pages are out.
    const type = 'smoke-cpp-type';
    const all = { all: true, types: [], patterns: [], pageIds: [], exactTopPageId: null, imageArm: false };
    try {
      expect(await engine.countPendingProjectionPages({ types: [type] }, all)).toEqual({ total: 0, could_affect: 0, capped: false, could_affect_images: 0 });
      const ids: Record<string, number> = {};
      for (const name of ['wait-a', 'wait-b', 'sealed', 'gone']) {
        const page = await engine.putPage(`smoke/countpendingprojectionpages/${name}`, { type: type as never, title: name, compiled_truth: `text of ${name}` });
        ids[name] = (await engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE slug = $1 AND source_id = 'default'`, [page.slug]))[0].id;
      }
      await engine.executeRaw(`UPDATE pages SET text_projection_revision = knowledge_revision WHERE id = $1`, [ids.sealed]);
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE id = $1`, [ids.gone]);
      expect(await engine.countPendingProjectionPages({ types: [type] }, all)).toEqual({ total: 2, could_affect: 2, capped: false, could_affect_images: 0 });
      expect(await engine.countPendingProjectionPages({ types: [type] }, { ...all, all: false, pageIds: [ids['wait-a'], ids.sealed] })).toEqual({
        total: 2,
        could_affect: 1,
        capped: false,
        could_affect_images: 0,
      });
      expect(await engine.countPendingProjectionPages({ types: [type] }, { ...all, all: false, types: [type] })).toMatchObject({ total: 2, could_affect: 2 });
      expect(await engine.countPendingProjectionPages({ types: [type] }, { ...all, all: false })).toMatchObject({ total: 2, could_affect: 0 });
      expect(await engine.countPendingProjectionPages({ types: [type], sourceIds: ['smoke-cpp-none'] }, all)).toMatchObject({ total: 0, could_affect: 0 });
      await engine.executeRaw(`UPDATE pages SET text_projection_revision = knowledge_revision WHERE id = $1`, [ids['wait-a']]);
      expect(await engine.countPendingProjectionPages({ types: [type] }, all)).toMatchObject({ total: 1, could_affect: 1 });
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE slug LIKE 'smoke/countpendingprojectionpages/%'`);
    }
  },
// end smoke: countPendingProjectionPages
// smoke: countSegmentedEmbedRows
  countSegmentedEmbedRows: async () => {
    // Counts a sealed page's current chunk rows and those with no vector in the column; an unsealed page counts 0/0.
    const prefix = 'smoke/countsegmentedembedrows/';
    try {
      const page = await engine.putPage(`${prefix}sealed`, { type: 'note', title: 's', compiled_truth: 'body' });
      const pageId = (await engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE slug = $1 AND source_id = 'default'`, [page.slug]))[0].id;
      await engine.upsertChunks(page.slug, [
        { chunk_index: 0, chunk_text: 'embedded zero', chunk_source: 'compiled_truth', embedding: unitEmbedding() },
        { chunk_index: 1, chunk_text: 'no vector one', chunk_source: 'compiled_truth' },
        { chunk_index: 2, chunk_text: 'no vector two', chunk_source: 'compiled_truth' },
      ]);
      expect(await engine.countSegmentedEmbedRows(pageId, 'embedding')).toEqual({ total: 0, stale: 0 });
      await engine.executeRaw(`UPDATE pages SET text_projection_revision = knowledge_revision WHERE id = $1`, [pageId]);
      expect(await engine.countSegmentedEmbedRows(pageId, 'embedding')).toEqual({ total: 3, stale: 2 });
      expect(await engine.countSegmentedEmbedRows(pageId, 'embedding_image')).toEqual({ total: 3, stale: 3 });
      expect(await engine.countSegmentedEmbedRows(-1, 'embedding')).toEqual({ total: 0, stale: 0 });
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE slug LIKE 'smoke/countsegmentedembedrows/%'`);
    }
  },
// end smoke: countSegmentedEmbedRows
// smoke: deferProjectionJob
  deferProjectionJob: async () => {
    // Moves updated_at of the queue row at the exact incarnation, slug and revision to now and returns true; a different revision, slug or incarnation changes nothing and returns false.
    const prefix = 'smoke/deferprojectionjob/';
    try {
      await engine.putPage(`${prefix}page`, { type: 'note', title: 'page', compiled_truth: 'queued body' });
      await engine.putPage(`${prefix}other`, { type: 'note', title: 'other', compiled_truth: 'other body' });
      const job = async (slug: string) => (await engine.executeRaw<{ source_incarnation: string; slug: string; revision: string; aged: boolean }>(
        `SELECT source_incarnation::text AS source_incarnation, slug, revision::text AS revision, updated_at < now() - interval '1 hour' AS aged
          FROM page_projection_jobs j WHERE slug = $1 AND source_incarnation = (SELECT incarnation FROM sources WHERE id = 'default')`, [slug]))[0];
      await engine.executeRaw(`UPDATE page_projection_jobs SET updated_at = now() - interval '2 hours' WHERE slug LIKE 'smoke/deferprojectionjob/%'`);
      const page = await job(`${prefix}page`);
      expect(page.aged).toBe(true);
      const key = { sourceIncarnation: page.source_incarnation, slug: page.slug, revision: page.revision };
      expect(await engine.deferProjectionJob({ ...key, revision: '00000000-0000-4000-8000-000000000000' })).toBe(false);
      expect(await engine.deferProjectionJob({ ...key, slug: `${prefix}absent` })).toBe(false);
      expect(await engine.deferProjectionJob({ ...key, sourceIncarnation: '00000000-0000-4000-8000-000000000000' })).toBe(false);
      expect((await job(`${prefix}page`)).aged).toBe(true);
      expect(await engine.deferProjectionJob(key)).toBe(true);
      expect(await job(`${prefix}page`)).toEqual({ source_incarnation: key.sourceIncarnation, slug: key.slug, revision: key.revision, aged: false });
      expect((await job(`${prefix}other`)).aged).toBe(true);
      await engine.executeRaw(`DELETE FROM page_projection_jobs WHERE slug = $1`, [page.slug]);
      expect(await engine.deferProjectionJob(key)).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE slug LIKE 'smoke/deferprojectionjob/%'`);
      await engine.executeRaw(`DELETE FROM page_projection_jobs WHERE slug LIKE 'smoke/deferprojectionjob/%'`);
    }
  },
// end smoke: deferProjectionJob
// smoke: deleteAccessMemberLink
  deleteAccessMemberLink: async () => {
    // Removes only the (system, external id) link named; a second delete of it is a no-op.
    const keys = ['access.restrictions_present', 'access.serves_derived', 'access.serves_since'];
    const saved = await Promise.all(keys.map((k) => engine.getConfig(k)));
    const id = 'smoke-delmlink-alice';
    try {
      await engine.insertAccessMember({ id, displayName: null, email: null, kind: 'person', groups: [], bindTokenId: null });
      await engine.insertAccessMemberLink('smokedel', 'ext-1', id);
      await engine.insertAccessMemberLink('smokedel', 'ext-2', id);
      expect((await engine.readAccessMemberLink('smokedel', 'ext-1'))?.member_id).toBe(id);
      await engine.deleteAccessMemberLink('smokedel', 'ext-1');
      expect(await engine.readAccessMemberLink('smokedel', 'ext-1')).toBeNull();
      expect((await engine.readAccessMemberLink('smokedel', 'ext-2'))?.member_id).toBe(id);
      await engine.deleteAccessMemberLink('smokedel', 'ext-1');
      expect((await engine.listAccessMemberLinks(id)).map((l) => l.external_id)).toEqual(['ext-2']);
    } finally {
      await engine.executeRaw('DELETE FROM access_members WHERE id = $1', [id]);
      for (let i = 0; i < keys.length; i++) {
        if (saved[i] === null) await engine.unsetConfig(keys[i]);
        else await engine.setConfig(keys[i], saved[i] as string);
      }
    }
  },
// end smoke: deleteAccessMemberLink
// smoke: deleteExpiredOauthCredentials
  deleteExpiredOauthCredentials: async () => {
    // Deletes tokens and codes whose expires_at is strictly before the given epoch second and returns both counts; later and equal ones stay.
    const client = 'smoke-delete-expired-oauth-client';
    const left = async () => ({
      tokens: (
        await engine.executeRaw<{ token_hash: string }>(`SELECT token_hash FROM oauth_tokens WHERE client_id = $1 ORDER BY token_hash`, [client])
      ).map((r) => r.token_hash),
      codes: (await engine.executeRaw<{ code_hash: string }>(`SELECT code_hash FROM oauth_codes WHERE client_id = $1 ORDER BY code_hash`, [client])).map(
        (r) => r.code_hash,
      ),
    });
    try {
      await engine.executeRaw(`INSERT INTO oauth_clients (client_id, client_name) VALUES ($1, 'smoke')`, [client]);
      for (const [hash, exp] of [['t1-old', 50], ['t2-old', 99], ['t3-edge', 100], ['t4-new', 200]] as const) {
        await engine.executeRaw(`INSERT INTO oauth_tokens (token_hash, token_type, client_id, expires_at) VALUES ($1, 'access', $2, $3)`, [hash, client, exp]);
      }
      for (const [hash, exp] of [['c1-old', 10], ['c2-new', 300]] as const) {
        await engine.executeRaw(
          `INSERT INTO oauth_codes (code_hash, client_id, code_challenge, redirect_uri, expires_at) VALUES ($1, $2, 'chal', 'http://localhost/cb', $3)`,
          [hash, client, exp],
        );
      }
      expect(await engine.deleteExpiredOauthCredentials(100)).toBe(3);
      expect(await left()).toEqual({ tokens: ['t3-edge', 't4-new'], codes: ['c2-new'] });
      expect(await engine.deleteExpiredOauthCredentials(100)).toBe(0);
    } finally {
      await engine.executeRaw(`DELETE FROM oauth_clients WHERE client_id = $1`, [client]);
    }
  },
// end smoke: deleteExpiredOauthCredentials
// smoke: deletePurgeParkRecord
  deletePurgeParkRecord: async () => {
    // Removes the failure record of (op, key) only; a missing key is a no-op.
    const op = 'smoke-delete-purge-park-record';
    const keys = async () =>
      (await engine.executeRaw<{ fingerprint: string }>('SELECT fingerprint FROM op_checkpoints WHERE op = $1 ORDER BY fingerprint', [op])).map(
        (r) => r.fingerprint,
      );
    try {
      for (const key of ['k1', 'k2']) {
        await engine.recordPurgeFailureRecord({ op, key, first: JSON.stringify([{ source_id: 'default', slug: key, deleted_us: '1' }]), code: null, reason: 'boom', failedAt: '2026-01-01T00:00:00Z', version: 'v1' });
      }
      expect(await keys()).toEqual(['k1', 'k2']);
      await engine.deletePurgeParkRecord(op, 'k1');
      expect(await keys()).toEqual(['k2']);
      await engine.deletePurgeParkRecord(op, 'k1');
      await engine.deletePurgeParkRecord('smoke-delete-purge-park-other-op', 'k2');
      expect(await keys()).toEqual(['k2']);
    } finally {
      await engine.executeRaw('DELETE FROM op_checkpoints WHERE op = $1', [op]);
    }
  },
// end smoke: deletePurgeParkRecord
// smoke: dropRearmedPurgeParks
  dropRearmedPurgeParks: async () => {
    // Drops only the source's records already marked inactive_seen and counts them; unmarked and other-source records stay.
    const op = 'smoke-drop-rearmed-purge-parks';
    const keys = async () =>
      (await engine.executeRaw<{ fingerprint: string }>('SELECT fingerprint FROM op_checkpoints WHERE op = $1 ORDER BY fingerprint', [op])).map(
        (r) => r.fingerprint,
      );
    const put = (key: string, doc: Record<string, unknown>) =>
      engine.executeRaw('INSERT INTO op_checkpoints (op, fingerprint, completed_keys) VALUES ($1, $2, $3::text::jsonb)', [op, key, JSON.stringify([doc])]);
    try {
      await put('marked', { source_id: 'smoke-drop-src', inactive_seen: true });
      await put('marked-too', { source_id: 'smoke-drop-src', inactive_seen: true });
      await put('unmarked', { source_id: 'smoke-drop-src' });
      await put('other-src', { source_id: 'smoke-drop-other', inactive_seen: true });
      expect(await engine.dropRearmedPurgeParks(op, 'smoke-drop-src')).toBe(2);
      expect(await keys()).toEqual(['other-src', 'unmarked']);
      expect(await engine.dropRearmedPurgeParks(op, 'smoke-drop-src')).toBe(0);
      expect(await engine.dropRearmedPurgeParks(op, 'smoke-drop-other')).toBe(1);
      expect(await keys()).toEqual(['unmarked']);
    } finally {
      await engine.executeRaw('DELETE FROM op_checkpoints WHERE op = $1', [op]);
    }
  },
// end smoke: dropRearmedPurgeParks
// smoke: ensureDreamMapConfigRow
  ensureDreamMapConfigRow: async () => {
    // Creates the config row with the empty map '{}' when absent and leaves an existing row's value alone; other keys are untouched.
    const key = 'smoke.ensuredreammapconfigrow';
    const keep = 'smoke.ensuredreammapconfigrow.kept';
    try {
      expect(await engine.getConfig(key)).toBeNull();
      await engine.ensureDreamMapConfigRow(key);
      expect(await engine.executeRaw(`SELECT key, value FROM config WHERE key = $1`, [key])).toEqual([{ key, value: '{}' }]);
      await engine.executeRaw(`UPDATE config SET value = '{"a":1}' WHERE key = $1`, [key]);
      await engine.ensureDreamMapConfigRow(key);
      expect(await engine.getConfig(key)).toBe('{"a":1}');
      await engine.setConfig(keep, 'kept value');
      await engine.ensureDreamMapConfigRow(keep);
      expect(await engine.getConfig(keep)).toBe('kept value');
    } finally {
      await engine.executeRaw(`DELETE FROM config WHERE key IN ($1, $2)`, [key, keep]);
    }
  },
// end smoke: ensureDreamMapConfigRow
// smoke: findPagesByTitles
  findPagesByTitles: async () => {
    // Returns live pages whose lower(title) is in the list, within the sources and types given, ordered by source then slug; empty lists and deleted pages give nothing, and excludePrivate hides a page that names readers.
    const prefix = 'smoke/findpagesbytitles/';
    const old = 'smoke-fpbt-old';
    const title = 'Smoke Findpagesbytitles Acme';
    const norm = title.toLowerCase();
    try {
      await engine.executeRaw(`INSERT INTO sources (id, name, archived) VALUES ($1, $1, true)`, [old]);
      const put = (slug: string, over: { title?: string; type?: string; sourceId?: string; frontmatter?: Record<string, unknown> } = {}) =>
        engine.putPage(`${prefix}${slug}`, { type: (over.type ?? 'note') as never, title: over.title ?? title, compiled_truth: `body of ${slug}`, frontmatter: over.frontmatter ?? {} },
          { sourceId: over.sourceId ?? 'default' });
      await put('b-second');
      await put('a-first', { title: title.toUpperCase() });
      await put('wrong-type', { type: 'person' });
      await put('wrong-title', { title: `${title} Inc` });
      await put('gone');
      await put('in-old', { sourceId: old });
      await put('restricted', { frontmatter: { readable_by: ['member:smoke-fpbt-nobody'] } });
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE slug = $1 AND source_id = 'default'`, [`${prefix}gone`]);
      const slugs = async (sources: string[], types: string[], opts?: { excludePrivate?: boolean }) =>
        (await engine.findPagesByTitles([norm], sources, types, opts)).filter(r => r.slug.startsWith(prefix)).map(r => `${r.source_id}:${r.slug.slice(prefix.length)}`);
      expect(await slugs(['default'], ['note'])).toEqual(['default:a-first', 'default:b-second', 'default:restricted']);
      expect(await slugs(['default', old], ['note'])).toEqual(['default:a-first', 'default:b-second', 'default:restricted', `${old}:in-old`]);
      expect(await slugs(['default'], ['person'])).toEqual(['default:wrong-type']);
      expect(await slugs(['default'], ['note', 'person'])).toEqual(['default:a-first', 'default:b-second', 'default:restricted', 'default:wrong-type']);
      expect(await slugs([old], ['note'])).toEqual([`${old}:in-old`]);
      expect(await slugs(['default'], ['note'], { excludePrivate: true })).toEqual(['default:a-first', 'default:b-second']);
      const hits = await engine.findPagesByTitles([norm, `${norm} inc`], ['default'], ['note']);
      expect(hits.find(r => r.slug === `${prefix}wrong-title`)).toEqual({ slug: `${prefix}wrong-title`, source_id: 'default', t: `${norm} inc` });
      expect(await engine.findPagesByTitles([], ['default'], ['note'])).toEqual([]);
      expect(await engine.findPagesByTitles([norm], [], ['note'])).toEqual([]);
      expect(await engine.findPagesByTitles([norm], ['default'], [])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [old]);
      await engine.executeRaw(`DELETE FROM pages WHERE slug LIKE 'smoke/findpagesbytitles/%'`);
    }
  },
// end smoke: findPagesByTitles
// smoke: hasLabelledOnlyMemberAmong
  hasLabelledOnlyMemberAmong: async () => {
    // True when one of the ids is a labelled_only member other than the configured owner (access.owner_member); disabled members count, an empty or unknown list is false.
    const keys = ['access.restrictions_present', 'access.serves_derived', 'access.serves_since', 'access.owner_member'];
    const saved = await Promise.all(keys.map((k) => engine.getConfig(k)));
    const ids = ['smoke-hlma-plain', 'smoke-hlma-labelled', 'smoke-hlma-disabled'];
    try {
      await engine.executeRaw(`INSERT INTO access_members (id, labelled_only, disabled_at) VALUES ($1, false, NULL), ($2, true, NULL), ($3, true, now())`, ids);
      await engine.unsetConfig('access.owner_member');
      expect(await engine.hasLabelledOnlyMemberAmong([ids[0]])).toBe(false);
      expect(await engine.hasLabelledOnlyMemberAmong([ids[1]])).toBe(true);
      expect(await engine.hasLabelledOnlyMemberAmong([ids[0], ids[1]])).toBe(true);
      expect(await engine.hasLabelledOnlyMemberAmong([ids[2]])).toBe(true);
      expect(await engine.hasLabelledOnlyMemberAmong(['smoke-hlma-unknown'])).toBe(false);
      expect(await engine.hasLabelledOnlyMemberAmong([])).toBe(false);
      // The configured owner (value trimmed) is never labelled-only.
      await engine.setConfig('access.owner_member', `  ${ids[1]} `);
      expect(await engine.hasLabelledOnlyMemberAmong([ids[1]])).toBe(false);
      expect(await engine.hasLabelledOnlyMemberAmong([ids[1], ids[2]])).toBe(true);
    } finally {
      await engine.executeRaw('DELETE FROM access_members WHERE id = ANY($1::text[])', [ids]);
      for (let i = 0; i < keys.length; i++) {
        if (saved[i] === null) await engine.unsetConfig(keys[i]);
        else await engine.setConfig(keys[i], saved[i] as string);
      }
    }
  },
// end smoke: hasLabelledOnlyMemberAmong
// smoke: hasLiveSegmentedPage
  hasLiveSegmentedPage: async () => {
    // True only for a segmented, undeleted page of a non-archived source, sealed or not; inline, deleted, archived-source and absent pages are false.
    const prefix = 'smoke/haslivesegmentedpage/';
    const old = 'smoke-hlsp-old';
    try {
      await engine.executeRaw(`INSERT INTO sources (id, name, archived) VALUES ($1, $1, false)`, [old]);
      const shell = (slug: string, sourceId = 'default') => engine.createSegmentedPageShell(slug, { type: 'note', title: slug } as never, { sourceId });
      await shell(`${prefix}segmented`);
      await shell(`${prefix}deleted`);
      await shell(`${prefix}elsewhere`, old);
      await engine.putPage(`${prefix}inline`, { type: 'note', title: 'inline', compiled_truth: 'plain body' });
      expect(await engine.hasLiveSegmentedPage('default', `${prefix}segmented`)).toBe(true);
      expect(await engine.hasLiveSegmentedPage('default', `${prefix}inline`)).toBe(false);
      expect(await engine.hasLiveSegmentedPage('default', `${prefix}absent`)).toBe(false);
      expect(await engine.hasLiveSegmentedPage(old, `${prefix}elsewhere`)).toBe(true);
      expect(await engine.hasLiveSegmentedPage('default', `${prefix}elsewhere`)).toBe(false);
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE slug = $1 AND source_id = 'default'`, [`${prefix}deleted`]);
      expect(await engine.hasLiveSegmentedPage('default', `${prefix}deleted`)).toBe(false);
      await engine.executeRaw(`UPDATE sources SET archived = true WHERE id = $1`, [old]);
      expect(await engine.hasLiveSegmentedPage(old, `${prefix}elsewhere`)).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [old]);
      await engine.executeRaw(`DELETE FROM pages WHERE slug LIKE 'smoke/haslivesegmentedpage/%'`);
    }
  },
// end smoke: hasLiveSegmentedPage
// smoke: hasQueuedProjectionWork
  hasQueuedProjectionWork: async () => {
    // True when a queue row of any reason names a live inline page, or a live segmented page, of an active source; archived sources, deleted pages and an empty queue give false. Runs on the whole queue, so other rows are parked in a side table meanwhile and restored.
    const prefix = 'smoke/hasqueuedprojectionwork/';
    const old = 'smoke-hqpw-old';
    let parked = false;
    try {
      await engine.executeRaw(`INSERT INTO sources (id, name, archived) VALUES ($1, $1, false)`, [old]);
      await engine.putPage(`${prefix}inline`, { type: 'note', title: 'inline', compiled_truth: 'plain body' });
      await engine.putPage(`${prefix}elsewhere`, { type: 'note', title: 'elsewhere', compiled_truth: 'plain body' }, { sourceId: old });
      await engine.createSegmentedPageShell(`${prefix}segmented`, { type: 'note', title: 'segmented' } as never, { sourceId: 'default' });
      const queued = async (slug: string, sourceId: string) => (await engine.executeRaw<{ n: number }>(
        `SELECT count(*)::int AS n FROM page_projection_jobs j JOIN sources s ON s.incarnation = j.source_incarnation WHERE s.id = $1 AND j.slug = $2`, [sourceId, slug]))[0].n;
      // Writing a page queues it.
      expect(await queued(`${prefix}inline`, 'default')).toBe(1);
      expect(await engine.hasQueuedProjectionWork()).toBe(true);
      // Park every other queue row in a side table so the answer depends on this smoke's rows alone; the finally block puts them back.
      await engine.executeRaw(`CREATE TABLE smoke_hqpw_saved AS SELECT * FROM page_projection_jobs`);
      parked = true;
      const queue = async (slug: string, sourceId: string) => {
        await engine.executeRaw(`INSERT INTO page_projection_jobs (source_incarnation, slug, revision, reason)
          SELECT incarnation, $2, gen_random_uuid(), 'canonical_change' FROM sources WHERE id = $1 ON CONFLICT DO NOTHING`, [sourceId, slug]);
      };
      await engine.executeRaw(`DELETE FROM page_projection_jobs`);
      expect(await engine.hasQueuedProjectionWork()).toBe(false);
      // A row naming no page does not count.
      await queue(`${prefix}absent`, 'default');
      expect(await engine.hasQueuedProjectionWork()).toBe(false);
      await queue(`${prefix}inline`, 'default');
      expect(await engine.hasQueuedProjectionWork()).toBe(true);
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE slug = $1 AND source_id = 'default'`, [`${prefix}inline`]);
      expect(await engine.hasQueuedProjectionWork()).toBe(false);
      await queue(`${prefix}segmented`, 'default');
      expect(await engine.hasQueuedProjectionWork()).toBe(true);
      await engine.executeRaw(`DELETE FROM page_projection_jobs`);
      await queue(`${prefix}elsewhere`, old);
      expect(await engine.hasQueuedProjectionWork()).toBe(true);
      await engine.executeRaw(`UPDATE sources SET archived = true WHERE id = $1`, [old]);
      expect(await engine.hasQueuedProjectionWork()).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [old]);
      await engine.executeRaw(`DELETE FROM pages WHERE slug LIKE 'smoke/hasqueuedprojectionwork/%'`);
      if (parked) {
        await engine.executeRaw(`DELETE FROM page_projection_jobs WHERE slug LIKE 'smoke/hasqueuedprojectionwork/%'`);
        await engine.executeRaw(`INSERT INTO page_projection_jobs SELECT * FROM smoke_hqpw_saved s WHERE NOT EXISTS
          (SELECT 1 FROM page_projection_jobs j WHERE j.source_incarnation = s.source_incarnation AND j.slug = s.slug) AND s.slug NOT LIKE 'smoke/hasqueuedprojectionwork/%'`);
        await engine.executeRaw(`DROP TABLE smoke_hqpw_saved`);
      }
    }
  },
// end smoke: hasQueuedProjectionWork
// smoke: hasSegmentedPage
  hasSegmentedPage: async () => {
    // True for a segmented, undeleted page whatever its source's archive state; inline, deleted and absent pages are false.
    const prefix = 'smoke/hassegmentedpage/';
    const old = 'smoke-hsp-old';
    try {
      await engine.executeRaw(`INSERT INTO sources (id, name, archived) VALUES ($1, $1, true)`, [old]);
      await engine.createSegmentedPageShell(`${prefix}segmented`, { type: 'note', title: 'segmented' } as never, { sourceId: 'default' });
      await engine.createSegmentedPageShell(`${prefix}deleted`, { type: 'note', title: 'deleted' } as never, { sourceId: 'default' });
      await engine.createSegmentedPageShell(`${prefix}archived`, { type: 'note', title: 'archived' } as never, { sourceId: old });
      await engine.putPage(`${prefix}inline`, { type: 'note', title: 'inline', compiled_truth: 'plain body' });
      expect(await engine.hasSegmentedPage('default', `${prefix}segmented`)).toBe(true);
      expect(await engine.hasSegmentedPage(old, `${prefix}archived`)).toBe(true);
      expect(await engine.hasSegmentedPage('default', `${prefix}archived`)).toBe(false);
      expect(await engine.hasSegmentedPage('default', `${prefix}inline`)).toBe(false);
      expect(await engine.hasSegmentedPage('default', `${prefix}absent`)).toBe(false);
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE slug = $1 AND source_id = 'default'`, [`${prefix}deleted`]);
      expect(await engine.hasSegmentedPage('default', `${prefix}deleted`)).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [old]);
      await engine.executeRaw(`DELETE FROM pages WHERE slug LIKE 'smoke/hassegmentedpage/%'`);
    }
  },
// end smoke: hasSegmentedPage
// smoke: hasStaleSegmentChunks
  hasStaleSegmentChunks: async () => {
    // True when a page holds a chunk row the live generation and live occurrence list do not: a row of a dropped occurrence, an older row of a live occurrence, or an occurrence-less row; a row staged above the generation is not stale.
    const prefix = 'smoke/hasstalesegmentchunks/';
    const seed = async (name: string, rows: { occurrence: number | null; generation: number | null }[]) => {
      await engine.putPage(`${prefix}${name}`, { type: 'note', title: name, compiled_truth: 'seed body' });
      const [page] = await engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE slug = $1 AND source_id = 'default'`, [`${prefix}${name}`]);
      await engine.executeRaw(`DELETE FROM content_chunks WHERE page_id = $1`, [page.id]);
      for (const [i, row] of rows.entries()) {
        await engine.executeRaw(`INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source, occurrence_id, local_ordinal, body_generation)
          VALUES ($1, $2, $3, 'compiled_truth', $4, 0, $5)`, [page.id, i, `${name} chunk ${i}`, row.occurrence, row.generation]);
      }
      return Number(page.id);
    };
    try {
      const fresh = await seed('fresh', [{ occurrence: 1, generation: 1 }, { occurrence: 2, generation: 1 }]);
      expect(await engine.hasStaleSegmentChunks(fresh, 1, [1, 2])).toBe(false);
      // Occurrence 2 is no longer live, so its row is stale.
      expect(await engine.hasStaleSegmentChunks(fresh, 1, [1])).toBe(true);
      expect(await engine.hasStaleSegmentChunks(fresh, 1, [])).toBe(true);
      // An older row of a live occurrence is superseded by the row at the generation; a row above the generation is staged, not stale.
      const superseded = await seed('superseded', [{ occurrence: 1, generation: 1 }, { occurrence: 1, generation: 2 }]);
      expect(await engine.hasStaleSegmentChunks(superseded, 2, [1])).toBe(true);
      expect(await engine.hasStaleSegmentChunks(superseded, 1, [1])).toBe(false);
      const single = await seed('single', [{ occurrence: 1, generation: 2 }]);
      expect(await engine.hasStaleSegmentChunks(single, 2, [1])).toBe(false);
      expect(await engine.hasStaleSegmentChunks(single, 1, [1])).toBe(false);
      // A row with no occurrence is stale whatever the live list holds when it has no generation.
      const loose = await seed('loose', [{ occurrence: null, generation: null }]);
      expect(await engine.hasStaleSegmentChunks(loose, 1, [1])).toBe(true);
      expect(await engine.hasStaleSegmentChunks(-1, 1, [])).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE slug LIKE 'smoke/hasstalesegmentchunks/%'`);
    }
  },
// end smoke: hasStaleSegmentChunks
// smoke: insertAccessMemberLink
  insertAccessMemberLink: async () => {
    // Links a (system, external id) to a member, readable back; a duplicate key, a bad system and an unknown member are refused.
    const keys = ['access.restrictions_present', 'access.serves_derived', 'access.serves_since'];
    const saved = await Promise.all(keys.map((k) => engine.getConfig(k)));
    const id = 'smoke-insmlink-alice';
    const code = async (fn: () => Promise<unknown>): Promise<unknown> => {
      try {
        await fn();
        return 'ok';
      } catch (e) {
        return (e as { code?: unknown }).code;
      }
    };
    try {
      await engine.insertAccessMember({ id, displayName: null, email: null, kind: 'person', groups: [], bindTokenId: null });
      await engine.insertAccessMemberLink('smokeins', 'ext-1', id);
      const link = await engine.readAccessMemberLink('smokeins', 'ext-1');
      expect(link?.system).toBe('smokeins');
      expect(link?.external_id).toBe('ext-1');
      expect(link?.member_id).toBe(id);
      expect(link?.created_at).toBeInstanceOf(Date);
      expect(await code(() => engine.insertAccessMemberLink('smokeins', 'ext-1', id))).toBe('23505');
      expect(await code(() => engine.insertAccessMemberLink('Bad System', 'ext-2', id))).toBe('23514');
      expect(await code(() => engine.insertAccessMemberLink('smokeins', 'ext-3', 'smoke-insmlink-nobody'))).toBe('23503');
      expect((await engine.listAccessMemberLinks(id)).length).toBe(1);
    } finally {
      await engine.executeRaw('DELETE FROM access_members WHERE id = $1', [id]);
      for (let i = 0; i < keys.length; i++) {
        if (saved[i] === null) await engine.unsetConfig(keys[i]);
        else await engine.setConfig(keys[i], saved[i] as string);
      }
    }
  },
// end smoke: insertAccessMemberLink
// smoke: installSegmentedVectors
  installSegmentedVectors: async () => {
    // Installs a vector on each live chunk row with the same index, text and recorded input hash, stamping model, input hash and embedded_text_hash; a mismatched text or expected hash installs nothing, and the count returned is the rows updated.
    const prefix = 'smoke/installsegmentedvectors/';
    const column = { name: 'embedding', type: 'vector', dimensions: DIM } as never;
    const vector = (at: number) => Float32Array.from({ length: DIM }, (_, i) => (i === at ? 1 : 0));
    const sha = (text: string) => `sha256(convert_to('${text}', 'UTF8'))`;
    try {
      const page = await engine.putPage(`${prefix}page`, { type: 'note', title: 'page', compiled_truth: 'seed body' });
      const [row] = await engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE slug = $1 AND source_id = 'default'`, [page.slug]);
      const pageId = Number(row.id);
      await engine.executeRaw(`DELETE FROM content_chunks WHERE page_id = $1`, [pageId]);
      await engine.executeRaw(`INSERT INTO page_segment_texts (source_id, sha256, byte_len, line_count, body) VALUES ('default', ${sha('segment text')}, 12, 1, convert_to('segment text', 'UTF8')) ON CONFLICT DO NOTHING`);
      await engine.executeRaw(`UPDATE pages SET body_storage = 'segmented', compiled_truth = NULL, timeline = NULL, body_bytes = 12, body_generation = 1 WHERE id = $1`, [pageId]);
      await engine.executeRaw(`INSERT INTO page_body_manifest (page_id, occurrence_id, gen_from, gen_to, seq, region, source_id, sha256, byte_start, byte_len, line_start, line_count, cut_kind, entry_state, static_proj_bytes, static_proj_lines, hash_state)
        VALUES ($1, 1, 1, NULL, 0, 'truth', 'default', ${sha('segment text')}, 0, 12, 0, 1, 'heading', '{}'::jsonb, 12, 1, '\\x00'::bytea)`, [pageId]);
      for (const [i, hash] of [[0, null], [1, 'old-hash'], [2, null]] as const) {
        await engine.executeRaw(`INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source, occurrence_id, local_ordinal, body_generation, embedding_input_hash)
          VALUES ($1, $2, $3, 'compiled_truth', 1, $2, 1, $4)`, [pageId, i, `chunk ${i}`, hash]);
      }
      const install = (rows: { chunk_index: number; chunk_text: string; at: number; hash: string; expected: string | null }[]) =>
        engine.installSegmentedVectors(pageId, column, 'smoke-model', rows.map(r => ({ chunk_index: r.chunk_index, chunk_text: r.chunk_text, vector: vector(r.at), hash: r.hash, expected: r.expected })));
      // Wrong text, wrong expected hash, and a chunk index that does not exist: nothing is installed.
      expect(await install([
        { chunk_index: 0, chunk_text: 'other text', at: 0, hash: 'h0', expected: null },
        { chunk_index: 1, chunk_text: 'chunk 1', at: 1, hash: 'h1', expected: 'wrong-hash' },
        { chunk_index: 9, chunk_text: 'chunk 9', at: 9, hash: 'h9', expected: null },
      ])).toBe(0);
      expect(await engine.installSegmentedVectors(pageId, column, 'smoke-model', [])).toBe(0);
      expect(await install([
        { chunk_index: 0, chunk_text: 'chunk 0', at: 0, hash: 'h0', expected: null },
        { chunk_index: 1, chunk_text: 'chunk 1', at: 1, hash: 'h1', expected: 'old-hash' },
      ])).toBe(2);
      const rows = await engine.executeRaw<{ chunk_index: number; has_vector: boolean; hash: string | null; model: string | null; embedded: boolean; text_hash_ok: boolean | null }>(
        `SELECT chunk_index, embedding IS NOT NULL AS has_vector, embedding_input_hash AS hash, model, embedded_at IS NOT NULL AS embedded,
            embedded_text_hash = md5(chunk_text) AS text_hash_ok
          FROM content_chunks WHERE page_id = $1 ORDER BY chunk_index`, [pageId]);
      expect(rows).toEqual([
        { chunk_index: 0, has_vector: true, hash: 'h0', model: 'smoke-model', embedded: true, text_hash_ok: true },
        { chunk_index: 1, has_vector: true, hash: 'h1', model: 'smoke-model', embedded: true, text_hash_ok: true },
        { chunk_index: 2, has_vector: false, hash: null, model: expect.anything(), embedded: false, text_hash_ok: null },
      ]);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE slug LIKE 'smoke/installsegmentedvectors/%'`);
      await engine.executeRaw(`DELETE FROM page_segment_texts WHERE source_id = 'default' AND sha256 = ${sha('segment text')} AND NOT EXISTS (SELECT 1 FROM page_body_manifest m WHERE m.source_id = 'default' AND m.sha256 = page_segment_texts.sha256)`);
    }
  },
// end smoke: installSegmentedVectors
// smoke: isDrainClockPast
  isDrainClockPast: async () => {
    // True when the database clock is later than the given timestamp text, false for a future or equal one.
    const [{ now }] = await engine.executeRaw<{ now: string }>(`SELECT now()::text AS now`);
    expect(await engine.isDrainClockPast(new Date(Date.now() - 60_000).toISOString())).toBe(true);
    expect(await engine.isDrainClockPast('2000-01-01 00:00:00+00')).toBe(true);
    expect(await engine.isDrainClockPast(new Date(Date.now() + 3_600_000).toISOString())).toBe(false);
    expect(await engine.isDrainClockPast('2999-01-01 00:00:00+00')).toBe(false);
    // Equal timestamps are false; parse the database instant and move one
    // millisecond back instead of relying on statement scheduling precision.
    expect(await engine.isDrainClockPast(new Date(new Date(now).getTime() - 1).toISOString())).toBe(true);
  },
// end smoke: isDrainClockPast
// smoke: isSharedSkillPackMember
  isSharedSkillPackMember: async () => {
    // True when a path is a file of a live skill head's current revision, or lies under that skill's skills/<name>/ folder; deleted heads, other incarnations and unrelated paths are false.
    const src = 'smoke-isspm-src';
    const revision = '11111111-1111-4111-8111-111111111111';
    const stale = '22222222-2222-4222-8222-222222222222';
    const guarded = ['shared_skill_heads', 'shared_skill_revisions'];
    try {
      // The publication guard refuses raw rows without a persistence protocol 2 brain, so it is switched off for the seeding and back on after.
      for (const table of guarded) await engine.executeRaw(`ALTER TABLE ${table} DISABLE TRIGGER gbrain_skill_publication`);
      await engine.executeRaw(`INSERT INTO sources (id, name, archived) VALUES ($1, $1, true)`, [src]);
      const [{ incarnation }] = await engine.executeRaw<{ incarnation: string }>(`SELECT incarnation::text AS incarnation FROM sources WHERE id = $1`, [src]);
      const other = '33333333-3333-4333-8333-333333333333';
      const skill = async (name: string, rev: string, files: string[], deleted = false) => {
        await engine.executeRaw(`INSERT INTO shared_skill_revisions (source_id, source_incarnation, pack_id, name, revision, metadata, files, deleted, policy_epoch, request_id)
          VALUES ($1, $2::uuid, 'pack', $3, $4::uuid, '{}'::jsonb, $5::jsonb, $6, 'epoch', gen_random_uuid())`,
        [src, incarnation, name, rev, JSON.stringify(files.map(path => ({ path }))), deleted]);
      };
      const head = (name: string, rev: string, deleted = false) => engine.executeRaw(`INSERT INTO shared_skill_heads (source_id, source_incarnation, pack_id, name, revision, metadata, deleted, policy_epoch)
        VALUES ($1, $2::uuid, 'pack', $3, $4::uuid, '{}'::jsonb, $5, 'epoch')`, [src, incarnation, name, rev, deleted]);
      expect(await engine.isSharedSkillPackMember(src, incarnation, ['skills/alpha/SKILL.md'])).toBe(false);
      await skill('alpha', revision, ['docs/alpha-guide.md']);
      await head('alpha', revision);
      expect(await engine.isSharedSkillPackMember(src, incarnation, ['docs/alpha-guide.md'])).toBe(true);
      expect(await engine.isSharedSkillPackMember(src, incarnation, ['unrelated.md', 'docs/alpha-guide.md'])).toBe(true);
      expect(await engine.isSharedSkillPackMember(src, incarnation, ['skills/alpha/anything/else.md'])).toBe(true);
      expect(await engine.isSharedSkillPackMember(src, incarnation, ['skills/alphabet/x.md'])).toBe(false);
      expect(await engine.isSharedSkillPackMember(src, incarnation, ['unrelated.md'])).toBe(false);
      expect(await engine.isSharedSkillPackMember(src, incarnation, [])).toBe(false);
      expect(await engine.isSharedSkillPackMember(src, other, ['docs/alpha-guide.md'])).toBe(false);
      expect(await engine.isSharedSkillPackMember('default', incarnation, ['docs/alpha-guide.md'])).toBe(false);
      // A head names one revision: files of an older revision do not count.
      await skill('beta', stale, ['docs/old-beta.md']);
      await skill('beta', revision, ['docs/new-beta.md']);
      await head('beta', revision);
      expect(await engine.isSharedSkillPackMember(src, incarnation, ['docs/new-beta.md'])).toBe(true);
      expect(await engine.isSharedSkillPackMember(src, incarnation, ['docs/old-beta.md'])).toBe(false);
      // A deleted head covers nothing.
      await skill('gamma', revision, ['docs/gamma.md'], true);
      await head('gamma', revision, true);
      expect(await engine.isSharedSkillPackMember(src, incarnation, ['docs/gamma.md', 'skills/gamma/x.md'])).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM shared_skill_heads WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM shared_skill_revisions WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
      for (const table of guarded) await engine.executeRaw(`ALTER TABLE ${table} ENABLE TRIGGER gbrain_skill_publication`);
    }
  },
// end smoke: isSharedSkillPackMember
// smoke: listAccessMemberLinks
  listAccessMemberLinks: async () => {
    // One member's links (or all) come back ordered by member, system and external id in byte order; an unknown member has none.
    const keys = ['access.restrictions_present', 'access.serves_derived', 'access.serves_since'];
    const saved = await Promise.all(keys.map((k) => engine.getConfig(k)));
    const a = 'smoke-lstmlink-a';
    const b = 'smoke-lstmlink-b';
    try {
      for (const id of [b, a]) {
        await engine.insertAccessMember({ id, displayName: null, email: null, kind: 'person', groups: [], bindTokenId: null });
      }
      await engine.executeRaw(`INSERT INTO access_member_links(system, external_id, member_id) VALUES ('smokelst', 'abc', $1), ('smokelst', 'Zed', $1), ('smokeaaa', 'x', $1), ('smokelst', 'only-b', $2)`, [a, b]);
      const mine = await engine.listAccessMemberLinks(a);
      expect(mine.map((l) => `${l.system}/${l.external_id}`)).toEqual(['smokeaaa/x', 'smokelst/Zed', 'smokelst/abc']);
      expect(mine.every((l) => l.member_id === a && l.created_at instanceof Date)).toBe(true);
      expect((await engine.listAccessMemberLinks(b)).map((l) => l.external_id)).toEqual(['only-b']);
      expect(await engine.listAccessMemberLinks('smoke-lstmlink-nobody')).toEqual([]);
      const all = (await engine.listAccessMemberLinks(null)).filter((l) => l.member_id.startsWith('smoke-lstmlink-'));
      expect(all.map((l) => `${l.member_id}:${l.external_id}`)).toEqual([`${a}:x`, `${a}:Zed`, `${a}:abc`, `${b}:only-b`]);
    } finally {
      await engine.executeRaw('DELETE FROM access_members WHERE id = ANY($1::text[])', [[a, b]]);
      for (let i = 0; i < keys.length; i++) {
        if (saved[i] === null) await engine.unsetConfig(keys[i]);
        else await engine.setConfig(keys[i], saved[i] as string);
      }
    }
  },
// end smoke: listAccessMemberLinks
// smoke: listAttendanceMatches
  listAttendanceMatches: async () => {
    // Returns at most two slugs of live person pages of the source whose slug is listed, whose title equals the name under lower(), or whose frontmatter aliases array holds the name under lower(); other types, deleted pages and other sources never match.
    const prefix = 'smoke/listattendancematches/';
    const old = 'smoke-lam-src';
    try {
      await engine.executeRaw(`INSERT INTO sources (id, name, archived) VALUES ($1, $1, true)`, [old]);
      const put = (slug: string, title: string, over: { type?: string; frontmatter?: Record<string, unknown>; sourceId?: string } = {}) =>
        engine.putPage(`${prefix}${slug}`, { type: (over.type ?? 'person') as never, title, compiled_truth: `about ${title}`, frontmatter: over.frontmatter ?? {} }, { sourceId: over.sourceId ?? 'default' });
      await put('by-title', 'Smoke Ada Lovelace');
      await put('by-alias', 'Someone Else', { frontmatter: { aliases: ['Countess Of Lovelace', 'Ada L'] } });
      await put('by-slug', 'Unrelated Name');
      await put('not-array', 'Not Array', { frontmatter: { aliases: 'Countess Of Lovelace' } });
      await put('wrong-type', 'Smoke Ada Lovelace', { type: 'note' });
      await put('gone', 'Smoke Ada Lovelace');
      await put('elsewhere', 'Smoke Ada Lovelace', { sourceId: old });
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE slug = $1 AND source_id = 'default'`, [`${prefix}gone`]);
      const match = async (name: string, slugs: string[] = [], sourceId = 'default') => (await engine.listAttendanceMatches(sourceId, slugs.map(s => `${prefix}${s}`), name)).map(s => s.slice(prefix.length));
      expect(await match('smoke ADA lovelace')).toEqual(['by-title']);
      expect(await match('countess of LOVELACE')).toEqual(['by-alias']);
      expect(await match('ada l')).toEqual(['by-alias']);
      expect(await match('Nobody At All', ['by-slug'])).toEqual(['by-slug']);
      expect(await match('Nobody At All', ['by-slug', 'wrong-type', 'gone', 'absent'])).toEqual(['by-slug']);
      expect(await match('Nobody At All')).toEqual([]);
      expect(await match('smoke ada lovelace', [], old)).toEqual(['elsewhere']);
      // More than two candidates are cut to two, so the caller sees the name is ambiguous.
      const ambiguous = await match('smoke ada lovelace', ['by-slug', 'by-alias']);
      expect(ambiguous).toHaveLength(2);
      expect(['by-title', 'by-slug', 'by-alias']).toEqual(expect.arrayContaining(ambiguous));
      expect(await engine.listAttendanceMatches('smoke-lam-none', [`${prefix}by-slug`], 'smoke ada lovelace')).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [old]);
      await engine.executeRaw(`DELETE FROM pages WHERE slug LIKE 'smoke/listattendancematches/%'`);
    }
  },
// end smoke: listAttendanceMatches
// smoke: listChunkedOccurrences
  listChunkedOccurrences: async () => {
    // Returns the requested occurrence ids, in request order, that have a chunk row of the page at or below the generation.
    const prefix = 'smoke/listchunkedoccurrences/';
    try {
      const page = await engine.putPage(`${prefix}page`, { type: 'note', title: 'page', compiled_truth: 'seed body' });
      const [row] = await engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE slug = $1 AND source_id = 'default'`, [page.slug]);
      const pageId = Number(row.id);
      await engine.executeRaw(`DELETE FROM content_chunks WHERE page_id = $1`, [pageId]);
      for (const [i, [occurrence, generation]] of ([[10, 1], [20, 1], [30, 3]] as const).entries()) {
        await engine.executeRaw(`INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source, occurrence_id, local_ordinal, body_generation)
          VALUES ($1, $2, $3, 'compiled_truth', $4, 0, $5)`, [pageId, i, `occurrence ${occurrence}`, occurrence, generation]);
      }
      expect(await engine.listChunkedOccurrences(pageId, [30, 20, 10, 99], 3)).toEqual([30, 20, 10]);
      expect(await engine.listChunkedOccurrences(pageId, [30, 20, 10, 99], 1)).toEqual([20, 10]);
      expect(await engine.listChunkedOccurrences(pageId, [30], 2)).toEqual([]);
      expect(await engine.listChunkedOccurrences(pageId, [], 3)).toEqual([]);
      expect(await engine.listChunkedOccurrences(-1, [10], 3)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE slug LIKE 'smoke/listchunkedoccurrences/%'`);
    }
  },
// end smoke: listChunkedOccurrences
// smoke: listCredentialResealHoldRows
  listCredentialResealHoldRows: async () => {
    // Lists, by page id, the credential-reseal-hold records that still apply: page live, still at the held revision, unsealed, the producer equal to the one asked for, optionally within the sources; each row carries the stored hold and whether the page is segmented.
    const producer = 'smoke-lcrhr-producer';
    const src = 'smoke-lcrhr-src';
    const prefix = 'smoke/listcredentialresealholdrows/';
    try {
      await engine.executeRaw(`INSERT INTO sources (id, name, archived) VALUES ($1, $1, true)`, [src]);
      const page = async (slug: string, kind: 'inline' | 'segmented', sourceId = 'default') => {
        if (kind === 'segmented') await engine.createSegmentedPageShell(`${prefix}${slug}`, { type: 'note', title: slug } as never, { sourceId });
        else await engine.putPage(`${prefix}${slug}`, { type: 'note', title: slug, compiled_truth: `body of ${slug}` }, { sourceId });
        const [row] = await engine.executeRaw<{ id: number; revision: string }>(`SELECT id, knowledge_revision::text AS revision FROM pages WHERE slug = $1 AND source_id = $2`, [`${prefix}${slug}`, sourceId]);
        return { id: Number(row.id), revision: row.revision, slug: `${prefix}${slug}`, sourceId };
      };
      const hold = async (p: { id: number; revision: string; slug: string; sourceId: string }, over: { revision?: string; producer?: string } = {}) => {
        const record = { page_id: p.id, source_id: p.sourceId, slug: p.slug, revision: over.revision ?? p.revision, producer: over.producer ?? producer,
          code: 'smoke_failure', message: `failed ${p.slug}`, attempts: 2, at: '2026-01-01T00:00:00.000Z' };
        await engine.executeRaw(`INSERT INTO op_checkpoints (op, fingerprint, completed_keys) VALUES ('credential-reseal-hold', $1, $2::jsonb)`, [String(p.id), JSON.stringify([record])]);
        return record;
      };
      const inline = await page('a-inline', 'inline');
      const segmented = await page('b-segmented', 'segmented');
      const elsewhere = await page('c-elsewhere', 'inline', src);
      const sealed = await page('d-sealed', 'inline');
      const gone = await page('e-gone', 'inline');
      const moved = await page('f-moved', 'inline');
      const otherProducer = await page('g-other-producer', 'inline');
      const inlineHold = await hold(inline);
      const segmentedHold = await hold(segmented);
      const elsewhereHold = await hold(elsewhere);
      await hold(sealed);
      await hold(gone);
      await hold(moved, { revision: '00000000-0000-4000-8000-000000000000' });
      await hold(otherProducer, { producer: 'another-producer' });
      await engine.executeRaw(`UPDATE pages SET text_projection_revision = knowledge_revision WHERE id = $1`, [sealed.id]);
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE id = $1`, [gone.id]);
      expect(await engine.listCredentialResealHoldRows(producer)).toEqual([
        { hold: inlineHold, segmented: false },
        { hold: segmentedHold, segmented: true },
        { hold: elsewhereHold, segmented: false },
      ].sort((a, b) => a.hold.page_id - b.hold.page_id));
      expect(await engine.listCredentialResealHoldRows(producer, [src])).toEqual([{ hold: elsewhereHold, segmented: false }]);
      expect((await engine.listCredentialResealHoldRows(producer, ['default'])).map(row => row.hold.slug)).toEqual([inlineHold.slug, segmentedHold.slug]);
      expect(await engine.listCredentialResealHoldRows(producer, [])).toEqual([]);
      expect((await engine.listCredentialResealHoldRows('another-producer')).map(row => row.hold.page_id)).toEqual([otherProducer.id]);
      expect(await engine.listCredentialResealHoldRows('smoke-lcrhr-unknown')).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = 'credential-reseal-hold' AND completed_keys->0->>'slug' LIKE 'smoke/listcredentialresealholdrows/%'`);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM pages WHERE slug LIKE 'smoke/listcredentialresealholdrows/%'`);
    }
  },
// end smoke: listCredentialResealHoldRows
// smoke: listExactIdentityCandidates
  listExactIdentityCandidates: async () => {
    // Returns live pages in unarchived sources of the named sources and types that match a title, slug basename, alias or email probe, ordered by source then slug and capped by limit; other types, deleted and archived-source pages are left out.
    const src = 'smoke-leic-src';
    const old = 'smoke-leic-old';
    const prefix = 'smoke/listexactidentitycandidates/';
    try {
      await engine.executeRaw(`INSERT INTO sources (id, name, archived) VALUES ($1, $1, false), ($2, $2, true)`, [src, old]);
      const put = (slug: string, title: string, frontmatter: Record<string, unknown> = {}, over: { type?: string; sourceId?: string } = {}) =>
        engine.putPage(`${prefix}${slug}`, { type: (over.type ?? 'person') as never, title, compiled_truth: `about ${title}`, frontmatter }, { sourceId: over.sourceId ?? src });
      await put('smoke-grace-hopper', 'Grace Hopper', { email: 'grace@smoke-leic.example', aliases: ['Amazing Grace'] });
      await put('b-second', 'Second Person', { emails: ['second@smoke-leic.example'] });
      await put('c-titled', 'Grace Hopper');
      await put('d-note', 'Grace Hopper', {}, { type: 'note' });
      await put('e-gone', 'Grace Hopper');
      await put('f-archived', 'Grace Hopper', {}, { sourceId: old });
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE slug = $1 AND source_id = $2`, [`${prefix}e-gone`, src]);
      await engine.executeRaw(`INSERT INTO page_aliases (source_id, slug, alias_norm, alias_text, origin) VALUES ($1, $2, 'amazing grace', 'Amazing Grace', 'frontmatter')`, [src, `${prefix}c-titled`]);
      const probes = { titleKeys: [] as string[], titleRaw: '', basenames: [] as string[], aliasKeys: [] as string[], emails: [] as string[] };
      const read = async (over: Partial<typeof probes>, extra: { sourceIds?: string[]; types?: string[]; limit?: number } = {}) =>
        (await engine.listExactIdentityCandidates({ probes: { ...probes, ...over }, sourceIds: extra.sourceIds ?? [src], types: { types: extra.types ?? ['person'], per_source: [] }, limit: extra.limit ?? 10 }))
          .map(row => `${row.source_id}:${row.slug.slice(prefix.length)}`);
      expect(await read({ titleKeys: ['grace hopper'], titleRaw: 'Grace Hopper' })).toEqual([`${src}:c-titled`, `${src}:smoke-grace-hopper`]);
      expect(await read({ basenames: ['smoke-grace-hopper'] })).toEqual([`${src}:smoke-grace-hopper`]);
      expect(await read({ emails: ['second@smoke-leic.example'] })).toEqual([`${src}:b-second`]);
      expect(await read({ emails: ['grace@smoke-leic.example'] })).toEqual([`${src}:smoke-grace-hopper`]);
      expect(await read({ aliasKeys: ['amazing grace'] })).toEqual([`${src}:c-titled`]);
      expect(await read({ titleKeys: ['grace hopper'], emails: ['second@smoke-leic.example'] })).toEqual([`${src}:b-second`, `${src}:c-titled`, `${src}:smoke-grace-hopper`]);
      expect(await read({ titleKeys: ['grace hopper'], emails: ['second@smoke-leic.example'] }, { limit: 2 })).toEqual([`${src}:b-second`, `${src}:c-titled`]);
      expect(await read({ titleKeys: ['grace hopper'] }, { types: ['note'] })).toEqual([`${src}:d-note`]);
      expect(await read({ titleKeys: ['grace hopper'] }, { types: [] })).toEqual([]);
      expect(await read({ titleKeys: ['grace hopper'] }, { sourceIds: [old] })).toEqual([]);
      expect(await read({ titleKeys: ['grace hopper'] }, { sourceIds: [src, old], types: ['person', 'note'] })).toEqual([`${src}:c-titled`, `${src}:d-note`, `${src}:smoke-grace-hopper`]);
      expect(await read({})).toEqual([]);
      const [row] = await engine.listExactIdentityCandidates({ probes: { ...probes, emails: ['grace@smoke-leic.example'] }, sourceIds: [src], types: { types: ['person'], per_source: [] }, limit: 1 });
      expect(row).toMatchObject({ slug: `${prefix}smoke-grace-hopper`, source_id: src, title: 'Grace Hopper', type: 'person', email: 'grace@smoke-leic.example', aliases: ['Amazing Grace'] });
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [src, old]);
    }
  },
// end smoke: listExactIdentityCandidates
// smoke: listExpiredPageIds
  listExpiredPageIds: async () => {
    // Lists the ids of the tombstones deleted longer ago than the hours window; a live or younger page is left out.
    const slug = (s: string) => `smoke/listexpiredpageids/${s}`;
    const page = (title: string) => ({ type: 'note' as const, title, compiled_truth: `${title} body.` });
    try {
      for (const s of ['old', 'young', 'live']) await engine.putPage(slug(s), page(s));
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() - interval '5 hours' WHERE slug = $1 AND source_id = 'default'`, [slug('old')]);
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE slug = $1 AND source_id = 'default'`, [slug('young')]);
      const idOf = async (s: string) =>
        (await engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE slug = $1 AND source_id = 'default'`, [slug(s)]))[0].id;
      const [oldId, youngId, liveId] = [await idOf('old'), await idOf('young'), await idOf('live')];
      const within1 = await engine.listExpiredPageIds('1');
      expect(within1.includes(oldId)).toBe(true);
      expect(within1.includes(youngId)).toBe(false);
      expect(within1.includes(liveId)).toBe(false);
      expect(within1.every((id) => typeof id === 'number')).toBe(true);
      const within0 = await engine.listExpiredPageIds('0');
      expect(within0.includes(oldId) && within0.includes(youngId)).toBe(true);
      expect((await engine.listExpiredPageIds('100000')).includes(oldId)).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE slug LIKE 'smoke/listexpiredpageids/%'`);
    }
  },
// end smoke: listExpiredPageIds
// smoke: listExpiredPages
  listExpiredPages: async () => {
    // Lists each tombstone past the hours window with its source, slug and whole-microsecond delete time as text.
    const slug = (s: string) => `smoke/listexpiredpages/${s}`;
    const page = (title: string) => ({ type: 'note' as const, title, compiled_truth: `${title} body.` });
    try {
      for (const s of ['old', 'young', 'live']) await engine.putPage(slug(s), page(s));
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() - interval '5 hours' WHERE slug = $1 AND source_id = 'default'`, [slug('old')]);
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE slug = $1 AND source_id = 'default'`, [slug('young')]);
      const mine = <T extends { slug: string }>(rows: T[]) => rows.filter((r) => r.slug.startsWith('smoke/listexpiredpages/'));
      const within1 = mine(await engine.listExpiredPages('1'));
      expect(within1.map((r) => r.slug)).toEqual([slug('old')]);
      const [row] = within1;
      expect(row.source_id).toBe('default');
      expect(typeof row.id).toBe('number');
      expect(row.deleted_us).toMatch(/^\d+$/);
      const stored = await engine.executeRaw<{ us: string }>(
        `SELECT floor(extract(epoch FROM deleted_at)*1000000)::bigint::text AS us FROM pages WHERE id = $1`,
        [row.id],
      );
      expect(row.deleted_us).toBe(stored[0].us);
      expect(mine(await engine.listExpiredPages('0')).map((r) => r.slug).sort()).toEqual([slug('old'), slug('young')]);
      expect(mine(await engine.listExpiredPages('100000'))).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE slug LIKE 'smoke/listexpiredpages/%'`);
    }
  },
// end smoke: listExpiredPages
// smoke: listExpiringOriginPages
  listExpiringOriginPages: async () => {
    // Lists expired soft-deleted atoms by id; a plain note tombstone, a live atom and a younger atom are left out.
    const slug = (s: string) => `smoke/listexpiringoriginpages/${s}`;
    const page = (title: string, type: string) => ({ type, title, compiled_truth: `${title} body.` }) as Parameters<PGLiteEngine['putPage']>[1];
    try {
      await engine.putPage(slug('atom-old'), page('atom-old', 'atom'));
      await engine.putPage(slug('atom-young'), page('atom-young', 'atom'));
      await engine.putPage(slug('atom-live'), page('atom-live', 'atom'));
      await engine.putPage(slug('note-old'), page('note-old', 'note'));
      for (const s of ['atom-old', 'note-old']) {
        await engine.executeRaw(`UPDATE pages SET deleted_at = now() - interval '5 hours' WHERE slug = $1 AND source_id = 'default'`, [slug(s)]);
      }
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE slug = $1 AND source_id = 'default'`, [slug('atom-young')]);
      const mine = <T extends { slug: string }>(rows: T[]) => rows.filter((r) => r.slug.startsWith('smoke/listexpiringoriginpages/'));
      const rows = mine(await engine.listExpiringOriginPages('1'));
      expect(rows.map((r) => r.slug)).toEqual([slug('atom-old')]);
      expect(rows[0].source_id).toBe('default');
      expect(typeof rows[0].id).toBe('number');
      const all = mine(await engine.listExpiringOriginPages('0')).map((r) => r.slug);
      expect(all).toEqual([slug('atom-old'), slug('atom-young')]);
      expect(mine(await engine.listExpiringOriginPages('100000'))).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE slug LIKE 'smoke/listexpiringoriginpages/%'`);
    }
  },
// end smoke: listExpiringOriginPages
// smoke: listExtractionPendingPages
  listExtractionPendingPages: async () => {
    // Lists served pages stamped provenance auto-extracted and status unverified, newest first with id as tie-break, honouring limit and offset; sourceIds win over sourceId, verified, hand-written and unserved pages are left out.
    const src = 'smoke-lepp2-src';
    const other = 'smoke-lepp2-other';
    const prefix = 'smoke/listextractionpendingpages/';
    try {
      await engine.executeRaw(`INSERT INTO sources (id, name, archived) VALUES ($1, $1, false), ($2, $2, false)`, [src, other]);
      const put = async (slug: string, frontmatter: Record<string, unknown>, createdAt: string, sourceId = src, served = true) => {
        await engine.putPage(`${prefix}${slug}`, { type: 'note', title: `Title ${slug}`, compiled_truth: `body of ${slug}`, frontmatter }, { sourceId });
        await engine.executeRaw(`UPDATE pages SET created_at = $3::timestamptz${served ? ', text_projection_revision = knowledge_revision' : ''} WHERE slug = $1 AND source_id = $2`,
          [`${prefix}${slug}`, sourceId, createdAt]);
      };
      const pending = { provenance: 'auto-extracted', status: 'unverified', source: 'meetings/standup' };
      await put('oldest', pending, '2024-01-01T00:00:00Z');
      await put('newest', { ...pending, source: 'meetings/retro' }, '2024-03-01T00:00:00Z');
      await put('middle', pending, '2024-02-01T00:00:00Z');
      await put('verified', { provenance: 'auto-extracted', status: 'verified' }, '2024-02-15T00:00:00Z');
      await put('written', {}, '2024-02-16T00:00:00Z');
      await put('unserved', pending, '2024-02-17T00:00:00Z', src, false);
      await put('elsewhere', pending, '2024-02-18T00:00:00Z', other);
      const slugs = async (opts: { sourceIds?: string[]; sourceId?: string; limit: number; offset: number }) =>
        (await engine.listExtractionPendingPages(opts)).map(r => r.slug.slice(prefix.length));
      expect(await slugs({ sourceId: src, limit: 10, offset: 0 })).toEqual(['newest', 'middle', 'oldest']);
      expect(await slugs({ sourceId: src, limit: 2, offset: 0 })).toEqual(['newest', 'middle']);
      expect(await slugs({ sourceId: src, limit: 2, offset: 2 })).toEqual(['oldest']);
      expect(await slugs({ sourceIds: [src, other], limit: 10, offset: 0 })).toEqual(['newest', 'elsewhere', 'middle', 'oldest']);
      expect(await slugs({ sourceIds: [other], sourceId: src, limit: 10, offset: 0 })).toEqual(['elsewhere']);
      expect(await slugs({ sourceIds: [], sourceId: src, limit: 10, offset: 0 })).toEqual(['newest', 'middle', 'oldest']);
      const [first] = await engine.listExtractionPendingPages({ sourceId: src, limit: 1, offset: 0 });
      expect(first).toMatchObject({ slug: `${prefix}newest`, title: 'Title newest', type: 'note', source_id: src, extracted_from: 'meetings/retro' });
      expect(new Date(first.created_at).toISOString()).toBe('2024-03-01T00:00:00.000Z');
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [src, other]);
    }
  },
// end smoke: listExtractionPendingPages
// smoke: listFactWithdrawalDates
  listFactWithdrawalDates: async () => {
    // The earliest withdrawal per claim row, matched on the claim's fingerprint at its visibility, for the subject or `*`; none for an empty fence.
    const T1 = '2026-03-01T10:00:00.000Z';
    const T2 = '2026-03-05T10:00:00.000Z';
    await engine.insertFactWithdrawal('default', 'private', 'Smoke dates claim A', '*', T2);
    await engine.insertFactWithdrawal('default', 'private', 'Smoke dates claim A', 'smoke/dates-x', T1);
    const claims = [
      { row_num: 3, claim: 'smoke dates claim a', visibility: 'world' },
      { row_num: 1, claim: 'smoke  dates claim a.', visibility: 'private' },
    ];
    const dates = async (subject: string | null) =>
      (await engine.listFactWithdrawalDates('default', claims, subject)).map((r) => ({ row_num: r.row_num, at: r.withdrawn_at.toISOString() }));
    expect(await dates(null)).toEqual([{ row_num: 1, at: T1 }]);
    expect(await dates('smoke/dates-x')).toEqual([{ row_num: 1, at: T1 }]);
    expect(await dates('smoke/dates-other')).toEqual([{ row_num: 1, at: T2 }]);
    expect(await engine.listFactWithdrawalDates('default', [], null)).toEqual([]);
    expect(await engine.listFactWithdrawalDates('no-such-source', claims, null)).toEqual([]);
  },
// end smoke: listFactWithdrawalDates
// smoke: listFileClaimCandidates
  listFileClaimCandidates: async () => {
    // The live pages in the id window, other than the asking page, whose recorded path (POSIX: backslash is a name character) or file: URI names the file, in id order.
    const name = 'smoke-listFileClaimCandidates.md';
    const note = (slug: string, fields: { source_path?: string; source_uri?: string }) =>
      engine.putPage(`smoke/listfileclaimcandidates/${slug}`, { type: 'note', title: slug, compiled_truth: `The body of ${slug}.`, ...fields });
    const self = await note('self', { source_path: `notes/${name}` });
    await note('plain', { source_path: `other/${name}` });
    await note('spaced', { source_path: ` spaced/${name} ` });
    await note('backslash', { source_path: `win\\${name}` });
    await note('uri', { source_uri: `file:///srv/brains/x/uri/${name}` });
    await note('other-name', { source_path: 'notes/something-else.md' });
    await note('gone', { source_path: `gone/${name}` });
    await engine.softDeletePage('smoke/listfileclaimcandidates/gone');
    const [{ id: maxId }] = await engine.executeRaw<{ id: number }>(`SELECT max(id) AS id FROM pages WHERE source_id = 'default'`);
    const window = { sourceId: 'default', pageId: Number(self.id), afterId: 0, maxId: Number(maxId), fileName: name, uriNames: [name], win32: false };
    const posix = await engine.listFileClaimCandidates(window);
    expect(posix.map((r) => r.slug)).toEqual(['smoke/listfileclaimcandidates/plain', 'smoke/listfileclaimcandidates/spaced', 'smoke/listfileclaimcandidates/uri']);
    expect(posix[0]!.source_path).toBe(`other/${name}`);
    expect(posix[2]!.source_uri).toBe(`file:///srv/brains/x/uri/${name}`);
    expect(posix[0]!.id).toBeLessThan(posix[1]!.id);
    const win32 = await engine.listFileClaimCandidates({ ...window, win32: true });
    expect(win32.map((r) => r.slug)).toContain('smoke/listfileclaimcandidates/backslash');
    expect((await engine.listFileClaimCandidates({ ...window, afterId: posix[1]!.id })).map((r) => r.slug)).toEqual(['smoke/listfileclaimcandidates/uri']);
    expect(await engine.listFileClaimCandidates({ ...window, sourceId: 'no-such-source' })).toEqual([]);
  },
// end smoke: listFileClaimCandidates
// smoke: listGlobalPurgeWithdrawals
  listGlobalPurgeWithdrawals: async () => {
    // The source's subject-`*` purges of the asked fingerprints, one per (visibility, fingerprint) in that order; world rows only on request; none for no hashes.
    const [{ h: hash }] = await engine.executeRaw<{ h: string }>(`SELECT gbrain_fact_fingerprint('smoke global purge claim') AS h`);
    const purge = (visibility: string, subject: string, factHash: string) =>
      engine.insertFactPurge({ sourceId: 'default', visibility, subject, factHash, requestId: null, actor: 'smoke', reason: null });
    expect(await purge('world', '*', hash)).toBe(true);
    expect(await purge('private', '*', hash)).toBe(true);
    await purge('world', 'people/smoke-listGlobalPurgeWithdrawals', 'a'.repeat(64));
    const every = await engine.listGlobalPurgeWithdrawals('default', [hash, 'a'.repeat(64)], false);
    expect(every.map((w) => [w.visibility, w.fact_hash, w.purged])).toEqual([['private', hash, true], ['world', hash, true]]);
    expect(Number.isNaN(Date.parse(String(every[0]!.withdrawn_at)))).toBe(false);
    const world = await engine.listGlobalPurgeWithdrawals('default', [hash], true);
    expect(world.map((w) => w.visibility)).toEqual(['world']);
    expect(await engine.listGlobalPurgeWithdrawals('default', [], false)).toEqual([]);
    expect(await engine.listGlobalPurgeWithdrawals('no-such-source', [hash], false)).toEqual([]);
  },
// end smoke: listGlobalPurgeWithdrawals
// smoke: listHandoverPrefixPages
  listHandoverPrefixPages: async () => {
    // The live pages a handover rule prefix covers: the prefix itself, or everything under one ending in '/'; soft-deleted pages and other sources are left out.
    const base = 'smoke/listhandoverprefixpages';
    for (const slug of [`${base}/a`, `${base}/b`, `${base}/gone`, `${base}-sibling/c`]) {
      await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'x', frontmatter: { rule: slug } });
    }
    await engine.softDeletePage(`${base}/gone`);
    const under = await engine.listHandoverPrefixPages('default', `${base}/`);
    expect(under.map((r) => r.slug).sort()).toEqual([`${base}/a`, `${base}/b`]);
    expect(under[0]!.source_id).toBe('default');
    expect(under.find((r) => r.slug === `${base}/a`)!.frontmatter).toEqual({ rule: `${base}/a` });
    expect((await engine.listHandoverPrefixPages('default', `${base}/a`)).map((r) => r.slug)).toEqual([`${base}/a`]);
    expect(await engine.listHandoverPrefixPages('default', base)).toEqual([]);
    expect(await engine.listHandoverPrefixPages('no-such-source', `${base}/`)).toEqual([]);
  },
// end smoke: listHandoverPrefixPages
// smoke: listLabelledOnlyMemberIds
  listLabelledOnlyMemberIds: async () => {
    // Enabled, live members carrying the labelled-only grant are listed by id; plain, disabled and tombstoned members are not.
    const ids = ['smoke-lom-b', 'smoke-lom-a', 'smoke-lom-plain', 'smoke-lom-disabled', 'smoke-lom-tombstoned'];
    try {
      await engine.executeRaw(
        `INSERT INTO access_members (id, display_name, labelled_only, disabled_at, tombstoned_at) VALUES
           ('smoke-lom-b', 'B', true, NULL, NULL), ('smoke-lom-a', 'A', true, NULL, NULL), ('smoke-lom-plain', 'P', false, NULL, NULL),
           ('smoke-lom-disabled', 'D', true, now(), NULL), ('smoke-lom-tombstoned', 'T', true, NULL, now())`,
      );
      const mine = (await engine.listLabelledOnlyMemberIds()).filter((id) => id.startsWith('smoke-lom-'));
      expect(mine).toEqual(['smoke-lom-a', 'smoke-lom-b']);
    } finally {
      await engine.executeRaw(`DELETE FROM access_members WHERE id = ANY($1::text[])`, [ids]);
    }
  },
// end smoke: listLabelledOnlyMemberIds
// smoke: listLiveEmbedSegments
  listLiveEmbedSegments: async () => {
    // The page's published, unstaged segment occurrences come back newest sequence first with their text hash and entry state; retired, not-yet-published and staged rows do not.
    const slug = 'smoke/listliveembedsegments/page';
    const page = await engine.putPage(slug, { type: 'note', title: 'segmented', compiled_truth: 'x' });
    const pageId = Number(page.id);
    const texts = ['smoke-les-a', 'smoke-les-b', 'smoke-les-c', 'smoke-les-d', 'smoke-les-e'];
    const sha = `decode(md5($1) || md5($1 || '!'), 'hex')`;
    try {
      await engine.executeRaw(`UPDATE pages SET body_generation = 2 WHERE id = $1`, [pageId]);
      const segment = async (occurrence: number, text: string, genFrom: number, genTo: number | null, seq: number, staged: boolean) => {
        await engine.executeRaw(
          `INSERT INTO page_segment_texts (source_id, sha256, byte_len, line_count, body) VALUES ('default', ${sha}, 5, 1, convert_to($1, 'UTF8')) ON CONFLICT DO NOTHING`,
          [text],
        );
        await engine.executeRaw(
          `INSERT INTO page_body_manifest (page_id, occurrence_id, gen_from, gen_to, seq, region, source_id, sha256, byte_start, byte_len, line_start, line_count, cut_kind, entry_state, static_proj_bytes, static_proj_lines, hash_state, staging_id)
           VALUES ($2, $3, $4, $5, $6, 'truth', 'default', ${sha}, 0, 5, 0, 1, 'heading', '{"fence":null,"depth":0,"heading":["Intro"]}'::jsonb, 5, 1, decode(md5($1), 'hex'), $7::uuid)`,
          [text, pageId, occurrence, genFrom, genTo, seq, staged ? '00000000-0000-4000-8000-0000000b0301' : null],
        );
      };
      await segment(1, texts[0]!, 1, 2, 0, false); // retired at generation 2
      await segment(2, texts[1]!, 1, null, 1, false); // live
      await segment(3, texts[2]!, 2, null, 2, false); // live, newest
      await segment(4, texts[3]!, 3, null, 3, false); // published after the page's generation
      await segment(5, texts[4]!, 2, null, 4, true); // staged, not published
      const rows = await engine.listLiveEmbedSegments(pageId);
      expect(rows.map((r) => Number(r.occurrence_id))).toEqual([3, 2]);
      const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
      const expected = await engine.executeRaw<{ h: string }>(`SELECT encode(${sha}, 'hex') AS h`, [texts[2]]);
      expect(hex(new Uint8Array(rows[0]!.sha256))).toBe(expected[0]!.h);
      expect(rows[0]!.entry_state).toEqual({ fence: null, depth: 0, heading: ['Intro'] });
      expect(await engine.listLiveEmbedSegments(2_000_000_000)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM page_body_manifest WHERE page_id = $1`, [pageId]);
      for (const text of texts) await engine.executeRaw(`DELETE FROM page_segment_texts WHERE source_id = 'default' AND sha256 = ${sha}`, [text]);
      await engine.executeRaw(`UPDATE pages SET body_generation = 0 WHERE id = $1`, [pageId]);
    }
  },
// end smoke: listLiveEmbedSegments
// smoke: listManagedPurgeCandidates
  listManagedPurgeCandidates: async () => {
    // Expired tombstones of active sources come back oldest first with their cutoff and microsecond delete time; a held id is left out, and a parked origin appears only when released.
    const source = 'smoke-managed-purge-isolated';
    const base = 'smoke/listmanagedpurgecandidates';
    const ids: Record<string, number> = {};
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [source]);
    for (const name of ['live', 'gone', 'parked', 'held']) {
      ids[name] = Number((await engine.putPage(`${base}/${name}`, { type: 'note', title: name, compiled_truth: 'x' }, { sourceId: source })).id);
    }
    for (const [name, deletedAt] of [['gone', '2000-01-01T00:00:00Z'], ['parked', '2000-01-02T00:00:00Z'], ['held', '2000-01-03T00:00:00Z']] as const) {
      await engine.executeRaw(`UPDATE pages SET deleted_at = $2::timestamptz WHERE id = $1`, [ids[name]!, deletedAt]);
    }
    await engine.executeRaw(`INSERT INTO op_checkpoints (op, fingerprint) VALUES ('derived-origin-park', $1)`, [String(ids.parked)]);
    try {
      const mine = async (release: number[], hold: number[]) =>
        (await engine.listManagedPurgeCandidates('0', release, hold)).filter((r) => r.slug.startsWith(`${base}/`));
      const plain = await mine([], []);
      expect(plain.map((r) => r.slug)).toEqual([`${base}/gone`, `${base}/held`]);
      expect(Number(plain[0]!.id)).toBe(ids.gone!);
      expect(plain[0]!.source_id).toBe(source);
      expect(plain[0]!.deleted_us).toMatch(/^\d+$/);
      expect(Number.isNaN(Date.parse(plain[0]!.cutoff))).toBe(false);
      expect((await mine([], [ids.held!])).map((r) => r.slug)).toEqual([`${base}/gone`]);
      expect((await mine([ids.parked!], [])).map((r) => r.slug)).toEqual([`${base}/gone`, `${base}/parked`, `${base}/held`]);
      expect(await engine.listManagedPurgeCandidates('1000000', [], [])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = 'derived-origin-park' AND fingerprint = $1`, [String(ids.parked)]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [source]);
    }
  },
// end smoke: listManagedPurgeCandidates
// smoke: listMarkdownPageSlugs
  listMarkdownPageSlugs: async () => {
    // The source's markdown page slugs, soft-deleted pages included, in byte order; another source answers none.
    const base = 'smoke/listmarkdownpageslugs';
    for (const slug of ['b', 'a/b', 'a-b', 'a']) await engine.putPage(`${base}/${slug}`, { type: 'note', title: slug, compiled_truth: 'x' });
    await engine.softDeletePage(`${base}/a-b`);
    const mine = (await engine.listMarkdownPageSlugs('default')).filter((s) => s.startsWith(`${base}/`));
    expect(mine).toEqual([`${base}/a`, `${base}/a-b`, `${base}/a/b`, `${base}/b`]);
    expect(await engine.listMarkdownPageSlugs('no-such-source')).toEqual([]);
  },
// end smoke: listMarkdownPageSlugs
// smoke: listOnboardingSources
  listOnboardingSources: async () => {
    // Active sources come back by id in byte order with their path, incarnation and configured kind; an archived source is left out and a named id narrows to it.
    const ids = ['smoke-los-ab', 'smoke-los-a-c', 'smoke-los-archived'];
    try {
      await engine.executeRaw(
        `INSERT INTO sources (id, name, local_path, config, archived) VALUES
           ('smoke-los-ab', 'smoke-los-ab', '/smoke/los/ab', '{"kind":"git"}'::jsonb, false),
           ('smoke-los-a-c', 'smoke-los-a-c', NULL, '{}'::jsonb, false),
           ('smoke-los-archived', 'smoke-los-archived', '/smoke/los/old', '{}'::jsonb, true)`,
      );
      const mine = (await engine.listOnboardingSources(null)).filter((r) => r.id.startsWith('smoke-los-'));
      expect(mine.map((r) => r.id)).toEqual(['smoke-los-a-c', 'smoke-los-ab']);
      const [inc] = await engine.executeRaw<{ inc: string }>(`SELECT incarnation::text AS inc FROM sources WHERE id = 'smoke-los-ab'`);
      expect(mine[1]).toEqual({ id: 'smoke-los-ab', local_path: '/smoke/los/ab', incarnation: inc!.inc, kind: 'git' });
      expect(mine[0]!.local_path).toBeNull();
      expect(mine[0]!.kind).toBeNull();
      expect((await engine.listOnboardingSources('smoke-los-ab')).map((r) => r.id)).toEqual(['smoke-los-ab']);
      expect(await engine.listOnboardingSources('smoke-los-archived')).toEqual([]);
      expect((await engine.listOnboardingSources(null)).map((r) => r.id)).toContain('default');
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = ANY($1::text[])`, [ids]);
    }
  },
// end smoke: listOnboardingSources
// smoke: listOwedExpiredPages
  listOwedExpiredPages: async () => {
    // Of the asked pages, the tombstones expired past the retention hours that no origin park holds come back oldest first with id, source, slug and delete time; live, young and parked ones do not.
    const base = 'smoke/listowedexpiredpages';
    const put = async (slug: string) => Number((await engine.putPage(`${base}/${slug}`, { type: 'note', title: slug, compiled_truth: 'x' })).id);
    const first = await put('first');
    const second = await put('second');
    const parked = await put('parked');
    const live = await put('live');
    await engine.softDeletePage(`${base}/first`);
    await new Promise((resolve) => setTimeout(resolve, 15));
    await engine.softDeletePage(`${base}/second`);
    await engine.softDeletePage(`${base}/parked`);
    try {
      await engine.executeRaw(`INSERT INTO op_checkpoints (op, fingerprint, completed_keys) VALUES ('derived-origin-park', $1, '[{}]'::jsonb)`, [String(parked)]);
      const rows = await engine.listOwedExpiredPages([live, parked, second, first], '0');
      expect(rows.map((r) => [Number(r.id), r.source_id, r.slug])).toEqual([[first, 'default', `${base}/first`], [second, 'default', `${base}/second`]]);
      const [stamp] = await engine.executeRaw<{ us: string }>(`SELECT floor(extract(epoch FROM deleted_at)*1000000)::bigint::text AS us FROM pages WHERE id = $1`, [first]);
      expect(rows[0]!.deleted_us).toBe(stamp!.us);
      expect(await engine.listOwedExpiredPages([first, second], '100000')).toEqual([]);
      expect(await engine.listOwedExpiredPages([], '0')).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = 'derived-origin-park' AND fingerprint = $1`, [String(parked)]);
    }
  },
// end smoke: listOwedExpiredPages
// smoke: listOwedPurgeRecords
  listOwedPurgeRecords: async () => {
    // Owed-purge records of the op come back by fingerprint only while their page is still the tombstone they recorded; a restored page or another op's record is not listed.
    const op = 'smoke-listOwedPurgeRecords';
    const base = 'smoke/listowedpurgerecords';
    const put = async (slug: string) => Number((await engine.putPage(`${base}/${slug}`, { type: 'note', title: slug, compiled_truth: 'x' })).id);
    const kept = await put('kept');
    const back = await put('back');
    await engine.softDeletePage(`${base}/kept`);
    await engine.softDeletePage(`${base}/back`);
    const record = (pageId: number, recordOp: string, requestId: string) => engine.executeRaw(
      `INSERT INTO op_checkpoints (op, fingerprint, completed_keys)
       SELECT $1, p.id::text, jsonb_build_array(jsonb_build_object('source_id', p.source_id, 'page_id', p.id, 'deleted_us', floor(extract(epoch FROM p.deleted_at)*1000000)::bigint::text, 'request_id', $3::text))
       FROM pages p WHERE p.id = $2`,
      [recordOp, pageId, requestId],
    );
    try {
      await record(kept, op, 'req-kept');
      await record(back, op, 'req-back');
      await record(kept, `${op}-other`, 'req-other');
      const before = await engine.listOwedPurgeRecords(op);
      expect(before.length).toBe(2);
      await engine.restorePage(`${base}/back`);
      const rows = await engine.listOwedPurgeRecords(op);
      expect(rows.length).toBe(1);
      const owed = typeof rows[0]!.owed === 'string' ? JSON.parse(rows[0]!.owed) as Record<string, unknown> : rows[0]!.owed;
      expect({ source_id: owed.source_id, page_id: Number(owed.page_id), request_id: owed.request_id }).toEqual({ source_id: 'default', page_id: kept, request_id: 'req-kept' });
      expect(await engine.listOwedPurgeRecords('smoke-listOwedPurgeRecords-none')).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = ANY($1::text[])`, [[op, `${op}-other`]]);
    }
  },
// end smoke: listOwedPurgeRecords
// smoke: listPageLinkStreams
  listPageLinkStreams: async () => {
    // Every link to or from the page names its stream slug (the origin page's when it has one), once each and sorted; a link that does not touch the page is not named.
    const base = 'smoke/listpagelinkstreams';
    const put = async (slug: string) => Number((await engine.putPage(`${base}/${slug}`, { type: 'note', title: slug, compiled_truth: 'x' })).id);
    const target = await put('target');
    await put('other');
    await put('third');
    await put('aside');
    await engine.addLink(`${base}/target`, `${base}/other`, 'outbound', 'mentions');
    await engine.addLink(`${base}/other`, `${base}/target`, 'inbound', 'mentions');
    await engine.addLink(`${base}/aside`, `${base}/target`, 'recorded elsewhere', 'mentions', 'frontmatter', `${base}/third`, 'related');
    await engine.addLink(`${base}/aside`, `${base}/other`, 'not about the target', 'mentions');
    expect(await engine.listPageLinkStreams('default', target)).toEqual([`${base}/other`, `${base}/target`, `${base}/third`]);
    expect(await engine.listPageLinkStreams('no-such-source', target)).toEqual([]);
    expect(await engine.listPageLinkStreams('default', 2_000_000_000)).toEqual([]);
  },
// end smoke: listPageLinkStreams
// smoke: listProjectionDrainPreview
  listProjectionDrainPreview: async () => {
    // Queued projection rows of live, inline pages come back oldest first with source, slug, kind, reason and time, pages answered from their pre-upgrade index after the rest; deleted pages and rows with no page are left out, and a zero limit gives nothing.
    const base = 'smoke/listprojectiondrainpreview';
    const slugs = ['a-first', 'b-served', 'c-later', 'd-deleted', 'e-nopage'];
    const put = (slug: string) => engine.putPage(`${base}/${slug}`, { type: 'note', title: slug, compiled_truth: 'x' });
    await put('a-first');
    await put('b-served');
    await put('c-later');
    await put('d-deleted');
    await engine.softDeletePage(`${base}/d-deleted`);
    const job = (slug: string, reason: string, at: string) => engine.executeRaw(
      `INSERT INTO page_projection_jobs (source_incarnation, slug, revision, reason, updated_at)
       SELECT incarnation, $1, gen_random_uuid(), $2, $3::timestamptz FROM sources WHERE id = 'default'
       ON CONFLICT (source_incarnation, slug) DO UPDATE SET reason = EXCLUDED.reason, updated_at = EXCLUDED.updated_at`,
      [`${base}/${slug}`, reason, at],
    );
    try {
      await job('a-first', 'smoke-a', '1991-01-01T00:00:00Z');
      await job('b-served', 'smoke-b', '1991-01-02T00:00:00Z');
      await job('c-later', 'smoke-c', '1991-01-03T00:00:00Z');
      await job('d-deleted', 'smoke-d', '1991-01-04T00:00:00Z');
      await job('e-nopage', 'smoke-e', '1991-01-05T00:00:00Z');
      await engine.executeRaw(`UPDATE pages SET text_projection_revision = '00000000-0000-0000-0000-000000000153' WHERE source_id = 'default' AND slug = $1`, [`${base}/b-served`]);
      const rows = (await engine.listProjectionDrainPreview(100_000)).filter((r) => r.slug.startsWith(`${base}/`));
      expect(rows.map((r) => [r.slug, r.source_id, r.page_kind, r.reason])).toEqual([
        [`${base}/a-first`, 'default', 'markdown', 'smoke-a'],
        [`${base}/c-later`, 'default', 'markdown', 'smoke-c'],
        [`${base}/b-served`, 'default', 'markdown', 'smoke-b'],
      ]);
      expect(rows[0]!.updated_at.startsWith('1991-01-01')).toBe(true);
      expect(await engine.listProjectionDrainPreview(0)).toEqual([]);
      expect((await engine.listProjectionDrainPreview(1)).length).toBeLessThanOrEqual(1);
    } finally {
      await engine.executeRaw(`DELETE FROM page_projection_jobs WHERE slug = ANY($1::text[])`, [slugs.map((s) => `${base}/${s}`)]);
    }
  },
// end smoke: listProjectionDrainPreview
// smoke: listPurgeClaimFacts
  listPurgeClaimFacts: async () => {
    // The page's facts, filed on it or extracted from it, come back by id with their text and source, outcome markers included for the caller to drop; another page's and another source's facts do not.
    const base = 'smoke/listpurgeclaimfacts';
    const slug = `${base}/page`;
    await engine.putPage(slug, { type: 'note', title: 'claims', compiled_truth: 'x' });
    let row = 0;
    const fact = (text: string, extra: Record<string, unknown> = {}) => ({
      fact: text, kind: 'fact', visibility: 'world', source: 'fence', embedding: null, entity_slug: null, row_num: ++row, source_markdown_slug: slug, ...extra,
    });
    const { ids } = await engine.insertFacts([
      fact('smoke purge claim filed'),
      fact('EXTRACTION_COMPLETE', { source: 'cli:extract-conversation-facts:terminal:v2' }),
      fact('smoke purge claim elsewhere', { source_markdown_slug: `${base}/elsewhere` }),
    ] as never, { source_id: 'default' });
    const extracted = await engine.insertFact({ fact: 'smoke purge claim extracted', entity_slug: null, visibility: 'world', source: 'mcp:put_page', embedding: null, context: `${slug} — first paragraph` } as never, { source_id: 'default' });
    const rows = await engine.listPurgeClaimFacts('default', slug);
    expect(rows).toEqual([
      { id: Number(ids[0]), fact: 'smoke purge claim filed', source: 'fence' },
      { id: Number(ids[1]), fact: 'EXTRACTION_COMPLETE', source: 'cli:extract-conversation-facts:terminal:v2' },
      { id: Number(extracted.id), fact: 'smoke purge claim extracted', source: 'mcp:put_page' },
    ]);
    expect(await engine.listPurgeClaimFacts('no-such-source', slug)).toEqual([]);
  },
// end smoke: listPurgeClaimFacts
// smoke: listPurgeClaimTakes
  listPurgeClaimTakes: async () => {
    // The page's takes come back by id with their claim; another page's takes and an unknown page give nothing more.
    const base = 'smoke/listpurgeclaimtakes';
    const page = Number((await engine.putPage(`${base}/page`, { type: 'note', title: 'takes', compiled_truth: 'x' })).id);
    const other = Number((await engine.putPage(`${base}/other`, { type: 'note', title: 'other', compiled_truth: 'x' })).id);
    await engine.addTakesBatch([
      { page_id: page, row_num: 1, claim: 'smoke take first', kind: 'take', holder: 'people/alice', weight: 0.5 },
      { page_id: page, row_num: 2, claim: 'smoke take second', kind: 'take', holder: 'people/bob', weight: 0.6 },
      { page_id: other, row_num: 1, claim: 'smoke take other', kind: 'take', holder: 'people/alice', weight: 0.5 },
    ]);
    const rows = await engine.listPurgeClaimTakes(page);
    expect(rows.map((r) => r.claim)).toEqual(['smoke take first', 'smoke take second']);
    expect(rows[0]!.id).toBeLessThan(rows[1]!.id);
    expect((await engine.listPurgeClaimTakes(other)).map((r) => r.claim)).toEqual(['smoke take other']);
    expect(await engine.listPurgeClaimTakes(2_000_000_000)).toEqual([]);
  },
// end smoke: listPurgeClaimTakes
// smoke: listPurgeParks
  listPurgeParks: async () => {
    // Purge-failure records of the op come back by fingerprint in byte order with their park only while the recorded tombstone still exists; a restored page and another op's record are not listed.
    const op = 'smoke-listPurgeParks';
    const base = 'smoke/listpurgeparks';
    const put = async (slug: string) => engine.putPage(`${base}/${slug}`, { type: 'note', title: slug, compiled_truth: 'x' });
    await put('kept');
    await put('back');
    await engine.softDeletePage(`${base}/kept`);
    await engine.softDeletePage(`${base}/back`);
    const park = (recordOp: string, fingerprint: string, slug: string) => engine.executeRaw(
      `INSERT INTO op_checkpoints (op, fingerprint, completed_keys)
       SELECT $1, $2, jsonb_build_array(jsonb_build_object('source_id', p.source_id, 'slug', p.slug, 'deleted_us', floor(extract(epoch FROM p.deleted_at)*1000000)::bigint::text,
         'failures', 2, 'code', 'smoke_code', 'reason', 'smoke reason'))
       FROM pages p WHERE p.source_id = 'default' AND p.slug = $3`,
      [recordOp, fingerprint, `${base}/${slug}`],
    );
    try {
      await park(op, 'smoke-park-b', 'kept');
      await park(op, 'smoke-park-a', 'back');
      await park(`${op}-other`, 'smoke-park-c', 'kept');
      expect((await engine.listPurgeParks(op)).map((r) => r.fingerprint)).toEqual(['smoke-park-a', 'smoke-park-b']);
      await engine.restorePage(`${base}/back`);
      const rows = await engine.listPurgeParks(op);
      expect(rows.map((r) => r.fingerprint)).toEqual(['smoke-park-b']);
      expect(rows[0]!.park).toMatchObject({ source_id: 'default', slug: `${base}/kept`, failures: 2, code: 'smoke_code', reason: 'smoke reason' });
      expect(await engine.listPurgeParks('smoke-listPurgeParks-none')).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = ANY($1::text[])`, [[op, `${op}-other`]]);
    }
  },
// end smoke: listPurgeParks
// smoke: listPurgeTombstones
  listPurgeTombstones: async () => {
    // The source's fact tombstones come back in byte order of visibility, subject and hash with their request, actor and reason, and its take tombstones of subject and claim hash with their request; another source has none of them.
    const request = '00000000-0000-4000-8000-0000000b0401';
    const subject = 'smoke-lpt-subject';
    try {
      await engine.insertFactPurge({ sourceId: 'default', visibility: 'world', subject, factHash: 'smoke-lpt-hash-b', requestId: request, actor: 'smoke-actor', reason: 'smoke reason' });
      await engine.insertFactPurge({ sourceId: 'default', visibility: 'private', subject, factHash: 'smoke-lpt-hash-z', requestId: request, actor: 'smoke-actor', reason: 'smoke reason' });
      await engine.insertFactPurge({ sourceId: 'default', visibility: 'world', subject, factHash: 'smoke-lpt-hash-a', requestId: request, actor: 'smoke-actor', reason: 'smoke reason' });
      await engine.insertTakePurge({ sourceId: 'default', subject, claimHash: 'smoke-lpt-claim-b', requestId: request });
      await engine.insertTakePurge({ sourceId: 'default', subject, claimHash: 'smoke-lpt-claim-a', requestId: request });
      const { facts, takes } = await engine.listPurgeTombstones('default');
      expect(facts.filter((f) => f.subject === subject).map((f) => [f.visibility, f.fact_hash, f.request_id, f.actor, f.reason])).toEqual([
        ['private', 'smoke-lpt-hash-z', request, 'smoke-actor', 'smoke reason'],
        ['world', 'smoke-lpt-hash-a', request, 'smoke-actor', 'smoke reason'],
        ['world', 'smoke-lpt-hash-b', request, 'smoke-actor', 'smoke reason'],
      ]);
      expect(takes.filter((t) => t.subject === subject).map((t) => [t.claim_hash, t.request_id])).toEqual([['smoke-lpt-claim-a', request], ['smoke-lpt-claim-b', request]]);
      expect(await engine.listPurgeTombstones('no-such-source')).toEqual({ facts: [], takes: [] });
    } finally {
      await engine.executeRaw(`DELETE FROM fact_purges WHERE source_id = 'default' AND subject = $1`, [subject]);
      await engine.executeRaw(`DELETE FROM take_purges WHERE source_id = 'default' AND subject = $1`, [subject]);
    }
  },
// end smoke: listPurgeTombstones
// smoke: listQueuedPageProjections
  listQueuedPageProjections: async () => {
    // Queue rows of the asked live pages come back in walk order with source, incarnation, revision, kind and time text, narrowed by cooldown, cutoff, reason, cursor and served state, and capped by the limit; a deleted page and a row with no page are left out.
    const base = 'smoke/listqueuedpageprojections';
    const slugs = ['a-first', 'b-failed', 'c-served', 'd-deleted', 'e-nopage'];
    const put = (slug: string) => engine.putPage(`${base}/${slug}`, { type: 'note', title: slug, compiled_truth: 'x' });
    for (const slug of slugs.slice(0, 4)) await put(slug);
    await engine.softDeletePage(`${base}/d-deleted`);
    const job = (slug: string, reason: string, at: string) => engine.executeRaw(
      `INSERT INTO page_projection_jobs (source_incarnation, slug, revision, reason, updated_at)
       SELECT incarnation, $1, gen_random_uuid(), $2, $3::timestamptz FROM sources WHERE id = 'default'
       ON CONFLICT (source_incarnation, slug) DO UPDATE SET reason = EXCLUDED.reason, updated_at = EXCLUDED.updated_at`,
      [`${base}/${slug}`, reason, at],
    );
    try {
      await job('a-first', 'smoke-a', '1992-01-01T00:00:00Z');
      await job('c-served', 'smoke-c', '1992-01-03T00:00:00Z');
      await job('b-failed', 'rebuild_failed', new Date().toISOString());
      await job('d-deleted', 'smoke-d', '1992-01-04T00:00:00Z');
      await job('e-nopage', 'smoke-e', '1992-01-05T00:00:00Z');
      await engine.executeRaw(`UPDATE pages SET text_projection_revision = '00000000-0000-0000-0000-000000000153' WHERE source_id = 'default' AND slug = $1`, [`${base}/c-served`]);
      const pages = { sourceId: 'default', slugs: slugs.map((s) => `${base}/${s}`) };
      const names = (rows: Array<{ slug: string }>) => rows.map((r) => r.slug.slice(base.length + 1));
      const all = await engine.listQueuedPageProjections({ limit: 10, pages });
      expect(names(all)).toEqual(['a-first', 'c-served', 'b-failed']);
      expect(all[0]).toMatchObject({ source_id: 'default', page_kind: 'markdown' });
      expect(all[0]!.updated_at!.startsWith('1992-01-01')).toBe(true);
      const [{ inc }] = await engine.executeRaw<{ inc: string }>(`SELECT incarnation::text AS inc FROM sources WHERE id = 'default'`);
      expect(all[0]!.source_incarnation).toBe(inc);
      expect(names(await engine.listQueuedPageProjections({ limit: 1, pages }))).toEqual(['a-first']);
      expect(names(await engine.listQueuedPageProjections({ limit: 10, pages, retryCooldown: true }))).toEqual(['a-first', 'c-served']);
      expect(names(await engine.listQueuedPageProjections({ limit: 10, pages, notAfter: '1992-06-01T00:00:00Z' }))).toEqual(['a-first', 'c-served']);
      expect(names(await engine.listQueuedPageProjections({ limit: 10, pages, reasons: ['smoke-c'] }))).toEqual(['c-served']);
      expect(names(await engine.listQueuedPageProjections({ limit: 10, pages, after: { updated_at: all[0]!.updated_at!, source_incarnation: inc, slug: all[0]!.slug } }))).toEqual(['c-served', 'b-failed']);
      expect(names(await engine.listQueuedPageProjections({ limit: 10, pages, served: 'answering' }))).toEqual(['c-served']);
      expect(names(await engine.listQueuedPageProjections({ limit: 10, pages, served: 'waiting' }))).toEqual(['a-first', 'b-failed']);
      expect(await engine.listQueuedPageProjections({ limit: 10, pages: { sourceId: 'no-such-source', slugs: pages.slugs } })).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM page_projection_jobs WHERE slug = ANY($1::text[])`, [slugs.map((s) => `${base}/${s}`)]);
    }
  },
// end smoke: listQueuedPageProjections
// smoke: listQueuedPagePurges
  listQueuedPagePurges: async () => {
    // The source's queued delete_page purge requests after a sequence come back by sequence with the id of the page at their slug (null when none), up to the limit; non-purge, non-queued and other-source requests are left out.
    const base = 'smoke/listqueuedpagepurges';
    const page = Number((await engine.putPage(`${base}/exists`, { type: 'note', title: 'exists', compiled_truth: 'x' })).id);
    const ids: string[] = [];
    const request = async (n: number, slug: string, intent: Record<string, unknown>, state = 'queued', operation = 'delete_page') => {
      const requestId = `00000000-0000-4000-8000-0000000b04${10 + n}`;
      ids.push(requestId);
      const [row] = await engine.executeRaw<{ id: string; sequence: string }>(
        `INSERT INTO persistence_requests (principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent, intent_bytes, terminal_reservation, state)
         VALUES ('local_cli', 'smoke', $1::uuid, $2, 'default', (SELECT incarnation FROM sources WHERE id = 'default'), $3, 'd', '{}'::jsonb, $4::text::jsonb, 0, 0, $5) RETURNING id::text AS id, sequence::text AS sequence`,
        [requestId, operation, slug, JSON.stringify(intent), state],
      );
      return row!;
    };
    try {
      const first = await request(1, `${base}/exists`, { purge: true });
      const second = await request(2, `${base}/missing`, { purge: true });
      await request(3, `${base}/exists`, { purge: false });
      await request(4, `${base}/exists`, { purge: true }, 'committed');
      await request(5, `${base}/exists`, { purge: true }, 'queued', 'put_page');
      const rows = await engine.listQueuedPagePurges('default', '0', 100);
      const mine = rows.filter((r) => r.slug.startsWith(`${base}/`));
      expect(mine).toEqual([{ id: first.id, slug: `${base}/exists`, page_id: page }, { id: second.id, slug: `${base}/missing`, page_id: null }]);
      expect((await engine.listQueuedPagePurges('default', first.sequence, 100)).filter((r) => r.slug.startsWith(`${base}/`)).map((r) => r.id)).toEqual([second.id]);
      expect(await engine.listQueuedPagePurges('default', '0', 0)).toEqual([]);
      expect(await engine.listQueuedPagePurges('no-such-source', '0', 100)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_requests WHERE request_id = ANY($1::uuid[])`, [ids]);
    }
  },
// end smoke: listQueuedPagePurges
// smoke: listRederiveHeldConceptIds
  listRederiveHeldConceptIds: async () => {
    // A concept tombstone whose re-derive mark is open at its delete is listed; an unmarked concept, a marked note, a marked live concept and a mark made before the delete are not.
    const base = 'smoke/listrederiveheldconceptids';
    const put = async (slug: string, type: string) => Number((await engine.putPage(`${base}/${slug}`, { type: type as never, title: slug, compiled_truth: 'x' })).id);
    const held = await put('held', 'concept');
    const unmarked = await put('unmarked', 'concept');
    const note = await put('note', 'note');
    const live = await put('live', 'concept');
    const early = await put('early', 'concept');
    const ids = [held, unmarked, note, live, early].map(String);
    try {
      await engine.softDeletePage(`${base}/early`);
      await engine.executeRaw(`INSERT INTO needs_rederive(derived_table, derived_id, source_id, reason, marked_at) VALUES ('pages', $1, 'default', 'input_purged', now() - interval '1 hour')`, [String(early)]);
      for (const slug of ['held', 'unmarked', 'note']) await engine.softDeletePage(`${base}/${slug}`);
      await engine.executeRaw(`INSERT INTO needs_rederive(derived_table, derived_id, source_id, reason, marked_at)
        SELECT 'pages', id::text, source_id, 'input_purged', deleted_at FROM pages WHERE id = ANY($1::int[])`, [[held, note]]);
      await engine.executeRaw(`INSERT INTO needs_rederive(derived_table, derived_id, source_id, reason) VALUES ('pages', $1, 'default', 'input_purged')`, [String(live)]);
      const mine = (await engine.listRederiveHeldConceptIds()).filter((id) => ids.includes(String(id)));
      expect(mine.map(Number)).toEqual([held]);
    } finally {
      await engine.executeRaw(`DELETE FROM needs_rederive WHERE derived_table = 'pages' AND derived_id = ANY($1::text[])`, [ids]);
    }
  },
// end smoke: listRederiveHeldConceptIds
// smoke: listReleasedPurgeOrigins
  listReleasedPurgeOrigins: async () => {
    // Among the released page ids, the expired tombstones not excluded come back with slug, source and delete time; a live page, an excluded id and an id not released are left out, and a long retention lists none.
    const base = 'smoke/listreleasedpurgeorigins';
    const put = async (slug: string) => Number((await engine.putPage(`${base}/${slug}`, { type: 'note', title: slug, compiled_truth: 'x' })).id);
    const released = await put('released');
    const plain = await put('plain');
    const live = await put('live');
    const unreleased = await put('unreleased');
    for (const slug of ['released', 'plain', 'unreleased']) await engine.softDeletePage(`${base}/${slug}`);
    try {
      await engine.executeRaw(`INSERT INTO op_checkpoints (op, fingerprint, completed_keys) VALUES ('derived-origin-park', $1, '[{}]'::jsonb)`, [String(released)]);
      const rows = await engine.listReleasedPurgeOrigins([released, plain, live], [plain], '0');
      expect(rows.map((r) => [r.slug, r.source_id])).toEqual([[`${base}/released`, 'default']]);
      expect(new Date(rows[0]!.deleted_at as never).getTime()).toBeGreaterThan(0);
      expect(unreleased).toBeGreaterThan(0);
      expect(await engine.listReleasedPurgeOrigins([released, plain], [], '100000')).toEqual([]);
      expect(await engine.listReleasedPurgeOrigins([], [], '0')).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = 'derived-origin-park' AND fingerprint = $1`, [String(released)]);
    }
  },
// end smoke: listReleasedPurgeOrigins
// smoke: listSchemaPackSourceOverrides
  listSchemaPackSourceOverrides: async () => {
    // The per-source schema-pack overrides come back as key and value: every one when no sources are named, only the named sources' when named, none for an empty list.
    const keys = ['schema_pack.source.smoke-lspso-a', 'schema_pack.source.smoke-lspso-b'];
    try {
      await engine.executeRaw(`INSERT INTO config (key, value) VALUES ($1, 'pack-a'), ($2, 'pack-b')`, keys);
      const all = (await engine.listSchemaPackSourceOverrides(null)).filter((r) => r.key.startsWith('schema_pack.source.smoke-lspso-'));
      expect(all.map((r) => [r.key, r.value]).sort()).toEqual([[keys[0], 'pack-a'], [keys[1], 'pack-b']]);
      expect(await engine.listSchemaPackSourceOverrides(['smoke-lspso-b', 'smoke-lspso-missing'])).toEqual([{ key: keys[1], value: 'pack-b' }]);
      expect(await engine.listSchemaPackSourceOverrides([])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM config WHERE key = ANY($1::text[])`, [keys]);
    }
  },
// end smoke: listSchemaPackSourceOverrides
// smoke: listSegmentedStaleRows
  listSegmentedStaleRows: async () => {
    // A segmented page's live chunk rows with no vector come back newest first with index, text and source, narrowed by cursor, occurrence and limit; embedded rows only when asked, and rows of a retired generation or of an unsealed page never.
    const slug = 'smoke/listsegmentedstalerows/page';
    const page = Number((await engine.putPage(slug, { type: 'note', title: 'stale', compiled_truth: 'x' })).id);
    const sha = `decode(md5($1) || md5($1 || '!'), 'hex')`;
    const texts = ['smoke-lsr-a', 'smoke-lsr-b', 'smoke-lsr-c'];
    try {
      await engine.executeRaw(`UPDATE pages SET body_storage = 'segmented', compiled_truth = NULL, timeline = NULL, body_bytes = 15, body_generation = 1 WHERE id = $1`, [page]);
      await engine.executeRaw(`UPDATE pages SET text_projection_revision = knowledge_revision WHERE id = $1`, [page]);
      for (const [i, text] of texts.entries()) {
        await engine.executeRaw(`INSERT INTO page_segment_texts (source_id, sha256, byte_len, line_count, body) VALUES ('default', ${sha}, 5, 1, convert_to($1, 'UTF8')) ON CONFLICT DO NOTHING`, [text]);
        await engine.executeRaw(
          `INSERT INTO page_body_manifest (page_id, occurrence_id, gen_from, seq, region, source_id, sha256, byte_start, byte_len, line_start, line_count, cut_kind, entry_state, static_proj_bytes, static_proj_lines, hash_state)
           VALUES ($2, $3::bigint, 1, $3::int, 'truth', 'default', ${sha}, 0, 5, 0, 1, 'heading', '{}'::jsonb, 5, 1, decode(md5($1), 'hex'))`,
          [text, page, i + 1],
        );
        await engine.executeRaw(
          `INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source, occurrence_id, body_generation) VALUES ($1, $2, $3, 'compiled_truth', $4, 1)`,
          [page, i, `chunk ${text}`, i + 1],
        );
      }
      await engine.executeRaw(`INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source, occurrence_id, body_generation) VALUES ($1, 9, 'chunk of a generation to come', 'compiled_truth', 1, 2)`, [page]);
      await engine.executeRaw(`UPDATE content_chunks SET embedding = $2::vector WHERE page_id = $1 AND chunk_index = 1`, [page, `[${Array.from(unitEmbedding()).join(',')}]`]);
      const stale = await engine.listSegmentedStaleRows(page, 'embedding', { beforeChunkIndex: null, limit: 10 });
      expect(stale.map((r) => [Number(r.chunk_index), r.chunk_text, r.chunk_source])).toEqual([[2, 'chunk smoke-lsr-c', 'compiled_truth'], [0, 'chunk smoke-lsr-a', 'compiled_truth']]);
      const all = await engine.listSegmentedStaleRows(page, 'embedding', { beforeChunkIndex: null, limit: 10, includeEmbedded: true });
      expect(all.map((r) => Number(r.chunk_index))).toEqual([2, 1, 0]);
      expect((await engine.listSegmentedStaleRows(page, 'embedding', { beforeChunkIndex: 2, limit: 10 })).map((r) => Number(r.chunk_index))).toEqual([0]);
      expect((await engine.listSegmentedStaleRows(page, 'embedding', { beforeChunkIndex: null, limit: 1 })).map((r) => Number(r.chunk_index))).toEqual([2]);
      expect((await engine.listSegmentedStaleRows(page, 'embedding', { beforeChunkIndex: null, limit: 10, occurrenceIds: [1] })).map((r) => Number(r.chunk_index))).toEqual([0]);
      expect(await engine.listSegmentedStaleRows(2_000_000_000, 'embedding', { beforeChunkIndex: null, limit: 10 })).toEqual([]);
      await engine.executeRaw(`UPDATE pages SET text_projection_revision = NULL WHERE id = $1`, [page]);
      expect(await engine.listSegmentedStaleRows(page, 'embedding', { beforeChunkIndex: null, limit: 10 })).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM content_chunks WHERE page_id = $1`, [page]);
      await engine.executeRaw(`DELETE FROM page_body_manifest WHERE page_id = $1`, [page]);
      for (const text of texts) await engine.executeRaw(`DELETE FROM page_segment_texts WHERE source_id = 'default' AND sha256 = ${sha}`, [text]);
      await engine.executeRaw(`UPDATE pages SET body_storage = 'inline', compiled_truth = 'x', timeline = '', body_generation = 0 WHERE id = $1`, [page]);
    }
  },
// end smoke: listSegmentedStaleRows
// smoke: listTakeHoldersAtRows
  listTakeHoldersAtRows: async () => {
    // The distinct holders of the page's takes at the asked row numbers come back sorted; rows not asked for, another page's takes and empty input add none.
    const page = Number((await engine.putPage('smoke/listtakeholdersatrows/page', { type: 'note', title: 'holders', compiled_truth: 'x' })).id);
    const other = Number((await engine.putPage('smoke/listtakeholdersatrows/other', { type: 'note', title: 'other', compiled_truth: 'x' })).id);
    await engine.addTakesBatch([
      { page_id: page, row_num: 1, claim: 'take one', kind: 'take', holder: 'world', weight: 0.5 },
      { page_id: page, row_num: 2, claim: 'take two', kind: 'take', holder: 'garry', weight: 0.5 },
      { page_id: page, row_num: 3, claim: 'take three', kind: 'take', holder: 'world', weight: 0.5 },
      { page_id: page, row_num: 4, claim: 'take four', kind: 'take', holder: 'brain', weight: 0.5 },
      { page_id: other, row_num: 1, claim: 'take elsewhere', kind: 'take', holder: 'zed', weight: 0.5 },
    ] as never);
    expect(await engine.listTakeHoldersAtRows(page, [1, 2, 3])).toEqual(['garry', 'world']);
    expect(await engine.listTakeHoldersAtRows(page, [4])).toEqual(['brain']);
    expect(await engine.listTakeHoldersAtRows(page, [1, 99])).toEqual(['world']);
    expect(await engine.listTakeHoldersAtRows(page, [])).toEqual([]);
    expect(await engine.listTakeHoldersAtRows(page, [99])).toEqual([]);
  },
// end smoke: listTakeHoldersAtRows
// smoke: lockDreamMapConfigRow
  lockDreamMapConfigRow: async () => {
    // The config row of the key comes back with its stored value and the database clock as an ISO UTC timestamp; a missing key gives null.
    const key = 'smoke.lockdreammapconfigrow';
    try {
      await engine.executeRaw(`INSERT INTO config (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [key, '{"cursor":7}']);
      const row = await engine.lockDreamMapConfigRow(key);
      expect(row!.value).toBe('{"cursor":7}');
      expect(row!.now).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      expect(Math.abs(Date.parse(row!.now) - Date.now())).toBeLessThan(5 * 60 * 1000);
      expect(await engine.lockDreamMapConfigRow('smoke.lockdreammapconfigrow.missing')).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM config WHERE key = $1`, [key]);
    }
  },
// end smoke: lockDreamMapConfigRow
// smoke: lockSegmentedGenerationPage
  lockSegmentedGenerationPage: async () => {
    // The page's slug, source, flags, storage kind and generation come back as the row holds them, and follow a switch to segmented storage; an unknown page id gives null.
    const slug = 'smoke/locksegmentedgenerationpage/page';
    const id = Number((await engine.putPage(slug, { type: 'note', title: 'lock', compiled_truth: 'x', timeline: '' })).id);
    const inline = await engine.lockSegmentedGenerationPage(id);
    expect(inline).toMatchObject({ slug, source_id: 'default', body_storage: 'inline' });
    expect(Number(inline!.body_generation)).toBe(0);
    try {
      await engine.executeRaw(`UPDATE pages SET body_storage = 'segmented', compiled_truth = NULL, timeline = NULL, body_bytes = 15, body_generation = 4 WHERE id = $1`, [id]);
      const segmented = await engine.lockSegmentedGenerationPage(id);
      expect(segmented).toMatchObject({ slug, source_id: 'default', body_storage: 'segmented' });
      expect(Number(segmented!.body_generation)).toBe(4);
    } finally {
      await engine.executeRaw(`UPDATE pages SET body_storage = 'inline', compiled_truth = 'x', timeline = '', body_generation = 0 WHERE id = $1`, [id]);
    }
    expect(await engine.lockSegmentedGenerationPage(2_000_000_000)).toBeNull();
  },
// end smoke: lockSegmentedGenerationPage
// smoke: markPurgeParksInactive
  markPurgeParksInactive: async () => {
    // The failure records of the op and source get the inactive_seen flag once, keeping their other fields; another source's record, another op's record and an already flagged record stay as they were.
    const op = 'smoke-markPurgeParksInactive';
    const seed = (recordOp: string, fingerprint: string, record: Record<string, unknown>) => engine.executeRaw(
      `INSERT INTO op_checkpoints (op, fingerprint, completed_keys) VALUES ($1, $2, jsonb_build_array($3::text::jsonb))`,
      [recordOp, fingerprint, JSON.stringify(record)],
    );
    const read = async (recordOp: string, fingerprint: string) => (await engine.executeRaw<{ record: Record<string, unknown> }>(
      `SELECT completed_keys->0 AS record FROM op_checkpoints WHERE op = $1 AND fingerprint = $2`, [recordOp, fingerprint],
    ))[0]!.record;
    try {
      await seed(op, 'park-a', { source_id: 'default', slug: 'smoke/markpurgeparksinactive/a', failures: 2 });
      await seed(op, 'park-b', { source_id: 'smoke-other-source', slug: 'smoke/markpurgeparksinactive/b', failures: 1 });
      await seed(`${op}-other`, 'park-c', { source_id: 'default', slug: 'smoke/markpurgeparksinactive/c', failures: 1 });
      await seed(op, 'park-d', { source_id: 'default', slug: 'smoke/markpurgeparksinactive/d', failures: 3, inactive_seen: false });
      await engine.markPurgeParksInactive(op, 'default');
      expect(await read(op, 'park-a')).toEqual({ source_id: 'default', slug: 'smoke/markpurgeparksinactive/a', failures: 2, inactive_seen: true });
      expect(await read(op, 'park-b')).not.toHaveProperty('inactive_seen');
      expect(await read(`${op}-other`, 'park-c')).not.toHaveProperty('inactive_seen');
      expect((await read(op, 'park-d')).inactive_seen).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = ANY($1::text[])`, [[op, `${op}-other`]]);
    }
  },
// end smoke: markPurgeParksInactive
// smoke: probeProjectionWindowCandidates
  probeProjectionWindowCandidates: async () => {
    // Each candidate is probed at its index for the source of its incarnation and that source's live page at its slug: a live page gives its kind and body storage, a deleted or missing page gives null page fields, and an unknown incarnation gives null source fields.
    const base = 'smoke/probeprojectionwindowcandidates';
    const [{ inc }] = await engine.executeRaw<{ inc: string }>(`SELECT incarnation::text AS inc FROM sources WHERE id = 'default'`);
    await engine.putPage(`${base}/live`, { type: 'note', title: 'live', compiled_truth: 'x', timeline: '' });
    await engine.putPage(`${base}/deleted`, { type: 'note', title: 'deleted', compiled_truth: 'x', timeline: '' });
    await engine.softDeletePage(`${base}/deleted`);
    const probed = await engine.probeProjectionWindowCandidates([
      { source_incarnation: inc!, slug: `${base}/live` },
      { source_incarnation: inc!, slug: `${base}/deleted` },
      { source_incarnation: inc!, slug: `${base}/missing` },
      { source_incarnation: '00000000-0000-4000-8000-0000000b0801', slug: `${base}/live` },
    ]);
    const byIndex = [...probed].sort((a, b) => Number(a.i) - Number(b.i));
    expect(byIndex.map((r) => Number(r.i))).toEqual([0, 1, 2, 3]);
    expect(byIndex[0]).toMatchObject({ source_id: 'default', archived: false, page_kind: 'markdown', body_storage: 'inline' });
    expect(byIndex[1]).toMatchObject({ source_id: 'default', archived: false, page_kind: null, body_storage: null });
    expect(byIndex[2]).toMatchObject({ source_id: 'default', page_kind: null, body_storage: null });
    expect(byIndex[3]).toMatchObject({ source_id: null, archived: null, page_kind: null, body_storage: null });
    expect(await engine.probeProjectionWindowCandidates([])).toEqual([]);
  },
// end smoke: probeProjectionWindowCandidates
// smoke: projectionRebuildProgress
  projectionRebuildProgress: async () => {
    // With no activation row queued for a page in scope the rebuild is not running (null); with one queued, done counts the in-scope pages already at their current projection against the total, and the rate is positive and no faster than done over the age of the queued row.
    const type = 'smoke-rebuild-progress';
    const scope = { types: [type] };
    const sealed = 'smoke/projectionrebuildprogress/sealed';
    const waiting = 'smoke/projectionrebuildprogress/waiting';
    await engine.putPage(sealed, { type, title: 'sealed', compiled_truth: 'sealed text', timeline: '' } as never);
    await engine.putPage(waiting, { type, title: 'waiting', compiled_truth: 'waiting text', timeline: '' } as never);
    await engine.sealChunks(sealed, [{ chunk_index: 0, chunk_text: 'sealed text', chunk_source: 'compiled_truth' }]);
    await engine.executeRaw(`UPDATE pages SET text_projection_revision = NULL WHERE source_id = 'default' AND slug = $1`, [waiting]);
    try {
      expect(await engine.projectionRebuildProgress(scope)).toBeNull();
      await engine.executeRaw(
        `INSERT INTO page_projection_jobs (source_incarnation, slug, revision, reason, updated_at)
         SELECT s.incarnation, p.slug, p.knowledge_revision, 'protocol_activation', now() - interval '100 seconds' FROM pages p JOIN sources s ON s.id = p.source_id WHERE p.source_id = 'default' AND p.slug = $1
         ON CONFLICT (source_incarnation, slug) DO UPDATE SET reason = EXCLUDED.reason, updated_at = EXCLUDED.updated_at`,
        [waiting],
      );
      const progress = await engine.projectionRebuildProgress(scope);
      expect(progress).toMatchObject({ done: 1, total: 2 });
      expect(progress!.pages_per_second).toBeGreaterThan(0);
      expect(progress!.pages_per_second!).toBeLessThanOrEqual(1 / 100);
      expect(await engine.projectionRebuildProgress({ types: ['smoke-no-such-type'] })).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM page_projection_jobs WHERE slug = ANY($1::text[])`, [[sealed, waiting]]);
    }
  },
// end smoke: projectionRebuildProgress
// smoke: pruneOriginParkRecords
  pruneOriginParkRecords: async () => {
    // The origin-park records of the op whose page was restored or purged are dropped, and the one whose page is still a tombstone stays, with another op's record untouched.
    const op = 'smoke-pruneOriginParkRecords';
    const base = 'smoke/pruneoriginparkrecords';
    const put = async (slug: string) => Number((await engine.putPage(`${base}/${slug}`, { type: 'note', title: slug, compiled_truth: 'x' })).id);
    const kept = await put('kept');
    const back = await put('back');
    for (const slug of ['kept', 'back']) await engine.softDeletePage(`${base}/${slug}`);
    const park = (recordOp: string, pageId: number) => engine.executeRaw(`INSERT INTO op_checkpoints (op, fingerprint, completed_keys) VALUES ($1, $2, '[{}]'::jsonb)`, [recordOp, String(pageId)]);
    const left = async (recordOp: string) => (await engine.executeRaw<{ fingerprint: string }>(`SELECT fingerprint FROM op_checkpoints WHERE op = $1 ORDER BY fingerprint`, [recordOp])).map((r) => r.fingerprint);
    try {
      await park(op, kept);
      await park(op, back);
      await park(`${op}-other`, back);
      await engine.pruneOriginParkRecords(op);
      expect(await left(op)).toEqual([String(back), String(kept)].sort());
      await engine.restorePage(`${base}/back`);
      await engine.pruneOriginParkRecords(op);
      expect(await left(op)).toEqual([String(kept)]);
      expect(await left(`${op}-other`)).toEqual([String(back)]);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = ANY($1::text[])`, [[op, `${op}-other`]]);
    }
  },
// end smoke: pruneOriginParkRecords
// smoke: pruneOwedPurgeRecords
  pruneOwedPurgeRecords: async () => {
    // The owed-purge records of the op whose tombstone was restored or deleted again are dropped, and the one whose page is still the tombstone it recorded stays, with another op's record untouched.
    const op = 'smoke-pruneOwedPurgeRecords';
    const base = 'smoke/pruneowedpurgerecords';
    const put = async (slug: string) => Number((await engine.putPage(`${base}/${slug}`, { type: 'note', title: slug, compiled_truth: 'x' })).id);
    const kept = await put('kept');
    const back = await put('back');
    for (const slug of ['kept', 'back']) await engine.softDeletePage(`${base}/${slug}`);
    const record = (recordOp: string, pageId: number) => engine.executeRaw(
      `INSERT INTO op_checkpoints (op, fingerprint, completed_keys)
       SELECT $1, p.id::text, jsonb_build_array(jsonb_build_object('source_id', p.source_id, 'page_id', p.id, 'deleted_us', floor(extract(epoch FROM p.deleted_at)*1000000)::bigint::text, 'request_id', 'req'))
       FROM pages p WHERE p.id = $2`,
      [recordOp, pageId],
    );
    const left = async (recordOp: string) => (await engine.executeRaw<{ fingerprint: string }>(`SELECT fingerprint FROM op_checkpoints WHERE op = $1 ORDER BY fingerprint`, [recordOp])).map((r) => r.fingerprint);
    try {
      await record(op, kept);
      await record(op, back);
      await record(`${op}-other`, back);
      await engine.pruneOwedPurgeRecords(op);
      expect(await left(op)).toEqual([String(back), String(kept)].sort());
      await engine.restorePage(`${base}/back`);
      await engine.pruneOwedPurgeRecords(op);
      expect(await left(op)).toEqual([String(kept)]);
      expect(await left(`${op}-other`)).toEqual([String(back)]);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = ANY($1::text[])`, [[op, `${op}-other`]]);
    }
  },
// end smoke: pruneOwedPurgeRecords
// smoke: prunePurgeParkRecords
  prunePurgeParkRecords: async () => {
    // The purge-failure records of the op whose tombstone was restored are dropped, and the one whose tombstone still exists as recorded stays, with another op's record untouched.
    const op = 'smoke-prunePurgeParkRecords';
    const base = 'smoke/prunepurgeparkrecords';
    for (const slug of ['kept', 'back']) {
      await engine.putPage(`${base}/${slug}`, { type: 'note', title: slug, compiled_truth: 'x' });
      await engine.softDeletePage(`${base}/${slug}`);
    }
    const park = (recordOp: string, fingerprint: string, slug: string) => engine.executeRaw(
      `INSERT INTO op_checkpoints (op, fingerprint, completed_keys)
       SELECT $1, $2, jsonb_build_array(jsonb_build_object('source_id', p.source_id, 'slug', p.slug, 'deleted_us', floor(extract(epoch FROM p.deleted_at)*1000000)::bigint::text, 'failures', 1))
       FROM pages p WHERE p.source_id = 'default' AND p.slug = $3`,
      [recordOp, fingerprint, `${base}/${slug}`],
    );
    const left = async (recordOp: string) => (await engine.executeRaw<{ fingerprint: string }>(`SELECT fingerprint FROM op_checkpoints WHERE op = $1 ORDER BY fingerprint`, [recordOp])).map((r) => r.fingerprint);
    try {
      await park(op, 'park-kept', 'kept');
      await park(op, 'park-back', 'back');
      await park(`${op}-other`, 'park-other', 'back');
      await engine.prunePurgeParkRecords(op);
      expect(await left(op)).toEqual(['park-back', 'park-kept']);
      await engine.restorePage(`${base}/back`);
      await engine.prunePurgeParkRecords(op);
      expect(await left(op)).toEqual(['park-kept']);
      expect(await left(`${op}-other`)).toEqual(['park-other']);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = ANY($1::text[])`, [[op, `${op}-other`]]);
    }
  },
// end smoke: prunePurgeParkRecords
// smoke: publishRebuiltGeneration
  publishRebuiltGeneration: async () => {
    // Publishing a staging clears its marker on every row it staged, and closes at generation+1 only the rows that begin at the rebuilt generation; a moved copy keeps its end, and rows of another staging or no staging are untouched.
    const slug = 'smoke/publishrebuiltgeneration/page';
    const pageId = Number((await engine.putPage(slug, { type: 'note', title: 'rebuilt', compiled_truth: 'x' })).id);
    const staging = '00000000-0000-4000-8000-0000000b0901';
    const otherStaging = '00000000-0000-4000-8000-0000000b0902';
    const sha = `decode(md5($1) || md5($1 || '!'), 'hex')`;
    const texts = ['smoke-prg-a', 'smoke-prg-b', 'smoke-prg-c', 'smoke-prg-d'];
    try {
      const segment = async (occurrence: number, text: string, genFrom: number, genTo: number | null, stagingId: string | null) => {
        await engine.executeRaw(`INSERT INTO page_segment_texts (source_id, sha256, byte_len, line_count, body) VALUES ('default', ${sha}, 5, 1, convert_to($1, 'UTF8')) ON CONFLICT DO NOTHING`, [text]);
        await engine.executeRaw(
          `INSERT INTO page_body_manifest (page_id, occurrence_id, gen_from, gen_to, seq, region, source_id, sha256, byte_start, byte_len, line_start, line_count, cut_kind, entry_state, static_proj_bytes, static_proj_lines, hash_state, staging_id)
           VALUES ($2, $3::bigint, $4, $5, $3::int, 'truth', 'default', ${sha}, 0, 5, 0, 1, 'heading', '{}'::jsonb, 5, 1, decode(md5($1), 'hex'), $6::uuid)`,
          [text, pageId, occurrence, genFrom, genTo, stagingId],
        );
      };
      await segment(1, texts[0]!, 3, null, staging); // rebuilt at generation 3
      await segment(2, texts[1]!, 1, 9, staging); // a moved copy with its own end
      await segment(3, texts[2]!, 3, null, otherStaging);
      await segment(4, texts[3]!, 3, null, null);
      await engine.publishRebuiltGeneration(pageId, 3, staging);
      const rows = await engine.executeRaw<{ occurrence_id: number; gen_to: number | null; staging_id: string | null }>(
        `SELECT occurrence_id, gen_to, staging_id::text AS staging_id FROM page_body_manifest WHERE page_id = $1 ORDER BY occurrence_id`, [pageId]);
      expect(rows.map((r) => [Number(r.occurrence_id), r.gen_to === null ? null : Number(r.gen_to), r.staging_id])).toEqual([
        [1, 4, null], [2, 9, null], [3, null, otherStaging], [4, null, null],
      ]);
      await engine.publishRebuiltGeneration(pageId, 3, '00000000-0000-4000-8000-0000000b09ff');
      const again = await engine.executeRaw<{ staging_id: string | null }>(`SELECT staging_id::text AS staging_id FROM page_body_manifest WHERE page_id = $1 AND occurrence_id = 3`, [pageId]);
      expect(again[0]!.staging_id).toBe(otherStaging);
    } finally {
      await engine.executeRaw(`DELETE FROM page_body_manifest WHERE page_id = $1`, [pageId]);
      for (const text of texts) await engine.executeRaw(`DELETE FROM page_segment_texts WHERE source_id = 'default' AND sha256 = ${sha}`, [text]);
    }
  },
// end smoke: publishRebuiltGeneration
// smoke: rankEntities
  rankEntities: async () => {
    // Entity pages of the asked type are ranked by inbound links (outbound or both on request) with their counts, and an empty source scope matches nothing; the link type filter narrows the count.
    const base = 'smoke/rankentities';
    const put = (name: string) => engine.putPage(`${base}/${name}`, { type: 'smokeperson', title: name, compiled_truth: `${name} body`, timeline: '' } as never);
    for (const name of ['hub', 'fan-a', 'fan-b', 'fan-c', 'loner']) await put(name);
    await engine.addLink(`${base}/fan-a`, `${base}/hub`, '', 'knows');
    await engine.addLink(`${base}/fan-b`, `${base}/hub`, '', 'knows');
    await engine.addLink(`${base}/fan-c`, `${base}/hub`, '', 'works_with');
    await engine.addLink(`${base}/hub`, `${base}/fan-a`, '', 'knows');
    const rank = async (extra: Partial<Parameters<typeof engine.rankEntities>[0]> = {}) => (await engine.rankEntities({
      direction: 'in', types: { types: ['smokeperson'], per_source: [] }, sourceIds: ['default'], includeMentions: true, limit: 20, foldedCap: 5, ...extra,
    }, 30_000)).filter((r) => r.slug.startsWith(`${base}/`));
    const inbound = await rank();
    expect(inbound[0]).toMatchObject({ slug: `${base}/hub`, title: 'hub', type: 'smokeperson', source_id: 'default', inbound: 3, outbound: 1, neighbors: 3, folded_total: 0 });
    expect(inbound.find((r) => r.slug === `${base}/fan-a`)).toMatchObject({ inbound: 1, outbound: 1 });
    expect(inbound.some((r) => r.slug === `${base}/fan-b`)).toBe(false);
    expect(inbound.some((r) => r.slug === `${base}/loner`)).toBe(false);
    expect((await rank({ direction: 'out' }))[0]).toMatchObject({ outbound: 1 });
    expect((await rank({ direction: 'both', limit: 1 }))[0]).toMatchObject({ slug: `${base}/hub`, inbound: 3, outbound: 1 });
    expect((await rank({ linkType: 'knows' }))[0]).toMatchObject({ slug: `${base}/hub`, inbound: 2 });
    expect(await rank({ sourceIds: [] })).toEqual([]);
    expect(await rank({ types: { types: ['smoke-no-such-type'], per_source: [] } })).toEqual([]);
  },
// end smoke: rankEntities
// smoke: readAccessMemberLink
  readAccessMemberLink: async () => {
    // A member link is matched on both its system and its external id, exactly, and comes back with its member id and creation time; a different system, a different id and a different case give null.
    const member = 'smoke-ramlmember';
    const system = 'smoke-ramlsystem';
    try {
      await engine.executeRaw(`INSERT INTO access_members (id, display_name) VALUES ($1, 'Smoke Member')`, [member]);
      await engine.executeRaw(`INSERT INTO access_member_links (system, external_id, member_id) VALUES ($1, 'U123', $2)`, [system, member]);
      const link = await engine.readAccessMemberLink(system, 'U123');
      expect(link).toMatchObject({ system, external_id: 'U123', member_id: member });
      expect(new Date(link!.created_at as never).getTime()).toBeGreaterThan(Date.now() - 5 * 60 * 1000);
      expect(await engine.readAccessMemberLink(`${system}-other`, 'U123')).toBeNull();
      expect(await engine.readAccessMemberLink(system, 'U124')).toBeNull();
      expect(await engine.readAccessMemberLink(system, 'u123')).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM access_member_links WHERE system = $1`, [system]);
      await engine.executeRaw(`DELETE FROM access_members WHERE id = $1`, [member]);
    }
  },
// end smoke: readAccessMemberLink
// smoke: readAdmittedPageRefs
  readAdmittedPageRefs: async () => {
    // Of the asked refs only live, unquarantined pages of an unarchived source the policy admits come back (a ref listed twice answers twice); a deleted, quarantined, missing, private-under-policy or archived-source ref, and another source's page under a source scope, do not.
    const base = 'smoke/readadmittedpagerefs';
    const archived = 'smoke-rapr-archived';
    const put = (name: string, frontmatter: Record<string, unknown> = {}, sourceId?: string) =>
      engine.putPage(`${base}/${name}`, { type: 'note', title: name, compiled_truth: 'x', timeline: '', frontmatter }, sourceId ? { sourceId } : undefined);
    try {
      await engine.executeRaw(`INSERT INTO sources (id, name, local_path, config, archived) VALUES ($1, $1, NULL, '{}'::jsonb, false)`, [archived]);
      await put('open');
      await put('private', { visibility: 'private' });
      await put('held', { quarantine: { reason: 'smoke' } });
      await put('gone');
      await engine.softDeletePage(`${base}/gone`);
      await put('shelved', {}, archived);
      await engine.executeRaw(`UPDATE sources SET archived = true WHERE id = $1`, [archived]);
      const refs = [
        ...['open', 'private', 'held', 'gone', 'missing', 'open'].map((name) => ({ source_id: 'default', slug: `${base}/${name}` })),
        { source_id: archived, slug: `${base}/shelved` },
      ];
      const slugs = async (policy: Parameters<typeof engine.readAdmittedPageRefs>[1]) =>
        (await engine.readAdmittedPageRefs(refs, policy)).map((r) => `${r.source_id}:${r.slug.slice(base.length + 1)}`).sort();
      expect(await slugs({ sourceId: 'default' })).toEqual(['default:open', 'default:open', 'default:private']);
      expect(await slugs({ sourceId: 'default', excludePrivate: true })).toEqual(['default:open', 'default:open']);
      expect(await slugs({ sourceIds: ['no-such-source'] })).toEqual([]);
      expect(await engine.readAdmittedPageRefs([], { sourceId: 'default' })).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE source_id = $1`, [archived]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [archived]);
    }
  },
// end smoke: readAdmittedPageRefs
// smoke: readChunkInputHashes
  readChunkInputHashes: async () => {
    // Every stored chunk of the page comes back with its recorded embedding input hash (null when none was recorded); another page's chunks do not, and an unknown page gives nothing.
    const base = 'smoke/readchunkinputhashes';
    const put = (name: string) => engine.putPage(`${base}/${name}`, { type: 'note', title: name, compiled_truth: 'x', timeline: '' });
    const page = Number((await put('page')).id);
    const other = Number((await put('other')).id);
    await engine.sealChunks(`${base}/page`, [
      { chunk_index: 0, chunk_text: 'hashed chunk', chunk_source: 'compiled_truth', embedding: unitEmbedding(), embedding_input_hash: 'smoke-hash-0' },
      { chunk_index: 1, chunk_text: 'plain chunk', chunk_source: 'compiled_truth' },
    ]);
    await engine.sealChunks(`${base}/other`, [{ chunk_index: 0, chunk_text: 'elsewhere', chunk_source: 'compiled_truth', embedding: unitEmbedding(), embedding_input_hash: 'smoke-hash-other' }]);
    const rows = await engine.readChunkInputHashes(page);
    const byId = new Map((await engine.getChunks(`${base}/page`)).map((c) => [Number(c.id), c.chunk_index] as const));
    expect(rows.map((r) => ({ index: byId.get(Number(r.id)) ?? -1, hash: r.embedding_input_hash })).sort((a, b) => a.index - b.index)).toEqual([{ index: 0, hash: 'smoke-hash-0' }, { index: 1, hash: null }]);
    expect((await engine.readChunkInputHashes(other)).map((r) => r.embedding_input_hash)).toEqual(['smoke-hash-other']);
    expect(await engine.readChunkInputHashes(2_000_000_000)).toEqual([]);
  },
// end smoke: readChunkInputHashes
// smoke: readCredentialMemberId
  readCredentialMemberId: async () => {
    // A credential's bound member id (token by id text, OAuth client by client_id); null when unbound or when no such credential exists.
    const member = 'smoke-readcredentialmemberid-member';
    await engine.insertAccessMember({ id: member, displayName: null, email: null, kind: 'person', groups: [], bindTokenId: null });
    const token = await engine.insertAccessToken({
      name: 'smoke-readCredentialMemberId-token', token_hash: 'smoke-readCredentialMemberId-hash', scopes: null, permissions: {}, source_grant: null,
      source_id: null, federated_read: null, allowed_operations: null, takes_holders: null,
    });
    const clientId = 'smoke-readCredentialMemberId-client';
    await engine.insertOauthClient({ client_id: clientId, client_name: 'smoke readCredentialMemberId client' });
    expect(await engine.readCredentialMemberId({ kind: 'token', id: token.id })).toBeNull();
    expect(await engine.readCredentialMemberId({ kind: 'client', id: clientId })).toBeNull();
    await engine.executeRaw('UPDATE access_tokens SET member_id = $2 WHERE id::text = $1', [token.id, member]);
    await engine.executeRaw('UPDATE oauth_clients SET member_id = $2 WHERE client_id = $1', [clientId, member]);
    expect(await engine.readCredentialMemberId({ kind: 'token', id: token.id })).toBe(member);
    expect(await engine.readCredentialMemberId({ kind: 'client', id: clientId })).toBe(member);
    expect(await engine.readCredentialMemberId({ kind: 'client', id: 'smoke-readCredentialMemberId-absent' })).toBeNull();
  },
// end smoke: readCredentialMemberId
// smoke: readDerivationPurgeState
  readDerivationPurgeState: async () => {
    // A recorded sweep reads pending (reason null), a stalled one reads stalled with its reason, and an unknown request reads null.
    const request = '5b000000-0000-4000-8000-0000000d0001';
    expect(await engine.readDerivationPurgeState(request)).toBeNull();
    try {
      await engine.recordDerivationPurgeRow({ requestId: request, sourceId: 'default', needles: ['smoke readderivationpurgestate'], patterns: [], pageIds: [] });
      expect(await engine.readDerivationPurgeState(request)).toEqual({ state: 'pending', reason: null });
      await engine.executeRaw(`UPDATE page_segment_derivation_purges SET stalled_at = now(), stalled_reason = 'statement_timeout' WHERE request_id = $1::uuid`, [request]);
      expect(await engine.readDerivationPurgeState(request)).toEqual({ state: 'stalled', reason: 'statement_timeout' });
    } finally {
      await engine.executeRaw('DELETE FROM page_segment_derivation_purges WHERE request_id = $1::uuid', [request]);
    }
    expect(await engine.readDerivationPurgeState(request)).toBeNull();
  },
// end smoke: readDerivationPurgeState
// smoke: readDrainRunStart
  readDrainRunStart: async () => {
    // The drain's run start is the database clock as now()::text (a timestamptz string), close to the host clock.
    const start = await engine.readDrainRunStart();
    expect(start).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?[+-]\d{2}(:\d{2})?$/);
    expect(Math.abs(new Date(start.replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00')).getTime() - Date.now())).toBeLessThan(60_000);
  },
// end smoke: readDrainRunStart
// smoke: readDreamJobStatus
  readDreamJobStatus: async () => {
    // Reads one job's status (waiting, delayed) by id, and null for a job that is gone.
    const queue = 'smoke-readdreamjobstatus';
    const add = async (status: string) => Number((await engine.executeRaw<{ id: number }>(
      `INSERT INTO minion_jobs (submission_authority, name, queue, status) VALUES ('{}'::jsonb, 'smoke-readDreamJobStatus', $1, $2) RETURNING id`, [queue, status]))[0]!.id);
    try {
      const waiting = await add('waiting');
      const delayed = await add('delayed');
      expect(await engine.readDreamJobStatus(waiting)).toEqual({ status: 'waiting' });
      expect(await engine.readDreamJobStatus(delayed)).toEqual({ status: 'delayed' });
      await engine.executeRaw(`UPDATE minion_jobs SET status = 'cancelled' WHERE id = $1`, [waiting]);
      expect(await engine.readDreamJobStatus(waiting)).toEqual({ status: 'cancelled' });
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE id = $1`, [delayed]);
      expect(await engine.readDreamJobStatus(delayed)).toBeNull();
      expect(await engine.readDreamJobStatus(Math.max(waiting, delayed) + 100000)).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE queue = $1`, [queue]);
    }
  },
// end smoke: readDreamJobStatus
// smoke: readEngineMigrationHistory
  readEngineMigrationHistory: async () => {
    // The write history a copy would discard: the held history tables by name and the page_versions row count; a new version adds exactly one.
    const known = ['belief_events', 'persistence_requests', 'fact_withdrawals', 'persistence_worktrees'];
    const before = await engine.readEngineMigrationHistory();
    for (const table of before.held) expect(known).toContain(table);
    const [{ n }] = await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM page_versions');
    expect(before.pageVersions).toBe(n);
    await engine.putPage('smoke/readenginemigrationhistory/page', { type: 'note', title: 'smoke', compiled_truth: 'history.' });
    await engine.createVersion('smoke/readenginemigrationhistory/page');
    const after = await engine.readEngineMigrationHistory();
    expect(after.pageVersions).toBe(before.pageVersions + 1);
    expect(after.held).toEqual(expect.arrayContaining(before.held));
  },
// end smoke: readEngineMigrationHistory
// smoke: readHandoverRow
  readHandoverRow: async () => {
    // One access_handovers row by id or by plan hash, columns as stored; a miss on either key reads null.
    const id = 'smoke-readHandoverRow-1';
    const hash = 'smoke-readHandoverRow-hash';
    expect(await engine.readHandoverRow('id', id)).toBeNull();
    await engine.executeRaw(
      `INSERT INTO access_handovers (id, member_id, owner_id, plan_hash, choices, items, commits, state) VALUES ($1, 'smoke-readHandoverRow-member', 'smoke-owner', $2, '{"k":1}'::jsonb, '[{"kind":"rule"}]'::jsonb, ARRAY['c1'], 'applied')`,
      [id, hash],
    );
    const byId = await engine.readHandoverRow('id', id);
    expect(byId).toMatchObject({ id, member_id: 'smoke-readHandoverRow-member', owner_id: 'smoke-owner', plan_hash: hash, state: 'applied', undone_at: null, undo_of: null });
    expect(byId!.choices).toEqual({ k: 1 });
    expect(byId!.items).toEqual([{ kind: 'rule' }]);
    expect(byId!.commits).toEqual(['c1']);
    expect((await engine.readHandoverRow('plan_hash', hash))?.id).toBe(id);
    expect(await engine.readHandoverRow('plan_hash', 'smoke-readHandoverRow-absent')).toBeNull();
  },
// end smoke: readHandoverRow
// smoke: readHeldConceptRows
  readHeldConceptRows: async () => {
    // Every held concept is listed by source then slug with its private flag (a concept not stated world-visible is private); a live concept is not listed.
    const prefix = 'smoke/readheldconceptrows/';
    const concept = (title: string, visibility?: string) => ({
      type: 'concept' as const, title, compiled_truth: `${title} narrative.`, frontmatter: { synthesized_by: 'synthesize_concepts:v1', ...(visibility ? { visibility } : {}) },
    });
    await engine.putPage(`${prefix}b-world`, concept('b-world', 'world'));
    await engine.putPage(`${prefix}a-plain`, concept('a-plain'));
    await engine.putPage(`${prefix}c-live`, concept('c-live', 'world'));
    const ids: number[] = [];
    for (const name of ['b-world', 'a-plain']) ids.push(Number((await engine.getPage(`${prefix}${name}`))!.id));
    const mine = async () => (await engine.readHeldConceptRows()).filter((r) => r.slug.startsWith(prefix));
    expect(await mine()).toEqual([]);
    for (const [i, name] of ['b-world', 'a-plain'].entries()) {
      await engine.softDeletePage(`${prefix}${name}`);
      await engine.markNeedsRederive('pages', [String(ids[i])], 'default', null, 'input_purged', [String(ids[i])]);
    }
    try {
      const rows = await mine();
      expect(rows.map((r) => [r.id, r.source_id, r.slug, r.private, r.members_private])).toEqual([
        [ids[1], 'default', `${prefix}a-plain`, true, false],
        [ids[0], 'default', `${prefix}b-world`, false, false],
      ]);
    } finally {
      for (const id of ids) await engine.executeRaw(`DELETE FROM needs_rederive WHERE derived_table = 'pages' AND derived_id = $1`, [String(id)]);
    }
    expect(await mine()).toEqual([]);
  },
// end smoke: readHeldConceptRows
// smoke: readJournalCeiling
  readJournalCeiling: async () => {
    // A source's highest request sequence as text; null for a source with no request.
    expect(await engine.readJournalCeiling('smoke-readJournalCeiling-nobody')).toBeNull();
    const source = await engine.readSourceMembership('default');
    const keys = ['smoke-readJournalCeiling-key'];
    await engine.lockPersistenceCounters(keys);
    const row = await engine.insertWriteRequest({
      principalKind: 'local_cli', principalId: 'smoke-readJournalCeiling', requestId: '5b000000-0000-4000-8000-0000000d0003', operation: 'put_page', sourceId: 'default',
      sourceIncarnation: source!.incarnation, pageId: null, slug: 'smoke/readJournalCeiling/page', worktreeId: null, topologyGeneration: null, digest: 'f'.repeat(64),
      intent: { kind: 'put_page' }, authority: { scopes: ['write'] }, intentBytes: 10, terminalReservation: 4096, targetKind: 'page', protocolVersion: 1,
      admitterVersion: 'smoke', admitterHostId: null, counterKeys: keys, clientRequestId: null, state: 'queued', deferredRefreshId: null,
    });
    const ceiling = await engine.readJournalCeiling('default');
    expect(ceiling).toMatch(/^\d+$/);
    expect(ceiling).toBe(String(row.sequence));
  },
// end smoke: readJournalCeiling
// smoke: readLastUndoneHandoverId
  readLastUndoneHandoverId: async () => {
    // The member's most recently undone handover id (by undone_at); applied ones and other members' handovers do not count; null for none.
    const member = 'smoke-readlastundonehandoverid-member';
    expect(await engine.readLastUndoneHandoverId(member)).toBeNull();
    const add = (id: string, state: string, undone: string | null, who: string) =>
      engine.executeRaw(
        `INSERT INTO access_handovers (id, member_id, plan_hash, state, undone_at) VALUES ($1, $2, $3, $4, $5::timestamptz)`,
        [id, who, `${id}-hash`, state, undone],
      );
    await add('smoke-readlastundonehandoverid-applied', 'applied', null, member);
    expect(await engine.readLastUndoneHandoverId(member)).toBeNull();
    await add('smoke-readlastundonehandoverid-old', 'undone', '2026-01-01T00:00:00Z', member);
    await add('smoke-readlastundonehandoverid-new', 'undone', '2026-02-01T00:00:00Z', member);
    await add('smoke-readlastundonehandoverid-other', 'undone', '2026-03-01T00:00:00Z', 'smoke-readlastundonehandoverid-other-member');
    expect(await engine.readLastUndoneHandoverId(member)).toBe('smoke-readlastundonehandoverid-new');
  },
// end smoke: readLastUndoneHandoverId
// smoke: readMeetingPage
  readMeetingPage: async () => {
    // The live page of the source whose frontmatter meeting_id matches, lowest id first, as { slug, source_path }; tombstones and other meetings read null.
    const first = 'smoke/readmeetingpage/first';
    const second = 'smoke/readmeetingpage/second';
    const meeting = 'smoke-readMeetingPage-meeting';
    expect(await engine.readMeetingPage('default', meeting)).toBeNull();
    await engine.putPage(first, { type: 'note', title: 'First', compiled_truth: 'first meeting.', frontmatter: { meeting_id: meeting } });
    await engine.putPage(second, { type: 'note', title: 'Second', compiled_truth: 'second meeting.', frontmatter: { meeting_id: meeting } });
    await engine.executeRaw(`UPDATE pages SET source_path = 'meetings/first.md' WHERE source_id = 'default' AND slug = $1`, [first]);
    expect(await engine.readMeetingPage('default', meeting)).toEqual({ slug: first, source_path: 'meetings/first.md' });
    expect(await engine.readMeetingPage('default', 'smoke-readMeetingPage-other')).toBeNull();
    expect(await engine.readMeetingPage('smoke-readmeetingpage-nosource', meeting)).toBeNull();
    await engine.softDeletePage(first);
    expect(await engine.readMeetingPage('default', meeting)).toEqual({ slug: second, source_path: null });
  },
// end smoke: readMeetingPage
// smoke: readNotifierLease
  readNotifierLease: async () => {
    // Reads the host's notifier lease row (owner, fence, resident kind, pid, expiry and whether it is still live), null for a host with none; an expired lease reads not live and a takeover bumps the fence.
    const host = 'smoke-readNotifierLease-host';
    try {
      expect(await engine.readNotifierLease(host)).toBeNull();
      expect(await engine.claimNotifierLease({ hostId: host, ownerId: 'owner-a', kind: 'serve', pid: 4242, leaseMs: 60_000 })).toEqual({ owner: true, fence: 1 });
      const live = (await engine.readNotifierLease(host))!;
      expect(live).toMatchObject({ owner_id: 'owner-a', fence: 1, resident_kind: 'serve', pid: 4242, live: true });
      expect(Date.parse(live.expires_at)).toBeGreaterThan(Date.now() + 30_000);
      expect(Date.parse(live.expires_at)).toBeLessThan(Date.now() + 61_000);
      await engine.executeRaw(`UPDATE sync_notifier_leases SET expires_at = now() - interval '1 second' WHERE host_id = $1`, [host]);
      expect(await engine.readNotifierLease(host)).toMatchObject({ owner_id: 'owner-a', fence: 1, live: false });
      expect(await engine.claimNotifierLease({ hostId: host, ownerId: 'owner-b', kind: 'cli', pid: 77, leaseMs: 60_000 })).toEqual({ owner: true, fence: 2 });
      expect(await engine.readNotifierLease(host)).toMatchObject({ owner_id: 'owner-b', fence: 2, resident_kind: 'cli', pid: 77, live: true });
      expect(await engine.readNotifierLease('smoke-readNotifierLease-other-host')).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM sync_notifier_leases WHERE host_id LIKE 'smoke-readNotifierLease-%'`);
    }
  },
// end smoke: readNotifierLease
// smoke: readNotifierSources
  readNotifierSources: async () => {
    // Reads the commit notifier's per-source rows of the given sources (every row for null) in source id order, with timestamps as ISO text; an unlisted or empty list gives nothing.
    const [a, b, none] = ['a', 'b', 'none'].map((n) => `smoke-readnotifiersources-${n}`) as [string, string, string];
    try {
      await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ($1, $1), ($2, $2), ($3, $3)`, [b, a, none]);
      await engine.executeRaw(
        `INSERT INTO sync_notifier_sources (source_id, state, reason, attempts, last_error_code, last_error, observed_head, observed_at, detection_mode, owner_host_id, owner_kind, owner_pid)
         VALUES ($1, 'retry', 'git_busy', 3, 'E_BUSY', 'repo busy', 'head-b', '2026-01-02T03:04:05Z', 'poll', 'host-b', 'serve', 99)`, [b]);
      await engine.executeRaw(`INSERT INTO sync_notifier_sources (source_id, state, first_due_at) VALUES ($1, 'due', '2026-01-01T00:00:00Z')`, [a]);
      const rows = await engine.readNotifierSources([b, a]);
      expect(rows.map((r) => r.source_id)).toEqual([a, b]);
      expect(rows[0]).toMatchObject({ source_id: a, state: 'due', reason: null, first_due_at: '2026-01-01T00:00:00.000Z', attempts: 0, next_retry_at: null, last_error: null, observed_head: null, detection_mode: null, owner_pid: null });
      expect(rows[1]).toMatchObject({ source_id: b, state: 'retry', reason: 'git_busy', first_due_at: null, attempts: 3, last_error_code: 'E_BUSY', last_error: 'repo busy',
        observed_head: 'head-b', observed_at: '2026-01-02T03:04:05.000Z', detection_mode: 'poll', owner_host_id: 'host-b', owner_kind: 'serve', owner_pid: 99 });
      expect((await engine.readNotifierSources([a])).map((r) => r.source_id)).toEqual([a]);
      expect(await engine.readNotifierSources([none])).toEqual([]);
      expect(await engine.readNotifierSources([])).toEqual([]);
      expect((await engine.readNotifierSources(null)).filter((r) => r.source_id.startsWith('smoke-readnotifiersources-')).map((r) => r.source_id)).toEqual([a, b]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id LIKE 'smoke-readnotifiersources-%'`);
    }
  },
// end smoke: readNotifierSources
// smoke: readOauthAccessTokenRows
  readOauthAccessTokenRows: async () => {
    // An access token's row joined to its live client (rung 0 is the full read, rung 4 the narrowest): refresh tokens, unknown hashes and deleted clients read no row.
    const now = Math.floor(Date.now() / 1000);
    const client = 'smoke-readoauthaccesstokenrows-client';
    await engine.insertOauthClient({ client_id: client, client_name: 'smoke readOauthAccessTokenRows', scope: 'read write', client_id_issued_at: now });
    const token = (hash: string, type: 'access' | 'refresh') =>
      engine.executeRaw(
        `INSERT INTO oauth_tokens (token_hash, token_type, client_id, scopes, expires_at, resource, created_at) VALUES ($1, $2, $3, $4::text[], $5, $6, to_timestamp($7))`,
        [hash, type, client, ['read'], now + 3600, 'https://smoke.example/mcp', now],
      );
    await token('smoke-readoauthaccesstokenrows-access', 'access');
    await token('smoke-readoauthaccesstokenrows-refresh', 'refresh');
    const rows = await engine.readOauthAccessTokenRows('smoke-readoauthaccesstokenrows-access', 0);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ client_id: client, scopes: ['read'], client_name: 'smoke readOauthAccessTokenRows', current_scopes: 'read write', resource: 'https://smoke.example/mcp' });
    expect(Number(rows[0].expires_at)).toBe(now + 3600);
    const narrow = await engine.readOauthAccessTokenRows('smoke-readoauthaccesstokenrows-access', 4);
    expect(narrow).toHaveLength(1);
    expect(narrow[0]).toMatchObject({ client_id: client, scopes: ['read'], client_name: 'smoke readOauthAccessTokenRows' });
    expect(await engine.readOauthAccessTokenRows('smoke-readoauthaccesstokenrows-refresh', 0)).toEqual([]);
    expect(await engine.readOauthAccessTokenRows('smoke-readoauthaccesstokenrows-absent', 0)).toEqual([]);
    expect(await engine.deleteOAuthClient(client)).toEqual({ client_id: client, client_name: 'smoke readOauthAccessTokenRows' });
    expect(await engine.readOauthAccessTokenRows('smoke-readoauthaccesstokenrows-access', 0)).toEqual([]);
  },
// end smoke: readOauthAccessTokenRows
// smoke: readOauthClientColumns
  readOauthClientColumns: async () => {
    // Which optional oauth_clients columns this brain has: every probed column of a fresh schema; each probe lists only its own column set.
    const preflight = (await engine.readOauthClientColumns('preflight')).sort();
    expect(preflight).toEqual(['deleted_at', 'federated_read', 'source_id', 'surface', 'token_ttl']);
    const grant = await engine.readOauthClientColumns('grant');
    expect(new Set(grant).size).toBe(grant.length);
    expect(grant).toEqual(expect.arrayContaining(['grant_revision', 'allowed_operations', 'grant_profile', 'surface', 'token_ttl', 'source_id', 'federated_read', 'bound_tools']));
    expect(grant).not.toContain('deleted_at');
  },
// end smoke: readOauthClientColumns
// smoke: readOauthCodeChallenge
  readOauthCodeChallenge: async () => {
    // The PKCE challenge of an unexpired code of this client; an expired code, another client's code and a deleted client's code read null.
    const now = Math.floor(Date.now() / 1000);
    const [a, b] = ['smoke-readoauthcodechallenge-a', 'smoke-readoauthcodechallenge-b'];
    for (const id of [a, b]) await engine.insertOauthClient({ client_id: id, client_name: id, scope: 'read', client_id_issued_at: now });
    const code = (hash: string, client: string, challenge: string, expires: number) =>
      engine.insertOauthCode({
        code_hash: hash, client_id: client, scopes: ['read'], code_challenge: challenge, code_challenge_method: 'S256',
        redirect_uri: 'https://smoke.example/cb', state: null, resource: null, expires_at: expires,
      });
    await code('smoke-readoauthcodechallenge-live', a, 'challenge-live', now + 600);
    await code('smoke-readoauthcodechallenge-old', a, 'challenge-old', now - 10);
    expect(await engine.readOauthCodeChallenge('smoke-readoauthcodechallenge-live', a, now)).toBe('challenge-live');
    expect(await engine.readOauthCodeChallenge('smoke-readoauthcodechallenge-old', a, now)).toBeNull();
    expect(await engine.readOauthCodeChallenge('smoke-readoauthcodechallenge-live', b, now)).toBeNull();
    expect(await engine.readOauthCodeChallenge('smoke-readoauthcodechallenge-absent', a, now)).toBeNull();
    await engine.deleteOAuthClient(a);
    expect(await engine.readOauthCodeChallenge('smoke-readoauthcodechallenge-live', a, now)).toBeNull();
  },
// end smoke: readOauthCodeChallenge
// smoke: readPageDatabaseOnlyReason
  readPageDatabaseOnlyReason: async () => {
    // The page's database_only_reason, live or tombstone; null for a page with none and for no such page.
    const slug = 'smoke/readpagedatabaseonlyreason/page';
    expect(await engine.readPageDatabaseOnlyReason('default', slug)).toBeNull();
    await engine.putPage(slug, { type: 'note', title: 'Database only', compiled_truth: 'no file.' });
    expect(await engine.readPageDatabaseOnlyReason('default', slug)).toBeNull();
    await engine.executeRaw(`UPDATE pages SET database_only_reason = 'smoke_reason' WHERE source_id = 'default' AND slug = $1`, [slug]);
    expect(await engine.readPageDatabaseOnlyReason('default', slug)).toBe('smoke_reason');
    await engine.softDeletePage(slug);
    expect(await engine.readPageDatabaseOnlyReason('default', slug)).toBe('smoke_reason');
    expect(await engine.readPageDatabaseOnlyReason('smoke-readpagedatabaseonlyreason-nosource', slug)).toBeNull();
  },
// end smoke: readPageDatabaseOnlyReason
// smoke: readPageFileAliases
  readPageFileAliases: async () => {
    // The recorded source_path and source_uri of the page, soft-deleted or live, as one row; no row for no such page.
    const slug = 'smoke/readpagefilealiases/page';
    expect(await engine.readPageFileAliases('default', slug)).toEqual([]);
    await engine.putPage(slug, { type: 'note', title: 'Aliases', compiled_truth: 'aliased.' });
    expect(await engine.readPageFileAliases('default', slug)).toEqual([{ source_path: null, source_uri: null }]);
    await engine.executeRaw(`UPDATE pages SET source_path = 'notes/aliased.md', source_uri = 'file:///notes/aliased.md' WHERE source_id = 'default' AND slug = $1`, [slug]);
    expect(await engine.readPageFileAliases('default', slug)).toEqual([{ source_path: 'notes/aliased.md', source_uri: 'file:///notes/aliased.md' }]);
    await engine.softDeletePage(slug);
    expect(await engine.readPageFileAliases('default', slug)).toEqual([{ source_path: 'notes/aliased.md', source_uri: 'file:///notes/aliased.md' }]);
    expect(await engine.readPageFileAliases('smoke-readpagefilealiases-nosource', slug)).toEqual([]);
  },
// end smoke: readPageFileAliases
// smoke: readPageHiddenFromWriter
  readPageHiddenFromWriter: async () => {
    // Whether some row of the slug, live or soft-deleted, fails the writer's read policy (member access, then privacy when asked); false for no row.
    const policy = { identities: [['member:smoke-bob']], satisfiedRuleIds: [], folderCoverage: [], owner: false, labelledOnly: false };
    const put = (name: string, frontmatter: Record<string, unknown>) =>
      engine.putPage(`smoke/readpagehiddenfromwriter/${name}`, { type: 'note', title: name, compiled_truth: `${name} fixture.`, frontmatter });
    await put('open', {});
    await put('names-bob', { readable_by: ['smoke-bob'] });
    await put('names-alice', { readable_by: ['smoke-alice'] });
    await put('private', { visibility: 'private' });
    await put('gone-names-alice', { readable_by: ['smoke-alice'] });
    await engine.softDeletePage('smoke/readpagehiddenfromwriter/gone-names-alice');
    const hidden = (name: string, hidePrivate: boolean) => engine.readPageHiddenFromWriter('default', `smoke/readpagehiddenfromwriter/${name}`, policy, hidePrivate);
    expect(await hidden('open', true)).toBe(false);
    expect(await hidden('names-bob', true)).toBe(false);
    expect(await hidden('names-alice', true)).toBe(true);
    expect(await hidden('gone-names-alice', true)).toBe(true);
    expect(await hidden('private', true)).toBe(true);
    expect(await hidden('private', false)).toBe(false);
    expect(await hidden('absent', true)).toBe(false);
    expect(await engine.readPageHiddenFromWriter('smoke-readpagehiddenfromwriter-nosource', 'smoke/readpagehiddenfromwriter/names-alice', policy, true)).toBe(false);
  },
// end smoke: readPageHiddenFromWriter
// smoke: readPagePrivacyHidden
  readPagePrivacyHidden: async () => {
    // Whether the live page fails the privacy part of the remote read policy (visibility: private hides); null for no live page, a tombstone included.
    const base = 'smoke/readpageprivacyhidden';
    await engine.putPage(`${base}/open`, { type: 'note', title: 'Open', compiled_truth: 'open.' });
    await engine.putPage(`${base}/private`, { type: 'note', title: 'Private', compiled_truth: 'private.', frontmatter: { visibility: 'private' } });
    await engine.putPage(`${base}/gone`, { type: 'note', title: 'Gone', compiled_truth: 'gone.', frontmatter: { visibility: 'private' } });
    await engine.softDeletePage(`${base}/gone`);
    expect(await engine.readPagePrivacyHidden('default', `${base}/open`)).toBe(false);
    expect(await engine.readPagePrivacyHidden('default', `${base}/private`)).toBe(true);
    expect(await engine.readPagePrivacyHidden('default', `${base}/gone`)).toBeNull();
    expect(await engine.readPagePrivacyHidden('default', `${base}/absent`)).toBeNull();
  },
// end smoke: readPagePrivacyHidden
// smoke: readPageSynopses
  readPageSynopses: async () => {
    // Hydrates the named refs that are live, sealed (served) and readable: id, slug, source, title, type and the body prefix; unsealed, deleted and private (when excluded) pages drop out.
    const base = 'smoke/readpagesynopses';
    const put = async (name: string, sealed: boolean, frontmatter: Record<string, unknown> = {}) => {
      await engine.putPage(`${base}/${name}`, { type: 'note', title: `Title ${name}`, compiled_truth: `Body of ${name}.`, frontmatter });
      if (sealed) await engine.sealChunks(`${base}/${name}`, [{ chunk_index: 0, chunk_text: `Body of ${name}.`, chunk_source: 'compiled_truth' }]);
    };
    await put('open', true);
    await put('private', true, { visibility: 'private' });
    await put('unsealed', false);
    await put('gone', true);
    await engine.softDeletePage(`${base}/gone`);
    const refs = ['open', 'private', 'unsealed', 'gone', 'missing'].map((name) => ({ source_id: 'default', slug: `${base}/${name}` }));
    const openId = Number((await engine.getPage(`${base}/open`))!.id);
    const read = async (policy?: Parameters<PGLiteEngine['readPageSynopses']>[1]) =>
      (await engine.readPageSynopses(refs, policy)).sort((a, b) => a.slug.localeCompare(b.slug));
    const all = await read();
    expect(all.map((r) => r.slug)).toEqual([`${base}/open`, `${base}/private`]);
    expect(all[0]).toMatchObject({ page_id: openId, source_id: 'default', title: 'Title open', type: 'note' });
    expect(all[0].synopsis).toContain('Body of open.');
    expect((await read({ excludePrivate: true })).map((r) => r.slug)).toEqual([`${base}/open`]);
    expect(await read({ sourceId: 'smoke-readpagesynopses-nosource' })).toEqual([]);
    expect(await engine.readPageSynopses([], { sourceId: 'default' })).toEqual([]);
  },
// end smoke: readPageSynopses
// smoke: readPageTombstoneSourcePath
  readPageTombstoneSourcePath: async () => {
    // A tombstone (soft-deleted page) reads { source_path } with its recorded path; a live page and an absent page read null.
    const slug = 'smoke/readpagetombstonesourcepath/page';
    expect(await engine.readPageTombstoneSourcePath('default', slug)).toBeNull();
    await engine.putPage(slug, { type: 'note', title: 'Tombstone', compiled_truth: 'to be deleted.' });
    await engine.executeRaw(`UPDATE pages SET source_path = 'notes/tombstone.md' WHERE source_id = 'default' AND slug = $1`, [slug]);
    expect(await engine.readPageTombstoneSourcePath('default', slug)).toBeNull();
    await engine.softDeletePage(slug);
    expect(await engine.readPageTombstoneSourcePath('default', slug)).toEqual({ source_path: 'notes/tombstone.md' });
    expect(await engine.readPageTombstoneSourcePath('smoke-readpagetombstonesourcepath-nosource', slug)).toBeNull();
  },
// end smoke: readPageTombstoneSourcePath
// smoke: readPagesRowEstimate
  readPagesRowEstimate: async () => {
    // The planner's estimate of the pages table's rows: a non-negative number (0 before statistics) that equals the row count right after ANALYZE.
    const before = await engine.readPagesRowEstimate();
    expect(typeof before).toBe('number');
    expect(before).toBeGreaterThanOrEqual(0);
    await engine.executeRaw('ANALYZE pages');
    const [{ n }] = await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM pages');
    expect(await engine.readPagesRowEstimate()).toBe(n);
  },
// end smoke: readPagesRowEstimate
// smoke: readProjectionBacklog
  readProjectionBacklog: async () => {
    // Counts the projection queue by class in the read scope; a page with an unsealed chunk adds one pending job and a failed rebuild adds one failed.
    const slug = 'smoke/readprojectionbacklog/page';
    const before = await engine.readProjectionBacklog({ sourceId: 'default' });
    expect(before.as_of).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d/);
    await engine.putPage(slug, { type: 'note', title: 'Backlog', compiled_truth: 'A backlog passage about herons.', timeline: '' });
    await engine.upsertChunks(slug, [{ chunk_index: 0, chunk_text: 'A backlog passage about herons.', chunk_source: 'compiled_truth' }]);
    const queued = (await engine.listQueuedPageProjections({ limit: 1000 })).filter(j => j.slug === slug);
    expect(queued.length).toBe(1);
    const after = await engine.readProjectionBacklog({ sourceId: 'default' });
    expect(after.pending - before.pending).toBe(1);
    expect(after.failed).toBe(before.failed);
    expect(after.oldest_age_seconds).not.toBeNull();
    expect(after.oldest_age_seconds!).toBeGreaterThanOrEqual(0);
    await engine.softDeletePage(slug);
    const gone = await engine.readProjectionBacklog({ sourceId: 'default' });
    expect(gone.pending).toBe(before.pending);
    expect((await engine.readProjectionBacklog({ sourceId: 'smoke-readprojectionbacklog-nosource' })).pending).toBe(0);
  },
// end smoke: readProjectionBacklog
// smoke: readProjectionJobReason
  readProjectionJobReason: async () => {
    // The reason of the queued projection job at (incarnation, slug, revision); null when no such job is queued.
    const slug = 'smoke/readprojectionjobreason/page';
    await engine.putPage(slug, { type: 'note', title: 'Reason', compiled_truth: 'A reason passage.', timeline: '' });
    await engine.upsertChunks(slug, [{ chunk_index: 0, chunk_text: 'A reason passage.', chunk_source: 'compiled_truth' }]);
    const job = (await engine.listQueuedPageProjections({ limit: 1000 })).find(j => j.slug === slug)!;
    expect(job).toBeDefined();
    const key = { sourceIncarnation: job.source_incarnation, slug, revision: job.revision };
    const reason = await engine.readProjectionJobReason(key);
    expect(reason).toBe('canonical_change');
    expect(await engine.readProjectionJobReason({ ...key, revision: '00000000-0000-4000-8000-0000000000aa' })).toBeNull();
    expect(await engine.readProjectionJobReason({ ...key, slug: `${slug}-other` })).toBeNull();
  },
// end smoke: readProjectionJobReason
// smoke: readRetiredChunkVectors
  readRetiredChunkVectors: async () => {
    // The visible chunk rows of the given occurrences that store a vector in the column, in chunk order; an empty list or a vectorless chunk reads nothing.
    const slug = 'smoke/readretiredchunkvectors/page';
    const page = await engine.putPage(slug, { type: 'note', title: 'Vectors', compiled_truth: 'Vector one. Vector two.', timeline: '' });
    const id = Number(page.id);
    const model = 'openai:text-embedding-3-large';
    await engine.sealChunks(slug, [
      { chunk_index: 0, chunk_text: 'Vector one.', chunk_source: 'compiled_truth', embedding: unitEmbedding(), model, token_count: 3 },
      { chunk_index: 1, chunk_text: 'Vector two.', chunk_source: 'compiled_truth', token_count: 3 },
    ]);
    await engine.executeRaw('UPDATE content_chunks SET occurrence_id = 9000 + chunk_index WHERE page_id = $1', [id]);
    const occurrences = await engine.executeRaw<{ chunk_index: number; occurrence_id: string }>('SELECT chunk_index, occurrence_id FROM content_chunks WHERE page_id = $1 ORDER BY chunk_index', [id]);
    expect(occurrences.length).toBe(2);
    const all = occurrences.map(r => Number(r.occurrence_id));
    const rows = await engine.readRetiredChunkVectors(id, all, 'embedding');
    expect(rows.length).toBe(1);
    expect(rows[0]!.chunk_text).toBe('Vector one.');
    expect(rows[0]!.model).toBe(model);
    expect(rows[0]!.slug).toBe(slug);
    expect(rows[0]!.source_id).toBe('default');
    expect(await engine.readRetiredChunkVectors(id, [], 'embedding')).toEqual([]);
    expect(await engine.readRetiredChunkVectors(id, [all[1]!], 'embedding')).toEqual([]);
    expect(await engine.readRetiredChunkVectors(id, all, 'embedding_image')).toEqual([]);
  },
// end smoke: readRetiredChunkVectors
// smoke: readSeedTitleSlugs
  readSeedTitleSlugs: async () => {
    // At most two slugs of live pages of the listed types in the source whose title equals the given one case-insensitively; soft-deleted and other-type pages are not seeds.
    const base = 'smoke/readseedtitleslugs';
    const put = (name: string, title: string, type: 'company' | 'person' | 'concept' = 'company') =>
      engine.putPage(`${base}/${name}`, { type, title, compiled_truth: `${title} fixture.`, timeline: '' });
    await put('acme', 'Smoke Seed Acme');
    await put('acme-person', 'smoke seed acme', 'person');
    await put('gone', 'Smoke Seed Gone');
    await engine.softDeletePage(`${base}/gone`);
    await put('w-a', 'Smoke Seed Widget');
    await put('w-b', 'SMOKE SEED WIDGET');
    await put('w-c', 'smoke seed widget');
    const read = async (title: string, types = ['company']) => [...(await engine.readSeedTitleSlugs('default', types, title))].sort();
    expect(await read('SMOKE SEED ACME')).toEqual([`${base}/acme`]);
    expect(await read('smoke seed acme', ['company', 'person'])).toEqual([`${base}/acme`, `${base}/acme-person`]);
    expect(await read('smoke seed acme', ['concept'])).toEqual([]);
    expect(await read('Smoke Seed Gone')).toEqual([]);
    expect((await read('smoke seed widget')).length).toBe(2);
    expect(await engine.readSeedTitleSlugs('smoke-readseedtitleslugs-nosource', ['company'], 'Smoke Seed Acme')).toEqual([]);
  },
// end smoke: readSeedTitleSlugs
// smoke: readSegmentChunkInputHashes
  readSegmentChunkInputHashes: async () => {
    // The recorded embedding input hash of a page's live chunk rows at the given indexes; unknown indexes and an empty list read nothing.
    const slug = 'smoke/readsegmentchunkinputhashes/page';
    const page = await engine.putPage(slug, { type: 'note', title: 'Hashes', compiled_truth: 'Hash one. Hash two.', timeline: '' });
    const id = Number(page.id);
    await engine.sealChunks(slug, [
      { chunk_index: 0, chunk_text: 'Hash one.', chunk_source: 'compiled_truth', token_count: 3 },
      { chunk_index: 1, chunk_text: 'Hash two.', chunk_source: 'compiled_truth', token_count: 3 },
    ]);
    await engine.executeRaw(`UPDATE content_chunks SET embedding_input_hash = 'smoke-hash-' || chunk_index WHERE page_id = $1`, [id]);
    const rows = (await engine.readSegmentChunkInputHashes(id, [0, 1, 7])).map(r => ({ chunk_index: Number(r.chunk_index), embedding_input_hash: r.embedding_input_hash }));
    rows.sort((a, b) => a.chunk_index - b.chunk_index);
    expect(rows).toEqual([{ chunk_index: 0, embedding_input_hash: 'smoke-hash-0' }, { chunk_index: 1, embedding_input_hash: 'smoke-hash-1' }]);
    expect((await engine.readSegmentChunkInputHashes(id, [1])).map(r => r.embedding_input_hash)).toEqual(['smoke-hash-1']);
    expect(await engine.readSegmentChunkInputHashes(id, [])).toEqual([]);
    expect(await engine.readSegmentChunkInputHashes(id + 987_654, [0])).toEqual([]);
  },
// end smoke: readSegmentChunkInputHashes
// smoke: readSegmentedLivePage
  readSegmentedLivePage: async () => {
    // A page's storage class, generation, title, type and body flags, deleted or not; null when there is no such page.
    const slug = 'smoke/readsegmentedlivepage/page';
    const page = await engine.putPage(slug, { type: 'note', title: 'Live Row', compiled_truth: 'Live row body.', timeline: '' });
    const id = Number(page.id);
    const row = await engine.readSegmentedLivePage(id);
    expect(row).toMatchObject({ body_storage: 'inline', title: 'Live Row', type: 'note' });
    expect(Number(row!.id)).toBe(id);
    expect(Number(row!.body_generation)).toBe(0);
    await engine.softDeletePage(slug);
    expect((await engine.readSegmentedLivePage(id))?.title).toBe('Live Row');
    expect(await engine.readSegmentedLivePage(id + 987_654)).toBeNull();
  },
// end smoke: readSegmentedLivePage
// smoke: readSegmentedRechunkPage
  readSegmentedRechunkPage: async () => {
    // Reads a segmented page as a re-chunk needs it (slug, source, chunker version, generation, sizes, sealed flag), deleted or not; an inline page and a missing id give null.
    const slug = (n: string) => `smoke/readsegmentedrechunkpage/${n}`;
    const add = async (n: string, storage: 'segmented' | 'inline', extra = '') => Number((await engine.executeRaw<{ id: number }>(
      storage === 'segmented'
        ? `INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, body_storage, body_bytes, body_generation, chunker_version, content_hash ${extra ? ', deleted_at' : ''})
           VALUES ('default', $1, 'note', $2, NULL, NULL, 'segmented', 120, 3, 4, 'smoke-hash' ${extra ? ', now()' : ''}) RETURNING id`
        : `INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline) VALUES ('default', $1, 'note', $2, 'x', '') RETURNING id`, [slug(n), `Smoke ${n}`]))[0]!.id);
    try {
      const live = await add('live', 'segmented');
      const gone = await add('gone', 'segmented', 'deleted');
      const inline = await add('inline', 'inline');
      const page = (await engine.readSegmentedRechunkPage(live))!;
      expect(page).toMatchObject({ slug: slug('live'), source_id: 'default', title: 'Smoke live', type: 'note', chunker_version: 4, content_hash: 'smoke-hash', deleted_at: null });
      expect([Number(page.id), Number(page.body_generation), Number(page.body_bytes)]).toEqual([live, 3, 120]);
      expect(typeof page.sealed).toBe('boolean');
      expect(typeof page.knowledge_revision).toBe('string');
      expect(typeof page.updated_us).toBe('string');
      const deleted = (await engine.readSegmentedRechunkPage(gone))!;
      expect(deleted.slug).toBe(slug('gone'));
      expect(deleted.deleted_at).not.toBeNull();
      expect(await engine.readSegmentedRechunkPage(inline)).toBeNull();
      expect(await engine.readSegmentedRechunkPage(Math.max(live, gone, inline) + 100000)).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE slug LIKE 'smoke/readsegmentedrechunkpage/%'`);
    }
  },
// end smoke: readSegmentedRechunkPage
// smoke: readSegmentedRewritePage
  readSegmentedRewritePage: async () => {
    // A page as a live fence rewrite reads it, deleted or not: slug, source, storage, generation and its tags sorted bytewise; null for no such page.
    const slug = 'smoke/readsegmentedrewritepage/page';
    const page = await engine.putPage(slug, { type: 'note', title: 'Rewrite Row', compiled_truth: 'Rewrite row body.', timeline: '' });
    const id = Number(page.id);
    for (const tag of ['smoke-b', 'smoke-a', 'Smoke-C']) await engine.addTag(slug, tag);
    const row = await engine.readSegmentedRewritePage(id);
    expect(row).toMatchObject({ slug, source_id: 'default', title: 'Rewrite Row', type: 'note', body_storage: 'inline', deleted_at: null });
    expect(Number(row!.body_generation)).toBe(0);
    expect(row!.tags).toEqual(['Smoke-C', 'smoke-a', 'smoke-b']);
    await engine.softDeletePage(slug);
    expect((await engine.readSegmentedRewritePage(id))?.deleted_at).not.toBeNull();
    expect(await engine.readSegmentedRewritePage(id + 987_654)).toBeNull();
  },
// end smoke: readSegmentedRewritePage
// smoke: readSessionCursor
  readSessionCursor: async () => {
    // Reads a session's cursor (standing entities, surfaced slugs, wake time at microsecond precision) by source, client and session, null for a session that has none; the wake time is null until one is stored.
    const client = 'smoke-readSessionCursor';
    try {
      expect(await engine.readSessionCursor('default', client, 's')).toBeNull();
      await engine.executeRaw(
        `INSERT INTO session_context_state (source_id, client_id, session_id, standing_entities, surfaced_slugs, last_wake_at)
         VALUES ('default', $1, 's', '["people/alice-example","companies/acme-example"]'::jsonb, '["notes/a"]'::jsonb, '2026-11-19T01:02:03.123456Z')`, [client]);
      await engine.executeRaw(`INSERT INTO session_context_state (source_id, client_id, session_id) VALUES ('default', $1, 'fresh')`, [client]);
      expect(await engine.readSessionCursor('default', client, 's')).toEqual({
        standing_entities: ['people/alice-example', 'companies/acme-example'], surfaced_slugs: ['notes/a'], last_wake_at: '2026-11-19T01:02:03.123456Z' });
      expect(await engine.readSessionCursor('default', client, 'fresh')).toEqual({ standing_entities: [], surfaced_slugs: [], last_wake_at: null });
      expect(await engine.readSessionCursor('default', `${client}-other`, 's')).toBeNull();
      expect(await engine.readSessionCursor('smoke-readSessionCursor-no-source', client, 's')).toBeNull();
      await engine.executeRaw(`UPDATE session_context_state SET last_wake_at = '2026-11-19T09:00:00.5+08:00' WHERE client_id = $1 AND session_id = 's'`, [client]);
      expect((await engine.readSessionCursor('default', client, 's'))!.last_wake_at).toBe('2026-11-19T01:00:00.500000Z');
    } finally {
      await engine.executeRaw(`DELETE FROM session_context_state WHERE client_id LIKE 'smoke-readSessionCursor%'`);
    }
  },
// end smoke: readSessionCursor
// smoke: readSharedSkillRevision
  readSharedSkillRevision: async () => {
    // Reads one stored shared-skill revision by source, incarnation, pack, name and revision (metadata and files as stored); a deleted revision, another key part and a malformed uuid (22P02) are refused or give undefined.
    const key = { sourceId: 'smoke-readSharedSkillRevision', incarnation: '5e000000-0000-4000-8000-0000000c0001', packId: 'pack', name: 'notes', revision: '5e000000-0000-4000-8000-0000000c0002' };
    const goneRevision = '5e000000-0000-4000-8000-0000000c0003';
    const metadata = { description: 'Take notes.', private: false };
    const files = [{ path: 'skills/notes/SKILL.md', file_class: 'prose', media_type: 'text/markdown', size: 5, content: 'Tm90ZXM=' }];
    const store = (revision: string, deleted: boolean) => engine.transaction(async (tx) => {
      // The publication guard refuses a revision outside a coordinated write; replica mode skips the trigger for this transaction only.
      await tx.executeRaw('SET LOCAL session_replication_role = replica');
      await tx.executeRaw(
        `INSERT INTO shared_skill_revisions (source_id, source_incarnation, pack_id, name, revision, metadata, files, deleted, policy_epoch, request_id)
         VALUES ($1, $2::uuid, $3, $4, $5::uuid, $6::text::jsonb, $7::text::jsonb, $8, 'epoch-1', '5e000000-0000-4000-8000-0000000c0004'::uuid)`,
        [key.sourceId, key.incarnation, key.packId, key.name, revision, JSON.stringify(metadata), JSON.stringify(files), deleted]);
    });
    try {
      expect(await engine.readSharedSkillRevision(key)).toBeUndefined();
      await store(key.revision, false);
      await store(goneRevision, true);
      const stored = (await engine.readSharedSkillRevision(key))!;
      expect(stored).toMatchObject({ source_id: key.sourceId, source_incarnation: key.incarnation, pack_id: 'pack', name: 'notes', revision: key.revision, deleted: false, policy_epoch: 'epoch-1' });
      expect(stored.metadata).toEqual(metadata as never);
      expect(stored.files).toEqual(files as never);
      expect(await engine.readSharedSkillRevision({ ...key, revision: goneRevision })).toBeUndefined();
      expect(await engine.readSharedSkillRevision({ ...key, name: 'other' })).toBeUndefined();
      expect(await engine.readSharedSkillRevision({ ...key, sourceId: 'smoke-readSharedSkillRevision-missing' })).toBeUndefined();
      await expect(engine.readSharedSkillRevision({ ...key, revision: 'not-a-uuid' })).rejects.toThrow(/invalid input syntax for type uuid/);
    } finally {
      await engine.transaction(async (tx) => {
        await tx.executeRaw('SET LOCAL session_replication_role = replica');
        await tx.executeRaw(`DELETE FROM shared_skill_revisions WHERE source_id = $1`, [key.sourceId]);
      });
    }
  },
// end smoke: readSharedSkillRevision
// smoke: readSourceMaxPageId
  readSourceMaxPageId: async () => {
    // The highest page id the source has ever kept, soft-deleted pages included; 0 for a source with no page.
    const slug = 'smoke/readsourcemaxpageid/page';
    const page = await engine.putPage(slug, { type: 'note', title: 'Max', compiled_truth: 'Max id fixture.', timeline: '' });
    const id = Number(page.id);
    const [raw] = await engine.executeRaw<{ id: string }>(`SELECT max(id) AS id FROM pages WHERE source_id = 'default'`);
    const max = await engine.readSourceMaxPageId('default');
    expect(max).toBe(Number(raw!.id));
    expect(max).toBeGreaterThanOrEqual(id);
    await engine.softDeletePage(slug);
    expect(await engine.readSourceMaxPageId('default')).toBe(max);
    expect(await engine.readSourceMaxPageId('smoke-readsourcemaxpageid-nosource')).toBe(0);
  },
// end smoke: readSourceMaxPageId
// smoke: readSyncDispatchRow
  readSyncDispatchRow: async () => {
    // The routing row of a source: its columns, claim and company-brain receipt flags and the persistence mode; an unknown id reads null columns.
    const [source] = await engine.executeRaw<{ local_path: string | null; archived: boolean; incarnation: string }>(`SELECT local_path, archived, incarnation::text AS incarnation FROM sources WHERE id = 'default'`);
    const row = await engine.readSyncDispatchRow('default');
    expect(row).toMatchObject({ id: 'default', archived: false, incarnation: source!.incarnation, local_path: source!.local_path, company_receipt: false });
    expect(typeof row!.claimed).toBe('boolean');
    expect(row!.modes.length).toBe(1);
    expect(await engine.readSyncDispatchRow('smoke-readsyncdispatchrow-nosource')).toEqual({
      id: null, archived: null, config: null, incarnation: null, local_path: null, claimed: false, company_receipt: false, modes: row!.modes });
  },
// end smoke: readSyncDispatchRow
// smoke: readWantedMarkers
  readWantedMarkers: async () => {
    // Reads the notifier's wanted markers of the given sources (every marker for null), oldest first_due_at first with source id and intent breaking ties, with timestamps as ISO text; an unlisted or empty list gives nothing.
    const [a, b, none] = ['a', 'b', 'none'].map((n) => `smoke-readwantedmarkers-${n}`) as [string, string, string];
    try {
      await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ($1, $1), ($2, $2), ($3, $3)`, [a, b, none]);
      const mark = (source: string, intent: string, head: string | null, due: string, by: string, job: number | null, generation = 1) => engine.executeRaw(
        `INSERT INTO sync_wanted_markers (source_id, intent, wanted_head, generation, first_due_at, requested_by, job_id) VALUES ($1, $2, $3, $4, $5::timestamptz, $6, $7)`, [source, intent, head, generation, due, by, job]);
      await mark(b, 'full', null, '2026-01-01T00:00:00Z', 'webhook', null);
      await mark(a, 'pull', null, '2026-01-02T00:00:00Z', 'notifier', 41, 2);
      await mark(a, 'freshness', 'head-1', '2026-01-01T00:00:00Z', 'sync_trigger', null);
      const rows = await engine.readWantedMarkers([b, a]);
      expect(rows.map((r) => `${r.source_id.slice(-1)}:${r.intent}`)).toEqual(['a:freshness', 'b:full', 'a:pull']);
      expect(rows[0]).toMatchObject({ source_id: a, intent: 'freshness', wanted_head: 'head-1', generation: 1, first_due_at: '2026-01-01T00:00:00.000Z', requested_by: 'sync_trigger', job_id: null });
      expect(rows[2]).toMatchObject({ source_id: a, intent: 'pull', wanted_head: null, generation: 2, first_due_at: '2026-01-02T00:00:00.000Z', requested_by: 'notifier', job_id: 41 });
      expect(typeof rows[0]!.updated_at).toBe('string');
      expect((await engine.readWantedMarkers([b])).map((r) => r.intent)).toEqual(['full']);
      expect(await engine.readWantedMarkers([none])).toEqual([]);
      expect(await engine.readWantedMarkers([])).toEqual([]);
      expect((await engine.readWantedMarkers(null)).filter((r) => r.source_id.startsWith('smoke-readwantedmarkers-')).length).toBe(3);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id LIKE 'smoke-readwantedmarkers-%'`);
    }
  },
// end smoke: readWantedMarkers
// smoke: readWriterDiagnosticRows
  readWriterDiagnosticRows: async () => {
    // The writer diagnostics row sets: a queued request shows as a blocker and in the queue; once failed with an error detail it is a failure unless its origin is excluded; a worktree row lists with zero counts.
    const source = await engine.readSourceMembership('default');
    const keys = ['smoke-readwriterdiagnosticrows-key'];
    const requestId = '5b000000-0000-4000-8000-0000000d0101';
    const worktreeId = '5b000000-0000-4000-8000-0000000d01a1';
    await engine.executeRaw('INSERT INTO persistence_worktrees(id) VALUES ($1::uuid)', [worktreeId]);
    try {
      await engine.lockPersistenceCounters(keys);
      const row = await engine.insertWriteRequest({
        principalKind: 'local_cli', principalId: 'smoke-readwriterdiagnosticrows', requestId, operation: 'put_page', sourceId: 'default',
        sourceIncarnation: source!.incarnation, pageId: null, slug: 'smoke/readwriterdiagnosticrows/page', worktreeId: null, topologyGeneration: null, digest: 'f'.repeat(64),
        intent: { kind: 'put_page' }, authority: { scopes: ['write'] }, intentBytes: 10, terminalReservation: 4096, targetKind: 'page', protocolVersion: 1,
        admitterVersion: 'smoke', admitterHostId: null, counterKeys: keys, clientRequestId: null, state: 'queued', deferredRefreshId: null,
      });
      const open = await engine.readWriterDiagnosticRows(null, []);
      expect(Object.keys(open).sort()).toEqual(['blockers', 'counters', 'effects', 'failures', 'queue', 'worktrees']);
      const wt = open.worktrees.find(w => w.id === worktreeId);
      expect(wt).toMatchObject({ state: 'active', queued: 0, running: 0, recovering: 0, owner_host_id: null, recovery_bytes: '0' });
      const blocker = open.blockers.find(b => b.request_id === requestId);
      expect(blocker).toMatchObject({ state: 'queued', operation: 'put_page', intent_kind: 'put_page', source_id: 'default', abandoned: false });
      expect(open.queue.find(q => q.state === 'queued')!.count).toBeGreaterThanOrEqual(1);
      expect(open.counters.find(c => c.key === keys[0])).toBeDefined();
      expect(open.failures.find(f => f.request_id === requestId)).toBeUndefined();
      await engine.stampWriteClaim(row.id, '5b000000-0000-4000-8000-0000000d01c1', 60_000, JSON.stringify({ phase: 'smoke' }));
      await engine.completeWriteRow({
        id: row.id, state: 'failed', outcome: null, errorCode: 'smoke_failure', errorMessage: 'smoke failure', consumerVersion: 'smoke', consumerHostId: null,
        errorDetail: { origin: 'smoke-diagnostic-origin' }, resultBytes: 100, counterKeys: keys, intentBytes: 10, retainedBytes: 100, terminalReservation: 4096, probePurges: false,
      });
      const done = await engine.readWriterDiagnosticRows(null, []);
      expect(done.blockers.find(b => b.request_id === requestId)).toBeUndefined();
      expect(done.failures.find(f => f.request_id === requestId)).toMatchObject({ operation: 'put_page', state: 'failed', error_code: 'smoke_failure' });
      const excluded = await engine.readWriterDiagnosticRows(null, ['smoke-diagnostic-origin']);
      expect(excluded.failures.find(f => f.request_id === requestId)).toBeUndefined();
    } finally {
      await engine.executeRaw('DELETE FROM persistence_worktrees WHERE id = $1::uuid', [worktreeId]);
    }
  },
// end smoke: readWriterDiagnosticRows
// smoke: recordPurgeFailureRecord
  recordPurgeFailureRecord: async () => {
    // The first failure of a tombstone stores the park text; each repeat bumps the failure count and stamps the code, reason, time and version.
    const op = 'smoke-purge-failure';
    const key = '["default","smoke/recordpurgefailurerecord","1"]';
    const doc = async (op: string, key: string) => (await engine.executeRaw<{ doc: unknown }>('SELECT completed_keys->0 AS doc FROM op_checkpoints WHERE op = $1 AND fingerprint = $2', [op, key]))[0]?.doc ?? null;
    try {
      await engine.recordPurgeFailureRecord({ op, key, first: JSON.stringify([{ source_id: 'default', slug: 'smoke/recordpurgefailurerecord' }]), code: 'c1', reason: 'first reason', failedAt: '2026-11-26T00:00:00.000Z', version: '1' });
      expect(await doc(op, key)).toEqual({ source_id: 'default', slug: 'smoke/recordpurgefailurerecord' });
      await engine.recordPurgeFailureRecord({ op, key, first: '[{}]', code: 'c2', reason: 'second reason', failedAt: '2026-11-27T00:00:00.000Z', version: '2' });
      expect(await doc(op, key)).toEqual({ source_id: 'default', slug: 'smoke/recordpurgefailurerecord', failures: 1, code: 'c2', reason: 'second reason', failed_at: '2026-11-27T00:00:00.000Z', version: '2' });
      await engine.recordPurgeFailureRecord({ op, key, first: '[{}]', code: null, reason: 'third reason', failedAt: '2026-11-28T00:00:00.000Z', version: '3' });
      expect(await doc(op, key)).toMatchObject({ failures: 2, reason: 'third reason', version: '3' });
      expect(await doc(op, '["default","smoke/other","1"]')).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = $1 AND fingerprint = $2`, [op, key]);
    }
    expect(await doc(op, key)).toBeNull();
  },
// end smoke: recordPurgeFailureRecord
// smoke: rekeyProjectionJob
  rekeyProjectionJob: async () => {
    // Moves the projection job still queued at the given revision to a new revision; a stale key moves nothing.
    const slug = 'smoke/rekeyprojectionjob/page';
    await engine.putPage(slug, { type: 'note', title: 'Rekey', compiled_truth: 'A rekey passage.', timeline: '' });
    await engine.upsertChunks(slug, [{ chunk_index: 0, chunk_text: 'A rekey passage.', chunk_source: 'compiled_truth' }]);
    const jobOf = async () => (await engine.listQueuedPageProjections({ limit: 1000 })).filter(j => j.slug === slug);
    const [queued] = await jobOf();
    expect(queued).toBeDefined();
    const job = { sourceIncarnation: queued!.source_incarnation, slug, revision: queued!.revision };
    const next = '00000000-0000-4000-8000-0000000000b1';
    await engine.rekeyProjectionJob({ ...job, revision: '00000000-0000-4000-8000-0000000000b9' }, next);
    expect((await jobOf())[0]!.revision).toBe(job.revision);
    await engine.rekeyProjectionJob(job, next);
    const moved = await jobOf();
    expect(moved.length).toBe(1);
    expect(moved[0]!.revision).toBe(next);
    expect(await engine.readProjectionJobReason(job)).toBeNull();
    expect(await engine.readProjectionJobReason({ ...job, revision: next })).toBe('canonical_change');
  },
// end smoke: rekeyProjectionJob
// smoke: replaceSourceConfig
  replaceSourceConfig: async () => {
    // Sets a source's whole config document; another source and an unknown id are untouched.
    const config = async (id: string) => (await engine.executeRaw<{ config: Record<string, unknown> | null }>('SELECT config FROM sources WHERE id = $1', [id]))[0]?.config ?? null;
    const original = (await config('default'))!;
    try {
      await engine.replaceSourceConfig('default', { ...original, smoke_attest: ['smoke-source'], smoke_note: 'replaced' });
      expect(await config('default')).toEqual({ ...original, smoke_attest: ['smoke-source'], smoke_note: 'replaced' });
      await engine.replaceSourceConfig('default', { smoke_only: true });
      expect(await config('default')).toEqual({ smoke_only: true });
      await engine.replaceSourceConfig('smoke-replacesourceconfig-nosource', { smoke_only: true });
      expect(await config('smoke-replacesourceconfig-nosource')).toBeNull();
    } finally {
      await engine.replaceSourceConfig('default', original);
    }
    expect(await config('default')).toEqual(original);
  },
// end smoke: replaceSourceConfig
// smoke: restorePageDeletedAt
  restorePageDeletedAt: async () => {
    // Sets a page's deleted_at back to the given instant, so a rewrite of a soft-deleted page leaves it deleted at its original time.
    const slug = 'smoke/restorepagedeletedat/page';
    const id = Number((await engine.putPage(slug, { type: 'note', title: 'Restore Deleted', compiled_truth: 'Restore deleted body.', timeline: '' })).id);
    const deletedAt = async () => (await engine.executeRaw<{ at: string | null }>(`SELECT to_char(deleted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at FROM pages WHERE id = $1`, [id]))[0]!.at;
    expect(await deletedAt()).toBeNull();
    await engine.restorePageDeletedAt(id, '2027-02-01T00:00:00.000Z');
    expect(await deletedAt()).toBe('2027-02-01T00:00:00.000Z');
    expect(await engine.getPage(slug)).toBeNull();
    await engine.restorePageDeletedAt(id, '2027-03-04T05:06:07.008Z');
    expect(await deletedAt()).toBe('2027-03-04T05:06:07.008Z');
    await engine.restorePageDeletedAt(id + 987_654, '2027-02-01T00:00:00.000Z');
    expect(await deletedAt()).toBe('2027-03-04T05:06:07.008Z');
  },
// end smoke: restorePageDeletedAt
// smoke: restorePageUpdatedAt
  restorePageUpdatedAt: async () => {
    // Sets a page's updated_at to the given number of microseconds after the epoch, exactly.
    const slug = 'smoke/restorepageupdatedat/page';
    const id = Number((await engine.putPage(slug, { type: 'note', title: 'Restore Updated', compiled_truth: 'Restore updated body.', timeline: '' })).id);
    const micros = async () => (await engine.executeRaw<{ us: string }>(`SELECT (extract(epoch FROM updated_at) * 1000000)::bigint::text AS us FROM pages WHERE id = $1`, [id]))[0]!.us;
    await engine.restorePageUpdatedAt(id, '1700000000123456');
    expect(await micros()).toBe('1700000000123456');
    await engine.restorePageUpdatedAt(id, '1800000000000001');
    expect(await micros()).toBe('1800000000000001');
    await engine.restorePageUpdatedAt(id + 987_654, '1700000000000000');
    expect(await micros()).toBe('1800000000000001');
  },
// end smoke: restorePageUpdatedAt
// smoke: setAccessMemberEmail
  setAccessMemberEmail: async () => {
    // Sets (or with null clears) the email of a member that is not removed and reports whether a row changed; a removed or unknown member changes nothing.
    const id = 'smoke-setaccessmemberemail-member';
    await engine.insertAccessMember({ id, displayName: null, email: null, kind: 'person', groups: [], bindTokenId: null });
    const email = async () => (await engine.executeRaw<{ email: string | null }>('SELECT email FROM access_members WHERE id = $1', [id]))[0]!.email;
    expect(await engine.setAccessMemberEmail(id, 'smoke@example.test')).toBe(true);
    expect(await email()).toBe('smoke@example.test');
    expect(await engine.setAccessMemberEmail(id, null)).toBe(true);
    expect(await email()).toBeNull();
    expect(await engine.setAccessMemberEmail('smoke-setaccessmemberemail-absent', 'x@example.test')).toBe(false);
    await engine.executeRaw('UPDATE access_members SET tombstoned_at = now() WHERE id = $1', [id]);
    expect(await engine.setAccessMemberEmail(id, 'late@example.test')).toBe(false);
    expect(await email()).toBeNull();
  },
// end smoke: setAccessMemberEmail
// smoke: setMaterializingRevision
  setMaterializingRevision: async () => {
    // Sets gbrain.materializing_revision for the rest of the transaction only; an empty string clears it.
    const read = (tx: { executeRaw: typeof engine.executeRaw }) => tx.executeRaw<{ v: string | null }>(`SELECT current_setting('gbrain.materializing_revision', true) AS v`).then(rows => rows[0]!.v ?? '');
    const seen = await engine.transaction(async tx => {
      const before = await read(tx);
      await tx.setMaterializingRevision('00000000-0000-4000-8000-0000000000e1');
      const during = await read(tx);
      await tx.setMaterializingRevision('');
      const cleared = await read(tx);
      await tx.setMaterializingRevision('00000000-0000-4000-8000-0000000000e2');
      return { before, during, cleared, last: await read(tx) };
    });
    expect(seen).toEqual({ before: '', during: '00000000-0000-4000-8000-0000000000e1', cleared: '', last: '00000000-0000-4000-8000-0000000000e2' });
    expect(await read(engine)).toBe('');
  },
// end smoke: setMaterializingRevision
// smoke: setSegmentedVersionHash
  setSegmentedVersionHash: async () => {
    // Sets content_hash and body_bytes of each segmented version row of the page at the generation; an inline version row and another generation keep theirs.
    const slug = 'smoke/setsegmentedversionhash/page';
    const id = Number((await engine.putPage(slug, { type: 'note', title: 'Versions', compiled_truth: 'Version body.', timeline: '' })).id);
    await engine.createVersion(slug);
    await engine.createVersion(slug);
    await engine.createVersion(slug);
    const ids = (await engine.executeRaw<{ id: number }>('SELECT id FROM page_versions WHERE page_id = $1 ORDER BY id', [id])).map(r => Number(r.id));
    expect(ids.length).toBe(3);
    await engine.executeRaw(`UPDATE page_versions SET body_storage = 'segmented', compiled_truth = NULL, timeline = NULL, body_generation = 3 WHERE id = $1`, [ids[0]]);
    await engine.executeRaw(`UPDATE page_versions SET body_storage = 'segmented', compiled_truth = NULL, timeline = NULL, body_generation = 4 WHERE id = $1`, [ids[1]]);
    const rows = () => engine.executeRaw<{ id: number; content_hash: string | null; body_bytes: string | null }>('SELECT id, content_hash, body_bytes::text AS body_bytes FROM page_versions WHERE page_id = $1 ORDER BY id', [id]);
    const before = await rows();
    await engine.setSegmentedVersionHash(id, 3, 'smoke-version-hash', 4242);
    const after = await rows();
    expect(after[0]).toMatchObject({ content_hash: 'smoke-version-hash', body_bytes: '4242' });
    expect(after[1]).toEqual(before[1]);
    expect(after[2]).toEqual(before[2]);
    await engine.setSegmentedVersionHash(id, 9, 'smoke-other-hash', 1);
    expect(await rows()).toEqual(after);
    await engine.setSegmentedVersionHash(id + 987_654, 3, 'smoke-other-hash', 1);
    expect(await rows()).toEqual(after);
  },
// end smoke: setSegmentedVersionHash
// smoke: splitManifestGeneration
  splitManifestGeneration: async () => {
    // Gives a retained generation rows of its own: the part of each published row after it moves to a copy staged under the staging id, the part before it ends at it, and rows that began at it go.
    const slug = 'smoke/splitmanifestgeneration/page';
    const id = Number((await engine.putPage(slug, { type: 'note', title: 'Split', compiled_truth: 'Split body.', timeline: '' })).id);
    const sha = 'a7'.repeat(32);
    const staging = '5b000000-0000-4000-8000-0000000d0701';
    try {
      await engine.executeRaw(`INSERT INTO page_segment_texts(source_id, sha256, byte_len, line_count, body) VALUES ('default', decode($1, 'hex'), 5, 1, convert_to('split', 'UTF8'))`, [sha]);
      const row = (occ: number, seq: number, genFrom: number) => engine.executeRaw(
        `INSERT INTO page_body_manifest(page_id, occurrence_id, gen_from, gen_to, seq, region, source_id, sha256, byte_start, byte_len, line_start, line_count, cut_kind, entry_state, static_proj_bytes, static_proj_lines, hash_state)
         VALUES ($1, $2, $3, NULL, $4, 'truth', 'default', decode($5, 'hex'), 0, 5, 0, 1, 'eof', '{}'::jsonb, 0, 0, decode('00', 'hex'))`, [id, occ, genFrom, seq, sha]);
      await row(1, 0, 1);
      await row(2, 1, 2);
      const read = async () => (await engine.executeRaw<{ occurrence_id: string; gen_from: string; gen_to: string | null; staged: boolean }>(
        'SELECT occurrence_id::text, gen_from::text, gen_to::text, staging_id IS NOT NULL AS staged FROM page_body_manifest WHERE page_id = $1 ORDER BY occurrence_id, gen_from', [id]));
      expect((await read()).length).toBe(2);
      await engine.transaction(tx => tx.splitManifestGeneration(id, 2, staging));
      expect(await read()).toEqual([
        { occurrence_id: '1', gen_from: '1', gen_to: '2', staged: false },
        { occurrence_id: '1', gen_from: '3', gen_to: null, staged: true },
        { occurrence_id: '2', gen_from: '3', gen_to: null, staged: true },
      ]);
    } finally {
      await engine.executeRaw('DELETE FROM page_body_manifest WHERE page_id = $1', [id]);
      await engine.executeRaw(`DELETE FROM page_segment_texts WHERE source_id = 'default' AND sha256 = decode($1, 'hex')`, [sha]);
    }
  },
// end smoke: splitManifestGeneration
// smoke: stampDeferredProjectionJob
  stampDeferredProjectionJob: async () => {
    // Moves the time of the job still queued at the given revision to now; with requeue its reason becomes canonical_change too; a stale revision moves nothing.
    const slug = 'smoke/stampdeferredprojectionjob/page';
    await engine.putPage(slug, { type: 'note', title: 'Stamp', compiled_truth: 'A stamp passage.', timeline: '' });
    await engine.upsertChunks(slug, [{ chunk_index: 0, chunk_text: 'A stamp passage.', chunk_source: 'compiled_truth' }]);
    const queued = (await engine.listQueuedPageProjections({ limit: 1000 })).find(j => j.slug === slug)!;
    expect(queued).toBeDefined();
    const job = { sourceIncarnation: queued.source_incarnation, slug, revision: queued.revision };
    const stale = { ...job, revision: '00000000-0000-4000-8000-0000000000c9' };
    const state = async () => (await engine.executeRaw<{ reason: string; aged: boolean }>(
      `SELECT reason, updated_at < '2021-01-01'::timestamptz AS aged FROM page_projection_jobs WHERE source_incarnation = $1::uuid AND slug = $2`, [job.sourceIncarnation, slug]))[0]!;
    const age = () => engine.executeRaw(`UPDATE page_projection_jobs SET updated_at = '2020-01-01', reason = 'smoke_deferred' WHERE source_incarnation = $1::uuid AND slug = $2`, [job.sourceIncarnation, slug]);
    await age();
    expect(await state()).toEqual({ reason: 'smoke_deferred', aged: true });
    await engine.stampDeferredProjectionJob(stale, true);
    expect(await state()).toEqual({ reason: 'smoke_deferred', aged: true });
    await engine.stampDeferredProjectionJob(job, false);
    expect(await state()).toEqual({ reason: 'smoke_deferred', aged: false });
    await age();
    await engine.stampDeferredProjectionJob(job, true);
    expect(await state()).toEqual({ reason: 'canonical_change', aged: false });
  },
// end smoke: stampDeferredProjectionJob
// smoke: sweepJournalChunk
  sweepJournalChunk: async () => {
    // One chunk of the journal sweep: rows that match a needle or are still pending come back with the needle indexes they carry, plus the chunk's row count and last scanned sequence; ids and exclude narrow the chunk.
    const source = await engine.readSourceMembership('default');
    const keys = ['smoke-sweepjournalchunk-key'];
    const admit = async (requestId: string, intent: Record<string, unknown>) => {
      await engine.lockPersistenceCounters(keys);
      return engine.insertWriteRequest({
        principalKind: 'local_cli', principalId: 'smoke-sweepjournalchunk', requestId, operation: 'put_page', sourceId: 'default',
        sourceIncarnation: source!.incarnation, pageId: null, slug: 'smoke/sweepjournalchunk/page', worktreeId: null, topologyGeneration: null, digest: 'f'.repeat(64),
        intent, authority: { scopes: ['write'] }, intentBytes: 10, terminalReservation: 4096, targetKind: 'page', protocolVersion: 1,
        admitterVersion: 'smoke', admitterHostId: null, counterKeys: keys, clientRequestId: null, state: 'queued', deferredRefreshId: null,
      });
    };
    const finish = async (id: string, token: string) => {
      await engine.stampWriteClaim(id, token, 60_000, JSON.stringify({ phase: 'smoke' }));
      await engine.completeWriteRow({ id, state: 'committed', outcome: { ok: true }, errorCode: null, errorMessage: null, consumerVersion: 'smoke', consumerHostId: null,
        errorDetail: null, resultBytes: 100, counterKeys: keys, intentBytes: 10, retainedBytes: 100, terminalReservation: 4096, probePurges: false });
    };
    const carrier = await admit('5b000000-0000-4000-8000-0000000d0801', { kind: 'put_page', content: 'The Smoke Sweep Needle appears here.' });
    const clean = await admit('5b000000-0000-4000-8000-0000000d0802', { kind: 'put_page', content: 'nothing to see' });
    await finish(clean.id, '5b000000-0000-4000-8000-0000000d08c2');
    const chunk = (over: Record<string, unknown> = {}) => engine.sweepJournalChunk({
      sourceId: 'default', needles: ['smoke sweep needle', 'absent text'], after: '0', ceiling: null, limit: 100, ids: [carrier.id, clean.id], exclude: null, ...over } as Parameters<typeof engine.sweepJournalChunk>[0]);
    try {
      const all = await chunk();
      expect(all.rows).toEqual([{ id: carrier.id, principal_kind: 'local_cli', principal_id: 'smoke-sweepjournalchunk', sequence: String(carrier.sequence), pending: true, matched: true, hits: [0] }]);
      expect(all.scanned).toBe(2);
      expect(all.last).toBe(String(clean.sequence));
      const noNeedles = await chunk({ needles: [] });
      expect(noNeedles.rows.map(r => [r.id, r.pending, r.matched])).toEqual([[carrier.id, true, false]]);
      const excluded = await chunk({ exclude: carrier.id });
      expect(excluded.rows).toEqual([]);
      expect(excluded.scanned).toBe(1);
      const limited = await chunk({ limit: 1 });
      expect(limited.scanned).toBe(1);
      expect(limited.last).toBe(String(carrier.sequence));
      const none = await chunk({ ids: [] });
      expect(none).toEqual({ rows: [], scanned: 0, last: null });
      const past = await chunk({ after: String(clean.sequence) });
      expect(past.scanned).toBe(0);
    } finally {
      await finish(carrier.id, '5b000000-0000-4000-8000-0000000d08c1');
    }
    expect((await chunk({ ids: [carrier.id] })).rows).toEqual([{ id: carrier.id, principal_kind: 'local_cli', principal_id: 'smoke-sweepjournalchunk', sequence: String(carrier.sequence), pending: false, matched: true, hits: [0] }]);
  },
// end smoke: sweepJournalChunk
// smoke: touchUnclaimedProjectionJob
  touchUnclaimedProjectionJob: async () => {
    // Moves the time of the job still queued at the given revision to now unless a live segmented claim holds it; a stale revision moves nothing.
    const slug = 'smoke/touchunclaimedprojectionjob/page';
    await engine.putPage(slug, { type: 'note', title: 'Touch', compiled_truth: 'A touch passage.', timeline: '' });
    await engine.upsertChunks(slug, [{ chunk_index: 0, chunk_text: 'A touch passage.', chunk_source: 'compiled_truth' }]);
    const queued = (await engine.listQueuedPageProjections({ limit: 1000 })).find(j => j.slug === slug)!;
    expect(queued).toBeDefined();
    const job = { sourceIncarnation: queued.source_incarnation, slug, revision: queued.revision };
    const aged = async () => (await engine.executeRaw<{ aged: boolean; reason: string }>(
      `SELECT updated_at < '2021-01-01'::timestamptz AS aged, reason FROM page_projection_jobs WHERE source_incarnation = $1::uuid AND slug = $2`, [job.sourceIncarnation, slug]))[0]!;
    await engine.executeRaw(`UPDATE page_projection_jobs SET updated_at = '2020-01-01' WHERE source_incarnation = $1::uuid AND slug = $2`, [job.sourceIncarnation, slug]);
    expect(await aged()).toEqual({ aged: true, reason: 'canonical_change' });
    await engine.touchUnclaimedProjectionJob({ ...job, revision: '00000000-0000-4000-8000-0000000000c9' });
    expect((await aged()).aged).toBe(true);
    await engine.touchUnclaimedProjectionJob(job);
    expect(await aged()).toEqual({ aged: false, reason: 'canonical_change' });
  },
// end smoke: touchUnclaimedProjectionJob
// smoke: upsertSessionState
  upsertSessionState: async () => {
    // Inserts or updates a session cursor row in one statement and returns its incomplete-wake counter; replace flags and null keeps decide which stored parts change.
    const client = 'smoke-upsertsessionstate-client';
    const keep = { standingEntities: [] as unknown[], surfacedSlugs: [] as string[], lastWakeAt: null as string | null, replaceStanding: false, replaceCursorSlug: false, factsCursorAt: null as string | null, factsCursorId: null as number | null, degradedWakes: 'keep' as 'keep' | 'increment' | 'reset' };
    const cursor = async (session: string) => (await engine.executeRaw<{ standing_entities: unknown; surfaced_slugs: unknown; last_wake_at: string | null }>(`SELECT standing_entities, surfaced_slugs, to_char(last_wake_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS last_wake_at FROM session_context_state WHERE source_id = 'default' AND client_id = $1 AND session_id = $2`, [client, session]))[0] ?? null;
    const facts = async () => (await engine.executeRaw<{ at: string | null; id: string | number | null; n: string | number }>(`SELECT to_char(facts_cursor_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at, facts_cursor_id AS id, degraded_wakes AS n FROM session_context_state WHERE source_id = 'default' AND client_id = $1 AND session_id = 's1'`, [client]))[0]!;
    try {
      expect(await cursor('s1')).toBeNull();
      const first = await engine.upsertSessionState('default', client, 's1', { ...keep, standingEntities: ['people/a'], surfacedSlugs: ['smoke/cursor-1'], lastWakeAt: '2026-02-03T04:05:06.000Z', factsCursorAt: '2026-02-03T04:05:06.123456Z', factsCursorId: 42, degradedWakes: 'increment' });
      expect(Number(first)).toBe(1);
      expect(await cursor('s1')).toEqual({ standing_entities: ['people/a'], surfaced_slugs: ['smoke/cursor-1'], last_wake_at: '2026-02-03T04:05:06.000000Z' });
      expect(await facts()).toMatchObject({ at: '2026-02-03T04:05:06.123456Z', n: 1 });
      expect(Number((await facts()).id)).toBe(42);
      // Without the replace flags the stored standing set and cursor slug stay; null keeps the wake time and facts cursor; the counter keeps.
      const kept = await engine.upsertSessionState('default', client, 's1', { ...keep, standingEntities: ['people/b'], surfacedSlugs: ['smoke/cursor-2'], factsCursorId: 99 });
      expect(Number(kept)).toBe(1);
      expect(await cursor('s1')).toEqual({ standing_entities: ['people/a'], surfaced_slugs: ['smoke/cursor-1'], last_wake_at: '2026-02-03T04:05:06.000000Z' });
      expect(Number((await facts()).id)).toBe(42);
      // With the flags the new parts replace the stored ones; increment adds one more.
      const replaced = await engine.upsertSessionState('default', client, 's1', { ...keep, standingEntities: ['people/b'], surfacedSlugs: ['smoke/cursor-2'], replaceStanding: true, replaceCursorSlug: true, lastWakeAt: '2026-03-04T05:06:07.000Z', factsCursorAt: '2026-03-04T05:06:07.000001Z', factsCursorId: 7, degradedWakes: 'increment' });
      expect(Number(replaced)).toBe(2);
      expect(await cursor('s1')).toEqual({ standing_entities: ['people/b'], surfaced_slugs: ['smoke/cursor-2'], last_wake_at: '2026-03-04T05:06:07.000000Z' });
      expect(await facts()).toMatchObject({ at: '2026-03-04T05:06:07.000001Z' });
      expect(Number((await facts()).id)).toBe(7);
      // A reset zeroes the counter; another session of the client is its own row.
      expect(Number(await engine.upsertSessionState('default', client, 's1', { ...keep, degradedWakes: 'reset' }))).toBe(0);
      expect(Number(await engine.transaction(tx => tx.upsertSessionState('default', client, 's2', { ...keep, degradedWakes: 'increment' })))).toBe(1);
      expect(await cursor('s2')).toEqual({ standing_entities: [], surfaced_slugs: [], last_wake_at: null });
    } finally {
      await engine.executeRaw(`DELETE FROM session_context_state WHERE client_id = $1`, [client]);
    }
    expect(await cursor('s1')).toBeNull();
  },
// end smoke: upsertSessionState
// smoke: writeDreamMapConfigRow
  writeDreamMapConfigRow: async () => {
    // Sets the stored value of an existing dream-map config row, in the caller's transaction; a key with no row gets nothing.
    const key = 'smoke.writedreammapconfigrow';
    const absent = 'smoke.writedreammapconfigrow.absent';
    try {
      await engine.setConfig(key, '{}');
      await engine.transaction(tx => tx.writeDreamMapConfigRow(key, '{"a": ["x"]}'));
      expect(await engine.getConfig(key)).toBe('{"a": ["x"]}');
      await engine.transaction(tx => tx.writeDreamMapConfigRow(key, '{"b": 2}'));
      expect(await engine.getConfig(key)).toBe('{"b": 2}');
      await engine.transaction(tx => tx.writeDreamMapConfigRow(absent, '{"ignored":true}'));
      expect(await engine.getConfig(absent)).toBeNull();
    } finally {
      await engine.executeRaw('DELETE FROM config WHERE key IN ($1, $2)', [key, absent]);
    }
    expect(await engine.getConfig(key)).toBeNull();
  },
// end smoke: writeDreamMapConfigRow
// smoke: writeOpCheckpointKeys
  writeOpCheckpointKeys: async () => {
    // Stores the op's completed keys under its fingerprint, replacing the stored list; another fingerprint of the op is untouched.
    const op = 'smoke-writeopcheckpointkeys';
    const read = async (fp: string) => (await engine.executeRaw<{ completed_keys: string[] }>('SELECT completed_keys FROM op_checkpoints WHERE op = $1 AND fingerprint = $2', [op, fp]))[0]?.completed_keys ?? null;
    try {
      expect(await read('fp-1')).toBeNull();
      await engine.writeOpCheckpointKeys(op, 'fp-1', ['a', 'b']);
      expect(await read('fp-1')).toEqual(['a', 'b']);
      await engine.writeOpCheckpointKeys(op, 'fp-2', ['z']);
      await engine.writeOpCheckpointKeys(op, 'fp-1', ['c']);
      expect(await read('fp-1')).toEqual(['c']);
      expect(await read('fp-2')).toEqual(['z']);
      await engine.writeOpCheckpointKeys(op, 'fp-1', []);
      expect(await read('fp-1')).toEqual([]);
      expect(await read('fp-2')).toEqual(['z']);
    } finally {
      await engine.executeRaw('DELETE FROM op_checkpoints WHERE op = $1', [op]);
    }
    expect(await read('fp-2')).toBeNull();
  },
// end smoke: writeOpCheckpointKeys
