/**
 * Every read surface in front of the hidden-citation filter decides who it answers as with one predicate
 * (src/core/access/read-audience.ts, readsAsRemote): a remote caller and a local member preview (`--as`, remote false
 * with applyRemoteReadPolicy) both read through the filter; only the trusted local owner reads the stored bytes.
 *
 * Surfaces pinned here, each red before its gate moved to readsAsRemote:
 *   - search_exact for a phrase only a hidden citation holds (the preview got the parent's match and snippet)
 *   - assemble_evidence's delivered window (the preview got the whole stored chunk)
 *   - recall's delivered page unit (the preview got the expanded page with the citation)
 *   - get_page body:'none' tail digest (the preview got a digest over hidden text, a confirm oracle)
 *   - keyword-mode totals (a hidden-only word counted as a match)
 *   - keyword page one under a limit (the preview filtered after the SQL limit and got an empty page)
 *   - query's CRAG escalation re-run (a hidden-only word graded differently from an absent word), remote and preview
 *
 * PGLite always, Postgres when DATABASE_URL is set.
 */
import { beforeAll, afterAll, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { addMember, bindCredential, memberIdentity } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { operationsByName } from '../src/core/operations.ts';
import { withCallerAccess, __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';

const OWNER = 'owner-example';
const UNLISTED = 'unlisted-example';
const HIDDEN = 'notes/audience-private';
const PARENT = 'people/audience-parent';
const CLEAN = 'notes/audience-clean';
const PUBLIC_WORD = 'canaryaudiencepublic';
const HIDDEN_WORD = 'canaryaudiencehidden';
const ABSENT_WORD = 'canaryaudienceabsent';
// A word only a hidden citation holds, often enough that a raw keyword hit on it scores as a solid match (keyword_exact).
const CRAG_WORD = 'canaryaudiencecrag';
const CRAG_PARENT = 'people/audience-crag-parent';
const CRAG_BODY = `# Crag parent\n\n${PUBLIC_WORD} readable crag prose\n\n- **2026-12-02** | ${HIDDEN} — ${Array(12).fill(CRAG_WORD).join(' ')}`;
const PARENT_BODY = `# Audience parent\n\n${PUBLIC_WORD} readable prose\n\n## Sources\n\n- **2026-12-01** | ${HIDDEN} — ${HIDDEN_WORD} detail`;
const CLEAN_BODY = `# Audience clean\n\n${PUBLIC_WORD} clean prose only`;
// A word whose top raw keyword match is a hidden citation (repeated) and whose only readable match ranks below it.
const RANK_WORD = 'canaryaudiencerank';
const RANK_HIDDEN = 'people/audience-rank-hidden';
const RANK_VISIBLE = 'notes/audience-rank-visible';
const RANK_HIDDEN_BODY = `# Rank hidden\n\nreadable rank prose\n\n- **2026-12-03** | ${HIDDEN} — ${Array(10).fill(RANK_WORD).join(' ')}`;
const RANK_VISIBLE_BODY = `# Rank visible\n\n${RANK_WORD} readable prose`;

type Auth = { token: string; principal: { kind: 'legacy_token'; id: string }; member: { id: string; groups: string[] }; scopes: string[]; sourceId: string; allowedSources: string[] };

for (const kind of testBackends()) {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let unlisted: Auth;
  let parentChunkId: number;

  const quiet = { info() {}, warn() {}, error() {} };
  /** The `--as <member>` read composition (src/cli/main.ts): ctx carries the flag, the caller access carries the identity. */
  const asPreview = async (name: string, params: Record<string, unknown>, meta: Record<string, unknown> = {}): Promise<unknown> => {
    const identity = (await memberIdentity(engine, UNLISTED)).identity;
    const ctx = {
      engine, sourceId: 'default', remote: false, dryRun: false,
      config: { engine: engine.kind, embedding_disabled: true } as never, logger: quiet as never,
      accessIdentity: identity, applyRemoteReadPolicy: true,
      emitResponseMeta: (key: string, value: unknown) => { meta[key] = value; },
    } as unknown as OperationContext;
    return withCallerAccess({
      identity, applyRemoteReadPolicy: true, hidePrivate: true, owner: false, lineage: false,
      ownerReadsRestricted: false, audienceKindMembers: [], labelledOnly: false, privateReadableSources: [],
    }, () => operationsByName[name]!.handler(ctx, params));
  };
  const localOwner = async (name: string, params: Record<string, unknown>): Promise<unknown> => {
    const ctx = {
      engine, sourceId: 'default', remote: false, dryRun: false,
      config: { engine: engine.kind, embedding_disabled: true } as never, logger: quiet as never,
    } as unknown as OperationContext;
    return operationsByName[name]!.handler(ctx, params);
  };
  const remote = async (name: string, params: Record<string, unknown>): Promise<{ error: boolean; text: string }> => {
    const out = await dispatchToolCall(engine, name, params, { remote: true, transport: 'http', auth: unlisted, sourceId: 'default', takesHoldersAllowList: ['world'] } as never);
    return { error: out.isError === true, text: out.content.map(x => x.text).join('\n') };
  };
  const text = (v: unknown): string => JSON.stringify(v);
  /** One answer with the query word replaced, so a hidden-only word and an absent word compare byte for byte. */
  const neutral = (v: string, word: string): string => v.split(word).join('<word>').replace(/"timings":\{"total_ms":[^]*?\}\}/g, '"timings":null').replace(/"[a-z_]*_ms":\d+(\.\d+)?/g, '"ms":0');

  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const e = new PGLiteEngine(); await e.connect({ engine: 'pglite' } as never); await e.initSchema(); engine = e; close = () => e.disconnect(); }
    await addMember(engine, OWNER);
    await addMember(engine, UNLISTED);
    await setOwner(engine, OWNER);
    __resetPrivateVisibilityCacheForTests();
    const t = await mintLegacyToken(engine, { name: 'audience-unlisted', scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
    await bindCredential(engine, { kind: 'token', id: t.id }, { member: UNLISTED });
    unlisted = { token: t.token, principal: { kind: 'legacy_token', id: t.id }, member: { id: UNLISTED, groups: [] }, scopes: ['read'], sourceId: 'default', allowedSources: ['default'] };

    await engine.putPage(HIDDEN, {
      type: 'note', title: 'Audience private source', compiled_truth: 'The source is private.', timeline: '',
      frontmatter: { readable_by: [OWNER] },
    }, { sourceId: 'default' });
    await engine.putPage(PARENT, { type: 'person', title: 'Audience parent', compiled_truth: PARENT_BODY, timeline: '', frontmatter: {} }, { sourceId: 'default' });
    await installFixtureChunks(engine, PARENT, [{ chunk_index: 0, chunk_text: PARENT_BODY, chunk_source: 'compiled_truth', token_count: 30 }]);
    await engine.putPage(CLEAN, { type: 'note', title: 'Audience clean', compiled_truth: CLEAN_BODY, timeline: '', frontmatter: {} }, { sourceId: 'default' });
    await installFixtureChunks(engine, CLEAN, [{ chunk_index: 0, chunk_text: CLEAN_BODY, chunk_source: 'compiled_truth', token_count: 10 }]);
    await engine.putPage(CRAG_PARENT, { type: 'person', title: 'Crag parent', compiled_truth: CRAG_BODY, timeline: '', frontmatter: {} }, { sourceId: 'default' });
    await installFixtureChunks(engine, CRAG_PARENT, [{ chunk_index: 0, chunk_text: CRAG_BODY, chunk_source: 'compiled_truth', token_count: 30 }]);
    await engine.putPage(RANK_HIDDEN, { type: 'person', title: 'Rank hidden', compiled_truth: RANK_HIDDEN_BODY, timeline: '', frontmatter: {} }, { sourceId: 'default' });
    await installFixtureChunks(engine, RANK_HIDDEN, [{ chunk_index: 0, chunk_text: RANK_HIDDEN_BODY, chunk_source: 'compiled_truth', token_count: 30 }]);
    await engine.putPage(RANK_VISIBLE, { type: 'note', title: 'Rank visible', compiled_truth: RANK_VISIBLE_BODY, timeline: '', frontmatter: {} }, { sourceId: 'default' });
    await installFixtureChunks(engine, RANK_VISIBLE, [{ chunk_index: 0, chunk_text: RANK_VISIBLE_BODY, chunk_source: 'compiled_truth', token_count: 10 }]);
    const [row] = await engine.executeRaw<{ id: unknown }>(
      `SELECT c.id FROM content_chunks c JOIN pages p ON p.id = c.page_id WHERE p.slug = $1 AND p.source_id = 'default' ORDER BY c.chunk_index LIMIT 1`, [PARENT]);
    parentChunkId = Number(row!.id);
  }, 180_000);
  afterAll(async () => { await engine.setConfig('search.crag_escalation', 'false').catch(() => {}); await close(); });

  test(`member preview search_exact for a hidden-only phrase finds nothing, as a remote caller does (${kind})`, async () => {
    const owner = text(await localOwner('search_exact', { phrase: HIDDEN_WORD }));
    expect(owner).toContain(PARENT);
    const preview = text(await asPreview('search_exact', { phrase: HIDDEN_WORD }));
    expect(preview).not.toContain(PARENT);
    expect(preview).not.toContain(`${HIDDEN_WORD} detail`);
    const viaRemote = await remote('search_exact', { phrase: HIDDEN_WORD });
    expect(viaRemote.text).not.toContain(PARENT);
    // A readable phrase on the same page still answers the preview.
    expect(text(await asPreview('search_exact', { phrase: PUBLIC_WORD }))).toContain(PARENT);
  }, 180_000);

  test(`member preview assemble_evidence never delivers hidden citation text (${kind})`, async () => {
    const params = { hits: [{ source_id: 'default', slug: PARENT, chunk_id: parentChunkId }], return_unit: 'page' };
    expect(text(await localOwner('assemble_evidence', params))).toContain(HIDDEN_WORD);
    const preview = text(await asPreview('assemble_evidence', params));
    expect(preview).not.toContain(HIDDEN_WORD);
  }, 180_000);

  test(`member preview recall page unit never delivers hidden citation text (${kind})`, async () => {
    const params = { query: PUBLIC_WORD, return_unit: 'page' };
    expect(text(await localOwner('recall', params))).toContain(HIDDEN_WORD);
    const preview = text(await asPreview('recall', params));
    expect(preview).toContain(PARENT);
    expect(preview).not.toContain(HIDDEN_WORD);
  }, 180_000);

  test(`member preview body:'none' withholds a tail digest over hidden text, as a remote caller does (${kind})`, async () => {
    const preview = await asPreview('get_page', { slug: PARENT, body: 'none' }) as { size?: Record<string, unknown> };
    const viaRemote = await remote('get_page', { slug: PARENT, body: 'none' });
    expect(viaRemote.error).toBe(false);
    expect(viaRemote.text).not.toContain('tail_sha256');
    expect(preview.size?.tail_sha256).toBeUndefined();
    // A page with nothing hidden keeps its digest for the preview.
    const clean = await asPreview('get_page', { slug: CLEAN, body: 'none' }) as { size?: Record<string, unknown> };
    expect(typeof clean.size?.tail_sha256).toBe('string');
    const owner = await localOwner('get_page', { slug: PARENT, body: 'none' }) as { size?: Record<string, unknown> };
    expect(typeof owner.size?.tail_sha256).toBe('string');
  }, 180_000);

  for (const [mode, extra] of [['keyword mode', { match: 'keyword' }], ['hybrid', {}]] as const) {
    test(`member preview ${mode} search answers a hidden-only word as an absent word, totals included (${kind})`, async () => {
      const answer = async (word: string) => {
        const meta: Record<string, unknown> = {};
        const out = await asPreview('search', { query: word, limit: 10, ...extra }, meta);
        return neutral(text({ out, meta }), word);
      };
      const owner = text(await localOwner('search', { query: HIDDEN_WORD, limit: 10, ...extra }));
      expect(owner).toContain(PARENT);
      const hidden = await answer(HIDDEN_WORD);
      expect(hidden).toMatch(/"(keyword_)?total":0/);
      expect(hidden).toBe(await answer(ABSENT_WORD));
    }, 180_000);
  }

  test(`member preview keyword page one holds the readable match when the top raw match is hidden-only (${kind})`, async () => {
    // The owner's raw order puts the hidden-only page first, so a filter that runs after the SQL limit leaves page one empty.
    const owner = await localOwner('search', { query: RANK_WORD, limit: 1, match: 'keyword' }) as Array<{ slug: string }>;
    expect(owner.map(r => r.slug)).toEqual([RANK_HIDDEN]);
    const preview = await asPreview('search', { query: RANK_WORD, limit: 1, match: 'keyword' }) as Array<{ slug: string }>;
    expect(preview.map(r => r.slug)).toEqual([RANK_VISIBLE]);
    const viaRemote = await remote('search', { query: RANK_WORD, limit: 1, match: 'keyword' });
    expect(viaRemote.text).toContain(RANK_VISIBLE);
    expect(viaRemote.text).not.toContain(RANK_HIDDEN);
  }, 180_000);

  test(`query's CRAG escalation grades a hidden-only word as an absent word, remote and member preview (${kind})`, async () => {
    await engine.setConfig('search.crag_escalation', 'true');
    // A source boost on the page's folder lifts its raw keyword score over the solid-match floor (keyword_exact, moderate).
    const boost = process.env.GBRAIN_SOURCE_BOOST;
    process.env.GBRAIN_SOURCE_BOOST = 'people/audience-crag:3';
    try {
      // The owner's keyword hit on the hidden word is a solid match (moderate): a re-run that reads the raw text grades it so too.
      const ownerMeta: Record<string, unknown> = {};
      const ownerCtx = { engine, sourceId: 'default', remote: false, dryRun: false, logger: quiet, config: { engine: engine.kind, embedding_disabled: true },
        emitResponseMeta: (key: string, value: unknown) => { ownerMeta[key] = value; } } as unknown as OperationContext;
      expect(text(await operationsByName.query!.handler(ownerCtx, { query: CRAG_WORD, limit: 10 }))).toContain(CRAG_PARENT);
      expect((ownerMeta.retrieval as { crag?: { confidence?: string } }).crag?.confidence).toBe('moderate');
      const previewAnswer = async (word: string) => {
        const meta: Record<string, unknown> = {};
        const out = await asPreview('query', { query: word, limit: 10 }, meta);
        return neutral(text({ out, crag: (meta.retrieval as { crag?: unknown } | undefined)?.crag ?? null }), word);
      };
      const remoteAnswer = async (word: string) => neutral((await remote('query', { query: word, limit: 10 })).text, word);
      const hiddenPreview = await previewAnswer(CRAG_WORD);
      expect(hiddenPreview).toContain('"escalated":true');
      expect(hiddenPreview).not.toContain(CRAG_PARENT);
      expect(hiddenPreview).toBe(await previewAnswer(ABSENT_WORD));
      const hiddenRemote = await remoteAnswer(CRAG_WORD);
      expect(hiddenRemote).not.toContain(CRAG_PARENT);
      expect(hiddenRemote).toBe(await remoteAnswer(ABSENT_WORD));
    } finally {
      if (boost === undefined) delete process.env.GBRAIN_SOURCE_BOOST; else process.env.GBRAIN_SOURCE_BOOST = boost;
      await engine.setConfig('search.crag_escalation', 'false');
    }
  }, 180_000);

  test(`recall's hybrid page arm answers a hidden-only word as an absent word, remote and member preview (${kind})`, async () => {
    // A relational chain question routes keyless recall through the hybrid page arm (facts.ts recallPageRows).
    await engine.setConfig('search.relational_planner', 'true');
    const boost = process.env.GBRAIN_SOURCE_BOOST;
    process.env.GBRAIN_SOURCE_BOOST = 'people/audience-crag:3';
    try {
      const question = (word: string) => `Who founded the companies that ${word} invested in?`;
      const previewAnswer = async (word: string) => {
        const meta: Record<string, unknown> = {};
        const out = await asPreview('recall', { query: question(word), limit: 1 }, meta);
        return neutral(text({ out, meta }), word);
      };
      const remoteAnswer = async (word: string) => neutral((await remote('recall', { query: question(word), limit: 1 })).text, word);
      const hiddenPreview = await previewAnswer(CRAG_WORD);
      expect(hiddenPreview).not.toContain(CRAG_PARENT);
      expect(hiddenPreview).toBe(await previewAnswer(ABSENT_WORD));
      const hiddenRemote = await remoteAnswer(CRAG_WORD);
      expect(hiddenRemote).not.toContain(CRAG_PARENT);
      expect(hiddenRemote).toBe(await remoteAnswer(ABSENT_WORD));
    } finally {
      if (boost === undefined) delete process.env.GBRAIN_SOURCE_BOOST; else process.env.GBRAIN_SOURCE_BOOST = boost;
      await engine.setConfig('search.relational_planner', 'false');
    }
  }, 180_000);
}
