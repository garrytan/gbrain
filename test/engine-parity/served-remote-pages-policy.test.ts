/**
 * BrainEngine parity: the page reads a remote caller's policy rides on, over the served wire: which slugs only hidden pages
 * hold (readPrivateOnlySlugs), the opening read of a remote page write's visibility check (readWriteVisibilityProbe), guest
 * marks (readGuestMarks), the identity reads (listIdentityDecisions, listRestrictedIdentityMembers,
 * listExactIdentityCandidates), the name-variant candidates (listNameVariantCandidates, listNameVariantCardCandidates), the
 * relational seed by title (readSeedTitleSlugs) and a page's seal state (getPageSealState).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every arm (PGLite; Postgres with DATABASE_URL; the Rust arm, embedded or served) each read, called by a
 *    remote caller with no identity and by a remote caller who is a named reader, answers what PGLite answers in process for
 *    the same caller. On the served arm the call crosses owner IPC with the caller's access, so the brain server applies
 *    the policy, not the client.
 *  - Regression: a served answer that differs from the in-process one (a hidden page named, a readable page dropped, or a
 *    refusal) fails the harness comparison; a refusal fails the case. readGuestMarks is called with ids the caller may read
 *    only: served refuses an out-of-scope id by ruling, a named difference in docs/research/served-remote-proof-overrides.tsv.
 *  - Why existing coverage misses it: these members are compared on the arm's own engine (pages, cli-reads-ops,
 *    entity-variants, relational-reads, import-members, guest-note-save, page-visibility), and no served case calls them
 *    with a remote caller (docs/research/served-remote-proof-inventory.tsv).
 *  - Seam: none. Pages are written with typed members (putPage, sealChunks, setPageAliases, insertGuestMark,
 *    applyIdentityDecisions); the reads are called as the production callers call them, inside withRemoteCaller.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { withRemoteCaller } from '../../src/core/remote-caller.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { HIDDEN, seedEntityBrain } from '../helpers/served-remote-brain.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { createSource, parityArms } from './harness.ts';

const { parityTest } = parityArms(testBackends());

/** A remote caller with no identity, and the member alice-example (a named reader of the `readable_by` pages); privacy on for both. */
const asWorld = <T>(fn: () => Promise<T>) => withRemoteCaller(true, () => withCallerAccess({ identity: [], hidePrivate: true }, fn));
const asAlice = <T>(fn: () => Promise<T>) => withRemoteCaller(true, () => withCallerAccess({ identity: ['member:alice-example'], hidePrivate: true }, fn));
const sorted = <T>(rows: readonly T[], key: (row: T) => string = r => JSON.stringify(r)) => [...rows].sort((a, b) => key(a).localeCompare(key(b)));
/** A row without the per-arm fields (ids, times). */
const PER_ARM = new Set(['id', 'page_id', 'created_at', 'updated_at', 'saved_at', 'last_retrieved_at', 'decided_at']);
const plain = (row: object) => Object.fromEntries(Object.entries(row).filter(([k]) => !PER_ARM.has(k)));
const noHidden = (answer: unknown) => expect(JSON.stringify(answer)).not.toMatch(new RegExp(HIDDEN.join('|')));

