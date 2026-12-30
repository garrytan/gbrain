# Connect GBrain to OpenClaw

> This page is the MCP-registration reference card. For the full brain install
> — CLI, engine, skills, dream cycle — follow
> [INSTALL_FOR_AGENTS.md](../../INSTALL_FOR_AGENTS.md); the README covers the
> bootstrap and connect paths.

Connect with [Option 2](#option-2-openclaw-mcp-add) (stdio) when the brain runs on
the gateway's machine, or with
[OpenClaw's own MCP client](#remote-brain-openclaws-mcp-client-over-https) when it
runs elsewhere. A plugin that does this with one click in OpenClaw's **Plugins**
page is built but not published yet: see [Option 1](#option-1-the-gbrain-plugin-not-on-clawhub-yet).
A bot that several people DM connects over HTTP as well: see
[One bot for several people, in DMs](#one-bot-for-several-people-in-dms).

## Option 1: the GBrain plugin (not on ClawHub yet)

[`packages/openclaw-plugin`](../../packages/openclaw-plugin/README.md) gives an
OpenClaw agent GBrain without Bun, an API key, a server or a login. It uses the
GBrain on the machine or installs the stable release, creates a local brain when
there is none, and registers the core tools as `gbrain_query`, `gbrain_search`
and so on. It needs OpenClaw 2026.12.18 or newer, and a Mac with Apple silicon or
x86-64 Linux with glibc unless GBrain is already installed.

GBrain has not released it on ClawHub yet, so OpenClaw's Plugins page does not
offer it. Until then, build it from a checkout:

```bash
bun scripts/pack-openclaw-plugin.ts /tmp/gbrain-plugin     # prints the .tgz path
openclaw plugins install npm-pack:<that path> --accept-capabilities   # asks first; a script adds --force
```

Don't install what ClawHub has today: `gbrain` there is an unofficial upload of
an old 0.10.1 build that stops with `plugin manifest requires id`, and
`@gbrain/gbrain` has only a test version of an older design.

Beside an existing setup:

| Already there | What the plugin does |
|---|---|
| An `mcp.servers.gbrain` entry ([Option 2](#option-2-openclaw-mcp-add)) | Leaves GBrain to that entry and registers no tools. `openclaw mcp unset gbrain` and a restart switch to the plugin. |
| `gbrain setup openclaw` | Works with it. |
| Claude Code, Codex or `gbrain serve --http` has the PGLite brain open | Asks that program, only in a chat between the owner and the agent. Elsewhere the agent says the brain is in use. Eight of the tools can't run that way and say so. |
| Private pages are open to local programs (`search.remote_private_pages`, `mcp.stdio_member`) | Answers only in the owner's own chat. |

In a group chat, or when someone else is talking, it never returns a page marked
`visibility: private`. In the owner's own chat such a page is hidden too, unless
the owner sets `search.remote_private_pages` or another program has the brain
open.

## The context-engine plugin

GBrain ships a slim standalone context-engine plugin at
[`plugins/gbrain-context-engine/`](../../plugins/gbrain-context-engine/openclaw.plugin.json)
(3 files, under 2 MB, zero `node_modules` or parent-directory imports) alongside
the repo-root bundle manifest [`openclaw.plugin.json`](../../openclaw.plugin.json).

**Recommended path for OpenClaw `>= 2026.12.4` (`plugins.load.paths`):** point
OpenClaw at `<gbrain-checkout>/plugins/gbrain-context-engine` instead of the
monorepo root. OpenClaw `2026.12.4+` snapshots every directory listed in
`plugins.load.paths` into `plugin-captures/` during Gateway startup — pointing at
the slim directory captures 3 files in tens of milliseconds instead of copying
the full repository checkout, while keeping full runtime parity across PGLite
IPC, Direct Postgres reads (including segmented core pages and configured
schema-pack entity types), hooks, context folding, fail-closed session privacy,
and durable compaction spooling.

Before switching an existing installation from the repo root to
`plugins/gbrain-context-engine`, note two differences from the root bundle:

- **Context-engine only (no `mcpServers` or `skills`):** both manifests share
  the plugin id `gbrain-context-engine`, so OpenClaw loads one or the other. If
  your gateway relied on root `openclaw.plugin.json` for MCP registration or
  bundled skills, register MCP separately via [Option 2](#option-2-openclaw-mcp-add)
  (`openclaw mcp add`) and scaffold skills before replacing the root load path.
- **Direct Postgres compaction extraction defers to sweep:** on Direct Postgres
  the slim plugin spools each compaction window durably to the gateway's local
  corpus (`status: "banked"`, `reason: "sweep_deferred"`) and defers LLM fact
  extraction to `gbrain sweep --once` or `gbrain serve`'s background sweep so
  the standalone bundle carries no AI provider SDKs. Run `gbrain serve` or a
  scheduled `gbrain sweep --once` on the gateway host (or keep the repo-root load path
  if you require inline compact-time extraction without a local sweeper). Root
  `openclaw.plugin.json` stays backward compatible for legacy checkouts and
  skillpack installs (carrying `mcpServers.gbrain` via `.agents/gbrain-launcher
  serve` and bundled skills).

```json
{
  "plugins": {
    "load": {
      "paths": ["/path/to/gbrain/plugins/gbrain-context-engine"]
    },
    "allow": ["gbrain-context-engine"],
    "slots": {
      "contextEngine": "gbrain-context-engine"
    }
  }
}
```

**Say to your agent:** *"Verify my gbrain MCP server is registered via Option 2, then switch my OpenClaw `plugins.load.paths` entry for `gbrain-context-engine` to `plugins/gbrain-context-engine` and restart the gateway."*

To route OpenClaw's context-engine slot through gbrain, two steps, in this order:

1. Install and enable the plugin by its own id, `gbrain-context-engine`
   (the `id` in `openclaw.plugin.json`).
2. Set the slot to the engine id the plugin registers:

   ```
   plugins.slots.contextEngine = gbrain-context-engine
   ```

The current host requires the canonical plugin ID in the slot. The installed
plugin ID is unchanged and `gbrain-context` remains a registry alias for older
integrations, but it is not a slot alias on current hosts: migrate an old
`plugins.slots.contextEngine = gbrain-context` setting to
`gbrain-context-engine`. Setting the slot alone does not install/enable the
plugin. For a legacy host that cannot provide a per-session workspace, set
`plugins.entries.gbrain-context-engine.config.workspaceDir` to an absolute
workspace path; on multi-agent hosts prefer the host-supplied workspace. An
unbound or ambiguous workspace warns and reads no source rather than selecting
an arbitrary agent's memory.

### Context folding and `unfold(id)`

When `plugins.slots.contextEngine` is set to `gbrain-context-engine`, the
plugin owns compaction by default using deterministic context folding. When
OpenClaw triggers compaction, older finished tool outputs outside the last two
tool-calling steps are replaced in a single batch with compact labelled notes
carrying the fold id, tool name,
byte/line size, and first and last lines. Full payloads are kept in a bounded,
owner-only per-session store under `~/.gbrain/context-folds/` (works on both
Postgres and repo-less PGLite brains, survives gateway restarts, and isolates
sessions strictly). The plugin registers the `unfold` tool so the agent can
reopen any retained output on demand (`unfold({ id: "f1" })`, 12,000
characters per call by default; a cut output names the `offset` that reads on,
as in `unfold({ id: "f1", offset: 12000 })`). If folding cannot fit the available token room,
or when manual `/compact` includes custom instructions, compaction falls back
automatically to OpenClaw's built-in summary compactor. It also does when the
stored chat passed `agents.defaults.compaction.maxActiveTranscriptBytes`
(OpenClaw 2026.6.1 to 2026.12.8): folding shortens the prompt, not the stored
chat, so only a summary gets it back under that limit.

**Say to your agent:** *"Reopen folded tool output f1 with unfold and inspect the exact stack trace."*

To disable context folding and delegate every compaction straight to OpenClaw's
runtime compactor, set any of:

- `plugins.entries.gbrain-context-engine.config.contextFolding: false` in `openclaw.json` (optional tuning knobs: `contextFoldingTargetRatio`, `contextFoldingKeepSteps`, `contextFoldingMinChars`, `contextFoldingUnfoldCap`, `contextFoldingDir`)
- `"context_folding": false` in `~/.gbrain/config.json`
- `GBRAIN_CONTEXT_FOLDING=0` in the OpenClaw gateway environment

### Claude keeps its earlier thinking (default)

Claude's thinking is tied to everything that came before it in the request. If
the system prompt or an earlier message changes, Anthropic drops the thinking
after it. So for Claude on OpenClaw's own runner (`openclaw-embedded`), GBrain
adds text to a chat and doesn't move or change what it already added:

- What GBrain has for a question (Live Context, page pointers, checkpoint and
  notices) goes in once, as its own `<gbrain_turn_context>` message in front of
  that question. Every later request carries it again, unchanged and in the same
  place. Live Context and the checkpoint are sent again only when they changed,
  and a page is pointed to again only when its pointer is no longer in the chat.
- The system prompt holds only Core Memory and the memory SDK's text. A later
  addition to Core Memory goes into the chat as an update. The fourth addition,
  and any change that removes something (an edit, a page made private), puts the
  new Core Memory in the system prompt instead, and the earlier thinking is lost
  once.
- These messages live in the gateway's memory and are never written to
  OpenClaw's transcript.
- At each new question, GBrain asks the brain whether every page it pointed to
  may still be shown. A page that is gone, was made private or has another trust
  tier is taken out of the chat with the thinking that followed it. The gateway
  log then says `[gbrain] took N earlier context block(s) out of a running chat`.
  When the brain can't be asked within 2.5 seconds, that text is left out for
  that question only.

This needs no setting and no hook permission. It covers Claude in the default
mode and with `promptCacheMode: "tail_ephemeral"`. `promptCacheMode: "legacy"`
keeps the old layout, where every changed context costs the earlier thinking.

Claude also loses earlier thinking once when Core Memory couldn't be read in
time, when a page is taken out, when a chat is folded or compacted, and when a
chat continues after a gateway restart. After
those, new thinking stays valid. To see how many blocks were lost, look for
`replayed thinking dropped:` in the gateway log.

### Prompt-cache frozen prefix and ephemeral dynamic tail (default for other models)

For models other than Claude, and for Claude outside OpenClaw's own runner, the
default (`tail_ephemeral` mode) works like this: `gbrain-context-engine` keeps
`systemPromptAddition` byte-frozen across turns to maximize provider
prompt-cache hits whenever `before_model_request` is granted, and falls back
directly to `legacy` when `allowModelRequest` is unavailable or if
`before_model_request` degrades at runtime so private context is never written
into stored user transcripts without explicit opt-in (setting
`promptCacheMode: "tail_ephemeral"` explicitly keeps `before_prompt_build`
Layout B fallback). To
opt back into `legacy` mode (placing all context together in
`systemPromptAddition`), set any of:

- `plugins.entries.gbrain-context-engine.config.promptCacheMode: "legacy"` in `openclaw.json`
- `gbrain config set context.prompt_cache_mode legacy` (file plane, `~/.gbrain/config.json`)
- `GBRAIN_PROMPT_CACHE_MODE=legacy` in the gateway environment (highest precedence)

In `tail_ephemeral` mode, settled Core Memory and settled compaction
checkpoints stay byte-frozen in `systemPromptAddition`, while per-turn Live
Context, Retrieval Reflex pointers, dynamic notices, and unsettled checkpoints
ride ephemerally in a `<gbrain_turn_context>` tail:

- **Layout A (`before_model_request`, primary, OpenClaw `>= 2026.12.4`):**
  OpenClaw `>= 2026.12.4` marks `before_model_request` with
  `conversationAccess: true`, so `openclaw.plugin.json` declares
  `contracts.conversationAccess: ["read"]` and existing configs must enable
  **both** `hooks.allowModelRequest: true` and
  `hooks.allowConversationAccess: true` (setting only `allowModelRequest: true`
  without an accepted conversation-access grant causes OpenClaw `2026.12.4+` to
  silently drop `before_model_request` with `hookCount: 0`). Omit
  `allowModelRequest` on older OpenClaw versions (`< 2026.12.4`) whose strict
  `hooks` schema rejects that key.

  ```json
  {
    "plugins": {
      "entries": {
        "gbrain-context-engine": {
          "enabled": true,
          "hooks": {
            "allowModelRequest": true,
            "allowConversationAccess": true
          },
          "config": {
            "promptCacheMode": "tail_ephemeral"
          }
        }
      }
    }
  }
  ```

  The plugin appends the dynamic tail to the outbound provider wire payload on
  every turn and tool-loop step without mutating stored history or tool
  definitions, supporting Google Gemini (`generateContent` and Interactions
  API), Anthropic Messages (strictly after `cache_control`, `tool_result`, and
  media blocks), and OpenAI (Responses API and Chat Completions).
- **Layout B (`before_prompt_build`, explicit-mode fallback):** when
  `tail_ephemeral` is explicitly configured and `allowModelRequest` is not
  granted (or an unrecognized wire shape appears) with
  `allowConversationAccess` enabled, the plugin falls back automatically to
  `before_prompt_build` `{ appendContext }` while gating
  `before_model_request` off so the two hooks never double-inject on the same
  turn. Under the implicit default, `before_prompt_build` is not registered and
  fallback goes directly to `legacy`.
- **Legacy fallback:** on older hosts without either hook, or if neither hook
  fires for a turn, the session degrades automatically to Layout B or `legacy`
  starting from the next turn.

Stateful server-side thread requests (OpenAI Responses without `store: false`
or with `previous_response_id` / `conversation`, or Google Interactions without
`store: false` or with `previous_interaction_id`) skip `before_model_request`
and fall back directly to `legacy` (`systemPromptAddition`, never Layout B
`before_prompt_build`) from the next turn onward so the dynamic tail is never
persisted into a remote provider thread.

Within a single turn, `gbrain-context-engine` memoizes its brain reads on
explicit host turn identifiers (partitioned by brain, source incarnation,
reader scope, surface, session, and same-process withdrawal version;
cross-process withdrawals invalidate across turns via the `v2` core-lane
identity) and reserves the ephemeral tail's estimated token budget before
Context Folding runs.

### Session and room privacy scope (fail-closed)

`gbrain-context-engine` enforces a fail-closed session/room privacy gate on
`assemble()`, `compact()`, and both plugin hooks. Shared groups, channels,
supergroups, threads, relays, webhooks, non-owner senders, non-owner agents,
subagents spawned from non-owner sessions, unverified non-owner DMs, and
unrecognized non-empty session keys never receive owner-brain injection (Live
Context, Core Memory, Retrieval Reflex, notices, or checkpoint manifests) and
never spool transcripts into the owner's corpus. Per-session Context Folding
and `unfold(id)` remain active and isolated on every session.

By default, `ownerAgentIds` is `["main"]`, and non-owner agents, shared
groups/channels/relays/webhooks, unverified DMs, bare custom session keys, and
unverified multi-segment channel keys all fail closed. Owner-brain memory is
enabled for `main`, `agent:<ownerAgentId>:main`, owner-agent `subagent`
(without non-owner spawn lineage) and `cron` sessions, 3-segment local named
owner-agent sessions (`agent:<ownerAgentId>:<slug>` with no channel/shared
keyword), or explicit `ownerSessionPatterns`. Configure under
`plugins.entries.gbrain-context-engine.config`:

- `excludedAgentIds`: array of OpenClaw agent ids completely opted out of
  `gbrain-context-engine` (and `gbrain-skill-resolver` hooks). Placing a
  `.gbrain-context-disabled` sentinel file directly in an agent's
  `workspaceDir` triggers the same gateway-wide opt-out, returning a zero-IPC,
  zero-disk-write pass-through `ContextEngine` (`ownsCompaction: false`) and
  skipping `unfold` tool registration so excluded agents never load
  `openclaw-core.ts` or touch the shared fold store. Its `compact()` calls
  OpenClaw's own compactor, so excluded agents still get summaries
- `ownerAgentIds`: array of agent ids permitted to access the owner brain
  (default `["main"]`)
- `ownerSessionPatterns`: explicit allowlist of glob patterns for owner
  sessions; when non-empty, only matching session keys are eligible (include
  `agent:main:main` if you want main sessions enabled alongside owner DMs; hard
  denies on groups, channels, relays, webhooks, non-owner senders, and
  non-owner spawn lineage always override patterns)
- `strictOwnerScope`: defaults to `false` so legacy pre-key callers omitting
  `sessionKey`, owner crons (`agent:<ownerAgentId>:cron:*`), and 3-segment
  local owner-agent sessions continue working; set `true` to restrict
  owner-brain access strictly to `main`, `agent:<ownerAgentId>:main`,
  host-attested or exact non-wildcard `ownerSessionPatterns` sessions (including
  direct, conversation, local named, and unrecognized session keys), and
  subagents with verified owner parent lineage (wildcard globs like
  `agent:main:subagent:*` or `agent:main:*` never satisfy per-session
  attestation or bypass `strict_subagent_missing_lineage`). Under
  `strictOwnerScope: true`, owner crons require host attestation or an explicit
  cron-scoped entry in `ownerSessionPatterns` (such as `agent:main:cron:*`
  for all owner crons or `agent:main:cron:owner-*` to allow trusted crons
  while excluding untrusted ones; catch-all globs like `agent:main:*` do not
  admit crons, direct/conversation/unrecognized keys, or local named sessions)

The factory also accepts zero arguments from current hosts. Its `assemble`
keeps the current prompt separate from fenced stored transcript history; an
identical trailing legacy user message is already the current turn. The
admitted-turn acknowledgement is stateless and writes nothing. Reflex-only
pointer synthesis leaves returned messages unchanged; the turn acknowledgement
does not automatically capture conversation content (compaction has its own
explicit checkpoint path). Loading the plugin alone is not evidence of model
recall: verify saved-page retrieval after a restarted turn and source isolation
with the intended host. The loopback native test uses a deterministic provider,
so it does not certify paid-model recall or provenance.

## Option 2: `openclaw mcp add`

OpenClaw keeps MCP servers under `mcp.servers` in `~/.openclaw/openclaw.json`
(`openclaw config schema` shows the key path). Register gbrain with the CLI,
then run `gbrain setup openclaw` so a new session knows to use it. While the
gateway is running, add `--no-probe` to the first line; without it OpenClaw
refuses to save the server:

```bash
openclaw mcp add gbrain --command "$(command -v gbrain)" --arg serve --arg --surface --arg full --env GBRAIN_HOME=$HOME
gbrain setup openclaw
```

The second line is not optional. Without it the tools are registered but
nothing tells the agent to use them, and a new session answers from OpenClaw's
own memory and chat history instead (in the [install eval](https://github.com/garrytan/harness-evals/blob/master/docs/benchmarks/2026-11-17-gbrain-install/results/README.md),
11 of the 30 OpenClaw runs without gbrain's install block missed this way).
See [Brain-first instructions](#brain-first-instructions).

Use an absolute `--command` path: the launchd-started gateway's `PATH` does
not include `~/.bun/bin`, so a bare `gbrain` fails to spawn. `--env` is
optional: a PGLite brain needs no `DATABASE_URL`
(`--env DATABASE_URL=postgresql://...` for Postgres), and `GBRAIN_HOME` only
matters when the brain home isn't `~/.gbrain`. `--surface full` lists every tool:
OpenClaw, like Codex, calls `request_tools` and then never calls the tool it
unlocks, so a narrower listing leaves those tools out of reach
([harness-evals#609](https://github.com/garrytan/harness-evals/pull/609)). To keep
the smaller list anyway, use `--arg --surface --arg starter --arg --advertise --arg verbs`
(check `openclaw mcp add --help` for your version's `--arg` spelling). When the
entry already exists on starter, `gbrain setup openclaw` reads `openclaw.json`
(it never runs OpenClaw's CLI) and prints the exact `openclaw mcp set gbrain '<entry>'`
line that replaces it with `--surface full`, keeping its command and env.
When the entry holds anything else (env besides `GBRAIN_HOME` and `GBRAIN_SOURCE`,
or extra arguments), it prints only the flags to change in the file instead, so no
other value is printed or overwritten.

Leave `GBRAIN_SOURCE` unset in the MCP env unless you deliberately want
single-source retrieval: a pin scopes every tool (search, `get_brain_identity`
counts, …) to that one source, and nothing warns on reads.

## Remote brain: OpenClaw's MCP client over HTTPS

When the brain runs on another machine, OpenClaw connects to its MCP endpoint
itself, over streamable HTTP with OAuth. That grant is scoped and revocable on
the brain host, while the stdio route above gives the gateway full local
database access.

```bash
openclaw gateway stop
openclaw mcp add gbrain --url https://<brain-host>/mcp --transport streamable-http --auth oauth
openclaw mcp login gbrain
openclaw mcp doctor gbrain --probe
openclaw gateway start
```

`mcp add`, `login` and `doctor --probe` refuse while the local gateway runs, so
stop it first and start it again after. `openclaw mcp login` runs the browser sign-in (on a headless host it prints a
`--code` command to finish with). OpenClaw registers its client through dynamic
client registration, so the brain owner turns that on and approves the consent
([native OAuth path](../guides/hosted-harness-access.md#native-oauth-path),
[self-service registration](ADMIN.md#self-service-dynamic-registration)). Until
the login succeeds, OpenClaw leaves the server out of agent turns. Publish the
endpoint with `gbrain mcp expose` ([remote MCP](../guides/remote-mcp.md)).

### Or: a thin client's stdio bridge

When OpenClaw should keep a stdio entry, install gbrain on the OpenClaw
machine as a thin client of the brain host and register its `gbrain serve`,
which relays every call to the host with that client's grant (it opens no
local database). On the brain host, `gbrain agent register` with
`--harness openclaw` prints the `init` and `openclaw mcp add` lines with your
client filled in. To keep the secret out of command-line arguments and shell
history on a shared host, store `GBRAIN_REMOTE_CLIENT_SECRET=<client_secret>`
(plain `KEY=VALUE`, no `export` prefix) in `chmod 600 ~/.gbrain/.env` (or
`$GBRAIN_HOME/.gbrain/.env`) and omit `--oauth-client-secret` when running
them on the OpenClaw machine:

```bash
gbrain init --mcp-only --issuer-url https://<brain-host> --mcp-url https://<brain-host>/mcp \
  --oauth-client-id <client_id>
openclaw mcp add gbrain --command "$(command -v gbrain)" --arg serve --arg --surface --arg full
```

`gbrain agent register --harness openclaw` prints the `--oauth-client-secret`
flag form (which writes `oauth_client_secret` to `0600` `config.json`). When
you supply `GBRAIN_REMOTE_CLIENT_SECRET` instead, `init --mcp-only` does not
save it to `config.json` or write `.env`, so keep it in `chmod 600`
`~/.gbrain/.env` (`$GBRAIN_HOME/.gbrain/.env`) or in the persistent MCP server
environment passed to `gbrain serve` (for example via `--env` on
`openclaw mcp add`), not just the one-time registration shell (see
[Storing the OAuth secret](../architecture/topologies.md#storing-the-oauth-secret)).

If gbrain's bundle plugin is installed there, it already registers gbrain:
run only the `init` line. To keep this client apart from another gbrain on
that machine, put `GBRAIN_HOME=<dir>` before the `init` line and add
`--env GBRAIN_HOME=<dir>` to the `mcp add` line. What the bridge relays and
how it reports failures: [stdio bridge](../architecture/thin-client.md#stdio-bridge).

## One bot for several people, in DMs

When one OpenClaw bot answers several people, each in their own DM, each DM can
read only the pages that person may read. The bot speaks to the brain as a
[shared agent](../tutorials/company-brain.md#two-scoping-models-pick-the-one-that-matches-your-shape):
every call carries an `X-Gbrain-On-Behalf-Of` header naming the person, and the
brain answers with that person's view, within the bot's own source grant. On
OpenClaw a small plugin sets the header from the DM's sender through the
[requester-scoped MCP connection resolver](https://docs.openclaw.ai/plugins/sdk-overview/infrastructure)
(`api.registerMcpServerConnectionResolver`). OpenClaw supplies the sender, not
the model, and the header rides on the transport; an audience put in tool
arguments is refused (`on_behalf_of_in_arguments`).

**Say to your agent:** *"Set up my OpenClaw bot so each DM reads only what that
person may read"*, then *"Show what alice-example's DMs can read"* (it runs
`gbrain access check --token openclaw-dm-bot --as alice-example` on the brain host).

**DMs only.** The resolver learns who sent the turn (`requesterSenderId`, with
`messageChannel` and `agentAccountId`), not whether the turn came from a group
or who else is in it. On a group turn the sender's view would be shown to the
whole group. Use this recipe only on a gateway where every conversation has one
person in it: set [`groupPolicy: "disabled"`](https://docs.openclaw.ai/channels/groups)
on each channel and turn `dm.groupEnabled` off on Discord and Slack. Group
audiences are tracked in #8534.

### Before you share a personal brain through the bot

Each DM reads as one member, so anything that relaxes privacy for a single
member relaxes it for every person the bot serves:

- **No private-pages grant on the bot.** Never give its token
  `--private-pages granted-sources`. With it, every mapped person reads every
  `visibility: private` page in the bot's sources, which on a personal brain are
  your own private pages.
- **No private-facts grant on the bot.** Leave its token at
  `--private-facts none`. A DM call that names a person never uses that grant
  (an asserted audience reads world-only facts), so it adds nothing for the
  people the bot serves, and any call that reaches the brain without the header
  would read every fact saved private in the bot's sources.
- **Host hatches off.** `GBRAIN_REMOTE_PRIVATE_PAGES` and
  `search.remote_private_pages` apply to every remote caller on the host, this
  bot included. Leave both unset while the bot runs.
- **A dedicated token bound to no member.** Make a new token for the bot. Don't
  reuse your own agent's token or bind the bot's token to your member: your DMs
  through the bot then read like anyone else's, and your own agent keeps your
  full view.
- **Pages only you should read name you as their reader.** Today `access:
  private` and `visibility: private` hide a page from this bot. Clearing those
  labels, by hand or in bulk with `gbrain repair private-labels`, makes the
  pages readable in every DM and by `guest`. Before you clear them, give the
  pages you want to keep to yourself `readable_by: [<your member>]` or a folder
  rule (`gbrain access rule add --prefix <folder>/ --readers <your member>`).

`gbrain access check --token openclaw-dm-bot --as <member>` must show
`Private pages: none` for the bot.

### Keep the gateway's people apart too

The header separates the brain's answers. The rest of the gateway has to keep
people apart as well
([OpenClaw's trust model](https://docs.openclaw.ai/gateway/security/trust-model)
treats one gateway as one trust boundary, so people who must not trust each
other need separate gateways):

- [`session.dmScope: "per-channel-peer"`](https://docs.openclaw.ai/concepts/session)
  (`per-account-channel-peer` with several accounts on one channel). The default,
  `main`, puts every DM in one session, so one person's brain results land in
  the next person's context.
- `tools.sessions.visibility: "self"`, so session tools can't read another
  person's DM transcript.
- No shell or file tools for this agent on the gateway host: commands there
  inherit the gateway's environment, which holds the bot's token, and a local
  `gbrain` or database URL reads every page.
- Leave the `gbrain-context-engine` slot unset for this bot. It reads through
  the host's own brain connection, not the bot's token.

### On the brain host

Run `gbrain serve --http` ([deploy guide](DEPLOY.md)). Add each person as a
member, make a read-only token for the bot, and list whom it may act for: each
person's member id, plus `guest` for senders who have none. Never `*`.

```bash
gbrain access member add alice-example
gbrain access member add bob-example
gbrain auth create openclaw-dm-bot --scopes read     # prints the token once
gbrain auth rescope --token openclaw-dm-bot --sources <source-id> --may-act-for alice-example,bob-example,guest
gbrain access check --token openclaw-dm-bot --as alice-example
```

**Keep the token read-only.** An audience limits which existing pages a write
can reach, not where a new page lands. A write-capable token keeps its own
write grant whatever the header says, so a page made in one DM outside a ruled
folder (a new top-level page, a `capture` into `inbox/`) is read by everyone
the source admits, `guest` included, unless the write names `readable_by`,
which is the model's choice and not a fence. If the bot has to write for people
who must not affect each other's data, register one client per person with
`--bound-slug-prefixes <their folder>/`
([Model B](../tutorials/company-brain.md#two-scoping-models-pick-the-one-that-matches-your-shape));
the resolver can return each sender's own credential.

### On the OpenClaw host

Put the token in the gateway's environment as `GBRAIN_DM_BOT_TOKEN`, never in
`openclaw.json`. Declare the server by URL alone. This replaces Option 2's stdio
entry, and an `mcp.servers` entry also takes the place of the bundle plugin's
server of the same name:

```bash
openclaw mcp set gbrain '{"url":"https://brain.example.com/mcp","transport":"streamable-http"}'
```

Then write the plugin, a directory `gbrain-dm-audience` with three files.

`package.json`:

```json
{ "name": "gbrain-dm-audience", "version": "1.0.0", "private": true, "type": "module", "openclaw": { "extensions": ["./index.js"] } }
```

`openclaw.plugin.json`:

```json
{
  "id": "gbrain-dm-audience",
  "name": "GBrain DM audience",
  "description": "Names each DM's sender to gbrain as X-Gbrain-On-Behalf-Of",
  "configSchema": {
    "type": "object",
    "additionalProperties": false,
    "properties": {
      "url": { "type": "string" },
      "members": { "type": "object", "additionalProperties": { "type": "string" } }
    }
  }
}
```

`index.js`:

```js
export default {
  id: 'gbrain-dm-audience',
  name: 'GBrain DM audience',
  description: "Names each DM's sender to gbrain as X-Gbrain-On-Behalf-Of",
  register(api) {
    const { url, members = {} } = api.pluginConfig ?? {};
    api.registerMcpServerConnectionResolver({
      serverName: 'gbrain',
      resolve(ctx) {
        const token = process.env.GBRAIN_DM_BOT_TOKEN;
        if (!url || !token || !ctx.requesterSenderId) return null;
        const sender = `${ctx.messageChannel ?? ''}:${ctx.requesterSenderId}`;
        const audience = Object.hasOwn(members, sender) ? members[sender] : 'guest';
        return { url, headers: { Authorization: `Bearer ${token}`, 'X-Gbrain-On-Behalf-Of': audience } };
      },
    });
  },
};
```

Install and enable it, map each sender to a member, and restart the gateway.
A sender key is `<messageChannel>:<requesterSenderId>` as OpenClaw passes them.
Map only ids the channel authenticates, such as numeric user ids, never display
names or nicknames.

```bash
openclaw plugins install --link ./gbrain-dm-audience --force --accept-capabilities
openclaw plugins enable gbrain-dm-audience
openclaw config set plugins.entries.gbrain-dm-audience.config '{"url":"https://brain.example.com/mcp","members":{"telegram:<sender id>":"alice-example"}}' --strict-json
```

### What each DM gets

- A mapped sender reads as their member: the pages every member may read, plus
  pages whose `readable_by` or folder rule lists them, within the bot's sources.
- An unmapped sender reads as `guest`: no restricted page and no private page.
  To give unmapped senders no brain at all, return `null` from `resolve` when
  `members` has no entry for the sender.
- A mapped member outside `--may-act-for` is refused
  (`on_behalf_of_not_permitted`), and one that names no enabled member is refused
  (`on_behalf_of_unknown_member`); nothing is read either way
  ([shared-agent refusals](../guides/write-refusals.md#shared-agent-refusals)).
- Runs without a trusted sender (cron, heartbeat, subagents) get no gbrain
  server from the resolver. Scheduled jobs that use the
  [wrapper below](#scheduled-jobs-and-workspace-scripts) read as the brain
  owner, so never send their output to someone's DM.

To stop the bot reading for someone, take them out of `--may-act-for`. gbrain
reads that list on every call; OpenClaw may keep a resolved connection for a
few minutes. To check from a DM, ask the bot to call `whoami`: its
`access.applied` names the audience the call read as, and `relaxation` must
read `none`.

## Brain-first instructions

Registering the server only makes the tools available. Agents seldom call a
brain nobody told them about, so finish either option with the primary route,
the per-turn rule:

```bash
gbrain setup openclaw   # --dry-run previews; --workspace <dir> picks the agent
```

It writes one short marked block into the workspace `AGENTS.md` (from
`OPENCLAW_CONFIG_PATH` or `~/.openclaw/openclaw.json`: a sole agent's
workspace, else `agents.defaults.workspace`, else `~/.openclaw/workspace`; with
several agents, pass `--workspace`; with `OPENCLAW_HOME` set, `~/.openclaw`
means `$OPENCLAW_HOME/.openclaw`, as it does for OpenClaw). Text outside the markers is never touched,
a re-run upgrades the block in place, `--no-instructions` opts out and is
remembered, and `--remove` takes it out. A thin-client install puts the same
block at the top of `GBRAIN-INSTRUCTIONS.md`.

A rule in `AGENTS.md` reaches the system prompt only, so setup also puts it next
to every user turn with a hook-only OpenClaw plugin, `gbrain-turn-rule`: its
`before_prompt_build` handler returns the rule as `prependContext` (without its
closing "answer" sentence on heartbeat, cron and exec-completion turns). The plugin is
self-contained (the rule text is in its code; it reads and calls nothing) and
lives in `<OpenClaw state dir>/gbrain/gbrain-turn-rule`. Setup installs it with
OpenClaw's own CLI:

```bash
openclaw plugins install --link <state dir>/gbrain/gbrain-turn-rule --force --accept-capabilities
openclaw plugins enable gbrain-turn-rule
openclaw config set plugins.entries.gbrain-turn-rule.hooks.allowConversationAccess true
```

OpenClaw requires `allowConversationAccess` before a non-bundled plugin's
`before_prompt_build` runs. With no `openclaw` on PATH, setup writes the plugin
and prints those commands to run on the OpenClaw host; restart a running gateway
afterwards. `--no-instructions` and `--remove` uninstall the plugin and delete
its directory. A re-run after an upgrade rewrites the plugin with the new text.
When the state directory or the plugin folder is reached through a symlink,
setup gives OpenClaw the resolved real path and folds duplicate
`plugins.load.paths` entries for gbrain's own plugins into one instead of
adding another alias on each run; an uninstall then removes only the symlink,
never the folder it points to.
Every agent on the gateway gets the plugin's rule, so a `--workspace` run leaves
it when it would name another server and `--no-instructions` there keeps it.

OpenClaw lists no gbrain tool after `openclaw mcp set`: on the Tool Search
surface the model reaches them only through `tool_search`, whose results it
frames as external data, loads the schema with `tool_describe`, and calls one
with `dispatch_action` (OpenClaw has no `tool_call` tool). On a Code Mode run
(`tools.codeMode`), `tool_search`, `tool_describe`, and `dispatch_action` are
not model-visible and MCP tools are reached inside `exec` through
`catalog.search` and `MCP.<server>`. Because setup cannot know which surface a
run gets, the rule names the tools (`recall`, `entity`, `search`, `query`) and
both routes.
With `openclaw` on PATH, setup runs
`openclaw plugins inspect gbrain-turn-rule --runtime --json` and exits non-zero
with `turn_hook_not_loaded` unless the plugin shows as loaded with
`before_prompt_build` ([repair](../guides/repair.md#turn-hook-not-loaded)).

## Skills (fallback)

`gbrain skillpack scaffold --harness openclaw` adds gbrain's skills to the
workspace. OpenClaw lists them in its prompt, but in harness-evals a listed
skill was followed on 1-3% of turns against 97-100% for the per-turn rule, so
install skills beside the rule, never instead of it. OpenClaw serves a skill
only whole: a SKILL.md larger than one read (64,000 characters on a model with
200k+ context, 32,000 at 100k-200k, 16,000 below, a 32,768-byte page when the
context window is unknown) gets "cannot be partially served" and nothing else.
Every SKILL.md gbrain installs for OpenClaw is at most 32,000 bytes
(`test/openclaw-route.test.ts`), so it loads on any model with 100k+ context
and when the window is unknown; on smaller models the 16,000-character cap
applies and the larger skills do not load.

### Install Retrieval Reflex when the workspace is inside a Git repo

`gbrain integrations install` expects `--target` to be the host checkout root
that contains `.git`. If your OpenClaw workspace and its `AGENTS.md` live in a
subdirectory (for example, a checkout at `~/.openclaw` with the workspace at
`~/.openclaw/workspace`), passing the workspace directory fails with `target has no .git`.

Find the checkout root and preview the install first:

```bash
workspace="$HOME/.openclaw/workspace"  # Adjust to your OpenClaw workspace.
host_repo="$(git -C "$workspace" rev-parse --show-toplevel)"
gbrain integrations install retrieval-reflex --target "$host_repo" --dry-run
```

Confirm the displayed target is the intended checkout, then re-run without
`--dry-run`. The installer copies `skills/retrieval-reflex/SKILL.md` under
`$host_repo`. OpenClaw loads `$host_repo/skills` automatically when
`$host_repo` is `~/.openclaw` (its managed skills directory); if your checkout
root is elsewhere, add `$host_repo/skills` to `skills.load.extraDirs` in
`openclaw.json` so OpenClaw can load the skill.

The installer only looks for resolver files at the checkout root and under its
`skills/` directory, not inside a nested workspace. If the workspace
`AGENTS.md` still has no Retrieval Reflex row afterwards, copy the marked block
from the file the installer updated, or paste the row printed after
`add these rows manually` into the workspace `AGENTS.md` between these markers:

```markdown
<!-- gbrain:retrieval-reflex:resolver-rows -->
- <paste the printed retrieval-reflex row here>
<!-- /gbrain:retrieval-reflex:resolver-rows -->
```

## Scheduled jobs and workspace scripts

OpenClaw cron jobs, workspace scripts and hooks run with another `HOME` and
environment than the gateway's MCP server. Route every one of them through a
single wrapper that sets `GBRAIN_HOME`, loads the brain's env file and runs the
installed `gbrain` by absolute path; log its stderr and check its exit code
([the wrapper and its rules](../guides/cron-schedule.md#calling-gbrain-unattended)).
On a managed brain, scripts commit the files they write with
`gbrain git commit-push -- <paths>` (never plain `git commit`); a scheduled
`gbrain sources refresh <id>`
keeps it current
([scripts and the managed checkout](../guides/shared-checkout-git.md#scripts-and-the-managed-checkout)).

## Have gbrain report back to this chat

When the brain owner has turned on [reporting back](../guides/wakeshift.md)
(`gbrain wakeshift enable` on the brain host), gbrain can wake an OpenClaw
session when a job, a pending write or a cron run it watches finishes. OpenClaw
needs Wakeshift's own plugin for that. Where the gateway runs (in its container,
if it's in one):

```bash
gbrain setup openclaw --wakeshift
```

It asks for consent, then runs OpenClaw's installer for the pinned
`@wakeshift/openclaw@1.4.31` (`openclaw plugins install npm:@wakeshift/openclaw@1.4.31 --force --accept-capabilities`,
then `openclaw plugins enable wakeshift --accept-capabilities`) and checks that
the plugin loads. The plugin turns on OpenClaw's hooks endpoint with its own
token. On a gateway that listens beyond this computer, setup prints
Wakeshift's question about that endpoint; agreeing is yours to do
(`openclaw config set plugins.entries.wakeshift.config.allowNetworkHooks true --strict-json`),
and gbrain never sets it. The session shows a note starting `Wakeshift: connected`
after its first watch. `gbrain doctor` warns when the installed plugin is not
the pinned version. Remove it with
`openclaw wakeshift reset && openclaw plugins uninstall wakeshift --force`.

## Verify

`openclaw mcp list` should show `gbrain`. Then start an agent turn and ask it
to use the brain:

```
Call get_brain_identity, then search my brain for [topic].
```

If the tools respond, the wiring works. `list_skills` shows everything the
brain can do (gated by `mcp.publish_skills` on the host).

## Remove

Delete `mcp.servers.gbrain` from `~/.openclaw/openclaw.json` (or run
`openclaw mcp remove gbrain` if your version has it), or uninstall the bundle
plugin.
