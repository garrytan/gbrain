/**
 * #13523: where `gbrain compile-context` may put core memory and standing rules.
 *
 * Protects: with `--include-core` or `--include-rules` the file that is really written (through links, in a new folder, after
 * a change while the command ran) is one git ignores and does not track, in any case and in any enclosing repository. A file
 * gbrain writes in full is added to the local exclude file, and the command says so; otherwise it exits 2 and leaves the file.
 * A file the user writes in too is never hidden from git, because `git pull` replaces an ignored file without a word. Controls: no core, an ignored file, no repository, and `--check`, which never edits the exclude file.
 */
import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runCompileContext } from '../src/commands/compile-context.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { withEnv } from './helpers/with-env.ts';

const CORE = 'Prefers short answers.';
const TARGETS = [['claude-code', '.claude/gbrain-context.md'], ['openclaw', '.gbrain/compiled-context.md'], ['hermes', '.hermes.md']] as const;

let engine: PGLiteEngine;
let home: string;
let project: string;

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'compile-location-'));
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.setConfig('memory.core.enabled', 'true');
  await engine.putPage('concepts/core-prefs', { type: 'note', title: 'Working preferences', compiled_truth: CORE, frontmatter: { always_load: true } });
}, 120_000);
beforeEach(() => {
  project = mkdtempSync(join(home, 'project-'));
  git('init', '-q');
});
afterAll(async () => {
  await engine?.disconnect();
  rmSync(home, { recursive: true, force: true });
});

const git = (...args: string[]) => execFileSync('git', args, { cwd: project, encoding: 'utf8' });
const at = (name: string) => join(project, name);
const read = (name: string) => readFileSync(at(name), 'utf8');
const write = (name: string, text: string) => { mkdirSync(dirname(at(name)), { recursive: true }); writeFileSync(at(name), text); };
const excluded = () => (existsSync(at('.git/info/exclude')) ? read('.git/info/exclude') : '').split('\n').filter(line => line.startsWith('/'));
const stagedByAdd = () => { git('add', '.'); return git('ls-files'); };

async function compile(args: string[], on: PGLiteEngine = engine): Promise<{ code: number; stdout: string; stderr: string }> {
  const text = { stdout: '', stderr: '' };
  const capture = (stream: 'stdout' | 'stderr') => spyOn(process[stream], 'write').mockImplementation(((chunk: unknown) => { text[stream] += String(chunk); return true; }) as typeof process.stdout.write);
  return withEnv({ HOME: home, GBRAIN_HOME: home, CODEX_HOME: join(home, '.codex'), GBRAIN_SOURCE: undefined, AGENT_VOICE_PII_BLOCKLIST: undefined }, async () => {
    const spies = [capture('stdout'), capture('stderr')];
    try { return { code: await runCompileContext(on, args, { cwd: project }), ...text }; } finally { for (const spy of spies) spy.mockRestore(); }
  });
}
/** The engine, with `change` run once the compile has read the brain and before it writes. */
const afterSnapshot = (change: () => void) => new Proxy(engine, { get: (target, key) => {
  const value = Reflect.get(target, key, target) as unknown;
  if (key === 'transaction') return async (run: Parameters<PGLiteEngine['transaction']>[0]) => { const result = await target.transaction(run); change(); return result; };
  return typeof value === 'function' ? value.bind(target) : value;
} });

test.each(TARGETS)('%s keeps its default file out of git and says so once', async (target, name) => {
  const first = await compile(['--target', target, '--include-core']);
  expect(first.code).toBe(0);
  expect(first.stdout).toContain(name);
  expect(first.stderr).toContain('.git/info/exclude');
  expect(read(name)).toContain(CORE);
  expect(excluded()).toEqual([`/${name}`]);
  expect(stagedByAdd()).toBe('');
  const again = await compile(['--target', target, '--include-core']);
  expect({ code: again.code, stderr: again.stderr, excluded: excluded() }).toEqual({ code: 0, stderr: '', excluded: [`/${name}`] });
}, 60_000);

test('--include-rules follows the same rule', async () => {
  expect((await compile(['--target', 'claude-code', '--include-rules'])).code).toBe(0);
  expect(excluded()).toEqual(['/.claude/gbrain-context.md']);
}, 60_000);

test.each(['new/deep/context.md', 'new/[demo]/a*b.md', 'what?.md', '#notes.md', '!keep.md', 'back\\slash.md'])('--out %s is excluded as that one file', async name => {
  expect((await compile(['--target', 'hermes', '--include-core', '--out', name])).code).toBe(0);
  expect(read(name)).toContain(CORE);
  expect(stagedByAdd()).toBe('');
  expect((await compile(['--target', 'hermes', '--include-core', '--out', name])).code).toBe(0);
  expect(excluded()).toHaveLength(1);
}, 60_000);

