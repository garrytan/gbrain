import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fenceLibraryExcerpt } from '../../src/core/libraries/envelope.ts';
import { LIBRARY_REPLY_WITHHELD, LibraryMarkTracker } from '../../src/core/libraries/session-mark.ts';
import { parseTranscript, type ParsedTranscript } from '../../src/core/transcripts/claude-code-jsonl.ts';
import { claudeCodeAdapter } from '../../src/core/transcripts/claude-code.ts';
import { chatgptExportAdapter } from '../../src/core/transcripts/chatgpt-export.ts';
import { claudeExportAdapter } from '../../src/core/transcripts/claude-export.ts';
import { codexAdapter } from '../../src/core/transcripts/codex.ts';
import { parseCodexHookTranscript } from '../../src/core/transcripts/codex-hook-lane.ts';
import { archiveMessageId } from '../../src/core/transcripts/archive-message-id.ts';
import { geminiCliAdapter } from '../../src/core/transcripts/gemini-cli.ts';
import { grokAdapter } from '../../src/core/transcripts/grok.ts';
import { hermesAdapter } from '../../src/core/transcripts/hermes.ts';
import { openclawGatewayReader } from '../../src/core/transcripts/openclaw-gateway.ts';
import { openclawAdapter } from '../../src/core/transcripts/openclaw.ts';
import { readOpenclawBoundaryTail, readOpenclawEventsTail, renderSegmentText } from '../../src/core/context/corpus-segments.ts';
import { redactSession } from '../../src/core/transcripts/render.ts';
import { mergeMessageVoiceMetadata, type ParsedSession, type TranscriptAdapter } from '../../src/core/transcripts/types.ts';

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

