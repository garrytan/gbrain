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
 *  - the report's one file is the lane's file, with no failure and at least one test that ran;
 *  - the Rust proof the lane names is present:
 *      none          no proof (a file that is not a parity lane);
 *      harness       the parity harness's own line for this file, `[rust arm] <file>: A equal to PGLite, B stopped on a
 *                    typed refusal, C expected divergences`, with A + B + C > 0. Only a Rust arm prints it;
 *      suite:<name>  the describe block <name>, which runs only on the Rust arm, ran at least one test.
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

interface Suite { attrs: Record<string, string>; depth: number }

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

/** The root <testsuites> attributes and every <testsuite> with its nesting depth (1 = a file). */
function parseJunit(xml: string): { root: Record<string, string>; suites: Suite[] } | null {
  const root = /<testsuites\b([^>]*)>/.exec(xml);
  if (!root || !/<\/testsuites>\s*$/.test(xml)) return null;
  const suites: Suite[] = [];
  let depth = 0;
  for (const m of xml.matchAll(/<(\/?)testsuite\b([^>]*?)(\/?)>/g)) {
    if (m[1]) { depth--; continue; }
    suites.push({ attrs: attributes(m[2]), depth: depth + 1 });
    if (!m[3]) depth++;
  }
  return depth === 0 ? { root: attributes(root[1]), suites } : null;
}

const count = (attrs: Record<string, string>, key: string) => Number(attrs[key] ?? 'NaN');

function rustProof(input: LaneInput, suites: Suite[]): string | null {
  const { proof, file, log } = input;
  if (proof === 'none') return null;
  if (proof === 'harness') {
    const marker = new RegExp(`^\\[rust arm\\] ${file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: (\\d+) equal to PGLite, (\\d+) stopped on a typed refusal, (\\d+) expected divergences$`, 'gm');
    const lines = [...log.matchAll(marker)];
    if (lines.length !== 1) return `expected one "[rust arm] ${file}:" line from the parity harness, found ${lines.length}`;
    const cases = Number(lines[0][1]) + Number(lines[0][2]) + Number(lines[0][3]);
    return cases > 0 ? null : 'the parity harness ran no case on the Rust arm';
  }
  if (proof.startsWith('suite:')) {
    const name = proof.slice('suite:'.length);
    const ran = suites.filter((s) => s.attrs.name === name).reduce((n, s) => n + count(s.attrs, 'tests') - count(s.attrs, 'skipped'), 0);
    return ran > 0 ? null : `the Rust-arm block "${name}" ran no test`;
  }
  return `unknown proof "${proof}"`;
}

export function laneVerdict(input: LaneInput): LaneVerdict {
  const fail = (reason: string, ran = 0): LaneVerdict => ({ ok: false, ran, reason });
  if (input.exitCode !== 0) return fail(`exit ${input.exitCode}`);
  if (input.junit === null) return fail('no JUnit report, so the run did not finish');
  const parsed = parseJunit(input.junit);
  if (!parsed) return fail('the JUnit report is incomplete');
  const files = parsed.suites.filter((s) => s.depth === 1);
  if (files.length !== 1 || files[0].attrs.file !== input.file) {
    return fail(`the JUnit report covers ${files.map((s) => s.attrs.file).join(', ') || 'no file'}, not ${input.file}`);
  }
  const tests = count(parsed.root, 'tests');
  const failures = count(parsed.root, 'failures');
  const ran = tests - count(parsed.root, 'skipped');
  if (!(failures === 0)) return fail(`${parsed.root.failures ?? 'unknown'} failed`, ran);
  if (!(ran > 0)) return fail('no test ran', 0);
  const missing = rustProof(input, parsed.suites);
  return missing ? fail(missing, ran) : { ok: true, ran, reason: `${ran} passed` };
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
