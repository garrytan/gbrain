/**
 * Skill drafts and activation. A draft lives under
 * GBRAIN_HOME/.gbrain/skill-drafts/<name>/ (0700), outside every folder a
 * harness loads, until gbrain skills activate puts it live. Activation stages
 * a dot folder inside the destination skills folder (same volume, so the
 * final step is a rename), refuses a destination whose live skill changed
 * since the check, and refuses a symlinked skill folder unless the caller asks
 * to write through it (the link then stays a link). Replacing a live skill
 * rewrites only the files of the inventory the caller pinned, one temp file
 * and rename each, so skillopt/ history and dot files in the folder stay; a
 * hard-linked live file is refused, and a failure half way restores every
 * file from memory. Engine-free.
 */
import { randomBytes } from 'node:crypto';
import { accessSync, chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve as resolvePath, sep } from 'node:path';
import { assertManagedFilesystemWrite } from '../persistence/filesystem-guard.ts';
import { resolverHome } from './resolver/paths.ts';
import { checkSkillBytes, inventoryHash, isOptimizerPath, skillInventory, SkillCheckError, versionHash, withModes, EXAMPLES_FILE, type CheckHarness, type CheckResult } from './check.ts';

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MANAGED_SEGMENTS = [sep + 'plugins' + sep + 'cache' + sep, sep + 'plugins' + sep + 'marketplaces' + sep, sep + 'node_modules' + sep];

export const draftsRoot = (env: NodeJS.ProcessEnv) => join(resolverHome(env), 'skill-drafts');

export function draftTemplate(name: string, description: string): string {
  const title = name.split('-').filter(Boolean).map(w => w[0]!.toUpperCase() + w.slice(1)).join(' ');
  return ['---', 'name: ' + JSON.stringify(name), 'description: ' + JSON.stringify(description || 'TODO: what this skill does and when to use it, in one or two sentences.'), 'triggers:', '  - "TODO: a phrase the user says"', '---', '', '# ' + title, '', '## When to use', '', '## Steps', '', '1. ', '', '## Done when', '', ''].join('\n');
}

export function createDraft(name: string, opts: { description?: string; env: NodeJS.ProcessEnv }): { dir: string; files: string[] } {
  if (!NAME_RE.test(name)) throw new SkillCheckError('skill_draft_exists', 'A draft name must be lowercase letters, digits and dashes (up to 64): "' + name + '".', 'Pick a name like weekly-report.');
  const root = draftsRoot(opts.env);
  const dir = join(root, name);
  const exists = () => new SkillCheckError('skill_draft_exists', 'A draft named ' + name + ' already exists at ' + dir + '.', 'Edit that draft, or remove it first: rm -r ' + dir);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  try { mkdirSync(dir, { mode: 0o700 }); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw exists(); throw e; }
  writeFileSync(join(dir, 'SKILL.md'), draftTemplate(name, opts.description ?? ''), { mode: 0o600 });
  writeFileSync(join(dir, EXAMPLES_FILE), JSON.stringify({ examples: ['TODO: a request worded differently from the triggers', 'TODO: another', 'TODO: a third'] }, null, 2) + '\n', { mode: 0o600 });
  return { dir, files: ['SKILL.md', EXAMPLES_FILE] };
}

/** A draft argument is a path, or a name under the drafts folder. */
export function resolveDraft(arg: string, env: NodeJS.ProcessEnv): string {
  if (arg.includes('/') || arg.includes(sep) || arg.startsWith('.')) return resolvePath(arg);
  return join(draftsRoot(env), arg);
}

export interface ActivateResult {
  schema_version: 1;
  name: string;
  live_dir: string;
  event: 'created' | 'updated';
  linked: boolean;
  check: { verdict: CheckResult['verdict']; receipt_sha256: string };
  prev_skill_md_sha256: string | null;
  advisories: string[];
}

function nearestRealAncestor(p: string): string {
  let cur = resolvePath(p);
  const rest: string[] = [];
  while (!existsSync(cur) && dirname(cur) !== cur) { rest.unshift(basename(cur)); cur = dirname(cur); }
  return join(realpathSync(cur), ...rest);
}

