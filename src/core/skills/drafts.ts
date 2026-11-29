/**
 * Skill drafts and activation. A draft lives under
 * GBRAIN_HOME/.gbrain/skill-drafts/<name>/ (0700), outside every folder a
 * harness loads, until gbrain skills activate puts it live. Activation stages
 * a dot folder inside the destination skills folder (same volume, so the
 * final step is a rename), refuses a destination whose live skill changed
 * since the check, refuses a symlinked skill folder unless the caller asks to
 * write through it (the link then stays a link), and restores the old folder when the swap fails half way. Engine-free.
 */
import { randomBytes } from 'node:crypto';
import { accessSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve as resolvePath, sep } from 'node:path';
import { resolverHome } from './resolver/paths.ts';
import { checkSkill, inventoryHash, readCheckReceipt, skillInventory, writeCheckReceipt, SkillCheckError, EXAMPLES_FILE, type CheckHarness, type CheckResult } from './check.ts';

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MANAGED_SEGMENTS = [sep + 'plugins' + sep + 'cache' + sep, sep + 'plugins' + sep + 'marketplaces' + sep, sep + 'node_modules' + sep];

export const draftsRoot = (env: NodeJS.ProcessEnv = process.env) => join(resolverHome(env), 'skill-drafts');

export function draftTemplate(name: string, description: string): string {
  const title = name.split('-').map(w => w[0]!.toUpperCase() + w.slice(1)).join(' ');
  return ['---', 'name: ' + name, 'description: ' + JSON.stringify(description || 'TODO: what this skill does and when to use it, in one or two sentences.'), 'triggers:', '  - "TODO: a phrase the user says"', '---', '', '# ' + title, '', '## When to use', '', '## Steps', '', '1. ', '', '## Done when', '', ''].join('\n');
}

export function createDraft(name: string, opts: { description?: string; env?: NodeJS.ProcessEnv } = {}): { dir: string; files: string[] } {
  if (!NAME_RE.test(name)) throw new SkillCheckError('skill_draft_exists', 'A draft name must be lowercase letters, digits and dashes (up to 64): "' + name + '".', 'Pick a name like weekly-report.');
  const root = draftsRoot(opts.env);
  const dir = join(root, name);
  if (existsSync(dir)) throw new SkillCheckError('skill_draft_exists', 'A draft named ' + name + ' already exists at ' + dir + '.', 'Edit that draft, or remove it first: rm -r ' + dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, 'SKILL.md'), draftTemplate(name, opts.description ?? ''), { mode: 0o600 });
  writeFileSync(join(dir, EXAMPLES_FILE), JSON.stringify({ examples: ['TODO: a request worded differently from the triggers', 'TODO: another', 'TODO: a third'] }, null, 2) + '\n', { mode: 0o600 });
  return { dir, files: ['SKILL.md', EXAMPLES_FILE] };
}

/** A draft argument is a path, or a name under the drafts folder. */
export function resolveDraft(arg: string, env: NodeJS.ProcessEnv = process.env): string {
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
  advisories: string[];
  recorded: false;
  record_note: string;
}

function assertWritableSkillsDir(skillsDir: string): string {
  if (!isAbsolute(skillsDir)) throw new SkillCheckError('skill_save_dir_unresolved', '--skills-dir must be an absolute path: ' + skillsDir, 'Pass the folder your harness loads, for example --skills-dir ~/.claude/skills (expanded).');
  mkdirSync(skillsDir, { recursive: true });
  const real = realpathSync(skillsDir);
  if (MANAGED_SEGMENTS.some(s => (real + sep).includes(s))) throw new SkillCheckError('skill_managed_readonly', real + ' is managed by a plugin, marketplace or package; gbrain never writes there.', 'Save into your own skills folder instead (--skills-dir).');
  try { accessSync(real, constants.W_OK); } catch { throw new SkillCheckError('skill_managed_readonly', real + ' is not writable by you.', 'Save into a skills folder you own (--skills-dir).'); }
  return real;
}

/**
 * Put a checked draft live in skillsDir/<name>. The check is re-run when the
 * draft has no receipt or its files changed since; a failing check refuses.
 * expectLive pins the live folder's inventory hash the caller saw (evolve
 * passes it); a new skill expects no live folder.
 */
