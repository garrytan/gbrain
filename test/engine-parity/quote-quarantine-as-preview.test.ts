/**
 * A remote member's page reads quote a third-party page (a transcript, or text below the owner's trust tier) as source
 * material with its tool-call blocks summarized, and give no body for a quarantined page. Those reads decided on the
 * caller's `remote` flag; a local `--as <member>` preview runs with that flag false, so it read the raw transcript, the
 * raw tags, chunks and exact-search snippets, the quarantined body and the quarantined page's entity card that the
 * member's own key never gets. Under --as these reads now answer as they do for the remote member. Controls on every
 * row: the remote member already gets the quoted or omitted form; the trusted local caller still reads the raw text.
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
import { chunk, installChunks, seedPage } from './chunk-fixtures.ts';

const { parityTest } = parityArms(testBackends());

const MEMBER = 'bob-example';
const CHAT = 'transcripts/quote-as-chat';
const QUAR = 'notes/quote-as-quarantined';
const FILED = 'notes/quote-as-filed';
const FILE_URI = 'file:///srv/zqquoteasfilepath/notes.md';
const LEDGER = 'zqquoteasledger';
const TOOL_ARG = 'zqquoteastoolarg';
const TAG = 'zqquoteastag';
const QUAR_BODY = 'zqquoteasquarbody';
const MARKER = 'quoted conversation excerpt';

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

afterEach(() => resetGateway());

async function seed(engine: BrainEngine): Promise<Caller> {
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
  await addMember(engine, FIXTURE_OWNER);
  await engine.setConfig('access.owner_member', FIXTURE_OWNER);
  const chat = `zqquoteaschat said ${LEDGER} words. {"type":"tool_use","name":"bash","input":{"cmd":"${TOOL_ARG}"}}`;
  await seedPage(engine, { slug: CHAT, input: { type: 'transcript', title: 'Quote as chat', compiled_truth: chat, timeline: '' } });
  await engine.addTag(CHAT, TAG);
  await installChunks(engine, CHAT, [chunk(0, chat)]);
  await engine.putPage(QUAR, { type: 'note', title: 'Quote as quarantined', compiled_truth: `${QUAR_BODY} text`, timeline: '',
    frontmatter: { quarantine: { reason: 'junk_pattern', detail: 'cloudflare_ray_id', assessed_at: '2026-01-01T00:00:00Z' } } } as never);
  await engine.putPage(FILED, { type: 'note', title: 'Quote as filed', compiled_truth: 'Filed from the brain host.', timeline: '', source_uri: FILE_URI } as never);
  await addMember(engine, MEMBER);
  const minted = await mintLegacyToken(engine, { name: 'quote-as-token', scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: MEMBER });
  return { token: '', clientId: 'quote-as-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: MEMBER, groups: [] },
    sourceId: 'default', allowedSources: ['default'], scopes: ['read'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as Caller;
}

type Out = { isError?: boolean; content: Array<{ text: string }> };
const text = (out: Out): string => out.content.map(c => c.text).join('\n');

async function call(engine: BrainEngine, op: string, params: Record<string, unknown>, auth?: Caller): Promise<string> {
  return text(await dispatchToolCall(engine, op, params, auth
    ? { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] }
    : { remote: false, sourceId: 'default' }) as Out);
}

/** The operator's local `--as <member>` preview of `op`, composed as src/cli/main.ts composes it. */
async function asCall(engine: BrainEngine, op: string, params: Record<string, unknown>): Promise<string> {
  const preview = await openAsPreview(engine, MEMBER, op, true);
  return text(await preview.run(() => dispatchToolCall(engine, op, { ...params }, preview.context({ remote: false, sourceId: 'default' }) as never)) as Out);
}

const quoted = (t: string) => ({ quoted: t.includes(MARKER), toolArg: t.includes(TOOL_ARG) });
const withBody = (t: string) => ({ body: t.includes(QUAR_BODY) });

async function threeWays<T>(engine: BrainEngine, op: string, params: Record<string, unknown>, see: (t: string) => T) {
  const bob = await seed(engine);
  return { remote: see(await call(engine, op, params, bob)), as: see(await asCall(engine, op, params)), local: see(await call(engine, op, params)) };
}

const QUOTED = { quoted: true, toolArg: false };
const RAW = { quoted: false, toolArg: true };

parityTest('get_page: a --as preview gets a transcript quoted with its tool calls summarized, as a remote member does', { methods: ['putPage', 'addTag', 'sealChunks'] }, async engine => {
  const seen = await threeWays(engine, 'get_page', { slug: CHAT }, quoted);
  expect(seen).toEqual({ remote: QUOTED, as: QUOTED, local: RAW });
  return seen;
});

parityTest('get_page of a quarantined page: a --as preview gets no body, as a remote member does', { methods: ['putPage'] }, async engine => {
  const seen = await threeWays(engine, 'get_page', { slug: QUAR, include_content: true }, withBody);
  expect(seen).toEqual({ remote: { body: false }, as: { body: false }, local: { body: true } });
  return seen;
});

parityTest('fetch of a quarantined page: a --as preview gets no body, as a remote member does', { methods: ['putPage'] }, async engine => {
  const seen = await threeWays(engine, 'fetch', { id: QUAR }, withBody);
  expect(seen).toEqual({ remote: { body: false }, as: { body: false }, local: { body: true } });
  return seen;
});

parityTest('get_tags: a --as preview gets the tags of a transcript quoted, as a remote member does', { methods: ['putPage', 'addTag', 'sealChunks'] }, async engine => {
  const seen = await threeWays(engine, 'get_tags', { slug: CHAT }, t => ({ quoted: t.includes(MARKER), tag: t.includes(TAG) }));
  expect(seen).toEqual({ remote: { quoted: true, tag: true }, as: { quoted: true, tag: true }, local: { quoted: false, tag: true } });
  return seen;
});

parityTest('get_chunks: a --as preview gets the chunks of a transcript quoted, as a remote member does', { methods: ['putPage', 'addTag', 'sealChunks'] }, async engine => {
  const seen = await threeWays(engine, 'get_chunks', { slug: CHAT }, quoted);
  expect(seen).toEqual({ remote: QUOTED, as: QUOTED, local: RAW });
  return seen;
});

parityTest('search_exact: a --as preview gets the snippets of a transcript quoted, as a remote member does', { methods: ['putPage', 'addTag', 'sealChunks'] }, async engine => {
  const seen = await threeWays(engine, 'search_exact', { phrase: LEDGER }, t => ({ quoted: t.includes(MARKER), page: t.includes(CHAT) }));
  expect(seen).toEqual({ remote: { quoted: true, page: true }, as: { quoted: true, page: true }, local: { quoted: false, page: true } });
  return seen;
});

parityTest('entity: a --as preview gets no card for a quarantined page, as a remote member does', { methods: ['putPage'] }, async engine => {
  const seen = await threeWays(engine, 'entity', { name: QUAR }, t => ({ found: t.includes('"found":true'), body: t.includes(QUAR_BODY) }));
  const none = { found: false, body: false };
  expect(seen).toEqual({ remote: none, as: none, local: { found: true, body: true } });
  return seen;
});

parityTest('get_page: a --as preview gets no file: source_uri, as a remote member does', { methods: ['putPage'] }, async engine => {
  const seen = await threeWays(engine, 'get_page', { slug: FILED }, t => ({ path: t.includes('zqquoteasfilepath') }));
  expect(seen).toEqual({ remote: { path: false }, as: { path: false }, local: { path: true } });
  return seen;
});
