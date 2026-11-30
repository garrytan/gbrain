/**
 * gbrain skills check | draft | activate | evolve | diff | undo | versions
 * (skill loop v2), and the gate for the planned verbs, which exit 2 with
 * skills_subcommand_unavailable instead of printing the skill list. The router
 * (src/cli/command-route.ts, SKILLS_LOOP_VERBS) sends these here before any
 * engine or brain is touched. Activate, evolve, diff, undo and versions find
 * the skills folder with G5's save-dir resolution (--skills-dir wins), and
 * activate and undo write one line to the skill save log.
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve as resolvePath, sep } from 'node:path';
import { exitCliError, usageError } from '../cli/cli-error.ts';
import { setCliExitVerdict } from '../core/cli-force-exit.ts';
import { OperationError, opError } from '../core/ops/contract.ts';
import type { RegistryCode } from '../core/error-registry.ts';
import { parseSkillFrontmatter } from '../core/skill-frontmatter.ts';
import { unifiedDiff } from '../core/skillpack/diff-text.ts';
import { checkSkill, isOptimizerPath, skillInventory, versionHash, writeCheckReceipt, SkillCheckError, EXAMPLES_FILE, type CheckHarness, type CheckTarget } from '../core/skills/check.ts';
import { activateDraft, createDraft, draftsRoot, placeSkill, resolveDraft } from '../core/skills/drafts.ts';
import { lockSkill, readVersions, snapshotSkill, undoTarget, versionFiles, type VersionEntry } from '../core/skills/versions.ts';
import { NativeLockUnavailableError } from '../core/persistence/native-lock.ts';
import { resolveSkillSaveDir, SaveDirUnresolved, type SaveDirAnswer } from './skill-save-dir.ts';
import { recordSkillSave, unrecordedNotice } from './skill-save-log.ts';

const CMD = 'skills';
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
/** evolve's record, inside the draft, of the live version it copied; activate trusts it only when the undo history holds that evolve copy. */
const EVOLVE_BASE_FILE = '.gbrain-evolve-base';
const badName = (name: string) => new SkillCheckError('skill_check_failed', '"' + name + '" is not a skill name (lowercase letters, digits and dashes, up to 64).', 'Use the skill\'s folder name; in a draft, fix name: in its SKILL.md.');
const FOLDER = ['--skills-dir', '--harness', '--agent'] as const;
/** v2 verbs built so far; scripts/build-public-surface.ts lists them in the stable promise. */
export const SKILLS_LOOP_CLI = {
  check: { valued: ['--harness', '--target', '--example'], booleans: ['--json'] },
  draft: { valued: ['--description'], booleans: ['--json'] },
  activate: { valued: FOLDER, booleans: ['--json'] },
  evolve: { valued: FOLDER, booleans: ['--json'] },
  diff: { valued: FOLDER, booleans: ['--json'] },
  undo: { valued: [...FOLDER, '--to'], booleans: ['--force', '--json'] },
  versions: { valued: FOLDER, booleans: ['--json'] },
} as const;
/** v2 verbs that later releases add: routed here so they refuse plainly instead of listing skills. */
export const SKILLS_LOOP_PLANNED = ['retire', 'candidates', 'follow-dir', 'personal-source', 'share'] as const;

