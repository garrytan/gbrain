# Conversation backfill durable outcomes

`gbrain extract-conversation-facts` stores page-level outcomes in `facts` so
bulk runs, autopilot, and `gbrain doctor` can distinguish finished work from
retryable work without adding another state table.

This is completion authority, not ordinary extracted knowledge. The authority
is deliberately narrow: a marker is valid only for the exact page or transcript
snapshot that was parsed, and only after every required operation succeeded.

## Outcome protocol

The protocol is v2. Its source names carry the version so rows written under
any other protocol version cannot suppress a corrective replay.

| Outcome | `facts.source` | Meaning |
|---|---|---|
| Complete | `cli:extract-conversation-facts:terminal:v2` | Every eligible segment was extracted and inserted successfully, the input remained unchanged, and the terminal write succeeded. |
| Scanned, not extractable | `cli:extract-conversation-facts:non-extractable:v2` | A recognized input was scanned successfully but contained no eligible multi-message segment, or every eligible window projected to deterministic agent noise (`agent_noise_only:nsv=<rules version>`). |
| Unfinished | no matching v2 outcome | Work is pending, failed, was not recognized, changed during extraction, or carries only a marker from another protocol version. |

The non-extractable outcome is intentionally separate from completion. It does
not claim that knowledge facts were extracted. CLI counters, cycle details, and
doctor output preserve that distinction.

## Snapshot identity

Every v2 marker binds `source_session` to the parser input snapshot:

```text
<outcome-source>:<page-slug>:<version-token>
```

There are two token forms.

### Database-backed page body

For pages parsed from `compiled_truth` and `timeline`, the token is:

```text
page-<pages.content_hash>-<effective-date>
```

`content_hash` covers title, type, compiled truth, timeline, and frontmatter.
The effective-date suffix covers the remaining date input used by parsing. This
identity does not depend on JavaScript's millisecond timestamp precision, so two
writes within one PostgreSQL millisecond still produce different tokens when
parser input changes. A page with a null content hash uses a computed
SHA-256 fallback and is verified in-process by both extraction and doctor.

### Raw transcript sidecar

When frontmatter contains `raw_transcript`, the source text lives outside the
page row and may change without changing `pages.updated_at`. Its token is:

```text
sidecar-<SHA-256>
```

The digest covers the exact body given to the parser plus parser-relevant page
metadata: title, type, frontmatter, and effective date. Selection recomputes
the digest before skipping work. A sidecar-only edit therefore reopens the page.

`gbrain doctor` cannot read sidecars in its SQL aggregate, so it enumerates those
pages in bounded batches and calls the same canonical verifier used by
extraction. Doctor and extraction therefore agree after sidecar-only edits.

## Selection and locking

Bulk extraction follows this sequence:

1. Enumerate candidate pages in bounded batches.
2. Filter candidates with matching v2 outcomes.
3. Apply `--limit` to the remaining pages that actually need work.
4. Acquire the source-and-slug advisory lock.
5. Re-fetch the page under that lock.
6. Recompute and recheck the snapshot-bound outcome.
7. Prepare one immutable parser snapshot and process it.
8. Re-fetch and recompute the snapshot before writing an outcome.

The pre-lock check avoids parser, filesystem, and model work for ordinary
completed pages. The under-lock refetch prevents a stale enumeration object
from becoming the certified input. The final comparison prevents an edit that
happens during model or insertion work from receiving a marker for old content.

An edit can occur after the final comparison and before marker insertion. That
is still safe because the marker contains the old version token. Future
selection compares the token, not marker creation time, and reopens the page.

Single-page `--slug` runs use the same under-lock path.

## Strict extraction success

The general `extractFactsFromTurn` API remains best-effort for interactive
callers. It returns an empty array for both a legitimate zero-fact
answer and several model failures.

Conversation backfill instead uses `extractFactsFromTurnWithOutcome`, whose
result separates:

- `{ ok: true, facts: [] }`, a successful extraction with no durable facts;
- `{ ok: true, facts: [...] }`, a successful extraction with facts; and
- `{ ok: false, reason, error? }`, an unavailable provider, provider error,
  refusal, content filter, malformed output, or repeated truncation.

Any failed segment aborts the page attempt. Any `insertFacts` failure also
aborts it. The page receives neither a checkpoint advancement nor a terminal
outcome. Facts inserted by earlier segments may remain temporarily, but the
next claim deletes this command's rows for the page and replays cleanly.

Bulk workers continue past an individual page failure, but they do not hide it.
`pages_failed` counts failed claims, stderr names each page, the CLI exits 1,
the autopilot phase reports `warn`, and receipts/rollups classify the run as
incomplete. A tolerant pool is therefore observable without sacrificing the
rest of a large backfill.

This distinction is load-bearing. Treating a provider outage as a successful
zero-fact response would make a transient failure durable and permanently hide
the page from later runs.

### Bounded windows (#6267)

