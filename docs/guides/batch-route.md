# Batch route for atom extraction

Atom extraction (the `extract_atoms` dream phase) can send its model calls
through Anthropic's Message Batches API instead of one call at a time.
Anthropic charges half the normal per-token price for batched requests. The
catch is time: a batch usually finishes within an hour, and Anthropic promises
an answer within 24 hours, so atoms show up on a later run instead of this one.
The route is off until you turn it on, and it covers atom extraction only.

**Say to your agent:** *"Cut my atom extraction bill in half with the Anthropic batch route."*

**Say to your agent:** *"Show me my open batches and pick up the ones that are done."*

## Prerequisites

- The atom extraction model (`models.dream.extract_atoms`, else the default
  chat model) is an Anthropic model, such as `anthropic:claude-haiku-5-5`.
- `ANTHROPIC_API_KEY` is set where gbrain runs. A subscription login
  (`claude-cli:` models) cannot batch.
- No custom Anthropic base URL or proxy is configured; batches go to
  Anthropic's own endpoint.
- The model has a price (built in, or set with `gbrain pricing set`), so
  gbrain can hold its cost against your budget before it sends anything.
- The brain is migrated (schema v346 or newer). A brain with no git repository
  works the same way: the batch record lives in the database.

When any of these is missing, the phase prints
`model_batch_route_unavailable: <reason>` and runs that time on the normal
route at the normal price. Nothing fails. A phase retried by the job queue
also runs on the normal route, so a retry never waits on a batch.

## Turn it on

```bash
gbrain config set cycle.extract_atoms.route batch
```

Turn it off with `gbrain config set cycle.extract_atoms.route sync`. Batches
already sent are still collected and applied after you turn it off, and a page
still in a batch waits for its answer instead of being asked again at the
normal price.

## What a run does

1. **First run.** For each page the phase would extract, it builds the exact
   request it would have sent, stores it, and leaves the page unmarked. After
   the loop it sends every request in one batch (up to `ai.batch.max_requests`,
   default 10000). The phase summary says how many pages are waiting.
2. **While the batch runs.** Later runs skip pages that are already in a
   batch, so nothing is asked twice.
3. **Next run after the batch ends.** Before it looks for new work, the phase
   downloads the results, stores each answer, and deletes the batch at
   Anthropic. Pages with a stored answer go first, through the same code a
   normal answer goes through, so the atoms are the same as on the normal
   route. The stored text is cleared as soon as the atoms are written.

You don't have to wait for the next scheduled run:

```bash
gbrain batch pickup               # collect ended batches and apply their answers now
gbrain batch pickup --wait 600    # keep checking every 30 seconds for up to ten minutes
```

`pickup` calls no model and sends nothing new. It also leaves embedding the new
atoms to the embedding backfill, so it spends nothing. It runs even when the
route is off, and applies stored answers for chat transcripts as well as pages.
With `--wait` it holds no lock between checks, so other commands can use the
brain meanwhile.

A request Anthropic rejects as malformed, or one that fails twice, goes back to
the normal route on the next run.

## Money

When gbrain sends a batch it holds the worst case for each request at the
batch price against the phase budget (`cycle.extract_atoms.budget_usd`). The
worst case is the request's counted input tokens (or the model's input limit
when counting fails) plus the full output cap. Requests that don't fit under
the budget stay unsent and are tried on a later run. When the results arrive,
gbrain records what Anthropic actually billed, at the batch price, in the same
usage log the normal route writes to, priced with the same `gbrain pricing set`
prices the send used (a model with no price counts its hold as spent). When the
phase runs under an agent's daily spending cap, that cap holds the worst case
until the results arrive and then counts what was actually billed.

The hold counts against that run's phase budget only. There is no separate
brain-wide or daily cap for batches; `gbrain batch status` shows the money
held by open batches and the money spent.

## Privacy

Only pages everyone in the brain can read go into batches by default. Private
pages, pages in restricted folders, everything in an owner-only source, and
every chat transcript stay on the normal route until you allow their source:

```bash
gbrain batch allow <source-id>        # prints the warning below and changes nothing
gbrain batch allow <source-id> --yes  # allows it
gbrain batch revoke <source-id>       # stops it again
```

The warning: Anthropic keeps a batch and its results for up to 29 days, and
batches are not covered by zero data retention. gbrain deletes each batch at
Anthropic once its answers are stored, but until then the text you allow is
held there.

A grant covers the source as it exists now. If the source is deleted and
recreated under the same id, it needs a new grant. Each page is checked again
just before the batch is sent: a page that became private, was deleted, set
`extract_atoms: false`, or whose source turned owner-only or turned atom
extraction off is not sent. Purging a page also clears any stored answer for
it. Deleting a source clears its stored answers, and the next pickup still
collects and deletes its open batches at Anthropic.

## Commands

| Command | What it does |
|---|---|
| `gbrain batch status [--source <id>] [--json]` | Lists batches with their state, request outcomes, money held and spent, and the next step. |
| `gbrain batch pickup [--source <id>] [--wait <seconds>] [--json]` | Collects ended batches and applies stored answers. |
| `gbrain batch cancel <id>` | Asks Anthropic to cancel a batch. Requests it confirms unbilled release their hold; those pages run again later. |
| `gbrain batch release <id> [--yes]` | Frees an unconfirmed or quarantined batch: deletes it at Anthropic if it is there, frees its hold, and asks its requests again later. Without `--yes` it only previews. |
| `gbrain batch allow <source-id> [--yes]` | Lets a private source batch, after the retention warning. |
| `gbrain batch revoke <source-id>` | Stops batching that source. |

These are local commands for the brain owner. There is no MCP tool for them.

## When something looks stuck

`gbrain doctor --only model_batches_stuck --json` warns about:

- **A send that never confirmed** (`unknown_submission`): the connection
  dropped while sending. gbrain never resends the batch as is. `pickup`
  matches it once Anthropic finishes it, by its exact request ids. If after
  25 hours no batch under the key matches, Anthropic never received it:
  `pickup` frees its hold and its pages are asked again on a later run.
  `gbrain batch release <id> --yes` does that now (if Anthropic did receive
  it, those requests are paid twice).
- **A quarantined batch**: its results did not match what was sent (an
  unknown or missing request id). Nothing from it is applied. Look at it with
  `gbrain batch status`, then `gbrain batch release <id> --yes` deletes it at
  Anthropic, counts its hold as spent and asks its pages again.
- **A batch that was never sent** (`preparing`): the process stopped
  between writing the record and sending. Its hold stays until reviewed.
- **A batch past its expiry** that no pickup collected, and **stored answers
  unapplied for more than 3 days**: run `gbrain batch pickup`.

A batch Anthropic no longer has (it answers 404 under the key that sent it) is
released on the next pickup: its pages are asked again later and its hold
counts as spent.

A drain (`gbrain dream --phase extract_atoms --drain`) whose remaining pages
are all waiting on a batch stops with reason `batch_pending` instead of
looping. Run it again, or run `gbrain batch pickup`, once the batch ends.
