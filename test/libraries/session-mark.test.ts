import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fenceLibraryExcerpt } from '../../src/core/libraries/envelope.ts';
import { LIBRARY_REPLY_WITHHELD } from '../../src/core/libraries/session-mark.ts';
import { parseTranscript } from '../../src/core/transcripts/claude-code-jsonl.ts';
import { claudeCodeAdapter } from '../../src/core/transcripts/claude-code.ts';
import { codexAdapter } from '../../src/core/transcripts/codex.ts';
import { parseCodexHookTranscript } from '../../src/core/transcripts/codex-hook-lane.ts';
import { geminiCliAdapter } from '../../src/core/transcripts/gemini-cli.ts';
import { grokAdapter } from '../../src/core/transcripts/grok.ts';
import { hermesAdapter } from '../../src/core/transcripts/hermes.ts';
import { openclawGatewayReader } from '../../src/core/transcripts/openclaw-gateway.ts';
import { openclawAdapter } from '../../src/core/transcripts/openclaw.ts';
import { readOpenclawBoundaryTail, readOpenclawEventsTail } from '../../src/core/context/corpus-segments.ts';
import type { TranscriptAdapter } from '../../src/core/transcripts/types.ts';

const EXCERPT = fenceLibraryExcerpt({
  librarySlug: 'sf-call-1906',
  citationId: 'cit:v1:sf-call-1906:0123456789abcdef:newspaper-ocr:sn00000001%3A1906-04-19%3Ap1#raw_bytes=0-120;slice=0123456789abcdef',
  text: 'Synthetic report of tents in the park.',
});
const COVERAGE_ONLY = '[gbrain reference_library_evidence]\n[coverage library=sf-call-1906 state=searched_no_match] No match in the requested range.';

let dir: string;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'gbrain-session-mark-')); });
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

let seq = 0;
function write(lines: unknown[], name = `t${++seq}.jsonl`): string {
  const p = join(dir, name);
  writeFileSync(p, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return p;
}

type Step =
  | { user: string }
  | { assistant: string }
  | { call: string; input: unknown; result: string };

const ts = (i: number) => new Date(Date.UTC(2026, 0, 2, 3, 4, i)).toISOString();

function claude(steps: Step[]): unknown[] {
  const base = { sessionId: 'synthetic-claude', entrypoint: 'cli', cwd: '/synthetic' };
  return steps.flatMap((s, i): unknown[] => {
    if ('user' in s) return [{ ...base, type: 'user', timestamp: ts(i), message: { role: 'user', content: s.user } }];
    if ('assistant' in s) return [{ ...base, type: 'assistant', timestamp: ts(i), message: { role: 'assistant', content: [{ type: 'text', text: s.assistant }] } }];
    return [
      { ...base, type: 'assistant', timestamp: ts(i), message: { role: 'assistant', content: [{ type: 'tool_use', id: `tu${i}`, name: s.call, input: s.input }] } },
      { ...base, type: 'user', timestamp: ts(i), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `tu${i}`, content: [{ type: 'text', text: s.result }] }] } },
    ];
  });
}

function codex(steps: Step[]): unknown[] {
  const head = { type: 'session_meta', timestamp: ts(0), payload: { id: 'synthetic-codex', cwd: '/synthetic', source: 'cli' } };
  return [head, ...steps.flatMap((s, i): unknown[] => {
    if ('user' in s) return [{ type: 'event_msg', timestamp: ts(i), payload: { type: 'user_message', message: s.user } }];
    if ('assistant' in s) return [{ type: 'response_item', timestamp: ts(i), payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: s.assistant }] } }];
    return [
      { type: 'response_item', timestamp: ts(i), payload: { type: 'function_call', name: s.call, call_id: `c${i}`, arguments: JSON.stringify(s.input) } },
      { type: 'response_item', timestamp: ts(i), payload: { type: 'function_call_output', call_id: `c${i}`, output: JSON.stringify({ content: [{ type: 'text', text: s.result }] }) } },
    ];
  })];
}

function openclaw(steps: Step[]): unknown[] {
  return [{ type: 'session', id: 'synthetic-openclaw', cwd: '/synthetic', timestamp: ts(0) }, ...steps.flatMap((s, i): unknown[] => {
    if ('user' in s) return [{ type: 'message', timestamp: ts(i), message: { role: 'user', content: s.user } }];
    if ('assistant' in s) return [{ type: 'message', timestamp: ts(i), message: { role: 'assistant', content: [{ type: 'text', text: s.assistant }] } }];
    return [
      { type: 'message', timestamp: ts(i), message: { role: 'assistant', content: [{ type: 'toolCall', id: `o${i}`, name: s.call, arguments: s.input }] } },
      { type: 'message', timestamp: ts(i), message: { role: 'toolResult', toolCallId: `o${i}`, toolName: s.call, content: [{ type: 'text', text: s.result }] } },
    ];
  })];
}