parityTest('a remote caller reads which slugs only hidden pages hold, and the write-visibility probe, as the in-process read does', {
  methods: ['putPage', 'sealChunks', 'setPageAliases', 'addLink', 'setConfig', 'readPrivateOnlySlugs', 'readWriteVisibilityProbe'],
  timeout: 240_000,
}, async (engine: BrainEngine, backend) => {
  await seedEntityBrain(engine);
  await createSource(engine, backend, 'second');
  // A slug private in one source and open in another is not private-only when both are in scope.
  await engine.putPage('people/jane-zqprivmark', { type: 'person', title: 'Jane Open', compiled_truth: 'Open twin.', timeline: '', frontmatter: {} }, { sourceId: 'second' });
  const slugs = ['people/jane-doe', 'people/jane-zqprivmark', 'people/jane-zqreadersmark', 'companies/globex-zqprivmark-3', 'notes/none'];
  const privateOnly = async (as: typeof asWorld) => ({
    all: (await as(() => engine.readPrivateOnlySlugs(slugs))).sort(),
    default: (await as(() => engine.readPrivateOnlySlugs(slugs, { sourceId: 'default' }))).sort(),
    federated: (await as(() => engine.readPrivateOnlySlugs(slugs, { sourceIds: ['default', 'second'] }))).sort(),
  });
  const probe = (as: typeof asWorld) => Promise.all(['people/jane-doe', 'people/jane-zqprivmark', 'people/jane-zqreadersmark', 'notes/none']
    .map(slug => as(() => engine.readWriteVisibilityProbe('default', slug))));
  const answer = { world: await privateOnly(asWorld), alice: await privateOnly(asAlice), probeWorld: await probe(asWorld), probeAlice: await probe(asAlice) };
  expect(answer.world.default).toEqual(['companies/globex-zqprivmark-3', 'people/jane-zqprivmark', 'people/jane-zqreadersmark']);
  expect(answer.world.federated).toEqual(['companies/globex-zqprivmark-3', 'people/jane-zqreadersmark']);
  expect(answer.alice.default).not.toContain('people/jane-zqreadersmark');
  return answer;
});

parityTest('a remote caller reads guest marks, identity decisions and restricted identity members as the in-process read does', {
  methods: ['putPage', 'sealChunks', 'setPageAliases', 'addLink', 'setConfig', 'getPage', 'insertGuestMark', 'readGuestMarks',
    'applyIdentityDecisions', 'listIdentityDecisions', 'listRestrictedIdentityMembers'],
  timeout: 240_000,
}, async (engine: BrainEngine) => {
  await seedEntityBrain(engine);
  const mark = (slug: string, n: number) => engine.insertGuestMark({ sourceId: 'default', slug, audienceMember: 'alice-example', groupSlug: 'group-a',
    senderLabel: `Sender ${n}`, writerKind: 'oauth_client', writerId: `writer-${n}`, requestId: `00000000-0000-4000-8000-00000000000${n}` });
  await mark('people/jane-doe', 1);
  await mark('people/jane-zqprivmark', 2);
  const ids = await Promise.all(['people/jane-doe', 'people/jane-zqprivmark', 'companies/acme'].map(async s => Number((await engine.getPage(s))!.id)));
  const ref = (slug: string) => ({ source_id: 'default', slug });
  await engine.applyIdentityDecisions({ upsert: [
    { decision_id: '00000000000000a1', verdict: 'same', members: [ref('people/jane-doe'), ref('people/jane-zqprivmark')], group_id: 'dedupe/00000000000000a1',
      entity_id: 'dedupe/00000000000000a1', canonical: ref('people/jane-doe'), decided_by: 'owner', decided_at: '2026-11-29T00:00:00Z', origin: 'database',
      home_source_id: null, git_blob: null },
    { decision_id: '00000000000000a2', verdict: 'different', members: [ref('people/jane-doe'), ref('people/jane-zqreadersmark')], group_id: null,
      entity_id: null, canonical: null, decided_by: 'owner', decided_at: '2026-11-29T00:00:00Z', origin: 'database', home_source_id: null, git_blob: null },
  ] });
  const members = [ref('people/jane-doe'), ref('people/jane-zqprivmark'), ref('people/jane-zqreadersmark'), ref('people/nobody')];
  // The ids of pages the caller may read: jane-doe (marked) and acme (not marked).
  const readable = [ids[0]!, ids[2]!];
  const read = async (as: typeof asWorld) => {
    const marks = await as(() => engine.readGuestMarks(readable));
    const decisions = await as(() => engine.listIdentityDecisions());
    return {
      marks: sorted(marks.map(m => ({ ...plain(m), page: ids.indexOf(Number(m.page_id)) }))),
      decisions: { decisions: decisions.decisions.map(d => plain(d)), pending: decisions.pending },
      restricted: sorted(await as(() => engine.listRestrictedIdentityMembers(members)), r => `${r.source_id}:${r.slug}`),
    };
  };
  const answer = { world: await read(asWorld), alice: await read(asAlice) };
  expect(answer.world.marks.map(m => m.page)).toEqual([0]);
  expect(answer.world.restricted.map(r => r.slug)).toEqual(['people/jane-zqprivmark', 'people/jane-zqreadersmark']);
  return answer;
});

