# Meeting and Slack sources

The `meetings` source kind imports meeting notes from a meeting-notes
provider into brain pages, one page per meeting, on a schedule, with no
custom script. Fireflies is the first provider; others plug in behind the
same provider interface. The `slack` source kind imports chosen Slack
channels, one page per channel per day; see [Slack channels](#slack-channels).
Messages on a Mac (the `imessage` kind, private and owner-only) are covered in
[iMessage on a Mac](apple-setup.md), and the Mac's address book (the `apple-contacts`
kind) in [Apple Contacts from a Mac](apple-contacts.md).

The feature is opt-in and dormant until you register a meetings source and
run its first sync yourself.

## Setup

### 1. Save the provider's API key

Copy an API key from the provider's settings (Fireflies: Settings, then
Developer settings), then pipe it on stdin:

```bash
printf '%s' "$KEY" | gbrain connectors auth fireflies --token -
```

The key is checked against the provider before it is saved, and saved only
on this machine at `~/.gbrain/connectors/fireflies.json` (mode 0600, the
directory 0700). It is never written to `sources.config`, the database, a
log or an error message. A key passed as an argument (`--token <key>`) is
refused, because the command line lands in shell history and the process
list. A failed check saves nothing unless you add `--force`.

Two environment variables override the saved key, in this order:

- the variable a source names with `--token-env <NAME>` (only that variable
  is read for that source; an unset variable fails instead of falling back);
- `GBRAIN_CONNECTOR_FIREFLIES_TOKEN`.

### 2. Register the source

```bash
gbrain sources add meetings --kind meetings --provider fireflies
```

| Flag | Default | What it does |
|---|---|---|
| `--provider` | `fireflies` | The meeting-notes provider. |
| `--history-days` | 30 | How far back the first sync reaches. |
| `--lookback-days` | 3 | Recent meetings re-read on every sync, so late summaries, edits and deletions converge. |
| `--transcript none\|full` | `none` | `full` also imports the sentence transcript. |
| `--sync-interval-min` | 60 | Minutes between scheduled syncs (floor 5). |
| `--record auto\|git\|database` | `auto` | Where pages are recorded; see below. |
| `--dir` | none | The directory pages are committed to in `git` record mode. |
| `--visibility private` | off | Every page from this source is private. |
| `--token-env` | none | Read the key from this environment variable instead. |
| `--federated` | off | Let meeting pages join unqualified searches. |

### 3. Run the first sync

```bash
gbrain sync --source meetings
```

