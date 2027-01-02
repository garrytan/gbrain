import { execFileSync } from 'node:child_process';
import { chmodSync, statSync } from 'node:fs';
import { systemCall } from '../../src/core/custody/libc.ts';

const NAME = (folder: boolean) => folder ? 'system.posix_acl_default' : 'system.posix_acl_access';
/** One more user may read. */
function oneMore(mine: number): Buffer {
  const entries = [[1, 6, -1], [2, 4, 65534], [4, 0, -1], [0x10, 4, -1], [0x20, 0, -1]], bytes = Buffer.alloc(4 + entries.length * 8);
  bytes.writeUInt32LE(2, 0);
  entries.forEach(([tag, may, who], i) => { bytes.writeUInt16LE(tag!, 4 + i * 8); bytes.writeUInt16LE(tag === 1 ? mine : may!, 6 + i * 8); bytes.writeInt32LE(who!, 8 + i * 8); });
  return bytes;
}
function rulesOf(path: string): string {
  if (process.platform === 'darwin') return execFileSync('/bin/ls', ['-led', path], { encoding: 'utf8' }).split('\n').slice(1).join('\n').trim();
  const bytes = Buffer.alloc(65_536), { result } = systemCall('getxattr', ['ptr', 'ptr', 'ptr', 'u64'], 'i64')!(path, NAME(false), bytes, bytes.length);
  return result > 0 ? bytes.subarray(0, result).toString('hex') : '';
}
/** Who may use a file, as the system says. */
export const accessOf = (path: string) => `${(statSync(path).mode & 0o7777).toString(8)} ${rulesOf(path)}`.trim();
/** Only its owner and one other user may open the file; in a folder, that goes for new files. Where the disk has no such rules, the file is 0600. */
export function limitAccess(path: string): string {
  const folder = statSync(path).isDirectory();
  if (!folder) chmodSync(path, 0o600);
  if (process.platform === 'darwin') execFileSync('/bin/chmod', ['+a', `everyone allow read${folder ? ',file_inherit' : ''}`, path]);
  else { const rules = oneMore(folder ? 7 : 6); systemCall('setxattr', ['ptr', 'ptr', 'ptr', 'u64', 'i32'])!(path, NAME(folder), rules, rules.length, 0); }
  return accessOf(path);
}
