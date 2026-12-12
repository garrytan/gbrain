/**
 * BrainEngine parity — the membership grant reads and the restore expiry (engine-sql/access-grants.ts and
 * engine-sql/access-credentials.ts), called directly: readLocalWriterMemberGrant, readOAuthClientMemberGrant and
 * expireAllOauthCredentials.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: join_brain and sync_brain_skills read the grant ceiling of the principal they authorize (a local
 *    writer's ceiling with its revocation time, revoked or not; a live OAuth client's scope, source, federated reads,
 *    allowed operations and grant revision), and restore_brain expires every OAuth token and code. Every engine arm
 *    (PGLite always; Postgres with DATABASE_URL; the Rust arm through test/engine-parity/harness.ts) gives the same answers.
 *  - Regression: these reads ran through executeRaw, so on a Rust brain join_brain and restore ended in
 *    engine_capability_missing. Each filter is an access cut: a case puts the row a dropped clause would let through
 *    (a soft-deleted client, a revoked writer, a client of another id, a token past its expiry) where the result
 *    shows it. The closing test pins that the Rust arm compares every case of this file, refusing none.
 *  - Why existing coverage misses it: membership tests run on PGLite only, and access-credentials-direct.test.ts
 *    does not call these members.
 *  - Seam: rows come from typed members only (insertLocalWriterRow, revokeLocalWriterRow, insertOauthClient,
 *    deleteOAuthClient, issueOauthTokens, insertOauthCode); times are reduced to "set" or "not set".
 */
