/**
 * gbrain skills check | draft | activate | evolve | diff | undo | versions |
 * retire | candidates (skill loop v2), and the gate for the planned verbs, which exit 2 with
 * skills_subcommand_unavailable instead of printing the skill list. The router
 * (src/cli/command-route.ts, SKILLS_LOOP_VERBS) sends these here before any
 * engine or brain is touched. Every verb but check and draft finds the skills
 * folder with G5's save-dir resolution (--skills-dir wins), and activate, undo
 * and retire write one line to the skill save log.
 */
import { randomBytes } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, chmodSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve as resolvePath, sep } from 'node:path';
import { exitCliError, usageError } from '../cli/cli-error.ts';
import { hostOnlyRefusal } from '../core/brain-resolver.ts';
import { setCliExitVerdict } from '../core/cli-force-exit.ts';
import { OperationError, opError } from '../core/ops/contract.ts';
import type { RegistryCode } from '../core/error-registry.ts';
import { parseSkillFrontmatter } from '../core/skill-frontmatter.ts';
import { applyRedaction, planRedaction, type EchoDictionary } from '../core/secret-scan.ts';
import { unifiedDiff } from '../core/skillpack/diff-text.ts';
import { checkSkill, inventoryHash, isOptimizerPath, skillInventory, versionHash, withModes, writeCheckReceipt, SkillCheckError, EXAMPLES_FILE, type CheckHarness, type CheckTarget } from '../core/skills/check.ts';
import { activateDraft, assertWritableSkillsDir, createDraft, draftsRoot, placeSkill, resolveDraft } from '../core/skills/drafts.ts';
import { lockSkill, readVersions, snapshotSkill, undoTarget, versionFiles, type VersionEntry } from '../core/skills/versions.ts';
import { CANDIDATE_ID_RE, dismissCandidate, listCandidates, RETIRE_IDLE_DAYS } from '../core/skills/candidates.ts';
import { NativeLockUnavailableError } from '../core/persistence/native-lock.ts';
import type { BrainEngine } from '../core/engine.ts';
import { resolveSkillSaveDir, SaveDirUnresolved, type SaveDirAnswer } from './skill-save-dir.ts';
import { recordSkillSave, unrecordedNotice } from './skill-save-log.ts';
import { fetchKnownNamesFromBrain } from './skill-brain-bridge.ts';
import {
  deleteSkillAfterRetire,
  disablePersonalSource,
  enablePersonalSource,
  enrollFollowDir,
  inspectPersonalSource,
  leaveFollowDir,
  publishSkillAfterActivate,
  readFollowState,
  rollbackSkillAfterUndo,
  syncFollowDir,
} from './skill-follow.ts';
import {
  approveShareProposal,
  listShareProposals,
  previewAndProposeShare,
  rejectShareProposal,
  ShareStructuredError,
  showShareProposal,
  type ShareProposalStatus,
} from './skill-share.ts';

const CMD = 'skills';
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
/** evolve's record, inside the draft, of the live version it copied; activate trusts it only when the undo history holds that evolve copy. */
const EVOLVE_BASE_FILE = '.gbrain-evolve-base';
/** diff compares two files line by line only while lines(live) x lines(draft) stays under this, so a line-heavy file cannot exhaust memory. */
const DIFF_MAX_CELLS = 4_000_000;
const badName = (name: string) => new SkillCheckError('skill_check_failed', '"' + name + '" is not a skill name (lowercase letters, digits and dashes, up to 64).', 'Use the skill\'s folder name; in a draft, fix name: in its SKILL.md.');
const FOLDER = ['--skills-dir', '--harness', '--agent'] as const;
/** v2 verbs built so far; scripts/build-public-surface.ts lists them in the stable promise. */
export const SKILLS_LOOP_CLI = {
  check: { valued: ['--harness', '--target', '--example'], booleans: ['--json'] },
  draft: { valued: ['--description'], booleans: ['--json'] },
  activate: { valued: [...FOLDER, '--source'], booleans: ['--no-publish', '--json'] },
  evolve: { valued: FOLDER, booleans: ['--json'] },
  diff: { valued: FOLDER, booleans: ['--json'] },
  undo: { valued: [...FOLDER, '--to'], booleans: ['--force', '--no-publish', '--json'] },
  versions: { valued: FOLDER, booleans: ['--json'] },
  retire: { valued: FOLDER, booleans: ['--no-publish', '--json'] },
  candidates: { valued: [...FOLDER, '--dismiss'], booleans: ['--json'] },
  'personal-source': { valued: ['--source', '--path'], booleans: ['--enable', '--disable', '--revoke-source', '--yes', '--json'] },
  'follow-dir': { valued: ['--dir', '--source'], booleans: ['--enroll', '--sync', '--leave', '--yes', '--json'] },
  share: { valued: [...FOLDER, '--to', '--pack', '--source', '--status', '--show', '--approve', '--reject', '--expect-hash', '--reason'], booleans: ['--dry-run', '--yes', '--list', '--json'] },
} as const;
/** v2 verbs reserved for future releases; empty once personal-source, follow-dir and share ship. */
export const SKILLS_LOOP_PLANNED: readonly string[] = [] as const;

