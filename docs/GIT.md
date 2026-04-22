# Git hygiene

## Philosophy

**One commit, one logical change, cleanly revertable.**

When something breaks in production, `git revert <sha>` has to undo the broken change without also undoing unrelated work that shipped alongside it. A commit that bundles a feature with a drive-by refactor can't be reverted cleanly — you get the bug back *and* you lose the refactor. Bundle commits make the audit trail lie.

The cost of splitting a commit is 30 seconds with `git add -p`. The cost of a bundled commit is a painful three-way merge the first time you need to revert one half of it.

## What counts as "one logical change"

A commit is one logical change if you can describe it in one sentence without using "and."

| Good | Bad |
|------|-----|
| `feat(brain-chat): render markdown in brain replies` | `feat: markdown rendering and bubble styling refactor` |
| `fix(runtime): detect pglite init by path existence` | `fix: pglite init + rename helper module + format` |
| `refactor(tenants): extract container_env/1` | `refactor: extract container_env and add upgrade sweeper` |

**Tests ship with the code they test, in the same commit** — they are part of the same logical change. A feature commit without its tests is incomplete, not a separate commit.

**Drive-by fixes get their own commit.** If you spot a typo or a dead import while implementing a feature, that's a separate commit, not a bonus hitchhiker on the feature commit.

## Commit message format

Follows [Conventional Commits](https://www.conventionalcommits.org/):

```
type(scope): short subject under ~70 chars

Optional body explaining *why* this change exists.
The diff shows *what* — the body is for context the diff can't carry:
motivation, alternatives considered, links to issues.
```

### Types

| Type | Meaning |
|------|---------|
| `feat` | New user-facing behavior |
| `fix` | Bug fix |
| `refactor` | Internal change, no behavior difference |
| `docs` | Documentation only |
| `chore` | Tooling, deps, config, repo maintenance |
| `test` | Tests only (rare — usually bundled with `feat`/`fix`) |
| `perf` | Performance change |

### Scope

The part of the codebase touched. Pick whatever a reader grepping the log would search for. Examples from this repo: `brain-chat`, `runtime`, `credentials`, `provisioning`, `tenants`, `claude` (for CLAUDE.md edits).

Scope is optional when the change spans the whole app (`chore: bump elixir to 1.17`).

### Subject line

- Under ~70 characters.
- Imperative mood: "add", "fix", "remove" — not "added", "fixes", "removing".
- No period at the end.
- Lowercase after the `type(scope):` prefix, unless it's a proper noun.

### Body

Use when the *why* isn't obvious from the diff. Skip when it is.

- Wrap at ~72 characters.
- Explain motivation, not mechanics. The diff shows mechanics.
- Reference issues/PRs with `#123` or full URLs.

## Staging hunks, not whole files

When the working tree has unrelated changes, `git add -p` stages hunk-by-hunk. You accept (`y`), skip (`n`), or split (`s`) each hunk until the index matches exactly one logical change. Commit. Repeat for the next logical change.

The `-p` flag is the single most valuable git command for keeping history clean. Learn its prompts:

- `y` — stage this hunk
- `n` — skip this hunk
- `s` — split this hunk into smaller ones
- `e` — edit the hunk manually (when split isn't granular enough)
- `q` — quit

## Amend policy

**Never amend a commit that has been pushed.** If you realize a pushed commit was wrong, make a *new* commit that corrects it. The history matters — anyone who pulled the original has it in their reflog, and amending rewrites history in a way that diverges from theirs.

Amending an unpushed commit is fine. Use it to:
- Fix a typo in a commit message before pushing.
- Add a forgotten file that belongs in the same logical change.
- Squash a "wip" commit into the real one you're building.

## When you realize a commit was wrong *after* pushing

Make a new commit. Options:

- **`git revert <sha>`** — creates a new commit that undoes the bad one. Leaves the bad commit in history but neutralizes it. Right for clearly-broken changes.
- **Corrective commit** — a new `fix:` commit that adjusts the broken behavior. Right when the original commit was directionally correct but had a bug.

Never force-push `main` to "erase" a mistake. Force-push to a feature branch is fine before it's merged; force-push to `main` rewrites shared history and is one of the few actions this CLAUDE.md treats as off-limits.

## Pre-push checklist

Before pushing any commit:

- [ ] Does the subject line describe the change in one sentence, without "and"?
- [ ] Does `git show HEAD` show only the hunks that belong together?
- [ ] Do the tests for this change live in the same commit?
- [ ] Does `mix test` pass?
- [ ] Does `mix format --check-formatted` pass?

If any are no, fix before pushing.
