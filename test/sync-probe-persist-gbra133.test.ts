/**
 * GBRA-133 wave 4: a fresh process (a CLI \x60gbrain sync\x60, a sync job) had no vouched clean probes (#7338 keeps them in the
 * process), so its pass read and hashed every candidate file again: about 250 ms per pass at 10k pages, linear in the brain.
 * With \x60persist\x60 (\x60sync.level_reuse\x60) a new process starts from the probes the last one saved under this machine's gbrain
 * home, each still checked against the path's lstat key and tree entry; anything doubtful in the file is ignored whole, and
 * \x60verify\x60 (the level-reuse oracle) still reads every reused path and reports the first that differs.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { __resetCleanProbesForTests, cleanProbeFile, probeDirtiness, readIndexLevel, readTreeLevel, workingStatKey } from '../src/core/persistence/sync-git-stream.ts';
import { withEnv } from './helpers/with-env.ts';

const dirs: string[] = [];
afterAll(() => { __resetCleanProbesForTests(); for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', env: GIT_ENV, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const blobOid = (content: string) => createHash('sha1').update(`blob ${Buffer.byteLength(content)}\0`).update(content).digest('hex');
const sha256 = (content: string) => createHash('sha256').update(content).digest('hex');
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const RACY_WAIT_MS = 2_100;

function temp(prefix: string): string { const dir = mkdtempSync(join(tmpdir(), prefix)); dirs.push(dir); return dir; }

function repo(files: Record<string, string>): string {
  const root = temp('gbrain-probe-persist-');
  git(root, 'init', '-q');
  for (const [path, content] of Object.entries(files)) writeFileSync(join(root, path), content);
  git(root, 'add', '-A');
  git(root, '-c', 'user.email=writer@example.invalid', '-c', 'user.name=Writer Example', 'commit', '-qm', 'init');
  return root;
}

/** Runs \x60fn\x60 with the Git directory moved away, so a path probed again (attributes, raw OIDs) reads \x60unknown\x60. */
async function withoutGit<T>(root: string, fn: () => Promise<T>): Promise<T> {
  renameSync(join(root, '.git'), join(root, '.git-away'));
  try { return await fn(); } finally { renameSync(join(root, '.git-away'), join(root, '.git')); }
}

/** A repository past the racy window, its levels, and a probe run as a new process would (no probes in memory). */
async function vouchedRepo(files: Record<string, string>) {
  const root = repo(files);
  const tree = await readTreeLevel(root, 'HEAD', ''), index = await readIndexLevel(root);
  await sleep(RACY_WAIT_MS);
  const paths = Object.keys(files);
  const fresh = (opts: Parameters<typeof probeDirtiness>[5] = {}) => { __resetCleanProbesForTests(); return probeDirtiness(root, root, paths, tree, index, opts); };
  const real = realpathSync.native(root);
  return { root, tree, index, paths, fresh, file: cleanProbeFile(`${real}\0${real}`) };
}

