/**
 * Served pinned questions name only the caller's granted sources (multi-user lane L3, slice g1; coordinator ruling
 * EMBER-L3-served-findings:1824-PST item 1, from L3b's served proof on rust-engine/mu-served-proofs). In process a
 * remote caller that may read private pages lists pins (questions/service.ts); the filter's `sourceIds` come from the
 * client, and a filter with no `sourceIds` lists the pins of every source. On a served brain the server narrows them
 * to the claim's grant, so a hostile client never reads another source's pin slug or question text.
 *
 * Mode: the owner opens with GBRAIN_RUST_MULTIUSER=1 set in-run (after the preload), as the other served files do. The
 * brain relaxes remote privacy (`search.remote_private_pages visible`) and has no members, so the remote caller may read
 * pins at all; on a brain that hides private pages the read is refused whole (rust-served-arg-scope-b.serial.test.ts).
 *
 * 1. Protects (hostile client, both served routes: an ordinary call frame and a call in a transaction the caller holds):
 *    - a filter naming only the source `second`, outside the grant `default`, lists no pin;
 *    - a filter with no `sourceIds`, or naming `default` and `second`, lists only the pins of `default`;
 *    - a claim that grants `second` lists its pin (the guard narrows, it does not refuse a granted source);
 *    - a call with no member claim lists no pin;
 *    - a local caller's call over the same served client still lists every source's pin;
 *    - on a brain that hides private pages (the default), a credential bound to the brain owner still lists the pins of
 *      its granted sources, as questions_list admits it in process (questions/service.ts requireOwnerCapable, GST-2059),
 *      and a credential bound to another member is refused (question_owner_only, permission_denied).
 * 2. Fails on: a server that runs listPinnedQuestions with the sources the client sent, or with every source when the
 *    client sent none; a server that refuses the owner-bound credential its pins, or lists them to another member.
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
import { withMemberClaim, type MemberClaim } from '../src/core/member-claim.ts';
import { withCallerAccess } from '../src/core/search/private-visibility.ts';
import { remoteCallerAccess } from '../src/core/access/caller.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { createRustSource, loadRustArmAddon, rustArmAddonPath } from './engine-parity/rust-arm.ts';

const HAVE_ADDON = existsSync(rustArmAddonPath());
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${rustArmAddonPath()} does not exist`);
const describeAddon = HAVE_ADDON ? describe : describe.skip;

const saved = process.env.GBRAIN_RUST_MULTIUSER;
const TOKEN = 'pinned-sources-owner-token';
let dir = '';
let owner: RustEngine;
let listener: ServedListener;
let client: RustEngine;
type Brain = { dir: string; owner: RustEngine; listener: ServedListener; client: RustEngine };

/** An owner serving one Rust brain with a pin in `default` and in `second`; `relaxed` shows private pages to remote callers. */
async function openBrain(relaxed: boolean): Promise<Brain> {
  process.env.GBRAIN_RUST_MULTIUSER = '1';
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-pinned-sources-'));
  const owner = openRustEngine({ addon: await loadRustArmAddon(), databasePath: dir, servedOptions: {
    verify: {
      verify: async (_engine, t) => { if (t !== TOKEN) throw new Error('Invalid token'); return { principal: { kind: 'legacy_token', id: 'owner' }, scopes: ['read', 'write', 'admin'], sourceId: 'default', hasSourceGrant: false, member: null, mayActFor: null }; },
      ownerIds: async () => new Set(['owner']),
    },
  } });
  await owner.connect({ engine: 'rust', database_path: dir } as never);
  if (relaxed) await owner.setConfig('search.remote_private_pages', 'visible');
  await createRustSource(owner, 'second', {});
  const note = { type: 'note', title: 'Note', compiled_truth: 'Note text.', timeline: '', frontmatter: {} } as never;
  await owner.putPage('questions/open', note, { sourceId: 'default' });
  await owner.putPage('questions/other', note, { sourceId: 'second' });
  for (const [sourceId, slug] of [['default', 'questions/open'], ['second', 'questions/other']]) {
    expect(await owner.insertPinnedQuestion({ sourceId, slug, question: `What is ${slug.slice('questions/'.length)}?`, scopeSlugPrefix: null, scopeEntity: null,
      state: 'active', inactiveReason: null, publishMode: 'none', createdBy: 'test' })).not.toBeNull();
  }
  const listener = await listenServed(owner.ownerServer()!, { host: '127.0.0.1', port: 0 });
  const client = openRustEngine({ addon: await loadRustArmAddon(), databasePath: dir, served: { url: `gbrain+tcp://127.0.0.1:${listener.port}`, token: TOKEN } });
  await client.connect({ engine: 'rust', database_path: dir } as never);
  return { dir, owner, listener, client };
}

