/** Contract: access-token counts select only access rows in the requested expiry window. */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
async function seed(engine: BrainEngine, backend: string) {
  if (backend === 'rust') await (engine as RustEngine).openStore('countOauthAccessTokens').brain.insertOauthClient({ client_id: 'count-client', client_name: 'Count fixture' });
  else await engine.executeRaw('INSERT INTO oauth_clients(client_id,client_name) VALUES($1,$2)', ['count-client', 'Count fixture']);
  await engine.issueOauthTokens([
    { token_hash: 'count-before', token_type: 'access', client_id: 'count-client', scopes: ['read'], expires_at: 100, resource: null, created_at: 10 },
    { token_hash: 'count-in', token_type: 'access', client_id: 'count-client', scopes: ['read'], expires_at: 200, resource: null, created_at: 20 },
    { token_hash: 'count-after', token_type: 'access', client_id: 'count-client', scopes: ['read'], expires_at: 300, resource: null, created_at: 30 },
    { token_hash: 'count-refresh', token_type: 'refresh', client_id: 'count-client', scopes: ['read'], expires_at: 200, resource: null, created_at: 20 },
  ] as never);
}
parityTest('token counts return zero for a fresh store in bounded and open expiry windows', {methods:['countOauthAccessTokens']}, async engine => {
  expect(await engine.countOauthAccessTokens(0,null)).toBe(0);
  expect(await engine.countOauthAccessTokens(0,2000000000)).toBe(0);
  return 0;
});
parityTest('token counts select matching access rows and exclude refresh, nonmatching timestamps', {methods:['countOauthAccessTokens','issueOauthTokens']}, async (engine, backend) => {
  await seed(engine, backend);
  const result = { all: await engine.countOauthAccessTokens(0, null), bounded: await engine.countOauthAccessTokens(150, 250), before: await engine.countOauthAccessTokens(0, 150), inverted: await engine.countOauthAccessTokens(250, 150) };
  expect(result).toEqual({ all: 3, bounded: 1, before: 1, inverted: 0 });
  return result;
});
