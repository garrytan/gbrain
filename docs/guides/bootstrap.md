# GBrain Bootstrap — your harness as your agent

`gbrain bootstrap` turns a Claude Code, Codex, or opencode session into a
persistent personal agent: identity files rendered from your own answers, a local PGLite brain,
per-turn context, session-triggered schedules, and a private GitHub repo as the
agent's durable, portable body. This guide is the full contract — what gets
installed, what runs when, what it can and cannot do, and how to undo all of it.

Use that identity-building path only when creating a new personal agent is
explicitly requested. Adding memory or shared skills to an existing agent does
not require an interview, a new identity, or a private repository. Use
[hosted access](hosted-harness-access.md) or
[in-agent setup](in-agent-setup.md), preserving unrelated instructions.

Normative design docs: [AGENT_BOOTSTRAP_DESIGN.md](../../internal/docs/designs/AGENT_BOOTSTRAP_DESIGN.md)
(scope) and [AGENT_BOOTSTRAP_PLAN.md](../../internal/docs/designs/AGENT_BOOTSTRAP_PLAN.md)
(implementation). The paste block lives in the README; the runbook your agent
follows is `BOOTSTRAP_FOR_AGENTS.md` at the repo root, fetched at the
`stable` ref.

## What gets installed, exactly

| Piece | Where | Runs when |
|---|---|---|
| Identity files (SOUL/USER/MEMORY/AGENTS/CLAUDE/HEARTBEAT/ACCESS_POLICY/GITHUB) | your workspace folder | loaded at session start |
| `agent.json` manifest + `brain/`, `memory/`, `skills/`, `state/` | workspace | — |
| Local brain (PGLite) | `~/.gbrain/` (never in the repo) | while a session's MCP serve is open |
| MCP registration (`gbrain serve`) | Claude Code: project scope by default; Codex: user-global (no scope flag); opencode: user-global by default (project scope is an explicit opt-in — see the degradation matrix) | spawned by your harness per session |
| Hooks (Claude Code, ON by default) | local installs: `.claude/settings.local.json` (gitignored); cloud sandboxes: the COMMITTED `.claude/settings.json` (PATH-resolved, fail-open commands) | each prompt; fail-open; `--no-hooks` opts out at install, `GBRAIN_HOOKS=0` disables at runtime |
| Codex SessionEnd hook (session capture only) | user-global `hooks.json` + a config.toml trust entry under CODEX_HOME (both managed by bootstrap — codex hooks are silently inert without the trust entry) | at codex session end, machine-wide; `--no-hooks` opts out, `GBRAIN_HOOKS=0` disables |
| Memorable relay (OFF by default, disclosure-gated) | receipt + relay spawn from the session-end hooks / OpenClaw compaction; the third-party `memorable` CLI sends the redacted trace off-machine — see `docs/memorable-agents.md` | only after `gbrain config set integrations.memorable.enabled true` is accepted by a human; `GBRAIN_MEMORABLE=0` kills it |
| Per-turn persistence | Stop hook → debounced, detached scan-gated push (per workspace; 5 min default, every turn in cloud sandboxes) | after each assistant turn; `GBRAIN_STOP_PUSH=0` disables; `GBRAIN_STOP_PUSH_DEBOUNCE_MIN` / config `hooks.stop_push_debounce_min` tune it (Stop path only — the two rows below have neither) |
| Session persistence | SessionEnd hook → detached scan-gated commit+push; no per-path switch or debounce — spawns on every SessionEnd (the child commits only when the tree is dirty and otherwise just pushes); `GBRAIN_HOOKS=0` is the only off-switch | at session end (note: the harness never fires SessionEnd on `/exit` — the per-turn push is what covers that); heartbeat `session-end` entries carry `reason: push_spawned`, so an auto-commit can be attributed to this path |
| Crash recovery | SessionStart hook → detached scan-gated push when the workspace has uncommitted changes or commits ahead of origin (bootstrap workspaces only, after the repo phase completes); no switch or debounce beyond `GBRAIN_HOOKS=0` | at session start; heartbeat `session-start` entries carry `reason: push_spawned` |
| Compaction checkpoints | PreCompact hook → secret-scanned boundary segment banked to the corpus dir; a live serve harvests it into facts + `brain://` links (see `docs/guides/checkpoint-compaction.md`) | at each Claude Code compaction; links render as `## Compaction checkpoints` on the post-compaction session start |
| Ambient-writeback instruction blocks (OFF by default — only when `memory.auto_writeback` is enabled, and installed by HARNESS mode, not the workspace install) | managed `<!-- gbrain:ambient-writeback -->` blocks in user-scope `CLAUDE.md` (Claude Code) + `$CODEX_HOME/AGENTS.md` (Codex); the Stop-hook backstop banks gated user turns for serve-side extraction (see `docs/guides/ambient-writeback.md`) | while enabled; re-run `bootstrap harness` after config changes; off-mode re-runs remove the blocks |
| Push-failure visibility | next turn's context + a user-visible notice; re-announces every 30 min while failing | whenever a background push fails |
| Optional background job (consent-gated) | git post-commit auto-push + launchd/cron 30-min pull (pull job skipped honestly on hosts without a scheduler) | while logged in |
| Private GitHub repo | your account, created by `bootstrap repo` (or an empty repo you made yourself, adopted) | you get one warning if it is public |
| Machine receipt | `~/.gbrain/bootstrap/receipt.json` | uninstall is keyed to it |

