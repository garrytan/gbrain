/**
 * Recall's keyless page arm must apply visibility before its rank cut: a top raw candidate that
 * matches only through a hidden citation must not consume a visible slot — the lower-ranked fully
 * visible page refills it — and when the bounded fetch still cuts before the visible set is
 * exhausted, the response carries a degraded stage instead of implying these are all the visible
 * results. Also: delivery aggregates are recounted from the rows actually delivered when the final
 * hidden-citation safety filter redacts or drops one.
 */
import { describe, expect, test } from 'bun:test';
import { recallKeylessKeywordRows } from '../src/core/ops/recall-collapse.ts';
import type { DegradedStageEntry, SearchResult } from '../src/core/types.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';

describe('recall keyless visibility refill (unit)', () => {
  const row = (pageId: number, slug: string): SearchResult => ({
    page_id: pageId, chunk_id: pageId * 10, chunk_index: 0, slug, title: slug, chunk_text: `${slug} body`, score: 1 - pageId / 100,
  }) as unknown as SearchResult;
  const fakeCtx = (batches: SearchResult[][]): { ctx: OperationContext; limits: number[] } => {
    let call = 0;
    const limits: number[] = [];
    const engine = {
      async searchKeyword(_query: string, opts: { limit: number }) {
        limits.push(opts.limit);
        return batches[Math.min(call++, batches.length - 1)];
      },
      async getContentFlagsByPageIds() { return new Map(); },
    };
    return { ctx: { engine, remote: true } as unknown as OperationContext, limits };
  };

  test('a fully visible candidate set never triggers a refill or a stage', async () => {
    const batches = [[row(1, 'a'), row(2, 'b')]];
    const { ctx, limits } = fakeCtx(batches);
    const stages: DegradedStageEntry[] = [];
    const visible = async (rows: SearchResult[]) => rows;
    const out = await recallKeylessKeywordRows(ctx, 'q', 2, false, {}, stages, undefined, visible);
    expect(out.map(r => r.slug)).toEqual(['a', 'b']);
    expect(limits).toEqual([2]);
    expect(stages).toEqual([]);
  });

  test('a top candidate matching only through a hidden citation refills from the wider bounded read', async () => {
    const hiddenOnly = { ...row(1, 'parent'), chunk_text: 'parent cites hidden' };
    const visiblePage = row(2, 'clean');
    const { ctx, limits } = fakeCtx([[hiddenOnly], [hiddenOnly, visiblePage], [hiddenOnly, visiblePage]]);
    const stages: DegradedStageEntry[] = [];
    // The visibility policy: drop the parent, keep the clean page.
    const visible = async (rows: SearchResult[]) => rows.filter(r => r.slug !== 'parent');
    const out = await recallKeylessKeywordRows(ctx, 'q', 1, false, {}, stages, undefined, visible);
    expect(out.map(r => r.slug)).toEqual(['clean']);
    expect(stages).toEqual([]);
    // The refill doubled a bounded fetch; it never exceeded the cap in one step.
    expect(limits[0]).toBe(1);
    expect(limits[1]).toBe(2);
  });

  test('when the rank bound still cuts before the visible set is exhausted, a degraded stage reports it', async () => {
    const limits: number[] = [];
    let call = 0;
    // The engine keeps saturating every bound and the filter keeps dropping everything.
    const saturating = {
      async searchKeyword(_query: string, opts: { limit: number }) {
        limits.push(opts.limit);
        call++;
        return Array.from({ length: opts.limit }, (_, i) => row(i + 1, `p${i}`));
      },
      async getContentFlagsByPageIds() { return new Map(); },
    };
    const stages: DegradedStageEntry[] = [];
    const out = await recallKeylessKeywordRows({ engine: saturating, remote: true } as unknown as OperationContext, 'q', 1, false, {}, stages,
      undefined, async () => []);
    expect(out).toEqual([]);
    expect(stages).toEqual([{ stage: 'keyword_candidates_incomplete', reason: 'candidate_budget' }]);
    // The fetch stayed bounded: never above the search limit cap.
    expect(Math.max(...limits)).toBeLessThanOrEqual(100);
    expect(call).toBeGreaterThan(1);
  });

  test('true exhaustion (a bound the statement cannot fill) reports no stage', async () => {
    const { ctx, limits } = fakeCtx([[row(1, 'parent')]]);
    const stages: DegradedStageEntry[] = [];
    const out = await recallKeylessKeywordRows(ctx, 'q', 5, false, {}, stages, undefined, async () => []);
    expect(out).toEqual([]);
    expect(stages).toEqual([]);
    expect(limits).toEqual([5]);
  });
});

