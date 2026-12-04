/**
 * Engine parity: `gbrain sources restore` on a managed brain, through writer administration (the `source_lifecycle`
 * operation the CLI and the resident proxy send), on PGLite, Postgres and the Rust engine.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a managed restore of an archived source commits, federates the source again, and names the
 *    remote-written pages with no readers that the federation exposes (`pages_exposed`, #8982), with the same receipt on
 *    every engine. `--no-federate` restores without federating and names nothing.
 *  - Regression: after the restore committed, administration read the restored config with raw SQL
 *    (`SELECT config FROM sources`), which a Rust brain refuses (engine_capability_missing): the source came back, yet
 *    the command failed and named no exposed page.
 *  - Why existing coverage misses it: managed-on-rust.test.ts calls runManagedSourceLifecycle directly, past the
 *    administration tail, and source-federate-writes.test.ts restores an unmanaged source through the sources command.
 *  - Seam: real engines and a real Git checkout under a scratch GBRAIN_HOME; the remote write is a putPage under
 *    withCoordinatedWrite scoped to the source with an OAuth client principal.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect } from 'bun:test';
import { createSource, parityArms, type ParityBackend } from './harness.ts';
import { liftManagedHold } from './rust-managed.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { withEnv } from '../helpers/with-env.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { writerAdminState } from '../../src/core/persistence/admin-intent.ts';
import { runPersistenceAdministration } from '../../src/core/persistence/administration.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';
import { withCoordinatedWrite } from '../../src/core/persistence/context.ts';
import { __resetPrivateVisibilityCacheForTests } from '../../src/core/search/private-visibility.ts';

const { parityTest } = parityArms(testBackends());
/** The arms this file ran; with GBRAIN_TEST_REQUIRE_ALL_ENGINES=1 (the CI step) a missing arm fails instead of passing on fewer. */
const armsRan = new Set<string>();
afterAll(() => {
  if (process.env.GBRAIN_TEST_REQUIRE_ALL_ENGINES === '1') expect([...armsRan].sort()).toEqual(['pglite', 'postgres', 'rust']);
});

/** A Git checkout at `root` with one committed note, and its own identity so the managed Git effects can commit. */
function gitCheckout(root: string, note: string, body: string): void {
  mkdirSync(join(root, 'notes'), { recursive: true });
  execFileSync('git', ['-C', root, 'init', '-q', '-b', 'main']);
  execFileSync('git', ['-C', root, 'config', 'user.name', 'Example']);
  execFileSync('git', ['-C', root, 'config', 'user.email', 'example@example.invalid']);
  writeFileSync(join(root, 'notes', note), body);
  execFileSync('git', ['-C', root, 'add', '.']);
  execFileSync('git', ['-C', root, 'commit', '-qm', 'notes']);
}

