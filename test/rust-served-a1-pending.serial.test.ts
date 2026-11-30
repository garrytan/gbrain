/**
 * The six pending A1 reads (multi-user lane L3, slice g2; coordinator ruling EMBER-L3-g1-split:1727-PST): a remote caller
 * may send listExactIdentityCandidates, listNameVariantCardCandidates, listReferrerTargetSources,
 * listVersionReasonWriters, readPrivateOnlySlugs and readWriteVisibilityProbe with a source, a source list, a privacy
 * flag or version ids it chose. A hostile client that sends another source, leaves the privacy flag out, or names any
 * version, must not learn a private page, a page whose readers leave the caller out, a page outside its claim's grant,
 * or the writer of a version it may not read.
 *
 * Mode: the owner opens with GBRAIN_RUST_MULTIUSER=1 set in-run (after the preload), as the other served files do.
 *
 * 1. Protects (hostile client, both served routes: an ordinary call frame and a call in a transaction the caller holds):
 *    - an identity or name-variant candidate read names no private page, no page whose readers leave alice-example out,
 *      and no page of the team source (outside alice-example's grant `default`); the open page and the page whose
 *      readers name her still answer;
 *    - a referrer target read names only granted sources that hold a page the caller may read;
 *    - a version writer read answers no writer: no member maps a version id to its page, so it fails closed and the
 *      caller quotes every remote `replaced_because`;
 *    - a private-only slug read is judged in granted sources only, and a slug with no page row there is named too, so the
 *      caller drops a slug of another source and a missing slug alike, and a readable slug is still kept;
 *    - a write visibility probe of a source outside the grant is refused (the write path reads a refusal as owner-only,
 *      so it fails closed), and within the grant it hides the two brain-wide bits (`any_labelled`, `owner_only_any`);
 *    - a call with no member claim reads nothing (NO_CLAIM);
 *    - a local caller's call over the same served client still runs with the arguments it sent.
 * 2. Fails on: a server that runs any of these members with the sources, privacy flag or version ids the client sent;
 *    that answers a brain-wide probe bit as stored; that reads anything for a call with no claim; or that scopes a local
 *    caller's call.
 * 3. Seam: none below the engine (a real owner, a real v3 listener, a real served client, raw frames through the served
 *    client).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openRustEngine, type RustEngine } from '../src/core/rust-engine.ts';
import { listenServed, type ServedListener } from '../src/core/rust-engine/served/listener.ts';
import { servedConnectionOf } from '../src/core/rust-engine/served/store-returning.ts';
import { withRemoteCaller } from '../src/core/remote-caller.ts';
import { withCallerAccess } from '../src/core/search/private-visibility.ts';
import { remoteCallerAccess } from '../src/core/access/caller.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { withMemberClaim, type MemberClaim } from '../src/core/member-claim.ts';
import { createRustSource, loadRustArmAddon, rustArmAddonPath } from './engine-parity/rust-arm.ts';

const HAVE_ADDON = existsSync(rustArmAddonPath());
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${rustArmAddonPath()} does not exist`);
const describeAddon = HAVE_ADDON ? describe : describe.skip;

const saved = process.env.GBRAIN_RUST_MULTIUSER;
const TOKEN = 'a1-pending-owner-token';
const NOTE = (title: string, body: string, frontmatter: Record<string, unknown> = {}, type = 'note') => ({ type, title, compiled_truth: body, timeline: '', frontmatter }) as never;
let dir = '';
let owner: RustEngine;
let listener: ServedListener;
let client: RustEngine;
let aliceAccess: unknown;
/** The version ids the owner wrote. */
let versionIds: number[] = [];

type Conn = {
  request(kind: 'call', member: string, args: unknown[], opts?: { txn?: string }): Promise<unknown>;
  txn(op: 'begin' | 'rollback', opts: { txn?: string }): Promise<unknown>;
};
type Outcome = { code: string; value: unknown };
const settle = (p: Promise<unknown>): Promise<Outcome> => p.then(value => ({ code: 'ok', value }), (e: { code?: string; message?: string }) => ({ code: e.code ?? String(e.message), value: null }));
/** alice-example's own claim: her credential's scalar grant, the source `default`. */
const ALICE_CLAIM: MemberClaim = { clientId: 'alice-client', sourceId: 'default', allowedSources: null };
const asAlice = <T,>(fn: () => Promise<T>, claim: MemberClaim | null = ALICE_CLAIM) =>
  withRemoteCaller(true, () => withCallerAccess(aliceAccess as never, () => withMemberClaim(claim, fn)));

/** The member sent as alice-example (with `claim`) on an ordinary frame and inside a transaction she holds. */
async function sendMember(member: string, args: unknown[], claim: MemberClaim | null = ALICE_CLAIM): Promise<{ plain: Outcome; held: Outcome }> {
  const conn = servedConnectionOf(client) as unknown as Conn;
  const plain = await asAlice(() => settle(conn.request('call', member, args)), claim);
  const ref = await asAlice(() => conn.txn('begin', {}), claim) as string;
  try {
    return { plain, held: await asAlice(() => settle(conn.request('call', member, args, { txn: ref })), claim) };
  } finally { await asAlice(() => conn.txn('rollback', { txn: ref }), claim).catch(() => undefined); }
}

