/**
 * An unsourced local `put_page` is refused when its slug lives in exactly one other source (pages-02), and the refusal
 * names that source. Under a local `--as <member>` preview the lookup spanned every source and named a holder the member
 * cannot read (another member's personal source), and the routing-flip notice named such a source too. The member's own
 * key never reaches this admission (a remote put goes to its granted source), so the preview must not tell the operator
 * what the member could not learn. Controls on every row: the remote member's key (never refused), a holder the member
 * does read (still refused, naming it) and the trusted local caller (still refused, naming whichever source holds it).
 *
 * Personal source bindings are written with SQL, so this covers the PGLite and Postgres arms.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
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
const home = mkdtempSync(join(tmpdir(), 'gbrain-as-fork-'));
const checkout = mkdtempSync(join(tmpdir(), 'gbrain-as-fork-checkout-'));

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };
const WHO = ['remote', 'as', 'local'] as const;

for (const kind of testBackends()) {
  describe(`--as unsourced-put fork admission (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let bob: Caller;

    const content = (who: string) => `---\ntype: note\ntitle: Fork ${who}\n---\n\nBody of the fork page.\n`;
    const params = (slug: string, extra: Record<string, unknown> = {}) => ({ slug, content: content(slug), request_id: randomUUID(), wait_ms: 5_000, ...extra });
    const call = (who: typeof WHO[number], p: Record<string, unknown>): Promise<string> => withEnv({ GBRAIN_HOME: home }, async () => {
      __resetPrivateVisibilityCacheForTests();
      if (who === 'as') return asText(await asCliCallDetail(engine, MEMBER, 'put_page', p));
      const ctx = who === 'remote'
        ? { remote: true, transport: 'http' as const, auth: bob, sourceId: 'default' }
        : { remote: false, sourceId: 'default', localSourceImplicit: true, localFederatedSourceIds: ['default', TEAM, PERSONAL] };
      return asText(await dispatchToolCall(engine, 'put_page', p, ctx));
    });
    const seed = async (sourceId: string, slug: string) => {
      await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `Held in ${sourceId}.`, timeline: '' }, { sourceId });
    };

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
      for (const who of WHO) {
        await seed(PERSONAL, `notes/zqfork-hidden-${who}`);
        await seed(TEAM, `notes/zqfork-team-${who}`);
        await seed(PERSONAL, `notes/zqfork-both-${who}`);
        await seed(TEAM, `notes/zqfork-both-${who}`);
      }
      const minted = await mintLegacyToken(engine, { name: 'fork-token', scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: minted.id }, { member: MEMBER });
      bob = { token: '', clientId: 'fork-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: MEMBER, groups: [] },
        sourceId: 'default', allowedSources: ['default'], hasSourceGrant: true, scopes: ['read', 'write'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as unknown as Caller;
    }), 180_000);
    afterAll(async () => { resetGateway(); await disposePersistenceConsumer(engine); await close?.(); });
    afterAll(() => { rmSync(home, { recursive: true, force: true }); rmSync(checkout, { recursive: true, force: true }); });

    const refused = (text: string) => text.includes('slug_in_other_source');

    test('a page held only in another member\'s personal source is not refused for --as, as for the member\'s key, and the source is not named', async () => {
      const seen = { remote: await call('remote', params('notes/zqfork-hidden-remote')), as: await call('as', params('notes/zqfork-hidden-as')), local: await call('local', params('notes/zqfork-hidden-local')) };
      expect({ remote: refused(seen.remote), as: refused(seen.as), local: refused(seen.local) }).toEqual({ remote: false, as: false, local: true });
      expect({ remote: seen.remote.includes(PERSONAL), as: seen.as.includes(PERSONAL), local: seen.local.includes(PERSONAL) }).toEqual({ remote: false, as: false, local: true });
    }, 120_000);

    test('a page held in a source the member reads is still refused for --as, naming it', async () => {
      const seen = { remote: await call('remote', params('notes/zqfork-team-remote')), as: await call('as', params('notes/zqfork-team-as')), local: await call('local', params('notes/zqfork-team-local')) };
      expect({ remote: refused(seen.remote), as: refused(seen.as), local: refused(seen.local) }).toEqual({ remote: false, as: true, local: true });
      expect(seen.as).toContain(`lives in source ${TEAM}`);
    }, 120_000);

    test('a hidden twin of a page does not change the answer: the member\'s reading names the one source it reads', async () => {
      const as = await call('as', params('notes/zqfork-both-as'));
      expect(refused(as)).toBe(true);
      expect(as).toContain(`lives in source ${TEAM}`);
      expect(as).not.toContain(PERSONAL);
      // The trusted local caller holds two sources for the slug, so no single holder is named.
      expect(refused(await call('local', params('notes/zqfork-both-local')))).toBe(false);
    }, 120_000);

    test('the routing-flip notice of a dry run names a source only for a caller that reads it', async () => {
      const notice = async (who: 'as' | 'local') => {
        const spy = spyOn(console, 'error').mockImplementation(() => {});
        try { await withEnv({ GBRAIN_NO_SOLE_NON_DEFAULT_NUDGE: undefined }, () => call(who, params(`notes/zqfork-new-${who}`, { dry_run: true }))); return spy.mock.calls.map(c => c.join(' ')).join('\n'); }
        finally { spy.mockRestore(); }
      };
      const seen = { as: await notice('as'), local: await notice('local') };
      expect({ as: seen.as.includes(PERSONAL), local: seen.local.includes(PERSONAL) }).toEqual({ as: false, local: true });
    }, 120_000);

    test('control: the dangling-link scan of a put reads the written source only, so a target held in another member\'s personal source is listed broken for every caller, --as as for the member\'s key', async () => {
      for (const who of WHO) await seed(PERSONAL, `notes/zqdang-hidden-${who}`);
      const link = (who: string) => params(`notes/zqdang-src-${who}`, { content: `---\ntype: note\ntitle: Dang ${who}\n---\n\nSee [[notes/zqdang-hidden-${who}]] and [[notes/zqdang-gone-${who}]].\n` });
      const seen = { remote: await call('remote', link('remote')), as: await call('as', link('as')), local: await call('local', link('local')) };
      const lists = (t: string, who: string) => ({ hidden: t.includes(`zqdang-hidden-${who}`), gone: t.includes(`zqdang-gone-${who}`) });
      expect({ remote: lists(seen.remote, 'remote'), as: lists(seen.as, 'as'), local: lists(seen.local, 'local') }).toEqual({
        remote: { hidden: true, gone: true }, as: { hidden: true, gone: true }, local: { hidden: true, gone: true } });
    }, 120_000);
  });
}
