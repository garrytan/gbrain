// smoke-format: verbatim
// smoke: archiveSource
  archiveSource: async () => {
    // Archives an active source now with its expiry ttlHours later and federation switched off; an archived or missing source answers null.
    const id = 'smoke-archiveSource-src';
    await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ($1, $1, '{"federated": true}'::jsonb)`, [id]);
    try {
      const row = await engine.archiveSource(id, 72);
      expect(row).not.toBeNull();
      expect(row!.id).toBe(id);
      expect(row!.name).toBe(id);
      const at = new Date(row!.archived_at).getTime();
      const expires = new Date(row!.archive_expires_at).getTime();
      expect(Math.abs(at - Date.now())).toBeLessThan(60_000);
      expect(expires - at).toBe(72 * 3_600_000);
      const [stored] = await engine.executeRaw<{ archived: boolean; config: unknown }>(`SELECT archived, config FROM sources WHERE id = $1`, [id]);
      expect(stored.archived).toBe(true);
      const config = typeof stored.config === 'string' ? JSON.parse(stored.config) : (stored.config as Record<string, unknown>);
      expect(config.federated).toBe(false);
      expect(await engine.archiveSource(id, 72)).toBeNull();
      expect(await engine.archiveSource('smoke-archiveSource-missing', 72)).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [id]);
    }
  },
// end smoke: archiveSource
// smoke: claimWakeForgets
  claimWakeForgets: async () => {
    // Leases due pending forgets (not done, not future-dated) with the lease token and attempts; a second claim skips the leased ones.
    const user = (n: number) => `f0c1${n.toString(16).padStart(28, '0')}`;
    await engine.executeRaw(`INSERT INTO wake_forgets (wake_user) VALUES ($1), ($2)`, [user(1), user(2)]);
    await engine.executeRaw(`INSERT INTO wake_forgets (wake_user, state) VALUES ($1, 'done')`, [user(3)]);
    await engine.executeRaw(`INSERT INTO wake_forgets (wake_user, next_attempt_at) VALUES ($1, now() + interval '1 day')`, [user(4)]);
    const claimedIds: number[] = [];
    try {
      const first = await engine.claimWakeForgets({ leaseSeconds: 60, limit: 1000 });
      claimedIds.push(...first.map((c) => c.id));
      const mine = first.filter((c) => c.wake_user.startsWith('f0c1'));
      expect(mine.map((c) => c.wake_user).sort()).toEqual([user(1), user(2)]);
      for (const c of mine) {
        expect(typeof c.id).toBe('number');
        expect(c.attempts).toBe(0);
        expect(c.lease).toMatch(/^\d+$/);
      }
      const second = await engine.claimWakeForgets({ leaseSeconds: 60, limit: 1000 });
      claimedIds.push(...second.map((c) => c.id));
      expect(second.filter((c) => c.wake_user.startsWith('f0c1'))).toEqual([]);
      const leased = await engine.executeRaw<{ wake_user: string; lease_until: unknown }>(
        `SELECT wake_user, lease_until FROM wake_forgets WHERE wake_user LIKE 'f0c1%' ORDER BY wake_user`,
      );
      expect(leased.map((r) => r.lease_until !== null)).toEqual([true, true, false, false]);
    } finally {
      // Hand every lease taken here back, so another smoke's forgets stay claimable.
      if (claimedIds.length > 0) await engine.executeRaw(`UPDATE wake_forgets SET lease_until = NULL WHERE id = ANY($1::bigint[])`, [claimedIds]);
      await engine.executeRaw(`DELETE FROM wake_forgets WHERE wake_user LIKE 'f0c1%'`);
    }
  },
// end smoke: claimWakeForgets
// smoke: claimWakeWatch
  claimWakeWatch: async () => {
    // Leases one open, due watch (lease token and current attempts); a second claim, an ended watch, a future-dated watch and an unknown id all answer null.
    const principal = 'smoke-claimWakeWatch';
    const insert = async (n: number, extra = '') => {
      const [row] = await engine.executeRaw<{ id: number | string }>(
        `INSERT INTO wake_subscriptions (event, target, principal_kind, principal_id, wake_user, ws_subscription_id, expires_at${extra ? ', ' + extra.split('=')[0] : ''})
         VALUES ('gbrain.job.finished', '999999999', 'local_stdio', $1, 'f0c20000000000000000000000000000', $2, '2099-01-01T00:00:00Z'${extra ? ', ' + extra.split('=')[1] : ''})
         RETURNING id`,
        [principal, `smoke-claimWakeWatch-ws-${n}`],
      );
      return Number(row.id);
    };
    try {
      const open = await insert(1);
      const ended = await insert(2, `state='ended'`);
      const later = await insert(3, `next_attempt_at=now() + interval '1 day'`);
      const claim = await engine.claimWakeWatch(open, 60);
      expect(claim).not.toBeNull();
      expect(claim!.lease).toMatch(/^\d+$/);
      expect(claim!.attempts).toBe(0);
      expect(await engine.claimWakeWatch(open, 60)).toBeNull();
      expect(await engine.claimWakeWatch(ended, 60)).toBeNull();
      expect(await engine.claimWakeWatch(later, 60)).toBeNull();
      expect(await engine.claimWakeWatch(open + 1_000_000, 60)).toBeNull();
      const [stored] = await engine.executeRaw<{ lease_until: unknown }>(`SELECT lease_until FROM wake_subscriptions WHERE id = $1`, [open]);
      expect(stored.lease_until).not.toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM wake_subscriptions WHERE principal_id = $1`, [principal]);
    }
  },
// end smoke: claimWakeWatch
// smoke: convertLegacyAccessTokenGrant
  convertLegacyAccessTokenGrant: async () => {
    // Writes the grant columns of a legacy-shape token (source_grant NULL) once, one more grant revision and last_used_at stamped; a second call converts nothing (null).
    const hash = 'smoke-convertLegacyAccessTokenGrant-hash';
    const [token] = await engine.executeRaw<{ id: string; grant_revision: number | string }>(
      `INSERT INTO access_tokens (name, token_hash, scopes, source_grant) VALUES ('smoke-convertLegacyAccessTokenGrant', $1, '{read}', NULL) RETURNING id, grant_revision`,
      [hash],
    );
    try {
      const before = Number(token.grant_revision);
      const row = await engine.convertLegacyAccessTokenGrant(token.id, {
        source_grant: 'federated', source_id: 'default', federated_read: ['default'], allowed_operations: null, takes_holders: ['world'],
      });
      expect(row).not.toBeNull();
      expect(row!.id).toBe(token.id);
      expect(row!.source_grant).toBe('federated');
      expect(row!.source_id).toBe('default');
      expect(row!.federated_read).toEqual(['default']);
      expect(row!.allowed_operations).toBeNull();
      expect(row!.takes_holders).toEqual(['world']);
      expect(Number(row!.grant_revision)).toBe(before + 1);
      expect(row!.last_used_at).not.toBeNull();
      expect(
        await engine.convertLegacyAccessTokenGrant(token.id, {
          source_grant: 'default', source_id: null, federated_read: null, allowed_operations: null, takes_holders: null,
        }),
      ).toBeNull();
      const [stored] = await engine.executeRaw<{ source_grant: string; grant_revision: number | string }>(
        `SELECT source_grant, grant_revision FROM access_tokens WHERE id = $1::uuid`,
        [token.id],
      );
      expect(stored.source_grant).toBe('federated');
      expect(Number(stored.grant_revision)).toBe(before + 1);
    } finally {
      await engine.executeRaw(`DELETE FROM access_tokens WHERE token_hash = $1`, [hash]);
    }
  },
// end smoke: convertLegacyAccessTokenGrant
// smoke: countOauthAccessTokens
  countOauthAccessTokens: async () => {
    // Counts only access tokens expiring in [from, to] (inclusive), or after `from` (exclusive) with no `to`; a refresh token never counts.
    const id = 'smoke-countOauthAccessTokens-client';
    await engine.executeRaw(`INSERT INTO oauth_clients (client_id, client_name) VALUES ($1, $1)`, [id]);
    try {
      const base = 3_900_000_000;
      const insert = (hash: string, type: string, exp: number) =>
        engine.executeRaw(
          `INSERT INTO oauth_tokens (token_hash, token_type, client_id, scopes, expires_at, created_at) VALUES ($1, $2, $3, '{read}', $4, now())`,
          [`smoke-countOauthAccessTokens-${hash}`, type, id, exp],
        );
      const beforeAfter = await engine.countOauthAccessTokens(base, null);
      await insert('a1', 'access', base + 10);
      await insert('a2', 'access', base + 20);
      await insert('a3', 'access', base + 30);
      await insert('r1', 'refresh', base + 15);
      expect(await engine.countOauthAccessTokens(base, base + 20)).toBe(2);
      expect(await engine.countOauthAccessTokens(base + 10, base + 10)).toBe(1);
      expect(await engine.countOauthAccessTokens(base + 31, base + 40)).toBe(0);
      expect(await engine.countOauthAccessTokens(base, null)).toBe(beforeAfter + 3);
      expect(await engine.countOauthAccessTokens(base + 10, null)).toBe(beforeAfter + 2);
    } finally {
      await engine.executeRaw(`DELETE FROM oauth_clients WHERE client_id = $1`, [id]);
    }
  },
// end smoke: countOauthAccessTokens
// smoke: countPendingWakeForgets
  countPendingWakeForgets: async () => {
    // Counts forgets still pending; a done or dead forget does not count.
    try {
      const before = await engine.countPendingWakeForgets();
      expect(typeof before).toBe('number');
      await engine.executeRaw(`INSERT INTO wake_forgets (wake_user) VALUES ('f0c30000000000000000000000000001'), ('f0c30000000000000000000000000002')`);
      await engine.executeRaw(`INSERT INTO wake_forgets (wake_user, state) VALUES ('f0c30000000000000000000000000003', 'done'), ('f0c30000000000000000000000000004', 'dead')`);
      expect(await engine.countPendingWakeForgets()).toBe(before + 2);
      await engine.executeRaw(`UPDATE wake_forgets SET state = 'done' WHERE wake_user = 'f0c30000000000000000000000000001'`);
      expect(await engine.countPendingWakeForgets()).toBe(before + 1);
    } finally {
      await engine.executeRaw(`DELETE FROM wake_forgets WHERE wake_user LIKE 'f0c3%'`);
    }
  },
// end smoke: countPendingWakeForgets
// smoke: countUncomparableFacts
  countUncomparableFacts: async () => {
    // Counts, per source and most first, the pool's facts the cosine arm cannot compare (no vector, another model or a stale text hash); a comparable fact and an expired one are not counted, and includeExpired counts the expired one.
    const [a, b] = ['smoke-countUncomparableFacts-a', 'smoke-countUncomparableFacts-b'];
    const model = 'smoke-model';
    const literal = '[' + Array.from(unitEmbedding()).join(',') + ']';
    try {
      for (const id of [a, b]) await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ($1, $1)`, [id]);
      const fact = (sourceId: string, text: string, opts: { vector?: boolean; model?: string; hash?: boolean | string; expired?: boolean }) => engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, source, embedding, embedding_model, embedded_text_hash, expired_at)
         VALUES ($1, 'smoke/countUncomparableFacts/entity', $2, 'smoke', $3::text::halfvec, $4,
                 ${opts.hash === true ? 'md5($2)' : opts.hash ? `'stale'` : 'NULL'}, ${opts.expired ? 'now()' : 'NULL'})`,
        [sourceId, text, opts.vector ? literal : null, opts.model ?? model]);
      await fact(a, 'comparable', { vector: true, hash: true });
      await fact(a, 'no vector', { hash: true });
      await fact(a, 'other model', { vector: true, hash: true, model: 'smoke-other-model' });
      await fact(a, 'stale hash', { vector: true, hash: 'stale' });
      await fact(b, 'no vector either', {});
      await fact(b, 'expired no vector', { expired: true });
      const scope = { sourceIds: [a, b], worldOnly: false, excludePrivate: false };
      const query = { scope, dims: DIM, model, declared: true };
      expect(await engine.countUncomparableFacts(query)).toEqual([{ source_id: a, n: 3 }, { source_id: b, n: 1 }]);
      expect(await engine.countUncomparableFacts({ ...query, filters: { includeExpired: true } })).toEqual([{ source_id: a, n: 3 }, { source_id: b, n: 2 }]);
      expect(await engine.countUncomparableFacts({ ...query, scope: { ...scope, sourceIds: [b] } })).toEqual([{ source_id: b, n: 1 }]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = ANY($1::text[])`, [[a, b]]);
    }
  },
// end smoke: countUncomparableFacts
// smoke: deleteOauthClientCodes
  deleteOauthClientCodes: async () => {
    // Deletes every authorization code of the named client and none of another client's.
    const ids = ['smoke-deleteOauthClientCodes-c1', 'smoke-deleteOauthClientCodes-c2'];
    for (const id of ids) await engine.executeRaw(`INSERT INTO oauth_clients (client_id, client_name) VALUES ($1, $1)`, [id]);
    try {
      const code = (hash: string, clientId: string) =>
        engine.insertOauthCode({
          code_hash: `smoke-deleteOauthClientCodes-${hash}`, client_id: clientId, scopes: ['read'], code_challenge: 'challenge',
          code_challenge_method: 'S256', redirect_uri: 'https://app.example/cb', state: null, resource: null, expires_at: 4_000_000_000,
        });
      await code('k1', ids[0]);
      await code('k2', ids[0]);
      await code('k3', ids[1]);
      const count = async (clientId: string) =>
        Number((await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM oauth_codes WHERE client_id = $1`, [clientId]))[0].n);
      expect([await count(ids[0]), await count(ids[1])]).toEqual([2, 1]);
      expect(await engine.deleteOauthClientCodes(ids[0])).toBeUndefined();
      expect([await count(ids[0]), await count(ids[1])]).toEqual([0, 1]);
      // A client with no codes is a silent no-op.
      await engine.deleteOauthClientCodes('smoke-deleteOauthClientCodes-nobody');
      expect(await count(ids[1])).toBe(1);
    } finally {
      for (const id of ids) await engine.executeRaw(`DELETE FROM oauth_clients WHERE client_id = $1`, [id]);
    }
  },