import { describe, expect, test } from 'bun:test';
import { parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { hashToken } from '../../src/core/utils.ts';

const { parityTest } = parityArms(testBackends());

const WRITER = 'a0000000-0000-4000-8000-0000000000a1';
const REVOKED = 'a0000000-0000-4000-8000-0000000000a2';
const MISSING = 'a0000000-0000-4000-8000-0000000000a3';
const GRANT = { sourceIds: ['default'], operations: ['put'], scopes: ['read', 'write'], slugPrefixes: ['notes/'] };
const NOW = 1_700_000_000;

const isSet = (v: unknown) => v !== null && v !== undefined;

describe('engine parity: membership grants and restore expiry', () => {
  parityTest('readLocalWriterMemberGrant reads the ceiling of a live writer, a revoked one with its revocation, and nothing for an unknown id', {
    methods: ['insertLocalWriterRow', 'revokeLocalWriterRow', 'readLocalWriterMemberGrant'],
  }, async (engine) => {
    await engine.insertLocalWriterRow({ id: WRITER, lane: 'cli', credentialHash: 'fixture-hash-a', grant: GRANT });
    await engine.insertLocalWriterRow({ id: REVOKED, lane: 'stdio', credentialHash: 'fixture-hash-b', grant: { ...GRANT, sourceIds: ['default'], scopes: ['read'] } });
    await engine.revokeLocalWriterRow(REVOKED);
    const live = await engine.readLocalWriterMemberGrant(WRITER);
    const revoked = await engine.readLocalWriterMemberGrant(REVOKED);
    const missing = await engine.readLocalWriterMemberGrant(MISSING);
    const result = {
      live: live && { ceiling: live.grant_ceiling, revoked: isSet(live.revoked_at), keys: Object.keys(live).sort() },
      revoked: revoked && { ceiling: revoked.grant_ceiling, revoked: isSet(revoked.revoked_at) },
      missing: missing ?? null,
    };
    expect(result.live?.revoked).toBe(false);
    expect(result.revoked?.revoked).toBe(true);
    expect(result.missing).toBeNull();
    expect(result.live?.ceiling).not.toEqual(result.revoked?.ceiling);
    return result;
  });

  parityTest('readOAuthClientMemberGrant reads a live client with and without the lock, and nothing for a deleted or unknown client', {
    methods: ['insertOauthClient', 'deleteOAuthClient', 'readOAuthClientMemberGrant'],
  }, async (engine) => {
    for (const [id, extra] of [['grant-live', { source_id: 'default', federated_read: ['default'], allowed_operations: ['search', 'query'] }],
      ['grant-plain', { scope: 'read' }], ['grant-gone', {}]] as const) {
      await engine.insertOauthClient({ client_id: id, client_name: id, scope: 'read write', client_id_issued_at: NOW, ...extra } as never);
    }
    await engine.deleteOAuthClient('grant-gone');
    const result = {
      live: await engine.readOAuthClientMemberGrant('grant-live'),
      unlocked: await engine.readOAuthClientMemberGrant('grant-live', { lock: false }),
      locked: await engine.readOAuthClientMemberGrant('grant-live', { lock: true }),
      plain: await engine.readOAuthClientMemberGrant('grant-plain'),
      deleted: (await engine.readOAuthClientMemberGrant('grant-gone')) ?? null,
      unknown: (await engine.readOAuthClientMemberGrant('grant-nobody')) ?? null,
    };
    expect(result.deleted).toBeNull();
    expect(result.unknown).toBeNull();
    expect(result.unlocked).toEqual(result.live);
    expect(result.live?.scope).toBe('read write');
    return result;
  });

  parityTest('expireAllOauthCredentials expires every OAuth token and code of every client, live or not, and a second call changes nothing', {
    methods: ['insertOauthClient', 'insertOauthCode', 'issueOauthTokens', 'readOauthAccessTokenRows', 'readOauthRefreshTokenForUpdate', 'readOauthCodeChallenge', 'expireAllOauthCredentials'],
  }, async (engine) => {
    const now = Math.floor(Date.now() / 1000);
    for (const id of ['expire-a', 'expire-b']) await engine.insertOauthClient({ client_id: id, client_name: id, scope: 'read', client_id_issued_at: NOW } as never);
    const token = (secret: string, clientId: string, extra: Record<string, unknown> = {}) => ({ token_hash: hashToken(secret), token_type: 'access' as const, client_id: clientId,
      scopes: ['read'], expires_at: now + 3600, resource: null, created_at: now, grant_type: 'client_credentials' as const, ...extra });
    await engine.issueOauthTokens([token('ex-live-a', 'expire-a'), token('ex-live-b', 'expire-b'), token('ex-refresh', 'expire-a', { token_type: 'refresh', expires_at: now + 7200 })] as never);
    for (const [secret, client] of [['ex-code-a', 'expire-a'], ['ex-code-b', 'expire-b']] as const) {
      await engine.insertOauthCode({ code_hash: hashToken(secret), client_id: client, scopes: ['read'], code_challenge: `challenge-${secret}`, code_challenge_method: 'S256',
        redirect_uri: 'https://client.example/callback', state: null, resource: null, expires_at: now + 600 } as never);
    }
    // The bearer read returns an expired token too (the caller checks the time), so a token is expired when its expires_at is 0.
    const access = async (secret: string) => (await engine.readOauthAccessTokenRows(hashToken(secret), 0)).map(r => Number(r.expires_at) > 0 ? 'live' : 'expired');
    const code = async (secret: string, client: string) => (await engine.readOauthCodeChallenge(hashToken(secret), client, now)) ?? null;
    // The refresh credential is read whole (hash, client, scopes, grant type, family); its two generated instants are made
    // relative to this arm's own clock reading `now`: seconds past issue for created_at, seconds left (0 = expired) for expires_at.
    const refresh = async () => {
      const r = await engine.readOauthRefreshTokenForUpdate(hashToken('ex-refresh'), 'expire-a');
      return r === null ? null : { ...r, created_at: r.created_at.getTime() / 1000 - now, expires_at: r.expires_at === 0 || r.expires_at === null ? r.expires_at : r.expires_at - now };
    };
    const state = async () => ({ a: await access('ex-live-a'), b: await access('ex-live-b'), refresh: await refresh(),
      codeA: isSet(await code('ex-code-a', 'expire-a')), codeB: isSet(await code('ex-code-b', 'expire-b')) });
    const before = await state();
    await engine.expireAllOauthCredentials();
    const after = await state();
    await engine.expireAllOauthCredentials();
    const again = await state();
    const result = { before, after, again };
    const refreshRow = { token_hash: hashToken('ex-refresh'), token_type: 'refresh', client_id: 'expire-a', scopes: ['read'], resource: null, grant_type: 'client_credentials', family_id: null, created_at: 0 };
    expect(before.refresh).toMatchObject({ ...refreshRow, expires_at: 7200 });
    expect(before).toEqual({ a: ['live'], b: ['live'], refresh: before.refresh, codeA: true, codeB: true });
    // The seeded refresh credential is the same row, expired and nothing else changed, and a repeat leaves it expired.
    expect(after.refresh).toEqual({ ...before.refresh!, expires_at: 0 });
    expect(after).toEqual({ a: ['expired'], b: ['expired'], refresh: after.refresh, codeA: false, codeB: false });
    expect(again).toEqual(after);
    return result;
  });

  parityTest('a malformed writer id fails with 22P02', {
    methods: ['readLocalWriterMemberGrant'],
  }, async (engine) => {
    const result = await engine.readLocalWriterMemberGrant('not-a-uuid').then(
      () => ({ code: null, message: null }),
      error => ({ code: (error as { code?: unknown }).code, message: (error as Error).message.split('\n')[0] }),
    );
    expect(result.code).toBe('22P02');
    return result;
  });
});

// These members must be served by the Rust store: a typed refusal on any of them fails here and in the cases.
test('the Rust arm compares every case of this file, refusing none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/shared-skill-member-grants-direct.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 4, refused: 0, diverged: 0 });
});
