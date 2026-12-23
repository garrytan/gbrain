/**
 * #13297: `runOwnedSourceSync`, the connector and plain-folder sync a process that holds the brain runs for its own
 * callers (#13296's upkeep), on PGLite and Postgres: its outcomes are told apart without reading text, a stopped run
 * leaves `last_sync_at` alone and the next one finishes it, and a busy source is `drain_lease_held`.
 */
import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { _uninstallOutputCaptureForTests } from '../src/core/cli-socket/output-capture.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { syncLockId, withRefreshingLock } from '../src/core/db-lock.ts';
import { readLocalWriter, registerLocalWriter, withVerifiedLocalRegistration } from '../src/core/persistence/identity.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { runOwnedSourceSync, runSourceSyncAdministration, sourceSyncAbandon, type SourceSyncPoll } from '../src/core/persistence/source-sync-run.ts';
import { createConnectorFixture } from './helpers/connector-fixture.ts';
import { slackFetch, slackTestToken, slackTs, type FakeSlack } from './helpers/slack-fixture.ts';
import { withEnv } from './helpers/with-env.ts';

const { engines, env, setup, teardown, boundSource } = createConnectorFixture();
const folder = mkdtempSync(join(tmpdir(), 'gbrain-owned-sync-'));
beforeAll(setup, 120_000);
afterAll(async () => { await teardown(); rmSync(folder, { recursive: true, force: true }); });

const DAY = 86_400_000, NOW = Date.now();
const holder = { kind: 'serve' as const, id: 'example-upkeep' };
const slack: FakeSlack = { teamId: 'TACME00001', users: { UALICE0001: { name: 'Alice Example' } }, calls: [], channels: [{ id: 'CGENERAL01', name: 'general',
  messages: [1, 2].map(d => ({ ts: slackTs(NOW - d * DAY), user: 'UALICE0001', text: `Synthetic day ${d}.` })) }] };

async function source(engine: BrainEngine, id: string, localPath: string | null, config: Record<string, unknown>) {
  await disposePersistenceConsumer(engine);
  await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)', [id, localPath, JSON.stringify(config)]);
  await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
}
const lastSync = async (engine: BrainEngine, id: string) => (await engine.executeRaw<{ at: string | null }>('SELECT last_sync_at::text AS at FROM sources WHERE id=$1', [id]))[0]!.at;

test('a connector sync stops where Slack paces it, resumes, and reports busy, nothing new and a refusal by code', async () => withEnv({ ...env, EXAMPLE_SLACK_TOKEN: slackTestToken() }, async () => {
  const answer = slackFetch(slack);
  let onHistory: (() => void) | undefined, hang: AbortController | undefined;
  const real = globalThis.fetch;
  const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async (input: string, init: RequestInit) => {
    if (!String(input).startsWith('https://slack.com/')) return real(input, init);
    if (String(input).includes('conversations.info')) onHistory?.();
    if (hang && String(input).includes('conversations.history')) return new Promise((_, reject) => {
      init.signal!.addEventListener('abort', () => reject(init.signal!.reason));
      hang!.abort(new Error('upkeep stopping'));
    });
    return answer(String(input), init);
  }) as typeof fetch);
  try {
    for (const engine of engines) {
      const id = 'owned-slack';
      await source(engine, id, null, { kind: 'slack', s_channels: 'CGENERAL01', s_record: 'database', s_token_env: 'EXAMPLE_SLACK_TOKEN', federated: false });
      const stop = new AbortController();
      let stoppedAt = 0;
      // The next call waits out Slack's request spacing when the stop arrives.
      onHistory = () => { onHistory = undefined; setTimeout(() => { stoppedAt = Date.now(); stop.abort(new Error('upkeep stopping')); }, 100); };
      expect(await runOwnedSourceSync(engine, { sourceId: id, holder, signal: stop.signal })).toMatchObject({ outcome: 'stopped' });
      expect(Date.now() - stoppedAt).toBeLessThan(3_000);
      expect(await lastSync(engine, id)).toBeNull();
      expect(await runOwnedSourceSync(engine, { sourceId: id, holder, deadlineAtMs: Date.now() + 1_500 })).toMatchObject({ outcome: 'stopped' });
      expect(await lastSync(engine, id)).toBeNull();
      // Three runs stopped inside the same request hold nothing: a stop is no failure of the channel it interrupted.
      for (let i = 0; i < 3; i++) {
        hang = new AbortController();
        expect(await runOwnedSourceSync(engine, { sourceId: id, holder, signal: hang.signal })).toMatchObject({ outcome: 'stopped' });
      }
      hang = undefined;
      await withRefreshingLock(engine, syncLockId(id), async () => {
        expect(await runOwnedSourceSync(engine, { sourceId: id, holder })).toEqual({ outcome: 'busy', code: 'drain_lease_held' });
      });
      expect(await runOwnedSourceSync(engine, { sourceId: id, holder })).toMatchObject({ outcome: 'synced', result: { added: 2 } });
      expect(await lastSync(engine, id)).not.toBeNull();
      expect(await runOwnedSourceSync(engine, { sourceId: id, holder })).toMatchObject({ outcome: 'up_to_date' });
      await withEnv({ EXAMPLE_SLACK_TOKEN: undefined }, async () => {
        expect(await runOwnedSourceSync(engine, { sourceId: id, holder })).toMatchObject({ outcome: 'failed', code: 'connector_auth_required' });
      });
    }
  } finally { fetchSpy.mockRestore(); }
}), 180_000);

