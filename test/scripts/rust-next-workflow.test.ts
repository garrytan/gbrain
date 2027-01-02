import { afterAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { load as loadYaml } from 'js-yaml';

type Step = { id?: string; name?: string; run?: string };
type Job = { name?: string; 'runs-on'?: string; if?: string; needs?: string | string[]; outputs?: Record<string, string>; concurrency?: Record<string, unknown>; steps?: Step[] };
type Workflow = {
  on: {
    pull_request?: { branches?: string[]; paths?: string[] };
    push?: { branches?: string[]; paths?: string[] };
    workflow_dispatch?: unknown;
  };
  concurrency: Record<string, unknown>;
  jobs: Record<string, Job>;
};

const ROOT = join(import.meta.dir, '..', '..');
const EXPECTED_PATHS = [
  'rust-next/stage1-integrated/**',
  'rust-next/Cargo.toml',
  'src/cli/rust-next/**',
  'src/cli/commands/engine.ts',
  'src/core/rust-next/**',
  'src/core/brain-copy/**',
  'src/commands/engine-*.ts',
  'src/cli/main.ts',
  'src/commands/doctor/checks/rust-engine.ts',
  'src/core/hardened-git.ts',
  'docs/reference/engines-internals.md',
  'test/rust-next-*.test.ts',
  'test/helpers/rust-next-*.ts',
  'test/helpers/brain-with-everything.ts',
  'test/helpers/made-up-google.ts',
  'test/helpers/empty-database.ts',
  'test/helpers/asked-brain.ts',
  'test/helpers/change-any-row.ts',
  'test/fixtures/gbrain-yml/**',
  'test/fixtures/withdrawal-files/**',
  'scripts/require-executed-tests.ts',
  'scripts/run-with-receipt.sh',
  'scripts/rust-next-tests.ts',
  '.github/workflows/rust-next.yml',
];

describe('rust-next.yml path scoping and durability jobs', () => {
  const workflow = loadYaml(
    readFileSync(join(ROOT, '.github/workflows/rust-next.yml'), 'utf8'),
  ) as Workflow;

  test('starts on every pull request, and on pushes to master that touch the engine, the move to it, or this workflow', () => {
    // The required check is reported from here, and a required check that never starts blocks for good.
    expect(workflow.on.pull_request).toEqual({ branches: ['master'] });
    expect('merge_group' in workflow.on).toBe(true);
    expect(workflow.on.push?.branches).toEqual(['master']);
    expect(workflow.on.push?.paths).toEqual(EXPECTED_PATHS);
    expect('workflow_dispatch' in workflow.on).toBe(true);
  });

  test('every file outside the workspace that Rust code compiles in is on the list', () => {
    const workspace = join(ROOT, 'rust-next/stage1-integrated');
    const outside = [...new Bun.Glob('**/*.rs').scanSync(workspace)].filter(file => !file.startsWith('target/')).flatMap(file =>
      [...readFileSync(join(workspace, file), 'utf8').matchAll(/include(?:_str|_bytes)?!\(\s*"([^"]+)"/g)]
        .map(match => relative(ROOT, resolve(workspace, file, '..', match[1]!)))
        .filter(path => !path.startsWith('rust-next/stage1-integrated/')));
    expect(outside).toContain('test/fixtures/gbrain-yml/examples.json');
    expect(outside.filter(path => !EXPECTED_PATHS.some(pattern => new Bun.Glob(pattern).match(path)))).toEqual([]);
  });

  test('runs locked Linux x86_64 and macOS 26 arm64 F_FULLFSYNC durability jobs', () => {
    const linux = workflow.jobs['linux-x86_64'];
    const macos = workflow.jobs['macos-26-arm64-fullfsync'];
    // test/scripts/ci-runner-routing.test.ts evaluates the runner expression for each event.
    expect(linux?.['runs-on']).toContain("'ubicloud-standard-16-ubuntu-2404' || 'ubuntu-latest'");
    expect(macos?.['runs-on']).toBe('macos-26');

    const macosSteps = (macos?.steps ?? []).map(s => s.run ?? '').join('\n');
    expect(macosSteps).toContain('test "$(uname -m)" = "arm64"');
    expect(macosSteps).toContain('macos_fullfsync_file_and_dir_durability');
    expect(macosSteps).toContain('bun scripts/rust-next-tests.ts --at-once 8');
    const linuxSteps = (linux?.steps ?? []).map(s => s.run ?? '').join('\n');
    expect(linuxSteps).toContain('bun scripts/rust-next-tests.ts --only together');
    expect(linuxSteps).toContain('bun scripts/rust-next-tests.ts --only alone');
    expect(readFileSync(join(ROOT, 'scripts/rust-next-tests.ts'), 'utf8')).toContain("['cargo', 'test', '--workspace', '--release', '--locked']");
  });

  test('every test file that needs the real engine runs on Linux', () => {
    const linux = workflow.jobs['linux-x86_64']!.steps!.map(s => s.run ?? '').join('\n');
    const parts = /parts=\(rust ([^)]+)\)/.exec(linux)![1]!.split(' ');
    const files = [...new Bun.Glob('test/rust-next-*-engine.test.ts').scanSync(ROOT)].map(f => /rust-next-(.+)-engine/.exec(f)![1]!);
    expect([...parts, 'move'].sort()).toEqual(files.sort());
  });

  test('moves brains on PGLite and on Postgres', () => {
    const move = workflow.jobs['linux-move'] as Omit<Job, 'steps'> & { strategy?: { matrix?: { database?: string[] } }; services?: Record<string, unknown>; steps?: Array<Step & { env?: Record<string, string> }> };
    expect(move?.strategy?.matrix?.database).toEqual(['pglite', 'postgres']);
    expect(Object.keys(move?.services ?? {})).toEqual(['postgres']);
    expect(move?.steps?.find(s => s.run?.includes('rust-next-move-engine'))?.env?.GBRAIN_TEST_COPY_DATABASE_URL).toContain("matrix.database == 'postgres'");
  });

  test('every file that moves a brain is run, and can start from Postgres', () => {
    const list = readFileSync(join(ROOT, 'test/rust-next-move-engine.test.ts'), 'utf8');
    for (const file of new Bun.Glob('rust-next-*-engine.ts').scanSync(join(ROOT, 'test/helpers'))) {
      expect(list).toContain(`['${file}'`);
      expect(readFileSync(join(ROOT, 'test/helpers', file), 'utf8'), file).toMatch(/GBRAIN_TEST_COPY_DATABASE_URL|asked-brain/);
    }
  });

  test('keeps stage1-integrated excluded from the default rust-next workspace and forbids unsafe_code', () => {
    const outerManifest = readFileSync(join(ROOT, 'rust-next/Cargo.toml'), 'utf8');
    const stage1Manifest = readFileSync(join(ROOT, 'rust-next/stage1-integrated/Cargo.toml'), 'utf8');
    expect(outerManifest).toContain('exclude = ["stage1-integrated"]');
    expect(stage1Manifest).toContain('unsafe_code = "forbid"');
  });
});

describe('rust-addon-required: nothing that touches the Rust engine or the move reaches master untested', () => {
  const workflow = loadYaml(readFileSync(join(ROOT, '.github/workflows/rust-next.yml'), 'utf8')) as Workflow;
  const LONG = ['linux-x86_64', 'linux-move', 'macos-26-arm64-fullfsync'];
  const SHA = 'a'.repeat(40);
  const root = mkdtempSync(join(tmpdir(), 'gbrain-rust-gate-'));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const step = (job: string, id: string) => workflow.jobs[job]!.steps!.find(s => s.id === id)!.run!;
  function run(script: string, env: Record<string, string>, cwd = root) {
    const output = join(root, 'output');
    writeFileSync(output, '');
    const p = Bun.spawnSync(['bash', '-c', script], { cwd, env: { PATH: process.env.PATH!, HOME: root, GITHUB_OUTPUT: output, ...env } });
    return { code: p.exitCode, out: p.stdout.toString() + p.stderr.toString(), output: readFileSync(output, 'utf8') };
  }

  test('the job with the required name always runs and waits for every other job', () => {
    const gate = workflow.jobs['rust-addon-required']!;
    expect(gate.name).toBe('rust-addon-required');
    // A skipped required job counts as passed on GitHub, and `!cancelled()` would skip it.
    expect(gate.if).toBe('always()');
    expect(gate.needs).toEqual(['scope', ...LONG]);
    expect(Object.keys(workflow.jobs).sort()).toEqual(['scope', ...LONG, 'rust-addon-required'].sort());
    for (const name of LONG) {
      expect(workflow.jobs[name]!.needs, name).toBe('scope');
      expect(workflow.jobs[name]!.if, name).toBe("needs.scope.outputs.needed == 'true'");
    }
  });

  test('two Macs at most, one run at a time on master, and only a pull request stops its older run', () => {
    expect(workflow.jobs['macos-26-arm64-fullfsync']!.concurrency).toEqual({ group: 'rust-next-mac-${{ needs.scope.outputs.mac }}', queue: 'max' });
    for (const [number, place] of [['41', '1'], ['42', '0']]) expect(run(step('scope', 'scope'), { GITHUB_EVENT_NAME: 'push', GITHUB_RUN_NUMBER: number! }).output).toBe(`mac=${place}\nneeded=true\n`);
    expect(workflow.concurrency).toEqual({
      group: "rust-next-${{ github.event.pull_request.number || (github.event_name == 'push' && 'master') || github.sha }}",
      'cancel-in-progress': "${{ github.event_name == 'pull_request' }}",
    });
  });

  const jobs = (change: (needs: Record<string, any>) => void = () => undefined) => {
    const needs: Record<string, any> = {
      scope: { result: 'success', outputs: { needed: 'true', mac: '0' } },
      'linux-x86_64': { result: 'success', outputs: {} },
      'linux-move': { result: 'success', outputs: { pglite: SHA, postgres: SHA } },
      'macos-26-arm64-fullfsync': { result: 'success', outputs: {} },
    };
    change(needs);
    return run(step('rust-addon-required', 'gate'), { NEEDS: JSON.stringify(needs), GITHUB_SHA: SHA });
  };

  test('passes when every job succeeded on this commit', () => {
    const { code, out } = jobs();
    expect(out).toContain('ok: Linux, macOS and both moves succeeded');
    expect(code).toBe(0);
  });

  test('passes at once when nothing needs the long jobs', () => {
    const { code, out } = jobs(n => { n.scope.outputs.needed = 'false'; for (const name of LONG) n[name] = { result: 'skipped', outputs: {} }; });
    expect(out).toContain('ok: nothing here touches');
    expect(code).toBe(0);
  });

  const blocked: Array<[string, (needs: Record<string, any>) => void, string]> = [
    ...LONG.flatMap(name => ['failure', 'skipped', 'cancelled'].map(result => [`${name} is ${result}`, (n: Record<string, any>) => { n[name].result = result; }, `${name} is ${result}`] as [string, (needs: Record<string, any>) => void, string])),
    ...LONG.map(name => [`${name} is missing`, (n: Record<string, any>) => { delete n[name]; }, `${name} is missing`] as [string, (needs: Record<string, any>) => void, string]),
    ['brains were moved only from PGLite', n => { n['linux-move'].outputs.postgres = ''; }, 'no proof that brains were moved from postgres'],
    ['brains were moved only from Postgres', n => { delete n['linux-move'].outputs.pglite; }, 'no proof that brains were moved from pglite'],
    ['the proof is from another commit', n => { n['linux-move'].outputs.pglite = 'b'.repeat(40); }, 'no proof that brains were moved from pglite'],
    ['the look for Rust changes failed', n => { n.scope = { result: 'failure', outputs: {} }; }, 'is failure'],
    ['the look for Rust changes was cancelled after it answered', n => { n.scope = { result: 'cancelled', outputs: { needed: 'false' } }; }, 'is cancelled'],
    ['the look for Rust changes is missing', n => { delete n.scope; }, 'is missing'],
    ['the look for Rust changes gave no answer', n => { n.scope.outputs = {}; }, 'it is unknown'],
  ];
  for (const [what, change, says] of blocked) test(`blocks when ${what}`, () => {
    const { code, out } = jobs(change);
    expect(out).toContain('::error::blocked: ');
    expect(out).toContain(says);
    expect(code).toBe(1);
  });

  test('blocks when the results can not be read', () => {
    for (const NEEDS of ['', 'not json', 'null', '[]']) expect(run(step('rust-addon-required', 'gate'), { NEEDS, GITHUB_SHA: SHA }).code, NEEDS).not.toBe(0);
  });

  describe('which changes need the long jobs', () => {
    const FILE = '.github/workflows/rust-next.yml';
    const repo = join(root, 'repo');
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const write = (path: string, text: string) => { mkdirSync(dirname(join(repo, path)), { recursive: true }); writeFileSync(join(repo, path), text); };
    mkdirSync(repo);
    git('init', '-q', '-b', 'master');
    write(FILE, readFileSync(join(ROOT, FILE), 'utf8'));
    write('rust-next/stage1-integrated/crates/a/src/lib.rs', 'pub fn a() {}\n'.repeat(20));
    write('src/core/other.ts', 'export {};\n');
    git('add', '.'); git('commit', '-qm', 'base');
    const base = git('rev-parse', 'HEAD');
    /** What `scope` says about the merge of a change, as GitHub checks it out for a pull request. */
    function needed(change: () => void, env: Record<string, string> = {}) {
      git('switch', '-q', '--detach', base);
      change();
      git('add', '-A'); git('commit', '-qm', 'change');
      const head = git('rev-parse', 'HEAD');
      git('switch', '-q', '--detach', base);
      git('merge', '-q', '--no-ff', '-m', 'merge', head);
      return run(step('scope', 'scope'), { GITHUB_EVENT_NAME: 'pull_request', GITHUB_RUN_NUMBER: '2', MERGE_GROUP_BASE: '', ...env }, repo);
    }
    const yes = 'mac=0\nneeded=true\n', no = 'mac=0\nneeded=false\n';

    test('every listed kind of file does, a file next to one does not', () => {
      for (const path of ['rust-next/stage1-integrated/Cargo.lock', 'rust-next/stage1-integrated/crates/a/b/c.rs', 'rust-next/Cargo.toml', 'src/cli/rust-next/client.ts', 'src/core/rust-next/a/b.ts', 'src/core/brain-copy/tables.ts',
        'src/commands/engine-move.ts', 'test/rust-next-move-engine.test.ts', 'test/helpers/rust-next-copy-engine.ts', 'test/helpers/brain-with-everything.ts']) expect(needed(() => write(path, 'x\n')).output, path).toBe(yes);
      for (const path of ['docs/a.md', 'src/core/rust-next.ts', 'src/commands/engine/move.ts', 'rust-next/swarmboard/src/main.rs', 'test/e2e/rust-next-x.test.ts', '.github/workflows/other.yml']) expect(needed(() => write(path, 'x\n')).output, path).toBe(no);
    });

    test('a file that leaves the engine counts, whether deleted or moved away', () => {
      const lib = 'rust-next/stage1-integrated/crates/a/src/lib.rs';
      expect(needed(() => git('rm', '-q', lib)).output).toBe(yes);
      expect(needed(() => { mkdirSync(join(repo, 'docs'), { recursive: true }); git('mv', lib, 'docs/lib.rs'); }).output).toBe(yes);
    });

    test('a change can not take itself off the list', () => {
      const text = readFileSync(join(ROOT, FILE), 'utf8');
      expect(needed(() => { write(FILE, text.replace("      - '.github/workflows/rust-next.yml'\n", '').replace("      - 'rust-next/Cargo.toml'\n", '')); write('rust-next/Cargo.toml', 'x\n'); }).output).toBe(yes);
    });

    test('a merge queue looks at every change in the group', () => {
      git('update-server-info');
      git('remote', 'add', 'origin', repo);
      git('config', 'uploadpack.allowAnySHA1InWant', 'true');
      const group = (change: () => void) => needed(() => { change(); git('add', '-A'); git('commit', '-qm', 'first'); write('docs/second.md', 'x\n'); }, { GITHUB_EVENT_NAME: 'merge_group', MERGE_GROUP_BASE: base });
      expect(group(() => write('rust-next/Cargo.toml', 'x\n')).output).toBe(yes);
      expect(group(() => write('docs/first.md', 'x\n')).output).toBe(no);
    });

    test('without an answer there is no output that says so', () => {
      git('switch', '-q', '--detach', base);
      const { code, output } = run(step('scope', 'scope'), { GITHUB_EVENT_NAME: 'pull_request', GITHUB_RUN_NUMBER: '2', MERGE_GROUP_BASE: '' }, repo);
      expect(code).not.toBe(0);
      expect(output).toBe('mac=0\n');
    });
  });
});
