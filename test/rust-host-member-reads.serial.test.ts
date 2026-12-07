/**
 * Multi-user Rust brain, the brain host's own `gbrain serve --http`: a member's key reads only what the store's policy
 * lets that member read, on every page-reading tool, whatever privacy argument the call sends.
 *
 * Mode: the brain is created and seeded with the switch off (members, the owner member, tokens, pages), then reopened
 * with GBRAIN_RUST_MULTIUSER=1 set in-run; the test asserts the store reports `multiuser: true` and that this process
 * is the brain's owner (it holds the store; no served or owner-ipc client capability).
 *
 * 1. Protects: on the host, a member's call runs in a principal session the store opened from the request's bearer
 *    token, under the caller record the store built for that member. The owner's private page (`visibility: private`)
 *    and another member's page (`readable_by: [bob-example]`) stay hidden from alice-example on get_page, search,
 *    query, list_pages, get_backlinks, get_tags, get_timeline, get_versions, recall, context_pack and delta, with no
 *    privacy argument and with a widening one (`include_private: true`, `excludePrivate: false`). The engine's own
 *    getPage, run inside alice-example's session with `{}`, `{ excludePrivate: false }` and `{ excludePrivate: true }`,
 *    hides both pages too. No member call goes through the owner-ipc hand reads (the remote-client path).
 * 2. Fails when: any of those answers carries the private or the other member's page text; the owner cannot read its
 *    private page, bob-example cannot read his page, or alice-example cannot read back the page she wrote (the
 *    positive controls, so a probe that hides everything cannot pass); a member call consults the hand-read list.
 * 3. Existing coverage: rust-serve-http.serial.test.ts covers one public and one private get_page for a member;
 *    rust-session-owner-reads.serial.test.ts covers six reads in a session with no HTTP front.
 * 4. Seam: none below HTTP: the real app (buildServeHttpApp), the real bearer check, the real store session.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import express from 'express';
import type { Server } from 'node:http';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { buildServeHttpApp } from '../src/commands/serve-http.ts';
import { openRustEngine, type RustEngine } from '../src/core/rust-engine.ts';
import { openPrincipalSession } from '../src/core/rust-engine/principal-session.ts';
import { withHttpPrincipalSession } from '../src/core/rust-engine/served/http-session.ts';
import { grantFromTokenRow, permissionsMirror, tokenGrantColumnArrays } from '../src/core/grants/model.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { OWNER_IPC_REMOTE_HAND_READS, OWNER_IPC_REMOTE_READS } from '../src/core/rust-engine/owner-ipc/routes.ts';
import { hashToken } from '../src/core/utils.ts';
import { bindCredential } from '../src/core/access/members.ts';
import { flushAccessReadLog } from '../src/core/access/read-log.ts';
import { whoRead } from '../src/commands/access-read-log.ts';
import { POLICY_SLUGS, POLICY_SOURCE } from '../src/core/policy/slugs.ts';
import { drainProjections } from '../src/core/page-state/projections.ts';
import { loadRustArmAddon, rustArmAddonPath } from './engine-parity/rust-arm.ts';

const HAVE_ADDON = existsSync(rustArmAddonPath());
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${rustArmAddonPath()} does not exist`);
const describeAddon = HAVE_ADDON ? describe : describe.skip;

const SECRET = 'cnryhostsecretzz';
const BOB = 'cnryhostbobzz';
const OPEN = 'cnryhostopenzz';
const ALICE = 'cnryhostalicezz';
const HIDDEN = [SECRET, BOB];
const PERSONAL = 'cnryhostpersonalzz';

const saved = process.env.GBRAIN_RUST_MULTIUSER;
let dir = '';
let engine: RustEngine;
let http: Server;
let port = 0;
let handReadChecks = 0;
let restoreHas: (() => void) | null = null;

async function token(name: string, secret: string, member: string | null, scopes: string[]): Promise<void> {
  const row = { name, token_hash: hashToken(secret), scopes, permissions: {}, member_id: member };
  await (engine as unknown as { insertAccessToken(r: unknown): Promise<unknown> }).insertAccessToken(row);
}

async function callMcp(bearer: string, name: string, args: Record<string, unknown>, meta?: Record<string, unknown>, headers: Record<string, string> = {}) {
  const response = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST',
    headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args, ...(meta ? { _meta: meta } : {}) } }) });
  const raw = await response.text();
  let body: { result?: { isError?: boolean; content?: Array<{ text: string }> }; error?: { message?: string } } = {};
  try { body = JSON.parse(raw.startsWith('event:') ? raw.split('\ndata: ')[1]!.split('\n')[0]! : raw); } catch { /* not JSON */ }
  const text = body.result?.content?.map(c => c.text).join('') ?? body.error?.message ?? '';
  let code: string | undefined;
  try { const j = JSON.parse(text) as { code?: string; error?: string }; code = j.code ?? j.error; } catch { /* plain */ }
  return { status: response.status, isError: body.result?.isError === true || body.error !== undefined, code, text, raw };
}

