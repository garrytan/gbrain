/** Regression tests for #13034: classic sync storage.db_only (hardening). Synthetic fixtures only. */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { chmodSync, copyFileSync, mkdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { operationsByName } from '../src/core/operations.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { readGitSourceHolds } from '../src/core/persistence/sync-holds.ts';
import { openClassicDbOnlyEnv, type ClassicDbOnlyEnv, commitAll, git, liveSlugs, writeMd } from './helpers/classic-db-only-13034.ts';
import { testBackends } from './helpers/test-backends.ts';

for (const backend of testBackends()) {
  describe(`[${backend}] #13034 classic sync respects storage.db_only on delete paths (hardening)`, () => {
    let env: ClassicDbOnlyEnv;
    let engine: BrainEngine;
    let makeClassicSource: ClassicDbOnlyEnv['makeClassicSource'];
    let runClassicSync: ClassicDbOnlyEnv['runClassicSync'];

    beforeAll(async () => {
      env = await openClassicDbOnlyEnv(backend, 'hardening');
      engine = env.engine;
      makeClassicSource = env.makeClassicSource;
      runClassicSync = env.runClassicSync;
    }, 90_000);

    afterAll(async () => {
      if (env) await env.close();
    }, 60_000);

    test('excluded unrelated note sharing template ID or ~50% words never overwrites kept db_only page', async () => {
      for (const variant of ['tpl-id', 'half-words'] as const) {
        for (const mode of ['plain', 'edited', 'full'] as const) {
          const { sourceId, repo, home } = await makeClassicSource(`p13-n1-${variant}-${mode}`);
          writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
          const fm1 = variant === 'tpl-id' ? 'id: weekly-tpl-shared' : '';
          const body1 = variant === 'tpl-id'
            ? 'January hiring notes for alice-example.'
            : 'alpha beta gamma delta epsilon zeta canonical original payload';
          writeMd(repo, 'meetings/w1.md', 'Week One', fm1, body1);
          git(repo, 'add', '-f', 'gbrain.yml', 'meetings/w1.md');
          commitAll(repo, 'seed w1');
          await runClassicSync(home, { repoPath: repo, sourceId });
          await engine.executeRaw(
            `UPDATE pages SET compiled_truth = compiled_truth || E'\nDB_ONLY_CANONICAL_EDIT', frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/w1'`,
            [sourceId],
          );

          git(repo, 'rm', '-q', 'meetings/w1.md');
          const body2 = variant === 'tpl-id'
            ? 'February roadmap priorities for acme-example.'
            : 'alpha beta gamma delta epsilon zeta completely separate note';
          writeMd(repo, 'meetings/w2.md', 'Week Two', fm1, body2);
          git(repo, 'add', '-f', 'meetings/w2.md');
          commitAll(repo, 'rm w1 add w2');

          await runClassicSync(home, { repoPath: repo, sourceId, exclude: ['meetings/w2.md'] });

          if (mode === 'edited') {
            writeMd(repo, 'meetings/w2.md', 'Week Two Edited', fm1, `${body2}\nMinor tweak.`);
            git(repo, 'add', '-f', 'meetings/w2.md');
            commitAll(repo, 'edit w2');
            await runClassicSync(home, { repoPath: repo, sourceId });
          } else if (mode === 'full') {
            await runClassicSync(home, { repoPath: repo, sourceId, full: true });
          } else {
            await runClassicSync(home, { repoPath: repo, sourceId });
          }

          const w1 = await engine.getPage('meetings/w1', { sourceId });
          expect(w1).not.toBeNull();
          expect(w1?.compiled_truth).toContain('DB_ONLY_CANONICAL_EDIT');
        }
      }
    }, 180_000);

    test('excluded duplicate outside db_only keeps original page intact and preserves access labels', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const { sourceId, repo, home } = await makeClassicSource('p13-n2-exc-inherited');
      writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
      const body = Array.from({ length: 8 }, (_, i) => `Confidential inherited line ${i} for acme-example.`).join('\n');
      writeMd(repo, 'meetings/a.md', 'Secret Inherited', '', body);
      git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
      commitAll(repo, 'seed a');
      await runClassicSync(home, { repoPath: repo, sourceId });
      await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

      mkdirSync(join(repo, 'notes'), { recursive: true });
      git(repo, 'mv', 'meetings/a.md', 'notes/b0.md');
      commitAll(repo, 'move a->notes/b0');
      await runClassicSync(home, { repoPath: repo, sourceId });
      await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'notes/b0', source_id: sourceId })).rejects.toThrow('Page not found');

      git(repo, 'mv', 'notes/b0.md', 'notes/b.md');
      commitAll(repo, 'move b0->b');
      copyFileSync(join(repo, 'notes/b.md'), join(repo, 'notes/c.md'));
      git(repo, 'add', '-f', 'notes/c.md');
      await runClassicSync(home, { repoPath: repo, sourceId, full: true, exclude: ['notes/c.md'] });

      commitAll(repo, 'commit c');
      await runClassicSync(home, { repoPath: repo, sourceId, full: true });
      await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'notes/b', source_id: sourceId })).rejects.toThrow('Page not found');
      await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'notes/c', source_id: sourceId })).rejects.toThrow('Page not found');
    }, 150_000);

    test('private heading-only outline, 3-token edited note, and CJK note stay private after move + edit', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const cases = [
        {
          tag: 'outline',
          titleA: 'Outline Alpha',
          bodyA: Array.from({ length: 14 }, (_, i) => `## Confidential Section ${i + 1}`).join('\n\n'),
          titleB: 'Outline Beta',
          bodyB: Array.from({ length: 15 }, (_, i) => `## Confidential Section ${i + 1}`).join('\n\n'),
        },
        {
          tag: 'short3',
          titleA: 'Comp Alpha',
          bodyA: 'SECRET salary 250000',
          titleB: 'Comp Beta',
          bodyB: 'SECRET salary 260000',
        },
        {
          tag: 'cjk',
          titleA: '中文机密一',
          bodyA: '第一条内部财务机密记录。\n第二条员工薪酬方案摘要。',
          titleB: '中文机密二',
          bodyB: '第一条内部财务机密记录。\n第二条员工薪酬方案摘要补充说明。',
        },
      ];
      for (const c of cases) {
        for (const full of [false, true]) {
          const { sourceId, repo, home } = await makeClassicSource(`p13-n3-${c.tag}-${full}`);
          writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
          writeMd(repo, 'meetings/a.md', c.titleA, '', c.bodyA);
          git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
          commitAll(repo, 'seed');
          await runClassicSync(home, { repoPath: repo, sourceId });
          await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

          git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
          writeMd(repo, 'meetings/b.md', c.titleB, '', c.bodyB);
          git(repo, 'add', '-f', 'meetings/b.md');
          commitAll(repo, 'move and edit');
          await runClassicSync(home, { repoPath: repo, sourceId, full });

          await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/b', source_id: sourceId })).rejects.toThrow('Page not found');
        }
      }
    }, 180_000);

    test('deleted template-ID note never grants positive readable_by to unrelated note with same template id', async () => {
      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p13-ov1-tplid-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/m1.md', 'Comp Review', 'id: meeting-tpl', 'Private compensation figures for alice-example.');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/m1.md');
        commitAll(repo, 'seed m1');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"readable_by":["member:bob-example"]}'::jsonb WHERE source_id = $1 AND slug = 'meetings/m1'`, [sourceId]);

        git(repo, 'rm', '-q', 'meetings/m1.md');
        writeMd(repo, 'meetings/m2.md', 'Sprint Retro', 'id: meeting-tpl', 'Unrelated deployment velocity discussion for acme-example.');
        git(repo, 'add', '-f', 'meetings/m2.md');
        commitAll(repo, 'rm m1 add m2');
        await runClassicSync(home, { repoPath: repo, sourceId, full });

        const m2 = await engine.getPage('meetings/m2', { sourceId });
        expect(m2).not.toBeNull();
        expect(m2?.frontmatter?.readable_by).toBeUndefined();
      }
    }, 150_000);

    test('pruned-anchor protects source-root skip-worktree, template ID+3/4 body, and same-title template notes', async () => {
      // 1) source-root at docs/ with real git update-index --skip-worktree on docs/meetings/w1.md
      {
        const { sourceId, repo, scopeDir, home } = await makeClassicSource('p13-rt1-sparse-sub', 'docs');
        mkdirSync(join(scopeDir, 'meetings'), { recursive: true });
        writeFileSync(join(scopeDir, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(scopeDir, 'meetings/w1.md', 'Project Decision', '', 'Decision for project: postpone');
        git(repo, 'add', '-f', 'docs/gbrain.yml', 'docs/meetings/w1.md');
        commitAll(repo, 'seed sparse source-root');
        await runClassicSync(home, { repoPath: scopeDir, sourceId });

        git(repo, 'update-index', '--skip-worktree', 'docs/meetings/w1.md');
        unlinkSync(join(scopeDir, 'meetings/w1.md'));
        writeMd(scopeDir, 'meetings/w2.md', 'Project Decision', '', 'Decision for project: launch');
        git(repo, 'add', '-f', 'docs/meetings/w2.md');
        git(repo, 'commit', '--amend', '-m', 'pruned sparse add w2');
        git(repo, 'reflog', 'expire', '--expire=now', '--all');
        git(repo, 'gc', '--prune=now');

        await runClassicSync(home, { repoPath: scopeDir, sourceId, full: true });
        const w1 = await engine.getPage('meetings/w1', { sourceId });
        expect(w1).not.toBeNull();
        expect(w1?.compiled_truth).toContain('postpone');
      }

      // 2) template ID weekly-template + different titles + 3/4 shared words -> w1 never overwritten!
      {
        const { sourceId, repo, home } = await makeClassicSource('p13-rt1-tpl-3of4');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/w1.md', 'Week One', 'id: weekly-template', 'Decision for project: postpone');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/w1.md');
        commitAll(repo, 'seed w1');
        await runClassicSync(home, { repoPath: repo, sourceId });

        git(repo, 'rm', '-q', 'meetings/w1.md');
        commitAll(repo, 'untrack w1');
        await runClassicSync(home, { repoPath: repo, sourceId });

        writeMd(repo, 'meetings/w2.md', 'Week Two', 'id: weekly-template', 'Decision for project: launch');
        git(repo, 'add', '-f', 'meetings/w2.md');
        git(repo, 'commit', '--amend', '-m', 'pruned add w2');
        git(repo, 'reflog', 'expire', '--expire=now', '--all');
        git(repo, 'gc', '--prune=now');

        await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        const w1 = await engine.getPage('meetings/w1', { sourceId });
        expect(w1).not.toBeNull();
        expect(w1?.compiled_truth).toContain('postpone');
      }

      // 3) same title Weekly Review + shared boilerplate lines + different Decision -> w1 never overwritten!
      {
        const { sourceId, repo, home } = await makeClassicSource('p13-rt1-tpl-lines');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        const tpl = 'Attendees: alice-example, bob-example\nLocation: San Francisco Room B\nDuration: 30 minutes\nAgenda: Weekly engineering sync\n';
        writeMd(repo, 'meetings/w1.md', 'Weekly Review', '', `${tpl}Decision: postpone release`);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/w1.md');
        commitAll(repo, 'seed w1');
        await runClassicSync(home, { repoPath: repo, sourceId });

        git(repo, 'rm', '-q', 'meetings/w1.md');
        commitAll(repo, 'untrack w1');
        await runClassicSync(home, { repoPath: repo, sourceId });

        writeMd(repo, 'meetings/w2.md', 'Weekly Review', '', `${tpl}Decision: launch release`);
        git(repo, 'add', '-f', 'meetings/w2.md');
        git(repo, 'commit', '--amend', '-m', 'pruned add w2');
        git(repo, 'reflog', 'expire', '--expire=now', '--all');
        git(repo, 'gc', '--prune=now');

        await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        const w1 = await engine.getPage('meetings/w1', { sourceId });
        expect(w1).not.toBeNull();
        expect(w1?.compiled_truth).toContain('postpone release');
      }
    }, 180_000);

    test('soft-deleted held 3-token, 4-token, and heading-only notes stay private on slight edit', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const cases = [
        { tag: 'tok3', titleA: 'Pay', bodyA: 'SECRET 250000 USD', titleB: 'Pay', bodyB: 'SECRET 250000 EUR' },
        { tag: 'tok4', titleA: 'Plan', bodyA: 'alpha beta gamma delta', titleB: 'Plan', bodyB: 'alpha beta zeta omega' },
        { tag: 'head', titleA: 'Outline', bodyA: '## Revenue Forecast\n\n## Hiring Budget', titleB: 'Outline', bodyB: '## Revenue Forecast\n\n## Updated Schedule' },
      ];
      for (const c of cases) {
        for (const full of [false, true]) {
          const { sourceId, repo, home } = await makeClassicSource(`p13-n1h-${c.tag}-${full}`);
          writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
          writeMd(repo, 'meetings/a.md', c.titleA, '', c.bodyA);
          writeMd(repo, 'meetings/b.md', 'Public B', '', 'Public filler note.');
          git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md', 'meetings/b.md');
          commitAll(repo, 'seed');
          await runClassicSync(home, { repoPath: repo, sourceId });
          await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

          git(repo, 'rm', '-q', 'meetings/b.md');
          git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
          commitAll(repo, 'collide a->b');
          await runClassicSync(home, { repoPath: repo, sourceId, full });

          await engine.softDeletePage('meetings/a', { sourceId });
          writeMd(repo, 'meetings/b.md', c.titleB, '', c.bodyB);
          git(repo, 'add', '-f', 'meetings/b.md');
          commitAll(repo, 'edit b after soft-delete');
          await runClassicSync(home, { repoPath: repo, sourceId, full });

          await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/b', source_id: sourceId })).rejects.toThrow('Page not found');
        }
      }
    }, 180_000);

    test('rounded bag score 100 with differing headings never masquerades as exact R100 rename', async () => {
      const { sourceId, repo, home } = await makeClassicSource('p13-b2-no-fake-r100');
      writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
      writeMd(repo, 'meetings/w1.md', 'Week One', '', '## Cancel deployment\n\nNo blockers reported.');
      git(repo, 'add', '-f', 'gbrain.yml', 'meetings/w1.md');
      commitAll(repo, 'seed w1');
      await runClassicSync(home, { repoPath: repo, sourceId });

      unlinkSync(join(repo, 'meetings/w1.md'));
      writeMd(repo, 'meetings/w2.md', 'Week Two', '', '## Launch product\n\nNo blockers reported.');
      await runClassicSync(home, { repoPath: repo, sourceId, full: true });

      const w1 = await engine.getPage('meetings/w1', { sourceId });
      const w2 = await engine.getPage('meetings/w2', { sourceId });
      expect(w1).not.toBeNull();
      expect(w1?.compiled_truth).toContain('Cancel deployment');
      expect(w2?.compiled_truth).toContain('Launch product');
    }, 150_000);

    test('full-sync retry protects post-replay DB edits on inherited out-of-folder moves and D+A retries', async () => {
      // 1) Inherited out-of-folder move notes/b -> notes/c blocked by malformed file under sync.holds=fail, then DB edit + --full retry
      await engine.setConfig('sync.holds', 'fail');
      try {
        const { sourceId, repo, home } = await makeClassicSource('p13-b3-inh-full');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Inherited Doc', '', 'Confidential inherited doc for acme-example.');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed a');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        mkdirSync(join(repo, 'notes'), { recursive: true });
        git(repo, 'mv', 'meetings/a.md', 'notes/b.md');
        commitAll(repo, 'move a->notes/b');
        await runClassicSync(home, { repoPath: repo, sourceId });

        git(repo, 'mv', 'notes/b.md', 'notes/c.md');
        writeFileSync(join(repo, 'notes/broken.md'), '---\ntitle: [broken\n---\nBad frontmatter.\n');
        git(repo, 'add', '-f', 'notes/broken.md');
        commitAll(repo, 'move b->c with broken file');
        const r1 = await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        expect(r1.status).toBe('blocked_by_failures');

        // Normal DB write changing revision & content_hash on notes/c
        const curC = await engine.getPage('notes/c', { sourceId });
        expect(curC).not.toBeNull();
        await engine.putPage('notes/c', {
          type: curC!.type,
          title: curC!.title,
          compiled_truth: `${curC!.compiled_truth}\nNEWER_DB_EDIT_ON_C`,
          frontmatter: curC!.frontmatter,
        }, { sourceId });

        writeMd(repo, 'notes/broken.md', 'Fixed', '', 'Fixed frontmatter.');
        git(repo, 'add', '-f', 'notes/broken.md');
        commitAll(repo, 'fix broken');
        await runClassicSync(home, { repoPath: repo, sourceId, full: true });

        const afterC = await engine.getPage('notes/c', { sourceId });
        expect(afterC?.compiled_truth).toContain('NEWER_DB_EDIT_ON_C');

        // 2) Full-sync D+A retry after blocked full replay + DB edit on meetings/b
        {
          const { sourceId: sid2, repo: repo2, home: home2 } = await makeClassicSource('p13-b3-da-full');
          writeFileSync(join(repo2, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
          writeMd(repo2, 'meetings/a.md', 'Original Title', '', 'Confidential body for acme-example full D+A retry.');
          git(repo2, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
          commitAll(repo2, 'seed');
          await runClassicSync(home2, { repoPath: repo2, sourceId: sid2 });

          git(repo2, 'mv', 'meetings/a.md', 'meetings/b.md');
          writeFileSync(join(repo2, 'broken.md'), '---\ntitle: [broken\n---\nBad.\n');
          git(repo2, 'add', '-f', 'broken.md');
          commitAll(repo2, 'move + broken');
          const r1b = await runClassicSync(home2, { repoPath: repo2, sourceId: sid2, full: true });
          expect(r1b.status).toBe('blocked_by_failures');

          const curB = await engine.getPage('meetings/b', { sourceId: sid2 });
          expect(curB).not.toBeNull();
          await engine.putPage('meetings/b', {
            type: curB!.type,
            title: curB!.title,
            compiled_truth: `${curB!.compiled_truth}\nNEWER_DB_EDIT_ON_B`,
            frontmatter: curB!.frontmatter,
          }, { sourceId: sid2 });

          writeMd(repo2, 'meetings/b.md', 'Totally Different Title', '', 'Rewritten disk body for acme-example.');
          writeMd(repo2, 'broken.md', 'Fixed', '', 'Fixed.');
          git(repo2, 'add', '-f', 'meetings/b.md', 'broken.md');
          commitAll(repo2, 'downgrade + fix');
          await runClassicSync(home2, { repoPath: repo2, sourceId: sid2, full: true });

          const afterB = await engine.getPage('meetings/b', { sourceId: sid2 });
          expect(afterB?.compiled_truth).toContain('NEWER_DB_EDIT_ON_B');
        }
      } finally {
        await engine.executeRaw(`DELETE FROM config WHERE key = 'sync.holds'`);
      }
    }, 180_000);

    test('detached-HEAD working-tree retry preserves withheld deletions when raw floor applies to old denominator', async () => {
      const { sourceId, repo, home } = await makeClassicSource('p13-b4-detached-retry');
      writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
      mkdirSync(join(repo, 'notes'), { recursive: true });
      for (let i = 1; i <= 12; i++) writeMd(repo, `meetings/m${i}.md`, `Meeting ${i}`, '', `DB-only note ${i}.`);
      for (let i = 1; i <= 18; i++) writeMd(repo, `notes/n${i}.md`, `Note ${i}`, '', `Ordinary note ${i}.`);
      git(repo, 'add', '-f', 'gbrain.yml', 'meetings/', 'notes/');
      commitAll(repo, 'seed 12 db_only + 18 ordinary');
      await runClassicSync(home, { repoPath: repo, sourceId });

      // Detach HEAD cleanly
      const sha = git(repo, 'rev-parse', 'HEAD');
      git(repo, 'checkout', '--detach', sha);

      // Uncommitted: remove all 18 ordinary + add 18 unrelated ordinary
      for (let i = 1; i <= 18; i++) {
        unlinkSync(join(repo, `notes/n${i}.md`));
        writeMd(repo, `notes/new${i}.md`, `New Note ${i}`, '', `Replacement ordinary note ${i}.`);
      }

      const r1 = await runClassicSync(home, { repoPath: repo, sourceId, workingTree: true });
      expect(r1.deleted).toBe(0);
      const r2 = await runClassicSync(home, { repoPath: repo, sourceId, workingTree: true });
      expect(r2.deleted).toBe(0);
      const slugs = await liveSlugs(engine, sourceId);
      for (let i = 1; i <= 18; i++) expect(slugs).toContain(`notes/n${i}`);
    }, 180_000);

    test('single-commit git mv a b && cp b c keeps both b and c private on incremental and full sync', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const body = Array.from({ length: 8 }, (_, i) => `Single-commit mv+cp confidential line ${i} for acme-example.`).join('\n');
      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p13-n4-mvcp-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Single Commit Secret', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed a');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        copyFileSync(join(repo, 'meetings/b.md'), join(repo, 'meetings/c.md'));
        git(repo, 'add', '-f', 'meetings/c.md');
        commitAll(repo, 'single commit mv a->b and cp b->c');
        await runClassicSync(home, { repoPath: repo, sourceId, full });

        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/b', source_id: sourceId })).rejects.toThrow('Page not found');
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');
      }
    }, 150_000);

    test('excluded_copy hold keeps separate provenance metadata across re-hold retries without rekeying live pages', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const YML = 'storage:\n  db_only:\n    - meetings/\n';
      const TPL = 'id: weekly-tpl-p14';
      const seedExcludedCopy = async (tag: string) => {
        const s = await makeClassicSource(tag);
        const { sourceId, repo, home } = s;
        writeFileSync(join(repo, 'gbrain.yml'), YML);
        writeMd(repo, 'keep.md', 'Keep', '', 'keep');
        writeMd(repo, 'meetings/w1.md', 'Week One', TPL, 'January hiring notes for alice-example.');
        git(repo, 'add', '-f', 'gbrain.yml', 'keep.md', 'meetings/w1.md');
        commitAll(repo, 'seed');
        await runClassicSync(home, { repoPath: repo, sourceId });
        const origW1 = await engine.getPage('meetings/w1', { sourceId });
        expect(origW1).not.toBeNull();
        await engine.putPage('meetings/w1', {
          type: origW1!.type,
          title: origW1!.title,
          compiled_truth: `${origW1!.compiled_truth}\nCANONICAL_DB_EDIT_P14`,
          frontmatter: { ...(origW1!.frontmatter as Record<string, unknown>), visibility: 'private' },
        }, { sourceId });
        git(repo, 'rm', '-q', 'meetings/w1.md');
        writeMd(repo, 'meetings/w2.md', 'Week Two', TPL, 'February roadmap priorities for acme-example.');
        git(repo, 'add', '-f', 'meetings/w2.md');
        commitAll(repo, 'rm w1 add unrelated w2');
        await runClassicSync(home, { repoPath: repo, sourceId, exclude: ['meetings/w2.md'] });
        const holdsAfterExc = (await readGitSourceHolds(engine, { sourceIds: [sourceId] }))[0]?.holds ?? [];
        const w2Hold = holdsAfterExc.find(h => h.path === 'meetings/w2.md');
        return { ...s, w2Hold };
      };

      for (const full of [false, true]) {
        // 1) Malformed frontmatter re-hold -> fix -> sync
        {
          const { sourceId, repo, home, w2Hold } = await seedExcludedCopy(`p14-rt1-badfm-${full}`);
          writeFileSync(join(repo, 'meetings/w2.md'), `---\ntitle: [broken\n${TPL}\n---\n\nFebruary roadmap priorities for acme-example.\n`);
          git(repo, 'add', '-f', 'meetings/w2.md');
          commitAll(repo, 'break w2');
          await runClassicSync(home, { repoPath: repo, sourceId });
          writeMd(repo, 'meetings/w2.md', 'Week Two', TPL, 'February roadmap priorities for acme-example.');
          git(repo, 'add', '-f', 'meetings/w2.md');
          commitAll(repo, 'fix w2');
          await runClassicSync(home, { repoPath: repo, sourceId, full });
          const w1 = await engine.getPage('meetings/w1', { sourceId });
          expect(w1).not.toBeNull();
          expect(w1?.compiled_truth).toContain('CANONICAL_DB_EDIT_P14');
          expect(w2Hold?.meta.rename_from).toBeUndefined();
          expect(w2Hold?.meta.copy_of?.sourcePath).toBe('meetings/w1.md');
        }
        // 2) Symlink re-hold -> restore regular file -> sync
        {
          const { sourceId, repo, home } = await seedExcludedCopy(`p14-rt1-sym-${full}`);
          unlinkSync(join(repo, 'meetings/w2.md'));
          symlinkSync(join(repo, 'keep.md'), join(repo, 'meetings/w2.md'));
          await runClassicSync(home, { repoPath: repo, sourceId, full });
          unlinkSync(join(repo, 'meetings/w2.md'));
          writeMd(repo, 'meetings/w2.md', 'Week Two', TPL, 'February roadmap priorities for acme-example.');
          await runClassicSync(home, { repoPath: repo, sourceId, full });
          const w1 = await engine.getPage('meetings/w1', { sourceId });
          expect(w1).not.toBeNull();
          expect(w1?.compiled_truth).toContain('CANONICAL_DB_EDIT_P14');
        }
        // 3) chmod 000 re-hold -> chmod 644 -> sync
        {
          const { sourceId, repo, home } = await seedExcludedCopy(`p14-rt1-chmod-${full}`);
          const w2Path = join(repo, 'meetings/w2.md');
          chmodSync(w2Path, 0o000);
          try {
            await runClassicSync(home, { repoPath: repo, sourceId });
          } finally {
            chmodSync(w2Path, 0o644);
          }
          await runClassicSync(home, { repoPath: repo, sourceId, full });
          const w1 = await engine.getPage('meetings/w1', { sourceId });
          expect(w1).not.toBeNull();
          expect(w1?.compiled_truth).toContain('CANONICAL_DB_EDIT_P14');
        }
        // 4) git mv w2 -> w3 while gbrain.yml broken -> fix gbrain.yml -> sync
        {
          const { sourceId, repo, home } = await seedExcludedCopy(`p14-rt1-badyml-mv-${full}`);
          writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only: [unclosed\n');
          git(repo, 'mv', 'meetings/w2.md', 'meetings/w3.md');
          git(repo, 'add', '-f', 'gbrain.yml');
          commitAll(repo, 'break yml and mv w2->w3');
          await runClassicSync(home, { repoPath: repo, sourceId, full });
          writeFileSync(join(repo, 'gbrain.yml'), YML);
          git(repo, 'add', '-f', 'gbrain.yml');
          commitAll(repo, 'fix yml');
          await runClassicSync(home, { repoPath: repo, sourceId, full });
          const w1 = await engine.getPage('meetings/w1', { sourceId });
          expect(w1).not.toBeNull();
          expect(w1?.compiled_truth).toContain('CANONICAL_DB_EDIT_P14');
        }
      }

      // 5) git mv w2 -> w3 then sync --full twice
      {
        const { sourceId, repo, home } = await seedExcludedCopy('p14-rt1-mv-full-twice');
        git(repo, 'mv', 'meetings/w2.md', 'meetings/w3.md');
        commitAll(repo, 'mv w2->w3');
        await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        const w1 = await engine.getPage('meetings/w1', { sourceId });
        expect(w1).not.toBeNull();
        expect(w1?.compiled_truth).toContain('CANONICAL_DB_EDIT_P14');
      }

      // 6) re-hold variant: excluded copy notes/c.md hits malformed frontmatter -> fixed -> --full keeps both notes/b and notes/c private
      {
        const { sourceId, repo, home } = await makeClassicSource('p14-rt1-n2-badfm');
        writeFileSync(join(repo, 'gbrain.yml'), YML);
        const body = Array.from({ length: 8 }, (_, i) => `Confidential inherited rehold line ${i} for acme-example.`).join('\n');
        writeMd(repo, 'meetings/a.md', 'Secret Inherited Rehold', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed a');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        mkdirSync(join(repo, 'notes'), { recursive: true });
        git(repo, 'mv', 'meetings/a.md', 'notes/b0.md');
        commitAll(repo, 'move a->notes/b0');
        await runClassicSync(home, { repoPath: repo, sourceId });

        git(repo, 'mv', 'notes/b0.md', 'notes/b.md');
        commitAll(repo, 'move b0->b');
        copyFileSync(join(repo, 'notes/b.md'), join(repo, 'notes/c.md'));
        git(repo, 'add', '-f', 'notes/c.md');
        await runClassicSync(home, { repoPath: repo, sourceId, full: true, exclude: ['notes/c.md'] });
        commitAll(repo, 'commit c');

        writeFileSync(join(repo, 'notes/c.md'), `---\ntitle: [broken\n---\n\n${body}\n`);
        git(repo, 'add', '-f', 'notes/c.md');
        commitAll(repo, 'break c frontmatter');
        await runClassicSync(home, { repoPath: repo, sourceId, full: true });

        copyFileSync(join(repo, 'notes/b.md'), join(repo, 'notes/c.md'));
        git(repo, 'add', '-f', 'notes/c.md');
        commitAll(repo, 'fix c frontmatter');
        await runClassicSync(home, { repoPath: repo, sourceId, full: true });

        expect(await engine.getPage('notes/b', { sourceId })).not.toBeNull();
        expect(await engine.getPage('notes/c', { sourceId })).not.toBeNull();
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'notes/b', source_id: sourceId })).rejects.toThrow('Page not found');
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'notes/c', source_id: sourceId })).rejects.toThrow('Page not found');
      }
    }, 240_000);

    test('uncommitted unrelated note with shared template ID never overwrites kept db_only page across working-tree, full, and detached HEAD', async () => {
      const YML = 'storage:\n  db_only:\n    - meetings/\n';
      const TPL = 'id: weekly-tpl-uncommitted';
      for (const mode of ['wt', 'full-uncommitted', 'detached-plain'] as const) {
        const { sourceId, repo, home } = await makeClassicSource(`p14-rt2-${mode}`);
        writeFileSync(join(repo, 'gbrain.yml'), YML);
        writeMd(repo, 'keep.md', 'Keep', '', 'keep');
        writeMd(repo, 'meetings/w1.md', 'Week One', TPL, 'January hiring notes for alice-example.');
        git(repo, 'add', '-f', 'gbrain.yml', 'keep.md', 'meetings/w1.md');
        commitAll(repo, 'seed');
        await runClassicSync(home, { repoPath: repo, sourceId });
        const origW1 = await engine.getPage('meetings/w1', { sourceId });
        expect(origW1).not.toBeNull();
        await engine.putPage('meetings/w1', {
          type: origW1!.type,
          title: origW1!.title,
          compiled_truth: `${origW1!.compiled_truth}\nCANONICAL_UNCOMMITTED_EDIT`,
          frontmatter: origW1!.frontmatter,
        }, { sourceId });

        if (mode === 'detached-plain') git(repo, 'checkout', '-q', '--detach', git(repo, 'rev-parse', 'HEAD'));
        unlinkSync(join(repo, 'meetings/w1.md'));
        writeMd(repo, 'meetings/w2.md', 'Week Two', TPL, 'Unrelated February roadmap priorities for acme-example.');

        await runClassicSync(home, {
          repoPath: repo,
          sourceId,
          ...(mode === 'wt' ? { workingTree: true } : {}),
          ...(mode === 'full-uncommitted' ? { full: true } : {}),
        });

        const w1 = await engine.getPage('meetings/w1', { sourceId });
        expect(w1).not.toBeNull();
        expect(w1?.compiled_truth).toContain('CANONICAL_UNCOMMITTED_EDIT');
      }
    }, 180_000);

    test('full-sync retry refreshes replay checkpoint after sync own D+A import so subsequent syncs recover cleanly', async () => {
      await engine.setConfig('sync.holds', 'fail');
      try {
        const { sourceId, repo, home } = await makeClassicSource('p14-rt3-sweep-recover');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Original Title', '', 'Confidential body for acme-example.');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed');
        await runClassicSync(home, { repoPath: repo, sourceId });

        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        writeFileSync(join(repo, 'broken.md'), '---\ntitle: [broken\n---\nBad.\n');
        git(repo, 'add', '-f', 'broken.md');
        commitAll(repo, 'mv + broken');
        const r1 = await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        expect(r1.status).toBe('blocked_by_failures');

        writeMd(repo, 'meetings/b.md', 'Totally Different', '', 'Rewritten disk body ONE.');
        git(repo, 'add', '-f', 'meetings/b.md');
        commitAll(repo, 'rewrite b while broken remains');
        const r2 = await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        expect(r2.status).toBe('blocked_by_failures');

        writeMd(repo, 'broken.md', 'Fixed', '', 'ok');
        writeMd(repo, 'meetings/b.md', 'Totally Different', '', 'Rewritten disk body TWO.');
        git(repo, 'add', '-f', 'broken.md', 'meetings/b.md');
        commitAll(repo, 'fix broken and edit b');
        const r3 = await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        expect(r3.status).not.toBe('blocked_by_failures');

        const rowB = await engine.getPage('meetings/b', { sourceId });
        expect(rowB?.compiled_truth).toContain('Rewritten disk body TWO.');
        const holds = (await readGitSourceHolds(engine, { sourceIds: [sourceId] }))[0]?.holds ?? [];
        expect(holds.length).toBe(0);
      } finally {
        await engine.executeRaw(`DELETE FROM config WHERE key = 'sync.holds'`);
      }
    }, 180_000);

    test('full sync follows ordinary renames into storage.db_only preserving page identity, records, and DB-only private mark', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const body = Array.from({ length: 8 }, (_, i) => `Roadmap paragraph ${i} for acme-example transition.`).join('\n');

      // 1) Committed rename into db_only with DB-only visibility: private + tags + raw_data
      {
        const { sourceId, repo, home } = await makeClassicSource('into-db-only-committed');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'people/old.md', 'Old Note', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'people/old.md');
        commitAll(repo, 'seed');
        await runClassicSync(home, { repoPath: repo, sourceId });

        const orig = await engine.getPage('people/old', { sourceId });
        expect(orig).not.toBeNull();
        await engine.addTag('people/old', 'kept-tag', { sourceId });
        await engine.putRawData('people/old', 'crm', { k: 'v' }, { sourceId });
        await engine.putPage('people/old', {
          type: orig!.type,
          title: orig!.title,
          compiled_truth: orig!.compiled_truth,
          frontmatter: { ...(orig!.frontmatter ?? {}), visibility: 'private' },
        }, { sourceId });

        mkdirSync(join(repo, 'meetings'), { recursive: true });
        git(repo, 'mv', 'people/old.md', 'meetings/old.md');
        commitAll(repo, 'move into db_only');
        await runClassicSync(home, { repoPath: repo, sourceId, full: true });

        const moved = await engine.getPage('meetings/old', { sourceId });
        expect(moved?.id).toBe(orig!.id);
        expect(await engine.getTags('meetings/old', { sourceId })).toContain('kept-tag');
        expect(await engine.getRawData('meetings/old', 'crm', { sourceId })).toHaveLength(1);
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/old', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // 2) Uncommitted edited rename into db_only with DB-only visibility: private
      {
        const { sourceId, repo, home } = await makeClassicSource('into-db-only-uncommitted');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'people/old.md', 'Uncommitted Note', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'people/old.md');
        commitAll(repo, 'seed');
        await runClassicSync(home, { repoPath: repo, sourceId });

        const orig = await engine.getPage('people/old', { sourceId });
        expect(orig).not.toBeNull();
        await engine.putPage('people/old', {
          type: orig!.type,
          title: orig!.title,
          compiled_truth: orig!.compiled_truth,
          frontmatter: { ...(orig!.frontmatter ?? {}), visibility: 'private' },
        }, { sourceId });

        mkdirSync(join(repo, 'meetings'), { recursive: true });
        git(repo, 'mv', 'people/old.md', 'meetings/old.md');
        writeMd(repo, 'meetings/old.md', 'Uncommitted Note', '', `${body}\nSmall edit after move.`);
        await runClassicSync(home, { repoPath: repo, sourceId, full: true });

        const moved = await engine.getPage('meetings/old', { sourceId });
        expect(moved?.id).toBe(orig!.id);
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/old', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // 3) Pruned anchor: ordinary file moved into db_only keeps identity and records; ambiguous copy stops with rename_unclear
      {
        const { sourceId, repo, home } = await makeClassicSource('into-db-only-pruned');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'notes/a.md', 'Pruned Plan', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'notes/a.md');
        commitAll(repo, 'seed');
        writeMd(repo, 'later.md', 'Later', '', 'later');
        git(repo, 'add', '-f', 'later.md');
        commitAll(repo, 'later');
        await runClassicSync(home, { repoPath: repo, sourceId });

        const orig = await engine.getPage('notes/a', { sourceId });
        expect(orig).not.toBeNull();
        await engine.addTag('notes/a', 'pruned-tag', { sourceId });
        await engine.putRawData('notes/a', 'crm', { k: 'v' }, { sourceId });

        mkdirSync(join(repo, 'meetings'), { recursive: true });
        git(repo, 'mv', 'notes/a.md', 'meetings/a.md');
        git(repo, 'add', '-A');
        git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-q', '--amend', '-m', 'amended');
        git(repo, 'reflog', 'expire', '--expire=now', '--all');
        git(repo, 'gc', '-q', '--prune=now');

        await runClassicSync(home, { repoPath: repo, sourceId });
        const moved = await engine.getPage('meetings/a', { sourceId });
        expect(moved?.id).toBe(orig!.id);
        expect(await engine.getTags('meetings/a', { sourceId })).toContain('pruned-tag');
        expect(await engine.getRawData('meetings/a', 'crm', { sourceId })).toHaveLength(1);
      }

      {
        const { sourceId, repo, home } = await makeClassicSource('into-db-only-pruned-ambig');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'notes/a.md', 'Ambiguous Plan', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'notes/a.md');
        commitAll(repo, 'seed');
        writeMd(repo, 'later.md', 'Later', '', 'later');
        git(repo, 'add', '-f', 'later.md');
        commitAll(repo, 'later');
        await runClassicSync(home, { repoPath: repo, sourceId });

        const orig = await engine.getPage('notes/a', { sourceId });
        expect(orig).not.toBeNull();
        mkdirSync(join(repo, 'meetings'), { recursive: true });
        writeMd(repo, 'meetings/copy-a.md', 'Ambiguous Plan', '', body);
        writeMd(repo, 'notes/copy-b.md', 'Ambiguous Plan', '', body);
        git(repo, 'rm', '-q', 'notes/a.md');
        git(repo, 'add', '-f', 'meetings/copy-a.md', 'notes/copy-b.md');
        git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-q', '--amend', '-m', 'amended');
        git(repo, 'reflog', 'expire', '--expire=now', '--all');
        git(repo, 'gc', '-q', '--prune=now');

        const r = await runClassicSync(home, { repoPath: repo, sourceId });
        expect(r.status).toBe('partial');
        expect((r as { reason?: string }).reason).toBe('rename_unclear');
        const stillA = await engine.getPage('notes/a', { sourceId });
        expect(stillA?.id).toBe(orig!.id);
      }
    }, 180_000);

    test('full sync follows ordinary renames alongside removed similar private db_only pages and handles pruned-anchor db_only slug overrides without throwing', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;

      // 1) Ordinary rename whose text resembles a private db_only page removed in the same commit
      {
        const { sourceId, repo, home } = await makeClassicSource('similar-removed-db-only');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        const shared = Array.from({ length: 32 }, (_, i) => `Shared quarterly review line ${i} for acme-example.`).join('\n');
        const extra = Array.from({ length: 8 }, (_, i) => `Additional ordinary section ${i} for alice-example.`).join('\n');
        writeMd(repo, 'meetings/w.md', 'Private Draft', '', shared);
        writeMd(repo, 'people/old.md', 'Public Review', '', `${shared}\n${extra}`);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/w.md', 'people/old.md');
        commitAll(repo, 'seed');
        await runClassicSync(home, { repoPath: repo, sourceId });

        const priv = await engine.getPage('meetings/w', { sourceId });
        const pub = await engine.getPage('people/old', { sourceId });
        expect(priv).not.toBeNull();
        expect(pub).not.toBeNull();
        await engine.putPage('meetings/w', {
          type: priv!.type,
          title: priv!.title,
          compiled_truth: priv!.compiled_truth,
          frontmatter: { ...(priv!.frontmatter ?? {}), visibility: 'private' },
        }, { sourceId });
        await engine.addTag('people/old', 'ordinary-tag', { sourceId });
        await engine.putRawData('people/old', 'crm', { kept: true }, { sourceId });

        git(repo, 'rm', '-q', 'meetings/w.md');
        git(repo, 'mv', 'people/old.md', 'people/new.md');
        commitAll(repo, 'remove private + rename ordinary');
        await runClassicSync(home, { repoPath: repo, sourceId, full: true });

        const moved = await engine.getPage('people/new', { sourceId });
        expect(moved?.id).toBe(pub!.id);
        expect(await engine.getTags('people/new', { sourceId })).toContain('ordinary-tag');
        expect(await engine.getRawData('people/new', 'crm', { sourceId })).toHaveLength(1);
        const keptPriv = await engine.getPage('meetings/w', { sourceId });
        expect(keptPriv?.id).toBe(priv!.id);
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/w', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // 2) Pruned anchor with a db_only frontmatter slug override on an outside file never throws
      {
        const { sourceId, repo, home } = await makeClassicSource('pruned-slug-override-no-throw');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        const text = Array.from({ length: 6 }, (_, i) => `Shared text line ${i} for acme-example.`).join('\n');
        writeMd(repo, 'notes/z.md', 'Duplicate Title', '', text);
        writeMd(repo, 'notes/gone.md', 'Duplicate Title', '', text);
        git(repo, 'add', '-f', 'gbrain.yml', 'notes/z.md', 'notes/gone.md');
        commitAll(repo, 'seed');
        writeMd(repo, 'later.md', 'Later', '', 'later');
        git(repo, 'add', '-f', 'later.md');
        commitAll(repo, 'later');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET slug = 'meetings/z' WHERE source_id = $1 AND slug = 'notes/z'`, [sourceId]);

        git(repo, 'rm', '-q', 'notes/gone.md');
        git(repo, 'add', '-A');
        git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-q', '--amend', '-m', 'amended');
        git(repo, 'reflog', 'expire', '--expire=now', '--all');
        git(repo, 'gc', '-q', '--prune=now');

        const r = await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        expect(r.status).not.toBe('error');
        const keptZ = await engine.getPage('meetings/z', { sourceId });
        expect(keptZ).not.toBeNull();
      }
    }, 180_000);

    test('pruned-anchor sync follows ordinary unchanged renames alongside removed similar private db_only pages without dropping private marks', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const shared = Array.from({ length: 32 }, (_, i) => `Shared quarterly review line ${i} for acme-example.`).join('\n');
      const extra = Array.from({ length: 8 }, (_, i) => `Additional ordinary section ${i} for alice-example.`).join('\n');

      // 1) Plain sync & --full with pruned anchor: ordinary note moves with tags + raw_data while private db_only page stays kept
      for (const full of [true, false]) {
        const { sourceId, repo, home } = await makeClassicSource(`pruned-similar-ordinary-${full ? 'full' : 'plain'}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/w.md', 'Private Draft', '', shared);
        writeMd(repo, 'notes/old.md', 'Public Review', '', `${shared}\n${extra}`);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/w.md', 'notes/old.md');
        commitAll(repo, 'seed');
        writeMd(repo, 'later.md', 'Later', '', 'later');
        git(repo, 'add', '-f', 'later.md');
        commitAll(repo, 'later');
        await runClassicSync(home, { repoPath: repo, sourceId });

        const priv = await engine.getPage('meetings/w', { sourceId });
        const ord = await engine.getPage('notes/old', { sourceId });
        expect(priv).not.toBeNull();
        expect(ord).not.toBeNull();
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/w'`, [sourceId]);
        await engine.addTag('notes/old', 'kept-pruned-tag', { sourceId });
        await engine.putRawData('notes/old', 'crm', { k: 'v' }, { sourceId });

        git(repo, 'rm', '-q', 'meetings/w.md');
        git(repo, 'mv', 'notes/old.md', 'notes/new.md');
        git(repo, 'add', '-A');
        git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-q', '--amend', '-m', 'amended');
        git(repo, 'reflog', 'expire', '--expire=now', '--all');
        git(repo, 'gc', '-q', '--prune=now');

        await runClassicSync(home, { repoPath: repo, sourceId, full });
        const moved = await engine.getPage('notes/new', { sourceId });
        expect(moved?.id).toBe(ord!.id);
        expect(await engine.getTags('notes/new', { sourceId })).toContain('kept-pruned-tag');
        expect(await engine.getRawData('notes/new', 'crm', { sourceId })).toHaveLength(1);
        const keptPriv = await engine.getPage('meetings/w', { sourceId });
        expect(keptPriv?.id).toBe(priv!.id);
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/w', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // 2) Pruned anchor: ordinary note with frontmatter visibility: private moves cleanly; DB-only private ordinary note stays held (never drops private mark)
      {
        const { sourceId, repo, home } = await makeClassicSource('pruned-similar-private-guard');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/w.md', 'Private Draft', '', shared);
        writeMd(repo, 'notes/fm-priv.md', 'FM Private', 'visibility: private', `${shared}\n${extra}`);
        writeMd(repo, 'notes/db-priv.md', 'DB Private', '', `${shared}\n${extra}\nExtra db-only secret line.`);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/w.md', 'notes/fm-priv.md', 'notes/db-priv.md');
        commitAll(repo, 'seed');
        writeMd(repo, 'later.md', 'Later', '', 'later');
        git(repo, 'add', '-f', 'later.md');
        commitAll(repo, 'later');
        await runClassicSync(home, { repoPath: repo, sourceId });

        const fmOrig = await engine.getPage('notes/fm-priv', { sourceId });
        expect(fmOrig).not.toBeNull();
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug IN ('meetings/w', 'notes/db-priv')`, [sourceId]);

        git(repo, 'rm', '-q', 'meetings/w.md');
        git(repo, 'mv', 'notes/fm-priv.md', 'notes/fm-priv-moved.md');
        git(repo, 'mv', 'notes/db-priv.md', 'notes/db-priv-moved.md');
        git(repo, 'add', '-A');
        git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-q', '--amend', '-m', 'amended');
        git(repo, 'reflog', 'expire', '--expire=now', '--all');
        git(repo, 'gc', '-q', '--prune=now');

        await runClassicSync(home, { repoPath: repo, sourceId });
        const fmMoved = await engine.getPage('notes/fm-priv-moved', { sourceId });
        expect(fmMoved?.id).toBe(fmOrig!.id);
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'notes/fm-priv-moved', source_id: sourceId })).rejects.toThrow('Page not found');
        // DB-only private ordinary note's renamed file is held and never imported unlabelled as a public page
        expect(await engine.getPage('notes/db-priv-moved', { sourceId })).toBeNull();
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'notes/db-priv-moved', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // 3) Pruned anchor: ordinary note moved INTO db_only alongside removed similar private db_only page
      {
        const { sourceId, repo, home } = await makeClassicSource('pruned-similar-into-db-only');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/w.md', 'Private Draft', '', shared);
        writeMd(repo, 'notes/old.md', 'Public Review', '', `${shared}\n${extra}`);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/w.md', 'notes/old.md');
        commitAll(repo, 'seed');
        writeMd(repo, 'later.md', 'Later', '', 'later');
        git(repo, 'add', '-f', 'later.md');
        commitAll(repo, 'later');
        await runClassicSync(home, { repoPath: repo, sourceId });

        const priv = await engine.getPage('meetings/w', { sourceId });
        const ord = await engine.getPage('notes/old', { sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/w'`, [sourceId]);
        await engine.addTag('notes/old', 'into-tag', { sourceId });

        git(repo, 'rm', '-q', 'meetings/w.md');
        mkdirSync(join(repo, 'meetings'), { recursive: true });
        git(repo, 'mv', 'notes/old.md', 'meetings/moved-in.md');
        git(repo, 'add', '-A');
        git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-q', '--amend', '-m', 'amended');
        git(repo, 'reflog', 'expire', '--expire=now', '--all');
        git(repo, 'gc', '-q', '--prune=now');

        await runClassicSync(home, { repoPath: repo, sourceId });
        const moved = await engine.getPage('meetings/moved-in', { sourceId });
        expect(moved?.id).toBe(ord!.id);
        expect(await engine.getTags('meetings/moved-in', { sourceId })).toContain('into-tag');
        expect((await engine.getPage('meetings/w', { sourceId }))?.id).toBe(priv!.id);
      }

      // 4) Pruned anchor with gbrain-base-v2 pack-inferred type and JSONB-reordered frontmatter keys
      await engine.setConfig('schema_pack', 'gbrain-base-v2');
      try {
        for (const full of [true, false]) {
          const { sourceId, repo, home } = await makeClassicSource(`pruned-pack-typed-${full ? 'full' : 'plain'}`);
          writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
          writeMd(repo, 'meetings/w.md', 'Private Draft', '', shared);
          mkdirSync(join(repo, 'orgs'), { recursive: true });
          writeFileSync(
            join(repo, 'orgs/old.md'),
            `---\ntitle: Review\nwebsite: https://example.com\nstage: seed\n---\n\n${shared}\n${extra}\n`,
          );
          git(repo, 'add', '-f', 'gbrain.yml', 'meetings/w.md', 'orgs/old.md');
          commitAll(repo, 'seed');
          writeMd(repo, 'later.md', 'Later', '', 'later');
          git(repo, 'add', '-f', 'later.md');
          commitAll(repo, 'later');
          await runClassicSync(home, { repoPath: repo, sourceId });

          const priv = await engine.getPage('meetings/w', { sourceId });
          const ord = await engine.getPage('orgs/old', { sourceId });
          expect(ord?.type).toBe('company');
          await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/w'`, [sourceId]);
          await engine.addTag('orgs/old', 'pack-tag', { sourceId });
          await engine.putRawData('orgs/old', 'crm', { k: 'v' }, { sourceId });

          git(repo, 'rm', '-q', 'meetings/w.md');
          git(repo, 'mv', 'orgs/old.md', 'orgs/new.md');
          git(repo, 'add', '-A');
          git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-q', '--amend', '-m', 'amended');
          git(repo, 'reflog', 'expire', '--expire=now', '--all');
          git(repo, 'gc', '-q', '--prune=now');

          await runClassicSync(home, { repoPath: repo, sourceId, full });
          const moved = await engine.getPage('orgs/new', { sourceId });
          expect(moved?.id).toBe(ord!.id);
          expect(await engine.getTags('orgs/new', { sourceId })).toContain('pack-tag');
          expect(await engine.getRawData('orgs/new', 'crm', { sourceId })).toHaveLength(1);
          expect((await engine.getPage('meetings/w', { sourceId }))?.id).toBe(priv!.id);
        }
      } finally {
        await engine.executeRaw(`DELETE FROM config WHERE key = 'schema_pack'`);
      }
    }, 180_000);
  });
}
