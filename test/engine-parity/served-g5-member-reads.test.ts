/**
 * G5 member-read parity: each selected engine runs the real `remoteMemberPolicy` wrapper around its own typed member.
 *
 * This is the engine-policy boundary, not authenticated wire transport: `withRemoteCaller`, `withCallerAccess` and
 * `withMemberClaim` supply the served call context that the listener normally sets. The real Rust served frame and held
 * transaction boundary is separately exercised by `rust-served-a1-g4-rules.serial.test.ts`'s g5 cases. Keeping this
 * scenario on the generic `BrainEngine` proves PGLite, Postgres, Rust single-user, and the configured Rust multi-user
 * arms agree on the wrapper's filtering. It does not prove M11's concurrent snapshot atomicity; the existing real served
 * wire and held-transaction cases do that. The forwarding method deliberately retains the policy-selected receiver, so
 * an enabled Rust multi-user arm invokes its transaction handle rather than the root engine.
 *
 * The source and page fixtures use the parity harness, never test-local SQL. Rust has no native writers for core edit
 * notices or memory proposals, so this test deliberately asserts their real empty results rather than installing a seam.
 */
import { expect } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../../src/core/engine.ts';
import { memberClaimOf, withMemberClaim } from '../../src/core/member-claim.ts';
import { withRemoteCaller } from '../../src/core/remote-caller.ts';
import { remoteMemberPolicy } from '../../src/core/rust-engine/served/remote-member-policy.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { createMember, createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const PAGE = (title: string, readableBy: string[]) => ({
  type: 'note', title, compiled_truth: `${title}.`, timeline: '', frontmatter: { readable_by: readableBy },
});

let aliceClientId = '';

const caller = <T>(claim: ReturnType<typeof memberClaimOf> | null, fn: () => Promise<T>) =>
  withRemoteCaller(true, () => withCallerAccess({
    identity: claim?.clientId === aliceClientId ? ['member:alice-example'] : [],
    audience: null,
    audienceIdentities: [],
    hidePrivate: true,
  } as never, () => withMemberClaim(claim, fn)));

const invoke = async <T>(engine: BrainEngine, member: keyof BrainEngine & string, args: unknown[], claim: ReturnType<typeof memberClaimOf> | null): Promise<T> => {
  // `remoteMemberPolicy` may select a transaction receiver for an ordinary multi-user call. Look the member up on
  // `this`, rather than closing over `engine[member]`: `guardedCall(tx, ...)` must invoke `tx[member]`, never the root.
  const forward = async function (this: BrainEngine, ...callArgs: unknown[]): Promise<T> {
    const receiverMethod = this[member] as unknown as (...receiverArgs: unknown[]) => Promise<T>;
    return receiverMethod.apply(this, callArgs);
  };
  const servedClient = (engine as unknown as { capabilities?: ReadonlySet<string> }).capabilities?.has('served') === true;
  // A served client transports this call to an owner that already runs remoteMemberPolicy with its authenticated request
  // context. Applying the local wrapper too would make the client perform owner-only policy reads before it reaches wire.
  const target = servedClient ? forward.bind(engine) : remoteMemberPolicy(engine, member, forward);
  return caller(claim, () => target(...args) as Promise<T>);
};

const slugs = (rows: Array<{ slug: string }>) => {
  if (!Array.isArray(rows)) throw new Error(`Expected rows, got ${JSON.stringify(rows)}`);
  return rows.map(row => row.slug).sort();
};
const token = (name: string, member: string) => ({
  name, token_hash: `g5-${name}`, scopes: ['read', 'write'], permissions: {}, member_id: member,
  source_grant: 'default', source_id: null, federated_read: null, allowed_operations: null, takes_holders: null,
});

