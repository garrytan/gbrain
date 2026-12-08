/**
 * BrainEngine parity — the access token and OAuth credential members (engine-sql/access-tokens.ts,
 * engine-sql/access-credentials.ts and engine-sql/access-grants.ts), called directly.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: insertAccessToken, revokeAccessTokensNamed, revokeAccessToken, insertOauthClientGrant,
 *    readOauthAccessTokenRows, readActiveAccessTokenByHash, deleteExpiredOauthCredentials, readOauthCodeChallenge and
 *    readAccessTokenReceiptGrant answer the same on every engine arm (PGLite always; Postgres with DATABASE_URL; the
 *    Rust arm with GBRAIN_TEST_RUST_ARM=1).
 *  - Regression: an engine that answers one of these differently authenticates a revoked or expired token, refuses a
 *    live one, revokes the wrong token, keeps an expired OAuth code, or registers a client with other grant columns.
 *  - Seam: the engine members, called with the arm's engine. Rows are seeded through typed members only
 *    (insertOauthClient, insertOauthCode, issueOauthTokens and the members under test). Generated ids are compared by
 *    the name of the row they belong to; times are compared as "set" or "not set".
 *  - Not covered: the callers (commands/auth.ts, token-mint.ts, oauth-provider.ts, mcp/http-transport.ts,
 *    grants/service.ts), which still run their own statements, and the register audit row, which the Rust store does
 *    not keep.
 */