const HELP = 'Usage: gbrain skills <check|draft|activate|evolve|diff|undo|versions|retire|candidates|personal-source|follow-dir|share> [options]\n\n' +
  'Test a skill before it goes live, put it live, change it with a diff, and undo. No brain connection or key is needed.\n' +
  'Folder options (activate, evolve, diff, undo, versions, retire, candidates): --skills-dir <absolute folder> [--harness claude-code|codex|openclaw]\n' +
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
  '        the versions kept for undo (newest first; the last 20 per folder, none older than 90 days except the newest two)\n' +
  '  gbrain skills retire <name> [folder options] [--json]\n' +
  '        keeps the live skill as a version, then removes it from the folder; gbrain skills undo <name> puts it back\n' +
  '  gbrain skills candidates [--dismiss <id>] [folder options] [--json]\n' +
  '        skills to retire (not surfaced by skill loading for 30 days); --dismiss never offers that one again\n' +
  '  gbrain skills personal-source [--enable | --disable] [--source <id>] [--path <dir>] [--yes] [--json]\n' +
  '        inspect, enable or disable the dedicated owner-only personal skills source on a personal brain\n' +
  '  gbrain skills follow-dir [--enroll | --sync | --leave] [--dir <path>] [--source <id>] [--yes] [--json]\n' +
  '        follow your personal skills source into a local folder with quarantine, audience: owner and revoked cleanup\n' +
  '  gbrain skills share <name|dir> --to <source> [--dry-run] [--yes] [--json]\n' +
  '        scrub against G8 known names + secrets, preview outbound bundle, and create or review team share proposals\n' +
  '        (--list | --show <id> | --approve <id> [--expect-hash <sha>] --yes | --reject <id> [--reason <text>])\n';

function fail(e: unknown, json: boolean): never {
  if (e instanceof ShareStructuredError) exitCliError(e.op, CMD, { json, extra: e.extra });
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
/** The live folder's real path; for a folder that is gone (retired, deleted), its real parent plus its name, so its history is still found. */
const liveReal = (dest: string) => existsSync(dest) ? realpathSync(dest) : existsSync(dirname(dest)) ? join(realpathSync(dirname(dest)), basename(dest)) : dest;
/** What a live skill folder holds that a version does not keep, so undo could not put it back as it was: dot files, skillopt/, anything not a regular file or folder, an empty folder, or a folder narrower than undo recreates it. Up to five. */
function unkeptFiles(dir: string, kept: ReadonlySet<string>): string[] {
  const extra: string[] = [];
  let seen = 0;
  const umask = process.umask();
  const walk = (rel: string) => {
    const ents = readdirSync(join(dir, rel), { withFileTypes: true });
    const mode = statSync(join(dir, rel)).mode & 0o777;
    const restored = (rel ? 0o777 : 0o755) & ~umask;
    if (restored & ~mode) extra.push((rel || '.') + '/ (permissions ' + mode.toString(8) + '; undo would make it ' + restored.toString(8) + ')');
    if (rel && !ents.length) extra.push(rel + '/ (an empty folder)');
    for (const ent of ents) {
      if (extra.length >= 5) return;
      if (++seen > 4096) { extra.push('(more than 4096 entries)'); return; }
      const p = rel ? join(rel, ent.name) : ent.name;
      if (ent.isDirectory()) walk(p);
      else if (!kept.has(p)) extra.push(p);
    }
  };
  walk('');
  return extra;
}
const liveHashOf = (dest: string) => { if (!existsSync(dest)) return null; const d = realpathSync(dest); return versionHash(withModes(d, skillInventory(d, { live: true }).files)); };
/** The live version a draft records, read only from a small regular file and never through a link; anything else reads as no record. */
function readBase(file: string): string | null {
  let fd: number;
  try { fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)); } catch { return null; }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > 80) return null;
    const buf = Buffer.alloc(80);
    const s = buf.subarray(0, readSync(fd, buf, 0, buf.length, 0)).toString('utf8').trim();
    return /^[0-9a-f]{64}$/.test(s) ? s : null;
  } finally { closeSync(fd); }
}
const writeBase = (file: string, version: string) => { const tmp = file + '.tmp-' + randomBytes(4).toString('hex'); writeFileSync(tmp, version + '\n', { mode: 0o600, flag: 'wx' }); renameSync(tmp, file); };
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