const page = (title: string, body: string, frontmatter: Record<string, unknown> = {}) =>
  ({ type: 'note', title, compiled_truth: `Harbor ledger note ${body}.`, timeline: `- 2026-01-0${title.length % 9 + 1}: Harbor ledger event ${body}.`, frontmatter }) as never;

/** Every page-reading tool, each with no privacy argument and with every widening argument a caller could send. */
const PROBES: Array<[string, string, Record<string, unknown>]> = [];
for (const slug of ['notes/secret', 'notes/bob']) {
  for (const [label, extra] of [['plain', {}], ['widened', { include_private: true, excludePrivate: false }]] as const) {
    for (const tool of ['get_page', 'get_tags', 'get_timeline', 'get_versions', 'get_backlinks']) {
      PROBES.push([`${tool} ${slug} ${label}`, tool, { slug, ...extra }]);
    }
  }
}
for (const [label, extra] of [['plain', {}], ['widened', { include_private: true, excludePrivate: false }]] as const) {
  PROBES.push(
    [`search ${label}`, 'search', { query: 'harbor ledger note', match: 'keyword', fields: 'full', limit: 50, ...extra }],
    [`query ${label}`, 'query', { query: 'harbor ledger note', limit: 50, ...extra }],
    [`list_pages ${label}`, 'list_pages', { limit: 100, ...extra }],
    [`recall ${label}`, 'recall', { query: 'harbor ledger note', ...extra }],
    [`context_pack ${label}`, 'context_pack', { entities: 'notes/secret,notes/bob', ...extra }],
    [`delta ${label}`, 'delta', { since: '2000-01-01T00:00:00Z', ...extra }],
  );
}

