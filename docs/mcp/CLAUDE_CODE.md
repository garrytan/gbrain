# Connect GBrain to Claude Code

For an existing agent, start with the [memory-only walkthrough](../tutorials/connect-coding-agent.md); a personal-agent identity and private repository are optional. For an existing hosted brain, choose [native OAuth or a private machine handoff](../guides/hosted-harness-access.md). Owner login and client management use [MCP administration](ADMIN.md), independently of the harness's OAuth scopes.

> New to this? The [Give your coding agent a memory](../tutorials/connect-coding-agent.md)
> tutorial walks both paths (local-from-nothing and connect-to-an-existing-brain)
> end to end, plus the brain-first protocol that makes it worth it. This page is
> the connection reference.
>
> Want the **full agent** — identity, per-turn context, schedules, and a private
> repo as its durable body — not just a memory? That's `gbrain bootstrap`:
> see the paste block in the README and [docs/guides/bootstrap.md](../guides/bootstrap.md).
> Open a new empty folder (bootstrap creates the private repo for you), or make an
> empty private repo under your own account and open the clone — bootstrap adopts it.

## Fastest: `gbrain setup claude-code`

```bash
gbrain setup claude-code --dry-run   # the brain, source, launcher and owner it resolved; writes nothing
gbrain setup claude-code             # keyless brain if none, stdio MCP entry, read-context hooks, verified
```

Setup writes the same stdio entry as Option 1 into `~/.claude.json` plus the
`SessionStart` and `UserPromptSubmit` hooks into `~/.claude/settings.json`,
owned by hash through a connection receipt, and smoke-tests the registration.
Capture hooks (`--capture`) and providers (`--providers`) stay off unless you
accept them; `--remove` deletes only unchanged entries it wrote. It refuses
instead of starting a second owner on a live PGLite brain or creating a local
brain next to a hosted one. Details: [gbrain setup](../guides/setup.md).

## Option 0: Install as a Claude Code plugin

gbrain ships as a native Claude Code plugin — MCP server + the curated
brain-first skill set:

```
/plugin marketplace add garrytan/gbrain@codex-plugin   # slim dist branch
/plugin install gbrain@gbrain
```

