/**
 * Checks that hold both kinds of finding (docs/ci-guards.md#mixed-checks).
 *
 * For each one: the undoable kind alone ends in the marker, so `bun run verify`
 * shows it and goes on; the kind with no way back has no marker, alone or
 * beside the undoable one, so verify stops.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { runCheck, type CheckRun } from '../helpers/check-shown.ts';

const REPO = resolve(import.meta.dir, '../..');
const GUARDS = join(REPO, 'test/fixtures/guards');
const temps: string[] = [];
afterAll(() => { for (const dir of temps) rmSync(dir, { recursive: true, force: true }); });

function tmp(files: Record<string, string> = {}, ...trees: string[]): string {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-shown-mixed-'));
  temps.push(root);
  for (const tree of trees) cpSync(tree, root, { recursive: true });
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}
const guard = (script: string, root: string, seam = 'GBRAIN_GUARD_ROOT') =>
  runCheck([script.endsWith('.sh') ? 'bash' : 'bun', join(REPO, 'scripts', script)], { env: { [seam]: root } });

function expectShown(r: CheckRun) {
  expect(r.status, r.output).toBe(1);
  expect(r.fix, r.output).toBeTruthy();
}
function expectStops(r: CheckRun) {
  expect(r.status, r.output).not.toBe(0);
  expect(r.fix, r.output).toBeNull();
}
/** The undoable finding is shown; the blocking one stops, alone and beside it. */
function expectSplit(run: (files: Record<string, string>) => CheckRun, undoable: Record<string, string>, blocking: Record<string, string>) {
  expectShown(run(undoable));
  expectStops(run(blocking));
  expectStops(run({ ...undoable, ...blocking }));
}

