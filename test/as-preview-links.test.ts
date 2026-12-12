/**
 * traverse_graph decided on the bare `remote` flag, which a local `gbrain traverse_graph --as <member>` preview runs with false:
 *  - a member-policy reader who names no direction walks both ways (so an inbound-only typed edge shows) and gets the explicit
 *    GraphPath[] shape; a --as preview got the trusted local outbound-only legacy node list;
 *  - a hops chain's edge context is sanitized and bounded for a member-policy reader; a --as preview got the full stored text.
 * Controls on every row: the member's remote key already gets the member view, and the trusted local caller keeps the legacy
 * walk and the full context.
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
const TARGET = 'people/zqlink-target';
const FUNDER = 'companies/zqlink-funder';
const FUNDED = 'companies/zqlink-funded';
const LONG = `zqlongctx ${'x'.repeat(400)}`;
const HOPS = [{ link_type: 'invested_in', toward: 'object' }];
const home = mkdtempSync(join(tmpdir(), 'gbrain-as-links-'));

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

for (const kind of testBackends()) {
  describe(`--as graph reads (${kind})`, () => {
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
      await registerLocalWriter(engine, 'cli');
      for (const m of [OWNER, MEMBER]) await addMember(engine, m);
      await setOwner(engine, OWNER);
      const minted = await mintLegacyToken(engine, { name: 'links-as-token', scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: minted.id }, { member: MEMBER });
      bob = { token: '', clientId: 'links-as-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: MEMBER, groups: [] },
        sourceId: 'default', allowedSources: ['default'], hasSourceGrant: true, scopes: ['read', 'write'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as unknown as Caller;
      const page = (slug: string, type: string, body = `${slug} body`) => engine.putPage(slug, { type: type as 'person', title: slug.split('/')[1], compiled_truth: body, timeline: '' });
      await page(TARGET, 'person');
      await page(FUNDER, 'company', `${FUNDER} body. ${LONG}`);
      await page(FUNDED, 'company');
      await engine.addLink(FUNDER, TARGET, 'zqinbound funding note', 'invested_in', 'manual');
      await engine.addLink(FUNDER, FUNDED, LONG, 'invested_in', 'markdown');
      // A world-only reader sees a body-excerpt context only from a sealed page that still holds it.
      await engine.executeRaw(`UPDATE pages SET chunker_version = 4 WHERE slug = $1`, [FUNDER]);
    }), 180_000);
    afterAll(async () => { resetGateway(); await disposePersistenceConsumer(engine); await close?.(); });
    afterAll(() => rmSync(home, { recursive: true, force: true }));

    test('traverse_graph defaults to both directions for a --as preview, so an inbound-only typed edge shows as for the member\'s key', async () => {
      const params = { slug: TARGET };
      const sees = (t: string) => t.includes('zqlink-funder') && t.includes('"link_type":"invested_in"');
      const seen = { remote: sees(await remote('traverse_graph', params)), as: sees(await as('traverse_graph', params)), local: sees(await local('traverse_graph', params)) };
      expect(seen).toEqual({ remote: true, as: true, local: false });
    }, 120_000);

    test('traverse_graph hops: a --as preview gets the member\'s bounded edge context; the local caller keeps the full text', async () => {
      const params = { slug: FUNDER, hops: HOPS };
      // Every distinct `context` value the reply carries for the long edge, whole (not a prefix of it), so text after the
      // ellipsis, a different tail or a second copy counts.
      const contexts = (t: string) => [...new Set([...t.matchAll(/"context":("(?:[^"\\]|\\.)*")/g)].map(m => JSON.parse(m[1]!) as string).filter(c => c.includes('zqlongctx')))];
      const seen = { remote: contexts(await remote('traverse_graph', params)), as: contexts(await as('traverse_graph', params)), local: contexts(await local('traverse_graph', params)) };
      expect(seen.local).toEqual([LONG]);
      expect(seen.remote).toHaveLength(1);
      expect(seen.remote[0]!.startsWith('zqlongctx x')).toBe(true);
      expect(seen.remote[0]!.length).toBeLessThanOrEqual(160);
      expect(seen.remote[0]!.endsWith('…')).toBe(true);
      expect(seen.as).toEqual(seen.remote);
    }, 120_000);
  });
}
