/**
 * #13387: when automatic repair of a PGLite brain fails, gbrain leaves `<brain>.repair-failed.json` and refuses to open the
 * brain. The mark is about that folder. A backup the user puts in its place, or a new brain created there, is another
 * folder and opens; the damaged folder stays refused, also after it was moved away and back.
 *
 * Real brains opened through PGLiteEngine.connect, as every command does. The failed repair is stood in for by the mark it
 * leaves. Synthetic data only.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { readRepairFailedMarker, repairFailedMarkerPath, writeRepairFailedMarker } from '../src/core/pglite-repair.ts';
import { withEnv } from './helpers/with-env.ts';

const REFUSED = { code: 'confirmation_required', reason: 'pglite_repair_failed' };

describe('the mark of a failed repair is about one folder (#13387)', () => {
  let home: string, brain: string, backup: string, aside: string;

  const open = (run: (engine: PGLiteEngine) => Promise<unknown>, path = brain) => withEnv({ GBRAIN_HOME: home }, async () => {
    const engine = new PGLiteEngine();
    await engine.connect({ engine: 'pglite', database_path: path });
    try { return await run(engine); } finally { await engine.disconnect(); }
  });
  const notes = (path?: string) => open(engine => engine.executeRaw('SELECT body FROM example_notes'), path);
  const create = (body: string) => open(async engine => {
    await engine.executeRaw('CREATE TABLE example_notes (body text)');
    await engine.executeRaw('INSERT INTO example_notes VALUES ($1)', [body]);
  });
  const mark = (): Record<string, any> => JSON.parse(readFileSync(repairFailedMarkerPath(brain), 'utf8'));
  /** The mark a version before this fix wrote. */
  const oldMark = () => writeFileSync(repairFailedMarkerPath(brain), JSON.stringify({ ts: 1, repair: 'failed-restored' }));

  beforeEach(async () => {
    home = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-13387-')));
    [brain, backup, aside] = ['brain.pglite', 'backup', 'aside'].map(name => join(home, name)) as [string, string, string];
    await create('from the backup');
    cpSync(brain, backup, { recursive: true });
    writeRepairFailedMarker(brain, { ts: 1, repair: 'failed-restored' });
    await expect(notes()).rejects.toMatchObject(REFUSED);
  }, 60_000);
  afterEach(() => { rmSync(home, { recursive: true, force: true }); });

  test('a backup put in place of the damaged folder opens, and the damaged folder put back is refused again', async () => {
    renameSync(brain, aside);
    cpSync(backup, brain, { recursive: true });
    expect(readRepairFailedMarker(brain)).toBeNull();
    expect(await notes()).toEqual([{ body: 'from the backup' }]);
    rmSync(brain, { recursive: true });
    renameSync(aside, brain);
    await expect(notes()).rejects.toMatchObject(REFUSED);
  }, 60_000);

  test('a backup restored after the damaged folder was deleted opens, also when it got the same inode number', async () => {
    rmSync(brain, { recursive: true });
    cpSync(backup, brain, { recursive: true });
    writeFileSync(repairFailedMarkerPath(brain), JSON.stringify({ ...mark(), folder: { ...mark().folder, ino: String(statSync(brain).ino) } }));
    expect(await notes()).toEqual([{ body: 'from the backup' }]);
  }, 60_000);

  for (const [name, setMark] of [['this version', () => {}], ['an older version', oldMark]] as const) {
    test(`with the damaged folder moved away, a new brain is created and opens again (mark from ${name})`, async () => {
      setMark();
      renameSync(brain, aside);
      await create('new');
      expect(await notes()).toEqual([{ body: 'new' }]);
    }, 60_000);
  }

  test('a missing folder does not remove a mark that names its folder: the disk may only be unplugged', async () => {
    const link = join(home, 'link.pglite');
    symlinkSync(brain, link);
    writeRepairFailedMarker(link, { ts: 1, repair: 'failed-restored' });
    renameSync(brain, aside);
    await open(async () => {}, link).catch(() => {});
    expect(existsSync(repairFailedMarkerPath(link))).toBe(true);
    rmSync(brain, { recursive: true, force: true });
    renameSync(aside, brain);
    await expect(notes(link)).rejects.toMatchObject(REFUSED);
  }, 60_000);

  test('the damaged folder is refused with a mark that names no folder or cannot be read', async () => {
    for (const text of [JSON.stringify({ ts: 1, repair: 'failed-restored' }), '{not json', 'null']) {
      writeFileSync(repairFailedMarkerPath(brain), text);
      await expect(notes()).rejects.toMatchObject(REFUSED);
    }
  }, 60_000);

  test('without a creation time the inode number decides', () => {
    const { folder } = mark();
    const write = (ino: string) => writeFileSync(repairFailedMarkerPath(brain), JSON.stringify({ ...mark(), folder: { ino, birth: '0' } }));
    write(folder.ino);
    expect(readRepairFailedMarker(brain)).not.toBeNull();
    write(String(BigInt(folder.ino) + 1n));
    expect(readRepairFailedMarker(brain)).toBeNull();
  });
});
