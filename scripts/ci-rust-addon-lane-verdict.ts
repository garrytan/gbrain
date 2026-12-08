#!/usr/bin/env bun
/**
 * Decides whether one lane of the rust-addon-required check passed (.github/workflows/rust-addon-required.yml).
 *
 * A lane is one `bun test` process on one file, run with `--reporter=junit --reporter-outfile=<lane>.xml`. It passes
 * only when all of these hold:
 *  - the process exited 0;
 *  - the JUnit report exists and is complete. Bun writes it once, when the run it was given finishes. A nested Bun
 *    process started by a test does not write it, and a run that ends early (process.exit, a crash, a timeout) leaves
 *    none, so a summary line printed by a nested process can never count;
 *  - every count in the report (tests, skipped, failures, on the root and on each suite) matches the <testcase>
 *    elements under it, so a counter with no test result behind it cannot pass;
 *  - every testcase sits inside the report's one file, which is the lane's file, with no failed testcase and at least
 *    one testcase that ran;
 *  - every clause of the Rust proof the lane names holds (clauses are joined by " && "):
 *      none             no proof (only the parity suite's coverage.test.ts, which opens no engine);
 *      all:<n>          no test in the file was skipped and at least <n> ran, so every addon test ran and a test list
 *                       that a loop builds cannot shrink unseen (most addon lanes; <n> is the file's test count);
 *      test:<n>:<name>  at least <n> tests named <name>, which need the addon, ran and none of them was skipped (an addon
 *                       lane whose file skips other tests by design, or an addon test the file's count alone cannot
 *                       vouch for). <name> may start with describe-block names, `<block> > ... > <test>`; the test
 *                       then counts only inside those blocks, in that order (one engine or pool per clause);
 *      harness          the parity harness's own line for this file, `[rust arm] <file>: A equal to PGLite, B stopped on
 *                       a typed refusal, C expected divergences`, with A + B + C > 0. Only a Rust arm prints it;
 *      suite:<name>     a describe block <name>, which runs only on the Rust arm, ran at least one testcase.
 *
 * Usage: bun scripts/ci-rust-addon-lane-verdict.ts <file> <exit code> <junit path> <log path> <proof>
 * Prints one line; exits 0 when the lane passed and 1 when it did not.
 */
import { existsSync, readFileSync } from 'node:fs';

export interface LaneInput {
  file: string;
  exitCode: number;
  /** The JUnit report's text, or null when the run left none. */
  junit: string | null;
  log: string;
  proof: string;
}

export interface LaneVerdict { ok: boolean; ran: number; reason: string }

/** Results counted from the <testcase> elements under one node. */
interface Cases { cases: number; skipped: number; failed: number }
interface Suite { attrs: Record<string, string>; depth: number; counted: Cases }
/** A testcase with the names of the describe blocks around it, outermost first (the file's own suite left out). */
interface Testcase { name: string; blocks: string[]; skipped: boolean; failed: boolean }

const ENTITIES: Record<string, string> = { quot: '"', apos: "'", lt: '<', gt: '>', amp: '&' };

function decode(text: string): string {
  return text.replace(/&(quot|apos|lt|gt|amp|#\d+|#x[0-9a-f]+);/gi, (_, e: string) =>
    e[0] !== '#' ? ENTITIES[e.toLowerCase()] : String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1))));
}

function attributes(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of tag.matchAll(/([\w:-]+)="([^"]*)"/g)) out[m[1]] = decode(m[2]);
  return out;
}

const count = (attrs: Record<string, string>, key: string) => Number(attrs[key] ?? 'NaN');
const ran = (c: Cases) => c.cases - c.skipped;

/**
 * The root <testsuites> and every <testsuite> with its nesting depth (1 = a file), each with the results counted from
 * the <testcase> elements under it. Returns a reason string when the report is incomplete, or when a node's tests,
 * skipped or failures attribute does not match the testcases under it (a counter with no results behind it).
 */
