# Workflow: issues, decisions, and the project board

How we track work. The model:

- **GitHub issues** carry the *what we're going to do*. Atomic, assignable,
  status-trackable. Each issue is roughly one PR's worth. Issue body
  carries the design — Why / Shape / Acceptance.
- **`docs/decisions/<NNNN>-<slug>.md`** (ADR-style) holds the
  load-bearing *why we chose this and not that* for decisions that
  genuinely need more than fits in an issue. Short. Dated. No
  status tracking.
- **The project board** (org-level, [gbrain at
  overtonxyz/projects/2](https://github.com/orgs/overtonxyz/projects/2))
  is the visual Kanban — Todo / In Progress / Done. Issues that aren't
  on the board fall out of awareness; the board IS the queue.
- **`docs/*.md`** is the "how it works right now" reference — code
  rules, layering, terminology, runbooks. Versioned with the code,
  accurate at any commit, no status to maintain.

We deliberately don't keep a `docs/plans/` directory anymore. Plans live
as issues. The lifecycle of a plan is "open → in progress → closed,"
not "exists as a doc → still exists → still exists."

## When to file an issue

- A piece of work is ready to start (or could be picked up).
- A bug is reported.
- An incident's root cause needs a defense-in-depth measure.
- A code review surfaces a follow-up that shouldn't block the PR.

If the work is so small it's done in 20 minutes, just do it — don't
file. If it's so big it can't fit in one PR, split.

## When to write an ADR (decision doc)

When the *why this and not that* is load-bearing for future maintenance
AND wouldn't fit comfortably in an issue body. Genuine architectural
decisions: storage format choices, framework selection, security
posture changes.

Most work doesn't need an ADR. The issue body's Why section is enough.

ADRs live at `docs/decisions/<NNNN>-<slug>.md` where `NNNN` is a
zero-padded sequence number. Shape: 1-2 paragraph context, the
decision, alternatives considered, consequences. No status field — if
the decision is reversed, write a new ADR that says so.

## Filing flow

```bash
URL=$(gh issue create --repo overtonxyz/gbrain \
  --title "<area>: <verb-phrase>" \
  --label "<type>,<area>[,<modifier>]" \
  --body "<body markdown>")

gh project item-add 2 --owner overtonxyz --url "$URL"
```

`gh project item-add` is not optional — the board IS the queue.

The `/issue` skill (`.claude/skills/issue/SKILL.md`) automates this for
Claude sessions; the form above is for terminals.

## Labels

Two axes, both required on every issue: **type** + **area**. Optional
**modifier** layers on top.

`gh label list --repo overtonxyz/gbrain` is the source of truth. As of
2026-05-21:

**Type** — exactly one:

| Label | Use for |
|---|---|
| `bug` | regression, broken behavior, incident root cause |
| `enhancement` | new feature, new capability |
| `refactor` | internal cleanup, no user-visible behavior change |
| `chore` | maintenance (deps, configs, dotfiles) |
| `documentation` | docs/, runbooks |

**Area** — one or more:

| Label | Use for |
|---|---|
| `inference` | proxy, attachments, keys, allowances |
| `billing` | Stripe, credits, allowance periods, comp/trial |
| `ui` | workspace LV / ministry LV / marketing |
| `infra` | Repo, Oban, Fly adapter, machines |
| `security` | secrets, egress, auth gates |
| `ci` | workflow, lint, test pipeline |
| `observability` | health probes, dashboards, alerts |
| `tooling` | `./gb`, mix tasks, dev scripts |

**Modifier** — optional:

| Label | Use for |
|---|---|
| `follow-up` | flagged-during-review, defer-after-merge |
| `flake` | known intermittent test failure |
| `stale` | marked by a `/stale` audit; auto-closes in 7 days (see Staleness lifecycle below) |

Add a label by `gh label create <name> --repo overtonxyz/gbrain --color
<hex>`. Lowercase, no `area:` prefix.

## Issue body shape

Three blocks, in this order:

1. **Why** — one paragraph. The user problem, the operator pain, the
   leak shape. Include incident dates when relevant.
2. **Shape** — concrete. Files to touch, modules to add, code sketch.
   Enough that someone picking it up knows the entry points.
3. **Plan** — milestone breakdown if the work has multiple coherent
   stages. Skip if it's a single PR.

Optional fourth: **Acceptance** — what "done" means when it isn't
obvious (e.g., requires backfill, requires regression test).

If you find yourself writing more than ~30 lines of body, the work
probably needs splitting OR genuinely needs an ADR linked from the
issue.

## The Status field (the kanban columns)

The board has three Status columns: **Todo / In Progress / Done**. The
view at <https://github.com/orgs/overtonxyz/projects/2/views/2> is the
visual queue.

You almost never set Status manually. Project workflows handle the
transitions:

| When | Status moves to |
|---|---|
| Issue gets added to the project | Todo |
| A PR linked to the issue opens (`Closes #N`, `Fixes #N`, `Refs #N`) | In Progress |
| The PR merges (or the issue closes for any reason) | Done |

So the board reads naturally: every Todo card is unstarted, every In
Progress card has at least one open PR aimed at it, every Done card
shipped.

**If you're working on an issue without an open PR yet** (early
investigation, design spike), drag the card to In Progress manually
so it shows up in the right column. The automation won't override
your manual move.

**Don't manually move cards to Done** — let the PR-merge or
issue-close trigger handle it. Manual Done moves leave behind open
issues that look closed on the board, which is the worst-of-both.

## Closing from a PR

In the PR description:

- `Closes #N` — fully resolves the issue. Auto-closes on merge.
- `Fixes #N` — same, for bugs.
- `Refs #N` — partially addresses; the issue stays open. Explain in
  the PR body what's still left.

The project-board card moves to Done on auto-close. No manual board
maintenance needed.

## Viewing what's open

```bash
# All cards on the board (titles only)
gh project item-list 2 --owner overtonxyz --format json \
  | jq -r '.items[] | "#\(.content.number) \(.content.title)"'

# Open issues by area
gh issue list --repo overtonxyz/gbrain --label inference --state open

# Issues assigned to someone
gh issue list --repo overtonxyz/gbrain --assignee <handle>
```

Or load <https://github.com/orgs/overtonxyz/projects/2>.

## Staleness lifecycle

Issues drift — a code path gets refactored, an incident resolves
another way, a plan gets overtaken by a better idea. Drifted issues
take attention from real work.

The flow:

1. **An agent (or operator) audits** open issues periodically via
   the `/stale` skill (`.claude/skills/stale/SKILL.md`).
2. **Drifted issues get the `stale` label + a reason comment** that
   explains specifically why the premise no longer holds. The
   reason comment is mandatory — without it the auto-close leaves
   no breadcrumbs for the next reader.
3. **7-day grace window.** Anyone (human or agent) can reopen the
   conversation by removing the `stale` label, editing the body to
   reflect current reality, or commenting. Any update cancels the
   auto-close.
4. **Auto-close on day 8.** The `.github/workflows/stale.yml`
   workflow runs daily; issues that have been `stale` for 7+ days
   close with a reference to the original reason comment.

When you see a `stale`-labeled issue:

- Read the most recent comment first — that's the reason.
- Decide: confirm (do nothing, it closes) or push back (remove
  label + update body).

What gets marked:

- Issues whose premise has been invalidated by shipped work.
- Issues superseded by newer issues or by a PR that solved the
  same problem differently.
- Issues whose Shape section references files / modules / decisions
  that no longer exist.

What doesn't:

- Issues with an open PR closing them. The work's in flight.
- Issues filed within the last week. Filer's intent is still fresh.
- Anything `parked` / `wontfix` — explicitly shelved labels stand
  on their own.

## Keeping the surface area lean

Stale docs are worse than missing docs — they mislead, and the cost of
maintaining a fiction grows quietly as the codebase moves.

Rules:

- **Pointer comments expire.** Code/doc comments that say "see
  `docs/X.md`" rot when X moves or gets deleted. Prefer to put the
  load-bearing context in the code/doc itself.
- **When a doc gets stale, fix it or delete it.** A doc that's
  half-right is worse than no doc — readers have to figure out which
  half to trust.
- **When a skill outlives its usefulness, delete it.** Skills that
  describe a workflow we no longer follow are a tax on every session
  that has to read them.
- **Don't add docs speculatively.** "Future contributors might want
  X" is rarely worth carrying. Wait until someone needs it, then
  write it.

For the doc tree at large, the test is: *if a new contributor reads
this doc and the code, do they end up consistent or confused?* If the
doc reads like a museum, delete it.

## What goes where: the cheat sheet

| Thought | Lives in |
|---|---|
| "Here's a piece of work we want to do" | GitHub issue |
| "Here's the design for that work" | The issue body (Why / Shape) |
| "Here's a load-bearing why-not-that" | `docs/decisions/<NNNN>-<slug>.md` |
| "Here's how this code works today" | `docs/<topic>.md` or moduledoc |
| "Here's the operator playbook for X" | `docs/runbooks/<topic>.md` |
| "Here's a code rule / convention" | `CLAUDE.md` or `docs/<topic>.md` |
| "Here's what I shipped" | PR description + commit message |
| "Here's a principle we've learned" | Memory entry + this doc / CLAUDE.md |
| "Here's a thing I might do but haven't" | Don't write it down. Either file an issue or drop it. |
