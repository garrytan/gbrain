# Automatic facts drain (PGLite)

**Say to your agent:** *"Are my notes being turned into facts automatically?"*

**Say to your agent:** *"Turn off automatic fact extraction."*

**Say to your agent:** *"Why are pages waiting for fact extraction?"*

Every eligible page write (`put_page`, capture, sync) queues one `facts-absorb`
job that extracts the page's facts with a chat model. A Postgres brain runs
those jobs on its job worker (`gbrain jobs supervisor`). If no worker runs them
there, `gbrain dream` warns in its `facts_drain` line once a job has waited
longer than `GBRAIN_QUEUE_NO_WORKER_WARN_HOURS` (default 1) with no job started
in that time, and names the fix: `gbrain jobs supervisor start`. A PGLite brain has no
background worker, so gbrain runs them inside the processes that already own
the brain:

- a resident `gbrain serve` (stdio, the recommended PGLite lifecycle);
- `gbrain serve --http`;
- the dream/autopilot cycle, as the `facts_drain` phase.

No command is needed. This is **on by default**. Each extracted page is one
paid chat call to the configured facts model (`facts.extraction_model`). Unset,
that is `anthropic:claude-haiku-5-5` when the reasoning tier resolves through
Anthropic, and the reasoning tier's default otherwise (`gbrain models` shows
which); `gbrain config set facts.extraction_model <provider:model>` picks
another.

To turn it off:

```bash
gbrain config set facts.extraction_enabled false
```

That key is the brain-wide facts-extraction switch, so it also stops the
write-time extraction that queues the jobs.

## Conversations you keep out

A conversation that matches your `dream.synthesize.exclude_patterns` gives no
automatic facts: a saved or compacted session, a conversation page, or a
meeting, Slack, email or iMessage page. Without a list every conversation is
used. gbrain looks at the text, the timeline, the raw transcript file, the slug
and the title, and asks again right before each model call. If the list can't
be read, nothing is sent and the page or session waits.

```bash
gbrain config set dream.synthesize.exclude_patterns '["project-x","^private:"]'
```

The same list also decides for [atoms and synthesis](chat-connectors.md#keep-conversations-away-from-the-model).

- A session is one conversation: a word in one of its files keeps all of them out.
  Its files wait unsent and are deleted after the usual time for unread ones (90 days
  by default).
- A plain word is found in a page of any size. Another pattern is tested on the whole text
  at once; a page over 24 MB can't be tested that way and is left out.
- A page whose `derived_from` or `source_slug` names an excluded conversation is
  left out too. If a note doesn't say what it was made from, gbrain can't tell.
- Other notes are used, also when they contain one of the words.
- Text you hand over yourself with `extract_facts` is sent.

## Catch up on skipped facts

**Say to your agent:** *"Which pages have no facts because extraction was off?"*

```bash
gbrain facts catch-up --since 2026-12-01                        # counts and cost, nothing is sent
gbrain facts catch-up --since 2026-12-01 --apply                # makes the facts, once the user agrees
```

The command takes pages recorded as skipped because extraction was off, a
conversation was excluded or a write had no authority. A page that was excluded
is taken only once the exclusions allow it. With `--since` it also takes pages
changed since that date that have no record, such as those of a sync of more
than 50 pages, which makes no facts. Conversations on your list are never sent.

- Without `--apply` nothing is sent. Show the user the pages, the model and the
  estimated cost, and add `--apply` only once they agree. `--max-usd <n>` stops
  the run at an amount, if they want one: a call starts only if its highest
  possible cost still fits.
- One run takes up to 100 pages; `--limit` changes that. Run it again for the rest.
- With the default model, `anthropic:claude-haiku-5-5`, 100 notes cost at most about $0.13, and usually less. A larger
  model costs many times that. The preview names the model that will run (`facts.extraction_model`) and uses its price.
- Facts have to be on for `--apply`. Switching them on also starts automatic
  facts from new pages, and the waiting sessions are then read by themselves,
  under the same exclusions. Session files that haven't been read aren't deleted
  while facts are off. Afterwards they get the full time again, counted from the
  first sweep that finds facts on. Without a sweep in the last three days they stay.

## When it runs

`gbrain serve` (stdio and `--http`) checks every 10 minutes on its own timer.
Stdio serve runs a drain on a check that saw no MCP traffic since the previous
one, and at least every 30 minutes under sustained traffic, so a page written
to a quiet serve is extracted within about 20 minutes. `serve --http` runs a
drain on every check. A check that falls while a delegated sync owns the
serve is skipped, so the 30-minute bound does not hold during an uninterrupted
delegated sync. The cycle phase runs once per cycle. Each run takes one job at
a time with a short pause between jobs, so foreground MCP calls interleave
with it.

On shutdown the in-flight job is stopped and returned to the queue without
counting an attempt.

## Spend caps

| Key | Default | Bounds |
|---|---|---|
| `facts.drain_budget_usd` | `1.00` | priced spend of one run |
| `facts.drain_daily_budget_usd` | `5.00` | priced spend of all runs in the last 24 hours |
| `facts.drain_max_jobs` | `50` | jobs one run takes |

Before each job the drain checks that the job's worst case (the page text, at
most 8,000 characters, plus the output-token cap) fits the remaining run and
daily budget; it stops the run otherwise. The first run on a brain prints the
queued page count, the estimated spend, the caps and the opt-out command, on
stderr and as a `facts_drain_first_run` notice on the next MCP call:

