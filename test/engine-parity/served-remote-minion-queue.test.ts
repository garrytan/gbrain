/**
 * BrainEngine parity: the pinned-question list and the cycle-lock rows as a remote caller's operations reach them, over the
 * served wire (listPinnedQuestions, readCycleLocks).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every arm (PGLite; Postgres with DATABASE_URL; the Rust arm, embedded or served) listPinnedQuestions,
 *    called by a remote caller bound to the brain owner (the only remote caller production lets reach it on the default privacy
 *    floor: questions/service.ts requireOwnerCapable), and readCycleLocks, called by a remote caller with no identity and by the
 *    remote member alice-example, answer what PGLite answers in process for the same caller. The world and alice-example are
 *    refused question_owner_only by production on every arm and by the served guard for the member itself; a call with no
 *    member claim lists no pin over the served wire. Pins: every source, one source or a source list, the states filter, with and
 *    without archived pins, an empty source list, a source no pin belongs to, and the page-readable list the pin service
 *    builds (listPins with readablePage) over an open page, a private page, a readers-only page, a page in another source and
 *    a pin whose page does not exist. Lock rows: by id, by ids, stale, all, an id no lock has and an empty id list.
 *  - Regression: a served answer that differs from the in-process one (a pin dropped, added or reordered, a lock row missing
 *    or a stale one kept, a private question page's pin shown to a caller that may not read it) fails the harness comparison;
 *    a refusal fails the case.
 *  - Why existing coverage misses it: collate-store-listings and cycle-locks call these members on the arm's own engine, and no
 *    served case calls them with a remote caller (internal/docs/research/served-remote-proof-inventory.tsv).
 *  - Seam: none. Pins are written with insertPinnedQuestion and locks with acquireCycleLock; the reads run inside
 *    withRemoteCaller. Neither member is page-scoped (the queue and the lock table belong to the brain), so the open / private /
 *    readers split applies only to the question pages the readable-pin list judges. Ids, times, fences and lease tokens differ per
 *    arm, so answers carry the slug, source and holder instead. A lock row's age is made with a negative TTL, never by sleeping.
 */
import { expect } from 'bun:test';
import type { BrainEngine, CycleLockRow } from '../../src/core/engine.ts';
import { requireOwnerCapable } from '../../src/core/questions/service.ts';
import { listPins, toPinRow } from '../../src/core/questions/store.ts';
import { memberClaimOf, withMemberClaim, type MemberClaim } from '../../src/core/member-claim.ts';
import { withRemoteCaller } from '../../src/core/remote-caller.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { noGrantFederatedScope } from '../../src/core/source-resolver.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { createSource, parityArms, sorted } from './harness.ts';
import { rustServedRequested } from './rust-arm.ts';

const { parityTest } = parityArms(testBackends());

/** A remote caller with no identity, and the member alice-example (a named reader of the `readable_by` pages); privacy on for both. */
const asWorld = <T>(fn: () => Promise<T>) => withRemoteCaller(true, () => withCallerAccess({ identity: [], hidePrivate: true }, fn));
const asAlice = <T>(fn: () => Promise<T>) => withRemoteCaller(true, () => withCallerAccess({ identity: ['member:alice-example'], hidePrivate: true }, fn));
type As = typeof asWorld;
/**
 * A remote caller whose credential is bound to the brain owner (GST-2059: CallerAccess.owner), privacy on. Production lets
 * only this remote caller reach the pin list on the default privacy floor (questions/service.ts requireOwnerCapable).
 */
const asOwner: As = fn => withRemoteCaller(true, () => withCallerAccess({ identity: ['member:owner-example'], hidePrivate: true, owner: true }, fn));

/** The error code and reason of a refused read, or `answered`. */
const refusal = async (fn: () => Promise<unknown>) => {
  try { await fn(); return 'answered'; } catch (e) {
    const err = e as { code?: string; reason?: string };
    return { code: err.code, reason: err.reason };
  }
};
/**
 * Production's own check for the pin ops, as a remote caller with no owner binding reaches it (questions/service.ts:56-66
 * requireOwnerCapable): on the default privacy floor it refuses before any pin is read. The served guard mirrors it.
 */
