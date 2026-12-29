/**
 * Clean-room regression suite for #13015: a live note Git-renamed onto the path of a
 * soft-deleted tombstone inside the retention window must move the live page onto the
 * destination slug (preserving page_id, attachments, raw_data, takes/grades, timeline,
 * links, and version history) while vacating the tombstone to `<slug>~purged-<id>`
 * with `source_path = NULL`.
 *
 * Covers:
 *  - Live level-triggered pass (sync-pass-run.ts) + discovery / dry-run (sync-discovery.ts)
 *  - Committed exact rename, committed edited (inexact) rename, working-tree rename
 *  - Tombstone with matching source_path, NULL source_path, and alternate extension (.mdx -> .md)
 *  - Streamed managed sync apply path (sync-streamed.ts)
 *  - Automatic cycle purge and consented purge-deleted preserving all live page rows
 *  - Repeated delete + rename onto the same slug (no several_tombstones / ~purged rebinding)
 *  - Belief ledger coverage enabled during rename onto tombstone (lock ordering + lifetime move)
 *  - Remote=true privacy lineage: slug_rename_history keeps derived atoms hidden after public reuse and scrubs on purge
 *  - Exact page access rule / pending coverage fail-closed hold (tombstone_access_rule) keeping live source alive vs folder rules succeeding
 *  - Purge-tracked slug stores (take_proposals, open_loops, core_edit_notices) moved onto ~purged-<id> and scrubbed on purge
 *  - User-deleted (delete_page) tombstone promotion (exact, edited, bulk delete-valve) while ordinary restores stay held
 *  - Held rename onto .mdx tombstone -> rename_held + frontmatterRepair apply vacating tombstone
 *  - Code-file exclusion, vacateTombstoneForRename onMissing guard, and resumed F6 pageId attribution (settleCarried)
 *  - Non-regression controls: ordinary tombstone revival with no rename; live-to-live slug collision
 *
 * PGLite always; PostgreSQL 16 with DATABASE_URL (test/postgres-unit-arms.txt).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import { enableBeliefLedger } from '../src/core/belief/coverage.ts';
import { applyApproved, previewApply, proposeRevision } from '../src/core/access/policy.ts';
import { withF6SyncCommittedTracker } from '../src/core/facts/f6-incremental.ts';
import { getWorktreeBinding } from '../src/core/persistence/ownership.ts';
import { purgeDeletedPagesCoordinated, purgeDeletedPagesForCycle } from '../src/core/persistence/purge-deleted.ts';
import { readUnreviewedSyncTombstones, SYNC_DELETE_TOMBSTONE_OP } from '../src/core/persistence/sync-delete-tombstones.ts';
import { prepareRemoteJob, withSubmissionAuthority } from '../src/core/minions/submission-authority.ts';
import { gitHoldFix, readGitSourceHolds } from '../src/core/persistence/sync-holds.ts';
import { readRevisionAttestations } from '../src/core/persistence/sync-pass.ts';
import { settleCarried } from '../src/core/persistence/sync-pass-carried.ts';
import { tryRedirectPhantom } from '../src/core/cycle/phantom-redirect.ts';
import { __runPhantomRequestsForTests } from '../src/core/persistence/prepared-maintenance.ts';
import { isPhantomResidueTombstone } from '../src/core/engine-sql/phantom-residue.ts';
import { recordRenameAlias } from '../src/core/page-state/rename-alias.ts';
import { tombstoneAccessRuleMessage, vacateTombstoneForRename } from '../src/core/persistence/sync-rename-tombstone.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { readSyncStatus } from '../src/core/persistence/sync-status.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { prepareManagedSyncStreamed } from '../src/core/persistence/sync-streamed.ts';
import { runManagedStaleExtraction } from '../src/core/persistence/links-maintenance.ts';
import { resolveRepairScope } from '../src/core/repair/core.ts';
import { frontmatterRepair } from '../src/core/repair/frontmatter.ts';
import { repairRunner } from '../src/core/repair/registry.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import type { WriteRequest } from '../src/core/persistence/model.ts';
import { durableGitRepo, gitAsync } from './helpers/git-publication.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { persistencePostgresTemplate } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

beforeAll(() => { __runPhantomRequestsForTests(true); });
afterAll(() => { __runPhantomRequestsForTests(false); });

const SOURCE = 'default';
const SYNC_OPTS = { sourceId: SOURCE, noPull: true, noEmbed: true, noExtract: true };

async function commitAll(root: string, message: string): Promise<void> {
  await gitAsync(root, 'add', '-A');
  await gitAsync(root, '-c', 'user.name=Example Writer', '-c', 'user.email=writer@example.invalid', 'commit', '-qm', message);
}

function note(title: string, body: string, id?: string): string {
  return `---\n${id ? `id: ${id}\n` : ''}type: note\ntitle: ${title}\n---\n# ${title}\n\n${body}\n`;
}

function setupRepo({ root }: { root: string }): void {
  writeFileSync(join(root, '.gitignore'), '\n');
  durableGitRepo(root, ['.gitignore']);
}

function withLocalStorage(ctx: OperationContext, root: string): OperationContext {
  return {
    ...ctx,
    config: {
      ...ctx.config,
      storage: { backend: 'local', bucket: 'brain-files', localPath: join(dirname(root), 'local-files') },
    },
  } as OperationContext;
}

async function uploadAttachment(ctx: OperationContext, root: string, slug: string, filename: string, content: string): Promise<void> {
  const inputPath = join(dirname(root), 'uploads', randomUUID(), filename);
  mkdirSync(dirname(inputPath), { recursive: true });
  writeFileSync(inputPath, content);
  const res = await operationsByName.file_upload!.handler(ctx, { path: inputPath, page_slug: slug });
  expect(res).toMatchObject({ status: 'uploaded' });
}

async function seedPageRecords(engine: BrainEngine, pageId: number, peerId: number, label: string): Promise<{ takeId: number }> {
  await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  try {
    const [take] = await engine.executeRaw<{ id: number | string }>(
      `INSERT INTO takes (page_id, row_num, claim, kind, holder, weight)
       VALUES ($1, 1, $2, 'thesis', 'acme-example', 0.8) RETURNING id`,
      [pageId, `${label} strategic forecast for acme-example`],
    );
    const takeId = Number(take!.id);
    await engine.executeRaw(
      `INSERT INTO take_grade_cache (take_id, prompt_version, judge_model_id, evidence_signature, verdict, confidence, applied)
       VALUES ($1, 'v1', 'example-judge', $2, 'correct', 0.92, true)`,
      [takeId, `sig-${label}`],
    );
    await engine.executeRaw(
      `INSERT INTO timeline_entries (page_id, date, source, summary)
       VALUES ($1, '2026-03-15', 'test', $2)`,
      [pageId, `${label} milestone logged`],
    );
    await engine.executeRaw(
      `INSERT INTO page_versions (page_id, compiled_truth, frontmatter)
       VALUES ($1, $2, '{}'::jsonb)`,
      [pageId, `${label} earlier snapshot`],
    );
    await engine.executeRaw(
      `INSERT INTO links (from_page_id, to_page_id, link_type, link_source)
       VALUES ($1, $2, 'references', 'test') ON CONFLICT DO NOTHING`,
      [pageId, peerId],
    );
    return { takeId };
  } finally {
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
  }
}

async function pageRow(engine: BrainEngine, slug: string) {
  const [row] = await engine.executeRaw<{ id: number | string; slug: string; title: string; source_path: string | null; deleted_at: string | null; compiled_truth: string }>(
    'SELECT id, slug, title, source_path, deleted_at, compiled_truth FROM pages WHERE source_id=$1 AND slug=$2',
    [SOURCE, slug],
  );
  return row ? { ...row, id: Number(row.id) } : null;
}

for (const backend of testBackends()) {
  describe(`${backend}: managed sync Git rename onto a soft-deleted tombstone (#13015)`, () => {
    let pgTemplate: Awaited<ReturnType<typeof persistencePostgresTemplate>> | undefined;

    beforeAll(async () => {
      if (backend === 'postgres') pgTemplate = await persistencePostgresTemplate(requirePostgresTestDatabase());
    }, 120_000);

    afterAll(async () => {
      await pgTemplate?.dispose();
    });

    const open = () => (pgTemplate ? { open: () => pgTemplate!.clone() } : {});

    test('committed rename onto a sync-deleted tombstone preserves attachments, raw_data, takes, grades, timeline, links, and history across purges and repeated cycles', () => managedBrain(async ({ engine, ctx, root }) => {
      const storeCtx = withLocalStorage(ctx, root);
      mkdirSync(join(root, 'notes'), { recursive: true });
      writeFileSync(join(root, 'notes/plan-alpha.md'), note('Plan Alpha', 'Original alpha roadmap for acme-example.'));
      writeFileSync(join(root, 'notes/plan-beta.md'), note('Plan Beta', 'Replacement beta roadmap with venue and budget for acme-example.'));
      writeFileSync(join(root, 'notes/plan-gamma.md'), note('Plan Gamma', 'Third generation gamma roadmap for acme-example.'));
      writeFileSync(join(root, 'notes/peer.md'), note('Peer Note', 'Shared reference target for acme-example.'));
      await commitAll(root, 'initial notes');

      await performManagedSync(engine, SYNC_OPTS);
      const alpha = (await pageRow(engine, 'notes/plan-alpha'))!;
      const beta = (await pageRow(engine, 'notes/plan-beta'))!;
      const gamma = (await pageRow(engine, 'notes/plan-gamma'))!;
      const peer = (await pageRow(engine, 'notes/peer'))!;

      await uploadAttachment(storeCtx, root, 'notes/plan-alpha', 'alpha-quote.pdf', 'old alpha quote bytes');
      await uploadAttachment(storeCtx, root, 'notes/plan-beta', 'beta-contract.pdf', 'signed beta contract bytes');
      await uploadAttachment(storeCtx, root, 'notes/plan-gamma', 'gamma-brief.pdf', 'gamma brief bytes');
      await operationsByName.put_raw_data!.handler(storeCtx, { slug: 'notes/plan-beta', source: 'venue:acme', data: { seats: 48 } });
      await operationsByName.put_raw_data!.handler(storeCtx, { slug: 'notes/plan-alpha', source: 'legacy:acme', data: { seats: 12 } });
      const alphaSeed = await seedPageRecords(engine, alpha.id, peer.id, 'alpha');
      const betaSeed = await seedPageRecords(engine, beta.id, peer.id, 'beta');

      // Step 1: Git-delete plan-alpha and sync so it becomes a recoverable tombstone.
      await gitAsync(root, 'rm', '-q', 'notes/plan-alpha.md');
      await commitAll(root, 'remove alpha');
      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'synced', deleted: 1 });
      expect((await pageRow(engine, 'notes/plan-alpha'))?.deleted_at).not.toBeNull();

      // Step 2: Git-rename plan-beta onto plan-alpha's path.
      await gitAsync(root, 'mv', 'notes/plan-beta.md', 'notes/plan-alpha.md');
      await commitAll(root, 'rename beta onto alpha');

      // Dry-run (sync-discovery.ts) must also classify this as a rename, not modify + delete.
      const dryRun = await performManagedSync(engine, { ...SYNC_OPTS, dryRun: true });
      expect(dryRun).toMatchObject({ status: 'dry_run', renamed: 1, deleted: 0, modified: 0 });

      // Live managed sync (sync-pass-run.ts) must rename beta onto plan-alpha and retire beta's deletion.
      const synced = await performManagedSync(engine, SYNC_OPTS);
      expect(synced).toMatchObject({ status: 'synced', renamed: 1, deleted: 0 });

      const live = (await pageRow(engine, 'notes/plan-alpha'))!;
      expect(live.id).toBe(beta.id);
      expect(live.deleted_at).toBeNull();
      expect(live.title).toBe('Plan Beta');
      expect(live.source_path).toBe('notes/plan-alpha.md');
      expect(await pageRow(engine, 'notes/plan-beta')).toBeNull();

      // Vacated tombstone keeps its own id/rows at ~purged-<id> and releases source_path.
      const asideSlug = `notes/plan-alpha~purged-${alpha.id}`;
      const tombstone = (await pageRow(engine, asideSlug))!;
      expect(tombstone.id).toBe(alpha.id);
      expect(tombstone.deleted_at).not.toBeNull();
      expect(tombstone.source_path).toBeNull();

      const listFiles = async (slug: string) =>
        ((await operationsByName.file_list!.handler(storeCtx, { slug })) as Array<{ filename: string }>).map(f => f.filename);
      const listRaw = async (slug: string) =>
        (await engine.getRawData(slug, undefined, { sourceId: SOURCE })).map(r => r.source);

      expect(await listFiles('notes/plan-alpha')).toEqual(['beta-contract.pdf']);
      expect(await listFiles(asideSlug)).toEqual(['alpha-quote.pdf']);
      expect(await listRaw('notes/plan-alpha')).toEqual(['venue:acme']);

      // Verify takes, grades, timeline, links, versions, and rename alias all stayed on beta's id.
      expect((await engine.executeRaw<{ id: number | string }>('SELECT id FROM takes WHERE page_id=$1', [beta.id])).map(r => Number(r.id))).toEqual([betaSeed.takeId]);
      expect((await engine.executeRaw<{ verdict: string }>('SELECT verdict FROM take_grade_cache WHERE take_id=$1', [betaSeed.takeId])).map(r => r.verdict)).toEqual(['correct']);
      expect((await engine.executeRaw<{ summary: string }>('SELECT summary FROM timeline_entries WHERE page_id=$1', [beta.id])).map(r => r.summary)).toEqual(['beta milestone logged']);
      expect((await engine.executeRaw('SELECT 1 FROM links WHERE from_page_id=$1 AND to_page_id=$2', [beta.id, peer.id])).length).toBe(1);
      expect((await engine.executeRaw('SELECT 1 FROM page_versions WHERE page_id=$1', [beta.id])).length).toBeGreaterThanOrEqual(2);
      expect((await engine.executeRaw<{ canonical_slug: string }>("SELECT canonical_slug FROM slug_aliases WHERE source_id=$1 AND alias_slug='notes/plan-beta'", [SOURCE])).map(r => r.canonical_slug)).toEqual(['notes/plan-alpha']);
      expect((await engine.executeRaw<{ id: number | string }>('SELECT id FROM takes WHERE page_id=$1', [alpha.id])).map(r => Number(r.id))).toEqual([alphaSeed.takeId]);

      // Step 3: Both automatic cycle purge and consented purge-deleted leave beta's rows untouched and purge only the old tombstone.
      await purgeDeletedPagesForCycle(engine, 0);
      const purged = await purgeDeletedPagesCoordinated(engine, 0);
      expect(purged.slugs).toContain(asideSlug);
      expect(await pageRow(engine, asideSlug)).toBeNull();
      expect(existsSync(join(root, 'notes/plan-alpha.md'))).toBe(true);

      expect((await pageRow(engine, 'notes/plan-alpha'))?.id).toBe(beta.id);
      expect(await listFiles('notes/plan-alpha')).toEqual(['beta-contract.pdf']);
      expect(await listRaw('notes/plan-alpha')).toEqual(['venue:acme']);
      expect((await engine.executeRaw('SELECT 1 FROM takes WHERE id=$1 AND page_id=$2', [betaSeed.takeId, beta.id])).length).toBe(1);
      expect((await engine.executeRaw('SELECT 1 FROM take_grade_cache WHERE take_id=$1', [betaSeed.takeId])).length).toBe(1);
      expect((await engine.executeRaw('SELECT 1 FROM timeline_entries WHERE page_id=$1', [beta.id])).length).toBe(1);
      expect((await engine.executeRaw('SELECT 1 FROM links WHERE from_page_id=$1 AND to_page_id=$2', [beta.id, peer.id])).length).toBe(1);
      expect((await engine.executeRaw('SELECT 1 FROM page_versions WHERE page_id=$1', [beta.id])).length).toBeGreaterThanOrEqual(2);

      // Step 4: Repeated sync stays idempotent and clean.
      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'up_to_date' });
      expect(await readSyncStatus(engine, SOURCE, { detail: false })).toMatchObject({ state: 'synced', reason: 'nothing_pending' });

      // Step 5: A second delete + rename onto the same path while the previous tombstone is still unpurged
      // must not hit several_tombstones or bind to a ~purged tombstone.
      await gitAsync(root, 'rm', '-q', 'notes/plan-alpha.md');
      await commitAll(root, 'remove renamed beta');
      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'synced', deleted: 1 });
      await gitAsync(root, 'mv', 'notes/plan-gamma.md', 'notes/plan-alpha.md');
      await commitAll(root, 'rename gamma onto alpha');
      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'synced', renamed: 1, deleted: 0 });
      expect((await pageRow(engine, 'notes/plan-alpha'))?.id).toBe(gamma.id);
      expect(await listFiles('notes/plan-alpha')).toEqual(['gamma-brief.pdf']);
      expect((await pageRow(engine, `notes/plan-alpha~purged-${beta.id}`))?.source_path).toBeNull();
    }, { setup: setupRepo, ...open() }), 240_000);

    test('inexact edited Git rename onto a tombstone preserves live page identity and updates content', () => managedBrain(async ({ engine, ctx, root }) => {
      const storeCtx = withLocalStorage(ctx, root);
      mkdirSync(join(root, 'notes'), { recursive: true });
      writeFileSync(join(root, 'notes/target.md'), note('Old Target', 'Deprecated specification for widget-co.', 'doc-old'));
      writeFileSync(join(root, 'notes/source.md'), note('Active Spec', ['Detailed architecture milestones and rollout checklist for acme-example.', 'Second paragraph with stable shared prose.', 'Third paragraph with stable shared prose.'].join('\n'), 'doc-active'));
      await commitAll(root, 'initial specs');
      await performManagedSync(engine, SYNC_OPTS);
      const source = (await pageRow(engine, 'notes/source'))!;
      await uploadAttachment(storeCtx, root, 'notes/source', 'diagram.pdf', 'architecture diagram');

      await gitAsync(root, 'rm', '-q', 'notes/target.md');
      await commitAll(root, 'drop old target');
      await performManagedSync(engine, SYNC_OPTS);

      await gitAsync(root, 'mv', 'notes/source.md', 'notes/target.md');
      writeFileSync(join(root, 'notes/target.md'), note('Active Spec', ['Detailed architecture milestones and rollout checklist for acme-example.', 'Second paragraph with stable shared prose.', 'Third paragraph with stable shared prose.', 'Added note after move.'].join('\n'), 'doc-active'));
      await commitAll(root, 'move and edit active spec');

      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'synced', renamed: 1, deleted: 0 });
      const live = (await pageRow(engine, 'notes/target'))!;
      expect(live.id).toBe(source.id);
      expect(live.compiled_truth).toContain('Added note after move.');
      expect(((await operationsByName.file_list!.handler(storeCtx, { slug: 'notes/target' })) as Array<{ filename: string }>).map(f => f.filename)).toEqual(['diagram.pdf']);
    }, { setup: setupRepo, ...open() }), 240_000);

    test('tombstone reached via claims (NULL source_path and .mdx -> .md extension change) still prioritizes the live rename', () => managedBrain(async ({ engine, ctx, root }) => {
      const storeCtx = withLocalStorage(ctx, root);
      mkdirSync(join(root, 'notes'), { recursive: true });
      writeFileSync(join(root, 'notes/dest-a.mdx'), note('Old MDX', 'Legacy mdx document.'));
      writeFileSync(join(root, 'notes/live-a.md'), note('Live A', 'Live document A moving onto mdx tombstone slug.'));
      writeFileSync(join(root, 'notes/live-b.md'), note('Live B', 'Live document B moving onto db-only tombstone slug.'));
      await commitAll(root, 'seed notes');
      await performManagedSync(engine, SYNC_OPTS);
      const liveA = (await pageRow(engine, 'notes/live-a'))!;
      const liveB = (await pageRow(engine, 'notes/live-b'))!;
      await uploadAttachment(storeCtx, root, 'notes/live-a', 'a-file.pdf', 'live a attachment');
      await uploadAttachment(storeCtx, root, 'notes/live-b', 'b-file.pdf', 'live b attachment');

      // Create a DB-only tombstone (source_path = NULL) at notes/dest-b and soft-delete dest-a.mdx via Git.
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await engine.putPage('notes/dest-b', { type: 'note', title: 'Old DB Tombstone', compiled_truth: 'deleted db page' }, { sourceId: SOURCE });
      await engine.softDeletePages(['notes/dest-b'], { sourceId: SOURCE });
      await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      const destB = (await pageRow(engine, 'notes/dest-b'))!;
      expect(destB.source_path).toBeNull();

      await gitAsync(root, 'rm', '-q', 'notes/dest-a.mdx');
      await commitAll(root, 'drop mdx');
      await performManagedSync(engine, SYNC_OPTS);
      const destA = (await pageRow(engine, 'notes/dest-a'))!;
      expect(destA.source_path).toBe('notes/dest-a.mdx');

      await gitAsync(root, 'mv', 'notes/live-a.md', 'notes/dest-a.md');
      await gitAsync(root, 'mv', 'notes/live-b.md', 'notes/dest-b.md');
      await commitAll(root, 'rename onto claims tombstones');

      expect(await performManagedSync(engine, { ...SYNC_OPTS, dryRun: true })).toMatchObject({ status: 'dry_run', renamed: 2, deleted: 0 });
      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'synced', renamed: 2, deleted: 0 });

      expect((await pageRow(engine, 'notes/dest-a'))?.id).toBe(liveA.id);
      expect((await pageRow(engine, 'notes/dest-b'))?.id).toBe(liveB.id);
      expect((await pageRow(engine, `notes/dest-a~purged-${destA.id}`))?.source_path).toBeNull();
      expect((await pageRow(engine, `notes/dest-b~purged-${destB.id}`))?.source_path).toBeNull();
      expect(((await operationsByName.file_list!.handler(storeCtx, { slug: 'notes/dest-a' })) as Array<{ filename: string }>).map(f => f.filename)).toEqual(['a-file.pdf']);
      expect(((await operationsByName.file_list!.handler(storeCtx, { slug: 'notes/dest-b' })) as Array<{ filename: string }>).map(f => f.filename)).toEqual(['b-file.pdf']);
    }, { setup: setupRepo, ...open() }), 240_000);

    test('working-tree rename onto a tombstone (unstaged move with --working-tree) preserves live page identity', () => managedBrain(async ({ engine, ctx, root }) => {
      const storeCtx = withLocalStorage(ctx, root);
      mkdirSync(join(root, 'notes'), { recursive: true });
      writeFileSync(join(root, 'notes/wt-old.md'), note('WT Old', 'Old working tree doc.'));
      writeFileSync(join(root, 'notes/wt-live.md'), note('WT Live', 'Active working tree doc moved without staging.'));
      await commitAll(root, 'initial wt');
      await performManagedSync(engine, SYNC_OPTS);
      const wtLive = (await pageRow(engine, 'notes/wt-live'))!;
      await uploadAttachment(storeCtx, root, 'notes/wt-live', 'wt.pdf', 'wt bytes');

      await gitAsync(root, 'rm', '-q', 'notes/wt-old.md');
      await commitAll(root, 'drop wt-old');
      await performManagedSync(engine, SYNC_OPTS);

      renameSync(join(root, 'notes/wt-live.md'), join(root, 'notes/wt-old.md'));
      expect(await performManagedSync(engine, { ...SYNC_OPTS, workingTree: true })).toMatchObject({ status: 'synced', renamed: 1, deleted: 0 });
      expect((await pageRow(engine, 'notes/wt-old'))?.id).toBe(wtLive.id);
      expect(((await operationsByName.file_list!.handler(storeCtx, { slug: 'notes/wt-old' })) as Array<{ filename: string }>).map(f => f.filename)).toEqual(['wt.pdf']);
    }, { setup: setupRepo, ...open() }), 240_000);

    test('belief ledger coverage enabled during rename onto tombstone keeps lock ordering and lifetimes clean', () => managedBrain(async ({ engine, root }) => {
      await enableBeliefLedger(engine, SOURCE);
      mkdirSync(join(root, 'notes'), { recursive: true });
      writeFileSync(join(root, 'notes/bl-old.md'), note('Belief Old', 'Old note under belief ledger.'));
      writeFileSync(join(root, 'notes/bl-live.md'), note('Belief Live', 'Live note renamed onto tombstone under belief ledger.'));
      await commitAll(root, 'initial belief notes');
      await performManagedSync(engine, SYNC_OPTS);
      const oldRow = (await pageRow(engine, 'notes/bl-old'))!;
      const liveRow = (await pageRow(engine, 'notes/bl-live'))!;

      await gitAsync(root, 'rm', '-q', 'notes/bl-old.md');
      await commitAll(root, 'drop bl-old');
      await performManagedSync(engine, SYNC_OPTS);

      await gitAsync(root, 'mv', 'notes/bl-live.md', 'notes/bl-old.md');
      await commitAll(root, 'rename bl-live onto bl-old');
      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'synced', renamed: 1, deleted: 0 });

      expect((await pageRow(engine, 'notes/bl-old'))?.id).toBe(liveRow.id);
      const vacated = await pageRow(engine, `notes/bl-old~purged-${oldRow.id}`);
      expect(vacated?.deleted_at).not.toBeNull();
      expect(vacated?.source_path).toBeNull();

      // Open lifetimes should cleanly track both pages at their new slugs without collision.
      const openLifetimes = await engine.executeRaw<{ slug: string; page_id: number | string }>(
        'SELECT slug, page_id FROM belief_page_lifetimes WHERE source_id=$1 AND ended_at IS NULL ORDER BY slug',
        [SOURCE],
      );
      expect(openLifetimes.map(r => ({ slug: r.slug, page_id: Number(r.page_id) }))).toEqual([
        { slug: 'notes/bl-old', page_id: liveRow.id },
        { slug: `notes/bl-old~purged-${oldRow.id}`, page_id: oldRow.id },
      ]);
    }, { setup: setupRepo, ...open() }), 240_000);

    test('streamed managed sync apply path vacates destination tombstone before updateSlug', () => managedBrain(async ({ engine, root }) => {
      await engine.setConfig('pages.segmented_storage', 'on');
      mkdirSync(join(root, 'notes'), { recursive: true });
      const oldBody = note('Streamed Old', 'Old streamed note.');
      const liveBody = note('Streamed Live', Array.from({ length: 30 }, (_, i) => `Line ${i + 1}: live streamed note body for acme-example.`).join('\n'));
      writeFileSync(join(root, 'notes/stream-old.md'), oldBody);
      writeFileSync(join(root, 'notes/stream-live.md'), liveBody);
      await commitAll(root, 'initial streamed');
      await performManagedSync(engine, SYNC_OPTS);
      const oldRow = (await pageRow(engine, 'notes/stream-old'))!;
      const liveRow = (await pageRow(engine, 'notes/stream-live'))!;

      await gitAsync(root, 'rm', '-q', 'notes/stream-old.md');
      await commitAll(root, 'drop stream-old');
      await performManagedSync(engine, SYNC_OPTS);
      await gitAsync(root, 'mv', 'notes/stream-live.md', 'notes/stream-old.md');
      await commitAll(root, 'rename stream-live onto stream-old');

      const destSnap = (await engine.readPageSnapshot('notes/stream-old', { sourceId: SOURCE, includeDeleted: true }))!;
      const baseSnap = (await engine.readPageSnapshot('notes/stream-live', { sourceId: SOURCE, includeDeleted: true }))!;
      const bytes = Buffer.from(liveBody, 'utf8');
      const hash = createHash('sha256').update(bytes).digest('hex');
      const oid = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
      const binding = (await getWorktreeBinding(engine, SOURCE))!;
      const head = (await gitAsync(root, 'rev-parse', 'HEAD')).trim();
      const row = {
        id: randomUUID(), request_id: randomUUID(), source_id: SOURCE, source_incarnation: binding.source_incarnation,
        slug: 'notes/stream-old', page_id: destSnap.page.id, worktree_id: binding.worktree_id,
        principal_kind: 'local_cli', principal_id: 'test-streamed',
        authority: { remote: false, sourceId: SOURCE, principal: { kind: 'local_cli', id: 'test-streamed' } },
      } as unknown as WriteRequest;
      const renamed = { sourcePath: 'notes/stream-live.md', slug: 'notes/stream-live', pageId: liveRow.id, revision: baseSnap.revision };
      const mutation = await prepareManagedSyncStreamed(
        engine,
        row,
        {
          kind: 'managed_sync_import', expected_revision: destSnap.revision,
          sourcePath: 'notes/stream-old.md', path: 'notes/stream-old.md',
          rawHash: hash, content: null, ownerEpoch: String(binding.owner_epoch),
          body_ref: { kind: 'git_blob', sha256: hash, bytes: bytes.length, blob_oid: oid },
          renameFrom: renamed,
          processingOptions: { noEmbed: true, noExtract: true, noSchemaPack: true },
          syncAuthority: {} as never, from: null, target: head, slugMode: 'git-root',
        },
        {
          root, snapshot: destSnap, base: baseSnap, renamed,
          importProvenance: { source_id: SOURCE, incarnation: binding.source_incarnation, origin: 'notes/stream-old.md', raw_sha256: hash, working: false, gbrain_version: '0.0.0.0', parser: { parser_version: '1', markdown_chunker: 1, schema_pack: null } },
          validate: async () => {},
          releaseHold: async () => {},
          refuse: (code, msg) => new Error(`${code}: ${msg}`) as never,
          contentRefusal: r => new Error(`${r.code}: ${r.message}`) as never,
        },
      );
      expect(mutation.additionalPageKeys).toEqual(expect.arrayContaining([
        { sourceId: SOURCE, slug: 'notes/stream-live' },
        { sourceId: SOURCE, slug: `notes/stream-old~purged-${oldRow.id}` },
      ]));

      const outcome = await engine.transaction(tx => withCoordinatedWrite(tx, [SOURCE], async () => {
        await tx.lockPageKeys([{ sourceId: SOURCE, slug: 'notes/stream-old' }, ...(mutation.additionalPageKeys ?? [])]);
        return mutation.apply(tx, destSnap);
      }, { requestId: row.id, principal: { kind: 'local_cli', id: 'test-streamed' } }));
      expect(outcome).toMatchObject({ status: 'renamed', slug: 'notes/stream-old', renamed_from: 'notes/stream-live' });
      expect((await pageRow(engine, 'notes/stream-old'))?.id).toBe(liveRow.id);
      expect((await pageRow(engine, `notes/stream-old~purged-${oldRow.id}`))?.source_path).toBeNull();
    }, { setup: setupRepo, ...open() }), 240_000);

    test('remote=true reads see the renamed live page cleanly while vacated private tombstone and its old aliases stay isolated', () => managedBrain(async ({ engine, root }) => {
      mkdirSync(join(root, 'notes'), { recursive: true });
      writeFileSync(join(root, 'notes/secret-prev.md'), '---\ntype: note\ntitle: Secret Original\nvisibility: private\n---\nConfidential tombstone payload alpha-99.\n');
      writeFileSync(join(root, 'notes/public-live.md'), '---\ntype: note\ntitle: Public Live Page\n---\nWorld visible body beta-42.\n');
      await commitAll(root, 'seed private and public pages');
      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'first_sync', filesImported: 2 });

      await gitAsync(root, 'mv', 'notes/secret-prev.md', 'notes/shared-slot.md');
      await commitAll(root, 'rename secret page to shared-slot');
      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'synced', renamed: 1 });

      const tombstone = (await pageRow(engine, 'notes/shared-slot'))!;
      // Seed a world-visible atom derived from notes/shared-slot so slug_rename_history lineage is tested end-to-end.
      await engine.transaction(tx => withCoordinatedWrite(tx, [SOURCE], async () => {
        await tx.addTimelineEntry('notes/public-live', { date: '2026-09-01', source: 'manual', summary: 'Public milestone visible remotely' }, { sourceId: SOURCE });
        await tx.putPage('atoms/derived-secret', {
          type: 'atom',
          title: 'Derived Secret Atom',
          compiled_truth: 'Confidential derived claim omega-77.',
          timeline: '',
          frontmatter: { source_slug: 'notes/shared-slot' },
          content_hash: createHash('sha256').update('Confidential derived claim omega-77.').digest('hex'),
        }, { sourceId: SOURCE });
      }, { requestId: null, principal: { kind: 'local_cli', id: 'test-remote' } }));

      const remoteOpts = { remote: true as const, transport: 'stdio' as const, sourceId: SOURCE, takesHoldersAllowList: ['world'] };
      const atomBeforeDelete = await dispatchToolCall(engine, 'get_page', { slug: 'atoms/derived-secret' }, remoteOpts);
      expect(atomBeforeDelete.content.map(c => 'text' in c ? c.text : '').join('\n')).not.toContain('Confidential derived claim omega-77.');

      await gitAsync(root, 'rm', '-q', 'notes/shared-slot.md');
      await commitAll(root, 'delete secret page leaving tombstone');
      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'synced', deleted: 1 });

      await gitAsync(root, 'mv', 'notes/public-live.md', 'notes/shared-slot.md');
      await commitAll(root, 'rename public live onto vacated private tombstone');
      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'synced', renamed: 1, deleted: 0 });

      const asideSlug = `notes/shared-slot~purged-${tombstone.id}`;
      // Both the direct rename and the tombstone's earlier rename history must point to asideSlug.
      const historyRows = await engine.executeRaw<{ old_slug: string; new_slug: string }>(
        'SELECT old_slug, new_slug FROM slug_rename_history WHERE source_id=$1 AND new_slug=$2 ORDER BY old_slug',
        [SOURCE, asideSlug],
      );
      expect(historyRows.map(r => r.old_slug)).toEqual(['notes/secret-prev', 'notes/shared-slot']);

      // World-visible atom derived from the private tombstone MUST stay hidden remotely after a public page reuses its slug.
      const atomAfterRename = await dispatchToolCall(engine, 'get_page', { slug: 'atoms/derived-secret' }, remoteOpts);
      expect(atomAfterRename.content.map(c => 'text' in c ? c.text : '').join('\n')).not.toContain('Confidential derived claim omega-77.');

      const liveRead = await dispatchToolCall(engine, 'get_page', { slug: 'notes/shared-slot' }, remoteOpts);
      expect(liveRead.isError).toBeFalsy();
      const liveText = liveRead.content.map(c => 'text' in c ? c.text : '').join('\n');
      expect(liveText).toContain('World visible body beta-42.');
      expect(liveText).not.toContain('Confidential tombstone payload alpha-99.');

      const timelineRead = await dispatchToolCall(engine, 'get_timeline', { slug: 'notes/shared-slot' }, remoteOpts);
      expect(timelineRead.isError).toBeFalsy();
      expect(timelineRead.content.map(c => 'text' in c ? c.text : '').join('\n')).toContain('Public milestone visible remotely');

      // Earlier alias of the vacated private tombstone must NOT hijack onto the unrelated world page or leak the tombstone.
      const oldSecretAliasRead = await dispatchToolCall(engine, 'get_page', { slug: 'notes/secret-prev' }, remoteOpts);
      const oldAliasText = oldSecretAliasRead.content.map(c => 'text' in c ? c.text : '').join('\n');
      expect(oldAliasText).not.toContain('World visible body beta-42.');
      expect(oldAliasText).not.toContain('Confidential tombstone payload alpha-99.');

      // Vacated private tombstone slug must stay hidden remotely.
      const vacatedRead = await dispatchToolCall(engine, 'get_page', { slug: asideSlug }, remoteOpts);
      expect(vacatedRead.content.map(c => 'text' in c ? c.text : '').join('\n')).not.toContain('Confidential tombstone payload alpha-99.');

      // Purging the vacated tombstone scrubs its slug_rename_history rows cleanly.
      await purgeDeletedPagesCoordinated(engine, 0);
      expect(await engine.executeRaw('SELECT 1 FROM slug_rename_history WHERE source_id=$1 AND new_slug=$2', [SOURCE, asideSlug])).toEqual([]);
    }, { setup: setupRepo, ...open() }), 240_000);

    test('exact page access rule and exact pending coverage refuse/hold vacating while keeping the live source page alive; folder rules keep matching and succeed', () => managedBrain(async ({ engine, root }) => {
      mkdirSync(join(root, 'notes'), { recursive: true });
      mkdirSync(join(root, 'private'), { recursive: true });
      writeFileSync(join(root, 'notes/exact-secret.md'), note('Exact Secret', 'Protected by exact page rule.'));
      writeFileSync(join(root, 'notes/move-a.md'), note('Move A', 'Live page moving onto exact-secret.'));
      writeFileSync(join(root, 'private/folder-tomb.md'), note('Folder Tomb', 'Protected by folder prefix rule.'));
      writeFileSync(join(root, 'notes/move-b.md'), note('Move B', 'Live page moving onto folder-tomb.'));
      writeFileSync(join(root, 'notes/pending-tomb.md'), note('Pending Tomb', 'Protected by exact pending coverage.'));
      await commitAll(root, 'seed access-ruled notes');
      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'first_sync', filesImported: 5 });

      await proposeRevision(engine, SOURCE, [
        { id: 'exact-rule', prefix: 'notes/exact-secret', readable_by: ['member:alice-example'] },
        { id: 'folder-rule', prefix: 'private/', readable_by: ['member:alice-example'] },
      ], { origin: 'cli', store: 'database', approved: true });

      const exactBefore = (await pageRow(engine, 'notes/exact-secret'))!;
      const moveABefore = (await pageRow(engine, 'notes/move-a'))!;
      const folderBefore = (await pageRow(engine, 'private/folder-tomb'))!;
      const moveBBefore = (await pageRow(engine, 'notes/move-b'))!;
      const pendingBefore = (await pageRow(engine, 'notes/pending-tomb'))!;

      await gitAsync(root, 'rm', '-q', 'notes/exact-secret.md', 'private/folder-tomb.md', 'notes/pending-tomb.md');
      await commitAll(root, 'delete tombstones');
      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'synced', deleted: 3 });

      // Authoritative vacateTombstoneForRename must refuse on exact access_pending_coverage too.
      await engine.executeRaw(
        "INSERT INTO access_pending_coverage (source_id, prefix, reason, revision) VALUES ($1, 'notes/pending-tomb', 'pending', 1) ON CONFLICT DO NOTHING",
        [SOURCE],
      );
      await expect(engine.transaction(tx => withCoordinatedWrite(tx, [SOURCE], () => vacateTombstoneForRename(tx, {
        sourceId: SOURCE,
        slug: 'notes/pending-tomb',
        tombstoneId: pendingBefore.id,
        onMissing: () => new Error('missing'),
        onAccessRestricted: () => new Error('access_restricted_blocked'),
      }), { requestId: null, principal: { kind: 'local_cli', id: 'test-access' } }))).rejects.toThrow('access_restricted_blocked');
      await engine.executeRaw("DELETE FROM access_pending_coverage WHERE source_id=$1 AND prefix='notes/pending-tomb'", [SOURCE]);

      // Rename live pages onto both the exact-page-ruled tombstone and the folder-ruled tombstone.
      mkdirSync(join(root, 'private'), { recursive: true });
      await gitAsync(root, 'mv', 'notes/move-a.md', 'notes/exact-secret.md');
      await gitAsync(root, 'mv', 'notes/move-b.md', 'private/folder-tomb.md');
      await commitAll(root, 'rename onto exact and folder ruled tombstones');

      // Dry-run refuses because exact-secret cannot safely vacate.
      await expect(performManagedSync(engine, { ...SYNC_OPTS, dryRun: true })).rejects.toMatchObject({ code: 'page_identity_changed' });

      // Live sync holds only notes/exact-secret.md (tombstone_access_rule), keeps notes/move-a ALIVE,
      // and completes the folder-ruled rename while preserving folder_rule_ids on the vacated tombstone.
      const synced = await performManagedSync(engine, SYNC_OPTS);
      expect(synced).toMatchObject({ status: 'synced', renamed: 1, deleted: 0 });
      expect((await pageRow(engine, 'notes/move-a'))).toMatchObject({ id: moveABefore.id, deleted_at: null });
      expect((await pageRow(engine, 'notes/exact-secret'))).toMatchObject({ id: exactBefore.id });
      expect((await pageRow(engine, 'notes/exact-secret'))?.deleted_at).not.toBeNull();
      const [exactRules] = await engine.executeRaw<{ folder_rule_ids: string[] | null }>(
        'SELECT folder_rule_ids FROM pages WHERE source_id=$1 AND id=$2', [SOURCE, exactBefore.id],
      );
      expect(exactRules?.folder_rule_ids).toEqual([`${SOURCE}:exact-rule`]);

      const holds = (await readGitSourceHolds(engine, { sourceIds: [SOURCE] }))[0]?.holds ?? [];
      expect(holds.map(h => [h.path, h.code, h.meta.reason])).toEqual([['notes/exact-secret.md', 'page_identity_changed', 'tombstone_access_rule']]);
      expect(holds[0]?.meta.rename_from).toMatchObject({ slug: 'notes/move-a', pageId: moveABefore.id, sourcePath: 'notes/move-a.md' });

      // Folder-ruled tombstone vacated cleanly and KEPT its folder_rule_ids on ~purged-<id>.
      expect((await pageRow(engine, 'private/folder-tomb'))?.id).toBe(moveBBefore.id);
      const folderAside = `private/folder-tomb~purged-${folderBefore.id}`;
      const [vacatedFolderRules] = await engine.executeRaw<{ folder_rule_ids: string[] | null }>(
        'SELECT folder_rule_ids FROM pages WHERE source_id=$1 AND slug=$2', [SOURCE, folderAside],
      );
      expect(vacatedFolderRules?.folder_rule_ids).toEqual([`${SOURCE}:folder-rule`]);

      // Repeating sync while the rule still exists keeps the hold and keeps move-a alive.
      await performManagedSync(engine, SYNC_OPTS);
      expect((await pageRow(engine, 'notes/move-a'))?.deleted_at).toBeNull();

      // Once the exact page rule is removed and applied, the hold auto-rescreens and clears, and move-a completes its move!
      await proposeRevision(engine, SOURCE, [
        { id: 'folder-rule', prefix: 'private/', readable_by: ['member:alice-example'] },
      ], { origin: 'cli' });
      const preview = await previewApply(engine, SOURCE);
      expect(preview.plan_hash).toBeTruthy();
      await applyApproved(engine, SOURCE, { expect: preview.plan_hash!, approvedBy: 'test-owner' });
      const afterUnblock = await performManagedSync(engine, SYNC_OPTS);
      expect(afterUnblock).toMatchObject({ status: 'synced', renamed: 1, deleted: 0 });
      expect((await pageRow(engine, 'notes/exact-secret'))?.id).toBe(moveABefore.id);
      expect((await pageRow(engine, `notes/exact-secret~purged-${exactBefore.id}`))?.source_path).toBeNull();
      expect((await pageRow(engine, 'notes/move-a'))).toBeNull();
      expect((await readGitSourceHolds(engine, { sourceIds: [SOURCE] }))[0]?.holds ?? []).toEqual([]);
    }, { setup: setupRepo, ...open() }), 240_000);

    test('vacateTombstoneForRename moves take_proposals, open_loops, and core_edit_notices onto ~purged-<id> and purge scrubs them completely', () => managedBrain(async ({ engine, root }) => {
      mkdirSync(join(root, 'notes'), { recursive: true });
      writeFileSync(join(root, 'notes/store-slot.md'), note('Store Slot', 'Tombstone owning slug-keyed stores.'));
      writeFileSync(join(root, 'notes/live-mover.md'), note('Live Mover', 'Unrelated live note moving into store-slot.'));
      await commitAll(root, 'seed slug store notes');
      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'first_sync', filesImported: 2 });

      const tomb = (await pageRow(engine, 'notes/store-slot'))!;
      const live = (await pageRow(engine, 'notes/live-mover'))!;
      await engine.executeRaw(
        `INSERT INTO take_proposals (source_id, page_slug, content_hash, prompt_version, proposal_run_id, claim_text, kind, holder, weight, model_id)
         VALUES ($1, 'notes/store-slot', 'hash-1', 'v1', 'run-1', 'Confidential tombstone proposal claim', 'thesis', 'acme-example', 0.9, 'example-model')`,
        [SOURCE],
      );
      await engine.executeRaw(
        `INSERT INTO open_loops (source_id, dedup_key, loop_type, summary, page_slug, detector)
         VALUES ($1, 'loop-tomb-1', 'decision_pending', 'Confidential tombstone open loop', 'notes/store-slot', 'manual')`,
        [SOURCE],
      );
      await engine.executeRaw(
        `INSERT INTO core_edit_notices (source_id, slug, page_id, actor, base_text)
         VALUES ($1, 'notes/store-slot', $2, 'alice-example', 'Confidential tombstone notice body')`,
        [SOURCE, tomb.id],
      );

      await gitAsync(root, 'rm', '-q', 'notes/store-slot.md');
      await commitAll(root, 'delete store-slot');
      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'synced', deleted: 1 });

      await gitAsync(root, 'mv', 'notes/live-mover.md', 'notes/store-slot.md');
      await commitAll(root, 'rename live-mover onto store-slot');
      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'synced', renamed: 1, deleted: 0 });
      expect((await pageRow(engine, 'notes/store-slot'))?.id).toBe(live.id);

      const asideSlug = `notes/store-slot~purged-${tomb.id}`;
      expect((await engine.executeRaw<{ page_slug: string }>('SELECT page_slug FROM take_proposals WHERE source_id=$1', [SOURCE])).map(r => r.page_slug)).toEqual([asideSlug]);
      expect((await engine.executeRaw<{ page_slug: string }>('SELECT page_slug FROM open_loops WHERE source_id=$1', [SOURCE])).map(r => r.page_slug)).toEqual([asideSlug]);
      expect((await engine.executeRaw<{ slug: string }>('SELECT slug FROM core_edit_notices WHERE source_id=$1', [SOURCE])).map(r => r.slug)).toEqual([asideSlug]);

      // Permanent purge of the vacated tombstone scrubs all three stores so nothing confidential survives.
      await purgeDeletedPagesCoordinated(engine, 0);
      expect(await engine.executeRaw('SELECT 1 FROM take_proposals WHERE source_id=$1', [SOURCE])).toEqual([]);
      expect(await engine.executeRaw('SELECT 1 FROM open_loops WHERE source_id=$1', [SOURCE])).toEqual([]);
      expect(await engine.executeRaw('SELECT 1 FROM core_edit_notices WHERE source_id=$1', [SOURCE])).toEqual([]);
    }, { setup: setupRepo, ...open() }), 240_000);

    test('user-deleted (delete_page) tombstones promote live Git renames (exact, edited, and bulk delete-valve) while ordinary restores stay held', () => managedBrain(async ({ engine, ctx, root }) => {
      const storeCtx = withLocalStorage(ctx, root);
      mkdirSync(join(root, 'notes'), { recursive: true });
      writeFileSync(join(root, 'notes/user-del-exact.md'), note('User Del Exact', 'Soft deleted via delete_page.'));
      writeFileSync(join(root, 'notes/user-del-edit.md'), note('User Del Edit', 'Second user-deleted slot.'));
      writeFileSync(join(root, 'notes/user-del-restore.md'), note('User Del Restore', 'User deleted and later restored without rename.'));
      writeFileSync(join(root, 'notes/mover-exact.md'), note('Mover Exact', 'Live note renamed verbatim onto user-del-exact.'));
      writeFileSync(join(root, 'notes/mover-edit.md'), note('Mover Edit', 'Live note renamed with an edit onto user-del-edit. Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.', 'mover-edit-id'));
      await commitAll(root, 'seed user-deleted notes');
      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'first_sync', filesImported: 5 });

      const moverExact = (await pageRow(engine, 'notes/mover-exact'))!;
      const moverEdit = (await pageRow(engine, 'notes/mover-edit'))!;
      const userDelExact = (await pageRow(engine, 'notes/user-del-exact'))!;
      const userDelEdit = (await pageRow(engine, 'notes/user-del-edit'))!;
      await uploadAttachment(storeCtx, root, 'notes/mover-exact', 'exact-attach.pdf', 'exact bytes');

      // Delete via delete_page (NOT git rm -> syncDeleted !== true) and wait for async Git effects to settle before running git mv.
      for (const slug of ['notes/user-del-exact', 'notes/user-del-edit', 'notes/user-del-restore']) {
        const snap = await engine.readPageSnapshot(slug, { sourceId: SOURCE, includeDeleted: true });
        await operationsByName.delete_page!.handler(storeCtx, { slug, expected_revision: snap!.revision, request_id: randomUUID() });
      }
      await settleManagedGitEffects(engine);
      await performManagedSync(engine, SYNC_OPTS);

      // Rename BOTH remaining live pages with sync.max_deletes='0' (genuinely trips applyDeleteValve unless exempted!)
      // onto the two user-deleted tombstones: one exact, one edited.
      await gitAsync(root, 'mv', 'notes/mover-exact.md', 'notes/user-del-exact.md');
      await gitAsync(root, 'mv', 'notes/mover-edit.md', 'notes/user-del-edit.md');
      writeFileSync(join(root, 'notes/user-del-edit.md'), note('Mover Edit', 'Live note renamed with an edit onto user-del-edit. Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nAppended paragraph.', 'mover-edit-id'));
      // Control: recreate user-del-restore without any live rename -> must stay held tombstone_edited!
      writeFileSync(join(root, 'notes/user-del-restore.md'), note('User Del Restore', 'Edited content brought back without rename.'));
      await commitAll(root, 'rename onto user-deleted tombstones plus ordinary restore');

      await engine.setConfig('sync.max_deletes', '0');
      try {
        const dry = await performManagedSync(engine, { ...SYNC_OPTS, dryRun: true });
        expect(dry).toMatchObject({ status: 'dry_run', renamed: 2, deleted: 0 });

        const live = await performManagedSync(engine, SYNC_OPTS);
        expect(live).toMatchObject({ status: 'synced', renamed: 2, deleted: 0 });
      } finally {
        await engine.unsetConfig('sync.max_deletes');
      }
      expect((await pageRow(engine, 'notes/user-del-exact'))?.id).toBe(moverExact.id);
      expect((await pageRow(engine, 'notes/user-del-edit'))?.id).toBe(moverEdit.id);
      expect((await pageRow(engine, 'notes/user-del-edit'))?.compiled_truth).toContain('Appended paragraph.');
      expect((await pageRow(engine, `notes/user-del-exact~purged-${userDelExact.id}`))?.source_path).toBeNull();
      expect((await pageRow(engine, `notes/user-del-edit~purged-${userDelEdit.id}`))?.source_path).toBeNull();
      expect(((await operationsByName.file_list!.handler(storeCtx, { slug: 'notes/user-del-exact' })) as Array<{ filename: string }>).map(f => f.filename)).toEqual(['exact-attach.pdf']);

      // Ordinary restore control stayed held as file_drift (tombstone_edited) and did NOT revive!
      expect((await pageRow(engine, 'notes/user-del-restore'))?.deleted_at).not.toBeNull();
      const holds = (await readGitSourceHolds(engine, { sourceIds: [SOURCE] }))[0]?.holds ?? [];
      expect(holds.map(h => [h.path, h.code, h.meta.state])).toEqual([['notes/user-del-restore.md', 'file_drift', 'tombstone_edited']]);
    }, { setup: setupRepo, ...open() }), 240_000);

    test('held rename onto .mdx tombstone emits rename_held after origin DB edit and frontmatter repair vacates tombstone cleanly', () => managedBrain(async ({ engine, ctx, root }) => {
      mkdirSync(join(root, 'notes'), { recursive: true });
      writeFileSync(join(root, 'notes/dest.mdx'), note('Old MDX Dest', 'Deprecated mdx page.'));
      writeFileSync(join(root, 'notes/live.md'), note('Live Source', 'Original live note content.'));
      await commitAll(root, 'seed mdx tombstone and live source');
      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'first_sync', filesImported: 2 });

      const oldMdx = (await pageRow(engine, 'notes/dest'))!;
      const liveOrig = (await pageRow(engine, 'notes/live'))!;

      await gitAsync(root, 'rm', '-q', 'notes/dest.mdx');
      await commitAll(root, 'delete dest.mdx');
      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'synced', deleted: 1 });

      // Rename live.md -> dest.md with an invalid frontmatter slug line so sync records a held rename (rename_from).
      await gitAsync(root, 'mv', 'notes/live.md', 'notes/dest.md');
      writeFileSync(join(root, 'notes/dest.md'), '---\ntype: note\ntitle: Live Source\nslug: notes/wrong-slug\n---\n# Live Source\n\nOriginal live note content.\n');
      await commitAll(root, 'held rename onto mdx tombstone');
      await performManagedSync(engine, SYNC_OPTS);
      const firstHolds = (await readGitSourceHolds(engine, { sourceIds: [SOURCE] }))[0]?.holds ?? [];
      expect(firstHolds[0]).toMatchObject({ path: 'notes/dest.md', code: 'frontmatter_slug_conflict' });
      expect(firstHolds[0]?.meta.rename_from).toMatchObject({ slug: 'notes/live', pageId: liveOrig.id });

      // Mutate the origin page in DB (making held rename stale) and fix the stray slug line in Git.
      await engine.transaction(tx => withCoordinatedWrite(tx, [SOURCE], async () => {
        await tx.executeRaw("UPDATE pages SET compiled_truth = compiled_truth || '\nDB edit.', knowledge_revision = gen_random_uuid() WHERE source_id=$1 AND id=$2", [SOURCE, liveOrig.id]);
      }, { requestId: null, principal: { kind: 'local_cli', id: 'test-db-edit' } }));
      writeFileSync(join(root, 'notes/dest.md'), note('Live Source', 'Original live note content.'));
      await commitAll(root, 'fix frontmatter on dest.md');

      // Sync must emit rename_held (NOT concurrent_write!), keeping notes/live alive until frontmatter repair runs.
      const heldSync = await performManagedSync(engine, SYNC_OPTS);
      expect(heldSync).toMatchObject({ status: 'synced' });
      expect(heldSync.held?.[0]).toMatchObject({ path: 'notes/dest.md', code: 'rename_held', reason: 'rename_source_changed' });
      const renameHolds = (await readGitSourceHolds(engine, { sourceIds: [SOURCE] }))[0]?.holds ?? [];
      expect(renameHolds.map(h => [h.path, h.code, h.meta.reason])).toEqual([['notes/dest.md', 'rename_held', 'rename_source_changed']]);
      expect((await pageRow(engine, 'notes/live'))?.deleted_at).toBeNull();

      // Frontmatter repair (--include-ambiguous) must propose and apply the re-bound rename (NOT reject with page_deleted),
      // vacating the .mdx tombstone to notes/dest~purged-<id> and moving notes/live onto notes/dest.
      const scope = await resolveRepairScope(engine, SOURCE);
      const plan = await frontmatterRepair.plan(engine, scope, null, { apply: false, includeAmbiguous: true });
      expect(plan.items.length).toBe(1);
      const outcome = await frontmatterRepair.apply(ctx, plan.items[0]!, { embed: false });
      expect(outcome).toMatchObject({ applied: true, outcome: 'repaired' });
      expect((await pageRow(engine, 'notes/dest'))?.id).toBe(liveOrig.id);
      expect((await pageRow(engine, 'notes/live'))).toBeNull();
      expect((await pageRow(engine, `notes/dest~purged-${oldMdx.id}`))?.source_path).toBeNull();
      // Subsequent sync converges cleanly with zero holds once frontmatter repair applied.
      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'up_to_date' });
      expect((await readGitSourceHolds(engine, { sourceIds: [SOURCE] }))[0]?.holds ?? []).toEqual([]);
    }, { setup: setupRepo, ...open() }), 240_000);

    test('code-file exclusion, vacateTombstoneForRename onMissing, and resumed F6 pageId attribution (settleCarried)', () => managedBrain(async ({ engine, root }) => {
      mkdirSync(join(root, 'src'), { recursive: true });
      mkdirSync(join(root, 'notes'), { recursive: true });
      writeFileSync(join(root, 'src/dead.ts'), 'export const dead = 1;\n');
      writeFileSync(join(root, 'src/live.ts'), 'export const live = 2;\n');
      writeFileSync(join(root, 'notes/check-missing.md'), note('Check Missing', 'Live note for onMissing test.'));
      await commitAll(root, 'seed code and note files');
      expect(await performManagedSync(engine, { ...SYNC_OPTS, strategy: 'auto' })).toMatchObject({ filesImported: 3 });

      const liveNote = (await pageRow(engine, 'notes/check-missing'))!;
      // vacateTombstoneForRename must throw onMissing when the destination is live (not soft-deleted).
      await expect(engine.transaction(tx => withCoordinatedWrite(tx, [SOURCE], () => vacateTombstoneForRename(tx, {
        sourceId: SOURCE,
        slug: 'notes/check-missing',
        tombstoneId: liveNote.id,
        onMissing: () => new Error('tombstone_missing_guard'),
        onAccessRestricted: () => new Error('unexpected_access'),
      }), { requestId: null, principal: { kind: 'local_cli', id: 'test-missing' } }))).rejects.toThrow('tombstone_missing_guard');

      // Code file rename onto a code tombstone must NOT claim tombstone rename in either dry-run or live sync.
      await gitAsync(root, 'rm', '-q', 'src/dead.ts');
      await commitAll(root, 'delete dead.ts');
      expect(await performManagedSync(engine, { ...SYNC_OPTS, strategy: 'auto' })).toMatchObject({ status: 'synced', deleted: 1 });
      await gitAsync(root, 'mv', 'src/live.ts', 'src/dead.ts');
      await commitAll(root, 'mv live.ts onto dead.ts');
      expect(await performManagedSync(engine, { ...SYNC_OPTS, strategy: 'auto', dryRun: true })).toMatchObject({ status: 'dry_run', renamed: 0 });
      expect(await performManagedSync(engine, { ...SYNC_OPTS, strategy: 'auto' })).toMatchObject({ status: 'synced', renamed: 0 });

      // Carried/resumed tombstone rename must record F6 against live renameFrom.pageId (NOT vacated tombstone page_id),
      // while an image rename must keep destination page_id.
      const binding = (await getWorktreeBinding(engine, SOURCE))!;
      const mdReqId = randomUUID();
      const imgReqId = randomUUID();
      await engine.transaction(async tx => {
        await tx.executeRaw("SELECT set_config('gbrain.persistence_protocol', '2', true)");
        await tx.executeRaw(
          `INSERT INTO persistence_requests (id, request_id, operation, source_id, source_incarnation, worktree_id, slug, page_id, principal_kind, principal_id, digest, authority, intent_bytes, terminal_reservation, state, intent, outcome)
           VALUES ($1::uuid, $2::uuid, 'managed_sync_import', $3, $4::uuid, $5::uuid, 'notes/f6-md', 901, 'local_cli', 'test', 'dig-md', '{}'::jsonb, 64, 64, 'committed',
             $6::text::jsonb, '{"status":"renamed","revision":"rev-md-1","noop":false,"chunks":1}'::jsonb),
           ($7::uuid, $8::uuid, 'managed_sync_import', $3, $4::uuid, $5::uuid, 'assets/f6-img', 902, 'local_cli', 'test', 'dig-img', '{}'::jsonb, 64, 64, 'committed',
             $9::text::jsonb, '{"status":"renamed","revision":"rev-img-1","noop":false,"chunks":1}'::jsonb)`,
          [
            mdReqId, randomUUID(), SOURCE, binding.source_incarnation, binding.worktree_id,
            JSON.stringify({ kind: 'managed_sync_import', sourcePath: 'notes/f6-md.md', renameFrom: { pageId: 777, slug: 'notes/f6-old', sourcePath: 'notes/f6-old.md', revision: 'rev-0' } }),
            imgReqId, randomUUID(),
            JSON.stringify({ kind: 'managed_sync_import', sourcePath: 'assets/f6-img.png', renameFrom: { pageId: 888, slug: 'assets/f6-old', sourcePath: 'assets/f6-old.png', revision: 'rev-0' } }),
          ],
        );
      });
      const { value: carried, committed } = await withF6SyncCommittedTracker(() => settleCarried(engine, [mdReqId, imgReqId]));
      expect(carried.counts.renamed).toBe(2);
      expect(committed.get('notes/f6-md')).toEqual({ pageId: 777, revision: 'rev-md-1' });
      expect(committed.get('assets/f6-img')).toEqual({ pageId: 902, revision: 'rev-img-1' });
    }, { setup: setupRepo, ...open() }), 240_000);

    test('vacateTombstoneForRename preserves cross-page facts.entity_slug and fact_withdrawals suppression while moving tombstone-owned stores', () => managedBrain(async ({ engine, root }) => {
      mkdirSync(join(root, 'people'), { recursive: true });
      mkdirSync(join(root, 'meetings'), { recursive: true });
      writeFileSync(join(root, 'people/alice-example.md'), note('Alice Example', 'Original profile.'));
      writeFileSync(join(root, 'people/alice-v2.md'), note('Alice V2', 'Updated profile moving into people/alice-example.'));
      writeFileSync(join(root, 'meetings/q1.md'), note('Q1 Sync', 'Meeting referencing Alice Example.'));
      await commitAll(root, 'seed entity facts and withdrawals');
      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'first_sync', filesImported: 3 });

      const oldAlice = (await pageRow(engine, 'people/alice-example'))!;
      const liveAlice = (await pageRow(engine, 'people/alice-v2'))!;

      // Insert cross-page live facts referencing people/alice-example, a tombstone-owned fence fact, AND a fact withdrawal for a forgotten claim.
      const forgottenClaim = 'Alice Example previously worked at Deprecated Corp';
      const { meetingFact, incomingFact, tombFenceFact } = await engine.transaction(tx => withCoordinatedWrite(tx, [SOURCE], async () => {
        const meetingFact = await tx.insertFact({ fact: 'Alice Example led Q1 planning', source: 'meetings/q1', entity_slug: 'people/alice-example', visibility: 'world' }, { source_id: SOURCE });
        const incomingFact = await tx.insertFact({ fact: 'Alice Example owns the roadmap', source: 'people/alice-v2', entity_slug: 'people/alice-example', visibility: 'world' }, { source_id: SOURCE });
        const tombFenceFact = await tx.insertFact({ fact: 'Legacy tombstone fence fact', source: 'people/alice-example', entity_slug: 'people/alice-example', visibility: 'world' }, { source_id: SOURCE });
        await tx.executeRaw('UPDATE facts SET source_markdown_slug=$2 WHERE id=$1', [meetingFact.id, 'meetings/q1']);
        await tx.executeRaw('UPDATE facts SET source_markdown_slug=$2 WHERE id=$1', [incomingFact.id, 'people/alice-v2']);
        await tx.executeRaw('UPDATE facts SET source_markdown_slug=$2 WHERE id=$1', [tombFenceFact.id, 'people/alice-example']);
        await tx.executeRaw(
          `INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash)
           VALUES ($1, 'world', 'people/alice-example', gbrain_fact_fingerprint($2)) ON CONFLICT DO NOTHING`,
          [SOURCE, forgottenClaim],
        );
        return { meetingFact, incomingFact, tombFenceFact };
      }, { requestId: null, principal: { kind: 'local_cli', id: 'test-seed-facts' } }));

      await gitAsync(root, 'rm', '-q', 'people/alice-example.md');
      await commitAll(root, 'delete old alice profile');
      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'synced', deleted: 1 });

      await gitAsync(root, 'mv', 'people/alice-v2.md', 'people/alice-example.md');
      await commitAll(root, 'rename alice-v2 onto alice-example');
      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'synced', renamed: 1, deleted: 0 });
      expect((await pageRow(engine, 'people/alice-example'))?.id).toBe(liveAlice.id);

      // Cross-page facts.entity_slug MUST remain 'people/alice-example' (never corrupted to ~purged-<id>!),
      // while the tombstone's own fence fact moves its source_markdown_slug onto ~purged-<id>.
      const factsAfter = await engine.executeRaw<{ id: number; entity_slug: string | null; source_markdown_slug: string | null }>(
        'SELECT id, entity_slug, source_markdown_slug FROM facts WHERE source_id=$1 AND id=ANY($2::bigint[]) ORDER BY id',
        [SOURCE, [meetingFact.id, incomingFact.id, tombFenceFact.id]],
      );
      expect(factsAfter.map(r => [r.entity_slug, r.source_markdown_slug])).toEqual([
        ['people/alice-example', 'meetings/q1'],
        ['people/alice-example', 'people/alice-example'],
        ['people/alice-example', `people/alice-example~purged-${oldAlice.id}`],
      ]);

      // Withdrawal subject MUST remain 'people/alice-example' (never moved to ~purged-<id>) and keep suppressing the forgotten claim!
      const withdrawals = await engine.executeRaw<{ subject: string }>('SELECT subject FROM fact_withdrawals WHERE source_id=$1', [SOURCE]);
      expect(withdrawals.map(r => r.subject)).toEqual(['people/alice-example']);
      const reupserted = await engine.transaction(tx => withCoordinatedWrite(tx, [SOURCE], () =>
        tx.insertFact({ fact: forgottenClaim, source: 'meetings/q1', entity_slug: 'people/alice-example', visibility: 'world' }, { source_id: SOURCE }),
      { requestId: null, principal: { kind: 'local_cli', id: 'test-reupsert-fact' } }));
      const [reRow] = await engine.executeRaw<{ expired_at: string | null }>('SELECT expired_at FROM facts WHERE id=$1', [reupserted.id]);
      expect(reRow?.expired_at).not.toBeNull();

      // Revision attestation (arm1) must recognize the moved live page via renameFrom.pageId!
      const [movedMeta] = await engine.executeRaw<{ id: number; revision_write_request_id: string | null; knowledge_revision: string; source_path: string | null }>(
        'SELECT id, revision_write_request_id::text AS revision_write_request_id, knowledge_revision::text AS knowledge_revision, source_path FROM pages WHERE source_id=$1 AND id=$2',
        [SOURCE, liveAlice.id],
      );
      const binding = (await getWorktreeBinding(engine, SOURCE))!;
      const attested = await readRevisionAttestations(engine, SOURCE, binding.source_incarnation, [{
        pageId: movedMeta!.id,
        requestId: movedMeta!.revision_write_request_id,
        revision: movedMeta!.knowledge_revision,
        sourcePath: movedMeta!.source_path,
      }]);
      expect(attested).toHaveLength(1);
      expect(attested[0]?.arm1).toBe(true);
      expect((await pageRow(engine, `people/alice-example~purged-${oldAlice.id}`))?.source_path).toBeNull();
    }, { setup: setupRepo, ...open() }), 240_000);

    test('Pass 2 state-machine & security regressions: edited exact-rule hold persists across syncs, remote sync never bypasses hold, imports_only never revives user-deleted tombstone, and sync.holds=fail refuses renameHeld', () => managedBrain(async ({ engine, ctx, root }) => {
      mkdirSync(join(root, 'notes'), { recursive: true });
      writeFileSync(join(root, 'notes/edited-exact-rule.md'), note('Edited Exact Rule', 'Protected by exact page rule.'));
      writeFileSync(join(root, 'notes/edited-mover.md'), note('Edited Mover', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.', 'edited-mover-id'));
      writeFileSync(join(root, 'notes/adm-user-del.md'), note('Adm User Del', 'Deleted via delete_page before imports_only sync.'));
      writeFileSync(join(root, 'notes/adm-mover.md'), note('Adm Mover', 'Live page moved while deletes are paused.'));
      writeFileSync(join(root, 'notes/fail-tomb.md'), note('Fail Tomb', 'Target tombstone for sync.holds=fail check.'));
      writeFileSync(join(root, 'notes/fail-src.md'), note('Fail Src', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nLive page for sync.holds=fail renameHeld check.'));
      await commitAll(root, 'seed pass2 regression fixtures');
      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'first_sync', filesImported: 6 });

      const exactTomb = (await pageRow(engine, 'notes/edited-exact-rule'))!;
      const editedMover = (await pageRow(engine, 'notes/edited-mover'))!;
      const admTomb = (await pageRow(engine, 'notes/adm-user-del'))!;
      const admMover = (await pageRow(engine, 'notes/adm-mover'))!;
      const failTomb = (await pageRow(engine, 'notes/fail-tomb'))!;
      const failSrc = (await pageRow(engine, 'notes/fail-src'))!;

      // 1. Exact rule + edited git mv must preserve meta.rename_from across Pass 1 & Pass 2 AND remote=true must never revive!
      await proposeRevision(engine, SOURCE, [
        { id: 'exact-edited-rule', prefix: 'notes/edited-exact-rule', readable_by: ['member:alice-example'] },
      ], { origin: 'cli', store: 'database', approved: true });
      await gitAsync(root, 'rm', '-q', 'notes/edited-exact-rule.md');
      await commitAll(root, 'delete edited-exact-rule');
      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'synced', deleted: 1 });

      await gitAsync(root, 'mv', 'notes/edited-mover.md', 'notes/edited-exact-rule.md');
      writeFileSync(join(root, 'notes/edited-exact-rule.md'), note('Edited Mover', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nEdited during move.', 'edited-mover-id'));
      await commitAll(root, 'edited mv onto exact-rule tombstone');

      // Remote sync pass MUST leave exact-rule tombstone deleted and live mover untouched (no Round 2 readmission!).
      const clientId = `remote-tomb-${randomUUID()}`;
      await engine.executeRaw(
        `INSERT INTO oauth_clients(client_id, client_name, client_secret_hash, scope, source_id, allowed_operations)
         VALUES($1, 'example-remote', 'test-only', 'admin', $2, ARRAY['submit_job'])`,
        [clientId, SOURCE],
      );
      try {
        const remoteCtx = { engine, remote: true, sourceId: SOURCE, auth: { clientId, principal: { kind: 'oauth_client', id: clientId }, scopes: ['admin'], sourceId: SOURCE, allowedOperations: ['submit_job'] } } as unknown as OperationContext;
        const accepted = await prepareRemoteJob(remoteCtx, 'sync', { noPull: true });
        const remoteRes = await withSubmissionAuthority(accepted.authority, () => performManagedSync(engine, { ...(accepted.data as Record<string, unknown>), ...SYNC_OPTS }));
        expect(remoteRes).toMatchObject({ status: 'blocked_by_failures', reason: 'reconcile_host_required', modified: 0, renamed: 0, deleted: 0 });
        expect((await pageRow(engine, 'notes/edited-exact-rule'))?.deleted_at).not.toBeNull();
        expect((await pageRow(engine, 'notes/edited-mover'))?.deleted_at).toBeNull();
      } finally {
        await engine.executeRaw('DELETE FROM oauth_clients WHERE client_id=$1', [clientId]);
      }

      // Pass 1 local sync holds with meta.rename_from; Pass 2 (baselineCommit===HEAD) MUST STILL hold and keep edited-mover ALIVE!
      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'synced', renamed: 0, deleted: 0 });
      const holdAfterP1 = (await readGitSourceHolds(engine, { sourceIds: [SOURCE] }))[0]?.holds.find(h => h.path === 'notes/edited-exact-rule.md');
      expect(holdAfterP1?.meta.reason).toBe('tombstone_access_rule');
      expect(holdAfterP1?.meta.rename_from).toMatchObject({ slug: 'notes/edited-mover', pageId: editedMover.id });

      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'synced', renamed: 0, deleted: 0 });
      expect((await pageRow(engine, 'notes/edited-mover'))?.deleted_at).toBeNull();
      expect((await pageRow(engine, 'notes/edited-exact-rule'))?.deleted_at).not.toBeNull();
      expect((await pageRow(engine, 'notes/edited-exact-rule'))?.id).toBe(exactTomb.id);

      // Remove exact rule -> edited move completes cleanly with its edited bytes preserved!
      await proposeRevision(engine, SOURCE, [], { origin: 'cli' });
      const clearPrev = await previewApply(engine, SOURCE);
      expect(clearPrev.plan_hash).toBeTruthy();
      await applyApproved(engine, SOURCE, { expect: clearPrev.plan_hash!, approvedBy: 'test-owner' });
      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'synced', renamed: 1, deleted: 0 });
      expect((await pageRow(engine, 'notes/edited-exact-rule'))?.id).toBe(editedMover.id);
      expect((await pageRow(engine, 'notes/edited-exact-rule'))?.compiled_truth).toContain('Edited during move.');

      // 2. Under sync.admission='imports_only', git mv onto a delete_page tombstone MUST NOT revive the tombstone or duplicate live source!
      const admSnap = await engine.readPageSnapshot('notes/adm-user-del', { sourceId: SOURCE, includeDeleted: true });
      await operationsByName.delete_page!.handler(ctx, { slug: 'notes/adm-user-del', expected_revision: admSnap!.revision, request_id: randomUUID() });
      await settleManagedGitEffects(engine);
      await performManagedSync(engine, SYNC_OPTS);
      await gitAsync(root, 'mv', 'notes/adm-mover.md', 'notes/adm-user-del.md');
      await commitAll(root, 'mv onto user-deleted tombstone under imports_only');
      await engine.setConfig('sync.admission', 'imports_only');
      try {
        const admRes = await performManagedSync(engine, SYNC_OPTS);
        expect(admRes).toMatchObject({ modified: 0, renamed: 0, deleted: 0 });
        expect((await pageRow(engine, 'notes/adm-user-del'))?.id).toBe(admTomb.id);
        expect((await pageRow(engine, 'notes/adm-user-del'))?.deleted_at).not.toBeNull();
        expect((await pageRow(engine, 'notes/adm-mover'))?.id).toBe(admMover.id);
        expect((await pageRow(engine, 'notes/adm-mover'))?.deleted_at).toBeNull();
      } finally {
        await engine.unsetConfig('sync.admission');
      }
      // Once admission returns to normal, the rename completes cleanly.
      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'synced', renamed: 1, deleted: 0 });
      expect((await pageRow(engine, 'notes/adm-user-del'))?.id).toBe(admMover.id);
      expect((await pageRow(engine, 'notes/adm-mover'))).toBeNull();

      // 3. Under sync.holds='fail', a held rename onto a tombstone whose origin DB-edited MUST fail closed (never revive tombstone)!
      const failSnap = await engine.readPageSnapshot('notes/fail-tomb', { sourceId: SOURCE, includeDeleted: true });
      await operationsByName.delete_page!.handler(ctx, { slug: 'notes/fail-tomb', expected_revision: failSnap!.revision, request_id: randomUUID() });
      await settleManagedGitEffects(engine);
      await performManagedSync(engine, SYNC_OPTS);
      await gitAsync(root, 'mv', 'notes/fail-src.md', 'notes/fail-tomb.md');
      writeFileSync(join(root, 'notes/fail-tomb.md'), '---\ntype: note\ntitle: Fail Src\nslug: notes/bad-slug\n---\n# Fail Src\n\nLine 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nLive page for sync.holds=fail renameHeld check.\n');
      await commitAll(root, 'create held rename onto fail-tomb');
      await performManagedSync(engine, SYNC_OPTS);
      const failHold = (await readGitSourceHolds(engine, { sourceIds: [SOURCE] }))[0]?.holds.find(h => h.path === 'notes/fail-tomb.md');
      expect(failHold?.meta.rename_from).toMatchObject({ slug: 'notes/fail-src', pageId: failSrc.id });
      await engine.transaction(tx => withCoordinatedWrite(tx, [SOURCE], async () => {
        await tx.executeRaw("UPDATE pages SET compiled_truth = compiled_truth || '\nDB edit.', knowledge_revision = gen_random_uuid() WHERE source_id=$1 AND id=$2", [SOURCE, failSrc.id]);
      }, { requestId: null, principal: { kind: 'local_cli', id: 'test-fail-holds' } }));
      writeFileSync(join(root, 'notes/fail-tomb.md'), note('Fail Src', 'Clean frontmatter now.'));
      await commitAll(root, 'fix frontmatter on fail-tomb');
      await engine.setConfig('sync.holds', 'fail');
      try {
        await expect(performManagedSync(engine, SYNC_OPTS)).rejects.toMatchObject({ code: 'revision_conflict' });
        expect((await pageRow(engine, 'notes/fail-tomb'))?.id).toBe(failTomb.id);
        expect((await pageRow(engine, 'notes/fail-tomb'))?.deleted_at).not.toBeNull();
        expect((await pageRow(engine, 'notes/fail-src'))?.id).toBe(failSrc.id);
        expect((await pageRow(engine, 'notes/fail-src'))?.deleted_at).toBeNull();
      } finally {
        await engine.unsetConfig('sync.holds');
      }
    }, { setup: setupRepo, ...open() }), 240_000);

    test('unified pre-valve resolver: safe recovery wording, cls=import tombstones under imports_only and delete-valve trip, and deleted_same hold clearance', () => managedBrain(async ({ engine, ctx, root }) => {
      // 1. Recovery guidance must NEVER tell users to run --purge on a tombstone_access_rule held path.
      const msg = tombstoneAccessRuleMessage(SOURCE, 'notes/protected.md', 'notes/protected');
      expect(msg).not.toContain('--purge');
      expect(msg).not.toContain('gbrain delete');

      mkdirSync(join(root, 'notes'), { recursive: true });
      const sameBody = note('Shared Exact Body', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.');
      writeFileSync(join(root, 'notes/exact-same.md'), sameBody);
      writeFileSync(join(root, 'notes/live-same.md'), sameBody);
      writeFileSync(join(root, 'notes/sync-secret.md'), note('Sync Secret', 'Protected sync-deleted tombstone.'));
      writeFileSync(join(root, 'notes/mdx-tomb.mdx'), note('MDX Tomb', 'Deleted mdx tombstone reached via claims.'));
      writeFileSync(join(root, 'notes/mover-sync.md'), note('Mover Sync', 'Alpha 1.\nAlpha 2.\nAlpha 3.\nAlpha 4.\nAlpha 5.', 'mover-sync-id'));
      writeFileSync(join(root, 'notes/mover-mdx.md'), note('Mover MDX', 'Beta 1.\nBeta 2.\nBeta 3.\nBeta 4.\nBeta 5.', 'mover-mdx-id'));
      writeFileSync(join(root, 'notes/unrelated.md'), note('Unrelated Live', 'Should be withheld by sync.max_deletes=0.'));
      await commitAll(root, 'seed unified resolver fixtures');
      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'first_sync', filesImported: 7 });

      const exactSameTomb = (await pageRow(engine, 'notes/exact-same'))!;
      const liveSame = (await pageRow(engine, 'notes/live-same'))!;
      const syncSecretTomb = (await pageRow(engine, 'notes/sync-secret'))!;
      const mdxTomb = (await pageRow(engine, 'notes/mdx-tomb'))!;
      const moverSync = (await pageRow(engine, 'notes/mover-sync'))!;
      const moverMdx = (await pageRow(engine, 'notes/mover-mdx'))!;

      // Protect both notes/exact-same and notes/sync-secret with exact page access rules.
      await proposeRevision(engine, SOURCE, [
        { id: 'exact-same-rule', prefix: 'notes/exact-same', readable_by: ['member:alice-example'] },
        { id: 'sync-secret-rule', prefix: 'notes/sync-secret', readable_by: ['member:alice-example'] },
      ], { origin: 'cli', store: 'database', approved: true });

      // 2. deleted_same tombstone_access_rule hold must clear cleanly once its exact rule is removed!
      await engine.setConfig('sync.write_through', 'false');
      try {
        const sameSnap = await engine.readPageSnapshot('notes/exact-same', { sourceId: SOURCE, includeDeleted: true });
        await operationsByName.delete_page!.handler(ctx, { slug: 'notes/exact-same', expected_revision: sameSnap!.revision, request_id: randomUUID() });
      } finally {
        await engine.unsetConfig('sync.write_through');
      }
      await gitAsync(root, 'mv', '-f', 'notes/live-same.md', 'notes/exact-same.md');
      await commitAll(root, 'same-bytes git mv onto delete_page tombstone');
      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'synced', renamed: 0, deleted: 0 });
      const sameHold = (await readGitSourceHolds(engine, { sourceIds: [SOURCE] }))[0]?.holds.find(h => h.path === 'notes/exact-same.md');
      expect(sameHold?.code).toBe('page_identity_changed');
      expect(sameHold?.meta.reason).toBe('tombstone_access_rule');
      expect(gitHoldFix(sameHold!).user_message).not.toContain('--purge');
      expect((await pageRow(engine, 'notes/live-same'))?.deleted_at).toBeNull();
      expect((await pageRow(engine, 'notes/exact-same'))?.id).toBe(exactSameTomb.id);
      expect((await pageRow(engine, 'notes/exact-same'))?.deleted_at).not.toBeNull();

      // Remove exact-same-rule (keeping sync-secret-rule) -> deleted_same hold MUST clear and complete the rename!
      await proposeRevision(engine, SOURCE, [
        { id: 'sync-secret-rule', prefix: 'notes/sync-secret', readable_by: ['member:alice-example'] },
      ], { origin: 'cli' });
      const keepOnePrev = await previewApply(engine, SOURCE);
      await applyApproved(engine, SOURCE, { expect: keepOnePrev.plan_hash!, approvedBy: 'test-owner' });
      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'synced', renamed: 1, deleted: 0 });
      expect((await pageRow(engine, 'notes/exact-same'))?.id).toBe(liveSame.id);
      expect((await pageRow(engine, 'notes/exact-same'))?.deleted_at).toBeNull();
      expect((await pageRow(engine, 'notes/live-same'))).toBeNull();
      expect((await readGitSourceHolds(engine, { sourceIds: [SOURCE] }))[0]?.holds.find(h => h.path === 'notes/exact-same.md')).toBeUndefined();

      // 3. cls === 'import' tombstones (sync-deleted + .mdx->.md claims-routed) under sync.admission='imports_only'
      // MUST NEVER revive tombstones or bypass exact page access rules!
      await gitAsync(root, 'rm', '-q', 'notes/sync-secret.md', 'notes/mdx-tomb.mdx');
      await commitAll(root, 'sync-delete sync-secret and mdx-tomb');
      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'synced', deleted: 2 });

      await gitAsync(root, 'mv', 'notes/mover-sync.md', 'notes/sync-secret.md');
      writeFileSync(join(root, 'notes/sync-secret.md'), note('Mover Sync', 'Alpha 1.\nAlpha 2.\nAlpha 3.\nAlpha 4.\nAlpha 5.\nEdited on move.', 'mover-sync-id'));
      await gitAsync(root, 'mv', 'notes/mover-mdx.md', 'notes/mdx-tomb.md');
      writeFileSync(join(root, 'notes/mdx-tomb.md'), note('Mover MDX', 'Beta 1.\nBeta 2.\nBeta 3.\nBeta 4.\nBeta 5.\nEdited on mdx->md move.', 'mover-mdx-id'));
      await commitAll(root, 'edited git mv onto sync-deleted and mdx tombstones');

      await engine.setConfig('sync.admission', 'imports_only');
      try {
        const admRes = await performManagedSync(engine, SYNC_OPTS);
        expect(admRes).toMatchObject({ added: 0, modified: 0, renamed: 0, deleted: 0 });
        expect((await pageRow(engine, 'notes/sync-secret'))?.id).toBe(syncSecretTomb.id);
        expect((await pageRow(engine, 'notes/sync-secret'))?.deleted_at).not.toBeNull();
        expect((await pageRow(engine, 'notes/mdx-tomb'))?.id).toBe(mdxTomb.id);
        expect((await pageRow(engine, 'notes/mdx-tomb'))?.deleted_at).not.toBeNull();
        expect((await pageRow(engine, 'notes/mover-sync'))?.deleted_at).toBeNull();
        expect((await pageRow(engine, 'notes/mover-mdx'))?.deleted_at).toBeNull();
      } finally {
        await engine.unsetConfig('sync.admission');
      }

      // 4. Real delete-valve trip (sync.max_deletes='0') with an unrelated git rm MUST withhold unrelated delete,
      // exempt edited renames onto sync-deleted & .mdx->.md tombstones, complete mdx->md rename, and hold sync-secret!
      await gitAsync(root, 'rm', '-q', 'notes/unrelated.md');
      await commitAll(root, 'delete unrelated page to trip valve');
      await engine.setConfig('sync.max_deletes', '0');
      try {
        const valveRes = await performManagedSync(engine, SYNC_OPTS);
        expect(valveRes).toMatchObject({ status: 'synced', renamed: 1, deleted: 0 });
        expect(valveRes.deletes_withheld?.count).toBe(1);
        expect((await pageRow(engine, 'notes/unrelated'))?.deleted_at).toBeNull();
        expect((await pageRow(engine, 'notes/mdx-tomb'))?.id).toBe(moverMdx.id);
        expect((await pageRow(engine, 'notes/mdx-tomb'))?.compiled_truth).toContain('Edited on mdx->md move.');
        expect((await pageRow(engine, 'notes/mover-mdx'))).toBeNull();
        // sync-secret MUST stay held under tombstone_access_rule and mover-sync MUST stay alive!
        expect((await pageRow(engine, 'notes/sync-secret'))?.id).toBe(syncSecretTomb.id);
        expect((await pageRow(engine, 'notes/sync-secret'))?.deleted_at).not.toBeNull();
        expect((await pageRow(engine, 'notes/mover-sync'))?.id).toBe(moverSync.id);
        expect((await pageRow(engine, 'notes/mover-sync'))?.deleted_at).toBeNull();
        const secretHold = (await readGitSourceHolds(engine, { sourceIds: [SOURCE] }))[0]?.holds.find(h => h.path === 'notes/sync-secret.md');
        expect(secretHold?.meta.reason).toBe('tombstone_access_rule');
      } finally {
        await engine.unsetConfig('sync.max_deletes');
      }

      // 5. Safe non-destructive recovery: moving the held file to another path completes cleanly without losing live page!
      await gitAsync(root, 'mv', 'notes/sync-secret.md', 'notes/mover-sync-safe.md');
      await commitAll(root, 'move held rename off exact-rule tombstone');
      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'synced', renamed: 1, deleted: 1 });
      expect((await pageRow(engine, 'notes/mover-sync-safe'))?.id).toBe(moverSync.id);
      expect((await pageRow(engine, 'notes/mover-sync-safe'))?.compiled_truth).toContain('Edited on move.');
      expect((await pageRow(engine, 'notes/sync-secret'))?.id).toBe(syncSecretTomb.id);
      expect((await pageRow(engine, 'notes/sync-secret'))?.deleted_at).not.toBeNull();

      // 6. Shared-blob delete-valve check: with two byte-identical live files, renaming one onto a tombstone
      // and deleting the other under sync.max_deletes='0' MUST NOT let the second delete consume the confirmed rename's allowance!
      const sharedBody = note('Shared Blob', 'Identical body shared by mover and victim.');
      writeFileSync(join(root, 'notes/dup-tomb.md'), note('Dup Tomb', 'Tombstone to be replaced by dup-mover.'));
      writeFileSync(join(root, 'notes/dup-mover.md'), sharedBody);
      writeFileSync(join(root, 'notes/dup-victim.md'), sharedBody);
      await commitAll(root, 'seed shared-blob delete-valve fixture');
      await performManagedSync(engine, SYNC_OPTS);
      const dupMover = (await pageRow(engine, 'notes/dup-mover'))!;
      const dupVictim = (await pageRow(engine, 'notes/dup-victim'))!;
      await gitAsync(root, 'rm', '-q', 'notes/dup-tomb.md');
      await commitAll(root, 'delete dup-tomb');
      await performManagedSync(engine, SYNC_OPTS);

      await gitAsync(root, 'mv', 'notes/dup-mover.md', 'notes/dup-tomb.md');
      await gitAsync(root, 'rm', '-q', 'notes/dup-victim.md');
      await commitAll(root, 'rename dup-mover onto dup-tomb and rm byte-identical dup-victim');
      await engine.setConfig('sync.max_deletes', '0');
      try {
        const dupRes = await performManagedSync(engine, SYNC_OPTS);
        expect(dupRes).toMatchObject({ status: 'synced', renamed: 1, deleted: 0 });
        expect(dupRes.deletes_withheld?.count).toBe(1);
        expect((await pageRow(engine, 'notes/dup-tomb'))?.id).toBe(dupMover.id);
        expect((await pageRow(engine, 'notes/dup-victim'))?.id).toBe(dupVictim.id);
        expect((await pageRow(engine, 'notes/dup-victim'))?.deleted_at).toBeNull();
      } finally {
        await engine.unsetConfig('sync.max_deletes');
      }
    }, { setup: setupRepo, ...open() }), 240_000);

    test('in-flight protection: queued restore_page on deleted_same tombstone defers live origin delete and renameFrom open work reports writer_pending', () => managedBrain(async ({ engine, ctx, root }) => {
      mkdirSync(join(root, 'notes'), { recursive: true });
      const sameBody = note('Queued Same', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.');
      writeFileSync(join(root, 'notes/q-tomb.md'), sameBody);
      writeFileSync(join(root, 'notes/q-mover.md'), sameBody);
      await commitAll(root, 'seed in-flight deleted_same fixtures');
      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'first_sync', filesImported: 2 });

      const qTomb = (await pageRow(engine, 'notes/q-tomb'))!;
      const qMover = (await pageRow(engine, 'notes/q-mover'))!;
      await engine.setConfig('sync.write_through', 'false');
      try {
        const snap = await engine.readPageSnapshot('notes/q-tomb', { sourceId: SOURCE, includeDeleted: true });
        await operationsByName.delete_page!.handler(ctx, { slug: 'notes/q-tomb', expected_revision: snap!.revision, request_id: randomUUID() });
      } finally {
        await engine.unsetConfig('sync.write_through');
      }
      await gitAsync(root, 'mv', '-f', 'notes/q-mover.md', 'notes/q-tomb.md');
      await commitAll(root, 'same-bytes git mv onto deleted_same tombstone with open work');

      // Insert a synthetic queued request on q-tomb (simulating queued restore_page / delete_page --purge)
      // while the consumer is paused; sync MUST treat q-tomb as in-flight and MUST NOT delete q-mover!
      const binding = (await getWorktreeBinding(engine, SOURCE))!;
      const queuedReqId = randomUUID();
      await engine.transaction(tx => withCoordinatedWrite(tx, [SOURCE], async () => {
        await tx.executeRaw("SELECT set_config('gbrain.persistence_protocol', '2', true)");
        await tx.executeRaw(
          `INSERT INTO persistence_requests (id, request_id, source_id, source_incarnation, worktree_id, operation, slug, page_id, digest, intent_bytes, terminal_reservation, state, principal_kind, principal_id, authority, intent)
           VALUES (gen_random_uuid(), $1::uuid, $2, $3::uuid, $4::uuid, 'restore_page', 'notes/q-tomb', $5, $6, 0, 0, 'running', 'local_cli', 'test-inflight', '{"writer":{"remote":false}}'::jsonb, '{"kind":"restore_page"}'::jsonb)`,
          [queuedReqId, SOURCE, binding.source_incarnation, binding.worktree_id, qTomb.id, randomUUID()],
        );
      }, { requestId: null, principal: { kind: 'local_cli', id: 'test-seed-inflight' } }));
      try {
        const pendingRes = await performManagedSync(engine, SYNC_OPTS);
        expect(pendingRes).toMatchObject({ status: 'partial', reason: 'writer_pending', deleted: 0, renamed: 0 });
        expect(pendingRes.managedWrite?.write_request.request_id).toBe(queuedReqId);
        const admitted = await engine.executeRaw<{ n: number | string }>(
          "SELECT count(*) AS n FROM persistence_requests WHERE source_id=$1 AND state IN ('queued','running','recovering') AND intent->>'kind'='managed_sync_import' AND slug='notes/q-tomb'",
          [SOURCE],
        );
        expect(Number(admitted[0]?.n ?? 0)).toBe(0);
        expect((await pageRow(engine, 'notes/q-mover'))?.id).toBe(qMover.id);
        expect((await pageRow(engine, 'notes/q-mover'))?.deleted_at).toBeNull();
        expect((await pageRow(engine, 'notes/q-tomb'))?.deleted_at).not.toBeNull();
      } finally {
        await engine.transaction(async tx => {
          await tx.executeRaw("SELECT set_config('gbrain.persistence_protocol', '2', true)");
          await tx.executeRaw("UPDATE persistence_requests SET state='cancelled', completed_at=now() WHERE request_id=$1::uuid", [queuedReqId]);
        });
      }

      // Also verify an open rename request matching ONLY via intent->'renameFrom'->>'pageId' / sourcePath is recognized by openInFlightRequest!
      const renameReqId = randomUUID();
      await engine.transaction(tx => withCoordinatedWrite(tx, [SOURCE], async () => {
        await tx.executeRaw("SELECT set_config('gbrain.persistence_protocol', '2', true)");
        await tx.executeRaw(
          `INSERT INTO persistence_requests (id, request_id, source_id, source_incarnation, worktree_id, operation, slug, page_id, digest, intent_bytes, terminal_reservation, state, principal_kind, principal_id, authority, intent)
           VALUES (gen_random_uuid(), $1::uuid, $2, $3::uuid, $4::uuid, 'submit_job', 'notes/other-dest', NULL, $5, 0, 0, 'running', 'local_cli', 'test-inflight', '{"writer":{"remote":false}}'::jsonb, $6::text::jsonb)`,
          [renameReqId, SOURCE, binding.source_incarnation, binding.worktree_id, randomUUID(), JSON.stringify({ kind: 'managed_sync_import', sourcePath: 'notes/other-dest.md', path: 'notes/other-dest.md', renameFrom: { pageId: qMover.id, slug: 'notes/q-mover', sourcePath: 'notes/q-mover.md', revision: 'rev' } })],
        );
      }, { requestId: null, principal: { kind: 'local_cli', id: 'test-seed-rename-inflight' } }));
      try {
        const pendingRename = await performManagedSync(engine, SYNC_OPTS);
        expect(pendingRename).toMatchObject({ status: 'partial', reason: 'writer_pending', deleted: 0, renamed: 0 });
        expect(pendingRename.managedWrite?.write_request.request_id).toBe(renameReqId);
      } finally {
        await engine.transaction(async tx => {
          await tx.executeRaw("SELECT set_config('gbrain.persistence_protocol', '2', true)");
          await tx.executeRaw("UPDATE persistence_requests SET state='cancelled', completed_at=now() WHERE request_id=$1::uuid", [renameReqId]);
        });
      }

      // Once open work finishes, the same-bytes rename completes cleanly!
      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'synced', renamed: 1, deleted: 0 });
      expect((await pageRow(engine, 'notes/q-tomb'))?.id).toBe(qMover.id);
      expect((await pageRow(engine, 'notes/q-mover'))).toBeNull();
    }, { setup: setupRepo, ...open() }), 240_000);

    test('red-team regressions: dirty committed-mode tombstone rename preserves live source, dirty-twin unmatchedPromoted keeps tombstone_edited hold, and imports_only writes no spurious deletes_withheld', () => managedBrain(async ({ engine, ctx, root }) => {
      mkdirSync(join(root, 'notes'), { recursive: true });
      const twinBody = note('Twin Shared', 'Shared bytes across leaving origin, tombstone, and dirty twin.');
      writeFileSync(join(root, 'notes/dirty-tomb.md'), note('Dirty Tomb', 'User-deleted tombstone target for staged dirty rename.'));
      writeFileSync(join(root, 'notes/dirty-src.md'), note('Dirty Src', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nLive page renamed onto dirty tombstone.', 'dirty-src-id'));
      writeFileSync(join(root, 'notes/twin-tomb.md'), twinBody);
      writeFileSync(join(root, 'notes/twin-src.md'), twinBody);
      writeFileSync(join(root, 'notes/imp-tomb.md'), note('Imp Tomb', 'Tombstone for imports_only valve check.'));
      writeFileSync(join(root, 'notes/imp-src.md'), note('Imp Src', 'Live page renamed under imports_only with max_deletes=0.'));
      await commitAll(root, 'seed red-team regression fixtures');
      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'first_sync', filesImported: 6 });

      const dirtyTomb = (await pageRow(engine, 'notes/dirty-tomb'))!;
      const dirtySrc = (await pageRow(engine, 'notes/dirty-src'))!;
      const twinTomb = (await pageRow(engine, 'notes/twin-tomb'))!;
      const impTomb = (await pageRow(engine, 'notes/imp-tomb'))!;
      const impSrc = (await pageRow(engine, 'notes/imp-src'))!;

      // Delete user-deleted tombstones via delete_page (syncDeleted !== true) and sync cleanly.
      for (const slug of ['notes/dirty-tomb', 'notes/twin-tomb', 'notes/imp-tomb']) {
        const snap = await engine.readPageSnapshot(slug, { sourceId: SOURCE, includeDeleted: true });
        await operationsByName.delete_page!.handler(ctx, { slug, expected_revision: snap!.revision, request_id: randomUUID() });
      }
      await settleManagedGitEffects(engine);
      await performManagedSync(engine, SYNC_OPTS);

      // 1. Committed-mode staged dirty edit on a user-deleted tombstone rename MUST hold worktree_dirty with meta.rename_from and keep live dirty-src ALIVE!
      await gitAsync(root, 'mv', 'notes/dirty-src.md', 'notes/dirty-tomb.md');
      writeFileSync(join(root, 'notes/dirty-tomb.md'), note('Dirty Src', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nEdited in commit.', 'dirty-src-id'));
      await commitAll(root, 'edited mv onto user-deleted dirty-tomb');
      // Stage an uncommitted edit on dirty-tomb.md before sync runs (dirty === 'staged').
      writeFileSync(join(root, 'notes/dirty-tomb.md'), note('Dirty Src', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nStaged edit on top.', 'dirty-src-id'));
      await gitAsync(root, 'add', 'notes/dirty-tomb.md');

      const dirtyRes = await performManagedSync(engine, SYNC_OPTS);
      expect(dirtyRes).toMatchObject({ status: 'synced', deleted: 0, renamed: 0 });
      expect((await pageRow(engine, 'notes/dirty-src'))?.id).toBe(dirtySrc.id);
      expect((await pageRow(engine, 'notes/dirty-src'))?.deleted_at).toBeNull();
      expect((await pageRow(engine, 'notes/dirty-tomb'))?.id).toBe(dirtyTomb.id);
      expect((await pageRow(engine, 'notes/dirty-tomb'))?.deleted_at).not.toBeNull();
      const dirtyHold = (await readGitSourceHolds(engine, { sourceIds: [SOURCE] }))[0]?.holds.find(h => h.path === 'notes/dirty-tomb.md');
      expect(dirtyHold?.code).toBe('worktree_dirty');
      expect(dirtyHold?.meta.rename_from).toMatchObject({ slug: 'notes/dirty-src', pageId: dirtySrc.id });

      // Once the staged edit is committed, sync completes the rename and clears the hold cleanly!
      await gitAsync(root, '-c', 'user.name=Example Writer', '-c', 'user.email=writer@example.invalid', 'commit', '-m', 'commit staged edit on dirty-tomb');
      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'synced', renamed: 1, deleted: 0 });
      expect((await pageRow(engine, 'notes/dirty-tomb'))?.id).toBe(dirtySrc.id);
      expect((await pageRow(engine, 'notes/dirty-tomb'))?.compiled_truth).toContain('Staged edit on top.');
      expect((await pageRow(engine, 'notes/dirty-src'))).toBeNull();
      expect((await readGitSourceHolds(engine, { sourceIds: [SOURCE] }))[0]?.holds.find(h => h.path === 'notes/dirty-tomb.md')).toBeUndefined();

      // 2. Same-blob dirty twin coexisting with leaving origin + restored user-deleted tombstone MUST keep a persisted tombstone_edited hold (never converge with 0 holds)!
      await gitAsync(root, 'rm', '-q', 'notes/twin-src.md');
      writeFileSync(join(root, 'notes/twin-tomb.md'), twinBody);
      writeFileSync(join(root, 'notes/twin-dirty.md'), twinBody);
      await commitAll(root, 'remove twin-src and commit identical twin-tomb + twin-dirty');
      // Dirty twin-dirty.md in working tree so its committed level still equals twinBody while cls==='dirty'.
      writeFileSync(join(root, 'notes/twin-dirty.md'), note('Twin Shared', 'Uncommitted edit on twin-dirty.'));

      await performManagedSync(engine, SYNC_OPTS);
      const twinHold = (await readGitSourceHolds(engine, { sourceIds: [SOURCE] }))[0]?.holds.find(h => h.path === 'notes/twin-tomb.md');
      expect(twinHold?.code).toBe('file_drift');
      expect(twinHold?.meta.state).toBe('tombstone_edited');
      expect((await pageRow(engine, 'notes/twin-tomb'))?.id).toBe(twinTomb.id);
      expect((await pageRow(engine, 'notes/twin-tomb'))?.deleted_at).not.toBeNull();
      // Restore twin-dirty.md so repo is clean for step 3.
      await gitAsync(root, 'checkout', '--', 'notes/twin-dirty.md');

      // 3. Under sync.admission='imports_only' + sync.max_deletes='0', pausing a tombstone rename MUST NOT write a spurious deletes_withheld record!
      await gitAsync(root, 'mv', 'notes/imp-src.md', 'notes/imp-tomb.md');
      await commitAll(root, 'mv imp-src onto imp-tomb under imports_only');
      await engine.setConfig('sync.admission', 'imports_only');
      await engine.setConfig('sync.max_deletes', '0');
      try {
        const pausedRes = await performManagedSync(engine, SYNC_OPTS);
        expect(pausedRes).toMatchObject({ renamed: 0, deleted: 0 });
        expect(pausedRes.deletes_withheld).toBeUndefined();
        expect((await pageRow(engine, 'notes/imp-src'))?.id).toBe(impSrc.id);
        expect((await pageRow(engine, 'notes/imp-src'))?.deleted_at).toBeNull();
        expect((await pageRow(engine, 'notes/imp-tomb'))?.id).toBe(impTomb.id);
        expect((await pageRow(engine, 'notes/imp-tomb'))?.deleted_at).not.toBeNull();
      } finally {
        await engine.unsetConfig('sync.admission');
        await engine.unsetConfig('sync.max_deletes');
      }
      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'synced', renamed: 1, deleted: 0 });
      expect((await pageRow(engine, 'notes/imp-tomb'))?.id).toBe(impSrc.id);
      expect((await pageRow(engine, 'notes/imp-src'))).toBeNull();
    }, { setup: setupRepo, ...open() }), 240_000);

    test('Pass 2 red-team regressions: unstaged remote dirty boundary, unmatchedPromoted fault-point recovery, multi-round imports_only & after_freeze pass-over, and remote dirty non-tombstone twin', () => managedBrain(async ({ engine, ctx, root }) => {
      mkdirSync(join(root, 'notes'), { recursive: true });
      const runRemote = async () => {
        const clientId = `remote-p2-${randomUUID()}`;
        await engine.executeRaw(
          `INSERT INTO oauth_clients(client_id, client_name, client_secret_hash, scope, source_id, allowed_operations)
           VALUES($1, 'example-remote', 'test-only', 'admin', $2, ARRAY['submit_job'])`,
          [clientId, SOURCE],
        );
        try {
          const remoteCtx = { engine, remote: true, sourceId: SOURCE, auth: { clientId, principal: { kind: 'oauth_client', id: clientId }, scopes: ['admin'], sourceId: SOURCE, allowedOperations: ['submit_job'] } } as unknown as OperationContext;
          const accepted = await prepareRemoteJob(remoteCtx, 'sync', { noPull: true });
          const res = await withSubmissionAuthority(accepted.authority, () => performManagedSync(engine, { ...(accepted.data as Record<string, unknown>), ...SYNC_OPTS }));
          const reqs = await engine.executeRaw<{ id: string }>('SELECT id FROM persistence_requests WHERE principal_id=$1', [clientId]);
          return { res, reqs };
        } finally {
          await engine.executeRaw('DELETE FROM oauth_clients WHERE client_id=$1', [clientId]);
        }
      };

      const twinExact = note('Remote Twin', 'Shared committed bytes for remote non-tombstone twin test.');
      const freezeBody = note('Freeze Src', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nBase body.', 'freeze-src-id');
      writeFileSync(join(root, 'notes/u-tomb.md'), note('Unstaged Tomb', 'Old user-deleted content.'));
      writeFileSync(join(root, 'notes/u-src.md'), note('Unstaged Src', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nLive note.', 'u-src-id'));
      writeFileSync(join(root, 'notes/ghost-mdx.mdx'), note('Ghost MDX', 'User-deleted claimless mdx tombstone.'));
      writeFileSync(join(root, 'notes/ghost-src.md'), note('Ghost Src', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nHeld rename source.', 'ghost-src-id'));
      writeFileSync(join(root, 'notes/direct-tomb.md'), note('Direct Tomb', 'User-deleted direct tombstone for fault-point unmatchedPromoted.'));
      writeFileSync(join(root, 'notes/direct-src.md'), note('Direct Src', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nDirect held rename source.', 'direct-src-id'));
      writeFileSync(join(root, 'notes/imp2-tomb.md'), note('Imp2 Tomb', 'User-deleted direct tombstone under multi-round imports_only.'));
      writeFileSync(join(root, 'notes/imp2-src.md'), note('Imp2 Src', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nImp2 direct source.', 'imp2-src-id'));
      writeFileSync(join(root, 'notes/imp2-mdx.mdx'), note('Imp2 MDX', 'User-deleted claimless mdx under multi-round imports_only.'));
      writeFileSync(join(root, 'notes/imp2-mdx-src.md'), note('Imp2 MDX Src', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nImp2 mdx source.', 'imp2-mdx-src-id'));
      writeFileSync(join(root, 'notes/freeze-tomb.md'), note('Freeze Tomb', 'User-deleted tombstone hit by after_freeze pass-over.'));
      writeFileSync(join(root, 'notes/freeze-src.md'), freezeBody);
      writeFileSync(join(root, 'notes/rtwin-tomb.md'), twinExact);
      writeFileSync(join(root, 'notes/rtwin-src.md'), twinExact);
      await commitAll(root, 'seed Pass 2 red-team regressions');
      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'first_sync', filesImported: 14 });

      const uTomb = (await pageRow(engine, 'notes/u-tomb'))!;
      const uSrc = (await pageRow(engine, 'notes/u-src'))!;
      const ghostMdx = (await pageRow(engine, 'notes/ghost-mdx'))!;
      const directTomb = (await pageRow(engine, 'notes/direct-tomb'))!;
      const imp2Tomb = (await pageRow(engine, 'notes/imp2-tomb'))!;
      const imp2Src = (await pageRow(engine, 'notes/imp2-src'))!;
      const imp2Mdx = (await pageRow(engine, 'notes/imp2-mdx'))!;
      const imp2MdxSrc = (await pageRow(engine, 'notes/imp2-mdx-src'))!;
      const freezeSrc = (await pageRow(engine, 'notes/freeze-src'))!;
      const rtwinSrc = (await pageRow(engine, 'notes/rtwin-src'))!;

      for (const slug of ['notes/u-tomb', 'notes/ghost-mdx', 'notes/direct-tomb', 'notes/imp2-tomb', 'notes/imp2-mdx', 'notes/freeze-tomb', 'notes/rtwin-tomb']) {
        const snap = await engine.readPageSnapshot(slug, { sourceId: SOURCE, includeDeleted: true });
        await operationsByName.delete_page!.handler(ctx, { slug, expected_revision: snap!.revision, request_id: randomUUID() });
      }
      await settleManagedGitEffects(engine);
      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'synced' });

      // 1. Unstaged dirty edit on user-deleted tombstone under remote sync: 0 holds, 0 admitted writes, reconcile_host_required, live source preserved.
      await gitAsync(root, 'rm', '-q', 'notes/u-src.md');
      writeFileSync(join(root, 'notes/u-tomb.md'), note('Unstaged Src', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nCommitted rename.', 'u-src-id'));
      await commitAll(root, 'edited mv u-src -> u-tomb');
      writeFileSync(join(root, 'notes/u-tomb.md'), note('Unstaged Src', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nUnstaged disk edit.', 'u-src-id'));
      const remoteDirty = await runRemote();
      expect(remoteDirty.res).toMatchObject({ status: 'blocked_by_failures', reason: 'reconcile_host_required', renamed: 0, deleted: 0 });
      expect(remoteDirty.reqs).toHaveLength(0);
      expect((await readGitSourceHolds(engine, { sourceIds: [SOURCE] }))[0]?.holds.find(h => h.path === 'notes/u-tomb.md')).toBeUndefined();
      expect((await pageRow(engine, 'notes/u-src'))?.id).toBe(uSrc.id);
      expect((await pageRow(engine, 'notes/u-src'))?.deleted_at).toBeNull();
      expect((await pageRow(engine, 'notes/u-tomb'))?.id).toBe(uTomb.id);
      expect((await pageRow(engine, 'notes/u-tomb'))?.deleted_at).not.toBeNull();
      await gitAsync(root, 'checkout', '--', 'notes/u-tomb.md');
      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'synced', renamed: 1, deleted: 0 });
      expect((await pageRow(engine, 'notes/u-tomb'))?.id).toBe(uSrc.id);

      // 2. Unmatched promoted claimless (.mdx -> .md) AND direct tombstones when origin vanishes at sync:batch_entries MUST hold tombstone_edited (never revive!).
      await gitAsync(root, 'rm', '-q', 'notes/ghost-src.md', 'notes/direct-src.md');
      writeFileSync(join(root, 'notes/ghost-mdx.md'), note('Ghost Src', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nHeld rename source.\nEdited move.', 'ghost-src-id'));
      writeFileSync(join(root, 'notes/direct-tomb.md'), note('Direct Src', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nDirect held rename source.\nEdited move.', 'direct-src-id'));
      await commitAll(root, 'move ghost-src and direct-src onto tombstones');
      writeFileSync(join(root, 'notes/ghost-mdx.md'), note('Ghost Src', 'Dirty pause.', 'ghost-src-id'));
      writeFileSync(join(root, 'notes/direct-tomb.md'), note('Direct Src', 'Dirty pause.', 'direct-src-id'));
      await performManagedSync(engine, SYNC_OPTS);
      const seededHolds = (await readGitSourceHolds(engine, { sourceIds: [SOURCE] }))[0]?.holds ?? [];
      expect(seededHolds.find(h => h.path === 'notes/ghost-mdx.md')?.code).toBe('worktree_dirty');
      expect(seededHolds.find(h => h.path === 'notes/direct-tomb.md')?.code).toBe('worktree_dirty');
      // Commit clean edited versions so HEAD moves, heldRenames re-screens, and sync:batch_entries fires!
      writeFileSync(join(root, 'notes/ghost-mdx.md'), note('Ghost Src', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nHeld rename source.\nClean commit.', 'ghost-src-id'));
      writeFileSync(join(root, 'notes/direct-tomb.md'), note('Direct Src', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nDirect held rename source.\nClean commit.', 'direct-src-id'));
      await commitAll(root, 'commit clean ghost-mdx and direct-tomb');
      let firedBatchFault = false;
      installFaultHook(async point => {
        if (point !== 'sync:batch_entries' || firedBatchFault) return;
        firedBatchFault = true;
        for (const s of ['notes/ghost-src', 'notes/direct-src']) {
          const snap = await engine.readPageSnapshot(s, { sourceId: SOURCE, includeDeleted: true });
          if (snap && snap.page.deleted_at == null) {
            await engine.setConfig('sync.write_through', 'false');
            try { await operationsByName.delete_page!.handler(ctx, { slug: s, expected_revision: snap.revision, request_id: randomUUID() }); }
            finally { await engine.unsetConfig('sync.write_through'); }
          }
        }
      });
      try {
        const faultRes = await performManagedSync(engine, SYNC_OPTS);
        expect(faultRes).toMatchObject({ status: 'synced', renamed: 0 });
      } finally {
        installFaultHook(undefined);
      }
      expect(firedBatchFault).toBe(true);
      expect((await pageRow(engine, 'notes/ghost-mdx'))?.id).toBe(ghostMdx.id);
      expect((await pageRow(engine, 'notes/ghost-mdx'))?.deleted_at).not.toBeNull();
      expect((await pageRow(engine, 'notes/direct-tomb'))?.id).toBe(directTomb.id);
      expect((await pageRow(engine, 'notes/direct-tomb'))?.deleted_at).not.toBeNull();
      const faultHolds = (await readGitSourceHolds(engine, { sourceIds: [SOURCE] }))[0]?.holds ?? [];
      expect(faultHolds.find(h => h.path === 'notes/ghost-mdx.md')).toMatchObject({ code: 'file_drift', meta: { state: 'tombstone_edited' } });
      expect(faultHolds.find(h => h.path === 'notes/direct-tomb.md')).toMatchObject({ code: 'file_drift', meta: { state: 'tombstone_edited' } });

      // 3. Multi-round sync.admission='imports_only' + max_deletes=0 alongside a normal new file import (both remote and local) MUST NOT revive claimless tombstone, write bogus holds, or trip deletes_withheld!
      await gitAsync(root, 'rm', '-q', 'notes/imp2-src.md', 'notes/imp2-mdx-src.md');
      writeFileSync(join(root, 'notes/imp2-tomb.md'), note('Imp2 Src', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nImp2 direct moved.', 'imp2-src-id'));
      writeFileSync(join(root, 'notes/imp2-mdx.md'), note('Imp2 MDX Src', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nImp2 mdx moved.', 'imp2-mdx-src-id'));
      writeFileSync(join(root, 'notes/imp2-other.md'), note('Imp2 Other', 'Normal new file forcing Round 2.'));
      await commitAll(root, 'imports_only multi-round renames + normal import');
      await engine.setConfig('sync.admission', 'imports_only');
      await engine.setConfig('sync.max_deletes', '0');
      try {
        const remImp = await runRemote();
        expect(remImp.res.renamed).toBe(0);
        expect((await pageRow(engine, 'notes/imp2-mdx'))?.id).toBe(imp2Mdx.id);
        expect((await pageRow(engine, 'notes/imp2-mdx'))?.deleted_at).not.toBeNull();
        expect((await pageRow(engine, 'notes/imp2-mdx-src'))?.id).toBe(imp2MdxSrc.id);
        expect((await pageRow(engine, 'notes/imp2-mdx-src'))?.deleted_at).toBeNull();

        writeFileSync(join(root, 'notes/imp2-other-local.md'), note('Imp2 Other Local', 'Forces Round 2 locally too.'));
        await commitAll(root, 'add second normal file for local multi-round imports_only');
        const locImp = await performManagedSync(engine, SYNC_OPTS);
        expect(locImp.renamed).toBe(0);
        expect(locImp.deleted).toBe(0);
        expect(locImp.deletes_withheld).toBeUndefined();
        expect((await pageRow(engine, 'notes/imp2-other-local'))?.deleted_at).toBeNull();
        expect((await pageRow(engine, 'notes/imp2-tomb'))?.id).toBe(imp2Tomb.id);
        expect((await pageRow(engine, 'notes/imp2-tomb'))?.deleted_at).not.toBeNull();
        expect((await pageRow(engine, 'notes/imp2-src'))?.id).toBe(imp2Src.id);
        expect((await pageRow(engine, 'notes/imp2-src'))?.deleted_at).toBeNull();
        expect((await pageRow(engine, 'notes/imp2-mdx'))?.id).toBe(imp2Mdx.id);
        expect((await pageRow(engine, 'notes/imp2-mdx'))?.deleted_at).not.toBeNull();
        const impHolds = (await readGitSourceHolds(engine, { sourceIds: [SOURCE] }))[0]?.holds ?? [];
        expect(impHolds.find(h => h.path === 'notes/imp2-tomb.md')).toBeUndefined();
        expect(impHolds.find(h => h.path === 'notes/imp2-mdx.md')).toBeUndefined();
      } finally {
        await engine.unsetConfig('sync.admission');
        await engine.unsetConfig('sync.max_deletes');
      }
      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'synced', renamed: 2, deleted: 0 });
      expect((await pageRow(engine, 'notes/imp2-tomb'))?.id).toBe(imp2Src.id);
      expect((await pageRow(engine, 'notes/imp2-mdx'))?.id).toBe(imp2MdxSrc.id);

      // 4. Concurrent commit at sync:after_freeze triggering Round-1 pass-over MUST still rename cleanly in Round 2 (never soft-delete live source!).
      await gitAsync(root, 'rm', '-q', 'notes/freeze-src.md');
      writeFileSync(join(root, 'notes/freeze-tomb.md'), note('Freeze Src', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nBase body.\nFirst move.', 'freeze-src-id'));
      await commitAll(root, 'move freeze-src -> freeze-tomb');
      let firedFreeze = false;
      installFaultHook(async (point, detail) => {
        if (point !== 'sync:after_freeze' || detail.path !== 'notes/freeze-tomb.md' || firedFreeze) return;
        firedFreeze = true;
        writeFileSync(join(root, 'notes/freeze-tomb.md'), note('Freeze Src', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nBase body.\nConcurrent commit.', 'freeze-src-id'));
        await commitAll(root, 'concurrent commit during after_freeze');
      });
      try {
        const frRes = await performManagedSync(engine, SYNC_OPTS);
        expect(frRes).toMatchObject({ status: 'synced', renamed: 1, deleted: 0 });
      } finally {
        installFaultHook(undefined);
      }
      expect(firedFreeze).toBe(true);
      expect((await pageRow(engine, 'notes/freeze-tomb'))?.id).toBe(freezeSrc.id);
      expect((await pageRow(engine, 'notes/freeze-tomb'))?.compiled_truth).toContain('Concurrent commit.');
      expect(await pageRow(engine, 'notes/freeze-src')).toBeNull();

      // 5. Remote sync where Git confirms rtwin-src -> dirty rtwin-copy alongside clean tombstone twin rtwin-tomb
      // MUST keep live rtwin-src alive (deleted=0, reconcile_host_required) and MUST NOT let rtwin-tomb steal rtwin-src!
      await gitAsync(root, 'rm', '-q', 'notes/rtwin-src.md');
      writeFileSync(join(root, 'notes/rtwin-tomb.md'), twinExact);
      writeFileSync(join(root, 'notes/rtwin-copy.md'), twinExact);
      await commitAll(root, 'exact mv rtwin-src -> rtwin-copy alongside rtwin-tomb twin');
      writeFileSync(join(root, 'notes/rtwin-copy.md'), note('Remote Twin', 'Uncommitted edit on non-tombstone copy.'));
      const rtwinRes = await runRemote();
      expect(rtwinRes.res).toMatchObject({ status: 'blocked_by_failures', reason: 'reconcile_host_required', deleted: 0, renamed: 0 });
      expect((await pageRow(engine, 'notes/rtwin-src'))?.id).toBe(rtwinSrc.id);
      expect((await pageRow(engine, 'notes/rtwin-src'))?.deleted_at).toBeNull();
      expect((await pageRow(engine, 'notes/rtwin-tomb'))?.deleted_at).not.toBeNull();
      await gitAsync(root, 'checkout', '--', 'notes/rtwin-copy.md');
      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'synced', renamed: 1, deleted: 0 });
      expect((await pageRow(engine, 'notes/rtwin-copy'))?.id).toBe(rtwinSrc.id);
      expect((await pageRow(engine, 'notes/rtwin-tomb'))?.deleted_at).not.toBeNull();
    }, { setup: setupRepo, ...open() }), 240_000);

    test('state-matrix completeness: dirty local & remote holds and imports_only across deleted_same, sync_deleted, held, and claimless tombstones', () => managedBrain(async ({ engine, ctx, root }) => {
      mkdirSync(join(root, 'notes'), { recursive: true });
      const runRemote = async () => {
        const clientId = `remote-mat-${randomUUID()}`;
        await engine.executeRaw(
          `INSERT INTO oauth_clients(client_id, client_name, client_secret_hash, scope, source_id, allowed_operations)
           VALUES($1, 'example-remote', 'test-only', 'admin', $2, ARRAY['submit_job'])`,
          [clientId, SOURCE],
        );
        try {
          const remoteCtx = { engine, remote: true, sourceId: SOURCE, auth: { clientId, principal: { kind: 'oauth_client', id: clientId }, scopes: ['admin'], sourceId: SOURCE, allowedOperations: ['submit_job'] } } as unknown as OperationContext;
          const accepted = await prepareRemoteJob(remoteCtx, 'sync', { noPull: true });
          const res = await withSubmissionAuthority(accepted.authority, () => performManagedSync(engine, { ...(accepted.data as Record<string, unknown>), ...SYNC_OPTS }));
          const reqs = await engine.executeRaw<{ id: string }>('SELECT id FROM persistence_requests WHERE principal_id=$1', [clientId]);
          return { res, reqs };
        } finally {
          await engine.executeRaw('DELETE FROM oauth_clients WHERE client_id=$1', [clientId]);
        }
      };

      const sameBody = note('Matrix Same', 'Exact bytes for deleted_same matrix cells.');
      writeFileSync(join(root, 'notes/m-same-tomb.md'), sameBody);
      writeFileSync(join(root, 'notes/m-same-src.md'), sameBody);
      writeFileSync(join(root, 'notes/m-sd-tomb.md'), note('Matrix SyncDel', 'Will be git-rm sync-deleted.'));
      writeFileSync(join(root, 'notes/m-sd-src.md'), note('Matrix SyncDel Src', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nSync-deleted target.', 'm-sd-src-id'));
      writeFileSync(join(root, 'notes/m-cl-tomb.mdx'), note('Matrix Claimless', 'Will be git-rm claimless mdx.'));
      writeFileSync(join(root, 'notes/m-cl-src.md'), note('Matrix Claimless Src', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nClaimless target.', 'm-cl-src-id'));
      const heldBody = note('Matrix Held Src', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nHeld target.', 'm-held-src-id');
      writeFileSync(join(root, 'notes/m-held-tomb.md'), note('Matrix Held', 'Will have a persisted tombstone_edited hold.'));
      writeFileSync(join(root, 'notes/m-held-src.md'), heldBody);
      await commitAll(root, 'seed matrix completeness');
      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'first_sync', filesImported: 8 });

      const sameSrc = (await pageRow(engine, 'notes/m-same-src'))!;
      const sdSrc = (await pageRow(engine, 'notes/m-sd-src'))!;
      const clSrc = (await pageRow(engine, 'notes/m-cl-src'))!;
      const heldSrc = (await pageRow(engine, 'notes/m-held-src'))!;

      await gitAsync(root, 'rm', '-q', 'notes/m-sd-tomb.md', 'notes/m-cl-tomb.mdx');
      await commitAll(root, 'git rm sync-deleted direct + claimless');
      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'synced', deleted: 2 });

      await engine.setConfig('sync.write_through', 'false');
      try {
        const s1 = await engine.readPageSnapshot('notes/m-same-tomb', { sourceId: SOURCE, includeDeleted: true });
        await operationsByName.delete_page!.handler(ctx, { slug: 'notes/m-same-tomb', expected_revision: s1!.revision, request_id: randomUUID() });
        const s2 = await engine.readPageSnapshot('notes/m-held-tomb', { sourceId: SOURCE, includeDeleted: true });
        await operationsByName.delete_page!.handler(ctx, { slug: 'notes/m-held-tomb', expected_revision: s2!.revision, request_id: randomUUID() });
      } finally {
        await engine.unsetConfig('sync.write_through');
      }
      writeFileSync(join(root, 'notes/m-held-tomb.md'), heldBody);
      await commitAll(root, 'seed persisted tombstone_edited hold at exact heldBody level');
      await performManagedSync(engine, SYNC_OPTS);
      expect((await readGitSourceHolds(engine, { sourceIds: [SOURCE] }))[0]?.holds.find(h => h.path === 'notes/m-held-tomb.md')?.meta.state).toBe('tombstone_edited');

      await gitAsync(root, 'mv', '-f', 'notes/m-same-src.md', 'notes/m-same-tomb.md');
      await gitAsync(root, 'rm', '-q', 'notes/m-sd-src.md', 'notes/m-cl-src.md', 'notes/m-held-src.md');
      writeFileSync(join(root, 'notes/m-sd-tomb.md'), note('Matrix SyncDel Src', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nSync-deleted target.\nEdited.', 'm-sd-src-id'));
      writeFileSync(join(root, 'notes/m-cl-tomb.md'), note('Matrix Claimless Src', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nClaimless target.\nEdited.', 'm-cl-src-id'));
      await commitAll(root, 'rename all 4 matrix classes onto tombstones');

      // A. pause_admission (imports_only + max_deletes=0) across deleted_same + held + sync_deleted + claimless: 0 deletes_withheld, 0 renames, all sources live!
      await engine.setConfig('sync.admission', 'imports_only');
      await engine.setConfig('sync.max_deletes', '0');
      try {
        const paused = await performManagedSync(engine, SYNC_OPTS);
        expect(paused).toMatchObject({ renamed: 0, deleted: 0 });
        expect(paused.deletes_withheld).toBeUndefined();
        for (const [slug, id] of [['notes/m-same-src', sameSrc.id], ['notes/m-sd-src', sdSrc.id], ['notes/m-cl-src', clSrc.id], ['notes/m-held-src', heldSrc.id]] as const) {
          expect((await pageRow(engine, slug))?.id).toBe(id);
          expect((await pageRow(engine, slug))?.deleted_at).toBeNull();
        }
        expect((await readGitSourceHolds(engine, { sourceIds: [SOURCE] }))[0]?.holds.find(h => h.path === 'notes/m-held-tomb.md')?.meta.state).toBe('tombstone_edited');
      } finally {
        await engine.unsetConfig('sync.admission');
        await engine.unsetConfig('sync.max_deletes');
      }

      // B. hold_dirty_remote (unstaged edits on all 4 classes): 0 remote requests, 0 new holds, reconcile_host_required, all 4 sources alive!
      writeFileSync(join(root, 'notes/m-same-tomb.md'), note('Matrix Same', 'Unstaged edit on deleted_same.'));
      writeFileSync(join(root, 'notes/m-sd-tomb.md'), note('Matrix SyncDel Src', 'Unstaged edit on sync_deleted.', 'm-sd-src-id'));
      writeFileSync(join(root, 'notes/m-cl-tomb.md'), note('Matrix Claimless Src', 'Unstaged edit on claimless.', 'm-cl-src-id'));
      writeFileSync(join(root, 'notes/m-held-tomb.md'), note('Matrix Held Src', 'Unstaged edit on held.', 'm-held-src-id'));
      const remMat = await runRemote();
      expect(remMat.res).toMatchObject({ status: 'blocked_by_failures', reason: 'reconcile_host_required', renamed: 0, deleted: 0 });
      expect(remMat.reqs).toHaveLength(0);
      const remHolds = (await readGitSourceHolds(engine, { sourceIds: [SOURCE] }))[0]?.holds ?? [];
      expect(remHolds.map(h => h.path)).toEqual(['notes/m-held-tomb.md']);
      for (const [slug, id] of [['notes/m-same-src', sameSrc.id], ['notes/m-sd-src', sdSrc.id], ['notes/m-cl-src', clSrc.id], ['notes/m-held-src', heldSrc.id]] as const) {
        expect((await pageRow(engine, slug))?.id).toBe(id);
        expect((await pageRow(engine, slug))?.deleted_at).toBeNull();
      }

      // C. hold_dirty_local (unstaged edits on all 4 classes):
      // - edited renames (sync_deleted, claimless) write worktree_dirty holds WITH meta.rename_from and keep live sources alive;
      // - exact-bytes renames (deleted_same, held) exact-move live page without overwriting uncommitted working-tree bytes on disk!
      const locDirty = await performManagedSync(engine, SYNC_OPTS);
      expect(locDirty).toMatchObject({ status: 'synced', renamed: 2, deleted: 0 });
      expect((await pageRow(engine, 'notes/m-same-tomb'))?.id).toBe(sameSrc.id);
      expect((await pageRow(engine, 'notes/m-held-tomb'))?.id).toBe(heldSrc.id);
      expect(readFileSync(join(root, 'notes/m-same-tomb.md'), 'utf8')).toContain('Unstaged edit on deleted_same.');
      expect(readFileSync(join(root, 'notes/m-held-tomb.md'), 'utf8')).toContain('Unstaged edit on held.');
      const locHolds = (await readGitSourceHolds(engine, { sourceIds: [SOURCE] }))[0]?.holds ?? [];
      for (const [path, srcSlug, srcId] of [
        ['notes/m-sd-tomb.md', 'notes/m-sd-src', sdSrc.id],
        ['notes/m-cl-tomb.md', 'notes/m-cl-src', clSrc.id],
      ] as const) {
        const h = locHolds.find(row => row.path === path);
        expect(h?.code).toBe('worktree_dirty');
        expect(h?.meta.rename_from).toMatchObject({ slug: srcSlug, pageId: srcId });
        expect((await pageRow(engine, srcSlug))?.deleted_at).toBeNull();
      }

      // Commit the dirty edits -> remaining 2 renames complete and all holds clear cleanly!
      await gitAsync(root, 'checkout', '--', 'notes/m-same-tomb.md', 'notes/m-held-tomb.md');
      await commitAll(root, 'commit dirty edits on sync_deleted and claimless');
      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'synced', renamed: 2, deleted: 0 });
      expect((await pageRow(engine, 'notes/m-sd-tomb'))?.id).toBe(sdSrc.id);
      expect((await pageRow(engine, 'notes/m-cl-tomb'))?.id).toBe(clSrc.id);
      expect((await readGitSourceHolds(engine, { sourceIds: [SOURCE] }))[0]?.holds ?? []).toHaveLength(0);
    }, { setup: setupRepo, ...open() }), 240_000);

    test('r5 Pass 1 regressions: non-rename file at claimless tombstone imports cleanly, claimless tombstone_edited resolves via --prefer file and --prefer database, and held image rename holds alone without blocking source sync', () => managedBrain(async ({ engine, ctx, root }) => {
      mkdirSync(join(root, 'notes'), { recursive: true });
      const quiet = { info() {}, warn() {}, error() {} };
      const PNG_A = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN9sAAAAASUVORK5CYII=', 'base64');
      const PNG_B = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

      // Seed .mdx tombstones, promoted-rename sources, and an image for multimodal rename_held testing.
      writeFileSync(join(root, 'notes/slot-mdx.mdx'), note('Slot MDX', 'Original mdx note before deletion.'));
      writeFileSync(join(root, 'notes/cl-accept.mdx'), note('Claimless Accept', 'Deleted mdx tombstone for --prefer file.'));
      writeFileSync(join(root, 'notes/cl-accept-src.md'), note('Accept Source', 'Source renamed onto cl-accept.'));
      writeFileSync(join(root, 'notes/cl-drop-src.md'), note('Drop Source', 'Source renamed onto cl-drop.'));
      writeFileSync(join(root, 'notes/moved.png'), PNG_A);
      await commitAll(root, 'seed r5 pass 1 regression fixtures');

      await withEnv({ GBRAIN_EMBEDDING_MULTIMODAL: 'true', GBRAIN_EMBEDDING_IMAGE_OCR: undefined }, async () => {
        expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'first_sync', filesImported: 5 });

        // 1. Non-rename new .md files at DB-only (NULL source_path) and .mdx user-deleted tombstones import cleanly (base parity).
        await engine.setConfig('sync.write_through', 'false');
        try {
          await operationsByName.put_page!.handler(ctx, { slug: 'notes/slot-null', title: 'Slot Null', type: 'note', content: note('Slot Null', 'DB-only note.'), request_id: randomUUID() });
          await operationsByName.put_page!.handler(ctx, { slug: 'notes/cl-drop', title: 'Claimless Drop', type: 'note', content: note('Claimless Drop', 'DB-only tombstone for --prefer database.'), request_id: randomUUID() });
          for (const slug of ['notes/slot-null', 'notes/slot-mdx', 'notes/cl-accept', 'notes/cl-drop']) {
            const snap = await engine.readPageSnapshot(slug, { sourceId: SOURCE, includeDeleted: true });
            await operationsByName.delete_page!.handler(ctx, { slug, expected_revision: snap!.revision, request_id: randomUUID() });
          }
        } finally {
          await engine.unsetConfig('sync.write_through');
        }
        await gitAsync(root, 'rm', '-q', 'notes/slot-mdx.mdx', 'notes/cl-accept.mdx');
        writeFileSync(join(root, 'notes/slot-null.md'), note('Slot Null Reborn', 'Brand new non-rename file at NULL-origin tombstone slug.'));
        writeFileSync(join(root, 'notes/slot-mdx.md'), note('Slot MDX Reborn', 'Brand new non-rename file at .mdx tombstone slug.'));
        await commitAll(root, 'commit non-rename files at claimless user-deleted tombstones');

        const nonRenameSync = await performManagedSync(engine, SYNC_OPTS);
        expect(nonRenameSync).toMatchObject({ status: 'synced' });
        expect((await pageRow(engine, 'notes/slot-null'))?.deleted_at).toBeNull();
        expect((await pageRow(engine, 'notes/slot-mdx'))?.deleted_at).toBeNull();
        expect((await readGitSourceHolds(engine, { sourceIds: [SOURCE] }))[0]?.holds ?? []).toHaveLength(0);

        // 2. Promoted claimless tombstone_edited holds (both .mdx and NULL-origin) resolve cleanly via BOTH --prefer file AND --prefer database!
        const clAcceptTomb = (await pageRow(engine, 'notes/cl-accept'))!;
        const clDropTomb = (await pageRow(engine, 'notes/cl-drop'))!;
        await gitAsync(root, 'rm', '-q', 'notes/cl-accept-src.md', 'notes/cl-drop-src.md');
        writeFileSync(join(root, 'notes/cl-accept.md'), note('Accept Source', 'Source renamed onto cl-accept.\nEdited move.'));
        writeFileSync(join(root, 'notes/cl-drop.md'), note('Drop Source', 'Source renamed onto cl-drop.\nEdited move.'));
        await commitAll(root, 'rename sources onto claimless user-deleted tombstones');
        writeFileSync(join(root, 'notes/cl-accept.md'), note('Accept Source', 'Dirty pause.'));
        writeFileSync(join(root, 'notes/cl-drop.md'), note('Drop Source', 'Dirty pause.'));
        await performManagedSync(engine, SYNC_OPTS);
        writeFileSync(join(root, 'notes/cl-accept.md'), note('Accept Source', 'Source renamed onto cl-accept.\nClean commit.'));
        writeFileSync(join(root, 'notes/cl-drop.md'), note('Drop Source', 'Source renamed onto cl-drop.\nClean commit.'));
        await commitAll(root, 'commit clean claimless tombstone renames');

        let injected = false;
        installFaultHook(async point => {
          if (point !== 'sync:batch_entries' || injected) return;
          injected = true;
          await engine.setConfig('sync.write_through', 'false');
          try {
            for (const srcSlug of ['notes/cl-accept-src', 'notes/cl-drop-src']) {
              const snap = await engine.readPageSnapshot(srcSlug, { sourceId: SOURCE, includeDeleted: true });
              if (snap && snap.page.deleted_at == null) {
                await operationsByName.delete_page!.handler(ctx, { slug: srcSlug, expected_revision: snap.revision, request_id: randomUUID() });
              }
            }
          } finally {
            await engine.unsetConfig('sync.write_through');
          }
        });
        try {
          await performManagedSync(engine, SYNC_OPTS);
        } finally {
          installFaultHook(undefined);
        }
        const clHolds = (await readGitSourceHolds(engine, { sourceIds: [SOURCE] }))[0]?.holds ?? [];
        expect(clHolds.find(h => h.path === 'notes/cl-accept.md')).toMatchObject({ code: 'file_drift', page_id: clAcceptTomb.id, meta: { state: 'tombstone_edited' } });
        expect(clHolds.find(h => h.path === 'notes/cl-drop.md')).toMatchObject({ code: 'file_drift', page_id: clDropTomb.id, meta: { state: 'tombstone_edited' } });

        // 2a. accept (--prefer file) on .mdx claimless tombstone_edited hold -> file imported live, hold cleared!
        const scope = await resolveRepairScope(engine, SOURCE);
        const acceptOpts = { explicit: true, sourceFlag: SOURCE, held: true, side: 'deleted' as const, state: 'tombstone_edited' as const, prefer: 'file' as const, only: ['notes/cl-accept.md'] };
        const acceptPreview = await (await repairRunner(engine, { apply: false, noEmbed: true, logger: quiet })).run('file-drift', scope, acceptOpts);
        expect(acceptPreview.affected).toBe(1);
        const acceptApplied = await (await repairRunner(engine, { apply: true, noEmbed: true, logger: quiet })).run('file-drift', scope, { ...acceptOpts, expect: acceptPreview.preview_hash });
        expect(acceptApplied.outcomes).toEqual({ repaired: 1 });
        await settleManagedGitEffects(engine);
        expect((await pageRow(engine, 'notes/cl-accept'))?.deleted_at).toBeNull();
        expect(((await readGitSourceHolds(engine, { sourceIds: [SOURCE] }))[0]?.holds ?? []).some(h => h.path === 'notes/cl-accept.md')).toBe(false);

        // 2b. drop (--prefer database) on NULL-origin claimless tombstone_edited hold -> file removed, tombstone stays deleted, hold cleared!
        const dropOpts = { explicit: true, sourceFlag: SOURCE, held: true, side: 'deleted' as const, state: 'tombstone_edited' as const, prefer: 'database' as const, only: ['notes/cl-drop.md'] };
        const dropPreview = await (await repairRunner(engine, { apply: false, noEmbed: true, logger: quiet })).run('file-drift', scope, dropOpts);
        expect(dropPreview.affected).toBe(1);
        const dropApplied = await (await repairRunner(engine, { apply: true, noEmbed: true, logger: quiet })).run('file-drift', scope, { ...dropOpts, expect: dropPreview.preview_hash });
        expect(dropApplied.outcomes).toEqual({ repaired: 1 });
        await settleManagedGitEffects(engine);
        expect(existsSync(join(root, 'notes/cl-drop.md'))).toBe(false);
        expect((await pageRow(engine, 'notes/cl-drop'))?.deleted_at).not.toBeNull();
        expect(((await readGitSourceHolds(engine, { sourceIds: [SOURCE] }))[0]?.holds ?? []).some(h => h.path === 'notes/cl-drop.md')).toBe(false);

        // 3. Held image rename whose origin page changed holds ONLY the image and lets other Markdown files sync cleanly (no throw).
        await gitAsync(root, 'mv', 'notes/moved.png', 'notes/archived.png');
        await commitAll(root, 'git mv image');
        let mutatedImage = false;
        installFaultHook(async point => {
          if (point !== 'sync:batch_entries' || mutatedImage) return;
          mutatedImage = true;
          const imgSnap = await engine.readPageSnapshot('notes/moved.png', { sourceId: SOURCE, includeDeleted: true });
          if (imgSnap) {
            await engine.setConfig('sync.write_through', 'false');
            try {
              await operationsByName.put_page!.handler(ctx, { slug: 'notes/moved.png', title: 'Moved Image Edited', type: 'note', content: note('Moved Image Edited', 'Edited concurrently in DB.'), expected_revision: imgSnap.revision, request_id: randomUUID() });
            } finally {
              await engine.unsetConfig('sync.write_through');
            }
          }
        });
        try {
          await performManagedSync(engine, SYNC_OPTS);
        } finally {
          installFaultHook(undefined);
        }
        const preImgHold = ((await readGitSourceHolds(engine, { sourceIds: [SOURCE] }))[0]?.holds ?? []).find(h => h.path === 'notes/archived.png');
        expect(preImgHold?.meta.rename_from).toBeDefined();

        writeFileSync(join(root, 'notes/archived.png'), PNG_B);
        writeFileSync(join(root, 'notes/after-image-hold.md'), note('After Image Hold', 'Must still import when an image rename is held.'));
        await commitAll(root, 'update held image bytes and add unrelated markdown note');

        const imgRes1 = await performManagedSync(engine, SYNC_OPTS);
        expect(imgRes1).toMatchObject({ status: 'synced' });
        expect((await pageRow(engine, 'notes/after-image-hold'))?.deleted_at).toBeNull();
        const postImgHold = ((await readGitSourceHolds(engine, { sourceIds: [SOURCE] }))[0]?.holds ?? []).find(h => h.path === 'notes/archived.png');
        expect(postImgHold).toMatchObject({ code: 'rename_held', meta: { reason: 'rename_source_changed' } });
        expect(postImgHold?.meta.blob_oid).toBeTruthy();

        const imgRes2 = await performManagedSync(engine, SYNC_OPTS);
        expect(imgRes2).toMatchObject({ status: 'synced' });
      });
    }, { setup: setupRepo, ...open() }), 240_000);

    test('r5 Pass 2 regressions: losing slug claimant obeys max_deletes=0, Git rename beats unchanged deleted_same/sync_deleted twin, and edited held dirty move writes worktree_dirty', () => managedBrain(async ({ engine, ctx, root }) => {
      const storageCtx = withLocalStorage(ctx, root);
      mkdirSync(join(root, 'notes'), { recursive: true });

      // 1. Losing slug claimants (edited + exact-bytes) must NOT exempt live origins from sync.max_deletes=0.
      const loserEditBody = note('Loser Edit Source', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nEdited move onto losing spelling.', 'loser-edit-id');
      const loserExactBody = note('Loser Exact Source', 'Exact move onto losing spelling.', 'loser-exact-id');
      writeFileSync(join(root, 'notes/loser-edit-src.md'), loserEditBody);
      writeFileSync(join(root, 'notes/loser-exact-src.md'), loserExactBody);

      // 2A. Identical a.md + b.md where b is deleted_same (write_through=false) and a is edited-moved to c.md keeping unique live title.
      const twinBody = note('Unique Twin Live', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nShared initial body.');
      writeFileSync(join(root, 'notes/twin-live.md'), twinBody);
      writeFileSync(join(root, 'notes/twin-tomb.md'), twinBody);

      // 2B. sync_deleted tombstone re-added in HEAD with a.md's exact bytes while a.md is edited-moved to c.md in working tree.
      const sdTwinRaw = note('Unique SyncDel Twin', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nShared sd body.');
      writeFileSync(join(root, 'notes/sd-twin-live.md'), sdTwinRaw);
      writeFileSync(join(root, 'notes/sd-twin-tomb.md'), note('Old SD Tomb', 'Will be git-rm sync-deleted first.'));

      // 3. Edited held rename onto a tombstone cleared after exact access rule removal, then dirtied locally.
      const heldEditBody = note('Held Edited Move', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nHeld edited body.', 'held-edit-id');
      writeFileSync(join(root, 'notes/held-edit-src.md'), heldEditBody);
      writeFileSync(join(root, 'notes/held-edit-tomb.md'), note('Held Edit Tomb', 'Will be protected and deleted.'));

      await commitAll(root, 'seed r5 pass 2 fixtures');
      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'first_sync', filesImported: 8 });

      const loserEditSrc = (await pageRow(engine, 'notes/loser-edit-src'))!;
      const loserExactSrc = (await pageRow(engine, 'notes/loser-exact-src'))!;
      const twinLive = (await pageRow(engine, 'notes/twin-live'))!;
      const twinTomb = (await pageRow(engine, 'notes/twin-tomb'))!;
      const sdTwinLive = (await pageRow(engine, 'notes/sd-twin-live'))!;
      const sdTwinTomb = (await pageRow(engine, 'notes/sd-twin-tomb'))!;
      const heldEditSrc = (await pageRow(engine, 'notes/held-edit-src'))!;

      await uploadAttachment(storageCtx, root, 'notes/twin-live', 'twin.txt', 'twin attachment payload');
      await uploadAttachment(storageCtx, root, 'notes/sd-twin-live', 'sd-twin.txt', 'sd twin attachment payload');

      // Seed NULL-origin tombstones at notes/foo-bar and notes/baz-qux.
      await engine.setConfig('sync.write_through', 'false');
      try {
        for (const [slug, title] of [['notes/foo-bar', 'Null Foo Bar'], ['notes/baz-qux', 'Null Baz Qux']] as const) {
          await operationsByName.put_page!.handler(ctx, { slug, title, type: 'note', content: note(title, 'NULL-origin page.'), request_id: randomUUID() });
          const snap = await engine.readPageSnapshot(slug, { sourceId: SOURCE, includeDeleted: true });
          await operationsByName.delete_page!.handler(ctx, { slug, expected_revision: snap!.revision, request_id: randomUUID() });
        }
        // Delete twin-tomb in DB with write_through=false so notes/twin-tomb.md stays on disk as deleted_same.
        const twinSnap = await engine.readPageSnapshot('notes/twin-tomb', { sourceId: SOURCE, includeDeleted: true });
        await operationsByName.delete_page!.handler(ctx, { slug: 'notes/twin-tomb', expected_revision: twinSnap!.revision, request_id: randomUUID() });
      } finally {
        await engine.unsetConfig('sync.write_through');
      }

      // Sync-delete sd-twin-tomb and delete held-edit-tomb (write_through=true) behind an exact access rule.
      await gitAsync(root, 'rm', '-q', 'notes/sd-twin-tomb.md');
      await commitAll(root, 'sync-delete sd-twin-tomb');
      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'synced', deleted: 1 });

      await proposeRevision(engine, SOURCE, [
        { id: 'held-edit-rule', prefix: 'notes/held-edit-tomb', readable_by: ['member:alice-example'] },
      ], { origin: 'cli', store: 'database', approved: true });
      const heldSnap = await engine.readPageSnapshot('notes/held-edit-tomb', { sourceId: SOURCE, includeDeleted: true });
      await operationsByName.delete_page!.handler(ctx, { slug: 'notes/held-edit-tomb', expected_revision: heldSnap!.revision, request_id: randomUUID() });
      await settleManagedGitEffects(engine, SOURCE);
      await performManagedSync(engine, SYNC_OPTS);

      // Step 3a: commit edited move onto exact-rule tombstone to establish a persisted tombstone_access_rule hold with rename_from.
      await gitAsync(root, 'mv', 'notes/held-edit-src.md', 'notes/held-edit-tomb.md');
      writeFileSync(join(root, 'notes/held-edit-tomb.md'), note('Held Edited Move', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nHeld edited body.\nCommitted edit.', 'held-edit-id'));
      await commitAll(root, 'edited move onto protected tombstone');
      await performManagedSync(engine, SYNC_OPTS);
      const heldRule = (await readGitSourceHolds(engine, { sourceIds: [SOURCE] }))[0]?.holds.find(h => h.path === 'notes/held-edit-tomb.md');
      expect(heldRule?.code).toBe('page_identity_changed');
      expect(heldRule?.meta.reason).toBe('tombstone_access_rule');
      expect(heldRule?.meta.rename_from?.pageId).toBe(heldEditSrc.id);

      // Remove exact access rule so notes/held-edit-tomb.md becomes eligible, then dirty it locally.
      await proposeRevision(engine, SOURCE, [], { origin: 'cli' });
      const clearPrev = await previewApply(engine, SOURCE);
      await applyApproved(engine, SOURCE, { expect: clearPrev.plan_hash!, approvedBy: 'test-owner' });
      writeFileSync(join(root, 'notes/held-edit-tomb.md'), note('Held Edited Move', 'Uncommitted local edit on held edited move.', 'held-edit-id'));

      const heldDirtyRes = await performManagedSync(engine, SYNC_OPTS);
      expect(heldDirtyRes).toMatchObject({ renamed: 0, deleted: 0 });
      const heldWorktree = (await readGitSourceHolds(engine, { sourceIds: [SOURCE] }))[0]?.holds.find(h => h.path === 'notes/held-edit-tomb.md');
      expect(heldWorktree?.code).toBe('worktree_dirty');
      expect(heldWorktree?.meta.rename_from?.pageId).toBe(heldEditSrc.id);
      expect((await pageRow(engine, 'notes/held-edit-src'))?.id).toBe(heldEditSrc.id);
      expect((await pageRow(engine, 'notes/held-edit-src'))?.deleted_at).toBeNull();
      await commitAll(root, 'commit dirty edit on held edited move');
      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'synced', renamed: 1, deleted: 0 });
      expect((await pageRow(engine, 'notes/held-edit-tomb'))?.id).toBe(heldEditSrc.id);

      // Step 2A: confirmed Git rename beats unchanged deleted_same old-blob twin (sync-pass-apply.ts).
      await gitAsync(root, 'mv', 'notes/twin-live.md', 'notes/twin-dest.md');
      writeFileSync(join(root, 'notes/twin-dest.md'), note('Unique Twin Live', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nShared initial body.\nEdited destination.'));
      await commitAll(root, 'edited git move alongside unchanged deleted_same twin');

      const twinRes = await performManagedSync(engine, SYNC_OPTS);
      expect(twinRes).toMatchObject({ status: 'synced', renamed: 1, deleted: 0 });
      expect((await pageRow(engine, 'notes/twin-dest'))?.id).toBe(twinLive.id);
      expect((await pageRow(engine, 'notes/twin-dest'))?.deleted_at).toBeNull();
      expect((await pageRow(engine, 'notes/twin-tomb'))?.id).toBe(twinTomb.id);
      expect((await pageRow(engine, 'notes/twin-tomb'))?.deleted_at).not.toBeNull();
      const twinFiles = await engine.executeRaw<{ page_slug: string | null }>('SELECT page_slug FROM files WHERE filename=$1', ['twin.txt']);
      expect(twinFiles.map(r => r.page_slug)).toEqual(['notes/twin-dest']);

      // Step 2B: confirmed working-tree Git rename beats re-added sync_deleted old-blob twin in batchEntries (sync-pass-run.ts).
      writeFileSync(join(root, 'notes/sd-twin-tomb.md'), sdTwinRaw);
      await commitAll(root, 're-add sync_deleted twin with sd-twin-live bytes');
      await gitAsync(root, 'mv', 'notes/sd-twin-live.md', 'notes/sd-twin-dest.md');
      writeFileSync(join(root, 'notes/sd-twin-dest.md'), note('Unique SyncDel Twin', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nShared sd body.\nEdited working-tree move.'));
      await gitAsync(root, 'add', 'notes/sd-twin-dest.md');

      const sdTwinRes = await performManagedSync(engine, { ...SYNC_OPTS, workingTree: true });
      expect(sdTwinRes).toMatchObject({ status: 'synced', renamed: 1, deleted: 0 });
      expect((await pageRow(engine, 'notes/sd-twin-dest'))?.id).toBe(sdTwinLive.id);
      expect((await pageRow(engine, 'notes/sd-twin-dest'))?.deleted_at).toBeNull();
      expect((await pageRow(engine, 'notes/sd-twin-tomb'))?.id).toBe(sdTwinTomb.id);
      expect((await pageRow(engine, 'notes/sd-twin-tomb'))?.deleted_at).toBeNull();
      const sdTwinFiles = await engine.executeRaw<{ page_slug: string | null }>('SELECT page_slug FROM files WHERE filename=$1', ['sd-twin.txt']);
      expect(sdTwinFiles.map(r => r.page_slug)).toEqual(['notes/sd-twin-dest']);
      await commitAll(root, 'commit working-tree rename for clean tree before step 1');

      // Step 1: test losing slug claimants (edited + exact-bytes) under sync.max_deletes='0'.
      await gitAsync(root, 'mv', 'notes/loser-edit-src.md', 'notes/foo bar.md');
      writeFileSync(join(root, 'notes/foo bar.md'), note('Loser Edit Source', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nEdited move onto losing spelling.\nExtra edit.', 'loser-edit-id'));
      writeFileSync(join(root, 'notes/foo-bar.md'), note('Canonical Foo Bar', 'Unrelated canonical winner for foo-bar.'));
      await gitAsync(root, 'mv', 'notes/loser-exact-src.md', 'notes/baz qux.md');
      writeFileSync(join(root, 'notes/baz-qux.md'), note('Canonical Baz Qux', 'Unrelated canonical winner for baz-qux.'));
      await commitAll(root, 'edited and exact moves to losing slug spellings alongside canonical winners');

      await engine.setConfig('sync.max_deletes', '0');
      try {
        const capRes = await performManagedSync(engine, SYNC_OPTS);
        expect(capRes.deleted).toBe(0);
        expect(capRes.renamed).toBe(0);
        expect(capRes.deletes_withheld?.count).toBe(2);
        expect((await pageRow(engine, 'notes/loser-edit-src'))?.id).toBe(loserEditSrc.id);
        expect((await pageRow(engine, 'notes/loser-edit-src'))?.deleted_at).toBeNull();
        expect((await pageRow(engine, 'notes/loser-exact-src'))?.id).toBe(loserExactSrc.id);
        expect((await pageRow(engine, 'notes/loser-exact-src'))?.deleted_at).toBeNull();
        expect(capRes.slugCollisions).toEqual(expect.arrayContaining([
          { slug: 'notes/foo-bar', kept: 'notes/foo-bar.md', skipped: ['notes/foo bar.md'] },
          { slug: 'notes/baz-qux', kept: 'notes/baz-qux.md', skipped: ['notes/baz qux.md'] },
        ]));
      } finally {
        await engine.unsetConfig('sync.max_deletes');
      }
    }, { setup: setupRepo, ...open() }), 240_000);

    test('r5 Pass 3 regressions: promoted direct tombstone excludes competing claimless blob credit and working-tree losing Git rename obeys max_deletes=0 alongside exact twin', () => managedBrain(async ({ engine, ctx, root }) => {
      const storageCtx = withLocalStorage(ctx, root);
      mkdirSync(join(root, 'notes'), { recursive: true });

      // A. User-deleted direct .mdx tombstone promoted by exact move a -> foo.mdx alongside exact move second -> foo.md.
      const mdxBodyA = note('Direct MDX Mover A', 'Exact bytes moved to direct mdx tombstone.');
      const mdxBodyB = note('Competing MD Mover B', 'Exact bytes moved to competing claimless md path.');
      writeFileSync(join(root, 'notes/mdx-win.mdx'), note('Old MDX Tomb', 'Will be user-deleted before move.'));
      writeFileSync(join(root, 'notes/mdx-src-a.md'), mdxBodyA);
      writeFileSync(join(root, 'notes/mdx-src-b.md'), mdxBodyB);

      // B. Working-tree edited Git rename onto a losing slug spelling alongside a committed exact-blob twin.
      const wtBody = note('Unique WT Source', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nWorking-tree source body.');
      writeFileSync(join(root, 'notes/wt-src.md'), wtBody);

      await commitAll(root, 'seed r5 pass 3 fixtures');
      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'first_sync', filesImported: 4 });

      const mdxSrcA = (await pageRow(engine, 'notes/mdx-src-a'))!;
      const mdxSrcB = (await pageRow(engine, 'notes/mdx-src-b'))!;
      const wtSrc = (await pageRow(engine, 'notes/wt-src'))!;
      await uploadAttachment(storageCtx, root, 'notes/wt-src', 'wt-src.txt', 'working-tree source attachment');

      // Delete notes/mdx-win via delete_page (write_through=false so .mdx starts as deleted_edited once overwritten).
      await engine.setConfig('sync.write_through', 'false');
      try {
        const snap = await engine.readPageSnapshot('notes/mdx-win', { sourceId: SOURCE, includeDeleted: true });
        await operationsByName.delete_page!.handler(ctx, { slug: 'notes/mdx-win', expected_revision: snap!.revision, request_id: randomUUID() });
      } finally {
        await engine.unsetConfig('sync.write_through');
      }

      // Case A: commit two distinct exact moves competing for slug notes/mdx-win under sync.max_deletes='0'.
      await gitAsync(root, 'mv', '-f', 'notes/mdx-src-a.md', 'notes/mdx-win.mdx');
      await gitAsync(root, 'mv', 'notes/mdx-src-b.md', 'notes/mdx-win.md');
      await commitAll(root, 'exact moves to direct mdx tombstone and competing claimless md');

      await engine.setConfig('sync.max_deletes', '0');
      try {
        const resA = await performManagedSync(engine, SYNC_OPTS);
        expect(resA.deleted).toBe(0);
        expect(resA.renamed).toBe(1);
        expect(resA.deletes_withheld?.count).toBe(1);
        expect((await pageRow(engine, 'notes/mdx-win'))?.id).toBe(mdxSrcA.id);
        expect((await pageRow(engine, 'notes/mdx-win'))?.source_path).toBe('notes/mdx-win.mdx');
        expect((await pageRow(engine, 'notes/mdx-src-b'))?.id).toBe(mdxSrcB.id);
        expect((await pageRow(engine, 'notes/mdx-src-b'))?.deleted_at).toBeNull();
        expect(resA.slugCollisions).toEqual([{ slug: 'notes/mdx-win', kept: 'notes/mdx-win.mdx', skipped: ['notes/mdx-win.md'] }]);
      } finally {
        await engine.unsetConfig('sync.max_deletes');
      }

      // Clean up competing md file before Case B.
      await gitAsync(root, 'rm', '-q', 'notes/mdx-win.md');
      await commitAll(root, 'remove competing md loser before Case B');
      await performManagedSync(engine, SYNC_OPTS);

      // Case B: commit exact-blob twin wt-twin.md + canonical winner wt-win.md, then stage working-tree edited move wt-src -> 'wt win.md'.
      writeFileSync(join(root, 'notes/wt-twin.md'), wtBody);
      writeFileSync(join(root, 'notes/wt-win.md'), note('Canonical WT Win', 'Canonical winner for notes/wt-win.'));
      await commitAll(root, 'commit exact twin and canonical slug winner');
      await gitAsync(root, 'mv', 'notes/wt-src.md', 'notes/wt win.md');
      writeFileSync(join(root, 'notes/wt win.md'), note('Unique WT Source', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nWorking-tree source body.\nEdited in working tree.'));
      await gitAsync(root, 'add', 'notes/wt win.md');

      // Under the default delete cap, a losing working-tree Git rename destination MUST NOT reserve wt-src away from
      // exact-blob twin wt-twin: wt-src's page ID and attachment move to wt-twin (deleted=0, renamed=1, 0 purge candidates).
      const { selectPurgeCandidates } = await import('../src/core/persistence/purge-deleted.ts');
      const resB = await performManagedSync(engine, { ...SYNC_OPTS, workingTree: true });
      expect(resB.deleted).toBe(0);
      expect(resB.renamed).toBe(1);
      expect((await pageRow(engine, 'notes/wt-twin'))?.id).toBe(wtSrc.id);
      expect((await pageRow(engine, 'notes/wt-twin'))?.deleted_at).toBeNull();
      expect(await pageRow(engine, 'notes/wt-src')).toBeNull();
      const wtFiles = await engine.executeRaw<{ page_slug: string | null }>('SELECT page_slug FROM files WHERE filename=$1', ['wt-src.txt']);
      expect(wtFiles.map(r => r.page_slug)).toEqual(['notes/wt-twin']);
      const purgeSel = await selectPurgeCandidates(engine, 0, { automatic: true });
      expect(purgeSel.candidates.map(c => c.slug)).not.toContain('notes/wt-src');
      expect(resB.slugCollisions).toEqual([{ slug: 'notes/wt-win', kept: 'notes/wt-win.md', skipped: ['notes/wt win.md'] }]);
    }, { setup: setupRepo, ...open() }), 240_000);

    test('r5 Pass 5A (red-team#1): working-tree Git move hitting live DB-only holder falls back to exact twin at max_deletes=0 and default cap', () => managedBrain(async ({ engine, ctx, root }) => {
      const storageCtx = withLocalStorage(ctx, root);
      const { selectPurgeCandidates } = await import('../src/core/persistence/purge-deleted.ts');
      mkdirSync(join(root, 'notes'), { recursive: true });

      const wtBody0 = note('WT Live Holder Source Cap0', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nLive DB-only holder cap0.');
      const wtBodyDef = note('WT Live Holder Source Def', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nLive DB-only holder default cap.');
      writeFileSync(join(root, 'notes/wt-src-0.md'), wtBody0);
      writeFileSync(join(root, 'notes/wt-src-d.md'), wtBodyDef);
      await commitAll(root, 'seed r5 pass 5A');
      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'first_sync', filesImported: 2 });

      const wtSrc0 = (await pageRow(engine, 'notes/wt-src-0'))!;
      const wtSrcD = (await pageRow(engine, 'notes/wt-src-d'))!;
      await uploadAttachment(storageCtx, root, 'notes/wt-src-0', 'wt-src-0.txt', 'wt-src-0 att');
      await uploadAttachment(storageCtx, root, 'notes/wt-src-d', 'wt-src-d.txt', 'wt-src-d att');

      await engine.setConfig('sync.write_through', 'false');
      try {
        await operationsByName.put_page!.handler(ctx, { slug: 'notes/wt-hold-0', title: 'Live DB Holder 0', type: 'note', content: note('Live DB Holder 0', 'DB-only holder cap0'), request_id: randomUUID() });
        await operationsByName.put_page!.handler(ctx, { slug: 'notes/wt-hold-d', title: 'Live DB Holder D', type: 'note', content: note('Live DB Holder D', 'DB-only holder default'), request_id: randomUUID() });
      } finally {
        await engine.unsetConfig('sync.write_through');
      }

      // A1: max_deletes=0
      writeFileSync(join(root, 'notes/wt-twin-0.md'), wtBody0);
      await commitAll(root, 'commit wt-twin-0 exact copy');
      await gitAsync(root, 'mv', 'notes/wt-src-0.md', 'notes/wt hold 0.md');
      writeFileSync(join(root, 'notes/wt hold 0.md'), note('WT Live Holder Source Cap0', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nLive DB-only holder cap0.\nEdited in WT.'));
      await gitAsync(root, 'add', 'notes/wt hold 0.md');
      await engine.setConfig('sync.max_deletes', '0');
      try {
        const resA1 = await performManagedSync(engine, { ...SYNC_OPTS, workingTree: true });
        expect(resA1.deleted).toBe(0);
        expect(resA1.renamed).toBe(1);
        expect((await pageRow(engine, 'notes/wt-twin-0'))?.id).toBe(wtSrc0.id);
        expect((await pageRow(engine, 'notes/wt-twin-0'))?.deleted_at).toBeNull();
        expect(await pageRow(engine, 'notes/wt-src-0')).toBeNull();
        const fA1 = await engine.executeRaw<{ page_slug: string | null }>('SELECT page_slug FROM files WHERE filename=$1', ['wt-src-0.txt']);
        expect(fA1.map(r => r.page_slug)).toEqual(['notes/wt-twin-0']);
        expect((await selectPurgeCandidates(engine, 0, { automatic: true })).candidates.map(c => c.slug)).not.toContain('notes/wt-src-0');
      } finally {
        await engine.unsetConfig('sync.max_deletes');
      }
      await gitAsync(root, 'rm', '-f', '-q', 'notes/wt hold 0.md');
      await commitAll(root, 'clean up wt hold 0');

      // A2: default cap
      writeFileSync(join(root, 'notes/wt-twin-d.md'), wtBodyDef);
      await commitAll(root, 'commit wt-twin-d exact copy');
      await gitAsync(root, 'mv', 'notes/wt-src-d.md', 'notes/wt hold d.md');
      writeFileSync(join(root, 'notes/wt hold d.md'), note('WT Live Holder Source Def', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nLive DB-only holder default cap.\nEdited in WT.'));
      await gitAsync(root, 'add', 'notes/wt hold d.md');
      const resA2 = await performManagedSync(engine, { ...SYNC_OPTS, workingTree: true });
      expect(resA2.deleted).toBe(0);
      expect(resA2.renamed).toBe(1);
      expect((await pageRow(engine, 'notes/wt-twin-d'))?.id).toBe(wtSrcD.id);
      expect((await pageRow(engine, 'notes/wt-twin-d'))?.deleted_at).toBeNull();
      expect(await pageRow(engine, 'notes/wt-src-d')).toBeNull();
      const fA2 = await engine.executeRaw<{ page_slug: string | null }>('SELECT page_slug FROM files WHERE filename=$1', ['wt-src-d.txt']);
      expect(fA2.map(r => r.page_slug)).toEqual(['notes/wt-twin-d']);
      expect((await selectPurgeCandidates(engine, 0, { automatic: true })).candidates.map(c => c.slug)).not.toContain('notes/wt-src-d');
    }, { setup: setupRepo, ...open() }), 240_000);

    test('r5 Pass 5B (outside-voice#1): promoted direct mdx tombstone retries alphabetically-earlier exact twin at max_deletes=0 and default cap', () => managedBrain(async ({ engine, ctx, root }) => {
      const storageCtx = withLocalStorage(ctx, root);
      mkdirSync(join(root, 'notes'), { recursive: true });

      const ovBodyA0 = note('OV Direct MDX A0', 'Exact bytes moved to user-deleted mdx cap0.');
      const ovBodyS0 = note('OV Second Mover S0', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nSecond source for aa-twin cap0.');
      const ovBodyADef = note('OV Direct MDX ADef', 'Exact bytes moved to user-deleted mdx default.');
      const ovBodySDef = note('OV Second Mover SDef', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nSecond source for aa-twin default.');
      writeFileSync(join(root, 'notes/aa-twin-0.md'), note('Old AA Twin 0', 'Will be sync-deleted.'));
      writeFileSync(join(root, 'notes/ov-foo-0.mdx'), note('Old OV MDX 0', 'Will be user-deleted.'));
      writeFileSync(join(root, 'notes/ov-a-0.md'), ovBodyA0);
      writeFileSync(join(root, 'notes/ov-sec-0.md'), ovBodyS0);
      writeFileSync(join(root, 'notes/aa-twin-d.md'), note('Old AA Twin D', 'Will be sync-deleted.'));
      writeFileSync(join(root, 'notes/ov-foo-d.mdx'), note('Old OV MDX D', 'Will be user-deleted.'));
      writeFileSync(join(root, 'notes/ov-a-d.md'), ovBodyADef);
      writeFileSync(join(root, 'notes/ov-sec-d.md'), ovBodySDef);
      await commitAll(root, 'seed r5 pass 5B');
      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'first_sync', filesImported: 8 });

      const ovA0 = (await pageRow(engine, 'notes/ov-a-0'))!;
      const ovSec0 = (await pageRow(engine, 'notes/ov-sec-0'))!;
      const ovAD = (await pageRow(engine, 'notes/ov-a-d'))!;
      const ovSecD = (await pageRow(engine, 'notes/ov-sec-d'))!;
      await uploadAttachment(storageCtx, root, 'notes/ov-sec-0', 'ov-sec-0.txt', 'ov-sec-0 att');
      await uploadAttachment(storageCtx, root, 'notes/ov-sec-d', 'ov-sec-d.txt', 'ov-sec-d att');

      await gitAsync(root, 'rm', '-q', 'notes/aa-twin-0.md', 'notes/aa-twin-d.md');
      await commitAll(root, 'sync-delete aa-twin fixtures');
      await performManagedSync(engine, SYNC_OPTS);

      await engine.setConfig('sync.write_through', 'false');
      try {
        for (const slug of ['notes/ov-foo-0', 'notes/ov-foo-d']) {
          const snap = await engine.readPageSnapshot(slug, { sourceId: SOURCE, includeDeleted: true });
          await operationsByName.delete_page!.handler(ctx, { slug, expected_revision: snap!.revision, request_id: randomUUID() });
        }
      } finally {
        await engine.unsetConfig('sync.write_through');
      }

      // B1: max_deletes=0
      writeFileSync(join(root, 'notes/aa-twin-0.md'), ovBodyS0);
      await commitAll(root, 're-add sync_deleted aa-twin-0 with ov-sec-0 exact bytes');
      await gitAsync(root, 'mv', '-f', 'notes/ov-a-0.md', 'notes/ov-foo-0.mdx');
      await gitAsync(root, 'mv', 'notes/ov-sec-0.md', 'notes/ov-foo-0.md');
      writeFileSync(join(root, 'notes/ov-foo-0.md'), note('OV Second Mover S0', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nSecond source for aa-twin cap0.\nEdited in WT.'));
      await gitAsync(root, 'add', 'notes/ov-foo-0.md');
      await engine.setConfig('sync.max_deletes', '0');
      try {
        const resB1 = await performManagedSync(engine, { ...SYNC_OPTS, workingTree: true });
        expect(resB1.deleted).toBe(0);
        expect(resB1.renamed).toBe(2);
        expect((await pageRow(engine, 'notes/ov-foo-0'))?.id).toBe(ovA0.id);
        expect((await pageRow(engine, 'notes/ov-foo-0'))?.source_path).toBe('notes/ov-foo-0.mdx');
        expect((await pageRow(engine, 'notes/aa-twin-0'))?.id).toBe(ovSec0.id);
        expect((await pageRow(engine, 'notes/aa-twin-0'))?.deleted_at).toBeNull();
        expect(await pageRow(engine, 'notes/ov-sec-0')).toBeNull();
        const fB1 = await engine.executeRaw<{ page_slug: string | null }>('SELECT page_slug FROM files WHERE filename=$1', ['ov-sec-0.txt']);
        expect(fB1.map(r => r.page_slug)).toEqual(['notes/aa-twin-0']);
      } finally {
        await engine.unsetConfig('sync.max_deletes');
      }
      await gitAsync(root, 'rm', '-f', '-q', 'notes/ov-foo-0.md');
      await commitAll(root, 'clean up ov-foo-0.md');

      // B2: default cap
      writeFileSync(join(root, 'notes/aa-twin-d.md'), ovBodySDef);
      await commitAll(root, 're-add sync_deleted aa-twin-d with ov-sec-d exact bytes');
      await gitAsync(root, 'mv', '-f', 'notes/ov-a-d.md', 'notes/ov-foo-d.mdx');
      await gitAsync(root, 'mv', 'notes/ov-sec-d.md', 'notes/ov-foo-d.md');
      writeFileSync(join(root, 'notes/ov-foo-d.md'), note('OV Second Mover SDef', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nSecond source for aa-twin default.\nEdited in WT.'));
      await gitAsync(root, 'add', 'notes/ov-foo-d.md');
      const resB2 = await performManagedSync(engine, { ...SYNC_OPTS, workingTree: true });
      expect(resB2.deleted).toBe(0);
      expect(resB2.renamed).toBe(2);
      expect((await pageRow(engine, 'notes/ov-foo-d'))?.id).toBe(ovAD.id);
      expect((await pageRow(engine, 'notes/ov-foo-d'))?.source_path).toBe('notes/ov-foo-d.mdx');
      expect((await pageRow(engine, 'notes/aa-twin-d'))?.id).toBe(ovSecD.id);
      expect((await pageRow(engine, 'notes/aa-twin-d'))?.deleted_at).toBeNull();
      expect(await pageRow(engine, 'notes/ov-sec-d')).toBeNull();
      const fB2 = await engine.executeRaw<{ page_slug: string | null }>('SELECT page_slug FROM files WHERE filename=$1', ['ov-sec-d.txt']);
      expect(fB2.map(r => r.page_slug)).toEqual(['notes/aa-twin-d']);
    }, { setup: setupRepo, ...open() }), 240_000);

    test('r5 Pass 5C (outside-voice#2): two restored sync_deleted tombstones or mixed fresh+tombstone obey max_deletes=0', () => managedBrain(async ({ engine, ctx, root }) => {
      const storageCtx = withLocalStorage(ctx, root);
      mkdirSync(join(root, 'notes'), { recursive: true });

      const soloBody = note('Solo Two Tombstones', 'Unique bytes copied into two restored sync_deleted tombstones.');
      const mixBody = note('Mixed Fresh And Tombstone', 'Unique bytes copied into one fresh file and one restored sync_deleted tombstone.');
      writeFileSync(join(root, 'notes/solo.md'), soloBody);
      writeFileSync(join(root, 'notes/solo-t1.md'), note('Old Solo T1', 'Will be sync-deleted.'));
      writeFileSync(join(root, 'notes/solo-t2.md'), note('Old Solo T2', 'Will be sync-deleted.'));
      writeFileSync(join(root, 'notes/mix-src.md'), mixBody);
      writeFileSync(join(root, 'notes/mix-tomb.md'), note('Old Mix Tomb', 'Will be sync-deleted.'));
      await commitAll(root, 'seed r5 pass 5C');
      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'first_sync', filesImported: 5 });

      const solo = (await pageRow(engine, 'notes/solo'))!;
      const mixSrc = (await pageRow(engine, 'notes/mix-src'))!;
      await uploadAttachment(storageCtx, root, 'notes/solo', 'solo.txt', 'solo att');
      await uploadAttachment(storageCtx, root, 'notes/mix-src', 'mix-src.txt', 'mix-src att');

      await gitAsync(root, 'rm', '-q', 'notes/solo-t1.md', 'notes/solo-t2.md', 'notes/mix-tomb.md');
      await commitAll(root, 'sync-delete 5C tombstone fixtures');
      await performManagedSync(engine, SYNC_OPTS);

      // C1: two restored sync_deleted tombstones sharing solo.md bytes (no Git rename).
      writeFileSync(join(root, 'notes/solo-t1.md'), soloBody);
      writeFileSync(join(root, 'notes/solo-t2.md'), soloBody);
      await commitAll(root, 're-add two sync_deleted tombstones with solo bytes');
      await gitAsync(root, 'rm', '-q', 'notes/solo.md');
      await engine.setConfig('sync.max_deletes', '0');
      try {
        const resC1 = await performManagedSync(engine, { ...SYNC_OPTS, workingTree: true });
        expect(resC1.deleted).toBe(0);
        expect(resC1.deletes_withheld?.count).toBe(1);
        expect((await pageRow(engine, 'notes/solo'))?.id).toBe(solo.id);
        expect((await pageRow(engine, 'notes/solo'))?.deleted_at).toBeNull();
        const fC1 = await engine.executeRaw<{ page_slug: string | null }>('SELECT page_slug FROM files WHERE filename=$1', ['solo.txt']);
        expect(fC1.map(r => r.page_slug)).toEqual(['notes/solo']);
      } finally {
        await engine.unsetConfig('sync.max_deletes');
      }
      await gitAsync(root, 'checkout', 'HEAD', '--', 'notes/solo.md');
      await performManagedSync(engine, SYNC_OPTS);

      // C2: one fresh file + one restored sync_deleted tombstone sharing mix-src.md bytes (no Git rename).
      writeFileSync(join(root, 'notes/mix-fresh.md'), mixBody);
      writeFileSync(join(root, 'notes/mix-tomb.md'), mixBody);
      await commitAll(root, 'add fresh + restored sync_deleted tombstone with mix-src bytes');
      await gitAsync(root, 'rm', '-q', 'notes/mix-src.md');
      await engine.setConfig('sync.max_deletes', '0');
      try {
        const resC2 = await performManagedSync(engine, { ...SYNC_OPTS, workingTree: true });
        expect(resC2.deleted).toBe(0);
        expect(resC2.deletes_withheld?.count).toBe(1);
        expect((await pageRow(engine, 'notes/mix-src'))?.id).toBe(mixSrc.id);
        expect((await pageRow(engine, 'notes/mix-src'))?.deleted_at).toBeNull();
        const fC2 = await engine.executeRaw<{ page_slug: string | null }>('SELECT page_slug FROM files WHERE filename=$1', ['mix-src.txt']);
        expect(fC2.map(r => r.page_slug)).toEqual(['notes/mix-src']);
      } finally {
        await engine.unsetConfig('sync.max_deletes');
      }
    }, { setup: setupRepo, ...open() }), 240_000);

    test('r5 Pass 6 (outside-voice#1): deferred promoted direct tombstone keeps its slug over claimless rival when reserving destination loses to a fresh file', () => managedBrain(async ({ engine, ctx, root }) => {
      const storageCtx = withLocalStorage(ctx, root);
      const { selectPurgeCandidates } = await import('../src/core/persistence/purge-deleted.ts');
      mkdirSync(join(root, 'notes'), { recursive: true });

      const sdBody = note('P6 SyncDel Direct Mover', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nSync-deleted direct tombstone body.');
      const udBody = note('P6 UserDel Direct Mover', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nUser-deleted direct tombstone body.');
      writeFileSync(join(root, 'notes/p6-src-sd.md'), sdBody);
      writeFileSync(join(root, 'notes/p6-foo-sd.mdx'), note('Old SD MDX', 'Will be sync-deleted.'));
      writeFileSync(join(root, 'notes/p6-src-ud.md'), udBody);
      writeFileSync(join(root, 'notes/p6-foo-ud.mdx'), note('Old UD MDX', 'Will be user-deleted.'));
      await commitAll(root, 'seed r5 pass 6 fixtures');
      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'first_sync', filesImported: 4 });

      const srcSd = (await pageRow(engine, 'notes/p6-src-sd'))!;
      const srcUd = (await pageRow(engine, 'notes/p6-src-ud'))!;
      await uploadAttachment(storageCtx, root, 'notes/p6-src-sd', 'p6-sd.txt', 'p6 sd att');
      await uploadAttachment(storageCtx, root, 'notes/p6-src-ud', 'p6-ud.txt', 'p6 ud att');

      await gitAsync(root, 'rm', '-q', 'notes/p6-foo-sd.mdx');
      await commitAll(root, 'sync-delete p6-foo-sd.mdx');
      await performManagedSync(engine, SYNC_OPTS);

      await engine.setConfig('sync.write_through', 'false');
      try {
        const snap = await engine.readPageSnapshot('notes/p6-foo-ud', { sourceId: SOURCE, includeDeleted: true });
        await operationsByName.delete_page!.handler(ctx, { slug: 'notes/p6-foo-ud', expected_revision: snap!.revision, request_id: randomUUID() });
      } finally {
        await engine.unsetConfig('sync.write_through');
      }

      // Case 1 (outside-voice#1 at max_deletes=0): re-add sync_deleted p6-foo-sd.mdx with p6-src-sd exact bytes,
      // add unrelated p6-foo-sd.md (competing claimless rival!) and fresh p6-wt-win-sd.md, then stage edited move p6-src-sd -> 'p6 wt win sd.md'.
      writeFileSync(join(root, 'notes/p6-foo-sd.mdx'), sdBody);
      writeFileSync(join(root, 'notes/p6-foo-sd.md'), note('Rival Claimless SD', 'Must lose notes/p6-foo-sd to promoted p6-foo-sd.mdx.'));
      writeFileSync(join(root, 'notes/p6-wt-win-sd.md'), note('Fresh WT Win SD', 'Canonical fresh winner for notes/p6-wt-win-sd.'));
      await commitAll(root, 'commit p6 sync-deleted direct twin, rival, and fresh winner');
      await gitAsync(root, 'mv', 'notes/p6-src-sd.md', 'notes/p6 wt win sd.md');
      writeFileSync(join(root, 'notes/p6 wt win sd.md'), note('P6 SyncDel Direct Mover', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nSync-deleted direct tombstone body.\nEdited in WT.'));
      await gitAsync(root, 'add', 'notes/p6 wt win sd.md');
      await engine.setConfig('sync.max_deletes', '0');
      try {
        const resSd = await performManagedSync(engine, { ...SYNC_OPTS, workingTree: true });
        expect(resSd.deleted).toBe(0);
        expect(resSd.renamed).toBe(1);
        expect((await pageRow(engine, 'notes/p6-foo-sd'))?.id).toBe(srcSd.id);
        expect((await pageRow(engine, 'notes/p6-foo-sd'))?.source_path).toBe('notes/p6-foo-sd.mdx');
        expect((await pageRow(engine, 'notes/p6-foo-sd'))?.deleted_at).toBeNull();
        expect(await pageRow(engine, 'notes/p6-src-sd')).toBeNull();
        const fSd = await engine.executeRaw<{ page_slug: string | null }>('SELECT page_slug FROM files WHERE filename=$1', ['p6-sd.txt']);
        expect(fSd.map(r => r.page_slug)).toEqual(['notes/p6-foo-sd']);
        expect((await selectPurgeCandidates(engine, 0, { automatic: true })).candidates.map(c => c.slug)).not.toContain('notes/p6-src-sd');
        expect(resSd.slugCollisions).toEqual(expect.arrayContaining([
          { slug: 'notes/p6-foo-sd', kept: 'notes/p6-foo-sd.mdx', skipped: ['notes/p6-foo-sd.md'] },
          { slug: 'notes/p6-wt-win-sd', kept: 'notes/p6-wt-win-sd.md', skipped: ['notes/p6 wt win sd.md'] },
        ]));
      } finally {
        await engine.unsetConfig('sync.max_deletes');
      }
      await gitAsync(root, 'rm', '-f', '-q', 'notes/p6-foo-sd.md', 'notes/p6 wt win sd.md');
      await commitAll(root, 'clean up p6 sd losers');

      // Case 2 (red-team#1 variant at default cap): user-deleted p6-foo-ud.mdx overwritten with p6-src-ud exact bytes + rival p6-foo-ud.md + fresh p6-wt-win-ud.md + staged edited move p6-src-ud -> 'p6 wt win ud.md'.
      writeFileSync(join(root, 'notes/p6-foo-ud.mdx'), udBody);
      writeFileSync(join(root, 'notes/p6-foo-ud.md'), note('Rival Claimless UD', 'Must lose notes/p6-foo-ud to promoted p6-foo-ud.mdx.'));
      writeFileSync(join(root, 'notes/p6-wt-win-ud.md'), note('Fresh WT Win UD', 'Canonical fresh winner for notes/p6-wt-win-ud.'));
      await commitAll(root, 'commit p6 user-deleted direct twin, rival, and fresh winner');
      await gitAsync(root, 'mv', 'notes/p6-src-ud.md', 'notes/p6 wt win ud.md');
      writeFileSync(join(root, 'notes/p6 wt win ud.md'), note('P6 UserDel Direct Mover', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nUser-deleted direct tombstone body.\nEdited in WT.'));
      await gitAsync(root, 'add', 'notes/p6 wt win ud.md');
      const resUd = await performManagedSync(engine, { ...SYNC_OPTS, workingTree: true });
      expect(resUd.deleted).toBe(0);
      expect(resUd.renamed).toBe(1);
      expect((await pageRow(engine, 'notes/p6-foo-ud'))?.id).toBe(srcUd.id);
      expect((await pageRow(engine, 'notes/p6-foo-ud'))?.source_path).toBe('notes/p6-foo-ud.mdx');
      expect((await pageRow(engine, 'notes/p6-foo-ud'))?.deleted_at).toBeNull();
      expect(await pageRow(engine, 'notes/p6-src-ud')).toBeNull();
      const fUd = await engine.executeRaw<{ page_slug: string | null }>('SELECT page_slug FROM files WHERE filename=$1', ['p6-ud.txt']);
      expect(fUd.map(r => r.page_slug)).toEqual(['notes/p6-foo-ud']);
      expect((await selectPurgeCandidates(engine, 0, { automatic: true })).candidates.map(c => c.slug)).not.toContain('notes/p6-src-ud');
      expect(resUd.slugCollisions).toEqual(expect.arrayContaining([
        { slug: 'notes/p6-foo-ud', kept: 'notes/p6-foo-ud.mdx', skipped: ['notes/p6-foo-ud.md'] },
        { slug: 'notes/p6-wt-win-ud', kept: 'notes/p6-wt-win-ud.md', skipped: ['notes/p6 wt win ud.md'] },
      ]));
    }, { setup: setupRepo, ...open() }), 240_000);

    test('r5 Pass 7 regressions: same-slug and mutual-cycle deferred direct reservations plus claimless .mdx->.md twin max_deletes=0 guard', () => managedBrain(async ({ engine, ctx, root }) => {
      const storageCtx = withLocalStorage(ctx, root);
      mkdirSync(join(root, 'notes'), { recursive: true });

      const bodyA = note('P7 Same Slug Mover', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nSame-slug deferred direct body.');
      const bodyCycA = note('P7 Cycle Mover A', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nMutual-cycle source A body.');
      const bodyCycB = note('P7 Cycle Mover B', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nMutual-cycle source B body.');
      const bodyB = note('P7 Claimless Twin Source', 'Unique bytes copied into two claimless .mdx->.md restores.');

      writeFileSync(join(root, 'notes/p7-a.md'), bodyA);
      writeFileSync(join(root, 'notes/p7-foo.mdx'), note('Old P7 Foo MDX', 'Will be sync-deleted.'));
      writeFileSync(join(root, 'notes/p7-srca.md'), bodyCycA);
      writeFileSync(join(root, 'notes/p7-srcb.md'), bodyCycB);
      writeFileSync(join(root, 'notes/p7-cyca.mdx'), note('Old P7 CycA MDX', 'Will be user-deleted.'));
      writeFileSync(join(root, 'notes/p7-cycb.mdx'), note('Old P7 CycB MDX', 'Will be user-deleted.'));
      writeFileSync(join(root, 'notes/p7-b.md'), bodyB);
      writeFileSync(join(root, 'notes/p7-one.mdx'), note('Old P7 One MDX', 'Will be sync-deleted.'));
      writeFileSync(join(root, 'notes/p7-two.mdx'), note('Old P7 Two MDX', 'Will be sync-deleted.'));
      await commitAll(root, 'seed r5 pass 7 fixtures');
      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'first_sync', filesImported: 9 });

      const p7A = (await pageRow(engine, 'notes/p7-a'))!;
      const p7SrcA = (await pageRow(engine, 'notes/p7-srca'))!;
      const p7SrcB = (await pageRow(engine, 'notes/p7-srcb'))!;
      const p7B = (await pageRow(engine, 'notes/p7-b'))!;
      await uploadAttachment(storageCtx, root, 'notes/p7-a', 'p7-a.txt', 'p7-a att');
      await uploadAttachment(storageCtx, root, 'notes/p7-srca', 'p7-srca.txt', 'p7-srca att');
      await uploadAttachment(storageCtx, root, 'notes/p7-srcb', 'p7-srcb.txt', 'p7-srcb att');
      await uploadAttachment(storageCtx, root, 'notes/p7-b', 'p7-b.txt', 'p7-b att');

      await gitAsync(root, 'rm', '-q', 'notes/p7-foo.mdx', 'notes/p7-one.mdx', 'notes/p7-two.mdx');
      await commitAll(root, 'sync-delete p7 mdx fixtures');
      await performManagedSync(engine, SYNC_OPTS);

      await engine.setConfig('sync.write_through', 'false');
      try {
        for (const slug of ['notes/p7-cyca', 'notes/p7-cycb']) {
          const snap = await engine.readPageSnapshot(slug, { sourceId: SOURCE, includeDeleted: true });
          await operationsByName.delete_page!.handler(ctx, { slug, expected_revision: snap!.revision, request_id: randomUUID() });
        }
      } finally {
        await engine.unsetConfig('sync.write_through');
      }

      // Case 7A (p7/outside-voice#1): same-slug reservation on sync-deleted p7-foo.mdx + unrelated p7-foo.md + staged p7-a -> 'p7 foo.md'.
      writeFileSync(join(root, 'notes/p7-foo.mdx'), bodyA);
      writeFileSync(join(root, 'notes/p7-foo.md'), note('Unrelated P7 Foo', 'Must lose notes/p7-foo to direct p7-foo.mdx.'));
      await commitAll(root, 'commit same-slug p7-foo.mdx and p7-foo.md');
      await gitAsync(root, 'mv', 'notes/p7-a.md', 'notes/p7 foo.md');
      writeFileSync(join(root, 'notes/p7 foo.md'), note('P7 Same Slug Mover', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nSame-slug deferred direct body.\nEdited in WT.'));
      await gitAsync(root, 'add', 'notes/p7 foo.md');
      await engine.setConfig('sync.max_deletes', '0');
      try {
        const res7A = await performManagedSync(engine, { ...SYNC_OPTS, workingTree: true });
        expect(res7A.deleted).toBe(0);
        expect(res7A.renamed).toBe(1);
        expect((await pageRow(engine, 'notes/p7-foo'))?.id).toBe(p7A.id);
        expect((await pageRow(engine, 'notes/p7-foo'))?.source_path).toBe('notes/p7-foo.mdx');
        expect(await pageRow(engine, 'notes/p7-a')).toBeNull();
        const f7A = await engine.executeRaw<{ page_slug: string | null }>('SELECT page_slug FROM files WHERE filename=$1', ['p7-a.txt']);
        expect(f7A.map(r => r.page_slug)).toEqual(['notes/p7-foo']);
      } finally {
        await engine.unsetConfig('sync.max_deletes');
      }
      await gitAsync(root, 'rm', '-f', '-q', 'notes/p7-foo.md', 'notes/p7 foo.md');
      await commitAll(root, 'clean up 7A losers');

      // Case 7B (p7/red-team#1): mutual cycle of two user-deleted direct tombstones waiting on each other's slugs.
      writeFileSync(join(root, 'notes/p7-cyca.mdx'), bodyCycA);
      writeFileSync(join(root, 'notes/p7-cycb.mdx'), bodyCycB);
      writeFileSync(join(root, 'notes/p7-cyca.md'), note('Rival CycA', 'Must lose to direct p7-cyca.mdx.'));
      writeFileSync(join(root, 'notes/p7-cycb.md'), note('Rival CycB', 'Must lose to direct p7-cycb.mdx.'));
      await commitAll(root, 'commit mutual-cycle mdx twins and rivals');
      await gitAsync(root, 'mv', 'notes/p7-srca.md', 'notes/p7 cycb.md');
      writeFileSync(join(root, 'notes/p7 cycb.md'), note('P7 Cycle Mover A', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nMutual-cycle source A body.\nEdited in WT.'));
      await gitAsync(root, 'add', 'notes/p7 cycb.md');
      await gitAsync(root, 'mv', 'notes/p7-srcb.md', 'notes/p7 cyca.md');
      writeFileSync(join(root, 'notes/p7 cyca.md'), note('P7 Cycle Mover B', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nMutual-cycle source B body.\nEdited in WT.'));
      await gitAsync(root, 'add', 'notes/p7 cyca.md');
      await engine.setConfig('sync.max_deletes', '0');
      try {
        const res7B = await performManagedSync(engine, { ...SYNC_OPTS, workingTree: true });
        expect(res7B.deleted).toBe(0);
        expect(res7B.renamed).toBe(2);
        expect((await pageRow(engine, 'notes/p7-cyca'))?.id).toBe(p7SrcA.id);
        expect((await pageRow(engine, 'notes/p7-cyca'))?.source_path).toBe('notes/p7-cyca.mdx');
        expect((await pageRow(engine, 'notes/p7-cycb'))?.id).toBe(p7SrcB.id);
        expect((await pageRow(engine, 'notes/p7-cycb'))?.source_path).toBe('notes/p7-cycb.mdx');
        const f7Ba = await engine.executeRaw<{ page_slug: string | null }>('SELECT page_slug FROM files WHERE filename=$1', ['p7-srca.txt']);
        const f7Bb = await engine.executeRaw<{ page_slug: string | null }>('SELECT page_slug FROM files WHERE filename=$1', ['p7-srcb.txt']);
        expect(f7Ba.map(r => r.page_slug)).toEqual(['notes/p7-cyca']);
        expect(f7Bb.map(r => r.page_slug)).toEqual(['notes/p7-cycb']);
      } finally {
        await engine.unsetConfig('sync.max_deletes');
      }
      await gitAsync(root, 'rm', '-f', '-q', 'notes/p7-cyca.md', 'notes/p7-cycb.md', 'notes/p7 cyca.md', 'notes/p7 cycb.md');
      await commitAll(root, 'clean up 7B losers');
      await performManagedSync(engine, SYNC_OPTS);

      // Case 7C (p7/outside-voice#2): two claimless (.mdx -> .md) sync-deleted tombstone restores sharing p7-b.md bytes must obey max_deletes=0.
      writeFileSync(join(root, 'notes/p7-one.md'), bodyB);
      writeFileSync(join(root, 'notes/p7-two.md'), bodyB);
      await commitAll(root, 'commit two claimless .md copies over sync-deleted .mdx tombstones');
      await gitAsync(root, 'rm', '-q', 'notes/p7-b.md');
      await engine.setConfig('sync.max_deletes', '0');
      try {
        const res7C = await performManagedSync(engine, { ...SYNC_OPTS, workingTree: true });
        expect(res7C.deleted).toBe(0);
        expect(res7C.deletes_withheld?.count).toBe(1);
        expect((await pageRow(engine, 'notes/p7-b'))?.id).toBe(p7B.id);
        expect((await pageRow(engine, 'notes/p7-b'))?.deleted_at).toBeNull();
        const f7C = await engine.executeRaw<{ page_slug: string | null }>('SELECT page_slug FROM files WHERE filename=$1', ['p7-b.txt']);
        expect(f7C.map(r => r.page_slug)).toEqual(['notes/p7-b']);
      } finally {
        await engine.unsetConfig('sync.max_deletes');
      }
    }, { setup: setupRepo, ...open() }), 240_000);

    test('r5 Pass 8 (outside-voice#1): live DB-only holder does not reserve origin away from unique claimless or direct tombstone twin and never gives false delete-valve credit', () => managedBrain(async ({ engine, ctx, root }) => {
      const storageCtx = withLocalStorage(ctx, root);
      const { selectPurgeCandidates } = await import('../src/core/persistence/purge-deleted.ts');
      mkdirSync(join(root, 'notes'), { recursive: true });

      const bodyA = note('P8 Claimless Tomb Mover', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nLive DB-only holder claimless twin body.');
      const bodyB = note('P8 Direct UD Tomb Mover', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nLive DB-only holder user-deleted direct twin body.');
      const bodyC = note('P8 Fresh Live Holder Src', 'Exact bytes copied into a fresh file whose slug already has a live DB-only holder.');
      writeFileSync(join(root, 'notes/p8-a.md'), bodyA);
      writeFileSync(join(root, 'notes/p8-foo.mdx'), note('Old P8 Foo MDX', 'Will be sync-deleted with its own attachment.'));
      writeFileSync(join(root, 'notes/p8-b.md'), bodyB);
      writeFileSync(join(root, 'notes/p8-ud.mdx'), note('Old P8 UD MDX', 'Will be user-deleted.'));
      writeFileSync(join(root, 'notes/p8-c.md'), bodyC);
      writeFileSync(join(root, 'notes/p8-same.mdx'), note('P8 Same Slug Move', 'Moves .mdx -> .md at max_deletes=0.'));
      await commitAll(root, 'seed r5 pass 8 fixtures');
      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'first_sync', filesImported: 6 });

      const p8A = (await pageRow(engine, 'notes/p8-a'))!;
      const p8B = (await pageRow(engine, 'notes/p8-b'))!;
      const p8C = (await pageRow(engine, 'notes/p8-c'))!;
      const p8Same = (await pageRow(engine, 'notes/p8-same'))!;
      await uploadAttachment(storageCtx, root, 'notes/p8-a', 'p8-a.txt', 'p8-a att');
      await uploadAttachment(storageCtx, root, 'notes/p8-foo', 'p8-old.txt', 'old tombstone att');
      await uploadAttachment(storageCtx, root, 'notes/p8-b', 'p8-b.txt', 'p8-b att');
      await uploadAttachment(storageCtx, root, 'notes/p8-c', 'p8-c.txt', 'p8-c att');

      await gitAsync(root, 'rm', '-q', 'notes/p8-foo.mdx');
      await commitAll(root, 'sync-delete p8-foo.mdx');
      await performManagedSync(engine, SYNC_OPTS);

      await engine.setConfig('sync.write_through', 'false');
      try {
        await operationsByName.put_page!.handler(ctx, { slug: 'notes/p8-wt-a', title: 'Live DB Holder A', type: 'note', content: note('Live DB Holder A', 'DB-only holder A'), request_id: randomUUID() });
        await operationsByName.put_page!.handler(ctx, { slug: 'notes/p8-wt-b', title: 'Live DB Holder B', type: 'note', content: note('Live DB Holder B', 'DB-only holder B'), request_id: randomUUID() });
        await operationsByName.put_page!.handler(ctx, { slug: 'notes/p8-fresh-c', title: 'Live DB Holder C', type: 'note', content: note('Live DB Holder C', 'DB-only holder C'), request_id: randomUUID() });
        const snapUd = await engine.readPageSnapshot('notes/p8-ud', { sourceId: SOURCE, includeDeleted: true });
        await operationsByName.delete_page!.handler(ctx, { slug: 'notes/p8-ud', expected_revision: snapUd!.revision, request_id: randomUUID() });
      } finally {
        await engine.unsetConfig('sync.write_through');
      }

      // Case 8A: claimless sync-deleted .mdx->.md twin p8-foo.md + live DB-only holder notes/p8-wt-a at max_deletes=0.
      writeFileSync(join(root, 'notes/p8-foo.md'), bodyA);
      await commitAll(root, 'commit claimless p8-foo.md exact copy');
      await gitAsync(root, 'mv', 'notes/p8-a.md', 'notes/p8 wt a.md');
      writeFileSync(join(root, 'notes/p8 wt a.md'), note('P8 Claimless Tomb Mover', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nLive DB-only holder claimless twin body.\nEdited in WT.'));
      await gitAsync(root, 'add', 'notes/p8 wt a.md');
      await engine.setConfig('sync.max_deletes', '0');
      try {
        const res8A = await performManagedSync(engine, { ...SYNC_OPTS, workingTree: true });
        expect(res8A.deleted).toBe(0);
        expect(res8A.renamed).toBe(1);
        expect(res8A.deletes_withheld).toBeUndefined();
        expect((await pageRow(engine, 'notes/p8-foo'))?.id).toBe(p8A.id);
        expect((await pageRow(engine, 'notes/p8-foo'))?.source_path).toBe('notes/p8-foo.md');
        expect(await pageRow(engine, 'notes/p8-a')).toBeNull();
        const f8A = await engine.executeRaw<{ page_slug: string | null }>('SELECT page_slug FROM files WHERE filename=$1', ['p8-a.txt']);
        expect(f8A.map(r => r.page_slug)).toEqual(['notes/p8-foo']);
        expect((await selectPurgeCandidates(engine, 0, { automatic: true })).candidates.map(c => c.slug)).not.toContain('notes/p8-a');
      } finally {
        await engine.unsetConfig('sync.max_deletes');
      }
      await gitAsync(root, 'rm', '-f', '-q', 'notes/p8 wt a.md');
      await commitAll(root, 'clean up p8 wt a');

      // Case 8B: user-deleted direct .mdx twin p8-ud.mdx + live DB-only holder notes/p8-wt-b at default cap.
      writeFileSync(join(root, 'notes/p8-ud.mdx'), bodyB);
      await commitAll(root, 'overwrite user-deleted p8-ud.mdx with p8-b exact bytes');
      await gitAsync(root, 'mv', 'notes/p8-b.md', 'notes/p8 wt b.md');
      writeFileSync(join(root, 'notes/p8 wt b.md'), note('P8 Direct UD Tomb Mover', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nLive DB-only holder user-deleted direct twin body.\nEdited in WT.'));
      await gitAsync(root, 'add', 'notes/p8 wt b.md');
      const res8B = await performManagedSync(engine, { ...SYNC_OPTS, workingTree: true });
      expect(res8B.deleted).toBe(0);
      expect(res8B.renamed).toBe(1);
      expect((await pageRow(engine, 'notes/p8-ud'))?.id).toBe(p8B.id);
      expect((await pageRow(engine, 'notes/p8-ud'))?.source_path).toBe('notes/p8-ud.mdx');
      expect(await pageRow(engine, 'notes/p8-b')).toBeNull();
      const f8B = await engine.executeRaw<{ page_slug: string | null }>('SELECT page_slug FROM files WHERE filename=$1', ['p8-b.txt']);
      expect(f8B.map(r => r.page_slug)).toEqual(['notes/p8-ud']);
      expect((await selectPurgeCandidates(engine, 0, { automatic: true })).candidates.map(c => c.slug)).not.toContain('notes/p8-b');
      await gitAsync(root, 'rm', '-f', '-q', 'notes/p8 wt b.md');
      await commitAll(root, 'clean up p8 wt b');
      await performManagedSync(engine, SYNC_OPTS);

      // Case 8C: fresh file p8-fresh-c.md whose slug already has a live DB-only holder must NOT exempt p8-c.md from max_deletes=0.
      writeFileSync(join(root, 'notes/p8-fresh-c.md'), bodyC);
      await commitAll(root, 'commit p8-fresh-c.md at live DB-only slug');
      await gitAsync(root, 'rm', '-q', 'notes/p8-c.md');
      await engine.setConfig('sync.max_deletes', '0');
      try {
        const res8C = await performManagedSync(engine, { ...SYNC_OPTS, workingTree: true });
        expect(res8C.deleted).toBe(0);
        expect(res8C.deletes_withheld?.count).toBe(1);
        expect((await pageRow(engine, 'notes/p8-c'))?.id).toBe(p8C.id);
        expect((await pageRow(engine, 'notes/p8-c'))?.deleted_at).toBeNull();
        const f8C = await engine.executeRaw<{ page_slug: string | null }>('SELECT page_slug FROM files WHERE filename=$1', ['p8-c.txt']);
        expect(f8C.map(r => r.page_slug)).toEqual(['notes/p8-c']);
      } finally {
        await engine.unsetConfig('sync.max_deletes');
      }

      // Case 8D: same-slug live file-backed extension rename (.mdx -> .md) is NOT blocked by liveHolderOrigin at max_deletes=0.
      await gitAsync(root, 'checkout', 'HEAD', '--', 'notes/p8-c.md');
      await gitAsync(root, 'mv', 'notes/p8-same.mdx', 'notes/p8-same.md');
      await commitAll(root, 'same-slug extension rename p8-same.mdx -> p8-same.md');
      await engine.setConfig('sync.max_deletes', '0');
      try {
        const res8D = await performManagedSync(engine, SYNC_OPTS);
        expect(res8D.deleted).toBe(0);
        expect(res8D.renamed).toBe(1);
        expect(res8D.deletes_withheld).toBeUndefined();
        expect((await pageRow(engine, 'notes/p8-same'))?.id).toBe(p8Same.id);
        expect((await pageRow(engine, 'notes/p8-same'))?.source_path).toBe('notes/p8-same.md');
      } finally {
        await engine.unsetConfig('sync.max_deletes');
      }
    }, { setup: setupRepo, ...open() }), 240_000);

    test('r5 Pass 9 (red-team#1): confirmed Git rename destination exempts origin through delete valve despite exact-blob tombstone twin without leaking allowance to unrelated deletes', () => managedBrain(async ({ engine, ctx, root }) => {
      const storageCtx = withLocalStorage(ctx, root);
      const { selectPurgeCandidates } = await import('../src/core/persistence/purge-deleted.ts');
      mkdirSync(join(root, 'notes'), { recursive: true });

      const bodyA = note('P9 Claimless Twin Src', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nExact bytes copied into a claimless sync-deleted tombstone.');
      const bodyB = note('P9 Direct Twin Src', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nExact bytes copied into a direct sync-deleted tombstone.');
      const bodyC = note('P9 Shared Blob Pair', 'Identical bytes shared between a renamed page and an unrelated deleted page.');
      writeFileSync(join(root, 'notes/p9-src-a.md'), bodyA);
      writeFileSync(join(root, 'notes/p9-twin-a.mdx'), note('Old P9 Twin A', 'Sync-deleted .mdx tombstone.'));
      writeFileSync(join(root, 'notes/p9-src-b.md'), bodyB);
      writeFileSync(join(root, 'notes/p9-twin-b.md'), note('Old P9 Twin B', 'Sync-deleted direct .md tombstone.'));
      writeFileSync(join(root, 'notes/p9-a-move-c.md'), bodyC);
      writeFileSync(join(root, 'notes/p9-z-del-c.md'), bodyC);
      await commitAll(root, 'seed r5 pass 9 fixtures');
      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'first_sync', filesImported: 6 });

      const srcA = (await pageRow(engine, 'notes/p9-src-a'))!;
      const twinA = (await pageRow(engine, 'notes/p9-twin-a'))!;
      const srcB = (await pageRow(engine, 'notes/p9-src-b'))!;
      const twinB = (await pageRow(engine, 'notes/p9-twin-b'))!;
      const moveC = (await pageRow(engine, 'notes/p9-a-move-c'))!;
      const delC = (await pageRow(engine, 'notes/p9-z-del-c'))!;
      await uploadAttachment(storageCtx, root, 'notes/p9-src-a', 'p9-a.txt', 'p9-a att');
      await uploadAttachment(storageCtx, root, 'notes/p9-src-b', 'p9-b.txt', 'p9-b att');
      await uploadAttachment(storageCtx, root, 'notes/p9-a-move-c', 'p9-mc.txt', 'p9-mc att');
      await uploadAttachment(storageCtx, root, 'notes/p9-z-del-c', 'p9-dc.txt', 'p9-dc att');

      await gitAsync(root, 'rm', '-q', 'notes/p9-twin-a.mdx', 'notes/p9-twin-b.md');
      await commitAll(root, 'sync-delete p9-twin-a.mdx and p9-twin-b.md');
      await performManagedSync(engine, SYNC_OPTS);

      // Case 9A (exact red-team#1 repro): claimless .mdx->.md tombstone copy + edited git mv src->dest at max_deletes=0.
      writeFileSync(join(root, 'notes/p9-twin-a.md'), bodyA);
      await commitAll(root, 'restore claimless p9-twin-a.md with p9-src-a exact bytes');
      await gitAsync(root, 'mv', 'notes/p9-src-a.md', 'notes/p9-dest-a.md');
      writeFileSync(join(root, 'notes/p9-dest-a.md'), note('P9 Claimless Twin Src', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nExact bytes copied into a claimless sync-deleted tombstone.\nEdited at dest.'));
      await gitAsync(root, 'add', 'notes/p9-dest-a.md');
      await engine.setConfig('sync.max_deletes', '0');
      try {
        const res9A = await performManagedSync(engine, { ...SYNC_OPTS, workingTree: true });
        expect(res9A.deleted).toBe(0);
        expect(res9A.deletes_withheld).toBeUndefined();
        expect((await pageRow(engine, 'notes/p9-dest-a'))?.id).toBe(srcA.id);
        expect((await pageRow(engine, 'notes/p9-dest-a'))?.source_path).toBe('notes/p9-dest-a.md');
        expect((await pageRow(engine, 'notes/p9-twin-a'))?.id).toBe(twinA.id);
        expect(await pageRow(engine, 'notes/p9-src-a')).toBeNull();
        const f9A = await engine.executeRaw<{ page_slug: string | null }>('SELECT page_slug FROM files WHERE filename=$1', ['p9-a.txt']);
        expect(f9A.map(r => r.page_slug)).toEqual(['notes/p9-dest-a']);
      } finally {
        await engine.unsetConfig('sync.max_deletes');
      }
      await commitAll(root, 'commit p9-dest-a');
      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ deleted: 0 });
      expect((await selectPurgeCandidates(engine, 0, { automatic: true })).candidates.map(c => c.slug)).not.toContain('notes/p9-src-a');

      // Case 9B: direct sync-deleted tombstone restored at original path with src-b exact bytes + edited git mv src-b->dest-b at max_deletes=0.
      writeFileSync(join(root, 'notes/p9-twin-b.md'), bodyB);
      await commitAll(root, 'restore direct p9-twin-b.md with p9-src-b exact bytes');
      await gitAsync(root, 'mv', 'notes/p9-src-b.md', 'notes/p9-dest-b.md');
      writeFileSync(join(root, 'notes/p9-dest-b.md'), note('P9 Direct Twin Src', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nExact bytes copied into a direct sync-deleted tombstone.\nEdited at dest.'));
      await gitAsync(root, 'add', 'notes/p9-dest-b.md');
      await engine.setConfig('sync.max_deletes', '0');
      try {
        const res9B = await performManagedSync(engine, { ...SYNC_OPTS, workingTree: true });
        expect(res9B.deleted).toBe(0);
        expect(res9B.deletes_withheld).toBeUndefined();
        expect((await pageRow(engine, 'notes/p9-dest-b'))?.id).toBe(srcB.id);
        expect((await pageRow(engine, 'notes/p9-twin-b'))?.id).toBe(twinB.id);
        const f9B = await engine.executeRaw<{ page_slug: string | null }>('SELECT page_slug FROM files WHERE filename=$1', ['p9-b.txt']);
        expect(f9B.map(r => r.page_slug)).toEqual(['notes/p9-dest-b']);
      } finally {
        await engine.unsetConfig('sync.max_deletes');
      }
      await commitAll(root, 'commit p9-dest-b');
      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ deleted: 0 });

      // Case 9C: confirmed fresh Git rename of p9-a-move-c->p9-dest-c must NOT leak an extra arriving allowance to unrelated exact-blob delete p9-z-del-c at max_deletes=0.
      await gitAsync(root, 'mv', 'notes/p9-a-move-c.md', 'notes/p9-dest-c.md');
      await gitAsync(root, 'rm', '-q', 'notes/p9-z-del-c.md');
      await commitAll(root, 'rename p9-a-move-c and delete identical-blob p9-z-del-c');
      await engine.setConfig('sync.max_deletes', '0');
      try {
        const res9C = await performManagedSync(engine, SYNC_OPTS);
        expect(res9C.deleted).toBe(0);
        expect(res9C.renamed).toBe(1);
        expect(res9C.deletes_withheld?.count).toBe(1);
        expect((await pageRow(engine, 'notes/p9-dest-c'))?.id).toBe(moveC.id);
        expect((await pageRow(engine, 'notes/p9-z-del-c'))?.id).toBe(delC.id);
        expect((await pageRow(engine, 'notes/p9-z-del-c'))?.deleted_at).toBeNull();
        const f9Mc = await engine.executeRaw<{ page_slug: string | null }>('SELECT page_slug FROM files WHERE filename=$1', ['p9-mc.txt']);
        const f9Dc = await engine.executeRaw<{ page_slug: string | null }>('SELECT page_slug FROM files WHERE filename=$1', ['p9-dc.txt']);
        expect(f9Mc.map(r => r.page_slug)).toEqual(['notes/p9-dest-c']);
        expect(f9Dc.map(r => r.page_slug)).toEqual(['notes/p9-z-del-c']);
      } finally {
        await engine.unsetConfig('sync.max_deletes');
      }
    }, { setup: setupRepo, ...open() }), 240_000);

    test('r5 Pass 10 (outside-voice#1 / red-team#1): edited Git move into a legacy unfolded-slug holder (source_path NULL) obeys max_deletes=0 and does not reserve origin away from tombstone twin', () => managedBrain(async ({ engine, ctx, root }) => {
      const storageCtx = withLocalStorage(ctx, root);
      mkdirSync(join(root, 'notes'), { recursive: true });

      const bodyWt = note('P10 WT Src', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nWorking-tree move targeting a legacy unfolded slug.');
      const bodyCm = note('P10 CM Src', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nCommitted move targeting a legacy unfolded slug.');
      const bodyTw = note('P10 Twin Src', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nExact bytes copied into a claimless tombstone alongside a legacy unfolded holder.');
      writeFileSync(join(root, 'notes/p10-wt-src.md'), bodyWt);
      writeFileSync(join(root, 'notes/p10-cm-src.md'), bodyCm);
      writeFileSync(join(root, 'notes/p10-twin-src.md'), bodyTw);
      writeFileSync(join(root, 'notes/p10-tomb.mdx'), note('Old P10 Tomb', 'Sync-deleted .mdx tombstone.'));
      await commitAll(root, 'seed r5 pass 10 fixtures');
      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'first_sync', filesImported: 4 });

      const wtSrc = (await pageRow(engine, 'notes/p10-wt-src'))!;
      const cmSrc = (await pageRow(engine, 'notes/p10-cm-src'))!;
      const twSrc = (await pageRow(engine, 'notes/p10-twin-src'))!;
      await uploadAttachment(storageCtx, root, 'notes/p10-wt-src', 'p10-wt.txt', 'p10-wt att');
      await uploadAttachment(storageCtx, root, 'notes/p10-cm-src', 'p10-cm.txt', 'p10-cm att');
      await uploadAttachment(storageCtx, root, 'notes/p10-twin-src', 'p10-tw.txt', 'p10-tw att');

      await gitAsync(root, 'rm', '-q', 'notes/p10-tomb.mdx');
      await commitAll(root, 'sync-delete p10-tomb.mdx');
      await performManagedSync(engine, SYNC_OPTS);

      // Seed three pre-fold legacy pages (source_path IS NULL, space in slug, distinct content) without database_only_reason.
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      try {
        for (const [slug, title] of [
          ['notes/p10 wt dest', 'Legacy WT Dest'],
          ['notes/p10 old dest', 'Legacy CM Dest'],
          ['notes/p10 twin dest', 'Legacy Twin Dest'],
        ]) {
          await engine.executeRaw(
            `INSERT INTO pages(source_id, slug, type, title, compiled_truth, timeline, frontmatter, content_hash)
             VALUES($1, $2, 'note', $3, $4, '', '{}'::jsonb, $5)`,
            [SOURCE, slug, title, `Different legacy body for ${slug}`, `hash-${slug}`],
          );
        }
      } finally {
        await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      }

      // Case 10A (outside-voice#1): working-tree edited git mv into legacy unfolded-slug holder at max_deletes=0.
      await gitAsync(root, 'mv', 'notes/p10-wt-src.md', 'notes/p10 wt dest.md');
      writeFileSync(join(root, 'notes/p10 wt dest.md'), note('P10 WT Src', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nWorking-tree move targeting a legacy unfolded slug.\nEdited in WT.'));
      await gitAsync(root, 'add', 'notes/p10 wt dest.md');
      await engine.setConfig('sync.max_deletes', '0');
      try {
        const res10A = await performManagedSync(engine, { ...SYNC_OPTS, workingTree: true });
        expect(res10A.deleted).toBe(0);
        expect(res10A.deletes_withheld?.count).toBe(1);
        expect((await pageRow(engine, 'notes/p10-wt-src'))?.id).toBe(wtSrc.id);
        expect((await pageRow(engine, 'notes/p10-wt-src'))?.deleted_at).toBeNull();
        const f10A = await engine.executeRaw<{ page_slug: string | null }>('SELECT page_slug FROM files WHERE filename=$1', ['p10-wt.txt']);
        expect(f10A.map(r => r.page_slug)).toEqual(['notes/p10-wt-src']);
      } finally {
        await engine.unsetConfig('sync.max_deletes');
      }
      await gitAsync(root, 'reset', '--hard', 'HEAD');

      // Case 10B (red-team#1): committed-mode edited git mv into legacy unfolded-slug holder at max_deletes=0.
      await gitAsync(root, 'mv', 'notes/p10-cm-src.md', 'notes/p10 old dest.md');
      writeFileSync(join(root, 'notes/p10 old dest.md'), note('P10 CM Src', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nCommitted move targeting a legacy unfolded slug.\nEdited and committed.'));
      await commitAll(root, 'commit edited rename onto legacy unfolded slug');
      await engine.setConfig('sync.max_deletes', '0');
      try {
        const res10B = await performManagedSync(engine, SYNC_OPTS);
        expect(res10B.deleted).toBe(0);
        expect(res10B.deletes_withheld?.count).toBe(1);
        expect((await pageRow(engine, 'notes/p10-cm-src'))?.id).toBe(cmSrc.id);
        expect((await pageRow(engine, 'notes/p10-cm-src'))?.deleted_at).toBeNull();
        const f10B = await engine.executeRaw<{ page_slug: string | null }>('SELECT page_slug FROM files WHERE filename=$1', ['p10-cm.txt']);
        expect(f10B.map(r => r.page_slug)).toEqual(['notes/p10-cm-src']);
      } finally {
        await engine.unsetConfig('sync.max_deletes');
      }
      await gitAsync(root, 'rm', '-f', '-q', 'notes/p10 old dest.md');
      writeFileSync(join(root, 'notes/p10-cm-src.md'), bodyCm);
      await commitAll(root, 'restore p10-cm-src after 10B');
      await performManagedSync(engine, SYNC_OPTS);

      // Case 10C: legacy unfolded-slug holder must NOT reserve origin away from unique claimless tombstone twin at max_deletes=0.
      writeFileSync(join(root, 'notes/p10-tomb.md'), bodyTw);
      await commitAll(root, 'commit claimless p10-tomb.md with exact bytes of p10-twin-src');
      await gitAsync(root, 'mv', 'notes/p10-twin-src.md', 'notes/p10 twin dest.md');
      writeFileSync(join(root, 'notes/p10 twin dest.md'), note('P10 Twin Src', 'Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.\nExact bytes copied into a claimless tombstone alongside a legacy unfolded holder.\nEdited in WT.'));
      await gitAsync(root, 'add', 'notes/p10 twin dest.md');
      await engine.setConfig('sync.max_deletes', '0');
      try {
        const res10C = await performManagedSync(engine, { ...SYNC_OPTS, workingTree: true });
        expect(res10C.deleted).toBe(0);
        expect(res10C.renamed).toBe(1);
        expect(res10C.deletes_withheld).toBeUndefined();
        expect((await pageRow(engine, 'notes/p10-tomb'))?.id).toBe(twSrc.id);
        expect((await pageRow(engine, 'notes/p10-tomb'))?.source_path).toBe('notes/p10-tomb.md');
        expect(await pageRow(engine, 'notes/p10-twin-src')).toBeNull();
        const f10C = await engine.executeRaw<{ page_slug: string | null }>('SELECT page_slug FROM files WHERE filename=$1', ['p10-tw.txt']);
        expect(f10C.map(r => r.page_slug)).toEqual(['notes/p10-tomb']);
      } finally {
        await engine.unsetConfig('sync.max_deletes');
      }
    }, { setup: setupRepo, ...open() }), 240_000);

    test('r5 Pass 11: receipt-only and stale-checkpoint sync-deleted tombstones stay held from automatic purge after vacate, user-deleted control stays unheld, and Postgres concurrent exact rule refuses vacate (A24)', () => managedBrain(async ({ engine, ctx, root }) => {
      mkdirSync(join(root, 'notes'), { recursive: true });
      for (const n of ['p11-tomb', 'p11-live', 'p11-stale', 'p11-stale-live', 'p11-user', 'p11-user-live', 'p11-race', 'p11-other', 'p11-k1', 'p11-k2', 'p11-k3', 'p11-k4']) {
        writeFileSync(join(root, `notes/${n}.md`), note(`Title ${n}`, `Unique content for ${n}.`), 'utf8');
      }
      await commitAll(root, 'seed r5 pass 11');
      await performManagedSync(engine, SYNC_OPTS);

      // Sync-delete p11-tomb and p11-stale; user-delete p11-user.
      await gitAsync(root, 'rm', '-q', 'notes/p11-tomb.md', 'notes/p11-stale.md');
      await commitAll(root, 'sync delete p11-tomb and p11-stale');
      await performManagedSync(engine, SYNC_OPTS);
      const userSnap = await engine.readPageSnapshot('notes/p11-user', { sourceId: SOURCE });
      await operationsByName.delete_page!.handler(ctx, { slug: 'notes/p11-user', expected_revision: userSnap!.revision, request_id: randomUUID() });
      await settleManagedGitEffects(engine, root);

      const tombRow = (await pageRow(engine, 'notes/p11-tomb'))!;
      const staleRow = (await pageRow(engine, 'notes/p11-stale'))!;
      const userRow = (await pageRow(engine, 'notes/p11-user'))!;

      // Case 11A: remove op_checkpoints row to simulate a pre-record legacy receipt-only sync tombstone.
      await engine.executeRaw('DELETE FROM op_checkpoints WHERE op=$1 AND fingerprint=$2', [SYNC_DELETE_TOMBSTONE_OP, String(tombRow.id)]);
      // Case 11B: age op_checkpoints deleted_at to simulate a stale record from a prior delete-restore-delete cycle.
      await engine.executeRaw(
        `UPDATE op_checkpoints SET completed_keys = jsonb_set(completed_keys, '{0,deleted_at}', to_jsonb('2020-01-01T00:00:00Z'::text)) WHERE op=$1 AND fingerprint=$2`,
        [SYNC_DELETE_TOMBSTONE_OP, String(staleRow.id)],
      );

      // Before rename, both receipt-only and stale-checkpoint tombstones are recognized via their uncompacted receipts.
      const beforeSlugs = (await readUnreviewedSyncTombstones(engine, 0)).map(r => r.slug);
      expect(beforeSlugs).toContain('notes/p11-tomb');
      expect(beforeSlugs).toContain('notes/p11-stale');
      expect(beforeSlugs).not.toContain('notes/p11-user');

      // Rename live pages onto all three tombstones.
      await gitAsync(root, 'mv', 'notes/p11-live.md', 'notes/p11-tomb.md');
      await gitAsync(root, 'mv', 'notes/p11-stale-live.md', 'notes/p11-stale.md');
      await gitAsync(root, 'mv', 'notes/p11-user-live.md', 'notes/p11-user.md');
      await commitAll(root, 'rename live pages onto receipt-only, stale, and user-deleted tombstones');
      const mvRes = await performManagedSync(engine, SYNC_OPTS);
      expect(mvRes).toMatchObject({ status: 'synced', renamed: 3, deleted: 0 });

      const tombAside = `notes/p11-tomb~purged-${tombRow.id}`;
      const staleAside = `notes/p11-stale~purged-${staleRow.id}`;
      const userAside = `notes/p11-user~purged-${userRow.id}`;

      // Both sync-deleted tombstones stay recognized as unreviewed sync tombstones after vacate; user-deleted does not.
      const afterSlugs = (await readUnreviewedSyncTombstones(engine, 0)).map(r => r.slug);
      expect(afterSlugs).toContain(tombAside);
      expect(afterSlugs).toContain(staleAside);
      expect(afterSlugs).not.toContain(userAside);

      // Wait past 0h cutoff and run automatic cycle purge naturally (no manual timestamp edits).
      await Bun.sleep(1100);
      const purge = await purgeDeletedPagesForCycle(engine, 0);
      expect(purge.held).toBeGreaterThanOrEqual(2);
      expect(purge.slugs).not.toContain(tombAside);
      expect(purge.slugs).not.toContain(staleAside);
      expect((await pageRow(engine, tombAside))?.id).toBe(tombRow.id);
      expect((await pageRow(engine, staleAside))?.id).toBe(staleRow.id);
      const tombVers = await engine.executeRaw<{ id: number }>('SELECT id FROM page_versions WHERE page_id=$1', [tombRow.id]);
      const staleVers = await engine.executeRaw<{ id: number }>('SELECT id FROM page_versions WHERE page_id=$1', [staleRow.id]);
      expect(tombVers.length).toBeGreaterThanOrEqual(1);
      expect(staleVers.length).toBeGreaterThanOrEqual(1);
      // User-deleted tombstone control must NOT have an op_checkpoints sync-delete record created.
      const userCkpt = await engine.executeRaw<{ fingerprint: string }>('SELECT fingerprint FROM op_checkpoints WHERE op=$1 AND fingerprint=$2', [SYNC_DELETE_TOMBSTONE_OP, String(userRow.id)]);
      expect(userCkpt).toEqual([]);

      // Case 11D (Postgres only — A24 READ COMMITTED TOCTOU race): committing an exact page access rule between
      // pre-check and UPDATE pages inside vacateTombstoneForRename must refuse and roll back cleanly.
      if (backend === 'postgres') {
        await proposeRevision(engine, SOURCE, [{ id: 'other', prefix: 'notes/p11-other', readable_by: ['member:alice-example'] }], { origin: 'cli', store: 'database', approved: true });
        await gitAsync(root, 'rm', '-q', 'notes/p11-race.md');
        await commitAll(root, 'sync delete p11-race');
        await performManagedSync(engine, SYNC_OPTS);
        const raceRow = (await pageRow(engine, 'notes/p11-race'))!;

        let ruleCommit: Promise<unknown> | undefined;
        let raceState = '';
        const proxyTx = (tx: BrainEngine): BrainEngine => new Proxy(tx, {
          get(target, prop) {
            if (prop === 'executeRaw') {
              return async (sql: string, params?: unknown[]) => {
                if (/^WITH prev AS/.test(sql.trim())) {
                  ruleCommit = proposeRevision(
                    engine,
                    SOURCE,
                    [
                      { id: 'other', prefix: 'notes/p11-other', readable_by: ['member:alice-example'] },
                      { id: 'exact-p11', prefix: 'notes/p11-race', readable_by: ['member:alice-example'] },
                    ],
                    { origin: 'cli', approved: true },
                  );
                  raceState = await Promise.race([
                    ruleCommit.then(() => 'committed'),
                    Bun.sleep(3000).then(() => 'blocked'),
                  ]);
                }
                return target.executeRaw(sql, params);
              };
            }
            const val = Reflect.get(target, prop);
            return typeof val === 'function' ? val.bind(target) : val;
          },
        });

        let vacateError = '';
        try {
          await engine.transaction(tx => withCoordinatedWrite(tx, [SOURCE], () => vacateTombstoneForRename(proxyTx(tx), {
            sourceId: SOURCE,
            slug: 'notes/p11-race',
            tombstoneId: raceRow.id,
            onMissing: () => new Error('missing'),
            onAccessRestricted: () => new Error('REFUSED_ACCESS_RULE'),
          }), { requestId: null, principal: { kind: 'local_cli', id: 'test-a24' } }));
        } catch (err) {
          vacateError = (err as Error).message;
        }
        await ruleCommit;
        expect(raceState).toBe('committed');
        expect(vacateError).toBe('REFUSED_ACCESS_RULE');
        const raceAfter = await engine.executeRaw<{ slug: string; folder_rule_ids: string[] | null }>('SELECT slug, folder_rule_ids FROM pages WHERE id=$1', [raceRow.id]);
        expect(raceAfter).toHaveLength(1);
        expect(raceAfter[0]!.slug).toBe('notes/p11-race');
        expect(raceAfter[0]!.folder_rule_ids).toEqual(['default:exact-p11']);
      }
    }, { setup: setupRepo, ...open() }), 240_000);

    test('vacating a tombstone re-extracts linking pages so backlinks move onto the renamed page and survive purge (incl. --no-extract, origin_page_id, mentions, remote=true)', () => managedBrain(async ({ engine, root }) => {
      mkdirSync(join(root, 'notes'), { recursive: true });
      mkdirSync(join(root, 'people'), { recursive: true });
      writeFileSync(join(root, 'notes/offsite.md'), note('Offsite v1', 'Original offsite planning document.'));
      writeFileSync(join(root, 'notes/offsite-v2.md'), note('Offsite v2', 'Replacement offsite schedule with distinct content.'));
      writeFileSync(join(root, 'notes/agenda.md'), note('Agenda', 'Agenda references [[notes/offsite]] directly.'));
      writeFileSync(join(root, 'notes/target.md'), note('Target v1', 'Original target doc for no-extract path.'));
      writeFileSync(join(root, 'notes/target-v2.md'), note('Target v2', 'Replacement target doc with distinct body.'));
      writeFileSync(join(root, 'notes/agenda-noext.md'), note('NoExtract Agenda', 'Tracks [[notes/target]] for stale catch-up.'));
      writeFileSync(join(root, 'people/alex-example.md'), '---\ntype: person\ntitle: Alex Old\n---\n\nOriginal person profile.\n');
      writeFileSync(join(root, 'people/alex-v2.md'), '---\ntype: person\ntitle: Alex Replacement\n---\n\nReplacement person profile with distinct bio.\n');
      writeFileSync(join(root, 'notes/meeting-att.md'), '---\ntype: meeting\ntitle: Weekly Sync\nattendees:\n  - people/alex-example\n---\n\nReviewed roadmap with [[people/alex-example]].\n');
      writeFileSync(join(root, 'notes/mentioner.md'), note('Mentioner', 'Unedited note carrying a mention edge to target.'));
      writeFileSync(join(root, 'notes/unrelated.md'), note('Unrelated', 'Standalone note that never links to any renamed page.'));
      await commitAll(root, 'seed backlinks regression fixture');

      // Initial sync with link extraction so every linking page has links_extracted_at populated.
      const SYNC_EXTRACT = { sourceId: SOURCE, noPull: true, noEmbed: true, noExtract: false };
      expect(await performManagedSync(engine, SYNC_EXTRACT)).toMatchObject({ status: 'first_sync' });
      const offsiteOld = (await pageRow(engine, 'notes/offsite'))!;
      const offsiteV2 = (await pageRow(engine, 'notes/offsite-v2'))!;
      const targetOld = (await pageRow(engine, 'notes/target'))!;
      const targetV2 = (await pageRow(engine, 'notes/target-v2'))!;
      const alexOld = (await pageRow(engine, 'people/alex-example'))!;
      const alexV2 = (await pageRow(engine, 'people/alex-v2'))!;
      const mentioner = (await pageRow(engine, 'notes/mentioner'))!;

      // Seed a mention link + fresh page_mention_state row on notes/mentioner -> notes/target.
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await engine.executeRaw(
        `INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source)
         VALUES ($1, $2, 'mentions', 'target', 'mentions') ON CONFLICT DO NOTHING`,
        [mentioner.id, targetOld.id],
      );
      await engine.executeRaw(
        `INSERT INTO page_mention_state (page_id, source_id, mention_revision, mention_version, mention_generation, mentions_scanned_at)
         SELECT id, source_id, knowledge_revision, 1, 1, now() FROM pages WHERE id = $1
         ON CONFLICT (page_id) DO UPDATE SET mention_revision = EXCLUDED.mention_revision`,
        [mentioner.id],
      );
      await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');

      expect((await engine.getBacklinks('notes/offsite', { sourceId: SOURCE })).map(l => l.from_slug)).toContain('notes/agenda');
      expect((await engine.getBacklinks('notes/target', { sourceId: SOURCE })).map(l => l.from_slug)).toContain('notes/agenda-noext');
      expect((await engine.getLinks('people/alex-example', { sourceId: SOURCE })).some(l => l.to_slug === 'notes/meeting-att' && l.link_type === 'attended')).toBe(true);

      // Part 1: default managed sync (noExtract: false) — delete notes/offsite.md, then rename notes/offsite-v2.md -> notes/offsite.md.
      await gitAsync(root, 'rm', '-q', 'notes/offsite.md');
      await commitAll(root, 'delete offsite');
      expect(await performManagedSync(engine, SYNC_EXTRACT)).toMatchObject({ status: 'synced', deleted: 1 });

      await gitAsync(root, 'mv', 'notes/offsite-v2.md', 'notes/offsite.md');
      await commitAll(root, 'rename offsite-v2 onto offsite');
      expect(await performManagedSync(engine, SYNC_EXTRACT)).toMatchObject({ status: 'synced', renamed: 1 });

      const offsiteLive = (await pageRow(engine, 'notes/offsite'))!;
      expect(offsiteLive.id).toBe(offsiteV2.id);
      expect((await pageRow(engine, `notes/offsite~purged-${offsiteOld.id}`))?.deleted_at).not.toBeNull();
      // Backlink from unedited notes/agenda.md must immediately point at the renamed live page (offsiteV2).
      expect((await engine.getBacklinks('notes/offsite', { sourceId: SOURCE })).map(l => l.from_slug)).toContain('notes/agenda');

      // Part 2: --no-extract + remote=true rename sync followed by extract --stale --catch-up (plus origin_page_id & mentions).
      await gitAsync(root, 'rm', '-q', 'notes/target.md', 'people/alex-example.md');
      await commitAll(root, 'delete target and alex');
      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'synced', deleted: 2 });

      await gitAsync(root, 'mv', 'notes/target-v2.md', 'notes/target.md');
      await gitAsync(root, 'mv', 'people/alex-v2.md', 'people/alex-example.md');
      await commitAll(root, 'rename target-v2 and alex-v2 onto deleted slugs');

      const remoteClient = `remote-${randomUUID()}`;
      await engine.executeRaw(
        `INSERT INTO oauth_clients (client_id, client_name, client_secret_hash, scope, source_id, allowed_operations)
         VALUES ($1, 'example-remote', 'test-only', 'admin', $2, ARRAY['submit_job'])`,
        [remoteClient, SOURCE],
      );
      const remoteCtx = {
        engine, remote: true, sourceId: SOURCE,
        auth: { clientId: remoteClient, principal: { kind: 'oauth_client', id: remoteClient }, scopes: ['admin'], sourceId: SOURCE, allowedOperations: ['submit_job'] },
      } as unknown as OperationContext;
      const remoteJob = await prepareRemoteJob(remoteCtx, 'sync', { noPull: true });
      const remoteRes = await withSubmissionAuthority(remoteJob.authority, () => performManagedSync(engine, { ...(remoteJob.data as object), sourceId: SOURCE, noPull: true, noEmbed: true, noExtract: true }));
      expect(remoteRes).toMatchObject({ renamed: 2, reason: 'reconcile_host_required' });
      expect((await pageRow(engine, 'notes/target'))?.id).toBe(targetV2.id);
      expect((await pageRow(engine, 'people/alex-example'))?.id).toBe(alexV2.id);

      // Referencing pages must be marked stale (links_extracted_at IS NULL), mentioner mention_revision IS NULL, while unrelated stays stamped.
      const staleFlags = await engine.executeRaw<{ slug: string; extracted: boolean }>(
        `SELECT slug, links_extracted_at IS NOT NULL AS extracted FROM pages WHERE source_id=$1 AND slug = ANY($2::text[]) ORDER BY slug`,
        [SOURCE, ['notes/agenda-noext', 'notes/meeting-att', 'notes/unrelated']],
      );
      expect(staleFlags).toEqual([
        { slug: 'notes/agenda-noext', extracted: false },
        { slug: 'notes/meeting-att', extracted: false },
        { slug: 'notes/unrelated', extracted: true },
      ]);
      const mentionState = await engine.executeRaw<{ rev: string | null }>('SELECT mention_revision::text AS rev FROM page_mention_state WHERE page_id=$1', [mentioner.id]);
      expect(mentionState).toEqual([{ rev: null }]);

      // Running gbrain extract --stale --catch-up must restore backlinks and reversed attendance edges.
      await runManagedStaleExtraction(engine, { sourceId: SOURCE, catchUp: true, mentions: false });
      expect((await engine.getBacklinks('notes/target', { sourceId: SOURCE })).map(l => l.from_slug)).toContain('notes/agenda-noext');
      expect((await engine.getLinks('people/alex-example', { sourceId: SOURCE })).some(l => l.to_slug === 'notes/meeting-att' && l.link_type === 'attended')).toBe(true);

      // Consented purge of all vacated tombstones must leave every moved backlink intact.
      const purged = await purgeDeletedPagesCoordinated(engine, 0);
      expect(purged.slugs).toEqual(expect.arrayContaining([`notes/offsite~purged-${offsiteOld.id}`, `notes/target~purged-${targetOld.id}`, `people/alex-example~purged-${alexOld.id}`]));
      expect(await pageRow(engine, `notes/offsite~purged-${offsiteOld.id}`)).toBeNull();
      expect(await pageRow(engine, `notes/target~purged-${targetOld.id}`)).toBeNull();
      expect(await pageRow(engine, `people/alex-example~purged-${alexOld.id}`)).toBeNull();
      expect((await engine.getBacklinks('notes/offsite', { sourceId: SOURCE })).map(l => l.from_slug)).toContain('notes/agenda');
      expect((await engine.getBacklinks('notes/target', { sourceId: SOURCE })).map(l => l.from_slug)).toContain('notes/agenda-noext');
      expect((await engine.getLinks('people/alex-example', { sourceId: SOURCE })).some(l => l.to_slug === 'notes/meeting-att' && l.link_type === 'attended')).toBe(true);
    }, { setup: setupRepo, ...open() }), 240_000);

    test('controls: ordinary tombstone revival without rename and live-to-live slug collision stay unchanged', () => managedBrain(async ({ engine, root }) => {
      mkdirSync(join(root, 'notes'), { recursive: true });
      writeFileSync(join(root, 'notes/revive-me.md'), note('Revive Me', 'Restored without any rename.'));
      writeFileSync(join(root, 'notes/occupied.md'), note('Occupied Live', 'Live note holding its slug.'));
      await commitAll(root, 'initial controls');
      await performManagedSync(engine, SYNC_OPTS);
      const reviveRow = (await pageRow(engine, 'notes/revive-me'))!;
      const occupiedRow = (await pageRow(engine, 'notes/occupied'))!;

      // Ordinary delete + revert (no live rename): must revive the exact same tombstone row.
      await gitAsync(root, 'rm', '-q', 'notes/revive-me.md');
      await commitAll(root, 'delete revive-me');
      await performManagedSync(engine, SYNC_OPTS);
      expect((await pageRow(engine, 'notes/revive-me'))?.deleted_at).not.toBeNull();

      await gitAsync(root, '-c', 'user.name=Example Writer', '-c', 'user.email=writer@example.invalid', 'revert', '--no-edit', 'HEAD');
      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'synced', renamed: 0 });
      const revived = (await pageRow(engine, 'notes/revive-me'))!;
      expect(revived.id).toBe(reviveRow.id);
      expect(revived.deleted_at).toBeNull();
      expect(await pageRow(engine, `notes/revive-me~purged-${reviveRow.id}`)).toBeNull();

      // Live-to-live slug collision: existing live .md keeps the slug, newcomer .mdx is skipped as collision.
      writeFileSync(join(root, 'notes/occupied.mdx'), note('Collision MDX', 'Competing file for live slug.'));
      await commitAll(root, 'add colliding mdx');
      const collisionSync = await performManagedSync(engine, SYNC_OPTS);
      expect(collisionSync.slugCollisions).toEqual([
        { slug: 'notes/occupied', kept: 'notes/occupied.md', skipped: ['notes/occupied.mdx'] },
      ]);
      expect((await pageRow(engine, 'notes/occupied'))?.id).toBe(occupiedRow.id);
    }, { setup: setupRepo, ...open() }), 240_000);

    test('p17-rt1: vacating a legacy pre-#13074 phantom tombstone preserves residue hold (local + remote=true + post-purge of new live slug) and repoints moved-fact derivation_inputs', () => managedBrain(async ({ engine, root }) => {
      // Sub-case A1 (local): legacy pre-#13074 phantom tombstone with raw_data + takes survives vacate + automatic purge,
      // AND deleting/purging the new live page at its old slug never clears the vacated tombstone's phantom marker.
      mkdirSync(join(root, 'people'), { recursive: true });
      mkdirSync(join(root, 'notes'), { recursive: true });
      writeFileSync(join(root, 'people/carol-example.md'), '---\ntype: person\ntitle: carol-example\n---\n# carol-example\n\nCanonical page.\n');
      writeFileSync(join(root, 'carol.md'), '---\ntype: person\ntitle: carol\n---\n\n# carol\n');
      writeFileSync(join(root, 'notes/src-local.md'), note('Source Local', 'Live note taking local carol root name.'));
      writeFileSync(join(root, 'people/dana-example.md'), '---\ntype: person\ntitle: dana-example\n---\n# dana-example\n\nCanonical dana.\n');
      writeFileSync(join(root, 'dana.md'), '---\ntype: person\ntitle: dana\n---\n\n# dana\n');
      writeFileSync(join(root, 'notes/src-remote.md'), note('Source Remote', 'Live note taking remote dana root name.'));
      writeFileSync(join(root, 'people/erin-example.md'), '---\ntype: person\ntitle: erin-example\n---\n# erin-example\n\nCanonical erin.\n');
      writeFileSync(join(root, 'erin.md'), '---\ntype: person\ntitle: erin\n---\n\n# erin\n');
      writeFileSync(join(root, 'notes/src-fact.md'), note('Source Fact', 'Live note taking erin root name.'));
      for (let i = 0; i < 6; i++) writeFileSync(join(root, `notes/pad-${i}.md`), note(`Pad ${i}`, `Pad note ${i}.`));
      await commitAll(root, 'seed phantom tests');
      await performManagedSync(engine, SYNC_OPTS);

      const carolStub = (await engine.getPage('carol', { sourceId: SOURCE }))!;
      const danaStub = (await engine.getPage('dana', { sourceId: SOURCE }))!;
      const erinStub = (await engine.getPage('erin', { sourceId: SOURCE }))!;
      expect((await tryRedirectPhantom(engine, carolStub, SOURCE, root, false)).outcome).toBe('redirected');
      expect((await tryRedirectPhantom(engine, danaStub, SOURCE, root, false)).outcome).toBe('redirected');
      await settleManagedGitEffects(engine);
      // Clean legacy phantom erin (Effect B): redirected before #13074 with moved fact derivation_inputs edge.
      await gitAsync(root, 'rm', '-q', 'erin.md');
      if ((await gitAsync(root, 'status', '--porcelain')).trim()) await commitAll(root, 'redirect phantoms');
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      try {
        await engine.transaction(tx => recordRenameAlias(tx, SOURCE, 'erin', 'people/erin-example'));
        await engine.softDeletePages(['erin'], { sourceId: SOURCE });
        for (const stubId of [carolStub.id, danaStub.id]) {
          await engine.executeRaw(`INSERT INTO raw_data (page_id, source, data) VALUES ($1, 'enrich:legacy', '{"keep":true}'::jsonb)`, [stubId]);
          await engine.executeRaw(`INSERT INTO takes (page_id, row_num, claim, kind, holder, weight) VALUES ($1, 1, 'stranded legacy take', 'thesis', 'acme-example', 0.8)`, [stubId]);
        }
        const [erinFact] = await engine.executeRaw<{ id: number }>(
          "INSERT INTO facts (source_id, entity_slug, source_markdown_slug, row_num, fact, kind, visibility, source) VALUES ($1, 'people/erin-example', 'people/erin-example', 1, 'Erin moved fact', 'fact', 'world', 'manual') RETURNING id",
          [SOURCE],
        );
        await engine.executeRaw(
          "INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id) VALUES ('facts', $1::text, 'pages', $2::text, $3)",
          [erinFact!.id, erinStub.id, SOURCE],
        );
        for (const stubId of [carolStub.id, danaStub.id, erinStub.id]) {
          await engine.executeRaw("UPDATE pages SET deleted_at = now() - interval '96 hours' WHERE id = $1", [stubId]);
          await engine.executeRaw("DELETE FROM op_checkpoints WHERE op = 'phantom-redirect-tombstone' AND fingerprint = $1", [String(stubId)]);
        }
      } finally {
        await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      }
      await performManagedSync(engine, SYNC_OPTS);

      // Local rename onto legacy phantom carol (Effect A1) and clean legacy phantom erin (Effect B).
      await gitAsync(root, 'mv', 'notes/src-local.md', 'carol.md');
      await gitAsync(root, 'mv', 'notes/src-fact.md', 'erin.md');
      await commitAll(root, 'rename onto legacy phantoms local');
      const localRes = await performManagedSync(engine, SYNC_OPTS);
      expect(localRes).toMatchObject({ status: 'synced', renamed: 2 });

      // Remote=true rename onto legacy phantom dana (Effect A2).
      await gitAsync(root, 'mv', 'notes/src-remote.md', 'dana.md');
      await commitAll(root, 'rename onto legacy phantom remote');
      const clientId = `remote-phantom-${randomUUID()}`;
      await engine.executeRaw(
        `INSERT INTO oauth_clients(client_id, client_name, client_secret_hash, scope, source_id, allowed_operations) VALUES($1, 'example-remote', 'test-only', 'admin', $2, ARRAY['submit_job'])`,
        [clientId, SOURCE],
      );
      const rCtx = { engine, remote: true, sourceId: SOURCE, auth: { clientId, principal: { kind: 'oauth_client', id: clientId }, scopes: ['admin'], sourceId: SOURCE, allowedOperations: ['submit_job'] } } as unknown as OperationContext;
      const job = await prepareRemoteJob(rCtx, 'sync', { noPull: true });
      await withSubmissionAuthority(job.authority, () => performManagedSync(engine, { ...(job.data as object), ...SYNC_OPTS }));

      // Both vacated residue phantoms must carry durable markers keyed to aside (~purged-<id>) and be held by automatic purge.
      const carolAside = `carol~purged-${carolStub.id}`;
      const danaAside = `dana~purged-${danaStub.id}`;
      const erinAside = `erin~purged-${erinStub.id}`;
      expect(await isPhantomResidueTombstone(engine, carolStub.id)).toBe(true);
      expect(await isPhantomResidueTombstone(engine, danaStub.id)).toBe(true);
      const markerSlugs = await engine.executeRaw<{ fp: string; slug: string }>(
        "SELECT fingerprint AS fp, completed_keys->0->>'slug' AS slug FROM op_checkpoints WHERE op = 'phantom-redirect-tombstone' AND fingerprint = ANY($1::text[])",
        [[String(carolStub.id), String(danaStub.id)]],
      );
      expect(markerSlugs.sort((a, b) => a.slug.localeCompare(b.slug))).toEqual([
        { fp: String(carolStub.id), slug: carolAside },
        { fp: String(danaStub.id), slug: danaAside },
      ]);

      const autoPurge = await purgeDeletedPagesCoordinated(engine, 72, { automatic: true, allowBulkPurge: true });
      expect(autoPurge.blocked).toEqual(expect.arrayContaining([
        expect.objectContaining({ slug: carolAside, code: 'phantom_redirect_residue_unreviewed' }),
        expect.objectContaining({ slug: danaAside, code: 'phantom_redirect_residue_unreviewed' }),
      ]));
      expect(autoPurge.slugs).not.toContain(carolAside);
      expect(autoPurge.slugs).not.toContain(danaAside);
      // Both carol and dana legacy residue records must survive automatic purge untouched.
      for (const stubId of [carolStub.id, danaStub.id]) {
        const [counts] = await engine.executeRaw<{ raw: number; takes: number }>(
          'SELECT (SELECT count(*)::int FROM raw_data WHERE page_id = $1) AS raw, (SELECT count(*)::int FROM takes WHERE page_id = $1) AS takes',
          [stubId],
        );
        expect(counts).toEqual({ raw: 1, takes: 1 });
      }
      // Effect B: clean legacy phantom erin purges cleanly AND people/erin-example keeps its moved fact alive.
      expect(autoPurge.slugs).toContain(erinAside);
      const [erinFactAfter] = await engine.executeRaw<{ row_num: number | null; expired: boolean }>(
        "SELECT row_num, expired_at IS NOT NULL AS expired FROM facts WHERE source_id = $1 AND entity_slug = 'people/erin-example'",
        [SOURCE],
      );
      expect(erinFactAfter).toEqual({ row_num: 1, expired: false });

      // Follow-up guard: deleting and purging the NEW live page at 'carol' must NEVER clear carolAside's phantom marker.
      const newCarolSnap = (await engine.readPageSnapshot('carol', { sourceId: SOURCE }))!;
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      try {
        await engine.softDeletePages(['carol'], { sourceId: SOURCE });
        await engine.executeRaw("UPDATE pages SET deleted_at = now() - interval '96 hours' WHERE id = $1", [newCarolSnap.page.id]);
      } finally {
        await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      }
      const secondPurge = await purgeDeletedPagesCoordinated(engine, 72, { automatic: true, allowBulkPurge: true });
      expect(secondPurge.slugs).toContain('carol');
      expect(secondPurge.slugs).not.toContain(carolAside);
      expect(await isPhantomResidueTombstone(engine, carolStub.id)).toBe(true);
    }, { setup: setupRepo, ...open() }), 240_000);
  });
}
