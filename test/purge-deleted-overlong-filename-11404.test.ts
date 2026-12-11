/**
 * #11404 (R151 Community Wave #8, GST-6237): `gbrain pages purge-deleted --yes`
 * must purge an already-absent tombstone whose recorded filename exceeds 255
 * UTF-8 bytes (valid on macOS APFS) instead of failing with `file_name_too_long`,
 * while keeping confinement checks strict and fail-closed for any path that
 * escapes the worktree, traverses a symlink, or still exists on disk.
 *
 * 1. Protects: `purgeDeletedPagesCoordinated` (managed-brain tombstone purge)
 *    and `nativeFileTarget` / `resolveNativeFileTargetForDelete` /
 *    `resolveDeleteFileTarget` confinement invariants.
 * 2. Fails when: purging an absent >255-byte tombstone fails `invalid_params` /
 *    `file_name_too_long`, or when confinement permits symlinks, escapes, or
 *    still-existing overlong files.
 * 3. Real seams: managed PGLite (and Postgres when DATABASE_URL is set) with a
 *    real claimed worktree and real filesystem symlinks.
 */
import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { OperationError } from '../src/core/ops/contract.ts';
import { operationsByName } from '../src/core/operations.ts';
import {
  nativeFileTarget,
  resolveDeleteFileTarget,
  resolveNativeFileTargetForDelete,
} from '../src/core/persistence/native-file-target.ts';
import { isHeadPathAbsent } from '../src/core/persistence/pending-import.ts';
import { purgeDeletedPagesCoordinated } from '../src/core/persistence/purge-deleted.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const OVERLONG_FILE = '漢'.repeat(90) + '.md'; // 93 chars, 273 UTF-8 bytes (> 255)
const OVERLONG_REL = `notes/${OVERLONG_FILE}`;

function expectOpError(fn: () => unknown): OperationError {
  try { fn(); } catch (err) {
    expect(err).toBeInstanceOf(OperationError);
    return err as OperationError;
  }
  throw new Error('Expected OperationError to be thrown');
}

