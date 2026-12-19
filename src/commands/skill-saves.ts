/**
 * `gbrain skills save-dir|saved|saves|hooks` (gskills G5, skill loop v2): where an
 * agent saves a new skill, the local, metadata-only log of saves (GBrain's own and,
 * with saves --refresh, observed ones: ./skill-observe.ts), and the skill-saved
 * hook folder (core/skills/save-hooks.ts). Engine-free like src/commands/skill-resolver.ts, which routes
 * here; library: ./skill-save-dir.ts and ./skill-save-log.ts. Exit codes: 0 on
 * success; 1 on a runtime error (skill_save_dir_unresolved, skill_save_invalid,
 * skill_save_log_*); 2 on a usage error or a malformed cursor.
 */
import { join, resolve as resolvePath } from 'node:path';
import { exitCliError, writeCliNotice } from '../cli/cli-error.ts';
import { OperationError, opError } from '../core/ops/contract.ts';
import { resolveSkillSaveDir, SAVE_HARNESSES, SaveDirUnresolved, type SaveHarness } from './skill-save-dir.ts';
import { parseSavesCursor, readSaves, recordSkillSave, SAVER_RE, unrecordedNotice } from './skill-save-log.ts';
import { OBSERVE_HARNESSES, observeSkills, type ObserveHarness, type ObserveResult } from './skill-observe.ts';
import { lastHookOutcomes, listSaveHooks, readHookBatchFile, removeHookBatchFile, runSaveHooks } from '../core/skills/save-hooks.ts';
import { one, parseFlags, SKILLS_RESOLVER_CLI, usage, write } from './skill-resolver.ts';

const CMD = 'skills';

export const HELP_SAVE_DIR = `Usage: gbrain skills save-dir [--harness claude-code|codex|openclaw] [--agent <id>] [--skills-dir <folder>]
        [--skill <name> [--saver <name>]] [--json]

Print the folder an agent should save a new skill in: only the folder on stdout, so
$(gbrain skills save-dir) works. No brain connection is needed and nothing is created.
Order: --skills-dir, GBRAIN_SKILLS_DIR, the OpenClaw workspace (--agent or OPENCLAW_WORKSPACE),
the nearest project skills/ folder with RESOLVER.md or AGENTS.md, ~/.openclaw/workspace (skipped
when another harness runs), the gbrain repo, skills.save_dir, then the harness's own user folder.

  --harness <h>       the harness the skill is for (default: the one running this command)
  --agent <id>        with --harness openclaw: that OpenClaw agent's workspace
  --skills-dir <d>    use this folder
  --skill <name>      also record a pending save of <folder>/<name> in the save log
  --saver <name>      who is saving, with --skill (default manual)
  --json              {schema_version, dir, source, scope, harness, agent, loaded_by}

Guide: docs/guides/skill-development.md#where-agent-saved-skills-go
`;

export const HELP_SAVED = `Usage: gbrain skills saved <skill folder> [--saver <name>] [--pending] [--json]

Record a finished skill save in the local save log: the folder, the skill's name, a SHA-256
of SKILL.md and the file list, never file contents. SKILL.md must start with a frontmatter
block that has a name. No brain connection is needed.

  --saver <name>   who saved it: skill-creator, skillify, ... (default manual)
  --pending        record that a save into this folder started but is not finished
  --json           {schema_version, recorded, save}

Guide: docs/guides/skill-development.md#where-agent-saved-skills-go
`;

export const HELP_SAVES = `Usage: gbrain skills saves [--refresh [--harness claude-code|codex]] [--after <cursor>] [--limit <n>] [--json]

List recorded skill saves, oldest first, after a cursor. Opens no brain.

  --refresh         first record skills changed by hand or by another tool in the folders the
                    harness loads (saver observed; the first look at a folder records nothing)
  --harness <h>     with --refresh: only that harness's folders (default claude-code and codex)
  --after <cursor>  the next_cursor of an earlier call (default: the oldest retained save)
  --limit <n>       at most n saves (0-1000, default 100)
  --json            {schema_version, saves, next_cursor, gap, earliest_cursor, skipped_corrupt, next[, refresh]}

gap: true means saves may be missing (rotated away or damaged); next names the folders to rescan.
Schema: docs/schemas/skill-saves.v1.json
`;

