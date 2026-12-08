// smoke: readAccessTokenMemberGrant
  readAccessTokenMemberGrant: async () => {
    // A live token exposes its grant; revoking it makes the membership read disappear while the row remains.
    const [live] = await engine.executeRaw<{ id: string }>(`INSERT INTO access_tokens(name, token_hash, scopes, permissions) VALUES ('smoke-member-grant-live', 'smoke-member-grant-live', ARRAY['read'], '{}'::jsonb) RETURNING id::text AS id`);
    const [revoked] = await engine.executeRaw<{ id: string }>(`INSERT INTO access_tokens(name, token_hash, scopes, permissions, revoked_at) VALUES ('smoke-member-grant-revoked', 'smoke-member-grant-revoked', ARRAY['write'], '{}'::jsonb, now()) RETURNING id::text AS id`);
    try {
      expect(await engine.readAccessTokenMemberGrant('a0000000-0000-4000-8000-000000000000', { lock: false })).toBeUndefined();
      const grant = await engine.readAccessTokenMemberGrant(live!.id, { lock: false });
      expect(grant).toMatchObject({ id: live!.id, scopes: ['read'] });
      expect(await engine.readAccessTokenMemberGrant(revoked!.id, { lock: false })).toBeUndefined();
    } finally {
      await engine.executeRaw(`DELETE FROM access_tokens WHERE id::text = ANY($1::text[])`, [[live!.id, revoked!.id]]);
    }
  },
// end smoke: readAccessTokenMemberGrant
// smoke: readOAuthClientReceiptGrant
  readOAuthClientReceiptGrant: async () => {
    // A receipt read returns both live and deleted grants, preserving the deletion mark for its caller to enforce.
    const live = 'smoke-receipt-client-live';
    const deleted = 'smoke-receipt-client-deleted';
    await engine.executeRaw(`INSERT INTO oauth_clients(client_id, client_secret_hash, client_name, scope, source_id, allowed_operations) VALUES ($1, 'x', $1, 'read write', 'default', ARRAY['put_page'])`, [live]);
    await engine.executeRaw(`INSERT INTO oauth_clients(client_id, client_secret_hash, client_name, scope, source_id, allowed_operations, deleted_at) VALUES ($1, 'x', $1, 'read write', 'default', ARRAY['put_page'], now())`, [deleted]);
    try {
      expect(await engine.readOAuthClientReceiptGrant('smoke-missing-client')).toBeUndefined();
      expect(await engine.readOAuthClientReceiptGrant(live)).toMatchObject({ scope: 'read write', source_id: 'default', allowed_operations: ['put_page'], deleted_at: null });
      expect((await engine.readOAuthClientReceiptGrant(deleted))!.deleted_at).toBeInstanceOf(Date);
    } finally {
      await engine.executeRaw(`DELETE FROM oauth_clients WHERE client_id = ANY($1::text[])`, [[live, deleted]]);
    }
  },
// end smoke: readOAuthClientReceiptGrant
// smoke: readSharedSkillServingEpoch
  readSharedSkillServingEpoch: async () => {
    // The singleton's serving epoch is stable while present.
    const before = await engine.readSharedSkillServingEpoch();
    expect(before).toMatch(/^[0-9a-f-]{36}$/);
    expect(await engine.readSharedSkillServingEpoch()).toBe(before);
  },
// end smoke: readSharedSkillServingEpoch
// smoke: readAccessTokenReceiptGrant
  readAccessTokenReceiptGrant: async () => {
    // A receipt read returns a revoked token too, so its caller can reject its mark explicitly.
    const [token] = await engine.executeRaw<{ id: string }>(`INSERT INTO access_tokens(name, token_hash, scopes, permissions, revoked_at) VALUES ('smoke-receipt-token', 'smoke-receipt-token', ARRAY['read', 'write'], '{}'::jsonb, now()) RETURNING id::text AS id`);
    try {
      expect(await engine.readAccessTokenReceiptGrant('a0000000-0000-4000-8000-000000000001')).toBeUndefined();
      const grant = await engine.readAccessTokenReceiptGrant(token!.id);
      expect(grant).toMatchObject({ scopes: ['read', 'write'] });
      expect(grant!.revoked_at).toBeInstanceOf(Date);
    } finally {
      await engine.executeRaw(`DELETE FROM access_tokens WHERE id = $1`, [token!.id]);
    }
  },
// end smoke: readAccessTokenReceiptGrant
// smoke: insertOauthClientGrant
  insertOauthClientGrant: async () => {
    // The typed grant insert atomically creates the client and its register-audit record with the same revision.
    const clientId = 'smoke-insert-client-grant';
    await engine.insertOauthClientGrant({
      client_id: clientId, client_name: 'Smoke client', client_secret_hash: 'hash', redirect_uris: [], grant_types: ['client_credentials'],
      token_endpoint_auth_method: 'client_secret_post', client_id_issued_at: 0, scope: 'read', source_id: 'default', federated_read: ['default'],
      bound_slug_prefixes: null, allowed_operations: ['put_page'], bound_tools: null, bound_source_id: null, bound_brain_id: null,
      delegated_slug_prefixes: null, delegated_namespace: '', bound_max_concurrent: 0, budget_usd_per_day: null, surface: null, surface_set_by: null,
      token_ttl: null, grant_profile: null, grant_revision: 7, grant_repair_reasons: [], audit: { actor: 'smoke', after_grant: '{"scope":"read"}' },
    });
    try {
      expect(await engine.executeRaw(`SELECT scope, source_id, allowed_operations, grant_revision FROM oauth_clients WHERE client_id = $1`, [clientId])).toEqual([{ scope: 'read', source_id: 'default', allowed_operations: ['put_page'], grant_revision: 7 }]);
      expect(await engine.executeRaw(`SELECT actor, action, revision FROM oauth_grant_audit WHERE client_id = $1`, [clientId])).toEqual([{ actor: 'smoke', action: 'register', revision: 7 }]);
    } finally {
      await engine.executeRaw(`DELETE FROM oauth_grant_audit WHERE client_id = $1`, [clientId]);
      await engine.executeRaw(`DELETE FROM oauth_clients WHERE client_id = $1`, [clientId]);
    }
  },