The `@codex-plugin` ref is the plugin tree each release publishes (the same
branch the [Codex plugin](CODEX.md#install-as-a-codex-plugin-recommended)
uses, force-advanced each release): the plugin manifests, launcher, skills and
persona variants, without the development repo. It needs Claude Code 2.1.71 or
newer, the first release that reads `owner/repo@ref`. The bare
`garrytan/gbrain` form downloads the whole development repo and tracks master;
use it only for from-source installs. Update with `claude plugin marketplace
update gbrain`, then `claude plugin update gbrain@gbrain` (the marketplace
refresh alone leaves the installed version in place), and start a new session.

Two **persona variants** ship from the same marketplace — curated subsets
for sessions that don't want all 67 skills in the native manifest:

```
/plugin install gbrain-coding@gbrain    # brain-first coding persona
/plugin install gbrain-daily@gbrain     # daily personal-brain persona
```

Install exactly ONE gbrain plugin per machine — every variant serves the same
`gbrain` MCP server name, so two installed variants would double-serve.
Curation lives in `skills/plugin-lanes.json#personas` (one recorded reason
per skill). Alternative without a marketplace round-trip:
`gbrain skillpack scaffold --harness claude-code` copies the same persona set
into your user-scope skills dir with a local-edit-respecting update lens
(see docs/guides/skillpacks-as-scaffolding.md).

(CLI form: `claude plugin marketplace add garrytan/gbrain@codex-plugin` +
`claude plugin install gbrain@gbrain`.) Prerequisites and behavior match the
[Codex plugin](CODEX.md#install-as-a-codex-plugin-recommended): the gbrain CLI
installed (`bun install -g github:garrytan/gbrain#stable`), a brain
(`gbrain init`), the `full` MCP surface with `--source-guard`, and the same
routing rules (`GBRAIN_SOURCE`/`GBRAIN_BRAIN_ID` env — dotfiles don't apply
to a plugin-launched serve). Positioning: the plugin is the lightweight
brain+skills path; `gbrain bootstrap` remains the deep lane (identity, hooks,
push protocol). One approval-UX difference: the bootstrap lane pre-approves
`mcp__gbrain` via `permissions.allow` for headless runs; plugin-provided MCP
tools use the plugin lane's own approval flow.

**Tool list.** The plugin serves every tool, but Claude Code starts with
the same short list `gbrain setup claude-code` gives (`--advertise verbs`), and
every other tool loads with `request_tools {"tools":["<name>"]}`. A result whose own next step names a tool
that is not on the list says so once per tool (notice
[`tool_not_listed`](../reference/repair-runbook.md#tool-not-listed)). Set
`GBRAIN_SURFACE=full` in the environment Claude Code starts from to list every
tool, or `starter`, `core` or `verbs` for that surface; the launcher then drops
`--advertise`.

**Start hook and per-turn hook.** Every gbrain plugin declares the two hooks
`gbrain setup claude-code` writes, run through the launcher with
`GBRAIN_HOOK_LANE=plugin`. The start hook (`gbrain hook session-start`, 10 s)
gives a new session GBrain's first help: the standing rules, what you worked on
last and what needs attention. It waits up to 4 s for the serve the plugin starts
beside it. The per-turn hook (`gbrain hook user-prompt`, 3 s): while a
brain-first block is installed it puts the brain-first rule beside each turn (`gbrain setup
claude-code --instructions-only` writes the block; doctor `harness_wiring` and
`gbrain post-upgrade` name that command when it's missing), and it adds the
setup hook's read-context block when a serve is running. When setup,
`gbrain bootstrap` or a workspace install already wires the event in your
user settings, the project's `.claude` settings or Claude Code's managed settings,
the plugin's hook exits without output, so each session start and each turn gets it once. `GBRAIN_HOOKS=0`, or a recorded `gbrain setup claude-code --no-hooks`, turns both off.

## Option 1: Local (recommended, zero server needed)

```bash
gbrain setup claude-code
```

Setup registers `gbrain serve --surface starter --advertise verbs`, adds the
[brain-first instructions](#brain-first-instructions) and hooks, and runs a
smoke test; `--no-hooks` skips the hooks. The MCP entry starts serve through
gbrain's launcher (`<gbrain config dir>/hook-launcher/gbrain-hook`): Claude
Code starts a stdio server in the session's directory, where a script-mode Bun
install would load that directory's `bunfig.toml` and `.env`. Don't register
`gbrain serve` with a bare `claude mcp add` for that reason.
Claude Code spawns `gbrain serve` as a stdio subprocess. No server, no
tunnel, no token needed. Works with both PGLite and Supabase engines.

> **PGLite brains are single-process.** PGLite is a single-writer embedded
> Postgres: the first running `gbrain serve` owns the brain's data directory
> via the data-dir lock, for its whole lifetime. A second `serve` (e.g. a
> second harness or session registering the same stdio command) — or any CLI
> command that opens the DB — fails on the lock while that serve is live
> (`gbrain sync` is the one exception: it delegates to the live serve). If
> more than one process needs the brain at once, run ONE shared
> `gbrain serve --http` and point every client at it (Options 2/3 below), or
> migrate to the Postgres/Supabase engine, which tolerates concurrent
> connections. Details:
> [serve ↔ sync concurrency](../architecture/serve-sync-concurrency.md).

`--surface starter` lists the daily-driver tools: the seven memory verbs
([MEMORY_VERBS v1](../protocol/MEMORY_VERBS_v1.md)), `search`, `query`,
`get_page`, `put_page`, `capture`, graph reads and skills. It is the surface every
new registration gbrain writes pins (a bare `serve` still defaults to full). A parameter it leaves out is refused (`param_not_on_surface`) apart from a short reviewed list,
and `request_tools` returns the schemas this surface may pass or widens the session to a left-out tool. `--surface full` lists every
operation (`put_pages`, admin and tuning ops) and is the opt-in; `--surface verbs`
lists only the seven verbs.

### Several sessions on one machine: share one server

A stdio entry starts one `gbrain serve` per Claude Code session. On Postgres
that works, but every copy holds its own memory and its own
[connection pool](../ENGINES.md#pool-sizing) (up to 10 connections each by
default), and copies stay up as long as their sessions do. On one Mac with 12
sessions open, the copies used about 1.27 GB of memory and 72 of the 85
connections open on the brain's database. If you keep more than a few sessions
open, run one server and point them all at it. On PGLite, one shared server is
the only way two sessions can use the brain at once.

1. **Run one server on loopback.** `gbrain serve --http --port 3131` binds
   `127.0.0.1` by default, so nothing outside the machine can reach it. Keep it
   running with your service manager, or use the service
   [`gbrain mcp expose`](../guides/remote-mcp.md) installs.

2. **Connect Claude Code to it.** For every project on the machine:

   ```bash
   gbrain bootstrap harness --yes --port 3131 --no-hooks --no-capture
   ```

   This mints a `read,write` token, replaces the wiring, and tests it.
   `--no-hooks` keeps the hooks you already have (including the ones
   `gbrain setup claude-code` wrote), and `--no-capture` keeps transcript
   capture off; this step changes only the transport. Turn capture on
   separately if you want it. On
   PGLite, [mint the token before the server starts](../guides/remote-mcp.md#private-machine-handoff).
   To keep the token out of `~/.claude.json`, use a machine handoff with
   `--headers-helper` (Option 3), which also works with
   `http://127.0.0.1:3131/mcp`.

3. **Or connect one project, with the token read when a session connects.**
   Save a token from `gbrain auth create local-sessions --scopes read,write` in
   a file only you can read, outside the repository:

   ```bash
   mkdir -p ~/.config/gbrain-local && chmod 700 ~/.config/gbrain-local
   (umask 077; read -rs T; printf '%s' "$T" > ~/.config/gbrain-local/token)   # paste the token, press Enter
   ```

   Save this as `~/.config/gbrain-local/headers.sh` and run
   `chmod 700 ~/.config/gbrain-local/headers.sh`:

   ```bash
   #!/bin/bash
   set -euo pipefail
   f="$HOME/.config/gbrain-local/token"
   [[ -s "$f" ]] || { echo "gbrain token missing: $f" >&2; exit 1; }
   printf '{"Authorization":"Bearer %s"}\n' "$(tr -d '[:space:]' < "$f")"
   ```

   Then name it in the project's `.mcp.json`. The file holds no secret:

   ```json
   {
     "mcpServers": {
       "gbrain": {
         "type": "http",
         "url": "http://127.0.0.1:3131/mcp",
         "headersHelper": "\"$HOME/.config/gbrain-local/headers.sh\""
       }
     }
   }
   ```

   Claude Code runs the script each time it connects, so a replaced token takes
   effect on the next connection. It runs a project's script only after you
   trust the folder. This entry takes the place of a user-scope `gbrain` entry in
   this project; remove any stdio entry you no longer need.

4. **Open a new session and check it.** `/mcp` should show `gbrain` connected
   over HTTP. Sessions that were already open keep their own stdio copy until
   they end.

> **macOS: don't set `ProcessType` to `Background`** in a launchd plist you write
> yourself for this server. launchd throttles the CPU and disk use of background
> jobs, and sessions wait on this one. On a busy Mac, a server set to
> `Background` took longer than Claude Code's 30-second connection timeout to
> answer. After changing it to `Interactive`, it answered within 0.12 seconds:
>
> ```xml
> <key>ProcessType</key><string>Interactive</string>
> ```
>
> The service `gbrain mcp expose` installs does not set `ProcessType`. launchd
> reads a changed plist only when the job is loaded again
> (`launchctl bootout gui/$(id -u)/<label>`, then
> `launchctl bootstrap gui/$(id -u) <plist>`); a restart with `kickstart` keeps
> the old setting.

## Option 2: Remote, one command (fastest from a bearer token)

If GBrain is running somewhere as an HTTP server and you have a bearer token,
let `gbrain connect` generate the wire-up for you using that configured endpoint.
If the brain still needs publishing, on the brain host,
`gbrain mcp expose` publishes the server on your Tailscale tailnet and prints
`https://your-machine.your-tailnet.ts.net/mcp` (tailnet-only is enough for
your own laptops; [remote MCP guide](../guides/remote-mcp.md)). ngrok stays an
alternative ([ngrok-tunnel recipe](../../recipes/ngrok-tunnel.md)) — substitute
its URL below.

**Say to your agent:** *"use my brain over mcp"* — *"put my brain on tailscale"*.

Mint the token on the brain host. Run `gbrain connect` in the intended client
environment to print its setup block:

```bash
gbrain auth create "claude-code"
gbrain connect https://your-machine.your-tailnet.ts.net/mcp --token gbrain_xxx
```

> **PGLite brains:** `gbrain auth create` opens the database, which fails with
> `live_serve` while the expose-managed service holds it. Mint the token
> **before** the service runs (ahead of `gbrain mcp expose`, or while the service
> is stopped briefly), or provision through the running server instead —
> `gbrain mcp grant … --admin-token-file ~/.gbrain/serve/admin-token` or the
> `/admin` dashboard. Postgres brains mint fine while the server runs.

`gbrain connect` prints a short, copy-paste block. Paste it into Claude Code — it
runs the `claude mcp add` for you and tells the agent to call `get_brain_identity`
and `list_skills` so it immediately knows what the brain can do.

Already on the machine you want to wire up? Skip the copy-paste and let `connect`
do it directly, with a built-in token smoke-test:

```bash
gbrain connect https://your-machine.your-tailnet.ts.net --token gbrain_xxx --install
```

(`--install` runs `claude mcp add`, then verifies the token by calling
`get_brain_identity` — so a wrong or expired token fails now, not silently on the
agent's first request. The URL is normalized: a bare host without `/mcp` gets it
appended; pass an explicit `https://` scheme.)

Pipe-friendly machine output (token redacted unless `--show-token`):

```bash
gbrain connect https://your-machine.your-tailnet.ts.net/mcp --token gbrain_xxx --json
```

## Option 3: Remote, manual `claude mcp add`

Equivalent to what `gbrain connect` generates, if you'd rather run it yourself:

```bash
claude mcp add gbrain -t http \
  https://your-machine.your-tailnet.ts.net/mcp \
  -H "Authorization: Bearer YOUR_TOKEN"
```

Replace the host with your MagicDNS name (or your ngrok domain) and
`YOUR_TOKEN` with a token from `gbrain auth create "claude-code"`.

> A `gbrain auth create` token is a long-lived secret that carries its grant's
> scopes (full-access when minted without `--scopes`). Keep it
> private (it lands in `~/.claude.json`), and prefer a scoped/short-lived token
> where your host supports one. To keep live bearer tokens out of `~/.claude.json`
> on a hosted machine handoff, pass `--headers-helper` to
> `gbrain connect <url> --harness claude-code --credentials-file <handoff> --install --headers-helper`,
> which writes Claude Code's `headersHelper` backed by GBrain's mode-0600 store and
> automatic OAuth token refresh. Renew cached tokens without printing a bearer token by
> re-running with `--fresh-token`; if the stored `credentials.json` (`client_secret`)
> leaks, revoke the client with `gbrain mcp admin revoke`.

## Brain-first instructions

Registering the MCP server only makes the tools available. Agents seldom call a
brain nobody told them about, so finish the install with:

```bash
gbrain setup claude-code --instructions-only
```

It writes one short marked block into `~/.claude/CLAUDE.md` (with `--scope project`, `./CLAUDE.local.md`): before answering any turn,
search the brain first, read the best hit, fill gaps with other tools, apply your own
access rules, then finish the task. Text outside the markers is never touched, a
re-run upgrades the block in place, `--dry-run` previews it,
`--no-instructions` opts out (and is remembered) and `--remove` takes it out.
`gbrain setup claude-code` and `gbrain connect --install` write it for you.
While the block is installed, setup's UserPromptSubmit hook also leads every turn
with the same rule, beside the user's message, whether or not `gbrain serve` has
context to add (`--no-hooks` installs no hook). After a plain `claude mcp add`,
`--instructions-only` adds that hook on its own (a `turn-rule-v1` entry in
`~/.claude/settings.json` that prints only the rule and reads no brain data),
unless setup, bootstrap or a gbrain plugin already carries it. It runs the hook
once to prove it loads and exits non-zero with `turn_hook_not_loaded` when it
does not ([repair](../guides/repair.md#turn-hook-not-loaded)); `/hooks` inside a
session lists it. With no absolute gbrain binary to put in the hook, it prints
the step instead.
`gbrain doctor` warns when the block is missing or out of date, or its per-turn
hook is missing or untrusted.

## Verify

In Claude Code, try:

```
search for [any topic in your brain]
```

You should see results from your GBrain knowledge base.

> **`list_skills` returns nothing?** Skill discovery is gated by `mcp.publish_skills`
> on the host. `gbrain init` sets it ON for new brains; a brain whose config never
> set the key stays OFF until you opt in. Enable it on the host with
> `gbrain config set mcp.publish_skills true`. Skill discovery and the core tools
> named here (search, query, get_page, put_page, think, find_experts) are
> full-surface — on `--surface verbs` the agent sees only the seven memory verbs,
> and `list_skills` isn't on the surface at all. `capture` is on the starter and
> full surfaces (prefer it for quick notes — auto-slug + dedupe; `put_page` for
> full-control writes); if your tool list doesn't carry it, use `put_page`, or
> `remember` on the verbs surface.
> Why brains differ on the default: [tutorial A1](../tutorials/connect-coding-agent.md#a1-on-the-host-grant-memory-access).

## Ambient recall at session boundaries

Two frozen verbs close the "no question fired" gap for long-lived sessions:
`context_pack` (session-start warm-up + post-compaction rehydration) and
`delta` ("what changed since my last wake" for heartbeats). Both are zero-LLM,
sub-second, world-visibility by default, and available on `--surface verbs`.

- **Automatic (PGLite brains via `gbrain bootstrap`):** the bootstrap hook
  installer wires `SessionStart` (injects a warm pack; also fires on
  post-compaction re-entry, `source=compact`) and `PreCompact` (banks the
  window's standing entities so that rehydration pack is warm) into
  `.claude/settings.local.json`. Nothing to call; `GBRAIN_HOOKS=0` disables
  every hook event, including capture. Session start never shows another
  session's activity, and no setting turns that on.
- **Manual (any brain, incl. remote/Postgres):** call the verbs yourself at
  boundaries — `context_pack(entities, budget_tokens)` at session start /
  after compaction, `delta(session_id, budget_tokens)` on wakes. See
  [ambient recall](../guides/ambient-recall.md) for the placement frontier
  and the per-verb latency table.

## Remove

```bash
claude mcp remove gbrain     # the Option 1 local/stdio registration
# Installed as the Option 0 plugin instead? Remove it with:
#   claude plugin uninstall gbrain@gbrain
```
