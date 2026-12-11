/**
 * More saved-fact readers that must cut a hidden citation bullet `- **DATE** | <slug> — text` (a bullet citing a page
 * the caller cannot read) for a remote member and a local `--as <member>` preview, beside hidden-citation-saved-fact-
 * reads.test.ts: the entity card's active_fact_count (a fact that is only a hidden bullet must not count, else the count
 * says it exists), its commitment open_threads, delta's facts, and recall by an explicit question. The trusted local
 * caller reads every fact unchanged.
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
  const minted = await mintLegacyToken(engine, { name: `sfc-${SF.MEMBER}`, scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: SF.MEMBER });
  return { token: '', clientId: `sfc-${SF.MEMBER}`, principal: { kind: 'legacy_token', id: minted.id }, member: { id: SF.MEMBER, groups: [] },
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


/** A fact that is only a hidden bullet, and a commitment quoting one, both about the entity. */
const PURE = '- **2027-07-02** | meetings/sf-private — sf H007 settled the quillfeather terms';
const COMMIT = 'Gerda Example will send the marigoldvane deck.\n- **2027-07-02** | meetings/sf-private — sf H008 owes the quillfeather memo';

async function more(engine: BrainEngine): Promise<void> {
  await engine.insertFact({ fact: PURE, entity_slug: SF.ENTITY, visibility: 'world', source: 'fixture', embedding: null, valid_from: new Date('2027-07-07T00:00:00Z') } as NewFact, { source_id: 'default' });
  await engine.insertFact({ fact: COMMIT, kind: 'commitment', entity_slug: SF.ENTITY, visibility: 'world', source: 'fixture', embedding: null, valid_from: new Date('2027-07-08T00:00:00Z') } as NewFact, { source_id: 'default' });
}

/** The entity card of one reader: its first content part is the card JSON. */
async function cardOf(engine: BrainEngine, who: 'remote' | 'as' | 'local', bob: Caller) {
  const params = { name: 'Gerda Example' };
  const out = (who === 'as'
    ? await (async () => { const preview = await openAsPreview(engine, SF.MEMBER, 'entity', true);
      return preview.run(() => dispatchToolCall(engine, 'entity', { ...params }, preview.context({ remote: false, sourceId: 'default' }) as never)); })()
    : await dispatchToolCall(engine, 'entity', params, who === 'remote'
      ? { remote: true, transport: 'http', auth: bob, sourceId: 'default', takesHoldersAllowList: ['world'] }
      : { remote: false, sourceId: 'default' })) as Out;
  const body = JSON.parse(out.content[0]!.text) as { card?: Record<string, unknown>; cards?: Array<Record<string, unknown>> };
  const card = (body.card ?? body.cards?.[0] ?? body) as { active_fact_count?: number; recent_facts?: unknown[]; open_threads?: Array<{ text: string }> };
  return { count: card.active_fact_count, listed: card.recent_facts?.length ?? 0, threads: JSON.stringify(card.open_threads ?? []) };
}

parityTest('entity card: a fact that is only a hidden citation bullet is not counted in active_fact_count for a remote member or a --as preview', {
  methods: ['putPage', 'insertFact', 'listFactsByEntity'],
}, async engine => {
  const bob = await setup(engine);
  await more(engine);
  const seen = { remote: await cardOf(engine, 'remote', bob), as: await cardOf(engine, 'as', bob), local: await cardOf(engine, 'local', bob) };
  // Every fact the card holds is listed (fewer than the list cap), so the count equals the list for every reader.
  expect({ remote: seen.remote.count, as: seen.as.count, local: seen.local.count })
    .toEqual({ remote: seen.remote.listed, as: seen.as.listed, local: seen.local.listed });
  expect(seen.local.listed).toBe(seen.remote.listed + 1);
});

parityTest('entity card open_threads: a commitment fact quoting a hidden citation bullet loses the bullet for a remote member and a --as preview', {
  methods: ['putPage', 'insertFact', 'listFactsByEntity'],
}, async engine => {
  const bob = await setup(engine);
  await more(engine);
  const threads = { remote: (await cardOf(engine, 'remote', bob)).threads, as: (await cardOf(engine, 'as', bob)).threads, local: (await cardOf(engine, 'local', bob)).threads };
  expect({ remote: view(threads.remote), as: view(threads.as) }).toMatchObject({ remote: { ...HIDDEN_ABSENT, open: true }, as: { ...HIDDEN_ABSENT, open: true } });
  expect(view(threads.local)).toMatchObject({ secret: true, date: true, open: true });
});

parityTest('delta facts: a saved fact quoting a hidden citation bullet loses the bullet for a remote member and a --as preview', {
  methods: ['putPage', 'insertFact'],
}, async engine => {
  const bob = await setup(engine);
  const params = { since: new Date(Date.now() - 3_600_000).toISOString() };
  const seen = await surfaces(engine, 'delta', params, bob);
  expect({ remote: seen.remote, as: seen.as }).toMatchObject({ remote: HIDDEN_ABSENT, as: HIDDEN_ABSENT });
  expect(seen.local).toMatchObject({ secret: true, date: true });
  expect(seen.remote.open && seen.as.open && seen.local.open).toBe(true);
});

parityTest('recall by question: a saved fact quoting a hidden citation bullet loses the bullet for a remote member and a --as preview', {
  methods: ['putPage', 'insertFact'],
}, async engine => {
  const bob = await setup(engine);
  const seen = await surfaces(engine, 'recall', { question: `What about the ${SF.OPEN} budget and the ${SF.SECRET} plan?`, limit: 20 }, bob);
  expect({ remote: seen.remote, as: seen.as }).toMatchObject({ remote: HIDDEN_ABSENT, as: HIDDEN_ABSENT });
  expect(seen.local).toMatchObject({ secret: true, date: true });
  expect(seen.remote.open && seen.as.open && seen.local.open).toBe(true);
});
