/**
 * #13323: what `gbrain reinit-pglite` learns about a brain before it touches it: whether it can still be read whole, and
 * which note folders it knew. It carries nothing over. An import into a new brain would need every protection the old
 * one had (purges, exclude rules, access rules, private marks), and those are lost with the brain that cannot be read.
 */
import { existsSync, lstatSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative } from 'node:path';
import type { BrainEngine } from '../core/engine.ts';
import { configPath, gbrainPath } from '../core/config.ts';
import { hardenedGitSync } from '../core/hardened-git.ts';
import { relativeEscapesRoot } from '../core/path-confine.ts';
import { PGLiteEngine } from '../core/pglite-engine.ts';
import { clearRepairFailedMarker } from '../core/pglite-repair.ts';
import { isConnectorSourceKind } from '../core/persistence/connector-kinds.ts';
import type { HeldUnmanagedPglite } from '../core/persistence/maintenance.ts';
import { belongsToGitCheckout } from '../core/persistence/root-registry.ts';
import { parseSourceConfig } from '../core/sources-load.ts';

export interface OldFolder { source_id: string; path: string; /** Why the folder should not be added as it is. */ warning?: string }
/** `damage` is null when every table could be read whole; `folders` are those it still names, perhaps not all. */
export interface OldBrain { damage: string | null; folders: OldFolder[] }

const firstLine = (error: unknown) => (error instanceof Error ? error.message : String(error)).split('\n')[0]!.replace(/\.$/, '');

/**
 * Reads every value of one table, and counts its rows through the table and through its primary key: a damaged file can
 * answer a plain read with fewer rows and no error.
 */
async function readWhole(engine: BrainEngine, table: string, key: string | null): Promise<void> {
  await engine.executeRaw(`SELECT sum(length(t::text)) AS n FROM ${table} t`);
  if (!key) return;
  const count = async (index: boolean) => {
    await engine.executeRaw(`SELECT set_config('enable_seqscan','${index ? 'off' : 'on'}',false), set_config('enable_indexscan','${index ? 'on' : 'off'}',false),
      set_config('enable_indexonlyscan','off',false), set_config('enable_bitmapscan','off',false)`);
    const [row] = await engine.executeRaw<{ n: number }>(`SELECT count(k)::int AS n FROM (SELECT ${key.split(',')[0]} AS k FROM ${table} ORDER BY ${key}) t`);
    return Number(row!.n);
  };
  if (await count(true) !== await count(false)) throw new Error('rows are missing');
}

const real = (path: string) => { try { return realpathSync(path); } catch { return path; } };
/** Is `path`, or the file it links to, inside the folder? */
const holds = (folder: string, path: string) => [path, real(path)].some(p => !relativeEscapesRoot(relative(real(folder), p)));

/** With no commit to start from, sync makes one of everything in the folder. */
const hasCommit = (folder: string) => hardenedGitSync(folder, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { timeoutMs: 10_000, maxBytes: 4096 }).ok;

async function foldersOf(engine: BrainEngine, dbPath: string): Promise<OldFolder[]> {
  const sources = await engine.executeRaw<{ id: string; local_path: string | null; last_commit: string | null; archived: boolean | null; config: unknown }>('SELECT id, local_path, last_commit, archived, config FROM sources ORDER BY id');
  const [repo] = await engine.executeRaw<{ value: string }>("SELECT value FROM config WHERE key='sync.repo_path'");
  return sources.flatMap(s => {
    const path = s.local_path || (s.id === 'default' ? repo?.value : null);
    if (!path || !isAbsolute(path) || s.archived || isConnectorSourceKind(parseSourceConfig(s.config).kind)) return [];
    const warning = !existsSync(path) ? 'this folder no longer exists'
      : [dbPath, configPath(), gbrainPath()].some(p => holds(path, p)) ? 'the brain, its backup or your gbrain config is inside this folder, and a sync would copy them into Git; move them out first'
      : s.last_commit && !belongsToGitCheckout(path) ? 'this folder was a Git checkout and no longer is, so files Git ignored would be read too; restore the checkout first'
      : !hasCommit(path) ? 'this folder has no Git commit yet, so the first sync would commit every file in it to Git; check it for private files first' : undefined;
    return [{ source_id: s.id, path, ...(warning ? { warning } : {}) }];
  });
}

