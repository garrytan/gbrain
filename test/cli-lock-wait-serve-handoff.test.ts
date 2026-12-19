/**
 * A CLI command that finds the PGLite brain held by another command (not a serve) waits for the lock on the engine path.
 * If a `gbrain serve` takes the brain meanwhile (an agent session starting as the other command ends), the waiting
 * command used to fail pglite_busy, "Fix: kill <serve pid>", although that serve's owner socket can answer it: the
 * owner socket was only looked for before the wait. It now hands the call to the serve.
 *
 * Which waiter wins a released lock is a race, so the test makes the hand-over deterministic: this process holds the
 * lock as a plain command while the CLI waits, then binds an owner socket and relabels its lock record as a serve,
 * which is what the waiting CLI sees when a serve wins the lock (as test/persistence-local-client.test.ts does).
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquireLock, releaseLock } from '../src/core/pglite-lock.ts';
import { persistenceSocketPathForConfig, startPersistenceIpcServer, type PersistenceIpcRequest } from '../src/core/persistence/ipc.ts';

const BRAIN = '10000000-0000-4000-8000-000000000426';
const home = mkdtempSync(join(tmpdir(), 'gbrain-lock-handoff-'));
const config = { engine: 'pglite' as const, database_path: join(home, 'db') };
const env = { ...process.env, GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_BRAIN_ID: 'host',
  GBRAIN_NO_BANNER: '1', GBRAIN_SKIP_STARTUP_HOOKS: '1' };

beforeAll(() => {
  mkdirSync(join(home, '.gbrain', 'persistence'), { recursive: true });
  writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify(config));
  // The CLI's registration with the owner, as `gbrain init` leaves it.
  writeFileSync(join(home, '.gbrain', 'persistence', `${BRAIN}.cli.json`), JSON.stringify({ id: BRAIN, credential: 'a'.repeat(64), lane: 'cli' }), { mode: 0o600 });
});
afterAll(() => rmSync(home, { recursive: true, force: true }));

async function cli(args: string[], stdin?: string) {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, '../src/cli.ts'), ...args],
    { cwd: home, env, stdin: stdin === undefined ? 'ignore' : new TextEncoder().encode(stdin), stdout: 'pipe', stderr: 'pipe' });
  const timer = setTimeout(() => child.kill('SIGKILL'), 60_000);
  try { const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]); return { out, err, code }; }
  finally { clearTimeout(timer); }
}

test('a command waiting for the brain hands its call to the serve that takes it instead of failing pglite_busy', async () => {
  const lock = await acquireLock(config.database_path, { timeoutMs: 1000 });
  const seen: PersistenceIpcRequest[] = [];
  let binding: Awaited<ReturnType<typeof startPersistenceIpcServer>> = null;
  try {
    // Another command holds the brain: both calls find no owner socket and wait for the lock (30 s).
    const get = cli(['get', 'notes/hub', '--json']);
    const put = cli(['put', 'notes/new', '--json'], '---\ntitle: New\n---\n# New\n\nWritten while the brain changed hands.\n');
    await Bun.sleep(4000);
    // The brain passes to a serve: its owner socket answers, and the lock names a serve.
    binding = await startPersistenceIpcServer(persistenceSocketPathForConfig(config)!, { brainId: BRAIN, dispatch: async request => {
      seen.push(request);
      return request.operation === 'get_page' ? { slug: 'notes/hub', title: 'Hub', compiled_truth: 'Answered by the serve.' } : { status: 'created', slug: request.params.slug };
    } });
    writeFileSync(lock.lockPath!, JSON.stringify({ ...JSON.parse(readFileSync(lock.lockPath!, 'utf8')), subcommand: 'serve' }));
    const [read, write] = await Promise.all([get, put]);
    expect({ code: read.code, busy: read.err.includes('pglite_busy') }).toEqual({ code: 0, busy: false });
    expect(JSON.parse(read.out)).toMatchObject({ slug: 'notes/hub', compiled_truth: 'Answered by the serve.' });
    expect({ code: write.code, busy: write.err.includes('pglite_busy') }).toEqual({ code: 0, busy: false });
    expect(JSON.parse(write.out)).toMatchObject({ status: 'created', slug: 'notes/new' });
    // Each call reached the serve once; the write keeps the request id it had before the wait.
    expect(seen.map(request => request.operation).sort()).toEqual(['get_page', 'put_page']);
    expect(seen.find(request => request.operation === 'put_page')!.params.request_id).toMatch(/^[0-9a-f-]{36}$/);
  } finally {
    binding?.close();
    await releaseLock(lock);
  }
}, 90_000);
