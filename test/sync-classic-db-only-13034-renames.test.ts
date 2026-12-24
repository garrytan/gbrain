/** Regression tests for #13034: classic sync storage.db_only (renames, config edge cases, and write-through). Synthetic fixtures only. */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { copyFileSync, existsSync, mkdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { operationsByName } from '../src/core/operations.ts';
import { derivedFileTarget, writeDreamPageFile } from '../src/core/cycle/derived-write-through.ts';
import { importFromFile } from '../src/core/import-file.ts';
import { protectedDbOnlySlugCollisionOwner } from '../src/core/import-identity.ts';
import { readPageBodyPolicy } from '../src/core/page-body/limits.ts';
import { isImportDbOnlySlug } from '../src/core/persistence/source-storage.ts';
import { writeLabelFile } from '../src/core/repair/label-write.ts';
import { hasUnresolvedDbOnlyDeclaration, loadStorageConfig, storageWriteVerdict } from '../src/core/storage-config.ts';
import { runImport } from '../src/commands/import.ts';
import { createSyncBaselineCommit } from '../src/core/sync-git.ts';
import { ownerRepairFile } from '../src/core/trust/page-handlers.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { openClassicDbOnlyEnv, type ClassicDbOnlyEnv, commitAll, git, liveSlugs, writeMd } from './helpers/classic-db-only-13034.ts';
import { testBackends } from './helpers/test-backends.ts';

for (const backend of testBackends()) {
  describe(`[${backend}] #13034 classic sync respects storage.db_only on delete paths (renames)`, () => {
    let env: ClassicDbOnlyEnv;
    let engine: BrainEngine;
    let workDir: string;
    let seq = 0;
    let makeClassicSource: ClassicDbOnlyEnv['makeClassicSource'];
    let runClassicSync: ClassicDbOnlyEnv['runClassicSync'];

    beforeAll(async () => {
      env = await openClassicDbOnlyEnv(backend, 'renames');
      engine = env.engine;
      workDir = env.workDir;
      makeClassicSource = env.makeClassicSource;
      runClassicSync = env.runClassicSync;
    }, 90_000);

    afterAll(async () => {
      if (env) await env.close();
    }, 60_000);

    test('nested/quoted/glob/mapping db_only fails closed and trailing comma stays valid for writeDreamPageFile', async () => {
      // trailing comma in flow list must stay valid (master parity) and protect writeDreamPageFile.
      const trailing = await makeClassicSource('p4-trailing-comma');
      writeFileSync(join(trailing.repo, 'gbrain.yml'), 'storage:\n  db_only: [meetings/, people/,]\n');
      writeMd(trailing.repo, 'people/alice-example.md', 'Alice Example');
      commitAll(trailing.repo, 'seed trailing comma config');
      await runClassicSync(trailing.home, { repoPath: trailing.repo, sourceId: trailing.sourceId });

      const parsedTrailing = loadStorageConfig(trailing.repo);
      expect(parsedTrailing?.db_only).toEqual(['meetings/', 'people/']);
      expect(hasUnresolvedDbOnlyDeclaration(trailing.repo, parsedTrailing)).toBe(false);
      await engine.putPage('meetings/z', {
        type: 'meeting',
        title: 'Private Z',
        compiled_truth: 'PRIVATE DREAM BODY',
        timeline: '',
        frontmatter: { visibility: 'private' },
      }, { sourceId: trailing.sourceId });
      const dreamRes = await writeDreamPageFile(engine, trailing.repo, 'meetings/z', trailing.sourceId, {
        nativeSourceId: trailing.sourceId,
        markdown: '---\ntitle: Private Z\n---\nPRIVATE DREAM BODY\n',
      });
      expect(dreamRes).toEqual({ written: false, skipped: 'db_only' });
      expect(existsSync(join(trailing.repo, 'meetings/z.md'))).toBe(false);

      // malformed: nested block list, quoted inline storage, multi-line flow storage, mapping item, glob item, unclosed quote
      const badYamls = [
        'storage:\n  db_only:\n    - - private/\n      - meetings/\n',
        '"storage": {db_only: [private/]}\n',
        'storage: {\n  db_tracked: [people/], db_only: [private/]\n}\n',
        'storage:\n  db_only:\n    - dir: private/\n',
        'storage:\n  db_only:\n    - private/**\n',
        'storage:\n  db_only:\n    - "private/\n',
      ];
      for (const [idx, yml] of badYamls.entries()) {
        const { sourceId, repo, home } = await makeClassicSource(`p4-bad-yml-${idx}`);
        writeMd(repo, 'private/a.md', 'Private A');
        writeMd(repo, 'people/alice-example.md', 'Alice Example');
        commitAll(repo, 'seed bad yml');
        await runClassicSync(home, { repoPath: repo, sourceId });

        writeFileSync(join(repo, 'gbrain.yml'), yml);
        expect(hasUnresolvedDbOnlyDeclaration(repo, loadStorageConfig(repo))).toBe(true);
        // writeDreamPageFile must also fail closed on unresolved db_only declaration.
        const dreamBad = await writeDreamPageFile(engine, repo, 'private/z', sourceId, {
          nativeSourceId: sourceId,
          markdown: '---\ntitle: Z\n---\nSECRET\n',
        });
        expect(dreamBad).toEqual({ written: false, skipped: 'db_only' });
        expect(existsSync(join(repo, 'private/z.md'))).toBe(false);

        git(repo, 'rm', '-q', 'private/a.md');
        commitAll(repo, 'delete private/a under malformed yml');
        const inc = await runClassicSync(home, { repoPath: repo, sourceId });
        expect(inc.deleted).toBe(0);
        expect(inc.storage_invalid_kept).toBe(1);
        expect(await liveSlugs(engine, sourceId)).toEqual(['people/alice-example', 'private/a']);
      }
    }, 150_000);

    test('case-only rename with raw-case frontmatter slug (.md and .mdx) does not rebind or overwrite canonical db_only row', async () => {
      const { sourceId, repo, home } = await makeClassicSource('p4-case-rename');
      writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - media/x/\n');
      const bodyA = 'Shared content body for case-only rename protection test A.\n'.repeat(6);
      const bodyB = 'Shared content body for case-only held replay protection test B.\n'.repeat(6);
      writeMd(repo, 'media/x/A.md', 'Alpha', 'slug: media/x/A', bodyA);
      writeMd(repo, 'media/x/B.mdx', 'Beta', 'slug: media/x/B', bodyB);
      writeMd(repo, 'people/alice-example.md', 'Alice Example');
      git(repo, 'add', '-f', 'gbrain.yml', 'media/x/A.md', 'media/x/B.mdx', 'people/alice-example.md');
      commitAll(repo, 'seed uppercase media/x files');
      await runClassicSync(home, { repoPath: repo, sourceId });

      // Update DB canonical text + private label on both rows.
      await engine.executeRaw(
        `UPDATE pages SET compiled_truth = 'CANONICAL DB ALPHA', frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'media/x/a'`,
        [sourceId],
      );
      await engine.executeRaw(
        `UPDATE pages SET compiled_truth = 'CANONICAL DB BETA', frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'media/x/b'`,
        [sourceId],
      );

      // Rename media/x/A.md -> media/x/a.md retaining slug: media/x/A and older body.
      git(repo, 'mv', 'media/x/A.md', 'media/x/a.md');
      commitAll(repo, 'case-only rename media/x/A.md -> media/x/a.md');
      await runClassicSync(home, { repoPath: repo, sourceId });

      const rowsA = await engine.executeRaw<{ compiled_truth: string; source_path: string; vis: string | null }>(
        `SELECT compiled_truth, source_path, frontmatter->>'visibility' AS vis FROM pages WHERE source_id = $1 AND slug = 'media/x/a' AND deleted_at IS NULL`,
        [sourceId],
      );
      expect(rowsA.length).toBe(1);
      expect(rowsA[0]!.compiled_truth).toBe('CANONICAL DB ALPHA');
      expect(rowsA[0]!.source_path).toBe('media/x/A.md');
      expect(rowsA[0]!.vis).toBe('private');

      // Held rename replay with .mdx case-only destination: initially held by mismatched slug, then fixed to slug: media/x/B.
      git(repo, 'mv', 'media/x/B.mdx', 'media/x/b.mdx');
      writeMd(repo, 'media/x/b.mdx', 'Beta', 'slug: wrong/other', bodyB);
      commitAll(repo, 'hold media/x/b.mdx rename via frontmatter slug conflict');
      await runClassicSync(home, { repoPath: repo, sourceId });

      writeMd(repo, 'media/x/b.mdx', 'Beta', 'slug: media/x/B', bodyB);
      commitAll(repo, 'fix media/x/b.mdx to raw-case frontmatter slug');
      await runClassicSync(home, { repoPath: repo, sourceId, full: true });

      const rowsB = await engine.executeRaw<{ compiled_truth: string; source_path: string; vis: string | null }>(
        `SELECT compiled_truth, source_path, frontmatter->>'visibility' AS vis FROM pages WHERE source_id = $1 AND slug = 'media/x/b' AND deleted_at IS NULL`,
        [sourceId],
      );
      expect(rowsB.length).toBe(1);
      expect(rowsB[0]!.compiled_truth).toBe('CANONICAL DB BETA');
      expect(rowsB[0]!.source_path).toBe('media/x/B.mdx');
      expect(rowsB[0]!.vis).toBe('private');
    }, 150_000);

    test('standalone import from child directory inside configured source root keeps destination storage.db_only authority', async () => {
      const { sourceId, repo, home } = await makeClassicSource('p4-child-import');
      writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - media/x/\n');
      writeMd(repo, 'media/x/a.md', 'Tracked A', '', 'Original A.');
      writeMd(repo, 'media/x/Alias.md', 'Alias Page', '', 'Original Alias.');
      git(repo, 'add', '-f', 'gbrain.yml', 'media/x/a.md', 'media/x/Alias.md');
      commitAll(repo, 'seed destination repo');
      await runClassicSync(home, { repoPath: repo, sourceId });

      // Mark media/x/a private with a managed takes fence; untrack media/x/Alias.md and mark private.
      await engine.executeRaw(
        `UPDATE pages SET compiled_truth = 'Original A.\n\n## Takes\n<!-- gbrain:takes:begin -->\n- Durable take\n<!-- gbrain:takes:end -->', frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'media/x/a'`,
        [sourceId],
      );
      await engine.executeRaw(
        `UPDATE pages SET compiled_truth = 'CANONICAL ALIAS DB', frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'media/x/alias'`,
        [sourceId],
      );
      git(repo, 'rm', '-q', 'media/x/Alias.md');
      commitAll(repo, 'remove Alias.md');
      await runClassicSync(home, { repoPath: repo, sourceId });

      // Import from child directory <repo>/staging containing media/x/a.md and media/x/alias.md into the same source.
      const stagingDir = join(repo, 'staging');
      writeMd(stagingDir, 'media/x/a.md', 'Tracked A', '', 'Updated A from staging.');
      writeMd(stagingDir, 'media/x/alias.md', 'Alias Page', '', 'STALE STAGING ALIAS');

      expect(await isImportDbOnlySlug(engine, sourceId, 'media/x/a', stagingDir, 'media/x/a.md')).toBe(true);
      const aliasPage = await engine.getPage('media/x/alias', { sourceId });
      expect(await protectedDbOnlySlugCollisionOwner(engine, sourceId, aliasPage, stagingDir, 'media/x/alias.md')).toBe('media/x/Alias.md');

      await importFromFile(engine, join(stagingDir, 'media/x/a.md'), 'media/x/a.md', { noEmbed: true, sourceId });
      const resAlias = await importFromFile(engine, join(stagingDir, 'media/x/alias.md'), 'media/x/alias.md', { noEmbed: true, sourceId });
      expect(resAlias.skip_reason).toBe('slug_collision');

      const rowA = await engine.executeRaw<{ compiled_truth: string; vis: string | null }>(
        `SELECT compiled_truth, frontmatter->>'visibility' AS vis FROM pages WHERE source_id = $1 AND slug = 'media/x/a' AND deleted_at IS NULL`,
        [sourceId],
      );
      expect(rowA[0]!.vis).toBe('private');
      expect(rowA[0]!.compiled_truth).toContain('<!-- gbrain:takes:begin -->');
      const rowAlias = await engine.executeRaw<{ compiled_truth: string; vis: string | null; source_path: string }>(
        `SELECT compiled_truth, frontmatter->>'visibility' AS vis, source_path FROM pages WHERE source_id = $1 AND slug = 'media/x/alias' AND deleted_at IS NULL`,
        [sourceId],
      );
      expect(rowAlias[0]!.compiled_truth).toBe('CANONICAL ALIAS DB');
      expect(rowAlias[0]!.vis).toBe('private');
      expect(rowAlias[0]!.source_path).toBe('media/x/Alias.md');
    }, 150_000);

    test('in-tier db_only moves on sync --full, amended commits, and chained renames keep visibility: private with zero public copies', async () => {
      const { sourceId, repo, home } = await makeClassicSource('p4-intier-full-chain');
      writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
      const bodyId = 'Private meeting with external frontmatter id for full sync and amend move test.\n'.repeat(5);
      const bodyNoId = 'Private meeting without frontmatter id for first-seen full sync rename test.\n'.repeat(5);
      const bodyP1 = 'Chained private meeting one content.\n'.repeat(5);
      const bodyP2 = 'Chained private meeting two content.\n'.repeat(5);
      writeMd(repo, 'meetings/a.md', 'With ID', 'id: move-id-1', bodyId);
      writeMd(repo, 'meetings/old.md', 'No ID', '', bodyNoId);
      writeMd(repo, 'meetings/p1.md', 'Chain One', '', bodyP1);
      writeMd(repo, 'meetings/p2.md', 'Chain Two', '', bodyP2);
      writeMd(repo, 'people/alice-example.md', 'Alice Example');
      git(repo, 'add', '-f', 'gbrain.yml', 'meetings', 'people');
      commitAll(repo, 'seed in-tier full/chain fixtures');
      await runClassicSync(home, { repoPath: repo, sourceId });

      // Mark all 4 db_only rows private in DB only (not in markdown frontmatter).
      await engine.executeRaw(
        `UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug LIKE 'meetings/%'`,
        [sourceId],
      );

      const remoteCtx = { engine, remote: true, localFederatedSourceIds: [sourceId] } as unknown as OperationContext;

      // (a) B1: git mv with frontmatter.id + edit + amended commit -> sync --full must move in place keeping private.
      git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
      writeMd(repo, 'meetings/b.md', 'With ID', 'id: move-id-1', bodyId + '\nAmended edit.');
      git(repo, 'add', '-f', 'meetings/b.md');
      git(repo, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '--amend', '--no-edit');
      await runClassicSync(home, { repoPath: repo, sourceId, full: true });
      expect(await liveSlugs(engine, sourceId)).not.toContain('meetings/a');
      expect(await liveSlugs(engine, sourceId)).toContain('meetings/b');
      await expect(operationsByName.get_page.handler(remoteCtx, { slug: 'meetings/b', source_id: sourceId })).rejects.toThrow('Page not found');

      // Delayed B1 variant: pure identical git mv -> sync --full -> subsequent edit stays private single row.
      git(repo, 'mv', 'meetings/b.md', 'meetings/c.md');
      commitAll(repo, 'identical move meetings/b -> meetings/c');
      await runClassicSync(home, { repoPath: repo, sourceId, full: true });
      writeMd(repo, 'meetings/c.md', 'With ID', 'id: move-id-1', bodyId + '\nAmended edit.\nSecond edit.');
      commitAll(repo, 'edit meetings/c after identical full-sync move');
      await runClassicSync(home, { repoPath: repo, sourceId });
      expect(await liveSlugs(engine, sourceId)).not.toContain('meetings/b');
      expect(await liveSlugs(engine, sourceId)).toContain('meetings/c');
      await expect(operationsByName.get_page.handler(remoteCtx, { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');

      // (b) F4: pure rename WITHOUT frontmatter.id first observed by sync --full (before any incremental sync).
      git(repo, 'mv', 'meetings/old.md', 'meetings/new.md');
      commitAll(repo, 'pure rename without id');
      await runClassicSync(home, { repoPath: repo, sourceId, full: true });
      expect(await liveSlugs(engine, sourceId)).not.toContain('meetings/old');
      expect(await liveSlugs(engine, sourceId)).toContain('meetings/new');
      await expect(operationsByName.get_page.handler(remoteCtx, { slug: 'meetings/new', source_id: sourceId })).rejects.toThrow('Page not found');

      // (c) L2: chained rename inside db_only (p2 -> p3 and p1 -> p2 in one commit) keeps both private.
      git(repo, 'mv', 'meetings/p2.md', 'meetings/p3.md');
      git(repo, 'mv', 'meetings/p1.md', 'meetings/p2.md');
      commitAll(repo, 'chained rename p2->p3 and p1->p2');
      await runClassicSync(home, { repoPath: repo, sourceId });
      expect(await liveSlugs(engine, sourceId)).not.toContain('meetings/p1');
      expect(await liveSlugs(engine, sourceId)).toContain('meetings/p2');
      expect(await liveSlugs(engine, sourceId)).toContain('meetings/p3');
      await expect(operationsByName.get_page.handler(remoteCtx, { slug: 'meetings/p2', source_id: sourceId })).rejects.toThrow('Page not found');
      await expect(operationsByName.get_page.handler(remoteCtx, { slug: 'meetings/p3', source_id: sourceId })).rejects.toThrow('Page not found');
    }, 150_000);

    test('paired untrack+copy inside db_only does not rekey still-present origin, and invalid-config rename holds destination without leaking private copy', async () => {
      const { sourceId, repo, home } = await makeClassicSource('p4-untrack-and-invalid-mv');
      writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
      const copyBody = 'Identical body for paired untrack+copy inside same db_only tier.\n'.repeat(6);
      const secretBody = 'Confidential note moved while gbrain.yml is temporarily invalid.\n'.repeat(6);
      writeMd(repo, 'meetings/old.md', 'Old Stay', '', copyBody);
      writeMd(repo, 'meetings/secret.md', 'Secret Move', '', secretBody);
      writeMd(repo, 'people/alice-example.md', 'Alice Example');
      git(repo, 'add', '-f', 'gbrain.yml', 'meetings', 'people');
      commitAll(repo, 'seed F5 and L1 fixtures');
      await runClassicSync(home, { repoPath: repo, sourceId });

      await engine.executeRaw(
        `UPDATE pages SET compiled_truth = 'CANONICAL OLD DB', frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/old'`,
        [sourceId],
      );
      await engine.executeRaw(
        `UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/secret'`,
        [sourceId],
      );

      // git rm --cached keeps meetings/old.md on disk + force-add identical meetings/copy.md in same tier.
      git(repo, 'rm', '-q', '--cached', 'meetings/old.md');
      writeMd(repo, 'meetings/copy.md', 'Old Stay', '', copyBody);
      git(repo, 'add', '-f', 'meetings/copy.md');
      git(repo, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'paired untrack + copy inside db_only');
      expect(git(repo, 'diff', '--name-status', '-M', 'HEAD~1', 'HEAD')).toContain('R100\tmeetings/old.md\tmeetings/copy.md');
      expect(existsSync(join(repo, 'meetings/old.md'))).toBe(true);
      await runClassicSync(home, { repoPath: repo, sourceId });

      const oldRows = await engine.executeRaw<{ compiled_truth: string; vis: string | null }>(
        `SELECT compiled_truth, frontmatter->>'visibility' AS vis FROM pages WHERE source_id = $1 AND slug = 'meetings/old' AND deleted_at IS NULL`,
        [sourceId],
      );
      expect(oldRows.length).toBe(1);
      expect(oldRows[0]!.compiled_truth).toBe('CANONICAL OLD DB');
      expect(oldRows[0]!.vis).toBe('private');

      // real git mv inside db_only while gbrain.yml is invalid MUST NOT publish an unlabelled copy.
      writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_tracked:\n    - meetings/\n  db_only:\n    - meetings/\n');
      git(repo, 'mv', 'meetings/secret.md', 'meetings/moved-invalid.md');
      git(repo, 'add', 'gbrain.yml');
      git(repo, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'rename inside db_only while gbrain.yml is invalid');
      const invRes = await runClassicSync(home, { repoPath: repo, sourceId });
      expect(invRes.storage_invalid_kept).toBeGreaterThanOrEqual(1);
      expect(await liveSlugs(engine, sourceId)).toContain('meetings/secret');
      expect(await liveSlugs(engine, sourceId)).not.toContain('meetings/moved-invalid');

      const remoteCtx = { engine, remote: true, localFederatedSourceIds: [sourceId] } as unknown as OperationContext;
      await expect(operationsByName.get_page.handler(remoteCtx, { slug: 'meetings/moved-invalid', source_id: sourceId })).rejects.toThrow('Page not found');

      // Fixing gbrain.yml and running full sync moves meetings/secret -> meetings/moved-invalid keeping private!
      writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
      git(repo, 'add', 'gbrain.yml');
      git(repo, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'fix gbrain.yml');
      await runClassicSync(home, { repoPath: repo, sourceId, full: true });
      expect(await liveSlugs(engine, sourceId)).toContain('meetings/moved-invalid');
      await expect(operationsByName.get_page.handler(remoteCtx, { slug: 'meetings/moved-invalid', source_id: sourceId })).rejects.toThrow('Page not found');
    }, 150_000);

    test('flattened code aliases and >24MiB streamed Markdown respect protected db_only ownership and privacy', async () => {
      // flattened --strategy code alias colliding with untracked db_only code file.
      const code = await makeClassicSource('p4-code-alias');
      writeFileSync(join(code.repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - media/x/\n');
      mkdirSync(join(code.repo, 'media/x'), { recursive: true });
      writeFileSync(join(code.repo, 'media/x/a.ts'), 'export const canonicalSecret = 1;\n');
      git(code.repo, 'add', '-f', 'gbrain.yml', 'media/x/a.ts');
      commitAll(code.repo, 'seed db_only code file');
      await runClassicSync(code.home, { repoPath: code.repo, sourceId: code.sourceId, strategy: 'code' });

      git(code.repo, 'rm', '-q', 'media/x/a.ts');
      writeFileSync(join(code.repo, 'media-x-a.ts'), 'export const spoofAlias = 2;\n');
      git(code.repo, 'add', '-f', 'media-x-a.ts');
      commitAll(code.repo, 'replace db_only code file with flattened alias');

      await runClassicSync(code.home, { repoPath: code.repo, sourceId: code.sourceId, strategy: 'code' });
      await runClassicSync(code.home, { repoPath: code.repo, sourceId: code.sourceId, strategy: 'code', full: true });

      const codeRows = await engine.executeRaw<{ compiled_truth: string; source_path: string }>(
        `SELECT compiled_truth, source_path FROM pages WHERE source_id = $1 AND slug = 'media-x-a-ts' AND deleted_at IS NULL`,
        [code.sourceId],
      );
      expect(codeRows.length).toBe(1);
      expect(codeRows[0]!.source_path).toBe('media/x/a.ts');
      expect(codeRows[0]!.compiled_truth).toContain('canonicalSecret');

      // Deleting the alias file must NOT delete the original db_only code page.
      git(code.repo, 'rm', '-q', 'media-x-a.ts');
      commitAll(code.repo, 'remove alias file');
      await runClassicSync(code.home, { repoPath: code.repo, sourceId: code.sourceId, strategy: 'code' });
      expect(await liveSlugs(engine, code.sourceId)).toContain('media-x-a-ts');

      // >24MiB streamed Markdown must hold db_only edits (preserving visibility: private) and skip protected aliases.
      const prevSeg = await engine.getConfig('pages.segmented_storage');
      await engine.setConfig('pages.segmented_storage', 'on');
      try {
        const big = await makeClassicSource('p4-streamed-md');
        writeFileSync(join(big.repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - media/x/\n    - "Meeting Notes/"\n');
        writeMd(big.repo, 'media/x/big.md', 'Big Private', '', 'Original private text.');
        writeMd(big.repo, 'Meeting Notes/big-alias.md', 'Big Alias', '', 'Original alias text.');
        git(big.repo, 'add', '-f', 'gbrain.yml', 'media/x/big.md', 'Meeting Notes/big-alias.md');
        commitAll(big.repo, 'seed streamed db_only pages');
        await runClassicSync(big.home, { repoPath: big.repo, sourceId: big.sourceId });

        await engine.executeRaw(
          `UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug IN ('media/x/big', 'meeting-notes/big-alias')`,
          [big.sourceId],
        );
        git(big.repo, 'rm', '-q', 'Meeting Notes/big-alias.md');
        commitAll(big.repo, 'remove Meeting Notes/big-alias.md');
        await runClassicSync(big.home, { repoPath: big.repo, sourceId: big.sourceId });

        const policy = await readPageBodyPolicy(engine);
        expect(policy.segmented).toBe(true);
        const hugePad = 'Valid markdown paragraph text for streamed import guard verification.\n\n'.repeat(380_000);
        writeFileSync(join(big.repo, 'media/x/big.md'), `---\ntitle: Big Private\n---\n${hugePad}`);
        mkdirSync(join(big.repo, 'meeting-notes'), { recursive: true });
        writeFileSync(join(big.repo, 'meeting-notes/big-alias.md'), `---\ntitle: Big Alias\n---\n${hugePad}`);

        const bigEditRes = await importFromFile(engine, join(big.repo, 'media/x/big.md'), 'media/x/big.md', {
          noEmbed: true, sourceId: big.sourceId, bodyPolicy: policy,
        });
        expect(bigEditRes.status).toBe('skipped');
        expect(bigEditRes.skip_reason).toBe('file_too_large');
        expect(bigEditRes.error).toContain('db_only page edits require inline privacy and fence preservation');

        const bigAliasRes = await importFromFile(engine, join(big.repo, 'meeting-notes/big-alias.md'), 'meeting-notes/big-alias.md', {
          noEmbed: true, sourceId: big.sourceId, bodyPolicy: policy,
        });
        expect(bigAliasRes.status).toBe('skipped');
        expect(bigAliasRes.skip_reason).toBe('slug_collision');

        const bigRows = await engine.executeRaw<{ slug: string; vis: string | null; source_path: string }>(
          `SELECT slug, frontmatter->>'visibility' AS vis, source_path FROM pages WHERE source_id = $1 AND slug IN ('media/x/big', 'meeting-notes/big-alias') AND deleted_at IS NULL ORDER BY slug`,
          [big.sourceId],
        );
        expect(bigRows).toEqual([
          { slug: 'media/x/big', vis: 'private', source_path: 'media/x/big.md' },
          { slug: 'meeting-notes/big-alias', vis: 'private', source_path: 'Meeting Notes/big-alias.md' },
        ]);
      } finally {
        if (prevSeg === null || prevSeg === undefined) {
          await engine.executeRaw(`DELETE FROM config WHERE key = 'pages.segmented_storage'`, []);
        } else {
          await engine.setConfig('pages.segmented_storage', prevSeg);
        }
      }
    }, 150_000);

    test('anchored/indentless/dangling-symlink/case-folded db_only configs fail closed and Archive [old]/ resolves cleanly', async () => {
      // anchored flow mapping and indentless anchored/tagged/nested/glob/unclosed items must fail closed.
      const trickyYamls = [
        'storage: &tier {db_only: [meetings/]}\n',
        'storage:\n  db_only:\n  - people/\n  - &m meetings/\n',
        'storage:\n  db_only:\n  - people/\n  - !!str meetings/\n',
        'storage:\n  db_only:\n  - people/\n  - - meetings/\n',
        'storage:\n  db_only:\n  - people/\n  - [meetings/, x/]\n',
        'storage:\n  db_only:\n  - people/\n  - meetings/**\n',
        'storage:\n  db_only:\n  - people/\n  - "meetings/\n',
      ];
      for (const [idx, yml] of trickyYamls.entries()) {
        const { sourceId, repo, home } = await makeClassicSource(`p5-yaml-${idx}`);
        writeMd(repo, 'meetings/a.md', 'Meeting A');
        writeMd(repo, 'people/alice-example.md', 'Alice Example');
        commitAll(repo, 'seed tricky yaml case');
        await runClassicSync(home, { repoPath: repo, sourceId });

        writeFileSync(join(repo, 'gbrain.yml'), yml);
        expect(hasUnresolvedDbOnlyDeclaration(repo, loadStorageConfig(repo))).toBe(true);
        const dreamRes = await writeDreamPageFile(engine, repo, 'meetings/z', sourceId, {
          nativeSourceId: sourceId,
          markdown: '---\ntitle: Z\n---\nSECRET\n',
        });
        expect(dreamRes).toEqual({ written: false, skipped: 'db_only' });
        expect(existsSync(join(repo, 'meetings/z.md'))).toBe(false);

        git(repo, 'rm', '-q', 'meetings/a.md');
        commitAll(repo, 'remove meetings/a under tricky yaml');
        const inc = await runClassicSync(home, { repoPath: repo, sourceId });
        expect(inc.deleted).toBe(0);
        expect(inc.storage_invalid_kept).toBe(1);
        expect(await liveSlugs(engine, sourceId)).toEqual(['meetings/a', 'people/alice-example']);
      }

 // regression: valid YAML literal dir `- Archive [old]/` resolves at both deeper and same indent
      // and is excluded by createSyncBaselineCommit.
      for (const [label, indent] of [['same', '  '], ['deeper', '    ']] as const) {
        const baseDir = join(workDir, `p5-archive-bracket-${label}-${++seq}`);
        mkdirSync(join(baseDir, 'Archive [old]'), { recursive: true });
        mkdirSync(join(baseDir, 'people'), { recursive: true });
        git(baseDir, 'init', '-qb', 'main');
        writeFileSync(join(baseDir, 'gbrain.yml'), `storage:\n  db_only:\n${indent}- Archive [old]/\n`);
        writeMd(baseDir, 'Archive [old]/s.md', 'Archived Secret');
        writeMd(baseDir, 'people/alice-example.md', 'Alice Example');
        const cfg = loadStorageConfig(baseDir);
        expect(cfg?.db_only).toEqual(['Archive [old]/']);
        expect(hasUnresolvedDbOnlyDeclaration(baseDir, cfg)).toBe(false);
        createSyncBaselineCommit(baseDir);
        const committed = git(baseDir, 'ls-tree', '-r', '--name-only', 'HEAD').split('\n').filter(Boolean);
        expect(committed).not.toContain('Archive [old]/s.md');
        expect(committed).toContain('people/alice-example.md');
      }

 // dangling symlink gbrain.yml throws from loadStorageConfig/hasUnresolvedDbOnlyDeclaration
      // and fails closed in writeDreamPageFile (never writes or commits meetings/z.md).
      const sym = await makeClassicSource('p5-dangling-symlink');
      writeMd(sym.repo, 'people/alice-example.md', 'Alice Example');
      commitAll(sym.repo, 'seed dangling symlink write test');
      await runClassicSync(sym.home, { repoPath: sym.repo, sourceId: sym.sourceId });
      symlinkSync('/nonexistent/missing-gbrain.yml', join(sym.repo, 'gbrain.yml'));
      expect(() => loadStorageConfig(sym.repo)).toThrow();
      expect(() => hasUnresolvedDbOnlyDeclaration(sym.repo, null)).toThrow();
      const symDream = await writeDreamPageFile(engine, sym.repo, 'meetings/z', sym.sourceId, {
        nativeSourceId: sym.sourceId,
        markdown: '---\ntitle: Secret Z\n---\nPRIVATE\n',
      });
      expect(symDream).toEqual({ written: false, skipped: 'db_only' });
      expect(existsSync(join(sym.repo, 'meetings/z.md'))).toBe(false);

      // uppercase db_only: [Meetings/] must match lowercase slug meetings/z in writeDreamPageFile.
      const upper = await makeClassicSource('p5-upper-db-only');
      writeFileSync(join(upper.repo, 'gbrain.yml'), 'storage:\n  db_only: [Meetings/]\n');
      writeMd(upper.repo, 'people/alice-example.md', 'Alice Example');
      commitAll(upper.repo, 'seed uppercase db_only');
      await runClassicSync(upper.home, { repoPath: upper.repo, sourceId: upper.sourceId });
      const upperDream = await writeDreamPageFile(engine, upper.repo, 'meetings/z', upper.sourceId, {
        nativeSourceId: upper.sourceId,
        markdown: '---\ntitle: Secret Upper\n---\nPRIVATE\n',
      });
      expect(upperDream).toEqual({ written: false, skipped: 'db_only' });
      expect(existsSync(join(upper.repo, 'meetings/z.md'))).toBe(false);
    }, 150_000);

    test('invalid gbrain.yml holds owner label repairs instead of writing DB-only and losing private labels', async () => {
      const { sourceId, repo, home } = await makeClassicSource('p5-rt5-1-label-repair');
      writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_tracked:\n    - meetings/\n  db_only:\n    - meetings/\n');
      writeMd(repo, 'people/alice-example.md', 'Alice Example', '', 'Sensitive HR record.');
      commitAll(repo, 'seed tracked page with invalid gbrain.yml');
      await runClassicSync(home, { repoPath: repo, sourceId });

      const target = await derivedFileTarget(engine, 'people/alice-example', sourceId);
      expect(target).toEqual({ ok: false, skipped: 'storage_invalid' });
      const ownerTarget = await ownerRepairFile(engine, sourceId, 'people/alice-example');
      expect(ownerTarget).toEqual({ ok: false, reason: 'storage_invalid' });

      const snap = await engine.readPageSnapshot('people/alice-example', { sourceId });
      expect(snap).not.toBeNull();
      const outcome = await writeLabelFile(engine, { source_id: sourceId, slug: 'people/alice-example' }, {
        revision: snap!.revision,
        content: '---\ntitle: Alice Example\nvisibility: private\n---\nSensitive HR record.\n',
        edit: { set: { visibility: 'private' }, remove: [] },
        embed: false,
        preview: 'gbrain repair visibility --slug people/alice-example',
        path: 'people/alice-example.md',
      });
      expect(typeof outcome).toBe('object');
      expect(outcome).toMatchObject({ applied: false, outcome: 'file_backed' });
      expect((outcome as { reason: string }).reason).toContain('storage_invalid');
      // File was not silently bypassed into a DB-only repair.
      const row = await engine.executeRaw<{ vis: string | null }>(
        `SELECT frontmatter->>'visibility' AS vis FROM pages WHERE source_id = $1 AND slug = 'people/alice-example'`,
        [sourceId],
      );
      expect(row[0]?.vis).toBeNull();
    }, 150_000);

    test('identical stub or template-shared id in db_only never hijacks an existing absent-file db_only page', async () => {
      const { sourceId, repo, home } = await makeClassicSource('p5-rt5-2-stub-dedup');
      writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
      writeMd(repo, 'people/alice-example.md', 'Alice Example');
      commitAll(repo, 'seed db_only source');
      await runClassicSync(home, { repoPath: repo, sourceId });

      // Trigger A: standalone import of three identical standup stubs whose staging files are deleted after each import.
      const stub = '---\ntitle: Standup\n---\nNo updates today.\n';
      for (const rel of ['meetings/2025-12-01.md', 'meetings/2025-12-08.md', 'meetings/2025-12-15.md']) {
        mkdirSync(join(repo, 'meetings'), { recursive: true });
        writeFileSync(join(repo, rel), stub);
        await importFromFile(engine, join(repo, rel), rel, { noEmbed: true, sourceId });
        unlinkSync(join(repo, rel));
      }
      expect(await liveSlugs(engine, sourceId)).toEqual([
        'meetings/2025-12-01',
        'meetings/2025-12-08',
        'meetings/2025-12-15',
        'people/alice-example',
      ]);

      // Trigger B (classic sync) + (shared template id): remove untracked stubs, then commit new identical/shared-id files.
      writeMd(repo, 'meetings/stub-a.md', 'Stub', '', 'Identical stub body.');
      writeMd(repo, 'meetings/w1.md', 'Weekly', 'id: shared-tpl-1', 'Week 1 private notes.');
      git(repo, 'add', '-f', 'meetings/stub-a.md', 'meetings/w1.md');
      commitAll(repo, 'seed stub-a and w1');
      await runClassicSync(home, { repoPath: repo, sourceId });
      await engine.executeRaw(
        `UPDATE pages SET compiled_truth = 'CANONICAL W1 DB TEXT' WHERE source_id = $1 AND slug = 'meetings/w1'`,
        [sourceId],
      );

      git(repo, 'rm', '-q', 'meetings/stub-a.md', 'meetings/w1.md');
      commitAll(repo, 'remove stub-a and w1 from git');
      await runClassicSync(home, { repoPath: repo, sourceId });

      writeMd(repo, 'meetings/stub-b.md', 'Stub', '', 'Identical stub body.');
      writeMd(repo, 'meetings/w2.md', 'Weekly', 'id: shared-tpl-1', 'Week 2 completely different notes.');
      git(repo, 'add', '-f', 'meetings/stub-b.md', 'meetings/w2.md');
      commitAll(repo, 'add identical stub-b and shared-id w2');
      await runClassicSync(home, { repoPath: repo, sourceId });
      await runClassicSync(home, { repoPath: repo, sourceId, full: true });

      const slugs = await liveSlugs(engine, sourceId);
      expect(slugs).toContain('meetings/stub-a');
      expect(slugs).toContain('meetings/stub-b');
      expect(slugs).toContain('meetings/w1');
      expect(slugs).toContain('meetings/w2');
      const w1Row = await engine.executeRaw<{ compiled_truth: string }>(
        `SELECT compiled_truth FROM pages WHERE source_id = $1 AND slug = 'meetings/w1' AND deleted_at IS NULL`,
        [sourceId],
      );
      expect(w1Row[0]?.compiled_truth).toBe('CANONICAL W1 DB TEXT');
    }, 150_000);

    test('invalid-config rename holds persist across edits, sync --full, direct --full, and DB revision changes', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const body = 'Confidential private meeting body that must never leak unlabelled.\n'.repeat(6);

      // Row 1: invalid config + git mv -> incremental sync -> STILL invalid + edit moved.md + incremental sync -> must stay held.
      {
        const { sourceId, repo, home } = await makeClassicSource('p5-rt5-4-row1');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/secret.md', 'Secret 1', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/secret.md');
        commitAll(repo, 'seed row1');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/secret'`, [sourceId]);

        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_tracked:\n    - meetings/\n  db_only:\n    - meetings/\n');
        git(repo, 'mv', 'meetings/secret.md', 'meetings/moved.md');
        git(repo, 'add', 'gbrain.yml');
        commitAll(repo, 'rename while invalid');
        await runClassicSync(home, { repoPath: repo, sourceId });

        writeMd(repo, 'meetings/moved.md', 'Secret 1', '', body + '\nEdited while still invalid.');
        git(repo, 'add', '-f', 'meetings/moved.md');
        commitAll(repo, 'edit moved while still invalid');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await runClassicSync(home, { repoPath: repo, sourceId, full: true });

        expect(await liveSlugs(engine, sourceId)).toContain('meetings/secret');
        expect(await liveSlugs(engine, sourceId)).not.toContain('meetings/moved');
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/moved', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // Row 2: invalid config + git mv + 1-line edit in same commit (Git R095) -> sync -> fix config -> sync --full -> moves keeping private.
      {
        const { sourceId, repo, home } = await makeClassicSource('p5-rt5-4-row2');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/secret.md', 'Secret 2', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/secret.md');
        commitAll(repo, 'seed row2');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/secret'`, [sourceId]);

        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_tracked:\n    - meetings/\n  db_only:\n    - meetings/\n');
        git(repo, 'mv', 'meetings/secret.md', 'meetings/moved.md');
        writeMd(repo, 'meetings/moved.md', 'Secret 2', '', body + '\nOne-line edit in rename commit.');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/moved.md');
        commitAll(repo, 'edited rename while invalid');
        await runClassicSync(home, { repoPath: repo, sourceId });
        expect(await liveSlugs(engine, sourceId)).not.toContain('meetings/moved');

        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        git(repo, 'add', 'gbrain.yml');
        commitAll(repo, 'fix gbrain.yml');
        await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        expect(await liveSlugs(engine, sourceId)).not.toContain('meetings/secret');
        expect(await liveSlugs(engine, sourceId)).toContain('meetings/moved');
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/moved', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // Row 3: invalid config + git mv -> DIRECT sync --full (no prior incremental sync) -> must hold, never publish.
      {
        const { sourceId, repo, home } = await makeClassicSource('p5-rt5-4-row3');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/secret.md', 'Secret 3', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/secret.md');
        commitAll(repo, 'seed row3');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/secret'`, [sourceId]);

        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_tracked:\n    - meetings/\n  db_only:\n    - meetings/\n');
        git(repo, 'mv', 'meetings/secret.md', 'meetings/moved.md');
        git(repo, 'add', 'gbrain.yml');
        commitAll(repo, 'rename while invalid before direct full sync');
        await runClassicSync(home, { repoPath: repo, sourceId, full: true });

        expect(await liveSlugs(engine, sourceId)).toContain('meetings/secret');
        expect(await liveSlugs(engine, sourceId)).not.toContain('meetings/moved');
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/moved', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // Row 4: invalid config + git mv -> sync -> DB row revision changes -> fix config -> sync --full -> stays held (rename_source_changed), never leaks.
      {
        const { sourceId, repo, home } = await makeClassicSource('p5-rt5-4-row4');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/secret.md', 'Secret 4', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/secret.md');
        commitAll(repo, 'seed row4');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/secret'`, [sourceId]);

        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_tracked:\n    - meetings/\n  db_only:\n    - meetings/\n');
        git(repo, 'mv', 'meetings/secret.md', 'meetings/moved.md');
        git(repo, 'add', 'gbrain.yml');
        commitAll(repo, 'rename while invalid row4');
        await runClassicSync(home, { repoPath: repo, sourceId });

        // Mutate the DB row's body & revision while the rename is held.
        await engine.putPage('meetings/secret', {
          type: 'meeting',
          title: 'Secret 4',
          compiled_truth: 'DB-ONLY UPDATE WHILE HELD',
          timeline: '',
          frontmatter: { visibility: 'private' },
        }, { sourceId });
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        git(repo, 'add', 'gbrain.yml');
        commitAll(repo, 'fix gbrain.yml after DB edit');
        await runClassicSync(home, { repoPath: repo, sourceId, full: true });

        expect(await liveSlugs(engine, sourceId)).toContain('meetings/secret');
        expect(await liveSlugs(engine, sourceId)).not.toContain('meetings/moved');
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/moved', source_id: sourceId })).rejects.toThrow('Page not found');
      }
    }, 150_000);

    test('edited chained db_only renames preserve privacy, case-collision full replay respects #3942 ownership, and conflicting frontmatter ids veto replay', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;

      // B5a (incremental) + B5b (full): chained db_only move p2->p3, p1->p2 with an edit on p2 (and short-file edit on both).
      for (const mode of ['incremental', 'full'] as const) {
        const { sourceId, repo, home } = await makeClassicSource(`p5-b5-chain-${mode}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        const bodyP1 = 'Alpha private roadmap details for meeting one.\n'.repeat(12);
        const bodyP2 = 'Beta confidential hiring notes for meeting two.\n'.repeat(12);
        writeMd(repo, 'meetings/p1.md', 'Chain Alpha', '', bodyP1);
        writeMd(repo, 'meetings/p2.md', 'Chain Beta', '', bodyP2);
        writeMd(repo, 'meetings/s1.md', 'Short One', '', 'Short secret body one.');
        writeMd(repo, 'meetings/s2.md', 'Short Two', '', 'Short secret body two.');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings');
        commitAll(repo, 'seed edited chain fixtures');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(
          `UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug LIKE 'meetings/%'`,
          [sourceId],
        );

        git(repo, 'mv', 'meetings/p2.md', 'meetings/p3.md');
        git(repo, 'mv', 'meetings/p1.md', 'meetings/p2.md');
        writeMd(repo, 'meetings/p2.md', 'Chain Alpha', '', bodyP1 + '\nOne appended line on moved p2.');
        git(repo, 'mv', 'meetings/s2.md', 'meetings/s3.md');
        git(repo, 'mv', 'meetings/s1.md', 'meetings/s2.md');
        writeMd(repo, 'meetings/s2.md', 'Short One', '', 'Short secret body one.\nAppended.');
        writeMd(repo, 'meetings/s3.md', 'Short Two', '', 'Short secret body two.\nAppended.');
        git(repo, 'add', '-f', 'meetings/p2.md', 'meetings/p3.md', 'meetings/s2.md', 'meetings/s3.md');
        commitAll(repo, 'edited chained renames');

        await runClassicSync(home, { repoPath: repo, sourceId, full: mode === 'full' });
        for (const s of ['meetings/p2', 'meetings/p3', 'meetings/s2', 'meetings/s3']) {
          expect(await liveSlugs(engine, sourceId)).toContain(s);
          await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: s, source_id: sourceId })).rejects.toThrow('Page not found');
        }
        expect(await liveSlugs(engine, sourceId)).not.toContain('meetings/p1');
        expect(await liveSlugs(engine, sourceId)).not.toContain('meetings/s1');
      }

      // case-sensitive collision twin meetings/a.md -> meetings/b.md on sync --full must NOT steal meetings/A.md's private row.
      {
        const { sourceId, repo, home } = await makeClassicSource('p5-b6-case-twin');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/A.md', 'Private Upper', '', 'SECRET UPPER BODY');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/A.md');
        commitAll(repo, 'seed uppercase private page');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        writeMd(repo, 'meetings/a.md', 'Skipped Lower', '', 'UNRELATED LOWER BODY\n'.repeat(6));
        git(repo, 'add', '-f', 'meetings/a.md');
        commitAll(repo, 'add colliding lowercase twin');
        await runClassicSync(home, { repoPath: repo, sourceId });

        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'rename only the skipped lowercase twin to b.md');
        await runClassicSync(home, { repoPath: repo, sourceId, full: true });

        const upperRow = await engine.executeRaw<{ source_path: string; vis: string | null; compiled_truth: string }>(
          `SELECT source_path, frontmatter->>'visibility' AS vis, compiled_truth FROM pages WHERE source_id = $1 AND slug = 'meetings/a' AND deleted_at IS NULL`,
          [sourceId],
        );
        expect(upperRow).toHaveLength(1);
        expect(upperRow[0]!.source_path).toBe('meetings/A.md');
        expect(upperRow[0]!.vis).toBe('private');
        expect(upperRow[0]!.compiled_truth).toContain('SECRET UPPER BODY');
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/a', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // sync --full replay must apply confirmRenameIdentities and reject conflicting frontmatter.id pairs.
      {
        const { sourceId, repo, home } = await makeClassicSource('p5-b7-id-veto');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        const boiler = Array.from({ length: 40 }, (_, i) => `Standard template boilerplate line number ${i}.`).join('\n');
        writeMd(repo, 'meetings/id-first.md', 'First Note', 'id: first', `${boiler}\nFirst tail.`);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/id-first.md');
        commitAll(repo, 'seed first id page');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/id-first'`, [sourceId]);

        const [beforeFirst] = await engine.executeRaw<{ id: number | string }>(
          `SELECT id FROM pages WHERE source_id = $1 AND slug = 'meetings/id-first'`,
          [sourceId],
        );
        git(repo, 'rm', '-q', 'meetings/id-first.md');
        writeMd(repo, 'meetings/id-second.md', 'Second Note', 'id: second', `${boiler}\nSecond tail.`);
        git(repo, 'add', '-f', 'meetings/id-second.md');
        commitAll(repo, 'delete id:first and add high-similarity id:second');
        await runClassicSync(home, { repoPath: repo, sourceId, full: true });

        const rows = await engine.executeRaw<{ id: number | string; slug: string; fm_id: string | null; vis: string | null }>(
          `SELECT id, slug, frontmatter->>'id' AS fm_id, frontmatter->>'visibility' AS vis FROM pages WHERE source_id = $1 AND slug IN ('meetings/id-first', 'meetings/id-second') AND deleted_at IS NULL ORDER BY slug`,
          [sourceId],
        );
        expect(rows.map(r => r.slug)).toEqual(['meetings/id-first', 'meetings/id-second']);
        expect(Number(rows[0]!.id)).toBe(Number(beforeFirst!.id));
        expect(rows[0]!.fm_id).toBe('first');
        expect(rows[0]!.vis).toBe('private');
        expect(Number(rows[1]!.id)).not.toBe(Number(beforeFirst!.id));
        expect(rows[1]!.fm_id).toBe('second');
      }
    }, 150_000);
    test('copy-plus-edit-original in db_only keeps original page id, versions, and visibility: private', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const long = Array.from({ length: 30 }, (_, i) => `Private roadmap paragraph ${i} about acme-example.`).join('\n');

      for (const full of [false, true]) {
        // snap + snapdata: exact copy then edit original; original must keep id, versions, and private label.
        {
          const { sourceId, repo, home } = await makeClassicSource(`p6-rt6-1-snap-${full}`);
          writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
          writeMd(repo, 'meetings/plan.md', 'Plan', '', long);
          git(repo, 'add', '-f', 'gbrain.yml', 'meetings/plan.md');
          commitAll(repo, 'seed plan');
          await runClassicSync(home, { repoPath: repo, sourceId });
          await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/plan'`, [sourceId]);
          const [before] = await engine.executeRaw<{ id: number | string }>(`SELECT id FROM pages WHERE source_id = $1 AND slug = 'meetings/plan'`, [sourceId]);
          await engine.executeRaw(`INSERT INTO page_versions (page_id, compiled_truth) VALUES ($1, 'plan-history-marker')`, [Number(before!.id)]);

          copyFileSync(join(repo, 'meetings/plan.md'), join(repo, 'meetings/plan-v1.md'));
          writeMd(repo, 'meetings/plan.md', 'Plan', '', `${long}\nNEW SECRET: acquisition terms for acme-example.`);
          git(repo, 'add', '-f', 'meetings/plan.md', 'meetings/plan-v1.md');
          commitAll(repo, 'snapshot copy + edit original');
          await runClassicSync(home, { repoPath: repo, sourceId, full });

          const [afterPlan] = await engine.executeRaw<{ id: number | string; vis: string | null }>(
            `SELECT id, frontmatter->>'visibility' AS vis FROM pages WHERE source_id = $1 AND slug = 'meetings/plan' AND deleted_at IS NULL`,
            [sourceId],
          );
          expect(Number(afterPlan?.id)).toBe(Number(before!.id));
          expect(afterPlan?.vis).toBe('private');
          await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/plan', source_id: sourceId })).rejects.toThrow('Page not found');
          const [vers] = await engine.executeRaw<{ n: number }>(
            `SELECT count(*)::int AS n FROM page_versions WHERE page_id = $1 AND compiled_truth = 'plan-history-marker'`,
            [Number(before!.id)],
          );
          expect(Number(vers?.n)).toBe(1);
        }

        // stub + snapedit + leavestub: template stub, edited snapshot, and move-plus-reuse-path keep original private.
        {
          const { sourceId, repo, home } = await makeClassicSource(`p6-rt6-1-stub-${full}`);
          writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
          writeMd(repo, 'meetings/mon.md', 'Daily', '', 'No notes yet.');
          writeMd(repo, 'meetings/x.md', 'X', '', 'Short secret.');
          git(repo, 'add', '-f', 'gbrain.yml', 'meetings/mon.md', 'meetings/x.md');
          commitAll(repo, 'seed stub and x');
          await runClassicSync(home, { repoPath: repo, sourceId });
          await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug IN ('meetings/mon', 'meetings/x')`, [sourceId]);

          writeMd(repo, 'meetings/tue.md', 'Daily', '', 'No notes yet.');
          writeMd(repo, 'meetings/mon.md', 'Daily', '', 'SECRET MONDAY: confidential budget for alice-example.');
          git(repo, 'mv', 'meetings/x.md', 'meetings/y.md');
          writeMd(repo, 'meetings/x.md', 'X', '', 'Next secret agenda.');
          git(repo, 'add', '-f', 'meetings/tue.md', 'meetings/mon.md', 'meetings/x.md');
          commitAll(repo, 'fill monday + stub tuesday + reuse x');
          await runClassicSync(home, { repoPath: repo, sourceId, full });

          await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/mon', source_id: sourceId })).rejects.toThrow('Page not found');
          await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/x', source_id: sourceId })).rejects.toThrow('Page not found');
        }
      }

      // snapdirty: staged uncommitted copy + edit original on sync --full.
      {
        const { sourceId, repo, home } = await makeClassicSource('p6-rt6-1-snapdirty');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/plan.md', 'Plan', '', long);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/plan.md');
        commitAll(repo, 'seed dirty plan');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/plan'`, [sourceId]);

        copyFileSync(join(repo, 'meetings/plan.md'), join(repo, 'meetings/plan-v1.md'));
        writeMd(repo, 'meetings/plan.md', 'Plan', '', `${long}\nNEW STAGED SECRET`);
        git(repo, 'add', '-f', 'meetings/plan.md', 'meetings/plan-v1.md');
        await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/plan', source_id: sourceId })).rejects.toThrow('Page not found');
      }
    }, 150_000);

    test('sync.holds=fail blocks invalid-config rename advance, and twice-renamed held origins carry rename_from forward', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const body = 'Confidential private meeting body that must never leak unlabelled.\n'.repeat(8);
      const validYml = 'storage:\n  db_only:\n    - meetings/\n';
      const badYml = 'storage:\n  db_tracked:\n    - meetings/\n  db_only:\n    - meetings/\n';

      // (a) Twice renamed while invalid (incremental and full): rename_from must carry from secret -> moved -> moved2.
      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p6-rt6-2-twice-bad-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), validYml);
        writeMd(repo, 'meetings/secret.md', 'Secret', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/secret.md');
        commitAll(repo, 'seed');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/secret'`, [sourceId]);

        writeFileSync(join(repo, 'gbrain.yml'), badYml);
        git(repo, 'mv', 'meetings/secret.md', 'meetings/moved.md');
        git(repo, 'add', 'gbrain.yml');
        commitAll(repo, 'mv1 bad');
        await runClassicSync(home, { repoPath: repo, sourceId, full });

        git(repo, 'mv', 'meetings/moved.md', 'meetings/moved2.md');
        commitAll(repo, 'mv2 bad');
        await runClassicSync(home, { repoPath: repo, sourceId, full });
        expect(await liveSlugs(engine, sourceId)).not.toContain('meetings/moved2');

        writeFileSync(join(repo, 'gbrain.yml'), validYml);
        git(repo, 'add', 'gbrain.yml');
        commitAll(repo, 'fix config');
        await runClassicSync(home, { repoPath: repo, sourceId, full });

        expect(await liveSlugs(engine, sourceId)).toContain('meetings/moved2');
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/moved2', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // (b) Second rename in the same commit that fixes gbrain.yml, then sync --full.
      {
        const { sourceId, repo, home } = await makeClassicSource('p6-rt6-2-twice-fixed-full');
        writeFileSync(join(repo, 'gbrain.yml'), validYml);
        writeMd(repo, 'meetings/secret.md', 'Secret', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/secret.md');
        commitAll(repo, 'seed');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/secret'`, [sourceId]);

        writeFileSync(join(repo, 'gbrain.yml'), badYml);
        git(repo, 'mv', 'meetings/secret.md', 'meetings/moved.md');
        git(repo, 'add', 'gbrain.yml');
        commitAll(repo, 'mv1 bad');
        await runClassicSync(home, { repoPath: repo, sourceId });

        writeFileSync(join(repo, 'gbrain.yml'), validYml);
        git(repo, 'mv', 'meetings/moved.md', 'meetings/moved2.md');
        git(repo, 'add', 'gbrain.yml');
        commitAll(repo, 'fix + mv2');
        await runClassicSync(home, { repoPath: repo, sourceId, full: true });

        expect(await liveSlugs(engine, sourceId)).toContain('meetings/moved2');
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/moved2', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // (c) sync.holds=fail: must NOT advance last_commit or publish unlabelled moved file (incremental and full).
      await engine.setConfig('sync.holds', 'fail');
      try {
        for (const full of [false, true]) {
          const { sourceId, repo, home } = await makeClassicSource(`p6-ov-a-holdsfail-${full}`);
          writeFileSync(join(repo, 'gbrain.yml'), validYml);
          writeMd(repo, 'meetings/secret.md', 'Secret', '', body);
          git(repo, 'add', '-f', 'gbrain.yml', 'meetings/secret.md');
          commitAll(repo, 'seed');
          await runClassicSync(home, { repoPath: repo, sourceId });
          await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/secret'`, [sourceId]);

          writeFileSync(join(repo, 'gbrain.yml'), badYml);
          git(repo, 'mv', 'meetings/secret.md', 'meetings/moved.md');
          git(repo, 'add', 'gbrain.yml');
          commitAll(repo, 'mv bad');
          const blockedRes = await runClassicSync(home, { repoPath: repo, sourceId, full });
          expect(blockedRes.status).toBe('blocked_by_failures');
          expect(await liveSlugs(engine, sourceId)).not.toContain('meetings/moved');

          // Repeated runs while still invalid (past default auto-skip threshold of 3) must stay blocked and never publish moved.
          for (let attempt = 0; attempt < 3; attempt++) {
            const retryRes = await runClassicSync(home, { repoPath: repo, sourceId, full: true });
            expect(retryRes.status).toBe('blocked_by_failures');
            expect(await liveSlugs(engine, sourceId)).not.toContain('meetings/moved');
          }

          // Fix config -> sync replays secret -> moved keeping visibility: private.
          writeFileSync(join(repo, 'gbrain.yml'), validYml);
          git(repo, 'add', 'gbrain.yml');
          commitAll(repo, 'fix');
          await runClassicSync(home, { repoPath: repo, sourceId, full: true });
          expect(await liveSlugs(engine, sourceId)).toContain('meetings/moved');
          await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/moved', source_id: sourceId })).rejects.toThrow('Page not found');
        }
      } finally {
        await engine.executeRaw(`DELETE FROM config WHERE key = 'sync.holds'`);
      }
    }, 150_000);

    test('edited db_only chain preserves privacy even when 65 unrelated files are added in the same commit', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      for (const full of [false, true]) {
        const { sourceId, repo, home } = await makeClassicSource(`p6-ov-b-large-batch-${full}`);
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/s1.md', 'Short One', '', 'Short secret body one.');
        writeMd(repo, 'meetings/s2.md', 'Short Two', '', 'Short secret body two.');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/s1.md', 'meetings/s2.md');
        commitAll(repo, 'seed short chain');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(
          `UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug IN ('meetings/s1', 'meetings/s2')`,
          [sourceId],
        );

        git(repo, 'mv', 'meetings/s2.md', 'meetings/s3.md');
        git(repo, 'mv', 'meetings/s1.md', 'meetings/s2.md');
        writeMd(repo, 'meetings/s2.md', 'Short One', '', 'Short secret body one.\nAppended.');
        writeMd(repo, 'meetings/s3.md', 'Short Two', '', 'Short secret body two.\nAppended.');
        for (let i = 0; i < 65; i++) {
          writeMd(repo, `notes/extra-${String(i).padStart(2, '0')}.md`, `Extra ${i}`, '', `Unrelated note content number ${i}.`);
        }
        git(repo, 'add', '-f', 'meetings/', 'notes/');
        commitAll(repo, 'edited chain plus 65 unrelated adds');

        await runClassicSync(home, { repoPath: repo, sourceId, full });
        for (const s of ['meetings/s2', 'meetings/s3']) {
          expect(await liveSlugs(engine, sourceId)).toContain(s);
          await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: s, source_id: sourceId })).rejects.toThrow('Page not found');
        }
        expect(await liveSlugs(engine, sourceId)).not.toContain('meetings/s1');
      }
    }, 150_000);

    test('sync --full composes committed+staged moves and applies unique frontmatter.id move rule on heavily edited files', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const body = 'Confidential private meeting notes for acme-example.\n'.repeat(8);

      // committed a -> b followed by staged b -> c before sync --full.
      {
        const { sourceId, repo, home } = await makeClassicSource('p6-ov-d-two-step');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Alpha', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed a');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'commit a -> b');
        git(repo, 'mv', 'meetings/b.md', 'meetings/c.md');

        await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        expect(await liveSlugs(engine, sourceId)).toContain('meetings/c');
        expect(await liveSlugs(engine, sourceId)).not.toContain('meetings/a');
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // heavily edited db_only rename retaining unique frontmatter.id + title (Git emits D/A, not R050+).
      {
        const { sourceId, repo, home } = await makeClassicSource('p6-ov-e-unique-id-full');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/orig.md', 'Board Memo', 'id: unique-board-memo-13034', 'Original brief paragraph one.\nOriginal brief paragraph two.');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/orig.md');
        commitAll(repo, 'seed orig');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/orig'`, [sourceId]);

        git(repo, 'rm', '-q', 'meetings/orig.md');
        const rewritten = Array.from({ length: 25 }, (_, i) => `Completely rewritten confidential paragraph ${i} with new board details.`).join('\n');
        writeMd(repo, 'meetings/renamed.md', 'Board Memo', 'id: unique-board-memo-13034', rewritten);
        git(repo, 'add', '-f', 'meetings/renamed.md');
        commitAll(repo, 'heavy rewrite rename retaining unique id and title');

        await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        expect(await liveSlugs(engine, sourceId)).toContain('meetings/renamed');
        expect(await liveSlugs(engine, sourceId)).not.toContain('meetings/orig');
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/renamed', source_id: sourceId })).rejects.toThrow('Page not found');
      }
    }, 150_000);

    test('storageWriteVerdict and writeDreamPageFile match sync on ./meetings/ and monorepo ancestor Git-root db_only rules', async () => {
      // Sub-case 1: leading ./ in declared storage.db_only.
      {
        const { sourceId, repo, home } = await makeClassicSource('p6-ov-f-dot-slash');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - ./meetings/\n');
        writeMd(repo, 'people/alice-example.md', 'Alice Example');
        git(repo, 'add', '-f', 'gbrain.yml', 'people/alice-example.md');
        commitAll(repo, 'seed dot-slash');
        await runClassicSync(home, { repoPath: repo, sourceId });

        expect(storageWriteVerdict(repo, 'meetings/z', 'meetings/z.md')).toBe(true);
        const dt = await derivedFileTarget(engine, 'meetings/z', sourceId);
        expect(dt).toEqual({ ok: false, skipped: 'not_canonical' });
        const dw = await writeDreamPageFile(engine, repo, 'meetings/z', sourceId, { nativeSourceId: sourceId, markdown: '# Z\nSecret\n' });
        expect(dw.written).toBe(false);
        expect(existsSync(join(repo, 'meetings/z.md'))).toBe(false);
      }

      // Sub-case 2: monorepo subfolder source rooted at src/ with Git-root gbrain.yml declaring src/meetings/ (and sibling isolation for meetings/).
      {
        const { sourceId, repo, home } = await makeClassicSource('p6-ov-f-monorepo');
        const subDir = join(repo, 'src');
        mkdirSync(join(subDir, 'people'), { recursive: true });
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - src/meetings/\n    - other/\n');
        writeMd(subDir, 'people/alice-example.md', 'Alice Example');
        git(repo, 'add', '-f', 'gbrain.yml', 'src/people/alice-example.md');
        commitAll(repo, 'seed monorepo root config');
        await engine.executeRaw(`UPDATE sources SET local_path = $1 WHERE id = $2`, [subDir, sourceId]);
        await runClassicSync(home, { repoPath: subDir, sourceId });

        expect(storageWriteVerdict(subDir, 'meetings/z', 'meetings/z.md')).toBe(true);
        expect(storageWriteVerdict(subDir, 'meetings/z')).toBe(true);
        expect(storageWriteVerdict(subDir, 'people/z', 'people/z.md')).toBe(false);
        const dt = await derivedFileTarget(engine, 'meetings/z', sourceId);
        expect(dt).toEqual({ ok: false, skipped: 'not_canonical' });
        const dw = await writeDreamPageFile(engine, subDir, 'meetings/z', sourceId, { nativeSourceId: sourceId, markdown: '# Z\nSecret\n' });
        expect(dw.written).toBe(false);
        expect(existsSync(join(subDir, 'meetings/z.md'))).toBe(false);

        // Sibling isolation: Git-root db_only: [meetings/] must NOT match src/meetings/!
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        expect(storageWriteVerdict(subDir, 'meetings/z', 'meetings/z.md')).toBe(false);
      }
    }, 150_000);

    test('out-of-Git move+edit of gitignored db_only file with frontmatter.id preserves original and inherits privacy labels', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const body = 'Confidential private meeting body that must never leak unlabelled.\n'.repeat(8);

      // Path 1: gitignored db_only folder + sync --full --include-gitignored
      {
        const { sourceId, repo, home } = await makeClassicSource('p6-rt6-3-ignored-sync');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeFileSync(join(repo, '.gitignore'), 'meetings/\n');
        writeMd(repo, 'people/alice-example.md', 'Alice Example');
        git(repo, 'add', 'gbrain.yml', '.gitignore', 'people/alice-example.md');
        commitAll(repo, 'seed gitignored meetings');

        writeMd(repo, 'meetings/a.md', 'Weekly', 'id: mtg-ignored-1', body);
        await runClassicSync(home, { repoPath: repo, sourceId, full: true, includeGitignored: true });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        renameSync(join(repo, 'meetings/a.md'), join(repo, 'meetings/b.md'));
        writeMd(repo, 'meetings/b.md', 'Weekly', 'id: mtg-ignored-1', `${body}\nOne more secret line.`);
        await runClassicSync(home, { repoPath: repo, sourceId, full: true, includeGitignored: true });
        // Second pass must remain idempotent and private.
        await runClassicSync(home, { repoPath: repo, sourceId, full: true, includeGitignored: true });

        expect(await liveSlugs(engine, sourceId)).toContain('meetings/a');
        expect(await liveSlugs(engine, sourceId)).toContain('meetings/b');
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/a', source_id: sourceId })).rejects.toThrow('Page not found');
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/b', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // Path 2: standalone runImport + importFromFile
      {
        const { sourceId, repo } = await makeClassicSource('p6-rt6-3-runimport');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Weekly', 'id: mtg-import-2', body);
        await runImport(engine, [repo, '--no-embed', '--source-id', sourceId], { sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        renameSync(join(repo, 'meetings/a.md'), join(repo, 'meetings/b.md'));
        writeMd(repo, 'meetings/b.md', 'Weekly', 'id: mtg-import-2', `${body}\nOne more secret line.`);
        await runImport(engine, [repo, '--no-embed', '--source-id', sourceId], { sourceId });
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/a', source_id: sourceId })).rejects.toThrow('Page not found');
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/b', source_id: sourceId })).rejects.toThrow('Page not found');

        unlinkSync(join(repo, 'meetings/b.md'));
        writeMd(repo, 'meetings/c.md', 'Weekly', 'id: mtg-import-2', `${body}\nThird secret line.`);
        await importFromFile(engine, join(repo, 'meetings/c.md'), 'meetings/c.md', { noEmbed: true, sourceId });
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');
      }
    }, 150_000);
    test('two-batch copy+edit keeps edited original private and rounded-50 edited chain stays confirmed', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;

      // commit a -> b, then stage exact copy b -> c plus edit to still-present b, then sync --full.
      {
        const { sourceId, repo, home } = await makeClassicSource('p7-b1-twobatch-copy');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Plan', '', 'Short confidential plan for acme-example.');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed a');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'commit a -> b');
        copyFileSync(join(repo, 'meetings/b.md'), join(repo, 'meetings/c.md'));
        writeMd(repo, 'meetings/b.md', 'Plan', '', 'Short confidential plan for acme-example.\nNEW SECRET LINE ON B.');
        git(repo, 'add', '-f', 'meetings/b.md', 'meetings/c.md');

        await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        expect(await liveSlugs(engine, sourceId)).toContain('meetings/b');
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/b', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // edited chain where 26 tokens retained + 53 appended (200*26/105 = 49.52 -> rounds to 50) must stay confirmed.
      {
        const { sourceId, repo, home } = await makeClassicSource('p7-b4-rounding-50');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        const baseWords = Array.from({ length: 22 }, (_, i) => `tok${i}`).join(' ');
        const extraWords = Array.from({ length: 53 }, (_, i) => `add${i}`).join(' ');
        writeMd(repo, 'meetings/a.md', 'Chain A', '', 'Short distinct alpha note body.');
        writeMd(repo, 'meetings/b.md', 'Chain B', '', baseWords);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'seed b4 chain');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug IN ('meetings/a', 'meetings/b')`, [sourceId]);

        git(repo, 'mv', 'meetings/b.md', 'meetings/c.md');
        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        writeMd(repo, 'meetings/c.md', 'Chain B', '', `${baseWords} ${extraWords}`);
        git(repo, 'add', '-f', 'meetings/b.md', 'meetings/c.md');
        commitAll(repo, 'exact a->b and rounding-50 edited b->c');

        await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        expect(await liveSlugs(engine, sourceId)).toContain('meetings/b');
        expect(await liveSlugs(engine, sourceId)).toContain('meetings/c');
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/b', source_id: sourceId })).rejects.toThrow('Page not found');
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');
      }
    }, 150_000);

    test('switching to sync.holds=fail honors existing holds, and already-applied valid move recovers cleanly', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const body = 'Confidential private body for acme-example.\n'.repeat(8);
      const validYml = 'storage:\n  db_only:\n    - meetings/\n';
      const badYml = 'storage:\n  db_tracked:\n    - meetings/\n  db_only:\n    - meetings/\n';

      // hold a -> b under hold mode, then switch to sync.holds=fail and run sync --full.
      {
        const { sourceId, repo, home } = await makeClassicSource('p7-b2-switch-fail');
        writeFileSync(join(repo, 'gbrain.yml'), validYml);
        writeMd(repo, 'meetings/a.md', 'Private A', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed b2');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        writeFileSync(join(repo, 'gbrain.yml'), badYml);
        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        git(repo, 'add', 'gbrain.yml');
        commitAll(repo, 'mv under invalid config');
        await runClassicSync(home, { repoPath: repo, sourceId });

        await engine.setConfig('sync.holds', 'fail');
        try {
          const blocked = await runClassicSync(home, { repoPath: repo, sourceId, full: true });
          expect(blocked.status).toBe('blocked_by_failures');
          expect(await liveSlugs(engine, sourceId)).not.toContain('meetings/b');

          writeFileSync(join(repo, 'gbrain.yml'), validYml);
          git(repo, 'add', 'gbrain.yml');
          commitAll(repo, 'fix b2 config');
          const recovered = await runClassicSync(home, { repoPath: repo, sourceId, full: true });
          expect(recovered.status).not.toBe('blocked_by_failures');
          expect(await liveSlugs(engine, sourceId)).toContain('meetings/b');
          await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/b', source_id: sourceId })).rejects.toThrow('Page not found');
        } finally {
          await engine.executeRaw(`DELETE FROM config WHERE key = 'sync.holds'`);
        }
      }

      // under sync.holds=fail, valid a -> b applies before an unrelated import failure blocks anchor; fixing the unrelated file must recover cleanly.
      await engine.setConfig('sync.holds', 'fail');
      try {
        const { sourceId, repo, home } = await makeClassicSource('p7-b3-noop-recover');
        writeFileSync(join(repo, 'gbrain.yml'), validYml);
        writeMd(repo, 'meetings/a.md', 'Private A', '', body);
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
        commitAll(repo, 'seed b3');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        writeFileSync(join(repo, 'broken.md'), '---\ntitle: [unclosed\n---\nBody\n');
        git(repo, 'add', '-f', 'broken.md');
        commitAll(repo, 'valid move plus unrelated broken frontmatter');
        const firstTry = await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        expect(firstTry.status).toBe('blocked_by_failures');

        writeMd(repo, 'broken.md', 'Fixed Broken', '', 'Fixed body.');
        git(repo, 'add', '-f', 'broken.md');
        commitAll(repo, 'fix unrelated file');
        const secondTry = await runClassicSync(home, { repoPath: repo, sourceId, full: true });
        expect(secondTry.status).not.toBe('blocked_by_failures');
        expect(await liveSlugs(engine, sourceId)).toContain('meetings/b');
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/b', source_id: sourceId })).rejects.toThrow('Page not found');
      } finally {
        await engine.executeRaw(`DELETE FROM config WHERE key = 'sync.holds'`);
      }
    }, 150_000);

    test('incremental --working-tree composes committed a->b and staged b->c keeping visibility: private', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const body = 'Confidential private working-tree body for acme-example.\n'.repeat(8);
      const { sourceId, repo, home } = await makeClassicSource('p7-b5-wt-twostep');
      writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
      writeMd(repo, 'meetings/a.md', 'WT Alpha', '', body);
      git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
      commitAll(repo, 'seed b5');
      await runClassicSync(home, { repoPath: repo, sourceId });
      await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

      git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
      commitAll(repo, 'commit a -> b');
      git(repo, 'mv', 'meetings/b.md', 'meetings/c.md');

      await runClassicSync(home, { repoPath: repo, sourceId, workingTree: true });
      expect(await liveSlugs(engine, sourceId)).toContain('meetings/c');
      expect(await liveSlugs(engine, sourceId)).not.toContain('meetings/a');
      await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');
    }, 150_000);

    test('edited second rename of a held destination stays private while invalid and after config fix', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const body = Array.from({ length: 20 }, (_, i) => `Confidential board paragraph ${i} for acme-example.`).join('\n');
      const validYml = 'storage:\n  db_only:\n    - meetings/\n';
      const badYml = 'storage:\n  db_tracked:\n    - meetings/\n  db_only:\n    - meetings/\n';

      for (const full of [false, true]) {
        // Still invalid on edited second rename b -> c, then fix.
        {
          const { sourceId, repo, home } = await makeClassicSource(`p7-rt1-still-bad-${full}`);
          writeFileSync(join(repo, 'gbrain.yml'), validYml);
          writeMd(repo, 'meetings/a.md', 'Board Secret', '', body);
          git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
          commitAll(repo, 'seed');
          await runClassicSync(home, { repoPath: repo, sourceId });
          await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

          writeFileSync(join(repo, 'gbrain.yml'), badYml);
          git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
          git(repo, 'add', 'gbrain.yml');
          commitAll(repo, 'mv1 bad');
          await runClassicSync(home, { repoPath: repo, sourceId, full });

          git(repo, 'mv', 'meetings/b.md', 'meetings/c.md');
          writeMd(repo, 'meetings/c.md', 'Board Secret', '', `${body}\nOne appended secret line.`);
          git(repo, 'add', '-f', 'meetings/c.md');
          commitAll(repo, 'edited mv2 while still bad');
          await runClassicSync(home, { repoPath: repo, sourceId, full });
          expect(await liveSlugs(engine, sourceId)).not.toContain('meetings/c');

          writeFileSync(join(repo, 'gbrain.yml'), validYml);
          git(repo, 'add', 'gbrain.yml');
          commitAll(repo, 'fix config');
          await runClassicSync(home, { repoPath: repo, sourceId, full });
          expect(await liveSlugs(engine, sourceId)).toContain('meetings/c');
          await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');
        }

        // Edited second rename in the same commit that fixes gbrain.yml.
        {
          const { sourceId, repo, home } = await makeClassicSource(`p7-rt1-fix-same-${full}`);
          writeFileSync(join(repo, 'gbrain.yml'), validYml);
          writeMd(repo, 'meetings/a.md', 'Board Secret', '', body);
          git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md');
          commitAll(repo, 'seed');
          await runClassicSync(home, { repoPath: repo, sourceId });
          await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);

          writeFileSync(join(repo, 'gbrain.yml'), badYml);
          git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
          git(repo, 'add', 'gbrain.yml');
          commitAll(repo, 'mv1 bad');
          await runClassicSync(home, { repoPath: repo, sourceId });

          writeFileSync(join(repo, 'gbrain.yml'), validYml);
          git(repo, 'mv', 'meetings/b.md', 'meetings/c.md');
          writeMd(repo, 'meetings/c.md', 'Board Secret', '', `${body}\nAppended in fix commit.`);
          git(repo, 'add', '-f', 'gbrain.yml', 'meetings/c.md');
          commitAll(repo, 'fix + edited mv2');
          await runClassicSync(home, { repoPath: repo, sourceId, full });
          expect(await liveSlugs(engine, sourceId)).toContain('meetings/c');
          await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');
        }
      }
    }, 150_000);

    test('chained invalid-config holds recover cleanly on sync --full, and reusing a held path never mixes pages', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const validYml = 'storage:\n  db_only:\n    - meetings/\n';
      const badYml = 'storage:\n  db_tracked:\n    - meetings/\n  db_only:\n    - meetings/\n';

      // chain b -> c and a -> b under invalid config, both held, fix config + sync --full.
      {
        const { sourceId, repo, home } = await makeClassicSource('p7-rt2-chain-recover');
        writeFileSync(join(repo, 'gbrain.yml'), validYml);
        writeMd(repo, 'meetings/a.md', 'Chain One', '', 'Confidential body for A.\n'.repeat(8));
        writeMd(repo, 'meetings/b.md', 'Chain Two', '', 'Confidential body for B.\n'.repeat(8));
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md', 'meetings/b.md');
        commitAll(repo, 'seed rt2');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug IN ('meetings/a', 'meetings/b')`, [sourceId]);

        writeFileSync(join(repo, 'gbrain.yml'), badYml);
        git(repo, 'mv', 'meetings/b.md', 'meetings/c.md');
        git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
        git(repo, 'add', 'gbrain.yml');
        commitAll(repo, 'chain under invalid config');
        await runClassicSync(home, { repoPath: repo, sourceId });

        writeFileSync(join(repo, 'gbrain.yml'), validYml);
        git(repo, 'add', 'gbrain.yml');
        commitAll(repo, 'fix rt2 config');
        await runClassicSync(home, { repoPath: repo, sourceId, full: true });

        expect(await liveSlugs(engine, sourceId)).toContain('meetings/b');
        expect(await liveSlugs(engine, sourceId)).toContain('meetings/c');
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/b', source_id: sourceId })).rejects.toThrow('Page not found');
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // a -> b held; next commit does b -> c and x -> b (both fix-same and fix-later, incremental and full).
      for (const full of [false, true]) {
        for (const fixSame of [true, false]) {
          const { sourceId, repo, home } = await makeClassicSource(`p7-rt3-reuse-${full}-${fixSame}`);
          writeFileSync(join(repo, 'gbrain.yml'), validYml);
          writeMd(repo, 'meetings/a.md', 'Page A', '', 'SECRET BODY ALPHA.\n'.repeat(8));
          writeMd(repo, 'meetings/x.md', 'Page X', '', 'SECRET BODY XRAY.\n'.repeat(8));
          git(repo, 'add', '-f', 'gbrain.yml', 'meetings/a.md', 'meetings/x.md');
          commitAll(repo, 'seed rt3');
          await runClassicSync(home, { repoPath: repo, sourceId });
          await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug IN ('meetings/a', 'meetings/x')`, [sourceId]);
          const [beforeA] = await engine.executeRaw<{ id: number | string }>(`SELECT id FROM pages WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);
          const [beforeX] = await engine.executeRaw<{ id: number | string }>(`SELECT id FROM pages WHERE source_id = $1 AND slug = 'meetings/x'`, [sourceId]);

          writeFileSync(join(repo, 'gbrain.yml'), badYml);
          git(repo, 'mv', 'meetings/a.md', 'meetings/b.md');
          git(repo, 'add', 'gbrain.yml');
          commitAll(repo, 'hold a -> b');
          await runClassicSync(home, { repoPath: repo, sourceId, full });

          if (fixSame) {
            writeFileSync(join(repo, 'gbrain.yml'), validYml);
            git(repo, 'add', 'gbrain.yml');
          }
          git(repo, 'mv', 'meetings/b.md', 'meetings/c.md');
          git(repo, 'mv', 'meetings/x.md', 'meetings/b.md');
          commitAll(repo, 'move b->c and x->b');
          await runClassicSync(home, { repoPath: repo, sourceId, full });

          if (!fixSame) {
            expect(await liveSlugs(engine, sourceId)).not.toContain('meetings/c');
            expect(await liveSlugs(engine, sourceId)).not.toContain('meetings/b');
            writeFileSync(join(repo, 'gbrain.yml'), validYml);
            git(repo, 'add', 'gbrain.yml');
            commitAll(repo, 'fix later');
            await runClassicSync(home, { repoPath: repo, sourceId, full });
          }

          const rows = await engine.executeRaw<{ id: number | string; slug: string; compiled_truth: string; vis: string | null }>(
            `SELECT id, slug, compiled_truth, frontmatter->>'visibility' AS vis FROM pages WHERE source_id = $1 AND slug IN ('meetings/b', 'meetings/c') AND deleted_at IS NULL ORDER BY slug`,
            [sourceId],
          );
          expect(rows.map(r => r.slug)).toEqual(['meetings/b', 'meetings/c']);
          expect(Number(rows[0]!.id)).toBe(Number(beforeX!.id));
          expect(rows[0]!.compiled_truth).toContain('SECRET BODY XRAY');
          expect(rows[0]!.vis).toBe('private');
          expect(Number(rows[1]!.id)).toBe(Number(beforeA!.id));
          expect(rows[1]!.compiled_truth).toContain('SECRET BODY ALPHA');
          expect(rows[1]!.vis).toBe('private');
          await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/b', source_id: sourceId })).rejects.toThrow('Page not found');
          await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');
        }
      }
    }, 150_000);

    test('out-of-Git db_only move inherits privacy across tombstones and multi-holder ID chains', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      const body = 'Confidential private out-of-git body for acme-example.\n'.repeat(8);

      // soft-deleted tombstone at destination slug must still inherit privacy labels.
      {
        const { sourceId, repo, home } = await makeClassicSource('p7-b6-tombstone');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeFileSync(join(repo, '.gitignore'), 'meetings/\n');
        writeMd(repo, 'people/alice-example.md', 'Alice Example');
        git(repo, 'add', 'gbrain.yml', '.gitignore', 'people/alice-example.md');
        commitAll(repo, 'seed b6');

        writeMd(repo, 'meetings/a.md', 'Weekly', 'id: mtg-tomb-1', body);
        writeMd(repo, 'meetings/b.md', 'Old Tombstone', '', 'Old public text.');
        await runClassicSync(home, { repoPath: repo, sourceId, full: true, includeGitignored: true });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/a'`, [sourceId]);
        await engine.executeRaw(`UPDATE pages SET deleted_at = NOW() WHERE source_id = $1 AND slug = 'meetings/b'`, [sourceId]);
        unlinkSync(join(repo, 'meetings/b.md'));

        renameSync(join(repo, 'meetings/a.md'), join(repo, 'meetings/b.md'));
        writeMd(repo, 'meetings/b.md', 'Weekly', 'id: mtg-tomb-1', `${body}\nSecret revival line.`);
        await runClassicSync(home, { repoPath: repo, sourceId, full: true, includeGitignored: true });

        expect(await liveSlugs(engine, sourceId)).toContain('meetings/b');
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/b', source_id: sourceId })).rejects.toThrow('Page not found');
      }

      // public a -> moved+edited to b -> mark b private -> moved+edited to c (same id): c must inherit private from b.
      {
        const { sourceId, repo } = await makeClassicSource('p7-b7-multi-holder');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/a.md', 'Chain Note', 'id: mtg-chain-7', body);
        await runImport(engine, [repo, '--no-embed', '--source-id', sourceId], { sourceId });

        renameSync(join(repo, 'meetings/a.md'), join(repo, 'meetings/b.md'));
        writeMd(repo, 'meetings/b.md', 'Chain Note', 'id: mtg-chain-7', `${body}\nEdit one.`);
        await runImport(engine, [repo, '--no-embed', '--source-id', sourceId], { sourceId });
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'meetings/b'`, [sourceId]);

        renameSync(join(repo, 'meetings/b.md'), join(repo, 'meetings/c.md'));
        writeMd(repo, 'meetings/c.md', 'Chain Note', 'id: mtg-chain-7', `${body}\nEdit two secret.`);
        await runImport(engine, [repo, '--no-embed', '--source-id', sourceId], { sourceId });

        expect(await liveSlugs(engine, sourceId)).toContain('meetings/c');
        await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug: 'meetings/c', source_id: sourceId })).rejects.toThrow('Page not found');
      }
    }, 150_000);

    test('valid-config ambiguous tie honors --skip-failed, symlinked monorepo root resolves Git-root gbrain.yml, and sync --full --exclude skips excluded destinations', async () => {
      const remoteOf = (sid: string) => ({ engine, remote: true, localFederatedSourceIds: [sid] }) as unknown as OperationContext;
      // Warning 1: ambiguous tie under VALID gbrain.yml + sync.holds=fail does not falsely blame gbrain.yml and honors --skip-failed.
      {
        const { sourceId, repo, home } = await makeClassicSource('p7-w1-valid-tie');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/t1.md', 'Tpl', '', 'red orange yellow green blue indigo violet one');
        writeMd(repo, 'meetings/t2.md', 'Tpl', '', 'red orange yellow green blue indigo violet two');
        writeMd(repo, 'meetings/m.md', 'Tpl', '', 'north south east west up down left right');
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/t1.md', 'meetings/t2.md', 'meetings/m.md');
        commitAll(repo, 'seed valid tie');
        await runClassicSync(home, { repoPath: repo, sourceId });
        await engine.executeRaw(
          `UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug LIKE 'meetings/%'`,
          [sourceId],
        );
        git(repo, 'rm', '-q', 'meetings/t1.md', 'meetings/t2.md');
        writeMd(repo, 'meetings/m.md', 'Tpl', '', 'red orange yellow green blue indigo violet three');
        git(repo, 'add', '-f', 'meetings/m.md');
        commitAll(repo, 'ambiguous tie under valid config');

        await engine.setConfig('sync.holds', 'fail');
        try {
          const blocked = await runClassicSync(home, { repoPath: repo, sourceId });
          expect(blocked.status).toBe('blocked_by_failures');
          const unblocked = await runClassicSync(home, { repoPath: repo, sourceId, skipFailed: true });
          expect(unblocked.status).not.toBe('blocked_by_failures');
          for (const slug of ['meetings/m', 'meetings/t1', 'meetings/t2']) {
            await expect(operationsByName.get_page.handler(remoteOf(sourceId), { slug, source_id: sourceId })).rejects.toThrow('Page not found');
          }
        } finally {
          await engine.executeRaw(`DELETE FROM config WHERE key = 'sync.holds'`);
        }
      }

      // Warning 3: symlinked src/ path still resolves enclosing Git-root gbrain.yml.
      {
        const { repo } = await makeClassicSource('p7-w3-symlink');
        const subDir = join(repo, 'src');
        mkdirSync(join(subDir, 'people'), { recursive: true });
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - src/meetings/\n');
        const linkDir = join(workDir, `p7-link-${++seq}`);
        symlinkSync(subDir, linkDir);
        expect(storageWriteVerdict(linkDir, 'meetings/z', 'meetings/z.md')).toBe(true);
      }

      // --exclude: full replay must not rekey onto an explicitly --exclude'd destination.
      {
        const { sourceId, repo, home } = await makeClassicSource('p7-exclude-full');
        writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - meetings/\n');
        writeMd(repo, 'meetings/keep.md', 'Keep', 'id: exc-id-1', 'Confidential body.\n'.repeat(6));
        git(repo, 'add', '-f', 'gbrain.yml', 'meetings/keep.md');
        commitAll(repo, 'seed exclude');
        await runClassicSync(home, { repoPath: repo, sourceId });

        git(repo, 'mv', 'meetings/keep.md', 'meetings/ignored-dest.md');
        commitAll(repo, 'move to excluded destination');
        await runClassicSync(home, { repoPath: repo, sourceId, full: true, exclude: ['meetings/ignored-*'] });
        expect(await liveSlugs(engine, sourceId)).toContain('meetings/keep');
        expect(await liveSlugs(engine, sourceId)).not.toContain('meetings/ignored-dest');
      }
    }, 150_000);
  });
}
