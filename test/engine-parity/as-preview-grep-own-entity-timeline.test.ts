/**
 * Reads that decided what a reader gets on the bare `remote` flag, which a local `--as <member>` preview runs with false
 * (src/cli/main.ts calls the op's handler directly, so the preview is composed here as the CLI composes it):
 *  - recall with grep matched the stored fact text before the hidden citation bullet was cut, so a fact whose only match
 *    was in a bullet of a page the member cannot read still came back (its other lines), for the remote member too: a
 *    yes/no answer about the hidden bullet's words;
 *  - memory_recall's own arm (the member's recent facts on its member page) skipped the hidden-citation cut for the
 *    remote member and was missing under --as;
 *  - a segmented page's markdown window was paged from the stored body (takes fence and private facts rows);
 *  - delta and context_pack honoured include_private and include_quarantined;
 *  - entity {names} returned a quarantined page, and an entity card's text mentions read unsealed chunk text;
 *  - get_timeline gave a transcript page's entries unquoted.
 * Under --as each now answers as the member's own key does. Controls on every row: the remote member already gets that
 * answer (where the served Rust arm runs the remote leg), and the trusted local caller reads as before.
 */
import { afterEach, expect } from 'bun:test';
import type { AuthInfo } from '../../src/core/ops/contract.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { addMember, bindCredential } from '../../src/core/access/members.ts';
import { mintLegacyToken } from '../../src/core/token-mint.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { renderFactsTable } from '../../src/core/facts-fence.ts';
import { renderTakesFence } from '../../src/core/takes-fence.ts';
import { LEGACY_EMBEDDING_CONFIG } from '../helpers/legacy-embedding-config.ts';
import { SF, savedFactSeed } from '../helpers/saved-fact-citations.ts';
import { importSegmented, pageContent } from '../helpers/segmented-privacy-fixture.ts';
import { asCliCall, asText } from '../helpers/as-cli.ts';
import { parityArms } from './harness.ts';
import { FIXTURE_OWNER } from './bound-key.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { chunk, seedPage } from './chunk-fixtures.ts';
import { rustServedRequested } from './rust-arm.ts';

const { parityTest } = parityArms(testBackends());
/** The served Rust arm refuses a member key's remote reads on its wire; that leg runs off the served arm only. */
const REMOTE = !rustServedRequested();

const MEMBER = SF.MEMBER;
const OWN_PUBLIC = 'zqownnotepublic';
const OWN_HIDDEN = 'zqownhiddenmerger';
const ALWAYS_PRIVATE = 'notes/zq-always-private';
const QUAR = 'people/zq-quar-person';
const QUAR_BODY = 'zqquarpersonbody';
const CHAT = 'transcripts/zq-timeline-chat';
const MENTIONED = 'people/zqjuno-mentioned';
const EDITED = 'notes/zqjuno-edited';

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

afterEach(() => resetGateway());

