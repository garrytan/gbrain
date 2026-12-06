/**
 * Cat 40 Hard R0 (DX "Rerank notice"): the `degraded_recall` notice for
 * `rerank_failed` names the reason, the fallback and this session's count of
 * reranker-degraded calls, with a `fix.next` per reason under the agent
 * operator contract; every affected call's `_meta.retrieval` records the same
 * without `fields: "full"`.
 *
 * Low-hanging-fruit item 3: a transient degradation (rerank_failed,
 * embed_timeout, a failed keyword or title arm) shows on every affected call
 * on stdio too; only a configuration-persistent `embed_unavailable` (a
 * keyless brain) shows once per session, keyed by an unrendered
 * `dedupe_key` that never reaches the wire. HTTP stays per call.
 *
 * Drives the REAL dispatch path (dispatchToolCall → search op handler) with
 * hybridSearchCached mocked to report the degradation.
 *
 * Serial: mock.module (isolation guard R2).
 */
import { describe, expect, mock, test } from 'bun:test';
import * as realHybrid from '../src/core/search/hybrid.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { renderNotice, type RenderContext } from '../src/core/agent-output.ts';
import { degradedRecallNotice } from '../src/core/interop-notices.ts';
import { NoticeLedger } from '../src/core/notice-ledger.ts';
import { DEGRADED_REASONS } from '../src/core/types.ts';
import type { RerankFailedReason } from '../src/core/search/rerank.ts';

let nextReason: string | undefined = 'unreachable';
/** When set, the stages the next search reports instead of `rerank_failed: nextReason`. */
let nextDegraded: Array<{ stage: string; reason?: string }> | undefined;

mock.module('../src/core/search/hybrid.ts', () => ({
  ...realHybrid,
  hybridSearchCached: async (_engine: unknown, _query: string, opts: { onMeta?: (m: unknown) => void }) => {
    opts.onMeta?.({
      vector_enabled: true, expansion_applied: false, detail_resolved: null, retrieved_count: 1,
      degraded: nextDegraded ?? (nextReason === undefined ? [] : [{ stage: 'rerank_failed', reason: nextReason }]),
    });
    return [{ page_id: 1, source_id: 'default', slug: 'notes/a', title: 'A', type: 'note', chunk_text: 'a text', score: 1 }];
  },
}));

const { dispatchToolCall } = await import('../src/mcp/dispatch.ts');

const engineStub = {
  getConfig: async () => null,
  executeRaw: async (sql: string) => sql.includes('AS pending') ? [{ pending: false }] : [],
  countKeywordPages: async () => 0,
  // No pages and no saved facts in this fake brain: the typed trust and saved-facts reads find nothing.
  readPageTrustRows: async () => [],
  readRowTrustRows: async () => [],
  matchSavedFacts: async () => [],
  // Alias fan-out reads titles and aliases through typed members; this fake brain has no pages, so each finds nothing.
  findPagesByTitles: async () => [],
  resolveAliases: async () => new Map(),
  resolveCaseSensitiveAliases: async () => [],
  readPageTitle: async () => null,
  readPageAliasRows: async () => [],
  // Readiness and coverage read through typed members: no generation (never cached), nothing pending, no held pages.
  readProjectionReadinessGeneration: async () => null,
  readProjectionReadiness: async () => ({ pending: false }),
  countEmbeddingHeldPages: async () => null,
} as unknown as BrainEngine;

const REASONS: RerankFailedReason[] = ['timeout', 'budget', 'rate_limited', 'unreachable', 'auth', 'provider_error'];
const callable: RenderContext = { transport: 'stdio', isCallable: () => true, preapproved: () => false };

function notice(reason: RerankFailedReason, calls = 1) {
  return degradedRecallNotice([{ stage: 'rerank_failed', reason }], {
    transport: 'stdio', rerankDegradedCalls: calls, retry: { op: 'search', args: { query: 'q', limit: 5 } },
  })!;
}

function noticeBlock(out: { content: Array<{ text: string }> }): string | undefined {
  return out.content.map(c => c.text).find(t => t.startsWith('[gbrain notice degraded_recall'));
}

