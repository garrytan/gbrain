/**
 * get_page `as_of` (a valid-time read, valid-time-read.ts) cleaned an edition's text only for a remote caller
 * (`if (ctx.remote === false) return s`). A local `--as <member>` preview runs with that flag false, so the edition came
 * back with a dated citation bullet `- **DATE** | <slug>` of a page the member cannot read, which the remote member's
 * key never gets (Carbon MUST 3, valid-time-read.ts:211/213). Under --as the edition now drops those bullets, as
 * known_as_of does (N5). Controls: the remote member already gets no bullet; the trusted local caller still reads it;
 * the public line reaches every reader.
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
const HIDDEN = 'meetings/ines-as-private';
const PAGE = 'people/ines-as-example';
const SECRET = 'zqinesassecret';
const PUBLIC = 'Zqinesaspublic';
// A served Rust arm refuses a remote member's read of an inline page's stored regions (readInlinePageRegions is not a
// remote read; it fails closed), as hidden-citation-as-preview-reads.test.ts notes: the remote way is asked only in process there.
const REMOTE = !rustServedRequested();

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

afterEach(() => resetGateway());

async function seed(engine: BrainEngine): Promise<Caller> {
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
  await addMember(engine, FIXTURE_OWNER);
  await engine.setConfig('access.owner_member', FIXTURE_OWNER);
  await engine.putPage(HIDDEN, { type: 'meeting', title: 'Ines as private', compiled_truth: 'Private.', timeline: '',
    frontmatter: { visibility: 'private', readable_by: [FIXTURE_OWNER] } } as never);
  await engine.putPage(PAGE, { type: 'person', title: 'Ines As Example',
    compiled_truth: `${PUBLIC} keeps the ledger.\n\n- **2025-06-18** | ${HIDDEN} — ${SECRET} remark`, timeline: '', frontmatter: { valid_from: '2025-01-01' } } as never);
  await addMember(engine, MEMBER);
  const minted = await mintLegacyToken(engine, { name: 'ines-as-token', scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: MEMBER });
  return { token: '', clientId: 'ines-as-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: MEMBER, groups: [] },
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


const view = (out: Record<string, any>) => { const t = JSON.stringify(out); return { secret: t.includes(SECRET), open: t.includes(PUBLIC), asOf: out.valid_time?.as_of ?? null }; };

parityTest('get_page as_of: a --as preview gets no hidden citation bullet in the edition, as a remote member does', { methods: ['putPage'] }, async engine => {
  const bob = await seed(engine);
  const params = { slug: PAGE, as_of: '2030-01-01' };
  const as = view(await asCall(engine, params));
  const seen = { remote: REMOTE ? view(await call(engine, params, bob)) : as, as, local: view(await call(engine, params)) };
  const fenced = { secret: false, open: true, asOf: '2030-01-01' };
  expect(seen).toEqual({ remote: fenced, as: fenced, local: { secret: true, open: true, asOf: '2030-01-01' } });
  return seen;
});
