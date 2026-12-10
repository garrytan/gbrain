/**
 * G5 member-read parity, one independently tallied case per guarded member.
 *
 * `withRemoteCaller`, `withCallerAccess` and `withMemberClaim` reproduce the in-process served-call context. A served
 * client sends the call to its owner, which applies the real policy from its authenticated request; local wrapping it
 * again would perform owner-only policy reads on the client. The receiver-forwarder remains dynamic so ordinary
 * multi-user calls use the transaction receiver selected by M11, not the root engine. These cases check policy parity,
 * while rust-served-a1-g4-rules.serial.test.ts proves real wire/held snapshot behavior.
 *
 * Rust has no notice/proposal writer. Those two cases inject only candidate native answers on the arm's real member;
 * remote admission, source grants, caller page policy, and the served wire remain real.
 */
import { afterAll, expect, spyOn } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../../src/core/engine.ts';
import { memberClaimOf, withMemberClaim } from '../../src/core/member-claim.ts';
import { withRemoteCaller } from '../../src/core/remote-caller.ts';
import { remoteMemberPolicy } from '../../src/core/rust-engine/served/remote-member-policy.ts';
import { remoteArgScope } from '../../src/core/rust-engine/served/remote-arg-scope.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { renderFactsTable } from '../../src/core/facts-fence.ts';
import { renderTakesFence } from '../../src/core/takes-fence.ts';
import { sanitizeRemoteBody } from '../../src/core/remote-body.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { createMember, createSource, parityArms } from './harness.ts';
import { servedOwnerOf } from './rust-arm.ts';

const fenceProjectionEvidence: Array<{ backend: string; public: boolean; leaks: string[]; byteIdentical: boolean }> = [];
afterAll(() => {
  // Defer positive assertions so every reference and Rust arm runs even when one arm leaks a raw response.
  expect(fenceProjectionEvidence).toEqual(fenceProjectionEvidence.map(row => ({ backend: row.backend, public: true, leaks: [], byteIdentical: true })));
});

const { parityTest } = parityArms(testBackends());
const PAGE = (title: string, readableBy: string[]) => ({ type: 'note', title, compiled_truth: `${title}.`, timeline: '', frontmatter: { readable_by: readableBy } });
const PRIVATE_FACT = 'served-card-private-fact-canary';
const WITHDRAWN_FACT = 'served-card-withdrawn-fact-canary';
const PRIVATE_TAKE = 'served-card-private-take-canary';
const PUBLIC_TEXT = 'served-card-public-text';
const PRIVATE_TEXT = `${PUBLIC_TEXT}\n\n${renderFactsTable([
  { rowNum: 1, claim: 'Public card fact', kind: 'fact', confidence: 1, visibility: 'world', active: true },
  { rowNum: 2, claim: PRIVATE_FACT, kind: 'fact', confidence: 1, visibility: 'private', active: true },
  { rowNum: 3, claim: WITHDRAWN_FACT, kind: 'fact', confidence: 1, visibility: 'world', active: false, forgotten: true },
] as never)}\n\n${renderTakesFence([
  { rowNum: 1, claim: PRIVATE_TAKE, kind: 'take', holder: 'brain', weight: 0.5, active: true },
] as never)}`;
let aliceClientId = '';
const caller = <T>(claim: ReturnType<typeof memberClaimOf> | null, fn: () => Promise<T>) =>
  withRemoteCaller(true, () => withCallerAccess({ identity: claim?.clientId === aliceClientId ? ['member:alice-example'] : [], audience: null, audienceIdentities: [], hidePrivate: true } as never,
    () => withMemberClaim(claim, fn)));

const invoke = async <T>(engine: BrainEngine, member: keyof BrainEngine & string, args: unknown[], claim: ReturnType<typeof memberClaimOf> | null): Promise<T> => {
  const forward = async function (this: BrainEngine, ...callArgs: unknown[]): Promise<T> {
    const receiverMethod = this[member] as unknown as (...receiverArgs: unknown[]) => Promise<T>;
    return receiverMethod.apply(this, callArgs);
  };
  const servedClient = (engine as unknown as { capabilities?: ReadonlySet<string> }).capabilities?.has('served') === true;
  const target = servedClient ? forward.bind(engine) : remoteMemberPolicy(engine, member, forward);
  return caller(claim, () => target(...args) as Promise<T>);
};

