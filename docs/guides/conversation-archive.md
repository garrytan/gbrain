# Conversation archive

The conversation archive writes one redacted page per conversation per local day, read from your agent harnesses
(Claude Code, Codex, OpenClaw, Hermes, Grok, Gemini CLI), plus one index page per day. On a **personal** brain it is **on by
default** and the maintenance pass runs it; a **shared** team brain is only offered it and stays off until its owner
turns it on.

```bash
gbrain transcripts archive off                         # turn it off; pages already written stay
gbrain transcripts archive on                          # turn it on (a shared brain, or after off)
gbrain transcripts archive run --dry-run               # preview the last two local days
gbrain transcripts archive run                         # write them (keyword-only by default)
gbrain transcripts archive run --embed                 # write, release today's open-day holds, and embed now
gbrain transcripts archive run --quiet-minutes 0       # release today's open-day holds immediately without waiting
gbrain transcripts archive run --max-bytes 2gb         # raise the Hermes SQLite store cap for one run (up to 16gb)
gbrain transcripts archive run --include-guardian      # also archive Codex guardian_review rollouts
gbrain transcripts archive backfill --from 2026-09-01  # older history, newest days first
gbrain transcripts archive status                      # readers as of the last run, timezone, archived and held days
gbrain doctor --only transcript_archive_freshness      # is it keeping up?
```

## On by default

