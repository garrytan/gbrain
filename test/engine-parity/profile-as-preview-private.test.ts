/**
 * `context_pack { profile: true }` under a local `--as <member>` preview must read the profile that member reads, with
 * the member's read policy: never the brain owner's private profile facts (an allergy saved `visibility: private`), and
 * never a private fact the member's own remote credential is not shown. The preview kept the trusted local branches of
 * profile/remember.ts profileSelf and profile/read.ts readProfile (owner profile, all visibilities, private pages), so it
 * read what only the operator may read. A remote member never got either; the trusted local caller still reads the
 * owner's whole profile.
 */
import { afterEach, expect, spyOn } from 'bun:test';
import type { AuthInfo } from '../../src/core/ops/contract.ts';
import type { BrainEngine, NewFact } from '../../src/core/engine.ts';
import { addMember, bindCredential } from '../../src/core/access/members.ts';
import { memberPageSlug } from '../../src/core/access/member-facts.ts';
import { RESERVED_OWNER_SLUG } from '../../src/core/access/principals.ts';
import { mintLegacyToken } from '../../src/core/token-mint.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { LEGACY_EMBEDDING_CONFIG } from '../helpers/legacy-embedding-config.ts';
import { parityArms } from './harness.ts';
import { FIXTURE_OWNER } from './bound-key.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { SF, savedFactSeed } from '../helpers/saved-fact-citations.ts';
import { openAsPreview } from '../../src/cli/as-preview.ts';
import * as visibility from '../../src/core/persistence/page-visibility.ts';

const { parityTest } = parityArms(testBackends());

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

afterEach(() => resetGateway());

/** A profile fact (diet facet) quoting the hidden bullet, on the member's own page and on the owner's profile page. */
const PROFILE_HIDDEN = '- **2027-07-02** | meetings/sf-private — sf H004 keeps the quillfeather diet';
const PROFILE_OPEN = 'Prefers the marigoldvane menu.';

async function setup(engine: BrainEngine): Promise<Caller> {
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
  await addMember(engine, FIXTURE_OWNER);
  await engine.setConfig('access.owner_member', FIXTURE_OWNER);
  await addMember(engine, SF.READER);
  await savedFactSeed(engine);
  await addMember(engine, SF.MEMBER);
  for (const slug of [memberPageSlug(SF.MEMBER), RESERVED_OWNER_SLUG]) {
    for (const [text, metric] of [[PROFILE_HIDDEN, 'profile.diet'], [PROFILE_OPEN, 'profile.brand']] as const) {
      await engine.insertFact({ fact: text, entity_slug: slug, visibility: 'world', source: 'fixture', embedding: null, claim_metric: metric, valid_from: new Date('2027-07-06T00:00:00Z') } as NewFact, { source_id: 'default' });
    }
  }
  const minted = await mintLegacyToken(engine, { name: `sfp-${SF.MEMBER}`, scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: SF.MEMBER });
  return { token: '', clientId: `sfp-${SF.MEMBER}`, principal: { kind: 'legacy_token', id: minted.id }, member: { id: SF.MEMBER, groups: [] },
    sourceId: 'default', allowedSources: ['default'], scopes: ['read'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as Caller;
}

type Out = { content: Array<{ text: string }>; _meta?: Record<string, unknown>; isError?: boolean };
/**
 * The whole answer as text. A Rust brain refuses the profile read (it runs raw SQL) with the wire code `unavailable` and
 * reason `raw_sql`; that refusal is turned back into the typed one so the harness counts the case as stopped there.
 */
function everything(out: Out): string {
  const text = out.content.map(c => c.text).join('\n');
  if (out.isError) {
    const body = (() => { try { return JSON.parse(text) as { code?: string; reason?: string; message?: string }; } catch { return {}; } })();
    if (body.reason === 'raw_sql') throw Object.assign(new Error(String(body.message)), { code: 'engine_capability_missing', reason: 'raw_sql' });
  }
  return `${text}\n${JSON.stringify(out._meta ?? {})}`;
}

async function call(engine: BrainEngine, tool: string, params: Record<string, unknown>, auth?: Caller): Promise<string> {
  return everything(await dispatchToolCall(engine, tool, params, auth
    ? { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] }
    : { remote: false, sourceId: 'default' }) as Out);
}

/** The operator's local `--as <member>` preview of one read op, composed as src/cli/main.ts composes it. */
async function asCall(engine: BrainEngine, tool: string, params: Record<string, unknown>): Promise<string> {
  const preview = await openAsPreview(engine, SF.MEMBER, tool, true);
  return everything(await preview.run(() => dispatchToolCall(engine, tool, { ...params }, preview.context({ remote: false, sourceId: 'default' }) as never)) as Out);
}

const view = (text: string) => ({ secret: text.includes(SF.SECRET), date: text.includes(SF.HIDDEN_DATE), open: text.includes(SF.OPEN),
  member: text.includes(memberPageSlug(SF.MEMBER)), withheld: text.includes('saved_facts_withheld') });
const HIDDEN_ABSENT = { secret: false, date: false };

async function surfaces(engine: BrainEngine, tool: string, params: Record<string, unknown>, bob: Caller) {
  return { remote: view(await call(engine, tool, params, bob)), as: view(await asCall(engine, tool, params)), local: view(await call(engine, tool, params)) };
}


const OWNER_ALLERGY = 'Allergic to the saffronquill spice.';
const MEMBER_PRIVATE = 'Keeps the thornwhistle routine private.';

async function privateFacts(engine: BrainEngine): Promise<void> {
  for (const [slug, text] of [[RESERVED_OWNER_SLUG, OWNER_ALLERGY], [memberPageSlug(SF.MEMBER), MEMBER_PRIVATE]] as const) {
    await engine.insertFact({ fact: text, entity_slug: slug, visibility: 'private', source: 'fixture', embedding: null, claim_metric: 'profile.allergy', valid_from: new Date('2027-07-07T00:00:00Z') } as NewFact, { source_id: 'default' });
  }
}

parityTest('context_pack profile under --as: neither the owner\'s private allergy fact nor a private fact the member is not shown reaches the preview', {
  // The profile read runs raw SQL, which a Rust brain refuses (typed raw_sql refusal there).
  methods: ['putPage', 'insertFact', 'listFactsByEntity'], requires: 'raw_sql',
}, async engine => {
  const bob = await setup(engine);
  await privateFacts(engine);
  const params = { profile: true };
  const texts = { remote: await call(engine, 'context_pack', params, bob), as: await asCall(engine, 'context_pack', params), local: await call(engine, 'context_pack', params) };
  const seen = (t: string) => ({ allergy: t.includes('saffronquill'), member_private: t.includes('thornwhistle'), open: t.includes(SF.OPEN) });
  expect({ remote: seen(texts.remote), as: seen(texts.as) }).toEqual({
    remote: { allergy: false, member_private: false, open: true }, as: { allergy: false, member_private: false, open: true } });
  // The trusted local caller reads the owner's whole profile, private facts included.
  expect(seen(texts.local)).toEqual({ allergy: true, member_private: false, open: true });
});
