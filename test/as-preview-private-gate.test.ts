/**
 * Three reads asked the private-page gate with the bare `remote` flag, which a local `gbrain <op> --as <member>` preview runs with
 * false: rank_entities (graph-rank.ts) and find_trajectory (insights.ts) passed it to resolveExcludePrivatePages, which answers
 * the preview "exclude private pages" while a remote key on a brain that exposes private pages to members reads them. A preview
 * is the member's key, so it must agree with the key when the brain exposes private pages (search.remote_private_pages visible).
 * Controls on every row: the member's remote key reads the private page, and the trusted local caller keeps reading it.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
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

const OWNER = 'owner-example';
const MEMBER = 'bob-example';
const PRIV = 'people/zqrank-private';
const LEDGER = 'notes/zqrank-private-ledger';
const ENTITY = 'people/zqrank-entity';
const home = mkdtempSync(join(tmpdir(), 'gbrain-as-private-gate-'));

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

for (const kind of testBackends()) {
  describe(`--as private-page gate on rank_entities and find_trajectory (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let bob: Caller;

    const remote = async (op: string, params: Record<string, unknown>) => withEnv({ GBRAIN_HOME: home }, async () => {
      __resetPrivateVisibilityCacheForTests();
      return asText(await dispatchToolCall(engine, op, { ...params }, { remote: true, transport: 'http', auth: bob, sourceId: 'default' }));
    });
    const as = async (op: string, params: Record<string, unknown>) => withEnv({ GBRAIN_HOME: home }, async () => {
      __resetPrivateVisibilityCacheForTests();
      return asText(await asCliCall(engine, MEMBER, op, params));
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
      await engine.setConfig('search.remote_private_pages', 'visible');
      await registerLocalWriter(engine, 'cli');
      for (const m of [OWNER, MEMBER]) await addMember(engine, m);
      await setOwner(engine, OWNER);
      const minted = await mintLegacyToken(engine, { name: 'gate-as-token', scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: minted.id }, { member: MEMBER });
      // No member-access restriction is on record, so the brain's hatch relaxes private pages for a member's key.
      await engine.unsetConfig('access.restrictions_present');
      bob = { token: '', clientId: 'gate-as-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: MEMBER, groups: [] },
        sourceId: 'default', allowedSources: ['default'], hasSourceGrant: true, scopes: ['read', 'write'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as unknown as Caller;
      const page = (slug: string, type: string, frontmatter?: Record<string, unknown>) =>
        engine.putPage(slug, { type: type as 'person', title: slug.split('/')[1], compiled_truth: `${slug} body`, timeline: '', ...(frontmatter ? { frontmatter } : {}) });
      await page(PRIV, 'person', { visibility: 'private' });
      await page('people/zqrank-fan-a', 'person');
      await page('people/zqrank-fan-b', 'person');
      await page(ENTITY, 'person');
      await page(LEDGER, 'note', { visibility: 'private' });
      await engine.addLink('people/zqrank-fan-a', PRIV, '', 'works_with', 'manual');
      await engine.addLink('people/zqrank-fan-b', PRIV, '', 'works_with', 'manual');
      await engine.executeRaw(`INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, valid_from, source, event_type, source_markdown_slug)
        VALUES ('default', $1, 'Zqrank switched jobs zqtrajectorycanary', 'event', 'world', '2026-05-01T00:00:00Z', 'fixture', 'job_change', $2)`, [ENTITY, LEDGER]);
    }), 180_000);
    afterAll(async () => { resetGateway(); await disposePersistenceConsumer(engine); await close?.(); });
    afterAll(() => rmSync(home, { recursive: true, force: true }));

    test('rank_entities ranks a private page for a --as preview exactly when the member\'s key does', async () => {
      const params = { types: ['person'], direction: 'in' };
      const ranks = (t: string) => t.includes('zqrank-private');
      const seen = { remote: ranks(await remote('rank_entities', params)), as: ranks(await as('rank_entities', params)), local: ranks(await local('rank_entities', params)) };
      expect(seen).toEqual({ remote: true, as: true, local: true });
    }, 120_000);

    test('find_trajectory reads a point sourced from a private page for a --as preview exactly when the member\'s key does', async () => {
      const params = { entity_slug: ENTITY };
      const reads = (t: string) => t.includes('zqtrajectorycanary');
      const seen = { remote: reads(await remote('find_trajectory', params)), as: reads(await as('find_trajectory', params)), local: reads(await local('find_trajectory', params)) };
      expect(seen).toEqual({ remote: true, as: true, local: true });
    }, 120_000);
  });
}
