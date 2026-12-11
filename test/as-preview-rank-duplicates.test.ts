/**
 * rank_entities lists, under each ranked person, the title-prefixed stub pages that probably duplicate them
 * (possible_duplicates). A quarantined stub is withheld from a remote member. A local `--as <member>` preview ran with
 * `remote` false and listed it; it now omits it as the member's own key does. Controls: the remote member's list
 * omits the stub, and the trusted local caller still lists it.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { openAsPreview } from '../src/cli/as-preview.ts';
import { QUARANTINE_KEY } from '../src/core/quarantine.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { LEGACY_EMBEDDING_CONFIG } from './helpers/legacy-embedding-config.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const OWNER = 'owner-example';
const MEMBER = 'bob-example';
const RANKED = 'people/jane-dup-example';
const STUB = 'people/dr-jane-dup-example';
const FAN = 'people/fan-dup-example';

type Out = { isError?: boolean; content: Array<{ text: string }> };
const text = (out: Out): string => out.content.map(c => c.text).join('\n');

const opened = new Map<string, { engine: BrainEngine; close: () => Promise<void> }>();
beforeAll(async () => {
  for (const backend of testBackends()) {
    for (const key of ['rank']) {
      if (backend === 'postgres') { opened.set(`${backend}:${key}`, await isolatedPersistencePostgres(process.env.DATABASE_URL!)); continue; }
      const e = new PGLiteEngine();
      await e.connect({ engine: 'pglite' } as never);
      await e.initSchema();
      opened.set(`${backend}:${key}`, { engine: e, close: () => e.disconnect() });
    }
  }
}, 120_000);
afterAll(async () => { for (const o of opened.values()) await o.close(); });

for (const kind of testBackends()) {
  test(`rank_entities (${kind}): a --as preview lists no quarantined duplicate stub, as a remote member lists none`, async () => {
    configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
    const { engine } = opened.get(`${kind}:rank`)!;
    try {
      __resetPrivateVisibilityCacheForTests();
      for (const m of [OWNER, MEMBER]) await addMember(engine, m);
      await setOwner(engine, OWNER);
      const put = (slug: string, title: string, frontmatter: Record<string, unknown> = {}) =>
        engine.putPage(slug, { type: 'person', title, compiled_truth: `${title} keeps a ledger.`, timeline: '', frontmatter } as never, { sourceId: 'default' });
      await put(RANKED, 'Jane Dup Example');
      await put(STUB, 'Dr Jane Dup Example', { [QUARANTINE_KEY]: { reason: 'test', detail: 'held' } });
      await put(FAN, 'Fan Dup Example');
      await engine.addLink(FAN, RANKED, '', 'knows', 'manual', undefined, undefined, { fromSourceId: 'default', toSourceId: 'default' });
      const minted = await mintLegacyToken(engine, { name: 'dup-token', scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: minted.id }, { member: MEMBER });
      const bob = { token: '', clientId: 'dup-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: MEMBER, groups: [] },
        sourceId: 'default', allowedSources: ['default'], hasSourceGrant: true, scopes: ['read'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as unknown as AuthInfo;
      const params = { types: ['person'] };
      const lists = (t: string) => JSON.parse(t.split('\n')[0]!).entities.some((e: { possible_duplicates?: Array<{ slug: string }> }) => e.possible_duplicates?.some(d => d.slug === STUB));
      const remote = lists(text(await dispatchToolCall(engine, 'rank_entities', { ...params }, { remote: true, transport: 'http', auth: bob, sourceId: 'default', takesHoldersAllowList: ['world'] }) as Out));
      const preview = await openAsPreview(engine, MEMBER, 'rank_entities', true);
      const as = lists(text(await preview.run(() => dispatchToolCall(engine, 'rank_entities', { ...params }, preview.context({ remote: false, sourceId: 'default' }, params) as never)) as Out));
      const local = lists(text(await dispatchToolCall(engine, 'rank_entities', { ...params }, { remote: false, sourceId: 'default' }) as Out));
      expect({ remote, as, local }).toEqual({ remote: false, as: false, local: true });
    } finally { resetGateway(); }
  }, 120_000);
}
