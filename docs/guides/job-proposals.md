# Job proposals

`gbrain propose` looks at what is already in your brain and lists up to five jobs your agent could take on for you,
ranked by how many minutes each could save you in the next 7 days. Each job says how many things it found, which pages
it found them on, an estimate with its arithmetic, and which installed skill (or which gbrain command) does the job.
Nothing is sent anywhere: no model, embedding provider or other service is called, and no key is needed.

```text
$ gbrain propose
Jobs your agent could take on (last 7 days, ranked by estimated minutes saved in the next 7 days):
1. You owe a reply on 9 email threads.
   about 25 min, one-time (9 threads × 3 min; estimate)
   Pages: email/intro-acme-example, email/hiring-loop, email/offsite-dates ...
   Do it with: skill reply-drafter (claude-code-user); or: gbrain loops list --type unanswered_inbound
   Take it: gbrain propose accept 1 --expect owe_reply@1a2b3c4d
2. 2 people are waiting on you for something you promised or a decision you owe.
   about 8 min, one-time (2 people × 4 min; estimate)
   Pages: email/launch-follow-up, email/contract-question
   Do it with: gbrain waiting
   Take it: gbrain propose accept 2 --expect waiting_on_you@1a2b3c4d
Nothing found for: meeting_prep, repeat_question, bulk_senders, repeat_task, repasted_context.
Estimates are assumptions, not measurements, and jobs overlap, so there is no total. Change one with
gbrain config set propose.minutes_per_unit.<signal> <minutes>; see dollars with gbrain config set value.hourly_usd <rate>.
```

## What it looks for

