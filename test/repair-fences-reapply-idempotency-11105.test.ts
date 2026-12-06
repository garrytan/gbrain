/**
 * #11105: `gbrain repair fences --apply` must not fail with `idempotency_conflict` after an earlier repair committed.
 *
 * 1. Protects: `repairRequestId` keeps default committed-receipt replay for revision-bound repairs and idempotent creates,
 *    advances past `committed` priors when `{ advanceOnCommitted: true }` is passed (while still reusing in-flight
 *    `queued`/`running`/`recovering` requests and preserving deterministic attempt order across batch probe boundaries),
 *    `repair fences --apply` re-applies cleanly across writable managed and db-only modes when an earlier committed repair
 *    exists for the same `(source, slug, before:after)` hash pair while file-backed read-only mirrors keep committed
 *    request reuse (preventing silent overwrite of later database edits or tombstone resurrection), and direct `assertReplayIntent` strict
 *    `idempotency_conflict` enforcement on mismatched reused request IDs stays intact.
 * 2. Fails when: `writeFenceRepair` reuses an already-committed request id on re-apply, causing `repair fences --apply`
 *    to fail with `idempotency_conflict` whenever `expected_revision`, `ownerEpoch`, `noEmbed`, or receipt fields differ.
 * 3. Backends: PGLite in-memory and isolated Postgres when DATABASE_URL is set (test/postgres-unit-arms.txt).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { OperationError, type OperationContext } from '../src/core/ops/contract.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { writeGitHold } from '../src/core/persistence/sync-holds.ts';
import { repairRequestId, resolveRepairScope } from '../src/core/repair/core.ts';
import { repairRunner } from '../src/core/repair/registry.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const home = mkdtempSync(join(tmpdir(), 'gbrain-repair-fences-11105-'));
const env = {
  GBRAIN_HOME: home,
  GBRAIN_SYNC_FAILURES_DIR: home,
  OPENAI_API_KEY: undefined,
  VOYAGE_API_KEY: undefined,
  GBRAIN_FENCE_REPAIR_SCAN_MS: '60000',
};
const quiet = { info() {}, warn() {}, error() {} };
const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const commit = (root: string, message = 'content') => {
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', message);
  return git(root, 'rev-parse', 'HEAD');
};

const FB = '<!--- gbrain:facts:begin -->';
const FH = '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|---|---|---|---|---|---|---|---|---|';
const BROKEN_FENCE_SECTION = `Synthetic page.\n\n${FB}\n${FH}\n| 1 | Synthetic vendor partnership | partnership | 0.9 | private | high | 2026-01-01 |  | chat |  |\n`;
const BROKEN_FENCE = `---\ntitle: Alice Example\n---\n${BROKEN_FENCE_SECTION}`;
const CLEAN_PAGE = `---\ntitle: Clean Page\n---\nClean body.\n`;

function newGitRoot(prefix: string, files: Record<string, string>) {
  const id = `${prefix}-${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const root = join(home, id);
  mkdirSync(root, { recursive: true });
  git(root, 'init', '-q');
  git(root, 'config', 'user.email', 'example@example.invalid');
  git(root, 'config', 'user.name', 'Example');
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, body);
  }
  commit(root, 'fixture');
  return { id, root };
}

async function managedSource(engine: BrainEngine, prefix: string, files: Record<string, string>, opts: { mirror?: boolean } = {}) {
  const { id, root } = newGitRoot(prefix, files);
  writeFileSync(join(root, '.git', 'hooks', 'post-commit'), '#!/bin/sh\n# gbrain brain-durability post-commit hook (v0.42.44+)\n');
  chmodSync(join(root, '.git', 'hooks', 'post-commit'), 0o755);
  await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  await engine.executeRaw(
    'INSERT INTO sources(id, name, local_path, config) VALUES ($1, $1, $2, $3::text::jsonb)',
    [id, root, JSON.stringify(opts.mirror ? { mirror_read_only: true } : {})],
  );
  await claimWorktree(engine, id, root);
  await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
  return { id, root };
}

for (const kind of testBackends()) describe(`#11105 repair fences reapply idempotency (${kind})`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;

  beforeAll(async () => {
    if (kind === 'postgres') {
      const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
      engine = pg.engine;
      close = pg.close;
    } else {
      const lite = new PGLiteEngine();
      await lite.connect({});
      await lite.initSchema();
      engine = lite;
      close = () => lite.disconnect();
    }
  }, 120_000);

  afterAll(async () => {
    await withEnv(env, async () => {
      await disposePersistenceConsumer(engine);
      await close?.();
    });
    if (kind === testBackends().at(-1)) rmSync(home, { recursive: true, force: true });
  });

  const ctxFor = (sourceId: string): OperationContext => ({
    engine,
    sourceId,
    remote: false,
    dryRun: false,
    config: { engine: engine.kind, embedding_disabled: true },
    logger: quiet,
  }) as unknown as OperationContext;

  test('repairRequestId keeps default committed reuse, advances past committed on opt-in across batch boundaries, and reuses in-flight priors', () => withEnv(env, async () => {
    const { id: srcId } = await managedSource(engine, 'reqid', { 'notes/clean.md': CLEAN_PAGE });
    const ctx = ctxFor(srcId);
    const item = { source_id: srcId, slug: 'notes/example' };

    const id0 = await repairRequestId(ctx, 'fences', item, 'before:after', { advanceOnCommitted: true });
    await submitPageMutation(ctx, { operation: 'put_page', params: { slug: item.slug, source_id: srcId, content: CLEAN_PAGE, request_id: id0 } });

    // Default preserves crash-resume replay on committed receipts for revision-bound repairs and idempotent creates.
    expect(await repairRequestId(ctx, 'fences', item, 'before:after')).toBe(id0);

    // Opt-in advances past committed attempt=0 to attempt=1.
    const id1 = await repairRequestId(ctx, 'fences', item, 'before:after', { advanceOnCommitted: true });
    expect(id1).not.toBe(id0);

    // In-flight prior (queued) is still reused under advanceOnCommitted so crash-resume waits for it.
    const [src] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation::text AS incarnation FROM sources WHERE id=$1', [srcId]);
    const [priorRow] = await engine.executeRaw<{ principal_kind: string; principal_id: string }>(
      'SELECT principal_kind, principal_id FROM persistence_requests WHERE request_id=$1::uuid', [id0],
    );
    await engine.executeRaw(
      `INSERT INTO persistence_requests (principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation, state, intent)
       VALUES ($1, $2, $3::uuid, 'put_page', $4, $5::uuid, $6, 'pending-digest', '{}'::jsonb, 1, 1, 'queued', '{}'::jsonb)`,
      [priorRow!.principal_kind, priorRow!.principal_id, id1, srcId, src!.incarnation, item.slug],
    );
    expect(await repairRequestId(ctx, 'fences', item, 'before:after', { advanceOnCommitted: true })).toBe(id1);

    // Mark attempt=1 committed, then fill attempts 2..17 committed to cross the 16-id batch probe boundary.
    await engine.executeRaw("UPDATE persistence_requests SET state='committed' WHERE request_id=$1::uuid", [id1]);
    const seen = new Set([id0, id1]);
    for (let i = 2; i < 18; i++) {
      const nextId = await repairRequestId(ctx, 'fences', item, 'before:after', { advanceOnCommitted: true });
      expect(seen.has(nextId)).toBe(false);
      seen.add(nextId);
      await engine.executeRaw(
        `INSERT INTO persistence_requests (principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation, state, intent)
         VALUES ($1, $2, $3::uuid, 'put_page', $4, $5::uuid, $6, $7, '{}'::jsonb, 1, 1, 'committed', '{}'::jsonb)`,
        [priorRow!.principal_kind, priorRow!.principal_id, nextId, srcId, src!.incarnation, item.slug, `committed-${i}`],
      );
    }
    const id18 = await repairRequestId(ctx, 'fences', item, 'before:after', { advanceOnCommitted: true });
    expect(seen.has(id18)).toBe(false);
    // Still deterministic: repeating the call returns the exact same attempt=18 id.
    expect(await repairRequestId(ctx, 'fences', item, 'before:after', { advanceOnCommitted: true })).toBe(id18);

    // Direct strict idempotency_conflict on mismatched reused request_id remains intact.
    let err: unknown;
    try {
      await submitPageMutation(ctx, { operation: 'put_page', params: { slug: item.slug, source_id: srcId, content: `${CLEAN_PAGE}\nDifferent body.\n`, request_id: id0 } });
    } catch (e) { err = e; }
    expect(err).toBeInstanceOf(OperationError);
    expect((err as OperationError).code).toBe('idempotency_conflict');
  }), 120_000);

  test('managed mode: preview -> apply -> revert/re-apply commits cleanly with a fresh request_id and zero idempotency_conflict', () => withEnv(env, async () => {
    const { id, root } = await managedSource(engine, 'managed', { 'people/clean.md': CLEAN_PAGE });
    await performManagedSync(engine, { sourceId: id, noPull: true, noEmbed: true, noExtract: true });
    writeFileSync(join(root, 'people/alice-example.md'), BROKEN_FENCE);

    const scope = await resolveRepairScope(engine, id);
    const previewRunner = await repairRunner(engine, { apply: false, noEmbed: true, logger: quiet });
    const applyRunner = await repairRunner(engine, { apply: true, noEmbed: true, logger: quiet });

    // First preview + apply commits.
    const p1 = await previewRunner.run('fences', scope, { explicit: true, sourceFlag: id, only: ['people/alice-example.md'], noLlm: true });
    expect(p1.preview_hash).toBeTruthy();
    const a1 = await applyRunner.run('fences', scope, { explicit: true, sourceFlag: id, only: ['people/alice-example.md'], expect: p1.preview_hash, noLlm: true });
    expect(a1.failed).toEqual([]);
    expect(a1.applied).toBe(1);
    expect(readFileSync(join(root, 'people/alice-example.md'), 'utf8')).toContain('<!--- gbrain:facts:end -->');

    // Revert file back to exact same malformed bytes (page now exists, so expected_revision differs from apply #1!).
    writeFileSync(join(root, 'people/alice-example.md'), BROKEN_FENCE);
    const p2 = await previewRunner.run('fences', scope, { explicit: true, sourceFlag: id, only: ['people/alice-example.md'], noLlm: true });
    expect(p2.preview_hash).toBeTruthy();
    const a2 = await applyRunner.run('fences', scope, { explicit: true, sourceFlag: id, only: ['people/alice-example.md'], expect: p2.preview_hash, noLlm: true });
    expect(a2.failed).toEqual([]);
    expect(a2.applied).toBe(1);
    expect(readFileSync(join(root, 'people/alice-example.md'), 'utf8')).toContain('<!--- gbrain:facts:end -->');

    const committed = await engine.executeRaw<{ request_id: string }>(
      "SELECT request_id::text AS request_id FROM persistence_requests WHERE source_id=$1 AND slug='people/alice-example' AND operation='put_page' AND state='committed' ORDER BY sequence",
      [id],
    );
    expect(committed.length).toBeGreaterThanOrEqual(2);
    expect(new Set(committed.map(r => r.request_id)).size).toBe(committed.length);
  }), 120_000);

  test('mirror mode: file-backed read-only mirrors do not silently overwrite intervening database edits or resurrect deleted tombstones', () => withEnv(env, async () => {
    const { id, root } = await managedSource(engine, 'mirror', { 'people/clean.md': CLEAN_PAGE }, { mirror: true });
    await performManagedSync(engine, { sourceId: id, noPull: true, noEmbed: true, noExtract: true });
    writeFileSync(join(root, 'people/mirror-example.md'), BROKEN_FENCE);
    const [src0] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation::text AS incarnation FROM sources WHERE id=$1', [id]);
    await writeGitHold(engine, {
      source_id: id,
      incarnation: src0!.incarnation,
      path: 'people/mirror-example.md',
      source_path: 'people/mirror-example.md',
      slug: 'people/mirror-example',
      page_id: null,
      code: 'invalid_fence',
      message: 'malformed fence',
      upstream_version: 'held-v1',
      observed_at: new Date().toISOString(),
      run_id: null,
      mode: 'managed',
      meta: { recovery_version: 1 },
    });

    const scope = await resolveRepairScope(engine, id);
    const applyRunner = await repairRunner(engine, { apply: true, noEmbed: true, logger: quiet });

    // Run 1 repairs database-only and clears the hold; mirror file on disk keeps its malformed bytes.
    const r1 = await applyRunner.run('fences', scope, { explicit: true, sourceFlag: id, only: ['people/mirror-example.md'], noLlm: true });
    expect(r1.failed).toEqual([]);
    expect(r1.applied).toBe(1);
    expect(readFileSync(join(root, 'people/mirror-example.md'), 'utf8')).toBe(BROKEN_FENCE);

    // Append a later database-only edit to the repaired mirror page.
    const snap1 = (await engine.readPageSnapshot('people/mirror-example', { sourceId: id }))!;
    const editedBody = `---\ntitle: Alice Example\n---\n${snap1.page.compiled_truth}\n\nDatabase-only note after mirror repair.\n`;
    await submitPageMutation(ctxFor(id), {
      operation: 'put_page',
      params: { slug: 'people/mirror-example', source_id: id, expected_revision: snap1.revision, content: editedBody, request_id: randomUUID() },
    });

    // Re-running on the same unchanged mirror file does not advance past the committed receipt or overwrite the database edit.
    let err: unknown;
    try {
      await applyRunner.run('fences', scope, { explicit: true, sourceFlag: id, only: ['people/mirror-example.md'], noLlm: true });
    } catch (e) { err = e; }
    if (err) expect((err as OperationError).code).toBe('idempotency_conflict');
    const afterEdit = (await engine.readPageSnapshot('people/mirror-example', { sourceId: id }))!;
    expect(afterEdit.page.compiled_truth).toContain('Database-only note after mirror repair.');

    // Soft-deleting the database page and re-running on the unchanged mirror file must not resurrect the tombstone.
    await submitPageMutation(ctxFor(id), {
      operation: 'delete_page',
      params: { slug: 'people/mirror-example', source_id: id, expected_revision: afterEdit.revision, request_id: randomUUID() },
    });
    const deletedBefore = (await engine.readPageSnapshot('people/mirror-example', { sourceId: id, includeDeleted: true }))!;
    expect(deletedBefore.page.deleted_at).not.toBeNull();
    let delErr: unknown;
    try {
      await applyRunner.run('fences', scope, { explicit: true, sourceFlag: id, only: ['people/mirror-example.md'], noLlm: true });
    } catch (e) { delErr = e; }
    if (delErr) expect((delErr as OperationError).code).toBe('idempotency_conflict');
    const deletedAfter = (await engine.readPageSnapshot('people/mirror-example', { sourceId: id, includeDeleted: true }))!;
    expect(deletedAfter.page.deleted_at).not.toBeNull();
  }), 120_000);

  test('saved mirror DB-only preview is refused as changed_since_preview after switching source to mirror-writable instead of writing checkout', () => withEnv(env, async () => {
    const { id, root } = await managedSource(engine, 'mirror-flip', { 'people/clean.md': CLEAN_PAGE }, { mirror: true });
    await performManagedSync(engine, { sourceId: id, noPull: true, noEmbed: true, noExtract: true });
    writeFileSync(join(root, 'people/mirror-flip.md'), BROKEN_FENCE);
    const [src0] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation::text AS incarnation FROM sources WHERE id=$1', [id]);
    await writeGitHold(engine, {
      source_id: id,
      incarnation: src0!.incarnation,
      path: 'people/mirror-flip.md',
      source_path: 'people/mirror-flip.md',
      slug: 'people/mirror-flip',
      page_id: null,
      code: 'invalid_fence',
      message: 'malformed fence',
      upstream_version: 'held-v1',
      observed_at: new Date().toISOString(),
      run_id: null,
      mode: 'managed',
      meta: { recovery_version: 1 },
    });

    const scope = await resolveRepairScope(engine, id);
    const previewRunner = await repairRunner(engine, { apply: false, noEmbed: true, logger: quiet });
    const applyRunner = await repairRunner(engine, { apply: true, noEmbed: true, logger: quiet });

    // Commit initial mirror DB-only repair; malformed checkout file stays unchanged.
    const r1 = await applyRunner.run('fences', scope, { explicit: true, sourceFlag: id, only: ['people/mirror-flip.md'], noLlm: true });
    expect(r1.failed).toEqual([]);
    expect(r1.applied).toBe(1);
    expect(readFileSync(join(root, 'people/mirror-flip.md'), 'utf8')).toBe(BROKEN_FENCE);

    // Preview the unchanged malformed file again while source is still read-only mirror (entry.mode === 'mirror').
    const mirrorPreview = await previewRunner.run('fences', scope, { explicit: true, sourceFlag: id, only: ['people/mirror-flip.md'], noLlm: true });
    expect(mirrorPreview.preview_hash).toBeTruthy();
    const headBeforeFlip = git(root, 'rev-parse', 'HEAD');
    const [{ n: receiptsBefore }] = await engine.executeRaw<{ n: number }>(
      "SELECT count(*)::int AS n FROM persistence_requests WHERE source_id=$1 AND slug='people/mirror-flip'",
      [id],
    );

    // Flip source from read-only mirror to mirror-writable (target.mode becomes 'managed').
    await engine.executeRaw("UPDATE sources SET config='{}'::jsonb WHERE id=$1", [id]);

    // Applying the saved mirror DB-only approval must return changed_since_preview and leave checkout + Git untouched.
    const staleApply = await applyRunner.run('fences', scope, {
      explicit: true,
      sourceFlag: id,
      only: ['people/mirror-flip.md'],
      expect: mirrorPreview.preview_hash!,
      noLlm: true,
    });
    expect(staleApply.applied).toBe(0);
    expect(staleApply.failed).toEqual([]);
    expect(staleApply.outcomes).toMatchObject({ skipped: 1 });
    expect(staleApply.remaining).toMatchObject({ changed_since_preview: 1 });
    expect(readFileSync(join(root, 'people/mirror-flip.md'), 'utf8')).toBe(BROKEN_FENCE);
    expect(git(root, 'rev-parse', 'HEAD')).toBe(headBeforeFlip);
    const [{ n: receiptsAfterStale }] = await engine.executeRaw<{ n: number }>(
      "SELECT count(*)::int AS n FROM persistence_requests WHERE source_id=$1 AND slug='people/mirror-flip'",
      [id],
    );
    expect(receiptsAfterStale).toBe(receiptsBefore);

    // A fresh preview taken under mirror-writable (entry.mode === 'managed') applies cleanly to the checkout.
    const managedPreview = await previewRunner.run('fences', scope, { explicit: true, sourceFlag: id, only: ['people/mirror-flip.md'], noLlm: true });
    expect(managedPreview.preview_hash).toBeTruthy();
    const freshApply = await applyRunner.run('fences', scope, {
      explicit: true,
      sourceFlag: id,
      only: ['people/mirror-flip.md'],
      expect: managedPreview.preview_hash!,
      noLlm: true,
    });
    expect(freshApply.failed).toEqual([]);
    expect(freshApply.applied).toBe(1);
    expect(readFileSync(join(root, 'people/mirror-flip.md'), 'utf8')).toContain('<!--- gbrain:facts:end -->');
  }), 120_000);

  test('db-only mode: applying, reverting the stored page, and re-applying succeeds without idempotency_conflict', () => withEnv(env, async () => {
    const id = `dbonly-${randomUUID().slice(0, 8)}`;
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    await engine.executeRaw("INSERT INTO sources(id, name, local_path, config) VALUES ($1, $1, NULL, '{}')", [id]);
    await engine.putPage('people/db-example', { type: 'note', title: 'Alice Example', compiled_truth: BROKEN_FENCE_SECTION, timeline: '' }, { sourceId: id });
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');

    const scope = await resolveRepairScope(engine, id);
    const applyRunner = await repairRunner(engine, { apply: true, noEmbed: true, logger: quiet });

    const r1 = await applyRunner.run('fences', scope, { explicit: true, sourceFlag: id, slugs: ['people/db-example'], noLlm: true });
    expect(r1.failed).toEqual([]);
    expect(r1.applied).toBe(1);

    // Revert stored page back to the exact same malformed fence (new page revision).
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    await engine.putPage('people/db-example', { type: 'note', title: 'Alice Example', compiled_truth: BROKEN_FENCE_SECTION, timeline: '' }, { sourceId: id });
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');

    const r2 = await applyRunner.run('fences', scope, { explicit: true, sourceFlag: id, slugs: ['people/db-example'], noLlm: true });
    expect(r2.failed).toEqual([]);
    expect(r2.applied).toBe(1);
    const repaired = (await engine.readPageSnapshot('people/db-example', { sourceId: id }))!;
    expect(repaired.page.compiled_truth).toContain('<!--- gbrain:facts:end -->');

    const committed = await engine.executeRaw<{ request_id: string }>(
      "SELECT request_id::text AS request_id FROM persistence_requests WHERE source_id=$1 AND slug='people/db-example' AND operation='put_page' AND state='committed' ORDER BY sequence",
      [id],
    );
    expect(committed.length).toBe(2);
    expect(committed[0]!.request_id).not.toBe(committed[1]!.request_id);
  }), 120_000);
});
