/**
 * BrainEngine parity: the page reads a remote caller's policy rides on, over the served wire: which slugs only hidden pages
 * hold (readPrivateOnlySlugs), the opening read of a remote page write's visibility check (readWriteVisibilityProbe), guest
 * marks (readGuestMarks), the identity reads (listIdentityDecisions, listRestrictedIdentityMembers,
 * listExactIdentityCandidates), the name-variant candidates (listNameVariantCandidates, listNameVariantCardCandidates), the
 * relational seed by title (readSeedTitleSlugs) and a page's seal state (getPageSealState).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every arm (PGLite; Postgres with DATABASE_URL; the Rust arm, embedded or served) each read, called by a
 *    remote caller with no identity and by a remote caller who is a named reader, each with the member claim of its credential
 *    (a token grant of the sources the case reads), answers what PGLite answers in process for the same caller. A call with
 *    no member claim reads nothing over the served wire: the probe and the guest marks are refused, the candidates empty. On the served arm the call crosses owner IPC with the caller's access, so the brain server applies
 *    the policy, not the client.
 *  - Regression: a served answer that differs from the in-process one (a hidden page named, a readable page dropped, or a
 *    refusal) fails the harness comparison; a refusal fails the case. readGuestMarks is called with ids the caller may read
 *    only: served refuses an out-of-scope id by ruling, a named difference in internal/docs/research/served-remote-proof-overrides.tsv.
 *  - Why existing coverage misses it: these members are compared on the arm's own engine (pages, cli-reads-ops,
 *    entity-variants, relational-reads, import-members, guest-note-save, page-visibility), and no served case calls them
 *    with a remote caller (internal/docs/research/served-remote-proof-inventory.tsv).
 *  - Seam: none. Pages are written with typed members (putPage, sealChunks, setPageAliases, insertGuestMark,
 *    applyIdentityDecisions); the reads are called as the production callers call them, inside withRemoteCaller.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { memberClaimOf, withMemberClaim } from '../../src/core/member-claim.ts';
import { withRemoteCaller } from '../../src/core/remote-caller.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { addGroup, addMember, bindCredential } from '../../src/core/access/members.ts';
import { setOwner } from '../../src/core/access/owner.ts';
import { initGuestSource } from '../../src/core/guests/sources.ts';
import { mintLegacyToken } from '../../src/core/token-mint.ts';
import { HIDDEN, seedEntityBrain } from '../helpers/served-remote-brain.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { createSource, parityArms } from './harness.ts';
import { rustServedRequested } from './rust-arm.ts';

const { parityTest } = parityArms(testBackends());

/** A remote caller with no identity, and the member alice-example (a named reader of the `readable_by` pages); privacy on for both. */
const asWorld = <T>(fn: () => Promise<T>) => withRemoteCaller(true, () => withCallerAccess({ identity: [], hidePrivate: true }, fn));
const asAlice = <T>(fn: () => Promise<T>) => withRemoteCaller(true, () => withCallerAccess({ identity: ['member:alice-example'], hidePrivate: true }, fn));
type As = typeof asWorld;
/**
 * `as` with the member claim a remote operation sends (operation-load.ts memberClaimOf): a credential whose token grant
 * (auth.allowedSources) names `sources`, acting in `default`.
 */
const granted = (as: As, clientId: string, sources: string[]): As =>
  fn => as(() => withMemberClaim(memberClaimOf({ auth: { clientId, allowedSources: sources }, sourceId: 'default' }), fn));
/** The refusal reason of a read, or `answered`. */
const reason = async (fn: () => Promise<unknown>) => { try { await fn(); return 'answered'; } catch (e) { return (e as { reason?: string }).reason; } };
/**
 * A named difference (internal/docs/research/served-remote-proof-overrides.tsv, privacy floor), checked and then taken out so the
 * rest compares as is. The private-slug probe also names `notes/none`, a slug the caller sent that names no page (fail
 * closed: the caller then drops it as it drops a hidden slug). The write probe answers its two brain-wide bits true
 * (any_labelled, owner_only_any), which only make the write check look up the writer's own labelled-only grant and owner
 * record; in process they are false on this brain.
 */
