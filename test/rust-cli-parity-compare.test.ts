/**
 * The CLI parity comparator (test/rust-cli-parity-compare.ts) must see every byte of a deterministic answer.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 * 1. Protects: the agent-facing CLI contract between a Rust brain and the reference brain: the exit code and the stdout
 *    bytes are equal once only what two runs cannot share (ids, clocks, temp paths) is set aside.
 * 2. Fails when: the comparator accepts reordered keys, extra whitespace, a changed final newline, `1` for `1.0`, a
 *    fractional drift on a key that is not clock-decayed, a unicode escape for its literal character, or an omitted
 *    field for a null one.
 * 3. Existing coverage: test/rust-cli-parity.serial.test.ts runs the real CLI but needs the addon, so a loose comparator
 *    only shows up as green runs; nothing exercised the comparator on its own.
 * 4. Seams: none. Fabricated CLI runs; no addon, no database.
 */
import { describe, expect, test } from 'bun:test';
import { sameAnswer, type Run } from './rust-cli-parity-compare.ts';

const run = (stdout: string, exitCode = 0, stderr = ''): Run => ({ exitCode, stdout, stderr });
const NO_PATHS: Array<[string, string]> = [];
const get = ['get', 'people/alice-example', '--json'];

function equal(want: string | Run, got: string | Run, command: readonly string[] = get): boolean {
  const as = (r: string | Run) => (typeof r === 'string' ? run(r) : r);
  return sameAnswer(as(want), as(got), NO_PATHS, NO_PATHS, command);
}

