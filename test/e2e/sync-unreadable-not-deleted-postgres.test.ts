/**
 * #12104 — Real PostgreSQL 16 E2E verification for unreadable directory preservation
 * across `sync --full` and `sync --working-tree`, plus genuine ENOENT deletion control.
 *
 * Requires DATABASE_URL (skipped otherwise, matching every e2e file here).
 */
import { describe, test, expect, beforeAll, afterAll, spyOn } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setupDB, teardownDB, hasDatabase } from './helpers.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { performSync } from '../../src/commands/sync.ts';
import { withEnv } from '../helpers/with-env.ts';

const skip = !hasDatabase() || process.platform === 'win32' || (process.getuid?.() ?? 1) === 0;
const describeIfDB = skip ? describe.skip : describe;

let engine: PostgresEngine;
let homeDir: string;
let sourceSeq = 0;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function commitAll(cwd: string, msg: string): string {
  git(cwd, 'add', '-A');
  git(cwd, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', msg);
  return git(cwd, 'rev-parse', 'HEAD');
}

async function createPgFixture() {
  const sourceId = `pg-unreadable-${Date.now()}-${++sourceSeq}`;
  const repoPath = mkdtempSync(join(homeDir, 'repo-'));
  git(repoPath, 'init', '-q');
  for (const dir of ['people', 'locked']) {
    mkdirSync(join(repoPath, dir), { recursive: true });
    for (let i = 0; i < 3; i++) {
      writeFileSync(
        join(repoPath, dir, `note-${i}.md`),
        `---\ntype: note\ntitle: ${dir} ${i}\n---\n\nSynthetic ${dir} note ${i}.\n`,
      );
    }
  }
  const initialCommit = commitAll(repoPath, 'initial synthetic notes');
  await engine.executeRaw(
    `INSERT INTO sources (id, name, local_path) VALUES ($1, $1, $2)`,
    [sourceId, repoPath],
  );
  const sync = (extra: Record<string, unknown> = {}) =>
    withEnv({ GBRAIN_HOME: homeDir }, () =>
      performSync(engine, {
        repoPath,
        sourceId,
        noPull: true,
        noEmbed: true,
        noExtract: true,
        concurrency: 1,
        ...extra,
      } as never),
    );
  expect((await sync({})).added).toBe(6);

  const livePaths = async (): Promise<string[]> =>
    (await engine.executeRaw<{ source_path: string }>(
      `SELECT source_path FROM pages WHERE source_id = $1 AND deleted_at IS NULL ORDER BY source_path`,
      [sourceId],
    )).map(r => r.source_path);

  const lastCommit = async (): Promise<string | null> =>
    (await engine.executeRaw<{ last_commit: string | null }>(
      `SELECT last_commit FROM sources WHERE id = $1`,
      [sourceId],
    ))[0]?.last_commit ?? null;

  return { sourceId, repoPath, initialCommit, lockedDir: join(repoPath, 'locked'), sync, livePaths, lastCommit };
}

describeIfDB('#12104 (Postgres 16 E2E): unreadable dir preserves pages in full and working-tree sync', () => {
  beforeAll(async () => {
    homeDir = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-12104-pg-')));
    engine = (await setupDB()) as PostgresEngine;
    await engine.executeRaw(`UPDATE persistence_brain SET enabled = false WHERE singleton = 1`);
  }, 120_000);

  afterAll(async () => {
    if (homeDir) rmSync(homeDir, { recursive: true, force: true });
    await teardownDB();
  }, 60_000);

  test('sync --full and sync --working-tree keep live pages on chmod 000, hold anchor, reconcile on restore, and delete genuine ENOENT', async () => {
    const f = await createPgFixture();
    const before = await f.livePaths();
    expect(before).toHaveLength(6);

    writeFileSync(join(f.repoPath, 'people', 'note-new.md'), '---\ntype: note\ntitle: New\n---\n\nNew note.\n');
    const secondCommit = commitAll(f.repoPath, 'add note-new');

    const warnings: string[] = [];
    const errSpy = spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      warnings.push(args.map(String).join(' '));
    });
    chmodSync(f.lockedDir, 0o000);
    try {
      const fullRes = await f.sync({ full: true });
      expect(fullRes.deleted).toBe(0);
      for (const p of before) expect(await f.livePaths()).toContain(p);

      // Reset anchor to initialCommit so working-tree sync tests non-advancing bookmark on PG16.
      await engine.executeRaw(`UPDATE sources SET last_commit = $1 WHERE id = $2`, [f.initialCommit, f.sourceId]);
      const wtRes = await f.sync({ workingTree: true });
      expect(wtRes.deleted).toBe(0);
      expect(wtRes.status).toBe('partial');
      expect(wtRes.reason).toBe('unreadable_paths');
      expect(await f.lastCommit()).toBe(f.initialCommit);
      for (const p of before) expect(await f.livePaths()).toContain(p);
    } finally {
      chmodSync(f.lockedDir, 0o755);
      errSpy.mockRestore();
    }

    expect(warnings.join('\n')).toContain('EACCES');
    expect(warnings.join('\n')).toContain('locked/');

    // Restore permissions → working-tree sync advances cleanly to secondCommit.
    const reconciled = await f.sync({ workingTree: true });
    expect(reconciled.deleted).toBe(0);
    expect(await f.lastCommit()).toBe(secondCommit);

    // Control: genuine ENOENT deletion soft-deletes the removed page on PG16.
    unlinkSync(join(f.lockedDir, 'note-0.md'));
    const delRes = await f.sync({ workingTree: true });
    expect(delRes.deleted).toBe(1);
    expect(await f.livePaths()).not.toContain('locked/note-0.md');
  }, 120_000);
});
