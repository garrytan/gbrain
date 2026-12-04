/**
 * Engine parity: `gbrain auth local-writer register --replace` (the credential rotation) on PGLite, Postgres and the
 * Rust engine, and the row lock the rotation takes on Postgres.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a replacement inserts the new registration and revokes the old one in one transaction, then publishes
 *    the new credential file and keeps the old one as `<file>.revoked.<new id>`; the CLI prints the same document on
 *    every engine and never a credential or its hash. When the new id or credential is already registered, the
 *    replacement refuses permission_denied and nothing changes: no new row, the old writer stays active, the
 *    credential file is the same and no pending file is left. A failure after the insert and the revoke rolls both back
 *    the same way, and a credential file whose id is not a UUID refuses writer_identity_invalid before anything is staged.
 *  - Regression: the rotation read, inserted and revoked with raw SQL, which a Rust brain refuses
 *    (engine_capability_missing), so `register --replace` failed on Rust; on PGLite and Postgres a collision surfaced
 *    as an untyped unique violation. The typed read must lock the old row FOR UPDATE: two rotations that both read it
 *    FOR SHARE deadlock (40P01) when each revokes it.
 *  - Why existing coverage misses it: persistence-administration.test.ts rotates on PGLite only, with a fault injected
 *    into executeRaw, and nothing rotated on Rust or ran two rotation transactions at once on Postgres.
 *  - Seam: real engines under a scratch GBRAIN_HOME through the in-process CLI; the collision forces the minted id
 *    with a spy on node:crypto randomUUID, only for calls from rotateLocalWriter; the late failure wraps the engine so
 *    the transaction handle's revokeLocalWriterRow throws after it revoked. The lock case runs two
 *    rotation-shaped member transactions (read, insert, revoke) on one Postgres writer; real rotations in one home
 *    are also serialized by the registration file lock, which this case does not use.
 */
import * as nodeCrypto from 'node:crypto';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import { createSource, parityArms, resetArm } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { withEnv } from '../helpers/with-env.ts';
import { runPersistenceAdminCli } from '../../src/commands/persistence-admin.ts';
import { _resetCliExitVerdictForTests, currentExitCode, setStdoutCapture } from '../../src/core/cli-force-exit.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';
import type { BrainEngine } from '../../src/core/engine.ts';

const { parityTest, arms } = parityArms(testBackends());
/** The arms each case ran; with GBRAIN_TEST_REQUIRE_ALL_ENGINES=1 (the CI step) a missing arm fails instead of passing on fewer. */
const armsRan = { rotate: new Set<string>(), rollback: new Set<string>(), afterWrite: new Set<string>(), invalidId: new Set<string>(), lock: new Set<string>() };
afterAll(() => {
  if (process.env.GBRAIN_TEST_REQUIRE_ALL_ENGINES !== '1') return;
  expect([...armsRan.rotate].sort()).toEqual(['pglite', 'postgres', 'rust']);
  expect([...armsRan.rollback].sort()).toEqual(['pglite', 'postgres', 'rust']);
  expect([...armsRan.afterWrite].sort()).toEqual(['pglite', 'postgres', 'rust']);
  expect([...armsRan.invalidId].sort()).toEqual(['pglite', 'postgres', 'rust']);
  expect([...armsRan.lock]).toEqual(['postgres']);
});

