# Concurrent writes and durable receipts

Each accepted mutation has a durable request UUID scoped to one brain and one
authenticated principal. A response distinguishes acceptance from commitment.
Keep the UUID and original arguments until the request reaches a terminal state.
A caller may send any `request_id` of 1 to 128 printable ASCII characters; a
non-UUID id maps to a deterministic UUID, receipts echo the original as
`client_request_id`, and the receipt helpers accept either.

**Say to your agent:** *"Update this page without overwriting a newer revision;
use `get_page` and `put_page`, then check the durable receipt."* Or: *"Inspect my
writer owners with `gbrain sources writer status --probe --json` before changing
the setup."*

## Read, edit, and retry

Read an existing page with `get_page` and `include_content: true`. Preserve its
complete `content`, `revision`, and source. Send the edited complete content to
`put_page` with `expected_revision` equal to that revision and a new
`request_id` (or none). Capture replacements, delete, restore, and version revert also
accept the revision precondition. `force: true` is an explicit overwrite choice;
it is mutually exclusive with `expected_revision`.

An omitted replacement precondition means create-only. Even byte-identical
input must pass the precondition first: an old reader cannot turn a stale write
into a successful no-op. A canonical content/tag/timeline/deletion/withdrawal
change advances the opaque logical revision. Embeddings, summaries, and other
derived rebuilds do not. Reverting an older version creates a new revision;
it does not reinstate an old revision token. Legacy partial versions preserve
fields that the old version did not record, including whether the page was deleted.
New versions record deletion state: reverting a tombstone version removes the
canonical file and hides the page; reverting a live version restores them.

Facts, takes, and canonical timeline rows commit with their page. The legacy
`auto_timeline` switch does not suppress that required projection; maintenance
may report zero newly reconciled rows because publication already installed them.

`get_page` and `fetch` assemble canonical page fields, tags, withdrawal state,
and the reported revision from one committed database snapshot. While a
publication is in progress, a reader may see the prior committed snapshot.
Separate calls can observe different committed revisions. Search ranking,
embeddings, and direct filesystem reads are outside this snapshot guarantee.

Search reports `projection_pending` while visible canonical revisions still
need a derived-text rebuild, including when other pages already produce hits
(a page migration 153 left serving its pre-upgrade index does not count).
The resident owner rebuilds queued Markdown and code using revision-checked
snapshots. `gbrain reindex-code --force --no-embed` repairs code metadata through
that owner without changing canonical files or revisions. Exact compatible
vectors survive; missing vectors remain explicitly stale, not silently ready.
Rebuilt outgoing code edges are marked for resolution again, while incoming
edges to unchanged target chunks are preserved. These read diagnostics do not
start repairs or authorize provider spending.

Edge resolution uses a transaction and the same ordered page guards as
projection publication. Candidate chunks are revalidated after locking, so a
resolver cannot certify replacement edges from an older read of their IDs.

Do not regenerate a request ID because the response was lost or a waiter timed
out. Repeat the same operation, arguments, source, and UUID. A committed replay
returns its original result; a terminal conflict/failure is not executed again.
Changing the operation or arguments with the same UUID produces
`idempotency_conflict`. Resolve the conflict and use a new UUID for a new intent.
Relative times, generated capture slugs, and trusted owner/resolver defaults
are frozen at admission so retries cannot drift.

## Text cut short

A program that pipes a page into gbrain can be killed partway. The pipe then
closes exactly as it does after a complete page, so gbrain cannot tell the two
apart by itself. **A command that passes neither flag below is not protected:**
it saves the part that arrived and reports success.

A sender that knows what it is sending can say so. `put`, `capture`, `append`
and `report` take either flag, for text on stdin; the first three take them for
`--file` too:

```bash
produce-page | gbrain put notes/example --request-id "$ID" --expect-bytes 13284
produce-page | gbrain put notes/example --request-id "$ID" --expect-sha256 <64-hex-digest>
```

Take the number or the hash from the text you hold, not from what went through
the pipe. gbrain compares it with the raw bytes it read before it sends
anything. On a difference it refuses with `input_mismatch` (exit 2), saves
nothing, and leaves the request ID unused, so the same command with the whole
text succeeds. The flags are not stored with the write: adding or dropping them
on a retry does not make it a different write.

`put` and `capture` also refuse text that stops in the middle of a UTF-8
character. That catches a cut only when it lands inside a character and an
earlier multi-byte character shows the text is UTF-8, so it does not replace
the flags.

**If a cut page was already saved,** repeating the request ID with the whole
text is a different write and stays refused with `idempotency_conflict`. When
the page is still what that first write saved, the refusal names its revision
(`detail: first_write_revision=<revision>`), and on the brain host it prints the
`put` or `capture` command that replaces it. Send the whole text to that
command. It uses a new request ID and stops with `revision_conflict` if anyone
has changed the page since. Only the caller who made the first write, and who
may read the page, is told the revision. After a cut `append`, remove the extra
text with `gbrain edit`, then append the whole text with a new request ID.

## Repair a file/database disagreement

**Say to your agent:** *"Preview the disagreement between this page's file and
database record. Preserve both originals, show me conflicting fields, and don't
apply the repair until I've reviewed it. Then retry my original memory request
separately and verify the fact, visibility, and provenance."*

`source_changed` can mean the file and database disagree even when Git reports a
clean checkout. `sources reconcile` is an exact-page repair, not a force-write
bypass. It works with an already-claimed active owner before or after managed
activation. It never claims, transfers, activates, changes source checkpoints,
or repairs an absent owner. Run it on the canonical host with an existing trusted
CLI write registration. Both its original and current grants must permit
`put_page` for the selected source and exact slug. A CLI can delegate to its
resident PGLite owner; ordinary
HTTP/MCP tokens and stdio credentials cannot administer reconciliation.

Select the brain, source, and exact slug explicitly. Store the preview outside the
canonical repository:

```bash
mkdir -p -m 700 ~/.gbrain/repair
gbrain sources reconcile workspace people/example --brain host \
  --preview --out ~/.gbrain/repair/example.preview.json --json
```

Without `--out`, preview returns a summary only. Preview never changes canonical
content. The private artifact includes both originals and the proposed result;
keep it out of Git, shared directories, and public reports. Output files use mode
0600 and never overwrite existing files. Inspect the artifact locally in a private
editor, or use `jq '.conflicts' ~/.gbrain/repair/example.preview.json`. This output
contains private content; do not paste it into shared logs or public reports.

Fields present on only one side are preserved. Disjoint nested fields combine;
different values require explicit choices. Absence is not a deletion, timestamps
do not decide which side wins, and arrays are whole values. Tags stay add-only.
Provenance, visibility, withdrawals, protected takes, and safety metadata retain
their existing policies rather than accepting merge overrides.

For conflicts, create a decisions file containing a JSON array:

```json
[
  { "path": "/frontmatter/profile/role", "action": "take_file" },
  { "path": "/frontmatter/obsolete_note", "action": "delete" }
]
```

Other actions are `take_database` and `set_value` (with a `value`). Paths use JSON
Pointer escaping: `~0` for `~`, `~1` for `/` inside a field name. Unknown,
duplicate, overlapping, and protected-field decisions are rejected. Render the
final policy-checked result before applying:

```bash
gbrain sources reconcile workspace people/example --brain host --preview \
  --from ~/.gbrain/repair/example.preview.json \
  --decisions ~/.gbrain/repair/decisions.json \
  --out ~/.gbrain/repair/example.resolved.json --json
```

