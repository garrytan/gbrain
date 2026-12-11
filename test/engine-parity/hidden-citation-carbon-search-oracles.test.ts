/**
 * Carbon 8 (round 14): search and query answered a hidden citation bullet's words three ways. A single-word search for a
 * word only a hidden bullet holds left `keyword_zero` out of its degraded stages while an absent word got it (one
 * pre-filter keyword hit); explain_target traced the pre-filter arms and answered `target_returned` rank 1 for the hidden
 * word; the alias fan-out read aliases out of a hidden bullet into `_meta.retrieval.fanout`. A remote member on a brain
 * with members or readers lists must read the same reply for a hidden word as for an absent word, and never an alias a
 * hidden bullet declares. The trusted local caller keeps its bytes.
 */
import { afterEach, expect } from 'bun:test';
import type { AuthInfo } from '../../src/core/ops/contract.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { addMember, bindCredential } from '../../src/core/access/members.ts';
import { mintLegacyToken } from '../../src/core/token-mint.ts';
import { importFromContent } from '../../src/core/import-file.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { NoticeLedger } from '../../src/core/notice-ledger.ts';
import { configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { LEGACY_EMBEDDING_CONFIG } from '../helpers/legacy-embedding-config.ts';
import { parityArms } from './harness.ts';
import { FIXTURE_OWNER } from './bound-key.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const ALICE = 'alice-example';
const PAGE = 'notes/rowan-oracle-ledger';
const ACCOUNT = 'crm/rowan-oracle-account';
const HIDDEN = 'meetings/rowan-oracle-private';
const SECRET = 'zqrowanoraclesecret';
const ABSENT = 'zqrowanoraclenowhere';
const HIDDEN_CODE = 'ZQHIDDENCODE';
const PUBLIC_CODE = 'ZQPUBLICCODE';
const readers = `readable_by: [${ALICE}, ${FIXTURE_OWNER}]\n`;
const page = (title: string, body: string) => `---\ntitle: ${title}\ntype: note\n${readers}---\n\n${body}\n`;

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

afterEach(() => resetGateway());

async function member(engine: BrainEngine): Promise<Caller> {
  await addMember(engine, ALICE);
  const minted = await mintLegacyToken(engine, { name: 'rowan-oracle-token', scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: ALICE });
  return { token: '', clientId: 'rowan-oracle-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: ALICE, groups: [] },
    sourceId: 'default', allowedSources: ['default'], scopes: ['read'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as Caller;
}

/** The cited private page; PAGE (one hidden bullet); ACCOUNT (a public alias declaration and a hidden bullet declaring another). */
async function seed(engine: BrainEngine): Promise<Caller> {
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
  await engine.putPage(HIDDEN, { type: 'meeting', title: 'Rowan oracle private', compiled_truth: 'Private.', timeline: '',
    frontmatter: { visibility: 'private', readable_by: [FIXTURE_OWNER] } } as never);
  await importFromContent(engine, PAGE, page('Rowan oracle ledger', `Zqrowanoraclepublic notes on the ledger.\n\n- **2025-06-18** | ${HIDDEN} — ${SECRET} remark`), { noEmbed: true } as never);
  await importFromContent(engine, ACCOUNT, page('CRM record: Rowan Oracle Account',
    `Account record for Rowan Oracle Account, also known as ${PUBLIC_CODE}.\n\n- **2025-06-18** | ${HIDDEN} — also known as ${HIDDEN_CODE}`), { noEmbed: true } as never);
  return member(engine);
}

async function reply(engine: BrainEngine, tool: string, params: Record<string, unknown>, auth?: Caller): Promise<{ text: string; meta: { retrieval?: Record<string, unknown> } | null }> {
  const out = await dispatchToolCall(engine, tool, { ...params, include_meta: true }, auth
    ? { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'], noticeLedger: new NoticeLedger() }
    : { remote: false, sourceId: 'default', noticeLedger: new NoticeLedger() }); // a fresh ledger: an info notice shows once per ledger, so a shared one would answer the second call differently
  const meta = JSON.parse(JSON.stringify((out as { _meta?: unknown })._meta ?? null)) as { retrieval?: Record<string, unknown> } | null;
  if (meta?.retrieval) delete meta.retrieval.timings; // wall-clock time differs between any two calls
  return { text: out.content.map(c => c.text).join('\n'), meta };
}

/** The whole reply: its text blocks and its `_meta` (degraded stages, fanout, explain_target, the grade). */
const call = async (engine: BrainEngine, tool: string, params: Record<string, unknown>, auth?: Caller): Promise<string> => {
  const r = await reply(engine, tool, params, auth);
  return `${r.text}\n${JSON.stringify(r.meta)}`;
};

/** What a reader learns about the degraded recall: the notices, the stages and the budget and count blocks beside them. */
const degradedView = async (engine: BrainEngine, tool: string, params: Record<string, unknown>, auth?: Caller): Promise<string> => {
  const { text, meta } = await reply(engine, tool, params, auth);
  const { degraded, token_budget, retrieved_count } = meta?.retrieval ?? {};
  return `${text}\n${JSON.stringify({ degraded, token_budget, retrieved_count })}`;
};

/** A reply with the caller's own query and word named by <w>, so a hidden word's reply compares to an absent word's. */
const bare = (text: string, query: string, word: string) => text.split(query).join('<q>').split(word).join('<w>');

/** The remote member's replies for the hidden word and the absent word, one entry per call that differs. */
async function oracleDiffs(engine: BrainEngine, alice: Caller, calls: Array<[string, string, (w: string) => Record<string, unknown>]>, view: typeof call): Promise<{ differs: string[]; replies: Record<string, string> }> {
  const differs: string[] = [];
  const replies: Record<string, string> = {};
  for (const [name, tool, params] of calls) {
    const hidden = bare(await view(engine, tool, params(SECRET), alice), SECRET, SECRET);
    const absent = bare(await view(engine, tool, params(ABSENT), alice), ABSENT, ABSENT);
    replies[name] = hidden;
    if (hidden !== absent) differs.push(`${name}\n--- hidden\n${hidden}\n--- absent\n${absent}`);
    expect(hidden.includes(SECRET)).toBe(false);
  }
  return { differs, replies };
}

parityTest('a single-word search or query for a hidden word degrades a remote member as an absent word does (keyword_zero)', {
  methods: ['putPage', 'matchTextsToWebsearch'],
}, async engine => {
  const alice = await seed(engine);
  const { differs, replies } = await oracleDiffs(engine, alice, [['search', 'search', w => ({ query: w })], ['query', 'query', w => ({ query: w })]], degradedView);
  expect(differs).toEqual([]);
  return replies;
});

parityTest('the trusted local caller keeps keyword_zero for an absent word only, a hidden word is a hit', {
  methods: ['putPage'],
}, async engine => {
  await seed(engine);
  const out: Record<string, boolean> = {};
  for (const tool of ['search', 'query']) {
    out[`${tool} hidden`] = (await call(engine, tool, { query: SECRET })).includes('keyword_zero');
    out[`${tool} absent`] = (await call(engine, tool, { query: ABSENT })).includes('keyword_zero');
  }
  expect(out).toEqual({ 'search hidden': false, 'search absent': true, 'query hidden': false, 'query absent': true });
  return out;
});

parityTest('a remote member reads no alias that only a hidden bullet declares (fanout, notices), and still reads the public one', {
  methods: ['putPage'],
}, async engine => {
  const alice = await seed(engine);
  const seen: Record<string, boolean> = {};
  for (const tool of ['search', 'query']) {
    const remote = await call(engine, tool, { query: 'Rowan Oracle Account' }, alice);
    seen[`${tool} remote hidden alias`] = remote.includes(HIDDEN_CODE);
    seen[`${tool} remote public alias`] = remote.includes(PUBLIC_CODE);
  }
  seen['search local hidden alias'] = (await call(engine, 'search', { query: 'Rowan Oracle Account' })).includes(HIDDEN_CODE);
  expect(seen).toEqual({
    'search remote hidden alias': false, 'search remote public alias': true,
    'query remote hidden alias': false, 'query remote public alias': true,
    'search local hidden alias': true,
  });
  return seen;
});

parityTest('a single-word query or search for a hidden word answers a remote member with the whole reply an absent word gets (the grade included)', {
  methods: ['putPage', 'matchTextsToWebsearch'],
}, async engine => {
  const alice = await seed(engine);
  // The query op's grade (`crag`) was read off the unfiltered rows: a hidden word graded weak, an absent word graded empty.
  const { differs, replies } = await oracleDiffs(engine, alice, [['search', 'search', w => ({ query: w })], ['query', 'query', w => ({ query: w })]], call);
  expect(differs).toEqual([]);
  return replies;
});

const EXPLAIN: Array<[string, string, (w: string) => Record<string, unknown>]> = [
  ['search explain_target', 'search', w => ({ query: w, explain_target: PAGE })],
  ['query explain_target', 'query', w => ({ query: w, explain_target: PAGE })],
];

parityTest('explain_target on a hidden word answers a remote member as it does for an absent word, not as a returned page', {
  methods: ['putPage', 'matchTextsToWebsearch'],
}, async engine => {
  const alice = await seed(engine);
  const { differs, replies } = await oracleDiffs(engine, alice, EXPLAIN, call);
  // The hidden word's page is not a returned page: the reply says rank 1 only for a bullet the reader cannot read.
  expect(Object.entries(replies).map(([name, reply]) => [name, reply.includes('"code":"target_returned"')])).toEqual([['search explain_target', false], ['query explain_target', false]]);
  expect(differs).toEqual([]);
  return replies;
});

parityTest('explain_target still ranks a page for a public word (remote) and for a hidden word (the trusted local caller)', {
  methods: ['putPage'],
}, async engine => {
  const alice = await seed(engine);
  const out: Record<string, string> = {};
  for (const [name, tool] of [['search', 'search'], ['query', 'query']] as const) {
    const remotePublic = await call(engine, tool, { query: 'Zqrowanoraclepublic', explain_target: PAGE }, alice);
    out[`${name} remote public`] = /"code":"(target_[a-z_]+)"/.exec(remotePublic)?.[1] ?? 'none';
    const localHidden = await call(engine, tool, { query: SECRET, explain_target: PAGE });
    out[`${name} local hidden`] = /"code":"(target_[a-z_]+)"/.exec(localHidden)?.[1] ?? 'none';
  }
  expect(out).toEqual({ 'search remote public': 'target_returned', 'search local hidden': 'target_returned', 'query remote public': 'target_returned', 'query local hidden': 'target_returned' });
  return out;
});

// NOTE 13(b): the hidden-citation recheck of a keyword hit read the caller's raw query where the engine matched the
// compiled one, and resolved a saved fact's citations (a row with no page id) in the default source.
const CJK_PAGE = 'notes/rowan-oracle-cjk';
const OTHER_HIDDEN = 'meetings/rowan-oracle-other-private'; // a page only the other source holds, so the default source cannot answer for it

parityTest('a remote member keeps a public CJK keyword hit whose query carries an excluded term (the recheck reads the compiled query)', {
  methods: ['putPage'],
}, async engine => {
  const alice = await seed(engine);
  await importFromContent(engine, CJK_PAGE, page('Rowan oracle cjk', `苹果笔记在账本里。\n\n- **2025-06-18** | ${HIDDEN} — 橙子隐藏备注`), { noEmbed: true } as never);
  const out: Record<string, boolean> = {};
  for (const tool of ['search', 'query']) {
    out[`${tool} local`] = (await call(engine, tool, { query: '苹果 -香蕉' })).includes(CJK_PAGE);
    out[`${tool} remote`] = (await call(engine, tool, { query: '苹果 -香蕉' }, alice)).includes(CJK_PAGE);
    out[`${tool} remote hidden text`] = (await call(engine, tool, { query: '苹果 -香蕉' }, alice)).includes('橙子隐藏备注');
  }
  expect(out).toEqual({ 'search local': true, 'search remote': true, 'search remote hidden text': false, 'query local': true, 'query remote': true, 'query remote hidden text': false });
  return out;
});

parityTest('a remote member reads no hidden citation line of a saved fact kept in another source (the fact row names its own source)', {
  methods: ['putPage', 'setConfig', 'executeRaw'], requires: 'raw_sql',
}, async engine => {
  const alice = await seed(engine);
  await engine.setConfig('search.query_facts_arm', 'true');
  await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ('rowan-other', 'rowan-other') ON CONFLICT (id) DO NOTHING`);
  await engine.putPage(OTHER_HIDDEN, { type: 'meeting', title: 'Rowan oracle private elsewhere', compiled_truth: 'Private.', timeline: '',
    frontmatter: { visibility: 'private', readable_by: [FIXTURE_OWNER] } } as never, { sourceId: 'rowan-other' });
  await engine.executeRaw(`INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source) VALUES ('rowan-other', 'notes/rowan-oracle-fact', $1, 'fact', 'world', 'user update')`,
    [`Zqrowanofactpublic ledger note.\n- **2025-06-18** | ${OTHER_HIDDEN} — zqrowanofactsecret remark`]);
  const params = { query: 'Zqrowanofactpublic ledger note', source_id: 'rowan-other' };
  const remote = await call(engine, 'query', params, { ...alice, allowedSources: ['default', 'rowan-other'] } as Caller);
  const out = {
    'remote reads the fact': remote.includes('Zqrowanofactpublic'),
    'remote reads the hidden line': remote.includes('zqrowanofactsecret'),
    'local reads the hidden line': (await call(engine, 'query', params)).includes('zqrowanofactsecret'),
  };
  expect(out).toEqual({ 'remote reads the fact': true, 'remote reads the hidden line': false, 'local reads the hidden line': true });
  return out;
});
