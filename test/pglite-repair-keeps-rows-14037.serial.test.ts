/**
 * #14037: a repair of a PGLite brain after a power cut never loses a row it can still read, on real brains.
 *
 * The damaged brains are what a power cut leaves while a CHECKPOINT writes: some files have reached the disk, others and
 * pg_control have not, and the log is torn. They are put together from copies of an open data folder.
 *
 * .serial: real PGLite cold starts, console.warn is captured (docs/TESTING.md R1).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { chmodSync, cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { attemptWalRepairAndRetry, inspectPgliteDataDir, listRepairBackups, readRepairFailedMarker, REBUILD_MARKER, repairPgliteWal } from '../src/core/pglite-repair.ts';
import { finishWalRepair } from '../src/core/pglite-repair-rebuild.ts';

const TIMEOUT = 180_000;
const root = mkdtempSync(join(tmpdir(), 'repair-14037-'));
const base = join(root, 'base.pglite');
let count = 0;
const newDir = () => join(root, `brain-${++count}.pglite`);
const NOT_COPIED = ['.gbrain-lock', 'postmaster.pid', 'postmaster.opts'];
/** The files as they are now: what a kill or a power cut at this moment leaves. */
const copyOpenDir = (from: string, to: string) => cpSync(from, to, { recursive: true, filter: path => !NOT_COPIED.includes(basename(path)) });
const open = async (dir: string) => { const engine = new PGLiteEngine(); await engine.connect({ engine: 'pglite', database_path: dir }); return engine; };
async function newBrain(): Promise<{ dir: string; engine: PGLiteEngine }> {
  const dir = newDir();
  cpSync(base, dir, { recursive: true });
  return { dir, engine: await open(dir) };
}
const filePath = async (engine: PGLiteEngine, relation: string) =>
  (await engine.db.query<{ path: string }>('SELECT pg_relation_filepath($1::regclass) AS path', [relation])).rows[0]!.path;
function tearLog(dir: string): void {
  const segments = readdirSync(join(dir, 'pg_wal')).filter(name => /^[0-9A-F]{24}$/.test(name));
  expect(segments.length).toBeGreaterThan(0);
  for (const name of segments) writeFileSync(join(dir, 'pg_wal', name), Buffer.alloc(statSync(join(dir, 'pg_wal', name)).size, 0xff));
}
const filesOf = (dir: string) => readdirSync(dir, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name).slice(dir.length + 1)).sort();
/** The files of `dir` that are not in `copy`, or differ there. */
const differing = (dir: string, copy: string) => filesOf(dir).filter(name => !existsSync(join(copy, name)) || !readFileSync(join(copy, name)).equals(readFileSync(join(dir, name))));
/** What the last openRepaired printed. */
let said = '';
async function openRepaired(dir: string): Promise<PGLiteEngine> {
  const warn = console.warn, lines: string[] = [];
  console.warn = (...args: unknown[]) => { lines.push(args.join(' ')); };
  try { return await open(dir); }
  finally { console.warn = warn; said = lines.join('\n'); }
}
const values = async (engine: PGLiteEngine) => Object.fromEntries((await engine.db.query<{ v: string; n: number }>(
  'SELECT v, count(*)::int AS n FROM (SELECT v FROM ledger OFFSET 0) t GROUP BY v')).rows.map(row => [row.v, row.n]));
const LEDGER = `CREATE TABLE ledger (id int PRIMARY KEY, v text NOT NULL); INSERT INTO ledger SELECT g, 'saved' FROM generate_series(1, 2000) g`;