parityTest('a remote caller reads exact-identity and name-variant candidates and the relational title seed as the in-process read does', {
  methods: ['putPage', 'sealChunks', 'setPageAliases', 'addLink', 'setConfig', 'listExactIdentityCandidates', 'listNameVariantCandidates',
    'listNameVariantCardCandidates', 'readSeedTitleSlugs'],
  timeout: 240_000,
}, async (engine: BrainEngine) => {
  await seedEntityBrain(engine);
  await engine.putPage('people/jane-mail', { type: 'person', title: 'Jane Mail', compiled_truth: 'Mail.', timeline: '', frontmatter: { email: 'jane@example.com' } });
  await engine.putPage('people/jane-mail-zqprivmark', { type: 'person', title: 'Jane Mail', compiled_truth: 'zqprivmark.', timeline: '',
    frontmatter: { email: 'jane@example.com', visibility: 'private' } });
  const exact = (as: typeof asWorld, excludePrivate: boolean) => as(() => engine.listExactIdentityCandidates({
    probes: { titleKeys: ['jane mail', 'jane zqprivmark'], titleRaw: 'Jane Mail', basenames: ['jane-zqreadersmark'], aliasKeys: [], emails: ['jane@example.com'] },
    sourceIds: ['default'], types: { types: ['person'], per_source: [] }, remote: { excludePrivate }, limit: 10,
  })).then(rows => sorted(rows, r => `${r.source_id}:${r.slug}`));
  const q = { types: ['person', 'company'], slugPatterns: ['notes/zed-%'], probes: ['%jane%', '%zed x%', '%globex%'], limit: 20 };
  const read = async (as: typeof asWorld) => ({
    exact: await exact(as, true),
    exactKeepPrivate: await exact(as, false),
    variants: (await as(() => engine.listNameVariantCandidates('default', q))).map(plain),
    cards: (await as(() => engine.listNameVariantCardCandidates('default', q, { excludePrivate: true }))).map(plain),
    cardsKeepPrivate: (await as(() => engine.listNameVariantCardCandidates('default', q))).map(plain),
    seed: {
      open: sorted(await as(() => engine.readSeedTitleSlugs('default', ['meeting'], 'ACME SYNC'))),
      hidden: sorted(await as(() => engine.readSeedTitleSlugs('default', ['meeting'], 'Acme sync zqprivmark'))),
    },
  });
  const answer = { world: await read(asWorld), alice: await read(asAlice) };
  noHidden([answer.world.exact, answer.world.cards]);
  return answer;
});

parityTest('a remote caller reads a page seal state as the in-process read does', {
  methods: ['putPage', 'sealChunks', 'setPageAliases', 'addLink', 'setConfig', 'getPage', 'softDeletePage', 'getPageSealState'],
  timeout: 240_000,
}, async (engine: BrainEngine) => {
  await seedEntityBrain(engine);
  await engine.putPage('notes/seal-unsealed', { type: 'note', title: 'Unsealed', compiled_truth: 'No chunks yet.', timeline: '', frontmatter: {} });
  await engine.putPage('notes/seal-gone', { type: 'note', title: 'Gone', compiled_truth: 'Gone.', timeline: '', frontmatter: {} });
  const slugs = ['people/jane-doe', 'people/jane-zqprivmark', 'people/jane-zqreadersmark', 'notes/seal-unsealed', 'notes/seal-gone'];
  const ids = await Promise.all(slugs.map(async s => Number((await engine.getPage(s))!.id)));
  await engine.softDeletePage('notes/seal-gone');
  const read = (as: typeof asWorld) => Promise.all([...ids, Math.max(...ids) + 100_000].map(id => as(() => engine.getPageSealState(id))));
  return { world: await read(asWorld), alice: await read(asAlice) };
});