const HELP = 'Usage: gbrain skills <check|draft|activate|evolve|diff|undo|versions> [options]\n\n' +
  'Test a skill before it goes live, put it live, change it with a diff, and undo. No brain connection or key is needed.\n' +
  'Folder options (activate, evolve, diff, undo, versions): --skills-dir <absolute folder> [--harness claude-code|codex|openclaw]\n' +
  '[--agent <OpenClaw agent id>];\n' +
  'without --skills-dir the folder is the one gbrain skills save-dir prints.\n\n' +
  '  gbrain skills draft <name> [--description <text>] [--json]\n' +
  '        a new draft under GBRAIN_HOME/.gbrain/skill-drafts/<name>/ (SKILL.md and .gbrain-examples.json)\n' +
  '  gbrain skills check <draft name|folder> [--harness claude-code|codex] [--target local|personal|shared]\n' +
  '        [--example "<request>"]... [--json]\n' +
  '        lint, secrets and routing against the skills the harness loads; exit 0 pass or advisory, 1 fail\n' +
  '  gbrain skills activate <draft name|folder> [folder options] [--json]\n' +
  '        checks the draft again, then puts it live in <folder>/<name>; a live name is replaced only from gbrain skills evolve\n' +
  '  gbrain skills evolve <name> [folder options] [--json]\n' +
  '        copies the live skill into a draft of the same name to edit, check and activate\n' +
  '  gbrain skills diff <draft name|folder> [folder options] [--json]\n' +
  '        what activating the draft would change in the live skill\n' +
  '  gbrain skills undo <name> [--to <version>] [--force] [folder options] [--json]\n' +
  '        puts the previous version (or --to <version>) back; refuses a hand-edited live skill without --force\n' +
  '  gbrain skills versions <name> [folder options] [--json]\n' +
  '        the versions kept for undo (newest first; the last 20, none older than 90 days except the newest)\n';

function fail(e: unknown, json: boolean): never {
  if (e instanceof SkillCheckError) exitCliError(opError(e.code as RegistryCode, e.message, e.fix ?? 'See gbrain skills --help.', { docs: 'docs/guides/skill-development.md#' + e.code }), CMD, { json });
  if (e instanceof SaveDirUnresolved) exitCliError(e.error, CMD, { json });
  if (e instanceof OperationError) exitCliError(e, CMD, { json });
  if (e instanceof NativeLockUnavailableError) exitCliError(opError('skill_activate_conflict', 'gbrain could not lock the undo history: ' + e.message + '.', 'Run the command again; if it keeps failing, run gbrain doctor --json.', { docs: 'docs/guides/skill-development.md#skill_activate_conflict' }), CMD, { json });
  throw e;
}

function parse(args: string[], valued: readonly string[], booleans: readonly string[]): { pos: string[]; vals: Record<string, string[]>; flags: Set<string> } {
  const pos: string[] = []; const vals: Record<string, string[]> = {}; const flags = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--help' || a === '-h') { process.stdout.write(HELP); process.exit(0); }
    if (valued.includes(a)) { const v = args[++i]; if (v === undefined || v.startsWith('--') || v === '-h') exitCliError(usageError(a + ' needs a value.', 'Pass it as ' + a + ' <value>, for example gbrain skills check weekly-report --harness claude-code.'), CMD); (vals[a] ??= []).push(v); continue; }
    if (booleans.includes(a)) { flags.add(a); continue; }
    if (a.startsWith('--')) exitCliError(usageError('Unknown flag ' + a + '.', 'Remove ' + a + '; this subcommand takes ' + [...valued, ...booleans].join(', ') + '.', { code: 'unknown_flag' }), CMD);
    pos.push(a);
  }
  return { pos, vals, flags };
}

const harnessOf = (v?: string): CheckHarness | null => {
  if (v === undefined) return process.env.CLAUDECODE || process.env.CLAUDE_CODE_ENTRYPOINT ? 'claude-code' : process.env.CODEX_HOME || process.env.CODEX_SANDBOX || process.env.CODEX_CI ? 'codex' : null;
  if (v === 'claude-code' || v === 'codex') return v;
  exitCliError(usageError('--harness must be claude-code or codex.', 'Pass --harness claude-code or --harness codex.'), CMD);
};

const out = (doc: unknown, json: boolean, human: string) => process.stdout.write(json ? JSON.stringify(doc) + '\n' : human + '\n');
const short = (sha: string | null | undefined) => (sha ?? '').slice(0, 12);

