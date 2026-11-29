/**
 * A CLI command that checks its local writer itself (repair file-drift `asLocalCli`, the keep_db admission
 * `admitKeepDbReconcile`) while the serve that owns the Rust brain still waits on an engine swap fence to register its
 * local writers (persistence/provider.ts `registerServeLocalWriters`, persistence/identity.ts `readLocalWriter`).
 *
 * The CLI process reaches the serve as an owner client, so the serve's pending lanes are not in its own memory. The
 * serve reports them on its persistence socket (`local_writers_pending`). The CLI must read them there and refuse with
 * the retryable writer_registration_pending. Fails on: writer_registration_required (no registration file yet) or
 * permission_denied (an old registration file whose row the swapped store does not hold), which send the user to a
 * credentials step for a wait of about a second. The control cases pin that a serve with no pending lane, a socket
 * of another brain, a socket that never answers, or a malformed answer keeps the old answers (fail closed).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareLocalIpcPath } from '../src/core/context/ipc-path.ts';
import { persistenceHome } from '../src/core/persistence/identity.ts';
import { startPersistenceIpcServer } from '../src/core/persistence/ipc.ts';
import { residentPersistenceSocketPath } from '../src/core/persistence/resident-owner.ts';
import { asLocalCli } from '../src/core/repair/file-drift.ts';
import { admitKeepDbReconcile } from '../src/core/repair/keep-db-policy.ts';
import { withEnv } from './helpers/with-env.ts';

const BRAIN = '00000000-0000-4000-8000-0000000000cc';
const OTHER_BRAIN = '00000000-0000-4000-8000-0000000000dd';
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

type Lane = 'cli' | 'stdio';

/** A CLI-side Rust engine that reaches the serve as its owner client; the swapped store holds no local writer row. */
function ownerClientEngine(databasePath: string) {
  let inserts = 0;
  return {
    kind: 'rust' as const, ownerRole: 'client' as const, databasePath,
    readPersistenceBrainId: async () => BRAIN,
    readLocalWriterRow: async () => undefined,
    insertLocalWriterRow: async () => { inserts++; return true; },
    get inserts() { return inserts; },
  };
}

async function withServe<T>(opts: { brainId?: string; pending: Lane[] }, run: (engine: ReturnType<typeof ownerClientEngine>, home: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-cli-pending-')); dirs.push(dir);
  const databasePath = join(dir, 'store');
  mkdirSync(databasePath, { recursive: true });
  const socketPath = residentPersistenceSocketPath('rust', { engine: 'rust', database_path: databasePath })!;
  const dispatched: unknown[] = [];
  const binding = await startPersistenceIpcServer(socketPath, {
    brainId: opts.brainId ?? BRAIN,
    pendingLocalWriters: () => opts.pending,
    dispatch: async request => { dispatched.push(request); return null; },
  });
  try {
    return await withEnv({ GBRAIN_HOME: dir }, async () => {
      const result = await run(ownerClientEngine(databasePath), persistenceHome());
      expect(dispatched).toEqual([]);
      return result;
    });
  } finally {
    binding?.close();
  }
}

/** A listener at the Rust store's persistence socket that answers each connection with `answer` (or never, for null). */
async function withRawSocket<T>(answer: string | null, run: (engine: ReturnType<typeof ownerClientEngine>) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-cli-pending-raw-')); dirs.push(dir);
  const databasePath = join(dir, 'store');
  mkdirSync(databasePath, { recursive: true });
  const socketPath = prepareLocalIpcPath(residentPersistenceSocketPath('rust', { engine: 'rust', database_path: databasePath })!, true);
  const sockets = new Set<Socket>();
  let requests = 0;
  const server = createServer(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    socket.once('data', () => { requests++; if (answer !== null) socket.end(answer); });
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(socketPath, () => resolve()); });
  try {
    const result = await withEnv({ GBRAIN_HOME: dir }, () => run(ownerClientEngine(databasePath)));
    expect(requests).toBeGreaterThan(0); // the probe reached this listener, so the answer below is its fail-closed reading
    return result;
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}
const capabilityReply = (result: Record<string, unknown>) => `${JSON.stringify({ version: 1, ok: true, result: { version: 1, operations: [], max_frame_bytes: 1024, ...result } })}\n`;

const codeOf = (promise: Promise<unknown>) => promise.then(() => 'ran', (error: { code?: string }) => error.code ?? String(error));
const writeOldRegistration = (home: string) => {
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, `${BRAIN}.cli.json`), JSON.stringify({ id: 'old-cli-writer', credential: 'old-credential', lane: 'cli' }));
};
const keepDb = (engine: ReturnType<typeof ownerClientEngine>) =>
  admitKeepDbReconcile(engine as never, {} as never, { passId: 'pass-1', remote: false, inTx: async () => {} });

