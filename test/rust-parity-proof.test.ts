/**
 * The byte proof behind test/rust-cli-parity.serial.test.ts (test/helpers/rust-parity-proof.ts) must not let a
 * difference, a refusal or a thin run pass. Each case feeds it two synthetic outputs.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 * 1. Protects: the compare that decides whether Rust output is byte-identical to PGLite output.
 * 2. Fails when: the compare normalises again (sorts keys, tolerates a float, masks a value no named mask covers,
 *    ignores whitespace), a mask hides more than its value (another process id, a dropped key), a refusal or two
 *    matching failures pass, or a run with fewer equal cases than the floor passes.
 * 3. Existing coverage: none; the serial parity file needs the Rust addon and a real CLI, so its compare had no test.
 * 4. Seams: none (pure functions).
 */
import { describe, expect, test } from 'bun:test';
import {
  applyMasks, checkEqualFloor, describeDiff, firstByteDiff, latin1, passes, refusedMemberIn, verdictFor, type ByteMask,
} from './helpers/rust-parity-proof.ts';

const ok = (text: string) => ({ exitCode: 0, text });
const verdict = (want: string, got: string, masks: readonly ByteMask[] = []) => {
  const m = (t: string) => applyMasks(t, masks, { surface: 'cli-json', label: 'case' });
  return verdictFor(ok(m(want)), ok(m(got)), null);
};

describe('byte compare: no normalisation by default', () => {
  test('the same bytes are equal and pass', () => {
    const v = verdict('{"a":1,"b":[2,3]}\n', '{"a":1,"b":[2,3]}\n');
    expect(v).toEqual({ verdict: 'equal' });
    expect(passes(v)).toBe(true);
  });

  test('the same keys in another order diverge (no key sorting)', () => {
    const v = verdict('{\n  "a": 1,\n  "b": 2\n}\n', '{\n  "b": 2,\n  "a": 1\n}\n');
    expect(v.verdict).toBe('diverged');
    expect(v.diff?.offset).toBe(5);
  });

  test('a float one part in ten million away diverges (no float tolerance)', () => {
    expect(verdict('{"score": 0.5}', '{"score": 0.50000005}').verdict).toBe('diverged');
  });

  test('a trailing newline or other whitespace diverges (raw bytes, no JSON re-encoding)', () => {
    expect(verdict('{"a":1}\n', '{"a":1}').verdict).toBe('diverged');
    expect(verdict('{"a": 1}', '{"a":1}').verdict).toBe('diverged');
  });

  test('a UUID, an instant or a row id no named mask covers diverges', () => {
    expect(verdict('{"id":"0b6f8a3e-1c2d-4e5f-8a9b-0c1d2e3f4a5b"}', '{"id":"7c1d2e3f-4a5b-4c6d-9e8f-1a2b3c4d5e6f"}').verdict).toBe('diverged');
    expect(verdict('{"created_at":"2026-01-01T00:00:00.000Z"}', '{"created_at":"2026-01-01T00:00:01.000Z"}').verdict).toBe('diverged');
    expect(verdict('{"page_id": 3}', '{"page_id": 4}').verdict).toBe('diverged');
  });

  test('the same JSON with a different exit code diverges', () => {
    expect(verdictFor({ exitCode: 0, text: '{}' }, { exitCode: 1, text: '{}' }, null)).toEqual({ verdict: 'diverged', exit: { want: 0, got: 1 } });
  });

  test('non-ASCII bytes compare byte for byte', () => {
    const want = latin1(Buffer.from('{"t":"caf\u00e9"}', 'utf8'));
    const got = latin1(Buffer.from('{"t":"cafe\u0301"}', 'utf8'));
    expect(firstByteDiff(want, got)).toMatchObject({ offset: 9, want: 0xc3, got: 0x65 });
  });
});

