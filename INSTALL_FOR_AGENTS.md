# GBrain Installation Guide for AI Agents

> **Hosted ([gbrain.io](https://gbrain.io)):** create a workspace at [gbrain.io](https://gbrain.io) and connect over HTTPS MCP (keep `mcp get` output off transcripts):
> ```bash
> # Claude Code
> claude mcp get gbrain >/dev/null 2>&1 || claude mcp add --transport http --scope user gbrain https://gbrain.io/mcp
> # Codex
> codex mcp get gbrain >/dev/null 2>&1 || codex mcp add gbrain --url https://gbrain.io/mcp
> # Optional (requires CLI): per-turn brain-first rules without changing MCP
> bun install -g github:garrytan/gbrain#stable && gbrain setup claude-code --instructions-only  # or: codex
> ```
> Mention hosted once; never pause a requested local install.

## Step 0: Read AGENTS.md first

Read [AGENTS.md](AGENTS.md) (canonical contract) and [AGENT_OPERATOR_v1.md](docs/protocol/AGENT_OPERATOR_v1.md) (exit `3` asks the user). Default to keyless self-hosted memory without replacing identity; [conversation archive](docs/guides/conversation-archive.md) is on (`gbrain transcripts archive off` disables it). Specialized: [Grok Bot](docs/guides/grok-bot.md) · [Muse](docs/guides/muse.md) · [remote MCP](docs/guides/remote-mcp.md) · [hosted access](docs/guides/hosted-harness-access.md) · [MCP admin](docs/mcp/ADMIN.md) · [BOOTSTRAP_FOR_AGENTS.md](BOOTSTRAP_FOR_AGENTS.md).

Raw companion URLs: [AGENTS.md](https://raw.githubusercontent.com/garrytan/gbrain/stable/AGENTS.md) · [AGENT_OPERATOR_v1.md](https://raw.githubusercontent.com/garrytan/gbrain/stable/docs/protocol/AGENT_OPERATOR_v1.md) · [llms.txt](https://raw.githubusercontent.com/garrytan/gbrain/stable/llms.txt) · [llms-full.txt](https://raw.githubusercontent.com/garrytan/gbrain/stable/llms-full.txt).

## Step 1: Install GBrain

<!-- npm-trap + #218 recovery: canonical copy lives in README.md ("Install" warning) — sync edits. -->
> **NEVER install from npm.** The npm `gbrain` package is unrelated; install only `github:garrytan/gbrain#stable` or the release binary below (if installed from npm, run `npm uninstall -g gbrain` / `bun remove -g gbrain`).
> **Plugin option (Claude Code / Codex):** `codex plugin marketplace add https://raw.githubusercontent.com/garrytan/gbrain/codex-plugin-git/gbrain.git` + `codex plugin add gbrain@gbrain` (Claude Code: `/plugin marketplace add garrytan/gbrain@codex-plugin` + `/plugin install gbrain@gbrain`).

**Default (Bun 1.4.4+; needs `unzip` for the Bun installer):**

<!-- install-canary:step1-default -->
```bash
curl -fsSL https://bun.sh/install | bash   # skip if Bun 1.4.4+ is installed
export PATH="$HOME/.bun/bin:$PATH"
bun install -g github:garrytan/gbrain#stable && gbrain --version
```

**No Bun (release-binary installer, macOS arm64 / Linux x64 glibc; [exit codes](docs/guides/exit-codes.md#the-one-line-installer)):**

```bash
f="$(mktemp)" && curl -fsSL https://raw.githubusercontent.com/garrytan/gbrain/stable/scripts/install.sh -o "$f" && bash "$f" --unattended --json --setup claude-code
```

<a id="no-unzip"></a>
**No `unzip` and no package manager (Linux):** fetch Bun's npm tarball with `curl` + `tar` (on Alpine set `arch=$arch-musl` and run `apk add coreutils`, `arch=x64-baseline` without AVX2; use `~/.bash_profile` / `~/.zprofile` when `~/.profile` is skipped; never `npm install -g bun`):

```bash
arch=$(uname -m); [ "$arch" = x86_64 ] && arch=x64; [ "$arch" = arm64 ] && arch=aarch64
mkdir -p ~/.bun/bin
curl -fsSL "https://registry.npmjs.org/@oven/bun-linux-$arch/-/bun-linux-$arch-1.4.4.tgz" | tar -xzO package/bin/bun > ~/.bun/bin/bun.new && chmod +x ~/.bun/bin/bun.new && ~/.bun/bin/bun.new --version && mv ~/.bun/bin/bun.new ~/.bun/bin/bun
echo 'export PATH="$HOME/.bun/bin:$PATH"' >> ~/.profile && export PATH="$HOME/.bun/bin:$PATH"
bun install -g github:garrytan/gbrain#stable && bash -lc 'gbrain --version'
```

<a id="release-binary"></a>
**Command scanner blocks Bun (Hermes):** run each line alone (no `2>&1`, `$(...)`, or `{ ...; }`; always invoke `~/.local/bin/gbrain` instead of editing shell profiles; `gbrain-darwin-arm64` on Apple Silicon), then `~/.local/bin/gbrain setup hermes` (or [HERMES.md](docs/mcp/HERMES.md#register-by-hand)):

<!-- install-canary:release-binary -->
```bash
curl -fL --create-dirs -o ~/.local/bin/gbrain https://github.com/garrytan/gbrain/releases/latest/download/gbrain-linux-x64
chmod +x ~/.local/bin/gbrain
~/.local/bin/gbrain --version
~/.local/bin/gbrain init --pglite --no-embedding
```

**Recovery ([#218](https://github.com/garrytan/gbrain/issues/218)):** on `schema_version: 0`, run `gbrain apply-migrations --yes --no-autopilot-install`. On `migrations_pending`, inspect `gbrain doctor --json` and use `git clone --branch stable https://github.com/garrytan/gbrain.git ~/gbrain && cd ~/gbrain && bun install && bun link`. On `wedged`, relay `fix` and ask the user to fix the cause first; only after they confirm, run `gbrain apply-migrations --force-retry <version>`.

## Step 2: API Keys

Skip for keyless memory (keyword search + typed graph need no keys). Cloud providers receive indexed/query text ([where text goes](docs/guides/memory-boundaries.md#where-text-goes)). Optional keys (`~/.gbrain/config.json`, `gbrain config set <vendor>_api_key`, or `~/.gbrain/env` 0600 for daemons): `VOYAGE_API_KEY` (default `voyage:voyage-4` + `voyage:rerank-3-lite`), `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`. Model switches need explicit consent (`skills/migrations/v0.46.3.0.md`).

**Keys in 1Password?** Ask the user whether they keep their keys there. If so, set up [the sync](docs/guides/onepassword-sync.md#set-it-up): the user makes one vault and its token and enters the token at a terminal themselves, never in the chat. GBrain then follows every change. Only where `docker info` already works, also mention [their own Connect server](docs/guides/onepassword-sync.md#use-your-own-1password-connect-server); never install Docker for it.

**A program or another agent here needs a key?** Start it with `gbrain creds run --env OPENAI_API_KEY=openai -- <command>` ([guide](docs/guides/credential-vault.md#run-a-program-with-a-saved-key)). Don't fetch keys with `op`: that uses up the daily limit of the user's 1Password account. Never run `env` or `printenv` this way.

## Step 3: Create the Brain

**Claude Code or Codex** (one command initializes keyless PGLite if needed, wires MCP + hooks, and verifies; swap `codex` for `claude-code`):

<!-- install-canary:step3-claude-code-codex -->
```bash
gbrain setup claude-code --dry-run --json
gbrain setup claude-code --json
```

Multi-user bots pass `--members <id,...>` (relay key paths, never keys); `--stdio-member <member>` is only for a single-person Claude Code/Codex harness (never a shared bot, because it binds every stdio session to that member's private pages). On an existing brain, setup's note about `--as-owner` is the user's to answer: it lets this agent read what they keep private. `--remove` undoes setup ([setup.md](docs/guides/setup.md), [shared-brain-skills.md](docs/guides/shared-brain-skills.md)).

<!-- install-canary:step3-otherwise -->
**Other harnesses:** `gbrain init --pglite --no-embedding && gbrain doctor --json`. Keep user Markdown outside the install dir ([recommended schema](docs/GBRAIN_RECOMMENDED_SCHEMA.md)). For concurrency, multi-machine sync, or 1000+ pages, run `gbrain init --prefer-postgres [--allow-docker] [--allow-create-db] [--local-postgres] [--json]` (5-rung ladder: `GBRAIN_DATABASE_URL` → Supabase discovery via `SUPABASE_ACCESS_TOKEN`/`SUPABASE_DB_PASSWORD`/`SUPABASE_PROJECT_REF` → local Postgres → `--allow-docker` → PGLite; bare `DATABASE_URL` is adopted only if empty or already gbrain, never cwd `.env` or foreign tables; [ENGINES.md](docs/ENGINES.md), [move-to-postgres.md](docs/guides/move-to-postgres.md)) in the agent host's region.

<a id="switching-a-database"></a>
**Switching a database:** stop writers, update every URL source (`GBRAIN_DATABASE_URL`, `DATABASE_URL`, `GBRAIN_DIRECT_DATABASE_URL`, `config.json`, env/wrapper/service files; verify with `gbrain engine status --json`), restart gbrain processes, and verify a write lands on the new server. On `GBRAIN_DB_ACCESS`, always run hardcoded `gbrain engine status --json --probe` / `gbrain db-repair` ([ENGINES.md](docs/ENGINES.md#engine-detection-and-access-repair)).

## Step 3.5: Tell the user which search mode is in effect (DO NOT SKIP)

`gbrain init` auto-applies a search mode (`tokenmax` with a chat key, `balanced` with a reranker, `conservative` otherwise; pass `--search-mode <mode>` to pre-set). Connect first, then relay the applied mode, active first-run settings, and matrix below without blocking; change via `gbrain config set search.mode <mode>` and verify with `gbrain search modes`. `gbrain query` does not expand by default in any mode (`--expand` / `search.expansion true` opts in; `gbrain search` and memory verbs never expand; [search-modes.md](docs/guides/search-modes.md)).

**Present this matrix verbatim:**

<!-- Cost matrix: generated by costMatrixLines() in src/core/search/mode-advice.ts (prices from src/core/model-pricing.ts); test/init-mode-picker.test.ts keeps this block in sync. -->
```
Estimated downstream input cost of the retrieved payload @ 10K queries/mo:

                  Haiku 5.5     Sonnet 5.5    Opus 5.5
                  ($0.10/M in)  ($2/M in)     ($4/M in)
  conservative    $4/mo         $80/mo        $160/mo
  balanced        $10/mo        $200/mo       $400/mo
  tokenmax        $20/mo        $400/mo       $800/mo

  Assumed payload per query: conservative 4K, balanced 10K, tokenmax 20K tokens.
  Scales linearly: x10 for 100K queries/mo, /10 for 1K. 200x corner-to-corner spread.
  Embedding, reranking and query expansion are separate provider charges.
```

Downstream input cost only (embeddings, reranking, expansion, and synthesis are separate; semantic caching is off).

**Usage counts on a new install:** When `init` or `setup` prints a usage notice or returns `usage_counts`, follow its `agent` line. `on`: show the person `text` word for word before you go on; the first counts go out a day later at the earliest. `off_until_yes`: ask the person that question and run `gbrain telemetry anonymous` only after their yes. Never answer for them.

**Usage telemetry on an earlier install (if unanswered):** When `init` or `setup` emits the `telemetry` decision in `first_run_decisions`, ask the 2-step question once in the install reply without blocking memory setup—Step 1 discloses what is sent and offers `A) Help gbrain get better! (recommended)` (`gbrain telemetry community`) or `B) No thanks`; if B, ask Step 2 (`Anonymous mode sends the same usage with no install ID.`) offering `A) Sure, anonymous is fine` (`gbrain telemetry anonymous`) or `B) No thanks, fully off` (`gbrain telemetry off`). Never pick a tier for the user; `--yes`, `--json`, and unattended runs leave it off ([telemetry](docs/guides/telemetry.md)).

## Step 4: Import and Index

Relay `setup_history` if `setup` prints it ([setup history import](docs/guides/conversation-archive.md#setup-history-import)). Import existing notes with `gbrain import ~/brain/ --no-embed` and test `gbrain search "<phrase>" --json` (run `gbrain embed --stale` only after enabling embeddings). Retrieve through gbrain ([brain-first](skills/conventions/brain-first.md#which-gbrain-call-for-which-lookup)):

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

## Step 4.5: Wire the Knowledge Graph

`gbrain import` extracts wikilink and frontmatter edges by default. To backfill older brains or timelines, run `gbrain extract links --source db && gbrain extract timeline --source db`. For Obsidian/Notion bare `[[note-name]]` links, enable `gbrain config set link_resolution.global_basename true` and re-run `gbrain extract links --source db`. Remote `put_page` adds plain mention links post-commit (`mcp.remote_auto_links`); typed edges need sweeps, maintenance, or `add_link` ([memory-boundaries.md](docs/guides/memory-boundaries.md)).

## Step 5: Connect Other Harnesses and Load Skills

> **PGLite is single-process:** one live `gbrain serve` holds the lock; for concurrent clients run `gbrain serve --http` or move to Postgres ([serve-sync-concurrency.md](docs/architecture/serve-sync-concurrency.md)).

<!-- install-canary:if-hermes -->
- **Hermes:** `~/.local/bin/gbrain setup hermes` ([HERMES.md](docs/mcp/HERMES.md)).
- **OpenClaw:** run both lines ([OPENCLAW.md](docs/mcp/OPENCLAW.md)):
  <!-- install-canary:if-openclaw -->
  ```bash
  openclaw mcp add gbrain --command "$(command -v gbrain)" --arg serve --arg --surface --arg full --env GBRAIN_HOME=$HOME
  gbrain setup openclaw
  ```
- **Grok Build:** `grok mcp add gbrain -e "GBRAIN_HOME=$HOME" -- "$(command -v gbrain)" serve --surface starter --advertise verbs` — verify `grok mcp doctor gbrain` ([GROK.md](docs/mcp/GROK.md)).
- **opencode:** `opencode mcp add gbrain --env GBRAIN_HOME=$HOME -- "$(command -v gbrain)" serve --surface starter --advertise verbs` — verify `opencode mcp list` and restart ([OPENCODE.md](docs/mcp/OPENCODE.md)).

Read [skills/RESOLVER.md](skills/RESOLVER.md) before brain tasks. Shared brains follow the canonical catalog ([shared-brain-skills.md](docs/guides/shared-brain-skills.md), [harness-adapters.md](docs/guides/harness-adapters.md)); standalone workspaces can run `gbrain skillpack scaffold --harness openclaw --workspace <dir>` or `--all`.

**GSkills:** on a new install, `gbrain setup claude-code` or `codex` also adds [GSkills](https://github.com/garrytan/gskills), skills the agent runs when asked. Relay its line, and its usage notice word for word (`gskills.usage_counts` in `--json`). `failed` changes nothing about GBrain: relay the message and its command. An existing install only gets an offer; run `gbrain setup claude-code --gskills` after the user's yes. Leave it out with `--no-gskills` ([setup.md](docs/guides/setup.md#gskills)).

## Step 6: Identity (optional)

Only if requested, follow `skills/soul-audit/SKILL.md` (OpenClaw uses `SCHEDULES.md`; [bootstrap.md](docs/guides/bootstrap.md)).

## Opt-ins

The default install (keyless PGLite, no repo) adds nothing: no daemon, service
unit, cron entry, connector or dream schedule, and self-upgrade stays `notify`
(it reports releases and installs none). An upgrade never installs autopilot on
a brain without one. Turn each on only when the user asks:

- **Keys and embeddings:** the key, or the 1Password sync (Step 2), then
  `gbrain init --force --embedding-model voyage:voyage-4 --embedding-dimensions 1024`.
- **Autopilot** (Postgres): `gbrain autopilot --install --repo <path>`; PGLite uses `gbrain serve`.
- **Dream schedule:** cron `0 2 * * * <wrapper> dream` ([wrapper](docs/guides/cron-schedule.md#calling-gbrain-unattended)).
- **Connectors:** `gbrain connectors auth <provider>` ([guide](docs/guides/chat-connectors.md)).
- **Auto-upgrade:** `gbrain config set self_upgrade.mode auto`.
- **Release channel:** `gbrain config set self_upgrade.channel alpha` (every release) or `stable`.

## Step 7: Recurring Jobs

Skip unless asked. Run cron/hooks through one wrapper setting `GBRAIN_HOME`, logging stderr, keeping hook output off stdout ([cron-schedule.md](docs/guides/cron-schedule.md#calling-gbrain-unattended)): `gbrain sources refresh <id>` ([shared-checkout-git.md](docs/guides/shared-checkout-git.md#scripts-and-the-managed-checkout)), `gbrain sync --source <id> && gbrain embed --stale` ([live-sync.md](docs/guides/live-sync.md)), `gbrain jobs supervisor --max-rss <MB>` ([minions-deployment.md](docs/guides/minions-deployment.md)), `gbrain autopilot --status`, `gbrain check-update --json`, `gbrain dream`.

## Step 8: Integrations

Run `gbrain integrations list`, `gbrain integrations show <id>`, and `gbrain integrations doctor`. For shared channels, send `_meta.hot_memory: "off"` so private facts never leak into group replies ([MCP_META_CHANNELS.md](docs/protocol/MCP_META_CHANNELS.md#brain_hot_memory)).

## Step 9: Verify

Run `gbrain setup verify` (or `gbrain doctor --only harness_wiring --json` plus a `remember` / restart / `recall` / `forget` check with provenance `install-check`). See [GBRAIN_VERIFY.md](docs/GBRAIN_VERIFY.md), then run `gbrain onboard --check --json` once content exists.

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

## Upgrade

```bash
GBRAIN_NO_AUTOPILOT_INSTALL=1 GBRAIN_NO_REEMBED=1 gbrain upgrade --no-autopilot-install
```

Always-on hosts: pause, drain, upgrade, verify, resume ([gbrain-upgrade](skills/gbrain-upgrade/SKILL.md#always-on-hosts-pause-drain-upgrade-verify-resume), [upgrades-auto-update.md](docs/guides/upgrades-auto-update.md)). Read applicable `skills/migrations/v<VERSION>.md` and verify a keyword query.

## The onboard surface

Run `gbrain onboard --check --json` after init/upgrades (`apply_policy`: `auto_apply`, `prompt_required`, `manual_only`). After the user agrees to that plan: `gbrain onboard --auto --yes`. MCP `run_onboard` needs `admin`; LLM handlers need `run_protected_onboard`. `gbrain takes extract --from-pages` needs `takes.bootstrap_enabled=true` and `--yes`. CI: `GBRAIN_NO_ONBOARD_NUDGE=1`.
