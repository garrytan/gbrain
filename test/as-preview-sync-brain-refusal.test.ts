/**
 * `sync_brain` is a host-only operation (admin scope, local stdio server): a member's key is told there is no such tool.
 * A local `gbrain sync --as <member>` preview ran the handler with the host's trust and answered with the sync's own
 * result or errors, which a member's key is never given. The preview now gets the refusal the member's key gets.
 * Controls: the member's remote key (the shape the preview must equal) and the trusted local caller (which still syncs).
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
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';
import { asText } from './helpers/as-cli.ts';
import { asCliCallDetail } from './helpers/as-cli-detail.ts';

const OWNER = 'owner-example';
const MEMBER = 'bob-example';
const home = mkdtempSync(join(tmpdir(), 'gbrain-as-sync-'));

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

for (const kind of testBackends()) {
  describe(`--as sync_brain refusal (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let bob: Caller;

    beforeAll(async () => withEnv({ GBRAIN_HOME: home }, async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { const lite = new PGLiteEngine(); await lite.connect({}); await lite.initSchema(); engine = lite; close = () => lite.disconnect(); }
      await engine.setConfig('embedding_disabled', 'true');
      for (const m of [OWNER, MEMBER]) await addMember(engine, m);
      await setOwner(engine, OWNER);
      const minted = await mintLegacyToken(engine, { name: 'sync-token', scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: minted.id }, { member: MEMBER });
      bob = { token: '', clientId: 'sync-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: MEMBER, groups: [] },
        sourceId: 'default', allowedSources: ['default'], hasSourceGrant: true, scopes: ['read', 'write'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as unknown as Caller;
    }), 120_000);
    afterAll(async () => { await close?.(); rmSync(home, { recursive: true, force: true }); });

    test('a --as sync is refused as the member\'s key is: no such tool; the trusted local caller still reaches the sync', async () => withEnv({ GBRAIN_HOME: home }, async () => {
      const params = () => ({ dry_run: true, no_pull: true, no_embed: true });
      __resetPrivateVisibilityCacheForTests();
      const seen = {
        remote: asText(await dispatchToolCall(engine, 'sync_brain', params(), { remote: true, transport: 'http', auth: bob, sourceId: 'default' })),
        as: asText(await asCliCallDetail(engine, MEMBER, 'sync_brain', params())),
        local: asText(await asCliCallDetail(engine, undefined as unknown as string, 'sync_brain', params())),
      };
      const refused = (t: string) => t.includes('unknown_tool') && t.includes('Unknown tool: sync_brain');
      const hint = (t: string) => /"suggestion":\s*"[^"]*"/.exec(t)?.[0]?.replace(/\s+/g, "") ?? null;
      expect(hint(seen.remote)).not.toBeNull();
      expect(hint(seen.as)).toEqual(hint(seen.remote));
      expect({ remote: refused(seen.remote), as: refused(seen.as), local: refused(seen.local) }).toEqual({ remote: true, as: true, local: false });
    }), 120_000);
  });
}
