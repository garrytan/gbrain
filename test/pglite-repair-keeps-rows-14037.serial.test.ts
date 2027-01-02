/**
 * #14037: a repair of a PGLite brain after a power cut never loses a row it can still read, on real brains.
 *
 * The damaged brains are what a power cut leaves while a CHECKPOINT writes: some files have reached the disk, others and
 * pg_control have not, and the log is torn. They are put together from copies of an open data folder.
 * Repairs that are cut short or don't help, and rows that can't be read, are in part 2.
 *
 * .serial: real PGLite cold starts, console.warn is captured (docs/TESTING.md R1).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { cpSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { LEDGER, TIMEOUT, copyOpenDir, createBase, differing, filePath, filesOf, newBrain, newDir, open, openRepaired, removeBrains, said, tearLog, values } from './helpers/torn-log-brains.ts';

beforeAll(createBase, TIMEOUT);
afterAll(removeBrains);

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
});
