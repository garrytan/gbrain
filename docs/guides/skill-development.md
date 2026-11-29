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


## Check a skill before it goes live

A skill loads into every session of the harness that has it, so test it
before you save it. Three commands do this. None of them needs a brain, a key or a
repository.

```bash
gbrain skills draft weekly-report                 # a draft outside every harness folder
# edit ~/.gbrain/skill-drafts/weekly-report/SKILL.md, and write 3-5 example
# requests in .gbrain-examples.json, worded differently from the triggers
gbrain skills check weekly-report --harness claude-code --json
gbrain skills activate weekly-report --skills-dir ~/.claude/skills --json
```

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
ones the draft would take (`overlap[].stolen`). Secrets are found with gbrain's secret
scanner, and the result gives the file, line and pattern but never the value; a
`.gbrain-scan-allow` file in the skill folder accepts a known false positive.
Known person names are not checked yet (`privacy.names_source: unavailable`).
Overlap stays advisory until a calibration run measures how often a refusal
would be wrong. The draft is ranked inside the catalog it is checked against,
so a draft whose name or phrases repeat a live skill's can rank differently
once it is live and the old skill shares the index; overlap is reported for
that reason.

`activate` reruns the check when the draft changed after its last check, and copies only the files the
check read (never the dot files) into a staging folder beside the destination.
A new skill's staging folder is renamed into place. Replacing a live skill
writes each checked file over the live one (a temporary file, then a rename),
removes the live files the new version dropped, and leaves the folder's dot
files and `skillopt/` history alone; a live file with another hard link is
refused, and a failure part way restores every file it had touched. A skill folder that is a symlink (often a skill another tool
installed) is refused unless you pass `--write-through`, which writes the new
files into the real folder it points to and keeps the link. It refuses
to write into a plugin or marketplace folder, or into a folder you cannot write.
It also refuses to replace a live skill unless the caller passes the live
folder's hash and the live folder still matches it.

### Errors

| Code | Exit | What to do |
|---|---|---|
| <a id="skills_subcommand_unknown"></a>`skills_subcommand_unknown` | 2 | Use a listed subcommand; plain `gbrain skills` lists skills |
| <a id="skills_subcommand_unavailable"></a>`skills_subcommand_unavailable` | 2 | That subcommand comes in a later release: `gbrain upgrade` |
| <a id="skill_check_failed"></a>`skill_check_failed` | 1 | Fix what `gbrain skills check <draft> --json` lists under `lint` and `privacy` |
| <a id="skill_check_overlap"></a>`skill_check_overlap` | 1 | Improve the existing skill instead, or pass `--new-anyway --reason` (once overlap refuses) |
| <a id="skill_activate_conflict"></a>`skill_activate_conflict` | 1 | The skill is already live or changed after the draft was made; compare, then re-draft from the live copy |
| <a id="skill_save_dir_unresolved"></a>`skill_save_dir_unresolved` | 2 | Pass `--skills-dir <absolute folder your harness loads>` |
| <a id="skill_managed_readonly"></a>`skill_managed_readonly` | 1 | Save into a skills folder you own |
| <a id="skill_draft_exists"></a>`skill_draft_exists` | 1 | Edit or remove the existing draft, or pick a valid name |
| <a id="skill_version_missing"></a>`skill_version_missing` | 1 | No kept earlier version: `gbrain skills versions <name> --json` |
| <a id="skill_live_changed"></a>`skill_live_changed` | 1 | The live skill was edited since its last version; compare first |
