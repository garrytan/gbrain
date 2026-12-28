/**
 * GST-5927 security boundary: get_stats over the live PGLite persistence IPC
 * socket is admitted for the trusted unrestricted local CLI (read scope,
 * sourceIds: ['*']) so `gbrain stats` never fails pglite_busy beside a live
 * serve, while untrusted stdio registrations and restricted local_cli grants
 * remain refused with permission_denied.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { createPersistenceIpcProvider } from '../src/core/persistence/provider.ts';
import { registerLocalWriter, type LocalRegistration } from '../src/core/persistence/identity.ts';
import {
  persistenceSocketPathForConfig,
  requestPersistenceOperation,
  startPersistenceIpcServer,
  type PersistenceIpcBinding,
} from '../src/core/persistence/ipc.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import { withEnv } from './helpers/with-env.ts';

let dir: string;
let engine: PGLiteEngine;
let socketPath: string;
let brainId: string;
let binding: PersistenceIpcBinding | null = null;
let cliReg: LocalRegistration;
let stdioReg: LocalRegistration;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'gbrain-gst5927-sec-'));
  const config = { engine: 'pglite' as const, database_path: join(dir, 'db') };
  await withEnv({ GBRAIN_HOME: dir, GBRAIN_BRAIN_ID: 'host', DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
    engine = new PGLiteEngine();
    await engine.connect(config);
    await engine.initSchema();
    const provider = await createPersistenceIpcProvider(engine, config);
    brainId = provider.brainId;
    socketPath = persistenceSocketPathForConfig(config)!;
    binding = await startPersistenceIpcServer(socketPath, provider);
    cliReg = await registerLocalWriter(engine, 'cli');
    stdioReg = await registerLocalWriter(engine, 'stdio');
  });
}, 120_000);

afterAll(async () => {
  if (binding) {
    const closed = once(binding.server, 'close');
    binding.close();
    await closed;
  }
  await disposePersistenceConsumer(engine);
  await engine.disconnect();
  rmSync(dir, { recursive: true, force: true });
}, 60_000);

async function callStats(registration: LocalRegistration) {
  return requestPersistenceOperation(socketPath, {
    version: 1,
    kind: 'operation',
    brain_id: brainId,
    operation: 'get_stats',
    params: {},
    registration,
    routing: { source: null, cwd: dir },
  });
}

describe('GST-5927: persistence IPC get_stats authorization boundary', () => {
  test('trusted unrestricted local_cli registration succeeds on get_stats', async () => {
    const out = await callStats(cliReg) as Record<string, unknown>;
    expect(typeof out.page_count).toBe('number');
    expect(typeof out.chunk_count).toBe('number');
  });

  test('untrusted stdio registration without admin scope is refused permission_denied on get_stats', async () => {
    await expect(callStats(stdioReg)).rejects.toMatchObject({ code: 'permission_denied' });
  });

  test('source-restricted local_cli registration without admin scope is refused permission_denied on get_stats', async () => {
    const original = await engine.executeRaw<{ grant_ceiling: unknown }>('SELECT grant_ceiling FROM persistence_local_writers WHERE id = $1', [cliReg.id]);
    await engine.executeRaw(
      `UPDATE persistence_local_writers SET grant_ceiling = $2::text::jsonb WHERE id = $1`,
      [cliReg.id, JSON.stringify({ sourceIds: ['default'], operations: null, scopes: ['read', 'write'], slugPrefixes: null })],
    );
    try {
      let err: unknown = null;
      try { await callStats(cliReg); } catch (e) { err = e; }
      expect(err).toBeInstanceOf(OperationError);
      expect((err as OperationError).code).toBe('permission_denied');
    } finally {
      await engine.executeRaw(
        `UPDATE persistence_local_writers SET grant_ceiling = $2::text::jsonb WHERE id = $1`,
        [cliReg.id, JSON.stringify(original[0].grant_ceiling)],
      );
    }
  });
});