// end smoke: deleteOauthClientCodes
// smoke: deleteOauthClientTokens
  deleteOauthClientTokens: async () => {
    // Deletes every OAuth token (access and refresh) of the named client and none of another client's.
    const ids = ['smoke-deleteOauthClientTokens-c1', 'smoke-deleteOauthClientTokens-c2'];
    for (const id of ids) await engine.executeRaw(`INSERT INTO oauth_clients (client_id, client_name) VALUES ($1, $1)`, [id]);
    try {
      const token = (hash: string, type: 'access' | 'refresh', clientId: string) => ({
        token_hash: `smoke-deleteOauthClientTokens-${hash}`, token_type: type, client_id: clientId, scopes: ['read'],
        expires_at: 4_000_000_000, resource: null, created_at: 1_800_000_000,
      });
      await engine.issueOauthTokens([token('a1', 'access', ids[0]), token('r1', 'refresh', ids[0]), token('a2', 'access', ids[1])]);
      const count = async (clientId: string) =>
        Number((await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM oauth_tokens WHERE client_id = $1`, [clientId]))[0].n);
      expect([await count(ids[0]), await count(ids[1])]).toEqual([2, 1]);
      expect(await engine.deleteOauthClientTokens(ids[0])).toBeUndefined();
      expect([await count(ids[0]), await count(ids[1])]).toEqual([0, 1]);
    } finally {
      for (const id of ids) await engine.executeRaw(`DELETE FROM oauth_clients WHERE client_id = $1`, [id]);
    }
  },
// end smoke: deleteOauthClientTokens
// smoke: deleteOauthRefreshToken
  deleteOauthRefreshToken: async () => {
    // Deletes the refresh token of this hash and client; an access token with another hash, or another client's call, is untouched.
    const ids = ['smoke-deleteOauthRefreshToken-c1', 'smoke-deleteOauthRefreshToken-c2'];
    for (const id of ids) await engine.executeRaw(`INSERT INTO oauth_clients (client_id, client_name) VALUES ($1, $1)`, [id]);
    try {
      const refresh = 'smoke-deleteOauthRefreshToken-r1';
      const access = 'smoke-deleteOauthRefreshToken-a1';
      const row = (hash: string, type: 'access' | 'refresh') => ({
        token_hash: hash, token_type: type, client_id: ids[0], scopes: ['read'], expires_at: 4_000_000_000, resource: null, created_at: 1_800_000_000,
      });
      await engine.issueOauthTokens([row(refresh, 'refresh'), row(access, 'access')]);
      const present = async (hash: string) =>
        Number((await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM oauth_tokens WHERE token_hash = $1`, [hash]))[0].n);
      await engine.deleteOauthRefreshToken(refresh, ids[1]);
      expect(await present(refresh)).toBe(1);
      expect(await engine.deleteOauthRefreshToken(refresh, ids[0])).toBeUndefined();
      expect(await present(refresh)).toBe(0);
      expect(await present(access)).toBe(1);
    } finally {
      for (const id of ids) await engine.executeRaw(`DELETE FROM oauth_clients WHERE client_id = $1`, [id]);
    }
  },
// end smoke: deleteOauthRefreshToken
// smoke: deleteOauthTokenByHash
  deleteOauthTokenByHash: async () => {
    // Deletes the one token of this hash when the named client owns it; a revoke naming another client deletes nothing.
    const ids = ['smoke-deleteOauthTokenByHash-c1', 'smoke-deleteOauthTokenByHash-c2'];
    for (const id of ids) await engine.executeRaw(`INSERT INTO oauth_clients (client_id, client_name) VALUES ($1, $1)`, [id]);
    try {
      const hash = 'smoke-deleteOauthTokenByHash-a1';
      const keep = 'smoke-deleteOauthTokenByHash-a2';
      const row = (h: string) => ({
        token_hash: h, token_type: 'access' as const, client_id: ids[0], scopes: ['read'], expires_at: 4_000_000_000, resource: null, created_at: 1_800_000_000,
      });
      await engine.issueOauthTokens([row(hash), row(keep)]);
      const present = async (h: string) =>
        Number((await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM oauth_tokens WHERE token_hash = $1`, [h]))[0].n);
      await engine.deleteOauthTokenByHash(hash, ids[1]);
      expect(await present(hash)).toBe(1);
      expect(await engine.deleteOauthTokenByHash(hash, ids[0])).toBeUndefined();
      expect(await present(hash)).toBe(0);
      expect(await present(keep)).toBe(1);
    } finally {
      for (const id of ids) await engine.executeRaw(`DELETE FROM oauth_clients WHERE client_id = $1`, [id]);
    }
  },
// end smoke: deleteOauthTokenByHash
// smoke: endWakeWatches
  endWakeWatches: async () => {
    // 'unwatched' ends the one open watch by id, 'expired' the open ones past expires_at, 'disabled' every open one; each returns the rows that ended and sets last_error to the reason.
    const principal = 'smoke-endWakeWatches';
    const insert = async (n: number, expires: string) => {
      const [row] = await engine.executeRaw<{ id: number | string }>(
        `INSERT INTO wake_subscriptions (event, target, principal_kind, principal_id, wake_user, ws_subscription_id, expires_at)
         VALUES ('gbrain.job.finished', '999999999', 'local_stdio', $1, $2, $3, $4::timestamptz) RETURNING id`,
        [principal, `f0c4${n.toString(16).padStart(28, '0')}`, `smoke-endWakeWatches-ws-${n}`, expires],
      );
      return Number(row.id);
    };
    const state = async (id: number) =>
      (await engine.executeRaw<{ state: string; last_error: string | null }>(`SELECT state, last_error FROM wake_subscriptions WHERE id = $1`, [id]))[0];
    const ours = (rows: { id: number }[]) => rows.map((r) => r.id).filter((id) => ids.includes(id)).sort((a, b) => a - b);
    const ids: number[] = [];
    try {
      const a = await insert(1, '2099-01-01T00:00:00Z');
      const b = await insert(2, '2000-01-01T00:00:00Z');
      const c = await insert(3, '2099-01-01T00:00:00Z');
      ids.push(a, b, c);
      const unwatched = await engine.endWakeWatches({ reason: 'unwatched', id: a });
      expect(unwatched).toEqual([{ id: a, wake_user: 'f0c4' + '1'.padStart(28, '0'), ws_subscription_id: 'smoke-endWakeWatches-ws-1' }]);
      expect(await state(a)).toEqual({ state: 'ended', last_error: 'unwatched' });
      expect(await engine.endWakeWatches({ reason: 'unwatched', id: a })).toEqual([]);
      expect(ours(await engine.endWakeWatches({ reason: 'expired' }))).toEqual([b]);
      expect(await state(b)).toEqual({ state: 'ended', last_error: 'expired' });
      expect(await state(c)).toEqual({ state: 'open', last_error: null });
      expect(ours(await engine.endWakeWatches({ reason: 'disabled' }))).toEqual([c]);
      expect(await state(c)).toEqual({ state: 'ended', last_error: 'disabled' });
      expect(await state(a)).toEqual({ state: 'ended', last_error: 'unwatched' });
    } finally {
      await engine.executeRaw(`DELETE FROM wake_subscriptions WHERE principal_id = $1`, [principal]);
    }
  },
// end smoke: endWakeWatches
// smoke: hasSegmentStorage
  hasSegmentStorage: async () => {
    // Answers whether the brain holds any segment storage (a body staging or a segment text): it matches a direct probe of both tables, and turns true once a segment text exists.
    const source = 'smoke-hasSegmentStorage';
    try {
      const probe = async () => (await engine.executeRaw<{ present: boolean }>(
        `SELECT EXISTS (SELECT 1 FROM page_body_stagings) OR EXISTS (SELECT 1 FROM page_segment_texts) AS present`))[0].present;
      expect(await engine.hasSegmentStorage()).toBe(await probe());
      await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ($1, $1)`, [source]);
      await engine.executeRaw(`INSERT INTO page_segment_texts (source_id, sha256, byte_len, line_count, body) VALUES ($1, decode(repeat('ab', 32), 'hex'), 5, 1, decode('68656c6c6f', 'hex'))`, [source]);
      expect(await probe()).toBe(true);
      expect(await engine.hasSegmentStorage()).toBe(true);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [source]);
    }
  },
// end smoke: hasSegmentStorage
// smoke: insertOauthCode
  insertOauthCode: async () => {
    // Writes one authorization code row (scopes, challenge, expiry as given); a repeated hash is refused 23505 and a client with no row 23503.
    const id = 'smoke-insertOauthCode-client';
    await engine.executeRaw(`INSERT INTO oauth_clients (client_id, client_name) VALUES ($1, $1)`, [id]);
    try {
      const hash = 'smoke-insertOauthCode-k1';
      const row = (h: string, clientId: string) => ({
        code_hash: h, client_id: clientId, scopes: ['read', 'write'], code_challenge: 'challenge-1', code_challenge_method: 'S256' as const,
        redirect_uri: 'https://app.example/cb', state: 'st-1', resource: 'https://r.example/', expires_at: 4_000_000_000,
      });
      expect(await engine.insertOauthCode(row(hash, id))).toBeUndefined();
      const [stored] = await engine.executeRaw<Record<string, unknown>>(`SELECT * FROM oauth_codes WHERE code_hash = $1`, [hash]);
      expect(stored.client_id).toBe(id);
      expect(stored.scopes).toEqual(['read', 'write']);
      expect(stored.code_challenge).toBe('challenge-1');
      expect(stored.code_challenge_method).toBe('S256');
      expect(stored.redirect_uri).toBe('https://app.example/cb');
      expect(stored.state).toBe('st-1');
      expect(stored.resource).toBe('https://r.example/');
      expect(Number(stored.expires_at)).toBe(4_000_000_000);
      const code = async (run: () => Promise<unknown>) => {
        try {
          await run();
          return null;
        } catch (error) {
          return (error as { code?: unknown }).code;
        }
      };
      expect(await code(() => engine.insertOauthCode(row(hash, id)))).toBe('23505');
      expect(await code(() => engine.insertOauthCode(row('smoke-insertOauthCode-k2', 'smoke-insertOauthCode-nobody')))).toBe('23503');
      const [n] = await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM oauth_codes WHERE code_hash LIKE 'smoke-insertOauthCode-%'`);
      expect(Number(n.n)).toBe(1);
    } finally {
      await engine.executeRaw(`DELETE FROM oauth_clients WHERE client_id = $1`, [id]);
    }
  },
// end smoke: insertOauthCode
// smoke: insertOpCheckpointIfAbsent
  insertOpCheckpointIfAbsent: async () => {
    // Stores the checkpoint parent once (true) with its completed keys; a second call for the same op and fingerprint answers false and keeps the first keys, another fingerprint stores its own.
    const op = 'smoke-insertOpCheckpointIfAbsent';
    try {
      expect(await engine.insertOpCheckpointIfAbsent(op, 'fp-1', [{ k: 1 }])).toBe(true);
      expect(await engine.insertOpCheckpointIfAbsent(op, 'fp-1', [{ k: 2 }])).toBe(false);
      expect(await engine.insertOpCheckpointIfAbsent(op, 'fp-2', [])).toBe(true);
      const rows = await engine.executeRaw<{ fingerprint: string; completed_keys: unknown }>(
        `SELECT fingerprint, completed_keys FROM op_checkpoints WHERE op = $1 ORDER BY fingerprint`, [op]);
      expect(rows.map((r) => r.fingerprint)).toEqual(['fp-1', 'fp-2']);
      const keys = rows.map((r) => (typeof r.completed_keys === 'string' ? JSON.parse(r.completed_keys) : r.completed_keys));
      expect(keys).toEqual([[{ k: 1 }], []]);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = $1`, [op]);
    }
  },
// end smoke: insertOpCheckpointIfAbsent
// smoke: insertRemirrorEffects
  insertRemirrorEffects: async () => {
    // Queues one withdrawal-mirror and one git effect for the request row, carrying the data and the source's incarnation; a repeat keeps the first rows and an unknown source queues none.
    const source = 'smoke-insertRemirrorEffects';
    const request = 'c0e00000-0000-4000-8000-000000000001';
    const unknownRequest = 'c0e00000-0000-4000-8000-000000000002';
    try {
      await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ($1, $1)`, [source]);
      const [{ incarnation }] = await engine.executeRaw<{ incarnation: string }>(`SELECT incarnation::text AS incarnation FROM sources WHERE id = $1`, [source]);
      await engine.executeRaw(
        `INSERT INTO persistence_requests (id, principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation)
         VALUES ($1::uuid, 'local_cli', 'smoke-insertRemirrorEffects', $1::uuid, 'put_page', $2, $3::uuid, 'smoke/insertRemirrorEffects', 'digest', '{}'::jsonb, 1, 1)`, [request, source, incarnation]);
      await engine.insertRemirrorEffects(request, source, { marker: 'first' });
      await engine.insertRemirrorEffects(request, source, { marker: 'second' });
      await engine.insertRemirrorEffects(unknownRequest, 'smoke-insertRemirrorEffects-nope', { marker: 'x' });
      const rows = await engine.executeRaw<{ kind: string; state: string; data: unknown; source_id: string; incarnation: string }>(
        `SELECT kind, state, data, source_id, source_incarnation::text AS incarnation FROM persistence_effects WHERE request_id = $1::uuid ORDER BY kind`, [request]);
      expect(rows.map((r) => [r.kind, r.state, r.source_id, r.incarnation])).toEqual([
        ['git', 'queued', source, incarnation], ['withdrawal-mirror', 'queued', source, incarnation],
      ]);
      for (const r of rows) expect(typeof r.data === 'string' ? JSON.parse(r.data) : r.data).toEqual({ marker: 'first' });
      expect(await engine.executeRaw(`SELECT 1 FROM persistence_effects WHERE request_id = $1::uuid`, [unknownRequest])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_effects WHERE request_id = $1::uuid`, [request]);
      await engine.executeRaw(`DELETE FROM persistence_requests WHERE id = $1::uuid`, [request]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [source]);
    }
  },
// end smoke: insertRemirrorEffects
// smoke: listAccessTokenRows
  listAccessTokenRows: async () => {
    // Every access token, revoked ones too, as whole rows newest first; the token hash column is part of the row.
    const hashes = ['smoke-listAccessTokenRows-h1', 'smoke-listAccessTokenRows-h2'];
    await engine.executeRaw(
      `INSERT INTO access_tokens (name, token_hash, scopes, created_at) VALUES ('smoke-listAccessTokenRows-old', $1, '{read}', '2031-01-01T00:00:00Z')`,
      [hashes[0]],
    );
    await engine.executeRaw(
      `INSERT INTO access_tokens (name, token_hash, scopes, created_at, revoked_at) VALUES ('smoke-listAccessTokenRows-new', $1, '{read,write}', '2031-06-01T00:00:00Z', now())`,
      [hashes[1]],
    );
    try {
      const rows = (await engine.listAccessTokenRows()).filter((r) => String(r.name).startsWith('smoke-listAccessTokenRows-'));
      expect(rows.map((r) => r.name)).toEqual(['smoke-listAccessTokenRows-new', 'smoke-listAccessTokenRows-old']);
      expect(rows[0].scopes).toEqual(['read', 'write']);
      expect(rows[0].revoked_at).not.toBeNull();
      expect(rows[1].revoked_at).toBeNull();
      expect(typeof rows[0].id).toBe('string');
      expect(rows[1].token_hash).toBe(hashes[0]);
      expect(new Date(rows[0].created_at as string).getUTCFullYear()).toBe(2031);
    } finally {
      for (const h of hashes) await engine.executeRaw(`DELETE FROM access_tokens WHERE token_hash = $1`, [h]);
    }
  },