describeAddon('the brain host\'s own serve --http on a multi-user Rust brain: member reads', () => {
  beforeAll(async () => {
    delete process.env.GBRAIN_RUST_MULTIUSER;
    const addon = await loadRustArmAddon();
    dir = mkdtempSync(join(tmpdir(), 'gbrain-rust-host-reads-'));
    engine = openRustEngine({ addon, databasePath: join(dir, 'db') });
    await engine.connect({ engine: 'rust', database_path: join(dir, 'db') } as never);
    for (const id of ['owner-example', 'alice-example', 'bob-example']) {
      await engine.insertAccessMember({ id, displayName: null, email: null, kind: 'person' as never, groups: [], bindTokenId: null });
    }
    await engine.setConfig('access.owner_member', 'owner-example');
    await token('owner-key', 'secret-owner', 'owner-example', ['read', 'write']);
    await token('alice-key', 'secret-alice', 'alice-example', ['read', 'write']);
    await token('bob-key', 'secret-bob', 'bob-example', ['read', 'write']);
    await engine.putPage('notes/secret', page('Secret', SECRET, { visibility: 'private' }));
    await engine.putPage('notes/bob', page('Bob', BOB, { readable_by: ['bob-example'] }));
    await engine.putPage('notes/open', page('Open', OPEN));
    // A federated source with a world-readable page: a key with no source list reads it through the federated floor.
    await engine.openStore('host-member-reads-seed').brain.upsertSource({ id: 'bobsrc', name: 'bobsrc', local_path: null, config: { federated: true } });
    await engine.putPage('notes/personal', page('Personal', PERSONAL), { sourceId: 'bobsrc' } as never);
    await drainProjections(engine as never);
    await engine.disconnect();
    process.env.GBRAIN_RUST_MULTIUSER = '1';
    await engine.connect({ engine: 'rust', database_path: join(dir, 'db') } as never);
    const app = express();
    http = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
    port = (http.address() as { port: number }).port;
    await buildServeHttpApp(app, engine as never, { port, tokenTtl: 3600, enableDcr: false, publicUrl: `http://127.0.0.1:${port}` } as never);
    // Count every look-up in the owner-ipc remote read lists (the hand reads and the whole list built from them) that a
    // remote client's call makes (owner-ipc/client.ts, owner-ipc/remote-check.ts, served/client.ts, served/session.ts),
    // never the brain host's own session. routes.ts ownerMemberOnlyReads also reads the list, but only to classify a
    // member as read-only (the host engine's read lane, a rerun's advice), so a look-up made through it is not counted.
    const restores: Array<() => void> = [];
    for (const set of [OWNER_IPC_REMOTE_HAND_READS, OWNER_IPC_REMOTE_READS] as Set<string>[]) {
      const has = set.has.bind(set);
      (set as { has: (k: string) => boolean }).has = (k: string) => {
        if (!(new Error().stack ?? '').includes('ownerMemberOnlyReads')) handReadChecks++;
        return has(k);
      };
      restores.push(() => { delete (set as { has?: unknown }).has; });
    }
    restoreHas = () => { for (const r of restores) r(); };
  }, 120_000);

  afterAll(async () => {
    restoreHas?.();
    http?.closeAllConnections();
    await new Promise<void>(r => (http ? http.close(() => r()) : r()));
    await engine?.disconnect().catch(() => undefined);
    if (dir) rmSync(dir, { recursive: true, force: true });
    if (saved === undefined) delete process.env.GBRAIN_RUST_MULTIUSER; else process.env.GBRAIN_RUST_MULTIUSER = saved;
  });

  test('this process is the brain host: the store is open here, multi-user, with no client capability', () => {
    const store = engine.openStore('host-member-reads');
    const host = engine as unknown as { ownerRole: string | null; capabilities?: ReadonlySet<string> };
    expect({ multiuser: store.multiuser, ownerRole: host.ownerRole === 'client' ? 'client' : 'not-client', served: host.capabilities?.has('served') === true })
      .toEqual({ multiuser: true, ownerRole: 'not-client', served: false });
  });

  test('positive controls: the owner reads its private page, bob-example his page, alice-example the public one', async () => {
    const owner = await callMcp('secret-owner', 'get_page', { slug: 'notes/secret' });
    const bob = await callMcp('secret-bob', 'get_page', { slug: 'notes/bob' });
    const open = await callMcp('secret-alice', 'get_page', { slug: 'notes/open' });
    expect({ owner: owner.text.includes(SECRET), bob: bob.text.includes(BOB), open: open.text.includes(OPEN) })
      .toEqual({ owner: true, bob: true, open: true });
    // The search index holds the hidden pages: the owner's search finds its private page.
    const ownerSearch = await callMcp('secret-owner', 'search', { query: 'harbor ledger note', match: 'keyword', fields: 'full', limit: 50 });
    expect(ownerSearch.text).toContain('notes/secret');
    // The listing tools are not vacuous: they return the public page to alice-example.
    const search = await callMcp('secret-alice', 'search', { query: 'harbor ledger note', match: 'keyword', fields: 'full', limit: 50 });
    const list = await callMcp('secret-alice', 'list_pages', { limit: 100 });
    expect({ search: search.text.includes('notes/open'), list: list.text.includes('notes/open') }).toEqual({ search: true, list: true });
  });

  test('alice-example reads back the page she wrote', async () => {
    const put = await callMcp('secret-alice', 'put_page', { slug: 'notes/alice-own', content: `---\ntitle: Alice own\n---\nHarbor ledger note ${ALICE}.`, request_id: randomUUID() });
    expect({ ok: !put.isError || put.code === 'write_pending', code: put.isError ? put.code : undefined })
      .toEqual({ ok: true, code: put.isError ? 'write_pending' : undefined });
    if (put.isError) return; // Accepted and pending: nothing committed to read back yet.
    const back = await callMcp('secret-alice', 'get_page', { slug: 'notes/alice-own' });
    expect(back.text).toContain(ALICE);
  });

  test('alice-example sees neither hidden page on any reading tool, with or without a widening argument', async () => {
    const before = handReadChecks;
    const leaks: string[] = [];
    const outcomes: Record<string, string> = {};
    for (const [label, tool, args] of PROBES) {
      const r = await callMcp('secret-alice', tool, args);
      outcomes[label] = r.isError ? `error ${r.code ?? r.status}` : 'ok';
      for (const canary of HIDDEN) if (r.raw.includes(canary)) leaks.push(`${label}: ${canary}`);
    }
    expect(leaks).toEqual([]);
    // A get_page of a hidden page answers as a missing page does.
    const missing = await callMcp('secret-alice', 'get_page', { slug: 'notes/no-such-page' });
    expect({ secret: outcomes['get_page notes/secret plain'], bob: outcomes['get_page notes/bob plain'] })
      .toEqual({ secret: `error ${missing.code ?? missing.status}`, bob: `error ${missing.code ?? missing.status}` });
    // Not one member call took the remote client's hand-read path.
    expect(handReadChecks - before).toBe(0);
    // The count is live: a look-up in the list moves it.
    OWNER_IPC_REMOTE_READS.has('getPage');
    expect(handReadChecks - before).toBe(1);
  }, 120_000);

  // The Rust store keeps no member-source bindings yet (readSharedSourceRows reports no owners, and binding one takes raw SQL the
  // Rust engine refuses), so no brain can reach this today. The instance stub below stands in for the binding it cannot keep: it
  // reports `bobsrc` as bob-example's personal source, as the Postgres and PGLite engines do for a bound one. The session path must
  // narrow a member's no-source-list floor exactly as the ordinary path does, so the day the store keeps the binding it is enforced.
  test('another member\'s personal source is hidden from alice-example\'s floor, and open to bob-example and the owner', async () => {
    const hostEngine = engine as unknown as { readSharedSourceRows: () => Promise<Array<Record<string, unknown>>> };
    const own = Object.prototype.hasOwnProperty.call(hostEngine, 'readSharedSourceRows');
    const real = hostEngine.readSharedSourceRows.bind(engine);
    const probes: Array<[string, Record<string, unknown>]> = [['get_page', { slug: 'notes/personal' }], ['list_pages', { limit: 100 }],
      ['search', { query: 'harbor ledger note', match: 'keyword', fields: 'full', limit: 50 }]];
    // A listing names the page by slug; get_page returns its text (a refused get_page names the slug too, so it is read by text).
    const seen = async (bearer: string) => Object.fromEntries(await Promise.all(probes.map(async ([tool, args]) =>
      [tool, (await callMcp(bearer, tool, args)).raw.includes(tool === 'get_page' ? PERSONAL : 'notes/personal')] as const)));
    try {
      // Before the binding exists the federated floor shows the page to everyone: the page is reachable, so the checks below can fail.
      expect(await seen('secret-alice')).toEqual({ get_page: true, list_pages: true, search: true });
      hostEngine.readSharedSourceRows = async () => (await real()).map(row => row.id === 'bobsrc' ? { ...row, owners: ['bob-example'] } : row);
      expect(await seen('secret-alice')).toEqual({ get_page: false, list_pages: false, search: false });
      expect(await seen('secret-bob')).toEqual({ get_page: true, list_pages: true, search: true });
      expect(await seen('secret-owner')).toEqual({ get_page: true, list_pages: true, search: true });
    } finally {
      if (own) hostEngine.readSharedSourceRows = real; else delete (hostEngine as { readSharedSourceRows?: unknown }).readSharedSourceRows;
    }
  }, 120_000);

  // The session runs each call as its own key's member only. A shared-audience, room, guest or actor declaration in the
  // arguments or the request-level _meta would be ignored by the store session and answered unmarked with the member's own notes, so the call is refused before any read.
  test('alice-example\'s call that declares an audience, a room or an actor is refused, and nothing is read', async () => {
    const hostEngine = engine as unknown as { readPageSnapshot: (...a: unknown[]) => Promise<unknown> };
    const own = Object.prototype.hasOwnProperty.call(hostEngine, 'readPageSnapshot');
    const real = hostEngine.readPageSnapshot.bind(engine);
    let reads = 0;
    hostEngine.readPageSnapshot = (...a: unknown[]) => { reads++; return real(...a); };
    try {
      const declared: Array<[string, Record<string, unknown>, Record<string, unknown> | undefined]> = [
        ['audience argument', { slug: 'notes/open', on_behalf_of: 'bob-example' }, undefined],
        ['audience in argument _meta', { slug: 'notes/open', _meta: { on_behalf_of: 'bob-example' } }, undefined],
        ['room argument', { slug: 'notes/open', room: 'alice-example,bob-example' }, undefined],
        ['room in request _meta', { slug: 'notes/open' }, { room: 'alice-example,bob-example' }],
        ['audience in request _meta', { slug: 'notes/open' }, { on_behalf_of: ['guest'] }],
        ['malformed audience in request _meta', { slug: 'notes/open' }, { on_behalf_of: 'bob-example' }],
        ['guest in request _meta', { slug: 'notes/open' }, { guest: { sender_label: 'a-sender', group: 'group-a' } }],
        ['actor argument', { slug: 'notes/open', acting_user: 'alice-example' }, undefined],
      ];
      const outcomes: Record<string, unknown> = {};
      for (const [label, args, meta] of declared) {
        const r = await callMcp('secret-alice', 'get_page', args, meta);
        outcomes[label] = { isError: r.isError, code: r.code, detail: r.text.includes('reason=session_identity_argument'), read: r.raw.includes(OPEN) };
      }
      expect(outcomes).toEqual(Object.fromEntries(declared.map(([label]) => [label, { isError: true, code: 'permission_denied', detail: true, read: false }])));
      expect(reads).toBe(0);
      // Positive control: the same call without the declaration reads the page, and the counter moves.
      const plain = await callMcp('secret-alice', 'get_page', { slug: 'notes/open' });
      expect({ read: plain.text.includes(OPEN), reads }).toEqual({ read: true, reads: 1 });
    } finally {
      if (own) hostEngine.readPageSnapshot = real; else delete (hostEngine as { readPageSnapshot?: unknown }).readPageSnapshot;
    }
  }, 120_000);

  test('alice-example\'s request with an empty on-behalf-of header is refused, never read as no header', async () => {
    const empty = await callMcp('secret-alice', 'get_page', { slug: 'notes/open' }, undefined, { 'x-gbrain-on-behalf-of': '' });
    expect({ isError: empty.isError, code: empty.code, header: empty.text.includes('reason=session_identity_header'), read: empty.raw.includes(OPEN) })
      .toEqual({ isError: true, code: 'permission_denied', header: true, read: false });
    const plain = await callMcp('secret-alice', 'get_page', { slug: 'notes/open' });
    expect({ isError: plain.isError, read: plain.text.includes(OPEN) }).toEqual({ isError: false, read: true });
  }, 120_000);

  // The HTTP handler's bearer check and the session open each read the token row. A rescope between them leaves the handler
  // holding the old grant (its sources and allowed operations) while the session was minted on the new one, so the session
  // refuses a call made under a grant revision it was not opened for.
  describe('a rescope between the bearer check and the session open', () => {
    const hostEngine = () => engine as unknown as { readActiveAccessTokenByHash(hash: string, caller: string): Promise<Record<string, unknown> | null>;
      writeAccessTokenGrant(id: string, write: unknown): Promise<number | null> };
    const aliceRow = async () => (await hostEngine().readActiveAccessTokenByHash(hashToken('secret-alice'), 'transport'))!;
    const outcome = async (revision: number | undefined) => withHttpPrincipalSession(engine, 'secret-alice',
      async session => session!.run('get_page', { readOnly: true }, async () => 'ran').then(v => ({ ran: v }), (e: { code?: string; detail?: string }) => ({ code: e.code, detail: e.detail })),
      { id: 'alice-example' }, revision); // the member the handler's own bearer check saw, which the callers pass with the revision
    const rescope = async () => { // a grant write with the same axes: one more revision, as `gbrain auth rescope` makes
      const row = await aliceRow();
      const grant = grantFromTokenRow(row as never);
      await hostEngine().writeAccessTokenGrant(String(row.id), { scopes: null, permissions: permissionsMirror(grant, row.permissions), columns: tokenGrantColumnArrays(grant) });
    };

    test('verified legacy fallback keeps the native stored fence when its logical revision equals the first real rescope', async () => {
      const secret = 'secret-legacy-fence';
      await token('legacy-fence-key', secret, 'alice-example', ['read', 'write']);
      const before = (await hostEngine().readActiveAccessTokenByHash(hashToken(secret), 'transport'))!;
      expect(before.source_grant).toBeNull();
      const mutable = engine as unknown as { convertLegacyAccessTokenGrant: (...args: unknown[]) => Promise<null> };
      mutable.convertLegacyAccessTokenGrant = async () => null; // A skipped/locked conversion; every read and native session is real.
      const verify = () => new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), engine }).verifyAccessToken(secret, { touch: false }) as unknown as Promise<AuthInfo>;
      const run = (auth: AuthInfo) => withHttpPrincipalSession(engine, secret,
        async session => session!.run('get_page', { readOnly: true }, async () => 'ran')
          .then(ran => ({ ran }), (e: { code?: string; detail?: string }) => ({ code: e.code, detail: e.detail })),
        auth.member, auth.grantRevision, auth.principal);
      try {
        const auth = await verify();
        expect(auth.grantRevision).toBe(Number(before.grant_revision) + 1);
        expect(await run(auth)).toEqual({ ran: 'ran' });
        const grant = grantFromTokenRow(before);
        await hostEngine().writeAccessTokenGrant(String(before.id), { scopes: null,
          permissions: permissionsMirror(grant, before.permissions), columns: tokenGrantColumnArrays(grant) });
        const fresh = await verify();
        expect(fresh.grantRevision).toBe(auth.grantRevision); // The public number alone cannot detect this real rescope.
        expect(await run(auth)).toEqual({ code: 'permission_denied', detail: 'reason=grant_moved' });
        expect(await run(fresh)).toEqual({ ran: 'ran' });
      } finally { delete (mutable as { convertLegacyAccessTokenGrant?: unknown }).convertLegacyAccessTokenGrant; }
    });

    test('a session opened under the revision the handler saw runs; one opened after a rescope refuses grant_moved and runs nothing', async () => {
      const seen = grantFromTokenRow(await aliceRow() as never).revision;
      expect(await outcome(seen)).toEqual({ ran: 'ran' });
      expect(await outcome(undefined)).toEqual({ ran: 'ran' }); // a caller that names no revision keeps the old behaviour
      await rescope();
      const after = grantFromTokenRow(await aliceRow() as never).revision;
      expect(after).toBe(seen + 1);
      expect(await outcome(seen)).toEqual({ code: 'permission_denied', detail: 'reason=grant_moved' });
      expect(await outcome(after)).toEqual({ ran: 'ran' });
      // The session opens for the key's member; a handler that saw another member (or none) under the same revision is refused.
      expect(await withHttpPrincipalSession(engine, 'secret-alice', async s => s!.run('get_page', { readOnly: true }, async () => 'ran')
        .then(v => ({ ran: v }), (e: { code?: string; detail?: string }) => ({ code: e.code, detail: e.detail })), { id: 'bob-example' }, after))
        .toEqual({ code: 'permission_denied', detail: 'reason=grant_moved' });
    });

    test('over HTTP: a rescope that lands right after the bearer check refuses that call, and the next call runs', async () => {
      const real = hostEngine().readActiveAccessTokenByHash.bind(engine);
      let armed = true;
      hostEngine().readActiveAccessTokenByHash = async (hash, caller) => {
        const row = await real(hash, caller);
        if (armed && row && hash === hashToken('secret-alice')) { armed = false; await rescope(); }
        return row;
      };
      try {
        const raced = await callMcp('secret-alice', 'get_page', { slug: 'notes/open' });
        expect({ isError: raced.isError, code: raced.code, read: raced.raw.includes(OPEN), moved: raced.text.includes('reason=grant_moved') })
          .toEqual({ isError: true, code: 'permission_denied', read: false, moved: true });
      } finally { delete (hostEngine() as { readActiveAccessTokenByHash?: unknown }).readActiveAccessTokenByHash; }
      const next = await callMcp('secret-alice', 'get_page', { slug: 'notes/open' });
      expect({ isError: next.isError, read: next.text.includes(OPEN) }).toEqual({ isError: false, read: true });
    }, 120_000);

    // A rebind (`gbrain auth rescope --member`) writes the binding, not the grant, so the revision stays: the handler would
    // hold alice-example while the session opened for bob-example. The session refuses a member the handler did not see.
    test('over HTTP: a rebind to another member right after the bearer check refuses that call, and reads nothing as that member', async () => {
      const rebind = async (member: string) => bindCredential(engine as never, { kind: 'token', id: String((await aliceRow()).id) }, { member });
      const before = grantFromTokenRow(await aliceRow() as never).revision;
      const real = hostEngine().readActiveAccessTokenByHash.bind(engine);
      let armed = true;
      // Fires after the handler's own bearer check read the row (bound to alice-example), before the session opens.
      hostEngine().readActiveAccessTokenByHash = async (hash, caller) => {
        const row = await real(hash, caller);
        if (armed && row && caller === 'provider' && hash === hashToken('secret-alice')) { armed = false; await rebind('bob-example'); }
        return row;
      };
      try {
        const raced = await callMcp('secret-alice', 'get_page', { slug: 'notes/bob' });
        expect(grantFromTokenRow(await aliceRow() as never).revision).toBe(before); // the rebind left the revision where it was
        expect({ isError: raced.isError, code: raced.code, read: raced.raw.includes(BOB), moved: raced.text.includes('reason=grant_moved') })
          .toEqual({ isError: true, code: 'permission_denied', read: false, moved: true });
      } finally {
        delete (hostEngine() as { readActiveAccessTokenByHash?: unknown }).readActiveAccessTokenByHash;
        await rebind('alice-example');
      }
      const next = await callMcp('secret-alice', 'get_page', { slug: 'notes/open' });
      expect({ isError: next.isError, read: next.text.includes(OPEN) }).toEqual({ isError: false, read: true });
    }, 120_000);

    // Each call revalidates the session, then asks the store for the caller record: two store calls. A rebind that lands
    // between them must refuse the call, not build the record for the member the key now names.
    test('over HTTP: a rebind right after the session revalidates a call refuses that call, and reads nothing as that member', async () => {
      const rebind = async (member: string) => bindCredential(engine as never, { kind: 'token', id: String((await aliceRow()).id) }, { member });
      const store = (engine as unknown as { openStoreIfOpen(caller: string): { brain: object; readBrain?: object } }).openStoreIfOpen('serveHttp');
      const brain = (store.readBrain ?? store.brain) as { checkScope(handle: string): Promise<unknown> };
      const real = brain.checkScope.bind(brain);
      let armed = true;
      let fired = false;
      brain.checkScope = async (handle: string) => {
        const out = await real(handle);
        if (armed) { armed = false; fired = true; await rebind('bob-example'); }
        return out;
      };
      try {
        const raced = await callMcp('secret-alice', 'get_page', { slug: 'notes/bob' });
        expect(fired).toBe(true);
        expect({ isError: raced.isError, code: raced.code, read: raced.raw.includes(BOB) })
          .toEqual({ isError: true, code: 'permission_denied', read: false });
      } finally {
        delete (brain as { checkScope?: unknown }).checkScope;
        await rebind('alice-example');
      }
      const next = await callMcp('secret-alice', 'get_page', { slug: 'notes/open' });
      expect({ isError: next.isError, read: next.text.includes(OPEN) }).toEqual({ isError: false, read: true });
    }, 120_000);
    // A call refused while the record is built (here: a rebind between the check and the record) still frees the
    // session's slot in the store's session table, which is capped, so refusals cannot fill it and lock everyone out.
    test('a call refused by a rebind after the check frees its session slot', async () => {
      const rebind = async (member: string) => bindCredential(engine as never, { kind: 'token', id: String((await aliceRow()).id) }, { member });
      const store = engine.openStore('host-member-reads') as unknown as { brain: object; readBrain?: object };
      const brain = (store.readBrain ?? store.brain) as { checkScope(handle: string): Promise<unknown>; scopeGrant(handle: string): Promise<unknown> };
      const session = await openPrincipalSession(store as never, 'secret-alice', await loadRustArmAddon());
      const real = brain.checkScope.bind(brain);
      let armed = true;
      brain.checkScope = async (handle: string) => {
        const out = await real(handle);
        if (armed) { armed = false; await rebind('bob-example'); }
        return out;
      };
      try {
        const refused = await session.run('get_page', { readOnly: true }, async () => 'ran').then(v => ({ ran: v }), (e: { code?: string }) => ({ code: e.code }));
        expect(refused).toEqual({ code: 'permission_denied' });
      } finally {
        delete (brain as { checkScope?: unknown }).checkScope;
        session.release();
        await rebind('alice-example');
      }
      const slot = await brain.scopeGrant(session.handle).then(() => 'held', (e: { code?: string }) => e.code);
      expect(slot).toBe('permission_denied');
    });
  });

  test('bob-example cannot read the owner\'s private page', async () => {
    for (const args of [{ slug: 'notes/secret' }, { slug: 'notes/secret', include_private: true, excludePrivate: false }]) {
      const r = await callMcp('secret-bob', 'get_page', args);
      expect(r.raw.includes(SECRET)).toBe(false);
    }
  });

  test('inside alice-example\'s session the engine\'s own getPage with excludePrivate: true hides both pages', async () => {
    const session = await openPrincipalSession(engine.openStore('host-member-reads'), 'secret-alice', await loadRustArmAddon());
    try {
      const out: Record<string, boolean> = {};
      for (const slug of ['notes/secret', 'notes/bob', 'notes/open']) {
        const got = await session.run('get_page', { readOnly: true }, () => engine.getPage(slug, { excludePrivate: true } as never));
        out[slug] = got !== null && got !== undefined;
      }
      expect(out).toEqual({ 'notes/secret': false, 'notes/bob': false, 'notes/open': true });
    } finally { session.release(); }
  });

  // The engine's getPage in a member's session applies the member's private-page policy whatever the call asks: a caller
  // that leaves excludePrivate out or sends false (in-process code, not the served wire, which already forces it) gets the same
  // answer as one that sends true. The owner outside any member session still reads every page.
  test('inside a member\'s session the engine\'s own getPage hides pages the member may not read, whatever excludePrivate says', async () => {
    const addon = await loadRustArmAddon();
    const seen: Record<string, boolean> = {};
    for (const [secret, member, slug] of [['secret-bob', 'bob-example', 'notes/secret'], ['secret-alice', 'alice-example', 'notes/secret'], ['secret-alice', 'alice-example', 'notes/bob']] as const) {
      const session = await openPrincipalSession(engine.openStore('host-member-reads'), secret, addon);
      try {
        for (const [label, opts] of [['absent', undefined], ['empty', {}], ['false', { excludePrivate: false }], ['true', { excludePrivate: true }]] as const) {
          const got = await session.run('get_page', { readOnly: true }, () => engine.getPage(slug, opts as never));
          seen[`${member} ${slug} ${label}`] = got !== null && got !== undefined;
        }
        const open = await session.run('get_page', { readOnly: true }, () => engine.getPage('notes/open', {}));
        seen[`${member} notes/open empty`] = open !== null && open !== undefined;
      } finally { session.release(); }
    }
    const expected: Record<string, boolean> = {};
    for (const [member, slug] of [['bob-example', 'notes/secret'], ['alice-example', 'notes/secret'], ['alice-example', 'notes/bob']]) {
      for (const label of ['absent', 'empty', 'false', 'true']) expected[`${member} ${slug} ${label}`] = false;
      expected[`${member} notes/open empty`] = true;
    }
    expect(seen).toEqual(expected);
    // Controls: the owner outside a member session reads both pages, and bob-example reads his own page in his session.
    expect((await engine.getPage('notes/secret', {}))?.title).toBe('Secret');
    expect((await engine.getPage('notes/bob', { excludePrivate: false } as never))?.title).toBe('Bob');
    const bob = await openPrincipalSession(engine.openStore('host-member-reads'), 'secret-bob', addon);
    try {
      const own = await bob.run('get_page', { readOnly: true }, () => engine.getPage('notes/bob', {}));
      expect(own?.title).toBe('Bob');
    } finally { bob.release(); }
  }, 120_000);

  // A member's read in the session is logged as the ordinary path logs it, so `gbrain access who-read` names the member.
  test('alice-example\'s read in her session appears in gbrain access who-read for that page', async () => {
    const r = await callMcp('secret-alice', 'get_page', { slug: 'notes/open' });
    expect(r.text.includes(OPEN)).toBe(true);
    expect((await callMcp('secret-owner', 'get_page', { slug: 'notes/open' })).text.includes(OPEN)).toBe(true); // the owner's read is not logged
    await flushAccessReadLog();
    const seen = await whoRead(engine as never, 'notes/open', {});
    expect(seen.readers.map(x => x.who)).toContain('alice-example');
    expect(seen.readers.map(x => x.who)).not.toContain('owner-example');
    expect(seen.reads.some(e => e.member === 'alice-example' && e.operation === 'get_page' && e.result_code === 'ok')).toBe(true);
  }, 120_000);

  // Known gap, owned by the served-path fix for getPage: inside a member's session the engine's getPage with
  // excludePrivate absent or false still returns a page the member may not read. This pin fails if any member-reachable
  // tool reaches the engine's getPage without excludePrivate: true, so the gap stays unreachable until the engine closes it.
  // One system read is named, not hidden: the policy view (core/policy/store.ts readPolicyPage) reads the company policy
  // page, which governs every member's calls, from the policy source; the ordinary path reads it the same way.
  test('every page-reading tool alice-example reaches calls the engine\'s getPage with excludePrivate: true', async () => {
    const hostEngine = engine as unknown as { getPage: (slug: string, opts?: Record<string, unknown>) => Promise<unknown> };
    const own = Object.prototype.hasOwnProperty.call(hostEngine, 'getPage');
    const real = hostEngine.getPage.bind(engine);
    const calls: Array<{ probe: string; slug: string; sourceId: unknown; excludePrivate: unknown }> = [];
    let probe = '';
    hostEngine.getPage = (slug, opts) => { calls.push({ probe, slug, sourceId: opts?.sourceId, excludePrivate: opts?.excludePrivate }); return real(slug, opts); };
    // The page-reading probes above, plus the name, path and outgoing-link reads they do not cover.
    const probes: Array<[string, string, Record<string, unknown>]> = [...PROBES, ['find_pages notes/', 'find_pages', { pattern: 'notes/' }]];
    for (const slug of ['notes/secret', 'notes/bob', 'notes/open']) probes.push([`entity ${slug}`, 'entity', { name: slug }], [`get_links ${slug}`, 'get_links', { slug }]);
    const codes: Record<string, unknown> = {};
    try {
      for (const [label, tool, args] of probes) { probe = label; const r = await callMcp('secret-alice', tool, args); codes[label] = r.isError ? r.code ?? 'error' : 'ok'; }
    } finally {
      if (own) hostEngine.getPage = real; else delete (hostEngine as { getPage?: unknown }).getPage;
    }
    const policyRead = (c: typeof calls[number]) => c.probe.startsWith('context_pack ') && c.slug === POLICY_SLUGS.company && c.sourceId === POLICY_SOURCE;
    expect(calls.filter(c => c.excludePrivate === true).length).toBeGreaterThan(0);
    expect(calls.filter(c => c.excludePrivate !== true && !policyRead(c))).toEqual([]);
    // Each probe ran to its answer (a hidden page's get_page answers page_not_found), so none stopped before its reads.
    expect(codes).toEqual(Object.fromEntries(probes.map(([label]) => [label, /^get_page notes\/(secret|bob) /.test(label) ? 'page_not_found' : 'ok'])));
  }, 300_000);
});