const productionRefusal = (engine: BrainEngine, as: As, clientId: string) => as(() => refusal(() =>
  requireOwnerCapable({ engine, remote: true, sourceId: 'default', auth: { clientId } } as never, 'questions_list', ['gbrain', 'questions', 'list'])));

/**
 * The claim a remote operation sends (operation-load.ts: memberClaimOf of its context): an HTTP client with no source grant,
 * acting in `default`, with the federated set the server computes for it (serve-http-mcp.ts noGrantFederatedScope).
 */
const claimOf = async (engine: BrainEngine, clientId: string): Promise<MemberClaim> => memberClaimOf({ auth: { clientId }, sourceId: 'default',
  localFederatedSourceIds: await noGrantFederatedScope(engine, false, 'default') });
const claimed = (as: As, c: MemberClaim): As => fn => as(() => withMemberClaim(c, fn));

const NOTE = { type: 'note' as const, title: 'Question', compiled_truth: 'A question page.', timeline: '' };

parityTest('a remote caller lists pinned questions of open, private, readers-only, other-source and missing pages as the in-process read does', {
  methods: ['putPage', 'insertPinnedQuestion', 'getPage', 'listPinnedQuestions'],
  timeout: 240_000,
}, async (engine: BrainEngine, backend) => {
  await createSource(engine, backend, 'second');
  await engine.putPage('questions/open', { ...NOTE, frontmatter: {} });
  await engine.putPage('questions/private', { ...NOTE, frontmatter: { visibility: 'private' } });
  await engine.putPage('questions/readers', { ...NOTE, frontmatter: { readable_by: ['alice-example'] } });
  await engine.putPage('questions/other', { ...NOTE, frontmatter: {} }, { sourceId: 'second' });
  const pins: Array<[string, string, string, string]> = [
    ['default', 'questions/open', 'active', 'publish'], ['default', 'questions/private', 'active', 'publish'],
    ['default', 'questions/readers', 'inactive', 'draft'], ['default', 'questions/missing', 'archived', 'publish'],
    ['second', 'questions/other', 'active', 'draft'], ['second', 'questions/gone', 'inactive', 'publish'],
  ];
  for (const [sourceId, slug, state, publishMode] of pins) {
    const inserted = await engine.insertPinnedQuestion({
      sourceId, slug, question: `What is ${slug}?`, scopeSlugPrefix: sourceId === 'second' ? 'notes/' : null, scopeEntity: slug.endsWith('readers') ? 'people/jane-doe' : null,
      state, inactiveReason: state === 'inactive' ? 'awaiting_consent' : null, publishMode, createdBy: 'test',
    });
    expect(inserted).not.toBeNull();
  }
  // Rows without the engine-assigned id and the clocks (created, archived, attempted, refreshed, lease, watermark),
  // read through toPinRow, the serializer every pins consumer (listPins -> questions_list) uses: Postgres returns the
  // BIGINT revision columns as bigint and PGLite as number, and toPinRow makes both a number.
  const view = (rows: Array<Record<string, unknown>>) => sorted(rows.map(toPinRow).map(r => ({
    source_id: r.source_id, slug: r.slug, question: r.question, scope_slug_prefix: r.scope_slug_prefix, scope_entity: r.scope_entity,
    state: r.state, inactive_reason: r.inactive_reason, publish_mode: r.publish_mode, created_by: r.created_by, revision: r.revision,
    answer_revision: r.answer_revision, answer: r.answer, refresh_attempts: r.refresh_attempts, origin: r.origin,
    archived: r.archived_at !== null && r.archived_at !== undefined,
  })), r => `${r.source_id}/${r.slug}`);
  // The owner's credential holds a token grant of both sources (auth.allowedSources), so its claim names both.
  const ownerClaim = memberClaimOf({ auth: { clientId: 'client-owner', allowedSources: ['default', 'second'] }, sourceId: 'default' });
  const read = async (as: As) => ({
    all: view(await as(() => engine.listPinnedQuestions({}))),
    live: view(await as(() => engine.listPinnedQuestions({ includeArchived: false }))),
    withArchived: view(await as(() => engine.listPinnedQuestions({ includeArchived: true }))),
    defaultSource: view(await as(() => engine.listPinnedQuestions({ sourceIds: ['default'], includeArchived: true }))),
    secondSource: view(await as(() => engine.listPinnedQuestions({ sourceIds: ['second'] }))),
    sourceList: view(await as(() => engine.listPinnedQuestions({ sourceIds: ['default', 'second'], states: ['active'] }))),
    states: view(await as(() => engine.listPinnedQuestions({ states: ['inactive', 'archived'] }))),
    archivedOnly: view(await as(() => engine.listPinnedQuestions({ states: ['archived'], includeArchived: true }))),
    noSources: view(await as(() => engine.listPinnedQuestions({ sourceIds: [] }))),
    otherSource: view(await as(() => engine.listPinnedQuestions({ sourceIds: ['nowhere'] }))),
    // The pin service lists only the pins whose question page the caller may read (listPins reads each page under the privacy
    // flag), over the sources listQuestions sends for a remote caller with no source grant: its own (questions/service.ts).
    readable: sorted((await as(() => listPins(engine, { sourceIds: ['default'], includeArchived: true, readablePage: true }))).map(p => `${p.source_id}/${p.slug}`)),
    readableOpen: sorted((await as(() => listPins(engine, { sourceIds: ['default'], states: ['active'], readablePage: true }))).map(p => `${p.source_id}/${p.slug}`)),
  });
  const answer = { claim: ownerClaim, owner: await read(claimed(asOwner, ownerClaim)) };
  expect(answer.owner.all.map(p => `${p.source_id}/${p.slug}`)).toEqual(['default/questions/open', 'default/questions/private', 'default/questions/readers', 'second/questions/gone', 'second/questions/other']);
  expect(answer.owner.withArchived).toHaveLength(6);
  expect(answer.owner.all).toHaveLength(5);
  expect(answer.owner.readable).toContain('default/questions/open');
  // The world and alice-example are not bound to the owner: production refuses them before any pin is read, on every arm.
  const claim = { world: await claimOf(engine, 'client-world'), alice: await claimOf(engine, 'client-alice') };
  const refused = { code: 'question_owner_only', reason: undefined };
  expect(await productionRefusal(engine, asWorld, 'client-world')).toEqual(refused);
  expect(await productionRefusal(engine, asAlice, 'client-alice')).toEqual(refused);
  if (backend === 'rust' && rustServedRequested()) {
    // The served guard gives the same refusal for the member itself; with no claim at all it answers no pin, even to the owner.
    const served = { code: 'permission_denied', reason: 'question_owner_only' };
    expect(await refusal(() => claimed(asWorld, claim.world)(() => engine.listPinnedQuestions({})))).toEqual(served);
    expect(await refusal(() => claimed(asAlice, claim.alice)(() => engine.listPinnedQuestions({ includeArchived: true })))).toEqual(served);
    expect(await asOwner(() => engine.listPinnedQuestions({ includeArchived: true }))).toEqual([]);
  }
  return answer;
});

