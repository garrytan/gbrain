/**
 * A queued remote write is published under the member its credential is bound to at publication, not the member
 * its caller snapshot named at admission.
 *
 * Admission stores the member the caller snapshot named (`admissionMember`). Publication re-reads the credential's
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
import { submissionAuthority, ownRequestAccessible } from '../src/core/persistence/authority.ts';
import { admitWrite, claimNextWrite, getWriteRequestById } from '../src/core/persistence/journal.ts';
import { preparePageMutation } from '../src/core/persistence/page-prepare.ts';
import { publishMutation } from '../src/core/persistence/coordinator.ts';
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

    // Admission under ALICE's live binding: assertSnapshotMemberLive passes and the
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
    await held;
    const publication = publishMutation(engine, row, prepared);
    const deadline = Date.now() + 30_000;
    while ((await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'"))[0]!.n === 0) {
      if (Date.now() > deadline) throw new Error('publication never waited on the open rebind');
      await Bun.sleep(50);
    }
    release();
    await rebind;
    const published = await publication;
    const landed = (await engine.readPageSnapshot(TARGET, { sourceId: 'default' }))!.page.compiled_truth;
    const failedRow = (await getWriteRequestById(engine, row.id))!;
    expect({ state: published.state, errorCode: failedRow.error_code, queuedContentLanded: landed.includes('replaced by this queued write') })
      .toEqual({ state: 'failed', errorCode: 'permission_denied', queuedContentLanded: false });
  }), 180_000);
}