The command prints only a summary. Inspect the actual resolved content locally
with `jq '.result' ~/.gbrain/repair/example.resolved.json` before approving it.

After reviewing a `ready` preview, generate and retain one UUID:

```bash
REQUEST_ID="$(bun -e 'console.log(crypto.randomUUID())')"
gbrain sources reconcile workspace people/example --brain host \
  --apply ~/.gbrain/repair/example.resolved.json \
  --request-id "$REQUEST_ID" --json
```

If the initial preview was already `ready`, apply that artifact instead. GBrain
rechecks the revision, raw bytes, source identity, owner epoch/binding, and safety
policy before publishing. Changed inputs require a fresh preview, not automatic
overwrite. Lost response or pending receipt: retry the same artifact and UUID.
Terminal conflict: make a corrected preview and use a new UUID. Inspect
`get_write_request` until committed; accepted is not the same as saved. That
helper requires its own operation grant. If it is not granted, replay the same
apply artifact and UUID to inspect the original request without widening grants.

Both originals are retained privately in `~/.gbrain/reconciliation-previews/`,
independently of temporary recovery records and receipt compaction. Backups use
bounded local capacity; capacity or disk failures refuse the repair before
publication. Local history does not protect against disk loss, and forgetting an
active fact does not erase historical backups.

Inspect backups for the exact page using `sources reconcile workspace
people/example --brain host --backups --json`. After reviewing retention needs
and copying any history you want to keep to another private location, remove an
exact returned reference with `--remove-backup <reference>`. Removal is explicit
and refuses nonterminal or recovering requests. It never deletes the page or
changes its immutable receipt. Backups from an interrupted pre-admission attempt
remain private and require operator inspection rather than automatic removal.

After commitment, submit the originally blocked `remember`, capture, or other
edit separately with its own new UUID. Read back the fact, visibility, and
provenance. Repair never silently replays a failed memory intent.

For bounded, read-only verification after sync:

```bash
gbrain sources reconcile workspace --brain host --audit --limit 25 --json
```

Continue with `--after` and the returned `next_after`. `complete` means the end of
the source was reached, not that it is drift-free. Results name scoped slugs and
reasons without page content. Whole-source audit requires a CLI grant without a
slug-prefix restriction. `sources writer activate --dry-run` includes a bounded
drift sample and identifies incomplete samples without authorizing repairs.

### Many drifted pages: classify, then resolve additive drift

When an audit finds many drifted pages, something outside GBrain is usually
editing the canonical files. Classify before repairing anything:

```bash
gbrain sources reconcile workspace --brain host --audit --classify --limit 25 --json
```

Each drifted finding gets a `classification` and its `drift_paths` (paths, rule
outcomes and reasons, never values), and `classified` counts the batch:

| Classification | Meaning | Next step |
| --- | --- | --- |
| `structurally_additive` | Only additive metadata changed: a `contacts` list with entries appended after every stored entry (order and repeats kept) or whose stored rows changed only by an activity date moving forward (a row's `last_used`), an activity date that moved forward (`updated`, `last_*`, `*_last_used`), or a field present on one side only. | Preview with `--auto-additive`, then apply. |
| `additive_with_suggestions` | The above, plus body or timeline lines inserted without changing or removing any stored line. | Read the inserted lines, then preview with `--auto-additive --accept-suggested`. |
| `review_required` | Stored text changed or was removed; or a policy, privacy, title, type, tag, alias or fence change; or a date that moved backward, changed format or is in the future. | Resolve manually as above, after asking the user. |
| `formatting_only` | The parsed content already agrees. | Preview; the result is the database content. |

`file_modified_after_database` says whether the file changed after the page's
last database write, a hint for finding the process that edits files directly.

```bash
gbrain sources reconcile workspace people/example --brain host \
  --preview --auto-additive --out ~/.gbrain/repair/example.auto.json --json
```

`--auto-additive` writes `take_file` decisions only for the paths its rules
cover and lists them in `auto_decided_paths`. Inserted body and timeline lines
are never decided automatically, because an added line can still contradict an
older one ("Correction: the earlier note is wrong"). The structure rules cannot
see that. Read the inserted lines in the private artifact (show them to the
user when the page is private or the claims matter), then add
`--accept-suggested`. If any path needs review, the preview stays
`needs_resolution` and `next_action` says what to ask.

The artifact (format version 2) records each automatic decision with its rule
and an evidence digest of the exact values it judged. Apply and the owner both
re-run the rules against the pinned file and database copies; any change means
a fresh preview. Apply, backups and the retry of the blocked write work exactly
as above.

Atom scan/failure bookkeeping lives outside canonical note metadata so
processing progress does not create new disagreements. Managed atom extraction
checks trusted local source-wide authority and, for filesystem writes, owner
readiness before model work, then journals publication and completion. Retained
accepted output replays without
another model call. Not every legacy maintenance writer runs on the managed path; see
[supported managed work and explicit repair](../architecture/topologies.md#supported-managed-work-and-explicit-repair).

### Lint repairs waiting on a managed brain

The maintenance cycle's lint phase repairs fixable page problems (an LLM
preamble, a wrapping code fence, a missing `created` date) through the
coordinator, the same guarded write `put_page` uses. Lint reads each page's
revision before the file bytes it repairs, checks those bytes against that
revision with the coordinator's own comparison (formatting differences do not
count), and submits against it. A file that disagrees with its database copy is
never rewritten from either side: the page becomes a `managed-write-pending`
issue, the rest of the run continues, and the lint phase ends at `warn`.

**Prerequisites:** a managed brain (persistence enabled) whose source has an
active canonical owner on this host, and a trusted local CLI registration.

**Run:**

```bash
gbrain dream --phase lint --source workspace --json \
  | jq '.phases[] | select(.phase == "lint") | .details'
```

**Expected result:** `fix_pending` counts the waiting repairs and `pending`
lists up to 50 of them. Each carries a stable `code`, a `reason`, the refusal's
own `fix` and a link to this section:

```json
{
  "issues": 4, "fixed": 2, "fix_pending": 1, "lint_fix": true, "write_path": "coordinator",
  "pending": [{
    "file": "people/alice-example.md", "rule": "managed-write-pending", "fixable": false,
    "code": "managed_write_pending", "reason": "file_database_drift",
    "fix": { "argv": ["gbrain", "sources", "reconcile", "workspace", "people/alice-example", "--brain", "host", "--preview"], "next": "run" }
  }]
}
```

