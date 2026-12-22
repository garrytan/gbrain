/**
 * Regression suite for #12876: `remember` linking an unattributed fact to a nonexistent entity slug
 * must not retire a file-backed holding page row in the database without updating its file on disk.
 *
 * Covers:
 * - Default non-strict source (`sync.write_through=true`): implicit link (`activeUnlinkedCopy`) and
 *   explicit `replaces` attach the source worktree so `memory/unattributed.md` is struck atomically,
 *   preserving `write_through: { written: false, skipped: 'entity_page_missing' }` and the
 *   `entity_page_missing` notice, and keeping subsequent unattributed `remember` calls unblocked.
 * - Parity across `sync.write_through=off` and `subagent_sandbox` on both non-strict and
 *   `canonical_git=true` sources (refuse when the holding page is file-backed; allow when DB-only).
 * - Strict `canonical_git=true` holding-page and folder-holding-page linking.
 * - Fail-closed TOCTOU guards in `prepareFenceRowRetirement` and `publishMutation` when
 *   `source_path !== null && !row.worktree_id` (concurrent unattributed write / `replaces`),
 *   without breaking legitimate mirror, detached, unbound DB-only, or unbound connector pages.
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import type { Notice } from '../src/core/agent-output.ts';
import { operationsByName } from '../src/core/operations.ts';
import { admitWrite, claimNextWrite } from '../src/core/persistence/journal.ts';
import { disposePersistenceConsumer, waitForWrite } from '../src/core/persistence/service.ts';
import { submissionAuthority } from '../src/core/persistence/authority.ts';
import { initializeLocalPersistence, requestPrincipalForContext } from '../src/core/persistence/page-mutations.ts';
import { prepareMemoryMutation } from '../src/core/persistence/memory-prepare.ts';
import { publishMutation, type CompanionPage, type PreparedMutation } from '../src/core/persistence/coordinator.ts';
import { retireConnectorFacts } from '../src/core/persistence/connector-fact-retirement.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { proposeRevision } from '../src/core/access/policy.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { hostIdFor } from '../src/core/persistence/identity.ts';
import { getWorktreeBinding } from '../src/core/persistence/ownership.ts';
import { durableGitRepo, git } from './helpers/git-publication.ts';
import { managedBrain, settleManagedGitEffects, type ManagedBrain } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const HOLD = 'memory/unattributed';
const HOLD_FILE = 'memory/unattributed.md';
const PAGELESS = 'projects/garden-shed';
const PAGELESS_REPLACE = 'projects/tool-bench';
const NOTICE = 'entity_page_missing';

const gitRepo = ({ root }: { root: string }) => {
  writeFileSync(join(root, '.gitignore'), '\n');
  durableGitRepo(root, ['.gitignore']);
};

const withNotices = (base: OperationContext) => {
  const notices: Notice[] = [];
  return { notices, ctx: { ...base, emitNotice: (n: Notice | null | undefined) => { if (n) notices.push(n); } } as OperationContext };
};

const call = (ctx: OperationContext, name: string, params: Record<string, unknown>) =>
  operationsByName[name]!.handler(ctx, { request_id: randomUUID(), wait_ms: 30_000, ...params }) as Promise<Record<string, any>>;

const setStrict = (engine: BrainEngine) =>
  engine.executeRaw(`UPDATE sources SET config = config || '{"canonical":"git"}'::jsonb WHERE id='default'`);

const unbind = async (engine: BrainEngine) => {
  await engine.executeRaw(`DELETE FROM persistence_source_bindings WHERE source_id='default'`);
  await engine.setConfig('persistence.database_only_sources', JSON.stringify(['default']));
};

for (const backend of testBackends()) describe(`[${backend}] remember companion worktree drift (#12876)`, () => {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

  for (const kind of ['folder', 'git'] as const) {
    test(`non-strict (${kind}): linking unattributed fact to nonexistent entity updates memory/unattributed.md, keeps entity_page_missing receipt/notice, and does not wedge`, () => managedBrain(async ({ engine, ctx, root }) => {
      const claim1 = 'Garden shed roof uses corrugated steel.';
      const claim2 = 'Garden shed door latch is brass.';

      const unlinked = await call(ctx, 'remember', { fact: claim1, kind: 'fact', provenance: 'repro-test', visibility: 'world', infer_entity: false });
      expect(unlinked).toMatchObject({ state: 'committed', entity_slug: null, page: HOLD });
      expect(unlinked.hint).toContain('entity');
      expect(readFileSync(join(root, HOLD_FILE), 'utf8')).toContain(`| 1 | ${claim1} |`);

      const tracked = withNotices(ctx);
      const linked = await call(tracked.ctx, 'remember', { fact: claim1, kind: 'fact', entity: PAGELESS, provenance: 'repro-test', visibility: 'world' });
      expect(linked).toMatchObject({
        state: 'committed',
        status: 'superseded',
        superseded_fact_id: String(unlinked.id),
        entity_slug: PAGELESS,
        write_through: { written: false, skipped: NOTICE },
      });
      expect(linked).not.toHaveProperty('page');

      const receipt = await call(ctx, 'get_write_request', { request_id: linked.request_id });
      expect(receipt.outcome.write_through).toEqual({ written: false, skipped: NOTICE });

      if (kind === 'git') {
        const missing = tracked.notices.filter(n => n.code === NOTICE);
        expect(missing).toHaveLength(1);
        expect(missing[0]).toMatchObject({ user_message: expect.stringContaining(PAGELESS), fix: { ask_user: true } });
      } else {
        expect(tracked.notices.filter(n => n.code === NOTICE)).toHaveLength(0);
      }

      const diskAfterLink = readFileSync(join(root, HOLD_FILE), 'utf8');
      expect(diskAfterLink).toContain(`~~${claim1}~~`);
      expect(diskAfterLink).toContain(`linked to ${PAGELESS}`);

      if (kind === 'git') {
        await settleManagedGitEffects(engine);
        expect(git(root, 'status', '--porcelain', '--', HOLD_FILE)).toBe('');
      }

      const next = await call(ctx, 'remember', { fact: claim2, kind: 'fact', provenance: 'repro-test', visibility: 'world', infer_entity: false });
      expect(next).toMatchObject({ state: 'committed', status: 'inserted', entity_slug: null, page: HOLD });
      const diskAfterSecond = readFileSync(join(root, HOLD_FILE), 'utf8');
      expect(diskAfterSecond).toContain(`~~${claim1}~~`);
      expect(diskAfterSecond).toContain(`| 2 | ${claim2} |`);
    }, { databaseUrl, ...(kind === 'git' ? { setup: gitRepo } : {}) }), 180_000);
  }

  test('non-strict (git): explicit replaces of unattributed fact onto nonexistent entity strikes disk, preserves receipt/notice, and does not wedge', () => managedBrain(async ({ engine, ctx, root }) => {
    const claim1 = 'Tool bench frame uses white oak.';
    const claim1Updated = 'Tool bench frame uses kiln-dried white oak.';
    const claim2 = 'Tool bench vise is mounted on the left.';

    const unlinked = await call(ctx, 'remember', { fact: claim1, kind: 'fact', provenance: 'repro-test', visibility: 'world', infer_entity: false });
    expect(unlinked).toMatchObject({ state: 'committed', page: HOLD });

    const tracked = withNotices(ctx);
    const linked = await call(tracked.ctx, 'remember', {
      fact: claim1Updated,
      kind: 'fact',
      entity: PAGELESS_REPLACE,
      replaces: String(unlinked.id),
      provenance: 'repro-test',
      visibility: 'world',
    });
    expect(linked).toMatchObject({
      state: 'committed',
      status: 'superseded',
      superseded_fact_id: String(unlinked.id),
      replaced_by_caller: true,
      entity_slug: PAGELESS_REPLACE,
      write_through: { written: false, skipped: NOTICE },
    });
    expect(linked).not.toHaveProperty('page');
    expect(tracked.notices.filter(n => n.code === NOTICE)).toHaveLength(1);

    const disk = readFileSync(join(root, HOLD_FILE), 'utf8');
    expect(disk).toContain(`~~${claim1}~~`);
    expect(disk).toContain(`linked to ${PAGELESS_REPLACE}`);

    await settleManagedGitEffects(engine);
    const next = await call(ctx, 'remember', { fact: claim2, kind: 'fact', provenance: 'repro-test', visibility: 'world', infer_entity: false });
    expect(next).toMatchObject({ state: 'committed', page: HOLD });
  }, { databaseUrl, setup: gitRepo }), 180_000);

  for (const mode of ['non-strict', 'strict'] as const) {
    test(`${mode}: sync.write_through=off refuses linking a file-backed holding row and still allows linking a DB-only holding row`, () => managedBrain(async ({ engine, ctx, root }) => {
      if (mode === 'strict') await setStrict(engine);
      const claim1 = 'Workshop heater runs on propane.';
      const claim2 = 'Workshop lights are LED strips.';
      const unlinked = await call(ctx, 'remember', { fact: claim1, kind: 'fact', provenance: 'repro-test', visibility: 'world', infer_entity: false });
      const beforeDisk = readFileSync(join(root, HOLD_FILE), 'utf8');

      await engine.setConfig('sync.write_through', 'false');
      const implicitRefused = await call(ctx, 'remember', { fact: claim1, kind: 'fact', entity: PAGELESS, provenance: 'repro-test', visibility: 'world' })
        .catch((error: { code?: string; detail?: string }) => error);
      expect({ code: implicitRefused.code, detail: implicitRefused.detail }).toEqual({ code: 'unavailable', detail: 'sync_write_through_off' });

      const replaceRefused = await call(ctx, 'remember', { fact: 'Workshop heater runs on natural gas.', kind: 'fact', entity: PAGELESS, replaces: String(unlinked.id), provenance: 'repro-test', visibility: 'world' })
        .catch((error: { code?: string; detail?: string }) => error);
      expect({ code: replaceRefused.code, detail: replaceRefused.detail }).toEqual({ code: 'unavailable', detail: 'sync_write_through_off' });

      expect(readFileSync(join(root, HOLD_FILE), 'utf8')).toBe(beforeDisk);
      const [activeRow] = await engine.executeRaw<{ active: boolean }>('SELECT expired_at IS NULL AS active FROM facts WHERE id=$1', [Number(unlinked.id)]);
      expect(activeRow!.active).toBe(true);

      // Re-enabling write_through keeps memory/unattributed healthy with zero drift.
      await engine.setConfig('sync.write_through', 'true');
      const next = await call(ctx, 'remember', { fact: claim2, kind: 'fact', provenance: 'repro-test', visibility: 'world', infer_entity: false });
      expect(next).toMatchObject({ state: 'committed', page: HOLD });
    }, { databaseUrl, setup: gitRepo }), 180_000);

    test(`${mode}: subagent_sandbox refuses linking a file-backed holding row without drifting memory/unattributed.md`, () => managedBrain(async ({ engine, ctx, root }) => {
      if (mode === 'strict') await setStrict(engine);
      const claim1 = 'Subagent sandbox test claim one.';
      const claim2 = 'Main session follow-up claim two.';
      const unlinked = await call(ctx, 'remember', { fact: claim1, kind: 'fact', provenance: 'repro-test', visibility: 'world', infer_entity: false });
      const beforeDisk = readFileSync(join(root, HOLD_FILE), 'utf8');
      const sandboxCtx = { ...ctx, viaSubagent: true, subagentId: 7 } as OperationContext;

      const implicitRefused = await call(sandboxCtx, 'remember', { fact: claim1, kind: 'fact', entity: 'wiki/agents/7/scratch-plan', provenance: 'repro-test', visibility: 'world' })
        .catch((error: { code?: string; detail?: string }) => error);
      expect({ code: implicitRefused.code, detail: implicitRefused.detail }).toEqual({ code: 'scope_denied', detail: 'subagent_sandbox' });

      const replaceRefused = await call(sandboxCtx, 'remember', { fact: 'Subagent updated claim.', kind: 'fact', entity: 'wiki/agents/7/scratch-plan', replaces: String(unlinked.id), provenance: 'repro-test', visibility: 'world' })
        .catch((error: { code?: string; detail?: string }) => error);
      expect({ code: replaceRefused.code, detail: replaceRefused.detail }).toEqual({ code: 'scope_denied', detail: 'subagent_sandbox' });

      expect(readFileSync(join(root, HOLD_FILE), 'utf8')).toBe(beforeDisk);
      const [activeRow] = await engine.executeRaw<{ active: boolean }>('SELECT expired_at IS NULL AS active FROM facts WHERE id=$1', [Number(unlinked.id)]);
      expect(activeRow!.active).toBe(true);

      const next = await call(ctx, 'remember', { fact: claim2, kind: 'fact', provenance: 'repro-test', visibility: 'world', infer_entity: false });
      expect(next).toMatchObject({ state: 'committed', page: HOLD });
    }, { databaseUrl, setup: gitRepo }), 180_000);
  }

  test('DB-only memory/unattributed (source_path IS NULL) still allows linking under sync.write_through=off and subagent_sandbox', () => managedBrain(async ({ engine, ctx }) => {
    await engine.setConfig('sync.write_through', 'false');
    const claimA = 'DB-only unattributed claim alpha.';
    const claimB = 'DB-only unattributed claim beta.';
    const a = await call(ctx, 'remember', { fact: claimA, kind: 'fact', provenance: 'repro-test', visibility: 'world', infer_entity: false });
    const b = await call(ctx, 'remember', { fact: claimB, kind: 'fact', provenance: 'repro-test', visibility: 'world', infer_entity: false });
    const snap = await engine.readPageSnapshot(HOLD, { sourceId: 'default' });
    expect(snap?.page.source_path).toBeNull();

    const linkedOff = await call(ctx, 'remember', { fact: claimA, kind: 'fact', entity: PAGELESS, provenance: 'repro-test', visibility: 'world' });
    expect(linkedOff).toMatchObject({ state: 'committed', status: 'superseded', superseded_fact_id: String(a.id), write_through: { written: false, skipped: 'disabled_by_config' } });

    await engine.setConfig('sync.write_through', 'true');
    const sandboxCtx = { ...ctx, viaSubagent: true, subagentId: 7 } as OperationContext;
    const linkedSub = await call(sandboxCtx, 'remember', { fact: claimB, kind: 'fact', entity: 'wiki/agents/7/db-only-note', provenance: 'repro-test', visibility: 'world' });
    expect(linkedSub).toMatchObject({ state: 'committed', status: 'superseded', superseded_fact_id: String(b.id), write_through: { written: false, skipped: 'subagent_sandbox' } });
  }, { databaseUrl, setup: gitRepo }), 180_000);

  test('strict (canonical_git=true): linking unattributed fact to nonexistent entity commits cleanly in Git and keeps unattributed writes working', () => managedBrain(async ({ engine, ctx, root }) => {
    await setStrict(engine);
    const claim1 = 'Strict mode claim one for holding link.';
    const claim2 = 'Strict mode claim two after holding link.';
    const unlinked = await call(ctx, 'remember', { fact: claim1, kind: 'fact', provenance: 'repro-test', visibility: 'world', infer_entity: false });
    const linked = await call(ctx, 'remember', { fact: claim1, kind: 'fact', entity: PAGELESS, provenance: 'repro-test', visibility: 'world' });
    expect(linked).toMatchObject({
      state: 'committed',
      status: 'superseded',
      superseded_fact_id: String(unlinked.id),
      page: HOLD,
      write_through: { written: true, held_for: PAGELESS },
    });
    const headText = git(root, 'show', `HEAD:${HOLD_FILE}`);
    expect(headText).toContain(`~~${claim1}~~`);
    expect(headText).toContain(`| 2 | ${claim1} |`);
    expect(headText).toContain(PAGELESS);

    const next = await call(ctx, 'remember', { fact: claim2, kind: 'fact', provenance: 'repro-test', visibility: 'world', infer_entity: false });
    expect(next).toMatchObject({ state: 'committed', page: HOLD });
  }, { databaseUrl, setup: gitRepo }), 180_000);

  test('TOCTOU fail-closed: worktree-less remember admitted before concurrent unattributed write (and replaces) refuses without drifting disk', () => managedBrain(async ({ engine, ctx, root }) => {
    await initializeLocalPersistence(ctx);
    const principal = await requestPrincipalForContext(ctx);
    const [source] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation::text AS incarnation FROM sources WHERE id=$1', ['default']);
    const claim = 'Concurrent unattributed race claim.';
    const authority = await submissionAuthority(ctx, 'remember', 'default', source!.incarnation, PAGELESS);
    authority.databaseOnlyReason = 'entity_page_missing';

    // An unattributed remember commits file-backed memory/unattributed.md.
    const unlinked = await call(ctx, 'remember', { fact: claim, kind: 'fact', provenance: 'repro-test', visibility: 'world', infer_entity: false });
    const beforeDisk = readFileSync(join(root, HOLD_FILE), 'utf8');
    const beforeSnap = (await engine.readPageSnapshot(HOLD, { sourceId: 'default' }))!;

    // 1. Simulate a worktree-less remember admitted before the concurrent unattributed write landed, executed by the real consumer.
    const implicitRow = await admitWrite(ctx.engine, {
      principal,
      operation: 'remember',
      sourceId: 'default',
      sourceIncarnation: source!.incarnation,
      slug: PAGELESS,
      pageId: null,
      requestId: randomUUID(),
      callerIntent: { fact: claim, kind: 'fact', entity: PAGELESS, provenance: 'repro-test', visibility: 'world' },
      intent: { fact: claim, kind: 'fact', entity: PAGELESS, entity_slug: PAGELESS, fence: false, valid_from: null, valid_until: null, visibility: 'world', provenance: 'repro-test' },
      authority,
      worktreeId: null,
      topologyGeneration: null,
      deferrable: true,
    });
    const settledImplicit = await waitForWrite(engine, implicitRow, ctx.config, 30_000);
    expect(settledImplicit.state).toBe('conflict');
    expect(settledImplicit.error_code).toBe('source_changed');

    // 2. Explicit replaces admitted without a worktree also fails closed through the real consumer.
    const replaceRow = await admitWrite(ctx.engine, {
      principal,
      operation: 'remember',
      sourceId: 'default',
      sourceIncarnation: source!.incarnation,
      slug: PAGELESS,
      pageId: null,
      requestId: randomUUID(),
      callerIntent: { fact: `${claim} (updated)`, kind: 'fact', entity: PAGELESS, replaces: String(unlinked.id), provenance: 'repro-test', visibility: 'world' },
      intent: { fact: `${claim} (updated)`, kind: 'fact', entity: PAGELESS, entity_slug: PAGELESS, replaces: String(unlinked.id), fence: false, valid_from: null, valid_until: null, visibility: 'world', provenance: 'repro-test' },
      authority,
      worktreeId: null,
      topologyGeneration: null,
      deferrable: true,
    });
    const settledReplace = await waitForWrite(engine, replaceRow, ctx.config, 30_000);
    expect(settledReplace.state).toBe('conflict');
    expect(settledReplace.error_code).toBe('source_changed');

    // 3. Direct prepareMemoryMutation and under-lock publishMutation guards both refuse without mutating DB or disk.
    await disposePersistenceConsumer(engine);
    const directReqId = randomUUID();
    await admitWrite(ctx.engine, {
      principal,
      operation: 'remember',
      sourceId: 'default',
      sourceIncarnation: source!.incarnation,
      slug: PAGELESS,
      pageId: null,
      requestId: directReqId,
      callerIntent: { fact: claim, kind: 'fact', entity: PAGELESS, provenance: 'repro-test', visibility: 'world' },
      intent: { fact: claim, kind: 'fact', entity: PAGELESS, entity_slug: PAGELESS, fence: false, valid_from: null, valid_until: null, visibility: 'world', provenance: 'repro-test' },
      authority,
      worktreeId: null,
      topologyGeneration: null,
      deferrable: true,
    });
    const claimed = await claimNextWrite(engine, hostIdFor(engine), 30_000);
    expect(claimed?.request_id).toBe(directReqId);
    await expect(prepareMemoryMutation(engine, claimed!, ctx.config)).rejects.toMatchObject({ code: 'source_changed', detail: 'worktree_required' });

    const fakeCompanion: CompanionPage = {
      slug: HOLD,
      pageId: beforeSnap.page.id,
      observedRevision: beforeSnap.revision,
      apply: async () => undefined,
    };
    const fakePrepared: PreparedMutation = {
      observedRevision: null,
      companions: [fakeCompanion],
      apply: async () => ({ id: '999', status: 'inserted' }),
    };
    const published = await publishMutation(engine, claimed!, fakePrepared);
    expect(published.state).toBe('conflict');
    expect(published.error_code).toBe('source_changed');

    // Disk and DB remain completely untouched and consistent.
    expect(readFileSync(join(root, HOLD_FILE), 'utf8')).toBe(beforeDisk);
    const afterSnap = (await engine.readPageSnapshot(HOLD, { sourceId: 'default' }))!;
    expect(afterSnap.revision).toBe(beforeSnap.revision);
    const [activeRow] = await engine.executeRaw<{ active: boolean }>('SELECT expired_at IS NULL AS active FROM facts WHERE id=$1', [Number(unlinked.id)]);
    expect(activeRow!.active).toBe(true);

    // Resubmitting with a fresh request_id now binds the worktree and succeeds cleanly.
    const retried = await call(ctx, 'remember', { fact: claim, kind: 'fact', entity: PAGELESS, provenance: 'repro-test', visibility: 'world' });
    expect(retried).toMatchObject({ state: 'committed', status: 'superseded', superseded_fact_id: String(unlinked.id), write_through: { written: false, skipped: NOTICE } });
    expect(readFileSync(join(root, HOLD_FILE), 'utf8')).toContain(`~~${claim}~~`);
  }, { databaseUrl, setup: gitRepo }), 180_000);

  test('unbound source refuses file-backed companion retirement, while bound read-only mirror and unbound connector keep DB-only working', () => managedBrain(async ({ engine, ctx, root }) => {
    const claimMirror = 'Mirror claim stays DB-only.';
    const unlinkedMirror = await call(ctx, 'remember', { fact: claimMirror, kind: 'fact', provenance: 'repro-test', visibility: 'world', infer_entity: false });
    const mirrorDiskBefore = readFileSync(join(root, HOLD_FILE), 'utf8');

    // Bound read-only mirror: never writes to mirror checkout; linking succeeds DB-only without touching disk.
    await engine.executeRaw(`UPDATE sources SET config = config || '{"mirror_read_only":"true"}'::jsonb WHERE id='default'`);
    const linkedMirror = await call(ctx, 'remember', { fact: claimMirror, kind: 'fact', entity: PAGELESS, provenance: 'repro-test', visibility: 'world' });
    expect(linkedMirror).toMatchObject({ state: 'committed', status: 'superseded', superseded_fact_id: String(unlinkedMirror.id) });
    expect(readFileSync(join(root, HOLD_FILE), 'utf8')).toBe(mirrorDiskBefore);

    // Clear mirror flag, create a fresh file-backed unattributed fact, then unbind source: must refuse unbound_source.
    await engine.executeRaw(`UPDATE sources SET config = config - 'mirror_read_only' WHERE id='default'`);
    const claimUnbound = 'Unbound source file-backed claim.';
    const snap = (await engine.readPageSnapshot(HOLD, { sourceId: 'default' }))!;
    // Re-align disk with DB so the next file-backed unattributed save succeeds before unbinding.
    writeFileSync(join(root, HOLD_FILE), (await import('../src/core/markdown.ts')).serializePageToMarkdown(snap.page, snap.tags));
    const unlinkedUnbound = await call(ctx, 'remember', { fact: claimUnbound, kind: 'fact', provenance: 'repro-test', visibility: 'world', infer_entity: false });
    const unboundDiskBefore = readFileSync(join(root, HOLD_FILE), 'utf8');
    await unbind(engine);
    await engine.setConfig('persistence.unbound_write', 'database_only');

    const refused = await call(ctx, 'remember', { fact: claimUnbound, kind: 'fact', entity: PAGELESS, provenance: 'repro-test', visibility: 'world' })
      .catch((error: { code?: string; detail?: string }) => error);
    expect({ code: refused.code, detail: refused.detail }).toEqual({ code: 'unavailable', detail: 'unbound_source' });
    expect(readFileSync(join(root, HOLD_FILE), 'utf8')).toBe(unboundDiskBefore);
    const [stillActive] = await engine.executeRaw<{ active: boolean }>('SELECT expired_at IS NULL AS active FROM facts WHERE id=$1', [Number(unlinkedUnbound.id)]);
    expect(stillActive!.active).toBe(true);

    // Unbound connector source keeps DB-only companion retirement working.
    await engine.executeRaw(`UPDATE sources SET config = config || '{"kind":"google"}'::jsonb WHERE id='default'`);
    const linkedConnector = await call(ctx, 'remember', { fact: claimUnbound, kind: 'fact', entity: PAGELESS, provenance: 'repro-test', visibility: 'world' });
    expect(linkedConnector).toMatchObject({ state: 'committed', status: 'superseded', superseded_fact_id: String(unlinkedUnbound.id) });
    expect(readFileSync(join(root, HOLD_FILE), 'utf8')).toBe(unboundDiskBefore);
  }, { databaseUrl, setup: gitRepo }), 180_000);

  test('forget on DB-only entity fact succeeds under sync.write_through=off and subagent_sandbox when plan.slugs includes a file-backed lock-only page', () => managedBrain(async ({ engine, ctx }) => {
    const provenancePage = 'wiki/agents/12/garden-log';
    const created = await call(ctx, 'put_page', {
      slug: provenancePage,
      title: 'Garden Log',
      type: 'note',
      content: ['---', 'title: Garden Log', 'type: note', '---', '', 'Mentions garden shed.'].join('\n'),
    });
    expect(created.state).toBe('committed');

    // Insert DB-only facts for PAGELESS whose source_markdown_slug points at the file-backed provenance page
    // (plan.subject is PAGELESS, not provenancePage, so provenancePage is a lock-only non-struck companion in forget).
    const [factA, factB] = await engine.transaction(async tx => {
      await tx.executeRaw("SELECT set_config('gbrain.write_sources', '[\"default\"]', true)");
      const [a] = await tx.executeRaw<{ id: number }>(
        `INSERT INTO facts (source_id, entity_slug, source_markdown_slug, fact, kind, visibility, confidence, source)
         VALUES ('default', $1, $2, 'Shed roof is cedar.', 'fact', 'world', 1, 'repro-test') RETURNING id`,
        [PAGELESS, provenancePage],
      );
      const [b] = await tx.executeRaw<{ id: number }>(
        `INSERT INTO facts (source_id, entity_slug, source_markdown_slug, fact, kind, visibility, confidence, source)
         VALUES ('default', $1, $2, 'Shed door is pine.', 'fact', 'world', 1, 'repro-test') RETURNING id`,
        ['wiki/agents/12/garden-shed', provenancePage],
      );
      return [a, b] as const;
    });

    await engine.setConfig('sync.write_through', 'false');
    const forgottenOff = await call(ctx, 'forget', { id: String(factA!.id), reason: 'outdated' });
    expect(forgottenOff.state).toBe('committed');

    await engine.setConfig('sync.write_through', 'true');
    const sandboxCtx = { ...ctx, viaSubagent: true, subagentId: 12 } as OperationContext;
    const forgottenSandbox = await call(sandboxCtx, 'forget', { id: String(factB!.id), reason: 'outdated' });
    expect(forgottenSandbox.state).toBe('committed');
  }, { databaseUrl, setup: gitRepo }), 180_000);

  test('no-repo source with historical source_path on memory/unattributed links cleanly without worktree_required loop', () => managedBrain(async ({ engine, ctx, root }) => {
    const claim = 'Cloud copy claim with historical source_path.';
    const unlinked = await call(ctx, 'remember', { fact: claim, kind: 'fact', provenance: 'repro-test', visibility: 'world', infer_entity: false });
    expect(unlinked.state).toBe('committed');

    // Simulate a hosted/cloud DB copy whose local_path and sync.repo_path were unset and worktree unbound.
    await unbind(engine);
    await engine.transaction(async tx => {
      await tx.executeRaw("SELECT set_config('gbrain.topology_change', 'on', true)");
      await tx.executeRaw(`UPDATE sources SET local_path=NULL WHERE id='default'`);
      await tx.executeRaw(`DELETE FROM config WHERE key='sync.repo_path'`);
    });
    const beforeDisk = readFileSync(join(root, HOLD_FILE), 'utf8');

    const linked = await call(ctx, 'remember', { fact: claim, kind: 'fact', entity: PAGELESS, provenance: 'repro-test', visibility: 'world' });
    expect(linked).toMatchObject({ state: 'committed', status: 'superseded', superseded_fact_id: String(unlinked.id), write_through: { written: false, skipped: 'no_repo_configured' } });
    expect(readFileSync(join(root, HOLD_FILE), 'utf8')).toBe(beforeDisk);
  }, { databaseUrl, setup: gitRepo }), 180_000);

  test('retireConnectorFacts on file-backed entity page still succeeds DB-only under sync.write_through=off', () => managedBrain(async ({ engine, ctx, root }) => {
    const personSlug = 'people/alice-example';
    await call(ctx, 'put_page', {
      slug: personSlug,
      title: 'Alice Example',
      type: 'person',
      content: ['---', 'title: Alice Example', 'type: person', '---', '', 'Bio.'].join('\n'),
    });
    const remembered = await call(ctx, 'remember', {
      fact: 'Alice Example works at Acme Example.',
      kind: 'fact',
      entity: personSlug,
      provenance: 'apple-contacts:test-src',
      visibility: 'world',
    });
    expect(remembered.state).toBe('committed');
    const diskBefore = readFileSync(join(root, 'people/alice-example.md'), 'utf8');

    await engine.setConfig('sync.write_through', 'false');
    const retired = await retireConnectorFacts(engine, 'default', personSlug, {
      factSource: 'apple-contacts:test-src',
      factIds: [Number(remembered.id)],
      note: 'contact removed',
    });
    expect(retired.facts_retired).toBe(1);
    expect(readFileSync(join(root, 'people/alice-example.md'), 'utf8')).toBe(diskBefore);
    const [row] = await engine.executeRaw<{ expired: boolean }>('SELECT expired_at IS NOT NULL AS expired FROM facts WHERE id=$1', [Number(remembered.id)]);
    expect(row!.expired).toBe(true);
  }, { databaseUrl, setup: gitRepo }), 180_000);

  test('inferred entity linking an existing file-backed holding claim falls back to unattributed under sync.write_through=off and subagent_sandbox', () => managedBrain(async ({ engine, ctx, root }) => {
    const personSlug = 'people/alice-example';
    await call(ctx, 'put_page', {
      slug: personSlug,
      title: 'Alice Example',
      type: 'person',
      content: ['---', 'title: Alice Example', 'type: person', '---', '', 'Bio.'].join('\n'),
    });
    const claim = 'Alice Example prefers oat milk.';
    const unlinked = await call(ctx, 'remember', { fact: claim, kind: 'fact', provenance: 'repro-test', visibility: 'world', infer_entity: false });
    expect(unlinked.state).toBe('committed');
    const beforeDisk = readFileSync(join(root, HOLD_FILE), 'utf8');

    // Under sync.write_through=off, inferred entity must fall back to unattributed save (dedup) rather than refusing.
    await engine.setConfig('sync.write_through', 'false');
    const offRes = await call(ctx, 'remember', { fact: claim, kind: 'fact', provenance: 'repro-test', visibility: 'world' });
    expect(offRes.state).toBe('committed');
    expect(offRes.status).toBe('duplicate');
    expect(readFileSync(join(root, HOLD_FILE), 'utf8')).toBe(beforeDisk);

    // Under subagent_sandbox with an inferred entity inside the subagent prefix, resolveRememberCompanionBinding's
    // subagent_sandbox refusal must trigger the #5836 fallback to unattributed (refused by slug fence, never subagent_sandbox).
    await engine.setConfig('sync.write_through', 'true');
    await call(ctx, 'put_page', {
      slug: 'wiki/agents/15/bob-example',
      title: 'Bob Example',
      type: 'person',
      content: ['---', 'title: Bob Example', 'type: person', '---', '', 'Bio.'].join('\n'),
    });
    const claimBob = 'Bob Example prefers green tea.';
    await call(ctx, 'remember', { fact: claimBob, kind: 'fact', provenance: 'repro-test', visibility: 'world', infer_entity: false });
    const bobDiskBefore = readFileSync(join(root, HOLD_FILE), 'utf8');
    const sandboxCtx = { ...ctx, viaSubagent: true, subagentId: 15 } as OperationContext;
    const sandboxErr = await call(sandboxCtx, 'remember', { fact: claimBob, kind: 'fact', provenance: 'repro-test', visibility: 'world' })
      .catch((error: { code?: string; detail?: string; message?: string }) => error);
    expect(sandboxErr.code).toBe('scope_denied');
    expect(sandboxErr.detail).not.toBe('subagent_sandbox');
    expect(readFileSync(join(root, HOLD_FILE), 'utf8')).toBe(bobDiskBefore);

    // D1 privacy guard on inferred fallback: when memory/unattributed is restricted/private and fallback triggers under
    // sync.write_through=off, share: true must still be refused with share_target_restricted rather than bypassed.
    await engine.setConfig('sync.write_through', 'false');
    await engine.transaction(async tx => {
      await tx.executeRaw("SELECT set_config('gbrain.write_sources', '[\"default\"]', true)");
      await tx.executeRaw(`UPDATE pages SET frontmatter = COALESCE(frontmatter, '{}'::jsonb) || '{"visibility":"private"}'::jsonb WHERE source_id='default' AND slug=$1`, [HOLD]);
    });
    const shareRefused = await call(ctx, 'remember', { fact: claim, kind: 'fact', provenance: 'repro-test', share: true })
      .catch((error: { code?: string; reason?: string }) => error);
    expect({ code: shareRefused.code, reason: shareRefused.reason }).toEqual({ code: 'invalid_params', reason: 'share_target_restricted' });

    // Owner default-visibility inferred fallback onto restricted memory/unattributed reroutes privately to existing ownPage
    // without falsely firing ownerWorldRestricted (share_target_restricted), while explicit visibility "world" is still refused.
    await engine.setConfig('sync.write_through', 'true');
    await engine.transaction(async tx => {
      await tx.executeRaw("SELECT set_config('gbrain.write_sources', '[\"default\"]', true)");
      await tx.executeRaw(`UPDATE pages SET frontmatter = COALESCE(frontmatter, '{}'::jsonb) - 'visibility' WHERE source_id='default' AND slug=$1`, [HOLD]);
    });
    await addMember(engine, 'owner-example');
    await setOwner(engine, 'owner-example');
    await call(ctx, 'put_page', {
      slug: 'memory/members/owner-example',
      title: 'Owner Example',
      type: 'note',
      content: ['---', 'title: Owner Example', 'type: note', 'readable_by: [owner-example]', '---', '', 'Private owner notes.'].join('\n'),
    });
    const minted = await mintLegacyToken(engine, { name: 'owner-tok', scopes: ['read', 'write', 'admin'], takesHolders: ['world'] });
    await bindCredential(engine, { kind: 'token', id: minted.id }, { member: 'owner-example' });
    const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
    const ownerAuth = await provider.verifyAccessToken(minted.token) as unknown as OperationContext['auth'];

    const ownerClaim = 'Alice Example drinks matcha.';
    const remoteUnlinked = await call({ ...ctx, remote: true }, 'remember', { fact: ownerClaim, kind: 'fact', provenance: 'repro-test', visibility: 'world', infer_entity: false });
    expect(remoteUnlinked.state).toBe('committed');
    await proposeRevision(engine, 'default', [{ id: 'mem-owner', prefix: HOLD, readable_by: ['member:owner-example'], covers_derived: false }], { origin: 'test' } as never);
    await engine.setConfig('sync.write_through', 'false');

    const rerouted = await dispatchToolCall(engine, 'remember', { fact: ownerClaim, kind: 'fact', provenance: 'repro-test', request_id: randomUUID() },
      { remote: true, transport: 'http', auth: ownerAuth, sourceId: 'default', takesHoldersAllowList: ['world'] });
    expect(rerouted.isError).not.toBe(true);
    const reroutedBody = JSON.parse(rerouted.content[0]!.text) as Record<string, unknown>;
    expect(reroutedBody).toMatchObject({ page: 'memory/members/owner-example', visibility: 'private' });

    const explicitWorld = await dispatchToolCall(engine, 'remember', { fact: ownerClaim, kind: 'fact', provenance: 'repro-test', visibility: 'world', request_id: randomUUID() },
      { remote: true, transport: 'http', auth: ownerAuth, sourceId: 'default', takesHoldersAllowList: ['world'] });
    expect(explicitWorld.isError).toBe(true);
    const explicitWorldBody = JSON.parse(explicitWorld.content[0]!.text) as Record<string, unknown>;
    expect(explicitWorldBody.code).toBe('invalid_params');
    expect(String(explicitWorldBody.message)).toContain('cannot share a fact on memory/unattributed');
  }, { databaseUrl, setup: gitRepo }), 180_000);

  test('remote=true companion linking, unbound_source host-path non-disclosure, mirror TOCTOU flip, and trust-guarded early return', () => managedBrain(async ({ engine, ctx, root }) => {
    const remoteCtx: OperationContext = { ...ctx, remote: true };
    const claimRemote = 'Remote caller linked claim.';
    const unlinked = await call(remoteCtx, 'remember', { fact: claimRemote, kind: 'fact', provenance: 'repro-test', visibility: 'world', infer_entity: false });
    expect(unlinked.state).toBe('committed');

    // 1. Bound remote=true companion link strikes disk cleanly.
    const linked = await call(remoteCtx, 'remember', { fact: claimRemote, kind: 'fact', entity: PAGELESS, provenance: 'repro-test', visibility: 'world' });
    expect(linked).toMatchObject({ state: 'committed', status: 'superseded', superseded_fact_id: String(unlinked.id) });
    expect(readFileSync(join(root, HOLD_FILE), 'utf8')).toContain(`~~${claimRemote}~~`);

    // 2. Trust-guarded early return: inferred write over user_said unlinked row does NOT supersede, so sync.write_through=off succeeds without refusing.
    const userClaim = 'User stated shed width is 12 feet.';
    const userRow = await call(ctx, 'remember', { fact: userClaim, kind: 'fact', provenance: 'repro-test', visibility: 'world', infer_entity: false, content_origin: 'user_said' });
    expect(userRow.state).toBe('committed');
    await engine.setConfig('sync.write_through', 'false');
    const guarded = await call(ctx, 'remember', { fact: userClaim, kind: 'fact', entity: PAGELESS, provenance: 'repro-test', visibility: 'world', content_origin: 'inferred' });
    expect(guarded.state).toBe('committed');
    expect(guarded.status).toBe('inserted');
    const [userRowStillActive] = await engine.executeRaw<{ active: boolean }>('SELECT expired_at IS NULL AS active FROM facts WHERE id=$1', [Number(userRow.id)]);
    expect(userRowStillActive!.active).toBe(true);
    await engine.setConfig('sync.write_through', 'true');

    // 3. Companion-only mirror_read_only TOCTOU flip between prepare and publish refuses without modifying disk.
    const mirrorClaim = 'Companion mirror TOCTOU claim.';
    const mirrorRow = await call(ctx, 'remember', { fact: mirrorClaim, kind: 'fact', provenance: 'repro-test', visibility: 'world', infer_entity: false });
    const mirrorDiskBefore = readFileSync(join(root, HOLD_FILE), 'utf8');
    await disposePersistenceConsumer(engine);
    const [src] = await engine.executeRaw<{ incarnation: string }>("SELECT incarnation FROM sources WHERE id='default'");
    const wt = await getWorktreeBinding(engine, 'default');
    const principal = await requestPrincipalForContext(ctx);
    const auth = await submissionAuthority(ctx, 'remember', 'default', src!.incarnation, PAGELESS);
    auth.databaseOnlyReason = 'entity_page_missing';
    const reqId = randomUUID();
    const intent = { fact: mirrorClaim, kind: 'fact', entity: PAGELESS, entity_slug: PAGELESS, provenance: 'repro-test', visibility: 'world', fence: false, valid_from: null, valid_until: null, session_id: null };
    await admitWrite(engine, {
      principal, operation: 'remember', sourceId: 'default', sourceIncarnation: src!.incarnation, slug: PAGELESS, pageId: null,
      requestId: reqId, callerIntent: intent, intent, authority: auth, worktreeId: wt!.worktree_id, topologyGeneration: wt!.topology_generation,
    });
    const claimed = await claimNextWrite(engine, hostIdFor(engine));
    const prepared = await prepareMemoryMutation(engine, claimed!, ctx.config);
    expect(prepared.target).not.toBe('skill_bundle');
    expect(prepared.file).toBeUndefined();
    const companions = prepared.target === 'skill_bundle' ? [] : prepared.companions ?? [];
    expect(companions.length).toBe(1);
    expect(companions[0]!.file).toBeDefined();
    await engine.executeRaw(`UPDATE sources SET config = config || '{"mirror_read_only":"true"}'::jsonb WHERE id='default'`);
    const pubMirror = await publishMutation(engine, claimed!, prepared);
    expect(pubMirror.state).toBe('conflict');
    expect(pubMirror.error_code).toBe('source_changed');
    expect(pubMirror.error_message).toContain('read-only mirror');
    expect(readFileSync(join(root, HOLD_FILE), 'utf8')).toBe(mirrorDiskBefore);
    await engine.executeRaw(`UPDATE sources SET config = config - 'mirror_read_only' WHERE id='default'`);

    // 4. Remote=true unbound_source refusal must NOT leak host local_path.
    await unbind(engine);
    await engine.setConfig('persistence.unbound_write', 'database_only');
    const refusedRemote = await call(remoteCtx, 'remember', { fact: mirrorClaim, kind: 'fact', entity: PAGELESS, provenance: 'repro-test', visibility: 'world' })
      .catch((error: { code?: string; detail?: string; message?: string; suggestion?: string }) => error);
    expect({ code: refusedRemote.code, detail: refusedRemote.detail }).toEqual({ code: 'unavailable', detail: 'unbound_source' });
    expect(`${refusedRemote.message ?? ''} ${refusedRemote.suggestion ?? ''}`).not.toContain(root);
  }, { databaseUrl, setup: gitRepo }), 180_000);

  test('typed-claim (claim_metric) upgrade on file-backed held row attaches worktree and enforces sync.write_through=off', () => managedBrain(async ({ engine, ctx, root }) => {
    // Seed strict held rows (entity_slug = PAGELESS/PAGELESS_REPLACE, source_markdown_slug = memory/unattributed), then drop canonical=git so target is DB-only.
    await setStrict(engine);
    const claimImplicit = 'Garden shed area is 120 sqft.';
    const claimExplicit = 'Tool bench width is 6 feet.';
    const heldImplicit = await call(ctx, 'remember', { fact: claimImplicit, kind: 'fact', entity: PAGELESS, provenance: 'repro-test', visibility: 'world' });
    const heldExplicit = await call(ctx, 'remember', { fact: claimExplicit, kind: 'fact', entity: PAGELESS_REPLACE, provenance: 'repro-test', visibility: 'world' });
    expect(heldImplicit.state).toBe('committed');
    expect(heldExplicit.state).toBe('committed');
    await settleManagedGitEffects(engine);
    await engine.executeRaw(`UPDATE sources SET config = config - 'canonical' WHERE id='default'`);

    // Under sync.write_through=off, typed-claim upgrade on file-backed held row must refuse at admission.
    await engine.setConfig('sync.write_through', 'false');
    const refusedImplicit = await call(ctx, 'remember', {
      fact: claimImplicit, kind: 'fact', entity: PAGELESS, provenance: 'repro-test', visibility: 'world',
      claim_metric: 'area', claim_value: 120, claim_unit: 'sqft',
    }).catch((error: { code?: string; detail?: string }) => error);
    expect({ code: refusedImplicit.code, detail: refusedImplicit.detail }).toEqual({ code: 'unavailable', detail: 'sync_write_through_off' });

    const refusedExplicit = await call(ctx, 'remember', {
      fact: claimExplicit, kind: 'fact', entity: PAGELESS_REPLACE, replaces: String(heldExplicit.id), provenance: 'repro-test', visibility: 'world',
      claim_metric: 'width', claim_value: 6, claim_unit: 'feet',
    }).catch((error: { code?: string; detail?: string }) => error);
    expect({ code: refusedExplicit.code, detail: refusedExplicit.detail }).toEqual({ code: 'unavailable', detail: 'sync_write_through_off' });

    // With write-through on, both implicit and explicit typed-claim upgrades attach worktree and strike disk cleanly.
    await engine.setConfig('sync.write_through', 'true');
    const upgradedImplicit = await call(ctx, 'remember', {
      fact: claimImplicit, kind: 'fact', entity: PAGELESS, provenance: 'repro-test', visibility: 'world',
      claim_metric: 'area', claim_value: 120, claim_unit: 'sqft',
    });
    expect(upgradedImplicit).toMatchObject({ state: 'committed', status: 'superseded', superseded_fact_id: String(heldImplicit.id) });
    expect(readFileSync(join(root, HOLD_FILE), 'utf8')).toContain(`~~${claimImplicit}~~`);

    const upgradedExplicit = await call(ctx, 'remember', {
      fact: claimExplicit, kind: 'fact', entity: PAGELESS_REPLACE, replaces: String(heldExplicit.id), provenance: 'repro-test', visibility: 'world',
      claim_metric: 'width', claim_value: 6, claim_unit: 'feet',
    });
    expect(upgradedExplicit).toMatchObject({ state: 'committed', status: 'superseded', superseded_fact_id: String(heldExplicit.id) });
    expect(readFileSync(join(root, HOLD_FILE), 'utf8')).toContain(`~~${claimExplicit}~~`);
  }, { databaseUrl, setup: gitRepo }), 180_000);
});
