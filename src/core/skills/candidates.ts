/**
 * gbrain skills candidates: what the skill loop offers to change, read from
 * local records only (no brain, no key, no repository). This release checks
 * one kind, retire: a live skill in the skills folder that the per-message
 * skill loading has not surfaced for RETIRE_IDLE_DAYS days (counted from the
 * later of its last surface, the day the surfaced record started and its
 * SKILL.md's last change), looked up by folder and frontmatter name. A pinned
 * skill, or one only a person invokes, is never surfaced and never offered.
 * Every other kind is listed as not checked. A
 * dismissed candidate is kept under <home>/skill-candidates/ and never
 * offered again. Offers only; nothing here writes a skill.
 */
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { claudeUserSkillsDir, codexConfigPath } from '../bootstrap/host-specs.ts';
import { acquireNativeLockSync } from '../persistence/native-lock.ts';
import { SkillCheckError } from './check.ts';
import { configuredSkillDirs } from './resolver/config.ts';
import { writeFileDurable } from './resolver/fsutil.ts';
import { parseSkillDoc } from './resolver/frontmatter.ts';
import { parsePins } from './resolver/pinned-block.ts';
import { resolverHome } from './resolver/paths.ts';
import { dormancyRecorder, readSurfaced } from './surfaced.ts';

export const RETIRE_IDLE_DAYS = 30;
export const CANDIDATE_KINDS = ['repeat_task', 'repasted_context', 'correction', 'cue', 'retire', 'evolve'] as const;
export type CandidateKind = typeof CANDIDATE_KINDS[number];
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const DISMISSED_MAX = 1000;
export const CANDIDATE_ID_RE = /^[0-9a-f]{16}$/;

function isValidIsoDay(d: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return false;
  const ms = Date.parse(d + 'T00:00:00Z');
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === d;
}

export interface Candidate { id: string; kind: 'retire'; skill: string; dir: string; count: number; window: string; last_surfaced: string | null; evidence: string[]; suggested_name: string; command: string[] }
export interface KindStatus { kind: CandidateKind; status: 'checked' | 'partial' | 'unavailable' | 'not_checked'; reason?: string; why?: string; fix?: { argv: string[] } }
export interface CandidatesResult { schema_version: 1; status: 'unavailable' | 'partial' | 'complete'; skills_dir: string; kinds: KindStatus[]; candidates: Candidate[]; dismissed: number; unobservable: number }

const dismissedFile = (env: NodeJS.ProcessEnv) => join(resolverHome(env), 'skill-candidates', 'dismissed.json');

function readDismissed(env: NodeJS.ProcessEnv): Record<string, string> {
  try {
    const r = JSON.parse(readFileSync(dismissedFile(env), 'utf8'));
    if (r?.skill_candidates_dismissed !== 1 || !r.ids || typeof r.ids !== 'object' || Array.isArray(r.ids)) return {};
    return Object.fromEntries(Object.entries(r.ids as Record<string, unknown>).filter((e): e is [string, string] => CANDIDATE_ID_RE.test(e[0]) && typeof e[1] === 'string'));
  } catch { return {}; /* silent-read-ok: no dismissals file, or a damaged one, means nothing was dismissed; listing can only offer more */ }
}

/** Never offer this candidate again (kept for the newest DISMISSED_MAX dismissals). The file is rewritten under its lock, so two dismissals at once both land; a holder past 2 s refuses with skill_busy. */
export function dismissCandidate(id: string, env: NodeJS.ProcessEnv, now = new Date()): void {
  const file = dismissedFile(env);
  mkdirSync(join(file, '..'), { recursive: true, mode: 0o700 });
  const lock = acquireNativeLockSync(file + '.lock', { timeoutMs: 2000 });
  if (!lock) throw new SkillCheckError('skill_busy', 'Another gbrain is dismissing a skill candidate right now.', 'Run the command again in a few seconds.');
  try {
    const ids = { ...readDismissed(env), [id]: now.toISOString() };
    const kept = Object.fromEntries(Object.entries(ids).sort((a, b) => b[1].localeCompare(a[1])).slice(0, DISMISSED_MAX));
    writeFileDurable(file, JSON.stringify({ skill_candidates_dismissed: 1, ids: kept }) + '\n');
  } finally { lock.release(); }
}