// end smoke: insertOauthClientGrant
// smoke: listSegmentChunkRows
  listSegmentChunkRows: async () => {
    // A sealed segmented occurrence yields its chunk text and source in index order; another occurrence stays excluded.
    const slug = 'smoke/list-segment-chunk-rows';
    const { id: pageId } = await engine.createSegmentedPageShell(slug, { type: 'note', title: 'Segment rows' } as never, { sourceId: 'default' });
    await engine.executeRaw(`INSERT INTO page_segment_texts(source_id, sha256, byte_len, line_count, body) VALUES ('default', decode(repeat('a', 64), 'hex'), 4, 1, 'text')`, []);
    await engine.executeRaw(`INSERT INTO page_body_manifest(page_id, occurrence_id, gen_from, seq, region, source_id, sha256, byte_start, byte_len, line_start, line_count, cut_kind, entry_state, static_proj_bytes, static_proj_lines, hash_state) VALUES ($1, 700001, 0, 0, 'truth', 'default', decode(repeat('a', 64), 'hex'), 0, 4, 1, 1, 'eof', '{}'::jsonb, 4, 1, decode(repeat('b', 64), 'hex'))`, [pageId]);
    await engine.executeRaw(`UPDATE pages SET text_projection_revision = knowledge_revision WHERE id = $1`, [pageId]);
    await engine.executeRaw(`INSERT INTO content_chunks(page_id, occurrence_id, chunk_index, chunk_text, chunk_source, body_generation) VALUES ($1, 700001, 2, 'second', 'compiled_truth', 0), ($1, 700001, 1, 'first', 'compiled_truth', 0)`, [pageId]);
    try {
      expect(await engine.listSegmentChunkRows(pageId, 700001)).toEqual([
        { chunk_index: 1, chunk_text: 'first', chunk_source: 'compiled_truth', embedding_input_hash: null },
        { chunk_index: 2, chunk_text: 'second', chunk_source: 'compiled_truth', embedding_input_hash: null },
      ]);
      expect(await engine.listSegmentChunkRows(pageId, 700002)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE id = $1`, [pageId]);
    }
  },
// end smoke: listSegmentChunkRows
// smoke: readProjectionReadinessGeneration
  readProjectionReadinessGeneration: async () => {
    // A settled PGLite brain has a stable, clock/file/source generation token suitable for an external readiness cache.
    const first = await engine.readProjectionReadinessGeneration();
    expect(first).toMatch(/^\d+\/\d+\/[0-9a-f]{32}$/);
    expect(await engine.readProjectionReadinessGeneration()).toBe(first);
  },
// end smoke: readProjectionReadinessGeneration
// smoke: readProjectionReadiness
  readProjectionReadiness: async () => {
    // An unsealed ordinary page makes its source pending; the probe always returns both boolean classifications.
    const before = await engine.readProjectionReadiness({ sourceId: 'default' });
    expect(before).toEqual({ pending: expect.any(Boolean), by_design: expect.any(Boolean) });
    const slug = 'smoke/projection-readiness';
    await engine.putPage(slug, { type: 'note', title: 'Readiness', compiled_truth: 'unsealed projection body', timeline: '' });
    expect(await engine.readProjectionReadiness({ sourceId: 'default' })).toEqual({ pending: true, by_design: false });
    await engine.softDeletePage(slug);
  },
// end smoke: readProjectionReadiness
// smoke: writeCredentialBinding
  writeCredentialBinding: async () => {
    // Binding a token writes every member and attest field, including null-clearing fields, to that token only.
    const [token] = await engine.executeRaw<{ id: string }>(`INSERT INTO access_tokens(name, token_hash) VALUES ('smoke-binding-token', 'smoke-binding-token') RETURNING id::text AS id`);
    try {
      await engine.writeCredentialBinding({ kind: 'token', id: token!.id }, { member: 'smoke-member', mayActFor: ['smoke-member', 'delegate'], attestActor: 'smoke-actor', attestOps: ['query'], attestSources: ['default'], attestRead: 'scope' });
      expect(await engine.executeRaw(`SELECT member_id, may_act_for, attest_actor, attest_ops, attest_sources, attest_read FROM access_tokens WHERE id::text = $1`, [token!.id])).toEqual([{ member_id: 'smoke-member', may_act_for: ['smoke-member', 'delegate'], attest_actor: 'smoke-actor', attest_ops: ['query'], attest_sources: ['default'], attest_read: 'scope' }]);
      await engine.writeCredentialBinding({ kind: 'token', id: token!.id }, { member: null, mayActFor: null, attestActor: null, attestOps: null, attestSources: null, attestRead: null });
      expect((await engine.executeRaw(`SELECT member_id, attest_actor FROM access_tokens WHERE id::text = $1`, [token!.id]))[0]).toEqual({ member_id: null, attest_actor: null });
    } finally {
      await engine.executeRaw(`DELETE FROM access_tokens WHERE id::text = $1`, [token!.id]);
    }
  },
// end smoke: writeCredentialBinding
