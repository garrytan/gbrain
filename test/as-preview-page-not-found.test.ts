/**
 * A member's key that asks for a page it cannot read gets one refusal, whether the page is missing, soft-deleted or kept
 * to other members: it is told neither to look for a soft-deleted copy nor to fuzzy-match, because either would tell it
 * the page exists. That refusal was chosen on the bare `remote` flag, which a local `--as <member>` preview leaves
 * false, so the preview got the host CLI's refusal (a deleted-page hint and a fix command) where the member's key gets the
 * member-shaped one. The case compares the whole refusal (code, message, suggestion and whether it carries a fix), not
 * only its code, across the member's key, an owner's key, the `--as` preview of each, and the trusted local caller.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { operationsByName } from '../src/core/operations.ts';
import { makeContext } from '../src/cli/main.ts';
import { openAsPreviewFor } from '../src/cli/as-preview.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { LEGACY_EMBEDDING_CONFIG } from './helpers/legacy-embedding-config.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { asText } from './helpers/as-cli.ts';

const OWNER = 'owner-example';
const MEMBER = 'bob-example';
const MISSING = 'people/nobody-notfound-example';

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };
type Refusal = { code: string; message: string; suggestion: string | null; fix: boolean } | { code: 'none' };

for (const kind of testBackends()) {
  describe(`--as page_not_found shape (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let bob: Caller;
    let ownerKey: Caller;

    async function key(name: string, member: string): Promise<Caller> {
      const minted = await mintLegacyToken(engine, { name, scopes: ['read'], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: minted.id }, { member });
      return { token: '', clientId: name, principal: { kind: 'legacy_token', id: minted.id }, member: { id: member, groups: [] },
        sourceId: 'default', hasSourceGrant: false, scopes: ['read'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as unknown as Caller;
    }

    beforeAll(async () => {
      configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { engine = new PGLiteEngine(); await engine.connect({ engine: 'pglite' } as never); await engine.initSchema(); close = () => engine.disconnect(); }
      __resetPrivateVisibilityCacheForTests();
      for (const m of [OWNER, MEMBER]) await addMember(engine, m);
      await setOwner(engine, OWNER);
      bob = await key('notfound-bob-token', MEMBER);
      ownerKey = await key('notfound-owner-token', OWNER);
    }, 120_000);
    afterAll(async () => { resetGateway(); await close?.(); });

    const shape = (e: { code?: unknown; message?: unknown; suggestion?: unknown; fix?: unknown }): Refusal =>
      ({ code: String(e.code), message: String(e.message), suggestion: typeof e.suggestion === 'string' ? e.suggestion : null, fix: e.fix !== undefined && e.fix !== null });
    const remote = async (auth: Caller, params: Record<string, unknown>): Promise<Refusal> => {
      const text = asText(await dispatchToolCall(engine, 'get_page', { ...params }, { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] }));
      const lines = text.split('\n');
      for (let n = lines.length; n > 0; n--) {
        try { const o = JSON.parse(lines.slice(0, n).join('\n')) as Record<string, unknown>; return o.error ? shape({ code: o.error, message: o.message, suggestion: o.suggestion, fix: o.fix }) : { code: 'none' }; } catch { /* a shorter prefix */ }
      }
      return { code: 'none' };
    };
    const local = async (params: Record<string, unknown>): Promise<Refusal> => {
      const text = asText(await dispatchToolCall(engine, 'get_page', { ...params }, { remote: false, sourceId: 'default' }));
      const lines = text.split('\n');
      for (let n = lines.length; n > 0; n--) {
        try { const o = JSON.parse(lines.slice(0, n).join('\n')) as Record<string, unknown>; return o.error ? shape({ code: o.error, message: o.message, suggestion: o.suggestion, fix: o.fix }) : { code: 'none' }; } catch { /* a shorter prefix */ }
      }
      return { code: 'none' };
    };
    /** The CLI's `--as` composition (test/helpers/as-cli.ts), keeping the whole thrown refusal. */
    const asPreview = async (member: string, params: Record<string, unknown>): Promise<Refusal> => {
      const op = operationsByName.get_page!;
      const p = { ...params };
      const preview = await openAsPreviewFor(engine, member, 'get_page', op);
      try {
        const ctx = preview.context(await makeContext(engine, p, op), p);
        await preview.run(() => op.handler(ctx, p));
        return { code: 'none' };
      } catch (e) { return shape(e as Record<string, unknown>); }
    };

    for (const [label, params] of [['an unknown slug', { slug: MISSING }], ['an unknown slug in a named source', { slug: MISSING, source_id: 'default' }]] as const) {
      test(`get_page: a --as preview of ${label} is refused as the member's key is, whole`, async () => {
        const seen = { remote: await remote(bob, params), as: await asPreview(MEMBER, params), local: await local(params) };
        expect(seen.remote).toMatchObject({ code: 'page_not_found', fix: false });
        expect(seen.as).toEqual(seen.remote);
        // The trusted local caller keeps the host CLI's refusal: a hint for the page's soft-deleted copy, and a fix command.
        expect(seen.local).toMatchObject({ code: 'page_not_found', fix: true });
        expect((seen.local as { suggestion: string }).suggestion).not.toEqual((seen.remote as { suggestion: string }).suggestion);
      });

      test(`get_page: an owner's --as preview of ${label} is refused as the owner's key is, whole`, async () => {
        const seen = { remote: await remote(ownerKey, params), as: await asPreview(OWNER, params) };
        expect(seen.remote).toMatchObject({ code: 'page_not_found', fix: false });
        expect(seen.as).toEqual(seen.remote);
      });
    }
  });
}