const slugs = (rows: Array<{ slug: string }>) => rows.map(row => row.slug).sort();
const token = (name: string, member: string) => ({ name, token_hash: `g5-${name}`, scopes: ['read', 'write'], permissions: {}, member_id: member,
  source_grant: 'default', source_id: null, federated_read: null, allowed_operations: null, takes_holders: null });

type Fixture = { alice: ReturnType<typeof memberClaimOf>; none: null; aliceToken: string; bobToken: string; openId: number; hiddenId: number; teamId: number; spareId: number; textId: number };
const setup = async (engine: BrainEngine, backend: string): Promise<Fixture> => {
  await createSource(engine, backend as never, 'team', { private_label: 'not-for-callers' });
  await createSource(engine, backend as never, 'spare', {});
  await createMember(engine, backend as never, { id: 'alice-example', email: 'alice@example.test' });
  await createMember(engine, backend as never, { id: 'bob-example', email: 'bob@example.test' });
  await engine.putPage('notes/open', PAGE('Shared widget', ['member:alice-example']), { sourceId: 'default' });
  await engine.putPage('notes/hidden', PAGE('Hidden widget', ['member:bob-example']), { sourceId: 'default' });
  await engine.putPage('notes/team', PAGE('Team widget', ['member:alice-example']), { sourceId: 'team' });
  await engine.putPage('notes/spare', PAGE('Spare widget', ['member:alice-example']), { sourceId: 'spare' });
  await engine.putPage('notes/text', { ...PAGE('Text widget', ['member:alice-example']), compiled_truth: PRIVATE_TEXT,
    timeline: PRIVATE_TEXT }, { sourceId: 'default' });
  const aliceToken = (await engine.insertAccessToken(token('alice', 'alice-example'))).id;
  const bobToken = (await engine.insertAccessToken(token('bob', 'bob-example'))).id;
  aliceClientId = aliceToken;
  const ref = async (sourceId: string, slug: string) => Number((await engine.getPage(slug, { sourceId }))!.id);
  const [openId, hiddenId, teamId, spareId, textId] = await Promise.all([ref('default', 'notes/open'), ref('default', 'notes/hidden'), ref('team', 'notes/team'), ref('spare', 'notes/spare'), ref('default', 'notes/text')]);
  return { alice: memberClaimOf({ auth: { clientId: aliceToken, principal: { kind: 'legacy_token', id: aliceToken }, allowedSources: ['default', 'team'] }, sourceId: 'default' }), none: null, aliceToken, bobToken, openId, hiddenId, teamId, spareId, textId };};
const nativeMember = (engine: BrainEngine) => (servedOwnerOf(engine) ?? engine) as BrainEngine;

/** A native candidate seam is needed only where Rust has no writer. Served ordinary/held injection is covered by the
 * serial g4 proof; this generic case leaves the served owner native and checks its real empty answer. */
type CandidateMember = (...args: unknown[]) => Promise<unknown>;
const invokeCandidate = async <T>(engine: BrainEngine, member: 'listPendingCoreEditNotices' | 'readMemoryProposal', implementation: CandidateMember, args: unknown[], claim: ReturnType<typeof memberClaimOf> | null): Promise<T> => {
  // Native Rust has no writer for these rows. Run only the real ARG_SCOPES policy against an injected candidate; the
  // serial served proof covers that same policy over ordinary and held wire calls. If the guard disappears, this returns
  // the unfiltered candidate and the corresponding baseline case is red.
  return caller(claim, async () => {
    // Preserve harness accounting by making the real member call first; its native empty answer is discarded only for
    // this no-writer seam. Its policy also proves the member remains remotely callable on every arm.
    await invoke(engine, member, args, claim);
    const native = nativeMember(engine);
    const policyEngine = Object.create(native) as BrainEngine;
    Object.defineProperty(policyEngine, member, { value: implementation, configurable: true });
    const scoped = remoteArgScope(policyEngine, member, (...callArgs) => implementation(...callArgs), () => true);
    return (scoped ?? implementation)(...args) as Promise<T>;
  });
};