// end smoke: listAccessTokenRows
// smoke: listDueWakeWatches
  listDueWakeWatches: async () => {
    // Open, due, unleased watches whose target settled (a job watch on a missing job, a cron watch with a recorded run); leased, ended, future-dated and unsettled ones are not listed; `ids` narrows.
    const principal = 'smoke-listDueWakeWatches';
    const cron = 'smoke-listduewakewatches-cron';
    const insert = async (n: number, event: string, target: string, extra = '', value = '') => {
      const [row] = await engine.executeRaw<{ id: number | string }>(
        `INSERT INTO wake_subscriptions (event, target, principal_kind, principal_id, wake_user, ws_subscription_id, expires_at${extra})
         VALUES ($1, $2, 'local_stdio', $3, 'f0c50000000000000000000000000000', $4, '2099-01-01T00:00:00Z'${value}) RETURNING id`,
        [event, target, principal, `smoke-listDueWakeWatches-ws-${n}`],
      );
      return Number(row.id);
    };
    try {
      const job = await insert(1, 'gbrain.job.finished', '999999999');
      const leased = await insert(2, 'gbrain.job.finished', '999999999', ', lease_until', `, now() + interval '1 hour'`);
      const ended = await insert(3, 'gbrain.job.finished', '999999999', ', state', `, 'ended'`);
      const later = await insert(4, 'gbrain.job.finished', '999999999', ', next_attempt_at', `, now() + interval '1 day'`);
      const cronWatch = await insert(5, 'gbrain.cron.finished', cron);
      const all = [job, leased, ended, later, cronWatch];
      const due = async (ids = all) => (await engine.listDueWakeWatches({ ids })).sort((x, y) => x.id - y.id);
      // The cron has reported no run yet: only the watch on the missing job is due.
      let rows = await due();
      expect(rows.map((r) => r.id)).toEqual([job]);
      expect(rows[0].event).toBe('gbrain.job.finished');
      expect(rows[0].target).toBe('999999999');
      expect(rows[0].principal_kind).toBe('local_stdio');
      expect(rows[0].principal_id).toBe(principal);
      expect(rows[0].attempts).toBe(0);
      expect(rows[0].job_id).toBeNull();
      expect(rows[0].created_us).toMatch(/^\d+$/);
      await engine.executeRaw(`INSERT INTO wake_cron_runs (name, status, finished_at) VALUES ($1, 'ok', now() + interval '1 minute')`, [cron]);
      rows = await due();
      expect(rows.map((r) => r.id)).toEqual([job, cronWatch].sort((x, y) => x - y));
      const cronRow = rows.find((r) => r.id === cronWatch)!;
      expect(cronRow.run_status).toBe('ok');
      expect(Number(cronRow.run_id)).toBeGreaterThan(0);
      expect((await due([cronWatch])).map((r) => r.id)).toEqual([cronWatch]);
      expect(await due([])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM wake_cron_runs WHERE name = $1`, [cron]);
      await engine.executeRaw(`DELETE FROM wake_subscriptions WHERE principal_id = $1`, [principal]);
    }
  },
// end smoke: listDueWakeWatches
// smoke: listFenceCandidateRecords
  listFenceCandidateRecords: async () => {
    // Lists the candidate records of live source incarnations of the op in fingerprint byte order, only the named sources' when given; a record naming a stale incarnation or another op is left out.
    const op = 'smoke-listFenceCandidateRecords';
    const sources = ['smoke-listFenceCandidateRecords-a', 'smoke-listFenceCandidateRecords-b'];
    try {
      for (const id of sources) await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ($1, $1)`, [id]);
      const incarnations = new Map((await engine.executeRaw<{ id: string; incarnation: string }>(
        `SELECT id, incarnation::text AS incarnation FROM sources WHERE id = ANY($1::text[])`, [sources])).map((r) => [r.id, r.incarnation]));
      const insert = (opName: string, fingerprint: string, sourceId: string, incarnation: string) => engine.executeRaw(
        `INSERT INTO op_checkpoints (op, fingerprint, completed_keys) VALUES ($1, $2, $3::text::jsonb)`,
        [opName, fingerprint, JSON.stringify([{ version: 1, source_id: sourceId, incarnation, key: fingerprint }])]);
      await insert(op, 'b-key', sources[1], incarnations.get(sources[1])!);
      await insert(op, 'a-key', sources[0], incarnations.get(sources[0])!);
      await insert(op, 'stale', sources[0], 'c0000000-0000-4000-8000-00000000dead');
      await insert('smoke-listFenceCandidateRecords-other-op', 'other', sources[0], incarnations.get(sources[0])!);
      const keys = async (ids?: string[]) => (await engine.listFenceCandidateRecords(op, ids)).map((r) => (r as unknown as { key: string }).key);
      expect(await keys()).toEqual(['a-key', 'b-key']);
      expect(await keys([sources[1]])).toEqual(['b-key']);
      expect(await keys(['smoke-listFenceCandidateRecords-none'])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op LIKE 'smoke-listFenceCandidateRecords%'`);
      await engine.executeRaw(`DELETE FROM sources WHERE id LIKE 'smoke-listFenceCandidateRecords-%'`);
    }
  },
// end smoke: listFenceCandidateRecords
// smoke: listHandoverReaderPages
  listHandoverReaderPages: async () => {
    // Lists the live pages whose readable_by names any of the given principals by source id then slug in byte order up to the limit, with id, source, slug and frontmatter; a soft-deleted page, a page naming other readers and a page with no readable_by are left out.
    const [first, second] = ['smoke-listHandoverReaderPages-1', 'smoke-listHandoverReaderPages-2'];
    const reader = 'member:smoke-lhrp-reader';
    const slug = (n: string) => `smoke/listhandoverreaderpages/${n}`;
    try {
      for (const id of [first, second]) await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ($1, $1)`, [id]);
      const page = (sid: string, n: string, frontmatter: Record<string, unknown>, deleted = false) => engine.executeRaw<{ id: number }>(
        `INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, frontmatter, deleted_at) VALUES ($1, $2, 'note', $3, 'x', '', $4::text::jsonb, ${deleted ? 'now()' : 'NULL'}) RETURNING id`,
        [sid, slug(n), n, JSON.stringify(frontmatter)]);
      await page(second, 'b', { readable_by: ['smoke-lhrp-reader', 'group:smoke-lhrp-team'] });
      await page(first, 'z', { readable_by: [reader] });
      await page(first, 'a', { readable_by: 'smoke-lhrp-reader' });
      await page(first, 'gone', { readable_by: [reader] }, true);
      await page(first, 'others', { readable_by: ['member:smoke-lhrp-other'] });
      await page(first, 'open', { title: 'no readers' });
      const rows = await engine.listHandoverReaderPages([reader], 10);
      expect(rows.map((r) => `${r.source_id} ${r.slug}`)).toEqual([`${first} ${slug('a')}`, `${first} ${slug('z')}`, `${second} ${slug('b')}`]);
      expect(rows.every((r) => typeof r.id === 'number' || typeof r.id === 'string')).toBe(true);
      expect(rows[0].frontmatter).toEqual({ readable_by: 'smoke-lhrp-reader' });
      expect((await engine.listHandoverReaderPages([reader], 2)).map((r) => r.slug)).toEqual([slug('a'), slug('z')]);
      expect((await engine.listHandoverReaderPages(['group:smoke-lhrp-team'], 10)).map((r) => r.slug)).toEqual([slug('b')]);
      expect(await engine.listHandoverReaderPages(['member:smoke-lhrp-nobody'], 10)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = ANY($1::text[])`, [[first, second]]);
    }
  },
// end smoke: listHandoverReaderPages
// smoke: listHostConsumerRows
  listHostConsumerRows: async () => {
    // Lists a host's consumer rows in start order with text ids and age fields, only that host's; a host with none answers [].
    const uuid = (n: number) => `c0f00000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
    const [host, otherHost, emptyHost] = [uuid(1), uuid(2), uuid(3)];
    try {
      const insert = (hostId: string, pid: number, nonce: string, ageSeconds: number) => engine.executeRaw(
        `INSERT INTO persistence_consumers (host_id, pid, nonce, kind, mode, started_at, renewed_at, host_json_path, persistence_home, version)
         VALUES ($1::uuid, $2, $3, 'serve', 'full', now() - ($4::integer * interval '1 second'), now(), '/smoke/host.json', '/smoke', 'smoke-version')`, [hostId, pid, nonce, ageSeconds]);
      await insert(host, 20, 'smoke-listHostConsumerRows-new', 10);
      await insert(host, 10, 'smoke-listHostConsumerRows-old', 600);
      await insert(otherHost, 30, 'smoke-listHostConsumerRows-other', 10);
      const rows = await engine.listHostConsumerRows(host);
      expect(rows.map((r) => [r.host_id, r.pid, r.nonce, r.kind, r.mode, r.version])).toEqual([
        [host, 10, 'smoke-listHostConsumerRows-old', 'serve', 'full', 'smoke-version'],
        [host, 20, 'smoke-listHostConsumerRows-new', 'serve', 'full', 'smoke-version'],
      ]);
      expect(Number(rows[0].age_ms)).toBeGreaterThanOrEqual(599_000);
      expect(Number(rows[1].age_ms)).toBeLessThan(60_000);
      expect(typeof rows[0].renewed_at).toBe('string');
      expect(await engine.listHostConsumerRows(otherHost, { direct: true })).toHaveLength(1);
      expect(await engine.listHostConsumerRows(emptyHost)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_consumers WHERE nonce LIKE 'smoke-listHostConsumerRows-%'`);
    }
  },
// end smoke: listHostConsumerRows
// smoke: listMemberSourceRows
  listMemberSourceRows: async () => {
    // Lists the member-source bindings by member then source with member id, source id and creation time, all of them for null or only the given member's; a member with no binding lists nothing.
    const members = ['smoke-listmembersourcerows-a', 'smoke-listmembersourcerows-b', 'smoke-listmembersourcerows-none'];
    const sources = ['smoke-listMemberSourceRows-1', 'smoke-listMemberSourceRows-2'];
    try {
      for (const id of sources) await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ($1, $1)`, [id]);
      for (const id of members) await engine.executeRaw(`INSERT INTO access_members (id) VALUES ($1)`, [id]);
      for (const [member, source] of [[members[1], sources[0]], [members[0], sources[1]], [members[0], sources[0]]]) {
        await engine.executeRaw(`INSERT INTO access_member_sources (member_id, source_id) VALUES ($1, $2)`, [member, source]);
      }
      const ours = (rows: Array<{ member_id: string; source_id: string }>) => rows.filter((r) => members.includes(r.member_id)).map((r) => `${r.member_id} ${r.source_id}`);
      const all = await engine.listMemberSourceRows(null);
      expect(ours(all)).toEqual([`${members[0]} ${sources[0]}`, `${members[0]} ${sources[1]}`, `${members[1]} ${sources[0]}`]);
      expect(all.find((r) => r.member_id === members[0])!.created_at).toBeTruthy();
      expect(ours(await engine.listMemberSourceRows(members[0]))).toEqual([`${members[0]} ${sources[0]}`, `${members[0]} ${sources[1]}`]);
      expect((await engine.listMemberSourceRows(members[0])).length).toBe(2);
      expect(await engine.listMemberSourceRows(members[2])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM access_members WHERE id = ANY($1::text[])`, [members]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = ANY($1::text[])`, [sources]);
    }
  },
// end smoke: listMemberSourceRows
// smoke: listOauthClients
  listOauthClients: async () => {
    // Every client row (deleted ones included) ordered by client_name then client_id in byte order, with the typed column shapes.
    const ids = ['smoke-listOauthClients-1', 'smoke-listOauthClients-2', 'smoke-listOauthClients-3'];
    await engine.executeRaw(`INSERT INTO oauth_clients (client_id, client_name, scope) VALUES ($1, 'smoke-listOauthClients-b', 'read')`, [ids[0]]);
    await engine.executeRaw(`INSERT INTO oauth_clients (client_id, client_name) VALUES ($1, 'smoke-listOauthClients-B')`, [ids[1]]);
    await engine.executeRaw(`INSERT INTO oauth_clients (client_id, client_name, deleted_at) VALUES ($1, 'smoke-listOauthClients-b', now())`, [ids[2]]);
    try {
      const rows = (await engine.listOauthClients()).filter((r) => r.client_id.startsWith('smoke-listOauthClients-'));
      // Byte order: upper-case B sorts before lower-case b; equal names fall back to the client id.
      expect(rows.map((r) => r.client_id)).toEqual([ids[1], ids[0], ids[2]]);
      expect(rows[1].scope).toBe('read');
      expect(rows[1].deleted_at).toBeNull();
      expect(rows[1].federated_read).toEqual([]);
      expect(rows[1].client_secret_hash).toBeNull();
      expect(rows[2].deleted_at).toBeInstanceOf(Date);
    } finally {
      for (const id of ids) await engine.executeRaw(`DELETE FROM oauth_clients WHERE client_id = $1`, [id]);
    }
  },
// end smoke: listOauthClients
// smoke: listUntiledSegmentedPages
  listUntiledSegmentedPages: async () => {
    // Lists the live segmented pages of unarchived sources whose live generation's manifest rows do not tile the body (here none), with source, slug, id, revision, generation, body bytes, segment count, origin path, row count and covered bytes (null across a gap), narrowed by source ids and slugs and cut at the limit; a page whose rows tile its body, an inline page and a soft-deleted page are left out.
    const [source, archived] = ['smoke-listUntiledSegmentedPages', 'smoke-listUntiledSegmentedPages-archived'];
    const slug = (n: string) => `smoke/listuntiledsegmentedpages/${n}`;
    try {
      for (const id of [source, archived]) await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ($1, $1)`, [id]);
      await engine.executeRaw(`UPDATE sources SET archived = true WHERE id = $1`, [archived]);
      const segmented = async (sid: string, n: string, deleted = false) => Number((await engine.executeRaw<{ id: number }>(
        `INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, body_storage, body_bytes, body_generation, source_path, deleted_at)
         VALUES ($1, $2, 'note', $3, NULL, NULL, 'segmented', 10, 1, $4, ${deleted ? 'now()' : 'NULL'}) RETURNING id`, [sid, slug(n), n, `notes/${n}.md`]))[0].id);
      const bare = await segmented(source, 'b-bare');
      const gap = await segmented(source, 'a-gap');
      const tiled = await segmented(source, 'c-tiled');
      await segmented(source, 'd-gone', true);
      await segmented(archived, 'e-archived');
      await engine.executeRaw(`INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline) VALUES ($1, $2, 'note', 'Inline', 'x', '')`, [source, slug('f-inline')]);
      await engine.executeRaw(`INSERT INTO page_segment_texts (source_id, sha256, byte_len, line_count, body) VALUES ($1, decode(repeat('cd', 32), 'hex'), 10, 1, decode('30313233343536373839', 'hex'))`, [source]);
      const manifest = (pageId: number, seq: number, byteStart: number, byteLen: number) => engine.executeRaw(
        `INSERT INTO page_body_manifest (page_id, occurrence_id, gen_from, gen_to, seq, region, source_id, sha256, byte_start, byte_len, line_start, line_count, cut_kind, entry_state, static_proj_bytes, static_proj_lines, hash_state, staging_id)
         VALUES ($1, $2, 1, NULL, $3, 'truth', $4, decode(repeat('cd', 32), 'hex'), $5, $6, 0, 1, 'eof', '{}'::jsonb, 0, 0, decode('00', 'hex'), NULL)`,
        [pageId, pageId * 10 + seq, seq, source, byteStart, byteLen]);
      await manifest(tiled, 1, 0, 10);
      await manifest(gap, 1, 0, 4);
      await manifest(gap, 2, 6, 4);
      const scope = { sourceIds: [source, archived] };
      const rows = await engine.listUntiledSegmentedPages(scope);
      expect(rows.map((r) => r.slug)).toEqual([slug('a-gap'), slug('b-bare')]);
      expect(rows[0]).toMatchObject({ source_id: source, page_id: gap, body_generation: 1, body_bytes: 10, source_path: 'notes/a-gap.md', rows: 2, covered_bytes: null });
      expect(rows[1]).toMatchObject({ page_id: bare, rows: 0, covered_bytes: 0 });
      expect(rows[1].revision).toMatch(/^[0-9a-f]{8}-/);
      expect((await engine.listUntiledSegmentedPages({ ...scope, slugs: [slug('b-bare'), slug('c-tiled')] })).map((r) => r.slug)).toEqual([slug('b-bare')]);
      expect((await engine.listUntiledSegmentedPages({ ...scope, limit: 1 })).map((r) => r.slug)).toEqual([slug('a-gap')]);
      expect(await engine.listUntiledSegmentedPages({ sourceIds: ['smoke-listUntiledSegmentedPages-none'] })).toEqual([]);
    } finally {
      // Manifest rows retain the segment-text FK, so remove them before their
      // sources. This leaves the shared seeded engine clean for later smokes.
      await engine.executeRaw(`DELETE FROM page_body_manifest WHERE source_id = ANY($1::text[])`, [[source, archived]]);
      await engine.executeRaw(`DELETE FROM page_segment_texts WHERE source_id = ANY($1::text[])`, [[source, archived]]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = ANY($1::text[])`, [[source, archived]]);
    }
  },
