/**
 * Root E (EMBER-mu-r17): a page stored in segments states its size in two places. get_page body:'full' refuses it with
 * page_body_segmented and a `<N>-byte body` message, and get_versions lists a segmented version with a size. A remote
 * member is told the size of the read projection (which hides the takes fence and every facts row that is not `world`);
 * the trusted local caller is told the stored size. A local `--as <member>` preview runs with `remote` false, so it was
 * told the stored size: the difference is the byte length of the fenced text the member cannot read. Under --as both
 * now state the member's projection size. Controls: the remote member already gets it; the trusted local caller still
 * gets the stored size, which is larger.
 */
import { afterEach, expect } from 'bun:test';
import type { AuthInfo } from '../../src/core/ops/contract.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { addMember, bindCredential } from '../../src/core/access/members.ts';
import { mintLegacyToken } from '../../src/core/token-mint.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { renderFactsTable } from '../../src/core/facts-fence.ts';
import { renderTakesFence } from '../../src/core/takes-fence.ts';
import { LEGACY_EMBEDDING_CONFIG } from '../helpers/legacy-embedding-config.ts';
import { importSegmented, pageContent } from '../helpers/segmented-privacy-fixture.ts';
import { openAsPreview } from '../../src/cli/as-preview.ts';
import { parityArms } from './harness.ts';
import { FIXTURE_OWNER } from './bound-key.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const MEMBER = 'bob-example';
const SLUG = 'notes/ivy-fence-segmented';
const PRIV = 'zqivyfenceprivrow';
const TAKE = 'zqivyfencetake';
const row = (n: number, claim: string, visibility: string) => ({ rowNum: n, claim, kind: 'fact', confidence: 1, visibility, notability: 'medium', active: true });
const take = (n: number, claim: string, holder: string) => ({ rowNum: n, claim, kind: 'take', holder, weight: 0.5, active: true });

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

afterEach(() => resetGateway());

async function seed(engine: BrainEngine): Promise<Caller> {
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
  await addMember(engine, FIXTURE_OWNER);
  await engine.setConfig('access.owner_member', FIXTURE_OWNER);
  await importSegmented(engine, SLUG, pageContent(`Open fenced page.\n\n## Facts\n\n${renderFactsTable([row(1, 'Ivy world row', 'world'), row(2, `${PRIV} ${'detail '.repeat(200)}`, 'private')] as never)}\n\n## Takes\n\n${renderTakesFence([take(1, `${TAKE} ${'view '.repeat(200)}`, 'self')] as never)}\n\n${('Seg prose line here. '.repeat(40) + '\n\n').repeat(1400)}`));
  await addMember(engine, MEMBER);
  const minted = await mintLegacyToken(engine, { name: 'ivy-fence-token', scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: MEMBER });
  return { token: '', clientId: 'ivy-fence-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: MEMBER, groups: [] },
    sourceId: 'default', allowedSources: ['default'], scopes: ['read'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as Caller;
}

type Out = { isError?: boolean; content: Array<{ text: string }> };
const text = (out: Out) => out.content.map(c => c.text).join('\n');

async function call(engine: BrainEngine, op: string, params: Record<string, unknown>, auth?: Caller): Promise<string> {
  return text(await dispatchToolCall(engine, op, params, auth
    ? { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] }
    : { remote: false, sourceId: 'default' }) as Out);
}

async function asCall(engine: BrainEngine, op: string, params: Record<string, unknown>): Promise<string> {
  const preview = await openAsPreview(engine, MEMBER, op, true);
  return text(await preview.run(() => dispatchToolCall(engine, op, { ...params }, preview.context({ remote: false, sourceId: 'default' }) as never)) as Out);
}

/** The refusal's code and the byte count its message states. */
const refusal = (t: string) => {
  let body: Record<string, any> = {};
  try { body = JSON.parse(t); } catch { /* a plain-text answer */ }
  const bytes = /(\d+)-byte body/.exec(String(body.message ?? t))?.[1];
  return { code: body.code ?? body.error ?? null, bytes: bytes === undefined ? null : Number(bytes), leak: t.includes(PRIV) || t.includes(TAKE) };
};

parityTest('get_page body full of a fenced segmented page: a --as preview is told the member projection size, as a remote member is', {
  methods: ['setConfig', 'readSegmentedPageHead'],
  timeout: 600_000,
}, async (engine: BrainEngine) => {
  const bob = await seed(engine);
  const params = { slug: SLUG, body: 'full' };
  const seen = { remote: refusal(await call(engine, 'get_page', params, bob)), as: refusal(await asCall(engine, 'get_page', params)), local: refusal(await call(engine, 'get_page', params)) };
  expect({ remote: seen.remote.code, as: seen.as.code, local: seen.local.code }).toEqual({ remote: 'page_body_segmented', as: 'page_body_segmented', local: 'page_body_segmented' });
  expect(seen.as.bytes).toBe(seen.remote.bytes);
  expect(seen.local.bytes! > seen.remote.bytes!).toBe(true);
  expect([seen.remote.leak, seen.as.leak, seen.local.leak]).toEqual([false, false, false]);
  return { remoteEqualsAs: seen.as.bytes === seen.remote.bytes, localLarger: seen.local.bytes! > seen.remote.bytes! };
});

parityTest('get_versions of a fenced segmented version: a --as preview is listed the member projection size, as a remote member is', {
  methods: ['setConfig', 'readSegmentedPageHead', 'createVersion'],
  timeout: 600_000,
}, async (engine: BrainEngine) => {
  const bob = await seed(engine);
  await engine.createVersion(SLUG);
  const sizes = (t: string) => { const rows = JSON.parse(t) as Array<Record<string, unknown>>; return rows.map(r => ({ body_bytes: r.body_bytes ?? null, total_bytes: r.total_bytes ?? null })); };
  const params = { slug: SLUG };
  const seen = { remote: sizes(await call(engine, 'get_versions', params, bob)), as: sizes(await asCall(engine, 'get_versions', params)), local: sizes(await call(engine, 'get_versions', params)) };
  expect(seen.remote.length).toBe(1);
  expect(seen.as).toEqual(seen.remote);
  expect(seen.remote[0]!.body_bytes).toBeNull();
  expect(typeof seen.local[0]!.body_bytes).toBe('number');
  expect((seen.local[0]!.body_bytes as number) > (seen.remote[0]!.total_bytes as number)).toBe(true);
  return { remoteEqualsAs: JSON.stringify(seen.as) === JSON.stringify(seen.remote), rows: seen.remote.length };
});
