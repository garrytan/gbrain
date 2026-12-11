/**
 * Root A (EMBER-mu-r17): get_page, fetch, check_claims and get_page as_of strip a page's privacy fences (the takes
 * fence, and every facts row that is not `world`) only when the caller's `remote` flag is set. A local `--as <member>`
 * preview runs with that flag false, so it read the takes fence and the private facts rows the member's own key never
 * gets. Under --as these reads now strip the fences as they do for the remote member. Controls on every row: the remote
 * member already gets no fenced text; the trusted local caller still reads all of it; the world row and the public line
 * reach every reader.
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
import { renderFactsTable } from '../../src/core/facts-fence.ts';
import { parityArms } from './harness.ts';
import { FIXTURE_OWNER } from './bound-key.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { rustServedRequested } from './rust-arm.ts';

const { parityTest } = parityArms(testBackends());

const MEMBER = 'bob-example';
const PAGE = 'people/dana-fence-example';
const FACTS = 'company/dana-fence-facts';
const PUBLIC = 'Zqdanafencepublic';
const WORLD = 'zqdanafenceworldrow';
const PRIV = 'zqdanafenceprivrow';
const TAKE = 'zqdanafencetake';
// A served Rust arm refuses a remote member's read of an inline page's stored regions (readInlinePageRegions is not a
// remote read; it fails closed), as hidden-citation-as-preview-reads.test.ts notes: the remote way is asked only in process there.
const REMOTE = !rustServedRequested();

const row = (n: number, claim: string, visibility: string) => ({ rowNum: n, claim, kind: 'fact', confidence: 1, visibility, notability: 'medium', active: true });
const takes = (inner: string) => `<!--- gbrain:takes:begin -->\n| # | claim | kind | who | weight |\n|---|---|---|---|---|\n| 1 | ${TAKE} view | take | self | 0.5 |\n${inner}<!--- gbrain:takes:end -->\n`;
const BODY = `${PUBLIC} keeps the ledger.\n\n## Facts\n\n${renderFactsTable([row(1, WORLD, 'world'), row(2, PRIV, 'private')] as never)}\n\n## Takes\n\n${takes('')}`;

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

afterEach(() => resetGateway());

async function seed(engine: BrainEngine): Promise<Caller> {
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
  await addMember(engine, FIXTURE_OWNER);
  await engine.setConfig('access.owner_member', FIXTURE_OWNER);
  await engine.putPage(PAGE, { type: 'person', title: 'Dana Fence Example', compiled_truth: BODY, timeline: '', frontmatter: { valid_from: '2025-01-01' } } as never);
  await engine.putPage(FACTS, { type: 'facts', title: 'Dana fence facts', timeline: '', frontmatter: { claims: 'allowed' },
    compiled_truth: `Company facts.\n\n- 2026-06-01: We have 20 paying customers.\n\n## Takes\n\n${takes('- 2026-06-01: We run 77 secret kilns.\n')}` } as never);
  await addMember(engine, MEMBER);
  const minted = await mintLegacyToken(engine, { name: 'dana-fence-token', scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: MEMBER });
  return { token: '', clientId: 'dana-fence-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: MEMBER, groups: [] },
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

const fenced = (t: string) => ({ open: t.includes(PUBLIC), world: t.includes(WORLD), priv: t.includes(PRIV), take: t.includes(TAKE) });

async function threeWays(engine: BrainEngine, op: string, params: Record<string, unknown>) {
  const bob = await seed(engine);
  const as = fenced(await asCall(engine, op, params));
  return { remote: REMOTE ? fenced(await call(engine, op, params, bob)) : as, as, local: fenced(await call(engine, op, params)) };
}

const STRIPPED = { open: true, world: true, priv: false, take: false };
const STORED = { open: true, world: true, priv: true, take: true };

parityTest('get_page: a --as preview gets no takes fence and no private facts row, as a remote member does', { methods: ['putPage'] }, async engine => {
  const seen = await threeWays(engine, 'get_page', { slug: PAGE, include_content: true });
  expect(seen).toEqual({ remote: STRIPPED, as: STRIPPED, local: STORED });
  return seen;
});

parityTest('fetch: a --as preview gets no takes fence and no private facts row, as a remote member does', { methods: ['putPage'] }, async engine => {
  const seen = await threeWays(engine, 'fetch', { id: PAGE });
  expect(seen).toEqual({ remote: STRIPPED, as: STRIPPED, local: STORED });
  return seen;
});

parityTest('get_page as_of: a --as preview gets no takes fence and no private facts row in the edition, as a remote member does', { methods: ['putPage'] }, async engine => {
  const seen = await threeWays(engine, 'get_page', { slug: PAGE, as_of: '2030-01-01' });
  expect(seen).toEqual({ remote: STRIPPED, as: STRIPPED, local: STORED });
  return seen;
});

parityTest('check_claims: a --as preview is not supported by a dated line inside a takes fence, as a remote member is not', { methods: ['putPage'] }, async engine => {
  const bob = await seed(engine);
  const params = { text: 'We run 77 secret kilns. We have 20 paying customers.' };
  const status = (t: string) => { const out = JSON.parse(t) as { claims: Array<{ status: string }> }; return out.claims.map(c => c.status); };
  const as = status(await asCall(engine, 'check_claims', params));
  const seen = { remote: REMOTE ? status(await call(engine, 'check_claims', params, bob)) : as, as, local: status(await call(engine, 'check_claims', params)) };
  expect(seen).toEqual({ remote: ['not_found', 'supported'], as: ['not_found', 'supported'], local: ['supported', 'supported'] });
  return seen;
});

parityTest('get_versions include_body: a --as preview gets no takes fence and no private facts row in a version body, as a remote member does', { methods: ['putPage', 'createVersion'] }, async engine => {
  const bob = await seed(engine);
  // The snapshot holds the fences; the live page no longer does.
  await engine.createVersion(PAGE);
  await engine.putPage(PAGE, { type: 'person', title: 'Dana Fence Example', compiled_truth: `${PUBLIC} keeps the ledger, updated.`, timeline: '', frontmatter: {} } as never);
  const params = { slug: PAGE, include_body: true };
  const as = fenced(await asCall(engine, 'get_versions', params));
  const seen = { remote: REMOTE ? fenced(await call(engine, 'get_versions', params, bob)) : as, as, local: fenced(await call(engine, 'get_versions', params)) };
  expect(seen).toEqual({ remote: STRIPPED, as: STRIPPED, local: STORED });
  return seen;
});
