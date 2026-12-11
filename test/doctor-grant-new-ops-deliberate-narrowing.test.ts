/**
 * Regression tests for #11117: grant_new_ops_available stays ok when an OAuth
 * client has an intentionally narrowed allowed_operations snapshot with catalog
 * provenance proving predates_count === 0 and no client surface pin exclusion.
 *
 * 1. Protects: least-privilege OAuth snapshots do not produce permanent warn
 *    penalties, while lagging snapshots (predates_count > 0), legacy grants
 *    (intent_unknown), and surface-pinned grants still warn and receive the fix.
 * 2. Fails when: a deliberately narrowed client warns or steals the fix from a
 *    lagging grant.
 * 3. Real seams: checkGrantNewOps against PGLite with GBrainOAuthProvider.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { readClientGrant, rescopeClientGrant, resolveGrantProfile } from '../src/core/grants/service.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { checkGrantNewOps } from '../src/commands/doctor/checks/grant-new-ops.ts';
import type { Action } from '../src/core/agent-output.ts';

let engine: PGLiteEngine;
let provider: GBrainOAuthProvider;
const cfg = { engine: 'pglite' } as any;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  provider = new GBrainOAuthProvider({
    sql: sqlQueryForEngine(engine),
    transaction: (fn) => engine.transaction((tx) => fn(sqlQueryForEngine(tx))),
  });
}, 60_000);

afterAll(async () => {
  await engine?.disconnect();
}, 15_000);

beforeEach(async () => {
  await engine.executeRaw('DELETE FROM oauth_grant_audit');
  await engine.executeRaw('DELETE FROM oauth_clients');
  await engine.executeRaw('DELETE FROM access_tokens');
});

describe('grant_new_ops_available on deliberately narrowed snapshots (#11117)', () => {
  test('stays ok while predates_count is 0 and warns once an operation postdates the snapshot', async () => {
    const profile = resolveGrantProfile({ profile: 'memory-writer', sourceId: 'default' });
    const created = await provider.registerClientManual(
      'narrow-writer',
      ['client_credentials'],
      'read write',
      [],
      'default',
      undefined,
      undefined,
      undefined,
      profile,
    );
    const minted = await readClientGrant(engine, created.clientId);
    await rescopeClientGrant(
      engine,
      created.clientId,
      { allowedOperations: minted.allowedOperations!.filter((op) => op !== 'put_pages') },
      { actor: 'test' },
    );

    const narrow = await checkGrantNewOps(engine, { cfg });
    expect(narrow.status).toBe('ok');
    expect(narrow.fix).toBeUndefined();
    const narrowGrants = (narrow.details?.grants ?? []) as Array<{ id: string; grant_age: Record<string, unknown> }>;
    expect(narrowGrants).toHaveLength(1);
    expect(narrowGrants[0]!.grant_age).toMatchObject({
      state: 'provenance_recorded',
      predates_count: 0,
      excluded_at_snapshot_count: 1,
    });

    await engine.executeRaw(
      `UPDATE oauth_grant_audit
          SET after_grant = jsonb_set(after_grant, '{catalogProvenance,operations}', (after_grant->'catalogProvenance'->'operations') - 'put_pages')
        WHERE client_id = $1 AND after_grant->'catalogProvenance' IS NOT NULL`,
      [created.clientId],
    );
    const lagging = await checkGrantNewOps(engine, { cfg });
    expect(lagging.status).toBe('warn');
    expect(lagging.fix).toBeDefined();
  });

  test('when mixed with a lagging legacy token, warns and targets the lagging grant in fix', async () => {
    const profile = resolveGrantProfile({ profile: 'memory-writer', sourceId: 'default' });
    const created = await provider.registerClientManual(
      'alpha-narrow',
      ['client_credentials'],
      'read write',
      [],
      'default',
      undefined,
      undefined,
      undefined,
      profile,
    );
    const minted = await readClientGrant(engine, created.clientId);
    const narrowOps = minted.allowedOperations!.filter((op) => op !== 'put_pages');
    await rescopeClientGrant(engine, created.clientId, { allowedOperations: narrowOps }, { actor: 'test' });
    await mintLegacyToken(engine, {
      name: 'zeta-token',
      scopes: ['read', 'write'],
      takesHolders: ['world'],
      allowedOperations: narrowOps,
    });

    const mixed = await checkGrantNewOps(engine, { cfg });
    expect(mixed.status).toBe('warn');
    const fix = mixed.fix as Action;
    expect(fix.argv).toContain('--token');
    expect(fix.argv).toContain('zeta-token');
  });

  test('a client pinned to a narrower surface still warns even when predates_count is 0', async () => {
    const profile = resolveGrantProfile({ profile: 'memory-writer', sourceId: 'default' });
    await provider.registerClientManual(
      'pinned-writer',
      ['client_credentials'],
      'read write',
      [],
      'default',
      undefined,
      undefined,
      undefined,
      { ...profile, surface: 'starter', surfaceSetBy: 'operator' },
    );

    const pinned = await checkGrantNewOps(engine, { cfg });
    expect(pinned.status).toBe('warn');
    expect(pinned.fix).toBeDefined();
  });
});
