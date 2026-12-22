/**
 * The active task gbrain saves in its home (integrations/continuity/turn1-envelope.json) is kept only while the brain is
 * confirmed to serve one person: every task change and every server start decide it again, and any other answer, a
 * failed read included, saves nothing and removes the saved task.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import cookieParser from 'cookie-parser';
import express from 'express';
import { runAccess } from '../src/commands/access.ts';
import { mountAdminConnections } from '../src/commands/serve-http-connections.ts';
import { mountAdminContinuity } from '../src/commands/serve-http-continuity.ts';
import { addMember, disableMember, enableMember, setMemberKind } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { loadRegistry } from '../src/core/brain-registry.ts';
import { approveAction, claimActionExecute, createTask, proposeAction } from '../src/core/continuity/index.ts';
import { createDegradedEngine } from '../src/core/degraded-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { BRAIN_AUDIENCE_ORIGIN_KEY } from '../src/core/facts/writeback-audience.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { OWNER_MEMBER_KEY } from '../src/core/search/private-visibility.ts';
import { runCli } from './helpers/cli-spawn.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { startServeHttp } from './helpers/serve-http.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const TOKEN = 'a'.repeat(64);
const saved = (home: string) => join(home, '.gbrain', 'integrations', 'continuity', 'turn1-envelope.json');
const roots: string[] = [];
const newHome = () => {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-saved-task-'));
  mkdirSync(join(home, '.gbrain'));
  roots.push(home);
  return home;
};
afterAll(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

/** The owner's admin API at `base`, signed in with `cookie`. */
async function adminApi(base: string, cookie: string) {
  const { csrf_token } = await (await fetch(`${base}/admin/api/v1/capabilities`, { headers: { Cookie: cookie } })).json() as { csrf_token: string };
  return async (path: string, body: Record<string, unknown>) => {
    const res = await fetch(`${base}/admin/api/v1/continuity/${path}`, { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json', 'X-GBrain-CSRF': csrf_token }, body: JSON.stringify(body) });
    expect([path, res.status]).toEqual([path, path === 'tasks' ? 201 : 200]);
    return await res.json() as { task: { task_id: string } };
  };
}

/** The admin API over `engine` in this process, its saved task in `home`. */
function mounted(engine: BrainEngine, home: string, fn: (post: Awaited<ReturnType<typeof adminApi>>) => Promise<void>) {
  return withEnv({ GBRAIN_HOME: home }, () => serveAdmin(engine, home, fn));
}
async function serveAdmin(engine: BrainEngine, home: string, fn: (post: Awaited<ReturnType<typeof adminApi>>) => Promise<void>) {
  const app = express();
  app.use(cookieParser());
  const server = app.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const ctx = { engine, issuerUrl: new URL(base), requireAdmin: ((_q, _s, next) => next()) as express.RequestHandler, usageGbrainHome: home };
  mountAdminConnections(app, ctx);
  mountAdminContinuity(app, ctx);
  try { await fn(await adminApi(base, 'gbrain_admin=s')); }
  finally { server.close(); }
}

for (const kind of testBackends()) describe(`the saved active task (${kind})`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  beforeAll(async () => {
    if (kind === 'postgres') { const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!); engine = pg.engine; close = pg.close; return; }
    const pglite = new PGLiteEngine();
    await pglite.connect({});
    await pglite.initSchema();
    engine = pglite;
    close = () => pglite.disconnect();
  }, 120_000);
  afterAll(async () => { await close?.(); }, 60_000);
  const recheck = async (on: BrainEngine, home: string, env: Record<string, string | undefined> = {}) => {
    const { recheckSavedTurn1Task } = await import('../src/commands/continuity-turn1-snapshot.ts');
    await withEnv({ GBRAIN_HOME: home, GBRAIN_BRAIN_ID: undefined, ...env }, () => recheckSavedTurn1Task(on));
  };
  /** The same engine, with one member replaced. */
  const withMember = (member: string, fn: (...args: any[]) => unknown) => new Proxy(engine, { get: (t, k) => (k === member ? fn : typeof (t as any)[k] === 'function' ? (t as any)[k].bind(t) : (t as any)[k]) }) as BrainEngine;
  const failing = (member: string) => withMember(member, async () => { throw new Error('unreadable'); });
  /** Failing only the read that says who holds the credentials a client used. */
  const bindingsUnread = () => withMember('executeRaw', async (sql: string, params?: unknown[]) => { if (sql.includes('SELECT name, member_id FROM access_tokens')) throw new Error('unreadable'); return engine.executeRaw(sql, params as never); });
  const usageUnread = () => withMember('executeRaw', async (sql: string, params?: unknown[]) => { if (sql.includes('mcp_request_log')) throw new Error('unreadable'); return engine.executeRaw(sql, params as never); });
  const configured = (key: string, value: string) => withMember('getConfig', async (k: string) => k === key ? value : engine.getConfig(k));
  const block = (home: string) => (JSON.parse(readFileSync(saved(home), 'utf8')) as { rendered_block: string }).rendered_block;
  const task = (title: string, extra: Record<string, unknown> = {}) => ({ title, source_id: 'default', owner_id: 'owner', requires_confirmed_send: false, ...extra });

  test('a one-person brain saves its task, and a server start writes it again from this brain', async () => {
    const home = newHome();
    await mounted(engine, home, async (post) => {
      const { task: mine } = await post('tasks', task('One person'));
      const text = readFileSync(saved(home), 'utf8');
      expect(text).toContain(mine.task_id);
      const before = block(home);
      await recheck(engine, home);
      expect(block(home)).toBe(before);
      // Another brain's text under an id this brain also uses.
      writeFileSync(saved(home), text.replaceAll('One person', 'Another brain'));
      await recheck(engine, home);
      expect(block(home)).toBe(before);
      for (const other of [text.replaceAll(mine.task_id, 'tsk_another_brain'), text.replaceAll(`"task_id": "${mine.task_id}"`, '"task_id": ""'), '{ cut off']) {
        writeFileSync(saved(home), other);
        await recheck(engine, home);
        expect(existsSync(saved(home))).toBe(false);
      }
      writeFileSync(saved(home), text);
      await post('task_complete', { task_id: mine.task_id, owner_id: 'owner' });
      expect(existsSync(saved(home))).toBe(false);
    });
  });

  test('an answer that cannot be read saves nothing and removes the saved task', async () => {
    const [{ id }] = await engine.executeRaw<{ id: string }>("INSERT INTO access_tokens (name, token_hash) VALUES ('harness-example', 'hash-example') RETURNING id::text AS id") as [{ id: string }];
    await engine.executeRaw("INSERT INTO mcp_request_log (token_name, operation, latency_ms, status) VALUES ('harness-example', 'query', 1, 'success')");
    try {
      for (const on of [failing('hasNonOwnerAccessHolder'), failing('getConfig'), bindingsUnread(), usageUnread(), configured('brain.audience', 'team'), configured('brain.audience', 'shared'), configured('access.serves', 'several'), '{ cut off' as const, '["shared"]' as const, '{"engine":"pglite","brain":{"audience":"team"}}' as const]) {
        const home = newHome();
        await mounted(engine, home, async (post) => { await post('tasks', task('Before')); });
        const text = readFileSync(saved(home), 'utf8');
        if (typeof on === 'string') writeFileSync(join(home, '.gbrain', 'config.json'), on);
        const broken = typeof on === 'string' ? engine : on;
        await recheck(broken, home);
        expect(existsSync(saved(home))).toBe(false);
        writeFileSync(saved(home), text);
        await mounted(broken, home, async (post) => { await post('tasks', task('After')); });
        expect(existsSync(saved(home))).toBe(false);
      }
    } finally {
      await engine.executeRaw('DELETE FROM access_tokens WHERE id = $1::uuid', [id]);
      await engine.executeRaw("DELETE FROM mcp_request_log WHERE token_name = 'harness-example'");
    }
  });

  test('the config.json of the home a server saves to decides, not the one in GBRAIN_HOME', async () => {
    const home = newHome();
    await mounted(engine, home, async (post) => { await post('tasks', task('Mine')); });
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', brain: { audience: 'shared' } }));
    const { recheckSavedTurn1Task } = await import('../src/commands/continuity-turn1-snapshot.ts');
    await withEnv({ GBRAIN_HOME: newHome() }, () => recheckSavedTurn1Task(engine, join(home, '.gbrain')));
    expect(existsSync(saved(home))).toBe(false);
  });

  test('a linked config.json that cannot be reached saves nothing and removes the saved task', async () => {
    const home = newHome();
    await mounted(engine, home, async (post) => { await post('tasks', task('Mine')); });
    const text = readFileSync(saved(home), 'utf8');
    const settings = join(home, 'settings');
    mkdirSync(settings);
    writeFileSync(join(settings, 'config.json'), JSON.stringify({ engine: 'pglite', brain: { audience: 'shared' } }));
    symlinkSync(join(settings, 'config.json'), join(home, '.gbrain', 'config.json'));
    for (const hide of [() => chmodSync(settings, 0), () => { chmodSync(settings, 0o700); rmSync(settings, { recursive: true }); }]) {
      writeFileSync(saved(home), text);
      hide();
      await recheck(engine, home);
      expect(existsSync(saved(home))).toBe(false);
    }
  });

  test('a task of someone other than the current owner is not saved, and a server start removes it', async () => {
    const home = newHome();
    const asOwner = (title: string) => ({ ...task(title), owner_id: undefined });
    try {
      await addMember(engine, 'alice-example');
      await setOwner(engine, 'alice-example');
      await mounted(engine, home, async (post) => { await post('tasks', asOwner('Of Alice')); });
      const text = readFileSync(saved(home), 'utf8');
      await recheck(engine, home);
      expect(block(home)).toContain('Of Alice');
      await disableMember(engine, 'alice-example');
      await addMember(engine, 'bob-example');
      await setOwner(engine, 'bob-example');
      await recheck(engine, home);
      expect(existsSync(saved(home))).toBe(false);
      await mounted(engine, home, async (post) => {
        await post('tasks', asOwner('Of Bob'));
        expect(block(home)).toContain('Of Bob');
        await post('tasks', task('Of Alice again', { owner_id: 'alice-example' }));
        expect(existsSync(saved(home))).toBe(false);
      });
      // The former owner's file on a brain that names no owner any more.
      await disableMember(engine, 'bob-example');
      await engine.unsetConfig(OWNER_MEMBER_KEY);
      writeFileSync(saved(home), text);
      await recheck(engine, home);
      expect(existsSync(saved(home))).toBe(false);
      // The id tasks get on a brain that names no owner says nothing about who a member with that id is.
      await mounted(engine, home, async (post) => { await post('tasks', asOwner('Before anyone was named')); });
      const unnamed = readFileSync(saved(home), 'utf8');
      await addMember(engine, 'owner');
      await setOwner(engine, 'owner');
      for (const change of [async () => {}, () => disableMember(engine, 'owner'), () => engine.unsetConfig(OWNER_MEMBER_KEY)]) {
        await change();
        writeFileSync(saved(home), unnamed);
        await recheck(engine, home);
        expect(existsSync(saved(home))).toBe(false);
        await mounted(engine, home, async (post) => { await post('tasks', asOwner('Of a member named owner')); });
        expect(existsSync(saved(home))).toBe(false);
      }
      // An owner who was disabled while still named.
      await enableMember(engine, 'alice-example');
      await setOwner(engine, 'alice-example');
      await disableMember(engine, 'alice-example');
      writeFileSync(saved(home), text);
      await recheck(engine, home);
      expect(existsSync(saved(home))).toBe(false);
    } finally {
      await engine.unsetConfig(OWNER_MEMBER_KEY);
      await engine.executeRaw("DELETE FROM access_members WHERE id IN ('alice-example', 'bob-example', 'owner')");
    }
  });

  test('changing members or the owner with gbrain access removes a saved task the brain may no longer keep, at once', async () => {
    const access = (home: string, on: BrainEngine, ...args: string[]) => withEnv({ GBRAIN_HOME: home }, () => runAccess(on, args));
    // The new owner is stored, then the command fails when it reads the owner back.
    const unread = withMember('getConfig', async (key: string) => { if (key === OWNER_MEMBER_KEY) throw new Error('unreadable'); return engine.getConfig(key); });
    const exit = spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit ${code}`); }) as never);
    try {
      await addMember(engine, 'alice-example');
      await setOwner(engine, 'alice-example');
      for (const [on, ...change] of [[engine, 'owner', 'set', 'bob-example'], [unread, 'owner', 'set', 'bob-example'], [engine, 'owner', 'clear'], [engine, 'member', 'add', 'bob-example'], [engine, 'member', 'disable', 'alice-example'], [engine, 'member', 'kind', 'alice-example', 'audience']] as [BrainEngine, ...string[]][]) {
        const home = newHome();
        await mounted(engine, home, async (post) => { await post('tasks', { ...task('Of Alice'), owner_id: undefined }); });
        await access(home, engine, 'owner', 'set', 'alice-example');
        expect(block(home)).toContain('Of Alice');
        if (change[0] === 'owner') await disableMember(engine, 'alice-example');
        if (change[1] === 'set') await addMember(engine, 'bob-example');
        const changed = access(home, on, ...change);
        if (on === unread) await expect(changed).rejects.toThrow('exit');
        else await changed;
        expect(existsSync(saved(home))).toBe(false);
        await engine.executeRaw("DELETE FROM access_members WHERE id = 'bob-example'");
        await enableMember(engine, 'alice-example');
        await setMemberKind(engine, 'alice-example', 'person', { remote: false });
        await setOwner(engine, 'alice-example');
      }
    } finally {
      exit.mockRestore();
      await engine.unsetConfig(OWNER_MEMBER_KEY);
      await engine.executeRaw("DELETE FROM access_members WHERE id IN ('alice-example', 'bob-example')");
    }
  });

  test('a brain that becomes shared while a task change is being saved keeps no task', async () => {
    const home = newHome();
    let reads = 0;
    // One person at the first check, shared from the second on.
    await mounted(withMember('hasNonOwnerAccessHolder', async () => ++reads > 1), home, async (post) => { await post('tasks', task('Shared meanwhile')); });
    expect(reads).toBeGreaterThan(1);
    expect(existsSync(saved(home))).toBe(false);
  });

  test('a mount added while the server runs does not hide a shared audience in config.json', async () => {
    const home = newHome();
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', brain: { audience: 'shared' } }));
    mkdirSync(join(home, 'team'));
    writeFileSync(join(home, '.gbrain', 'mounts.json'), JSON.stringify({ version: 1, mounts: [{ id: 'team', path: join(home, 'team'), engine: 'pglite', database_path: join(home, 'team', 'brain.pglite'), enabled: true }] }));
    await engine.setConfig('brain.audience', 'personal');
    await engine.setConfig(BRAIN_AUDIENCE_ORIGIN_KEY, 'auto');
    try {
      await mounted(engine, home, async (post) => {
        for (const brain of [undefined, 'team']) {
          await withEnv({ GBRAIN_BRAIN_ID: brain }, async () => { await post('tasks', task(`Declared shared ${brain}`)); });
          expect(existsSync(saved(home))).toBe(false);
        }
      });
    } finally {
      await engine.unsetConfig('brain.audience');
      await engine.unsetConfig(BRAIN_AUDIENCE_ORIGIN_KEY);
    }
  });

  test('a server start leaves a task another server saves meanwhile', async () => {
    const home = newHome();
    await mounted(engine, home, async (post) => { await post('tasks', task('Older')); });
    const newer = readFileSync(saved(home), 'utf8').replaceAll('Older', 'Newer');
    for (const at of [1, 2]) {
      writeFileSync(saved(home), newer.replaceAll('Newer', 'Older'));
      let reads = 0;
      const racing = withMember('hasNonOwnerAccessHolder', async (owner: string) => { const shared = await engine.hasNonOwnerAccessHolder(owner); if (++reads === at + 1) writeFileSync(saved(home), newer); return shared; });
      await recheck(racing, home);
      expect(readFileSync(saved(home), 'utf8')).toBe(newer);
    }
  });

  test('a start check that cannot read the file again does not stop later changes', async () => {
    const home = newHome();
    await mounted(engine, home, async (post) => { await post('tasks', task('Before the failure')); });
    const text = readFileSync(saved(home), 'utf8');
    let reads = 0;
    // The saved file turns into a directory right before the check reads it again.
    await recheck(withMember('hasNonOwnerAccessHolder', async (owner: string) => { if (++reads === 2) { rmSync(saved(home)); mkdirSync(saved(home)); } return engine.hasNonOwnerAccessHolder(owner); }), home);
    rmSync(saved(home), { recursive: true });
    writeFileSync(saved(home), text);
    await mounted(withMember('hasNonOwnerAccessHolder', async () => true), home, async (post) => { await post('tasks', task('Shared after the failure')); });
    expect(existsSync(saved(home))).toBe(false);
  });

  test('changes are saved in the order they were made', async () => {
    const home = newHome();
    let first = true;
    const slowFirst = withMember('hasNonOwnerAccessHolder', async (owner: string) => { if (first) { first = false; await Bun.sleep(300); } return engine.hasNonOwnerAccessHolder(owner); });
    await mounted(slowFirst, home, async (post) => {
      const created = post('tasks', task('Done at once', { task_id: `tsk_order_${kind}` }));
      while (first) await Bun.sleep(5);
      await Promise.all([created, post('task_complete', { task_id: `tsk_order_${kind}`, owner_id: 'owner' })]);
    });
    // Completing a task saves the owner's next active one, if any; the finished one must not come back.
    expect(existsSync(saved(home)) ? readFileSync(saved(home), 'utf8') : '').not.toContain(`tsk_order_${kind}`);
  });

  test('the opened brain decides which saved task a server may touch, not the mounts file read later', async () => {
    const home = newHome();
    await mounted(engine, home, async (post) => { await post('tasks', task('Home')); });
    const text = readFileSync(saved(home), 'utf8');
    const mounts = join(home, '.gbrain', 'mounts.json');
    mkdirSync(join(home, 'team'));
    writeFileSync(mounts, JSON.stringify({ version: 1, mounts: [{ id: 'team', path: join(home, 'team'), engine: 'pglite', database_path: join(home, 'team', 'brain.pglite'), enabled: true }] }));
    const registry = await withEnv({ GBRAIN_HOME: home }, () => loadRegistry());
    const { engine: team } = await registry.getBrain('team');
    try {
      await team.initSchema();
      const recovered = createDegradedEngine({ initialError: new Error('unreachable'), reconnect: async () => team });
      const readOnly = (await registry.getBrain('team', { readOnly: true })).engine;
      await expect(recovered.getConfig('brain.audience')).rejects.toThrow('RECOVERED');
      // The mounted brain's server, its own entry still there and then removed while it starts.
      for (const id of ['team', undefined]) for (const audience of ['personal', 'shared']) {
        await team.setConfig('brain.audience', audience);
        for (const opened of [team, readOnly, recovered]) await recheck(opened, home, { GBRAIN_BRAIN_ID: id });
        await withEnv({ GBRAIN_BRAIN_ID: id }, () => mounted(recovered, home, async (post) => { await post('tasks', task('Team')); }));
        expect(readFileSync(saved(home), 'utf8')).toBe(text);
      }
    } finally { await team.disconnect(); }
    // The home's own server, its brain shared and a mount selected while it starts.
    await recheck(withMember('hasNonOwnerAccessHolder', async () => true), home, { GBRAIN_BRAIN_ID: 'team' });
    expect(existsSync(saved(home))).toBe(false);
  }, 60_000);

  test('an approval and a claim answer without waiting for the saved task', async () => {
    const owner = `claim-${kind}`, task_id = `tsk_claim_${kind}`;
    const ctx = { remote: false, ownerId: owner, sourceId: 'default' };
    await createTask(engine, ctx, { task_id, title: 'Claim' });
    const { intent } = await proposeAction(engine, { ...ctx, remote: true }, { task_id, op_id: 'op_1', channel: 'email', intent_kind: 'send_email', audience: ['team@example.com'], payload: { body: 'Hello' } });
    let save!: () => void;
    const saving = new Promise<void>((resolve) => { save = resolve; });
    const slow = { ...ctx, onTurn1Envelope: () => saving };
    const state = async (call: Promise<{ intent: { state: string } }>) => Promise.race([call.then((c) => c.intent.state), Bun.sleep(5_000).then(() => 'still waiting')]);
    try {
      expect(await state(approveAction(engine, slow, { task_id, intent_id: intent.intent_id, approved_by: owner }))).toBe('approved');
      expect(await state(claimActionExecute(engine, slow, { task_id, intent_id: intent.intent_id, harness_id: 'openclaw' }))).toBe('claiming');
    } finally { save(); }
  });

  test('a real server keeps the task across a restart, and loses it at the next start once the brain is shared', async () => {
    const home = newHome();
    const pg = kind === 'postgres' ? await isolatedPersistencePostgres(process.env.DATABASE_URL!) : null;
    const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'DATABASE_URL' && k !== 'GBRAIN_DATABASE_URL')), HOME: home, GBRAIN_HOME: home, GBRAIN_SKIP_STARTUP_HOOKS: '1', GBRAIN_ADMIN_BOOTSTRAP_TOKEN: TOKEN, GBRAIN_SWEEP: '0' } as Record<string, string>;
    const cli = async (...args: string[]) => { const r = await runCli(args, { cwd: home, env, home, timeoutMs: 90_000 }); expect([args[0], r.exitCode]).toEqual([args[0], 0]); };
    const serve = async (fn: (post: Awaited<ReturnType<typeof adminApi>>) => Promise<void>) => {
      const http = await startServeHttp({ cwd: home, env });
      try {
        const login = await fetch(`${http.base}/admin/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: TOKEN }) });
        expect(login.status).toBe(200);
        await fn(await adminApi(http.base, login.headers.get('set-cookie')!.split(';')[0]!));
      } finally { await http.stop(); }
    };
    try {
      await cli('init', ...(pg ? ['--url', pg.databaseUrl] : ['--pglite']), '--no-embedding');
      await serve(async (post) => { await post('tasks', { title: 'Mine', source_id: 'default' }); expect(existsSync(saved(home))).toBe(true); });
      const mine = block(home);
      await serve(async () => { expect(block(home)).toBe(mine); });
      const text = readFileSync(saved(home), 'utf8');
      for (const id of ['alice-example', 'bob-example']) await cli('access', 'member', 'add', id);
      expect(existsSync(saved(home))).toBe(false);
      writeFileSync(saved(home), text);
      await serve(async (post) => {
        expect(existsSync(saved(home))).toBe(false);
        await post('tasks', { title: 'Shared', source_id: 'default' });
        expect(existsSync(saved(home))).toBe(false);
      });
      // The stdio server a harness starts removes it too.
      writeFileSync(saved(home), text);
      const stdio = spawn(process.execPath, ['--no-env-file', join(import.meta.dir, '..', 'src', 'cli.ts'), 'serve'], { cwd: home, env, stdio: ['pipe', 'ignore', 'ignore'] });
      const exited = new Promise((resolve) => stdio.once('exit', resolve));
      try {
        for (const deadline = Date.now() + 60_000; existsSync(saved(home)) && Date.now() < deadline;) await Bun.sleep(100);
        expect(existsSync(saved(home))).toBe(false);
      } finally { stdio.stdin.end(); stdio.kill('SIGTERM'); await exited; }
    } finally { await pg?.close(); }
  }, 300_000);
});