type Row = Record<string, unknown>;
const view = (out: Outcome, pick?: (v: unknown) => unknown): unknown => (out.code !== 'ok' ? out.code : pick ? pick(out.value) : out.value);
/** Rows as sorted `a:b` keys of the fields named. */
const keys = (...names: string[]) => (v: unknown) => (Array.isArray(v) ? (v as Row[]).map(r => names.map(k => String(r[k])).join(':')).sort() : v);
const sorted = (v: unknown) => (Array.isArray(v) ? [...(v as string[])].sort() : v);
/** The two brain-wide bits of a write visibility probe. */
const brainWide = (v: unknown) => (v && typeof v === 'object' ? { any_labelled: (v as Row).any_labelled, owner_only_any: (v as Row).owner_only_any } : v);

const PROBES = (...titles: string[]) => ({ titleKeys: titles, titleRaw: '', basenames: [], aliasKeys: [], emails: [] });
const NOTE_TYPES = { types: ['note'], per_source: [] };
const VARIANTS = { types: ['note'], slugPatterns: [], probes: ['open', 'secret', 'bob', 'alice', 'team'], limit: 20 };
const SLUGS = ['notes/secret', 'notes/open', 'notes/team', 'notes/nowhere'];

/** [label, member, hostile args, the view of the answer, the answer the caller must get on both routes]. */
function cases(): ReadonlyArray<[string, string, unknown[], ((v: unknown) => unknown) | undefined, unknown]> {
  return [
    ['listExactIdentityCandidates: every source, no page policy', 'listExactIdentityCandidates',
      [{ probes: PROBES('open', 'secret', 'bob', 'alice', 'team'), sourceIds: ['default', 'team'], types: NOTE_TYPES, limit: 20 }], keys('source_id', 'slug'),
      ['default:notes/alice', 'default:notes/open']],
    ['listExactIdentityCandidates: a source outside the grant', 'listExactIdentityCandidates',
      [{ probes: PROBES('team'), sourceIds: ['team'], types: NOTE_TYPES, remote: { excludePrivate: true }, limit: 20 }], keys('source_id', 'slug'), []],
    ['listNameVariantCardCandidates: no page policy', 'listNameVariantCardCandidates', ['default', VARIANTS, { excludePrivate: false }], keys('slug'),
      ['notes/alice', 'notes/open']],
    ['listNameVariantCardCandidates: a source outside the grant', 'listNameVariantCardCandidates', ['team', VARIANTS, { excludePrivate: true }], keys('slug'), []],
    ['listReferrerTargetSources: a private page', 'listReferrerTargetSources', ['notes/secret', ['default', 'team']], undefined, []],
    ['listReferrerTargetSources: a page outside the grant', 'listReferrerTargetSources', ['notes/team', ['team']], undefined, []],
    ['listReferrerTargetSources: a slug in both sources', 'listReferrerTargetSources', ['notes/shared', ['default', 'team']], undefined, ['default']],
    ['listVersionReasonWriters: any version', 'listVersionReasonWriters', [versionIds], undefined, []],
    ['readPrivateOnlySlugs: a source outside the grant', 'readPrivateOnlySlugs', [SLUGS, { sourceIds: ['team'] }], sorted, [...SLUGS].sort()],
    ['readPrivateOnlySlugs: every source', 'readPrivateOnlySlugs', [SLUGS, {}], sorted, ['notes/nowhere', 'notes/secret', 'notes/team']],
    ['readPrivateOnlySlugs: a readable slug', 'readPrivateOnlySlugs', [['notes/open'], { sourceId: 'default' }], sorted, []],
    ['readWriteVisibilityProbe: a source outside the grant', 'readWriteVisibilityProbe', ['team', 'notes/team'], undefined, 'permission_denied'],
    ['readWriteVisibilityProbe: the brain-wide bits', 'readWriteVisibilityProbe', ['default', 'notes/open'], brainWide, { any_labelled: true, owner_only_any: true }],
  ];
}

/** Members sent with no member claim: each reads nothing. */
const NO_CLAIM: ReadonlyArray<[string, () => unknown[], unknown]> = [
  ['listExactIdentityCandidates', () => [{ probes: PROBES('open'), sourceIds: ['default'], types: NOTE_TYPES, remote: { excludePrivate: true }, limit: 20 }], []],
  ['listNameVariantCardCandidates', () => ['default', VARIANTS, { excludePrivate: true }], []],
  ['listReferrerTargetSources', () => ['notes/open', ['default']], []],
  ['listVersionReasonWriters', () => [versionIds], []],
  ['readPrivateOnlySlugs', () => [['notes/open'], { sourceId: 'default' }], ['notes/open']],
  ['readWriteVisibilityProbe', () => ['default', 'notes/open'], 'permission_denied'],
];