describe('GBRA-133 wave 4: vouched clean probes outlive the process with persist', () => {
  test('a new process reuses the probes the last one saved, without reading or hashing the files', () => withEnv({ GBRAIN_HOME: temp('gbrain-home-') }, async () => {
    const r = await vouchedRepo({ 'a.md': 'alpha\n', 'b.md': 'bravo\n' });
    expect((await r.fresh({ persist: true })).get('a.md')).toEqual({ dp: 'clean', rawOid: blobOid('alpha\n'), rawSha256: sha256('alpha\n') });
    expect(existsSync(r.file)).toBe(true);
    expect((statSync(r.file).mode & 0o777)).toBe(0o600);
    const again = await withoutGit(r.root, () => r.fresh({ persist: true }));
    expect(again.get('a.md')).toEqual({ dp: 'clean', rawOid: blobOid('alpha\n'), rawSha256: sha256('alpha\n') });
    expect(again.get('b.md')).toEqual({ dp: 'clean', rawOid: blobOid('bravo\n'), rawSha256: sha256('bravo\n') });
  }), 30_000);

  test('without persist a new process neither reads nor writes the file', () => withEnv({ GBRAIN_HOME: temp('gbrain-home-') }, async () => {
    const r = await vouchedRepo({ 'a.md': 'alpha\n' });
    expect((await r.fresh()).get('a.md')?.dp).toBe('clean');
    expect(existsSync(r.file)).toBe(false);
    expect((await r.fresh({ persist: true })).get('a.md')?.dp).toBe('clean');
    expect((await withoutGit(r.root, () => r.fresh())).get('a.md')?.dp).toBe('unknown');
  }), 30_000);

  test('a file with one malformed entry, or saved for another root, is ignored whole', () => withEnv({ GBRAIN_HOME: temp('gbrain-home-') }, async () => {
    const r = await vouchedRepo({ 'a.md': 'alpha\n', 'b.md': 'bravo\n' });
    await r.fresh({ persist: true });
    const saved = JSON.parse(readFileSync(r.file, 'utf8')) as { v: number; key: string; entries: Record<string, string> };
    writeFileSync(r.file, JSON.stringify({ ...saved, entries: { ...saved.entries, 'b.md': 'not a probe' } }));
    expect((await withoutGit(r.root, () => r.fresh({ persist: true }))).get('a.md')?.dp).toBe('unknown');
    writeFileSync(r.file, JSON.stringify({ ...saved, key: 'another root' }));
    expect((await withoutGit(r.root, () => r.fresh({ persist: true }))).get('a.md')?.dp).toBe('unknown');
    writeFileSync(r.file, '{"v":1,');
    expect((await withoutGit(r.root, () => r.fresh({ persist: true }))).get('a.md')?.dp).toBe('unknown');
  }), 30_000);

  test('a same-inode, same-size edit with a restored mtime after the save is a change', () => withEnv({ GBRAIN_HOME: temp('gbrain-home-') }, async () => {
    const root = repo({ 'a.md': 'alpha one\n' });
    const past = Math.floor(Date.now() / 1000) - 3600;
    utimesSync(join(root, 'a.md'), past, past);
    const tree = await readTreeLevel(root, 'HEAD', ''), index = await readIndexLevel(root);
    await sleep(RACY_WAIT_MS);
    __resetCleanProbesForTests();
    expect((await probeDirtiness(root, root, ['a.md'], tree, index, { persist: true })).get('a.md')?.dp).toBe('clean');
    const fd = openSync(join(root, 'a.md'), 'r+');
    try { writeSync(fd, 'alpha two\n', 0); } finally { closeSync(fd); }
    utimesSync(join(root, 'a.md'), past, past);
    __resetCleanProbesForTests();
    expect((await probeDirtiness(root, root, ['a.md'], tree, index, { persist: true })).get('a.md')).toEqual({ dp: 'modified', rawOid: blobOid('alpha two\n'), rawSha256: sha256('alpha two\n') });
  }), 30_000);

  test('more than 100,000 vouched probes are kept, loaded and added to, so no candidate is read again each round', () => withEnv({ GBRAIN_HOME: temp('gbrain-home-') }, async () => {
    const r = await vouchedRepo({ 'a.md': 'alpha\n', 'b.md': 'bravo\n' });
    __resetCleanProbesForTests();
    await probeDirtiness(r.root, r.root, ['a.md'], r.tree, r.index, { persist: true });
    const saved = JSON.parse(readFileSync(r.file, 'utf8')) as { v: number; key: string; entries: Record<string, string> };
    const others = Object.fromEntries(Array.from({ length: 100_001 }, (_, i) => [`other/${i}.md`, saved.entries['a.md']!]));
    writeFileSync(r.file, JSON.stringify({ ...saved, entries: { ...others, ...saved.entries } }));
    expect((await r.fresh({ persist: true })).get('b.md')?.dp).toBe('clean');
    expect(Object.keys((JSON.parse(readFileSync(r.file, 'utf8')) as typeof saved).entries).length).toBe(100_003);
    const again = await withoutGit(r.root, () => r.fresh({ persist: true }));
    expect([again.get('a.md')?.dp, again.get('b.md')?.dp]).toEqual(['clean', 'clean']);
  }), 30_000);

  test('a saved list is read in slices with a turn for other work in between, and holds what was saved', () => withEnv({ GBRAIN_HOME: temp('gbrain-home-') }, async () => {
    const r = await vouchedRepo({ 'a.md': 'alpha\n', 'b.md': 'bravo\n' });
    __resetCleanProbesForTests();
    await probeDirtiness(r.root, r.root, ['a.md'], r.tree, r.index, { persist: true });
    const saved = JSON.parse(readFileSync(r.file, 'utf8')) as { v: number; key: string; entries: Record<string, string> };
    const names = Array.from({ length: 50_000 }, (_, i) => `other/${i} "é",\n}}.md`);
    writeFileSync(r.file, JSON.stringify({ ...saved, entries: { ...Object.fromEntries(names.map(name => [name, saved.entries['a.md']!])), ...saved.entries } }));
    await r.fresh({ persist: true });
    const written = JSON.parse(readFileSync(r.file, 'utf8')) as typeof saved;
    expect(Object.keys(written.entries).sort()).toEqual([...names, 'a.md', 'b.md'].sort());
    let pauses = 0;
    const step = { due: () => false, over: () => true, pause: async () => { pauses++; } };
    expect((await withoutGit(r.root, () => r.fresh({ persist: true, step }))).get('a.md')?.dp).toBe('clean');
    expect(pauses).toBeGreaterThan(20);
    writeFileSync(join(r.root, 'b.md'), 'edited\n');
    await r.fresh({ persist: true });
    const { 'b.md': _, ...kept } = written.entries;
    expect((JSON.parse(readFileSync(r.file, 'utf8')) as typeof saved).entries).toEqual(kept);
  }), 30_000);

  // Reported on #15104: the stop was taken for an unreadable list, and the call then saved a list of only its own few files.
  test('a stop at a pause while the list is read or saved ends the call and leaves the saved list as it was', () => withEnv({ GBRAIN_HOME: temp('gbrain-home-') }, async () => {
    const r = await vouchedRepo({ 'a.md': 'alpha\n', 'b.md': 'bravo\n' });
    await r.fresh({ persist: true });
    const saved = JSON.parse(readFileSync(r.file, 'utf8')) as { entries: Record<string, string> };
    const entry = saved.entries['a.md']!, text = JSON.stringify({ ...saved, entries: { ...Object.fromEntries(Array.from({ length: 5_000 }, (_, i) => [`other/${i}.md`, entry])), 'a.md': entry } });
    writeFileSync(r.file, text);
    const stopAt = (ask: 'over' | 'due') => ({ over: () => ask === 'over', due: () => ask === 'due' && existsSync(dirname(r.file)) && readdirSync(dirname(r.file)).some(name => name.endsWith('.tmp')),
      pause: async () => { throw new Error('the lease is lost'); } });
    for (const ask of ['over', 'due'] as const) {
      await expect(r.fresh({ persist: true, step: stopAt(ask) })).rejects.toThrow('the lease is lost');
      expect(readFileSync(r.file, 'utf8')).toBe(text);
      expect(readdirSync(dirname(r.file)).filter(name => name.endsWith('.tmp'))).toEqual([]);
    }
  }), 30_000);

  test('a saved list cut short or changed in any line is ignored whole', () => withEnv({ GBRAIN_HOME: temp('gbrain-home-') }, async () => {
    const r = await vouchedRepo({ 'a.md': 'alpha\n', 'b.md': 'bravo\n' });
    await r.fresh({ persist: true });
    const text = readFileSync(r.file, 'utf8'), lines = text.split('\n');
    expect(lines.length).toBe(4);
    const reused = async (content: string) => { writeFileSync(r.file, content); return (await withoutGit(r.root, () => r.fresh({ persist: true }))).get('a.md')?.dp; };
    expect(await reused(text)).toBe('clean');
    for (const broken of [text.slice(0, -1), text.slice(0, -3), lines.slice(0, 2).join('\n'), lines.slice(0, 1).join('\n'), `${text}\n`,
      [lines[0], lines[1], ',"b.md":"not a probe"', lines[3]].join('\n'), [lines[0], lines[1], lines[2]!.slice(1), lines[3]].join('\n'),
      [lines[0]!.replace('"key":"', '"key":"/another'), ...lines.slice(1)].join('\n')]) expect(await reused(broken)).toBe('unknown');
  }), 30_000);

  test('an unfinished file left by a process that ended while saving is removed by a later save', () => withEnv({ GBRAIN_HOME: temp('gbrain-home-') }, async () => {
    const r = await vouchedRepo({ 'a.md': 'alpha\n' });
    mkdirSync(dirname(r.file), { recursive: true });
    const left = `${r.file}.left.tmp`, writing = `${r.file}.writing.tmp`, hoursAgo = Date.now() / 1000 - 2 * 3600;
    for (const path of [left, writing]) writeFileSync(path, '{');
    utimesSync(left, hoursAgo, hoursAgo);
    await r.fresh({ persist: true });
    expect([existsSync(r.file), existsSync(left), existsSync(writing)]).toEqual([true, false, true]);
  }), 30_000);

  test('a stat the caller took before an edit neither reuses the old probe nor vouches the new one', () => withEnv({ GBRAIN_HOME: temp('gbrain-home-') }, async () => {
    const r = await vouchedRepo({ 'a.md': 'alpha\n', 'b.md': 'bravo\n' });
    const stats = () => new Map(r.paths.map(path => [path, workingStatKey(lstatSync(join(r.root, path), { bigint: true }))!]));
    const before = stats();
    writeFileSync(join(r.root, 'a.md'), 'alpha\n');
    await sleep(RACY_WAIT_MS);
    expect((await r.fresh({ persist: true, stats: before })).get('a.md')?.dp).toBe('clean');
    expect(Object.keys((JSON.parse(readFileSync(r.file, 'utf8')) as { entries: object }).entries)).toEqual(['b.md']);
    expect((await withoutGit(r.root, () => r.fresh({ persist: true, stats: stats() }))).get('b.md')?.dp).toBe('clean');
    writeFileSync(join(r.root, 'b.md'), 'edited\n');
    expect((await r.fresh({ persist: true, stats: stats() })).get('b.md')).toEqual({ dp: 'modified', rawOid: blobOid('edited\n'), rawSha256: sha256('edited\n') });
  }), 30_000);

  test('verify reads every reused probe and names the first that differs (a saved hash that is not the file)', () => withEnv({ GBRAIN_HOME: temp('gbrain-home-') }, async () => {
    const r = await vouchedRepo({ 'a.md': 'alpha\n', 'b.md': 'bravo\n' });
    await r.fresh({ persist: true });
    const checks: Array<[number, string | null]> = [];
    const verify = (reused: number, differs: string | null) => { checks.push([reused, differs]); };
    expect((await r.fresh({ persist: true, verify })).get('a.md')?.dp).toBe('clean');
    expect(checks).toEqual([[2, null]]);
    const saved = JSON.parse(readFileSync(r.file, 'utf8')) as { v: number; key: string; entries: Record<string, string> };
    const forged = saved.entries['a.md']!.replace(/[0-9a-f]{64}$/, sha256('not alpha\n'));
    writeFileSync(r.file, JSON.stringify({ ...saved, entries: { ...saved.entries, 'a.md': forged } }));
    checks.length = 0;
    expect((await r.fresh({ persist: true, verify })).get('a.md')).toEqual({ dp: 'clean', rawOid: blobOid('alpha\n'), rawSha256: sha256('alpha\n') });
    expect(checks.length).toBe(1);
    expect(checks[0]![0]).toBe(2);
    expect(checks[0]![1]).toContain('a.md');
  }), 30_000);
});
