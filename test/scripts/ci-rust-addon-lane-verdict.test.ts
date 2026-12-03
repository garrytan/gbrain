/**
 * scripts/ci-rust-addon-lane-verdict.ts decides whether one lane of the rust-addon-required check passed.
 *
 * 1. Protects: a lane passes only on its own finished Bun run (exit 0, a complete JUnit report for that file whose
 *    counts match its testcases, every testcase inside that file, no failure, at least one test run), an addon lane
 *    only with no skipped test and its full test count or every run of its named addon tests, and a parity lane only
 *    with proof that the Rust arm ran.
 * 2. Fails when: the verdict trusts a "N pass" line a nested Bun process printed, accepts a run that ended before its
 *    report, trusts a JUnit counter with no testcase behind it, takes a testcase outside the file, passes an addon lane
 *    with a skipped test, fewer tests than the file holds or one skipped run of a named test, or passes a parity lane
 *    whose Rust arm was skipped or never opened.
 * 3. Existing coverage: none. The workflow's shell parsed the last "N pass" line of the log, and no test ran it.
 * 4. Seam: none. The workflow calls the same file.
 */
import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { laneVerdict, type LaneInput } from '../../scripts/ci-rust-addon-lane-verdict.ts';

const FILE = 'test/engine-parity/example.test.ts';

const cases = (n: number, skipped = 0, failed = 0, at = 'case') =>
  Array.from({ length: n }, (_, i) =>
    i < skipped ? `    <testcase name="${at} ${i}">\n      <skipped />\n    </testcase>\n`
    : i < skipped + failed ? `    <testcase name="${at} ${i}">\n      <failure type="AssertionError" />\n    </testcase>\n`
    : `    <testcase name="${at} ${i}" />\n`).join('');

/** A Bun-shaped report for one file; `inner` is extra nested suites, counted into the totals. */
function junit(file: string, tests: number, failures: number, skipped: number, inner = '', innerCounts = [0, 0, 0]): string {
  const [it, is, ifl] = innerCounts;
  const t = tests + it, s = skipped + is, f = failures + ifl;
  return `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="bun test" tests="${t}" assertions="1" failures="${f}" skipped="${s}" time="1">
  <testsuite name="${file}" file="${file}" tests="${t}" failures="${f}" skipped="${s}">
${cases(tests, skipped, failures)}${inner}  </testsuite>
</testsuites>
`;
}

const NESTED = '\nchild.test.ts:\n(pass) a\n\n 3 pass\n 0 fail\nRan 3 tests across 1 file. [2.00ms]\n';
const marker = (file: string, compared: number, refused = 0, diverged = 0) =>
  `[rust arm] ${file}: ${compared} equal to PGLite, ${refused} stopped on a typed refusal, ${diverged} expected divergences\n`;

const lane = (over: Partial<LaneInput>): LaneInput =>
  ({ file: FILE, exitCode: 0, junit: junit(FILE, 2, 0, 0), log: marker(FILE, 2), proof: 'harness', ...over });

describe('a lane passes only on its own finished run', () => {
  test('a finished parity run with the harness line passes', () => {
    expect(laneVerdict(lane({}))).toEqual({ ok: true, ran: 2, reason: '2 passed' });
  });

  test('a nested process summary does not count when the run left no report', () => {
    const v = laneVerdict(lane({ junit: null, log: NESTED, proof: 'none' }));
    expect({ ok: v.ok, reason: v.reason }).toEqual({ ok: false, reason: 'no JUnit report, so the run did not finish' });
  });

  test('a truncated report, a report for another file, a failure, no test run or a non-zero exit fails', () => {
    const cases: Array<[Partial<LaneInput>, string]> = [
      [{ junit: junit(FILE, 2, 0, 0).replace('</testsuites>', '') }, 'the JUnit report is incomplete'],
      [{ junit: junit('child.test.ts', 3, 0, 0) }, `the JUnit report covers child.test.ts, not ${FILE}`],
      [{ junit: junit(FILE, 2, 1, 0) }, '1 failed'],
      [{ junit: junit(FILE, 2, 0, 2) }, 'no test ran'],
      [{ junit: junit(FILE, 2, 0, 0).replace(/ {4}<testcase[^\n]*\n/g, '') }, 'the JUnit counts of "bun test" do not match its testcases (tests 2, skipped 0, failures 0; testcases 0, skipped 0, failed 0)'],
      [{ exitCode: 1 }, 'exit 1'],
    ];
    for (const [over, reason] of cases) expect(laneVerdict(lane(over))).toMatchObject({ ok: false, reason });
  });
});

