/**
 * The local undo ring for live skills: every version gbrain puts live (and
 * the live copy it replaces or is asked to keep) is stored by content under
 * GBRAIN_HOME/.gbrain/skill-versions/<name>/ (0700), outside every folder a
 * harness loads, so gbrain skills undo works with or without gskills or git.
 * index.jsonl lists the versions oldest first; blobs/<sha256> holds each file
 * once. Bounded per skill folder: the newest VERSIONS_KEEP distinct versions,
 * and none older than VERSIONS_MAX_AGE_DAYS except the newest two. A version's
 * identity (versionHash) covers each file's bytes and executable bit. Engine-free.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { flushDirectory } from '../fs-durable.ts';
import { acquireNativeLockSync } from '../persistence/native-lock.ts';
import { writeFileDurable } from './resolver/fsutil.ts';
import { resolverHome } from './resolver/paths.ts';
import { inventoryHash, isOptimizerPath, skillInventory, SkillCheckError, versionHash, withModes } from './check.ts';

export const VERSIONS_KEEP = 20;
export const VERSIONS_MAX_AGE_DAYS = 90;
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

export type VersionEvent = 'activated' | 'evolve-base' | 'restored' | 'hand-edit' | 'retired';
export interface VersionFile { path: string; sha256: string; bytes: number; mode: number }
/** legacy_id: the content-only id a build before execute bits joined the identity stored for this version, kept so its evolve drafts still match. */
export interface VersionEntry { at: string; event: VersionEvent; dir: string; inventory_sha256: string; skill_md_sha256: string | null; files: VersionFile[]; restored_from?: string; legacy_id?: string }

export const versionsRoot = (env: NodeJS.ProcessEnv) => join(resolverHome(env), 'skill-versions');
const ringDir = (name: string, env: NodeJS.ProcessEnv) => {
  if (!NAME_RE.test(name)) throw new SkillCheckError('skill_version_not_found', '"' + name + '" is not a skill name (lowercase letters, digits and dashes).', 'Pass the skill\'s folder name, for example gbrain skills versions weekly-report.');
  return join(versionsRoot(env), name);
};

/** Every recorded version of the skill, oldest first, each named by the identity of its stored files; a damaged line, or one whose stored id no longer matches its file list, is skipped. */
export function readVersions(name: string, env: NodeJS.ProcessEnv): VersionEntry[] {
  const p = join(ringDir(name, env), 'index.jsonl');
  if (!existsSync(p)) return [];
  return readFileSync(p, 'utf8').split('\n').flatMap(l => {
    try {
      const { legacy_id: _, ...e } = JSON.parse(l) as VersionEntry;
      if (typeof e.inventory_sha256 !== 'string' || !Array.isArray(e.files)) return [];
      const id = versionHash(e.files);
      if (e.inventory_sha256 === id) return [e];
      return e.inventory_sha256 === inventoryHash(e.files) ? [{ ...e, inventory_sha256: id, legacy_id: e.inventory_sha256 }] : [];
    } catch { return []; }
  });
}

/** The versions kept, counted per skill folder (one name can be live in several harness folders), in their original order. */
export function pruneVersions(entries: readonly VersionEntry[], now: Date): VersionEntry[] {
  const kept = new Set<VersionEntry>();
  for (const dir of new Set(entries.map(e => e.dir))) for (const e of pruneFolder(entries.filter(e => e.dir === dir), now)) kept.add(e);
  return entries.filter(e => kept.has(e));
}

/** One folder's versions kept: the newest VERSIONS_KEEP distinct ones (the newest five entries of each), none older than the age limit except the newest entry of the two newest versions, so the copy a write just replaced stays. */
function pruneFolder(entries: readonly VersionEntry[], now: Date): VersionEntry[] {
  const minAt = now.getTime() - VERSIONS_MAX_AGE_DAYS * 86_400_000;
  const kept = new Set<string>();
  for (const e of [...entries].reverse()) if (kept.size < VERSIONS_KEEP) kept.add(e.inventory_sha256);
  const exempt: number[] = [];
  for (let i = entries.length - 1; i >= 0 && exempt.length < 2; i--) if (!exempt.some(j => entries[j].inventory_sha256 === entries[i].inventory_sha256)) exempt.push(i);
  const seen = new Map<string, number>();
  return entries.filter((e, i) => exempt.includes(i) || (kept.has(e.inventory_sha256) && Date.parse(e.at) >= minAt))
    .reverse().filter(e => { const n = (seen.get(e.inventory_sha256) ?? 0) + 1; seen.set(e.inventory_sha256, n); return n <= 5; }).reverse();
}

