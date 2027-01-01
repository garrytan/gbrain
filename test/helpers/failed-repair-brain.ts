/** The brain with a failed repair, its backup and the helpers on them, for the two files of repair-mark-folder-13387. */
import { expect, spyOn } from 'bun:test';
import { cpSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runPgliteRepair } from '../../src/commands/pglite-repair.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { walRepairPlan } from '../../src/core/pglite-repair-consent.ts';
import { inspectPgliteDataDir, repairFailedMarkerPath } from '../../src/core/pglite-repair.ts';
import { withEnv } from './with-env.ts';

export const FAILED = { ts: 1, repair: 'failed-restored' };

export let home: string, brain: string, backup: string, aside: string;

const open = (run: (engine: PGLiteEngine) => Promise<unknown>, path = brain) => withEnv({ GBRAIN_HOME: home }, async () => {
  const engine = new PGLiteEngine();
  await engine.connect({ engine: 'pglite', database_path: path });
  try { return await run(engine); } finally { await engine.disconnect(); }
});
export const notes = (path?: string) => open(engine => engine.executeRaw('SELECT body FROM example_notes'), path);
export const create = (body: string) => open(async engine => {
  await engine.executeRaw('CREATE TABLE example_notes (body text)');
  await engine.executeRaw('INSERT INTO example_notes VALUES ($1)', [body]);
});
export const siblingMark = (path = brain, text = JSON.stringify(FAILED)) => writeFileSync(repairFailedMarkerPath(path), text);
/** The damaged folder is moved away and the backup is put in its place. */
export const restoreBackup = () => { renameSync(brain, aside); cpSync(backup, brain, { recursive: true }); };
export const putDamagedBack = () => { rmSync(brain, { recursive: true, force: true }); renameSync(aside, brain); };
export const tearWal = () => {
  for (const name of readdirSync(join(brain, 'pg_wal')).filter(n => /^[0-9A-F]{24}$/.test(n))) truncateSync(join(brain, 'pg_wal', name), 1024);
};
export const wal = (dir: string) => Object.fromEntries(readdirSync(join(dir, 'pg_wal')).filter(n => /^[0-9A-F]{24}$/.test(n)).sort()
  .map(n => [n, Bun.hash(readFileSync(join(dir, 'pg_wal', n))).toString()]));
/** `gbrain pglite-repair`, approved by the user. */
export const repair = (path = brain) => withEnv({ GBRAIN_HOME: home }, async () => {
  const lines: string[] = [];
  const log = spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
  try {
    const hash = walRepairPlan(path, inspectPgliteDataDir(path)).plan_hash;
    expect(await runPgliteRepair(['--path', path, '--yes', '--expect', hash, '--json'])).toBe(0);
  } finally { log.mockRestore(); }
  return JSON.parse(lines.join('\n')) as { backup_path: string; backed_up: string[] };
});

export const attemptsFile = () => join(brain, '.wal-repair-attempt.json');
export const olderAttemptsFile = () => `${brain}.wal-repair-attempt.json`;
export const openWithoutCooldown = (path?: string) => withEnv({ GBRAIN_PGLITE_WAL_REPAIR_COOLDOWN_SECONDS: '0' }, () => notes(path));
/** What an older version leaves after a repair: its attempts file beside the folder, and no `.unresolved` in the backup. */
export const asOlderVersion = (backupPath: string) => {
  renameSync(attemptsFile(), olderAttemptsFile());
  rmSync(join(backupPath, '.unresolved'));
};

/** A new brain with a backup of it; `home`, `brain`, `backup` and `aside` point at them. */
export async function newBrainWithBackup(): Promise<void> {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-13387-')));
  [brain, backup, aside] = ['brain.pglite', 'backup', 'aside'].map(name => join(home, name)) as [string, string, string];
  await create('from the backup');
  cpSync(brain, backup, { recursive: true });
}
export const removeHome = () => rmSync(home, { recursive: true, force: true });
