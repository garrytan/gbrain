/**
 * A saved fact is free text, and its text can quote a dated citation bullet `- **DATE** | <slug> — text` of a page the
 * caller cannot read. Beside search and query (hidden-citation-saved-facts.test.ts), saved facts reach a reader through
 * recall (by query and by entity), the entity card's recent_facts, context_pack's cards and facts, and context_pack's
 * profile block. A remote member and a local `--as <member>` preview get none of the hidden bullet on any of them; the
 * trusted local caller reads the fact unchanged, and a bullet citing a readable page shows for everyone. When the check
 * fails, recall withholds the saved facts and says so (`facts_degraded: saved_facts_withheld`).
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
  const minted = await mintLegacyToken(engine, { name: `sfr-${SF.MEMBER}`, scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: SF.MEMBER });
  return { token: '', clientId: `sfr-${SF.MEMBER}`, principal: { kind: 'legacy_token', id: minted.id }, member: { id: SF.MEMBER, groups: [] },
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

async function hiddenFromReaders(engine: BrainEngine, tool: string, params: Record<string, unknown>) {
  const bob = await setup(engine);
  const seen = await surfaces(engine, tool, params, bob);
  expect({ remote: seen.remote, as: seen.as }).toMatchObject({ remote: HIDDEN_ABSENT, as: HIDDEN_ABSENT });
  expect(seen.local).toMatchObject({ secret: true, date: true });
  // The public line beside the hidden bullet still reaches every reader.
  expect(seen.remote.open && seen.as.open && seen.local.open).toBe(true);
}

const READS = ': a saved fact quoting a hidden citation bullet reaches neither a remote member nor a --as preview';
parityTest(`recall by query${READS}`, { methods: ['putPage', 'insertFact'] },
  engine => hiddenFromReaders(engine, 'recall', { query: `${SF.SECRET} ${SF.OPEN}`, limit: 20 }));
parityTest(`recall by entity${READS}`, { methods: ['putPage', 'insertFact', 'listFactsByEntity'] },
  engine => hiddenFromReaders(engine, 'recall', { entity: SF.ENTITY }));
parityTest(`recall by recency${READS}`, { methods: ['putPage', 'insertFact'] }, engine => hiddenFromReaders(engine, 'recall', { limit: 20 }));
parityTest(`entity card recent_facts${READS}`, { methods: ['putPage', 'insertFact', 'listFactsByEntity'] },
  engine => hiddenFromReaders(engine, 'entity', { name: 'Gerda Example' }));
// The pack's cards, its entity facts and its hot facts.
parityTest(`context_pack card, entity and hot facts${READS}`, { methods: ['putPage', 'insertFact', 'listFactsByEntity'] },
  engine => hiddenFromReaders(engine, 'context_pack', { entities: [SF.ENTITY] }));

parityTest('context_pack profile: a profile fact quoting a hidden citation bullet reaches neither a remote member nor a --as preview, and a preview reads the member profile', {
  // The profile read runs raw SQL, which a Rust brain refuses (typed raw_sql refusal there).
  methods: ['putPage', 'insertFact', 'listFactsByEntity'], requires: 'raw_sql',
}, async engine => {
  const bob = await setup(engine);
  const seen = await surfaces(engine, 'context_pack', { profile: true }, bob);
  expect({ remote: seen.remote, as: seen.as }).toMatchObject({ remote: HIDDEN_ABSENT, as: HIDDEN_ABSENT });
  // The trusted local caller reads the owner's profile unchanged.
  expect(seen.local).toMatchObject({ secret: true, date: true });
  expect(seen.remote.open && seen.as.open && seen.local.open).toBe(true);
  // A preview reads the previewed member's own profile, as the member does; the local caller reads the owner's.
  expect({ remote: seen.remote.member, as: seen.as.member, local: seen.local.member }).toEqual({ remote: true, as: true, local: false });
});

async function withheldOnFailedCheck(engine: BrainEngine, params: Record<string, unknown>) {
  const bob = await setup(engine);
  let calls = 0;
  const spy = spyOn(visibility, 'remoteTargetHidden').mockImplementation(async () => { calls++; throw new Error('visibility read failed'); });
  let seen;
  try { seen = await surfaces(engine, 'recall', params, bob); } finally { spy.mockRestore(); }
  expect(calls).toBeGreaterThan(0);
  const NONE = { secret: false, date: false, open: false, withheld: true };
  expect({ remote: seen.remote, as: seen.as }).toMatchObject({ remote: NONE, as: NONE });
  // The trusted local caller runs no such check.
  expect(seen.local).toMatchObject({ secret: true, open: true, withheld: false });
}

const WITHHELD = ': a failed hidden-citation check withholds the saved facts and says so';
parityTest(`recall by entity${WITHHELD}`, { methods: ['putPage', 'insertFact', 'listFactsByEntity'] },
  engine => withheldOnFailedCheck(engine, { entity: SF.ENTITY }));
parityTest(`recall by recency${WITHHELD}`, { methods: ['putPage', 'insertFact'] }, engine => withheldOnFailedCheck(engine, { limit: 20 }));
