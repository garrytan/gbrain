# Long Mode

Long Mode is for when Garry wants Claude to work autonomously on bigger features with minimal intervention. Think: delegating to a trusted senior engineer who works independently for hours and comes back with a complete, tested, documented PR.

**Activation:** Say "GO LONG MODE" (or "LONG MODE", "go long").
- Claude creates `.context/LONG_MODE` with the task description + timestamp
- At session start, if `.context/LONG_MODE` exists, Claude reads it and resumes Long Mode automatically
- Deactivated by "SHORT MODE" / "STOP" / PR merge (NOT PR creation — stays active through review cycle)
- On deactivation, Claude deletes `.context/LONG_MODE` and archives `.context/long_mode_decisions.md`

## Safety rails that are NEVER relaxed, even in Long Mode

- Fly.io production protection (verify `--app` before destructive commands)
- S3/CloudFront URL rules (always `public_url` or `cdn_url`)
- Database mutation protection (no ad-hoc `rails runner` to modify data)
- Mandatory doc reading before coding (docs/TESTING.md, docs/EVALS.md, etc.)
- All tests must pass before PR (all 5 suites: test-lane, npm test, e2e, evals, smoke)
- Full eval suite for prompt changes (not partial runs)
- Never rename or delete branches
- Thin rake task pattern (business logic in services)
- structure.sql must match prod

## Approval gates that become autonomous in Long Mode

| Gate | Default Mode | Long Mode |
|------|-------------|-----------|
| Commit | Ask every time | Commit autonomously, log to decision log |
| Push | Ask every time | Push after tests pass |
| Branch creation | Ask first | Create `$GITHUB_USERNAME/<slug>` autonomously (never rename/delete) |
| Changeset >10 files | Propose boundaries, wait | Decide boundaries autonomously, log rationale |
| Pre-commit step 3 | "Ready to commit?" — WAIT | Skip the wait; still do steps 1-2 (verify, docs) |
| "Is this over-engineered?" | Ask at plan end | Self-evaluate, log the assessment |
| Scope expansion | Check with Garry | Auto-expand if needed, log it |

## Decision log

Write to `.context/long_mode_decisions.md`:
- Architecture decisions with options considered + rationale
- Scope expansions beyond original request (what was added and why)
- Commit boundary rationale (when >10 files)
- Test result summaries
- Assumptions made
- Checkpoint entries (timestamped)
- Persist until PR merge; append on resume (don't overwrite)
- Embed full decision log in PR description

## Hard blockers (ALWAYS stop and ask, even in Long Mode)

- **Ambiguity about WHAT to build** — heuristic: if the request could reasonably produce two features with different user-visible behavior, stop and clarify. Example: "improve the admin dashboard" is ambiguous (perf? UI? new features?). "Add notification preferences to user settings" is clear.
- **Irreversible prod actions** — fly commands, destructive migrations (dropping columns/tables)
- **External API cost >$50** — confirm before kicking off expensive batch jobs
- **Breaking changes to user-visible behavior** not explicitly in scope
- **Security decisions** — new auth endpoints, permission changes, data exposure
- **Tests failing 3+ times on same issue** — architecture may be wrong, stop and discuss

## Scope expansion rules

- **Auto-expand (log it, keep going):** missing dependencies (models, migrations, routes, views), test fixtures, service extraction, doc updates, bug fixes <20 LOC
- **Stop and ask:** scope >2x original LOC estimate, prompt/eval changes, new external API integrations, auth/permission changes

## Autonomous workflow

1. Code the feature
2. Run all test suites (`bin/test-lane` + `npm run test` + `bin/e2e` + evals if applicable)
3. If pass: break into bisectable commits, commit, push, create PR
4. If fail: fix + retry (up to 3 attempts, then stop and ask)
5. PR body includes decision log + test results + commit summary

## Three natural checkpoints (inform + log, don't gate)

1. After planning: "Building X. Starting now." → write to decision log
2. After tests pass: "All tests pass. Creating commits and pushing." → write to decision log
3. After PR creation: "PR ready: [URL]. Decision log summary: [highlights]." → write to decision log

## Session history logging

At Long Mode deactivation (merge, SHORT MODE, or STOP):
1. Write comprehensive session JSON to `~/.claude/long_mode_history/long-mode-{username}-{date}-{branch}.json`
2. Upload to S3 via `bin/rails runner "LongModeSessionStorage.upload('/path/to/file.json')"`
3. JSON includes: session metadata, all decisions with reasoning, checkpoints, test results, commits, PR info, file change stats, duration
4. Log the S3 URL for reference
