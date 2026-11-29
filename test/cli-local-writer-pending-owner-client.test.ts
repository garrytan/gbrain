/**
 * A CLI command that checks its local writer itself (repair file-drift `asLocalCli`, the keep_db admission
 * `admitKeepDbReconcile`) while the serve that owns the Rust brain still waits on an engine swap fence to register its
 * local writers (persistence/provider.ts `registerServeLocalWriters`, persistence/identity.ts `readLocalWriter`).
 *
 * The CLI process reaches the serve as an owner client, so the serve's pending lanes are not in its own memory. The
 * serve reports them on its persistence socket (`local_writers_pending`). The CLI must read them there and refuse with
 * the retryable writer_registration_pending. Fails on: writer_registration_required (no registration file yet) or
 * permission_denied (an old registration file whose row the swapped store does not hold), which send the user to a
 * credentials step for a wait of about a second. The control cases pin that a serve with no pending lane, or a socket
 * of another brain, keeps the old answers.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
});
