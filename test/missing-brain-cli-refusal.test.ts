/**
 * #12353: a PGLite brain whose folder moved, or whose drive is not mounted, is refused by every command that opens it,
 * not only by doctor and serve: connecting would build a new, empty brain at the path and later writes would go there.
 * A path that never held a brain is still created on first use, and `gbrain init` is the explicit way to start over.
 * Real CLI subprocesses with a hermetic home; one brain is initialised and moved aside per case.
 */
import { afterAll, beforeAll, describe, expect, test as testRaw } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { statusReasonForError } from '../src/commands/serve-status.ts';
import { opError } from '../src/core/ops/contract.ts';
import { admitPgliteInitPath } from '../src/commands/init-existing-engine.ts';
import { installBrainOpenGuard } from '../src/cli/brain-open-guard.ts';
import { guardDatastoreOpen } from '../src/commands/doctor/missing-brain.ts';
import { setProcessPgliteCreateGuard } from '../src/core/pglite-create-guard.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { acquireLock, releaseLock } from '../src/core/pglite-lock.ts';
import { runCli } from './helpers/cli-spawn.ts';
import { deadPid } from './helpers/dead-pid.ts';
import { launchTty, ptySupported } from './helpers/tty-harness.ts';
import { withEnv } from './helpers/with-env.ts';

