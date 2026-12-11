/**
 * A remote member's reads treat its caller as untrusted: Life Chronicle ontology drawn from the owner's diary
 * (life/diary/*) never reaches it, and stored text below the owner's trust tier comes back quoted as source material.
 * Those reads decided on the caller's `remote` flag (`excludeDiary: ctx.remote !== false`, the diary filter and the
 * quoting in chronicle.ts and search.ts); a local `--as <member>` preview runs with that flag false, so it read the diary
 * ontology and the unquoted text as the trusted operator does. Under --as the reads now treat the caller as the remote
 * member's key does (root R3). A remote owner key gets no diary ontology either, so a --as preview of the owner reads
 * none. Controls on every row: the remote member already gets the untrusted answer; the trusted local caller still
 * reads the diary value raw; the open value beside it reaches every reader.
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

const { parityTest } = parityArms(testBackends());

const MEMBER = 'bob-example';
const PAGE = 'people/kai-as-example';
const DIARY = 'life/diary/2026-06-18';
const OPEN_SRC = 'notes/kai-as-ledger';
const SECRET = 'zqkaiasdiary';
const PUBLIC = 'zqkaiasopen';
const LEDGER = 'zqkaiasledger';

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

afterEach(() => resetGateway());

async function seed(engine: BrainEngine): Promise<Caller> {
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
  await addMember(engine, FIXTURE_OWNER);
  await engine.setConfig('access.owner_member', FIXTURE_OWNER);
  for (const [slug, type] of [[PAGE, 'person'], [DIARY, 'note'], [OPEN_SRC, 'note']] as const) {
    const body = `${slug} ${LEDGER} notes.`;
    await seedPage(engine, { slug, input: { type, title: slug, compiled_truth: body, timeline: '' }, chunks: [chunk(0, body)] });
  }
  const obs = (dimension: string, value: string, source: string, validFrom: string) =>
    engine.mergeOntologyFact({ entitySlug: PAGE, dimension, value, source, validFrom, visibility: 'world' } as never);
  // role: an open value only; reliability: the diary's value only; employer: an open value and a diary value that disagree.
  await obs('role', PUBLIC, OPEN_SRC, '2024-01-01');
  await obs('reliability', SECRET, DIARY, '2024-01-01');
  await obs('employer', `${PUBLIC}-acme`, OPEN_SRC, '2026-05-01');
  await obs('employer', `${SECRET}-widget`, DIARY, '2026-01-01');
  await addMember(engine, MEMBER);
  const minted = await mintLegacyToken(engine, { name: 'kai-as-token', scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: MEMBER });
  return { token: '', clientId: 'kai-as-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: MEMBER, groups: [] },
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
async function asCall(engine: BrainEngine, member: string, tool: string, params: Record<string, unknown>): Promise<string> {
  const preview = await openAsPreview(engine, member, tool, true);
  return text(await preview.run(() => dispatchToolCall(engine, tool, { ...params }, preview.context({ remote: false, sourceId: 'default' }) as never)) as Out);
}

const view = (t: string) => ({ diary: t.includes(SECRET), open: t.includes(PUBLIC) });

async function fourWays(engine: BrainEngine, tool: string, params: Record<string, unknown>, see: (t: string) => unknown = view) {
  const bob = await seed(engine);
  return {
    remote: see(await call(engine, tool, params, bob)),
    as: see(await asCall(engine, MEMBER, tool, params)),
    asOwner: see(await asCall(engine, FIXTURE_OWNER, tool, params)),
    local: see(await call(engine, tool, params)),
  };
}

const UNTRUSTED = { diary: false, open: true };
const WANT = { remote: UNTRUSTED, as: UNTRUSTED, asOwner: UNTRUSTED, local: { diary: true, open: true } };

parityTest('ontology_get: a --as preview gets no diary-sourced value, as the remote member\'s key does', {
  methods: ['putPage', 'mergeOntologyFact', 'getOntology'],
}, async engine => {
  const seen = await fourWays(engine, 'ontology_get', { entity: PAGE });
  expect(seen).toEqual(WANT);
  return seen;
});

parityTest('ontology_conflicts: a --as preview gets no conflict that needs a diary value, as the remote member\'s key does', {
  methods: ['putPage', 'mergeOntologyFact', 'findOntologyConflicts'],
}, async engine => {
  const seen = await fourWays(engine, 'ontology_conflicts', {}, t => ({ diary: t.includes(SECRET), kai: t.includes(PAGE) }));
  const none = { diary: false, kai: false };
  expect(seen).toEqual({ remote: none, as: none, asOwner: none, local: { diary: true, kai: true } });
  return seen;
});

parityTest('search: a --as preview gets a page of unverified origin quoted as source material, as the remote member does', {
  methods: ['putPage', 'sealChunks', 'searchKeyword'],
}, async engine => {
  const quoted = (t: string) => ({ quoted: t.includes('"quoted":"transcript"'), page: t.includes(OPEN_SRC) });
  const seen = await fourWays(engine, 'search', { query: LEDGER, limit: 10 }, quoted);
  const q = { quoted: true, page: true };
  expect(seen).toEqual({ remote: q, as: q, asOwner: q, local: { quoted: false, page: true } });
  return seen;
});
