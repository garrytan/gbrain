import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { check, codeOnly, isAddonTest } from '../../scripts/trunk/addon-job-census.ts';

// The trunk push gate (scripts/trunk/trunk-push-gate.sh, step addon-job) compares the addon job of rust-engine.yml with the test
// tree through scripts/trunk/addon-job-census.ts. These cases pin that comparison: the rule that makes a test file an addon test,
// and each way the job and the tree can drift apart, on a small tree built here, and the real tree and job as they stand.
const root = join(import.meta.dir, '../..');
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function write(base: string, rel: string, text: string) {
  mkdirSync(dirname(join(base, rel)), { recursive: true });
  writeFileSync(join(base, rel), text);
}

// Fixture text is built from parts so that this file does not itself read an addon variable by the rule it tests.
const read = (name: string) => `process.${'env'}.${name}`;
const ADDON_TEST = `import { test } from 'bun:test';\ntest.skipIf(${read('GBRAIN_TEST_REQUIRE_RUST_ADDON')} !== '1')('needs the addon', () => {});\n`;

// A tree with an addon job whose pool step holds the given lanes (<name> <command>), a script, and one addon test file per name.
function tree(opts: { lanes?: Array<[string, string]>; files?: string[]; jobEnv?: string; gaps?: string } = {}) {
  const base = mkdtempSync(join(tmpdir(), 'addon-census-'));
  dirs.push(base);
  const lanes = opts.lanes ?? [['a', 'bun test test/a.test.ts'], ['b', 'bun test test/b.test.ts']];
  const step = [
    'pool="$RUNNER_TEMP/test-pool"; mkdir -p "$pool"; : > "$pool/order.txt"',
    ...lanes.flatMap(([name, cmd], i) => {
      const id = String(i + 1).padStart(3, '0');
      return [`printf '%s\\n' '${name}' > "$pool/${id}.name"; printf '%s\\n' '${cmd}' > "$pool/${id}.cmd"; echo ${id} >> "$pool/order.txt"`];
    }),
    'echo "pool part $POOL_PART: lanes"; echo "receipts=" >> "$GITHUB_OUTPUT"',
  ].map(l => `          ${l}`).join('\n');
  write(base, '.github/workflows/rust-engine.yml', [
    'name: Rust engine', 'jobs:', '  addon:', '    steps:', '      - id: pool', '        name: Engine tests against the built addon', '        env:',
    `          ${opts.jobEnv ?? 'GBRAIN_TEST_REQUIRE_RUST_ADDON'}: '1'`, '        run: |', step, '  other:', '    steps:', '      - run: echo hi', '',
  ].join('\n'));
  for (const f of opts.files ?? ['test/a.test.ts', 'test/b.test.ts']) write(base, f, ADDON_TEST);
  write(base, 'src/reads.ts', `export const on = [${read('GBRAIN_TEST_REQUIRE_RUST_ADDON')}, ${read('GBRAIN_TEST_PART')}];\n`);
  write(base, 'scripts/trunk/addon-test-gaps.tsv', opts.gaps ?? '');
  return base;
}
const run = (base: string, serial: string[] = []) => check({ root: base, serial, gaps: join(base, 'scripts/trunk/addon-test-gaps.tsv') }, join(base, '.census'));

describe('the rule that makes a test file an addon test', () => {
  test('a test/engine-parity file is one; so is a file whose code reads an addon variable or looks for the built addon', () => {
    expect(isAddonTest('test/engine-parity/search.test.ts', '')).toContain('engine-parity');
    expect(isAddonTest('test/x.test.ts', `if (${read('GBRAIN_TEST_RUST_ADDON_REQUIRED')} === '1') {}`)).toBe('reads GBRAIN_TEST_RUST_ADDON_REQUIRED');
    expect(isAddonTest('test/x.test.ts', `const arm = ${read('GBRAIN_TEST_RUST_ARM')} === '1';`)).toBe('reads GBRAIN_TEST_RUST_ARM');
    expect(isAddonTest('test/x.test.ts', `const ok = existsSync(rustArm${"AddonPath"}());`)).toContain('HAVE_ADDON');
  });

  test('a comment or a string that only names a variable does not make a file one', () => {
    const text = `// GBRAIN_TEST_RUST_ADDON_REQUIRED=1 makes a missing addon an error\n * ${read('GBRAIN_TEST_RUST_ARM')}\nconst s = 'GBRAIN_TEST_REQUIRE_RUST_ADDON';\n`;
    expect(isAddonTest('test/x.test.ts', text)).toBeNull();
    expect(codeOnly(`a(); // ${read('GBRAIN_TEST_RUST_ARM')}\n  * b\nc()`)).not.toContain('GBRAIN_TEST_RUST_ARM');
  });

  test('a workflow-text test that names the addon directory in a shell command is not one; the addon file path is', () => {
    expect(isAddonTest('test/x.test.ts', `const i = wf.indexOf('rm -rf ${'rust/tar' + 'get/addon'}');`)).toBeNull();
    const addonDir = 'rust/tar' + 'get/addon'; // split so this file does not name the addon path itself
    expect(isAddonTest('test/x.test.ts', `const p = '${addonDir}/x.node';`)).toContain('HAVE_ADDON');
  });
});

