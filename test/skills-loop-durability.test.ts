/**
 * Skill loop v2: the kept copy is on disk before retire removes the live
 * folder, and concurrent candidate dismissals do not lose each other.
 *
 * 1. Protects: snapshotSkill (the copy retire, activate and undo keep) fsyncs
 *    every stored file and the index before it returns; dismissCandidate
 *    rewrites the dismissals file only under its lock.
 * 2. Fails when: a kept version could vanish in a crash right after retire
 *    deleted the live skill, or a second dismissal running at the same time
 *    overwrites the first.
 * 3. Scratch GBRAIN_HOME, no brain, no key.
 */
import { afterAll, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { dismissCandidate } from '../src/core/skills/candidates.ts';
import { SkillCheckError } from '../src/core/skills/check.ts';
import { snapshotSkill } from '../src/core/skills/versions.ts';

const ROOT = resolve(import.meta.dir, '..');
const dirs: string[] = [];
afterAll(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = fs.mkdtempSync(join(tmpdir(), 'skdurable-')); dirs.push(d); return d; };

function spyFsync(onSync: (path: string, fd: number) => void) {
  const open = fs.openSync, fsync = fs.fsyncSync;
  const paths = new Map<number, string>();
  const spies = [
    spyOn(fs, 'openSync').mockImplementation(((p: fs.PathLike, ...rest: unknown[]) => { const fd = (open as (...a: unknown[]) => number)(p, ...rest); paths.set(fd, String(p)); return fd; }) as typeof fs.openSync),
    spyOn(fs, 'fsyncSync').mockImplementation((fd: number) => { onSync(paths.get(fd) ?? '', fd); fsync(fd); }),
  ];
  return () => { for (const s of spies) s.mockRestore(); };
}

test('snapshotSkill fsyncs each stored file and the index before returning', () => {
  const root = tmp();
  const env = { ...process.env, GBRAIN_HOME: join(root, 'gh') };
  const live = join(root, 'skills', 'weekly-report');
  fs.mkdirSync(join(live, 'scripts'), { recursive: true });
  fs.writeFileSync(join(live, 'SKILL.md'), '---\nname: weekly-report\ndescription: Weekly report.\n---\nMake the list.\n');
  fs.writeFileSync(join(live, 'scripts', 'run.sh'), '#!/bin/sh\necho hi\n', { mode: 0o755 });
  const synced: string[] = [];
  const restore = spyFsync(p => synced.push(p));
  try {
    const entry = snapshotSkill('weekly-report', live, 'retired', env);
    const ring = join(env.GBRAIN_HOME, '.gbrain', 'skill-versions', 'weekly-report');
    const names = synced.map(p => p.replace(/\/\.([^/]+)\.tmp-[0-9a-f]+$/, '/$1'));
    for (const f of entry.files) expect(names).toContain(join(ring, 'blobs', f.sha256));
    expect(names).toContain(join(ring, 'index.jsonl'));
    for (const d of [join(ring, 'blobs'), ring, join(ring, '..'), join(env.GBRAIN_HOME, '.gbrain')]) expect(names).toContain(resolve(d));
  } finally { restore(); }
});

test('snapshotSkill fails when a folder flush fails, so retire never deletes the live folder', () => {
  const root = tmp();
  const env = { ...process.env, GBRAIN_HOME: join(root, 'gh') };
  const live = join(root, 'skills', 'weekly-report');
  fs.mkdirSync(live, { recursive: true });
  fs.writeFileSync(join(live, 'SKILL.md'), '---\nname: weekly-report\ndescription: Weekly report.\n---\nMake the list.\n');
  const restore = spyFsync((_p, fd) => { if (fs.fstatSync(fd).isDirectory()) throw Object.assign(new Error('EIO: i/o error, fsync'), { code: 'EIO' }); });
  try {
    expect(() => snapshotSkill('weekly-report', live, 'retired', env)).toThrow('EIO');
  } finally { restore(); }
});

test('a dismissal waits for the dismissals lock and refuses with skill_busy while another holds it', async () => {
  const root = tmp();
  const env = { ...process.env, GBRAIN_HOME: join(root, 'gh') };
  const lock = join(env.GBRAIN_HOME, '.gbrain', 'skill-candidates', 'dismissed.json.lock');
  const holder = Bun.spawn([process.execPath, '-e', `const { acquireNativeLockSync } = await import(${JSON.stringify(join(ROOT, 'src/core/persistence/native-lock.ts'))}); const l = acquireNativeLockSync(${JSON.stringify(lock)}, { timeoutMs: 5000 }); console.log(l ? 'held' : 'busy'); await new Promise(r => setTimeout(r, 8000)); l?.release();`], { stdout: 'pipe', stderr: 'ignore' });
  try {
    const { value } = await holder.stdout.getReader().read();
    expect(new TextDecoder().decode(value).trim()).toBe('held');
    const started = Date.now();
    let code: string | undefined;
    try { dismissCandidate('0123456789abcdef', env); } catch (e) { code = e instanceof SkillCheckError ? e.code : String(e); }
    expect(code).toBe('skill_busy');
    expect(Date.now() - started).toBeGreaterThanOrEqual(1500);
    expect(fs.existsSync(join(env.GBRAIN_HOME, '.gbrain', 'skill-candidates', 'dismissed.json'))).toBe(false);
  } finally { holder.kill(); }
}, 20_000);

test('concurrent dismissals all land', async () => {
  const root = tmp();
  const env = { ...process.env, GBRAIN_HOME: join(root, 'gh') };
  const ids = Array.from({ length: 8 }, (_, i) => i.toString(16).repeat(16));
  const mod = JSON.stringify(join(ROOT, 'src/core/skills/candidates.ts'));
  const procs = ids.map(id => Bun.spawn([process.execPath, '-e', `const { dismissCandidate } = await import(${mod}); for (let i = 0; i < 20; i++) dismissCandidate(${JSON.stringify(id)}.slice(0, 15) + i.toString(16).slice(-1), process.env);`], { env, stdout: 'ignore', stderr: 'pipe' }));
  const codes = await Promise.all(procs.map(p => p.exited));
  expect(codes.every(c => c === 0)).toBe(true);
  const kept = JSON.parse(fs.readFileSync(join(env.GBRAIN_HOME, '.gbrain', 'skill-candidates', 'dismissed.json'), 'utf8')).ids;
  const want = new Set(ids.flatMap(id => Array.from({ length: 16 }, (_, i) => id.slice(0, 15) + i.toString(16))));
  expect(Object.keys(kept).sort()).toEqual([...want].sort());
}, 60_000);
