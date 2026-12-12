/**
 * A write refused for a stale `expected_revision` (put_page, edit_page, append_page) names another source when the page
 * at that slug there is at exactly the revision the write sent ("it was probably read there"). Under a local
 * `--as <member>` preview the lookup spanned every federated source and named, with a fix that re-reads it, another
 * member's personal source the member cannot read. The member's own key never reaches this lookup in a source it cannot
 * read. Controls on every row: the remote member's key (the refusal names no source), a team source the member does read
 * (still named for --as) and the trusted local caller (names whichever source holds the revision).
 *
 * Personal source bindings are written with SQL, so this covers the PGLite and Postgres arms.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { bindMemberSource } from '../src/core/access/member-sources.ts';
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
const OTHER = 'carol-example';
const TEAM = 'team-example';
const PERSONAL = 'dm-carol-example';
const home = mkdtempSync(join(tmpdir(), 'gbrain-as-revhint-'));
const checkout = mkdtempSync(join(tmpdir(), 'gbrain-as-revhint-checkout-'));

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };
type Who = 'remote' | 'as' | 'local';
const OPS = ['put_page', 'edit_page', 'append_page'] as const;

for (const kind of testBackends()) {
  describe(`--as revision-conflict source hint (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let bob: Caller;

    const content = (text: string) => `---\ntype: note\ntitle: Hint\n---\n\n${text}\n`;
    const params = (op: typeof OPS[number], slug: string, expected_revision: string): Record<string, unknown> => ({ slug, request_id: randomUUID(), ...(op === 'edit_page' ? {} : { wait_ms: 5_000 }), expected_revision,
      ...(op === 'put_page' ? { content: content('Rewritten by the write.') } : op === 'edit_page' ? { edits: [{ old_text: 'Held in default', new_text: 'Edited' }] } : { text: '\nMore.' }) });
    const call = (who: Who, op: typeof OPS[number], p: Record<string, unknown>): Promise<string> => withEnv({ GBRAIN_HOME: home }, async () => {
      __resetPrivateVisibilityCacheForTests();
      if (who === 'as') return asText(await asCliCallDetail(engine, MEMBER, op, p));
      const ctx = who === 'remote'
        ? { remote: true, transport: 'http' as const, auth: bob, sourceId: 'default' }
        : { remote: false, sourceId: 'default', localSourceImplicit: true, localFederatedSourceIds: ['default', TEAM, PERSONAL] };
      return asText(await dispatchToolCall(engine, op, p, ctx));
    });
    /** `slug` lives in default and in `other` with different text, so each revision is its own. */
    async function seed(slug: string, other: string) {
      await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'Held in default.', timeline: '' }, { sourceId: 'default' });
      await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `Held in ${other}.`, timeline: '' }, { sourceId: other });
      const revision = async (sourceId: string) => (await engine.readPageSnapshot(slug, { sourceId }))!.revision;
      expect(await revision(other)).not.toBe(await revision('default'));
      return revision(other);
    }

    beforeAll(async () => withEnv({ GBRAIN_HOME: home }, async () => {
      configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { const lite = new PGLiteEngine(); await lite.connect({}); await lite.initSchema(); engine = lite; close = () => lite.disconnect(); }
      __resetPrivateVisibilityCacheForTests();
      await engine.setConfig('embedding_disabled', 'true');
      await registerLocalWriter(engine, 'cli');
      for (const m of [OWNER, MEMBER, OTHER]) await addMember(engine, m);
      await setOwner(engine, OWNER);
      await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ($1, $1, '{"federated": true}'::jsonb) ON CONFLICT (id) DO NOTHING`, [TEAM]);
      await engine.executeRaw(`INSERT INTO sources (id, name, local_path, config) VALUES ($1, $1, $2, '{"federated": true}'::jsonb) ON CONFLICT (id) DO NOTHING`, [PERSONAL, checkout]);
      await bindMemberSource(engine, OTHER, PERSONAL);
      const minted = await mintLegacyToken(engine, { name: 'revhint-token', scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: minted.id }, { member: MEMBER });
      bob = { token: '', clientId: 'revhint-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: MEMBER, groups: [] },
        sourceId: 'default', allowedSources: ['default'], hasSourceGrant: true, scopes: ['read', 'write'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as unknown as Caller;
    }), 180_000);
    afterAll(async () => { resetGateway(); await disposePersistenceConsumer(engine); await close?.(); });
    afterAll(() => { rmSync(home, { recursive: true, force: true }); rmSync(checkout, { recursive: true, force: true }); });

    for (const op of OPS) {
      test(`${op}: a stale revision that matches another member's personal source is not named for --as, as for the member's key`, async () => {
        const seen: Record<string, string> = {};
        for (const who of ['remote', 'as', 'local'] as const) {
          const slug = `notes/zqhint-hidden-${op}-${who}`;
          seen[who] = await call(who, op, params(op, slug, await seed(slug, PERSONAL)));
        }
        for (const who of ['remote', 'as', 'local']) expect({ who, conflict: /revision_(conflict|changed)/.test(seen[who]!) }).toEqual({ who, conflict: true });
        expect({ remote: seen.remote!.includes(PERSONAL), as: seen.as!.includes(PERSONAL), local: seen.local!.includes(PERSONAL) }).toEqual({ remote: false, as: false, local: true });
      }, 120_000);

      test(`${op}: a stale revision that matches a team source the member reads is still named for --as`, async () => {
        const seen: Record<string, string> = {};
        for (const who of ['remote', 'as', 'local'] as const) {
          const slug = `notes/zqhint-team-${op}-${who}`;
          seen[who] = await call(who, op, params(op, slug, await seed(slug, TEAM)));
        }
        for (const who of ['remote', 'as', 'local']) expect({ who, conflict: /revision_(conflict|changed)/.test(seen[who]!) }).toEqual({ who, conflict: true });
        expect({ remote: seen.remote!.includes(TEAM), as: seen.as!.includes(TEAM), local: seen.local!.includes(TEAM) }).toEqual({ remote: false, as: true, local: true });
      }, 120_000);
    }
  });
}
