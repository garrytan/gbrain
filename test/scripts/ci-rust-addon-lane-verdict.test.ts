/**
 * scripts/ci-rust-addon-lane-verdict.ts decides whether one lane of the rust-addon-required check passed.
 *
 * 1. Protects: a lane passes only on its own finished Bun run (exit 0, a complete JUnit report for that file, no
 *    failure, at least one test run) and, for a parity lane, only with proof that the Rust arm ran.
 * 2. Fails when: the verdict trusts a "N pass" line a nested Bun process printed, accepts a run that ended before its
 *    report, or passes a parity lane whose Rust arm was skipped or never opened.
 * 3. Existing coverage: none. The workflow's shell parsed the last "N pass" line of the log, and no test ran it.
 * 4. Seam: none. The workflow calls the same file.
 */
import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { laneVerdict, type LaneInput } from '../../scripts/ci-rust-addon-lane-verdict.ts';

const FILE = 'test/engine-parity/example.test.ts';

function junit(file: string, tests: number, failures: number, skipped: number, inner = ''): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="bun test" tests="${tests}" assertions="1" failures="${failures}" skipped="${skipped}" time="1">
  <testsuite name="${file}" file="${file}" tests="${tests}" failures="${failures}" skipped="${skipped}">
${inner}  </testsuite>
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
      [{ exitCode: 1 }, 'exit 1'],
    ];
    for (const [over, reason] of cases) expect(laneVerdict(lane(over))).toMatchObject({ ok: false, reason });
  });
});

describe('a parity lane must prove the Rust arm ran', () => {
  test('the harness line must be there, name this file and count a case', () => {
    expect(laneVerdict(lane({ log: 'no marker\n' })).reason).toBe(`expected one "[rust arm] ${FILE}:" line from the parity harness, found 0`);
    expect(laneVerdict(lane({ log: marker('test/engine-parity/other.test.ts', 2) })).ok).toBe(false);
    expect(laneVerdict(lane({ log: marker(FILE, 0) })).reason).toBe('the parity harness ran no case on the Rust arm');
    expect(laneVerdict(lane({ log: marker(FILE, 0, 1) })).ok).toBe(true);
  });

  test('a suite proof fails when the Rust-arm block was skipped and passes when it ran', () => {
    const block = (skipped: number) => `    <testsuite name="vectors and embeddings (rust)" file="${FILE}" tests="3" failures="0" skipped="${skipped}">\n    </testsuite>\n`;
    const proof = 'suite:vectors and embeddings (rust)';
    expect(laneVerdict(lane({ proof, log: '', junit: junit(FILE, 5, 0, 3, block(3)) })).reason).toBe('the Rust-arm block "vectors and embeddings (rust)" ran no test');
    expect(laneVerdict(lane({ proof, log: '', junit: junit(FILE, 5, 0, 0, block(0)) })).ok).toBe(true);
  });

  test('the block name matches after XML decoding', () => {
    const name = "the Rust members: master's reads";
    const inner = `    <testsuite name="the Rust members: master&apos;s reads" file="${FILE}" tests="1" failures="0" skipped="0"></testsuite>\n`;
    expect(laneVerdict(lane({ proof: `suite:${name}`, log: '', junit: junit(FILE, 1, 0, 0, inner) })).ok).toBe(true);
  });
});

test('the command exits 1 when the run left no report', () => {
  const script = join(import.meta.dir, '..', '..', 'scripts', 'ci-rust-addon-lane-verdict.ts');
  const r = Bun.spawnSync([process.execPath, script, FILE, '0', '/nonexistent/lane.xml', '/nonexistent/lane.log', 'none']);
  expect({ exit: r.exitCode, out: r.stdout.toString().trim() }).toEqual({ exit: 1, out: 'no JUnit report, so the run did not finish' });
});
