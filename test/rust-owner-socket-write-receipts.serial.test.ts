/**
 * A remote MCP caller's own write receipts over the owner socket of a multi-user Rust brain (lane L3, slice g1; the
 * principal family of served/remote-arg-scope.ts, coordinator ruling EMBER-L3-a1-hazards:1722-PST).
 *
 * A `gbrain serve` stdio process that joins a brain another process owns is the owner's client on the owner socket. Its
 * MCP calls are remote callers (ctx.remote true) with no credential: their member claim names the client id `local`
 * (member-claim.ts memberClaimOf), and put_pages reads its batch as the registered stdio writer
 * (persistence/page-mutations.ts requestPrincipalForContext: `local_stdio` and the registration id;
 * persistence/page-batch.ts readBatch). The principal guard admitted only a credential principal equal to the claim's
 * client id, so the writer's own batch read and receipt poll were refused.
 *
 * Mode: the owner opens with GBRAIN_RUST_MULTIUSER=1 set in-run (after the preload), as the other served files do.
 *
 * 1. Protects (the owner client's own frames, as a stdio process sends them):
 *    - with the claim `local`, readWriteRequestsByRequestIds for `local_stdio` and a live stdio registration of the brain
 *      answers that writer's requests only;
 *    - it stays refused for a `local_cli` principal, for a `local_stdio` principal whose id is not a live stdio
 *      registration (the cli writer's id, an unknown id, a revoked stdio registration), for a claim that names a credential, and with no claim;
 *    - a registration revoked after the snapshot opens can read its old receipts once; the next call refuses (M11);
 *    - readWriterSlugFence for the stdio writer stays refused (only the receipt read is admitted);
 *    - a local caller's call still runs with the arguments it sent;
 *    - a real verified legacy token or OAuth client whose bound member is disabled after receipt admission gets
 *      permission_denied for get/list/cancel, exactly as in process, and leaves the queued request unchanged.
 *    The served wire keeps refusing a local principal: test/rust-served-a1-hazards.serial.test.ts.
 * 2. Fails on: a guard that refuses the stdio writer's own receipts on the owner socket, or that admits a local principal
 *    it cannot tie to a live stdio registration.
 * 3. Seam: none below the engine (a real owner, a real owner socket, the real owner client connection), except one
 *    spy on the owner's readLocalWriterRow that revokes the registration right after the guard's first read of it.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import type { AuthInfo, OperationContext } from '../src/core/ops/contract.ts';
import { loadOperation } from '../src/core/operation-load.ts';
import { addMember, bindCredential, disableMember } from '../src/core/access/members.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { hashToken } from '../src/core/utils.ts';
import { ownerConnectionFor } from '../src/core/rust-engine/owner-ipc/client.ts';
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openRustEngine, type RustEngine } from '../src/core/rust-engine.ts';
import { serveOwnerEngine } from '../src/core/rust-engine/owner-ipc/server.ts';
import { connectOwner, type OwnerConnection } from '../src/core/rust-engine/owner-ipc/client.ts';
import { withRemoteCaller } from '../src/core/remote-caller.ts';
import { memberClaimOf, withMemberClaim, type MemberClaim } from '../src/core/member-claim.ts';
import { submissionAuthority } from '../src/core/persistence/authority.ts';
import { localHostId, registerLocalWriter } from '../src/core/persistence/identity.ts';
import { VERSION } from '../src/version.ts';
import { loadRustArmAddon, rustArmAddonPath } from './engine-parity/rust-arm.ts';

const HAVE_ADDON = existsSync(rustArmAddonPath());
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${rustArmAddonPath()} does not exist`);
const describeAddon = HAVE_ADDON ? describe : describe.skip;

const saved = process.env.GBRAIN_RUST_MULTIUSER;
const STDIO_REQUEST = 'd0000000-0000-4000-8000-0000000000c1';
const CLI_REQUEST = 'd0000000-0000-4000-8000-0000000000c2';
const BOB_REQUEST = 'd0000000-0000-4000-8000-0000000000c3';
const UNKNOWN_WRITER = 'e0000000-0000-4000-8000-0000000000ff';
const REVOKED_WRITER = 'e0000000-0000-4000-8000-0000000000fe';
const REVOKED_REQUEST = 'd0000000-0000-4000-8000-0000000000c4';
const RACE_REQUEST = 'd0000000-0000-4000-8000-0000000000c5';
let dir = '';
let owner: RustEngine;
let server: { socketPath: string; close(): Promise<void> } | null = null;
let conn: OwnerConnection;
let stdioId = '';
let cliId = '';

type Outcome = { code: string; value: unknown };
type Row = Record<string, unknown>;
const settle = (p: Promise<unknown>): Promise<Outcome> => p.then(value => ({ code: 'ok', value }), (e: { code?: string; message?: string }) => ({ code: e.code ?? String(e.message), value: null }));
const view = (out: Outcome, pick?: (v: unknown) => unknown): unknown => (out.code !== 'ok' ? out.code : pick ? pick(out.value) : out.value);
const slugs = (v: unknown) => (v as Row[]).map(r => String(r.slug)).sort();
/** The claim of a stdio MCP caller: no credential, so the client id `local` (member-claim.ts memberClaimOf). */
const LOCAL: MemberClaim = { clientId: 'local', sourceId: 'default', allowedSources: null };
/** A claim that names a credential (an HTTP caller's legacy token). */
const TOKEN_CLAIM: MemberClaim = { clientId: 'alice-token', sourceId: 'default', allowedSources: null };
const remote = (member: string, args: unknown[], claim: MemberClaim | null) =>
  withRemoteCaller(true, () => withMemberClaim(claim, () => settle(conn.request('call', member, args))));

