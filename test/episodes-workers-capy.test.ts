import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { opaqueId } from '../src/core/episodes/identity.ts';
import type { EpisodeRead, EpisodeScope } from '../src/core/episodes/types.ts';
import { readWorker } from '../src/core/episodes/workers.ts';

const PARENT_THREAD = 'jam_01ROOT';
const MESSAGE_THREAD = 'jam_01THREAD';

const dirs: string[] = [];
function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-ep-capy-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

const SCOPE: EpisodeScope = {
  source_id: 'src-capy',
  tenant: 'acme-example',
  project: 'demo-project',
  room: 'room-eng',
};

const DICT = ['bash', 'read', 'edit', 'google/gemini-4-neon', 'anthropic/claude-opus-5-5'];

function makeReq(path: string, overrides: Partial<EpisodeRead> = {}): EpisodeRead {
  return {
    scope: SCOPE,
    input: {
      id: 'in-capy-1',
      origin: 'capy',
      producer: 'capy-prod',
      principal: 'operator-a',
      path,
      ...(overrides.input ?? {}),
    },
    cursor: overrides.cursor ?? {},
    dictionary: overrides.dictionary ?? DICT,
    maxBytes: overrides.maxBytes ?? 1024 * 1024,
    maxEvents: overrides.maxEvents ?? 100,
    deadline: overrides.deadline ?? Date.now() + 30_000,
    since: overrides.since ?? '',
    until: overrides.until ?? '',
    live: overrides.live ?? false,
  };
}

function makeSubagent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'sub_01A',
    threadId: PARENT_THREAD,
    parentId: PARENT_THREAD,
    subagentPath: '1',
    taskPath: '1',
    projectId: 'proj_01DEMO',
    title: 'CANARY_SUBAGENT_TITLE',
    status: 'working',
    archived: false,
    usage: {
      billedDollars: 1.25,
      tokens: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
    },
    createdAt: '2026-12-01T10:00:00.000Z',
    updatedAt: '2026-12-01T10:00:10.000Z',
    lastActivityAt: '2026-12-01T10:00:09.000Z',
    ...overrides,
  };
}

