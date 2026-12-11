/**
 * get_page `as_of` (a valid-time read, valid-time-read.ts) quotes an edition of a third-party page, and the reason the
 * edition was replaced, as source material with tool-call blocks summarized, only for a remote caller. A local
 * `--as <member>` preview runs with that flag false, so the edition and its reason came back raw, as the remote
 * member's key never gets them. Under --as the edition and the reason are now quoted as for the remote member.
 * Controls: the remote member already gets the quoted form; the trusted local caller still reads the raw text.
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
const PAGE = 'transcripts/as-of-chat-example';
const TOOL_ARG = 'zqasoftoolarg';
const REASON = 'zqasofreason';
const MARKER = 'quoted conversation excerpt';
// A served Rust arm refuses a remote member's read of an inline page's stored regions (readInlinePageRegions is not a
// remote read; it fails closed), as hidden-citation-as-preview-as-of.test.ts notes: the remote way is asked only in process there.
const REMOTE = !rustServedRequested();

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

afterEach(() => resetGateway());

async function seed(engine: BrainEngine): Promise<Caller> {
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
  await addMember(engine, FIXTURE_OWNER);
  await engine.setConfig('access.owner_member', FIXTURE_OWNER);
  const edition = (text: string, from: string) => ({ type: 'transcript', title: 'As of chat', timeline: '', frontmatter: { valid_from: from },
    compiled_truth: text } as never);
  await engine.putPage(PAGE, edition(`First edition said hello. {"type":"tool_use","name":"bash","input":{"cmd":"${TOOL_ARG}"}}`, '2025-01-01'));
  await engine.createVersion(PAGE, { reason: `${REASON} replaced for a rewrite` } as never);
  await engine.putPage(PAGE, edition('Second edition said goodbye.', '2026-01-01'));
  await addMember(engine, MEMBER);
  const minted = await mintLegacyToken(engine, { name: 'as-of-quote-token', scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: MEMBER });
  return { token: '', clientId: 'as-of-quote-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: MEMBER, groups: [] },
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

const view = (out: Record<string, any>) => ({
  edition: String(out.compiled_truth ?? '').includes('First edition'),
  bodyQuoted: String(out.compiled_truth ?? '').includes(MARKER),
  toolArg: JSON.stringify(out).includes(TOOL_ARG),
  reason: String(out.valid_time?.replaced_because ?? '').includes(REASON),
  reasonQuoted: String(out.valid_time?.replaced_because ?? '').includes(MARKER),
});

parityTest('get_page as_of: a --as preview gets the edition and its reason quoted, as a remote member does', { methods: ['putPage', 'createVersion'] }, async engine => {
  const bob = await seed(engine);
  const params = { slug: PAGE, as_of: '2025-06-01' };
  const as = view(await asCall(engine, params));
  const seen = { remote: REMOTE ? view(await call(engine, params, bob)) : as, as, local: view(await call(engine, params)) };
  const quoted = { edition: true, bodyQuoted: true, toolArg: false, reason: true, reasonQuoted: true };
  expect(seen).toEqual({ remote: quoted, as: quoted, local: { edition: true, bodyQuoted: false, toolArg: true, reason: true, reasonQuoted: false } });
  return seen;
});
