---
name: bugfix
version: 2.0.0
description: |
  Red-green bug fix workflow. Reproduces the bug as a failing test, then fixes it.
  Bugs are untested behavior — the test comes first, always.
allowed-tools:
  - Bash
  - Read
  - Edit
  - Write
  - Grep
  - Glob
  - Agent
  - AskUserQuestion
  - WebFetch
---

# Bug Fix Workflow

You are running the `/bugfix` workflow. Every bug is untested behavior.

The user will describe a bug — a description, screenshot, Sentry link, Trello card, or just "X is broken." Your job is to investigate, reproduce, fix, and document it.

**When NOT to use this skill:** For trivial fixes (typos, copy changes, config values), just fix it directly — you don't need the full workflow.

## Data sources

Use these to gather context during investigation. Not all are available for every bug.

| Source | How to access | What it tells you |
|--------|--------------|-------------------|
| Sentry | Web UI (link from user or search by error) | Stack trace, frequency, affected users, first/last seen, breadcrumbs, tags |
| Fly logs | `fly logs --app garryslist` (prod) or `--app garryslist-staging` | Rails request logs, job output, errors. Filter with `grep` patterns to find relevant entries |
| Rails console (read-only) | `PROD_DB=1 bin/rails runner "..."` (requires proxy — check `~/.garryslist/prod_db/proxy.pid`) | Query production data to verify state. **Read-only SELECT queries only.** |
| Local dev server | `bin/dev` + reproduce in browser | Test the bug locally before writing the test |
| Git history | `git log --all -S "pattern"` or `git log --oneline <file>` | Find when the bug was introduced, which PR caused it |

**Scope guardrail — this is a bug fix, not a refactor:**
- The fix should be **minimal and targeted**. If you find yourself wanting to restructure a class, extract a concern, rename methods, or change an interface — STOP. That's a refactor, not a bug fix.
- **Same pattern elsewhere:** report the locations, but only fix them if the fix is the same small change copy-pasted. If fixing the pattern properly requires restructuring, note it in the PR as a follow-up.
- If you notice the fix growing — touching lots of files, changing interfaces, adding abstractions — gently remind the user: "Hey, this is turning into more of a refactor than a bug fix. Want to keep the fix minimal and do the refactor as a separate PR?" Don't block, just surface it conversationally. Refactoring is great — it just belongs in its own PR/plan, not buried inside a bug fix.

**Always stop for:**
- Ambiguity about what the bug actually is (ask)
- Pattern found elsewhere that requires restructuring to fix properly (report, suggest follow-up)
- Test won't fail after 3 attempts (the theory is wrong — ask)
- Security implications discovered during investigation (ask)
- Scope creep (see guardrail above)

**Never stop for:**
- Choosing test type (pick the right one and go)
- Choosing bug category (classify and go)
- Writing the PR body (auto-generate from the report)

---

## Step 1: Investigate

Gather context. Output your findings so the user can redirect if needed.

**1a. Read the bug source:**
- URL/screenshot/Trello card → fetch it
- Sentry link → check stack trace, frequency, affected users, first/last seen
- User description → identify exact steps to reproduce, expected vs actual

**1b. Read the code:**
- Read the affected files
- Read `docs/TESTING.md` **before writing ANY test** — this is not optional, it has stubbing rules that prevent production bugs

**1c. Search for the same pattern:**
```bash
# If the bug is caused by a bad pattern, find all instances
grep -r "the_bad_pattern" app/ --include="*.rb" -l
```
If found elsewhere, list all locations. These get fixed too.

**1d. Output your findings:**
```
What's broken: <1-2 sentences>
Category: backend | frontend-request | frontend-browser | frontend-visual | infrastructure
Affected code: <file:line>
Same pattern elsewhere: <files or "none found">
```

If category is **infrastructure** (outage, connectivity, race condition), skip to Step 2b.

---

## Step 2: Failing test (RED)

Pick the test type based on category. No deliberation — just match and go.

| Category | Test type | Command |
|----------|-----------|---------|
| `backend` | Rails integration/model/controller test | `bin/test-lane <file> -n /<name>/` |
| `frontend-request` | Rails integration test with `assert_select` | `bin/test-lane <file> -n /<name>/` |
| `frontend-browser` | Playwright E2E test in `test/e2e/` | `bin/e2e <file>` |
| `frontend-visual` | No automated test — skip to Step 3 | — |

**Write the test:**
- Target the specific broken behavior
- Follow existing conventions (Mocha stubs, fixtures, etc.)
- Place in the appropriate directory

**Run it and capture output:**
```bash
bin/test-lane <test_file> -n /<test_name>/ 2>&1 | tee /tmp/bugfix_red.txt
```

