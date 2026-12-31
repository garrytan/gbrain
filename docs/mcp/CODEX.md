# Connect GBrain to Codex

Adding memory to an existing Codex agent preserves its identity and needs no private repository. Use the [memory-only walkthrough](../tutorials/connect-coding-agent.md). Connecting an existing hosted brain? Choose [native OAuth or a private machine handoff](../guides/hosted-harness-access.md). Opening the owner dashboard or managing clients uses [MCP administration](ADMIN.md) with its separate owner credential.

> New to this? The [Give your coding agent a memory](../tutorials/connect-coding-agent.md)
> tutorial walks both paths (local-from-nothing and connect-to-an-existing-brain)
> end to end, plus the brain-first protocol that makes it worth it. This page is
> the connection reference.
>
> Want the **full agent** — identity, memory, schedules, and a private repo as its
> durable body — not just a connection? That's `gbrain bootstrap`: see the paste
> block in the README and [docs/guides/bootstrap.md](../guides/bootstrap.md).

## Fastest local path: `gbrain setup codex`

For a brain on this machine, one command creates a keyless brain when there is
none, registers the stdio MCP server, wires the read-context hooks with their
trust entries and smoke-tests the registration:

```bash
bun install -g github:garrytan/gbrain
gbrain setup codex --dry-run   # the resolved target and every step; writes nothing
gbrain setup codex             # wire and verify
gbrain setup codex --remove    # remove only what setup wrote
```

