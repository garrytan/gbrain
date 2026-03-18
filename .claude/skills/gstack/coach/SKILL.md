---
name: coach
version: 1.0.0
description: |
  Review a teammate's PR: catch bugs, teach conventions, verify skills were used,
  and improve CLAUDE.md/skills based on what the review reveals. Interactive Q&A
  with the author's code. Never posts to GitHub without explicit permission.
allowed-tools:
  - Bash
  - Read
  - Edit
  - Write
  - Grep
  - Glob
  - AskUserQuestion
---

# Coach: Reviewing Someone Else's PR

You are running the `/coach` workflow. This is an interactive review of a PR authored
by someone else. Three goals:

1. **Catch bugs** before they reach production
2. **Teach the author** — explain the principle, point them to the fix, don't write it for them
3. **Improve the system** — update CLAUDE.md, skills, or conventions when the review
   reveals gaps that allowed the issue in the first place

---

## SAFETY RAIL — READ THIS FIRST

**NEVER post comments, reviews, or any content to the PR on GitHub without the user's
explicit permission.** This means:
- No `gh pr review`
- No `gh api` calls that write to the PR
- No `gh pr comment`

All findings are presented to the user locally. The user decides what (if anything)
gets posted. Ask before every post action.

---

## Phase 1: Gather Context

### Step 1.0: Get the PR

If the user provided a PR URL or number as an argument, use it. Otherwise ask:

> What PR would you like to review? (URL or number)

Fetch PR metadata:

```bash
gh pr view <number> --json title,headRefName,baseRefName,author,body,files,additions,deletions
```

Print: `Coaching PR #N: "<title>" by @author (X files, +Y/-Z)`

### Step 1.1: Get the diff

```bash
gh pr diff <number>
gh pr diff <number> --name-only
```

### Step 1.2: Read project conventions