/** Throws when this machine cannot open an empty datastore either (a broken runtime, a full disk): the old brain is then not proven damaged. */
async function opensHere(path: string): Promise<void> {
  const engine = new PGLiteEngine();
  try { await engine.connectForRestore({ engine: 'pglite', database_path: path }); } catch (error) {
    throw new Error(`this machine cannot open an empty brain either, so the brain itself may be fine (${firstLine(error)}); run gbrain doctor`);
  } finally { try { await engine.disconnect(); } catch { /* the stage is deleted next */ } }
}

/** Reads the held brain at `dbPath` from a private copy, so a damaged one is never written to. Throws when the copy cannot be made. */
export async function readOldBrain(dbPath: string, held: HeldUnmanagedPglite): Promise<OldBrain> {
  const stage = mkdtempSync(join(dirname(dbPath), '.reinit-read-'));
  const copy = join(stage, 'brain.pglite');
  const engine = new PGLiteEngine();
  const repair = process.env.GBRAIN_PGLITE_WAL_REPAIR;
  try {
    try { held.copyTo(copy); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EIO') return { damage: 'the disk cannot read its files', folders: [] };
      throw error;
    }
    if (!existsSync(join(copy, 'PG_VERSION'))) return { damage: 'it holds no database', folders: [] };
    // A failed repair's mark is in the folder, so the copy has it; whether the copy can be read is what's asked here. A linked brain is copied as a link.
    if (!lstatSync(copy).isSymbolicLink()) clearRepairFailedMarker(copy);
    process.env.GBRAIN_PGLITE_WAL_REPAIR = 'off';
    // capability-refusal-ok: a private PGLite copy; the message is the answer
    try { await engine.connectForRestore({ engine: 'pglite', database_path: copy }); } catch (error) {
      await opensHere(join(stage, 'empty.pglite'));
      return { damage: firstLine(error), folders: [] };
    }
    let damage: string | null = null, folders: OldFolder[] = [];
    try {
      const tables = await engine.executeRaw<{ name: string; key: string | null }>(`SELECT c.oid::regclass::text AS name,
        (SELECT string_agg(quote_ident(a.attname), ',' ORDER BY k.n) FROM pg_index i, unnest(i.indkey::int2[]) WITH ORDINALITY AS k(att, n), pg_attribute a WHERE i.indrelid=c.oid AND i.indisprimary AND a.attrelid=c.oid AND a.attnum=k.att) AS key
        FROM pg_class c WHERE c.relnamespace='public'::regnamespace AND c.relkind='r' ORDER BY 1`);
      if (!tables.some(t => t.name === 'sources') || !tables.some(t => t.name === 'pages')) damage = 'its tables are missing';
      for (const t of tables) {
        try { await readWhole(engine, t.name, t.key); } catch (error) { damage ??= `its ${t.name} table is damaged: ${firstLine(error)}`; }
      }
      if (!damage && !(await engine.executeRaw("SELECT 1 FROM sources WHERE id='default'")).length) damage = 'its source list is damaged';
      // capability-refusal-ok: a private PGLite copy; the message is the answer
    } catch (error) { damage ??= firstLine(error); }
    if (damage) { try { folders = await foldersOf(engine, dbPath); } catch { /* the list is damaged too: the user names the folders */ } }
    return { damage, folders };
  } finally {
    if (repair === undefined) delete process.env.GBRAIN_PGLITE_WAL_REPAIR; else process.env.GBRAIN_PGLITE_WAL_REPAIR = repair;
    try { await engine.disconnect(); } catch { /* the copy is deleted next */ }
    rmSync(stage, { recursive: true, force: true });
  }
}

/** Archives `gbrain backup create` wrote next to the brain, in gbrain's folder or in the home folder, newest first. */
export function findBackups(dbPath: string): Array<{ path: string; date: string }> {
  const found = new Map<string, number>(), home = dirname(gbrainPath());
  for (const dir of new Set([dirname(dbPath), gbrainPath(), join(gbrainPath(), 'backups'), home, join(home, 'gbrain-backups')])) {
    let names: string[] = [];
    try { names = readdirSync(dir); } catch { continue; }
    for (const name of names) if (name.endsWith('.gbrain-backup')) try { found.set(join(dir, name), statSync(join(dir, name)).mtimeMs); } catch { /* gone since */ }
  }
  return [...found].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([path, at]) => ({ path, date: new Date(at).toISOString().slice(0, 10) }));
}
