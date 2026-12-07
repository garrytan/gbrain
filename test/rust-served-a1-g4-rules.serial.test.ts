import type { BrainEngine } from '../src/core/engine.ts';
/**
 * The g4 rules of the served argument scope (multi-user lane L3, slice g4, group F of the A1 pin file, "identity and
 * attribution"): a remote caller's read of the folder access rules, of an access member and of the names behind a
 * write attribution answers only what the caller's own identity and grant allow.
 *
 * Mode: each block runs on one route that turns multi-user mode on: `env` sets GBRAIN_RUST_MULTIUSER=1 in-run (after the
 * preload), as the other served files do; `config` leaves it unset and writes the brain's own config row
 * engine.rust.multiuser = true before the owner opens.
 *
 * 1. Protects (both served routes: an ordinary call frame and a call in a transaction the caller holds):
 *    - `readFolderAccess` takes the readers from the caller's bound identity (the member its credential is bound to, with
 *      its groups), never from the client: a reader the caller does not hold is left out, a rule shows only the readers
 *      the caller holds, and the rules and the coverage of a source outside the grant are not sent. The `!unreadable`
 *      coverage row (the rulebook cannot be read) stays. A call with no member claim, a credential bound to nobody and a
 *      source list outside the grant read no rule and cover what the brain covers in the granted sources (no claim:
 *      everything).
 *    - `readAccessMembers` answers a member by id only when the id is the caller's own, or a reader named on a page the
 *      caller may read in its grant; the email of any other member is not sent. The list and email forms stay refused
 *      (`member_directory_out_of_scope`), and an id that is no member id answers nothing.
 *    - `readWriteAttributionNames` answers only requests whose page the caller may read in its grant, the principals
 *      those requests name, and the caller's own credential; any other id, a text that is no request id, a list over
 *      1024 ids and a field that is no list are refused (`read_out_of_scope`, `invalid_argument`, `too_many_ids`).
 *    - a cancelled attribution read stops before it reads a request.
 *    - the locked forms of source membership and the caller's token and OAuth write-grant reads refuse before the
 *      store call, while their unlocked forms still answer.
 * 2. Fails on: a server that sends a rule or a coverage row of a reader the caller does not hold or of a source outside
 *    the grant; that answers another member's email, or a member no readable page names; that names a client, a token or
 *    a writer, or a request, of a page the caller may not read; or that answers a call with no claim.
 * 3. Seam: none below the engine (a real owner, a real v3 listener, a real served client, raw calls through the served
 *    client); the local answers are the owner's own calls. An owner-bound caller with a grant of every source gets the
 *    answer the owner gives in process.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openRustEngine, RustEngine } from '../src/core/rust-engine.ts';
import { listenServed, type ServedListener } from '../src/core/rust-engine/served/listener.ts';
import { servedConnectionOf } from '../src/core/rust-engine/served/store-returning.ts';
import { withRemoteCaller } from '../src/core/remote-caller.ts';
import { __resetPrivateVisibilityCacheForTests, resolveExcludePrivatePages, withCallerAccess } from '../src/core/search/private-visibility.ts';
import { withMemberClaim, type MemberClaim } from '../src/core/member-claim.ts';
import { remoteArgScope } from '../src/core/rust-engine/served/remote-arg-scope.ts';
import { remoteMemberPolicy } from '../src/core/rust-engine/served/remote-member-policy.ts';
import { withRequestSignal } from '../src/core/request-signal.ts';
import { readPageBodyPolicy } from '../src/core/page-body/limits.ts';
import { importStreamedMarkdownFile } from '../src/core/page-body/streamed-import.ts';
import { GIT_HOLD_OP } from '../src/core/engine-sql/persistence-journal.ts';
import { conversationBody } from './helpers/conversation-page.ts';
import { renderFactsTable } from '../src/core/facts-fence.ts';
import { renderTakesFence } from '../src/core/takes-fence.ts';
import { CORRECTION_CUE } from '../src/core/search/saved-facts-match.ts';
import { basisEmbedding } from './engine-parity/harness.ts';
import { createRustMember, createRustSource, loadRustArmAddon, rustAccessBrain, rustArmAddonPath, RUST_MULTIUSER_CONFIG_KEY } from './engine-parity/rust-arm.ts';

import { registerServedReceiptStdioBoundary } from './helpers/served-receipt-stdio.ts';
import { registerServedMemberReadReplay } from './helpers/served-member-read-replay.ts';

const HAVE_ADDON = existsSync(rustArmAddonPath());
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${rustArmAddonPath()} does not exist`);
const describeAddon = HAVE_ADDON ? describe : describe.skip;

const saved = process.env.GBRAIN_RUST_MULTIUSER;
const TOKEN = 'g4-rules-owner-token';
const PAGE = (type: string, title: string, body: string, frontmatter: Record<string, unknown> = {}) => ({ type, title, compiled_truth: body, timeline: '', frontmatter }) as never;
const FENCE_PRIVATE_FACT = 'g6-private-fact-canary';
const FENCE_WITHDRAWN_FACT = 'g6-withdrawn-fact-canary';
const FENCE_PRIVATE_TAKE = 'g6-private-take-canary';
const FENCE_PUBLIC = 'g6-public-text';
const FENCE_TEXT = `${FENCE_PUBLIC}\n\n${renderFactsTable([
  { rowNum: 1, claim: 'Visible fact', kind: 'fact', confidence: 1, visibility: 'world', active: true },
  { rowNum: 2, claim: FENCE_PRIVATE_FACT, kind: 'fact', confidence: 1, visibility: 'private', active: true },
  { rowNum: 3, claim: FENCE_WITHDRAWN_FACT, kind: 'fact', confidence: 1, visibility: 'world', active: false, forgotten: true },
] as never)}\n\n${renderTakesFence([
  { rowNum: 1, claim: FENCE_PRIVATE_TAKE, kind: 'take', holder: 'brain', weight: 0.5, active: true },
] as never)}`;
let dir = '';
let owner: RustEngine;
let listener: ServedListener;
let client: RustEngine;

type Conn = {
  request(kind: 'call', member: string, args: unknown[], opts?: { txn?: string }): Promise<unknown>;
  txn(op: 'begin' | 'rollback', opts: { txn?: string }): Promise<unknown>;
};
type Outcome = { code: string; reason?: string; value: unknown };
const settle = (p: Promise<unknown>): Promise<Outcome> =>
  p.then(value => ({ code: 'ok', value }), (e: { code?: string; reason?: string; message?: string }) => ({ code: e.code ?? String(e.message), reason: e.reason, value: null }));

/** The identity a credential reads as, by its client id (filled once the tokens exist): the caller's access record. */
const IDENTITY: Record<string, string[]> = {};
/** The credentials bound to the brain owner: the access record of such a caller is the owner's (it reads with its page privacy relaxed). */
const OWNER_CLIENTS = new Set<string>();
const asCaller = <T,>(fn: () => Promise<T>, claim: MemberClaim | null) =>
  withRemoteCaller(true, () => withCallerAccess({ identity: IDENTITY[claim?.clientId ?? ''] ?? [], audience: null, audienceIdentities: [], ...(OWNER_CLIENTS.has(claim?.clientId ?? '') ? { owner: true, hidePrivate: false } : {}) } as never, () => withMemberClaim(claim, fn)));

/** The member sent under `claim` on an ordinary frame and inside a transaction the caller holds. */
async function sendMember(member: string, args: unknown[], claim: MemberClaim | null): Promise<{ frame: Outcome; txn: Outcome }> {
  const conn = servedConnectionOf(client) as unknown as Conn;
  const frame = await asCaller(() => settle(conn.request('call', member, args)), claim);
  const ref = await asCaller(() => conn.txn('begin', {}), claim) as string;
  try {
    return { frame, txn: await asCaller(() => settle(conn.request('call', member, args, { txn: ref })), claim) };
  } finally { await asCaller(() => conn.txn('rollback', { txn: ref }), claim).catch(() => undefined); }
}

type Row = Record<string, unknown>;
type Pick = (v: unknown) => unknown;
const view = (out: Outcome, pick: Pick): unknown => (out.code === 'ok' ? pick(out.value) : `${out.code}:${out.reason}`);
const both = async (member: string, args: unknown[], claim: MemberClaim | null, pick: Pick) => {
  const { frame, txn } = await sendMember(member, args, claim);
  return { frame: view(frame, pick), txn: view(txn, pick) };
};
const twice = (answer: unknown) => ({ frame: answer, txn: answer });
const same: Pick = v => v;

const claimOf = (clientId: string, allowedSources: string[] | null, sourceId = allowedSources?.[0] ?? 'default'): MemberClaim => ({ clientId, ...(clientId !== 'local' ? { principal: { kind: 'legacy_token' as const, id: clientId } } : {}), sourceId, allowedSources });

const ALICE = 'alice-example';
const BOB = 'bob-example';
const CAROL = 'carol-example';
const DANA = 'dana-member';
const EVE = 'eve';
const GRANTED = ['default', 'team'];
const ALL = ['default', 'team', 'spare'];
const UNBOUND = 'g4-unbound-client';
let alice: MemberClaim;
let bob: MemberClaim;
let dana: MemberClaim;
let unbound: MemberClaim;

/** The folder access answer as comparable lines: each rule as source:rule=readers, each coverage row as source:prefix. */
const folder: Pick = v => {
  const answer = v as { rules: Array<{ source_id: string; rule_id: string; readable_by: string[] }>; coverage: Array<{ source_id: string; prefix: string }> };
  return { rules: answer.rules.map(r => `${r.source_id}:${r.rule_id}=${[...r.readable_by].sort().join('+')}`).sort(), coverage: answer.coverage.map(c => `${c.source_id}:${c.prefix}`).sort() };
};
/** The member rows as comparable lines: id, email, kind, groups. */
const members: Pick = v => (v as Array<{ id: string; email: string | null; kind: string; groups: string[] }>).map(r => `${r.id}|${r.email}|${r.kind}|${r.groups.join('+')}`);
/** The attribution names as comparable lines. */
const names: Pick = v => {
  const a = v as { requests: Array<{ id: string; operation: string }>; clients: Array<{ id: string; name: string }>; tokens: Array<{ id: string; name: string }>; writers: Array<{ id: string }> };
  return { requests: a.requests.map(r => `${r.id}:${r.operation}`).sort(), clients: a.clients.map(c => c.name).sort(), tokens: a.tokens.map(t => t.name).sort(), writers: a.writers.map(w => w.id).sort() };
};
const NONE = { requests: [], clients: [], tokens: [], writers: [] };

const tokenIds: Record<string, string> = {};
const REQ: Record<string, string> = {};
const TOKEN_NAME = (who: string) => `g4-token-${who}`;

