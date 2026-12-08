/**
 * A skill folder's content identity (skill loop v2): one SHA-256 over every
 * regular file's path, executable bit and bytes, and every symlink's target,
 * walked in sorted order, depth 4, skipping dot entries, node_modules and the
 * top-level skillopt/ (optimizer history). The skill save log stamps it on each
 * finished save (tree_sha256), and observed capture compares it with the live
 * folder, so a helper-file edit counts as a change and a save gbrain itself
 * recorded is never observed again. treeStat lists the folder by stat alone
 * (size, mtime, ctime and inode, so a write that restores the mtime still
 * counts) so an unchanged folder is never read; treeHash reads it. Bounded: 512 entries
 * and 16 MB read, past which the identity covers what was seen plus a marker.
 * Engine-free and a leaf: it imports only node:.
 */
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, readlinkSync, type Stats } from 'node:fs';
import { join } from 'node:path';

const MAX_DEPTH = 4, MAX_ENTRIES = 512, MAX_BYTES = 16 * 1024 * 1024;

interface TreeEntry { rel: string; link: string | null; size: number; mtimeMs: number; ctimeMs: number; ino: number; exec: boolean }
export interface TreeStat { entries: TreeEntry[]; truncated: boolean; stat_key: string }

/** The folder's files and symlinks by stat alone, and a key that moves when any of them changes. */
export function treeStat(dir: string): TreeStat {
  const entries: TreeEntry[] = [];
  let truncated = false;
  const walk = (rel: string, depth: number) => {
    let names: string[];
    try { names = readdirSync(join(dir, rel)).sort(); } catch { truncated = true; return; }
    for (const name of names) {
      if (name.startsWith('.') || name === 'node_modules' || (!rel && name === 'skillopt')) continue;
      if (entries.length >= MAX_ENTRIES) { truncated = true; return; }
      const r = rel ? rel + '/' + name : name;
      let st: Stats;
      try { st = lstatSync(join(dir, r)); } catch { truncated = true; continue; }
      if (st.isSymbolicLink()) {
        let link = '';
        try { link = readlinkSync(join(dir, r)); } catch { truncated = true; }
        entries.push({ rel: r, link, size: 0, mtimeMs: 0, ctimeMs: 0, ino: 0, exec: false });
      } else if (st.isFile()) entries.push({ rel: r, link: null, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, ino: st.ino, exec: (st.mode & 0o100) !== 0 });
      else if (st.isDirectory()) { if (depth < MAX_DEPTH) walk(r, depth + 1); else truncated = true; }
    }
  };
  walk('', 1);
  const key = createHash('sha256');
  for (const e of entries) key.update(e.rel + '\0' + (e.link ?? '') + '\0' + e.size + '\0' + e.mtimeMs + '\0' + e.ctimeMs + '\0' + e.ino + '\0' + (e.exec ? 1 : 0) + '\n');
  return { entries, truncated, stat_key: key.update(truncated ? 't' : '').digest('hex') };
}

/** The content identity of what treeStat listed. */
export function treeHash(dir: string, stat: TreeStat): string {
  const h = createHash('sha256');
  let read = 0;
  let truncated = stat.truncated;
  for (const e of stat.entries) {
    if (e.link !== null) { h.update('l\0' + e.rel + '\0' + e.link + '\n'); continue; }
    let sum = 'unread:' + e.size;
    if (read + e.size <= MAX_BYTES) {
      try { sum = createHash('sha256').update(readFileSync(join(dir, e.rel))).digest('hex'); read += e.size; } catch { truncated = true; }
    } else truncated = true;
    h.update('f\0' + e.rel + '\0' + (e.exec ? 1 : 0) + '\0' + sum + '\n');
  }
  return h.update(truncated ? 'truncated' : '').digest('hex');
}

export const treeFingerprint = (dir: string): string => treeHash(dir, treeStat(dir));