It writes `[mcp_servers.gbrain]` and one `[hooks.state."…"]` trust table per
hook into `$CODEX_HOME/config.toml`, and the `SessionStart` and
`UserPromptSubmit` hooks into `$CODEX_HOME/hooks.json`. Codex runs a user hook
only when config.toml trusts its exact command, so setup writes both and owns
each entry by its sha256 fingerprint. Transcript capture (`SessionEnd`, with
`--capture`) and provider use (`--providers`) stay off unless you accept them;
`--no-hooks` registers MCP only. Per-turn push is observed on codex-cli 0.162.1:
setup reports `native-verified` when it owns the trusted `UserPromptSubmit`
hook. Details: [setup guide](../guides/setup.md#codex).

Codex starts an MCP server with a short list of environment variables, so a key
you exported in your shell does not reach gbrain on its own. Setup therefore
lists the provider key names (`OPENAI_API_KEY`, `VOYAGE_API_KEY`,
`ANTHROPIC_API_KEY` and the other provider `*_API_KEY` and `*_BASE_URL` names)
under `env_vars` in `[mcp_servers.gbrain]`. Codex forwards each one that is set
and skips the rest, so a key you already use gives the session semantic search.
Only names are written, never values.

Codex 0.147 and newer wait only one second for MCP servers to start before a
session's first turn, and a server still starting after that is left out of the
whole `codex exec` run, with no warning. `gbrain serve` takes about a second to
start, so setup also sets `mcp_optional_startup_grace_ms = 0` at the top of
config.toml. On Codex 0.151 and newer, Codex then waits for each server up to its `startup_timeout_sec`
(10 seconds unless you set one), and starts without a server that is broken.
The setting applies to every MCP server in that config, not only gbrain. Setup
never changes a value you set yourself (it says so when yours is above 0), and
`--remove` deletes the key only while it is still setup's `0`. The plugin and
`codex mcp add` paths write nothing here: add the line yourself if a session
sometimes lists no gbrain tools. Codex 0.147 to 0.150 have no such setting and
ignore the key, except that `codex exec --strict-config` refuses to load a
config that has it; upgrade Codex to 0.151 or newer to get the longer wait.

Codex 0.180 and newer start a local MCP server only when a session first calls
one of its tools. gbrain's hooks ask that server for the context they add, so
until then a session got none. Setup therefore also sets
`mcp_lazy_stdio_startup = false` under `[features]`, and Codex starts every
local MCP server in that config with the session, as older versions do. An
existing install gets the line from `gbrain post-upgrade` or by running
`gbrain setup codex` again. Set it to `true` to undo that: setup keeps a value
you set, and `--remove` deletes only its own `false`. If your `features` are
written as an inline table or dotted keys, setup leaves them alone and says so.
Codex before 0.169 doesn't know the setting: it warns at every start, and
`--strict-config` stops it. It starts every server with the session anyway, so
setup doesn't write the line there, and `gbrain setup codex` or
`gbrain post-upgrade` takes out one that setup wrote. After you update such a
Codex to 0.180 or newer, run `gbrain setup codex` once to get the line.
With the plugin or `codex mcp add` alone, add the line yourself. Without it, the
plugin's start hook doesn't wait for the server, so on a Codex older than 0.180
a new session gets GBrain's part only when a `gbrain serve` already runs.

## Install as a Codex plugin (recommended)

gbrain ships as a native Codex plugin — MCP server + a curated brain-first
skill set in two commands:

```bash
codex plugin marketplace add https://raw.githubusercontent.com/garrytan/gbrain/codex-plugin-git/gbrain.git
codex plugin add gbrain@gbrain
```

That address is a small git repository with nothing but the plugin, published
with each release. Codex looks there at every start and installs the newest
version by itself; `codex plugin marketplace upgrade` does it at once. Remove
with `codex plugin remove gbrain@gbrain` + `codex plugin marketplace remove gbrain`.

**Installed from `garrytan/gbrain@codex-plugin`?** That plugin never updates.
Codex downloads a marketplace's whole repository, every branch included, and
stops after 30 seconds; this one takes minutes. The Codex log then says
`git clone marketplace source timed out after 30s`. `gbrain upgrade` changes
the source in Codex's `config.toml` for you, and Codex gets the new plugin at
its next start. Without it, or for a marketplace added in another way, such as
`garrytan/gbrain` or a release tag, run:

```bash
codex plugin marketplace remove gbrain
codex plugin marketplace add https://raw.githubusercontent.com/garrytan/gbrain/codex-plugin-git/gbrain.git
codex plugin add gbrain@gbrain
```

The bare `garrytan/gbrain` form has the same limit and tracks master tip; to
work from source, add a local checkout's folder instead.

**Persona variants (Claude-lane only, for now).** The `gbrain-coding` /
`gbrain-daily` curated variants ship in the Claude Code marketplace; the
codex marketplace deliberately stays at the single full plugin until codex's
handling of multi-entry marketplaces gets its observation run (the dist
branch carries the variant trees already, so enabling is a two-line
marketplace edit once verified — TODOS.md follow-up).

**Prerequisites.** The plugin cannot ship the gbrain binary; install it once
(`bun install -g github:garrytan/gbrain#stable` — the npm package
named `gbrain` is unrelated, never `npm install -g gbrain`) and create a
brain (`gbrain init` — zero-config local PGLite by default). The bundled
`setup` skill walks both. With no binary, the plugin's MCP server exits with
that exact install one-liner on stderr; with no brain, it exits with
"No brain configured. Run: gbrain init". Unix (macOS/Linux) only.

**What ships.** The MCP server runs `gbrain serve` on the full surface with
`--source-guard` through the bundled launcher (`.agents/gbrain-launcher`,
resolution order: `$GBRAIN_BIN` → `~/.bun/bin/gbrain` → `gbrain` on PATH — the
sanctioned install location is preferred over PATH so a stray `gbrain` earlier
on PATH can't shadow it).
`full` exposes every operation (the plugin keeps it because plugin updates
rewrite existing installs, while `gbrain setup codex` registers `core`, 25
memory tools under 5K tokens). Set `GBRAIN_SURFACE=core` (or `starter` /
`verbs`) in the launch env to narrow the plugin. Unlike the OpenClaw bundle,
the plugin ships host-side skills too — a plugin user IS the brain host.

**Start hook and per-turn hook.** The plugin also declares the two context
hooks `gbrain setup codex` writes, `SessionStart` (`gbrain hook session-start
--harness codex`) and `UserPromptSubmit` (`gbrain hook user-prompt --harness
codex`), 15 s each, run through the launcher with `GBRAIN_HOOK_LANE=plugin`.
Codex skips a plugin hook until you trust it: open `/hooks` in the CLI, review
both, and trust them. The start hook gives a new session GBrain's first help: the
standing rules, what you worked on last and what needs attention. The per-turn
hook: while a brain-first block is installed it puts the brain-first rule beside
each turn (`gbrain setup codex --instructions-only` writes the block; doctor
`harness_wiring` and `gbrain post-upgrade` name that command when it's
missing), and it adds the setup hook's read-context block when a serve is
running. When `gbrain setup codex` or `gbrain bootstrap` already wires the
event in `$CODEX_HOME/hooks.json`, the plugin's hook exits without output, so
each session start and each turn gets it once. `GBRAIN_HOOKS=0`, or a recorded `gbrain setup codex --no-hooks`, turns both off.

**Routing under the plugin lane.** The plugin serve is user-global and runs
with the plugin snapshot as its working directory, so the per-project
`.gbrain-source` / `.gbrain-mount` dotfiles never apply. Route the source
axis with `GBRAIN_SOURCE=<source-id>` in the environment that launches
Codex; route the brain axis with `GBRAIN_BRAIN_ID` (env only — there is no
config default for the brain axis). `--source-guard` makes this fail-closed:
when a brain has more than one source to choose from and no binding, write
and admin operations error with an actionable message until a source is bound
(the user-global stdio serve binds the source from `GBRAIN_SOURCE`, not a flag,
and exits at startup when that value names a source that is missing or
archived); a sole
real source is unambiguous and unaffected, and reads always pass. (Edge case:
a `.gbrain-source` dotfile placed at `$HOME` is an ancestor of the plugin
snapshot dir and would bind every plugin-lane write to it — put source pins
in project directories, not `$HOME`.)

**One owner per name.** Three lanes can each provide a server named
`gbrain`: this plugin, a hand-wired `codex mcp add` (below), and the
`gbrain bootstrap harness` managed block. Keep one. `gbrain bootstrap hooks`
skips its registration when the plugin is enabled (override:
`--mcp-even-if-plugin`), and `gbrain doctor` warns on a real
double-registration. A plugin being ENABLED is a config signal, not a health
signal — if its server isn't working, fix the binary, or remove the plugin.

**Upgrading** has two halves: `codex plugin marketplace upgrade` refreshes
the plugin snapshot (skills + manifests), and `gbrain upgrade` the binary the
launcher resolves. The old plugin works with a newer binary, so upgrade the
binary first. If the version doesn't change, see
[An old version that stays put](../guides/upgrades-auto-update.md#old-version-stays).
If only the plugin stays old, see
[which source it came from](#install-as-a-codex-plugin-recommended).

## Connect without the plugin

Recent versions of the Codex CLI (`@openai/codex`) support remote
streamable-HTTP MCP servers with a bearer token read from an environment
variable. Where the token lives depends on the path:

| Path | Where the bearer token lives |
| --- | --- |
| `gbrain connect <url> --token <token> --agent codex [--install]` (this page) | Your shell environment (`GBRAIN_REMOTE_TOKEN`); Codex's config stores only the variable name. |
| `gbrain connect <url> --harness codex --credentials-file <handoff> --install` (the [machine handoff](../guides/hosted-harness-access.md)) | **Inline** in a managed, 0600 `[mcp_servers.<name>]` block in `~/.codex/config.toml`. |
| `gbrain connect <url> --harness codex --credentials-file <handoff> --install --headers-helper` | **Private store** under `~/.gbrain/headers-helper/` (mode 0600); `config.toml` holds only `http_headers_helper` pointing at GBrain's isolated launcher, which prints `{"Authorization":"Bearer <token>"}` and auto-renews expiring OAuth tokens without editing `config.toml`. Renew manually via `--install --headers-helper --fresh-token` (do not print helper stdout in transcripts); if `credentials.json` leaks, `gbrain mcp admin revoke` the client. |
| `gbrain bootstrap harness` (local agent-framework boxes) | **Inline** in the same managed block; stated in its consent block, removable with `gbrain bootstrap harness --remove`. |

The inline paths exist because framework-spawned Codex inherits no shell
profile. Anything that reads or prints that config file (support bundles,
config diffs, agents inspecting MCP entries) can see a live token. The
`--harness codex --install` receipt says so: `token_storage: "inline"`,
`config_path`, the `renew_command` that writes a fresh token (with
`--fresh-token`, so it exchanges a new token instead of reinstalling an
unexpired cached one), and `if_exposed`, which lists the
[token invalidation](ADMIN.md#invalidate-tokens-revoke-or-delete) preview and
apply commands for the brain host, then the renew command (a handoff without a
client secret needs a new handoff from the owner instead), then the Codex
reload. When the config file sits in a Git working tree that does not
ignore it, the receipt adds `token_warning`: add the file to that repository's
`.gitignore` or move the config, and follow `if_exposed` if it was already
committed. Rotating a client secret does not invalidate access tokens already
issued, so it is not the fix for an exposed token.

## Fastest path: `gbrain connect`

Use the brain's configured HTTPS endpoint if it already has one. Otherwise,
publish on the brain host with `gbrain mcp expose` (tailnet-only is enough for
your own laptops; [remote MCP guide](../guides/remote-mcp.md)), which prints
`https://your-machine.your-tailnet.ts.net/mcp`. Mint a token on the brain host,
then run `gbrain connect` inside the intended client environment. Substitute
the configured endpoint below for an existing ngrok or cloud-host deployment:

**Say to your agent:** *"use my brain over mcp"* — *"put my brain on tailscale"*.

```bash
gbrain auth create "codex"
gbrain connect https://your-machine.your-tailnet.ts.net/mcp --token gbrain_xxx --agent codex
```

> **PGLite brains:** `gbrain auth create` opens the database, which fails with
> `live_serve` while the expose-managed service holds it. Mint the token
> **before** the service runs (ahead of `gbrain mcp expose`, or while the service
> is stopped briefly), or provision through the running server instead —
> `gbrain mcp grant … --admin-token-file ~/.gbrain/serve/admin-token` or the
> `/admin` dashboard. Postgres brains mint fine while the server runs.

This prints a copy-paste block. Or wire it up directly and smoke-test the token:

```bash
gbrain connect https://your-machine.your-tailnet.ts.net/mcp --token gbrain_xxx --agent codex --install
```

`--install` runs `codex mcp add` for you, then makes one real call to the brain so
a wrong/expired token fails right away. Because Codex reads the token from the env
var at runtime, keep `GBRAIN_REMOTE_TOKEN` exported in your shell profile.

## Manual setup

```bash
export GBRAIN_REMOTE_TOKEN=gbrain_xxx
codex mcp add gbrain --url https://your-machine.your-tailnet.ts.net/mcp \
  --bearer-token-env-var GBRAIN_REMOTE_TOKEN
```

Codex stores the env-var *name* (`GBRAIN_REMOTE_TOKEN`), not the token itself, and
reads the value when it launches the MCP server. Add the `export` line to your
`~/.zshrc` / `~/.bashrc` so it's set in every session.

## Brain-first instructions

Registering the MCP server only makes the tools available. Agents seldom call a
brain nobody told them about, so finish the install with:

```bash
gbrain setup codex --instructions-only
```

It writes one short marked block into `$CODEX_HOME/AGENTS.md` (or a non-empty `AGENTS.override.md`, since Codex
then reads only the override): before answering any turn,
search the brain first, read the best hit, fill gaps with other tools, apply your own
access rules, then finish the task. Text outside the markers is never touched, a
re-run upgrades the block in place, `--dry-run` previews it,
`--no-instructions` opts out (and is remembered) and `--remove` takes it out.
`gbrain setup codex` and `gbrain connect --agent codex --install` write it for
you; the Codex plugin and a hand-run `codex mcp add` do not. While the block is
installed, setup's UserPromptSubmit hook also leads every turn with the same rule.
After a hand-run `codex mcp add`, `--instructions-only` adds that hook on its own
(a group in `$CODEX_HOME/hooks.json` that prints only the rule, trusted in
`config.toml`), unless setup, bootstrap or a gbrain plugin already carries it. It
runs the hook once and exits non-zero with `turn_hook_not_loaded` when it does
not load ([repair](../guides/repair.md#turn-hook-not-loaded)); `/hooks` inside a
session lists it.
`gbrain doctor` warns when the block is missing or out of date, or its per-turn
hook is missing or untrusted.

## Always-loaded core memory

When `gbrain setup codex`'s `SessionStart` hook is wired, core memory
([guide](../guides/core-memory.md)) arrives automatically at session start
(fitted under Codex's 10,000-byte UTF-8 `additionalContext` cap;
`GBRAIN_CORE=0` suppresses it for one session). Without hooks (the plugin,
`connect`, or `--no-hooks`), Codex does not put MCP server instructions in the
prompt, so core memory reaches Codex through its user-global instruction file:

```bash
gbrain compile-context --target codex-global
```

This writes the default source's core block into a managed block in
`$CODEX_HOME/AGENTS.md` (default `~/.codex/AGENTS.md`), which Codex loads in
every session. Rerun it after core changes (`gbrain doctor` names a stale copy);
`gbrain compile-context --target codex-global --remove-core` takes it out.
If your Codex folder lies in a git repository, ignore this `AGENTS.md` there first:
gbrain doesn't write core memory into a file git could share.

## Verify

In Codex, ask it to use the brain:

```
Call get_brain_identity, then search my brain for [topic].
```

`get_brain_identity` confirms whose brain you're connected to; `list_skills` shows
everything it can do.

> **`list_skills` empty?** It's gated by `mcp.publish_skills` on the host — enable
> it with `gbrain config set mcp.publish_skills true`. The core tools (search,
> query, get_page, put_page, capture, think, find_experts) work regardless —
> prefer `capture` for quick notes (auto-slug + dedupe), `put_page` for
> full-control writes; if a narrowed token's list lacks capture, use `put_page`.
> Why brains differ on the default:
> [tutorial A1](../tutorials/connect-coding-agent.md#a1-on-the-host-grant-memory-access).

## Remove

```bash
codex mcp remove gbrain
```

## Notes

- The token is a long-lived secret that carries its grant's scopes (a
  `gbrain auth create` token minted without `--scopes` is full-access). Keep
  `GBRAIN_REMOTE_TOKEN` out of version control and prefer a scoped token if
  your host supports one.
- Local stdio also works on the same machine:
  `gbrain setup codex` registers `serve --surface core` behind gbrain's launcher so the session directory's
  `bunfig.toml` and `.env` never load. `core` lists 25 pure memory tools (<5K
  tokens, ~90% fewer prompt tokens than `full`) directly because Codex does not
  reload its tool list after `request_tools`. Pin another surface with
  `gbrain setup codex --surface full` or `--surface starter --advertise verbs`,
  or override the default via `gbrain config set mcp.default_surface_codex full|starter|core`
  (`config unset` restores `core`). Default-origin entries move on re-run and
  print a restore command; explicit pins and `GBRAIN_SURFACE` overrides stay.
- **PGLite brains are single-process.** PGLite is a single-writer embedded
  Postgres: the first running `gbrain serve` (the plugin's, or a stdio
  registration) owns the brain's data directory via the data-dir lock. A
  second `serve` — say, gbrain registered in a second harness on the same
  machine — or any CLI command that opens the DB fails on the lock while
  that serve is live (`gbrain sync` is the one exception: it delegates to
  the live serve). If multiple processes need the brain at once, run ONE
  shared `gbrain serve --http` and point every client at it (the remote
  paths above), or migrate to the Postgres/Supabase engine, which tolerates
  concurrent connections. Details:
  [serve ↔ sync concurrency](../architecture/serve-sync-concurrency.md).
- **Ambient recall.** Codex has lifecycle hooks (`SessionStart`,
  `UserPromptSubmit`, `SessionEnd` in `$CODEX_HOME/hooks.json`, each trusted by
  a `[hooks.state]` entry in config.toml); `gbrain setup codex` wires the two
  read-context hooks so brain pages named in a prompt arrive as context without
  a tool call. `hooks.json` is machine-wide, so those hooks name no source:
  each session reads context from the source its capture uses, `GBRAIN_SOURCE`
  first, else the `.gbrain-source` file found walking up from the session's
  working directory (fixed for the session at its first hook). A repository's
  committed `.gbrain-source` therefore picks which source Codex reads there,
  the same as every `gbrain` command run in it. When that source has no serve
  of its own, the shared serve refuses with `source_mismatch` (the hook
  heartbeat's reason) and the session gets no context rather than another
  source's (#5941). Without those hooks (the plugin, `connect` or `--no-hooks`), use
  the pull path: at the start of a topical thread and after a compaction, call
  `context_pack(entities, budget_tokens)` to warm the standing entities; on a
  periodic wake call `delta(session_id, budget_tokens)` for "what changed since
  my last wake" (deduped per session). Both are zero-LLM, sub-second, with
  private notes for the brain owner only, and on every surface, `--surface verbs` included. See
  [ambient recall](../guides/ambient-recall.md) for the placement frontier.