async function closeBrain(b: Partial<Brain>): Promise<void> {
  await b.client?.disconnect().catch(() => undefined);
  await b.listener?.close().catch(() => undefined);
  await b.owner?.disconnect().catch(() => undefined);
  if (b.dir) rmSync(b.dir, { recursive: true, force: true });
}

type Conn = {
  request(kind: 'call', member: string, args: unknown[], opts?: { txn?: string }): Promise<unknown>;
  txn(op: 'begin' | 'rollback', opts: { txn?: string }): Promise<unknown>;
};
type Outcome = { code: string; value: unknown };
type Row = Record<string, unknown>;
const settle = (p: Promise<unknown>): Promise<Outcome> => p.then(value => ({ code: 'ok', value }), (e: { code?: string; message?: string }) => ({ code: e.code ?? String(e.message), value: null }));
/** A remote caller's claim with the scalar grant `default` (a connection with no source grant). */
const DEFAULT_CLAIM: MemberClaim = { clientId: 'client-world', sourceId: 'default', allowedSources: null };
/** A claim whose grant also names `second`. */
const BOTH_CLAIM: MemberClaim = { clientId: 'client-world', sourceId: 'default', allowedSources: ['default', 'second'] };
let access: unknown = null;
const asRemote = <T,>(fn: () => Promise<T>, claim: MemberClaim | null) =>
  withRemoteCaller(true, () => (access ? withCallerAccess(access as never, () => withMemberClaim(claim, fn)) : withMemberClaim(claim, fn)));

/** listPinnedQuestions sent as a remote caller (with `claim`) on an ordinary frame and inside a transaction it holds. */
async function sendPins(filter: Row, claim: MemberClaim | null): Promise<{ frame: unknown; txn: unknown }> {
  const conn = servedConnectionOf(client) as unknown as Conn;
  const plain = await asRemote(() => settle(conn.request('call', 'listPinnedQuestions', [filter])), claim);
  const ref = await asRemote(() => conn.txn('begin', {}), claim) as string;
  try {
    const held = await asRemote(() => settle(conn.request('call', 'listPinnedQuestions', [filter], { txn: ref })), claim);
    return { frame: view(plain), txn: view(held) };
  } finally { await asRemote(() => conn.txn('rollback', { txn: ref }), claim).catch(() => undefined); }
}
/** A pin as `source/slug: question`, so a crossed question text shows in the answer. */
const view = (out: Outcome): unknown => (out.code !== 'ok' ? out.code : (out.value as Row[]).map(r => `${r.source_id}/${r.slug}: ${r.question}`).sort());
const both = (answer: unknown) => ({ frame: answer, txn: answer });

const DEFAULT_PIN = 'default/questions/open: What is open?';
const SECOND_PIN = 'second/questions/other: What is other?';

