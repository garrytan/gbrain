/**
 * What a full backup says about the files gbrain keeps beside its database: the brain's own schema packs travel with it, the
 * key of the secret store and the chat apps' messages do not and are named.
 *
 * The packs are in the archive's inventory, not among its files, so an older gbrain still restores the archive.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AgentInstallError, privateWrite } from '../agent-install/state.ts';
import type { BrainEngine } from '../engine.ts';
import { isValidPackName } from '../schema-pack/bundled.ts';

export interface ArchivedSchemaPack { name: string; file: string; content: string }

/** In the order the active-pack loader looks for them. */
const PACK_FILES = ['pack.yaml', 'pack.yml', 'pack.json'];
/** For all packs together, as the inventory holds them. */
export const SCHEMA_PACKS_MAX_BYTES = 4 * 1024 * 1024;

const missed = (name: string, why: string): string => `Schema pack ${name} is not included, because it ${why}. Copy .gbrain/schema-packs/${name} to the restored brain yourself.`;

export function collectSchemaPacks(home: string): { packs: ArchivedSchemaPack[]; omitted: string[] } {
  const dir = join(home, 'schema-packs'), packs: ArchivedSchemaPack[] = [], omitted: string[] = [];
  if (!existsSync(dir)) return { packs, omitted };
  let names: string[];
  try { names = readdirSync(dir).filter(isValidPackName).sort(); }
  catch { return { packs, omitted: ['The schema packs are not included, because .gbrain/schema-packs cannot be read. Copy it to the restored brain yourself.'] }; }
  let room = SCHEMA_PACKS_MAX_BYTES;
  for (const name of names) {
    const file = PACK_FILES.find(candidate => existsSync(join(dir, name, candidate)));
    if (!file) continue;
    let pack: ArchivedSchemaPack;
    try { pack = { name, file, content: readFileSync(join(dir, name, file), 'utf8') }; }
    catch { omitted.push(missed(name, 'cannot be read')); continue; }
    const size = Buffer.byteLength(JSON.stringify(pack));
    if (size > room) { omitted.push(missed(name, 'is too large')); continue; }
    room -= size;
    packs.push(pack);
  }
  return { packs, omitted };
}

/** The packs of an archive. One made before packs were archived has none. */
export function checkedSchemaPacks(archived: unknown): ArchivedSchemaPack[] {
  if (archived === undefined) return [];
  const valid = (pack: ArchivedSchemaPack | null): boolean => !!pack && typeof pack.name === 'string' && isValidPackName(pack.name) && PACK_FILES.includes(pack.file) && typeof pack.content === 'string';
  if (!Array.isArray(archived) || !archived.every(valid)) throw new AgentInstallError('invalid_backup', 'Invalid schema pack inventory in backup.');
  return archived as ArchivedSchemaPack[];
}

export function restoreSchemaPacks(home: string, packs: readonly ArchivedSchemaPack[]): void {
  for (const pack of packs) privateWrite(join(home, 'schema-packs', pack.name, pack.file), pack.content);
}

/**
 * The database holds the sealed originals of the secret store, but their key never enters a backup (docs/guides/secret-store.md),
 * and originals that a push has just redacted wait in a folder beside it.
 */
export async function secretStoreLeftOut(engine: Pick<BrainEngine, 'executeRaw'>, home: string): Promise<string[]> {
  const [table] = await engine.executeRaw<{ present: boolean }>("SELECT to_regclass('public.secret_store') IS NOT NULL AS present");
  const keys = table?.present
    ? await engine.executeRaw<{ key_id: string; entries: string }>('SELECT key_id, count(*)::text AS entries FROM secret_store GROUP BY key_id ORDER BY key_id') : [];
  const spool = join(home, 'secret-store', 'spool');
  const waiting = existsSync(spool) ? readdirSync(spool).filter(name => /^ss_[0-9a-f]{12}\.json$/.test(name)).length : 0;
  return [
    ...keys.map(k => `The secret store key ${k.key_id} is not included. This backup holds ${k.entries} redacted original(s) that only this key opens. Keep a copy of it apart from the backup with gbrain secrets key export --out FILE --passphrase-stdin, and after a restore run gbrain secrets key import FILE --passphrase-stdin.`),
    ...(waiting ? [`${waiting} redacted original(s) are not included, because they still wait in .gbrain/secret-store/spool. The next maintenance pass moves them into the database. Make another backup after it.`] : []),
  ];
}

/** Messages of chat apps that are on no page yet, and what tells them from saved ones, are in a file of each app on this machine. */
export function chatMessagesLeftOut(home: string): string[] {
  const dir = join(home, 'messages');
  const files = existsSync(dir) ? readdirSync(dir).filter(name => existsSync(join(dir, name, 'queue.sqlite'))).sort().map(name => `.gbrain/messages/${name}/queue.sqlite`) : [];
  return files.map(file => `${file} is not included. Messages that are on no page yet, such as those of groups you haven't written in, are only there. Keep a copy from the same moment with this backup: sqlite3 ${file} ".backup COPY". After a restore, stop gbrain and bring it back before it starts: sqlite3 ${file} ".restore COPY".`);
}