describe('#11404: resolveNativeFileTargetForDelete confinement & overlong handling', () => {
  test('returns absentOverlong for absent >255-byte filename or directory segment while nativeFileTarget stays strict', () => {
    const root = mkdtempSync(join(tmpdir(), 'gbrain-11404-unit-'));
    try {
      mkdirSync(join(root, 'notes'), { recursive: true });
      const target = join(root, OVERLONG_REL);

      // Default nativeFileTarget stays strict (B-12).
      const strictErr = expectOpError(() => nativeFileTarget(root, target));
      expect({ code: strictErr.code, detail: strictErr.detail }).toEqual({
        code: 'invalid_params',
        detail: 'file_name_too_long',
      });

      // Delete resolution confirms the target is confined and absent on disk.
      expect(resolveNativeFileTargetForDelete(root, target)).toEqual({ path: null, absentOverlong: true });

      // Overlong absent ancestor directory also resolves absent cleanly.
      const overlongDirTarget = join(root, '漢'.repeat(90), 'page.md');
      expect(resolveNativeFileTargetForDelete(root, overlongDirTarget)).toEqual({ path: null, absentOverlong: true });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('fails closed with file_name_too_long when an overlong file still exists on disk (e.g. undeleted APFS file)', () => {
    const root = mkdtempSync(join(tmpdir(), 'gbrain-11404-exists-'));
    try {
      mkdirSync(join(root, 'notes'), { recursive: true });
      const existingName = 'existing-overlong-file.md';
      const target = join(root, 'notes', existingName);
      writeFileSync(target, '# still on disk\n');

      // Simulate APFS allowing a filename longer than maxNameBytes to exist on disk.
      const err = expectOpError(() => resolveNativeFileTargetForDelete(root, target, undefined, { maxNameBytes: 8 }));
      expect({ code: err.code, detail: err.detail }).toEqual({
        code: 'invalid_params',
        detail: 'file_name_too_long',
      });

      // Once deleted from disk, the same overlong target resolves as absentOverlong.
      rmSync(target);
      expect(resolveNativeFileTargetForDelete(root, target, undefined, { maxNameBytes: 8 })).toEqual({
        path: null,
        absentOverlong: true,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('fails closed on path traversal, symlinked ancestors/leaves, non-directory ancestors, and subroot escapes', () => {
    const root = mkdtempSync(join(tmpdir(), 'gbrain-11404-confine-'));
    const outside = mkdtempSync(join(tmpdir(), 'gbrain-11404-outside-'));
    try {
      // 1. Lexical traversal outside root
      const escapeErr = expectOpError(() => resolveNativeFileTargetForDelete(root, join(root, '..', 'escape', OVERLONG_FILE)));
      expect(escapeErr.code).toBe('source_changed');

      // 2. Symlinked ancestor directory
      symlinkSync(outside, join(root, 'linked'));
      const symDirErr = expectOpError(() => resolveNativeFileTargetForDelete(root, join(root, 'linked', OVERLONG_FILE)));
      expect(symDirErr.code).toBe('source_changed');

      // 3. Non-directory ancestor (regular file where a directory is expected)
      writeFileSync(join(root, 'not-a-dir'), 'hello');
      const fileAncErr = expectOpError(() => resolveNativeFileTargetForDelete(root, join(root, 'not-a-dir', OVERLONG_FILE)));
      expect(fileAncErr.code).toBe('storage_error');

      // 4. Symlinked leaf file (overlong via maxNameBytes)
      mkdirSync(join(root, 'real'), { recursive: true });
      writeFileSync(join(outside, 'secret.md'), 'secret');
      symlinkSync(join(outside, 'secret.md'), join(root, 'real', 'symlink-leaf.md'));
      const symLeafErr = expectOpError(() =>
        resolveNativeFileTargetForDelete(root, join(root, 'real', 'symlink-leaf.md'), undefined, { maxNameBytes: 8 }),
      );
      expect(symLeafErr.code).toBe('source_changed');

      // 5. Target inside bindingRoot but outside sourceRoot sub-directory
      mkdirSync(join(root, 'sub'), { recursive: true });
      mkdirSync(join(root, 'other'), { recursive: true });
      const subRootErr = expectOpError(() =>
        resolveDeleteFileTarget(root, join(root, 'sub'), join(root, 'other', OVERLONG_FILE)),
      );
      expect(subRootErr.code).toBe('source_changed');
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

for (const backend of testBackends()) describe(`[${backend}] #11404: purge-deleted with absent >255-byte APFS tombstone`, () => {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

  test('purges an already-absent tombstone whose recorded source_path exceeds 255 UTF-8 bytes', async () => {
    const slug = 'notes/cjk-tombstone-11404';
    await managedBrain(async ({ engine }) => {
      const res = await purgeDeletedPagesCoordinated(engine, 72, { allowBulkPurge: true });
      expect(res.blocked).toEqual([]);
      expect(res.count).toBe(1);
      expect(res.slugs).toEqual([slug]);

      const remaining = await engine.executeRaw(
        `SELECT slug FROM pages WHERE source_id = 'default' AND slug = $1`,
        [slug],
      );
      expect(remaining).toEqual([]);
    }, {
      databaseUrl,
      setup: async ({ engine, root }) => {
        mkdirSync(join(root, 'notes'), { recursive: true });
        await engine.putPage(slug, {
          type: 'note',
          title: 'CJK Tombstone',
          compiled_truth: 'Imported on APFS and later deleted.',
          timeline: '',
          source_path: OVERLONG_REL,
        }, { sourceId: 'default' });
        await engine.executeRaw(
          `UPDATE pages SET deleted_at = now() - interval '96 hours', source_path = $1 WHERE source_id = 'default' AND slug = $2`,
          [OVERLONG_REL, slug],
        );
      },
    });
  }, 120_000);

  test('keeps confinement fail-closed when an ancestor directory is a symlink escaping the worktree', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'gbrain-11404-outside-'));
    const slug = 'notes/symlink-escape-11404';
    try {
      await managedBrain(async ({ engine }) => {
        const res = await purgeDeletedPagesCoordinated(engine, 72, { allowBulkPurge: true });
        expect(res.count).toBe(0);
        expect(res.blocked).toHaveLength(1);
        expect(res.blocked[0]?.code).toBe('source_changed');

        const remaining = await engine.executeRaw(
          `SELECT slug FROM pages WHERE source_id = 'default' AND slug = $1`,
          [slug],
        );
        expect(remaining).toHaveLength(1);
      }, {
        databaseUrl,
        setup: async ({ engine, root }) => {
          symlinkSync(outside, join(root, 'notes'));
          await engine.putPage(slug, {
            type: 'note',
            title: 'Symlink Escape',
            compiled_truth: 'Should never pass confinement.',
            timeline: '',
            source_path: OVERLONG_REL,
          }, { sourceId: 'default' });
          await engine.executeRaw(
            `UPDATE pages SET deleted_at = now() - interval '96 hours', source_path = $1 WHERE source_id = 'default' AND slug = $2`,
            [OVERLONG_REL, slug],
          );
        },
      });
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  }, 120_000);

  test('refuses explicit owner purge when another live page shares the same absent overlong origin, while retention purge removes DB-only without content tombstones', async () => {
    const victimSlug = 'notes/cjk-shared-victim-11404';
    const survivorSlug = 'notes/cjk-shared-survivor-11404';
    await managedBrain(async ({ engine, ctx }) => {
      // Explicit owner --purge must refuse with source_changed / shared_origin so it writes no source-wide content tombstones.
      const victimSnap = await engine.readPageSnapshot(victimSlug, { sourceId: 'default', includeDeleted: true });
      let caught: unknown;
      try {
        await operationsByName.delete_page!.handler(ctx, {
          request_id: randomUUID(),
          slug: victimSlug,
          expected_revision: victimSnap!.revision,
          purge: true,
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(OperationError);
      expect((caught as OperationError).code).toBe('source_changed');
      expect((caught as OperationError).message).toContain('shared with another live page');

      const stillThere = await engine.executeRaw(
        `SELECT slug FROM pages WHERE source_id = 'default' AND slug IN ($1, $2) ORDER BY slug`,
        [survivorSlug, victimSlug],
      );
      expect(stillThere).toHaveLength(2);

      // Retention purge of that shared-origin tombstone removes the tombstone DB-only and leaves the survivor intact.
      const res = await purgeDeletedPagesCoordinated(engine, 72, { allowBulkPurge: true });
      expect(res.blocked).toEqual([]);
      expect(res.count).toBe(1);
      expect(res.slugs).toEqual([victimSlug]);

      const afterRetention = await engine.executeRaw<{ slug: string }>(
        `SELECT slug FROM pages WHERE source_id = 'default' AND slug IN ($1, $2)`,
        [survivorSlug, victimSlug],
      );
      expect(afterRetention.map(r => r.slug)).toEqual([survivorSlug]);
    }, {
      databaseUrl,
      setup: async ({ engine, root }) => {
        mkdirSync(join(root, 'notes'), { recursive: true });
        await engine.putPage(survivorSlug, {
          type: 'note',
          title: 'CJK Shared Survivor',
          compiled_truth: 'Shared content body that must not be tombstoned.',
          timeline: '',
          source_path: OVERLONG_REL,
        }, { sourceId: 'default' });
        await engine.putPage(victimSlug, {
          type: 'note',
          title: 'CJK Shared Victim',
          compiled_truth: 'Shared content body that must not be tombstoned.',
          timeline: '',
        }, { sourceId: 'default' });
        await engine.executeRaw(
          `UPDATE pages SET source_path = $1 WHERE source_id = 'default' AND slug = $2`,
          [OVERLONG_REL, survivorSlug],
        );
        await engine.executeRaw(
          `UPDATE pages SET deleted_at = now() - interval '96 hours', source_path = $1 WHERE source_id = 'default' AND slug = $2`,
          [OVERLONG_REL, victimSlug],
        );
      },
    });
  }, 120_000);

  test('refuses explicit owner purge when a live twin records the same absent overlong origin under a case or Unicode NFD/NFC alias', async () => {
    const nfcOverlong = 'notes/Caf\u00e9-' + '漢'.repeat(88) + '.md';
    const nfdCaseAlias = 'Notes/cafe\u0301-' + '漢'.repeat(88) + '.MD';
    const victimSlug = 'notes/cjk-alias-victim-11404';
    const survivorSlug = 'notes/cjk-alias-survivor-11404';
    await managedBrain(async ({ engine, ctx }) => {
      const victimSnap = await engine.readPageSnapshot(victimSlug, { sourceId: 'default', includeDeleted: true });
      let caught: unknown;
      try {
        await operationsByName.delete_page!.handler(ctx, {
          request_id: randomUUID(),
          slug: victimSlug,
          expected_revision: victimSnap!.revision,
          purge: true,
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(OperationError);
      expect((caught as OperationError).code).toBe('source_changed');
      expect((caught as OperationError).message).toContain('shared with another live page');

      const purges = await engine.executeRaw(
        `SELECT 1 FROM page_purges WHERE source_id = 'default'`,
      );
      expect(purges).toEqual([]);

      // Retention purge removes the tombstone DB-only while leaving the differently-spelled live twin untouched.
      const res = await purgeDeletedPagesCoordinated(engine, 72, { allowBulkPurge: true });
      expect(res.blocked).toEqual([]);
      expect(res.count).toBe(1);
      expect(res.slugs).toEqual([victimSlug]);

      const remaining = await engine.executeRaw<{ slug: string }>(
        `SELECT slug FROM pages WHERE source_id = 'default' AND slug IN ($1, $2)`,
        [survivorSlug, victimSlug],
      );
      expect(remaining.map(r => r.slug)).toEqual([survivorSlug]);
    }, {
      databaseUrl,
      setup: async ({ engine, root }) => {
        mkdirSync(join(root, 'notes'), { recursive: true });
        await engine.putPage(survivorSlug, {
          type: 'note',
          title: 'APFS Alias Survivor',
          compiled_truth: 'Shared APFS alias body that must not be tombstoned.',
          timeline: '',
          source_path: nfdCaseAlias,
        }, { sourceId: 'default' });
        await engine.putPage(victimSlug, {
          type: 'note',
          title: 'APFS Alias Victim',
          compiled_truth: 'Shared APFS alias body that must not be tombstoned.',
          timeline: '',
        }, { sourceId: 'default' });
        await engine.executeRaw(
          `UPDATE pages SET deleted_at = now() - interval '96 hours', source_path = $1 WHERE source_id = 'default' AND slug = $2`,
          [nfcOverlong, victimSlug],
        );
      },
    });
  }, 120_000);
});

describe('#11404: isHeadPathAbsent fail-closed git check', () => {
  test('returns true only when git confirms absence, and false when tracked or when git fails', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'gbrain-11404-git-'));
    const nonGit = mkdtempSync(join(tmpdir(), 'gbrain-11404-nongit-'));
    try {
      execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
      mkdirSync(join(repo, 'notes'), { recursive: true });
      writeFileSync(join(repo, 'notes', 'tracked[1].md'), 'hello\n');
      execFileSync('git', ['add', '.'], { cwd: repo });
      execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo });

      writeFileSync(join(repo, 'notes', 'cafe\u0301.md'), 'nfd\n');
      execFileSync('git', ['add', '.'], { cwd: repo });
      execFileSync('git', ['commit', '-q', '-m', 'nfd'], { cwd: repo });

      expect(await isHeadPathAbsent(repo, join(repo, 'notes', 'tracked[1].md'))).toBe(false);
      // Case-insensitive and Unicode NFC/NFD aliases must fail closed as tracked (not absent) for APFS safety.
      expect(await isHeadPathAbsent(repo, join(repo, 'Notes', 'TRACKED[1].md'))).toBe(false);
      expect(await isHeadPathAbsent(repo, join(repo, 'notes', 'caf\u00e9.md'))).toBe(false);
      expect(await isHeadPathAbsent(repo, join(repo, OVERLONG_REL))).toBe(true);
      // Fail-closed when directory is not a valid git repository (transient/broken git error).
      expect(await isHeadPathAbsent(nonGit, join(nonGit, OVERLONG_REL))).toBe(false);
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(nonGit, { recursive: true, force: true });
    }
  });

  test('fails closed on whole-path PATH_MAX ENAMETOOLONG when every individual component is <= 255 bytes', () => {
    const root = mkdtempSync(join(tmpdir(), 'gbrain-11404-pathmax-'));
    try {
      // Build nested 200-byte (<= 255) directories up to the current platform's PATH_MAX
      // (1024 B on macOS, 4096 B on Linux) so setup never fails on Darwin while still tripping
      // whole-path ENAMETOOLONG on a legal-length component.
      let cur = root;
      const seg = 'a'.repeat(200);
      for (let i = 0; i < 30; i++) {
        const next = join(cur, seg);
        try {
          mkdirSync(next);
          cur = next;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ENAMETOOLONG') break;
          throw err;
        }
      }
      const deepTarget = join(cur, 'b'.repeat(200), 'c'.repeat(200), 'leaf.md');
      const err = expectOpError(() => resolveNativeFileTargetForDelete(root, deepTarget));
      expect(err.code).toBe('invalid_params');
      expect(err.detail).toBe('file_name_too_long');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