function servedNamedOnly<T extends { world: Record<string, string[]>; alice: Record<string, string[]>; probeWorld: unknown[]; probeAlice: unknown[] }>(raw: T, served: boolean): T {
  const lists = (who: Record<string, string[]>) => Object.fromEntries(Object.entries(who).map(([k, slugs]) => {
    expect({ k, named: slugs.includes('notes/none') }).toEqual({ k, named: served });
    return [k, slugs.filter(s => s !== 'notes/none')];
  }));
  const bits = (probes: unknown[]) => probes.map(p => {
    const { any_labelled, owner_only_any, ...rest } = p as { any_labelled?: boolean; owner_only_any?: boolean };
    expect([any_labelled, owner_only_any]).toEqual(served ? [true, true] : [false, false]);
    return rest;
  });
  return { ...raw, world: lists(raw.world), alice: lists(raw.alice), probeWorld: bits(raw.probeWorld), probeAlice: bits(raw.probeAlice) } as T;
}
/** The marks in a slug that name a page the caller may not read: private pages for both, readers-only pages for the world. */
const UNREADABLE = { world: /zqprivmark|zqreadersmark/, alice: /zqprivmark/ };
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
  const world = granted(asWorld, 'client-world', ['default', 'second']);
  const alice = granted(asAlice, 'client-alice', ['default', 'second']);
  const raw = { world: await privateOnly(world), alice: await privateOnly(alice), probeWorld: await probe(world), probeAlice: await probe(alice) };
  const answer = rustServedRequested() ? servedNamedOnly(raw, backend === 'rust') : raw;
  if (backend === 'rust' && rustServedRequested()) {
    // A call with no member claim names no grant: the probe is refused, which the write check reads as owner-only
    // (persistence/page-visibility.ts authorizePageVisibility), so it fails closed.
    expect(await reason(() => asWorld(() => engine.readWriteVisibilityProbe('default', 'people/jane-doe')))).toBe('source_not_granted');
  }
  expect(answer.world.default).toEqual(['companies/globex-zqprivmark-3', 'people/jane-zqprivmark', 'people/jane-zqreadersmark']);
  expect(answer.world.federated).toEqual(['companies/globex-zqprivmark-3', 'people/jane-zqreadersmark']);
  expect(answer.alice.default).not.toContain('people/jane-zqreadersmark');
  return answer;
});

parityTest('a remote caller reads guest marks, identity decisions and restricted identity members as the in-process read does', {
  methods: ['putPage', 'sealChunks', 'setPageAliases', 'addLink', 'setConfig', 'getPage', 'insertGuestMark', 'readGuestMarks',
    'applyIdentityDecisions', 'listIdentityDecisions', 'listRestrictedIdentityMembers'],
  timeout: 240_000,
}, async (engine: BrainEngine, backend) => {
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
  const answer = { world: await read(granted(asWorld, 'client-world', ['default'])), alice: await read(granted(asAlice, 'client-alice', ['default'])) };
  if (backend === 'rust' && rustServedRequested()) {
    // With no member claim no page is in the caller's grant, so the server refuses the whole call and stamps nothing.
    expect(await reason(() => asWorld(() => engine.readGuestMarks(readable)))).toBe('read_out_of_scope');
  }
  expect(answer.world.marks.map(m => m.page)).toEqual([0]);
  expect(answer.world.restricted.map(r => r.slug)).toEqual(['people/jane-zqprivmark', 'people/jane-zqreadersmark']);
  return answer;
});

