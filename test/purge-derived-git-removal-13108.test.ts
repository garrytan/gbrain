/**
 * #13108: purge cascade & retention purge must remove committed derived pages'
 * files from the working tree and Git HEAD cleanly, and doctor `unindexed_files`
 * must give managed-checkout guidance (`gbrain git commit-push`) while
 * distinguishing purge-cascade / permanently purged files from restorable ones.
 *
 * Synthetic data only. Runs on PGLite always, and on Postgres when DATABASE_URL
 * is set (listed in test/postgres-unit-arms.txt).
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { operations } from '../src/core/operations.ts';
import { recordDerivationInputs } from '../src/core/facts/derivation-inputs.ts';
import { renderFactsTable, type ParsedFact } from '../src/core/facts-fence.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { purgeDeletedPagesCoordinated } from '../src/core/persistence/purge-deleted.ts';
import { runPersistenceEffects } from '../src/core/persistence/effects.ts';
import { localHostId } from '../src/core/persistence/identity.ts';
import { declarePersistenceProtocol } from '../src/core/persistence/protocol.ts';
import { CONSUMER_CAPABILITIES } from '../src/core/persistence/consumer-heartbeat.ts';
import { findOldestUnresolvedGitEffectPin } from '../src/core/persistence/effect-journal.ts';
import { targetedWithdrawalEffect } from '../src/core/persistence/effect-targets.ts';
import { retryParkedEffects } from '../src/core/persistence/effect-retry.ts';
import { resetWriteSwitches } from '../src/core/persistence/switches.ts';
import { hasUnexportedDbMutation } from '../src/core/persistence/drift-classify.ts';
import { findUnindexedFiles, refreshUnindexedFiles } from '../src/core/persistence/unindexed-files.ts';
import type { Check } from '../src/commands/doctor.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import { unindexedFilesEntry } from '../src/commands/doctor/checks/unindexed-files.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { durableGitRepo, gitAsync } from './helpers/git-publication.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const deletePageOp = operations.find(o => o.name === 'delete_page')!;

const md = (title: string, type: string, body: string) =>
  `---\ntype: ${type}\ntitle: ${title}\n---\n\n# ${title}\n\n${body}\n`;

const setupDurableGit = ({ root }: { root: string }) => {
  mkdirSync(join(root, 'notes'), { recursive: true });
  writeFileSync(join(root, 'notes/seed-example.md'), md('Seed Example', 'note', 'Initial seed file.'));
  durableGitRepo(root, ['notes/seed-example.md']);
};

async function putManaged(ctx: OperationContext, slug: string, content: string): Promise<void> {
  const existing = await ctx.engine.readPageSnapshot(slug, { sourceId: 'default' });
  await submitPageMutation(ctx, {
    operation: 'put_page',
    params: {
      slug,
      source_id: 'default',
      request_id: randomUUID(),
      content,
      ...(existing ? { expected_revision: existing.revision } : {}),
    },
  });
}

async function drainEffects(engine: BrainEngine, sourceId = 'default'): Promise<void> {
  const hostId = localHostId();
  for (let i = 0; i < 40; i++) {
    await runPersistenceEffects(engine, { engine: engine.kind, embedding_disabled: true }, { hostId, limit: 20 });
    const open = await engine.executeRaw(
      "SELECT 1 FROM persistence_effects WHERE source_id = $1 AND state IN ('queued', 'running') AND kind IN ('withdrawal-mirror', 'git')",
      [sourceId],
    );
    if (!open.length) return;
    await Bun.sleep(50);
  }
  await settleManagedGitEffects(engine, sourceId);
}

async function gitTracked(root: string, relPath: string): Promise<boolean> {
  const out = (await gitAsync(root, 'ls-tree', '--name-only', 'HEAD', '--', relPath)).trim();
  return out === relPath;
}

async function pageIdOf(engine: BrainEngine, slug: string): Promise<number> {
  const [row] = await engine.executeRaw<{ id: number }>(
    "SELECT id FROM pages WHERE source_id = 'default' AND slug = $1",
    [slug],
  );
  if (!row) throw new Error(`Missing page ${slug}`);
  return Number(row.id);
}

async function ageTombstone(engine: BrainEngine, slug: string, hours = 100): Promise<void> {
  await disposePersistenceConsumer(engine);
  await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
  try {
    await engine.executeRaw(
      `UPDATE needs_rederive n SET marked_at = n.marked_at - ($2 || ' hours')::interval
         FROM pages p
        WHERE n.derived_table = 'pages' AND n.derived_id = p.id::text AND p.source_id = 'default' AND p.slug = $1`,
      [slug, String(hours)],
    );
    await engine.executeRaw(
      `UPDATE pages SET deleted_at = deleted_at - ($2 || ' hours')::interval
        WHERE source_id = 'default' AND slug = $1`,
      [slug, String(hours)],
    );
  } finally {
    await engine.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
    await disposePersistenceConsumer(engine);
  }
}

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

  describe(`#13108 purge cascade & retention Git removal + doctor unindexed_files (${backend})`, () => {
    test('explicit delete_page --purge removes committed derived pages from working tree and Git HEAD while keeping needs_rederive and GST-2201 safety', () =>
      managedBrain(async ({ engine, ctx, root }) => {
        const srcA = 'conversations/session-alpha-example';
        const der1 = 'wiki/reflections/alpha-summary-example';
        const der2 = 'wiki/reflections/alpha-digest-example';
        const keeper = 'notes/unrelated-keeper-example';

        await putManaged(ctx, srcA, md('Session Alpha', 'note', 'Alice-example met with Acme-example about milestone M1.'));
        await putManaged(ctx, der1, md('Alpha Summary', 'note', 'Reflection derived from Session Alpha.'));
        await putManaged(ctx, der2, md('Alpha Digest', 'note', 'Digest derived from Session Alpha.'));
        await putManaged(ctx, keeper, md('Unrelated Keeper', 'note', 'Unaffected page.'));
        await drainEffects(engine);

        expect(await gitTracked(root, `${srcA}.md`)).toBe(true);
        expect(await gitTracked(root, `${der1}.md`)).toBe(true);
        expect(await gitTracked(root, `${der2}.md`)).toBe(true);

        const idA = await pageIdOf(engine, srcA);
        const idD1 = await pageIdOf(engine, der1);
        const idD2 = await pageIdOf(engine, der2);
        await recordDerivationInputs(engine, { table: 'pages', id: idD1, sourceId: 'default' }, [{ table: 'pages', id: idA }]);
        await recordDerivationInputs(engine, { table: 'pages', id: idD2, sourceId: 'default' }, [{ table: 'pages', id: idA }]);

        const snapA = await engine.readPageSnapshot(srcA, { sourceId: 'default' });
        const purged = await submitPageMutation(ctx, {
          operation: 'delete_page',
          params: { slug: srcA, source_id: 'default', purge: true, expected_revision: snapA!.revision, request_id: randomUUID() },
        });
        expect(purged.status).toBe('purged');
        await drainEffects(engine);

        // Source A and BOTH derived pages must be removed from disk AND Git HEAD.
        expect(existsSync(join(root, `${srcA}.md`))).toBe(false);
        expect(existsSync(join(root, `${der1}.md`))).toBe(false);
        expect(existsSync(join(root, `${der2}.md`))).toBe(false);
        expect(await gitTracked(root, `${srcA}.md`)).toBe(false);
        expect(await gitTracked(root, `${der1}.md`)).toBe(false);
        expect(await gitTracked(root, `${der2}.md`)).toBe(false);
        expect(await gitTracked(root, `${keeper}.md`)).toBe(true);

        // Derived pages stay soft-deleted in DB with needs_rederive marked_at = deleted_at (#9653 invariant).
        const marks = await engine.executeRaw<{ slug: string; deleted_at: string | null; reason: string; same_ts: boolean }>(
          `SELECT p.slug, p.deleted_at::text AS deleted_at, n.reason, (n.marked_at = p.deleted_at) AS same_ts
             FROM pages p
             JOIN needs_rederive n ON n.derived_table = 'pages' AND n.derived_id = p.id::text
            WHERE p.source_id = 'default' AND p.slug = ANY($1::text[])
            ORDER BY p.slug`,
          [[der1, der2]],
        );
        expect(marks).toHaveLength(2);
        for (const m of marks) {
          expect(m.deleted_at).not.toBeNull();
          expect(m.same_ts).toBe(true);
          expect(m.reason).toContain(':file_removed');
        }

        // Sync + unindexed_files must see zero orphaned committed deleted files.
        await performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true });
        const scan = await findUnindexedFiles(engine, 'default');
        expect(scan.deleted_page).toBe(0);
        expect(scan.unindexed).toBe(0);
      }, { setup: setupDurableGit, databaseUrl }), 300_000);

    test('retention purge of an already soft-deleted source page immediately removes live derived page file from disk and Git HEAD', () =>
      managedBrain(async ({ engine, ctx, root }) => {
        const srcA = 'conversations/session-beta-example';
        const der1 = 'wiki/reflections/beta-summary-example';

        await putManaged(ctx, srcA, md('Session Beta', 'note', 'Beta session content.'));
        await putManaged(ctx, der1, md('Beta Summary', 'note', 'Reflection derived from Session Beta.'));
        await drainEffects(engine);

        const idA = await pageIdOf(engine, srcA);
        const idD1 = await pageIdOf(engine, der1);
        await recordDerivationInputs(engine, { table: 'pages', id: idD1, sourceId: 'default' }, [{ table: 'pages', id: idA }]);

        // Soft-delete source A (its file leaves disk + Git now; derived page D1 stays live & committed).
        const snapA = await engine.readPageSnapshot(srcA, { sourceId: 'default' });
        await submitPageMutation(ctx, {
          operation: 'delete_page',
          params: { slug: srcA, source_id: 'default', expected_revision: snapA!.revision, request_id: randomUUID() },
        });
        await drainEffects(engine);
        expect(existsSync(join(root, `${srcA}.md`))).toBe(false);
        expect(existsSync(join(root, `${der1}.md`))).toBe(true);
        expect(await gitTracked(root, `${der1}.md`)).toBe(true);

        // 72h later: retention purge runs on A -> must hide D1 AND remove D1.md from disk & Git HEAD.
        await ageTombstone(engine, srcA, 100);
        const res = await purgeDeletedPagesCoordinated(engine, 72, { automatic: true });
        expect(res.slugs).toContain(srcA);
        await drainEffects(engine);

        expect(existsSync(join(root, `${der1}.md`))).toBe(false);
        expect(await gitTracked(root, `${der1}.md`)).toBe(false);
      }, { setup: setupDurableGit, databaseUrl }), 300_000);

    test('explicit purge combining cascade-hidden derived page D and scrubbed derived-fact target page B commits both cleanly (#13108 + #12022)', () =>
      managedBrain(async ({ engine, ctx, root }) => {
        const srcA = 'meetings/combined-a-example';
        const derPage = 'wiki/reflections/combined-derived-example';
        const targetB = 'companies/combined-acme-example';
        const derivedFact: ParsedFact = {
          rowNum: 1,
          kind: 'fact',
          claim: 'Acme combined test cap is 510k USD',
          active: true,
          validFrom: '2026-09-01',
          notability: 'high',
          visibility: 'world',
          context: 'synthetic combined fixture',
          source: 'mcp:put_page',
          confidence: 0.95,
        };
        const keptFact: ParsedFact = {
          rowNum: 2,
          kind: 'fact',
          claim: 'Acme combined office is in Denver',
          active: true,
          validFrom: '2026-09-01',
          notability: 'high',
          visibility: 'world',
          context: 'synthetic combined fixture',
          source: 'mcp:put_page',
          confidence: 0.95,
        };

        await putManaged(ctx, srcA, md('Combined A', 'note', 'Combined source page content.'));
        await putManaged(ctx, derPage, md('Combined Derived', 'note', 'Derived summary from Combined A.'));
        await putManaged(ctx, targetB, `---\ntype: company\ntitle: Combined Acme\n---\n\n# Combined Acme\n\nCompany body.\n\n## Facts\n\n${renderFactsTable([derivedFact, keptFact])}\n`);
        await drainEffects(engine);

        const idA = await pageIdOf(engine, srcA);
        const idD = await pageIdOf(engine, derPage);
        const [fRow] = await engine.executeRaw<{ id: number }>(
          "SELECT id FROM facts WHERE source_id = 'default' AND fact = $1",
          [derivedFact.claim],
        );
        expect(fRow).toBeDefined();
        await recordDerivationInputs(engine, { table: 'pages', id: idD, sourceId: 'default' }, [{ table: 'pages', id: idA }]);
        await recordDerivationInputs(engine, { table: 'facts', id: fRow!.id, sourceId: 'default' }, [{ table: 'pages', id: idA }]);

        const snapA = await engine.readPageSnapshot(srcA, { sourceId: 'default' });
        const purged = await submitPageMutation(ctx, {
          operation: 'delete_page',
          params: { slug: srcA, source_id: 'default', purge: true, expected_revision: snapA!.revision, request_id: randomUUID() },
        });
        expect(purged.status).toBe('purged');
        await drainEffects(engine);

        expect(existsSync(join(root, `${srcA}.md`))).toBe(false);
        expect(existsSync(join(root, `${derPage}.md`))).toBe(false);
        expect(await gitTracked(root, `${srcA}.md`)).toBe(false);
        expect(await gitTracked(root, `${derPage}.md`)).toBe(false);

        const bDisk = readFileSync(join(root, `${targetB}.md`), 'utf8');
        expect(bDisk).not.toContain(derivedFact.claim);
        expect(bDisk).toContain(keptFact.claim);
        const bGit = await gitAsync(root, 'show', `HEAD:${targetB}.md`);
        expect(bGit).not.toContain(derivedFact.claim);
        expect(bGit).toContain(keptFact.claim);
      }, { setup: setupDurableGit, databaseUrl }), 300_000);

    test('retention purge removes pre-existing cascade-hidden committed files while preserving GST-2201 user-restored files and locally edited files', () =>
      managedBrain(async ({ engine, ctx, root }) => {
        const preFixHidden = 'wiki/reflections/prefix-cascade-example';
        const postFixRestored = 'wiki/reflections/postfix-restored-example';
        const userRestored = 'notes/user-restored-example';
        const locallyEdited = 'wiki/reflections/local-edit-example';

        const preFixBody = md('PreFix Cascade', 'note', 'Hidden by an older gbrain purge cascade.');
        const postFixBody = md('PostFix Restored', 'note', 'Hidden with file removed, then manually re-committed.');
        const userBody = md('User Restored', 'note', 'Deleted by user, then manually re-committed.');
        const editedBody = md('Local Edit', 'note', 'Original DB content.');

        await putManaged(ctx, preFixHidden, preFixBody);
        await putManaged(ctx, postFixRestored, postFixBody);
        await putManaged(ctx, userRestored, userBody);
        await putManaged(ctx, locallyEdited, editedBody);
        await drainEffects(engine);
        await performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true });

        // 1. User deletes userRestored (removes file), then manually re-commits its exact serialized bytes in Git (GST-2201).
        const committedUserBytes = readFileSync(join(root, `${userRestored}.md`), 'utf8');
        const userSnap = await engine.readPageSnapshot(userRestored, { sourceId: 'default' });
        await submitPageMutation(ctx, {
          operation: 'delete_page',
          params: { slug: userRestored, source_id: 'default', expected_revision: userSnap!.revision, request_id: randomUUID() },
        });
        await drainEffects(engine);
        writeFileSync(join(root, `${userRestored}.md`), committedUserBytes);
        await gitAsync(root, 'add', `${userRestored}.md`);
        await gitAsync(root, 'commit', '-q', '-m', 'restore user file in git');

        // 2. Simulate pre-fix cascade-hidden page (deleted_at + needs_rederive reason='page purge' without :file_removed; file still committed).
        const preId = await pageIdOf(engine, preFixHidden);
        const postId = await pageIdOf(engine, postFixRestored);
        const editId = await pageIdOf(engine, locallyEdited);
        await disposePersistenceConsumer(engine);
        await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
        try {
          await engine.executeRaw(
            `UPDATE pages SET deleted_at = now() - interval '100 hours' WHERE id = ANY($1::int[])`,
            [[preId, postId, editId]],
          );
          await engine.executeRaw(
            `INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason, marked_at)
             SELECT 'pages', id::text, 'default', 'page purge', deleted_at FROM pages WHERE id = ANY($1::int[])`,
            [[preId, editId]],
          );
          await engine.executeRaw(
            `INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason, marked_at)
             SELECT 'pages', id::text, 'default', 'page purge:file_removed', deleted_at FROM pages WHERE id = $1`,
            [postId],
          );
        } finally {
          await engine.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
          await disposePersistenceConsumer(engine);
        }
        await ageTombstone(engine, userRestored, 100);

        // Local uncoordinated edit on locallyEdited must never be clobbered.
        const editedDisk = md('Local Edit', 'note', 'User local edit that must not be deleted.');
        writeFileSync(join(root, `${locallyEdited}.md`), editedDisk);

        const res = await purgeDeletedPagesCoordinated(engine, 72);
        await drainEffects(engine);

        // preFixHidden: purged AND removed from disk & Git HEAD.
        expect(res.slugs).toContain(preFixHidden);
        expect(existsSync(join(root, `${preFixHidden}.md`))).toBe(false);
        expect(await gitTracked(root, `${preFixHidden}.md`)).toBe(false);

        // userRestored & postFixRestored: purged database-only (GST-2201), files KEPT on disk & Git HEAD.
        expect(res.slugs).toContain(userRestored);
        expect(res.slugs).toContain(postFixRestored);
        expect(existsSync(join(root, `${userRestored}.md`))).toBe(true);
        expect(await gitTracked(root, `${userRestored}.md`)).toBe(true);
        expect(existsSync(join(root, `${postFixRestored}.md`))).toBe(true);
        expect(await gitTracked(root, `${postFixRestored}.md`)).toBe(true);

        // locallyEdited: refused due to file_database_drift, edited bytes preserved.
        expect(res.slugs).not.toContain(locallyEdited);
        expect(readFileSync(join(root, `${locallyEdited}.md`), 'utf8')).toBe(editedDisk);
      }, { setup: setupDurableGit, databaseUrl }), 300_000);

    test('safety boundaries: local edit on derived page is not deleted, remote=true purge is refused, and derived_page_purge_git_1 capability is advertised', () =>
      managedBrain(async ({ engine, ctx, root }) => {
        expect(CONSUMER_CAPABILITIES).toContain('derived_page_purge_git_1');

        const srcA = 'notes/guard-src-example';
        const derEdited = 'wiki/reflections/guard-edited-example';
        await putManaged(ctx, srcA, md('Guard Source', 'note', 'Guard source content.'));
        await putManaged(ctx, derEdited, md('Guard Edited', 'note', 'Original derived content.'));
        await drainEffects(engine);

        const idA = await pageIdOf(engine, srcA);
        const idD = await pageIdOf(engine, derEdited);
        await recordDerivationInputs(engine, { table: 'pages', id: idD, sourceId: 'default' }, [{ table: 'pages', id: idA }]);

        // remote=true delete_page --purge must refuse without touching files.
        const snapA = await engine.readPageSnapshot(srcA, { sourceId: 'default' });
        await expect(deletePageOp.handler({ ...ctx, remote: true }, {
          slug: srcA, purge: true, expected_revision: snapA!.revision, request_id: randomUUID(),
        })).rejects.toThrow();
        expect(existsSync(join(root, `${srcA}.md`))).toBe(true);
        expect(existsSync(join(root, `${derEdited}.md`))).toBe(true);

        // Simulate a live pre-upgrade consumer without derived_page_purge_git_1 on the owner host -> refuses cleanly before touching disk!
        const [wt] = await engine.executeRaw<{ id: string; owner_host_id: string }>('SELECT id::text AS id, owner_host_id::text AS owner_host_id FROM persistence_worktrees LIMIT 1');
        const oldNonce = randomUUID();
        await engine.transaction(async tx => {
          await declarePersistenceProtocol(tx);
          await tx.executeRaw(
            `INSERT INTO persistence_consumers(host_id,kind,pid,nonce,mode,host_json_path,persistence_home,version,capabilities,started_at,renewed_at)
             VALUES($1::uuid,'serve',999999,$2,'full','/tmp/old.json','/tmp','0.60.0',ARRAY['derived_purge_git_1']::text[],now(),now())`,
            [wt!.owner_host_id, oldNonce],
          );
        });
        try {
          await expect(submitPageMutation(ctx, {
            operation: 'delete_page',
            params: { slug: srcA, source_id: 'default', purge: true, expected_revision: snapA!.revision, request_id: randomUUID() },
          })).rejects.toMatchObject({ code: 'writer_not_quiesced' });
          expect(existsSync(join(root, `${srcA}.md`))).toBe(true);
          expect(existsSync(join(root, `${derEdited}.md`))).toBe(true);
        } finally {
          await engine.transaction(async tx => {
            await declarePersistenceProtocol(tx);
            await tx.executeRaw('DELETE FROM persistence_consumers WHERE nonce = $1', [oldNonce]);
          });
        }

        // Local edit on derEdited must survive A's purge (A still purges, derEdited stays hidden in DB, file kept).
        const localEditContent = md('Guard Edited', 'note', 'Uncoordinated local edit.');
        writeFileSync(join(root, `${derEdited}.md`), localEditContent);
        const purged = await submitPageMutation(ctx, {
          operation: 'delete_page',
          params: { slug: srcA, source_id: 'default', purge: true, expected_revision: snapA!.revision, request_id: randomUUID() },
        });
        expect(purged.status).toBe('purged');
        await drainEffects(engine);

        expect(existsSync(join(root, `${srcA}.md`))).toBe(false);
        expect(readFileSync(join(root, `${derEdited}.md`), 'utf8')).toBe(localEditContent);
      }, { setup: setupDurableGit, databaseUrl }), 300_000);

    test('doctor unindexed_files distinguishes purge-cascade and purged files and recommends gbrain git commit-push', () =>
      managedBrain(async ({ engine, ctx, root }) => {
        const cascadeSlug = 'wiki/reflections/doc-cascade-example';
        const purgedSlug = 'notes/doc-purged-example';
        const softSlug = 'notes/doc-soft-example';

        const cascadeBody = md('Doc Cascade', 'note', 'Cascade hidden page.');
        const purgedBody = md('Doc Purged', 'note', 'Permanently purged page.');
        const softBody = md('Doc Soft', 'note', 'Soft deleted page.');

        await putManaged(ctx, cascadeSlug, cascadeBody);
        await putManaged(ctx, purgedSlug, purgedBody);
        await putManaged(ctx, softSlug, softBody);
        await drainEffects(engine);
        await performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true });

        // Purge purgedSlug (writes sync-origin-deleted marker), then re-commit its exact committed bytes so it's committed-but-purged.
        const committedPurgedBytes = readFileSync(join(root, `${purgedSlug}.md`), 'utf8');
        const snapPurged = await engine.readPageSnapshot(purgedSlug, { sourceId: 'default' });
        await submitPageMutation(ctx, {
          operation: 'delete_page',
          params: { slug: purgedSlug, source_id: 'default', purge: true, expected_revision: snapPurged!.revision, request_id: randomUUID() },
        });
        await drainEffects(engine);
        writeFileSync(join(root, `${purgedSlug}.md`), committedPurgedBytes);
        await gitAsync(root, 'add', `${purgedSlug}.md`);
        await gitAsync(root, 'commit', '-q', '-m', 're-add purged file');

        // Soft-delete softSlug, then re-commit its file.
        const snapSoft = await engine.readPageSnapshot(softSlug, { sourceId: 'default' });
        await submitPageMutation(ctx, {
          operation: 'delete_page',
          params: { slug: softSlug, source_id: 'default', expected_revision: snapSoft!.revision, request_id: randomUUID() },
        });
        await drainEffects(engine);
        writeFileSync(join(root, `${softSlug}.md`), softBody);
        await gitAsync(root, 'add', `${softSlug}.md`);
        await gitAsync(root, 'commit', '-q', '-m', 're-add soft-deleted file');

        // Mark cascadeSlug as pre-fix cascade-hidden (file still committed).
        const cascadeId = await pageIdOf(engine, cascadeSlug);
        await disposePersistenceConsumer(engine);
        await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
        try {
          await engine.executeRaw('UPDATE pages SET deleted_at = now() WHERE id = $1', [cascadeId]);
          await engine.executeRaw(
            `INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason, marked_at)
             SELECT 'pages', id::text, 'default', 'page purge', deleted_at FROM pages WHERE id = $1`,
            [cascadeId],
          );
          const head = (await gitAsync(root, 'rev-parse', 'HEAD')).trim();
          await engine.executeRaw("UPDATE sources SET last_commit = $1 WHERE id = 'default'", [head]);
        } finally {
          await engine.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
          await disposePersistenceConsumer(engine);
        }

        const refreshed = await refreshUnindexedFiles(engine, 'default', { schedule: false });
        const byPath = new Map(refreshed.record.samples.map(s => [s.path, s]));
        expect(byPath.get(`${cascadeSlug}.md`)?.deleted_reason).toBe('purge_cascade');
        expect(byPath.get(`${purgedSlug}.md`)?.deleted_reason).toBe('purged');
        expect(byPath.get(`${softSlug}.md`)?.deleted_reason).toBe('soft_deleted');

        const checks = await unindexedFilesEntry.run({ engine, sourceIds: ['default'] } as unknown as DoctorContext) as Check[];
        const check = checks.find(c => c.name === 'unindexed_files')!;
        expect(check.message).toContain('3 committed file(s) cannot be imported as they are');
        expect(check.message).toContain('gbrain git commit-push');
        expect(check.message).not.toContain('commit, then sync');
        expect(check.message).toContain('hidden by a purge cascade');
        expect(check.message).toContain('its page was purged');
      }, { setup: setupDurableGit, databaseUrl }), 300_000);

    test('strict canonical:git commits source and cascade-hidden derived removals atomically through the door, and unresolved deleted_targets fence drift/head-pins', () =>
      managedBrain(async ({ engine, ctx, root }) => {
        // Part A: unresolved deleted_targets effect on standard managed source fences hasUnexportedDbMutation & findOldestUnresolvedGitEffectPin.
        await engine.setConfig('persistence.three_way_head_fence', 'true');
        resetWriteSwitches();
        try {
        const s1 = 'notes/pin-src-example';
        const d1 = 'wiki/reflections/pin-der-example';
        await putManaged(ctx, s1, md('Pin Src', 'note', 'Pin source.'));
        await putManaged(ctx, d1, md('Pin Der', 'note', 'Pin derived.'));
        await drainEffects(engine);
        const idS1 = await pageIdOf(engine, s1);
        const idD1 = await pageIdOf(engine, d1);
        await recordDerivationInputs(engine, { table: 'pages', id: idD1, sourceId: 'default' }, [{ table: 'pages', id: idS1 }]);

        const snapS1 = await engine.readPageSnapshot(s1, { sourceId: 'default' });
        const purgedS1 = await submitPageMutation(ctx, {
          operation: 'delete_page',
          params: { slug: s1, source_id: 'default', purge: true, expected_revision: snapS1!.revision, request_id: randomUUID() },
        });
        await disposePersistenceConsumer(engine);
        // Ensure deterministic pre-drain inspection even if the resident consumer ticked before dispose completed.
        const [reqS1] = await engine.executeRaw<{ id: string }>('SELECT id::text AS id FROM persistence_requests WHERE request_id=$1::uuid', [String(purgedS1.request_id)]);
        await engine.transaction(async tx => {
          await declarePersistenceProtocol(tx);
          await tx.executeRaw(
            "UPDATE persistence_effects SET state='queued', data = data - 'deleted_targets_done' - 'settled' WHERE request_id=$1::uuid AND kind='git'",
            [reqS1!.id],
          );
        });
        const [meta] = await engine.executeRaw<{ inc: string; wt: string }>(
          "SELECT s.incarnation::text AS inc, b.worktree_id::text AS wt FROM sources s JOIN persistence_source_bindings b ON b.source_id=s.id AND b.source_incarnation=s.incarnation WHERE s.id='default'",
        );
        const unresolvedEffects = await engine.executeRaw("SELECT 1 FROM persistence_effects WHERE source_id='default' AND kind='git' AND state<>'committed'");
        expect(unresolvedEffects.length).toBeGreaterThan(0);
        expect(await hasUnexportedDbMutation(engine, { sourceId: 'default', worktreeId: meta!.wt, sourceIncarnation: meta!.inc, slug: d1, pageId: idD1, sourcePath: `${d1}.md` })).toBe(true);
        const pin = await findOldestUnresolvedGitEffectPin(engine, 'default', meta!.inc, meta!.wt, `${d1}.md`, d1, idD1);
        expect(pin.status).toBe('pinned');
        await drainEffects(engine);
        expect(await gitTracked(root, `${s1}.md`)).toBe(false);
        expect(await gitTracked(root, `${d1}.md`)).toBe(false);

        // Part B: enable strict canonical:git on default source and verify commitThroughDoor removes both A and D atomically,
        // AND when also scrubbing a derived-fact target page B, top-level push_only is stripped so B stays fenced until drained.
        await disposePersistenceConsumer(engine);
        await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
        try {
          await engine.executeRaw(`UPDATE sources SET config = COALESCE(config, '{}'::jsonb) || '{"canonical":"git"}'::jsonb WHERE id = 'default'`);
        } finally {
          await engine.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
          await disposePersistenceConsumer(engine);
        }
        const s2 = 'notes/strict-src-example';
        const d2 = 'wiki/reflections/strict-der-example';
        const b2 = 'entities/strict-target-example';
        const derClaim = 'Strict secret claim derived from strict-src-example';
        const keepClaim = 'Direct strict claim that must stay';
        await putManaged(ctx, s2, md('Strict Src', 'note', 'Strict source.'));
        await putManaged(ctx, d2, md('Strict Der', 'note', 'Strict derived.'));
        const rowsB2: ParsedFact[] = [
          { rowNum: 1, kind: 'fact', claim: derClaim, active: true, validFrom: '2026-09-01', notability: 'high', visibility: 'world', context: 'strict fixture', source: 'mcp:put_page', confidence: 0.95 },
          { rowNum: 2, kind: 'fact', claim: keepClaim, active: true, validFrom: '2026-09-01', notability: 'high', visibility: 'world', context: 'strict fixture', source: 'mcp:put_page', confidence: 0.95 },
        ];
        await putManaged(ctx, b2, `---\ntype: company\ntitle: Strict Target\n---\n\n# Strict Target\n\nProfile.\n\n## Facts\n\n${renderFactsTable(rowsB2)}\n`);
        expect(await gitTracked(root, `${s2}.md`)).toBe(true);
        expect(await gitTracked(root, `${d2}.md`)).toBe(true);
        const idS2 = await pageIdOf(engine, s2);
        const idD2 = await pageIdOf(engine, d2);
        const idB2 = await pageIdOf(engine, b2);
        await recordDerivationInputs(engine, { table: 'pages', id: idD2, sourceId: 'default' }, [{ table: 'pages', id: idS2 }]);
        const { runExtractFacts } = await import('../src/core/cycle/extract-facts.ts');
        await runExtractFacts(engine, { sourceId: 'default', slugs: [b2], deferEmbedding: true });
        const [fDer] = await engine.executeRaw<{ id: number }>("SELECT id FROM facts WHERE source_id='default' AND entity_slug=$1 AND fact=$2", [b2, derClaim]);
        await recordDerivationInputs(engine, { table: 'facts', id: Number(fDer!.id), sourceId: 'default' }, [{ table: 'pages', id: idS2 }]);

        const snapS2 = await engine.readPageSnapshot(s2, { sourceId: 'default' });
        const strictPurged = await submitPageMutation(ctx, {
          operation: 'delete_page',
          params: { slug: s2, source_id: 'default', purge: true, expected_revision: snapS2!.revision, request_id: randomUUID() },
        });
        expect(strictPurged.status).toBe('purged');
        // Even BEFORE running any Git effect, strict commitThroughDoor already removed BOTH files from HEAD!
        expect(existsSync(join(root, `${s2}.md`))).toBe(false);
        expect(existsSync(join(root, `${d2}.md`))).toBe(false);
        expect(await gitTracked(root, `${s2}.md`)).toBe(false);
        expect(await gitTracked(root, `${d2}.md`)).toBe(false);

        await disposePersistenceConsumer(engine);
        // Merged v2 Git effect must NOT carry top-level push_only:true so target page B remains fenced by findOldestUnresolvedGitEffectPin!
        const [gitEff] = await engine.executeRaw<{ id: string; data: Record<string, unknown> }>(
          "SELECT e.id::text AS id, e.data FROM persistence_effects e JOIN persistence_requests r ON r.id=e.request_id WHERE r.request_id=$1::uuid AND e.kind='git'",
          [String(strictPurged.request_id)],
        );
        expect(gitEff?.data.push_only).toBeUndefined();
        await engine.transaction(async tx => {
          await declarePersistenceProtocol(tx);
          await tx.executeRaw("UPDATE persistence_effects SET state='queued' WHERE id=$1::bigint", [gitEff!.id]);
        });
        const pinB = await findOldestUnresolvedGitEffectPin(engine, 'default', meta!.inc, meta!.wt, `${b2}.md`, b2, idB2);
        expect(pinB.status).not.toBe('none');

        await drainEffects(engine);
        const headB2 = await gitAsync(root, 'show', `HEAD:${b2}.md`);
        expect(headB2).not.toContain(derClaim);
        expect(headB2).toContain(keepClaim);
        } finally {
          await engine.setConfig('persistence.three_way_head_fence', 'false');
          resetWriteSwitches();
        }
      }, { setup: setupDurableGit, databaseUrl }), 300_000);

    test('mid-purge derived-origin privacy hold never unlinks live derived page D.md and parkEffectTarget isolates failing deleted_targets entries', () =>
      managedBrain(async ({ engine, ctx, root }) => {
        // Part A: private origin page A with a live world derived page D (privacy-dependent on A via derived_from).
        // When submitPageMutation purges A while D is still uncarried, parkUncarriedInPurge holds A as soft_deleted
        // and MUST NOT unlink or Git-delete live D.md.
        const privA = 'notes/private-origin-example';
        const liveD = 'wiki/reflections/public-derived-example';
        await putManaged(ctx, privA, `---\ntitle: Private Origin\ntype: note\nvisibility: private\n---\n\nPrivate body.\n`);
        await putManaged(ctx, liveD, `---\ntitle: Public Derived\ntype: note\nvisibility: world\nderived_from:\n  - ${privA}\n---\n\nDerived summary.\n`);
        await drainEffects(engine);
        const idPrivA = await pageIdOf(engine, privA);
        const idLiveD = await pageIdOf(engine, liveD);
        await recordDerivationInputs(engine, { table: 'pages', id: idLiveD, sourceId: 'default' }, [{ table: 'pages', id: idPrivA }]);

        const snapPrivA = await engine.readPageSnapshot(privA, { sourceId: 'default' });
        const heldRes = await submitPageMutation(ctx, {
          operation: 'delete_page',
          params: { slug: privA, source_id: 'default', purge: true, expected_revision: snapPrivA!.revision, request_id: randomUUID() },
        });
        expect(heldRes.purge_held).toBeDefined();
        await drainEffects(engine);
        const liveDAfter = await engine.readPageSnapshot(liveD, { sourceId: 'default', includeDeleted: true });
        expect(liveDAfter?.page.deleted_at).toBeNull();
        expect(existsSync(join(root, `${liveD}.md`))).toBe(true);
        expect(await gitTracked(root, `${liveD}.md`)).toBe(true);

        // Part A2 (p2/red-team#1): sharedRetention retention purge where a concurrent uncarried privacy-dependent page
        // arrives AFTER publishFile unlinks D.md (at after_publication) must throw revision_conflict and restore D.md via recovery!
        const shOrigin = 'notes/shared-priv-origin-example';
        const shSurvivor = 'notes/shared-priv-survivor-example';
        const shDerived = 'wiki/reflections/shared-priv-derived-example';
        const shDep = 'wiki/reflections/shared-priv-dep-example';
        const shDerivedContent = `---\ntitle: Shared Priv Derived\ntype: note\nvisibility: private\n---\n\nMust survive rollback.\n`;
        await putManaged(ctx, shOrigin, `---\ntitle: Shared Priv Origin\ntype: note\nvisibility: private\n---\n\nShared private origin.\n`);
        await putManaged(ctx, shSurvivor, `---\ntitle: Shared Priv Survivor\ntype: note\nvisibility: private\n---\n\nShared private survivor.\n`);
        await putManaged(ctx, shDerived, shDerivedContent);
        await drainEffects(engine);
        const shDerivedOnDisk = readFileSync(join(root, `${shDerived}.md`), 'utf8');
        const idShOrigin = await pageIdOf(engine, shOrigin);
        const idShDerived = await pageIdOf(engine, shDerived);
        await recordDerivationInputs(engine, { table: 'pages', id: idShDerived, sourceId: 'default' }, [{ table: 'pages', id: idShOrigin }]);
        // Soft-delete shOrigin first (partial unique index pages_live_origin_key), then point shSurvivor to shOrigin.md so retention purge hits sharedRetention=true.
        await engine.transaction(async tx => {
          await tx.executeRaw("SELECT set_config('gbrain.write_sources', '[\"default\"]', true)");
          await tx.executeRaw("UPDATE pages SET deleted_at = now() - interval '100 hours' WHERE id = $1", [idShOrigin]);
          await tx.executeRaw("UPDATE pages SET source_path = $1 WHERE source_id = 'default' AND slug = $2", [`${shOrigin}.md`, shSurvivor]);
        });
        await disposePersistenceConsumer(engine);
        const shSnap = await engine.readPageSnapshot(shOrigin, { sourceId: 'default', includeDeleted: true });
        const [shSrc] = await engine.executeRaw<{ incarnation: string }>("SELECT incarnation FROM sources WHERE id = 'default'");
        const [shWt] = await engine.executeRaw<{ worktree_id: string; topology_generation: string }>(
          "SELECT w.id AS worktree_id, w.topology_generation::text FROM persistence_source_bindings b JOIN persistence_worktrees w ON w.id = b.worktree_id WHERE b.source_id = 'default' LIMIT 1",
        );
        const { admitWrite, claimNextWrite } = await import('../src/core/persistence/journal.ts');
        const { preparePageMutation } = await import('../src/core/persistence/page-prepare.ts');
        const { publishMutation } = await import('../src/core/persistence/coordinator.ts');
        const { submissionAuthority } = await import('../src/core/persistence/authority.ts');
        const shReqId = randomUUID();
        const shIntent = { slug: shOrigin, source_id: 'default', purge: true, retention: true, expected_revision: shSnap!.revision, request_id: shReqId };
        const shAuth = await submissionAuthority(ctx, 'delete_page', 'default', shSrc!.incarnation, shOrigin);
        const admitted = await admitWrite(engine, {
          principal: shAuth.principal,
          requestId: shReqId,
          operation: 'delete_page',
          sourceId: 'default',
          sourceIncarnation: shSrc!.incarnation,
          slug: shOrigin,
          pageId: shSnap!.page.id,
          callerIntent: shIntent,
          intent: shIntent,
          authority: shAuth,
          worktreeId: shWt!.worktree_id,
          topologyGeneration: shWt!.topology_generation,
        });
        const claimed = await claimNextWrite(engine, localHostId());
        expect(claimed?.id).toBe(admitted.id);
        expect(claimed).not.toBeNull();
        const preparedShared = await preparePageMutation(engine, claimed!, ctx.config);
        expect(preparedShared.databaseOnlyReason).toBe('shared_origin');
        expect('companions' in preparedShared ? preparedShared.companions?.map(c => c.slug) : []).toContain(shDerived);
        // Wrap preparedShared.apply so we inject an uncarried world page derived_from shOrigin AFTER publishFile unlinked D.md
        // and immediately before purgePageInTransaction runs (works on both single-connection PGLite and real Postgres).
        const origApply = preparedShared.apply;
        preparedShared.apply = async (tx, snap) => {
          expect(existsSync(join(root, `${shDerived}.md`))).toBe(false);
          await tx.executeRaw(
            `INSERT INTO pages(source_id,slug,title,type,compiled_truth,frontmatter)
             VALUES('default',$1,'Concurrent Dep','note','Body.',$2::text::jsonb)`,
            [shDep, JSON.stringify({ title: 'Concurrent Dep', type: 'note', visibility: 'world', derived_from: [shOrigin] })],
          );
          return origApply(tx, snap);
        };
        const publishedShared = await publishMutation(engine, claimed!, preparedShared, localHostId());
        expect(publishedShared.state).toBe('conflict');
        expect(publishedShared.error_code).toBe('revision_conflict');
        // Recovery MUST have restored D.md on disk, D MUST remain live in DB, and no git deletion effect queued!
        expect(existsSync(join(root, `${shDerived}.md`))).toBe(true);
        expect(readFileSync(join(root, `${shDerived}.md`), 'utf8')).toBe(shDerivedOnDisk);
        const shDerivedAfter = await engine.readPageSnapshot(shDerived, { sourceId: 'default', includeDeleted: true });
        expect(shDerivedAfter?.page.deleted_at).toBeNull();
        const shGitEffects = await engine.executeRaw("SELECT 1 FROM persistence_effects WHERE request_id=$1::uuid AND kind='git'", [claimed!.id]);
        expect(shGitEffects).toHaveLength(0);

        // Part B: parkEffectTarget on multi-file deleted_targets isolates one failing entry while sibling commits,
        // and retryParkedEffects re-runs only the parked deleted target.
        await engine.setConfig('persistence.three_way_head_fence', 'true');
        resetWriteSwitches();
        try {
        const pSrc = 'notes/park-src-example';
        const pDer = 'wiki/reflections/park-der-example';
        await putManaged(ctx, pSrc, md('Park Src', 'note', 'Park source.'));
        await putManaged(ctx, pDer, md('Park Der', 'note', 'Park derived.'));
        await drainEffects(engine);
        const idPSrc = await pageIdOf(engine, pSrc);
        const idPDer = await pageIdOf(engine, pDer);
        await recordDerivationInputs(engine, { table: 'pages', id: idPDer, sourceId: 'default' }, [{ table: 'pages', id: idPSrc }]);

        const snapPSrc = await engine.readPageSnapshot(pSrc, { sourceId: 'default' });
        const pRes = await submitPageMutation(ctx, {
          operation: 'delete_page',
          params: { slug: pSrc, source_id: 'default', purge: true, expected_revision: snapPSrc!.revision, request_id: randomUUID() },
        });
        const [pReq] = await engine.executeRaw<{ id: string }>(
          'SELECT id::text AS id FROM persistence_requests WHERE request_id = $1::uuid',
          [String(pRes.request_id)],
        );
        // Stop background consumer so we control the exact queued effect state before drainEffects.
        await disposePersistenceConsumer(engine);
        writeFileSync(join(root, `${pSrc}.md`), '# Conflicting external commit\n', 'utf8');
        writeFileSync(join(root, `${pDer}.md`), md('Park Der', 'note', 'Park derived.'), 'utf8');
        await gitAsync(root, 'add', `${pSrc}.md`, `${pDer}.md`);
        await gitAsync(root, 'commit', '-m', 'external conflicting commit on pSrc and restored pDer');
        const pDerBlob = (await gitAsync(root, 'rev-parse', `HEAD:${pDer}.md`)).trim();
        rmSync(join(root, `${pSrc}.md`), { force: true });
        rmSync(join(root, `${pDer}.md`), { force: true });
        await engine.transaction(async tx => {
          await declarePersistenceProtocol(tx);
          await tx.executeRaw(
            `UPDATE persistence_effects
                SET state = 'queued',
                    error_code = NULL,
                    execution_token = NULL,
                    claim_owner = NULL,
                    claim_expires_at = NULL,
                    next_attempt_at = now(),
                    data = jsonb_set(
                      jsonb_set(data - 'deleted_targets_done' - 'settled' - 'parked' - 'retry_slugs', '{deleted_targets,0,head_pin}', '{"mode":"100644","head_blob_before":"1111111111111111111111111111111111111111"}'::jsonb, true),
                      '{deleted_targets,1,head_pin}', jsonb_build_object('mode', '100644', 'head_blob_before', $2::text), true
                    )
              WHERE request_id = $1::uuid AND kind = 'git'`,
            [pReq!.id, pDerBlob],
          );
        });
        await drainEffects(engine);
        expect(await gitTracked(root, `${pDer}.md`)).toBe(false);
        const [effAfterPark] = await engine.executeRaw<{ id: string; state: string; data: { deleted_targets_done?: string[]; parked?: Array<{ slug?: string; error_code?: string }> } }>(
          "SELECT id::text AS id, state, data FROM persistence_effects WHERE request_id = $1::uuid AND kind = 'git'",
          [pReq!.id],
        );
        expect(effAfterPark!.data.deleted_targets_done).toContain(pSrc);
        expect(effAfterPark!.data.deleted_targets_done).toContain(pDer);
        expect(effAfterPark!.data.parked, JSON.stringify(effAfterPark)).toBeDefined();
        expect(effAfterPark!.data.parked?.some(p => p.slug === pSrc && p.error_code === 'git_target_changed')).toBe(true);

        // Fix head_pin to actual HEAD blob and verify retryParkedEffects re-runs ONLY the parked deleted_target pSrc!
        const realHeadBlob = (await gitAsync(root, 'rev-parse', `HEAD:${pSrc}.md`)).trim();
        await engine.transaction(async tx => {
          await declarePersistenceProtocol(tx);
          await tx.executeRaw(
            `UPDATE persistence_effects
                SET data = jsonb_set(data, '{deleted_targets,0,head_pin,head_blob_before}', to_jsonb($2::text), true)
              WHERE id = $1::bigint`,
            [effAfterPark!.id, realHeadBlob],
          );
        });
        const retried = await retryParkedEffects(engine, 'default', String(pRes.request_id), false);
        expect(retried).not.toBeNull();
        await drainEffects(engine);
        expect(await gitTracked(root, `${pSrc}.md`)).toBe(false);
        } finally {
          await engine.setConfig('persistence.three_way_head_fence', 'false');
          resetWriteSwitches();
        }
      }, { setup: setupDurableGit, databaseUrl }), 300_000);

    test('non-durable Git checkout preserves deleted_targets for durability catch-up, absent shared claimant blocks Git removal, and deleted_targets respects receipt budget', () =>
      managedBrain(async ({ engine, ctx, root }) => {
        const { planGitDurabilityCatchUp, requeueGitDurabilityCatchUp } = await import('../src/core/persistence/git-durability-policy.ts');
        const { assertDerivedPurgeEffectsFit } = await import('../src/core/facts/derived-page-purge.ts');
        const { pathToFileURL } = await import('node:url');

        // 1. Receipt budget: assertDerivedPurgeEffectsFit rejects oversized deleted_targets even when rewrittenPages is empty.
        expect(() => assertDerivedPurgeEffectsFit({ terminal_reservation: 8192, authority: {} }, [], false, undefined, { status: 'purged' }, 12_000)).toThrow(/reserved receipt budget/i);

        // 2. Non-durable Git checkout (git_durability = disabled): multi-file deleted_targets effect completes as
        // durability_not_enabled without stamping deleted_targets_done, and durability catch-up requeues + commits both.
        const ndSrc = 'notes/nondurable-src-example';
        const ndDer = 'wiki/reflections/nondurable-der-example';
        await putManaged(ctx, ndSrc, md('NonDurable Src', 'note', 'Origin under disabled durability.'));
        await putManaged(ctx, ndDer, md('NonDurable Der', 'note', 'Derived under disabled durability.'));
        await drainEffects(engine);
        await recordDerivationInputs(engine, { table: 'pages', id: await pageIdOf(engine, ndDer), sourceId: 'default' }, [{ table: 'pages', id: await pageIdOf(engine, ndSrc) }]);

        // Disable git durability on the binding before purging.
        await disposePersistenceConsumer(engine);
        const [ndWt] = await engine.executeRaw<{ worktree_id: string; source_incarnation: string }>(
          "SELECT b.worktree_id::text, b.source_incarnation::text FROM persistence_source_bindings b WHERE b.source_id='default' LIMIT 1",
        );
        await engine.executeRaw("UPDATE persistence_host_bindings SET git_durability='disabled' WHERE worktree_id=$1::uuid", [ndWt!.worktree_id]);
        const ndSnap = await engine.readPageSnapshot(ndSrc, { sourceId: 'default' });
        await submitPageMutation(ctx, { operation: 'delete_page', params: { slug: ndSrc, source_id: 'default', purge: true, expected_revision: ndSnap!.revision, request_id: randomUUID() } });
        await drainEffects(engine);

        const [ndEffect] = await engine.executeRaw<{ id: string; outcome: Record<string, unknown> | null; data: Record<string, unknown> }>(
          "SELECT id::text, outcome, data FROM persistence_effects WHERE kind='git' AND data ? 'deleted_targets' ORDER BY id DESC LIMIT 1",
        );
        expect(ndEffect?.outcome?.reason).toBe('durability_not_enabled');
        expect(ndEffect?.data.deleted_targets_done).toBeUndefined();
        // Zero head_pins duplication on deleted_targets-only Git effect (p3/specialist-batched#3).
        expect(ndEffect?.data.head_pins).toBeUndefined();
        // Files remain tracked in Git HEAD while durability is disabled.
        expect(await gitTracked(root, `${ndSrc}.md`)).toBe(true);
        expect(await gitTracked(root, `${ndDer}.md`)).toBe(true);

        // planGitDurabilityCatchUp finds the multi-file deleted_targets effect and requeueGitDurabilityCatchUp re-arms it.
        const binding = { worktree_id: ndWt!.worktree_id, source_id: 'default', source_incarnation: ndWt!.source_incarnation };
        const planned = await planGitDurabilityCatchUp(engine, binding);
        expect(planned.map(e => e.id)).toContain(ndEffect!.id);
        await engine.executeRaw("UPDATE persistence_host_bindings SET git_durability='enabled' WHERE worktree_id=$1::uuid", [ndWt!.worktree_id]);
        const requeued = await engine.transaction(tx => requeueGitDurabilityCatchUp(tx, binding, [ndEffect!.id]));
        expect(requeued).toEqual([ndEffect!.id]);
        await drainEffects(engine);
        expect(await gitTracked(root, `${ndSrc}.md`)).toBe(false);
        expect(await gitTracked(root, `${ndDer}.md`)).toBe(false);

        // 3. Absent-on-disk committed derived page claimed via source_uri by another live page must NOT be Git-removed!
        const abSrc = 'notes/absent-claim-src-example';
        const abDer = 'wiki/reflections/absent-claim-der-example';
        const abClaim = 'notes/absent-claim-survivor-example';
        await putManaged(ctx, abSrc, md('Absent Claim Src', 'note', 'Origin for absent claimant check.'));
        await putManaged(ctx, abDer, md('Absent Claim Der', 'note', 'Derived page whose file is missing from worktree.'));
        await putManaged(ctx, abClaim, md('Absent Claim Survivor', 'note', 'Live claimant via source_uri.'));
        await drainEffects(engine);
        await recordDerivationInputs(engine, { table: 'pages', id: await pageIdOf(engine, abDer), sourceId: 'default' }, [{ table: 'pages', id: await pageIdOf(engine, abSrc) }]);
        const abDerFile = join(root, `${abDer}.md`);
        const abDerUri = pathToFileURL(abDerFile).href;
        await engine.transaction(async tx => {
          await tx.executeRaw("SELECT set_config('gbrain.write_sources', '[\"default\"]', true)");
          await tx.executeRaw("UPDATE pages SET source_path = NULL, source_uri = $1 WHERE source_id = 'default' AND slug = $2", [abDerUri, abClaim]);
        });
        // Remove abDer.md from working tree while still committed in Git HEAD.
        rmSync(abDerFile, { force: true });
        expect(existsSync(abDerFile)).toBe(false);
        expect(await gitTracked(root, `${abDer}.md`)).toBe(true);

        const abSnap = await engine.readPageSnapshot(abSrc, { sourceId: 'default' });
        await submitPageMutation(ctx, { operation: 'delete_page', params: { slug: abSrc, source_id: 'default', purge: true, expected_revision: abSnap!.revision, request_id: randomUUID() } });
        await drainEffects(engine);
        expect(await gitTracked(root, `${abSrc}.md`)).toBe(false);
        // abDer.md MUST remain tracked in Git HEAD because abClaim claims it via source_uri!
        expect(await gitTracked(root, `${abDer}.md`)).toBe(true);

        // Second retention pass after abDer ages past 72h: abDer becomes the primary target while abDer.md
        // is still absent on disk and claimed via source_uri by live abClaim — MUST still keep abDer.md in Git HEAD!
        await ageTombstone(engine, abDer, 100);
        const abRetRes = await purgeDeletedPagesCoordinated(engine, 72, { automatic: true });
        expect(abRetRes.slugs).toContain(abDer);
        await drainEffects(engine);
        expect(await gitTracked(root, `${abDer}.md`)).toBe(true);
        expect(await engine.executeRaw("SELECT 1 FROM pages WHERE source_id='default' AND slug=$1 AND deleted_at IS NULL", [abClaim])).toHaveLength(1);
      }, { setup: setupDurableGit, databaseUrl }), 300_000);

    test('managed purge with >= 1,000 own derivation_inputs rows still removes derived page from Git', () =>
      managedBrain(async ({ engine, root, ctx }) => {
        const srcSlug = 'notes/high-fact-src-13108';
        const derSlug = 'wiki/reflections/high-fact-der-13108';
        await putManaged(ctx, srcSlug, md('High Fact Source', 'note', 'Large transcript with over 1000 own facts.'));
        await putManaged(ctx, derSlug, md('High Fact Derived', 'reflection', 'Reflection derived from large transcript.'));
        await drainEffects(engine);

        const srcId = await pageIdOf(engine, srcSlug);
        const derId = await pageIdOf(engine, derSlug);
        await recordDerivationInputs(engine, { table: 'pages', id: derId, sourceId: 'default' }, [{ table: 'pages', id: srcId }]);

        // Insert 1,005 own facts on srcSlug and link each in derivation_inputs so 'facts' (< 'pages') exceeds the 1,000-row BFS cap unless excludeOwnOf is passed.
        await engine.transaction(async tx => {
          await tx.executeRaw("SELECT set_config('gbrain.write_sources', '[\"default\"]', true)");
          await tx.executeRaw(
            `WITH inserted AS (
               INSERT INTO facts (source_id, entity_slug, source_markdown_slug, fact, kind, visibility, notability, source)
               SELECT 'default', $1, $1, 'own fact #' || g::text, 'event', 'world', 'medium', 'extract'
               FROM generate_series(1, 1005) AS g
               RETURNING id
             )
             INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id)
             SELECT 'facts', inserted.id::text, 'pages', $2::text, 'default' FROM inserted`,
            [srcSlug, String(srcId)],
          );
        });

        const snap = await engine.readPageSnapshot(srcSlug, { sourceId: 'default' });
        const purged = await submitPageMutation(ctx, {
          operation: 'delete_page',
          params: { slug: srcSlug, source_id: 'default', purge: true, expected_revision: snap!.revision, request_id: randomUUID() },
        });
        expect(purged.status).toBe('purged');
        await drainEffects(engine);

        expect(await gitTracked(root, `${srcSlug}.md`)).toBe(false);
        expect(await gitTracked(root, `${derSlug}.md`)).toBe(false);
      }, { setup: setupDurableGit, databaseUrl }), 300_000);

    test('unimported newer Git HEAD revision on derived page is never removed (absent worktree, stale worktree, and post-prepare race)', () =>
      managedBrain(async ({ engine, root, ctx }) => {
        // 1. Absent worktree file + newer unimported Git HEAD commit (p8/outside-voice#4)
        const abSrc = 'notes/unimported-absent-src-13108';
        const abDer = 'wiki/reflections/unimported-absent-der-13108';
        await putManaged(ctx, abSrc, md('Unimported Absent Src', 'note', 'Origin for absent HEAD guard.'));
        await putManaged(ctx, abDer, md('Unimported Absent Der', 'reflection', 'Imported v1 body.'));
        await drainEffects(engine);
        await recordDerivationInputs(engine, { table: 'pages', id: await pageIdOf(engine, abDer), sourceId: 'default' }, [{ table: 'pages', id: await pageIdOf(engine, abSrc) }]);

        // Record last_commit = C1 (where v1 lived), then commit unimported v2 directly to Git HEAD and remove worktree copy.
        const c1 = (await gitAsync(root, 'rev-parse', 'HEAD')).trim();
        await engine.transaction(async tx => { await tx.executeRaw("SELECT set_config('gbrain.write_sources', '[\"default\"]', true)"); await tx.executeRaw("UPDATE sources SET last_commit=$1 WHERE id='default'", [c1]); });
        const abDerFile = join(root, `${abDer}.md`);
        const v2Content = md('Unimported Absent Der', 'reflection', 'Newer unimported v2 body in Git HEAD.');
        writeFileSync(abDerFile, v2Content);
        await gitAsync(root, 'add', `${abDer}.md`);
        await gitAsync(root, 'commit', '-m', 'unimported newer v2');
        rmSync(abDerFile, { force: true });
        expect(existsSync(abDerFile)).toBe(false);

        const abSnap = await engine.readPageSnapshot(abSrc, { sourceId: 'default' });
        const abPurged = await submitPageMutation(ctx, {
          operation: 'delete_page',
          params: { slug: abSrc, source_id: 'default', purge: true, expected_revision: abSnap!.revision, request_id: randomUUID() },
        });
        expect(abPurged.status).toBe('purged');
        await drainEffects(engine);
        expect(await gitTracked(root, `${abSrc}.md`)).toBe(false);
        expect(await gitTracked(root, `${abDer}.md`)).toBe(true);
        expect(await gitAsync(root, 'show', `HEAD:${abDer}.md`)).toContain('Newer unimported v2 body in Git HEAD.');

        // Second pass (72h retention purge): abDer becomes the primary target while worktree is absent and HEAD holds v2 -> MUST keep v2!
        await ageTombstone(engine, abDer, 100);
        const abRet = await purgeDeletedPagesCoordinated(engine, 72, { automatic: true });
        expect(abRet.slugs).toContain(abDer);
        await drainEffects(engine);
        expect(await gitTracked(root, `${abDer}.md`)).toBe(true);
        expect(await gitAsync(root, 'show', `HEAD:${abDer}.md`)).toContain('Newer unimported v2 body in Git HEAD.');

        // 2. Present stale worktree copy matching DB v1 while Git HEAD holds newer unimported v2 (even with three_way_head_fence OFF)
        const stSrc = 'notes/unimported-stale-src-13108';
        const stDer = 'wiki/reflections/unimported-stale-der-13108';
        await putManaged(ctx, stSrc, md('Unimported Stale Src', 'note', 'Origin for stale worktree HEAD guard.'));
        await putManaged(ctx, stDer, md('Unimported Stale Der', 'reflection', 'Stale v1 body.'));
        await drainEffects(engine);
        await recordDerivationInputs(engine, { table: 'pages', id: await pageIdOf(engine, stDer), sourceId: 'default' }, [{ table: 'pages', id: await pageIdOf(engine, stSrc) }]);

        const stDerFile = join(root, `${stDer}.md`);
        const stV1Bytes = readFileSync(stDerFile, 'utf8');
        writeFileSync(stDerFile, md('Unimported Stale Der', 'reflection', 'Newer unimported v2 on stale worktree test.'));
        await gitAsync(root, 'add', `${stDer}.md`);
        await gitAsync(root, 'commit', '-m', 'unimported newer v2 stale');
        // Restore stale v1 on disk so disk === DB while HEAD === v2.
        writeFileSync(stDerFile, stV1Bytes);

        const stSnap = await engine.readPageSnapshot(stSrc, { sourceId: 'default' });
        const stPurged = await submitPageMutation(ctx, {
          operation: 'delete_page',
          params: { slug: stSrc, source_id: 'default', purge: true, expected_revision: stSnap!.revision, request_id: randomUUID() },
        });
        expect(stPurged.status).toBe('purged');
        await drainEffects(engine);
        expect(await gitTracked(root, `${stSrc}.md`)).toBe(false);
        expect(await gitTracked(root, `${stDer}.md`)).toBe(true);
        expect(await gitAsync(root, 'show', `HEAD:${stDer}.md`)).toContain('Newer unimported v2 on stale worktree test.');

        // Second pass (72h retention purge): stDer becomes the primary target while worktree holds stale v1 and HEAD holds v2 -> MUST keep v2!
        await ageTombstone(engine, stDer, 100);
        const stRet = await purgeDeletedPagesCoordinated(engine, 72, { automatic: true });
        expect(stRet.slugs).toContain(stDer);
        await drainEffects(engine);
        expect(await gitTracked(root, `${stDer}.md`)).toBe(true);
        expect(await gitAsync(root, 'show', `HEAD:${stDer}.md`)).toContain('Newer unimported v2 on stale worktree test.');

        // 3. Positive control: absent worktree file whose HEAD blob matches DB v1 gets pinned and removed cleanly.
        const okSrc = 'notes/absent-matching-src-13108';
        const okDer = 'wiki/reflections/absent-matching-der-13108';
        await putManaged(ctx, okSrc, md('Absent Matching Src', 'note', 'Origin for matching absent HEAD pin.'));
        await putManaged(ctx, okDer, md('Absent Matching Der', 'reflection', 'Exact imported v1 body.'));
        await drainEffects(engine);
        await recordDerivationInputs(engine, { table: 'pages', id: await pageIdOf(engine, okDer), sourceId: 'default' }, [{ table: 'pages', id: await pageIdOf(engine, okSrc) }]);
        const okDerFile = join(root, `${okDer}.md`);
        rmSync(okDerFile, { force: true });

        const okSnap = await engine.readPageSnapshot(okSrc, { sourceId: 'default' });
        const okPurged = await submitPageMutation(ctx, {
          operation: 'delete_page',
          params: { slug: okSrc, source_id: 'default', purge: true, expected_revision: okSnap!.revision, request_id: randomUUID() },
        });
        expect(okPurged.status).toBe('purged');
        const [okEff] = await engine.executeRaw<{ data: { deleted_targets?: Array<{ slug?: string; head_pin?: { mode: string; head_blob_before: string } }> } }>(
          "SELECT data FROM persistence_effects WHERE kind='git' AND data ? 'deleted_targets' ORDER BY id DESC LIMIT 1",
        );
        const okTarget = okEff?.data.deleted_targets?.find(t => t.slug === okDer);
        expect(okTarget?.head_pin?.mode).toBe('100644');
        expect(okTarget?.head_pin?.head_blob_before).toMatch(/^[0-9a-f]{40,64}$/);
        await drainEffects(engine);
        expect(await gitTracked(root, `${okSrc}.md`)).toBe(false);
        expect(await gitTracked(root, `${okDer}.md`)).toBe(false);

        // 4. Post-commit race: absent worktree file matched DB v1 at prepare (so head_pin = v1), then unimported v2
        // lands in Git HEAD before the async Git effect drains -> head_pin mismatch blocks git rm and preserves v2!
        const rcSrc = 'notes/absent-race-src-13108';
        const rcDer = 'wiki/reflections/absent-race-der-13108';
        await putManaged(ctx, rcSrc, md('Absent Race Src', 'note', 'Origin for post-commit HEAD pin race.'));
        await putManaged(ctx, rcDer, md('Absent Race Der', 'reflection', 'Initial v1 before race.'));
        await drainEffects(engine);
        await recordDerivationInputs(engine, { table: 'pages', id: await pageIdOf(engine, rcDer), sourceId: 'default' }, [{ table: 'pages', id: await pageIdOf(engine, rcSrc) }]);
        const rcDerFile = join(root, `${rcDer}.md`);
        rmSync(rcDerFile, { force: true });

        const rcSnap = await engine.readPageSnapshot(rcSrc, { sourceId: 'default' });
        const rcPurged = await submitPageMutation(ctx, {
          operation: 'delete_page',
          params: { slug: rcSrc, source_id: 'default', purge: true, expected_revision: rcSnap!.revision, request_id: randomUUID() },
        });
        expect(rcPurged.status).toBe('purged');
        // Before draining Git effects, commit unimported v2 to HEAD and remove worktree copy again.
        writeFileSync(rcDerFile, md('Absent Race Der', 'reflection', 'Post-prepare unimported v2 in HEAD.'));
        await gitAsync(root, 'add', `${rcDer}.md`);
        await gitAsync(root, 'commit', '-m', 'post-prepare unimported v2');
        rmSync(rcDerFile, { force: true });

        await drainEffects(engine);
        expect(await gitTracked(root, `${rcSrc}.md`)).toBe(false);
        expect(await gitTracked(root, `${rcDer}.md`)).toBe(true);
        expect(await gitAsync(root, 'show', `HEAD:${rcDer}.md`)).toContain('Post-prepare unimported v2 in HEAD.');
      }, { setup: setupDurableGit, databaseUrl }), 300_000);

    test('version: 3 multi-file deleted_targets gates older workers, batches removals into one commit, survives transient push failure, and records outcome.commit', () =>
      managedBrain(async ({ engine, root, ctx }) => {
        // Place both source and derived files in the same directory to verify a failed push never causes false git_target_unsafe on retry.
        const src = 'notes/batch-src-13108';
        const der = 'notes/batch-der-13108';
        await putManaged(ctx, src, md('Batch Src', 'note', 'Origin for batched removal.'));
        await putManaged(ctx, der, md('Batch Der', 'reflection', 'Derived in same directory.'));
        await drainEffects(engine);
        await recordDerivationInputs(engine, { table: 'pages', id: await pageIdOf(engine, der), sourceId: 'default' }, [{ table: 'pages', id: await pageIdOf(engine, src) }]);

        const { mkdtempSync: mkdtemp } = await import('node:fs');
        const { tmpdir: osTmp } = await import('node:os');
        const bareRemote = mkdtemp(join(osTmp(), 'gbrain-bare-13108-'));
        await gitAsync(bareRemote, 'init', '--bare');
        const branch = (await gitAsync(root, 'rev-parse', '--abbrev-ref', 'HEAD')).trim();
        await gitAsync(root, 'remote', 'add', 'origin', bareRemote);
        await gitAsync(root, 'push', '-u', 'origin', branch);
        const headBefore = (await gitAsync(root, 'rev-parse', 'HEAD')).trim();
        const originUrl = bareRemote;

        const snap = await engine.readPageSnapshot(src, { sourceId: 'default' });
        const purged = await submitPageMutation(ctx, {
          operation: 'delete_page',
          params: { slug: src, source_id: 'default', purge: true, expected_revision: snap!.revision, request_id: randomUUID() },
        });
        expect(purged.status).toBe('purged');

        // Verify queued Git effect uses version: 3 so an older origin/master worker (which requires version === 2)
        // rejects it with withdrawal_provenance instead of silently completing an empty v2 walk.
        const [queued] = await engine.executeRaw<{ id: string; request_id: string; kind: 'git'; revision: string | null; source_id: string; source_incarnation: string; worktree_id: string | null; data: Record<string, unknown> }>(
          "SELECT id::text, request_id::text, kind, revision, source_id, source_incarnation::text, worktree_id::text, data FROM persistence_effects WHERE kind='git' AND data ? 'deleted_targets' ORDER BY id DESC LIMIT 1",
        );
        expect(queued?.data.version).toBe(3);
        expect(queued?.data.relative_path).toBeUndefined();
        expect(targetedWithdrawalEffect(queued as never)).toBe(true);
        // Malformed version: 3 without deleted_targets must still throw withdrawal_provenance.
        expect(() => targetedWithdrawalEffect({ ...queued, data: { version: 3, targets: [] } } as never)).toThrow(/withdrawal target manifest is invalid/i);
        // Simulate older origin/master worker check (effect.data.version !== 2) -> refuses rather than silently completing.
        expect(queued!.data.version !== 2).toBe(true);

        // Break origin remote so first drain commits locally in ONE commit and fails push transiently.
        await disposePersistenceConsumer(engine);
        await gitAsync(root, 'remote', 'set-url', 'origin', join(root, 'nonexistent-remote-13108.git'));
        await runPersistenceEffects(engine, { engine: engine.kind, embedding_disabled: true }, { hostId: localHostId(), limit: 10 });
        const [dbg] = await engine.executeRaw<{ state: string; error_code: string | null; data: unknown }>('SELECT state, error_code, data FROM persistence_effects WHERE id=$1::bigint', [queued!.id]);
        if (dbg?.state === 'queued' && !dbg.error_code) {
          await runPersistenceEffects(engine, { engine: engine.kind, embedding_disabled: true }, { hostId: localHostId(), limit: 20 });
        }

        // Both files must already be removed in ONE single local Git commit, with NO parked targets and NO git_target_unsafe.
        const revCount = Number((await gitAsync(root, 'rev-list', '--count', `${headBefore}..HEAD`)).trim());
        expect(revCount).toBe(1);
        expect(await gitTracked(root, `${src}.md`)).toBe(false);
        expect(await gitTracked(root, `${der}.md`)).toBe(false);
        const [afterFail] = await engine.executeRaw<{ state: string; data: { deleted_targets_done?: string[]; deleted_targets_commit?: string; parked?: unknown[] }; error_code: string | null }>(
          'SELECT state, data, error_code FROM persistence_effects WHERE id=$1::bigint',
          [queued!.id],
        );
        expect(afterFail?.state).not.toBe('committed');
        expect(afterFail?.data.parked).toBeUndefined();
        expect(afterFail?.error_code ?? '').not.toContain('git_target_unsafe');
        expect(afterFail?.data.deleted_targets_done?.length).toBe(2);
        const expectedCommit = (await gitAsync(root, 'rev-parse', 'HEAD')).trim();
        expect(afterFail?.data.deleted_targets_commit).toBe(expectedCommit);

        // Restore origin remote, make effect immediately due, and drain -> pushes once cleanly and records outcome.commit.
        await gitAsync(root, 'remote', 'set-url', 'origin', originUrl);
        await engine.transaction(async tx => {
          await declarePersistenceProtocol(tx);
          await tx.executeRaw('UPDATE persistence_effects SET next_attempt_at = now() - interval \'1 second\' WHERE id=$1::bigint', [queued!.id]);
        });
        await drainEffects(engine);
        const [afterOk] = await engine.executeRaw<{ state: string; outcome: { commit?: string; push?: string } | null }>(
          'SELECT state, outcome FROM persistence_effects WHERE id=$1::bigint',
          [queued!.id],
        );
        expect(afterOk?.state).toBe('committed');
        expect(afterOk?.outcome?.commit).toBe(expectedCommit);
        expect(Number((await gitAsync(root, 'rev-list', '--count', `${headBefore}..HEAD`)).trim())).toBe(1);
        rmSync(bareRemote, { recursive: true, force: true });
      }, { setup: setupDurableGit, databaseUrl }), 300_000);

    test('unmanaged brain afterCommit unlinks clean cascade-hidden derived files while preserving local edits, live claimants, and read-only mirrors', async () => {
      const { mkdtempSync } = await import('node:fs');
      const { tmpdir } = await import('node:os');
      const { isolatedSharedSkillsEngine } = await import('./helpers/shared-skills-engine.ts');
      const { deletePagePurgeHooks } = await import('../src/core/persistence/page-purge.ts');
      const root = mkdtempSync(join(tmpdir(), 'gbrain-unmanaged-13108-'));
      const { engine, close: cleanup } = await isolatedSharedSkillsEngine(databaseUrl);
      try {
        await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [root]);
        mkdirSync(join(root, 'notes'), { recursive: true });
        mkdirSync(join(root, 'wiki/reflections'), { recursive: true });

        const { importFromContent } = await import('../src/core/import-file.ts');
        const putClassic = async (slug: string, content: string) => {
          const rel = `${slug}.md`;
          writeFileSync(join(root, rel), content);
          await importFromContent(engine, slug, content, { noEmbed: true, sourceId: 'default', sourcePath: rel });
          return await pageIdOf(engine, slug);
        };

        const srcId = await putClassic('notes/unm-src', md('Unm Src', 'note', 'Unmanaged source.'));
        const cleanBody = md('Unm Clean', 'reflection', 'Clean derived body.');
        const cleanId = await putClassic('wiki/reflections/unm-clean', cleanBody);
        const editedBody = md('Unm Edited', 'reflection', 'Initial derived body.');
        const editedId = await putClassic('wiki/reflections/unm-edited', editedBody);
        const claimedBody = md('Unm Claimed', 'reflection', 'Shared derived body.');
        const claimedId = await putClassic('wiki/reflections/unm-claimed', claimedBody);
        const roBody = md('Unm Readonly', 'reflection', 'Readonly mirror body.');
        const roId = await putClassic('wiki/reflections/unm-ro', roBody);
        durableGitRepo(root, ['.']);
        const syncedHead = (await gitAsync(root, 'rev-parse', 'HEAD')).trim();
        await engine.executeRaw("UPDATE sources SET last_commit = $1 WHERE id = 'default'", [syncedHead]);
        // Soft-delete the derived pages as cascade-hidden tombstones, then add a live claimant for unm-claimed.md and edit unm-edited.md on disk
        for (const slug of ['wiki/reflections/unm-clean', 'wiki/reflections/unm-edited', 'wiki/reflections/unm-claimed', 'wiki/reflections/unm-ro']) {
          await engine.softDeletePage(slug, { sourceId: 'default' });
        }
        await importFromContent(engine, 'notes/unm-live-claimant', claimedBody, {
          noEmbed: true, sourceId: 'default', sourcePath: 'wiki/reflections/unm-claimed.md',
        });
        writeFileSync(join(root, 'wiki/reflections/unm-edited.md'), md('Unm Edited', 'reflection', 'User edited locally!'));

        const mkHidden = (id: number, slug: string) => ({
          id,
          slug,
          writeTarget: { ok: true as const, scanRoot: root, writeRoot: root, filePath: join(root, `${slug}.md`) },
        });
        const baseRow = {
          id: randomUUID(),
          source_id: 'default',
          slug: 'notes/unm-src',
          worktree_id: null,
          authority: { version: 1, remote: false, principal: { kind: 'local_cli', id: 'local' }, sourceId: 'default', sourceIncarnation: randomUUID() },
        } as never;

        // 1. Read-only mirror keeps ALL files untouched.
        await engine.executeRaw("UPDATE sources SET config = COALESCE(config, '{}'::jsonb) || '{\"mirror_read_only\": true}'::jsonb WHERE id = 'default'");
        const roHooks = deletePagePurgeHooks(engine, baseRow, {
          retention: false,
          derivedSlugs: ['wiki/reflections/unm-ro'],
          hiddenDerivedPages: [mkHidden(roId, 'wiki/reflections/unm-ro')],
          committedHiddenDerivedIds: new Set([roId]),
        } as never);
        await roHooks.afterCommit!();
        expect(existsSync(join(root, 'wiki/reflections/unm-ro.md'))).toBe(true);

        // 2. Writable unmanaged mirror unlinks clean file, preserves locally edited file and live-claimed file.
        await engine.executeRaw("UPDATE sources SET config = COALESCE(config, '{}'::jsonb) || '{\"mirror_read_only\": false}'::jsonb WHERE id = 'default'");
        const rwHooks = deletePagePurgeHooks(engine, baseRow, {
          retention: false,
          derivedSlugs: ['wiki/reflections/unm-clean', 'wiki/reflections/unm-edited', 'wiki/reflections/unm-claimed'],
          hiddenDerivedPages: [
            mkHidden(cleanId, 'wiki/reflections/unm-clean'),
            mkHidden(editedId, 'wiki/reflections/unm-edited'),
            mkHidden(claimedId, 'wiki/reflections/unm-claimed'),
          ],
          committedHiddenDerivedIds: new Set([cleanId, editedId, claimedId]),
        } as never);
        await rwHooks.afterCommit!();
        expect(existsSync(join(root, 'wiki/reflections/unm-clean.md'))).toBe(false);
        expect(existsSync(join(root, 'wiki/reflections/unm-edited.md'))).toBe(true);
        expect(readFileSync(join(root, 'wiki/reflections/unm-edited.md'), 'utf8')).toContain('User edited locally!');
        expect(existsSync(join(root, 'wiki/reflections/unm-claimed.md'))).toBe(true);
        expect(srcId).toBeGreaterThan(0);
      } finally {
        await cleanup();
        rmSync(root, { recursive: true, force: true });
      }
    }, 120_000);

    test('Pass 2 retention keeps unimported HEAD v2 when source_path is NULL (URI-only) and never re-deletes after second-writer reason overwrite or missing last_commit', () =>
      managedBrain(async ({ engine, root, ctx }) => {
        // Case A: URI-only derived page (source_path=NULL, file:// source_uri) with unimported HEAD v2 -> Pass 2 keeps v2!
        const srcA = 'notes/uri-src-a-13108';
        const derD = 'wiki/reflections/uri-der-d-13108';
        await putManaged(ctx, srcA, md('URI Src A', 'note', 'Secret A.'));
        await putManaged(ctx, derD, md('URI Der D', 'reflection', 'Derived v1.'));
        await drainEffects(engine);
        const aId = await pageIdOf(engine, srcA);
        const dId = await pageIdOf(engine, derD);
        await recordDerivationInputs(engine, { table: 'pages', id: dId, sourceId: 'default' }, [{ table: 'pages', id: aId }]);
        const dUri = `file://${join(root, `${derD}.md`)}`;
        await engine.transaction(async tx => {
          await tx.executeRaw(`SELECT set_config('gbrain.write_sources', '["default"]', true)`);
          await tx.executeRaw('UPDATE pages SET source_path = NULL, source_uri = $1 WHERE id = $2', [dUri, dId]);
        });
        const v1Bytes = readFileSync(join(root, `${derD}.md`), 'utf8');
        writeFileSync(join(root, `${derD}.md`), md('URI Der D', 'reflection', 'Unimported v2 content!'));
        await gitAsync(root, 'add', `${derD}.md`);
        await gitAsync(root, 'commit', '-m', 'unimported v2 on URI-only derived page');
        writeFileSync(join(root, `${derD}.md`), v1Bytes);
        const snapA = await engine.readPageSnapshot(srcA, { sourceId: 'default' });
        await submitPageMutation(ctx, { operation: 'delete_page', params: { slug: srcA, source_id: 'default', purge: true, request_id: randomUUID(), expected_revision: snapA!.revision } });
        await drainEffects(engine);
        expect(await gitTracked(root, `${derD}.md`)).toBe(true);
        await ageTombstone(engine, derD, 100);
        await purgeDeletedPagesCoordinated(engine, 72, { automatic: true });
        await drainEffects(engine);
        expect(await gitTracked(root, `${derD}.md`)).toBe(true);
        expect(await gitAsync(root, 'show', `HEAD:${derD}.md`)).toContain('Unimported v2 content!');

        // Case B: After Pass 1 removed D2, clear last_commit AND overwrite needs_rederive.reason (simulating older worker removing :file_removed),
        // recommit D2's exact original bytes, and run 72h retention purge -> recreated D2 MUST survive!
        const srcB = 'notes/overwrite-src-b-13108';
        const derD2 = 'wiki/reflections/overwrite-der-d2-13108';
        const d2Body = md('Overwrite Der D2', 'reflection', 'Original D2 bytes.');
        await putManaged(ctx, srcB, md('Overwrite Src B', 'note', 'Secret B.'));
        await putManaged(ctx, derD2, d2Body);
        await drainEffects(engine);
        const bId = await pageIdOf(engine, srcB);
        const d2Id = await pageIdOf(engine, derD2);
        await recordDerivationInputs(engine, { table: 'pages', id: d2Id, sourceId: 'default' }, [{ table: 'pages', id: bId }]);
        const snapB = await engine.readPageSnapshot(srcB, { sourceId: 'default' });
        await submitPageMutation(ctx, { operation: 'delete_page', params: { slug: srcB, source_id: 'default', purge: true, request_id: randomUUID(), expected_revision: snapB!.revision } });
        await drainEffects(engine);
        expect(await gitTracked(root, `${derD2}.md`)).toBe(false);
        writeFileSync(join(root, `${derD2}.md`), d2Body);
        await gitAsync(root, 'add', `${derD2}.md`);
        await gitAsync(root, 'commit', '-m', 'recreate D2 with same bytes');
        await engine.transaction(async tx => {
          await tx.executeRaw(`SELECT set_config('gbrain.write_sources', '["default"]', true)`);
          await tx.executeRaw(`UPDATE sources SET last_commit = NULL WHERE id = 'default'`);
          await tx.executeRaw(`UPDATE needs_rederive SET reason = 'page purge' WHERE derived_table = 'pages' AND derived_id = $1`, [String(d2Id)]);
        });
        await ageTombstone(engine, derD2, 100);
        await purgeDeletedPagesCoordinated(engine, 72, { automatic: true });
        await drainEffects(engine);
        expect(await gitTracked(root, `${derD2}.md`)).toBe(true);
      }, { setup: setupDurableGit, databaseUrl }), 300_000);

    test('parked root push failure on deleted_targets retries push only without re-deleting externally recommitted source page A', () =>
      managedBrain(async ({ engine, root, ctx }) => {
        const srcA = 'notes/park-push-src-a-13108';
        const derD = 'wiki/reflections/park-push-der-d-13108';
        await putManaged(ctx, srcA, md('Park Push A', 'note', 'Secret A.'));
        await putManaged(ctx, derD, md('Park Push D', 'reflection', 'Derived D.'));
        await drainEffects(engine);
        const aId = await pageIdOf(engine, srcA);
        const dId = await pageIdOf(engine, derD);
        await recordDerivationInputs(engine, { table: 'pages', id: dId, sourceId: 'default' }, [{ table: 'pages', id: aId }]);
        const { mkdtempSync: mkdtemp } = await import('node:fs');
        const { tmpdir: osTmp } = await import('node:os');
        const origRemote = mkdtemp(join(osTmp(), 'gbrain-bare-park-13108-'));
        await gitAsync(origRemote, 'init', '--bare');
        const branch = (await gitAsync(root, 'rev-parse', '--abbrev-ref', 'HEAD')).trim();
        await gitAsync(root, 'remote', 'add', 'origin', origRemote);
        await gitAsync(root, 'push', '-u', 'origin', branch);
        await disposePersistenceConsumer(engine);
        await gitAsync(root, 'remote', 'set-url', 'origin', `${origRemote}.broken`);
        const snapA = await engine.readPageSnapshot(srcA, { sourceId: 'default' });
        const res = await submitPageMutation(ctx, { operation: 'delete_page', params: { slug: srcA, source_id: 'default', purge: true, request_id: randomUUID(), expected_revision: snapA!.revision } }) as { request_id: string };
        await disposePersistenceConsumer(engine);
        for (let i = 0; i < 6; i++) {
          await engine.transaction(async tx => {
            await declarePersistenceProtocol(tx);
            await tx.executeRaw(`UPDATE persistence_effects SET next_attempt_at = now() - interval '1 minute' WHERE state = 'queued'`);
          });
          await runPersistenceEffects(engine, { engine: engine.kind, embedding_disabled: true }, { hostId: localHostId(), limit: 10 });
        }
        const [parkedEff] = await engine.executeRaw<{ state: string; data: { parked?: Array<{ slug?: string; error_code: string }>; deleted_targets_done?: string[] } }>(
          `SELECT state, data FROM persistence_effects WHERE kind = 'git' ORDER BY id DESC LIMIT 1`,
        );
        expect(parkedEff?.state).toBe('failed');
        expect(parkedEff?.data.deleted_targets_done).toContain(srcA);
        expect(parkedEff?.data.deleted_targets_done).toContain(derD);
        expect((parkedEff?.data.parked ?? []).every(p => p.slug === undefined)).toBe(true);

        await gitAsync(root, 'remote', 'set-url', 'origin', origRemote);
        writeFileSync(join(root, `${srcA}.md`), md('Park Push A', 'note', 'Externally recommitted A v2!'));
        await gitAsync(root, 'add', `${srcA}.md`);
        await gitAsync(root, 'commit', '-m', 'external recommit A v2');
        rmSync(join(root, `${srcA}.md`));
        await retryParkedEffects(engine, 'default', String(res.request_id), false);
        await drainEffects(engine);
        expect(await gitTracked(root, `${srcA}.md`)).toBe(true);
        expect(await gitAsync(root, 'show', `HEAD:${srcA}.md`)).toContain('Externally recommitted A v2!');
        rmSync(origRemote, { recursive: true, force: true });
      }, { setup: setupDurableGit, databaseUrl }), 300_000);

    test('mode mismatch (chmod +x) on derived file skips companion cleanly without blocking purge of A, and nested worktree preflight counts checkout-relative paths', () =>
      managedBrain(async ({ engine, root, ctx }) => {
        const { chmodSync } = await import('node:fs');
        const srcA = 'notes/chmod-src-a-13108';
        const derD = 'wiki/reflections/chmod-der-d-13108';
        await putManaged(ctx, srcA, md('Chmod A', 'note', 'Secret A.'));
        await putManaged(ctx, derD, md('Chmod D', 'reflection', 'Derived D.'));
        await drainEffects(engine);
        const aId = await pageIdOf(engine, srcA);
        const dId = await pageIdOf(engine, derD);
        await recordDerivationInputs(engine, { table: 'pages', id: dId, sourceId: 'default' }, [{ table: 'pages', id: aId }]);
        chmodSync(join(root, `${derD}.md`), 0o755);
        const snapA = await engine.readPageSnapshot(srcA, { sourceId: 'default' });
        const res = await submitPageMutation(ctx, { operation: 'delete_page', params: { slug: srcA, source_id: 'default', purge: true, request_id: randomUUID(), expected_revision: snapA!.revision } }) as { status: string };
        expect(res.status).toBe('purged');
        await drainEffects(engine);
        expect(await gitTracked(root, `${srcA}.md`)).toBe(false);
        expect(await gitTracked(root, `${derD}.md`)).toBe(true);

        const { prepareDerivedPurgeCompanions } = await import('../src/core/persistence/derived-page-purge-companions.ts');
        const [wt] = await engine.executeRaw<{ id: string }>(`SELECT id FROM persistence_worktrees LIMIT 1`);
        const deepPrefix = 'a'.repeat(180) + '/' + 'b'.repeat(180) + '/' + 'c'.repeat(180);
        const deepRoot = join(root, deepPrefix);
        mkdirSync(join(deepRoot, 'wiki/reflections'), { recursive: true });
        const deepSlugs: Array<{ id: number; slug: string }> = [];
        for (let i = 0; i < 12; i++) {
          const sl = `wiki/reflections/deep-${i}`;
          const body = md(`Deep ${i}`, 'reflection', `Body ${i}.`);
          await putManaged(ctx, sl, body);
          writeFileSync(join(deepRoot, `${sl}.md`), readFileSync(join(root, `${sl}.md`), 'utf8'));
          deepSlugs.push({ id: await pageIdOf(engine, sl), slug: sl });
        }
        await drainEffects(engine);
        await gitAsync(root, 'add', '.');
        await gitAsync(root, 'commit', '-m', 'add nested deep derived files');
        const deepHead = (await gitAsync(root, 'rev-parse', 'HEAD')).trim();
        await engine.transaction(async tx => {
          await declarePersistenceProtocol(tx);
          await tx.executeRaw("SELECT set_config('gbrain.write_sources', '[\"default\"]', true)");
          await tx.executeRaw("UPDATE sources SET last_commit = $1 WHERE id = 'default'", [deepHead]);
        });
        const prepOpts = (onBudgetBytes?: (b: number) => void) => ({
          onBudgetBytes,
          prepareTarget: async (_dRow: unknown, dSnap: { page: { slug: string } }) => ({
            file: { root: deepRoot, path: join(deepRoot, `${dSnap.page.slug}.md`), expectedBeforeHash: 'h', content: null },
            excludedPath: null, shared: null, verifyAbsentOverlong: null,
          }),
        });
        let overflowErr: unknown;
        try {
          await prepareDerivedPurgeCompanions(
            engine,
            { id: randomUUID(), source_id: 'default', slug: 'notes/deep-origin', worktree_id: wt!.id, source_incarnation: randomUUID(), terminal_reservation: 16 * 1024 } as never,
            999999,
            deepSlugs,
            undefined,
            localHostId(),
            prepOpts(),
          );
        } catch (err) {
          overflowErr = err;
        }
        expect((overflowErr as { code?: string } | undefined)?.code).toBe('withdrawal_capacity');

        let budgeted = 0;
        const comps = await prepareDerivedPurgeCompanions(
          engine,
          { id: randomUUID(), source_id: 'default', slug: 'notes/deep-origin', worktree_id: wt!.id, source_incarnation: randomUUID(), terminal_reservation: 16 * 1024 } as never,
          999999,
          deepSlugs.slice(0, 3),
          undefined,
          localHostId(),
          prepOpts(b => { budgeted = b; }),
        );
        expect(comps.length).toBe(3);
        expect(budgeted).toBeGreaterThan(3 * deepPrefix.length);
        expect(budgeted).toBeLessThanOrEqual(4096);
      }, { setup: setupDurableGit, databaseUrl }), 300_000);

    test('unmanaged afterCommit hook preserves unimported Git HEAD v2 and staged-only v2 when checkout is a Git repo', async () => {
      const { mkdtempSync } = await import('node:fs');
      const { tmpdir } = await import('node:os');
      const { isolatedSharedSkillsEngine } = await import('./helpers/shared-skills-engine.ts');
      const { deletePagePurgeHooks } = await import('../src/core/persistence/page-purge.ts');
      const { importFromContent } = await import('../src/core/import-file.ts');
      const root = mkdtempSync(join(tmpdir(), 'gbrain-unm-git-13108-'));
      const { engine, close: cleanup } = await isolatedSharedSkillsEngine(databaseUrl);
      try {
        const subDir = join(root, 'notes-sub');
        mkdirSync(join(subDir, 'wiki/reflections'), { recursive: true });
        await engine.executeRaw(`UPDATE sources SET local_path = $1 WHERE id = 'default'`, [subDir]);
        const v1 = md('Unm Git', 'reflection', 'Version 1.');
        const v2 = md('Unm Git', 'reflection', 'Unimported Version 2.');
        const slHead = 'wiki/reflections/unm-git-head';
        const slStaged = 'wiki/reflections/unm-git-staged';
        writeFileSync(join(subDir, `${slHead}.md`), v1);
        writeFileSync(join(subDir, `${slStaged}.md`), v1);
        durableGitRepo(root, ['.']);
        await importFromContent(engine, slHead, v1, { noEmbed: true, sourceId: 'default', sourcePath: `${slHead}.md` });
        await importFromContent(engine, slStaged, v1, { noEmbed: true, sourceId: 'default', sourcePath: `${slStaged}.md` });
        const hId = await pageIdOf(engine, slHead);
        const sId = await pageIdOf(engine, slStaged);
        writeFileSync(join(subDir, `${slHead}.md`), v2);
        await gitAsync(root, 'add', `notes-sub/${slHead}.md`);
        await gitAsync(root, 'commit', '-m', 'unimported head v2');
        writeFileSync(join(subDir, `${slHead}.md`), v1);
        writeFileSync(join(subDir, `${slStaged}.md`), v2);
        await gitAsync(root, 'add', `notes-sub/${slStaged}.md`);
        writeFileSync(join(subDir, `${slStaged}.md`), v1);
        await engine.softDeletePage(slHead, { sourceId: 'default' });
        await engine.softDeletePage(slStaged, { sourceId: 'default' });
        const hooks = deletePagePurgeHooks(engine, {
          id: randomUUID(), source_id: 'default', slug: 'notes/unm-git-src', worktree_id: null,
          authority: { version: 1, remote: false, principal: { kind: 'local_cli', id: 'local' }, sourceId: 'default', sourceIncarnation: randomUUID() },
        } as never, {
          retention: false,
          derivedSlugs: [slHead, slStaged],
          hiddenDerivedPages: [
            { id: hId, slug: slHead, writeTarget: { ok: true as const, scanRoot: subDir, writeRoot: root, filePath: join(subDir, `${slHead}.md`) } },
            { id: sId, slug: slStaged, writeTarget: { ok: true as const, scanRoot: subDir, writeRoot: root, filePath: join(subDir, `${slStaged}.md`) } },
          ],
          committedHiddenDerivedIds: new Set([hId, sId]),
        } as never);
        await hooks.afterCommit!();
        expect(existsSync(join(subDir, `${slHead}.md`))).toBe(true);
        expect(existsSync(join(subDir, `${slStaged}.md`))).toBe(true);
        expect(await gitAsync(root, 'show', `HEAD:notes-sub/${slHead}.md`)).toContain('Unimported Version 2.');
      } finally {
        await cleanup();
        rmSync(root, { recursive: true, force: true });
      }
    }, 120_000);

    test('unborn-branch absent pin, lock-held beforeUnlink race, fact-purge retention parity, invalid v4 manifest parking, core.fileMode=false, and symlink local_path', async () => {
      const { mkdtempSync, symlinkSync, chmodSync } = await import('node:fs');
      const { tmpdir } = await import('node:os');
      const { isolatedSharedSkillsEngine } = await import('./helpers/shared-skills-engine.ts');
      const { deletePageThrough } = await import('../src/core/write-through.ts');
      const { verifyDerivedHeadPinForRemoval } = await import('../src/core/persistence/derived-page-purge-companions.ts');
      const { commitGitTargets } = await import('../src/core/persistence/effect-git.ts');
      const { importFromContent } = await import('../src/core/import-file.ts');
      const root = mkdtempSync(join(tmpdir(), 'gbrain-micro-13108-'));
      const { engine, close: cleanup } = await isolatedSharedSkillsEngine(databaseUrl);
      try {
        // 1. Untracked files on unborn and existing branches are REFUSED (never unlink uncommitted files)
        const unbornDir = join(root, 'unborn-repo');
        mkdirSync(join(unbornDir, 'notes'), { recursive: true });
        await gitAsync(unbornDir, 'init', '-b', 'main');
        await gitAsync(unbornDir, 'config', 'user.email', 'test@example.com');
        await gitAsync(unbornDir, 'config', 'user.name', 'Test');
        const dPath = join(unbornDir, 'notes/derived.md');
        const v1 = md('Derived', 'reflection', 'Unborn v1.');
        writeFileSync(dPath, v1);
        await importFromContent(engine, 'notes/derived', v1, { noEmbed: true, sourceId: 'default', sourcePath: 'notes/derived.md' });
        const dSnap = (await engine.readPageSnapshot('notes/derived', { sourceId: 'default' }))!;
        const unbornCheck = await verifyDerivedHeadPinForRemoval(
          engine, dSnap,
          { root: unbornDir, path: dPath, expectedBeforeHash: 'present', content: null },
          'notes/derived.md', 'source-root',
        );
        expect(unbornCheck.allow).toBe(false);
        writeFileSync(join(unbornDir, 'README.md'), 'init\n');
        await gitAsync(unbornDir, 'add', 'README.md');
        await gitAsync(unbornDir, 'commit', '-m', 'init');
        const untrackedExisting = await verifyDerivedHeadPinForRemoval(
          engine, dSnap,
          { root: unbornDir, path: dPath, expectedBeforeHash: 'present', content: null },
          'notes/derived.md', 'source-root',
        );
        expect(untrackedExisting.allow).toBe(false);

        // 2. deletePageThrough beforeUnlink runs inside lock & rechecks expectedFileBytes synchronously AFTER await
        const linkTarget = join(root, 'real-repo');
        const linkPath = join(root, 'sym-repo');
        mkdirSync(join(linkTarget, 'notes'), { recursive: true });
        symlinkSync(linkTarget, linkPath);
        const fPath = join(linkTarget, 'notes/race.md');
        writeFileSync(fPath, v1);
        durableGitRepo(linkTarget, ['.']);
        const raceRes = await deletePageThrough(engine, 'notes/race', {
          sourceId: 'default',
          target: { ok: true, scanRoot: linkPath, writeRoot: linkTarget, filePath: join(linkPath, 'notes/race.md'), sourcePathToBind: 'notes/race.md' },
          expectedFileBytes: v1,
          beforeUnlink: async () => false,
        });
        expect(raceRes.removed).toBe(false);
        expect(raceRes.skipped).toBe('file_changed');
        expect(existsSync(fPath)).toBe(true);
        const editedDuringAwait = v1 + '\nUncommitted edit saved during beforeUnlink.\n';
        const raceEditRes = await deletePageThrough(engine, 'notes/race', {
          sourceId: 'default',
          target: { ok: true, scanRoot: linkPath, writeRoot: linkTarget, filePath: join(linkPath, 'notes/race.md'), sourcePathToBind: 'notes/race.md' },
          expectedFileBytes: v1,
          beforeUnlink: async () => {
            writeFileSync(fPath, editedDuringAwait);
            return true;
          },
        });
        expect(raceEditRes.removed).toBe(false);
        expect(raceEditRes.skipped).toBe('file_changed');
        expect(readFileSync(fPath, 'utf8')).toBe(editedDuringAwait);
        writeFileSync(fPath, v1);

        // 2b. Unstaged YAML comment on tracked inline file (same parsed fields, different bytes) MUST be refused
        await importFromContent(engine, 'notes/race', v1, { noEmbed: true, sourceId: 'default', sourcePath: 'notes/race.md' });
        const raceSnapForYaml = (await engine.readPageSnapshot('notes/race', { sourceId: 'default' }))!;
        const withYamlComment = v1.replace('---\ntype:', '---\n# local user YAML comment\ntype:');
        expect(withYamlComment).not.toBe(v1);
        writeFileSync(fPath, withYamlComment);
        const yamlCommentCheck = await verifyDerivedHeadPinForRemoval(
          engine, raceSnapForYaml,
          { root: linkTarget, path: fPath, expectedBeforeHash: 'present', content: null },
          'notes/race.md', 'source-root',
        );
        expect(yamlCommentCheck.allow).toBe(false);
        writeFileSync(fPath, v1);

        // 3. Opus N3: core.fileMode=false allows chmod-changed file matching synced HEAD bytes
        await gitAsync(linkTarget, 'config', 'core.fileMode', 'false');
        chmodSync(fPath, 0o777);
        await importFromContent(engine, 'notes/race', v1, { noEmbed: true, sourceId: 'default', sourcePath: 'notes/race.md' });
        const raceSnap = (await engine.readPageSnapshot('notes/race', { sourceId: 'default' }))!;
        const syncedLinkHead = (await gitAsync(linkTarget, 'rev-parse', 'HEAD')).trim();
        await engine.executeRaw("UPDATE sources SET last_commit = $1 WHERE id = 'default'", [syncedLinkHead]);
        const fmCheck = await verifyDerivedHeadPinForRemoval(
          engine, raceSnap,
          { root: linkTarget, path: fPath, expectedBeforeHash: 'present', content: null },
          'notes/race.md', 'source-root',
        );
        expect(fmCheck.allow).toBe(true);

        // 4. Opus N1: fact-purge hidden row (reason = 'purge:tok') is NOT classified as page-purge cascade
        const { checkCascadeRetentionHeadPin } = await import('../src/core/persistence/derived-page-purge-companions.ts');
        await engine.softDeletePage('notes/race', { sourceId: 'default' });
        const [delRow] = await engine.executeRaw<{ id: number; deleted_at: string }>(
          `SELECT id, deleted_at FROM pages WHERE source_id='default' AND slug='notes/race'`,
        );
        await engine.executeRaw(
          `INSERT INTO needs_rederive (derived_table, derived_id, reason, marked_at) VALUES ('pages', $1, 'purge:fact-tok', $2::timestamptz)
           ON CONFLICT (derived_table, derived_id) DO UPDATE SET reason = EXCLUDED.reason, marked_at = EXCLUDED.marked_at`,
          [String(delRow!.id), delRow!.deleted_at],
        );
        const delSnap = (await engine.readPageSnapshot('notes/race', { sourceId: 'default', includeDeleted: true }))!;
        const cascadeCheck = await checkCascadeRetentionHeadPin(
          engine,
          { source_id: 'default', slug: 'notes/race' } as never,
          delSnap,
          { root: linkTarget, path: fPath, expectedBeforeHash: 'present', content: null },
        );
        expect(cascadeCheck).toEqual({ isCascade: false, allowRemoval: false });

      } finally {
        await cleanup();
        rmSync(root, { recursive: true, force: true });
      }
    }, 120_000);

    test('invalid v4 withdrawal manifest fails 5x and parks cleanly instead of throwing out of failure handler', () => managedBrain(async ({ engine, ctx, root }) => {
      durableGitRepo(root, ['.']);
      await submitPageMutation(ctx, {
        operation: 'put_page',
        params: { slug: 'notes/bad-v4', content: md('Bad V4', 'note', 'Initial.'), source_id: 'default', request_id: randomUUID() },
      });
      await disposePersistenceConsumer(engine);
      const [eff] = await engine.executeRaw<{ id: number | string }>(`SELECT id FROM persistence_effects WHERE kind = 'git' ORDER BY id DESC LIMIT 1`);
      await engine.transaction(async tx => {
        await declarePersistenceProtocol(tx);
        await tx.executeRaw(
          `UPDATE persistence_effects SET state = 'queued', attempts = 4, next_attempt_at = now() - interval '1 minute', execution_token = NULL, claim_expires_at = NULL, data = $2::text::jsonb WHERE id = $1`,
          [eff!.id, JSON.stringify({ version: 4, target_failures: 4, slug: 'notes/bad-v4', relative_path: 'notes/bad-v4.md' })],
        );
      });
      await runPersistenceEffects(engine, { engine: engine.kind, embedding_disabled: true }, { hostId: localHostId(), limit: 5 });
      const [parkedRow] = await engine.executeRaw<{ state: string; data: { parked?: Array<{ slug?: string; error_code: string }> } }>(
        `SELECT state, data FROM persistence_effects WHERE id = $1`,
        [eff!.id],
      );
      expect(parkedRow?.state).toBe('failed');
      expect(parkedRow?.data?.parked?.[0]?.error_code).toBe('withdrawal_provenance');
      expect(parkedRow?.data?.parked?.[0]?.slug).toBeUndefined();
    }, { databaseUrl }), 120_000);

    test('invalid v4 manifest on non-durable repo parks cleanly instead of throwing before try, and deferred tier lowering preserves :file_removed suffix', () => managedBrain(async ({ engine, ctx, root }) => {
      await submitPageMutation(ctx, {
        operation: 'put_page',
        params: { slug: 'notes/bad-v4-nondurable', content: md('Bad V4 NonDurable', 'note', 'Initial.'), source_id: 'default', request_id: randomUUID() },
      });
      await disposePersistenceConsumer(engine);
      const [eff] = await engine.executeRaw<{ id: number | string }>("SELECT id FROM persistence_effects WHERE kind = 'git' ORDER BY id DESC LIMIT 1");
      await engine.transaction(async tx => {
        await declarePersistenceProtocol(tx);
        await tx.executeRaw(
          "UPDATE persistence_effects SET state = 'queued', attempts = 4, next_attempt_at = now() - interval '1 minute', execution_token = NULL, claim_expires_at = NULL, data = $2::text::jsonb WHERE id = $1",
          [eff!.id, JSON.stringify({ version: 4, target_failures: 4, slug: 'notes/bad-v4-nondurable', relative_path: 'notes/bad-v4-nondurable.md' })],
        );
      });
      await runPersistenceEffects(engine, { engine: engine.kind, embedding_disabled: true }, { hostId: localHostId(), limit: 5 });
      const [parkedRow] = await engine.executeRaw<{ state: string; data: { parked?: Array<{ error_code: string }> } }>(
        'SELECT state, data FROM persistence_effects WHERE id = $1',
        [eff!.id],
      );
      expect(parkedRow?.state).toBe('failed');
      expect(parkedRow?.data?.parked?.[0]?.error_code).toBe('withdrawal_provenance');

      const { propagateTierLowering } = await import('../src/core/trust/propagation.ts');
      await submitPageMutation(ctx, { operation: 'put_page', params: { slug: 'notes/src-input', content: md('Input', 'note', 'input'), source_id: 'default', request_id: randomUUID() } });
      await submitPageMutation(ctx, { operation: 'put_page', params: { slug: 'notes/dst-derived', content: md('Derived', 'reflection', 'derived'), source_id: 'default', request_id: randomUUID() } });
      const [inPage] = await engine.executeRaw<{ id: number }>("SELECT id FROM pages WHERE source_id='default' AND slug='notes/src-input'");
      const [outPage] = await engine.executeRaw<{ id: number }>("SELECT id FROM pages WHERE source_id='default' AND slug='notes/dst-derived'");
      const origMark = '2026-01-01T00:00:00.000Z';
      await engine.transaction(async tx => {
        await declarePersistenceProtocol(tx);
        await tx.executeRaw("SELECT set_config('gbrain.write_sources', '[\"default\"]', true)");
        await tx.executeRaw("UPDATE pages SET trust_tier = 'external_untrusted' WHERE id = $1", [inPage!.id]);
        await tx.executeRaw("UPDATE pages SET deleted_at = $2::timestamptz WHERE id = $1", [outPage!.id, origMark]);
        await tx.executeRaw(
          "INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id) VALUES ('pages', $1, 'pages', $2, 'default')",
          [String(outPage!.id), String(inPage!.id)],
        );
        await tx.executeRaw(
          "INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason, marked_at) VALUES ('pages', $1, 'default', 'page purge:file_removed', $2::timestamptz) ON CONFLICT (derived_table, derived_id) DO UPDATE SET reason = EXCLUDED.reason, marked_at = EXCLUDED.marked_at",
          [String(outPage!.id), origMark],
        );
      });
      await propagateTierLowering(engine, [{ table: 'pages', id: Number(inPage!.id) }]);
      const [mark] = await engine.executeRaw<{ reason: string; same_mark: boolean }>(
        "SELECT reason, (marked_at = $2::timestamptz) AS same_mark FROM needs_rederive WHERE derived_table='pages' AND derived_id=$1",
        [String(outPage!.id), origMark],
      );
      expect(mark?.reason).toBe('page purge:file_removed');
      expect(mark?.same_mark).toBe(true);

      // Even if a pre-existing row carries a non-'page purge' prefix with ':file_removed' (or keeps
      // 'page purge:file_removed') and the page is URI-only with a recreated file containing an uncommitted
      // YAML comment, 72h retention expiry must treat ':file_removed' as a mandatory keep and preserve the file.
      const dstPath = join(root, 'notes/dst-derived.md');
      const recreatedWithComment = '---\ntype: reflection\ntitle: Derived\n# user comment kept across expiry\n---\n\n# Derived\n\nderived\n';
      await engine.transaction(async tx => {
        await declarePersistenceProtocol(tx);
        await tx.executeRaw("SELECT set_config('gbrain.write_sources', '[\"default\"]', true)");
        await tx.executeRaw("UPDATE pages SET source_path = NULL WHERE id = $1", [outPage!.id]);
        await tx.executeRaw("UPDATE needs_rederive SET reason = 'input_lowered:file_removed' WHERE derived_table = 'pages' AND derived_id = $1", [String(outPage!.id)]);
      });
      writeFileSync(dstPath, recreatedWithComment);
      await purgeDeletedPagesCoordinated(engine, 72, { automatic: true });
      await runPersistenceEffects(engine, { engine: engine.kind, embedding_disabled: true }, { hostId: localHostId(), limit: 20 });
      expect(existsSync(dstPath)).toBe(true);
      expect(readFileSync(dstPath, 'utf8')).toBe(recreatedWithComment);
    }, { databaseUrl }), 120_000);

    test('plain non-Git folder preserves derived page with YAML comment (B1) and receipt reports A kept honestly when only D is removed (B2)', () => managedBrain(async ({ engine, ctx, root }) => {
      // B1: plain non-Git managed folder (no .git in root)
      const srcSlug = 'notes/plain-src';
      const derSlug = 'wiki/reflections/plain-der';
      await submitPageMutation(ctx, {
        operation: 'put_page',
        params: { slug: srcSlug, content: md('Plain Src', 'note', 'Source content.'), source_id: 'default', request_id: randomUUID() },
      });
      await submitPageMutation(ctx, {
        operation: 'put_page',
        params: { slug: derSlug, content: md('Plain Der', 'reflection', 'Derived content.'), source_id: 'default', request_id: randomUUID() },
      });
      const srcId = await pageIdOf(engine, srcSlug);
      const derId = await pageIdOf(engine, derSlug);
      await engine.executeRaw(
        "INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id) VALUES ('pages', $1, 'pages', $2, 'default')",
        [String(derId), String(srcId)],
      );
      const derFile = join(root, derSlug + '.md');
      const commented = readFileSync(derFile, 'utf8').replace('---\n', '---\n# USER NOTE IN PLAIN FOLDER\n');
      writeFileSync(derFile, commented);
      const srcSnap = await engine.readPageSnapshot(srcSlug, { sourceId: 'default' });
      await submitPageMutation(ctx, {
        operation: 'delete_page',
        params: { slug: srcSlug, source_id: 'default', purge: true, expected_revision: srcSnap!.revision, request_id: randomUUID() },
      });
      // YAML comment in non-Git folder MUST survive with no :file_removed mark
      expect(existsSync(derFile)).toBe(true);
      expect(readFileSync(derFile, 'utf8')).toBe(commented);
      const [nr] = await engine.executeRaw<{ reason: string }>(
        "SELECT reason FROM needs_rederive WHERE derived_table='pages' AND derived_id=$1",
        [String(derId)],
      );
      expect(nr?.reason ?? '').not.toContain(':file_removed');

      // B2: Git repo where A's file was re-committed in HEAD (so retention purge keeps A's file) while D IS removed
      durableGitRepo(root, ['.']);
      const aSlug = 'notes/b2-source';
      const dSlug = 'wiki/reflections/b2-derived';
      await submitPageMutation(ctx, {
        operation: 'put_page',
        params: { slug: aSlug, content: md('B2 Source', 'note', 'Original A.'), source_id: 'default', request_id: randomUUID() },
      });
      await submitPageMutation(ctx, {
        operation: 'put_page',
        params: { slug: dSlug, content: md('B2 Derived', 'reflection', 'Derived D.'), source_id: 'default', request_id: randomUUID() },
      });
      const aId = await pageIdOf(engine, aSlug);
      const dId = await pageIdOf(engine, dSlug);
      await engine.executeRaw(
        "INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id) VALUES ('pages', $1, 'pages', $2, 'default')",
        [String(dId), String(aId)],
      );
      await runPersistenceEffects(engine, { engine: engine.kind, embedding_disabled: true }, { hostId: localHostId(), limit: 20 });
      const aFile = join(root, aSlug + '.md');
      const dFile = join(root, dSlug + '.md');
      const aBytes = readFileSync(aFile, 'utf8');
      const aSnap1 = await engine.readPageSnapshot(aSlug, { sourceId: 'default' });
      await submitPageMutation(ctx, {
        operation: 'delete_page',
        params: { slug: aSlug, source_id: 'default', expected_revision: aSnap1!.revision, request_id: randomUUID() },
      });
      await runPersistenceEffects(engine, { engine: engine.kind, embedding_disabled: true }, { hostId: localHostId(), limit: 20 });
      // User re-commits A on disk so retention purge MUST keep A's file while removing D's file
      writeFileSync(aFile, aBytes);
      await gitAsync(root, 'add', aSlug + '.md');
      await gitAsync(root, 'commit', '-m', 'user re-commits A');
      await engine.transaction(async tx => {
        await declarePersistenceProtocol(tx);
        await tx.executeRaw("SELECT set_config('gbrain.write_sources', '[\"default\"]', true)");
        await tx.executeRaw("UPDATE pages SET deleted_at = deleted_at - interval '100 hours' WHERE id = $1", [aId]);
      });
      const res = await purgeDeletedPagesCoordinated(engine, 72, { automatic: true });
      await runPersistenceEffects(engine, { engine: engine.kind, embedding_disabled: true }, { hostId: localHostId(), limit: 20 });
      expect(res.slugs).toContain(aSlug);
      const [reqRow] = await engine.executeRaw<{ outcome: Record<string, any> }>(
        "SELECT outcome FROM persistence_requests WHERE slug=$1 AND operation='delete_page' ORDER BY sequence DESC LIMIT 1",
        [aSlug],
      );
      expect(existsSync(aFile)).toBe(true);
      expect(existsSync(dFile)).toBe(false);
      expect(reqRow?.outcome?.write_through?.written).toBe(false);
      expect(reqRow?.outcome?.write_through?.skipped).toBe('committed_file');
      expect(reqRow?.outcome?.persistence?.file_written).toBe(false);
      expect(reqRow?.outcome?.persistence?.derived_files_removed).toBe(1);
    }, { databaseUrl }), 120_000);

    test('v3 multi-file Git effect reports git_state superseded when all targets are recreated before commit, and surfaces skipped_targets on partial skip', () => managedBrain(async ({ engine, ctx, root }) => {
      durableGitRepo(root, ['.']);
      const aSlug = 'notes/sup-src';
      const dSlug = 'wiki/reflections/sup-der';
      await submitPageMutation(ctx, { operation: 'put_page', params: { slug: aSlug, content: md('Sup Src', 'note', 'Source A.'), source_id: 'default', request_id: randomUUID() } });
      await submitPageMutation(ctx, { operation: 'put_page', params: { slug: dSlug, content: md('Sup Der', 'reflection', 'Derived D.'), source_id: 'default', request_id: randomUUID() } });
      await settleManagedGitEffects(engine);
      const aId = await pageIdOf(engine, aSlug);
      const dId = await pageIdOf(engine, dSlug);
      await engine.executeRaw(
        "INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id) VALUES ('pages', $1, 'pages', $2, 'default')",
        [String(dId), String(aId)],
      );
      const aFile = join(root, aSlug + '.md');
      const dFile = join(root, dSlug + '.md');
      const aBytes = readFileSync(aFile, 'utf8');
      const dBytes = readFileSync(dFile, 'utf8');
      const snap = await engine.readPageSnapshot(aSlug, { sourceId: 'default' });
      await disposePersistenceConsumer(engine);
      await submitPageMutation(ctx, {
        operation: 'delete_page',
        params: { slug: aSlug, source_id: 'default', purge: true, expected_revision: snap!.revision, request_id: randomUUID() },
      });
      await disposePersistenceConsumer(engine);
      const [reqRow] = await engine.executeRaw<{ id: string }>(
        "SELECT id::text AS id FROM persistence_requests WHERE slug = $1 AND operation = 'delete_page' ORDER BY sequence DESC LIMIT 1",
        [aSlug],
      );
      expect(reqRow?.id).toBeTruthy();
      writeFileSync(aFile, aBytes);
      writeFileSync(dFile, dBytes);
      await runPersistenceEffects(engine, { engine: engine.kind, embedding_disabled: true }, { hostId: localHostId(), limit: 20 });
      const { gitReceiptState, publicEffectsForRequest } = await import('../src/core/persistence/effect-journal.ts');
      const receipt = await gitReceiptState(engine, reqRow!.id);
      expect(receipt?.git_state).toBe('superseded');
      expect(receipt?.git_commit).toBeUndefined();
      const pubEffects = await publicEffectsForRequest(engine, reqRow!.id);
      expect(pubEffects.find(e => e.kind === 'git')?.state).toBe('superseded');
      const [effRow] = await engine.executeRaw<{ outcome: { git?: string; skipped_deleted_targets?: string[] } }>(
        "SELECT outcome FROM persistence_effects WHERE request_id = $1::uuid AND kind = 'git' ORDER BY id DESC LIMIT 1",
        [reqRow!.id],
      );
      expect(effRow?.outcome?.git).toBe('superseded');
      expect(effRow?.outcome?.skipped_deleted_targets?.sort()).toEqual([aSlug, dSlug]);
    }, { databaseUrl }), 120_000);

    test('committed YAML-comment-only edit at C2 after synced C1 is not removed on input purge', () => managedBrain(async ({ engine, ctx, root }) => {
      durableGitRepo(root, ['.']);
      const aSlug = 'notes/yaml-c2-src';
      const dSlug = 'wiki/reflections/yaml-c2-der';
      await submitPageMutation(ctx, { operation: 'put_page', params: { slug: aSlug, content: md('Yaml C2 Src', 'note', 'Source A.'), source_id: 'default', request_id: randomUUID() } });
      await submitPageMutation(ctx, { operation: 'put_page', params: { slug: dSlug, content: md('Yaml C2 Der', 'reflection', 'Derived D.'), source_id: 'default', request_id: randomUUID() } });
      await settleManagedGitEffects(engine);
      const aId = await pageIdOf(engine, aSlug);
      const dId = await pageIdOf(engine, dSlug);
      await engine.executeRaw(
        "INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id) VALUES ('pages', $1, 'pages', $2, 'default')",
        [String(dId), String(aId)],
      );
      const c1 = (await gitAsync(root, 'rev-parse', 'HEAD')).trim();
      await engine.transaction(async tx => {
        await declarePersistenceProtocol(tx);
        await tx.executeRaw("SELECT set_config('gbrain.write_sources', '[\"default\"]', true)");
        await tx.executeRaw("UPDATE sources SET last_commit = $1 WHERE id = 'default'", [c1]);
      });
      const dFile = join(root, dSlug + '.md');
      const commented = readFileSync(dFile, 'utf8').replace('---\n', '---\n# COMMITTED YAML COMMENT AT C2\n');
      writeFileSync(dFile, commented);
      await gitAsync(root, 'add', dSlug + '.md');
      await gitAsync(root, 'commit', '-m', 'user adds yaml comment at C2');
      const snap = await engine.readPageSnapshot(aSlug, { sourceId: 'default' });
      await submitPageMutation(ctx, {
        operation: 'delete_page',
        params: { slug: aSlug, source_id: 'default', purge: true, expected_revision: snap!.revision, request_id: randomUUID() },
      });
      await settleManagedGitEffects(engine);
      // C2 committed comment was never synced into GBrain, so D's file MUST survive on disk and in HEAD
      expect(existsSync(dFile)).toBe(true);
      expect(readFileSync(dFile, 'utf8')).toBe(commented);
      const headFiles = (await gitAsync(root, 'ls-tree', '-r', '--name-only', 'HEAD')).trim().split('\n');
      expect(headFiles).toContain(dSlug + '.md');
      expect(headFiles).not.toContain(aSlug + '.md');
      const [nr] = await engine.executeRaw<{ reason: string }>(
        "SELECT reason FROM needs_rederive WHERE derived_table='pages' AND derived_id=$1",
        [String(dId)],
      );
      expect(nr?.reason ?? '').not.toContain(':file_removed');

      // Also verify the unsynced managed-brain case (sources.last_commit IS NULL, no sync provenance):
      // a committed YAML-comment-only edit at C2 must STILL be preserved (checkGbrainWrote rejects it).
      await engine.transaction(async tx => {
        await declarePersistenceProtocol(tx);
        await tx.executeRaw("SELECT set_config('gbrain.write_sources', '[\"default\"]', true)");
        await tx.executeRaw("UPDATE sources SET last_commit = NULL WHERE id = 'default'");
      });
      const a2Slug = 'notes/yaml-c2-unsynced-src';
      const d2Slug = 'wiki/reflections/yaml-c2-unsynced-der';
      await submitPageMutation(ctx, { operation: 'put_page', params: { slug: a2Slug, content: md('Yaml C2 Unsynced Src', 'note', 'Source A2.'), source_id: 'default', request_id: randomUUID() } });
      await submitPageMutation(ctx, { operation: 'put_page', params: { slug: d2Slug, content: md('Yaml C2 Unsynced Der', 'reflection', 'Derived D2.'), source_id: 'default', request_id: randomUUID() } });
      await settleManagedGitEffects(engine);
      const a2Id = await pageIdOf(engine, a2Slug);
      const d2Id = await pageIdOf(engine, d2Slug);
      await engine.executeRaw(
        "INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id) VALUES ('pages', $1, 'pages', $2, 'default')",
        [String(d2Id), String(a2Id)],
      );
      const d2File = join(root, d2Slug + '.md');
      const commented2 = readFileSync(d2File, 'utf8').replace('---\n', '---\n# COMMITTED YAML COMMENT WITHOUT LAST_COMMIT\n');
      writeFileSync(d2File, commented2);
      await gitAsync(root, 'add', d2Slug + '.md');
      await gitAsync(root, 'commit', '-m', 'user adds yaml comment on unsynced managed brain');
      const snap2 = await engine.readPageSnapshot(a2Slug, { sourceId: 'default' });
      await submitPageMutation(ctx, {
        operation: 'delete_page',
        params: { slug: a2Slug, source_id: 'default', purge: true, expected_revision: snap2!.revision, request_id: randomUUID() },
      });
      await settleManagedGitEffects(engine);
      expect(existsSync(d2File)).toBe(true);
      expect(readFileSync(d2File, 'utf8')).toBe(commented2);
      const headFiles2 = (await gitAsync(root, 'ls-tree', '-r', '--name-only', 'HEAD')).trim().split('\n');
      expect(headFiles2).toContain(d2Slug + '.md');
      expect(headFiles2).not.toContain(a2Slug + '.md');

      // Also verify claimed-worktree brain with persistence_brain.enabled = false (default PGLite / pre-activation Postgres):
      // with last_commit = NULL and no sync provenance, a committed YAML-comment-only C2 edit MUST still be preserved.
      await engine.transaction(async tx => {
        await declarePersistenceProtocol(tx);
        await tx.executeRaw("SELECT set_config('gbrain.topology_change', 'on', true)");
        await tx.executeRaw("UPDATE persistence_brain SET enabled = false WHERE singleton = 1");
      });
      const a3Slug = 'notes/yaml-c2-disabled-src';
      const d3Slug = 'wiki/reflections/yaml-c2-disabled-der';
      await submitPageMutation(ctx, { operation: 'put_page', params: { slug: a3Slug, content: md('Yaml C2 Disabled Src', 'note', 'Source A3.'), source_id: 'default', request_id: randomUUID() } });
      await submitPageMutation(ctx, { operation: 'put_page', params: { slug: d3Slug, content: md('Yaml C2 Disabled Der', 'reflection', 'Derived D3.'), source_id: 'default', request_id: randomUUID() } });
      await settleManagedGitEffects(engine);
      const a3Id = await pageIdOf(engine, a3Slug);
      const d3Id = await pageIdOf(engine, d3Slug);
      await engine.executeRaw(
        "INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id) VALUES ('pages', $1, 'pages', $2, 'default')",
        [String(d3Id), String(a3Id)],
      );
      const d3File = join(root, d3Slug + '.md');
      const commented3 = readFileSync(d3File, 'utf8').replace('---\n', '---\n# COMMITTED YAML COMMENT WITH PERSISTENCE_BRAIN DISABLED\n');
      writeFileSync(d3File, commented3);
      await gitAsync(root, 'add', d3Slug + '.md');
      await gitAsync(root, 'commit', '-m', 'user adds yaml comment on claimed worktree with persistence_brain disabled');
      const snap3 = await engine.readPageSnapshot(a3Slug, { sourceId: 'default' });
      await submitPageMutation(ctx, {
        operation: 'delete_page',
        params: { slug: a3Slug, source_id: 'default', purge: true, expected_revision: snap3!.revision, request_id: randomUUID() },
      });
      await settleManagedGitEffects(engine);
      expect(existsSync(d3File)).toBe(true);
      expect(readFileSync(d3File, 'utf8')).toBe(commented3);
      const headFiles3 = (await gitAsync(root, 'ls-tree', '-r', '--name-only', 'HEAD')).trim().split('\n');
      expect(headFiles3).toContain(d3Slug + '.md');
      expect(headFiles3).not.toContain(a3Slug + '.md');
    }, { databaseUrl }), 120_000);

    test('strict push_only deleted_targets effect pushes door commit even when local @{upstream} tracking ref is missing', () => managedBrain(async ({ engine, ctx, root }) => {
      durableGitRepo(root, ['.']);
      const bare = mkdtempSync(join(tmpdir(), 'gbrain-bare-13108-'));
      try {
        await gitAsync(bare, 'init', '--bare');
        const branch = (await gitAsync(root, 'symbolic-ref', '--short', 'HEAD')).trim();
        await gitAsync(root, 'remote', 'add', 'origin', bare);
        await gitAsync(root, 'push', 'origin', branch);
        // Configure branch.<name>.remote/merge WITHOUT creating refs/remotes/origin/<branch> so gitRootAhead returns false
        await gitAsync(root, 'config', `branch.${branch}.remote`, 'origin');
        await gitAsync(root, 'config', `branch.${branch}.merge`, `refs/heads/${branch}`);
        await gitAsync(root, 'update-ref', '-d', `refs/remotes/origin/${branch}`).catch(() => {});

        const aSlug = 'notes/pushonly-src';
        const dSlug = 'wiki/reflections/pushonly-der';
        await submitPageMutation(ctx, { operation: 'put_page', params: { slug: aSlug, content: md('PushOnly Src', 'note', 'Source A.'), source_id: 'default', request_id: randomUUID() } });
        await submitPageMutation(ctx, { operation: 'put_page', params: { slug: dSlug, content: md('PushOnly Der', 'reflection', 'Derived D.'), source_id: 'default', request_id: randomUUID() } });
        await settleManagedGitEffects(engine);
        const aId = await pageIdOf(engine, aSlug);
        const dId = await pageIdOf(engine, dSlug);
        await engine.executeRaw(
          "INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id) VALUES ('pages', $1, 'pages', $2, 'default')",
          [String(dId), String(aId)],
        );
        // Verify bare remote has both files before strict purge
        const beforeRemote = (await gitAsync(bare, 'ls-tree', '-r', '--name-only', `refs/heads/${branch}`)).trim().split('\n');
        expect(beforeRemote).toContain(aSlug + '.md');
        expect(beforeRemote).toContain(dSlug + '.md');

        // Enable strict Git mode on the source so purge commits at the door and queues push_only deleted_targets
        await engine.transaction(async tx => {
          await declarePersistenceProtocol(tx);
          await tx.executeRaw("SELECT set_config('gbrain.topology_change', 'on', true)");
          await tx.executeRaw(`UPDATE sources SET config = COALESCE(config, '{}'::jsonb) || '{"git_durability":"strict"}'::jsonb WHERE id = 'default'`);
        });
        await disposePersistenceConsumer(engine);
        const snap = await engine.readPageSnapshot(aSlug, { sourceId: 'default' });
        await submitPageMutation(ctx, {
          operation: 'delete_page',
          params: { slug: aSlug, source_id: 'default', purge: true, expected_revision: snap!.revision, request_id: randomUUID() },
        });
        await disposePersistenceConsumer(engine);
        // Ensure local tracking ref is STILL absent right before the effect worker runs
        await gitAsync(root, 'update-ref', '-d', `refs/remotes/origin/${branch}`).catch(() => {});
        const [reqRow] = await engine.executeRaw<{ id: string }>(
          "SELECT id::text AS id FROM persistence_requests WHERE slug = $1 AND operation = 'delete_page' ORDER BY sequence DESC LIMIT 1",
          [aSlug],
        );
        await runPersistenceEffects(engine, { engine: engine.kind, embedding_disabled: true }, { hostId: localHostId(), limit: 20 });
        const [effRow] = await engine.executeRaw<{ state: string; outcome: Record<string, unknown> | null }>(
          "SELECT state, outcome FROM persistence_effects WHERE request_id = $1::uuid AND kind = 'git' ORDER BY id DESC LIMIT 1",
          [reqRow!.id],
        );
        expect(effRow?.state).toBe('committed');
        expect(effRow?.outcome?.push).toBe('committed');
        const afterRemote = (await gitAsync(bare, 'ls-tree', '-r', '--name-only', `refs/heads/${branch}`)).trim().split('\n');
        expect(afterRemote).not.toContain(aSlug + '.md');
        expect(afterRemote).not.toContain(dSlug + '.md');
      } finally {
        rmSync(bare, { recursive: true, force: true });
      }
    }, { databaseUrl }), 120_000);

    test('v3 deleted_targets surfaces partial_superseded on partial skip and failed (not superseded) when a sibling parks', () => managedBrain(async ({ engine, ctx, root }) => {
      durableGitRepo(root, ['.']);
      // Case 1: partial supersession — A recreated on disk, D stays absent and commits
      const a1 = 'notes/part-src';
      const d1 = 'wiki/reflections/part-der';
      await submitPageMutation(ctx, { operation: 'put_page', params: { slug: a1, content: md('Part Src', 'note', 'Source A1.'), source_id: 'default', request_id: randomUUID() } });
      await submitPageMutation(ctx, { operation: 'put_page', params: { slug: d1, content: md('Part Der', 'reflection', 'Derived D1.'), source_id: 'default', request_id: randomUUID() } });
      await settleManagedGitEffects(engine);
      const a1Id = await pageIdOf(engine, a1);
      const d1Id = await pageIdOf(engine, d1);
      await engine.executeRaw(
        "INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id) VALUES ('pages', $1, 'pages', $2, 'default')",
        [String(d1Id), String(a1Id)],
      );
      const a1File = join(root, a1 + '.md');
      const a1Bytes = readFileSync(a1File, 'utf8');
      const snap1 = await engine.readPageSnapshot(a1, { sourceId: 'default' });
      await disposePersistenceConsumer(engine);
      await submitPageMutation(ctx, {
        operation: 'delete_page',
        params: { slug: a1, source_id: 'default', purge: true, expected_revision: snap1!.revision, request_id: randomUUID() },
      });
      await disposePersistenceConsumer(engine);
      const [req1] = await engine.executeRaw<{ id: string }>(
        "SELECT id::text AS id FROM persistence_requests WHERE slug = $1 AND operation = 'delete_page' ORDER BY sequence DESC LIMIT 1",
        [a1],
      );
      // Recreate ONLY A on disk; D remains absent and gets committed
      writeFileSync(a1File, a1Bytes);
      await runPersistenceEffects(engine, { engine: engine.kind, embedding_disabled: true }, { hostId: localHostId(), limit: 20 });
      const { gitReceiptState, publicEffectsForRequest } = await import('../src/core/persistence/effect-journal.ts');
      const r1 = await gitReceiptState(engine, req1!.id);
      expect(r1?.git_state).toBe('committed');
      expect(r1?.git_commit).toMatch(/^[0-9a-f]{40,64}$/);
      expect(r1?.git_reason).toBe('partial_superseded');
      const pub1 = await publicEffectsForRequest(engine, req1!.id);
      const gitPub1 = pub1.find(e => e.kind === 'git');
      expect(gitPub1?.state).toBe('committed');
      expect(gitPub1?.reason).toBe('partial_superseded');

      // Case 2: mixed skipped + parked — D recreated (skipped), A's head_pin broken so A parks after retries
      const a2 = 'notes/park-src';
      const d2 = 'wiki/reflections/park-der';
      await submitPageMutation(ctx, { operation: 'put_page', params: { slug: a2, content: md('Park Src', 'note', 'Source A2.'), source_id: 'default', request_id: randomUUID() } });
      await submitPageMutation(ctx, { operation: 'put_page', params: { slug: d2, content: md('Park Der', 'reflection', 'Derived D2.'), source_id: 'default', request_id: randomUUID() } });
      await settleManagedGitEffects(engine);
      const a2Id = await pageIdOf(engine, a2);
      const d2Id = await pageIdOf(engine, d2);
      await engine.executeRaw(
        "INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id) VALUES ('pages', $1, 'pages', $2, 'default')",
        [String(d2Id), String(a2Id)],
      );
      const d2File = join(root, d2 + '.md');
      const d2Bytes = readFileSync(d2File, 'utf8');
      const snap2 = await engine.readPageSnapshot(a2, { sourceId: 'default' });
      await disposePersistenceConsumer(engine);
      await submitPageMutation(ctx, {
        operation: 'delete_page',
        params: { slug: a2, source_id: 'default', purge: true, expected_revision: snap2!.revision, request_id: randomUUID() },
      });
      await disposePersistenceConsumer(engine);
      const [req2] = await engine.executeRaw<{ id: string }>(
        "SELECT id::text AS id FROM persistence_requests WHERE slug = $1 AND operation = 'delete_page' ORDER BY sequence DESC LIMIT 1",
        [a2],
      );
      // Recreate D2 on disk (skipped) and corrupt A2's head_pin so A2 fails & parks
      writeFileSync(d2File, d2Bytes);
      await engine.transaction(async tx => {
        await declarePersistenceProtocol(tx);
        await tx.executeRaw("SELECT set_config('gbrain.write_sources', '[\"default\"]', true)");
        await tx.executeRaw(
          `UPDATE persistence_effects
           SET data = jsonb_set(data, '{deleted_targets,0,head_pin}', '{"mode":"100644","head_blob_before":"0000000000000000000000000000000000000000"}'::jsonb)
           WHERE request_id = $1::uuid AND kind = 'git'`,
          [req2!.id],
        );
      });
      for (let i = 0; i < 6; i++) {
        await engine.transaction(async tx => {
          await declarePersistenceProtocol(tx);
          await tx.executeRaw("SELECT set_config('gbrain.write_sources', '[\"default\"]', true)");
          await tx.executeRaw("UPDATE persistence_effects SET next_attempt_at = now() - interval '1 minute' WHERE request_id = $1::uuid AND kind = 'git' AND state = 'queued'", [req2!.id]);
        });
        await runPersistenceEffects(engine, { engine: engine.kind, embedding_disabled: true }, { hostId: localHostId(), limit: 20 });
      }
      const r2 = await gitReceiptState(engine, req2!.id);
      expect(r2?.git_state).toBe('failed');
      const pub2 = await publicEffectsForRequest(engine, req2!.id);
      const gitPub2 = pub2.find(e => e.kind === 'git');
      expect(gitPub2?.state).toBe('failed');
    }, { databaseUrl }), 120_000);

    test('large purge exceeding 32 KiB deleted_targets budget refuses with withdrawal_capacity before hiding any derived page (#13108)', () =>
      managedBrain(async ({ engine, ctx, root }) => {
        durableGitRepo(root, ['.']);
        const srcA = 'notes/cap-overflow-src';
        await putManaged(ctx, srcA, md('Cap Overflow Src', 'note', 'Source content for capacity overflow test.'));
        await drainEffects(engine);
        const idA = await pageIdOf(engine, srcA);

        // Seed 72 clean tracked derived pages with ~165-byte slugs so deleted_targets exceeds 32 KiB.
        const pad = 'x'.repeat(130);
        const derivedSlugs: string[] = [];
        const baseDir = join(root, 'wiki/reflections');
        mkdirSync(baseDir, { recursive: true });
        const { serializePageToMarkdown } = await import('../src/core/markdown.ts');
        await engine.transaction(async tx => {
          await declarePersistenceProtocol(tx);
          await tx.executeRaw("SELECT set_config('gbrain.write_sources', '[\"default\"]', true)");
          for (let i = 0; i < 72; i++) {
            const slug = `wiki/reflections/cap-${String(i).padStart(3, '0')}-${pad}`;
            derivedSlugs.push(slug);
            const page = await tx.putPage(slug, {
              title: `Derived ${i}`,
              type: 'reflection',
              compiled_truth: `Derived summary ${i} from cap-overflow-src.`,
              timeline: '',
              frontmatter: { type: 'reflection', title: `Derived ${i}` },
              source_path: `${slug}.md`,
            }, { sourceId: 'default' });
            writeFileSync(join(root, `${slug}.md`), serializePageToMarkdown(page, []));
            await recordDerivationInputs(tx, { table: 'pages', id: Number(page.id), sourceId: 'default' }, [{ table: 'pages', id: idA }]);
          }
        });
        await gitAsync(root, 'add', '.');
        await gitAsync(root, 'commit', '-m', 'seed 72 derived pages');
        const headSha = (await gitAsync(root, 'rev-parse', 'HEAD')).trim();
        await engine.transaction(async tx => {
          await declarePersistenceProtocol(tx);
          await tx.executeRaw("SELECT set_config('gbrain.write_sources', '[\"default\"]', true)");
          await tx.executeRaw("UPDATE sources SET last_commit = $1 WHERE id = 'default'", [headSha]);
        });

        const snapA = await engine.readPageSnapshot(srcA, { sourceId: 'default' });
        let caught: unknown;
        try {
          await submitPageMutation({ ...ctx, writeWaitMs: 60_000 }, {
            operation: 'delete_page',
            params: { slug: srcA, source_id: 'default', purge: true, expected_revision: snapA!.revision, request_id: randomUUID() },
          });
        } catch (err) {
          caught = err;
        }
        expect((caught as { code?: string } | undefined)?.code).toBe('withdrawal_capacity');

        // Nothing was purged or hidden: primary and every derived page remain live in DB and tracked in Git HEAD.
        const afterA = await engine.readPageSnapshot(srcA, { sourceId: 'default', includeDeleted: true });
        expect(afterA).not.toBeNull();
        expect(afterA?.page.deleted_at).toBeNull();
        expect(existsSync(join(root, `${srcA}.md`))).toBe(true);
        const firstD = await engine.readPageSnapshot(derivedSlugs[0]!, { sourceId: 'default', includeDeleted: true });
        const lastD = await engine.readPageSnapshot(derivedSlugs[71]!, { sourceId: 'default', includeDeleted: true });
        expect(firstD?.page.deleted_at).toBeNull();
        expect(lastD?.page.deleted_at).toBeNull();
        expect(await gitTracked(root, `${derivedSlugs[71]!}.md`)).toBe(true);
      }, { databaseUrl }), 120_000);

    test('mixed purge (A+D deletions + B rewrite) surfaces partial_superseded when all deletions are skipped and B commits', () =>
      managedBrain(async ({ engine, ctx, root }) => {
        durableGitRepo(root, ['.']);
        const srcA = 'notes/mixed-skip-a';
        const derD = 'wiki/reflections/mixed-skip-d';
        const targetB = 'companies/mixed-skip-b';
        const derivedFact: ParsedFact = {
          rowNum: 1,
          kind: 'fact',
          claim: 'Mixed skip cap is 720k USD',
          active: true,
          validFrom: '2026-09-01',
          notability: 'high',
          visibility: 'world',
          context: 'synthetic mixed skip fixture',
          source: 'mcp:put_page',
          confidence: 0.95,
        };
        const keptFact: ParsedFact = {
          rowNum: 2,
          kind: 'fact',
          claim: 'Mixed skip office is in Austin',
          active: true,
          validFrom: '2026-09-01',
          notability: 'high',
          visibility: 'world',
          context: 'synthetic mixed skip fixture',
          source: 'mcp:put_page',
          confidence: 0.95,
        };

        await putManaged(ctx, srcA, md('Mixed Skip A', 'note', 'Source A content.'));
        await putManaged(ctx, derD, md('Mixed Skip D', 'reflection', 'Derived D content.'));
        await putManaged(ctx, targetB, `---\ntype: company\ntitle: Mixed Skip B\n---\n\n# Mixed Skip B\n\nBody.\n\n## Facts\n\n${renderFactsTable([derivedFact, keptFact])}\n`);
        await settleManagedGitEffects(engine);

        const idA = await pageIdOf(engine, srcA);
        const idD = await pageIdOf(engine, derD);
        const [fRow] = await engine.executeRaw<{ id: number }>(
          "SELECT id FROM facts WHERE source_id = 'default' AND fact = $1",
          [derivedFact.claim],
        );
        expect(fRow).toBeDefined();
        await recordDerivationInputs(engine, { table: 'pages', id: idD, sourceId: 'default' }, [{ table: 'pages', id: idA }]);
        await recordDerivationInputs(engine, { table: 'facts', id: fRow!.id, sourceId: 'default' }, [{ table: 'pages', id: idA }]);

        const aFile = join(root, `${srcA}.md`);
        const dFile = join(root, `${derD}.md`);
        const aBytes = readFileSync(aFile, 'utf8');
        const dBytes = readFileSync(dFile, 'utf8');

        const snapA = await engine.readPageSnapshot(srcA, { sourceId: 'default' });
        await disposePersistenceConsumer(engine);
        await submitPageMutation(ctx, {
          operation: 'delete_page',
          params: { slug: srcA, source_id: 'default', purge: true, expected_revision: snapA!.revision, request_id: randomUUID() },
        });
        await disposePersistenceConsumer(engine);

        const [req] = await engine.executeRaw<{ id: string }>(
          "SELECT id::text AS id FROM persistence_requests WHERE slug = $1 AND operation = 'delete_page' ORDER BY sequence DESC LIMIT 1",
          [srcA],
        );
        expect(req).toBeDefined();

        // Recreate BOTH A and D on disk so all deletions skip (no deleted_targets_commit) while target B rewrites & commits.
        writeFileSync(aFile, aBytes);
        writeFileSync(dFile, dBytes);
        await runPersistenceEffects(engine, { engine: engine.kind, embedding_disabled: true }, { hostId: localHostId(), limit: 30 });

        const { gitReceiptState, publicEffectsForRequest } = await import('../src/core/persistence/effect-journal.ts');
        const receipt = await gitReceiptState(engine, req!.id);
        expect(receipt?.git_state).toBe('committed');
        expect(receipt?.git_reason).toBe('partial_superseded');
        const pub = await publicEffectsForRequest(engine, req!.id);
        const gitPub = pub.find(e => e.kind === 'git');
        expect(gitPub?.state).toBe('committed');
        expect(gitPub?.reason).toBe('partial_superseded');
        // A and D were skipped so they remain tracked; B was rewritten and committed without the purged fact.
        expect(await gitTracked(root, `${srcA}.md`)).toBe(true);
        expect(await gitTracked(root, `${derD}.md`)).toBe(true);
        expect(readFileSync(join(root, `${targetB}.md`), 'utf8')).not.toContain(derivedFact.claim);
      }, { databaseUrl }), 120_000);

    test('durable non-strict worktree refuses purge when derived page D has an unfinished queued Git write (v1->v2), then succeeds after drain (#13108)', () =>
      managedBrain(async ({ engine, ctx, root }) => {
        durableGitRepo(root, ['.']);
        const srcA = 'notes/pending-git-src';
        const derD = 'wiki/reflections/pending-git-der';
        await putManaged(ctx, srcA, md('Pending Git Src', 'note', 'Source A v1.'));
        await putManaged(ctx, derD, md('Pending Git Der', 'reflection', 'Derived D v1.'));
        await settleManagedGitEffects(engine);
        const idA = await pageIdOf(engine, srcA);
        const idD = await pageIdOf(engine, derD);
        await recordDerivationInputs(engine, { table: 'pages', id: idD, sourceId: 'default' }, [{ table: 'pages', id: idA }]);

        // Update D to v2 on disk + DB while leaving its queued Git effect undrained (HEAD still has v1).
        await disposePersistenceConsumer(engine);
        const snapD = await engine.readPageSnapshot(derD, { sourceId: 'default' });
        await submitPageMutation(ctx, {
          operation: 'put_page',
          params: { slug: derD, content: md('Pending Git Der', 'reflection', 'Derived D v2.'), source_id: 'default', expected_revision: snapD!.revision, request_id: randomUUID() },
        });
        await disposePersistenceConsumer(engine);

        // Purging A before D's Git write finishes MUST refuse with purge_blocked_pending_recovery instead of hiding D and letting v2 commit later.
        const snapA = await engine.readPageSnapshot(srcA, { sourceId: 'default' });
        let caught: unknown;
        try {
          await submitPageMutation(ctx, {
            operation: 'delete_page',
            params: { slug: srcA, source_id: 'default', purge: true, expected_revision: snapA!.revision, request_id: randomUUID() },
          });
        } catch (err) {
          caught = err;
        }
        expect((caught as { code?: string } | undefined)?.code).toBe('purge_blocked_pending_recovery');
        expect((await engine.readPageSnapshot(srcA, { sourceId: 'default', includeDeleted: true }))?.page.deleted_at).toBeNull();
        expect((await engine.readPageSnapshot(derD, { sourceId: 'default', includeDeleted: true }))?.page.deleted_at).toBeNull();

        // Once D's Git write finishes, purging A cleanly removes both A and D (v2) from disk and Git HEAD.
        await settleManagedGitEffects(engine);
        const snapA2 = await engine.readPageSnapshot(srcA, { sourceId: 'default' });
        const okRes = await submitPageMutation(ctx, {
          operation: 'delete_page',
          params: { slug: srcA, source_id: 'default', purge: true, expected_revision: snapA2!.revision, request_id: randomUUID() },
        }) as { status: string };
        expect(okRes.status).toBe('purged');
        await settleManagedGitEffects(engine);
        expect(existsSync(join(root, `${srcA}.md`))).toBe(false);
        expect(existsSync(join(root, `${derD}.md`))).toBe(false);
        expect(await gitTracked(root, `${srcA}.md`)).toBe(false);
        expect(await gitTracked(root, `${derD}.md`)).toBe(false);
      }, { databaseUrl }), 120_000);
  });
}
