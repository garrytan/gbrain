/**
 * gbrain skills candidates: what the skill loop offers to change, read from
 * local records only (no brain, no key, no repository). This release checks
 * one kind, retire: a live skill in the skills folder that the per-message
 * skill loading has not surfaced for RETIRE_IDLE_DAYS days (counted from the
 * later of its last surface, the day the surfaced record started and its
 * SKILL.md's last change). Every other kind is listed as not checked. A
 * dismissed candidate is kept under <home>/skill-candidates/ and never
 * offered again. Offers only; nothing here writes a skill.
 */
import { createHash, randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolverHome } from './resolver/paths.ts';
import { readSurfaced } from './surfaced.ts';

export const RETIRE_IDLE_DAYS = 30;
export const CANDIDATE_KINDS = ['repeat_task', 'repasted_context', 'correction', 'cue', 'retire', 'evolve'] as const;
export type CandidateKind = typeof CANDIDATE_KINDS[number];
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const DISMISSED_MAX = 1000;
export const CANDIDATE_ID_RE = /^[0-9a-f]{16}$/;

export interface Candidate { id: string; kind: 'retire'; skill: string; dir: string; count: number; window: string; last_surfaced: string | null; evidence: string[]; suggested_name: string; command: string[] }
export interface KindStatus { kind: CandidateKind; status: 'checked' | 'partial' | 'unavailable' | 'not_checked'; reason?: string; why?: string; fix?: { argv: string[] } }
export interface CandidatesResult { schema_version: 1; status: 'unavailable' | 'partial' | 'complete'; skills_dir: string; kinds: KindStatus[]; candidates: Candidate[]; dismissed: number }

const dismissedFile = (env: NodeJS.ProcessEnv) => join(resolverHome(env), 'skill-candidates', 'dismissed.json');

function readDismissed(env: NodeJS.ProcessEnv): Record<string, string> {
  try {
    const r = JSON.parse(readFileSync(dismissedFile(env), 'utf8'));
    if (r?.skill_candidates_dismissed !== 1 || !r.ids || typeof r.ids !== 'object' || Array.isArray(r.ids)) return {};
    return Object.fromEntries(Object.entries(r.ids as Record<string, unknown>).filter((e): e is [string, string] => CANDIDATE_ID_RE.test(e[0]) && typeof e[1] === 'string'));
  } catch { return {}; /* silent-read-ok: no dismissals file, or a damaged one, means nothing was dismissed; listing can only offer more */ }
}

/** Never offer this candidate again (kept for the newest DISMISSED_MAX dismissals). */
export function dismissCandidate(id: string, env: NodeJS.ProcessEnv, now = new Date()): void {
  const file = dismissedFile(env);
  mkdirSync(join(file, '..'), { recursive: true, mode: 0o700 });
  const ids = { ...readDismissed(env), [id]: now.toISOString() };
  const kept = Object.fromEntries(Object.entries(ids).sort((a, b) => b[1].localeCompare(a[1])).slice(0, DISMISSED_MAX));
  const tmp = file + '.tmp-' + randomBytes(4).toString('hex');
  writeFileSync(tmp, JSON.stringify({ skill_candidates_dismissed: 1, ids: kept }) + '\n', { mode: 0o600, flag: 'wx' });
  renameSync(tmp, file);
}

/** The live skills in skillsDir: real folders (never a symlink another tool installed) named like a skill and holding a SKILL.md. */
function liveSkills(skillsDir: string): { name: string; dir: string; changed: Date }[] {
  let names: string[];
  try { names = readdirSync(skillsDir).sort(); } catch { return []; /* silent-read-ok: a skills folder that does not exist holds no skill to retire */ }
  return names.flatMap(name => {
    if (!NAME_RE.test(name)) return [];
    const dir = join(skillsDir, name);
    try {
      if (!lstatSync(dir).isDirectory()) return [];
      const md = lstatSync(join(dir, 'SKILL.md'));
      return md.isFile() ? [{ name, dir, changed: md.mtime }] : [];
    } catch { return []; /* silent-read-ok: an entry that vanished or cannot be read is not a live skill to offer */ }
  });
}

export function listCandidates(skillsDir: string, env: NodeJS.ProcessEnv, now = new Date()): CandidatesResult {
  const rec = readSurfaced(resolverHome(env));
  const dismissed = readDismissed(env);
  const cutoff = now.getTime() - RETIRE_IDLE_DAYS * 86_400_000;
  let retire: KindStatus;
  const candidates: Candidate[] = [];
  let hidden = 0;
  if (!rec) retire = { kind: 'retire', status: 'unavailable', reason: 'no_surfaced_record', why: 'gbrain notices which skills come up only while per-message skill loading is on (Claude Code or Codex).', fix: { argv: ['gbrain', 'setup', 'claude-code', '--skill-loading', 'resolve'] } };
  else if (Date.parse(rec.since) > cutoff) retire = { kind: 'retire', status: 'partial', reason: 'window_not_covered', why: 'gbrain has seen ' + Math.max(0, Math.floor((now.getTime() - Date.parse(rec.since)) / 86_400_000)) + ' of the ' + RETIRE_IDLE_DAYS + ' days it needs (since ' + rec.since + '); ask again later.' };
  else {
    retire = { kind: 'retire', status: 'checked' };
    for (const s of liveSkills(skillsDir)) {
      const last = rec.skills[s.name]?.last ?? null;
      if (Math.max(Date.parse(last ?? rec.since), Date.parse(rec.since), s.changed.getTime()) > cutoff) continue;
      const id = createHash('sha256').update('retire\0' + s.dir + '\0' + (last ?? 'never')).digest('hex').slice(0, 16);
      if (dismissed[id]) { hidden++; continue; }
      candidates.push({ id, kind: 'retire', skill: s.name, dir: s.dir, count: 0, window: RETIRE_IDLE_DAYS + 'd', last_surfaced: last, evidence: [], suggested_name: s.name, command: ['gbrain', 'skills', 'retire', s.name, '--skills-dir', skillsDir] });
    }
  }
  const kinds: KindStatus[] = CANDIDATE_KINDS.map(k => k === 'retire' ? retire : { kind: k, status: 'not_checked', reason: 'not_in_this_release' });
  return { schema_version: 1, status: retire.status === 'unavailable' ? 'unavailable' : 'partial', skills_dir: skillsDir, kinds, candidates, dismissed: hidden };
}