function grok(steps: Step[]): string {
  const d = join(dir, `grok${++seq}`, '11111111-2222-4333-8444-555555555555');
  mkdirSync(d, { recursive: true });
  const p = join(d, 'chat_history.jsonl');
  writeFileSync(p, steps.flatMap((s, i): unknown[] => {
    if ('user' in s) return [{ type: 'user', content: [{ type: 'text', text: s.user }] }];
    if ('assistant' in s) return [{ type: 'assistant', content: s.assistant }];
    return [
      { type: 'assistant', content: '', tool_calls: [{ id: `g${i}`, name: s.call, arguments: JSON.stringify(s.input) }] },
      { type: 'tool_result', tool_call_id: `g${i}`, content: s.result },
    ];
  }).map((l) => JSON.stringify(l)).join('\n') + '\n');
  return p;
}

function gemini(steps: Step[]): unknown[] {
  return [{ sessionId: 'abcd1234-1111-4222-8333-444455556666', projectHash: 'synthetic', startTime: ts(0) }, ...steps.map((s, i) => {
    const base = { id: `m${i}`, timestamp: ts(i) };
    if ('user' in s) return { ...base, type: 'user', content: s.user };
    if ('assistant' in s) return { ...base, type: 'gemini', content: s.assistant };
    return { ...base, type: 'gemini', content: '', toolCalls: [{ id: `t${i}`, name: s.call, args: s.input, result: [{ functionResponse: { id: `t${i}`, name: s.call, response: { output: s.result } } }] }] };
  })];
}

