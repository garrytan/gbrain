/**
 * A saved fact is free text, and its text can quote a dated citation bullet `- **DATE** | <slug> — text` of a page the
 * caller cannot read. `search` and `query` carry saved facts beside the rows (`meta.saved_facts` and the "Saved facts"
 * block, from the facts that match the query words and the facts of the entity the query names) and `query` adds a fact
 * as a row of its own (the facts arm, whose row prefixes "Saved fact (...): " to the first line of the fact). A remote
 * caller and a local `--as <member>` preview get none of the hidden bullet on any of them; the trusted local caller
 * reads the fact unchanged, and a bullet citing a readable page shows for everyone.
 */
import { afterEach, expect } from 'bun:test';
import type { AuthInfo } from '../../src/core/ops/contract.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { addMember, bindCredential } from '../../src/core/access/members.ts';
import { mintLegacyToken } from '../../src/core/token-mint.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { LEGACY_EMBEDDING_CONFIG } from '../helpers/legacy-embedding-config.ts';
import { parityArms } from './harness.ts';
import { FIXTURE_OWNER } from './bound-key.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { SF, savedFactSeed } from '../helpers/saved-fact-citations.ts';
import { openAsPreview } from '../../src/cli/as-preview.ts';

const { parityTest } = parityArms(testBackends());

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

afterEach(() => resetGateway());

