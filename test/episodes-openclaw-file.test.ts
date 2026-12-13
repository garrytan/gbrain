import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { opaqueId } from '../src/core/episodes/identity.ts';
import type { EpisodeRead, EpisodeScope } from '../src/core/episodes/types.ts';
import { readOpenClaw } from '../src/core/episodes/openclaw.ts';

const SCOPE: EpisodeScope = {
  source_id: 'eng',
  tenant: 'lab',
  project: 'demo',
  room: 'dev',
};

const DICT = [
  'search_brain',
  'read_file',
  'sessions_spawn',
  'model-example',
  'model-v2',
  'rate_limited',
];

const dir = mkdtempSync(join(tmpdir(), 'episodes-oc-file-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function makeReq(path: string, overrides: Partial<EpisodeRead> = {}): EpisodeRead {
  return {
    scope: SCOPE,
    input: {
      id: 'oc-file-1',
      origin: 'openclaw-file',
      producer: 'openclaw-prod-a',
      principal: 'alice-example',
      path,
      ...overrides.input,
    },
    cursor: overrides.cursor ?? {},
    dictionary: overrides.dictionary ?? DICT,
    maxBytes: overrides.maxBytes ?? 1_048_576,
    maxEvents: overrides.maxEvents ?? 100,
    deadline: overrides.deadline ?? Date.now() + 30_000,
    since: overrides.since ?? '2026-08-03T00:00:00.000Z',
    until: overrides.until ?? '2026-08-04T00:00:00.000Z',
    live: overrides.live ?? false,
  };
}

describe('openclaw-file episode reader', () => {
  test('parses raw JSONL structural fields before speech loss, enforces dictionary, and leaks zero canaries', async () => {
    const CANARY_PATH = 'CANARY-PATH-SECRET-901';
    const CANARY_TEXT = 'CANARY-PROMPT-TEXT-902';
    const CANARY_ARGS = 'CANARY-TOOL-ARGS-903';
    const CANARY_ERR = 'CANARY-ERR-MSG-904';
    const CANARY_SUMMARY = 'CANARY-COMPACTION-SUMMARY-905';
    const CANARY_CUSTOM = 'CANARY-CUSTOM-DATA-906';
    const CANARY_TOOL = 'secret_unmapped_tool_907';
    const CANARY_MODEL = 'secret-unmapped-model-908';

    const filePath = join(dir, CANARY_PATH + '.jsonl');
    const lines = [
      JSON.stringify({ type: 'session', version: 3, id: 'sess-phys-1', timestamp: '2026-08-03T14:00:00.000Z', cwd: '/home/alice-example/' + CANARY_PATH }),
      JSON.stringify({ type: 'model_change', id: 'mc-1', parentId: null, provider: 'provider-a', modelId: 'model-example', timestamp: '2026-08-03T14:00:01.000Z' }),
      JSON.stringify({ type: 'thinking_level_change', id: 'tl-1', parentId: 'mc-1', thinkingLevel: 'high', timestamp: '2026-08-03T14:00:02.000Z' }),
      JSON.stringify({ type: 'message', id: 'm-1', parentId: 'tl-1', timestamp: '2026-08-03T14:00:03.000Z', message: { role: 'user', timestamp: '2026-08-03T14:00:03.000Z', content: [{ type: 'text', text: CANARY_TEXT }] } }),
      JSON.stringify({ type: 'message', id: 'm-2', parentId: 'm-1', timestamp: '2026-08-03T14:00:04.000Z', message: { role: 'assistant', timestamp: '2026-08-03T14:00:04.000Z', content: [
        { type: 'text', text: CANARY_TEXT },
        { type: 'toolCall', id: 'tc-1', name: 'search_brain', arguments: { q: CANARY_ARGS } },
        { type: 'toolCall', id: 'tc-2', name: CANARY_TOOL, arguments: { q: CANARY_ARGS }, attempt: 2, retryOfCallId: 'tc-1' },
      ] } }),
      JSON.stringify({ type: 'message', id: 'm-3', parentId: 'm-2', timestamp: '2026-08-03T14:00:05.000Z', message: { role: 'toolResult', toolCallId: 'tc-1', toolName: 'search_brain', isError: false, durationMs: 42, exitCode: 0, content: [{ type: 'text', text: CANARY_TEXT }] } }),
      JSON.stringify({ type: 'message', id: 'm-4', parentId: 'm-3', timestamp: '2026-08-03T14:00:06.000Z', message: { role: 'toolResult', toolCallId: 'tc-2', toolName: CANARY_TOOL, isError: true, errorCode: 'rate_limited', errorMessage: CANARY_ERR, content: [{ type: 'text', text: CANARY_ERR }] } }),
      JSON.stringify({ type: 'compaction', id: 'cp-1', parentId: 'm-4', summary: CANARY_SUMMARY, firstKeptEntryId: 'm-1', tokensBefore: 1200, timestamp: '2026-08-03T14:00:07.000Z' }),
      JSON.stringify({ type: 'model_change', id: 'mc-2', parentId: 'cp-1', provider: 'provider-a', modelId: CANARY_MODEL, timestamp: '2026-08-03T14:00:08.000Z' }),
      JSON.stringify({ type: 'custom', id: 'c-1', parentId: 'mc-2', customType: 'telemetry', data: { raw: CANARY_CUSTOM }, timestamp: '2026-08-03T14:00:09.000Z' }),
      JSON.stringify({ type: 'custom', id: 'c-2', parentId: 'c-1', customType: 'run-failed-before-reply', content: CANARY_ERR, timestamp: '2026-08-03T14:00:10.000Z' }),
      '{malformed json line with ' + CANARY_TEXT,
    ];
    writeFileSync(filePath, lines.join('\n') + '\n');

    const slice = await readOpenClaw(makeReq(filePath));
    expect(slice.retry).toBeUndefined();
    expect(slice.more).toBe(false);
    expect(slice.bytes).toBeGreaterThan(0);

    const serialized = JSON.stringify(slice);
    for (const canary of [CANARY_PATH, CANARY_TEXT, CANARY_ARGS, CANARY_ERR, CANARY_SUMMARY, CANARY_CUSTOM, CANARY_TOOL, CANARY_MODEL, 'sess-phys-1']) {
      expect(serialized).not.toContain(canary);
    }

    const expectedSession = opaqueId('session', 'openclaw-prod-a', 'sess-phys-1');
    const expectedCall1 = opaqueId('call', 'openclaw-prod-a', 'tc-1');
    const expectedCall2 = opaqueId('call', 'openclaw-prod-a', 'tc-2');

    const kinds = slice.events.map(e => e.kind);
    expect(kinds).toEqual(['run', 'run', 'tool_call', 'tool_call', 'tool_result', 'tool_result', 'compaction', 'run', 'run']);

    // Monotonic seq
    expect(slice.events.map(e => e.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);

    // Every event carries scope and opaque session_id
    for (const ev of slice.events) {
      expect(ev.schema_version).toBe('engineering-event/v1');
      expect(ev.source_id).toBe('eng');
      expect(ev.producer_stream).toBe('oc-file-1');
      expect(ev.session_id).toBe(expectedSession);
      expect(ev.task_verified_ok).toBeUndefined();
      // Never assume entry parent means worker parent
      expect(ev.parent_run_id ?? null).toBeNull();
    }

    // Mapped tool_call
    const tc1 = slice.events[2]!;
    expect(tc1.kind).toBe('tool_call');
    expect(tc1.status).toBe('pending');
    expect(tc1.call_id).toBe(expectedCall1);
    expect(tc1.tool).toBe('search_brain');
    expect(tc1.model).toBe('model-example');
    expect(tc1.args).toBeUndefined();
    expect(tc1.turn_id).toMatch(/^id-[0-9a-f]{32}$/);

    // Unmapped tool_call with retry metadata
    const tc2 = slice.events[3]!;
    expect(tc2.tool).toBeUndefined();
    expect(tc2.unknown_fields).toContain('tool');
    expect(tc2.attempt).toBe(2);
    expect(tc2.retry_of).toBe(expectedCall1);

    // Explicit tool_result ok
    const tr1 = slice.events[4]!;
    expect(tr1.kind).toBe('tool_result');
    expect(tr1.status).toBe('ok');
    expect(tr1.tool_exit_ok).toBe(true);
    expect(tr1.duration_ms).toBe(42);
    expect(tr1.result).toMatchObject({ exit_code: 0 });
    expect(tr1.call_id).toBe(expectedCall1);
    expect(tr1.tool).toBe('search_brain');
    // Parent entry m-2 emitted tc1/tc2, so m-3 links parent_event_id to m-2's emitted event
    expect([tc1.event_id, tc2.event_id]).toContain(tr1.parent_event_id!);

    // Explicit tool_result error with dictionary error_code and unmapped tool
    const tr2 = slice.events[5]!;
    expect(tr2.kind).toBe('tool_result');
    expect(tr2.status).toBe('error');
    expect(tr2.tool_exit_ok).toBe(false);
    expect(tr2.error_code).toBe('rate_limited');
    expect(tr2.tool).toBeUndefined();
    expect(tr2.call_id).toBe(expectedCall2);

    // Compaction
    const cp = slice.events[6]!;
    expect(cp.kind).toBe('compaction');
    expect(cp.status).toBe('completed');
    expect(cp.result).toEqual({ tokens_before: 1200 });
    expect(cp.parent_event_id).toBe(tr2.event_id);

    // Unmapped model change clears activeModel and counts gap
    const mc2 = slice.events[7]!;
    expect(mc2.model).toBeUndefined();
    expect(mc2.unknown_fields).toContain('model');

    // run-failed-before-reply
    const failCustom = slice.events[8]!;
    expect(failCustom.kind).toBe('run');
    expect(failCustom.status).toBe('failed');

    // Gaps counted accurately
    expect(slice.gaps.unmapped_tool).toBe(2);
    expect(slice.gaps.unmapped_model).toBe(1);
    expect(slice.gaps.unsupported_custom_entry).toBe(1);
    expect(slice.gaps.malformed_line).toBe(1);

    // Replay determinism: reading fresh yields identical event_ids
    const replay = await readOpenClaw(makeReq(filePath));
    expect(replay.events.map(e => e.event_id)).toEqual(slice.events.map(e => e.event_id));
  });

  test('supports trusted pre-mapped handles and explicit typed nested worker delegation links', async () => {
    const filePath = join(dir, 'nested-worker.jsonl');
    const lines = [
      JSON.stringify({ type: 'session', version: 3, id: 'root-sess-raw', timestamp: '2026-08-03T14:00:00.000Z' }),
      JSON.stringify({
        type: 'message', id: 'm-1', parentId: null, timestamp: '2026-08-03T14:00:01.000Z',
        message: { role: 'assistant', content: [{ type: 'toolCall', id: 'spawn-call-1', name: 'sessions_spawn' }] },
      }),
      JSON.stringify({
        type: 'message', id: 'm-2', parentId: 'm-1', timestamp: '2026-08-03T14:00:02.000Z',
        message: {
          role: 'toolResult', toolCallId: 'spawn-call-1', toolName: 'sessions_spawn', isError: false,
          details: { childSessionId: 'child-sess-raw', childSessionKey: 'agent:dev:subagent:child-1', childRunId: 'child-run-raw' },
        },
      }),
    ];
    writeFileSync(filePath, lines.join('\n') + '\n');

    const slice = await readOpenClaw(makeReq(filePath, {
      input: {
        id: 'oc-file-join',
        origin: 'openclaw-file',
        producer: 'openclaw-prod-a',
        principal: 'alice-example',
        path: filePath,
        session_id: 's-shared-1',
        run_id: 'r-shared-1',
        worker_id: 'w-shared-1',
      },
    }));

    expect(slice.events.map(e => e.kind)).toEqual(['run', 'tool_call', 'tool_result', 'delegation']);
    expect(slice.events[0]!.session_id).toBe('s-shared-1');
    expect(slice.events[0]!.run_id).toBe('r-shared-1');
    expect(slice.events[0]!.worker_id).toBe('w-shared-1');

    const del = slice.events[3]!;
    expect(del.kind).toBe('delegation');
    expect(del.parent_run_id).toBe('r-shared-1');
    expect(del.run_id).toBe(opaqueId('run', 'openclaw-prod-a', 'child-run-raw'));
    expect(del.session_id).toBe(opaqueId('session', 'openclaw-prod-a', 'child-sess-raw'));
    expect(del.worker_id).toBe(opaqueId('worker', 'openclaw-prod-a', 'agent:dev:subagent:child-1'));
    expect(del.call_id).toBe(opaqueId('call', 'openclaw-prod-a', 'spawn-call-1'));
    expect(JSON.stringify(slice)).not.toContain('child-sess-raw');
    expect(JSON.stringify(slice)).not.toContain('agent:dev:subagent:child-1');
  });

  test('pages cleanly by maxEvents (including multi-toolCall line with maxEvents=1) and maxBytes', async () => {
    const filePath = join(dir, 'paging.jsonl');
    const lines = [
      JSON.stringify({ type: 'session', version: 3, id: 'sess-page', timestamp: '2026-08-03T14:00:00.000Z' }),
      JSON.stringify({
        type: 'message', id: 'm-1', parentId: null, timestamp: '2026-08-03T14:00:01.000Z',
        message: { role: 'assistant', content: [
          { type: 'toolCall', id: 'c-1', name: 'search_brain' },
          { type: 'toolCall', id: 'c-2', name: 'read_file' },
          { type: 'toolCall', id: 'c-3', name: 'search_brain' },
        ] },
      }),
      JSON.stringify({ type: 'compaction', id: 'cp-1', parentId: 'm-1', tokensBefore: 500, timestamp: '2026-08-03T14:00:02.000Z' }),
    ];
    writeFileSync(filePath, lines.join('\n') + '\n');

    const collected = [];
    let cursor: Record<string, unknown> = {};
    let turns = 0;
    while (turns < 20) {
      turns++;
      const s = await readOpenClaw(makeReq(filePath, { cursor, maxEvents: 1, maxBytes: 512 }));
      expect(s.events.length).toBeLessThanOrEqual(1);
      collected.push(...s.events);
      cursor = s.cursor;
      if (!s.more) break;
    }

    expect(collected.map(e => e.kind)).toEqual(['run', 'tool_call', 'tool_call', 'tool_call', 'compaction']);
    expect(collected.map(e => e.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(collected.map(e => e.call_id)).toEqual([
      undefined,
      opaqueId('call', 'openclaw-prod-a', 'c-1'),
      opaqueId('call', 'openclaw-prod-a', 'c-2'),
      opaqueId('call', 'openclaw-prod-a', 'c-3'),
      undefined,
    ]);
  });

  test('live mode waits for newline on partial trailing line and enforces live fence', async () => {
    const filePath = join(dir, 'live-partial.jsonl');
    const preFence = [
      JSON.stringify({ type: 'session', version: 3, id: 'sess-live', timestamp: '2026-08-03T10:00:00.000Z' }),
      JSON.stringify({ type: 'message', id: 'm-old', timestamp: '2026-08-03T10:05:00.000Z', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'tc-old', name: 'search_brain' }] } }),
    ].join('\n') + '\n';
    const partialHead = '{"type":"message","id":"m-new","timestamp":"2026-08-03T15:00:01.000Z","message":{"role":"assistant","content":[{"type":"toolCall","id":"tc-new",';
    writeFileSync(filePath, preFence + partialHead);

    const fence = '2026-08-03T15:00:00.000Z';
    const s1 = await readOpenClaw(makeReq(filePath, { live: true, since: fence, until: '2026-08-03T16:00:00.000Z' }));
    expect(s1.events).toEqual([]);
    expect(s1.more).toBe(false);

    // Now finish flushing the partial line
    appendFileSync(filePath, '"name":"search_brain"}]}}\n');
    const s2 = await readOpenClaw(makeReq(filePath, { live: true, since: fence, until: '2026-08-03T16:00:00.000Z', cursor: s1.cursor }));
    expect(s2.events).toHaveLength(1);
    expect(s2.events[0]!.kind).toBe('tool_call');
    expect(s2.events[0]!.call_id).toBe(opaqueId('call', 'openclaw-prod-a', 'tc-new'));
    expect(s2.events[0]!.session_id).toBe(opaqueId('session', 'openclaw-prod-a', 'sess-live'));
  });

  test('discards oversized (>64 KiB) records boundedly across slices, counts once, and makes forward progress', async () => {
    const filePath = join(dir, 'oversized.jsonl');
    const header = JSON.stringify({ type: 'session', version: 3, id: 'sess-over', timestamp: '2026-08-03T14:00:00.000Z' });
    const huge = JSON.stringify({ type: 'message', id: 'm-huge', timestamp: '2026-08-03T14:00:01.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(90_000) }] } });
    const after = JSON.stringify({ type: 'message', id: 'm-after', timestamp: '2026-08-03T14:00:02.000Z', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'tc-after', name: 'read_file' }] } });
    writeFileSync(filePath, [header, huge, after].join('\n') + '\n');

    let cursor: Record<string, unknown> = {};
    const events = [];
    let totalOversizedGaps = 0;
    for (let i = 0; i < 15; i++) {
      const s = await readOpenClaw(makeReq(filePath, { cursor, maxBytes: 32_768 }));
      events.push(...s.events);
      totalOversizedGaps += s.gaps.oversized_record ?? 0;
      cursor = s.cursor;
      if (!s.more) break;
    }

    expect(totalOversizedGaps).toBe(1);
    expect(events.map(e => e.kind)).toEqual(['run', 'tool_call']);
    expect(events[1]!.call_id).toBe(opaqueId('call', 'openclaw-prod-a', 'tc-after'));
  });

  test('detects clean forward physical session rotation and assigns distinct session/event IDs', async () => {
    const filePath = join(dir, 'rotated.jsonl');
    writeFileSync(filePath, [
      JSON.stringify({ type: 'session', version: 3, id: 'sess-gen-1', timestamp: '2026-08-03T14:00:00.000Z' }),
      JSON.stringify({ type: 'message', id: 'm-1', timestamp: '2026-08-03T14:00:05.000Z', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'tc-1', name: 'search_brain' }] } }),
    ].join('\n') + '\n');

    const s1 = await readOpenClaw(makeReq(filePath, { live: true, since: '2026-08-03T14:00:00.000Z' }));
    expect(s1.events).toHaveLength(2);

    // Replace file with a new physical session that reuses entry id m-1 and occurs forward in time
    rmSync(filePath);
    writeFileSync(filePath, [
      JSON.stringify({ type: 'session', version: 3, id: 'sess-gen-2', timestamp: '2026-08-03T14:10:00.000Z' }),
      JSON.stringify({ type: 'message', id: 'm-1', timestamp: '2026-08-03T14:10:05.000Z', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'tc-1', name: 'read_file' }] } }),
    ].join('\n') + '\n');

    const s2 = await readOpenClaw(makeReq(filePath, { live: true, since: '2026-08-03T14:00:00.000Z', cursor: s1.cursor }));
    expect(s2.retry).toBeUndefined();
    expect(s2.events.map(e => e.kind)).toEqual(['restart', 'run', 'tool_call']);
    expect(s2.events[2]!.session_id).toBe(opaqueId('session', 'openclaw-prod-a', 'sess-gen-2'));
    expect(s2.events[2]!.event_id).not.toBe(s1.events[1]!.event_id);
    expect(s2.events[0]!.seq).toBe(3);
  });

  test('holds with generation_changed on unprovable truncation or swap to older pre-fence file', async () => {
    const filePath = join(dir, 'unprovable.jsonl');
    writeFileSync(filePath, [
      JSON.stringify({ type: 'session', version: 3, id: 'sess-orig', timestamp: '2026-08-03T14:00:00.000Z' }),
      JSON.stringify({ type: 'message', id: 'm-1', timestamp: '2026-08-03T14:00:01.000Z', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'tc-1', name: 'search_brain' }] } }),
      JSON.stringify({ type: 'message', id: 'm-2', timestamp: '2026-08-03T14:00:02.000Z', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'tc-2', name: 'read_file' }] } }),
    ].join('\n') + '\n');

    const s1 = await readOpenClaw(makeReq(filePath, { live: true, since: '2026-08-03T14:00:00.000Z' }));
    expect(s1.events).toHaveLength(3);

    // Swap in an OLDER file from before the fence — must HOLD, never admit old history!
    writeFileSync(filePath, [
      JSON.stringify({ type: 'session', version: 3, id: 'sess-ancient', timestamp: '2026-08-01T00:00:00.000Z' }),
      JSON.stringify({ type: 'message', id: 'm-old', timestamp: '2026-08-01T00:00:01.000Z', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'tc-old', name: 'search_brain' }] } }),
    ].join('\n') + '\n');

    const s2 = await readOpenClaw(makeReq(filePath, { live: true, since: '2026-08-03T14:00:00.000Z', cursor: s1.cursor }));
    expect(s2.retry).toBe('generation_changed');
    expect(s2.events).toEqual([]);
    expect(s2.more).toBe(false);

    // Subsequent call stays held until cursor is explicitly cleared
    const s3 = await readOpenClaw(makeReq(filePath, { live: true, since: '2026-08-03T14:00:00.000Z', cursor: s2.cursor }));
    expect(s3.retry).toBe('generation_changed');
    expect(s3.events).toEqual([]);
  });

  test('rescans last 64 KiB on anchor mismatch and rewinds to proven boundary', async () => {
    const filePath = join(dir, 'rescan.jsonl');
    const line0 = JSON.stringify({ type: 'session', version: 3, id: 'sess-rescan', timestamp: '2026-08-03T14:00:00.000Z' });
    const line1 = JSON.stringify({ type: 'message', id: 'm-1', timestamp: '2026-08-03T14:00:01.000Z', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'tc-1', name: 'search_brain' }] } });
    const line2 = JSON.stringify({ type: 'message', id: 'm-2', timestamp: '2026-08-03T14:00:02.000Z', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'tc-2', name: 'read_file' }] } });
    writeFileSync(filePath, [line0, line1, line2].join('\n') + '\n');

    const s1 = await readOpenClaw(makeReq(filePath, { live: true, since: '2026-08-03T14:00:00.000Z' }));
    expect(s1.events).toHaveLength(3);

    // Simulate a rewrite where line1 was dropped earlier in the file (shifting line2 earlier by ~line1.length bytes) and line3 was appended
    const line3 = JSON.stringify({ type: 'message', id: 'm-3', timestamp: '2026-08-03T14:00:03.000Z', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'tc-3', name: 'search_brain' }] } });
    writeFileSync(filePath, [line0, line2, line3].join('\n') + '\n');

    const s2 = await readOpenClaw(makeReq(filePath, { live: true, since: '2026-08-03T14:00:00.000Z', cursor: s1.cursor }));
    expect(s2.retry).toBeUndefined();
    expect(s2.gaps.anchor_rewound).toBe(1);
    expect(s2.events).toHaveLength(1);
    expect(s2.events[0]!.call_id).toBe(opaqueId('call', 'openclaw-prod-a', 'tc-3'));
  });

  test('skips checkpoint mirror files and refuses missing paths without leaking paths', async () => {
    const ckpt = join(dir, 'sess-1.checkpoint.11111111-aaaa-bbbb-cccc-222222222222.jsonl');
    writeFileSync(ckpt, JSON.stringify({ type: 'session', id: 's1', timestamp: '2026-08-03T14:00:00.000Z' }) + '\n');
    const sCkpt = await readOpenClaw(makeReq(ckpt));
    expect(sCkpt.events).toEqual([]);
    expect(sCkpt.more).toBe(false);
    expect(sCkpt.gaps.skipped_checkpoint_or_artifact).toBe(1);

    const missing = join(dir, 'CANARY-MISSING-FILE-999.jsonl');
    const sMiss = await readOpenClaw(makeReq(missing));
    expect(sMiss.retry).toBe('unreachable');
    expect(sMiss.events).toEqual([]);
    expect(JSON.stringify(sMiss)).not.toContain('CANARY-MISSING-FILE-999');

    const sNoPath = await readOpenClaw(makeReq(missing, { input: { id: 'x', origin: 'openclaw-file', producer: 'p', principal: 'u', path: undefined } }));
    expect(sNoPath.retry).toBe('invalid_input');
  });

  test('reads zstd-compressed archived OpenClaw session files cleanly', async () => {
    const zstPath = join(dir, 'sess-zst.jsonl.deleted.2026-08-03T14-10-00.000Z.9f3a1c0d4e5b6a7f8091a2b3c4d5e6f7.zst');
    const content = [
      JSON.stringify({ type: 'session', version: 3, id: 'sess-zst', timestamp: '2026-08-03T14:00:00.000Z' }),
      JSON.stringify({ type: 'message', id: 'm-1', timestamp: '2026-08-03T14:00:01.000Z', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'tc-z', name: 'search_brain' }] } }),
    ].join('\n') + '\n';
    writeFileSync(zstPath, Bun.zstdCompressSync(Buffer.from(content)));

    const slice = await readOpenClaw(makeReq(zstPath));
    expect(slice.retry).toBeUndefined();
    expect(slice.events.map(e => e.kind)).toEqual(['run', 'tool_call']);
    expect(slice.events[1]!.call_id).toBe(opaqueId('call', 'openclaw-prod-a', 'tc-z'));
    writeFileSync(zstPath, Bun.zstdCompressSync(Buffer.alloc(1048577)));
    const oversized = await readOpenClaw(makeReq(zstPath));
    expect(oversized.retry).toBe('invalid_input');
    expect(oversized.gaps.archive_too_large).toBe(1);
  });
});