/** The real skills folder, after refusing one a plugin, marketplace, package or managed brain checkout owns, or one you cannot write. */
export function assertWritableSkillsDir(skillsDir: string): string {
  if (!isAbsolute(skillsDir)) throw new TypeError('skillsDir must be an absolute path: ' + skillsDir);
  const managed = (p: string) => MANAGED_SEGMENTS.some(s => (p + sep).toLowerCase().includes(s));
  if (managed(resolvePath(skillsDir)) || managed(nearestRealAncestor(skillsDir))) throw new SkillCheckError('skill_managed_readonly', resolvePath(skillsDir) + ' is managed by a plugin, marketplace or package; gbrain never writes there.', 'Save into your own skills folder instead (--skills-dir).');
  assertManagedFilesystemWrite(resolvePath(skillsDir));
  mkdirSync(skillsDir, { recursive: true });
  const real = realpathSync(skillsDir);
  assertManagedFilesystemWrite(real);
  if (managed(real)) throw new SkillCheckError('skill_managed_readonly', real + ' is managed by a plugin, marketplace or package; gbrain never writes there.', 'Save into your own skills folder instead (--skills-dir).');
  try { accessSync(real, constants.W_OK); } catch { throw new SkillCheckError('skill_managed_readonly', real + ' is not writable by you.', 'Save into a skills folder you own (--skills-dir).'); }
  return real;
}

/** A new skill: reserve the folder with an exclusive mkdir, then rename the staging folder over that empty reservation (Windows renames only onto a free path, so there the reservation goes first); a folder another writer made or filled meanwhile is a conflict. */
export function placeNewSkillFolder(staging: string, target: string): void {
  const appeared = () => new SkillCheckError('skill_activate_conflict', target + ' appeared while the skill was being activated.', 'Look at what is in ' + target + ', then activate again under another name or with gbrain skills evolve.');
  try { mkdirSync(target); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw appeared(); throw e; }
  try { if (process.platform === 'win32') rmdirSync(target); renameSync(staging, target); } catch (e) {
    try { rmdirSync(target); } catch { /* another writer's files stay */ }
    if (['ENOTEMPTY', 'EEXIST', ...(process.platform === 'win32' ? ['EPERM'] : [])].includes((e as NodeJS.ErrnoException).code ?? '')) throw appeared();
    throw e;
  }
}

/**
 * Write the staged files over the live folder one file at a time. The swap
 * owns the live inventory the caller pinned by hash, except skillopt/ (its
 * version history lives in the folder); dot files sit outside the inventory.
 * Files the new version drops go first, so a file can take the place of a
 * folder and a folder the place of a file: a folder holding only empty folders
 * where a file goes is removed (and put back with its modes on failure), one
 * still holding files refuses. Folders the drops leave empty stay, with their
 * modes. On failure the folders the writes created go first, deepest first, so
 * every dropped file has its path back; a step that cannot be undone is named.
 */
function replaceInPlace(staging: string, target: string, files: string[], rnd: string): void {
  files = files.filter(p => !isOptimizerPath(p));
  const keep = new Set(files);
  const drop = skillInventory(target, { live: true }).files.map(f => f.path).filter(p => !keep.has(p) && !isOptimizerPath(p));
  const lst = (p: string) => { try { return lstatSync(p); } catch { return null; } };
  for (const p of [...files, ...drop]) {
    const st = lst(join(target, p));
    if (st?.isFile() && st.nlink > 1) throw new SkillCheckError('skill_activate_conflict', join(target, p) + ' has another hard link, so replacing it would leave the other copy behind.', 'Replace the hard link with a plain copy of the file, then activate again.');
  }
  const cleared: { path: string; mode: number }[] = [];
  const clearEmptyFolder = (full: string) => {
    const st = lst(full);
    if (!st?.isDirectory()) return;
    for (const name of readdirSync(full)) clearEmptyFolder(join(full, name));
    try { rmdirSync(full); cleared.push({ path: full, mode: st.mode & 0o777 }); } catch { throw new SkillCheckError('skill_activate_conflict', full + ' is a folder that still holds files, so the version\'s file of that name cannot go there.', 'Move what is in ' + full + ' aside, then run the command again.'); }
  };
  const created: string[] = [];
  const dropped: { path: string; data: Buffer; mode: number }[] = [];
  const written: { path: string; data: Buffer | null; mode: number }[] = [];
  try {
    for (const p of drop) {
      const full = join(target, p);
      dropped.push({ path: full, data: readFileSync(full), mode: statSync(full).mode & 0o777 });
      rmSync(full);
    }
    for (const p of files) {
      const full = join(target, p);
      clearEmptyFolder(full);
      const st = lst(full)?.isFile() ? statSync(full) : null;
      written.push({ path: full, data: st ? readFileSync(full) : null, mode: st ? st.mode & 0o777 : 0 });
      const missing: string[] = [];
      for (let d = dirname(full); !lst(d); d = dirname(d)) missing.unshift(d);
      mkdirSync(dirname(full), { recursive: true });
      created.push(...missing);
      const tmpFile = join(dirname(full), '.' + basename(full) + '.gbrain-tmp-' + rnd);
      try {
        copyFileSync(join(staging, p), tmpFile);
        chmodSync(tmpFile, statSync(join(staging, p)).mode & 0o777);
        renameSync(tmpFile, full);
      } catch (e) { rmSync(tmpFile, { force: true }); throw e; }
    }
  } catch (e) {
    const failed: string[] = [];
    const step = (path: string, f: () => void) => { try { f(); } catch { failed.push(path); } };
    for (const b of written.reverse()) step(b.path, () => {
      if (b.data === null) { rmSync(b.path, { force: true }); return; }
      writeFileSync(b.path, b.data, { mode: b.mode });
      chmodSync(b.path, b.mode);
    });
    for (const d of created.reverse()) step(d, () => rmdirSync(d));
    for (const d of cleared.reverse()) step(d.path, () => { mkdirSync(d.path, { mode: d.mode }); chmodSync(d.path, d.mode); });
    for (const b of dropped.reverse()) step(b.path, () => {
      mkdirSync(dirname(b.path), { recursive: true });
      clearEmptyFolder(b.path);
      writeFileSync(b.path, b.data, { mode: b.mode });
      chmodSync(b.path, b.mode);
    });
    if (failed.length) throw new SkillCheckError('skill_activate_conflict', (e as Error).message + ' Putting the live files back also failed for: ' + failed.join(', ') + '.', 'Check ' + target + ' by hand; gbrain skills versions ' + basename(target) + ' lists the saved versions to restore from.');
    throw e;
  }
}

