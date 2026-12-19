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
import { hostIdFor } from '../src/core/persistence/identity.ts';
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
});
