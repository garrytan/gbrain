/**
 * `gbrain sync --full` soft-deletes the pages whose files are gone. A run killed
 * before that reconcile must not have advanced the bookmark: otherwise every later
 * sync diffs from a commit that already lacks the files, and the pages stay live.
 *
 * The child process is SIGKILLed at the reconcile's first statement.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { withEnv } from './helpers/with-env.ts';
import { performSync } from '../src/commands/sync.ts';

const REPO = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
const root = mkdtempSync(join(tmpdir(), 'gbrain-sync-full-reconcile-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const CHILD = `
  import { PGLiteEngine } from '${REPO}/src/core/pglite-engine.ts';
  import { performSync } from '${REPO}/src/commands/sync.ts';
  const original = PGLiteEngine.prototype.executeRaw;
  PGLiteEngine.prototype.executeRaw = function (sql, ...rest) {
    if (sql.includes('SELECT slug, source_path FROM pages WHERE source_id = $1 AND source_path IS NOT NULL AND deleted_at IS NULL')) {
      process.kill(process.pid, 'SIGKILL');
      return new Promise(() => {});
    }
    return original.call(this, sql, ...rest);
  };
  const engine = new PGLiteEngine();
  await engine.connect({ database_path: process.env.TEST_DB });
  await performSync(engine, { repoPath: process.env.TEST_VAULT, sourceId: 'default', full: true, noPull: true, noEmbed: true });
`;

describe('full sync killed before its delete reconcile', () => {
  test('the next plain sync removes the pages of the deleted files', async () => {
    const vault = join(root, 'vault'), home = join(root, 'home'), db = join(root, 'brain.pglite');
    mkdirSync(join(vault, 'notes'), { recursive: true });
    mkdirSync(home);
    const names = ['one', 'two', 'three', 'four', 'five', 'six'];
    for (const name of names) {
      writeFileSync(join(vault, 'notes', `${name}.md`), `---\ntype: note\ntitle: Note ${name}\n---\nThe body of note ${name}.\n`);
    }
    const git = (...args: string[]) => execFileSync('git', ['-C', vault, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args], { stdio: 'pipe' });
    execFileSync('git', ['init', '-q', '-b', 'main', vault]);
    git('add', '-A');
    git('commit', '-q', '-m', 'v0');

    let engine = new PGLiteEngine();
    await engine.connect({ database_path: db });
    await engine.initSchema();
    const sync = () => withEnv({ GBRAIN_HOME: home }, () => performSync(engine, { repoPath: vault, sourceId: 'default', noPull: true, noEmbed: true }));
    await sync();
    const live = async () => (await engine.executeRaw<{ slug: string }>(
      'SELECT slug FROM pages WHERE deleted_at IS NULL ORDER BY slug')).map(row => row.slug);
    expect(await live()).toHaveLength(6);
    await engine.disconnect();

    git('rm', '-q', 'notes/six.md');
    git('commit', '-q', '-m', 'remove six');
    const child = Bun.spawn(['bun', '-e', CHILD], {
      cwd: REPO, stdout: 'ignore', stderr: 'ignore',
      env: { ...process.env, GBRAIN_HOME: home, TEST_DB: db, TEST_VAULT: vault },
    });
    await child.exited;
    expect(child.signalCode).toBe('SIGKILL');

    engine = new PGLiteEngine();
    await engine.connect({ database_path: db });
    try {
      await engine.executeRaw('DELETE FROM gbrain_cycle_locks').catch(() => {});
      expect(await live()).toContain('notes/six');
      await sync();
      expect(await live()).toEqual(['notes/five', 'notes/four', 'notes/one', 'notes/three', 'notes/two']);
    } finally {
      await engine.disconnect();
    }
  }, 180_000);
});