parityTest('a remote caller reads exact-identity and name-variant candidates and the relational title seed as the in-process read does', {
  methods: ['putPage', 'sealChunks', 'setPageAliases', 'addLink', 'setConfig', 'listExactIdentityCandidates', 'listNameVariantCandidates',
    'listNameVariantCardCandidates', 'readSeedTitleSlugs'],
  timeout: 240_000,
}, async (engine: BrainEngine, backend) => {
  await seedEntityBrain(engine);
  await engine.putPage('people/jane-mail', { type: 'person', title: 'Jane Mail', compiled_truth: 'Mail.', timeline: '', frontmatter: { email: 'jane@example.com' } });
  await engine.putPage('people/jane-mail-zqprivmark', { type: 'person', title: 'Jane Mail', compiled_truth: 'zqprivmark.', timeline: '',
    frontmatter: { email: 'jane@example.com', visibility: 'private' } });
  // A readers-only meeting: a title seed for alice (a named reader), none for the world caller.
  await engine.putPage('meetings/2026-01-03-zqreadersmark', { type: 'meeting', title: 'Acme sync zqreadersmark',
    compiled_truth: 'Readers meeting with [Acme](companies/acme). zqreadersmark.', timeline: '', frontmatter: { readable_by: ['alice-example'] } });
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
      readers: sorted(await as(() => engine.readSeedTitleSlugs('default', ['meeting'], 'Acme sync zqreadersmark'))),
    },
  });
  const answer = { world: await read(granted(asWorld, 'client-world', ['default'])), alice: await read(granted(asAlice, 'client-alice', ['default'])) };
  if (rustServedRequested()) {
    // A named difference (internal/docs/research/served-remote-proof-overrides.tsv, privacy floor): the server keeps its privacy floor
    // when the client turns the flag off (remote-arg-scope.ts listExactIdentityCandidates, listNameVariantCardCandidates), so
    // the served lists hold no page the caller may not read, where the in-process ones (not caller-scoped) do. The title
    // seed is a second named difference (readSeedTitleSlugs). Both sides are then cut to the rows the caller may read and
    // compared as is: served drops nothing the caller may read.
    const served = backend === 'rust';
    for (const who of ['world', 'alice'] as const) {
      const at = answer[who];
      const hidden = (rows: ReadonlyArray<{ slug?: unknown }>) => rows.filter(r => UNREADABLE[who].test(String(r.slug))).length;
      const counts = { exactKeepPrivate: hidden(at.exactKeepPrivate), cardsKeepPrivate: hidden(at.cardsKeepPrivate) };
      // The relational title seed (readSeedTitleSlugs, its own named difference): the server reads it under the caller's
      // page policy (remote-arg-scope.ts readSeedTitleSlugs, privacy `caller`), so a private meeting is no seed for either
      // caller and a readers-only meeting is none for the world caller. Every seed list is counted before any is cut.
      const unreadable = (slugs: readonly string[]) => slugs.filter(s => UNREADABLE[who].test(s)).length;
      const seedHidden = { open: unreadable(at.seed.open), hidden: unreadable(at.seed.hidden), readers: unreadable(at.seed.readers) };
      if (served) {
        expect({ who, ...counts, seedHidden }).toEqual({ who, exactKeepPrivate: 0, cardsKeepPrivate: 0, seedHidden: { open: 0, hidden: 0, readers: 0 } });
      } else {
        expect({ who, exact: counts.exactKeepPrivate > 0, cards: counts.cardsKeepPrivate > 0, seedHidden })
          .toEqual({ who, exact: true, cards: true, seedHidden: { open: 0, hidden: 1, readers: who === 'world' ? 1 : 0 } });
      }
      for (const k of ['exact', 'exactKeepPrivate', 'variants', 'cards', 'cardsKeepPrivate'] as const) {
        (at as Record<string, unknown>)[k] = (at[k] as Array<Record<string, unknown>>).filter(r => !UNREADABLE[who].test(String(r.slug)));
      }
      const readable = (slugs: readonly string[]) => slugs.filter(s => !UNREADABLE[who].test(s));
      at.seed = { open: readable(at.seed.open), hidden: readable(at.seed.hidden), readers: readable(at.seed.readers) };
    }
  }
  if (backend === 'rust' && rustServedRequested()) {
    // With no member claim no source is granted: the server reads no candidate.
    expect(await asWorld(() => engine.listNameVariantCardCandidates('default', q, { excludePrivate: true }))).toEqual([]);
  }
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