async function runSkillSyncVerb(
  sub: 'personal-source' | 'follow-dir' | 'share',
  pos: string[],
  vals: Record<string, string[]>,
  flags: Set<string>,
  json: boolean,
  bridgeOpts?: { connectEngine?: () => Promise<BrainEngine> },
): Promise<void> {
  if (sub === 'personal-source') {
    if (pos.length) exitCliError(usageError('gbrain skills personal-source takes no positional arguments.', 'Use gbrain skills personal-source [--enable | --disable] [--source <id>] [--yes] [--json].'), CMD, { json });
    if (flags.has('--enable') && flags.has('--disable')) exitCliError(usageError('Pass either --enable or --disable, not both.', 'Example: gbrain skills personal-source --enable --yes'), CMD, { json });
    const source = vals['--source']?.[0];
    const rootPath = vals['--path']?.[0];
    if (flags.has('--enable')) {
      const res = await enablePersonalSource({ ...bridgeOpts, source, rootPath, yes: flags.has('--yes'), env: process.env });
      out({ schema_version: 1, ...res }, json, 'Enabled personal skills source ' + res.source_id + ' (mode: ' + res.mode + ', default memory source untouched).');
      return;
    }
    if (flags.has('--disable')) {
      const res = await disablePersonalSource({ ...bridgeOpts, source, revokeSource: flags.has('--revoke-source'), env: process.env });
      out({ schema_version: 1, ...res }, json, 'Disabled personal skill follow for ' + res.source_id + (res.host_policy_revoked ? ' (host source policy revoked).' : ' (this machine only).'));
      return;
    }
    const res = await inspectPersonalSource({ ...bridgeOpts, source, env: process.env });
    out({ schema_version: 1, ...res }, json, 'personal-source ' + res.source_id + ': ' + (res.available ? 'ready (' + res.skills_count + ' skill(s))' : 'unavailable' + (res.reason ? ' — ' + res.reason : '')));
    return;
  }
  if (sub === 'follow-dir') {
    if (pos.length) exitCliError(usageError('gbrain skills follow-dir takes no positional arguments.', 'Use gbrain skills follow-dir [--enroll | --sync | --leave] [--dir <path>] [--source <id>] [--yes] [--json].'), CMD, { json });
    const modeCount = ['--enroll', '--sync', '--leave'].filter(f => flags.has(f)).length;
    if (modeCount > 1) exitCliError(usageError('Pass at most one of --enroll, --sync or --leave.', 'Example: gbrain skills follow-dir --sync --json'), CMD, { json });
    const dir = vals['--dir']?.[0];
    const source = vals['--source']?.[0];
    if (flags.has('--enroll')) {
      const res = await enrollFollowDir({ ...bridgeOpts, dir, source, yes: flags.has('--yes'), env: process.env });
      out({ schema_version: 1, ...res }, json, ['Enrolled ' + res.dir + ' following ' + res.source_id + ' (' + res.synced.length + ' synced, ' + res.quarantined.length + ' quarantined).', ...res.notices].join('\n'));
      return;
    }
    if (flags.has('--sync')) {
      const res = await syncFollowDir({ ...bridgeOpts, source, env: process.env });
      out({ schema_version: 1, ...res }, json, ['Synced ' + res.dir + ' from ' + res.source_id + ' (' + res.synced.length + ' updated, ' + res.unchanged.length + ' unchanged, ' + res.removed.length + ' removed, ' + res.quarantined.length + ' quarantined).', ...res.notices].join('\n'));
      if (res.revoked) setCliExitVerdict(1);
      return;
    }
    if (flags.has('--leave')) {
      const res = await leaveFollowDir({ ...bridgeOpts, env: process.env });
      out({ schema_version: 1, ...res }, json, 'Left personal skill follow' + (res.dir ? ' (' + res.dir + ', removed ' + res.removed.length + ' skill(s))' : '') + '.');
      return;
    }
    const st = readFollowState(process.env);
    const summary = st
      ? { schema_version: 1, ...st, skills_count: Object.keys(st.skills).length, quarantined_count: Object.keys(st.quarantined).length }
      : { schema_version: 1, enrolled: false, dir: null, source_id: null, skills: {}, quarantined: {}, skills_count: 0, quarantined_count: 0 };
    out(summary, json, st?.enrolled
      ? 'follow-dir ' + st.dir + ' -> ' + st.source_id + ' (' + Object.keys(st.skills).length + ' synced, ' + Object.keys(st.quarantined).length + ' quarantined)'
      : 'Not enrolled in personal skill follow. Run: gbrain skills follow-dir --enroll --yes');
    return;
  }
  const actions = [
    ...(flags.has('--list') ? ['--list'] : []),
    ...(['--show', '--approve', '--reject'] as const).flatMap(f => (vals[f] ?? []).map(() => f)),
  ];
  if (actions.length > 1) {
    exitCliError(
      usageError(
        `Pass only one of --list, --show, --approve or --reject (got ${actions.join(' and ')}).`,
        'Run one action per command, for example gbrain skills share --list --json, then gbrain skills share --reject <proposal_id> --json.',
      ),
      CMD,
      { json },
    );
  }
  if (flags.has('--list')) {
    const statusVal = vals['--status']?.[0] as ShareProposalStatus | undefined;
    if (statusVal && !['proposed', 'pending', 'published', 'rejected'].includes(statusVal)) {
      exitCliError(usageError('--status must be proposed, pending, published or rejected.', 'Example: gbrain skills share --list --status proposed --json'), CMD, { json });
    }
    const proposals = await listShareProposals({ ...bridgeOpts, source: vals['--source']?.[0], status: statusVal, env: process.env });
    out({ schema_version: 1, proposals }, json, proposals.length
      ? proposals.map(p => p.proposal_id + '  ' + p.status + '  ' + p.skill_name + ' -> ' + p.source_id + '  ' + short(p.inventory_sha256)).join('\n')
      : 'No share proposals found.');
    return;
  }
  const showId = vals['--show']?.[0];
  if (showId) {
    const res = await showShareProposal(showId, { ...bridgeOpts, env: process.env });
    out({ schema_version: 1, proposal: res }, json, res.proposal_id + ' (' + res.status + '): ' + res.skill_name + ' -> ' + res.source_id + ' hash ' + short(res.inventory_sha256) + ' hashes_verified=' + res.hashes_verified);
    return;
  }
  const approveId = vals['--approve']?.[0];
  const rejectId = vals['--reject']?.[0];
  if (flags.has('--dry-run') && (approveId || rejectId)) {
    exitCliError(usageError('--dry-run cannot be combined with --approve or --reject.', 'Use gbrain skills share --show <proposal_id> --json to inspect a proposal without mutating it.'), CMD, { json });
  }
  if (approveId) {
    const res = await approveShareProposal(approveId, { ...bridgeOpts, expectHash: vals['--expect-hash']?.[0], yes: flags.has('--yes'), env: process.env });
    out({ schema_version: 1, ...res }, json, 'Proposal ' + res.proposal_id + ' ' + res.status + ': ' + res.skill_name + ' -> ' + res.source_id + (res.revision ? ' rev ' + res.revision.slice(0, 8) : ''));
    return;
  }
  if (rejectId) {
    const res = await rejectShareProposal(rejectId, { ...bridgeOpts, reason: vals['--reason']?.[0], env: process.env });
    out({ schema_version: 1, ...res }, json, 'Rejected proposal ' + res.proposal_id + ' (' + res.skill_name + ' -> ' + res.source_id + '): ' + res.decision_reason);
    return;
  }
  if (pos.length !== 1) exitCliError(usageError('gbrain skills share takes one skill name or folder plus --to <source>.', 'Example: gbrain skills share weekly-report --to team-skills --dry-run --json'), CMD, { json });
  const to = vals['--to']?.[0];
  if (!to) exitCliError(usageError('gbrain skills share requires --to <source>.', 'Example: gbrain skills share weekly-report --to team-skills --dry-run --json'), CMD, { json });
  const explicitLiveDir = Boolean(vals['--skills-dir']?.[0] || vals['--harness']?.[0] || vals['--agent']?.[0]);
  let targetDir: string;
  if (explicitLiveDir) {
    const sd = await saveDir(vals, json);
    targetDir = join(sd.dir, pos[0]!);
  } else {
    targetDir = resolveDraft(pos[0]!, process.env);
    if (!existsSync(join(targetDir, 'SKILL.md'))) {
      try {
        const sd = await saveDir(vals, json);
        const candidate = join(sd.dir, pos[0]!);
        if (existsSync(join(candidate, 'SKILL.md'))) targetDir = candidate;
      } catch { /* silent-read-ok: positional arg may name a direct folder path when no harness save-dir is configured */ }
    }
  }
  const res = await previewAndProposeShare(targetDir, {
    ...bridgeOpts,
    to,
    packId: vals['--pack']?.[0],
    harness: harnessOf(vals['--harness']?.[0]),
    dryRun: flags.has('--dry-run'),
    yes: flags.has('--yes'),
    env: process.env,
  });
  if (res.status === 'preview') {
    out({ schema_version: 1, ...res.preview }, json, [
      'dry-run share ' + res.preview.skill_name + ' -> ' + res.preview.source_id + ' (pack: ' + res.preview.pack_id + ')',
      'files: ' + res.preview.file_count + ', bytes: ' + res.preview.total_bytes + ', hash: ' + short(res.preview.inventory_sha256),
      'scrub: pass (G8 known_names: 0 hits, secrets: 0 hits)',
      ...res.preview.outbound_files.map(f => '  ' + f.path + '  ' + f.bytes + 'B  ' + short(f.sha256) + '  [' + f.file_class + ']'),
    ].join('\n'));
    return;
  }
  const p = res.proposal!;
  const approveCommand = 'gbrain skills share --approve ' + p.proposal_id + ' --expect-hash ' + p.inventory_sha256 + ' --yes';
  out({
    schema_version: 1,
    status: p.status,
    proposal_id: p.proposal_id,
    skill_name: p.skill_name,
    source_id: p.source_id,
    pack_id: p.pack_id,
    inventory_sha256: p.inventory_sha256,
    total_bytes: p.total_bytes,
    file_hashes: p.file_hashes,
    outbound_files: p.outbound_files,
    scrub: p.scrub,
    approve_command: approveCommand,
  }, json, 'Proposed ' + p.skill_name + ' -> ' + p.source_id + ' (proposal ' + p.proposal_id + ', status: proposed, hash: ' + short(p.inventory_sha256) + ').\nPublisher approval: ' + approveCommand);
}

