# Running gbrain inside an app

A host app ships its own pinned copy of gbrain, starts `gbrain serve` for its
users, and talks to it over MCP or the CLI. This page lists what such an app
needs beyond an ordinary install. Each section states the rule and links to the
guide that holds the details and exceptions. Read
[Running gbrain on servers today](servers-today.md) first: one brain per
process, one stable `GBRAIN_HOME` per brain.

## Pin the version and turn off self-upgrade

Set `GBRAIN_SELF_UPGRADE_MODE=off` in the environment of every gbrain process
the app starts. Without it, gbrain can refresh its update cache in the
background when the cache is stale, and a later command can print an upgrade
notice that does not apply to a pinned copy. With `off`, it neither checks on
its own nor upgrades itself. The variable overrides `self_upgrade.mode` in the
user's config, so a user's `auto` cannot replace the copy the app ships. See
[self-upgrade modes](upgrades-auto-update.md#self-upgrade-modes) and
[pinning a version](../STABILITY.md#pinning-a-version).

## Give each brain its own home and a clean environment

Start every gbrain process with `GBRAIN_HOME` set to an absolute directory the
app owns, one per brain. gbrain keeps its config in `$GBRAIN_HOME/.gbrain`;
without the variable it falls back to the user's own `~/.gbrain`.

Build the child environment deliberately instead of inheriting the app's own. An
inherited `GBRAIN_DATABASE_URL` or `DATABASE_URL` can point gbrain at another
database. The launcher that gbrain's in-agent setup generates clears such
variables before it starts gbrain
([in-agent setup](in-agent-setup.md#1-choose-the-durable-folder)).

## Read JSON and exit codes

Branch on the exit status, then read the stdout format each command documents
for `--json` ([exit codes](exit-codes.md),
[CLI protocol](../protocol/AGENT_OPERATOR_v1.md)). Log stderr; parse it only
where the protocol defines a machine format there. `gbrain serve --fail-fast`
writes a JSON error when connecting to a configured database fails, whereas a
home with no brain writes a `GBRAIN_DB_ACCESS` marker line and a human message
instead. A supervisor should handle both.

## Run one server per brain

Run one `gbrain serve --http` per PGLite brain and route other callers through
it. Only one gbrain process can open a PGLite brain at a time.

- Some CLI commands go through the running server. When a command answers
  `pglite_busy` with reason `live_serve`, it needs its own connection to the
  brain: stop the server, run the command, and start the server again. The
  [list of commands](../ENGINES.md#pglite-live-serve) says which is which.
- Restart the server after changing `config.json`.
- Give each local server its own port. An HTTP server that reaches its listen
  step on a port that is already taken exits with `serve_port_in_use`.
- For supervision, read [status-only mode](../mcp/DEPLOY.md#status-only-mode):
  what the server does when it cannot open its brain, `--fail-fast`, and the
  opt-in exit code 69.

## Back up a PGLite brain with gbrain

Stop the app's server and pause other writers, then run
`gbrain backup create --output <archive> --json`, where `<archive>` is a new
absolute path in a private directory. It takes the brain's writer lock. Restore
with `gbrain backup restore <archive> --into <new-root> --json`. The new root
must be an absolute path that does not exist yet. Before the app switches its
`GBRAIN_HOME` to it, verify the restored brain and act on the
`reconnect_required` list: recognized config credentials and known credential
files are left out of the archive, so sources may need to be connected again.
The archive still holds the full database and can contain secrets, so keep it
private
([back up](in-agent-setup.md#6-back-up-the-complete-local-database),
[restore](in-agent-setup.md#7-restore-into-a-new-root)).

**Say to your agent:** *"Back up my brain before you update gbrain."* It runs
`gbrain backup create --output <new-archive> --json`.

If the brain is too large for an archive or uses a non-standard layout, follow
the [quiesced physical copy](in-agent-setup.md#large-or-non-standard-brains-quiesced-physical-copy)
runbook. Stop every writer until the copy finishes, copy the whole directory
tree rather than individual files, point `database_path` in the copied config
at the copy, and verify the copy in its own home first. Postgres and Rust brains
use their own procedures
([full backup](memory-boundaries.md#full-backup),
[Rust engine](in-agent-setup.md#large-brains-on-the-rust-engine)).

## Read large pages in windows

Over MCP, read large pages in windows. A page over the inline size (256 KB by
default) can come back from `get_page` as an outline and a first window.

- Look up the page's revision and size with `body: "none"`.
- Read with `body: "window"`, then pass each `next_cursor` back as `cursor`.
- If a window answers `revision_changed`, or its `revision` differs from the
  first, start again. Windows from two revisions do not join into one page.
- Change part of a page with `edit_page`. Never send a window back with
  `put_page`: it replaces the whole page.

The modes, caps, and refusals are documented in [windowed reads](windowed-reads.md).

## Roll back with the backup, not only the binary

Back up the brain before the app moves to a new gbrain version. To roll back,
restore that backup and run the older copy of gbrain against it.

**Say to your agent:** *"Restore my brain from last night's backup into a new
folder."* It runs
`gbrain backup restore <archive> --into <new-folder> --json`.

Do not run only the older binary against a brain the newer one migrated. A
PGLite or Postgres binary from 0.60.708.0 or later refuses schema setup (`init`,
the schema step of `upgrade`, and `apply-migrations`) on a newer schema with
`client_behind`. Earlier releases have no such guard and can replay their older
schema over it
([going back](../STABILITY.md#going-back-to-an-earlier-release),
[client_behind](error-codes.md#client_behind)).
