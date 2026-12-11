/**
 * A page whose chunks changed after their last seal (chunker_version below the safe fence) has chunk text no fence pass
 * has checked, so a remote member's search and chunk reads leave it out (requireSafeChunks) until the next seal. The
 * read ops set `requireSafeChunks: ctx.remote !== false`; a local `--as <member>` preview runs with that flag false, so
 * it passed `requireSafeChunks: false` explicitly, which overrides the fence its `excludePrivate` asks for. The chunk
 * scan search_exact runs returned the unchecked chunk text as a snippet. Where the hidden-citation filter later dropped
 * the text (its chunk read always sets the fence), the read before it had still run on the unchecked chunks:
 * assemble_evidence counted their tokens and blocks into the preview's delivery, and search did not tell the preview
 * that pages are withheld until they are safety-indexed.
 * Under --as the fence now holds where the read runs, as it does for the remote member (R2). Controls: the remote
 * member already gets the fenced answer, the trusted local caller reads the unchecked chunk, and a sealed page
 * reaches every reader.
 */
import { afterEach, expect } from 'bun:test';
import type { AuthInfo } from '../../src/core/ops/contract.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { addMember, bindCredential } from '../../src/core/access/members.ts';
import { mintLegacyToken } from '../../src/core/token-mint.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { LEGACY_EMBEDDING_CONFIG } from '../helpers/legacy-embedding-config.ts';
import { openAsPreview } from '../../src/cli/as-preview.ts';
import { parityArms } from './harness.ts';
import { FIXTURE_OWNER } from './bound-key.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { chunk, seedPage } from './chunk-fixtures.ts';
import { rustServedRequested } from './rust-arm.ts';

const { parityTest } = parityArms(testBackends());
/** The served Rust arm refuses a remote member's assemble_evidence (it is not an owner-IPC remote read): that leg runs in process only. */
const REMOTE = !rustServedRequested();

const MEMBER = 'bob-example';
const EDITED = 'notes/juno-as-edited';
const SEALED = 'notes/juno-as-sealed';
const UNCHECKED = 'zqjunoasunchecked';
const OPEN = 'zqjunoasopen';

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

afterEach(() => resetGateway());