function parseJunit(xml: string): { root: Suite; suites: Suite[]; testcases: Testcase[] } | string {
  const body = xml.replace(/<!\[CDATA\[[\s\S]*?\]\]>|<!--[\s\S]*?-->/g, '');
  if (!/<\/testsuites>\s*$/.test(body)) return 'the JUnit report is incomplete';
  let root: Suite | null = null;
  const suites: Suite[] = [];
  const testcases: Testcase[] = [];
  const open: Array<{ tag: string; suite?: Suite; testcase?: Testcase }> = [];
  const tally = (c: Testcase) => {
    testcases.push(c);
    for (const { suite: s } of open) {
      if (!s) continue;
      s.counted.cases++; if (c.skipped) s.counted.skipped++; if (c.failed) s.counted.failed++;
    }
  };
  for (const m of body.matchAll(/<(\/?)(testsuites|testsuite|testcase|skipped|failure|error)\b([^>]*?)(\/?)>/g)) {
    const [, closing, tag, attrText, selfClosing] = m;
    if (closing) {
      const top = open.pop();
      if (!top || top.tag !== tag) return 'the JUnit report is incomplete';
      if (top.testcase) tally(top.testcase);
      continue;
    }
    const parentCase = open.at(-1)?.testcase;
    if (tag === 'skipped' || tag === 'failure' || tag === 'error') {
      if (!parentCase) return `the JUnit report has a <${tag}> outside a testcase`;
      if (tag === 'skipped') parentCase.skipped = true; else parentCase.failed = true;
      if (!selfClosing) open.push({ tag });
      continue;
    }
    if (tag === 'testcase') {
      if (!open.some((o) => o.tag === 'testsuite')) return 'the JUnit report has a testcase outside a testsuite';
      const blocks = open.flatMap((o) => (o.suite && o.suite.depth > 1 ? [o.suite.attrs.name ?? ''] : []));
      const testcase: Testcase = { name: attributes(attrText).name ?? '', blocks, skipped: false, failed: false };
      if (selfClosing) tally(testcase); else open.push({ tag, testcase });
      continue;
    }
    const suite: Suite = { attrs: attributes(attrText), depth: open.length, counted: { cases: 0, skipped: 0, failed: 0 } };
    if (tag === 'testsuites') {
      if (root || open.length) return 'the JUnit report is incomplete';
      root = suite;
    } else {
      if (!root) return 'the JUnit report is incomplete';
      suites.push(suite);
    }
    if (!selfClosing) open.push({ tag, suite });
  }
  if (!root || open.length) return 'the JUnit report is incomplete';
  for (const s of [root, ...suites]) {
    const { cases, skipped, failed } = s.counted;
    if (count(s.attrs, 'tests') !== cases || count(s.attrs, 'skipped') !== skipped || count(s.attrs, 'failures') !== failed) {
      return `the JUnit counts of "${s.attrs.name ?? 'the report'}" do not match its testcases (tests ${s.attrs.tests}, skipped ${s.attrs.skipped}, failures ${s.attrs.failures}; testcases ${cases}, skipped ${skipped}, failed ${failed})`;
    }
  }
  return { root, suites, testcases };
}

// A fixed pattern; the file name is compared as a string, never built into a regex.
const RUST_ARM_LINE = /^\[rust arm\] (.+): (\d+) equal to PGLite, (\d+) stopped on a typed refusal, (\d+) expected divergences$/gm;

/** Whether a testcase is the one a `test:` clause names: `<test>`, or `<block> > ... > <test>` with those blocks around it in order. */
function inBlocks(t: Testcase, name: string): boolean {
  const parts = name.split(' > ');
  if (parts.pop() !== t.name) return false;
  let at = 0;
  for (const block of t.blocks) if (block === parts[at]) at++;
  return at === parts.length;
}

const COUNT_CLAUSE = /^(all|test):(\d+)(?::([\s\S]+))?$/;