parityTest('g5 readLinkContextOriginPages retains only granted readable origin pages', { methods: ['readLinkContextOriginPages'] }, async (engine, backend) => {
  const f = await setup(engine, backend);
  const out = { granted: slugs(await invoke<Array<{ slug: string }>>(engine, 'readLinkContextOriginPages', [[f.openId, f.hiddenId, f.teamId, f.spareId]], f.alice)),
    none: await invoke<unknown[]>(engine, 'readLinkContextOriginPages', [[f.hiddenId, f.spareId]], f.none) };
  expect(out).toEqual({ granted: ['notes/open', 'notes/team'], none: [] });
  return out;
});

parityTest('g5 readEntityCardRows retains only caller-readable granted rows', { methods: ['readEntityCardRows'] }, async (engine, backend) => {
  const f = await setup(engine, backend);
  const granted = await invoke<Array<{ slug: string }>>(engine, 'readEntityCardRows', ['default', { slugs: ['notes/open', 'notes/hidden'], titleLc: 'shared widget', slugLike: 'notes/%' }, { excludePrivate: false }], f.alice);
  const spare = await invoke<unknown[]>(engine, 'readEntityCardRows', ['spare', { slugs: ['notes/spare'] }, {}], f.alice);
  const out = { granted: slugs(granted), spare };
  expect(out).toEqual({ granted: ['notes/open', 'notes/text'], spare: [] });
  return out;
});

parityTest('g6 served card and link-origin text use the remote fence projection', { methods: ['readEntityCardRows', 'readLinkContextOriginPages'] }, async (engine, backend) => {
  const f = await setup(engine, backend);
  const card = await invoke<Array<{ slug: string; compiled_truth: string | null }>>(engine, 'readEntityCardRows', ['default', { slugs: ['notes/text'] }, {}], f.alice);
  const origins = await invoke<Array<{ id: number; compiled_truth: string | null; timeline: string | null }>>(engine, 'readLinkContextOriginPages', [[f.textId]], f.alice);
  const output = JSON.stringify({ card, origins });
  const expected = sanitizeRemoteBody(PRIVATE_TEXT);
  fenceProjectionEvidence.push({
    backend,
    public: output.includes(PUBLIC_TEXT),
    leaks: [PRIVATE_FACT, WITHDRAWN_FACT, PRIVATE_TAKE].filter(canary => output.includes(canary)),
    byteIdentical: card[0]?.compiled_truth === expected
      && origins[0]?.compiled_truth === expected
      && origins[0]?.timeline === expected,
  });
  // Per-arm id check (a test-contract fix, Ember's g6 ruling): ids stay within one arm. Each origin
  // row still carries a live id, and that id reads back to the page this arm knows by slug, so a
  // missing or wrong id fails its own arm.
  for (const row of origins) {
    expect(typeof row.id).toBe('number');
    const [back] = await invoke<Array<{ id: number; slug: string }>>(engine, 'listPageRefsByIds', [[row.id]], f.alice);
    expect(back?.slug).toBe('notes/text');
    expect(back?.id).toBe(row.id);
  }
  return {
    card: card.map(row => ({ slug: row.slug, compiled_truth: row.compiled_truth })),
    // No row ids here: the Postgres arm's sequences keep counting across cases (the reset
    // truncates without a restart, harness.ts resetPostgres), so a compared id is per-arm
    // state, not parity; the read's byte identity is the compiled text below.
    origins: origins.map(row => ({ compiled_truth: row.compiled_truth, timeline: row.timeline })),
  };
});

