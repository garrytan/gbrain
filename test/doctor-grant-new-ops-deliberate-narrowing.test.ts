import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { readClientGrant, rescopeClientGrant, resolveGrantProfile } from '../src/core/grants/service.ts';
import { checkGrantNewOps } from '../src/commands/doctor/checks/grant-new-ops.ts';

let engine: PGLiteEngine;
let provider: GBrainOAuthProvider;
const cfg = { engine: 'pglite' } as any;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
}, 60_000);
afterAll(async () => { await engine?.disconnect(); }, 15_000);

describe('grant_new_ops_available on a deliberately narrowed snapshot', () => {
  test('ok while predates_count is 0, warn once an excluded operation postdates the snapshot', async () => {
    const profile = resolveGrantProfile({ profile: 'memory-writer', sourceId: 'default' });
    const created = await provider.registerClientManual('narrow-writer', ['client_credentials'], 'read write', [], 'default', undefined, undefined, undefined, profile);
    const minted = await readClientGrant(engine, created.clientId);
    await rescopeClientGrant(engine, created.clientId, { allowedOperations: minted.allowedOperations!.filter(op => op !== 'put_pages') }, { actor: 'test' });

    const narrow = await checkGrantNewOps(engine, { cfg });
    expect(narrow.status).toBe('ok');
    expect(narrow.fix).toBeUndefined();

    await engine.executeRaw(`UPDATE oauth_grant_audit SET after_grant = jsonb_set(after_grant, '{catalogProvenance,operations}', (after_grant->'catalogProvenance'->'operations') - 'put_pages')
      WHERE client_id = $1 AND after_grant->'catalogProvenance' IS NOT NULL`, [created.clientId]);
    const lagging = await checkGrantNewOps(engine, { cfg });
    expect(lagging.status).toBe('warn');
  });
});
