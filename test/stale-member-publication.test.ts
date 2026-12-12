/**
 * A queued remote write is published under the member its credential is bound to at publication, not the member
 * its caller snapshot named at admission.
 *
 * Admission stores the member the caller snapshot named, or the credential's binding when the caller names none
 * (`admissionMember`). Every authorization, publication included, re-reads the credential's
 * stored binding (access_tokens.member_id, oauth_clients.member_id) inside the publication transaction and refuses
 * the request with `permission_denied` when the binding changed since admission: a rebind to another member (legacy
 * token and OAuth client) or an unbind (a rebind to nobody). An unbind needs its own case: the target page here is
 * unrestricted, so page visibility alone would admit a write from nobody. The receipt read of the same request is
 * refused too. Each test runs on PGLite and on Postgres.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { submissionAuthority, ownRequestAccessible, authorizeWrite, authorizeStoredRequest } from '../src/core/persistence/authority.ts';
import { authorizeFactsBackstop } from '../src/core/persistence/effect-facts.ts';
import type { FactsBackstopCtx } from '../src/core/facts/backstop.ts';
import { prepareManagedFactsSession, publishManagedFacts } from '../src/core/persistence/facts-maintenance.ts';
import { admitWrite, admitWriteGroupInTransaction, claimNextWrite, getWriteRequestById } from '../src/core/persistence/journal.ts';
import { preparePageMutation } from '../src/core/persistence/page-prepare.ts';
import { publishMutation } from '../src/core/persistence/coordinator.ts';
import { cancelWriteRequest } from '../src/core/persistence/control.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { operations } from '../src/core/operations.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { localHostId } from '../src/core/persistence/identity.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { testBackends, type TestBackend } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const config = { engine: 'pglite' as const, embedding_disabled: true };
const logger = { info() {}, warn() {}, error() {} };
let engine: BrainEngine;
let pgliteEngine: PGLiteEngine;

beforeAll(async () => {
  pgliteEngine = new PGLiteEngine();
  await pgliteEngine.connect({});
  await pgliteEngine.initSchema();
}, 180_000);

afterAll(async () => {
  await pgliteEngine?.disconnect();
});

/**
 * Per-test fixture: a scratch GBRAIN_HOME, fresh per-test data (resetPgliteState
 * on the shared PGLite engine; each PostgreSQL test gets its own isolated
 * database from `isolatedPersistencePostgres`), and a clean visibility cache.
 */
async function fixture(kind: TestBackend, run: () => Promise<void>): Promise<void> {
  __resetPrivateVisibilityCacheForTests();
  const home = mkdtempSync(join(tmpdir(), 'gbrain-write-authority-'));
  try {
    await withEnv({ GBRAIN_HOME: home }, async () => {
      if (kind === 'postgres') {
        const isolated = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
        engine = isolated.engine;
        try { await run(); } finally { await isolated.close(); }
      } else {
        engine = pgliteEngine;
        await resetPgliteState(pgliteEngine);
        await run();
      }
    });
  } finally { rmSync(home, { force: true, recursive: true }); }
}

async function sourceIncarnation(): Promise<string> {
  const [source] = await engine.executeRaw<{ incarnation: string }>("SELECT incarnation FROM sources WHERE id='default'");
  return source.incarnation;
}

type Auth = {
  token: string;
  principal: { kind: 'legacy_token'; id: string };
  member: { id: string; groups: string[] };
  scopes: string[];
  sourceId: string;
  allowedSources: string[];
};

async function memberAuth(id: string, groups: string[] = []): Promise<Auth> {
  const minted = await mintLegacyToken(engine, { name: `revoke-${id}-${randomUUID().slice(0, 8)}`, scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: id });
  return { token: minted.token, principal: { kind: 'legacy_token', id: minted.id }, member: { id, groups }, scopes: ['read', 'write'], sourceId: 'default', allowedSources: ['default'] };
}

function remoteCtx(auth: Auth): OperationContext {
  return { engine, config, dryRun: false, remote: true, transport: 'http', sourceId: 'default', logger, auth, takesHoldersAllowList: ['world'] } as unknown as OperationContext;
}

async function admitPending(operation: string, slug: string, intent: Record<string, unknown>, auth: Auth) {
  const incarnation = await sourceIncarnation();
  const ctx = remoteCtx(auth);
  const authority = await submissionAuthority(ctx, operation, 'default', incarnation, slug);
  const snapshot = await engine.readPageSnapshot(slug, { sourceId: 'default', includeDeleted: true });
  await admitWrite(engine, { principal: authority.principal, authority, operation, sourceId: 'default',
    sourceIncarnation: incarnation, slug, pageId: snapshot?.page.id ?? null, requestId: randomUUID(), callerIntent: intent, intent });
  const row = (await claimNextWrite(engine, localHostId()))!;
  expect(row.slug).toBe(slug);
  return { ctx, row, prepared: await preparePageMutation(engine, row, config) };
}