**What session start shows:** the SessionStart hook prints your
allowlisted MEMORY.md sections, push status and hook health, plus a warm
context pack. It never shows another session's activity, and no setting
turns that on. Session buffers that releases before v0.60.28.0 left in
`~/.gbrain/transcripts/live/` are deleted by the stop hook once they are 7
days old; you can also delete them by hand. If you set `GBRAIN_HOOKS=0` to
hide the `Last session activity` line those releases printed, remove it from
the environment the harness starts from (shell profile or service) after
upgrading the `gbrain` the harness runs, then restart the harness:
`GBRAIN_HOOKS=0` also turns off capture, session persistence and crash
recovery.

**What does NOT run:** anything while the harness is closed. Session-triggered
schedules fire at turn/session boundaries only. True 24/7 operation is what a
hosted brain provides — this is the honest desktop contract.

## Cloud sandboxes (claude.ai/code and similar)

Cloud sessions run in a reclaimed-after-inactivity VM behind a
credential-injecting egress proxy. `gbrain bootstrap status --json` reports
`execution_environment: "cloud-sandbox"` there, and the install adapts:

- **Hooks live in the committed `.claude/settings.json`** with PATH-resolved,
  fail-open commands (no machine paths). The gitignored local settings file
  never survives into the next session's fresh clone, and hook config is
  snapshotted at session start — so hooks written mid-session go live on the
  NEXT session. Commit and push the file.
- **The per-turn push runs every turn** (debounce 0) — a reclaimed VM's tail
  loss is permanent, so each turn banks to the private repo. It needs the
  install receipt, which is gone with the previous machine: run `gbrain bootstrap
  attach` once in every new session.
- **A session that does not push says so**, at session start and with the next
  prompt, with the command to run. One exception: where gbrain manages the pages
  in the workspace, the hooks start no push and say nothing, so push `MEMORY.md`
  and daily notes yourself.
- **The check whether the repo is public falls back to pure git protocol** when
  the proxy blocks the GitHub API (GraphQL is always pinned there; REST reaches
  only session-attached repos).
- **Repo creation is refused in cloud** with the flow that works: create the
  private repo from a normal machine or github.com, open the cloud session ON
  that repo, run `gbrain bootstrap attach`.
