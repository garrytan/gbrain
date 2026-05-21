---
name: issue
description: File a GitHub issue (with type + area labels and project assignment) for actionable work
user_invocable: true
---

# Issue

Actionable work lives in GitHub issues. The issue body carries the
design — Why / Shape / Plan / Acceptance. The kanban board at
<https://github.com/orgs/overtonxyz/projects/2> ("gbrain", org-level)
is the visual queue.

We don't keep a `docs/plans/` directory. Plans are issues; if a piece
of work needs more design than fits in an issue, link an ADR at
`docs/decisions/<NNNN>-<slug>.md` from the issue body.

## When to file an issue

- Work is ready to start (or could be picked up).
- A bug surfaces that needs tracking past this session.
- An incident's root cause needs a defense-in-depth measure.
- A code review surfaces a follow-up that shouldn't block the PR.

When NOT to file:

- 20-minute changes — just do them.
- Speculation ("maybe later") — that's how backlogs rot.
- New architectural direction with no consensus — start a thread or
  write a draft ADR first.

## Atomic units

Each issue is roughly **one PR's worth of work**. If the body grows
past ~30 lines, either split or link an ADR for the long-form design.

Title shape:
- `<area>: <verb-phrase>` — e.g. `inference: trial-expiry proxy gate`
- `bug: <one-line symptom>` for regressions
- Include "follow-up" in the title OR add the `follow-up` label when
  it's a flagged-but-not-blocker item.

## Filing flow

```bash
URL=$(gh issue create --repo overtonxyz/gbrain \
  --title "<area>: <verb-phrase>" \
  --label "<type>,<area>[,<modifier>]" \
  --body "<3-block body>")

gh project item-add 2 --owner overtonxyz --url "$URL"
```

`gh project item-add` is not optional — issues that aren't on the
board fall out of awareness.

## Labels

Every issue gets one **type** label + one or more **area** labels.
Optional **modifier** like `follow-up`.

**Type** — exactly one of:

- `bug` — regression, broken behavior, incident root cause
- `enhancement` — new feature, new capability
- `refactor` — internal cleanup, no user-visible change
- `chore` — maintenance (deps, configs, dotfiles)
- `documentation` — docs/, runbooks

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
- `stale` — applied by a `/stale` audit; auto-closes in 7 days

## Body shape

Three blocks, in this order:

1. **Why** — one paragraph. User problem, operator pain, leak shape.
   Include incident dates when relevant.

2. **Shape** — concrete. Files to touch, modules to add, code sketch.
   Enough that someone picking it up knows the entry points. Not a
   full design — that's the issue body or the ADR.

3. **Plan** — milestone breakdown if the work has multiple coherent
   stages. Skip for single-PR work.

Optional fourth: **Acceptance** — what "done" means when it isn't
obvious (backfill required, regression test required, etc.).

If the design genuinely needs more than ~30 lines, link an ADR at
`docs/decisions/<NNNN>-<slug>.md` and keep the issue body brief.

## Status (Todo / In Progress / Done)

The board's Status field moves automatically as work progresses:

- New issue → **Todo** (set when the item is added to the project)
- PR opens referencing the issue (`Closes #N` / `Fixes #N` / `Refs #N`)
  → **In Progress**
- PR merges, or issue closes → **Done**

Working on something with no PR yet (investigation, design spike)?
Drag the card to In Progress manually so the board reflects reality.
Don't manually move to Done — let the close-trigger handle it.

## Closing issues from PRs

In your PR description:

- `Closes #N` — fully resolves. Auto-closes on merge.
- `Fixes #N` — same, for bugs.
- `Refs #N` — partially addresses; the issue stays open. Explain in
  the PR body what's still left.

The project-board card moves to Done on auto-close. No manual
maintenance needed.

## Viewing what's open

```bash
# Everything on the board
gh project item-list 2 --owner overtonxyz --format json \
  | jq -r '.items[] | "#\(.content.number) \(.content.title)"'

# Open issues by area
gh issue list --repo overtonxyz/gbrain --label inference --state open

# Issues assigned to someone
gh issue list --repo overtonxyz/gbrain --assignee <handle>
```

Or load <https://github.com/orgs/overtonxyz/projects/2> for the visual
kanban.

## Don't

- Don't open `docs/plans/<X>.md` and a parallel issue. That directory
  doesn't exist anymore; issues are the canonical home.
- Don't file omnibus issues ("implement billing"). Atomic only.
- Don't skip the project-board add. The board IS the queue.
- Don't add an issue to the board manually via the web UI when you're
  already in a terminal — `gh project item-add` is one line.
