/**
 * explain_target on a page the reader gets back. The page holds two chunks: a public one the semantic arm returns, and a
 * dated bullet `- **DATE** | <slug> — text` whose cited page the reader may not read. When the query word is only in that
 * bullet, the keyword arm held the page before the hidden-citation filter ran, so the trace named the keyword arm where an
 * absent word names only the semantic arm. When the limit cut the bullet's chunk before that filter, the trace also kept
 * every rank. A remote member and a local operator's `--as <member>` preview read the same trace for a hidden word as for
 * an absent word. The trusted local caller keeps the keyword arm.
 */
import { afterEach, expect } from 'bun:test';
import type { AuthInfo, OperationContext } from '../../src/core/ops/contract.ts';
import { operations } from '../../src/core/operations.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { addMember, bindCredential } from '../../src/core/access/members.ts';
import { mintLegacyToken } from '../../src/core/token-mint.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { NoticeLedger } from '../../src/core/notice-ledger.ts';
import { configureGateway, resetGateway, __setEmbedTransportForTests } from '../../src/core/ai/gateway.ts';
import { openAsPreview } from '../../src/cli/as-preview.ts';
import { parityArms, basisEmbedding } from './harness.ts';
import { FIXTURE_OWNER } from './bound-key.ts';
import { seedPage, chunk } from './chunk-fixtures.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const ALICE = 'alice-example';
const HIDDEN = 'meetings/vela-trace-private';
const PUBLIC = 'notes/vela-trace-public';
const TARGET = 'notes/vela-trace-target';
const CONTROL = 'notes/vela-trace-control';
const SHARED = 'zqvelatraceshared';
const AXIS = 7;

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

afterEach(() => {
  __setEmbedTransportForTests(null);
  resetGateway();
});

