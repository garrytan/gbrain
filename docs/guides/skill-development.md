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
you; `gbrain skillopt` optimizes an existing skill against a benchmark).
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
routing-eval.jsonl and says what it skipped.

**The save log** (`GBRAIN_HOME/.gbrain/skill-saves/`, owner-only) holds one line
per save: the folder, the skill's name, a SHA-256 of SKILL.md and the file
list, never file contents. Only GBrain's own savers write it, so skills written
by hand or by other tools are not in it; diff the folder when you need every
change.

- `gbrain skills save-dir --skill <name> --saver skill-creator` also records a
  `pending` save of `<folder>/<name>`: if no `created` or `updated` line for
  that folder follows, a reader knows exactly which folder to look at.
- `gbrain skills saved <skill folder> --saver <name>` records a finished save
  (`created` the first time, `updated` after). SKILL.md must start with a
  frontmatter block that has a name, or it is `skill_save_invalid`.
- `gbrain skills saves --after <cursor> --json` lists saves after a cursor,
  takes no lock and is safe to run at every session start. Store `next_cursor`
  and pass it next time. `gap: true` means some saves may be missing (the log
  keeps about 10 MB, or a line was damaged); `next.dirs` names the folders to
  rescan. Probe for the feature with `gbrain skills saves --json --limit 0`.

Readers ignore unknown `event`, `saver` and `target.kind` values and unknown
fields; `schema_version` changes only on a breaking change. Schemas:
[skill-save-dir.v1.json](../schemas/skill-save-dir.v1.json) and
[skill-saves.v1.json](../schemas/skill-saves.v1.json).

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
