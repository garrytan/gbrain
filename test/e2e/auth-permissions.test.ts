/**
 * Access tokens on real Postgres: the column default a token row gets, the row `mintLegacyToken` writes, and what
 * `serve --http` makes of that token before and after it is revoked. serve-http-takes-holders.test.ts reads takes over
 * HTTP under each holder grant.
 */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import { GBrainOAuthProvider } from '../../src/core/oauth-provider.ts';
import { setupDB, teardownDB, hasDatabase, getEngine } from './helpers.ts';

const RUN = hasDatabase();
const d = RUN ? describe : describe.skip;

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function generateToken(): string {
  return 'gbrain_' + randomBytes(32).toString('hex');
}

beforeAll(async () => {
  if (RUN) await setupDB();
});

afterAll(async () => {
  if (RUN) await teardownDB();
});

d('access_tokens.permissions column default', () => {
  test('newly-created token defaults to {takes_holders: ["world"]} via migration v32 backfill', async () => {
    const engine = getEngine();
    const token = generateToken();
    const hash = hashToken(token);
    await engine.executeRaw(
      `INSERT INTO access_tokens (name, token_hash) VALUES ($1, $2)`,
      [`tok-default-${Date.now()}`, hash],
    );
    const rows = await engine.executeRaw<{ permissions: { takes_holders?: unknown } }>(
      `SELECT permissions FROM access_tokens WHERE token_hash = $1`,
      [hash],
    );
    expect(rows[0]?.permissions).toEqual({ takes_holders: ['world'] });
  });
});

d('mintLegacyToken parity on real Postgres (#4043 — PGLite hides positional-binding divergence)', () => {
  test('scopes TEXT[] + permissions jsonb round-trip through the exact mint SQL shape', async () => {
    const engine = getEngine();
    const { mintLegacyToken, revokeLegacyTokenById } = await import('../../src/core/token-mint.ts');
    const { sqlQueryForEngine } = await import('../../src/core/sql-query.ts');
    const minted = await mintLegacyToken(engine, {
      name: `parity-${Date.now()}`,
      takesHolders: ['world', 'alice-example'],
      scopes: ['read', 'write'],
      sourceGrant: ['wiki', 'essays'],
    });
    const rows = await engine.executeRaw<{ scopes: unknown; permissions: Record<string, unknown>; kind: string }>(
      `SELECT scopes, permissions, jsonb_typeof(permissions) AS kind FROM access_tokens WHERE id = $1::uuid`,
      [minted.id],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].kind).toBe('object'); // never a double-encoded string scalar
    expect(rows[0].scopes).toEqual(['read', 'write']); // TEXT[] decodes as a JS array
    expect(rows[0].permissions.takes_holders).toEqual(['world', 'alice-example']);
    expect(rows[0].permissions.source_id).toEqual(['wiki', 'essays']);

    // And the verify-side normalizer sees exactly the granted scopes.
    const { normalizeTokenScopes } = await import('../../src/core/legacy-token-scope.ts');
    expect(normalizeTokenScopes(rows[0].scopes)).toEqual(['read', 'write']);

    const sql = sqlQueryForEngine(engine);
    const provider = new GBrainOAuthProvider({ sql, transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
    expect(await provider.verifyAccessToken(minted.token)).toMatchObject({ scopes: ['read', 'write'], takesHoldersAllowList: ['world', 'alice-example'] });
    expect(await revokeLegacyTokenById(sql, minted.id)).toBe(true);
    await expect(provider.verifyAccessToken(minted.token)).rejects.toThrow('Invalid token');
    expect(await revokeLegacyTokenById(sql, minted.id)).toBe(false); // already revoked
  });
});
