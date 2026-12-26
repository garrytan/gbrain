/**
 * The checks `bun run verify` shows without blocking (scripts/lib/check-shown.ts).
 *
 * For each one: a finding ends in the marker, so verify goes on; and where the
 * check can fail to read its input, that failure has no marker, so verify
 * stops. The dispatcher's half (which checks may use the marker, crashes,
 * timeouts, other exit codes) is in run-verify-parallel.test.ts.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { SHOWN_MARKER, shownFix, shownLine } from '../../scripts/lib/check-shown.ts';
import { ARTIFACTS, checkArtifacts, staleReport, type Artifact } from '../../scripts/regen-all.ts';
import { runCheck } from '../helpers/check-shown.ts';

const REPO = resolve(import.meta.dir, '../..');
const GUARDS = join(REPO, 'test/fixtures/guards');
const PKG = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
const temps: string[] = [];
afterAll(() => { for (const dir of temps) rmSync(dir, { recursive: true, force: true }); });

function tmp(files: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-shown-'));
  temps.push(root);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}

/** The check exactly as verify runs it: its package.json command. */
const verifyCheck = (name: string, opts: { cwd?: string; env?: Record<string, string> } = {}) => runCheck(['sh', '-c', PKG.scripts[`check:${name}`]!], opts);

const scriptOf = (name: string) => /scripts\/(check-[\w-]+\.(?:sh|ts))/.exec(PKG.scripts[`check:${name}`]!)![1]!;

function expectShown(r: { status: number | null; output: string; fix: string | null }) {
  expect(r.status, r.output).toBe(1);
  expect(r.fix, r.output).toBeTruthy();
}
function expectStops(r: { status: number | null; output: string; fix: string | null }) {
  expect(r.status, r.output).not.toBe(0);
  expect(r.fix, r.output).toBeNull();
}

describe('the marker', () => {
  test('reads only the last line of an exit 1', () => {
    const line = shownLine('bun run x');
    expect(shownFix(1, `finding\n${line}\n`)).toBe('bun run x');
    expect(shownFix(1, `finding\n${line}\n\nerror: script "check:x" exited with code 1\n`)).toBe('bun run x');
    expect(shownFix(1, `\x1b[31m${line}\x1b[0m\n`)).toBe('bun run x');
    for (const code of [0, 2, 124, 137, null]) expect(shownFix(code, line)).toBeNull();
    expect(shownFix(1, `${line}\npanic: out of memory`)).toBeNull();
    expect(shownFix(1, `${SHOWN_MARKER}   \n`)).toBeNull();
    expect(shownFix(1, `src/a.ts:3 ${line}`)).toBeNull();
    expect(shownFix(1, '')).toBeNull();
    expect(shownFix(1, `${SHOWN_MARKER} \u00a0`)).toBeNull();
    for (const byte of ['\r', '\0']) expect(shownFix(1, `${SHOWN_MARKER} a${byte}b`)).toBeNull();
  });
});

describe('checks with a guard fixture', () => {
  const FIXTURED = [
    'skill-brain-first', 'skill-health', 'resolver', 'test-fragment-reads', 'test-isolation', 'test-expiry-clocks',
    'no-committed-shard-weights', 'docs-repo-paths', 'no-double-retry', 'batch-audit-site', 'engine-dynamic-import',
    'file-url-pathname', 'newlines', 'module-size', 'function-size', 'item-allowlist-catches', 'windows-hide',
    'engine-sql-ratchet', 'engine-raw-sql-ratchet', 'engine-kind-branches', 'core-world-reads', 'retired-phrases',
  ];
  for (const name of FIXTURED) {
    test(`check:${name}: every known-bad tree is shown`, () => {
      const dir = join(GUARDS, scriptOf(name));
      const trees = readdirSync(dir).filter((t) => t === 'bad' || t.startsWith('bad-'));
      expect(trees.length).toBeGreaterThan(0);
      for (const tree of trees) expectShown(verifyCheck(name, { env: { GBRAIN_GUARD_ROOT: join(dir, tree) } }));
    }, 60_000);
  }

  // The rest pass on a tree without their subject, so they have no such exit.
  const UNREADABLE = FIXTURED.filter((n) => !['skill-health', 'test-expiry-clocks', 'no-committed-shard-weights', 'no-double-retry', 'windows-hide'].includes(n));
  for (const name of UNREADABLE) {
    test(`check:${name}: a tree it cannot read stops`, () => {
      expectStops(verifyCheck(name, { env: { GBRAIN_GUARD_ROOT: join(tmpdir(), 'gbrain-shown-no-such-tree') } }));
    }, 60_000);
  }
});