Every eligible turn reaches the extractor. A gap-separated group with at
least two messages is eligible; inside it, windows close at 30 messages or
when the rendered text (header included) would exceed 6,500 characters, and
the next turn opens a new window. A turn that cannot fit alone is split at
sentence boundaries with its speaker and timestamp repeated on every piece.
Nothing is clipped: an unrepresentable header fails the page before any
model call or prior-fact cleanup, and a window rendered over budget is a
bug that surfaces as a page failure, never as a silent cut. A dense page
therefore takes more extractor calls than before, under the same cost cap.

Pages stamped complete by an earlier release saw clipped input, and their
outcome stays valid because the page did not change. To re-extract them
run `gbrain extract-conversation-facts --source <id> --slug <slug> --force`
(or `--force` without `--slug` for the whole source, after a `--dry-run`
preview of the window count); this spends model calls, so it is the
operator's decision.

## Non-extractable authority

A non-extractable marker is written only when all of the following are true:

- a deterministic or accepted parser format recognized the input;
- ordinary segmentation produced no eligible multi-message segment, or every eligible window projected to deterministic agent noise (`agent_noise_only:nsv=<rules version>`);
- the parser phase was not `no_match`;
- cleanup of prior command-owned rows succeeded (or prior facts are preserved for `agent_noise_only`); and
- the input snapshot was still current immediately before cleanup and write.

Pages with a noise-tagged outcome (`agent_noise_only`, `noise_skipped_windows=`, or `noise_scrubbed_windows=`) also reopen automatically when the scrubber rules version changes or when the operator rolls back to `facts.agent_noise_scrubber=off` (and `shadow` reopens skipped windows) via `shouldReopenNoiseOutcome`.

A `no_match` result stays unfinished so a new parser pattern, optional fallback,
or corrected input can recover it. Oversize pages, disappeared pages, lock
contention, dry runs, aborts, cleanup errors, provider failures, extraction
failures, insertion failures, and outcome-write failures also stay unfinished.

Cleanup errors are never interpreted as "zero rows deleted." Propagating them
prevents a fresh non-extractable marker from coexisting with stale extracted
facts that could not be removed.

## Checkpoints are not authority

Operation checkpoints are only progress hints. They do not prove which page
snapshot was processed, and checkpoint entries do not include a snapshot
token. When a page lacks a matching v2 outcome, the command discards that
page's checkpoint entry and performs a delete-first full replay.

This rule prevents two corruption classes:

- edited text with timestamps older than the old watermark being skipped; and
- command-owned facts being deleted while the checkpoint skips the segments
  needed to recreate them.

Deleting `op_checkpoints` does not reopen pages with matching v2 outcomes.
Deleting or editing an outcome does not make a checkpoint authoritative.

## `--limit` semantics

`--limit N` caps pages that require processing, not completed pages inspected
while finding them. Durable filtering happens before clipping a batch. With a
completed page first and a pending page second, `--limit 1` processes the
pending page rather than consuming the limit on the completed page.

`pages_considered` may therefore exceed `--limit` because it includes durable
outcomes observed during selection. Model-bearing page work does not exceed the
limit.

## `--force`

`--force` bypasses durable outcome selection, ignores saved mid-page segment
progress, and clears the page checkpoint. It still uses delete-first replay,
strict extraction outcomes, advisory locks, and snapshot verification. Force
means "recompute" rather than "relax safety."

## Operator signals

`pages_skipped` retains its existing aggregate meaning. Its reason-specific
subsets distinguish `pages_skipped_unparsed`, `pages_skipped_type_mismatch`,
`pages_skipped_insufficient_turns`, `pages_skipped_since`, and
`pages_skipped_cron_policy` (alongside per-window noise counters
`windows_noise_skipped`, `windows_would_noise_skip`, and
`shadow_stripped_bytes`); speaker-attribution
declines retain `pages_skipped_unrecognized_speaker`. These subsets explain a
skip without adding a second page to the aggregate. `--since` filtering is not
a checkpoint skip, and a parse miss remains retryable. `--json` lists the
first 50 unparsed pages in `unparsed_pages`, each with its `reason` code
(`no_format_line`, `below_floor`, `label_list`, `no_formats`,
`no_message_lines` or `answer_too_long`) and a `cause` that names the closest
format and its score. `answer_too_long` means the model could not repeat the
page's messages within one answer; the page is not sent again until its text or
the model changes.

When the extraction model declines one window (a refusal or a content-filter
stop), that window is retried once as two halves. Whatever still declines is
left out: the page completes with the facts of every window that read,
published as a `window` batch that retires no prior facts, on managed and
unmanaged brains alike. The declined spans are listed in `declined_windows`
(page, start, end, reason; first 50) and counted in `windows_declined`, and
the page is not counted in `pages_failed`. Re-run the page with `--force` to
try a declined window again. A page where every window and half declined
stays unfinished (`failed_pages`). Any other window failure, a rate limit
included, fails the page but keeps the windows finished before it: the page
stays unfinished, and the next run starts at the window that failed. On a page
with no facts yet, the finished windows' facts are visible at once, never wider
than the page itself; on a page that has facts, the old ones stay until the
whole page is done and are then replaced together. Repeated failures can pause
that page as described below, and a paused page keeps its finished windows.