/** A registration that already holds the id the collision case forces as the replacement's id. */
const TAKEN = { id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', hash: 'taken-credential-hash' };
const GRANT = { sourceIds: ['work'], operations: null, scopes: ['read'], slugPrefixes: null };
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
type Registration = { id: string; credential: string; lane: string };

/** Runs `run` under a scratch GBRAIN_HOME with source work; returns its persistence directory too. */
async function withBrain<T>(engine: BrainEngine, backend: string, run: (dir: string, home: string) => Promise<T>): Promise<T> {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-local-writer-rotate-')));
  try {
    return await withEnv({ GBRAIN_HOME: home, GBRAIN_BRAIN_ID: 'host', GBRAIN_SOURCE: undefined, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      mkdirSync(join(home, '.gbrain'), { recursive: true });
      writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', embedding_disabled: true }));
      await createSource(engine, backend as never, 'work');
      return await run(join(home, '.gbrain', 'persistence'), home);
    });
  } finally {
    await disposePersistenceConsumer(engine);
    _resetCliExitVerdictForTests();
    rmSync(home, { recursive: true, force: true });
  }
}

/** The in-process CLI with stdout and stderr captured, and the exit verdict it set (reset afterwards). */
async function cli(engine: BrainEngine, args: string[], texts: string[]) {
  let stdout = '', stderr = '';
  const err = process.stderr.write;
  const log = console.error;
  process.stderr.write = ((chunk: unknown) => { stderr += String(chunk); return true; }) as typeof process.stderr.write;
  console.error = (...parts: unknown[]) => { stderr += parts.map(String).join(' ') + '\n'; };
  setStdoutCapture(text => { stdout += text; });
  _resetCliExitVerdictForTests();
  try { await runPersistenceAdminCli('local-writer', args, engine); } finally { setStdoutCapture(null); process.stderr.write = err; console.error = log; }
  const exit = currentExitCode();
  _resetCliExitVerdictForTests();
  texts.push(stdout, stderr);
  return { stdout, stderr, exit };
}

/** The credential files in the persistence directory, by kind. */
function files(dir: string) {
  const names = existsSync(dir) ? readdirSync(dir).map(String).filter(name => name.includes('.cli.json')) : [];
  return {
    current: names.filter(name => name.endsWith('.cli.json')),
    revoked: names.filter(name => name.includes('.cli.json.revoked.')),
    pending: names.filter(name => name.includes('.pending.')),
  };
}
/** The brain id a credential file is named for (`<brain>.<lane>.json`), which differs per arm. */
const brainOf = (name: string) => name.slice(0, name.indexOf('.'));
const readRegistration = (path: string) => JSON.parse(readFileSync(path, 'utf8')) as Registration;

/** No text names a credential or a credential hash. */
function expectNoSecrets(texts: string[], secrets: string[]) {
  for (const t of texts) {
    expect(t).not.toContain('credential_hash');
    for (const secret of secrets) expect(t).not.toContain(secret);
  }
}

/** Replaces each id with its name and the scratch home with <home>, so the arms compare. */
function normalize(text: string, names: Record<string, string>, home: string): string {
  let out = text.split(home).join('<home>');
  for (const [id, name] of Object.entries(names)) out = out.split(id).join(name);
  return out;
}

async function writerState(engine: BrainEngine, id: string) {
  const row = await engine.readLocalWriterRow(id);
  return row ? { lane: row.lane, grant_ceiling: row.grant_ceiling, revoked: row.revoked_at != null } : null;
}

describe('engine parity: local writer register --replace', () => {
  parityTest('register --replace rotates the credential: new row active, old row revoked, files published, no secret printed', {
    // Members the base already called here (the first registration and the reads after it), so on a base that rotated
    // with raw SQL this case passes on PGLite and Postgres and fails on Rust alone.
    methods: ['readLocalWriterRow', 'insertLocalWriterRow', 'listLocalWriters'],
    timeout: 180_000,
  }, async (engine, backend) => withBrain(engine, backend, async (dir, home) => {
    const texts: string[] = [];
    const first = await cli(engine, ['register', 'cli', '--json'], texts);
    expect(first.exit).toBe(0);
    const [current] = files(dir).current;
    const old = readRegistration(join(dir, current));
    const replaced = await cli(engine, ['register', 'cli', '--replace', '--source-ids', 'work', '--scopes', 'read', '--json'], texts);
    const next = readRegistration(join(dir, current));
    const after = files(dir);
    const out = {
      first: { exit: first.exit, stdout: normalize(first.stdout, { [old.id]: '<old>' }, home), stderr: first.stderr },
      replaced: { exit: replaced.exit, stdout: normalize(replaced.stdout, { [old.id]: '<old>', [next.id]: '<new>' }, home), stderr: replaced.stderr },
      files: { current: after.current.length, revoked: after.revoked.map(name => normalize(name, { [next.id]: '<new>', [brainOf(current)]: '<brain>' }, home)), pending: after.pending },
      oldRow: await writerState(engine, old.id),
      newRow: await writerState(engine, next.id),
      listed: (await engine.listLocalWriters({ before: null, limit: 10 })).map(row => normalize(row.id, { [old.id]: '<old>', [next.id]: '<new>' }, home)).sort(),
    };

    // What every engine must do, so equal arms cannot all be wrong together.
    expect(replaced.exit).toBe(0);
    expect(JSON.parse(replaced.stdout)).toMatchObject({ registered: true, id: next.id, lane: 'cli', replaced: true });
    expect(next.id).not.toBe(old.id);
    expect(next.credential).not.toBe(old.credential);
    expect(after.revoked).toEqual([`${current}.revoked.${next.id}`]);
    expect(readRegistration(join(dir, after.revoked[0]))).toEqual(old);
    expect(after.pending).toEqual([]);
    expect(out.oldRow).toMatchObject({ lane: 'cli', revoked: true });
    expect(out.newRow).toEqual({ lane: 'cli', grant_ceiling: GRANT, revoked: false });
    expect(out.listed).toEqual(['<new>', '<old>']);
    // The privacy pin: no output names either credential or its hash.
    expectNoSecrets(texts, [old.credential, next.credential, sha(old.credential), sha(next.credential)]);
    armsRan.rotate.add(backend);
    return out;
  }));

  parityTest('a replacement whose minted id is already registered refuses permission_denied and changes nothing', {
    methods: ['readLocalWriterRow', 'insertLocalWriterRow', 'listLocalWriters'],
    timeout: 180_000,
  }, async (engine, backend) => withBrain(engine, backend, async (dir, home) => {
    const texts: string[] = [];
    expect((await cli(engine, ['register', 'cli', '--json'], texts)).exit).toBe(0);
    const [current] = files(dir).current;
    const old = readRegistration(join(dir, current));
    expect(await engine.insertLocalWriterRow({ id: TAKEN.id, lane: 'stdio', credentialHash: TAKEN.hash, grant: GRANT })).toBe(true);
    const before = { rows: (await engine.listLocalWriters({ before: null, limit: 10 })).map(row => row.id).sort(), old: await writerState(engine, old.id),
      file: readFileSync(join(dir, current), 'utf8') };

    // Only the replacement's minted id collides; every other randomUUID call (temporary files, request ids) is real.
    const real = nodeCrypto.randomUUID;
    const spy = spyOn(nodeCrypto, 'randomUUID').mockImplementation(((...args: Parameters<typeof real>) =>
      new Error().stack?.includes('rotateLocalWriter') ? TAKEN.id : real(...args)) as typeof real);
    let refused;
    try {
      refused = await cli(engine, ['register', 'cli', '--replace', '--json'], texts);
    } finally { spy.mockRestore(); }
    expect(nodeCrypto.randomUUID).toBe(real);

    const after = { rows: (await engine.listLocalWriters({ before: null, limit: 10 })).map(row => row.id).sort(), old: await writerState(engine, old.id),
      file: readFileSync(join(dir, current), 'utf8') };
    const document = JSON.parse(refused.stdout) as { code?: string; error?: string; message?: string };
    const out = {
      exit: refused.exit,
      stdout: normalize(refused.stdout, { [old.id]: '<old>', [TAKEN.id]: '<taken>' }, home),
      stderr: normalize(refused.stderr, { [old.id]: '<old>', [TAKEN.id]: '<taken>' }, home),
      files: Object.fromEntries(Object.entries(files(dir)).map(([kind, names]) => [kind, names.map(name => normalize(name, { [brainOf(current)]: '<brain>' }, home))])),
      unchanged: { rows: after.rows.length === before.rows.length && after.rows.every((id, i) => id === before.rows[i]), old: after.old, file: after.file === before.file },
    };

    expect(refused.exit).toBe(1);
    expect(document.code ?? document.error).toBe('permission_denied');
    expect(refused.stdout).toContain('The replacement local writer is already registered.');
    expect(out.unchanged).toEqual({ rows: true, old: { lane: 'cli', grant_ceiling: expect.anything(), revoked: false }, file: true });
    expect(after.rows).toHaveLength(2);
    expect(files(dir)).toEqual({ current: [current], revoked: [], pending: [] });
    expectNoSecrets(texts, [old.credential, sha(old.credential), TAKEN.hash]);
    armsRan.rollback.add(backend);
    return out;
  }));

  parityTest('a replacement that fails after it inserted and revoked rolls both back: the old writer stays active', {
    methods: ['readLocalWriterRow', 'insertLocalWriterRow', 'revokeLocalWriterRow', 'listLocalWriters'],
    timeout: 180_000,
  }, async (engine, backend) => withBrain(engine, backend, async (dir, home) => {
    const texts: string[] = [];
    expect((await cli(engine, ['register', 'cli', '--json'], texts)).exit).toBe(0);
    const [current] = files(dir).current;
    const old = readRegistration(join(dir, current));
    const file = readFileSync(join(dir, current), 'utf8');
    let revoked = false;
    // The transaction handle's revoke runs for real, then the rotation fails before it commits.
    const failing = new Proxy(engine, { get(target, property) {
      if (property === 'transaction') return (fn: (tx: BrainEngine) => Promise<unknown>) => target.transaction(tx => fn(new Proxy(tx, {
        get(inner, key) {
          if (key === 'revokeLocalWriterRow') return async (id: string) => {
            revoked = await inner.revokeLocalWriterRow(id);
            throw new Error('Simulated failure after the revoke.');
          };
          const value = Reflect.get(inner, key); return typeof value === 'function' ? value.bind(inner) : value;
        },
      })));
      const value = Reflect.get(target, property); return typeof value === 'function' ? value.bind(target) : value;
    } }) as BrainEngine;
    const failed = await cli(failing, ['register', 'cli', '--replace', '--json'], texts);
    const rows = (await engine.listLocalWriters({ before: null, limit: 10 })).map(row => row.id);
    const out = {
      exit: failed.exit,
      stdout: normalize(failed.stdout, { [old.id]: '<old>' }, home),
      stderr: normalize(failed.stderr, { [old.id]: '<old>' }, home),
      revokedInTransaction: revoked,
      rows: rows.map(id => id === old.id ? '<old>' : '<other>'),
      old: await writerState(engine, old.id),
      file: readFileSync(join(dir, current), 'utf8') === file,
      files: files(dir).pending.length + files(dir).revoked.length,
    };
    expect(failed.exit).toBe(1);
    expect(failed.stdout + failed.stderr).toContain('Simulated failure after the revoke.');
    expect(out.revokedInTransaction).toBe(true);
    expect(out.rows).toEqual(['<old>']);
    expect(out.old).toMatchObject({ lane: 'cli', revoked: false });
    expect(out.file).toBe(true);
    expect(out.files).toBe(0);
    expect((await cli(engine, ['list', '--json'], texts)).exit).toBe(0);
    expectNoSecrets(texts, [old.credential, sha(old.credential)]);
    armsRan.afterWrite.add(backend);
    return out;
  }));

  parityTest('a credential file whose id is not a UUID refuses writer_identity_invalid before anything is staged', {
    methods: ['readLocalWriterRow', 'insertLocalWriterRow', 'listLocalWriters'],
    timeout: 180_000,
  }, async (engine, backend) => withBrain(engine, backend, async (dir, home) => {
    const texts: string[] = [];
    expect((await cli(engine, ['register', 'cli', '--json'], texts)).exit).toBe(0);
    const [current] = files(dir).current;
    const old = readRegistration(join(dir, current));
    const corrupt = JSON.stringify({ ...old, id: 'not-a-uuid' });
    writeFileSync(join(dir, current), corrupt);
    const refused = await cli(engine, ['register', 'cli', '--replace', '--json'], texts);
    const document = JSON.parse(refused.stdout) as { code?: string; error?: string };
    const out = {
      exit: refused.exit,
      stdout: normalize(refused.stdout, { [brainOf(current)]: '<brain>' }, home),
      stderr: normalize(refused.stderr, { [brainOf(current)]: '<brain>' }, home),
      rows: (await engine.listLocalWriters({ before: null, limit: 10 })).map(row => row.id === old.id ? '<old>' : '<other>'),
      old: await writerState(engine, old.id),
      file: readFileSync(join(dir, current), 'utf8') === corrupt,
      files: files(dir).pending.length + files(dir).revoked.length,
    };
    expect(refused.exit).toBe(1);
    expect(document.code ?? document.error).toBe('writer_identity_invalid');
    expect(out.rows).toEqual(['<old>']);
    expect(out.old).toMatchObject({ lane: 'cli', revoked: false });
    expect(out.file).toBe(true);
    expect(out.files).toBe(0);
    expectNoSecrets(texts, [old.credential, sha(old.credential)]);
    armsRan.invalidId.add(backend);
    return out;
  }));
});

/** The Postgres error code of `error` or its cause. */
function pgCode(error: unknown): string | undefined {
  for (let e = error as { code?: unknown; cause?: unknown } | undefined, depth = 0; e && depth < 5; e = e.cause as typeof e, depth++) {
    if (typeof e.code === 'string' && /^[0-9A-Z]{5}$/.test(e.code)) return e.code;
  }
  return undefined;
}

describe('postgres: the rotation row lock', () => {
  const postgres = () => arms().find(arm => arm.backend === 'postgres');
  const W = { id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', hash: 'lock-old-hash' };
  const successor = (n: number) => ({ id: `0000000${n}-0000-4000-8000-00000000000${n}`, lane: 'cli', credentialHash: `lock-new-hash-${n}`, grant: GRANT });

  /** Rejects after `ms`, so a gate that a failed worker never opens ends the test instead of stranding a transaction. */
  const bounded = (gate: Promise<void>, what: string, ms = 15_000) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([gate, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), ms); })])
      .finally(() => clearTimeout(timer));
  };

  test('two rotations that read the old row FOR SHARE deadlock (40P01) when each revokes it', async () => {
    const arm = postgres();
    if (!arm) return;
    await resetArm(arm);
    const engine = arm.engine;
    expect(await engine.insertLocalWriterRow({ id: W.id, lane: 'cli', credentialHash: W.hash, grant: GRANT })).toBe(true);
    let arrived = 0;
    let release!: () => void;
    const bothRead = new Promise<void>(resolve => { release = resolve; });
    const rotate = (n: number) => engine.transaction(async tx => {
      await tx.readLocalWriterRow(W.id, { lock: true });
      if (++arrived === 2) release();
      await bounded(bothRead, 'both share locks'); // both now hold the share lock
      expect(await tx.insertLocalWriterRow(successor(n))).toBe(true);
      await tx.revokeLocalWriterRow(W.id);
    }).finally(release); // a worker that failed early opens the gate, so the other never waits on it
    const results = await Promise.allSettled([rotate(1), rotate(2)]);
    const codes = results.map(r => r.status === 'rejected' ? pgCode(r.reason) ?? String(r.reason) : 'ok').sort();
    expect(codes).toEqual(['40P01', 'ok']);
    armsRan.lock.add('postgres');
  }, 60_000);

  test("with lock: 'update' the second rotation waits for the first, then reads the row it revoked; no deadlock", async () => {
    const arm = postgres();
    if (!arm) return;
    await resetArm(arm);
    const engine = arm.engine;
    expect(await engine.insertLocalWriterRow({ id: W.id, lane: 'cli', credentialHash: W.hash, grant: GRANT })).toBe(true);
    let aRead!: () => void;
    const aHasRead = new Promise<void>(resolve => { aRead = resolve; });
    let releaseA!: () => void;
    const aMayWrite = new Promise<void>(resolve => { releaseA = resolve; });
    const seen: { a?: string | null; b?: string | null } = {};
    let aPid = 0;
    const stamp = (value: unknown) => value == null ? null : new Date(value as string).toISOString();
    const a = engine.transaction(async tx => {
      const row = await tx.readLocalWriterRow(W.id, { lock: 'update' });
      seen.a = stamp(row?.revoked_at);
      [{ pid: aPid }] = await tx.executeRaw<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      aRead();
      await bounded(aMayWrite, 'the release of A');
      expect(await tx.insertLocalWriterRow(successor(1))).toBe(true);
      await tx.revokeLocalWriterRow(W.id);
    }).finally(aRead); // a failed A never strands the test at aHasRead
    a.catch(() => undefined); // observed by allSettled below; never an unhandled rejection meanwhile
    let b: Promise<void> | undefined;
    let bPid = 0;
    let blockedByA = false;
    let results: PromiseSettledResult<void>[];
    try {
      await bounded(aHasRead, 'A to read');
      let bSettled = false;
      b = engine.transaction(async tx => {
        [{ pid: bPid }] = await tx.executeRaw<{ pid: number }>('SELECT pg_backend_pid() AS pid');
        const row = await tx.readLocalWriterRow(W.id, { lock: 'update' });
        seen.b = stamp(row?.revoked_at);
        expect(await tx.insertLocalWriterRow(successor(2))).toBe(true);
        await tx.revokeLocalWriterRow(W.id);
      }).finally(() => { bSettled = true; });
      b.catch(() => undefined);
      // Bounded (10 s, then fail): B's backend, in its locking read of this table, must be blocked by A's backend.
      for (let i = 0; i < 100 && !blockedByA && !bSettled; i++) {
        if (aPid && bPid) {
          const [row] = await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE pid = $1::int AND $2::int = ANY(pg_blocking_pids(pid)) AND query LIKE '%persistence_local_writers%FOR UPDATE%'`, [bPid, aPid]);
          blockedByA = row.n > 0;
        }
        if (!blockedByA) await new Promise(resolve => setTimeout(resolve, 100));
      }
    } finally {
      releaseA(); // always drain every started transaction, even when a step above threw
      results = await Promise.allSettled([a, b ?? Promise.reject(new Error('B never started'))]);
    }
    const codes = results.map(r => r.status === 'rejected' ? pgCode(r.reason) ?? String(r.reason) : 'ok');
    const final = stamp((await engine.readLocalWriterRow(W.id))?.revoked_at);
    expect({ blockedByA, codes, aSawRevoked: seen.a !== null, bSawRevoked: seen.b != null })
      .toEqual({ blockedByA: true, codes: ['ok', 'ok'], aSawRevoked: false, bSawRevoked: true });
    // B read A's committed revocation, and B's revoke kept that time (COALESCE): the first revocation's time stays.
    expect(final).toBe(seen.b!);
    for (const n of [1, 2]) {
      const row = await engine.readLocalWriterRow(successor(n).id);
      expect(row).toBeDefined();
      expect(row?.revoked_at ?? null).toBeNull();
    }
    armsRan.lock.add('postgres');
  }, 60_000);
});
