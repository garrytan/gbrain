/**
 * #13323: what `gbrain reinit-pglite` carries from the old brain to the new one: the registered note folders with their
 * settings, then an import of each. The list of folders lives only in the old datastore, which may be damaged: it is
 * read from a private copy, so the backup keeps its bytes, and a copy that cannot be read registers nothing.
 */
import { constants, cpSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import type { BrainEngine } from '../core/engine.ts';
import { PGLiteEngine } from '../core/pglite-engine.ts';
import { isConnectorSourceKind } from '../core/persistence/connector-kinds.ts';
import { syncOutcome } from '../core/persistence/sync-drain.ts';
import { parseSourceConfig } from '../core/sources-load.ts';
import { SYNC_TUNABLE_KEYS } from '../core/sync-config-keys.ts';
import { resolveSingleSyncEmbedPlan } from '../core/sync-embed-backfill.ts';
import { isSyncDisabledConfig } from '../core/sync-policy.ts';
import { ensureOwnerOnlyMarkTriggersAtRun } from '../core/access/owner-only-marks.ts';
import { executeRawJsonb } from '../core/sql-query.ts';
import { performSync } from './sync/perform.ts';
import { isFailedPartial } from './sync/report.ts';

const REPO_PATH_KEY = 'sync.repo_path';
/** Which files a sync reads and what it may spend; without `sync.exclude` a rebuild would import files the user keeps out. */
const CARRIED_CONFIG_KEYS = [REPO_PATH_KEY, ...SYNC_TUNABLE_KEYS.filter(key => key !== 'sync.admission')];
/** Source config that records past runs of the old brain, not a choice; a new brain has none of those runs. */
const RUN_STATE_KEYS = ['last_source_cycle_at', 'last_full_cycle_at', 'last_source_cycle_window_at', 'last_source_cycle_window_slug',
  'last_extract_atoms_at', 'upstream_baseline', 'upstream_divergence'];

export interface OldFolder { id: string; name: string; path: string; config: Record<string, unknown>;
  contextual_retrieval_mode: string | null; trust_frontmatter_overrides: boolean }
export interface LeftOut { source_id: string; reason: 'archived' | 'connector' | 'access_rules' | 'managed_setup' | 'no_folder'; message: string }
export type OldBrain =
  | { readable: true; folders: OldFolder[]; left_out: LeftOut[]; settings: Array<{ key: string; value: string }> }
  | { readable: false; error: string };

export interface FolderReport { source_id: string; path: string; status: 'synced' | 'not_synced' | 'failed'; added?: number; error?: string; next?: string }

function leftOut(id: string, row: Record<string, unknown>, config: Record<string, unknown>, guest: boolean): LeftOut | null {
  if (row.archived === true) return { source_id: id, reason: 'archived', message: 'It was archived, so its pages were already out of search.' };
  if (isConnectorSourceKind(config.kind)) return { source_id: id, reason: 'connector', message: `It reads ${String(config.kind)}, not a folder. Connect it again with gbrain sources add; its next sync reads everything from the start.` };
  if (config.access_store) return { source_id: id, reason: 'access_rules', message: 'Its folder access rules were stored in the old brain. Add it with gbrain sources add only once its rules can be set again, or its pages would be readable without them.' };
  if (guest || config.role || config.company_brain) return { source_id: id, reason: 'managed_setup', message: 'It was set up with its own approval or role, which a rebuild cannot repeat. Set it up again the way it was first added.' };
  return null;
}

/** The folders, settings and left-out sources of the old brain, read from a private copy of its backup. */
export async function readOldBrain(backupPath: string): Promise<OldBrain> {
  if (!existsSync(join(backupPath, 'PG_VERSION'))) return { readable: false, error: 'it holds no database' };
  let stage: string | null = null;
  const engine = new PGLiteEngine();
  try {
    stage = mkdtempSync(join(dirname(backupPath), '.reinit-read-'));
    const copy = join(stage, 'brain.pglite');
    cpSync(backupPath, copy, { recursive: true, mode: constants.COPYFILE_FICLONE, filter: path => !path.endsWith('.gbrain-lock') });
    await engine.connectForRestore({ engine: 'pglite', database_path: copy });
    const rows = await engine.executeRaw<{ row: Record<string, unknown> }>(`SELECT to_jsonb(s) AS row FROM sources s ORDER BY (s.id='default') DESC, s.id`);
    const [tables] = await engine.executeRaw<{ guests: boolean }>(`SELECT to_regclass('guest_sources') IS NOT NULL AS guests`);
    const guests = new Set(tables?.guests ? (await engine.executeRaw<{ source_id: string }>('SELECT source_id FROM guest_sources')).map(r => r.source_id) : []);
    const settings = await engine.executeRaw<{ key: string; value: string }>('SELECT key, value FROM config WHERE key = ANY($1::text[]) AND value IS NOT NULL', [CARRIED_CONFIG_KEYS]);
    const repoPath = settings.find(s => s.key === REPO_PATH_KEY)?.value ?? null;
    const folders: OldFolder[] = [], left_out: LeftOut[] = [];
    for (const { row: raw } of rows) {
      const row = typeof raw === 'string' ? JSON.parse(raw) as Record<string, unknown> : raw;
      const id = String(row.id), config = { ...parseSourceConfig(row.config) };
      const out = leftOut(id, row, config, guests.has(id));
      if (out) { left_out.push(out); continue; }
      const path = (typeof row.local_path === 'string' && row.local_path) || (id === 'default' ? repoPath : null);
      if (!path) { if (id !== 'default') left_out.push({ source_id: id, reason: 'no_folder', message: 'It had no folder: its pages were only in the old brain.' }); continue; }
      if (!isAbsolute(path)) { left_out.push({ source_id: id, reason: 'no_folder', message: `Its folder was stored as the relative path "${path}", which names no fixed place.` }); continue; }
      for (const key of RUN_STATE_KEYS) delete config[key];
      folders.push({ id, name: typeof row.name === 'string' ? row.name : id, path, config,
        contextual_retrieval_mode: typeof row.contextual_retrieval_mode === 'string' ? row.contextual_retrieval_mode : null,
        trust_frontmatter_overrides: row.trust_frontmatter_overrides === true });
    }
    return { readable: true, folders, left_out, settings };
  } catch (error) {
    return { readable: false, error: error instanceof Error ? error.message.split('\n')[0]! : String(error) };
  } finally {
    try { await engine.disconnect(); } catch { /* the copy is deleted next */ }
    if (stage) rmSync(stage, { recursive: true, force: true });
  }
}

/** Registers the old brain's folders and settings in the new brain, in one transaction. */
export async function restoreFolders(engine: BrainEngine, old: Extract<OldBrain, { readable: true }>): Promise<void> {
  await engine.transaction(async tx => {
    for (const { key, value } of old.settings) await tx.setConfig(key, value);
    for (const f of old.folders) await executeRawJsonb(tx, `INSERT INTO sources(id,name,local_path,contextual_retrieval_mode,trust_frontmatter_overrides,config)
      VALUES($1,$2,$3,$4,$5,$6::jsonb) ON CONFLICT(id) DO UPDATE SET name=EXCLUDED.name,local_path=EXCLUDED.local_path,
        contextual_retrieval_mode=EXCLUDED.contextual_retrieval_mode,trust_frontmatter_overrides=EXCLUDED.trust_frontmatter_overrides,config=EXCLUDED.config`,
    [f.id, f.name, f.path, f.contextual_retrieval_mode, f.trust_frontmatter_overrides], [f.config]);
  });
  await ensureOwnerOnlyMarkTriggersAtRun(engine, true);
}

/** Imports one registered folder; a folder that did not import whole is `failed` with the command that tries again. */
export async function importFolder(engine: BrainEngine, folder: OldFolder, json: boolean): Promise<FolderReport> {
  const report = { source_id: folder.id, path: folder.path }, next = `gbrain sync --source ${folder.id}`;
  if (isSyncDisabledConfig(folder.config)) return { ...report, status: 'failed', error: 'sync is turned off for this source, so its pages were not imported', next };
  if (!existsSync(folder.path)) return { ...report, status: 'failed', error: 'the folder does not exist', next: `gbrain sources set-path ${folder.id} <folder>` };
  try {
    const gate = await resolveSingleSyncEmbedPlan(engine, { sourceId: folder.id, local_path: folder.path, config: folder.config, last_commit: null, chunker_version: null },
      { dryRun: false, jsonOut: json, yesFlag: false, full: false, includeGitignored: false, noAutoEmbed: true, noPull: true });
    const defer = gate.stop || gate.autoDeferEmbeds;
    const result = await performSync(engine, { sourceId: folder.id, noPull: true, ...(defer ? { noEmbed: true, embedDeferred: true } : {}) });
    if (syncOutcome(result) === 'synced' && !isFailedPartial(result) && !result.failedFiles) return { ...report, status: 'synced', added: result.added };
    return { ...report, status: 'failed', added: result.added, error: result.reason ?? (result.failedFiles ? `${result.failedFiles} file(s) did not import` : result.status), next };
  } catch (error) {
    return { ...report, status: 'failed', error: error instanceof Error ? error.message.split('\n')[0]! : String(error), next };
  }
}