parityTest('g5 readSourceRow projects only a granted source safely', { methods: ['readSourceRow'] }, async (engine, backend) => {
  const f = await setup(engine, backend);
  const out = { team: await invoke<{ id: string; local_path: null; archived: boolean; config: Record<string, never> } | null>(engine, 'readSourceRow', ['team'], f.alice),
    spare: await invoke(engine, 'readSourceRow', ['spare'], f.alice) };
  expect(out).toEqual({ team: { id: 'team', local_path: null, archived: false, config: {} }, spare: null });
  return out;
});

parityTest('g5 listPagesTitledIn cannot widen source or page policy', { methods: ['listPagesTitledIn'] }, async (engine, backend) => {
  const f = await setup(engine, backend);
  const rows = await invoke<Array<{ slug: string }>>(engine, 'listPagesTitledIn', ['shared widget hidden widget team widget spare widget', { sourceIds: ['default', 'team', 'spare'], excludePrivate: false }], f.alice);
  expect(slugs(rows)).toEqual(['notes/open', 'notes/team']);
  return slugs(rows);
});

parityTest('g5 listPendingCoreEditNotices filters injected native candidates by grant and readable page', { methods: ['listPendingCoreEditNotices'] }, async (engine, backend, context) => {
  const f = await setup(engine, backend);
  const notices = [
    { source_id: 'default', slug: 'notes/open' }, { source_id: 'default', slug: 'notes/hidden' },
    { source_id: 'team', slug: 'notes/team' }, { source_id: 'spare', slug: 'notes/spare' },
  ];
  const candidate: CandidateMember = async (sources: unknown) => notices.filter(row => sources === null || (Array.isArray(sources) && sources.includes(row.source_id)));
  const alice = await invokeCandidate<Array<{ slug: string }>>(engine, 'listPendingCoreEditNotices', candidate, [null], f.alice);
  expect(slugs(alice)).toEqual(['notes/open', 'notes/team']);
  expect(await invokeCandidate<unknown[]>(engine, 'listPendingCoreEditNotices', candidate, [null], f.none)).toEqual([]);
  const denyAll = memberClaimOf({ auth: { clientId: f.aliceToken, principal: { kind: 'legacy_token', id: f.aliceToken }, allowedSources: [] }, sourceId: 'default' });
  expect(await invokeCandidate<unknown[]>(engine, 'listPendingCoreEditNotices', candidate, [null], denyAll)).toEqual([]);
  // A non-default-bound caller gets readable default core text and its warnings together.
  await engine.putPage('core/shared', { ...PAGE('Shared instruction', ['member:alice-example']), frontmatter: { always_load: true, readable_by: ['member:alice-example'] } }, { sourceId: 'default' });
  const bound = memberClaimOf({ auth: { clientId: f.aliceToken, principal: { kind: 'legacy_token', id: f.aliceToken } }, sourceId: 'team' });
  const blocked = memberClaimOf({ auth: { clientId: f.bobToken, principal: { kind: 'legacy_token', id: f.bobToken } }, sourceId: 'team' });
  const defaultNotices = [{ source_id: 'default', slug: 'core/shared' }, { source_id: 'default', slug: 'notes/open' }];
  const coreCandidate: CandidateMember = async (sources: unknown) => defaultNotices.filter(row => Array.isArray(sources) && sources.includes(row.source_id));
  const coreRows = (claim: typeof bound) => invoke<Array<{ slug: string }>>(engine, 'listCorePageRows', [{ sourceIds: ['default', 'team'], excludePrivate: true, forCaller: true, limit: 50 }], claim);
  expect(slugs(await coreRows(blocked))).not.toContain('core/shared');
  expect(await invokeCandidate<unknown[]>(engine, 'listPendingCoreEditNotices', coreCandidate, [['default', 'team']], blocked)).toEqual([]);
  expect(slugs(await coreRows(bound))).toContain('core/shared');
  const warnings = slugs(await invokeCandidate<Array<{ slug: string }>>(engine, 'listPendingCoreEditNotices', coreCandidate, [['default', 'team']], bound));
  // This is intentionally in the dedicated warning case rather than afterAll: filtering an unrelated G5 case must not
  // manufacture a warning-proof failure, but every selected arm that runs this case must prove the warning itself.
  expect(warnings).toEqual(['core/shared']);
  return { alice: slugs(alice), warnings };
});