async function setup(engine: BrainEngine): Promise<Caller> {
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
  await addMember(engine, FIXTURE_OWNER);
  await engine.setConfig('access.owner_member', FIXTURE_OWNER);
  await addMember(engine, SF.READER);
  await savedFactSeed(engine);
  await addMember(engine, SF.MEMBER);
  const minted = await mintLegacyToken(engine, { name: `sf-${SF.MEMBER}`, scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: SF.MEMBER });
  return { token: '', clientId: `sf-${SF.MEMBER}`, principal: { kind: 'legacy_token', id: minted.id }, member: { id: SF.MEMBER, groups: [] },
    sourceId: 'default', allowedSources: ['default'], scopes: ['read'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as Caller;
}

type Out = { content: Array<{ text: string }>; _meta?: Record<string, unknown> };
/** Everything a caller is handed: the rendered text and the response meta. */
const everything = (out: Out) => `${out.content.map(c => c.text).join('\n')}\n${JSON.stringify(out._meta ?? {})}`;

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

const view = (text: string) => ({ secret: text.includes(SF.SECRET), date: text.includes(SF.HIDDEN_DATE), open: text.includes(SF.OPEN) });
const HIDDEN_ABSENT = { secret: false, date: false };

const HIDDEN_QUERY = `${SF.SECRET} plan`;
const OPEN_QUERY = `${SF.OPEN} demo`;
const ENTITY_QUERY = 'Gerda Example';

/** One case per saved-fact surface: the reply to a remote member, a --as preview and the trusted local caller. */
async function surfaces(engine: BrainEngine, tool: 'search' | 'query', params: Record<string, unknown>, bob: Caller) {
  return { remote: view(await call(engine, tool, params, bob)), as: view(await asCall(engine, tool, params)), local: view(await call(engine, tool, params)) };
}

for (const tool of ['search', 'query'] as const) {
  parityTest(`${tool}: a saved fact quoting a hidden citation bullet stays out of the saved facts of a remote member and a --as preview`, {
    methods: ['putPage', 'insertFact', 'searchKeyword'],
  }, async engine => {
    const bob = await setup(engine);
    // Without the facts arm, `query` carries the same saved facts `search` does (the matcher and the entity facts).
    await engine.setConfig('search.query_facts_arm', 'false');
    const hidden = await surfaces(engine, tool, { query: HIDDEN_QUERY, limit: 10 }, bob);
    expect(hidden.remote).toMatchObject(HIDDEN_ABSENT);
    expect(hidden.as).toMatchObject(HIDDEN_ABSENT);
    expect(hidden.local).toMatchObject({ secret: true, date: true });
    const open = await surfaces(engine, tool, { query: OPEN_QUERY, limit: 10 }, bob);
    expect(open.remote).toMatchObject({ open: true });
    expect(open.as).toMatchObject({ open: true });
    expect(open.local).toMatchObject({ open: true });
    return { hidden, open };
  });

  parityTest(`${tool}: the saved facts of a named entity quote no hidden citation bullet for a remote member or a --as preview`, {
    methods: ['putPage', 'insertFact', 'searchKeyword'],
  }, async engine => {
    const bob = await setup(engine);
    await engine.setConfig('search.query_facts_arm', 'false');
    const entity = await surfaces(engine, tool, { query: ENTITY_QUERY, limit: 10 }, bob);
    expect(entity.remote).toMatchObject({ ...HIDDEN_ABSENT, open: true });
    expect(entity.as).toMatchObject({ ...HIDDEN_ABSENT, open: true });
    expect(entity.local).toMatchObject({ secret: true, date: true, open: true });
    return { entity };
  });
}

parityTest('query: a fact row of the facts arm whose first line is a hidden citation bullet is not returned, nor is its text in the follow-up', {
  methods: ['putPage', 'insertFact', 'searchKeyword'],
}, async engine => {
  const bob = await setup(engine);
  const hidden = await surfaces(engine, 'query', { query: HIDDEN_QUERY, limit: 10 }, bob);
  expect(hidden.remote).toMatchObject(HIDDEN_ABSENT);
  expect(hidden.as).toMatchObject(HIDDEN_ABSENT);
  // The control: the trusted local caller gets the fact row, the bullet unchanged.
  expect(hidden.local).toMatchObject({ secret: true, date: true });
  expect(await call(engine, 'query', { query: HIDDEN_QUERY, limit: 10 })).toContain(`Saved fact (`);
  const open = await surfaces(engine, 'query', { query: OPEN_QUERY, limit: 10 }, bob);
  expect(open.remote).toMatchObject({ open: true });
  expect(open.as).toMatchObject({ open: true });
  return { hidden, open };
});

parityTest('query with a token budget: the facts block quotes no hidden citation bullet for a remote member or a --as preview', {
  methods: ['putPage', 'insertFact', 'searchKeyword'],
}, async engine => {
  const bob = await setup(engine);
  const params = { query: HIDDEN_QUERY, limit: 10, token_budget: 4000 };
  const hidden = await surfaces(engine, 'query', params, bob);
  expect(hidden.remote).toMatchObject(HIDDEN_ABSENT);
  expect(hidden.as).toMatchObject(HIDDEN_ABSENT);
  expect(hidden.local).toMatchObject({ secret: true, date: true });
  const open = await surfaces(engine, 'query', { ...params, query: OPEN_QUERY }, bob);
  expect(open.remote).toMatchObject({ open: true });
  expect(open.as).toMatchObject({ open: true });
  return { hidden, open };
});

/** The two forms a caller gets saved facts in: the response meta's list and the notice block MCP and the CLI print. */
async function savedFactForms(engine: BrainEngine, tool: string, params: Record<string, unknown>, auth?: Caller) {
  const out = await dispatchToolCall(engine, tool, params, auth
    ? { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] }
    : { remote: false, sourceId: 'default' }) as Out;
  const meta = JSON.stringify((out._meta?.retrieval as { saved_facts?: unknown } | undefined)?.saved_facts ?? []);
  const block = out.content.map(c => c.text).filter(t => t.startsWith('Saved facts (remember)')).join('\n');
  return { meta, block };
}

for (const [label, tool, config] of [['search', 'search', null], ['query with the facts arm off', 'query', 'false']] as const) {
  parityTest(`${label}: the saved-facts list and the saved-facts notice block each omit a hidden citation bullet for a remote member`, {
    methods: ['putPage', 'insertFact', 'searchKeyword'],
  }, async engine => {
    const bob = await setup(engine);
    if (config) await engine.setConfig('search.query_facts_arm', config);
    const params = { query: HIDDEN_QUERY, limit: 10 };
    const remote = await savedFactForms(engine, tool, params, bob);
    expect({ meta: view(remote.meta), block: view(remote.block) }).toMatchObject({ meta: HIDDEN_ABSENT, block: HIDDEN_ABSENT });
    // The control: the trusted local caller gets the fact in both forms, so the forms above are not empty for another reason.
    const local = await savedFactForms(engine, tool, params);
    expect({ meta: view(local.meta), block: view(local.block) }).toMatchObject({ meta: { secret: true, date: true }, block: { secret: true, date: true } });
    const open = await savedFactForms(engine, tool, { query: OPEN_QUERY, limit: 10 }, bob);
    expect({ meta: view(open.meta).open, block: view(open.block).open }).toEqual({ meta: true, block: true });
    return { remote: { meta: view(remote.meta), block: view(remote.block) }, local: { meta: view(local.meta), block: view(local.block) } };
  });

  parityTest(`${label}: a word only a fact's hidden citation bullet holds finds no saved fact for a remote member, as an absent word finds none`, {
    methods: ['putPage', 'insertFact', 'searchKeyword'],
  }, async engine => {
    const bob = await setup(engine);
    if (config) await engine.setConfig('search.query_facts_arm', config);
    const hiddenWord = await savedFactForms(engine, tool, { query: SF.ORACLE, limit: 10 }, bob);
    const absentWord = await savedFactForms(engine, tool, { query: 'nonexistentwordxyz', limit: 10 }, bob);
    expect(hiddenWord).toEqual(absentWord);
    expect(hiddenWord).toEqual({ meta: '[]', block: '' });
    expect(await surfaces(engine, tool, { query: SF.ORACLE, limit: 10 }, bob)).toMatchObject({ remote: { secret: false, date: false }, as: { secret: false, date: false } });
    expect((await asCall(engine, tool, { query: SF.ORACLE, limit: 10 })).includes('Saved facts (remember)')).toBe(false);
    // The controls: the local caller finds the fact by that word, and the fact's public line still finds it for the member.
    const local = await savedFactForms(engine, tool, { query: SF.ORACLE, limit: 10 });
    expect(local.meta).toContain(SF.ORACLE);
    const publicLine = await savedFactForms(engine, tool, { query: SF.ORACLE_PUBLIC_QUERY, limit: 10 }, bob);
    expect(publicLine.meta).toContain('orchard harvest');
    expect(publicLine.meta).not.toContain(SF.ORACLE);
    return { hiddenWord, publicLine: view(publicLine.meta) };
  });
}

parityTest('query: the follow-up of a fact row copies only the visible text of a fact whose first line is a hidden citation bullet', {
  methods: ['putPage', 'insertFact', 'searchKeyword'],
}, async engine => {
  const bob = await setup(engine);
  const grepOf = async (auth?: Caller): Promise<string[]> => {
    const out = await dispatchToolCall(engine, 'query', { query: SF.FOLLOW_QUERY, limit: 10 }, auth
      ? { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] }
      : { remote: false, sourceId: 'default' }) as Out;
    const rows = JSON.parse(out.content[0]!.text) as Array<{ result_type?: string; follow_up?: { args?: { grep?: string } } }>;
    return rows.filter(r => r.result_type === 'fact').flatMap(r => r.follow_up?.args?.grep ?? []);
  };
  const remote = await grepOf(bob);
  expect(remote).toHaveLength(1);
  expect(remote[0]).toContain('Glimmerton');
  expect(remote[0]).not.toContain(SF.HIDDEN_DATE);
  expect(remote[0]).not.toContain('H003');
  // The control: the trusted local caller's follow-up copies the fact's text as stored.
  const local = await grepOf();
  expect(local).toHaveLength(1);
  expect(local[0]).toContain(SF.HIDDEN_DATE);
  return { remote, local };
});
