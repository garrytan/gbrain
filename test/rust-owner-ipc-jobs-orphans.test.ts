import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { serveOwnerEngine } from '../src/core/rust-engine/owner-ipc/server.ts';
import { connectOwner, installOwnerClient } from '../src/core/rust-engine/owner-ipc/client.ts';
import { withReadDeadline } from '../src/core/read-deadline.ts';
import { withRequestSignal } from '../src/core/request-signal.ts';

// Real sockets and two clients test scheduling, not native storage or remote authorization.
for (const [write, read] of [
  ['upsertWantedMarker', 'readWantedMarkers'],
  ['attachWantedMarkerJob', 'readWantedMarkers'],
  ['claimNextJob', 'listJobs'],
  ['completeJob', 'getJob'],
  ['completeSubagentToolExecution', 'listSubagentToolExecutions'],
] as const) {
  test(`${read} waits for abandoned ${write}; unrelated reads remain available`, async () => {
    const dir = mkdtempSync(join('/var/tmp/', 'gbrain-jobs-orphan-'));
    let open!: () => void;
    let started!: () => void;
    const gate = new Promise<void>(resolve => { open = resolve; });
    const entered = new Promise<void>(resolve => { started = resolve; });
    let committed = false;
    let reads = 0;
    const engine = {
      kind: 'pglite', capabilities: new Set<string>(),
      [write]: async () => { started(); await gate; committed = true; return 'done'; },
      [read]: async () => { reads++; return { committed }; },
      getHealth: async () => ({ ok: true }),
    } as unknown as BrainEngine;
    const server = await serveOwnerEngine(engine, join(dir, 'owner.sock'), { permits: 4 });
    if (!server) throw new Error('owner socket did not start');
    const firstConnection = await connectOwner(server.socketPath);
    const secondConnection = await connectOwner(server.socketPath);
    const first = { kind: 'rust', capabilities: new Set<string>() } as unknown as BrainEngine;
    const second = { kind: 'rust', capabilities: new Set<string>() } as unknown as BrainEngine;
    const closeFirst = installOwnerClient(first, firstConnection);
    const closeSecond = installOwnerClient(second, secondConnection);
    const call = (target: BrainEngine, member: string) => (target as unknown as Record<string, () => Promise<unknown>>)[member]!();
    try {
      const controller = new AbortController();
      const pending = withRequestSignal(controller.signal, () => call(first, write)).then(() => null, error => error);
      await entered;
      controller.abort();
      expect(await pending).toMatchObject({ code: 'owner_unavailable', reason: 'outcome_unknown', retryable: false });
      const blocked = await withReadDeadline(Date.now() + 150, () => call(second, read)).then(() => null, error => error);
      expect(blocked).toMatchObject({ code: 'owner_unavailable', reason: 'earlier_call_running', retryable: false });
      expect(reads).toBe(0);
      expect(await withReadDeadline(Date.now() + 1000, () => call(second, 'getHealth'))).toEqual({ ok: true });
      open();
      expect(await call(second, read)).toEqual({ committed: true });
      expect(reads).toBe(1);
    } finally {
      open(); closeSecond(); closeFirst(); await server.close(); rmSync(dir, { recursive: true, force: true });
    }
  });
}