/** Integration: the real read surface, both backends. */
import { beforeAll, afterAll } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';

const OWNER = 'owner-refill', READER = 'reader-refill', UNLISTED = 'unlisted-refill';
const HIDDEN = 'notes/refill-private';
const PARENT = 'people/refill-parent';
const CLEAN = 'notes/refill-clean';
const HIDDEN_WORD = 'canaryrefillhiddenword';
type Auth = { token: string; principal: { kind: 'legacy_token'; id: string }; member: { id: string; groups: string[] }; scopes: string[]; sourceId: string; allowedSources: string[] };
async function recall(engine: BrainEngine, auth: Auth, query: string, limit: number) {
  const out = await dispatchToolCall(engine, 'recall', { query, limit }, { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] } as never);
  const bodyText = out.content[0]?.type === 'text' ? out.content[0].text : '';
  return { error: out.isError === true, text: out.content.map(x => x.text).join('\n'), body: bodyText ? JSON.parse(bodyText) as { results?: Array<{ slug?: string }> } : {} };
}

for (const kind of testBackends()) {
  let engine: BrainEngine; let close: () => Promise<void>; let unlisted: Auth; let owner: Auth;
  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const e = new PGLiteEngine(); await e.connect({ engine: 'pglite' } as never); await e.initSchema(); engine = e; close = () => e.disconnect(); }
    for (const member of [OWNER, READER, UNLISTED]) await addMember(engine, member);
    await setOwner(engine, OWNER); __resetPrivateVisibilityCacheForTests();
    const mint = async (name: string, member: string): Promise<Auth> => {
      const t = await mintLegacyToken(engine, { name, scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: t.id }, { member });
      return { token: t.token, principal: { kind: 'legacy_token', id: t.id }, member: { id: member, groups: [] }, scopes: ['read'], sourceId: 'default', allowedSources: ['default'] };
    };
    owner = await mint('refill-owner', OWNER);
    unlisted = await mint('refill-unlisted', UNLISTED);
    await engine.putPage(HIDDEN, { type: 'note', title: 'Refill hidden', compiled_truth: 'secret refill source', timeline: '', frontmatter: { readable_by: [OWNER, READER] } }, { sourceId: 'default' });
    const parentBody = `- **2026-12-01** | ${HIDDEN} — ${HIDDEN_WORD} ${HIDDEN_WORD}`;
    await engine.putPage(PARENT, { type: 'person', title: 'Refill parent', compiled_truth: parentBody, timeline: '', frontmatter: {} }, { sourceId: 'default' });
    await installFixtureChunks(engine, PARENT, [{ chunk_index: 0, chunk_text: parentBody, chunk_source: 'compiled_truth', token_count: 30 }]);
    const cleanBody = `A plain public note that mentions ${HIDDEN_WORD} openly.`;
    await engine.putPage(CLEAN, { type: 'note', title: 'Refill clean', compiled_truth: cleanBody, timeline: '', frontmatter: {} }, { sourceId: 'default' });
    await installFixtureChunks(engine, CLEAN, [{ chunk_index: 0, chunk_text: cleanBody, chunk_source: 'compiled_truth', token_count: 20 }]);
  }, 180_000);
  afterAll(async () => { await close(); });

  test(`a fully visible reader gets the raw top candidate (${kind})`, async () => {
    const out = await recall(engine, owner, HIDDEN_WORD, 1);
    expect(out.error).toBe(false);
    expect(out.text).toContain('refill-parent');
  }, 180_000);

  test(`limit 1 refills with the lower-ranked visible match after the hidden-citation drop (${kind})`, async () => {
    const out = await recall(engine, unlisted, HIDDEN_WORD, 1);
    expect(out.error).toBe(false);
    const slugs = (out.body.results ?? []).map(r => r.slug ?? '');
    expect(slugs.some(s => s.endsWith('refill-clean'))).toBe(true);
    expect(slugs.some(s => s.endsWith('refill-parent'))).toBe(false);
    expect(out.text).not.toContain(HIDDEN);
  }, 180_000);

  test(`a wider limit keeps the same visible page (no leak either way) (${kind})`, async () => {
    const out = await recall(engine, unlisted, HIDDEN_WORD, 10);
    expect(out.error).toBe(false);
    const slugs = (out.body.results ?? []).map(r => r.slug ?? '');
    expect(slugs.some(s => s.endsWith('refill-clean'))).toBe(true);
    expect(slugs.some(s => s.endsWith('refill-parent'))).toBe(false);
    expect(out.text).not.toContain(HIDDEN);
  }, 180_000);
}