/** Skill names the lane never ranks because the settings put them in front of the agent another way: skills.resolver pinned (per harness too) and pins. */
function pinnedNames(home: string): Set<string> {
  const out = new Set<string>();
  let r: { pinned?: unknown; pins?: unknown } | undefined;
  try { r = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'))?.skills?.resolver; } catch { return out; /* silent-read-ok: no readable config pins nothing, and the surfaced record decides */ }
  if (Array.isArray(r?.pinned)) for (const s of r.pinned) if (typeof s === 'string') out.add(s.split(':').pop()!);
  for (const v of Object.values((r?.pins && typeof r.pins === 'object' ? r.pins : {}) as Record<string, unknown>)) for (const p of parsePins(v)) out.add(p.name.split(':').pop()!);
  return out;
}

/** The live skills in skillsDir: real folders (never a symlink another tool installed) named like a skill and holding a SKILL.md, with the names the catalog knows them by and whether the lane can ever surface them. */
function liveSkills(skillsDir: string): { name: string; names: string[]; observable: boolean; dir: string; changed: Date }[] {
  let names: string[];
  try { names = readdirSync(skillsDir).sort(); } catch { return []; /* silent-read-ok: a skills folder that does not exist holds no skill to retire */ }
  return names.flatMap(name => {
    if (!NAME_RE.test(name)) return [];
    const dir = join(skillsDir, name);
    try {
      if (!lstatSync(dir).isDirectory()) return [];
      const md = lstatSync(join(dir, 'SKILL.md'));
      if (!md.isFile()) return [];
      const doc = parseSkillDoc(readFileSync(join(dir, 'SKILL.md'), 'utf8').slice(0, 64 * 1024));
      return [{ name, names: [...new Set([name, ...(doc.name ? [doc.name] : [])])], observable: doc.modelInvocable && doc.eligible, dir, changed: md.mtime }];
    } catch { return []; /* silent-read-ok: an entry that vanished or cannot be read is not a live skill to offer */ }
  });
}

/** skills.resolver from config.json: whether the lane is on for this harness, and the names it pins. */
function laneConfig(home: string, harness: string | null, env: NodeJS.ProcessEnv): { on: boolean; pinned: Set<string>; watched: string[] } {
  let r: { enabled?: unknown; harnesses?: unknown } | undefined;
  try { r = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'))?.skills?.resolver; } catch { /* silent-read-ok: no readable config means the lane is off, which reads as unavailable */ }
  let extra: string[] = [];
  try { extra = harness && r && typeof r === 'object' ? configuredSkillDirs(r as Record<string, unknown>, harness) : []; } catch { /* silent-read-ok: an invalid dirs value watches no extra folder, which reads as folder_not_watched */ }
  return { on: !!harness && r?.enabled === true && Array.isArray(r.harnesses) && r.harnesses.includes(harness), pinned: pinnedNames(home), watched: harness ? [...ownSkillDirs(harness, env), ...extra].map(real) : [] };
}

/** The user-level skill folders the harness loads natively, as harnessSkillDirs in setup/skill-resolver-setup.ts names them. */
export const ownSkillDirs = (harness: string, env: NodeJS.ProcessEnv) => harness === 'claude-code' ? [claudeUserSkillsDir()] : [join(env.HOME?.trim() || '', '.agents', 'skills'), join(dirname(codexConfigPath()), 'skills')];

const real = (d: string) => { try { return realpathSync(d); } catch { return resolve(d); /* silent-read-ok: a folder that does not exist compares by its path */ } };

/** harness: the harness that loads skillsDir (claude-code or codex); without one, or with its lane off, retire reads unavailable. */
export function listCandidates(skillsDir: string, env: NodeJS.ProcessEnv, now = new Date(), harness: string | null = null): CandidatesResult {
  const home = resolverHome(env);
  const lane = laneConfig(home, harness, env);
  const rec = readSurfaced(home);
  const rawDormancy = dormancyRecorder.readSync(home);
  const dormancyValid = rawDormancy !== null && Object.values(rawDormancy.skills).every(
    e => (e.surfaced_last == null || isValidIsoDay(e.surfaced_last)) && (e.activated_last == null || isValidIsoDay(e.activated_last)),
  );
  const dormancy = dormancyValid ? rawDormancy : null;
  const watched = harness ? rec?.harnesses[harness] : undefined;
  const STALE_DAYS = 7;
  const dismissed = readDismissed(env);
  const cutoff = now.getTime() - RETIRE_IDLE_DAYS * 86_400_000;
  let retire: KindStatus;
  const candidates: Candidate[] = [];
  let hidden = 0;
  let unobservable = 0;
  const setup = { argv: ['gbrain', 'setup', harness === 'codex' ? 'codex' : 'claude-code', '--skill-loading', 'resolve'] };
  if (!harness) retire = { kind: 'retire', status: 'unavailable', reason: 'harness_unknown', why: 'gbrain needs to know which harness loads ' + skillsDir + ' to tell whether its skills come up; pass --harness claude-code or --harness codex.' };
  else if (!lane.on) retire = { kind: 'retire', status: 'unavailable', reason: 'skill_loading_off', why: 'gbrain notices which skills come up only while per-message skill loading is on for ' + harness + '.', fix: setup };
  else if (!lane.watched.includes(real(skillsDir))) retire = { kind: 'retire', status: 'unavailable', reason: 'folder_not_watched', why: 'skill loading for ' + harness + ' watches ' + lane.watched.join(', ') + ', not ' + skillsDir + ', so it cannot tell whether the skills there come up; add the folder to skills.resolver.per_harness.' + harness + '.dirs to watch it.' };
  else if (!rec || !watched) retire = { kind: 'retire', status: 'unavailable', reason: 'no_surfaced_record', why: 'skill loading for ' + harness + ' has not recorded a surfaced skill yet.' };
  else if (!dormancy) retire = { kind: 'retire', status: 'unavailable', reason: 'activation_record_unreadable', why: 'skill-activated.json is present but unreadable or invalid, so retirement offers are withheld until it is repaired.' };
  else if (Date.parse(watched.since) > cutoff) retire = { kind: 'retire', status: 'partial', reason: 'window_not_covered', why: 'gbrain has seen ' + Math.max(0, Math.floor((now.getTime() - Date.parse(watched.since)) / 86_400_000)) + ' of the ' + RETIRE_IDLE_DAYS + ' days it needs for ' + harness + ' (since ' + watched.since + '); ask again later.' };
  else if (Date.parse(watched.last) < now.getTime() - STALE_DAYS * 86_400_000) retire = { kind: 'retire', status: 'partial', reason: 'record_stale', why: 'skill loading for ' + harness + ' last recorded a skill on ' + watched.last + ', so gbrain cannot tell which skills came up since.' };
  else {
    retire = { kind: 'retire', status: 'checked' };
    const pinned = lane.pinned;
    for (const s of liveSkills(skillsDir)) {
      if (!s.observable || s.names.some(n => pinned.has(n))) { unobservable++; continue; }
      const lastSurfaced = s.names.map(n => dormancy?.skills[n]?.surfaced_last ?? rec.skills[n]?.last).filter((d): d is string => !!d).sort().at(-1) ?? null;
      const lastActivated = s.names.map(n => dormancy?.skills[n]?.activated_last).filter((d): d is string => !!d).sort().at(-1) ?? null;
      const lastActive = [lastSurfaced, lastActivated].filter((d): d is string => !!d).sort().at(-1) ?? null;
      if (Math.max(Date.parse(lastActive ?? watched.since), Date.parse(watched.since), s.changed.getTime()) > cutoff) continue;
      const id = createHash('sha256').update('retire\0' + s.dir + '\0' + (lastActive ?? 'never')).digest('hex').slice(0, 16);
      if (dismissed[id]) { hidden++; continue; }
      candidates.push({ id, kind: 'retire', skill: s.name, dir: s.dir, count: 0, window: RETIRE_IDLE_DAYS + 'd', last_surfaced: lastSurfaced, evidence: [], suggested_name: s.name, command: ['gbrain', 'skills', 'retire', s.name, '--skills-dir', skillsDir, '--harness', harness] });
    }
  }
  const kinds: KindStatus[] = CANDIDATE_KINDS.map(k => k === 'retire' ? retire : { kind: k, status: 'not_checked', reason: 'not_in_this_release' });
  if (unobservable) retire.why = unobservable + ' skill' + (unobservable === 1 ? '' : 's') + ' pinned, or loaded only by hand (disable-model-invocation, eligible: false), never come up through skill loading and are not offered.';
  return { schema_version: 1, status: retire.status === 'unavailable' ? 'unavailable' : 'partial', skills_dir: skillsDir, kinds, candidates, dismissed: hidden, unobservable };
}

