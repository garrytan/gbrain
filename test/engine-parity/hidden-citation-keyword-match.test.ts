/**
 * N3-4: a keyword hit whose chunk also holds a hidden citation block (a dated bullet whose cited page this reader
 * cannot read) stays for the reader only when its query still matches the visible text and title. The match must be
 * the engine's own full-text match (stemming, stopwords, the websearch parser), not a substring test on a home-made
 * stem: a public hit for `studies` (stored `study`), `cities` (`city`), `management` (`manage`), a stopword query and a
 * negated term must surface, and a query naming the hidden words must still answer like a query for absent words.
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
const PAGE = 'notes/birch-ledger';
const HIDDEN = 'meetings/birch-private';
const SECRET = 'zqbirchhiddenoracle';
const CONTENT = `---\ntitle: Birch ledger\ntype: note\nreadable_by: [${ALICE}, ${FIXTURE_OWNER}]\n---\n\n`
  + `Zqbirch study: one city where teams manage alpha work.\n\n- **2025-06-18** | ${HIDDEN} — ${SECRET} remark\n`;

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

afterEach(() => resetGateway());

async function caller(engine: BrainEngine, member: string, token: string): Promise<Caller> {
  await addMember(engine, member);
  const minted = await mintLegacyToken(engine, { name: token, scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member });
  return { token: '', clientId: token, principal: { kind: 'legacy_token', id: minted.id }, member: { id: member, groups: [] }, sourceId: 'default',
    allowedSources: ['default'], scopes: ['read'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as Caller;
}

async function search(engine: BrainEngine, query: string, auth?: Caller) {
  const out = await dispatchToolCall(engine, 'search', { query, match: 'keyword' }, auth
    ? { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] }
    : { remote: false, sourceId: 'default' });
  // The query a reply echoes is the caller's own text, not page text.
  return out.content.map(c => c.text).join('\n').split(query).join('');
}

const PUBLIC_QUERIES = ['zqbirch studies', 'zqbirch cities', 'zqbirch management', 'zqbirch alpha -excluded', 'zqbirch alpha of the work'];

parityTest('a public keyword hit on a chunk that also holds a hidden citation surfaces by the engine full-text match', {
  methods: ['putPage', 'searchKeywordPages', 'matchTextsToWebsearch'],
}, async engine => {
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
  await engine.putPage(HIDDEN, { type: 'meeting', title: 'Birch private', compiled_truth: 'Private.', timeline: '',
    frontmatter: { visibility: 'private', readable_by: [FIXTURE_OWNER] } } as never);
  await importFromContent(engine, PAGE, CONTENT, { noEmbed: true } as never);
  const member = await caller(engine, ALICE, 'birch-member-token');
  const found: Record<string, { local: boolean; member: boolean; leak: boolean }> = {};
  for (const query of [...PUBLIC_QUERIES, `zqbirch ${SECRET}`, 'zqbirch zqbirchnowhere']) {
    const local = await search(engine, query);
    const remote = await search(engine, query, member);
    found[query] = { local: local.includes(PAGE), member: remote.includes(PAGE), leak: remote.includes(SECRET) };
  }
  // Every public query finds the page for the trusted caller and for the member, with no hidden word in the reply.
  expect(Object.fromEntries(PUBLIC_QUERIES.map(q => [q, found[q]])))
    .toEqual(Object.fromEntries(PUBLIC_QUERIES.map(q => [q, { local: true, member: true, leak: false }])));
  // The oracle pair: a query naming the hidden word answers the member like a query naming a word that is nowhere.
  expect({ hidden: found[`zqbirch ${SECRET}`]!.member, absent: found['zqbirch zqbirchnowhere']!.member, leak: found[`zqbirch ${SECRET}`]!.leak })
    .toEqual({ hidden: false, absent: false, leak: false });
  expect(found[`zqbirch ${SECRET}`]!.local).toBe(true);
  return found;
});

// The engine member the gate above calls: each text the caller sends is matched against a websearch query with the
// engine's own stemming, stopwords and operators. It reads no table, so every engine answers the same booleans.
parityTest('matchTextsToWebsearch matches each text by stems, stopwords, negation, phrases and OR', {
  methods: ['matchTextsToWebsearch'],
}, async engine => {
  const texts = ['One study of a city where teams manage work.', 'Nothing here.'];
  const answers: Record<string, boolean[]> = {};
  for (const query of ['studies cities management', 'the work -excluded', 'work -teams', '"manage work"', 'zqnowhere or nothing', 'of the']) {
    answers[query] = await engine.matchTextsToWebsearch(texts, query);
  }
  expect(answers).toEqual({
    'studies cities management': [true, false], 'the work -excluded': [true, false], 'work -teams': [false, false],
    '"manage work"': [true, false], 'zqnowhere or nothing': [false, true], 'of the': [false, false],
  });
  expect(await engine.matchTextsToWebsearch([], 'work')).toEqual([]);
  return answers;
});
