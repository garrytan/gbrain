import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { MergeConflict, mergeJsonText, mergeRows } from '../../scripts/lib/merge3.ts';
import { JSON_FILES, REBUILT_LIST, ROW_FILES, isRebuilt, rebuiltPaths } from '../../scripts/merge-master.ts';

const ROOT = resolve(import.meta.dir, '../..');
const TOOL = join(ROOT, 'scripts/merge-master.ts');

describe('row merge', () => {
  const base = '# count list\na.ts\tread\t1\tnote a\nb.ts\tread\t2\nd.ts\tread\t4\n';

  test('takes each side\'s own changes, also on neighbouring rows where Git stops', () => {
    const ours = base.replace('a.ts\tread\t1\tnote a', 'a.ts\tread\t3\tnote a; +2 for ours');
    const theirs = base.replace('b.ts\tread\t2\n', 'b.ts\tread\t1\nc.ts\tread\t7\tnew here\n').replace('d.ts\tread\t4\n', '');
    expect(mergeRows(base, ours, theirs, 2)).toBe('# count list\na.ts\tread\t3\tnote a; +2 for ours\nb.ts\tread\t1\nc.ts\tread\t7\tnew here\n');
  });

  test('refuses a row both sides changed, so no count comes from neither side', () => {
    const raise = (n: number) => base.replace('b.ts\tread\t2', `b.ts\tread\t${n}\tbecause ${n}`);
    expect(() => mergeRows(base, raise(3), raise(4), 2)).toThrow(MergeConflict);
    expect(() => mergeRows(base, raise(3), base.replace('b.ts\tread\t2\n', ''), 2)).toThrow('one side changed it, the other removed it');
    expect(() => mergeRows(base, base.replace('b.ts\tread\t2\n', ''), raise(3), 2)).toThrow('one side changed it, the other removed it');
    expect(mergeRows(base, raise(3), raise(3), 2)).toBe(raise(3));
  });

  test('refuses two rows with one name, a header both sides changed and Windows line ends', () => {
    expect(() => mergeRows(base, `${base}a.ts\tread\t9\n`, base.replace('d.ts\tread\t4', 'd.ts\tread\t3'), 2)).toThrow('two rows have this name');
    expect(() => mergeRows(base, base.replace('count list', 'ours'), base.replace('count list', 'theirs'), 2)).toThrow(MergeConflict);
    expect(() => mergeRows(base, base.replaceAll('\n', '\r\n'), base, 2)).toThrow(MergeConflict);
  });

  test('keeps a sorted list sorted when both sides add a line at the same place, whichever side comes first', () => {
    const list = (...names: string[]) => ['# list', ...names.map(name => `test/${name}.ts`), ''].join('\n');
    for (const [ours, theirs] of [['k', 'm'], ['m', 'k']] as const) expect(mergeRows(list('a', 'z'), list('a', ours, 'z'), list('a', theirs, 'z'), 0)).toBe(list('a', 'k', 'm', 'z'));
  });

  test('leaves a list alone that nobody sorts', () => {
    expect(mergeRows('z\t1\na\t1\n', 'z\t1\na\t1\nq\t1\n', 'z\t2\na\t1\n', 1)).toBe('z\t2\na\t1\nq\t1\n');
  });
});

describe('stored result merge', () => {
  const file = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
  const base = { tools: [{ name: 'get', text: 'old' }, { name: 'put', text: 'old' }], names: ['get', 'put'] };

  test('takes every value unchanged from one side', () => {
    const ours = { tools: [{ name: 'get', text: 'ours' }, base.tools[1]], names: base.names };
    const theirs = { tools: [...base.tools, { name: 'find', text: 'new' }], names: ['get', 'put', 'find'] };
    expect(JSON.parse(mergeJsonText(file(base), file(ours), file(theirs)))).toEqual({
      tools: [{ name: 'get', text: 'ours' }, { name: 'put', text: 'old' }, { name: 'find', text: 'new' }], names: ['get', 'put', 'find'],
    });
  });

  test('refuses a value both sides changed and names it', () => {
    const change = (text: string) => file({ ...base, tools: [{ name: 'get', text }, base.tools[1]] });
    expect(() => mergeJsonText(file(base), change('ours'), change('theirs'))).toThrow('tools > get > text: both sides changed this value');
  });
});