for (const route of ['env', 'config'] as const) describeAddon(`the g4 rules of the served argument scope (${route} route)`, () => {
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), `gbrain-g4-rules-${route}-`));
    if (route === 'env') process.env.GBRAIN_RUST_MULTIUSER = '1';
    else {
      delete process.env.GBRAIN_RUST_MULTIUSER;
      const seed = openRustEngine({ addon: await loadRustArmAddon(), databasePath: dir });
      await seed.connect({ engine: 'rust', database_path: dir } as never);
      await seed.setConfig(RUST_MULTIUSER_CONFIG_KEY, 'true');
      await seed.disconnect();
    }
    owner = openRustEngine({ addon: await loadRustArmAddon(), databasePath: dir, servedOptions: {
      verify: {
        verify: async (_engine, t) => { if (t !== TOKEN) throw new Error('Invalid token'); return { principal: { kind: 'legacy_token', id: 'owner' }, scopes: ['read', 'write', 'admin'], sourceId: 'default', hasSourceGrant: false, member: null, mayActFor: null }; },
        ownerIds: async () => new Set(['owner']),
      },
    } });
    await owner.connect({ engine: 'rust', database_path: dir } as never);
    expect(owner.multiuser).toBe(true);
    await createRustSource(owner, 'team', {});
    await createRustSource(owner, 'spare', {});
    // Members: alice (group team-a), bob, carol, dana (the brain owner) and eve, who no page names. Each has an email.
    await createRustMember(owner, { id: ALICE, email: 'alice@example.test', groups: ['team-a'] });
    for (const id of [BOB, CAROL, DANA, EVE]) await createRustMember(owner, { id, email: `${id}@example.test` });
    await owner.setConfig('access.owner_member', DANA);
    // One credential for each caller, bound to its member; the client id of a claim is the credential's id.
    const insertToken = (owner as unknown as { insertAccessToken(row: unknown): Promise<{ id: string }> }).insertAccessToken.bind(owner);
    for (const [who, member] of [['alice', ALICE], ['bob', BOB], ['dana', DANA], ['unbound', null]] as const) {
      tokenIds[who] = (await insertToken({ name: TOKEN_NAME(who), token_hash: `g4-hash-${route}-${who}`, scopes: ['read', 'write'], permissions: {}, member_id: member })).id;
    }
    IDENTITY[tokenIds.alice!] = [`group:team-a`, `member:${ALICE}`];
    IDENTITY[tokenIds.bob!] = [`member:${BOB}`];
    IDENTITY[tokenIds.dana!] = [`member:${DANA}`];
    OWNER_CLIENTS.add(tokenIds.dana!);
    await owner.insertOauthClient({ client_id: tokenIds.alice!, client_name: 'alice-grant-client', scope: 'read write', source_id: 'default' } as never);
    alice = claimOf(tokenIds.alice!, GRANTED);
    bob = claimOf(tokenIds.bob!, GRANTED);
    dana = claimOf(tokenIds.dana!, ALL);
    unbound = claimOf(tokenIds.unbound!, GRANTED);
    // Pages that name readers: one the household of alice and bob reads, one only carol and dana read, one in `spare`
    // (outside the grant of alice and bob) that carol reads, and a private page.
    const put = (slug: string, page: ReturnType<typeof PAGE>, sourceId: string) => owner.putPage(slug, page, { sourceId });
    await put('notes/household-open', PAGE('note', 'Household open', 'Read by alice and bob.', { readable_by: [`member:${ALICE}`, `member:${BOB}`] }), 'default');
    await put('notes/household-hush', PAGE('note', 'Household hush', 'Read by carol and dana.', { readable_by: [`member:${CAROL}`, `member:${DANA}`] }), 'default');
    await put('notes/team-open', PAGE('note', 'Team open', 'Read by bob and dana.', { readable_by: [`member:${BOB}`, `member:${DANA}`] }), 'team');
    await put('notes/spare-carol', PAGE('note', 'Spare carol', 'Read by carol in the spare source.', { readable_by: [`member:${CAROL}`] }), 'spare');
    await put('notes/fence-text', { type: 'note', title: 'Fence text', compiled_truth: FENCE_TEXT, timeline: FENCE_TEXT,
      frontmatter: { readable_by: [`member:${ALICE}`] } } as never, 'default');
    // Folder rules: alice's own and her group's in `default`, bob's in `team`, carol's and dana's in `spare`; pending prefixes in two sources.
    const brain = rustAccessBrain(owner) as unknown as Record<string, (row: Record<string, unknown>) => Promise<unknown>> & { putAccessPolicyState(sourceId: string): Promise<unknown> };
    for (const sourceId of ALL) await brain.putAccessPolicyState(sourceId);
    await brain.putAccessRule({ source_id: 'default', rule_id: 'alice', prefix: 'alice/', readable_by: [`member:${ALICE}`], revision: 1 });
    await brain.putAccessRule({ source_id: 'default', rule_id: 'team-a', prefix: 'team/', readable_by: ['group:team-a', `member:${DANA}`], revision: 1 });
    await brain.putAccessRule({ source_id: 'team', rule_id: 'bob', prefix: 'bob/', readable_by: [`member:${BOB}`], revision: 1 });
    await brain.putAccessRule({ source_id: 'spare', rule_id: 'carol', prefix: 'carol/', readable_by: [`member:${CAROL}`, `member:${DANA}`], revision: 1 });
    await brain.putAccessPendingCoverage({ source_id: 'default', prefix: 'pending/', reason: 'pending' });
    await brain.putAccessPendingCoverage({ source_id: 'spare', prefix: 'pending/', reason: 'pending' });
    // Write requests: each names the page it wrote and the principal that wrote it.
    const incarnation = async (sourceId: string) => (await owner.readSourceMembership(sourceId))!.incarnation;
    const request = async (name: string, principalKind: string, principalId: string, sourceId: string, slug: string) => {
      // The attribution names a request by its row id, not by the client request id the admission carried.
      REQ[name] = (await owner.insertWriteRequest({ principalKind, principalId, requestId: randomUUID(), operation: 'put_page', sourceId, sourceIncarnation: await incarnation(sourceId), pageId: null, slug,
        worktreeId: null, topologyGeneration: null, digest: `g4-digest-${name}`, intent: {}, authority: {}, intentBytes: 2, terminalReservation: 0, targetKind: 'page', protocolVersion: 1,
        admitterVersion: 'g4', admitterHostId: null, counterKeys: [], clientRequestId: null, state: 'queued', deferredRefreshId: null } as never)).id;
    };
    await request('open', 'legacy_token', tokenIds.alice!, 'default', 'notes/household-open');
    await request('hush', 'legacy_token', tokenIds.dana!, 'default', 'notes/household-hush');
    await request('team', 'legacy_token', tokenIds.bob!, 'team', 'notes/team-open');
    await request('away', 'oauth_client', 'g4-client-away', 'spare', 'notes/spare-carol');
    __resetPrivateVisibilityCacheForTests();
    listener = await listenServed(owner.ownerServer()!, { host: '127.0.0.1', port: 0 });
    client = openRustEngine({ addon: await loadRustArmAddon(), databasePath: dir, served: { url: `gbrain+tcp://127.0.0.1:${listener.port}`, token: TOKEN } });
    await client.connect({ engine: 'rust', database_path: dir } as never);
  }, 120_000);

  afterAll(async () => {
    await client?.disconnect().catch(() => undefined);
    await listener?.close().catch(() => undefined);
    await owner?.disconnect().catch(() => undefined);
    __resetPrivateVisibilityCacheForTests();
    if (saved === undefined) delete process.env.GBRAIN_RUST_MULTIUSER; else process.env.GBRAIN_RUST_MULTIUSER = saved;
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  const EVERY_READER = [`member:${ALICE}`, `member:${BOB}`, `member:${CAROL}`, `member:${DANA}`, 'group:team-a'];

  test('TAG1025 refuses a non-owner arbitrary index-state probe and preserves the owner response on both call paths', async () => {
    const probe = `g6-remote-index-probe-${route}`;
    const ownerAnswer = await owner.readRequestIndexStates([probe]);
    expect(ownerAnswer).toEqual([{ name: probe, valid: true, phase: null, blocks_done: null, blocks_total: null }]);
    expect(await both('readRequestIndexStates', [[probe]], alice, same)).toEqual(twice('permission_denied:index_state_owner_only'));
    expect(await both('readRequestIndexStates', [[probe]], dana, same)).toEqual(twice(ownerAnswer));
  });

  test('locking forms of source and caller grant reads refuse before the store, while unlocked forms answer', async () => {
    const oauth = { ...alice, principal: { kind: 'oauth_client' as const, id: tokenIds.alice! } };
    const lockClaim = (member: string) => member === 'readOAuthClientWriteGrant' ? oauth : alice;
    const answer = (v: unknown) => (v == null ? null : 'answered');
    const locked = [
      ['readSourceMembership', ['default', { lock: true }], 'source_membership_lock_refused'],
      ['readSourceMembership', ['default', { lock: 'update' }], 'source_membership_lock_refused'],
      ['readAccessTokenWriteGrant', [tokenIds.alice!, { lock: true }], 'token_grant_lock_refused'],
      ['readOAuthClientWriteGrant', [tokenIds.alice!, { lock: true }], 'oauth_client_grant_lock_refused'],
    ] as const;
    for (const [member, args, reason] of locked) {
      expect(await both(member, [...args], lockClaim(member), answer)).toEqual(twice(`permission_denied:${reason}`));
    }
    const sourceRead = RustEngine.prototype.readSourceMembership;
    const tokenRead = RustEngine.prototype.readAccessTokenWriteGrant;
    const clientRead = RustEngine.prototype.readOAuthClientWriteGrant;
    let storeCalls = 0;
    const sourceSpy = spyOn(RustEngine.prototype, 'readSourceMembership').mockImplementation(async function (this: RustEngine, ...args: Parameters<RustEngine['readSourceMembership']>) {
      storeCalls++; return sourceRead.apply(this, args);
    });
    const tokenSpy = spyOn(RustEngine.prototype, 'readAccessTokenWriteGrant').mockImplementation(async function (this: RustEngine, ...args: Parameters<RustEngine['readAccessTokenWriteGrant']>) {
      storeCalls++; return tokenRead.apply(this, args);
    });
    const clientSpy = spyOn(RustEngine.prototype, 'readOAuthClientWriteGrant').mockImplementation(async function (this: RustEngine, ...args: Parameters<RustEngine['readOAuthClientWriteGrant']>) {
      storeCalls++; return clientRead.apply(this, args);
    });
    try {
      for (const [member, args, reason] of locked) {
        expect(await both(member, [...args], lockClaim(member), answer)).toEqual(twice(`permission_denied:${reason}`));
      }
      expect(storeCalls).toBe(0);
    } finally {
      sourceSpy.mockRestore(); tokenSpy.mockRestore(); clientSpy.mockRestore();
    }
    const invoked: string[] = [];
    for (const [member, args, reason] of locked) {
      const scoped = remoteArgScope(owner, member, async () => { invoked.push(member); return null; }, () => true)!;
      const outcome = await asCaller(() => settle(scoped(...args)), lockClaim(member));
      expect(`${outcome.code}:${outcome.reason}`).toBe(`permission_denied:${reason}`);
    }
    expect(invoked).toEqual([]);
    expect(await both('readSourceMembership', ['default'], alice, answer)).toEqual(twice('answered'));
    expect(await both('readSourceMembership', ['default', {}], alice, answer)).toEqual(twice('answered'));
    expect(await both('readSourceMembership', ['default', { lock: false }], alice, answer)).toEqual(twice('answered'));
    expect(await both('readAccessTokenWriteGrant', [tokenIds.alice!], alice, answer)).toEqual(twice('answered'));
    expect(await both('readAccessTokenWriteGrant', [tokenIds.alice!, {}], alice, answer)).toEqual(twice('answered'));
    expect(await both('readAccessTokenWriteGrant', [tokenIds.alice!, { lock: false }], alice, answer)).toEqual(twice('answered'));
    expect(await both('readOAuthClientWriteGrant', [tokenIds.alice!], oauth, answer)).toEqual(twice('answered'));
    expect(await both('readOAuthClientWriteGrant', [tokenIds.alice!, {}], oauth, answer)).toEqual(twice('answered'));
    expect(await both('readOAuthClientWriteGrant', [tokenIds.alice!, { lock: false }], oauth, answer)).toEqual(twice('answered'));
  });

  test('g5 readLinkContextOriginPages checks each requested page against the member and source grant', async () => {
    const refs = [
      { source_id: 'default', slug: 'notes/household-open' },
      { source_id: 'default', slug: 'notes/household-hush' },
      { source_id: 'team', slug: 'notes/team-open' },
      { source_id: 'spare', slug: 'notes/spare-carol' },
    ];
    const ids = (await Promise.all(refs.map(r => owner.getPage(r.slug, { sourceId: r.source_id })))).map(p => p!.id);
    const slugs: Pick = v => (v as Row[]).map(r => r.slug).sort();
    expect(await both('readLinkContextOriginPages', [ids], alice, slugs)).toEqual(twice(['notes/household-open']));
    expect(await both('readLinkContextOriginPages', [ids], bob, slugs)).toEqual(twice(['notes/household-open', 'notes/team-open']));
    expect(await both('readLinkContextOriginPages', [ids], null, slugs)).toEqual(twice([]));
    expect(await both('readLinkContextOriginPages', [[ids[1]]], alice, same)).toEqual(twice([]));
    expect(await both('readLinkContextOriginPages', [[2147483647]], alice, same)).toEqual(twice([]));
    expect(await both('readLinkContextOriginPages', [ids], dana, slugs)).toEqual(twice(['notes/household-hush', 'notes/team-open']));
  });

  test('g6 raw text members project private, withdrawn and take fences on both served routes', async () => {
    const text = await owner.getPage('notes/fence-text', { sourceId: 'default' });
    const fenced = await both('readLinkContextOriginPages', [[text!.id]], alice, same);
    const card = await both('readEntityCardRows', ['default', { slugs: ['notes/fence-text'] }, {}], alice, same);
    for (const output of [fenced, card]) {
      const shown = JSON.stringify(output);
      expect(shown).toContain(FENCE_PUBLIC);
      expect(shown).not.toContain(FENCE_PRIVATE_FACT);
      expect(shown).not.toContain(FENCE_WITHDRAWN_FACT);
      expect(shown).not.toContain(FENCE_PRIVATE_TAKE);
    }
  });

  test('g5 readEntityCardRows takes privacy and source from the member grant', async () => {
    const match = { slugs: ['notes/household-open', 'notes/household-hush', 'notes/team-open', 'notes/spare-carol'] };
    const slugs: Pick = v => (v as Row[]).map(r => r.slug).sort();
    expect(await both('readEntityCardRows', ['default', match, { excludePrivate: false }], alice, slugs)).toEqual(twice(['notes/household-open']));
    expect(await both('readEntityCardRows', ['default', match, { excludePrivate: false }], bob, slugs)).toEqual(twice(['notes/household-open']));
    expect(await both('readEntityCardRows', ['team', match, { excludePrivate: false }], alice, slugs)).toEqual(twice([]));
    expect(await both('readEntityCardRows', ['team', match, { excludePrivate: false }], bob, slugs)).toEqual(twice(['notes/team-open']));
    expect(await both('readEntityCardRows', ['spare', match, { excludePrivate: false }], alice, slugs)).toEqual(twice([]));
    expect(await both('readEntityCardRows', ['default', match], null, same)).toEqual(twice([]));
    expect(await both('readEntityCardRows', ['default', { titleLc: 'household hush', slugs: [], slugLike: 'notes/household-%' }, { excludePrivate: false }], alice, slugs)).toEqual(twice(['notes/household-open']));
  });

  test('g5 readSourceRow returns granted source liveness but no host path or raw config', async () => {
    await owner.updateSourceConfig('team', { private_label: 'widget-co' });
    try {
      const raw = await owner.readSourceRow('team');
      expect(raw).not.toBeNull();
      const projected = { id: 'team', local_path: null, config: {}, archived: false };
      expect(await both('readSourceRow', ['team'], alice, same)).toEqual(twice(projected));
      expect(await both('readSourceRow', ['team'], bob, same)).toEqual(twice(projected));
      expect(await both('readSourceRow', ['spare'], alice, same)).toEqual(twice(null));
      expect(await both('readSourceRow', ['missing'], alice, same)).toEqual(twice(null));
      expect(await both('readSourceRow', ['team'], null, same)).toEqual(twice(null));
      expect((raw!.config as Row).private_label).toBe('widget-co');
    } finally { await owner.updateSourceConfig('team', { private_label: null }); }
  });

  test('g5 listPagesTitledIn cannot widen the page policy or source grant', async () => {
    const query = 'household open household hush team open spare carol';
    const slugs: Pick = v => (v as Row[]).map(r => r.slug).sort();
    const wide = { sourceIds: ALL, excludePrivate: false };
    expect(await both('listPagesTitledIn', [query, wide], alice, slugs)).toEqual(twice(['notes/household-open']));
    expect(await both('listPagesTitledIn', [query, wide], bob, slugs)).toEqual(twice(['notes/household-open', 'notes/team-open']));
    expect(await both('listPagesTitledIn', [query, { sourceIds: ['spare'], excludePrivate: false }], alice, same)).toEqual(twice([]));
    expect(await both('listPagesTitledIn', [query, { sourceIds: [] }], alice, same)).toEqual(twice([]));
    expect(await both('listPagesTitledIn', [query, wide], null, same)).toEqual(twice([]));
    expect(await both('listPagesTitledIn', [query, { excludePrivate: false }], bob, slugs)).toEqual(twice(['notes/household-open', 'notes/team-open']));
  });

  test('g5 listPendingCoreEditNotices hides notices of unreadable pages and ungranted sources', async () => {
    // The Rust store has no notice writer. Inject only the notice rows; page policy and wire admission stay real.
    const notices = [
      { source_id: 'default', slug: 'notes/household-open', actor: 'alice-example', revision: 'r1', created_at: '2026-01-01' },
      { source_id: 'default', slug: 'notes/household-hush', actor: 'carol-example', revision: 'r2', created_at: '2026-01-01' },
      { source_id: 'team', slug: 'notes/team-open', actor: 'bob-example', revision: 'r3', created_at: '2026-01-01' },
      { source_id: 'spare', slug: 'notes/spare-carol', actor: 'carol-example', revision: 'r4', created_at: '2026-01-01' },
    ];
    expect(await owner.listPendingCoreEditNotices(null)).toEqual([]);
    const spy = spyOn(owner, 'listPendingCoreEditNotices').mockImplementation(async sources => notices.filter(r => sources === null || sources.includes(r.source_id)));
    const slugs: Pick = v => (v as Row[]).map(r => r.slug).sort();
    try {
      expect(await both('listPendingCoreEditNotices', [null], alice, slugs)).toEqual(twice(['notes/household-open']));
      expect(await both('listPendingCoreEditNotices', [null], bob, slugs)).toEqual(twice(['notes/household-open', 'notes/team-open']));
      expect(await both('listPendingCoreEditNotices', [['spare']], alice, same)).toEqual(twice([]));
      expect(await both('listPendingCoreEditNotices', [[]], alice, same)).toEqual(twice([]));
      expect(await both('listPendingCoreEditNotices', [null], null, same)).toEqual(twice([]));
      expect(await both('listPendingCoreEditNotices', [null], claimOf(tokenIds.alice!, [], 'default'), same)).toEqual(twice([]));
    } finally { spy.mockRestore(); }
  });

  test('g5 readWriteRequest reads only the caller credential and granted sources', async () => {
    const open = (await owner.readWriteRequestById(REQ.open!))!;
    const hush = (await owner.readWriteRequestById(REQ.hush!))!;
    const ids: Pick = v => v === null ? null : (v as Row).id;
    expect(await both('readWriteRequest', ['legacy_token', tokenIds.alice!, open.request_id], alice, ids)).toEqual(twice(REQ.open));
    expect(await both('readWriteRequest', ['legacy_token', tokenIds.dana!, hush.request_id], alice, ids)).toEqual(twice('permission_denied:principal_not_caller'));
    expect(await both('readWriteRequest', ['legacy_token', tokenIds.alice!, open.request_id], bob, ids)).toEqual(twice('permission_denied:principal_not_caller'));
    expect(await both('readWriteRequest', ['legacy_token', tokenIds.alice!, open.request_id], null, ids)).toEqual(twice('permission_denied:principal_not_caller'));
    expect(await both('readWriteRequest', ['local_stdio', 'local', open.request_id], alice, ids)).toEqual(twice('permission_denied:principal_not_caller'));
    expect(await both('readWriteRequest', ['legacy_token', tokenIds.alice!, randomUUID()], alice, ids)).toEqual(twice(null));
    expect(await both('readWriteRequest', ['legacy_token', tokenIds.alice!, open.request_id], claimOf(tokenIds.alice!, ['team']), ids)).toEqual(twice(null));
    expect(await both('readWriteRequest', ['legacy_token', tokenIds.alice!, open.request_id], claimOf(tokenIds.alice!, []), ids)).toEqual(twice(null));
  });

  test('g6 batch receipt reads filter same-principal rows by source on ordinary and held calls', async () => {
    const own = (await owner.readWriteRequestById(REQ.open!))!;
    const away = await owner.insertWriteRequest({ principalKind: 'legacy_token', principalId: tokenIds.alice!, requestId: randomUUID(), operation: 'put_page', sourceId: 'team', sourceIncarnation: (await owner.readSourceMembership('team'))!.incarnation, pageId: null, slug: 'notes/team-open', worktreeId: null, topologyGeneration: null, digest: 'g6-batch-team', intent: {}, authority: {}, intentBytes: 2, terminalReservation: 0, targetKind: 'page', protocolVersion: 1, admitterVersion: 'g6', admitterHostId: null, counterKeys: [], clientRequestId: null, state: 'queued', deferredRefreshId: null } as never);
    const ids: Pick = value => (value as Row[]).map(row => row.id).sort();
    const args = ['legacy_token', tokenIds.alice!, [own.request_id, away.request_id]];
    expect(await both('readWriteRequestsByRequestIds', args, claimOf(tokenIds.alice!, ['team']), ids)).toEqual(twice([away.id]));
    expect(await both('readWriteRequestsByRequestIds', args, claimOf(tokenIds.alice!, ['default']), ids)).toEqual(twice([own.id]));
    expect(await both('readWriteRequestsByRequestIds', args, claimOf(tokenIds.alice!, []), ids)).toEqual(twice([]));
  });

  test('g5 listWriteRequestRows binds the principal and source without widening caller filters', async () => {
    const filter = { before: null, limit: 20, slugPrefixes: null, operations: null, slugAllowList: null };
    const ids: Pick = v => (v as Row[]).map(r => r.id);
    expect(await both('listWriteRequestRows', ['legacy_token', tokenIds.alice!, 'default', filter], alice, ids)).toEqual(twice([REQ.open]));
    expect(await both('listWriteRequestRows', ['legacy_token', tokenIds.dana!, 'default', filter], alice, ids)).toEqual(twice('permission_denied:principal_not_caller'));
    expect(await both('listWriteRequestRows', ['legacy_token', tokenIds.alice!, 'default', filter], bob, ids)).toEqual(twice('permission_denied:principal_not_caller'));
    expect(await both('listWriteRequestRows', ['legacy_token', tokenIds.alice!, 'default', filter], null, ids)).toEqual(twice('permission_denied:principal_not_caller'));
    expect(await both('listWriteRequestRows', ['legacy_token', tokenIds.alice!, 'default', filter], claimOf(tokenIds.alice!, ['team']), ids)).toEqual(twice([]));
    expect(await both('listWriteRequestRows', ['legacy_token', tokenIds.alice!, 'default', { ...filter, slugAllowList: ['notes/missing'] }], alice, ids)).toEqual(twice([]));
  });

  test('g5 readMemoryProposal refuses foreign credentials even when the native store has no proposals', async () => {
    const requestId = randomUUID();
    expect(await owner.readMemoryProposal('legacy_token', tokenIds.alice!, requestId)).toBeNull();
    // No native proposal writer exists. Inject a stored row while retaining real admission and credential binding.
    const row = { request_id: requestId, principal_kind: 'legacy_token', principal_id: tokenIds.alice!, source_id: 'default', content: 'widget-co' };
    const spy = spyOn(owner, 'readMemoryProposal').mockImplementation(async (kind, id, request) => kind === row.principal_kind && id === row.principal_id && request === requestId ? row : null);
    try {
      expect(await both('readMemoryProposal', ['legacy_token', tokenIds.alice!, requestId], alice, same)).toEqual(twice(row));
      expect(await both('readMemoryProposal', ['legacy_token', tokenIds.alice!, requestId], claimOf(tokenIds.alice!, ['team']), same)).toEqual(twice(null));
      expect(await both('readMemoryProposal', ['legacy_token', tokenIds.alice!, requestId], claimOf(tokenIds.alice!, []), same)).toEqual(twice(null));
      expect(await both('readMemoryProposal', ['legacy_token', tokenIds.alice!, requestId], bob, same)).toEqual(twice('permission_denied:principal_not_caller'));
      expect(await both('readMemoryProposal', ['legacy_token', tokenIds.alice!, requestId], null, same)).toEqual(twice('permission_denied:principal_not_caller'));
      expect(await both('readMemoryProposal', ['local_stdio', 'local', requestId], alice, same)).toEqual(twice('permission_denied:principal_not_caller'));
      expect(await both('readMemoryProposal', ['legacy_token', tokenIds.alice!, randomUUID()], alice, same)).toEqual(twice(null));
    } finally { spy.mockRestore(); }
  });

  test('the folder access read takes its readers from the caller\'s bound identity, whatever readers the client names, on both routes', async () => {
    // What the owner answers in process for everyone: the answers the remote caller must not match.
    expect(folder(await owner.readFolderAccess(EVERY_READER))).toEqual({
      rules: ['default:alice=member:alice-example', 'default:team-a=group:team-a+member:dana-member', 'spare:carol=member:carol-example+member:dana-member', 'team:bob=member:bob-example'],
      coverage: ['default:pending/', 'spare:pending/'],
    });
    expect({
      alice: await both('readFolderAccess', [EVERY_READER], alice, folder),
      bobAsksForAlice: await both('readFolderAccess', [[`member:${ALICE}`, 'group:team-a']], bob, folder),
      aliceAsksForNobody: await both('readFolderAccess', [[]], alice, folder),
      aliceAsksWithATextNotAList: await both('readFolderAccess', [`member:${ALICE}`], alice, folder),
      aliceNamesAForeignReader: await both('readFolderAccess', [[`member:${CAROL}`, 'group:team-b']], alice, folder),
    }).toEqual({
      // Alice holds `member:alice-example` and `group:team-a`: the two rules of `default` she meets, each showing only the readers she holds; the rule of `team` and `spare` are not hers.
      alice: twice({ rules: ['default:alice=member:alice-example', 'default:team-a=group:team-a'], coverage: ['default:pending/'] }),
      bobAsksForAlice: twice({ rules: [], coverage: ['default:pending/'] }),
      aliceAsksForNobody: twice({ rules: [], coverage: ['default:pending/'] }),
      aliceAsksWithATextNotAList: twice({ rules: [], coverage: ['default:pending/'] }),
      aliceNamesAForeignReader: twice({ rules: [], coverage: ['default:pending/'] }),
    });
  });

  test('the folder access read sends the rules and coverage of granted sources only, answers a caller with no claim or no bound member as nobody, and keeps the unreadable-rulebook row, on both routes', async () => {
    expect({
      bobGrantedSpareOnly: await both('readFolderAccess', [EVERY_READER], claimOf(tokenIds.bob!, ['spare']), folder),
      bobGrantedTeam: await both('readFolderAccess', [EVERY_READER], claimOf(tokenIds.bob!, ['team']), folder),
      unbound: await both('readFolderAccess', [EVERY_READER], unbound, folder),
      unknownClient: await both('readFolderAccess', [EVERY_READER], claimOf('g4-no-such-client', GRANTED), folder),
      local: await both('readFolderAccess', [EVERY_READER], claimOf('local', GRANTED), folder),
      noClaim: await both('readFolderAccess', [EVERY_READER], null, folder),
    }).toEqual({
      bobGrantedSpareOnly: twice({ rules: [], coverage: ['spare:pending/'] }),
      bobGrantedTeam: twice({ rules: ['team:bob=member:bob-example'], coverage: [] }),
      unbound: twice({ rules: [], coverage: ['default:pending/'] }),
      unknownClient: twice({ rules: [], coverage: ['default:pending/'] }),
      local: twice({ rules: [], coverage: ['default:pending/'] }),
      // No member claim names no grant: the closed answer covers everything (the caller's record reads it as nothing satisfied).
      noClaim: twice({ rules: [], coverage: ['!unreadable:'] }),
    });
  });

  test('an owner-bound caller with a grant of every source gets the answer the owner gives in process for any readers, on both routes', async () => {
    // The brain owner's credential: the readers it names are read as sent and every reader a rule names is shown, as in process.
    for (const readers of [IDENTITY[tokenIds.dana!]!, [`member:${ALICE}`], [`member:${BOB}`, `member:${CAROL}`], []]) {
      expect(await both('readFolderAccess', [readers], dana, folder)).toEqual(twice(folder(await owner.readFolderAccess(readers))));
    }
    expect((folder(await owner.readFolderAccess([`member:${ALICE}`])) as { rules: string[] }).rules.length).toBeGreaterThan(0);
  });

  test('the access member read answers the caller\'s own row, and a member a page the caller may read names without the email, on both routes', async () => {
    // What the owner answers in process: every member, email included.
    expect(members(await owner.readAccessMembers({ id: CAROL }))).toEqual(['carol-example|carol-example@example.test|person|']);
    expect({
      own: await both('readAccessMembers', [{ id: ALICE }], alice, members),
      householdNamedOnAReadablePage: await both('readAccessMembers', [{ id: BOB }], alice, members),
      namedOnlyOnAPageTheCallerMayNotRead: await both('readAccessMembers', [{ id: CAROL }], alice, members),
      namedOnlyInASourceOutsideTheGrant: await both('readAccessMembers', [{ id: CAROL }], bob, members),
      namedOnNoPage: await both('readAccessMembers', [{ id: EVE }], alice, members),
      noSuchMember: await both('readAccessMembers', [{ id: 'no-such-member' }], alice, members),
      notAnId: await both('readAccessMembers', [{ id: 'x'.repeat(5000) }], alice, members),
      unboundOwnId: await both('readAccessMembers', [{ id: ALICE }], unbound, members),
      noClaim: await both('readAccessMembers', [{ id: ALICE }], null, members),
    }).toEqual({
      own: twice(['alice-example|alice@example.test|person|team-a']),
      householdNamedOnAReadablePage: twice(['bob-example|null|person|']),
      namedOnlyOnAPageTheCallerMayNotRead: twice([]),
      namedOnlyInASourceOutsideTheGrant: twice([]),
      namedOnNoPage: twice([]),
      noSuchMember: twice([]),
      notAnId: twice([]),
      unboundOwnId: twice([]),
      noClaim: twice([]),
    });
  });

  test('the access member read refuses the list and email forms, and an argument that is no plain lookup, for every caller, on both routes', async () => {
    const forms: unknown[] = [{}, { includeRemoved: false }, { includeRemoved: true }, { email: 'alice@example.test' }, { id: ALICE, email: 'alice@example.test' }, { id: ALICE, includeRemoved: true }, { id: 7 }, null, 'alice-example', [ALICE]];
    for (const claim of [alice, dana, null]) {
      for (const form of forms) {
        const refused = await sendMember('readAccessMembers', [form], claim);
        expect({ form, claim: claim?.clientId, codes: [refused.frame.code, refused.txn.code], reasons: [String(refused.frame.reason), String(refused.txn.reason)] })
          .toEqual({ form, claim: claim?.clientId, codes: ['permission_denied', 'permission_denied'], reasons: ['member_directory_out_of_scope', 'member_directory_out_of_scope'] });
      }
    }
  });

  test('an owner-bound caller with a grant of every source reads any member by id as in process, the email included, on both routes', async () => {
    for (const id of [CAROL, DANA, EVE, BOB]) {
      const inProcess = (await owner.readAccessMembers({ id })) as unknown as Row[];
      expect(inProcess.length).toBe(1);
      expect(await both('readAccessMembers', [{ id }], dana, same)).toEqual(twice(inProcess));
    }
    expect(members((await owner.readAccessMembers({ id: EVE })) as unknown as Row[])).toEqual(['eve|eve@example.test|person|']);
  });


  const ids = (over: Partial<Record<'requestIds' | 'oauthClientIds' | 'legacyTokenIds' | 'localWriterIds', unknown>> = {}) =>
    ({ requestIds: [], oauthClientIds: [], legacyTokenIds: [], localWriterIds: [], ...over });
  const OUT = 'permission_denied:read_out_of_scope';

  test('the write attribution names answer a request of a page the caller may read, the principal it names and the caller\'s own credential, on both routes', async () => {
    // What the owner answers in process for every request: the answers the remote caller must not match.
    expect(names(await owner.readWriteAttributionNames(ids({ requestIds: [REQ.hush!, REQ.open!], legacyTokenIds: [tokenIds.dana!] }) as never))).toEqual({
      requests: [`${REQ.hush}:put_page`, `${REQ.open}:put_page`].sort(), clients: [], tokens: [TOKEN_NAME('dana')], writers: [],
    });
    expect({
      request: await both('readWriteAttributionNames', [ids({ requestIds: [REQ.open!] })], alice, names),
      requestAndItsPrincipal: await both('readWriteAttributionNames', [ids({ requestIds: [REQ.open!], legacyTokenIds: [tokenIds.alice!] })], alice, names),
      ownCredentialAlone: await both('readWriteAttributionNames', [ids({ legacyTokenIds: [tokenIds.alice!] })], alice, names),
      teamRequestAndPrincipal: await both('readWriteAttributionNames', [ids({ requestIds: [REQ.team!, REQ.open!], legacyTokenIds: [tokenIds.bob!, tokenIds.alice!] })], bob, names),
      nothingAsked: await both('readWriteAttributionNames', [ids()], alice, same),
      nothingAskedNoClaim: await both('readWriteAttributionNames', [ids()], null, same),
    }).toEqual({
      request: twice({ requests: [`${REQ.open}:put_page`], clients: [], tokens: [], writers: [] }),
      requestAndItsPrincipal: twice({ requests: [`${REQ.open}:put_page`], clients: [], tokens: [TOKEN_NAME('alice')], writers: [] }),
      ownCredentialAlone: twice({ requests: [], clients: [], tokens: [TOKEN_NAME('alice')], writers: [] }),
      teamRequestAndPrincipal: twice({ requests: [`${REQ.open}:put_page`, `${REQ.team}:put_page`].sort(), clients: [], tokens: [TOKEN_NAME('alice'), TOKEN_NAME('bob')].sort(), writers: [] }),
      nothingAsked: twice(NONE),
      nothingAskedNoClaim: twice(NONE),
    });
  });

  test('the write attribution names refuse a request of a page the caller may not read, a principal no readable request names, and any id of a call with no claim, naming none of them, on both routes', async () => {
    const unknownRequest = randomUUID();
    const refused = {
      requestOfAHiddenPage: await both('readWriteAttributionNames', [ids({ requestIds: [REQ.hush!] })], alice, names),
      oneHiddenAmongReadable: await both('readWriteAttributionNames', [ids({ requestIds: [REQ.open!, REQ.hush!] })], alice, names),
      requestOfASourceOutsideTheGrant: await both('readWriteAttributionNames', [ids({ requestIds: [REQ.away!] })], alice, names),
      unknownRequest: await both('readWriteAttributionNames', [ids({ requestIds: [unknownRequest] })], alice, names),
      notARequestId: await both('readWriteAttributionNames', [ids({ requestIds: ['not-a-uuid'] })], alice, names),
      principalOfAHiddenRequest: await both('readWriteAttributionNames', [ids({ requestIds: [REQ.open!], legacyTokenIds: [tokenIds.dana!] })], alice, names),
      principalNoRequestNames: await both('readWriteAttributionNames', [ids({ legacyTokenIds: [tokenIds.bob!] })], alice, names),
      otherCredential: await both('readWriteAttributionNames', [ids({ legacyTokenIds: [tokenIds.unbound!] })], alice, names),
      clientNoRequestNames: await both('readWriteAttributionNames', [ids({ oauthClientIds: ['g4-client-away'] })], alice, names),
      clientOfARequestOutsideTheGrant: await both('readWriteAttributionNames', [ids({ requestIds: [REQ.open!], oauthClientIds: ['g4-client-away'] })], alice, names),
      writerNoRequestNames: await both('readWriteAttributionNames', [ids({ localWriterIds: [randomUUID()] })], alice, names),
      requestWithNoClaim: await both('readWriteAttributionNames', [ids({ requestIds: [REQ.open!] })], null, names),
      principalWithNoClaim: await both('readWriteAttributionNames', [ids({ legacyTokenIds: [tokenIds.alice!] })], null, names),
      unboundOwnRequest: await both('readWriteAttributionNames', [ids({ requestIds: [REQ.hush!] })], unbound, names),
    };
    expect(refused as Record<string, unknown>).toEqual(Object.fromEntries(Object.keys(refused).map(k => [k, twice(OUT)])));
  });

  test('the write attribution names refuse a field that is no list of strings, a list of more than 1024 ids, and an id list that is no record, before any read, on both routes', async () => {
    const tooMany = Array.from({ length: 1025 }, () => randomUUID());
    expect({
      scalar: await both('readWriteAttributionNames', [ids({ requestIds: REQ.open })], alice, names),
      mixed: await both('readWriteAttributionNames', [ids({ requestIds: [REQ.open!, 7] })], alice, names),
      tooMany: await both('readWriteAttributionNames', [ids({ requestIds: tooMany })], alice, names),
      tooManyTokens: await both('readWriteAttributionNames', [ids({ legacyTokenIds: tooMany })], alice, names),
      notARecord: await both('readWriteAttributionNames', [[REQ.open]], alice, names),
      missingField: await both('readWriteAttributionNames', [{ requestIds: [REQ.open!] }], alice, names),
    }).toEqual({
      scalar: twice('permission_denied:invalid_argument'),
      mixed: twice('permission_denied:invalid_argument'),
      tooMany: twice('permission_denied:too_many_ids'),
      tooManyTokens: twice('permission_denied:too_many_ids'),
      notARecord: twice('permission_denied:invalid_argument'),
      missingField: twice('permission_denied:invalid_argument'),
    });
  });

  test('an owner-bound caller with a grant of every source reads the names behind any request or principal as in process, on both routes', async () => {
    const asked = ids({ requestIds: [REQ.hush!, REQ.team!, REQ.open!, REQ.away!], legacyTokenIds: [tokenIds.dana!, tokenIds.bob!, tokenIds.alice!] });
    const inProcess = names(await owner.readWriteAttributionNames(asked as never));
    expect((inProcess as { requests: string[] }).requests.length).toBe(4);
    expect(await both('readWriteAttributionNames', [asked], dana, names)).toEqual(twice(inProcess));
    // A caller with no grant still reads nothing: the owner-bound claim holds a grant here, a call with no claim holds none.
    expect(await both('readWriteAttributionNames', [asked], null, names)).toEqual(twice(OUT));
  });

  test('a cancelled attribution read stops before it reads a request', async () => {
    const ctrl = new AbortController();
    let calls = 0;
    const orig = owner.readWriteRequestById;
    const spy = spyOn(owner, 'readWriteRequestById').mockImplementation((async function (this: RustEngine, ...args: Parameters<RustEngine['readWriteRequestById']>) { calls += 1; return orig.apply(this, args); }) as never);
    ctrl.abort();
    const scoped = remoteArgScope(owner, 'readWriteAttributionNames', (...args) => owner.readWriteAttributionNames(...(args as Parameters<RustEngine['readWriteAttributionNames']>)), () => true)!;
    try {
      const outcome = await withRequestSignal(ctrl.signal, () => asCaller(() => scoped(ids({ requestIds: [REQ.open!] })), alice)).then(() => 'answered', (e: { name?: string }) => String(e.name));
      expect({ outcome, calls }).toEqual({ outcome: 'AbortError', calls: 0 });
    } finally { spy.mockRestore(); }
  });

  // ---- Group C: reads keyed by page ids (and page-and-chunk ids) the client chose ----

  const PAGE_ID: Record<string, number> = {};
  const SEG: Record<string, { pageId: number; chunks: number[] }> = {};
  const HOLD_PATH: Record<string, string> = { open: 'notes/household-open.md', hush: 'notes/household-hush.md', spare: 'notes/spare-carol.md' };
  const HOLD_SOURCE: Record<string, string> = { open: 'default', hush: 'default', spare: 'spare' };

  beforeAll(async () => {
    for (const [name, slug, sourceId] of [['open', 'notes/household-open', 'default'], ['hush', 'notes/household-hush', 'default'], ['team', 'notes/team-open', 'team'], ['spare', 'notes/spare-carol', 'spare']] as const) {
      PAGE_ID[name] = Number((await owner.getPage(slug, { sourceId }))!.id);
    }
    // A hold on three of the pages: the readable page, the hushed page of the same source, and the page of `spare`.
    for (const name of Object.keys(HOLD_PATH)) {
      const sourceId = HOLD_SOURCE[name]!;
      const incarnation = (await owner.readSourceMembership(sourceId))!.incarnation;
      const path = HOLD_PATH[name]!;
      await owner.writeOpCheckpointRecord(GIT_HOLD_OP, `${sourceId}:${incarnation}:${path}`, [{ version: 1, source_id: sourceId, incarnation, path, page_id: PAGE_ID[name], held_at: '2026-01-01T00:00:00.000Z', code: 'invalid_frontmatter' }] as never);
    }
    // Two segmented pages in `default`: one the household reads, one only carol and dana read.
    await owner.setConfig('pages.segmented_storage', 'on');
    for (const [name, readers] of [['open', [`member:${ALICE}`, `member:${BOB}`]], ['hush', [`member:${CAROL}`, `member:${DANA}`]]] as const) {
      const slug = `notes/seg-${name}`;
      const file = join(dir, `${slug.replaceAll('/', '-')}.md`);
      writeFileSync(file, `---\ntype: note\ntitle: ${slug}\nreadable_by: [${readers.map(r => `"${r}"`).join(', ')}]\n---\n\n${conversationBody(256 * 1024, { seed: name === 'open' ? 11 : 12 })}\n`);
      expect((await importStreamedMarkdownFile(owner, file, `${slug}.md`, { noEmbed: true }, statSync(file), await readPageBodyPolicy(owner))).status).toBe('imported');
      SEG[name] = { pageId: Number((await owner.getPage(slug))!.id), chunks: (await owner.getChunks(slug)).map(c => Number(c.id)) };
      expect(SEG[name]!.chunks.length).toBeGreaterThan(2);
    }
    __resetPrivateVisibilityCacheForTests();
  }, 300_000);

  const REFUSED = 'permission_denied:read_out_of_scope';

  test('the page-keyed reads answer a page the caller may read, and refuse a list that names one it may not, whatever the id, on both routes', async () => {
    const readsOf: Array<[string, (ids: number[]) => unknown[]]> = [
      ['readPageRevisionAttribution', ids => [ids[0]]],
      ['readPageTitlesById', ids => [ids]],
      ['readReferrerRecordPages', ids => [ids]],
    ];
    for (const [member, args] of readsOf) {
      const inProcess = async (ids: number[], claim: MemberClaim) => asCaller(() => (owner as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[member]!(...args(ids)), claim);
      const single = member === 'readPageRevisionAttribution';
      const outcome = {
        readable: await both(member, args([PAGE_ID.open!]), alice, same),
        hushed: await both(member, args([PAGE_ID.hush!]), alice, same),
        grantedButUnreadable: await both(member, args([PAGE_ID.team!]), alice, same),
        outsideTheGrant: await both(member, args([PAGE_ID.spare!]), alice, same),
        noSuchPage: await both(member, args([987654321]), alice, same),
        notAnId: await both(member, [single ? 'x' : ['x']], alice, same),
        noClaim: await both(member, args([PAGE_ID.open!]), null, same),
        unbound: await both(member, args([PAGE_ID.open!]), unbound, same),
        ...(single ? {} : {
          readableAndHushed: await both(member, args([PAGE_ID.open!, PAGE_ID.hush!]), alice, same),
          readableAndOutside: await both(member, args([PAGE_ID.open!, PAGE_ID.spare!]), alice, same),
          empty: await both(member, args([]), alice, same),
        }),
      };
      expect({ member, outcome }).toEqual({ member, outcome: {
        readable: twice(await inProcess([PAGE_ID.open!], alice)),
        hushed: twice(REFUSED), grantedButUnreadable: twice(REFUSED), outsideTheGrant: twice(REFUSED), noSuchPage: twice(REFUSED),
        notAnId: twice(REFUSED), noClaim: twice(REFUSED), unbound: twice(REFUSED),
        ...(single ? {} : { readableAndHushed: twice(REFUSED), readableAndOutside: twice(REFUSED), empty: twice(await inProcess([], alice)) }),
      } });
    }
    // The in-process answer for the hushed page is not empty: the refusal is the guard's, not an empty page.
    expect(await owner.readPageTitlesById([PAGE_ID.hush!])).toEqual([{ id: PAGE_ID.hush!, title: 'Household hush' }]);
  });

  test('an owner-bound caller with a grant of every source reads the page-keyed answers of the pages it may read as in process, and is refused the others, on both routes', async () => {
    // dana reads the hushed page and the team page; the household page names alice and bob alone, so the brain owner is refused it as in process it reads nothing of it.
    const ids = [PAGE_ID.hush!, PAGE_ID.team!];
    const inProcess = async <T>(fn: () => Promise<T>) => asCaller(fn, dana);
    expect(await both('readPageTitlesById', [ids], dana, same)).toEqual(twice(await inProcess(() => owner.readPageTitlesById(ids))));
    expect(await both('readReferrerRecordPages', [ids], dana, same)).toEqual(twice(await inProcess(() => owner.readReferrerRecordPages(ids))));
    expect(await both('readPageRevisionAttribution', [PAGE_ID.hush!], dana, same)).toEqual(twice(await inProcess(() => owner.readPageRevisionAttribution(PAGE_ID.hush!))));
    expect((await owner.readPageTitlesById(ids)).length).toBe(2);
    expect(await both('readPageTitlesById', [[...ids, PAGE_ID.open!]], dana, same)).toEqual(twice(REFUSED));
    expect(await both('readPageTitlesById', [[PAGE_ID.spare!]], dana, same)).toEqual(twice(REFUSED));
  });

  /** The hold rows of a held-hit answer as lines: each hold as `source:path`, then the count. */
  const holdLines = (v: unknown) => {
    const rows = v as Array<{ record: { source_id: string; path: string } | null; could_affect: number | string | null }>;
    return { holds: rows.filter(r => r.record).map(r => `${r.record!.source_id}:${r.record!.path}`).sort(), count: rows.filter(r => !r.record).map(r => Number(r.could_affect)) };
  };
  /** The relevance pattern the search builds for one query word. */
  const word = (w: string) => `(^|[^[:alnum:]])${w}([^[:alnum:]]|$)`;
  const heldQuery = (pageIds: number[], sourceIds: string[], types: string[] = ['note'], patterns: string[] = [word('household')]) => [{ pageIds: pageIds.map(String), sourceIds, types, patterns }];

  test('the held hit read answers the holds of the pages the caller may read in the sources it holds, and counts nothing it may not read, on both routes', async () => {
    const every = Object.values(PAGE_ID);
    // In process, for the same hostile query, every hold is named and the type and title tests count every held file of every source.
    expect(holdLines(await owner.readHeldHitRows(heldQuery(every, ALL)[0] as never))).toEqual({
      holds: ['default:notes/household-hush.md', 'default:notes/household-open.md', 'spare:notes/spare-carol.md'], count: [3],
    });
    // A type or a title word names held files too, with no page named: in process it counts them, of any page.
    expect(holdLines(await owner.readHeldHitRows(heldQuery([], ALL)[0] as never))).toEqual({ holds: [], count: [3] });
    expect(holdLines(await owner.readHeldHitRows(heldQuery([], ALL, [], [word('hush')])[0] as never))).toEqual({ holds: [], count: [1] });
    expect({
      typeOfAHiddenPage: await both('readHeldHitRows', heldQuery([], ALL), alice, holdLines),
      titleWordOfAHiddenPage: await both('readHeldHitRows', heldQuery([], ALL, [], [word('hush')]), alice, holdLines),
      hostile: await both('readHeldHitRows', heldQuery(every, ALL), alice, holdLines),
      readableOnly: await both('readHeldHitRows', heldQuery([PAGE_ID.open!], ['default']), alice, holdLines),
      hushedOnly: await both('readHeldHitRows', heldQuery([PAGE_ID.hush!], ['default']), alice, holdLines),
      noPageNamed: await both('readHeldHitRows', heldQuery([], ALL), alice, holdLines),
      sourceOutsideTheGrant: await both('readHeldHitRows', heldQuery(every, ['spare']), alice, holdLines),
      noSource: await both('readHeldHitRows', heldQuery(every, []), alice, holdLines),
      noClaim: await both('readHeldHitRows', heldQuery(every, ALL), null, holdLines),
      notIds: await both('readHeldHitRows', [{ pageIds: ['x', '1e3', '-1', ''], sourceIds: ALL, types: [], patterns: [] }], alice, holdLines),
    }).toEqual({
      // A type or title word is never counted for the caller: it would show whether a page it may not read is held. The count is the holds of the pages it may read that the query names.
      typeOfAHiddenPage: twice({ holds: [], count: [0] }),
      titleWordOfAHiddenPage: twice({ holds: [], count: [0] }),
      // The hold of the readable page, and a count of that one hold: the hushed page and the page of `spare` are not named in the count.
      hostile: twice({ holds: ['default:notes/household-open.md'], count: [1] }),
      readableOnly: twice({ holds: ['default:notes/household-open.md'], count: [1] }),
      hushedOnly: twice({ holds: [], count: [0] }),
      noPageNamed: twice({ holds: [], count: [0] }),
      sourceOutsideTheGrant: twice({ holds: [], count: [0] }),
      noSource: twice({ holds: [], count: [0] }),
      noClaim: twice({ holds: [], count: [0] }),
      notIds: twice({ holds: [], count: [0] }),
    });
  });

  test('an owner-bound caller with a grant of every source reads the holds of the pages it may read as in process, on both routes', async () => {
    // dana reads the hushed page, not the household page: the hold of the household page is not sent, and the count is that of the pages it may read.
    const query = heldQuery([PAGE_ID.hush!], ALL, [], []);
    const inProcess = holdLines(await asCaller(() => owner.readHeldHitRows(query[0] as never), dana));
    expect(inProcess).toEqual({ holds: ['default:notes/household-hush.md'], count: [1] });
    expect(await both('readHeldHitRows', query, dana, holdLines)).toEqual(twice(inProcess));
    expect(await both('readHeldHitRows', heldQuery([PAGE_ID.hush!, PAGE_ID.open!, PAGE_ID.spare!], ALL, [], []), dana, holdLines)).toEqual(twice(inProcess));
    expect(holdLines(await owner.readHeldHitRows(heldQuery([PAGE_ID.hush!, PAGE_ID.open!], ALL, [], [])[0] as never)).holds.length).toBe(2);
  });

  test('the segment region read answers the chunks of a page the caller may read, and nothing for a page it may not or a chunk of another page, on both routes', async () => {
    const hits = (page: string, chunks: number[]) => chunks.map(chunkId => ({ pageId: SEG[page]!.pageId, chunkId }));
    const regions = (v: unknown): string[] => (v as Array<{ chunk_id: number; byte_start: number }>).map(r => `${r.chunk_id}@${r.byte_start}`);
    const own = hits('open', SEG.open!.chunks);
    const hushed = hits('hush', SEG.hush!.chunks);
    const crossed = [{ pageId: SEG.open!.pageId, chunkId: SEG.hush!.chunks[0]! }];
    const inProcess = regions(await asCaller(() => owner.readSegmentRegions!(own), alice));
    expect((inProcess as string[]).length).toBe(own.length);
    expect(regions(await owner.readSegmentRegions!(hushed)).length).toBe(hushed.length);
    expect({
      readable: await both('readSegmentRegions', [own], alice, regions),
      hushed: await both('readSegmentRegions', [hushed], alice, regions),
      mixed: await both('readSegmentRegions', [[...own, ...hushed]], alice, regions),
      chunkOfAnotherPage: await both('readSegmentRegions', [crossed], alice, regions),
      emptyList: await both('readSegmentRegions', [[]], alice, regions),
      noClaim: await both('readSegmentRegions', [own], null, regions),
      notHits: await both('readSegmentRegions', [[{ pageId: 'x', chunkId: 1 }, { pageId: 1 }, null, 7]], alice, regions),
    }).toEqual({
      readable: twice(inProcess), hushed: twice([]), mixed: twice(inProcess), chunkOfAnotherPage: twice([]), emptyList: twice([]), noClaim: twice([]), notHits: twice([]),
    });
  });

  test('an owner-bound caller with a grant of every source reads the regions of a page it may read as in process, on both routes', async () => {
    const regions = (v: unknown): string[] => (v as Array<{ chunk_id: number; byte_start: number }>).map(r => `${r.chunk_id}@${r.byte_start}`);
    const hushed = SEG.hush!.chunks.map(chunkId => ({ pageId: SEG.hush!.pageId, chunkId }));
    const inProcess = regions(await asCaller(() => owner.readSegmentRegions!(hushed), dana));
    expect((inProcess as string[]).length).toBe(hushed.length);
    expect(await both('readSegmentRegions', [hushed], dana, regions)).toEqual(twice(inProcess));
  });

  // ---- Group E: reads of the fact pool, and reads keyed by fact ids the client chose ----

  type Fn = (...args: unknown[]) => Promise<unknown>;
  const member = (name: string): Fn => (owner as unknown as Record<string, Fn>)[name]!.bind(owner);
  /** One fact each: its source, the page holding it, its visibility and whether it carries an embedding. Every fact is a typed claim of its own entity. */
  const FACTS: Array<{ name: string; source: string; holding: string; visibility: 'world' | 'private'; embedded: boolean }> = [
    { name: 'open', source: 'default', holding: 'notes/pool-open', visibility: 'world', embedded: true },
    { name: 'bare-open', source: 'default', holding: 'notes/pool-open', visibility: 'world', embedded: false },
    { name: 'mine-private', source: 'default', holding: 'notes/pool-open', visibility: 'private', embedded: true },
    { name: 'house', source: 'default', holding: 'notes/household-open', visibility: 'world', embedded: true },
    { name: 'hush', source: 'default', holding: 'notes/household-hush', visibility: 'world', embedded: true },
    { name: 'team', source: 'team', holding: 'notes/pool-team', visibility: 'world', embedded: true },
    { name: 'team-readers', source: 'team', holding: 'notes/team-open', visibility: 'world', embedded: true },
    { name: 'spare', source: 'spare', holding: 'notes/pool-spare', visibility: 'world', embedded: true },
    { name: 'bare-spare', source: 'spare', holding: 'notes/pool-spare', visibility: 'world', embedded: false },
  ];
  const FACT_ID: Record<string, number> = {};
  const entityOf = (name: string) => `people/g4-${name}`;
  let vector: { literal: string; type: 'halfvec' | 'vector'; model: string; dims: number };
  let declared = false;

  beforeAll(async () => {
    const column = (await owner.readFactsEmbeddingColumn())!;
    declared = column.dims > 0;
    // Pages that name no reader hold the facts a pool shows (a pool hides the facts of a page that names readers, for every caller).
    for (const [slug, sourceId] of [['notes/pool-open', 'default'], ['notes/pool-team', 'team'], ['notes/pool-spare', 'spare']] as const) await owner.putPage(slug, PAGE('note', slug, 'Names no reader.'), { sourceId });
    __resetPrivateVisibilityCacheForTests();
    vector = { literal: `[${Array.from(basisEmbedding(0)).join(',')}]`, type: column.type === 'halfvec' ? 'halfvec' : 'vector', model: 'm1', dims: 1536 };
    for (const source of ALL) {
      const rows = FACTS.filter(f => f.source === source);
      const out = await owner.insertFacts(rows.map((f, i) => ({
        fact: `${f.name} trip was called off`, kind: 'fact', entity_slug: entityOf(f.name), visibility: f.visibility, source: 'cli:extract-conversation-facts:chat',
        source_session: 'session-g4-pool', source_markdown_slug: f.holding, row_num: i + 1, dimension: 'location', value: `city-${f.name}`,
        valid_from: new Date(Date.UTC(2026, 4, 1 + i)), claim_metric: 'revenue', claim_value: 10 + i, claim_unit: 'usd', claim_period: '2026',
        embedding: f.embedded ? basisEmbedding(0) : null, embedding_model: f.embedded ? 'm1' : null,
      })) as never, { source_id: source });
      rows.forEach((f, i) => { FACT_ID[f.name] = Number(out.ids[i]); });
    }
  }, 120_000);

  const ENTITIES = FACTS.map(f => ({ source_id: f.source, entity_slug: entityOf(f.name) }));
  const KEYS = FACTS.map(f => entityOf(f.name));
  /** The pool reads with the arguments each takes for one scope. */
  const POOL: Record<string, (scope: Row) => unknown[]> = {
    listNearestFacts: scope => [{ scope, filters: {}, vector, declared, limit: 50, hnswIterativeScan: false }],
    countUncomparableFacts: scope => [{ scope, filters: {}, dims: 1536, model: 'm1', declared }],
    listCallOffCueFacts: scope => [scope, ENTITIES],
    listPoolEntityPairs: scope => [scope, {}],
    listPoolUnbackedKeys: scope => [scope, KEYS, 50],
    // The four readers found unguarded in review: the pool's second read of ranked ids, the slot history, the relevance arms and the saved fact match.
    listPooledFactRows: scope => [scope, {}, Object.values(FACT_ID)],
    listSlotRows: scope => [scope, ENTITIES.map(e => ({ ...e, dimension: 'location' })), {}],
    listFactsForRelevance: scope => [{ arm: 'keyword', scope, filters: {}, vector: null, terms: 'trip', limit: 50 }],
    matchSavedFacts: scope => [{ sources: (scope.sourceIds as string[] | undefined)?.length ? scope.sourceIds : [scope.sourceId ?? 'default'], terms: ['trip'], pats: [null], cue: CORRECTION_CUE, supersede: false, excludePrivate: scope.excludePrivate === true, worldOnly: scope.worldOnly === true }],
  };
  const HOSTILE = (): Row => ({ sourceIds: ALL, worldOnly: false, excludePrivate: false });
  /** The scope the server must set for `claim`: its grant, world facts only unless it is the brain owner's, page privacy on. */
  const SAFE = (claim: MemberClaim): Row => ({ sourceIds: [...claim.allowedSources!], worldOnly: claim !== dana, excludePrivate: true });
  /** The entities an answer names, each once; a count answer names its sources and counts. */
  const named: Pick = v => [...new Set((v as Row[]).map(r => (typeof r.n === 'number' || typeof r.n === 'string') ? `${r.source_id}:${r.n}` : String(r.entity_slug)))].sort();
  const sortedNames = (...names: string[]) => names.map(entityOf).sort();

  test('a fact pool read answers the pool of the caller\'s own grant and visibility, whatever scope the client sends, on both routes', async () => {
    const seen: Record<string, unknown> = {};
    for (const [name, argsOf] of Object.entries(POOL)) {
      for (const claim of [alice, bob]) {
        const safe = named(await asCaller(() => member(name)(...argsOf(SAFE(claim))), claim));
        // The same read with the client's own scope, run in process: it names facts the caller may not read.
        const unguarded = named(await asCaller(() => member(name)(...argsOf(HOSTILE())), claim));
        expect({ name, claim: claim.clientId, unguardedDiffers: JSON.stringify(unguarded) !== JSON.stringify(safe) }).toEqual({ name, claim: claim.clientId, unguardedDiffers: true });
        expect({ name, claim: claim.clientId, answer: await both(name, argsOf(HOSTILE()), claim, named) }).toEqual({ name, claim: claim.clientId, answer: twice(safe) });
        seen[`${name}:${claim === alice ? 'alice' : 'bob'}`] = safe;
      }
    }
    // The pool of a plain member is the world facts of its granted sources on pages that name no reader: the facts on a page that
    // names readers (`house`, `hush`, `team-readers`) are in no pool, the private fact is not world, and nothing of `spare` reaches
    // alice or bob. The nearest read names the facts that carry an embedding, the pairs read every fact.
    for (const who of ['alice', 'bob']) {
      expect(seen[`listNearestFacts:${who}`]).toEqual(sortedNames('open', 'team'));
      expect(seen[`listPoolEntityPairs:${who}`]).toEqual(sortedNames('bare-open', 'open', 'team'));
      for (const reader of ['listPooledFactRows', 'listSlotRows', 'listFactsForRelevance', 'matchSavedFacts']) expect({ reader, answer: seen[`${reader}:${who}`] }).toEqual({ reader, answer: sortedNames('bare-open', 'open', 'team') });
    }
  });

  test('a fact pool read with a scope that names no source the caller holds reads nothing, and a scope that names none reads the default source, on both routes', async () => {
    for (const [name, argsOf] of Object.entries(POOL)) {
      const out = (scope: Row) => both(name, argsOf(scope), alice, named);
      expect({ name, outside: await out({ sourceIds: ['spare'], worldOnly: true, excludePrivate: true }) }).toEqual({ name, outside: twice([]) });
      expect({ name, outsideId: await out({ sourceId: 'spare', worldOnly: false, excludePrivate: false }) }).toEqual({ name, outsideId: twice([]) });
      expect({ name, noClaim: await both(name, argsOf(HOSTILE()), null, named) }).toEqual({ name, noClaim: twice([]) });
      const byDefault = named(await asCaller(() => member(name)(...argsOf({ sourceIds: ['default'], worldOnly: true, excludePrivate: true })), alice));
      expect({ name, none: await out({}) }).toEqual({ name, none: twice(byDefault) });
      expect({ name, oneSource: await out({ sourceId: 'default', sourceIds: [], worldOnly: false }) }).toEqual({ name, oneSource: twice(byDefault) });
    }
  });

  test('a fact pool read from an owner-bound caller with a grant of every source reads private facts as in process, and the trust floor of a client stays, on both routes', async () => {
    for (const [name, argsOf] of Object.entries(POOL)) {
      const inProcess = named(await asCaller(() => member(name)(...argsOf(SAFE(dana))), dana));
      expect({ name, answer: await both(name, argsOf(HOSTILE()), dana, named) }).toEqual({ name, answer: twice(inProcess) });
    }
    // The owner's pool holds the private fact; a plain member's does not.
    expect(named(await asCaller(() => member('listPoolEntityPairs')(...POOL.listPoolEntityPairs!(SAFE(dana))), dana))).toContain(entityOf('mine-private'));
    // A client trust floor stays: the strictest tier empties the pool of these agent-written facts, as it does in process.
    const strict = { ...HOSTILE(), minTrust: 'user_confirmed' };
    const inProcess = named(await asCaller(() => member('listPoolEntityPairs')({ ...SAFE(dana), minTrust: 'user_confirmed' }, {}), dana));
    expect(inProcess).toEqual([]);
    expect(await both('listPoolEntityPairs', [strict, {}], dana, named)).toEqual(twice(inProcess));
  });

  test('the call-off cue read and the unbacked key read drop the pairs and keys that are not the caller\'s, on both routes', async () => {
    const outside = ENTITIES.filter(e => e.source_id === 'spare');
    expect({
      pairsOutsideTheGrant: await both('listCallOffCueFacts', [{ sourceIds: ALL, worldOnly: false, excludePrivate: false }, outside], alice, named),
      pairsNotRecords: await both('listCallOffCueFacts', [HOSTILE(), [null, 'x', { source_id: 'default' }, { source_id: 'default', entity_slug: 7 }]], alice, named),
      pairsNotAList: await both('listCallOffCueFacts', [HOSTILE(), 'x'], alice, named),
      noKeys: await both('listPoolUnbackedKeys', [HOSTILE(), [], 50], alice, named),
      limitNotANumber: await both('listPoolUnbackedKeys', [HOSTILE(), KEYS, '50'], alice, named),
      keysNotAList: await both('listPoolUnbackedKeys', [HOSTILE(), 'x', 50], alice, named),
    }).toEqual({
      pairsOutsideTheGrant: twice([]), pairsNotRecords: twice([]), pairsNotAList: twice([]), noKeys: twice([]), limitNotANumber: twice([]), keysNotAList: twice([]),
    });
  });

  test('the relevance read, the slot read and the saved fact match drop what names a source or entity outside the grant, on both routes', async () => {
    const hostile = HOSTILE();
    const entityArm = (name: string, arm: 'entity' | 'entity_ended') => [{ arm, scope: hostile, filters: {}, vector: null, entity: { sourceId: FACTS.find(f => f.name === name)!.source, slug: entityOf(name) }, limit: 50 }];
    const slot = (name: string) => [hostile, [{ source_id: FACTS.find(f => f.name === name)!.source, entity_slug: entityOf(name), dimension: 'location' }], {}];
    const match = (over: Row) => [{ sources: ALL, terms: ['trip'], pats: [null], cue: CORRECTION_CUE, supersede: false, excludePrivate: false, worldOnly: false, ...over }];
    expect({
      entityOfTheGrant: await both('listFactsForRelevance', entityArm('open', 'entity'), alice, named),
      entityOutsideTheGrant: await both('listFactsForRelevance', entityArm('spare', 'entity'), alice, named),
      endedEntityOutsideTheGrant: await both('listFactsForRelevance', entityArm('spare', 'entity_ended'), alice, named),
      privateEntity: await both('listFactsForRelevance', entityArm('mine-private', 'entity'), alice, named),
      slotOfTheGrant: await both('listSlotRows', slot('open'), alice, named),
      slotOutsideTheGrant: await both('listSlotRows', slot('spare'), alice, named),
      noSlots: await both('listSlotRows', [hostile, [], {}], alice, named),
      noSources: await both('matchSavedFacts', match({ sources: [] }), alice, named),
      sourcesOutsideTheGrant: await both('matchSavedFacts', match({ sources: ['spare'] }), alice, named),
      sourcesNotAList: await both('matchSavedFacts', match({ sources: 'spare' }), alice, named),
      noClaim: await both('matchSavedFacts', match({}), null, named),
    }).toEqual({
      entityOfTheGrant: twice([entityOf('open')]),
      entityOutsideTheGrant: twice([]), endedEntityOutsideTheGrant: twice([]), privateEntity: twice([]),
      slotOfTheGrant: twice([entityOf('open')]), slotOutsideTheGrant: twice([]), noSlots: twice([]),
      noSources: twice([]), sourcesOutsideTheGrant: twice([]), sourcesNotAList: twice([]), noClaim: twice([]),
    });
    // The refusals are the guard's: the same reads in process, with the same arguments, name the entity of `spare`.
    expect(named(await asCaller(() => member('listFactsForRelevance')(...entityArm('spare', 'entity')), alice))).toEqual([entityOf('spare')]);
    expect(named(await asCaller(() => member('listSlotRows')(...slot('spare')), alice))).toEqual([entityOf('spare')]);
    expect(named(await asCaller(() => member('matchSavedFacts')(...match({ sources: ['spare'] })), alice))).toEqual(sortedNames('bare-spare', 'spare'));
  });

  const claimNames: Pick = v => (v as Row[]).map(r => String(r.entity_slug)).sort();
  const PAGES = [...new Set(FACTS.map(f => f.holding))];
  test('the typed claim read answers the claims on pages the caller may read that it may read, and refuses a list of more than 1024 slugs, on both routes', async () => {
    const inProcessAll = claimNames(await owner.listTypedClaimFactsAtPages(PAGES, KEYS));
    expect(inProcessAll).toEqual(KEYS.slice().sort());
    expect({
      alice: await both('listTypedClaimFactsAtPages', [PAGES, KEYS], alice, claimNames),
      bob: await both('listTypedClaimFactsAtPages', [PAGES, KEYS], bob, claimNames),
      aliceOutsideSlugs: await both('listTypedClaimFactsAtPages', [['notes/spare-carol'], KEYS], alice, claimNames),
      noPages: await both('listTypedClaimFactsAtPages', [[], KEYS], alice, claimNames),
      noEntities: await both('listTypedClaimFactsAtPages', [PAGES, []], alice, claimNames),
      noClaim: await both('listTypedClaimFactsAtPages', [PAGES, KEYS], null, claimNames),
      tooManyPages: await both('listTypedClaimFactsAtPages', [Array.from({ length: 1025 }, (_, i) => `p${i}`), KEYS], alice, claimNames),
      tooManyEntities: await both('listTypedClaimFactsAtPages', [PAGES, Array.from({ length: 1025 }, (_, i) => `e${i}`)], alice, claimNames),
      notAList: await both('listTypedClaimFactsAtPages', [PAGES, 'x'], alice, claimNames),
    }).toEqual({
      // Alice and bob: the world claims in their grant on pages that name no reader. Not the private claim, the claims of `spare`, or the claims on a page that names readers, which no fact read shows (the brain's page privacy floor hides them, whoever the reader).
      alice: twice(sortedNames('bare-open', 'open', 'team')),
      bob: twice(sortedNames('bare-open', 'open', 'team')),
      aliceOutsideSlugs: twice([]), noPages: twice([]), noEntities: twice([]), noClaim: twice([]),
      tooManyPages: twice('permission_denied:too_many_slugs'), tooManyEntities: twice('permission_denied:too_many_slugs'), notAList: twice('permission_denied:invalid_argument'),
    });
  });

  test('the typed claim read answers an owner-bound caller with a grant of every source the claims it may read, the private claim included, on both routes', async () => {
    const answered = await both('listTypedClaimFactsAtPages', [PAGES, KEYS], dana, claimNames);
    // The owner's credential reads the private claim and the claims of every granted source; the claims on a page that names readers stay hidden by the page privacy floor.
    expect(answered).toEqual(twice(sortedNames('bare-open', 'bare-spare', 'mine-private', 'open', 'spare', 'team')));
  });

  for (const poolMember of ['listFactHoldingRefs', 'listFactSourcePages']) test(`relaxed pool privacy keeps nonowners strict and preserves the owner reference bytes for ${poolMember}`, async () => {
    const rules = await Promise.all(ALL.map(source => owner.listAccessRules(source)));
    const savedFloor = await owner.getConfig('search.remote_private_pages');
    const savedRestrictions = await owner.getConfig('access.restrictions_present');
    try {
      for (const [i, source] of ALL.entries()) await owner.applyAccessRuleChanges(source, { remove: rules[i]!.map(rule => rule.rule_id), insert: [], pending: [], revision: 2, actor: 'g6-test' });
      await owner.setConfig('search.remote_private_pages', 'visible');
      await owner.setConfig('access.restrictions_present', '0');
      await owner.putPage('notes/g6-owner-private-pool', PAGE('note', 'Private owner pool', 'Owner private origin.', { visibility: 'private' }));
      const inserted = await owner.insertFacts([{ fact: 'Private origin pool fact', kind: 'fact', visibility: 'world', source: 'cli:extract-conversation-facts:chat', source_markdown_slug: 'notes/g6-owner-private-pool' }] as never, { source_id: 'default' });
      const ids = [Number(inserted.ids[0])];
      __resetPrivateVisibilityCacheForTests();
      expect(await owner.readOwnerOnlySourcesPresent()).toBe(false);
      expect((await Promise.all(ALL.map(source => owner.listAccessRules(source)))).flat()).toEqual([]);
      expect(await asCaller(() => resolveExcludePrivatePages(owner as unknown as BrainEngine, true), alice)).toBe(false);
      const answers: Record<string, unknown> = {};
      for (const name of [poolMember]) {
        const reference = await asCaller(() => member(name)(ids), dana);
        expect((reference as unknown[]).length).toBeGreaterThan(0);
        answers[name] = { member: await both(name, [ids], alice, same), owner: await both(name, [ids], dana, same), reference };
      }
      for (const name of [poolMember]) {
        const answer = answers[name] as { member: unknown; owner: unknown; reference: unknown };
        expect(answer.member).toEqual(twice('permission_denied:read_out_of_scope'));
        expect(answer.owner).toEqual(twice(answer.reference));
      }
    } finally {
      for (const [i, source] of ALL.entries()) await owner.applyAccessRuleChanges(source, { remove: [], insert: rules[i]!, pending: [], revision: 3, actor: 'g6-test' });
      await owner.setConfig('search.remote_private_pages', savedFloor ?? 'false');
      await owner.setConfig('access.restrictions_present', savedRestrictions ?? '1');
      __resetPrivateVisibilityCacheForTests();
    }
  });

  /** A fact-id read as comparable lines. */
  const factIdLines = (v: unknown): string[] => (v as Row[]).map(r => `${r.id}:${r.slug ?? r.page_id}`).sort();
  for (const name of ['listFactHoldingRefs', 'listFactSourcePages']) {
    test(`${name} answers facts the caller may read and refuses a list that names one it may not, on both routes`, async () => {
      const inProcess = async (ids: number[], claim: MemberClaim) => factIdLines(await asCaller(() => member(name)(ids), claim));
      const one = (id: string) => both(name, [[FACT_ID[id]!]], alice, factIdLines);
      const outcome = {
        readable: await one('open'),
        readableTwo: await both(name, [[FACT_ID.open!, FACT_ID['bare-open']!]], alice, factIdLines),
        teamInGrant: await one('team'),
        // On a page that names readers (alice is one of them): the page privacy floor hides the fact from every fact read.
        factOnAReadersPage: await one('house'),
        hushed: await one('hush'),
        teamReaders: await one('team-readers'),
        privateFact: await one('mine-private'),
        outsideTheGrant: await one('spare'),
        mixed: await both(name, [[FACT_ID.open!, FACT_ID.spare!]], alice, factIdLines),
        noSuchFact: await both(name, [[987654321]], alice, factIdLines),
        empty: await both(name, [[]], alice, factIdLines),
        noClaim: await both(name, [[FACT_ID.open!]], null, factIdLines),
      };
      expect({ name, outcome }).toEqual({ name, outcome: {
        readable: twice(await inProcess([FACT_ID.open!], alice)), readableTwo: twice(await inProcess([FACT_ID.open!, FACT_ID['bare-open']!], alice)),
        teamInGrant: twice(await inProcess([FACT_ID.team!], alice)),
        factOnAReadersPage: twice(REFUSED), hushed: twice(REFUSED), teamReaders: twice(REFUSED), privateFact: twice(REFUSED), outsideTheGrant: twice(REFUSED), mixed: twice(REFUSED), noSuchFact: twice(REFUSED),
        empty: twice([]), noClaim: twice(REFUSED),
      } });
      // The refusals are the guard's: each of these facts is in the answer of the same read in process.
      expect((await inProcess([FACT_ID.hush!, FACT_ID.spare!, FACT_ID['mine-private']!], alice)).length).toBe(3);
    });

    test(`${name} answers an owner-bound caller with a grant of every source the private facts of its pool as in process, on both routes`, async () => {
      // The owner's pool holds the private fact and the facts of every granted source; a fact on a page that names readers is in no pool.
      const ids = [FACT_ID['mine-private']!, FACT_ID.open!, FACT_ID.spare!];
      const inProcess = factIdLines(await asCaller(() => member(name)(ids), dana));
      expect(inProcess.length).toBe(3);
      expect(await both(name, [ids], dana, factIdLines)).toEqual(twice(inProcess));
      expect(await both(name, [[FACT_ID.hush!]], dana, factIdLines)).toEqual(twice(REFUSED));
    });
  }

  // ---- Follow-up after review: the page-id guards of the three page-keyed reads admit a granted source only ----

  const FOLLOW: Record<string, number> = {};
  beforeAll(async () => {
    // A core page of `default` (always loaded, names no reader), and a plain page of `team`.
    await owner.putPage('notes/core-default', PAGE('note', 'Core default', 'Always loaded.', { always_load: true }), { sourceId: 'default' });
    await owner.putPage('notes/team-plain', PAGE('note', 'Team plain', 'Names no reader.'), { sourceId: 'team' });
    for (const [name, slug, sourceId] of [['core', 'notes/core-default', 'default'], ['team', 'notes/team-plain', 'team']] as const) FOLLOW[name] = Number((await owner.getPage(slug, { sourceId }))!.id);
    __resetPrivateVisibilityCacheForTests();
  });

  test('the three page-keyed reads admit a page of a granted source only: a default core page is not read by a claim granted another source, on both routes', async () => {
    // A claim whose one source is `team`, with no allowlist: the grant is `team` alone.
    const teamOnly = claimOf(tokenIds.alice!, null, 'team');
    const reads: Array<[string, (id: number) => unknown[]]> = [['readPageRevisionAttribution', id => [id]], ['readPageTitlesById', id => [[id]]], ['readReferrerRecordPages', id => [[id]]]];
    for (const [name, args] of reads) {
      const inProcess = await asCaller(() => member(name)(...args(FOLLOW.core!)), teamOnly);
      expect({ name, core: await both(name, args(FOLLOW.core!), teamOnly, same), granted: await both(name, args(FOLLOW.team!), teamOnly, same) })
        .toEqual({ name, core: twice(REFUSED), granted: twice(await asCaller(() => member(name)(...args(FOLLOW.team!)), teamOnly)) });
      // The refusal is the guard's: the page is readable to this caller in process.
      if (name === 'readPageTitlesById') expect(inProcess).toEqual([{ id: FOLLOW.core!, title: 'Core default' }]);
      // A claim granted `default` reads the page as before.
      expect({ name, granted: await both(name, args(FOLLOW.core!), alice, same) }).toEqual({ name, granted: twice(await asCaller(() => member(name)(...args(FOLLOW.core!)), alice)) });
    }
  });

  const LISTS = ['readPageTitlesById', 'readReferrerRecordPages'] as const;
  test('the page id list reads refuse a list of more than 16384 ids before they look any up, and answer one of exactly 16384, on both routes', async () => {
    let lookups = 0;
    const orig = owner.listPageRefsByIds;
    const spy = spyOn(owner, 'listPageRefsByIds').mockImplementation((async function (this: RustEngine, ...args: Parameters<RustEngine['listPageRefsByIds']>) { lookups += 1; return orig.apply(this, args); }) as never);
    try {
      for (const name of LISTS) {
        const copies = (n: number) => [Array.from({ length: n }, () => PAGE_ID.open!)];
        const before = lookups;
        const over = await both(name, copies(16385), alice, same);
        expect({ name, over, lookups: lookups - before }).toEqual({ name, over: twice('permission_denied:too_many_ids'), lookups: 0 });
        const at = await both(name, copies(16384), alice, same);
        expect({ name, at }).toEqual({ name, at: twice(await asCaller(() => member(name)(...copies(16384)), alice)) });
      }
    } finally { spy.mockRestore(); }
  });

  test('a cancelled page id list read stops before the next batch of lookups and before the member read', async () => {
    const reads = (name: string) => { let calls = 0; return { count: () => calls, method: (...args: unknown[]) => { calls += 1; return member(name)(...args); } }; };
    for (const name of LISTS) {
      // Cancelled before the call: no lookup, no read.
      const early = new AbortController();
      early.abort();
      let lookups = 0;
      const orig = owner.listPageRefsByIds;
      const spy = spyOn(owner, 'listPageRefsByIds').mockImplementation((async function (this: RustEngine, ...args: Parameters<RustEngine['listPageRefsByIds']>) { lookups += 1; return orig.apply(this, args); }) as never);
      try {
        const first = reads(name);
        const outcome = await withRequestSignal(early.signal, () => asCaller(() => remoteMemberPolicy(owner, name, first.method)([PAGE_ID.open!]), alice)).then(() => 'answered', (e: { name?: string }) => String(e.name));
        expect({ name, outcome, lookups, reads: first.count() }).toEqual({ name, outcome: 'AbortError', lookups: 0, reads: 0 });
        // Cancelled after the first batch of a list of two batches: the second batch is not looked up.
        const mid = new AbortController();
        lookups = 0;
        const second = reads(name);
        const many = Array.from({ length: 1500 }, (_, i) => PAGE_ID.open! + i);
        const sizes: number[] = [];
        spy.mockImplementation((async function (this: RustEngine, ...args: Parameters<RustEngine['listPageRefsByIds']>) { lookups += 1; sizes.push(args[0].length); const out = await orig.apply(this, args); mid.abort(); return out; }) as never);
        const midOutcome = await withRequestSignal(mid.signal, () => asCaller(() => remoteMemberPolicy(owner, name, second.method)(many), alice)).then(() => 'answered', (e: { name?: string }) => String(e.name));
        expect({ name, midOutcome, lookups, sizes, reads: second.count() }).toEqual({ name, midOutcome: 'AbortError', lookups: 1, sizes: [1024], reads: 0 });
        // Cancelled after the only lookup of a short list: the access check does not run.
        const one = new AbortController();
        let checks = 0;
        const access0 = owner.readCallerPageAccess;
        const checkSpy = spyOn(owner, 'readCallerPageAccess').mockImplementation((async function (this: RustEngine, ...args: Parameters<RustEngine['readCallerPageAccess']>) { checks += 1; return access0.apply(this, args); }) as never);
        spy.mockImplementation((async function (this: RustEngine, ...args: Parameters<RustEngine['listPageRefsByIds']>) { const out = await orig.apply(this, args); one.abort(); return out; }) as never);
        try {
          const shortOutcome = await withRequestSignal(one.signal, () => asCaller(() => remoteMemberPolicy(owner, name, reads(name).method)([PAGE_ID.open!]), alice)).then(() => 'answered', (e: { name?: string }) => String(e.name));
          expect({ name, shortOutcome, checks }).toEqual({ name, shortOutcome: 'AbortError', checks: 0 });
        } finally { checkSpy.mockRestore(); }
      } finally { spy.mockRestore(); }
      // Cancelled after the access check: the member does not read.
      const late = new AbortController();
      const access = owner.readCallerPageAccess;
      const accessSpy = spyOn(owner, 'readCallerPageAccess').mockImplementation((async function (this: RustEngine, ...args: Parameters<RustEngine['readCallerPageAccess']>) { const out = await access.apply(this, args); late.abort(); return out; }) as never);
      try {
        const third = reads(name);
        const lateOutcome = await withRequestSignal(late.signal, () => asCaller(() => remoteMemberPolicy(owner, name, third.method)([PAGE_ID.open!]), alice)).then(() => 'answered', (e: { name?: string }) => String(e.name));
        expect({ name, lateOutcome, reads: third.count() }).toEqual({ name, lateOutcome: 'AbortError', reads: 0 });
      } finally { accessSpy.mockRestore(); }
    }
  });

  // ---- Follow-up after review: the typed-claim cap counts what the caller may read, not what the page hides ----

  test('the typed claim read is not refused for claims on pages the caller may not read, and a scan of more than 16384 granted-source claims is refused, on both routes', async () => {
    const hidden = 'notes/household-hush';
    const bulk = async (entity: string, count: number, offset: number) => {
      const rows = Array.from({ length: count }, (_, i) => ({
        fact: `bulk ${entity} claim ${offset + i}`, kind: 'fact', entity_slug: entity, visibility: 'world', source: 'cli:extract-conversation-facts:chat',
        source_session: 'session-g4-bulk', source_markdown_slug: hidden, row_num: offset + i + 1, claim_metric: `metric-${offset + i}`, claim_value: 1, claim_unit: 'usd', claim_period: '2026',
      }));
      for (let at = 0; at < rows.length; at += 2048) await owner.insertFacts(rows.slice(at, at + 2048) as never, { source_id: 'default' });
    };
    // 4100 claims of one entity on a page that names readers (more than the 4096 the read may check), then 12285 more of another.
    await bulk('people/g4-bulk-a', 4100, 0);
    await bulk('people/g4-bulk-b', 12285, 4100);
    __resetPrivateVisibilityCacheForTests();
    const small = [PAGES, [...KEYS, 'people/g4-bulk-a']] as const;
    const inProcess = claimNames(await asCaller(() => member('listTypedClaimFactsAtPages')(...small), alice));
    expect((inProcess as string[]).length).toBeGreaterThan(4096);
    const readable = twice(sortedNames('bare-open', 'open', 'team'));
    expect({
      alice: await both('listTypedClaimFactsAtPages', [...small], alice, claimNames),
      bob: await both('listTypedClaimFactsAtPages', [...small], bob, claimNames),
      owner: await both('listTypedClaimFactsAtPages', [...small], dana, claimNames),
    }).toEqual({ alice: readable, bob: readable, owner: twice(sortedNames('bare-open', 'bare-spare', 'mine-private', 'open', 'spare', 'team')) });
    // The scan stays bounded: 16385 claims of the granted sources are more work than the read does, whatever they hold.
    expect({
      alice: await both('listTypedClaimFactsAtPages', [PAGES, [...KEYS, 'people/g4-bulk-a', 'people/g4-bulk-b']], alice, claimNames),
      owner: await both('listTypedClaimFactsAtPages', [PAGES, [...KEYS, 'people/g4-bulk-a', 'people/g4-bulk-b']], dana, claimNames),
    }).toEqual({ alice: twice('permission_denied:scan_too_large'), owner: twice('permission_denied:scan_too_large') });
  }, 240_000);

  test('the typed claim read still refuses an answer of more than 4096 claims the caller may read, and answers one of exactly 4096, on both routes', async () => {
    const page = 'notes/pool-open';
    const seed = async (entity: string, count: number, start: number) => {
      const rows = Array.from({ length: count }, (_, i) => ({
        fact: `readable ${entity} claim ${start + i}`, kind: 'fact', entity_slug: entity, visibility: 'world', source: 'cli:extract-conversation-facts:chat',
        source_session: 'session-g4-readable', source_markdown_slug: page, row_num: start + i, claim_metric: `metric-${start + i}`, claim_value: 1, claim_unit: 'usd', claim_period: '2026',
      }));
      for (let at = 0; at < rows.length; at += 2048) await owner.insertFacts(rows.slice(at, at + 2048) as never, { source_id: 'default' });
    };
    await seed('people/g4-readable-a', 4096, 1000);
    await seed('people/g4-readable-b', 1, 6000);
    __resetPrivateVisibilityCacheForTests();
    const count: Pick = v => (v as Row[]).length;
    expect({
      exactly: await both('listTypedClaimFactsAtPages', [[page], ['people/g4-readable-a']], alice, count),
      over: await both('listTypedClaimFactsAtPages', [[page], ['people/g4-readable-a', 'people/g4-readable-b']], alice, count),
    }).toEqual({ exactly: twice(4096), over: twice('permission_denied:probe_too_large') });
  }, 240_000);

  // ---- Follow-up after review: a brain whose trust policy cannot be read answers no fact read ----

  test('a fact read refuses when the server cannot read its trust policy, where the policy default would answer, on both routes', async () => {
    const reads: Array<[string, unknown[]]> = [
      ['listNearestFacts', POOL.listNearestFacts!(HOSTILE())],
      ['listPooledFactRows', POOL.listPooledFactRows!(HOSTILE())],
      ['matchSavedFacts', POOL.matchSavedFacts!({ sourceIds: ['default'] })],
      ['listTypedClaimFactsAtPages', [PAGES, KEYS]],
      ['listFactHoldingRefs', [[FACT_ID.open!]]],
    ];
    const answered = async () => Object.fromEntries(await Promise.all(reads.map(async ([name, args]) => [name, await both(name, args, alice, v => Array.isArray(v) ? 'answered' : v)] as const)));
    const control = await answered();
    expect(Object.values(control).every(v => JSON.stringify(v) === JSON.stringify(twice('answered')))).toBe(true);
    const real = owner.getConfig;
    const spy = spyOn(owner, 'getConfig').mockImplementation((async function (this: RustEngine, key: string) {
      if (key.startsWith('trust.')) throw new Error('config unreadable');
      return real.call(this, key);
    }) as never);
    try {
      expect(await answered()).toEqual(Object.fromEntries(reads.map(([name]) => [name, twice('permission_denied:trust_policy_unreadable')])));
    } finally { spy.mockRestore(); }
    expect(await answered()).toEqual(control);
  });

  test('an explicit fact read still answers when only the agent activation setting cannot be read, and refuses when the read policy cannot, on both routes', async () => {
    const reads: Array<[string, unknown[]]> = [
      ['listNearestFacts', POOL.listNearestFacts!(HOSTILE())],
      ['listPooledFactRows', POOL.listPooledFactRows!(HOSTILE())],
      ['matchSavedFacts', POOL.matchSavedFacts!({ sourceIds: ['default'] })],
      ['listTypedClaimFactsAtPages', [PAGES, KEYS]],
      ['listFactHoldingRefs', [[FACT_ID.open!]]],
    ];
    const answered = async () => Object.fromEntries(await Promise.all(reads.map(async ([name, args]) => [name, await both(name, args, alice, v => Array.isArray(v) ? 'answered' : v)] as const)));
    const control = await answered();
    expect(Object.values(control).every(v => JSON.stringify(v) === JSON.stringify(twice('answered')))).toBe(true);
    const real = owner.getConfig;
    const failing = (unreadable: string) => spyOn(owner, 'getConfig').mockImplementation((async function (this: RustEngine, key: string) {
      if (key === unreadable) throw new Error('config unreadable');
      return real.call(this, key);
    }) as never);
    let spy = failing('trust.agent_activation');
    try {
      expect(await answered()).toEqual(control);
    } finally { spy.mockRestore(); }
    spy = failing('trust.read_policy');
    try {
      expect(await answered()).toEqual(Object.fromEntries(reads.map(([name]) => [name, twice('permission_denied:trust_policy_unreadable')])));
    } finally { spy.mockRestore(); }
    expect(await answered()).toEqual(control);
  });

  // ---- Follow-up after review: fixtures that fail one rule at a time ----
  describe('fixtures that fail one rule at a time', () => {
    const factIds: Pick = v => (v as Row[]).map(r => Number(r.id)).sort((a, b) => a - b);
    const unit = (axes: Array<[number, number]>) => { const e = new Float32Array(1536); for (const [at, weight] of axes) e[at] = weight; return e; };
    const vectorOf = (e: Float32Array) => ({ ...vector, literal: `[${Array.from(e).join(',')}]` });
    const G8: Record<string, number> = {};
    const G8_PAGE: Record<string, number> = {};
    beforeAll(async () => {
      for (const [name, slug, sourceId] of [['spare', 'notes/pool-spare', 'spare'], ['hush', 'notes/household-hush', 'default'], ['open', 'notes/pool-open', 'default']] as const) G8_PAGE[name] = Number((await owner.getPage(slug, { sourceId }))!.id);
      const one = async (name: string, holding: string, embedding: Float32Array) => {
        const out = await owner.insertFacts([{
          fact: `${name} meeting moved to a later date`, kind: 'fact', entity_slug: entityOf(name), visibility: 'world', source: 'cli:extract-conversation-facts:chat',
          source_session: `session-g4-g8-${name}`, source_markdown_slug: holding, row_num: 900_000 + Object.keys(G8).length, embedding, embedding_model: 'm1',
        }] as never, { source_id: 'default' });
        expect({ name, inserted: out.inserted, w: out.warnings }).toEqual({ name, inserted: 1, w: [] });
        G8[name] = Number(out.ids[0]);
      };
      // Nearer to the query than every visible fact, and on a page that names readers (nobody's pool shows it).
      await one('near-hidden', 'notes/household-hush', unit([[1, 1]]));
      // The nearest fact the caller may read for the same query.
      await one('near-visible', 'notes/pool-open', unit([[1, 0.6], [0, 0.8]]));
      // Readable, with the lowest tier: only a server floor hides it.
      await one('low-tier', 'notes/pool-open', unit([[2, 1]]));
      await owner.setRowTrustTier('facts', G8['low-tier']!, 'external_untrusted', JSON.stringify({ tier: 'external_untrusted', at: new Date().toISOString() }));
      __resetPrivateVisibilityCacheForTests();
    }, 120_000);

    test('a page readable by the caller in a source outside its grant, and a page in its grant it may not read, are each refused alone, on both routes', async () => {
      // pool-spare: names no reader, in `spare` (alice holds default and team). household-hush: in `default`, readable by carol and dana only.
      const readable = G8_PAGE.open!;
      const reads: Array<[string, (id: number) => unknown[]]> = [['readPageDateFieldsByIds', id => [[id]]], ['readPageTitlesById', id => [[id]]], ['readPageFeedbackWeights', id => [[id]]]];
      const outcome: Record<string, unknown> = {};
      for (const [name, args] of reads) {
        outcome[name] = {
          inGrantReadable: await both(name, args(readable), alice, v => (v === undefined ? 'ok' : 'answered')),
          outOfGrantReadable: await both(name, args(G8_PAGE.spare!), alice, same),
          inGrantUnreadable: await both(name, args(G8_PAGE.hush!), alice, same),
          ownerOutOfGrant: await both(name, args(G8_PAGE.spare!), dana, v => (v === undefined ? 'ok' : 'answered')),
        };
      }
      for (const [name] of reads) {
        expect({ name, ...(outcome[name] as object) } as unknown).toEqual({ name,
          inGrantReadable: twice('answered'), outOfGrantReadable: twice(REFUSED), inGrantUnreadable: twice(REFUSED), ownerOutOfGrant: twice('answered') });
      }
      // The same two pages by fact: the fact on a readable page of `spare` and the fact on the hush page.
      const factRead = (id: number, claim: MemberClaim) => both('listFactHoldingRefs', [[id]], claim, v => (Array.isArray(v) ? 'answered' : v));
      expect({ spare: await factRead(FACT_ID.spare!, alice), hush: await factRead(FACT_ID.hush!, alice), open: await factRead(FACT_ID.open!, alice) })
        .toEqual({ spare: twice(REFUSED), hush: twice(REFUSED), open: twice('answered') });
    });

    test('a hidden fact nearer than the nearest visible one does not take the only place of a read of one row, on both routes', async () => {
      const query = unit([[1, 1]]);
      const args = (limit: number) => [{ scope: HOSTILE(), filters: {}, vector: vectorOf(query), declared, limit, hnswIterativeScan: false }];
      // Without the server's pool rule the nearest fact of that query is the hidden one.
      const unguarded = factIds(await asCaller(() => member('listNearestFacts')(...args(1)), alice));
      expect(unguarded).toEqual([G8['near-hidden']!]);
      expect({ one: await both('listNearestFacts', args(1), alice, factIds), two: await both('listNearestFacts', args(2), alice, factIds) })
        .toEqual({ one: twice([G8['near-visible']!]), two: twice([G8['near-visible']!, FACT_ID.open!, FACT_ID['bare-open']!].slice(0, 2).sort((a, b) => a - b)) });
    });

    test('a server trust floor stricter than the client\'s hides the facts below it, and a client floor cannot lower it, on both routes', async () => {
      const query = unit([[2, 1]]);
      const args = (minTrust?: string) => [{ scope: { ...HOSTILE(), ...(minTrust ? { minTrust } : {}) }, filters: {}, vector: vectorOf(query), declared, limit: 1, hnswIterativeScan: false }];
      const top = (claim: MemberClaim, minTrust?: string) => both('listNearestFacts', args(minTrust), claim, factIds);
      const label = { lax: await top(alice, 'external_untrusted'), none: await top(alice) };
      expect(label).toEqual({ lax: twice([G8['low-tier']!]), none: twice([G8['low-tier']!]) });
      await owner.setConfig('trust.read_policy', 'filter');
      try {
        const filtered = { lax: await top(alice, 'external_untrusted'), none: await top(alice), strict: await top(alice, 'user_confirmed') };
        expect(filtered.lax).toEqual(filtered.none);
        expect(filtered.none).toEqual(twice(expect.not.arrayContaining([G8['low-tier']!])));
        expect(filtered.strict).toEqual(twice([]));
      } finally { await owner.setConfig('trust.read_policy', 'label'); }
    });
  });
});

// Runs in the existing addon-required A1 gate, not an addon-free generic serial fixture.
if (HAVE_ADDON) {
  registerServedReceiptStdioBoundary();
  registerServedMemberReadReplay();
}
