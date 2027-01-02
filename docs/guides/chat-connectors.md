# Chat Connectors — live sync of ChatGPT, Claude and Perplexity history

Chat connectors sync your own AI-assistant conversation history into the brain
using your own session credential, incrementally and (opt-in) on a schedule.
They are the LIVE front-end to the export-file lane the `conversation-archive`
skill already documents: fetch replaces the manual download, and everything
downstream (redaction, slugging, part-splitting, idempotency) is the exact
`gbrain transcripts ingest` pipeline.

Agent sessions on this machine (Claude Code, Codex, OpenClaw, Hermes, Grok) need
no connector: the [conversation archive](conversation-archive.md) keeps them,
on by default on a personal brain.

Live providers: **ChatGPT**, **Claude** and **Perplexity**. Read
[Perplexity](#perplexity) before you connect it: its terms don't allow this, and
it may be blocked.

## Quick start

**Say to your agent:** *"Connect my chatgpt account and pull my whole history into
the brain"* — *"Connect my claude account"* — *"Keep my conversations synced
automatically."* The chat-connectors skill walks the whole flow: cookie capture,
dry-run → sample → full backfill, and the opt-in schedule. The commands below are
the manual path.

```bash
# 1. Connect (cookie paste-in is the primary lane; kept out of argv via stdin)
gbrain connectors auth chatgpt --cookie -      # paste the Cookie header, Ctrl-D
gbrain connectors auth claude  --cookie -      # paste `sessionKey=<value>`, Ctrl-D

# 2. First sync (preview → sample → full)
gbrain connectors sync chatgpt --dry-run
gbrain connectors sync chatgpt --limit 5
gbrain connectors sync chatgpt --full

# 3. (optional) keep it synced automatically — opt-in, daily
gbrain config set connectors.chatgpt.auto_sync true
gbrain autopilot --install
```

A usage error (no provider, an unknown provider, or `--source` without a
value) exits 2 with an `invalid_params` error; under `--json` it is one
envelope whose `fix` is the corrected command (`gbrain connectors sync --help`
prints the usage).

`gbrain connectors status` shows credential provenance/expiry and sync state
(never the secret). `gbrain connectors logout <provider>` removes a credential.

### Several sign-ins of one service

Give each further sign-in a name with `--account`, for example a second ChatGPT
for work:

```bash
gbrain connectors auth chatgpt --account work --cookie -
gbrain connectors sync chatgpt --account work --source <id>   # name its source once
gbrain connectors sync chatgpt --account work                 # from then on
gbrain connectors status chatgpt                 # lists every sign-in, as chatgpt and chatgpt:work
gbrain connectors logout chatgpt --account work
```

Each has its own progress, unfinished conversations and "sign in again" mark.
Without `--account`, a command means the sign-in that has no name of its own; the
`GBRAIN_CONNECTOR_*` variables replace only that one.

Everyone who may read a source can read the conversations in it, so you name the
source of a further sign-in once, with `--source <id>`. Every later sync of it
uses that source, until you name another. Before that, GBrain brings in nothing
of it: `gbrain connectors sync` says what is missing, and `auto_sync` and
`sync --all` leave it out.

The choice belongs to the sign-in, not to its name. When you sign in again under
the same name, or sign out first, name the source again; `gbrain connectors auth`
prints the command with the one from before. Each computer that signs in under that
name is a sign-in of its own, so name the source once on each. The first sync after
that lists everything again. If two computers use one name for different accounts,
give them different names: they share the progress of their syncs.

On Postgres, each computer whose worker should sync such a sign-in needs this
version of GBrain. An older worker leaves these jobs waiting.

The first sync of a sign-in lists everything, and leaves out a conversation whose
page was deleted from that source. The result says how many; `--full` brings them
back.

### Headless lane (an agent without a terminal)

The credential is the user's own browser session, so an agent cannot sign in
for them. When `gbrain connectors auth <provider>` runs with no credential and
nobody at the terminal (no TTY, `CI`, an agent process, or
`GBRAIN_NON_INTERACTIVE=1`), it does not wait for a paste:

- It prints an `[AGENT]` block (`actor: user`, `next: tell_user_to_run`) with
  the provider's cookie checklist fenced in `[SHOW USER]` and the stdin command
  to run, saves nothing, and exits 1.
- `--try-oauth` never starts the loopback sign-in headless; it says OAuth
  needs a person at a browser and hands over the same cookie checklist. With a person at the
  terminal, `--no-browser` prints the sign-in URL instead of opening a browser.

What the agent does: relay the `[SHOW USER]` text verbatim and ask the user to
copy the cookie from a browser where they are logged in (never reuse, guess or
search for one). The user can run `pbpaste | gbrain connectors auth <provider>
--cookie -` themselves; if they hand the value over, pass it only on stdin
(`printf '%s' "$COOKIE" | gbrain connectors auth <provider> --cookie -`), never
in argv. A stdin that stays open without data ends after 30 seconds ("stdin
was open but silent"; `GBRAIN_STDIN_TIMEOUT_MS` waits longer) and saves
nothing. If the user would rather not share a session cookie, use the export
lane (`gbrain transcripts ingest <export-file>`). Verify with
`gbrain connectors status --json`. The full agent script lives in
`skills/chat-connectors/SKILL.md`.

## How it works

```
  cookie/token (~/.gbrain, encrypted once you set that up)
        │
        ▼
  ConnectorClient ── list (metadata, newest-first, stop at watermark−7d)
        │                 └─ archived second pass (ChatGPT)
        ▼
  fetch each new conversation ──▶ spool (native-export shape, 0600, batched)
        │                              │
        │                              ▼
        │                    runTranscriptsIngest  (redact → slug → split → import)
        ▼                              │
  watermark (config scalar) ◀──────────┘  advance once nothing still holds it back
  connectors.<p>.watermark_iso           receipt → ingest_log; stamp last_sync_at
```

### Conversations another program already saved

You may have an older export in the brain that some other program converted to
pages. A connector sync and `gbrain transcripts ingest` of an official ChatGPT or Claude export
look for those pages first, in every source of the brain, so no conversation is
saved twice. They never change an older page, and nothing here asks a model. An older page in
another source counts too. A search finds it only when it reads that source, so the
run says when there are any.

| The brain has | What happens |
|---|---|
| no page of it | It is saved as usual. |
| a page that holds all of it | Nothing is written. The conversation is fetched once to compare it, and not again until it goes on. |
| a page that lacks some of it, because the conversation went on or messages are missing there | The missing messages are saved on a page of their own, in the source you import into. Its first line links to the older page, or says that it is in another source. If the older page is private, so is this one. |
| a page that only looks like it | Nothing is saved, and the conversation is listed for you to decide. |

A page is the same conversation when it carries the provider's conversation ID
(in its name, its header, or as a link or labelled ID in its text) and holds the
conversation's messages. Without an ID, the title, the day and the first
messages all have to agree, and the page may hold no turns of another conversation. A page
with the ID but without the beginning of the conversation, such as a summary, only
looks like it. One with the ID where only the first question or the first answer
differs is the same conversation, and that message is saved. A page that mentions or links to a conversation is not a copy of it.

A message counts as there only when the page has every line of it as it was written
(aside from emphasis, spaces, and how quotes, lists, headings and tables are marked). An edited question, an answer that breaks off or a message
with other links is saved, so a few messages can be
in the brain twice, but none is left out. If you delete the older page, the next
`--full` sync saves the whole conversation. If you archive or remove the source that
older pages are in, the next sync says how many conversations it had left there. Nothing
comes back by itself, because those pages may have been private or meant to go. A `--full`
sync saves them again as long as the service still has them, without the private mark an
older page had.

`gbrain connectors sync <provider> --dry-run` shows the counts before anything is
saved: new, already there, continued, unsure, with the page that each unsure one looks
like. Decide with:

```bash
gbrain connectors status chatgpt                 # lists them, with the older page of each
gbrain connectors sync chatgpt --same <ID,ID>    # leave these on the older page
gbrain connectors sync chatgpt --as-new <ID,ID>  # save these on a page of their own as well
```

With `--same` nothing of the conversation is saved, also not what the older page lacks.
It is asked about again once it goes on, or on a `--full` sync. For an export file, use `gbrain transcripts ingest <file> --as-new <ID,ID>`.
`--as-new` also works for a conversation that was settled before; for a Claude
conversation older than the sync window, add `--full`.

A conversation stays out when a page that holds or links to it was purged, whoever made
that page and in whichever source it was. The run says how to let it back in.

### Incremental sync + gap-heal

Each provider keeps a watermark in the **config table**
(`connectors.<provider>.watermark_iso`) — the newest conversation update-time
imported. Later runs list newest-first and stop at `watermark − windowDays`
(default 7), so:

- only genuinely new conversations are fetched (detail fetches are the expensive
  part; the metadata list is cheap and paginated), and
- a conversation edited just behind the watermark (within the trailing window)
  is re-listed and re-imported in place — no silent gap.

The watermark moves forward only when nothing in the run still holds it back:
the conversation list loaded completely, no `--limit` cap cut the run short,
the run was not aborted, and every conversation that failed to fetch or ingest
has now failed three times at its current update time. That last case is
quarantine. On its third failure at the same `updatedAt` a conversation is
listed under `quarantined` in the sync result (`--json`) and stops blocking the
watermark, so the watermark can advance. Any other failed conversation keeps
the watermark where it is, so the next run lists it and tries again.
Re-imports are free (content-hash idempotency), so re-running is safe.

One conversation the brain refuses (a typed refusal such as `source_changed`)
fails alone: the rest of its batch still imports, and `gbrain connectors status
<provider> --json` shows the refusal's `code` on its row. Only a failure of the
run itself (a lost database connection, the writer unavailable, an abort)
stops the sync. On a managed brain, a conversation whose write was accepted but
has not published within the wait is listed under `pending`: it is not marked
synced and holds the watermark, and the next sync waits on that same write
instead of submitting a second one. If that write ends without committing, the
next sync submits it again.

A failed conversation is never forgotten. It stays in the source's failed
ledger until it imports, even after the watermark passes it and the provider
stops listing it. Each sync retries up to 10 due failures by id, oldest first,
and keeps slots for them under `--limit`. A quarantined conversation waits 1
hour, then 6 hours, then a day between attempts; an edit at the
provider or `--full` retries it at once. While any conversation is
unresolved, the sync status is `partial` and the result counts `unresolved`;
`gbrain connectors status <provider> --json` lists each one with its next
retry time, and `gbrain doctor` warns that the archive is incomplete. Aborting
a sync or an expired cookie never counts against a conversation. When a
`--full` listing no longer contains a failed conversation (it was deleted at
the provider), the sync drops it and lists it under `gone`.

On a brain that has had a [reference library](libraries.md) attached, a Claude
conversation that arrives without the results of its tool steps, or with a step
in a form gbrain doesn't know, counts as failed too (`tool_results_missing`):
gbrain can't check it for library text, so it saves none of it and tries again
later. The sync, `connectors status` and `gbrain doctor` say how many wait for
this reason.

Long messages are archived whole. A message too large for one page part
continues in the next block under the same speaker and time; redaction runs
over the whole message first.

### Recovering an archive synced before this fix

Two kinds of loss happened before the fix and leave no record a normal sync
can find:

- A conversation that failed three times while the watermark moved past it
  was dropped from the failed ledger and never imported.
- Every message longer than 4,000 characters was cut at 4,000 characters, and
  the sync deleted its download, so the page holds only the start.

One full re-sync recovers both, for conversations the provider still has. It
re-downloads your whole history with your saved session: many requests to the
provider, and pages whose text grows are re-imported (and re-extracted if fact
extraction is on). **Ask the user first**, then run:

```bash
gbrain connectors sync <chatgpt|claude> --full
```

Conversations the provider deleted, or no longer returns, can't be recovered
this way; use the official export if you still have one (`gbrain transcripts
ingest conversations.json` re-imports it in full). Claude failures recorded
before gbrain tracked their organization are held for the same `--full` run
(the sync hint and doctor name the command).

The watermark is deliberately a config scalar, **not** `op_checkpoint`:
`op_checkpoint` stores a completed-key set (no scalar timestamp) and GCs rows
after 7 days, which would wipe the watermark on any gap longer than a week and
trigger a full re-fetch of your entire history — the exact traffic pattern most
likely to trip a provider's anti-abuse. The config table is durable and never
GC'd.

## Feed imported conversations to Dream

Every imported session (connectors, `gbrain transcripts ingest` of a Hermes
`state.db`, Claude or ChatGPT export) is a `type: conversation` page. Dream's
synthesize phase reads those pages from the database, in the cycle's source
(`gbrain dream --source <id>`), beside any `dream.synthesize.session_corpus_dir`
files. `--date` / `--from` / `--to` filter on the page's `date` frontmatter;
`dream.synthesize.min_chars` and `exclude_patterns` apply as for corpus files
(`exclude_patterns` also keeps a matching page from automatic facts, atoms and
the life chronicle);
a page is judged and synthesized again only after its text changes.

| Setting | Effect |
| --- | --- |
| `session_corpus_dir` set, `conversation_pages` unset | corpus files + conversation pages |
| `gbrain config set dream.synthesize.conversation_pages true` | conversation pages, with or without a corpus dir |
| `gbrain config set dream.synthesize.conversation_pages false` | corpus files only |
| `dream.synthesize.since` | if set, discover only pages whose frontmatter date meets the [synthesis cutoff](cron-schedule.md#resume-synthesis-without-processing-the-backlog) |

With neither a corpus dir nor `conversation_pages` set, synthesis is not
configured; when the source holds conversation pages the phase warns
`conversation_pages_not_consumed` and names the opt-in command (synthesis makes
paid model calls, so it never starts on its own). Setting the key to `false`
silences the warning.

## Automation lanes

Scheduled sync is **opt-in per provider** and **daily by default**. It polls your
account on a cadence — that is your account making automated requests, so it is
off until you enable it.

- **Autopilot (preferred, harness-agnostic):** `gbrain autopilot --install`
  installs the right OS tick (launchd / systemd / crontab / container start
  script) and runs the dispatch. It is credential-gated and auto_sync-gated, and
  a dead cookie stops it (and surfaces in `gbrain doctor`).
- **A running `gbrain serve --http`:** looks every 10 minutes whether a daily sync is due and runs it, on PGLite and
  Postgres. Nothing to install. A service that failed is left alone for 6 hours. A sign-in with a name of its own goes along once its source is named.
- **Host cron (daemonless):** `0 6 * * * gbrain connectors sync --all` (daily). It exits 1 when a
  provider refused the run (`auth_required`, `forbidden`, `rate_limited`) or its conversation list
  failed; a run that stopped at its own limit exits 0 and continues next time.
  Tune the floor with `gbrain config set connectors.sync_floor_min <minutes>`
  (default 1440).

`connectors.<p>.auto_sync` is the owner's switch for every unattended run:
`connectors sync --all` syncs only providers whose `auto_sync` is on (it names
each one it skips on stderr), and a queued `connector-sync` job rechecks it when
it starts and returns `skipped` (`reason: auto_sync_off`) if it was turned off
while the job waited. Only an explicit `gbrain connectors sync <provider>`
(inline or `--background`) syncs a provider with `auto_sync` off.

On PGLite (the default engine, no worker daemon) sync runs inline; on Postgres,
`--background` submits a `connector-sync` minion job, or `connector-sync-account`
for a sign-in with a name (one at a time per sign-in).

## Import from the web admin

The server of `gbrain serve --http` offers the same import to its admin page (`features.conversation_imports` in
`GET /admin/api/v1/capabilities`), for the owner's admin session only, with the CSRF token for changes:

| Call | What it does |
|---|---|
| `GET /admin/api/v1/conversations` | For each service: its sign-in, a `notice` its owner reads before connecting (Perplexity has one), the daily sync, the unsure conversations, and the last run with its progress |
| `POST /admin/api/v1/conversations/<provider>/run` `{"kind": "preview" \| "sample" \| "all"}` | Starts a run and answers at once. `sample` fetches up to 5 conversations |
| `POST .../<provider>/stop` | Stops within seconds. What is saved stays, and `all` goes on from there. A sync that was started elsewhere, for example in a terminal, has to be stopped there: then this answers 409 |
| `POST .../<provider>/decide` `{"same": [ids], "as_new": [ids]}` | The owner's answer about unsure conversations, like `--same` and `--as-new`. The next `all` acts on it |
| `POST .../<provider>/daily` `{"on": true}` | `connectors.<provider>.auto_sync` |

These calls are for the sign-in without a name of its own. A run belongs to the server: it goes on when the page is closed, and a run that a restart cut off says so. One run per
service at a time, queued syncs (`--background`, autopilot) and `gbrain connectors sync` included: a second one gets 409.

## Config keys

| Key | Default | Meaning |
|---|---|---|
| `connectors.source_id` | `default` | Source the pages land in. |
| `connectors.sync_floor_min` | `1440` | Scheduled-sync cadence floor (minutes). |
| `connectors.embed_kickoff_min_pages` | `25` | Embed backfill after a run importing ≥ this many pages. |
| `connectors.doctor_stale_hours` | `72` | `gbrain doctor` flags a stalled auto-sync past this. |
| `connectors.<provider>:<name>.source_id.<sign-in>` | — | Source named for that one sign-in. Set by `connectors sync --account <name> --source <id>`, not by hand. |
| `connectors.<p>.auto_sync` | off | Opt-in scheduled sync for a provider. |
| `connectors.<p>.last_sync_at` | — | Stamped each run (staleness gate). |
| `connectors.<p>.auth_error_at` | — | Stamped on a dead credential. |
| `connectors.<p>.watermark_iso` | — | Incremental watermark. |

For a sign-in with a name, `<p>` is `<provider>:<name>` in the last three keys.

Env override for a credential (incident escape hatch):
`GBRAIN_CONNECTOR_<PROVIDER>_COOKIE` / `_TOKEN`.

## Security & posture

- Credentials are session cookies / tokens — password-equivalent. They live
  at `~/.gbrain/connectors/<provider>.json` (0600, dir 0700), or
  [encrypted](credential-vault.md#connector-sign-ins) in
  `~/.gbrain/credentials.json` once encryption is on, and never in the DB, `sources.config`, the config planes, or any op payload. The only
  network egress is to the provider's own host.
- Transcripts are redacted (secret patterns) before any page is written, exactly
  as the export-file lane does; the spool is 0600 and pruned after ingest.
- These are ops-facing, local-only operations (the `connectors_status` /
  `connector_sync` ops are `localOnly` and never expose a credential over MCP).
- You are syncing your own conversation data with your own account — the same
  data the provider's official export contains. Keep the cadence polite (daily
  default) so automated polling doesn't risk your account.

## Request bounds

Every run has a hard ceiling, whatever the flags say:

| Bound | Value | When reached |
|---|---|---|
| Requests per run (every request: probe, list pages, conversations, token refreshes, retries) | 10,000 (`MAX_CONNECTOR_REQUESTS_PER_RUN`, about 2 hours at the 700 ms spacing) | `partial`, `stopReason: max_requests` |
| Requests per Claude organization per run | 5,000 (`CLAUDE_MAX_REQUESTS_PER_ORG`) | `partial`, `stopReason: max_requests` |
| Claude organizations listed per run | 100 (`CLAUDE_MAX_ORGS`) | the first 100 are synced; the listing counts as incomplete, so the run is `partial` and the watermark holds |
| List pages per pass (per organization for Claude) | 500 | the listing counts as incomplete (`partial`) |
| Items taken from one list page | the page size asked for (ChatGPT 28, Claude 100) | the rest of an over-long page is fetched on the next page; a page that also ignores `offset` is drift (`partial`), never a silently shortened list |

Lower the bound for one invocation with `--max-requests N` (1 to 10,000) or
`--deadline <duration>` (`90s`, `30m`, `2h`; with `--all` it covers every
provider together). Both are checked before each request and before each retry
wait, so a run never starts a request after its deadline. ChatGPT's token refresh
goes through the same client: it is paced and counted like any other request.

A run that stops at a bound keeps what it imported, leaves the watermark where it
was and records no failure against the conversations it did not reach. Continue
with `gbrain connectors sync <provider>` without `--full`: conversations already
imported are skipped, so each run gets further. (`--full` fetches every listed
conversation again, so a history larger than the ceiling never completes in one
`--full` run.)

## Feasibility caveat (Cloudflare)

`chatgpt.com` / `claude.ai` sit behind bot-management that fingerprints the
TLS/HTTP2 handshake, and `cf_clearance` is bound to a real browser. A server-side
`fetch` with a valid cookie may still draw a challenge, on a 403 or on any other status
(the `cf-mitigated: challenge` header, a challenge page, or a redirect to one). When that
happens the connector reports `forbidden` and points you at the official export lane; it
never loop-retries. Any other 403 (a JSON error body or a `www-authenticate` header)
ends the run as `auth_required` without a token refresh, and a redirect is never
followed (the cookie is only ever sent to the provider's own origin): it ends the run as
`auth_required` too. ChatGPT's token refresh obeys the same rules, so a refused refresh
reports `forbidden`, `rate_limited` or `auth_required`, and `connectors auth` reports
it without probing further. Sustained rate limiting ends the run as `rate_limited` instead of
working through the rest of the history, and five conversation fetches in a row that fail
with a server error or no response stop it as `partial` (`stopReason:
consecutive_fetch_failures`). If server-side fetch is reliably blocked in your environment, prefer
the export-file lane (`conversation-archive`) — it always works.

## Perplexity

<a id="perplexity"></a>

```bash
gbrain custody init --recovery-out <new file>   # once per computer, if you haven't
gbrain connectors auth perplexity --cookie -    # paste `__Secure-next-auth.session-token=<value>`, Ctrl-D
gbrain connectors sync perplexity --dry-run     # then --limit 5, then --full
```

**Before you connect it:**

- Perplexity offers no official way to read your threads, and its
  [terms](https://www.perplexity.ai/hub/legal/terms-of-service) (§5.2) forbid reading its
  site with automatic tools. Whether you do it with your own account is your decision;
  Perplexity could close the session or the account. An agent tells you this and waits for
  your answer.
- The cookie gives full access to your Perplexity account, so GBrain saves it only
  encrypted. Without `gbrain custody`, `connectors auth perplexity` saves nothing and says so.
- This connector was written from what public tools show of Perplexity's answers, not tried
  on a live account. If Perplexity changed something, a sync stops and says so. It never
  takes a shorter answer for your whole history.

**What is saved:** your own threads from the library, one page each under
`conversations/perplexity/`, with every follow-up. After an answer comes a message
"Sources:" with the name and link of each source the answer cites by number (all of them
when it cites none). The page's `transcript_import` keeps the thread's link and its Space.
Threads of other people in a shared Space are not read. Files and pictures are not saved.

**Older pages:** a link to a thread ends in 22 characters or in a long ID with hyphens. Both
stand for the same thread, so a page another program saved is found by either one. If such a
page has an answer but not its sources, GBrain saves the sources on a page of its own and
leaves the older one as it is ([more](#conversations-another-program-already-saved)).

**When it stops:**

| You see | Meaning | What to do |
|---|---|---|
| `auth_required` | the session has run out or was signed out | copy the cookie again |
| `forbidden` | Perplexity's bot protection (Cloudflare) refuses requests that don't come from a browser | save the threads from your browser, below |
| an error with "shape drift" | Perplexity changed its answers | update GBrain, or report it; nothing was skipped silently |
| single threads stay "not archived yet" | Perplexity no longer hands out some old or expired threads | nothing; the next syncs try them again |

### Save the threads from your browser

This needs no saved cookie, and the requests come from your own browser, so the bot
protection normally lets them through. The same terms apply.
Open [perplexity.ai](https://www.perplexity.ai) where you are signed in, open the
developer tools, paste this into the console and wait. It asks for one thread per second and
saves files named `perplexity-threads-1.json`, `-2.json` and so on, with up to 200 threads
each. Allow several downloads if the browser asks.

```js
(async () => {
  const api = 'version=2.18&source=default', blocks = ['markdown_block', 'sources_mode_block', 'web_result_block', 'plan_block'];
  const ask = async (path, body) => {
    await new Promise(done => setTimeout(done, 1000));
    const answer = await fetch(path, body && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    if (!answer.ok) throw new Error(`HTTP ${answer.status}`);
    return answer.json();
  };
  const names = new Set(), failed = [];
  for (let offset = 0; ;) {
    const answer = await ask(`/rest/thread/list_ask_threads?${api}`, { limit: 100, offset, ascending: false, search_term: '', exclude_asi: false });
    const rows = Array.isArray(answer) ? answer : answer.threads, before = names.size;
    if (!rows.length) break;
    for (const row of rows) names.add(row.slug ?? row.uuid);
    if (names.size === before) { console.warn('The list repeats itself. Some threads may be missing.'); break; }
    offset += rows.length;
  }
  let threads = [], files = 0, done = 0;
  const save = () => {
    if (!threads.length) return;
    // Leaves out access tokens and everything GBrain doesn't read.
    const text = JSON.stringify(threads, (key, value) => (/token/i.test(key) || (key.endsWith('_block') && !blocks.includes(key)) ? undefined : value));
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
    link.download = `perplexity-threads-${++files}.json`;
    link.click();
    threads = [];
  };
  for (const name of names) {
    try {
      let thread = null, next = 'offset=0';
      const entries = new Map();
      for (;;) {
        const answer = await ask(`/rest/thread/${encodeURIComponent(name)}?${api}&with_parent_info=true&with_schematized_response=true&from_first=true&limit=100&${next}`), before = entries.size;
        thread ??= answer;
        for (const entry of answer.entries) entries.set(entry.backend_uuid ?? entry.uuid, entry);
        if (!answer.has_next_page) break;
        if (entries.size === before) throw new Error('the thread does not go on');
        next = answer.next_cursor ? `cursor=${encodeURIComponent(answer.next_cursor)}` : `offset=${entries.size}`;
      }
      threads.push({ ...thread, entries: [...entries.values()] });
    } catch (error) { failed.push(`${name}: ${error.message}`); }
    if (++done % 20 === 0) console.log(`${done} of ${names.size}`);
    if (threads.length === 200) save();
  }
  save();
  console.log(`Saved ${names.size - failed.length} of ${names.size} threads in ${files} file(s).`, failed.length ? `Not saved:\n${failed.join('\n')}` : '');
})();
```

Then import the files. Importing them again, or syncing later, makes no second copies:

```bash
gbrain transcripts ingest ~/Downloads/perplexity-threads-*.json --dry-run
gbrain transcripts ingest ~/Downloads/perplexity-threads-*.json
```

**The official export** is at [Account → Export my data](https://www.perplexity.ai/account/details).
Perplexity doesn't say what is in it, so GBrain doesn't read it yet. If you have one, an
[issue](https://github.com/garrytan/gbrain/issues) with the names of its files and fields
(without their content) helps to add it.

## Troubleshooting

<a id="chat-connectors-troubleshooting"></a>

| Symptom | Cause | Fix | Who acts | Consent | Verify |
|---|---|---|---|---|---|
| `forbidden` | Cloudflare/bot challenge on server-side fetch | Use the official export + `gbrain transcripts ingest` | user (downloads the export); agent ingests it | none | `gbrain connectors status --json` |
| `partial` with `stopReason: max_requests` or `deadline` | the run reached its request ceiling, `--max-requests` or `--deadline` ([request bounds](#request-bounds)) | Run `gbrain connectors sync <provider>` again, without `--full`; imported conversations are skipped | agent | `credentials` | `gbrain connectors status --json` |
| `connectors sync --all` prints `Skipped <p>: connectors.<p>.auto_sync is off` | that provider's owner has not opted in to unattended sync | Nothing, or sync it once explicitly with `gbrain connectors sync <p>`; `gbrain config set connectors.<p>.auto_sync true` opts in | user (decides on unattended sync) | `credentials` | `gbrain config get connectors.<p>.auto_sync` |
| `rate_limited` | the provider kept answering 429 after four retries, or asked for a wait over two minutes | Wait, then re-run; the next sync resumes where this one stopped. Don't loop it | agent | `credentials` | `gbrain connectors status --json` |
| `auth_required` with "cannot carry" in the hint | the saved cookie or token holds a line break, control or non-ASCII character (`invalid_header_value`); nothing was sent | Re-copy the Cookie header on one line, `gbrain connectors auth` | user (copies the cookie) | `credentials` | `gbrain connectors status --json` |
| `auth_required` | cookie expired/invalid | Re-copy a fresh Cookie header, `gbrain connectors auth` | user (copies a fresh Cookie header) | `credentials` | `gbrain connectors status --json` |
| `connectors auth` exits 1 with an `[AGENT]` cookie checklist | no credential and nobody at the terminal ([headless lane](#headless-lane-an-agent-without-a-terminal)) | Relay the `[SHOW USER]` checklist; the user pipes the cookie into `gbrain connectors auth <provider> --cookie -` | user (copies the cookie) | `credentials` | `gbrain connectors status --json` |
| `partial` | a conversation failed to fetch or import, the conversation list failed, or `--limit` capped the run | Re-run. A failed conversation is retried and holds the watermark until it imports. One that failed three times at the same update time is quarantined instead: it no longer holds the watermark and later syncs retry it on a backoff until it imports | agent | `credentials` (fetches from the provider again with the saved session) | `gbrain connectors status --json` |
| `partial` with `unresolved`, doctor says "archive incomplete" | conversations not archived yet | Nothing to do: sync retries them automatically. If `held` lists ids (or doctor's fix names `--full`), ask the user, then run `gbrain connectors sync <provider> --full` ([recovery](#recovering-an-archive-synced-before-this-fix)) | agent | `credentials` (`--full` re-downloads the whole history with the saved session) | `gbrain connectors status <provider> --json` |
| conversations or long-message tails synced before this fix are missing | lost before the fix; nothing records them | Ask the user, then run `gbrain connectors sync <provider> --full` once ([recovery](#recovering-an-archive-synced-before-this-fix)) | agent | `credentials` | `gbrain connectors status <provider> --json` |
| receipt shows drift | provider API shape changed | Affected threads skipped (not lost); export lane still works | agent (reports it) | none | `gbrain connectors status --json` |

## v2 roadmap

An advisor collector for connector health, attachment/image
capture, export-ZIP auto-unwrap, and a nightly spec-target drift probe.