`transcripts.archive.enabled` decides. Set to on or off, it always wins. Unset, it is on when the personal host brain is active
(`brain.audience personal`, or an undeclared host brain the audience heuristic reads as personal; see
[ambient writeback](ambient-writeback.md#who-gets-asked-and-who-is-never-asked)) and off on a shared or unknown brain,
which is only offered it. Mounted (non-`host`) brains — and invocations whose active brain cannot be resolved safely —
keep archiving off by default even if `brain.audience` is `personal`, unless explicitly enabled with
`gbrain --brain <id> transcripts archive on`. It is always off on a thin client and for a remote caller: the archive reads the harness
sessions of the brain host's own machine. If the setting cannot be read, it counts as off.

`gbrain init` and `gbrain setup <harness>` state the archive in their first-run settings, and an existing personal
brain sees a one-time upgrade notice saying it is on and how to turn it off. Neither waits for an answer.

## What leaves the machine

- On a keyless brain, nothing: pages are written to the local brain and searched by keyword.
- With an embedding key, the archived text of new days is sent to that provider to be embedded, like any new page: unattended upkeep caps that at
  `maintenance.embed_daily_usd`; autopilot and a managed brain's write coordinator embed new pages as they arrive. Older history written by backfill is searchable by keyword at
  once. The next embed runs send it to the provider too when all of it together costs no more than $5, or your own
  `sync.cost_gate_min_usd`; under `spend.posture tokenmax`, and with a provider that bills nothing, always
  ([holds that open by themselves](memory-boundaries.md#holds-that-open)). If it costs more, it waits until you see the
  price and approve it, and your agent asks once:

  ```bash
  gbrain embed --held --dry-run     # what it would cost
  gbrain embed --held               # after you agree
  ```

  To be asked for every amount, set `gbrain config set sync.cost_gate_min_usd 0`.

- A session run in the folder of a source that is out of default search (`--no-federated`, `gbrain sources unfederate`,
  or an archived source) is left out while the archive is in default search. Claude Code deletes its own copy after 30
  days; to keep such sessions, use an archive source that is out of default search too:
  `gbrain config set transcripts.archive.source <id>`.
- The archive pass itself extracts no facts and runs no Dream synthesis. When you run `gbrain extract-conversation-facts` later, archived OpenClaw scheduled-job (cron) pages are skipped by default unless opted in via `facts.extract_cron_jobs` or `--include-cron` (or when `facts.agent_noise_scrubber` is `off` or `shadow`).

## The maintenance pass

The archive runs from the existing maintenance pass: the idle upkeep of an agent's `gbrain serve`,
`gbrain maintain --unattended` (and `gbrain maintain --schedule`), and the autopilot tick (`gbrain autopilot --install`).
Each pass archives the forward window (`archive run`), then one capped `backfill` run of older days, newest first,
until none are left. It runs at most once per `transcripts.archive.maintenance_floor_min` (default 360), one runner at
a time, never when the archive is off, and never fails the pass: its outcome, errors included, is recorded in
`transcripts.archive.last_maintenance` and shown by doctor. One pass is bounded by count (the run window and
`transcripts.archive.backfill_days_per_run` older days) and by time: after 120 seconds it starts no new conversation,
and the next pass picks up the rest.

When passes are further apart than the run window (a laptop closed from Friday evening to Monday), the next pass runs
the same capped backfill from the last day complete passes reached (`through` in `transcripts.archive.backfill_state`),
so the rest of Friday and any day no pass ran on are archived too. Like other backfilled days, they are searchable by
keyword at once, and their embedding follows in later runs or [waits for your approval](memory-boundaries.md#holds-that-open). A brain archived by an earlier release catches up once,
from the day its first backfill finished.

`gbrain transcripts archive run` archives now, on demand, whatever the pass is doing; it works with automatic
maintenance turned off (`maintenance.auto false`), and `gbrain transcripts archive status` says so when it is off.
On a PGLite brain whose agent `gbrain serve` is still shutting down after its session, `run` waits up to 15 seconds
for that server to exit (`GBRAIN_SERVE_TEARDOWN_WAIT_MS`, at most 60000; `0` turns the wait off), then fails with
`pglite_busy` (`live_serve`) if the server is still running.

`run` and `backfill` exit 1 when anything in the run failed, and 0 otherwise, even when most days were written:
the days that did not make it are retried by the next run on their own, and a script or scheduler should see that
this run left work behind. Every failure is in the `errors` list of `--json` (a reader that could not be read, a day
that could not be written, with its `day` and `code`, a day index, or the `archive_owner_unset` hold on a shared
brain), so the list is empty exactly when the exit code is 0. A `--dry-run` reports the `write_mode` the real run
will use (`coordinator` on a brain whose writes go through the write coordinator), even before the archive source
exists.

On a managed brain the pass writes each day page as a `put_page` write request through the write coordinator, under the
same local identity as `gbrain transcripts archive run` (`local_cli`). Waiting for the coordinator counts against the
120 seconds; a write it accepted but has not published yet counts as archived, publishes on the coordinator's next turn,
and is not written again. Turns the chat gains in the meantime are added by the first pass after it was published.

## Grok sessions

Grok records no time per message, so the archive dates its turns from the session's `summary.json`: the last turn to
the session's last activity, the ones before it to the day the session was created. An archived turn keeps its day as
the session grows. The creation day can be older than the run window, or `summary.json` can still show only an old
time (for example after a crash). A pass that finds turns on such a day that are not archived runs the same capped
backfill for it, and `archive run` names how many days are waiting. The first pass after an upgrade checks every Grok
log once, so turns an earlier release left out are archived too, for as long as Grok keeps the log.

## Search

An archive page ranks a little below a page you wrote that scores close to it (rank prior 0.8), and one result list
holds at most two archive hits for the same day. A question about a conversation or a date ("what did we discuss",
"when did ...", "yesterday", `2026-11-02`) ranks archive pages like any other. `gbrain config set search.rank_priors
false` turns both off.

## Doctor

`gbrain doctor --only transcript_archive_freshness` (brain category) warns when:

- a harness's newest archived day is more than `transcripts.archive.stale_days` (default 2) behind the newest session
  day the last run read. The fix is `gbrain transcripts archive run`, or
  `gbrain transcripts archive backfill --from <first missing day>` when the gap is wider than one run;
- no archive run has read a reader successfully in that long, for example when maintenance passes keep stopping at
  their deadline before that reader. The fix is `gbrain transcripts archive run`;
- the archive is on but no maintenance pass has run it in that long. The fix is `gbrain autopilot --install`
  (a persistent service, so it asks first);
- a session on this machine is missing from the archive or saved only in part, because its file could not be read or is
  over the size limit of its harness (50 MiB for OpenClaw, Grok and Gemini CLI, none for Claude Code and Codex unless
  `transcripts.archive.max_bytes` sets one below that). The message says how many sessions of each harness that is. An OpenClaw message the Gateway returns only in part counts too. The run prints the same line and its `--json`
  has it under `unread`, but it doesn't fail for it. Claude Code deletes its session files after 30 days by default, so
  set `cleanupPeriodDays` higher in its `settings.json` to keep them until gbrain can read them;
- days are held (each is listed with its code, such as `archive_owner_unset` or `archive_redaction_failed`), a reader
  failed on the last run, or the last pass recorded an error.

Off is ok with no detail, and a harness with no readable sessions, or one no run has read yet, is informational.

Neither this check nor `gbrain transcripts archive status` reads a session or calls the OpenClaw Gateway, so both
answer in about a second however many sessions there are. They read the archive's ledger and config, and what each
run (`run`, `backfill` or the maintenance pass, never a `--dry-run`) recorded about every reader: how many
conversations it read, the newest session day any run has seen, how many session files it couldn't read completely, and
the reader's error if the last run failed. Status
shows those as of that run, with its time; a reader no run has read yet says so.

Every command takes `--json` and `--source <id>` (the archive source, `conversations` by default).

## What it writes

- `conversations/<harness>/<YYYY-MM-DD>/<label>-<hash8>`: the messages of one conversation that fall on that local
  day, in the same speaker format as `gbrain transcripts ingest`. A long day splits into `-p2`, `-p3` parts.
- `conversations/days/<YYYY-MM-DD>`: an index of every conversation archived for that day.

Frontmatter carries `transcript_archive` (harness, day, timezone, message count, first and last timestamp, whether
the day is complete) beside the usual `transcript_import` block. Archived transcript pages do not populate `wanted_links`, and Codex `guardian_review` approval rollouts are skipped by default across `archive run`, `archive backfill`, and setup history import unless you pass `--include-guardian` on `archive run` / `archive backfill` or set `transcripts.codex.include_guardian true`.

Running the archive again on the same input changes nothing. A day still in progress is rewritten in place as it
grows, and closes once its last message is older than `transcripts.archive.quiet_minutes` (default 180; set to `0` or pass `--quiet-minutes 0` to release open-day holds immediately, or pass `--embed` on `run` to release open-day holds and embed touched pages right away while keeping backfill approval unchanged).

## Days and timezone

Days are local days in `transcripts.archive.timezone` (an IANA name such as `America/Los_Angeles`; the machine's
zone when unset). The first run pins the zone for the archive source, so a later timezone change never re-slices
days already written. `run` covers today and the previous `transcripts.archive.run_window_days` days (default 2).

## Long Claude Code and Codex sessions

A session file of any size is saved whole. Releases before this one skipped a Claude Code file over 50 MiB and left out
the middle of a Codex one. After the upgrade, the next maintenance pass on each machine goes over the old ones once and
adds what is missing, as long as the harness still has the file. A file it can't read then is tried again on the next
pass. `gbrain transcripts archive backfill --from <day>` does it at once.
A page that was saved with a gap keeps its address, and the messages on it stay as they are.

## Large Hermes stores (`transcripts.archive.max_bytes`)

By default, the Hermes SQLite adapter caps `state.db` plus its `-wal` and `-shm` sidecars at 512 MiB. When a long-lived store grows past that cap, `run`, `backfill`, and unattended maintenance fail visibly with an `archive_reader_failed` error naming the store size and cap instead of reporting no readable sessions.

Raise the SQLite store cap persistently for unattended maintenance and manual runs, or override it for one run with `--max-bytes`:

```bash
gbrain config set transcripts.archive.max_bytes 2gb          # applies to archive run, backfill, and maintenance
gbrain transcripts archive run --max-bytes 2gb --dry-run     # one-off override; takes precedence over config
gbrain transcripts archive backfill --from 2026-09-01 --max-bytes 2gb
```

Three safety guards apply whenever the cap is raised:

- **Hard ceiling (16 GiB):** values above `16gb` are rejected at `config set` time, on `--max-bytes`, and at runtime.
- **Single snapshot + tmpdir free-space guard:** each archive run takes at most one transactional SQLite snapshot (`VACUUM INTO` / copy) per Hermes store, reuses it across scan and per-session loads, and removes the temp directory in `finally`. Before writing any snapshot bytes, gbrain checks available free space in `TMPDIR` (requiring `ceil(1.25 * storeBytes) + 64 MiB`) and fails closed if space is insufficient or unreadable.
- **Separate JSONL cap (50 MiB):** raising `transcripts.archive.max_bytes` or `--max-bytes` for Hermes never widens the harnesses whose files are read whole into memory (`openclaw`, `grok`, `gemini-cli`) past their 50 MiB per-file cap. `claude-code` and `codex` files are read in pieces and have no size limit; only a value below 50 MiB limits them.

## Backfill

`backfill` needs `--from` (and takes `--to`, default today). One run writes at most
`transcripts.archive.backfill_days_per_run` days, newest first; `status` and the run output say how many wait for
the next run, and the next run skips the days already finished. A run reads each session file once to learn its
days, then reads again only the conversations on the days it writes, and writes them in batches, so a folder of
thousands of sessions stays bounded in memory. Backfilled pages are searchable by keyword at once. Later
embed runs embed them when that costs little; otherwise they are held until you approve the cost
([which holds open by themselves](memory-boundaries.md#holds-that-open); `gbrain embed --held --dry-run` shows the
cost, `gbrain embed --held` runs it).

## Setup history import

A brain that `gbrain setup claude-code` or `gbrain setup codex` creates starts empty, so setup offers to import the
coding-agent sessions already on the machine. It asks first, imports the newest session on the first yes, and the rest
of the last 30 days only on a second yes. It uses the archive's own run: one redacted page per conversation per day in
the private `conversations` source, with no model or provider call, and it never changes the archive switch.

**When it is offered.** Only on the brain this setup run created. Right after its own `gbrain init`, setup writes an
install receipt (config `onboarding.install_receipt`), which is eligible only when the brain has no pages, serves
one person whose audience is proven, has the archive on, and setup was not pinned to a source (`--source`,
`GBRAIN_SOURCE`), a team (`--team`) or a member (`--stdio-member`, `--serves several`). An upgraded,
restored or imported brain never gets the offer, and `--history` on one fails with `setup_history_ineligible`.
A brain that turns shared later is refused at the next import.

**What it reads.** Session files only, and only these folders: `$CLAUDE_CONFIG_DIR/projects` or
`~/.claude/projects` (Claude Code), `$CODEX_HOME/sessions` or `~/.codex/sessions` (Codex), and
`~/.openclaw/agents` (OpenClaw), or `<dir>/claude-code`, `<dir>/codex` and `<dir>/openclaw` with
`--history-dir <dir>`. The preview lists files by modification time, newest first, without opening them, and
admits at most 500 files, 16 MiB per file, 64 MiB in all and 20,000 messages; larger files are counted as oversized
and skipped. An import reads exactly the files its preview admitted. A session whose redaction fails is held and
reported by harness, day and code, never by its text. Each session's working-folder name becomes its project.

**How it asks.** At a terminal: the preview line, then `Import that newest session now? [Y/n]` (Enter is yes; end of
input or 60 seconds of silence is no and leaves the offer open), then `[y/N]` for the range, which only an explicit
`y` authorizes. With `--notes`, only the range is offered. Off a terminal or with `--json`, the offer is the
`setup_history` decision in the first-run bundle, after `brain_shape`: its `import` option runs
`gbrain setup <harness> --history-decision <id>` (valid 24 hours, used once; a replay reports `consumed` and imports
nothing), its `decline` option `--history decline`. `--history none` skips for one run, `--history latest` or
`--history <1-30>` imports at once, and `--no-extract` imports without deriving links. Every command setup prints
for this step (the accept, decline, resume and deferred ones) repeats this run's wiring flags, such as `--no-hooks`,
`--surface`, `--workspace` or `--source`, and quotes paths with spaces, so running it later wires the brain the same
way. Each step runs against the brain setup itself created, never a project brain the current folder points at.

**What it waits for.** The whole step has one 20-second budget. A run that reaches it stops starting new work and
reports `partial` with a resume command; a write the brain accepted but has not published exits 10 with its
receipts. A busy archive lock is retried twice, then fails with `archive_run_busy`. A member added while it runs
stops it before the next day is published (`archive_audience_changed`); the pages already written are kept to the
owner. A running `gbrain serve` that holds the brain defers it with the command to run once it stops. On a
git-backed archive source the pages are committed with `gbrain git commit-push` and synced before links derive.

**The card.** After an import setup prints what the brain now holds, each count marked `[measured]`, `[off]` (links
with `--no-extract` or `auto_link` off) or `[unavailable]`, then three questions built from the person's own
decision lines (lines worded as instructions are skipped), one from another harness when there is one. Setup's
`--json` document carries `history`: `version`, `status` (`imported`, `partial`, `accepted`,
`nothing_found`, `consumed`, `offered`, `declined`, `skipped`, `not_offered`, `deferred`,
`failed`), `stages[]` (stage, status, sessions, days, links, held, receipts), `sessions_found`,
`sessions_imported`, `no_history`, `decision`, `card` and `exit`. The same steps run by hand as
`gbrain transcripts archive setup-import receipt|preview|run|decline|card`. For the first 3 sessions after setup the
agent also gets a [first-session suggestion](first-session-suggestion.md) that names the next import.

## Old archive folders

If an earlier tool already archived conversations into a folder (a home-made script or cron job), retire it in three
steps. First, `adopt-legacy` lists the days the folder covers so backfill skips them instead of writing a second copy:

```bash
gbrain transcripts archive adopt-legacy --dir ~/brain/conversations            # preview, writes nothing
gbrain transcripts archive adopt-legacy --dir ~/brain/conversations --apply    # record the covered days
```

The covered days are recorded in the brain's config, so they count before the archive source exists, and later
runs skip them whichever archive source they write to (the brain turning shared included). The old pages are never
changed or deleted. Second, remove the old script's schedule yourself (its crontab line or
scheduled job), so two archivers do not run side by side. Third, let the maintenance pass fill the gap, or run
`gbrain transcripts archive backfill --from <day>` now.

## Privacy

Every page is redacted before anything is written (the same secret scan and your pattern file as
`gbrain transcripts ingest`). If redaction fails for a conversation, its days are held with
`archive_redaction_failed` and retried on the next run; a day is never written unredacted.

On a personal brain, archive pages carry no `readable_by`. On a shared brain (a non-personal audience, or two or
more enabled members), every page names its readers:

- the owner member always reads it. With no owner named, every day is held with `archive_owner_unset` until you
  run `gbrain access owner set <member>`;
- a group chat whose chat type the harness verified also lists `group:chat-<hash8>`, where the hash is the first
  8 hex characters of sha256 of `<harness>:<conversation key>`, but only when that group already exists. Create
  the group (`gbrain access group add chat-<hash8>`) and add members to it to share that chat's pages with them.

On a shared brain whose archive source is a git checkout, pages go to a database-only `<source>-owner` source so
private conversations never land in the shared repository.

### When a personal brain becomes shared

Pages archived while the brain was personal name no readers. Until they are kept to the owner, every member reads
them. The command that makes the brain shared does that before it returns: `gbrain access member add` or
`gbrain access member enable` when it makes two or more enabled members, the same add or enable from the admin page
over HTTP, `gbrain access serves several --members <ids> --yes`, `gbrain config set brain.audience shared`, and
`gbrain access owner set` on a brain that is already shared. Adding or enabling a member does it before the member is
added, enabled or bound to a token, so its credentials never read those pages; if that step fails, nothing changes
(the command exits non-zero, the admin request answers with the error). Each prints one line on stderr per archive source,
saying the pages are now kept to the owner or why they still wait (the codes below); `--json` output is unchanged.
When the brain turns shared some other way, the next archive run (`gbrain transcripts archive run`) or maintenance pass
does it, also before it writes anything. A command run while an archive run that started on the personal
brain is still writing the source keeps the pages archived so far to the owner at once; the pages that run still writes
wait for the run after it (`archive_rescope_pending`). An archive run reads the brain's audience again once it holds
the source's lock, so a command that made the brain shared while the run was starting never leaves that run writing
pages with no readers; when the new audience moves the run to the `<source>-owner` source, it writes nothing and
ends `archive_audience_changed`, and the next run archives there. Either way, every folder that holds an archive page at that moment (one per
harness and day, such as `conversations/codex/2026-10-01/`, plus `conversations/days/`) gets an access rule readable
only by the owner. Other pages in the archive source, outside `conversations/`, keep the rules they had. This re-scope **replaces any existing rule on those folders, including one the owner made wider on
purpose**; re-add the wider readers afterwards (`gbrain access rule add`, which waits for `gbrain access apply`) if
you still want them. A rule on the whole `conversations/` folder is left in place, and a page under both rules is read
only by members both allow. Folders written later get no rule, so a group conversation archived on the shared brain
keeps its group, while a group chat added to a day archived before the switch stays the owner's.

A source holds at most 256 folder rules. When the archive folders written while personal, plus the source's other
rules, would pass that limit (about three months of history with three harnesses), the re-scope writes one owner-only
rule on the whole `conversations/` folder instead. Every earlier day is still kept to the owner, but group conversations
archived afterwards stay owner-only too, because a page has to pass every rule above it: a wider rule on one chat's
folder does not open it. Widening the `conversations/` rule opens every earlier personal day to the same readers, not
just one chat. `gbrain transcripts archive status` and `gbrain doctor --only transcript_archive_freshness` say so in
one line (`archive_rescope_folder_cap`) while that rule keeps the folder to the owner alone; once you widen it, they
stop.

The re-scope never drops one of your rules to make room. A source that already held 256 other rules therefore ends
with 257: the days stay closed, but `gbrain access rule export` then `import` fails validation until you remove one of
the other rules, and the same line says so while the source stays over the limit.

The re-scope waits, and `gbrain transcripts archive status` and `gbrain doctor --only transcript_archive_freshness`
each say so in one line, when the shared brain names no owner (`archive_rescope_owner_unset`: run
`gbrain access owner set <member>`) or when the source keeps its access rules in git (`archive_rescope_git_rules`:
add a rule with prefix `conversations/` and the owner as its reader to the source's `.gbrain/access.yml`).

Three ways a brain becomes shared leave those earlier pages open to every member until you act. In each, as in the
paths above that wait for the next archive run,
`gbrain transcripts archive status` prints `not kept to the owner yet (<code>): <what to do>`, its `--json` carries
the same `rescope` object (`code` and `message`), and `gbrain doctor` warns on `transcript_archive_freshness` with that
message, whether the archive is on or off:

- **The audience flips from client usage, with no command.** With `brain.audience` unset, MCP clients active in 30 days
  make the brain read as shared once they belong to 2 members or 3 people (clients bound to the same member count once,
  a client bound to nobody counts by itself). No command runs, so the code is `archive_rescope_pending`
  until `gbrain transcripts archive run` or a maintenance pass runs; with automatic maintenance turned off
  (`maintenance.auto false`) no pass runs, so only the archive run does it. Declaring `gbrain config set brain.audience shared` also runs it at once.
- **A shared brain with no owner.** The re-scope has no one to keep the pages to, so it waits with
  `archive_rescope_owner_unset`. `gbrain access owner set <member>` runs it at once.
- **Rules kept in git.** gbrain never writes a source's `.gbrain/access.yml`, so it waits with
  `archive_rescope_git_rules` until you add the `conversations/` rule there and sync. A repo-less brain keeps its rules
  in the database and never hits this case.

## OpenClaw

Current OpenClaw keeps live sessions in a database owned by its Gateway. gbrain reads them with
`openclaw gateway call` (`sessions.list`, then `chat.history` per session), so the `openclaw` CLI must be on
`PATH`. Point it at a Gateway with `GBRAIN_OPENCLAW_GATEWAY_URL` and pass its token with
`GBRAIN_OPENCLAW_GATEWAY_TOKEN`; gbrain hands both to `openclaw` through its environment (`OPENCLAW_GATEWAY_URL`,
`OPENCLAW_GATEWAY_TOKEN`), never on the command line. Errors map to `archive_gateway_unreachable`,
`archive_gateway_auth` and `archive_gateway_failed`; a failed read leaves the archive ledger unchanged, so the next
run retries. Checked against OpenClaw 2026.10.9 and 2026.11.3, which list sessions and return history the same way.

Each `openclaw gateway call` is a new process, and starting one takes far longer than the Gateway takes to answer,
so gbrain asks for the largest history page the Gateway gives (1,000 messages within 4 MiB; OpenClaw before 2026.11
caps a page at 512 KiB, and one before 2026.10 refuses the byte budget, so gbrain asks again without it) and reads up
to 4 sessions at once. The messages of each session, and the order of the conversations, are the same as one read at
a time; if any session cannot be read, the whole Gateway read fails once the reads already running have ended.

A message of any length is saved whole. `chat.history` cuts long texts, so gbrain asks for the longest it gives and reads
a message over 128 KiB on its own with `chat.message.get`. A message the Gateway can't return whole is saved as far as it
comes, and the run and doctor count its session as read only in part. Releases before this one saved only the first 8,000
characters of a message. The next maintenance pass after the upgrade goes over the old sessions once and puts the whole
text in the place of the shortened one, as long as OpenClaw still lists the session; `gbrain transcripts archive backfill
--from <day>` does it at once. Run that command too when an OpenClaw update brings `chat.message.get` later.

Session files OpenClaw keeps on disk are read too, even when the Gateway is down: `<id>.jsonl.reset.<stamp>`, the
zstd-compressed `<id>.jsonl.deleted.<stamp>.<hex>.zst` and the legacy compact backup `<id>.jsonl.bak.<stamp>`.
Several files of one session merge into one conversation (`gbrain transcripts ingest` reads only live files). Migration copies (`*.migrated`, `*.migrated.<n>`,
`<id>.jsonl.pre-doctor-*-repair-<stamp>.bak`) and Doctor's recovery copies (`<id>.jsonl.bak-<pid>-<stamp>`) are
skipped: their sessions live in the Gateway's database, which the next run with the Gateway up reads.

Three OpenClaw limits to know:

- `sessions.list` does not list archived sessions, so a session archived before gbrain first read it is only
  found through its file on disk.
- On 2026.10.9 a session created by an operator has no `chatType`, so the archive treats it as unverified and
  keeps it to the owner.
- `/new` and `/reset` keep the same session id, and `chat.history` then starts at the reset. For a reset of the last
  days (in a backfill, for every session with one) gbrain asks the Gateway for the messages before it too, among the
  newest 1,000 messages of the session, and saves them in front of the later ones, each message once. A conversation
  whose first message the Gateway doesn't return is left out, and the run and doctor count its session as read only in
  part. The `.jsonl.reset.<stamp>` file of the same session is merged in as well. When none of them holds a message the
  day page already has, the [rule below](#when-a-tool-shortens-its-chat-file) applies.

## When you delete a day

Delete the page of a day and the archive does not save that day of that chat again: not when the chat goes on that day,
not on a backfill, and not after the deleted page is purged. Of a long day split into parts, deleting one part is enough.
The chat file on your computer stays, and so do the chat's other days. `run` reports the day as `deleted`, `status` lists
it, and the day index leaves it out.

- `gbrain restore <slug> --source-id <archive source> --force` brings the page back while it can be restored, and the day goes on growing.
  The next upkeep also adds what was said that day while the page was gone, if the chat file still exists.
- `gbrain transcripts archive allow <slug>` lets the archive save the day again from the chat file, at the next upkeep or backfill.
- A page removed with `--purge` needs `gbrain pages unpurge <slug> --source <archive source>` instead. The next upkeep saves the day again.
- An earlier version could save a purged day again. That page stays as it is until you decide, since somebody may have
  written on it: `run`, `gbrain doctor` and `status` say it is still there. `status` tells you to read it first, how to
  remove it for good, and that you can leave it: the archive doesn't change it. `gbrain pages unpurge` lets the archive
  write the whole day again in its place, what you purged included.
- In a Git checkout gbrain can't tell a page the archive saved again from a copy you put there yourself, say one you
  cleaned, so it names yours too. Leave it if it's yours.
- In a source kept in a Git checkout, a file you removed counts as deleted once that source has synced.

## When a tool shortens its chat file

A saved turn stays on its page when the chat file no longer holds it. Tools shorten their own chat files. Grok replaces the
file when it compacts a long chat, and gbrain reads only the start and the end of a very large Codex session. A shorter
file does not say that you removed anything, so for every tool the archive and `gbrain transcripts ingest` add the new
turns to the ones already on the page. A day with nothing new keeps its page as it is (day status `kept`), and an import
prints `kept: N saved turn(s) that the chat files no longer hold`.

- A turn is removed only when the chat file shows that you took it back (`/rewind` in Gemini CLI), or
  when you delete the page.
- When you edit a message or ask for a new answer inside a chat, the page can show both versions, the older one first.
- What you or an agent added to the page stays too: a note, a dated timeline entry, tags, links, facts and takes. A note
  written under a message moves above the chat, so that it is never read as something a speaker said. Text written into a
  message itself is replaced by the chat's words, and a line you add in the form of a chat message counts as a turn. To
  tell the two apart, gbrain records the length and a hash of each message it writes. On a page an older version wrote,
  a note under a message that the chat file no longer holds stays where it is.
- A reply that an earlier version saved in full stays when gbrain now leaves out replies that follow text from a
  [reference library](libraries.md).
- When gbrain cannot tell whether two turns are the same one, it keeps both. A turn can then appear twice, for example
  one that an older gbrain version saved in another form, or a short answer in a Grok chat, whose file has no message
  times. Two identical, very long messages in a row can become one.
- A secret that the page shows as `<REDACTED:...>` stays redacted when the turn that gave it away is no longer in the
  file. For this, gbrain records for each such message hashes of its text and where the secret stands in it. The record
  holds neither the text nor the secret, and a password that is easy to guess is behind a slow, salted hash.
- A login that looks like an email address stays redacted in later messages too, on any day of the chat, also when the
  message that named it is gone from the file. For this, gbrain records its length and a slow, salted hash of it. Every
  other address stays readable.
- gbrain decides this once, when it saves a message. From then on only that record tells whether an address in the chat is
  redacted, whatever the chat file loses later. A chat that an earlier version saved gets such a record the next time
  gbrain saves it, if its file still has everything that was saved. The points below are for the chats that had been
  shortened by then.
- A page that an older gbrain version saved has no such record. If the chat was shortened before the upgrade, gbrain
  recognizes a redacted message by the words around the secret and by its minute. In a Grok chat that is not always
  possible for a password that is short or has no digit, so an import can put that password on the page. A single
  word sent in the same minute as a redacted one can be redacted by mistake.
- Version 0.60.890.0 redacted every email address. If the chat lost the message with a login before you upgraded, gbrain
  can't tell which address was the login. It then redacts all addresses in what it adds to that chat, except those the
  chat's pages already show. The tool's own chat file still has them. A lost message that only speaks of a password
  ("Can somebody reset the password of alice@acme-example.test?") or names an address does not count: all other
  addresses come back.
- If a chat began before the first day gbrain saved, a saved day of it is gone, or more than two days in a row between
  saved ones were never archived, gbrain can't know what was said there. A message that already shows a redacted address
  keeps it then, and new messages stay readable.
- Version 0.60.892.0 could redact every address of a shortened chat. `gbrain transcripts archive backfill --from <day>`
  brings them back where the chat file still has the text.
- Turns that an earlier version already removed come back only if the tool still has them. gbrain cannot rebuild them
  from a shortened file.

Gemini CLI: when it compresses a long chat, or when you cancel a request, its session file stops listing the turns the
model is no longer sent. They were still said, so the archive and `gbrain transcripts ingest` keep them, and the summary
Gemini CLI writes is not saved as something you said. A turn you take back with `/rewind` is removed. When the file does
not show which of the two happened, the turns stay and the run prints `chat(s) dropped turns without showing whether you
took them back`. A day that lost turns to a compression before this was fixed is completed by the next run while it is
one of the last three days, and by `gbrain transcripts archive backfill --from <day>` after that, as long as Gemini CLI
still has the session file.

## Auditing unwritten memory promises (`gbrain transcripts audit-unwritten`)

> **Deprecated:** this command will be removed on or after 2027-01-12. Nothing replaces it; ask your agent to check your sessions instead.

**Say to your agent:** *"Run a read-only audit on my recent Claude Code transcripts to check for unkept memory promises or unwritten corrections."*

To measure whether an agent promised to remember something or acknowledged a user correction without writing a durable fact or page, run:

```bash
gbrain transcripts audit-unwritten --harness claude-code --since 30d --json
```

This diagnostic is strictly read-only, runs engine-free by default (safe beside a live PGLite `gbrain serve` and on thin clients), and emits only text-free local locators and counts. When `--check-db` is passed, `already_accurately_stored` queries only canonical `facts` and non-conversation pages (`type <> 'conversation'`) created before the exchange so default-on conversation archive pages never self-match. See [ambient writeback: audit-unwritten](ambient-writeback.md#audit-unwritten) for the full 5+1 execution-state taxonomy and `schema_version: 1` JSON shape.

## Repo-less brains

A brain with no git repository archives straight into the database; the archive source is created database-only
when it does not exist. On a personal brain whose archive source is a git checkout, the archive writes the files,
commits only those paths with `gbrain git commit-push`, and syncs the checkout.
