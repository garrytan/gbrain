/**
 * Local jobs recovery reads must not become remote reads when their retry advice changes.
 * A real owner socket records whether any denied call reaches its engine. The same client
 * can inspect locally afterward, so a denial cannot pass because the socket is broken.
 */
import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { withRemoteCaller } from '../src/core/remote-caller.ts';
import { connectOwner, installOwnerClient } from '../src/core/rust-engine/owner-ipc/client.ts';
import { serveOwnerEngine } from '../src/core/rust-engine/owner-ipc/server.ts';

for (const member of [
  'readJobInsight', 'readJobStats', 'readPrivateQueueState', 'countDeadDreamSubmissionRows',
  'readJobSpendTree', 'readGlobalMaintenanceDeaths', 'readWaitingScopeState', 'getJob',
  'readLiveJobIds', 'readNotifierLease', 'holdsNotifierLease', 'listNotifierHostSourceRows',
  'readNotifierSources', 'readDueWantedMarkers', 'readSourceSyncShape', 'listSourceWantedMarkers',
  'readJobPrincipal', 'readJobSourceState', 'countOpenJobsByOwner', 'readSourceLastCommit',
  'listJobs', 'listSubagentMessages', 'listSubagentToolExecutions', 'readWantedMarkers',
  'readWriteRequestsByRequestId',
] as const) {
  test(`remote ${member} never reaches the owner; local inspection still works`, async () => {
    const dir = mkdtempSync(join('/var/tmp/', 'gbrain-jobs-remote-'));
    let calls = 0;
    const engine = {
      kind: 'pglite', capabilities: new Set<string>(),
      [member]: async () => { calls++; return []; },
    } as unknown as BrainEngine;
    const server = await serveOwnerEngine(engine, join(dir, 'owner.sock'));
    if (!server) throw new Error('owner socket did not start');
    let close: (() => void) | undefined;
    try {
      const client = { kind: 'rust', capabilities: new Set<string>() } as unknown as BrainEngine;
      close = installOwnerClient(client, await connectOwner(server.socketPath));
      const read = () => (client as unknown as Record<string, () => Promise<unknown>>)[member]!();
      const error = await withRemoteCaller(true, read).then(() => null, error => error);
      expect(error).toMatchObject({ code: 'engine_capability_missing' });
      expect(calls).toBe(0);
      expect(await read()).toEqual([]);
      expect(calls).toBe(1);
    } finally {
      close?.();
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