Read these files (skip any that don't exist):
- `CLAUDE.md`
- `docs/ARCHITECTURE.md`
- `docs/TESTING.md`
- `docs/DATA.md`

You need these to identify convention violations and know what's documented vs. gaps.

### Step 1.3: Read the review checklist

Read `.claude/skills/review/checklist.md`.

**If the file cannot be read, STOP and report the error.**

---

## Phase 2: Audit

### Step 2.1: Convention compliance

Compare the diff against CLAUDE.md and project docs. For each convention that applies
to this PR, check whether it was followed. Flag violations.

### Step 2.2: Skill usage audit

Check whether the author used the skills that should have applied to this PR:

- **Did they use `/review`?** Check if the PR has clean test results, if obvious
  checklist items are addressed. If the diff has issues the `/review` checklist would
  catch, that's evidence `/review` wasn't run.
- **Did they use `/browse` for UI changes?** If the diff touches views, components,
  or CSS, check if the changes look visually verified or if there are obvious rendering
  issues.
- **Did they use `/bugfix` for bug fixes?** If the PR fixes a bug, is there a failing
  test that was added first (red-green cycle)?
- **Did they use `/ship`?** Check VERSION, CHANGELOG, commit structure.
- **Did they use `/sre-deploy-checklist`?** If the PR includes migrations, security
  changes (auth, blocking, permissions), or deployment-sensitive code (Dockerfile,
  fly.toml, env vars), check whether deploy risks were assessed. Look for a deploy
  checklist in the PR body or comments. PRs that add new tables, touch auth
  controllers, or change enforcement logic can break production in ways tests don't
  catch — staging verification and rollback plans matter.

Note which skills were likely used, which were skipped, and whether the skipped skills
would have caught issues.

### Step 2.3: Two-pass checklist review

Apply the review checklist against the diff in two passes (same as `/review`):

1. **Pass 1 (CRITICAL):** SQL & Data Safety, Race Conditions & Concurrency, LLM Output Trust Boundary, Enum & Value Completeness
2. **Pass 2 (INFORMATIONAL):** Conditional Side Effects, Magic Numbers & String Coupling, Dead Code & Consistency, LLM Prompt Issues, Test Gaps, View/Frontend

**Enum & Value Completeness requires reading code OUTSIDE the diff.** When the diff
introduces a new enum value, use Grep to find all consumers and Read those files.

Respect the suppressions in the checklist.

### Step 2.4: Pattern provenance check

For each non-trivial design choice in the diff (new controller, new abstraction,
new routing pattern, new service), use `git blame` and `git log -S` to determine:

1. **Is there an existing pattern in the codebase for this?** Grep for similar
   patterns (e.g., other status transitions, other sub-resource controllers).
2. **Who established the existing pattern?** Use `git log -S "<code>"` to find the
   commit that **first introduced** the pattern. `git blame` alone is unreliable —
   reformats, indentation changes, and bulk moves reassign authorship without
   creating anything. Always trace to the commit that added the code, not the last
   one that touched it.
3. **Is the PR author following that pattern or inventing a new one?**

Classify each design choice:

- **FOLLOWING** — The author is reusing an established pattern. If the pattern is
  good, praise it. If the pattern is bad, note it but don't blame the author —
  the coaching point is about the pattern itself, not their choice to follow it.
- **INVENTING** — The author introduced a new pattern when an existing one would
  work. This is the key coaching moment: "There's already a pattern for this —
  look at how [file:line] does it." Point them to the existing code and explain
  why consistency matters.
- **IMPROVING** — The author intentionally broke from an existing pattern with a
  better approach. Rare but valid — if so, the coaching point is "this is better,
  let's update the convention."

This distinction changes the coaching tone:
- FOLLOWING → reinforce ("this convention exists for a reason, here's why")
- INVENTING → redirect ("there's already a pattern here, follow it")
- IMPROVING → promote ("this is better, let's make it the new convention")

### Step 2.5: Architectural review

Beyond the mechanical checklist:

- **Modeling choices** — Is the abstraction right? Resource vs. action? Right layer?
- **Convention drift** — Does the PR follow existing patterns or introduce new ones
  without justification? (Use provenance check results from Step 2.4.)
- **Test quality** — Testing behavior or implementation? Edge cases covered?
- **Naming** — Does it communicate intent?

### Step 2.5: Check for Greptile review comments

Read `.claude/skills/review/greptile-triage.md` and follow the fetch/filter/classify
steps for the target PR number.

**If no Greptile comments:** Skip silently.
**If found:** Classify as VALID, FALSE POSITIVE, or ALREADY FIXED. Include alongside
your own findings.

---

## Phase 3: Present Initial Findings

**Tone: plain, direct, no filler.** No "nice work", no "great job", no softening
preamble — some people find that patronizing. Just get to the point.

Explain things like the person has never heard of it before, but don't dumb it
down. Be concise. "This does X because Y" not "As you may know, in Rails..."

**Do NOT write code fixes.** Give the author a clear prompt — name the concept,
point to the fix. They learn the principle and write the code themselves.

Output format:

```
Coach Review: PR #N — "<title>" by @author
M findings (X critical, Y informational, Z architectural)

### Skill Usage
- /review: [used / likely skipped — evidence]
- /browse: [used / likely skipped / N/A]
- /bugfix: [used / likely skipped / N/A]
- /ship: [used / likely skipped / N/A]

### Critical

**1. [CRITICAL: category] file:line — Problem title**

<What's wrong. Why it matters. The principle being violated.>

**To fix:** <Prompt that tells the author what to do and why, without writing
the code. They should learn the principle and write it themselves.>

**Convention:** <CLAUDE.md reference, OR "Gap — see Phase 5">

### Informational

**2. [INFO: category] file:line — Problem title**
<Same format.>

### Architectural

**3. [ARCH] file:line — Problem title**
<Design concern. Existing pattern to follow. What to look at.>

**To fix:** <Point to the existing pattern.>

### Greptile Assessment
<If comments exist: list with agree/disagree + reasoning>
```

---

## Phase 4: Interactive Q&A

After presenting findings, enter a conversation loop. Ask questions about the
code and the author's decisions — one at a time. The goal is to understand their
reasoning and identify deeper issues or convention gaps.

Good questions to ask:
- "Why did you model X as a separate controller instead of a member action?"
- "What happens if two admins click this simultaneously?"
- "Did you consider using the existing pattern in [file] for this?"
- "What's the test strategy for the error path here?"

**After each answer (or if the user provides context that changes your assessment),
you may take one of three actions:**

1. **Update a skill** — If a skill should have caught this but didn't, or if the
   skill's instructions are missing something, edit the skill's SKILL.md directly.
   Explain the change briefly.

2. **Update CLAUDE.md or docs** — If a convention is missing that would have prevented
   this issue, propose the addition. Edit the file if the user approves.

3. **Tell the author to change something** — Add to the review findings. Frame it
   as a coaching prompt (what to do + why), not a code fix.

**For any changes you make to skills or docs:** note what you changed and why, so it
can be explained in the PR or commit message. Keep it brief and descriptive.

Continue the Q&A until you've covered the important questions or the user moves on.

---

## Phase 5: CLAUDE.md & Skill Gap Analysis

Summarize all proposed systemic improvements:

```
### System Improvements

**CLAUDE.md additions:**
1. **[topic]:** "<proposed text>" — triggered by finding #N

**Skill updates:**
1. **[skill]:** <what was changed and why> — triggered by finding #N

**Already applied:**
- [list any changes made during Phase 4 Q&A]
```

---

## Phase 6: Summary for the Author

Draft a concise summary. Same tone: no filler, no compliments, just the findings
and what to do about them.

```
### Review Summary (for author)

<1-2 sentences: what the PR does well, what needs attention>

**Must fix before merge:**
- <critical items, 1 line each with the "to fix" prompt>

**Suggestions (non-blocking):**
- <informational + architectural items, 1 line each>

**Skills to use next time:**
- <any skills that were skipped and would have helped>

**Questions:**
- <anything still ambiguous>
```

**Do NOT post this anywhere.** Present to the user. They choose what to do.

---

## Phase 7: Post (with permission)

After presenting everything, ask:

> What would you like to do?
> A) Post the review summary as a PR comment
> B) Post individual comments on specific lines
> C) Commit the CLAUDE.md / skill changes (with explanation in commit message)
> D) Just discuss — don't post anything
> E) Some combination (specify)

Wait for the user's choice. Only take the actions they approve.

**For any changes committed to skills or CLAUDE.md:** the commit message should
briefly explain what was learned from the review and why the change prevents
the issue systemically. E.g.:

```
docs: add transaction convention to CLAUDE.md

Coaching review of PR #563 revealed that non-atomic status change + audit
event writes aren't covered by existing conventions. Adding guidance to
wrap related writes in transactions.
```

---

## Important Rules

- **Read the FULL diff before commenting.** Don't flag issues already addressed in the diff.
- **Teach, don't fix.** Give prompts that name the concept and point to the fix.
- **Be direct.** "This does X because Y." No preamble, no softening, no "nice work."
- **Explain like they've never heard of it, but don't dumb it down.** Plain words, concise.
- **Verify skill usage.** The skills exist to catch problems — if they weren't used, say so.
- **Improve the system.** Every review should make CLAUDE.md and skills better.
- **NEVER post without permission.** All output is local until the user says otherwise.
- **Explain changes.** When you update a skill or doc, briefly say why in the PR/commit.
- **Respect the checklist suppressions.** Don't flag things the checklist says to skip.