test('a workspace opened through a link is excluded by its real path', async () => {
  const real = project;
  project = `${real}-link`;
  symlinkSync(real, project);
  expect((await compile(['--target', 'hermes', '--include-core', '--out', 'custom.md'])).code).toBe(0);
  expect(excluded()).toEqual(['/custom.md']);
  expect(stagedByAdd()).toBe('');
}, 60_000);

test('a link to a file git does not know is followed, excluded and named', async () => {
  write('notes/local.md', '');
  symlinkSync('notes/local.md', at('.hermes.md'));
  const run = await compile(['--target', 'hermes', '--include-core']);
  expect({ code: run.code, excluded: excluded() }).toEqual({ code: 0, excluded: ['/notes/local.md'] });
  expect(run.stdout).toContain('notes/local.md');
  expect(read('notes/local.md')).toContain(CORE);
}, 60_000);

test.each([['hermes', '.hermes.md'], ['codex', 'AGENTS.md']])('%s writes nothing through a link to a tracked file', async (target, name) => {
  write('shared.md', '');
  git('add', 'shared.md');
  symlinkSync('shared.md', at(name));
  expect((await compile(['--target', target, '--include-core'])).code).toBe(2);
  expect({ text: read('shared.md'), excluded: excluded() }).toEqual({ text: '', excluded: [] });
}, 60_000);

test('a file staged while the command runs stays as it is', async () => {
  write('.hermes.md', '');
  expect((await compile(['--target', 'hermes', '--include-core'], afterSnapshot(() => { git('add', '.'); }))).code).toBe(2);
  expect(read('.hermes.md')).toBe('');
}, 60_000);

test('a link to a tracked file that appears while the command runs is not followed', async () => {
  write('managed.md', '');
  git('add', 'managed.md');
  expect((await compile(['--target', 'hermes', '--include-core'], afterSnapshot(() => symlinkSync('managed.md', at('.hermes.md'))))).code).toBe(2);
  expect(read('managed.md')).toBe('');
}, 60_000);

test('a tracked file whose folder was deleted is not written', async () => {
  write('sub/context.md', '');
  git('add', '.');
  rmSync(at('sub'), { recursive: true });
  expect((await compile(['--target', 'hermes', '--include-core', '--out', 'sub/context.md'])).code).toBe(2);
  expect(existsSync(at('sub/context.md'))).toBe(false);
}, 60_000);

test('a .gitignore rule that brings the file back stops the write', async () => {
  write('.gitignore', '!.hermes.md\n');
  const run = await compile(['--target', 'hermes', '--include-core']);
  expect({ code: run.code, written: existsSync(at('.hermes.md')) }).toEqual({ code: 2, written: false });
  expect(run.stderr).toContain('does not ignore');
}, 60_000);

test('codex leaves an AGENTS.md that git does not ignore, does not hide it, and a pull still stops at it', async () => {
  const text = '# My notes\n';
  write('AGENTS.md', text);
  const run = await compile(['--target', 'codex', '--include-core']);
  expect({ code: run.code, text: read('AGENTS.md'), excluded: excluded() }).toEqual({ code: 2, text, excluded: [] });
  expect(run.stderr).toContain('--target claude-code');
  const other = mkdtempSync(join(home, 'team-'));
  execFileSync('git', ['init', '-q', '-b', 'main', other]);
  writeFileSync(join(other, 'AGENTS.md'), 'team file\n');
  execFileSync('git', ['-C', other, 'add', '.']);
  execFileSync('git', ['-C', other, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'team']);
  expect(() => execFileSync('git', ['pull', '-q', other, 'main'], { cwd: project, stdio: 'ignore' })).toThrow();
  expect(read('AGENTS.md')).toBe(text);
}, 60_000);

test('codex writes into an AGENTS.md the user ignores, and into one outside any repository', async () => {
  write('.gitignore', 'AGENTS.md\n');
  write('AGENTS.md', '# My notes\n');
  expect((await compile(['--target', 'codex', '--include-core'])).code).toBe(0);
  expect(read('AGENTS.md')).toStartWith('# My notes\n');
  expect(read('AGENTS.md')).toContain(CORE);
  expect(excluded()).toEqual([]);
  expect((await compile(['--target', 'codex-global'])).code).toBe(0);
  expect(readFileSync(join(home, '.codex', 'AGENTS.md'), 'utf8')).toContain(CORE);
}, 60_000);