async function seed(engine: BrainEngine): Promise<Caller> {
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
  await addMember(engine, FIXTURE_OWNER);
  await engine.setConfig('access.owner_member', FIXTURE_OWNER);
  await addMember(engine, SF.READER);
  await savedFactSeed(engine);
  await addMember(engine, MEMBER);
  const minted = await mintLegacyToken(engine, { name: 'r18-as-token', scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: MEMBER });
  return { token: '', clientId: 'r18-as-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: MEMBER, groups: [] },
    sourceId: 'default', allowedSources: ['default'], scopes: ['read'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as Caller;
}

async function call(engine: BrainEngine, tool: string, params: Record<string, unknown>, auth?: Caller): Promise<string> {
  return asText(await dispatchToolCall(engine, tool, { ...params }, auth
    ? { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] }
    : { remote: false, sourceId: 'default' }));
}

/** The three readers of one read: the remote member (off the served arm), the --as preview and the trusted local caller. */
async function threeWays<T>(engine: BrainEngine, bob: Caller, tool: string, params: Record<string, unknown>, see: (t: string) => T) {
  return {
    ...(REMOTE ? { remote: see(await call(engine, tool, params, bob)) } : {}),
    as: see(asText(await asCliCall(engine, MEMBER, tool, params))),
    local: see(await call(engine, tool, params)),
  };
}

/** Assert `seen` against the remote member's expected view (where it ran), the preview's and the local caller's; returns the as/local legs. */
function check<T>(seen: { remote?: T; as: T; local: T }, member: T, local: T): { as: T; local: T } {
  if (REMOTE) expect(seen.remote).toEqual(member);
  expect({ as: seen.as, local: seen.local }).toEqual({ as: member, local });
  return { as: seen.as, local: seen.local };
}

parityTest('recall by entity with grep: a word only a hidden citation bullet holds finds nothing for a remote member or a --as preview', {
  methods: ['putPage', 'insertFact', 'listFactsByEntity'],
}, async engine => {
  const bob = await seed(engine);
  const hit = (t: string) => ({ hit: t.includes('marigoldvane'), secret: t.includes(SF.SECRET) });
  const hidden = check(await threeWays(engine, bob, 'recall', { entity: SF.ENTITY, grep: SF.SECRET }, hit), { hit: false, secret: false }, { hit: true, secret: true });
  const open = check(await threeWays(engine, bob, 'recall', { entity: SF.ENTITY, grep: 'marigoldvane' }, hit), { hit: true, secret: false }, { hit: true, secret: true });
  return { hidden, open };
});

parityTest('recall by question with grep: a word only a hidden citation bullet holds finds nothing for a remote member or a --as preview', {
  methods: ['putPage', 'insertFact'],
}, async engine => {
  const bob = await seed(engine);
  const hit = (t: string) => ({ hit: t.includes('orchard'), oracle: t.includes(SF.ORACLE) });
  const hidden = check(await threeWays(engine, bob, 'recall', { question: SF.ORACLE_PUBLIC_QUERY, grep: SF.ORACLE }, hit), { hit: false, oracle: false }, { hit: true, oracle: true });
  const open = check(await threeWays(engine, bob, 'recall', { question: SF.ORACLE_PUBLIC_QUERY, grep: 'orchard' }, hit), { hit: true, oracle: false }, { hit: true, oracle: true });
  return { hidden, open };
});

parityTest('memory_recall own arm: the member\'s own recent fact reaches a --as preview, without its hidden citation bullet, as for the remote member', {
  methods: ['putPage', 'insertFacts', 'listFactsSince'],
}, async engine => {
  const bob = await seed(engine);
  const memberPage = `memory/members/${MEMBER}`;
  await engine.putPage(memberPage, { type: 'note', title: memberPage, compiled_truth: `page ${memberPage}`, timeline: '', frontmatter: { readable_by: [`member:${MEMBER}`] } } as never);
  await engine.insertFacts([{ fact: `Bob keeps the ${OWN_PUBLIC} list.\n- **2027-07-02** | meetings/sf-private — sf H009 ${OWN_HIDDEN} merger plan`, kind: 'fact',
    visibility: 'world', source: 'fixture', entity_slug: null, source_markdown_slug: memberPage, row_num: 1 }] as never, { source_id: 'default' });
  const see = (t: string) => ({ own: t.includes(OWN_PUBLIC), hidden: t.includes(OWN_HIDDEN) });
  // The trusted local caller has no member, so no own arm: the control is that it is unchanged.
  return check(await threeWays(engine, bob, 'memory_recall', { query: 'zqnothingmatchesthis' }, see), { own: true, hidden: false }, { own: false, hidden: false });
});

parityTest('delta with include_private and context_pack with include_quarantined: a --as preview does not widen, as a remote member does not', {
  methods: ['putPage', 'setConfig'],
}, async engine => {
  const bob = await seed(engine);
  await engine.putPage(ALWAYS_PRIVATE, { type: 'note', title: 'Zq always private', compiled_truth: 'zqalwaysprivatebody text', timeline: '', frontmatter: { visibility: 'private' } } as never);
  await engine.putPage(QUAR, { type: 'person', title: 'Zqquar Person', compiled_truth: `${QUAR_BODY} text`, timeline: '',
    frontmatter: { quarantine: { reason: 'junk_pattern', detail: 'cloudflare_ray_id', assessed_at: '2026-01-01T00:00:00Z' } } } as never);
  const priv = check(await threeWays(engine, bob, 'delta', { since: '2000-01-01', include_private: true }, t => ({ priv: t.includes(ALWAYS_PRIVATE) })), { priv: false }, { priv: true });
  const quar = check(await threeWays(engine, bob, 'context_pack', { entities: ['Zqquar Person'], include_quarantined: true }, t => ({ quar: t.includes(QUAR_BODY) })), { quar: false }, { quar: true });
  return { priv, quar };
});

parityTest('entity names: a --as preview finds no quarantined page, as a remote member does not', {
  methods: ['putPage'],
}, async engine => {
  const bob = await seed(engine);
  await engine.putPage(QUAR, { type: 'person', title: 'Zqquar Person', compiled_truth: `${QUAR_BODY} text`, timeline: '',
    frontmatter: { quarantine: { reason: 'junk_pattern', detail: 'cloudflare_ray_id', assessed_at: '2026-01-01T00:00:00Z' } } } as never);
  const found = (t: string) => { try { return { found: (JSON.parse(t) as { found?: number }).found ?? null }; } catch { return { found: t.includes(QUAR) ? 1 : 0 }; } };
  return check(await threeWays(engine, bob, 'entity', { names: ['Zqquar Person'] }, found), { found: 0 }, { found: 1 });
});

parityTest('entity card text mentions: a --as preview is not told of a page whose chunks are unsealed, as a remote member is not', {
  methods: ['putPage', 'sealChunks', 'upsertChunks'],
}, async engine => {
  const bob = await seed(engine);
  await engine.putPage(MENTIONED, { type: 'person', title: 'Zqjuno Mentioned', compiled_truth: 'Zqjuno Mentioned is an invented person.', timeline: '' } as never);
  await seedPage(engine, { slug: EDITED, input: { type: 'note', title: 'Zqjuno edited', compiled_truth: 'Met Zqjuno Mentioned today.', timeline: '' }, chunks: [chunk(0, 'Met Zqjuno Mentioned today.')] });
  // A chunk write that is not a seal takes the page out of safe-chunk reads.
  await engine.upsertChunks(EDITED, [chunk(0, 'Met Zqjuno Mentioned today, unchecked.')]);
  return check(await threeWays(engine, bob, 'entity', { name: 'Zqjuno Mentioned' }, t => ({ edited: t.includes(EDITED) })), { edited: false }, { edited: true });
});

parityTest('get_timeline of a transcript page: a --as preview gets the entries quoted, as a remote member does', {
  methods: ['putPage', 'addTimelineEntry', 'getTimeline'],
}, async engine => {
  const bob = await seed(engine);
  await engine.putPage(CHAT, { type: 'transcript', title: 'Zq timeline chat', compiled_truth: 'zqtimelinechat said hi.', timeline: '' } as never);
  await engine.addTimelineEntry(CHAT, { date: '2026-06-14', summary: 'zqtimelinesummary agreed to ship', source: 'zqtimelinesource' } as never);
  const quoted = (t: string) => ({ quoted: t.includes('"quoted":"transcript"'), entry: t.includes('zqtimelinesummary') });
  return check(await threeWays(engine, bob, 'get_timeline', { slug: CHAT }, quoted), { quoted: true, entry: true }, { quoted: false, entry: true });
});

const SEG = 'notes/zq-seg-markdown';
const SEG_PRIV = 'zqsegmarkdownpriv';
const SEG_TAKE = 'zqsegmarkdowntake';
const row = (n: number, claim: string, visibility: string) => ({ rowNum: n, claim, kind: 'fact', confidence: 1, visibility, notability: 'medium', active: true });
const take = (n: number, claim: string, holder: string) => ({ rowNum: n, claim, kind: 'take', holder, weight: 0.5, active: true });

parityTest('get_page markdown window of a fenced segmented page: a --as preview is paged the member projection, as a remote member is', {
  methods: ['setConfig', 'readSegmentedPageHead'],
  timeout: 600_000,
}, async engine => {
  const bob = await seed(engine);
  await importSegmented(engine, SEG, pageContent(`Open fenced page.\n\n## Facts\n\n${renderFactsTable([row(1, 'Seg world row', 'world'), row(2, `${SEG_PRIV} detail`, 'private')] as never)}\n\n## Takes\n\n${renderTakesFence([take(1, `${SEG_TAKE} view`, 'self')] as never)}\n\n${('Seg prose line here. '.repeat(40) + '\n\n').repeat(1400)}`));
  const params = { slug: SEG, body: 'window', view: 'markdown', lines: { from: 1, count: 80 } };
  const see = (t: string) => ({ priv: t.includes(SEG_PRIV), take: t.includes(SEG_TAKE), open: t.includes('Open fenced page') });
  return check(await threeWays(engine, bob, 'get_page', params, see), { priv: false, take: false, open: true }, { priv: true, take: true, open: true });
});
