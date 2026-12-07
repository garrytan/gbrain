/**
 * The byte proof behind test/rust-cli-parity.serial.test.ts (test/helpers/rust-parity-proof.ts) must not let a
 * difference, a refusal or a thin run pass. Each case feeds it two synthetic outputs.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 * 1. Protects: the compare that decides whether Rust output is byte-identical to PGLite output.
 * 2. Fails when: the compare normalises again (sorts keys, tolerates a float, masks a value no named mask covers,
 *    ignores whitespace), a mask hides more than its value (another process id, a dropped key), a refusal or two
 *    matching failures pass, or a run with fewer equal cases than the floor passes. The proof's own masks
 *    (PARITY_MASKS) must not reach a page body, a literal placeholder must not pass for a masked value, and an MCP
 *    session must keep every stdout line and fail when its serve ends badly.
 * 3. Existing coverage: none; the serial parity file needs the Rust addon and a real CLI, so its compare had no test.
 * 4. Seams: the MCP exchange reads a fake stdio serve (an in-memory stream), not a spawned process.
 */
import { describe, expect, test } from 'bun:test';
import {
  applyMasks, approvedRefusal, checkEqualFloor, describeDiff, failsRun, firstByteDiff, latin1, mcpExchange, PARITY_MASKS, passes, refusalIn,
  refusalKey, refusedMemberIn, staleRefusalApprovals, verdictFor, whoamiBytes, type ByteMask, type McpProcess, type RefusalApproval, type Surface,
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
    const found = refusalIn(REFUSAL);
    expect(found).toEqual({ code: 'engine_capability_missing', member: 'listPages' });
    const v = verdictFor(ok('[]'), { exitCode: 1, text: REFUSAL }, found);
    expect(v).toEqual({ verdict: 'refused', code: 'engine_capability_missing', member: 'listPages' });
    expect(passes(v)).toBe(false);
  });

  test('a refusal on both sides is still refused, not equal', () => {
    expect(passes(verdictFor({ exitCode: 1, text: REFUSAL }, { exitCode: 1, text: REFUSAL }, refusalIn(REFUSAL)))).toBe(false);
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

  test('the terminal code wins over a quoted earlier refusal and member qualifiers stay exact', () => {
    const quoted = 'Error [internal_error]: earlier Error [engine_capability_missing]: This brain\'s engine does not support searchKeyword (option sourceIds) yet (it needs the access_control capability)';
    expect(refusalIn(quoted)).toEqual({ code: 'internal_error' });
    expect(refusalIn(JSON.stringify({ code: 'engine_capability_missing', detail: 'member=searchKeyword (option sourceIds) for a remote caller capability=access_control outcome=none' })))
      .toEqual({ code: 'engine_capability_missing', member: 'searchKeyword (option sourceIds) for a remote caller' });
    expect(refusalIn(JSON.stringify({ code: 'engine_capability_missing', detail: 'member=searchKeyword (option limit) capability=access_control outcome=none' })))
      .toEqual({ code: 'engine_capability_missing', member: 'searchKeyword (option limit)' });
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

  test('RATCHET: a refused case fails unless the caller has changed it to an approved exact refusal', () => {
    const v = verdictFor(ok('[]'), { exitCode: 1, text: REFUSAL }, refusalIn(REFUSAL));
    expect(v.verdict).toBe('refused');
    expect(failsRun(v.verdict)).toBe(true);
    // ... and it never counts toward the floor
    expect(checkEqualFloor([v], 1)).toEqual({ ok: false, equal: 0, floor: 1 });
  });

  test('RATCHET: only equal and an approved exact refusal can pass the run gate', () => {
    expect(failsRun(verdictFor(ok('{"a":1}'), ok('{"a":2}'), null).verdict)).toBe(true);
    expect(failsRun(verdictFor({ exitCode: 1, text: '' }, { exitCode: 1, text: '' }, null).verdict)).toBe(true);
    expect(failsRun('no-engine')).toBe(true);
    expect(failsRun('equal')).toBe(false);
    expect(failsRun('approved-refusal')).toBe(false);
  });

  test('an approval must exactly match arm, surface, case, code and member, and stale rows fail', () => {
    const approval: RefusalApproval = {
      arm: 'rust', surface: 'cli-json', case: 'list --json', code: 'engine_capability_missing', member: 'listPages', reason: 'verified CLI refusal',
    };
    const observed = { arm: 'rust', surface: 'cli-json' as const, case: 'list --json', code: 'engine_capability_missing', member: 'listPages' };
    expect(approvedRefusal([approval], observed)).toEqual(approval);
    expect(approvedRefusal([approval], { ...observed, member: 'getPage' })).toBeNull();
    expect(approvedRefusal([{ ...approval, reason: '  ' }], observed)).toBeNull();
    expect(staleRefusalApprovals([approval], new Set([refusalKey(observed)]))).toEqual([]);
    expect(staleRefusalApprovals([approval], new Set())).toEqual([refusalKey(approval)]);
  });

  test('unknown_flag and raw_sql failures are refusal records too, never silently approved', () => {
    expect(refusalIn(JSON.stringify({ code: 'unknown_flag', detail: '--wrong' }))).toEqual({ code: 'unknown_flag' });
    expect(refusalIn('Error [raw_sql]: no raw SQL')).toEqual({ code: 'raw_sql' });
  });

  test('RATCHET: equal below the floor fails the run whatever the refused count', () => {
    const refused = Array.from({ length: 58 }, () => ({ verdict: 'refused' as const, member: 'listPages' }));
    expect(checkEqualFloor([...refused, ...Array.from({ length: 20 }, () => ({ verdict: 'equal' as const }))], 21))
      .toEqual({ ok: false, equal: 20, floor: 21 });
    expect(checkEqualFloor([...refused, ...Array.from({ length: 21 }, () => ({ verdict: 'equal' as const }))], 21))
      .toEqual({ ok: true, equal: 21, floor: 21 });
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

describe('the proof masks only what they name (PARITY_MASKS)', () => {
  const SEARCH_EXACT = 'search-exact "graph memory" --json';
  const masked = (text: string, surface: Surface, label: string) => applyMasks(text, PARITY_MASKS, { surface, label });
  const compare = (want: string, got: string, surface: Surface, label: string) =>
    verdictFor(ok(masked(want, surface, label)), ok(masked(got, surface, label)), null).verdict;

  test('a run timing in a markdown page body or an export file is page content, not masked', () => {
    const page = (ms: number) => `---\ntitle: Notes\n---\n\nThe probe returned \`{"latency_ms": ${ms}, "elapsed_ms": ${ms}}\`.\n`;
    expect(compare(page(25), page(75), 'markdown', 'export --dir <export>')).toBe('diverged');
    expect(compare(page(25), page(75), 'markdown', 'get people/alice-example')).toBe('diverged');
  });

  test('the timing mask takes only the JSON field of a case that reports one, not the same text inside a string', () => {
    const out = (top: number, inBody: number) =>
      `{\n  "matches": [\n    {\n      "snippet": "probe said \\"latency_ms\\": ${inBody}"\n    }\n  ],\n  "latency_ms": ${top}\n}\n`;
    expect(compare(out(51, 25), out(7, 25), 'cli-json', SEARCH_EXACT)).toBe('equal');
    expect(compare(out(51, 25), out(51, 75), 'cli-json', SEARCH_EXACT)).toBe('diverged');
    // A case that reports no run timing keeps the number raw.
    expect(compare(out(51, 25), out(7, 25), 'cli-json', 'list --json')).toBe('diverged');
  });

  test('in an MCP reply the timing mask takes the tool result field, not the same text inside a page string', () => {
    const label = 'tools/call search_exact {"phrase":"graph memory"}';
    const reply = (top: number, inBody: number) =>
      `{"result":{"content":[{"type":"text","text":"{\\"matches\\":[{\\"snippet\\":\\"probe said \\\\\\"latency_ms\\\\\\":${inBody}\\"}],\\"latency_ms\\":${top}}"}]},"jsonrpc":"2.0","id":12}`;
    expect(compare(reply(7, 25), reply(22, 25), 'mcp', label)).toBe('equal');
    expect(compare(reply(7, 25), reply(7, 75), 'mcp', label)).toBe('diverged');
  });

  test('query-stage timing metadata remains raw until a full-metadata case proves a needed mask', () => {
    const label = 'tools/call search {"query":"keyword","match":"keyword"}';
    const timings = (ms: number) => `"timings":{"total_ms":${ms},"stages_ms":{"setup":${ms},"lexical":2},"overlapped_ms":{"meta_held":${ms}}}`;
    const reply = (top: number, inBody: number) =>
      `{"result":{"content":[{"type":"text","text":"{\\"note\\":\\"${timings(inBody).replace(/"/g, '\\\\\\"')}\\"}"}],"_meta":{"rows":"lean",${timings(top)},"access":{}}},"jsonrpc":"2.0","id":9}`;
    expect(compare(reply(41, 25), reply(97, 25), 'mcp', label)).toBe('diverged');
    expect(compare(reply(41, 25), reply(41, 75), 'mcp', label)).toBe('diverged');
  });

  test('a full-metadata timing mask preserves sibling result fields', () => {
    const label = 'tools/call search {"query":"keyword","include_meta":true}';
    const mask: ByteMask = { id: 'full-metadata-timings', reason: 'explicit full metadata timing object', timingsObject: true, surfaces: ['mcp'], cases: [label] };
    const reply = (ms: number, total: number) => `{"result":{"_meta":{"timings":{"total_ms":${ms},"stages":{"lexical":${ms}}},"total_count":${total}}}}`;
    const maskedCompare = (want: string, got: string) => verdictFor(
      ok(applyMasks(want, [mask], { surface: 'mcp', label })),
      ok(applyMasks(got, [mask], { surface: 'mcp', label })), null,
    ).verdict;
    expect(maskedCompare(reply(41, 7), reply(97, 7))).toBe('equal');
    expect(maskedCompare(reply(41, 7), reply(97, 8))).toBe('diverged');
  });

  test('an instant in a page body is not masked as the health report instant', () => {
    const page = (at: string) => `{"computed_at": "${at}"}\n`;
    expect(compare(page('2026-12-01T04:45:05.531Z'), page('2026-12-01T05:00:00.000Z'), 'markdown', 'export --dir <export>')).toBe('diverged');
    expect(compare(page('2026-12-01T04:45:05.531Z'), page('2026-12-01T05:00:00.000Z'), 'cli-json', 'list --json')).toBe('diverged');
  });

  test('a literal placeholder printed by Rust does not compare equal to a masked value', () => {
    const mask: ByteMask = { id: 'brain-paths', reason: 'temp dirs', brainPaths: true };
    const m = (t: string, db: string) => applyMasks(t, [mask], { surface: 'cli-json', label: 'case', paths: [{ path: db, mark: '<db>' }] });
    const fix = (p: string) => `{"fix":"gbrain doctor --path ${p}"}`;
    expect(verdictFor(ok(m(fix('/t/pglite/db'), '/t/pglite/db')), ok(m(fix('/t/rust/db'), '/t/rust/db')), null).verdict).toBe('equal');
    expect(verdictFor(ok(m(fix('/t/pglite/db'), '/t/pglite/db')), ok(m(fix('<db>'), '/t/rust/db')), null).verdict).toBe('diverged');
    const ms = (t: string) => applyMasks(t, PARITY_MASKS, { surface: 'cli-json', label: SEARCH_EXACT });
    expect(verdictFor(ok(ms('{\n  "latency_ms": 51\n}\n')), ok(ms('{\n  "latency_ms": <ms>\n}\n')), null).verdict).toBe('diverged');
  });

  test('whoami bytes mask each brain path, also under a non-ASCII temp dir', () => {
    const stdout = (db: string) => Buffer.from(JSON.stringify({ brain: { database_path: db } }), 'utf8');
    const pg = '/var/tmp/t\u00e9st/pglite/db';
    const rust = '/var/tmp/t\u00e9st/rust/db';
    expect(whoamiBytes(stdout(rust), [{ path: rust, mark: '<db>' }])).toBe(whoamiBytes(stdout(pg), [{ path: pg, mark: '<db>' }]));
    expect(whoamiBytes(stdout(rust), [{ path: rust, mark: '<db>' }])).toBe('{"brain":{"database_path":"<db>"}}');
  });

  test('two failing runs with different stdout are unproven, not diverged', () => {
    expect(verdictFor({ exitCode: 1, text: 'a' }, { exitCode: 1, text: 'b' }, null)).toEqual({ verdict: 'unproven', exit: { want: 1, got: 1 } });
  });
});

/**
 * An in-memory stdio serve: it answers each request with `answer(request)` (whole lines), prints `trailing` when stdin
 * closes, then exits with `exit`; `hang` keeps it running after stdin closes until it is killed.
 */
function fakeServe(answer: (req: { id?: number; method: string }) => string[], end: { exit?: number; trailing?: string[]; trailingFinalNewline?: boolean; hang?: boolean } = {}): McpProcess & { killedWith: string | null } {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let resolveExit!: (code: number) => void;
  const stdout = new ReadableStream<Uint8Array>({ start(c) { controller = c; } });
  const exited = new Promise<number>((r) => { resolveExit = r; });
  const push = (line: string, newline = true) => controller.enqueue(new TextEncoder().encode(`${line}${newline ? '\n' : ''}`));
  const proc = {
    killedWith: null as string | null,
    signalCode: null as string | null,
    stdout,
    exited,
    stdin: {
      write(chunk: string) { for (const line of chunk.split('\n').filter(Boolean)) for (const out of answer(JSON.parse(line))) push(out); },
      flush() {},
      end() {
        const trailing = end.trailing ?? [];
        for (const [i, line] of trailing.entries()) push(line, i < trailing.length - 1 || end.trailingFinalNewline !== false);
        if (end.hang) return;
        controller.close();
        resolveExit(end.exit ?? 0);
      },
    },
    kill(signal?: number | NodeJS.Signals) {
      proc.killedWith = String(signal ?? 'SIGTERM');
      proc.signalCode = proc.killedWith;
      try { controller.close(); } catch { /* closed */ }
      resolveExit(137);
    },
  };
  return proc;
}

describe('an MCP session keeps every stdout line and fails when its serve ends badly', () => {
  const requests = [
    { label: 'initialize', message: { jsonrpc: '2.0', id: 1, method: 'initialize' } },
    { label: 'tools/call get_page', message: { jsonrpc: '2.0', id: 2, method: 'tools/call' } },
  ];
  const reply = (id: number) => JSON.stringify({ result: { content: [{ type: 'text', text: 'ok' }] }, jsonrpc: '2.0', id });
  const clean = (req: { id?: number }) => (req.id === undefined ? [] : [reply(req.id)]);
  const run = (proc: McpProcess, timeoutMs = 5_000) => mcpExchange(proc, requests, { timeoutMs, who: 'a fake brain', stderr: Promise.resolve('') });
  const caseVerdict = async (got: McpProcess, label = 'tools/call get_page') => {
    const [want, rust] = await Promise.all([run(fakeServe(clean)), run(got)]);
    const w = want.get(label)!;
    const g = rust.get(label)!;
    return verdictFor({ exitCode: w.exitCode, text: latin1(w.raw) }, { exitCode: g.exitCode, text: latin1(g.raw) }, null).verdict;
  };

  test('the same clean session on both sides is equal', async () => {
    expect(await caseVerdict(fakeServe(clean))).toBe('equal');
  });

  test('a stdout line that is not JSON, printed before a reply, fails that case', async () => {
    expect(await caseVerdict(fakeServe((req) => (req.id === 2 ? ['engine: warming up', reply(2)] : clean(req))))).toBe('diverged');
  });

  test('a reply to another request id, printed before the right one, fails that case', async () => {
    expect(await caseVerdict(fakeServe((req) => (req.id === 2 ? [reply(99), reply(2)] : clean(req))))).toBe('diverged');
  });

  test('a line printed after the last reply, when the client disconnects, fails the last case', async () => {
    expect(await caseVerdict(fakeServe(clean, { trailing: ['bye'] }))).toBe('diverged');
  });

  test('a trailing line preserves whether the server terminated it', async () => {
    const [terminated, unterminated] = await Promise.all([
      run(fakeServe(clean, { trailing: ['bye'], trailingFinalNewline: true })),
      run(fakeServe(clean, { trailing: ['bye'], trailingFinalNewline: false })),
    ]);
    const label = 'tools/call get_page';
    expect(terminated.get(label)!.raw.toString('utf8')).toEndWith('bye\n');
    expect(unterminated.get(label)!.raw.toString('utf8')).toEndWith('bye');
    expect(unterminated.get(label)!.raw.toString('utf8')).not.toEndWith('bye\n');
    expect(verdictFor(ok(latin1(terminated.get(label)!.raw)), ok(latin1(unterminated.get(label)!.raw)), null).verdict).toBe('diverged');
  });

  test('a serve that exits nonzero after answering fails every case', async () => {
    const replies = await run(fakeServe(clean, { exit: 1 }));
    expect([...replies.values()].map((r) => r.exitCode !== 0)).toEqual([true, true]);
    expect(await caseVerdict(fakeServe(clean, { exit: 1 }), 'initialize')).toBe('diverged');
  });

  test('a serve the watchdog kills at disconnect fails every case', async () => {
    const proc = fakeServe(clean, { hang: true });
    const replies = await run(proc, 50);
    expect(proc.killedWith).toBe('SIGKILL');
    expect([...replies.values()].map((r) => r.exitCode !== 0)).toEqual([true, true]);
  });
});