- **The gbrain binary installs via the environment setup script** — print it
  with `gbrain bootstrap cloud-setup-script` and paste it into the environment
  config (npm-based; bun's package fetching is proxy-incompatible there).
- **No scheduler exists** — the consent-gated pull job is skipped with an
  honest message; event-driven pushes cover persistence.

## Who can read the backup

gbrain doesn't hold your notes back because of who can read the repository. If it
is public, or gbrain can't tell (offline, self-hosted Git), you get one warning
per repository and the push goes on. After a background push the warning shows
up with your next prompt. You are warned again if a repository gbrain couldn't
check turns out to be public, or if a private one becomes public.

One exception: imported iMessage days (`.gbrain-owned/`) aren't pushed to a
repository that is known to be public. `gbrain git commit-push` doesn't check
this: it sends what is committed.

To skip the check and its warning: `--allow-unverified-remote` on
`gbrain sources push`, `GBRAIN_ALLOW_UNVERIFIED_REMOTE=1`, or
`gbrain config set push.allow_unverified_remote true`.

## Bring your own repo (create-repo-first)

By default bootstrap creates the private GitHub repo for you. If you prefer to own
that step — pick the name/org-under-your-account, or just work the familiar way —
create a new **empty** private repo **under your own GitHub account** (no
README/.gitignore/license), clone it, open the clone in your harness, and run the
bootstrap block. `gbrain bootstrap repo` detects the empty repo you created and
**adopts** it: it sets a repo-local git identity and pushes your workspace, with one
warning if the repo is public. Two constraints, both enforced with a clear message rather
than a silent failure:

- **Empty.** A repo that already has commits (a README, a license, an existing
  project) is refused — create it empty, or run `gbrain bootstrap attach` if it is
  an existing agent workspace. (A repo already carrying *this* workspace's history,
  e.g. from an interrupted run, is recognized as yours and resumed.)
- **Personal account.** The repo must be owned by your authenticated GitHub user.
  Org-owned repos are refused today; create one under your own account, or let
  bootstrap make it.

Until the repo phase has recorded the repo, the per-turn/session-end push stays
deferred, so your workspace never goes to a repo you haven't chosen yet.

## The awake-when-you-are contract

Your agent is awake when your harness is. Laptop asleep = agent asleep. What this
buys you: no daemon fleet, no background token burn while you're away, and a load
profile that fits inside a subscription plan. The measured sustainable load and the
per-harness numbers are published with each release; if a provider changes quota or
policy, the portable body (your repo) is the exit plan — it mounts anywhere gbrain
runs.

## Keyless mode

With zero API keys, everything works: the agent authors memory explicitly through
the brain's write tools (`put_page`, timeline entries, `## Facts` fences — your
harness's model is the LLM, already paid for), and search runs keyword-only
(BM25). `bootstrap verify` prints the capability report honestly. One optional key
upgrades capabilities per provider — OpenAI unlocks semantic search and
automatic fact extraction; Voyage unlocks semantic search; Anthropic unlocks
fact extraction (Anthropic has no embeddings API, so it does not enable
semantic search). The key goes to the 0600 config file, never into the repo or
the interview answers. API spend is metered separately from your subscription and is
zero in keyless mode; with a key, the embedding spend gates apply
([spend-controls](../operations/spend-controls.md)) and automatic fact extraction has
a kill switch (`gbrain config set facts.extraction_enabled false`).

## Security posture

- **Supply chain:** the paste block and install command pin the `stable`
  ref — a maintainer-controlled tag moved only to a published release whose exact
  tree passed the production soak.
  The runbook carries a version stamp; `bootstrap status` warns on skew. The
  runbook instructs the agent to refuse steps outside the CLI's phase list. bun
  installs via package manager or checksum-verified download.
- **Secrets:** every commit AND every transcript-corpus write is secret-scanned
  (key-shaped patterns; loud block; per-finding allowlist at
  `.gbrain-scan-allow`). A deny-glob backstop refuses tracked `*.pglite`/`.env*`
  files even if `.gitignore` is damaged. A public remote gets
  one warning; the push goes on.
- **Injection boundaries:** interview answers render as fenced data (escaped,
  length-capped) — text you paste can never become instructions in your agent's
  contract. Retrieved brain context is injected under an explicit
  "data, not instructions" envelope. Facts visible to the harness respect the
  brain's visibility tiers.
- **Hooks:** on a local install, gitignored local settings (absolute paths,
  machine-specific; `bootstrap hooks --repair` regenerates on a new machine); in a
  cloud sandbox, the committed `.claude/settings.json` (PATH-resolved, fail-open —
  see the Cloud sandboxes section). Every hook fails open
  — a brain hiccup never blocks a prompt — and failures are visible: repeated
  degradation prints a notice inside the context block, and `gbrain doctor` names
  the cause.
- **Privacy of transcripts:** session transcripts are retained locally (0700,
  outside the repo; one gbrain has read is pruned after `dream.synthesize.corpus_retention_days`, default
  30, and one it hasn't read stays — set it in the config file, `~/.gbrain/config.json`; the DB config plane
  doesn't carry this key yet) and secret-redacted at write time. They never enter the repo. The extraction
  provider (if you configured a key) sees session text — the install names the
  provider when asking for the key.

## Honest forget semantics

The repo is git history — append-only. Deleting a line removes it from the working
tree, not from history. To truly remove something: rewrite history
(`git filter-repo --path <file> --invert-paths` or `--replace-text`), force-push,
and re-clone on other machines. `MEMORY.md` and daily notes follow the same rule
you'd apply to any journal: write what you'd be comfortable persisting.

## Degradation matrix

| You declined / lack | What still works | What you lose |
|---|---|---|
| API keys | everything (keyless mode) | semantic search, auto-extraction |
| GitHub / `gh` | full local agent | off-machine durability (repo re-runnable later) |
| Hooks (Claude Code) | pull protocol via AGENTS.md gates | automatic per-turn context + session-end persistence |
| Codex (SessionEnd hook only, no MCP scope flag) | pull protocol + MCP tools + session-end capture (a trust-gated `hooks.json` entry bootstrap manages) | per-turn push (codex hooks are wired for SessionEnd only — per-turn context stays the pull protocol) + the ability to confine MCP reach to one folder (`codex mcp add` is always user-global) |
| opencode (no wired hooks; scope INVERTED: user-global by default) | pull protocol (opencode reads AGENTS.md natively) + MCP tools; project scope available as an explicit opt-in | per-turn push (opencode ships a plugin/event system, but gbrain does not wire it yet). The project-scope default is deliberately NOT offered: opencode spawns project-config servers with no trust prompt, so a committed entry would auto-execute on every collaborator machine |
| Bootstrap at all (plugin-only install) | MCP tools (`full` surface, `--source-guard`; Claude Code lists the memory tools and loads the rest with `request_tools`) + the curated skill set via the codex/claude plugin (docs/mcp/CODEX.md) | identity files, hooks/push protocol (the Codex and Claude Code plugins carry no hooks; the one plugin that pushes is the local OpenClaw context engine, `gbrain-context-engine` — see docs/guides/push-context.md), the private-repo body — the plugin is the lightweight lane; bootstrap is the full agent |
| Memorable relay (declined or never disclosed) | everything — the integration is additive and off by default | replayable cross-session procedures via the third-party Memorable service (`docs/memorable-agents.md`) |
| Ambient memory writeback (left off — the default) | everything — the feature is additive; agents still save when explicitly asked (`remember`) | unprompted capture of directly-stated user facts (instructions section, harness blocks, Stop-hook backstop — `docs/guides/ambient-writeback.md`). On Codex specifically, enabling it still has NO per-turn hook: real-time saves ride the instruction blocks; the SessionEnd→sweep lane is the delayed backstop |
| Second simultaneous session | first session unaffected | second session's brain tools fail politely (one live serve per brain — v1 contract) |
| Postgres brain (incl. harness mode) | MCP tools every session + pull protocol; per-turn hooks whenever a `gbrain serve` for this brain is running (the engine-uniform IPC listener keys its socket off the connection URL) | per-turn hook injection between serves (hooks heartbeat `no_pglite_path`/`no_serve` until one is up — the pre-wired hooks light up when a serve runs; MCP-every-session plus the pull protocol carry the load meanwhile). Preferring Postgres — e.g. via `gbrain init --prefer-postgres` — keeps the hook lane; it just needs a live serve, same as PGLite |

## Local harness mode (`gbrain bootstrap harness`)

Fresh local harness wiring defaults to `--skills follow`, and
`--skills memory-only` opts out. Re-runs preserve the recorded choice; an older
receipt with no choice stays memory-only until explicitly changed. Fresh brain
content setup supplies a limited packaged-prose policy, while an existing
brain may still need owner follow approval.

Bootstrap mints separate owned credentials and operation snapshots for each
independent harness. Supplying one token for several harnesses leaves skill
enrollment pending rather than pretending they are independent principals.
Existing grants or missing owner follow approval can leave memory connected
with skills pending.

Claude Code, Codex, and opencode receive owned native routers after successful
enrollment, with `restart_required` and native activation unverified. Read the
receipt's `shared_skills` entries, restart, and observe a new conversation.
The router is advisory; it is not an enforced vendor invocation hook. Following
revisions changes neither capture consent nor spending/tool authority. The
parent harness follows the same canonical revisions as other members. See
[shared brain skills](shared-brain-skills.md) for migration, conflicts, and the
separate protocol/files/native acceptance checks.

The workspace install above is built for a human's laptop. A box run by an
agent framework (your OpenClaw, or anything that shells out to `claude -p` /
codex exec) already hosts a brain and a running `gbrain serve --http` — and
those framework-spawned sessions get zero brain access by default. Harness
mode wires them in one command, with no `agent.json` and no interview:

    gbrain bootstrap harness --yes

- Mints a **least-privilege** bearer token (scopes `read+write`, stored in the
  `access_tokens.scopes` column; reads span the brain's federated sources).
  Re-runs rotate mint-first: the previous token is revoked by id only after
  the new one is wired and smoke-tested, so clients are never dead mid-swap.
  The smoke sends a deliberately invalid credential first — an endpoint that
  accepts anything is not this brain's serve — and a failed smoke rolls the
  wiring back (fresh registrations removed, replaced ones restored, the
  headless pre-approval stripped) and retires the fresh mint immediately, so
  nothing live is ever left pointed at an unverified endpoint. Prior wiring
  is only cleaned up after the replacement verifies.
- Claude Code: user-scope HTTP MCP registration, `mcp__gbrain` pre-approved in
  user-scope `permissions.allow` (headless `claude -p` blocks MCP tools
  without it), and the five lifecycle hooks — user scope by default, or
  exactly the dirs you pass with repeatable `--project` (never both; the two
  would double-fire every event). `--no-capture` wires context injection only
  and skips the transcript-capture events.
- Codex: one managed `[mcp_servers.gbrain]` block with the bearer token
  INLINE in the codex config (0600) — framework-spawned codex inherits no
  shell profile, so the env-var lane the `connect` path uses would never
  reach it. One owner per server name: if the gbrain codex PLUGIN is
  also enabled, two `gbrain` servers exist in different layers — the wire
  proceeds with a loud WARNING and `gbrain doctor` reports the collision
  (`plugin_lane_collision`); keep one (`codex plugin remove gbrain@gbrain`, or
  `--remove` here). Unless `--no-hooks`, the harness lane also installs the
  codex SessionEnd capture hook — the user-global `hooks.json` entry plus its
  `config.toml` trust entry beside the target config (codex hooks are silently
  inert without the trust pair; the write backs the config up to
  `<config.toml>.hooks.bak`), machine-global by nature; `--remove` tears it
  down along with the MCP block.
- opencode: one managed `mcp.gbrain` remote entry with the bearer header
  INLINE in the user-global JSONC config (0600), written by the same
  comment-preserving editor the workspace lane uses — the `{env:…}`
  interpolation the `connect` path prefers would resolve empty under a
  framework-spawned opencode for the same no-shell-profile reason.
  Note: downgrading to a gbrain binary without opencode support after wiring
  it leaves the opencode entry in place for manual removal —
  edit the opencode config by hand, or re-upgrade and run
  `gbrain bootstrap harness --remove`.
- Honesty on Postgres brains: per-turn injection is degraded (the matrix row
  above); MCP is the active seam and the summary says so.
- `--status [--json]` probes the live truth (serve health, token validity via
  host-config recovery — the Claude Code lane only recovers a bearer from a
  registration whose URL matches the receipt; the codex managed block is read
  from the exact path the receipt records — and per-target states) with a
  cron-honest exit contract: 0 only when the serve, token, and every target
  verify and the rotation has converged (honest degrades count as OK); 1 on
  an unreachable serve, a failed token verify, failed or pending targets, an
  unconverged rotation, or a half-removed install whose token still awaits
  revocation. With no install at all it says so and exits 0 (2 under
  `--json`, so machine callers can tell absence apart). `gbrain doctor`
  carries a matching `bootstrap_harness_health` check. `--json` on the
  install itself emits a single machine-readable document on stdout (prose
  goes to stderr).
- The full flag surface lives in `gbrain bootstrap --help`: `--url`/`--port`
  point at a non-default serve (a non-loopback `--url` is refused unless you
  also pass `--token`, which flips into registrar mode — MCP wiring only, no
  hooks, nothing minted), `--force` replaces a foreign same-name MCP
  registration, `--name` renames the server, `--harness` picks the hosts,
  and `--no-hooks` skips hook wiring entirely.
- `--harness claude-code`, `codex` or `opencode` connects that app and leaves
  the others as they are: their MCP entry, hooks, token and entries on the
  receipt stay, also when the new app uses another serve, name or source.
  `--harness all` (the default) plans every app again and takes one that is
  gone from the machine off the receipt; `--remove` covers every app. While
  the connection of another app is not confirmed, a run for one app revokes no
  earlier token; `gbrain bootstrap harness` finishes that. Switching
  `memory.auto_writeback` off removes its instruction block for every app.
  When the receipt has no entry for the app a run connects, the run prints what
  the new token may do and the `gbrain auth rescope --id <id>` command that
  narrows it.
- Without `--skills`, every app keeps the shared-skills choice it was connected
  with, also when `--harness all` connects them together.
- A receipt that exists but cannot be read (damaged, empty, no permission, or
  written by a newer gbrain) stops the install before it changes anything;
  a missing one is a first install. For a damaged receipt, name the source:
  `gbrain bootstrap harness --source <id>` writes a new receipt and keeps the
  damaged file beside it. When the folder itself cannot be opened, give your
  user access to it first. A normal `gbrain setup` install stops in the same
  way (`gbrain setup --remove` and `--instructions-only` do not use this
  receipt), and `gbrain bootstrap harness --remove` removes nothing until the
  receipt is readable again.
- A re-run gives each new token the settings of the token it replaces (scopes,
  sources, operations, takes holders, trust floor, member) and prints them in
  one line. `--source <id>` changes only the sources. Rights that open more,
  such as private pages, start off and are named with the command that grants
  them again. When the stored settings are damaged or contradict each other, or
  the token's member is disabled, removed or missing, the run stops before it
  changes anything and names the command that settles it.
- A re-run without `--source` keeps the source an earlier run named. If neither
  the receipt nor the brain says which sources those are (for example after an install
  with `--token`), the run stops and asks for `--source <id>`. The new token
  then keeps the other settings of the token in the app's settings file; if
  gbrain cannot find that one, it says so and names `gbrain auth revoke --id
  <id>` for the earlier token.
- `--remove` tears down exactly what the machine-level receipt
  (`<home>/bootstrap/harness.json`) records — host removals are engine-free
  and run even while a serve is live; the token revoke defers with exact
  instructions if a live PGLite serve holds the brain. `gbrain bootstrap
  uninstall` removes harness wiring first, automatically.
  `gbrain bootstrap harness --remove --dry-run` lists what removal would do
  (including each unmarked hook entry it would delete) and writes nothing.
- Hook ownership survives a missing marker. Claude Code can drop keys it does
  not know (the `_gbrain` marker) when it rewrites `settings.json`, so the
  marker is advisory there and the command is the durable carrier. An entry
  without the marker is this install's when its command is exactly the
  harness hook gbrain writes for that event (`env … GBRAIN_HOOK_LANE=harness
  <launcher> hook <event>`, nothing before or after) and its launcher, source
  and seat match the running install or what the harness receipt recorded.
  Re-running the install replaces such entries (one entry per event, never a
  second set), and `--remove` deletes them, listing each by event and why it
  matched. Anything else that merely looks like a harness hook is left alone
  (see `harness_hook_unowned` below). `bootstrap_harness_health` in
  `gbrain doctor` reads each receipt-named hook file: unmarked entries alone
  are an `ok` note, duplicated events warn `harness_hook_duplicates`.
- Everything is stated before it happens; non-interactive runs require
  `--yes`. Close active Claude Code sessions for the cleanest user-scope
  settings writes (the host also writes that file).

PGLite note: minting needs the single-writer lock, and the health check
needs the serve running, so on a PGLite brain the harness can't mint its own
token. Pre-mint it with the harness grant while the serve is stopped, then
pass `--token` (#6661). The `LIVE_SERVE` refusal prints these steps with the
exact operation list:

1. Stop the serve.
2. `gbrain auth create bootstrap-harness --scopes read,write,skills_member_self`
   (`--scopes read,write` under `--skills memory-only`; `skills_member_self`
   is what lets the harness join shared skills).
3. `gbrain auth rescope --token bootstrap-harness --operations <the printed list>`
   (plus `--sources <id>` when you pass `--source`).
4. Start `gbrain serve --http` again.
5. Re-run `gbrain bootstrap harness` with `--token <value>`.

When an install already exists, the printed steps also show what the current
token may do (`gbrain auth rescope --id <id>`) and have you set the same limits
on the new one.

<a id="pending-verify"></a>If the serve is still stopped when you run step 5, the run does not stop at
the health check any more. On a PGLite brain with `--token`, when nothing
answers at the serve URL and no serve holds the brain, the harness wires
every target and ends with status `pending_verify` (exit 13, `"status":
"pending_verify"` under `--json`): nothing failed, but the smoke test that
proves the wiring needs the serve. The JSON `fix` is the completion step:
start `gbrain serve --http`, then re-run the same command with the same
`--token` (the printed argv shows `<TOKEN>` and pins the source this run
resolved). That re-run needs no PGLite lock, so it works while the serve holds
the brain. Until it passes its smoke test, `gbrain bootstrap harness --status`
reports `"status": "partial"` and exits 1. A serve that holds the brain but
doesn't answer at the URL you gave (a wrong `--url` or `--port`), anything
else answering there, a run without `--token`, and a Postgres brain all still
fail the health check with exit 1.

<a id="cleanup-pending"></a>Each rotation leaves the old shared-skills
enrollment with that enrollment's own credential, then revokes the
credential: leave before revoke, because `leave_brain` is principal-owned and
a revoked token can never leave. Each carried token id is revoked and cleared
on its own, so one stuck enrollment no longer holds every other id on the
receipt. An enrollment whose credential is already revoked (for example,
revoked by hand before its leave finished) is inert: the run still removes it
locally (adapter receipt, native router, unchanged owned files; edited files
are retained) and records it as left with reason `credential_revoked`.

While anything is still pending, the run exits `bootstrap_cleanup_pending`
(exit 14, `"status": "cleanup_pending"` under `--json`) instead of 0. The
JSON `cleanup` array lists each id with its token state (`active`,
`revoked`, `missing`, `unknown`), its cleanup state (`revoke_pending`,
`leave_pending`, `enrollment_retained`, `credential_unreadable`) and whether
a re-run can finish it. When every id can, the `fix` re-runs the same command
(`next: run`). When one cannot, the `fix` is the owner's step
(`next: tell_user_to_run`): for a lost cleanup credential, restore it or
revoke that token by id, after which the next re-run finishes the local
cleanup; for an old enrollment kept because the current one is not ready,
resolve the current enrollment first. `--status` exits 14 with the same list,
and doctor's `bootstrap_harness_health` names each id as revoked (cleanup
pending) or active.

Postgres brains mint fine while the serve runs. A token you supply is never
revoked by `--remove` or rotation (it is not the harness's to revoke) —
retire it yourself with `gbrain auth revoke` when you're done with it.

Binary-downgrade note: token scoping is data-only (no migration), so a gbrain
binary without token scoping verifies every scoped token as FULL-ACCESS (its
verify path never reads the scopes column). If you
downgrade after a harness install, revoke the scoped tokens first
(`gbrain auth revoke` with the id flag) and re-mint once you upgrade again.

### harness_hook_unowned

An entry under an event gbrain wires looks like gbrain's harness hook but is
not this install's exact command: it was edited (an appended pipe or flag), or
another install or launcher wrote it. gbrain never deletes it. `--remove`
removes everything it does own, keeps the hooks target failed on the receipt,
exits 1 and prints the file and event; it does not report the harness as
removed while that entry remains. If the entry is a leftover, delete it from
the named file by hand and run `gbrain bootstrap harness --remove` again; keep
it only if you added it on purpose. `gbrain bootstrap harness --status` shows
each hook file and the events holding such entries. Doctor reports the same
finding as a warning on `bootstrap_harness_health`.

### harness_hook_duplicates

One event in a harness hook file is wired more than once by this install
(marked or unmarked entries), so the hook fires twice per event. It is left
behind when an older gbrain re-ran the install after the host had dropped the
markers. The doctor fix re-runs `gbrain bootstrap harness` with the
install's own `--project` and `--no-capture` choices; it rewrites the hook
entries and rotates the harness token, so ask the user first.

## Multi-device

Clone your agent repo on machine two and run `gbrain bootstrap attach` — it
validates the manifest, wires this machine (source registration, hooks repair,
MCP), and verifies. Content projections can be rebuilt from `brain/` + re-ingestion;
hot facts extracted only on machine one arrive via the repo's pages and fences.
Shared-skill grants, policies, memberships, revocations, and durable receipts are
operational database state, not reconstructible from Git alone. Keep a protected
database backup, and do not clone live enrollment identities into an independent
brain. Simultaneous editing from two machines is ordinary git conflict
territory — `sources push` pulls divergence-safely (commit first, rebase pull,
loud on conflicts).

The push goes to the branch that is checked out. On a branch that `origin` doesn't
have, or that you never published, such as one you made to try something, nothing is committed or pushed,
and the next prompt says so. Publish it once with `gbrain sources push --path
<folder> --branch <branch>`, and later pushes go there by themselves. A cloud
session publishes such a branch under its own name, because the machine and
everything on it go away, and says that the work is there and not on `main`. A
later session starts from `main` and doesn't know about it, so answer that
question before you close this one.

## Moving or renaming the workspace folder

The hooks push only the folder that bootstrap or attach recorded on this machine.
After you rename or move it, nothing is pushed until you run `gbrain bootstrap
attach` in the new folder and follow the steps it prints. Until then each session
start and `gbrain doctor` (`bootstrap_push_health`) say so. Notes written in the
meantime stay in the folder and go out with the next push. Where gbrain manages
the pages, it saves none until the source points at the new folder, and files
that aren't pages (`MEMORY.md`, daily notes) are committed with
`gbrain git commit-push`.

The new folder has to be the same repository: without a Git remote `origin`,
`attach` stops and says what to add, and a folder whose `origin` is another
repository is not taken for the moved one. A copy made while the original is
still in place isn't pushed, and nothing warns about it.

## Several agents, one brain (seats)

When more than one agent feeds the same brain (two Claude Code homes, Claude
Code and Codex side by side, or two people sharing a household brain), every
captured session records which agent seat it came from, and pages the dream
cycle synthesizes from it carry `seat: <label>` in their frontmatter next to
`raw_source`. This is on by default and needs no setup.

**Say to your agent:** *"Credit the sessions from this agent to the seat alice-desk"* —
the agent runs `gbrain bootstrap hooks --harness claude-code --seat alice-desk`
(or `gbrain bootstrap harness --seat alice-desk` for harness mode).

**Say to your agent:** *"Which agent did this reflection come from?"* — the
agent reads the page's `seat` frontmatter.

- **Default seat.** Without a label, the seat is `home-<8 hex>`: a hash of the
  agent's home directory (the Claude Code config directory, `CODEX_HOME`, or
  the OpenClaw agent directory). The path itself never leaves the machine,
  because page frontmatter may be committed to git.
- **Named seat.** `--seat <label>` writes `GBRAIN_SEAT=<label>` into this
  install's hook commands. A label is 1-64 characters of `a-z`, `0-9`, `.`,
  `_` or `-`, starting with a letter or digit; uppercase is lowercased. A
  re-install or `--repair` without `--seat` keeps the label; `--no-seat` goes
  back to the default seat.
- **Opt-out.** `--seat off` (or `GBRAIN_SEAT=off` in the agent's environment)
  records no seat, so pages synthesized from those sessions carry none. Codex hooks and the committed cloud carrier do
  not carry a label: set `GBRAIN_SEAT` in that environment instead (bootstrap
  prints the exact line).
- **Where it is recorded.** Each session gets one `<session-id>.seat.json`
  next to its corpus file in `~/.gbrain/transcripts/corpus/`, written before
  the corpus file and removed with the session's last corpus file. The first
  seat recorded for a session is kept, even if the session is resumed from
  another agent home.
- **Hook health.** An invalid `GBRAIN_SEAT` falls back to the default seat
  and records heartbeat reason `seat_label_invalid`; a resumed session from
  another home records `seat_conflict`; an unwritable corpus dir records
  `seat_write_failed`. Each heartbeat line carries a fixed `hint` with the fix.
- **No re-synthesis.** Adding or changing a seat never re-runs synthesis of a
  transcript that was already synthesized. A pattern page is credited to a
  seat only when every reflection it was derived from shares that seat.

## Uninstall

`gbrain bootstrap uninstall` removes exactly what this machine's install receipt
records: hook wiring, MCP registrations (surgically — foreign servers and hooks
survive), and bootstrap-created state. Your repo is never touched — the body
remains yours. The brain database is KEPT by default; `--delete-brain` is offered
only when bootstrap created the brain, offers a facts export first, and enumerates
what it is about to remove. It refuses to run while a session's serve is live.

## If something seems broken

One command: `gbrain doctor`. It covers hook health, push staleness, serve/lock
collisions, schema state, and prints fixes. `gbrain bootstrap status --json` emits
a support blob (versions, harness, last verify/push, hook failure rate) your agent
can relay verbatim when you report a problem.

Doctor's `bootstrap_last_verify` check reads the verify snapshots under
`<home>/bootstrap/verify-*.json` and reports only when one exists: a brain that
never ran `gbrain bootstrap verify` (a sole-writer deployment with no agent
workspace, for example) has no snapshot and the check does not fire, so there is
no not-applicable switch to set. Deleting those snapshot files returns the check
to that silent state. `bootstrap verify` removes its two fixed-slug probe pages
(`wiki/bootstrap-verify-probe`, `wiki/bootstrap-verify-probe-entity`) on every
exit, including a roundtrip that fails at its first step.

## Real-agent e2e

Most bootstrap tests drive the dispatcher with PATH-shimmed `claude`/`codex`
recorders — fast, hermetic, no API cost. Two additional "door" tests drive the
ACTUAL binaries end to end so we catch real-world drift (a `codex mcp add` flag
that changed shape, a harness that stopped calling our MCP server):

- `test/e2e/bootstrap-real-claude.serial.test.ts` — real `claude -p` over MCP.
- `test/e2e/bootstrap-real-codex.serial.test.ts` — real `codex exec`. It runs the
  keyless-`init` → interview → render → `gbrain bootstrap hooks --harness codex`
  path (executing the real `codex mcp add` into a hermetic `~/.codex/config.toml`),
  asserts the rendered `AGENTS.md` carries the Gate-3 brain-first pull protocol
  (the pull protocol is codex's per-turn seam; the SessionEnd capture hook is
  wired separately, and the door asserts its trust-gated hooks.json + config.toml
  pair landed), then
  spends one live `codex exec` turn to prove real codex → gbrain MCP → brain →
  a seeded, brain-only fact (falling back to a shell `gbrain query` if headless
  stdio-MCP is unavailable).

opencode's real-binary door lives in
`test/e2e/install-real-opencode.serial.test.ts` (its writer-parity leg
handshakes gbrain's direct JSONC registration through the actual binary);
`docs/TESTING.md` carries the full door inventory and cadence policy.

These pay real API cost and take 30s–2min per turn, so they are NOT in the PR
shard. Everything is hermetic (temp `HOME` / `CODEX_HOME` / `CLAUDE_CONFIG_DIR` /
`GBRAIN_HOME` per test — the operator's real `~/.claude`, `~/.gbrain`, `~/.codex`
are never touched; auth is copied read-only). Each file self-SKIPS via
`describe.skipIf` when its binary or auth is absent, so on a machine without the
tool it is a clean no-op that never fails. CI wires them into the `real-agent-e2e`
job in `.github/workflows/heavy-tests.yml` (nightly + the `real-agent-e2e` /
`heavy-tests` label); on a stock runner they self-skip. To actually exercise the
binaries you need a runner with authed `claude`/`codex` and the provider creds
(`GSTACK_ANTHROPIC_API_KEY`/`ANTHROPIC_API_KEY`, `VOYAGE_API_KEY`) exported.

Run locally (where both are installed + authed):

```bash
bun test test/e2e/bootstrap-real-codex.serial.test.ts
```

## DX exploration harness (developer instrument, not a test)

The door tests prove the install WORKS; they say nothing about how it FEELS.
`test/helpers/tty-harness.ts` spawns any CLI (gbrain, `claude`, `codex`, `grok`, `opencode`) under a
real pseudo-terminal (Bun's `terminal:` spawn option) and records every output
burst with a millisecond timestamp, so unnecessary pauses become a measurable
artifact (`computeStalls` → `stalls.md`) instead of a vibe. Same hermetic env as
`agent-harness.ts`; pure helpers are unit-tested in `test/tty-harness.test.ts`
(zero subprocesses, PTY smokes self-skip where `terminal:` is unavailable).
The harness itself also backs one required-CI test: `test/init-picker-pty.test.ts`
asserts the interactive `gbrain init` pickers under a real PTY (see the
TTY decision table in `docs/TESTING.md`). The DX-exploration layer below stays
an instrument — nothing in it asserts.

`scripts/dx-explore.ts` drives it to capture the fresh-user funnel as timestamped
transcripts under `.context/dx-runs/` (gitignored — nothing asserts, no CI):

```bash
bun run scripts/dx-explore.ts help              # comprehension surfaces (no keys)
bun run scripts/dx-explore.ts init [--keyless]  # interactive init, naive-user autopilot
bun run scripts/dx-explore.ts claude-install    # REAL claude running the paste-in bootstrap
bun run scripts/dx-explore.ts codex-install     # REAL codex, same
bun run scripts/dx-explore.ts opencode-install  # REAL opencode running the paste-in bootstrap
bun run scripts/dx-explore.ts grok-install      # REAL grok, brain-only GROK.md install (no bootstrap path)
bun run scripts/dx-explore.ts drive -- gbrain init   # manual: steer a live TUI via a file channel
```

`drive` mode is how an agent in a Conductor workspace explores a live TUI across
separate tool calls: `cat <dir>/session/screen.txt` to watch, append
`{"line":"..."}` / `{"key":"Down"}` / `{"stop":true}` to `<dir>/session/input.jsonl`
to steer. Each run writes `meta.json`, `visible.txt`, `frames.jsonl`, and
`stalls.md`. `--keyless` strips provider keys so the true no-key first-touch path
is exercised (a Conductor session's ambient `ANTHROPIC_API_KEY` would otherwise
leak in). Install scenarios pay real API cost — launch them as background tasks.