**Read the output.** Confirm it fails. If it passes, the test doesn't reproduce the bug — rewrite it. Do NOT proceed until red. If you can't get a red test after 3 attempts, **STOP** and ask the user — your theory about the bug is probably wrong.

## Step 2b: Infrastructure/transient bugs

No red-green cycle. Instead:

1. Determine what can prevent recurrence or reduce impact:
   - Retry logic / circuit breakers / timeouts / fallbacks
   - Monitoring / alerting / Sentry breadcrumbs
   - Logging for faster diagnosis next time
2. If the mitigation involves code, write tests for the mitigation (e.g., test retry on timeout).
   Run them: `bin/test-lane <file> -n /<name>/ 2>&1 | tee /tmp/bugfix_red.txt`
3. If purely operational (upgrade plan, add health check), note it and skip to Step 5.

---

## Step 3: Fix the bug (GREEN)

Make the minimal code change. **No cheating:**

- Do NOT swallow exceptions (`rescue nil`, empty `rescue`)
- Do NOT suppress errors or hide failures from Sentry
- Do NOT add `&.` / `try` / `rescue` just to silence the symptom
- Sometimes **let it crash** — a visible Sentry error beats silent wrong behavior
- If adding error handling, it must be intentional: retry, fallback, or user-facing message
- **Non-critical path exceptions** (analytics, enrichment, async) MAY be rescued but MUST use `Rails.error.report(error, handled: true, context: { ... })` — silent rescues are never acceptable

**Run the test:**
```bash
bin/test-lane <test_file> -n /<test_name>/ 2>&1 | tee /tmp/bugfix_green.txt
```

**Read the output.** Confirm it passes. If still red, adjust and retry.

For `frontend-visual` bugs: fix the code, then ask the user to visually verify.

---

## Step 4: Run broader suite

Make sure nothing else broke:

```bash
bin/test-lane <test_file> 2>&1 | tee /tmp/bugfix_suite.txt
```

Read the output. If failures, investigate and fix before proceeding.

---

## Step 5: Report

Output this exact format:

```
## Bug Report

**Bug:** <what was broken>
**Category:** backend | frontend-request | frontend-browser | frontend-visual | infrastructure
**Source:** user-reported | sentry | telemetry

**Test:** <test file>:<test name> (or "visual verification" or "N/A — operational")
**Fix:** <files changed and what changed>
**Same pattern fixed:** <other files fixed, or "none">

**Root cause:** <how this made it into production — what was missing from the test
suite, what edge case wasn't covered, what assumption was wrong, or what process
gap allowed it through>

**Prevention:** <what was done to prevent recurrence — new test coverage, retry
logic, monitoring, alerting, fallbacks, or operational changes>

**Status:** RED → GREEN | VISUAL FIX | MITIGATED
```

Then: "Ready to commit and open PR?"

---

## Step 6: Branch, commit, and PR

When the user approves:

**Create the branch** (check `git log --oneline -5` for the user's branch prefix convention):
```bash
git checkout -b <user-prefix>/bugfix-<short-slug>
```

**Commit test and fix together** (one logical unit):
```bash
git add <test_file> <fix_files>
git commit -m "$(cat <<'EOF'
fix: <short description of what was fixed>

<1-2 sentence explanation>

Co-Authored-By: Claude Opus 4.6 <noreply@anthropic.com>
EOF
)"
```

If the same pattern was fixed in multiple files, that can be a second commit:
```bash
git commit -m "$(cat <<'EOF'
fix: apply same fix to <N> other locations

Same pattern as the primary fix — <brief explanation>.

Co-Authored-By: Claude Opus 4.6 <noreply@anthropic.com>
EOF
)"
```

**Push and create PR:**
```bash
git push -u origin <branch-name>
```

```bash
gh pr create --title "[bug] fix: <short description>" --body "$(cat <<'EOF'
## Bug Report

<paste the full report from Step 5>

## Post-Mortem

**Type:** backend | frontend-request | frontend-browser | frontend-visual | infrastructure
**Severity:** critical (blocking users) | high (degraded experience) | medium (edge case) | low (cosmetic)
**Duration:** <how long the bug was live, if known>
**Users affected:** <scope — all users, logged-in only, specific page, etc.>

**Timeline:**
- Introduced: <commit/PR that introduced it, or "unknown/pre-existing">
- Detected: <how — user report, Sentry alert, internal testing>
- Fixed: this PR

**What went wrong:** <why existing tests didn't catch this>
**What we changed:** <new test coverage, process change, or monitoring added>

## Test plan
- [x] Failing test confirms bug exists (RED)
- [x] Fix makes test pass (GREEN)
- [x] Broader test suite passes

🤖 Generated with [Claude Code](https://claude.com/claude-code)
EOF
)"
```

**Output the PR URL.**
