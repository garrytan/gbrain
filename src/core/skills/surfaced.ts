/**
 * Which skills the per-message skill loading put in front of the agent, by
 * name and UTC day only (never turn text): <home>/skill-surfaced.json, where
 * home is the gbrain config directory. The hook lane writes it after it
 * delivers a block; gbrain skills candidates reads it to offer retiring a skill
 * that has not come up for a while. At most one write per skill per day, at
 * most SURFACED_MAX skills (the longest idle drop first). An unreadable file
 * starts a new record from today, so it can only delay an offer. Writers take
 * a short lock file and merge with what is on disk; one that cannot get it
 * within about 20 ms skips the write. Leaf module.
 */
import { randomBytes } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const SURFACED_FILE = 'skill-surfaced.json';
export const SURFACED_MAX = 2000;
const CAP_BYTES = 512 * 1024;
const LOCK_STALE_MS = 5000;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** since: the day this record started; harnesses: per harness, the first and last day its lane wrote; skills: each name's last day surfaced and how many days it surfaced on. */
export interface SurfacedRecord { skill_surfaced: 1; since: string; harnesses: Record<string, { since: string; last: string }>; skills: Record<string, { last: string; days: number }> }

export const utcDay = (d: Date) => d.toISOString().slice(0, 10);

function parse(text: string): SurfacedRecord | null {
  let r: { skill_surfaced?: unknown; since?: unknown; skills?: unknown };
  try { r = JSON.parse(text); } catch { return null; }
  if (!r || r.skill_surfaced !== 1 || typeof r.since !== 'string' || !DAY_RE.test(r.since) || !r.skills || typeof r.skills !== 'object' || Array.isArray(r.skills)) return null;
  const skills: SurfacedRecord['skills'] = {};
  for (const [k, v] of Object.entries(r.skills as Record<string, { last?: unknown; days?: unknown }>)) {
    if (typeof v?.last === 'string' && DAY_RE.test(v.last) && Number.isInteger(v.days)) skills[k] = { last: v.last, days: v.days as number };
  }
  const harnesses: SurfacedRecord['harnesses'] = {};
  const h = (r as { harnesses?: unknown }).harnesses;
  if (h && typeof h === 'object' && !Array.isArray(h)) for (const [k, v] of Object.entries(h as Record<string, { since?: unknown; last?: unknown }>)) {
    if (typeof v?.since === 'string' && DAY_RE.test(v.since) && typeof v.last === 'string' && DAY_RE.test(v.last)) harnesses[k] = { since: v.since, last: v.last };
  }
  return { skill_surfaced: 1, since: r.since, harnesses, skills };
}

/** The record, or null when there is none or it cannot be read. */
export function readSurfaced(home: string): SurfacedRecord | null {
  const p = join(home, SURFACED_FILE);
  try { return statSync(p).size > CAP_BYTES ? null : parse(readFileSync(p, 'utf8')); } catch { return null; /* silent-read-ok: null is the typed no-record answer, which candidates reports as unavailable */ }
}

/** Mark these skill names surfaced today by this harness's lane; writes only when one was not yet marked today. Returns whether it wrote. */
export async function noteSurfaced(home: string, names: readonly string[], harness: string, now = new Date()): Promise<boolean> {
  const today = utcDay(now);
  const p = join(home, SURFACED_FILE);
  let rec: SurfacedRecord | null = null;
  try { if ((await stat(p)).size <= CAP_BYTES) rec = parse(await readFile(p, 'utf8')); } catch { /* silent-read-ok: no record yet starts one from today, which only delays a retire offer */ }
  rec ??= { skill_surfaced: 1, since: today, harnesses: {}, skills: {} };
  let changed = rec.harnesses[harness]?.last !== today;
  rec.harnesses[harness] = { since: rec.harnesses[harness]?.since ?? today, last: today };
  for (const n of new Set(names)) {
    if (!n || n.length > 128) continue;
    const e = rec.skills[n];
    if (e?.last === today) continue;
    rec.skills[n] = { last: today, days: (e?.days ?? 0) + 1 };
    changed = true;
  }
  if (!changed) return false;
  const lock = p + '.lock';
  let held = false;
  for (let i = 0; i < 4 && !held; i++) {
    const err = await writeFile(lock, '', { flag: 'wx', mode: 0o600 }).then(() => null, (e: NodeJS.ErrnoException) => e);
    if (!err) { held = true; break; }
    if (err.code !== 'EEXIST') return false;
    if (Date.now() - (await stat(lock).then(s => s.mtimeMs, () => Date.now())) > LOCK_STALE_MS) await unlink(lock).catch(() => {});
    else await new Promise(r => setTimeout(r, 5));
  }
  if (!held) return false;
  try {
    let latest: SurfacedRecord | null = null;
    try { if ((await stat(p)).size <= CAP_BYTES) latest = parse(await readFile(p, 'utf8')); } catch { /* silent-read-ok: nothing written meanwhile */ }
    if (latest && latest.since <= rec.since) {
      rec.since = latest.since;
      for (const [k, v] of Object.entries(latest.skills)) { const mine = rec.skills[k]; if (!mine || v.last > mine.last) rec.skills[k] = v; }
      for (const [k, v] of Object.entries(latest.harnesses)) { const mine = rec.harnesses[k]; rec.harnesses[k] = mine ? { since: v.since < mine.since ? v.since : mine.since, last: v.last > mine.last ? v.last : mine.last } : v; }
    }
    await writeRecord(p, rec);
  } finally { await unlink(lock).catch(() => {}); }
  return true;
}

async function writeRecord(p: string, rec: SurfacedRecord): Promise<void> {
  const skills = rec.skills;
  const names_ = Object.keys(skills);
  if (names_.length > SURFACED_MAX) for (const k of names_.sort((a, b) => skills[a]!.last.localeCompare(skills[b]!.last)).slice(0, names_.length - SURFACED_MAX)) delete skills[k];
  const tmp = p + '.tmp-' + randomBytes(4).toString('hex');
  try {
    await writeFile(tmp, JSON.stringify(rec) + '\n', { mode: 0o600, flag: 'wx' });
    await rename(tmp, p);
  } catch (e) { await unlink(tmp).catch(() => {}); throw e; }
}
