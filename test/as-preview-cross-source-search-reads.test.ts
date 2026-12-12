/**
 * Reads that decided what a reader gets on the bare `remote` flag, which a local `--as <member>` preview runs with false
 * (src/cli/main.ts calls the op's handler directly, so the preview is composed here as the CLI composes it):
 *  - an entity card listed links, inbound edges and the backlink count of a page in another member's personal source;
 *  - search's other_names (the retrieval meta the CLI prints) named an alias only a quoted (third-party) row declares;
 *  - query's facts arm named a private fact as the contested counterpart of a world fact;
 *  - assemble_evidence gave a transcript row's title unquoted;
 *  - memory_recall naming a source read as the member instead of as that source's audience.
 * Under --as each now answers as the member's own key does. Controls on every row: the remote member already gets that
 * answer, and the trusted local caller reads as before. Personal source bindings and the contested proposal are written
 * with SQL, so this covers the PGLite and Postgres arms.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { bindMemberSource } from '../src/core/access/member-sources.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { insertProposal } from '../src/core/ai/decide/proposals-store.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { LEGACY_EMBEDDING_CONFIG } from './helpers/legacy-embedding-config.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { asCliCall, asText } from './helpers/as-cli.ts';
import { chunk, installChunks, seedPage } from './engine-parity/chunk-fixtures.ts';

const OWNER = 'owner-example';
const MEMBER = 'bob-example';
const OTHER = 'carol-example';
const HIDDEN_SOURCE = 'dm-carol-example';
const ENTITY = 'people/zqcard-entity';
const CAROL_PAGE = 'people/zqcard-carol-secret';
const ALIAS_CHAT = 'transcripts/zq-alias-chat';
const CONTESTED = 'people/zq-contested-example';
const WORLD_FACT = 'zqcontestworldclaim zqcontestquery';
const PRIVATE_FACT = 'zqcontestprivateclaim';
const EVIDENCE_CHAT = 'transcripts/zq-evidence-chat';
const READABLE = `memory/members/${MEMBER}`;

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };
type Out = { isError?: boolean; content: Array<{ text: string }> };

for (const kind of testBackends()) {
  describe(`--as cross-source and search reads (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let bob: Caller;
    const ids: { world?: number; priv?: number; chunk?: number } = {};

    beforeAll(async () => {
      configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { engine = new PGLiteEngine(); await engine.connect({ engine: 'pglite' } as never); await engine.initSchema(); close = () => engine.disconnect(); }
      __resetPrivateVisibilityCacheForTests();
      await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ($1, $1, '{"federated": true}'::jsonb) ON CONFLICT (id) DO NOTHING`, [HIDDEN_SOURCE]);
      for (const m of [OWNER, MEMBER, OTHER]) await addMember(engine, m);
      await setOwner(engine, OWNER);
      await bindMemberSource(engine, OTHER, HIDDEN_SOURCE);
      const put = (slug: string, title: string, sourceId: string) => engine.putPage(slug, { type: 'person', title, compiled_truth: `${title} keeps a ledger.`, timeline: '' }, { sourceId });
      await put(ENTITY, 'Zqcard Entity', 'default');
      await put(CAROL_PAGE, 'Zqcard Carol Secret', HIDDEN_SOURCE);
      const link = (from: string, fromSource: string, to: string, toSource: string) =>
        engine.addLink(from, to, '', 'knows', 'manual', undefined, undefined, { fromSourceId: fromSource, toSourceId: toSource });
      await link(ENTITY, 'default', CAROL_PAGE, HIDDEN_SOURCE);
      await link(CAROL_PAGE, HIDDEN_SOURCE, ENTITY, 'default');
      // A transcript (a third-party page every untrusted reader gets quoted) that declares an alias.
      const alias = 'Velomir Zqtrading, also known as ZQVLMR, is up for renewal.';
      await seedPage(engine, { slug: ALIAS_CHAT, input: { type: 'transcript', title: 'Chat: Velomir Zqtrading', compiled_truth: alias, timeline: '' }, chunks: [chunk(0, alias)] });
      // A world fact whose contested counterpart is private.
      await engine.putPage(CONTESTED, { type: 'person', title: 'Zq Contested Example', compiled_truth: 'A person.', timeline: '' } as never);
      await engine.insertFacts([
        { fact: WORLD_FACT, entity_slug: CONTESTED, kind: 'fact', visibility: 'world', source: 'test', notability: 'medium' },
        { fact: PRIVATE_FACT, entity_slug: CONTESTED, kind: 'fact', visibility: 'private', source: 'test', notability: 'medium' },
      ] as never, { source_id: 'default' });
      const idOf = async (text: string) => Number((await engine.executeRaw<{ id: number | string }>(`SELECT id FROM facts WHERE fact = $1`, [text]))[0]!.id);
      ids.world = await idOf(WORLD_FACT);
      ids.priv = await idOf(PRIVATE_FACT);
      await insertProposal(engine, { source_id: 'default', sweep_id: 'sweep-1', pair_index: 0, new_fact_id: ids.world, old_fact_id: ids.priv,
        direction: 'new_supersedes_old', p_supersede: 0.8, threshold: 0.8, proposal_floor: 0.5, model_resolved: 'test-model' } as never);
      // A transcript row for assemble_evidence.
      const chat = 'zqevidencechat said the zqevidenceword plan is on.';
      await seedPage(engine, { slug: EVIDENCE_CHAT, input: { type: 'transcript', title: 'Zq evidence chat', compiled_truth: chat, timeline: '' } });
      await installChunks(engine, EVIDENCE_CHAT, [chunk(0, chat)]);
      ids.chunk = Number((await engine.executeRaw<{ id: number | string }>(
        `SELECT c.id FROM content_chunks c JOIN pages p ON p.id = c.page_id WHERE p.slug = $1`, [EVIDENCE_CHAT]))[0]!.id);
      // A fact on bob's own member page: a source-named memory_recall reads as the source's audience, which has no member page.
      await engine.putPage(READABLE, { type: 'note', title: READABLE, compiled_truth: 'Bob page.', timeline: '', frontmatter: { readable_by: [`member:${MEMBER}`] } } as never);
      await engine.insertFacts([{ fact: 'zqreadablefact zqrecallquery', entity_slug: null, kind: 'fact', visibility: 'world', source: 'test', notability: 'medium',
        source_markdown_slug: READABLE, row_num: 1 }] as never, { source_id: 'default' });
      const minted = await mintLegacyToken(engine, { name: 'r18-cross-token', scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: minted.id }, { member: MEMBER });
      bob = { token: '', clientId: 'r18-cross-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: MEMBER, groups: [] },
        sourceId: 'default', allowedSources: ['default'], hasSourceGrant: true, scopes: ['read'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as unknown as Caller;
    }, 180_000);
    afterAll(async () => { resetGateway(); await close?.(); });

    async function remote(op: string, params: Record<string, unknown>): Promise<string> {
      return asText(await dispatchToolCall(engine, op, { ...params }, { remote: true, transport: 'http', auth: bob, sourceId: 'default', takesHoldersAllowList: ['world'] }) as Out);
    }
    async function local(op: string, params: Record<string, unknown>): Promise<string> {
      return asText(await dispatchToolCall(engine, op, { ...params }, { remote: false, sourceId: 'default' }) as Out);
    }
    async function threeWays<T>(op: string, params: Record<string, unknown>, view: (t: string) => T) {
      return { remote: view(await remote(op, params)), as: view(asText(await asCliCall(engine, MEMBER, op, params))), local: view(await local(op, params)) };
    }

    test('entity card: a --as preview shows no link, inbound edge or backlink of a page in another member\'s personal source', async () => {
      const seen = await threeWays('entity', { name: 'Zqcard Entity' }, t => ({ carol: t.includes(CAROL_PAGE) }));
      expect(seen).toEqual({ remote: { carol: false }, as: { carol: false }, local: { carol: true } });
    });

    test('search other_names: a --as preview is not told an alias only a quoted row declares', async () => {
      const seen = await threeWays('search', { query: 'Velomir Zqtrading renewal' }, t => ({ alias: /ZQVLMR = |"other_names":\[[^\]]*ZQVLMR/.test(t) }));
      expect(seen).toEqual({ remote: { alias: false }, as: { alias: false }, local: { alias: true } });
    });

    test('query facts arm: a --as preview is not named a private fact as a contested counterpart', async () => {
      const seen = await threeWays('query', { query: 'zqcontestquery', token_budget: 2000 }, t => ({ world: t.includes('zqcontestworldclaim'), contested: t.includes(`contested by #${ids.priv}`) }));
      expect(seen).toEqual({ remote: { world: true, contested: false }, as: { world: true, contested: false }, local: { world: true, contested: true } });
    });

    test('assemble_evidence: a --as preview gets a transcript row quoted, as a remote member does', async () => {
      const params = { hits: [{ source_id: 'default', slug: EVIDENCE_CHAT, chunk_id: ids.chunk }] };
      const seen = await threeWays('assemble_evidence', params, t => ({ titleQuoted: /"title":"\[quoted conversation excerpt/.test(t), text: t.includes('zqevidenceword') }));
      expect(seen).toEqual({ remote: { titleQuoted: true, text: true }, as: { titleQuoted: true, text: true }, local: { titleQuoted: false, text: true } });
    });

    test('memory_recall naming a source: a --as preview reads as that source\'s audience, as a remote member does', async () => {
      const seen = await threeWays('memory_recall', { query: 'zqreadablefact zqrecallquery', source_id: 'default' }, t => ({ fact: t.includes('zqreadablefact') }));
      expect(seen).toEqual({ remote: { fact: false }, as: { fact: false }, local: { fact: true } });
    });
  });
}
