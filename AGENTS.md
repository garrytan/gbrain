# Agents working on GBrain

Canonical agent contract for GBrain. Every harness (Codex, Cursor, OpenClaw, Hermes, Aider, Continue, or an LLM fetching by URL) starts here; Claude Code loads [CLAUDE.md](CLAUDE.md) automatically, which adds contributor invariants and ship rules.

> **Hosted ([gbrain.io](https://gbrain.io)):** create a workspace at [gbrain.io](https://gbrain.io) and connect over HTTPS MCP (keep `mcp get` output off transcripts so tokens never leak): `claude mcp get gbrain >/dev/null 2>&1 || claude mcp add --transport http --scope user gbrain https://gbrain.io/mcp` (Codex: `codex mcp get gbrain >/dev/null 2>&1 || codex mcp add gbrain --url https://gbrain.io/mcp`). Optional CLI for per-turn rules: `bun install -g github:garrytan/gbrain#stable && gbrain setup claude-code --instructions-only` (or `codex`). Mention hosted once; never pause a requested local install.
>
> **Self-hosted default:** add keyless memory to the user's existing agent without replacing its identity or config. Automatic capture and paid enrichment are opt-in; [conversation archive](docs/guides/conversation-archive.md) is on by default on a personal brain (`gbrain transcripts archive off` disables it).
>
> **Other paths:** [Grok Bot](docs/guides/grok-bot.md), [Muse](docs/guides/muse.md), or isolated [in-agent setup](docs/guides/in-agent-setup.md) (use the recorded absolute launcher; never claim native activation without evidence); existing hosted brain via [hosted harness access](docs/guides/hosted-harness-access.md) and [MCP admin](docs/mcp/ADMIN.md); brand-new personal agent with identity and private repo (only if explicitly requested) via [BOOTSTRAP_FOR_AGENTS.md](BOOTSTRAP_FOR_AGENTS.md).

## Install

<!-- npm-trap + #218 recovery: canonical copy lives in README.md ("Install" warning) — sync edits. -->
1. Install with Bun 1.4.4+ (**never** from npm — the npm `gbrain` package is unrelated):
   ```bash
   bun install -g github:garrytan/gbrain#stable
   gbrain setup claude-code   # or: gbrain setup codex (keyless PGLite + MCP + hooks, verified)
   ```
   Other harnesses: `gbrain init --pglite --no-embedding` (Postgres + pgvector suggested at 1000+ files or multi-machine sync).
2. Fallbacks & recovery: [no-unzip](INSTALL_FOR_AGENTS.md#no-unzip), [release binary (Hermes)](INSTALL_FOR_AGENTS.md#release-binary), [Step 1 recovery](INSTALL_FOR_AGENTS.md#step-1-install-gbrain).
3. **Connect first, then report settings:** connect memory before asking questions, then relay the search-mode matrix and active settings in the install reply ([Step 3.5](INSTALL_FOR_AGENTS.md#step-35-tell-the-user-which-search-mode-is-in-effect-do-not-skip)); nothing paid runs without a user-supplied key. Full steps live in [INSTALL_FOR_AGENTS.md](INSTALL_FOR_AGENTS.md).

## Memory operating protocol

**Which gbrain call for which lookup.** Details: [brain-first](skills/conventions/brain-first.md#which-gbrain-call-for-which-lookup).

<!-- BEGIN GENERATED lookup-table (copied from skills/conventions/brain-first.md by bun run regen:all) -->
Ask gbrain before you `grep`, `cat`, `ls` or run SQL on the brain checkout: it
reads the index across every source, ranks, filters and names the slug to read
next. With the gbrain MCP server connected, call the tool of the same name
instead of the CLI (one connection, no per-call startup).

| Lookup | CLI | MCP tool |
|---|---|---|
| Find a page by name or path | `gbrain find <name\|prefix\|glob> [--type T] [--source S]` | `find_pages` |
| Count pages by kind or source | `gbrain stats --by source,type [--since 30d] [--collapse-aliases]` | `get_stats` (needs an admin-scope token) |
| Answer a question, search a topic | `gbrain query "<question>" [--types '["meeting"]'] [--since 30d]` | `query` |
| Pages with these words | `gbrain search "<words>" [--match keyword] [--source S]` | `search` |
| Read a known page | `gbrain get <slug>` | `get_page` |
| Read only the part a search hit points at | `gbrain get '<slug>#line=42'` (or `#line=42-80`), `--around-chunk-id <chunk_id>` or `--lines '{"from":1,"count":200}'` | `get_page` |
| What the brain knows about a person or company | `gbrain entity <slug>`, then `gbrain recall "<topic>" --json` | `entity`, `recall` |
| Where notes disagree about an entity, or its dated history | `gbrain conflicts <slug>`, `gbrain entity-timeline <slug>` | `find_conflicts`, `entity_timeline` |
| Links, dated events, every page of a type | `gbrain backlinks <slug>`, `gbrain timeline <slug>`, `gbrain list --type T` | `get_backlinks`, `get_timeline`, `list_pages` |
| Save a fact the user stated | `gbrain remember "<fact>" --entity <slug> --content-origin user_said --provenance "<where>"` | `remember` |
| Why a page didn't rank | `gbrain query "<q>" --explain-target <slug>` | `query` |
| Which installed skill fits a request | `gbrain skills resolve --text "<request>" --json` (after `gbrain skills index build`) | none (CLI only) |
| Find something archived to B2, Supabase or S3 | `gbrain storage-find "<phrase>"` | `storage_find` |
| List or cite an attached external reference library | `gbrain library list`, `gbrain library cite <cit:v1>` | `library_list`, `library_cite` |
| Every name the brain knows a person by (local privacy check) | `gbrain known-names --json [--source S]` | `known_names` |

Parse `--json` output instead of matching the text; notices go to stderr. Never
send stderr to `/dev/null`: a refusal there (`no_brain`, `GBRAIN_DB_ACCESS`)
then reads as "no results"; check the exit code too. Take
`chunk_id` from a fresh `search --json` hit (an old one fails `revision_changed`),
and read a degraded notice before concluding the brain has nothing.
<!-- END GENERATED lookup-table -->

- Recall saved context before answering; verify writes with live GBrain reads (distinguish a local CLI check from a new harness session).
- Resolve people only by exact match (`gbrain whois <email or name>`), never a search's top hit ([identity rule](skills/conventions/brain-first.md#identity-exact-match)).
- Save explicit remember requests with provenance; confirm corrections against stored records. Automatic capture is opt-in; conversation archive is on by default (`gbrain transcripts archive off` disables it).
- Withdrawal (`forget`) removes a fact from active memory while history, source files, and backups may remain — **never promise physical erasure**. `gbrain delete <slug> --purge` skips the 72-hour soft delete, cascades immediately to chunks, versions, links, and facts with no prompt, and `gbrain restore` cannot undo it: purge only on explicit per-purge user consent ("scrub the repo" is not one), one page at a time ([data-loss-gate](skills/data-loss-gate/SKILL.md)).
- **Consent & restricted reads:** on held files, never retry a refused `put_page` and ask before any `repair ... --apply` or `--include-ambiguous`; enable `gbrain decide enable` only after showing the user what leaves the machine; on a remote `not_found`, check `whoami` before telling the user there are no notes.
- Usage telemetry stays off until the person answers; when `first_run_decisions` includes `telemetry`, ask the 2-step question once in the install reply (Step 1 recommends `community` via `gbrain telemetry community`; if "No thanks", ask Step 2 for `anonymous` vs `off`) and run `gbrain telemetry community|anonymous|off` only with their answer, never on your own including `--yes` ([telemetry](docs/guides/telemetry.md)).
- Store durable preferences and facts in shared memory; keep transient state, credentials, local config, and harness activation out. Remote `put_page` adds plain mention links post-commit (`mcp.remote_auto_links`); typed edges rely on stdio sweeps, maintenance, or `add_link`. Configured providers can receive text; Markdown export is not a full DB backup ([memory boundaries](docs/guides/memory-boundaries.md)).

## Private or not

<!-- BEGIN GENERATED private-mark (copied from src/core/private-mark.ts by bun run regen:all) -->
GBrain has one privacy mark: private. Only the owner can get a private page through GBrain. Anyone the owner has added to this brain can read the rest. Some imports arrive marked, like iMessage and private Slack channels. Everything else you decide, from what the user told you. GBrain never guesses.

- Mark a page private only when the user would not want anyone else to read it, such as net worth, passwords, or the details of a serious medical, legal or family matter. Leave everything else open. Work, plans, people and opinions are ordinary notes, and so is everyday life: a cold, a sprained ankle, a school evening.
- To mark: `visibility: private` in the page's frontmatter, or `visibility: "private"` on `remember`. `visibility: world` removes the mark; do that only when the user asks.
- When one detail in an ordinary note is private, save that detail on its own private page and keep the note open.
- GBrain tells you when something you read is private. If you write something new that repeats private details, mark that private too. If it leaves them out, leave it open.
- On a brain shared with others, mark a page private only for the brain's owner. If someone else wants to keep something to themselves, tell them this brain can't do that yet, and don't save it here.
- When someone other than the user asks, judge what to share from who they are to the owner.
<!-- END GENERATED private-mark -->

What the mark does, what it doesn't, and why: [docs/guides/privacy.md](docs/guides/privacy.md).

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

## Agent operator protocol

Every GBrain error, refusal, degraded result, and recommendation follows one machine contract:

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

Exit `3` means stop and ask the user. Exit `10` means a write was accepted and is still pending — poll `gbrain write-request <id>` before retrying or reporting. Full contract: [AGENT_OPERATOR_v1.md](docs/protocol/AGENT_OPERATOR_v1.md).

## Trust boundary

GBrain distinguishes trusted local CLI callers (`OperationContext.remote = false`, set in `src/cli.ts`) from untrusted agent-facing callers (`remote = true`, set in `src/mcp/server.ts`). Security-sensitive operations tighten filesystem confinement when `remote !== false` (fail-closed when unset). See `src/core/operations.ts`.

## Read this order

1. [AGENTS.md](AGENTS.md) — canonical agent contract.
2. [CLAUDE.md](CLAUDE.md) — Claude Code & contributor delta: invariants, reference map, inline ship rules (loads [KEY_FILES.md](docs/architecture/KEY_FILES.md), [TESTING.md](docs/TESTING.md), and [thin-client.md](docs/architecture/thin-client.md) on demand).
3. [INSTALL_FOR_AGENTS.md](INSTALL_FOR_AGENTS.md) — agent install, search-mode matrix, opt-ins, verification, upgrades.
4. [brains-and-sources.md](docs/architecture/brains-and-sources.md) & [brain-routing.md](skills/conventions/brain-routing.md) — brain (DB) vs source (repo) routing.
5. [skills/RESOLVER.md](skills/RESOLVER.md) — skill dispatcher; [docs/README.md](docs/README.md) & [llms.txt](llms.txt) / [llms-full.txt](llms-full.txt) — full docs map.

## On-demand task index

| Task | Load on demand |
|---|---|
| Engines, live sync, remote MCP, deploy | [ENGINES.md](docs/ENGINES.md), [live-sync.md](docs/guides/live-sync.md), [remote-mcp.md](docs/guides/remote-mcp.md), [DEPLOY.md](docs/mcp/DEPLOY.md) |
| Cron, hooks, unattended wrappers | [cron-schedule.md](docs/guides/cron-schedule.md#calling-gbrain-unattended), [shared-checkout-git.md](docs/guides/shared-checkout-git.md#scripts-and-the-managed-checkout) |
| Per-member access & purging | [company-brain.md](docs/tutorials/company-brain.md#two-scoping-models-pick-the-one-that-matches-your-shape), [data-loss-gate](skills/data-loss-gate/SKILL.md) |
| Chat history & live connectors | [chat-connectors.md](docs/guides/chat-connectors.md) |
| Reference libraries (external read-only archives) | [libraries.md](docs/guides/libraries.md), [archive-to-library](skills/archive-to-library/SKILL.md) |
| Debugging, `GBRAIN_DB_ACCESS`, verify | [troubleshooting.md](docs/guides/troubleshooting.md#symptom-table), [ENGINES.md](docs/ENGINES.md#engine-detection-and-access-repair), [GBRAIN_VERIFY.md](docs/GBRAIN_VERIFY.md) |
| Held files, catch-up, write failures | [repair.md](docs/guides/repair.md#held-files), [sync-unblock-runbook.md](docs/guides/sync-unblock-runbook.md), [troubleshooting.md](docs/guides/troubleshooting.md#terminal-write-failures) |
| Health score remediation plans | [repair.md](docs/guides/repair.md), [topologies.md](docs/architecture/topologies.md) |
| Upgrades & migrations | [INSTALL_FOR_AGENTS.md#upgrade](INSTALL_FOR_AGENTS.md#upgrade), [UPGRADING_DOWNSTREAM_AGENTS.md](docs/UPGRADING_DOWNSTREAM_AGENTS.md), [skills/migrations/](skills/migrations/) |
| Research beliefs, negative findings & hypotheses | [docs/research/README.md](docs/research/README.md) — read relevant entries before retrieval, eval, or architecture hypothesis work; record material discoveries, null results, and reversals alongside the related PR (never required for routine work) |
| Evals, trajectories, scorecards | [eval-bench.md](docs/eval-bench.md), `gbrain eval trajectory <slug>`, `gbrain founder scorecard <slug>` |
| Google open loops & System One | [google-connect.md](docs/guides/google-connect.md), [open-loops.md](docs/guides/open-loops.md), [google-loops](skills/google-loops/SKILL.md), [system-one.md](docs/guides/system-one.md) |
| Reporting and fixing bugs with an agent | [reporting-bugs-with-an-agent.md](docs/guides/reporting-bugs-with-an-agent.md) |
| Contributing, CI, shipping | [CONTRIBUTING.md](CONTRIBUTING.md#where-does-my-change-go), [TESTING.md](docs/TESTING.md), [ci-event-parity.md](docs/ci-event-parity.md#ship-lanes), [RELEASING.md](docs/RELEASING.md#releases-per-batch), [CLAUDE.md](CLAUDE.md) |

**Privacy:** never commit real people, companies, funds, or private agent names; use generic placeholders (`alice-example`, `acme-example`, `fund-a`; see [CLAUDE.md](CLAUDE.md)).
**Forks:** `LLMS_REPO_BASE=https://raw.githubusercontent.com/<org>/<fork>/main bun run build:llms`.
