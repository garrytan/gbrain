# GBrain for Grok Bot

Give Grok Bot durable, inspectable memory. The recommended shape runs the
brain on **your own computer**, publishes it over MCP with
`gbrain mcp expose --funnel`, grants the Bot a `memory-writer` client, and
installs the thin GBrain CLI inside the Bot; the Bot then saves the generated
memory instructions as a native skill. If you have no always-on machine,
install GBrain locally in `/workspace/gbrain` on the Bot computer instead.

Durable preferences can be shared; local harness configuration cannot. Read
[memory boundaries](memory-boundaries.md) for provider text disclosure, remote
graph maintenance, and full-backup limits before enabling capabilities.

**Say to your agent:** *"connect grok bot to my brain"* — *"use my brain over
mcp"*. On your computer, the `remote-mcp` skill publishes and grants; inside
the Bot, the paste-in prompt below installs the connection.

This guide covers two paths: **grok.com's custom connector**, tested end to end
on 2026-11-24, and the **Grok Bot personal agent**, whose native connection is
untested and keeps the thin-CLI path. The `grok` coding CLI has a
separate [Grok Build guide](../mcp/GROK.md). A Grok API key configures a model
provider; it does not install memory in Grok Bot.

## Choose your path

| Your situation | Use |
| --- | --- |
| You use Grok on grok.com and your brain runs on your computer | [Add a custom connector](#grok-on-grokcom-add-a-custom-connector-tested-2026-11-24): your `/mcp` URL, Grok registers itself, you approve it in your own browser. Tested 2026-11-24 on the web app only |
| You have (or can run) GBrain on your own computer — recommended for Grok Bot | [Publish it over MCP](remote-mcp.md) with `gbrain mcp expose --funnel` (Funnel, because the Bot runs in the vendor's cloud, not on your tailnet), grant the Bot a client, then install the thin CLI inside the Bot ([hosted harness access](hosted-harness-access.md), adapter `grok-bot`). Memory lives where you can back it up and inspect it. |
| Already have a hosted GBrain elsewhere (cloud host, team brain) | Same client-side steps: [hosted harness access](hosted-harness-access.md), adapter `grok-bot`; choose the thin CLI for the complete remote command path |
| No always-on machine; want a brain that stays online | Hosted GBrain at [gbrain.io](https://gbrain.io/?ref=grok-bot), then connect the Bot with the connection details gbrain.io gives you |
| No always-on machine; want memory inside your Bot only | [Local setup](#alternative-install-gbrain-inside-the-bot) below; no model API key needed for the first fact/recall test |
| Want to keep the connection tailnet-only | Joining the Bot's runtime to your tailnet (userspace `tailscaled` with an ephemeral auth key) is possible in principle; it is advanced, not automated by gbrain, and unverified against a real Bot |
| Want a native Grok Bot MCP plugin | Native plugin authentication is unverified and release-gated; use the supported thin CLI path until an actual Bot pilot establishes the native connection |
| No live connection; just want Grok to know you | Copy your profile into Grok's Custom Instructions with `gbrain profile export --for grok`, and bring Grok's back with `gbrain profile import --from grok` ([paste into ChatGPT or Grok](profile.md#paste-into-chatgpt-or-grok), [presets](profile.md#presets)) |

## Grok on grok.com: add a custom connector (tested 2026-11-24)

This path was run end to end on 2026-11-24 against gbrain 0.60.768.0, with a
scratch keyless brain on the owner's own computer. It covers grok.com's web app
only: the Grok Bot runtime and reconnecting an existing connection were not
tested, so those keep the CLI path below.

1. On the computer that holds the brain, publish it with self-registration on:

   ```bash
   gbrain mcp expose --funnel --enable-dcr
   ```

   Funnel, because grok.com reaches your brain from the internet. `--enable-dcr`
   lets Grok register itself; every registration still waits for your approval.
2. On grok.com, open Connect Apps, choose **Add a custom connector**, and fill
   the **Add MCP Server** form: a name such as `GBrain` and your brain's
   `/mcp` URL as the Server URL. Leave the header row empty.
3. Grok registers itself and opens a popup on your brain's owner login page.
   Approve it from your own browser as in
   [approve a connector from your own browser](../mcp/ADMIN.md#approve-a-connector-from-your-own-browser):
   the client is named `Grok`, its redirect is
   `https://grok.com/connectors-oauth-exchange-code/`, and it asks for read and
   write. The connector then shows Connected.
4. In a fresh chat that doesn't mention GBrain, ask about something you saved.
   In the test, Grok searched its own memory and the web first, then called the
   connector and answered with the saved fact.

Measured with an agent driving the browser: about 2 minutes from Add to the
login page, 2 minutes for the owner approval, and 2.5 minutes for the recall. A
person needs about a minute of clicks plus the owner sign-in. To disconnect,
remove the connector in Grok and revoke the client on your brain's Agents page.

## Recommended: your brain on your computer, reached over MCP

On the computer that holds the brain:

```bash
gbrain mcp expose --funnel                      # consent prompt, Tailscale install/login if needed, service, URL
gbrain mcp grant bot-example --harness grok-bot --profile memory-writer --source default \
  --url https://your-machine.your-tailnet.ts.net/mcp \
  --admin-token-file ~/.gbrain/serve/admin-token \
  --credentials-out /private/bot-example.json
```

Move `/private/bot-example.json` to the Bot computer through a private file
channel (never paste it into the chat), then paste this into your Bot:

```text
Connect this Bot to my existing GBrain over MCP. Read:
https://raw.githubusercontent.com/garrytan/gbrain/master/docs/guides/grok-bot.md
and its linked hosted-access guide.

The brain is published at https://your-machine.your-tailnet.ts.net/mcp and my
private credential file is at /private/bot-example.json on this computer.
Install the GBrain CLI runtime outside /workspace/gbrain (for example with
`bun install -g github:garrytan/gbrain#stable` or under /workspace/gbrain-runtime)
so /workspace/gbrain holds only GBrain-managed thin-client state. Then run:
gbrain connect https://your-machine.your-tailnet.ts.net/mcp --harness grok-bot
--credentials-file /private/bot-example.json --root /workspace/gbrain --install.
(Re-running with the same client and URL is idempotent; rotating to a new client
or URL on an existing managed root uses --replace.) Use the generated absolute
/workspace/gbrain/bin/gbrain launcher for every memory command. Keep secrets out
of chat and command output.

Show me the post-install launcher verification result from `gbrain connect`,
run `/workspace/gbrain/bin/gbrain doctor --json` (or `gbrain mcp verify
--credentials-file /private/bot-example.json`) for full diagnostics, and save
the generated /workspace/gbrain/GBRAIN-INSTRUCTIONS.md as a private native skill
(or install public remote skills into <workflows-dir>). Keep your current
identity and other instructions. Then remember a harmless randomized test fact
with provenance, recall it in a fresh conversation, and tell me which native
steps remain unverified.
```

The Bot's memory now lives on your machine: back it up, inspect it, and
revoke the Bot's client on the host whenever it should stop. `gbrain mcp
expose --status` on your computer re-checks the service and the public URL.

Non-loopback hosted endpoints must use HTTPS (such as `https://brain.example/mcp`
or a Tailscale Funnel URL from `gbrain mcp expose --funnel`). Thin-client
connections authenticate exclusively with OAuth 2.1 `client_credentials`
provisioned via `gbrain mcp grant --harness grok-bot --credentials-out <file>`.

### Launcher isolation, idempotency, and `--replace`

- **Keep runtime and `--root` separate.** Installing GBrain packages directly
  into `/workspace/gbrain` causes a `configuration_conflict` on first
  `gbrain connect --root /workspace/gbrain --install`. Keep the CLI binary
  global (`bun install -g`) or under `/workspace/gbrain-runtime` so
  `/workspace/gbrain` holds only `bin/gbrain`, `.gbrain/`, and
  `GBRAIN-INSTRUCTIONS.md`.
- **Zero `~/.gbrain` writes and safe relative paths.** `/workspace/gbrain/bin/gbrain`
  strips inherited `GBRAIN_*` and provider environment variables, pins
  `GBRAIN_HOME=/workspace/gbrain`, keeps `cd /workspace/gbrain` so a caller
  directory's `.env` can never redirect state back to `~/.gbrain`, and exports
  `GBRAIN_CALLER_CWD` so relative file arguments (`--file`, `publish`,
  `check-backlinks`) still resolve from the caller's working directory.
- **Bounded post-install verification.** `gbrain connect ... --install` runs
  `/workspace/gbrain/bin/gbrain whoami --json` through the installed launcher
  by default (`--timeout-ms` bounds it; `--no-verify` opts out for offline
  staging). It checks transport and identity without failing installation on
  corpus hygiene checks such as `orphan_ratio`.
- **Safe credential or host rotation (`--replace`).** Re-running with the same
  `(client_id, mcp_url, root)` (including a rotated `client_secret`) is
  idempotent. Switching an existing managed root to a new `client_id` or
  `mcp_url` requires `--replace`: it verifies owned-file SHA-256 hashes,
  verifies the candidate credential before overwriting, rolls back atomically on
  failure, clears `$GBRAIN_HOME/.gbrain/recall-cursors/` and prior-principal
  owned `shared-skills/` state, and prints the host revoke command for the old
  client. It never converts a local database or overwrites edited files.

### Troubleshoot calls from the Bot

- **Check the connection from the Bot.** Run `whoami --json` or `doctor --json`
  (including the `whoami_capabilities` check) through the generated launcher to
  check the client, sources, and available operations. A platform connector's
  Connected badge, missing tool namespace, or trust refusal for the current turn
  isn't a GBrain server response.
- **Keep the CLI result intact.** Capture stdout and stderr separately and
  save the CLI's exit status before parsing JSON. Don't pipe `2>&1` into a JSON
  parser. Check each command's `--help`; don't assume every command takes
  `--json`. If your helper closes stdin, pass the Markdown to
  `put <slug> --content "$markdown"` as an argument instead of redirecting it.
- **Check a lost write reply before retrying.** For `put`, keep the UUID you
  passed as `--request-id`. Use the same launcher to run
  `write-request -- <request-id>`. If it's pending, wait; if it committed,
  read the page back. If there is no receipt and you've confirmed nothing was
  written, retry the same write with the same request ID.

## Alternative: install GBrain inside the Bot

Use this when no computer of yours can stay online. Paste this into your Bot:

```text
Set up GBrain as my durable local memory. Read:
https://raw.githubusercontent.com/garrytan/gbrain/master/docs/guides/grok-bot.md
and its linked in-agent setup guide.

Use /workspace/gbrain on the Grok Bot cloud computer. First inspect that path
and reuse an existing matching installation; do not replace existing state.
Run the shipped setup helper with --harness grok-bot. Use the generated absolute
/workspace/gbrain/bin/gbrain launcher for every memory command.

Start with keyless fact memory. Show me the search-mode matrix printed by init
and confirm my choice. Keep bulk capture and paid maintenance opt-in.
Save the generated memory instructions as a private native skill and enable it
for this Bot. Keep your current identity and other instructions.

Save a harmless randomized test fact with provenance, recall it through a
separate command, then help me test it in a fresh conversation. Show the actual
GBrain result and root used. Tell me which native setup steps remain unverified.
```

The exact shell commands, generated files, first test, repair, and recovery
procedure are in [Install GBrain inside a personal agent](in-agent-setup.md).
The rest of this guide's local-installation sections apply to this path.

## One shared brain for your Bots

Grok documents one account-wide cloud computer: files, browser sessions, and
command-line credentials are shared. It names `/workspace` for durable files
and treats manually installed packages as replaceable. Use one root and its
repair helper across Bots; separate Bot names or GBrain sources do not create
a privacy boundary on that computer. A shared GBrain client doesn't isolate
Bot personas or prove which Bot made a call.
[Grok Bot computer documentation](https://docs.x.ai/grok-bot/computer-and-apps)
(updated August 11, 2026; checked September 9, 2026).

Give each Bot the same absolute launcher. Keep memory calls finite and serialize
them when possible. If another Bot is using PGLite, retry after it finishes;
never remove the live database lock. Designate one Bot to own optional scheduled
maintenance so several Bots do not create duplicate routines.

## Attach the memory skill

Ask the Bot to save the memory instructions as a private skill —
`/workspace/gbrain/GBRAIN-INSTRUCTIONS.md` for a connection to your published
brain, `/workspace/gbrain/instructions/gbrain-skill.md` for a local
installation. Grok's
documented controls are **Settings → Plugins → Yours** to enable a private
skill for a Bot, and `/` in the composer to select it. Enable it for every Bot
that should use this installation. GBrain does not assume that Grok Bot reads
`AGENTS.md` automatically.
[Grok Bot skills and routines](https://docs.x.ai/grok-bot/skills-routines-and-automations)
(updated August 11, 2026; checked September 9, 2026).

Test the skill explicitly first. Then start a new conversation and ask for the
randomized phrase without supplying it. Inspect the CLI call and returned
provenance. Also ask a second Bot to recall it after enabling the same skill.
This establishes use of the shared GBrain database rather than relying on an
answer the app may have retained elsewhere.

## Three useful things to try

- **A continuing project:** “Recall our project-example decisions, then help me
  choose the next step. Remember today's decision and its rationale.”
- **A preference across Bots:** “Remember that my meeting brief should start
  with the decision needed.” Ask a different enabled Bot to prepare the next
  brief and inspect its recall.
- **A connected-service workflow:** “Use your existing calendar and email
  plugins for tomorrow's meeting brief. Save only the commitments I explicitly
  ask you to keep, with links and dates.” Use Grok's normal plugin permissions;
  GBrain does not need those services' credentials to store the selected facts.

For corrections, recall the old fact, retire its ID, save the corrected fact
with provenance, and verify active recall. For deletion, use the returned fact
ID with `forget`; retained history and older backups need separate consideration.
See the [worked round trip](in-agent-setup.md#3-prove-the-first-memory-round-trip).

## Have gbrain report back to this chat

When the brain owner has turned on [reporting back](wakeshift.md)
(`gbrain wakeshift enable` on the brain host), the Bot can ask to be woken when
a long job finishes instead of polling. Through the thin CLI:
`<launcher> wakeshift watch job <id> --harness grok-bot` (also `watch write
<request_id>` and `watch cron <name>`). It calls the brain's `watch_job` over
MCP; Wakeshift's instructions, when it sends any, are the last line of output.
Wakeshift wakes Grok Bot only while it waits for events in the foreground;
otherwise the wake arrives with its next gbrain call. Without Wakeshift, wait
with `<launcher> jobs wait <id>`.

## Local installation maintenance and recovery

These steps apply when GBrain runs inside the Bot. For a hosted connection,
use `<ROOT>/GBRAIN-INSTRUCTIONS.md` and the
[hosted runtime repair procedure](hosted-harness-access.md#maintenance-removal-and-troubleshooting).

After a successful manual run, optionally ask one Bot to turn
`instructions/maintenance.md` into a native routine. Reuse the receipt's stable
routine identifier, select the schedule and time zone, and inspect its test run.
Grok documents native routines and their run history, but GBrain does not create
one automatically.
[Grok Bot routine controls](https://docs.x.ai/grok-bot/skills-routines-and-automations).

Use [full database backups](in-agent-setup.md#6-back-up-the-complete-local-database)
and an explicitly chosen protected off-VM copy. If packages disappear after a
computer update, run `bash /workspace/gbrain/bin/gbrain-setup`. If durable state
is lost, [restore into a new root](in-agent-setup.md#7-restore-into-a-new-root),
repair its launcher, verify memory, and reattach the skill and routine. Do not
reinitialize the old path to make an error disappear.

To stop, pause the native routine and disable the skill. Preserve the root and
backup until you deliberately choose to delete the data. For hosted access,
also revoke that Bot installation's grant on the host.

## Acceptance checklist and limits

The local installer and recovery path have hermetic repository tests. **An
actual Grok Bot account has not been used to verify this integration.** The
Tailscale publish path (`gbrain mcp expose`) has repository tests with a fake
Tailscale runner; a real tailnet, a real Funnel endpoint reached from a Bot,
and the Bot's native skill activation are separate observed steps. Before
calling your installation complete, check:

- For the published-brain path: `gbrain mcp expose --status` verifies on your
  computer and `gbrain mcp verify --credentials-file <handoff-file>` passes its
  server checks from inside the Bot.
- The launcher writes, recalls, corrects, and forgets the randomized test fact.
- A fresh conversation invokes that same launcher through the native skill.
- Every intended Bot uses the same root; concurrent calls recover from a busy
  response without deleting locks.
- A full backup restores into a different root and returns the saved fact.
- If scheduling is enabled, the single native routine runs and reports a result.
- After a platform update, the root persists or the documented repair/recovery
  path succeeds; record the observed app version and date.

If a skill is absent from `/`, check its per-Bot enablement. If the command
disappears, follow the repair procedure for your local or hosted setup. If recall fails only in new conversations, inspect skill
selection and the absolute launcher path before changing the database. Hosted
network and OAuth failures belong to the
[hosted access troubleshooting flow](hosted-harness-access.md).

[Validation evidence and actual-harness acceptance](harness-validation.md).
