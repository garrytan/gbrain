/**
 * `gbrain skills save-dir|saved|saves` (gskills G5): where an agent saves a new
 * skill, and the local, metadata-only log of saves made by GBrain's skill-creator
 * and skillify. Engine-free like src/commands/skill-resolver.ts, which routes
 * here; library: ./skill-save-dir.ts and ./skill-save-log.ts. Exit codes: 0 on
 * success; 1 on a runtime error (skill_save_dir_unresolved, skill_save_invalid,
 * skill_save_log_*); 2 on a usage error or a malformed cursor.
 */
import { join, resolve as resolvePath } from 'node:path';
import { exitCliError, writeCliNotice } from '../cli/cli-error.ts';
import { OperationError } from '../core/ops/contract.ts';
import { resolveSkillSaveDir, SAVE_HARNESSES, SaveDirUnresolved, type SaveHarness } from './skill-save-dir.ts';
import { readSaves, recordSkillSave, SAVER_RE, unrecordedNotice } from './skill-save-log.ts';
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

export const HELP_SAVES = `Usage: gbrain skills saves [--after <cursor>] [--limit <n>] [--json]

List recorded skill saves, oldest first, after a cursor. Takes no lock and opens no brain.

  --after <cursor>  the next_cursor of an earlier call (default: the oldest retained save)
  --limit <n>       at most n saves (0-1000, default 100)
  --json            {schema_version, saves, next_cursor, gap, earliest_cursor, skipped_corrupt, next}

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
  let r;
  try { r = readSaves({ after: one(p, '--after'), limit: rawLimit === undefined ? 100 : Number(rawLimit) }); } catch (e) { exitCliError(e, CMD, { json }); }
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
  if (json) { await write(`${JSON.stringify({ ...doc, next })}\n`); return; }
  await write([
    ...(doc.saves.length ? doc.saves.map((s) => `${s.at} ${s.event} ${s.skill} ${s.dir} (${s.saver})`) : ['No skill saves after this cursor.']),
    doc.gap ? `Some saves may be missing (rotated away or damaged); rescan: ${next!.dirs.join(', ') || 'no known folders'}.` : '',
    doc.skipped_corrupt ? `${doc.skipped_corrupt} damaged line(s) skipped.` : '',
    `next cursor: ${doc.next_cursor}`,
  ].filter(Boolean).join('\n') + '\n');
}