describe('inputs a check could not judge stop, also beside a finding', () => {
  test('ratchets with no baseline file', () => {
    for (const name of ['module-size', 'function-size', 'item-allowlist-catches', 'engine-sql-ratchet', 'engine-raw-sql-ratchet', 'engine-kind-branches', 'core-world-reads']) {
      expectStops(verifyCheck(name, { env: { GBRAIN_GUARD_ROOT: tmp({ 'src/core/a.ts': 'export const a = 1;\n' }) } }));
    }
  }, 60_000);

  test('module-size: a row whose policy it does not know', () => {
    const row = (policy: string) => tmp({ 'src/a.ts': 'a\nb\nc\n', 'scripts/module-size-limits.tsv': `src/a.ts\t1\tratchet\t\nsrc/b.ts\t9\t${policy}\t\n`, 'src/b.ts': 'b\n' });
    expectShown(verifyCheck('module-size', { env: { GBRAIN_GUARD_ROOT: row('ratchet') } }));
    expectStops(verifyCheck('module-size', { env: { GBRAIN_GUARD_ROOT: row('unknown') } }));
  });

  test('a ratchet row it cannot read, beside a finding', () => {
    const tail = { 'core-world-reads': 'src/a.ts\tunknown\t1\tW6: x', 'engine-raw-sql-ratchet': 'src/a.ts\tunknown\t1', 'engine-sql-ratchet': 'method\tonly-two', 'function-size': 'src/a.ts\tf\tmany\tGBRA-1', 'item-allowlist-catches': 'src/a.ts\tmany' };
    for (const [name, row] of Object.entries(tail)) {
      const bad = join(GUARDS, scriptOf(name), 'bad');
      const root = tmp();
      cpSync(bad, root, { recursive: true });
      const [file] = readdirSync(join(root, 'scripts')).filter((f) => f.endsWith('.tsv'));
      const path = join(root, 'scripts', file!);
      writeFileSync(path, `${readFileSync(path, 'utf8').trimEnd()}\n${row}\n`);
      const r = verifyCheck(name, { env: { GBRAIN_GUARD_ROOT: root } });
      expect(r.output, name).toContain('malformed row');
      expectStops(r);
    }
  }, 60_000);

  test('engine-raw-sql-ratchet: a new raw read in an operation stops; elsewhere, and a stale row, it is shown', () => {
    const read = "export const f = (e: { executeRaw(q: string): unknown }) => e.executeRaw('SELECT title FROM pages');\n";
    const run = (file: string, row = '') => verifyCheck('engine-raw-sql-ratchet', { env: { GBRAIN_GUARD_ROOT: tmp({ [file]: read, 'scripts/engine-raw-sql-baseline.tsv': `# rows\n${row}` }) } });
    for (const file of ['src/core/ops/pages.ts', 'src/mcp/tool.ts']) {
      expectStops(run(file));
      expectShown(run(file, `${file}\texecute_raw\t2\n`));
    }
    expectShown(run('src/core/a.ts'));
  }, 60_000);

  test('resolver: filing rules that do not load, or a command with no report', () => {
    const root = tmp();
    cpSync(join(GUARDS, 'check-resolver.ts/bad'), root, { recursive: true });
    expectShown(verifyCheck('resolver', { env: { GBRAIN_GUARD_ROOT: root } }));
    writeFileSync(join(root, 'skills/_brain-filing-rules.json'), '{"rules":false}');
    expectStops(verifyCheck('resolver', { env: { GBRAIN_GUARD_ROOT: root } }));
  }, 60_000);

  test('module-size, skill-brain-first and skill-health: a count, a report or a budget row that could not be read', () => {
    const bin = tmp({ wc: '#!/bin/sh\nexit 1\n' });
    chmodSync(join(bin, 'wc'), 0o755);
    const size = join(GUARDS, 'check-module-size.sh/bad');
    expectShown(verifyCheck('module-size', { env: { GBRAIN_GUARD_ROOT: size } }));
    expectStops(verifyCheck('module-size', { env: { GBRAIN_GUARD_ROOT: size, PATH: `${bin}:${process.env.PATH}` } }));

    const doctor = (end: string) => {
      const dir = tmp({ bun: `#!/bin/sh\necho '{"checks":[{"name":"skill_brain_first","status":"warn"}]}'\n${end}\n` });
      chmodSync(join(dir, 'bun'), 0o755);
      return verifyCheck('skill-brain-first', { env: { PATH: `${dir}:${process.env.PATH}` } });
    };
    expectShown(doctor('exit 1'));
    expectStops(doctor('kill -9 $$'));

    const root = tmp();
    cpSync(join(GUARDS, 'check-skill-health.ts/bad'), root, { recursive: true });
    expectShown(verifyCheck('skill-health', { env: { GBRAIN_GUARD_ROOT: root } }));
    writeFileSync(join(root, 'skills/skill-budgets.tsv'), 'lookup\tmany\t-\tx\n');
    expectStops(verifyCheck('skill-health', { env: { GBRAIN_GUARD_ROOT: root } }));
  }, 60_000);

  test('docs-repo-paths: a missing script stops when a workflow names it, and is shown when a doc does', () => {
    const run = (file: string) => verifyCheck('docs-repo-paths', { env: { GBRAIN_GUARD_ROOT: tmp({ [file]: 'run: bash scripts/no-such-gate.sh\n' }) } });
    expectShown(run('docs/guide.md'));
    expectStops(run('.github/workflows/release.yml'));
  });

  test('a validation error cannot write the marker itself', () => {
    const forged = `x\n${shownLine('demo')}`;
    const registry = JSON.parse(readFileSync(join(REPO, 'skills/moved-skills.json'), 'utf8')) as Record<string, unknown>;
    expectStops(verifyCheck('moved-skills', { env: { GBRAIN_GUARD_ROOT: tmp({ 'skills/moved-skills.json': JSON.stringify({ ...registry, [forged]: 1 }) }) } }));
    const notes = tmp({ 'scripts/tool-reference-notes.json': JSON.stringify({ [forged]: 7 }) });
    expectStops(runCheck(['bun', '-e', `process.exit((await import(${JSON.stringify(join(REPO, 'scripts/generate-tool-reference.ts'))})).main(['--check'], ${JSON.stringify(notes)}))`]));
  });

  test('a tree a scan cannot read, beside a finding', () => {
    // grep stands in for one that finds a match and then fails on another file.
    const bin = tmp({ grep: '#!/bin/sh\n/usr/bin/env -i PATH=/usr/bin:/bin grep "$@"\nexit 2\n', rg: '#!/bin/sh\necho src/a.ts:1:hit\nexit 2\n' });
    for (const tool of ['grep', 'rg']) chmodSync(join(bin, tool), 0o755);
    const env = { PATH: `${bin}:${process.env.PATH}` };
    for (const name of ['file-url-pathname', 'test-fragment-reads', 'no-double-retry', 'retired-phrases']) {
      const root = join(GUARDS, scriptOf(name), 'bad');
      expectShown(verifyCheck(name, { env: { GBRAIN_GUARD_ROOT: root } }));
      expectStops(verifyCheck(name, { env: { ...env, GBRAIN_GUARD_ROOT: root } }));
    }
    expectStops(runCheck(['bash', join(REPO, 'scripts/check-progress-to-stdout.sh')], { cwd: tmp({ 'src/a.ts': "process.stdout.write('\\r50%');\n" }), env }));
    expectStops(verifyCheck('doc-history', { env: { ...env, GBRAIN_DOC_GUARD_ROOT: tmp({ 'docs/TESTING.md': '# T\n\n**v0.41 (#1):** added.\n' }) } }));
  }, 60_000);

  test('engine-dynamic-import: a file that does not parse', () => {
    const bad = "export async function f() { return import('./x.ts'); }\n";
    expectShown(verifyCheck('engine-dynamic-import', { env: { GBRAIN_GUARD_ROOT: tmp({ 'src/core/migrate.ts': bad }) } }));
    expectStops(verifyCheck('engine-dynamic-import', { env: { GBRAIN_GUARD_ROOT: tmp({ 'src/core/migrate.ts': bad, 'src/core/engine-sql/x.ts': 'export const = ;\n' }) } }));
  });

  test('batch-audit-site: no BATCH_AUDIT_SITES to compare with', () => {
    const use = "f({ auditSite: 'typo' });\n";
    expectShown(verifyCheck('batch-audit-site', { env: { GBRAIN_GUARD_ROOT: tmp({ 'src/core/retry.ts': "export const BATCH_AUDIT_SITES = [\n  'known',\n] as const;\n", 'src/a.ts': use }) } }));
    expectStops(verifyCheck('batch-audit-site', { env: { GBRAIN_GUARD_ROOT: tmp({ 'src/core/retry.ts': 'export {};\n', 'src/a.ts': use }) } }));
  });

  test('file-url-pathname: no test/ directory', () => {
    expectStops(verifyCheck('file-url-pathname', { env: { GBRAIN_GUARD_ROOT: tmp({ 'src/a.ts': '\n' }) } }));
  });

  test('fuzz-purity: an impure target is shown; one that does not bundle stops', () => {
    const impure = "import { readFileSync } from 'node:fs';\nexport const f = () => readFileSync('x');\n";
    const run = (files: Record<string, string>, env?: Record<string, string>) => runCheck(['bash', 'scripts/check-fuzz-purity.sh'], { env, cwd: tmp({ 'scripts/check-fuzz-purity.sh': readFileSync(join(REPO, 'scripts/check-fuzz-purity.sh'), 'utf8'), ...files }) });
    const pure = 'export const p = 1;\n';
    expectShown(run({ 'src/core/cjk.ts': impure, 'src/core/facts-fence.ts': pure }));
    expectStops(run({ 'src/core/cjk.ts': impure, 'src/core/facts-fence.ts': "import './missing-module.ts';\nexport {};\n" }));
    expectStops(run({ 'src/core/cjk.ts': impure }));
    expectStops(run({ 'src/core/cjk.ts': "import { execSync } from 'node:child_process';\nexport const f = () => execSync('x');\n", 'src/core/facts-fence.ts': pure }));
    const asset = "import a from './a.bin' with { type: 'file' };\nimport { execSync } from 'node:child_process';\nexport const f = () => execSync(a);\n";
    expectStops(run({ 'src/core/a.bin': 'x', 'src/core/cjk.ts': asset, 'src/core/facts-fence.ts': pure }));
    expectShown(run({ 'src/core/a.bin': 'x', 'src/core/cjk.ts': asset.replace(/import \{ execSync.*\n/, '').replace('execSync(a)', 'a'), 'src/core/facts-fence.ts': pure }));
    const broken = tmp({ grep: '#!/bin/sh\nexit 2\n' });
    chmodSync(join(broken, 'grep'), 0o755);
    expectStops(run({ 'src/core/cjk.ts': pure, 'src/core/facts-fence.ts': pure }, { PATH: `${broken}:${process.env.PATH}` }));
  });

  test('progress: a \\r progress write in src/ is shown', () => {
    const root = tmp({ 'src/a.ts': "process.stdout.write('\\r50%');\n" });
    expectShown(runCheck(['bash', join(REPO, 'scripts/check-progress-to-stdout.sh')], { cwd: root }));
  });

  test('doc-history: a release-clause marker is shown', () => {
    expectShown(verifyCheck('doc-history', { env: { GBRAIN_DOC_GUARD_ROOT: tmp({ 'docs/TESTING.md': '# T\n\n**v0.41 (#1):** added.\n' }) } }));
  });

  test('moved-skills: an unlisted folder is shown; a registry that does not validate stops', () => {
    const registry = JSON.parse(readFileSync(join(REPO, 'skills/moved-skills.json'), 'utf8')) as Record<string, unknown>;
    const root = (reg: unknown) => tmp({ 'skills/moved-skills.json': JSON.stringify(reg), 'skills/brand-new/SKILL.md': '# x\n' });
    const destination = { name: 'example-skills', url: 'https://github.com/example/skills', install: 'gbrain skillpack scaffold example/skills' };
    expectShown(verifyCheck('moved-skills', { env: { GBRAIN_GUARD_ROOT: root({ ...registry, destination }) } }));
    expectStops(verifyCheck('moved-skills', { env: { GBRAIN_GUARD_ROOT: root({ destination: 7 }) } }));
  });
});

describe('checks that compare with a base ref', () => {
  const git = (root: string, ...args: string[]) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: root, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  };
  const repo = (files: Record<string, string>) => {
    const root = tmp(files);
    git(root, 'init', '-q', '-b', 'master');
    git(root, 'add', '.');
    git(root, 'commit', '-qm', 'base');
    git(root, 'branch', 'base');
    git(root, 'commit', '-q', '--allow-empty', '-m', 'head');
    return root;
  };
  const at = (script: string, cwd: string, env: Record<string, string>, ...args: string[]) => runCheck(['bun', join(REPO, 'scripts', script), ...args], { cwd, env: { CI: 'true', GITHUB_REF: '', ...env } });

  test('changelog-headings: a dropped heading is shown; an unreadable base stops', () => {
    const root = repo({ 'CHANGELOG.md': '# C\n\n## [0.2.0]\n\n## [0.1.0]\n', VERSION: '0.2.0\n' });
    writeFileSync(join(root, 'CHANGELOG.md'), '# C\n\n## [0.2.0]\n');
    expectShown(at('check-changelog-headings.ts', root, { GBRAIN_CHANGELOG_BASE_REF: 'base' }));
    expectStops(at('check-changelog-headings.ts', root, { GBRAIN_CHANGELOG_BASE_REF: 'no-such-ref' }));
  });

  test('readme-append: added lines are shown; an unreadable base or a missing README stops', () => {
    const root = repo({ 'README.md': '# R\n' });
    writeFileSync(join(root, 'README.md'), '# R\n\nmore\n');
    expectShown(at('check-readme-append.ts', root, { GBRAIN_README_BASE_REF: 'base' }));
    expectStops(at('check-readme-append.ts', root, { GBRAIN_README_BASE_REF: 'no-such-ref' }));
    rmSync(join(root, 'README.md'));
    expectStops(at('check-readme-append.ts', root, { GBRAIN_README_BASE_REF: 'base' }));
  });

  test('behavior-since: a TBD row is shown in verify, stops a release (--stamped), and an unreadable base stops', () => {
    const row = "export const BEHAVIOR_CHANGES = [{ since: 'TBD' }];\n";
    for (const merge of ['direct', 'queue']) {
      const root = repo({ 'src/core/behavior-change-notice.ts': row, VERSION: '0.2.0\n', 'CHANGELOG.md': '## [0.2.0]\n', '.gstack/ship-policy.json': JSON.stringify({ merge }) });
      const env = { GBRAIN_RELEASE_BASE_REF: 'base' };
      expectShown(at('check-behavior-since.ts', root, env));
      expectShown(at('check-behavior-since.ts', root, { ...env, GITHUB_REF: 'refs/heads/master' }));
      expectStops(at('check-behavior-since.ts', root, env, '--stamped'));
      if (merge === 'queue') expectStops(at('check-behavior-since.ts', root, { GBRAIN_RELEASE_BASE_REF: 'no-such-ref' }));
      writeFileSync(join(root, '.gstack/ship-policy.json'), '{');
      expectStops(at('check-behavior-since.ts', root, { ...env, GITHUB_REF: 'refs/heads/master' }));
      expectStops(at('check-behavior-since.ts', root, env));
      writeFileSync(join(root, 'VERSION'), '0.1.0\n');
      expectStops(at('check-behavior-since.ts', root, env));
    }
  }, 30_000);
});