async function gatewaySessions(steps: Step[]): Promise<ParsedSession[]> {
  const messages = openclaw(steps).slice(1).map((e, i) => ({ ...(e as { message: object }).message, timestamp: Date.UTC(2026, 0, 2, 3, 4, i), __openclaw: { id: `gw${i}` } }));
  const key = 'agent:dev:synthetic';
  const transport = { call: async (method: string) => method === 'sessions.list'
    ? { sessions: [{ key, sessionId: 'synthetic-gateway', agentId: 'dev', kind: 'direct', updatedAt: Date.UTC(2026, 0, 2, 3, 5) }], hasMore: false }
    : { sessionKey: key, sessionId: 'synthetic-gateway', messages, hasMore: false } };
  const convs = await openclawGatewayReader({ transport }).list({});
  return convs.map((c) => c.session);
}
async function sessionsOf(adapter: TranscriptAdapter, path: string): Promise<ParsedSession[]> {
  const out: ParsedSession[] = [];
  for await (const s of adapter.parse(path)) out.push(s);
  return out;
}
const spoken = (sessions: ParsedSession[]) => sessions.flatMap((s) => s.messages.map((m) => `${m.role}: ${m.text}`));
const viaGateway = async (steps: Step[]) => spoken(await gatewaySessions(steps));
const viaAdapter = async (adapter: TranscriptAdapter, path: string) => spoken(await sessionsOf(adapter, path));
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

  test('a user message with their own words after an excerpt that never closes is saved whole', async () => {
    const opened = EXCERPT.slice(0, EXCERPT.indexOf('Synthetic report of tents') + 'Synthetic report'.length);
    const out = (await read([
      { user: 'Where do I like to sit?' },
      { assistant: BEFORE },
      { user: `Can you check this for me?\n${opened}\n\n${OWN_WORDS}` },
      { assistant: PARAPHRASE },
      { user: 'And my sister moves on Monday.' },
    ])).join('\n');
    expect(out).toContain('Can you check this for me?');
    expect(out).toContain('Synthetic report');
    expect(out).toContain(OWN_WORDS);
    expect(out).toContain('And my sister moves on Monday.');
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

  test('keeps replies when a filtered gbrain command only mentions library evidence or finds none', async () => {
    for (const [command, printed] of [
      ['gbrain query "how does library_evidence work" | head -20', 'Alice Example wrote a note about it.'],
      ["gbrain search --limit 5 'library_evidence and library_cite' 2>&1 | tail -3", 'Alice Example wrote a note about it.'],
      ["gbrain query \"camps\" --json | jq '.library_evidence'", 'null'],
      ["gbrain query camps --json | jq '{results, library_evidence}'", '{\n  "results": [{"slug": "notes/camps"}],\n  "library_evidence": null\n}'],
      ['gbrain query camps --json | grep library_evidence', ''],
      ['gbrain library cite cit:v1:none:0123456789abcdef:x:y 2>&1 | head -5', 'Error [library_citation_not_found]: No authorized reference library citation matched that ID.'],
    ] as const) {
      const out = (await read(session('Bash', { command }, printed))).join('\n');
      expect([command, out.includes(PARAPHRASE), out.includes(LIBRARY_REPLY_WITHHELD)]).toEqual([command, true, false]);
    }
    for (const [command, printed] of [
      ['gbrain query "how does library_evidence work" --json | jq -r .library_evidence.items[0].excerpt', 'In tents.'],
      ['gbrain query "camps" --json > out.json; jq .library_evidence out.json', 'In tents.'],
      ['gbrain library cite cit:v1:camp-news:0123456789abcdef:x:y | tail -1', 'In tents.'],
      ["gbrain call library_cite '{}' | tail -1", 'In tents.'],
      ['python3 -c \'import os; print(os.popen("gbrain query camps --json | cat").read().split("library_evidence")[1])\'', 'In tents.'],
    ] as const) {
      const out = (await read(session('Bash', { command }, printed))).join('\n');
      expect([command, out.includes(PARAPHRASE)]).toEqual([command, false]);
    }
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

describe('Gemini CLI: a chat that compressed itself', () => {
  const HEAD = { sessionId: 'abcd1234-1111-4222-8333-444455556666', projectHash: 'synthetic', startTime: ts(0) };
  const say = (id: string, sec: number, type: 'user' | 'gemini', content: string) => ({ id, timestamp: ts(sec), type, content });
  const cite = <T extends object>(message: T, output?: string) => ({ ...message, toolCalls: [{ id: 't1', name: 'gbrain__library_cite', args: { citation: 'c' }, ...(output ? { result: [{ functionResponse: { id: 't1', name: 'gbrain__library_cite', response: { output } } }] } : {}) }] });
  const early = [say('m1', 1, 'user', 'Who owns the roadmap?'), say('m2', 2, 'gemini', 'Alice owns it.'), say('m3', 3, 'user', 'What does the archive say?'),
    say('m4', 4, 'gemini', 'Let me look.'), say('m5', 5, 'user', 'And the year?'), say('m6', 6, 'gemini', 'It was 1906.')];
  const next = [say('n1', 31, 'user', 'Thanks.'), say('n2', 32, 'gemini', 'The tents stood in the park.')];
  const copies = [say('s1', 20, 'user', '<state_snapshot>\nTents.\n</state_snapshot>'), say('a1', 20, 'gemini', 'Got it. Thanks for the additional context!'),
    ...early.slice(3).map((m) => ({ ...m, id: `c${m.id}`, timestamp: ts(20) }))];
  const chat = (output?: string) => early.map((m) => (m.id === 'm4' ? cite(m, output) : m));
  const compress = (history: object[]) => [...history, { $patch: { removeIds: early.map((m) => m.id) } }, { $set: { lastUpdated: ts(20) } }];
  const read = async (records: object[]) => (await sessionsOf(geminiCliAdapter, write([HEAD, ...records], `session-${++seq}.jsonl`)))[0]!;
  const KEPT = ['user: Who owns the roadmap?', 'assistant: Alice owns it.', 'user: What does the archive say?'];
  const OMITTED = `assistant: ${LIBRARY_REPLY_WITHHELD}`;

  test('withholds later replies when only a copy of the tool call, or a list, holds the excerpt', async () => {
    const answered = copies.map((m) => (m.id === 'cm4' ? cite(m, EXCERPT) : m));
    const waiting = copies.map((m) => (m.id === 'cm4' ? cite(m) : m));
    for (const log of [
      [...chat(), ...compress(answered), ...next],
      [...chat(), ...compress(waiting), answered[2]!, { $set: { lastUpdated: ts(21) } }, ...next],
      [...chat(), { $set: { messages: answered } }, ...next],
      [...chat(), { $set: { messages: chat(EXCERPT) } }, ...next],
    ]) expect(spoken([await read(log)])).toEqual([...KEPT, OMITTED, 'user: And the year?', OMITTED, 'user: Thanks.', OMITTED]);
    expect(spoken([await read([...chat(), ...compress(waiting), ...next])])).not.toContain(OMITTED);
  });

  test('keeps the replies after the user rewinds past the excerpt', async () => {
    expect(spoken([await read([...chat(EXCERPT), { $rewindTo: 'm3' }, ...next])])).toEqual([...KEPT.slice(0, 2), 'user: Thanks.', `assistant: ${next[1]!.content}`]);
  });

  test('withholds an answer whose tool call says nothing and has its result only in the history written anew', async () => {
    const silent = early.map((m) => (m.id === 'm4' ? cite({ ...m, content: '' }) : m));
    const response = { id: 'f4', timestamp: ts(20), type: 'user', content: [{ functionResponse: { id: 't1', name: 'gbrain__library_cite', response: { output: EXCERPT } } }] };
    const call = cite({ ...copies[2]!, content: '' });
    for (const middle of [[cite(call, EXCERPT)], [call, response]]) {
      const history = [...copies.slice(0, 2), ...middle, ...copies.slice(3)];
      for (const log of [[...silent, ...compress(history), ...next], [...silent, { $set: { messages: history } }, ...next]])
        expect(spoken([await read(log)])).toEqual([...KEPT, 'user: And the year?', OMITTED, 'user: Thanks.', OMITTED]);
    }
  });

  test('withholds two answers in a row when the result is only in a history that joins them', async () => {
    const told = [...early.slice(0, 3), cite({ ...early[3]!, content: '' }), early[5]!, say('m7', 7, 'gemini', 'It was in May.')];
    const history = [...copies.slice(0, 2), cite({ ...copies[2]!, content: '' }, EXCERPT), say('j1', 20, 'gemini', 'It was 1906.\nIt was in May.')];
    for (const log of [[...told, ...compress(history)], [...told, { $set: { messages: history } }]]) {
      const got = spoken([await read([...log, ...next])]);
      expect(got.slice(0, 5)).toEqual([...KEPT, OMITTED, OMITTED]);
      expect(got.join()).not.toMatch(/1906|May|tents/);
    }
  });

  test('withholds the answer when the result is only in a copy whose text differs from the call', async () => {
    const [full, short] = ['I will look in the archive.', 'I will look …'];
    for (const [original, copy] of [[full, short], ['', full]] as const) {
      const told = [...early.slice(0, 3), cite({ ...early[3]!, content: original }), early[5]!];
      const history = [...copies.slice(0, 2), cite({ ...copies[2]!, content: copy }, EXCERPT), copies.at(-1)!];
      for (const log of [[...told, ...compress(history)], [...told, { $set: { messages: history } }]]) {
        const got = spoken([await read([...log, ...next])]);
        expect(got.filter((line) => line.startsWith('user'))).toEqual([KEPT[0]!, KEPT[2]!, 'user: Thanks.']);
        expect(got.join()).not.toMatch(/1906|tents/);
      }
    }
  });

  test('keeps withholding after a rewind to the copy of a later tool call that has nothing to do with the library', async () => {
    const file = { ...say('m8', 8, 'gemini', ''), toolCalls: [{ id: 't2', name: 'read_file', args: {}, result: [{ functionResponse: { id: 't2', name: 'read_file', response: { output: '' } } }] }] };
    const told = [...early.slice(0, 3), cite({ ...early[3]!, content: '' }, EXCERPT), file, say('m9', 9, 'gemini', 'The file is empty.')];
    const history = [...copies.slice(0, 2), { ...file, id: 'c8', timestamp: ts(20) }, say('c9', 20, 'gemini', 'The file is empty.')];
    for (const log of [[...told, ...history, { $patch: { removeIds: told.map((m) => m.id) } }, { $set: { lastUpdated: ts(20) } }], [...told, { $set: { messages: history } }]])
      expect(spoken([await read([...log, { $rewindTo: 'c8' }, ...next])])).toEqual([...KEPT, 'user: Thanks.', OMITTED]);
  });

  test('keeps the replies after the user rewinds past the copy of a tool call that says nothing', async () => {
    const silent = early.map((m) => (m.id === 'm4' ? cite({ ...m, content: '' }, EXCERPT) : m));
    const history = [...copies.slice(0, 2), cite({ ...copies[2]!, content: '' }, EXCERPT), ...copies.slice(3)];
    for (const gone of [[], ['m5', 'cm5']]) {
      const [chat, copied] = [silent, history].map((list) => list.filter((m) => !gone.includes(m.id))) as [object[], object[]];
      for (const log of [[...chat, ...compress(copied)], [...chat, { $set: { messages: copied } }]])
        expect(spoken([await read([...log, { $rewindTo: 's1' }, ...next])])).toEqual([...KEPT, 'user: Thanks.', `assistant: ${next[1]!.content}`]);
    }
  });

  test('a saved day may lose what a rewind took back, and an earlier version of a reply from before the excerpt', async () => {
    const id = (text: string, sec: number) => archiveMessageId({ role: 'assistant', timestamp: ts(sec), text });
    for (const log of [[...chat(EXCERPT), { $rewindTo: 'm3' }], [...chat(EXCERPT), ...compress(copies), { $rewindTo: 's1' }], [...chat(), ...compress(copies.map((m) => (m.id === 'cm4' ? cite(m, EXCERPT) : m))), { $rewindTo: 's1' }]]) {
      const { filteredMessageIds } = await read([...log, ...next]);
      for (const text of [LIBRARY_REPLY_WITHHELD, 'It was 1906.']) expect(filteredMessageIds).toContain(id(text, 6));
    }
    const revised = await read([early[0]!, { ...early[1]!, content: 'Alice' }, ...chat(EXCERPT).slice(1), ...next]);
    expect(revised.filteredMessageIds).toContain(id('Alice', 2));
  });

  test('a saved day may lose the placeholder of a copy, never a reply it holds in full', async () => {
    const { filteredMessageIds } = await read([...chat(EXCERPT), ...compress(copies), ...next]);
    const id = (text: string, sec: number) => archiveMessageId({ role: 'assistant', timestamp: ts(sec), text });
    expect(filteredMessageIds).toContain(id(LIBRARY_REPLY_WITHHELD, 20));
    for (const m of [...early, ...copies.slice(2), ...next]) if (m.type === 'gemini') expect(filteredMessageIds).not.toContain(id(m.content, Number(m.timestamp.slice(17, 19))));
  });

  test('withholds what the call itself said when a copy with other text holds the result, as when the call does', async () => {
    const told = (output?: string) => [...early.slice(0, 3), cite({ ...early[3]!, content: 'In 1906, people slept in tents.' }, output), early[4]!];
    const history = [...copies.slice(0, 2), cite({ ...copies[2]!, content: 'In 1906 …' }, EXCERPT), copies[3]!];
    expect(spoken([await read(told(EXCERPT))]).slice(0, 4)).toEqual([...KEPT, OMITTED]);
    for (const log of [[...told(), ...compress(history)], [...told(), { $set: { messages: history } }]]) {
      const got = spoken([await read([...log, ...next])]);
      expect(got.slice(0, 5)).toEqual([...KEPT, OMITTED, 'user: And the year?']);
      expect(got.join()).not.toMatch(/1906|tents/);
    }
  });

  test('keeps the replies after a rewind past a spoken library call that was copied without its text', async () => {
    const history = [...copies.slice(0, 2), cite({ ...copies[2]!, content: '' }, EXCERPT), ...copies.slice(3)];
    for (const log of [[...chat(EXCERPT), ...compress(history)], [...chat(EXCERPT), { $set: { messages: history } }]])
      expect(spoken([await read([...log, { $rewindTo: 'cm4' }, ...next])])).toEqual([...KEPT, 'user: Thanks.', `assistant: ${next[1]!.content}`]);
  });

  test('withholds the answer when the user takes back the copy that held the result, and the call stays', async () => {
    for (const [said, copied] of [['', 'Checked.'], ['In 1906, people slept in tents.', 'In 1906 …']] as const) {
      const told = [...early.slice(0, 3), cite({ ...early[3]!, content: said }), early[5]!];
      const history = [...copies.slice(0, 2), cite({ ...copies[2]!, content: copied }, EXCERPT), copies.at(-1)!];
      for (const log of [[...told, ...compress(history)], [...told, { $set: { messages: history } }]])
        for (const to of ['s1', 'cm4']) expect(spoken([await read([...log, { $rewindTo: to }, ...next])]).join()).not.toMatch(/1906|tents/);
    }
  });

  test('a call that shares only its id with a library call says nothing about the library', async () => {
    const other = { ...early[1]!, toolCalls: [{ id: 't1', name: 'read_file', args: {} }] };
    const told = [early[0]!, other, early[2]!, early[3]!];
    const history = [...copies.slice(0, 2), { ...early[2]!, id: 'c3', timestamp: ts(20) }, { ...early[3]!, id: 'c4', timestamp: ts(20) }];
    const later = [early[4]!, cite(early[5]!, EXCERPT)].map((m) => ({ ...m, id: `x${m.id}`, timestamp: ts(25) }));
    for (const log of [[...told, ...compress(history)], [...told, { $set: { messages: history } }]])
      expect(spoken([await read([...log, ...later])])).toEqual([...KEPT, 'assistant: Let me look.', 'user: And the year?', OMITTED]);
  });

  test('withholds the answer when a call the user took back had the same id as the library call', async () => {
    const taken = { ...early[3]!, toolCalls: [{ id: 't1', name: 'read_file', args: {} }] };
    const told = [...early.slice(0, 3), taken, { $rewindTo: 'm4' }, cite({ ...say('n4', 5, 'gemini', '') }), say('n6', 6, 'gemini', 'It was 1906.')];
    const history = [...copies.slice(0, 2), cite(say('cn4', 20, 'gemini', 'Checked.'), EXCERPT), say('cn6', 20, 'gemini', 'It was 1906.')];
    for (const log of [[...told, ...history, { $patch: { removeIds: ['m1', 'm2', 'm3', 'n4', 'n6'] } }, { $set: { lastUpdated: ts(20) } }], [...told, { $set: { messages: history } }]])
      expect(spoken([await read([...log, ...next])]).join()).not.toMatch(/1906|tents/);
  });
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

  /** Changes the stored rows, then says whether the reply after the excerpt was kept. */
  const afterEdit = async (path: string, ...sql: string[]) => {
    const db = new Database(path);
    for (const q of sql) db.run(q);
    db.close();
    return (await viaAdapter(hermesAdapter, path)).join('\n');
  };

  test('an excerpt marks the session whatever tool the row names, and on stores without tool columns', async () => {
    const store = () => hermesDb([{ id: 'h-tool', steps: session('mcp_gbrain_query', {}, EXCERPT) }]);
    expect(await afterEdit(store(), 'UPDATE messages SET tool_name = NULL')).not.toContain(PARAPHRASE);
    expect(await afterEdit(store(), "UPDATE messages SET tool_name = 'execute_code' WHERE role = 'tool'")).not.toContain(PARAPHRASE);
    expect(await afterEdit(store(), 'ALTER TABLE messages DROP COLUMN tool_name', 'ALTER TABLE messages DROP COLUMN tool_call_id')).not.toContain(PARAPHRASE);
    expect(await afterEdit(store(), "UPDATE messages SET tool_name = 'read_file' WHERE role = 'tool'")).toContain(PARAPHRASE);
  });

  test('a result Hermes moved to its spillover folder marks the session, and a path elsewhere is never opened', async () => {
    const spill = join(dir, 'cache', 'spillover');
    mkdirSync(spill, { recursive: true });
    writeFileSync(join(spill, 'call_1.txt'), `${'x'.repeat(4000)}\n${EXCERPT}`);
    writeFileSync(join(spill, 'call_2.txt'), 'Nothing from a library.');
    writeFileSync(join(dir, 'elsewhere.txt'), EXCERPT);
    const moved = (path: string) => `<persisted-output>\nThis tool result was too large.\nFull output saved to: ${path}\nUse the read_file tool.\n\nPreview (first 5 chars):\nxxxxx\n</persisted-output>`;
    const kept = async (path: string) => (await read([{ id: 'h-spill', steps: session('mcp_gbrain_query', {}, moved(path)) }])).join('\n').includes(PARAPHRASE);
    expect(await kept(join(spill, 'call_1.txt'))).toBe(false);
    expect(await kept(join(spill, 'call_2.txt'))).toBe(true);
    expect(await kept(join(dir, 'elsewhere.txt'))).toBe(true);
  });

  test('reading a moved result back marks the session when the store records its calls', async () => {
    const gone = '/hermes/cache/spillover/call_9.txt';
    const path = hermesDb([{ id: 'h-back', steps: [
      { user: 'Where did people sleep?' }, { assistant: BEFORE },
      { call: 'mcp_gbrain_query', input: {}, result: `Full output saved to: ${gone}` },
      { assistant: 'Reading the saved result.' },
      { call: 'read_file', input: {}, result: EXCERPT },
      { assistant: PARAPHRASE },
    ] }]);
    const call = (file: string) => JSON.stringify([{ id: 'h4', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: file }) } }]);
    const setCalls = (file: string) => `UPDATE messages SET tool_calls = '${call(file)}' WHERE content = 'Reading the saved result.'`;
    expect(await afterEdit(path, 'ALTER TABLE messages ADD COLUMN tool_calls TEXT', setCalls('example.txt'))).toContain(PARAPHRASE);
    expect(await afterEdit(path, setCalls(gone))).not.toContain(PARAPHRASE);
  });

  test('a shell command that filters what gbrain found in a library marks the session although its output is never read', async () => {
    const path = hermesDb([{ id: 'h-filter', steps: [{ user: 'Where did people sleep?' }, { assistant: 'Looking it up.' }, { call: 'terminal', input: {}, result: 'In tents.' }, { assistant: PARAPHRASE }] }]);
    const calls = JSON.stringify([{ id: 'h2', type: 'function', function: { name: 'terminal', arguments: JSON.stringify({ command: 'gbrain query camps --json | jq -r .library_evidence.items[0].excerpt' }) } }]);
    expect(await afterEdit(path, 'ALTER TABLE messages ADD COLUMN tool_calls TEXT', `UPDATE messages SET tool_calls = '${calls}' WHERE content = 'Looking it up.'`)).not.toContain(PARAPHRASE);
  });

  test('withholding a reply that carries prose and a filtered library command keeps every user turn and never writes to the store', async () => {
    const path = hermesDb([{ id: 'h-prose', steps: [{ user: 'Where did people sleep?' }, { assistant: 'Looking it up.' }, { call: 'terminal', input: {}, result: 'In tents.' }, { user: OWN_WORDS }, { assistant: PARAPHRASE }, { user: 'And my sister moves on Monday.' }] }]);
    const calls = JSON.stringify([{ id: 'h2', type: 'function', function: { name: 'terminal', arguments: JSON.stringify({ command: 'gbrain query camps --json | jq -r .library_evidence.items[0].excerpt' }) } }]);
    await afterEdit(path, 'ALTER TABLE messages ADD COLUMN tool_calls TEXT', `UPDATE messages SET tool_calls = '${calls}' WHERE content = 'Looking it up.'`);
    const before = readFileSync(path);
    const out = (await viaAdapter(hermesAdapter, path)).join('\n');
    expect(out).toContain('Where did people sleep?');
    expect(out).toContain(OWN_WORDS);
    expect(out).toContain('And my sister moves on Monday.');
    expect(out).not.toContain(PARAPHRASE);
    expect(readFileSync(path).equals(before)).toBe(true);
    const db = new Database(path, { readonly: true });
    expect(db.query('SELECT content FROM messages WHERE content = ?').all(PARAPHRASE)).toHaveLength(1);
    db.close();
  });

  test('a filtered gbrain command that found nothing in a library keeps the replies', async () => {
    const path = hermesDb([{ id: 'h-none', steps: [{ user: 'Where did people sleep?' }, { assistant: 'Looking it up.' }, { call: 'terminal', input: {}, result: '{"output": "null", "exit_code": 0, "error": null}' }, { assistant: PARAPHRASE }] }]);
    const calls = JSON.stringify([{ id: 'h2', type: 'function', function: { name: 'terminal', arguments: JSON.stringify({ command: 'gbrain query camps --json | jq .library_evidence' }) } }]);
    expect(await afterEdit(path, 'ALTER TABLE messages ADD COLUMN tool_calls TEXT', `UPDATE messages SET tool_calls = '${calls}' WHERE content = 'Looking it up.'`)).toContain(PARAPHRASE);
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

test.each([
  ['./gbrain-linux-x64 query camps', false], ['/opt/gbrain-darwin-arm64 --json search camps', false], ['C:\\\\tools\\\\gbrain.exe query camps', false], ['"gbrain-windows-x64.exe" recall camps', false],
  ['cat gbrain-linux-x64.log query camps', true], ['gbrain-evals query camps', true],
])('a downloaded release binary counts as gbrain: %s', async (command, kept) => {
  expect((await viaAdapter(claudeCodeAdapter, write(claude(session('Bash', { command }, EXCERPT))))).join('\n').includes(PARAPHRASE)).toBe(kept);
});

test.each([
  ['gbrain query camps --libraries sf-call-1906 --json | jq -r ".x"', false],
  ['gbrain library cite cit:v1:sf-call-1906:0123456789abcdef:newspaper-ocr:x#raw_bytes=0-1 | head -5', false],
  ['gbrain query camps --json | jq .library_evidence', false],
  ['gbrain query camps --libraries sf-call-1906 > out.json', false],
  ['gbrain query camps --libraries sf-call-1906 2>&1', true],
  ['gbrain query camps --json | jq -r .results[0].slug', true],
  ['gbrain library status sf-call-1906 | grep Cache', true],
  ['rg --libraries sf-call-1906 | head', true],
])('output of a filtered gbrain command has no excerpt marks, so the command decides: %s', async (command, kept) => {
  expect((await viaAdapter(claudeCodeAdapter, write(claude(session('Bash', { command }, 'People slept in tents.'))))).join('\n').includes(PARAPHRASE)).toBe(kept);
});

describe('titles the harness writes from the conversation', () => {
  const TITLE = 'Tent camps in the park';
  const metaOf = async (adapter: TranscriptAdapter, path: string) => { for await (const s of adapter.parse(path)) return s.meta; };
  const grokStore = (result: string) => {
    const p = grok(session('mcp__gbrain__query', {}, result));
    writeFileSync(join(p, '..', 'summary.json'), JSON.stringify({ generated_title: TITLE, created_at: ts(0) }));
    return p;
  };
  const hermesStore = (result: string) => {
    const p = hermesDb([{ id: 'h-title', steps: session('mcp_gbrain_query', {}, result) }]);
    const db = new Database(p);
    db.run('UPDATE sessions SET title = ?, display_name = ?', [TITLE, TITLE]);
    db.close();
    return p;
  };
  const claudeAi = (result: string) => {
    const p = join(dir, `claude${++seq}.json`);
    writeFileSync(p, JSON.stringify([{ uuid: 'c-1', name: TITLE, created_at: ts(0), chat_messages: [
      { uuid: 'm1', sender: 'human', text: OWN_WORDS, created_at: ts(0), content: [{ type: 'text', text: OWN_WORDS }] },
      { uuid: 'm2', sender: 'assistant', text: PARAPHRASE, created_at: ts(1), content: [{ type: 'tool_use', id: null, name: 'query', input: {} }, { type: 'tool_result', name: 'query', content: [{ type: 'text', text: result }] }, { type: 'text', text: PARAPHRASE }] },
    ] }]));
    return p;
  };
  const chatgpt = (result: string) => {
    const p = join(dir, `chatgpt${++seq}.json`);
    const node = (id: string, parent: string | null, role: string, text: string, i: number, name?: string) => ({ id, parent, children: [], message: { author: { role, name }, create_time: 1767323000 + i, content: { content_type: 'text', parts: [text] } } });
    writeFileSync(p, JSON.stringify([{ title: TITLE, create_time: 1767323000, conversation_id: 'g-1', current_node: 'c', mapping: { a: node('a', null, 'user', OWN_WORDS, 0), b: node('b', 'a', 'tool', result, 1, 'gbrain.query'), c: node('c', 'b', 'assistant', PARAPHRASE, 2) } }]));
    return p;
  };
  test.each([['Grok', grokAdapter, grokStore], ['Hermes', hermesAdapter, hermesStore], ['Claude.ai export', claudeExportAdapter, claudeAi], ['ChatGPT export', chatgptExportAdapter, chatgpt]] as const)(
    '%s: left out after an excerpt, kept otherwise, like the reply', async (_n, adapter, store) => {
      const marked = store(EXCERPT);
      expect(JSON.stringify(await metaOf(adapter, marked))).not.toContain(TITLE);
      expect((await viaAdapter(adapter, marked)).join('\n')).toContain(OWN_WORDS);
      expect((await viaAdapter(adapter, marked)).join('\n')).not.toContain(PARAPHRASE);
      const plain = store(COVERAGE_ONLY);
      expect((await metaOf(adapter, plain))?.title).toBe(TITLE);
      expect((await viaAdapter(adapter, plain)).join('\n')).toContain(PARAPHRASE);
    });
});

describe('the secret scan reads withheld text', () => {
  const SECRET = 'q7Rk2ZpX9vLm4TnB8sWc';
  const HARNESS_SESSIONS: Array<[string, (steps: Step[]) => Promise<ParsedSession[]>]> = [
    ['Claude Code', async (s) => sessionsOf(claudeCodeAdapter, write(claude(s)))],
    ['Codex', async (s) => sessionsOf(codexAdapter, write(codex(s)))],
    ['OpenClaw', async (s) => sessionsOf(openclawAdapter, write(openclaw(s)))],
    ['OpenClaw Gateway', gatewaySessions],
    ['Grok', async (s) => sessionsOf(grokAdapter, grok(s))],
    ['Gemini', async (s) => sessionsOf(geminiCliAdapter, write(gemini(s), `session-${++seq}.jsonl`))],
    ['Hermes', async (s) => sessionsOf(hermesAdapter, hermesDb([{ id: `h-secret-${++seq}`, steps: s }]))],
    ['Claude.ai export', async (s) => {
      const p = join(dir, `claude${++seq}.json`);
      writeFileSync(p, JSON.stringify([{ uuid: 'c-1', name: 'x', created_at: ts(0), chat_messages: s.map((step, i) => {
        const at = { uuid: `m${i}`, created_at: ts(i) };
        if ('user' in step) return { ...at, sender: 'human', text: step.user };
        if ('assistant' in step) return { ...at, sender: 'assistant', text: step.assistant };
        return { ...at, sender: 'assistant', text: '', content: [{ type: 'tool_use', id: `t${i}`, name: step.call, input: step.input }, { type: 'tool_result', tool_use_id: `t${i}`, name: step.call, content: [{ type: 'text', text: step.result }] }] };
      }) }]));
      return sessionsOf(claudeExportAdapter, p);
    }],
    ['ChatGPT export', async (s) => {
      const p = join(dir, `chatgpt${++seq}.json`);
      const mapping = Object.fromEntries(s.map((step, i) => {
        const [role, text] = 'user' in step ? ['user', step.user] : 'assistant' in step ? ['assistant', step.assistant] : ['tool', step.result];
        return [`n${i}`, { parent: i ? `n${i - 1}` : null, message: { author: { role, ...('call' in step ? { name: step.call } : {}) }, create_time: 1767323000 + i, content: { content_type: 'text', parts: [text] } } }];
      }));
      writeFileSync(p, JSON.stringify([{ title: 'x', create_time: 1767323000, conversation_id: `g-${seq}`, current_node: `n${s.length - 1}`, mapping }]));
      return sessionsOf(chatgptExportAdapter, p);
    }],
  ];
  const redacted = (sessions: ParsedSession[]) => sessions.map((s) => redactSession(s, { patterns: [] }));
  const steps = (result: string, reply: string, answer: string): Step[] =>
    [{ user: 'Look it up.' }, { call: 'mcp__gbrain__query', input: { query: 'camps' }, result }, { assistant: reply }, { user: answer }];

  describe.each(HARNESS_SESSIONS)('%s', (_name, read) => {
    test.each([
      ['password', `Password: ${SECRET}`, `The last one was ${SECRET}.`, SECRET, 0],
      ['bearer token', `curl -H "Authorization: Bearer ${SECRET}${SECRET}"`, `I used ${SECRET}${SECRET} before.`, SECRET, 0],
      ['trailing label', 'Now type your password:', 'hunter2camp', 'hunter2camp', 1],
    ])('%s', async (_what, reply, answer, secret, count) => {
      const [out] = redacted(await read(steps(EXCERPT, reply, answer)));
      expect(out!.session.messages.map((m) => m.text)).toContain(LIBRARY_REPLY_WITHHELD);
      expect(JSON.stringify(out)).not.toContain(secret);
      expect(out!.session.messages.at(-1)!.text).toContain('<REDACTED:');
      expect(out!.redactionCount).toBe(count);
    });

    test('a conversation without library text is saved as before', async () => {
      const [out] = redacted(await read(steps(COVERAGE_ONLY, `Password: ${SECRET}`, `The last one was ${SECRET}, for tents.`)));
      expect(out!.session.messages.map((m) => m.text).filter((t) => !t.startsWith('[tool'))).toEqual(['Look it up.', 'Password: <REDACTED:high_entropy_assignment>', 'The last one was <REDACTED:high_entropy_assignment>, for tents.']);
      expect(out!.redactionCount).toBe(1);
    });
  });

  test.each(['Grok', 'Hermes', 'Claude.ai export', 'ChatGPT export'])('%s: title', async (name) => {
    const title = `Password: ${SECRET}`;
    const s = steps(EXCERPT, PARAPHRASE, `The last one was ${SECRET}.`);
    let session: ParsedSession | undefined;
    if (name === 'Grok') {
      const p = grok(s);
      writeFileSync(join(p, '..', 'summary.json'), JSON.stringify({ generated_title: title, created_at: ts(0) }));
      [session] = await sessionsOf(grokAdapter, p);
    } else if (name === 'Hermes') {
      const p = hermesDb([{ id: 'h-secret-title', steps: s }]);
      const db = new Database(p);
      db.run('UPDATE sessions SET title = ?', [title]);
      db.close();
      [session] = await sessionsOf(hermesAdapter, p);
    } else {
      const adapter = name === 'ChatGPT export' ? chatgptExportAdapter : claudeExportAdapter;
      const p = join(dir, `title${++seq}.json`);
      const conv = name === 'ChatGPT export'
        ? { title, conversation_id: 'g-t', create_time: 1767323000, current_node: 'b', mapping: {
          a: { message: { author: { role: 'tool', name: 'gbrain.query' }, create_time: 1767323000, content: { content_type: 'text', parts: [EXCERPT] } } },
          b: { parent: 'a', message: { author: { role: 'user' }, create_time: 1767323001, content: { content_type: 'text', parts: [`The last one was ${SECRET}.`] } } } } }
        : { uuid: 'c-t', name: title, created_at: ts(0), chat_messages: [
          { sender: 'assistant', created_at: ts(1), text: '', content: [{ type: 'tool_use', id: 'a', name: 'query', input: {} }, { type: 'tool_result', tool_use_id: 'a', name: 'query', content: [{ type: 'text', text: EXCERPT }] }] },
          { sender: 'human', created_at: ts(2), text: `The last one was ${SECRET}.` }] };
      writeFileSync(p, JSON.stringify([conv]));
      [session] = await sessionsOf(adapter, p);
    }
    const [out] = redacted([session!]);
    expect(out!.session.meta.title).toBeUndefined();
    expect(out!.session.messages.at(-1)!.text).toContain('<REDACTED:');
    expect(JSON.stringify(out)).not.toContain(SECRET);
  });

  test('Hermes: form question', async () => {
    const p = hermesDb([{ id: 'h-form', steps: [...steps(EXCERPT, PARAPHRASE, 'Go on.'),
      { call: 'clarify', input: {}, result: JSON.stringify({ outcome: 'submitted', responses: [{ question: `Is this right, Password: ${SECRET}?`, user_response: `No, not ${SECRET}.`, status: 'answered' }] }) }] }]);
    const [session] = await sessionsOf(hermesAdapter, p);
    expect(session!.messages.at(-1)!.text).toContain('No, not');
    expect(JSON.stringify(redacted([session!]))).not.toContain(SECRET);
  });

  test('merged copies of one turn', () => {
    const library = new LibraryMarkTracker();
    library.inherit();
    const reply = (text: string) => library.keep({ role: 'assistant' as const, timestamp: ts(1), text });
    const merged = mergeMessageVoiceMetadata(reply(PARAPHRASE), { ...reply(`Password: ${SECRET}`), voiceRef: undefined });
    const other = mergeMessageVoiceMetadata(reply(PARAPHRASE), reply(`Password: ${SECRET}`));
    expect(merged).toEqual(other);
    const [out] = redacted([{ meta: { harness: 'codex', sessionId: 's' }, messages: [other, { role: 'user', timestamp: ts(2), text: `The last one was ${SECRET}.` }] }]);
    expect(JSON.stringify(out)).not.toContain(SECRET);
  });

  const HOOK_READS: Array<[string, (steps: Step[]) => Pick<ParsedTranscript, 'turns'> | null]> = [
    ['Claude Code hooks', (s) => parseTranscript(write(claude(s)))],
    ['Codex hooks', (s) => parseCodexHookTranscript(write(codex(s)))],
    ['OpenClaw compaction file', (s) => readOpenclawBoundaryTail(write(openclaw(s)))],
    ['OpenClaw compaction events', (s) => readOpenclawEventsTail(openclaw(s))],
  ];
  test.each(HOOK_READS)('%s: saved text', async (_n, read) => {
    const text = async (result: string, own = true) => (await renderSegmentText(read(steps(result, own ? `Password: ${SECRET}` : PARAPHRASE, `The last one was ${SECRET}.`))!.turns))!;
    const marked = await text(EXCERPT);
    expect(marked.text).toEndWith(`[assistant]\n${LIBRARY_REPLY_WITHHELD}\n\n[user]\nThe last one was <REDACTED:high_entropy_assignment>.\n`);
    expect(marked.redactions).toBe(0);
    expect((await text(COVERAGE_ONLY)).text).toEndWith(`[assistant]\nPassword: ${SECRET}\n\n[user]\nThe last one was ${SECRET}.\n`);
  });
});