test('a stop on a classic brain is no failure of the channel it interrupted, whatever its reason', async () => withEnv({ ...env, EXAMPLE_SLACK_TOKEN: slackTestToken() }, async () => {
  const answer = slackFetch(slack);
  const real = globalThis.fetch;
  let stop: AbortController | undefined;
  const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async (input: string, init: RequestInit) => {
    if (!String(input).startsWith('https://slack.com/')) return real(input, init);
    if (stop && String(input).includes('conversations.history')) return new Promise((_, reject) => {
      init.signal!.addEventListener('abort', () => reject(init.signal!.reason));
      stop!.abort(new Error('SIGINT'));
    });
    return answer(String(input), init);
  }) as typeof fetch);
  try {
    for (const engine of engines) {
      const id = 'owned-classic';
      await source(engine, id, null, { kind: 'slack', s_channels: 'CGENERAL01', s_record: 'database', s_token_env: 'EXAMPLE_SLACK_TOKEN', federated: false });
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      try {
        for (let i = 0; i < 3; i++) {
          stop = new AbortController();
          expect(await runOwnedSourceSync(engine, { sourceId: id, holder, signal: stop.signal })).toMatchObject({ outcome: 'stopped' });
          expect(await lastSync(engine, id)).toBeNull();
        }
        stop = undefined;
        expect(await runOwnedSourceSync(engine, { sourceId: id, holder })).toMatchObject({ outcome: 'synced', result: { added: 2 } });
      } finally { await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1'); }
    }
  } finally { fetchSpy.mockRestore(); }
}), 120_000);

test('a plain folder imports, then has nothing new', async () => withEnv(env, async () => {
  for (const engine of engines) {
    const { id, dir } = await boundSource(engine, {});
    writeFileSync(join(dir, 'example.md'), '# Example\n\nAn observation about acme-example.\n');
    expect(await runOwnedSourceSync(engine, { sourceId: id, holder, options: { noEmbed: true }, deadlineAtMs: Date.now() })).toMatchObject({ outcome: 'stopped' });
    expect(await lastSync(engine, id)).toBeNull();
    // The slice runs out before the import reaches its first file.
    const getSource = engine.getSource.bind(engine);
    const slow = spyOn(engine, 'getSource').mockImplementation(async (...args: Parameters<BrainEngine['getSource']>) => { await new Promise(r => setTimeout(r, 50)); return getSource(...args); });
    try {
      expect(await runOwnedSourceSync(engine, { sourceId: id, holder, options: { noEmbed: true }, deadlineAtMs: Date.now() })).toMatchObject({ outcome: 'stopped', result: { added: 0 } });
    } finally { slow.mockRestore(); }
    expect(await lastSync(engine, id)).toBeNull();
    expect(await runOwnedSourceSync(engine, { sourceId: id, holder, options: { noEmbed: true } })).toMatchObject({ outcome: 'synced', result: { added: 1 } });
    expect(await runOwnedSourceSync(engine, { sourceId: id, holder, options: { noEmbed: true } })).toMatchObject({ outcome: 'up_to_date' });
  }
}), 120_000);

