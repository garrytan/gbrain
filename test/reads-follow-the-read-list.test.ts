/**
 * 1. Protects: what a call adds on its own (recent facts beside a result, delta, context_pack, names in a think
 *    question) comes from the sources in the connection's read list, and an ingest row shows a remote reader no part of
 *    a local path.
 * 2. Fails when: one of those reads falls back to the connection's write source or to `default` outside the list.
 * 3. Existing coverage reads with a write source inside the list.
 * 4. Real seams: an OAuth client and a token verified by the serve --http verifier, dispatched through MCP dispatch.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { CORE_CONFIG_KEYS } from '../src/core/core-memory.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { configureGateway, resetGateway, __setChatTransportForTests, __setEmbedTransportForTests } from '../src/core/ai/gateway.ts';
import { getBrainHotMemoryMeta } from '../src/core/facts/meta-hook.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { emptyHome, withEnv } from './helpers/with-env.ts';

for (const backend of testBackends()) {
  describe(`[${backend}] reads follow the connection's read list`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    const home = emptyHome();
    const prompts: string[] = [];
    const auths: Record<string, AuthInfo> = {};

    const page = (sourceId: string, slug: string, title: string, extra = '') =>
      importFromContent(engine, slug, `---\ntitle: ${title}\ntype: company\n${extra}---\n\n${title} is a customer.\n`, { sourceId, noEmbed: true });
    async function remember(sourceId: string, params: Record<string, unknown>) {
      const out = await dispatchToolCall(engine, 'remember', { provenance: 'test', visibility: 'world', ...params }, { remote: false, sourceId } as never);
      expect(out.isError === true ? out.content[0]!.text : '').toBe('');
    }
    async function call(who: string, op: string, params: Record<string, unknown>) {
      const auth = auths[who]!;
      const out = await dispatchToolCall(engine, op, params, { remote: true, transport: 'http', auth, sourceId: auth.sourceId ?? 'default',
        takesHoldersAllowList: ['world'], metaHook: getBrainHotMemoryMeta, includeMeta: true } as never);
      return JSON.stringify(out);
    }

    beforeAll(async () => {
      if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); close = () => engine.disconnect(); }
      resetGateway();
      configureGateway({ env: { ANTHROPIC_API_KEY: 'test-fake-key' } } as never);
      __setEmbedTransportForTests((() => { throw new Error('keyword only'); }) as never);
      __setChatTransportForTests(async opts => {
        prompts.push(JSON.stringify(opts.messages));
        const text = JSON.stringify({ answer: 'stub answer', citations: [], gaps: [] });
        return { text, blocks: [{ type: 'text', text }], stopReason: 'end', usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 },
          model: 'anthropic:claude-sonnet-4-6', providerId: 'anthropic' };
      });
      await withEnv({ GBRAIN_HOME: home }, async () => {
        await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('wiki', 'wiki', '{"federated": false}'::jsonb)`);
        await page('default', 'companies/acme-example', 'Acme Example', 'aliases: [Project Bluebird]\n');
        await page('wiki', 'companies/widget-co', 'Widget Co', 'aliases: [Project Redwing]\n');
        await remember('default', { fact: 'zebra-default fact', entity: 'companies/acme-example' });
        await remember('wiki', { fact: 'zebra-wiki fact', entity: 'companies/widget-co' });
        for (const [entity, base] of [['companies/acme-example', 40000], ['companies/widget-co', 50000]] as const)
          for (const [from, factor] of [['2026-03-01', 1], ['2026-09-01', 2]] as const)
            await remember('wiki', { fact: `MRR of ${entity} was ${base * factor} USD`, entity, valid_from: from, claim_metric: 'mrr', claim_value: base * factor, claim_unit: 'USD' });
        const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
        for (const [who, list] of [['list-only', ['wiki']], ['both', ['default', 'wiki']]] as const) {
          const client = await provider.registerClientManual(who, ['client_credentials'], 'read', [], 'default', [...list]);
          auths[who] = await provider.verifyAccessToken((await provider.exchangeClientCredentials(client.clientId, client.clientSecret ?? '')).access_token) as unknown as AuthInfo;
          expect([auths[who]!.sourceId, auths[who]!.allowedSources]).toEqual(['default', [...list]]);
        }
        const wiki = await mintLegacyToken(engine, { name: 'wiki-token', scopes: ['read'], takesHolders: ['world'], sourceGrant: ['wiki'] });
        await engine.setConfig(CORE_CONFIG_KEYS.enabled, 'true');
        await page('default', 'companies/core-example', 'Zebra Core', 'always_load: true\n');
        const one = await mintLegacyToken(engine, { name: 'one-source', scopes: ['read'], takesHolders: ['world'], sourceGrant: ['wiki'] });
        await engine.executeRaw(`UPDATE access_tokens SET source_grant = 'scalar', federated_read = NULL, permissions = permissions || '{"source_id":"wiki"}'::jsonb WHERE id = $1::uuid`, [one.id]);
        auths.one = await provider.verifyAccessToken(one.token) as unknown as AuthInfo;
        expect([auths.one.sourceId, auths.one.allowedSources]).toEqual(['wiki', undefined]);
        auths.wiki = await provider.verifyAccessToken(wiki.token) as unknown as AuthInfo;
      });
    }, 120_000);
    afterAll(async () => { __setChatTransportForTests(null); __setEmbedTransportForTests(null); resetGateway(); await close?.(); });

    const reads: Array<[string, Record<string, unknown>]> = [
      ['list_pages', {}],
      ['delta', { since: '2020-01-01T00:00:00Z' }],
      ['delta', { session_id: 's1', since: '2020-01-01T00:00:00Z' }],
      ['context_pack', { entities: ['companies/widget-co'] }],
      ['context_pack', { entities: ['companies/widget-co'], since: '2020-01-01T00:00:00Z' }],
    ];
    for (const [op, params] of reads) {
      test(`${op} ${Object.keys(params).join('+')} adds facts of a listed source only`, () => withEnv({ GBRAIN_HOME: home }, async () => {
        const listed = await call('list-only', op, params);
        expect(listed).not.toContain('zebra-default');
        expect(listed).toContain('zebra-wiki');
        expect(await call('both', op, params)).toContain('zebra-default');
      }), 60_000);
    }

    test('context_pack opens with the always-loaded pages of a source the connection reads', () => withEnv({ GBRAIN_HOME: home }, async () => {
      const seen = Object.fromEntries(await Promise.all(['one', 'wiki', 'list-only', 'both'].map(async who => [who, (await call(who, 'context_pack', { entities: ['companies/widget-co'] })).includes('Zebra Core')])));
      expect(seen).toEqual({ one: false, wiki: false, 'list-only': false, both: true });
      const local = async (localFederatedSourceIds: string[]) => JSON.stringify(await dispatchToolCall(engine, 'context_pack', { entities: ['companies/widget-co'] },
        { remote: true, sourceId: 'wiki', localFederatedSourceIds } as never)).includes('Zebra Core');
      expect([await local(['wiki']), await local(['default', 'wiki'])]).toEqual([false, true]);
    }), 60_000);

    for (const op of ['think', 'synthesize']) {
      test(`${op} finds the names of a question in the listed sources only`, () => withEnv({ GBRAIN_HOME: home, ANTHROPIC_API_KEY: 'test-fake-key' }, async () => {
        const entities = async (question: string) => {
          prompts.length = 0;
          await call('wiki', op, { question });
          expect(prompts.length).toBeGreaterThan(0);
          return prompts.join('\n').match(/<trajectory entity=[^>]*>/g) ?? [];
        };
        expect((await entities('How has the MRR of Project Bluebird changed over time?')).join()).not.toContain('acme-example');
        expect((await entities('How has the MRR of Project Redwing changed over time?')).join()).toContain('widget-co');
      }), 60_000);
    }

    test('an ingest row shows a remote reader no part of a local path', () => withEnv({ GBRAIN_HOME: home }, async () => {
      const refs = ['/home/Alice Example/My Notes/a.md', 'D:\\Profiles\\Alice Example\\brain\\a.md', '~/Library/Mobile Documents/brain/a.md', 'file:///home/Alice Example/a.md',
        'export: /home/Alice Example/a.md'];
      const kept = ['https://example.com/a/b?c=d', 'message 1234 from the inbox', 'Q3 / Q4 roadmap sync', 'notes of alice-example ~ / draft'];
      for (const source_ref of [...refs, ...kept]) await dispatchToolCall(engine, 'log_ingest', { source_type: 'file', source_ref, pages_updated: [], summary: 's' }, { remote: false, sourceId: 'wiki' } as never);
      const seen = await call('wiki', 'get_ingest_log', { limit: 50 });
      for (const part of ['Alice', 'Example', 'Notes', 'Documents', 'Profiles']) expect(seen).not.toContain(part);
      expect(seen).toContain('export: <local path>');
      for (const ref of kept) expect(seen).toContain(ref);
    }));
  });
}
