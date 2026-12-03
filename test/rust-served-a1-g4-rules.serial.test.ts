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
import { openRustEngine, type RustEngine } from '../src/core/rust-engine.ts';
import { listenServed, type ServedListener } from '../src/core/rust-engine/served/listener.ts';
import { servedConnectionOf } from '../src/core/rust-engine/served/store-returning.ts';
import { withRemoteCaller } from '../src/core/remote-caller.ts';
import { __resetPrivateVisibilityCacheForTests, withCallerAccess } from '../src/core/search/private-visibility.ts';
import { withMemberClaim, type MemberClaim } from '../src/core/member-claim.ts';
import { remoteArgScope } from '../src/core/rust-engine/served/remote-arg-scope.ts';
import { withRequestSignal } from '../src/core/request-signal.ts';
import { readPageBodyPolicy } from '../src/core/page-body/limits.ts';
import { importStreamedMarkdownFile } from '../src/core/page-body/streamed-import.ts';
import { GIT_HOLD_OP } from '../src/core/engine-sql/persistence-journal.ts';
import { conversationBody } from './helpers/conversation-page.ts';
import { createRustMember, createRustSource, loadRustArmAddon, rustAccessBrain, rustArmAddonPath, RUST_MULTIUSER_CONFIG_KEY } from './engine-parity/rust-arm.ts';

const HAVE_ADDON = existsSync(rustArmAddonPath());
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${rustArmAddonPath()} does not exist`);
const describeAddon = HAVE_ADDON ? describe : describe.skip;

const saved = process.env.GBRAIN_RUST_MULTIUSER;
const TOKEN = 'g4-rules-owner-token';
const PAGE = (type: string, title: string, body: string, frontmatter: Record<string, unknown> = {}) => ({ type, title, compiled_truth: body, timeline: '', frontmatter }) as never;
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
const asCaller = <T,>(fn: () => Promise<T>, claim: MemberClaim | null) =>
  withRemoteCaller(true, () => withCallerAccess({ identity: IDENTITY[claim?.clientId ?? ''] ?? [], audience: null, audienceIdentities: [] } as never, () => withMemberClaim(claim, fn)));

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

const claimOf = (clientId: string, allowedSources: string[] | null, sourceId = allowedSources?.[0] ?? 'default'): MemberClaim => ({ clientId, sourceId, allowedSources });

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
    const orig = owner.readWriteRequestById.bind(owner);
    const spy = spyOn(owner, 'readWriteRequestById').mockImplementation((async (...args: Parameters<RustEngine['readWriteRequestById']>) => { calls += 1; return orig(...args); }) as never);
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
});