const SKILL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export async function runSaveDir(args: string[]): Promise<void> {
  const spec = SKILLS_RESOLVER_CLI['save-dir'];
  const p = parseFlags(args, spec.valued, spec.booleans, HELP_SAVE_DIR);
  if (p.positionals.length) usage(`Unexpected argument "${p.positionals[0]}".`, 'Pass the folder with --skills-dir <folder>; see gbrain skills save-dir --help.');
  const json = p.bools.has('--json');
  const harness = one(p, '--harness');
  if (harness !== undefined && !(SAVE_HARNESSES as readonly string[]).includes(harness)) usage(`--harness takes ${SAVE_HARNESSES.join(', ')}; got "${harness}".`, 'Pass a supported harness, or --skills-dir <folder> for any other.');
  const agent = one(p, '--agent');
  if (agent !== undefined && harness !== 'openclaw') usage('--agent names an OpenClaw agent, so it needs --harness openclaw.', 'Add --harness openclaw, or drop --agent.');
  const skill = one(p, '--skill');
  if (skill !== undefined && !SKILL_NAME_RE.test(skill)) usage(`--skill "${skill}" is not a skill folder name (letters, digits, ., _ and -).`, 'Pass the folder name the skill will have.');
  const saver = one(p, '--saver');
  if (saver !== undefined && skill === undefined) usage('--saver goes with --skill.', 'Add --skill <name>, or drop --saver.');
  if (saver !== undefined && !SAVER_RE.test(saver)) usage(`--saver "${saver}" is not a saver name (a-z, 0-9, ., _ and -, at most 64).`, 'Pass a saver such as skill-creator, skillify or manual.');
  let ans;
  try {
    ans = await resolveSkillSaveDir({ skillsDir: one(p, '--skills-dir'), ...(harness !== undefined ? { harness: harness as SaveHarness } : {}), ...(agent !== undefined ? { agent } : {}) });
  } catch (e) {
    if (e instanceof SaveDirUnresolved) exitCliError(e.error, CMD, { json, extra: { schema_version: 1, dir: null, harness: e.harness, checked: e.checked } });
    exitCliError(e, CMD, { json });
  }
  const { project_layout: _layout, ...doc } = ans!;
  let pending: Record<string, unknown> = {};
  if (skill !== undefined) {
    const skillDir = join(doc.dir, skill);
    try {
      const r = recordSkillSave({ saver: saver ?? 'manual', event: 'pending', dir: skillDir, extra: { skill, save_dir_source: doc.source, harness: doc.harness, agent: doc.agent } });
      pending = { skill, skill_dir: r.dir, recorded: true, cursor: r.cursor };
    } catch (e) {
      pending = { skill, skill_dir: skillDir, recorded: false };
      writeCliNotice(unrecordedNotice(skillDir, saver ?? 'manual', e, true));
    }
  }
  await write(json ? `${JSON.stringify({ ...doc, ...pending })}\n` : `${doc.dir}\n`);
}

export async function runSaved(args: string[]): Promise<void> {
  const p = parseFlags(args, SKILLS_RESOLVER_CLI.saved.valued, SKILLS_RESOLVER_CLI.saved.booleans, HELP_SAVED);
  const json = p.bools.has('--json');
  if (p.positionals.length !== 1) usage('gbrain skills saved takes one skill folder.', 'Example: gbrain skills saved ~/.claude/skills/my-skill --saver skill-creator');
  const saver = one(p, '--saver') ?? 'manual';
  if (!SAVER_RE.test(saver)) usage(`--saver "${saver}" is not a saver name (a-z, 0-9, ., _ and -, at most 64).`, 'Pass a saver such as skill-creator, skillify or manual.');
  try {
    const save = recordSkillSave({ saver, event: p.bools.has('--pending') ? 'pending' : 'saved', dir: resolvePath(p.positionals[0]!) });
    await write(json ? `${JSON.stringify({ schema_version: 1, recorded: true, save })}\n` : `Recorded ${save.event} ${save.skill} (${save.dir}) as ${save.cursor}.\n`);
  } catch (e) {
    exitCliError(e, CMD, { json });
  }
}