function hermesDb(sessions: Array<{ id: string; parent?: string; steps: Step[] }>): string {
  const p = join(dir, `state${++seq}.db`);
  const db = new Database(p);
  db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT NOT NULL, display_name TEXT, model TEXT, parent_session_id TEXT, started_at REAL NOT NULL, ended_at REAL, cwd TEXT, title TEXT);
    CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT, tool_call_id TEXT, tool_name TEXT, timestamp REAL NOT NULL, _compressed_summary INTEGER NOT NULL DEFAULT 0, display_kind TEXT, message_uid TEXT);`);
  let t = Date.UTC(2026, 0, 2, 3, 4) / 1000;
  for (const x of sessions) {
    db.prepare('INSERT INTO sessions (id, source, parent_session_id, started_at) VALUES (?, ?, ?, ?)').run(x.id, 'cli', x.parent ?? null, t);
    const add = db.prepare('INSERT INTO messages (session_id, role, content, tool_call_id, tool_name, timestamp) VALUES (?, ?, ?, ?, ?, ?)');
    for (const [i, s] of x.steps.entries()) {
      t += 1;
      if ('user' in s) add.run(x.id, 'user', s.user, null, null, t);
      else if ('assistant' in s) add.run(x.id, 'assistant', s.assistant, null, null, t);
      else add.run(x.id, 'tool', s.result, `h${i}`, s.call, t);
    }
  }
  db.close();
  return p;
}

async function viaGateway(steps: Step[]): Promise<string[]> {
  const messages = openclaw(steps).slice(1).map((e, i) => ({ ...(e as { message: object }).message, timestamp: Date.UTC(2026, 0, 2, 3, 4, i), __openclaw: { id: `gw${i}` } }));
  const key = 'agent:dev:synthetic';
  const transport = { call: async (method: string) => method === 'sessions.list'
    ? { sessions: [{ key, sessionId: 'synthetic-gateway', agentId: 'dev', kind: 'direct', updatedAt: Date.UTC(2026, 0, 2, 3, 5) }], hasMore: false }
    : { sessionKey: key, sessionId: 'synthetic-gateway', messages, hasMore: false } };
  const convs = await openclawGatewayReader({ transport }).list({});
  return convs.flatMap((c) => c.session.messages.map((m) => `${m.role}: ${m.text}`));
}

async function viaAdapter(adapter: TranscriptAdapter, path: string): Promise<string[]> {
  const out: string[] = [];
  for await (const s of adapter.parse(path)) for (const m of s.messages) out.push(`${m.role}: ${m.text}`);
  return out;
}
const turnsOf = (r: { turns: Array<{ role: string; text: string }> } | null) => (r?.turns ?? []).map((t) => `${t.role}: ${t.text}`);

const LANES: Array<[string, (steps: Step[]) => Promise<string[]>]> = [
  ['Claude Code archive', async (s) => viaAdapter(claudeCodeAdapter, write(claude(s)))],
  ['Claude Code hooks', async (s) => turnsOf(parseTranscript(write(claude(s))))],
  ['Codex archive', async (s) => viaAdapter(codexAdapter, write(codex(s)))],
  ['Codex hooks', async (s) => turnsOf(parseCodexHookTranscript(write(codex(s))))],
  ['OpenClaw archive', async (s) => viaAdapter(openclawAdapter, write(openclaw(s)))],
  ['OpenClaw Gateway archive', viaGateway],
  ['Grok archive', async (s) => viaAdapter(grokAdapter, grok(s))],
  ['Gemini archive', async (s) => viaAdapter(geminiCliAdapter, write(gemini(s), `session-${++seq}.jsonl`))],
  ['OpenClaw compaction file', async (s) => turnsOf(readOpenclawBoundaryTail(write(openclaw(s))))],
  ['OpenClaw compaction events', async (s) => turnsOf(readOpenclawEventsTail(openclaw(s)))],
];

const BEFORE = 'Alice Example prefers window seats.';
const PARAPHRASE = 'Synthetic paraphrase about people sleeping in tents.';
const OWN_WORDS = 'I also want to remember my dentist appointment on Friday.';
const session = (call: string, input: unknown, result: string): Step[] => [
  { user: 'Where do I like to sit?' },
  { assistant: BEFORE },
  { call, input, result },
  { assistant: PARAPHRASE },
  { user: OWN_WORDS },
  { assistant: 'Noted. As that article said, the tents were cold.' },
];

describe.each(LANES)('%s', (_name, read) => {
  test('withholds every reply after a library excerpt and keeps the user and earlier turns', async () => {
    const out = (await read(session('mcp__gbrain__query', { query: 'camps' }, `1 result\n${EXCERPT}`))).join('\n');
    expect(out).toContain(BEFORE);
    expect(out).toContain(OWN_WORDS);
    expect(out).toContain(LIBRARY_REPLY_WITHHELD);
    expect(out).not.toContain(PARAPHRASE);
    expect(out).not.toContain('tents were cold');
    expect(out).not.toContain('Synthetic report of tents');
  });

  test('keeps replies when gbrain searched a library but returned no excerpt', async () => {
    const out = (await read(session('mcp__gbrain__query', { query: 'camps' }, COVERAGE_ONLY))).join('\n');
    expect(out).toContain(PARAPHRASE);
    expect(out).not.toContain(LIBRARY_REPLY_WITHHELD);
  });

  test('keeps replies when the agent only read a file that contains the excerpt format', async () => {
    const out = (await read(session('Read', { file_path: 'test/fixtures/example.txt' }, EXCERPT))).join('\n');
    expect(out).toContain(PARAPHRASE);
    expect(out).not.toContain(LIBRARY_REPLY_WITHHELD);
  });

  test('covers the gbrain CLI run from a shell, and no other shell command', async () => {
    const viaCli = (await read(session('Bash', { command: 'gbrain query "camps" --json' }, EXCERPT))).join('\n');
    expect(viaCli).not.toContain(PARAPHRASE);
    for (const command of ['gbrain --brain host query camps', 'cd /tmp && /usr/local/bin/gbrain --timeout 5s --json search camps', 'bun src/cli.ts query camps', '"gbrain" query camps',
      'set -e\ngbrain --brain host query camps', 'gbrain\tquery camps', 'gbrain \\\n  --json \\\n  query camps', 'echo "$(gbrain recall camps)"',
      'gbrain "--brain" host query camps', 'gbrain "--brain=host" query camps', "gbrain --brain 'my host' --json query camps", 'bash -lc "gbrain \\"--brain\\" \\"my host\\" query camps"', 'gbrain --brain my\\ host "query" camps']) {
      expect((await read(session('Bash', { command }, EXCERPT))).join('\n')).not.toContain(PARAPHRASE);
    }
    expect((await read(session('exec', { command: ['gbrain', 'query', 'camps'] }, EXCERPT))).join('\n')).not.toContain(PARAPHRASE);
    for (const command of ['cd gbrain && rg query test/fixtures', 'rg gbrain test/libraries query.ts', 'cat gbrain/search.txt']) {
      expect((await read(session('Bash', { command, description: 'Look at how gbrain query prints' }, EXCERPT))).join('\n')).toContain(PARAPHRASE);
    }
    const viaCat = (await read(session('Bash', { command: 'cat test/fixtures/example.txt' }, EXCERPT))).join('\n');
    expect(viaCat).toContain(PARAPHRASE);
  });
});

test('Claude Code: a library result moved to a side file still marks the session', async () => {
  const sideDir = join(dir, 'spilled', 'tool-results');
  mkdirSync(sideDir, { recursive: true });
  const side = join(sideDir, 'tu2.txt');
  writeFileSync(side, `${'x'.repeat(4000)}\n${EXCERPT}`);
  const path = write(claude(session('mcp__gbrain__query', { query: 'camps' }, `<persisted-output>\nOutput too large. Full output saved to: ${side}\n</persisted-output>`)), 'spilled.jsonl');
  expect((await viaAdapter(claudeCodeAdapter, path)).join('\n')).not.toContain(PARAPHRASE);
  expect(turnsOf(parseTranscript(path)).join('\n')).not.toContain(PARAPHRASE);
});

test('Claude Code: a side-file path with a space in it is still read', async () => {
  const sideDir = join(dir, 'spilled two', 'tool-results');
  mkdirSync(sideDir, { recursive: true });
  const side = join(sideDir, 'tu 2.txt');
  writeFileSync(side, EXCERPT);
  const path = write(claude(session('mcp__gbrain__query', { query: 'camps' }, `<persisted-output>\nOutput too large. Full output saved to: ${side}\n\nPreview: 1 result\n</persisted-output>`)), 'spilled two.jsonl');
  expect((await viaAdapter(claudeCodeAdapter, path)).join('\n')).not.toContain(PARAPHRASE);
});

describe('output of a gbrain command that keeps running', () => {
  const late = (start: string, notice: string, fetch: { call: string; input: unknown }, command = 'gbrain query camps'): Step[] => [
    { user: 'Where do I like to sit?' },
    { assistant: BEFORE },
    { call: start, input: { command, cmd: command }, result: notice },
    { ...fetch, result: EXCERPT },
    { assistant: PARAPHRASE },
  ];
  test.each([
    ['Codex', codex, 'exec_command', 'Process running with session ID 4821', { call: 'write_stdin', input: { session_id: 4821, chars: '' } }],
    ['Claude Code task', claude, 'Bash', 'Command running in background with ID: b7f21a', { call: 'TaskOutput', input: { task_id: 'b7f21a', block: true } }],
    ['Claude Code task with a letters-only id', claude, 'Bash', 'Command running in background with ID: babcdefgh', { call: 'TaskOutput', input: { task_id: 'babcdefgh', block: true } }],
    ['Claude Code output file', claude, 'Bash', 'Command running in background with ID: b7f21a. Output is being written to: /tmp/tasks/b7f21a.output', { call: 'Read', input: { file_path: '/tmp/tasks/b7f21a.output' } }],
    ['OpenClaw', openclaw, 'exec', 'Command still running (session tidal-reef, pid 912).', { call: 'process', input: { action: 'poll', sessionId: 'tidal-reef' } }],
  ] as const)('%s: fetching it later marks the session', async (_n, build, start, notice, fetch) => {
    const adapter = build === codex ? codexAdapter : build === claude ? claudeCodeAdapter : openclawAdapter;
    const read = async (steps: Step[]) => (await viaAdapter(adapter, write(build(steps)))).join('\n');
    const out = await read(late(start, notice, fetch));
    expect(out).toContain(BEFORE);
    expect(out).not.toContain(PARAPHRASE);
    expect(await read(late(start, notice, fetch, 'cat example.txt'))).toContain(PARAPHRASE);
  });
});

test('Codex 0.153+: a tool run recorded as one finished item marks the session, and an unrelated one does not', async () => {
  const run = (item: object) => write([
    ...codex([{ user: 'Where did people sleep?' }]),
    { type: 'event_msg', timestamp: ts(1), payload: { type: 'item_completed', item: { id: 'item-2', ...item } } },
    ...codex([{ assistant: PARAPHRASE }]).slice(1),
  ]);
  const texts = async (path: string) => [await viaAdapter(codexAdapter, path), turnsOf(parseCodexHookTranscript(path, { checkSkippedForLibraries: true }))];
  for (const item of [
    { type: 'CommandExecution', command: 'gbrain query camps', aggregated_output: EXCERPT },
    { type: 'CommandExecution', command: ['bash', '-lc', 'gbrain query camps'], aggregated_output: EXCERPT },
    { type: 'McpToolCall', server: 'gbrain', tool: 'query', arguments: { query: 'camps' }, result: { content: [{ type: 'text', text: EXCERPT }] } },
  ]) for (const out of await texts(run(item))) expect(out.join('\n')).not.toContain(PARAPHRASE);
  for (const item of [
    { type: 'CommandExecution', command: 'cat test/fixtures/example.txt', aggregated_output: EXCERPT },
    { type: 'McpToolCall', server: 'files', tool: 'read', arguments: { path: 'example.txt' }, result: { content: [{ type: 'text', text: EXCERPT }] } },
  ]) for (const out of await texts(run(item))) expect(out.join('\n')).toContain(PARAPHRASE);
});

test('Claude Code: a path an ordinary answer mentions never costs the session, even when it cannot be resolved', () => {
  mkdirSync(join(dir, 'paths'), { recursive: true });
  const loop = join(dir, 'loop');
  symlinkSync(loop, loop);
  for (const path of [loop, `${dir}/nul\u0000byte`, join(dir, 'paths')]) {
    const file = write(claude([{ call: 'mcp__gbrain__query', input: { query: 'x' }, result: `Dump saved to ${path}` }, { assistant: BEFORE }]), 'paths.jsonl');
    expect(turnsOf(parseTranscript(file)).join('\n')).toContain(BEFORE);
  }
});

test('ids and prose in an ordinary gbrain answer do not mark a later file read or stop the parser', () => {
  mkdirSync(join(dir, 'prose'), { recursive: true });
  const prose = `Gateway did 10 checks. The summary was written to ${'short words '.repeat(60)}`;
  const path = write(claude([
    { call: 'mcp__gbrain__query', input: { query: 'x' }, result: prose },
    { call: 'Read', input: { file_path: 'example.txt', limit: 10 }, result: EXCERPT },
    { assistant: PARAPHRASE },
  ]), 'prose.jsonl');
  expect(turnsOf(parseTranscript(path)).join('\n')).toContain(PARAPHRASE);
  const slashes = write(claude([{ call: 'mcp__gbrain__query', input: {}, result: `written to /${'x'.repeat(5000)}` }, { assistant: BEFORE }]), 'prose.jsonl');
  expect(turnsOf(parseTranscript(slashes)).join('\n')).toContain(BEFORE);
});

test('Claude Code: a bounded read sees a call to a gbrain server registered under another name, however large its record', () => {
  const at = (i: number) => ({ sessionId: 's', entrypoint: 'cli', cwd: '/synthetic', timestamp: ts(i) });
  const calls = [{ type: 'tool_use', id: 'w1', name: 'Write', input: { content: 'z'.repeat(66_000) } }, { type: 'tool_use', id: 'q1', name: 'mcp__brain__query', input: { query: 'camps' } }];
  const result = (id: string, text: string, i: number) => ({ ...at(i), type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text }] }] } });
  const path = write([
    { ...at(0), type: 'assistant', message: { role: 'assistant', content: calls } },
    result('w1', 'v'.repeat(1_300_000), 1),
    result('q1', EXCERPT, 2),
    { ...at(3), type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: PARAPHRASE }] } },
  ]);
  for (const maxBytes of [600, 1200]) expect(turnsOf(parseTranscript(path, { maxBytes, checkSkippedForLibraries: true })).join('\n')).not.toContain(PARAPHRASE);
});

test('OpenClaw: a bounded read and a full read agree on a shell command that only printed a file', () => {
  const filler: Step[] = Array.from({ length: 40 }, (_, i) => ({ user: `filler question ${i} ${'y'.repeat(200)}` }));
  const path = write(openclaw([...session('exec', { command: 'cat example.txt' }, EXCERPT), ...filler, { assistant: PARAPHRASE }]));
  expect(turnsOf(readOpenclawBoundaryTail(path, { maxBytes: 4096 })).join('\n')).toContain(PARAPHRASE);
});

test('Claude Code: a side-file path outside the session folder is never opened', async () => {
  const outside = join(dir, 'outside.txt');
  writeFileSync(outside, EXCERPT);
  const path = write(claude(session('mcp__gbrain__query', { query: 'camps' }, `Full output saved to: ${outside}`)), 'confined.jsonl');
  expect(turnsOf(parseTranscript(path)).join('\n')).toContain(PARAPHRASE);
});

test.each(['claude', 'codex', 'openclaw'] as const)('%s: a tail-only read for memory still sees an excerpt in the skipped beginning', (h) => {
  const filler: Step[] = Array.from({ length: 40 }, (_, i) => ({ user: `filler question ${i} ${'y'.repeat(200)}` }));
  const steps: Step[] = [...session('mcp__gbrain__query', { query: 'camps' }, EXCERPT), ...filler, { assistant: PARAPHRASE }];
  const maxBytes = 4096;
  const out = h === 'claude'
    ? turnsOf(parseTranscript(write(claude(steps)), { maxBytes, checkSkippedForLibraries: true }))
    : h === 'codex'
      ? turnsOf(parseCodexHookTranscript(write(codex(steps)), { maxBytes, checkSkippedForLibraries: true }))
      : turnsOf(readOpenclawBoundaryTail(write(openclaw(steps)), { maxBytes }));
  expect(out.length).toBeGreaterThan(0);
  expect(out.join('\n')).not.toContain(PARAPHRASE);
});

describe('Hermes', () => {
  const read = (sessions: Parameters<typeof hermesDb>[0]) => viaAdapter(hermesAdapter, hermesDb(sessions));

  test('withholds replies after a library excerpt and keeps the user and earlier turns', async () => {
    const out = (await read([{ id: 'h-one', steps: session('mcp_gbrain_query', {}, EXCERPT) }])).join('\n');
    expect(out).toContain(BEFORE);
    expect(out).toContain(OWN_WORDS);
    expect(out).toContain(LIBRARY_REPLY_WITHHELD);
    expect(out).not.toContain(PARAPHRASE);
  });

  test('an excerpt stored without a time withholds every reply, because its place is unknown', async () => {
    const path = hermesDb([{ id: 'h-undated', steps: session('mcp_gbrain_query', {}, EXCERPT) }]);
    const db = new Database(path);
    db.run("UPDATE messages SET timestamp = 0 WHERE role = 'tool'");
    db.close();
    const out = (await viaAdapter(hermesAdapter, path)).join('\n');
    expect(out).toContain(OWN_WORDS);
    expect(out).not.toContain(PARAPHRASE);
  });

  test('keeps replies after a coverage notice or a file read', async () => {
    expect((await read([{ id: 'h-cov', steps: session('mcp_gbrain_query', {}, COVERAGE_ONLY) }])).join('\n')).toContain(PARAPHRASE);
    expect((await read([{ id: 'h-file', steps: session('read_file', {}, EXCERPT) }])).join('\n')).toContain(PARAPHRASE);
  });

  test('a session that continues a marked one starts marked, and its sibling does not', async () => {
    const out = (await read([
      { id: 'h-parent', steps: session('mcp_gbrain_query', {}, EXCERPT) },
      { id: 'h-child', parent: 'h-parent', steps: [{ user: 'Carry on.' }, { assistant: 'Synthetic child paraphrase.' }] },
      { id: 'h-other', steps: [{ user: 'New topic.' }, { assistant: 'Synthetic unrelated answer.' }] },
    ])).join('\n');
    expect(out).toContain('Carry on.');
    expect(out).not.toContain('Synthetic child paraphrase.');
    expect(out).toContain('Synthetic unrelated answer.');
  });
});

test.each(['claude', 'codex'] as const)('%s: tool arguments after an excerpt are blanked for the Memorable receipt, earlier ones are kept', (h) => {
  const steps: Step[] = [
    { call: 'Write', input: { file_path: 'notes.md', content: 'Synthetic note from before.' }, result: 'ok' },
    ...session('mcp__gbrain__query', { query: 'camps' }, EXCERPT),
    { call: 'Write', input: { file_path: 'camps.md', content: PARAPHRASE }, result: 'ok' },
  ];
  const opts = { collectToolCalls: true, checkSkippedForLibraries: true };
  const parsed = h === 'claude' ? parseTranscript(write(claude(steps)), opts) : parseCodexHookTranscript(write(codex(steps)), opts);
  const json = JSON.stringify(parsed.toolCalls);
  expect(parsed.toolCalls.map((c) => c.name)).toEqual(['Write', 'mcp__gbrain__query', 'Write']);
  expect(json).toContain('Synthetic note from before.');
  expect(json).not.toContain(PARAPHRASE);
});