parityTest('a remote caller that names a source outside its grant gets no pinned question whose page is in that source over the served wire', {
  methods: ['putPage', 'insertPinnedQuestion', 'getPage', 'listPinnedQuestions'],
  timeout: 240_000,
}, async (engine: BrainEngine, backend) => {
  // `second` is not federated, so a connection with no source grant acting in `default` holds the grant `default` alone.
  await createSource(engine, backend, 'second');
  await engine.putPage('questions/open', { ...NOTE, frontmatter: {} });
  for (const [sourceId, slug] of [['default', 'questions/open'], ['second', 'questions/other']]) {
    expect(await engine.insertPinnedQuestion({ sourceId, slug, question: `What is ${slug}?`, scopeSlugPrefix: null, scopeEntity: null,
      state: 'active', inactiveReason: null, publishMode: 'publish', createdBy: 'test' })).not.toBeNull();
  }
  // An owner-bound credential with no source grant: production lets it reach the pins, of its grant only.
  const claim = await claimOf(engine, 'client-owner');
  const read = async (as: As) => ({
    // The pin rows themselves, before any page read: the member the server guards.
    rows: sorted((await as(() => engine.listPinnedQuestions({ sourceIds: ['second'], includeArchived: true }))).map(p => `${p.source_id}/${p.slug}`)),
    second: sorted((await as(() => listPins(engine, { sourceIds: ['second'], includeArchived: true, readablePage: true }))).map(p => `${p.source_id}/${p.slug}`)),
    both: sorted((await as(() => listPins(engine, { sourceIds: ['default', 'second'], includeArchived: true, readablePage: true }))).map(p => `${p.source_id}/${p.slug}`)),
  });
  const both = () => read(claimed(asOwner, claim));
  const pageMissing = await both();
  await engine.putPage('questions/other', { ...NOTE, frontmatter: {} }, { sourceId: 'second' });
  const pageHeld = await both();
  expect(claim.allowedSources ?? [claim.sourceId]).toEqual(['default']);
  if (backend === 'rust' && rustServedRequested()) {
    // The server reads the question page only within the grant: `second/questions/other` is never listed, whether its
    // page exists or not, and the granted pin still is.
    for (const at of [pageMissing, pageHeld]) expect(at).toEqual({ rows: [], second: [], both: ['default/questions/open'] });
    expect(pageHeld).toEqual(pageMissing);
    // With no claim the call names no grant, so the server lists no pin at all.
    expect(await asOwner(() => engine.listPinnedQuestions({ sourceIds: ['default', 'second'], includeArchived: true }))).toEqual([]);
  } else {
    // In process there is no server: the page read takes the source it is given, so the held page lists the pin.
    expect([pageMissing.second, pageHeld.second]).toEqual([[], ['second/questions/other']]);
    expect(pageMissing.rows).toEqual(['second/questions/other']);
  }
  return { grant: claim.allowedSources ?? [claim.sourceId] };
});