for (const kind of testBackends()) {
  // A rebind between admission and locked publication.
  test(`a credential rebound between admission and locked publication must refuse the queued request (${kind})`, async () => fixture(kind, async () => {
    const ALICE = 'alice-example';
    const BOB = 'bob-example';
    const TARGET = 'notes/a-shared-target';
    await addMember(engine, ALICE);
    await addMember(engine, BOB);
    const auth = await memberAuth(ALICE);
    await engine.putPage(TARGET, {
      type: 'note', title: 'A shared target', timeline: '',
      compiled_truth: 'A substantive shared body both admitted members may read. '.repeat(3),
      frontmatter: { readable_by: [ALICE, BOB] },
    }, { sourceId: 'default' });
    const revision = (await engine.readPageSnapshot(TARGET, { sourceId: 'default' }))!.revision;

    // Admission under ALICE's live binding: the member check passes and the
    // request is stored pending with that authority.
    const content = `---\ntype: note\ntitle: A shared target\nreadable_by: [${ALICE}, ${BOB}]\n---\n\nA substantive shared body both admitted members may read, replaced by this queued write.`;
    const { ctx, row, prepared } = await admitPending('put_page', TARGET, { content, expected_revision: revision }, auth);

    // The rebind that makes the queued request's snapshot stale.
    await bindCredential(engine, { kind: 'token', id: auth.principal.id }, { member: BOB });

    // Control: receipt reads of the same stale snapshot are refused (the guard exists).
    expect(await ownRequestAccessible(ctx, row as never)).toBe(false);

    const published = await publishMutation(engine, row, prepared);
    const landed = (await engine.readPageSnapshot(TARGET, { sourceId: 'default' }))!.page.compiled_truth;
    const failedRow = (await getWriteRequestById(engine, row.id))!;
    // Locked publication refuses the request its authority was stored under
    // ALICE's binding, exactly as its receipt read is refused.
    expect({ state: published.state, errorCode: failedRow.error_code, queuedContentLanded: landed.includes('replaced by this queued write') })
      .toEqual({ state: 'failed', errorCode: 'permission_denied', queuedContentLanded: false });
  }), 180_000);

  // A request queued before admission recorded its member (an upgrade with writes still pending): publication cannot
  // tell whether the credential moved since, so it refuses the request, and the caller can still read that refusal.
  test(`a request queued before admission recorded its member is refused at publication and its caller sees the refusal (${kind})`, async () => fixture(kind, async () => {
    const ALICE = 'alice-example';
    const TARGET = 'notes/a-pre-upgrade-target';
    await addMember(engine, ALICE);
    const auth = await memberAuth(ALICE);
    const content = '---\ntype: note\ntitle: A pre-upgrade target\n---\n\nA body queued before the upgrade recorded its member.';
    const { ctx, row, prepared } = await admitPending('put_page', TARGET, { content }, auth);
    await engine.executeRaw("UPDATE persistence_requests SET authority = authority - 'admissionMember' WHERE id = $1::uuid", [row.id]);
    const queued = (await getWriteRequestById(engine, row.id))!;
    expect('admissionMember' in queued.authority).toBe(false);
    const published = await publishMutation(engine, queued, prepared);
    const failedRow = (await getWriteRequestById(engine, row.id))!;
    const landed = await engine.readPageSnapshot(TARGET, { sourceId: 'default' });
    expect({ state: published.state, errorCode: failedRow.error_code, landed: landed !== null, callerSeesRefusal: await ownRequestAccessible(ctx, failedRow as never) })
      .toEqual({ state: 'failed', errorCode: 'permission_denied', landed: false, callerSeesRefusal: true });
  }), 180_000);

  // Cancelling is not publishing: a request still queued at the upgrade records no member, and its caller can still
  // cancel it with the unchanged credential, which releases its reservation instead of leaving it queued.
  test(`a request queued before admission recorded its member can still be cancelled by its caller (${kind})`, async () => fixture(kind, async () => {
    const ALICE = 'alice-example';
    const TARGET = 'notes/a-pre-upgrade-cancel';
    await addMember(engine, ALICE);
    const auth = await memberAuth(ALICE);
    const incarnation = await sourceIncarnation();
    const authority = await submissionAuthority(remoteCtx(auth), 'put_page', 'default', incarnation, TARGET);
    const requestId = randomUUID();
    const content = '---\ntype: note\ntitle: A pre-upgrade cancel\n---\n\nA body queued before the upgrade recorded its member.';
    const admitted = await admitWrite(engine, { principal: authority.principal, authority, operation: 'put_page', sourceId: 'default',
      sourceIncarnation: incarnation, slug: TARGET, pageId: null, requestId, callerIntent: { content }, intent: { content } });
    await engine.executeRaw("UPDATE persistence_requests SET authority = authority - 'admissionMember' WHERE id = $1::uuid", [admitted.id]);
    const queued = (await getWriteRequestById(engine, admitted.id))!;
    expect({ state: queued.state, recordsMember: 'admissionMember' in queued.authority }).toEqual({ state: 'queued', recordsMember: false });
    const cancelled = await cancelWriteRequest(engine, authority.principal, requestId);
    const landed = await engine.readPageSnapshot(TARGET, { sourceId: 'default' });
    expect({ state: cancelled?.state, landed: landed !== null }).toEqual({ state: 'cancelled', landed: false });
  }), 180_000);

  // A write that committed before admission recorded its member keeps its after-commit work: the facts backstop and
  // the maintenance that re-authorizes under the committed request's authority still pass while its credential is
  // unchanged. A request still queued at the upgrade (the test above) and a replay of the stored request are refused.
  test(`a write committed before admission recorded its member keeps its after-commit authorization (${kind})`, async () => fixture(kind, async () => {
    const ALICE = 'alice-committed-example';
    const TARGET = 'notes/a-pre-upgrade-committed';
    await addMember(engine, ALICE);
    const auth = await memberAuth(ALICE);
    const content = '---\ntype: note\ntitle: A pre-upgrade committed write\n---\n\nA body that committed before the upgrade recorded its member.';
    const { ctx, row, prepared } = await admitPending('put_page', TARGET, { content }, auth);
    expect((await publishMutation(engine, row, prepared)).state).toBe('committed');
    await engine.executeRaw("UPDATE persistence_requests SET authority = authority - 'admissionMember' WHERE id = $1::uuid", [row.id]);
    const committed = (await getWriteRequestById(engine, row.id))!;
    expect({ state: committed.state, recordsMember: 'admissionMember' in committed.authority }).toEqual({ state: 'committed', recordsMember: false });
    const outcome = async (run: () => Promise<void>) => { try { await run(); return 'allowed'; } catch (error) { return (error as { code?: string }).code ?? String(error); } };
    expect({
      factsBackstop: await outcome(() => authorizeFactsBackstop(engine, committed)),
      maintenance: await outcome(() => authorizeWrite(engine as never, committed.authority, 'submit_job', committed.slug)),
      replay: await outcome(async () => { await submissionAuthority({ ...ctx, replayAuthority: committed.authority }, 'put_page', committed.source_id, committed.source_incarnation, TARGET); }),
    }).toEqual({ factsBackstop: 'allowed', maintenance: 'allowed', replay: 'permission_denied' });
  }), 180_000);

  // The facts a pre-upgrade committed write extracts are admitted and published under that write's authority: the
  // extraction carries the credential's current binding forward, so it is not refused for the member the old
  // request never recorded.
  test(`a write committed before admission recorded its member still extracts and publishes its facts (${kind})`, async () => fixture(kind, async () => {
    const ALICE = 'alice-facts-example';
    const TARGET = 'notes/a-pre-upgrade-facts';
    const CLAIM = 'The pre-upgrade example ships its roadmap weekly.';
    await addMember(engine, ALICE);
    const auth = await memberAuth(ALICE);
    const content = '---\ntype: note\ntitle: A pre-upgrade facts source\n---\n\nThe pre-upgrade example ships its roadmap weekly.';
    const { ctx, row, prepared } = await admitPending('put_page', TARGET, { content }, auth);
    expect((await publishMutation(engine, row, prepared)).state).toBe('committed');
    await engine.executeRaw("UPDATE persistence_requests SET authority = authority - 'admissionMember' WHERE id = $1::uuid", [row.id]);
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    const snapshot = (await engine.readPageSnapshot(TARGET, { sourceId: 'default' }))!;
    const backstop: FactsBackstopCtx = { engine, sourceId: 'default', source: 'mcp:put_page', sessionId: null, persistenceRequestId: row.id, operationContext: ctx };
    const session = (await prepareManagedFactsSession(backstop, { turnText: snapshot.page.compiled_truth, pageSlug: TARGET }))!;
    const published = await publishManagedFacts(engine, session, backstop, [{ fact: CLAIM, kind: 'fact', source: 'mcp:put_page',
      entity_slug: TARGET, confidence: 0.9, notability: 'high', embedding: null }], 'private', TARGET).then(() => 'published', error => (error as { code?: string }).code ?? String(error));
    const facts = await engine.executeRaw<{ fact: string }>('SELECT fact FROM facts WHERE fact = $1', [CLAIM]);
    expect({ published, facts: facts.length }).toEqual({ published: 'published', facts: 1 });
  }), 180_000);

  // Pins for each path that publishes a stored write: a token write that records no member must be refused on every one,
  // so a path that stops passing `pending` to authorizeWrite fails here (test/stored-member-pending-ratchet.test.ts
  // keeps new callers from skipping the flag).
  test(`every path that publishes a stored write refuses one that records no member (${kind})`, async () => fixture(kind, async () => {
    const ALICE = 'alice-pins-example';
    const TARGET = 'notes/a-pre-upgrade-pins';
    await addMember(engine, ALICE);
    const auth = await memberAuth(ALICE);
    const content = '---\ntype: note\ntitle: A pre-upgrade pin target\n---\n\nA body queued before the upgrade recorded its member.';
    const { ctx, row } = await admitPending('put_page', TARGET, { content }, auth);
    await engine.executeRaw("UPDATE persistence_requests SET authority = authority - 'admissionMember' WHERE id = $1::uuid", [row.id]);
    const queued = (await getWriteRequestById(engine, row.id))!;
    expect({ state: queued.state, recordsMember: 'admissionMember' in queued.authority }).toEqual({ state: 'running', recordsMember: false });
    const memberless = queued.authority;
    const admission = () => ({ principal: memberless.principal, authority: memberless, operation: 'put_page', sourceId: 'default',
      sourceIncarnation: queued.source_incarnation, slug: TARGET, pageId: null, requestId: randomUUID(), callerIntent: { content }, intent: { content } });
    const outcome = async (run: () => Promise<unknown>) => { try { await run(); return 'allowed'; } catch (error) { return (error as { code?: string }).code ?? String(error); } };
    expect({
      storedRequest: await outcome(() => authorizeStoredRequest(engine as never, queued)),
      replay: await outcome(() => submissionAuthority({ ...ctx, replayAuthority: memberless }, 'put_page', 'default', queued.source_incarnation, TARGET)),
      journalAdmission: await outcome(() => admitWrite(engine, admission() as never)),
      journalGroupAdmission: await outcome(() => engine.transaction(tx => admitWriteGroupInTransaction(tx, [admission() as never]))),
    }).toEqual({ storedRequest: 'permission_denied', replay: 'permission_denied', journalAdmission: 'permission_denied', journalGroupAdmission: 'permission_denied' });
  }), 180_000);

  // A write queued by current code records its member, so the fail-closed check above never refuses it: a put_page
  // queued behind another claim (wait_ms=0, write_pending) publishes when its caller replays it, and so does a
  // concurrent replay of the same request_id. Both principal kinds: a member-bound token and an unbound OAuth client.
  test(`a write queued now with wait_ms=0 records its member and publishes on replay, concurrent replay included (${kind})`, async () => fixture(kind, async () => {
    const ALICE = 'alice-queued-example';
    await addMember(engine, ALICE);
    const tokenAuth = await memberAuth(ALICE);
    await engine.executeRaw(`INSERT INTO oauth_clients (client_id, client_secret_hash, client_name, redirect_uris, grant_types, scope, token_endpoint_auth_method, client_id_issued_at, source_id, federated_read)
      VALUES ('queued-client', 'x', 'queued-client', '{}', '{client_credentials}', 'read write', 'client_secret_post', 0, 'default', '{default}')`);
    const clientAuth = { token: 'tok-queued', clientId: 'queued-client', principal: { kind: 'oauth_client', id: 'queued-client' }, scopes: ['read', 'write'], sourceId: 'default', allowedSources: ['default'] };
    const putPage = operations.find(o => o.name === 'put_page')!;
    const content = (title: string) => `---\ntype: note\ntitle: ${title}\n---\n\nA body queued behind another claim and published on replay.`;
    const results: Record<string, unknown> = {};
    try {
      for (const [name, auth, expected] of [['token', tokenAuth, ALICE], ['oauth', clientAuth, null]] as const) {
        const ctx = remoteCtx(auth as never);
        // put_page starts this process's persistence consumer, which claims and publishes queued rows in the background.
        // Stop it before the blocker is admitted, so the blocker claimed next is this test's own claim (on Postgres the
        // consumer left by the previous pass could otherwise take it first, and claimNextWrite would find nothing).
        await disposePersistenceConsumer(engine);
        // Another claim holds the head of the queue, so a wait_ms=0 put_page is accepted and left queued.
        const { row: blocker } = await admitPending('put_page', `notes/blocker-${name}`, { content: content('Blocker') }, tokenAuth);
        const slug = `notes/queued-now-${name}`;
        const requestId = randomUUID();
        const pending = await putPage.handler(ctx, { slug, content: content(slug), request_id: requestId, wait_ms: 0 }).then(() => 'committed', (e: { code?: string }) => e.code);
        const [stored] = await engine.executeRaw<{ authority: Record<string, unknown> }>("SELECT authority FROM persistence_requests WHERE slug = $1 AND state = 'queued'", [slug]);
        await engine.executeRaw("UPDATE persistence_requests SET state='cancelled', completed_at=now() WHERE id=$1::uuid", [blocker.id]);
        const replays = await Promise.all([1, 2].map(() => putPage.handler(ctx, { slug, content: content(slug), request_id: requestId }).then(() => 'committed', (e: { code?: string }) => e.code)));
        const landed = await engine.readPageSnapshot(slug, { sourceId: 'default' });
        results[name] = { pending, recordedMember: stored?.authority.admissionMember, replays, landed: landed !== null };
        expect(results[name]).toEqual({ pending: 'write_pending', recordedMember: expected, replays: ['committed', 'committed'], landed: true });
      }
    } finally { await disposePersistenceConsumer(engine); }
  }), 180_000);

  // The same rebind for an OAuth client credential (the second principal kind): publication refuses it exactly as a
  // token's.
  test(`an OAuth client rebound between admission and locked publication must refuse the queued request (${kind})`, async () => fixture(kind, async () => {
    const ALICE = 'alice-oauth-example';
    const BOB = 'bob-oauth-example';
    const TARGET = 'notes/a2-shared-target';
    await addMember(engine, ALICE);
    await addMember(engine, BOB);
    const CLIENT = `a2-client-${kind}`;
    await engine.executeRaw(`INSERT INTO oauth_clients (client_id, client_secret_hash, client_name, redirect_uris, grant_types, scope, token_endpoint_auth_method,
      client_id_issued_at, source_id) VALUES ($1, 'x', $1, '{}', '{client_credentials}', 'read write', 'client_secret_post', 0, 'default')`, [CLIENT]);
    await bindCredential(engine, { kind: 'client', id: CLIENT }, { member: ALICE });
    const auth = {
      token: '', clientId: CLIENT, clientName: CLIENT, principal: { kind: 'oauth_client', id: CLIENT }, scopes: ['read', 'write'],
      member: { id: ALICE, groups: [] }, sourceId: 'default', allowedSources: ['default'],
    } as unknown as Auth;
    await engine.putPage(TARGET, {
      type: 'note', title: 'A2 shared target', timeline: '',
      compiled_truth: 'A substantive shared body both admitted members may read. '.repeat(3),
      frontmatter: { readable_by: [ALICE, BOB] },
    }, { sourceId: 'default' });
    const revision = (await engine.readPageSnapshot(TARGET, { sourceId: 'default' }))!.revision;
    const content = `---\ntype: note\ntitle: A2 shared target\nreadable_by: [${ALICE}, ${BOB}]\n---\n\nA substantive shared body both admitted members may read, replaced by this queued write.`;
    const { row, prepared } = await admitPending('put_page', TARGET, { content, expected_revision: revision }, auth);
    // The rebind that makes the queued request's snapshot stale.
    await bindCredential(engine, { kind: 'client', id: CLIENT }, { member: BOB });
    const published = await publishMutation(engine, row, prepared);
    const landed = (await engine.readPageSnapshot(TARGET, { sourceId: 'default' }))!.page.compiled_truth;
    const failedRow = (await getWriteRequestById(engine, row.id))!;
    expect({ state: published.state, errorCode: failedRow.error_code, queuedContentLanded: landed.includes('replaced by this queued write') })
      .toEqual({ state: 'failed', errorCode: 'permission_denied', queuedContentLanded: false });
  }), 180_000);

  // An unbind between admission and locked publication: a credential whose binding becomes null reads as nobody, and
  // page visibility alone would admit nobody's write to an unrestricted page, so the stored member check refuses it
  // exactly as it refuses a rebind.
  test(`a credential unbound between admission and locked publication must refuse the queued request (${kind})`, async () => fixture(kind, async () => {
    const ALICE = 'alice-unbind-example';
    const TARGET = 'notes/a3-open-target';
    await addMember(engine, ALICE);
    const auth = await memberAuth(ALICE);
    await engine.putPage(TARGET, {
      type: 'note', title: 'A3 open target', timeline: '',
      compiled_truth: 'An unrestricted body any connection may edit. '.repeat(3),
      frontmatter: {},
    }, { sourceId: 'default' });
    const revision = (await engine.readPageSnapshot(TARGET, { sourceId: 'default' }))!.revision;
    const content = `---\ntype: note\ntitle: A3 open target\n---\n\nAn unrestricted body any connection may edit, replaced by this queued write.`;
    const { ctx, row, prepared } = await admitPending('put_page', TARGET, { content, expected_revision: revision }, auth);
    // The unbind: the credential now names nobody. Page visibility alone would
    // admit this write (the page is unrestricted), so the stored member check
    // is the only refusal left; it must treat an unbind as a rebind to nobody.
    await bindCredential(engine, { kind: 'token', id: auth.principal.id }, { member: null });
    expect(await ownRequestAccessible(ctx, row as never)).toBe(false);
    const published = await publishMutation(engine, row, prepared);
    const landed = (await engine.readPageSnapshot(TARGET, { sourceId: 'default' }))!.page.compiled_truth;
    const failedRow = (await getWriteRequestById(engine, row.id))!;
    expect({ state: published.state, errorCode: failedRow.error_code, queuedContentLanded: landed.includes('replaced by this queued write') })
      .toEqual({ state: 'failed', errorCode: 'permission_denied', queuedContentLanded: false });
  }), 180_000);

  // The reverse: a request admitted from an unbound credential claims no member (a null claim), and a bind before
  // publication makes that claim stale. Page visibility alone would admit it (the page is unrestricted), so only the
  // stored member check refuses it; a truthiness test in place of the undefined test would let it through.
  test(`a credential bound between an unbound admission and locked publication must refuse the queued request (${kind})`, async () => fixture(kind, async () => {
    const ALICE = 'alice-bind-example';
    const TARGET = 'notes/a4-open-target';
    await addMember(engine, ALICE);
    const minted = await mintLegacyToken(engine, { name: `unbound-${randomUUID().slice(0, 8)}`, scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: ['world'] });
    const auth = { token: minted.token, principal: { kind: 'legacy_token', id: minted.id }, member: null, scopes: ['read', 'write'],
      sourceId: 'default', allowedSources: ['default'] } as unknown as Auth;
    await engine.putPage(TARGET, {
      type: 'note', title: 'A4 open target', timeline: '',
      compiled_truth: 'An unrestricted body any connection may edit. '.repeat(3),
      frontmatter: {},
    }, { sourceId: 'default' });
    const revision = (await engine.readPageSnapshot(TARGET, { sourceId: 'default' }))!.revision;
    const content = `---\ntype: note\ntitle: A4 open target\n---\n\nAn unrestricted body any connection may edit, replaced by this queued write.`;
    const { ctx, row, prepared } = await admitPending('put_page', TARGET, { content, expected_revision: revision }, auth);
    await bindCredential(engine, { kind: 'token', id: minted.id }, { member: ALICE });
    expect(await ownRequestAccessible(ctx, row as never)).toBe(false);
    const published = await publishMutation(engine, row, prepared);
    const landed = (await engine.readPageSnapshot(TARGET, { sourceId: 'default' }))!.page.compiled_truth;
    const failedRow = (await getWriteRequestById(engine, row.id))!;
    expect({ state: published.state, errorCode: failedRow.error_code, queuedContentLanded: landed.includes('replaced by this queued write') })
      .toEqual({ state: 'failed', errorCode: 'permission_denied', queuedContentLanded: false });
    // A new admission from the same stale null snapshot is refused too.
    const incarnation = await sourceIncarnation();
    const admission = await submissionAuthority(ctx, 'put_page', 'default', incarnation, TARGET).then(() => null, (e: { code?: string }) => e.code ?? 'error');
    expect(admission).toBe('permission_denied');
  }), 180_000);

  // A caller with no member claim at all (a delegated job's tool runner passes no member): admission records the
  // credential's binding at that moment, so a rebind before publication refuses the queued write like any other.
  test(`a caller without a member claim records the binding at admission and a later rebind must refuse its queued request (${kind})`, async () => fixture(kind, async () => {
    const ALICE = 'alice-noclaim-example';
    const BOB = 'bob-noclaim-example';
    const TARGET = 'notes/a5-shared-target';
    await addMember(engine, ALICE);
    await addMember(engine, BOB);
    const bound = await memberAuth(ALICE);
    const { member: _claim, ...auth } = bound;
    await engine.putPage(TARGET, {
      type: 'note', title: 'A5 shared target', timeline: '',
      compiled_truth: 'A substantive shared body both members may read. '.repeat(3),
      frontmatter: { readable_by: [ALICE, BOB] },
    }, { sourceId: 'default' });
    const revision = (await engine.readPageSnapshot(TARGET, { sourceId: 'default' }))!.revision;
    const content = `---\ntype: note\ntitle: A5 shared target\nreadable_by: [${ALICE}, ${BOB}]\n---\n\nA substantive shared body both members may read, replaced by this queued write.`;
    const { row, prepared } = await admitPending('put_page', TARGET, { content, expected_revision: revision }, auth as unknown as Auth);
    expect(row.authority.admissionMember).toBe(ALICE);
    await bindCredential(engine, { kind: 'token', id: bound.principal.id }, { member: BOB });
    const published = await publishMutation(engine, row, prepared);
    const landed = (await engine.readPageSnapshot(TARGET, { sourceId: 'default' }))!.page.compiled_truth;
    const failedRow = (await getWriteRequestById(engine, row.id))!;
    expect({ state: published.state, errorCode: failedRow.error_code, queuedContentLanded: landed.includes('replaced by this queued write') })
      .toEqual({ state: 'failed', errorCode: 'permission_denied', queuedContentLanded: false });
  }), 180_000);

  // A rebind after the caller's admission check but before the journal's locked admission: the journal's own
  // authorization holds the credential row and compares the member, so the stale request is never accepted.
  test(`a credential rebound between the admission check and journal admission must refuse the request (${kind})`, async () => fixture(kind, async () => {
    const ALICE = 'alice-journal-example';
    const BOB = 'bob-journal-example';
    const TARGET = 'notes/a6-shared-target';
    await addMember(engine, ALICE);
    await addMember(engine, BOB);
    const auth = await memberAuth(ALICE);
    const incarnation = await sourceIncarnation();
    const authority = await submissionAuthority(remoteCtx(auth), 'put_page', 'default', incarnation, TARGET);
    await bindCredential(engine, { kind: 'token', id: auth.principal.id }, { member: BOB });
    const admitted = await admitWrite(engine, { principal: authority.principal, authority, operation: 'put_page', sourceId: 'default',
      sourceIncarnation: incarnation, slug: TARGET, pageId: null, requestId: randomUUID(),
      callerIntent: { content: '---\ntype: note\ntitle: A6\n---\n\nA queued body.' }, intent: { content: '---\ntype: note\ntitle: A6\n---\n\nA queued body.' } })
      .then(() => 'admitted', (e: { code?: string }) => e.code ?? 'error');
    expect(admitted).toBe('permission_denied');
  }), 180_000);

  // A credential unbound while its request is prepared and bound again to the same member before publication: the
  // publication comparison passes, so preparation must not stamp the new page from the brief unbind. It stamps the
  // member the request was admitted under, and the live readers check then refuses the write (the unbound credential
  // could not read the page back), so the page is never published without its member label.
  test(`a brief unbind during preparation must not publish a new page without its member label (${kind})`, async () => fixture(kind, async () => {
    const ALICE = 'alice-label-example';
    const TARGET = 'notes/a7-new-page';
    await addMember(engine, ALICE);
    const auth = await memberAuth(ALICE);
    const incarnation = await sourceIncarnation();
    const authority = await submissionAuthority(remoteCtx(auth), 'put_page', 'default', incarnation, TARGET);
    const content = '---\ntype: note\ntitle: A7 new page\n---\n\nA new page written by one member.';
    await admitWrite(engine, { principal: authority.principal, authority, operation: 'put_page', sourceId: 'default',
      sourceIncarnation: incarnation, slug: TARGET, pageId: null, requestId: randomUUID(), callerIntent: { content }, intent: { content } });
    const row = (await claimNextWrite(engine, localHostId()))!;
    await bindCredential(engine, { kind: 'token', id: auth.principal.id }, { member: null });
    const outcome = await preparePageMutation(engine, row, config).then(async prepared => {
      await bindCredential(engine, { kind: 'token', id: auth.principal.id }, { member: ALICE });
      return { published: (await publishMutation(engine, row, prepared)).state };
    }, (e: { code?: string }) => ({ refused: e.code ?? 'error' }));
    const page = await engine.readPageSnapshot(TARGET, { sourceId: 'default' });
    expect({ outcome, readers: page?.page.frontmatter.readable_by ?? null })
      .toEqual({ outcome: { refused: 'readable_by_invalid' }, readers: null });
  }), 180_000);
}

