/**
 * Publication consistency of stored write authority against live access state
 * (PR 11321 questions A, B, C). Both engines: one shared PGLite engine created
 * in beforeAll and reset per test, and a per-test isolated PostgreSQL database
 * (test/helpers/persistence-postgres.ts). No source changes.
 *
 *  A) Stale rebind refused at publication (fail-first, now fixed). A credential
 *     rebound from ALICE to BOB between admission and locked publication:
 *     `authorizeStoredRequest(lock=true)` (publishMutation, coordinator.ts:658)
 *     must not publish the queued request judged as the replacement member —
 *     `WriteAuthority` stores no member (authority.ts:71-91) and
 *     `assertSnapshotMemberLive` (authority.ts:96,107) runs only inside
 *     `submissionAuthority`, i.e. at admission and at receipt reads. The queued
 *     request must refuse exactly as its receipt read is refused (control
 *     below), which is the invariant test/stale-member-rebind-writes.test.ts
 *     states: "A credential rebound from one member must not authorize a stale
 *     snapshot as its replacement."
 *  B) Frozen-snapshot digest characterization (passing). `admitPageAppend`'s
 *     `tail_changed` recomputation (page-append.ts:184-188) calls
 *     `remoteTargetHidden` (page-visibility.ts:219), whose reader match is
 *     `callerAccessAllowedSql` over the request's frozen caller snapshot
 *     (private-visibility.ts:405-426 AsyncLocalStorage + Object.freeze;
 *     callerAccessSql:635-641 embeds `access.identity`). It never re-reads live
 *     group membership, so a group revoked after the request's snapshot froze
 *     still admits the digest. This is the system-wide request-scoped
 *     authorization view (every read in the same request, including get_page of
 *     the cited page, answers under the same frozen identity), not a
 *     publication bypass: the commit itself is re-authorized live. Design
 *     choice, pinned here.
 *  C) Citation revoked between prepare and publish (fail-first, now fixed).
 *     `edit_page` preparation computes the caller-view diff and publication
 *     reauthorizes only the parent page (coordinator.ts:658 -> authority.ts:245
 *     authorizeStoredRequest -> authorizePageVisibility(row.slug); no citation
 *     recheck). A cited page whose readable_by changes between prepare and
 *     publish must refuse publication, and the retained diff must stop quoting
 *     the cited text (page-edit.ts:14,855). The receipt gate
 *     (ownRequestAccessible) rechecks only the parent, so the receipt itself
 *     stays readable.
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
import { createSegmentedPage } from './helpers/segmented-page.ts';
import { preparePageMutation } from '../src/core/persistence/page-prepare.ts';
import { publishMutation } from '../src/core/persistence/coordinator.ts';
import { addMember, bindCredential, addGroup } from '../src/core/access/members.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { localHostId } from '../src/core/persistence/identity.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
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
  // -------------------------------------------------------------------------
  // A) rebind between admission and locked publication (REAL, fail-first)
  // -------------------------------------------------------------------------
  test(`A: a credential rebound between admission and locked publication must refuse the queued request (${kind})`, async () => fixture(kind, async () => {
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

  // -------------------------------------------------------------------------
  // A2) the same rebind for an oauth_client credential (the gate's second
  //     principal kind): publication must refuse it exactly as a token's.
  // -------------------------------------------------------------------------
  test(`A2: an oauth client rebound between admission and locked publication must refuse the queued request (${kind})`, async () => fixture(kind, async () => {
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

  // -------------------------------------------------------------------------
  // A3) unbind between admission and locked publication (Capy): a credential
  //     whose binding becomes null reads as nobody, and page visibility alone
  //     would admit nobody's write to an unrestricted page, so the stored
  //     member check must refuse it exactly as it refuses a rebind. Fail-first:
  //     the head exempted a null binding and the queued write published.
  // -------------------------------------------------------------------------
  test(`A3: a credential unbound between admission and locked publication must refuse the queued request (${kind})`, async () => fixture(kind, async () => {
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

  // -------------------------------------------------------------------------
  // B) tail_changed recomputation: the stored request's own write authority
  //    (round-2 fix: was a frozen-snapshot disclosure, an offline guessing oracle)
  // -------------------------------------------------------------------------
  test(`B: tail_changed detail recomputation answers under the stored request's own write authority (${kind})`, async () => fixture(kind, async () => {
    const ERIN = 'erin-example';
    const GROUP = 'team-a';
    const CITED = 'notes/b-team-cited';
    const TARGET = 'notes/b-append-target';
    await addMember(engine, ERIN);
    await addGroup(engine, GROUP, [ERIN]);
    const auth = await memberAuth(ERIN, [GROUP]);
    const FIONA = 'fiona-example';
    await addMember(engine, FIONA);
    await engine.putPage(CITED, {
      type: 'note', title: 'Team cited', timeline: '',
      compiled_truth: 'A substantive team-only cited page body. '.repeat(2),
      frontmatter: { readable_by: [`group:${GROUP}`] },
    }, { sourceId: 'default' });
    await engine.putPage(TARGET, {
      type: 'note', title: 'B append target', timeline: '',
      compiled_truth: `Intro line.\n**2026-12-01** | ${CITED} — Team-only cited detail kept in the tail.`,
      frontmatter: { readable_by: [ERIN, FIONA] },
    }, { sourceId: 'default' });

    // Live membership revoked; the request snapshot (as dispatch froze it before a
    // concurrent revocation would land) still carries the group.
    await engine.executeRaw('DELETE FROM access_group_members WHERE group_id=$1 AND member_id=$2', [GROUP, ERIN]);
    const [live] = await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM access_group_members');
    expect(live.n).toBe(0);

    // The digest rides inside a JSON string field (`detail`) inside the reply's JSON,
    // so nested-parse both levels (a negative regex on the raw text misses the escaped
    // quotes; see memory: when-writing-a-validator-that-gates-a-report style trap).
    const digestIn = (text: string): string | null => {
      try {
        const body = JSON.parse(text) as { detail?: unknown };
        const detail = typeof body.detail === 'string' ? JSON.parse(body.detail) as Record<string, unknown> : {};
        const digest = detail.current_tail_sha256;
        return typeof digest === 'string' && /^[0-9a-f]{64}$/.test(digest) ? digest : null;
      } catch { return null; }
    };
    const tailErrorText = async (a: Auth) => {
      const out = await dispatchToolCall(engine, 'append_page', {
        slug: TARGET, text: 'A new appended line of ordinary text.', request_id: randomUUID(), expected_tail_sha256: '0'.repeat(64),
      }, { remote: true, transport: 'http', auth: a, sourceId: 'default', takesHoldersAllowList: ['world'] } as never);
      return { text: out.content.map(part => part.text).join('\n'), isError: out.isError === true };
    };

    // Actual behavior on the fixed head: the recomputation resolves the citation with the stored request's own
    // cannot-read predicate, and a group the member no longer belongs to withholds the digest.
    const stale = await tailErrorText(auth);
    expect(stale.isError).toBe(true);
    expect(stale.text).toContain('tail_changed');
    const disclosed = digestIn(stale.text);
    expect(disclosed).toBeNull(); // the caller cannot read the cited page, so the digest is withheld

    // Control: a reader whose membership is live still gets the digest (the guard works exactly when the
    // request's own authority cannot read the citation).
    await engine.executeRaw('INSERT INTO access_group_members (group_id, member_id) VALUES ($1, $2)', [GROUP, ERIN]);
    const member = await tailErrorText(auth);
    expect(member.isError).toBe(true);
    expect(member.text).toContain('tail_changed');
    expect(digestIn(member.text)).not.toBeNull();

    // Control: a member outside the group (a fresh credential whose own view cannot read the citation) withholds
    // the digest too.
    const outsider = await memberAuth(FIONA, []);
    const control = await tailErrorText(outsider);
    expect(control.isError).toBe(true);
    expect(control.text).toContain('tail_changed');
    expect(digestIn(control.text)).toBeNull();
  }), 180_000);

  // -------------------------------------------------------------------------
  // C) cited page readable_by changed between prepare and publish (REAL, fail-first)
  // -------------------------------------------------------------------------
  test(`C: a cited page revoked between edit preparation and publication refuses publication and hides the retained diff (${kind})`, async () => fixture(kind, async () => {
    const CAROL = 'carol-example';
    const DANA = 'dana-example';
    const CITED = 'notes/c-cited-secret';
    const TARGET = 'notes/c-edit-target';
    await addMember(engine, CAROL);
    await addMember(engine, DANA);
    const auth = await memberAuth(CAROL);
    const citedBody = 'A substantive cited secret page body worth quoting.';
    const citedPage = { type: 'note', title: 'C cited secret', timeline: '', compiled_truth: citedBody, frontmatter: { readable_by: [CAROL] } };
    await engine.putPage(CITED, citedPage, { sourceId: 'default' });
    await engine.putPage(TARGET, {
      type: 'note', title: 'C edit target', timeline: '',
      compiled_truth: `Intro line.\n**2026-12-01** | ${CITED} — ${citedBody}\nClosing line.`,
      frontmatter: { readable_by: [CAROL] },
    }, { sourceId: 'default' });

    const snapshot = (await engine.readPageSnapshot(TARGET, { sourceId: 'default' }))!;
    const { ctx, row, prepared } = await admitPending('edit_page', TARGET,
      { edits: [{ old_text: citedBody, new_text: 'Edited replacement text.' }], expected_revision: snapshot.revision }, auth);

    // The cited page's readable_by changes between prepare and publish: CAROL loses it.
    await engine.putPage(CITED, { ...citedPage, frontmatter: { readable_by: [DANA] } },
      { sourceId: 'default', expectedRevision: (await engine.readPageSnapshot(CITED, { sourceId: 'default' }))!.revision });

    type CitedOutcome = { refused: false; state: string; diff: string } | { refused: true; code: string | undefined };
    const published = await publishMutation(engine, row, prepared);
    const outcome: CitedOutcome = published.state === 'failed'
      ? { refused: true, code: (published as { error_code?: string }).error_code ?? undefined }
      : { refused: false, state: published.state, diff: String((published.outcome as Record<string, unknown> | undefined)?.diff ?? '') };
    const stored = await getWriteRequestById(engine, row.id);
    const receiptAccessible = stored ? await ownRequestAccessible(ctx, stored as never) : null;
    const storedDiff = String(((stored?.outcome as Record<string, unknown> | undefined)?.diff) ?? '');
    // Live authorization at publication (docs/designs/GIT_CANONICAL_MEMORY.md:73)
    // refuses the edit whose diff now quotes a page the writer can no longer read.
    expect(outcome).toEqual({ refused: true, code: 'permission_denied' });
    // The receipt stays readable, but its diff no longer quotes the revoked citation.
    expect(receiptAccessible).toBe(true);
    expect(storedDiff).not.toContain(citedBody);
  }), 180_000);

  test(`a committed receipt's diff blanks a citation revoked after the edit (${kind})`, async () => {
    await fixture(kind, async () => {
      const CAROL = 'carol-example';
      const DANA = 'dana-example';
      const CITED = 'notes/d-cited-secret';
      const TARGET = 'notes/d-edit-target';
      await addMember(engine, CAROL);
      await addMember(engine, DANA);
      const auth = await memberAuth(CAROL);
      const citedBody = 'A substantive cited secret page body worth quoting.';
      const citedPage = { type: 'note', title: 'D cited secret', timeline: '', compiled_truth: citedBody, frontmatter: { readable_by: [CAROL] } };
      await engine.putPage(CITED, citedPage, { sourceId: 'default' });
      await engine.putPage(TARGET, { type: 'note', title: 'D edit target', timeline: '', compiled_truth: `Intro line.\n**2026-12-01** | ${CITED} — ${citedBody}\nClosing line.`, frontmatter: { readable_by: [CAROL] } }, { sourceId: 'default' });
      const remote = (a: Auth) => ({ remote: true, transport: 'http', auth: a, sourceId: 'default', takesHoldersAllowList: ['world'] }) as never;
      const call = async (a: Auth, name: string, params: Record<string, unknown>) => {
        const out = await dispatchToolCall(engine, name, params, remote(a));
        return { isError: out.isError === true, body: JSON.parse(out.content.map(part => part.text).join('\n')) as Record<string, unknown> };
      };
      // The edit commits while the citation is readable; its receipt diff quotes the cited text.
      const revision = (await engine.readPageSnapshot(TARGET, { sourceId: 'default' }))!.revision;
      const committed = await call(auth, 'edit_page', { slug: TARGET, expected_revision: revision, edits: [{ old_text: citedBody, new_text: 'Edited replacement text.' }], request_id: randomUUID() });
      expect(committed.isError).toBe(false);
      const requestId = String(committed.body.request_id);
      const before = await call(auth, 'get_write_request', { request_id: requestId });
      expect(String((before.body.outcome as Record<string, unknown> | undefined)?.diff ?? '')).toContain(citedBody);
      // The cited page is revoked after the commit.
      const revoked = (await engine.readPageSnapshot(CITED, { sourceId: 'default' }))!.revision;
      await engine.putPage(CITED, { ...citedPage, frontmatter: { readable_by: [DANA] } }, { sourceId: 'default', expectedRevision: revoked });
      // The same receipt now serves its diff with the revoked citation's lines blanked.
      const after = await call(auth, 'get_write_request', { request_id: requestId });
      expect(after.isError).toBe(false);
      const diff = String((after.body.outcome as Record<string, unknown> | undefined)?.diff ?? '');
      console.log(`REDACTED_DIFF_${kind}`, JSON.stringify({ blanked: !diff.includes(citedBody) }));
      expect(diff).not.toContain(citedBody);
      expect(diff).toContain('[hidden]');
    });
  }, 180_000);

  test(`a stored receipt's diff blanks a citation hidden by a later floor raise (${kind})`, async () => {
    await fixture(kind, async () => {
      const CAROL = 'carol-floor-example';
      await addMember(engine, CAROL);
      const auth = await memberAuth(CAROL);
      const CITED = 'notes/e-cited-secret';
      const TARGET = 'notes/e-edit-target';
      const citedBody = 'A substantive cited secret page body worth quoting.';
      // No readable_by restriction: the citation is hidden only by the credential's trust floor, raised afterwards.
      await engine.putPage(CITED, { type: 'note', title: 'E cited secret', timeline: '', compiled_truth: citedBody, frontmatter: {} }, { sourceId: 'default' });
      await engine.executeRaw('UPDATE pages SET trust_tier = $1 WHERE source_id = $2 AND slug = $3', ['external_untrusted', 'default', CITED]);
      await engine.putPage(TARGET, { type: 'note', title: 'E edit target', timeline: '', compiled_truth: `Intro line.\n**2026-12-01** | ${CITED} — ${citedBody}\nClosing line.`, frontmatter: {} }, { sourceId: 'default' });
      const remote = (a: Auth) => ({ remote: true, transport: 'http', auth: a, sourceId: 'default', takesHoldersAllowList: ['world'] }) as never;
      const call = async (a: Auth, name: string, params: Record<string, unknown>) => {
        const out = await dispatchToolCall(engine, name, params, remote(a));
        return { isError: out.isError === true, body: JSON.parse(out.content.map(part => part.text).join('\n')) as Record<string, unknown> };
      };
      // The edit commits while the credential has no floor, so the citation is readable and its diff quotes it.
      const revision = (await engine.readPageSnapshot(TARGET, { sourceId: 'default' }))!.revision;
      const committed = await call(auth, 'edit_page', { slug: TARGET, expected_revision: revision, edits: [{ old_text: citedBody, new_text: 'Edited replacement text.' }], request_id: randomUUID() });
      expect(committed.isError).toBe(false);
      const requestId = String(committed.body.request_id);
      const before = await call(auth, 'get_write_request', { request_id: requestId });
      expect(String((before.body.outcome as Record<string, unknown> | undefined)?.diff ?? '')).toContain(citedBody);
      // The credential's floor is raised over the cited page's tier: the same receipt now serves its diff blanked.
      const { setTokenMinTrust } = await import('../src/core/trust/min-trust.ts');
      await setTokenMinTrust(engine, auth.principal.id, 'user_confirmed');
      const after = await call(auth, 'get_write_request', { request_id: requestId });
      expect(after.isError).toBe(false);
      const diff = String((after.body.outcome as Record<string, unknown> | undefined)?.diff ?? '');
      expect(diff).not.toContain(citedBody);
      expect(diff).toContain('[hidden]');
      // The reader's own read of the cited page is refused under the same floor (the auth snapshot carries it).
      const denied = await call({ ...auth, minTrust: 'user_confirmed' } as Auth, 'get_page', { slug: CITED });
      expect([denied.isError, denied.body.code]).toEqual([true, 'page_not_found']);
    });
  }, 180_000);

  test(`a segmented receipt's diff blanks a hunk that opens inside a hidden citation (${kind})`, async () => {
    await fixture(kind, async () => {
      const CAROL = 'carol-seg-example';
      await addMember(engine, CAROL);
      const auth = await memberAuth(CAROL);
      const CITED = 'notes/f-cited-secret';
      const TARGET = 'notes/f-edit-target';
      const citedBody = 'A substantive cited secret page body worth quoting.';
      const citedPage = { type: 'note', title: 'F cited secret', timeline: '', compiled_truth: citedBody, frontmatter: { readable_by: [CAROL] } };
      await engine.putPage(CITED, citedPage, { sourceId: 'default' });
      // The block holds five indented lines: an edit of the last one leaves its hunk opening on the fourth, with the
      // block's bullet in an earlier hunk, so the redactor needs the stored body, not the diff's own attribution.
      const block = [`**2026-12-01** | ${CITED} — ${citedBody}`, '  continuation-one', '  continuation-two', '  continuation-three', '  continuation-four', '  continuation-five'].join('\n');
      await createSegmentedPage(engine, { slug: TARGET, truth: `Intro.\n${block}\n${'filler line\n'.repeat(120_000)}End.` });
      const remote = (a: Auth) => ({ remote: true, transport: 'http', auth: a, sourceId: 'default', takesHoldersAllowList: ['world'] }) as never;
      const call = async (a: Auth, name: string, params: Record<string, unknown>) => {
        const out = await dispatchToolCall(engine, name, params, remote(a));
        return { isError: out.isError === true, body: JSON.parse(out.content.map(part => part.text).join('\n')) as Record<string, unknown> };
      };
      // The edit commits while the citation is readable; the stored diff quotes the block's tail continuations.
      const revision = (await engine.readPageSnapshot(TARGET, { sourceId: 'default' }))!.revision;
      const committed = await call(auth, 'edit_page', { slug: TARGET, expected_revision: revision, edits: [{ old_text: 'continuation-five', new_text: 'continuation-five edited' }], request_id: randomUUID() });
      expect(committed.isError).toBe(false);
      const requestId = String(committed.body.request_id);
      const before = await call(auth, 'get_write_request', { request_id: requestId });
      const beforeDiff = String((before.body.outcome as Record<string, unknown> | undefined)?.diff ?? '');
      expect(beforeDiff).toContain('continuation-four');
      // The cited page is revoked after the commit: the same receipt blanks every line of the block.
      const revoked = (await engine.readPageSnapshot(CITED, { sourceId: 'default' }))!.revision;
      await engine.putPage(CITED, { ...citedPage, frontmatter: { readable_by: ['nobody-example'] } }, { sourceId: 'default', expectedRevision: revoked });
      const after = await call(auth, 'get_write_request', { request_id: requestId });
      expect(after.isError).toBe(false);
      const diff = String((after.body.outcome as Record<string, unknown> | undefined)?.diff ?? '');
      expect(diff).not.toContain('continuation-four');
      expect(diff).not.toContain(citedBody);
      expect(diff).toContain('[hidden]');
    });
  }, 180_000);

  test(`a receipt's diff blanks a revoked citation even when an admission-hidden block shifts its lines (${kind})`, async () => {
    await fixture(kind, async () => {
      // A block hidden at admission never appears in the writer's view, so the diff's line numbers count a body
      // without it while the stored body keeps it: text matching, not line mapping, decides the blanking.
      const CAROL = 'carol-drift-example';
      await addMember(engine, CAROL);
      const auth = await memberAuth(CAROL);
      const CITED_A = 'notes/drift-cited-a';
      const CITED_B = 'notes/drift-cited-b';
      const TARGET = 'notes/drift-target';
      const citedA = 'A first cited body quoted above.';
      const citedB = 'A second cited body quoted at the hunk.';
      await engine.putPage(CITED_A, { type: 'note', title: 'Drift A', compiled_truth: citedA, timeline: '', frontmatter: { readable_by: ['nobody-example'] } }, { sourceId: 'default' });
      await engine.putPage(CITED_B, { type: 'note', title: 'Drift B', compiled_truth: citedB, timeline: '', frontmatter: { readable_by: [CAROL] } }, { sourceId: 'default' });
      const truth = `Intro.\n**2026-12-01** | ${CITED_A} — ${citedA}\n  drift-a-one\n  drift-a-two\n  drift-a-three\nBetween line.\n**2026-12-01** | ${CITED_B} — ${citedB}\n  drift-b-one\n  drift-b-two\n  drift-b-three\n  drift-b-four\n  drift-b-five\nOutro line.`;
      await engine.putPage(TARGET, { type: 'note', title: 'Drift target', timeline: '', compiled_truth: truth, frontmatter: {} }, { sourceId: 'default' });
      const remote = (a: Auth) => ({ remote: true, transport: 'http', auth: a, sourceId: 'default', takesHoldersAllowList: ['world'] }) as never;
      const call = async (a: Auth, name: string, params: Record<string, unknown>) => {
        const out = await dispatchToolCall(engine, name, params, remote(a));
        return { isError: out.isError === true, body: JSON.parse(out.content.map(part => part.text).join('\n')) as Record<string, unknown> };
      };
      const revision = (await engine.readPageSnapshot(TARGET, { sourceId: 'default' }))!.revision;
      const committed = await call(auth, 'edit_page', { slug: TARGET, expected_revision: revision, edits: [{ old_text: 'drift-b-five', new_text: 'drift-b-five edited' }], request_id: randomUUID() });
      expect(committed.isError).toBe(false);
      const requestId = String(committed.body.request_id);
      // The cited page is revoked after the commit; the receipt must blank its lines (and block A's lines never
      // appear in the diff at all: the writer could not read them when the diff was made).
      const revoked = (await engine.readPageSnapshot(CITED_B, { sourceId: 'default' }))!.revision;
      await engine.putPage(CITED_B, { type: 'note', title: 'Drift B', compiled_truth: citedB, timeline: '', frontmatter: { readable_by: ['nobody-example'] } }, { sourceId: 'default', expectedRevision: revoked });
      const after = await call(auth, 'get_write_request', { request_id: requestId });
      expect(after.isError).toBe(false);
      const diff = String((after.body.outcome as Record<string, unknown> | undefined)?.diff ?? '');
      console.log(`DRIFT_DIFF_${kind}`, JSON.stringify({ blankedB: !diff.includes(citedB), blankedB4: !diff.includes('drift-b-four') }));
      expect(diff).not.toContain(citedB);
      expect(diff).not.toContain('drift-b-two');
      expect(diff).not.toContain('drift-b-three');
      expect(diff).not.toContain('drift-b-four');
      expect(diff).toContain('[hidden]');
    });
  }, 180_000);

  test(`an inline receipt's diff blanks a hunk that opens below a hidden citation's bullet (${kind})`, async () => {
    await fixture(kind, async () => {
      const CAROL = 'carol-inline-example';
      await addMember(engine, CAROL);
      const auth = await memberAuth(CAROL);
      const CITED = 'notes/g-cited-secret';
      const TARGET = 'notes/g-edit-target';
      const citedBody = 'A substantive cited secret page body worth quoting.';
      const citedPage = { type: 'note', title: 'G cited secret', timeline: '', compiled_truth: citedBody, frontmatter: { readable_by: [CAROL] } };
      await engine.putPage(CITED, citedPage, { sourceId: 'default' });
      // Five indented lines: an edit of the last one leaves its hunk opening on the fourth, with the block's bullet
      // in no hunk, so only the stored body's line ranges can blank the quoted lines.
      const block = [`**2026-12-01** | ${CITED} — ${citedBody}`, '  continuation-one', '  continuation-two', '  continuation-three', '  continuation-four', '  continuation-five'].join('\n');
      await engine.putPage(TARGET, { type: 'note', title: 'G edit target', timeline: '', compiled_truth: `Intro.\n${block}\nAfter line.`, frontmatter: {} }, { sourceId: 'default' });
      const remote = (a: Auth) => ({ remote: true, transport: 'http', auth: a, sourceId: 'default', takesHoldersAllowList: ['world'] }) as never;
      const call = async (a: Auth, name: string, params: Record<string, unknown>) => {
        const out = await dispatchToolCall(engine, name, params, remote(a));
        return { isError: out.isError === true, body: JSON.parse(out.content.map(part => part.text).join('\n')) as Record<string, unknown> };
      };
      const revision = (await engine.readPageSnapshot(TARGET, { sourceId: 'default' }))!.revision;
      const committed = await call(auth, 'edit_page', { slug: TARGET, expected_revision: revision, edits: [{ old_text: 'continuation-five', new_text: 'continuation-five edited' }], request_id: randomUUID() });
      expect(committed.isError).toBe(false);
      const requestId = String(committed.body.request_id);
      const before = await call(auth, 'get_write_request', { request_id: requestId });
      expect(String((before.body.outcome as Record<string, unknown> | undefined)?.diff ?? '')).toContain('continuation-four');
      const revoked = (await engine.readPageSnapshot(CITED, { sourceId: 'default' }))!.revision;
      await engine.putPage(CITED, { ...citedPage, frontmatter: { readable_by: ['nobody-example'] } }, { sourceId: 'default', expectedRevision: revoked });
      const after = await call(auth, 'get_write_request', { request_id: requestId });
      expect(after.isError).toBe(false);
      const diff = String((after.body.outcome as Record<string, unknown> | undefined)?.diff ?? '');
      expect(diff).not.toContain('continuation-four');
      expect(diff).not.toContain('continuation-five');
      expect(diff).not.toContain(citedBody);
      expect(diff).toContain('[hidden]');
    });
  }, 180_000);

  test(`an inline receipt's diff blanks a hunk that opens inside a block after an earlier hunk shrank the body (${kind})`, async () => {
    await fixture(kind, async () => {
      const CAROL = 'carol-multihunk-example';
      await addMember(engine, CAROL);
      const auth = await memberAuth(CAROL);
      const CITED = 'notes/h-cited-secret';
      const TARGET = 'notes/h-edit-target';
      const citedBody = 'A substantive cited secret page body worth quoting.';
      const citedPage = { type: 'note', title: 'H cited secret', timeline: '', compiled_truth: citedBody, frontmatter: { readable_by: [CAROL] } };
      await engine.putPage(CITED, citedPage, { sourceId: 'default' });
      // Five visible filler lines above the block: one edit_page call with two edits leaves a two-hunk diff whose
      // second hunk opens inside the block while the first hunk shifted the body's lines.
      const block = [`**2026-12-01** | ${CITED} — ${citedBody}`, '  continuation-one', '  continuation-two', '  continuation-three', '  continuation-four', '  continuation-five'].join('\n');
      await engine.putPage(TARGET, { type: 'note', title: 'H edit target', timeline: '', compiled_truth: `Intro.\n${'filler line\n'.repeat(5)}${block}\nAfter line.`, frontmatter: {} }, { sourceId: 'default' });
      const remote = (a: Auth) => ({ remote: true, transport: 'http', auth: a, sourceId: 'default', takesHoldersAllowList: ['world'] }) as never;
      const call = async (a: Auth, name: string, params: Record<string, unknown>) => {
        const out = await dispatchToolCall(engine, name, params, remote(a));
        return { isError: out.isError === true, body: JSON.parse(out.content.map(part => part.text).join('\n')) as Record<string, unknown> };
      };
      const revision = (await engine.readPageSnapshot(TARGET, { sourceId: 'default' }))!.revision;
      const committed = await call(auth, 'edit_page', { slug: TARGET, expected_revision: revision, edits: [
        { old_text: 'filler line\nfiller line\nfiller line\nfiller line\nfiller line', new_text: 'filler line' },
        { old_text: 'continuation-five', new_text: 'continuation-five edited' },
      ], request_id: randomUUID() });
      expect(committed.isError).toBe(false);
      const requestId = String(committed.body.request_id);
      const before = await call(auth, 'get_write_request', { request_id: requestId });
      const beforeDiff = String((before.body.outcome as Record<string, unknown> | undefined)?.diff ?? '');
      expect(beforeDiff).toContain('continuation-four');
      expect(beforeDiff.match(/^@@ /gm)?.length).toBeGreaterThanOrEqual(2);
      const revoked = (await engine.readPageSnapshot(CITED, { sourceId: 'default' }))!.revision;
      await engine.putPage(CITED, { ...citedPage, frontmatter: { readable_by: ['nobody-example'] } }, { sourceId: 'default', expectedRevision: revoked });
      const after = await call(auth, 'get_write_request', { request_id: requestId });
      expect(after.isError).toBe(false);
      const diff = String((after.body.outcome as Record<string, unknown> | undefined)?.diff ?? '');
      // The receipt's own edit produced the page's current revision, so its coordinates still map: the readable
      // lines stay visible and only the block's lines blank.
      expect(diff).toContain('filler line');
      expect(diff).not.toContain('continuation-four');
      expect(diff).not.toContain('continuation-three');
      expect(diff).not.toContain(citedBody);
      expect(diff).toContain('[hidden]');
    });
  }, 180_000);

  test(`an earlier receipt's diff still blanks after a later edit moved the block's lines (${kind})`, async () => {
    await fixture(kind, async () => {
      const CAROL = 'carol-drift-example';
      await addMember(engine, CAROL);
      const auth = await memberAuth(CAROL);
      const CITED = 'notes/i-cited-secret';
      const TARGET = 'notes/i-edit-target';
      const citedBody = 'A substantive cited secret page body worth quoting.';
      const citedPage = { type: 'note', title: 'I cited secret', timeline: '', compiled_truth: citedBody, frontmatter: { readable_by: [CAROL] } };
      await engine.putPage(CITED, citedPage, { sourceId: 'default' });
      const block = [`**2026-12-01** | ${CITED} — ${citedBody}`, '  continuation-one', '  continuation-two', '  continuation-three', '  continuation-four', '  continuation-five'].join('\n');
      await engine.putPage(TARGET, { type: 'note', title: 'I edit target', timeline: '', compiled_truth: `Intro.\n${block}\nAfter line.`, frontmatter: {} }, { sourceId: 'default' });
      const remote = (a: Auth) => ({ remote: true, transport: 'http', auth: a, sourceId: 'default', takesHoldersAllowList: ['world'] }) as never;
      const call = async (a: Auth, name: string, params: Record<string, unknown>) => {
        const out = await dispatchToolCall(engine, name, params, remote(a));
        return { isError: out.isError === true, body: JSON.parse(out.content.map(part => part.text).join('\n')) as Record<string, unknown> };
      };
      // Receipt 1: the edit commits while the citation is readable; its stored diff quotes the block's tail.
      const revision = (await engine.readPageSnapshot(TARGET, { sourceId: 'default' }))!.revision;
      const committed = await call(auth, 'edit_page', { slug: TARGET, expected_revision: revision, edits: [{ old_text: 'continuation-five', new_text: 'continuation-five edited' }], request_id: randomUUID() });
      expect(committed.isError).toBe(false);
      const requestId = String(committed.body.request_id);
      // A later edit (the same reader still reads the citation) inserts lines above the block, moving every line below.
      const moved = (await engine.readPageSnapshot(TARGET, { sourceId: 'default' }))!.revision;
      const later = await call(auth, 'edit_page', { slug: TARGET, expected_revision: moved, edits: [{ old_text: 'Intro.', new_text: 'Intro.\ninserted-one\ninserted-two\ninserted-three\ninserted-four\ninserted-five' }], request_id: randomUUID() });
      expect(later.isError).toBe(false);
      // The cited page is revoked: receipt 1's diff must still blank the block's lines, whose indexes the later
      // edit shifted.
      const revoked = (await engine.readPageSnapshot(CITED, { sourceId: 'default' }))!.revision;
      await engine.putPage(CITED, { ...citedPage, frontmatter: { readable_by: ['nobody-example'] } }, { sourceId: 'default', expectedRevision: revoked });
      const after = await call(auth, 'get_write_request', { request_id: requestId });
      expect(after.isError).toBe(false);
      const diff = String((after.body.outcome as Record<string, unknown> | undefined)?.diff ?? '');
      // Fail closed: the page moved on after this receipt's diff was made, so none of the diff's stored coordinates
      // can be trusted — every content line is withheld, the readable ones included.
      expect(diff).not.toContain('continuation-four');
      expect(diff).not.toContain('continuation-two');
      expect(diff).not.toContain('continuation-five edited');
      expect(diff).not.toContain(citedBody);
      expect(diff).toContain('[hidden]');
    });
  }, 180_000);

  test(`a receipt's diff never blanks an added line by matching a hidden citation line (${kind})`, async () => {
    await fixture(kind, async () => {
      // The caller's own added text is echoed: blanking it by a match would answer a guess of a hidden line
      // byte for byte (confirm/deny), the same oracle class the tail-digest refusal closes.
      const CAROL = 'carol-plus-example';
      await addMember(engine, CAROL);
      const auth = await memberAuth(CAROL);
      const CITED = 'notes/j-cited-secret';
      const TARGET = 'notes/j-edit-target';
      const citedBody = 'A substantive cited secret page body worth quoting.';
      const citedPage = { type: 'note', title: 'J cited secret', timeline: '', compiled_truth: citedBody, frontmatter: { readable_by: [CAROL] } };
      await engine.putPage(CITED, citedPage, { sourceId: 'default' });
      const block = [`**2026-12-01** | ${CITED} — ${citedBody}`, '  continuation-secret-line', '  continuation-two'].join('\n');
      await engine.putPage(TARGET, { type: 'note', title: 'J edit target', timeline: '', compiled_truth: `Intro.\n${block}\nOutro.`, frontmatter: {} }, { sourceId: 'default' });
      const remote = (a: Auth) => ({ remote: true, transport: 'http', auth: a, sourceId: 'default', takesHoldersAllowList: ['world'] }) as never;
      const call = async (a: Auth, name: string, params: Record<string, unknown>) => {
        const out = await dispatchToolCall(engine, name, params, remote(a));
        return { isError: out.isError === true, body: JSON.parse(out.content.map(part => part.text).join('\n')) as Record<string, unknown> };
      };
      // The edit's added line is exactly the block's continuation line, which the caller may read today.
      const revision = (await engine.readPageSnapshot(TARGET, { sourceId: 'default' }))!.revision;
      const committed = await call(auth, 'edit_page', { slug: TARGET, expected_revision: revision, edits: [{ old_text: 'Intro.', new_text: '  continuation-secret-line' }], request_id: randomUUID() });
      expect(committed.isError).toBe(false);
      const requestId = String(committed.body.request_id);
      // The cited page is revoked: the stored block's lines blank, but the caller's own added line is echoed.
      const revoked = (await engine.readPageSnapshot(CITED, { sourceId: 'default' }))!.revision;
      await engine.putPage(CITED, { ...citedPage, frontmatter: { readable_by: ['nobody-example'] } }, { sourceId: 'default', expectedRevision: revoked });
      const after = await call(auth, 'get_write_request', { request_id: requestId });
      expect(after.isError).toBe(false);
      const diff = String((after.body.outcome as Record<string, unknown> | undefined)?.diff ?? '');
      expect(diff).toContain('+  continuation-secret-line');
      expect(diff).toContain('[hidden]');
    });
  }, 180_000);

  test(`a receipt's diff is withheld whole once the edited page's snapshot cannot be read back (${kind})`, async () => {
    await fixture(kind, async () => {
      // A page marked in needs_rederive reads as missing from readPageSnapshot while its row and its
      // revision_write_request_id stamp survive (a soft delete instead clears the stamp, so the page-changed
      // path already withholds there). The snapshot reading as null must withhold the diff, not serve it
      // unredacted: the hunk below quotes a hidden citation block's continuation lines as context while its
      // bullet sits outside the hunk, so no diff line carries a source and only the stored body's hidden line
      // set can blank them.
      const CAROL = 'carol-deleted-example';
      await addMember(engine, CAROL);
      const auth = await memberAuth(CAROL);
      const CITED = 'notes/k-cited-secret';
      const TARGET = 'notes/k-edit-target';
      const citedBody = 'A substantive cited secret page body worth quoting.';
      const citedPage = { type: 'note', title: 'K cited secret', timeline: '', compiled_truth: citedBody, frontmatter: { readable_by: [CAROL] } };
      await engine.putPage(CITED, citedPage, { sourceId: 'default' });
      const cont = (n: number) => `  continuation-secret-${n}`;
      const block = [`**2026-12-01** | ${CITED} — ${citedBody}`, ...Array.from({ length: 20 }, (_, i) => cont(i))].join('\n');
      await engine.putPage(TARGET, { type: 'note', title: 'K edit target', timeline: '', compiled_truth: `Intro.\n${block}\nOutro.`, frontmatter: {} }, { sourceId: 'default' });
      const remote = (a: Auth) => ({ remote: true, transport: 'http', auth: a, sourceId: 'default', takesHoldersAllowList: ['world'] }) as never;
      const call = async (a: Auth, name: string, params: Record<string, unknown>) => {
        const out = await dispatchToolCall(engine, name, params, remote(a));
        return { isError: out.isError === true, body: JSON.parse(out.content.map(part => part.text).join('\n')) as Record<string, unknown> };
      };
      const revision = (await engine.readPageSnapshot(TARGET, { sourceId: 'default' }))!.revision;
      // The edit lands on the line after the block, so its hunk quotes the block's last continuation lines as
      // context while the bullet itself stays outside the hunk (no source line opens the hidden-block state).
      const committed = await call(auth, 'edit_page', { slug: TARGET, expected_revision: revision, edits: [{ old_text: 'Outro.', new_text: 'Outro edited.' }], request_id: randomUUID() });
      expect(committed.isError).toBe(false);
      const requestId = String(committed.body.request_id);
      const [requestRow] = await engine.executeRaw<{ id: string }>('SELECT id::text AS id FROM persistence_requests WHERE request_id=$1::uuid', [requestId]);
      const before = await call(auth, 'get_write_request', { request_id: requestId });
      const diffBefore = String((before.body.outcome as Record<string, unknown> | undefined)?.diff ?? '');
      expect(diffBefore).toContain('-Outro.');
      expect(diffBefore).toContain('  continuation-secret-19');
      expect(diffBefore).not.toContain(CITED);
      // The citation is revoked and the edited page's snapshot no longer reads back; the receipt must not serve
      // the quoted text.
      const revoked = (await engine.readPageSnapshot(CITED, { sourceId: 'default' }))!.revision;
      await engine.putPage(CITED, { ...citedPage, frontmatter: { readable_by: ['nobody-example'] } }, { sourceId: 'default', expectedRevision: revoked });
      // Synthesize the guarded state: a soft delete whose revision the receipt's own request still stamps (public
      // deletes restamp the page, so the page-changed guard fires first; this pin holds the branch fail-closed
      // against schema or trigger drift). set_config is transaction-local, so the stamp and the delete land together.
      await engine.transaction(async tx => {
        await tx.executeRaw(`SELECT set_config('gbrain.write_request', $1, true)`, [String(requestRow!.id)]);
        await tx.executeRaw(`UPDATE pages SET deleted_at = now() WHERE source_id = 'default' AND slug = $1`, [TARGET]);
      });
      expect(await engine.readPageSnapshot(TARGET, { sourceId: 'default' })).toBeNull();
      const after = await call(auth, 'get_write_request', { request_id: requestId });
      expect(after.isError).toBe(false);
      const diff = String((after.body.outcome as Record<string, unknown> | undefined)?.diff ?? '');
      expect(diff).not.toContain('continuation-secret-');
      expect(diff).toContain('[hidden]');
    });
  }, 180_000);

  test(`get_page body:'none' withholds a tail digest the tail's hidden citation guards (${kind})`, async () => {
    await fixture(kind, async () => {
      // The append precondition grades guesses against get_page's tail_sha256; a tail that cites a page the
      // caller cannot read is withheld there exactly as the append refusal withholds it.
      const CAROL = 'carol-tail-example';
      const DANA = 'dana-tail-example';
      await addMember(engine, CAROL);
      await addMember(engine, DANA);
      const CITED = 'notes/l-cited-secret';
      const TARGET = 'notes/l-tail-target';
      const citedBody = 'A substantive cited secret tail body worth hashing.';
      await engine.putPage(CITED, { type: 'note', title: 'L cited secret', timeline: '', compiled_truth: citedBody, frontmatter: { readable_by: [DANA] } }, { sourceId: 'default' });
      await engine.putPage(TARGET, { type: 'note', title: 'L tail target', timeline: '',
        compiled_truth: `Intro.\n${'filler line\n'.repeat(400)}**2026-12-01** | ${CITED} — ${citedBody}\n  tail-continuation`, frontmatter: {} }, { sourceId: 'default' });
      // The digest is read through the dispatch layer, as the read-privacy tests do, so the caller's access record
      // (the read policy the guard resolves) is in scope exactly as a real remote call's is.
      const remote = (a: Auth) => ({ remote: true, transport: 'http', auth: a, sourceId: 'default', takesHoldersAllowList: ['world'] }) as never;
      const get = async (a: Auth, params: Record<string, unknown>) => {
        const out = await dispatchToolCall(engine, 'get_page', params, remote(a));
        return { isError: out.isError === true, body: JSON.parse(String(out.content[0]!.text)) as Record<string, unknown> };
      };
      // The unlisted reader gets no digest: the tail cites a page she cannot read.
      const denied = await get(await memberAuth(CAROL), { slug: TARGET, body: 'none' });
      expect(denied.isError).toBe(false);
      expect((denied.body.size as Record<string, unknown> | undefined)?.tail_sha256).toBeUndefined();
      // A reader who can read the cited page keeps the digest.
      const allowed = await get(await memberAuth(DANA), { slug: TARGET, body: 'none' });
      expect(allowed.isError).toBe(false);
      expect(String((allowed.body.size as Record<string, unknown> | undefined)?.tail_sha256)).toMatch(/^[0-9a-f]{64}$/);
    });
  }, 180_000);
}
