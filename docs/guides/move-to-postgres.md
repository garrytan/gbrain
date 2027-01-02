# Move a PGLite brain to Postgres

`gbrain migrate --to postgres` moves a PGLite brain on this computer to a
Postgres database, history included: pages, facts, takes, versions, write
requests, withdrawals, tokens and OAuth clients all carry over with their IDs
unchanged. The move is a verified graduation: gbrain drains pending writes,
copies every table into a fenced target, checks every row against the source,
runs `gbrain doctor` on the target, and only then switches the brain over. At
every instant exactly one engine accepts writes, including across crashes.

The move takes one command and one confirmation. The first command prints the
plan and exits 3 without changing anything; the second runs it after the user
agrees.

**Say to your agent:** *"Upgrade my brain to Postgres. Show me the plan first."*

**Say to your agent:** *"Move my brain to Supabase, then tell me what still
depends on this computer."*

**Say to your agent:** *"The brain move to Postgres stopped. Where is it, and
what do I do next?"*

The [postgres-adopt skill](../../skills/postgres-adopt/SKILL.md) walks the
same flow for an agent.

## Before you start

- **A PGLite brain on this computer.** `gbrain engine status --json` reports
  `effective_engine: "pglite"`. Graduation is CLI-only and runs on the brain
  host; a thin client gets a refusal.
- **An empty Postgres database.** Empty means no gbrain tables, or a gbrain
  schema holding only the rows a fresh `gbrain init` writes. A database with
  other data refuses with `graduation_target_not_empty`.
- **The `vector` extension with `halfvec` support** (pgvector 0.7 or newer),
  a server version gbrain supports, and the `CREATE` privilege on the
  database. The plan checks each one and names the fix.