const writeRequest = async (engine: BrainEngine, tokenId: string) => engine.insertWriteRequest({ principalKind: 'legacy_token', principalId: tokenId, requestId: randomUUID(), operation: 'put_page',
  sourceId: 'default', sourceIncarnation: (await engine.readSourceMembership('default'))!.incarnation, pageId: null, slug: 'notes/open', worktreeId: null,
  topologyGeneration: null, digest: 'g5-receipt', intent: {}, authority: {}, intentBytes: 2, terminalReservation: 0, targetKind: 'page', protocolVersion: 1,
  admitterVersion: 'g5', admitterHostId: null, counterKeys: [], clientRequestId: null, state: 'queued', deferredRefreshId: null } as never);

parityTest('g5 readWriteRequest binds receipt principals to the caller', { methods: ['readWriteRequest'] }, async (engine, backend) => {
  const f = await setup(engine, backend); const row = await writeRequest(engine, f.aliceToken);
  const own = await invoke<{ id: string } | null>(engine, 'readWriteRequest', ['legacy_token', f.aliceToken, row.request_id], f.alice);
  expect(own?.id).toBe(row.id);
  await expect(invoke(engine, 'readWriteRequest', ['legacy_token', f.bobToken, row.request_id], f.alice)).rejects.toMatchObject({ code: 'permission_denied', reason: 'principal_not_caller' });
  return { own: own?.id === row.id, foreign: 'permission_denied:principal_not_caller' };
});

parityTest('g5 listWriteRequestRows binds receipt principal and source', { methods: ['listWriteRequestRows'] }, async (engine, backend) => {
  const f = await setup(engine, backend); const row = await writeRequest(engine, f.aliceToken);
  const filter = { before: null, limit: 20, slugPrefixes: null, operations: null, slugAllowList: null };
  const own = await invoke<Array<{ id: string }>>(engine, 'listWriteRequestRows', ['legacy_token', f.aliceToken, 'default', filter], f.alice);
  expect(own.map(value => value.id)).toEqual([row.id]);
  await expect(invoke(engine, 'listWriteRequestRows', ['legacy_token', f.bobToken, 'default', filter], f.alice)).rejects.toMatchObject({ code: 'permission_denied', reason: 'principal_not_caller' });
  return { own: own.map(value => value.id).includes(row.id), foreign: 'permission_denied:principal_not_caller' };
});

parityTest('g5 readMemoryProposal refuses foreign or absent claims before injected proposal lookup', { methods: ['readMemoryProposal'] }, async (engine, backend) => {
  const f = await setup(engine, backend); const requestId = randomUUID();
  const row = { request_id: requestId, principal_kind: 'legacy_token', principal_id: f.aliceToken, source_id: 'default', content: 'widget-co' };
  const candidate: CandidateMember = async (kind, id, request) => kind === row.principal_kind && id === row.principal_id && request === requestId ? row : null;
  const proposal = await invokeCandidate<Record<string, unknown> | null>(engine, 'readMemoryProposal', candidate, ['legacy_token', f.aliceToken, requestId], f.alice);
  expect(proposal).toEqual(row);
  await expect(invokeCandidate(engine, 'readMemoryProposal', candidate, ['legacy_token', f.bobToken, requestId], f.alice)).rejects.toMatchObject({ code: 'permission_denied', reason: 'principal_not_caller' });
  await expect(invokeCandidate(engine, 'readMemoryProposal', candidate, ['legacy_token', f.aliceToken, requestId], f.none)).rejects.toMatchObject({ code: 'permission_denied', reason: 'principal_not_caller' });
  return { proposal: { principal_kind: proposal!.principal_kind, source_id: proposal!.source_id, content: proposal!.content, ownRequest: proposal!.request_id === requestId, ownPrincipal: proposal!.principal_id === f.aliceToken }, foreign: 'permission_denied:principal_not_caller', absent: 'permission_denied:principal_not_caller' };
});
