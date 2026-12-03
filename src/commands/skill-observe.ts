/**
 * Observed capture (skill loop v2): skills written by hand or by another tool
 * in the folders a harness loads are recorded in the skill save log too, with
 * saver observed, so the log (and gskills, which reads it) keeps every version
 * and not only the saves GBrain's own commands make.
 *
 * Folders: per harness (claude-code, codex), its own user skill folders plus
 * skills.resolver.per_harness.<h>.dirs. A skill is a real folder (a symlink is
 * a skill another installer manages, and is skipped) holding a SKILL.md. Each
 * one's content identity (tree-fingerprint.ts) is compared with the newest
 * finished save the log holds for that folder (its tree_sha256), else with this
 * capture's own state (<home>/skill-observe/state.json, which also keeps a stat
 * key so an unchanged folder is never read). A difference is logged once as
 * created, updated or deleted: a net change seen at capture time, not each
 * save. The first capture of a folder records what is there without logging
 * it. A folder whose newest record is a pending save in the last hour is left
 * alone (a save is in progress). One capture runs at a time (a second returns
 * busy), and a change is logged under the skill's own write lock, so a save
 * GBrain makes and two session starts never log the same change twice.
 * Metadata only. Engine-free; needs no brain, key or repository.
 *
 * Callers: the hook lane's SessionStart (a detached gbrain skills saves
 * --refresh) and gbrain skills saves --refresh.
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { acquireNativeLockSync } from '../core/persistence/native-lock.ts';
import { ownSkillDirs } from '../core/skills/candidates.ts';
import { configuredSkillDirs, readResolverSection } from '../core/skills/resolver/config.ts';
import { writeFileDurable } from '../core/skills/resolver/fsutil.ts';
import { resolverHome } from '../core/skills/resolver/paths.ts';
import { treeFingerprint, treeHash, treeStat } from '../core/skills/tree-fingerprint.ts';
import { lockSkill } from '../core/skills/versions.ts';
import { startSaveHooksBatch } from '../core/skills/save-hooks.ts';
import { readSaves, recordSkillSave, type SaveRecord } from './skill-save-log.ts';

export const OBSERVE_HARNESSES = ['claude-code', 'codex'] as const;
export type ObserveHarness = typeof OBSERVE_HARNESSES[number];
const SKILLS_PER_ROOT_MAX = 512, STATE_SKILLS_MAX = 8192;
const PENDING_FRESH_MS = 3_600_000;
const FOLDER_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const LOCK_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

interface SkillState { tree: string; stat_key: string }
interface ObserveState { skill_observe: 1; roots: Record<string, string>; skills: Record<string, SkillState> }
export interface ObserveRoot { dir: string; harness: ObserveHarness; status: 'scanned' | 'first_seen' | 'missing' | 'unreadable'; skills: number }
export interface ObserveResult { schema_version: 1; status: 'complete' | 'partial' | 'busy'; roots: ObserveRoot[]; logged: Array<{ event: string; skill: string; dir: string; cursor: string }>; skipped: Array<{ dir: string; reason: string }> }

const stateFile = (env: NodeJS.ProcessEnv) => join(resolverHome(env), 'skill-observe', 'state.json');

function readState(env: NodeJS.ProcessEnv): ObserveState {
  try {
    const s = JSON.parse(readFileSync(stateFile(env), 'utf8')) as ObserveState;
    if (s?.skill_observe === 1 && s.roots && typeof s.roots === 'object' && s.skills && typeof s.skills === 'object') return s;
  } catch { /* silent-read-ok: no state, or a damaged one, starts over: each folder's first capture records what is there without logging it */ }
  return { skill_observe: 1, roots: {}, skills: {} };
}

const real = (d: string) => { try { return realpathSync(d); } catch { return resolve(d); /* silent-read-ok: a folder that does not exist is compared by its path */ } };

