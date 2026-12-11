/**
 * C3-6 (a), ruling EMBER-mu-r13-C3-6a = A: a remote reader on a brain with members or readers lists gets no keyword
 * count, and its retrieved count is the rows it was given. The count ran before the hidden-citation filter, so a query
 * naming a word that only a hidden citation bullet holds answered "1 page" where a query naming an absent word answered
 * "0 pages". The rule depends on the caller and the brain only, never on the query or its result. A trusted local
 * caller, and a remote caller on a brain with no members and no readers lists, keep the count byte for byte.
 */
import { afterEach, expect } from 'bun:test';
import type { AuthInfo } from '../../src/core/ops/contract.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { addMember, bindCredential } from '../../src/core/access/members.ts';
import { mintLegacyToken } from '../../src/core/token-mint.ts';
import { importFromContent } from '../../src/core/import-file.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { LEGACY_EMBEDDING_CONFIG } from '../helpers/legacy-embedding-config.ts';
import { parityArms } from './harness.ts';
import { FIXTURE_OWNER } from './bound-key.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const ALICE = 'alice-example';
const PAGE = 'notes/rowan-ledger';
const HIDDEN = 'meetings/rowan-private';
const SECRET = 'zqrowanhiddencount';
const ABSENT = 'zqrowannowhere';
const COMMON = 'zqrowancommon';
const readers = (members: boolean) => (members ? `readable_by: [${ALICE}, ${FIXTURE_OWNER}]\n` : '');
const page = (title: string, body: string, members: boolean) => `---\ntitle: ${title}\ntype: note\n${readers(members)}---\n\n${body}\n`;

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

afterEach(() => resetGateway());

async function caller(engine: BrainEngine, token: string, member?: string): Promise<Caller> {
  if (member) await addMember(engine, member);
  const minted = await mintLegacyToken(engine, { name: token, scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
  if (member) await bindCredential(engine, { kind: 'token', id: minted.id }, { member });
  return { token: '', clientId: token, principal: { kind: 'legacy_token', id: minted.id }, ...(member ? { member: { id: member, groups: [] } } : {}),
    sourceId: 'default', allowedSources: ['default'], scopes: ['read'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as Caller;
}

/** Seeds the cited private page, the page holding the hidden bullet, and two pages that hold COMMON. */
async function seed(engine: BrainEngine, members: boolean): Promise<void> {
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
  await engine.putPage(HIDDEN, { type: 'meeting', title: 'Rowan private', compiled_truth: 'Private.', timeline: '',
    frontmatter: { visibility: 'private', ...(members ? { readable_by: [FIXTURE_OWNER] } : {}) } } as never);
  await importFromContent(engine, PAGE, page('Rowan ledger', `Zqrowanpublic notes on the ledger.\n\n- **2025-06-18** | ${HIDDEN} — ${SECRET} remark`, members), { noEmbed: true } as never);
  for (const n of [1, 2]) await importFromContent(engine, `notes/rowan-common-${n}`, page(`Rowan common ${n}`, `${COMMON} entry ${n}.`, members), { noEmbed: true } as never);
}

/** The reply's text with the caller's own query removed (a reply echoes the query, never page text). */
async function reply(engine: BrainEngine, tool: 'search' | 'query', params: Record<string, unknown>, words: string, auth?: Caller): Promise<string> {
  const out = await dispatchToolCall(engine, tool, { ...params, query: params.query }, auth
    ? { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] }
    : { remote: false, sourceId: 'default' });
  return out.content.map(c => c.text).join('\n').split(String(params.query)).join('<q>').split(words).join('<w>');
}

const CALLS: Array<[string, 'search' | 'query', (w: string) => Record<string, unknown>]> = [
  ['search keyword', 'search', w => ({ query: `zqrowanpublic ${w}`, match: 'keyword' })],
  ['search', 'search', w => ({ query: `zqrowanpublic ${w}` })],
  ['query', 'query', w => ({ query: `zqrowanpublic ${w}` })],
  // The crafted pair: COMMON matches exactly `limit` readable pages, so a counted hidden match would set truncated.
  ['search keyword OR at limit', 'search', w => ({ query: `${w} OR ${COMMON}`, match: 'keyword', limit: 2 })],
];

parityTest('a remote member reads the same search and query replies for a hidden word as for an absent word', {
  methods: ['putPage', 'searchKeywordPages', 'matchTextsToWebsearch'],
}, async engine => {
  await seed(engine, true);
  const member = await caller(engine, 'rowan-member-token', ALICE);
  const differs: string[] = [];
  const replies: Record<string, string> = {};
  for (const [name, tool, params] of CALLS) {
    const hidden = await reply(engine, tool, params(SECRET), SECRET, member);
    const absent = await reply(engine, tool, params(ABSENT), ABSENT, member);
    replies[name] = hidden;
    if (hidden !== absent) differs.push(`${name}\n--- hidden\n${hidden}\n--- absent\n${absent}`);
    expect(hidden.includes(SECRET)).toBe(false);
  }
  expect(differs).toEqual([]);
  // The member's reply carries no keyword count and no pre-filter retrieved count.
  expect(Object.values(replies).some(r => /Keyword matches: \d/.test(r))).toBe(false);
  return replies;
});

parityTest('the trusted local caller keeps the keyword count on a brain with members', {
  methods: ['putPage', 'searchKeywordPages'],
}, async engine => {
  await seed(engine, true);
  await caller(engine, 'rowan-member-token-2', ALICE);
  const counts: Record<string, string[]> = {};
  for (const [name, tool, params] of CALLS) counts[name] = (await reply(engine, tool, params(SECRET), SECRET)).match(/Keyword matches: [^;.(]*/g) ?? [];
  expect(counts).toEqual({
    'search keyword': ['Keyword matches: 1 page'],
    search: ['Keyword matches: 1 page '],
    query: ['Keyword matches: 1 page '],
    'search keyword OR at limit': ['Keyword matches: 3 pages'],
  });
  return counts;
});

parityTest('a remote caller on a brain with no members and no readers lists keeps the keyword count', {
  methods: ['putPage', 'searchKeywordPages'],
}, async engine => {
  await seed(engine, false);
  const remote = await caller(engine, 'rowan-solo-token');
  // Byte-identical to before the ruling, including the named residual: on such a brain a remote count still counts a
  // word held only by a bullet citing a private page (the ruling keeps these callers' output unchanged).
  const counts: Record<string, string[]> = {};
  for (const [name, tool, params] of CALLS) counts[name] = (await reply(engine, tool, params(SECRET), SECRET, remote)).match(/Keyword matches: [^;.(]*/g) ?? [];
  expect(counts).toEqual({
    'search keyword': ['Keyword matches: 1 page'],
    search: ['Keyword matches: 1 page '],
    query: ['Keyword matches: 1 page '],
    'search keyword OR at limit': ['Keyword matches: 3 pages'],
  });
  return counts;
});
