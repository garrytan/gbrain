/**
 * C3-4: the remaining surfaces that quoted a hidden citation bullet verbatim to a remote reader. A dated bullet
 * `- **DATE** | <slug> — text` whose cited page the reader cannot read drops from every page read (get_page,
 * get_chunks, get_timeline); search_exact snippets, the entity card's summary (entity, context_pack), the pointer
 * synopsis (volunteer_context) and the proactive brief's revision lines still quoted it. Each case checks the hidden
 * bullet's words never reach the remote reader, and a control: the public text next to it still does, and the trusted
 * local caller still reads the bullet (byte-identical output for the owner).
 */
import { afterEach, expect } from 'bun:test';
import type { AuthInfo } from '../../src/core/ops/contract.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { addMember, bindCredential } from '../../src/core/access/members.ts';
import { mintLegacyToken } from '../../src/core/token-mint.ts';
import { importFromContent } from '../../src/core/import-file.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { assembleBrief } from '../../src/core/context/proactive-brief.ts';
import { parseWindow, volunteerContext } from '../../src/core/context/volunteer.ts';
import { withoutHiddenSourceBullets } from '../../src/core/ops/timeline-quote.ts';
import { LEGACY_EMBEDDING_CONFIG } from '../helpers/legacy-embedding-config.ts';
import { parityArms } from './harness.ts';
import { FIXTURE_OWNER } from './bound-key.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const ALICE = 'alice-example';
const ENTITY = 'people/rowan-example';
const HIDDEN = 'meetings/rowan-surface-private';
const SECRET = 'zqrowansurfacesecret';
const PUBLIC = 'Zqrowansurfacepublic notes on the ledger.';
const BULLET = `- **2025-06-18** | ${HIDDEN} — ${SECRET} remark`;

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

afterEach(() => resetGateway());