/** Source `work` claimed on a one-note checkout and managed mode on, under a scratch GBRAIN_HOME. */
async function withManagedBrain<T>(engine: BrainEngine, backend: ParityBackend, run: (home: string) => Promise<T>): Promise<T> {
  if (backend === 'rust') liftManagedHold(engine);
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-managed-restore-')));
  try {
    return await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      const root = join(home, 'checkout');
      gitCheckout(root, 'alice-example.md', '---\ntitle: Alice Example\n---\nWorks at acme-example.\n');
      await createSource(engine, backend, 'work', {}, root);
      const reviewed = async (operation: string) => ({ admin_intent: operation, expected_state: await writerAdminState(engine) });
      await runPersistenceAdministration(engine, 'writer_claim', { source_id: 'work', path: root, ...await reviewed('writer_claim') });
      await runPersistenceAdministration(engine, 'writer_activate', { confirm_quiesced: true, ...await reviewed('writer_activate') });
      try { return await run(home); } finally { await disposePersistenceConsumer(engine); }
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

/** A lifecycle answer with its fresh ids blanked and the scratch home written `<home>`, so the arms compare. */
const receipt = (out: Record<string, unknown>, home: string) => {
  const { request_id: requestId, source_incarnation: _incarnation, ...rest } = out;
  return JSON.parse(JSON.stringify({ ...rest, ...(typeof requestId === 'string' ? { request_id: 'set' } : {}) }).split(home).join('<home>'));
};

describe('engine parity: managed source restore through writer administration', () => {
  parityTest('a managed restore federates the source again and names the remote-written pages it exposes', {
    methods: ['readSourceRow', 'readFederationExposedPages', 'insertOauthClient', 'topologyStore'],
    timeout: 180_000,
  }, async (engine, backend) => withManagedBrain(engine, backend, async (home) => {
    __resetPrivateVisibilityCacheForTests();
    const second = join(home, 'second');
    gitCheckout(second, 'dana-example.md', '---\ntitle: Dana Example\n---\nWorks at widget-co.\n');
    const lifecycle = async (params: Record<string, unknown>) => {
      try { return receipt(await runPersistenceAdministration(engine, 'source_lifecycle', params), home); }
      catch (e) { return { refused: (e as { code?: string }).code ?? String(e), message: (e as Error).message }; }
    };
    const steps: Record<string, unknown> = {};
    steps.add = receipt(await runPersistenceAdministration(engine, 'source_add', {
      options: { id: 'second', localPath: second, requestId: '00000000-0000-4000-8000-000000000001' },
      request_id: '00000000-0000-4000-8000-000000000001',
    }), home);
    await engine.insertOauthClient({ client_id: 'client-a', client_name: 'Client A', scope: 'read write', source_id: 'second', member_id: 'alice-example' } as never);
    const page = (title: string, frontmatter: Record<string, unknown> = {}) =>
      ({ type: 'note' as never, title, compiled_truth: `${title} body.`, timeline: '', frontmatter });
    // A remote-written page that names no readers (the restore exposes it) and one with readers (it does not).
    // A coordinated write scoped to `second` (the managed writer guard refuses an unscoped one), attributed to the client.
    await engine.transaction(tx => withCoordinatedWrite(tx, ['second'], async () => {
        await tx.putPage('notes/remote-one', page('Remote one'), { sourceId: 'second' });
        await tx.putPage('notes/remote-readers', page('Remote readers', { readable_by: ['member:alice-example'] }), { sourceId: 'second' });
    }, { requestId: null, principal: { kind: 'oauth_client', id: 'client-a' } } as never));
    // Whether `second` is archived after each step, so a restore that found the source already active (a noop) fails.
    const archived = async () => (await engine.readSourceRow('second'))?.archived ?? null;
    steps.archive = await lifecycle({ action: 'archive', source_id: 'second' });
    steps.archivedAfterArchive = await archived();
    steps.restore = await lifecycle({ action: 'restore', source_id: 'second' });
    steps.archivedAfterRestore = await archived();
    steps.federated = (await engine.getSource('second'))?.config as Record<string, unknown> | undefined;
    steps.archiveAgain = await lifecycle({ action: 'archive', source_id: 'second' });
    steps.archivedAfterArchiveAgain = await archived();
    steps.restoreIsolated = await lifecycle({ action: 'restore', source_id: 'second', refederate: false });
    steps.archivedAfterRestoreIsolated = await archived();
    steps.isolated = ((await engine.getSource('second'))?.config as Record<string, unknown> | undefined)?.federated ?? null;
    // What every engine must do, so equal arms cannot all be wrong together.
    expect(steps.restore).toMatchObject({ operation: 'restore', state: 'committed',
      pages_exposed: { count: 1, examples: [{ slug: 'notes/remote-one', member: 'alice-example' }] } });
    expect(steps.federated).toMatchObject({ federated: true });
    expect(steps.restoreIsolated).toMatchObject({ operation: 'restore', state: 'committed' });
    expect(steps.restoreIsolated).not.toHaveProperty('pages_exposed');
    expect(steps.isolated).toBe(false);
    expect([steps.archivedAfterArchive, steps.archivedAfterRestore, steps.archivedAfterArchiveAgain, steps.archivedAfterRestoreIsolated])
      .toEqual([true, false, true, false]);
    expect(steps.restore).not.toHaveProperty('noop', true);
    expect(steps.restoreIsolated).not.toHaveProperty('noop', true);
    armsRan.add(backend);
    return steps;
  }));
});
