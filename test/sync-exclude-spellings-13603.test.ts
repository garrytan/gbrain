/**
 * #13603 and #13620: every way of writing `sync.exclude` keeps the folders out, or is refused. `/private/**`, `./drafts/**`
 * and a JSON list used to be answered with "Set" and excluded nothing; `config set <key> a b` kept only `a`, and
 * `config unset <key> a` deleted the whole list. A page imported before its folder was excluded stays in the brain.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import postgres from '#postgres';
import { runCli } from './helpers/cli-spawn.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { excludeGlobs, matchesAnyGlob } from '../src/core/sync.ts';

const root = mkdtempSync(join(tmpdir(), 'gbrain-exclude-spellings-'));
const cleanups: Array<() => Promise<unknown>> = [];
afterAll(async () => {
  for (const cleanup of cleanups) await cleanup();
  rmSync(root, { recursive: true, force: true });
});

/** `gbrain init` makes its database a managed brain for good, so it gets one of its own, never the one the other test files share. */
async function ownDatabase(): Promise<string> {
  const url = new URL(requirePostgresTestDatabase());
  const admin = postgres(url.toString(), { max: 1, prepare: false });
  const name = `gbrain_test_exclude_${randomUUID().replace(/-/g, '')}`;
  cleanups.push(async () => { await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); await admin.end(); });
  await admin.unsafe(`CREATE DATABASE ${name}`);
  url.pathname = `/${name}`;
  return url.toString();
}

const LANES: Array<[string, () => Promise<string[]>]> = testBackends().includes('postgres')
  ? [['postgres', async () => ['--url', await ownDatabase(), '--no-embedding', '--non-interactive']]]
  : [['managed', async () => ['--pglite', '--no-embedding']], ['classic', async () => ['--pglite', '--db-only', '--no-embedding']]];

