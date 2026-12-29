/** Detach restored execution configuration without deleting memory or history. */
import type { BrainEngine } from '../engine.ts';
import { BULK_CONFIG_EXCLUDED_WHERE } from '../config-snapshot.ts';
import { CANCELLED_BY_RESTORE } from '../persistence/intent-redaction.ts';
import { parseSourceConfig } from '../sources-load.ts';
import { settingsKeptOnRestore, settingsLostOnRestore } from './restored-sources.ts';
import { actingSetting, recordedValue, removedSettingNotice } from './acting-settings.ts';
import { AgentInstallError, checkedRelativePath, confinedPath } from '../agent-install/state.ts';
import { posix, win32 } from 'node:path';

export interface RestoredSource { id: string; local_path: string | null; managed_relative_path: string | null }
export interface RestoreQuarantine {
  sources: Array<{ id: string; local_path: string | null; config: unknown }>;
  settings: Array<{ key: string; value: string }>;
  reconnect: string[];
}

export function relativeBackupPath(root: string, value: string): string | null {
  const windows = /^(?:[a-z]:[\\/]|\\\\[^\\]+\\[^\\]+)/i;
  const paths = windows.test(root) ? win32 : posix;
  if (!paths.isAbsolute(root) || !paths.isAbsolute(value)
    || (paths === win32 && !windows.test(value))
    || [root, value].some(path => /[\x00-\x1f\x7f]/.test(path))
    || paths.dirname(root) === root
    || [root, value].some(path => path.split(paths === win32 ? /[\\/]/ : '/').some(p => p === '.' || p === '..'))) return null;
  const rel = paths.relative(root, value).split(paths.sep).join('/');
  if (!rel) return '';
  try { return checkedRelativePath(rel); } catch { return null; }
}

export function rebaseRestorePath(value: string, originalRoot: string, root: string, managedPaths: readonly string[]): string | null {
  const rel = relativeBackupPath(originalRoot, value);
  if (!rel || !managedPaths.some(p => rel === p || rel.startsWith(p + '/'))) return null;
  return confinedPath(root, rel);
}

/** A source config for the restore record, each number kept as written: JavaScript would round a long integer and drop the zero of 1.10. */
function exactConfig(text: string | null): unknown {
  const json = JSON as unknown as { rawJSON(text: string): unknown; parse(text: string, reviver: (key: string, value: unknown, context: { source?: string }) => unknown): unknown };
  return text === null ? null : json.parse(text, (_key, value, { source }) => typeof value === 'number' && source !== undefined ? json.rawJSON(source) : value);
}

/** Called inside the single restore transaction. Original settings are also
 * retained under an inert DB key, so another full backup preserves the record. */