// end smoke: listUntiledSegmentedPages
// smoke: listWakeWatches
  listWakeWatches: async () => {
    // One principal's watches newest first: scope 'open' the open ones, 'open_or_recent' also those updated in the last day; event+target or id narrow it; another member's watches are not listed.
    const principal = 'smoke-listWakeWatches';
    const insert = async (n: number, extra: { state?: string; updated?: string; member?: string | null; target?: string } = {}) => {
      const [row] = await engine.executeRaw<{ id: number | string }>(
        `INSERT INTO wake_subscriptions (event, target, principal_kind, principal_id, member_id, wake_user, ws_subscription_id, expires_at, state, created_at, updated_at)
         VALUES ('gbrain.job.finished', $1, 'local_stdio', $2, $3, 'f0c60000000000000000000000000000', $4, '2099-01-01T00:00:00Z', $5, $6::timestamptz, $7::timestamptz) RETURNING id`,
        [extra.target ?? `t${n}`, principal, extra.member ?? null, `smoke-listWakeWatches-ws-${n}`, extra.state ?? 'open',
          `2020-01-0${n}T00:00:00Z`, extra.updated ?? '2020-01-01T00:00:00Z'],
      );
      return Number(row.id);
    };
    try {
      const old = await insert(1);
      const fresh = await insert(2, { state: 'ended', updated: new Date().toISOString() });
      const stale = await insert(3, { state: 'ended' });
      const newest = await insert(4);
      await insert(5, { member: 'smoke-listWakeWatches-member' });
      const base = { principalKind: 'local_stdio', principalId: principal, memberId: null } as const;
      const open = await engine.listWakeWatches({ ...base, scope: 'open' });
      expect(open.map((r) => r.id)).toEqual([newest, old]);
      expect(open[0]).toMatchObject({ event: 'gbrain.job.finished', target: 't4', state: 'open', attempts: 0, last_error: null, wake_user: 'f0c60000000000000000000000000000', ws_subscription_id: 'smoke-listWakeWatches-ws-4' });
      expect(open[0].created_at).toBeInstanceOf(Date);
      expect(open[0].expires_at).toBeInstanceOf(Date);
      const recent = await engine.listWakeWatches({ ...base, scope: 'open_or_recent' });
      expect(recent.map((r) => r.id)).toEqual([newest, fresh, old]);
      expect(recent.map((r) => r.id)).not.toContain(stale);
      expect((await engine.listWakeWatches({ ...base, scope: 'open', id: old })).map((r) => r.id)).toEqual([old]);
      expect((await engine.listWakeWatches({ ...base, scope: 'open', event: 'gbrain.job.finished', target: 't4' })).map((r) => r.id)).toEqual([newest]);
      expect(await engine.listWakeWatches({ ...base, scope: 'open', event: 'gbrain.job.finished', target: 'nope' })).toEqual([]);
      expect((await engine.listWakeWatches({ ...base, memberId: 'smoke-listWakeWatches-member', scope: 'open' })).map((r) => r.target)).toEqual(['t5']);
    } finally {
      await engine.executeRaw(`DELETE FROM wake_subscriptions WHERE principal_id = $1`, [principal]);
    }
  },
// end smoke: listWakeWatches
// smoke: lockActiveAccessTokens
  lockActiveAccessTokens: async () => {
    // Locks the whole rows of the active tokens an id or an exact name picks; revoked tokens, other names and unknown ids read none.
    const name = 'smoke-lockActiveAccessTokens';
    const ins = async (n: string, hash: string): Promise<string> =>
      (await engine.executeRaw<{ id: string }>(`INSERT INTO access_tokens (name, token_hash) VALUES ($1, $2) RETURNING id::text AS id`, [n, hash]))[0].id;
    const a = await ins(name, `${name}-h1`);
    const b = await ins(name, `${name}-h2`);
    const gone = await ins(`${name}-gone`, `${name}-h3`);
    await engine.executeRaw(`UPDATE access_tokens SET revoked_at = now() WHERE id = $1::uuid`, [gone]);
    const byName = await engine.lockActiveAccessTokens({ name });
    expect(byName.map((r) => String(r.id)).sort()).toEqual([a, b].sort());
    expect(byName.every((r) => r.name === name && r.revoked_at === null)).toBe(true);
    expect((await engine.lockActiveAccessTokens({ name: 'smoke-lockActiveAccess' })).length).toBe(0);
    const [one] = await engine.lockActiveAccessTokens({ id: a });
    expect(String(one.id)).toBe(a);
    expect(one.name).toBe(name);
    expect(one.token_hash).toBe(`${name}-h1`);
    expect(one.grant_revision).toBe(0);
    expect(await engine.lockActiveAccessTokens({ id: gone })).toEqual([]);
    expect(await engine.lockActiveAccessTokens({ id: '00000000-0000-4000-8000-0000000000e1' })).toEqual([]);
  },
// end smoke: lockActiveAccessTokens
// smoke: lockLegacyAccessTokens
  lockLegacyAccessTokens: async () => {
    // Locks the active tokens with no source grant, oldest first; a unified token and a revoked legacy token are left out.
    const p = 'smoke-lockLegacyAccessTokens';
    const ins = (n: string, grant: string | null, created: string) =>
      engine.executeRaw(`INSERT INTO access_tokens (name, token_hash, source_grant, created_at) VALUES ($1, $2, $3, $4::timestamptz)`, [`${p}-${n}`, `${p}-h-${n}`, grant, created]);
    await ins('late', null, '2026-02-02T00:00:00Z');
    await ins('early', null, '2026-01-01T00:00:00Z');
    await ins('unified', 'default', '2026-01-05T00:00:00Z');
    await ins('revoked', null, '2026-01-03T00:00:00Z');
    await engine.executeRaw(`UPDATE access_tokens SET revoked_at = now() WHERE name = $1`, [`${p}-revoked`]);
    const mine = (await engine.lockLegacyAccessTokens()).filter((r) => String(r.name).startsWith(p));
    expect(mine.map((r) => r.name)).toEqual([`${p}-early`, `${p}-late`]);
    expect(mine.every((r) => r.source_grant === null && r.revoked_at === null)).toBe(true);
    expect(mine[0].created_at).toBeInstanceOf(Date);
  },
// end smoke: lockLegacyAccessTokens
// smoke: lockOauthClientName
  lockOauthClientName: async () => {
    // Takes a transaction-scoped advisory lock on the name key: held inside the transaction, released at its end, repeatable on the same key.
    const key = 'smoke-lockOauthClientName-key';
    const held = `SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND granted`;
    const before = (await engine.executeRaw<{ n: number }>(held))[0].n;
    const inside = await engine.transaction(async (tx) => {
      expect(await tx.lockOauthClientName(key)).toBeUndefined();
      await tx.lockOauthClientName(key);
      return (await tx.executeRaw<{ n: number }>(held))[0].n;
    });
    expect(inside).toBe(before + 1);
    expect((await engine.executeRaw<{ n: number }>(held))[0].n).toBe(before);
  },
// end smoke: lockOauthClientName
// smoke: logMcpRequest
  logMcpRequest: async () => {
    // Appends one request log row with its token, agent, operation, latency, status and JSON params; a back-dated created_at is kept and an omitted error message is null.
    const token = 'smoke-logMcpRequest';
    const read = () => engine.executeRaw<{ token_name: string; agent_name: string | null; operation: string; latency_ms: number | null; status: string; params: unknown; error_message: string | null; created_at: Date }>(
      `SELECT token_name, agent_name, operation, latency_ms, status, params, error_message, created_at FROM mcp_request_log WHERE token_name = $1 ORDER BY id`, [token]);
    expect(await read()).toEqual([]);
    await engine.logMcpRequest({ token_name: token, agent_name: 'smoke-agent', operation: 'smoke_op', latency_ms: 12, status: 'success', params: { q: 'smoke', n: 2 } });
    await engine.logMcpRequest({ token_name: token, agent_name: null, operation: 'smoke_op_2', latency_ms: null, status: 'error', error_message: 'boom', created_at: '2020-01-02T03:04:05.000Z' });
    const [first, second] = await read();
    expect(first).toMatchObject({ token_name: token, agent_name: 'smoke-agent', operation: 'smoke_op', latency_ms: 12, status: 'success', params: { q: 'smoke', n: 2 }, error_message: null });
    expect(Date.now() - first.created_at.getTime()).toBeLessThan(60_000);
    expect(second).toMatchObject({ agent_name: null, operation: 'smoke_op_2', latency_ms: null, status: 'error', params: null, error_message: 'boom' });
    expect(second.created_at.toISOString()).toBe('2020-01-02T03:04:05.000Z');
  },
// end smoke: logMcpRequest
// smoke: matchHeadStems
  matchHeadStems: async () => {
    // Returns one row per head in heads order, each with the 1-based indexes of the query terms its stem matches; a head matching nothing gets an empty list.
    const rows = await engine.matchHeadStems(['running', 'cats', 'zebra'], ['cat', 'run', 'dog']);
    expect(rows.map((r) => r.h)).toEqual(['running', 'cats', 'zebra']);
    expect(rows.map((r) => r.i.map(Number))).toEqual([[2], [1], []]);
    expect(await engine.matchHeadStems([], ['cat'])).toEqual([]);
  },
// end smoke: matchHeadStems
// smoke: oauthClientHoldsAuthorization
  oauthClientHoldsAuthorization: async () => {
    // A client holds an authorization while it has an OAuth token or an authorization code; none, another client's rows and an unknown client read false.
    const id = 'smoke-oauthClientHoldsAuthorization';
    const other = `${id}-other`;
    for (const c of [id, other]) await engine.executeRaw(`INSERT INTO oauth_clients (client_id, client_name) VALUES ($1, $1)`, [c]);
    expect(await engine.oauthClientHoldsAuthorization(id)).toBe(false);
    expect(await engine.oauthClientHoldsAuthorization(`${id}-nobody`)).toBe(false);
    await engine.executeRaw(`INSERT INTO oauth_tokens (token_hash, token_type, client_id, expires_at) VALUES ($1, 'access', $2, 4102444800)`, [`${id}-tok`, id]);
    expect(await engine.oauthClientHoldsAuthorization(id)).toBe(true);
    expect(await engine.oauthClientHoldsAuthorization(other)).toBe(false);
    await engine.executeRaw(`DELETE FROM oauth_tokens WHERE client_id = $1`, [id]);
    expect(await engine.oauthClientHoldsAuthorization(id)).toBe(false);
    await engine.executeRaw(
      `INSERT INTO oauth_codes (code_hash, client_id, code_challenge, redirect_uri, expires_at) VALUES ($1, $2, 'challenge', 'http://localhost/cb', 4102444800)`,
      [`${id}-code`, other],
    );
    expect(await engine.oauthClientHoldsAuthorization(other)).toBe(true);
    expect(await engine.oauthClientHoldsAuthorization(id)).toBe(false);
  },
// end smoke: oauthClientHoldsAuthorization
// smoke: oauthClientLive
  oauthClientLive: async () => {
    // A client is live while it exists and is not soft-deleted; a soft-deleted and an unknown client read false.
    const id = 'smoke-oauthClientLive';
    await engine.executeRaw(`INSERT INTO oauth_clients (client_id, client_name) VALUES ($1, $1)`, [id]);
    expect(await engine.oauthClientLive(id)).toBe(true);
    expect(await engine.oauthClientLive(`${id}-nobody`)).toBe(false);
    await engine.executeRaw(`UPDATE oauth_clients SET deleted_at = now() WHERE client_id = $1`, [id]);
    expect(await engine.oauthClientLive(id)).toBe(false);
  },