async function saveDir(vals: Record<string, string[]>, json: boolean): Promise<SaveDirAnswer> {
  const dir = vals['--skills-dir']?.[0];
  if (dir !== undefined && !isAbsolute(dir)) exitCliError(usageError('--skills-dir must be an absolute folder.', 'Pass --skills-dir <absolute folder your harness loads>, for example --skills-dir ~/.claude/skills (expanded).'), CMD, { json });
  const h = vals['--harness']?.[0];
  const harness = h === 'openclaw' ? h : h !== undefined ? harnessOf(h) : undefined;
  const agent = vals['--agent']?.[0];
  return resolveSkillSaveDir({ ...(dir ? { skillsDir: dir } : {}), ...(harness !== undefined ? { harness } : {}), ...(agent ? { agent } : {}), env: process.env });
}

const refuseLinked = (dest: string) => {
  const link = (() => { try { return lstatSync(dest).isSymbolicLink(); } catch { return false; } })();
  if (link) throw new SkillCheckError('skill_activate_conflict', dest + ' is a symlink (often a skill another tool installed); gbrain does not read or replace it.', 'Save the draft under another name (change name: in its SKILL.md).');
};
const liveReal = (dest: string) => existsSync(dest) ? realpathSync(dest) : dest;
const liveHashOf = (dest: string) => existsSync(dest) ? versionHash(skillInventory(realpathSync(dest), { live: true }).files) : null;
const versionsAt = (name: string, dest: string) => readVersions(name, process.env).filter(e => e.dir === liveReal(dest));

/** Keep the version gbrain just wrote and log the save; neither failure undoes the write, so each comes back as a note. */
function afterWrite(name: string, dest: string, sd: SaveDirAnswer, saver: 'gbrain-activate' | 'gbrain-undo', extra: { prev_skill_md_sha256: string | null; check?: { verdict: string; receipt_sha256: string }; restored_from?: string }): { recorded: boolean; cursor: string | null; notes: string[] } {
  const notes: string[] = [];
  try { snapshotSkill(name, realpathSync(dest), saver === 'gbrain-undo' ? 'restored' : 'activated', process.env, extra.restored_from ? { restored_from: extra.restored_from } : {}); }
  catch (e) { notes.push('the undo history did not keep this version: ' + (e instanceof Error ? e.message : String(e))); }
  try {
    const r = recordSkillSave({ saver, event: saver === 'gbrain-undo' ? 'restored' : 'saved', dir: dest, extra: { skill: name, save_dir_source: sd.source, harness: sd.harness, agent: sd.agent, ...extra }, env: process.env });
    return { recorded: true, cursor: r.cursor, notes };
  } catch (e) {
    notes.push(unrecordedNotice(dest, saver, e, false).why);
    return { recorded: false, cursor: null, notes };
  }
}