parityTest('g5 served member reads retain grants, caller page policy, source projection, and own-principal receipts', {
  methods: [
    'readLinkContextOriginPages', 'readEntityCardRows', 'readSourceRow', 'listPagesTitledIn',
    'listPendingCoreEditNotices', 'readWriteRequest', 'listWriteRequestRows', 'readMemoryProposal',
  ],
  timeout: 240_000,
}, async (engine, backend) => {
  await createSource(engine, backend, 'team', { private_label: 'not-for-callers' });
  await createSource(engine, backend, 'spare', {});
  await createMember(engine, backend, { id: 'alice-example', email: 'alice@example.test' });
  await createMember(engine, backend, { id: 'bob-example', email: 'bob@example.test' });

  await engine.putPage('notes/open', PAGE('Shared widget', ['member:alice-example']), { sourceId: 'default' });
  await engine.putPage('notes/hidden', PAGE('Hidden widget', ['member:bob-example']), { sourceId: 'default' });
  await engine.putPage('notes/team', PAGE('Team widget', ['member:alice-example']), { sourceId: 'team' });
  await engine.putPage('notes/spare', PAGE('Spare widget', ['member:alice-example']), { sourceId: 'spare' });

  const aliceToken = (await engine.insertAccessToken(token('alice', 'alice-example'))).id;
  const bobToken = (await engine.insertAccessToken(token('bob', 'bob-example'))).id;
  aliceClientId = aliceToken;
  const alice = memberClaimOf({ auth: { clientId: aliceToken, allowedSources: ['default', 'team'] }, sourceId: 'default' });
  const none = null;
  const ref = async (sourceId: string, slug: string) => (await engine.getPage(slug, { sourceId }))!.id;
  const [openId, hiddenId, teamId, spareId] = await Promise.all([
    ref('default', 'notes/open'), ref('default', 'notes/hidden'), ref('team', 'notes/team'), ref('spare', 'notes/spare'),
  ]);

  const origins = await invoke<Array<{ slug: string }>>(engine, 'readLinkContextOriginPages', [[openId, hiddenId, teamId, spareId]], alice);
  expect(slugs(origins)).toEqual(['notes/open', 'notes/team']);
  expect(await invoke<unknown[]>(engine, 'readLinkContextOriginPages', [[hiddenId, spareId]], none)).toEqual([]);

  const cards = await invoke<Array<{ slug: string }>>(engine, 'readEntityCardRows', ['default', {
    slugs: ['notes/open', 'notes/hidden'], titleLc: 'shared widget', slugLike: 'notes/%',
  }, { excludePrivate: false }], alice);
  expect(slugs(cards)).toEqual(['notes/open']);
  expect(await invoke<unknown[]>(engine, 'readEntityCardRows', ['spare', { slugs: ['notes/spare'] }, {}], alice)).toEqual([]);

  expect(await invoke<{ id: string; local_path: null; archived: boolean; config: Record<string, never> } | null>(engine, 'readSourceRow', ['team'], alice)).toEqual({
    id: 'team', local_path: null, archived: false, config: {},
  });
  expect(await invoke(engine, 'readSourceRow', ['spare'], alice)).toBeNull();

  const titled = await invoke<Array<{ slug: string }>>(engine, 'listPagesTitledIn', ['shared widget team widget', {
    sourceIds: ['default', 'team', 'spare'], excludePrivate: false,
  }], alice);
  expect(slugs(titled)).toEqual(['notes/open', 'notes/team']);

  // The native Rust member has no writer for notices; every arm must keep the native empty answer under the guard.
  expect(await invoke<unknown[]>(engine, 'listPendingCoreEditNotices', [null], alice)).toEqual([]);
  expect(await invoke<unknown[]>(engine, 'listPendingCoreEditNotices', [null], none)).toEqual([]);

  const incarnation = (await engine.readSourceMembership('default'))!.incarnation;
  const request = await engine.insertWriteRequest({
    principalKind: 'legacy_token', principalId: aliceToken, requestId: randomUUID(), operation: 'put_page',
    sourceId: 'default', sourceIncarnation: incarnation, pageId: null, slug: 'notes/open', worktreeId: null,
    topologyGeneration: null, digest: 'g5-receipt', intent: {}, authority: {}, intentBytes: 2, terminalReservation: 0,
    targetKind: 'page', protocolVersion: 1, admitterVersion: 'g5', admitterHostId: null, counterKeys: [],
    clientRequestId: null, state: 'queued', deferredRefreshId: null,
  } as never);
  const own = await invoke<{ id: string } | null>(engine, 'readWriteRequest', ['legacy_token', aliceToken, request.request_id], alice);
  expect(own?.id).toBe(request.id);
  await expect(invoke(engine, 'readWriteRequest', ['legacy_token', bobToken, request.request_id], alice)).rejects.toMatchObject({
    code: 'permission_denied', reason: 'principal_not_caller',
  });
  const receipts = await invoke<Array<{ id: string }>>(engine, 'listWriteRequestRows', ['legacy_token', aliceToken, 'default', {
    before: null, limit: 20, slugPrefixes: null, operations: null, slugAllowList: null,
  }], alice);
  expect(receipts.map(row => row.id)).toEqual([request.id]);
  await expect(invoke(engine, 'listWriteRequestRows', ['legacy_token', bobToken, 'default', {
    before: null, limit: 20, slugPrefixes: null, operations: null, slugAllowList: null,
  }], alice)).rejects.toMatchObject({ code: 'permission_denied', reason: 'principal_not_caller' });

  // The native Rust member has no proposal writer; do not install a fake row just to make this policy assertion pass.
  expect(await invoke(engine, 'readMemoryProposal', ['legacy_token', aliceToken, randomUUID()], alice)).toBeNull();
  await expect(invoke(engine, 'readMemoryProposal', ['legacy_token', aliceToken, randomUUID()], none)).rejects.toMatchObject({
    code: 'permission_denied', reason: 'principal_not_caller',
  });

  return { cards: slugs(cards), titled: slugs(titled), receipt: own?.id === request.id };
});