async function member(engine: BrainEngine): Promise<Caller> {
  await addMember(engine, ALICE);
  const minted = await mintLegacyToken(engine, { name: 'rowan-surface-token', scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: ALICE });
  return { token: '', clientId: 'rowan-surface-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: ALICE, groups: [] },
    sourceId: 'default', allowedSources: ['default'], scopes: ['read'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as Caller;
}

/** The cited private page, and the entity page whose first prose line is the hidden bullet. */
async function seed(engine: BrainEngine): Promise<Caller> {
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
  await engine.putPage(HIDDEN, { type: 'meeting', title: 'Rowan private', compiled_truth: 'Private.', timeline: '',
    frontmatter: { visibility: 'private', readable_by: [FIXTURE_OWNER] } } as never);
  await importFromContent(engine, ENTITY, `---\ntitle: Rowan Example\ntype: person\n---\n\n${BULLET}\n\n${PUBLIC}\n`, { noEmbed: true } as never);
  return member(engine);
}

async function call(engine: BrainEngine, tool: string, params: Record<string, unknown>, auth?: Caller): Promise<string> {
  const out = await dispatchToolCall(engine, tool, params, auth
    ? { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] }
    : { remote: false, sourceId: 'default' });
  return out.content.map(c => c.text).join('\n');
}

parityTest('search_exact gives a remote member no hidden bullet: no match on its words, no snippet that quotes it', {
  methods: ['putPage', 'readExactSnippetChunks', 'listExactRescanChunks'],
}, async engine => {
  const alice = await seed(engine);
  const hiddenWord = await call(engine, 'search_exact', { phrase: SECRET }, alice);
  const publicWord = await call(engine, 'search_exact', { phrase: 'Zqrowansurfacepublic notes' }, alice);
  const local = await call(engine, 'search_exact', { phrase: SECRET });
  // The reply echoes the phrase; a match is the page's slug, a quoted bullet is the bullet's other words.
  const seen = { hiddenWord: hiddenWord.includes(ENTITY) || hiddenWord.includes('remark'), publicSnippet: publicWord.includes(SECRET),
    publicHit: publicWord.includes(ENTITY), localHit: local.includes(ENTITY) && local.includes('remark') };
  expect(seen).toEqual({ hiddenWord: false, publicSnippet: false, publicHit: true, localHit: true });
  return seen;
});

parityTest('entity and context_pack give a remote member a card summary without the hidden bullet', {
  methods: ['putPage'],
}, async engine => {
  const alice = await seed(engine);
  const entity = await call(engine, 'entity', { name: ENTITY }, alice);
  const pack = await call(engine, 'context_pack', { entities: [ENTITY] }, alice);
  const local = await call(engine, 'entity', { name: ENTITY });
  const seen = { entity: entity.includes(SECRET), pack: pack.includes(SECRET), entityCard: entity.includes(ENTITY), localBullet: local.includes(SECRET) };
  expect(seen).toEqual({ entity: false, pack: false, entityCard: true, localBullet: true });
  return seen;
});

parityTest('volunteer_context gives a world-only reader a pointer synopsis without the hidden bullet', {
  methods: ['putPage'],
}, async engine => {
  await seed(engine);
  // The pointer stage the op runs (volunteerContext), called directly with the op's remote options: the op also logs
  // volunteer events, a write the served arms refuse, which is not what this case checks. World-only is the op's remote
  // posture (N8-1); test/reflex-private-visibility.test.ts drives the op itself.
  const turns = parseWindow('user: what do we know about Rowan Example?');
  const remote = JSON.stringify(await volunteerContext(engine, turns, { sourceIds: ['default'], excludePrivate: true,
    withoutHiddenBullets: (sourceId, body) => withoutHiddenSourceBullets({ engine }, sourceId, body) }));
  const local = JSON.stringify(await volunteerContext(engine, turns, { sourceIds: ['default'], excludePrivate: false }));
  const seen = { remoteBullet: remote.includes(SECRET), remotePointer: remote.includes(ENTITY), localBullet: local.includes(SECRET) };
  expect(seen).toEqual({ remoteBullet: false, remotePointer: true, localBullet: true });
  return seen;
});

parityTest('the proactive brief gives a world-only reader no revision line that is a hidden bullet', {
  methods: ['putPage', 'createVersion', 'readBriefEditPage', 'readBriefPageVersions'],
}, async engine => {
  await engine.putPage(HIDDEN, { type: 'meeting', title: 'Rowan private', compiled_truth: 'Private.', timeline: '', frontmatter: { visibility: 'private' } } as never);
  await engine.putPage(ENTITY, { type: 'person', title: 'Rowan Example', compiled_truth: 'Rowan Example runs the widget desk.', timeline: '', frontmatter: {} } as never);
  await engine.createVersion(ENTITY, { sourceId: 'default' });
  await engine.putPage(ENTITY, { type: 'person', title: 'Rowan Example', timeline: '', frontmatter: {},
    compiled_truth: `Rowan Example runs the widget desk.\n${BULLET}\nRowan Example joined the board of a-company.` } as never);
  const now = Date.now();
  const brief = (local: boolean) => assembleBrief(engine, { trigger: 'pull', local, ...(local ? { includePrivate: true } : {}),
    counterparties: [{ slug: ENTITY, source_id: 'default', display: 'Rowan Example', confidence: 1 }], clock: { now, stopAt: now + 30_000 } });
  const remote = (await brief(false))?.text ?? '';
  const widened = (await brief(true))?.text ?? '';
  const seen = { remoteBullet: remote.includes(SECRET), remotePublic: remote.includes('joined the board'), widenedBullet: widened.includes(SECRET) };
  expect(seen).toEqual({ remoteBullet: false, remotePublic: true, widenedBullet: true });
  return seen;
});

/** neon MUST 4: search_exact with a small limit answers a hidden-only word exactly like an absent word, completeness included. */
parityTest('search_exact with limit 1 answers a word only hidden bullets hold like a word that is nowhere, complete and cursor too', {
  methods: ['putPage', 'readExactSnippetChunks', 'listExactRescanChunks'],
}, async engine => {
  const alice = await seed(engine);
  await importFromContent(engine, 'notes/rowan-second', `---\ntitle: Rowan second\ntype: note\n---\n\nA second page.\n\n${BULLET}\n`, { noEmbed: true } as never);
  // A visible match first (lower page id), then a page where the same word sits only in a hidden bullet.
  await importFromContent(engine, 'notes/rowan-shared-a', `---\ntitle: Rowan shared a\ntype: note\n---\n\nVisible zqrowanshared word.\n`, { noEmbed: true } as never);
  await importFromContent(engine, 'notes/rowan-shared-b', `---\ntitle: Rowan shared b\ntype: note\n---\n\nAnother page.\n\n- **2025-06-19** | ${HIDDEN} — zqrowanshared hidden remark\n`, { noEmbed: true } as never);
  const shape = (text: string) => {
    // The JSON reply, before any trailing notice block.
    const r = JSON.parse(text.split('\n[gbrain ')[0]!) as { matches: Array<{ slug: string }>; complete: boolean; incomplete_reasons: string[]; resume_after: number | null };
    return { matches: r.matches.map(m => m.slug), complete: r.complete, incomplete_reasons: r.incomplete_reasons, resume_after: r.resume_after };
  };
  const hidden = shape(await call(engine, 'search_exact', { phrase: SECRET, limit: 1 }, alice));
  const absent = shape(await call(engine, 'search_exact', { phrase: 'zqrowannowhereatall', limit: 1 }, alice));
  const shared = shape(await call(engine, 'search_exact', { phrase: 'zqrowanshared', limit: 1 }, alice));
  const localHidden = shape(await call(engine, 'search_exact', { phrase: SECRET, limit: 1 }));
  const localShared = shape(await call(engine, 'search_exact', { phrase: 'zqrowanshared', limit: 1 }));
  const seen = { hidden, absent, shared, // The trusted local caller also counts the private page, unprojected here, as unreadable; only its limit stop matters.
    localHidden: { matches: localHidden.matches, limit: localHidden.incomplete_reasons.includes('limit') },
    localShared: { matches: localShared.matches, limit: localShared.incomplete_reasons.includes('limit') } };
  expect(seen).toEqual({
    hidden: { matches: [], complete: true, incomplete_reasons: [], resume_after: null },
    absent: { matches: [], complete: true, incomplete_reasons: [], resume_after: null },
    shared: { matches: ['notes/rowan-shared-a'], complete: true, incomplete_reasons: [], resume_after: null },
    localHidden: { matches: [ENTITY], limit: true },
    localShared: { matches: ['notes/rowan-shared-a'], limit: true },
  });
  return seen;
});

const REF_ENTITY = 'people/sloane-example';
const REFERRER = 'notes/sloane-referrer';

/** neon MUST 3: a referrer's 160-character preview (get_backlinks group page, entity referenced_by, context_pack newer_mentions). */
parityTest('referrer previews give a remote member no hidden bullet on get_backlinks, entity and context_pack', {
  methods: ['putPage', 'addLinksBatch'],
}, async engine => {
  const alice = await seed(engine);
  await importFromContent(engine, REF_ENTITY, `---\ntitle: Sloane Example\ntype: person\ndate: 2020-01-01\n---\n\nSloane Example keeps the widget ledger.\n`, { noEmbed: true } as never);
  await importFromContent(engine, REFERRER, `---\ntitle: Sloane referrer\ntype: note\ndate: 2025-01-01\n---\n\n${BULLET}\n\nZqsloanereferrer notes with Sloane Example.\n`, { noEmbed: true } as never);
  await engine.addLinksBatch([{ from_slug: REFERRER, to_slug: REF_ENTITY, link_type: 'mentions', context: '', link_source: 'manual', from_source_id: 'default', to_source_id: 'default' }]);
  const read = async (auth?: Caller) => ({
    backlinks: await call(engine, 'get_backlinks', { slug: REF_ENTITY, group: 'page' }, auth),
    // include_meta restores the full card (referenced_by) a lean remote reply leaves out.
    entity: await call(engine, 'entity', { name: REF_ENTITY, include_meta: true }, auth),
    pack: await call(engine, 'context_pack', { entities: [REF_ENTITY] }, auth),
  });
  const remote = await read(alice);
  const local = await read();
  const view = (out: Record<string, string>, needle: string) => Object.fromEntries(Object.entries(out).map(([k, v]) => [k, v.includes(needle)]));
  const seen = { remoteSecret: view(remote, SECRET), remotePublic: view(remote, 'Zqsloanereferrer'), localSecret: view(local, SECRET) };
  expect(seen).toEqual({
    remoteSecret: { backlinks: false, entity: false, pack: false },
    remotePublic: { backlinks: true, entity: true, pack: true },
    localSecret: { backlinks: true, entity: true, pack: true },
  });
  return seen;
});

/** neon NOTE 8: the brief compares the current page against older revisions with the same hidden blocks taken out of both. */
parityTest('the proactive brief judges an older revision without its hidden bullets too', {
  methods: ['putPage', 'createVersion', 'readBriefEditPage', 'readBriefPageVersions'],
}, async engine => {
  await engine.putPage(HIDDEN, { type: 'meeting', title: 'Rowan private', compiled_truth: 'Private.', timeline: '', frontmatter: { visibility: 'private' } } as never);
  // The older revision holds the hidden bullet, whose indented detail line reads exactly like the line added later.
  await engine.putPage(ENTITY, { type: 'person', title: 'Rowan Example', timeline: '', frontmatter: {},
    compiled_truth: `Rowan Example runs the widget desk.\n${BULLET}\n  Rowan Example joined the board of a-company.` } as never);
  await engine.createVersion(ENTITY, { sourceId: 'default' });
  await engine.putPage(ENTITY, { type: 'person', title: 'Rowan Example', timeline: '', frontmatter: {},
    compiled_truth: 'Rowan Example runs the widget desk.\nRowan Example joined the board of a-company.' } as never);
  const now = Date.now();
  const brief = (local: boolean) => assembleBrief(engine, { trigger: 'pull', local, ...(local ? { includePrivate: true } : {}),
    counterparties: [{ slug: ENTITY, source_id: 'default', display: 'Rowan Example', confidence: 1 }], clock: { now, stopAt: now + 30_000 } });
  const remote = (await brief(false))?.text ?? '';
  const widened = (await brief(true))?.text ?? '';
  // The world-only reader sees the line as added (its older page, as that reader sees it, lacks it); the widened reader
  // reads the hidden detail line in the older revision, so for it nothing was added.
  const seen = { remoteAdded: remote.includes('joined the board'), remoteBullet: remote.includes(SECRET), widenedAdded: widened.includes('joined the board') };
  expect(seen).toEqual({ remoteAdded: true, remoteBullet: false, widenedAdded: false });
  return seen;
});