const SRC = join(import.meta.dir, '..', 'src');
const CLI = join(import.meta.dir, '..', 'src', 'cli.ts');
const test = (name: string, fn: () => Promise<void>) => testRaw(name, fn, 300_000);
const PAGE = (name: string) => `---\ntitle: ${name}\ntype: person\n---\n${name} works on the synthetic project.\n`;
const roots: string[] = [];
const newRoot = () => { const dir = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-missing-cli-'))); roots.push(dir); return dir; };
afterAll(() => { for (const dir of roots) rmSync(dir, { recursive: true, force: true }); });

let home: string, drive: string, store: string, away: string;
const configFile = () => join(home, '.gbrain', 'config.json');
const cli = (args: string[], stdin?: string, env?: Record<string, string>) => runCli(args, { home, cwd: home, timeoutMs: 120_000, stdin, env });
/** Every state a missing brain leaves on disk, each undone before the next. */
const STATES: Array<[string, () => () => void]> = [
  ['the parent folder moved too (a drive that unmounts with its mount point)', () => {
    renameSync(drive, away);
    return () => { rmSync(drive, { recursive: true, force: true }); renameSync(away, drive); };
  }],
  ['only the brain folder moved', () => {
    renameSync(store, away);
    return () => { rmSync(store, { recursive: true, force: true }); renameSync(away, store); };
  }],
  ['the drive unmounted and left an empty mount point', () => {
    renameSync(drive, away);
    mkdirSync(drive);
    return () => { rmSync(drive, { recursive: true, force: true }); renameSync(away, drive); };
  }],
  ['the brain folder is there but empty', () => {
    renameSync(store, away);
    mkdirSync(store);
    return () => { rmSync(store, { recursive: true, force: true }); renameSync(away, store); };
  }],
];

beforeAll(async () => {
  home = newRoot();
  drive = join(home, 'drive');
  store = join(drive, 'brain.pglite');
  away = join(home, 'away');
  const init = await cli(['init', '--pglite', '--no-embedding', '--path', store]);
  expect(init.exitCode, init.stderr).toBe(0);
  const put = await cli(['put', 'people/alice-example', '--content-origin', 'user_said'], PAGE('Alice Example'));
  expect(put.exitCode, put.stderr).toBe(0);
}, 300_000);

function expectRefused(r: { exitCode: number; stdout: string; stderr: string }, command: string): void {
  expect(r.exitCode, r.stdout + r.stderr).not.toBe(0);
  const text = r.stdout + r.stderr;
  expect(text).toContain('brain_missing');
  expect(text).toContain(`\`gbrain ${command}\` did not open it. Nothing was created there.`);
  expect(text).toContain(store);
  expect(text).not.toContain('Setting up brain schema');
}

describe('#12353 a configured brain that is not at its path', () => {
  for (const [label, remove] of STATES) {
    test(`${label}: reads and writes refuse, create nothing, and the brain works once it is back`, async () => {
      const restore = remove();
      try {
        const had = { drive: existsSync(drive), store: existsSync(store) };
        expectRefused(await cli(['stats']), 'stats');
        expectRefused(await cli(['put', 'people/bob-example', '--content-origin', 'user_said'], PAGE('Bob Example')), 'put');
        expectRefused(await cli(['search', 'synthetic', '--json']), 'search');
        expect({ drive: existsSync(drive), store: existsSync(store) }).toEqual(had);
        if (had.store) expect(readdirSync(store)).toEqual([]);
      } finally { restore(); }
      const get = await cli(['get', 'people/alice-example']);
      expect(get.exitCode, get.stderr).toBe(0);
    });
  }

  test('a command that opens the brain without the shared connect (auth list) refuses too', async () => {
    renameSync(store, away);
    try {
      expectRefused(await cli(['auth', 'list']), 'auth');
      expect(existsSync(store)).toBe(false);
    } finally { rmSync(store, { recursive: true, force: true }); renameSync(away, store); }
  });

  test('a selected mount is refused the same way, without pointing at gbrain init', async () => {
    const folder = join(home, 'team-brain');
    mkdirSync(folder, { recursive: true });
    const other = join(home, 'host.pglite');
    const original = readFileSync(configFile(), 'utf8');
    writeFileSync(join(home, '.gbrain', 'mounts.json'), JSON.stringify({ version: 1, mounts: [{ id: 'team', path: folder, engine: 'pglite', database_path: store, enabled: true }] }));
    writeFileSync(configFile(), JSON.stringify({ ...JSON.parse(original), database_path: other }));
    renameSync(store, away);
    try {
      const r = await cli(['--brain', 'team', 'stats']);
      expectRefused(r, 'stats');
      expect(r.stdout + r.stderr).toContain('mount `team`');
      expect(existsSync(store)).toBe(false);
    } finally {
      renameSync(away, store);
      writeFileSync(configFile(), original);
      rmSync(join(home, '.gbrain', 'mounts.json'));
    }
  });

  test('plain init refuses to rebuild it empty; init --pglite and init --path do, on request', async () => {
    renameSync(store, away);
    try {
      const plain = await cli(['init', '--no-embedding']);
      expectRefused(plain, 'init');
      expect(existsSync(store)).toBe(false);
      const json = await cli(['init', '--no-embedding', '--json']);
      expect(json.exitCode).not.toBe(0);
      expect(JSON.parse(json.stdout)).toMatchObject({ code: 'brain_missing', reason: 'missing_brain' });
      const explicit = await cli(['init', '--pglite', '--no-embedding', '--path', store]);
      expect(explicit.exitCode, explicit.stderr).toBe(0);
      expect((await cli(['get', 'people/alice-example'])).exitCode).not.toBe(0);
      expect(existsSync(join(store, 'PG_VERSION'))).toBe(true);
      rmSync(store, { recursive: true });
      const flagged = await cli(['init', '--pglite', '--no-embedding']);
      expect(flagged.exitCode, flagged.stderr).toBe(0);
      expect(JSON.parse(readFileSync(configFile(), 'utf8')).database_path).toBe(store);
    } finally { rmSync(store, { recursive: true, force: true }); renameSync(away, store); }
  });
});

describe('#12353 a missing brain the config or this home alone cannot point at', () => {
  test('a database-only brain on a drive that unmounts to an empty mount point: this home remembers it was opened', async () => {
    const h = newRoot();
    const mountPoint = join(h, 'drive'), path = join(mountPoint, 'brain.pglite'), unmounted = join(h, 'unmounted');
    const run = (args: string[]) => runCli(args, { home: h, cwd: h, timeoutMs: 120_000 });
    const init = await run(['init', '--pglite', '--no-embedding', '--db-only', '--path', path]);
    expect(init.exitCode, init.stderr).toBe(0);
    renameSync(mountPoint, unmounted);
    mkdirSync(mountPoint);
    const r = await run(['stats']);
    expect(r.exitCode, r.stdout + r.stderr).not.toBe(0);
    expect(r.stdout + r.stderr).toContain('brain_missing');
    expect(readdirSync(mountPoint)).toEqual([]);
    rmSync(mountPoint, { recursive: true });
    renameSync(unmounted, mountPoint);
    const back = await run(['stats']);
    expect(back.exitCode, back.stderr).toBe(0);
  });

  // [the link, the configured folder under the test home, where the link sits, where it leads]
  const LINKS = [['the parent folder', 'drive', 'drive', 'mounted'], ['the second link of a chain', 'top/inner', 'disk/inner', 'mounted'], ['a parent folder that leads into the gbrain home', 'drive', 'drive', '.gbrain']] as const;
  for (const [label, folder, link, target] of LINKS) test(`${label} is a link, later replaced by an empty folder: the configured path is remembered, not only where it led`, async () => {
    const h = newRoot();
    const path = join(h, folder, 'brain.pglite');
    const run = (args: string[]) => runCli(args, { home: h, cwd: h, timeoutMs: 120_000 });
    const init = await run(['init', '--pglite', '--no-embedding', '--db-only', '--path', join(h, target, 'brain.pglite')]);
    expect(init.exitCode, init.stderr).toBe(0);
    mkdirSync(join(h, 'disk'));
    symlinkSync(join(h, 'disk'), join(h, 'top'));
    symlinkSync(join(h, target), join(h, link));
    const config = join(h, '.gbrain', 'config.json');
    writeFileSync(config, JSON.stringify({ ...JSON.parse(readFileSync(config, 'utf8')), database_path: path }));
    const opened = await run(['stats']);
    expect(opened.exitCode, opened.stderr).toBe(0);
    rmSync(join(h, link));
    mkdirSync(join(h, link));
    const r = await run(['stats']);
    expect(r.stdout + r.stderr).toContain('brain_missing');
    expect(existsSync(join(path, 'PG_VERSION'))).toBe(false);
    rmSync(join(h, link), { recursive: true });
    symlinkSync(join(h, target), join(h, link));
    const back = await run(['stats']);
    expect(back.exitCode, back.stderr).toBe(0);
  });

  test('a Postgres URL in the environment does not let plain init rebuild the file\'s PGLite brain', async () => {
    renameSync(store, away);
    try {
      expectRefused(await cli(['init', '--no-embedding'], undefined, { GBRAIN_DATABASE_URL: 'postgresql://127.0.0.1:9/synthetic' }), 'init');
      expect(existsSync(store)).toBe(false);
    } finally { rmSync(store, { recursive: true, force: true }); renameSync(away, store); }
  });

  test('spaces around database_path do not hide the brain', async () => {
    const original = readFileSync(configFile(), 'utf8');
    writeFileSync(configFile(), JSON.stringify({ ...JSON.parse(original), database_path: `  ${store} ` }));
    try {
      renameSync(store, away);
      try {
        expectRefused(await cli(['stats']), 'stats');
        expect(existsSync(store)).toBe(false);
      } finally { rmSync(store, { recursive: true, force: true }); renameSync(away, store); }
      expect((await cli(['get', 'people/alice-example'])).exitCode).toBe(0);
      const doctor = await cli(['doctor', '--only', 'connection', '--json']);
      expect(doctor.stdout).not.toContain('brain_missing');
    } finally { writeFileSync(configFile(), original); }
  });

  test('the brain moves and config.json is repointed while a command waits for the lock: the old path stays empty', async () => {
    const original = readFileSync(configFile(), 'utf8');
    await withEnv({ HOME: home, GBRAIN_HOME: home }, async () => {
      setProcessPgliteCreateGuard(async (dir, stage, written) => guardDatastoreOpen(dir, 'put', stage, written));
      const holder = await acquireLock(store);
      try {
        const waiter = acquireLock(store, { timeoutMs: 20_000 });
        renameSync(store, away);
        writeFileSync(configFile(), JSON.stringify({ ...JSON.parse(original), database_path: away }));
        await releaseLock(holder);
        const refusal = await waiter.then(async (h) => { await releaseLock(h); return null; }, (e: unknown) => e);
        expect(refusal).toMatchObject({ code: 'brain_missing' });
        expect(existsSync(store)).toBe(false);
      } finally {
        setProcessPgliteCreateGuard(null);
        writeFileSync(configFile(), original);
        rmSync(store, { recursive: true, force: true });
        renameSync(away, store);
      }
    });
  });
});

describe('#12353 the first run after an upgrade, when this home has no record of the brain yet', () => {
  let engine: PGLiteEngine, reconnecting: PGLiteEngine;
  beforeAll(() => {
    engine = new PGLiteEngine();
    reconnecting = new PGLiteEngine(); // loses its drive while it is open
  });
  afterAll(async () => { await engine.disconnect(); await reconnecting.disconnect().catch(() => {}); });

  /** A database-only brain: no managed-root record, and its owner marker sits on the drive beside it. */
  async function upgradedHome() {
    const h = newRoot();
    const mountPoint = join(h, 'drive'), path = join(mountPoint, 'brain.pglite'), unmounted = join(h, 'unmounted');
    const run = (args: string[]) => runCli(args, { home: h, cwd: h, timeoutMs: 120_000 });
    const init = await run(['init', '--pglite', '--no-embedding', '--db-only', '--path', path]);
    expect(init.exitCode, init.stderr).toBe(0);
    rmSync(join(h, '.gbrain', 'opened-datastores'), { recursive: true, force: true });
    return { h, mountPoint, path, unmounted, run };
  }

  test('apply-migrations refuses before its own lock would recreate the drive folder', async () => {
    const { mountPoint, unmounted, run } = await upgradedHome();
    renameSync(mountPoint, unmounted);
    const r = await run(['apply-migrations', '--force-schema', '--json']);
    expect(r.exitCode, r.stdout + r.stderr).not.toBe(0);
    expect(r.stdout + r.stderr).toContain('brain_missing');
    expect(existsSync(mountPoint)).toBe(false);
  });

  test('a brain seen before the wait for its lock is not rebuilt when the whole drive goes during it', async () => {
    const { h, mountPoint, path, unmounted } = await upgradedHome();
    await withEnv({ HOME: h, GBRAIN_HOME: h }, async () => {
      const holder = await acquireLock(path);
      setProcessPgliteCreateGuard(async (dir, stage, written) => guardDatastoreOpen(dir, 'put', stage, written));
      try {
        const waiter = acquireLock(path, { timeoutMs: 20_000 });
        renameSync(mountPoint, unmounted);
        await releaseLock(holder);
        const refusal = await waiter.then(async (lock) => { await releaseLock(lock); return null; }, (e: unknown) => e);
        expect(refusal).toMatchObject({ code: 'brain_missing' });
        expect(existsSync(path)).toBe(false);
      } finally { setProcessPgliteCreateGuard(null); }
    });
  });

  /** What can be left at the old path once the brain is elsewhere and config.json names its new place. */
  const MOVES: Array<[string, (at: { h: string; mountPoint: string; path: string; unmounted: string }) => string]> = [
    ['the brain folder moved and its owner marker stayed', ({ h, path }) => { renameSync(path, join(h, 'moved.pglite')); return join(h, 'moved.pglite'); }],
    ['the whole drive went', ({ mountPoint, unmounted }) => { renameSync(mountPoint, unmounted); return join(unmounted, 'brain.pglite'); }],
    ['the drive left an empty mount point', ({ mountPoint, unmounted }) => { renameSync(mountPoint, unmounted); mkdirSync(mountPoint); return join(unmounted, 'brain.pglite'); }],
    ['a link in the path now leads to an empty folder', ({ h, mountPoint, unmounted }) => {
      rmSync(mountPoint);
      renameSync(join(h, 'disk'), unmounted);
      mkdirSync(join(h, 'disk2'));
      symlinkSync(join(h, 'disk2'), mountPoint);
      return join(unmounted, 'brain.pglite');
    }],
  ];
  for (const [left, move] of MOVES) test(`a command that read the old config opens nothing at the old path: ${left}`, async () => {
    const at = await upgradedHome();
    const { h, mountPoint, path } = at;
    if (left.startsWith('a link')) { renameSync(mountPoint, join(h, 'disk')); symlinkSync(join(h, 'disk'), mountPoint); }
    if (!left.startsWith('the brain folder') && !left.startsWith('the whole')) expect((await at.run(['stats'])).exitCode).toBe(0); // this home's record is then the only trace
    const config = join(h, '.gbrain', 'config.json');
    const selected = JSON.parse(readFileSync(config, 'utf8'));
    writeFileSync(config, JSON.stringify({ ...selected, database_path: move(at) }));
    await withEnv({ HOME: h, GBRAIN_HOME: h }, async () => {
      setProcessPgliteCreateGuard(async (dir, stage, written) => guardDatastoreOpen(dir, 'put', stage, written));
      try {
        const refusal = await engine.connect({ engine: 'pglite', database_path: selected.database_path }).then(() => null, (e: unknown) => e);
        expect(refusal).toMatchObject({ code: 'brain_missing' });
        expect(existsSync(join(path, 'PG_VERSION'))).toBe(false);
      } finally { await engine.disconnect(); setProcessPgliteCreateGuard(null); }
    });
  });

  test('a brain that goes after its lock was taken is not rebuilt by the open', async () => {
    const { h, mountPoint, path, unmounted } = await upgradedHome();
    await withEnv({ HOME: h, GBRAIN_HOME: h }, async () => {
      setProcessPgliteCreateGuard(async (dir, stage, written) => {
        const mayBuild = guardDatastoreOpen(dir, 'put', stage, written);
        if (stage === true) renameSync(mountPoint, unmounted);
        return mayBuild;
      });
      try {
        const refusal = await engine.connect({ engine: 'pglite', database_path: path }).then(() => null, (e: unknown) => e);
        expect(refusal).toMatchObject({ code: 'brain_missing' });
        expect(existsSync(join(path, 'PG_VERSION'))).toBe(false);
      } finally { await engine.disconnect(); setProcessPgliteCreateGuard(null); }
    });
  });

  /** Swap the drive for an empty folder at the brain's path as PGlite is asked to open it the `nth` time: past every check of ours, before PGlite looks. */
  async function connectAsDriveGoes(at: { h: string; mountPoint: string; path: string; unmounted: string }, nth: number) {
    const create = PGlite.create;
    let opens = 0;
    PGlite.create = ((...args: Parameters<typeof create>) => {
      if (++opens === nth) { renameSync(at.mountPoint, at.unmounted); mkdirSync(at.path, { recursive: true }); }
      return Reflect.apply(create, PGlite, args);
    }) as typeof create;
    return withEnv({ HOME: at.h, GBRAIN_HOME: at.h, GBRAIN_PGLITE_WAL_REPAIR: undefined }, async () => {
      setProcessPgliteCreateGuard(async (dir, stage, written) => guardDatastoreOpen(dir, 'put', stage, written));
      try {
        const refusal = await engine.connect({ engine: 'pglite', database_path: at.path }).then(() => null, (e: unknown) => e);
        expect(readdirSync(at.path)).toEqual([]);
        expect(refusal).toMatchObject({ code: 'brain_missing' });
        expect(opens).toBe(nth);
      } finally { PGlite.create = create; await engine.disconnect(); setProcessPgliteCreateGuard(null); }
    });
  }

  test('a drive that goes while PGlite starts up inside the open leaves nothing built in its place', async () => {
    const at = await upgradedHome();
    await connectAsDriveGoes(at, 1);
    expect(readdirSync(at.mountPoint).filter((name) => /repair/.test(name))).toEqual([]);
  });

  test('a drive that goes during automatic WAL repair is not reported repaired with an empty brain', async () => {
    const at = await upgradedHome();
    const wal = join(at.path, 'pg_wal');
    for (const segment of readdirSync(wal).filter((name) => /^[0-9A-F]{24}$/.test(name))) truncateSync(join(wal, segment), 1024);
    await connectAsDriveGoes(at, 2); // the repair's own retry
  });

  test('the whole gbrain home goes after a command chose the default brain, before the check first runs: nothing is built', async () => {
    const h = newRoot();
    const dir = join(h, '.gbrain'), path = join(dir, 'brain.pglite');
    const init = await runCli(['init', '--pglite', '--no-embedding', '--db-only'], { home: h, cwd: h, timeoutMs: 120_000 });
    expect(init.exitCode, init.stderr).toBe(0);
    await withEnv({ HOME: h, GBRAIN_HOME: h }, async () => {
      installBrainOpenGuard(() => 'put'); // the CLI does this before any command runs
      try {
        renameSync(dir, join(h, 'unmounted'));
        mkdirSync(dir);
        const refusal = await engine.connect({ engine: 'pglite', database_path: path }).then(() => null, (e: unknown) => e);
        expect(refusal).toMatchObject({ code: 'brain_missing' });
        expect(existsSync(join(path, 'PG_VERSION'))).toBe(false);
      } finally { await engine.disconnect(); setProcessPgliteCreateGuard(null); }
    });
  });

  test('the brain moves and config.json is corrected right after plain init read it: the old path stays empty', async () => {
    const { h, path, run } = await upgradedHome();
    const moved = join(h, 'moved.pglite'), config = join(h, '.gbrain', 'config.json'), script = join(h, 'race.ts');
    const { engine: _engine, ...pathOnly } = JSON.parse(readFileSync(config, 'utf8'));
    writeFileSync(config, JSON.stringify(pathOnly));
    // `--schema-pack` is the first flag init looks up once it has read the config and noted its brain.
    writeFileSync(script, `
      import { renameSync, writeFileSync } from 'node:fs';
      import { installBrainOpenGuard } from ${JSON.stringify(join(SRC, 'cli', 'brain-open-guard.ts'))};
      import { runInit } from ${JSON.stringify(join(SRC, 'commands', 'init.ts'))};
      installBrainOpenGuard(() => 'init');
      const args = ['--no-embedding', '--db-only'];
      const indexOf = args.indexOf.bind(args);
      let done = false;
      args.indexOf = (flag, from) => {
        if (flag === '--schema-pack' && !done) {
          done = true;
          renameSync(${JSON.stringify(path)}, ${JSON.stringify(moved)});
          renameSync(${JSON.stringify(`${path}.gbrain-owner.json`)}, ${JSON.stringify(`${moved}.gbrain-owner.json`)});
          writeFileSync(${JSON.stringify(config)}, ${JSON.stringify(JSON.stringify({ ...pathOnly, database_path: moved }))});
        }
        return indexOf(flag, from);
      };
      await runInit(args);
    `);
    const child = Bun.spawn(['bun', 'run', script], { cwd: h, env: { ...process.env, HOME: h, GBRAIN_HOME: h }, stdout: 'pipe', stderr: 'pipe' });
    const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(await child.exited, out + err).not.toBe(0);
    expect(out + err).toContain('brain_missing');
    expect(existsSync(moved)).toBe(true);
    expect(existsSync(path)).toBe(false);
    const back = await run(['stats']);
    expect(back.exitCode, back.stderr).toBe(0);
  });

  test('a long-running process that reconnects after the drive went does not rebuild the brain', async () => {
    const { h, mountPoint, path, unmounted } = await upgradedHome();
    await withEnv({ HOME: h, GBRAIN_HOME: h }, async () => {
      setProcessPgliteCreateGuard(async (dir, stage, written) => guardDatastoreOpen(dir, 'serve', stage, written));
      try {
        await reconnecting.connect({ engine: 'pglite', database_path: path });
        renameSync(mountPoint, unmounted);
        mkdirSync(path, { recursive: true });
        const refusal = await reconnecting.reconnect().then(() => null, (e: unknown) => e);
        expect(refusal).toMatchObject({ code: 'brain_missing' });
        expect(existsSync(join(path, 'PG_VERSION'))).toBe(false);
      } finally { await reconnecting.disconnect().catch(() => {}); setProcessPgliteCreateGuard(null); }
    });
  });

  test('a home that is a link and moves to another disk still knows the path its config names', async () => {
    const h = newRoot();
    const disk = join(h, 'disk'), moved = join(h, 'moved'), path = join(disk, 'brain.pglite');
    mkdirSync(disk);
    symlinkSync(disk, join(h, '.gbrain'));
    const run = (args: string[]) => runCli(args, { home: h, cwd: h, timeoutMs: 120_000 });
    const init = await run(['init', '--pglite', '--no-embedding', '--db-only', '--path', path]);
    expect(init.exitCode, init.stderr).toBe(0);
    renameSync(disk, moved);
    rmSync(join(h, '.gbrain'));
    symlinkSync(moved, join(h, '.gbrain'));
    mkdirSync(disk);
    const r = await run(['stats']);
    expect(r.stdout + r.stderr).toContain('brain_missing');
    expect(existsSync(path)).toBe(false);
  });

  test('init --pglite on a brain that is there does not rebuild it when the drive goes during the wait for its lock', async () => {
    const { h, mountPoint, path, unmounted } = await upgradedHome();
    await withEnv({ HOME: h, GBRAIN_HOME: h }, async () => {
      const holder = await acquireLock(path);
      setProcessPgliteCreateGuard(async (dir, stage, written) => guardDatastoreOpen(dir, 'init', stage, written));
      try {
        await admitPgliteInitPath(path, true, false);
        const waiter = acquireLock(path, { timeoutMs: 20_000 });
        renameSync(mountPoint, unmounted);
        await releaseLock(holder);
        const refusal = await waiter.then(async (lock) => { await releaseLock(lock); return null; }, (e: unknown) => e);
        expect(refusal).toMatchObject({ code: 'brain_missing' });
        expect(existsSync(path)).toBe(false);
      } finally { setProcessPgliteCreateGuard(null); }
    });
  });

  test('apply-migrations refuses when spaces surround the configured path', async () => {
    const { h, mountPoint, unmounted, run, path } = await upgradedHome();
    const config = join(h, '.gbrain', 'config.json');
    writeFileSync(config, JSON.stringify({ ...JSON.parse(readFileSync(config, 'utf8')), database_path: `  ${path} ` }));
    renameSync(mountPoint, unmounted);
    const before = readdirSync(h).sort();
    const r = await run(['apply-migrations', '--force-schema', '--json']);
    expect(r.stdout + r.stderr).toContain('brain_missing');
    expect(readdirSync(h).sort()).toEqual(before);
  });

  test('attendance repair does not rebuild the brain when the drive goes during the wait for its lock', async () => {
    const { h, mountPoint, path, unmounted, run } = await upgradedHome();
    const holder = await acquireLock(path);
    const repair = run(['extract', 'links', '--source', 'db', '--repair-attendance', '--source-id', 'default', '--dry-run']);
    // The command records the brain just before it waits; without the check it records nothing, so the wait is bounded.
    for (let i = 0; i < 100 && !existsSync(join(h, '.gbrain', 'opened-datastores')); i++) await Bun.sleep(100);
    renameSync(mountPoint, unmounted);
    await releaseLock(holder);
    const r = await repair;
    expect(r.exitCode).not.toBe(0);
    expect(existsSync(path)).toBe(false);
    expect(r.stdout + r.stderr).toContain('did not open it');
  });

  test('the default brain is not rebuilt when the whole gbrain home goes during the wait for its lock', async () => {
    const h = newRoot();
    const dir = join(h, '.gbrain'), path = join(dir, 'brain.pglite');
    const init = await runCli(['init', '--pglite', '--no-embedding', '--db-only'], { home: h, cwd: h, timeoutMs: 120_000 });
    expect(init.exitCode, init.stderr).toBe(0);
    await withEnv({ HOME: h, GBRAIN_HOME: h }, async () => {
      const holder = await acquireLock(path);
      setProcessPgliteCreateGuard(async (d, stage, written) => guardDatastoreOpen(d, 'put', stage, written));
      try {
        const waiter = acquireLock(path, { timeoutMs: 20_000 });
        renameSync(dir, join(h, 'unmounted'));
        await releaseLock(holder);
        const refusal = await waiter.then(async (lock) => { await releaseLock(lock); return null; }, (e: unknown) => e);
        expect(refusal).toMatchObject({ code: 'brain_missing' });
        expect(existsSync(path)).toBe(false);
      } finally { setProcessPgliteCreateGuard(null); }
    });
  });

  // A link to nowhere behaves like a folder without write permission, also for root: the record reads as absent and cannot be written.
  const OBSTACLES = [['is a file', (p: string) => writeFileSync(p, 'not a folder')], ['cannot be written', (p: string) => symlinkSync(join(p, '..', 'gone', 'nowhere'), p)]] as const;
  for (const [obstacle, block] of OBSTACLES) test(`when the record folder ${obstacle}, opening says so and an empty mount point is refused, not taken for a first use`, async () => {
    const h = newRoot();
    const mountPoint = join(h, 'drive'), path = join(mountPoint, 'brain.pglite');
    const run = (args: string[]) => runCli(args, { home: h, cwd: h, timeoutMs: 120_000 });
    mkdirSync(join(h, '.gbrain'));
    block(join(h, '.gbrain', 'opened-datastores'));
    const init = await run(['init', '--pglite', '--no-embedding', '--db-only', '--path', path]);
    expect(init.exitCode, init.stderr).toBe(0);
    expect(init.stderr).toContain('Could not record');
    expect((await run(['stats'])).exitCode).toBe(0);
    renameSync(mountPoint, join(h, 'unmounted'));
    mkdirSync(mountPoint);
    const r = await run(['stats']);
    expect(r.stdout + r.stderr).toContain('brain_missing');
    expect(existsSync(path)).toBe(false); // the lock file taken for the check may stay
    // A dead owner's lock from before the kernel lock, left in the folder under the mount: taking it over must not skip the check.
    const stale = join(path, '.gbrain-lock');
    mkdirSync(stale, { recursive: true });
    const linux = process.platform === 'linux';
    writeFileSync(join(stale, 'lock'), JSON.stringify({ pid: deadPid(), acquired_at: 1, pid_ns: linux ? readlinkSync('/proc/self/ns/pid') : null, boot_id: linux ? readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() : null }));
    const taken = await run(['stats']);
    expect(taken.stdout + taken.stderr).toContain('brain_missing');
    expect(existsSync(join(path, 'PG_VERSION'))).toBe(false);
    rmSync(path, { recursive: true });
    // The command the refusal names builds a new brain there.
    const asked = await run(['init', '--pglite', '--no-embedding', '--db-only', '--path', path]);
    expect(asked.exitCode, asked.stderr).toBe(0);
    expect(existsSync(join(path, 'PG_VERSION'))).toBe(true);
  });

  test('init --prefer-postgres falling back to PGLite leaves the same record as init --pglite', async () => {
    const h = newRoot();
    const mountPoint = join(h, 'drive'), path = join(mountPoint, 'brain.pglite');
    const run = (args: string[]) => runCli(args, { home: h, cwd: h, timeoutMs: 120_000, env: { SUPABASE_ACCESS_TOKEN: undefined, PGHOST: undefined, PGPORT: undefined, PGUSER: undefined, PGPASSWORD: undefined } });
    const init = await run(['init', '--prefer-postgres', '--no-embedding', '--db-only', '--path', path]);
    expect(init.exitCode, init.stderr).toBe(0);
    expect(init.stderr).toContain('no PG* env vars');
    renameSync(mountPoint, join(h, 'unmounted'));
    mkdirSync(mountPoint);
    const r = await run(['stats']);
    expect(r.stdout + r.stderr).toContain('brain_missing');
    expect(readdirSync(mountPoint)).toEqual([]);
  });

  // Moved with its owner marker, the default brain (no home record) and one reached through a renamed link are known only to this process.
  for (const where of ['external', 'default', 'linked']) (ptySupported() || process.env.CI ? test : testRaw.skip)(`the ${where} brain moved while plain init waits at the provider prompt is not rebuilt, and the corrected config is kept`, async () => {
    const h = newRoot();
    const path = { external: join(h, 'brain.pglite'), default: join(h, '.gbrain', 'brain.pglite'), linked: join(h, 'current', 'brain.pglite') }[where]!;
    const moved = where === 'linked' ? join(h, 'renamed', 'brain.pglite') : join(h, 'moved.pglite'), config = join(h, '.gbrain', 'config.json');
    if (where === 'linked') { mkdirSync(join(h, 'drive')); symlinkSync(join(h, 'drive'), join(h, 'current')); }
    const init = await runCli(['init', '--pglite', '--no-embedding', '--db-only', '--path', path], { home: h, cwd: h, timeoutMs: 120_000 });
    expect(init.exitCode, init.stderr).toBe(0);
    if (where === 'linked') rmSync(join(h, '.gbrain', 'opened-datastores'), { recursive: true });
    const { embedding_disabled: _, ...saved } = JSON.parse(readFileSync(config, 'utf8'));
    writeFileSync(config, JSON.stringify(saved));
    const session = launchTty(['bun', 'run', CLI, 'init', '--search-mode', 'balanced'], {
      cwd: h, env: { HOME: h, GBRAIN_HOME: h }, dropEnv: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'], timeoutMs: 240_000,
    });
    try {
      await session.waitFor('0) none', { timeoutMs: 60_000 });
      if (where === 'linked') renameSync(join(h, 'current'), join(h, 'renamed'));
      else renameSync(path, moved);
      if (where === 'default') renameSync(`${path}.gbrain-owner.json`, `${moved}.gbrain-owner.json`);
      const corrected = JSON.stringify({ ...saved, database_path: moved });
      writeFileSync(config, corrected);
      session.send('0\r');
      expect(await session.waitForExit(120_000), session.visible()).not.toBe(0);
      expect(session.visible()).toContain('brain_missing');
      expect(existsSync(path)).toBe(false);
      expect(readFileSync(config, 'utf8')).toBe(corrected);
    } finally { await session.close(); }
  });

  test('serve answers in status-only mode for a brain the open refuses, as it does for one its own probe misses', async () => {
    expect(statusReasonForError(opError('brain_missing', 'gone', 'mount it'))).toBe('missing_brain');
  });
});

describe('#12353 controls', () => {
  test('a new path in a folder that does not exist yet is refused with the way to use it, and works after that', async () => {
    const fresh = newRoot();
    mkdirSync(join(fresh, '.gbrain'));
    const path = join(fresh, 'new', 'brain.pglite');
    writeFileSync(join(fresh, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: path, embedding_disabled: true }));
    const refused = await runCli(['stats'], { home: fresh, cwd: fresh, timeoutMs: 120_000 });
    expect(refused.exitCode).not.toBe(0);
    expect(refused.stdout + refused.stderr).toContain(`If no brain was ever there, create the folder ${join(fresh, 'new')} and run the command again.`);
    mkdirSync(join(fresh, 'new'));
    const r = await runCli(['stats'], { home: fresh, cwd: fresh, timeoutMs: 120_000 });
    expect(r.exitCode, r.stderr).toBe(0);
  });

  test('a mount whose path cannot be resolved does not stop a command on the host brain', async () => {
    const folder = join(home, 'loop-brain'), loop = join(home, 'loop'), mounts = join(home, '.gbrain', 'mounts.json');
    mkdirSync(folder);
    symlinkSync(loop, loop);
    writeFileSync(mounts, JSON.stringify({ version: 1, mounts: [{ id: 'team', path: folder, engine: 'pglite', database_path: join(loop, 'brain.pglite'), enabled: true }] }));
    try {
      const r = await cli(['get', 'people/alice-example']);
      expect(r.exitCode, r.stderr).toBe(0);
    } finally { rmSync(mounts); rmSync(loop); }
  });

  test('a record folder that cannot be used does not stop the first use of the default brain', async () => {
    const fresh = newRoot();
    mkdirSync(join(fresh, '.gbrain'));
    writeFileSync(join(fresh, '.gbrain', 'opened-datastores'), 'not a folder');
    writeFileSync(join(fresh, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: join(fresh, '.gbrain', 'brain.pglite'), embedding_disabled: true }));
    const r = await runCli(['stats'], { home: fresh, cwd: fresh, timeoutMs: 120_000 });
    expect(r.exitCode, r.stderr).toBe(0);
  });

  test('a configured path that never held a brain is still created on first use', async () => {
    const fresh = newRoot();
    mkdirSync(join(fresh, '.gbrain'));
    const path = join(fresh, '.gbrain', 'brain.pglite');
    writeFileSync(join(fresh, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: path, embedding_disabled: true }));
    const r = await runCli(['stats'], { home: fresh, cwd: fresh, timeoutMs: 120_000 });
    expect(r.exitCode, r.stderr).toBe(0);
    expect(existsSync(join(path, 'PG_VERSION'))).toBe(true);
    // Once opened, a brain removed from the home itself is refused too.
    renameSync(path, join(fresh, 'moved'));
    const gone = await runCli(['stats'], { home: fresh, cwd: fresh, timeoutMs: 120_000 });
    expect(gone.stdout + gone.stderr).toContain('brain_missing');
    expect(existsSync(path)).toBe(false);
  });
});