describe('mixed checks', () => {
  test('agent-contract: advice that repeats a write or skips consent stops, every other rule is shown', () => {
    const dir = join(GUARDS, 'check-agent-contract.ts');
    const stops = ['bad-retry-mutating', 'bad-verify', 'bad-yes-rerun'];
    const stdio = readFileSync(join(dir, 'bad-stdio-inherit/src/core/ops/sample.ts'), 'utf8');
    for (const tree of ['bad-stdio-inherit', 'bad-marker', 'bad-generic-suggestion', 'bad-code-naming']) expectShown(guard('check-agent-contract.ts', join(dir, tree)));
    for (const tree of stops) {
      expectStops(guard('check-agent-contract.ts', join(dir, tree)));
      const both = guard('check-agent-contract.ts', tmp({ 'src/core/ops/other.ts': stdio }, join(dir, tree)));
      expect(both.output).toContain('[stdio-inherit]');
      expectStops(both);
    }
  }, 120_000);

  test('agent-contract: a count that fell is shown, except for the three blocking rules', () => {
    const run = (rule: string) => guard('check-agent-contract.ts', tmp({ [`baselines/${rule}.tsv`]: 'src/gone.ts\t1\n' }, join(GUARDS, 'check-agent-contract.ts/good')));
    expectShown(run('stdio-inherit'));
    for (const rule of ['retry-on-mutating', 'verify-not-read-only', 'yes-rerun-string']) expectStops(run(rule));
  }, 60_000);

  test('test-env-opt-ins: a snapshot changed at file level is shown, a test that can never run stops', () => {
    const at = (tree: string) => join(GUARDS, 'check-test-env-opt-ins.ts', tree);
    expectShown(guard('check-test-env-opt-ins.ts', at('bad-snapshot-assign')));
    expectShown(guard('check-test-env-opt-ins.ts', at('bad-snapshot-leak')));
    expectStops(guard('check-test-env-opt-ins.ts', at('bad')));
    expectStops(guard('check-test-env-opt-ins.ts', tmp({}, at('bad'), at('bad-snapshot-assign'))));
  }, 60_000);

  test('install-ref: the right ref written out by hand is shown, a wrong one stops', () => {
    const run = (files: Record<string, string>) => {
      const root = tmp(files);
      spawnSync('git', ['init', '-q'], { cwd: root });
      return guard('check-install-ref.ts', root);
    };
    const pin = (ref: string) => `export const a = 'github:garrytan/gbrain#${ref}';\n`;
    const raw = (ref: string) => `export const b = 'https://raw.githubusercontent.com/garrytan/gbrain/${ref}/BOOTSTRAP_FOR_AGENTS.md';\n`;
    expectSplit(run, { 'src/a.ts': pin('stable') + raw('stable') }, { 'src/b.ts': pin('master') });
    for (const blocking of [{ 'src/b.ts': raw('master') }, { 'docs/x.md': pin('master') }, { 'scripts/setup.sh': 'gbrain_install_ref=master\n' }]) expectStops(run(blocking));
  }, 60_000);

  test('layering: an import cycle is shown, a model call in the write path stops', () => {
    expectSplit((files) => guard('check-layering.ts', tmp(files)),
      { 'src/core/engine-sql/a.ts': "import '../postgres-engine.ts';\n", 'src/core/schema-migrations/a.ts': "import '../migrate.ts';\n" },
      { 'src/core/persistence/a.ts': "import '../ai/gateway.ts';\n" });
  }, 60_000);

  test('skill-refs: a broken link or command is shown; a private path, an unasked paid command or an unused exception stops', () => {
    const donor = /const DONOR_PREFIXES = \[\s*'([^']+)'/.exec(readFileSync(join(REPO, 'scripts/check-skill-refs.mjs'), 'utf8'))![1]!;
    const run = (files: Record<string, string>, allow = '') => {
      const root = tmp({ 'skills/ok/SKILL.md': '# ok\n', 'allow.txt': allow, ...files });
      return runCheck(['bun', 'scripts/check-skill-refs.mjs', '--skills-dir', join(root, 'skills'), '--allowlist', join(root, 'allow.txt')]);
    };
    const broken = { 'skills/a/SKILL.md': '# a\n\nRead `skills/none/SKILL.md` and [x](./gone.md), then run `gbrain frobnicate-pages`.\n' };
    expectSplit(run, broken, { 'skills/b/SKILL.md': `# b\n\n${donor}x\n` });
    expectSplit(run, broken, { 'skills/b/SKILL.md': '# b\n\nRun `gbrain embed --stale --yes`.\n' });
    expectStops(run(broken, 'skills/ok/SKILL.md\n'));
  }, 120_000);

  test('skill-refs: a command list it could not load stops, beside a broken link', () => {
    const root = tmp({ 'skills/a/SKILL.md': '# a\n\n`skills/none/SKILL.md`\n', 'allow.txt': '' });
    expectStops(runCheck(['bun', join(REPO, 'scripts/check-skill-refs.mjs'), '--skills-dir', join(root, 'skills'), '--allowlist', join(root, 'allow.txt')], { cwd: root }));
  }, 60_000);

  test('bootstrap-templates: a phase name or the Codex line is shown; a token, a private name or a trust warning stops', () => {
    const runbook = (lines: string[]) => ({ 'BOOTSTRAP_FOR_AGENTS.md': lines.join('\n') + '\n', 'src/core/bootstrap/status.ts': "export const PHASES = ['wire'];\n" });
    const pins = ['Claude Code and opencode', 'NO trust prompt'];
    const codex = 'Do NOT offer an MCP scope choice';
    const run = (files: Record<string, string>) => guard('check-bootstrap-templates.sh', tmp({ 'templates/bootstrap/README.md': 'x\n', ...files }), 'GBRAIN_BOOTSTRAP_GUARD_ROOT');
    expect(run(runbook([...pins, codex, 'Phase: wire'])).status).toBe(0);
    expectShown(run(runbook([...pins, codex, 'Phase: gone'])));
    expectShown(run(runbook(pins)));
    for (const pin of pins) expectStops(run(runbook(pins.filter((p) => p !== pin))));
    const bank = { 'templates/bootstrap/questions.json': JSON.stringify({ questions: { MCP_SCOPE: { question: '(Claude Code and opencode) x', phase: 'interview' } } }) };
    expectStops(run({ ...runbook(pins), ...bank, 'templates/bootstrap/A.md.template': '{{NOT_A_TOKEN}}\n' }));
    expectStops(run({ ...runbook(pins), 'templates/bootstrap/B.md': `winter${'mute'}\n` }));
  }, 60_000);

  test('compile-autoload: a help module loaded another way is shown, a build that keeps bunfig loading stops', () => {
    const at = (tree: string) => join(GUARDS, 'check-compile-autoload.sh', tree);
    expectShown(guard('check-compile-autoload.sh', at('bad-help')));
    expectStops(guard('check-compile-autoload.sh', at('bad')));
    expectStops(guard('check-compile-autoload.sh', tmp({}, at('bad-help'), at('bad'))));
  });

  test('guard-self-test: over its time limit is shown only when every guard was proven', () => {
    const run = (guardBody: string) => {
      const root = tmp({
        'scripts/check-a.sh': `#!/usr/bin/env bash\n${guardBody}\n`, 'scripts/check-a.mjs': '', 'scripts/check-a.ts': '',
        'scripts/guards-manifest.tsv': 'check-a.sh\tscanner\tyes\tx\ncheck-a.mjs\trepostate\tno\tx\ncheck-a.ts\trepostate\tno\tx\n',
        'test/fixtures/guards/check-a.sh/bad/BAD': '', 'test/fixtures/guards/check-a.sh/good/OK': '',
      });
      const script = readFileSync(join(REPO, 'scripts/guard-self-test.sh'), 'utf8').replace(/^BUDGET_SECONDS=\d+$/m, 'BUDGET_SECONDS=-1');
      writeFileSync(join(root, 'scripts/guard-self-test.sh'), script);
      spawnSync('git', ['init', '-q'], { cwd: root });
      return runCheck(['bash', 'scripts/guard-self-test.sh'], { cwd: root });
    };
    expectShown(run('[ ! -e "$GBRAIN_GUARD_ROOT/BAD" ]'));
    expectStops(run('exit 0'));
  }, 60_000);

  test('rust-engine-status: an old page is shown; a missing one, unreadable inputs or a missing engine member stops', () => {
    const page = 'internal/docs/designs/rust-engine/status.md';
    const inputs = 'internal/docs/designs/rust-engine/status-inputs.json';
    const root = tmp({ [page]: 'old\n', [inputs]: readFileSync(join(REPO, inputs), 'utf8') });
    mkdirSync(join(root, 'scripts/lib'), { recursive: true });
    for (const f of ['scripts/build-rust-engine-status.ts', 'scripts/lib/check-shown.ts']) copyFileSync(join(REPO, f), join(root, f));
    for (const f of ['src', 'node_modules', 'package.json', 'tsconfig.json']) symlinkSync(join(REPO, f), join(root, f));
    const run = () => runCheck(['bun', 'scripts/build-rust-engine-status.ts', '--check'], { cwd: root });
    expectShown(run());
    rmSync(join(root, page));
    expectStops(run());
    writeFileSync(join(root, page), 'old\n');
    writeFileSync(join(root, inputs), '{}');
    expectStops(run());
    writeFileSync(join(root, inputs), readFileSync(join(REPO, inputs), 'utf8'));
    const script = readFileSync(join(REPO, 'scripts/build-rust-engine-status.ts'), 'utf8');
    writeFileSync(join(root, 'scripts/build-rust-engine-status.ts'), script.replace("new Set(['kind', 'capabilities'])", "new Set(['capabilities'])"));
    expectStops(run());
  }, 60_000);
});