export async function runSkillsLoop(args: string[], bridgeOpts?: { connectEngine?: () => Promise<BrainEngine> }): Promise<void> {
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
    if (sub === 'candidates') {
      if (pos.length) exitCliError(usageError('gbrain skills candidates takes no name.', 'Run gbrain skills candidates, or gbrain skills candidates --dismiss <id>.'), CMD, { json });
      const dismiss = vals['--dismiss']?.[0];
      if (dismiss !== undefined && !CANDIDATE_ID_RE.test(dismiss)) exitCliError(usageError('--dismiss takes a candidate id from gbrain skills candidates (16 hex characters).', 'Example: gbrain skills candidates --dismiss 1a2b3c4d5e6f7a8b'), CMD, { json });
      const sd = await saveDir(vals, json);
      if (dismiss) {
        dismissCandidate(dismiss, process.env);
        out({ schema_version: 1, dismissed: dismiss }, json, 'Candidate ' + dismiss + ' will not be offered again.');
        return;
      }
      const r = listCandidates(sd.dir, process.env, new Date(), sd.harness === 'claude-code' || sd.harness === 'codex' ? sd.harness : null);
      const retire = r.kinds.find(k => k.kind === 'retire')!;
      out(r, json, [
        ...r.candidates.map(k => 'retire ' + k.skill + ': not surfaced ' + (k.last_surfaced ? 'since ' + k.last_surfaced : 'in the last ' + k.window) + ' (' + k.command.map(a => /^[\w@%+=:,./-]+$/.test(a) ? a : "'" + a.replace(/'/g, "'\\''") + "'").join(' ') + '; to never offer it again: gbrain skills candidates --dismiss ' + k.id + ')'),
        ...(retire.status === 'checked' ? (r.candidates.length ? [] : ['No skill in ' + sd.dir + ' to retire: each came up in the last ' + RETIRE_IDLE_DAYS + ' days or changed since.']) : ['retire: ' + retire.status + ' (' + retire.reason + '). ' + retire.why + (retire.fix ? ' Run: ' + retire.fix.argv.join(' ') : '')]),
        ...(retire.status === 'checked' && r.unobservable ? [r.unobservable + ' pinned or hand-only skill' + (r.unobservable === 1 ? ' is' : 's are') + ' never offered: skill loading cannot see whether ' + (r.unobservable === 1 ? 'it is' : 'they are') + ' used.'] : []),
        ...(r.dismissed ? [r.dismissed + ' dismissed candidate' + (r.dismissed === 1 ? '' : 's') + ' not shown.'] : []),
      ].join('\n'));
      return;
    }
    if (sub === 'personal-source' || sub === 'follow-dir' || sub === 'share') {
      const refusal = hostOnlyRefusal('gbrain skills ' + sub);
      if (refusal) exitCliError(usageError(refusal, 'Run it again with --brain host to use the host brain.'), CMD, { json });
      await runSkillSyncVerb(sub, pos, vals, flags, json, bridgeOpts);
      return;
    }
    if (pos.length !== 1) exitCliError(usageError('gbrain skills ' + sub + ' takes one ' + (['evolve', 'undo', 'versions', 'retire'].includes(sub) ? 'skill name' : 'draft name or folder') + '.', 'Pass exactly one, for example gbrain skills ' + sub + ' weekly-report.'), CMD);
    const arg = pos[0]!;
    if (sub === 'check') {
      const target = (vals['--target']?.[0] ?? 'local') as CheckTarget;
      if (!['local', 'personal', 'shared'].includes(target)) exitCliError(usageError('--target must be local, personal or shared.', 'Omit it for local.'), CMD);
      const g8 = target === 'shared' ? await fetchKnownNamesFromBrain({ ...bridgeOpts, env: process.env }) : null;
      const r = await checkSkill(resolveDraft(arg, process.env), {
        harness: harnessOf(vals['--harness']?.[0]),
        target,
        examples: vals['--example'] ?? [],
        env: process.env,
        ...(g8 ? (g8.ok ? { knownNames: g8.people, knownNamesUnavailable: false } : { knownNamesUnavailable: true }) : {}),
      });
      if (resolvePath(r.dir).startsWith(draftsRoot(process.env) + sep)) writeCheckReceipt(r);
      out(r, json, [
        'verdict: ' + r.verdict + (r.name ? ' (' + r.name + ')' : ''),
        'routing: ' + r.routing.routed + ' of ' + r.routing.own_phrases + ' trigger phrases' + (r.routing.phrases_skipped ? ' (' + r.routing.phrases_skipped + ' more not tested)' : '') + ', ' + r.routing.examples_routed + ' of ' + r.routing.examples + ' example requests (catalog: ' + r.catalog + ', word ranking)' + (r.routing.misses.length ? '; missed ' + r.routing.misses.join(', ') : ''),
        ...r.overlap.map(o => 'nearest: ' + o.skill + ' ' + o.score + (o.stolen.length ? ', would take ' + o.stolen.length + ' of its phrases (' + o.stolen.join(', ') + ')' : '')),
        r.privacy.secrets.length ? 'secrets: ' + r.privacy.secrets.map(s => s.file + ':' + s.line + ' ' + s.pattern).join(', ') : 'secrets: none',
        ...(target === 'shared' ? [r.privacy.names_source === 'g8' ? (r.privacy.names ? 'names: ' + (r.privacy.name_hits ?? []).map(h => h.file + ':' + h.line + ' ' + h.slug).join(', ') : 'names: none (G8)') : 'names: unavailable (G8)'] : []),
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
      const base = readBase(baseFile);
      const ownDraft = (name: string) => draftDir === join(draftsRoot(process.env), name);
      const expectLiveFor = (name: string) => {
        const dest = join(sd.dir, name);
        if (!existsSync(dest) || !base || !ownDraft(name)) return null;
        return versionsAt(name, dest).find(e => (e.event === 'evolve-base' || e.event === 'activated') && (e.inventory_sha256 === base || e.legacy_id === base))?.inventory_sha256 ?? null;
      };
      let w: ReturnType<typeof afterWrite> = { recorded: false, cursor: null, notes: [] };
      const r = await activateDraft(arg, { skillsDir: sd.dir, harness, env: process.env, expectLiveFor, lock: name => lockSkill(name, process.env), onPlaced: p => {
        w = afterWrite(p.name, p.live_dir, sd, 'gbrain-activate', { prev_skill_md_sha256: p.prev_skill_md_sha256, check: p.check });
        if (!ownDraft(p.name)) return;
        try { writeBase(baseFile, liveHashOf(p.live_dir)!); } catch (e) { w.notes.push('this draft cannot replace the live skill again, because its record of the live version was not written: ' + (e instanceof Error ? e.message : String(e))); }
      } });
      const pub = await publishSkillAfterActivate(r.name, r.live_dir, { ...bridgeOpts, noPublish: flags.has('--no-publish'), source: vals['--source']?.[0], env: process.env });
      if (pub.warning) w.notes.push(pub.warning);
      out({ ...r, recorded: w.recorded, cursor: w.cursor, notes: w.notes, ...(pub.attempted ? { publish: pub } : {}) }, json,
        r.event + ' ' + r.name + ' at ' + r.live_dir + ' (check: ' + r.check.verdict + ')' +
        (pub.line ? '\n' + pub.line : '') +
        [...r.advisories.map(a => '\nadvisory: ' + a), ...w.notes.map(n => '\nnote: ' + n)].join(''));
      return;
    }
    if (sub === 'diff') {
      const draft = resolveDraft(arg, process.env);
      if (!existsSync(join(draft, 'SKILL.md'))) throw new SkillCheckError('skill_check_failed', 'No draft at ' + draft + '.', 'Create one with gbrain skills draft <name> or gbrain skills evolve <name>.');
      const name = parseSkillFrontmatter(readFileSync(join(draft, 'SKILL.md'), 'utf8'))?.name?.trim() || basename(draft);
      if (!NAME_RE.test(name)) throw badName(name);
      const dest = join(sd.dir, name);
      refuseLinked(dest);
      const liveDir = existsSync(dest) ? realpathSync(dest) : null;
      const before = liveDir ? skillInventory(liveDir, { live: true }).contents : new Map<string, Buffer>();
      const after = skillInventory(draft, { live: true }).contents;
      const paths = [...new Set([...before.keys(), ...after.keys()])].filter(p => !isOptimizerPath(p)).sort();
      const echoValues: EchoDictionary = new Map();
      const plans = paths.map(p => [before, after].map(m => m.has(p) ? planRedaction(m.get(p)!.toString('utf8'), { echoValues }) : null));
      const execBits = (dir: string | null, m: Map<string, Buffer>, p: string) => dir && m.has(p) ? statSync(join(dir, p)).mode & 0o111 : 0;
      const lines = (s: string) => s.split('\n').length;
      const files = paths.flatMap((p, i) => {
        const both = before.has(p) && after.has(p);
        const same = both && before.get(p)!.equals(after.get(p)!);
        const [liveBits, draftBits] = [execBits(liveDir, before, p), execBits(draft, after, p)];
        const modeChange = liveBits !== draftBits;
        if (same && !modeChange) return [];
        const [a, b] = plans[i]!.map(r => r ? applyRedaction(r) : '') as [string, string];
        const status = !before.has(p) ? 'added' : !after.has(p) ? 'removed' : same ? 'mode' : 'changed';
        const text = same ? '' : lines(a) * lines(b) > DIFF_MAX_CELLS ? status + ' ' + p + ' (' + lines(a) + ' to ' + lines(b) + ' lines, too many to compare line by line)\n' : unifiedDiff(a, b, { oldPath: 'live/' + p, newPath: 'draft/' + p });
        return [{ path: p, status, diff: text + (modeChange ? 'mode ' + p + ': execute bits ' + liveBits.toString(8) + ' -> ' + draftBits.toString(8) + '\n' : ''), ...(modeChange ? { executable: draftBits !== 0 } : {}) }];
      });
      const scrub = (s: string) => applyRedaction(planRedaction(s, { echoValues }));
      out(JSON.parse(scrub(JSON.stringify({ schema_version: 1, name, draft, live_dir: dest, live: existsSync(dest), files }))), json, scrub(files.length ? files.map(f => f.diff || f.status + ' ' + f.path + '\n').join('') : 'No changes between the draft and the live ' + name + '.'));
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
    if (sub === 'retire') {
      refuseLinked(dest);
      const root = assertWritableSkillsDir(sd.dir);
      const held = lockSkill(name, process.env);
      try {
        const live = join(root, name);
        const missing = () => new SkillCheckError('skill_version_not_found', 'No live skill named ' + name + ' in ' + sd.dir + '.', 'Pass the folder that holds it with --skills-dir; gbrain skills versions ' + name + ' lists what is kept.');
        const st = (() => { try { return lstatSync(live); } catch { return null; /* silent-read-ok: a folder that is not there is the missing-skill refusal below */ } })();
        if (!st) throw missing();
        refuseLinked(live);
        if (!st.isDirectory() || !existsSync(join(live, 'SKILL.md'))) throw missing();
        const keptBy = (dir: string) => new Set(skillInventory(dir, { live: true }).files.filter(f => !isOptimizerPath(f.path)).map(f => f.path));
        const refuseUnkept = (dir: string) => { const extra = unkeptFiles(dir, keptBy(dir)); if (extra.length) throw new SkillCheckError('skill_activate_conflict', dest + ' holds files a kept version leaves out, so undo could not put them back: ' + extra.join(', ') + '.', 'Move them out of ' + dest + ' (skillopt/ keeps optimizer history), then retire again.'); };
        refuseUnkept(live);
        const entry = snapshotSkill(name, live, 'retired', process.env);
        versionFiles(name, entry, process.env);
        const parked = join(root, '.' + name + '.gbrain-retired-' + randomBytes(4).toString('hex'));
        renameSync(live, parked);
        try {
          const moved = lstatSync(parked);
          if (moved.isSymbolicLink() || moved.ino !== st.ino || moved.dev !== st.dev) throw new SkillCheckError('skill_activate_conflict', dest + ' was replaced while gbrain was retiring it.', 'Look at what is in ' + dest + ', then run gbrain skills retire ' + name + ' again.');
          refuseUnkept(parked);
          if (versionHash(withModes(parked, skillInventory(parked, { live: true }).files)) !== entry.inventory_sha256) throw new SkillCheckError('skill_activate_conflict', name + ' at ' + dest + ' changed while gbrain was retiring it.', 'Run gbrain skills retire ' + name + ' again.');
        } catch (e) {
          try { renameSync(parked, live); } catch { throw new SkillCheckError('skill_activate_conflict', name + ' could not be put back at ' + dest + ' after the retire stopped; its files are at ' + parked + '.', 'Move ' + parked + ' back to ' + dest + ' by hand, then run gbrain skills retire ' + name + ' again.'); }
          throw e;
        }
        const notes: string[] = [];
        try { rmSync(parked, { recursive: true, force: true }); } catch (e) { notes.push('the retired copy at ' + parked + ' was not fully removed: ' + (e instanceof Error ? e.message : String(e))); }
        let recorded = false; let cursor: string | null = null;
        try { ({ cursor } = recordSkillSave({ saver: 'gbrain-retire', event: 'deleted', dir: live, extra: { skill: name, save_dir_source: sd.source, harness: sd.harness, agent: sd.agent, prev_skill_md_sha256: entry.skill_md_sha256 }, env: process.env })); recorded = true; }
        catch (e) { notes.push(unrecordedNotice(dest, 'gbrain-retire', e, false).why); }
        const pub = await deleteSkillAfterRetire(name, { ...bridgeOpts, liveDir: live, noPublish: flags.has('--no-publish'), env: process.env });
        if (pub.warning) notes.push(pub.warning);
        out({ schema_version: 1, name, live_dir: dest, retired: entry.inventory_sha256, recorded, cursor, notes, ...(pub.attempted ? { publish: pub } : {}) }, json,
          'Retired ' + name + ' from ' + sd.dir + ' (version ' + short(entry.inventory_sha256) + ' kept). gbrain skills undo ' + name + ' puts it back.' +
          (pub.line ? '\n' + pub.line : '') +
          notes.map(n => '\nnote: ' + n).join(''));
      } finally { held.release(); }
      return;
    }
    if (sub === 'evolve') {
      refuseLinked(dest);
      const held = lockSkill(name, process.env);
      try {
        if (!existsSync(join(dest, 'SKILL.md'))) throw new SkillCheckError('skill_version_not_found', 'No live skill named ' + name + ' in ' + sd.dir + '.', 'Pass the folder that holds it with --skills-dir, or start a new skill with gbrain skills draft ' + name + '.');
        const draft = join(draftsRoot(process.env), name);
        const liveHash = liveHashOf(dest);
        const activated = existsSync(draft) && versionHash(withModes(draft, skillInventory(draft, { live: true }).files)) === liveHash;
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
        writeBase(join(draft, EVOLVE_BASE_FILE), base.inventory_sha256);
        out({ schema_version: 1, name, draft, live_dir: dest, base_version: base.inventory_sha256 }, json, 'Draft of the live ' + name + ' at ' + draft + '. Edit it, then: gbrain skills diff ' + name + ', gbrain skills check ' + name + ', gbrain skills activate ' + name);
      } finally { held.release(); }
      return;
    }
    const to = vals['--to']?.[0];
    if (to !== undefined && !/^[0-9a-f]{7,64}$/.test(to)) exitCliError(usageError('--to takes a version from gbrain skills versions (7 or more hex characters).', 'Example: gbrain skills undo ' + name + ' --to 1a2b3c4d5e6f'), CMD, { json });
    refuseLinked(dest);
    const held = lockSkill(name, process.env);
    try {
      const entries = versionsAt(name, dest);
      const live = liveHashOf(dest);
      const known = entries.at(-1);
      const handEdit = !!(live && known && live !== known.inventory_sha256);
      if (handEdit && !flags.has('--force')) throw new SkillCheckError('skill_activate_conflict', name + ' at ' + dest + ' was changed by hand after gbrain last wrote it (live version ' + short(live) + ').', 'Pass --force to keep the hand edit in the undo history and restore anyway; gbrain skills versions ' + name + ' lists what is kept.');
      const target = to ? [...entries].reverse().find(e => e.inventory_sha256.startsWith(to)) ?? [...entries].reverse().find(e => inventoryHash(e.files).startsWith(to)) : undoTarget(entries, live);
      if (!target) throw new SkillCheckError('skill_version_not_found', to ? 'No kept version of ' + name + ' starts with ' + to + '.' : 'gbrain has no earlier version of ' + name + ' in ' + sd.dir + '.', 'gbrain skills versions ' + name + ' lists the versions kept.');
      if (target.inventory_sha256 === live) throw new SkillCheckError('skill_version_not_found', 'Version ' + short(live) + ' of ' + name + ' is already live.', 'Pick another version from gbrain skills versions ' + name + '.');
      const files = versionFiles(name, target, process.env);
      if (handEdit) snapshotSkill(name, realpathSync(dest), 'hand-edit', process.env);
      const prev = existsSync(dest) ? skillInventory(realpathSync(dest), { live: true }).files.find(f => f.path === 'SKILL.md')?.sha256 ?? null : null;
      const placed = placeSkill(name, sd.dir, files, inventoryHash(target.files), { expectLive: live });
      const w = afterWrite(name, placed.dest, sd, 'gbrain-undo', { prev_skill_md_sha256: prev, ...(live ? { restored_from: live } : {}) });
      const pub = await rollbackSkillAfterUndo(name, placed.dest, { ...bridgeOpts, noPublish: flags.has('--no-publish'), env: process.env });
      if (pub.warning) w.notes.push(pub.warning);
      out({ schema_version: 1, name, live_dir: placed.dest, restored: target.inventory_sha256, restored_from: live, recorded: w.recorded, cursor: w.cursor, notes: w.notes, ...(pub.attempted ? { publish: pub } : {}) }, json,
        'Restored ' + name + ' to version ' + short(target.inventory_sha256) + ' at ' + placed.dest + (live ? ' (was ' + short(live) + ')' : '') +
        (pub.line ? '\n' + pub.line : '') +
        w.notes.map(n => '\nnote: ' + n).join(''));
    } finally { held.release(); }
  } catch (e) {
    fail(e, json);
  }
}
