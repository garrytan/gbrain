import { describe, expect, test } from 'bun:test';
import { Glob } from 'bun';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { load } from 'js-yaml';
import ts from 'typescript';
import { activeBackupProof, activeCommands, activeTestFiles } from '../helpers/rust-workflow-inputs.ts';

// rust-engine.yml is the only workflow with the built addon for most of the files its jobs name, and without the
// addon those files skip and Bun exits 0. A file that its path filter does not match, or that the schedule does not
// run, can break on master with no red run anywhere.
type Step = { id?: string; name?: string; run?: string; if?: string | boolean; uses?: string; with?: Record<string, unknown>; env?: Record<string, string> };
type Job = { if?: string | boolean; needs?: string | string[]; env?: Record<string, string>; steps?: Step[] };
const root = join(import.meta.dir, '../..');
const workflow = load(readFileSync(join(root, '.github/workflows/rust-engine.yml'), 'utf8')) as {
  on: { pull_request: { paths: string[] }; push: { paths: string[] }; schedule?: unknown[] }; jobs: Record<string, Job>;
};

// GitHub's filter glob: `*` stays inside one path segment, `**` crosses segments, and `**/` also matches no directory.
function globRegExp(glob: string): RegExp {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (glob.startsWith('**/', i)) { out += '(?:.*/)?'; i += 2; }
    else if (glob.startsWith('**', i)) { out += '.*'; i += 1; }
    else if (c === '*') out += '[^/]*';
    else if (c === '?') out += '[^/]';
    else out += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${out}$`);
}
const matches = (paths: string[], file: string) => paths.reduce((included, p) => globRegExp(p.startsWith('!') ? p.slice(1) : p).test(file) ? !p.startsWith('!') : included, false);

// Every test file a job's steps name, by job.
function namedTestFiles(jobs = workflow.jobs): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const [name, job] of Object.entries(jobs)) {
    const files = new Set<string>();
    for (const file of activeTestFiles({ [name]: job })) files.add(file);
    if (files.size) out.set(name, [...files].sort());
  }
  return out;
}

function scopeOutputs(event: string): Record<string, string> {
  const dir = mkdtempSync(join(tmpdir(), 'rust-scope-'));
  try {
    const output = join(dir, 'output');
    const result = spawnSync('bash', ['-c', workflow.jobs.scope!.steps!.find(s => s.id === 'scope')!.run!], { encoding: 'utf8', env: { ...process.env, EVENT: event, GITHUB_OUTPUT: output } });
    expect(result.status).toBe(0);
    return Object.fromEntries(readFileSync(output, 'utf8').trim().split('\n').map(line => { const i = line.indexOf('='); return [line.slice(0, i), line.slice(i + 1)]; }));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
// Parse syntax, not text: generated test source inside strings is not a live addon gate.
// Shared kits export HAVE_ADDON; honor renamed imports as well as locally declared gates.
function addonGated(file: string, text: string): boolean {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const gates = new Set(['HAVE_ADDON', 'haveAddon', 'hasAddon', 'rustArmRequested']);
  for (const node of source.statements) {
    if (!ts.isImportDeclaration(node)) continue;
    const bindings = node.importClause?.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) for (const item of bindings.elements) {
      if (gates.has(item.propertyName?.text ?? item.name.text)) gates.add(item.name.text);
    }
  }
  const containsGate = (node: ts.Node): boolean => {
    if (ts.isIdentifier(node) && gates.has(node.text)) return true;
    return ts.forEachChild(node, containsGate) ?? false;
  };
  let gated = false;
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)
      && gates.has(node.expression.text) && node.expression.text === 'rustArmRequested') gated = true;
    if (ts.isConditionalExpression(node) && containsGate(node.condition)) gated = true;
    if (ts.isIfStatement(node) && containsGate(node.expression)) gated = true;
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
      && ['skipIf', 'runIf'].includes(node.expression.name.text) && node.arguments.some(containsGate)) gated = true;
    ts.forEachChild(node, visit);
  };
  visit(source);
  return gated;
}

function registeredTests(file: string): number {
  const source = ts.createSourceFile(file, readFileSync(join(root, file), 'utf8'), ts.ScriptTarget.Latest, true);
  let count = 0;
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      let expression: ts.Expression = node.expression;
      while (ts.isParenthesizedExpression(expression)) expression = expression.expression;
      const isTest = (value: ts.Expression): boolean => ts.isIdentifier(value) && ['test', 'it'].includes(value.text)
        || ts.isPropertyAccessExpression(value) && ts.isIdentifier(value.expression) && ['test', 'it'].includes(value.expression.text);
      if (isTest(expression) || ts.isConditionalExpression(expression) && isTest(expression.whenTrue) && isTest(expression.whenFalse)) count++;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return count;
}

describe('rust-engine.yml runs every test file it owns', () => {
  const named = namedTestFiles();

  test('ordered path exclusions are honored', () => {
    expect(matches(['rust/**', '!rust/smoke/**'], 'rust/smoke/run.ts')).toBe(false);
    expect(matches(['rust/**', '!rust/smoke/**', 'rust/smoke/run.ts'], 'rust/smoke/run.ts')).toBe(true);
  });
  test('every addon-gated test belongs to an addon workflow', () => {
    const required = load(readFileSync(join(root, '.github/workflows/rust-addon-required.yml'), 'utf8')) as { jobs: Record<string, Job> };
    const owned = new Set([...named.values(), ...namedTestFiles(required.jobs).values()].flat());
    const missing = [...new Glob('test/**/*.test.ts').scanSync({ cwd: root })].filter(file => {
      const gated = addonGated(file, readFileSync(join(root, file), 'utf8'));
      return gated && !owned.has(file);
    });
    expect(missing).toEqual([]);
  });
  test('ownership detection includes Rust arms and shared kits, not generated test strings', () => {
    for (const text of [
      "describe.skipIf(!rustArmRequested())('rust', () => {});",
      "const arms = rustArmRequested() ? ['rust'] : [];",
      "import { HAVE_ADDON as built } from './helpers/shared-kit'; const withAddon = test.skipIf(!built);",
      "import { HAVE_ADDON } from './helpers/shared-kit'; (HAVE_ADDON ? describe : describe.skip)('rust', () => {});",
    ]) expect(addonGated('example.test.ts', text)).toBe(true);
    expect(addonGated('generated.test.ts', 'const text = "describe.skipIf(!HAVE_ADDON)(...)";')).toBe(false);
    expect(addonGated('plain.test.ts', "describe.skipIf(!process.env.DATABASE_URL)('pg', () => {});")).toBe(false);
  });

  test('the backup round-trip proof equals its registered test count', () => {
    const file = 'test/backup-rust-roundtrip.test.ts';
    const required = readFileSync(join(root, '.github/workflows/rust-addon-required.yml'), 'utf8');
    const proof = activeBackupProof((load(required) as { jobs: Record<string, Job> }).jobs);
    const count = registeredTests(file);
    expect(count).toBe(25);
    expect(proof).toBe(count);
    // A previous all:5 passed even when twenty registered cases did not run.
    for (const floor of [5, count - 1]) expect(floor === count).toBe(false);
  });

  test('event-parity guidance documents the expanded inputs and unchanged macOS push fallback', () => {
    const docs = readFileSync(join(root, 'docs/ci-event-parity.md'), 'utf8');
    const row = docs.split('\n').find(line => line.startsWith('| `rust-engine.yml` |')) ?? '';
    for (const term of ['bunfig.toml', 'postgres-unit-arms.txt', 'package.json', 'macOS', 'push']) expect(row).toContain(term);
    expect(row).not.toContain('omits');
  });

  test('the jobs name test files, and each one exists', () => {
    expect([...named.keys()]).toEqual(expect.arrayContaining(['addon', 'shadow-follow', 'shadow-follow-pg']));
    for (const files of named.values()) for (const file of files) expect({ file, exists: existsSync(join(root, file)) }).toEqual({ file, exists: true });
  });

  test('a pull request that changes any of those files starts the workflow', () => {
    const missed = [...named.values()].flat().filter(file => !matches(workflow.on.pull_request.paths, file));
    expect(missed).toEqual([]);
  });

  test('a push to master that changes a source those lanes run through starts the workflow', () => {
    for (const file of ['src/cli.ts', 'src/commands/search.ts', 'src/core/backup/rust-snapshot.ts', 'scripts/run-with-receipt.sh']) {
      expect({ file, pull_request: matches(workflow.on.pull_request.paths, file), push: matches(workflow.on.push.paths, file) })
        .toEqual({ file, pull_request: true, push: true });
    }
  });

  test('master pushes keep the existing macOS fallback', () => {
    expect(JSON.parse(scopeOutputs('push').targets!).map((cell: { target: string }) => cell.target))
      .toEqual(['linux-x64-glibc', 'darwin-arm64']);
  });
});


describe('active ownership review regressions', () => {
  test('B2 commented and inactive backup lanes do not own the file', () => {
    const file = 'test/backup-rust-roundtrip.test.ts';
    const lane = 'lane backup-rust-roundtrip all:25 '+file+' "$t"';
    // Positive control: the same lane in an addon job owns the file, so each negative below fails for its own reason.
    const defined = 'lane() { printf x > "$pool/$id.cmd"; echo "$id" >> "$pool/order.txt"; }\n';
    expect([...namedTestFiles({ tests: addonJob(defined + lane) }).values()].flat()).toContain(file);
    expect(activeBackupProof({ tests: addonJob(defined + lane) })).toBe(25);
    for (const run of ['# '+lane, 'if false; then\n'+lane+'\nfi', 'false && '+lane,
      'disabled() { '+lane+'; }', "cat <<'OFF'\n"+lane+'\nOFF', 'exit 0\n'+lane, 'lane() { :; }\n'+lane, "t='false'\n"+lane]) {
      const jobs = { tests: addonJob(run) };
      expect([...namedTestFiles(jobs).values()].flat()).not.toContain(file);
      expect(activeBackupProof(jobs)).toBeUndefined();
    }
    const required = readFileSync(join(root, '.github/workflows/rust-addon-required.yml'), 'utf8');
    const commented = required.replace(/^([ \t]*)(lane backup-rust-roundtrip .*)$/m, '$1# $2');
    const disabledJobs = (load(commented) as { jobs: Record<string, Job> }).jobs;
    expect(activeTestFiles(disabledJobs)).not.toContain(file);
    expect(activeBackupProof(disabledJobs)).toBeUndefined();
    expect([...namedTestFiles({ tests: { ...addonJob(lane), if: '${{ false && success() }}' } }).values()].flat()).not.toContain(file);
    expect([...namedTestFiles({ tests: { ...addonJob(lane), if: 'false' } }).values()].flat()).not.toContain(file);
    const stepOff = addonJob(lane); stepOff.steps![1]!.if = '${{ false }}';
    expect([...namedTestFiles({ tests: stepOff }).values()].flat()).not.toContain(file);
  });
});

// Round-2 review regressions. A synthetic job owns tests only when it supplies and requires the addon, as the real
// addon jobs do, so each shell-level negative below is checked inside a job that could otherwise own the file.
function addonJob(run: string): Job {
  return { steps: [
    { uses: 'actions/cache/restore@v4', with: { path: 'rust/target/addon/gbrain_engine.linux-x64-glibc.node' } },
    { env: { GBRAIN_TEST_RUST_ADDON_REQUIRED: '1' }, run },
  ] };
}
const parityOnDisk = () => [...new Glob('test/engine-parity/*.test.ts').scanSync({ cwd: root })].map(file => file.replaceAll('\\', '/')).sort();

describe('round 2 ownership review regressions', () => {
  test('each workflow discovers every on-disk parity file through its own redirected discovery loop', () => {
    const onDisk = parityOnDisk();
    expect(onDisk.length).toBeGreaterThan(0);
    for (const file of ['rust-engine.yml', 'rust-addon-required.yml']) {
      const jobs = (load(readFileSync(join(root, '.github/workflows', file), 'utf8')) as { jobs: Record<string, Job> }).jobs;
      const found = activeTestFiles(jobs).filter(path => path.startsWith('test/engine-parity/'));
      expect({ file, count: found.length, missing: onDisk.filter(path => !found.includes(path)) }).toEqual({ file, count: onDisk.length, missing: [] });
    }
  });

  test('a discovery loop confers ownership only with an active, unconditional lane call fed by the listing', () => {
    const lane = 'lane() { lanes=$((lanes + 1)); id=x; printf x > "$pool/$id.cmd"; echo "$id" >> "$pool/order.txt"; }\n';
    const loop = (body: string, input = '< <(ls -S test/engine-parity/*.test.ts)') => `${lane}while IFS= read -r file; do\n  ${body}\ndone ${input}\n`;
    const owned = (run: string) => activeTestFiles({ tests: addonJob(run) }).filter(path => path.startsWith('test/engine-parity/'));
    expect(owned(loop('lane "p" "env GBRAIN_TEST_RUST_ARM=1 bun test $(printf \'%q\' "$file")"'))).toEqual(parityOnDisk());
    for (const run of [
      loop('[ -n "$skip" ] && lane "p" "bun test $file"'),
      loop('if false; then lane "p" "bun test $file"; fi'),
      loop('echo "$file"'),
      loop('lane "p" "bun test $file"', '< /dev/null # ls -S test/engine-parity/*.test.ts'),
      loop('lane "p" "bun test $file"').replace(lane, 'lane() { :; }\n'),
      'if false; then\n' + loop('lane "p" "bun test $file"') + 'fi\n',
    ]) expect({ run, owned: owned(run) }).toEqual({ run, owned: [] });
  });

  test('a job that neither supplies nor requires the addon cannot own an addon test', () => {
    const file = 'test/rust-engine-store.test.ts';
    expect(activeTestFiles(workflow.jobs)).toContain(file);
    const moved = structuredClone(workflow.jobs) as Record<string, Job>;
    for (const step of moved.addon!.steps!) if (step.run) step.run = step.run.replace(`$t ${file} `, '$t ');
    expect(activeTestFiles(moved)).not.toContain(file);
    for (const extra of [{ run: `bun test ${file}` }, { env: { GBRAIN_TEST_RUST_ADDON_REQUIRED: '1' }, run: `bun test ${file}` }]) {
      const jobs = structuredClone(moved) as Record<string, Job>;
      jobs['without-rust']!.steps!.push(extra as Step);
      expect(activeTestFiles(jobs)).not.toContain(file);
    }
    // A job that supplies the addon still needs the test step to require it.
    const unrequired = structuredClone(moved) as Record<string, Job>;
    unrequired.addon!.steps!.push({ run: `bun test ${file}` });
    expect(activeTestFiles(unrequired)).not.toContain(file);
    expect(activeTestFiles({ tests: addonJob(`bun test ${file}`) })).toContain(file);
  });

  test('a test step with a case statement parses and credits only its unconditional command', () => {
    const run = 'case "$RUNNER_OS" in\n  Linux) bun test test/rust-engine-shell.test.ts ;;\n  *) echo other ;;\nesac\nbun test test/rust-engine-store.test.ts\n';
    expect(activeCommands(run)).toEqual(['bun test test/rust-engine-store.test.ts']);
  });
});
