# GitHub source kind: issues and PRs live in the brain

The `github` source kind mirrors issues, pull requests, comments, reviews,
review comments, labels, assignees, milestones and open-PR CI checks into
brain pages. One page per item, state in frontmatter, the full thread in the
body, wikilinks between linked items and every `#<n>` mention. Closed items
feed the existing dream-cycle atom extraction, so lessons and takes come from
machinery you already run.

The feature is opt-in and dormant until you register a github-kind source.

## Setup

### 1. Create a fine-grained token

A fine-grained PAT with read permission on `Issues` and `Pull requests`
(plus `Metadata`, which is mandatory) for the repos you want to track. The
token comes from an environment variable, by default `GH_TOKEN`, set where
`gbrain sync` runs (and `gbrain serve --http` if you use the webhook), or from
the credential vault. It is never stored in the brain.

To use a saved token, leave `GH_TOKEN` empty, save the token once, register the
source (step 2), then allow it. The last command shows which repositories the
source would read and asks you first:

```bash
printf '%s' "$MY_TOKEN" | gbrain creds set github --stdin
gbrain creds use github on --source gh
```

Private repositories that weren't in that list are not read until you allow them
the same way. More: [Exa and GitHub keys](credential-vault.md#exa-and-github).

### 2. Register the source

```bash
export GH_TOKEN=github_pat_...
gbrain sources add gh \
  --kind github \
  --scope auto
```

`--scope auto` discovers every repo you own, collaborate on, or belong to as
an org member. Pin an explicit list instead:

```bash
gbrain sources add gh \
  --kind github \
  --scope repos \
  --repos owner/one,owner/two
```

Options:

| Flag | Meaning | Default |
|---|---|---|
| `--token-env <var>` | env var holding the token | `GH_TOKEN` |
| `--scope auto\|repos` | auto-discover vs explicit list | `auto` |
| `--repos a/b,c/d` | repos when `--scope repos` | none |
| `--dir <path>` | managed page directory | `$GBRAIN_HOME/clones/<id>-github` |

Repo names are matched case-insensitively everywhere (GitHub treats them
that way); pages and state always use the lowercase form. The `gh_handle`
and `gh_involvement` config keys are reserved: tolerated when present,
ignored by the sync.

### 3. Sync

```bash
gbrain sync --source gh          # delta sweep since the last run
gbrain sync --source gh --full   # full reconcile incl. deletions
```

The first sync is a full bootstrap and may take a while on large histories
(the API rate bucket throttles it; every item is written atomically, so
interruptions resume on the next run). Subsequent sweeps use the `since`
filter and only touch changed items.

Dream cycle and autopilot pick the source up automatically: the cycle's
`sync` phase runs every registered source, and the `extract` and
`patterns` phases turn resolved items into atoms and lessons.

## Freshness model

Three layers, fastest to cheapest:

1. **Webhook (recommended)**: event-driven, sub-second item refreshes.
   GitHub pushes the change to you the moment it happens; no polling, no
   standing API traffic. See below.
2. **Poll sweeps** (fallback): `gbrain sync --source gh` on your own cron or
   via autopilot. Zero standing infrastructure. A sweep is one list call per
   repo plus detail calls for changed items. Use it where a webhook cannot
   reach the brain (no public URL, locked-down network).
3. **Full reconcile** (daily recommended): `gbrain sync --source gh --full`
   re-enumerates everything, refreshes strays and deletes pages for items
   that vanished. Backed by the same mass-delete guard as git sources.
   It is the audit that catches anything the webhook or sweeps missed.

### When an item is deleted on GitHub

Its page leaves the brain. Another page you keep in the repository's folder, such as
`gh/acme-example/app/my-notes.md`, stays.

The page is hidden together with what you added to it: takes, timeline entries,
tags and the facts saved in it. For 72 hours `gbrain restore <slug>` brings it back. After that
GBrain keeps a copy that only you can read: `gbrain pages kept` lists it,
`gbrain pages kept restore <id>` brings it back, and `gbrain pages kept erase <id>`
deletes it for good ([what a deletion keeps](memory-boundaries.md)). A sync that
finds the item still gone may hide a restored page again.

The page's file goes with the page, unless it holds text of your own. On a brain without managed writes,
such a file stays on disk and the sync names it:

`[github] the page of gh/acme-example/app/12.md left the brain. Its file … stays: it holds text that did not come from the sync.`

Delete the file yourself once you no longer need it. If the item comes back,
the sync leaves the file alone, and `gbrain sync --full` asks you to move or
delete it first. A normal sync skips an item that hasn't changed since, without
saying so.

Two limits:

- If the page's text was ever changed with gbrain, for example with `gbrain put`
  or a timeline entry, the file stays unless it is still exactly what the sync
  wrote before that. The reason is then `someone changed the text of the page
  with gbrain, and the file may hold their words`.
- Notes that a command read from the file into the brain look like the sync's
  own text, so such a file is still deleted with its page. `gbrain import` does
  that, and so does `gbrain reindex --markdown --repo`. Copy those notes to a
  page of your own.

Every page carries `synced_at` and the API `updated_at` in frontmatter, so
staleness is measurable and the next sweep skips fresh pages.

A sweep with a failing item is partial: it keeps its cursor and does not stamp
the source as freshly synced, so `gbrain doctor`'s `sync_freshness` shows it.
`gbrain sync` prints `Sync PARTIAL [connector_item_failures]` with the failed
item count and pages written (the failure reasons print above it) and exits 1,
on `--source`, `--all` and delegated runs alike; a connector that stops early
without naming a cause prints `[connector_partial]` and also exits 1. Only a
sweep cut short by `--timeout` or cancellation stays `reason=timeout` with
exit 0, because the next sweep continues it.
An item that fails three sweeps in a row is held (below) and the cursor moves
past it. Autopilot keeps a source synced after its first sync; a source that
has never synced stays idle until you run `gbrain sync --source <id>` once.

## Held items

A connector item that fails with an item-scoped error on three consecutive
syncs is **held**: it is recorded in the source's cursor state, and the sync
moves on past it instead of wedging the whole source. A held item is never
skipped silently:

- `gbrain sources status` lists up to 10 held items per source (key, sender and
  subject or title when known, error code, class, first and last failure,
  attempts, next automatic retry), then `+N more; --json lists all`;
- `gbrain doctor` reports a per-source count in the `connector_held_items`
  check;
- the sync summary prints the held count and the retry command;

A held item does not block the source's freshness stamp. To re-attempt:

```bash
gbrain sources status <id>          # what is held and why
gbrain sources retry-held <id>      # schedule every held item (add --dry-run to preview)
gbrain sync --source <id>           # run the re-attempt now
gbrain sources status <id>          # a recovered item leaves the list
```

`gbrain sync --source <id> --full` also clears every hold. A held item whose
upstream copy changes is re-attempted once automatically.

**The thresholds are fixed** so every brain behaves the same way and a held
item always means the same thing:

| Rule | Value | Why it is fixed |
| --- | --- | --- |
| Hold after | 3 consecutive attempted syncs that failed for that item, at the same upstream version | Long enough to ride out a flaky run, short enough that one bad item cannot pin the cursor for days |
| Never counted | Rate limits, and source-level errors (auth, config, writer coordination, lock and statement timeouts, database contention) | They say nothing about the item |
| Circuit breaker | A sync with at least 5 attempted items counts nothing when at least half of them failed transiently, or when at least 5 and at least half failed with the same error code | A provider outage must not hold healthy items |
| Transient retry | A held item whose error was transient (5xx, network, unknown) is retried after 1 h, 6 h, 24 h, then daily, for 7 days; after that it stays held like a content error | Recovers on its own from a provider incident |
| Cap | 100 held items per source; a sync that would hold more stops advancing its cursor and fails with `connector_holds_exhausted` | Many held items means something is wrong with the source, not with items |

The overrides are `gbrain sources retry-held <id>` and
`gbrain sync --source <id> --full`. See
[write refusal reasons](write-refusals.md) for `connector_holds_exhausted`,
`invalid_connector_text` and `connector_fence_below_timeline`.


## Webhook (recommended: instant sync)

Point GitHub webhooks at your `gbrain serve --http` instance:

```bash
gbrain sources webhook set gh --secret <your-secret>
```

The command prints the payload URL, secret and the exact event list to
select. Register the webhook on each repo you track, with events: issues,
pull requests, issue comments, PR reviews, PR review comments, labels,
milestones, assignees, check runs, check suites, workflow runs. Each event
submits a targeted `sync` job that refreshes exactly the item that changed
(check events resolve the linked PR from the payload; events without an
item reference are acknowledged and skipped). When 50 item refreshes are
already waiting for the source, the event is refused with 429
`webhook_backlog_full`; redeliver it from the webhook's Recent Deliveries
once the queue drains, or let the next sweep catch it. A refresh that finds
another sync of the source running is retried after it. Push events follow the
git-source behavior.

Without a public URL, use a tunnel (Tailscale Funnel, ngrok, or any HTTPS
host). The webhook is HMAC-signed per source with the same
`X-Hub-Signature-256` verification as the push webhook. Out-of-scope
repos are acknowledged but never materialized.

## Pages

- Item: `gh/<owner>/<repo>/<number>.md` (numbers are unique per repo across
  issues and PRs, so one namespace is correct).
- Repo card: `gh/<owner>/<repo>/index.md`.
- Frontmatter: kind, repo, number, title, state, status (merged/draft/
  open/closed), review decision, checks pass/fail/pending counts, labels,
  assignees, milestone, URL, `updated_at`, `synced_at`, linked items.
- Body: description, every comment, reviews, review comments with file and
  line references. `#<n>` mentions and Closes/Fixes/Resolves references
  become wikilinks, so graph traversal works across the whole history.
- Text you or an agent wrote on a page stays when the item changes: the sync
  moves it to "Notes added to this page" at the end.

## Retrieval

Mirrored items are fully searchable through the normal `gbrain query` /
`gbrain search` paths (hybrid keyword + vector over title, description,
comments, reviews and checks). Two behaviors worth knowing:

- **Empty-body items** (an issue or PR with no description) render a
  `## Context` block with labels, milestone, assignees and repo, so they
  stay recallable by those facets. Without a body, the chunk would hold
  only the title, and compound titles tokenize poorly.
- **Near-identical pages** (the same PR merged across several mirrored
  repos) are de-duplicated at search time (Jaccard similarity,
  `src/core/search/dedup.ts`). Content recall is unaffected:
  the surviving copy carries the same text, and the hidden copy is still
  reachable via a repo-scoped query or direct slug lookup. If you need
  the per-repo copy to win, include the repo name in the query.

## Rate limits

The client honors `x-ratelimit` headers, backs off on 403/429 and pauses
when the bucket runs low. Pagination follows GitHub's Link header, so large
repositories are never truncated; an enumeration that hits the safety cap
is treated as failed and never reconciled against the brain. A large
bootstrap (tens of thousands of items) runs throttled over a few hours and
resumes where it left off. The sweep cursor only advances after a fully
successful run, so failed items are retried on the next sweep. Steady-state
sweeps use a few dozen calls per hour.

## Removing the source

```bash
gbrain sources remove gh --confirm-destructive
```