The result also exposes separate durable-outcome, partial-progress, and failure
counters:

- `pages_skipped_completed`
- `pages_skipped_non_extractable`
- `pages_marked_non_extractable`
- `pages_partial` — pages that saved resumable per-segment progress in
  `page_segment_derivations` after stopping mid-page on an early stop, a failed
  model call, an abort signal, or `--segment-limit` (anchoring new-page facts to
  `facts.source_window` and staging re-extraction rows off-table until full
  completion so prior facts stay intact; stale progress invalidates
  automatically when the page body, sidecar, visibility, or extraction context
  changes)
- `pages_failed`
- `budget_cut_pages` — pages stopped mid-page, with sections done and total;
  `failed_section` is set when a failed model call stopped the page
- `pages_retry_paused` (new pauses)
- `pages_skipped_retry_paused` (already paused)
- `retry_paused_pages` (first 50, with the latest failure and window)

The CLI aggregates these across sources. The autopilot backfill phase includes
them in phase details. `gbrain doctor` reports `completed`,
`scanned_not_extractable`, and `backlog` independently.

### Retry-paused pages

`extraction_retry_paused` means the same section failed on three full runs
with the same input and extraction settings. The page is unfinished. Its
previous facts are kept, and automatic runs make no more model calls for it.
Changing the input or effective extraction settings allows a fresh attempt.
Malformed or truncated answers, non-terminal stops, content or size refusals,
and pages with every window declined count. Retries inside one model request
sequence count as one run. Network errors, rate limits, exhausted budgets,
previews, narrowed runs and failed `--force` reruns of a completed page do not
count. A valid empty answer still succeeds. A `--since` run skips an unfinished
page whose earlier runs saved sections: it could not finish the page and would
discard them. It extracts nothing and prints the command that continues.
The doctor check `extraction_input_truncated` lists paused pages separately
from the actionable `conversation_facts_backlog`, and lists every unfinished
page with how many of its sections are saved and how many are left.
To inspect a pause without paying for extraction:

```sh
gbrain extract-conversation-facts --source-id default --slug conversations/example --retry-paused --dry-run --json
```

After reviewing the cause and approving the cost, omit `--dry-run` to retry
that page. `--retry-paused` skips pages that are not paused. `--force` can
also redo completed work; it cannot be combined with `--retry-paused`.

### Preview without model calls

**Say to your agent:** *"Preview which conversations can be read, and explain
why any are skipped."*

```bash
gbrain extract-conversation-facts --source-id default --dry-run --limit 10 --workers 1
```

Dry-run reports segmentation and skip reasons without calling the parser
fallback, fact extractor, or embedding provider. It does not write facts,
durable outcomes, checkpoints, receipt pages, or extraction rollups. When a page
has valid saved mid-page progress and `--force` is not set, dry-run counts and
estimates only the remaining uncompleted segments. Normal source checks still apply; dry-run skips per-page advisory DB locks
so read-only connections can preview without write access. The preview does not estimate how
many facts a later model call would return.

### Verify durable outcomes

Run a small canary twice:

```bash
gbrain extract-conversation-facts --source-id default --limit 10 --workers 1 --max-cost-usd 0.25 --yes
gbrain extract-conversation-facts --source-id default --limit 10 --workers 1 --max-cost-usd 0.25 --yes
gbrain doctor
```

On the second run, unchanged pages should move through durable skip counters.
Edit one page or raw transcript sidecar and rerun; that page should process
again and receive a marker with a new token.

## Maintainer contracts

- Version completion protocols when their success guarantees change.
- Require an exact `source`, page slug, and snapshot-bound `source_session`.
- Keep completion and non-extractable as different sources and counters.
- Re-fetch after acquiring the lock; never certify the enumeration object.
- Revalidate the snapshot before writing either durable outcome.
- Keep sidecar content in the version identity.
- Keep regular-page content hash and effective date in the version identity.
- Never turn model, insertion, cleanup, cancellation, or parser failures into
  successful empty extraction.
- Never classify `no_match` or dry-run output as a durable negative.
- Do not make operation checkpoints completion authority.
- Apply work limits after durable filtering.
- Keep doctor source-scoped by both page and fact `source_id`.
- Give terminal completion precedence if both current outcome rows exist.
- Update CLI and cycle aggregation whenever a result counter changes.

## Focused verification

```bash
bun test test/extract-conversation-facts.test.ts
bun test test/doctor-conversation-facts-backlog.test.ts
bun x tsc --noEmit
```

The focused suite covers checkpoint garbage collection, same-timestamp edits,
edits during extraction, sidecar-only edits, replay over non-v2 markers, provider and
insert failures, cleanup failure, recognized non-extractable scans, retryable
parser misses, post-filter limits, force replay, and doctor accounting.