```
[gbrain notice facts_drain] Automatic fact extraction is on: 12 queued page(s), about $0.01 with anthropic:claude-haiku-5-5, at most $1.00 per run and $5.00 per day. To opt out: gbrain config set facts.extraction_enabled false
```

A model with no known price runs under the default caps with a warning. Once
you set either spend cap, an unpriced model refuses instead, and the fix tells
the agent to look up the model's rate and register it with `gbrain pricing set`.

## Deferrals

The drain never drops work. Every stop other than an empty queue leaves the
remaining jobs queued with no attempt counted, records the reason, and raises
one `facts_drain_deferred` notice per reason per process:

| Reason | Meaning | Next step |
|---|---|---|
| `no_key` | No chat provider key (OpenAI or Anthropic) | The user adds a key; `gbrain providers list` shows what each provider needs |
| `extraction_unavailable` | The facts model's provider is not configured | Point `facts.extraction_model` at a model with a key |
| `budget_exhausted` | The per-run cap was reached | Nothing (the next run continues), or raise `facts.drain_budget_usd` after asking the user |
| `daily_budget_exhausted` | The 24-hour cap was reached | Nothing (budget frees as the window moves), or raise `facts.drain_daily_budget_usd` |
| `job_over_budget` | One job's worst case is above the per-run cap | Raise `facts.drain_budget_usd` |
| `no_pricing` | Unpriced model under a cap you set | Register the rate with `gbrain pricing set` |
| `provider_halted` | The provider refused calls (auth, billing, rate limit) | Wait for the cooldown, or fix the key |

A keyless brain stays silent while nothing is queued. A worker that runs a
`facts-absorb` job without a key (for example a keyless `gbrain jobs work` on
Postgres) also returns it to the queue for 30 minutes instead of completing it
empty, so the backlog is extracted once a key exists.

## Status

```bash
gbrain doctor --only facts_drain --json
```

The `facts_drain` check reports whether extraction is on, the queued backlog,
the last run (owner, outcome, pages extracted, spend), the 24-hour spend, and
the last deferral with its fix. It warns when jobs wait on a deferral, or when
jobs are queued and no drain ran in the last 45 minutes (no serve or cycle owns
the brain); the fix then is `gbrain dream --phase facts_drain`. The same status
is the `facts_drain` entry of the MCP readiness resource
(`gbrain://capabilities`).
