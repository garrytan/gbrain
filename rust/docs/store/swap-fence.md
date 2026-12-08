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
| `Store::accept_swap_fence(run)` / `swapFence('accept', run)` | Turns `run`'s `fenced` marker into `accepted`. An unfinished carry requires its owning run's current finish receipt (`carry_unverified` otherwise). Every acceptance writes a durable seal, including a seed-only store. No marker, or one for another run, refuses with `invalid_state`. |
| `Store::release_swap_fence(run)` / `swapFence('release', run)` | Deletes `run`'s `fenced` marker, for a run that ends before the switch took effect (nothing to switch, or it stops before the route probe). No marker is a no-op. Another run's marker (either state) and `run`'s own `accepted` marker refuse with `invalid_state` and stay. |

The managed carry's finish installs the run's `fenced` marker itself, in the transaction that verifies the carry
(`swap_fence::fence_in`, the same rule as `install`), so no native write lands between the verification and the install;
the run's own carry calls open the run's scope and go on behind it. Acceptance requires the unfinished carry's current owning finish receipt; any carry mutation invalidates that receipt. Every acceptance writes `carry_seal`, including on a seed-only store, so carry is sealed for good
(`rust/docs/store/persistence.md`, "Seal and receipt"): its rows, delete and clear refuse with `carry_sealed`, and a
finish returns its stored receipt, or refuses `carry_sealed` if no receipt exists. The seal is its own record: a later run that replaces the `accepted` marker with its
own install, and releases it, does not unseal the carry. Replacing a legacy accepted marker first materializes the durable seal. A later unrelated fence can accept without reusing the historical carry run.

`accepted` stays in the store: it is the proof that the probe passed, so a run resumed after a kill finishes and never
rolls back.

## The check

`write_chain` (the body of both arms of `Store::write`, and of every statement in an explicit transaction) calls
`swap_fence::check` first, before it wraps the handle in the access flag's `FlaggingWriter`. While the marker is
`fenced`, every write is refused with `engine_swap_write_fenced` (message: `engine swap run <run> fences this store
until its route probe passes; nothing was written`), except the swap run's own install, accept, release and managed
carry calls. Those calls carry the run on the calling thread for their write. A sealed carry still refuses rows, delete
and clear calls after the fence is released. Reads are not checked.

- The check reads the marker inside the write transaction, so the read is in the transaction's read set: an
  optimistic write that read no marker and commits after the install conflicts, runs again and is refused.
- An explicit transaction holds the store's exclusive writer from `begin_transaction`. An install that arrives while
  one is open waits for it and commits after it ends: statements that ran before are kept, every statement after the
  install is refused.
- The marker is a record, so the fence holds in every process that opens the store, including a client of the
  owner process.

## Raw write handles that are not fenced

These open a write transaction without `Store::write`. None writes user page data:

| File | Handle | What it writes |
| --- | --- | --- |
| `lib.rs` | brain create | the format record of a new, empty brain |
| `lib.rs` | `upgrade_format` | the format upgrade of an older brain, at open |
| `access_flag.rs` | the open-time scan | the access flag and its scan record |
| `keyword/index_build.rs` | the index repair at open | the keyword index state (derived postings) |
| `page_body/purge_record.rs` | the derivation purge sweep | removes derived records of pages already purged |
| `transactions.rs` | `begin_transaction` | nothing itself; each statement runs through `write_chain` and is checked |

The other two raw opens in `lib.rs` are the arms of `Store::write` (fenced). The record backends (`kv.rs`,
`redb_kv.rs`, `fjall_kv.rs`, `occ_kv.rs`) define the handles. The access flag's guard test
(`every_store_write_handle_stays_wrapped_in_the_flagging_writer`) keeps this list from growing silently.
