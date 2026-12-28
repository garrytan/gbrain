/**
 * GST-4183: an agent's CLI call that a resident `gbrain serve` runs is checked against the agent policy as the agent's.
 *
 * 1. Protects: the CLI names its agent marker on a delegated operation, so the owner runs the call under that marker
 *    (interaction.ts withDelegatedAgentMarker) and the enforced policy guard refuses what it refuses on the cold path.
 * 2. Fails when: the delegated request leaves the marker out, and the guard reads only the serve's own environment, so
 *    an agent's `gbrain delete --purge` hard-deletes a page the owner's policy denies.
 * 3. Real seams: maybeDelegateLocalOperation against a real persistence IPC socket (its request validator) and a serve
 *    lock holder. The older-serve case puts a proxy in front of that socket that drops `agent_marker` from the
 *    capabilities answer, as a serve from before this release answers.
 *
 * The same for `purge_fact`: an owner that would purge on the confirmation token alone gets no purge without the
 * revision of its preview.
 */
import { describe, expect, test } from 'bun:test';
import { once } from 'node:events';
import net from 'node:net';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquireLock, releaseLock } from '../src/core/pglite-lock.ts';
import { maybeDelegateLocalOperation } from '../src/core/persistence/local-client.ts';
import { startPersistenceIpcServer, persistenceSocketPathForConfig, type PersistenceIpcRequest } from '../src/core/persistence/ipc.ts';
import { ownerWriteAgentMarker } from '../src/core/interaction.ts';
import { SERVED_STALE_MS, servedPath, writeServedSnapshot } from '../src/core/policy/served.ts';
import { withEnv } from './helpers/with-env.ts';

const BRAIN = '10000000-0000-4000-8000-000000004183';