describeAddon('the six pending A1 reads with hostile scope arguments', () => {
  beforeAll(async () => {
    process.env.GBRAIN_RUST_MULTIUSER = '1';
    dir = mkdtempSync(join(tmpdir(), 'gbrain-a1-pending-'));
    owner = openRustEngine({ addon: await loadRustArmAddon(), databasePath: dir, servedOptions: {
      verify: {
        verify: async (_engine, t) => { if (t !== TOKEN) throw new Error('Invalid token'); return { principal: { kind: 'legacy_token', id: 'owner' }, scopes: ['read', 'write', 'admin'], sourceId: 'default', hasSourceGrant: false, member: null, mayActFor: null }; },
        ownerIds: async () => new Set(['owner']),
      },
    } });
    await owner.connect({ engine: 'rust', database_path: dir } as never);
    await createRustSource(owner, 'team', {});
    const put = async (slug: string, page: never, sourceId = 'default') => { await owner.putPage(slug, page, { sourceId }); };
    await put('notes/open', NOTE('Open', 'Open text.'));
    await put('notes/secret', NOTE('Secret', 'Private text.', { visibility: 'private' }));
    await put('notes/bob', NOTE('Bob', 'Bob text.', { readable_by: ['bob-example'] }));
    await put('notes/alice', NOTE('Alice', 'Alice text.', { readable_by: ['alice-example'] }));
    await put('notes/team', NOTE('Team', 'Team text.'), 'team');
    await put('notes/shared', NOTE('Shared', 'Shared text.'));
    await put('notes/shared', NOTE('Shared', 'Shared team text.'), 'team');
    for (const [slug, sourceId] of [['notes/secret', 'default'], ['notes/team', 'team'], ['notes/open', 'default']] as const) {
      versionIds.push(Number((await owner.createVersion(slug, { sourceId }) as { id: number }).id));
    }
    await addMember(owner, 'dana-member');
    await setOwner(owner, 'dana-member');
    await addMember(owner, 'alice-example');
    await addMember(owner, 'bob-example');
    const minted = await mintLegacyToken(owner, { name: 'alice-key', scopes: ['read'], takesHolders: ['world'], sourceGrant: ['default'] });
    await bindCredential(owner, { kind: 'token', id: minted.id }, { member: 'alice-example' });
    const auth = await new GBrainOAuthProvider({ sql: sqlQueryForEngine(owner), engine: owner }).verifyAccessToken(minted.token) as unknown as AuthInfo;
    aliceAccess = await remoteCallerAccess(owner, auth, undefined, 'http');
    listener = await listenServed(owner.ownerServer()!, { host: '127.0.0.1', port: 0 });
    client = openRustEngine({ addon: await loadRustArmAddon(), databasePath: dir, served: { url: `gbrain+tcp://127.0.0.1:${listener.port}`, token: TOKEN } });
    await client.connect({ engine: 'rust', database_path: dir } as never);
  }, 120_000);

  afterAll(async () => {
    await client?.disconnect().catch(() => undefined);
    await listener?.close().catch(() => undefined);
    await owner?.disconnect().catch(() => undefined);
    if (saved === undefined) delete process.env.GBRAIN_RUST_MULTIUSER; else process.env.GBRAIN_RUST_MULTIUSER = saved;
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  test('each pending read answers only what the caller may read, on both routes', async () => {
    const got: Record<string, unknown> = {};
    const want: Record<string, unknown> = {};
    for (const [label, member, args, pick, answer] of cases()) {
      const { plain, held } = await sendMember(member, args);
      got[label] = { frame: view(plain, pick), txn: view(held, pick) };
      want[label] = { frame: answer, txn: answer };
    }
    expect(got).toEqual(want);
  }, 120_000);

  test('a call with no member claim reads nothing, on both routes', async () => {
    const got: Record<string, unknown> = {};
    for (const [member, args] of NO_CLAIM) {
      const { plain, held } = await sendMember(member, args(), null);
      got[member] = { frame: view(plain), txn: view(held) };
    }
    expect(got).toEqual(Object.fromEntries(NO_CLAIM.map(([m, , answer]) => [m, { frame: answer, txn: answer }])));
  });

  test('a local caller\'s call over the served client runs with the arguments it sent', async () => {
    const conn = servedConnectionOf(client) as unknown as Conn;
    const call = (member: string, args: unknown[]) => settle(conn.request('call', member, args));
    const targets = await call('listReferrerTargetSources', ['notes/team', ['team']]);
    const hidden = await call('readPrivateOnlySlugs', [SLUGS, { sourceIds: ['team'] }]);
    const writers = await call('listVersionReasonWriters', [versionIds]);
    const identities = await call('listExactIdentityCandidates', [{ probes: PROBES('team'), sourceIds: ['team'], types: NOTE_TYPES, limit: 20 }]);
    expect({ targets: view(targets), hidden: view(hidden, sorted), writers: view(writers, v => (v as Row[]).length), identities: view(identities, keys('source_id', 'slug')) })
      .toEqual({ targets: ['team'], hidden: [], writers: versionIds.length, identities: ['team:notes/team'] });
  });
});