describe('rerank_failed notice per reason', () => {
  test('every reason is a wire reason code (the redactor keeps it)', () => {
    for (const r of REASONS) expect((DEGRADED_REASONS as readonly string[]).includes(r)).toBe(true);
  });

  test('the why names the reason, the fallback and the session count, and keeps the not-absence rule', () => {
    for (const r of REASONS) {
      const n = notice(r, 3);
      expect(n.code).toBe('degraded_recall');
      expect(n.kind).toBe('degraded');
      expect(n.why).toContain(`rerank_failed: ${r}`);
      expect(n.why).toContain('fallback: fused_order');
      expect(n.why).toContain('reranker-degraded calls this session: 3');
      expect(n.why).toContain('never as "the brain has nothing on this"');
    }
    expect(notice('unreachable').why).toContain('could not be reached');
    expect(notice('timeout').why).toContain('did not answer within its timeout');
    expect(notice('rate_limited').why).toContain('HTTP 429');
  });

  test('timeout and rate_limited: next wait, repeating the same call after the stated delay', () => {
    for (const [r, s] of [['timeout', 5], ['rate_limited', 20]] as const) {
      const fix = renderNotice(notice(r), callable).fix!;
      expect(fix.next).toBe('wait');
      expect(fix.mcp).toEqual({ tool: 'search', arguments: { query: 'q', limit: 5 } });
      expect(fix.why).toContain(`after about ${s} seconds`);
    }
  });

  test('unreachable, provider_error and budget: run doctor, verified by reranker_health', () => {
    for (const r of ['unreachable', 'provider_error', 'budget'] as const) {
      const fix = renderNotice(notice(r), callable).fix!;
      expect(fix.next).toBe('run');
      expect(fix.mcp?.tool).toBe('run_doctor');
      expect(fix.verify?.argv).toEqual(['gbrain', 'doctor', '--only', 'reranker_health', '--json']);
    }
    expect(notice('unreachable').fix!.why).toContain('provider_base_urls');
    expect(notice('budget').fix!.why).toContain("the user's call");
  });

  test('auth: the user replaces the key (credentials), never a key on a command line', () => {
    const n = renderNotice(notice('auth'), callable);
    expect(n.fix!.next).toBe('tell_user_to_run');
    expect(n.fix!.consent).toEqual(['credentials']);
    expect(n.fix!.why).toContain('never on a command line');
    expect(n.user_message).toBeDefined();
  });

  test('a missing or unknown reason reads as provider_error; another stage that needs a fix keeps its fix', () => {
    expect(degradedRecallNotice([{ stage: 'rerank_failed' }], { transport: 'stdio' })!.why).toContain('rerank_failed: provider_error');
    const both = degradedRecallNotice([{ stage: 'expansion_failed', reason: 'timeout' }, { stage: 'rerank_failed', reason: 'timeout' }], { transport: 'stdio', retry: { op: 'search', args: {} } })!;
    expect(both.fix?.argv).toEqual(['gbrain', 'doctor', '--json']);
    expect(both.why).toContain('expansion_failed, rerank_failed: timeout');
  });
});

describe('dispatch: per-call meta and session count', () => {
  test('stdio: the notice rides every affected call with the running count, and every call meta records reason, fallback and count', async () => {
    const noticeLedger = new NoticeLedger();
    nextReason = 'unreachable';
    const opts = { remote: true, transport: 'stdio' as const, sourceId: 'default', noticeLedger };
    const outs = [];
    for (let i = 0; i < 3; i++) outs.push(await dispatchToolCall(engineStub, 'search', { query: 'which account' }, opts));
    const metas = outs.map(o => (o._meta as Record<string, any>).retrieval);
    expect(metas.map(m => m.rerank_degraded)).toEqual([1, 2, 3].map(n => ({ reason: 'unreachable', fallback: 'fused_order', calls_this_session: n })));
    expect(metas.every(m => m.degraded.some((d: { stage: string; reason: string }) => d.stage === 'rerank_failed' && d.reason === 'unreachable'))).toBe(true);
    for (const [i, out] of outs.entries()) {
      expect(noticeBlock(out)).toContain('rerank_failed: unreachable');
      expect(noticeBlock(out)).toContain(`reranker-degraded calls this session: ${i + 1}`);
    }
  });

  test('HTTP: the notice rides every affected call with the session running count; a healthy call adds nothing', async () => {
    const noticeLedger = new NoticeLedger();
    const opts = { remote: true, transport: 'http' as const, sourceId: 'default', noticeLedger, auth: { clientId: 'client-a', scopes: ['read'] }, sessionId: 's1' };
    nextReason = 'timeout';
    const first = await dispatchToolCall(engineStub, 'search', { query: 'which account' }, opts as any);
    nextReason = undefined;
    const healthy = await dispatchToolCall(engineStub, 'search', { query: 'which account' }, opts as any);
    nextReason = 'timeout';
    const second = await dispatchToolCall(engineStub, 'search', { query: 'which account' }, opts as any);
    expect(noticeBlock(first)).toContain('reranker-degraded calls this session: 1');
    expect(noticeBlock(first)).toContain('next: wait');
    expect(noticeBlock(healthy)).toBeUndefined();
    expect((healthy._meta as Record<string, any> | undefined)?.retrieval?.rerank_degraded).toBeUndefined();
    expect(noticeBlock(second)).toContain('reranker-degraded calls this session: 2');
    expect((second._meta as Record<string, any>).retrieval.rerank_degraded).toEqual({ reason: 'timeout', fallback: 'fused_order', calls_this_session: 2 });
    const other = await dispatchToolCall(engineStub, 'search', { query: 'which account' }, { ...opts, sessionId: 's2' } as any);
    expect((other._meta as Record<string, any>).retrieval.rerank_degraded.calls_this_session).toBe(1);
  });
});