export async function quarantineRestoredExecution(tx: BrainEngine, options: {
  sources: readonly RestoredSource[]; originalRoot: string; root: string;
  managedPaths: readonly string[]; restoreId: string;
}): Promise<RestoreQuarantine> {
  const inventory: RestoreQuarantine = { sources: [], settings: [], reconnect: [] };
  const rows = await tx.executeRaw<{ id: string; local_path: string | null; config: unknown; config_text: string | null }>('SELECT id, local_path, config, config::text AS config_text FROM sources ORDER BY id');
  const declared = new Map(options.sources.map(s => [s.id, s]));
  if (declared.size !== options.sources.length || rows.length !== declared.size || rows.some(row => !declared.has(row.id) || declared.get(row.id)!.local_path !== row.local_path)) {
    throw new AgentInstallError('invalid_backup', 'Source inventory does not match the archived database.');
  }
  for (const row of rows) {
    const source = declared.get(row.id)!;
    const config = parseSourceConfig(row.config);
    const rebased = source.managed_relative_path ? confinedPath(options.root, source.managed_relative_path) : null;
    // API materializers and managed git clones can recreate missing paths or
    // invoke credential commands. Clearing only local_path is insufficient.
    const external = (row.local_path !== null && rebased === null)
      || typeof config.kind === 'string' || typeof config.remote_url === 'string' || config.managed_clone === true || config.url_clone === true;
    if (external) {
      inventory.sources.push({ id: row.id, local_path: row.local_path, config: exactConfig(row.config_text) });
      const detached = {
        ...(typeof config.federated === 'boolean' ? { federated: config.federated } : {}),
        ...(typeof config.strategy === 'string' ? { strategy: config.strategy } : {}),
        ...(config.qm_scope === true ? { qm_scope: true } : {}),
        ...settingsKeptOnRestore(config),
        syncEnabled: false, restore_detached: options.restoreId,
      };
      await tx.executeRaw('UPDATE sources SET local_path = NULL, config = $1::text::jsonb WHERE id = $2', [JSON.stringify(detached), row.id]);
      const lost = settingsLostOnRestore(config, detached);
      inventory.reconnect.push(`Source ${row.id}: external connector/checkout detached; review its private restore inventory and explicitly reconnect before enabling sync. Automatic sync is off until you run: gbrain sources set-sync ${row.id} on.${
        lost.length ? ` Settings that were not restored: ${lost.join(', ')}; .gbrain/restore-detached.json has them.` : ''}`);
    } else {
      await tx.executeRaw('UPDATE sources SET local_path = $1 WHERE id = $2', [rebased, row.id]);
    }
    if (rebased && source.local_path && !external) {
      const pages = await tx.executeRaw<{ id: number; source_path: string }>('SELECT id, source_path FROM pages WHERE source_id = $1 AND source_path IS NOT NULL', [row.id]);
      let preserved = 0;
      for (const page of pages) {
        const rel = relativeBackupPath(source.local_path, page.source_path);
        // origin-guard-ok: a restore rebases every origin of the source one-to-one onto the new root, so it creates no twin
        if (rel) await tx.executeRaw('UPDATE pages SET source_path = $1 WHERE id = $2', [confinedPath(rebased, rel), page.id]);
        else if (posix.isAbsolute(page.source_path) || win32.isAbsolute(page.source_path)) preserved++;
      }
      if (preserved) inventory.reconnect.push(`Source ${row.id}: ${preserved} legacy absolute page origins were preserved unchanged because they could not be safely rebased; review before syncing. Remembered text is unchanged.`);
    }
  }

  const settings = await tx.executeRaw<{ key: string; value: string }>(`SELECT key, value FROM config WHERE ${BULK_CONFIG_EXCLUDED_WHERE}`);
  const paths = new Set(['sync.repo_path', 'mcp.skills_dir', 'dream.synthesize.session_corpus_dir', 'dream.synthesize.meeting_transcripts_dir']);
  for (const setting of settings) {
    let next: string | null | undefined;
    if (/^connectors\.[^.]+\.auto_sync$/.test(setting.key)
      || /^autopilot\..+\.enabled$/.test(setting.key)) next = 'false';
    if (paths.has(setting.key)) next = rebaseRestorePath(setting.value, options.originalRoot, options.root, options.managedPaths);
    if (setting.key === 'storage') next = null; // file-plane managed local storage is restored separately
    const acting = actingSetting(setting.key, setting.value);
    if (acting) next = acting.limits?.(setting.value) ?? null;
    if (next === undefined || next === setting.value) continue;
    inventory.settings.push(acting ? { ...setting, value: recordedValue(acting, setting.value) } : setting);
    if (next === null) await tx.executeRaw('DELETE FROM config WHERE key = $1', [setting.key]);
    else await tx.executeRaw('UPDATE config SET value = $1 WHERE key = $2', [next, setting.key]);
    inventory.reconnect.push(acting ? removedSettingNotice(acting, setting.key, setting.value) : `Database setting ${setting.key}: ${next === null ? 'detached' : paths.has(setting.key) ? 'rebased to restored managed files' : 'disabled'}; prior value retained in the private restore inventory.`);
  }
  // settings_kept tells this restore from the earlier ones that dropped the settings of settingsKeptOnRestore.
  await tx.executeRaw('INSERT INTO config (key, value) VALUES ($1, $2)', [`restore.${options.restoreId}.detached_execution`, JSON.stringify({ ...inventory, settings_kept: true })]);
  return inventory;
}

/** A save the lost brain had accepted but not finished, with the text it carried. */
export interface CancelledSave { request_id: string; operation: string; source_id: string; slug: string; accepted_at: string; intent: Record<string, unknown> }

/**
 * The saves this restore cancelled (shared-skills/restore.ts) at `since`, its own transaction's time. They are in no page
 * and no file, and the receipt drops their text after 30 days, so the restore names them and keeps the text in its private
 * inventory. The imports of a sync are left out: their text is in the source's files. A save that something purged after
 * the backup may concern has no text any more (belief/purge-mirror.ts), and is only counted.
 */
export async function savesCancelledByRestore(engine: Pick<BrainEngine, 'executeRaw'>, since: string): Promise<{ saves: CancelledSave[]; notices: string[] }> {
  const rows = await engine.executeRaw<Omit<CancelledSave, 'intent'> & { intent: CancelledSave['intent'] | null }>(`SELECT request_id::text AS request_id, operation, source_id, slug, created_at::text AS accepted_at, intent FROM persistence_requests
    WHERE ${CANCELLED_BY_RESTORE} AND completed_at>=$1::timestamptz AND operation<>'submit_job' AND COALESCE(intent->>'kind','') NOT LIKE 'managed%' ORDER BY sequence`, [since]);
  const saves = rows.filter((row): row is CancelledSave => row.intent !== null), purged = rows.length - saves.length;
  const named = saves.slice(0, 10).map(save => `${save.operation} ${save.slug} in source ${save.source_id}`).join(', ');
  return { saves, notices: [
    ...saves.length ? [`${saves.length} save(s) had been accepted but not finished when the backup was made, so no page has them: ${named}${saves.length > 10 ? ` and ${saves.length - 10} more` : ''}. Their text is in .gbrain/restore-detached.json under unfinished_saves. Save them again if you still want them.`] : [],
    ...purged ? [`${purged} more save(s) had not finished when the backup was made. Their text was not brought back, because something purged after the backup may have been in them.`] : [],
  ] };
}
