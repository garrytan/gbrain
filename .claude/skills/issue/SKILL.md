---
name: issue
description: File a GitHub issue for actionable work (with labels, project assignment, links back to its plan doc)
user_invocable: true
---

# Issue

Actionable work lives in GitHub issues. Plan docs (`docs/plans/*.md`) carry
the architectural narrative — the *why* and the *what shape*. Issues carry
the unit of *what gets done next* — assignable, status-trackable, PR-closable.

The kanban view of everything in-flight is here:
**https://github.com/orgs/overtonxyz/projects/2** (org board "gbrain").

## When to file an issue

- A plan doc has a milestone or phase that's ready to start.
- A code review surfaces a follow-up that shouldn't block the PR.
- A bug is reported that needs tracking past this session.
- An incident's root cause needs a defense-in-depth measure.

When NOT to file:
- Something the current PR already does (use the PR description instead).
- A new architectural direction — write a `docs/plans/*.md` plan doc first,
  then file issues against its milestones.
- Bikeshedding / generic "maybe later" — those die in the bottom of the
  project board.

## Atomic units

Each issue is **one PR's worth of work**. If the body needs subheadings
beyond context + acceptance, split it. A 10-bullet checklist is a smell.

Title shape:
- Bug: `bug: <one-line symptom>`
- Feature: `<area>: <verb-phrase>` — e.g. `inference: trial-expiry proxy gate`
- Refactor: `refactor: <thing> → <thing>`
- Follow-up: include "follow-up" in the title OR add the `follow-up` label.

## Filing flow

Use `gh issue create`. Always set labels + add to the project board:

```bash
URL=$(gh issue create --repo overtonxyz/gbrain \
  --title "inference: trial-expiry proxy gate" \
  --label "inference,billing,follow-up" \
  --body "<body markdown>")

gh project item-add 2 --owner overtonxyz --url "$URL"
```

Every issue gets one **type** label + one or more **area** labels.
Optional **modifier** like `follow-up`.

**Type** — exactly one of:

- `bug` — regression, broken behavior, incident root cause
- `enhancement` — new feature, new capability
- `refactor` — internal cleanup, no user-visible change
- `chore` — maintenance (deps, configs, dotfiles)
- `documentation` — docs/, runbooks, plan docs

**Area** — one or more of:

- `inference` — proxy, attachments, keys, allowances
- `billing` — Stripe, credits, allowance periods, comp/trial
- `ui` — workspace LV / ministry LV / marketing
- `infra` — Repo, Oban, Fly adapter, machines
- `security` — secrets, egress, auth gates
- `ci` — workflow, lint, test pipeline
- `observability` — health probes, dashboards, alerts
- `tooling` — `./gb`, mix tasks, dev scripts

**Modifier** — optional:

- `follow-up` — flagged-during-review, defer-after-merge
- `flake` — known intermittent test failure

## Body shape

Three blocks, in this order, no fluff:

1. **Why** — one paragraph. The user problem, the operator pain, the
   architectural gap, the leak shape. Include incident dates when relevant.

2. **Shape** — concrete. Files to touch, modules to add, code sketch if it
   helps. Not a full design — that's the plan doc — but enough that the
   person picking it up knows the entry points.

3. **Plan** — a link to the plan doc + section. `docs/plans/foo.md § M2`.
   Skip if there's no parent plan doc; otherwise this is mandatory so
   reviewers can find the larger context.

Optional fourth block: **Acceptance** — bulleted list of what "done"
means. Useful when "done" isn't obvious from the shape (e.g., includes
backfill, requires a regression test, etc.).

## Closing issues from PRs

In your PR description, write `Closes #N` (or `Fixes #N` for bugs). When
the PR merges, GitHub auto-closes the issue and moves the project-board
card to Done.

If a PR partially addresses an issue (lands one milestone of a multi-step
plan), write `Refs #N` instead and explain in the PR body what's still
left. The reviewer can decide whether to leave the issue open or split
into a new one.

## Viewing what's open

```bash
# Everything on the gbrain board
gh project item-list 2 --owner overtonxyz --format json | jq '.items[] | "#\(.content.number) \(.content.title)"'

# Open issues filtered by area
gh issue list --repo overtonxyz/gbrain --label inference --state open

# What's assigned to a specific person
gh issue list --repo overtonxyz/gbrain --assignee <handle>
```

The board's web view (https://github.com/orgs/overtonxyz/projects/2) is
the visual kanban — Todo / In Progress / Done. Drag cards between columns
or rely on PR-auto-close to move them.

## Don't

- Don't open a plan doc *and* a parallel issue covering the same scope.
  The plan doc is the narrative; the issues are the work. Issues link to
  the plan doc, not the other way around.
- Don't file omnibus issues ("implement billing"). Atomic units only.
- Don't skip the project-board add — issues that aren't on the board
  fall through the cracks. The board IS the work queue.
- Don't add an issue to the project board manually via the web UI when
  you're already in a terminal. `gh project item-add` is two lines and
  doesn't context-switch.