| `reason` | Cause | Next step |
| --- | --- | --- |
| `file_database_drift` | The file was edited outside a coordinated write, or it is older than the database copy. | Run the `fix` (a reconcile preview), then resolve and apply it as described in [Repair a file/database disagreement](#repair-a-filedatabase-disagreement). A source with `persistence.adopt_local_edits.source.<id>` on adopts a one-sided edit for `remember`, `capture`, `add_timeline_entry` and `append_page` instead ([file_database_drift](write-refusals.md#file_database_drift)). |
| `held_file` | Sync holds the file because it cannot import it. | Run the hold repair in `fix` (for example `gbrain repair frontmatter --source workspace`), as in [held files](repair.md#held-files). |
| `canonical_file_missing` | The file was removed while lint ran. | Recover the file or import the deletion; reconciliation does not restore missing files. |
| `revision_changed` | Another write published the page while lint ran. | Nothing; the next cycle lints the current revision. `fix` reads the page as it is now. |
| `not_indexed` | The file is not an indexed page of the source (a README or a stray file). | Nothing; lint never rewrites unindexed files on a managed brain. |

Never answer a pending repair with `gbrain sync`: when the database copy is the
newer one, a sync imports the older file over it.

**Failure example:** a source without an active canonical owner on this host
fails the whole phase before any page is read: `status: "fail"` with
`error.code: "owner_unavailable"`. `gbrain sources writer status --source
workspace --json` names the owner host; run the cycle there. A pending repair is not a failure: the phase stays at
`warn` and every other page is still repaired.

**Verify:** after the reconcile apply commits, rerun the command above. The page
is gone from `pending`, `fix_pending` is 0, and the phase reports `ok` once
every fixable issue is repaired.

**Turn repairs off:** `cycle.lint_fix` (default `true`) controls whether the
cycle's lint phase repairs anything. `gbrain config set cycle.lint_fix false`
makes it report-only on any brain (`details.lint_fix: false`, phase `warn`
while issues remain); `gbrain config set cycle.lint_fix true` turns repairs
back on. An explicit `gbrain lint <dir> --fix` is not affected.

**Turn the lint phase off entirely:** `cycle.lint.enabled` (default `true`)
is the off switch for the cycle's lint phase. A brain whose page contract
differs from `gbrain lint`'s rules (its own frontmatter checks in write hooks
or CI, say) otherwise carries a lint warning on every cycle that nothing can
clear. `gbrain config set cycle.lint.enabled false` makes the phase report
`skipped` (`details.reason: disabled`, with the enable command in
`details.enable_hint`) without reading a single file; `gbrain dream --phase
lint --once` runs it once while it is off; `gbrain config set
cycle.lint.enabled true` turns it back on. `gbrain lint <dir>` and the
`lint`/`lint-fix` minion jobs are not affected.

**Skip files the cycle should not lint:** `cycle.lint_exclude` (string, default
unset = exclude nothing) is a comma-separated list of directory or file
basenames that the cycle's lint phase and the `lint`/`lint-fix` minion jobs
skip, matched like `gbrain lint --exclude`: whitespace is trimmed, blank entries
are dropped, and each entry is the last part of a path (no slash).

```bash
gbrain config set cycle.lint_exclude attachments,drafts.md
gbrain config unset cycle.lint_exclude   # lint everything again
```

The phase reports the list in `details.excluded`. `config set` refuses an entry
with a slash (`invalid_params`), because a basename match would never apply it.

### Roll back safely

Stop submitting new reconciliation requests first. Keep a compatible upgraded
owner running until all accepted requests are terminal and recovery has drained;
inspect the durable receipts before disabling the reconcile command or reverting the
binary. Never downgrade an active reconciliation queue to a version that does
not understand its intents. Leave the additive processing-state table and private
backups in place. Do not automatically restore an old preimage over later edits,
and do not disable guards or change ownership as part of rollback.

## Receipt states and errors

| State | Meaning |
| --- | --- |
| `queued` | Accepted; waiting for execution. |
| `running` | An owner is preparing or executing it. |
| `recovering` | Publication must be reconciled before work on that root can continue. |
| `committed` | The canonical mutation and its receipt committed. |
| `conflict` | A precondition or identity conflict prevented commitment. |
| `failed` | The request ended without commitment. |
| `cancelled` | Cancelled before publication began. |

On Windows, publication flushes each staged file through the handle it was
written with and skips the directory flush Windows does not provide. A
restoration that an older gbrain left `recovering` (it flushed through a
read-only handle, which Windows refuses with `EPERM`) holds every later write
on that source behind it; the current owner retries it on its own. Confirm with
`gbrain doctor --json` (`canonical_content_writes` reports `ok` once recovery
has drained).

Receipts include `request_id`, `state`, and `retry_after_ms`, with optional
revision, outcome, persistence status, and timestamps. Terminal receipts have
`retry_after_ms: null`. Private queued content, credential hashes, and recovery
bytes are never part of the receipt.
A committed write of a page stored in segments also says whether search sees
it yet: `searchable: true`, or `searchable: "pending"` with
`searchable_retry_after_ms` and `searchable_fix` (read the receipt again) while
its chunks are built after commit; see
[when a segmented write is searchable](memory-boundaries.md#segmented-searchable).

Nonterminal receipts may include a validated `diagnostic` with `age_ms`,
`assessment` (`pending`, `blocked`, or `stalled`), a closed `reason`, and
`next_action` (`poll` or `inspect_owner`). An optional `owner` block (`last_active`)
appears when the worktree's owner host runs no consumer and has been quiet past
the stale window ([stale owner](troubleshooting.md#owner-host-stale)). An optional
`observed_at` is the observation time, not the last useful progress time. Older servers may omit
diagnostics. A fallback without fresh dependency evidence omits the observation
timestamp; it does not claim that a cached row is current.

| Observation | Recommended polling |
| --- | ---: |
| No known blocker or unreleased refresh wait, younger than 30 seconds | 1 second |
| No known blocker or unreleased refresh wait, 30 seconds to under 2 minutes | 5 seconds |
| Ordinary contention or an earlier write | 5 seconds |
| At least 2 minutes old, or an operator-required blocker | 30 seconds; inspect the existing owner |

These are advisory thresholds, not a completion SLA. `stalled` means the request
is taking longer than expected, not that a deadlock or dead owner is proven.
Request age starts at durable acceptance; lease renewals do not reset it.
`cause_unknown` is an honest lack of evidence. `waiting_on_earlier_write` never
identifies another caller's request. Recovery, owner binding, native capability
and pool-capacity reasons can require inspection without granting repair authority.

For a `queued` receipt with `deferred.refresh_id`, poll the original request.
When the linked refresh can be read, `deferred.refresh_state` shows its phase
(`draining`, `fenced`, `merged`, `syncing`, `recovery_required`, `completed`,
or `aborted`) and `deferred.refresh_released` says whether that barrier has
lifted.
`deferred.refresh_resumed: true` means a resume attempt was recorded, even
if the phase stayed `syncing`. It does not guarantee success. An
unreleased refresh can report `blocked` / `writer_busy` even after two minutes.
That means the worktree is reserved, not that the process is alive. Compare
phases across polls; an unchanged phase alone does not prove a stall. Release
is not a commit, and missing refresh details do not prove release.

**Say to your agent:** *“Keep the original request ID. Tell me whether this write
is committed or needs the existing owner's inspection; don't submit a duplicate.”*

Acceptance is not completion. Retain the UUID and original arguments, poll the
receipt when permitted, and verify the canonical page or fact before saying it
was saved. If receipt helpers aren't available, repeat the same verb and original
arguments with that UUID. When `next_action` is `inspect_owner`, ask the operator
to inspect first instead of repeatedly submitting mutations.

`write_pending` means accepted work remains outstanding; the CLI exits 10 for it
(0 with `--accept-pending`, except for a receipt whose `diagnostic.owner` names a stale
owner) and waits 30 s by default (`--wait <seconds>`,
`GBRAIN_WRITE_WAIT_MS`, `persistence.write_wait_ms`); see
[CLI exit status for writes](../protocol/MEMORY_VERBS_v1.md#cli-exit-status-for-writes).
The admin health indicators count it as `accepted_pending`, outside the error
rate, with `pending_writes`, `oldest_pending_write_age_seconds` and
`pending_writes_later_failed`. `owner_unavailable`
and `writer_lock_unavailable` do not authorize a competing owner or a fresh
request ID. A process that cannot open the worktree lock file at all (a sandbox,
an unwritable lock directory) leaves its write `queued` with
`blocked_reason: writer_lock_unavailable` (receipt `next_action:
inspect_owner`) for an owner process that can take the lock; retrying from the
same process fails the same way, and the OS error stays in the owner-only
detail. `queue_capacity` refuses additional admission without evicting
existing requests. `revision_required`, `revision_conflict`,
`idempotency_conflict`, and `source_changed` require correcting the caller's
intent or authority. `recovery_required` names unresolved publication state.
Inspect the attached receipt: absence of an acknowledgment is not evidence of
absence of a write.

CLI-generated UUIDs are retained in pending/error output. If transport delivery
is ambiguous, the client reports `submission_status: "unknown"` and the original
UUID, without fabricating a queued receipt or opening another PGLite engine.
Legacy callers that omit a request ID and lose the entire acknowledgment cannot
recover exact replay identity from the content alone.

Local Unix listeners use their standard socket address when it fits the
portable 103-byte limit. Longer addresses use a deterministic private directory
under `/private/tmp` on macOS or `/tmp` on Linux, independent of `HOME` and
`TMPDIR`. Both CLI discovery and resident servers derive it without opening the
database. The directory must belong to the current OS user with mode `0700`;
clients require a socket with mode `0600`. Unsafe entries are refused.
Credentials and hook secrets stay in their own locations. A native binding lock
serializes startup and remains held until the listener has actually closed.


Admission retries confirmed database lock/serialization aborts for up to five
seconds using the same UUID. Standalone journal admission limits each database
lock wait to 100ms and backs off after rollback releases the connection. This
allows admission to retain its place behind short counter transactions rather
than repeatedly abandoning the lock queue. Confirmed
lock-contention aborts use 5–25ms retry jitter; other retryable aborts retain
25–100ms jitter. Waiting page writers release pool capacity between attempts
instead of holding connections through long counter-lock waits.
Persistent contention returns a storage error with that UUID and no fabricated
queued receipt. Keep the ID for the next attempt. Admission inside a caller-owned
transaction retains that transaction's lock policy; its caller is responsible for
retrying the whole transaction after a confirmed abort.

## Frozen memory verbs

`remember` and `forget` accept optional `request_id` and keep their frozen
success enums and `protocol_version: 1`. Accepted pending memory writes use the
existing `unavailable` error with a populated suggestion and additive
`write_request`/`write_error` metadata. A pending response never claims
`status: "inserted"` or `expired: true`.

The seven-verb surface supports recovery by repeating the original verb with
the same UUID; it does not require an unavailable status helper. A committed
`forget` withdraws the source- and visibility-scoped fact from active memory
even when its physical mirror is pending. Imports and rebuilds honor the
withdrawal ledger. History and backups can remain; withdrawal is not a promise
of physical erasure. See [MEMORY_VERBS v1](../protocol/MEMORY_VERBS_v1.md).

Git, embeddings, and physical withdrawal mirrors report their own `effects`
states on receipt reads. Their retries never change the committed canonical
result. Mirror recovery checks the recorded bytes and blocks its worktree if
an unexpected edit needs repair. Other worktrees can continue. Recovery space
is reserved before touching a file; insufficient capacity leaves the withdrawal
effective and its physical mirror queued.

Git work runs only for repositories already opted into durability hardening.
It commits the affected file without invoking legacy hooks, then attempts a
plain push to the configured tracking remote. It never pulls or rebases source
files. An unconfigured remote is reported as a skipped push. Embeddings wait
for an enabled, configured provider and install only if the page revision and
its text projection still match.

### Withdrawal recovery

Withdrawal discovers exact, source- and visibility-scoped fact rows, recorded
provenance and stale chunk evidence before changing the ledger. Unrelated page
bytes, revisions, chunks and embedding signatures remain unchanged. Managed
withdrawals retain a versioned target manifest for the mirror, Git and embedding
workers; each worker checkpoints one affected page at a time.

A withdrawal mirror or Git scan does not park on a page whose file is a
sync-skip metafile (`RESOLVER.md`, which carries the managed durability block
by design) or whose file holds an uncoordinated local edit: the
withdrawal is recorded in the database, the page is listed in the effect's
`data.skipped` with reason `metafile` or `file_database_drift`, and the
request's Git and embedding effects proceed. Reconcile a `file_database_drift`
page as described in
[Repair a file/database disagreement](#repair-a-filedatabase-disagreement).

Stop older mutation workers before upgrading the owner and restarting work. Older
binaries do not understand the target manifest and must not share the brain with
the upgraded worker. This is a quiesced upgrade, not a mixed-version rollout.
Take an engine-appropriate database backup first, not a Markdown export. Prefer
forward recovery: restoring an older database can discard committed withdrawal
intent or intervening edits and can make withdrawn content active again.

Discovery is keyed on the claim, its subject and its fingerprint, so its cost
and limits follow the pages that carry the claim, not the size of the source.
Every fence row or chunk whose fingerprint matches contains each of the claim's
normalized tokens in its lowercased text, because normalization only turns
punctuation and whitespace into token boundaries. The database shortlists
candidate pages and chunks that contain every token, and discovery streams the
shortlist in batches of 128 and verifies each row exactly. A subject-scoped withdrawal reads
only that entity's page plus the provenance of that entity's matching facts;
a subjectless (`*`) withdrawal shortlists across the source. Recorded
provenance uses the fact fingerprint index.

The limits are 256 affected pages in a target manifest no larger than 1 MiB, a
10-second checked scan budget, a 16,384-row/8 MiB input limit per matching
batch, and a 16,384-marker parsing limit per body, enforced during a linear
scan. These are capacity limits, not a latency guarantee or permission to spend
on providers. `withdrawal_capacity` or `withdrawal_provenance` refuses the
attempt before ledger, expiry, revision or chunk changes. Matching malformed
fences need canonical repair.

A facts fence that crosses a forced segment cut is verified in bounded batches
of at most 16,384 rows (and 8 MiB of serialized rows) per lookup up to the
24 MiB withdrawal fence read bound, so single fences over 16,384 rows no longer
refuse `split_fence_rows` or require splitting. The batched lookups stay
subject to the 10-second scan budget alongside that 24 MiB read bound, so a
fence within both still refuses `withdrawal_capacity` when its lookups outlast
the budget. Each page section holds at most
one facts fence, and segmented derived passes (such as `extract_facts`) still
enforce an 8 MiB single-block bound; keep a page's single facts fence under
8 MiB by copying older or archival facts onto a separate page and verifying
them there before removing them from the original page, rather than opening a
second facts fence on the same page.

When the claim itself is carried by more than 256 pages, the refusal names the
matched count and up to 20 matched pages. Reduce the matched set, then retry:
forget the entity-scoped copies of the fact first (each withdrawal changes only
its own entity's pages), or edit the claim out of pages that should not carry
it. Time-budget refusals on a common claim need host-operator investigation,
not an unchanged retry, source deletion or a forced cursor reset. There is no
override that trades away complete discovery.

Queued legacy `source_scan` effects upgrade through the same discovery, keyed
on the request's own forgotten fact; only when that fact row is gone does the
upgrade fall back to the source's whole withdrawal ledger (at most 256 claims).

Fingerprints fold case, whitespace and punctuation (migration v174), so a
punctuation or casing variant re-extracted from unchanged prose stays
withdrawn. Symbols that carry meaning in names are kept: `+`, `#` and
in-word dots, so "C++", "C#", ".NET" and "Node.js" stay distinct from
"C", "NET" and "Nodejs"; a dot folds only when a space, another dot or the
end of the claim follows it. Rows recorded before v174 keep their exact fingerprint and keep
matching; v174 adds a folded row wherever a fact row still holds the claim text
and expires active facts that became matching. A paraphrase with different
words is a different claim to the ledger: `forget` returns its close
rewordings as `similar_active` for the agent to confirm with the user, and
the optional overnight withdrawal review proposes the ones it judges to
restate the claim for the owner to accept (`gbrain decide proposals list`).

Already queued source-wide effects are converted using the same bounded exact
discovery and retain their individual progress cursors. An over-capacity or
unverifiable legacy effect stays pending; its previously committed withdrawal
is not undone. A retained physical publication recovers forward before new work.
If its recorded file bytes no longer match, preserve the file and receipt and
resolve the conflict on the owner; do not delete recovery records.

If a sync cursor was already invalidated, keep its failure visible until the
owner has checked the canonical content. Then rerun the plain sync with the
same source and processing options; it retries what the previous run recorded:

```bash
gbrain sync --source example-source --no-pull --no-embed --no-extract
```

Use `--no-embed` and `--no-extract` here only if they were the original sync
options; retain the original `--no-schema-pack` choice as well. An unfinished
cursor keeps its processing opt-outs: every run that resumes it (including
autopilot and `sync` jobs) inherits them, a flag that asks for more processing
than the cursor stored is reported as inherited instead of refused, and the
result names it in `inherited_options` (since 0.60.255.0, #6712). Explicit retry
retains old terminal receipts, refuses while work is still active and creates
fresh guarded requests. It does not ignore revision conflicts. Inspect the
result and the original withdrawal receipt, then verify that the fact is inactive
and the affected canonical file shows the withdrawal before reporting recovery
complete. A queued mirror, failed embedding effect or blocked sync is not a
completed repair. These rules apply to both PGLite and PostgreSQL; they do not
require connecting a second process to an already-owned PGLite store.

**Say to your agent:** *"Inspect the withdrawal receipt and the failed sync on
this source. Preserve my edits and the withdrawal, and ask before explicit
recovery if the original processing options are unknown."*

<a id="facts-backstop"></a>
Before and after managed activation, eligible `put_page` and `capture` writes
record durable facts-extraction intent. `facts_backstop.queued` means that
intent committed with the page; the `facts-backstop` effect becomes
`dispatched` when its durable worker job is accepted. Extraction availability
is checked by that worker. The handoff is idempotent and rechecks the source,
page revision and current writer grant. Confined writers, unchanged pages,
disabled extraction, dream-generated content and pages whose frontmatter sets
`facts_backstop: false` (`skipped: "opted_out"`, #6232) do not enqueue work.
Removing that line queues extraction again, even with an unchanged body.
Extraction reads only `compiled_truth`, so a write that leaves extractable
content unchanged on a live, already-covered page records
`facts_backstop: { skipped: "body_unchanged" }` and queues nothing. Durable
coverage in `page_extraction_state` tracks covered revisions and extractable
content hashes across queue wipes and non-body revision advances (title, tag,
frontmatter, timeline, and managed fence writes), rather than relying solely on
pending effects or completed jobs. If a page's durable coverage is currently
held (`budget_exhausted` or `ambiguous_held`) at the same extractable content
and policy, repeating the write records `facts_backstop: { skipped: "held" }`
and waits for operator inspection or `gbrain jobs retry <id>` instead of
re-spending. If an extraction of that page is still pending, the write advances
or queues coverage for the new revision. A page that becomes eligible, or a
deleted page written again, is extracted even with the same body. A
body-preserving write does not extract an eligible page that was never
extracted; its facts are extracted when the body next changes. For conversation-shaped pages
(`conversation`, `meeting`, `slack`, `email`, `imessage`), `gbrain
extract-conversation-facts --dry-run` previews a backfill without model calls,
and `--max-cost-usd` caps its spend.
Managed jobs retain the committed page request as their authority and publish
through the coordinator. Legacy jobs without that request skip with
`missing_write_authority`; raw queue/fence paths remain unsupported. Activation
does not by itself skip authorized durable jobs. Canonical receipts remain unchanged.

## Receipt access and explicit grant migration

`get_write_request`, `list_write_requests`, and `cancel_write_request` require
write scope and permission for the exact helper in the current operation grant.
They are on the starter/full surfaces; they do not expand the frozen verb
surface or an agent-only tool grant. Read-only callers cannot use them.

Receipts are principal-owned. Another principal's UUID, an unknown UUID, and a
request whose target is no longer accessible return the same `not_found` result.
Listing selects one source and applies current operation/source/slug fences
before pagination. It exposes neither another principal's queue nor private
input. Cancellation rechecks authority under transaction locks; publication
already in progress or committed cannot be undone by cancellation.

An upgrade does **not** widen an existing `allowedOperations` snapshot. A new
profile may include helpers that an older saved profile did not. Regrant them
explicitly only when the caller needs status access; same-verb replay remains
available under the original mutation grant.

For example, suppose the reviewed existing operation list is exactly
`remember,forget`. A trusted administrator can preview this complete replacement
list on the brain host:

```bash
gbrain auth rescope-client client-example \
  --allowed-operations remember,forget,get_write_request,list_write_requests,cancel_write_request \
  --dry-run --json
```

Inspect `before.allowedOperations`, the source/slug/scope restrictions, and
`before.revision`. Preserve every existing operation that should remain granted.
Then apply the reviewed full list with `--if-version` set to that observed grant
revision; for example, if it was `7`:

```bash
gbrain auth rescope-client client-example \
  --allowed-operations remember,forget,get_write_request,list_write_requests,cancel_write_request \
  --if-version 7 --json
```

The operation flag replaces the complete list. It is not an append flag. Omitted
source, slug, delegated-tool, budget, and surface flags preserve their axes.
If the client is pinned to `verbs`, exposing status helpers also requires an
explicitly reviewed starter/full surface within the server ceiling. New OAuth
scopes require a newly issued access token; existing tokens cannot gain scopes
by changing the client row. For resident PGLite, use the owner's authenticated
grant administration UI/API or stop the resident before ordinary
`auth rescope-client`; the local-writer commands below have their own resident
proxy.

Accepted requests retain their original authority snapshot and intersect it
with the current grant before publication and replay. Revocation, source
archive/recreation, or narrower slug/operation/holder permissions cannot be
bypassed with an old receipt or queued request. Regranting receipt helpers does
not rewrite an accepted mutation's authority snapshot.

## Local registrations and canonical ownership

Routine repair, startup and maintenance must not change writer topology in
response to an ownership error. Inspect `gbrain sources writer status --json`
first and obtain the operator's decision. See the
[state-bound administration procedure](../architecture/topologies.md#writer-administration-is-not-routine-repair).

For an approved coordinated upgrade, update and stop older writers on every host first.
Claim each filesystem source on its canonical host, then inspect writer status
and existing locks. Activation is explicit:

```bash
gbrain sources writer status --probe --json
gbrain sources writer activate --confirm-quiesced --dry-run --json
gbrain sources writer activate --confirm-quiesced \
  --admin-intent writer_activate --expected-state <reviewed-admin-state> --json
```

The quiescence flag asserts that older binaries, external editors and maintenance writers
have been quiesced on every host. It does not authorize a topology change alone:
each non-dry-run claim, activation or transfer requires its exact `--admin-intent`
and the `admin_state` fingerprint from reviewed status. Inspect again after each
change; stale state refuses. A TTY or `--yes` is not a substitute, and explicit
noninteractive provisioning uses the same guards. Activation verifies all owner bindings and
native locking, rejects outstanding legacy leases and unfinished publications,
and makes local refusal records durable before enabling managed writes. Even an
expired lease needs explicit inspection and removal; elapsed time does not prove
its writer stopped. A failed activation leaves managed mode disabled. Status
reports `enabled: false` until activation commits. Run an ordinary write and
read its receipt and revision before resuming writers on the upgraded hosts.

### Git durability at activation

Activation does not turn on Git durability. A filesystem source whose owner
will not commit or push page writes (durability off, or not recorded with no
harden post-commit hook) gets one `git_durability_not_enabled` entry in the
report's `warnings[]` (on stderr as well without `--json`), in the dry run and
in the real run. Activation still proceeds; the source's Git effects complete
as skipped (`durability_not_enabled`) until it is enabled. `sources harden` is
refused once the brain is managed, so enable it with the recorded setting:

```bash
gbrain sources writer git-durability <source> --enable --dry-run --json
gbrain sources writer git-durability <source> --enable \
  --admin-intent writer_git_durability --expected-state <reviewed-admin-state> --json
```

The preview lists the skipped Git effects; enabling re-queues them, one per
file, so the pages written while durability was off get committed and pushed.

CLI and stdio registrations are durable, separate principals. The CLI lane is
trusted local administration; stdio remains an untrusted memory caller.
Revocation survives restart. Losing a credential file or receiving a denied
response does not silently create a replacement principal.

These commands work through a credential-verified private socket when a local
PGLite owner is running:

```bash
gbrain auth local-writer list --json
gbrain auth local-writer register stdio --source-ids default \
  --allowed-operations remember,forget --scopes read,write --dry-run --json
gbrain auth local-writer revoke 11111111-1111-4111-8111-111111111111 --json
gbrain sources writer status --probe --json
gbrain sources writer claim default --path /absolute/canonical/source \
  --admin-intent writer_claim --expected-state <reviewed-admin-state> --json
```

`register --replace` requires the complete intended grant, revokes the prior
registration, and publishes a new private credential only after database
registration is durable. Output never contains the credential. A revoked CLI
cannot replace itself through the resident socket: stop the owner and explicitly
register the replacement locally. Old private files are retained for recovery,
and their revoked credentials no longer authorize work.

PGLite has one process owner. Postgres permits multiple authenticated ingress
processes, but each canonical filesystem root has one designated host owner.
Nested sources in a shared worktree share its coordination lock. A stale
heartbeat is diagnostic information; it never authorizes taking ownership.
Filesystem-dependent work waits for its owner while database reads continue.

To move a root, prepare on its current owner and retain the returned epoch and
manifest digest. Copy the complete canonical worktree to the successor, then
accept there with the exact epoch and digest:

```bash
gbrain sources writer transfer prepare default \
  --admin-intent writer_transfer_prepare --expected-state <reviewed-admin-state> --json
gbrain sources writer status --json
gbrain sources writer transfer accept default --path /absolute/successor/root \
  --expected-epoch 1 --manifest '<prepared-sha256>' \
  --admin-intent writer_transfer_accept --expected-state <reviewed-successor-admin-state> --json
```

Successful preparation places the root in its draining state and records an
exact path/content manifest. Changed
bytes, missing files, a changed epoch, or unresolved recovery refuse acceptance.
After a lost administration acknowledgment, inspect writer status and local
registrations before repeating a command; administration is not automatically
replayed as a page mutation.

Writer status reports resident ingress state, active preparations, owner epochs,
queued request counts/bytes/age, the last committed sequence for each worktree,
and recovery storage including withdrawal mirrors. Capacity entries show the
configured limit, remaining reservation and the exact configuration key to
adjust; usage at or above 80% includes expansion guidance. Blocked requests carry
a concrete next action. Diagnostics contain no request content, credentials or
private checkout paths.

The read-only incident recipe is to select the correct brain, retain the original
receipts privately, and run:

```bash
gbrain sources writer status --brain <brain> --probe --json
```

Correlate request IDs with queued/running heads, retained recovery, pool capacity
and sanitized owner logs. Resident phase, phase-start, deadline and attempt
observations are process-local and reset on restart; a separate CLI process
cannot infer another process's progress from its own ingress status. Worktree
heartbeats and renewed request timestamps do not prove useful progress or owner
death. Do not include content, SQL text, credentials or checkout paths in an
incident report. Diagnosis does not authorize claiming, activating, transferring,
restarting an owner, removing locks, or discarding recovery.

The synchronous write wait stays bounded at five seconds. Receipt reads and
optional health queries are accounted until their underlying work settles;
health enrichment has a 500ms caller budget and at most one query per engine.
Supported scheduler SQL waits use a five-second cancellation budget. Expired
claim sweeps skip locked rows without bypassing same-root FIFO. Ordinary
`put_page` and `remember` preparation receive a cooperative 30-second deadline;
settled unpublished attempts can retry the same UUID. Work that ignores abort
remains tracked and fenced. PGLite's in-process work cannot be forcibly cancelled,
and shutdown must wait for actual settlement before releasing its datastore.
Queued transaction `BEGIN` and direct-route initialization can also remain in
flight after the phase deadline; the status reports that wait without claiming
cancellation. A stopped consumer cannot begin preparation when a delayed claim
eventually returns.

PostgreSQL cancellation keeps the affected connection isolated until both the
query and its cancellation transport settle, so a late cancellation cannot be
sent into a successor's work by reusing that connection early. The cancellation
transport can outlast the phase budget; this is not a hard database execution
deadline. See [PostgreSQL cancellation ownership](../architecture/postgres-cancellation.md)
for driver and pooler boundaries.

An authorized replacement or rollback must quiesce the designated owner and
retain accepted IDs, recovery reservations and additive indexes. Never downgrade
below the existing writer protocol floor. If publication cannot safely drain,
retain the fence and escalate. Local fixture success is not evidence that a
particular deployed incident has recovered.

## Source lifecycle

After activation, source add, archive, restore, remove, purge, path rebind and
managed reclone run through the same registered owner. They take the affected
native locks, wait for publication and withdrawal mirrors to settle, then
advance every membership in a shared root. Already accepted requests for its
old topology finish with `source_changed`; their IDs remain permanently reserved.
Removing and recreating a source gives it a new incarnation. Source removal
retains local storage and never deletes old receipt identities.

Lifecycle commands accept `--request-id` for exact replay after a lost
acknowledgment and `--expected-incarnation` to reject a recreated source. These
UUIDs share the CLI principal's page-write ID domain: reuse for a different
operation conflicts. A lifecycle receipt can be `committed`, `recovering`, or
`failed`. Keep its UUID when inspecting or retrying that exact intent. A new
attempt after a terminal failure requires a new explicit UUID. `--dry-run`
changes neither topology nor storage.

A path rebind requires identical canonical content and deletions in a fresh
candidate checkout; exclude GBrain ownership metadata when copying a candidate.
A managed reclone reserves the configured recovery capacity before cloning and
checks the full staged manifest before replacing the directory. If the old
checkout is missing, its last verified manifest must still match the logical
source; a stale remote is never accepted as recovery. A reclone deletes the old
checkout, so it refuses and names what only that checkout has: files that aren't
in Git, staged content, stashes, branches and tags the remote doesn't have, and
linked working copies. If there are other branches or tags, it asks the remote.
It checks again right before the swap and before it deletes a folder. Files Git
ignores, such as `.env`, are deleted without a question; copy them first. So are
commits that only `git reflog` still shows, and commits of the checked-out branch
when its files are the same as the remote's. Don't save into the checkout while
the command runs: a file saved in the instant of the deletion is lost.
Incomplete directory
replacement blocks that root until its recorded recovery finishes. Neither
recovery nor lifecycle administration reverses a committed fact withdrawal.

Large worktrees have no file-count bound. The stored manifest records the
content digest and `file_count`, not a per-file map, so `sources add`, `claim`,
`rebind`, `archive`, `remove`, clone, reclone and writer transfer work the same
at 50,000 files as at 50. Rows written by older releases, which also carry a
per-file map, stay valid and are compacted on their next rewrite. Every command
hashes each file once while holding the root's native lock and before it
opens a database transaction; in human output it reports `files hashed of total`
on stderr for worktrees above 5,000 files. Measured on a 4-vCPU cloud machine
with a 50,000-file, 3.4 MB worktree: `sources add`, `claim` and transfer
prepare and accept each took under one second on PGLite and Postgres, with
peak RSS growth of about 100 MB on Postgres and 325 MB on PGLite
(`test/e2e/persistence-large-manifest-50k.test.ts`). Hashing time grows with
total bytes, not only file count.

Physical checkout identity lives in private durable markers in and beside the
root. Copies, replaced directories, and competing homes cannot claim that same
path as separate worktrees. Keep those markers: removing them does not grant
ownership or authorize failover. Old paths retain their refusal records after
rebind or removal.

## Bounded admission and retention

The CLI routes source mutations through the current resident owner before
opening PGLite. These administrative requests require managed activation;
before activation, stop the resident owner to use legacy source commands.
`sources purge` in managed mode requires an explicit archived source ID and
`--confirm-destructive`; use `sources archived` to inspect candidates. The
automatic expiry walker still coordinates each expired source separately.
`--yes` alone does not authorize destructive managed removal. Keep the UUID
from a pending or uncertain administrative result and repeat the same command,
arguments, and `--request-id` after recovery.

Default admission limits are enforced atomically. The two cumulative ones,
lifetime request IDs and terminal receipt bytes, are opt-in: gbrain's own
receipt bookkeeping never refuses, pauses or throttles a write unless the
operator sets one ([receipt housekeeping](#receipt-housekeeping) keeps the
storage in check instead).

| Reservation | Per principal | Per brain |
| --- | ---: | ---: |
| Outstanding requests | 100 | 1,000 |
| Queued intent bytes | 64 MiB | 256 MiB |
| Lifetime request IDs | no cap unless set | no cap unless set |
| Terminal receipt reservation | no cap unless set | no cap unless set |
| Recovery bytes | — | 1 GiB, also 256 MiB per worktree (with `pages.segmented_storage on`: twice `pages.max_bytes` plus 2 MiB, at least 256 MiB) |

Completion space is reserved at admission. Beforeimage/recovery bytes are
reserved before filesystem publication. Reaching a limit refuses additional
work; it does not discard an accepted request to make room. Terminal diagnostic
compaction has a default eligibility threshold of 30 days and preserves replay IDs, digests, terminal
outcomes, and frozen memory-verb result fields. Pending/recovering requests are
not evicted, and receipts with unfinished effects stay retained without
blocking compaction of later receipts. A caller's refused write that
`gbrain repair failed-writes` could still replay (a writer-guard or
`source_changed` refusal of a `put_page`, `add_timeline_entry` or
`remember` that no later request wrote, removed or repeated) keeps its intent
at any age; `gbrain repair receipt-compaction --include-failures` drops it explicitly. Lifetime IDs and replay protection are
not silently reset.

Each admission reserves at least 16 KiB of receipt bytes. When the request
finishes and none of its effects is still pending, the reservation shrinks in
the same statement to what the receipt keeps (its intent, authority, outcome,
error, effects and 4 KiB of slack), so a `remember`, a maintenance write or a
conflict gives most of its 16 KiB back at once; a page write whose embedding or
Git effect is still queued keeps its reservation until compaction. A compacted
receipt keeps about 4 KiB. A cap you set on lifetime IDs or receipt bytes
refuses at the cap and pauses background producers at 80% of it; the
[growth model](#growth-model) sizes one. Every limit and the retention window
are brain-wide database settings:

```bash
gbrain config set persistence.limits.principal_lifetime_ids 500000
gbrain config set persistence.limits.principal_terminal_bytes 3221225472
gbrain config set persistence.receipt_retention_days 7
```

**Say to your agent:** *"Is anything in my brain's write bookkeeping limiting my writes?"*

Keys are `persistence.limits.<limit>` for `principal_outstanding`,
`brain_outstanding`, `principal_intent_bytes`, `brain_intent_bytes`,
`principal_lifetime_ids`, `brain_lifetime_ids`, `principal_terminal_bytes`,
`brain_terminal_bytes`, `brain_recovery_bytes` and `worktree_recovery_bytes`,
each a nonnegative integer; `gbrain config unset` removes a cumulative cap
again. With no cumulative cap set, `gbrain doctor` (`persistence_capacity`)
reports receipt storage against the housekeeping target. With one set, it forecasts
each cumulative cap from the full last-7-day admission aggregate: it warns when
a principal or the brain uses 80% of its lifetime IDs or receipt bytes or would
run out within `persistence.capacity.warn_days` (30) days, and fails at 95% or
within `persistence.capacity.fail_days` (7) days. Receipt bytes are forecast at
their compacted (net) size once compaction can start; the finding's `basis`
says which rate it used. It prints the `gbrain config set` command with a value
that covers about one more year at the window's mean rate (a bulk day in the
last 24 hours shortens the days left, but is not projected for a year); `persistence_request_growth`
uses the same threshold and value, and a `write_quota_exhausted` refusal
carries the same command. Raising a cap is a mitigation: lifetime IDs remain
permanent replay protection.

<a id="growth-model"></a>
### Growth model

Size a cap you choose to set from this model, which covers an autopilot brain
that admits 5,000 requests a day for 365 days (the old defaults, before
GBRA-108 made both caps opt-in). Configured values are never changed.

- **Request IDs** are permanent, so they grow by the admission rate:
  5,000 × 365 = 1,825,000. The principal default is 2,000,000; the brain
  default, 8,000,000, keeps the brain at four principals' worth.
- **Receipt bytes** grow by two parts. Through the 30-day retention window a
  receipt holds its reservation (up to 16,384 bytes; true-up returns most of
  it when no effect is pending), and after compaction it keeps about 4,096
  bytes (a compacted `put_page` measures about 3.9 KB). After a year at
  5,000 a day: 5,000 × 4,096 × 335 + 5,000 × 16,384 × 30 = 6,860,800,000 +
  2,457,600,000 = 9,318,400,000 bytes (8.7 GiB).
- **Bulk days** (a reclone or a full sync) hold their reservations for the
  window too. A 22,074-admission day reserves 22,074 × 16,384 =
  361,660,416 bytes; three in one window is about 1.0 GiB.
- **Carried-in use**: a brain that already holds 74,982 receipts at
  1,228,424,148 bytes (16,383 bytes each, nothing compacted yet) adds 1.1 GiB.

8.7 + 1.0 + 1.1 = 10.8 GiB, so the principal default is 16 GiB, which still
covers the year if compacted receipts average 7 KB instead of 4 KB
(5,000 × 7,168 × 335 + 2,457,600,000 = 14.5 GB, plus the same 2.1 GiB). The
brain default is 64 GiB.

For scale: the previous principal default of 1.5 GiB (1,610,612,736 bytes)
left that brain 382,188,588 bytes, or 23,327 more admissions at 16,384 bytes:
about 7 days at 3,308 a day and one day at 22,074. On the new defaults the
same brain has (2,000,000 − 74,982) / 3,308 = 581 days of request IDs at its
current rate, 385 at 5,000 a day.

**Autopilot brains: check capacity on day one.** An autopilot brain admits
far more requests than an interactive one. After its first day of runs:

```bash
gbrain doctor --only persistence_capacity,persistence_request_growth --json
```

**Say to your agent:** *"How many days of write capacity does my brain have left?"*

<a id="receipt-housekeeping"></a>
### Receipt housekeeping

Receipt storage grows with the retention window times the admission rate,
plus about 4 KiB per compacted receipt, which keeps its request ID replayable.
While receipts not yet compacted (terminal, held by no recovery) reserve more
than `persistence.housekeeping.receipt_target_bytes` (default 8 GiB; 0 turns it
off), the resident consumer's compaction pass also compacts receipts older than
7 days, oldest first, up to 100 a pass: settled page writes, and the refusals
of producers that write again from current content (maintenance pages and
managed sync, file import, reconcile and file repair page writes). Job
receipts (`submit_job`), a subagent's own page writes (a deferred synthesis
postprocess compares them with the page), connector writes and every other refusal keep their
intent until the retention window (a caller's replayable refusal until a
later write resolves it): `gbrain repair failed-writes` replays a caller's
refused write from it, conversation facts resubmit a frozen
extraction, atom retries and connector held-item retries read it. Receipts
with unfinished effects, an open sync or a recovery are kept as before. An explicit `persistence.receipt_retention_days`
is the operator's choice, and housekeeping leaves it alone. Compacted
receipts never count toward the target: nothing can shrink them further, so a
large brain whose compacted receipts alone pass 8 GiB is not held above it.
On a brain that several hosts write to, these defaults hold once every one of them runs this version: an older gbrain still enforces its old caps and its 30-day retention, and the `gbrain config set persistence.limits.*` that its `write_quota_exhausted` refusal suggests would turn a cap on for every host, so upgrade the other hosts instead of raising it.

While storage stays above the target, `persistence_capacity` warns the brain
host's operator (`actor: host_admin`) with the read-only
`gbrain repair receipt-compaction --json` preview. Writes are not affected.

<a id="counter-drift"></a>
### Counter drift and compaction health

Two read-only doctor checks watch the receipt-bytes accounting:

- `persistence_counter_drift` compares each `persistence_counters` row
  (brain and every principal) with what the receipts hold
  (`terminal_reservation` per request plus lifecycle receipts) in one
  statement, and reports `persistence.true_up.clamped`, the number of
  settle-time decrements that were clamped at zero. Each drifting scope in
  `details.drift` names its `direction`: `overcharge` (a positive delta) is a
  bounded charge against write capacity that no receipt holds, so writes are
  refused a little early and no data is lost; `undercount` (a negative delta)
  lets writes use capacity the receipts already reserve. `receipts_by_kind`
  splits the receipt side into `requests` and `topology_changes` (rows and
  bytes), and `details.incident` is `current` because the comparison is
  live. It changes nothing, and there is no reconcile repair yet: report a
  persistent drift with `gbrain doctor --only persistence_counter_drift --json`.
- `persistence_compaction` reads `persistence.maintenance.last_compaction`,
  the record each resident consumer's compaction pass writes (`at`,
  `host_id`, `compacted`, `freed_bytes`, `skipped_by_reason`), and warns when
  a full consumer has run longer than
  `persistence.maintenance.compaction_stale_hours` (default 24) without a
  pass. Its fix previews `gbrain repair receipt-compaction --json`.

<a id="quota-near-exhaustion"></a>
### Quota near exhaustion

This applies only to a cap the operator set. When `persistence_capacity`
names one, or a write is refused with `write_quota_exhausted`:

1. Read the finding: `gbrain doctor --only persistence_capacity --json`.
   `details.resources[]` names the scope, resource, days left and `basis`;
   `fix` is the reversible unblock. `details.outstanding[]` lists an
   outstanding-request cap at 90% or more whose oldest request is over ten
   minutes old (a healthy drain near the line stays ok), with the sources holding its slots;
   requests that stopped settling (or wait behind a slow publication) hold them, so when it is the only finding, `fix`
   is that source's read-only `gbrain sources writer status`, not a raise.
2. Run the `gbrain config set <key> <value>` it prints on the brain host
   (undo with `gbrain config unset <key>`). Writes resume at once; retry the
   refused write with the same `request_id`.
3. Verify: `gbrain doctor --only persistence_capacity --json` reads `ok`.

Raising a receipt-bytes cap is safe: the counter tracks bytes that are really
stored, and compaction frees the window's reservations as receipts age out.
Check `persistence.receipt_retention_days` first: a window raised for a
recovery holds every receipt's reservation that much longer and multiplies the
window part of the recommended value, so `gbrain config unset
persistence.receipt_retention_days` (back to 30 days) is the smaller step once
the recovery is done.

**Warnings before the wall.** A cap you set that is at or past 80%, or one that runs out
within `persistence.capacity.warn_days` (default 30), adds the
`[gbrain notice write_capacity_low]` notice (kind `info`). It rides
receipts and status output whatever the call did, so it opens with "This
notice is not a refusal" and its fix is the read-only `gbrain doctor --only persistence_capacity --json`; the
`gbrain config set` command stays in doctor's finding for the brain host. Write and sync receipts carry it at most once an
hour per engine per scope (a remote client sees only the brain and its own
principal); `gbrain sync status`, doctor and autopilot cycle output carry it
every time. `gbrain notices mute write_capacity_low` mutes it and skips the 7-day
forecast walk on receipts, `gbrain sync status` and cycle output;
doctor and `/metrics` still read live. When a cap passes
`persistence.capacity.background_pause_pct` (default 80) background
producers pause and `[gbrain notice write_capacity_backpressure]` (kind
`degraded`, never muted) still fires once when the pause starts via a
lightweight counter-only check. Every notice reads a capacity
snapshot that refreshes at most once a minute in-process, and one-shot CLI
processes share it across invocations through a mode-`0600`
`capacity-snapshot.json` file under `GBRAIN_HOME` (TTL controlled by
`GBRAIN_CAPACITY_SHARED_TTL_MS`, default 5 minutes, `0` disables); no write
computes a forecast.

**Alerting (hosted operators).** For a cap you set, the admin `/metrics` endpoint exports
`gbrain_write_capacity_used`, `gbrain_write_capacity_limit` and
`gbrain_write_capacity_days_to_exhaustion`, labelled `scope` and `resource`
(`lifetime_ids` or `terminal_bytes`), from the same snapshot. The public
`/health` probe is unchanged. A Prometheus rule that pages before the
background pause and before the wall:

```yaml
groups:
  - name: gbrain-write-capacity
    rules:
      - alert: GbrainWriteCapacityLow
        expr: gbrain_write_capacity_used / gbrain_write_capacity_limit >= 0.8 or gbrain_write_capacity_days_to_exhaustion < 30
        for: 15m
        labels: { severity: warning }
        annotations:
          summary: "{{ $labels.scope }} {{ $labels.resource }} write cap near exhaustion"
          runbook: docs/guides/concurrent-writes.md#quota-near-exhaustion
      - alert: GbrainWriteCapacityCritical
        expr: gbrain_write_capacity_used / gbrain_write_capacity_limit >= 0.95 or gbrain_write_capacity_days_to_exhaustion < 7
        for: 5m
        labels: { severity: critical }
```
