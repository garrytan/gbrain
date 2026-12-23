/** Regression tests for #13034: classic sync storage.db_only (holds and recovery). Synthetic fixtures only. */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { copyFileSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { operationsByName } from '../src/core/operations.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { readGitSourceHolds } from '../src/core/persistence/sync-holds.ts';
import { openClassicDbOnlyEnv, type ClassicDbOnlyEnv, commitAll, git, liveSlugs, writeMd } from './helpers/classic-db-only-13034.ts';
import { testBackends } from './helpers/test-backends.ts';

for (const backend of testBackends()) {
  describe(`[${backend}] #13034 classic sync respects storage.db_only on delete paths (holds)`, () => {
    let env: ClassicDbOnlyEnv;
    let engine: BrainEngine;
    let makeClassicSource: ClassicDbOnlyEnv['makeClassicSource'];
    let runClassicSync: ClassicDbOnlyEnv['runClassicSync'];

    beforeAll(async () => {
      env = await openClassicDbOnlyEnv(backend, 'holds');
      engine = env.engine;
      makeClassicSource = env.makeClassicSource;
      runClassicSync = env.runClassicSync;
    }, 90_000);

    afterAll(async () => {
      if (env) await env.close();
    }, 60_000);

    test('short unrelated notes and shared-template meetings never inherit positive readable_by grants', async () => {
      // 1) + Repro A: short 1-word title + 2-word body notes sharing only YAML frontmatter boilerplate.
      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p11-ov1-short-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/salary.md', 'Salary', '', 'Raise approved.');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/salary.md');
        commitAll(repo, 'seed short salary');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(
          `UPDATE pages SET frontmatter = frontmatter || '{"readable_by":["member:bob-example"]}'::jsonb WHERE source_id = $1 AND slug = 'meetings/salary'`,
          [sourceId],
        );

        git(repo, 'rm', '-q', 'meetings/salary.md');
        writeMd(repo, 'meetings/garden.md', 'Garden', '', 'Planted tomatoes.');
        git(repo, 'add', '-f', 'meetings/garden.md');
        commitAll(repo, 'delete short salary and add short garden');
        await runClassicSync(home, { repoPath: repo, sourceId, full });

        const garden = await engine.getPage('meetings/garden', { sourceId });
        expect(garden).not.toBeNull();
        expect(garden?.frontmatter?.readable_by).toBeUndefined();
        expect(garden?.frontmatter?.visibility).toBeUndefined();
      }

      // 2) Repro B: two unrelated meetings sharing a template where old note is only edited.
      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p11-ov1-tpl-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        const tplHead = '## Attendees\n\n## Agenda\n\n## Discussion Notes\n\n## Action Items\n\n## Decisions\n\n';
        writeMd(repo, 'meetings/m1.md', 'Comp Review', '', `${tplHead}Compensation adjustment for alice-example.`);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/m1.md');
        commitAll(repo, 'seed template m1');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(
          `UPDATE pages SET frontmatter = frontmatter || '{"readable_by":["member:bob-example"]}'::jsonb WHERE source_id = $1 AND slug = 'meetings/m1'`,
          [sourceId],
        );

        writeMd(repo, 'meetings/m1.md', 'Comp Review', '', `${tplHead}Compensation adjustment for alice-example finalized.`);
        writeMd(repo, 'meetings/m2.md', 'Sprint Planning', '', `${tplHead}Ship search latency patch for acme-example.`);
        git(repo, 'add', '-f', 'meetings/m1.md', 'meetings/m2.md');
        commitAll(repo, 'edit m1 and add unrelated template m2');
        await runClassicSync(home, { repoPath: repo, sourceId, full });

        const m2 = await engine.getPage('meetings/m2', { sourceId });
        expect(m2).not.toBeNull();
        expect(m2?.frontmatter?.readable_by).toBeUndefined();
        expect(m2?.frontmatter?.visibility).toBeUndefined();
      }
    }, 150_000);

    test('cross-batch copy with intermediate tracked and unedited stays private on --working-tree and --full', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const body = Array.from({ length: 10 }, (_, i) => `Confidential cross-batch line ${i} for acme-example.`).join('\n');

      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p11-ov2-aonly-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Alpha Secret', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed a');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(
          `UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`,
          [sourceId],
        );

        // Commit a->b, then copy b to c while leaving b tracked and completely UNEDITED (second batch is A-only!).
        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'commit a->b');
        copyFileSync(join(repo, 'meetings/b.md'), join(repo, 'meetings/c.md'));
        git(repo, 'add', '-f', 'meetings/c.md');

        await runClassicSync(home, { repoPath: repo, sourceId, ...(full ? { full: true } : { workingTree: true }) });
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');
      }
    }, 150_000);

    test('restoring only primary candidate of a multi-origin tie never cancels the hold', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;

      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p11-ov3-tie-restore-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        const t1Body = 'alpha beta gamma delta epsilon zeta eta SECRET_T1_ONLY';
        const t2Body = 'alpha beta gamma delta epsilon zeta eta SECRET_T2_ONLY';
        writeMd(repo, 'meetings/t1.md', 'Tie', '', t1Body);
        writeMd(repo, 'meetings/t2.md', 'Tie', '', t2Body);
        writeMd(repo, 'meetings/m.md', 'Public M', '', 'north south east west up down left right ORIGINAL_M');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/t1.md', 'meetings/t2.md', 'meetings/m.md');
        commitAll(repo, 'seed ties');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(
          `UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug IN ('meetings/t1','meetings/t2')`,
          [sourceId],
        );

        git(repo, 'rm', '-q', 'meetings/t1.md', 'meetings/t2.md');
        writeMd(repo, 'meetings/m.md', 'Tie', '', 'alpha beta gamma delta epsilon zeta eta SECRET_MERGED_TIE');
        git(repo, 'add', '-f', 'meetings/m.md');
        commitAll(repo, 'ambiguous tie onto public m');
        await runClassicSync(home, { repoPath: repo, sourceId });

        const mHold = ((await readGitSourceHolds(engine, { sourceIds: [sourceId] }))[0]?.holds ?? []).find(h => h.path === 'meetings/m.md');
        expect(mHold).toBeDefined();
        const primaryPath = mHold!.meta.rename_from!.sourcePath;
        const primaryBody = primaryPath === 'meetings/t1.md' ? t1Body : t2Body;

        // Restore ONLY the recorded primary's exact file and commit edited merged text with a new title at m while the other origin stays live & absent.
        writeMd(repo, primaryPath, 'Tie', '', primaryBody);
        writeMd(repo, 'meetings/m.md', 'Renamed Public M', '', 'alpha beta gamma delta epsilon zeta eta SECRET_MERGED_TIE edited');
        git(repo, 'add', '-f', primaryPath, 'meetings/m.md');
        commitAll(repo, 'restore primary only and edit m');
        await runClassicSync(home, { repoPath: repo, sourceId, full });

        const gotM = await operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/m', source_id: sourceId }).catch(() => null) as { compiled_truth?: string } | null;
        if (gotM?.compiled_truth) expect(gotM.compiled_truth).not.toContain('SECRET_MERGED_TIE');
      }
    }, 150_000);

    test('clearing last tied origin keeps durable hold until labelled import commits', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const { sourceId, repo, home } = await makeClassicSource('p11-ov4-durable-clear');
      writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
      writeMd(repo, 'meetings/t1.md', 'Tie', '', 'alpha beta gamma delta epsilon zeta eta SECRET_DURABLE_1');
      writeMd(repo, 'meetings/t2.md', 'Tie', '', 'alpha beta gamma delta epsilon zeta eta SECRET_DURABLE_2');
      writeMd(repo, 'meetings/m.md', 'Public M', '', 'north south east west up down left right ORIGINAL_M');
      git(repo, 'add', '-f', 'gbrain.yml', 'meetings/t1.md', 'meetings/t2.md', 'meetings/m.md');
      commitAll(repo, 'seed');
      await runClassicSync(home, { repoPath: repo, sourceId });
      await engine.executeRaw(
        `UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug IN ('meetings/t1','meetings/t2')`,
        [sourceId],
      );

      git(repo, 'rm', '-q', 'meetings/t1.md', 'meetings/t2.md');
      writeMd(repo, 'meetings/m.md', 'Tie', '', 'alpha beta gamma delta epsilon zeta eta SECRET_DURABLE_MERGED');
      git(repo, 'add', '-f', 'meetings/m.md');
      commitAll(repo, 'tie onto m');
      await runClassicSync(home, { repoPath: repo, sourceId });

      // Soft-delete both tied origins, then make m unreadable during incremental sync so import fails after preflight.
      await engine.deletePage('meetings/t1', { sourceId });
      await engine.deletePage('meetings/t2', { sourceId });
      writeMd(repo, 'notes/ping.md', 'Ping', '', 'Unrelated ping.');
      git(repo, 'add', '-f', 'notes/ping.md');
      commitAll(repo, 'ping');

      const mAbs = join(repo, 'meetings/m.md');
      // Corrupt frontmatter temporarily in working tree with --working-tree + sync.holds=fail so importFile fails after preflight.
      const savedBytes = readFileSync(mAbs, 'utf-8');
      writeFileSync(mAbs, '---\ntitle: [broken\n---\nalpha beta gamma delta epsilon zeta eta SECRET_DURABLE_MERGED\n');
      await engine.setConfig('sync.holds', 'fail');
      try {
        await runClassicSync(home, { repoPath: repo, sourceId, workingTree: true });
      } finally {
        await engine.executeRaw(`DELETE FROM config WHERE key = 'sync.holds'`);
        writeFileSync(mAbs, savedBytes);
      }

      // Durable hold must still exist because the labelled import of m did NOT commit!
      const holdsMid = (await readGitSourceHolds(engine, { sourceIds: [sourceId] }))[0]?.holds ?? [];
      expect(holdsMid.some(h => h.path === 'meetings/m.md')).toBe(true);

      // Now retry with full sync — m must NEVER publish SECRET_DURABLE_MERGED publicly.
      await runClassicSync(home, { repoPath: repo, sourceId, full: true });
      const gotM = await operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/m', source_id: sourceId }).catch(() => null) as { compiled_truth?: string } | null;
      if (gotM?.compiled_truth) expect(gotM.compiled_truth).not.toContain('SECRET_DURABLE_MERGED');
    }, 150_000);

    test('unrelated collision replacement drops positive readable_by while purged origin + edited file fails closed private', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;

      // 1) a (readable_by: bob) collides with b; delete a and replace b with unrelated text -> b must NOT acquire bob's readable_by.
      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p11-ov5-replace-grant-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Note A', '', 'Confidential compensation memo for acme-example.');
        writeMd(repo, 'meetings/b.md', 'Note B', '', 'Public project kickoff notes.');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'seed');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(
          `UPDATE pages SET frontmatter = frontmatter || '{"readable_by":["member:bob-example"]}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`,
          [sourceId],
        );

        git(repo, 'rm', '-q', 'meetings/b.md');
        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'collide a onto b');
        await runClassicSync(home, { repoPath: repo, sourceId, full });

        await engine.deletePage('meetings/a', { sourceId });
        writeMd(repo, 'meetings/b.md', 'Gardening Plan', '', 'Completely unrelated vegetable garden planting schedule.');
        git(repo, 'add', '-f', 'meetings/b.md');
        commitAll(repo, 'replace b with unrelated content');
        await runClassicSync(home, { repoPath: repo, sourceId, full });

        const rowB = await engine.getPage('meetings/b', { sourceId });
        expect(rowB).not.toBeNull();
        expect(rowB?.frontmatter?.readable_by).toBeUndefined();
      }

      // 2) t1 & t2 (private) tie onto public m; HARD-DELETE (purge) both rows and add 1 word to m -> m stays private!
      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p11-rt2-purge-edit-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/t1.md', 'Tie', '', 'alpha beta gamma delta epsilon zeta eta SECRET_PURGE_1');
        writeMd(repo, 'meetings/t2.md', 'Tie', '', 'alpha beta gamma delta epsilon zeta eta SECRET_PURGE_2');
        writeMd(repo, 'meetings/m.md', 'Public M', '', 'north south east west up down left right ORIGINAL_M');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/t1.md', 'meetings/t2.md', 'meetings/m.md');
        commitAll(repo, 'seed');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(
          `UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug IN ('meetings/t1','meetings/t2')`,
          [sourceId],
        );

        git(repo, 'rm', '-q', 'meetings/t1.md', 'meetings/t2.md');
        writeMd(repo, 'meetings/m.md', 'Tie', '', 'alpha beta gamma delta epsilon zeta eta SECRET_PURGE_MERGED');
        git(repo, 'add', '-f', 'meetings/m.md');
        commitAll(repo, 'tie onto m');
        await runClassicSync(home, { repoPath: repo, sourceId });

        // Hard-delete both origin rows (simulating purge) and add 1 word to m.
        await engine.executeRaw(`DELETE FROM pages WHERE source_id = $1 AND slug IN ('meetings/t1','meetings/t2')`, [sourceId]);
        writeMd(repo, 'meetings/m.md', 'Tie', '', 'alpha beta gamma delta epsilon zeta eta SECRET_PURGE_MERGED extra');
        git(repo, 'add', '-f', 'meetings/m.md');
        commitAll(repo, 'edit m after purge');
        await runClassicSync(home, { repoPath: repo, sourceId, full });

        const gotM = await operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/m', source_id: sourceId }).catch(() => null) as { compiled_truth?: string } | null;
        if (gotM?.compiled_truth) expect(gotM.compiled_truth).not.toContain('SECRET_PURGE_MERGED');
      }
    }, 150_000);

    test('moving held collision or excluded rename out of db_only preserves privacy on incremental and --full', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const body = Array.from({ length: 8 }, (_, i) => `Confidential out-of-tier line ${i} for acme-example.`).join('\n');

      // 1) private a collides with live b (held), git mv b -> notes-c.md, sync, then sync --full -> notes-c must NOT publish secret.
      {
        const { sourceId, repo, home } = await makeClassicSource('p11-rt1-held-out-tier');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Priv A', '', `${body}\nSECRET_OUT_TIER_1`);
        writeMd(repo, 'meetings/b.md', 'Pub B', '', 'Original public B content.');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'seed');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        git(repo, 'rm', '-q', 'meetings/b.md');
        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'collide a onto b');
        await runClassicSync(home, { repoPath: repo, sourceId });

        git(repo, 'mv', 'meetings/b.md', 'notes-c.md');
        commitAll(repo, 'move held b outside db_only');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await runClassicSync(home, { repoPath: repo, sourceId, full: true });

        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'notes-c', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // 2) + move private meetings/a.md -> notes/b.md with --exclude notes/b.md, then unexcluded sync (inc & full) -> notes/b stays private!
      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p11-rt3-exc-out-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Priv Out', '', `${body}\nSECRET_EXC_OUT`);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        mkdirSync(join(repo, 'notes'), { recursive: true });
        git(repo, 'mv', 'meetings/a.md', 'notes/b.md');
        commitAll(repo, 'move a outside db_only');
        await runClassicSync(home, { repoPath: repo, sourceId, exclude: ['notes/b.md'] });
        expect(await liveSlugs(engine, sourceId)).not.toContain('notes/b');

        await runClassicSync(home, { repoPath: repo, sourceId, full });
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'notes/b', source_id: sourceId })).rejects.toThrow('Page not found');
      }
    }, 150_000);

    test('--skip-failed on ambiguous private tie under sync.holds=fail never lets subsequent --full publish private text', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const { sourceId, repo, home } = await makeClassicSource('p11-b2-skip-tie-full');
      writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
      writeMd(repo, 'meetings/t1.md', 'Tie', '', 'red orange yellow green blue indigo violet SECRET_SKIP_1');
      writeMd(repo, 'meetings/t2.md', 'Tie', '', 'red orange yellow green blue indigo violet SECRET_SKIP_2');
      writeMd(repo, 'meetings/m.md', 'Public M', '', 'north south east west up down left right ORIGINAL_PUBLIC_M');
      git(repo, 'add', '-f', 'gbrain.yml', 'meetings/t1.md', 'meetings/t2.md', 'meetings/m.md');
      commitAll(repo, 'seed');
      await runClassicSync(home, { repoPath: repo, sourceId });
      await engine.executeRaw(
        `UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug IN ('meetings/t1','meetings/t2')`,
        [sourceId],
      );

      git(repo, 'rm', '-q', 'meetings/t1.md', 'meetings/t2.md');
      writeMd(repo, 'meetings/m.md', 'Tie', '', 'red orange yellow green blue indigo violet SECRET_SKIP_MERGED');
      git(repo, 'add', '-f', 'meetings/m.md');
      commitAll(repo, 'ambiguous tie onto public m');

      await engine.setConfig('sync.holds', 'fail');
      try {
        const blocked = await runClassicSync(home, { repoPath: repo, sourceId });
        expect(blocked.status).toBe('blocked_by_failures');
        const skipped = await runClassicSync(home, { repoPath: repo, sourceId, skipFailed: true });
        expect(skipped.status).not.toBe('blocked_by_failures');

        await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        const gotM = await operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/m', source_id: sourceId }).catch(() => null) as { compiled_truth?: string } | null;
        if (gotM?.compiled_truth) expect(gotM.compiled_truth).not.toContain('SECRET_SKIP_MERGED');
      } finally {
        await engine.executeRaw(`DELETE FROM config WHERE key = 'sync.holds'`);
      }
    }, 150_000);

    test('incremental retry honors full-replay revision guard and repeated dirty full sync succeeds without false block', async () => {
      const body = Array.from({ length: 10 }, (_, i) => `Replay guard line ${i} for acme-example.`).join('\n');

      // 1) blocked full sync moves a->b, user edits b in DB, fixes broken.md, retries with INCREMENTAL sync -> newer DB edit survives!
      await engine.setConfig('sync.holds', 'fail');
      try {
        const { sourceId, repo, home } = await makeClassicSource('p11-ov9-inc-retry');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Inc Guard', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        writeFileSync(join(repo, 'broken.md'), '---\ntitle: [unclosed\n---\nBody\n');
        git(repo, 'add', '-f', 'broken.md');
        commitAll(repo, 'move plus broken');
        const firstTry = await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        expect(firstTry.status).toBe('blocked_by_failures');

        await engine.executeRaw(
          `UPDATE pages SET compiled_truth = 'NEWER_DB_EDIT_INC_RETRY', knowledge_revision = gen_random_uuid() WHERE source_id = $1 AND slug = 'meetings/b'`,
          [sourceId],
        );
        writeMd(repo, 'broken.md', 'Fixed', '', 'Fixed body.');
        git(repo, 'add', '-f', 'broken.md');
        commitAll(repo, 'fix broken');
        await runClassicSync(home, { repoPath: repo, sourceId });

        const [rowB] = await engine.executeRaw<{ compiled_truth: string }>(
          `SELECT compiled_truth FROM pages WHERE source_id = $1 AND slug = 'meetings/b' AND deleted_at IS NULL`,
          [sourceId],
        );
        expect(rowB?.compiled_truth).toContain('NEWER_DB_EDIT_INC_RETRY');
      } finally {
        await engine.executeRaw(`DELETE FROM config WHERE key = 'sync.holds'`);
      }

      // 2) under sync.holds=fail, unstaged a->c, run sync --full TWICE without committing -> second run succeeds cleanly!
      await engine.setConfig('sync.holds', 'fail');
      try {
        const { sourceId, repo, home } = await makeClassicSource('p11-b3-repeat-dirty-full');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Repeat Dirty', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        renameSync(join(repo, 'meetings/a.md'), join(repo, 'meetings/c.md'));
        const first = await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        expect(first.status).not.toBe('blocked_by_failures');

        const second = await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        expect(second.status).not.toBe('blocked_by_failures');
      } finally {
        await engine.executeRaw(`DELETE FROM config WHERE key = 'sync.holds'`);
      }
    }, 150_000);

    test('pruned-anchor recovery pages past 100 rows without mass-holding live files and covers .mdx and excluded moves', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const body = Array.from({ length: 10 }, (_, i) => `Pruned scale secret line ${i} for acme-example.`).join('\n');

      // 1) + 120 live pages + private meetings/a moved to meetings/b with pruned anchor -> b stays private AND 0 unrelated live notes held!
      {
        const { sourceId, repo, home } = await makeClassicSource('p11-rt6-over-100');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Alpha Pruned Secret', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed alpha first');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        // Seed 115 newer live pages so meetings/a falls past default LIMIT 100 (updated_desc).
        for (let i = 1; i <= 115; i++) {
          const pad = String(i).padStart(3, '0');
          writeMd(repo, `meetings/z-${pad}.md`, `Live Page ${pad}`, '', `Unique live content number ${pad} for acme-example.`);
        }
        git(repo, 'add', '-f', 'meetings/');
        commitAll(repo, 'seed 115 newer pages');
        await runClassicSync(home, { repoPath: repo, sourceId });

        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        git(repo, 'commit', '--amend', '-m', 'amended move past 100 rows');
        git(repo, 'reflog', 'expire', '--expire=now', '--all');
        git(repo, 'gc', '--prune=now');

        await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/b', source_id: sourceId })).rejects.toThrow('Page not found');

        const holdsAfter = (await readGitSourceHolds(engine, { sourceIds: [sourceId] }))[0]?.holds ?? [];
        expect(holdsAfter.length).toBe(0);
      }

      // 2) .mdx destination and --exclude move with pruned anchor both stay protected.
      {
        const { sourceId, repo, home } = await makeClassicSource('p11-rt6-mdx-exc');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/mdx-a.md', 'Mdx Secret', '', `${body}\nMDX_SECRET`);
        writeMd(repo, 'meetings/exc-a.md', 'Exc Secret', '', `${body}\nEXC_SECRET`);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/mdx-a.md', 'meetings/exc-a.md');
        commitAll(repo, 'seed mdx and exc');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug IN ('meetings/mdx-a','meetings/exc-a')`, [sourceId]);

        git(repo, 'mv', 'meetings/mdx-a.md', 'meetings/mdx-b.mdx');
        git(repo, 'mv', 'meetings/exc-a.md', 'meetings/exc-b.md');
        git(repo, 'commit', '--amend', '-m', 'pruned mdx and exc moves');
        git(repo, 'reflog', 'expire', '--expire=now', '--all');
        git(repo, 'gc', '--prune=now');

        await runClassicSync(home, { repoPath: repo, sourceId, full: true, exclude: ['meetings/exc-b.md'] });
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/mdx-b', source_id: sourceId })).rejects.toThrow('Page not found');

        // Unexcluded full sync must still keep exc-b private via durable hold!
        await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/exc-b', source_id: sourceId })).rejects.toThrow('Page not found');
      }
    }, 180_000);

    test('pruned-anchor recovery never overwrites unrelated long-absent db_only pages on weak similarity or template ID', async () => {
      // 1) long-absent meetings/old ("Weekly sync with alice") + new meetings/new.md ("Weekly sync with bob") with pruned anchor -> BOTH pages survive intact!
      {
        const { sourceId, repo, home } = await makeClassicSource('p11-rt1-no-overwrite');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/old.md', 'Weekly Sync Alice', '', 'Weekly sync with alice-example.');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/old.md');
        commitAll(repo, 'seed old');
        await runClassicSync(home, { repoPath: repo, sourceId });

        // Untrack old (normal long-absent db_only page).
        git(repo, 'rm', '-q', 'meetings/old.md');
        commitAll(repo, 'untrack old db_only');
        await runClassicSync(home, { repoPath: repo, sourceId });

        // Add unrelated similar note and prune bookmark.
        writeMd(repo, 'meetings/new.md', 'Weekly Sync Bob', '', 'Weekly sync with bob-example.');
        git(repo, 'add', '-f', 'meetings/new.md');
        git(repo, 'commit', '--amend', '-m', 'amended add new');
        git(repo, 'reflog', 'expire', '--expire=now', '--all');
        git(repo, 'gc', '--prune=now');

        await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        const oldPage = await engine.getPage('meetings/old', { sourceId });
        const newPage = await engine.getPage('meetings/new', { sourceId });
        expect(oldPage).not.toBeNull();
        expect(oldPage?.compiled_truth).toContain('alice-example');
        expect(newPage).not.toBeNull();
        expect(newPage?.compiled_truth).toContain('bob-example');
      }

      // 2) long-absent w1 + new w2 sharing a template frontmatter id with different titles/bodies -> w1 is NOT rekeyed onto w2!
      {
        const { sourceId, repo, home } = await makeClassicSource('p11-rt1-tpl-id');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/w1.md', 'Week One Review', 'id: weekly-tpl-shared', 'First week retrospective on database migrations.');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/w1.md');
        commitAll(repo, 'seed w1');
        await runClassicSync(home, { repoPath: repo, sourceId });

        git(repo, 'rm', '-q', 'meetings/w1.md');
        commitAll(repo, 'untrack w1');
        await runClassicSync(home, { repoPath: repo, sourceId });

        writeMd(repo, 'meetings/w2.md', 'Week Two Planning', 'id: weekly-tpl-shared', 'Second week roadmap for frontend accessibility.');
        git(repo, 'add', '-f', 'meetings/w2.md');
        git(repo, 'commit', '--amend', '-m', 'amended add w2');
        git(repo, 'reflog', 'expire', '--expire=now', '--all');
        git(repo, 'gc', '--prune=now');

        await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        const w1 = await engine.getPage('meetings/w1', { sourceId });
        expect(w1).not.toBeNull();
        expect(w1?.compiled_truth).toContain('database migrations');
      }
    }, 150_000);

    test('public replaced Git rename in same commit as a protected move still imports cleanly', async () => {
      const { sourceId, repo, home } = await makeClassicSource('p11-rt2-public-replaced');
      writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
      const common = Array.from({ length: 12 }, (_, i) => `Common public shared paragraph line ${i} for acme-example.`).join('\n') + '\n';
      const alphaTail = 'alpha-1 alpha-2 alpha-3 alpha-4 alpha-5 alpha-6 PUBLIC_ALPHA_CONTENT';
      const betaTail = 'beta-1 beta-2 beta-3 beta-4 beta-5 beta-6 PUBLIC_BETA_CONTENT';
      writeMd(repo, 'notes/a.md', 'Unique Public Doc', '', `${common}${alphaTail}`);
      writeMd(repo, 'notes/b.md', 'Other Public Doc', '', `${common}${betaTail}`);
      writeMd(repo, 'meetings/p.md', 'Prot P', '', 'Protected meeting P body for acme-example.');
      writeMd(repo, 'meetings/q.md', 'Prot Q', '', 'Original meeting Q body for acme-example.');
      git(repo, 'add', '-f', 'gbrain.yml', 'notes/a.md', 'notes/b.md', 'meetings/p.md', 'meetings/q.md');
      commitAll(repo, 'seed public cross-pair and protected p/q');
      await runClassicSync(home, { repoPath: repo, sourceId });

      // Cross-pair public notes (Git sees R notes/a -> notes/c with unique title, M notes/b exact OID of old a) in the SAME commit as protected meetings/p replacing meetings/q!
      git(repo, 'rm', '-q', 'notes/a.md');
      writeMd(repo, 'notes/b.md', 'Unique Public Doc', '', `${common}${alphaTail}`);
      writeMd(repo, 'notes/c.md', 'Unique Public Doc', '', `${common}${betaTail}`);
      git(repo, 'rm', '-q', 'meetings/p.md');
      writeMd(repo, 'meetings/q.md', 'Prot P', '', 'Protected meeting P body for acme-example.');
      git(repo, 'add', '-f', 'notes/b.md', 'notes/c.md', 'meetings/q.md');
      commitAll(repo, 'public cross-pair plus protected move onto modified q');

      await runClassicSync(home, { repoPath: repo, sourceId });
      const slugs = await liveSlugs(engine, sourceId);
      expect(slugs).toContain('notes/c');
      expect(slugs).not.toContain('notes/a');
      const pageC = await engine.getPage('notes/c', { sourceId });
      expect(pageC?.compiled_truth).toContain('PUBLIC_BETA_CONTENT');
    }, 150_000);

    test('untracked non-markdown backups never rekey DB pages and inherited privacy outside db_only survives subsequent syncs', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;

      // 1) deleting tracked meetings/a.md while leaving identical untracked meetings/backup.scratch must NOT rekey meetings/a!
      {
        const { sourceId, repo, home } = await makeClassicSource('p11-ov11-scratch');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Scratch Guard', '', 'Exact content copied to unsupported backup.');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed a');
        await runClassicSync(home, { repoPath: repo, sourceId });

        copyFileSync(join(repo, 'meetings/a.md'), join(repo, 'meetings/backup.scratch'));
        unlinkSync(join(repo, 'meetings/a.md'));
        await runClassicSync(home, { repoPath: repo, sourceId, full: true });

        const pageA = await engine.getPage('meetings/a', { sourceId });
        expect(pageA).not.toBeNull();
        expect(pageA?.source_path).toBe('meetings/a.md');
      }

      // 2) move private meetings/a.md -> notes-b.md (outside db_only), sync (private), then sync --full AND edit typo + incremental sync -> STAYS private!
      {
        const { sourceId, repo, home } = await makeClassicSource('p11-rt3-out-persist');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Out Persist', '', 'Top secret payload moved out of db_only.');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed a');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        git(repo, 'mv', 'meetings/a.md', 'notes-b.md');
        commitAll(repo, 'move a outside db_only');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'notes-b', source_id: sourceId })).rejects.toThrow('Page not found');

        // Run sync --full -> must stay private!
        await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'notes-b', source_id: sourceId })).rejects.toThrow('Page not found');

        // Fix a typo and run incremental sync -> must still stay private!
        writeMd(repo, 'notes-b.md', 'Out Persist', '', 'Top secret payload moved out of db_only (typo fixed).');
        git(repo, 'add', '-f', 'notes-b.md');
        commitAll(repo, 'fix typo on notes-b');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'notes-b', source_id: sourceId })).rejects.toThrow('Page not found');
      }
    }, 150_000);
    test('heading-only notes, Status+Done notes with differing headings, and deleted template R073 never copy readable_by', async () => {
      // 1) heading-only Standup notes with different headings never copy bob's readable_by or clobber carol's readable_by.
      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p12-ov1-headonly-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/x.md', 'Standup', '', '## Alpha\n\n## Beta');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/x.md');
        commitAll(repo, 'seed heading-only x');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"readable_by":["member:bob-example"]}'::jsonb WHERE source_id = $1 AND slug = 'meetings/x'`, [sourceId]);

        git(repo, 'rm', '-q', 'meetings/x.md');
        writeMd(repo, 'meetings/z.md', 'Standup', '', '## Gamma\n\n## Delta');
        writeMd(repo, 'meetings/y.md', 'Standup', 'readable_by:\n  - member:carol-example', '## Epsilon\n\n## Zeta');
        git(repo, 'add', '-f', 'meetings/z.md', 'meetings/y.md');
        commitAll(repo, 'delete x and add heading-only z and y');
        await runClassicSync(home, { repoPath: repo, sourceId, full });

        const z = await engine.getPage('meetings/z', { sourceId });
        const y = await engine.getPage('meetings/y', { sourceId });
        expect(z?.frontmatter?.readable_by).toBeUndefined();
        expect(y?.frontmatter?.readable_by).toEqual(['member:carol-example']);
      }

      // 2) (Status + Done under differing headings AND deleted template R073).
      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p12-ov1-tpl-del-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        const bigTpl = '## Attendees\n\n## Agenda\n\n## Discussion Notes\n\n## Action Items\n\n## Decisions\n\n## Risks\n\n## Timeline\n\n## Followups\n\n';
        writeMd(repo, 'meetings/m1.md', 'Comp Review', '', `${bigTpl}Compensation adjustment for alice-example.`);
        writeMd(repo, 'meetings/s1.md', 'Billing Status', '', '## Billing Migration\n\nDone.');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/m1.md', 'meetings/s1.md');
        commitAll(repo, 'seed template m1 and status s1');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"readable_by":["member:bob-example"]}'::jsonb WHERE source_id = $1 AND slug IN ('meetings/m1','meetings/s1')`, [sourceId]);

        git(repo, 'rm', '-q', 'meetings/m1.md', 'meetings/s1.md');
        writeMd(repo, 'meetings/m2.md', 'Sprint Planning', '', `${bigTpl}Ship search latency patch for acme-example.`);
        writeMd(repo, 'meetings/s2.md', 'Search Status', '', '## Search Index\n\nDone.');
        git(repo, 'add', '-f', 'meetings/m2.md', 'meetings/s2.md');
        commitAll(repo, 'delete m1/s1 and add unrelated m2/s2');
        await runClassicSync(home, { repoPath: repo, sourceId, full });

        const m2 = await engine.getPage('meetings/m2', { sourceId });
        const s2 = await engine.getPage('meetings/s2', { sourceId });
        expect(m2?.frontmatter?.readable_by).toBeUndefined();
        expect(s2?.frontmatter?.readable_by).toBeUndefined();
      }
    }, 150_000);

    test('excluded cross-batch A-only copy retains protection for subsequent unexcluded --full', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const body = Array.from({ length: 10 }, (_, i) => `Confidential excluded cross-batch line ${i} for acme-example.`).join('\n');

      for (const fullFirst of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p12-ov2-exc-aonly-${fullFirst}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Alpha Secret', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed a');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'commit a->b');
        copyFileSync(join(repo, 'meetings/b.md'), join(repo, 'meetings/c.md'));
        git(repo, 'add', '-f', 'meetings/c.md');

        await runClassicSync(home, { repoPath: repo, sourceId, ...(fullFirst ? { full: true } : { workingTree: true }), exclude: ['meetings/c.md'] });
        expect(await liveSlugs(engine, sourceId)).not.toContain('meetings/c');

        await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');
      }
    }, 150_000);

    test('restoring both tie originals while keeping partial secret in destination never cancels origin_unknown hold', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;

      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p12-ov3-both-restore-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        const t1Body = 'alpha beta gamma delta epsilon zeta eta SECRET_T1_ONLY';
        const t2Body = 'alpha beta gamma delta epsilon zeta eta SECRET_T2_ONLY';
        writeMd(repo, 'meetings/t1.md', 'Tie', '', t1Body);
        writeMd(repo, 'meetings/t2.md', 'Tie', '', t2Body);
        writeMd(repo, 'meetings/m.md', 'Public M', '', 'north south east west up down left right ORIGINAL_M');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/t1.md', 'meetings/t2.md', 'meetings/m.md');
        commitAll(repo, 'seed ties');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug IN ('meetings/t1','meetings/t2')`, [sourceId]);

        git(repo, 'rm', '-q', 'meetings/t1.md', 'meetings/t2.md');
        writeMd(repo, 'meetings/m.md', 'Tie', '', 'alpha beta gamma delta epsilon zeta eta SECRET_MERGED_TIE');
        git(repo, 'add', '-f', 'meetings/m.md');
        commitAll(repo, 'ambiguous tie onto public m');
        await runClassicSync(home, { repoPath: repo, sourceId });

        // Restore BOTH originals exactly and pad m with extra public words while retaining partial secret text.
        writeMd(repo, 'meetings/t1.md', 'Tie', '', t1Body);
        writeMd(repo, 'meetings/t2.md', 'Tie', '', t2Body);
        writeMd(repo, 'meetings/m.md', 'Public Summary', '', 'alpha beta gamma delta SECRET_T2_ONLY edited gives us the public conclusions here');
        git(repo, 'add', '-f', 'meetings/t1.md', 'meetings/t2.md', 'meetings/m.md');
        commitAll(repo, 'restore both originals and pad m');
        await runClassicSync(home, { repoPath: repo, sourceId, full });

        const gotM = await operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/m', source_id: sourceId }).catch(() => null) as { compiled_truth?: string } | null;
        if (gotM?.compiled_truth) expect(gotM.compiled_truth).not.toContain('SECRET_T2_ONLY');
      }
    }, 150_000);

    test('incremental sync keeps held destination private after soft- or hard-deleting origin without reviving deleted page', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const body = Array.from({ length: 8 }, (_, i) => `Private held delete-origin line ${i} for acme-example.`).join('\n');

      for (const mode of ['soft-exclude', 'hard-exclude', 'soft-invalid'] as const) {
        const { sourceId, repo, home } = await makeClassicSource(`p12-ov4-${mode}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Held Del Orig', '', `${body}\nSECRET_DEL_ORIG`);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        if (mode === 'soft-invalid') {
          writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n  db_tracked:\n    - meetings/\n');
        }
        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'move a->b');
        await runClassicSync(home, { repoPath: repo, sourceId, ...(mode === 'soft-invalid' ? {} : { exclude: ['meetings/b.md'] }) });
        if (mode === 'soft-invalid') {
          writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
          commitAll(repo, 'fix config');
        }

        if (mode === 'hard-exclude') await engine.deletePage('meetings/a', { sourceId });
        else await engine.softDeletePage('meetings/a', { sourceId });

        writeMd(repo, 'notes/ping.md', 'Ping', '', 'Unrelated ping commit.');
        git(repo, 'add', '-f', 'notes/ping.md');
        commitAll(repo, 'ping');
        await runClassicSync(home, { repoPath: repo, sourceId });

        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/b', source_id: sourceId })).rejects.toThrow('Page not found');
      }
    }, 150_000);

    test('reused slug after purge fails closed private and short soft-deleted held note never leaks on edit', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;

      // 1) purge private a, create unrelated public page at same slug meetings/a, append 1 word to held b -> b stays private!
      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p12-rt2-reused-slug-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Priv A', '', 'Confidential acquisition terms for acme-example SECRET_REUSED_SLUG.');
        writeMd(repo, 'meetings/b.md', 'Pub B', '', 'Public project kickoff notes.');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'seed');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        git(repo, 'rm', '-q', 'meetings/b.md');
        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'collide a onto b');
        await runClassicSync(home, { repoPath: repo, sourceId, full });

        // Purge meetings/a, create a BRAND NEW public page at meetings/a (different pageId!), and append 1 word to b.
        await engine.deletePage('meetings/a', { sourceId });
        writeMd(repo, 'meetings/a.md', 'Fresh Public A', '', 'Brand new public page reusing slug meetings/a.');
        writeMd(repo, 'meetings/b.md', 'Priv A', '', 'Confidential acquisition terms for acme-example SECRET_REUSED_SLUG updated.');
        git(repo, 'add', '-f', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'reuse slug a and edit b');
        await runClassicSync(home, { repoPath: repo, sourceId, full });

        const gotB = await operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/b', source_id: sourceId }).catch(() => null) as { compiled_truth?: string } | null;
        if (gotB?.compiled_truth) expect(gotB.compiled_truth).not.toContain('SECRET_REUSED_SLUG');
      }

      // 2) short held note (Pay / SECRET_SHORT) with readable_by soft-deleted via softDeletePage, then 1 word appended -> stays private, no readable_by grant!
      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p12-n1-short-softdel-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Pay', '', 'SECRET_SHORT');
        writeMd(repo, 'meetings/b.md', 'Public B', '', 'Public note B.');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'seed short');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"readable_by":["member:bob-example"]}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        git(repo, 'rm', '-q', 'meetings/b.md');
        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'collide short a onto b');
        await runClassicSync(home, { repoPath: repo, sourceId, full });

        await engine.softDeletePage('meetings/a', { sourceId });
        writeMd(repo, 'meetings/b.md', 'Pay', '', 'SECRET_SHORT updated');
        git(repo, 'add', '-f', 'meetings/b.md');
        commitAll(repo, 'edit short held b');
        await runClassicSync(home, { repoPath: repo, sourceId, full });

        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/b', source_id: sourceId })).rejects.toThrow('Page not found');
        const rowB = await engine.getPage('meetings/b', { sourceId });
        expect(rowB?.frontmatter?.readable_by).toBeUndefined();
      }
    }, 150_000);

    test('forced --skip-failed hold is persisted BEFORE bookmark advance', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const { sourceId, repo, home } = await makeClassicSource('p12-b2-crash-order');
      writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
      writeMd(repo, 'meetings/t1.md', 'Tie', '', 'red orange yellow green blue indigo violet SECRET_CRASH_1');
      writeMd(repo, 'meetings/t2.md', 'Tie', '', 'red orange yellow green blue indigo violet SECRET_CRASH_2');
      writeMd(repo, 'meetings/m.md', 'Public M', '', 'north south east west up down left right ORIGINAL_M');
      git(repo, 'add', '-f', 'gbrain.yml', 'meetings/t1.md', 'meetings/t2.md', 'meetings/m.md');
      commitAll(repo, 'seed');
      await runClassicSync(home, { repoPath: repo, sourceId });
      await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug IN ('meetings/t1','meetings/t2')`, [sourceId]);

      git(repo, 'rm', '-q', 'meetings/t1.md', 'meetings/t2.md');
      writeMd(repo, 'meetings/m.md', 'Tie', '', 'red orange yellow green blue indigo violet SECRET_CRASH_MERGED');
      git(repo, 'add', '-f', 'meetings/m.md');
      commitAll(repo, 'tie onto m');

      await engine.setConfig('sync.holds', 'fail');
      let threw = false;
      const origSetConfig = engine.setConfig.bind(engine);
      const spy = spyOn(engine, 'setConfig').mockImplementation(async (k: string, v: string) => {
        if (k === 'sync.last_run' && !threw) { threw = true; throw new Error('simulated crash after anchor write'); }
        return origSetConfig(k, v);
      });
      try {
        await runClassicSync(home, { repoPath: repo, sourceId, skipFailed: true }).catch(() => undefined);
      } finally {
        spy.mockRestore();
        await engine.executeRaw(`DELETE FROM config WHERE key = 'sync.holds'`);
      }

      await runClassicSync(home, { repoPath: repo, sourceId, full: true });
      const gotM = await operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/m', source_id: sourceId }).catch(() => null) as { compiled_truth?: string } | null;
      if (gotM?.compiled_truth) expect(gotM.compiled_truth).not.toContain('SECRET_CRASH_MERGED');
    }, 150_000);

    test('incremental retry protects newer DB edit even when title change downgrades rename to delete+add', async () => {
      const body = Array.from({ length: 10 }, (_, i) => `Replay downgrade guard line ${i} for acme-example.`).join('\n');
      await engine.setConfig('sync.holds', 'fail');
      try {
        const { sourceId, repo, home } = await makeClassicSource('p12-ov9-downgraded-retry');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Inc Guard', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        writeFileSync(join(repo, 'broken.md'), '---\ntitle: [unclosed\n---\nBody\n');
        git(repo, 'add', '-f', 'broken.md');
        commitAll(repo, 'move plus broken');
        const firstTry = await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        expect(firstTry.status).toBe('blocked_by_failures');

        await engine.executeRaw(
          `UPDATE pages SET compiled_truth = 'NEWER_DB_EDIT_DOWNGRADED', knowledge_revision = gen_random_uuid() WHERE source_id = $1 AND slug = 'meetings/b'`,
          [sourceId],
        );
        // Fix broken.md AND tweak title of b.md so Git R095 downgrades to delete+add!
        writeMd(repo, 'broken.md', 'Fixed', '', 'Fixed body.');
        writeMd(repo, 'meetings/b.md', 'Inc Guards', '', body);
        git(repo, 'add', '-f', 'broken.md', 'meetings/b.md');
        commitAll(repo, 'fix broken and tweak title');
        await runClassicSync(home, { repoPath: repo, sourceId });

        const [rowB] = await engine.executeRaw<{ compiled_truth: string }>(
          `SELECT compiled_truth FROM pages WHERE source_id = $1 AND slug = 'meetings/b' AND deleted_at IS NULL`,
          [sourceId],
        );
        expect(rowB?.compiled_truth).toContain('NEWER_DB_EDIT_DOWNGRADED');
      } finally {
        await engine.executeRaw(`DELETE FROM config WHERE key = 'sync.holds'`);
      }
    }, 150_000);

    test('uncommitted chain (mv b c; mv a b) and committed a->b + uncommitted b->c never falsely block under sync.holds=fail', async () => {
      const bodyA = Array.from({ length: 8 }, (_, i) => `Alpha chain body line ${i} for acme-example.`).join('\n');
      const bodyB = Array.from({ length: 8 }, (_, i) => `Beta chain body line ${i} for fund-a.`).join('\n');

      // 1) mv b c; mv a b uncommitted -> --full #1, --full #2, commit, plain sync, edit c -> ALL succeed cleanly!
      await engine.setConfig('sync.holds', 'fail');
      try {
        const { sourceId, repo, home } = await makeClassicSource('p12-b3-chain-uncommit');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Doc A', '', bodyA);
        writeMd(repo, 'meetings/b.md', 'Doc B', '', bodyB);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'seed a and b');
        await runClassicSync(home, { repoPath: repo, sourceId });

        renameSync(join(repo, 'meetings/b.md'), join(repo, 'meetings/c.md'));
        renameSync(join(repo, 'meetings/a.md'), join(repo, 'meetings/b.md'));
        const r1 = await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        expect(r1.status).not.toBe('blocked_by_failures');

        const r2 = await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        expect(r2.status).not.toBe('blocked_by_failures');

        git(repo, 'add', '-A', 'meetings/');
        commitAll(repo, 'commit chain move');
        const r3 = await runClassicSync(home, { repoPath: repo, sourceId });
        expect(r3.status).not.toBe('blocked_by_failures');

        writeMd(repo, 'meetings/c.md', 'Doc B', '', `${bodyB}\nUPDATED_AFTER_CHAIN`);
        git(repo, 'add', '-f', 'meetings/c.md');
        commitAll(repo, 'edit c after chain');
        const r4 = await runClassicSync(home, { repoPath: repo, sourceId });
        expect(r4.status).not.toBe('blocked_by_failures');
        const rowC = await engine.getPage('meetings/c', { sourceId });
        expect(rowC?.compiled_truth).toContain('UPDATED_AFTER_CHAIN');
      } finally {
        await engine.executeRaw(`DELETE FROM config WHERE key = 'sync.holds'`);
      }

      // 2) commit a->b unsynced + leave b->c uncommitted -> two --full runs succeed cleanly!
      await engine.setConfig('sync.holds', 'fail');
      try {
        const { sourceId, repo, home } = await makeClassicSource('p12-b3-commit-plus-wt');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Chain Split', '', bodyA);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed a');
        await runClassicSync(home, { repoPath: repo, sourceId });

        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'commit a->b unsynced');
        renameSync(join(repo, 'meetings/b.md'), join(repo, 'meetings/c.md'));

        const f1 = await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        expect(f1.status).not.toBe('blocked_by_failures');
        const f2 = await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        expect(f2.status).not.toBe('blocked_by_failures');
      } finally {
        await engine.executeRaw(`DELETE FROM config WHERE key = 'sync.holds'`);
      }
    }, 150_000);

    test('pruned-anchor never overwrites absent page on same template title, template ID+title, or skip-worktree', async () => {
      // 1) identical long title with disjoint 1-word bodies -> both survive intact!
      {
        const { sourceId, repo, home } = await makeClassicSource('p12-rt1-same-title');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/old.md', 'Weekly Team Planning And Status Review', '', 'FIRST_ENTRY');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/old.md');
        commitAll(repo, 'seed old');
        await runClassicSync(home, { repoPath: repo, sourceId });

        git(repo, 'rm', '-q', 'meetings/old.md');
        commitAll(repo, 'untrack old');
        await runClassicSync(home, { repoPath: repo, sourceId });

        writeMd(repo, 'meetings/new.md', 'Weekly Team Planning And Status Review', '', 'SECOND_ENTRY');
        git(repo, 'add', '-f', 'meetings/new.md');
        git(repo, 'commit', '--amend', '-m', 'pruned add new');
        git(repo, 'reflog', 'expire', '--expire=now', '--all');
        git(repo, 'gc', '--prune=now');

        await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        const oldPage = await engine.getPage('meetings/old', { sourceId });
        const newPage = await engine.getPage('meetings/new', { sourceId });
        expect(oldPage?.compiled_truth).toContain('FIRST_ENTRY');
        expect(newPage?.compiled_truth).toContain('SECOND_ENTRY');
      }

      // 2) same template ID + same title with completely different bodies -> w1 survives intact!
      {
        const { sourceId, repo, home } = await makeClassicSource('p12-rt1-id-plus-title');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/w1.md', 'Weekly Review', 'id: weekly-tpl-same', 'January architecture review for acme-example.');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/w1.md');
        commitAll(repo, 'seed w1');
        await runClassicSync(home, { repoPath: repo, sourceId });

        git(repo, 'rm', '-q', 'meetings/w1.md');
        commitAll(repo, 'untrack w1');
        await runClassicSync(home, { repoPath: repo, sourceId });

        writeMd(repo, 'meetings/w2.md', 'Weekly Review', 'id: weekly-tpl-same', 'February hiring pipeline update for fund-a.');
        git(repo, 'add', '-f', 'meetings/w2.md');
        git(repo, 'commit', '--amend', '-m', 'pruned add w2');
        git(repo, 'reflog', 'expire', '--expire=now', '--all');
        git(repo, 'gc', '--prune=now');

        await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        const w1 = await engine.getPage('meetings/w1', { sourceId });
        expect(w1?.compiled_truth).toContain('January architecture');
      }
    }, 150_000);

    test('pruned-anchor protects byte-identical short moves and distinct second copies of private pages', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;

      // 1) byte-identical short move Pay / SECRET_SHORT with pruned anchor stays private!
      {
        const { sourceId, repo, home } = await makeClassicSource('p12-n2-short-pruned');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Pay', '', 'SECRET_SHORT');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed short');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        git(repo, 'commit', '--amend', '-m', 'pruned short move');
        git(repo, 'reflog', 'expire', '--expire=now', '--all');
        git(repo, 'gc', '--prune=now');

        await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/b', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // 2) pruned anchor with a->b unchanged AND second copy c with identical body -> BOTH b and c stay private!
      {
        const { sourceId, repo, home } = await makeClassicSource('p12-n3-second-copy');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        const secretBody = 'Longer body of private content here SECRET_LONG_COPY for acme-example.';
        writeMd(repo, 'meetings/a.md', 'Alpha Pruned Secret', '', secretBody);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        writeMd(repo, 'meetings/c.md', 'Another Title', '', secretBody);
        git(repo, 'add', '-f', 'meetings/c.md');
        git(repo, 'commit', '--amend', '-m', 'pruned move plus second copy');
        git(repo, 'reflog', 'expire', '--expire=now', '--all');
        git(repo, 'gc', '--prune=now');

        await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/b', source_id: sourceId })).rejects.toThrow('Page not found');
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');
      }
    }, 150_000);

    test('inherited privacy outside db_only survives delete+restore and subsequent renames', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;

      // 1) move private meetings/a -> notes-b, delete notes-b + sync, restore notes-b + sync -> stays private!
      {
        const { sourceId, repo, home } = await makeClassicSource('p12-rt3-restore');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Out Restore', '', 'Private payload restored outside db_only.');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        git(repo, 'mv', 'meetings/a.md', 'notes-b.md');
        commitAll(repo, 'move out');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'notes-b', source_id: sourceId })).rejects.toThrow('Page not found');

        git(repo, 'rm', '-q', 'notes-b.md');
        commitAll(repo, 'delete notes-b');
        await runClassicSync(home, { repoPath: repo, sourceId });

        git(repo, 'checkout', 'HEAD~1', '--', 'notes-b.md');
        commitAll(repo, 'restore notes-b');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'notes-b', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // 2) move private meetings/a -> notes/b, then git mv notes/b -> notes/c (full, uncommitted full, and edited incremental) -> stays private!
      for (const variant of ['full', 'uncommitted-full', 'edited-inc'] as const) {
        const { sourceId, repo, home } = await makeClassicSource(`p12-rt3-${variant}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Out Rename', '', 'Private payload renamed again outside db_only for acme-example.');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        mkdirSync(join(repo, 'notes'), { recursive: true });
        git(repo, 'mv', 'meetings/a.md', 'notes/b.md');
        commitAll(repo, 'move a->notes/b');
        await runClassicSync(home, { repoPath: repo, sourceId });

        if (variant === 'uncommitted-full') {
          renameSync(join(repo, 'notes/b.md'), join(repo, 'notes/c.md'));
          await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        } else if (variant === 'full') {
          git(repo, 'mv', 'notes/b.md', 'notes/c.md');
          commitAll(repo, 'move notes/b->notes/c');
          await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        } else {
          git(repo, 'rm', '-q', 'notes/b.md');
          writeMd(repo, 'notes/c.md', 'Out Rename Edited', '', 'Private payload renamed again outside db_only for acme-example (typo fixed).');
          git(repo, 'add', '-f', 'notes/c.md');
          commitAll(repo, 'rename and edit notes/b->notes/c');
          await runClassicSync(home, { repoPath: repo, sourceId });
        }
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'notes/c', source_id: sourceId })).rejects.toThrow('Page not found');
      }
    }, 150_000);

    test('full sync with --include-gitignored protects unstaged move onto gitignored Markdown path', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const { sourceId, repo, home } = await makeClassicSource('p12-n4-gitignored');
      writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
      writeMd(repo, 'meetings/a.md', 'Ignored Move', '', 'Confidential gitignored meeting content for acme-example.');
      git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
      commitAll(repo, 'seed');
      await runClassicSync(home, { repoPath: repo, sourceId });
      await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

      writeFileSync(join(repo, '.gitignore'), 'meetings/\n');
      git(repo, 'add', '-f', '.gitignore');
      commitAll(repo, 'ignore meetings');
      await runClassicSync(home, { repoPath: repo, sourceId });

      renameSync(join(repo, 'meetings/a.md'), join(repo, 'meetings/b.md'));
      await runClassicSync(home, { repoPath: repo, sourceId, full: true, includeGitignored: true });
      await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/b', source_id: sourceId })).rejects.toThrow('Page not found');
    }, 150_000);
  });
}
