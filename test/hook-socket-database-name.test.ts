/**
 * A Postgres brain's hook sockets and secret are named after the database its URL reaches, not after the URL's text.
 *
 * Protects: a serve started with GBRAIN_DATABASE_URL and a hook that reads the same database from config.json with
 * another spelling (a connection option, no port, another case, percent-encoding) meet, where before each looked for
 * a socket the other never made; two brains never share one; a serve or hook of an earlier release (names from the
 * URL's text) and a new one still find each other; every socket still refuses a request without its own secret.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import type { Server } from 'node:net';
import { bindResolveIpcForServe, type ResolveIpcBinding } from '../src/mcp/resolve-ipc-binding.ts';
import { hookIpcForConfig, IPC_UNAVAILABLE, ipcRunDir, requestSyncStatus, resolveSocketPathForConfig, startResolveIpcServer } from '../src/core/context/resolve-ipc.ts';
import { databaseIdentity } from '../src/core/database-target.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { withEnv } from './helpers/with-env.ts';

const PASSWORD = 'pw-one';
const at = (rest: string, user = 'alice-example', scheme = 'postgresql') => `${scheme}://${user}:${PASSWORD}@${rest}`;
const SERVE_URL = at('db.acme-example.test:5432/brain');
const HOOK_URL = at('db.acme-example.test:5432/brain?prepare=false');
const pg = (database_url: string) => ({ engine: 'postgres' as const, database_url });
const hash12 = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 12);

let tmp: string;
beforeEach(() => { tmp = mkdtempSync(join(tmpdir(), 'gb-ipc-name-')); mkdirSync(join(tmp, '.gbrain')); });
afterEach(() => { rmSync(tmp, { recursive: true, force: true }); });

const CLEAR = { DATABASE_URL: undefined, PGHOST: undefined, PGPORT: undefined, PGDATABASE: undefined, PGUSER: undefined, PGUSERNAME: undefined };
/** config.json names `file`; the process gets `env` on top, as a serve started with GBRAIN_DATABASE_URL does. */
const inBrain = <T>(file: string, fn: () => Promise<T>, env: Record<string, string | undefined> = {}) => {
  writeFileSync(join(tmp, '.gbrain', 'config.json'), JSON.stringify(pg(file)));
  return withEnv({ ...CLEAR, GBRAIN_HOME: tmp, GBRAIN_DATABASE_URL: undefined, GBRAIN_SERVE_SYNC_IPC: undefined, ...env }, fn);
};
const serve = (url: string, source = 'default', lean = false) =>
  inBrain(HOOK_URL, () => bindResolveIpcForServe({} as BrainEngine, source, undefined, { lean }), { GBRAIN_DATABASE_URL: url });
async function close(...open: Array<ResolveIpcBinding | Server | null>) {
  for (const one of open) {
    const server = one && 'server' in one ? one.server : one as Server | null;
    const done = server ? once(server, 'close') : null;
    one?.close();
    await done;
  }
}
/** What a serve answers to a request that needs the secret: `unknown_job` once it is let in, `unauthorized` when not. */
async function ask(socket: string, secret: string): Promise<string | undefined> {
  const res = await requestSyncStatus(socket, { secret, jobId: 'no-such-job' });
  return res === IPC_UNAVAILABLE ? 'unavailable' : (res as { error?: string }).error;
}