/**
 * Put a checked draft live in skillsDir/<name>. The check always runs again
 * here: a receipt inside the draft folder is the draft's own claim, so it is
 * never trusted, and only files the fresh check read are copied. A failing
 * check refuses. expectLive pins the live folder's version the caller saw (evolve
 * passes it); a new skill expects no live folder. onPlaced runs under the lock,
 * right after the files are live.
 */
export async function activateDraft(draftArg: string, opts: { skillsDir: string; harness?: CheckHarness | null; expectLive?: string | null; expectLiveFor?: (name: string) => string | null; writeThrough?: boolean; lock?: (name: string) => { release(): void }; onPlaced?: (r: ActivateResult) => void; env: NodeJS.ProcessEnv }): Promise<ActivateResult> {
  const draft = resolveDraft(draftArg, opts.env);
  if (!existsSync(draft)) throw new SkillCheckError('skill_check_failed', 'No draft at ' + draft + '.', 'Create one with gbrain skills draft <name>, or pass the draft folder.');
  const { result: receipt, contents: bytes } = await checkSkillBytes(draft, { harness: opts.harness ?? null, env: opts.env, extraDirs: [resolvePath(opts.skillsDir)] });
  if (receipt.verdict === 'fail' || !receipt.name || !NAME_RE.test(receipt.name)) throw new SkillCheckError('skill_check_failed', 'The check failed: ' + [...receipt.lint.filter(l => l.level === 'error').map(l => l.code), ...(receipt.privacy.secrets.length ? ['secret_found'] : [])].join(', ') + '.', 'Fix the draft and run gbrain skills check ' + draft + ' --json.');
  const files = receipt.inventory.map(f => ({ path: f.path, data: bytes.get(f.path)!, mode: (statSync(join(draft, f.path)).mode & 0o755) | 0o600 }));
  const advisories = [
    ...receipt.overlap.filter(o => o.score >= 0.75 || o.stolen.length).map(o => 'overlaps ' + o.skill + ' (' + o.score + (o.stolen.length ? ', takes ' + o.stolen.length + ' of its phrases' : '') + ')'),
    ...(receipt.routing.misses.length ? ['did not route: ' + receipt.routing.misses.slice(0, 5).join(', ')] : []),
  ];
  let result!: ActivateResult;
  placeSkill(receipt.name, opts.skillsDir, files, receipt.inventory_sha256, { expectLive: opts.expectLive ?? opts.expectLiveFor?.(receipt.name), writeThrough: opts.writeThrough, lock: opts.lock, onPlaced: placed => {
    result = { schema_version: 1, name: receipt.name!, live_dir: placed.dest, event: placed.event, linked: placed.linked, prev_skill_md_sha256: placed.prev_skill_md_sha256, check: { verdict: receipt.verdict, receipt_sha256: receipt.receipt_sha256 }, advisories };
    opts.onPlaced?.(result);
  } });
  return result;
}