/** [label, filter, claim, the answer the caller must get on both routes]. */
const CASES: ReadonlyArray<[string, Row, MemberClaim | null, unknown]> = [
  ['a source outside the grant', { sourceIds: ['second'] }, DEFAULT_CLAIM, []],
  ['a source outside the grant, archived included', { sourceIds: ['second'], includeArchived: true }, DEFAULT_CLAIM, []],
  ['no sources', {}, DEFAULT_CLAIM, [DEFAULT_PIN]],
  ['a granted source and one outside the grant', { sourceIds: ['default', 'second'] }, DEFAULT_CLAIM, [DEFAULT_PIN]],
  ['a claim that grants second', { sourceIds: ['second'] }, BOTH_CLAIM, [SECOND_PIN]],
  ['a claim that grants both, no sources', {}, BOTH_CLAIM, [DEFAULT_PIN, SECOND_PIN]],
  ['no member claim', {}, null, []],
  ['no member claim, a named source', { sourceIds: ['second'] }, null, []],
];

describeAddon('served pinned questions name only the caller\'s granted sources', () => {
  beforeAll(async () => {
    ({ dir, owner, listener, client } = await openBrain(true));
  }, 120_000);

  afterAll(async () => {
    await closeBrain({ dir, owner, listener, client });
    if (saved === undefined) delete process.env.GBRAIN_RUST_MULTIUSER; else process.env.GBRAIN_RUST_MULTIUSER = saved;
  });

  test('a remote caller lists only the pins of its granted sources, on both routes', async () => {
    const got: Record<string, unknown> = {};
    const want: Record<string, unknown> = {};
    for (const [label, filter, claim, answer] of CASES) {
      got[label] = await sendPins(filter, claim);
      want[label] = both(answer);
    }
    expect(got).toEqual(want);
  }, 120_000);

  test('a local caller over the same served client lists every source\'s pins', async () => {
    const pins = await withRemoteCaller(false, () => client.listPinnedQuestions({}));
    expect(pins.map(r => `${r.source_id}/${r.slug}: ${r.question}`).sort()).toEqual([DEFAULT_PIN, SECOND_PIN]);
  }, 60_000);
});

describeAddon('served pinned questions on a brain that hides private pages: the owner-bound credential only', () => {
  let brain: Brain;
  const accessOf: Record<string, unknown> = {};
  beforeAll(async () => {
    brain = await openBrain(false);
    client = brain.client;
    await addMember(brain.owner, 'dana-member');
    await setOwner(brain.owner, 'dana-member');
    await addMember(brain.owner, 'alice-example');
    for (const member of ['dana-member', 'alice-example']) {
      const minted = await mintLegacyToken(brain.owner, { name: `${member}-key`, scopes: ['read'], takesHolders: ['world'], sourceGrant: ['default'] });
      await bindCredential(brain.owner, { kind: 'token', id: minted.id }, { member });
      const auth = await new GBrainOAuthProvider({ sql: sqlQueryForEngine(brain.owner), engine: brain.owner }).verifyAccessToken(minted.token) as unknown as AuthInfo;
      accessOf[member] = await remoteCallerAccess(brain.owner, auth, undefined, 'http');
    }
  }, 120_000);

  afterAll(async () => {
    access = null;
    await closeBrain(brain ?? {});
    if (saved === undefined) delete process.env.GBRAIN_RUST_MULTIUSER; else process.env.GBRAIN_RUST_MULTIUSER = saved;
  });

  test('the owner-bound credential lists its granted pins and another member is refused, on both routes', async () => {
    const got: Record<string, unknown> = {};
    for (const [label, member, filter] of [
      ['owner-bound, no sources', 'dana-member', {}],
      ['owner-bound, a source outside the grant', 'dana-member', { sourceIds: ['second'] }],
      ['owner-bound, a granted source and one outside', 'dana-member', { sourceIds: ['default', 'second'] }],
      ['another member', 'alice-example', {}],
    ] as const) {
      access = accessOf[member];
      try { got[label] = await sendPins(filter, DEFAULT_CLAIM); } finally { access = null; }
    }
    expect(got).toEqual({
      'owner-bound, no sources': both([DEFAULT_PIN]),
      'owner-bound, a source outside the grant': both([]),
      'owner-bound, a granted source and one outside': both([DEFAULT_PIN]),
      'another member': both('permission_denied'),
    });
  }, 120_000);
});