describe('public-surface', () => {
  const MANIFEST = 'docs/contracts/public-surface.json';
  const surface = (commands: string[]) => JSON.stringify({ version: 1, 'cli-command': commands, 'cli-flag': [], 'mcp-tool': [], 'mcp-param': [], 'config-key': [], 'exit-code': {} });
  const run = (head: Record<string, string>, env: Record<string, string> = {}) => {
    const root = tmp({ [MANIFEST]: surface(['gbrain search', 'gbrain gone']), 'test/fixtures/goldens/cli/a.txt': 'one\n', 'README.md': 'x\n' });
    const git = (...args: string[]) => {
      const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: root, encoding: 'utf8' });
      if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
    };
    git('init', '-q', '-b', 'base');
    git('add', '-A');
    git('commit', '-qm', 'base');
    git('checkout', '-qb', 'head');
    for (const [rel, text] of Object.entries(head)) {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), text);
    }
    git('add', '-A');
    git('commit', '-qm', 'head');
    return runCheck(['bun', join(REPO, 'scripts/check-public-surface.ts')], { cwd: root, env: { GBRAIN_SURFACE_BASE_REF: 'base', GBRAIN_SURFACE_TODAY: '2026-12-01', ...env } });
  };
  const golden = { 'test/fixtures/goldens/cli/a.txt': 'two\n' };
  const row = (text: string) => ({ 'behavior-changes.d/x_1.md': text });

  test('a missing note is shown; a removed command stops, alone and beside it', () => {
    expectSplit(run, golden, { [MANIFEST]: surface(['gbrain search']) });
    expectShown(run(row('A row with no front matter.\n')));
  }, 60_000);

  test('a note that declares a break, or is mistyped so it could hide one, stops', () => {
    for (const front of ['kind: breaking', 'kind: braking', 'Kind: breaking', 'exception: security', 'deprecation: gone', 'kind: breaking\ndeprecation: gone']) {
      expectStops(run(row(`---\n${front}\n---\nText.\n`)));
    }
  }, 60_000);

  test('a base it cannot read stops', () => {
    expectStops(run(golden, { CI: 'true', GBRAIN_SURFACE_BASE_REF: 'no-such-ref' }));
  }, 60_000);
});
