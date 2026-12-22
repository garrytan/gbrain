/**
 * #13323: what `gbrain reinit-pglite` carries from the old brain to the new one: the registered note folders with their
 * settings, then an import of each. The list of folders lives only in the old datastore, which may be damaged: it is
 * read from a private copy before anything is moved, and a copy that cannot be read whole registers nothing. A brain
 * that holds access decisions a rebuild cannot repeat is refused while it is still in place.
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import type { BrainEngine } from '../core/engine.ts';
import { PGLiteEngine } from '../core/pglite-engine.ts';
import { ensureOwnerOnlyMarkTriggersAtRun } from '../core/access/owner-only-marks.ts';
import { validateEmbeddingCreds } from '../core/embed-preflight.ts';
import { isConnectorSourceKind } from '../core/persistence/connector-kinds.ts';
import type { HeldUnmanagedPglite } from '../core/persistence/maintenance.ts';
import { belongsToGitCheckout } from '../core/persistence/root-registry.ts';
import { syncOutcome } from '../core/persistence/sync-drain.ts';
import { parseSourceConfig } from '../core/sources-load.ts';
import { executeRawJsonb } from '../core/sql-query.ts';
import { SYNC_TUNABLE_KEYS } from '../core/sync-config-keys.ts';
import { resolveSyncAllEmbedPlan } from '../core/sync-embed-backfill.ts';
import { isSyncDisabledConfig } from '../core/sync-policy.ts';
import { performSync } from './sync/perform.ts';
import { isFailedPartial } from './sync/report.ts';

const REPO_PATH_KEY = 'sync.repo_path';
/** Which files a sync reads and what it may spend; without `sync.exclude` a rebuild would import files the user keeps out. */
const CARRIED_CONFIG_KEYS = [REPO_PATH_KEY, ...SYNC_TUNABLE_KEYS.filter(key => key !== 'sync.admission')];
/** Source config that records past runs of the old brain, not a choice; a new brain has none of those runs. */
const RUN_STATE_KEYS = ['last_source_cycle_at', 'last_full_cycle_at', 'last_source_cycle_window_at', 'last_source_cycle_window_slug',
  'last_extract_atoms_at', 'upstream_baseline', 'upstream_divergence'];

/**
 * Stands for the commit a Git folder was last synced at. The new brain has none of its pages, so the real commit would
 * hide them; one no repository has makes sync read everything, and still refuse the folder once it is no Git checkout.
 */
const SYNCED_FROM_GIT = '0'.repeat(40);

/** What the user removed for good: without these rows an import brings purged pages and withdrawn facts back from their files. */
const REMOVAL_TABLES = { page_purges: 'source_id,content_hash', fact_purges: 'source_id,visibility,subject,fact_hash', take_purges: 'source_id,subject,claim_hash',
  fact_withdrawals: 'source_id,visibility,subject,fact_hash' } as const;
type RemovalTable = keyof typeof REMOVAL_TABLES;
/** Who may read what, kept outside the source rows, with each table's primary key. */
const ACCESS_TABLES = { access_members: 'id', access_rules: 'source_id,rule_id', access_member_sources: 'member_id,source_id', access_pending_coverage: 'source_id,prefix,reason', guest_sources: 'source_id', owner_only_marks: 'row_table,row_id' };
/** The same decisions made in config: several people served, or the one member local MCP reads as. */
const closesReads = (key: unknown, value: unknown) => (key === 'mcp.stdio_member' && !!value) || ((key === 'access.serves' || key === 'access.serves_derived') && value === 'several');

export interface OldFolder { id: string; name: string; path: string; config: Record<string, unknown>; last_commit: string | null;
  contextual_retrieval_mode: string | null; trust_frontmatter_overrides: boolean }
export interface LeftOut { source_id: string; reason: 'archived' | 'connector' | 'no_folder'; message: string }
export type OldBrain =
  | { readable: true; folders: OldFolder[]; left_out: LeftOut[]; settings: Array<{ key: string; value: string }>; removals: Partial<Record<RemovalTable, Array<Record<string, unknown>>>>;
      /** Access decisions a rebuild cannot repeat; not empty means no rebuild. */ access: string[] }
  | { readable: false; error: string };

export interface FolderReport { source_id: string; path: string; status: 'synced' | 'not_synced' | 'failed'; added?: number; error?: string; next?: string }

/**
 * Every row of one table, read through the table and through its primary key. A damaged file can answer a plain read with
 * fewer rows and no error, and a short list would drop a folder or an exclude rule without anyone noticing.
 */
