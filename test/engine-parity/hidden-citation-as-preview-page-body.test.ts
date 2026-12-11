/**
 * get_page decides its tail digest and its edit target on the caller's `remote` flag; a local `--as <member>` preview
 * runs with that flag false, so it got them as the trusted operator does. A dated bullet `- **DATE** | <slug>` citing a
 * page the member cannot read made both an oracle on the hidden bytes: body:'none' returned size.tail_sha256 (a hash of
 * the raw region that holds the bullet) and a window returned edit_target stored offsets (which count the hidden bytes
 * the stripped window does not show). Under --as both now stay out, as they do for the remote member.
 * Controls on every row: the remote member already gets neither; the trusted local caller still gets both; the public
 * line reaches every reader of the window.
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
import { rustServedRequested } from './rust-arm.ts';

const { parityTest } = parityArms(testBackends());

const MEMBER = 'bob-example';
const HIDDEN = 'meetings/carol-as-private';
const PAGE = 'people/carol-as-example';
const SECRET = 'zqcarolassecret';
const PUBLIC = 'Zqcarolaspublic';
// A served Rust arm refuses a remote member's read of an inline page's stored regions (readInlinePageRegions is not a
// remote read; it fails closed), as hidden-citation-as-preview-reads.test.ts notes: the remote way is asked only in process there.
const REMOTE = !rustServedRequested();

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

afterEach(() => resetGateway());

async function seed(engine: BrainEngine): Promise<Caller> {
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
  await addMember(engine, FIXTURE_OWNER);
  await engine.setConfig('access.owner_member', FIXTURE_OWNER);
  await engine.putPage(HIDDEN, { type: 'meeting', title: 'Carol as private', compiled_truth: 'Private.', timeline: '',
    frontmatter: { visibility: 'private', readable_by: [FIXTURE_OWNER] } } as never);
  await engine.putPage(PAGE, { type: 'person', title: 'Carol As Example',
    compiled_truth: `${PUBLIC} keeps the ledger.\n\n- **2025-06-18** | ${HIDDEN} — ${SECRET} remark`, timeline: '', frontmatter: {} } as never);
  await addMember(engine, MEMBER);
  const minted = await mintLegacyToken(engine, { name: 'carol-as-token', scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: MEMBER });
  return { token: '', clientId: 'carol-as-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: MEMBER, groups: [] },
    sourceId: 'default', allowedSources: ['default'], scopes: ['read'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as Caller;
}

type Out = { isError?: boolean; content: Array<{ text: string }> };
const parse = (out: Out): Record<string, any> => { const text = out.content.map(c => c.text).join('\n'); try { return JSON.parse(text); } catch { return { raw: text }; } };

async function call(engine: BrainEngine, params: Record<string, unknown>, auth?: Caller): Promise<Record<string, any>> {
  return parse(await dispatchToolCall(engine, 'get_page', params, auth
    ? { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] }
    : { remote: false, sourceId: 'default' }) as Out);
}

/** The operator's local `--as <member>` preview of get_page, composed as src/cli/main.ts composes it. */
async function asCall(engine: BrainEngine, params: Record<string, unknown>): Promise<Record<string, any>> {
  const preview = await openAsPreview(engine, MEMBER, 'get_page', true);
  return parse(await preview.run(() => dispatchToolCall(engine, 'get_page', { ...params }, preview.context({ remote: false, sourceId: 'default' }) as never)) as Out);
}

const HEX = /^[0-9a-f]{64}$/;

parityTest('get_page body none: a --as preview gets no tail digest over a hidden citation bullet, as a remote member does', { methods: ['putPage'] }, async engine => {
  const bob = await seed(engine);
  const params = { slug: PAGE, body: 'none' };
  const seen = { remote: REMOTE ? (await call(engine, params, bob)).size?.tail_sha256 : undefined, as: (await asCall(engine, params)).size?.tail_sha256, local: (await call(engine, params)).size?.tail_sha256 };
  expect({ remote: seen.remote, as: seen.as }).toEqual({ remote: undefined, as: undefined });
  expect(seen.local).toMatch(HEX);
  return { remote: seen.remote ?? null, as: seen.as ?? null, local: typeof seen.local };
});

parityTest('get_page window: a --as preview gets no stored edit target that counts hidden citation bytes, as a remote member does', { methods: ['putPage'] }, async engine => {
  const bob = await seed(engine);
  const params = { slug: PAGE, body: 'window', lines: { from: 1, count: 5 } };
  const [as, local] = [await asCall(engine, params), await call(engine, params)];
  // Off the served arm the remote member's window is the reference the preview must match; on it, the preview stands in.
  const remote = REMOTE ? await call(engine, params, bob) : as;
  const text = (r: Record<string, any>) => JSON.stringify(r.window ?? r);
  expect({ remote: remote.edit_target, as: as.edit_target }).toEqual({ remote: undefined, as: undefined });
  expect({ remote: text(remote).includes(SECRET), as: text(as).includes(SECRET) }).toEqual({ remote: false, as: false });
  expect(local.edit_target).toMatchObject({ byte_start: 0 });
  expect([text(remote).includes(PUBLIC), text(as).includes(PUBLIC), text(local).includes(PUBLIC), text(local).includes(SECRET)]).toEqual([true, true, true, true]);
  return { remote: remote.edit_target ?? null, as: as.edit_target ?? null, local: [local.edit_target.byte_start, local.edit_target.byte_end] };
});