describe('a parity lane must prove the Rust arm ran', () => {
  test('the harness line must be there, name this file and count a case', () => {
    expect(laneVerdict(lane({ log: 'no marker\n' })).reason).toBe(`expected one "[rust arm] ${FILE}:" line from the parity harness, found 0`);
    expect(laneVerdict(lane({ log: marker('test/engine-parity/other.test.ts', 2) })).ok).toBe(false);
    expect(laneVerdict(lane({ log: marker(FILE.replace('.test.', 'xtestx'), 2) })).ok).toBe(false);
    expect(laneVerdict(lane({ log: marker(FILE, 0) })).reason).toBe('the parity harness ran no case on the Rust arm');
    expect(laneVerdict(lane({ log: marker(FILE, 0, 1) })).ok).toBe(true);
  });

  test('a suite proof fails when the Rust-arm block was skipped and passes when it ran', () => {
    const block = (skipped: number) =>
      `    <testsuite name="vectors and embeddings (rust)" file="${FILE}" tests="3" failures="0" skipped="${skipped}">\n${cases(3, skipped)}    </testsuite>\n`;
    const proof = 'suite:vectors and embeddings (rust)';
    expect(laneVerdict(lane({ proof, log: '', junit: junit(FILE, 2, 0, 0, block(3), [3, 3, 0]) })).reason).toBe('the Rust-arm block "vectors and embeddings (rust)" ran no test');
    expect(laneVerdict(lane({ proof, log: '', junit: junit(FILE, 2, 0, 0, block(0), [3, 0, 0]) })).ok).toBe(true);
  });

  test('a suite proof does not trust a block counter that has no testcases behind it', () => {
    const empty = `    <testsuite name="rust" file="${FILE}" tests="3" failures="0" skipped="0">\n    </testsuite>\n`;
    expect(laneVerdict(lane({ proof: 'suite:rust', log: '', junit: junit(FILE, 2, 0, 0, empty) })).ok).toBe(false);
  });

  test('an addon lane fails when a test was skipped or fewer tests ran than the file holds', () => {
    expect(laneVerdict(lane({ proof: 'all:4', log: '', junit: junit(FILE, 4, 0, 3) })).reason).toBe('3 test(s) were skipped, so not every addon test ran');
    expect(laneVerdict(lane({ proof: 'all:14', log: '', junit: junit(FILE, 2, 0, 0) })).reason).toBe("2 test(s) ran, fewer than the 14 this file's addon tests need");
    expect(laneVerdict(lane({ proof: 'all:4', log: '', junit: junit(FILE, 5, 0, 0) })).ok).toBe(true);
  });

  test('a test proof needs every run of each named addon test, in each block it names', () => {
    const two = (skipFirst: boolean) => junit(FILE, 1, 0, 0, `    <testsuite name="pool 1" file="${FILE}" tests="1" failures="0" skipped="${skipFirst ? 1 : 0}">
      <testcase name="addon">${skipFirst ? '<skipped />' : ''}</testcase>
    </testsuite>
    <testsuite name="pool 4" file="${FILE}" tests="1" failures="0" skipped="0">
      <testcase name="addon" />
    </testsuite>
`, [2, skipFirst ? 1 : 0, 0]);
    expect(laneVerdict(lane({ proof: 'test:2:addon', log: '', junit: two(true) })).reason).toBe('1 run(s) of the addon test "addon" were skipped');
    expect(laneVerdict(lane({ proof: 'test:3:addon', log: '', junit: two(false) })).reason).toBe('the addon test "addon" ran 2 time(s), fewer than 3');
    expect(laneVerdict(lane({ proof: 'test:2:addon', log: '', junit: two(false) })).ok).toBe(true);
    const perPool = 'test:1:pool 1 > addon && test:1:pool 4 > addon';
    expect(laneVerdict(lane({ proof: perPool, log: '', junit: two(false) })).ok).toBe(true);
    expect(laneVerdict(lane({ proof: perPool, log: '', junit: two(false).replace('pool 4', 'pool 1') })).reason)
      .toBe('the addon test "pool 4 > addon" ran 0 time(s), fewer than 1');
    const both = 'test:1:case 1 && test:1:case 0';
    expect(laneVerdict(lane({ proof: both, log: '', junit: junit(FILE, 2, 0, 1) })).reason).toBe('1 run(s) of the addon test "case 0" were skipped');
    expect(laneVerdict(lane({ proof: both, log: '', junit: junit(FILE, 2, 0, 0) })).ok).toBe(true);
  });

  test('a testcase outside the file suite cannot satisfy a proof', () => {
    const before = '<testcase name="the addon test" />\n' + junit(FILE, 1, 0, 0);
    expect(laneVerdict(lane({ proof: 'test:1:the addon test', log: '', junit: before })).reason).toBe('the JUnit report has a testcase outside a testsuite');
  });

  test('the block name matches after XML decoding', () => {
    const name = "the Rust members: master's reads";
    const inner = `    <testsuite name="the Rust members: master&apos;s reads" file="${FILE}" tests="1" failures="0" skipped="0">\n${cases(1)}    </testsuite>\n`;
    expect(laneVerdict(lane({ proof: `suite:${name}`, log: '', junit: junit(FILE, 0, 0, 0, inner, [1, 0, 0]) })).ok).toBe(true);
  });
});

test('the command exits 1 when the run left no report', () => {
  const script = join(import.meta.dir, '..', '..', 'scripts', 'ci-rust-addon-lane-verdict.ts');
  const r = Bun.spawnSync([process.execPath, script, FILE, '0', '/nonexistent/lane.xml', '/nonexistent/lane.log', 'none']);
  expect({ exit: r.exitCode, out: r.stdout.toString().trim() }).toEqual({ exit: 1, out: 'no JUnit report, so the run did not finish' });
});