describe('degraded_recall dedupe: transient per call, configuration-persistent once per session', () => {
  const stdio = () => ({ remote: true, transport: 'stdio' as const, sourceId: 'default', noticeLedger: new NoticeLedger() });
  const search = (opts: Record<string, unknown>, degraded: Array<{ stage: string; reason?: string }>) => {
    nextDegraded = degraded;
    return dispatchToolCall(engineStub, 'search', { query: 'which account' }, opts as never);
  };
  const KEYLESS = [{ stage: 'embed_unavailable', reason: 'no_provider' }];

  test('stdio: embed_timeout then a rerank failure shows two notices', async () => {
    const opts = stdio();
    try {
      const first = await search(opts, [{ stage: 'embed_timeout', reason: 'timeout' }]);
      const second = await search(opts, [{ stage: 'rerank_failed', reason: 'timeout' }]);
      expect(noticeBlock(first)).toContain('embed_timeout');
      expect(noticeBlock(second)).toContain('rerank_failed: timeout');
    } finally { nextDegraded = undefined; }
  });

  test('stdio: failure, recovery, then the same failure shows the notice both times', async () => {
    const opts = stdio();
    try {
      const failed = await search(opts, [{ stage: 'keyword_arm_failed', reason: 'provider_error' }]);
      const healthy = await search(opts, []);
      const again = await search(opts, [{ stage: 'keyword_arm_failed', reason: 'provider_error' }]);
      expect(noticeBlock(failed)).toContain('keyword_arm_failed');
      expect(noticeBlock(healthy)).toBeUndefined();
      expect(noticeBlock(again)).toContain('keyword_arm_failed');
      const title = await search(opts, [{ stage: 'title_arm_failed', reason: 'timeout' }]);
      expect(noticeBlock(await search(opts, [{ stage: 'title_arm_failed', reason: 'timeout' }]))).toContain('title_arm_failed');
      expect(noticeBlock(title)).toContain('title_arm_failed');
    } finally { nextDegraded = undefined; }
  });

  test('stdio: two keyless searches show one notice; a transient failure on top still shows', async () => {
    const opts = stdio();
    try {
      const first = await search(opts, KEYLESS);
      const second = await search(opts, KEYLESS);
      expect(noticeBlock(first)).toContain('embed_unavailable');
      expect(noticeBlock(second)).toBeUndefined();
      const mixed = await search(opts, [...KEYLESS, { stage: 'rerank_failed', reason: 'timeout' }]);
      expect(noticeBlock(mixed)).toContain('rerank_failed: timeout');
      expect(noticeBlock(await search(opts, KEYLESS))).toBeUndefined();
    } finally { nextDegraded = undefined; }
  });

  test('HTTP stays per call, keyless included', async () => {
    const opts = { remote: true, transport: 'http' as const, sourceId: 'default', noticeLedger: new NoticeLedger(), auth: { clientId: 'client-a', scopes: ['read'] }, sessionId: 's1' };
    try {
      for (let i = 0; i < 2; i++) expect(noticeBlock(await search(opts, KEYLESS))).toContain('embed_unavailable');
      for (let i = 0; i < 2; i++) expect(noticeBlock(await search(opts, [{ stage: 'embed_timeout', reason: 'timeout' }]))).toContain('embed_timeout');
    } finally { nextDegraded = undefined; }
  });

  test('dedupe_key is built from sorted unique stage/reason pairs, only for configuration-persistent stages, and never reaches the wire', async () => {
    expect(degradedRecallNotice([{ stage: 'embed_unavailable', reason: 'no_provider' }, { stage: 'embed_unavailable', reason: 'no_provider' }], { transport: 'stdio' })!.dedupe_key)
      .toBe('embed_unavailable:no_provider');
    expect(degradedRecallNotice([{ stage: 'embed_unavailable', reason: 'no_provider' }, { stage: 'embed_unavailable', reason: 'embedding_disabled' }], { transport: 'stdio' })!.dedupe_key)
      .toBe('embed_unavailable:embedding_disabled|embed_unavailable:no_provider');
    expect(degradedRecallNotice(['keyword_only_no_embedding_provider'], { transport: 'stdio' })!.dedupe_key).toBe('keyword_only_no_embedding_provider:');
    for (const transient of [
      [{ stage: 'embed_unavailable', reason: 'provider_error' }], [{ stage: 'embed_timeout', reason: 'timeout' }], [{ stage: 'rerank_failed', reason: 'auth' }],
      [{ stage: 'keyword_arm_failed', reason: 'timeout' }], [{ stage: 'title_arm_failed' }], [...KEYLESS, { stage: 'rerank_failed', reason: 'timeout' }], ['embed_unavailable'],
    ]) expect(degradedRecallNotice(transient, { transport: 'stdio' })!.dedupe_key, JSON.stringify(transient)).toBeUndefined();
    const opts = stdio();
    try {
      const out = await search(opts, KEYLESS);
      expect(noticeBlock(out)).toBeDefined();
      expect(JSON.stringify(out)).not.toContain('dedupe_key');
      expect(JSON.stringify(out)).not.toContain('embed_unavailable:no_provider');
    } finally { nextDegraded = undefined; }
  });
});