function proofClause(clause: string, input: LaneInput, file: Suite, suites: Suite[], testcases: Testcase[]): string | null {
  if (clause === 'none') return null;
  if (clause === 'harness') {
    const lines = [...input.log.matchAll(RUST_ARM_LINE)].filter((l) => l[1] === input.file);
    if (lines.length !== 1) return `expected one "[rust arm] ${input.file}:" line from the parity harness, found ${lines.length}`;
    const cases = Number(lines[0][2]) + Number(lines[0][3]) + Number(lines[0][4]);
    return cases > 0 ? null : 'the parity harness ran no case on the Rust arm';
  }
  if (clause.startsWith('suite:')) {
    const name = clause.slice('suite:'.length);
    const n = suites.filter((s) => s.depth > 1 && s.attrs.name === name).reduce((sum, s) => sum + ran(s.counted), 0);
    return n > 0 ? null : `the Rust-arm block "${name}" ran no test`;
  }
  const m = COUNT_CLAUSE.exec(clause);
  if (m && m[1] === 'all' && m[3] === undefined) {
    const want = Number(m[2]);
    if (file.counted.skipped !== 0) return `${file.counted.skipped} test(s) were skipped, so not every addon test ran`;
    return ran(file.counted) >= want ? null : `${ran(file.counted)} test(s) ran, fewer than the ${want} this file's addon tests need`;
  }
  if (m && m[1] === 'test' && m[3] !== undefined) {
    const [want, name] = [Number(m[2]), m[3]];
    const named = testcases.filter((t) => inBlocks(t, name));
    const skipped = named.filter((t) => t.skipped).length;
    if (skipped) return `${skipped} run(s) of the addon test "${name}" were skipped`;
    return named.length >= want ? null : `the addon test "${name}" ran ${named.length} time(s), fewer than ${want}`;
  }
  return `unknown proof "${clause}"`;
}

function rustProof(input: LaneInput, file: Suite, suites: Suite[], testcases: Testcase[]): string | null {
  for (const clause of input.proof.split(' && ')) {
    const missing = proofClause(clause, input, file, suites, testcases);
    if (missing) return missing;
  }
  return null;
}

export function laneVerdict(input: LaneInput): LaneVerdict {
  const fail = (reason: string, n = 0): LaneVerdict => ({ ok: false, ran: n, reason });
  if (input.exitCode !== 0) return fail(`exit ${input.exitCode}`);
  if (input.junit === null) return fail('no JUnit report, so the run did not finish');
  const parsed = parseJunit(input.junit);
  if (typeof parsed === 'string') return fail(parsed);
  const files = parsed.suites.filter((s) => s.depth === 1);
  if (files.length !== 1 || files[0].attrs.file !== input.file) {
    return fail(`the JUnit report covers ${files.map((s) => s.attrs.file).join(', ') || 'no file'}, not ${input.file}`);
  }
  const { counted } = parsed.root;
  if (counted.cases !== files[0].counted.cases) return fail(`the JUnit report has testcases outside ${input.file}`);
  if (counted.failed !== 0) return fail(`${counted.failed} failed`, ran(counted));
  if (!(ran(counted) > 0)) return fail('no test ran', 0);
  const missing = rustProof(input, files[0], parsed.suites, parsed.testcases);
  return missing ? fail(missing, ran(counted)) : { ok: true, ran: ran(counted), reason: `${ran(counted)} passed` };
}

if (import.meta.main) {
  const [file, exitCode, junitPath, logPath, proof] = process.argv.slice(2);
  if (proof === undefined) {
    console.error('usage: ci-rust-addon-lane-verdict.ts <file> <exit code> <junit path> <log path> <proof>');
    process.exit(1);
  }
  const verdict = laneVerdict({
    file,
    exitCode: /^\d+$/.test(exitCode) ? Number(exitCode) : -1,
    junit: existsSync(junitPath) ? readFileSync(junitPath, 'utf8') : null,
    log: existsSync(logPath) ? readFileSync(logPath, 'utf8') : '',
    proof,
  });
  console.log(verdict.reason);
  process.exit(verdict.ok ? 0 : 1);
}
