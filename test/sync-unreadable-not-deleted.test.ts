/**
 * A classic sync soft-deletes the page of a file that left the checkout. A file whose lstat fails for another reason (a
 * folder that lost its read permission, a disk error) has not left it: a full sync and a --working-tree sync both keep
 * its page. A file that is really gone is still deleted. Synthetic content only.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { performSync } from '../src/commands/sync.ts';
import { withEnv } from './helpers/with-env.ts';

const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const home = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'gbrain-sync-unreadable-')));
let engine: PGLiteEngine;
let sources = 0;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
}, 120_000);
afterAll(async () => {
  await engine.disconnect();
  fs.rmSync(home, { recursive: true, force: true });
});

async function fixture() {
  const sourceId = `notes-${++sources}`;
  const repoPath = fs.mkdtempSync(join(home, 'repo-'));
  git(repoPath, 'init', '-q');
  for (const dir of ['people', 'projects', 'meetings', 'travel']) {
    fs.mkdirSync(join(repoPath, dir));
    for (let i = 0; i < 4; i++) fs.writeFileSync(join(repoPath, dir, `n${i}.md`), `---\ntype: note\ntitle: ${dir} ${i}\n---\n\nSynthetic ${dir} note ${i}.\n`);
  }
  git(repoPath, 'add', '-A');
  git(repoPath, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'notes');
  await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [sourceId, repoPath]);
  const opts = { repoPath, sourceId, noPull: true, noEmbed: true, noExtract: true, concurrency: 1 };
  const sync = (extra: object) => withEnv({ GBRAIN_HOME: home }, () => performSync(engine, { ...opts, ...extra } as never));
  expect((await sync({})).added).toBe(16);
  const live = async () => (await engine.executeRaw<{ source_path: string }>(
    'SELECT source_path FROM pages WHERE source_id=$1 AND deleted_at IS NULL ORDER BY source_path', [sourceId])).map(row => row.source_path);
  return { repoPath, sync, live, travel: join(repoPath, 'travel') };
}

/** Every lstat below `dir` fails with `code`, as it does below a folder the process may not search. */
async function unreadable<T>(dir: string, code: string, run: () => Promise<T>): Promise<T> {
  const real = fs.lstatSync;
  const spy = spyOn(fs, 'lstatSync').mockImplementation(((path: fs.PathLike, options?: never) => {
    if (String(path).startsWith(dir + sep)) throw Object.assign(new Error(`${code}: injected, lstat '${String(path)}'`), { code, syscall: 'lstat', path: String(path) });
    return real(path, options);
  }) as typeof fs.lstatSync);
  try { return await run(); } finally { spy.mockRestore(); }
}

describe('a file that cannot be checked is not a deleted file', () => {
  for (const code of ['EACCES', 'EIO']) {
    test(`a full sync keeps the pages of a folder whose files fail lstat with ${code}`, async () => {
      const f = await fixture();
      const before = await f.live();
      const result = await unreadable(f.travel, code, () => f.sync({ full: true }));
      expect(await f.live()).toEqual(before);
      expect(result.deleted).toBe(0);
    }, 120_000);
  }

  test('a --working-tree sync keeps the pages Git reports deleted only because it cannot reach their files', async () => {
    const f = await fixture();
    const before = await f.live();
    // Git reports a tracked file it cannot reach as deleted, exactly as it reports a removed one.
    fs.renameSync(f.travel, join(home, `elsewhere-${sources}`));
    fs.mkdirSync(f.travel);
    const result = await unreadable(f.travel, 'EACCES', () => f.sync({ workingTree: true }));
    expect(await f.live()).toEqual(before);
    expect(result.deleted).toBe(0);
  }, 120_000);

  test('a full sync still deletes the page of a file that is gone', async () => {
    const f = await fixture();
    fs.unlinkSync(join(f.travel, 'n0.md'));
    const result = await f.sync({ full: true });
    expect(result.deleted).toBe(1);
    expect(await f.live()).not.toContain('travel/n0.md');
  }, 120_000);

  test('a --working-tree sync still deletes the pages of a folder that was removed', async () => {
    const f = await fixture();
    fs.rmSync(f.travel, { recursive: true });
    const result = await f.sync({ workingTree: true });
    expect(result.deleted).toBe(4);
    expect((await f.live()).filter(path => path.startsWith('travel/'))).toEqual([]);
  }, 120_000);

  test('the pages of a folder that could not be checked are deleted by a later sync once its files are really gone', async () => {
    const f = await fixture();
    await unreadable(f.travel, 'EACCES', () => f.sync({ full: true }));
    fs.rmSync(f.travel, { recursive: true });
    expect((await f.sync({ full: true })).deleted).toBe(4);
  }, 120_000);
});