describe('generated docs', () => {
  /**
   * A checkout whose generated files can be edited: scripts/, docs/, skills/ and
   * the root docs are copied, a small test/ tree stands in, everything else links here.
   */
  let shared: string | undefined;
  const checkout = (): string => {
    if (shared) return shared;
    const root = shared = tmp({ 'test/one.test.ts': "import { test } from 'bun:test';\ntest('x', () => {});\n" });
    symlinkSync(join(REPO, 'test/fixtures'), join(root, 'test/fixtures'));
    for (const entry of readdirSync(REPO)) {
      if (entry === '.git' || entry === 'test') continue;
      if (['scripts', 'docs', 'skills', 'internal', 'templates'].includes(entry) || /\.(md|txt)$/.test(entry)) {
        cpSync(join(REPO, entry), join(root, entry), { recursive: true, filter: (src) => !src.includes('/internal/') || /\/internal\/docs(\/eval(\/METRIC_GLOSSARY\.md)?)?$/.test(src) });
      } else symlinkSync(join(REPO, entry), join(root, entry));
    }
    return root;
  };
  const DOCS: Array<{ name: string; argv: string[]; file: string; edit?: (text: string) => string }> = [
    { name: 'check:error-codes', argv: ['sh', '-c', PKG.scripts['check:error-codes']!], file: 'docs/guides/error-codes.md' },
    { name: 'check:cli-reference', argv: ['sh', '-c', PKG.scripts['check:cli-reference']!], file: 'docs/CLI_REFERENCE.md' },
    { name: 'check:tool-reference', argv: ['sh', '-c', PKG.scripts['check:tool-reference']!], file: 'docs/mcp/TOOL_REFERENCE.md' },
    { name: 'check:tool-catalog', argv: ['sh', '-c', PKG.scripts['check:tool-catalog']!], file: 'docs/TOOL_CATALOG.md' },
    { name: 'check:eval-glossary', argv: ['sh', '-c', PKG.scripts['check:eval-glossary']!], file: 'internal/docs/eval/METRIC_GLOSSARY.md' },
    { name: 'check:structural-manifest', argv: ['sh', '-c', PKG.scripts['check:structural-manifest']!], file: 'scripts/structural-suites.tsv' },
    { name: 'lookup table copies', argv: ['bun', 'scripts/build-lookup-table.ts', '--check'], file: 'INSTALL_FOR_AGENTS.md', edit: (t) => t.replace(/(<!-- BEGIN GENERATED lookup-table[^>]*-->\n)/, '$1stale\n') },
    { name: 'llms.txt', argv: ['bun', 'scripts/build-llms.ts', '--check'], file: 'llms.txt' },
  ];
  for (const { name, argv, file, edit = (t: string) => `${t}stale\n` } of DOCS) {
    test(`${name}: a stale file is shown; a generator that cannot run stops`, () => {
      const root = checkout();
      const path = join(root, file);
      const committed = readFileSync(path, 'utf8');
      const stale = edit(committed);
      expect(stale).not.toBe(committed);
      writeFileSync(path, stale);
      expectShown(runCheck(argv, { cwd: root }));
      const src = join(root, 'src');
      const scripts = join(root, 'scripts');
      rmSync(src);
      const config = join(scripts, 'llms-config.ts');
      const configText = readFileSync(config, 'utf8');
      writeFileSync(config, 'throw new Error("cannot load");\n');
      try {
        if (name !== 'check:structural-manifest' && name !== 'lookup table copies') expectStops(runCheck(argv, { cwd: root }));
      } finally {
        symlinkSync(join(REPO, 'src'), src);
        writeFileSync(config, configText);
        writeFileSync(path, committed);
      }
    }, 60_000);
  }

  test('what agents read about consent stops when it differs from its source', () => {
    const root = checkout();
    const path = join(root, 'AGENTS.md');
    const committed = readFileSync(path, 'utf8');
    const loosened = committed.replace('run the fix only after they agree', 'run the fix');
    expect(loosened).not.toBe(committed);
    writeFileSync(path, loosened);
    try { expectStops(runCheck(['bun', 'scripts/build-agent-protocol.ts', '--check'], { cwd: root })); } finally { writeFileSync(path, committed); }
  });

  test('an internal page in a public llms file stops, and an output it cannot read stops', () => {
    const root = checkout();
    for (const [file, text] of [['llms-full.txt', '\n## internal/sample.md\n'], ['llms-full.txt', '\n##  internal/sample.md\n'], ['llms.txt', '\n- [x](https://example.com/internal/sample.md)\n'], ['llms.txt', '\n- [x](internal/sample.md)\n']] as const) {
      const path = join(root, file);
      const committed = readFileSync(path, 'utf8');
      try {
        for (const changed of [committed + text, text.trimStart() + committed]) {
          writeFileSync(path, changed);
          expectStops(runCheck(['bun', 'scripts/build-llms.ts', '--check'], { cwd: root }));
        }
      } finally { writeFileSync(path, committed); }
    }
    for (const [file, argv] of [
      ['docs/guides/error-codes.md', ['bun', 'scripts/build-error-codes.ts', '--check']], ['scripts/structural-suites.tsv', ['bun', 'scripts/classify-tests.ts', '--check']],
      ['docs/TOOL_CATALOG.md', ['bash', 'scripts/check-tool-catalog-fresh.sh']], ['internal/docs/eval/METRIC_GLOSSARY.md', ['bash', 'scripts/check-eval-glossary-fresh.sh']],
      ['llms-full.txt', ['bun', 'scripts/build-llms.ts', '--check']],
    ] as Array<[string, string[]]>) {
      const path = join(root, file);
      const committed = readFileSync(path, 'utf8');
      rmSync(path);
      mkdirSync(path);
      try { expectStops(runCheck(argv, { cwd: root })); } finally { rmSync(path, { recursive: true }); writeFileSync(path, committed); }
    }
    for (const script of ['check-tool-catalog-fresh.sh', 'check-eval-glossary-fresh.sh']) {
      const dir = join(root, script.includes('tool') ? 'docs' : 'internal/docs/eval');
      const aside = `${dir}-aside`;
      renameSync(dir, aside);
      writeFileSync(dir, 'not a folder\n');
      try { expectStops(runCheck(['bash', `scripts/${script}`], { cwd: root })); } finally { rmSync(dir); renameSync(aside, dir); }
      if (process.getuid?.() === 0) continue;
      chmodSync(dir, 0o600);
      try { expectStops(runCheck(['bash', `scripts/${script}`], { cwd: root })); } finally { chmodSync(dir, 0o755); }
    }
  }, 60_000);

  test('lookup table: a copy with no region stops', () => {
    const root = checkout();
    const path = join(root, 'INSTALL_FOR_AGENTS.md');
    const committed = readFileSync(path, 'utf8');
    writeFileSync(path, committed.replaceAll('GENERATED lookup-table', 'GENERATED gone'));
    try { expectStops(runCheck(['bun', 'scripts/build-lookup-table.ts', '--check'], { cwd: root })); } finally { writeFileSync(path, committed); }
  });
});

