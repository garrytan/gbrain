# Workflow: plans, issues, and the project board

How we track work. Three places, one rule:

- **`docs/plans/*.md`** — architectural narrative. The *why* and the
  *what shape*. Lives in the repo, versioned with the code it describes.
- **GitHub issues** — actionable units. Each one is roughly one PR's
  worth of work. Assignable, status-trackable, closable from a PR.
- **Project board** — the kanban view of every issue in flight.
  Org-level at <https://github.com/orgs/overtonxyz/projects/2>, named
  **gbrain**. Default Status field with Todo / In Progress / Done.

**Rule:** plan docs reference issues; issues reference plan docs. One
direction each. Plans don't track status. Issues don't carry
architectural context — they link out to the plan.

## When to file a plan doc

When the work is non-trivial enough that someone reviewing the
implementation later will want to know *why this shape and not another*.
A plan doc captures the decision space — alternatives considered, the
choice made, the deliberate non-goals.

Plan docs typically have:

1. **Context / Why** — the problem this solves; the incident or constraint
   driving it.
2. **Design** — schema sketches, module boundaries, contract examples.
3. **Phases / Milestones** — broken into atomic units (each a future issue).
4. **What this deliberately does NOT do** — the non-goals.
5. **Follow-ups** — items spun off as separate issues post-merge.

Don't write a plan doc for a single-PR change. The PR description carries
the *why* in that case.

## When to file a GitHub issue

- A plan-doc milestone is ready to start.
- A code review surfaces a follow-up that shouldn't block the PR.
- A bug needs tracking past this session.
- An incident's root cause needs a defense-in-depth measure.

If you find yourself wanting an issue that's bigger than one PR, split
it. If it's so small it's done in 20 minutes, just do it — don't file.

## Filing flow (canonical)

```bash
URL=$(gh issue create --repo overtonxyz/gbrain \
  --title "<area>: <verb-phrase>" \
  --label "<area>,<follow-up if applicable>" \
  --body "<3-block body>")

gh project item-add 2 --owner overtonxyz --url "$URL"
```

`gh project item-add` is not optional — issues that aren't on the board
fall out of operator awareness. The board IS the work queue.

The `/issue` skill (`.claude/skills/issue/SKILL.md`) automates this for
Claude sessions; the form above is for terminals.

## Labels

Two axes, both required on every issue: **type** (what kind of work)
and **area** (what slice of the codebase). Optional **modifiers** like
`follow-up` layer on top.

`gh label list --repo overtonxyz/gbrain` is the source of truth. As of
2026-05-20:

**Type** — exactly one:

| Label | Use for |
|---|---|
| `bug` | regression, broken behavior, incident root cause |
| `enhancement` | new feature, new capability |
| `refactor` | internal cleanup, no user-visible behavior change |
| `chore` | maintenance (deps, configs, dotfiles) |
| `documentation` | docs/, runbooks, plan docs |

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

Add a new label by `gh label create <name> --repo overtonxyz/gbrain
--color <hex>`. Keep it lowercase, no `area:` prefix (matches the
existing `ci` / `flake` convention).

## Issue body shape

Three blocks, in this order:

1. **Why** — one paragraph. The user problem, the operator pain, the
   leak shape. Include incident dates when relevant.
2. **Shape** — concrete. Files to touch, modules to add, code sketch.
   Not a full design — that's the plan doc.
3. **Plan** — link to the plan doc + section, e.g.
   `docs/plans/foo.md § M2`. Mandatory when there's a parent plan.

Optional fourth: **Acceptance** — what "done" means when it isn't
obvious (e.g., backfill required, regression test required).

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

Or load <https://github.com/orgs/overtonxyz/projects/2> for the visual
kanban.

## Keeping the surface area lean

Stale docs are worse than missing docs. They mislead — and the cost
of maintaining a fiction grows quietly as the codebase moves.

Prefer **less stuff that's true** over **more stuff that might be true**.
Concrete rules:

- **When a plan ships, delete the plan doc.** Git log preserves it
  (`git log --all -- docs/plans/<name>.md`). Don't archive into a
  `done/` subfolder — that's hoarding with extra steps. The PR that
  ships the last milestone of a plan should also delete the plan
  doc in the same commit.
- **When an issue closes, sweep its plan doc.** If the plan is fully
  done, delete it. If milestones remain, trim the doc to the still-
  relevant design — drop the bullet lists of "what we'll do" that
  are now issues.
- **When a skill outlives its usefulness, delete it.** Skills that
  describe a workflow we no longer follow are a tax on every Claude
  session that has to read them. Delete, don't deprecate.
- **When a doc gets stale, fix it or delete it.** A doc that's
  half-right is worse than a doc that doesn't exist — a reader has
  to figure out which half to trust, and may not realize there are
  two halves.
- **Don't add docs speculatively.** "Future contributors might want
  to know X" is rarely worth carrying. Wait until someone actually
  needs it, then write what they need.

The expected lifecycle of a plan doc is **weeks**, not months. If a
plan doc has been sitting unchanged for a quarter and its work isn't
moving, file what's relevant as an issue and delete the doc. The
issue can carry the residual design context; the plan doc can come
back if scope grows again.

For the doc tree at large, the test is: *if a new contributor reads
this doc and the code, will they end up consistent or confused?* If
the doc reads like a museum, delete it.

## What goes where: the cheat sheet

| Type of thought | Lives in |
|---|---|
| "Here's a body of work we want to do, here's the design" | `docs/plans/<slug>.md` |
| "Here's the next concrete unit of that work" | GitHub issue + project board |
| "Here's what done looks like for the unit I just took" | Issue body — acceptance section |
| "Here's why this code is shaped this way" | Plan doc + code comments |
| "Here's what I shipped" | PR description + commit message |
| "Here's the principle / rule we've learned" | Memory entry + this doc / CLAUDE.md |
| "Here's a thing I'd file as an issue, but haven't yet" | Pending session task list (ephemeral) |
| "Here's a temporary work-tracker for THIS session" | Session task list (ephemeral) |
