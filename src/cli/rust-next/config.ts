/** `gbrain config` for the settings of a rust-next brain, of search, of its request log and of its backups, that are in config.json. Every other key is refused as before. */
import { setCliExitVerdict } from '../../core/cli-force-exit.ts';
import { loadConfig, loadConfigFileOnly, saveConfig } from '../../core/config.ts';
import { mkdirSync } from 'node:fs';
import { opError } from '../../core/ops/contract.ts';
import { BACKUP_SETTINGS, backupSettings, readBackupSetting } from '../../core/rust-next/backup-settings.ts';
import { DEFAULT_MCP_LOG_RETENTION_DAYS } from '../../core/mcp-request-log-retention.ts';
import { givenSettings, readSetting, REQUEST_LOG_DAYS, SEARCH_SETTINGS, searchSettings } from '../../core/rust-next/search-settings.ts';

const IN_EFFECT: Record<string, (k: ReturnType<typeof searchSettings>['knobs']) => unknown> = {
  'search.mode': k => k.resolved_mode, 'search.reranker.enabled': k => k.reranker_enabled, 'search.reranker.model': k => k.reranker_model,
  'search.reranker.top_n_in': k => k.reranker_top_n_in, 'search.reranker.timeout_ms': k => k.reranker_timeout_ms,
  'search.contextual_retrieval': k => k.contextual_retrieval, 'search.contextual_retrieval_disabled': k => k.contextual_retrieval_disabled,
  'context.private_notes': () => true, [REQUEST_LOG_DAYS]: () => DEFAULT_MCP_LOG_RETENTION_DAYS,
};

/** Whether `args` was about one of them, and is done. */
export async function runRustNextConfig(args: string[]): Promise<boolean> {
  const [verb, key, ...rest] = args;
  if (key === undefined || ![...SEARCH_SETTINGS, ...BACKUP_SETTINGS].includes(key) || !['get', 'set', 'unset'].includes(verb!) || (loadConfig()?.engine as string | undefined) !== 'rust-next') return false;
  const config = loadConfigFileOnly()!;
  const flag = rest.find(a => a.startsWith('-'));
  if (flag !== undefined) throw opError('invalid_params', `config ${verb} ${key} doesn't know ${flag}. Nothing was written.`, 'Leave it out.');
  const ofBackups = BACKUP_SETTINGS.includes(key);
  if (verb === 'get') {
    const given = ofBackups ? (config.backup as Record<string, unknown> | undefined)?.[key.slice('backup.'.length)] : givenSettings(config)[key];
    const backups = () => { const { daily, folder } = backupSettings(config, config.database_path!); return key === 'backup.daily' ? daily : folder; };
    console.log(String(given ?? (ofBackups ? backups() : IN_EFFECT[key]!(searchSettings(config).knobs))));
    if (given === undefined) console.error(`[config] ${key} is not set; this is the default.`);
    return true;
  }
  const path = key.split('.');
  const leaf = path.pop()!;
  const root = config as unknown as Record<string, unknown>;
  if (verb === 'unset') {
    const at = path.reduce<Record<string, unknown> | undefined>((o, part) => o?.[part] as Record<string, unknown> | undefined, root);
    const there = at !== undefined && leaf in at;
    if (!there) { console.error(`Config key not found: ${key}`); setCliExitVerdict(1); return true; }
    delete at[leaf];
    saveConfig(config);
    console.log(`Unset ${key}`);
    return true;
  }
  const value = rest[0];
  if (value === undefined) throw opError('invalid_params', `config set ${key} needs a value.`, `Run it as gbrain config set ${key} <value>.`);
  const read = ofBackups ? readBackupSetting(key, value) : readSetting(key, value);
  if ('problem' in read) throw opError('invalid_params', `${read.problem} Nothing was written.`, `Run it again with a valid value, for example gbrain config set ${key} ${read.example}.`);
  // Later it's never made by itself: one that isn't there then is on a disk that was taken away.
  if (key === 'backup.folder') try { mkdirSync(read.value as string, { mode: 0o700 }); } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw opError('config_error', `${read.value} can't be made: ${(e as Error).message}. Nothing was written.`, 'Name a folder in one that is there.');
  }
  const at = path.reduce<Record<string, unknown>>((o, part) => (o[part] ??= {}) as Record<string, unknown>, root);
  at[leaf] = read.value;
  saveConfig(config);
  console.log(`Set ${key} = ${read.value}`);
  return true;
}