import { describe, expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { hashToken } from '../../src/core/utils.ts';

const { parityTest } = parityArms(testBackends());

/** What a caller sees of a refused call: the SQLSTATE and the constraint; `null` when accepted. */
async function refusal(run: () => Promise<unknown>): Promise<{ code: unknown; constraint: unknown } | null> {
  try {
    await run();
    return null;
  } catch (error) {
    const e = error as { code?: unknown; constraint?: unknown; constraint_name?: unknown };
    if (e.code === 'engine_capability_missing') throw error;
    return { code: e.code, constraint: e.constraint_name ?? e.constraint };
  }
}

const GRANT = { source_grant: 'default', source_id: null, federated_read: null, allowed_operations: null, takes_holders: null };
const token = (engine: BrainEngine, name: string, secret: string, extra: Record<string, unknown> = {}) =>
  engine.insertAccessToken({ name, token_hash: hashToken(secret), scopes: ['read'], permissions: {}, ...GRANT, ...extra } as never);

const isSet = (v: unknown) => v !== null && v !== undefined;

const client = (engine: BrainEngine, id: string, extra: Record<string, unknown> = {}) => engine.insertOauthClient({
  client_id: id, client_name: `Client ${id}`, scope: 'read write', source_id: 'default', federated_read: ['default'], client_id_issued_at: 1_700_000_000,
  token_ttl: 600, bound_slug_prefixes: ['notes/'], surface: 'full', surface_set_by: 'operator', ...extra,
} as never);

const oauthToken = (secret: string, clientId: string, now: number, extra: Record<string, unknown> = {}) => ({
  token_hash: hashToken(secret), token_type: 'access' as const, client_id: clientId, scopes: ['read', 'write'], expires_at: now + 3600,
  resource: null, created_at: now, grant_type: 'client_credentials' as const, ...extra,
});

/** The bearer row columns the check reads, numbers as numbers, the client grant as the keys it carries and its scope. */
function bearerRow(row: Record<string, unknown> | undefined): unknown {
  if (!row) return null;
  const out: Record<string, unknown> = { keys: Object.keys(row).sort() };
  for (const [k, v] of Object.entries(row)) {
    if (k === 'expires_at') out[k] = Number(v);
    else if (k === 'current_grant') {
      const g = (typeof v === 'string' ? JSON.parse(v) : v) as Record<string, unknown>;
      out[k] = { scope: g.scope, client_id: g.client_id, hasSecretHash: 'client_secret_hash' in g };
    } else out[k] = v;
  }
  return out;
}

describe('engine parity: access token and OAuth credential members, called directly', () => {
  parityTest('revokeAccessTokensNamed revokes every active token of a name once, revokeAccessToken returns the name once, and the receipt grant reads a revoked token', {
    methods: ['insertAccessToken', 'revokeAccessTokensNamed', 'revokeAccessToken', 'accessTokenLive', 'readAccessTokenReceiptGrant'],
  }, async (engine) => {
    const a = await token(engine, 'twin', 'h-rv-1');
    const b = await token(engine, 'twin', 'h-rv-2');
    const solo = await token(engine, 'solo', 'h-rv-3', { scopes: ['read', 'write'] });
    const keep = await token(engine, 'keep', 'h-rv-4');
    const names = new Map([[a.id, 'twin-a'], [b.id, 'twin-b'], [solo.id, 'solo'], [keep.id, 'keep']]);
    const live = async () => Object.fromEntries(await Promise.all([...names].map(async ([id, n]) => [n, await engine.accessTokenLive(id)] as const)));
    const receipt = async (id: string) => {
      const row = await engine.readAccessTokenReceiptGrant(id);
      return row ? { scopes: row.scopes, revoked: isSet(row.revoked_at) } : row;
    };
    const out = {
      before: await live(),
      receiptBefore: await receipt(solo.id),
      repeated: await refusal(() => token(engine, 'dup', 'h-rv-1')),
      byName: (await engine.revokeAccessTokensNamed('twin')).map(id => names.get(id)).sort(),
      byNameAgain: await engine.revokeAccessTokensNamed('twin'),
      byId: await engine.revokeAccessToken(solo.id),
      byIdAgain: await engine.revokeAccessToken(solo.id),
      unknown: await engine.revokeAccessToken('00000000-0000-4000-8000-0000000000e2'),
      after: await live(),
      receiptAfter: { solo: await receipt(solo.id), keep: await receipt(keep.id), none: await receipt('00000000-0000-4000-8000-0000000000e3') },
    };
    expect(out.byName).toEqual(['twin-a', 'twin-b']);
    expect(out.byId).toBe('solo');
    expect(out.after).toEqual({ 'twin-a': false, 'twin-b': false, solo: false, keep: true });
    await expect(engine.revokeAccessToken('not-a-uuid')).rejects.toThrow('invalid input syntax for type uuid');
    return out;
  });

  parityTest('readActiveAccessTokenByHash reads the whole row of an active token for either caller, with the hash it was given, and none for a revoked or unknown hash', {
    methods: ['insertAccessToken', 'readActiveAccessTokenByHash', 'revokeAccessToken', 'touchAccessTokenLastUsed', 'writeCredentialReadsUnscoped'],
  }, async (engine) => {
    const reader = await token(engine, 'reader', 'tok-reader');
    const writer = await token(engine, 'writer', 'tok-writer', { scopes: ['read', 'write'], source_grant: 'federated', source_id: 'default', federated_read: ['default'] });
    await engine.touchAccessTokenLastUsed(reader.id, true);
    await engine.writeCredentialReadsUnscoped({ kind: 'token', id: reader.id }, true);
    const names = new Map([[reader.id, 'reader'], [writer.id, 'writer']]);
    const read = async (secret: string, caller: 'provider' | 'transport') => {
      const row = await engine.readActiveAccessTokenByHash(hashToken(secret), caller);
      if (!row) return null;
      return {
        id: names.get(String(row.id)), name: row.name, scopes: row.scopes, source_grant: row.source_grant, source_id: row.source_id,
        federated_read: row.federated_read, permissions: row.permissions, revoked_at: row.revoked_at,
        sameHash: row.token_hash === hashToken(secret), createdIsDate: row.created_at instanceof Date, lastUsedIsDate: row.last_used_at instanceof Date,
        readsUnscopedIsDate: row.reads_unscoped instanceof Date,
      };
    };
    const out: Record<string, unknown> = {
      reader: await read('tok-reader', 'provider'),
      writer: await read('tok-writer', 'transport'),
      unknown: await read('tok-nobody', 'provider'),
      hashNotToken: await engine.readActiveAccessTokenByHash(hashToken(hashToken('tok-reader')), 'provider'),
    };
    await engine.revokeAccessToken(writer.id);
    out.revoked = await read('tok-writer', 'provider');
    expect(out.reader).not.toBeNull();
    expect((out.reader as { lastUsedIsDate: boolean; readsUnscopedIsDate: boolean }).lastUsedIsDate).toBe(true);
    expect((out.reader as { lastUsedIsDate: boolean; readsUnscopedIsDate: boolean }).readsUnscopedIsDate).toBe(true);
    expect(out.revoked).toBeNull();
    await expect(engine.touchAccessTokenLastUsed('not-a-uuid', true)).rejects.toThrow('invalid input syntax for type uuid');
    return out;
  });

  parityTest('readOauthAccessTokenRows reads an access token with its live client at every rung, an expired one too, and none for a refresh token, a soft-deleted client or an unknown hash', {
    methods: ['insertOauthClient', 'issueOauthTokens', 'readOauthAccessTokenRows'],
  }, async (engine) => {
    const now = Math.floor(Date.now() / 1000);
    await client(engine, 'oc-valid');
    await client(engine, 'oc-soft', { deleted_at: new Date('2026-01-02T03:04:05Z') });
    await engine.issueOauthTokens([
      oauthToken('ot-valid', 'oc-valid', now),
      oauthToken('ot-plain', 'oc-valid', now, { grant_type: undefined, scopes: ['read'], resource: 'https://brain.example/mcp' }),
      oauthToken('ot-expired', 'oc-valid', now, { expires_at: now - 10 }),
      oauthToken('ot-refresh', 'oc-valid', now, { token_type: 'refresh' }),
      oauthToken('ot-soft', 'oc-soft', now),
    ] as never);
    const rows = async (secret: string, rung: 0 | 1 | 2 | 3 | 4 = 0) => (await engine.readOauthAccessTokenRows(hashToken(secret), rung)).map(r => bearerRow(r));
    const rungs: Record<string, unknown> = {};
    for (const rung of [0, 1, 2, 3, 4] as const) rungs[rung] = await rows('ot-valid', rung);
    const out = {
      rungs,
      plain: await rows('ot-plain'),
      expired: (await rows('ot-expired')).map(r => ({ ...(r as Record<string, unknown>), expires_at: Number((r as Record<string, unknown>).expires_at) - now })),
      refresh: await rows('ot-refresh'),
      soft: await rows('ot-soft'),
      unknown: await rows('ot-nobody'),
    };
    expect((out.rungs[0] as unknown[]).length).toBe(1);
    expect(out.soft).toEqual([]);
    return { ...out, rungs: Object.fromEntries(Object.entries(rungs).map(([k, v]) => [k, (v as Array<Record<string, unknown>>).map(r => ({ ...r, expires_at: Number(r.expires_at) - now }))])) };
  });

  parityTest('deleteExpiredOauthCredentials deletes the expired OAuth tokens and codes of any client and counts both, and readOauthCodeChallenge reads only a live code of its own client', {
    methods: ['insertOauthClient', 'insertOauthCode', 'issueOauthTokens', 'readOauthCodeChallenge', 'deleteExpiredOauthCredentials', 'readOauthAccessTokenRows', 'deleteOAuthClient'],
  }, async (engine) => {
    const now = Math.floor(Date.now() / 1000);
    for (const id of ['oc-sw-a', 'oc-sw-b']) await engine.insertOauthClient({ client_id: id, client_name: id, scope: 'read', client_id_issued_at: 1_700_000_000 } as never);
    const code = (secret: string, clientId: string, expires: number) => engine.insertOauthCode({ code_hash: hashToken(secret), client_id: clientId, scopes: ['read'],
      code_challenge: `challenge-${secret}`, code_challenge_method: 'S256', redirect_uri: 'https://client.example/callback', state: null, resource: null, expires_at: expires } as never);
    await code('code-live', 'oc-sw-a', now + 600);
    await code('code-old', 'oc-sw-a', now - 10);
    await code('code-b', 'oc-sw-b', now + 600);
    await engine.issueOauthTokens([
      oauthToken('ot-sw-live', 'oc-sw-a', now),
      oauthToken('ot-sw-old', 'oc-sw-a', now, { expires_at: now - 10 }),
      oauthToken('ot-sw-old-refresh', 'oc-sw-b', now, { token_type: 'refresh', expires_at: now - 10 }),
    ] as never);
    const read = (secret: string, clientId: string) => engine.readOauthCodeChallenge(hashToken(secret), clientId, now);
    const kept = async (secret: string) => (await engine.readOauthAccessTokenRows(hashToken(secret), 0)).length;
    const out: Record<string, unknown> = {
      before: { live: await read('code-live', 'oc-sw-a'), old: await read('code-old', 'oc-sw-a'), otherClient: await read('code-live', 'oc-sw-b'), b: await read('code-b', 'oc-sw-b') },
      tokensBefore: { live: await kept('ot-sw-live'), old: await kept('ot-sw-old') },
      swept: await engine.deleteExpiredOauthCredentials(now),
      again: await engine.deleteExpiredOauthCredentials(now),
      tokensAfter: { live: await kept('ot-sw-live'), old: await kept('ot-sw-old') },
    };
    await engine.deleteOAuthClient('oc-sw-a');
    out.afterDelete = { live: await read('code-live', 'oc-sw-a'), b: await read('code-b', 'oc-sw-b') };
    expect(out.swept).toBe(3);
    expect(out.again).toBe(0);
    return out;
  });

  parityTest('insertOauthClientGrant registers a scoped client with its grant columns, and a repeated client id is refused', {
    methods: ['insertOauthClientGrant', 'listOauthClients'],
  }, async (engine) => {
    const row = (id: string) => ({
      client_id: id, client_name: `Scoped ${id}`, client_secret_hash: null, redirect_uris: ['https://client.example/cb'], grant_types: ['client_credentials'],
      token_endpoint_auth_method: 'client_secret_post', client_id_issued_at: 1_700_000_000, scope: 'read', source_id: 'default', federated_read: ['default'],
      bound_slug_prefixes: ['notes/'], allowed_operations: null, bound_tools: ['query'], bound_source_id: null, bound_brain_id: null,
      delegated_slug_prefixes: null, delegated_namespace: '', bound_max_concurrent: 2, budget_usd_per_day: '1.5', surface: 'full', surface_set_by: 'operator',
      token_ttl: 900, grant_profile: null, grant_revision: 1, grant_repair_reasons: [],
      audit: { actor: 'cli', after_grant: JSON.stringify({ scope: 'read' }) },
    });
    await engine.insertOauthClientGrant(row('oc-grant') as never);
    const stored = ((await engine.listOauthClients()) as unknown as Array<Record<string, unknown>>).find(r => r.client_id === 'oc-grant') ?? null;
    const pick = stored && Object.fromEntries(['client_id', 'client_name', 'redirect_uris', 'grant_types', 'token_endpoint_auth_method', 'scope', 'source_id',
      'federated_read', 'bound_slug_prefixes', 'allowed_operations', 'bound_tools', 'delegated_slug_prefixes', 'delegated_namespace', 'bound_max_concurrent',
      'surface', 'surface_set_by', 'token_ttl', 'grant_profile', 'grant_revision', 'grant_repair_reasons', 'deleted_at'].map(k => [k, stored[k]]));
    const out = {
      stored: pick && { ...pick, client_id_issued_at: Number(stored!.client_id_issued_at), budget_usd_per_day: stored!.budget_usd_per_day == null ? null : Number(stored!.budget_usd_per_day) },
      repeated: await refusal(() => engine.insertOauthClientGrant(row('oc-grant') as never)),
    };
    expect(out.stored).not.toBeNull();
    expect(out.repeated).not.toBeNull();
    return out;
  });
});