beforeAll(async () => {
  const engine = await open(base);
  await engine.initSchema();
  await engine.disconnect();
}, TIMEOUT);
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('a repaired brain keeps its rows (#14037)', () => {
  test('rows whose last update was lost stay through the writes after the repair', async () => {
    const { dir, engine } = await newBrain();
    await engine.db.exec(LEDGER);
    await engine.db.exec('CHECKPOINT');
    const table = await filePath(engine, 'ledger');
    const savedBytes = statSync(join(dir, table)).size;
    await engine.db.exec(`UPDATE ledger SET v = 'lost'`);
    const crashed = newDir();
    copyOpenDir(dir, crashed);
    await engine.db.exec('CHECKPOINT');
    // The blocks of the old rows reached the disk, the ones of the new rows did not.
    writeFileSync(join(crashed, table), Buffer.concat([readFileSync(join(dir, table)).subarray(0, savedBytes), readFileSync(join(crashed, table)).subarray(savedBytes)]));
    await engine.disconnect();
    tearLog(crashed);

    const repaired = await openRepaired(crashed);
    try {
      expect(await values(repaired)).toEqual({ saved: 2000 });
      for (let i = 1; i <= 50; i++) await repaired.db.exec(`INSERT INTO ledger VALUES (${2000 + i}, 'added')`);
      await repaired.db.exec(`UPDATE ledger SET v = 'edited' WHERE id = 7`);
      expect(await values(repaired)).toEqual({ saved: 1999, edited: 1, added: 50 });
    } finally { await repaired.disconnect(); }
  }, TIMEOUT);

  test('rows whose save ended in the lost log are counted by table, and the copy that has them is named', async () => {
    const { dir, engine } = await newBrain();
    await engine.db.exec(LEDGER);
    await engine.db.exec('CHECKPOINT');
    const control = readFileSync(join(dir, 'global', 'pg_control')), status = readFileSync(join(dir, 'pg_xact', '0000'));
    await engine.db.exec(`UPDATE ledger SET v = 'changed' WHERE id <= 5`);
    await engine.db.exec(`INSERT INTO ledger SELECT g, 'new' FROM generate_series(2001, 2030) g`);
    await engine.db.exec('CHECKPOINT');
    const crashed = newDir();
    copyOpenDir(dir, crashed);
    await engine.disconnect();
    writeFileSync(join(crashed, 'global', 'pg_control'), control);
    writeFileSync(join(crashed, 'pg_xact', '0000'), status);
    tearLog(crashed);

    const repaired = await openRepaired(crashed);
    try { expect(await values(repaired)).toEqual({ saved: 2000 }); }
    finally { await repaired.disconnect(); }
    expect(said).toContain('ledger (30 new, 5 changed)');
    expect(said).toContain(`${crashed}.wal-repair-backup-`);
  }, TIMEOUT);

  test('with pages newer than the last checkpoint, new writes survive a CHECKPOINT and a kill', async () => {
    const { dir, engine } = await newBrain();
    await engine.db.exec(LEDGER);
    await engine.db.exec('CHECKPOINT');
    const control = readFileSync(join(dir, 'global', 'pg_control'));
    await engine.db.exec('CREATE TABLE filler (pad text); ALTER TABLE filler ALTER COLUMN pad SET STORAGE EXTERNAL');
    for (let i = 0; i < 8; i++) await engine.db.exec('INSERT INTO filler SELECT repeat(md5(g::text), 250) FROM generate_series(1, 1000) g');
    await engine.db.exec('VACUUM (FREEZE) ledger');
    await engine.db.exec('CHECKPOINT');
    const crashed = newDir();
    copyOpenDir(dir, crashed);
    await engine.disconnect();
    writeFileSync(join(crashed, 'global', 'pg_control'), control);
    tearLog(crashed);

    const repaired = await openRepaired(crashed);
    const killed = newDir();
    try {
      await repaired.db.exec(`UPDATE ledger SET v = 'after'`);
      copyOpenDir(crashed, killed);
      await repaired.db.exec('CHECKPOINT');
    } finally { await repaired.disconnect(); }
    const recovered = await open(killed);
    try {
      expect(recovered.walRepairReceipt).toBeNull();
      expect(await values(recovered)).toEqual({ after: 2000 });
    } finally { await recovered.disconnect(); }
  }, TIMEOUT);

  test('a page the indexes had not reached is found by name, saved again as one page, and its id is not reused', async () => {
    const { dir, engine } = await newBrain();
    const page = (title: string) => ({ type: 'note', title, compiled_truth: `${title} `.repeat(2000), timeline: '' });
    await engine.putPage('notes/early', page('Early'));
    await engine.db.exec('CHECKPOINT');
    const before = newDir();
    copyOpenDir(dir, before);
    const { rows: late } = await engine.db.query<{ path: string }>(`SELECT pg_relation_filepath(indexrelid) AS path FROM pg_index WHERE indrelid = 'pages'::regclass
      UNION ALL SELECT pg_relation_filepath(pg_get_serial_sequence('pages', 'id')::regclass)`);
    await engine.putPage('notes/late', page('Late'));
    const { rows: [saved] } = await engine.db.query<{ id: number }>(`SELECT id FROM pages WHERE slug = 'notes/late'`);
    await engine.db.exec('CHECKPOINT');
    const crashed = newDir();
    copyOpenDir(dir, crashed);
    await engine.disconnect();
    for (const path of [...late.map(row => row.path), 'global/pg_control']) writeFileSync(join(crashed, path), readFileSync(join(before, path)));
    tearLog(crashed);
    const asFound = newDir();
    cpSync(crashed, asFound, { recursive: true });

    const repaired = await openRepaired(crashed);
    try {
      expect((await repaired.getPage('notes/late'))?.title).toBe('Late');
      await repaired.putPage('notes/late', page('Late again'));
      await repaired.putPage('notes/new', page('New'));
      const { rows } = await repaired.db.query<{ slug: string; id: number; title: string }>(`SELECT slug, id, title FROM pages WHERE slug LIKE 'notes/%' ORDER BY slug`);
      expect(rows.map(row => [row.slug, row.title])).toEqual([['notes/early', 'Early'], ['notes/late', 'Late again'], ['notes/new', 'New']]);
      expect(rows[1]!.id).toBe(saved!.id);
      expect(rows[2]!.id).toBeGreaterThan(saved!.id);
      expect(said).toContain('every row in the brain can be read');

      // The backup is the whole old folder, byte for byte.
      const backup = repaired.walRepairReceipt!.backupPath;
      expect(filesOf(asFound).length).toBeGreaterThan(900);
      expect(differing(asFound, backup)).toEqual([]);
    } finally { await repaired.disconnect(); }
  }, TIMEOUT);

  test('a row locked and then updated in a savepoint does not make its table unreadable', async () => {
    const { dir, engine } = await newBrain();
    await engine.db.exec(LEDGER);
    await engine.db.exec('CHECKPOINT');
    const control = readFileSync(join(dir, 'global', 'pg_control'));
    const before = newDir();
    copyOpenDir(dir, before);
    await engine.db.exec(`BEGIN; SELECT * FROM ledger WHERE id = 3 FOR UPDATE; SAVEPOINT s; UPDATE ledger SET v = 'nested' WHERE id = 3; RELEASE s; COMMIT`);
    await engine.db.exec('CHECKPOINT');
    const crashed = newDir();
    copyOpenDir(dir, crashed);
    await engine.disconnect();
    writeFileSync(join(crashed, 'global', 'pg_control'), control);
    rmSync(join(crashed, 'pg_multixact'), { recursive: true });
    cpSync(join(before, 'pg_multixact'), join(crashed, 'pg_multixact'), { recursive: true });
    tearLog(crashed);

    const repaired = await openRepaired(crashed);
    try {
      const { rows } = await repaired.db.query<{ id: number }>('SELECT id FROM (SELECT DISTINCT id FROM ledger OFFSET 0) t');
      expect(rows.length).toBe(2000);
      await repaired.db.exec('VACUUM (FREEZE) ledger');
    } finally { await repaired.disconnect(); }
  }, TIMEOUT);

  const LOCKED_ONLY = `BEGIN; SELECT * FROM ledger WHERE id = 5 FOR UPDATE; SAVEPOINT s; UPDATE ledger SET v = 'undone' WHERE id = 5; ROLLBACK TO s; COMMIT`;
  const UPDATED = `BEGIN; SELECT * FROM ledger WHERE id = 3 FOR UPDATE; SAVEPOINT s; UPDATE ledger SET v = 'nested' WHERE id = 3; RELEASE s; COMMIT`;
  test.each<[string, string[], number, boolean]>([
    ['none of the numbers reached the disk, their members did', [UPDATED, LOCKED_ONLY], 0, false],
    ['the first number reached the disk, the second did not', [LOCKED_ONLY, UPDATED], 2, false],
    ['the first number and one member of the second reached the disk', [LOCKED_ONLY, UPDATED], 2, true],
  ])('a locked row is never taken for another row that was updated: %s', async (_, changes, kept, oneMember) => {
    const { dir, engine } = await newBrain();
    await engine.db.exec(LEDGER);
    await engine.db.exec('CHECKPOINT');
    const control = readFileSync(join(dir, 'global', 'pg_control'));
    for (const change of changes) await engine.db.exec(change);
    await engine.db.exec('CHECKPOINT');
    const crashed = newDir();
    copyOpenDir(dir, crashed);
    await engine.disconnect();
    writeFileSync(join(crashed, 'global', 'pg_control'), control);
    const offsets = join(crashed, 'pg_multixact', 'offsets', '0000');
    const bytes = readFileSync(offsets);
    expect([bytes.readUInt32LE(4), bytes.readUInt32LE(8)]).toEqual([1, 3]); // numbers 1 and 2, with two members each
    writeFileSync(offsets, bytes.fill(0, kept * 4));
    if (oneMember) {
      const members = join(crashed, 'pg_multixact', 'members', '0000');
      const group = readFileSync(members); // members 0 to 3: four status bytes, four transaction numbers; then the same for 4 to 7
      group[3] = group[20]!; // the update, which an update that is locked afterwards has first
      group.copy(group, 16, 24, 28);
      writeFileSync(members, group.fill(0, 20));
    }
    tearLog(crashed);

    const repaired = await openRepaired(crashed);
    try {
      const ids = async () => (await repaired.db.query('SELECT id FROM (SELECT DISTINCT id FROM ledger OFFSET 0) t')).rows.length;
      expect(await ids()).toBe(2000);
      await repaired.db.exec('VACUUM (FREEZE) ledger');
      expect(await ids()).toBe(2000);
    } finally { await repaired.disconnect(); }
  }, TIMEOUT);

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