test('a hosted run needs a verified CLI caller, asks only through its CLI, and is cancelled when that CLI stops polling', async () => withEnv({ ...env, EXAMPLE_SLACK_TOKEN: slackTestToken() }, async () => {
  const engine = engines.find(e => e.kind === 'pglite');
  if (!engine) return;
  await source(engine, 'owned-hosted', null, { kind: 'slack', s_channels: 'CGENERAL01', s_record: 'database', s_token_env: 'EXAMPLE_SLACK_TOKEN', federated: false });
  const start = { action: 'start', run_id: randomUUID(), args: ['--source', 'owned-hosted', '--no-embed'], cwd: folder, env: {}, brain: null, brain_id: 'host', interactive: false, pid: process.pid };
  await expect(runSourceSyncAdministration(engine, start)).rejects.toMatchObject({ code: 'permission_denied' });
  await registerLocalWriter(engine, 'cli');
  const registration = await readLocalWriter(engine, 'cli');
  const call = (params: Record<string, unknown>) => withVerifiedLocalRegistration(engine, registration!, () => runSourceSyncAdministration(engine, params));
  const real = globalThis.fetch;
  let aborted = false;
  const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(((input: string, init: RequestInit) => String(input).startsWith('https://slack.com/')
    ? new Promise((_, reject) => init.signal!.addEventListener('abort', () => { aborted = true; reject(init.signal!.reason); }))
    : real(input, init)) as typeof fetch);
  const abandon = { ...sourceSyncAbandon };
  Object.assign(sourceSyncAbandon, { ticks: 8, tickMs: 250 });
  try {
    expect(await call({ ...start, args: [...start.args, '--all'] })).toEqual({ hosted: false });
    // A scope flag that lost its value is the CLI's to refuse; dropped, it would sync another source or a whole folder.
    for (const args of [['--source'], ['--repo'], ['--source', 'owned-hosted', '--src-subpath'], ['--source', 'owned-hosted', '--exclude', '--no-embed'], ['--source', 'owned-hosted', '--include-hidden', '']]) {
      expect(await call({ ...start, args })).toEqual({ hosted: false });
    }
    await withEnv({ GBRAIN_SOURCE: undefined }, async () => expect(await call({ ...start, args: ['--repo'], env: { GBRAIN_SOURCE: 'owned-hosted' } })).toEqual({ hosted: false }));
    await expect(call({ ...start, args: [...start.args, '--dry-run'] })).rejects.toMatchObject({ code: 'invalid_params' });
    await expect(call({ ...start, env: { PATH: folder } })).rejects.toMatchObject({ code: 'invalid_params' });
    expect(await call(start)).toEqual({ hosted: true });
    expect(await call(start)).toEqual({ hosted: true });
    let after = 0;
    for (const end = Date.now() + 2_000; Date.now() < end;) {
      const poll = await call({ action: 'poll', run_id: start.run_id, after }) as unknown as SourceSyncPoll;
      expect(poll.done).toBeUndefined();
      after = poll.next;
    }
    expect(aborted).toBe(false);
    for (const end = Date.now() + 10_000; !aborted && Date.now() < end;) await new Promise(r => setTimeout(r, 50));
    expect(aborted).toBe(true);
    const last = await call({ action: 'poll', run_id: start.run_id, after }) as unknown as SourceSyncPoll;
    expect(last.done?.failure).toBeDefined();
    expect(await lastSync(engine, 'owned-hosted')).toBeNull();
    const other = await registerLocalWriter(engine, 'cli', undefined, true);
    await expect(withVerifiedLocalRegistration(engine, other, () => runSourceSyncAdministration(engine, { action: 'poll', run_id: start.run_id, after }))).rejects.toMatchObject({ code: 'owner_unavailable' });
  } finally { Object.assign(sourceSyncAbandon, abandon); fetchSpy.mockRestore(); _uninstallOutputCaptureForTests(); }
}), 60_000);

