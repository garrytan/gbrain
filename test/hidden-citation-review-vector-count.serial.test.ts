/**
 * PR11319 finding 6: a dropped vector-only page never belonged to the strict
 * keyword count. Exercise the real search/query delivery and count paths;
 * Stub hybrid retrieval so no embedding provider is needed; also model a
 * hidden-evidence filter that removes an entirely redacted vector row. At
 * 89080e9 the real non-keyword filter keeps that row with empty text, so this
 * injected drop tests count independence, not a naturally reachable drop.
 * Module-export spies belong in a serial file and are restored per call.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { SearchResult } from '../src/core/types.ts';
import * as hybrid from '../src/core/search/hybrid.ts';
import * as evidence from '../src/core/search/evidence.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';
import { testBackends } from './helpers/test-backends.ts';

const OWNER = 'vector-count-owner';
const READER = 'vector-count-reader';
const SOURCE = 'notes/vector-count-private-source';
const LEXICAL = 'notes/vector-count-lexical';
const VECTOR = 'notes/vector-count-semantic';
const TERM = 'quasar';
const SEMANTIC = 'nebular';
const SECRET = 'vector-count-hidden-detail';
const CITATION = `- **2025-06-18** | ${SOURCE} — ${SEMANTIC} ${SECRET}`;

type Auth = {
  token: string;
  principal: { kind: 'legacy_token'; id: string };
  member: { id: string; groups: string[] };
  scopes: string[];
  sourceId: string;
  allowedSources: string[];
};

for (const backend of testBackends()) describe(`hidden vector-only keyword count (${backend})`, () => {
  let engine: BrainEngine;
  let close: (() => Promise<void>) | undefined;
  let owner: Auth;
  let reader: Auth;
  let candidates: SearchResult[];

  beforeAll(async () => {
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else {
      const pglite = new PGLiteEngine();
      await pglite.connect({ engine: 'pglite' } as never);
      await pglite.initSchema();
      engine = pglite;
      close = () => pglite.disconnect();
    }
    await addMember(engine, OWNER);
    await addMember(engine, READER);
    await setOwner(engine, OWNER);
    __resetPrivateVisibilityCacheForTests();
    const credential = async (member: string): Promise<Auth> => {
      const minted = await mintLegacyToken(engine, { name: member, scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: minted.id }, { member });
      return {
        token: minted.token, principal: { kind: 'legacy_token', id: minted.id },
        member: { id: member, groups: [] }, scopes: ['read'], sourceId: 'default', allowedSources: ['default'],
      };
    };
    owner = await credential(OWNER);
    reader = await credential(READER);
    await engine.putPage(SOURCE, {
      type: 'note', title: 'Restricted source', compiled_truth: 'Restricted source body.', timeline: '',
      frontmatter: { readable_by: [OWNER] },
    }, { sourceId: 'default' });
    await engine.putPage(LEXICAL, {
      type: 'note', title: 'Lexical control', compiled_truth: `Public ${TERM} rollout.`, timeline: '', frontmatter: {},
    }, { sourceId: 'default' });
    await installFixtureChunks(engine, LEXICAL, [
      { chunk_index: 0, chunk_text: `Public ${TERM} rollout.`, chunk_source: 'compiled_truth', token_count: 8 },
    ]);
    await engine.putPage(VECTOR, {
      type: 'note', title: 'Semantic candidate', compiled_truth: CITATION, timeline: '', frontmatter: {},
    }, { sourceId: 'default' });
    await installFixtureChunks(engine, VECTOR, [
      { chunk_index: 0, chunk_text: CITATION, chunk_source: 'compiled_truth', token_count: 25 },
    ]);
    const lexical = await engine.searchKeywordPages(TERM, { sourceId: 'default' }, { limit: 10 });
    const semantic = await engine.searchKeywordPages(SEMANTIC, { sourceId: 'default' }, { limit: 10 });
    expect(lexical.map(row => row.slug)).toEqual([LEXICAL]);
    expect(semantic.map(row => row.slug)).toEqual([VECTOR]);
    candidates = [
      { ...lexical[0]!, score: 1, keyword_hit: true },
      { ...semantic[0]!, score: 0.9, keyword_hit: false },
    ];
  }, 180_000);

  afterAll(async () => { await close?.(); });

  for (const operation of ['search', 'query'] as const) {
    test(`${operation} does not subtract a dropped vector-only page from strict keyword_total`, async () => {
      // The real SQL count's population contains the lexical page, not the
      // semantic candidate, even though hybrid retrieval returns both.
      expect(await engine.countKeywordPages(TERM, { sourceId: 'default' })).toBe(1);
      let retrievalCalls = 0;
      const dropped = new Set<number>();
      const actualFilter = evidence.withoutHiddenCitationHits;
      const filter = spyOn(evidence, 'withoutHiddenCitationHits').mockImplementation(async (ctx, params, rows) => {
        const visible = await actualFilter(ctx, params, rows);
        return visible.filter(row => {
          const remove = row.keyword_hit === false && row.chunk_text === '';
          if (remove) dropped.add(row.page_id);
          return !remove;
        });
      });
      const retrieval = spyOn(hybrid, 'hybridSearchCached').mockImplementation(async (_engine, _query, options) => {
        retrievalCalls++;
        options?.onMeta?.({ vector_enabled: true, detail_resolved: null, expansion_applied: false });
        return candidates.map(row => ({ ...row }));
      });
      const call = async (auth: Auth) => {
        const result = await dispatchToolCall(engine, operation, { query: TERM, limit: 10, expand: false, include_meta: true }, {
          remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'],
        } as never);
        expect(result.isError).not.toBe(true);
        const text = result.content.map(part => part.text).join('\n');
        const rows = JSON.parse(result.content[0]!.text) as Array<{ slug: string }>;
        const meta = (result as { _meta?: Record<string, unknown> })._meta ?? {};
        return { text, rows, retrieval: (meta.retrieval ?? meta) as { keyword_total?: number } };
      };
      try {
        const allowed = await call(owner);
        const denied = await call(reader);
        expect(retrievalCalls).toBe(2);
        expect(allowed.rows.map(row => row.slug).sort()).toEqual([LEXICAL, VECTOR].sort());
        expect(allowed.text).toContain(SECRET);
        expect(allowed.retrieval.keyword_total).toBe(1);
        expect(denied.rows.map(row => row.slug)).toEqual([LEXICAL]);
        expect(denied.text).not.toContain(SECRET);
        expect([...dropped]).toEqual([candidates[1]!.page_id]);
        // Baseline incorrectly returns zero: it subtracts VECTOR from one,
        // although VECTOR never matched TERM in the keyword population.
        expect(denied.retrieval.keyword_total).toBe(1);
      } finally {
        retrieval.mockRestore();
        filter.mockRestore();
      }
    }, 120_000);
  }
});