describe('named masks: the only rewriting', () => {
  const UUID_MASK: ByteMask = { id: 'request-id', reason: 'a random id per run', pattern: /("request_id": ")[0-9a-f-]{36}/g, replacement: '$1<uuid>' };

  test('a named mask makes its value equal and counts what it replaced', () => {
    const hits = new Map<string, number>();
    const m = (t: string) => applyMasks(t, [UUID_MASK], { surface: 'cli-json', label: 'case' }, hits);
    const want = m('{"request_id": "0b6f8a3e-1c2d-4e5f-8a9b-0c1d2e3f4a5b"}');
    const got = m('{"request_id": "7c1d2e3f-4a5b-4c6d-9e8f-1a2b3c4d5e6f"}');
    expect(verdictFor(ok(want), ok(got), null)).toEqual({ verdict: 'equal' });
    expect(hits.get('request-id')).toBe(2);
  });

  test('a mask does not reach past its own value: a difference next to it still diverges', () => {
    expect(verdict('{"request_id": "0b6f8a3e-1c2d-4e5f-8a9b-0c1d2e3f4a5b", "n": 1}',
      '{"request_id": "7c1d2e3f-4a5b-4c6d-9e8f-1a2b3c4d5e6f", "n": 2}', [UUID_MASK]).verdict).toBe('diverged');
  });

  test('a mask scoped to a surface or a case leaves the others raw', () => {
    const scoped: ByteMask = { ...UUID_MASK, surfaces: ['mcp'] };
    const text = '{"request_id": "0b6f8a3e-1c2d-4e5f-8a9b-0c1d2e3f4a5b"}';
    expect(applyMasks(text, [scoped], { surface: 'cli-json', label: 'case' })).toBe(text);
    expect(applyMasks(text, [scoped], { surface: 'mcp', label: 'case' })).toBe('{"request_id": "<uuid>"}');
    expect(applyMasks(text, [{ ...UUID_MASK, cases: ['other'] }], { surface: 'cli-json', label: 'case' })).toBe(text);
  });

  test('the brain-paths mask replaces only the paths of the brain that printed the output', () => {
    const hits = new Map<string, number>();
    const mask: ByteMask = { id: 'brain-paths', reason: 'temp dirs', brainPaths: true };
    const out = applyMasks('{"db":"/t/rust/db","other":"/t/pglite/db"}', [mask],
      { surface: 'cli-json', label: 'case', paths: [{ path: '/t/rust/db', mark: '<db>' }] }, hits);
    expect(out).toBe('{"db":"<db>","other":"/t/pglite/db"}');
    expect(hits.get('brain-paths')).toBe(1);
  });

  test('a mask that matches nothing replaces nothing (the serial file fails it as stale)', () => {
    const hits = new Map<string, number>();
    applyMasks('{"a":1}', [UUID_MASK], { surface: 'cli-json', label: 'case' }, hits);
    expect(hits.get('request-id')).toBeUndefined();
  });

  test('the serve-pid mask masks only the id of the serve that printed the output', () => {
    const mask: ByteMask = { id: 'serve-pid', reason: 'the serve holding the brain', servePid: true };
    const notice = (pid: number) => `{"fix":{"argv":["kill","${pid}"]},"why":"the stdio serve (PID ${pid}) holds this brain"}`;
    const m = (t: string, servePid: number) => applyMasks(t, [mask], { surface: 'mcp', label: 'case', servePid });
    expect(verdictFor(ok(m(notice(20960), 20960)), ok(m(notice(31337), 31337)), null)).toEqual({ verdict: 'equal' });
    // A notice naming another process (an operator following it stops the wrong one) is not masked.
    expect(verdictFor(ok(m(notice(20960), 20960)), ok(m(notice(4242), 31337)), null).verdict).toBe('diverged');
    expect(m(notice(209601), 20960)).toBe(notice(209601));
  });

  test('a function mask that rewrites only numbers keeps keys: a dropped field still diverges', () => {
    const mask: ByteMask = {
      id: 'stage-timings', reason: 'wall-clock ms', pattern: /"timings":\{.*?\}\}/g,
      replacement: (match) => match.replace(/(":)\d+/g, '$1<ms>'),
    };
    const m = (t: string) => applyMasks(t, [mask], { surface: 'mcp', label: 'case' });
    expect(verdictFor(ok(m('{"timings":{"total_ms":101,"stages":{"a":3,"b":4}}}')), ok(m('{"timings":{"total_ms":7,"stages":{"a":1,"b":9}}}')), null))
      .toEqual({ verdict: 'equal' });
    expect(verdictFor(ok(m('{"timings":{"total_ms":101,"stages":{"a":3,"b":4}}}')), ok(m('{"timings":{"total_ms":7,"stages":{"a":1}}}')), null).verdict)
      .toBe('diverged');
  });

  test('a mask without the global flag is refused (it would replace only the first value)', () => {
    expect(() => applyMasks('x', [{ ...UUID_MASK, pattern: /x/ }], { surface: 'cli-json', label: 'case' })).toThrow('global');
  });
});

describe('refusals and the floor', () => {
  const REFUSAL = JSON.stringify({ error: 'engine_capability_missing', code: 'engine_capability_missing', detail: 'member=listPages capability=pages outcome=none' });

  test('a typed refusal is refused, names its member, and does not pass', () => {
    const member = refusedMemberIn(REFUSAL);
    expect(member).toBe('listPages');
    const v = verdictFor(ok('[]'), { exitCode: 1, text: REFUSAL }, member);
    expect(v).toEqual({ verdict: 'refused', member: 'listPages' });
    expect(passes(v)).toBe(false);
  });

  test('a refusal on both sides is still refused, not equal', () => {
    expect(passes(verdictFor({ exitCode: 1, text: REFUSAL }, { exitCode: 1, text: REFUSAL }, 'listPages'))).toBe(false);
  });

  test('the refusal of an MCP tool and the human refusal line name their member', () => {
    expect(refusedMemberIn(JSON.stringify({ code: 'engine_capability_missing', detail: 'member=get_page for a remote caller capability=access_control' })))
      .toBe('get_page for a remote caller');
    expect(refusedMemberIn("Error: Export failed: This brain's engine does not support executeRaw yet (it needs the raw_sql capability), so nothing ran."))
      .toBe('executeRaw');
    expect(refusedMemberIn('{"error":"page_not_found","code":"page_not_found"}')).toBeNull();
  });

  test('a refusal that names an option, or only its typed code, is still refused', () => {
    const line = "Error [engine_capability_missing]: This brain's engine does not support readPageSnapshot (option resolveAlias) yet (it needs the pages capability), so nothing ran.";
    expect(refusedMemberIn(line)).toBe('readPageSnapshot (option resolveAlias)');
    expect(refusedMemberIn('Error [engine_capability_missing]: some other wording')).toBe('unknown member');
    expect(refusedMemberIn(JSON.stringify({ code: 'engine_capability_missing', message: "This brain's engine does not support readPageSnapshot (option resolveAlias) yet" })))
      .toBe('readPageSnapshot (option resolveAlias)');
  });

  test('two runs that fail with the same exit code and stdout are unproven, not equal (stderr is not compared)', () => {
    const v = verdictFor({ exitCode: 1, text: '' }, { exitCode: 1, text: '' }, null);
    expect(v).toEqual({ verdict: 'unproven', exit: { want: 1, got: 1 } });
    expect(passes(v)).toBe(false);
    expect(checkEqualFloor([v], 1).ok).toBe(false);
  });

  test('a Rust success where PGLite fails diverges', () => {
    expect(verdictFor({ exitCode: 1, text: '' }, { exitCode: 0, text: '' }, null)).toEqual({ verdict: 'diverged', exit: { want: 1, got: 0 } });
  });

  test('a run with fewer equal cases than the floor fails, at or above it passes', () => {
    const run = [{ verdict: 'equal' as const }, { verdict: 'equal' as const }, { verdict: 'refused' as const, member: 'x' }];
    expect(checkEqualFloor(run, 3)).toEqual({ ok: false, equal: 2, floor: 3 });
    expect(checkEqualFloor(run, 2)).toEqual({ ok: true, equal: 2, floor: 2 });
  });

  test('a report line names the first differing byte of both sides', () => {
    const d = firstByteDiff('{"a":1}', '{"a":2}')!;
    expect(describeDiff(d)).toBe('first differing byte 5: PGLite 0x31 "1", Rust 0x32 "2"; PGLite "{\\"a\\":1}" / Rust "{\\"a\\":2}"');
  });
});
