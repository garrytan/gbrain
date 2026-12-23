# Skill Development Cycle

## Goal

Turn every repeating task into a durable, automated skill so that if you ask twice, it should already be running on a cron.

## What the User Gets

Without this: ad-hoc work that the agent forgets how to do. You ask "enrich
this person" and the agent invents a new process each time. Quality varies.

With this: every capability is codified, tested, and scheduled. Enrichment
runs the same way every time. New patterns get skill-ified within a day.

## Implementation

**The Rule:** If you have to ask your agent for something twice, it should
already be a skill running on a cron. First time is discovery. Second time
is system failure.

### The 5-Step Cycle

**Step 1: Concept the Process.**
Describe what needs to happen in plain language:
- What's the input? What's the output? What triggers it?
- What data sources does it touch?
- How often should it run?

**Step 2: Run Manually for 3-10 Items.**
Actually do the work by hand on a small batch. This is the prototype phase.
Do NOT write a SKILL.md yet. Just do the work and observe:
- What does the output actually look like?
- What edge cases appear?
- What quality bar is right?

**Step 3: Evaluate Output.**
Show the user the results. Get feedback.
- Does output look good? Is quality right?
- Did you miss anything? Over-engineer?
- Revise the process based on what you learned.

**Step 4: Codify into a Skill.**
Write the SKILL.md (`gbrain skillify scaffold <name>` scaffolds the tree for
you; to change an existing skill, see
[Improve a skill with your agent](#improve-a-skill-with-your-agent)).
Either:
- **New skill** -- genuinely new capability
- **Add to existing skill** -- variation of something that exists (parameterize it)

The skill must be:
- **Durable** -- works tomorrow, next week, next month without manual intervention
- **MECE** -- doesn't overlap with other skills (see below)
- **Parameterized** -- handles variations through parameters, not separate skills

**Step 5: Add to Cron (if recurring).**
If the process should run automatically:
- Add to existing cron job if it fits naturally
- Create new cron job if it has a distinct scheduling concern
- Monitor the first 2-3 automated runs for quality
- Fix issues that emerge at scale

### MECE Discipline

Skills should be **Mutually Exclusive, Collectively Exhaustive**:
- Each entity type has exactly ONE owner skill
- Each signal source has exactly ONE owner skill
- Two skills creating the same brain page = MECE violation

**Example ownership (no overlap — illustrative; your skill roster will
differ):**

| Signal Source | Owner Skill | Creates |
|--------------|-------------|---------|
| Meeting transcripts | meeting-ingestion | brain/meetings/ pages |
| Email messages | executive-assistant | brain/people/ timeline entries |
| X/Twitter posts | x-collector | brain/media/ pages |
| Person enrichment | enrich | brain/people/ compiled truth |
| Calendar events | calendar-sync | brain/daily/calendar/ pages |
| Video/podcast content | media-ingest | brain/media/ pages |

### Quality Bar Checklist

A skill is ready when:

- [ ] Ran successfully on 3-10 real items with good output
- [ ] User reviewed output and approved
- [ ] SKILL.md is within its size budget: 16 KB unless `skills/skill-budgets.tsv` gives it a ceiling, description within 1 KB (use references for overflow; `bun run check:skill-health`)
- [ ] Checks notability before creating brain pages (don't create pages for nobodies)
- [ ] Has citation enforcement (every fact has a source)
- [ ] Doesn't overlap with existing skills (MECE)
- [ ] If recurring: on a cron with appropriate schedule
- [ ] If it creates brain pages: checks notability first

### What This Means in Practice

- Don't do ad-hoc brain enrichment, use the enrich skill
- Don't manually check social media, use an automated cron
- Don't manually ingest meeting notes, use the meeting-sync recipe
- Don't manually create entity pages, use the entity detector
- If a new pattern emerges, prototype it, skill-ify it, cron-ify it

## Where agent-saved skills go

When an agent writes a new skill with GBrain's skill-creator or skillify, two
commands answer "where does it go?" and "what was saved?". Neither opens a
brain, so they work the same on a repo brain, a repo-less brain, a thin client
or a machine with no brain at all.

**`gbrain skills save-dir`** prints the folder to save in, and nothing else on
stdout, so `$(gbrain skills save-dir)` works. It creates nothing. The first
match wins:

1. `--skills-dir <folder>`.
2. `GBRAIN_SKILLS_DIR` (a folder with RESOLVER.md or AGENTS.md).
3. OpenClaw: `--harness openclaw --agent <id>` picks that agent's workspace
   from openclaw.json (an unknown id is `skill_save_agent_unknown`, never
   another agent's folder); otherwise `OPENCLAW_WORKSPACE`.
4. The nearest `skills/` folder above the current folder that holds
   RESOLVER.md or AGENTS.md, or has RESOLVER.md beside it (`scope: project`, or
   `gbrain_repo` in a gbrain checkout). A bare `skills/`, or one with only a
   repo-level AGENTS.md, does not count.
5. `~/.openclaw/workspace`, unless another harness is running.
6. The gbrain repo's own `skills/`.
7. `skills.save_dir` (`gbrain config set skills.save_dir <absolute folder>`).
8. The harness's own folder: Claude Code `$CLAUDE_CONFIG_DIR/skills`, else
   `~/.claude/skills`; Codex `~/.agents/skills` (Codex, OpenClaw and Pi load it).

Nothing matching is `skill_save_dir_unresolved` (exit 1), naming the harness
and every place checked. A folder inside a managed brain checkout is
`skill_save_dir_managed`: publish through the managed route instead
([shared-brain-skills](shared-brain-skills.md)).

```bash
gbrain skills save-dir --harness codex --json
# {"schema_version":1,"dir":"/home/alice-example/.agents/skills","source":"harness_user",
#  "scope":"harness_user","harness":"codex","agent":null,"loaded_by":["codex","openclaw","pi"]}
```

Index files (manifest.json, RESOLVER.md) and repo test stubs belong only in a
`project` or `gbrain_repo` folder; a harness folder gets just the skill's own
files. `gbrain skillify scaffold` follows the same order and, in a harness
folder or `skills.save_dir`, writes SKILL.md, the script stub and
routing-eval.jsonl and says what it skipped. With `--dry-run` and no folder
found, it lists the files it would write under `<skills folder>`, says how to
name a folder and exits 0 (`--json`: `skillsDir: null` and
`folder_unresolved`); a scaffold that writes still needs a folder.

**The save log** (`GBRAIN_HOME/.gbrain/skill-saves/`, owner-only) holds one line
per save: the folder, the skill's name, a SHA-256 of SKILL.md, the file list
and, on a finished save, `tree_sha256` (one SHA-256 over every file's path,
execute bit and bytes, so a helper-file change moves it), never file contents.
GBrain's own savers write it, and so does observed capture (below), so skills
written by hand or by another tool get lines too.

- `gbrain skills save-dir --skill <name> --saver skill-creator` also records a
  `pending` save of `<folder>/<name>`: if no `created` or `updated` line for
  that folder follows, a reader knows exactly which folder to look at.
- `gbrain skills saved <skill folder> --saver <name>` records a finished save
  (`created` the first time and after a retire, `updated` after). SKILL.md must start with a
  frontmatter block that has a name, or it is `skill_save_invalid`.
- `gbrain skills saves --after <cursor> --json` lists saves after a cursor,
  takes no lock and is safe to run at every session start. Store `next_cursor`
  and pass it next time. `gap: true` means some saves may be missing (the log
  keeps about 10 MB, or a line was damaged); `next.dirs` names the folders to
  rescan. Probe for the feature with `gbrain skills saves --json --limit 0`.

**Observed capture.** `gbrain skills saves --refresh [--harness claude-code|codex]`
first records skills created, changed or deleted by hand or by another tool in
the folders the harness loads (its own user skills folders plus
`skills.resolver.per_harness.<harness>.dirs`), with saver `observed`. The skill
loading hook starts it in the background at every Claude Code or Codex session
start (at most once a minute). Each real skill folder holding a SKILL.md is
compared with the newest line for that folder (`tree_sha256`), so a save GBrain
recorded is never recorded again, and each change gets one line: a net change
seen at that moment, not every edit. The first look at a folder records
nothing (what is there is the starting point), a folder whose newest line is a
`pending` save from the last hour is left alone, and a symlinked skill folder
(installed by another tool) is skipped. Only metadata is kept, in the log and
in `GBRAIN_HOME/.gbrain/skill-observe/state.json`; no brain or key is needed.

### Skill-saved hooks

A tool that wants each save the moment it happens (instead of reading the log
at session start) puts one executable in
`GBRAIN_HOME/.gbrain/hooks/skill-saved.d/`, for example `50-gskills`, mode
`0700`. After each finished save (`created`, `updated`, `restored`, `deleted`,
observed ones included), GBrain runs every hook there once, in the background:
stdin is the save line plus a newline, the environment is only `PATH`, `HOME`,
`GBRAIN_HOME` and `GBRAIN_SKILL_SAVE_CURSOR`, and the hook's process group is
killed after 5 seconds. A hook never fails or delays the save, and a save's
hooks are never run again. Nothing runs until a file is placed there; remove it
to stop. A hook runs only on macOS and Linux, only when it and the two folders
above it are owned by you and not writable by group or others, and only when it
is a regular file (not a symlink) with the owner execute bit. Only the local
CLI records saves, so a remote (MCP) caller never starts a hook.
`gbrain skills hooks [--json]` lists the hooks, whether each runs and its last
outcome (`ok`, `failed`, `timeout`, `spawn_failed`); `gbrain doctor` reports the
same as `skill_save_hooks` and warns on an unsafe hook or a failed last run.

Readers ignore unknown `event`, `saver` and `target.kind` values and unknown
fields; `schema_version` changes only on a breaking change. Schemas:
[skill-save-dir.v1.json](../schemas/skill-save-dir.v1.json) and
[skill-saves.v1.json](../schemas/skill-saves.v1.json).

## Check a skill before it goes live

A skill loads into every session of the harness that has it, so test it
before you save it, change it with a diff you can read, and undo a change
that made it worse. None of these commands needs a brain, a key or a
repository.

```bash
gbrain skills draft weekly-report                 # a draft outside every harness folder
# edit ~/.gbrain/skill-drafts/weekly-report/SKILL.md, and write 3-5 example
# requests in .gbrain-examples.json, worded differently from the triggers
gbrain skills check weekly-report --harness claude-code --json
gbrain skills activate weekly-report --skills-dir ~/.claude/skills --json

gbrain skills evolve weekly-report --skills-dir ~/.claude/skills   # a draft copy of the live skill
# edit ~/.gbrain/skill-drafts/weekly-report/
gbrain skills diff weekly-report --skills-dir ~/.claude/skills      # what activate would change
gbrain skills activate weekly-report --skills-dir ~/.claude/skills  # replaces the live skill
gbrain skills undo weekly-report --skills-dir ~/.claude/skills      # puts the previous version back
gbrain skills versions weekly-report --skills-dir ~/.claude/skills --json

gbrain skills candidates --skills-dir ~/.claude/skills --harness claude-code --json   # skills worth retiring
gbrain skills retire weekly-report --skills-dir ~/.claude/skills    # keeps it as a version, then removes it
gbrain skills undo weekly-report --skills-dir ~/.claude/skills      # brings a retired skill back
```

Without `--skills-dir`, activate, evolve, diff, undo, versions, retire and candidates use the folder
`gbrain skills save-dir` prints (see [Where agent-saved skills go](#where-agent-saved-skills-go));
for an OpenClaw agent, pass `--harness openclaw --agent <id>` as you would to save-dir.
A live skill's version leaves out its `skillopt/` folder, which activate and undo
never touch.

`check` reports a verdict:

- `pass`: the skill passed every check.
- `advisory`: it routes weakly or overlaps a skill you already have. You can still activate it, but read the advisory first.
- `fail`: it has a lint error, a placeholder or a secret. Activate refuses it.

`check` exits 0 on `pass` and `advisory` and 1 on `fail`. With `--json` it prints
the same full result document on stdout in all three cases, so read `verdict`
rather than the exit code alone. It exits 2 only for a usage error.

It runs the draft's trigger phrases and example requests through gbrain's word ranker, over
a temporary catalog of the draft plus the skill folders the harness loads (the
built `<harness>-user` catalog's folders when there is one, else the harness
defaults; `catalog: transient`). It also runs the phrases of the nearest installed skills, to see which
ones the draft would take (`overlap[].stolen`). Misses and taken phrases are
named by number (`trigger 3`, `example 1`), never by their text. Secrets are found with gbrain's secret
scanner, and the result gives the file, line and pattern but never the value; a
`.gbrain-scan-allow` file in your gbrain folder (`~/.gbrain`, or `$GBRAIN_HOME/.gbrain`)
accepts a known false positive. One inside the skill folder is ignored, because the
skill's author wrote it.
With `--target shared`, `check` also scans every file against the brain's `known_names` roster (`privacy.names_source: g8`) and fails closed (`skill_names_unavailable`) if the brain cannot be reached; `--target local` and `--target personal` stay offline (`privacy.names_source: unavailable`).
Overlap stays advisory until a calibration run measures how often a refusal
would be wrong. The draft is ranked inside the catalog it is checked against,
so a draft whose name or phrases repeat a live skill's can rank differently
once it is live and the old skill shares the index; overlap is reported for
that reason.

`activate` always runs the check again (a receipt left in the draft folder is never
trusted) and refuses a failing draft. It copies only the files that check read
(never the dot files), keeping a script's executable bit and an owner-only file's
mode, into a staging folder
beside the destination, then renames that folder into place; a folder that
appears at the destination meanwhile is a conflict, never replaced. It refuses
to write into a plugin or marketplace folder, a managed brain checkout, or a
folder you cannot write. A name that is already live is replaced only from a
draft `gbrain skills evolve` made in `GBRAIN_HOME/.gbrain/skill-drafts/<name>/`,
and only while the live skill still matches the copy evolve took or the version
that draft last put live, so the draft can be edited and activated again. Replacing rewrites each checked file over the live one (a
temporary file, then a rename), removes the files the new version dropped
(the folders they leave keep their permissions),
leaves the folder's dot files and `skillopt/` history alone, refuses a live
folder that holds a symlink or a hard-linked file, and restores every file it
touched if it fails part way. Each activation and undo writes one line to the
save log (saver `gbrain-activate` or `gbrain-undo`, with the replaced SKILL.md's
`prev_skill_md_sha256` and the check's verdict).

**Undo.** gbrain keeps every version it puts live, the copy `evolve` starts
from, and a hand edit it is told to keep, in
`GBRAIN_HOME/.gbrain/skill-versions/<name>/` (owner-only, outside every
harness folder): the newest 20 versions per skill in each skills folder, and
none older than 90 days except the newest two. A version is its files' bytes
and their execute permissions, so making a script executable (or not) is a
version undo can step back over. `gbrain skills undo <name>` puts back the version that was
live before the current one, byte for byte and with its file permissions, so a
second undo goes one further back; `--to <version>` picks one from
`gbrain skills versions`. When the live skill was edited by hand after
gbrain last wrote it, undo refuses and names the live version; `--force` keeps
that hand edit as a version first, so it can be restored too. One gbrain at a
time replaces a skill and records the write: a second one waits 2 to 5
seconds, then refuses with `skill_busy`, and running it again is safe. Diff,
evolve and undo refuse a live skill folder that is a symlink, as activate does.
`gbrain skills diff` shows anything the secret scan finds as `<REDACTED:…>` on
both sides and in file names, lists a change to a file's execute bits, and summarises
a file too long to compare line by line. Evolving a skill again after
activating its draft reuses that draft and its example requests; a draft that
differs from the live skill refuses with `skill_draft_exists`. A draft made with
`gbrain skills draft` can be edited and activated again by name, like an evolve
draft.

**Retire.** `gbrain skills retire <name>` keeps the live skill as a version (event
`retired` in `gbrain skills versions`), then removes its folder, and logs one
save line (event `deleted`, saver `gbrain-retire`). `gbrain skills undo <name>`
puts it back byte for byte. Retire refuses a folder that is a symlink, and a
folder undo could not put back as it was, naming what is in the way: files a
version leaves out (dot files, a `skillopt/` optimizer history), an empty
folder, or a folder with narrower permissions than undo would give it. Move
those out or widen them first. It also refuses, leaving the skill in place,
when the kept copy of any file no longer matches. It never runs by itself.

**Candidates.** `gbrain skills candidates --json` lists what the skill loop
offers to change, from local records only. This release checks one kind,
`retire`: a live skill in the folder that per-message skill loading for the
harness named by `--harness` (`gbrain setup claude-code --skill-loading resolve`,
or codex) has not surfaced for 30 days, counted from the later of its last surface, its last verified
activation, the day gbrain started recording and its SKILL.md's last change, under its folder or frontmatter name.
A pinned skill, or one only a person invokes (`disable-model-invocation: true`,
`eligible: false`), never comes up through skill loading, so it is never offered
(`unobservable` counts them). The loading lane records only skill
names and the day, in `GBRAIN_HOME/.gbrain/skill-surfaced.json`, never what you
typed, and the days it watched each harness. The OpenClaw skill-loading plugin
(code version 18 on) also records skill names it saw an agent actually read in
a person's turn, by day, in `GBRAIN_HOME/.gbrain/skill-activated.json`, and a
recently activated skill counts as in use. Without a harness, with skill
loading off for it (`skill_loading_off`, with the setup command to run), for a
folder skill loading does not watch (`folder_not_watched`: the harness's own
skills folder plus `skills.resolver.per_harness.<harness>.dirs`), with no
record from it, or with an activation record that cannot be read
(`activation_record_unreadable`), the retire kind reads `unavailable`. With under 30 days of
record (`window_not_covered`), or none written in the last 7 days
(`record_stale`), it reads `partial`. Either way an empty list is not "nothing
to retire". The
other kinds (`repeat_task`, `repasted_context`, `correction`, `cue`, `evolve`)
read `not_checked` until a later release. `--dismiss <id>` never offers that
candidate again.

**Hook runner concurrency.** Observed capture batches newly detected saves across at most 4 concurrent detached hook runners per capture pass, so a burst of hand-edited skills never floods the machine with runner processes while still delivering every save once.

## Improve a skill with your agent

Your agent can test a skill and change it without any gbrain optimizer:

1. Run three real tasks with the skill and write down what went wrong in each.
2. Copy it with `gbrain skills evolve <name>` and make the smallest edit in the
   copy that fixes those problems.
3. Run the same three tasks and two new ones with the copy. Keep the edit only if
   the first three got better and the two new ones didn't get worse.
4. Show the user the change with `gbrain skills diff <name>`, then put it live
   with `gbrain skills activate <name>`. `gbrain skills undo <name>` takes it back.

Save a skill your team shares with `put_skill` and the revision you read, never
by overwriting its file.

This replaces `gbrain skillopt`, which goes away on or after 2027-01-12. It has no
statistical check, so run more tasks when a skill matters a lot.

### Personal skill follow across machines

Single-owner personal brains can sync your personal skills across machines and harnesses (Claude Code, Codex, and remote owner agents using `put_skill`) through a dedicated owner-only source (`personal-skills` by default) without modifying the existing `default` memory source on repo-less, `--db-only`, or git-backed brains.

- **Inspect, enable or disable:** `gbrain skills personal-source [--enable | --disable [--revoke-source]] [--source <id>] [--path <dir>] [--yes] [--json]`. Enabling requires explicit owner approval (`--yes`, exiting 3 `confirmation_required` without it), refuses shared or team brains (`skill_personal_source_unavailable`), leaves `default` untouched, and sets file-plane `skills.follow.enabled=true`, `skills.follow.publish=true`, and `skills.follow.source`. `--disable` turns off follow on this machine only; adding `--revoke-source` also revokes the host source policy.
- **Follow on any machine:** `gbrain skills follow-dir [--enroll | --sync | --leave] [--dir <path>] [--source <id>] [--yes] [--json]` (default folder: `GBRAIN_HOME/.gbrain/followed-skills`). Enrolling (exit 3 without `--yes`) appends the followed folder at the end of `skills.resolver.per_harness.<harness>.dirs` for Claude Code and Codex so local user skills always win name clashes.
- **Receiving-machine safety:** Every downloaded revision is verified against manifest SHA-256 hashes, stamped with `audience: owner` in `SKILL.md` frontmatter, and checked for lint, path confinement, size limits, and secrets before a dot-staged atomic swap. A failing revision is quarantined under `GBRAIN_HOME/.gbrain/skill-follow/quarantine/`, leaves the prior clean skill untouched, and shows up in `gbrain doctor` as `skill_follow_health`. Deleted skills and revoked memberships are removed fail-closed. Remote-origin revisions emit a one-line notice naming `gbrain skills versions` and `gbrain skills undo`.
- **Auto-publish switches:** While `skills.follow.enabled` is false or unset (or `--no-publish` is passed, or `skills.follow.publish` is `false`), `activate`, `undo`, and `retire` stay 100% engine-free. When enabled, `activate` (with optional `--source <id>` to override `skills.follow.source`) publishes non-blockingly after local activation (`published to <source> rev <id>`), `undo` performs a revision-checked rollback (warning on `revision_conflict` if another machine published a newer revision), and `retire` deletes remotely.
- **Owner isolation:** Credentials bound to other members or unbound credentials cannot read or write an `owner_only` personal skills source; revoking one owner credential leaves other owner credentials working without widening access.

### Team skill sharing

`gbrain skills share` scrubs a skill against the brain's `known_names` roster and the secret scanner, shows the exact outbound bundle, and creates a non-publishing proposal for publisher review bound to immutable SHA-256 hashes.

- **Preview:** `gbrain skills share <name|dir> --to <source> [--pack <id>] --dry-run --json` prints outbound files, byte counts, SHA-256 hashes, and the privacy scrub result. If `known_names` is unreachable, or any known person name or secret matches, sharing refuses fail-closed.
- **Confirm & propose:** Running `gbrain skills share <name|dir> --to <source> [--pack <id>] [--json]` without `--dry-run` or `--yes` exits 3 (`confirmation_required`) with the exact outbound payload. Passing `--yes` writes a non-publishing proposal (`status: proposed`, immutable `inventory_sha256` and `file_hashes`) without touching the live skill catalog.
- **Publisher review:** `gbrain skills share --list [--source <id>] [--status proposed|pending|published|rejected]`, `--show <proposal_id>`, `--approve <proposal_id> [--expect-hash <sha256>] --yes` (exits 3 `confirmation_required` without `--yes`, re-verifies every stored file hash, and re-runs the live `known_names` and secret scrub before publishing; works on repo-less and git-backed brains without changing `default`), and `--reject <proposal_id> [--reason <text>]`. Pass only one of `--list`, `--show`, `--approve`, or `--reject` per command; combining or repeating them exits 2 (`invalid_params`) before reading or mutating any proposal.

### Errors

| Code | Exit | What to do |
|---|---|---|
| <a id="skills_subcommand_unavailable"></a>`skills_subcommand_unavailable` | 2 | That subcommand comes in a later release: `gbrain upgrade` |
| <a id="skill_check_failed"></a>`skill_check_failed` | 1 | Fix what `gbrain skills check <draft> --json` lists under `lint` and `privacy` |
| <a id="skill_activate_conflict"></a>`skill_activate_conflict` | 1 | A skill by that name is already live, or the live skill changed after the draft was made or after gbrain last wrote it: draft from the live copy with `gbrain skills evolve`, or pass `--force` to undo. From `gbrain skills retire`: move out the files it names (dot files, `skillopt/`) or widen the folder's permissions, then retire again |
| <a id="skill_busy"></a>`skill_busy` | 1 | Another gbrain was changing the same skill; run the command again in a few seconds |
| <a id="skill_version_not_found"></a>`skill_version_not_found` | 1 | No live skill by that name in the folder, or no kept version to restore: `gbrain skills versions <name>` |
| <a id="skill_managed_readonly"></a>`skill_managed_readonly` | 1 | Save into a skills folder you own |
| <a id="skill_draft_exists"></a>`skill_draft_exists` | 1 | Edit or remove the existing draft, or pick a valid name |
| <a id="skill_personal_source_unavailable"></a>`skill_personal_source_unavailable` | 1 | Personal skill follow is off on shared/team brains or not enabled yet: inspect with `gbrain skills personal-source --json` or enable on a personal brain with `--enable --yes` |
| <a id="skill_proposal_not_found"></a>`skill_proposal_not_found` | 1 | No pending share proposal matches that id (or it was already decided): list proposals with `gbrain skills share --list --json` |
| <a id="skill_follow_quarantined"></a>`skill_follow_quarantined` | 1 | A followed revision failed local lint, size or secret checks and was quarantined instead of installed: inspect with `gbrain skills follow-dir --json` |

## Tricky Spots

1. **MECE violations compound silently.** Two skills that both create
   `brain/people/` pages will produce duplicates and conflicting data.
   Before creating a new skill, check the ownership table. If an existing
   skill already owns that entity type, extend it with parameters instead
   of creating a new skill.

2. **The quality bar is real.** Don't ship a skill that hasn't been tested
   on 3-10 real items with user approval. A skill that produces bad output
   is worse than no skill -- it creates bad brain pages at scale on a cron.

3. **Don't create stubs.** A SKILL.md with "TODO: implement" is not a skill.
   Every skill must be complete enough to run end-to-end on real data. If
   you can't finish it, don't create the file. Keep it as manual work until
   you can do it right.

## How to Verify

1. **Run the skill on 3 real items.** Execute the skill against live data
   (not test data). Check that the output matches the quality bar: citations
   present, notability checked, no stubs created.

2. **Check MECE against existing skills.** Review the ownership table. Does
   this new skill create pages in a directory already owned by another skill?
   If yes, it's a MECE violation. Merge or parameterize instead.

3. **Verify the quality bar checklist.** Walk through every item in the
   Quality Bar Checklist above. If any item is unchecked, the skill isn't
   ready for cron deployment.

---

*Part of the [GBrain Skillpack](../GBRAIN_SKILLPACK.md).*
