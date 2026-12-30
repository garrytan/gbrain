/**
 * What goes into a skillpack and what comes out of one: `skillpack pack` leaves hidden files out of the tarball and names
 * them, and a pack from Git whose links point outside it is refused before any of it is read, also from the cache.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInitScaffold } from '../src/core/skillpack/init-scaffold.ts';
import { runPackPublish } from '../src/core/skillpack/pack-publish.ts';
import { resolveSource } from '../src/core/skillpack/remote-source.ts';
import { withEnv } from './helpers/with-env.ts';

const tmp = mkdtempSync(join(tmpdir(), 'skillpack-own-files-'));
const bin = join(tmp, 'bin'), upstream = join(tmp, 'upstream'), cacheRoot = join(tmp, 'cache');
const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
const git = (...args: string[]) => execFileSync(realGit, ['-C', upstream, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', ...args], { encoding: 'utf8' }).trim();
const gnuTar = ['gtar', 'tar'].find(b => { const r = spawnSync(b, ['--version'], { encoding: 'utf8' }); return r.status === 0 && r.stdout.includes('GNU'); });
const URL = 'https://packs.example.invalid/alice-example/notes-pack.git';

beforeAll(() => {
  mkdirSync(bin); mkdirSync(join(upstream, 'skills', 'notes'), { recursive: true });
  // `git` that reaches the pack's address on this machine; everything else is the real one.
  writeFileSync(join(bin, 'git'), `#!/bin/sh
case " $* " in
  *" ls-remote "*) exec ${realGit} ls-remote ${upstream} HEAD ;;
  *" clone "*) for last; do :; done; exec ${realGit} clone -q ${upstream} "$last" ;;
esac
exec ${realGit} "$@"
`);
  chmodSync(join(bin, 'git'), 0o755);
  writeFileSync(join(tmp, 'mine.txt'), 'only mine\n');
  writeFileSync(join(upstream, 'skillpack.json'), '{}\n'); writeFileSync(join(upstream, 'skills', 'notes', 'SKILL.md'), 'notes\n');
  git('init', '-q', '-b', 'main');
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const commit = () => { git('add', '-A'); git('commit', '-q', '--allow-empty', '-m', 'pack'); };
const resolve = () => withEnv({ PATH: `${bin}:${process.env.PATH}` }, async () => {
  try { return { cache_hit: resolveSource(URL, { cacheRoot }).cache_hit }; } catch (e) { return { code: (e as { code?: string }).code }; }
});

test('a pack from Git with links inside it resolves, fresh and from the cache', async () => {
  symlinkSync('SKILL.md', join(upstream, 'skills', 'notes', 'README.md'));
  symlinkSync('skills', join(upstream, 'all'));
  commit();
  expect(await resolve()).toEqual({ cache_hit: false });
  expect(await resolve()).toEqual({ cache_hit: true });
});

test.each([
  ['a file by its full path', () => join(tmp, 'mine.txt'), 'skills/notes/extra.md'],
  ['a file by a relative path', () => '../../../../../../../../../../../../../../../etc/hostname', 'skills/notes/extra.md'],
  ['a folder', () => tmp, 'skills/notes/extra'],
  ['the pack description itself', () => join(tmp, 'mine.txt'), 'NOTES.md'],
  ['nothing', () => './gone.md', 'skills/notes/extra.md'],
])('a pack from Git with a link to %s outside it is refused, fresh and from the cache', async (_, target, at) => {
  symlinkSync(target(), join(upstream, at));
  commit();
  expect(await resolve()).toEqual({ code: 'link_leaves_pack' });
  expect(await resolve()).toEqual({ code: 'link_leaves_pack' });
  rmSync(join(upstream, at)); commit();
});

test.skipIf(!gnuTar)('skillpack pack leaves hidden files and folders out at any depth, names them, and keeps .gitignore', async () => {
  const dir = join(tmp, 'example-pack');
  mkdirSync(dir);
  runInitScaffold({ targetDir: dir, name: 'example-pack' });
  const skill = join(dir, 'skills', JSON.parse(readFileSync(join(dir, 'skillpack.json'), 'utf8')).skills[0].replace(/^skills\//, ''));
  expect(existsSync(skill)).toBe(true);
  writeFileSync(join(dir, '.env'), 'EXAMPLE_KEY=example\n'); writeFileSync(join(skill, '.env.local'), 'EXAMPLE_KEY=example\n');
  writeFileSync(join(dir, '.a[b]*'), 'x\n'); writeFileSync(join(skill, 'notes.env'), 'shown\n');
  mkdirSync(join(dir, '.drafts')); writeFileSync(join(dir, '.drafts', 'plan.md'), 'draft\n');
  const { tarball } = await runPackPublish({ packRoot: dir });
  const names = spawnSync(gnuTar!, ['-tzf', tarball!.outPath], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean);
  expect(names.filter(n => /\/\./.test(n))).toEqual(['example-pack/.gitignore']);
  expect(names.some(n => n.endsWith('/notes.env'))).toBe(true);
  expect(tarball!.left_out).toEqual(['.a[b]*', '.drafts', '.env', '.env.local']);
}, 120_000);
