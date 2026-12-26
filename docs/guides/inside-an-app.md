# Running gbrain inside an app

For an app that ships its own pinned copy of gbrain, starts `gbrain serve` for
its users, and talks to it over MCP or the CLI. This page lists what such an app
needs beyond an ordinary install, and links to the guide with the details. Read
[Running gbrain on servers today](servers-today.md) first: one process and one
stable `GBRAIN_HOME` per brain.

## Pin the version and turn off self-upgrade

Set `GBRAIN_SELF_UPGRADE_MODE=off` in the environment of every gbrain process
the app starts. gbrain then neither looks for updates on its own nor prints
upgrade notices that don't apply to a pinned copy. The variable wins over
`self_upgrade.mode` in the brain's config, so `auto` there can't replace the
copy the app ships. See [self-upgrade modes](upgrades-auto-update.md#self-upgrade-modes)
and [pinning a version](../STABILITY.md#pinning-a-version).

## Give each brain its own home and a clean environment

Set `GBRAIN_HOME` to an absolute directory the app owns, one per brain. gbrain
keeps its state in `$GBRAIN_HOME/.gbrain`; without the variable it uses the
user's own `~/.gbrain`.

Build the child's environment yourself instead of passing on the app's. An
inherited `GBRAIN_DATABASE_URL` or `DATABASE_URL` can point gbrain at another
database, and inherited provider keys can turn on paid calls.

## Read JSON and exit codes

Check the exit code first, then read the `--json` document on stdout
([exit codes](exit-codes.md), [agent protocol](../protocol/AGENT_OPERATOR_v1.md)).
Log stderr, but parse only what the protocol defines there.

## Run one server per brain

Only one process can open a PGLite brain at a time. Run one
`gbrain serve --http` per brain and send every other caller through it.

- Everyday CLI reads, `put` and `remember` go through the running server.
  Admin commands and `gbrain backup create` refuse while it runs: stop the
  server, run the command, start it again
  ([which commands](../ENGINES.md#pglite-live-serve)). Never delete the lock of
  a running server.
- Give each server its own `--port`. On a port that is taken, the server exits
  with `serve_port_in_use`.
- When the server can't open its brain, it keeps its port and answers `503`
  until it can. Pass `--fail-fast` if your supervisor needs it to exit instead
  ([status-only mode](../mcp/DEPLOY.md#status-only-mode)).

## Read large pages in windows

Over MCP, `get_page` returns a page above the inline size (256 KB by default) as
an outline and a first window.

- `body: "none"` gives the page's revision and size without its text.
- `body: "window"` reads a part. Pass each `next_cursor` back as `cursor`.
- If the page's revision changes in between, start again.
- Change part of a page with `edit_page`. Never send a window back with
  `put_page`, which replaces the whole page.

See [windowed reads](windowed-reads.md).

## Back up before the app updates gbrain

Stop the server and every other writer, then:

```bash
gbrain backup create --output /absolute/private/dir/brain-<date>.gbrain-backup --json
```

The archive holds the full database and can contain secrets, so keep it private.
It leaves out keys, credential files and folders outside the managed layout,
including the Markdown files of a brain made with plain `gbrain init`: their
text is in the database, but copy the folder too if your app shows those files.
Larger brains and other engines have their own steps:
[physical copy](in-agent-setup.md#large-or-non-standard-brains-quiesced-physical-copy),
[Rust](in-agent-setup.md#large-brains-on-the-rust-engine),
[Postgres](memory-boundaries.md#full-backup).

**Say to your agent:** *"Back up my brain before you update gbrain."* It stops
the server and runs `gbrain backup create --output <new-archive> --json`.

## Go back with the backup, not only the binary

After an update has moved the database to a newer schema, an older gbrain
refuses to set it up (`client_behind`), and releases before 0.60.708.0 don't
even check ([going back](../STABILITY.md#going-back-to-an-earlier-release)). So
restore the backup from before the update, and run the older copy on that:

```bash
gbrain backup restore /absolute/private/dir/brain-<date>.gbrain-backup --into /absolute/new/root --json
```

The new root must not exist yet, and the old brain stays as it is. Before you
point `GBRAIN_HOME` at the new root, look at a page you know, then go through
`reconnect_required` in the output:

- It is a new brain with a new identity. Old tokens and OAuth clients are
  revoked, so your app has to connect again.
- Sources are detached. Until you attach a folder again, saves go only to the
  database and no Markdown files are written.
- Keys are left out, and automation stays paused.

Anything saved after the backup is only in the old brain. Details:
[restore into a new root](in-agent-setup.md#7-restore-into-a-new-root).

**Say to your agent:** *"Restore my brain from last night's backup into a new
folder."* It runs `gbrain backup restore <archive> --into <new-folder> --json`.