export async function runSaves(args: string[]): Promise<void> {
  const p = parseFlags(args, SKILLS_RESOLVER_CLI.saves.valued, SKILLS_RESOLVER_CLI.saves.booleans, HELP_SAVES);
  const json = p.bools.has('--json');
  if (p.positionals.length) usage(`Unexpected argument "${p.positionals[0]}".`, 'Pass the cursor with --after <cursor>.');
  const rawLimit = one(p, '--limit');
  if (rawLimit !== undefined && (!/^\d{1,4}$/.test(rawLimit) || Number(rawLimit) > 1000)) usage('--limit takes an integer from 0 to 1000.', 'Example: --limit 50');
  const harness = one(p, '--harness');
  if (harness !== undefined && !p.bools.has('--refresh')) usage('--harness goes with --refresh.', 'Add --refresh, or drop --harness.');
  if (harness !== undefined && !(OBSERVE_HARNESSES as readonly string[]).includes(harness)) usage(`--harness takes ${OBSERVE_HARNESSES.join(' or ')}; got "${harness}".`, 'Pass --harness claude-code or --harness codex.');
  const after = one(p, '--after');
  // Validate the cursor before observation can record a pending edit.
  try { parseSavesCursor(after); } catch (e) { exitCliError(e, CMD, { json }); }
  let refresh: ObserveResult | undefined;
  if (p.bools.has('--refresh')) {
    try { refresh = observeSkills({ ...(harness ? { harnesses: [harness as ObserveHarness] } : {}) }); } catch (e) { exitCliError(e, CMD, { json }); }
  }
  let r;
  try { r = readSaves({ after, limit: rawLimit === undefined ? 100 : Number(rawLimit) }); } catch (e) { exitCliError(e, CMD, { json }); }
  const { retained_dirs, ...doc } = r!;
  let next: { action: 'rescan'; dirs: string[] } | null = null;
  if (doc.gap) {
    const dirs = new Set(retained_dirs);
    for (const h of SAVE_HARNESSES) {
      try { dirs.add((await resolveSkillSaveDir({ harness: h })).dir); }
      catch (e) { if (!(e instanceof SaveDirUnresolved) && !(e instanceof OperationError)) throw e; } // silent-read-ok: a harness with no save folder here (or a refused one) adds nothing to the rescan list
    }
    next = { action: 'rescan', dirs: [...dirs].sort() };
  }
  if (json) { await write(`${JSON.stringify({ ...doc, next, ...(refresh ? { refresh } : {}) })}\n`); return; }
  await write([
    ...(refresh ? [refreshLine(refresh)] : []),
    ...(doc.saves.length ? doc.saves.map((s) => `${s.at} ${s.event} ${s.skill} ${s.dir} (${s.saver})`) : ['No skill saves after this cursor.']),
    doc.gap ? `Some saves may be missing (rotated away or damaged); rescan: ${next!.dirs.join(', ') || 'no known folders'}.` : '',
    doc.skipped_corrupt ? `${doc.skipped_corrupt} damaged line(s) skipped.` : '',
    `next cursor: ${doc.next_cursor}`,
  ].filter(Boolean).join('\n') + '\n');
}

function refreshLine(r: ObserveResult): string {
  if (r.status === 'busy') return 'Another gbrain is already looking for changed skills; nothing new was recorded by this one.';
  const first = r.roots.filter(x => x.status === 'first_seen').map(x => x.dir);
  return [
    `Looked at ${r.roots.filter(x => x.status === 'scanned' || x.status === 'first_seen').length} skill folder(s): ${r.logged.length} change(s) recorded as observed.`,
    first.length ? `First look at ${first.join(', ')}: what is there now is the starting point, so nothing was recorded for it.` : '',
    ...r.skipped.slice(0, 5).map(s => `skipped ${s.dir}: ${s.reason}`),
  ].filter(Boolean).join('\n');
}

export const HELP_HOOKS = `Usage: gbrain skills hooks [--json]
       gbrain skills hooks run <cursor> [--json]

List the skill-saved hooks: owner-only executables in GBRAIN_HOME/.gbrain/hooks/skill-saved.d/
that get each finished skill save line on stdin (env PATH, HOME, GBRAIN_HOME and
GBRAIN_SKILL_SAVE_CURSOR only; 5 s limit), whether each one runs, and its last outcome.
Nothing runs until an executable is placed there. A hook never fails or delays a save.

  run <cursor>   what gbrain starts after each save: run the hooks for that save once
                 (a cursor that already ran is not run again)
  --json         {schema_version, dir, state, why?, hooks: [{name, path, runs, why?, last}]}

Guide: docs/guides/skill-development.md#skill-saved-hooks
`;

