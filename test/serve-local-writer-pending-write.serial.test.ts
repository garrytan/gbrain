/**
 * A local CLI write that reaches a serve whose local writer registration waits on an engine swap fence
 * (persistence/provider.ts `registerServeLocalWriters`, persistence/identity.ts, persistence/local-client.ts).
 *
 * The serve starts on the fenced store without its cli and stdio registrations and makes them about a second after the
 * swap accepts the fence. A write in that window must be refused with a clear, retryable error and must not be
 * applied; the same command run again after the registration lands must be applied once. Fails on: the CLI told it
 * has no registration (permission_denied, a credentials step), the serve's stdio lane told it is unregistered
 * (writer_registration_required), a write that reaches the owner's dispatch while refused, or a retry that is lost.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerServeLocalWriters } from '../src/core/persistence/provider.ts';
import * as identity from '../src/core/persistence/identity.ts';
import { maybeDelegateLocalOperation } from '../src/core/persistence/local-client.ts';
import { persistenceSocketPathForConfig, startPersistenceIpcServer } from '../src/core/persistence/ipc.ts';
import { acquireLock, releaseLock } from '../src/core/pglite-lock.ts';
import { CODES } from '../src/core/error-registry.ts';
import { opError } from '../src/core/ops/contract.ts';
import { withEnv } from './helpers/with-env.ts';

const BRAIN = '00000000-0000-4000-8000-0000000000bb';
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

describe('a local write while the serve waits on the engine swap fence', () => {
  test('is refused retryable and not applied, and the same write run again after the registration lands is applied once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-serve-pending-')); dirs.push(dir);
    const config = { engine: 'pglite' as const, database_path: join(dir, 'db') };
    const rows = new Map<string, { id: string; lane: string; credential_hash: string; revoked_at: null }>();
    const fence = { on: true };
    const engine = {
      readPersistenceBrainId: async () => BRAIN,
      readLocalWriterRow: async (id: string) => rows.get(id) ?? null,
      insertLocalWriterRow: async (row: { id: string; lane: string; credentialHash: string }) => {
        if (fence.on) throw opError('engine_swap_write_fenced', 'An engine swap fences this store.', 'Wait for the swap.');
        rows.set(row.id, { id: row.id, lane: row.lane, credential_hash: row.credentialHash, revoked_at: null });
        return true;
      },
    };
    const applied: Array<{ operation: string; request_id: unknown }> = [];
    const lock = await acquireLock(config.database_path, { timeoutMs: 1000 });
    writeFileSync(lock.lockPath!, JSON.stringify({ ...JSON.parse(readFileSync(lock.lockPath!, 'utf8')), subcommand: 'serve' }));
    let binding: Awaited<ReturnType<typeof startPersistenceIpcServer>> | undefined;
    try {
      await withEnv({ GBRAIN_HOME: dir, GBRAIN_BRAIN_ID: 'host' }, async () => {
        await registerServeLocalWriters(engine as never, 5);
        // The serve's persistence socket, as createPersistenceIpcProvider builds it: capabilities report the waiting lanes.
        binding = await startPersistenceIpcServer(persistenceSocketPathForConfig(config)!, {
          brainId: BRAIN,
          pendingLocalWriters: () => (identity as { pendingLocalWriterLanes?: (b: string) => Array<'cli' | 'stdio'> }).pendingLocalWriterLanes?.(BRAIN) ?? [],
          dispatch: request => identity.withVerifiedLocalRegistration(engine as never, request.registration, async () => {
            applied.push({ operation: request.operation, request_id: request.params.request_id });
            return { slug: request.params.slug, status: 'created_or_updated' };
          }),
        });
        const params: Record<string, unknown> = { slug: 'notes/pending-window', content: 'body' };

        const refused = await maybeDelegateLocalOperation('put_page', params, config, { brain: 'host', cwd: dir })
          .then(() => null, (error: { code?: string; message?: string }) => error);
        expect(refused?.code).toBe('writer_registration_pending');
        expect(refused?.message).toContain('has not registered its cli local writer yet');
        expect(CODES.writer_registration_pending.retryable).toBe(true);
        expect(applied).toEqual([]);
        // A remote caller of this serve runs under the stdio registration: it is told to retry too.
        const stdio = await identity.readLocalWriter(engine as never, 'stdio').then(() => null, (error: { code?: string }) => error.code);
        expect(stdio).toBe('writer_registration_pending');

        fence.on = false;
        const deadline = Date.now() + 5_000;
        while (rows.size < 2 && Date.now() < deadline) await Bun.sleep(5);
        expect(rows.size).toBe(2);

        // The same command, run again: the write is applied once, under the request id the refused attempt carried.
        const requestId = params.request_id;
        expect(typeof requestId).toBe('string');
        const result = await maybeDelegateLocalOperation('put_page', params, config, { brain: 'host', cwd: dir });
        expect(result.handled).toBe(true);
        expect(applied).toEqual([{ operation: 'put_page', request_id: requestId }]);
      });
    } finally {
      binding?.close();
      await releaseLock(lock);
    }
  });
});