/**
 * The version plain undo puts back: the history read as a stack, where a restore
 * moves back down to the version it restored. A live copy that is not the top
 * (a hand edit) gets the top; otherwise the one below it.
 */
export function undoTarget(entries: readonly VersionEntry[], live: string | null): VersionEntry | undefined {
  const stack: VersionEntry[] = [];
  for (const e of entries) {
    const k = e.event === 'restored' ? stack.map(s => s.inventory_sha256).lastIndexOf(e.inventory_sha256) : -1;
    if (k >= 0) { stack.length = k + 1; stack[k] = e; continue; }
    if (stack.at(-1)?.inventory_sha256 === e.inventory_sha256) stack[stack.length - 1] = e;
    else stack.push(e);
  }
  return stack.at(-1)?.inventory_sha256 !== live ? stack.at(-1) : stack.at(-2);
}

/** Hold the skill's write lock while one gbrain checks the live copy, replaces it and records the write; a second writer waits, then refuses with a retryable code. */
export function lockSkill(name: string, env: NodeJS.ProcessEnv): { release(): void } {
  const lock = acquireNativeLockSync(join(ringDir(name, env), '.place.lock'), { timeoutMs: 2000 });
  if (!lock) throw new SkillCheckError('skill_busy', 'Another gbrain is changing ' + name + ' right now.', 'Run the command again in a few seconds.');
  return lock;
}

/** Store the folder's current files as one version (the event says why) and return its entry once every stored file and the index are on disk (fsynced), so a caller may then remove the live folder. */
export function snapshotSkill(name: string, liveDir: string, event: VersionEvent, env: NodeJS.ProcessEnv, extra: { restored_from?: string; now?: Date } = {}): VersionEntry {
  const ring = ringDir(name, env);
  const inv = skillInventory(liveDir, { live: true });
  if (inv.lint.some(l => l.level === 'error' && l.code !== 'skill_file_unscannable')) throw new SkillCheckError('skill_activate_conflict', liveDir + ' holds a symlink or more files than a skill may, so gbrain cannot keep a copy of it.', 'Fix what gbrain skills check ' + liveDir + ' --json lists under lint, then run the command again.');
  mkdirSync(join(ring, 'blobs'), { recursive: true, mode: 0o700 });
  const lock = acquireNativeLockSync(join(ring, '.lock'), { timeoutMs: 5000 });
  if (!lock) throw new SkillCheckError('skill_busy', 'Another gbrain is writing the undo history of ' + name + '.', 'Run the command again in a few seconds.');
  try {
    const files = withModes(liveDir, inv.files.filter(f => !isOptimizerPath(f.path)));
    for (const f of files) {
      const blob = join(ring, 'blobs', f.sha256);
      if (!existsSync(blob)) writeFileDurable(blob, inv.contents.get(f.path)!);
    }
    const entry: VersionEntry = {
      at: (extra.now ?? new Date()).toISOString(), event, dir: liveDir, inventory_sha256: versionHash(files),
      skill_md_sha256: files.find(f => f.path === 'SKILL.md')?.sha256 ?? null,
      files,
      ...(extra.restored_from ? { restored_from: extra.restored_from } : {}),
    };
    const kept = pruneVersions([...readVersions(name, env), entry], extra.now ?? new Date());
    writeFileDurable(join(ring, 'index.jsonl'), kept.map(({ legacy_id, ...e }) => JSON.stringify(legacy_id ? { ...e, inventory_sha256: legacy_id } : e) + '\n').join(''));
    const used = new Set(kept.flatMap(e => e.files.map(f => f.sha256)));
    for (const b of readdirSync(join(ring, 'blobs'))) if (!used.has(b)) rmSync(join(ring, 'blobs', b), { force: true });
    for (let d = join(ring, 'blobs'); d.startsWith(resolverHome(env)); d = dirname(d)) flushDirectory(d);
    return entry;
  } finally {
    lock.release();
  }
}

/** A version's files, read back and checked against their hashes. */
export function versionFiles(name: string, entry: VersionEntry, env: NodeJS.ProcessEnv): { path: string; data: Buffer; mode: number }[] {
  const ring = ringDir(name, env);
  return entry.files.map(f => {
    const blob = join(ring, 'blobs', f.sha256);
    const data = existsSync(blob) ? readFileSync(blob) : null;
    if (!data || createHash('sha256').update(data).digest('hex') !== f.sha256) throw new SkillCheckError('skill_version_not_found', 'The stored copy of ' + f.path + ' in version ' + entry.inventory_sha256.slice(0, 12) + ' of ' + name + ' is missing or damaged.', 'Pick another version from gbrain skills versions ' + name + '.');
    return { path: f.path, data, mode: f.mode & 0o777 };
  });
}