export interface StagedFile { path: string; data: Buffer; mode: number }

/**
 * Write files as skillsDir/<name>: a dot staging folder inside the destination
 * folder (same volume), then one rename for a new skill, or a per-file swap of
 * the live skill whose inventory hash the caller pinned (expectLive). Refuses a
 * symlinked skill folder unless writeThrough, and a live folder holding a
 * symlink. Activate and undo both write through here, under opts.lock when given,
 * so the live hash check, the write and onPlaced (the caller's record of the
 * write) are one step for every gbrain. inventorySha is the staged files' content hash.
 */
export function placeSkill(name: string, skillsDir: string, files: readonly StagedFile[], inventorySha: string, opts: { expectLive?: string | null; writeThrough?: boolean; lock?: (name: string) => { release(): void }; onPlaced?: (r: PlaceResult) => void }): PlaceResult {
  const held = opts.lock?.(name);
  try {
    const r = placeUnlocked(name, skillsDir, files, inventorySha, opts);
    opts.onPlaced?.(r);
    return r;
  } finally { held?.release(); }
}

type PlaceResult = { dest: string; linked: boolean; event: 'created' | 'updated'; prev_skill_md_sha256: string | null };

function placeUnlocked(name: string, skillsDir: string, files: readonly StagedFile[], inventorySha: string, opts: { expectLive?: string | null; writeThrough?: boolean }): PlaceResult {
  const root = assertWritableSkillsDir(skillsDir);
  const dest = join(root, name);
  let linked = false;
  let target = dest;
  let prev: string | null = null;
  const exists = existsSync(dest) || (() => { try { lstatSync(dest); return true; } catch { return false; } })();
  if (exists) {
    if (lstatSync(dest).isSymbolicLink()) {
      if (!opts.writeThrough) throw new SkillCheckError('skill_activate_conflict', dest + ' is a symlink (often a skill another tool installed); gbrain does not replace it by default.', 'Save the draft under another name (change name: in its SKILL.md).');
      linked = true; target = realpathSync(dest); assertWritableSkillsDir(dirname(target));
    }
    if (!statSync(target).isDirectory()) throw new SkillCheckError('skill_activate_conflict', dest + ' exists and is not a skill folder.', 'Move it aside, then activate again.');
    const liveInv = skillInventory(target, { live: true });
    if (liveInv.lint.some(l => l.code === 'skill_file_symlink')) throw new SkillCheckError('skill_activate_conflict', 'The live ' + name + ' at ' + dest + ' holds a symlink, so replacing its files could write outside the folder.', 'Replace the symlink in ' + dest + ' with a real folder or file, then activate again.');
    const liveHash = versionHash(withModes(target, liveInv.files));
    if (opts.expectLive === undefined || opts.expectLive === null) throw new SkillCheckError('skill_activate_conflict', 'A skill named ' + name + ' is already live at ' + dest + '.', 'To change it, start from the live copy: gbrain skills evolve ' + name + '; or save the draft under another name (change name: in its SKILL.md).');
    if (opts.expectLive !== liveHash) throw new SkillCheckError('skill_activate_conflict', 'The live ' + name + ' changed after the draft was made (someone edited ' + dest + ').', 'Re-draft from the current live copy (gbrain skills evolve ' + name + '), then activate again.');
    prev = liveInv.files.find(f => f.path === 'SKILL.md')?.sha256 ?? null;
  } else if (opts.expectLive) {
    throw new SkillCheckError('skill_activate_conflict', 'The live ' + name + ' is gone from ' + dest + '.', 'Activate it as a new skill (no expected live copy).');
  }
  const parent = dirname(target);
  const rnd = randomBytes(4).toString('hex');
  const staging = join(parent, '.' + name + '.gbrain-staging-' + rnd);
  mkdirSync(staging, { mode: 0o755 });
  try {
    for (const f of files) {
      mkdirSync(dirname(join(staging, f.path)), { recursive: true });
      writeFileSync(join(staging, f.path), f.data, { mode: f.mode });
      chmodSync(join(staging, f.path), f.mode);
    }
    if (inventoryHash(skillInventory(staging).files) !== inventorySha) throw new SkillCheckError('skill_activate_conflict', 'The files changed while they were being copied.', 'Run the command again.');
    if (exists) replaceInPlace(staging, target, files.map(f => f.path), rnd);
    else placeNewSkillFolder(staging, target);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  return { dest, linked, event: exists ? 'updated' : 'created', prev_skill_md_sha256: prev };
}