describe('sync.exclude spellings', () => {
  for (const [lane, init] of LANES) test(`${lane}: each spelling keeps its folder out, and pages imported earlier stay`, async () => {
    const home = join(root, `${lane}-home`);
    const repo = join(root, `${lane}-repo`);
    const source = `notes-${lane}`;
    mkdirSync(home);
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { stdio: 'ignore' });
    const write = (path: string, more = '') => {
      mkdirSync(join(repo, path, '..'), { recursive: true });
      writeFileSync(join(repo, path), `---\ntitle: ${path}\n---\nAlice Example wrote ${path}. ${more}\n`);
    };
    const commit = (...paths: string[]) => { paths.forEach(p => write(p)); git('add', '-A'); git('commit', '-qm', paths.join(' ')); };
    const run = (...args: string[]) => runCli(args, { home, env: { OPENAI_API_KEY: undefined, VOYAGE_API_KEY: undefined, GBRAIN_DIRECT_DATABASE_URL: undefined }, timeoutMs: 150_000 });
    const ok = async (...args: string[]) => {
      const r = await run(...args);
      expect({ args, code: r.exitCode, stderr: r.exitCode === 0 ? '' : r.stderr.slice(-600) }).toMatchObject({ code: 0 });
      return r.stdout;
    };
    const has = async (...slugs: string[]) => {
      const found: string[] = [];
      for (const slug of slugs) if ((await run('get', slug, '--source', source)).exitCode === 0) found.push(slug);
      return found;
    };

    mkdirSync(repo);
    git('init', '-q'); git('config', 'user.email', 'example@example.invalid'); git('config', 'user.name', 'Example');
    commit('notes/a.md', 'private/before.md');
    await ok('init', ...await init());
    await ok('sources', 'add', source, '--path', repo);
    await ok('sync', '--source', source, '--no-pull');
    expect(await has('notes/a', 'private/before')).toEqual(['notes/a', 'private/before']);

    await ok('config', 'set', 'sync.exclude', '/private/**,./drafts/**,/journal/');
    commit('notes/b.md', 'private/new.md', 'drafts/new.md', 'journal/new.md');
    await ok('sync', '--source', source, '--no-pull');
    expect(await has('notes/b', 'private/new', 'drafts/new', 'journal/new')).toEqual(['notes/b']);

    await ok('config', 'set', 'sync.exclude', `["priv\\u0061te/","a, b/",'drafts/'],[journal/]`);
    commit('notes/list.md', 'private/list.md', 'a, b/list.md', 'drafts/list.md', 'journal/list.md');
    await ok('sync', '--source', source, '--no-pull');
    expect(await ok('list', '--source', source, '--limit', '50')).toMatch(/notes\/list/);
    expect(await has('notes/list', 'private/list', 'a-b/list', 'drafts/list', 'journal/list')).toEqual(['notes/list']);

    await ok('config', 'set', 'sync.exclude', '["/private/","drafts/","journal/"]');
    write('private/before.md', 'A later edit.');
    commit('notes/c.md', 'private/newer.md', 'drafts/newer.md');
    await ok('sync', '--source', source, '--no-pull');
    await ok('sync', '--source', source, '--no-pull', '--full', '--yes');
    expect(await has('notes/c', 'private/newer', 'drafts/newer', 'journal/new')).toEqual(['notes/c']);
    const before = await ok('get', 'private/before', '--source', source);
    expect(before).toContain('Alice Example wrote private/before.md.');
    expect(before).not.toContain('A later edit.');

    for (const [args, says] of [
      [['set', 'sync.exclude', 'private/,', 'drafts/'], 'gbrain config set sync.exclude private/,drafts/ '],
      [['set', 'dream.synthesize.exclude_patterns', 'medical', 'therapy'], `'["medical","therapy"]'`],
      [['unset', 'sync.exclude', 'drafts/'], 'Nothing was deleted'],
    ] as const) {
      const r = await run('config', ...args);
      expect({ args, code: r.exitCode, out: r.stdout }).toEqual({ args, code: 2, out: '' });
      expect(r.stderr).toContain(says);
    }
    expect((await ok('config', 'get', 'sync.exclude')).trim()).toBe('["/private/","drafts/","journal/"]');
    expect((await run('config', 'get', 'dream.synthesize.exclude_patterns')).exitCode).not.toBe(0);
  }, 600_000);

  test('a lone slash excludes nothing, and a list with brackets that is not JSON is read as written', () => {
    expect(excludeGlobs('/, ./ ,raw/')).toEqual(['raw/**']);
    expect(excludeGlobs('[a]/,b\nc.md', ['/d/'])).toEqual(['d/**', '[a]/**', 'b', 'c.md']);
    expect(matchesAnyGlob('notes/a.md', excludeGlobs('/'))).toBe(false);
  });

  test('a JSON list with paths added before or behind it keeps out all it names', () => {
    for (const stored of ['["private/","drafts/"],latest.md', '[ "private/", "drafts/" ]\nlatest.md', 'private/,["drafts/"],latest.md', '["private/","drafts/","latest.md"', '"private/","drafts/","latest.md"']) {
      expect({ stored, globs: excludeGlobs(stored) }).toEqual({ stored, globs: ['private/**', 'drafts/**', 'latest.md'] });
    }
  });

  test.each([
    ['escapes', '["caf\\u00e9/","private/"],scans/big.md', ['café/x.md', 'private/x.md', 'scans/big.md']],
    ['escaped slashes', '["private\\/","drafts\\/"],scans/big.md', ['private/x.md', 'drafts/x.md', 'scans/big.md']],
    ['a comma in a name', '["a, b/","private/"],scans/big.md', ['a, b/x.md', 'private/x.md', 'scans/big.md']],
    ['quotes the shell took away', '[private/,drafts/],scans/big.md', ['private/x.md', 'drafts/x.md', 'scans/big.md']],
    ['one folder without its quotes', '[private/],scans/big.md', ['private/x.md', 'scans/big.md']],
    ['brackets in a name without quotes', '[docs/[0-9]/,drafts/,scans/[a-c]]', ['docs/[0-9]/x.md', 'drafts/x.md', 'scans/[a-c]']],
    ['single quotes', "['private/','drafts/']", ['private/x.md', 'drafts/x.md']],
    ['single quotes, a comma and a path', "['a, b/','it\\'s/','drafts/'],scans/big.md", ['a, b/x.md', "it's/x.md", 'drafts/x.md', 'scans/big.md']],
    ['brackets in a name in single quotes', "['n[12]/','drafts/']", ['n[12]/x.md', 'drafts/x.md']],
    ['a list in a list', '[["private/","drafts/"],"scans/big.md"]', ['private/x.md', 'drafts/x.md', 'scans/big.md']],
    ['two lists', '["private/"],["drafts/"]', ['private/x.md', 'drafts/x.md']],
    ['a path before the list', 'scans/big.md,["private/","drafts/"]', ['private/x.md', 'drafts/x.md', 'scans/big.md']],
    ['a name that begins with an apostrophe', "'90s/,drafts/", ["'90s/x.md", 'drafts/x.md']],
  ])('a list that is not clean JSON keeps out all it names: %s', (_, stored, paths) => {
    const globs = excludeGlobs(stored);
    expect({ stored, in: [...paths, 'notes/open.md'].filter(path => !matchesAnyGlob(path, globs)) }).toEqual({ stored, in: ['notes/open.md'] });
  });

  test('globs with brackets, plain lists and one JSON list read as before', () => {
    for (const [stored, globs] of [
      ['b,x[12].md', ['b', 'x[12].md']], ['[ab].md', ['[ab].md']], ['docs/[0-9]/,b', ['docs/[0-9]/**', 'b']],
      ['private/,drafts/', ['private/**', 'drafts/**']], ['["private/","[c]/"]', ['private/**', '[c]/**']], ['["a, b/"]', ['a, b/**']], ['[]', []], ['', []],
    ] as const) expect([stored, excludeGlobs(stored)]).toEqual([stored, [...globs]]);
  });
});