/** The folders each harness loads skills from, deduplicated by real path. */
export function observedRoots(harnesses: readonly ObserveHarness[], env: NodeJS.ProcessEnv): Array<{ dir: string; harness: ObserveHarness }> {
  const section = readResolverSection(resolverHome(env));
  const seen = new Set<string>();
  const out: Array<{ dir: string; harness: ObserveHarness }> = [];
  for (const harness of harnesses) {
    let extra: string[] = [];
    try { extra = configuredSkillDirs(section, harness); } catch { /* silent-read-ok: an invalid dirs value adds no folder; gbrain doctor reports the setting */ }
    for (const d of [...ownSkillDirs(harness, env), ...extra]) {
      const dir = real(d);
      if (seen.has(dir)) continue;
      seen.add(dir);
      out.push({ dir, harness });
    }
  }
  return out;
}

/** The newest record per folder, among everything the log retains. */
function newestRecords(env: NodeJS.ProcessEnv): Map<string, SaveRecord> {
  const newest = new Map<string, SaveRecord>();
  let after: string | undefined;
  for (;;) {
    const page = readSaves({ after, limit: 1000, env });
    for (const s of page.saves) newest.set(s.dir, s);
    if (page.saves.length < 1000 || page.next_cursor === after) return newest;
    after = page.next_cursor;
  }
}

const isFinished = (r: SaveRecord | undefined) => !!r && r.event !== 'pending';
const freshPending = (r: SaveRecord | undefined, now: Date) => r?.event === 'pending' && now.getTime() - Date.parse(r.at) < PENDING_FRESH_MS;

