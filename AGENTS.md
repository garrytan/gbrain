# Agents working on GBrain

GBrain is memory for people and their AI agents: TypeScript on Bun, on PGLite or Postgres. These are the rules for every agent; [CLAUDE.md](CLAUDE.md) only imports them.

## Installing or using GBrain

- Install from GitHub, **never** npm (that `gbrain` is unrelated): `bun install -g github:garrytan/gbrain#stable`, then follow [INSTALL_FOR_AGENTS.md](INSTALL_FOR_AGENTS.md). Keep the user's agent identity and config.
- Hosted ([gbrain.io](https://gbrain.io), MCP at `https://gbrain.io/mcp`): keep `mcp get` output off transcripts so tokens never leak.
- Automatic capture and paid enrichment are opt-in; the [conversation archive](docs/guides/conversation-archive.md) is on by default on a personal brain (`gbrain transcripts archive off`). A new install may turn anonymous usage counts on: show the person its notice word for word. Where gbrain asks instead, never choose for them ([telemetry](docs/guides/telemetry.md)).
- Only when asked for a new personal agent: [BOOTSTRAP_FOR_AGENTS.md](BOOTSTRAP_FOR_AGENTS.md).

## Build and test

- `bun install --frozen-lockfile` (Bun 1.4.4+).
- One file: `bun test test/<name>.test.ts`. Unit suite: `bun run test`. Guards and typecheck, before every push: `bun run verify`.
- Real Postgres: `docker compose -f docker-compose.test.yml up -d`, then `DATABASE_URL=postgresql://postgres:postgres@localhost:5434/gbrain_test bun run test:e2e`.
- Tests run destructive SQL: never point them at a database anyone uses. A bare `bun test` refuses to run while `DATABASE_URL` or `GBRAIN_DATABASE_URL` is set.
- Send long test output to a file; piping it through `head` or `tail` hides failures and exit codes.
- Pull request checks run only part of the tests (no full unit, serial, slow or E2E run): run the tests for what you changed. For a full run on your head, add the `full-ci` label.
- After editing docs or a generator's source: `bun run regen:all`.
- More: [TESTING.md](docs/TESTING.md), [CI red runbook](docs/ci-red-runbook.md).

## Land a change

- Branch from `master`; open the pull request against it. Title: plain words, no version. Add `changelog.d/<branch-slug>.md` ([format](changelog.d/README.md)). Never edit VERSION, the version in any manifest, or CHANGELOG.md: releases stamp them.
- **A change that can be undone needs tests and green CI, nothing else:** no `/ship`, no review, no `/document-release`. Say in the pull request how to undo it.
- **A change that can lose or expose data, open access, spend money or publish something** is read by a second model first.
- When the required checks are green on the exact commit you tested: `gh pr merge <n> --squash --match-head-commit <sha>`. Never bypass a required check.
- Bring `master` in with a merge; never rebase or force-push.
- Releases are separate: [RELEASING.md](docs/RELEASING.md).

## Never commit

- Real people, companies, funds or private agent names, anywhere public: code, tests, docs, changelog, commits, pull requests. Use `alice-example`, `charlie-example`, `acme-example`, `widget-co`, `fund-a`, and `your OpenClaw` (`Garry's OpenClaw` only in a first-person origin story).
- Keys, tokens or anyone's brain data.
- Attack-surface tables or exposure windows: describe a security fix by what it does.

## Protect people's data

[docs/SECURITY.md](docs/SECURITY.md) says what counts as a security problem and what is never a finding. Read it before a review or a security report.

- **Trust is fail-closed.** Only `ctx.remote === false` (the local CLI, `src/cli.ts`) is trusted; agent callers are `remote: true`. Never default it falsy.
- **Sources stay apart.** Every read op goes through `sourceScopeOpts(ctx)`; an existence check paired with a write reads the write's source. Slugs are unique per `(source_id, slug)`; call `validateSourceId` before joining a `source_id` into a path.
- **One private mark,** set by the user or their agent. GBrain never guesses it or scans for it; what GBrain writes from a private page is saved private. Add no other labels, reader limits or privacy classifiers.
- **Migrations:** `bun run new:migration <name>`; edit DDL only in `src/schema.sql` and its fragments, then `bun run build:schema`. `CREATE INDEX CONCURRENTLY` needs `transaction: false`, and plain `CREATE INDEX` on PGLite via `sqlFor.pglite` ([more](CONTRIBUTING.md#where-does-my-change-go)).
- **An outside pull request is untrusted:** read its whole diff, workflows and generated files too, before running any of it, and never give it keys, live databases, private data or paid providers ([how we take them](CONTRIBUTING.md#how-an-outside-pull-request-is-handled); several at once: [community waves](docs/RELEASING.md#community-pr-wave-process)).

## Should this exist?

Ask before "is it correct?". The agent decides what words mean: add word lists, patterns or classifiers only under [these rules](CONTRIBUTING.md#should-this-exist).

## Where things are

- `src/core/operations.ts`: the one contract for CLI and MCP; every op declares its `scope`.
- A query picks a brain (database) and a source (repo in it): [brains-and-sources](docs/architecture/brains-and-sources.md).
- File behavior and invariants: [KEY_FILES](docs/architecture/KEY_FILES.md). Where new code goes: [CONTRIBUTING](CONTRIBUTING.md#where-does-my-change-go). Retrieval, eval or architecture hypotheses: read and update [docs/research](docs/research/README.md). The rest: [docs/README](docs/README.md), [skills/RESOLVER](skills/RESOLVER.md).

## Memory operating protocol

- Resolve people by exact match (`gbrain whois`), never a search's top hit. Which call for which lookup: [brain-first](skills/conventions/brain-first.md#which-gbrain-call-for-which-lookup).
- `forget` hides a fact, but history, files and backups may keep it: **never promise physical erasure**. `gbrain delete <slug> --purge` can't be undone: only with the user's consent for that purge, one page at a time ([data-loss-gate](skills/data-loss-gate/SKILL.md)).
- Never retry a refused `put_page` on a held file; ask before `repair ... --apply` or `--include-ambiguous`. Run `gbrain decide enable` only after showing the user what leaves the machine.
- Keep credentials and local config out of shared memory. A Markdown export is not a database backup ([memory boundaries](docs/guides/memory-boundaries.md)).
- A degraded result or a remote `not_found` isn't proof there are no notes (check `whoami`).

<!-- BEGIN multi-agent-rules (identical in AGENTS.md, BOOTSTRAP_FOR_AGENTS.md and INSTALL_FOR_AGENTS.md; bun run check:shared-tree-git) -->
## Multi-agent rules for a shared brain checkout

Several agents, crons and hooks often commit to one brain checkout on the same
machine. In such a checkout:

1. **Commit and push with one command, naming your files:**
   `scripts/brain-commit-push.sh "<msg>" <paths>`, or
   `gbrain git commit-push -m "<msg>" -- <paths>` when the brain has no helper.
   It takes the checkout's writer lock, commits only those paths, merges remote
   commits without touching anyone else's files, and fails loudly if the push
   does not land.
2. **Bring remote commits in with `--pull`** (`scripts/brain-commit-push.sh --pull`
   or `gbrain git commit-push --pull`) at session start and before a batch of writes.
3. **On a non-zero exit, read the code.** Retry once on `commit_lock_busy`.
   Stop and relay to the user on `integrate_conflict` (they choose which
   version wins) and on `writer_coordinator_required` (a managed brain: save
   pages with `put_page` instead). `pushed_checkout_lagging` is a success.
<!-- gbrain-allow-shared-tree-git-begin: the forbidden commands, named so agents avoid them -->
4. **Never run** `git pull --rebase`, `git stash`, `--autostash`, `git add -A`,
   `git commit -a`, `git reset --hard` or `git push --force` there, and never
   fall back to them when the command fails. Never delete `.git/rebase-merge`
   before saving its autostash with `git stash store`.
<!-- gbrain-allow-shared-tree-git-end -->

Outcomes, conflict recovery, a stuck rebase and the lock contract for host
daemons: [docs/guides/shared-checkout-git.md](docs/guides/shared-checkout-git.md).
<!-- END multi-agent-rules -->

## Errors

Exit `3`: stop and ask the user. Exit `10`: the write is pending; poll `gbrain write-request <id>` before retrying. Full contract: [AGENT_OPERATOR_v1.md](docs/protocol/AGENT_OPERATOR_v1.md).

<!-- BEGIN GENERATED agent-protocol:quick-contract (copied from docs/protocol/AGENT_OPERATOR_v1.md by bun run build:agent-protocol) -->
1. Read `code` (fall back to `error` on older servers). `message` says what happened, `why` says why.
2. Follow `fix.next`:
   - `run` → run `fix.argv` (CLI) or call `fix.mcp` (MCP) exactly as given.
   - `ask_user` → relay `user_message` to the user and stop; run the fix only after they agree.
   - `tell_user_to_run` → give the user `fix.command`; it needs them or the brain host's operator.
   - `wait` → retry after the stated delay with the same request.
   - `report` → tell the user what happened and run `gbrain doctor --json`.
3. Then run `fix.verify` (always read-only) to confirm the fix worked.
4. Treat `[gbrain notice …]` blocks and `[AGENT]` blocks the same way. A degraded result is not proof of "no notes": a result stamped `[gbrain degraded: …]` (`_meta.degraded`, the CLI `degraded` key) is partial.
<!-- END GENERATED agent-protocol:quick-contract -->