export async function runHooks(args: string[]): Promise<void> {
  const p = parseFlags(args, SKILLS_RESOLVER_CLI.hooks.valued, SKILLS_RESOLVER_CLI.hooks.booleans, HELP_HOOKS);
  const json = p.bools.has('--json');
  const [sub, ...rest] = p.positionals;
  if (sub === undefined) {
    if (rest.length) usage(`Unexpected argument "${rest[0]}".`, 'See gbrain skills hooks --help.');
    const listing = listSaveHooks(process.env);
    const last = lastHookOutcomes(process.env);
    const hooks = listing.hooks.map(h => ({ ...h, last: last.get(h.name) ?? null }));
    if (json) { await write(`${JSON.stringify({ schema_version: 1, ...listing, hooks })}\n`); return; }
    await write([
      listing.state === 'absent' ? `No skill-saved hooks: ${listing.dir} does not exist.` : listing.why ? `${listing.why}.` : hooks.length ? `Skill-saved hooks in ${listing.dir}:` : `No skill-saved hooks in ${listing.dir}.`,
      ...hooks.map(h => `  ${h.name}: ${h.runs ? 'runs' : `does not run (${h.why})`}${h.last ? `; last ${h.last.outcome}${h.last.exit_code !== undefined ? ` (exit ${h.last.exit_code})` : ''} at ${h.last.at}` : ''}`),
    ].join('\n') + '\n');
    return;
  }
  const batch = one(p, '--batch');
  if (sub !== 'run' || (batch === undefined && rest.length < 1) || (batch !== undefined && rest.length > 0)) usage('gbrain skills hooks takes no argument, or run <cursor>... .', 'Example: gbrain skills hooks, or gbrain skills hooks run v1.0123456789ab.4');
  const cursors = batch !== undefined ? readHookBatchFile(batch, process.env) : rest;
  if (!cursors || cursors.length === 0) exitCliError(opError('skill_saves_cursor_invalid', 'The hook batch file is missing, unreadable or empty.', 'Pass one or more save cursors from gbrain skills saves --json.'), CMD, { json });
  if (cursors.length === 1 && batch === undefined) {
    const cursor = cursors[0]!;
    const parsed = (() => { try { return parseSavesCursor(cursor); } catch (e) { exitCliError(e, CMD, { json }); } })();
    if (parsed?.kind !== 'v1' || parsed.ordinal < 1) usage(`"${cursor}" does not name one save.`, 'Pass a cursor gbrain skills saves --json printed for a save.');
    let save;
    try { save = readSaves({ after: `v1.${parsed.generation}.${parsed.ordinal - 1}`, limit: 1 }).saves[0]; } catch (e) { exitCliError(e, CMD, { json }); }
    if (!save || save.cursor !== cursor) exitCliError(opError('skill_saves_cursor_invalid', `No retained save has cursor ${cursor}.`, 'Pass a cursor gbrain skills saves --json lists.'), CMD, { json });
    if (!['created', 'updated', 'restored', 'deleted'].includes(save!.event)) exitCliError(opError('skill_saves_cursor_invalid', `Save ${cursor} is ${save!.event}, not finished; hooks run only for a finished save.`, 'Pass the cursor of a created, updated, restored or deleted save.'), CMD, { json });
    const { cursor: _c, ...line } = save!;
    const r = await runSaveHooks(cursor, JSON.stringify(line), process.env);
    await write(json ? `${JSON.stringify({ schema_version: 1, cursor, ...r })}\n` : r.busy ? `The hook outcomes file is locked by another gbrain, so no hook ran for ${cursor}; run gbrain skills hooks run ${cursor} again.\n` : r.already_run ? `The hooks for ${cursor} already ran; they run once per save.\n` : `Ran ${r.outcomes.length} hook(s) for ${cursor}: ${r.outcomes.map(o => `${o.hook} ${o.outcome}`).join(', ') || 'none would run'}.\n`);
    return;
  }
  const results: Array<{ cursor: string; already_run: boolean; busy?: true; skipped?: string; outcomes: Awaited<ReturnType<typeof runSaveHooks>>['outcomes'] }> = [];
  for (const cursor of cursors) {
    let parsed;
    try { parsed = parseSavesCursor(cursor); } catch { results.push({ cursor, already_run: false, skipped: 'invalid_cursor', outcomes: [] }); continue; }
    if (parsed.kind !== 'v1' || parsed.ordinal < 1) { results.push({ cursor, already_run: false, skipped: 'invalid_cursor', outcomes: [] }); continue; }
    let save;
    try { save = readSaves({ after: `v1.${parsed.generation}.${parsed.ordinal - 1}`, limit: 1 }).saves[0]; } catch { results.push({ cursor, already_run: false, skipped: 'read_failed', outcomes: [] }); continue; }
    if (!save || save.cursor !== cursor || !['created', 'updated', 'restored', 'deleted'].includes(save.event)) {
      results.push({ cursor, already_run: false, skipped: 'not_found_or_pending', outcomes: [] });
      continue;
    }
    const { cursor: _c, ...line } = save;
    const payload = JSON.stringify(line);
    let r = await runSaveHooks(cursor, payload, process.env);
    for (let attempt = 0; r.busy && attempt < 5; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 100 * (attempt + 1)));
      r = await runSaveHooks(cursor, payload, process.env);
    }
    results.push({ cursor, ...r });
  }
  if (batch !== undefined && !results.some(r => r.busy)) removeHookBatchFile(batch, process.env);
  await write(json ? `${JSON.stringify({ schema_version: 1, cursors, results })}\n` : `Ran hooks for ${results.length} save(s).\n`);
}
