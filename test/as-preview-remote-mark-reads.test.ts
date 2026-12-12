/**
 * Reads below the operation layer that tell a remote caller apart by the remote-caller mark (remote-caller.ts), which
 * finalizeOperation sets from the bare `remote` flag. A local `--as <member>` preview runs with `remote: false`, so
 * the mark stays off and those reads answered the preview as the trusted local CLI. The mark itself stays off under
 * --as (it also routes writes: owner-ipc keeps a marked caller's writes off the owner socket, so the preview keeps
 * local write trust); the read consumers of the mark now also honour the preview's remote read policy.
 * Representative read: an entity card's relationship note (link-relationship-notes.ts, engine-sql/link-temporal.ts),
 * which a remote reader gets without the dated relationship history.
 * Controls: the member's remote key already gets that answer; the trusted local caller keeps the dated note.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { LEGACY_EMBEDDING_CONFIG } from './helpers/legacy-embedding-config.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { asCliCall, asText } from './helpers/as-cli.ts';

const OWNER = 'owner-example';
const MEMBER = 'bob-example';
type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

for (const kind of testBackends()) {
  describe(`--as reads under the remote-caller mark (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let bob: Caller;
    const local = async (op: string, params: Record<string, unknown>) =>
      asText(await dispatchToolCall(engine, op, { ...params }, { remote: false, sourceId: 'default' }));

    beforeAll(async () => {
      configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { const lite = new PGLiteEngine(); await lite.connect({}); await lite.initSchema(); engine = lite; close = () => lite.disconnect(); }
      __resetPrivateVisibilityCacheForTests();
      await engine.setConfig('embedding_disabled', 'true');
      for (const m of [OWNER, MEMBER]) await addMember(engine, m);
      await setOwner(engine, OWNER);
      const put = (slug: string, fm: string, body: string) => local('put_page', { slug, content: `---\n${fm}\n---\n\n${body}` });
      await put('companies/acme-example', 'type: company\ntitle: Acme', 'A company.');
      await put('companies/widget-co', 'type: company\ntitle: Widget', 'Another company.');
      await put('people/alice-example', 'type: person\ntitle: Alice', [
        'Alice is CTO of [Acme](../companies/acme-example).', '', '## Timeline', '',
        '- **2019-02-01** | linkedin — Joined [Acme](../companies/acme-example) as CTO',
        '- **2025-03-01** | linkedin — Left [Acme](../companies/acme-example) to join [Widget](../companies/widget-co)',
        '- **2025-03-02** | note — works at [Widget](../companies/widget-co)',
      ].join('\n'));
      const minted = await mintLegacyToken(engine, { name: 'remote-mark-token', scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: minted.id }, { member: MEMBER });
      bob = { token: '', clientId: 'remote-mark-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: MEMBER, groups: [] },
        sourceId: 'default', allowedSources: ['default'], hasSourceGrant: true, scopes: ['read'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as unknown as Caller;
    }, 120_000);
    afterAll(async () => { resetGateway(); await close?.(); });

    test('entity card relationship note: a --as preview gets no dated relationship history, as the member\'s key does not', async () => {
      const params = { name: 'people/alice-example' };
      const dated = (t: string) => t.includes('ended: works_at acme-example (2025-03-01)');
      const remote = asText(await dispatchToolCall(engine, 'entity', { ...params }, { remote: true, transport: 'http', auth: bob, sourceId: 'default', takesHoldersAllowList: ['world'] }));
      const as = asText(await asCliCall(engine, MEMBER, 'entity', params));
      expect({ remote: dated(remote), as: dated(as), local: dated(await local('entity', params)) }).toEqual({ remote: false, as: false, local: true });
    }, 120_000);
  });
}
