/**
 * check_claims reads a page body as support for a claim. It stripped the page's privacy fences (the takes fence, and every
 * facts row that is not `world`) only when the caller's `remote` flag was set. A local `--as <member>` preview runs with
 * that flag false, so a dated line inside a takes fence supported a claim for the preview that the member's own key never
 * sees. Under --as the fence is now stripped as it is for the remote member. Controls: the remote member gets the same
 * statuses; the trusted local caller is still supported by both lines. The Rust engine declines check_claims's page list
 * (listPages with a where option), so this runs on the PGLite and Postgres arms the shared TS runs on.
 */
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { LEGACY_EMBEDDING_CONFIG } from './helpers/legacy-embedding-config.ts';
import { openAsPreview } from '../src/cli/as-preview.ts';
import { renderFactsTable } from '../src/core/facts-fence.ts';
import { FIXTURE_OWNER } from './engine-parity/bound-key.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';


const MEMBER = 'bob-example';
const PAGE = 'people/dana-fence-example';
const FACTS = 'company/dana-fence-facts';
const PUBLIC = 'Zqdanafencepublic';
const WORLD = 'zqdanafenceworldrow';
const PRIV = 'zqdanafenceprivrow';
const TAKE = 'zqdanafencetake';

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

const opened = new Map<string, { engine: BrainEngine; close: () => Promise<void> }>();
beforeAll(async () => {
  for (const backend of testBackends()) {
    for (const key of ['fence']) {
      if (backend === 'postgres') { opened.set(`${backend}:${key}`, await isolatedPersistencePostgres(process.env.DATABASE_URL!)); continue; }
      const e = new PGLiteEngine();
      await e.connect({ engine: 'pglite' } as never);
      await e.initSchema();
      opened.set(`${backend}:${key}`, { engine: e, close: () => e.disconnect() });
    }
  }
}, 120_000);
afterAll(async () => { for (const o of opened.values()) await o.close(); });

for (const backend of testBackends()) test(`check_claims: a --as preview is not supported by a dated line inside a takes fence, as a remote member is not (${backend})`, async () => {
  const { engine } = opened.get(`${backend}:fence`)!;
  const bob = await seed(engine);
  const params = { text: 'We run 77 secret kilns. We have 20 paying customers.' };
  const status = (t: string) => { const out = JSON.parse(t) as { claims: Array<{ status: string }> }; return out.claims.map(c => c.status); };
  const as = status(await asCall(engine, 'check_claims', params));
  const seen = { remote: status(await call(engine, 'check_claims', params, bob)), as, local: status(await call(engine, 'check_claims', params)) };
  expect(seen).toEqual({ remote: ['not_found', 'supported'], as: ['not_found', 'supported'], local: ['supported', 'supported'] });
});