describe('Capy native worker export adapter', () => {
  test('resumes by opaque file handles and stops on a missing anchor', async () => {
    const dir = makeDir();
    const name = 'CANARY_FILENAME.json';
    const file = join(dir, name);
    writeFileSync(file, JSON.stringify({ items: [makeSubagent(), makeSubagent({ id: 'sub_02' })], cursor: null }));
    const manifest = join(dir, '.manifest.json');
    writeFileSync(manifest, JSON.stringify({ schema: 'gbrain-worker-manifest/v1', files: [name] }));
    for (const target of [manifest, dir]) {
      const page = await readWorker(makeReq(target, { maxEvents: 1 }));
      expect(page.events).toHaveLength(1);
      expect(JSON.stringify(page.cursor)).not.toContain('CANARY_FILENAME');
      const last = await readWorker(makeReq(target, { cursor: page.cursor }));
      expect(last.events.length).toBeGreaterThan(0);
      expect(JSON.stringify(last.cursor)).not.toContain('CANARY_FILENAME');
      if (target === dir) {
        rmSync(file);
        expect((await readWorker(makeReq(target, { cursor: last.cursor }))).retry).toBe('generation_changed');
      }
    }
  });

  test('maps SubagentPageEncoded parent-child hierarchy, status updates across immutable files, and rejects cross-project items', async () => {
    const dir = makeDir();
    const page1 = join(dir, '001-subagents.json');
    const page2 = join(dir, '002-subagents-update.json');

    writeFileSync(
      page1,
      JSON.stringify({
        items: [
          makeSubagent({ id: 'sub_01A', parentId: PARENT_THREAD, subagentPath: '1', taskPath: '1', status: 'working' }),
          makeSubagent({
            id: 'sub_01B',
            parentId: 'sub_01A',
            subagentPath: '1.1',
            taskPath: '1.1',
            status: 'waiting',
            createdAt: '2026-12-01T10:01:00.000Z',
            updatedAt: '2026-12-01T10:01:30.000Z',
          }),
          makeSubagent({
            id: 'sub_WRONG_PROJ',
            projectId: 'proj_OTHER',
            subagentPath: '2',
            taskPath: '2',
          }),
        ],
        cursor: null,
      }),
    );

    const pinnedRootRun = opaqueId('run', 'pinned', 'root-thread');
    const pinnedSession = opaqueId('session', 'pinned', 'root-session');

    const slice1 = await readWorker(
      makeReq(dir, {
        input: {
          id: 'in-capy-sub',
          origin: 'capy',
          producer: 'capy-prod',
          principal: 'operator-a',
          path: dir,
          project_id: 'proj_01DEMO',
          session_key: PARENT_THREAD,
          run_id: pinnedRootRun,
          session_id: pinnedSession,
        },
      }),
    );

    expect(slice1.more).toBe(false);
    expect(slice1.gaps.context_mismatch).toBe(1);
    expect(JSON.stringify(slice1)).not.toContain('CANARY_');
    expect(JSON.stringify(slice1)).not.toContain('sub_WRONG_PROJ');

    const subARunId = opaqueId('run', 'capy-prod', 'sub_01A');
    const subBRunId = opaqueId('run', 'capy-prod', 'sub_01B');

    const delegations = slice1.events.filter((e) => e.kind === 'delegation');
    const runs = slice1.events.filter((e) => e.kind === 'run');
    expect(delegations).toHaveLength(2);
    expect(runs).toHaveLength(2);

    const delA = delegations.find((e) => e.run_id === subARunId)!;
    const delB = delegations.find((e) => e.run_id === subBRunId)!;
    expect(delA.parent_run_id).toBe(pinnedRootRun);
    expect(delA.session_id).toBe(pinnedSession);
    expect(delB.parent_run_id).toBe(subARunId);
    expect(delB.parent_event_id).toBe(delA.event_id);

    const runA = runs.find((e) => e.run_id === subARunId)!;
    const runB = runs.find((e) => e.run_id === subBRunId)!;
    expect(runA.status).toBe('running');
    expect(runA.parent_event_id).toBe(delA.event_id);
    expect(runA.unknown_fields).toContain('task_verified_ok');
    expect(runA.task_verified_ok).toBeUndefined();
    expect(runB.status).toBe('waiting');

    writeFileSync(
      page2,
      JSON.stringify({
        items: [
          makeSubagent({
            id: 'sub_01A',
            parentId: PARENT_THREAD,
            status: 'done',
            updatedAt: '2026-12-01T10:05:00.000Z',
          }),
          makeSubagent({
            id: 'sub_01B',
            parentId: 'sub_01A',
            subagentPath: '1.1',
            taskPath: '1.1',
            status: 'working',
            archived: true,
            updatedAt: '2026-12-01T10:05:30.000Z',
          }),
        ],
        cursor: null,
      }),
    );

    const slice2 = await readWorker(
      makeReq(dir, {
        cursor: slice1.cursor,
        input: {
          id: 'in-capy-sub',
          origin: 'capy',
          producer: 'capy-prod',
          principal: 'operator-a',
          path: dir,
          project_id: 'proj_01DEMO',
          session_key: PARENT_THREAD,
          run_id: pinnedRootRun,
          session_id: pinnedSession,
        },
      }),
    );

    const runA2 = slice2.events.find((e) => e.kind === 'run' && e.run_id === subARunId)!;
    const runB2 = slice2.events.find((e) => e.kind === 'run' && e.run_id === subBRunId)!;
    expect(runA2.status).toBe('completed');
    expect(runA2.event_id).not.toBe(runA.event_id);
    expect(runA2.task_verified_ok).toBeUndefined();
    expect(runA2.unknown_fields).toContain('task_verified_ok');
    expect(runB2.status).toBe('abandoned');

    const slice3 = await readWorker(
      makeReq(dir, {
        cursor: slice2.cursor,
        input: {
          id: 'in-capy-sub',
          origin: 'capy',
          producer: 'capy-prod',
          principal: 'operator-a',
          path: dir,
          project_id: 'proj_01DEMO',
          session_key: PARENT_THREAD,
          run_id: pinnedRootRun,
          session_id: pinnedSession,
        },
      }),
    );
    expect(slice3.events).toEqual([]);
    expect(slice3.more).toBe(false);
  });

  test('maps legacy TaskPageEncoded (taskPath without subagentPath) identically', async () => {
    const dir = makeDir();
    const file = join(dir, 'tasks.json');
    const item = makeSubagent({ id: 'task_01A', taskPath: '1', status: 'failed' });
    delete item.subagentPath;
    writeFileSync(file, JSON.stringify({ items: [item], cursor: null }));

    const slice = await readWorker(makeReq(file));
    const run = slice.events.find((e) => e.kind === 'run')!;
    expect(run.status).toBe('failed');
    expect(run.run_id).toBe(opaqueId('run', 'capy-prod', 'task_01A'));
  });

  test('maps TranscriptPageEncoded & MessagePageEncoded tools, calls[].durationMs, models, handoffs, unknowns, and zero summary leakage', async () => {
    const dir = makeDir();
    const file = join(dir, 'transcript-p1.json');
    writeFileSync(
      file,
      JSON.stringify({
        items: [
          {
            id: '01JMSG0000001',
            source: 'user',
            text: 'CANARY_HUMAN_PROMPT',
            authorName: 'CANARY_HUMAN_NAME',
            clientKey: 'CANARY',
            createdAt: '2026-12-01T11:00:00.000Z',
          },
          {
            id: '01JMSG0000002',
            source: 'user',
            text: 'CANARY_AGENT_HANDOFF_TEXT',
            sender: { id: 'jam_PARENT_01', relation: 'parent' },
            createdAt: '2026-12-01T11:00:01.000Z',
          },
          {
            id: 'toolu_01SINGLE',
            source: 'tool',
            tool: 'bash',
            text: 'CANARY_BASH_SUMMARY exit 0 passed',
            model: 'google/gemini-4-neon',
            createdAt: '2026-12-01T11:00:02.000Z',
          },
          {
            id: '01JMSG0000004',
            source: 'tool',
            callId: 'toolu_01GROUP',
            calls: [
              { tool: 'read', durationMs: 42 },
              { tool: 'CANARY_UNMAPPED_TOOL', durationMs: 'NaN' },
            ],
            text: 'CANARY_GROUP_SUMMARY',
            createdAt: '2026-12-01T11:00:03.000Z',
          },
          {
            id: '01JMSG0000005',
            source: 'assistant',
            callId: 'toolu_01DELIVER',
            model: 'CANARY_UNMAPPED_MODEL',
            text: 'CANARY_ASSISTANT_REPLY all tests passed',
            feedbackRequest: { toolCallId: 'toolu_01ASK', state: 'proposed' },
            attachments: [
              {
                file: {
                  fileId: 'file_01',
                  name: 'CANARY_SECRET_FILE.png',
                  mediaType: 'image/png',
                  sizeBytes: 1234,
                  sourcePath: '/CANARY/secret/path.png',
                  contentSha: 'a'.repeat(64),
                  transcript: 'CANARY_TRANSCRIPT',
                },
                title: 'CANARY_ATTACH_TITLE',
              },
            ],
            references: [
              {
                location: 'CANARY_DRIVE_LOC',
                path: 'CANARY_DRIVE_PATH',
                version: '1',
                title: 'CANARY_REF_TITLE',
              },
            ],
            createdAt: '2026-12-01T11:00:04.000Z',
          },
        ],
        cursor: null,
        beforeCursor: null,
      }),
    );

    const slice = await readWorker(
      makeReq(file, {
        input: {
          id: 'in-capy-msg',
          origin: 'capy',
          producer: 'capy-prod',
          principal: 'operator-a',
          path: file,
          session_key: MESSAGE_THREAD,
        },
      }),
    );

    expect(JSON.stringify(slice)).not.toContain('CANARY_');
    expect(slice.gaps.unmapped_tool).toBe(1);
    expect(slice.gaps.unmapped_model).toBe(1);
    expect(slice.gaps.invalid_duration).toBe(1);

    const handoff = slice.events.find((e) => e.kind === 'handoff')!;
    expect(handoff.parent_run_id).toBe(opaqueId('run', 'capy-prod', 'jam_PARENT_01'));

    const tools = slice.events.filter((e) => e.kind === 'tool_call');
    expect(tools).toHaveLength(3);

    const singleTool = tools[0]!;
    expect(singleTool.tool).toBe('bash');
    expect(singleTool.model).toBe('google/gemini-4-neon');
    expect(singleTool.call_id).toBe(opaqueId('call', 'capy-prod', 'toolu_01SINGLE'));
    expect(singleTool.status).toBe('unknown');
    expect(singleTool.tool_exit_ok).toBeUndefined();
    expect(singleTool.task_verified_ok).toBeUndefined();
    expect(singleTool.args).toBeUndefined();
    expect(singleTool.unknown_fields).toEqual(
      expect.arrayContaining(['args', 'duration_ms', 'error_code', 'reason', 'task_verified_ok', 'tool_exit_ok']),
    );

    const groupedRead = tools[1]!;
    expect(groupedRead.tool).toBe('read');
    expect(groupedRead.duration_ms).toBe(42);
    expect(groupedRead.status).toBe('unknown');

    const groupedUnmapped = tools[2]!;
    expect(groupedUnmapped.tool).toBeUndefined();
    expect(groupedUnmapped.duration_ms).toBeUndefined();
    expect(groupedUnmapped.unknown_fields).toEqual(expect.arrayContaining(['tool', 'duration_ms']));

    const assistantRun = slice.events.find((e) => e.kind === 'run')!;
    expect(assistantRun.status).toBe('waiting');
    expect(assistantRun.model).toBeUndefined();
    expect(assistantRun.unknown_fields).toEqual(expect.arrayContaining(['model', 'task_verified_ok']));

    const artifact = slice.events.find((e) => e.kind === 'artifact')!;
    expect(artifact.artifact_hash).toBe('a'.repeat(64));
    expect(artifact.parent_event_id).toBe(assistantRun.event_id);
  });

  test('detects unchanged transcript cursor as unsettled and null cursor as snapshot end', async () => {
    const dir = makeDir();
    writeFileSync(
      join(dir, '001-p1.json'),
      JSON.stringify({
        items: [
          { id: 'toolu_01', source: 'tool', tool: 'bash', text: 's', createdAt: '2026-12-01T11:00:00.000Z' },
        ],
        cursor: '01JCUR00000001',
        beforeCursor: null,
      }),
    );

    const s1 = await readWorker(makeReq(dir));
    expect(s1.events).toHaveLength(1);
    expect(s1.gaps.unsettled_cursor).toBeUndefined();
    expect(s1.cursor.snapshotEnded).toBe(false);

    writeFileSync(
      join(dir, '002-p2-unsettled.json'),
      JSON.stringify({
        items: [],
        cursor: '01JCUR00000001',
        beforeCursor: '01JCUR00000000',
      }),
    );
    const s2 = await readWorker(makeReq(dir, { cursor: s1.cursor }));
    expect(s2.events).toHaveLength(0);
    expect(s2.gaps.unsettled_cursor).toBe(1);
    expect(s2.cursor.unsettled).toBe(true);
    expect(s2.cursor.snapshotEnded).toBe(false);
    expect(s2.retry).toBe('busy');

    writeFileSync(
      join(dir, '003-p3-settled.json'),
      JSON.stringify({
        items: [
          { id: 'toolu_02', source: 'tool', tool: 'read', text: 's', createdAt: '2026-12-01T11:00:05.000Z' },
        ],
        cursor: null,
        beforeCursor: '01JCUR00000001',
      }),
    );
    const s3 = await readWorker(makeReq(dir, { cursor: s2.cursor }));
    expect(s3.events).toHaveLength(1);
    expect(s3.gaps.unsettled_cursor).toBeUndefined();
    expect(s3.cursor.unsettled).toBe(false);
    expect(s3.cursor.snapshotEnded).toBe(true);
  });

  test('parses Capy SSE exports with committed transcript replacing live tool_call (zero double-count), provisional frames, turns, errors, and unknown events', async () => {
    const dir = makeDir();
    const sseFile = join(dir, 'stream.sse');
    const sseBody = [
      'event: status',
      'data: {"threadId":"jam_01SSE","status":"working"}',
      '',
      'retry: 2000',
      '',
      'event: run',
      'data: {"phase":"start"}',
      '',
      'event: turn',
      'data: {"phase":"start"}',
      '',
      'event: tool_call',
      'data: {"callId":"toolu_01COMMITTED","name":"bash","text":"CANARY_LIVE_TOOL"}',
      '',
      'event: turn',
      'data: {"phase":"end","outcome":"settled"}',
      '',
      'id: 01JEV00000000001',
      'event: transcript',
      'data: {"id":"toolu_01COMMITTED","source":"tool","tool":"bash","text":"CANARY_COMMITTED_TOOL","createdAt":"2026-12-01T12:00:01.000Z"}',
      '',
      'event: turn',
      'data: {"phase":"start"}',
      '',
      'event: assistant',
      'data: {"callId":"toolu_01REPLY","text":"CANARY_PART_1"}',
      '',
      'event: assistant',
      'data: {"callId":"toolu_01REPLY","text":"CANARY_PART_2"}',
      '',
      'event: turn',
      'data: {"phase":"end","outcome":"dropped"}',
      '',
      'id: 01JEV00000000002',
      'event: transcript',
      'data: {"id":"01JEV00000000002","source":"assistant","callId":"toolu_01REPLY","text":"CANARY_FULL_REPLY","model":"google/gemini-4-neon","createdAt":"2026-12-01T12:00:02.000Z"}',
      '',
      'event: turn',
      'data: {"phase":"start"}',
      '',
      'event: tool_call',
      'data: {"callId":"toolu_01ABORTED","name":"edit","text":"CANARY_ABORTED_TOOL"}',
      '',
      'event: turn',
      'data: {"phase":"end","outcome":"aborted"}',
      '',
      'event: subagent',
      'data: {"subagentId":"sub_01CHILD","subagentPath":"1","status":"done","archived":false}',
      '',
      'event: future_unknown_frame',
      'data: {"secret":"CANARY_UNKNOWN_FRAME"}',
      '',
      'event: heartbeat',
      'data: {}',
      '',
      'event: error',
      'data: {"code":"forbidden","message":"CANARY_ERROR_MESSAGE"}',
      '',
      'event: status',
      'data: {"threadId":"jam_01SSE","status":"idle"}',
      '',
      'event: done',
      'data: {}',
      '',
      '',
    ].join('\n');

    writeFileSync(sseFile, sseBody);

    const slice = await readWorker(
      makeReq(sseFile, {
        input: {
          id: 'in-capy-sse',
          origin: 'capy',
          producer: 'capy-prod',
          principal: 'operator-a',
          path: sseFile,
          session_key: 'jam_01SSE',
        },
      }),
    );

    expect(JSON.stringify(slice)).not.toContain('CANARY_');
    expect(slice.more).toBe(false);
    expect(slice.gaps.sse_turn_dropped).toBe(1);
    expect(slice.gaps.unknown_sse_event).toBe(1);
    expect(slice.gaps.sse_error).toBe(1);

    const committedCallId = opaqueId('call', 'capy-prod', 'toolu_01COMMITTED');
    const abortedCallId = opaqueId('call', 'capy-prod', 'toolu_01ABORTED');
    const toolEvents = slice.events.filter((e) => e.kind === 'tool_call');
    expect(toolEvents).toHaveLength(2);

    const committedTool = toolEvents.find((e) => e.call_id === committedCallId)!;
    expect(committedTool.occurred_at).toBe('2026-12-01T12:00:01.000Z');
    expect(committedTool.result?.provisional).toBeUndefined();

    const abortedTool = toolEvents.find((e) => e.call_id === abortedCallId)!;
    expect(abortedTool.occurred_at).toBeNull();
    expect(abortedTool.status).toBe('cancelled');
    expect(abortedTool.result?.provisional).toBe(true);
    expect(abortedTool.unknown_fields).toContain('occurred_at');

    const replyCallId = opaqueId('call', 'capy-prod', 'toolu_01REPLY');
    const assistantCommitted = slice.events.filter((e) => e.call_id === replyCallId);
    expect(assistantCommitted).toHaveLength(1);
    expect(assistantCommitted[0]!.model).toBe('google/gemini-4-neon');

    const subRunId = opaqueId('run', 'capy-prod', 'sub_01CHILD');
    const subEvent = slice.events.find((e) => e.run_id === subRunId)!;
    expect(subEvent.status).toBe('completed');
    expect(subEvent.parent_run_id).toBe(opaqueId('run', 'capy-prod', 'jam_01SSE'));
    expect(subEvent.result?.provisional).toBe(true);

    const errEvent = slice.events.find((e) => e.status === 'error')!;
    expect(errEvent.error_code).toBe('forbidden');
  });

  test('SSE provisional tool_call in chunk 1 and committed transcript in chunk 2 produce identical event_id (zero double-count across resume)', async () => {
    const dir = makeDir();
    const sseFile = join(dir, 'live.sse');
    const chunk1 = [
      'event: status',
      'data: {"threadId":"jam_01LIVE","status":"working"}',
      '',
      'event: tool_call',
      'data: {"callId":"toolu_01SPLIT","name":"bash","text":"CANARY_1"}',
      '',
      '',
    ].join('\n');
    writeFileSync(sseFile, chunk1);

    const s1 = await readWorker(makeReq(sseFile, { live: true }));
    const provTool = s1.events.find((e) => e.kind === 'tool_call')!;
    expect(provTool.status).toBe('pending');
    expect(provTool.occurred_at).toBeNull();
    expect(provTool.result?.provisional).toBe(true);

    const chunk2 = [
      'id: 01JEV00000000009',
      'event: transcript',
      'data: {"id":"toolu_01SPLIT","source":"tool","tool":"bash","text":"CANARY_2","createdAt":"2026-12-01T13:00:00.000Z"}',
      '',
      '',
    ].join('\n');
    writeFileSync(sseFile, chunk1 + chunk2);

    const s2 = await readWorker(makeReq(sseFile, { live: true, cursor: s1.cursor }));
    const committedTool = s2.events.find((e) => e.kind === 'tool_call')!;
    expect(committedTool.event_id).toBe(provTool.event_id);
    expect(committedTool.call_id).toBe(provTool.call_id);
    expect(committedTool.occurred_at).toBe('2026-12-01T13:00:00.000Z');
    expect(committedTool.result?.provisional).toBeUndefined();
  });

  test('respects maxEvents pagination, since/until window (keeping null timestamps), generation_changed on shrink, and manifest confinement', async () => {
    const dir = makeDir();
    const pageFile = join(dir, 'big-page.json');
    writeFileSync(
      pageFile,
      JSON.stringify({
        items: [
          { id: 't1', source: 'tool', tool: 'bash', text: 'a', createdAt: '2026-12-01T09:00:00.000Z' },
          { id: 't2', source: 'tool', tool: 'read', text: 'b', createdAt: '2026-12-01T10:00:00.000Z' },
          { id: 't3', source: 'tool', tool: 'edit', text: 'c', createdAt: '2026-12-01T11:00:00.000Z' },
        ],
        cursor: null,
        beforeCursor: null,
      }),
    );

    const p1 = await readWorker(
      makeReq(pageFile, {
        maxEvents: 1,
        since: '2026-12-01T09:30:00.000Z',
        until: '2026-12-01T11:30:00.000Z',
      }),
    );
    expect(p1.events).toHaveLength(1);
    expect(p1.events[0]!.tool).toBe('read');
    expect(p1.more).toBe(true);

    const p2 = await readWorker(
      makeReq(pageFile, {
        cursor: p1.cursor,
        maxEvents: 1,
        since: '2026-12-01T09:30:00.000Z',
        until: '2026-12-01T11:30:00.000Z',
      }),
    );
    expect(p2.events).toHaveLength(1);
    expect(p2.events[0]!.tool).toBe('edit');
    expect(p2.more).toBe(false);

    writeFileSync(pageFile, JSON.stringify({ items: [], cursor: null, beforeCursor: null }));
    const shrunk = await readWorker(makeReq(pageFile, { cursor: p2.cursor }));
    expect(shrunk.retry).toBe('generation_changed');
    expect(shrunk.gaps.generation_changed).toBe(1);

    const outsideFile = join(tmpdir(), 'gbrain-outside-' + Date.now() + '.json');
    writeFileSync(outsideFile, JSON.stringify({ items: [], cursor: null }));
    try {
      const linkPath = join(dir, '001-link.json');
      symlinkSync(outsideFile, linkPath);
      const manifestPath = join(dir, 'manifest.json');
      writeFileSync(
        manifestPath,
        JSON.stringify({
          schema: 'gbrain-worker-manifest/v1',
          files: ['../escape.json', '001-link.json', 'big-page.json'],
        }),
      );
      const mSlice = await readWorker(makeReq(manifestPath));
      expect(mSlice.gaps.unsafe_path).toBe(2);
    } finally {
      rmSync(outsideFile, { force: true });
    }
  });

  test('paginates SSE streams with maxEvents=1 without losing status/transcript frames, handles truncated EOF frames, and skips malformed files in directories', async () => {
    const dir = makeDir();
    const sseFile = join(dir, 'paged.sse');
    const completeBody = [
      'event: status',
      'data: {"threadId":"jam_01PAGE","status":"working"}',
      '',
      'id: 01JEV00000000101',
      'event: transcript',
      'data: {"id":"toolu_01P1","source":"tool","tool":"bash","text":"s1","createdAt":"2026-12-01T14:00:00.000Z"}',
      '',
      'event: status',
      'data: {"threadId":"jam_01PAGE","status":"working"}',
      '',
      'event: status',
      'data: {"threadId":"jam_01PAGE","status":"idle"}',
      '',
      '',
    ].join('\n');
    const partialTail = 'event: transcript\ndata: {"id":"partial_not_closed"';
    writeFileSync(sseFile, completeBody + partialTail);

    const collected = [];
    let cursor: Record<string, unknown> = {};
    for (let step = 0; step < 5; step++) {
      const s = await readWorker(makeReq(sseFile, { maxEvents: 1, live: true, cursor }));
      collected.push(...s.events);
      cursor = s.cursor;
      if (!s.more) break;
    }
    expect(collected).toHaveLength(3);
    expect(collected[0]!.status).toBe('running');
    expect(collected[1]!.kind).toBe('tool_call');
    expect(collected[2]!.status).toBe('ok');

    const immSlice = await readWorker(makeReq(sseFile, { live: false }));
    expect(immSlice.gaps.truncated_frame).toBe(1);
    expect(immSlice.events).toHaveLength(3);

    const mixDir = makeDir();
    writeFileSync(join(mixDir, '001-corrupt.json'), '{not valid json');
    writeFileSync(
      join(mixDir, '002-subagent-messages.json'),
      JSON.stringify({
        items: [
          {
            id: 'toolu_01SUBMSG',
            source: 'tool',
            tool: 'read',
            text: 'CANARY_SUB_TEXT',
            createdAt: '2026-12-01T14:05:00.000Z',
          },
        ],
        cursor: null,
      }),
    );
    const mixSlice = await readWorker(makeReq(mixDir));
    expect(mixSlice.gaps.malformed_json).toBe(1);
    expect(mixSlice.events).toHaveLength(1);
    expect(mixSlice.events[0]!.tool).toBe('read');
    expect(JSON.stringify(mixSlice)).not.toContain('CANARY_');
  });
});
