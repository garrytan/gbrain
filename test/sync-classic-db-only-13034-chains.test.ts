/** Regression tests for #13034: classic sync storage.db_only (chains and replay). Synthetic fixtures only. */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { chmodSync, copyFileSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { operationsByName } from '../src/core/operations.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { readGitSourceHolds } from '../src/core/persistence/sync-holds.ts';
import { PAGE_MAX_BYTES } from '../src/core/page-size-policy.ts';
import { readersAllow } from '../src/core/access/principals.ts';
import { openClassicDbOnlyEnv, type ClassicDbOnlyEnv, commitAll, git, liveSlugs, writeMd } from './helpers/classic-db-only-13034.ts';
import { testBackends } from './helpers/test-backends.ts';

for (const backend of testBackends()) {
  describe(`[${backend}] #13034 classic sync respects storage.db_only on delete paths (chains)`, () => {
    let env: ClassicDbOnlyEnv;
    let engine: BrainEngine;
    let makeClassicSource: ClassicDbOnlyEnv['makeClassicSource'];
    let runClassicSync: ClassicDbOnlyEnv['runClassicSync'];

    beforeAll(async () => {
      env = await openClassicDbOnlyEnv(backend, 'chains');
      engine = env.engine;
      makeClassicSource = env.makeClassicSource;
      runClassicSync = env.runClassicSync;
    }, 90_000);

    afterAll(async () => {
      if (env) await env.close();
    }, 60_000);

    test('committed+edited staged rename, non-vacated untracked intermediate, and staged-only chain keep privacy', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const body = Array.from({ length: 12 }, (_, i) => `Private note line ${i} about acme-example.`).join('\n');

      // 1) committed a->b + staged edited b->c (R099) with unique title & no frontmatter id.
      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p9-ov1-edited-leg-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Unique Board Call', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed a');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);
        const [orig] = await engine.executeRaw<{ id: number | string }>(`SELECT id FROM pages WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'move a to b');
        git(repo, 'mv', 'meetings/b.md', 'meetings/c.md');
        writeMd(repo, 'meetings/c.md', 'Unique Board Call', '', `${body}\nSmall appended line.`);
        git(repo, 'add', '-f', 'meetings/c.md');

        await runClassicSync(home, { repoPath: repo, sourceId, ...(full ? { full: true } : { workingTree: true }) });
        const [rowC] = await engine.executeRaw<{ id: number | string; vis: string | null }>(
          `SELECT id, frontmatter->>'visibility' AS vis FROM pages WHERE source_id = $1 AND slug = 'meetings/c' AND deleted_at IS NULL`,
          [sourceId],
        );
        expect(Number(rowC?.id)).toBe(Number(orig!.id));
        expect(rowC?.vis).toBe('private');
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // 2) committed a->b, untrack b while keeping & editing b on disk, stage identical c.
      {
        const { sourceId, repo, home } = await makeClassicSource('p9-ov2-untracked-mid');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Board Memo', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed a');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);
        const [orig] = await engine.executeRaw<{ id: number | string }>(`SELECT id FROM pages WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'move a to b');
        copyFileSync(join(repo, 'meetings/b.md'), join(repo, 'meetings/c.md'));
        git(repo, 'rm', '-q', '--cached', 'meetings/b.md');
        writeMd(repo, 'meetings/b.md', 'Board Memo', '', `${body}\nNEW PRIVATE EDIT ON B.`);
        git(repo, 'add', '-f', 'meetings/c.md');

        await runClassicSync(home, { repoPath: repo, sourceId, workingTree: true });
        const [rowB] = await engine.executeRaw<{ id: number | string; vis: string | null }>(
          `SELECT id, frontmatter->>'visibility' AS vis FROM pages WHERE source_id = $1 AND slug = 'meetings/b' AND deleted_at IS NULL`,
          [sourceId],
        );
        expect(Number(rowB?.id)).toBe(Number(orig!.id));
        expect(rowB?.vis).toBe('private');
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/b', source_id: sourceId })).rejects.toThrow('Page not found');
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // 3) staged-only chain (b->c, a->b) with unchanged HEAD on incremental --working-tree.
      {
        const { sourceId, repo, home } = await makeClassicSource('p9-ov3-staged-chain');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Alpha Note', '', 'Alpha distinct body.');
        writeMd(repo, 'meetings/b.md', 'Beta Secret', '', 'Beta private secret body.');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'seed a and b');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/b'`, [sourceId]);
        const [origB] = await engine.executeRaw<{ id: number | string }>(`SELECT id FROM pages WHERE source_id = $1 AND slug = 'meetings/b'`, [sourceId]);

        git(repo, 'mv', 'meetings/b.md', 'meetings/c.md');
        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');

        await runClassicSync(home, { repoPath: repo, sourceId, workingTree: true });
        const [rowC] = await engine.executeRaw<{ id: number | string; vis: string | null }>(
          `SELECT id, frontmatter->>'visibility' AS vis FROM pages WHERE source_id = $1 AND slug = 'meetings/c' AND deleted_at IS NULL`,
          [sourceId],
        );
        expect(Number(rowC?.id)).toBe(Number(origB!.id));
        expect(rowC?.vis).toBe('private');
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');
      }
    }, 150_000);

    test('broken/re-paired Git chains (R100+A, M099, M+R075), path reuse, and cross-tier merged-notes tie stay private', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;

      // 1) R100 a b + A c (long single-line body, c edited at start) in both incremental and full.
      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p9-rt2-singleline-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        const singleA = Array.from({ length: 40 }, (_, i) => `alpha${i}`).join(' ');
        const singleB = Array.from({ length: 40 }, (_, i) => `secretbeta${i}`).join(' ');
        writeMd(repo, 'meetings/a.md', 'Single A', '', singleA);
        writeMd(repo, 'meetings/b.md', 'Single B', '', singleB);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'seed single-line a and b');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/b'`, [sourceId]);

        git(repo, 'mv', 'meetings/b.md', 'meetings/c.md');
        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        writeMd(repo, 'meetings/c.md', 'Single B', '', `EDITED ${singleB}`);
        git(repo, 'add', '-f', 'meetings/c.md');
        commitAll(repo, 'chain with edited single-line c');

        await runClassicSync(home, { repoPath: repo, sourceId, full });
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // 2) D a + M099 b + A c (both files edited, staged) in full and --working-tree.
      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p9-rt2-m099-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        const bodyA = Array.from({ length: 14 }, (_, i) => `Alpha line ${i} completely distinct words.`).join('\n');
        const bodyB = Array.from({ length: 14 }, (_, i) => `Secret beta clause ${i} confidential acme-example.`).join('\n');
        writeMd(repo, 'meetings/a.md', 'Note A', '', bodyA);
        writeMd(repo, 'meetings/b.md', 'Note B', '', bodyB);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'seed m099 chain');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/b'`, [sourceId]);

        git(repo, 'mv', 'meetings/b.md', 'meetings/c.md');
        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        writeMd(repo, 'meetings/b.md', 'Note A', '', `${bodyA}\nEdited A.`);
        writeMd(repo, 'meetings/c.md', 'Note B', '', `${bodyB}\nEdited B.`);
        git(repo, 'add', '-f', 'meetings/b.md', 'meetings/c.md');

        await runClassicSync(home, { repoPath: repo, sourceId, ...(full ? { full: true } : { workingTree: true }) });
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // 3) M b + R075 a c (small unedited files with shared frontmatter) in incremental and full.
      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p9-rt2-r075-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        const sharedFm = 'tags: [weekly, team, sync, planning]\nowner: team-a\nproject: acme-example';
        writeMd(repo, 'meetings/a.md', 'Shared Header A', sharedFm, 'Short body alpha.');
        writeMd(repo, 'meetings/b.md', 'Shared Header B', sharedFm, 'Short secret body beta.');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'seed shared-fm small chain');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/b'`, [sourceId]);

        git(repo, 'mv', 'meetings/b.md', 'meetings/c.md');
        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'chain small shared-fm files');

        await runClassicSync(home, { repoPath: repo, sourceId, full });
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // 4) Warning 2: path reuse (git mv b c + brand-new b) keeps c private in incremental and full.
      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p9-w2-reuse-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/b.md', 'Private Roadmap', '', 'Confidential Q4 numbers for acme-example.');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/b.md');
        commitAll(repo, 'seed b');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/b'`, [sourceId]);

        git(repo, 'mv', 'meetings/b.md', 'meetings/c.md');
        writeMd(repo, 'meetings/b.md', 'Fresh Public Agenda', '', 'Completely new unrelated public agenda.');
        git(repo, 'add', '-f', 'meetings/b.md', 'meetings/c.md');
        commitAll(repo, 'move b to c and create fresh b');

        await runClassicSync(home, { repoPath: repo, sourceId, full });
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // 5) Warning 3: public non-db_only note + private db_only note tied for new db_only destination never leaks.
      {
        const { sourceId, repo, home } = await makeClassicSource('p9-w3-merged-tie');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'aaa-notes/pub.md', 'Pub Note', '', 'Unique alpha one two three four five.');
        writeMd(repo, 'meetings/priv.md', 'Priv Note', '', 'Unique beta six seven eight nine ten.');
        git(repo, 'add', '-f', 'gbrain.yml', 'aaa-notes/pub.md', 'meetings/priv.md');
        commitAll(repo, 'seed pub and priv');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/priv'`, [sourceId]);

        git(repo, 'rm', '-q', 'aaa-notes/pub.md', 'meetings/priv.md');
        writeMd(repo, 'meetings/merged.md', 'Merged Note', '', 'Unique alpha one two three four five.\nUnique beta six seven eight nine ten.');
        git(repo, 'add', '-f', 'meetings/merged.md');
        commitAll(repo, 'merge pub and priv into meetings/merged');

        await runClassicSync(home, { repoPath: repo, sourceId });
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/merged', source_id: sourceId })).rejects.toThrow('Page not found');
      }
    }, 150_000);

    test('ordinary git mv + edit with shared or changed title never publishes private db_only text unlabelled', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const body = Array.from({ length: 12 }, (_, i) => `Confidential weekly item ${i} for acme-example.`).join('\n');

      for (const full of [false, true]) {
        // Shared title ("Weekly") + edit
        {
          const { sourceId, repo, home } = await makeClassicSource(`p9-rt4-shared-title-${full}`);
          writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
          writeMd(repo, 'meetings/m1.md', 'Weekly', '', body);
          writeMd(repo, 'meetings/m2.md', 'Weekly', '', 'Public weekly status update.');
          git(repo, 'add', '-f', 'gbrain.yml', 'meetings/m1.md', 'meetings/m2.md');
          commitAll(repo, 'seed two weekly notes');
          await runClassicSync(home, { repoPath: repo, sourceId });
          await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/m1'`, [sourceId]);

          git(repo, 'mv', 'meetings/m1.md', 'meetings/n1.md');
          writeMd(repo, 'meetings/n1.md', 'Weekly', '', `${body}\nAppended private follow-up.`);
          git(repo, 'add', '-f', 'meetings/n1.md');
          commitAll(repo, 'move m1 to n1 with edit');

          await runClassicSync(home, { repoPath: repo, sourceId, full });
          await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/n1', source_id: sourceId })).rejects.toThrow('Page not found');
          expect(await liveSlugs(engine, sourceId)).toContain('meetings/m1');

          // Subsequent edit to n1 syncs cleanly while staying private, and an unrelated new public note in a later commit stays public.
          writeMd(repo, 'meetings/n1.md', 'Weekly', '', `${body}\nSecond follow-up.`);
          writeMd(repo, 'meetings/standup.md', 'Public Standup', '', 'Ordinary public standup note.');
          git(repo, 'add', '-f', 'meetings/n1.md', 'meetings/standup.md');
          commitAll(repo, 'edit n1 and add unrelated public standup');
          await runClassicSync(home, { repoPath: repo, sourceId, full });
          await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/n1', source_id: sourceId })).rejects.toThrow('Page not found');
          const pub = await operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/standup', source_id: sourceId });
          expect((pub as { title?: string }).title).toBe('Public Standup');
        }

        // Changed title during move + edit
        {
          const { sourceId, repo, home } = await makeClassicSource(`p9-rt4-changed-title-${full}`);
          writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
          writeMd(repo, 'meetings/m1.md', 'Original Title', '', body);
          git(repo, 'add', '-f', 'gbrain.yml', 'meetings/m1.md');
          commitAll(repo, 'seed m1');
          await runClassicSync(home, { repoPath: repo, sourceId });
          await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/m1'`, [sourceId]);

          git(repo, 'mv', 'meetings/m1.md', 'meetings/n1.md');
          writeMd(repo, 'meetings/n1.md', 'Renamed Title', '', `${body}\nAppended line.`);
          git(repo, 'add', '-f', 'meetings/n1.md');
          commitAll(repo, 'move m1 to n1 with changed title');

          await runClassicSync(home, { repoPath: repo, sourceId, full });
          await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/n1', source_id: sourceId })).rejects.toThrow('Page not found');
        }
      }
    }, 150_000);

    test('chained revision guard, failed chained recovery under sync.holds=fail, and held path reuse isolation', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const body = Array.from({ length: 10 }, (_, i) => `Meeting body line ${i} for acme-example.`).join('\n');

      // 1) hold a->b, edit a in DB, fix config, commit b->c; incremental replay (both hold and fail) must not overwrite DB edit to a.
      for (const policy of ['hold', 'fail'] as const) {
        const { sourceId, repo, home } = await makeClassicSource(`p9-ov4-rev-${policy}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Rev Guard', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed a');
        await runClassicSync(home, { repoPath: repo, sourceId });

        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n  db_tracked:\n    - meetings/\n');
        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'invalid config move a->b');
        await runClassicSync(home, { repoPath: repo, sourceId });

        // Edit a in DB (bumps knowledge_revision and changes compiled_truth).
        await engine.executeRaw(
          `UPDATE pages SET compiled_truth = 'DB_AUTHORITATIVE_EDIT', knowledge_revision = gen_random_uuid() WHERE source_id = $1 AND slug = 'meetings/a'`,
          [sourceId],
        );

        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        git(repo, 'mv', 'meetings/b.md', 'meetings/c.md');
        commitAll(repo, 'fix config and move b->c');

        if (policy === 'fail') await engine.setConfig('sync.holds', 'fail');
        try {
          await runClassicSync(home, { repoPath: repo, sourceId });
          const [rowA] = await engine.executeRaw<{ compiled_truth: string }>(
            `SELECT compiled_truth FROM pages WHERE source_id = $1 AND slug = 'meetings/a' AND deleted_at IS NULL`,
            [sourceId],
          );
          expect(rowA?.compiled_truth).toBe('DB_AUTHORITATIVE_EDIT');
          expect(await liveSlugs(engine, sourceId)).not.toContain('meetings/c');
        } finally {
          if (policy === 'fail') await engine.executeRaw(`DELETE FROM config WHERE key = 'sync.holds'`);
        }
      }

      // 2) hold private a->b, switch to sync.holds=fail, commit b->c with invalid config, fail without clearing b, fix config, retry -> c private with a's id.
      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p9-ov5-fail-chain-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Fail Chain', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed a');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);
        const [orig] = await engine.executeRaw<{ id: number | string }>(`SELECT id FROM pages WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n  db_tracked:\n    - meetings/\n');
        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'invalid config move a->b');
        await runClassicSync(home, { repoPath: repo, sourceId });

        await engine.setConfig('sync.holds', 'fail');
        try {
          git(repo, 'mv', 'meetings/b.md', 'meetings/c.md');
          commitAll(repo, 'second move b->c still invalid');
          const blocked = await runClassicSync(home, { repoPath: repo, sourceId, full });
          expect(blocked.status).toBe('blocked_by_failures');
          // b's hold MUST still exist so origin a is not lost!
          const holdsAfterBlock = await readGitSourceHolds(engine, { sourceIds: [sourceId] });
          expect((holdsAfterBlock[0]?.holds ?? []).some(h => h.path === 'meetings/b.md' && h.meta.rename_from?.slug === 'meetings/a')).toBe(true);

          // Fix config and retry -> a moves cleanly to c keeping id & private label.
          writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
          commitAll(repo, 'fix config');
          await runClassicSync(home, { repoPath: repo, sourceId, full });
          const [rowC] = await engine.executeRaw<{ id: number | string; vis: string | null }>(
            `SELECT id, frontmatter->>'visibility' AS vis FROM pages WHERE source_id = $1 AND slug = 'meetings/c' AND deleted_at IS NULL`,
            [sourceId],
          );
          expect(Number(rowC?.id)).toBe(Number(orig!.id));
          expect(rowC?.vis).toBe('private');
          await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');
        } finally {
          await engine.executeRaw(`DELETE FROM config WHERE key = 'sync.holds'`);
        }
      }

      // 3) (2x2 matrix): public a held at b, then git rm b; git mv x b (x private) with config fixed same-commit OR later-commit, incremental AND full.
      for (const fixTiming of ['same', 'later'] as const) {
        for (const full of [false, true]) {
          const { sourceId, repo, home } = await makeClassicSource(`p9-rt3-reuse-${fixTiming}-${full}`);
          writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
          writeMd(repo, 'meetings/a.md', 'Public Alpha', '', 'Public alpha content.');
          writeMd(repo, 'meetings/x.md', 'Private Xray', '', 'Top secret xray content for acme-example.');
          git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md', 'meetings/x.md');
          commitAll(repo, 'seed public a and private x');
          await runClassicSync(home, { repoPath: repo, sourceId });
          await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/x'`, [sourceId]);
          const [origA] = await engine.executeRaw<{ id: number | string }>(`SELECT id FROM pages WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);
          const [origX] = await engine.executeRaw<{ id: number | string }>(`SELECT id FROM pages WHERE source_id = $1 AND slug = 'meetings/x'`, [sourceId]);

          writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n  db_tracked:\n    - meetings/\n');
          git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
          commitAll(repo, 'hold public a at b');
          await runClassicSync(home, { repoPath: repo, sourceId });

          git(repo, 'rm', '-q', 'meetings/b.md');
          git(repo, 'mv', 'meetings/x.md', 'meetings/b.md');
          if (fixTiming === 'same') writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
          commitAll(repo, 'replace b with private x');
          await runClassicSync(home, { repoPath: repo, sourceId, full });

          if (fixTiming === 'later') {
            writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
            commitAll(repo, 'fix config later');
            await runClassicSync(home, { repoPath: repo, sourceId, full });
          }

          const [rowA] = await engine.executeRaw<{ id: number | string; compiled_truth: string }>(
            `SELECT id, compiled_truth FROM pages WHERE source_id = $1 AND slug = 'meetings/a' AND deleted_at IS NULL`,
            [sourceId],
          );
          const [rowB] = await engine.executeRaw<{ id: number | string; vis: string | null }>(
            `SELECT id, frontmatter->>'visibility' AS vis FROM pages WHERE source_id = $1 AND slug = 'meetings/b' AND deleted_at IS NULL`,
            [sourceId],
          );
          expect(Number(rowA?.id)).toBe(Number(origA!.id));
          expect(rowA?.compiled_truth).toContain('Public alpha');
          expect(Number(rowB?.id)).toBe(Number(origX!.id));
          expect(rowB?.vis).toBe('private');
          await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/b', source_id: sourceId })).rejects.toThrow('Page not found');
        }
      }
    }, 150_000);

    test('conflicting ID veto never auto-promotes, full live-destination holds durably, and origin_unknown clears cleanly', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const body = Array.from({ length: 10 }, (_, i) => `Line ${i} of confidential document for acme-example.`).join('\n');

      // 1) hold a->b, fix config, commit inexact b->c with conflicting frontmatter.id -> next sync must NEVER auto-promote a->c.
      {
        const { sourceId, repo, home } = await makeClassicSource('p9-ov6-id-conflict');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Doc A', 'id: doc-a-id', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed a');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);
        const [origA] = await engine.executeRaw<{ id: number | string }>(`SELECT id FROM pages WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n  db_tracked:\n    - meetings/\n');
        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'invalid config move a->b');
        await runClassicSync(home, { repoPath: repo, sourceId });

        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        git(repo, 'mv', 'meetings/b.md', 'meetings/c.md');
        writeMd(repo, 'meetings/c.md', 'Doc A', 'id: doc-different-id', `${body}\nSmall change with different id.`);
        git(repo, 'add', '-f', 'meetings/c.md');
        commitAll(repo, 'fix config and commit conflicting-id b->c');

        await runClassicSync(home, { repoPath: repo, sourceId });
        await runClassicSync(home, { repoPath: repo, sourceId });

        const [rowA] = await engine.executeRaw<{ id: number | string }>(
          `SELECT id FROM pages WHERE source_id = $1 AND slug = 'meetings/a' AND deleted_at IS NULL`,
          [sourceId],
        );
        const [rowC] = await engine.executeRaw<{ id: number | string }>(
          `SELECT id FROM pages WHERE source_id = $1 AND slug = 'meetings/c' AND deleted_at IS NULL`,
          [sourceId],
        );
        expect(Number(rowA?.id)).toBe(Number(origA!.id));
        if (rowC) {
          expect(Number(rowC.id)).not.toBe(Number(origA!.id));
          await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');
        }
      }

      // 2) live public b + private no-ID a -> git rm b; git mv a b -> two sync --full runs must never overwrite public b with private a.
      {
        const { sourceId, repo, home } = await makeClassicSource('p9-ov7-full-collision-2runs');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Private A', '', 'SECRET_PAYLOAD_FROM_A');
        writeMd(repo, 'meetings/b.md', 'Public B', '', 'ORIGINAL_PUBLIC_B');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'seed a and b');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        git(repo, 'rm', '-q', 'meetings/b.md');
        commitAll(repo, 'remove b file while keeping db_only b live');
        await runClassicSync(home, { repoPath: repo, sourceId });

        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'move private a onto live public b');

        await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        await runClassicSync(home, { repoPath: repo, sourceId, full: true });

        const pubB = await operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/b', source_id: sourceId }) as { compiled_truth?: string };
        expect(pubB.compiled_truth).toContain('ORIGINAL_PUBLIC_B');
        expect(pubB.compiled_truth).not.toContain('SECRET_PAYLOAD_FROM_A');
      }

      // 3) origin_unknown hold from live_destination clears when a is soft-deleted (and moves a->b when b is soft-deleted).
      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p9-rt5-clear-del-a-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Note A', '', 'Body from A');
        writeMd(repo, 'meetings/b.md', 'Note B', '', 'Body from B');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'seed a and b');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        git(repo, 'rm', '-q', 'meetings/b.md');
        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'move a onto live b');
        await runClassicSync(home, { repoPath: repo, sourceId, full });

        // Soft-delete origin a -> hold on b must clear and subsequent edits to b must sync!
        await engine.deletePage('meetings/a', { sourceId });
        writeMd(repo, 'meetings/b.md', 'Note B Updated', '', 'UPDATED_AFTER_DELETE_A');
        git(repo, 'add', '-f', 'meetings/b.md');
        commitAll(repo, 'edit b after deleting a');
        await runClassicSync(home, { repoPath: repo, sourceId, full });

        const [rowB] = await engine.executeRaw<{ compiled_truth: string }>(
          `SELECT compiled_truth FROM pages WHERE source_id = $1 AND slug = 'meetings/b' AND deleted_at IS NULL`,
          [sourceId],
        );
        expect(rowB?.compiled_truth).toContain('UPDATED_AFTER_DELETE_A');
        const holdsAfter = await readGitSourceHolds(engine, { sourceIds: [sourceId] });
        expect((holdsAfter[0]?.holds ?? []).some(h => h.path === 'meetings/b.md')).toBe(false);
      }
    }, 150_000);

    test('--exclude preserves held destinations, composes intermediate moves, and matches scope-relative paths under --src-subpath', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const body = Array.from({ length: 8 }, (_, i) => `Private note body ${i} for acme-example.`).join('\n');

      // 1) hold a->b, fix config, sync --full --exclude meetings/b.md, then sync --full without --exclude -> a moves to b keeping private.
      {
        const { sourceId, repo, home } = await makeClassicSource('p9-ov8-exclude-held');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Held Exc', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed a');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);
        const [orig] = await engine.executeRaw<{ id: number | string }>(`SELECT id FROM pages WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n  db_tracked:\n    - meetings/\n');
        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'invalid config move a->b');
        await runClassicSync(home, { repoPath: repo, sourceId });

        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        commitAll(repo, 'fix config');
        await runClassicSync(home, { repoPath: repo, sourceId, full: true, exclude: ['meetings/b.md'] });
        const holdsAfterExc = await readGitSourceHolds(engine, { sourceIds: [sourceId] });
        expect((holdsAfterExc[0]?.holds ?? []).some(h => h.path === 'meetings/b.md')).toBe(true);

        await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        const [rowB] = await engine.executeRaw<{ id: number | string; vis: string | null }>(
          `SELECT id, frontmatter->>'visibility' AS vis FROM pages WHERE source_id = $1 AND slug = 'meetings/b' AND deleted_at IS NULL`,
          [sourceId],
        );
        expect(Number(rowB?.id)).toBe(Number(orig!.id));
        expect(rowB?.vis).toBe('private');
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/b', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // 2) multi-batch commit a->b + stage b->c with --full --exclude meetings/b.md -> a moves to c keeping private.
      {
        const { sourceId, repo, home } = await makeClassicSource('p9-ov9-exclude-mid-multi');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Multi Mid Exc', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed a');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);
        const [orig] = await engine.executeRaw<{ id: number | string }>(`SELECT id FROM pages WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'move a->b');
        git(repo, 'mv', 'meetings/b.md', 'meetings/c.md');

        await runClassicSync(home, { repoPath: repo, sourceId, full: true, exclude: ['meetings/b.md'] });
        const [rowC] = await engine.executeRaw<{ id: number | string; vis: string | null }>(
          `SELECT id, frontmatter->>'visibility' AS vis FROM pages WHERE source_id = $1 AND slug = 'meetings/c' AND deleted_at IS NULL`,
          [sourceId],
        );
        expect(Number(rowC?.id)).toBe(Number(orig!.id));
        expect(rowC?.vis).toBe('private');
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // 3) single-batch chain b->c + a->b with --exclude meetings/b.md -> c keeps b's private label in full and incremental.
      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p9-rt6-exclude-chain-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Chain A', '', 'Distinct alpha text.');
        writeMd(repo, 'meetings/b.md', 'Chain B', '', 'Distinct private beta text.');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'seed chain');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/b'`, [sourceId]);

        git(repo, 'mv', 'meetings/b.md', 'meetings/c.md');
        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'chain b->c and a->b');

        await runClassicSync(home, { repoPath: repo, sourceId, full, exclude: ['meetings/b.md'] });
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // 4) Scoped --src-subpath src (git-root mode) with scope-relative --exclude meetings/* matches src/meetings/b.md consistently.
      {
        const { sourceId, repo, home } = await makeClassicSource('p9-exclude-subpath');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - src/meetings/\n');
        writeMd(repo, 'src/meetings/a.md', 'Scoped Exc', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'src/meetings/a.md');
        commitAll(repo, 'seed scoped');
        await runClassicSync(home, { repoPath: repo, sourceId, srcSubpath: 'src' });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'src/meetings/a'`, [sourceId]);

        git(repo, 'mv', 'src/meetings/a.md', 'src/meetings/b.md');
        commitAll(repo, 'move scoped a->b');
        await runClassicSync(home, { repoPath: repo, sourceId, srcSubpath: 'src', full: true, exclude: ['meetings/*'] });
        expect(await liveSlugs(engine, sourceId)).toContain('src/meetings/a');
        expect(await liveSlugs(engine, sourceId)).not.toContain('src/meetings/b');
      }
    }, 150_000);

    test('exact access-policy label merge (scalar/empty readable_by, access: restricted) and live-destination move-back inheritance', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;

      // 1) scalar readable_by: 'alice-example' survives out-of-Git move+edit.
      {
        const { sourceId, repo, home } = await makeClassicSource('p9-ov10-scalar-readers');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeFileSync(join(repo, '.gitignore'), 'meetings/\n');
        writeMd(repo, 'meetings/r1.md', 'Scalar Readers', 'id: r-scalar-1', 'Secret body for alice only.');
        commitAll(repo, 'seed config');
        await runClassicSync(home, { repoPath: repo, sourceId, full: true, includeGitignored: true });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"readable_by":"alice-example"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/r1'`, [sourceId]);

        unlinkSync(join(repo, 'meetings/r1.md'));
        writeMd(repo, 'meetings/r2.md', 'Scalar Readers', 'id: r-scalar-1', 'Edited secret body for alice only.');
        await runClassicSync(home, { repoPath: repo, sourceId, full: true, includeGitignored: true });

        const r2 = await engine.getPage('meetings/r2', { sourceId });
        expect(readersAllow(r2?.frontmatter, ['member:alice-example'])).toBe(true);
        expect(readersAllow(r2?.frontmatter, ['member:bob-example'])).toBe(false);
        expect(readersAllow(r2?.frontmatter, [])).toBe(false);
      }

      // 2) empty deny-all readable_by: [] survives out-of-Git move+edit.
      {
        const { sourceId, repo, home } = await makeClassicSource('p9-ov10-empty-readers');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeFileSync(join(repo, '.gitignore'), 'meetings/\n');
        writeMd(repo, 'meetings/e1.md', 'Deny All', 'id: r-empty-1', 'Deny all body.');
        commitAll(repo, 'seed config');
        await runClassicSync(home, { repoPath: repo, sourceId, full: true, includeGitignored: true });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"readable_by":[]}'::jsonb WHERE source_id = $1 AND slug = 'meetings/e1'`, [sourceId]);

        unlinkSync(join(repo, 'meetings/e1.md'));
        writeMd(repo, 'meetings/e2.md', 'Deny All', 'id: r-empty-1', 'Edited deny all body.');
        await runClassicSync(home, { repoPath: repo, sourceId, full: true, includeGitignored: true });

        const e2 = await engine.getPage('meetings/e2', { sourceId });
        expect(readersAllow(e2?.frontmatter, ['member:alice-example'])).toBe(false);
        expect(readersAllow(e2?.frontmatter, [])).toBe(false);
      }

      // 3) older access: restricted wins over newer access: public (and over visibility: public).
      {
        const { sourceId, repo, home } = await makeClassicSource('p9-ov10-access-restricted');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeFileSync(join(repo, '.gitignore'), 'meetings/\n');
        writeMd(repo, 'meetings/p1.md', 'Alias Restricted', 'id: alias-chain-1', 'V1 secret.');
        commitAll(repo, 'seed config');
        await runClassicSync(home, { repoPath: repo, sourceId, full: true, includeGitignored: true });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"access":"restricted"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/p1'`, [sourceId]);

        unlinkSync(join(repo, 'meetings/p1.md'));
        writeMd(repo, 'meetings/p2.md', 'Alias Restricted', 'id: alias-chain-1', 'V2 edit.');
        await runClassicSync(home, { repoPath: repo, sourceId, full: true, includeGitignored: true });
        await engine.executeRaw(`UPDATE pages SET frontmatter = (frontmatter - 'visibility') || '{"access":"public"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/p2'`, [sourceId]);

        unlinkSync(join(repo, 'meetings/p2.md'));
        writeMd(repo, 'meetings/p3.md', 'Alias Restricted', 'id: alias-chain-1', 'V3 edit.');
        await runClassicSync(home, { repoPath: repo, sourceId, full: true, includeGitignored: true });
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/p3', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // 4) repeated move back onto retained live public a inherits b's DB-private label.
      {
        const { sourceId, repo, home } = await makeClassicSource('p9-ov11-live-return');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeFileSync(join(repo, '.gitignore'), 'meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Return Note', 'id: return-id-1', 'Initial public text.');
        commitAll(repo, 'seed config');
        await runClassicSync(home, { repoPath: repo, sourceId, full: true, includeGitignored: true });

        // Move+edit a -> b, mark b DB-private, then move+edit b -> a with same ID.
        unlinkSync(join(repo, 'meetings/a.md'));
        writeMd(repo, 'meetings/b.md', 'Return Note', 'id: return-id-1', 'Private notes drafted at b.');
        await runClassicSync(home, { repoPath: repo, sourceId, full: true, includeGitignored: true });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/b'`, [sourceId]);

        unlinkSync(join(repo, 'meetings/b.md'));
        writeMd(repo, 'meetings/a.md', 'Return Note', 'id: return-id-1', 'CONFIDENTIAL_MOVED_BACK_TO_A');
        await runClassicSync(home, { repoPath: repo, sourceId, full: true, includeGitignored: true });

        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/a', source_id: sourceId })).rejects.toThrow('Page not found');
      }
    }, 150_000);
    test('disappearing db_only page never grants readable_by to or hides an unrelated new page added in the same commit', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;

      // 1) Disappearing readable_by page + unrelated new note in SAME commit: unrelated note must NOT inherit bob-example grant.
      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p10-ov1-no-grant-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/secret-bob.md', 'Bob Meeting', '', 'Confidential alpha discussion for acme-example quarter one.');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/secret-bob.md');
        commitAll(repo, 'seed bob note');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(
          `UPDATE pages SET frontmatter = frontmatter || '{"readable_by":["member:bob-example"]}'::jsonb WHERE source_id = $1 AND slug = 'meetings/secret-bob'`,
          [sourceId],
        );

        git(repo, 'rm', '-q', 'meetings/secret-bob.md');
        writeMd(repo, 'meetings/unrelated-note.md', 'Unrelated Garden Log', '', 'Completely unrelated gardening notes about tomatoes and basil.');
        git(repo, 'add', '-f', 'meetings/unrelated-note.md');
        commitAll(repo, 'remove bob note and add unrelated note');
        await runClassicSync(home, { repoPath: repo, sourceId, full });

        const unrelated = await engine.getPage('meetings/unrelated-note', { sourceId });
        expect(unrelated).not.toBeNull();
        expect(unrelated?.frontmatter?.readable_by).toBeUndefined();
        expect(unrelated?.frontmatter?.visibility).toBeUndefined();
      }

      // 2) Disappearing visibility:private page + unrelated public note in SAME commit: unrelated note stays remotely readable.
      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p10-ov1-no-hide-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/priv-old.md', 'Old Private', '', 'Highly confidential board memo about fund-a projections.');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/priv-old.md');
        commitAll(repo, 'seed priv');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(
          `UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/priv-old'`,
          [sourceId],
        );

        git(repo, 'rm', '-q', 'meetings/priv-old.md');
        writeMd(repo, 'meetings/public-new.md', 'Public Changelog', '', 'Public release notes describing bicycle routes across oakland.');
        git(repo, 'add', '-f', 'meetings/public-new.md');
        commitAll(repo, 'remove priv and add unrelated public');
        await runClassicSync(home, { repoPath: repo, sourceId, full });

        const pub = await operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/public-new', source_id: sourceId }) as { compiled_truth?: string };
        expect(pub.compiled_truth).toContain('bicycle routes');
      }
    }, 150_000);

    test('non-vacated copy across batches on --full, tracked M+A with --working-tree, and unstaged move to untracked file keep privacy', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const body = Array.from({ length: 12 }, (_, i) => `Private confidential line ${i} for acme-example.`).join('\n');

      // 1) --full across batches: commit a->b, untrack but keep/edit b, stage identical c -> c must stay private.
      {
        const { sourceId, repo, home } = await makeClassicSource('p10-ov2-full-copy');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Alpha Priv', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed a');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'commit a->b');
        copyFileSync(join(repo, 'meetings/b.md'), join(repo, 'meetings/c.md'));
        git(repo, 'rm', '--cached', '-q', 'meetings/b.md');
        writeMd(repo, 'meetings/b.md', 'Alpha Priv Edited', '', `${body}\nEdited local copy at b.`);
        git(repo, 'add', '-f', 'meetings/c.md');

        await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // 2) Tracked M b + A c with --working-tree after committed a->b -> c must stay private.
      {
        const { sourceId, repo, home } = await makeClassicSource('p10-ov2-wt-tracked-ma');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Tracked Copy', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed a');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'commit a->b');
        copyFileSync(join(repo, 'meetings/b.md'), join(repo, 'meetings/c.md'));
        writeMd(repo, 'meetings/b.md', 'Tracked Copy Edited', '', `${body}\nEdited b.`);
        git(repo, 'add', '-f', 'meetings/b.md', 'meetings/c.md');

        await runClassicSync(home, { repoPath: repo, sourceId, workingTree: true });
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // 3) Plain unstaged move to untracked c on --full -> a moves to c keeping page ID and privacy.
      {
        const { sourceId, repo, home } = await makeClassicSource('p10-ov2-untracked');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Unstaged Move', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed a');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);
        const [orig] = await engine.executeRaw<{ id: number | string }>(`SELECT id FROM pages WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        renameSync(join(repo, 'meetings/a.md'), join(repo, 'meetings/c.md'));
        await runClassicSync(home, { repoPath: repo, sourceId, full: true });

        const [rowC] = await engine.executeRaw<{ id: number | string; vis: string | null }>(
          `SELECT id, frontmatter->>'visibility' AS vis FROM pages WHERE source_id = $1 AND slug = 'meetings/c' AND deleted_at IS NULL`,
          [sourceId],
        );
        expect(Number(rowC?.id)).toBe(Number(orig!.id));
        expect(rowC?.vis).toBe('private');
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');
      }
    }, 150_000);

    test('Unicode 64 KiB byte cap, cross-paired ties, incremental replaced-file downgrade, and swaps keep privacy', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;

      // 1) Unicode >64 KiB bytes / <64K UTF-16 code units copy+edit keeps c private.
      {
        const { sourceId, repo, home } = await makeClassicSource('p10-ov3-unicode-64k');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        const cjkBody = '漢字仮 '.repeat(6500) + 'z '.repeat(18000);
        writeMd(repo, 'meetings/u.md', 'Unicode Secret', '', cjkBody);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/u.md');
        commitAll(repo, 'seed unicode');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/u'`, [sourceId]);

        copyFileSync(join(repo, 'meetings/u.md'), join(repo, 'meetings/u-copy.md'));
        writeMd(repo, 'meetings/u.md', 'Unicode Secret', '', `${cjkBody} extra`);
        git(repo, 'add', '-f', 'meetings/u.md', 'meetings/u-copy.md');
        commitAll(repo, 'copy unicode and edit original');
        await runClassicSync(home, { repoPath: repo, sourceId });

        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/u-copy', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // 2) Cross-paired tie (M b, M d identical old/new + R075 a->c) never publishes private text at c, b, or d.
      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p10-ov4-cross-tie-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        const hdr = 'Common Header\nLine one shared\nLine two shared\nLine three shared\n';
        writeMd(repo, 'meetings/a.md', 'Doc', '', `${hdr}SECRET_ALPHA_TEXT`);
        writeMd(repo, 'meetings/b.md', 'Doc', '', `${hdr}SECRET_BETA_TEXT`);
        writeMd(repo, 'meetings/d.md', 'Doc', '', `${hdr}SECRET_BETA_TEXT`);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md', 'meetings/b.md', 'meetings/d.md');
        commitAll(repo, 'seed cross tie');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug IN ('meetings/a','meetings/b')`, [sourceId]);

        git(repo, 'rm', '-q', 'meetings/a.md');
        writeMd(repo, 'meetings/b.md', 'Doc', '', `${hdr}SECRET_ALPHA_TEXT`);
        writeMd(repo, 'meetings/d.md', 'Doc', '', `${hdr}SECRET_ALPHA_TEXT`);
        writeMd(repo, 'meetings/c.md', 'Doc', '', `${hdr}SECRET_BETA_TEXT`);
        git(repo, 'add', '-f', 'meetings/b.md', 'meetings/d.md', 'meetings/c.md');
        commitAll(repo, 'cross-paired tie');
        await runClassicSync(home, { repoPath: repo, sourceId, full });

        // c must NOT be published remotely (held ambiguous); public d must NOT be overwritten with private a's SECRET_ALPHA_TEXT.
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');
        const gotD = await operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/d', source_id: sourceId }).catch(() => null) as { compiled_truth?: string } | null;
        if (gotD?.compiled_truth) expect(gotD.compiled_truth).not.toContain('SECRET_ALPHA_TEXT');
      }

      // 3) Incremental git mv -f a c + edit + changed title onto existing public c keeps c private.
      {
        const { sourceId, repo, home } = await makeClassicSource('p10-rt4-inc-repl');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        const body = Array.from({ length: 10 }, (_, i) => `Private secret line ${i} from alpha.`).join('\n');
        writeMd(repo, 'meetings/a.md', 'Alpha Title', '', body);
        writeMd(repo, 'meetings/c.md', 'Public C', '', 'Public text originally at c.');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md', 'meetings/c.md');
        commitAll(repo, 'seed a and c');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        git(repo, 'mv', '-f', 'meetings/a.md', 'meetings/c.md');
        writeMd(repo, 'meetings/c.md', 'Completely Different Title', '', `${body}\nAppended secret line.`);
        git(repo, 'add', '-f', 'meetings/c.md');
        commitAll(repo, 'replace c with edited a');
        await runClassicSync(home, { repoPath: repo, sourceId });

        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // 4) Plain swap a <-> b (small AND large, incremental AND full) never publishes private a.
      for (const size of ['small', 'large'] as const) {
        for (const full of [false, true]) {
          const { sourceId, repo, home } = await makeClassicSource(`p10-rt4-swap-${size}-${full}`);
          writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
          const aBody = size === 'small' ? 'SECRET_ALPHA_SMALL_PAYLOAD one two three.' : Array.from({ length: 20 }, (_, i) => `SECRET_ALPHA_LARGE line ${i} confidential.`).join('\n');
          const bBody = size === 'small' ? 'PUBLIC_BETA_SMALL_PAYLOAD four five six.' : Array.from({ length: 20 }, (_, i) => `PUBLIC_BETA_LARGE line ${i} ordinary.`).join('\n');
          writeMd(repo, 'meetings/a.md', 'Alpha Swap', '', aBody);
          writeMd(repo, 'meetings/b.md', 'Beta Swap', '', bBody);
          git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md', 'meetings/b.md');
          commitAll(repo, 'seed swap');
          await runClassicSync(home, { repoPath: repo, sourceId });
          await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

          writeMd(repo, 'meetings/a.md', 'Beta Swap', '', bBody);
          writeMd(repo, 'meetings/b.md', 'Alpha Swap', '', aBody);
          git(repo, 'add', '-f', 'meetings/a.md', 'meetings/b.md');
          commitAll(repo, 'swap a and b');
          await runClassicSync(home, { repoPath: repo, sourceId, full });

          const gotB = await operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/b', source_id: sourceId }).catch(() => null) as { compiled_truth?: string } | null;
          if (gotB?.compiled_truth) expect(gotB.compiled_truth).not.toContain('SECRET_ALPHA');
        }
      }
    }, 150_000);

    test('renaming a held live_destination or ambiguous tie file keeps it held and never publishes private text', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;

      // 1) Live collision a->b (held) then git mv b c: public b stays intact, c is held and NOT remotely readable.
      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p10-rt1-live-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Priv A', '', 'SECRET_FROM_A_PAYLOAD');
        writeMd(repo, 'meetings/b.md', 'Pub B', '', 'ORIGINAL_PUBLIC_B_TEXT');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'seed a and b');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        git(repo, 'rm', '-q', 'meetings/b.md');
        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'collide a onto b');
        await runClassicSync(home, { repoPath: repo, sourceId });

        git(repo, 'mv', 'meetings/b.md', 'meetings/c.md');
        commitAll(repo, 'rename held b to c');
        await runClassicSync(home, { repoPath: repo, sourceId, full });

        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');
        const pubB = await operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/b', source_id: sourceId }) as { compiled_truth?: string };
        expect(pubB.compiled_truth).toContain('ORIGINAL_PUBLIC_B_TEXT');
        expect(pubB.compiled_truth).not.toContain('SECRET_FROM_A_PAYLOAD');
        const holdsAfter = await readGitSourceHolds(engine, { sourceIds: [sourceId] });
        expect((holdsAfter[0]?.holds ?? []).some(h => h.path === 'meetings/c.md')).toBe(true);
      }

      // 2) Ambiguous tie t1(private)/t2(public)->m, then git mv m n: n stays held and NOT remotely readable.
      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p10-rt1-rename-tie-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/t1.md', 'Tie', '', 'red orange yellow green blue indigo violet SECRET_TIE_ONE');
        writeMd(repo, 'meetings/t2.md', 'Tie', '', 'red orange yellow green blue indigo violet PUBLIC_TIE_TWO');
        writeMd(repo, 'meetings/m.md', 'Dest', '', 'north south east west up down left right initial');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/t1.md', 'meetings/t2.md', 'meetings/m.md');
        commitAll(repo, 'seed tie');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/t1'`, [sourceId]);

        git(repo, 'rm', '-q', 'meetings/t1.md', 'meetings/t2.md');
        writeMd(repo, 'meetings/m.md', 'Tie', '', 'red orange yellow green blue indigo violet SHARED_SECRET_THREE');
        git(repo, 'add', '-f', 'meetings/m.md');
        commitAll(repo, 'tie onto m');
        await runClassicSync(home, { repoPath: repo, sourceId });

        git(repo, 'mv', 'meetings/m.md', 'meetings/n.md');
        commitAll(repo, 'move held m to n');
        await runClassicSync(home, { repoPath: repo, sourceId, full });

        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/n', source_id: sourceId })).rejects.toThrow('Page not found');
      }
    }, 150_000);

    test('deleting one tied origin or deleting live_destination origin without editing file never publishes private text', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;

      // 1) Multi-origin private tie t1/t2 -> m (public): soft-delete the recorded origin first, then the other; m must NEVER publish private text.
      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p10-rt2-tie-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/t1.md', 'Tie', '', 'alpha beta gamma delta epsilon zeta eta SECRET_T1');
        writeMd(repo, 'meetings/t2.md', 'Tie', '', 'alpha beta gamma delta epsilon zeta eta SECRET_T2');
        writeMd(repo, 'meetings/m.md', 'Public M', '', 'north south east west up down left right ORIGINAL_M');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/t1.md', 'meetings/t2.md', 'meetings/m.md');
        commitAll(repo, 'seed ties');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug IN ('meetings/t1','meetings/t2')`, [sourceId]);

        git(repo, 'rm', '-q', 'meetings/t1.md', 'meetings/t2.md');
        writeMd(repo, 'meetings/m.md', 'Tie', '', 'alpha beta gamma delta epsilon zeta eta SECRET_MERGED');
        git(repo, 'add', '-f', 'meetings/m.md');
        commitAll(repo, 'ambiguous tie onto public m');
        await runClassicSync(home, { repoPath: repo, sourceId });

        const holdsInit = (await readGitSourceHolds(engine, { sourceIds: [sourceId] }))[0]?.holds ?? [];
        const mHold = holdsInit.find(h => h.path === 'meetings/m.md');
        expect(mHold).toBeDefined();
        const recordedSlug = mHold?.meta.rename_from?.slug ?? 'meetings/t2';
        const otherSlug = recordedSlug === 'meetings/t1' ? 'meetings/t2' : 'meetings/t1';

        // Delete the recorded origin and trigger a sync (with an unrelated ping commit for incremental) -> other origin is still live, so m stays protected!
        await engine.deletePage(recordedSlug, { sourceId });
        writeMd(repo, 'notes/ping-1.md', 'Ping 1', '', 'Unrelated ping 1.');
        git(repo, 'add', '-f', 'notes/ping-1.md');
        commitAll(repo, 'ping 1');
        await runClassicSync(home, { repoPath: repo, sourceId, full });
        const gotM1 = await operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/m', source_id: sourceId }).catch(() => null) as { compiled_truth?: string } | null;
        if (gotM1?.compiled_truth) expect(gotM1.compiled_truth).not.toContain('SECRET_MERGED');

        // Delete the second origin too -> even when all tied origins are soft-deleted, m must NEVER publish SECRET_MERGED!
        await engine.deletePage(otherSlug, { sourceId });
        writeMd(repo, 'notes/ping-2.md', 'Ping 2', '', 'Unrelated ping 2.');
        git(repo, 'add', '-f', 'notes/ping-2.md');
        commitAll(repo, 'ping 2');
        await runClassicSync(home, { repoPath: repo, sourceId, full });
        const gotM2 = await operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/m', source_id: sourceId }).catch(() => null) as { compiled_truth?: string } | null;
        if (gotM2?.compiled_truth) expect(gotM2.compiled_truth).not.toContain('SECRET_MERGED');
      }

      // 2) Live collision a(private)->b(public): soft-delete a WITHOUT editing b -> public b is NOT overwritten with private a.
      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p10-rt2-uned-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Priv A', '', 'SECRET_A_UNEDITED');
        writeMd(repo, 'meetings/b.md', 'Pub B', '', 'ORIGINAL_B_KEPT');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'seed');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        git(repo, 'rm', '-q', 'meetings/b.md');
        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'collide a onto b');
        await runClassicSync(home, { repoPath: repo, sourceId, full });

        await engine.deletePage('meetings/a', { sourceId });
        writeMd(repo, 'notes/ping-b.md', 'Ping B', '', 'Unrelated ping b.');
        git(repo, 'add', '-f', 'notes/ping-b.md');
        commitAll(repo, 'ping b');
        await runClassicSync(home, { repoPath: repo, sourceId, full });

        const gotB = await operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/b', source_id: sourceId }).catch(() => null) as { compiled_truth?: string } | null;
        if (gotB?.compiled_truth) {
          expect(gotB.compiled_truth).not.toContain('SECRET_A_UNEDITED');
          expect(gotB.compiled_truth).toContain('ORIGINAL_B_KEPT');
        }
      }
    }, 150_000);

    test('--exclude preserves existing holds on incremental sync and retains fresh/chained rename protection for the next unexcluded sync', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const body = Array.from({ length: 10 }, (_, i) => `Private excluded note line ${i} for acme-example.`).join('\n');

      // 1) Existing a->b storage hold + incremental sync --exclude meetings/b.md -> hold preserved; later sync moves a->b keeping private.
      {
        const { sourceId, repo, home } = await makeClassicSource('p10-rt3-inc-exc');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Inc Exc Hold', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n  db_tracked:\n    - meetings/\n');
        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'invalid config move');
        await runClassicSync(home, { repoPath: repo, sourceId });

        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        commitAll(repo, 'fix config');
        await runClassicSync(home, { repoPath: repo, sourceId, exclude: ['meetings/b.md'] });
        const holdsAfterExc = await readGitSourceHolds(engine, { sourceIds: [sourceId] });
        expect((holdsAfterExc[0]?.holds ?? []).some(h => h.path === 'meetings/b.md')).toBe(true);

        await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/b', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // 2) Fresh git mv a b + sync --exclude meetings/b.md (incremental AND full), then unexcluded sync --full -> b stays private.
      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p10-rt3-fresh-exclude-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Fresh Exc', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);
        const [orig] = await engine.executeRaw<{ id: number | string }>(`SELECT id FROM pages WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'move a->b');
        await runClassicSync(home, { repoPath: repo, sourceId, full, exclude: ['meetings/b.md'] });
        expect(await liveSlugs(engine, sourceId)).not.toContain('meetings/b');

        await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        const [rowB] = await engine.executeRaw<{ id: number | string; vis: string | null }>(
          `SELECT id, frontmatter->>'visibility' AS vis FROM pages WHERE source_id = $1 AND slug = 'meetings/b' AND deleted_at IS NULL`,
          [sourceId],
        );
        expect(Number(rowB?.id)).toBe(Number(orig!.id));
        expect(rowB?.vis).toBe('private');
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/b', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // 3) Chained existing hold a->b, fix config, commit b->c, sync --exclude c, then edit c + sync -> c keeps a's page ID & privacy.
      {
        const { sourceId, repo, home } = await makeClassicSource('p10-rt3-chained-exclude');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Chain Exc', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n  db_tracked:\n    - meetings/\n');
        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'invalid config a->b');
        await runClassicSync(home, { repoPath: repo, sourceId });

        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        git(repo, 'mv', 'meetings/b.md', 'meetings/c.md');
        commitAll(repo, 'fix config and move b->c');
        await runClassicSync(home, { repoPath: repo, sourceId, exclude: ['meetings/c.md'] });

        writeMd(repo, 'meetings/c.md', 'Chain Exc', '', `${body}\nMinor edit at c.`);
        git(repo, 'add', '-f', 'meetings/c.md');
        commitAll(repo, 'edit c');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');
      }
    }, 150_000);

    test('sync.holds=fail never auto-skips protected collisions, full replay noop checks DB revision, and unreadable-tree exit keeps failed-chain holds', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const body = Array.from({ length: 10 }, (_, i) => `Protected body line ${i} for acme-example.`).join('\n');

      // 1) sync.holds=fail on live_destination must NEVER auto-skip after 5 syncs or bypass via --skip-failed.
      await engine.setConfig('sync.holds', 'fail');
      try {
        const { sourceId, repo, home } = await makeClassicSource('p10-rt5-no-autoskip');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Priv A', '', 'SECRET_NO_AUTOSKIP');
        writeMd(repo, 'meetings/b.md', 'Pub B', '', 'PUBLIC_B_INTACT');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'seed');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        git(repo, 'rm', '-q', 'meetings/b.md');
        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'collide a onto b');

        for (let i = 0; i < 4; i++) {
          const r = await runClassicSync(home, { repoPath: repo, sourceId });
          expect(r.status).toBe('blocked_by_failures');
        }
        const skipped = await runClassicSync(home, { repoPath: repo, sourceId, skipFailed: true });
        expect(skipped.status).toBe('blocked_by_failures');

        await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        const pubB = await operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/b', source_id: sourceId }) as { compiled_truth?: string };
        expect(pubB.compiled_truth).toContain('PUBLIC_B_INTACT');
        expect(pubB.compiled_truth).not.toContain('SECRET_NO_AUTOSKIP');
      } finally {
        await engine.executeRaw(`DELETE FROM config WHERE key = 'sync.holds'`);
      }

      // 2) interrupted full replay moves a->b, user edits b in DB before retry -> retry must NOT overwrite newer DB edit.
      await engine.setConfig('sync.holds', 'fail');
      try {
        const { sourceId, repo, home } = await makeClassicSource('p10-ov9-noop-revision');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Rev Guard', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        writeFileSync(join(repo, 'broken.md'), '---\ntitle: [unclosed\n---\nBody\n');
        git(repo, 'add', '-f', 'broken.md');
        commitAll(repo, 'valid move plus broken file');
        const firstTry = await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        expect(firstTry.status).toBe('blocked_by_failures');

        // Edit b in DB (bumps knowledge_revision and changes compiled_truth) before fixing broken.md and retrying.
        await engine.executeRaw(
          `UPDATE pages SET compiled_truth = 'NEWER_DB_EDIT_MUST_SURVIVE', knowledge_revision = gen_random_uuid() WHERE source_id = $1 AND slug = 'meetings/b'`,
          [sourceId],
        );
        writeMd(repo, 'broken.md', 'Fixed Broken', '', 'Fixed body.');
        git(repo, 'add', '-f', 'broken.md');
        commitAll(repo, 'fix broken');
        await runClassicSync(home, { repoPath: repo, sourceId, full: true });

        const [rowB] = await engine.executeRaw<{ compiled_truth: string }>(
          `SELECT compiled_truth FROM pages WHERE source_id = $1 AND slug = 'meetings/b' AND deleted_at IS NULL`,
          [sourceId],
        );
        expect(rowB?.compiled_truth).toContain('NEWER_DB_EDIT_MUST_SURVIVE');
      } finally {
        await engine.executeRaw(`DELETE FROM config WHERE key = 'sync.holds'`);
      }

      // 3) unreadable-tree partial exit must NOT clear a failed chain's missing held origin b.
      if (typeof process.getuid === 'function' && process.getuid() !== 0) {
        const { sourceId, repo, home } = await makeClassicSource('p10-ov10-unr-hold');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Chain Partial', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n  db_tracked:\n    - meetings/\n');
        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'invalid config a->b');
        await runClassicSync(home, { repoPath: repo, sourceId });

        git(repo, 'mv', 'meetings/b.md', 'meetings/c.md');
        commitAll(repo, 'move held b->c while invalid');
        const unreadableDir = join(repo, 'locked-dir');
        mkdirSync(unreadableDir, { recursive: true });
        writeFileSync(join(unreadableDir, 'x.md'), '# Locked\n');
        chmodSync(unreadableDir, 0o000);
        try {
          await engine.setConfig('sync.holds', 'fail');
          const partialRes = await runClassicSync(home, { repoPath: repo, sourceId, workingTree: true });
          expect(partialRes.status).toBe('partial');
          const holdsAfter = await readGitSourceHolds(engine, { sourceIds: [sourceId] });
          expect((holdsAfter[0]?.holds ?? []).some(h => h.path === 'meetings/b.md')).toBe(true);
        } finally {
          chmodSync(unreadableDir, 0o755);
          await engine.executeRaw(`DELETE FROM config WHERE key = 'sync.holds'`);
        }
      }
    }, 150_000);

    test('streamed Markdown preserves inherited db_only privacy labels and pruned bookmark commit keeps moved private page protected', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;

      // 1) streamed Markdown (> PAGE_MAX_BYTES with pages.segmented_storage=on) inherits private label from deleted origin.
      const prevSeg = await engine.getConfig('pages.segmented_storage');
      await engine.setConfig('pages.segmented_storage', 'on');
      try {
        const { sourceId, repo, home } = await makeClassicSource('p10-ov11-streamed-md');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        const secretHead = Array.from({ length: 20 }, (_, i) => `Confidential executive briefing paragraph ${i} for acme-example.`).join('\n');
        writeMd(repo, 'meetings/a.md', 'Executive Briefing', '', secretHead);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed streamed source');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        // Delete a.md and add big-b.md > PAGE_MAX_BYTES containing secretHead at the start (diff is D+A because file expanded >24 MiB).
        git(repo, 'rm', '-q', 'meetings/a.md');
        const padLine = 'Detailed meeting archive paragraph describing quarterly engineering milestones and operational notes for acme-example.\n';
        const bigBody = `${secretHead}\n\n` + padLine.repeat(Math.ceil((PAGE_MAX_BYTES + 65536) / Buffer.byteLength(padLine)));
        writeMd(repo, 'meetings/big-b.md', 'Expanded Briefing', '', bigBody);
        git(repo, 'add', '-f', 'meetings/big-b.md');
        commitAll(repo, 'replace a with streamed >24 MiB big-b');
        await runClassicSync(home, { repoPath: repo, sourceId, full: true });

        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/big-b', source_id: sourceId })).rejects.toThrow('Page not found');
      } finally {
        if (prevSeg !== null && prevSeg !== undefined) await engine.setConfig('pages.segmented_storage', String(prevSeg));
        else await engine.executeRaw(`DELETE FROM config WHERE key = 'pages.segmented_storage'`);
      }

      // 2) pruned/amended old bookmark commit (unreachable last_commit) still keeps moved no-ID private page protected in both incremental and full sync.
      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p10-rt6-pruned-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        const body = Array.from({ length: 12 }, (_, i) => `Pruned anchor confidential line ${i} for acme-example.`).join('\n');
        writeMd(repo, 'meetings/a.md', 'Pruned Secret', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed pruned');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        git(repo, 'commit', '--amend', '-m', 'amended commit dropping old anchor');
        git(repo, 'reflog', 'expire', '--expire=now', '--all');
        git(repo, 'gc', '--prune=now');

        await runClassicSync(home, { repoPath: repo, sourceId, full });
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/b', source_id: sourceId })).rejects.toThrow('Page not found');
      }
    }, 180_000);
  });
}
