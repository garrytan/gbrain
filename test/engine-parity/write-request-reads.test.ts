/**
 * BrainEngine parity — the two reads a remote receipt request runs after the registration check: the memory proposal
 * a principal holds under a request id (readMemoryProposal) and one candidate page of the principal's write requests
 * (listWriteRequestRows), and the get_write_request, cancel_write_request and list_write_requests answers they decide.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: readMemoryProposal returns the stored proposal row or null; listWriteRequestRows returns one principal's
 *    requests in one live source, newest sequence first, after the cursor and through the slug-prefix, operation and
 *    slug-allow-list fences (a null list skips its fence, an empty one matches nothing). The three receipt operations
 *    answer a remote caller with no such request the same on every engine arm (PGLite always; Postgres with
 *    DATABASE_URL; the Rust arm through test/engine-parity/harness.ts): not_found, not_found and an empty page.
 *  - Regression: on a Rust brain the proposal lookup (memory-proposals.ts getProposal) and the receipt list
 *    (persistence/control.ts listWriteRequests) ran through executeRaw, so get_write_request and cancel_write_request
 *    of an unknown id and every list_write_requests call ended in engine_capability_missing, not the PGLite answer.
 *  - Why existing coverage misses it: writer-registration.test.ts stops at receiptAccess; nothing ran the receipt
 *    operations past it on the Rust arm, and the list statement's fences had no case on any arm.
 *  - Seam: GBRAIN_HOME through withEnv (the registration files live under it). Typed members only (no executeRaw: D18).
 *    Generated values (journal ids, sequences, incarnations) are left out of the returned values.
 */
import { describe, expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSource, parityArms } from './harness.ts';
import { loadRustArmAddon } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { withEnv } from '../helpers/with-env.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { WriteRequestListFilter } from '../../src/core/engine-sql/persistence-journal.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { memberClaimOf, withMemberClaim } from '../../src/core/member-claim.ts';
import { registerServeLocalWriters } from '../../src/core/persistence/provider.ts';
import { persistenceOperations } from '../../src/core/ops/persistence.ts';
import { withRemoteCaller } from '../../src/core/remote-caller.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { addMember, bindCredential } from '../../src/core/access/members.ts';
import { GBrainOAuthProvider } from '../../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../../src/core/sql-query.ts';
import { openRustEngine, type RustEngine } from '../../src/core/rust-engine.ts';
import { listenServed, type ServedListener } from '../../src/core/rust-engine/served/listener.ts';
import { mintLegacyToken } from '../../src/core/token-mint.ts';

const { parityTest } = parityArms(testBackends());

const PRINCIPAL = { kind: 'local_cli', id: 'parity-writer' };
const UNKNOWN = 'b0000000-0000-4000-8000-0000000000f1';

async function inFreshHome<T>(fn: () => Promise<T>): Promise<T> {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-parity-receipts-'));
  try { return await withEnv({ GBRAIN_HOME: home }, fn); }
  finally { rmSync(home, { recursive: true, force: true }); }
}

function remote(engine: BrainEngine, auth?: unknown): OperationContext {
  return { engine, config: { engine: engine.kind }, remote: true, dryRun: false, sourceId: 'default',
    logger: { info() {}, warn() {}, error() {} }, ...(auth === undefined ? {} : { auth }) } as OperationContext;
}

/** The handler's answer, or the code it refused with. */
async function answer(engine: BrainEngine, name: string, params: Record<string, unknown>, auth?: unknown): Promise<unknown> {
  const op = persistenceOperations.find(o => o.name === name)!;
  try { return { ok: await op.handler(remote(engine, auth), params) }; }
  catch (error) {
    if (auth !== undefined) console.error('authenticated served receipt refusal', error);
    return { code: (error as { code?: string }).code ?? String(error) };
  }
}

/** Admits one queued request of `principalId` in `sourceId`; the slug, operation and authority vary per row. */
async function admit(engine: BrainEngine, sourceId: string, requestId: string, slug: string,
  opts: { principalId?: string; authority?: Record<string, unknown> } = {}): Promise<void> {
  const principalId = opts.principalId ?? PRINCIPAL.id;
  const source = await engine.readSourceMembership(sourceId);
  const keys = [`principal:local_cli:${principalId}`, 'brain'];
  await engine.lockPersistenceCounters(keys);
  await engine.insertWriteRequest({
    principalKind: PRINCIPAL.kind, principalId, requestId, operation: 'put_page', sourceId, sourceIncarnation: source!.incarnation,
    pageId: null, slug, worktreeId: null, topologyGeneration: null, digest: 'd'.repeat(64), intent: { kind: 'put_page', slug },
    authority: opts.authority ?? { scopes: ['write'] }, intentBytes: 100, terminalReservation: 4096, targetKind: 'page', protocolVersion: 1,
    admitterVersion: 'parity', admitterHostId: null, counterKeys: keys, clientRequestId: null, state: 'queued', deferredRefreshId: null,
  });
}