// end smoke: oauthClientLive
// smoke: persistenceUpkeepStore
  persistenceUpkeepStore: async () => {
    // Builds the upkeep store whose nextScanSlug walks a source's pages in slug order and ends with null, and whose effect probe reads false for an unknown request.
    const src = 'smoke-persistenceUpkeepStore';
    try {
      await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ($1, $1)`, [src]);
      for (const s of ['smoke/upkeep/b', 'smoke/upkeep/a']) {
        await engine.putPage(s, { type: 'note', title: s, compiled_truth: `smoke persistenceUpkeepStore ${s}` }, { sourceId: src });
      }
      const store = await engine.persistenceUpkeepStore();
      expect(await store.nextScanSlug(src, null)).toBe('smoke/upkeep/a');
      expect(await store.nextScanSlug(src, 'smoke/upkeep/a')).toBe('smoke/upkeep/b');
      expect(await store.nextScanSlug(src, 'smoke/upkeep/b')).toBeNull();
      expect(await store.nextScanSlug(`${src}-none`, null)).toBeNull();
      expect(await store.hasUnfinishedEffect('00000000-0000-4000-8000-0000000b0421')).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: persistenceUpkeepStore
// smoke: queueWakeForget
  queueWakeForget: async () => {
    // Queues one pending forget per wake user, never a second while one is pending, and skips it when the named member is still live (a tombstoned member queues it).
    const u = 'b04a1a1a1a1a1a1a1a1a1a1a1a1a1a1'; // a 32-hex wake user
    const m = 'smoke-queuewakeforget'; // member ids are lowercase
    const pending = async (user: string) => (await engine.executeRaw<{ n: number }>(
      `SELECT count(*)::int AS n FROM wake_forgets WHERE wake_user = $1 AND state = 'pending'`, [user]))[0].n;
    try {
      await engine.queueWakeForget(`${u.slice(0, 31)}1`, null);
      expect(await pending(`${u.slice(0, 31)}1`)).toBe(1);
      await engine.queueWakeForget(`${u.slice(0, 31)}1`, null);
      expect(await pending(`${u.slice(0, 31)}1`)).toBe(1);
      await engine.executeRaw(`INSERT INTO access_members (id) VALUES ($1), ($2)`, [`${m}-live`, `${m}-gone`]);
      await engine.executeRaw(`UPDATE access_members SET tombstoned_at = now() WHERE id = $1`, [`${m}-gone`]);
      await engine.queueWakeForget(`${u.slice(0, 31)}2`, `${m}-live`);
      expect(await pending(`${u.slice(0, 31)}2`)).toBe(0);
      await engine.queueWakeForget(`${u.slice(0, 31)}3`, `${m}-gone`);
      expect(await pending(`${u.slice(0, 31)}3`)).toBe(1);
      await engine.queueWakeForget(`${u.slice(0, 31)}4`, `${m}-no-such-member`);
      expect(await pending(`${u.slice(0, 31)}4`)).toBe(1);
    } finally {
      await engine.executeRaw(`DELETE FROM wake_forgets WHERE wake_user LIKE $1`, [`${u.slice(0, 24)}%`]);
      await engine.executeRaw(`DELETE FROM access_members WHERE id LIKE $1`, [`${m}%`]);
    }
  },
// end smoke: queueWakeForget
// smoke: readActiveAccessTokenGrant
  readActiveAccessTokenGrant: async () => {
    // Reads one grant column of the active token with this id ({ value }); a revoked token and an unknown id read null.
    const name = 'smoke-readActiveAccessTokenGrant';
    const [{ id }] = await engine.executeRaw<{ id: string }>(
      `INSERT INTO access_tokens (name, token_hash, permissions, private_pages) VALUES ($1, $2, $3::jsonb, 'granted_sources') RETURNING id::text AS id`,
      [name, `${name}-h`, JSON.stringify({ source_id: 'default', marker: 7 })],
    );
    expect(await engine.readActiveAccessTokenGrant(id, 'permissions')).toEqual({ value: { source_id: 'default', marker: 7 } });
    expect(await engine.readActiveAccessTokenGrant(id, 'private_pages')).toEqual({ value: 'granted_sources' });
    expect(await engine.readActiveAccessTokenGrant('00000000-0000-4000-8000-0000000000e1', 'permissions')).toBeNull();
    await engine.executeRaw(`UPDATE access_tokens SET revoked_at = now() WHERE id = $1::uuid`, [id]);
    expect(await engine.readActiveAccessTokenGrant(id, 'permissions')).toBeNull();
  },
// end smoke: readActiveAccessTokenGrant
// smoke: readChatCensusRows
  readChatCensusRows: async () => {
    // Per source, counts the live chat pages of the chat types and their distinct channels (a DM type page is its own channel), by source id; other types, deleted pages and unlisted sources are left out.
    const src = 'smoke-readChatCensusRows';
    try {
      await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ($1, $1)`, [src]);
      const put = (slug: string, type: string, frontmatter: Record<string, unknown> = {}) =>
        engine.putPage(slug, { type, title: slug, compiled_truth: `smoke readChatCensusRows ${slug}`, frontmatter } as never, { sourceId: src });
      await put('smoke/chatcensus/a', 'chat', { channel: 'general' });
      await put('smoke/chatcensus/b', 'chat', { channel: 'general' });
      await put('smoke/chatcensus/c', 'dm');
      await put('smoke/chatcensus/d', 'note', { channel: 'ignored' });
      await put('smoke/chatcensus/e', 'chat', { channel: 'gone' });
      await engine.softDeletePage('smoke/chatcensus/e', { sourceId: src });
      const rows = await engine.readChatCensusRows([src, `${src}-none`], ['chat', 'dm'], ['dm'], false);
      expect(rows.map((r) => ({ source_id: r.source_id, chat_pages: Number(r.chat_pages), channels: Number(r.channels) })))
        .toEqual([{ source_id: src, chat_pages: 3, channels: 2 }]);
      const chatOnly = await engine.readChatCensusRows([src], ['chat'], [], true);
      expect(chatOnly.map((r) => ({ chat_pages: Number(r.chat_pages), channels: Number(r.channels) }))).toEqual([{ chat_pages: 2, channels: 1 }]);
      expect(await engine.readChatCensusRows([src], ['smoke-no-such-type'], [], false)).toEqual([]);
      expect(await engine.readChatCensusRows([], ['chat'], [], false)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: readChatCensusRows
// smoke: readEntityNewestFacts
  readEntityNewestFacts: async () => {
    // Reads the entity slugs' active facts newest first by valid_from; expired facts, other slugs and other sources read none.
    const a = 'smoke/readEntityNewestFacts/a';
    const b = 'smoke/readEntityNewestFacts/b';
    const add = async (fact: string, slug: string, from: string) =>
      (await engine.insertFact({ fact, source: 'mcp:remember', entity_slug: slug, valid_from: new Date(from) }, { source_id: 'default' })).id;
    const first = await add('smoke readEntityNewestFacts first', a, '2026-01-01T00:00:00Z');
    const third = await add('smoke readEntityNewestFacts third', b, '2026-03-01T00:00:00Z');
    const second = await add('smoke readEntityNewestFacts second', a, '2026-02-01T00:00:00Z');
    const gone = await add('smoke readEntityNewestFacts expired', a, '2026-04-01T00:00:00Z');
    await engine.expireFact(gone);
    const read = (slugs: string[], sourceId = 'default') => engine.readEntityNewestFacts({ sourceId, slugs, remote: false, worldOnly: false });
    const both = await read([a, b]);
    expect(both.map((r) => Number(r.id))).toEqual([third, second, first]);
    expect(both[0]).toMatchObject({ fact: 'smoke readEntityNewestFacts third', entity_slug: b, source: 'mcp:remember' });
    expect((await read([a])).map((r) => Number(r.id))).toEqual([second, first]);
    expect(await read(['smoke/readEntityNewestFacts/none'])).toEqual([]);
    expect(await read([a, b], 'smoke-readEntityNewestFacts-other')).toEqual([]);
  },
// end smoke: readEntityNewestFacts
// smoke: readFeedbackStatus
  readFeedbackStatus: async () => {
    // Counts events, explicit and cited ratings and weights (as deltas around seeded rows), reports the newest rating time, and lists a seeded low and high page weight in the lowest and highest lists.
    const src = 'smoke-readFeedbackStatus';
    const ev = 'smoke-readFeedbackStatus-ev';
    try {
      await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ($1, $1)`, [src]);
      const before = await engine.readFeedbackStatus();
      await engine.executeRaw(`INSERT INTO retrieval_events (id, client_id, op) VALUES ($1, 'smoke-client', 'search')`, [ev]);
      const fb = (signal: string, key: string, rating: number) => engine.executeRaw(
        `INSERT INTO retrieval_feedback (event_id, signal, element_kind, source_id, element_key, client_id, rating, weight_before, weight_after)
         VALUES ($1, $2, 'page', $3, $4, 'smoke-client', $5, 0.5, 0.5)`, [ev, signal, src, key, rating]);
      await fb('explicit', 'low-page', 1);
      await fb('explicit', 'high-page', 5);
      await fb('cited', 'low-page', 3);
      await engine.executeRaw(`INSERT INTO retrieval_weights (source_id, element_kind, element_key, weight) VALUES ($1, 'page', 'low-page', 0.0001), ($1, 'page', 'high-page', 0.9999)`, [src]);
      const after = await engine.readFeedbackStatus();
      expect(after.events - before.events).toBe(1);
      expect(after.ratings_explicit - before.ratings_explicit).toBe(2);
      expect(after.ratings_cited - before.ratings_cited).toBe(1);
      expect(after.weights_total - before.weights_total).toBe(2);
      expect(after.weights_off_neutral - before.weights_off_neutral).toBe(2);
      expect(after.last_rating_at).toBeInstanceOf(Date);
      expect(Date.now() - after.last_rating_at!.getTime()).toBeLessThan(120_000);
      expect(after.lowest.find((r) => r.source_id === src)).toMatchObject({ slug: 'low-page', low_ratings: 1 });
      expect(after.lowest.find((r) => r.source_id === src)!.weight).toBeCloseTo(0.0001, 6);
      expect(after.highest.find((r) => r.source_id === src)).toMatchObject({ slug: 'high-page' });
      expect(after.highest.find((r) => r.source_id === src)!.weight).toBeCloseTo(0.9999, 4);
    } finally {
      await engine.executeRaw(`DELETE FROM retrieval_weights WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM retrieval_events WHERE id = $1`, [ev]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: readFeedbackStatus
// smoke: readGraduationGateRow
  readGraduationGateRow: async () => {
    // Reads the singleton custody row (role, run id, state, source data dir), with the run setting too when asked, and null when there is no row.
    const run = '00000000-0000-4000-8000-0000000b0451';
    try {
      await engine.executeRaw(`DELETE FROM persistence_graduation WHERE singleton = 1`);
      expect(await engine.readGraduationGateRow()).toBeNull();
      await engine.executeRaw(`INSERT INTO persistence_graduation (singleton, role, run_id, state, source_data_dir) VALUES (1, 'target', $1::uuid, 'copying', '/var/tmp/smoke-readGraduationGateRow')`, [run]);
      expect(await engine.readGraduationGateRow()).toEqual({ role: 'target', run_id: run, state: 'copying', source_data_dir: '/var/tmp/smoke-readGraduationGateRow' });
      const withRun = await engine.readGraduationGateRow({ withRunSetting: true });
      expect(withRun).toMatchObject({ role: 'target', run_id: run, state: 'copying' });
      expect(withRun!.run ?? null).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_graduation WHERE singleton = 1`);
    }
  },
// end smoke: readGraduationGateRow
// smoke: readInlinePageRegions
  readInlinePageRegions: async () => {
    // Reads a page's stored compiled truth and timeline columns raw, tombstones included, and null for an unknown id.
    const slug = 'smoke/readinlinepageregions/p';
    const id = Number((await engine.putPage(slug, { type: 'note', title: 'Smoke readInlinePageRegions', compiled_truth: 'smoke readInlinePageRegions truth', timeline: '- 2026-01-01: smoke timeline entry' })).id);
    const got = await engine.readInlinePageRegions(id);
    expect(got).not.toBeNull();
    expect(got!.compiled_truth).toContain('smoke readInlinePageRegions truth');
    expect(got!.timeline).toContain('smoke timeline entry');
    await engine.softDeletePage(slug);
    expect((await engine.readInlinePageRegions(id))!.compiled_truth).toContain('smoke readInlinePageRegions truth');
    expect(await engine.readInlinePageRegions(2147483000)).toBeNull();
  },
// end smoke: readInlinePageRegions
// smoke: readLatestCatalogProvenanceAudit
  readLatestCatalogProvenanceAudit: async () => {
    // Returns the after_grant document of the client's newest audit row that records a catalog provenance; a client with none reads null.
    const id = 'smoke-readLatestCatalogProvenanceAudit';
    await engine.executeRaw(`INSERT INTO oauth_clients (client_id, client_name) VALUES ($1, $1), ($2, $2)`, [id, `${id}-bare`]);
    const audit = (client: string, action: string, doc: unknown) =>
      engine.executeRaw(`INSERT INTO oauth_grant_audit (client_id, actor, action, revision, after_grant) VALUES ($1, 'smoke', $2, 1, $3::text::jsonb)`, [client, action, JSON.stringify(doc)]);
    expect(await engine.readLatestCatalogProvenanceAudit(id)).toBeNull();
    await audit(id, 'register', { catalogProvenance: { catalog: 'first' } });
    await audit(id, 'rescope', { catalogProvenance: { catalog: 'second' }, scope: 'read' });
    await audit(id, 'rescope', { scope: 'read write' });
    expect(await engine.readLatestCatalogProvenanceAudit(id)).toEqual({ catalogProvenance: { catalog: 'second' }, scope: 'read' });
    expect(await engine.readLatestCatalogProvenanceAudit(`${id}-bare`)).toBeNull();
  },
// end smoke: readLatestCatalogProvenanceAudit
// smoke: readLiveOauthClients
  readLiveOauthClients: async () => {
    // Reads the whole rows of the clients not soft-deleted; a soft-deleted client is left out.
    const id = 'smoke-readLiveOauthClients';
    await engine.executeRaw(`INSERT INTO oauth_clients (client_id, client_name, scope) VALUES ($1, 'Live client', 'read'), ($2, 'Gone client', 'read')`, [id, `${id}-gone`]);
    await engine.executeRaw(`UPDATE oauth_clients SET deleted_at = now() WHERE client_id = $1`, [`${id}-gone`]);
    const mine = (await engine.readLiveOauthClients()).filter((c) => c.client_id.startsWith(id));
    expect(mine.map((c) => c.client_id)).toEqual([id]);
    expect(mine[0].client_name).toBe('Live client');
    expect(mine[0].scope).toBe('read');
    expect(mine[0].deleted_at ?? null).toBeNull();
    expect(mine[0].created_at).toBeInstanceOf(Date);
  },
// end smoke: readLiveOauthClients
// smoke: readOauthClientForUpdate
  readOauthClientForUpdate: async () => {
    // Reads the client's whole row (timestamps as Date, bigint columns as numbers) under a row lock, or null for no such client.
    const id = 'smoke-readOauthClientForUpdate';
    await engine.executeRaw(`INSERT INTO oauth_clients (client_id, client_name, scope, client_id_issued_at, token_ttl) VALUES ($1, 'Locked client', 'read', 1700000000, 900)`, [id]);
    const row = await engine.readOauthClientForUpdate(id);
    expect(row).not.toBeNull();
    expect(row!.client_id).toBe(id);
    expect(row!.client_name).toBe('Locked client');
    expect(row!.scope).toBe('read');
    expect(row!.client_id_issued_at).toBe(1700000000);
    expect(row!.token_ttl).toBe(900);
    expect(row!.created_at).toBeInstanceOf(Date);
    expect(await engine.readOauthClientForUpdate(`${id}-nobody`)).toBeNull();
  },
// end smoke: readOauthClientForUpdate
// smoke: readOauthCodeForUpdate
  readOauthCodeForUpdate: async () => {
    // Reads the code of this hash and client under a row lock (expires_at as a number, created_at as a Date); another client's hash reads null.
    const id = 'smoke-readOauthCodeForUpdate';
    await engine.executeRaw(`INSERT INTO oauth_clients (client_id, client_name) VALUES ($1, $1), ($2, $2)`, [id, `${id}-other`]);
    await engine.executeRaw(
      `INSERT INTO oauth_codes (code_hash, client_id, scopes, code_challenge, code_challenge_method, redirect_uri, state, expires_at)
       VALUES ($1, $2, ARRAY['read','write'], 'challenge-1', 'S256', 'http://localhost/cb', 'st-1', 4102444800)`,
      [`${id}-hash`, id],
    );
    const row = await engine.readOauthCodeForUpdate(`${id}-hash`, id);
    expect(row).not.toBeNull();
    expect(row!.code_hash).toBe(`${id}-hash`);
    expect(row!.client_id).toBe(id);
    expect(row!.scopes).toEqual(['read', 'write']);
    expect(row!.code_challenge).toBe('challenge-1');
    expect(row!.code_challenge_method).toBe('S256');
    expect(row!.redirect_uri).toBe('http://localhost/cb');
    expect(row!.state).toBe('st-1');
    expect(row!.expires_at).toBe(4102444800);
    expect(row!.created_at).toBeInstanceOf(Date);
    expect(await engine.readOauthCodeForUpdate(`${id}-hash`, `${id}-other`)).toBeNull();
    expect(await engine.readOauthCodeForUpdate(`${id}-nohash`, id)).toBeNull();
  },
// end smoke: readOauthCodeForUpdate
// smoke: readOauthRefreshTokenForUpdate
  readOauthRefreshTokenForUpdate: async () => {
    // Reads only a refresh token of this hash and client under a row lock; an access token and another client's token read null.
    const id = 'smoke-readOauthRefreshTokenForUpdate';
    await engine.executeRaw(`INSERT INTO oauth_clients (client_id, client_name) VALUES ($1, $1), ($2, $2)`, [id, `${id}-other`]);
    await engine.executeRaw(
      `INSERT INTO oauth_tokens (token_hash, token_type, client_id, scopes, expires_at, resource) VALUES
         ($1, 'refresh', $3, ARRAY['read'], 4102444800, 'http://localhost/mcp'), ($2, 'access', $3, ARRAY['read'], 4102444800, NULL)`,
      [`${id}-refresh`, `${id}-access`, id],
    );
    const row = await engine.readOauthRefreshTokenForUpdate(`${id}-refresh`, id);
    expect(row).not.toBeNull();
    expect(row!.token_type).toBe('refresh');
    expect(row!.client_id).toBe(id);
    expect(row!.scopes).toEqual(['read']);
    expect(row!.expires_at).toBe(4102444800);
    expect(row!.resource).toBe('http://localhost/mcp');
    expect(row!.created_at).toBeInstanceOf(Date);
    expect(await engine.readOauthRefreshTokenForUpdate(`${id}-access`, id)).toBeNull();
    expect(await engine.readOauthRefreshTokenForUpdate(`${id}-refresh`, `${id}-other`)).toBeNull();
  },
// end smoke: readOauthRefreshTokenForUpdate
// smoke: readOpCheckpointDoc
  readOpCheckpointDoc: async () => {
    // Reads the one JSON document an op checkpoint row holds (its first completed key), null when there is no row, no document, or the op or fingerprint differs.
    const op = 'smoke-readOpCheckpointDoc';
    const put = (fingerprint: string, keys: unknown[], name = op) => engine.executeRaw(`INSERT INTO op_checkpoints (op, fingerprint, completed_keys) VALUES ($1, $2, $3::text::jsonb)`, [name, fingerprint, JSON.stringify(keys)]);
    try {
      expect(await engine.readOpCheckpointDoc(op, 'fp-1')).toBeNull();
      await put('fp-1', [{ pages: { 'notes/smoke': { attempts: 2 } }, list: [1, 'two', null] }, 'ignored second key']);
      await put('fp-empty', []);
      await put('fp-other', [{ attempts: 9 }], 'smoke-readOpCheckpointDoc-other');
      expect(await engine.readOpCheckpointDoc(op, 'fp-1')).toEqual({ pages: { 'notes/smoke': { attempts: 2 } }, list: [1, 'two', null] });
      expect(await engine.readOpCheckpointDoc(op, 'fp-empty')).toBeNull();
      expect(await engine.readOpCheckpointDoc(op, 'fp-other')).toBeNull();
      expect(await engine.readOpCheckpointDoc('smoke-readOpCheckpointDoc-other', 'fp-other')).toEqual({ attempts: 9 });
      await engine.executeRaw(`UPDATE op_checkpoints SET completed_keys = $3::text::jsonb WHERE op = $1 AND fingerprint = $2`, [op, 'fp-1', JSON.stringify([{ pages: {} }])]);
      expect(await engine.readOpCheckpointDoc(op, 'fp-1')).toEqual({ pages: {} });
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op LIKE 'smoke-readOpCheckpointDoc%'`);
    }
  },
// end smoke: readOpCheckpointDoc
// smoke: readPageChunkerVersion
  readPageChunkerVersion: async () => {
    // Reads a page's stored chunker version as a number (a negative one included) and null for an unknown id.
    const id = Number((await engine.putPage('smoke/readpagechunkerversion/p', { type: 'note', title: 'Smoke readPageChunkerVersion', compiled_truth: 'smoke readPageChunkerVersion body' })).id);
    await engine.executeRaw(`UPDATE pages SET chunker_version = 7 WHERE id = $1`, [id]);
    expect(await engine.readPageChunkerVersion(id)).toEqual({ chunker_version: 7 });
    await engine.executeRaw(`UPDATE pages SET chunker_version = -3 WHERE id = $1`, [id]);
    expect(await engine.readPageChunkerVersion(id)).toEqual({ chunker_version: -3 });
    expect(await engine.readPageChunkerVersion(2147483000)).toBeNull();
  },
// end smoke: readPageChunkerVersion
// smoke: readRemirrorEffects
  readRemirrorEffects: async () => {
    // Reads a request's effects in kind order with state, error code, whether a recovery is open, whether it parked and the skipped pages; another request and an unknown id read none.
    const [{ id }] = await engine.executeRaw<{ id: string }>(
      `INSERT INTO persistence_requests (principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation)
       VALUES ('application', 'smoke-readRemirrorEffects', gen_random_uuid(), 'put_page', 'default', gen_random_uuid(), 'smoke/remirror', 'smoke-digest', '{}'::jsonb, 0, 0) RETURNING id::text AS id`);
    const eff = (kind: string, state: string, data: unknown, errorCode: string | null, recovery: unknown) => engine.executeRaw(
      `INSERT INTO persistence_effects (request_id, kind, data, state, error_code, recovery) VALUES ($1::uuid, $2, $3::text::jsonb, $4, $5, $6::text::jsonb)`,
      [id, kind, JSON.stringify(data), state, errorCode, recovery === null ? null : JSON.stringify(recovery)]);
    await eff('smoke_b_kind', 'failed', { skipped: [{ slug: 'smoke/skipped', reason: 'busy' }] }, 'smoke_code', { attempt: 1 });
    await eff('smoke_a_kind', 'committed', { parked: true }, null, null);
    const rows = await engine.readRemirrorEffects(id);
    expect(rows).toEqual([
      { kind: 'smoke_a_kind', state: 'committed', error_code: null, recovering: false, parked: true, skipped: [] },
      { kind: 'smoke_b_kind', state: 'failed', error_code: 'smoke_code', recovering: true, parked: false, skipped: [{ slug: 'smoke/skipped', reason: 'busy' }] },
    ]);
    expect(await engine.readRemirrorEffects('00000000-0000-4000-8000-0000000b0461')).toEqual([]);
  },
// end smoke: readRemirrorEffects
// smoke: readSharedSourceRows
  readSharedSourceRows: async () => {
    // Reads every source not archived, by id, with its config, a guest flag (config.guest or a guest_sources row) and its owners; an archived source is left out.
    const id = 'smoke-readSharedSourceRows';
    try {
      await engine.executeRaw(
        `INSERT INTO sources (id, name, config, archived) VALUES ($1, $1, '{"guest": true}'::jsonb, false), ($2, $2, '{}'::jsonb, true)`,
        [`${id}-guest`, `${id}-archived`],
      );
      const rows = await engine.readSharedSourceRows();
      const mine = rows.filter((r) => String(r.id).startsWith(id));
      expect(mine.map((r) => r.id)).toEqual([`${id}-guest`]);
      expect(mine[0].guest).toBe(true);
      expect(mine[0].owners).toEqual([]);
      expect(mine[0].config).toEqual({ guest: true });
      const def = rows.find((r) => r.id === 'default');
      expect(def).toBeDefined();
      expect(def!.guest).toBe(false);
      const ids = rows.map((r) => String(r.id));
      expect(ids).toEqual([...ids].sort());
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id LIKE $1`, [`${id}%`]);
    }
  },