describe('bun run merge:master', () => {
  const REBUILT = 'src/core/cli-flag-registry.generated.ts';
  const COUNTS = 'scripts/engine-raw-sql-baseline.tsv';
  let repo: string;
  const git = (...args: string[]) => {
    const r = spawnSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  const put = (path: string, text: string) => { mkdirSync(dirname(join(repo, path)), { recursive: true }); writeFileSync(join(repo, path), text); };
  const commit = (message: string, files: Record<string, string>) => {
    for (const [path, text] of Object.entries(files)) put(path, text);
    git('add', '-A');
    git('commit', '-q', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  // Stands in for regen:all: the generated file lists the names in src/, whoever added them.
  const REGEN = `const fs=require('fs');fs.writeFileSync('${REBUILT}',fs.readdirSync('src').filter(f=>f.endsWith('.ts')).sort().join('\\n')+'\\n')`;
  const merge = (head: string, onto: string, env: Record<string, string> = {}) => {
    const r = spawnSync(process.execPath, [TOOL, '--head', head, '--onto', onto], {
      cwd: repo, encoding: 'utf8',
      env: { ...process.env, GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.com',
        GBRAIN_MERGE_REGEN: JSON.stringify([process.execPath, '-e', REGEN]), GBRAIN_MERGE_CHECK: JSON.stringify([process.execPath, '-e', '']), ...env },
    });
    return { code: r.status, out: `${r.stdout}${r.stderr}`, commit: /merged as ([0-9a-f]{40})/.exec(r.stdout)?.[1] };
  };
  let start: string;
  let master: string;
  const branch = (files: Record<string, string>) => { git('checkout', '-q', '--detach', start); return commit('change', files); };

  beforeAll(() => {
    repo = mkdtempSync(join(tmpdir(), 'gbrain-merge-master-test-'));
    git('init', '-q', '-b', 'master');
    start = commit('start', { 'src/a.ts': 'one\n', [REBUILT]: 'a.ts\n', [COUNTS]: 'a.ts\texecute_raw\t1\nb.ts\texecute_raw\t1\n' });
    master = commit('master moves', { 'src/m.ts': 'm\n', [REBUILT]: 'a.ts\nm.ts\n', [COUNTS]: 'a.ts\texecute_raw\t2\nb.ts\texecute_raw\t1\n' });
  });
  afterAll(() => rmSync(repo, { recursive: true, force: true }));

  test('rebuilds a generated file, merges a count list, and leaves the checkout alone', () => {
    const head = branch({ 'src/p.ts': 'p\n', [REBUILT]: 'a.ts\np.ts\n', [COUNTS]: 'a.ts\texecute_raw\t1\nb.ts\texecute_raw\t3\n' });
    const before = git('status', '--porcelain');
    const r = merge(head, master);
    expect(r.out).toContain('Nothing is pushed yet');
    expect(r.code).toBe(0);
    expect(git('show', '-s', '--format=%P', r.commit!)).toBe(`${head} ${master}`);
    expect(git('show', `${r.commit}:${REBUILT}`)).toBe('a.ts\nm.ts\np.ts');
    expect(git('show', `${r.commit}:${COUNTS}`)).toBe('a.ts\texecute_raw\t2\nb.ts\texecute_raw\t3');
    expect(git('rev-parse', 'HEAD')).toBe(head);
    expect(git('status', '--porcelain')).toBe(before);
    expect(git('worktree', 'list').split('\n')).toHaveLength(1);
  });

  test('stops at a conflict in code and names every file a person has to settle', () => {
    git('checkout', '-q', '--detach', master);
    const later = commit('master edits a.ts', { 'src/a.ts': 'master\n' });
    const head = branch({ 'src/a.ts': 'pull request\n', [REBUILT]: 'a.ts\nx.ts\n' });
    const r = merge(head, later);
    expect(r.code).toBe(1);
    expect(r.out).toContain('a person has to settle:\n  src/a.ts\n');
    expect(r.commit).toBeUndefined();
  });

  test('stops when the two changes together do not pass the list\'s own check', () => {
    const head = branch({ [COUNTS]: 'a.ts\texecute_raw\t1\nb.ts\texecute_raw\t3\n' });
    const r = merge(head, master, { GBRAIN_MERGE_CHECK: JSON.stringify([process.execPath, '-e', 'console.log("actual 5");process.exit(1)']) });
    expect(r.code).toBe(1);
    expect(r.out).toContain('the two changes together do not pass');
    expect(r.out).toContain('actual 5');
  });

  test('stops when rebuilding changes a file that is not on the list', () => {
    const head = branch({ 'src/q.ts': 'q\n' });
    const r = merge(head, master, { GBRAIN_MERGE_REGEN: JSON.stringify([process.execPath, '-e', "require('fs').writeFileSync('src/q.ts','other\\n')"]) });
    expect(r.code).toBe(1);
    expect(r.out).toContain('rebuilding also changed files');
    expect(r.out).toContain('src/q.ts');
  });

  test('does nothing for a commit that already contains master', () => {
    expect(merge(master, start).out).toContain('nothing to do');
  });
});

describe('the lists', () => {
  const list = rebuiltPaths(readFileSync(join(ROOT, REBUILT_LIST), 'utf8'));

  test('every listed file exists, once, in order, and no hand-written file is covered', () => {
    expect(list).toEqual([...new Set(list)].sort());
    for (const path of [...list, ...Object.keys(ROW_FILES)]) expect(existsSync(join(ROOT, path)), path).toBe(true);
    for (const path of ['AGENTS.md', 'README.md', 'docs/TESTING.md', 'package.json', 'src/cli.ts', 'plugins/gbrain-context-engine/package.json', 'test/fixtures/goldens/cli/help-and-errors.json', REBUILT_LIST, ...Object.keys(ROW_FILES)]) expect(isRebuilt(path, list), path).toBe(false);
  });

  test('every stored result the tool merges is on it, so the landing check accepts the merge', () => {
    expect(Object.keys(JSON_FILES).filter(path => !isRebuilt(path, list))).toEqual([]);
  });

  test('every generated source file is on it', () => {
    const tracked = spawnSync('git', ['ls-files', 'src/**/*.generated.ts'], { cwd: ROOT, encoding: 'utf8' }).stdout.trim().split('\n');
    expect(tracked.length).toBeGreaterThan(5);
    expect(tracked.filter(path => !isRebuilt(path, list))).toEqual([]);
  });
});
