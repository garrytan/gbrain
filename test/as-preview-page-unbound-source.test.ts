/**
 * The refusal of a page write to a filesystem source with no owner (`owner_unavailable`, detail `unbound_source`), for a
 * local `gbrain put_page --as <member>` preview. The refusal spells the source's host checkout path in its suggestion for
 * the trusted local CLI and leaves it out for a remote caller; the preview was judged on the bare flag, so it was told the
 * host path the member's own key is never given. Controls on every row: the member's remote key (the shape the preview
 * must equal) and the trusted local caller (which keeps the path).
 *
 * A PGLite brain whose source is listed database-only follows the Postgres refusal rule (#6449), so the refusal is
 * reachable on both engines.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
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
import { asText } from './helpers/as-cli.ts';
import { asCliCallDetail } from './helpers/as-cli-detail.ts';

const OWNER = 'owner-example';
const MEMBER = 'bob-example';
const SOURCE = 'default';
const home = mkdtempSync(join(tmpdir(), 'gbrain-as-unbound-'));
const checkout = mkdtempSync(join(tmpdir(), 'gbrain-as-unbound-checkout-'));

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

for (const kind of testBackends()) {
  describe(`--as unbound-source refusal (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let bob: Caller;

    const page = (who: string) => ({ slug: `notes/zqunbound-${who}`, content: `---\ntype: note\ntitle: Unbound ${who}\n---\n\nBody.\n`, source_id: SOURCE, request_id: randomUUID(), wait_ms: 5_000 });
    const remote = async (params: Record<string, unknown>) => withEnv({ GBRAIN_HOME: home }, async () => {
      __resetPrivateVisibilityCacheForTests();
      return asText(await dispatchToolCall(engine, 'put_page', { ...params }, { remote: true, transport: 'http', auth: bob, sourceId: SOURCE }));
    });
    const as = async (params: Record<string, unknown>) => withEnv({ GBRAIN_HOME: home }, async () => {
      __resetPrivateVisibilityCacheForTests();
      return asText(await asCliCallDetail(engine, MEMBER, 'put_page', params));
    });
    const local = async (params: Record<string, unknown>) => withEnv({ GBRAIN_HOME: home }, async () => {
      __resetPrivateVisibilityCacheForTests();
      return asText(await dispatchToolCall(engine, 'put_page', { ...params }, { remote: false, sourceId: SOURCE }));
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
      await engine.executeRaw('UPDATE sources SET local_path=$2 WHERE id=$1', [SOURCE, checkout]);
      await engine.setConfig('persistence.database_only_sources', JSON.stringify([SOURCE]));
      await engine.setConfig('sync.write_through', 'true');
      const minted = await mintLegacyToken(engine, { name: 'unbound-token', scopes: ['read', 'write'], sourceGrant: [SOURCE], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: minted.id }, { member: MEMBER });
      bob = { token: '', clientId: 'unbound-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: MEMBER, groups: [] },
        sourceId: SOURCE, allowedSources: [SOURCE], hasSourceGrant: true, scopes: ['read', 'write'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as unknown as Caller;
    }), 180_000);
    afterAll(async () => { resetGateway(); await disposePersistenceConsumer(engine); await close?.(); });
    afterAll(() => { rmSync(home, { recursive: true, force: true }); rmSync(checkout, { recursive: true, force: true }); });

    test('the unbound-source refusal does not spell the host checkout path for --as, as for the member\'s key', async () => {
      const seen = { remote: await remote(page('remote')), as: await as(page('as')), local: await local(page('local')) };
      for (const who of ['remote', 'as', 'local'] as const) expect(seen[who]).toContain('unbound_source');
      const names = (t: string) => t.includes(checkout);
      expect({ remote: names(seen.remote), as: names(seen.as), local: names(seen.local) }).toEqual({ remote: false, as: false, local: true });
    }, 120_000);
  });
}