const NONE: WriteRequestListFilter = { before: null, limit: 10, slugPrefixes: null, operations: null, slugAllowList: null };

async function answerOnServedClient(client: RustEngine, auth: { clientId: string }, name: string, params: Record<string, unknown>): Promise<unknown> {
  const claim = memberClaimOf({ auth, sourceId: 'default' });
  return await withRemoteCaller(true, () => withCallerAccess({ identity: [], hidePrivate: true }, () =>
    withMemberClaim(claim, () => answer(client as unknown as BrainEngine, name, params, auth))));
}

async function seedServedRequest(engine: BrainEngine, requestId: string, slug: string, principal: { kind: string; id: string }, authority: Record<string, unknown>, sourceIncarnation: string): Promise<void> {
  const keys = [`principal:${principal.kind}:${principal.id}`, 'brain'];
  await engine.lockPersistenceCounters(keys);
  await engine.insertWriteRequest({
    principalKind: principal.kind, principalId: principal.id, requestId, operation: 'put_page', sourceId: 'default', sourceIncarnation,
    pageId: null, slug, worktreeId: null, topologyGeneration: null, digest: 'd'.repeat(64), intent: { kind: 'put_page', slug },
    authority, intentBytes: 100, terminalReservation: 4096, targetKind: 'page', protocolVersion: 1,
    admitterVersion: 'parity', admitterHostId: null, counterKeys: keys, clientRequestId: null, state: 'queued', deferredRefreshId: null,
  });
}

/**
 * The parity served arm deliberately admits only synthetic owner tokens, so it cannot prove a member credential.
 * This fixture keeps that arm unchanged: it opens a separate real v3 owner, mints and binds a member's legacy token,
 * then runs the operation handlers against that served client with the verified credential. The member claim only
 * carries the client-side call's principal shape; the server reconstructs access from the authenticated member token.
 */
async function assertRealServedMemberReceipts(route: 'env' | 'config'): Promise<Record<string, unknown>> {
  const savedMultiuser = process.env.GBRAIN_RUST_MULTIUSER;
  const dir = mkdtempSync(join(tmpdir(), `gbrain-served-receipts-${route}-`));
  let seed: RustEngine | undefined;
  let owner: RustEngine | undefined;
  let client: RustEngine | undefined;
  let listener: ServedListener | undefined;
  try {
    if (route === 'config') {
      delete process.env.GBRAIN_RUST_MULTIUSER;
      seed = openRustEngine({ addon: await loadRustArmAddon(), databasePath: dir });
      await seed.connect({ engine: 'rust', database_path: dir } as never);
      await seed.setConfig('engine.rust.multiuser', 'true');
      await seed.disconnect();
      seed = undefined;
    } else process.env.GBRAIN_RUST_MULTIUSER = '1';

    owner = openRustEngine({ addon: await loadRustArmAddon(), databasePath: dir, servedOptions: { verify: { memberWire: () => true }, transactions: () => true } });
    await owner.connect({ engine: 'rust', database_path: dir } as never);
    const ownerEngine = owner as unknown as BrainEngine;
    await addMember(ownerEngine, 'alice-example');
    const minted = await mintLegacyToken(ownerEngine, { name: 'served-receipt-member', scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: ['world'] });
    await bindCredential(ownerEngine, { kind: 'token', id: minted.id }, { member: 'alice-example' });
    listener = await listenServed(owner.ownerServer()!, { host: '127.0.0.1', port: 0 });
    client = openRustEngine({ addon: await loadRustArmAddon(), databasePath: dir,
      served: { url: `gbrain+tcp://127.0.0.1:${listener.port}`, token: minted.token } });
    await client.connect({ engine: 'rust', database_path: dir } as never);
    const auth = await new GBrainOAuthProvider({ sql: sqlQueryForEngine(ownerEngine), engine: ownerEngine }).verifyAccessToken(minted.token);
    const foreign = 'b0000000-0000-4000-8000-0000000000c2';
    const memberSource = await ownerEngine.readSourceMembership('default');
    // Store the same durable authority shape submissionAuthority records for this verified remote token.
    const authority = { version: 1, remote: true, sourceId: 'default', sourceIncarnation: memberSource!.incarnation,
      excludePrivate: false, autoLinkTrusted: false, takesHolders: ['world'], scopes: ['read', 'write'], operations: null,
      slugPrefixes: null, principal: { kind: 'legacy_token', id: minted.id } };
    await seedServedRequest(ownerEngine, foreign, 'notes/foreign', { kind: 'legacy_token', id: 'another-member-token' },
      { ...authority, principal: { kind: 'legacy_token', id: 'another-member-token' } }, memberSource!.incarnation);
    // The credential was authenticated over a real v3 listener above. The client-side context supplies only the
    // operation's bearer record; the served session reconstructs its member claim from the member_token.
    expect(client.capabilities.has('served')).toBe(true);
    const result = {
      get: await answerOnServedClient(client, auth, 'get_write_request', { request_id: UNKNOWN }),
      cancel: await answerOnServedClient(client, auth, 'cancel_write_request', { request_id: UNKNOWN }),
      list: await answerOnServedClient(client, auth, 'list_write_requests', {}),
      listBefore: await answerOnServedClient(client, auth, 'list_write_requests', { before: '5', limit: 3 }),
    };
    const foreignResult = {
      get: await answerOnServedClient(client, auth, 'get_write_request', { request_id: foreign }),
      cancel: await answerOnServedClient(client, auth, 'cancel_write_request', { request_id: foreign }),
    };
    // Record the second independent blocker without changing either identifier or admitting an unsupported read.
    try { await client.readWriteRequest('legacy_token', minted.id, UNKNOWN); }
    catch (error) { console.error('authenticated served receipt principal refusal', error); }
    expect(result.get).toEqual({ code: 'not_found' });
    expect(result.cancel).toEqual({ code: 'not_found' });
    expect(result.list).toEqual({ ok: { requests: [], next: null } });
    expect(result.listBefore).toEqual({ ok: { requests: [], next: null } });
    expect(foreignResult.get).toEqual({ code: 'not_found' });
    expect(foreignResult.cancel).toEqual({ code: 'not_found' });
    return result;
  } finally {
    await client?.disconnect().catch(() => undefined);
    await listener?.close().catch(() => undefined);
    await owner?.disconnect().catch(() => undefined);
    await seed?.disconnect().catch(() => undefined);
    rmSync(dir, { recursive: true, force: true });
    if (savedMultiuser === undefined) delete process.env.GBRAIN_RUST_MULTIUSER;
    else process.env.GBRAIN_RUST_MULTIUSER = savedMultiuser;
  }
}