async function wholeTable(engine: BrainEngine, table: string, key: string): Promise<Array<Record<string, unknown>>> {
  const count = async (index: boolean) => {
    await engine.executeRaw(`SELECT set_config('enable_seqscan','${index ? 'off' : 'on'}',false), set_config('enable_indexscan','${index ? 'on' : 'off'}',false),
      set_config('enable_indexonlyscan','off',false), set_config('enable_bitmapscan','off',false)`);
    const [row] = await engine.executeRaw<{ n: number }>(`SELECT count(k)::int AS n FROM (SELECT ${key.split(',')[0]} AS k FROM ${table} ORDER BY ${key}) t`);
    return Number(row!.n);
  };
  if (await count(true) !== await count(false)) throw new Error(`its ${table} table is damaged`);
  return (await engine.executeRaw<{ row: Record<string, unknown> | string }>(`SELECT to_jsonb(t) AS row FROM ${table} t ORDER BY ${key}`)).map(({ row }) => typeof row === 'string' ? JSON.parse(row) as Record<string, unknown> : row);
}

/** The folders, settings and left-out sources of the held brain at `dbPath`, read from a private copy of it. Throws when the copy cannot be made. */
export async function readOldBrain(dbPath: string, held: HeldUnmanagedPglite): Promise<OldBrain> {
  const stage = mkdtempSync(join(dirname(dbPath), '.reinit-read-'));
  const copy = join(stage, 'brain.pglite');
  const engine = new PGLiteEngine();
  const repair = process.env.GBRAIN_PGLITE_WAL_REPAIR;
  try {
    try { held.copyTo(copy); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EIO') return { readable: false, error: 'the disk cannot read its files' };
      throw error;
    }
    if (!existsSync(join(copy, 'PG_VERSION'))) return { readable: false, error: 'it holds no database' };
    // A repair that throws away the last writes would hide a folder or an exclude rule added in them.
    process.env.GBRAIN_PGLITE_WAL_REPAIR = 'off';
    await engine.connectForRestore({ engine: 'pglite', database_path: copy });
    const present = new Set((await engine.executeRaw<{ t: string }>("SELECT tablename AS t FROM pg_tables WHERE schemaname='public'")).map(r => r.t));
    const sources = await wholeTable(engine, 'sources', 'id'), config = await wholeTable(engine, 'config', 'key');
    if (!sources.some(s => s.id === 'default') || !config.some(c => c.key === 'version')) throw new Error('its source list is damaged');
    const removals: Partial<Record<RemovalTable, Array<Record<string, unknown>>>> = {};
    for (const [table, key] of Object.entries(REMOVAL_TABLES) as Array<[RemovalTable, string]>) if (present.has(table)) removals[table] = await wholeTable(engine, table, key);
    const access = config.filter(c => closesReads(c.key, c.value)).map(c => `setting ${String(c.key)}`);
    for (const [table, key] of Object.entries(ACCESS_TABLES)) if (present.has(table) && (await wholeTable(engine, table, key)).length) access.push(table);
    const settings = config.flatMap(c => CARRIED_CONFIG_KEYS.includes(String(c.key)) && typeof c.value === 'string' ? [{ key: String(c.key), value: c.value }] : []);
    const repoPath = settings.find(s => s.key === REPO_PATH_KEY)?.value ?? null;
    const folders: OldFolder[] = [], left_out: LeftOut[] = [];
    for (const row of sources.sort((a, b) => Number(b.id === 'default') - Number(a.id === 'default'))) {
      const id = String(row.id), cfg = { ...parseSourceConfig(row.config) };
      const out = (reason: LeftOut['reason'], message: string) => { left_out.push({ source_id: id, reason, message }); };
      const path = (typeof row.local_path === 'string' && row.local_path) || (id === 'default' ? repoPath : null);
      const folder = !isConnectorSourceKind(cfg.kind) && !!path && isAbsolute(path) && row.archived !== true;
      if (cfg.access_store || cfg.role || cfg.company_brain || (!folder && cfg.owner_only === true)) access.push(`source ${id}`);
      if (row.archived === true) out('archived', 'It was archived, so its pages were already out of search.');
      else if (isConnectorSourceKind(cfg.kind)) out('connector', `It reads ${String(cfg.kind)}, not a folder. Connect it again with gbrain sources add; its next sync reads everything from the start.`);
      else if (!path) { if (id !== 'default') out('no_folder', 'It had no folder: its pages were only in the old brain.'); }
      else if (!isAbsolute(path)) out('no_folder', `Its folder was stored as the relative path "${path}", which names no fixed place.`);
      else {
        for (const key of RUN_STATE_KEYS) delete cfg[key];
        folders.push({ id, name: typeof row.name === 'string' ? row.name : id, path, config: cfg, last_commit: typeof row.last_commit === 'string' ? row.last_commit : null,
          contextual_retrieval_mode: typeof row.contextual_retrieval_mode === 'string' ? row.contextual_retrieval_mode : null, trust_frontmatter_overrides: row.trust_frontmatter_overrides === true });
      }
    }
    // Without its source this path would make a plain `gbrain sync` read a folder nobody registered.
    const carried = folders.some(f => f.id === 'default') ? settings : settings.filter(s => s.key !== REPO_PATH_KEY);
    return { readable: true, folders, left_out, settings: carried, removals, access };
  } catch (error) { // capability-refusal-ok: always a PGLite copy; any failure reports the old brain as unreadable, with its message, and registers nothing
    if (!existsSync(join(copy, 'PG_VERSION'))) throw error;
    return { readable: false, error: error instanceof Error ? error.message.split('\n')[0]! : String(error) };
  } finally {
    if (repair === undefined) delete process.env.GBRAIN_PGLITE_WAL_REPAIR; else process.env.GBRAIN_PGLITE_WAL_REPAIR = repair;
    try { await engine.disconnect(); } catch { /* the copy is deleted next */ }
    rmSync(stage, { recursive: true, force: true });
  }
}