describe('one name per database', () => {
  it.each([
    ['a connection option', HOOK_URL],
    ['several options in another order', at('db.acme-example.test:5432/brain?sslmode=require&prepare=false')],
    ['the other scheme and no port', at('db.acme-example.test/brain', 'alice-example', 'postgres')],
    ['another case of the host', at('DB.Acme-Example.TEST:5432/brain')],
    ['percent-encoding of the user', at('db.acme-example.test:5432/brain', 'alice%2Dexample')],
    ['another password', SERVE_URL.replace(PASSWORD, 'p%40ss%2Fword')],
    ['spaces around it', ` ${SERVE_URL}\n`],
  ])('%s changes nothing', (_name, url) => {
    expect(databaseIdentity(url)).toBe(databaseIdentity(SERVE_URL));
  });

  it('counts both lanes of a Supavisor pooler as one database', () => {
    const lane = (port: number) => databaseIdentity(at(`aws-0-us-east-1.pooler.supabase.com:${port}/postgres`, 'postgres.ref'));
    expect(lane(6543)).toBe(lane(5432));
    expect(lane(6543)).not.toBe(databaseIdentity(at('aws-0-us-east-1.pooler.supabase.com:6543/postgres', 'postgres.other')));
  });

  it('keeps everything that can reach other data apart', () => {
    const others = [
      SERVE_URL,
      at('db2.acme-example.test:5432/brain'), at('db.acme-example.test:5433/brain'), at('db.acme-example.test:5432/other'), at('db.acme-example.test:5432/Brain'),
      at('db.acme-example.test:5432/brain', 'charlie-example'),
      at('db.acme-example.test:5432/brain?search_path=a'), at('db.acme-example.test:5432/brain?search_path=b'), at('db.acme-example.test:5432/brain?search_path=b&search_path=c'),
      at('db.acme-example.test:5432/brain?options=-c%20search_path%3Da'), at('db.acme-example.test:5432/brain?role=reader'), at('db.acme-example.test:5432/brain?database=other'),
      at('%2Fvar%2Frun%2Fpg-a/brain'), at('%2Fvar%2Frun%2Fpg-A/brain'), 'postgresql:///brain',
    ].map(url => databaseIdentity(url));
    expect(others).not.toContain(null);
    expect(new Set(others).size).toBe(others.length);
    expect(databaseIdentity('postgresql:///brain', { PGHOST: '/run/a' })).not.toBe(databaseIdentity('postgresql:///brain', { PGHOST: '/run/b' }));
    expect(databaseIdentity('postgresql://h/brain', { PGPORT: '5433' })).not.toBe(databaseIdentity('postgresql://h/brain'));
  });

  it('never holds the password, and gives no name to a URL it cannot read or one with several hosts', () => {
    expect(databaseIdentity(SERVE_URL)).not.toContain(PASSWORD);
    expect(databaseIdentity(`${SERVE_URL}?password=${PASSWORD}`)).toBe(databaseIdentity(SERVE_URL));
    for (const url of ['host=db dbname=brain', at('a.test:5432,b.test:5432/brain'), at('db.test/brain', 'bad%ZZ'), 'mysql://db.test/brain', '']) expect(databaseIdentity(url)).toBeNull();
  });
});

describe('a hook finds the serve of its database', () => {
  it.each([false, true])('with a config.json that spells the URL another way (read-only serve: %p)', async (lean) => {
    const running = await serve(SERVE_URL, 'default', lean);
    try {
      expect(running.socketPath).not.toBeNull();
      const found = (await inBrain(HOOK_URL, () => hookIpcForConfig(pg(HOOK_URL), undefined)))!;
      expect(found.socket).toBe(running.socketPath!);
      if (!lean) expect(await ask(found.socket, found.secret!)).toBe('unknown_job');
    } finally { await close(running); }
  });

  it('but never the serve of another brain on the machine', async () => {
    const running = await serve(SERVE_URL);
    try {
      for (const other of [at('db.acme-example.test:5432/other'), `${SERVE_URL}?search_path=other`, at('db.acme-example.test:5432/brain', 'charlie-example')]) {
        const found = (await inBrain(other, () => hookIpcForConfig(pg(other), undefined)))!;
        expect(found.secret).toBeNull();
        expect(await ask(found.socket, 'x')).toBe('unavailable');
      }
    } finally { await close(running); }
  });

  it('two serves that spell the URL differently: both hooks are answered, also after the first one ends', async () => {
    const first = await serve(SERVE_URL);
    const second = await inBrain(HOOK_URL, () => bindResolveIpcForServe({} as BrainEngine, 'default', undefined, { rebindDelayMs: () => 20 }));
    const answered = async (url: string) => inBrain(url, async () => { const f = (await hookIpcForConfig(pg(url), undefined))!; return ask(f.socket, f.secret!); });
    try {
      expect(await answered(SERVE_URL)).toBe('unknown_job');
      expect(await answered(HOOK_URL)).toBe('unknown_job');
      await close(first);
      for (let i = 0; i < 100 && !second.server; i++) await new Promise(resolve => setTimeout(resolve, 20));
      expect(await answered(SERVE_URL)).toBe('unknown_job');
    } finally { await close(second); }
  });
});

