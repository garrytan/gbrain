/**
 * Exit 19 (a fact purge, or a restore's purge replay, that this version cannot take further) starts no retry loop.
 *
 * 1. Protects: (a) after a purge ends at 19 while a page file still carries its linked entry, the persistence consumer, unattended
 *    upkeep, the queue and repeated managed syncs do nothing more for it: no new purge request, no effect run again, no
 *    job, no held file, and a second sync of the same commit has nothing to do. (b) A queued shell job whose command exits 19
 *    ends dead after its three default attempts, and later workers never pick it up again.
 * 2. Fails when: some automation takes the unproven rest of a purge for unfinished work and runs again for it.
 * 3. PGLite; the real CLI as a job, also on PostgreSQL when DATABASE_URL is set (test/postgres-unit-arms.txt).
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { runUnattendedMaintenance } from '../src/core/maintenance/run.ts';
import { shellHandler } from '../src/core/minions/handlers/shell.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { MinionWorker } from '../src/core/minions/worker.ts';
import { operations } from '../src/core/operations.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { startPersistenceConsumer } from '../src/core/persistence/service.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import type { PostgresEngine } from '../src/core/postgres-engine.ts';
import { withFileBeliefBrain } from './helpers/belief-ledger.ts';
import { openCopyableBrain } from './helpers/copyable-brain.ts';
import { testBackends } from './helpers/test-backends.ts';
import { waitFor } from './helpers/wait-for.ts';
import { withEnv } from './helpers/with-env.ts';

type Outcome = Record<string, any>;
const root = mkdtempSync(join(tmpdir(), 'gbrain-purge-auto-'));
const env = { GBRAIN_HOME: join(root, 'home'), GBRAIN_ALLOW_SHELL_JOBS: '1', OPENAI_API_KEY: undefined, VOYAGE_API_KEY: undefined, ANTHROPIC_API_KEY: undefined };
afterAll(() => rmSync(root, { recursive: true, force: true }));

const call = (engine: BrainEngine, name: string, params: Record<string, unknown>, sourceId = 'default') => operations.find(o => o.name === name)!.handler({
  engine, config: {}, sourceId, remote: false, dryRun: false, logger: { info() {}, warn() {}, error() {} },
} as unknown as OperationContext, params) as Promise<Outcome>;
const page = (slug: string, body = 'Body.') => `---\ntype: note\ntitle: ${slug}\n---\n# ${slug}\n\n${body}\n`;
async function remember(engine: BrainEngine, fact: string, sourceId = 'default'): Promise<number> {
  const saved = await call(engine, 'remember', { entity: 'people/alice-example', fact, provenance: 'test', visibility: 'world', request_id: randomUUID() }, sourceId);
  return Number(saved.fact_id ?? saved.id);
}
const settled = (engine: BrainEngine) => {
  startPersistenceConsumer(engine, {} as never);
  return waitFor(async () => !(await engine.executeRaw("SELECT 1 FROM persistence_effects WHERE state<>'committed' UNION ALL SELECT 1 FROM persistence_requests WHERE state IN ('queued','deferred','running','recovering')")).length,
    { timeoutMs: 60_000, label: 'effects committed' });
};
const purgeStatus = (engine: BrainEngine, request_id: string, sourceId = 'default') => call(engine, 'purge_fact', { status: true, request_id }, sourceId);
/** Everything a retry would leave behind: purge requests and effects with their last change, and jobs. */
const work = async (engine: BrainEngine) => ({
  requests: await engine.executeRaw("SELECT id::text AS id,state,updated_at::text AS touched FROM persistence_requests WHERE operation='purge_fact' ORDER BY 1"),
  effects: await engine.executeRaw("SELECT e.request_id::text AS id,e.kind,e.state,e.updated_at::text AS touched FROM persistence_effects e JOIN persistence_requests r ON r.id=e.request_id WHERE r.operation='purge_fact' ORDER BY 1,2"),
  jobs: await engine.executeRaw("SELECT id,name,status FROM minion_jobs ORDER BY id"),
});

