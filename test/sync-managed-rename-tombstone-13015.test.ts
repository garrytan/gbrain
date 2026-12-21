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
 *  - Non-regression controls: ordinary tombstone revival with no rename; live-to-live slug collision
 *
 * PGLite always; PostgreSQL 16 with DATABASE_URL (test/postgres-unit-arms.txt).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import { enableBeliefLedger } from '../src/core/belief/coverage.ts';
import { getWorktreeBinding } from '../src/core/persistence/ownership.ts';
import { purgeDeletedPagesCoordinated, purgeDeletedPagesForCycle } from '../src/core/persistence/purge-deleted.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { readSyncStatus } from '../src/core/persistence/sync-status.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { prepareManagedSyncStreamed } from '../src/core/persistence/sync-streamed.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import type { WriteRequest } from '../src/core/persistence/model.ts';
import { durableGitRepo, gitAsync } from './helpers/git-publication.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { persistencePostgresTemplate } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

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
      await engine.transaction(tx => withCoordinatedWrite(tx, [SOURCE],
        () => tx.addTimelineEntry('notes/public-live', { date: '2026-09-01', source: 'manual', summary: 'Public milestone visible remotely' }, { sourceId: SOURCE }),
        { requestId: null, principal: { kind: 'local_cli', id: 'test-remote' } }));

      await gitAsync(root, 'rm', '-q', 'notes/shared-slot.md');
      await commitAll(root, 'delete secret page leaving tombstone');
      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'synced', deleted: 1 });

      await gitAsync(root, 'mv', 'notes/public-live.md', 'notes/shared-slot.md');
      await commitAll(root, 'rename public live onto vacated private tombstone');
      expect(await performManagedSync(engine, SYNC_OPTS)).toMatchObject({ status: 'synced', renamed: 1, deleted: 0 });

      const remoteOpts = { remote: true as const, transport: 'stdio' as const, sourceId: SOURCE, takesHoldersAllowList: ['world'] };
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
      const vacatedRead = await dispatchToolCall(engine, 'get_page', { slug: `notes/shared-slot~purged-${tombstone.id}` }, remoteOpts);
      expect(vacatedRead.content.map(c => 'text' in c ? c.text : '').join('\n')).not.toContain('Confidential tombstone payload alpha-99.');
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
  });
}
