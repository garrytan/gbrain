import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { opaqueId } from '../src/core/episodes/identity.ts';
import type { EpisodeRead, EpisodeScope } from '../src/core/episodes/types.ts';
import { readWorker } from '../src/core/episodes/workers.ts';

const dirs: string[] = [];
function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-ep-workers-'));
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
  source_id: 'src-eng',
  tenant: 'acme-example',
  project: 'demo-project',
  room: 'room-eng',
};

function makeReq(overrides: Partial<EpisodeRead> = {}): EpisodeRead {
  return {
    scope: SCOPE,
    input: {
      id: 'in-worker-1',
      origin: 'capy',
      producer: 'capy-prod',
      principal: 'operator-a',
      path: '',
    },
    cursor: {},
    dictionary: ['bash', 'read', 'google/gemini-4-neon', 'approval'],
    maxBytes: 1024 * 1024,
    maxEvents: 100,
    deadline: Date.now() + 30_000,
    since: '',
    until: '',
    live: false,
    ...overrides,
  };
}

describe('readWorker dispatcher & shared contracts', () => {
  test('rejects unsupported origin with invalid_input', async () => {
    const slice = await readWorker(
      makeReq({
        input: {
          id: 'in-other',
          origin: 'portable',
          producer: 'portable-prod',
          principal: 'operator-a',
          path: '/nonexistent',
        },
      }),
    );
    expect(slice.events).toEqual([]);
    expect(slice.more).toBe(false);
    expect(slice.retry).toBe('invalid_input');
    expect(slice.gaps.unsupported_origin).toBe(1);
  });

  test('rejects missing input path cleanly without throwing', async () => {
    const slice = await readWorker(
      makeReq({
        input: {
          id: 'in-missing',
          origin: 'capy',
          producer: 'capy-prod',
          principal: 'operator-a',
          path: join(tmpdir(), 'does-not-exist-gbrain-worker-999999'),
        },
      }),
    );
    expect(slice.events).toEqual([]);
    expect(slice.more).toBe(false);
    expect(slice.retry).toBe('invalid_input');
    expect(slice.gaps.missing_input).toBe(1);
  });

  test('rejects non-positive budgets cleanly', async () => {
    const dir = makeDir();
    const slice = await readWorker(
      makeReq({
        input: {
          id: 'in-zero-budget',
          origin: 'agentrun',
          producer: 'ar-prod',
          principal: 'operator-a',
          path: dir,
        },
        maxEvents: 0,
      }),
    );
    expect(slice.events).toEqual([]);
    expect(slice.retry).toBe('invalid_input');
    expect(slice.gaps.invalid_budget).toBe(1);
  });

  test('yields cleanly when deadline is already expired', async () => {
    const dir = makeDir();
    writeFileSync(
      join(dir, '001-run.json'),
      JSON.stringify({ run_id: 'run_01', status: 'running' }),
    );
    const slice = await readWorker(
      makeReq({
        input: {
          id: 'in-expired',
          origin: 'agentrun',
          producer: 'ar-prod',
          principal: 'operator-a',
          path: dir,
        },
        deadline: Date.now() - 1_000,
      }),
    );
    expect(slice.events).toEqual([]);
    expect(slice.more).toBe(true);
    expect(slice.retry).toBe('busy');
    expect(slice.gaps.deadline_exceeded).toBe(1);
  });

  test('preserves trusted pre-mapped handles across capy and agentrun adapters for cross-adapter joins', async () => {
    const dir = makeDir();
    const capyFile = join(dir, 'capy-page.json');
    const arFile = join(dir, 'ar-snap.json');
    writeFileSync(
      capyFile,
      JSON.stringify({
        items: [
          {
            id: 'toolu_01JOIN',
            source: 'tool',
            tool: 'bash',
            text: 'CANARY_JOIN_TEXT',
            createdAt: '2026-12-01T12:00:00.000Z',
          },
        ],
        cursor: null,
        beforeCursor: null,
      }),
    );
    writeFileSync(
      arFile,
      JSON.stringify({
        run_id: 'ar_run_raw_42',
        status: 'waiting',
        pending: { kind: 'approval' },
      }),
    );

    const sharedSession = opaqueId('session', 'shared', 'sess-1');
    const sharedRun = opaqueId('run', 'shared', 'run-1');
    const sharedWorker = opaqueId('worker', 'shared', 'worker-1');

    const capySlice = await readWorker(
      makeReq({
        input: {
          id: 'in-capy',
          origin: 'capy',
          producer: 'capy-prod',
          principal: 'operator-a',
          path: capyFile,
          session_id: sharedSession,
          run_id: sharedRun,
          worker_id: sharedWorker,
        },
      }),
    );
    const arSlice = await readWorker(
      makeReq({
        input: {
          id: 'in-ar',
          origin: 'agentrun',
          producer: 'ar-prod',
          principal: 'operator-a',
          path: arFile,
          session_id: sharedSession,
          run_id: sharedRun,
          worker_id: sharedWorker,
        },
      }),
    );

    expect(capySlice.events).toHaveLength(1);
    expect(arSlice.events).toHaveLength(1);
    expect(capySlice.events[0]!.session_id).toBe(sharedSession);
    expect(arSlice.events[0]!.session_id).toBe(sharedSession);
    expect(capySlice.events[0]!.run_id).toBe(sharedRun);
    expect(arSlice.events[0]!.run_id).toBe(sharedRun);
    expect(capySlice.events[0]!.worker_id).toBe(sharedWorker);
    expect(arSlice.events[0]!.worker_id).toBe(sharedWorker);
    expect(JSON.stringify(capySlice)).not.toContain('CANARY_');
  });
});