export async function runSkillsLoop(args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  if (sub === undefined || sub === 'help' || sub === '--help' || sub === '-h') { process.stdout.write(HELP); return; }
  if ((SKILLS_LOOP_PLANNED as readonly string[]).includes(sub)) exitCliError(opError('skills_subcommand_unavailable', 'gbrain skills ' + sub + ' is not in this gbrain release yet.', 'Upgrade gbrain (gbrain upgrade) and check gbrain skills --help.', { docs: 'docs/guides/skill-development.md#skills_subcommand_unavailable' }), CMD);
  if (!(sub in SKILLS_LOOP_CLI)) exitCliError(usageError('gbrain skills-loop has no subcommand "' + sub + '".', 'Use one of: ' + Object.keys(SKILLS_LOOP_CLI).join(', ') + '.'), CMD);
  const spec = SKILLS_LOOP_CLI[sub as keyof typeof SKILLS_LOOP_CLI];
  const { pos, vals, flags } = parse(rest, spec.valued, spec.booleans);
  const json = flags.has('--json');
  try {
    if (sub === 'draft') {
      if (pos.length !== 1) exitCliError(usageError('gbrain skills draft takes one name.', 'Example: gbrain skills draft weekly-report'), CMD);
      const r = createDraft(pos[0]!, { description: vals['--description']?.[0], env: process.env });
      out({ schema_version: 1, ...r }, json, 'Draft at ' + r.dir + '. Fill in SKILL.md and 3 to 5 example requests in .gbrain-examples.json, then: gbrain skills check ' + pos[0]);
      return;
    }
    if (pos.length !== 1) exitCliError(usageError('gbrain skills ' + sub + ' takes one ' + (['evolve', 'undo', 'versions'].includes(sub) ? 'skill name' : 'draft name or folder') + '.', 'Pass exactly one, for example gbrain skills ' + sub + ' weekly-report.'), CMD);
    const arg = pos[0]!;
    if (sub === 'check') {
      const target = (vals['--target']?.[0] ?? 'local') as CheckTarget;
      if (!['local', 'personal', 'shared'].includes(target)) exitCliError(usageError('--target must be local, personal or shared.', 'Omit it for local.'), CMD);
      const r = await checkSkill(resolveDraft(arg, process.env), { harness: harnessOf(vals['--harness']?.[0]), target, examples: vals['--example'] ?? [], env: process.env });
      if (resolvePath(r.dir).startsWith(draftsRoot(process.env) + sep)) writeCheckReceipt(r);
      out(r, json, [
        'verdict: ' + r.verdict + (r.name ? ' (' + r.name + ')' : ''),
        'routing: ' + r.routing.routed + ' of ' + r.routing.own_phrases + ' trigger phrases' + (r.routing.phrases_skipped ? ' (' + r.routing.phrases_skipped + ' more not tested)' : '') + ', ' + r.routing.examples_routed + ' of ' + r.routing.examples + ' example requests (catalog: ' + r.catalog + ', word ranking)' + (r.routing.misses.length ? '; missed ' + r.routing.misses.join(', ') : ''),
        ...r.overlap.map(o => 'nearest: ' + o.skill + ' ' + o.score + (o.stolen.length ? ', would take ' + o.stolen.length + ' of its phrases (' + o.stolen.join(', ') + ')' : '')),
        r.privacy.secrets.length ? 'secrets: ' + r.privacy.secrets.map(s => s.file + ':' + s.line + ' ' + s.pattern).join(', ') : 'secrets: none',
        ...r.lint.map(l => l.level + ' ' + l.code + ': ' + l.message),
      ].join('\n'));
      if (r.verdict === 'fail') setCliExitVerdict(1);
      return;
    }
    const sd = await saveDir(vals, json);
    const harness = sd.harness === 'claude-code' || sd.harness === 'codex' ? sd.harness : sd.harness === 'openclaw' ? null : harnessOf();
    if (sub === 'activate') {
      const draftDir = resolvePath(resolveDraft(arg, process.env));
      const baseFile = join(draftDir, EVOLVE_BASE_FILE);
      const base = existsSync(baseFile) ? readFileSync(baseFile, 'utf8').trim() : null;
      const expectLiveFor = (name: string) => {
        const dest = join(sd.dir, name);
        if (!existsSync(dest) || !base || draftDir !== join(draftsRoot(process.env), name)) return null;
        return versionsAt(name, dest).some(e => (e.event === 'evolve-base' || e.event === 'activated') && e.inventory_sha256 === base) ? base : null;
      };
      const r = await activateDraft(arg, { skillsDir: sd.dir, harness, env: process.env, expectLiveFor, lock: name => lockSkill(name, process.env) });
      const w = afterWrite(r.name, r.live_dir, sd, 'gbrain-activate', { prev_skill_md_sha256: r.prev_skill_md_sha256, check: r.check });
      if (base && draftDir === join(draftsRoot(process.env), r.name)) writeFileSync(baseFile, liveHashOf(r.live_dir) + '\n', { mode: 0o600 });
      out({ ...r, recorded: w.recorded, cursor: w.cursor, notes: w.notes }, json, r.event + ' ' + r.name + ' at ' + r.live_dir + ' (check: ' + r.check.verdict + ')' + [...r.advisories.map(a => '\nadvisory: ' + a), ...w.notes.map(n => '\nnote: ' + n)].join(''));
      return;
    }
    if (sub === 'diff') {
      const draft = resolveDraft(arg, process.env);
      if (!existsSync(join(draft, 'SKILL.md'))) throw new SkillCheckError('skill_check_failed', 'No draft at ' + draft + '.', 'Create one with gbrain skills draft <name> or gbrain skills evolve <name>.');
      const name = parseSkillFrontmatter(readFileSync(join(draft, 'SKILL.md'), 'utf8'))?.name?.trim() || basename(draft);
      if (!NAME_RE.test(name)) throw badName(name);
      const dest = join(sd.dir, name);
      refuseLinked(dest);
      const before = existsSync(dest) ? skillInventory(realpathSync(dest), { live: true }).contents : new Map<string, Buffer>();
      const after = skillInventory(draft, { live: true }).contents;
      const files = [...new Set([...before.keys(), ...after.keys()])].filter(p => !isOptimizerPath(p)).sort().flatMap(p => {
        const a = before.get(p)?.toString('utf8') ?? '', b = after.get(p)?.toString('utf8') ?? '';
        if (before.has(p) && after.has(p) && a === b) return [];
        return [{ path: p, status: !before.has(p) ? 'added' : !after.has(p) ? 'removed' : 'changed', diff: unifiedDiff(a, b, { oldPath: 'live/' + p, newPath: 'draft/' + p }) }];
      });
      out({ schema_version: 1, name, draft, live_dir: dest, live: existsSync(dest), files }, json, files.length ? files.map(f => f.diff || f.status + ' ' + f.path + '\n').join('') : 'No changes between the draft and the live ' + name + '.');
      return;
    }
    const name = arg;
    if (!NAME_RE.test(name)) throw badName(name);
    const dest = join(sd.dir, name);
    if (sub === 'versions') {
      const live = liveHashOf(dest);
      const versions = versionsAt(name, dest).reverse().map((e: VersionEntry) => ({ at: e.at, event: e.event, version: e.inventory_sha256, skill_md_sha256: e.skill_md_sha256, files: e.files.length, live: e.inventory_sha256 === live, ...(e.restored_from ? { restored_from: e.restored_from } : {}) }));
      out({ schema_version: 1, name, live_dir: dest, live_version: live, versions }, json, versions.length ? versions.map(v => short(v.version) + '  ' + v.at + '  ' + v.event + (v.live ? '  (live)' : '')).join('\n') : 'No versions of ' + name + ' kept in ' + sd.dir + ' yet; gbrain keeps one each time it activates or restores the skill.');
      return;
    }
    if (sub === 'evolve') {
      refuseLinked(dest);
      if (!existsSync(join(dest, 'SKILL.md'))) throw new SkillCheckError('skill_version_not_found', 'No live skill named ' + name + ' in ' + sd.dir + '.', 'Pass the folder that holds it with --skills-dir, or start a new skill with gbrain skills draft ' + name + '.');
      const draft = join(draftsRoot(process.env), name);
      const liveHash = versionHash(skillInventory(dest, { live: true }).files);
      const activated = existsSync(draft) && versionHash(skillInventory(draft, { live: true }).files) === liveHash;
      if (existsSync(draft) && !activated) throw new SkillCheckError('skill_draft_exists', 'A draft named ' + name + ' already exists at ' + draft + ' and differs from the live skill.', 'Finish it (gbrain skills diff ' + name + ', then activate), or remove it first: rm -r ' + draft);
      mkdirSync(dirname(draft), { recursive: true, mode: 0o700 });
      if (!activated) try { mkdirSync(draft, { mode: 0o700 }); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new SkillCheckError('skill_draft_exists', 'A draft named ' + name + ' already exists at ' + draft + '.', 'Finish it (gbrain skills diff ' + name + ', then activate), or remove it first: rm -r ' + draft); throw e; }
      let base: VersionEntry;
      try { base = snapshotSkill(name, realpathSync(dest), 'evolve-base', process.env); }
      catch (e) { if (!activated) rmSync(draft, { recursive: true, force: true }); throw e; }
      if (!activated) {
        for (const f of versionFiles(name, base, process.env)) { mkdirSync(dirname(join(draft, f.path)), { recursive: true, mode: 0o700 }); writeFileSync(join(draft, f.path), f.data, { mode: f.mode }); chmodSync(join(draft, f.path), f.mode); }
        writeFileSync(join(draft, EXAMPLES_FILE), JSON.stringify({ examples: ['TODO: a request worded differently from the triggers', 'TODO: another', 'TODO: a third'] }, null, 2) + '\n', { mode: 0o600 });
      }
      writeFileSync(join(draft, EVOLVE_BASE_FILE), base.inventory_sha256 + '\n', { mode: 0o600 });
      out({ schema_version: 1, name, draft, live_dir: dest, base_version: base.inventory_sha256 }, json, 'Draft of the live ' + name + ' at ' + draft + '. Edit it, then: gbrain skills diff ' + name + ', gbrain skills check ' + name + ', gbrain skills activate ' + name);
      return;
    }
    const to = vals['--to']?.[0];
    if (to !== undefined && !/^[0-9a-f]{7,64}$/.test(to)) exitCliError(usageError('--to takes a version from gbrain skills versions (7 or more hex characters).', 'Example: gbrain skills undo ' + name + ' --to 1a2b3c4d5e6f'), CMD, { json });
    refuseLinked(dest);
    const entries = versionsAt(name, dest);
    const live = liveHashOf(dest);
    const known = entries.at(-1);
    const handEdit = !!(live && known && live !== known.inventory_sha256);
    if (handEdit && !flags.has('--force')) throw new SkillCheckError('skill_activate_conflict', name + ' at ' + dest + ' was changed by hand after gbrain last wrote it (live version ' + short(live) + ').', 'Pass --force to keep the hand edit in the undo history and restore anyway; gbrain skills versions ' + name + ' lists what is kept.');
    const target = to ? [...entries].reverse().find(e => e.inventory_sha256.startsWith(to)) : undoTarget(entries, live);
    if (!target) throw new SkillCheckError('skill_version_not_found', to ? 'No kept version of ' + name + ' starts with ' + to + '.' : 'gbrain has no earlier version of ' + name + ' in ' + sd.dir + '.', 'gbrain skills versions ' + name + ' lists the versions kept.');
    if (target.inventory_sha256 === live) throw new SkillCheckError('skill_version_not_found', 'Version ' + short(live) + ' of ' + name + ' is already live.', 'Pick another version from gbrain skills versions ' + name + '.');
    const files = versionFiles(name, target, process.env);
    if (handEdit) snapshotSkill(name, realpathSync(dest), 'hand-edit', process.env);
    const prev = existsSync(dest) ? skillInventory(realpathSync(dest), { live: true }).files.find(f => f.path === 'SKILL.md')?.sha256 ?? null : null;
    const placed = placeSkill(name, sd.dir, files, target.inventory_sha256, { expectLive: live, lock: n => lockSkill(n, process.env) });
    const w = afterWrite(name, placed.dest, sd, 'gbrain-undo', { prev_skill_md_sha256: prev, ...(live ? { restored_from: live } : {}) });
    out({ schema_version: 1, name, live_dir: placed.dest, restored: target.inventory_sha256, restored_from: live, recorded: w.recorded, cursor: w.cursor, notes: w.notes }, json, 'Restored ' + name + ' to version ' + short(target.inventory_sha256) + ' at ' + placed.dest + (live ? ' (was ' + short(live) + ')' : '') + w.notes.map(n => '\nnote: ' + n).join(''));
  } catch (e) {
    fail(e, json);
  }
}
