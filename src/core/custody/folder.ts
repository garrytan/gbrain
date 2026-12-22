/**
 * Reading a gbrain folder without trusting its record. A backup program that copies files one by one can save `state.json`
 * from one moment and the encrypted files from another. Each file proves itself with the recovery key, but nothing proves
 * whose set it is, so everything found here is unverified. The record only tells what should have been here.
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { OpenedBundle, OpenedEntry } from './bundle.ts';
import { DocumentError, readDocument } from './document.ts';
import { authKeyOf, EnvelopeError, openEnvelope, sealedDigest } from './envelope.ts';
import { invalid } from './errors.ts';
import type { OpenKey } from './keys.ts';
import { isState } from './state.ts';
import type { CustodyState } from './types.ts';

/** Well above the largest credential file gbrain writes, so nothing unrelated is read into memory. */
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_NAMED = 100;
export const isFolder = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
const names = (folder: string): string[] => isFolder(folder) ? readdirSync(folder).sort() : [];

export interface Unreadable { file: string; reason: 'wrong_key' | 'damaged' | 'not_a_regular_file' | 'too_large' | 'two_contents' }
/** Something that the folder's own record names and that was not found, or that a restore cannot bring along. */
export interface Missing { kind: 'version' | 'draft' | 'kept_backup'; id: string; version_id: string | null }

const custodyIn = (folder: string): string => isFolder(join(folder, 'versions')) ? folder : join(folder, 'custody');

/** Every encrypted file, with the id or version that its own name promises. The ones in use come first. */
function filesIn(folder: string): Array<{ path: string; id: string | null; version: string | null }> {
  const custody = custodyIn(folder);
  const inUse = [folder, join(folder, 'creds')];
  const staging = [...inUse.flatMap(at => names(at).filter(name => name.startsWith('.staged-')).map(name => join(at, name))), ...names(join(custody, 'staged')).map(name => join(custody, 'staged', name))];
  return [
    ...inUse.flatMap(at => names(at).filter(name => name.endsWith('.yaml.age')).map(name => ({ path: join(at, name), id: name.slice(0, -'.yaml.age'.length), version: null }))),
    ...staging.flatMap(at => names(at).map(name => ({ path: join(at, name), id: null, version: null }))),
    ...names(join(custody, 'versions')).map(name => ({ path: join(custody, 'versions', name), id: null, version: name.replace(/\.age$/, '') })),
  ];
}

/** Reads through one descriptor, so a link put in its place meanwhile is never followed. */
function readRegular(path: string): Buffer | 'not_a_regular_file' | 'too_large' {
  let fd: number;
  try { if (!lstatSync(path).isFile()) return 'not_a_regular_file'; fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if (['ELOOP', 'ENOENT', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) return 'not_a_regular_file'; throw error; }
  try { const stat = fstatSync(fd); return !stat.isFile() ? 'not_a_regular_file' : stat.size > MAX_FILE_BYTES ? 'too_large' : readFileSync(fd); }
  finally { closeSync(fd); }
}

function recordIn(folder: string): CustodyState | null {
  const path = join(custodyIn(folder), 'state.json');
  try {
    if (!lstatSync(path).isFile()) return null;
    const state: unknown = JSON.parse(readFileSync(path, 'utf8'));
    return isState(state) ? state : null;
  } catch { return null; }
}

export async function openFolder(folder: string, key: OpenKey): Promise<OpenedBundle> {
  const authKey = authKeyOf(key.identity);
  const unreadable: Unreadable[] = [];
  const found = new Map<string, OpenedEntry & { inUse: boolean }>();
  const files = filesIn(folder);
  if (files.length === 0) throw invalid('That folder holds no encrypted credentials.', { next: 'Name the copied .gbrain folder itself, the one that holds creds and custody.', detail: { field: 'file' } });
  for (const { path, id, version } of files) {
    const read = async (): Promise<Unreadable['reason'] | null> => {
      const sealed = readRegular(path);
      if (!Buffer.isBuffer(sealed)) return sealed;
      const document = readDocument((await openEnvelope('credential', sealed, authKey, key.identity)).toString('utf8'), id);
      const { meta } = document;
      if (!meta || meta.size !== (document.value?.length ?? 0) || (version ?? meta.version_id) !== meta.version_id) return 'damaged';
      const same = found.get(meta.version_id);
      if (same) { if (same.document.text !== document.text) return 'two_contents'; same.digests.push(sealedDigest(sealed)); return null; }
      const from = { status: 'unverified' as const, bundle_id: null, bundle_sha256: null, source_origin_id: null, bundle_created_at: null, at: meta.updated_at };
      found.set(meta.version_id, { entry: { id: document.descriptor.id, version_id: meta.version_id, role: 'previous', from, sealed_b64: '' }, document, digests: [sealedDigest(sealed)], inUse: id !== null });
      return null;
    };
    const reason = await read().catch((error: unknown) => {
      if (error instanceof DocumentError || error instanceof EnvelopeError) return error.reason === 'wrong_key' ? 'wrong_key' as const : 'damaged' as const;
      throw error;
    });
    if (reason) unreadable.push({ file: relative(folder, path), reason });
    if (reason === 'two_contents') found.delete(version!);
  }
  if (found.size === 0 && unreadable.some(item => item.reason === 'wrong_key')) {
    throw invalid(`The key ${key.id} opens none of the files in that folder.`, { reason: 'wrong_key', next: 'Try another saved recovery key. A folder copied while the key was being changed can need the older one.', detail: { field: 'recovery_key' } });
  }
  const record = recordIn(folder);
  const missing: Missing[] = record ? [
    ...[...record.credentials.flatMap(entry => [entry.current, ...entry.previous]), ...record.unverified].filter(item => !found.has(item.version_id)).map(item => ({ kind: 'version' as const, id: item.id, version_id: item.version_id })),
    ...record.drafts.map(draft => ({ kind: 'draft' as const, id: draft.id, version_id: null })),
  ] : [];
  for (const name of names(join(folder, 'custody-pending'))) missing.push({ kind: 'kept_backup', id: name.replace(/\.age$/, ''), version_id: null });
  // The one in use is only known when the record and the files agree about it. Otherwise the owner chooses.
  const current = new Set(record?.credentials.map(entry => entry.current.version_id));
  for (const item of found.values()) if (item.inUse && current.has(item.entry.version_id)) item.entry.role = 'current';
  const newestFirst = (item: OpenedEntry & { inUse: boolean }): string => `${item.inUse ? 1 : 0}${item.document.meta!.updated_at}`;
  const entries = [...found.values()].sort((a, b) => a.entry.id === b.entry.id ? (newestFirst(a) < newestFirst(b) ? 1 : -1) : a.entry.id < b.entry.id ? -1 : 1);
  return {
    body: { version: 1, bundle_id: null, recovery_id: key.id, created_at: null, origin_id: null, partial: unreadable.length + missing.length > 0, omitted: [], excluded: [], entries: entries.map(item => item.entry), reconnect: { creds_sign_ins: 0 } },
    sha256: sealedDigest(Buffer.from(JSON.stringify(entries.map(item => item.digests)))), entries,
    folder: { unreadable: unreadable.slice(0, MAX_NAMED), unreadable_total: unreadable.length, missing, record_read: record !== null, excluded: record ? [...record.credentials.flatMap(entry => [entry.current, ...entry.previous]), ...record.unverified].filter(item => item.excluded).map(item => item.id) : [] },
  };
}