// end smoke: readSharedSourceRows
// smoke: readSourceArchivedForShare
  readSourceArchivedForShare: async () => {
    // Reads the source's archived flag under a share lock: false for an active source, true for an archived one, null for no such source.
    const id = 'smoke-readSourceArchivedForShare';
    try {
      await engine.executeRaw(`INSERT INTO sources (id, name, archived) VALUES ($1, $1, true)`, [id]);
      expect(await engine.readSourceArchivedForShare(id)).toBe(true);
      expect(await engine.readSourceArchivedForShare('default')).toBe(false);
      expect(await engine.readSourceArchivedForShare(`${id}-nobody`)).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [id]);
    }
  },
// end smoke: readSourceArchivedForShare
// smoke: readSourceAttestState
  readSourceAttestState: async () => {
    // Reads the source's archived flag and its config document; null for no such source.
    const id = 'smoke-readSourceAttestState';
    try {
      await engine.executeRaw(`INSERT INTO sources (id, name, config, archived) VALUES ($1, $1, '{"attest": {"marked": true}}'::jsonb, true)`, [id]);
      expect(await engine.readSourceAttestState(id)).toEqual({ archived: true, config: { attest: { marked: true } } });
      const def = await engine.readSourceAttestState('default');
      expect(def).not.toBeNull();
      expect(def!.archived).toBe(false);
      expect(typeof def!.config).toBe('object');
      expect(await engine.readSourceAttestState(`${id}-nobody`)).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [id]);
    }
  },
