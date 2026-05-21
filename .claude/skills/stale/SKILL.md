---
name: stale
description: Audit open GitHub issues for drift from reality and mark stale ones with a reason
user_invocable: true
---

# Stale

Routine staleness audit on open issues. Issues drift — a code path
gets refactored, an incident resolves another way, a plan gets
overtaken by a better idea. Drifted issues take attention from real
work; left alone they hoard space on the board.

This skill walks open issues, identifies drift, and marks the ones
that have lost their premise with a `stale` label + a reason comment.
A GitHub Actions workflow (`.github/workflows/stale.yml`) auto-closes
anything sitting in `stale` for 7+ days.

The reason comment is the load-bearing part. Future agents (and
humans) reading the stale issue need to understand *why it was marked*,
so they can either:

- **Confirm the close** — do nothing, it goes automatically.
- **Push back** — remove the `stale` label, update the body, explain
  why it's still relevant. The label removal cancels the auto-close.

## When to run

- Periodically (every few weeks).
- Before a release, to make sure the open-issue list reflects what's
  actually planned.
- After a big refactor (the refactor probably invalidated some
  pending issues).
- When the board feels noisy.

NOT after every PR. Staleness is a slow signal; running this on every
PR adds noise.

## Procedure

For each open issue:

1. **Read the body + comments.** Note the Why / Shape / Plan
   sections. What code path does this assume? What incident does it
   reference?

2. **Probe the code.** Has the assumption shifted? Quick checks:
   - Files the issue names: still exist? `ls <path>` / `git log`.
   - Modules the issue calls for: still in `lib/`? `grep -r "ModuleName"`.
   - Mix tasks: still in `mix help`?
   - The bug it reports: still reproducible?
   - The incident it cites: closed via another mechanism?
   - The plan-doc-derived design: the design changed since (e.g.,
     superseded by a newer approach)?

3. **Categorize:**
   - **Fresh** — body matches current reality. Leave alone.
   - **Drifted, still wanted** — body wrong but the intent's still
     valid. Edit the issue body to match reality. Don't mark stale.
   - **Drifted, premise gone** — the thing it solves doesn't apply
     anymore. Mark stale.
   - **Superseded** — there's a newer issue (or shipped PR) that
     does what this asked for. Mark stale, link the replacement in
     the reason comment.

## Marking stale

```bash
# Add the label.
gh issue edit <N> --repo overtonxyz/gbrain --add-label stale

# Add the reason comment — REQUIRED. Without it the auto-close
# leaves no breadcrumbs.
gh issue comment <N> --repo overtonxyz/gbrain --body "<reason>"
```

The reason comment is what future agents read first. Shape:

```
Marked stale: <one-paragraph explanation>.

Specifically: <what changed; what file/module/decision invalidated
the premise; or what shipped that subsumed this>.

If this is wrong, remove the `stale` label and edit the issue body
to reflect current reality. Otherwise this auto-closes in 7 days.
```

Cite specifics. "The custodian-rename in #76 ate the
`owner_org_id` field this issue references" is useful; "code
changed" is not. The next reader is making a decision based on
your reasoning, so leave them enough to decide.

## What NOT to mark stale

- **Issues you don't understand.** If you can't tell whether the
  body matches reality, skip — let someone with more context judge.
- **Issues mid-PR.** If there's an open PR referencing the issue
  (`Closes #N` or similar in any open PR), the work is in flight.
  Leave alone.
- **Recent issues.** An issue filed within the last week probably
  still reflects its filer's intent. Wait longer.
- **Parked work explicitly labeled as such.** A `parked` or
  `wontfix` label is the explicit "shelved" signal; don't double-tag.

## Reversing

If a `stale`-labeled issue gets updated within the 7-day window
(comment, edit, label change), the auto-close workflow's
`remove-stale-when-updated: true` cancels the close. Manually:

```bash
gh issue edit <N> --repo overtonxyz/gbrain --remove-label stale
```

Then update the body so the issue makes sense again.

## Don't

- Don't mark stale without a reason comment. The label without
  context is hostile.
- Don't bulk-mark. Each issue needs an individual read + reason.
- Don't run this against issues you just filed yourself this session.
- Don't lower the 7-day window. Operators in different timezones need
  time to push back.