describe('beside an earlier release', () => {
  /** The names every release before this one computes: the hash of the URL's text. */
  const oldNames = (url: string, source?: string) => ({
    socket: join(ipcRunDir(), `resolve-${hash12(url)}${source ? `-${hash12(source)}` : ''}.sock`),
    secret: join(ipcRunDir(), `secret-${hash12(url)}`),
  });

  it.each(['default', undefined])('a new hook reaches an old serve whose URL has the same text (source %p)', async (source) => {
    await inBrain(HOOK_URL, async () => {
      const old = oldNames(HOOK_URL, source);
      mkdirSync(ipcRunDir(), { recursive: true });
      writeFileSync(old.secret, 'old-secret\n', { mode: 0o600 });
      const running = await startResolveIpcServer(old.socket, { resolve: async () => null, sync_status: () => ({ ok: false, protocol: 2, error: 'unknown_job' }) as never }, { secret: 'old-secret', boundSourceId: 'default' });
      try {
        expect(await hookIpcForConfig(pg(HOOK_URL), undefined)).toEqual({ socket: old.socket, secret: 'old-secret' });
        expect(await ask(old.socket, 'old-secret')).toBe('unknown_job');
      } finally { await close(running); }
    });
  });

  it('an old hook reaches a new serve whose URL has the same text, with the secret the old serve left', async () => {
    const old = await inBrain(SERVE_URL, async () => {
      mkdirSync(ipcRunDir(), { recursive: true });
      writeFileSync(oldNames(SERVE_URL).secret, 'old-secret\n', { mode: 0o600 });
      return [oldNames(SERVE_URL, 'default'), oldNames(SERVE_URL)];
    });
    const running = await serve(SERVE_URL);
    try {
      for (const { socket, secret } of old) expect(await ask(socket, readFileSync(secret, 'utf8').trim())).toBe('unknown_job');
    } finally { await close(running); }
  });

  it('with only the secret an old serve left, a hook pairs it with the socket of the same name', async () => {
    await inBrain(HOOK_URL, async () => {
      const old = oldNames(HOOK_URL);
      expect(await hookIpcForConfig(pg(HOOK_URL), undefined)).toEqual({ socket: resolveSocketPathForConfig(pg(HOOK_URL))!, secret: null });
      mkdirSync(ipcRunDir(), { recursive: true });
      writeFileSync(old.secret, 'old-secret\n', { mode: 0o600 });
      expect(await hookIpcForConfig(pg(HOOK_URL), undefined)).toEqual({ socket: old.socket, secret: 'old-secret' });
    });
  });

  it('a new serve takes no socket from an old one that still answers', async () => {
    await inBrain(SERVE_URL, async () => {
      const running = await startResolveIpcServer(oldNames(SERVE_URL, 'default').socket, { resolve: async () => null }, { secret: 'old-secret', boundSourceId: 'default' });
      const added = await serve(SERVE_URL);
      try {
        expect(added.server).not.toBeNull();
        expect(await ask(oldNames(SERVE_URL, 'default').socket, 'old-secret')).toBe('unsupported_kind');
      } finally { await close(added, running); }
    });
  });
});

describe('who may talk through the socket stays as strict', () => {
  it('every socket is private, asks for its own secret and takes no other', async () => {
    const running = await serve(SERVE_URL);
    try {
      await inBrain(HOOK_URL, async () => {
        const dir = ipcRunDir();
        const names = readdirSync(dir);
        const sockets = names.filter(name => name.endsWith('.sock'));
        const secrets = names.filter(name => name.startsWith('secret-'));
        expect(sockets).toHaveLength(4);
        expect(secrets).toHaveLength(2);
        expect(statSync(dir).mode & 0o777).toBe(0o700);
        for (const name of [...sockets, ...secrets]) expect(statSync(join(dir, name)).mode & 0o777).toBe(0o600);
        const secretOf = (name: string) => readFileSync(join(dir, `secret-${name}`), 'utf8').trim();
        const keys = secrets.map(name => name.slice('secret-'.length));
        expect(secretOf(keys[0]!)).not.toBe(secretOf(keys[1]!));
        for (const socket of sockets) {
          const own = keys.find(key => socket.includes(key))!;
          const other = keys.find(key => key !== own)!;
          expect(await ask(join(dir, socket), secretOf(own))).toBe('unknown_job');
          for (const wrong of [secretOf(other), '', 'guess']) expect(await ask(join(dir, socket), wrong)).toBe('unauthorized');
        }
        expect(resolveSocketPathForConfig(pg(HOOK_URL))).toBe(resolveSocketPathForConfig(pg(SERVE_URL)));
      });
    } finally { await close(running); }
  });
});
