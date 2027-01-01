/**
 * Part 2 of pglite-repair-keeps-rows-14037.serial.test.ts: a repair that is killed, doesn't help or is cut short, and rows and
 * indexes that can't be read or rebuilt.
 *
 * .serial: real PGLite cold starts, console.warn is captured (docs/TESTING.md R1).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { chmodSync, cpSync, existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { attemptWalRepairAndRetry, inspectPgliteDataDir, listRepairBackups, readRepairFailedMarker, REBUILD_MARKER, repairPgliteWal } from '../src/core/pglite-repair.ts';
import { finishWalRepair } from '../src/core/pglite-repair-rebuild.ts';
import { LEDGER, TIMEOUT, createBase, differing, filePath, filesOf, newBrain, newDir, open, openRepaired, removeBrains, root, said, tearLog, values } from './helpers/torn-log-brains.ts';

beforeAll(createBase, TIMEOUT);
afterAll(removeBrains);

describe('a repaired brain keeps its rows (#14037), part 2', () => {
  test('a repair killed at any moment is done again from the old folder, and every backup is that folder', async () => {
    const { dir, engine } = await newBrain();
    await engine.db.exec(LEDGER);
    await engine.disconnect();
    tearLog(dir);
    // The repair can remove the file at any moment, so one read decides: a file that is gone has changed.
    const changed = (brain: string, name: string) => () => {
      try { return !readFileSync(join(brain, name)).equals(readFileSync(join(dir, name))); }
      catch (err) { if ((err as NodeJS.ErrnoException).code === 'ENOENT') return true; throw err; }
    };
    const segment = join('pg_wal', readdirSync(join(dir, 'pg_wal')).filter(name => /^[0-9A-F]{24}$/.test(name)).sort()[0]!);
    const moments: Array<(brain: string) => () => boolean> = [
      brain => () => existsSync(`${brain}.wal-repair-copying`),
      brain => () => listRepairBackups(brain).length > 0,
      brain => changed(brain, segment),
      brain => changed(brain, join('pg_xact', '0000')),
    ];
    for (const moment of moments) {
      const brain = newDir();
      cpSync(dir, brain, { recursive: true });
      const reached = moment(brain);
      const child = Bun.spawn([process.execPath, '-e', `const { repairPgliteWal } = await import(${JSON.stringify(join(import.meta.dir, '../src/core/pglite-repair.ts'))}); await repairPgliteWal(${JSON.stringify(brain)});`]);
      while (!reached() && child.exitCode === null) await Bun.sleep(0);
      child.kill('SIGKILL');
      await child.exited;
      const repaired = await openRepaired(brain);
      expect(await values(repaired)).toEqual({ saved: 2000 });
      await repaired.disconnect();
      for (const backup of listRepairBackups(brain)) expect(differing(dir, backup)).toEqual([]);
      expect(listRepairBackups(brain).length).toBeGreaterThan(0);
    }
  }, TIMEOUT);

  test('a repair that does not help leaves the folder as it was, file for file, and the backup whole', async () => {
    const { dir, engine } = await newBrain();
    await engine.disconnect();
    tearLog(dir);
    const asFound = newDir();
    cpSync(dir, asFound, { recursive: true });
    // A gbrain serve that was killed leaves its socket behind.
    using _socket = Bun.listen({ unix: join(dir, '.gbrain-persistence.sock'), socket: { data() {} } });
    const attempt = await attemptWalRepairAndRetry(dir, async () => { throw new Error('Aborted()'); });
    expect(attempt).toMatchObject({ status: 'failed', restored: true });
    expect(existsSync(join(dir, '.gbrain-persistence.sock'))).toBe(true);
    expect(differing(asFound, dir)).toEqual([]);
    expect(filesOf(dir).filter(name => !existsSync(join(asFound, name)))).toEqual(['.wal-repair-attempt.json']);
    expect(differing(asFound, listRepairBackups(dir)[0]!)).toEqual([]);

    // Cut short, then done again without success: a control file whose checksum is wrong can't be reset.
    writeFileSync(join(dir, '.wal-repair-resetting'), basename(listRepairBackups(dir)[0]!));
    expect(inspectPgliteDataDir(dir)).toMatchObject({ verdict: 'wal-corruption-likely', detail: expect.stringContaining('cut short') });
    for (const folder of [asFound, listRepairBackups(dir)[0]!]) {
      const control = readFileSync(join(folder, 'global', 'pg_control'));
      control[288] = control[288]! ^ 1;
      writeFileSync(join(folder, 'global', 'pg_control'), control);
    }
    await expect(repairPgliteWal(dir)).rejects.toMatchObject({ restore: { restored: true } });
    expect(differing(asFound, dir)).toEqual([]);
  }, TIMEOUT);

  test('an id counter moves past the stored ids when the index over them could not be rebuilt', async () => {
    const { dir, engine } = await newBrain();
    await engine.db.exec(`CREATE TABLE counted (id serial PRIMARY KEY, v text); INSERT INTO counted (v) SELECT repeat('x', 500) FROM generate_series(1, 5000);
      CREATE TABLE other (id int, v text); INSERT INTO other SELECT g, repeat('x', 500) FROM generate_series(1, 6000) g; INSERT INTO other VALUES (1, 'twice')`);
    await engine.db.exec('VACUUM ANALYZE counted');
    await engine.db.exec('CHECKPOINT');
    const [counted, other] = [await filePath(engine, 'counted'), await filePath(engine, 'other')];
    await engine.disconnect();
    writeFileSync(join(dir, counted), readFileSync(join(dir, other)));
    tearLog(dir);
    const repaired = await openRepaired(dir);
    try {
      expect(said).toContain('index public.counted_pkey: could not create unique index');
      expect((await repaired.db.query(`SELECT nextval('counted_id_seq')::int AS id`)).rows).toEqual([{ id: 6001 }]);
    } finally { await repaired.disconnect(); }
  }, TIMEOUT);

  test('a row that can not be read and two rows under one unique name are both named, and stay', async () => {
    const { dir, engine } = await newBrain();
    await engine.db.exec(`CREATE TABLE long (id int PRIMARY KEY, body text); ALTER TABLE long ALTER COLUMN body SET STORAGE EXTERNAL;
      INSERT INTO long SELECT g, repeat(g::text, 9000) FROM generate_series(1, 9) g;
      CREATE TABLE named (id int, name text UNIQUE); INSERT INTO named VALUES (1, 'one');
      CREATE TABLE twice (id int, name text); INSERT INTO twice VALUES (1, 'one'), (2, 'one')`);
    await engine.db.exec('CHECKPOINT');
    const { rows: [toast] } = await engine.db.query<{ name: string }>(`SELECT reltoastrelid::regclass::text AS name FROM pg_class WHERE oid = 'long'::regclass`);
    const [longText, named, twice] = [await filePath(engine, toast!.name), await filePath(engine, 'named'), await filePath(engine, 'twice')];
    await engine.disconnect();
    const bytes = readFileSync(join(dir, longText));
    writeFileSync(join(dir, longText), bytes.fill(0, 0, 8192)); // the first block of the long texts
    writeFileSync(join(dir, named), readFileSync(join(dir, twice)));
    tearLog(dir);

    const repaired = await openRepaired(dir);
    try {
      expect(said).toMatch(/table long: can't be read: id 1$/);
      expect(said).toMatch(/index public\.named_name_key: could not create unique index.*\(name\)=\(one\)/);
      expect((await repaired.db.query('SELECT id FROM long')).rows.length).toBe(9);
      expect((await repaired.db.query('SELECT id FROM (SELECT id FROM named OFFSET 0) t')).rows).toEqual([{ id: 1 }, { id: 2 }]);
      expect(existsSync(join(dir, REBUILD_MARKER))).toBe(false);
    } finally { await repaired.disconnect(); }
  }, TIMEOUT);

  test('a rebuild that was cut short goes on where it stopped, after gbrain pglite-repair too', async () => {
    const { dir, engine } = await newBrain();
    await engine.disconnect();
    tearLog(dir);
    await repairPgliteWal(dir);

    const { PGlite } = await import('@electric-sql/pglite');
    const { getEmbeddedPgliteOptions } = await import('../src/core/pglite-embedded-assets.ts');
    const db = await PGlite.create({ dataDir: dir, ...await getEmbeddedPgliteOptions() });
    const rebuilt: string[] = [];
    const dying = {
      query: <T>(sql: string, params?: unknown[]) => { if (rebuilt.length >= 5) throw new Error('Aborted()'); return db.query<T>(sql, params); },
      exec: (sql: string) => { if (sql.startsWith('REINDEX INDEX')) rebuilt.push(sql); if (rebuilt.length >= 5) throw new Error('Aborted()'); return db.exec(sql); },
    };
    await expect(finishWalRepair(dir, dying)).rejects.toThrow('goes on after this step');
    await db.close();
    expect(readFileSync(join(dir, REBUILD_MARKER), 'utf-8').split('\n').filter(line => line.startsWith('index ')).length).toBe(5);

    const repaired = await openRepaired(dir);
    await repaired.disconnect();
    expect(said).toContain(`${rebuilt[4]!.replace('REINDEX INDEX', 'index')}: Aborted()`);
    expect(said.match(/^ {2}/gm)?.length).toBe(1);
    expect(existsSync(join(dir, REBUILD_MARKER))).toBe(false);
  }, TIMEOUT);

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('without a copy of the folder nothing is repaired or changed, and the next open repairs', async () => {
    const { dir, engine } = await newBrain();
    await engine.disconnect();
    tearLog(dir);
    const log = () => readdirSync(join(dir, 'pg_wal')).map(name => [name, statSync(join(dir, 'pg_wal', name)).mtimeMs]);
    const before = log();
    chmodSync(root, 0o500); // stands for a full disk: nothing can be written beside the brain
    try {
      await expect(open(dir)).rejects.toThrow('The brain is as it was');
    } finally { chmodSync(root, 0o700); }
    expect(log()).toEqual(before);
    expect(listRepairBackups(dir)).toEqual([]);
    expect(readRepairFailedMarker(dir)).toBeNull();
    const repaired = await openRepaired(dir);
    expect(repaired.walRepairReceipt).not.toBeNull();
    await repaired.disconnect();
  }, TIMEOUT);
});