async function seed(engine: BrainEngine): Promise<Caller> {
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
  await addMember(engine, FIXTURE_OWNER);
  await engine.setConfig('access.owner_member', FIXTURE_OWNER);
  await seedPage(engine, { slug: SEALED, input: { type: 'note', title: 'Juno sealed', compiled_truth: `${OPEN} ledger`, timeline: '' }, chunks: [chunk(0, `${OPEN} ledger`)] });
  await seedPage(engine, { slug: EDITED, input: { type: 'note', title: 'Juno edited', compiled_truth: `${OPEN} draft`, timeline: '' }, chunks: [chunk(0, `${OPEN} draft`)] });
  // A chunk write that is not a seal takes the page out of safe-chunk reads (chunk-safe-fence.test.ts).
  await engine.upsertChunks(EDITED, [chunk(0, `${OPEN} draft ${UNCHECKED}`)]);
  await addMember(engine, MEMBER);
  const minted = await mintLegacyToken(engine, { name: 'juno-as-token', scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: MEMBER });
  return { token: '', clientId: 'juno-as-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: MEMBER, groups: [] },
    sourceId: 'default', allowedSources: ['default'], scopes: ['read'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as Caller;
}

type Out = { isError?: boolean; content: Array<{ text: string }> };
const text = (out: Out) => out.content.map(c => c.text).join('\n');

async function call(engine: BrainEngine, tool: string, params: Record<string, unknown>, auth?: Caller): Promise<string> {
  return text(await dispatchToolCall(engine, tool, { ...params }, auth
    ? { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] }
    : { remote: false, sourceId: 'default' }) as Out);
}

/** The operator's local `--as <member>` preview of one read op, composed as src/cli/main.ts composes it. */
async function asCall(engine: BrainEngine, tool: string, params: Record<string, unknown>): Promise<string> {
  const preview = await openAsPreview(engine, MEMBER, tool, true);
  return text(await preview.run(() => dispatchToolCall(engine, tool, { ...params }, preview.context({ remote: false, sourceId: 'default' }) as never)) as Out);
}

const delivery = (t: string) => {
  const out = JSON.parse(t) as { results: Array<{ chunk_text: string }>; delivery: { blocks: number; tokens_delivered: number; fallbacks: string[] }; unresolved: number[] };
  return { text: out.results.some(r => r.chunk_text.includes(UNCHECKED)), blocks: out.delivery.blocks, tokens: out.delivery.tokens_delivered > 0,
    unsealed: out.delivery.fallbacks.includes('unsealed_page'), unresolved: out.unresolved };
};

parityTest('assemble_evidence: a --as preview delivers nothing from an unsealed page and counts none of it, as a remote member does', {
  methods: ['putPage', 'sealChunks', 'upsertChunks', 'getChunks'],
}, async engine => {
  const bob = await seed(engine);
  const [edited] = await engine.getChunks(EDITED, { sourceId: 'default' });
  const params = { hits: [{ source_id: 'default', slug: EDITED, chunk_id: edited.id }], return_unit: 'page' };
  const as = delivery(await asCall(engine, 'assemble_evidence', params));
  const seen = { remote: REMOTE ? delivery(await call(engine, 'assemble_evidence', params, bob)) : as, as, local: delivery(await call(engine, 'assemble_evidence', params)) };
  const fenced = { text: false, blocks: 0, tokens: false, unsealed: false, unresolved: [0] };
  expect(seen).toEqual({ remote: fenced, as: fenced, local: { text: true, blocks: 1, tokens: true, unsealed: true, unresolved: [] } });
  return seen;
});

parityTest('search: a --as preview is told unsealed pages are withheld, as a remote member is; neither reads the unchecked chunk', {
  methods: ['putPage', 'sealChunks', 'upsertChunks', 'searchKeyword'],
}, async engine => {
  const bob = await seed(engine);
  const view = (t: string) => ({ unchecked: t.includes(UNCHECKED), sealed: t.includes(SEALED), pending: t.includes('safe_index_pending') });
  const seen = { remote: view(await call(engine, 'search', { query: OPEN, limit: 10 }, bob)), as: view(await asCall(engine, 'search', { query: OPEN, limit: 10 })),
    local: view(await call(engine, 'search', { query: OPEN, limit: 10 })) };
  const fenced = { unchecked: false, sealed: true, pending: true };
  expect(seen).toEqual({ remote: fenced, as: fenced, local: { unchecked: true, sealed: true, pending: false } });
  return seen;
});

parityTest('search_exact: a --as preview reads no snippet of an unsealed chunk and is told the page is unsealed, as a remote member is', {
  methods: ['putPage', 'sealChunks', 'upsertChunks'],
}, async engine => {
  const bob = await seed(engine);
  const params = { phrase: `${OPEN} draft` };
  const view = (t: string) => {
    const out = JSON.parse(t.slice(0, t.lastIndexOf('}') + 1)) as { matches: Array<{ slug: string }>; unreadable: { by_reason: Record<string, number> } };
    return { unchecked: t.includes(UNCHECKED), matches: out.matches.map(m => m.slug), unsealed: out.unreadable.by_reason.unsealed ?? 0 };
  };
  const seen = { remote: view(await call(engine, 'search_exact', params, bob)), as: view(await asCall(engine, 'search_exact', params)),
    local: view(await call(engine, 'search_exact', params)) };
  const fenced = { unchecked: false, matches: [], unsealed: 1 };
  expect(seen).toEqual({ remote: fenced, as: fenced, local: { unchecked: true, matches: [EDITED], unsealed: 0 } });
  return seen;
});