- **Linux or macOS.** On Windows, a brain with write history stays on PGLite
  (see [Platforms](#platforms)).
- **No other client pointed at the target yet.** The target refuses writes
  from anything but the graduation run until cutover; point other machines at
  it afterwards.

A running `gbrain serve` or autopilot on this brain does not need to be
stopped: a stdio serve hands the brain over and exits, and autopilot pauses.

## Put the target URL in an environment variable

Keep the connection string out of shell history, process listings and agent
transcripts:

```bash
read -rs GBRAIN_TARGET_URL && export GBRAIN_TARGET_URL   # paste the URL, press Enter
```

Every graduation command takes `--url-env GBRAIN_TARGET_URL`, and every
command gbrain prints shows `--url-env GBRAIN_TARGET_URL` or the redacted host,
never the URL or password. Two alternatives exist: `--url -` reads the URL from
stdin, and `--url <url>` takes it as an argument (visible in `ps` and shell
history).

The run records the full URL in `~/.gbrain/graduation-manifest.json`
(mode 0600, like `config.json`), so `--status`, `--resume` and
`--rollback-to-source` work in a fresh shell without the variable.

### Supabase connection topology

Use the **transaction pooler** string (port 6543) as the target URL. gbrain
runs schema changes and locks on a separate direct connection, which it derives
as `db.<project>.supabase.co:5432`; that host is IPv6-only. On an IPv4-only
machine, set the direct connection to the **session pooler** before planning:

```bash
read -rs GBRAIN_DIRECT_DATABASE_URL && export GBRAIN_DIRECT_DATABASE_URL   # session pooler, port 5432
```

The plan probes both routes and proves they reach the same database before any
DDL. Background: [personal-brain tutorial, steps 7b and 7c](../tutorials/personal-brain.md#7b-get-the-transaction-pooler-connection-string-not-the-direct-one).

## Move the brain

### 1. Plan and ask

```bash
gbrain migrate --to postgres --url-env GBRAIN_TARGET_URL --json
```

Without `--yes` this changes nothing. It prints the plan as a
`confirmation_required` document and exits 3. It never prompts on stdin.

#### What you'll be asked

The document (abridged) looks like this:

```json
{
  "code": "confirmation_required",
  "effects": ["egress", "destructive"],
  "user_message": "Move this brain to Postgres at db.example.com?",
  "plan_hash": "9f3c…",
  "preview": { "command": "gbrain migrate --to postgres --url-env GBRAIN_TARGET_URL --plan --json" },
  "fix": {
    "next": "ask_user",
    "command": "gbrain migrate --to postgres --url-env GBRAIN_TARGET_URL --yes --expect 9f3c…"
  }
}
```

The full document also lists what moves and what stays on this computer (see
[What moves and what stays](#what-moves-and-what-stays)), the tables and row
counts, blockers with their fixes, and the estimated time. The agent relays
`user_message` and those two lists to the user and stops.

`--plan` (alias `--dry-run`) prints the same plan read-only and exits 0. It
runs no schema migration on either side and no DDL on the target.

### 2. Run, after the user agrees

```bash
gbrain migrate --to postgres --url-env GBRAIN_TARGET_URL --yes --expect <plan_hash>
```

`--expect` binds the run to the plan the user saw. If anything the plan
depends on changed since then (blockers, target contents, versions), the run
refuses with `preview_changed`; go back to step 1. `--yes` without `--expect`
re-plans and returns `confirmation_required` with a fresh hash.

The run drains pending writes, copies, verifies, cuts over and ends with the
target's `gbrain doctor` result. Its output names:

- the multi-machine next step, `gbrain mcp expose` ([remote MCP](remote-mcp.md));
- that existing access tokens, OAuth clients and local writer credentials stay
  valid (see [Credentials](#credentials-after-the-move));
- when a `gbrain serve` handed the brain over, that the MCP client needs a
  restart (see [Restart the MCP client](#restart-the-mcp-client)).

`--to supabase` is an alias of `--to postgres`; every command gbrain prints
echoes the spelling you typed.

### Large brains

A brain with thousands of pages takes a while to move. Run it in the
background and poll:

```bash
gbrain migrate --to postgres --url-env GBRAIN_TARGET_URL --yes --expect <plan_hash> --json > graduation.json &
gbrain migrate --status --json
```

With `--json`, stdout carries one result document and progress goes to stderr
as described in [progress events](../progress-events.md).

### Exit codes

| Exit | Meaning | What the agent does |
|---|---|---|
| 0 | graduated, or the plan was shown with `--plan` | continue |
| 3 | `confirmation_required`: nothing changed | relay `user_message`; run `fix.command` only after the user agrees |
| 1 | refused | follow the refusal's `fix` ([recovery by code](#recovery-by-code)) |
| 2 | usage error | correct the command (`gbrain migrate --help`) |
| 11 | resumable stop: `--drain-timeout` ran out while blockers still progress | run `resume_command` from the JSON |
| 75 | `graduation_in_progress`: another run holds the migration | wait, then poll `gbrain migrate --status --json` |
| 130 | interrupted (SIGINT); the run stopped at the next batch boundary | ask the user, then `gbrain migrate --resume` |

## Check, resume or roll back

These commands act on the run recorded in the manifest, so they need no
`--to` or `--url`; passing a `--to` or `--url` that contradicts the run
refuses.

```bash
gbrain migrate --status --json      # read-only: state, tables, receipt, next command
gbrain migrate --resume             # continue from the first incomplete step
gbrain migrate --rollback-to-source # discard the target; the PGLite brain stays authoritative
```

`--status` changes nothing, on either side, in any state.

Rollback before cutover always succeeds and loses nothing. After cutover,
rollback first fences the target, then checks for writes made on Postgres since
the move:

- With no new writes, the PGLite brain is restored and the target is
  abandoned.
- With new user data (pages, facts, takes and similar), rollback refuses with
  `graduation_rollback_writes_lost` and lists what would be lost. After the
  user agrees to that loss:
  `gbrain migrate --rollback-to-source --yes --expect <hash>`.
- With a fact withdrawal, or a token, OAuth or local-writer revocation or
  credential change on the target, rollback refuses finally (`fix.next:
  report`) and the target stays authoritative. Recover forward on Postgres.

Rollback never writes anything back to the PGLite brain. A refused, declined
or interrupted rollback returns the target to service.

## What moves and what stays

| Moves to the database | Stays on this computer |
|---|---|
| pages, facts, takes, versions, links, timeline | file storage object bytes (the storage backend's files) |
| embeddings, transcripts and paid caches | git worktrees and their host bindings |
| write request history and withdrawals | the MCP endpoint and OAuth issuer URL |
| access token and OAuth rows (hashes, not secrets) | the retained `<path>.graduated-<run_id>` copy |

The database side is everything another machine needs to query and write the
brain. The host side is bound to this computer: worktrees owned by another host
refuse the move (`graduation_foreign_host_binding`), and an MCP endpoint served
from this machine keeps its URL.

The `gbrain.graduation_run` setting and the `GBRAIN_GRADUATION_RUN` variable
are safety interlocks that keep stray clients out during the move. They are
not security boundaries.

## After the move

**The PGLite copy is retained.** The data dir is renamed to
`<path>.graduated-<run_id>`. It still holds private memory and token hashes.
`gbrain doctor` reports it under `pglite_leftovers` with its size and the
deletion command; deleting it is the user's call.

**The old path is a tombstone.** A small file sits where the data dir was. Any
gbrain client pointed at it gets `engine_graduated` with a one-step fix
([below](#graduated-datastore)); an older release fails to open it rather than
creating an empty brain there.

**Long-running processes follow.** Autopilot restarts onto Postgres. A
`gbrain serve` started while the move runs exits with `graduation_in_progress`
(exit 75); a stdio serve that held the brain hands it over through the intent
marker `<path>.gbrain-graduation.json` and exits; a serve in status-only or
degraded mode exits for relaunch when the engine changes.

`gbrain engine status --json` reports the graduation state (intent marker,
manifest state, tombstone, redacted target).

### Credentials after the move

Existing access tokens, OAuth clients and local writer credentials stay valid
on Postgres. To issue fresh ones anyway:

```bash
gbrain auth revoke <name> && gbrain auth create <name>              # access token
gbrain auth revoke-client <client_id> && gbrain auth register-client <name>   # OAuth client
gbrain auth local-writer register stdio --replace                   # local writer (or: cli)
```

### Restart the MCP client

When a serve handed the brain over, restart the MCP client so it launches a
fresh `gbrain serve` on Postgres. Some desktop hosts stop relaunching a server
that exited repeatedly.

| Harness | Step |
|---|---|
| Claude Code | run `/mcp` and reconnect `gbrain`, or start a new session |
| Claude Desktop | quit the app completely and reopen it |
| Codex | start a new Codex session |
| Cursor | turn the `gbrain` server off and on in the MCP settings |
| OpenCode | restart opencode or start a new session |
| OpenClaw, Hermes and other agents | restart the agent process |

### Other machines

To share the brain, run `gbrain mcp expose` on this host and connect other
machines over MCP. A machine with its own config pointing at the old path gets
`engine_graduated`; follow its fix.

## Recovery by code

Each refusal carries `why`, `fix` and a read-only `fix.verify`; follow `fix.next`
per the [agent operator protocol](../protocol/AGENT_OPERATOR_v1.md). Unless a
row says otherwise, the PGLite brain stays authoritative and writable.

<a id="inventory"></a>
### `graduation_unclassified_table`

A table exists that this gbrain release does not know how to move. If the
target was created by a newer gbrain, upgrade this binary. If the table comes
from this release's own schema, it is a bug: report it. `--force` never
overrides this. Verify: `gbrain migrate --plan --json`.

<a id="embeddings"></a>
### `graduation_embedding_dimension_mismatch`

The target already holds embeddings of a different dimension. An empty target
is sized from the source automatically, so this only happens with a non-empty
target, and `--force` does not change it. Use an empty database.

<a id="drain"></a>
### `graduation_drain_timeout`

Pending writes did not finish within `--drain-timeout` (default 60 seconds).
When every blocker is still progressing the run exits 11; run the
`resume_command`, for example `gbrain migrate --resume --drain-timeout 120`.
A blocker that needs a person (a stuck recovery, a writer admin lock) carries
its own command. Verify: `gbrain migrate --status --json`.

<a id="target-not-empty"></a>
### `graduation_target_not_empty`

The target holds data that is not a fresh gbrain schema. Pick an empty
database, or, after the user has seen the `Replaces:` line of `--force --plan`
(`plan.wipes` with `--json`: each table and its rows), rerun with
`--force --yes --expect <plan_hash>`. The move first copies what the database
holds into a schema of its own there and names it, so it can be
[brought back](#kept-copy). `--force` never bypasses the inventory check, a held
writer or the fenced cutover, and it refuses, before it deletes anything, a
database that also holds another program's tables.

<a id="hosts"></a>
### `graduation_foreign_host_binding`

A worktree or pending write is bound to another host. Check it with
`gbrain sources writer status <id>` and transfer ownership to this host first
(`gbrain sources writer transfer prepare <source>` on the owner, then
`transfer accept` here). The user runs this on both hosts.

<a id="verify"></a>
### `graduation_verify_failed`

The target did not match the source (row counts, digests, foreign keys,
sequences, the replay probe, or a doctor check that fails only on the target).
The refusal names the table and first differing row. `gbrain migrate --resume`
re-copies the mismatched tables once; a repeated mismatch is a bug to report,
and `gbrain migrate --rollback-to-source` is the safe exit.

<a id="resume"></a>
### `graduation_interrupted`

A run stopped (crash, SIGKILL, reboot) before finishing. `gbrain doctor`
reports it as failing. Run `gbrain migrate --resume`, or
`gbrain migrate --rollback-to-source`. Verify: `gbrain migrate --status --json`.

<a id="in-progress"></a>
### `graduation_in_progress`

Another graduation run holds the brain (exit 75). Also returned to a
`gbrain serve` started during the move, and to any client that reaches the
target before cutover. Wait for the run and poll `gbrain migrate --status --json`.

<a id="graduated-datastore"></a>
### `engine_graduated`

The client opened the old PGLite path after the brain moved. On the host that
ran the move, `gbrain migrate --resume` finishes any remaining routing step.
On any other machine, the user points the config at the target and restarts
the MCP client:

```bash
gbrain config set database_url "$GBRAIN_TARGET_URL"
```

<a id="credentials"></a>
### `graduation_target_auth_failed`

The target rejected the recorded credentials, usually after a password change.
Put the new URL for the same database in a variable and rerun with
`--url-env <VAR>` (for example `gbrain migrate --resume --url-env GBRAIN_TARGET_URL`).
A URL naming a different database is refused.

<a id="ddl-connection"></a>
### `graduation_target_ddl_unreachable`

The direct connection gbrain uses for schema changes and locks is unreachable,
or does not reach the same database as the main URL. On Supabase, set
`GBRAIN_DIRECT_DATABASE_URL` to the session pooler
([topology](#supabase-connection-topology)) and rerun the plan.

<a id="target-requirements"></a>
### `graduation_target_unsupported`

The target misses a prerequisite: the server version, the `vector` extension
with `halfvec`, the `CREATE` privilege, or a column whose type differs from
the source. The refusal names which one and the fix. Verify:
`gbrain migrate --plan --json`.

<a id="platforms"></a>
### `graduation_unsupported_platform`

Windows, brain with write history. Keep the brain on PGLite and share it with
`gbrain mcp expose`. A Windows brain without history moves with the legacy
copier.

<a id="rollback"></a>
### `graduation_rollback_writes_lost`

A rollback after cutover would drop writes made on Postgres. The refusal lists
them by table and count. For user data, rerun
`gbrain migrate --rollback-to-source --yes --expect <hash>` only after the user
agrees to that loss. For withdrawals, revocations and credential changes the
refusal is final; recover forward on Postgres.

<a id="split-brain"></a>
### `graduation_split_brain`

A different brain appeared at the old PGLite path during the move, so the
target is withheld from authority. `gbrain migrate --status --json` shows both
paths with row counts and newest write times. Ask the user which to keep:
move the stray brain aside and resume forward, or roll back.

<a id="writer-held"></a>
### `graduation_source_writer_held`

A process holding the brain did not hand it over within 30 seconds (an HTTP
serve, a daemon, or another command). The user stops the named process, then
the agent reruns the command. Details:
[ENGINES.md](../ENGINES.md#graduation-writer-held).

## Options

| Flag | Effect |
|---|---|
| `--url-env <VAR>`, `--url <url>`, `--url -` | the target URL (variable, argument or stdin) |
| `--plan`, `--dry-run` | read-only plan, exit 0 |
| `--yes --expect <plan_hash>` | run the plan the user approved |
| `--drain-timeout <seconds>` | how long to wait for pending writes (default 60) |
| `--trigger-bypass replica\|disable-trigger` | force the copy's trigger-bypass mechanism (part of the plan hash) |
| `--batch-size <n>` | override the measured copy batch size (part of the plan hash) |
| `--force` | replace what a non-empty target holds, as the plan listed it, after [keeping a copy](#kept-copy); requires `--expect` |
| `--json` | one result document on stdout; progress on stderr |
| `--status`, `--resume`, `--rollback-to-source` | act on the recorded run |

<a id="kept-copy"></a>
## Bring back what `--force` replaced

Before `--force` replaces a brain, gbrain copies all its tables into a schema named `gbrain_kept_` and the run. The move names that schema when
it is done, and so does `gbrain migrate --status`. gbrain never reads or deletes
it. Look inside it with any Postgres client:

```bash
psql "$GBRAIN_TARGET_URL" -c 'SELECT slug, title FROM gbrain_kept_0123456789ab.pages'
```

To make it this database's brain again:

1. On the computer you moved from, run `gbrain migrate --rollback-to-source`, so
   that brain is back in PGLite. Step 3 deletes its copy in Postgres.
2. Stop every gbrain that uses this database.
3. As a role that owns gbrain's tables and may set `session_replication_role`,
   put your schema's name in the second line and run this in `psql`. It either
   finishes or changes nothing:

```sql
DO $restore$ DECLARE
  kept text := 'gbrain_kept_0123456789ab';
  indexes jsonb := (SELECT value::jsonb FROM public.config WHERE key = 'graduation.deferred_indexes');
  r record; cols text;
BEGIN
  IF to_regnamespace(kept) IS NULL THEN RAISE EXCEPTION 'there is no schema %', kept; END IF;
  PERFORM set_config('session_replication_role', 'replica', true);
  PERFORM set_config('row_security', 'off', true);
  FOR r IN SELECT tgrelid::regclass AS tbl FROM pg_trigger WHERE tgname = 'gbrain_graduation_fence' LOOP
    EXECUTE format('DROP TRIGGER gbrain_graduation_fence ON %s', r.tbl);
  END LOOP;
  DELETE FROM public.persistence_graduation;
  EXECUTE (SELECT 'TRUNCATE ' || string_agg(format('public.%I', p.tablename), ', ')
    FROM pg_tables p JOIN pg_tables k USING (tablename) WHERE p.schemaname = 'public' AND k.schemaname = kept AND tablename <> '_sequences');
  FOR r IN SELECT p.tablename AS tbl FROM pg_tables p JOIN pg_tables k USING (tablename) WHERE p.schemaname = 'public' AND k.schemaname = kept AND tablename <> '_sequences' LOOP
    SELECT string_agg(quote_ident(k.attname), ', ') INTO cols FROM pg_attribute k JOIN pg_attribute p USING (attname)
      WHERE k.attrelid = to_regclass(format('%I.%I', kept, r.tbl)) AND p.attrelid = to_regclass(format('public.%I', r.tbl))
        AND k.attnum > 0 AND NOT k.attisdropped AND p.attnum > 0 AND p.attgenerated = '';
    EXECUTE format('INSERT INTO public.%I (%s) OVERRIDING SYSTEM VALUE SELECT %s FROM %I.%I', r.tbl, cols, cols, kept, r.tbl);
  END LOOP;
  FOR r IN EXECUTE format('SELECT * FROM %I._sequences', kept) LOOP
    EXECUTE format('SELECT setval(%L, greatest(last_value, %s), is_called OR %L) FROM public.%I', format('public.%I', r.name), r.last_value, r.is_called, r.name);
  END LOOP;
  FOR r IN SELECT value ->> 'def' AS def FROM jsonb_array_elements(indexes) LOOP
    EXECUTE replace(r.def, 'CREATE INDEX ', 'CREATE INDEX IF NOT EXISTS ');
  END LOOP;
END $restore$;
```

4. Start gbrain on that database and run `gbrain doctor`.

When you no longer need the copy: `DROP SCHEMA gbrain_kept_0123456789ab CASCADE;`.
The older copier (Postgres to PGLite, and Windows) keeps a copy too. Into PGLite
it copies the brain's folder beside it, `<path>.kept-<date and time>`; to go back,
close gbrain and put that folder where the brain is.

<a id="moving-between-postgres-servers"></a>
## Moving between Postgres servers

A **fresh, quiesced** `pg_dump` / `pg_restore` cutover is supported when you stop every writer on the old server, move to the new server, and retire the old database so only one brain writes. (By contrast, an unquiesced or older backup snapshot taken while production kept writing must stay inspection-only until post-snapshot writes and withdrawals are reconciled; see [embedding-migrations.md](../embedding-migrations.md#postgresql-dump-into-a-separate-newly-created-database).)

1. **Stop every writer and confirm no write is in flight.**
   Stop `gbrain serve` (both the HTTP/MCP service and any foreground or stdio servers), `gbrain autopilot` / `gbrain jobs work`, and any scheduled `gbrain sync` or `--watch` processes. Then verify zero writes are queued or running:
   ```bash
   gbrain sources writer status --json
   ```
   Confirm no active requests or claims remain (and that `pg_stat_activity` on the old database shows no other gbrain clients writing).

2. **Dump the quiesced database and restore into a new empty database.**
   Ensure the target database has the `vector` extension available, take a custom-format dump with `pg_dump --format=custom --no-owner --no-acl`, and restore it into a fresh empty database with `pg_restore --no-owner --no-acl --exit-on-error`.
   Because the dump was quiesced with all writers stopped, the restored database may go live directly once you cut over. If any stale consumer leases or leftover queued jobs remained from an interrupted run before quiescing, inspect them with `gbrain sources writer status --json` and `gbrain jobs list` and let the single writer on the new server drain or clear them before resuming normal traffic. Never run writers against both the old and new databases at the same time (they point at the same source checkouts).

3. **Update `database_url` and `GBRAIN_DIRECT_DATABASE_URL` together.**
   Repoint `config.json` with `gbrain config set database_url <new-url>`. Because `config set database_url` only updates `~/.gbrain/config.json`, **update or remove `GBRAIN_DIRECT_DATABASE_URL` everywhere it is set** — in your shell profile, `~/.gbrain/env` (sourced by installed `gbrain serve` and `gbrain autopilot` services), and `~/.gbrain/.env` — and also check for any `GBRAIN_DATABASE_URL` / `DATABASE_URL` overrides. Leaving `GBRAIN_DIRECT_DATABASE_URL` on the old server triggers `direct_database_mismatch` on `init`, `serve`, `doctor`, and `engine status --probe` instead of splitting writes across two servers.

4. **Verify the new database before retiring the old one.**
   Restart `gbrain serve` / `gbrain autopilot` (if used) and run:
   ```bash
   gbrain engine status --probe
   gbrain doctor --json
   gbrain stats
   gbrain sources writer status --json
   ```
   Confirm `engine status --probe` reports the new main URL (and matching direct route if configured), `doctor` passes `connection`, and a smoke write commits cleanly before deleting or decommissioning the old database.

   A dump carries each table's row-level security setting. If the old server had no Data API and the new one does (Supabase always does), tables can arrive with it off and be readable through that API. `doctor`'s `rls` check fails then and prints the SQL that turns it on: run that SQL before you use the new server. See [RLS and you](rls-and-you.md#a-plain-postgres-role).

<a id="lost-computer"></a>
## When the computer with your folders is gone

**Say to your agent:** *"My old laptop is gone. Make my brain work on this computer."*

A Postgres brain remembers which computer has each source's folder, and only that computer
writes the files. After a lost laptop, or after you restored a `pg_dump` for a new computer,
you can read everything, but a save waits for the old computer (`write_pending`, exit 10).
Tell gbrain that it is gone:

1. **Open the brain here:** `gbrain init --url <database>`. It names the computer that has the folders.
2. **Look first:** `gbrain sources writer release --lost-owner <host-id> --dry-run`. The host id is
   the `owner_host_id` in `gbrain sources writer status --json`. The preview lists the sources,
   the saves that wait and the pages whose file was not committed yet, and changes nothing.
3. **Release:** run the command the preview prints. The waiting saves are finished, and every
   computer that opens this brain can save again. The pages are in the database, also those
   whose files are lost. Imports the old computer had begun end; they start again with the next sync.
4. **Connect the folders again, if you want files.** Put each source's folder on this computer, from
   its Git remote or your own copy. For a folder without Git, let gbrain write the files from the
   database into a new folder: `gbrain export --source <source> --dir <folder>`. Then run
   `gbrain sources writer claim <source> --path <folder> --admin-intent writer_claim --expected-state <admin_state>`
   with the `admin_state` that `gbrain sources writer status --json` shows, and `gbrain sync --source <source>`.
5. **If the files are older than the database,** a save to such a page is refused until you choose a
   side. `gbrain repair file-drift --source <source> --all-drifted --prefer database` previews
   writing the database's text into the files. In a Git folder, a page you saved before you
   connected it has no file. It stays in the database only, and you can read, search and edit it there.

Only do this when the computer won't come back. gbrain refuses while that computer runs gbrain, but
one that is only switched off looks the same as a lost one. If it stopped in the middle of a save,
the command says how many minutes to wait before you run it again. If it does come back, it changes no
pages with its old files: its saves go to the database, and its sync is refused until you connect a
folder to it again. As long as its old folder is there, `gbrain sync` and `gbrain doctor` say on that
computer that files changed in it do not reach the brain, and name the command that connects it again.

**A stolen computer still has the database address and password.** Change that password at your
database provider, and put the new address into `config.json` on your other computers.

A `pg_dump` holds no files. Copy these too: each source's folder, a local attachment store,
`~/.gbrain/schema-packs`, and the keys you saved on that computer
([credential custody](credential-custody.md)).

## Other directions and the legacy copier

- `gbrain config set migrate.graduation false` sends PGLite to Postgres
  moves through the legacy copier, which refuses brains with write history.
- Postgres to PGLite (`gbrain migrate --to pglite`) always uses the legacy
  copier and refuses brains with history.
- Postgres to Postgres moves use a quiesced `pg_dump` / `pg_restore` cutover —
  see [Moving between Postgres servers](#moving-between-postgres-servers) above.
- The legacy copier brings deleted pages along, still deleted, and refuses a
  brain with folder rules. Move such a brain to Postgres with graduation. It
  can't move to PGLite yet. Attachments and takes on deleted pages stay in the
  old database; the command says how many before it copies.

## Known limits

If the process is SIGKILLed in the instant between renaming the data dir and
writing the tombstone, and an older gbrain release then opens the old path
before this release does, that release can create an empty stray brain there.
The next graduation command detects it and refuses with
`graduation_split_brain`; the target is not made authoritative until the user
decides.