export async function activateDraft(draftArg: string, opts: { skillsDir: string; harness?: CheckHarness | null; expectLive?: string | null; writeThrough?: boolean; env?: NodeJS.ProcessEnv }): Promise<ActivateResult> {
  const draft = resolveDraft(draftArg, opts.env);
  if (!existsSync(draft)) throw new SkillCheckError('skill_check_failed', 'No draft at ' + draft + '.', 'Create one with gbrain skills draft <name>, or pass the draft folder.');
  let receipt = readCheckReceipt(draft);
  const current = inventoryHash(skillInventory(draft).files);
  if (!receipt || receipt.inventory_sha256 !== current) {
    receipt = await checkSkill(draft, { harness: opts.harness ?? null, env: opts.env });
    writeCheckReceipt(receipt);
  }
  if (receipt.verdict === 'fail' || !receipt.name) throw new SkillCheckError('skill_check_failed', 'The check failed: ' + [...receipt.lint.filter(l => l.level === 'error').map(l => l.code), ...(receipt.privacy.secrets.length ? ['secret_found'] : [])].join(', ') + '.', 'Fix the draft and run gbrain skills check ' + draft + ' --json.');
  const name = receipt.name;
  const root = assertWritableSkillsDir(opts.skillsDir);
  const dest = join(root, name);
  let linked = false;
  let target = dest;
  const exists = existsSync(dest) || (() => { try { lstatSync(dest); return true; } catch { return false; } })();
  if (exists) {
    if (lstatSync(dest).isSymbolicLink()) {
      if (!opts.writeThrough) throw new SkillCheckError('skill_activate_conflict', dest + ' is a symlink (often a skill another tool installed); gbrain does not replace it by default.', 'Pass --write-through to write the new files into the folder it points to, or save under another name.');
      linked = true; target = realpathSync(dest); assertWritableSkillsDir(dirname(target));
    }
    if (!statSync(target).isDirectory()) throw new SkillCheckError('skill_activate_conflict', dest + ' exists and is not a skill folder.', 'Move it aside, then activate again.');
    const liveHash = inventoryHash(skillInventory(target).files);
    if (opts.expectLive === undefined || opts.expectLive === null) throw new SkillCheckError('skill_activate_conflict', 'A skill named ' + name + ' is already live at ' + dest + '.', 'Improve the live skill instead (gbrain skills evolve ' + name + '), or rename the draft.');
    if (opts.expectLive !== liveHash) throw new SkillCheckError('skill_activate_conflict', 'The live ' + name + ' changed after the draft was made (someone edited ' + dest + ').', 'Compare first: gbrain skills diff ' + name + ', then re-draft from the live copy.');
  } else if (opts.expectLive) {
    throw new SkillCheckError('skill_activate_conflict', 'The live ' + name + ' is gone from ' + dest + '.', 'Activate it as a new skill (no expected live copy).');
  }
  const parent = dirname(target);
  const rnd = randomBytes(4).toString('hex');
  const staging = join(parent, '.' + name + '.gbrain-staging-' + rnd);
  const old = join(parent, '.' + name + '.gbrain-old-' + rnd);
  mkdirSync(staging, { mode: 0o755 });
  try {
    for (const f of receipt.inventory) {
      mkdirSync(dirname(join(staging, f.path)), { recursive: true });
      copyFileSync(join(draft, f.path), join(staging, f.path));
    }
    if (inventoryHash(skillInventory(staging).files) !== receipt.inventory_sha256) throw new SkillCheckError('skill_activate_conflict', 'The draft changed while it was being copied.', 'Run gbrain skills activate again.');
    if (exists) {
      renameSync(target, old);
      try { renameSync(staging, target); } catch (e) { renameSync(old, target); throw e; }
      rmSync(old, { recursive: true, force: true });
    } else {
      renameSync(staging, target);
    }
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  const advisories = [
    ...receipt.overlap.filter(o => o.score >= 0.75 || o.stolen.length).map(o => 'overlaps ' + o.skill + ' (' + o.score + (o.stolen.length ? ', takes ' + o.stolen.length + ' of its phrases' : '') + ')'),
    ...(receipt.routing.misses.length ? ['did not route: ' + receipt.routing.misses.slice(0, 5).join(' | ')] : []),
  ];
  return { schema_version: 1, name, live_dir: dest, event: exists ? 'updated' : 'created', linked, check: { verdict: receipt.verdict, receipt_sha256: receipt.receipt_sha256 }, advisories, recorded: false, record_note: 'The save log arrives with gskills G5 (gbrain skills saves); this activation is not logged yet.' };
}