/** One admitted write request of `principal` at `slug` in `default`, as the journal stores it. */
async function seedRequest(engine: RustEngine, principal: { kind: string; id: string }, requestId: string, slug: string, auth?: AuthInfo): Promise<void> {
  const incarnation = (await engine.readSourceMembership('default'))!.incarnation;
  const ctx = { engine, config: { engine: 'rust' }, remote: auth !== undefined, auth, dryRun: false, sourceId: 'default', logger: { info() {}, warn() {}, error() {} } } as never;
  const authority = { ...(await submissionAuthority(ctx, 'put_page', 'default', incarnation, slug)), principal };
  await engine.transaction(tx => tx.insertWriteRequestGroup({ principalKind: principal.kind, principalId: principal.id, operation: 'put_page', sourceId: 'default',
    sourceIncarnation: incarnation, worktreeId: null, topologyGeneration: null, authority, admitterVersion: VERSION, admitterHostId: localHostId(),
    counterKeys: ['brain'], items: [{ requestId, pageId: null, slug, digest: 'f'.repeat(64), intent: { body: slug }, intentBytes: 8, terminalReservation: 4096,
      clientRequestId: null }] } as never));
}

describeAddon('a stdio caller\'s own write receipts over the owner socket (multi-user)', () => {
  beforeAll(async () => {
    process.env.GBRAIN_RUST_MULTIUSER = '1';
    dir = mkdtempSync(join(tmpdir(), 'gbrain-socket-receipts-'));
    owner = openRustEngine({ addon: await loadRustArmAddon(), databasePath: join(dir, 'db') });
    await owner.connect({ engine: 'rust', database_path: join(dir, 'db') } as never);
    await owner.initSchema();
    stdioId = (await registerLocalWriter(owner as never, 'stdio')).id;
    cliId = (await registerLocalWriter(owner as never, 'cli')).id;
    await seedRequest(owner, { kind: 'local_stdio', id: stdioId }, STDIO_REQUEST, 'stdio/x');
    await seedRequest(owner, { kind: 'local_cli', id: cliId }, CLI_REQUEST, 'cli/x');
    await seedRequest(owner, { kind: 'oauth_client', id: 'bob-client' }, BOB_REQUEST, 'bob/x');
    // A second stdio registration, revoked: its requests stay in the journal.
    const grant = (await owner.readLocalWriterRow(stdioId))!.grant_ceiling;
    await owner.insertLocalWriterRow({ id: REVOKED_WRITER, lane: 'stdio', credentialHash: 'f'.repeat(64), grant });
    await seedRequest(owner, { kind: 'local_stdio', id: REVOKED_WRITER }, REVOKED_REQUEST, 'revoked/x');
    await owner.revokeLocalWriterRow(REVOKED_WRITER);
    server = await serveOwnerEngine(owner, join(dir, 'owner.sock'));
    if (!server) throw new Error('no owner socket');
    conn = await connectOwner(server.socketPath);
  }, 120_000);

  afterAll(async () => {
    conn?.close();
    await server?.close().catch(() => undefined);
    await owner?.disconnect().catch(() => undefined);
    if (saved === undefined) delete process.env.GBRAIN_RUST_MULTIUSER; else process.env.GBRAIN_RUST_MULTIUSER = saved;
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  test('the stdio writer reads its own write requests with the claim local; nothing else crosses', async () => {
    const all = [STDIO_REQUEST, CLI_REQUEST, BOB_REQUEST, REVOKED_REQUEST];
    const reqs = (kind: string, id: string, claim: MemberClaim | null) => remote('readWriteRequestsByRequestIds', [kind, id, all], claim).then(o => view(o, slugs));
    const got = {
      own: await reqs('local_stdio', stdioId, LOCAL),
      cliKind: await reqs('local_cli', cliId, LOCAL),
      cliIdAsStdio: await reqs('local_stdio', cliId, LOCAL),
      unknownWriter: await reqs('local_stdio', UNKNOWN_WRITER, LOCAL),
      revokedWriter: await reqs('local_stdio', REVOKED_WRITER, LOCAL),
      credentialClaim: await reqs('local_stdio', stdioId, TOKEN_CLAIM),
      noClaim: await reqs('local_stdio', stdioId, null),
      fence: view(await remote('readWriterSlugFence', [{ kind: 'local_stdio', id: stdioId }], LOCAL)),
    };
    expect(got).toEqual({
      own: ['stdio/x'],
      cliKind: 'permission_denied',
      cliIdAsStdio: 'permission_denied',
      unknownWriter: 'permission_denied',
      revokedWriter: 'permission_denied',
      credentialClaim: 'permission_denied',
      noClaim: 'permission_denied',
      fence: 'permission_denied',
    });
  }, 60_000);

  test('a stdio registration revoked after the snapshot opens reads its old receipts once, and the next call refuses', async () => {
    const racer = (await registerLocalWriter(owner as never, 'stdio')).id;
    await seedRequest(owner, { kind: 'local_stdio', id: racer }, RACE_REQUEST, 'race/x');
    const outside = AsyncLocalStorage.snapshot();
    const original = owner.readLocalWriterRow;
    let reads = 0;
    const spy = spyOn(owner, 'readLocalWriterRow').mockImplementation(async function (this: RustEngine, id: string) {
      const row = await original.call(this, id);
      if (id === racer && ++reads === 1) await outside(() => owner.revokeLocalWriterRow(racer));
      return row;
    });
    try {
      const got = view(await remote('readWriteRequestsByRequestIds', ['local_stdio', racer, [RACE_REQUEST]], LOCAL), slugs);
      expect({ revokedMidCall: (await original.call(owner, racer))?.revoked_at != null, reads: reads >= 1 }).toEqual({ revokedMidCall: true, reads: true });
      expect(got).toEqual(['race/x']);
      expect(view(await remote('readWriteRequestsByRequestIds', ['local_stdio', racer, [RACE_REQUEST]], LOCAL), slugs)).toBe('permission_denied');
    } finally {
      spy.mockRestore();
    }
  }, 60_000);

  test('a local caller\'s call runs with the arguments it sent', async () => {
    const got = view(await settle(conn.request('call', 'readWriteRequestsByRequestIds', ['local_cli', cliId, [CLI_REQUEST]])), slugs);
    expect(got).toEqual(['cli/x']);
  });

  for (const kind of ['legacy_token', 'oauth_client'] as const) {
    describe(`a disabled bound member's ${kind} receipts over the real owner socket`, () => {
      let client: RustEngine;
      let auth: AuthInfo;
      let principal: { kind: typeof kind; id: string };
      let requestId: string;
      const ctx = (engine: RustEngine): OperationContext => ({
        engine, auth, config: { engine: 'rust' }, remote: true, dryRun: false, sourceId: 'default',
        logger: { info() {}, warn() {}, error() {} },
      } as OperationContext);
      const receiptOutcome = async (engine: RustEngine, name: string) => {
        const op = await loadOperation(name);
        if (!op) throw new Error(`Missing receipt operation ${name}`);
        return op.handler(ctx(engine), name === 'list_write_requests' ? {} : { request_id: requestId })
          .then(() => ({ code: 'ok' }), (error: { code?: string; reason?: string; detail?: string }) => ({
            code: error.code, reason: error.reason, detail: error.detail,
          }));
      };

      beforeAll(async () => {
        const engine = owner as unknown as BrainEngine;
        const member = kind === 'legacy_token' ? 'socket-token-member' : 'socket-oauth-member';
        await addMember(engine, member);
        const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), engine,
          transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx), tx)) });
        let bearer: string;
        if (kind === 'legacy_token') {
          const minted = await mintLegacyToken(engine, { name: 'socket-receipt-token', scopes: ['read', 'write'],
            sourceGrant: ['default'], takesHolders: ['world'] });
          await bindCredential(engine, { kind: 'token', id: minted.id }, { member });
          bearer = minted.token;
        } else {
          const id = 'socket-receipt-client';
          const secret = randomUUID();
          await engine.insertOauthClient({ client_id: id, client_name: id, client_secret_hash: hashToken(secret),
            grant_types: ['client_credentials'], token_endpoint_auth_method: 'client_secret_post', scope: 'read write',
            source_id: 'default', federated_read: ['default'] });
          await bindCredential(engine, { kind: 'client', id }, { member });
          bearer = (await provider.exchangeClientCredentials(id, secret)).access_token;
        }
        // Keep the real verifier's identity unchanged. The credential is verified while the member is live;
        // receipt access must recheck liveness after admission, rather than trust that old auth object.
        auth = await provider.verifyAccessToken(bearer) as unknown as AuthInfo;
        expect(auth.principal).toMatchObject({ kind });
        principal = auth.principal as typeof principal;
        requestId = randomUUID();
        await seedRequest(owner, principal, requestId, `notes/socket-${kind}`, auth);
        expect(await owner.readWriteRequest(principal.kind, principal.id, requestId)).toMatchObject({
          state: 'queued', authority: { boundMember: member },
        });

        // Open the same brain through the production election/client installation, with no store or served
        // connection on this engine. This must not accidentally exercise a served whole-operation route.
        client = openRustEngine({ addon: await loadRustArmAddon(), databasePath: join(dir, 'db') });
        await client.connect({ engine: 'rust', database_path: join(dir, 'db') } as never);
        expect(client.ownerRole).toBe('client');
        expect(client.servedClient).toBe(false);
        expect(client.capabilities.has('served')).toBe(false);
        expect(ownerConnectionFor(client)).toBeDefined();
        // An already-admitted receipt crosses the actual socket under the verified principal, proving the
        // connection/claim/seed are valid before the member is disabled. No new remote read is admitted.
        const live = await withRemoteCaller(true, () => withMemberClaim(memberClaimOf(ctx(client)), () =>
          client.readWriteRequest(principal.kind, principal.id, requestId)));
        expect(live).toMatchObject({ request_id: requestId, state: 'queued' });
        await disableMember(engine, member);
        expect(await owner.readLiveMember('member', member)).toBeNull();
      }, 120_000);

      afterAll(async () => { await client?.disconnect(); });

      for (const name of ['get_write_request', 'list_write_requests', 'cancel_write_request']) {
        test(`${name} matches in-process permission_denied after admission then member disable`, async () => {
          const inProcess = await receiptOutcome(owner, name);
          const ownerSocket = await receiptOutcome(client, name);
          // Both read and cancel must leave the already-admitted request intact.
          expect((await owner.readWriteRequest(principal.kind, principal.id, requestId))?.state).toBe('queued');
          expect(inProcess.code).toBe('permission_denied');
          expect(ownerSocket).toEqual(inProcess);
        }, 60_000);
      }
    });
  }
});