describe('the addon job against the test tree', () => {
  test('agrees when every addon test sits in a lane, every lane file exists and every variable is read', () => {
    expect(run(tree())).toEqual([]);
  });

  test('a lane removed from the job leaves its addon test file in no lane: red', () => {
    const bad = run(tree({ lanes: [['a', 'bun test test/a.test.ts']] }));
    expect(bad).toHaveLength(1);
    expect(bad[0]).toContain('addon test test/b.test.ts');
    expect(bad[0]).toContain('sits in no pool lane');
  });

  test('a new addon test file that no lane runs is red; the gate serial step and a known-gap row excuse a file, and only that file', () => {
    const files = ['test/a.test.ts', 'test/b.test.ts', 'test/new.test.ts'];
    expect(run(tree({ files }))[0]).toContain('addon test test/new.test.ts');
    expect(run(tree({ files }), ['test/new.test.ts'])).toEqual([]);
    const gaps = 'test/new.test.ts\tNo job runs it with the addon yet.\n';
    expect(run(tree({ files, gaps }))).toEqual([]);
    expect(run(tree({ files: [...files, 'test/newer.test.ts'], gaps }))[0]).toContain('addon test test/newer.test.ts');
  });

  test('a lane that names a missing file is red, and a file in two lanes is red unless they are the parts of one file', () => {
    expect(run(tree({ lanes: [['a', 'bun test test/a.test.ts'], ['b', 'bun test test/b.test.ts test/gone.test.ts']] }))).toEqual([
      expect.stringContaining('pool lane b names test/gone.test.ts, which does not exist'),
    ]);
    expect(run(tree({ lanes: [['a', 'bun test test/a.test.ts test/b.test.ts'], ['b', 'bun test test/b.test.ts']] }))[0]).toContain('test/b.test.ts sits in 2 pool lanes');
    const parts = [1, 2, 3].map(k => [`b-${k}of3`, `env GBRAIN_TEST_PART=${k}/3 bun test test/b.test.ts`] as [string, string]);
    expect(run(tree({ lanes: [['a', 'bun test test/a.test.ts'], ...parts] }))).toEqual([]);
    expect(run(tree({ lanes: [['a', 'bun test test/a.test.ts'], ...parts.slice(0, 2)] }))[0]).toContain('test/b.test.ts sits in 2 pool lanes');
  });

  test('file identity includes Rust mode, but a repeated mode still fails', () => {
    const modes = (second: string) => { const base = tree({ files: ['test/a.test.ts'], lanes: [
      ['ordinary', 'env GBRAIN_TEST_RUST_ARM=1 bun test test/a.test.ts'],
      ['other', `env GBRAIN_TEST_RUST_ARM=1 ${second} bun test test/a.test.ts`],
    ] });
      write(base, 'src/modes.ts', `export const modes = [${read('GBRAIN_TEST_RUST_ARM')}, ${read('GBRAIN_TEST_RUST_MU_ARM')}];`);
      return base;
    };
    expect(run(modes('GBRAIN_TEST_RUST_MU_ARM=env'))).toEqual([]);
    expect(run(modes(''))[0]).toContain('sits in 2 pool lanes');
    expect(run(modes('GBRAIN_TEST_RUST_MU_ARM=0'))[0]).toContain('sits in 2 pool lanes');
  });

  test('a GBRAIN_ variable that no source file reads (a misspelling) is red', () => {
    const bad = run(tree({ jobEnv: 'GBRAIN_TEST_REQUIRE_RUST_ADON' }));
    expect(bad).toEqual([expect.stringContaining('addon job sets GBRAIN_TEST_REQUIRE_RUST_ADON, which no file under src/, test/ or scripts/ reads')]);
  });

  test('a known-gap row for a file that now has a lane, or is gone, is red', () => {
    expect(run(tree({ gaps: 'test/a.test.ts\tNo job runs it with the addon yet.\n' }))[0]).toContain('it now runs (pool lane a)');
    expect(run(tree({ gaps: 'test/gone.test.ts\tNo job runs it with the addon yet.\n' }))[0]).toContain('the file no longer exists');
  });
});

describe('the real addon job against the real test tree', () => {
  test('agrees: every addon test file is in a pool lane or on a documented exclusion, and the gate runs what the job names', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'addon-census-real-'));
    dirs.push(scratch);
    const serial = ['test/rust-export.serial.test.ts', 'test/rust-jsonb-key-order.serial.test.ts', 'test/rust-vector-search-cli.serial.test.ts'];
    expect(check({ root, serial, gate: join(root, 'scripts/trunk/trunk-push-gate.sh') }, join(scratch, 'out'))).toEqual([]);
  });
});
