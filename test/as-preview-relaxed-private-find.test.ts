/**
 * Where the operator relaxed privacy (`search.remote_private_pages: visible`) and no member-access rule flag is set, a
 * remote member's key reads private pages through find_pages (and every page read behind the same privacy decision).
 * The operator's local `--as <member>` preview decided on the bare `remote` flag: a preview always hid private pages
 * (resolveExcludePrivatePages answered the preview flag whatever privacy said, and the preview's access record hid them
 * for every non-owner), so it showed less than the key it previews. Each case runs find_pages three ways: the member's
 * remote key, the `--as` preview (composed the way the CLI composes it, test/helpers/as-cli.ts) and the trusted local
 * caller. The preview answers as the member's key does, relaxed or not; the trusted local caller reads private pages
 * either way.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { ACCESS_RESTRICTIONS_KEY, REMOTE_PRIVATE_PAGES_KEY, __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { asCliCall, asText } from './helpers/as-cli.ts';

const OWNER = 'owner-example';
const MEMBER = 'bob-example';
const PUBLIC = 'notes/zq-public';
const PRIVATE = 'notes/zq-private';

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };
type Entry = { backend: string; engine: BrainEngine; close: () => Promise<void>; bob?: Caller };
const engines: Entry[] = [];

beforeAll(async () => {
  for (const backend of testBackends()) {
    if (backend === 'pglite') {
      const engine = new PGLiteEngine();
      await engine.connect({ database_url: '' });
      await engine.initSchema();
      engines.push({ backend, engine, close: () => engine.disconnect() });
    } else {
      engines.push({ backend, ...(await isolatedPersistencePostgres(process.env.DATABASE_URL!)) });
    }
  }
  for (const e of engines) await seed(e);
}, 120_000);

afterAll(async () => { for (const e of engines) await e.close(); });

async function seed(e: Entry): Promise<void> {
  const { engine } = e;
  for (const m of [OWNER, MEMBER]) await addMember(engine, m);
  await setOwner(engine, OWNER);
  await engine.putPage(PUBLIC, { type: 'note', title: 'Public', compiled_truth: 'A public page.', timeline: '', frontmatter: { visibility: 'world' } }, { sourceId: 'default' });
  await engine.putPage(PRIVATE, { type: 'note', title: 'Private', compiled_truth: 'A private page.', timeline: '', frontmatter: { visibility: 'private' } }, { sourceId: 'default' });
  const minted = await mintLegacyToken(engine, { name: 'relaxed-find-bob', scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: MEMBER });
  e.bob = { token: '', clientId: 'relaxed-find-bob', clientName: 'relaxed-find-bob', principal: { kind: 'legacy_token', id: minted.id }, member: { id: MEMBER, groups: [] },
    sourceId: 'default', allowedSources: ['default'], scopes: ['read'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as Caller;
  // Adding a member trips the brain-wide "member-access rules exist" flag, which already hides private pages from every
  // remote caller whatever privacy says. Clear it so the only thing left deciding is the relaxed-privacy setting.
  await engine.unsetConfig(ACCESS_RESTRICTIONS_KEY);
}

async function relaxed(e: Entry, on: boolean): Promise<void> {
  if (on) await e.engine.setConfig(REMOTE_PRIVATE_PAGES_KEY, 'visible');
  else await e.engine.unsetConfig(REMOTE_PRIVATE_PAGES_KEY);
  __resetPrivateVisibilityCacheForTests();
}

const slugsOf = (text: string): string[] => [PUBLIC, PRIVATE].filter(s => text.includes(s));
const params = { pattern: 'notes/zq-*' };
const remote = async (e: Entry) =>
  slugsOf(asText(await dispatchToolCall(e.engine, 'find_pages', { ...params }, { remote: true, transport: 'http', sourceId: 'default', auth: e.bob!, takesHoldersAllowList: ['world'] })));
const local = async (e: Entry) => slugsOf(asText(await dispatchToolCall(e.engine, 'find_pages', { ...params }, { remote: false, sourceId: 'default' })));
const as = async (e: Entry, member: string) => slugsOf(asText(await asCliCall(e.engine, member, 'find_pages', { ...params })));

describe('--as <member> find_pages reads private pages as the member\'s key does', () => {
  for (const backend of testBackends()) {
    const entry = () => engines.find(e => e.backend === backend)!;

    test(`fixture holds no member-access rule flag (${backend})`, async () => {
      expect(await entry().engine.getConfig(ACCESS_RESTRICTIONS_KEY)).toBeNull();
    });

    test(`privacy relaxed: the member's key, the preview and local all read the private page (${backend})`, async () => {
      const e = entry();
      await relaxed(e, true);
      expect({ remote: await remote(e), as: await as(e, MEMBER), local: await local(e) })
        .toEqual({ remote: [PUBLIC, PRIVATE], as: [PUBLIC, PRIVATE], local: [PUBLIC, PRIVATE] });
    });

    test(`privacy not relaxed: the member's key and the preview hide the private page; local and --as owner read it (${backend})`, async () => {
      const e = entry();
      await relaxed(e, false);
      expect({ remote: await remote(e), as: await as(e, MEMBER), local: await local(e), asOwner: await as(e, OWNER) })
        .toEqual({ remote: [PUBLIC], as: [PUBLIC], local: [PUBLIC, PRIVATE], asOwner: [PUBLIC, PRIVATE] });
    });
  }
});