// A rebind that is still uncommitted when publication starts. Publication must judge the binding only after it
// holds the credential row lock, so the rebind commits first and the stale request refuses; a binding read taken
// before the lock sees the old member and lets the write publish under the new one. Postgres only: PGLite runs
// one connection, so it cannot hold a rebind open beside a publication.
for (const kind of testBackends().filter(k => k === 'postgres')) {
  test(`a rebind uncommitted when locked publication starts must still refuse the queued request (${kind})`, async () => fixture(kind, async () => {
    const ALICE = 'alice-race-example';
    const BOB = 'bob-race-example';
    const TARGET = 'notes/a4-race-target';
    await addMember(engine, ALICE);
    await addMember(engine, BOB);
    const auth = await memberAuth(ALICE);
    await engine.putPage(TARGET, {
      type: 'note', title: 'A4 race target', timeline: '',
      compiled_truth: 'A substantive shared body both members may read. '.repeat(3),
      frontmatter: { readable_by: [ALICE, BOB] },
    }, { sourceId: 'default' });
    const revision = (await engine.readPageSnapshot(TARGET, { sourceId: 'default' }))!.revision;
    const content = `---\ntype: note\ntitle: A4 race target\nreadable_by: [${ALICE}, ${BOB}]\n---\n\nA substantive shared body both members may read, replaced by this queued write.`;
    const { row, prepared } = await admitPending('put_page', TARGET, { content, expected_revision: revision }, auth);
    let release!: () => void;
    const released = new Promise<void>(resolve => { release = resolve; });
    let holding!: () => void;
    const held = new Promise<void>(resolve => { holding = resolve; });
    const rebind = engine.transaction(async tx => {
      await tx.executeRaw('UPDATE access_tokens SET member_id = $2 WHERE id = $1', [auth.principal.id, BOB]);
      holding();
      await released;
    });
    // A failed UPDATE rejects the rebind instead of leaving the test waiting for the hold.
    await Promise.race([held, rebind]);
    let publication: ReturnType<typeof publishMutation> | undefined;
    try {
      publication = publishMutation(engine, row, prepared);
      const deadline = Date.now() + 30_000;
      while ((await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'"))[0]!.n === 0) {
        if (Date.now() > deadline) throw new Error('publication never waited on the open rebind');
        await Bun.sleep(50);
      }
    } finally {
      // Always let the rebind commit, so a failed poll never leaves its transaction (and the publication) waiting.
      release();
      await rebind;
    }
    const published = await publication;
    const landed = (await engine.readPageSnapshot(TARGET, { sourceId: 'default' }))!.page.compiled_truth;
    const failedRow = (await getWriteRequestById(engine, row.id))!;
    expect({ state: published.state, errorCode: failedRow.error_code, queuedContentLanded: landed.includes('replaced by this queued write') })
      .toEqual({ state: 'failed', errorCode: 'permission_denied', queuedContentLanded: false });
  }), 180_000);
}

// A credential table older than its member_id column (a brain awaiting that migration): verification reads such a
// credential as unbound, so the binding read must too, never failing the write with an undefined-column error.
// Postgres only: the column is dropped in the test's own isolated database, never the shared PGLite schema.
for (const kind of testBackends().filter(k => k === 'postgres')) {
  test(`a credential table without member_id reads as unbound and the queued request publishes (${kind})`, async () => fixture(kind, async () => {
    const TARGET = 'notes/a8-open-target';
    const minted = await mintLegacyToken(engine, { name: `pre-column-${randomUUID().slice(0, 8)}`, scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: ['world'] });
    const auth = { token: minted.token, principal: { kind: 'legacy_token', id: minted.id }, member: null, scopes: ['read', 'write'],
      sourceId: 'default', allowedSources: ['default'] } as unknown as Auth;
    const content = '---\ntype: note\ntitle: A8 open target\n---\n\nA body written before the member column exists.';
    const { row, prepared } = await admitPending('put_page', TARGET, { content }, auth);
    await engine.executeRaw('ALTER TABLE access_tokens DROP COLUMN member_id CASCADE');
    const published = await publishMutation(engine, row, prepared);
    const failedRow = (await getWriteRequestById(engine, row.id))!;
    expect({ state: published.state, errorCode: failedRow.error_code ?? null }).toEqual({ state: 'committed', errorCode: null });
  }), 180_000);
}
