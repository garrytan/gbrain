/**
 * Alias fan-out over vector rows (EMBER-11319-ship2-2, class A #6). A vector hit keeps its stored chunk text, hidden
 * citation included. When no entity resolves, the fan-out reads alias declarations from the top rows, so it must read
 * them from the text a remote caller can see: a name declared only inside a hidden citation is never searched and never
 * named in the fan-out meta. Serial: the embedding transport seam is process-global.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import * as gateway from '../src/core/ai/gateway.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { flushAccessReadLog } from '../src/core/access/read-log.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';
import { testBackends } from './helpers/test-backends.ts';

const OWNER = 'owner-example', READER = 'reader-example';
const SOURCE = 'notes/aliasvec-hidden-source', ACCOUNT = 'accounts/aliasvec-widget-vole', TICKET = 'tickets/aliasvec-vole';
const SECRET = 'Copper Vole';
// The nickname is declared only in the paragraph that cites the hidden source.
const BODY = `Segment: freight\n\nInternal nickname: ${SECRET}\nNoted on a call. [Source: ${SOURCE}, 2026-01-02]\n\nWidget Vole renewal review.`;
const configure = () => gateway.configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: { OPENAI_API_KEY: 'sk-synthetic-never-sent' } });

for (const backend of testBackends()) describe(`alias fan-out over vector rows (${backend})`, () => {
  let engine: BrainEngine;
  let close: (() => Promise<void>) | undefined;
  let reader: unknown;

  beforeAll(async () => {
    gateway.resetGateway(); configure();
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else {
      const lite = new PGLiteEngine(); await lite.connect({}); await lite.initSchema();
      engine = lite; close = () => lite.disconnect();
    }
    await addMember(engine, OWNER); await addMember(engine, READER); await setOwner(engine, OWNER);
    __resetPrivateVisibilityCacheForTests();
    const t = await mintLegacyToken(engine, { name: READER, scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
    await bindCredential(engine, { kind: 'token', id: t.id }, { member: READER });
    reader = { token: t.token, principal: { kind: 'legacy_token', id: t.id }, member: { id: READER, groups: [] },
      scopes: ['read'], sourceId: 'default', allowedSources: ['default'] };
    await engine.putPage(SOURCE, { type: 'note', title: 'Restricted source', compiled_truth: 'Restricted origin.', timeline: '', frontmatter: { readable_by: [OWNER] } }, { sourceId: 'default' });
    await engine.putPage(ACCOUNT, { type: 'account', title: 'Account sheet: Widget Vole', compiled_truth: BODY, timeline: '', frontmatter: {} }, { sourceId: 'default' });
    await engine.putPage(TICKET, { type: 'ticket', title: 'Refund ticket', compiled_truth: `${SECRET} asked for a refund.`, timeline: '', frontmatter: {} }, { sourceId: 'default' });
    const vector = new Float32Array(1536); vector[0] = 1;
    await installFixtureChunks(engine, ACCOUNT, [{ chunk_index: 0, chunk_text: BODY, chunk_source: 'compiled_truth', token_count: 40, embedding: vector }]);
    await installFixtureChunks(engine, TICKET, [{ chunk_index: 0, chunk_text: `${SECRET} asked for a refund.`, chunk_source: 'compiled_truth', token_count: 10 }]);
    await engine.setConfig('embedding_disabled', 'false');
    await engine.setConfig('search.reranker.enabled', 'false');
    gateway.__setEmbedTransportForTests((async (args: any) => ({ embeddings: args.values.map(() => Array.from({ length: 1536 }, (_, i) => i === 0 ? 1 : 0)) })) as never);
  }, 180_000);
  afterAll(async () => { gateway.__setEmbedTransportForTests(null); gateway.resetGateway(); await flushAccessReadLog(); await close?.(); });

  test('a name declared only in a hidden citation is neither searched nor named', async () => {
    for (const operation of ['search', 'query'] as const) {
      // "discount" is on no page, so the account arrives only as a vector hit, with its stored chunk text.
      const out = await dispatchToolCall(engine, operation, { query: 'Widget Vole discount', expand: false, limit: 10 },
        { remote: true, transport: 'http', auth: reader, sourceId: 'default', takesHoldersAllowList: ['world'] } as never);
      expect(out.isError ?? false).toBe(false);
      const text = out.content.map(part => part.text ?? '').join('\n');
      expect(text).toContain(ACCOUNT);
      expect(text).not.toContain(TICKET);
      expect(text).not.toContain(SECRET);
      expect(JSON.stringify(out._meta ?? {})).not.toContain(SECRET);
    }
  }, 120_000);
});