Nothing syncs on a schedule until this first explicit sync. After it,
autopilot keeps the source fresh every `--sync-interval-min` minutes. When
the provider rate-limits a sync, the time it gives (or the next 00:00 UTC for
a daily quota) is recorded and autopilot waits until then. Without autopilot,
run `gbrain sync --source meetings` from cron through the wrapper in
[cron-schedule.md](cron-schedule.md#calling-gbrain-unattended).

`gbrain sync --source meetings --full` re-reads the whole `--history-days`
window, for items added upstream behind the lookback. `--dry-run` has no
preview for these sources: it fetches and writes nothing. The first account a
source syncs is pinned to it, and a key for another account is refused with
`connector_account_changed` even after a config change. `gbrain connectors
status fireflies` (or `slack`) reports whether a key is saved, without the key.

## Record modes

The record mode is chosen once, when the source is added, and stored. It is
never re-inferred later.

- **database** (the default, and the only mode on a brain with no Git
  repository): pages are written to the database with no directory and no
  Git command. The sync position is kept in the database too. A repo-less
  brain is a fully supported configuration.
- **git**: chosen when `--dir` is inside a Git checkout that no other source
  covers, or with `--record git`. Each page is committed to that checkout
  before its database row, so Git stays the parent. `--record git` without
  such a directory is refused; it never falls back to the database. Private
  meetings stay database-only even on a Git-recorded source.

On an unmanaged Git-recorded source, a page file with uncommitted local edits
is not silently overwritten or deleted (except when a public channel or meeting
becomes private, which removes the checkout file with a warning so private
content does not remain in the current checkout; earlier committed versions
remain in Git history). When nothing changed upstream, sync leaves the
file as-is (`up_to_date`). When an item changes upstream while its file has
uncommitted local edits, that item fails with `revision_conflict` (held after
three runs and listed in `gbrain sources status`); commit or discard the local
edits, then run `gbrain sync --source <id>` (or `gbrain sources retry-held
<id>` once held). Committed notes on an indexed page stay in Git history and
allow later upstream updates to replace the working-tree file. When an item is
deleted upstream while its file has uncommitted local edits, the page and its
facts are removed from the brain while the file stays on disk with a warning
naming the kept path.

## What is imported

Each meeting page carries the title, date, attendees, organizer, duration,
the provider's summary, action items and keywords, and with `--transcript
full` the transcript. Text from the provider is made inert before it lands
in the page, so a meeting summary cannot plant facts tables, timeline rows,
citations or speaker lines.

A meeting the key's owner did not attend (their email is not the organizer's
or an attendee's) becomes a private page. A meeting the provider is still
processing (no summary yet) is re-checked on every sync and published once
its summary arrives, or after 48 hours without one.

When a meeting changes upstream, its page is updated. A transcript that only
gained lines keeps the facts already extracted. Any other change retires the
page's facts during that sync (struck where they are fenced, and expired in the
database), and the meeting is read again from its start; see [What an edit does
to facts](#what-an-edit-does-to-facts). When a meeting inside the lookback window
is deleted upstream, its page is deleted and its facts are retired the same way.

## Slack channels

The `slack` source kind reads the channels you name through your own internal
Slack app and writes one page per channel per day at
`slack/<channel-id>/<yyyy-mm-dd>.md`, typed `slack`. Like meetings, it is
dormant until you add a source and run its first sync, and it works on a brain
with no Git repository.

### 1. Create an internal Slack app

Use an app that belongs to your own workspace (Slack: Your apps, then Create
New App, then From an app manifest). An internal app keeps Slack's Tier 3
limits for history reads; an app distributed to other workspaces outside the
Slack Marketplace gets far lower ones. The manifest needs only these bot
scopes:

```yaml
display_information:
  name: gbrain
oauth_config:
  scopes:
    bot:
      - channels:read
      - channels:history
      - groups:read
      - groups:history
      - users:read
settings:
  org_deploy_enabled: false
  socket_mode_enabled: false
```

Install the app to the workspace, then invite it to every channel you want
imported (`/invite @gbrain` in the channel). A hosted service that collects
other people's Slack tokens through a web form needs a review of Slack's API
terms first; this guide covers your own token on your own machine.

### 2. Save the token

Copy the Bot User OAuth Token (`xoxb-…`) from the app's OAuth & Permissions
page and pipe it on stdin:

```bash
printf '%s' "$SLACK_TOKEN" | gbrain connectors auth slack --token -
```

It is checked with `auth.test` before it is saved to
`~/.gbrain/connectors/slack.json` (0600). `--token-env <NAME>` on the
source, then `GBRAIN_CONNECTOR_SLACK_TOKEN`, override the saved token, as for
meetings.

### 3. Register the source

```bash
gbrain sources add slack --kind slack --channels C0123ABCDEF,C0456GHIJKL
```

The channel id is in the channel's details in Slack. Before the source is
registered, gbrain checks the token and every channel: a missing scope or a
channel the app was not invited to refuses with the fix. It then prints which
channels are private. Anyone who can read the brain sees every imported
channel together; Slack's per-channel membership does not carry over to a
shared brain.

| Flag | Default | What it does |
|---|---|---|
| `--channels` | required | Comma-separated channel ids. Direct messages are not supported. |
| `--history-days` | 14 | How far back the first sync reaches. |
| `--lookback-days` | 7 | Recent days re-read on every sync, so edits, deletions and new replies converge. |
| `--timezone` | `UTC` | The IANA zone whose midnight starts a day page. |
| `--sync-interval-min` | 30 | Minutes between scheduled syncs (floor 5). |
| `--max-requests` | 2000 | Requests per sync; a sync that reaches it stops partial and the next one resumes. |
| `--skip bot_message,channel_join` | none | Leave bot messages or join notices out of the pages. |
| `--record auto\|git\|database` | `auto` | Where pages are recorded, as for meetings. |
| `--dir` | none | The directory pages are committed to in `git` record mode. |
| `--visibility private` | off | Every page from this source is private. |
| `--token-env` | none | Read the token from this environment variable instead. |
| `--federated` | off | Let Slack pages join unqualified searches. |

Then run `gbrain sync --source slack` once; autopilot keeps it fresh after
that and waits out Slack's rate limits.

### What a day page holds

Each message is a line `**Name** (YYYY-MM-DD H:MM AM): text` with its own UTC
date and time, the layout the conversation parser reads. Thread replies follow
their parent, marked `↳`, even when they were posted on a later day; a reply
also sent to the channel is marked as such. Mentions, channel links and links
become plain text; edited messages are marked `(edited)`, deactivated users
`(deactivated)`, bots `(bot)`, and a deleted message that still has replies
shows as `(message deleted)`. Message text is made inert like meeting
summaries, so it cannot plant facts tables, citations, timeline rows or speaker
lines.

A day whose messages changed (an edit, a deletion, a new thread reply inside the
lookback) is rebuilt whole. New messages and replies never retire a fact, and only
the text from the first new line on is read, so the start of the day is not sent to
the model again. That read takes at most 8,000 characters: when more follows the
first new line, it reads the newest 8,000, and a day first imported longer than that
is read at its start only. `gbrain extract-conversation-facts --slug <slug>` reads
every part of one day, with paid model calls. A day emptied upstream is deleted and its facts are retired.
Renaming a channel changes the title of pages rebuilt after the rename, never their
path.

### What an edit does to facts

When a message is edited or deleted, or the channel becomes private, the sync
retires every fact read from that day, whatever the day's length. That includes facts
filed on no page and facts read by `gbrain extract-conversation-facts`. The day is
then queued to be read again, and what is still said comes back with that read. Until
it has run, the day has no facts. Several edits in one sync cause one read. A read
that began before the edit is thrown away.

**Your own facts stay.** A fact you confirmed or saved with `remember` is never removed
by an edit, a deletion or a new read. When the day becomes private, a confirmed fact
that was read from it becomes private too; a fact you saved with `remember` keeps the
visibility you gave it.

A failed read is retried. When the retries stop, `gbrain doctor` names the day and
the command that reads it again, `gbrain jobs retry <id>`.

A claim made on two days is stored once, filed under the first. Editing that day
retires it even though the other day still says it; it comes back when the other day
is next read again whole.

A day written before this release counts as edited at its first update, so it is read
again once.

What the new read does not cover keeps no facts. The sync output names the day and
gives the command that reads it, `gbrain extract-conversation-facts --source-id <id>
--slug <slug>` (paid model calls). `gbrain doctor` does the same for a day whose read
stopped partway or that nothing will read again on its own.

- **Extraction is off** (`--no-extract` or `facts.extraction_enabled`), or more than
  50 pages changed in the run: the old facts are retired and the day is not read in
  that run.
- **Days over about 128,000 characters:** the first part and the newest 15 parts of up
  to 8,000 characters are read (at most 16 model calls); the middle is not.
- **Days over 1 MiB, managed brain:** the day is read again up to its spending limit
  (`derive.max_usd_per_page`, $2 by default over the page's life), and the facts of
  whatever the limit leaves unread are missing until you run that command.
- **Days over 1 MiB, unmanaged brain:** a day that passes 1 MiB is not read for
  facts. Its page cannot be updated after that: the sync reports the day as failed,
  and the page and its facts keep the old text.

Coverage limit: a reply to a thread that started before the lookback window is
not imported unless it was also sent to the channel. Raise `--lookback-days`
for channels with long-running threads. Editing an existing thread reply does
not rebuild its day on its own; the edit lands the next time that day is
rebuilt for another change.

### Private channels

A private channel's pages are `visibility: private`, and on a Git-recorded
source they are kept in the database only. When a channel becomes private, or
the source is switched to `--visibility private`, every page of it is
re-stamped private from its stored copy (a day Slack no longer returns is kept),
its files are removed from the checkout with a commit, and the facts extracted
from it are retired.

A channel the app can no longer read (it was removed from the channel) is held
on later syncs while the other channels keep syncing; invite the app back and
run `gbrain sources retry-held <id>`.

## Troubleshooting

<a id="connector_auth_required"></a>
### connector_auth_required

The source has no working API key: none was saved, the source's
`--token-env` variable is unset, or the provider rejected the key. Save a
fresh key with `gbrain connectors auth fireflies --token -`, then run
`gbrain sync --source <id>`. Nothing was imported.

<a id="connector_access_denied"></a>
### connector_access_denied

The key works but may not read the meetings asked for. Use a key whose
account can read them, save it, and sync again. For Slack, the message names
the missing scope (add it to the app, reinstall it and save the new token) or
the channel the app must be invited to.

<a id="rate_limited"></a>
### rate_limited

The provider asked gbrain to wait. Progress so far was saved, and autopilot
resumes after the stated time by itself.

<a id="connector_binding_missing"></a>
### connector_binding_missing

A Git-recorded source's checkout is not available. The meeting was held and
not written to the database alone. Restore the checkout (`gbrain sources
status <id>`), then `gbrain sources retry-held <id>`.

<a id="connector_shape_drift"></a>
### connector_shape_drift

A provider response is missing a field gbrain needs, which usually means the
provider changed its API. The meeting was held, never published partially.
Upgrade gbrain; held meetings are retried on later syncs.

<a id="connector_item_too_large"></a>
### connector_item_too_large

A meeting renders larger than 2 MiB (usually a very long full transcript).
It was held, not truncated. Use `--transcript none` for that source.

<a id="connector_response_too_large"></a>
### connector_response_too_large

A provider response exceeded the client's size limit and was not read. The
sync stops without importing that response.