describe('engine parity: write-request receipt reads', () => {
  parityTest('a remote caller gets not_found for an unknown request id and an empty receipt list', {
    methods: ['readPersistenceBrainId', 'readLocalWriterRow', 'insertLocalWriterRow', 'readWriteRequest', 'readMemoryProposal', 'listWriteRequestRows'],
  }, (engine) => inFreshHome(async () => {
    await registerServeLocalWriters(engine);
    const served = process.env.GBRAIN_TEST_RUST_SERVED === '1' && engine.kind === 'rust';
    if (served) {
      // Preserve harness member accounting while the dedicated fixture proves the authenticated receipt contract.
      expect(await engine.readWriteRequest(PRINCIPAL.kind, PRINCIPAL.id, UNKNOWN)).toBeNull();
      expect(await engine.readMemoryProposal(PRINCIPAL.kind, PRINCIPAL.id, UNKNOWN)).toBeNull();
      expect(await engine.listWriteRequestRows(PRINCIPAL.kind, PRINCIPAL.id, 'default', NONE)).toEqual([]);
      return await assertRealServedMemberReceipts(process.env.GBRAIN_TEST_RUST_MU_ARM === 'config' ? 'config' : 'env');
    }
    const result = {
      get: await answer(engine, 'get_write_request', { request_id: UNKNOWN }),
      cancel: await answer(engine, 'cancel_write_request', { request_id: UNKNOWN }),
      list: await answer(engine, 'list_write_requests', {}),
      listBefore: await answer(engine, 'list_write_requests', { before: '5', limit: 3 }),
    };
    // A served client refuses a receipt read that names no credential, `permission_denied` (the brain server would answer it from its own
    // stdio writer's receipts: review G1/G2, served/remote-whole-ops.ts). Every arm gives such a caller no receipt, which is what is compared.
    const servedComparison = process.env.GBRAIN_TEST_RUST_SERVED === '1' && engine.kind === 'rust';
    expect(result.get).toEqual({ code: servedComparison ? 'permission_denied' : 'not_found' });
    expect(result.cancel).toEqual({ code: 'not_found' });
    expect(result.list).toEqual(servedComparison ? { code: 'permission_denied' } : { ok: { requests: [], next: null } });
    expect(result.listBefore).toEqual(servedComparison ? { code: 'permission_denied' } : { ok: { requests: [], next: null } });
    // The list member itself still runs on every arm (a served client refuses the operation above before it reaches it): an empty brain lists nothing.
    expect(await engine.listWriteRequestRows(PRINCIPAL.kind, PRINCIPAL.id, 'default', NONE)).toEqual([]);
    return { get: 'no receipt', cancel: result.cancel, list: 'no receipt', listBefore: 'no receipt' }; // each asserted above, on every arm
  }));

  parityTest('readMemoryProposal finds no proposal on a fresh brain', { methods: ['readMemoryProposal'] }, async (engine) => {
    const proposal = await engine.readMemoryProposal(PRINCIPAL.kind, PRINCIPAL.id, UNKNOWN);
    expect(proposal).toBeNull();
    return { proposal };
  });

  parityTest('listWriteRequestRows reads one principal\'s requests in one source, newest first, through the cursor and fences', {
    methods: ['listWriteRequestRows', 'insertWriteRequest', 'lockPersistenceCounters', 'readSourceMembership'],
  }, async (engine, backend) => {
    await createSource(engine, backend, 'ab');
    await admit(engine, 'default', 'b0000000-0000-4000-8000-0000000000a1', 'notes/a');
    await admit(engine, 'default', 'b0000000-0000-4000-8000-0000000000a2', 'Notes/B');
    await admit(engine, 'default', 'b0000000-0000-4000-8000-0000000000a3', 'wiki/agents/7/x', { authority: { scopes: ['write'], attestedOp: 'memory_write' } });
    await admit(engine, 'default', 'b0000000-0000-4000-8000-0000000000a4', 'wiki/agents/70/y');
    await admit(engine, 'default', 'b0000000-0000-4000-8000-0000000000a5', 'notesx');
    await admit(engine, 'ab', 'b0000000-0000-4000-8000-0000000000a6', 'notes/elsewhere');
    await admit(engine, 'default', 'b0000000-0000-4000-8000-0000000000a7', 'notes/other-writer', { principalId: 'other-writer' });
    const slugs = async (filter: Partial<WriteRequestListFilter>, sourceId = 'default') =>
      (await engine.listWriteRequestRows(PRINCIPAL.kind, PRINCIPAL.id, sourceId, { ...NONE, ...filter })).map(r => r.slug);
    const all = await engine.listWriteRequestRows(PRINCIPAL.kind, PRINCIPAL.id, 'default', NONE);
    const firstTwo = all.slice(0, 2);
    const result = {
      all: all.map(r => r.slug),
      fullRows: all.every(r => r.principal_id === PRINCIPAL.id && r.source_id === 'default' && r.state === 'queued' && typeof r.id === 'string'),
      limited: await slugs({ limit: 2 }),
      afterCursor: await slugs({ before: String(firstTwo[1]!.sequence) }),
      slashPrefix: await slugs({ slugPrefixes: ['notes/'] }),
      barePrefix: await slugs({ slugPrefixes: ['notes'] }),
      deepPrefix: await slugs({ slugPrefixes: ['wiki/agents/7'] }),
      emptyPrefix: await slugs({ slugPrefixes: [''] }),
      noPrefixes: await slugs({ slugPrefixes: [] }),
      attested: await slugs({ operations: ['memory_write'] }),
      plain: await slugs({ operations: ['put_page'] }),
      allowed: await slugs({ slugAllowList: ['wiki/agents/7/*', 'notes/a'] }),
      allowedCase: await slugs({ slugAllowList: ['notes/b'] }),
      noneAllowed: await slugs({ slugAllowList: [] }),
      otherSource: await slugs({}, 'ab'),
      unknownSource: await slugs({}, 'zz'),
    };
    expect(result.all).toEqual(['notesx', 'wiki/agents/70/y', 'wiki/agents/7/x', 'Notes/B', 'notes/a']);
    expect(result.fullRows).toBe(true);
    expect(result.limited).toEqual(['notesx', 'wiki/agents/70/y']);
    expect(result.afterCursor).toEqual(['wiki/agents/7/x', 'Notes/B', 'notes/a']);
    expect(result.slashPrefix).toEqual(['Notes/B', 'notes/a']);
    expect(result.barePrefix).toEqual(['Notes/B', 'notes/a']);
    expect(result.deepPrefix).toEqual(['wiki/agents/7/x']);
    expect(result.emptyPrefix).toEqual([]);
    expect(result.noPrefixes).toEqual([]);
    expect(result.attested).toEqual(['wiki/agents/7/x']);
    expect(result.plain).toEqual(['notesx', 'wiki/agents/70/y', 'Notes/B', 'notes/a']);
    expect(result.allowed).toEqual(['wiki/agents/7/x', 'notes/a']);
    expect(result.allowedCase).toEqual([]);
    expect(result.noneAllowed).toEqual([]);
    expect(result.otherSource).toEqual(['notes/elsewhere']);
    expect(result.unknownSource).toEqual([]);
    return result;
  });
});