/** Registers the old brain's folders, settings and removals in the new brain, in one transaction. */
export async function restoreFolders(engine: BrainEngine, old: Extract<OldBrain, { readable: true }>): Promise<void> {
  await engine.transaction(async tx => {
    for (const { key, value } of old.settings) await tx.setConfig(key, value);
    for (const f of old.folders) await executeRawJsonb(tx, `INSERT INTO sources(id,name,local_path,contextual_retrieval_mode,trust_frontmatter_overrides,last_commit,config)
      VALUES($1,$2,$3,$4,$5,$6,$7::jsonb) ON CONFLICT(id) DO UPDATE SET name=EXCLUDED.name,local_path=EXCLUDED.local_path,last_commit=EXCLUDED.last_commit,
        contextual_retrieval_mode=EXCLUDED.contextual_retrieval_mode,trust_frontmatter_overrides=EXCLUDED.trust_frontmatter_overrides,config=EXCLUDED.config`,
    [f.id, f.name, f.path, f.contextual_retrieval_mode, f.trust_frontmatter_overrides, f.last_commit ? SYNCED_FROM_GIT : null], [f.config]);
    const restored = new Set(old.folders.map(f => f.id));
    for (const [table, all] of Object.entries(old.removals)) {
      const rows = all.filter(row => restored.has(String(row.source_id)));
      if (rows.length) await tx.executeRaw(`INSERT INTO ${table} SELECT * FROM jsonb_populate_recordset(NULL::${table},$1::text::jsonb) ON CONFLICT DO NOTHING`, [JSON.stringify(rows)]);
    }
  });
  await ensureOwnerOnlyMarkTriggersAtRun(engine, true);
}

/** True when the import must leave embeddings for later: no key, or all folders together cost more than a run may spend unasked. */
export async function mustDeferEmbeds(engine: BrainEngine, folders: OldFolder[], json: boolean): Promise<boolean> {
  try { validateEmbeddingCreds(); } catch { return true; }
  const plan = await resolveSyncAllEmbedPlan(engine, folders.filter(f => existsSync(f.path)).map(f => ({ id: f.id, local_path: f.path, config: f.config, last_commit: null, chunker_version: null })),
    { v2Enabled: false, serialFlag: true, noEmbed: false, dryRun: false, jsonOut: json, yesFlag: false, full: false, includeGitignored: false, noAutoEmbed: true, noPull: true });
  return plan.stop || plan.effectiveNoEmbed;
}

/** Imports one registered folder; a folder that did not import whole is `failed` with the command that tries again. */
export async function importFolder(engine: BrainEngine, folder: OldFolder, deferEmbeds: boolean): Promise<FolderReport> {
  const report = { source_id: folder.id, path: folder.path }, next = `gbrain sync --source ${folder.id}`;
  if (isSyncDisabledConfig(folder.config)) return { ...report, status: 'failed', error: 'sync is turned off for this source, so its pages were not imported', next };
  if (!existsSync(folder.path)) return { ...report, status: 'failed', error: 'the folder does not exist', next: `gbrain sources set-path ${folder.id} <folder>` };
  if (folder.last_commit && !belongsToGitCheckout(folder.path)) {
    return { ...report, status: 'failed', error: 'it used to be a Git checkout and no longer is, so files Git ignored would be imported; restore the checkout first', next };
  }
  try {
    const strategy = folder.config.strategy as 'markdown' | 'code' | 'auto' | undefined;
    const result = await performSync(engine, { sourceId: folder.id, noPull: true, ...(strategy ? { strategy } : {}), ...(deferEmbeds ? { noEmbed: true, embedDeferred: true } : {}) });
    if (syncOutcome(result) === 'synced' && !isFailedPartial(result) && !result.failedFiles) return { ...report, status: 'synced', added: result.added };
    return { ...report, status: 'failed', added: result.added, error: result.reason ?? (result.failedFiles ? `${result.failedFiles} file(s) did not import` : result.status), next };
  } catch (error) {
    return { ...report, status: 'failed', error: error instanceof Error ? error.message.split('\n')[0]! : String(error), next };
  }
}