describe('what the CLI parity comparator accepts', () => {
  test('identical bytes are equal', () => {
    expect(equal('{"a":1,"b":[1,2]}\n', '{"a":1,"b":[1,2]}\n')).toBe(true);
  });

  test('values two runs cannot share are replaced in the raw text: uuid, timestamp keys and instants, clock keys, ids, temp paths', () => {
    const text = (n: string, d: string, ms: number, id: number, dir: string) => `{\n  "uuid": "${n}",\n  "updated_at": "${d}",\n  "last_checked": "2026-12-12T12:46:53.${ms}Z",\n  "latency_ms": ${ms},\n  "page_id": ${id},\n  "path": "${dir}/page.md",\n  "kept": 7\n}\n`;
    const want = text('11111111-2222-3333-4444-555555555555', '2026-12-12T12:00:00.000Z', 12, 3, '/var/tmp/x/db');
    const got = text('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', '2026-12-13T09:30:01.500Z', 99, 41, '/var/tmp/y/db');
    expect(sameAnswer(run(want), run(got), [['/var/tmp/x/db', '<db>']], [['/var/tmp/y/db', '<db>']], get)).toBe(true);
    // ... but a changed kept value is still seen
    expect(sameAnswer(run(want), run(got.replace('"kept": 7', '"kept": 8')), [['/var/tmp/x/db', '<db>']], [['/var/tmp/y/db', '<db>']], get)).toBe(false);
  });

  test('a different exit code is not equal, even with the same stdout', () => {
    expect(equal(run('{"a":1}\n', 0), run('{"a":1}\n', 1))).toBe(false);
  });

  test('NEGATIVE: reordered object keys are not equal', () => {
    expect(equal('{"a":1,"b":2}\n', '{"b":2,"a":1}\n')).toBe(false);
  });

  test('NEGATIVE: extra whitespace is not equal', () => {
    expect(equal('{"a":1,"b":2}\n', '{"a": 1, "b": 2}\n')).toBe(false);
    expect(equal('{"a":1}\n', '{\n  "a": 1\n}\n')).toBe(false);
  });

  test('NEGATIVE: a changed final newline is not equal', () => {
    expect(equal('{"a":1}\n', '{"a":1}')).toBe(false);
    expect(equal('{"a":1}\n', '{"a":1}\n\n')).toBe(false);
  });

  test('NEGATIVE: 1 and 1.0 are not equal', () => {
    expect(equal('{"a":1}\n', '{"a":1.0}\n')).toBe(false);
    expect(equal('{"a":1e0}\n', '{"a":1}\n')).toBe(false);
  });

  test('NEGATIVE: 0.5 and 0.5000001 on a key that is not clock-decayed are not equal', () => {
    expect(equal('{"weight":0.5}\n', '{"weight":0.5000001}\n')).toBe(false);
    // `score` only drifts on the commands that decay it with the clock; a search score must match to the digit
    expect(equal('[{"score":0.5}]\n', '[{"score":0.5000001}]\n', ['search', 'keyword', '--json'])).toBe(false);
  });

  test('NEGATIVE: a unicode escape and its literal character are not equal', () => {
    expect(equal('{"name":"caf\\u00e9"}\n', '{"name":"café"}\n')).toBe(false);
  });

  test('NEGATIVE: an omitted field and a null field are not equal', () => {
    expect(equal('{"a":1}\n', '{"a":1,"b":null}\n')).toBe(false);
    expect(equal('{"a":1,"b":null}\n', '{"a":1}\n')).toBe(false);
  });

  test('NEGATIVE: a volatile key does not hide a changed neighbour', () => {
    expect(equal('{"updated_at":"2026-01-01T00:00:00Z","title":"A"}\n', '{"updated_at":"2026-02-02T00:00:00Z","title":"B"}\n')).toBe(false);
  });

  test('NEGATIVE: non-JSON stdout is compared byte for byte', () => {
    expect(equal('plain text\n', 'plain text\n')).toBe(true);
    expect(equal('plain text\n', 'plain  text\n')).toBe(false);
  });

  test('NEGATIVE: two failures with the same exit code and no stdout but different diagnostics are not equal', () => {
    expect(equal(run('', 1, 'not found\n'), run('', 1, 'panic\n'))).toBe(false);
    expect(equal(run('', 1, 'not found\n'), run('', 1, 'not found\n'))).toBe(true);
  });

  test('NEGATIVE: output that is not JSON never equals JSON that a placeholder rewrites to the same text', () => {
    expect(equal('{"page_id":1}\n', '{"page_id":<id>}\n')).toBe(false);
  });

  test('the first-open schema notice is not a diagnostic', () => {
    expect(equal(run('', 1, '  Setting up brain schema (v350)...\nnot found\n'), run('', 1, 'not found\n'))).toBe(true);
  });

  test('stderr of a successful command is not compared', () => {
    expect(equal(run('{"a":1}\n', 0, 'warn one\n'), run('{"a":1}\n', 0, 'warn two\n'))).toBe(true);
  });

  test('NEGATIVE: a calendar day the fixture holds is not a run clock: a changed day is not equal', () => {
    const day = (d: string) => `{"last_checked":"${d}"}\n`;
    expect(equal(day('2026-12-01T00:00:00.000Z'), day('2026-12-02T00:00:00.000Z'))).toBe(false);
    expect(equal(day('2026-12-01 00:00:00+00'), day('2026-12-02 00:00:00+00'))).toBe(false);
    expect(equal(day('2026-12-01T00:00:00.000Z'), day('2026-12-01T00:00:00.000Z'))).toBe(true);
    // a run clock still is
    expect(equal(day('2026-12-12T12:46:53.123Z'), day('2026-12-13T09:30:01.500Z'))).toBe(true);
  });

  test('the named clock-decayed keys drift by one part in a million, and no further', () => {
    const salience = ['salience', '--json'];
    expect(equal('[{"slug":"a","score":0.9999682070293436}]\n', '[{"slug":"a","score":0.9999682070293500}]\n', salience)).toBe(true);
    expect(equal('[{"slug":"a","score":0.9}]\n', '[{"slug":"a","score":0.95}]\n', salience)).toBe(false);
    const whoknows = ['whoknows', 'search', '--json'];
    const factors = (r: number) => `[{"slug":"a","factors":{"recency_decay":${r},"raw_match":0.32}}]\n`;
    expect(equal(factors(0.9996148646286338), factors(0.9996148646286400), whoknows)).toBe(true);
    // the key next to a decayed one is not decayed
    expect(equal(factors(0.9996148646286338).replace('0.32', '0.3200001'), factors(0.9996148646286338), whoknows)).toBe(false);
  });
});

describe('what the comparator does not set aside', () => {
  test('NEGATIVE: a value under a timestamp key that is not a timestamp is not replaced', () => {
    expect(equal('{"updated_at":"2026-12-12T12:00:00.000Z"}\n', '{"updated_at":"invalid"}\n')).toBe(false);
  });

  test('NEGATIVE: a timestamp-shaped value under another key is not replaced', () => {
    expect(equal('{"title":"2026-12-12T12:00:00.500Z"}\n', '{"title":"2026-12-13T09:30:01.500Z"}\n')).toBe(false);
  });

  test('a real timestamp under a timestamp key is still replaced', () => {
    expect(equal('{"computed_at":"2026-12-12T12:00:00.500Z"}\n', '{"computed_at":"2026-12-13T09:30:01.500Z"}\n')).toBe(true);
    expect(equal('{"updated_at":"2026-12-12T12:00:00.500Z"}\n', '{"updated_at":"2026-12-13T09:30:01.500Z"}\n')).toBe(true);
  });
});