/** Record what changed in the observed folders since the last capture. Throws only for an unreadable save log. */
export function observeSkills(opts: { harnesses?: readonly ObserveHarness[]; env?: NodeJS.ProcessEnv; now?: Date } = {}): ObserveResult {
  const env = opts.env ?? process.env;
  const now = opts.now ?? new Date();
  const roots = observedRoots(opts.harnesses ?? OBSERVE_HARNESSES, env);
  const result: ObserveResult = { schema_version: 1, status: 'complete', roots: [], logged: [], skipped: [] };
  mkdirSync(join(resolverHome(env), 'skill-observe'), { recursive: true, mode: 0o700 });
  const lock = acquireNativeLockSync(stateFile(env) + '.lock', { timeoutMs: 200 });
  if (!lock) return { ...result, status: 'busy' };
  try {
    const state = readState(env);
    let newest = newestRecords(env);
    const nextSkills: Record<string, SkillState> = {};
    for (const { dir: root, harness } of roots) {
      let names: string[];
      try { names = readdirSync(root).sort(); } catch (e) {
        result.roots.push({ dir: root, harness, status: (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable', skills: 0 });
        for (const [d, s] of Object.entries(state.skills)) if (d.startsWith(root + sep)) nextSkills[d] = s;
        continue;
      }
      const firstSeen = !state.roots[root];
      const live = new Set<string>();
      for (const name of names) {
        if (!FOLDER_RE.test(name)) continue;
        const dir = join(root, name);
        try { if (!lstatSync(dir).isDirectory() || !lstatSync(join(dir, 'SKILL.md')).isFile()) continue; } catch { continue; /* silent-read-ok: an entry that is not a skill folder holding a SKILL.md is not observed */ }
        if (live.size >= SKILLS_PER_ROOT_MAX) { result.skipped.push({ dir, reason: 'more than ' + SKILLS_PER_ROOT_MAX + ' skills in ' + root }); result.status = 'partial'; continue; }
        live.add(dir);
        const stat = treeStat(dir);
        const prior = state.skills[dir];
        const tree = prior && prior.stat_key === stat.stat_key ? prior.tree : treeHash(dir, stat);
        nextSkills[dir] = { tree, stat_key: stat.stat_key };
        if (firstSeen) continue;
        const keepPrior = () => { if (prior) nextSkills[dir] = prior; else delete nextSkills[dir]; };
        const rec = newest.get(dir);
        if (freshPending(rec, now)) { result.skipped.push({ dir, reason: 'a save into this folder is in progress' }); keepPrior(); continue; }
        const deleted = isFinished(rec) && rec!.event === 'deleted';
        const known = deleted ? undefined : isFinished(rec) && rec!.tree_sha256 ? rec!.tree_sha256 : prior?.tree;
        if (known === tree) continue;
        const logged = logChange(dir, name, 'saved', !!prior && !deleted, env, result, now);
        if (logged === null) keepPrior();
        else if (logged !== 'recorded') newest.set(dir, logged);
      }
      const gone = firstSeen ? [] : [...new Set([...Object.keys(state.skills), ...[...newest].filter(([, r]) => isFinished(r) && r.event !== 'deleted').map(([d]) => d)])];
      for (const dir of gone) {
        if (!dir.startsWith(root + sep) || live.has(dir) || dir.slice(root.length + 1).includes(sep)) continue;
        if (existsSync(join(dir, 'SKILL.md'))) { if (state.skills[dir]) nextSkills[dir] = state.skills[dir]; continue; }
        if (newest.get(dir)?.event === 'deleted') continue;
        if (logChange(dir, dir.slice(root.length + 1), 'deleted', true, env, result, now) === null && state.skills[dir]) nextSkills[dir] = state.skills[dir];
      }
      result.roots.push({ dir: root, harness, status: firstSeen ? 'first_seen' : 'scanned', skills: live.size });
      state.roots[root] = state.roots[root] ?? now.toISOString();
    }
    const observable = new Set(observedRoots(OBSERVE_HARNESSES, env).map(r => r.dir));
    for (const [d, s] of Object.entries(state.skills)) if (!roots.some(r => d.startsWith(r.dir + sep)) && Object.keys(nextSkills).length < STATE_SKILLS_MAX) nextSkills[d] = s;
    const keptRoots = Object.fromEntries(Object.entries(state.roots).filter(([d]) => observable.has(d) || Object.keys(nextSkills).some(k => k.startsWith(d + sep))));
    writeFileDurable(stateFile(env), JSON.stringify({ skill_observe: 1, roots: keptRoots, skills: Object.fromEntries(Object.entries(nextSkills).slice(0, STATE_SKILLS_MAX)) }) + '\n');
  } finally { lock.release(); }
  if (result.logged.length) startSaveHooksBatch(result.logged.map(l => l.cursor), env);
  return result;
}

/**
 * Log one observed change under the skill's write lock, after checking again
 * (the folder as it is now, and the log) that no save GBrain made or started in
 * the meantime already holds it. Returns the record, 'recorded' when the log
 * already holds the change, or null when it was not logged (the reason is in
 * result.skipped; the next capture looks again).
 */
function logChange(dir: string, name: string, event: 'saved' | 'deleted', existed: boolean, env: NodeJS.ProcessEnv, result: ObserveResult, now: Date): SaveRecord | 'recorded' | null {
  let held: { release(): void } | null = null;
  try {
    if (LOCK_NAME_RE.test(name)) held = lockSkill(name, env);
    const rec = newestRecords(env).get(dir);
    if (freshPending(rec, now)) { result.skipped.push({ dir, reason: 'a save into this folder is in progress' }); return null; }
    if (existsSync(join(dir, 'SKILL.md')) !== (event === 'saved')) { result.skipped.push({ dir, reason: 'the folder changed during capture' }); return null; }
    if (event === 'saved' ? (isFinished(rec) && rec!.event !== 'deleted' && rec!.tree_sha256 === treeFingerprint(dir)) : rec?.event === 'deleted') return 'recorded';
    const saved = recordSkillSave({ saver: 'observed', event, dir, existed, startHooks: false, extra: { skill: name }, env });
    result.logged.push({ event: saved.event, skill: saved.skill, dir, cursor: saved.cursor });
    return saved;
  } catch (e) {
    result.skipped.push({ dir, reason: (e as { code?: string }).code ?? (e instanceof Error ? e.message : String(e)) });
    result.status = 'partial';
    return null;
  } finally { held?.release(); }
}