async function servePolicyFixture(olderServe: boolean, lacks: readonly string[] = ['agent_marker', 'purge_revision', 'saved_rules']) {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-delegated-marker-'));
  const config = { engine: 'pglite' as const, database_path: join(dir, 'db') };
  mkdirSync(join(dir, '.gbrain', 'persistence'), { recursive: true });
  mkdirSync(config.database_path, { recursive: true });
  const lock = await acquireLock(config.database_path);
  const metadataPath = lock.lockPath ?? join(config.database_path, '.gbrain-lock', 'lock');
  writeFileSync(metadataPath, JSON.stringify({ ...JSON.parse(readFileSync(metadataPath, 'utf8')), subcommand: 'serve' }));
  writeFileSync(join(dir, '.gbrain', 'config.json'), JSON.stringify(config));
  writeFileSync(join(dir, '.gbrain', 'persistence', `${BRAIN}.cli.json`), JSON.stringify({ id: BRAIN, credential: 'b'.repeat(64), lane: 'cli' }), { mode: 0o600 });
  const calls: PersistenceIpcRequest[] = [];
  const discovery = persistenceSocketPathForConfig(config)!;
  const ownerPath = olderServe ? join(dir, 'owner.sock') : discovery;
  const binding = await startPersistenceIpcServer(ownerPath, {
    brainId: BRAIN,
    dispatch: async request => {
      calls.push(request);
      return { slug: request.params.slug, status: 'deleted', write_request: { request_id: request.params.request_id, state: 'committed', retry_after_ms: null } };
    },
  });
  const proxy = olderServe ? net.createServer(client => {
    let head = '';
    client.on('data', chunk => {
      head += chunk.toString('utf8');
      if (!head.includes('\n')) return;
      client.removeAllListeners('data');
      const upstream = net.connect(ownerPath);
      if (JSON.parse(head).kind !== 'capabilities') { upstream.write(head); client.pipe(upstream); upstream.pipe(client); return; }
      let answer = '';
      upstream.on('data', part => { answer += part.toString('utf8'); });
      upstream.on('end', () => {
        const frame = JSON.parse(answer);
        for (const name of lacks) delete frame.result[name];
        client.end(JSON.stringify(frame) + '\n');
      });
      upstream.write(head);
    });
  }) : undefined;
  if (proxy) { proxy.listen(discovery); await once(proxy, 'listening'); }
  const base = { GBRAIN_HOME: dir, GBRAIN_BRAIN_ID: 'host', GBRAIN_SOURCE: undefined, GBRAIN_DATABASE_URL: undefined, DATABASE_URL: undefined };
  return {
    dir, config, calls, base,
    async close() {
      if (proxy) { const closed = once(proxy, 'close'); proxy.close(); await closed; }
      if (binding) { const closed = once(binding.server, 'close'); binding.close(); await closed; }
      await releaseLock(lock);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('an agent call delegated to a resident serve carries its agent marker (GST-4183)', () => {
  test('an agent session names its marker on the delegated delete; the owner\'s own terminal names none', async () => {
    const fx = await servePolicyFixture(false);
    try {
      await withEnv({ ...fx.base, CLAUDECODE: '1' }, async () => {
        const del = await maybeDelegateLocalOperation('delete_page', { slug: 'notes/board-prep', purge: true }, fx.config, { brain: 'host', cwd: fx.dir });
        expect(del.handled).toBe(true);
        expect(fx.calls.at(-1)!.agent_marker).toBe('CLAUDECODE');
      });
      const cleared: Record<string, string | undefined> = {};
      const env = { ...process.env } as NodeJS.ProcessEnv;
      for (let m = ownerWriteAgentMarker(env); m; m = ownerWriteAgentMarker(env)) { cleared[m] = undefined; delete env[m]; }
      await withEnv({ ...fx.base, ...cleared }, async () => {
        expect((await maybeDelegateLocalOperation('delete_page', { slug: 'notes/board-prep', purge: true }, fx.config, { brain: 'host', cwd: fx.dir })).handled).toBe(true);
        expect(fx.calls.at(-1)!.agent_marker).toBeUndefined();
      });
    } finally {
      await fx.close();
    }
  }, 60_000);

  test('a serve that predates the marker still runs an agent\'s soft delete and refuses only the guarded purge', async () => {
    const fx = await servePolicyFixture(true);
    try {
      await withEnv({ ...fx.base, CLAUDECODE: '1' }, async () => {
        const soft = await maybeDelegateLocalOperation('delete_page', { slug: 'notes/board-prep' }, fx.config, { brain: 'host', cwd: fx.dir });
        expect(soft.handled).toBe(true);
        expect(fx.calls.at(-1)!.params.slug).toBe('notes/board-prep');
        expect(fx.calls.at(-1)!.agent_marker).toBeUndefined();
        const before = fx.calls.length;
        await expect(maybeDelegateLocalOperation('delete_page', { slug: 'notes/board-prep', purge: true }, fx.config, { brain: 'host', cwd: fx.dir }))
          .rejects.toMatchObject({ code: 'owner_unavailable' });
        expect(fx.calls.length).toBe(before);
      });
    } finally {
      await fx.close();
    }
  }, 60_000);

  test('forget and purge_fact need a serve with the saved_rules capability while enforcement is on', async () => {
    for (const [olderServe, mode, runs, published] of [[true, 'enforced', false], [true, null, false], [true, 'advisory', true], [false, 'enforced', true], [false, null, true],
      [true, 'advisory', false, 'old'], [true, 'advisory', false, 'unverified'], [true, 'advisory', false, 'unreadable'], [true, 'advisory', false, 'another brain']] as ReadonlyArray<[boolean, 'enforced' | 'advisory' | null, boolean, string?]>) {
      const fx = await servePolicyFixture(olderServe);
      try {
        await withEnv({ ...fx.base, CLAUDECODE: '1' }, async () => {
          if (mode) writeServedSnapshot({ schema_version: 1, brain: null, generation: 'test', written_at: new Date(Date.now() - (published === 'old' ? 2 * SERVED_STALE_MS : 0)).toISOString(), stale_after_ms: SERVED_STALE_MS,
            enforcement: { mode, unverified: published === 'unverified' }, scopes: [], tool_map: [], tool_map_unverified: false });
          if (published === 'unreadable') writeFileSync(servedPath(), '{');
          if (published === 'another brain') writeFileSync(join(fx.dir, '.gbrain', 'mounts.json'), JSON.stringify({ version: 1, mounts: [{ id: 'work', path: fx.dir, engine: 'pglite', database_path: fx.config.database_path, enabled: true }] }));
          for (const [operation, params] of [['forget', { id: '7' }], ['purge_fact', { id: '7', confirm: 'abcdef12', expected_revision: 'e'.repeat(16) }]] as const) {
            const before = fx.calls.length;
            const call = maybeDelegateLocalOperation(operation, params, fx.config, { brain: published === 'another brain' ? 'work' : 'host', cwd: fx.dir });
            if (runs) expect((await call).handled).toBe(true);
            else await expect(call).rejects.toMatchObject({ code: 'owner_unavailable' });
            expect(fx.calls.length).toBe(runs ? before + 1 : before);
          }
        });
      } finally {
        await fx.close();
      }
    }
  }, 60_000);
});

describe('a fact purge delegated to a resident serve names its preview', () => {
  for (const older of [true, false]) test(older ? 'a serve that would purge on the token alone gets no purge without a revision, and every other call' : 'a current serve gets every call and refuses that purge itself', async () => {
    const fx = await servePolicyFixture(older, ['purge_revision']);
    try {
      await withEnv(fx.base, async () => {
        const send = (params: Record<string, unknown>) => maybeDelegateLocalOperation('purge_fact', { id: 7, ...params }, fx.config, { brain: 'host', cwd: fx.dir });
        const purge = send({ confirm: '0a1b2c3d' });
        // A current serve refuses it itself (submitPurgeFactMutation).
        if (older) await expect(purge).rejects.toMatchObject({ code: 'confirmation_required', fix: { argv: ['gbrain', 'forget', '7', '--purge', '--dry-run', '--json'] } });
        else expect((await purge).handled).toBe(true);
        expect(fx.calls).toHaveLength(older ? 0 : 1);
        for (const params of [{ confirm: '0a1b2c3d', expected_revision: 'e'.repeat(16) }, { dry_run: true }, { status: true, request_id: BRAIN }, { match: 'a kite' }]) {
          const before = fx.calls.length;
          expect((await send(params)).handled).toBe(true);
          expect(fx.calls.slice(before).map(c => c.params)).toMatchObject([params]);
        }
      });
    } finally {
      await fx.close();
    }
  }, 60_000);
});
