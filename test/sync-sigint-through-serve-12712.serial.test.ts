/**
 * #12712: Ctrl-C on a `gbrain sync` that a live `gbrain serve` runs. On a managed Postgres brain the first Ctrl-C counted
 * as the second one, so the command left with exit 130 before it asked the serve to stop, and the sync went on there. On
 * an unmanaged PGLite brain the sync stopped but the command exited 0, so `gbrain sync && next` went on.
 *
 * Serial: the exit verdict, the SIGINT listeners and process.exit are process-wide.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { maybeDelegateManagedSyncToServe, maybeDelegateSyncToServe } from '../src/commands/sync-delegate.ts';
import * as forceExit from '../src/core/cli-force-exit.ts';
import { localIpcSocketPath } from '../src/core/context/ipc-path.ts';
import { ensureIpcSecret, resolveSocketPath, startResolveIpcServer } from '../src/core/context/resolve-ipc.ts';
import type { WireSyncResult } from '../src/core/context/sync-ipc.ts';
import type { ConsumerRow } from '../src/core/persistence/consumer-heartbeat.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { SyncInterrupted } from '../src/core/persistence/sync-stop-class.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { withEnv } from './helpers/with-env.ts';

const STOPPED = {
  status: 'partial', reason: 'timeout', fromCommit: null, toCommit: 'a'.repeat(40), added: 2, modified: 0, deleted: 0, renamed: 0,
  chunksCreated: 2, embedded: 0, filesImported: 2, pagesAffected: [], pagesAffectedTotal: 0,
} as WireSyncResult;
const ctrlC = () => { process.emit('SIGINT' as never); };

let home: string, server: net.Server | undefined, aborts: number, exits: unknown[], said: string[], restore: () => void;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'gbrain-sigint-serve-'));
  aborts = 0; exits = []; said = [];
  forceExit._resetCliExitVerdictForTests();
  const spies = [
    spyOn(process, 'exit').mockImplementation(((code: unknown) => { exits.push(code); }) as never),
    spyOn(process.stdout, 'write').mockImplementation((() => true) as never),
    spyOn(process.stderr, 'write').mockImplementation(((chunk: unknown) => { said.push(String(chunk)); return true; }) as never),
    spyOn(console, 'error').mockImplementation((...line: unknown[]) => { said.push(line.join(' ')); }),
  ];
  restore = () => spies.forEach(spy => spy.mockRestore());
});
afterEach(() => {
  restore();
  server?.close();
  forceExit._resetCliExitVerdictForTests();
  process.exitCode = 0;
  rmSync(home, { recursive: true, force: true });
});

/** A serve whose sync runs until it is asked to stop. `at` says when the user presses Ctrl-C, once. */
async function serve(sock: string, secret: string, at: 'start' | 'running'): Promise<void> {
  let pressed = false, polls = 0;
  const press = (when: typeof at) => { if (at === when && !pressed) { pressed = true; ctrlC(); } };
  server = await startResolveIpcServer(sock, {
    resolve: async () => null,
    sync_start: () => { press('start'); return { ok: true, protocol: 2 as const, jobId: 'job-1' }; },
    sync_status: () => {
      press('running');
      if (aborts > 0) return { ok: true, protocol: 2 as const, state: 'done' as const, sourceId: 'default', startedAt: 1, elapsedMs: 2, result: STOPPED };
      if (++polls > 20) return { ok: true, protocol: 2 as const, state: 'error' as const, startedAt: 1, elapsedMs: 2, jobError: 'the serve was never asked to stop' };
      return { ok: true, protocol: 2 as const, state: 'running' as const, startedAt: 1, elapsedMs: 1, phase: 'import' };
    },
    sync_abort: () => { aborts++; return { ok: true, protocol: 2 as const, state: 'aborting' as const }; },
  }, { secret }) ?? undefined;
  if (!server) throw new Error('could not bind the test socket');
}

describe('one Ctrl-C on a sync inside a live serve', () => {
  for (const at of ['running', 'start'] as const) {
    test(`managed Postgres brain, pressed ${at === 'start' ? 'while the serve accepts the job' : 'mid-sync'}: the serve is asked to stop and its summary comes back`, () =>
      withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
        const engine = new PGLiteEngine();
        await engine.connect({});
        const interrupt = new AbortController();
        const syncHandler = () => { forceExit.setCliExitSignal('SIGINT'); interrupt.abort(new SyncInterrupted()); };
        process.on('SIGINT', syncHandler);
        try {
          await engine.initSchema();
          const notes = join(home, 'notes');
          mkdirSync(notes);
          writeFileSync(join(notes, 'note.md'), '---\ntitle: Note\n---\nA synthetic note.\n');
          for (const args of [['init', '-q'], ['add', '-A'], ['commit', '-qm', 'notes']]) {
            execFileSync('git', ['-C', notes, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', '-c', 'commit.gpgsign=false', ...args], { stdio: 'pipe' });
          }
          await engine.executeRaw("INSERT INTO sources (id, name, local_path, config) VALUES ('notes', 'notes', $1, '{}')", [notes]);
          await claimWorktree(engine, 'notes', notes);
          await engine.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
          const sock = localIpcSocketPath(join(mkdtempSync(join(home, 's-')), 'r.sock'));
          await serve(sock, 'test-secret', at);
          const now = new Date().toISOString();
          const owner = { host_id: 'host', pid: 4242, nonce: 'n1', pid_ns: null, kind: 'serve', mode: 'full', started_at: now, renewed_at: now,
            restart_required: false, root_barrier_age_ms: null, pool: null, host_json_path: join(home, 'host.json'), persistence_home: home, minted_under: null, version: 'test' } as ConsumerRow;
          const outcome = await maybeDelegateManagedSyncToServe(engine, ['--source', 'notes', '--no-pull'],
            { sourceId: 'notes', noPull: true, drain: true, signal: interrupt.signal },
            { config: { engine: 'postgres', database_url: 'postgresql://example.invalid/brain' }, probe: async () => owner, socket: async () => ({ sock, secret: 'test-secret' }), env: {} });
          expect(exits).toEqual([]);
          expect(aborts).toBe(1);
          expect(outcome).toMatchObject({ kind: 'delegated', result: { status: 'partial', filesImported: 2 } });
          expect(said.join('\n')).toContain('Ctrl-C — aborting the delegated sync');
          expect(said.join('\n')).not.toContain('deadline reached');
        } finally {
          process.off('SIGINT', syncHandler);
          await disposePersistenceConsumer(engine);
          await engine.disconnect();
        }
      }), 120_000);
  }

  test('unmanaged PGLite brain: the command ends by SIGINT after the summary', () =>
    withEnv({ GBRAIN_HOME: home, GBRAIN_SYNC_NO_DELEGATE: undefined }, async () => {
      const dataDir = join(home, 'brain.pglite');
      mkdirSync(join(dataDir, '.gbrain-lock'), { recursive: true });
      const now = new Date().toISOString();
      writeFileSync(join(dataDir, '.gbrain-lock', 'lock'), JSON.stringify({ pid: process.pid, acquired_at: now, refreshed_at: now, command: '/x/gbrain/src/cli.ts serve', subcommand: 'serve' }));
      await serve(resolveSocketPath(dataDir), ensureIpcSecret(dataDir), 'running');
      expect(await maybeDelegateSyncToServe(dataDir, ['--source', 'default'])).toBe(true);
      expect({ aborts, exits }).toEqual({ aborts: 1, exits: [] });
      expect({ code: forceExit.currentExitCode(), signal: forceExit.currentExitSignal() }).toEqual({ code: 130, signal: 'SIGINT' });
    }), 60_000);
});