test('a file tracked under another spelling of its name counts as tracked, also when it is missing', async () => {
  write('.Hermes.md', '');
  git('add', '.');
  rmSync(at('.Hermes.md'));
  expect((await compile(['--target', 'hermes', '--include-core'])).code).toBe(2);
  expect({ written: existsSync(at('.hermes.md')), excluded: excluded() }).toEqual({ written: false, excluded: [] });
}, 60_000);

test('a file that an outer repository tracks is not written', async () => {
  write('sub/.hermes.md', '');
  git('add', '.');
  execFileSync('git', ['init', '-q', at('sub')]);
  const outer = project;
  project = join(outer, 'sub');
  expect((await compile(['--target', 'hermes', '--include-core'])).code).toBe(2);
  expect(read('.hermes.md')).toBe('');
}, 60_000);

test.each(['an empty file', 'a missing file'])('a link to a tracked file that appears after git was asked is not followed: %s', async kind => {
  write('managed.md', '');
  git('add', 'managed.md');
  if (kind === 'a missing file') rmSync(at('managed.md')); else write('.hermes.md', '');
  const append = spyOn(fs, 'appendFileSync');
  const realStage = fs.openSync;
  const stage = spyOn(fs, 'openSync').mockImplementation(((...args: Parameters<typeof fs.openSync>) => {
    if (String(args[0]).includes('.hermes.md.tmp-')) { rmSync(at('.hermes.md'), { force: true }); symlinkSync('managed.md', at('.hermes.md')); }
    return realStage(...args);
  }) as typeof fs.openSync);
  try {
    expect((await compile(['--target', 'hermes', '--include-core'])).code).toBe(2);
    expect(append).toHaveBeenCalledTimes(1);
  } finally { stage.mockRestore(); append.mockRestore(); }
  expect(existsSync(at('managed.md')) ? read('managed.md') : '').toBe('');
}, 60_000);

test('a folder that becomes a link after git was asked is not followed', async () => {
  const other = mkdtempSync(join(home, 'other-'));
  const realMkdir = fs.mkdirSync;
  const mkdir = spyOn(fs, 'mkdirSync').mockImplementation(((...args: Parameters<typeof fs.mkdirSync>) => {
    if (String(args[0]).endsWith('/sub') && !existsSync(at('sub'))) symlinkSync(other, at('sub'));
    return realMkdir(...args);
  }) as typeof fs.mkdirSync);
  try {
    expect((await compile(['--target', 'hermes', '--include-core', '--out', 'sub/context.md'])).code).toBe(2);
  } finally { mkdir.mockRestore(); }
  expect({ followed: lstatSync(at('sub')).isSymbolicLink(), written: fs.readdirSync(other) }).toEqual({ followed: true, written: [] });
}, 60_000);

test.each(['context.md ', 'foo\nsecret.md'])('a name git cannot hold in one rule adds no rule: %j', async name => {
  expect((await compile(['--target', 'hermes', '--include-core', '--out', name])).code).toBe(2);
  expect({ written: existsSync(at(name)), excluded: excluded() }).toEqual({ written: false, excluded: [] });
}, 60_000);

test('when git fails inside a repository, core memory is not written, and a file without it is', async () => {
  write('.git/config', '[core\n');
  expect((await compile(['--target', 'hermes', '--include-core'])).code).toBe(2);
  expect((await compile(['--target', 'claude-code', '--include-core'])).code).toBe(2);
  expect(existsSync(at('.claude'))).toBe(false);
  expect((await compile(['--target', 'claude-code'])).code).toBe(0);
}, 60_000);

test('controls: without core, with an ignored file and with --check the exclude file is not touched', async () => {
  expect((await compile(['--target', 'claude-code'])).code).toBe(0);
  expect((await compile(['--target', 'claude-code', '--include-core', '--check'])).code).toBe(1);
  write('.gitignore', '.claude/\n');
  const run = await compile(['--target', 'claude-code', '--include-core']);
  expect({ code: run.code, stderr: run.stderr, excluded: excluded() }).toEqual({ code: 0, stderr: '', excluded: [] });
}, 60_000);

test('control: outside any repository the file is written', async () => {
  rmSync(at('.git'), { recursive: true });
  expect((await compile(['--target', 'hermes', '--include-core', '--out', 'new/context.md'])).code).toBe(0);
  expect(read('new/context.md')).toContain(CORE);
}, 60_000);