| Signal | What it finds | Reads |
|---|---|---|
| `waiting_on_you` | People waiting on something you promised, or a decision you owe | open loops (`gbrain waiting`) |
| `owe_reply` | Email threads you owe a reply on (a thread that also holds a promise counts under `waiting_on_you`) | open loops of type `unanswered_inbound` |
| `meeting_prep` | Meetings with the same title at least twice in the window, at least once in the next 7 days, and no prep page (no note whose title contains it, and no non-meeting page linking to it) | calendar pages |
| `repeat_question` | A question you asked in two different agents (for example Claude Code and Codex) | the [conversation archive](conversation-archive.md) |
| `bulk_senders` | Senders of three or more threads, or of promotions, social or forum mail, that you have never written to (a thread listing several of them counts once) | email pages |
| `repeat_task` | The same opening request (its first sentence, at least 4 words, not a question) in three or more conversations | the conversation archive |
| `repasted_context` | The same pasted block of 200 or more characters in two or more conversations (Claude Code marks pastes; other agents' sessions have none to find) | the conversation archive |

The three conversation signals share one bounded read of the archive (at most 8 MiB of page text leaves the database)
and count conversations, not day pages: a conversation that runs over several days counts once, and so does one
archived into two sources. They read only pages whose speaker marker the archive wrote for you and gbrain trusts, so a
headless or scripted session the importer could not tie to you is read as nobody's. On those pages they read only your
messages, skip slash commands and the harness's own bookkeeping, and treat pasted text as paste even when the archive
split a long message across blocks or pages. Pages are read in part order (part 10 after part 9), and a paste carries
from one page to the next only between consecutive parts of one day; a paste split across pages counts the same as
the same paste read whole. A paste cut off before its closing tag never counts as a repeat, and
nothing is saved. When the read stopped at its size limit and a conversation signal found nothing, the listing says
so (`quiet_capped` in `--json`). `repeat_task` suggests `gbrain skillify scaffold <name> --description "<what the task does>"
--dry-run`, a preview that writes nothing; outside an agent, where no skills folder is known, it lists the files under
`<skills folder>` and says how to name one. Accepting
`repasted_context` returns pages to read, not a command that saves the paste. A page saved from it must have readers no
broader than those of every conversation the brief cites, up to three (`readable_by` is set per page, so the same source
is not enough); when that cannot be shown, leave it as a draft. A conversation that began before
the window opens with its first message inside it. The sentences for `repeat_task` and `repasted_context` also say how
many conversations were read.

`--days N` (1 to 90, default 7) sets how far back it looks. Calendar series are counted over four times that window
and the days ahead. Each detector reads a bounded number of rows. The sentences carry counts only: never a name, a
subject, a question or any other page text. `--examples` adds up to three page titles per job, on your own terminal
only, as quoted text with control characters removed; agents over MCP never get titles.

## Estimates

Every estimate is units counted in your brain times a stated number of minutes per unit. The minutes are assumptions,
printed with every job so you can check and change them:

| Signal | Minutes per unit | Kind |
|---|---|---|
| `owe_reply` | 3 per thread | one-time: the threads waiting now |
| `waiting_on_you` | 4 per person | one-time: the people waiting now |
| `meeting_prep` | 8 per meeting | the meetings in the series in the next 7 days |
| `bulk_senders` | 0.25 per thread | per week: bulk threads a week, from the window |
| `repeat_question` | 3 per repeat | per week: repeats beyond the first, from the window |
| `repeat_task` | 5 per repeat | per week: conversations beyond the first that opened with the same request |
| `repasted_context` | 2 per repeat | per week: conversations beyond the first that got the same paste |

Jobs are ranked by minutes in the next 7 days (a one-time backlog counts once, a weekly rate one week). Minutes are
rounded down (under 5, to the minute; from 5 up, to a multiple of 5). Jobs overlap, so nothing adds them up.

- Change a figure: `gbrain config set propose.minutes_per_unit.<signal> <minutes>` (more than 0, at most 120).
- See dollars: `gbrain config set value.hourly_usd <rate>` (more than 0, at most 10000), or `--hourly-usd <rate>` for one
  run. gbrain never assumes a rate, so with none set there are no dollars. `--no-usd` hides them for one run.
- Skip a job: `gbrain config set propose.signals.off bulk_senders,meeting_prep` (a comma-separated list of signals).

A stored value out of range is ignored, the default stands, and the run prints a `propose_config_ignored` notice naming
the key.

## Which skill does the job

An installed skill can say which jobs it does, in its SKILL.md front matter (gskills' registry uses the same shape):

```yaml
gbrain_jobs:
  - signal: owe_reply                 # one of the signals above
    job: Draft replies to threads you owe   # one line, at most 80 characters
    requires: [gmail]                 # any of gmail, calendar, transcripts
    est_minutes_per_unit: 2           # optional: the skill's own estimate
    install: <how to install it>      # optional; gbrain never shows or runs it
```

The field is optional. A skill that declares a job, and whose `requires` this brain meets (a synced Google source that
reads mail or calendar, or one of your archived conversations), does that job ahead of the word match below; when several
qualify, the first in catalog order wins. Its job line shows beside the skill, and its `est_minutes_per_unit` as "the
skill's own figure: about N minutes each, estimated" under gbrain's own estimate. gbrain never ranks on that figure and
never shows `install`. gbrain reads only skills already in a built skill index: rebuild the
index after adding the field, for Claude Code with `gbrain skills index build --catalog claude-user --dir ~/.claude/skills
--harness claude-code` (each harness's command is in the [skill resolver guide](skill-resolver.md#build-a-catalog-per-harness)). It never reads a deprecated, ineligible or hidden skill, and never one from a
catalog that shows names only (a cloned repository's skills), whose author it does not trust to claim one of your jobs. An entry naming a signal this gbrain does not know is ignored with a `propose_skill_jobs_ignored` notice;
`gbrain skills check <skill folder>` lists it, and any entry it had to leave out, as a row.

Otherwise, for each job, gbrain asks the [skill resolver](skill-resolver.md) which installed skill fits, using the same word match
as `gbrain skills resolve --text`. It sends a fixed description of the job (for example "reply to email threads I
owe an answer"), never the job's own text, and it runs with skill vectors and the model picker off, whatever your
resolver settings say. When no skill matches, or no skill index is built, the job names the gbrain command that does
it. Every job keeps that command as `fallback_command` in `--json`.

## Answering a job

`gbrain propose accept <rank> --expect <signal>@<list id>` takes the job at that rank in the exact list you just read;
every listing prints this line with its own list id. The rank resolves against the last list `gbrain propose` printed for a person on this brain
(a `--json` run stores its list too and prints it as `list_id`; MCP `propose_jobs` stores nothing, so an agent's listing
never moves your ranks), for 3 days:

- `propose_list_changed`: a newer listing replaced the one you read (even with the same job at that rank, its window,
  rate or estimate can differ), or the job changed since the listing: its count (new mail, a closed loop, a meeting that
  passed), or its pages with the same count (one reply closed and another arrived), so the estimate would no longer fit
  the pages kept with it. `gbrain propose accept <signal> --expect <signal>@<list id>` is refused the same way when
  that list does not include the signal. A job turned off with `propose.signals.off` after the listing says so instead. Nothing was
  recorded; run `gbrain propose` and choose again. `--expect <signal>` without the list id checks only the job at that
  rank; anything after the list id is refused.

When the listing could not store its list, it prints `gbrain propose accept <signal>` instead of a rank.
- `propose_list_stale`: there is no list from the last 3 days. Nothing was recorded; run `gbrain propose` first.

`gbrain propose accept <signal>` takes the job as found now (today's count, the default 7-day window and your stored
rate), and `gbrain propose decline <rank|signal>` works too. Agents call `propose_decide`
with `{"signal": "...", "decision": "accepted"|"declined"}`, plus `days` when they listed with `propose_jobs` over a
window other than 7 days, and `offer`, the job's offer id from `propose_jobs` (a hash of its window, count, minutes,
rate and pages under that connection's sources). With `offer`, an accept whose job changed since the listing is refused
with `propose_list_changed` and nothing is recorded, so the stored estimate and pages are the ones offered.

Accepting keeps the estimate you were shown (your rate included) and the job's pages (for `meeting_prep`, every meeting
in the series in the next 7 days that the estimate counted, up to 100; the brief names the earliest), and repeating the accept
changes neither; declining and accepting again starts a new record. Accept then prints a first unit of work, a preview:
only the acceptance is saved and no work has started. When the listing named an installed skill for the job, the
brief names it too (`brief.skill` in `--json` and `propose_decide`):

```text
$ gbrain propose accept 1 --expect owe_reply@1a2b3c4d
owe_reply (rank 1): accepted (verified in the stored state).
Estimate kept: about 25 min, one-time (9 threads × 3 min; estimate).
First unit (a preview: only your acceptance was saved; no work has started):
  Draft a reply to each of these threads, oldest first, for the owner to review. Send nothing.
  - email/offsite-dates (source mail)
  - email/hiring-loop (source mail)
  - email/intro-acme-example (source mail)
  Do it with: skill inbox-helper (claude-user), which says it can "Draft replies to threads you owe"
  Command: gbrain loops list --type unanswered_inbound
Track it: gbrain propose status
```

`propose_decide` returns the same brief as `brief` (page refs only, never titles or text); a connection with a trust
floor gets it without page refs or estimate (`items_withheld` and `estimate_withheld: trust_floor`), and a remote
caller sees the estimate under its own sources. The answer is stored in the
first-session record (`onboarding.first_session` in the database config, on a brain with or without a git repository)
and read back before it is reported: `verified: true` means the store holds it. When the read-back does not match,
the CLI exits 1 and MCP returns `propose_answer_unverified`; run `gbrain propose --json` to see what is stored.

## Status

`gbrain propose status` shows each accepted job three ways:

- **Estimate**: the estimate kept at accept.
- **Measured**: progress on the job's own pages since you accepted. For `owe_reply` and `waiting_on_you`, a page counts
  when one of the loops the job counted on it closed as done (a mute, a drop or an expiry does not count, and neither
  does a newer loop on the same page; a job accepted before loops were stored counts any of the page's loops). For
  `meeting_prep`, a meeting counts when a page linking to it was created after you accepted and before the meeting
  started (a note written afterwards is a recap, not prep; a meeting whose start is not a real date is skipped). `bulk_senders`, `repeat_question`, `repeat_task` and `repasted_context` say "not measured" rather
  than 0. A read that fails says "unavailable", never 0.
- **Logged**: actions agents logged to the [action ledger](action-ledger.md) with approval rule `propose:<signal>`
  ("at least N" when the ledger read hit its bound).

There is no total.

## Starting from a new brain

A new brain has nothing to look at yet. `gbrain onboard --propose` brings your recent mail, calendar and coding-agent
sessions in first, then lists the jobs from what landed. It runs three stages and reports each one, so one that fails
or is skipped never hides the others:

1. **Mail and calendar.** Every Google source you already connected syncs once, without embedding, inside the run's
   time budget (`--budget-ms`, default 2 minutes). A sync that runs out of time is reported `partial` and picks up where
   it stopped next time. With no Google source the stage is skipped and names `gbrain google setup`; the run never
   connects an account for you. Coverage shows how far back mail goes, whether the calendar is readable, and how many
   threads were active in the window. If you turned on open-loop extraction before, the sync queues it as usual, under
   its own daily cap (`loops.extraction_max_usd_per_day`).
2. **Coding-agent sessions.** The run looks for Claude Code, Codex and OpenClaw sessions from the window (`--days`,
   1 to 30, default 7) on this machine and shows what it found. Nothing is imported until you say yes: at a terminal it
   asks once; elsewhere it stores a decision that expires in 24 hours and prints the command that accepts it
   (`gbrain onboard --propose --history-decision <id>`). `--import-history` is the yes up front. Sessions are never
   imported into a shared, team or member-bound brain, or with the conversation archive off.
3. **Jobs.** The ranked list, the same as `gbrain propose`, with the same `accept` commands.

```text
$ gbrain onboard --propose --import-history
Mail and calendar: done.
  mail: mail complete back to 2026-10-21; calendar complete; 42 thread(s) active in the last 7 days
Agent sessions: done, 12 session(s) imported.

Jobs your agent could take on (last 7 days, ranked by estimated minutes saved in the next 7 days):
1. You owe a reply on 9 email threads.
...
```

No model is called and no key is needed. `--no-google` skips the sync, `--no-ingest` skips both ingest stages, and
`--yes` never prompts (it offers the import instead of running it). For an agent, the whole run in one call is:

```text
gbrain onboard --propose --import-history --yes --json
```

The JSON (`schema: gbrain.onboard_propose`) lists `stages` (each `done`, `partial`, `pending`, `offered`, `skipped` or
`failed`, with a `reason` and the `next` command where there is one), `coverage`, `degraded` and `proposals` (the
`propose_jobs` result). It exits 10 while an imported day is still being written (run it again in a minute), 1 with
`onboard_propose_ingest_failed` when every stage it tried failed and there is still no job, and 0 otherwise.
After `gbrain setup` imports your sessions, it prints the top job and points here.

## Nothing found

An empty list means no detector found a job in the window, not that the brain is empty. `--json` (and `propose_jobs`)
carries `empty.code: propose_nothing_found` with the next step: look further back (`gbrain propose --days 30`), then
connect mail and calendar (`gbrain google setup`). A remote caller gets it as `tell_user_to_run` for the brain host.

## At the start of a session

On a new personal brain, the [first-session suggestion](first-session-suggestion.md) carries the top-ranked job you
have not answered yet. A mail or calendar job waits until a Google source has finished its first sync; a job from the
conversation archive does not. It is one line in that section, worded with counts only, and it names
`gbrain propose` for the pages. It follows the section's own rules: the first 3 sessions within 14 days of setup, and
`gbrain onboarding off` (or `onboarding_off`) turns it off with the rest of the section. A job you declined or
accepted is not offered again. Session start runs no detector: the ranked jobs are worked out after each Google sync
and each `gbrain propose` run while the suggestion is on, stored with the first-session record, and offered only
while they are at most 3 days old.

## Who can see them

Only the owner of the install: the trusted local CLI, a stdio MCP server bound to no member or to the owner, or a
credential bound to the owner member. Any other connection gets `propose_owner_only` and nothing is read or changed.
Over MCP the jobs read only the sources that connection is granted, and a connection with a trust floor is refused,
because the cited page slugs and counts would show what the floor hides. `propose_jobs` writes nothing. An unexpected
failure returns `propose_unexpected` with a reference id that matches a log line on the brain host.