/** The tool result as a remote caller sees it, without per-arm fields: its JSON (or text), or its error. */
function reply(out: { isError?: boolean; content?: Array<{ text?: string }> }): unknown {
  const text = (out.content ?? []).map(c => c.text ?? '').join('\n');
  if (out.isError === true) return { error: text };
  let body: unknown;
  try { body = JSON.parse(text.split('\n')[0]!); } catch { return { text }; }
  // Clock-derived fields and the stamp's save date differ from arm to arm; everything else must match byte for byte.
  const clock = new Set([...PER_ARM, 'effective_date', 'updated_at_iso', 'chunk_id', 'deleted_at', 'ingested_at', 'salience_touched_at',
    'content_hash', 'revision', 'knowledge_revision', 'text_projection_revision', 'score']);
  const strip = (v: unknown): unknown => typeof v === 'string' ? v.replace(/saved \d{4}-\d{2}-\d{2}/g, 'saved <date>')
    : Array.isArray(v) ? v.map(strip)
    : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).filter(([k]) => !clock.has(k)).map(([k, x]) => [k, strip(x)])) : v;
  return strip(body);
}

parityTest('a remote member reads guest notes through get_page, search and list_pages, a soft-deleted one included, as the in-process read does', {
  methods: ['putPage', 'insertGuestMark', 'softDeletePage', 'readGuestMarks'],
  timeout: 240_000,
}, async (engine: BrainEngine, backend) => {
  // The guest-note fixture of guest-note-save.test.ts: a broker token listed on the guest source saves two notes for bob-example.
  for (const id of ['alice-example', 'bob-example']) await addMember(engine, id);
  await addGroup(engine, 'team-a', ['bob-example']);
  await setOwner(engine, 'alice-example');
  await createSource(engine, backend, 'guests');
  const actsFor = ['member:bob-example', 'group:team-a', 'guest'];
  const minted = await mintLegacyToken(engine, { name: 'broker', scopes: ['read', 'write'], takesHolders: ['world'], sourceGrant: ['guests'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { mayActFor: actsFor });
  await initGuestSource(engine, 'guests', [`legacy_token:${minted.id}`]);
  const broker = { token: minted.token, clientId: 'broker', clientName: 'broker', principal: { kind: 'legacy_token', id: minted.id }, member: null,
    mayActFor: actsFor, readsUnscoped: true, scopes: ['read', 'write'], sourceId: 'guests', allowedSources: ['guests'], hasSourceGrant: true,
    takesHoldersAllowList: ['world'], attest: null };
  for (const [slug, title] of [['notes/guest-live', 'Guest live'], ['notes/guest-gone', 'Guest gone']] as const) {
    const content = ['---', 'type: note', `title: ${title}`, 'readable_by: [alice-example, bob-example]', 'guest_group: team-a', 'guest_sender: Bob Example',
      'saved_at: 2026-11-13T10:00:00Z', '---', '# A note', '', 'Bob wrote this zqguestnote.'].join('\n');
    const put = await dispatchToolCall(engine, 'put_page', { slug, content }, { remote: true, transport: 'http', auth: broker, sourceId: 'guests',
      takesHoldersAllowList: ['world'], onBehalfOf: { header: 'bob-example' }, guest: { requestMeta: { guest: { sender_label: 'Bob Example', group: 'team-a' } } } } as never);
    expect(put.isError ?? false).toBe(false);
  }
  await engine.softDeletePage('notes/guest-gone', { sourceId: 'guests' });
  // bob-example reads on the stdio member path, the path labelled-only-reads.test.ts uses for a remote member.
  const call = async (op: string, params: Record<string, unknown>) => reply(await dispatchToolCall(engine, op, params,
    { remote: true, transport: 'stdio', sourceId: 'guests', stdioMember: 'bob-example' } as never));
  const answer = {
    live: await call('get_page', { slug: 'notes/guest-live' }),
    gone: await call('get_page', { slug: 'notes/guest-gone', include_deleted: true }),
    search: await call('search', { query: 'zqguestnote' }),
    list: await call('list_pages', { include_deleted: true }),
  };
  return answer;
});