test('a hosted run starts with its first poll, and ends when the process of its CLI is gone', async () => withEnv({ ...env, EXAMPLE_SLACK_TOKEN: slackTestToken() }, async () => {
  const engine = engines.find(e => e.kind === 'pglite');
  if (!engine) return;
  await source(engine, 'owned-orphan', null, { kind: 'slack', s_channels: 'CGENERAL01', s_record: 'database', s_token_env: 'EXAMPLE_SLACK_TOKEN', federated: false });
  const registration = await registerLocalWriter(engine, 'cli');
  const call = (params: Record<string, unknown>) => withVerifiedLocalRegistration(engine, registration, () => runSourceSyncAdministration(engine, params));
  const real = globalThis.fetch;
  let reached = 0, aborted = false;
  const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(((input: string, init: RequestInit) => String(input).startsWith('https://slack.com/')
    ? (reached++, new Promise((_, reject) => init.signal!.addEventListener('abort', () => { aborted = true; reject(init.signal!.reason); })))
    : real(input, init)) as typeof fetch);
  const begin = async (id = 'owned-orphan') => {
    const cli = Bun.spawn([process.execPath, '-e', 'setInterval(() => {}, 1000)'], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
    const run_id = randomUUID();
    expect(await call({ action: 'start', run_id, args: ['--source', id, '--no-embed'], cwd: folder, env: {}, brain: null, brain_id: 'host', interactive: false, pid: cli.pid })).toEqual({ hosted: true });
    return { cli, run_id };
  };
  const read = new Map<string, number>();
  const poll = async (run_id: string) => {
    const poll = await call({ action: 'poll', run_id, after: read.get(run_id) ?? 0 }) as unknown as SourceSyncPoll;
    read.set(run_id, poll.next);
    return poll;
  };
  try {
    // Its start arrived and its process ended before it could poll, or its only poll arrived after that.
    const late = await begin();
    late.cli.kill('SIGKILL');
    await late.cli.exited;
    await poll(late.run_id).catch(() => undefined);
    // Stopped between its start and its first poll.
    const stopped = await begin();
    await call({ action: 'stop', run_id: stopped.run_id });
    expect((await poll(stopped.run_id)).done).toEqual({ exit_code: 130 });
    stopped.cli.kill('SIGKILL');
    await new Promise(r => setTimeout(r, 1_500));
    expect(reached).toBe(0);
    // Gone without a stop, long before a missing poll would tell.
    const running = await begin();
    for (const end = Date.now() + 20_000; !reached && Date.now() < end;) await poll(running.run_id);
    expect(reached).toBeGreaterThan(0);
    expect(aborted).toBe(false);
    running.cli.kill('SIGKILL');
    for (const end = Date.now() + 5_000; !aborted && Date.now() < end;) await new Promise(r => setTimeout(r, 50));
    expect(aborted).toBe(true);
    expect(await lastSync(engine, 'owned-orphan')).toBeNull();
    // A CLI this process cannot see is not hosted.
    expect(await call({ action: 'start', run_id: randomUUID(), args: ['--source', 'owned-orphan'], cwd: folder, env: {}, brain: null, brain_id: 'host', interactive: false, pid: running.cli.pid })).toEqual({ hosted: false });
    // The owner is blocked with work at hand while the CLI ends: once free, it admits none of that work, so no page and no embedding follows.
    const block = async (cli: ReturnType<typeof Bun.spawn>) => { cli.kill('SIGKILL'); await cli.exited; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1_500); };
    const requests = async (id: string) => (await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM persistence_requests WHERE source_id=$1', [id]))[0]!.n;
    const settled = async (run_id: string) => { for (const end = Date.now() + 20_000; Date.now() < end;) if (await poll(run_id).then(p => p.done, () => true)) return; throw new Error('the run did not end'); };
    const plain = await boundSource(engine, {});
    for (const n of [1, 2, 3]) writeFileSync(join(plain.dir, `example-${n}.md`), `# Example ${n}\n\nAn observation about acme-example.\n`);
    const folderRun = await begin(plain.id);
    const executeRaw = engine.executeRaw;
    let blocked = 0;
    const screen = spyOn(engine, 'executeRaw').mockImplementation((async function (this: BrainEngine, ...args: Parameters<BrainEngine['executeRaw']>) {
      const rows = await executeRaw.apply(this, args);
      if (!blocked && args[1]?.[0] === 'managed-file-import') { blocked++; await block(folderRun.cli); }
      return rows;
    }) as BrainEngine['executeRaw']);
    try { await settled(folderRun.run_id); } finally { screen.mockRestore(); }
    expect(blocked).toBe(1);
    expect(await requests(plain.id)).toBe(0);
    expect(await lastSync(engine, plain.id)).toBeNull();
    const chat = await begin();
    const answer = slackFetch(slack);
    fetchSpy.mockImplementation((async (input: string, init: RequestInit) => {
      if (!String(input).startsWith('https://slack.com/')) return real(input, init);
      if (String(input).includes('users.list')) { blocked++; await block(chat.cli); }
      return answer(String(input), init);
    }) as typeof fetch);
    await settled(chat.run_id);
    expect(blocked).toBe(2);
    expect(await requests('owned-orphan')).toBe(0);
  } finally { fetchSpy.mockRestore(); _uninstallOutputCaptureForTests(); }
}), 60_000);

test("an over-floor embedding cost is asked on the CLI's terminal, and never spent without one", async () => withEnv(env, async () => {
  const engine = engines.find(e => e.kind === 'pglite');
  if (!engine) return;
  const { id, dir } = await boundSource(engine, {});
  writeFileSync(join(dir, 'example.md'), '# Example\n\nAn observation about acme-example.\n');
  await engine.setConfig('sync.cost_gate_min_usd', '0');
  configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: { OPENAI_API_KEY: 'sk-test-example' } });
  const registration = await registerLocalWriter(engine, 'cli');
  const call = (params: Record<string, unknown>) => withVerifiedLocalRegistration(engine, registration, () => runSourceSyncAdministration(engine, params));
  const hosted = async (interactive: boolean, yes: boolean) => {
    const run_id = randomUUID();
    let out = '', asked = 0;
    expect(await call({ action: 'start', run_id, args: ['--source', id], cwd: folder, env: {}, brain: null, brain_id: 'host', interactive, pid: process.pid })).toEqual({ hosted: true });
    for (let after = 0; ;) {
      const poll = await call({ action: 'poll', run_id, after }) as unknown as SourceSyncPoll;
      out += poll.output.map(([, text]) => text).join('');
      after = poll.next;
      if (poll.question) { asked++; await call({ action: 'answer', run_id, yes }); }
      if (poll.done) return { out, asked, done: poll.done };
    }
  };
  try {
    const declined = await hosted(true, false);
    expect(declined).toMatchObject({ asked: 1, done: { exit_code: null } });
    expect(declined.out).toContain('Cancelled.');
    expect(await lastSync(engine, id)).toBeNull();
    const unattended = await hosted(false, false);
    expect(unattended).toMatchObject({ asked: 0, done: { exit_code: null } });
    expect(await lastSync(engine, id)).not.toBeNull();
    expect((await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM content_chunks c JOIN pages p ON p.id=c.page_id WHERE p.source_id=$1 AND c.embedding IS NOT NULL', [id]))[0]!.n).toBe(0);
  } finally { resetGateway(); await engine.setConfig('sync.cost_gate_min_usd', '0.5'); _uninstallOutputCaptureForTests(); }
}), 60_000);