parityTest('a remote caller reads cycle-lock rows by id, by ids, stale and all, as the in-process read does', {
  methods: ['acquireCycleLock', 'readCycleLocks'],
  timeout: 240_000,
}, async (engine: BrainEngine) => {
  const lease = (pid: number, ttlMinutes = 30) => ({ holderPid: pid, holderHost: `host-${pid}`, acquisitionToken: `00000000-0000-4000-8000-0000000000${pid}`, ttlMinutes, stealGraceSeconds: 0 });
  for (const [id, pid, ttl] of [['gbrain-sync:default', 11, 30], ['gbrain-sync:second', 12, -1], ['gbrain-cycle', 13, 30], ['gbrain-fs:live', 14, -1]] as const) {
    expect(await engine.acquireCycleLock(id, lease(pid, ttl))).not.toBeNull();
  }
  // A row as the engines must agree on it: identity and holder, no clock readings or lease token.
  const view = (rows: CycleLockRow[]) => sorted(rows.map(r => ({ id: r.id, holder_pid: r.holder_pid, holder_host: r.holder_host, token: r.acquisition_token, refreshed: r.last_refreshed_at !== null, clock: r.db_now !== null && r.db_now !== undefined })), r => r.id);
  const read = async (as: As) => ({
    byId: view(await as(() => engine.readCycleLocks({ by: 'id', lockId: 'gbrain-sync:default' }))),
    byIdStale: view(await as(() => engine.readCycleLocks({ by: 'id', lockId: 'gbrain-sync:second' }))),
    byIdMissing: view(await as(() => engine.readCycleLocks({ by: 'id', lockId: 'gbrain-nope' }))),
    byIds: view(await as(() => engine.readCycleLocks({ by: 'ids', lockIds: ['gbrain-cycle', 'gbrain-sync:second', 'gbrain-nope'] }))),
    byNoIds: view(await as(() => engine.readCycleLocks({ by: 'ids', lockIds: [] }))),
    stale: view(await as(() => engine.readCycleLocks({ by: 'stale' }))),
    all: view(await as(() => engine.readCycleLocks({ by: 'all' }))),
  });
  const answer = { world: await read(asWorld), alice: await read(asAlice) };
  expect(answer.world.all.map(r => r.id)).toEqual(['gbrain-cycle', 'gbrain-fs:live', 'gbrain-sync:default', 'gbrain-sync:second']);
  expect(answer.world.stale.map(r => r.id)).toEqual(['gbrain-fs:live', 'gbrain-sync:second']);
  expect(answer.world.byNoIds).toEqual([]);
  return answer;
});
