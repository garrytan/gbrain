/** Keyless recall must not disclose hidden-only keyword membership through a parent slug/title. */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import type { SearchResult } from '../src/core/types.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import * as gateway from '../src/core/ai/gateway.ts';
import * as hybrid from '../src/core/search/hybrid.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { flushAccessReadLog } from '../src/core/access/read-log.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';
import { testBackends } from './helpers/test-backends.ts';

const OWNER = 'recall-owner', READER = 'recall-reader';
const SOURCE = 'notes/recall-private-source', PARENT = 'notes/recall-public-parent';
const HIDDEN = 'hiddenrecallneedle', PUBLIC = 'publicrecallneedle', ABSENT = 'absentrecallneedle';
const CITATION = `- **2026-12-01** | ${SOURCE} — ${HIDDEN}`;
type Auth = {
  token: string; principal: { kind: 'legacy_token'; id: string }; member: { id: string; groups: string[] };
  scopes: string[]; sourceId: string; allowedSources: string[];
};
type Recall = { results: Array<{ slug: string; title: string; chunk: string }>; search_degraded?: string };

for (const backend of testBackends()) describe(`keyless recall citation membership (${backend})`, () => {
  let engine: BrainEngine;
  let close: (() => Promise<void>) | undefined;
  let owner: Auth, reader: Auth;
  let hiddenHit: SearchResult;

  beforeAll(async () => {
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else {
      const lite = new PGLiteEngine(); await lite.connect({}); await lite.initSchema();
      engine = lite; close = () => lite.disconnect();
    }
    await addMember(engine, OWNER); await addMember(engine, READER); await setOwner(engine, OWNER);
    __resetPrivateVisibilityCacheForTests();
    await engine.setConfig('embedding_disabled', 'true');
    const credential = async (member: string): Promise<Auth> => {
      const t = await mintLegacyToken(engine, { name: member, scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: t.id }, { member });
      return { token: t.token, principal: { kind: 'legacy_token', id: t.id }, member: { id: member, groups: [] },
        scopes: ['read'], sourceId: 'default', allowedSources: ['default'] };
    };
    owner = await credential(OWNER); reader = await credential(READER);
    await engine.putPage(SOURCE, { type: 'note', title: 'Restricted source', compiled_truth: 'Restricted origin.',
      timeline: '', frontmatter: { readable_by: [OWNER] } }, { sourceId: 'default' });
    const body = `${PUBLIC} public control.\n\n${CITATION}`;
    await engine.putPage(PARENT, { type: 'note', title: 'Public parent', compiled_truth: body, timeline: '', frontmatter: {} }, { sourceId: 'default' });
    await installFixtureChunks(engine, PARENT, [
      { chunk_index: 0, chunk_text: body, chunk_source: 'compiled_truth', token_count: 30 },
    ]);
    const hits = await engine.searchKeyword(HIDDEN, { sourceId: 'default' });
    expect(hits.map(row => row.slug)).toEqual([PARENT]);
    hiddenHit = hits[0]!;
  }, 180_000);
  afterAll(async () => { await flushAccessReadLog(); await close?.(); });

  const recall = async (auth: Auth, query: string): Promise<Recall> => {
    const out = await dispatchToolCall(engine, 'recall', { query, limit: 10 }, {
      remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'],
    } as never);
    expect(out.isError).not.toBe(true);
    return JSON.parse(out.content[0]!.text) as Recall;
  };

  test('hidden-only keyword matches disclose neither parent slug nor title', async () => {
    const allowed = await recall(owner, HIDDEN);
    const control = await recall(reader, PUBLIC);
    const hidden = await recall(reader, HIDDEN);
    const absent = await recall(reader, ABSENT);
    expect(allowed.search_degraded).toBeDefined();
    expect(allowed.results.map(row => row.slug)).toEqual([PARENT]);
    expect(allowed.results[0]!.chunk).toContain(HIDDEN);
    expect(control.results.map(row => row.slug)).toEqual([PARENT]);
    expect(control.results[0]!.chunk).toContain(PUBLIC);
    expect(JSON.stringify(hidden.results)).not.toContain(HIDDEN);
    expect(hidden.results).toEqual(absent.results);
  }, 120_000);

  test('compiled exclusions and relaxed fallback preserve readable keyword matches', async () => {
    const strict = await recall(reader, `${PUBLIC} -${ABSENT}`);
    const relaxed = await recall(reader, `${PUBLIC} ${ABSENT} -excludedrecallneedle`);
    expect(strict.results.map(row => row.slug)).toEqual([PARENT]);
    expect(relaxed.results.map(row => row.slug)).toEqual([PARENT]);
    expect(relaxed.results[0]!.chunk).toContain(PUBLIC);
    expect(relaxed.results[0]!.chunk).not.toContain(HIDDEN);
  }, 120_000);

  test('hybrid semantic rows remain present when their citation text is hidden', async () => {
    await engine.setConfig('embedding_disabled', 'false');
    const available = spyOn(gateway, 'isAvailable').mockReturnValue(true);
    let searched = 0;
    const retrieval = spyOn(hybrid, 'hybridSearchCached').mockImplementation(async () => {
      searched++; return [{ ...hiddenHit, keyword_hit: false }];
    });
    try {
      const result = await recall(reader, ABSENT);
      expect(searched).toBe(1);
      expect(result.search_degraded).toBeUndefined();
      expect(result.results.map(row => row.slug)).toEqual([PARENT]);
      expect(result.results[0]!.chunk).not.toContain(HIDDEN);
    } finally {
      retrieval.mockRestore(); available.mockRestore();
      await engine.setConfig('embedding_disabled', 'true');
    }
  }, 120_000);

  for (const operation of ['search', 'query'] as const) {
    test(`${operation} keyless lexical membership hides hidden-only matches`, async () => {
      const call = async (auth: Auth, query: string) => {
        const out = await dispatchToolCall(engine, operation, { query, limit: 10, expand: false }, {
          remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'],
        } as never);
        expect(out.isError).not.toBe(true);
        return JSON.parse(out.content[0]!.text) as Array<{ slug: string; chunk_text: string }>;
      };
      const allowed = await call(owner, HIDDEN);
      const control = await call(reader, PUBLIC);
      const denied = await call(reader, HIDDEN);
      expect(allowed.map(row => row.slug)).toEqual([PARENT]);
      expect(allowed[0]!.chunk_text).toContain(HIDDEN);
      expect(control.map(row => row.slug)).toEqual([PARENT]);
      expect(control[0]!.chunk_text).toContain(PUBLIC);
      expect(denied).toEqual([]);
    }, 120_000);

    test(`${operation} preserves relational rows even with keyword_hit and vector disabled`, async () => {
      let searched = 0;
      const retrieval = spyOn(hybrid, 'hybridSearchCached').mockImplementation(async (_engine, _query, opts) => {
        searched++;
        opts?.onMeta?.({ vector_enabled: false, detail_resolved: null, expansion_applied: false });
        return [{ ...hiddenHit, keyword_hit: true, relational_seed: 'people/example', relational_via_link_types: ['knows'] }];
      });
      try {
        const out = await dispatchToolCall(engine, operation, { query: ABSENT, limit: 10, expand: false }, {
          remote: true, transport: 'http', auth: reader, sourceId: 'default', takesHoldersAllowList: ['world'],
        } as never);
        expect(out.isError).not.toBe(true);
        expect(searched).toBe(1);
        const rows = JSON.parse(out.content[0]!.text) as Array<{ slug: string; chunk_text: string }>;
        expect(rows.map(row => row.slug)).toEqual([PARENT]);
        expect(rows[0]!.chunk_text).not.toContain(HIDDEN);
      } finally { retrieval.mockRestore(); }
    }, 120_000);

    test(`${operation} preserves actual vectors, readable titles and relaxed lexical witnesses`, async () => {
      let vector = true;
      const retrieval = spyOn(hybrid, 'hybridSearchCached').mockImplementation(async (_engine, _query, opts) => {
        opts?.onMeta?.({ vector_enabled: vector, detail_resolved: null, expansion_applied: false });
        return [{ ...hiddenHit, keyword_hit: true, ...(vector ? { cosine: 0.9 } : { keyword_relaxed: true }) }];
      });
      const call = async (query: string) => {
        const out = await dispatchToolCall(engine, operation, { query, limit: 10, expand: false }, {
          remote: true, transport: 'http', auth: reader, sourceId: 'default', takesHoldersAllowList: ['world'],
        } as never);
        expect(out.isError).not.toBe(true);
        return JSON.parse(out.content[0]!.text) as Array<{ slug: string }>;
      };
      try {
        expect((await call(ABSENT)).map(row => row.slug)).toEqual([PARENT]);
        vector = false;
        expect((await call(`${PUBLIC} ${ABSENT}`)).map(row => row.slug)).toEqual([PARENT]);
        expect((await call('Public parent')).map(row => row.slug)).toEqual([PARENT]);
      } finally { retrieval.mockRestore(); }
    }, 120_000);
  }

  test('configured keyword-only search hides hidden-only matches', async () => {
    await engine.setConfig('search.mcp_keyword_only', 'true');
    try {
      const out = await dispatchToolCall(engine, 'search', { query: HIDDEN, limit: 10 }, {
        remote: true, transport: 'http', auth: reader, sourceId: 'default', takesHoldersAllowList: ['world'],
      } as never);
      expect(out.isError).not.toBe(true);
      expect(JSON.parse(out.content[0]!.text)).toEqual([]);
    } finally { await engine.unsetConfig('search.mcp_keyword_only'); }
  }, 120_000);
});