// end smoke: readSourceAttestState
// smoke: readSourceCheckoutRoot
  readSourceCheckoutRoot: async () => {
    // Reads the source's incarnation and its checkout root (the source's own path when this host binds none); null for an unknown source.
    const src = 'smoke-readSourceCheckoutRoot';
    try {
      await engine.executeRaw(`INSERT INTO sources (id, name, local_path) VALUES ($1, $1, '/var/tmp/smoke-readSourceCheckoutRoot')`, [src]);
      const [{ incarnation }] = await engine.executeRaw<{ incarnation: string }>(`SELECT incarnation::text AS incarnation FROM sources WHERE id = $1`, [src]);
      expect(await engine.readSourceCheckoutRoot(src, null)).toEqual({ incarnation, root: '/var/tmp/smoke-readSourceCheckoutRoot' });
      expect(await engine.readSourceCheckoutRoot(src, '00000000-0000-4000-8000-0000000b0471')).toEqual({ incarnation, root: '/var/tmp/smoke-readSourceCheckoutRoot' });
      const def = await engine.readSourceCheckoutRoot('default', null);
      expect(def).not.toBeNull();
      expect(typeof def!.incarnation).toBe('string');
      expect(await engine.readSourceCheckoutRoot(`${src}-none`, null)).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: readSourceCheckoutRoot
// smoke: readTokenLifetimeClampedClients
  readTokenLifetimeClampedClients: async () => {
    // Lists (once each) the clients an upgrade migration clamped: only 'migration' audit rows of clamp_token_ttl or shorten_access_tokens count.
    const id = 'smoke-readTokenLifetimeClampedClients';
    const ids = { clamped: `${id}-clamped`, shortened: `${id}-shortened`, other: `${id}-other` };
    await engine.executeRaw(`INSERT INTO oauth_clients (client_id, client_name) SELECT v, v FROM unnest($1::text[]) AS v`, [Object.values(ids)]);
    const audit = (client: string, actor: string, action: string) =>
      engine.executeRaw(`INSERT INTO oauth_grant_audit (client_id, actor, action, revision, after_grant) VALUES ($1, $2, $3, 1, '{}'::jsonb)`, [client, actor, action]);
    await audit(ids.clamped, 'migration', 'clamp_token_ttl');
    await audit(ids.clamped, 'migration', 'clamp_token_ttl');
    await audit(ids.shortened, 'migration', 'shorten_access_tokens');
    await audit(ids.other, 'migration', 'register');
    await audit(ids.other, 'someone', 'clamp_token_ttl');
    const mine = (await engine.readTokenLifetimeClampedClients()).filter((c) => c.startsWith(id));
    expect([...mine].sort()).toEqual([ids.clamped, ids.shortened]);
  },
// end smoke: readTokenLifetimeClampedClients
// smoke: readUnembeddedPageSummary
  readUnembeddedPageSummary: async () => {
    // Counts the source's live pages with a chunk that has no vector, with the oldest edit, skipping embed_skip pages, deleted pages and other sources.
    const src = 'smoke-readUnembeddedPageSummary';
    try {
      await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ($1, $1)`, [src]);
      expect(await engine.readUnembeddedPageSummary(src, 'embedding')).toEqual({ pages: 0, oldest: null, held: 0 });
      const note = async (slug: string, frontmatter: Record<string, unknown> = {}) => {
        await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: slug, timeline: '', frontmatter }, { sourceId: src });
        await engine.sealChunks(slug, [{ chunk_index: 0, chunk_text: slug, chunk_source: 'compiled_truth' }], { sourceId: src });
      };
      await note('smoke/unembedded/waiting');
      await note('smoke/unembedded/also-waiting');
      await note('smoke/unembedded/skipped', { embed_skip: { reason: 'manual' } });
      await note('smoke/unembedded/gone');
      await engine.softDeletePage('smoke/unembedded/gone', { sourceId: src });
      const got = await engine.readUnembeddedPageSummary(src, 'embedding');
      expect({ pages: Number(got.pages), held: Number(got.held) }).toEqual({ pages: 2, held: 0 });
      expect(got.oldest).toBeInstanceOf(Date);
      expect(await engine.readUnembeddedPageSummary(`${src}-none`, 'embedding')).toEqual({ pages: 0, oldest: null, held: 0 });
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: readUnembeddedPageSummary
// smoke: readWriteWatermarkRow
  readWriteWatermarkRow: async () => {
    // Reads the source's sync point and its outstanding requests of the current incarnation (count, first sequence), with the newest request sequence only when none is pending; nulls and 0 for an unknown source.
    const src = 'smoke-readWriteWatermarkRow';
    try {
      await engine.executeRaw(`INSERT INTO sources (id, name, last_commit, last_sync_at) VALUES ($1, $1, 'smoke-commit', '2026-01-02T03:04:05Z')`, [src]);
      const idle = await engine.readWriteWatermarkRow(src);
      expect(idle).toMatchObject({ last_commit: 'smoke-commit', pending_min: null, pending_since: null });
      expect(Number(idle.pending_count)).toBe(0);
      expect(new Date(idle.last_sync_at as string).toISOString()).toBe('2026-01-02T03:04:05.000Z');
      const req = async (state: string) => Number((await engine.executeRaw<{ sequence: number }>(
        `INSERT INTO persistence_requests (principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation, state)
         SELECT 'application', 'smoke-readWriteWatermarkRow', gen_random_uuid(), 'put_page', id, incarnation, 'smoke/watermark', 'smoke-digest', '{}'::jsonb, 0, 0, $2 FROM sources WHERE id = $1
         RETURNING sequence`, [src, state]))[0].sequence);
      const done = await req('committed');
      const first = await req('queued');
      await req('running');
      const busy = await engine.readWriteWatermarkRow(src);
      expect(Number(busy.pending_count)).toBe(2);
      expect(Number(busy.pending_min)).toBe(first);
      expect(first).toBeGreaterThan(done);
      expect(busy.pending_since).not.toBeNull();
      expect(busy.newest_sequence).toBeNull();
      const none = await engine.readWriteWatermarkRow(`${src}-none`);
      expect(none).toMatchObject({ last_commit: null, last_sync_at: null, pending_min: null, pending_count: 0, pending_since: null });
      expect(Number(none.newest_sequence)).toBeGreaterThanOrEqual(first);
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_requests WHERE principal_id = 'smoke-readWriteWatermarkRow'`);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: readWriteWatermarkRow
// smoke: recordConnectorSyncAttempt
  recordConnectorSyncAttempt: async () => {
    // Stores the seed record for an existing source once, stamps the first attempt time into it on the next call and never moves that time afterwards; an unknown source returns false and stores nothing.
    const src = 'smoke-recordConnectorSyncAttempt';
    const read = async () => (await engine.executeRaw<{ rec: Record<string, unknown> }>(
      `SELECT completed_keys->0 AS rec FROM op_checkpoints WHERE op = 'managed-connector-state' AND completed_keys->0->>'marker' = $1`, [src])).map((r) => r.rec);
    try {
      await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ($1, $1)`, [src]);
      expect(await read()).toEqual([]);
      expect(await engine.recordConnectorSyncAttempt(src, '2026-02-02T00:00:00.000Z', [{ marker: src, attempts: 0 }])).toBe(true);
      expect(await read()).toEqual([{ marker: src, attempts: 0 }]);
      expect(await engine.recordConnectorSyncAttempt(src, '2026-02-02T00:00:00.000Z', [{ marker: src, attempts: 0 }])).toBe(true);
      expect(await read()).toEqual([{ marker: src, attempts: 0, first_attempt_at: '2026-02-02T00:00:00.000Z' }]);
      expect(await engine.recordConnectorSyncAttempt(src, '2026-03-03T00:00:00.000Z', [{ marker: src, attempts: 0 }])).toBe(true);
      expect((await read())[0].first_attempt_at).toBe('2026-02-02T00:00:00.000Z');
      expect(await engine.recordConnectorSyncAttempt(`${src}-none`, '2026-02-02T00:00:00.000Z', [{ marker: `${src}-none` }])).toBe(false);
      expect((await engine.executeRaw(`SELECT 1 FROM op_checkpoints WHERE op = 'managed-connector-state' AND completed_keys->0->>'marker' = $1`, [`${src}-none`])).length).toBe(0);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = 'managed-connector-state' AND completed_keys->0->>'marker' = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: recordConnectorSyncAttempt
// smoke: recordDerivationEdges
  recordDerivationEdges: async () => {
    // Writes one derivation_inputs row per input edge under the derived row and source, and a repeat of the same edges adds none.
    const derived = { table: 'facts', id: 'smoke-recordDerivationEdges-d' };
    const edges = [{ table: 'pages', id: 'smoke-recordDerivationEdges-1' }, { table: 'takes', id: 'smoke-recordDerivationEdges-2' }];
    const read = () => engine.executeRaw<{ input_table: string; input_id: string; source_id: string | null }>(
      `SELECT input_table, input_id, source_id FROM derivation_inputs WHERE derived_table = $1 AND derived_id = $2 ORDER BY input_id`, [derived.table, derived.id]);
    expect(await read()).toEqual([]);
    await engine.recordDerivationEdges(derived, 'default', edges);
    await engine.recordDerivationEdges(derived, 'default', edges);
    expect(await read()).toEqual([
      { input_table: 'pages', input_id: 'smoke-recordDerivationEdges-1', source_id: 'default' },
      { input_table: 'takes', input_id: 'smoke-recordDerivationEdges-2', source_id: 'default' },
    ]);
    await engine.recordDerivationEdges(derived, 'default', []);
    expect((await read()).length).toBe(2);
  },
// end smoke: recordDerivationEdges
// smoke: releaseStaleOriginParkHolds
  releaseStaleOriginParkHolds: async () => {
    // Drops the held request id and tombstone stamp from a park whose page is live or was deleted again, keeps the park's other fields, and leaves a park whose tombstone still matches and a park of another op alone.
    const op = 'smoke-releaseStaleOriginParkHolds';
    const mk = async (slug: string) => Number((await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `smoke releaseStaleOriginParkHolds ${slug}` })).id);
    const matching = await mk('smoke/releasestaleoriginparkholds/matching');
    const redeleted = await mk('smoke/releasestaleoriginparkholds/redeleted');
    const live = await mk('smoke/releasestaleoriginparkholds/live');
    await engine.softDeletePage('smoke/releasestaleoriginparkholds/matching');
    await engine.softDeletePage('smoke/releasestaleoriginparkholds/redeleted');
    const [{ us }] = await engine.executeRaw<{ us: string }>(`SELECT floor(extract(epoch FROM deleted_at) * 1000000)::bigint::text AS us FROM pages WHERE id = $1`, [matching]);
    const park = (o: string, pageId: number, stamp: string) => engine.executeRaw(
      `INSERT INTO op_checkpoints (op, fingerprint, completed_keys) VALUES ($1, $2, $3::text::jsonb)`,
      [o, String(pageId), JSON.stringify([{ keep: 'field', held_request_id: 'req-1', held_deleted_us: stamp }])]);
    await park(op, matching, us);
    await park(op, redeleted, '1');
    await park(op, live, us);
    await park(`${op}-other`, live, us);
    const read = async (o: string, pageId: number) => (await engine.executeRaw<{ rec: Record<string, unknown> }>(
      `SELECT completed_keys->0 AS rec FROM op_checkpoints WHERE op = $1 AND fingerprint = $2`, [o, String(pageId)]))[0].rec;
    await engine.releaseStaleOriginParkHolds(op);
    expect(await read(op, matching)).toEqual({ keep: 'field', held_request_id: 'req-1', held_deleted_us: us });
    expect(await read(op, redeleted)).toEqual({ keep: 'field' });
    expect(await read(op, live)).toEqual({ keep: 'field' });
    expect(await read(`${op}-other`, live)).toEqual({ keep: 'field', held_request_id: 'req-1', held_deleted_us: us });
  },
// end smoke: releaseStaleOriginParkHolds
// smoke: revokeLocalWriterRow
  revokeLocalWriterRow: async () => {
    // Stamps revoked_at on a registered local writer and returns true, a second revoke keeps the first time, and an unknown writer returns false.
    const id = '00000000-0000-4000-8000-0000000b0491';
    try {
      await engine.executeRaw(`INSERT INTO persistence_local_writers (id, lane, credential_hash, grant_ceiling) VALUES ($1::uuid, 'cli', 'smoke-hash', '{}'::jsonb)`, [id]);
      const read = async () => (await engine.executeRaw<{ revoked_at: Date | null }>(`SELECT revoked_at FROM persistence_local_writers WHERE id = $1::uuid`, [id]))[0].revoked_at;
      expect(await read()).toBeNull();
      expect(await engine.revokeLocalWriterRow(id)).toBe(true);
      const first = await read();
      expect(first).toBeInstanceOf(Date);
      await engine.executeRaw(`SELECT pg_sleep(0.02)`);
      expect(await engine.revokeLocalWriterRow(id)).toBe(true);
      expect((await read())!.getTime()).toBe(first!.getTime());
      expect(await engine.revokeLocalWriterRow('00000000-0000-4000-8000-0000000b04ff')).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_local_writers WHERE id = $1::uuid`, [id]);
    }
  },
// end smoke: revokeLocalWriterRow
// smoke: setAccessTokenReadSharedRevision
  setAccessTokenReadSharedRevision: async () => {
    // Stamps the token's read-shared revision and clears it with null; an unknown id changes nothing and does not throw.
    const name = 'smoke-setAccessTokenReadSharedRevision';
    const [{ id }] = await engine.executeRaw<{ id: string }>(`INSERT INTO access_tokens (name, token_hash) VALUES ($1, $2) RETURNING id::text AS id`, [name, `${name}-h`]);
    const read = async () => (await engine.executeRaw<{ r: number | null }>(`SELECT read_shared_revision AS r FROM access_tokens WHERE id = $1::uuid`, [id]))[0].r;
    expect(await read()).toBeNull();
    expect(await engine.setAccessTokenReadSharedRevision(id, 4)).toBeUndefined();
    expect(await read()).toBe(4);
    await engine.setAccessTokenReadSharedRevision(id, null);
    expect(await read()).toBeNull();
    await engine.setAccessTokenReadSharedRevision('00000000-0000-4000-8000-0000000000e1', 9);
    expect(await read()).toBeNull();
  },
// end smoke: setAccessTokenReadSharedRevision
// smoke: setOauthClientReadSharedRevision
  setOauthClientReadSharedRevision: async () => {
    // Stamps the client's read-shared revision and clears it with null; another client is untouched.
    const id = 'smoke-setOauthClientReadSharedRevision';
    await engine.executeRaw(`INSERT INTO oauth_clients (client_id, client_name) VALUES ($1, $1), ($2, $2)`, [id, `${id}-other`]);
    const read = async (c: string) => (await engine.executeRaw<{ r: number | null }>(`SELECT read_shared_revision AS r FROM oauth_clients WHERE client_id = $1`, [c]))[0].r;
    expect(await read(id)).toBeNull();
    await engine.setOauthClientReadSharedRevision(id, 5);
    expect(await read(id)).toBe(5);
    expect(await read(`${id}-other`)).toBeNull();
    await engine.setOauthClientReadSharedRevision(id, null);
    expect(await read(id)).toBeNull();
  },
// end smoke: setOauthClientReadSharedRevision
// smoke: setOauthClientTokenTtl
  setOauthClientTokenTtl: async () => {
    // Sets the client's access-token lifetime in seconds and returns true; an unknown client returns false and changes nothing.
    const id = 'smoke-setOauthClientTokenTtl';
    await engine.executeRaw(`INSERT INTO oauth_clients (client_id, client_name) VALUES ($1, $1)`, [id]);
    const read = async () => (await engine.executeRaw<{ ttl: number | null }>(`SELECT token_ttl AS ttl FROM oauth_clients WHERE client_id = $1`, [id]))[0].ttl;
    expect(await engine.setOauthClientTokenTtl(id, 1800)).toBe(true);
    expect(await read()).toBe(1800);
    expect(await engine.setOauthClientTokenTtl(id, 60)).toBe(true);
    expect(await read()).toBe(60);
    expect(await engine.setOauthClientTokenTtl(`${id}-nobody`, 1800)).toBe(false);
  },
// end smoke: setOauthClientTokenTtl
// smoke: settleWakeForget
  settleWakeForget: async () => {
    // Settles a forget that holds the matching lease to its new state, attempts and error and drops the lease; a wrong lease or an already settled forget returns false.
    const u = 'b04b2b2b2b2b2b2b2b2b2b2b2b2b2b2b'; // a 32-hex wake user
    try {
      const [{ id, lease }] = await engine.executeRaw<{ id: number; lease: string }>(
        `INSERT INTO wake_forgets (wake_user, lease_until) VALUES ($1, now() + interval '60 seconds')
         RETURNING id::int AS id, (floor(extract(epoch FROM lease_until) * 1000000))::bigint::text AS lease`, [u]);
      expect(await engine.settleWakeForget({ id, lease: '1', state: 'done', attempts: 1, error: null })).toBe(false);
      expect(await engine.settleWakeForget({ id, lease, state: 'pending', attempts: 2, error: 'boom', delayS: 600 })).toBe(true);
      const read = () => engine.executeRaw<{ state: string; attempts: number; last_error: string | null; leased: boolean; later: boolean }>(
        `SELECT state, attempts, last_error, lease_until IS NOT NULL AS leased, next_attempt_at > now() + interval '300 seconds' AS later FROM wake_forgets WHERE id = $1`, [id]);
      expect(await read()).toEqual([{ state: 'pending', attempts: 2, last_error: 'boom', leased: false, later: true }]);
      expect(await engine.settleWakeForget({ id, lease, state: 'done', attempts: 3, error: null })).toBe(false);
      await engine.executeRaw(`UPDATE wake_forgets SET lease_until = now() + interval '60 seconds' WHERE id = $1`, [id]);
      const [{ lease: lease2 }] = await engine.executeRaw<{ lease: string }>(
        `SELECT (floor(extract(epoch FROM lease_until) * 1000000))::bigint::text AS lease FROM wake_forgets WHERE id = $1`, [id]);
      expect(await engine.settleWakeForget({ id, lease: lease2, state: 'done', attempts: 3, error: null })).toBe(true);
      expect(await read()).toMatchObject([{ state: 'done', attempts: 3, last_error: null, leased: false }]);
      expect(await engine.settleWakeForget({ id, lease: lease2, state: 'dead', attempts: 4, error: null })).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM wake_forgets WHERE wake_user = $1`, [u]);
    }
  },
// end smoke: settleWakeForget
// smoke: settleWakeWatch
  settleWakeWatch: async () => {
    // Settles an open watch that holds the matching lease to its new state, marker, attempts and error and drops the lease; a wrong lease or an ended watch returns false.
    const u = 'b04c3c3c3c3c3c3c3c3c3c3c3c3c3c3c'; // a 32-hex wake user
    try {
      const [{ id, lease }] = await engine.executeRaw<{ id: number; lease: string }>(
        `INSERT INTO wake_subscriptions (event, target, principal_kind, principal_id, wake_user, ws_subscription_id, expires_at, lease_until)
         VALUES ('gbrain.smoke_event', 'smoke-target', 'oauth_client', $1, $1, $1, now() + interval '1 day', now() + interval '60 seconds')
         RETURNING id::int AS id, (floor(extract(epoch FROM lease_until) * 1000000))::bigint::text AS lease`, [u]);
      const read = () => engine.executeRaw<{ state: string; delivered_marker: string | null; attempts: number; last_error: string | null; leased: boolean }>(
        `SELECT state, delivered_marker, attempts, last_error, lease_until IS NOT NULL AS leased FROM wake_subscriptions WHERE id = $1`, [id]);
      expect(await engine.settleWakeWatch({ id, lease: '1', state: 'delivered' })).toBe(false);
      expect((await read())[0].leased).toBe(true);
      expect(await engine.settleWakeWatch({ id, lease, state: 'open', marker: 'm-1', attempts: 2, delayS: 30, error: 'retry' })).toBe(true);
      expect(await read()).toEqual([{ state: 'open', delivered_marker: 'm-1', attempts: 2, last_error: 'retry', leased: false }]);
      await engine.executeRaw(`UPDATE wake_subscriptions SET lease_until = now() + interval '60 seconds' WHERE id = $1`, [id]);
      const [{ lease: lease2 }] = await engine.executeRaw<{ lease: string }>(
        `SELECT (floor(extract(epoch FROM lease_until) * 1000000))::bigint::text AS lease FROM wake_subscriptions WHERE id = $1`, [id]);
      expect(await engine.settleWakeWatch({ id, lease: lease2, state: 'delivered' })).toBe(true);
      expect(await read()).toEqual([{ state: 'delivered', delivered_marker: 'm-1', attempts: 2, last_error: null, leased: false }]);
      expect(await engine.settleWakeWatch({ id, lease: lease2, state: 'dead' })).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM wake_subscriptions WHERE principal_id = $1`, [u]);
    }
  },
// end smoke: settleWakeWatch
// smoke: softDeleteOauthClient
  softDeleteOauthClient: async () => {
    // Stamps deleted_at on the client and keeps the row (and its tokens); the client then reads as not live, another client stays live.
    const id = 'smoke-softDeleteOauthClient';
    await engine.executeRaw(`INSERT INTO oauth_clients (client_id, client_name) VALUES ($1, $1), ($2, $2)`, [id, `${id}-other`]);
    await engine.executeRaw(`INSERT INTO oauth_tokens (token_hash, token_type, client_id, expires_at) VALUES ($1, 'access', $2, 4102444800)`, [`${id}-tok`, id]);
    const live = async (clientId: string) => (await engine.executeRaw<{ live: boolean }>(`SELECT deleted_at IS NULL AS live FROM oauth_clients WHERE client_id = $1`, [clientId]))[0]?.live === true;
    try {
      expect(await live(id)).toBe(true);
      expect(await engine.softDeleteOauthClient(id)).toBeUndefined();
      const [row] = await engine.executeRaw<{ deleted_at: Date | null }>(`SELECT deleted_at FROM oauth_clients WHERE client_id = $1`, [id]);
      expect(row.deleted_at).toBeInstanceOf(Date);
      expect(await live(id)).toBe(false);
      expect(await live(`${id}-other`)).toBe(true);
      expect((await engine.executeRaw(`SELECT 1 FROM oauth_tokens WHERE client_id = $1`, [id])).length).toBe(1);
      await engine.softDeleteOauthClient(`${id}-nobody`);
    } finally {
      await engine.executeRaw(`DELETE FROM oauth_clients WHERE client_id IN ($1, $2)`, [id, `${id}-other`]);
    }
  },
// end smoke: softDeleteOauthClient
// smoke: stampWorktreeHeartbeats
  stampWorktreeHeartbeats: async () => {
    // Stamps heartbeat_at to now on every worktree the host owns and leaves another host's worktrees untouched.
    const host = '00000000-0000-4000-8000-0000000b04a1';
    const other = '00000000-0000-4000-8000-0000000b04a2';
    try {
      const ins = async (h: string) => (await engine.executeRaw<{ id: string }>(
        `INSERT INTO persistence_worktrees (owner_host_id, state, heartbeat_at) VALUES ($1::uuid, 'active', '2020-01-01T00:00:00Z') RETURNING id::text AS id`, [h]))[0].id;
      const mine1 = await ins(host);
      const mine2 = await ins(host);
      const theirs = await ins(other);
      const beat = async (id: string) => (await engine.executeRaw<{ heartbeat_at: Date }>(`SELECT heartbeat_at FROM persistence_worktrees WHERE id = $1::uuid`, [id]))[0].heartbeat_at;
      await engine.stampWorktreeHeartbeats(host);
      for (const id of [mine1, mine2]) expect(Date.now() - (await beat(id)).getTime()).toBeLessThan(60_000);
      expect((await beat(theirs)).toISOString()).toBe('2020-01-01T00:00:00.000Z');
      await engine.stampWorktreeHeartbeats('00000000-0000-4000-8000-0000000b04a3');
      expect((await beat(theirs)).toISOString()).toBe('2020-01-01T00:00:00.000Z');
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_worktrees WHERE owner_host_id = ANY($1::uuid[])`, [[host, other]]);
    }
  },
// end smoke: stampWorktreeHeartbeats
// smoke: topologyStore
  topologyStore: async () => {
    // Builds the topology store, whose reads answer for the default source, a source with an OAuth client, and unknown ids.
    const src = 'smoke-topologyStore';
    try {
      await engine.executeRaw(`INSERT INTO sources (id, name, local_path) VALUES ($1, 'Smoke Topology', '/var/tmp/smoke-topologyStore')`, [src]);
      const store = await engine.topologyStore();
      const def = await store.readSource('default');
      expect(def).toMatchObject({ id: 'default', archived: false });
      const mine = await store.readSource(src);
      expect(mine).toMatchObject({ id: src, archived: false, name: 'Smoke Topology', local_path: '/var/tmp/smoke-topologyStore' });
      expect(typeof mine!.incarnation).toBe('string');
      expect(await store.readSource(`${src}-none`)).toBeNull();
      expect(await store.oauthClientOf(src)).toBeNull();
      await engine.executeRaw(`INSERT INTO oauth_clients (client_id, client_name, redirect_uris, source_id) VALUES ('smoke-topologyStore-client', 'smoke', '{}', $1)`, [src]);
      expect(await store.oauthClientOf(src)).toBe('smoke-topologyStore-client');
      expect(await store.isExpiredArchive(src)).toBe(false);
      expect(await store.worktreeHasMember('00000000-0000-4000-8000-0000000b0431')).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM oauth_clients WHERE client_id = 'smoke-topologyStore-client'`);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: topologyStore
// smoke: touchAccessTokenLastUsed
  touchAccessTokenLastUsed: async () => {
    // Stamps last_used_at once per 60 s; the unified form leaves a legacy-shape token (no source_grant) for its first-read conversion.
    const p = 'smoke-touchAccessTokenLastUsed';
    const ins = async (n: string, grant: string | null): Promise<string> =>
      (await engine.executeRaw<{ id: string }>(`INSERT INTO access_tokens (name, token_hash, source_grant) VALUES ($1, $2, $3) RETURNING id::text AS id`, [`${p}-${n}`, `${p}-h-${n}`, grant]))[0].id;
    const used = async (id: string) => (await engine.executeRaw<{ t: Date | null }>(`SELECT last_used_at AS t FROM access_tokens WHERE id = $1::uuid`, [id]))[0].t;
    const unified = await ins('unified', 'default');
    const legacy = await ins('legacy', null);
    expect(await used(unified)).toBeNull();
    expect(await engine.touchAccessTokenLastUsed(unified, true)).toBeUndefined();
    const first = await used(unified);
    expect(first).toBeInstanceOf(Date);
    await engine.touchAccessTokenLastUsed(unified, true);
    expect((await used(unified))!.getTime()).toBe(first!.getTime());
    await engine.touchAccessTokenLastUsed(legacy, true);
    expect(await used(legacy)).toBeNull();
    await engine.touchAccessTokenLastUsed(legacy, false);
    expect(await used(legacy)).toBeInstanceOf(Date);
  },
// end smoke: touchAccessTokenLastUsed
// smoke: wordLexemes
  wordLexemes: async () => {
    // Maps each word to its lexemes under the brain's full-text config, stemmed and sorted, with no lexemes for a stopword and an empty map for no words.
    const got = await engine.wordLexemes(['running', 'Houses', 'the', 'quick brown']);
    expect([...got.keys()]).toEqual(['running', 'Houses', 'the', 'quick brown']);
    expect(got.get('running')).toEqual(['run']);
    expect(got.get('Houses')).toEqual(['hous']);
    expect(got.get('the')).toEqual([]);
    expect(got.get('quick brown')).toEqual(['brown', 'quick']);
    expect((await engine.wordLexemes([])).size).toBe(0);
  },
// end smoke: wordLexemes
// smoke: writeAccessTokenGrant
  writeAccessTokenGrant: async () => {
    // Writes the five grant columns, the scopes when given and the permissions mirror, bumps the grant revision and returns it; an unknown id returns null.
    const name = 'smoke-writeAccessTokenGrant';
    const [{ id }] = await engine.executeRaw<{ id: string }>(
      `INSERT INTO access_tokens (name, token_hash, scopes, permissions) VALUES ($1, $2, ARRAY['read','write'], '{"keep":1}'::jsonb) RETURNING id::text AS id`,
      [name, `${name}-h`],
    );
    const read = async () => (await engine.executeRaw<Record<string, unknown>>(`SELECT * FROM access_tokens WHERE id = $1::uuid`, [id]))[0];
    const columns = { source_grant: 'federated', source_id: 'default', federated_read: ['default', 'work'], allowed_operations: ['get_page', 'search'], takes_holders: ['world', 'brain'] };
    expect(await engine.writeAccessTokenGrant(id, { columns, scopes: null, permissions: { keep: 1, source_id: ['default', 'work'] } })).toBe(1);
    const first = await read();
    expect(first.source_grant).toBe('federated');
    expect(first.source_id).toBe('default');
    expect(first.federated_read).toEqual(['default', 'work']);
    expect(first.allowed_operations).toEqual(['get_page', 'search']);
    expect(first.takes_holders).toEqual(['world', 'brain']);
    expect(first.scopes).toEqual(['read', 'write']);
    expect(first.permissions).toEqual({ keep: 1, source_id: ['default', 'work'] });
    expect(first.grant_revision).toBe(1);
    const none = { source_grant: 'none', source_id: null, federated_read: [], allowed_operations: null, takes_holders: null };
    expect(await engine.writeAccessTokenGrant(id.toUpperCase(), { columns: none, scopes: ['read'], permissions: {} })).toBe(2);
    const second = await read();
    expect(second.source_grant).toBe('none');
    expect(second.source_id).toBeNull();
    expect(second.federated_read).toEqual([]);
    expect(second.scopes).toEqual(['read']);
    expect(second.permissions).toEqual({});
    expect(second.grant_revision).toBe(2);
    expect(await engine.writeAccessTokenGrant('00000000-0000-4000-8000-0000000000e1', { columns, scopes: null, permissions: {} })).toBeNull();
  },
// end smoke: writeAccessTokenGrant
// smoke: writeAccessTokenPrivateGrant
  writeAccessTokenPrivateGrant: async () => {
    // Sets one private grant column of the token (private_pages or private_facts) without touching the other; a value outside the allowed pair is refused by the table.
    const name = 'smoke-writeAccessTokenPrivateGrant';
    const [{ id }] = await engine.executeRaw<{ id: string }>(`INSERT INTO access_tokens (name, token_hash) VALUES ($1, $2) RETURNING id::text AS id`, [name, `${name}-h`]);
    const read = async () => (await engine.executeRaw<{ pages: string | null; facts: string | null }>(`SELECT private_pages AS pages, private_facts AS facts FROM access_tokens WHERE id = $1::uuid`, [id]))[0];
    const before = await read();
    expect(await engine.writeAccessTokenPrivateGrant(id, 'private_pages', 'granted_sources')).toBeUndefined();
    expect(await read()).toEqual({ pages: 'granted_sources', facts: before.facts });
    await engine.writeAccessTokenPrivateGrant(id.toUpperCase(), 'private_facts', 'granted_sources');
    expect(await read()).toEqual({ pages: 'granted_sources', facts: 'granted_sources' });
    await engine.writeAccessTokenPrivateGrant(id, 'private_pages', 'none');
    expect(await read()).toEqual({ pages: 'none', facts: 'granted_sources' });
    await expect(engine.writeAccessTokenPrivateGrant(id, 'private_pages', 'everything')).rejects.toThrow();
    expect(await read()).toEqual({ pages: 'none', facts: 'granted_sources' });
  },
// end smoke: writeAccessTokenPrivateGrant
// smoke: writerReleaseStore
  writerReleaseStore: async () => {
    // Builds the writer-release store, whose reads list the configured sources and their local paths and return numeric binding counts.
    const src = 'smoke-writerReleaseStore';
    try {
      await engine.executeRaw(`INSERT INTO sources (id, name, local_path) VALUES ($1, $1, '/var/tmp/smoke-writerReleaseStore')`, [src]);
      const store = await engine.writerReleaseStore();
      const configured = await store.configuredSources(false);
      expect(configured.map((r) => r.id)).toContain('default');
      const mine = configured.find((r) => r.id === src);
      expect(mine).toMatchObject({ id: src, local_path: '/var/tmp/smoke-writerReleaseStore' });
      expect(await store.sourceLocalPaths()).toContain('/var/tmp/smoke-writerReleaseStore');
      expect(await store.boundSourceIds()).not.toContain(src);
      expect(typeof (await store.sourceBindingCount())).toBe('number');
      expect(typeof (await store.writerProtocolCount())).toBe('number');
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
// end smoke: writerReleaseStore
