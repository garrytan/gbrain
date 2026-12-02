/**
 * A managed brain for connector parity cases: a scratch GBRAIN_HOME, a claimed and activated Git checkout (source
 * `work`, which managed mode needs), and one connector source registered before the claim. The Rust arm lifts the
 * managed hold first. The persistence consumer is disposed when `run` ends.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect } from 'bun:test';
import { createSource, rustArmMultiuser, type ParityBackend } from './harness.ts';
import { rustServedRequested, servedOwnerOf } from './rust-arm.ts';
import { liftManagedHold } from './rust-managed.ts';
import { withEnv } from '../helpers/with-env.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { writerAdminState } from '../../src/core/persistence/admin-intent.ts';
import { runPersistenceAdministration } from '../../src/core/persistence/administration.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';
import { ensureProcessRegistration } from '../../src/core/persistence/managed-registration.ts';

const GIT_ID = ['-c', 'user.name=Example', '-c', 'user.email=example@example.invalid'];

/**
 * Asserts the arm is the one named: multi-user exactly on a multi-user Rust arm. A served client has no store of its own
 * (GBRAIN_TEST_RUST_SERVED=1), so on the served Rust arm the owner behind it is the engine checked.
 */
export function expectArmMultiuser(engine: BrainEngine, backend: ParityBackend | string): void {
  const named = backend === 'rust' && rustServedRequested() ? servedOwnerOf(engine) : engine;
  expect((named as { multiuser?: boolean } | undefined)?.multiuser === true).toBe(backend === 'rust' && rustArmMultiuser() !== 'off');
}

/**
 * Runs `run(home, dir)` on a managed brain whose connector source `sourceId` has the config `config(home)` and the
 * directory `dir`. `home` also holds a synthetic helper token file (`helper-token`) for the helper-based kinds.
 * `seed`, when given, runs once the sources exist and before the claim, while the brain still takes direct page writes.
 */
export async function withManagedConnectorBrain<T>(engine: BrainEngine, backend: ParityBackend, sourceId: string,
  config: (home: string) => Record<string, unknown>, run: (home: string, dir: string) => Promise<T>, seed?: () => Promise<void>): Promise<T> {
  if (backend === 'rust') liftManagedHold(engine);
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-managed-connector-')));
  try {
    return await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, CONNECTOR_TEST_TOKEN: 'synthetic-token' }, async () => {
      await ensureProcessRegistration(engine, 'parity');
      const root = join(home, 'checkout');
      mkdirSync(join(root, 'notes'), { recursive: true });
      execFileSync('git', ['-C', root, 'init', '-q', '-b', 'main']);
      writeFileSync(join(root, 'notes', 'alice-example.md'), '---\ntitle: Alice Example\n---\nWorks at acme-example.\n');
      execFileSync('git', ['-C', root, 'add', '.']);
      execFileSync('git', ['-C', root, ...GIT_ID, 'commit', '-qm', 'notes']);
      writeFileSync(join(home, 'helper-token'), 'synthetic-helper-token-0123456789abcdef', { mode: 0o600 });
      await createSource(engine, backend, 'work', {}, root);
      const dir = join(home, sourceId);
      mkdirSync(dir);
      await createSource(engine, backend, sourceId, config(home), dir);
      if (seed) await seed();
      const reviewed = async (operation: string) => ({ admin_intent: operation, expected_state: await writerAdminState(engine) });
      await runPersistenceAdministration(engine, 'writer_claim', { source_id: 'work', path: root, ...await reviewed('writer_claim') });
      await runPersistenceAdministration(engine, 'writer_activate', { confirm_quiesced: true, ...await reviewed('writer_activate') });
      try { return await run(home, dir); } finally { await disposePersistenceConsumer(engine); }
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}
