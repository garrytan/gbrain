# Connect GBrain to Antigravity

> This page is the MCP-registration reference for the Antigravity CLI (`agy`).
> For the full brain install — CLI, engine, skills, dream cycle — follow
> [INSTALL_FOR_AGENTS.md](../../INSTALL_FOR_AGENTS.md) first; this page wires
> the finished brain into Antigravity over stdio MCP.

Antigravity spawns `gbrain serve` as a local stdio subprocess. No server, no
tunnel, no token needed. Works with both PGLite and Supabase engines.

## Register (recommended)

```bash
gbrain setup antigravity        # a release binary: ~/.local/bin/gbrain setup antigravity
```

Setup does three things:

1. It registers gbrain through Antigravity's own CLI: it runs `agy mcp add`
   and reads the entry back from `~/.gemini/config/mcp_config.json`. Setup
   finds `agy` on PATH (macOS/Linux; on Windows, register by hand with the
   command below); without `agy`, setup prints the `agy mcp add` command to
   run where the CLI is installed.
2. It writes the brain-first block into Antigravity's global rules,
   `~/.gemini/GEMINI.md`. Text outside the markers is never touched.
3. It adds a self-contained `PreInvocation` hook (`gbrain-turn-rule`) to
   `~/.gemini/config/hooks.json` that injects the brain-first rule once at the
   start of each user turn (`invocationNum: 0`) and stays silent on tool-loop
   invocations (`invocationNum >= 1`). Other hooks in `hooks.json` are never
   touched. Pass `--no-hooks` (or `GBRAIN_HOOKS=0`) to skip the hook; inspect
   active hooks inside a session with `/hooks`.

An `mcpServers.gbrain` entry setup did not write (a hosted URL, say) is left
alone; pass `--name <other>` to register gbrain beside it. `--dry-run`
previews, `--remove` runs `agy mcp remove gbrain` and takes the block out, and
`--instructions-only` manages the block alone. A rerun updates gbrain's own
entry and keeps its member binding (`--stdio-member`), its existing surface
(including a bare `serve`), and — when `GBRAIN_HOME` is unset — the brain it
already points at. `gbrain config set mcp.default_surface_antigravity
core|starter|full` overrides the default profile for new installs. An entry of
gbrain's that carries other settings, or environment variables beyond
`GBRAIN_HOME`, is left alone too (setup says which). A failed registration
exits 1. Then start a new `agy` session.

### Register by hand

```bash
agy mcp add gbrain -- $(which gbrain) serve --surface starter --advertise verbs
```

With a release binary, put `~/.local/bin/gbrain` in place of `$(which gbrain)`.
The tool list shows the seven memory verbs (`recall`, `remember`, `entity`, …),
`correct` and `request_tools`; every other operation on the `starter` surface
stays callable, and `request_tools` lists it and returns its schema. Drop
`--advertise verbs` to list every operation. Flags of `agy mcp add`
(`--env KEY=value`) go before the name.

## Verify

```bash
agy mcp list        # gbrain  stdio  enabled  …/gbrain serve …
```

`agy` has no `mcp test`: the handshake happens when a session starts. In a
session, ask for a gbrain search and approve the tool call.

## Permissions

Antigravity asks before each MCP tool call, and print mode (`agy -p`) cannot
ask, so it denies the call. To let gbrain's tools run without a prompt, add an
allow rule to `~/.gemini/antigravity-cli/settings.json`; setup does not write
this file:

```json
{ "permissions": { "allow": ["mcp(gbrain/*)"] } }
```

## What was observed

Checked against agy 1.5.16 on macOS (2026-12-07): `agy mcp add` asks nothing,
replaces an entry of the same name, and writes
`{ "mcpServers": { "<name>": { "command", "args", "env", "disabled" } } }`;
an HTTP server is stored with `serverUrl`. Antigravity lazy-loads MCP tools by
default, supports `notifications/tools/list_changed`, and allows direct
`call_mcp_tool` calls to callable `starter` tools such as `search` under
`--surface starter --advertise verbs`. Global rules load from
`~/.gemini/GEMINI.md`, and global hooks load from `~/.gemini/config/hooks.json`
where `PreInvocation` fires with `invocationNum: 0` at the start of each user
turn (resetting on follow-up turns) and accepts `injectSteps` with
`systemMessage`.