test('after a purge ends at 19 with its entry still in a page file, upkeep and repeated syncs do nothing more for it', async () => {
  const source = 'unproven-sync';
  await withFileBeliefBrain(source, fb => fb.open(async b => {
    const git = (...args: string[]) => execFileSync('git', ['-C', b.root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', ...args], { stdio: 'ignore' });
    const sync = () => performManagedSync(b.engine, { sourceId: source, noPull: true });
    await b.put('people/alice-example', page('people/alice-example'));
    const id = await remember(b.engine, 'Acme Example stacked AUTOTOKEN crates.', source);
    await b.put('notes/one', page('notes/one', `## Timeline\n\n- **2026-12-22** | event_fact — Crates reworded\n  fact_id=${id}`));
    await b.engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    git('init', '-q', '-b', 'main'); git('add', '-A'); git('commit', '-qm', 'pages');
    await sync();
    await settled(b.engine);
    const dry = await call(b.engine, 'purge_fact', { id, dry_run: true }, source);
    const done = await call(b.engine, 'purge_fact', { id, confirm: dry.confirm_token, expected_revision: dry.expected_revision, request_id: randomUUID() }, source);
    await settled(b.engine);
    expect(await purgeStatus(b.engine, done.request_id, source)).toMatchObject({ exit_code: 19, incomplete_reason: 'last_commit_not_updated' });
    const before = await work(b.engine);
    expect(before.requests).toHaveLength(1);

    git('add', '-A'); git('commit', '-qm', 'after', '--allow-empty');
    expect(await purgeStatus(b.engine, done.request_id, source)).toMatchObject({ exit_code: 19, incomplete_reason: 'text_removal_not_supported' });
    const first = await sync() as Outcome;
    const second = await sync() as Outcome;
    const upkeep = await runUnattendedMaintenance(b.engine, { runner: 'test' } as never);
    expect(upkeep.exit).toBe(0);
    await settled(b.engine);
    expect(first.status).not.toBe('blocked_by_failures');
    expect({ status: second.status, held: second.held ?? 0 }).toEqual({ status: 'up_to_date', held: 0 });
    expect({ ...await work(b.engine), jobs: before.jobs }).toEqual(before);
    expect((await b.engine.executeRaw<{ name: string }>("SELECT name FROM minion_jobs WHERE data::text LIKE '%purge%'")).map(j => j.name)).toEqual([]);
    expect(await b.engine.executeRaw("SELECT 1 FROM timeline_entries WHERE summary LIKE '%Crates reworded%'")).toEqual([]);
  }));
}, 240_000);

for (const kind of testBackends()) describe(`a queued command that exits 19 (${kind})`, () => {
  test('ends dead after its three default attempts and is not picked up again', () => withEnv(env, async () => {
    const brain = await openCopyableBrain(kind, root), { engine } = brain;
    try {
      const queue = new MinionQueue(engine), runs = join(root, `runs-${kind}`);
      writeFileSync(runs, '');
      let command = 'exit 19', request = '', url: string | undefined;
      if (kind === 'postgres') {
        // The purge itself, by the real CLI: the first attempt runs it, the others get the same answer for the same request.
        await registerLocalWriter(engine, 'cli');
        await importFromContent(engine, 'people/alice-example', page('people/alice-example'), { noEmbed: true });
        const id = await remember(engine, 'Acme Example queued a crate.');
        await settled(engine);
        request = randomUUID();
        const { expected_revision } = await call(engine, 'purge_fact', { id, dry_run: true });
        url = (engine as PostgresEngine).connectedDatabaseUrl;
        command = `'${process.execPath}' '${resolve(import.meta.dir, '../src/cli.ts')}' forget ${id} --purge --yes --request-id ${request} --expected-revision ${expected_revision}; code=$?; echo "$code" >> '${runs}.codes'; for i in 1 2 3 4 5 6 7 8 9 10; do [ "$code" = 10 ] || break; sleep 1; '${process.execPath}' '${resolve(import.meta.dir, '../src/cli.ts')}' forget --purge --status --request-id ${request} >/dev/null; code=$?; done; exit $code`;
      }
      const job = await queue.add('shell', { cmd: `echo run >> '${runs}'; ${command}`, cwd: root, env: { HOME: root, GBRAIN_HOME: env.GBRAIN_HOME }, ...(request ? { inherit: ['database_url'] } : {}) }, { backoff_type: 'fixed', backoff_delay: 1, backoff_jitter: 0 }, { allowProtectedSubmit: true });
      const work = (until: () => Promise<boolean>) => withEnv(url ? { GBRAIN_DATABASE_URL: url } : {}, async () => {
        const worker = new MinionWorker(engine, { pollInterval: 25 });
        worker.register('shell', shellHandler as never);
        const running = worker.start();
        try { await waitFor(until, { timeoutMs: 180_000, label: 'job settled' }); } finally { worker.stop(); await running; }
      });
      await work(async () => (await queue.getJob(job.id))?.status === 'dead');
      const dead = (await queue.getJob(job.id))!;
      expect({ status: dead.status, attempts: dead.attempts_made, said: dead.error_text?.startsWith('exit 19') }).toEqual({ status: 'dead', attempts: 3, said: true });
      const until = Date.now() + 1_500;
      await work(async () => Date.now() > until);
      expect(readFileSync(runs, 'utf8')).toBe('run\nrun\nrun\n');
      if (request) {
        expect(await engine.executeRaw("SELECT 1 FROM persistence_requests WHERE operation='purge_fact'")).toHaveLength(1);
        expect((await purgeStatus(engine, request)).exit_code).toBe(19);
      }
    } finally { await brain.close(); }
  }), 300_000);
});