describe('regen:all --check', () => {
  const finding = `echo 'x.md is stale'; echo '${shownLine('bun run build:x')}'; exit 1`;
  const art = (name: string, script: string, extra: Partial<Artifact> = {}): Artifact => ({ name, regen: ['true'], check: ['bash', '-c', script], ...extra });

  test('a stale artifact is shown only when its row allows it and its own check ends with the marker', async () => {
    const stale = await checkArtifacts([
      art('fresh', 'exit 0', { mayShow: true }),
      art('stale doc', finding, { mayShow: true }),
      art('stale doc, marker on stderr after output', `echo late; ${finding.replaceAll("';", "' >&2;")}`, { mayShow: true }),
      art('stale contract', finding),
      art('crashed doc generator', 'echo TypeError >&2; exit 1', { mayShow: true }),
      art('contract tests fail', 'echo fail; exit 1', { mayShow: true, fresh: ['bash', '-c', finding] }),
      art('only the freshness half fails', 'exit 0', { mayShow: true, fresh: ['bash', '-c', finding] }),
    ]);
    expect(stale.map((s) => [s.artifact.name, s.shown])).toEqual([
      ['stale doc', true],
      ['stale doc, marker on stderr after output', true],
      ['stale contract', false],
      ['crashed doc generator', false],
      ['contract tests fail', false],
      ['only the freshness half fails', true],
    ]);
    expect(staleReport(stale)).toContain('Fix: bun run regen:all');
  });

  test('only docs and inventories may be shown: no schema, manifest, digest, plugin or skills artifact',  () => {
    expect(ARTIFACTS.filter((a) => a.mayShow).map((a) => a.name)).toEqual([
      'error-code registry docs', 'lookup table copies', 'harness adapter reference',
      'CLI reference (docs/CLI_REFERENCE.md)', 'MCP tool catalog', 'MCP tool reference (docs/mcp/TOOL_REFERENCE.md)',
      'eval metric glossary', 'structural suites manifest', 'Rust engine status page (internal/docs/designs/rust-engine/status.md)', 'llms.txt + llms-full.txt',
    ]);
  });

  test('the harness adapter reference is shown when stale', () => {
    const root = tmp({ 'docs/guides/harness-adapters.md': 'stale\n' });
    symlinkSync(join(REPO, 'src'), join(root, 'src'));
    symlinkSync(join(REPO, 'node_modules'), join(root, 'node_modules'));
    const argv = ARTIFACTS.find((a) => a.name === 'harness adapter reference')!.check;
    expectShown(runCheck(argv, { cwd: root }));
    rmSync(join(root, 'src'));
    expectStops(runCheck(argv, { cwd: root }));
  });
});