describe('a CLI-side local writer check while the owning serve waits on the engine swap fence', () => {
  test('repair file-drift with no registration file yet is told to retry, and nothing runs', async () => {
    await withServe({ pending: ['cli', 'stdio'] }, async engine => {
      let ran = false;
      expect(await codeOf(asLocalCli(engine as never, async () => { ran = true; }))).toBe('writer_registration_pending');
      expect(ran).toBe(false);
      expect(engine.inserts).toBe(0);
    });
  });

  test('repair file-drift and the keep_db admission with an old registration file the swapped store lacks are told to retry', async () => {
    await withServe({ pending: ['cli'] }, async (engine, home) => {
      writeOldRegistration(home);
      let ran = false;
      expect(await codeOf(asLocalCli(engine as never, async () => { ran = true; }))).toBe('writer_registration_pending');
      expect(await codeOf(keepDb(engine))).toBe('writer_registration_pending');
      expect(ran).toBe(false);
    });
  });

  test('control: a serve with no pending cli lane keeps the credentials answers', async () => {
    await withServe({ pending: ['stdio'] }, async (engine, home) => {
      expect(await codeOf(asLocalCli(engine as never, async () => {}))).toBe('writer_registration_required');
      writeOldRegistration(home);
      expect(await codeOf(asLocalCli(engine as never, async () => {}))).toBe('permission_denied');
      expect(await codeOf(keepDb(engine))).toBe('permission_denied');
    });
  });

  test('control: a persistence socket that answers for another brain is not believed', async () => {
    await withServe({ brainId: OTHER_BRAIN, pending: ['cli'] }, async (engine, home) => {
      expect(await codeOf(asLocalCli(engine as never, async () => {}))).toBe('writer_registration_required');
      writeOldRegistration(home);
      expect(await codeOf(keepDb(engine))).toBe('permission_denied');
    });
  });

  test('fail closed: a persistence socket that never answers keeps writer_registration_required, after the 1 s bound', async () => {
    await withRawSocket(null, async engine => {
      let ran = false;
      const started = Date.now();
      expect(await codeOf(asLocalCli(engine as never, async () => { ran = true; }))).toBe('writer_registration_required');
      const elapsed = Date.now() - started;
      expect(elapsed).toBeGreaterThanOrEqual(900);
      expect(elapsed).toBeLessThan(5_000);
      expect(ran).toBe(false);
      expect(engine.inserts).toBe(0);
    });
  });

  test('fail closed: a malformed capabilities answer keeps writer_registration_required', async () => {
    const answers = {
      'no brain_id': capabilityReply({ local_writers_pending: ['cli'] }),
      'non-array local_writers_pending': capabilityReply({ brain_id: BRAIN, local_writers_pending: 'cli' }),
      'object local_writers_pending': capabilityReply({ brain_id: BRAIN, local_writers_pending: { 0: 'cli', length: 1 } }),
      'not JSON': 'cli pending\n',
    };
    for (const [name, answer] of Object.entries(answers)) {
      await withRawSocket(answer, async engine => {
        let ran = false;
        expect([name, await codeOf(asLocalCli(engine as never, async () => { ran = true; }))]).toEqual([name, 'writer_registration_required']);
        expect(ran).toBe(false);
        expect(engine.inserts).toBe(0);
      });
    }
  });
});