async function member(engine: BrainEngine): Promise<Caller> {
  await addMember(engine, ALICE);
  const minted = await mintLegacyToken(engine, { name: 'vela-trace-token', scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: ALICE });
  return { token: '', clientId: 'vela-trace-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: ALICE, groups: [] },
    sourceId: 'default', allowedSources: ['default'], scopes: ['read'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as Caller;
}

/**
 * HIDDEN (private page); PUBLIC (the shared word, so the keyword arm is never empty); TARGET (a public chunk on the query's
 * vector axis, and a chunk whose only copy of the shared word is in a hidden bullet); CONTROL (the same shape, its hidden
 * bullet holds another word).
 */
async function seed(engine: BrainEngine): Promise<Caller> {
  configureGateway({ embedding_model: 'openai:text-embedding-3-small', embedding_dimensions: 1536, env: { OPENAI_API_KEY: 'sk-test' } });
  __setEmbedTransportForTests((async (opts: { values: string[] }) => ({ embeddings: opts.values.map(() => Array.from(basisEmbedding(AXIS))) })) as never);
  const frontmatter = { readable_by: [ALICE, FIXTURE_OWNER] };
  await engine.putPage(HIDDEN, { type: 'meeting', title: 'Vela trace private', compiled_truth: 'Private.', timeline: '',
    frontmatter: { visibility: 'private', readable_by: [FIXTURE_OWNER] } } as never);
  const two = async (slug: string, title: string, word: string, axis: number) => {
    const open = 'Plain notes on the ledger, kept for the team.';
    const bullet = `- **2025-06-18** | ${HIDDEN} — ${word} remark`;
    await seedPage(engine, { slug, input: { type: 'note', title, compiled_truth: `${open}\n\n${bullet}`, timeline: '', frontmatter } as never,
      chunks: [chunk(0, open, { embedding: basisEmbedding(AXIS) }), chunk(1, bullet, { embedding: basisEmbedding(axis) })] });
  };
  await seedPage(engine, { slug: PUBLIC, input: { type: 'note', title: 'Vela trace public', compiled_truth: `${SHARED} ${SHARED} public line.`, timeline: '', frontmatter } as never,
    chunks: [chunk(0, `${SHARED} ${SHARED} public line.`, { embedding: basisEmbedding(300) })] });
  await two(TARGET, 'Vela trace target', SHARED, 400);
  await two(CONTROL, 'Vela trace control', 'zqvelatraceother', 401);
  return member(engine);
}

const opOf = (tool: string) => operations.find(o => o.name === tool)!;

/** The explain_target state, arms and stages one call returns, as the trusted local caller (no auth), a remote member or a `--as` preview. */
async function traceOf(engine: BrainEngine, tool: string, params: Record<string, unknown>, who: Caller | 'as' | undefined): Promise<string> {
  let retrieval: Record<string, unknown> | null = null;
  if (who === 'as') {
    const preview = await openAsPreview(engine, ALICE, tool, true);
    const p = { ...params };
    const base = { engine, config: {}, remote: false, dryRun: false, sourceId: 'default', logger: { info() {}, warn() {}, error() {} },
      emitResponseMeta: (key: string, value: unknown) => { if (key === 'retrieval') retrieval = value as Record<string, unknown>; }, emitNotice: () => {} } as unknown as OperationContext;
    await preview.run(async () => opOf(tool).handler(preview.context(base, p), p));
  } else {
    const out = await dispatchToolCall(engine, tool, { ...params, include_meta: true }, who
      ? { remote: true, transport: 'http', auth: who, sourceId: 'default', takesHoldersAllowList: ['world'], noticeLedger: new NoticeLedger() }
      : { remote: false, sourceId: 'default', noticeLedger: new NoticeLedger() });
    retrieval = ((out as { _meta?: { retrieval?: Record<string, unknown> } })._meta?.retrieval) ?? null;
  }
  // Both pages come back; each reads its own place in the one result list (rank, why), so the trace compares without it.
  const { state, code, arms, stages } = (retrieval?.explain_target ?? {}) as Record<string, unknown>;
  return JSON.stringify({ state, code, arms, stages });
}

const CALLS = ['search', 'query'] as const;
const WHO: Array<['remote member' | 'as preview', (alice: Caller) => Caller | 'as']> = [['remote member', alice => alice], ['as preview', () => 'as']];
const keywordArm = (trace: string) => /"arm":"keyword"/.test(trace);

parityTest('explain_target on a returned page whose keyword match is only a hidden bullet reads as an absent word to a remote member and an --as preview', {
  methods: ['putPage', 'sealChunks'],
}, async engine => {
  const alice = await seed(engine);
  const out: Record<string, string> = {};
  const differs: string[] = [];
  for (const tool of CALLS) {
    for (const [who, pick] of WHO) {
      const hidden = await traceOf(engine, tool, { query: SHARED, limit: 10, explain_target: TARGET }, pick(alice));
      const absent = await traceOf(engine, tool, { query: SHARED, limit: 10, explain_target: CONTROL }, pick(alice));
      if (hidden !== absent || keywordArm(hidden)) differs.push(`${tool} ${who}\n--- hidden\n${hidden}\n--- absent\n${absent}`);
      out[`${tool} ${who}`] = hidden;
      // Limit 1: the page comes back on its public chunk, and its hidden-bullet chunk is cut before the filter sees it.
      const first = await traceOf(engine, tool, { query: SHARED, limit: 1, explain_target: TARGET }, pick(alice));
      if (keywordArm(first) || /"rank"/.test(first)) differs.push(`${tool} ${who} limit 1\n${first}`);
    }
  }
  expect(differs).toEqual([]);
  return out;
});

parityTest('explain_target keeps the keyword arm of a returned page for the trusted local caller', {
  methods: ['putPage', 'sealChunks'],
}, async engine => {
  await seed(engine);
  const out: Record<string, boolean> = {};
  for (const tool of CALLS) {
    out[`${tool} hidden`] = keywordArm(await traceOf(engine, tool, { query: SHARED, limit: 10, explain_target: TARGET }, undefined));
    out[`${tool} absent`] = keywordArm(await traceOf(engine, tool, { query: SHARED, limit: 10, explain_target: CONTROL }, undefined));
  }
  expect(out).toEqual({ 'search hidden': true, 'search absent': false, 'query hidden': true, 'query absent': false });
  return out;
});
