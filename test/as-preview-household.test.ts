/**
 * Household reads decided on the bare `remote` flag, which a local `gbrain <op> --as <member>` preview runs with false: a household
 * record whose stored readers are wider than the placement table now allows (a subject lost its role) is left out of household_due
 * and at_risk for a remote reader, so a reclassification never leaks through a stale readers list; a --as preview of the same helper
 * listed it. Controls on every row: the helper's remote key already leaves the record out, and the trusted local caller keeps it.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addGroup, addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { LEGACY_EMBEDDING_CONFIG } from './helpers/legacy-embedding-config.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';
import { asCliCall, asText } from './helpers/as-cli.ts';

import { handleToolCall } from '../src/mcp/server.ts';
import { AS_OF, TIMEZONE, seedSyntheticHousehold } from './fixtures/synthetic-household/household.ts';
const OWNER = 'alice-example';
const ADULT = 'bob-example';
const HELPER = 'casey-example';
const STALE_TITLE = 'Bob birthday';
const ALL = { as_of: AS_OF, include: 'all', limit: 100, window_days: 366 };
const home = mkdtempSync(join(tmpdir(), 'gbrain-as-household-'));

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

for (const kind of testBackends()) {
  describe(`--as household reads (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let helper: Caller;

    const remote = async (op: string, params: Record<string, unknown>) => withEnv({ GBRAIN_HOME: home }, async () => {
      __resetPrivateVisibilityCacheForTests();
      return asText(await dispatchToolCall(engine, op, { ...params }, { remote: true, transport: 'http', auth: helper, sourceId: 'default', takesHoldersAllowList: ['world'] }));
    });
    const as = async (op: string, params: Record<string, unknown>) => withEnv({ GBRAIN_HOME: home }, async () => {
      __resetPrivateVisibilityCacheForTests();
      return asText(await asCliCall(engine, HELPER, op, params));
    });
    const local = async (op: string, params: Record<string, unknown>) => withEnv({ GBRAIN_HOME: home }, async () => {
      __resetPrivateVisibilityCacheForTests();
      return asText(await dispatchToolCall(engine, op, { ...params }, { remote: false, sourceId: 'default' }));
    });

    beforeAll(async () => withEnv({ GBRAIN_HOME: home }, async () => {
      configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { const lite = new PGLiteEngine(); await lite.connect({}); await lite.initSchema(); engine = lite; close = () => lite.disconnect(); }
      __resetPrivateVisibilityCacheForTests();
      await engine.setConfig('embedding_disabled', 'true');
      await engine.setConfig('brain.timezone', TIMEZONE);
      await registerLocalWriter(engine, 'cli');
      for (const m of [OWNER, ADULT, HELPER]) await addMember(engine, m, { remote: false });
      await addGroup(engine, 'household-adults', [OWNER, ADULT]);
      await addGroup(engine, 'household-helpers', [HELPER]);
      await addGroup(engine, 'household-chats', []);
      await setOwner(engine, OWNER);
      const minted = await mintLegacyToken(engine, { name: 'hh-as-token', scopes: ['read', 'write'], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: minted.id }, { member: HELPER });
      helper = { token: '', clientId: 'hh-as-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: HELPER, groups: ['household-helpers'] },
        sourceId: 'default', allowedSources: ['default'], hasSourceGrant: true, scopes: ['read', 'write'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as unknown as Caller;
      __resetPrivateVisibilityCacheForTests();
      await seedSyntheticHousehold((op, params) => handleToolCall(engine, op, params) as Promise<any>);
      // Bob lost his adult role, so the stored readers of his birthday record are wider than the placement table now allows.
      await engine.executeRaw("UPDATE pages SET frontmatter = frontmatter - 'household_role' WHERE slug = 'people/bob-example'");
      __resetPrivateVisibilityCacheForTests();
    }), 180_000);
    afterAll(async () => { resetGateway(); await disposePersistenceConsumer(engine); await close?.(); });
    afterAll(() => rmSync(home, { recursive: true, force: true }));

    test('household_due leaves a record with stale readers out for a --as preview, as for the helper\'s key', async () => {
      const lists = (t: string) => t.includes(STALE_TITLE);
      const seen = { remote: lists(await remote('household_due', ALL)), as: lists(await as('household_due', ALL)), local: lists(await local('household_due', ALL)) };
      expect(seen).toEqual({ remote: false, as: false, local: true });
    }, 120_000);

    test('at_risk leaves a record with stale readers out for a --as preview, as for the helper\'s key', async () => {
      const lists = (t: string) => t.includes(STALE_TITLE) || t.includes('bob-birthday');
      const seen = { remote: lists(await remote('at_risk', { as_of: AS_OF })), as: lists(await as('at_risk', { as_of: AS_OF })) };
      expect(seen).toEqual({ remote: false, as: false });
    }, 120_000);

    test('context_pack at_risk gives a --as preview the helper\'s readers, as for the helper\'s key', async () => {
      const atRisk = (t: string) => { const m = /"at_risk":(\{.*?"text":"(?:[^"\\]|\\.)*"\})/s.exec(t); return m ? (JSON.parse(m[1]!).items ?? []).map((i: { slug: string }) => i.slug).sort() : null; };
      const seen = { remote: atRisk(await remote('context_pack', { at_risk: true })), as: atRisk(await as('context_pack', { at_risk: true })), local: atRisk(await local('context_pack', { at_risk: true })) };
      expect(seen.as).toEqual(seen.remote);
      expect(seen.local).not.toEqual(seen.remote);
    }, 120_000);
  });
}
