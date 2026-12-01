# The brain store: the engine swap's write fence

Part of the store contract in [rust/README.md](../../README.md) ("The brain store"): the rules there apply to every method here.

`gbrain engine swap --to rust` switches the config file to the Rust store, then waits for a fresh process to open the
brain there (the route probe). In that wait the config already names the store, so a process that starts then (a cron
sync, a served writer) opens it and could write. When the probe fails, authority goes back to the old engine and that
write would be lost. The swap run fences the store before the switch (`crates/gbrain-store/src/swap_fence.rs`,
user guide: [docs/guides/engine-swap.md](../../../docs/guides/engine-swap.md#write-fence)).

## The marker

One meta record, `engine_swap.fence`, holds `{ "run_id": <run>, "state": "fenced" | "accepted" }`. The run id is 1 to
64 characters of `A-Z a-z 0-9 _ -`.

| Member | What it does |
| --- | --- |
| `Store::swap_fence()` / napi `swapFence('read')` | The marker, or none when no swap run ever fenced the store. Reads one snapshot. |
| `Store::install_swap_fence(run)` / `swapFence('install', run)` | Writes `fenced` for `run`. The same run again changes nothing (an `accepted` marker stays `accepted`). Another run's `fenced` marker refuses with `invalid_state`; another run's `accepted` marker is replaced. |
| `Store::accept_swap_fence(run)` / `swapFence('accept', run)` | Turns `run`'s `fenced` marker into `accepted`. No marker, or one for another run, refuses with `invalid_state`. |

`accepted` stays in the store: it is the proof that the probe passed, so a run resumed after a kill finishes and never
rolls back.

## The check

`write_chain` (the body of both arms of `Store::write`, and of every statement in an explicit transaction) calls
`swap_fence::check` first, before it wraps the handle in the access flag's `FlaggingWriter`. While the marker is
`fenced`, every write is refused with `engine_swap_write_fenced` (message: `engine swap run <run> fences this store
until its route probe passes; nothing was written`), except the swap run's own install and accept calls, which carry
the run on the calling thread for their one write. Reads are not checked.

- The check reads the marker inside the write transaction, so the read is in the transaction's read set: an
  optimistic write that read no marker and commits after the install conflicts, runs again and is refused.
- An explicit transaction holds the store's exclusive writer from `begin_transaction`. An install that arrives while
  one is open waits for it and commits after it ends: statements that ran before are kept, every statement after the
  install is refused.
- The marker is a record, so the fence holds in every process that opens the store, including a client of the
  owner process.

## The swap run's own writes

While its store is fenced the run itself still writes: the probe token it mints for the route probe, and the token it
removes when the run ends. It marks those calls as its own:

- Rust: `swap_fence::with_run(Some(run), f)` sets the run on the calling thread for `f`. The check lets a write through
  only when the thread's run equals the marker's run, so another run's mark is refused like no mark. Calls nest.
- napi: `brain.withSwapRun(run)` returns the same brain (same pool, deadline and scopes) whose every call runs inside
  `with_run` on the pool thread. The run never leaks to another call of the plain brain.
- TypeScript: `withSwapRun(run, fn)` (`src/core/rust-engine/swap-run.ts`) keeps the run in an async context, and the
  Rust engine wraps each store call made inside it with `brain.withSwapRun(run)`.

The probe token goes through one owner operation, `engineSwapProbeToken(op, run, expiresAt?)`
(`src/core/rust-engine/swap-probe-token-op.ts`), so a client of the owner process mints it on the owner's store.
`mint` first reads the marker and refuses unless the store is `fenced` for that run; `remove` is idempotent. A remote
caller is refused in process, and the owner socket refuses both `engineSwapFence` and `engineSwapProbeToken` from a
network client, even one with an owner token that says it is local.

## Renewals

A process that took something before the fence keeps it through a probe wait longer than one term. These pass the
check inside `swap_fence::renewal`:

| Member | Passes | Still refused |
| --- | --- | --- |
| `renew_lease`, `release_lease` | a lease still live and held by the caller's token | `acquire_lease` (a new take) |
| `renew_consumer_row` | the caller's existing consumer row | a new row (`refuse_new`), and the purge of other rows |

A renewal never takes anything new: a take inside it is refused. Job leases (`renew_job_lease`), page embedding leases
(`renew_page_embedding_lease`), the managed lock and `renew_write_claim` stay refused: the work they protect writes
pages and jobs, which the fence refuses anyway.

A `gbrain serve` started on the fenced store (the brain server the probe checks) cannot write its local writer rows.
It starts without them and retries every second until the fence is accepted
(`src/core/persistence/provider.ts` `registerServeLocalWriters`); any other error at startup still stops it. The retry
logs once when it starts waiting and once when the registrations land, and ends when the engine disconnects. A
retryable error after the fence lifts (a busy registration lock) keeps the lane waiting and logs once for that lane; a
non-retryable one ends that lane with one line, and serve keeps running. While a
lane waits, a caller of that lane is refused `writer_registration_pending` (retryable, nothing written): the serve
reports the waiting lanes in its persistence capabilities, so a CLI with no credential file yet is told to retry, and
the serve's own check refuses the same way. A CLI command that checks its own writer as the serve's owner client
(`gbrain repair file-drift`, the keep_db admission; `src/core/persistence/identity.ts` `readLocalWriter`) reads the
same capability when its file or row is missing, and refuses the same way. That refusal lasts up to about a second
after the accept.

## Raw write handles that are not fenced

These open a write transaction without `Store::write`. None writes user page data:

| File | Handle | What it writes |
| --- | --- | --- |
| `lib.rs` | brain create | the format record of a new, empty brain |
| `lib.rs` | the first commit time at open | an empty commit on a multi-user brain with no commit time yet |
| `lib.rs` | `activate_log` | the format record and the log's meta record |
| `lib.rs` | `upgrade_format` | the format upgrade of an older brain, at open |
| `access_flag.rs` | the open-time scan | the access flag and its scan record |
| `keyword/index_build.rs` | the index repair at open | the keyword index state (derived postings) |
| `page_body/purge_record.rs` | the derivation purge sweep | removes derived records of pages already purged |
| `transactions.rs` | `raise_forward` | raises id counters after a transaction ends, so no handed-out id is reused |
| `transactions.rs` | `begin_transaction` | nothing itself; each statement runs through `write_chain` and is checked |

The other raw opens in `lib.rs` are the arms of `Store::write` (fenced). The record backends (`kv.rs`,
`redb_kv.rs`, `fjall_kv.rs`, `occ_kv.rs`) define the handles. The access flag's guard test
(`every_store_write_handle_stays_wrapped_in_the_flagging_writer`) keeps this list from growing silently.
