# Rust engine: the multi-user server (design note)

Status: design only. No engine code changes with this note, and nothing here is approved to build. Each
server phase (M1 to M5 in [RUST_ENGINE.md](../RUST_ENGINE.md#path-to-a-multi-user-server)) still starts
only with the maintainer's yes, and each groundwork item below lands only after the maintainer picks it.
The Dec 1 targets (shadow release Nov 26, opt-in swap Dec 1) come first; nothing here takes a landing
slot from them.

Pinned commits: master `93ac9b205a`, Rust trunk `rust-engine/main` `3e79ea5896` (2026-11-24). Paths
with line numbers are at the trunk commit unless the line says master. The plan sections this note
builds on are "Process model", "Concurrency without PGLite-style locks", "Data on disk" and "Path to a
multi-user server", and decisions D17, D19, D20, D21 and D22. The design choices come from the
prior-art map, [multi-user-prior-art.md](../../research/rust-engine/multi-user-prior-art.md).

## TL;DR

- We learned that the landed store is closer to a server than the plan assumed. It already has an
  optimistic, serializable commit pipeline with group commit (`occ_kv.rs`, behind
  `GBRAIN_RUST_CONCURRENT_WRITES=1`), a durable commit sequence, an injected clock and id source
  (`env.rs`), a seeded simulation crate (`gbrain-sim`), a format registry, and an owner socket with
  request ids, deadlines, cancel, bounded queues and an "outcome unknown" contract.
- We also learned where it is still tied to one process on one machine: the access record a call runs
  under is asserted by the client, not proved; writes carry no origin (which machine, which process);
  the commit sequence is a counter, not a log a follower can read; explicit transactions hold the
  whole writer; and the write journal's comment and code assume one owner process.
- You should pick a small set of default-off groundwork items now (the ranked list below), so the
  server phases extend this code instead of rewriting it. The top items cost a few hundred lines each,
  change no output while off, and can land after Dec 1 without taking a swap slot. The conformance
  and property tests can be written now and run today on PGLite, Postgres and the single-writer
  Rust arm, with their multi-writer cases pending.

## Default on (ruled 2026-11-25)

The maintainer, Slack, 2026-11-25 at 3:20 PM PST, "Do it" (decision D26 in [RUST_ENGINE.md](../RUST_ENGINE.md)):
multi-user Rust lands on master about Dec 9 with its switch off (`GBRAIN_RUST_MULTIUSER`, default off), and Rust
turns on by default when parity holds and no data is lost. Speed losses are measured and named but do not block.
This replaces "default only after Rust beats Postgres on every speed axis".

The bars that still gate the default:

- Switch off is byte-identical: goldens, the Rust tally pins and the full parity suite on PGLite, Postgres and Rust.
- The 22 multi-writer conformance cases pass (section "Tests to write now").
- At least 10,000 seeded crash-replay runs, with the commit log on, lose no data. The commands are
  `GBRAIN_SIM_SEEDS=10000 cargo test -p gbrain-store --release --test multi_writer_sim -- --include-ignored p_h` and
  `GBRAIN_SIM_SEEDS=10000 cargo test -p gbrain-store --release --test sim -- --include-ignored logged multi_writer`
  (in `rust/`). The first filter selects `p_h_with_the_log_…`: the whole store with multi-user mode and the log on
  (asserted), on both record stores that keep the log (`OccKv`, and `RedbKv` through `Store::open_kv`; `FjallKv` and the
  read-only store refuse the log). After the crash, `check_recovery` and the batch checker judge the reopened records, the
  log replays to them, and every acknowledged page reads back; a committed control plants log bugs and requires those
  checks to fail.
- CLI, JSON and MCP output is byte-identical embedded, served and with the switch on.

## What "multi-user" means here

Three steps, each building on the last. They are the plan's phases M1 to M3; M4 (replication and high
availability) and M5 (Postgres deprecation) are covered only where they constrain today's format.

1. **M1, one server, many clients.** One Rust engine process serves a brain. Clients on the same
   machine or over the network call it through a wire protocol that carries the typed `BrainEngine`
   methods. CLI, JSON and MCP output stay byte-identical to an embedded brain.
2. **M2, many users.** The server knows who each caller is. Every read and write runs under a scope
   the server built from an authenticated credential, never under a scope the client sent.
3. **M3, writers on many machines.** Several hosts write the same brain at once through the server.
   Claims, leases, fencing and per-entity fact order hold across hosts. A multi-host Postgres brain can
   move to a served Rust brain through shadow mode and back.

What it does not mean: several processes opening the same store files directly, multi-primary
replication, or offline writers that merge later. The prior-art map rules out shared-file writers
(file locks come back, D20), and the plan names one primary that writes (M4: "only one primary
writes").

## What exists today

These pieces are already server-shaped. The server phases should reuse them, not replace them.

| Piece | Where | Why it matters for the server |
|---|---|---|
| Optimistic serializable commits with one ordered pipeline and group commit | `rust/crates/gbrain-store/src/occ_kv.rs:1-40` | This is the FoundationDB design the prior-art map recommends. Writers never hold the record file's writer; the pipeline validates read sets in commit order and writes each batch with one fsync. Off by default (`OpenOptions::concurrent_writes`, `lib.rs:156-160`). |
| Non-conflicting counter writes | `kv.rs:41-82` (`allocate`, `raise_counter`, `add_i64`, `counter_below`) | The plan's "hot keys" rule: quotas, caps and id sequences never retry-storm. |
| Durable, monotonic commit sequence | `redb_kv.rs:19-27` (`SEQ_KEY`), `redb_kv.rs:292-315`, `Store::commit_version` (`lib.rs:503-506`) | The seed of a log position and a read-your-writes token. It is written in the same redb commit as the records. It numbers batches, not single writes (audit row A6), and the TypeScript wrapper drops the value `commitTransaction` returns (`src/core/rust-engine.ts:473`). |
| Injected time and ids | `env.rs:5-15` (`Env`), `TransactionClock` (`transactions.rs:62-90`) | The simulation can replay a seed; a server can stamp server time. |
| Simulation crate and history checkers | `rust/crates/gbrain-sim/src/` (seeded scheduler, fault-injecting disk, `check.rs` serializability and recovery checkers); `rust/crates/gbrain-store/tests/sim.rs`; `tests/occ_history.rs` (4, 16 and 64 writer threads on the optimistic store) | Deterministic simulation from day one, the habit the prior-art map credits to FoundationDB and TigerBeetle. Gap: the seeded scheduler drives only the single-writer store; the optimistic store is tested with OS threads, so a failing interleaving is not always reproducible (`occ_history.rs:23-25`). |
| Format registry with reserved rows | `rust/docs/store/format.md` "The registry", `tests/format_registry.rs` | A format number can be claimed for multi-writer metadata before any branch writes it. |
| Idempotent write identity | `journal.rs:8-12`, `RequestRecord` (`journal.rs:202-237`) | A write is `(principal kind, principal id, request_id)`; replay returns the stored receipt. `extra` (`journal.rs:233-237`) keeps unknown fields, so an added field survives an older build. |
| Owner socket protocol v2 | `src/core/rust-engine/owner-ipc/protocol.ts:1-60` | Versioned hello, call ids, deadlines, cancel, bounded queues (`owner_busy`), `outcome_unknown` with confirming reads. This is the seed of the M1 wire protocol. |
| Access checks in the store | `rust/crates/gbrain-store/src/access_*.rs`, `page_visibility.rs`, `owner_only.rs` | Visibility is computed in the store from an access record, not in the napi layer, as D19 asks. |

The audit below lists what still depends on one writer, one owner process or one machine.

## Target shape

```
  CLI / MCP / agents on host A        CLI / MCP / agents on host B
            |                                   |
     typed engine client                 typed engine client       (TypeScript, same BrainEngine API)
            |   wire protocol (M1)              |
            +---------------+-------------------+
                            |
                 +----------v-----------+
                 |  gbrain server       |  authenticate -> principal -> Scope (M2)
                 |  session per conn    |  deadlines, cancel, permits, request ids
                 +----------+-----------+
                            |  Store API seam (typed operations + Scope + WriteOrigin)
                 +----------v-----------+
                 |  gbrain-store        |  typed operations, I1-I15 access checks, write hooks
                 |  optimistic txns     |  read/write conflict ranges per transaction
                 +----------+-----------+
                            |
                 +----------v-----------+
                 |  commit pipeline     |  validate in order -> assign commit version
                 |  (one per brain)     |  -> group commit -> append commit log -> publish
                 +----+------------+----+
                      |            |
              records.redb     commit log  ----> follower / backup / shadow (M4)
```

Three seams carry the design. Each can be cut now without a server.

1. **The Store API seam.** Every store entry point takes an explicit `Scope` (who reads or writes,
   and which sources) and, for writes, a `WriteOrigin` (which writer, which process incarnation,
   which machine). Today the access record arrives as a call argument and the origin does not exist.
2. **The commit seam.** The pipeline already numbers commits, but the number counts batches: every
   transaction accepted into one group commit gets the same sequence (`occ_kv.rs:442`, `:502`). It
   should give each transaction its own position (batch sequence plus index in the batch) and emit one
   commit record per transaction (position, write ids, origin, the logical changes), in the same redb
   commit as the records.
3. **The session seam.** A connection, not a thread or a process, owns a transaction, a snapshot and
   a writer permit. The owner socket already models a connection; the store's explicit transaction
   does not yet (it holds the whole writer, below).

## M1: server mode and wire protocol

**Process.** M1 runs one server process per brain. Open decision M below: the server can be
`gbrain serve` (TypeScript) hosting the in-process addon, or a native Rust binary. The recommendation
is `gbrain serve` for M1, because operations, the persistence coordinator, hybrid fusion and the
error contract are TypeScript and must stay byte-identical (plan, "What changes and what stays"). The
Store API seam keeps a native server possible later.

**What the wire carries.** The plan says the wire carries typed `BrainEngine` methods. That matches
the owner socket today (`{ t: 'call', id, member, args }`). Two call shapes are needed:

- *Member calls*: one `BrainEngine` member, one round trip. Reads and single writes.
- *Whole operations*: one write operation sent whole and run in the server's own transaction
  (`owner-ipc/whole-op.ts` already defines this for the four `import*` members). This is how a remote
  client writes without holding a transaction open across the network.

Interactive transactions over the wire (a client opens a transaction and sends many calls in it) are
possible but costly: a slow client holds a snapshot, and with today's exclusive transaction it holds
the whole writer. M1 should ship whole operations first and interactive transactions only on the
optimistic path (open decision N).

**Protocol rules to keep from the owner socket.** Versioned hello with capabilities; a call id per
connection; `deadline_at` and `cancel`; bounded queue, in-flight bytes and connections with a
retryable `owner_busy`; exactly one result per call; `outcome_unknown` when a started write's answer
was lost, with a confirming read that waits for the earlier call (`confirming-reads.ts`). These are the
rules a network client needs most, and they are built and tested.

**Protocol rules to add.**

- A server-wide request id, not a per-connection call id, so a client that reconnects can ask "did
  request R commit?" and retry by request id (the plan's PR 18 target). The write journal already
  keys idempotency on `(principal, request_id)`.
- A read-your-writes token: every write result carries the commit version; a later read may say
  "at least version V" and the server waits (bounded) until its published version reaches V. This is
  SpiceDB's consistency token, and the commit sequence already is the number.
- Framing that is not one JSON line per frame: a length prefix and a binary value encoding for vectors
  and large bodies. The current JSON-line codec (`owner-ipc/codec.ts`) is fine on one machine; over a
  network the 128 MiB frame limit and JSON vectors are a cost. Keep the tagged value model.
- Transport: Unix socket (as today) plus TLS over TCP. Authentication moves into the hello (M2).

**Exit proof (from the plan).** The engine tests and memory-verb conformance pass through the wire;
CLI, JSON and MCP goldens are identical against an embedded brain and a served brain; the added
latency is measured and listed.

## M1 as built (lane L3, behind `GBRAIN_RUST_MULTIUSER`)

Status: built on the multi-user integration branch, default off. With `GBRAIN_RUST_MULTIUSER` unset nothing below
runs: the owner speaks only protocol v2, a v3 hello gets the v2 version refusal, and a configured `rust_server` is
ignored. Per-user access (M2), leases and cross-host claims (M3), per-transaction positions and optimistic explicit
transactions are other lanes; this section says where M1 waits for them.

**Run a server.** On the machine that holds the brain:

```bash
export GBRAIN_RUST_MULTIUSER=1
gbrain auth create laptop --rust-server-owner          # prints the owner server token once
export GBRAIN_RUST_SERVER_TLS_CERT=/path/cert.pem GBRAIN_RUST_SERVER_TLS_KEY=/path/key.pem
gbrain serve --rust-listen 0.0.0.0:4141                # plain TCP is allowed only on 127.0.0.1
```

**Connect a client.** On another machine, no brain directory and no Rust addon are needed:

```json
{ "engine": "rust", "rust_server": { "url": "gbrain+tls://brain-host:4141", "token_env": "GBRAIN_RUST_SERVER_TOKEN", "ca_file": "/path/ca.pem" } }
```

with `GBRAIN_RUST_MULTIUSER=1` and the token in `GBRAIN_RUST_SERVER_TOKEN`. `GBRAIN_RUST_SERVER_URL` overrides the URL.
The client verifies the server certificate before it sends the token; there is no switch to turn that off.

**Say to your agent:** *"Connect this machine to the brain on my home server"* (the agent sets `rust_server` and
the token variable, then runs `gbrain stats`).

### Protocol v3

Grown from the owner socket v2 (`src/core/rust-engine/owner-ipc/protocol.ts`, "Protocol v3"); the server side is
`src/core/rust-engine/served/session.ts` in front of the owner's one dispatcher, so the Unix socket and the network
share permits, queues, bounds and the confirming-read holds.

- Hello `{ t: 'hello', v: 3, version: 3, caps, auth? }`; the server answers with its v2 hello fields plus `caps` (the
  intersection) and `server_id`. A v2 owner answers a v3 hello with its v2 hello, so the client names both versions.
- Transports: TCP with TLS, or plain TCP on loopback, with `u32 BE` length frames and an optional binary tail for
  large byte and float arrays; the Unix owner socket keeps JSON lines and needs no token (the kernel proved the peer).
- `call` and `fn` frames carry `req` (UUID v7), `retry`, `remote`, `min_position`, `txn`, and `claim` when the caller set one
  (`src/core/member-claim.ts`: client id, verified principal kind and id, source, allowed sources; no token; every remote operation sets its caller's,
  `src/core/operation-load.ts`, with the sources it may read in process: its token grant, else its source plus its
  federated or bound sources; the owner socket's remote frames carry it too); owner results carry `position`
  for writes only when positions were negotiated (see the M13 amendment below) and `cid` (a correlation id the server logs) for an unexpected error. Over the network, errors cross
  without stacks or causes.
- `cbcall` / `cbresult`: a function argument that returns a value (for example a job admission policy) runs on the
  client; an open transaction handle passed to it crosses as a reference, and calls on it run in that transaction on
  the server. A callback that does not answer within 10 s fails the call and rolls its transaction back.
- `txn` frames (`begin`, `commit`, `rollback`): interactive transactions over the wire, answered only when the server
  engine reports `multi_writer` (optimistic explicit transactions; every multi-user Rust owner does). No switch is needed.
  A transaction rolls back on disconnect and after 30 s. When the server engine loses the commit to another writer (optimistic
  transactions), it does not run the waiting callback again: it ends the transaction `revision_conflict` reason
  `transaction_conflict`, nothing of it kept, and the client runs its own callback again from a fresh transaction, at
  most 8 more times, then `revision_conflict` reason `transaction_contention`, as the in-process engine does.
  The rerun's `begin` names the lost transaction's id in `rerun_of`, and the server starts the rerun with that run's
  lost keys and age, so it keeps its place in line (an unknown id is ignored). Until then `transaction(fn)` on a served client refuses
  exactly as on a local second process (decision N: whole operations first).

### Who gets in (until M2)

Only an owner server token: a legacy access token minted with `--rust-server-owner` (its id is in the brain config
key `rust_server.owner_token_ids`) that verifies through the HTTP server's bearer check with full scopes and no
operation list, source grant, slug fence, takes-holder list, member or act-for binding, attest right or trust floor.
OAuth clients and every narrower token refuse `permission_denied` (`token_not_owner`) before any call runs, except an
access-token key (no act-for binding) bound to an enabled member of a multi-user brain, which refuses `member_wire_closed` (see
Member keys). The
token is re-verified every 2 s while a connection lives, and its expiry at every admission: a revoked or expired
token stops new work within about 2 s, and so does a recheck that has not answered within 30 s; transaction
begin and commit and callback answers pass the same check (a commit after revocation rolls back). Work already
started is not undone. Such a connection runs with the owner's
trusted local view (`Scope::trusted_local`, I-6). A frame's caller access record and `remote: true` only narrow it:
a remote caller reads through the remote read allow-list and sends no writes or whole operations, on both sides.
`remote: false` refuses for a principal whose floor is remote.

### Member keys (M2, built; off until the server pins land)

A live access-token key bound to an enabled member of a brain in multi-user mode is a member
principal (`served/auth.ts`). An OAuth client's key is not a member key on this path: it refuses `token_not_owner`, as before. Ruling A1 (2026-12-01) keeps member keys off the wire until the server pins for the rows
of `a1-arg-guards.tsv` land: until then the hello refuses a member key `permission_denied` (`member_wire_closed`), and
the message names the brain host's `gbrain serve --http`, which serves members with the same key. An unbound key
refuses `token_not_owner`; a key bound to a disabled or removed member fails the bearer check (`token_invalid`).
When the wire opens (`MEMBER_KEYS_ON_SERVED_WIRE`), a member principal works like this:

- Its floor is remote. The hello answer carries `floor: 'remote'`, so the client runs every call as a remote caller's
  (a local CLI's too) and sends its writes as whole operations. A frame with `remote: false` refuses `remote_mismatch`.
- The client sends no access record and no member claim. The server applies the record it builds from the stored
  grant (`remoteCallerAccess`, the one the HTTP server's dispatch builds) and the member claim of that grant; a frame
  that sends a different record refuses `access_mismatch` (B3).
- A whole operation runs under the stored grant: the server puts it in place of the claimed one, takes the source and
  takes-holder list from it, and drops the client's federated source list; `verifyRemoteClaim` checks the result.
- The record and grant are rebuilt at every recheck (2 s); a revoked key stops new work as for an owner token.
- Not on this path yet: act-for bindings (refused `token_not_owner`), private-page grant reads and lineage (the record
  is built with no private sources and not read-only), and the protocol v3 follower.

The mint writes the token row and the owner list in one transaction, so two mints at once never drop each other's
id. A second process on a served brain cannot open a transaction over the owner socket: there the mint writes step
by step, reads the list again, and revokes and fails a token whose id is missing (create it again). Known loss: a
second mint that rewrites the list after that read can still drop the first token's id; that token is then refused
`token_not_owner` until it is created again. An expiring owner token is minted only where a transaction runs.

One narrower token gets in: the engine swap's probe token, a legacy token with only the `read` scope and none of the
restrictions above, listed with its expiry in `rust_server.probe_token_ids` (principal `probe_token`). It may send the
hello and calls to one member, `readPersistenceBrainId`, with no caller access record and no transaction; every other call,
whole operation and transaction begin refuses `permission_denied` (`probe_only`) before it runs. It is rechecked like
an owner token and stops at the earlier of its own expiry and the listed one. A server older than this rule refuses it
`token_not_owner`.

### Request ids, positions and busy owners

Member-token reads bypass RequestTable outcomes on every call, including retries and reused request ids.
The server reauthenticates each read and reapplies current visibility and revocation state.
The table below applies to other calls; write-journal idempotency is unchanged.

| Case | Server answer |
|---|---|
| fresh `req` | runs |
| `retry`, same principal, still running | attaches; answered with that call's outcome |
| `retry`, same principal, finished | the stored outcome; nothing runs |
| `retry`, no record (server restart, about 10 min old, eviction) | a read runs again; a member-only read bypasses stored and attached RequestTable outcomes so the server reauthenticates it and reapplies current visibility or revocation state; `put_page` runs again with its journal request id bound to `req`, so the write journal answers with its recorded receipt; any other write ends `owner_unavailable` `outcome_unknown` with the confirming read and never runs again |
| same `req`, other arguments | `idempotency_conflict`; nothing runs |
| refused before it ran (`owner_busy`, a credential or protocol refusal) | no record; the client's resend is fresh |

The client resends every waiting call after a reconnect (bounded at 10 s): with `retry: true` when a copy of it was
written and no answer since says it never ran, so the server answers by its request id and a write never runs twice;
fresh when it was never written or its last answer was `owner_busy`. Calls inside a transaction are not resent: their
transaction rolled back with the connection. A connection that dropped while idle reconnects on the next call; when
no connection comes back, a call ends `owner_unavailable`, `outcome_unknown` if it may have run, else `not_sent`. It
retries `owner_busy` with backoff inside the caller's deadline (60 s when there is none), so a caller sees `timeout`
only at its own deadline (decision R).

Positions (negotiated owner connections only; see the M13 amendment below): on the single-writer store every commit is alone in its batch, so the server returns
`{ sequence: <commit sequence>, index: 0 }`, which is exact. On the optimistic store
(`GBRAIN_RUST_CONCURRENT_WRITES=1`) several transactions share a sequence, so the server returns no position and a
read with a token refuses, until lane L2's per-transaction positions merge. A read with `min_position`
(`cp1:<sequence>.<index>`) waits until the published position reaches it, bounded by its deadline (30 s when it has
none). No position appears in CLI, JSON or MCP output.

### File locality

A network client's paths are not the server's. `importFromFile` and `importImageFile` read the file on the client
and send its bytes (`importClientFile`); the server imports a private copy at the same relative path and removes it
(the import's source root is that copy). The symlink check runs on the client and names the client's path.
`importManagedFiles` refuses (`managed_persistence`), and `snapshotStore`, which names a path on the server host,
refuses with `engine_capability_missing` reason `served`: run it on the server.

### Stores a member returns, and the publication store calls

Members that return a store object (`worktreeClaimStore`, `writerAdminStore`, `writerReleaseStore`,
`publicationJournalStore`, `chronicleStore`, and the managed-mode stores `manualLinkStore`, `topologyStore`,
`gitEffectStore`, `gitDurabilityStore`, `refreshStore`, `groupPublishStore`) are plain objects on a served client: each
method crosses as `<member>.<method>` inside a transaction, or as the v3-only whole operation `servedStoreCall`. The
client builds each store from the v3-only whole operation `servedStoreKeys(member)`, which answers the method names of
the owner's store (names only, never values; only for those members), once per connection, so the store has the owner
store's methods as its own keys and a spread or a wrapper keeps every one. `servedStoreKeys` is read-only metadata: it
runs no store method and reads no brain data, and it needs no access beyond the store getter's own. On the owner socket
(protocol v2) all three v3-only operations (`servedStoreCall`, `servedStoreKeys`, `servedBrainCall`) refuse with
`engine_capability_missing` ("the owner does not run this operation for other processes"), as an unknown name does, and
a remote caller's `servedStoreKeys` is refused like any whole operation off the closed list. The shared-skill
publication path, which calls a few store methods directly (`shared-skills/rust-publication.ts`), reaches them as
`brain.<method>` or `servedBrainCall`, limited to the methods `served/store-returning.ts` lists. A transaction handle
records the page keys its `lockPageKeys` took on the server, so held-key checks answer as in process. A plain member
called on a transaction must be one the owner forwards; the call keeps the frame's caller access record and deadline.

### Remote writes over the served wire

An agent-facing (remote) caller of a served client (an MCP request over HTTP or stdio, a non-application job authority, a
remote verified writer) writes only through **whole operations of one closed list**, never through single engine members.
The list is `REMOTE_WHOLE_OPERATIONS` in `src/core/rust-engine/served/remote-whole-ops.ts`:

| Operation | Served parity proof |
|---|---|
| `put_page` | `credential-grant-writes`, `owner-write-privacy`, `unbound-claim`, `world-only-spelling-read` |
| `put_pages`, `capture` | `remote-links`, `plain-member-writes` |
| `delete_page` (soft delete only), `add_tag`, `remove_tag`, `add_link`, `remove_link`, `remember`, `forget`, `restore_page`, `edit_page` | `served-remote-writes` |
| `add_timeline_entry` | `timeline-add` |
| `revert_version` | `page-mutation-reads` |
| `takes_add`, `takes_update`, `takes_supersede`, `takes_resolve`, `takes_remove` | `takes-prepare` |
| `cancel_write_request` | `write-request-cancel`, `admin-counts` |
| `request_tools` (persist form only) | `request-tools-persist` |
| `run_doctor` (an admin-scope read) | `served-remote-doctor` |

`test/rust-served-remote-whole-ops.test.ts` requires each listed operation to be a write operation with a parity file that is
a `served` row of `test/engine-parity/rust-served-set.tsv`, with two named exceptions, `request_tools` and `run_doctor`
(below). A remote
`delete_page` is a soft delete: the operation refuses a remote purge (`permission_denied`) and a remote retention purge
(`invalid_params`) before it deletes, on the server as in process. Its guest-note check reads the engine member
`readGuestDeleteRow`; a Rust brain keeps no guest marks or promotions, so no page there is a guest note it refuses.

How one crosses:

- The client sends `runOperation(name, params, context, { auth })` with the remote mark: `context` holds only the plain keys
  of `REMOTE_CONTEXT_KEYS` (source, admission origin, federated sources, agent label, transport, takes holders), and `auth`
  is the caller's grant without its bearer token.
- A guest note's attribution crosses beside them as `guestChannels`, reduced to the `X-Gbrain-Guest` header and
  `_meta.guest` (no other `_meta` key). The server refuses any other shape and runs the same guest admission as in process:
  the writer must be on the source's writer list in the server's own store, at submission and at publication; the label
  is syntax-checked; the frontmatter's sender and group must equal the attribution; the readers must be the owner and
  the one audience principal of the caller's access record.
- K (owner-ipc/remote-check.ts) lets a remote whole operation through only on the served wire and only when it is on the
  list; on the owner socket (v2) every remote whole operation is still refused. The served session refuses it for any
  principal other than the brain owner's floor or a member key; a member key's runs under its stored grant (above).
- The server runs the operation's own handler with `ctx.remote` true and the remote caller mark on, under the access record
  B3 proved for the connection (for the owner's floor: the client's narrowing claim). The claimed grant is a narrowing claim
  too: the server checks the operation's scope against it again and refuses `permission_denied` before anything runs.
- Fencing and replay are the owner's: its persistence journal and claim fences, unchanged. A journaled operation's request id
  is the wire request id, so a retry after a restart is answered by the journal's own receipt, never a second write.
- Remote single-member writes stay refused, with one exception below. Remote reads cross only as the typed reads of
  `OWNER_IPC_REMOTE_READS`.

**The two side writes.** `OWNER_IPC_REMOTE_SIDE_WRITES` (owner-ipc/routes.ts) holds exactly `bumpPageRetrievals` and
`insertRetrievalEvents`. `test/rust-owner-ipc-remote.test.ts` pins the list to those two members; any addition waits for a
ruling.

- `bumpPageRetrievals` is the usage stamp a remote read (`get_page`, `query`, `search`) makes in process too. It feeds
  ranking and sampling, so a forged stamp could move what other callers see: the server resolves each id to its page and
  stamps only when the caller may read every one (served/remote-member-policy.ts); one id outside the caller's read scope
  refuses the whole call and stamps nothing, on an ordinary frame and inside a transaction the caller holds. The stamp
  stays best-effort: a failed stamp never fails the read.
- `insertRetrievalEvents` is the retrieval event a remote search, query, recall or think stores when retrieval feedback is
  on (src/core/feedback/record.ts). The server stores a batch only when the frame carries a claim, every event's
  `client_id` equals the claim's client, every page and link end is one the caller may read, the batch is well formed and
  bounded, every event's source is in the claim's allowed sources when that list is not empty (the list replaces the
  claim's scalar source, as `sourceScopeOpts` does; with no list, no source is checked, only page readability), and no answer id repeats in it (served/retrieval-event-policy.ts). An answer id already stored for another
  client or operation refuses `answer_id_taken`; an exact retry stores nothing more. Any refusal stores nothing for the
  whole batch. The check and the insert run under an in-process lock keyed by answer id; inside a transaction frame the
  lock does not span the commit, and two server processes do not share it. The claim is the connected process's
  assertion, not a credential: it narrows what a write may name and does not prove the end user.
- The feedback queue writes each answer under the access record, remote mark and claim of the caller that made it, and
  batches only answers with the same context.
- A lost event is never silent. A record that throws gives the answer the warning `FEEDBACK_RECORD_FAILED`; a queue
  overflow or a failed drain writes one stderr line (code, operation, count) and gives the same client's next answer
  `FEEDBACK_EVENTS_LOST:<n>`; `rate_answer` on a lost id answers `answer_unavailable` reason `event_lost`. The warnings
  are in `_meta.retrieval.feedback.warnings` (search, query, recall) and `result.warnings` (think, synthesize). No answer
  carries the warning when a synthesize fails with no extractive result, when a degraded recall records nothing, when the
  client never answers again (stderr only), or when the process exits with queued events.

**The one transaction setting.** `OWNER_IPC_REMOTE_TXN_SETTINGS` (owner-ipc/routes.ts) holds exactly `beginSnapshotRead`.
A remote caller may send it only on a transaction it holds (a frame with `txn`), where it makes that transaction one
snapshot or read-only and ends with the caller's own commit or rollback. A remote fuzzy `get_page` reads its candidates
this way in process (ops/pages.ts). Outside a transaction it stays on `OWNER_IPC_REMOTE_DENY`, at the client and at the
server, and a write inside the caller's transaction stays refused as anywhere else. `test/rust-owner-ipc-remote.test.ts`
pins the list to that one member.

**The one parameter form.** `request_tools` is a read-scope operation marked `mutating`: only its persist form writes (the
caller's OAuth client row and its `surface_change` audit row). `REMOTE_WHOLE_PARAM_FORMS` (served/remote-whole-ops.ts) lets
it cross only as `{surface}` without `tools`, for a claimed grant with a client id; the client and the server both check
the form. Its listing and descriptor forms read the operation registry in the client process, and the stdio session widen
(no client id) changes the client's own session, so they run on the client as before. A `{surface, tools}` call runs on the
client and sends its inner persist whole. The caller's `surfaceCeiling` crosses as a narrowing claim: the brain server has
no ceiling of its own, so the claim can only lower the default `full`, and a value that is not a surface name is refused
before anything runs. The persist rate limit is the server's, per client id. After the server's answer, the client runs
the caller's tools/list_changed hook, as the in-process persist does. The persist lands on the caller's own OAuth client
only: a grant whose principal is another client, or a legacy token, never sets a client's surface (the handler refuses
`client_mismatch`, or answers `persisted: false` for a legacy token), in process and over the wire alike.

**The job reads (S5).** `get_job`, `get_job_progress`, `list_jobs` and `get_job_stats` are admin-scope reads that write
nothing. Their rows hold the job queue token and the submission authority (`getJob`, `listJobPage`, which stay on
`OWNER_IPC_REMOTE_DENY`), so they cross whole like `run_doctor`: the brain server runs the handler, and `publicJob` removes the
authority and redacts the queue token and a running job's lock token on the server, before the wire. The lock token is
a worker's fence; no worker reads it from an op answer, so every op caller (local, MCP stdio, MCP HTTP, a member's
credential on a served route) sees a held lock as `[redacted]`. Each may run again on a retry with no request record;
the replay row of each lists every parameter of its definition (`list_jobs` lists `finished_since` only for that reason).
`served-remote-jobs` proves the answers on every arm and that no queue token or authority is in an answer, notice or log
line. These forms stay refused on a served client, each a typed refusal pinned on both served routes: `wait_job` (a whole
wait would hold one of the owner's request permits for up to 55 s), `get_agent_job` and an agent-scope `get_job` or
`get_job_progress` (`assertJobOwned` reads raw SQL), a `list_jobs` with `finished_since` (terminal-events.ts reads raw SQL),
a remote `submit_job` (mutating, not a whole operation), `sources_status` (raw SQL), and `get_status_snapshot`: its sync report
(`buildSyncStatusReport`, sync-status-report.ts) reads raw SQL whenever a source exists, so it answers on no Rust arm. A named
limit: remote `get_status_snapshot` is refused on multi-user Rust (buildSyncStatusReport is executeRaw).

**The write-receipt, conflict, attribution and watch reads (S5).** `get_write_request` and `list_write_requests` cross whole
(ruled 2026-12-03, lane L3 S5 merge; see "The member-lookup reads" below). A remote `list_write_conflicts`,
`get_write_attribution` and `list_watches` run on the client and cross as typed reads; the list below is the eight typed reads
the S5 slice first opened, three of which (`readRequestIndexStates`, `readRequestEffects`, `readWriteWatermarkRow`) the two
receipt reads no longer send from a served client:
`readRequestIndexStates`, `readRequestEffects`, `readWriteWatermarkRow`, `listDriftConflictGroups`, `readDriftConflictBounds`,
`readDriftConflictDetails`, `readRowAttribution` and `listWakeWatches`. Each but `readRequestIndexStates` (which carries no row
data) takes a scope argument the client chose and is an A1 row. `served-remote-write-requests` and `served-remote-watches`
prove them; the `applied: true` paths of a pending or committed receipt read raw SQL and are not proved there. A stdio
`list_watches` caller still refuses at `readLiveMember` (not served). Five more members are denied, each with its reason:
`listUnreviewedJobs`, `lockLegacyAccessTokens`, `readLiveOauthClients`, `readSharedSkillDeliveryBatch` and
`readSharedSkillMember`. 31 local-only rows now carry a `not reached:` reason.

**The skill catalog reads (S5).** `list_skills` and `get_skill` with `schema_version: 2`, and `get_skill_asset`, are read-scope
reads that write nothing. Their handlers read the catalog's cursor key (the brain's token secret, `readSharedSkillCatalogIdentity`),
which never crosses to a remote caller, so they cross whole like `run_doctor`: the brain server runs the handler, the key stays on
the server, and no answer, notice or log line carries it. The other forms of `list_skills` and `get_skill` (no `schema_version: 2`)
run on the client as before. Each may run again on a retry with no request record, on the same terms as `run_doctor`; the replay
row of each lists every parameter of its definition. `served-remote-skills-catalog` proves them. `get_skill_policy` crosses whole
too (ruled 2026-12-03; below). An OAuth client's grant is read through `readOAuthClientMemberGrant` and, for a queued job,
`readJobPrincipal` (which now also carries `bound_tools` and `bound_source_id`), never through the whole client row, whose secret
hash a remote caller must not receive (`readOauthClient` stays refused). `served-remote-oauth-principal` proves it. `join_brain`, `leave_brain` and `sync_brain_skills`
stay refused on a served client: they stop at `readSharedSkillServingEpoch`, the member authority's epoch read, and nothing runs
(`served-remote-skills-membership`). S5 makes no per-user security claim; per-user access must not lift while a1-arg-guards.tsv has rows.

**The member-lookup reads (S5, ruled 2026-12-03).** Merging trunk's multi-user guards made three reads resolve the caller's member
on the way: `get_skill_policy` (the owner-only skill-source filter reads `readCredentialMemberId` and `listSourceRoutingRows`) and
`get_write_request` and `list_write_requests` (per-member receipt visibility reads `readLiveMember`). Those three members are local-only
and stay so: no `OWNER_IPC_REMOTE_READS` entry, no `a1-arg-guards.tsv` row. The three operations cross whole instead, as `list_skills`
does, in every parameter form (no `REMOTE_WHOLE_PARAM_FORMS` entry): `get_skill_policy` is an admin-scope read that needs `skill_publisher`;
the two receipt reads are write-scope reads. The brain server verifies the caller's claim against its stored grant, runs the handler
in process under it, so the handler's own authorization (the principal and grant checks, the owner-only source filter, the per-member
receipt fence) applies exactly as for an in-process caller, and answers. A caller with no claim, a non-owner member and a token outside
its source grant get no more than the same caller in process (`served-remote-oauth-principal`, `served-remote-write-requests`, each on
PGLite, Postgres and the Rust arm, call frame and in-transaction). A raw remote client frame of `readCredentialMemberId`,
`listSourceRoutingRows` or `readLiveMember`, outside or inside a held transaction, still refuses `engine_capability_missing`. On a
served route a deleted, revoked or narrowed credential is refused first by the server's claim check with the same `permission_denied`
code and a narrower message. Each replays with no request record on its own parameters only. `list_write_conflicts` and
`get_write_attribution` do not look up a member, pass on their typed members, and stay as they were.

**Review round 1 of the S5 merge (2026-12-03).** Three rules and one named loss follow from the review.
(1) A receipt read needs a credential on a served client. `get_write_request` and `list_write_requests` with no claim, or from a
caller marked as the local stdio member, are refused `permission_denied` / `credential_required` on the client, and again on the brain
server for a frame with no claim (remote-whole-ops.ts `credentialRefusal`, `remoteOperationContext`): a no-claim frame would otherwise
resolve to the server's own stdio writer and answer that writer's receipts. A member key's connection is exempt on the server because
its stored grant replaces the frame's claim. Named loss: a stdio caller with no credential on a served client can no longer read its
write receipts; it must use a credential. In process, and on an unserved client, the read is unchanged.
(2) `get_skill_policy` from a no-claim stdio caller is refused on a served client (`insufficient_scope`), because the verified local
writer the in-process branch needs does not exist on the server for that caller. A verified local stdio writer still passes in process.
(3) A whole read is re-authorized on every resend. A finished record of a whole read (any `REPLAYABLE_WHOLE_READS` entry: the receipt
reads, `list_skills`, `get_skill`, `get_skill_asset`, `get_skill_policy`, the job reads and `run_doctor`) is dropped when the same
request id arrives again, retry or not, and the read runs again under the credential's current state, so a revoked credential or a page
that stopped being readable to the caller is never answered from a stored outcome (served/requests.ts `begin`, `reauthorize`).
Named loss: a resent whole read costs a second run (most for `run_doctor`). A read still running answers its attached resends, and a
write or journaled operation keeps its stored outcome and runs once. A member key's whole read runs under its stored grant and never
the grant its frame claims (`served-remote-whole-read-retry`).

**Review round 2 of the S5 merge (2026-12-03).** Two rules, one named loss and one open item follow from the second review.
(1) A receipt read needs a well-formed credential principal, not only a grant. `get_write_request` and `list_write_requests` are
refused `permission_denied` / `credential_required` unless the grant's `principal` is an object of kind `legacy_token` or
`oauth_client` with a non-empty string id. It is checked on the client (`credentialRefusal`) and on the brain server after a member
key's stored grant has replaced the claim (`remoteOperationContext`, `credentialPrincipal`). Without it a grant with write scope and no
principal passed the claim check (remote-claim.ts returns early for an absent or null principal) and the lookup fell back to the
server's own stdio writer. Named loss: a grant with no, null or malformed principal can no longer read receipts. The audit of the same
shape found no other crossed read that falls back to a host-local identity: the skill reads need the verified-local-writer scope that
only the server's own credential verifier enters, and the job reads and `run_doctor` use no identity. A raw-frame test pins
`get_skill_policy` and `list_skills` with publisher scopes and no or null principal as refused.
(2) A whole read resent while its original is still running no longer attaches to it. Round 2 made it wait and run again; round 4
replaced that with a busy refusal (see Review round 4), so a credential revoked while the original ran is never answered from the
original's outcome. This covers the whole reads of `REPLAYABLE_WHOLE_READS` only; a running write or journaled operation still attaches
and runs once.
Open item for the lead: a whole write with no claim or a principal-less grant still resolves to the server's `local_stdio` writer
(`requestPrincipalForContext`). That is the owner relay's own identity and by earlier ruling, so it was left alone; it is outside the
receipt reads.

**Review round 3 of the S5 merge (2026-12-03).** Two rules follow from the third review.
(1) Whether a resend of a whole read runs again is decided by the operation, not by its parameter keys. Every call of a whole read of
`REPLAYABLE_WHOLE_READS` whose definition still writes nothing is re-authorized on resend, finished or running, even when it carries a
key its handler ignores (`rerunWholeRead`; served/requests.ts `begin`). The stricter key check stays only for a retry the server has no
record of (`replayableWholeCall`): such a retry runs again only with recognized keys, and otherwise ends `outcome_unknown`. A retry
whose finished record the server held runs again. This was the smaller change than rejecting unknown keys before admission, which would
have changed what every accepted call may carry.
(2) Superseded in round 4: round 3 kept a waiting resend as a pending call (served/session-wait.ts, a 30 s total bound). That code is
removed; see Review round 4.

**Review round 4 of the S5 merge (2026-12-03).** The fourth review found three more faults in the wait-and-readmit code (G9: readmission
dropped cancellation and a duplicate frame could take the id; G10: a resend could reserve an id a dispatched call already owned; G11: the
30 s bound was not armed while queued). The wait code is deleted (served/session-wait.ts and the `wait` admission kind), and two rules
replace it.
(1) A resend of a non-mutating whole read (`rerunWholeRead`) that finds its original still running is refused at once with `owner_busy`
(reason `queue_full`, the code the client already retries with backoff, as a fresh call within the caller's budget). The refusal never
attaches, never waits, never reserves an id and never receives the original's outcome. The client's retry finds the finished record, which
is dropped, and the read runs again under the caller's current authorization (served/requests.ts `begin`). A running write or journaled
operation still attaches and runs once. Named loss: a resend of a read that is still running is refused as busy and must retry. This
replaces the round 3 loss of 30 s. The `queue_full` reason is a guess: the existing reasons are `queue_full`, `inflight_bytes` and
`connections`, and its message ("already has N calls waiting") is imprecise for this case; no reason was added.
(2) A call frame whose id is already in the connection's call table, being prepared, or a transaction call is refused `duplicate_id`
before it reaches the request table (served/session-calls.ts `refusedReusedId` also checks `callOpen`), so a resend cannot take the id of
a dispatched call and the dispatched call replies once.
Tests (test/rust-served-whole-read-retry.serial.test.ts, 10 pass): the busy refusal with a deterministic barrier (the original is paused
by a test-local handler wrapper and the resend's own immediate answer is the barrier), the retried resend refused after release and
revocation, the extra-key running case, and the duplicate id against a held call. Removed with the code they tested: the cancel-while-
waiting, duplicate-while-waiting and deadline-while-waiting tests. No test of the 30 s bound ever existed. Against the round 3 source the
busy and extra-key running tests and the duplicate-id test fail (7 pass 3 fail). Mutations (rust-env): dropping the busy return fails
three tests (7 pass 3 fail); dropping the `callOpen` check fails the duplicate-id test (9 pass 1 fail).

**Review round 5 of the S5 merge (2026-12-03).** The fifth review found two faults in the preparation queue that ordinary calls share
(not only whole reads). Both are fixed inside served/session.ts and served/session-calls.ts.
(1) G12: a call frame is checked for a reused id when it arrives, not only when it is prepared. A frame whose id a dispatched call, a call
being prepared, a transaction call or a frame already waiting in the queue owns is refused `duplicate_id` at once and never queued. Before,
the owner of the id could reply while an earlier call held the queue, and the waiting frame then passed the preparation-time check and
produced a second result under the freed id. The preparation-time check stays.
(2) G13: each call frame gets its cancel state (an `AbortController` in `queued`) when it arrives, and it is the controller later used
for `preparing`. A cancel frame or the close of the connection aborts a frame that is still waiting, and preparation returns before it
touches the request table, so the frame never runs and never replies (a cancel of a frame being prepared already sent no reply). Before,
a cancel that arrived while a frame waited behind another call was lost and the frame ran afterwards.
Tests (test/rust-served-whole-read-retry.serial.test.ts, 13 pass, deterministic: the queue is held by a read that waits for a commit
position the test's injected position reader never reaches, and the test waits for the owner's first position read before it sends the
next frame): a dispatched call's id reused behind a held queue, a queued frame's id reused, and a cancelled queued frame that never runs
or replies. The first and third are red on the round 4 head (the first hangs, since the duplicate is not answered until the queue
clears, so it fails at the test peer's 8 s bound; the third fails on its assertions: the frame ran once and answered). Mutations (rust-env):
removing the arrival check fails 2 tests (11 pass 2 fail); removing the queued-frame ownership part fails 1 (12 pass 1 fail); removing
the cancel's abort of a queued frame fails 1 (11 pass 1 fail). Not caught: the abort of queued frames when the connection closes, the
`aborted || closed` check at the top of preparation, and the one before the request table, each on its own and the last two together.
They back each other up and the existing abort check before dispatch (which runs after request-table admission), so what they add is
that a cancelled frame does not take or drop a request record; no test pins that.

**Review round 6 of the S5 merge (2026-12-03).** The sixth review found one fault the round 5 diff introduced (G14, fixed) and three
that were already in the base (G15 to G17, left open on purpose).
G14 (High): the arrival check converted the raw `member` or `name` with `String(...)` in the socket data callback, so an authenticated
peer could send a JSON object whose conversions are not functions (for example `{"toString":1,"valueOf":1}`) and throw a `TypeError` out
of the reader. A call or fn frame is now checked by type first (`callFields` in served/session.ts: the name must be a string and the id a
number or numeric string that is an integer); a frame that fails is answered `frame_malformed` (reason `call_fields`, member label
`frame`, id 0 when the id itself is not usable) and the connection stays up. Test: one test sends an unconvertible `member`, `name` and
`id` and then a valid call (red before the fix with `TypeError: No default value` from the reader; 14 pass after). Mutations (rust-env):
converting the member again fails 1 test (13 pass 1 fail); converting the id again fails 1 (13 pass 1 fail).
Open items, pre-existing and not fixed here (sent to the owner of the follow-up work): G15 (a deferred reply, an attached request or a
stored write replay waiting for a replica, no longer owns its frame id or cancel state once preparation returns); G16 (a transaction
begin or commit that still owes its reply does not reserve its frame id); G17 (a call being prepared can send a refusal after its cancel
if the cancel arrives during the position read or the replica-busy check).
The same family is closed too (follow-up to G14): the `cancel` and `txn` frames and a `txn` field on a call frame no longer convert
before a type check (`wireId` and `wireTxnRef` in served/session-calls.ts). A cancel with an unusable id used to be a no-op; a txn
frame with an unusable id or transaction reference, and a call frame with an unusable `txn`, are refused as `frame_malformed`
(reasons `cancel_id`, `txn_fields`, `call_fields`). Test: one test sends the cancel, the three txn control frames, and begin, commit
and call frames with an unconvertible `txn` (red before the fix with `TypeError: No default value`).

**Review round 7 of the S5 merge (2026-12-03).** The seventh review found G14 fixed and one fault the round 6 follow-up introduced
(G18), one more (G19) and one older (G20).
- G18 (Medium): the follow-up answered a frame with an unusable id as `result(id 0, frame_malformed)`, and the server accepts 0 as a
  request id, so that reply could settle a live call under id 0. Now `refuseMalformed` (served/session-calls.ts) answers a cancel,
  call, fn or txn frame whose own id is not an integer with `result` with `id: null`. The client reads only a numeric id off a
  result (client.ts `onFrame`), so it matches no pending call and the connection stays up. A frame whose id is usable but whose
  other field is malformed is answered under its own id, or `duplicate_id` when a live call owns that id, as any frame is. The wire
  has no other frame that is not tied to a call; the other choice, the `refused` frame and a close, would drop every call of the
  connection for one bad frame.
- G19 (Low): on a probe-token connection a txn frame got `probe_only` before its fields were checked, and a fractional id was
  echoed. `onTxnFrame` now takes the probe refusal and sends it after the id, transaction reference and reused-id checks.
- G20 (Medium, older): the follower client ran `String(header.replica)` on a `repl_detached` in its socket callback
  (served/follower-serve.ts). A reply whose `replica` is not a string now stops the link with `frame_malformed` (reason
  `repl_detached_replica`) through `onStop`, and the link closes (it reconnects as after any other drop).
- Tests: retry serial file (17 pass): the two round 6 tests now expect `null` ids, a new test holds a call under id 0 and sends
  an unusable-id cancel, call, fn and txn frames (the pending call is not settled and a later call answers), and a probe-token
  test; a new `test/rust-served-follower-detach-frame.test.ts` (1 pass) runs the follower against a stand-in primary. All four new or
  changed tests were red first. Mutations (rust-env): the null id replaced by 0 fails 4 tests; the probe refusal sent before
  validation fails 1; `String()` on the replica again fails 1; the cancel converted with `Number()` again fails 2.

**The one whole read.** `run_doctor` is an admin-scope read. Its checks read hundreds of engine members, most of them off
`OWNER_IPC_REMOTE_READS`, so a client that ran it itself reported many checks as "could not run". It crosses whole: the
brain server runs the doctor handler as the owner (`ctx.remote` true), under the caller's grant as a narrowing claim, and
checks the admin scope again; a grant without admin is refused `permission_denied` (reason `scope_missing`, detail
`ran=false`) and the handler does not run. The served report equals the in-process remote report, and host checks report
the server's host. A brain server older than the client refuses a remote `run_doctor`; upgrade the server first.
Replay: when the server has no record of a retried request id, `run_doctor` alone runs again
(`replayableWholeRead`), and only while its definition is still `mutating: false` and `idempotent: true` and the call
carries only `tier` or `only`; anything else fails closed with `outcome_unknown`. A replayed doctor has no write of its
own; like every doctor run it refreshes the fence census cache (fence_integrity's scan record), as a second call does.
That refresh (`writeFenceScanRecord`, `clearFenceCandidateParts`) is the same effect as any second doctor call, on every
engine, so a replay means no second write of its own, not zero commits.
A replayed run_doctor moves the fence census times (watermark, fresh_at, checked_at) forward, as any second doctor run
does; the census content is the same.
`test/rust-served-remote-doctor.serial.test.ts` proves the one frame, the equal report, the scope refusal and the replay.
On the Rust arm a doctor run catches no raw-SQL refusal. The four check files once pinned in
`test/rust-stop-pins/l3-served-doctor.tsv` (timeline-dedup-repair, report-remote, schema-pack-checks, calibration) now
use typed members or a catalog skip from the main trunk, so the file keeps only its header.

**A remote think runs on the client.** `think` is not on `REMOTE_WHOLE_OPERATIONS`. 20 engine reads that no other remote
read reaches are reached from think only through its save and take paths (`persistSynthesis`, `persistTakeFromSynthesis`),
and a remote think forces save and take off (src/core/ops/takes.ts). Write operations reach them too, and `run_doctor`
reaches two (`listHostConsumerRows`, `readPageFileOrigin`); a remote write crosses whole or is refused, and `run_doctor`
crosses whole. Their rows in `test/fixtures/served-member-lists/local-only.tsv` carry the reason "think save and take paths
and write path only" (with `run_doctor` first for the two). `test/engine-parity/served-remote-think.test.ts` proves the think
half on every arm: a keyless think, for the owner's pipe and for a non-owner member's read-only grant, with 0 refusals on
both served routes; and a think asked to save and take that calls no write member, warns of no save or take, keeps the page
and take counts, and says `remote_persisted_blocked: true` (turning off either gate alone fails it). With retrieval
feedback on, a remote search, query, recall and think answer on both served routes as in process: they read the feedback
weights of the pages they may read and store their retrieval event for the claimed client
(`test/engine-parity/served-remote-feedback-record.test.ts`, and think's case 4 asserts the stored event).

**Reads that stay on the default ruling, by owning slice.** S5 (jobs, write requests, skills, membership): `countWaitingJobs`
(MCP initialize's readiness tail reads it; a refusal there reads as `probe_failed`), `filterUnarchivedSourceIds` (the bearer
check, grants/read-shared.ts, reads it outside `withRemoteCaller`) and `listAudienceAccessMembers` (a remote owner read with
lineage reads it through access/caller.ts). Each needs proof of whether its path crosses as a remote-marked frame, then a
served row with an A1 row or a deny with its reason. S6 (pages, entities, status, code, storage, other): `countRepoBoundSources`,
`listConnectorSources`, `listOriginTwinCounts`, `listOrphanConnectorCheckpoints`, `readDoctorSources`,
`readOriginIndexState`, `readServerEncoding`, `sumEmbedBackfillChars`.

**Remote member reads and their guards.** A remote caller's typed read crosses only when it is on
`OWNER_IPC_REMOTE_READS`. Every member a remote retrieval operation reaches is classified in one of four ways:

- Served with a server guard. The closed guard tables are in served/remote-member-policy.ts, and the server applies them
  on an ordinary frame and inside a transaction the caller holds. On the owner socket (protocol v2) a frame marked
  remote runs as a remote caller too, so the same guards apply there.
  - `PAGE_ID_GUARDS`: the reads keyed by page ids the client chose (`readPageFeedbackWeights`, `readBriefPageVersions`,
    `readPageDateFieldsByIds`, `readSegmentedPageHead`, `readSegmentedVersionBodyBytes`, `readBodyManifestMeta`,
    `readBodyManifestRows`, `readGuestMarks`, `readOldestVersionAttribution`) and the stamp. One id the caller may not
    read refuses the whole call `permission_denied` (reason `read_out_of_scope`, or `stamp_out_of_scope` for the stamp),
    and the detail names no page. A snapshot keeps its own privacy: `readBriefPageVersions` answers only the newest
    snapshots before the first one the caller's own versions read (`getVersions` with `excludePrivate`) does not list, so
    a private draft of a page made public later does not cross.
  - `ARG_SCOPES` (served/remote-arg-scope.ts): the members whose page policy, sources or row locks come from arguments
    the client chose run with the server's page policy and the claim's source grant (slices g0, g1, g2, g3 and g4, below).
  - Output guards: `nextLivePageAfter` steps past pages the caller may not read (at most 1,000 steps and the read
    deadline, then `scan_gap_hidden`, served/remote-scan-guard.ts). `readAccessMembers` is an `ARG_SCOPES` member since
    slice g4: it still refuses the list and email forms (`member_directory_out_of_scope`) and answers by member id only.
- Served at in-process parity with its arguments trusted. The client chooses scope arguments the server does not check
  (for example `excludePrivate`, `sourceIds`, page or fact ids). Each such member is a row of
  `test/fixtures/served-member-lists/a1-arg-guards.tsv` with its hazard in one line.
- Denied: an entry of `OWNER_IPC_REMOTE_DENY` with a one-line reason (a member that reads across all callers with no
  scope argument, for example `listSourceRecords`, `readSharedSourceRows`, `getJob`, `readOauthClient`). One deny is
  caught on the way of an answer: `readOwnerOnlySourcesPresent`. The caller counts the refusal as an owner-only source,
  so it fails closed. On a served route a remote caller on a relaxed brain then takes the caller-scoped reads (no
  pinned-question list, caller-scoped name variants). `findFuzzyEntityCandidates` is never sent for a remote caller:
  entity resolution sees the refusal first and skips its fuzzy step, as on a brain with no fuzzy index.
  Caught denies, whose answers stay the same, are pinned in `test/rust-stop-pins/l3-served-denies.tsv`; the harness checks
  a remote-deny pin on served routes only, and a case lists in `servedSkips` the members its pinned refusal skips there.
  A remote `open_loops` reads its Google source freshness through `listAllSources`, which is served. Its withheld senders
  and held coverage still read `listSourceRecords`, `readSourceIncarnation` and the managed connector cursor, which stay
  local-only: with a Google source in the caller's scope, a remote `open_loops` list (no loop id) on a served brain is
  refused (a named limit).
- Not reached: a `local-only.tsv` row whose reason starts `not reached:` and names the condition that keeps remote callers
  off it.

**The A1 lock.** S4 makes no per-user security claim; per-user access must not lift while a1-arg-guards.tsv has rows.
`test/rust-served-a1-lock.test.ts` enforces it: while the file has rows, the served admission (served/auth.ts) must refuse
every non-owner principal `token_not_owner` and admit the owner token only as the owner's floor, and the session's
owner-only text and the store's owner gate must stay. A row leaves the file only with a server guard for its member.
The lock test has its own list of open paths that are not served typed reads and hold the lock too: the bearer check's
archived-source read (`filterUnarchivedSourceIds`, grants/read-shared.ts), which is not marked as a remote call yet. A row
leaves that list only in the commit that closes its path (the lock-token row left with the `publicJob` redaction). S5 makes no per-user security claim; per-user access must not lift while a1-arg-guards.tsv has rows.

Slice g0 (coordinator ruling EMBER-L3-a1-guards) took 26 of the 27 group-A rows out with a server guard for each
(served/remote-arg-scope.ts, `test/rust-served-arg-scope.serial.test.ts` on both served routes). For a remote caller the
server sets each member's page privacy flag to true (the caller's own page policy), a fact read's visibility to what an
in-process remote caller sends, an inbound-link read's origin rule to same-source (as a remote entity card sends in
process), and a brief read's page policy `none` to `caller`. An inbound-link read of a target the caller may not read
answers nothing. It narrows the sources to the claim's
grant, leaves out a source, ref or target outside the grant, and drops a page id or relationship-note subject the caller
may not read. A call that names no granted source, or no ref or id that is left, answers the member's empty answer (not
an error) and reads nothing: that answer is the value the store gives for a scope that reads no page, so a member never
runs with an empty source list, which some members read as every source. The core-page read (`listCorePageRows`)
also adds the `default` source when the claim names no source allowlist (a caller bound to one source), as
`sessionCoreSources` does in process; private core pages stay out. A core page that a withdrawal (forget) covers
crosses with no stored text, as its stored body is the text before the withdrawal and only the caller's snapshot read
applies it (core-memory.ts `listCorePages`; `test/rust-served-arg-scope.serial.test.ts`). That snapshot read
(`readPageSnapshot`) keeps its row in `a1-arg-guards.tsv`. A core-page read with no claim, or with an empty
source list, reads nothing. Residual, fail-closed: a claim whose allowlist comes from federation or a connection binding
looks like a token grant, so a list without `default` leaves the default core block out, where in process it is in. The one exception is the link-target list of a
record read (`referrerSources`): both stores read an empty list as no source, so its readable pages still answer their
status. The page check and the member's own read are two reads: a page whose readers change between them is answered as
the check saw it. `listRelationshipNoteRows` has no row: the server keeps only granted and readable subjects, sets
the page policy and gives the read the caller's target sources and origin sources (the client's own lists narrowed to the grant, or the grant), so a
granted subject's relationship to a page in another source is not named, and a second assertion of the same relationship from a page outside the grant (or from one the caller may not read) adds no row: the row count never depends on a page the caller cannot read (review pass 12). A remote caller's read of these rows (chosen by the remote-caller flag alone, whatever `excludePrivate` the call carries, so a relaxed-privacy brain, which forwards false, is the same read; the Rust member sends `remote`) returns no date at all and does not read the stored relationship projection: a link is admitted by its target and its origin page alone, both live, readable under the caller's page policy (none on a relaxed brain; never the no-caller policy and never the stored `origin_public`) and inside the granted sources, and every temporal column of the row (ranges, first and last end, disputed, undated past, recorded and retired time) is empty, in both stores. So no row exists because of stored state, and no date moves with a page the caller may not read (review passes 13 and 14). Named loss: a remote caller gets no ended-relationship or stale-summary warning in a relationship note, and a link of any type is admitted, because the stored state is what names a state relationship. An in-process read, including an in-process world-scope read (the ambient context and a compiled view), is unchanged. Residual, named: the other readers of the stored `world` projection (the liveness filter of link reads and graph walks, the entity card's inbound edges, and the `since` of an amendment) still take their dates from it, so until the next relationship refresh they can count a page that became hidden after it was counted. The A1 guard slices name two losses, both fail-closed: on a brain whose operator relaxed privacy for remote
reads, these members answer less than `get_page` does (they keep the caller's own page policy); and a read limited by its rows and filtered by its output can return fewer rows than its limit (no group-A member is one; group D's six limited reads take the policy inside the read, so none is). `readPageHiddenFromCaller` keeps the policy part the client chose (`read` or `access`) and
answers hidden for a source outside the grant; within the grant it still tells its caller whether a page it may not read
exists, as it does in process.

Slice g1 took the 9 group-B rows out the same way (`test/rust-served-arg-scope-b.serial.test.ts` on both served
routes). A source list left out (or null) reads the grant, not every source. `listOpenLoops`, `readVolunteerUsage` and
the reflex reads narrow their sources; a reflex read's page policy is `caller` unless the client sent `floor`.
`readNotifierStatusRows` hides the owner's pid and trace path and shows the fixed host id `remote-host` (as
`readNotifierBlock` shows a remote caller), so a remote freshness check still sees a live owner.
`readScopeSourceConfigs` answers only a source's scope mark (`{ qm_scope: true }` or `{}`) and refuses its locked forms
`permission_denied` (`scope_source_lock_refused`): a remote caller takes no row lock on the brain. `listPinnedQuestions`
is refused (`question_owner_only`) while the brain hides private pages from remote callers, unless the caller's
credential is bound to the brain owner, as in process (questions/service.ts `requireOwnerCapable`). A caller it admits
lists only the pins of granted sources, whatever sources the filter names; the owner read's question-page filter runs
in the caller's process (`test/rust-served-pinned-sources.serial.test.ts`, both routes).
`readBeliefCoverageEvents` answers a granted source's coverage marks, as in process (a remote delta places its window
with them), and nothing for a source outside the grant. `readFactCacheWatermark` answers the empty watermark for a
source outside the grant. Residuals: the server cannot see a slug fence or a delegation, which also refuse pinned
questions in process; a granted source's watermark digest still covers the access rules of every source; the volunteer
counts include pages the caller may not read in a granted source (no slug crosses); a granted source's coverage
completion lists the slugs its run could not key or baseline (`unkeyable_slugs`, `unbaselined_slugs`), as in process;
and a scope source outside the read grant reads as unmarked, so a remote `memory_write` to it is refused
`source_not_attested`.

Slice g1 also fixed these (coordinator rulings EMBER-L3:0912-PST and EMBER-L3-g1-cap:1313-PST):
- The claim bound. A member claim names at most 4096 sources (`MAX_CLAIM_SOURCES`, member-claim.ts). A source id is at
  most 32 characters (`SOURCE_ID_RE`), so the widest claim is about 143 KB of JSON, far under the 128 MiB frame cap. The
  claim rides on each call frame, not on the hello. Measured on one machine with the env route: a claim of 4096 ids
  of 32 characters is 143,426 bytes (4096 `wide-N` ids: 48,101 bytes), the hello takes about 1.3 ms whatever the claim
  size, and a `listOpenLoops` call takes a median of 3.1 ms under 4096 sources against 0.5 ms under 2. A claim over
  the bound, or not the claim shape, is refused `owner_ipc_protocol` (reason `claim_invalid`) and never read as no
  claim. `test/rust-served-claim-sources.serial.test.ts` pins 4096 and 4097 on both served routes.
- Guest notes. `readGuestMarks` admits a soft-deleted page the caller may read (the guest-promote path reads the marks
  of a page it is about to restore). `readGuestRefPages` is served for a remote caller with the caller's page policy
  forced and the claim's grant applied to its ids and refs (`ARG_SCOPES`), so another member's private page and a page
  labelled for another reader do not cross (`test/rust-served-guest-refs.serial.test.ts`, both routes). A page awaiting
  re-derivation (a purge hid it, or marked it) does not cross either, and its guest marks are refused, as get_page
  answers it as missing even with include_deleted. The server reads the marks one page at a time after the read, then
  reads the pages again, so a page deleted while the read runs does not cross. A guest marks
  read the brain refuses to the caller (`permission_denied`) now fails `loadGuestMarks` instead of answering no marks,
  so guest words never read unmarked (`test/guest-marks-refused-read.test.ts`).
- `readGuestMarks` stays unscoped in process: the engine member reads the marks of the ids it is given. Its callers
  (eligibility/stamp.ts, eligibility/activation.ts) pass only ids of rows they already read under the caller's policy,
  and on a served route a page id the caller may not read refuses the whole call, which now fails loudly.
- Fuzzy entity resolution. `findFuzzyEntityCandidates` stays denied for remote callers; a remote entity resolution
  checks the refusal before it reaches the fuzzy step (`refusesMember`, entities/resolve.ts), so a fact read never
  names a private page's title through a fuzzy match (`test/entity-resolve-fuzzy-refused.test.ts`).
- Open loop evidence. A served `listOpenLoops` for a remote caller answers each loop with empty evidence, no mail
  thread id and a blank dedup key (a mail loop's key carries the thread id), as the remote `open_loops` op shows none
  of them (ops/loops.ts keeps the quote and the deep link for a trusted local caller), so a loop's verbatim quote,
  message id and thread id do not cross (`test/rust-served-arg-scope-b.serial.test.ts`, both routes).
- Typed reads of the remote write path (coordinator rulings EMBER-L3-a1-hazards:1722-PST and
  EMBER-L3-g1-split:1727-PST). For a remote caller, `ARG_SCOPES` now guards nine reads that named a source or a
  principal the client chose. `getWorktreeBinding`, `readAdmissionSource` and `readSourceMembership` answer null for a
  source outside the claim's grant. `listSharedSkillPackRoots` keeps only the packs of granted sources.
  `readOwnerOnlySourceConfig` refuses a source outside the grant (`source_not_granted`; access/owner-only.ts
  `sourceIsOwnerOnly` reads the refusal as owner-only, so it fails closed) and answers only the owner-only mark for a
  granted source. `readAccessTokenWriteGrant`, `readOAuthClientWriteGrant`, `readWriterSlugFence` and
  `readWriteRequestsByRequestIds` refuse any principal but the caller's own remote credential (`principal_not_caller`).
  One exception holds on the owner socket only: a stdio MCP process, whose claim names no credential (client id
  `local`), reads its own write receipts as a `local_stdio` principal whose id is a live stdio registration of the
  brain, checked before and after the read so a registration revoked during the read gets no answer. `put_pages`
  batch reads and receipt polls keep working there
  (`test/rust-owner-socket-write-receipts.serial.test.ts`). The served wire refuses every local principal, and the
  other three reads refuse one on both routes. A call with no claim reads nothing (`test/rust-served-a1-hazards.serial.test.ts`, both routes). `readSourcesNotReadable`
  was already pinned to the grant (`test/rust-served-arg-scope.serial.test.ts`). Each of the ten keeps its
  a1-arg-guards.tsv row by ruling.
- `readJournalLimitRows` needs no row: it takes no argument, and its one brain-wide number (the largest segmented page)
  is always null on the Rust store, which keeps no segmented pages.
- Six typed reads of the identity and write paths have server guards (served/remote-arg-scope.ts, both routes;
  `test/rust-served-a1-pending.serial.test.ts`). `listExactIdentityCandidates` reads only granted sources under the
  caller's page policy, and `listNameVariantCardCandidates` answers nothing outside the grant and reads under that
  policy. `listReferrerTargetSources` answers only granted sources whose target page the caller may read. It refuses a
  slug of more than 4096 bytes (`slug_too_long`), checks each granted source once, and reads the pages at most 1024
  refs and 1 MiB of slugs at a time, stopping when the call is cancelled.
  `listVersionReasonWriters` answers no writer, because no member maps a version id to its page: the caller then quotes
  every remote `replaced_because`, which is stricter than in process. `readPrivateOnlySlugs` names every slug it was given
  when no granted source is left (nothing is readable), and otherwise adds each slug that has no page the caller may read in a granted source (a private page in the
  trash answers as a missing slug), so get_page suggests no such slug. Before any read it refuses a list of more than 64 slugs (`too_many_slugs`; in process the
  list is get_page's few fuzzy candidates) and a slug of more than 4096 bytes (`slug_too_long`). It checks the (source,
  slug) pairs at most 1024 pairs and 1 MiB of slugs at a time, so a wide grant never makes the owner build every pair
  at once or copy one long slug across a whole batch. A source named twice is read once (each narrowed source list
  names a source once), a probe whose pairs pass 64 MiB of slugs in all is refused (`probe_too_large`), and a cancelled
  call stops before its next batch. A call in a transaction the client holds runs under its own request signal
  (served/session-calls.ts), which a cancel frame, the call's deadline and the connection's close abort, as on an
  ordinary call frame. The signal is registered before the server resolves the call's store, so a cancel that arrives
  meanwhile ends the call before it runs, and its deadline timer keeps a delay past 2^31 - 1 ms (owner-ipc/timer.ts).
  A deadline that passed while the store resolved is caught on the clock before the call starts. A frame that reuses
  the id of a running held-transaction call (a call in a held transaction or on an ordinary frame, a replay of a stored
  request, or a transaction frame) is refused (`duplicate_id`) before any answer by that id, so the running call keeps
  its cancel, its abort and its own answer. A call frame holds its id from arrival until its preparation ends, so a
  transaction frame sent after it in the same write is refused too; a transaction frame runs at arrival and never waits
  behind a call's position wait, so a commit or a rollback releases the writer when the client asks. A call in a held
  transaction or a transaction frame that reuses the id of a running ordinary call is refused too.
  `readWriteVisibilityProbe` refuses a source outside the grant (`source_not_granted`) and answers its two brain-wide
  bits (`any_labelled`, `owner_only_any`) as true, so the write path runs its full page check. Residuals: the identity
  candidates still tell a write whether a hidden page holds the identity, as a write refusal does in process; and the
  forced bits make the write path run extra page lookups over the wire. No pending row is left; the lock machinery in
  `test/rust-served-a1-lock.test.ts` still refuses one if it comes back.
- Slice g2 (coordinator rulings EMBER-L3-noclaim and EMBER-L3-served-findings) sets four rules for every member of
  `ARG_SCOPES` (`test/rust-served-a1-g2-rules.serial.test.ts`, both routes):
  - The closed answer. A call with no member claim, or whose argument ∩ grant is empty, reads nothing and gets the
    answer of a scope with no readable source, which never says a page exists or is readable. `readSourcesNotReadable`
    answers true ("nothing readable") with no read, `getPage` no page, `readPageHiddenFromCaller` hidden, and the other
    members no rows, a zero count or every probe false. The principal reads, the write visibility probe and the
    owner-only source config refuse instead.
  - Argument ∩ grant. The grant narrows the sources the caller named and never replaces them. An empty source list
    stays empty (the closed answer), and only a list left out (or null) is the grant. `readSourcesNotReadable` judges
    the caller's readable sources ∩ grant. The store reads an empty open-loop source list as every source; the
    `open_loops` op never sends one, and a served caller that does reads no loop.
  - Page ids in the grant. `PAGE_ID_GUARDS` also refuse a page outside the claim's source grant
    (served/remote-arg-scope.ts `pageIdRefsInGrant`), even when the page policy lets the caller read it. A claim with
    no allowlist also reads the default core pages (`always_load`, the pages its core block lists, as core-memory.ts
    sessionCoreSources does in process), and no other page of the default source. The check reads only the named pages
    (`filterPageIdsByFrontmatter`), never the core list, so its cost follows the call and a readable core page after
    many private ones still reads; the caller's page check then applies. A frontmatter `always_load: [true]` list
    counts too, which the core list does not. A call with no claim reads no page id.
  - The brain's remote read policy. A member's page privacy flag is true when the client sent true, else
    `resolveExcludePrivatePages(engine, true)` for the caller, resolved once per call. A call is never looser than the
    brain's policy or the client's own flag. On a brain whose operator relaxed privacy for remote reads (and that holds
    no member-access restriction), a private page reads as in process, not less.
  - The claim on a brain with federated sources. A caller with no source grant claims its source plus the federated
    set its unqualified reads span; an explicit empty grant claims no sources, even when the transport
    threads the federated set. Each claim admits exactly the sources the caller's operations read in process
    (`federatedSearchScope`), and the served `get_page` and `list_pages` answers equal the in-process ones
    (`test/rust-served-federated-claims.serial.test.ts`, both routes). No code change was needed.
  - Residual: the guest ref pages' re-derive marks and the second page read run after the member's read, as a check,
    not in one store snapshot with it.
- Slice g3 (group D, sixteen rows of a1-arg-guards.tsv; `test/rust-served-a1-g3-rules.serial.test.ts`, both routes and
  both call paths) guards the reads that answer by a slug, a prefix, a title or a page list the client named. A remote
  caller reads only pages it may read, in the sources of its claim's grant; a source outside the grant, or no claim,
  gets the closed answer (no rows, null, or no entity). By kind:
  - Check the slugs first, for the two limited reads (`findExactBasenameCandidates`, `readLiveSlugs`; the store stops at
    two slugs): the slugs the caller may read go to the read, so a private page never takes one of the two places. They
    take at most 64 slugs of at most 4096 bytes (`too_many_slugs`, `slug_too_long`), and the pages are checked in the
    bounded batches of `readableRefKeys` (a cancelled call stops before the next batch).
  - Take the caller's page policy inside the read, for six members: `readPrefixCandidates`, `readPrefixTitleMatches`
    (limit 3), `readSeedTitleSlugs` (limit 2), `readEntityAnchoredPages` (limit 10), `readPageTitle` and
    `readPageReferenceDate`. Each has a new trailing page-policy argument that the engine SQL and the Rust store both
    apply, before the ranking and the limit and in the one snapshot that reads the page, so a hidden page takes no
    place and no check can pass before a read of a changed page. The server runs them under `caller` and sets that
    argument itself. `readPrefixCandidates` also takes a `countSources` list (the grant): a ranking link adds to
    `connection_count` only when its other page, and the page that authored it (its origin) when it has one, are live, in a
    granted source and readable, so a link to or from a hidden page, a link a hidden page authored, or a page outside
    the grant moves neither a count nor the order. For `readEntityAnchoredPages` an
    entity the caller may not read answers `{ entity: null, pages: [] }`, exactly like a missing one (a design
    choice: no entity, no pages), and a link anchors a page only when the page that authored it (its origin) is
    absent, or is live, readable and in the granted sources (a new trailing `grantedSources` argument that the
    server sets from the claim), so a link a hidden page authored does not bring its page into the answer. The local default (`none`) keeps its statements.
  - Filter the rows after the read, for `listLivePageTitles`, `listPageAliasNames`, `readEntityIdentityIdsForPages`,
    `readPageAliasRows` and `readTextMentionPages`: a row whose page the caller may not read is dropped. None has a
    limit, so a dropped row never displaces a readable one. `readPageAliasRows` and `readTextMentionPages` take a source list and a slug
    list and the store reads once for every (source, slug) pair, so the distinct sources of the grant times the distinct slugs
    may not pass 16384: a longer pair list is refused (`probe_too_large`) before any read. The rows `readTextMentionPages` answers are bounded too (review pass 11): each row keeps only the frontmatter keys its callers read (`account` and `quarantine`), in both stores, and a read whose rows (slug, source id, title, type and projected frontmatter) pass 16 MiB in all answers no row and fails with `probe_too_large`; before, each row kept a page's whole frontmatter, so one in-bound call could hold gigabytes. The caller's page policy is applied inside the store read, ahead of that byte total (review pass 12): a page the caller may not read adds no byte, so the total, the refusal and the answer are the same for a guessed slug that holds such a page and for one that holds none. The server sets `excludePrivate` on this read itself, whatever the client sent, and keeps the readable-row filter as a second layer. On a brain whose operator relaxed privacy for remote reads this read keeps the stricter policy, a fail-closed loss. The TypeScript store counts the text form of each value in SQL, so its count and the Rust store's differ by a few bytes. The store also copies a slug for every
    pair, so every client slug of these two reads, of `listLivePageTitles`, `listPageAliasNames` and `readEntityIdentityIdsForPages`
    (the identity read lists every source with every slug too, so it takes the same pair bound) is at most 4096 bytes
    (`slug_too_long`), and the number of sources the store reads times the bytes of the distinct slugs is at most 16 MiB
    (`probe_too_large`). A refused list makes no native read.
  - Every list a remote call sends to a member of the argument scope (slugs, refs, patterns, page types, keys, hashes, ids) is bounded
    before any scope reads for the call: at most 16384 distinct entries in a list (a repeated entry counts once; an object entry counts
    each time), no string in a list over 4096 bytes (`slug_too_long`), and the strings of all the lists together at most 16 MiB, each
    entry of an object list counting one byte too (`probe_too_large`). A prefix read (`readPrefixCandidates`, `readPrefixDirs`,
    `readPrefixTitleMatches`) takes at most 64 patterns and `readSeedTitleSlugs` at most 64 types (`too_many_patterns`,
    `too_many_types`), because the read compares every pattern with every page and the resolver names two patterns for each
    directory; a lone `pattern` of `readPrefixCandidates` is at most 4096 bytes (`pattern_too_long`). A text outside a list (a phrase,
    a title) is at most 64 KiB (`argument_too_long`) and all such texts of a call at most 16 MiB. A decoded binary value is one value:
    its bytes count in the 16 MiB and none of it is walked; a call holds at most 262144 values in all (array entries, object keys,
    map and set members; `probe_too_large`). The walk runs on every call, with a grant or without one. A list argument must be a list
    of strings: a text, a binary value, a map or an object where a list is expected, or an entry that is not a string, is refused
    (`invalid_argument`) before any read, and only the checked copy (the distinct slugs, the two fields of a page row, the named
    fields of a name-variant or belief-history query) goes on to the store. The name-variant reads take at most 64 types, slug
    patterns and probes (`too_many_types`, `too_many_patterns`). A query argument (the prefix candidate query, the name-variant
    query, the belief history query) must be a plain record, as a decoded frame holds it: a binary view, a list, a map or an
    instance of another class is refused (`invalid_argument`) before it is copied, because a spread of a view over bytes makes one
    property for each byte. The source list of the alias and text-mention reads follows the same rule: omitted or null it is the
    whole grant, and a text, a binary value, a map, an object, a number or an entry that is not a text is refused
    (`invalid_argument`) and never widens to the grant.
  - `readEntityIdentityIdsForPages` sends no stored group id. The id of an automatic group is `dedupe-auto/` plus 16 hex digits of an
    unsalted SHA-256 over every member's source and slug, and `person-` ids hold the same kind of hash, so a caller that saw one next
    to a readable member could hash candidate pairs offline and confirm a member it may not read (a page of a source outside the
    grant, or a private page). The only consumers of the id (`identityIdsForPages`: federated recall's namesake check and the dedupe
    command) compare ids within one answer, so each remote row carries an id of the answer's own (`g1`, `g2`, ... in order of first
    appearance; the same token for readable members of one group). An automatic group keeps its `dedupe-auto/` prefix, which the dedupe
    command reads, and which names no member. A local caller sees the stored ids.
  - Run the member under the caller's page policy, for `readPrefixDirs` (a `privacy` argument that the engine SQL
    applies; the server now runs it under `caller` whatever the client sent, `floor` included) and
    `listNameVariantCandidates` (answered by `listVisibleNameVariantCandidates` under the page policy of the call).
  - `readBeliefHistoryRows` (store-side visibility): the store judges each event in the read itself, before the limit and
    the cursor apply (`remote` and `takesHolders` on the query, in engine-sql/trust-tier-reads.ts and the Rust store's
    `read_belief_history_rows`), by the rule the caller's own reader applies (`remoteVisibleBeliefRows` in
    belief/history.ts): remote belief history returns page and link events only. Every fact, take, ontology, hold, claim and
    coverage event is hidden, and a page or link event is returned only when its own recorded visibility is world, its page is
    readable and granted now, any slug it carries in a value or cause field is the current slug of the lifetime it names, and
    every page a link key names (each endpoint and the origin) is open with a visible page in a source of the caller's grant (the
    server sends it as `grantedSources`; a page named by slug, with no lifetime, must lie in the incarnation of a granted source,
    and a page that exists there must pass the floor too). `takesHolders` is accepted and has no effect. An event of a page of an
    ungranted source is hidden, so that page's lifetime id, source and slug never cross. The pages an event names are
    read by the grammar its writers use (see "The pages a belief event names" below), never by scanning its text: a slug ref
    parses to exactly one slug, whatever the slug holds (a quote, a backslash, a colon) and however long it is, and an event
    that does not parse is hidden. A private page named `notes/a"b` hides the event even when no page `notes/a` exists. A hidden
    event takes no place under the limit, moves no cursor and leaves no marker, so a subject key, key list, time
    window or cursor that holds only hidden events answers `[]`, exactly as one that matches nothing does, however many
    hidden events lead the history (`test/engine-parity/belief-history-remote-read.test.ts` on all eight arms, and the
    600-event case of the g3 rules test). The server forces both arguments on a client's call and keeps the same rule
    over the rows it gets back as defence in depth. A page event is sent without the `counts` of its value (totals over every subject of the page, private ones
    included; `remoteVisibleBeliefRows` drops them for the server and for the in-process remote reader alike). Nothing in a sent row commits to what it lacks: a page event's value hash is the hash of the value as sent (the original hashed the totals, so a caller could test guesses at them), a page event's prior hash (the previous page event's original value hash) is not sent, and no row sends its page state hash (a hash over every subject of the page, private ones included; the empty string). A slug of a page the caller may not read, or outside the grant,
    answers `[]` as a missing page does, and so does a soft-deleted page. What stays disclosed: the gaps between the ids
    of the readable rows, and the time the read takes. A link key that is no JSON list names no lifetime to check and hides its
    event. The first version of this member scanned raw rows on the server and ended a long run of hidden ones with a
    continuation marker; the marker told a hidden-only subject or window from an absent one, so the row stayed in
    a1-arg-guards.tsv until the store applied visibility before pagination.
  - Two losses fail closed (never wider than in process). First, on a brain whose operator relaxed privacy for remote
    reads, the six natively filtered members and `readPrefixDirs` keep the caller's own page policy, which the relaxed
    brain does not lift, so they answer less than `get_page` does (a private page's title answers null there); the
    take rows of a caller whose takes allow-list is wider than `world` are also fewer. Second, under a page policy a
    link to a soft-deleted page no longer counts toward `connection_count`. The earlier loss, a limited read that
    answers fewer rows than its limit when private pages took places, no longer exists for the six natively filtered
    members.
  - Accepted snapshot residual: a member that checks first and reads after is answered as the check saw it when a
    page's readers change between the two. These stay under it: `findExactBasenameCandidates` and `readLiveSlugs` (the
    slug check), the unlimited reads filtered after the read (`listLivePageTitles`, `listPageAliasNames`,
    `readPageAliasRows`, `readTextMentionPages`, `readEntityIdentityIdsForPages`) and the belief history slug check.
    The six natively filtered members are not under it.
- Slice g4, part 1 (group F, three rows of a1-arg-guards.tsv; `test/rust-served-a1-g4-rules.serial.test.ts`, both routes
  and both call paths) guards the three reads that name a member, a credential or a write request
  (served/remote-identity-scope.ts, joined to `ARG_SCOPES`). The caller's identity is never taken from the call: the
  claim's verified principal kind and id identify the credential the server checked, and its bound member and groups are read from the member
  tables as the caller's access record is built in process (`memberIdentityFor`). A `local` claim, a credential bound to
  no member, a disabled one and a call with no claim read as nobody. The scopes are:
  - `readFolderAccess(readers)`: the readers are the ones the client named that the caller's bound identity holds. Only
    the rules and coverage rows of granted sources are sent, each rule showing only the readers the caller holds, so no
    member id or group of another reader crosses. A call with no grant gets the unreadable-rulebook row alone, which the
    caller's record reads as nothing satisfied and everything covered (the caller already reads any error as that).
  - `readAccessMembers(by)`: one member by id, and the list and email forms refused for every caller, a call with no
    claim included. The caller's own row is sent whole. Another member's row is sent, with no email, only when a live
    page that the caller may read, in a granted source, names that member as a reader (household placement); else no
    row.
  - `readWriteAttributionNames(ids)`: each of the four id lists is a list of at most 1024 strings (`invalid_argument`,
    `too_many_ids`). A request id must name a request of a page the caller may read, and a principal id must be the
    caller's own credential or the principal of such a request; any other id refuses the whole call
    `permission_denied`/`read_out_of_scope` before the member runs, so no name of an unprovable id is sent. A call with no
    claim and any id is refused; a call with no id gets empty lists.
  - The brain owner's credential (bound to the member in `access.owner_member`) with a grant reads all three as in
    process, with no loss: any readers it names, every reader a rule shows, any member by id with its email, and the
    names behind any request or principal id (a non-UUID request id and a call with no grant are still refused). The
    owner already holds every member and credential of the brain; the proof is the owner-bound case of each member in
    `test/rust-served-a1-g4-rules.serial.test.ts` and `served-remote-access-control.test.ts` / `served-remote-g1-household-members.test.ts`.
  - Two named differences in `internal/docs/research/served-remote-proof-overrides.tsv` (served and in-process answer differently by
    ruling, each asserted exactly on the served arm): a caller with no member claim reads no member by id (D3) and no folder
    rule (the reader pin); a bound caller reads a rule showing only the readers it holds.
  - Losses, each failing closed: an on-behalf-of or attested caller (an audience) gets fewer satisfied folder rules
    through a served client, and a `local` claim (a stdio process on the owner socket) reads as nobody, because the
    server knows neither the audience nor the `--stdio-member`; a member named by more than 201 pages, most of them hidden
    or outside the grant, may not be answered even when one readable page names it, and a reader that is a group alone
    is not answered; another member's groups, kind and disabled and labelled-only marks are still sent with its row; a
    write receipt with no request on record (a maintenance write, or a request compacted away) makes the whole remote
    `get_write_attribution` read refuse, and so does a request of a page the caller may not read or has deleted.
    Versions are not mapped: no member names the page of a principal's version, so the attribution is provable through
    requests only.
- Slice g4, part 2 (groups C and E, thirteen rows of a1-arg-guards.tsv removed, 143 left; the same test file, both routes and
  both call paths, red first) guards the reads that name the hits of a search and the reads of the fact pool.
  - Group C (served/remote-hit-scope.ts, and three members in the page-id guard of served/remote-member-policy.ts):
    - `readPageTitlesById`, `readReferrerRecordPages` and `readPageRevisionAttribution` refuse the whole call
      `permission_denied`/`read_out_of_scope` when any page id names a page the caller may not read.
    - `readHeldHitRows(query)` keeps the page ids of readable pages and the granted source ids, and sends no page type and no title
      word, so the `could_affect` count cannot show whether an unreadable page is held or what its title says. A call with no granted
      source answers the zero count row alone.
    - `readSegmentRegions(hits)` keeps the hits whose page the caller may read; no hit left answers no row. The store already
      drops a chunk that is not on its named page.
    - The brain owner's credential is not exempt from the page check, as in process: it reads what its page policy reads.
  - Group E (served/remote-pool-scope.ts, served/remote-fact-readable.ts, and two members in the fact-id guard of
    served/remote-fact-guard.ts):
    - `countUncomparableFacts`, `listNearestFacts`, `listCallOffCueFacts`, `listPoolEntityPairs`, `listPoolUnbackedKeys` take a
      pool scope the client chose. The server sets it: the sources the client named (else `default`) that the grant holds,
      `worldOnly` and `excludePrivate` as in process (the owner's credential reads private facts), and the strictest of the
      brain's read floor and the client's `minTrust`. A call-off pair outside the grant is dropped.
    - `listTypedClaimFactsAtPages` answers by its output: a row stays only when its source is granted, its page is readable and
      the fact is readable for the caller (not a private fact, an audit row or a fact below the trust floor).
    - `listFactHoldingRefs` and `listFactSourcePages` join the fact-id guard with the pool form (the owner's any-visibility form
      and the brain's page privacy floor), because their ids come from the caller's own pool.
    - A fact on a page that names readers (`readable_by`) is in no pool and passes no fact-id guard, for every caller, the owner
      included, as in process.
  - Mutation check: with the `readPageTitlesById` guard removed, the group C tests fail (4 of 54 across both routes); with the
    `listNearestFacts` scope removed, the pool tests fail (6 of 54).
  - Losses, each failing closed:
    - A page-id or fact-id guard refuses the whole call when any id is unreadable.
    - A soft-deleted page is refused by `readPageTitlesById`, `readReferrerRecordPages` and `readPageRevisionAttribution`, since
      they carry no deleted flag; `entity-anchor` degrades silently on such a refusal.
    - The `could_affect` count of a remote held-hit read covers only the holds of the readable pages the query names, not every
      held file of the granted sources by type and title word, so the stamp understates what could affect the read.
    - A typed-claim read with more than 1024 slugs in a list (`too_many_slugs`) or more than 4096 facts to check
      (`probe_too_large`) is refused. A row whose source is outside the grant, whose page is unreadable or whose fact is private,
      an audit row or below the trust floor is dropped.
    - A pool scope that names no granted source reads nothing. A bad key list or pair list reads nothing; a limit that is not a
      safe integer becomes 0.
  - Guesses, not rulings:
    - The server cannot know a connection's own `auth.minTrust` or the proactive `suppressFlagged` flag of an in-process caller:
      it applies the brain's floor and a stricter client floor, and keeps the client's `suppressFlagged`.
    - The `pool` form of the two fact-id guards, and the 1024 and 4096 caps.
    - Whether `factReadableUnder` is stricter than the pool for an id the pool admits (the parity tests show it).
  - Not guarded in this part, guarded in the follow-up below: `listPooledFactRows`, `listSlotRows`, `listFactsForRelevance` and
    `matchSavedFacts` read the fact pool too. `readFactWrittenDates` and `readOwnMemberFactIds` keep the strictest form, which can
    refuse the owner's own private recall ids, as before.

- Slice g4, follow-up after review (the same test file, both routes and both call paths; each guard is a red-test commit and then
  a fix commit; 74 tests, 37 for each route) answers the findings of the second review of this slice.
  - G1, four fact readers had no guard. `a1-arg-guards.tsv` lists only reads with no server guard, so the red commit added four
    rows (147 data rows) with the failing tests, and the guard commit removed them (143 data rows). Nothing was rewritten.
    - `listPooledFactRows` and `listSlotRows` take the first argument's pool scope as the other pool reads do;
      `listFactsForRelevance` takes the scope of its query; `matchSavedFacts` (no scope record) takes `sources` narrowed to the
      grant (an empty list reads nothing), `worldOnly`, `excludePrivate` and the strictest `minTrust`, as the pool scope does.
    - The brain's trust floor is read in one place (`trustFloor`), which the pool scope and the saved fact match share.
  - The sweep (`scripts/remote-read-guard-sweep.ts`, `bun scripts/remote-read-guard-sweep.ts`) compares every member of
    `OWNER_IPC_REMOTE_READS` with `a1-arg-guards.tsv`, `a1-hand-reads.tsv` and the guard files (`served/remote-*.ts`,
    `served/retrieval-event-policy.ts`): a member with a declared parameter and none of a pin row, a hand-read row, a guard
    or a text-only exemption (four pure text members) is listed. A guard is read from the code's syntax tree: a key of a table
    typed as a `Record` to a scope or a guard (`ARG_SCOPES`, `PAGE_ID_GUARDS`, `FACT_ID_GUARDS`, the scope tables returned by the
    g4 files) or a member the code branches on (`member === 'name'`, a `case` of a switch on `member`). A mention in a comment, a
    string, a call argument, a type, a key type or a nested object is no guard (review round 2, G10). The sweep listed 43 members. All 43 are now rows of
    `a1-arg-guards.tsv` (143 rows to 186) as open hazards, each with its severity, and `internal/docs/research/a1-remote-read-sweep-classes.md`
    gives each one's class and evidence (OPEN 43; none guarded, none judged harmless). The sweep now lists 0 and is a step of the A1
    slice gate (`scripts/a1-slice-gates.tsv`, `remote-read-guard-sweep`, exit 1 for any member listed), and
    `test/remote-read-guard-sweep.test.ts` fails on any listed member. The rule reads parameters, not what the store does: a row is
    a known hazard, not a fix, and the A1 lock still holds while the file has rows.
  - Admit paths (`test/remote-admit-paths.test.ts`): the sweep covers `OWNER_IPC_REMOTE_READS`, so the test pins every other way a
    member can pass for a remote caller. `routes.ts` exports six remote sets (`HAND_READS`, `TYPED_READS`, `READS`, `DENY`,
    `SIDE_WRITES`, `TXN_SETTINGS`). The pinned consumers include `ownerRemoteRefusal`, the served session's
    `remoteCallRefusal`, both clients' `request`, `installOwnerClient`, `ownerMemberOnlyReads`, `readsRefusedUnderFloor`
    and `remoteTrustFloorGate`. The owner client's `request` and `ownerRemoteRefusal` contain four exact comparisons
    for `readCredentialMemberId` and `readLiveMember`: only the owner socket admits these receipt-liveness reads;
    the served wire still refuses them. The test rejects additional unclassified literal comparisons. The two side writes are guarded (`PAGE_ID_GUARDS`, a `member ===` branch), the
    transaction setting takes no scope argument and crosses only inside a held transaction, the probe token's one member
    (`readPersistenceBrainId`) is a read with no parameter, and whole operations are `fn` frames of the run-operation member with a
    name of the closed list (`test/rust-served-remote-whole-ops.test.ts`), never engine members. `run_doctor` is one of them: an
    admin-scope read the owner runs, admitted by the S1 ruling, and not an engine member, so the sweep does not list it. Adding a
    set, a lookup, an alias, a namespace import or a member name to any of these fails that test.
  - G2 (a guarded remote read checks access and then reads a newer snapshot) is fixed for guarded reads on an ordinary frame
    (master blocker M11, fix A of coordinator ruling EMBER-L3-M11-A:2355-PST; `test/rust-served-m11-one-snapshot.test.ts`).
    - Cause: on an ordinary frame the guard and the member each read a fresh snapshot of the store. A held transaction reads one
      bound view, so the loss does not apply there.
    - Fix: in multi-user mode `remoteMemberPolicy` runs a guarded member a remote caller reaches on the engine itself (not a
      transaction handle) inside one read-only optimistic transaction (`inOneSnapshot`, `withRollbackOnly` in
      `optimistic-transaction.ts`): the guard and the member run once on its handle, and the attempt always rolls back. Nothing
      commits, no commit position moves, a write inside it fails `25006`, no `write_conflict` runs it again (the conflict probe
      and the rerun age are not read), cancellation is checked after the member resolves and before rollback, and no store writer is held
      (a commit by another writer lands while it reads). The check and the answer come from the same snapshot; a read already
      in flight can still return the version that snapshot holds. Snapshot policy caches stay on each transaction handle;
      process-wide registries hold only the stable root. These internal reads skip managed write-lease assertions; write
      transactions still assert their leases. TypeScript only.
    - Not covered: the two side writes (`bumpPageRetrievals`, `insertRetrievalEvents`, `OWNER_IPC_REMOTE_SIDE_WRITES`) keep their
      check and their write in two snapshots, as a write cannot run in a read-only transaction.
    - Multi-user mode off: no non-owner remote caller reaches a guarded read. The served wire does not start
      (`serve-listen.ts` `startRustListen`, `servedServerOptionsFor`), a principal session refuses `multiuser_off`
      (`principal-session.ts` `openPrincipalSession`), and a socket client marks no frame remote unless the owner's hello lists
      the multi-user check (`remote-check.ts` `remoteFrameMark`, `ownerHelloCapabilities`). A same-user socket peer can mark a
      frame remote by hand, but it already has the owner's authority. The in-process `serve --http` route does not go through
      `remoteMemberPolicy` and is outside M11.
  - G3, the three page-keyed reads (`readPageRevisionAttribution`, `readPageTitlesById`, `readReferrerRecordPages`) admit a page
    of a source the claim grants only. The default core block exception of the other page-id guards (a core page of `default`
    for a claim granted other sources) no longer applies to them (`strict` in `PAGE_ID_GUARDS`).
  - G4, the typed-claim read counts what the caller may read. The 4096 answer cap now counts claims on readable pages with
    readable facts (`probe_too_large`); a separate scan bound of 16384 granted-source claims before the checks refuses with
    `scan_too_large`. Facts are checked in steps of 1024, stopping at the first step past the answer cap. Hidden claims no longer count
    toward the 4096 answer cap, so a caller with a small readable answer is not refused by it for the hidden claims on pages that
    name readers. They still count toward the 16384 scan bound, and the native scan materializes its rows before that bound is
    checked, so a caller with a small readable answer is still refused (`scan_too_large`) when the granted sources hold more than
    16384 claims at the pages and entities it names, hidden ones included (a named loss, below).
  - G6, a trust policy that cannot be read fails closed. In process an unreadable `trust.read_policy` keeps label mode;
    `serverReadEligibility` (served/remote-fact-readable.ts) refuses a remote read instead (`permission_denied`/
    `trust_policy_unreadable`, retryable) in the pool scopes, the saved fact match, the typed-claim read and the fact-id guard.
    Only `trust.read_policy` must be readable for that: the agent activation setting (`trust.agent_activation`) changes
    eligibility for a proactive call alone, so an explicit read keeps its default when only that setting cannot be read, and
    `serverReadEligibility` requires it only when called with `proactive` (no caller does yet).
  - G7, the page-id guard has a bound and checkpoints. A list of more than 16384 ids is refused before any lookup
    (`permission_denied`/`too_many_ids`); ids are looked up 1024 at a time; a cancelled call stops before each batch, before the
    access check and before the member read. It applies to every member of `PAGE_ID_GUARDS`.
  - G8, tests only (they passed on the guards as built; each has a mutation): a page readable by the caller in a source outside
    its grant (`notes/pool-spare`) and a page in its grant it may not read (`notes/household-hush`) are refused alone; a hidden
    fact nearer than the nearest visible one does not take the only place of a read of one row; a server trust floor
    (`trust.read_policy=filter`) hides a fact of the lowest tier whatever floor the client sends.
  - Mutation checks (failures of 74 tests across both routes, 2 or more per mutation): G1 seven mutations fail 2 to 8 of 56;
    G3 `strict` back to `read` fails 2 of 58, for each of the three members; G7 no cap, no batch checkpoint, no access
    checkpoint, no read checkpoint and one batch fail 2 each of 62; G4 no scan bound and no answer cap fail 2 each of 66, and a
    scan bound at the answer cap fails 4; G6 the pool floor, the fact readability and the failure check each fail 2 of 68;
    G8 no grant check fails 4, no access check 6, no privacy floor 8 and no server floor 4 of 74.
  - Review round 2 mutation checks: G9 a failed activation read refuses an explicit read (the old code) fails 2 of 76 served tests and
    1 of 3 unit tests; a read policy failure that no longer refuses fails 4 of 76 and 1 of 3; a proactive call that no longer needs the
    activation setting, and a `proactive` flag that is not passed on, fail 1 of 3 each. G10 seven mutations of the sweep (no `member ===`
    branch, no `case`, no returned table, any `Record` a table, any identifier compared, no declared table, key types counted) fail 1 to 3
    of 9 tests; the sweep still lists the same 43 members.
  - Losses, each failing closed unless it says otherwise:
    - G2 (M11), fixed for guarded reads (above). What stays: the usage stamp and the retrieval event a remote caller sends check
      access and then write in a newer snapshot, so a page hidden in between can still be stamped or recorded once. A guarded
      read on an ordinary frame now costs one read-only transaction per call (a GUESS from one loopback machine, 3 alternating
      runs of 2000 calls of `readPageTitlesById`: one id p50 0.352-0.358 to 0.721-0.743 ms, p99 0.607-0.673 to 1.119-1.140 ms; twenty
      ids p50 0.801-0.805 to 1.338-1.362 ms, p99 2.039-2.292 to 3.155-3.406 ms). When no local transaction deadline exists,
      `GBRAIN_RUST_TXN_DEADLINE_MS` (if set) supplies a time budget that can shorten the wire deadline. A pending callback can
      hold its permit until it settles or reaches its deadline; cancellation does not race a pending callback. A guarded
      read now reads through an optimistic transaction, which looks at held keys: it fails `write_conflict` (retryable, run
      once) when another transaction holds a key it reads while that transaction runs again after a lost commit (its retry
      keys). Before M11 such a read did not look at held keys (`test/rust-served-m11-one-snapshot.test.ts` answers `ok` on the
      code before M11).
    - G5: `listPoolUnbackedKeys` asks only whether a live page backs a key, so a page the caller may not read can keep a key out
      of the unbacked list. Not fixed.
    - The native typed-claim scan (`recall.rs`) has no bound of its own: the 16384 bound caps only the server's checks, after the
      store has read the rows. It is older than this slice.
    - G4 (partly fixed): hidden claims still count toward the 16384 scan bound, and the native scan reads and materializes the rows
      before that bound is checked, so a caller with a small readable answer is still refused (`scan_too_large`) when the granted
      sources hold more than 16384 claims at the pages and entities it names. Only the 4096 answer cap stopped counting hidden claims.
    - A trust policy that cannot be read refuses the remote fact read, where in process it answers in label mode.
    - 43 remote reads are open hazards (rows of `a1-arg-guards.tsv`, not guarded): the high ones read a page's full text by id
      (`readLinkContextOriginPages`), entity cards (`readEntityCardRows`) and a source's local path and config (`readSourceRow`).
  - Guesses, not rulings: the 16384 scan bound (four times the answer cap), the 1024 step of the fact check, the 16384 id bound
    and the 1024 lookup batch of the page-id guard (the sizes of the argument lists in `remote-arg-scope.ts`), and the reason names
    `scan_too_large` and `trust_policy_unreadable`.

The lock also holds while any member of `OWNER_IPC_REMOTE_HAND_READS` (the hand reads, which a remote caller sends with
arguments it chose) has no class in `test/fixtures/served-member-lists/a1-hand-reads.tsv`. A class needs its evidence:
- `server-pinned`: a server guard sets the member's scope. `getPage` reads under the brain's remote read policy (or
  stricter when the client asks) and the sources the caller named ∩ the source grant of the call's claim (its allowlist,
  else its scalar source; a call with no claim reads nothing) (served/remote-arg-scope.ts).
- `denied`: the member left the hand list for `OWNER_IPC_REMOTE_DENY`. `getAllConfig` (the whole config table, owner
  token keys included) and thirteen other hand reads that no remote operation reaches are denied, among them
  `getPageTimestamps`, `getTakeEmbeddings`, `resolveSlugWithAliasDetailed` and `searchKeywordChunks`
  (`test/rust-served-hand-reads.serial.test.ts`). A local caller still treats all fourteen as reads
  (`OWNER_IPC_LOCAL_ONLY_READS`, `test/rust-owner-ipc-local-only-reads.test.ts`). A remote
  request's config snapshot on a client of the owner then reads config per key (`src/core/member-refusal.ts`), and its
  decide readers take the decide keys in one keyed read (`loadDecideSnapshot` and `readDecideKeys`, `src/core/ai/decide/config.ts`).
- `store-guarded`: a test reads the member with `excludePrivate: false` and the store still applies the caller's
  policy. No member has this class yet: the store applies page privacy only when the flag asks for it.
- `a1 row`: the member is a row of a1-arg-guards.tsv, which keeps the lock on.
  `listKnownNames` has this class: the client names the sources and passes the read policy as an argument, and
  the policy `none` reads every person page, so it keeps its a1-arg-guards.tsv row until a server guard sets both.

**Claims for a member credential (A1 follow-up).** The owner's floor may serve callers that are not the owner: an HTTP MCP
server of the owner sends, with each remote whole operation, the grant (`auth`, with its `principal`) and the access record
of the member credential that called it. A grant with no principal is the owner's floor itself and stays a narrowing claim.
A grant that names a principal (`oauth_client`, `legacy_token`) runs only as the store has it: before anything runs, the
server (served/remote-claim.ts `verifyRemoteClaim`, from owner-ipc/owner-ops.ts `runOperation`) refuses, with
`permission_denied` and one of these reasons:

- `credential_revoked`: the OAuth client is deleted or the token revoked (or neither exists);
- `client_mismatch`: an OAuth client grant whose `clientId` is not its own principal, or a principal of another kind;
- `scope_widened`: a claimed scope the stored grant does not hold;
- `member_mismatch`: a claimed member binding other than the one the store binds the credential to;
- `access_mismatch`: an access record wider than the one the server builds from the store for that principal (its
  identity, owner view, private sources, audience, actor, folder coverage and policy flags).

A frame with no access record runs under the narrowest view. The write path re-reads the stored grant and the page's
readers again (persistence/authority.ts, persistence/page-visibility.ts), so a claim that passes writes only inside its
grant. `test/engine-parity/nonowner-remote-writes.test.ts` pins a member's remote `put_page` (its readers, a private page
it may not see, a source its grant does not name) and its `request_tools` persist on every arm and both routes;
`test/rust-served-nonowner-claims.serial.test.ts` drives each refusal with raw frames. No operation joined
`REMOTE_WHOLE_OPERATIONS`. A connection whose own principal is not the owner (A1 at the connection, L4's gate) stays
refused; once it lifts, the same check bounds its claims, next to the record the session proved for it (frame-access.ts).

### The pages a belief event names

The remote belief history read (`readBeliefHistoryRows`) decides what an event names by the grammar its writers use
(`src/core/belief/keys.ts`, `subjects.ts`, `ledger.ts`), in both stores (`src/core/engine-sql/belief-history-refs.ts`,
`rust/crates/gbrain-store/src/trust/belief_history/refs.rs`). It never scans the text of an event for a slug. Each
reference is parsed from the one string that holds it, so it yields exactly one page whatever the slug holds, the work for
an event is linear in its size, and no length cut applies.

- A page reference is `L:<uuid>` (a page lifetime) or `S:<incarnation>:<slug>` (a page with no lifetime). The incarnation is
  a uuid of 36 characters, then a colon, then the rest of the string is the slug whole. The slug may be empty, may hold a
  quote, a colon or a backslash, and has no length limit.
- A subject key is a JSON array, read by its first element. A remote read parses three: `["p", ref]` names one page,
  `["l", from, to, type, source|null, origin|null]` names its two endpoints and its origin (when not null), and
  `["lt", <an "l" array>, kind, occurred, producer]` is a transition of a link and names what its inner link names (the inner one
  must be `l`; a transition does not nest). The key of a fact, a take, an ontology fact, a hold or coverage (`f`, `t`, `o`, `h`,
  `coverage`) parses as nothing, so its event is hidden.
- A value is an object or null, and a cause is an object or null. Which fields each may carry, and what each field is, is the
  table below, one row per kind of event (its subject kind and event type).
- An event whose key, value or cause does not parse by this grammar is hidden (the read fails closed). Free text (a fact's
  text, a cause `context`, a cause `note`, and any field the table does not list for the kind) is never read: an event that carries
  such a field is hidden whole, so a private slug typed into free text is not a reference and does not reach a remote caller.
- A lifetime reference must be an open page lifetime in a source of the caller's grant with a page that passes the floor.
  A slug reference must lie in the incarnation of a granted source and must name no page the caller may not read.
  Deliberately, a slug reference of a page that does not exist hides nothing, so a link to a name with no page stays
  readable. A label pair names a source, which must be in the grant, and the slug the page its link key names at that place holds now.
- **Remote belief history returns page and link events only.** Every fact, take, ontology, hold and claim event is hidden
  before the limit and the cursor apply, whatever it carries. The earlier rule judged a fact's own subject by the labels the event
  carried, and an event that carried none (a restore replay's purge, an absent reconcile, a retier with no inputs), a group's
  label that named the first member only, and a world fact stamped from a private snapshot all passed. No label can say what
  an event does not carry, so the stores no longer try. A page or link event is returned only when its own recorded visibility is
  world, the pages it lies on and names are readable and granted now, and any slug it carries in a value or cause field (a
  rename's `old_slug` and `new_slug`, a link label's source and slug pairs, the slug the event was recorded under) is the current
  slug of the lifetime it names, on every read, whether the request names slugs or reads the whole source. A page's earlier events,
  recorded under a slug it has since left, are therefore hidden. Every summary or aggregate event is hidden, counts are stripped from
  the events that remain, and their hashes are recomputed over the value as sent.

#### The allowlist table

The rule is an allowlist by event kind, in one table (`src/core/engine-sql/belief-event-table.ts`, the text the Rust store
parses from `rust/crates/gbrain-store/src/trust/belief_history/table.rs`; `test/belief-event-table-parity.test.ts` pins the
two texts equal). Each row lists, for one subject kind and one or more event types, every field of the value and of the cause
the writers put there, and a class for it. A field with no class is refused when the table is read, and there is no default:
plain content of the subject is written `own`. The classes are: plain content (`own`), a page lifetime (`lifetime`), a
`[source, slug]` pair that must be the source and slug of the page its link key names at that place (`pair`), an aggregate (`agg`),
and `foreign`. A `foreign` field names another subject (a key or a hash of a key), copies the id or the time of another event of the
stream (a reconcile's `prior_event` and `uncertified_from`, review pass 13: the newest event before a reconcile can be a private fact's),
or is a bound or a count the writer reached by reading rows the caller may not (a purge's `derived_walk`, review pass 15: the walk over
every descendant of the purged claim counts with no caller filter, so hidden descendants could flip the bit on a readable page's
rewrite): an event that carries one is never read by a remote caller. A remote caller therefore no longer reads a readable page's
purge rewrite, or a page's `derived.hidden` or `page.purged` event, when the purge's walk was cut short (a named loss).

Every field still classed `own` was asked, in review pass 15, "can its value depend on a row the caller cannot read (a count, a bound,
a truncation flag, a maximum, or a timestamp or id copied from elsewhere)?" There is no `bound` class left. The answers:

| Field (kinds) | What it is | Depends on a row the caller cannot read? |
|---|---|---|
| `op`, `action`, `refused`, `guard` (batch cause; `op`, `run` on baseline and reconcile) | an operation, action or guard name the writer sets as a constant, and a backfill run label | no |
| `request`, `purge_request` (batch cause), `request_id`, `cause` (`page.purged`) | the id of the write request or publication that made this event, and the constant name of its cause (`restore_replay`) | no row content; `request` is a random publication uuid (the persistence request's id for a journaled write, a uuid made for the batch otherwise), `purge_request` is the id of the purge's persistence request, and `request_id` is the uuid the caller chose for the request, or a random one (see the ids note) |
| `outcome` (`page.purged`) | `complete` or `partial`, which the restore replay computes from the claims, whether the page is walkable and whether the unfiltered walk over its descendants was truncated, and copies into the cause | the value, yes; it is never returned, because the page-scope replay deletes the page before the event is appended and a remote read of the history requires a live matching page |
| `proposal` (`tp<id>`), `hold` (`wh<id>`) | the id of the trust proposal or hold behind this event | no row content; the same counter note |
| `owner_decision.tier`, `.via`, `.action`, `.by` | the owner's own decision as typed | no |
| `revision_before`, `revision_after`, `snapshot`, `deleted`, `hard`, `materialized`, `visible` (page events) | the page's own revision and flags; `snapshot` is whether the page's own text was small enough to keep | no, the event's own page, which must be readable |
| `from`, `to` (`trust.retiered`) | the page's own tier before and after; an event that names its inputs is hidden (`foreign`) | no |
| `full_set`, `drift`, `absent` (reconcile) | constants the writer sets (`true`) | the value, no; whether a first reconcile event exists follows drift in the whole stream of the page, private rows included (named residual: the event, not a field, carries it) |
| `version`, `at_coverage_start` (backfill) | `version` is the id of a retained snapshot row of the page (the closing version's id for the final body), or null; `at_coverage_start` is a flag | no row content; the id is minted from a counter the whole brain shares (the same counter note) |
| `origin_field`, `link_kind`, `resolution_type`, `assertion_tense`, `context` (link) | the link's own columns and its own text on the origin page, which the label already requires readable | no |
| `date_precision`, `line_hash` (transition) | the transition's own precision and the hash of its own line on its origin page, which is the stream page the event is judged at | no |
| `row` (`derived.hidden`) | `pages:<id>`, the row id of the event's own page (the fact and take forms are never read) | no |

The ids note: an event id, a proposal or hold id, and a snapshot `version` id are minted from counters that the whole brain shares, so their
gaps tell a remote caller how many rows were made, readable or not. The event's own `id` is returned by every read and has the same property,
so classing the other ids would not close that; they stay `own` and are a named residual. `request` is a random publication uuid: it equals the
id of the persistence request for a journaled write, and a batch that has no persistence request (a tier change by `setRowTier`, a
repair, an expiry) makes its own. `purge_request` is the random id of the purge's persistence request, and `request_id` is the uuid the
caller chose for the request (random when it sent none). None of the three carries a count.
A rename is no longer read at all (review pass 11): its old slug is by definition not the slug its lifetime holds now,
so a check that a slug names a live readable page cannot tell the page that was renamed from another page that took the slug later,
and a rename recorded `world` after a private page moved to a public slug would tie the formerly private old slug to that other
page. The `page page.renamed` row is `!`, and the class that judged a rename's slugs (`live`) is gone. The `lifetime` class stays for
`link.transferred`'s `from_lifetime`, which must be open with a live page the caller may read.
An aggregate field (a page event's
totals) counts rows the caller may not read, so a remote read removes it and sends hashes over the value without it.

A row marked `!` in its value cell is a kind that is never read remotely, and carries no field. The `!` rows are the whole of the
fact, take and coverage kinds, the rename of a page (`page page.renamed`), the backfill summary of a page (`page backfill`, which counts every retained version, private
snapshots included), a bulk retier summary (`page trust.retiered#summary`), and every `redaction.released` event.
`test/belief-event-table-classes.test.ts` pins that every field has a class, that the fields that name another subject are `foreign`,
and that exactly these kinds are marked `!`.

These are named losses (accepted, fail closed). A remote caller sees no fact, take, ontology, hold, claim or coverage history. The
remote weekly diff and the `delta` operation with beliefs lose the fact and take entries they built from that history. A page's
backfill summary, a bulk retier summary and a release are hidden. A page that was renamed shows none of its earlier events (they
record the old slug) and no rename event is shown at all: a remote caller does not see renames. A page event whose cause
carries inputs naming other subjects is hidden. `takesHolders` has no effect on history.

- A kind the table does not list is hidden. A field the table does not list for its kind hides the event.
- A writer that emits a new kind of event, or a new field of the value or the cause, adds it to the table, with its class,
  before it writes it, and the Rust table follows from the same edit (copy the text between the quotes). A field that names a page is given the class that checks it; a field of free text is left out, or given the plain
  class when a remote caller may read it as it is.
- `test/belief-event-writers-guard.test.ts` finds the files that build belief events, drives each writer against a real
  brain, and fails on a writer file it does not know, an event type a writer names that no row lists, and any event a driven
  writer appended that has a field the table lacks. The kinds it cannot drive are named in the test, each with why.

### Client file limits

The client opens the file once without following a final symlink, refuses anything that is not a regular file, and
reads at most the import's own size limit (24 MiB for Markdown, 5 MB for code, 20 MiB for images); a larger file is
not sent, and the server answers the importer's own size skip. The server refuses bytes over the limit before writing
anything, and passes only data options (`noEmbed`, `inferFrontmatter`, `sourceId`, `forceRechunk`) with one
normalised relative path. Segmented storage of a Markdown file over 24 MiB is not available to a network client.

### Capability

`served` is in `MULTIUSER_CAPABILITIES` (I-8.v2), not `ENGINE_CAPABILITIES`, so with the switch off every
capability set and the error catalogue's list of capabilities stay as they were.

### Follower frames

`src/core/rust-engine/served/follower-frames.ts` defines the frames that carry `gbrain_store::follower` over protocol
v3. They are offered under a capability `follower` that the server does not list yet, so every hello and every existing
frame is unchanged. Records ship as the store's raw record bytes (I-4.v2); TypeScript never parses one.

| Frame | Direction | Layout |
|---|---|---|
| `repl_records` | primary to follower | `{ id, seq, brain_id, lineage: [{ id, from: { sequence, index } }], records: [{ sequence, index, off, len }], tail_len }` + tail: the records' bytes in order. Positions strictly increase; the slices tile the tail exactly. These are `Follower::apply_raw(brain_id, lineage, records)`. |
| `repl_follow` | follower to primary | `{ id, cursor }`: start (or resume) after `cursor` (`null` for an empty follower). Once per connection. |
| `repl_ack` | follower to primary | `{ id, seq, ok: true, applied, skipped, cursor }` or `{ id, seq, ok: false, error }` (`snapshot_required`, `invalid_state`). |
| `repl_snap_begin` | primary to follower | `{ id, xfer, manifest, chunk_bytes, files: [{ name, bytes, sha256 }] }`. `manifest` is the snapshot's `SnapshotManifest`, checked before any byte is accepted (its validation and its brain id); `files` is exactly `records.redb`, `FORMAT`, `SNAPSHOT.json`, in that order; `chunk_bytes` is at most 32 MiB (default 8 MiB). |
| `repl_snap_chunk` | primary to follower | `{ id, xfer, file, off, tail_len }` + tail: bytes `[off, off + tail_len)` of `file`. Files in order, each from 0 with no gap. |
| `repl_snap_window` | follower to primary | `{ id, xfer, file, through }`: bytes durably written; the primary keeps at most 64 MiB unacknowledged. |
| `repl_snap_end` | primary to follower | `{ id, xfer }`. Each file's size and sha256 must match and `SNAPSHOT.json` must equal the begin manifest; only then is `SNAPSHOT.json` written, and the follower calls `install_snapshot(dir, Some(&manifest))`, whose answer is sent as `repl_ack` with `seq: 0`. |

The served path is `src/core/rust-engine/served/follower-apply.ts`: on the primary, `primaryRecordsFrame` reads the
commit log with `Brain#readCommitLogRaw` and `primarySnapshotFrames` copies the brain with `snapshotTo`; on the
follower, `FollowerApplier` stages a snapshot and calls L2's napi `Follower#applyRaw` and `#installSnapshot`. Store
refusals (`snapshot_required`, `invalid_state`) cross back in `repl_ack` with the store's code and message unchanged.
The follower is opened only with `Follower.open`.

Following over a connection (`served/follower-serve.ts`): the server offers capability `follower` only with multi-user
Rust on, on a network connection whose principal is an owner server token, to a client that lists it, on a brain with
a commit log; a client that does not ask gets the hello it always got, and `follower` is not in the server's default
cap list. The follower (`followPrimary`) sends `repl_follow { id, cursor }` with `Follower#cursor()`; the primary's send
loop reads the log after the cursor, sends `repl_records` and waits for each `repl_ack`. When the cursor is null (an
empty follower), the log cannot continue the cursor, or the follower answers `snapshot_required`, it streams a snapshot with at most 64 MiB of chunk bytes past
the follower's last `repl_snap_window`. A refusal it cannot get past ends the connection with `refused`. After a drop
the follower reconnects and sends its cursor again, so nothing is applied twice. Replica acks (`repl_follow` with
`replica`/`lineage`, `repl_mark`, `repl_detach`/`repl_detached`, sent only with a follower that names a `replica`) and
diverged-tail recovery: rust/docs/store/commit-log.md, "Replica acks" and "Diverged tail recovery".

Positions are JSON integers: a sequence must be a safe integer (below 2^53), an index at most `u32::MAX` (the
`end_of` position included). A refusal is `owner_ipc_protocol` reason `frame_malformed`; nothing of the frame is
applied and no snapshot is installed.

### Network bounds

Before its hello is authenticated a connection may send one frame of at most 64 KiB within 5 s (TLS handshake
included), and nothing more until the hello is answered; at most 32 connections wait for a hello at once; partly received frames of every connection share one
512 MiB budget, checked before bytes are held. Past any bound the connection is closed and nothing ran.

### Errors added

| Code | Reason | When | Next step |
|---|---|---|---|
| `permission_denied` | `token_missing`, `token_invalid`, `token_not_owner`, `token_expired`, `remote_mismatch` | the hello or a call's credential | mint an owner server token on the server host; nothing ran |
| `permission_denied` | `member_wire_closed` | a member key's hello, until the server pins land | connect through the brain host's `gbrain serve --http`; nothing ran |
| `owner_ipc_protocol` | `hello_timeout`, `hello_too_large`, `frame_malformed`, `budget_exhausted` | a connection broke a v3 rule | upgrade the client; `budget_exhausted` is retryable |
| `owner_unavailable` | `server_unreachable`, `tls_untrusted` | the client could not reach or trust the server | check `rust_server.url` and `ca_file`; no token was sent |
| `owner_unavailable` | `outcome_unknown` | a retried write the server has no record of | run the confirming read the error names |
| `timeout` | `position_not_reached`, `callback_timeout`, `transaction_deadline` | a bounded wait passed | retry once within a new deadline |
| `replication_timeout` | `outcome_unknown` | a write committed on the primary; its replica's ack did not arrive | resend the same request id; never a new write |
| `replication_busy` | | the replica wait budget is full; nothing ran | retry |
| `diverged_tail` | `export_no_space` | a follower holds records past another timeline's fork | export the tail, then install |
| `idempotency_conflict` | | a `req` reused with other arguments | send a new request id |
| `engine_capability_missing` | `served` | an operation that names a server path | run it on the server host |

### Still pending

- M2: the server derives each caller's scope in the store (lane L4); until its self-check passes, owner tokens only.
- Positions on the optimistic store and C22 (lane L2).

### One switch answer

A brain is multi-user when `GBRAIN_RUST_MULTIUSER=1` is set or its config row `engine.rust.multiuser` is `true`; the
store resolves both at open (`RustStore.multiuser`). Every site that runs after a store opens reads that answer, so a
brain on through its config row alone behaves as one on through the environment: the owner and the next owner it
elects run multi-user, a brain server listens (`GBRAIN_RUST_SERVER_LISTEN`), and a client on the owner socket takes the
owner's answer from its hello (`remote_check` is listed exactly when the owner's store is multi-user;
`rustMultiuserOfOwner`, `RustEngine.brainMultiuser`). Its own environment switch still counts.

An engine swap gives the same answer before its destination store opens. The destination is the shadow store, which no
process opens before the cutover. The shadow replays the source brain's `config` rows into it, so the swap reads the
switch as the environment OR the source brain's own row, through the engine the brain runs on now
(`rustMultiuserOfBrain`). The plan (`gbrain engine swap --to rust --plan`), the config-only destination and the managed
storage check all take that one answer. A row the shadow has not replayed yet is fail-safe: the swap run checks the
live server after its switch and restores the old engine when it does not answer as multi-user. With neither half on,
the plan and its hash are as they were. The store open sends the environment half and adds its own row
(`Store::open_dir_in`).

The sites that still read the environment only are each named with their reason in
`test/rust-multiuser-switch-callers.test.ts`. For example, a client host of a brain server (`rust_server.url`) still
needs `GBRAIN_RUST_MULTIUSER=1`, because the config row lives in the server's store.

## M2: per-user access

Today the access record a call runs under is built by the caller. In process that is the CLI or MCP
layer, which is trusted to build it. Over the owner socket the client sends it (`protocol.ts`: "`access`
is the caller's access record ... the owner runs the call under it"), and the socket's 0600 mode makes
the client as trusted as the CLI. A multi-user server cannot trust that field.

**Rule: only the authentication boundary builds a scope.**

- The server authenticates the connection in the hello (an OAuth or API token; the existing
  `access_tokens`, `client_grants` and `credential_*` store families hold the records).
- It resolves the principal to a `Scope`: allowed sources, member identity, labels, trust tier,
  read-only or read-write. `Scope` has a private constructor in `gbrain-store`; napi and TypeScript
  can pass one along but cannot make one from parts on the server path.
- Every store entry point takes the `Scope`. Visibility filters run inside the index scans, never
  after top-k (the plan's "Privacy and visibility" rule and the prior-art RLS pitfalls).
- "Not found" and "not yours" return the same error.
- **Pre-conditions for non-owner sessions (ruled 2026-11-25).** Until all three hold, the served wire and every front
  with no store of its own admit only the brain owner's keys and refuse every other key with `permission_denied`. The
  brain host's own `gbrain serve --http` opens sessions for member keys (ruling A1, 2026-11-28; see Member keys and
  HTTP fronts):
  1. The access self-check (`GBRAIN_RUST_ACCESS_SELF_CHECK`) runs in CI over the whole parity suite on the Rust arm
     and passes.
  2. No read path lets a caller tell a page or claim it cannot see from one that does not exist: the same answer,
     the same error and no effect on ranking. Where a path is shared with PGLite and Postgres, the fix ships on all
     three engines in one change, so byte parity holds.
  3. Retrieval paths that no caller reaches today also apply the caller's visibility, or are removed.
- Keyword statistics stay per source if a BM25 ranker ever ships, so one tenant's pages cannot move
  another tenant's scores (prior-art map, lock and queue table).

**Policy decision.** Open decision O: keep gbrain's current access model (sources, members, labels,
`readable_by`, folder rules) as hand-written checks in `gbrain-store`, or put the decision in Cedar.
The recommendation is to keep the hand-written checks through M2, because they are what the parity
suite proves today, and to revisit Cedar only for delegation tokens.

**Freshness after a grant change.** A revoke commits at version V. A read that must not see data
written after the revoke asks for "at least V". The commit version is the token; no second store.

## M3: writers on many machines

**Writers write through the server.** No host opens the store files except the server. Remote
writers send whole operations (or optimistic transactions) over the wire.

**Conflict model: serializable optimistic transactions, one ordered commit pipeline per brain.** This
is what `occ_kv.rs` already does in one process. A transaction reads at a snapshot version and records
its read keys and ranges and its writes. The pipeline takes commits in order, checks each read set
against every write committed after that snapshot and every write already accepted in the current
batch, assigns the commit version, writes the batch with one fsync, and only then answers. A
transaction that loses gets `write_conflict` inside the engine, and `Store::write` re-runs it from a
fresh snapshot (`WRITE_RETRY_LIMIT`, `lib.rs:251`). It never re-applies old writes (the TiKV lesson in
the prior-art map). Snapshot isolation alone is not enough: quotas, caps and single claims break under
write skew, so read sets are checked, not only write sets.

What changes for M3:

| Topic | Today (one process) | M3 |
|---|---|---|
| Who validates | the pipeline thread in the owner | the same pipeline in the server; remote transactions send their read and write sets with the commit |
| Explicit transactions | `begin_write_exclusive` stops the pipeline until the transaction ends (`occ_kv.rs:31-36`, `transactions.rs:8-9`) | optimistic transactions with savepoint layers; exclusive mode only for format upgrades and maintenance |
| Page-key locks (`lockPageKeys`) | held in memory, safe only because the transaction holds the writer (`transactions.rs:32-37`) | the plan's `single_flight(keys)` in the server, plus compare-and-set on the row revision at commit |
| Retry queueing on hot keys | in-memory key locks for retried transactions (`occ_kv.rs:24-29`) | unchanged, server-local; hot counters keep using `add_i64` / `counter_below` / `allocate` |
| Id allocation | from the shared sequences in the pipeline (`occ_kv.rs:17-20`) | unchanged; ids come from the one server, so two hosts never collide |
| Leases and claims | the native admission journal has no claims, leases or recovery records (`journal.rs:20-22`); the TypeScript-compatible persistence path on Rust already serves unbound write claims, stamping, renewal and stale-claim expiry (`src/core/rust-engine/store-members/persistence.ts:234-236`, `:291-301`, `:318-321`), while managed and worktree-bound persistence stays held (`store-capabilities.ts:18-23`) | epoch-fenced leases: `acquire_lease` returns a token with an epoch, and `assert_lease` runs inside every commit the holder makes, so a paused holder cannot write (SlateDB) |
| Fact order per entity | one writer orders facts | the pipeline assigns a per-entity sequence at commit (a versionstamp) |
| Clocks | the owner's wall clock (`SystemEnv`), one time per transaction | server time is the only time written to rows; a client's clock is never trusted for order; the commit version is the order |
| Write identity | `(principal, request_id)`, journal `sequence` | adds `WriteOrigin` (writer id, process incarnation, machine id) on every journal row and commit record |

**Why no hybrid logical clock.** With one primary, the commit version is a total order and the
server's clock stamps row times. A hybrid logical clock only pays off with several primaries,
which this design does not plan. If M4 failover moves the primary, the new primary's first commit
version is above the old one's last (the log carries it), and its clock floor is the last committed
time, so no row time and no commit time falls below a time already committed (I-4.v2.1).

**Hosts and fencing.** Each host's writer registers once (`register_consumer`) and gets an epoch.
Claims and leases carry `(epoch, token)`. A host that comes back after a partition with an old epoch
is refused at commit. `multiple_writer_hosts` stops refusing a brain only when the server serves it.

## Write journal and store format changes

The store format changes below are designed now and built later. Each takes a format number from the
registry when it is built. None changes any output while off.

1. **Write origin on every journal row.** gbrain already has a machine identity: a random UUID in
   `host.json` under the persistence home (`src/core/persistence/identity.ts:111`, `localHostId`; `hostIdFor` at `:148` answers it per engine), and the
   SQL engines' `persistence_requests` table already has `admitter_host_id` and `consumer_host_id`
   columns (schema migration v178). Swap readiness counts writer hosts from them
   (`src/core/engine-swap/readiness.ts:280`, `multiple_writer_hosts`). The Rust native journal leaves
   both columns null: a natively admitted request has an empty `extra`, and `fill_request_columns`
   (`persistence.rs:197`) fills listed columns with null. The change: the native journal stamps
   `admitter_host_id` from the caller's host id, plus a process incarnation id kept in `extra`. It
   reuses an existing column, so the receipt and row shapes do not change; only a null becomes a
   UUID in rows that already carry the column on Postgres.
2. **A stable write id.** The journal's `id` field is already a UUID. Make it a time-ordered UUID
   (version 7) so ids sort by creation and can name a commit record without a lookup. Parity: the id
   never reaches CLI, JSON or MCP output except where the Postgres engine shows its own id; check
   before changing (open question).
3. **A commit record per commit.** In the same redb commit as the records, the pipeline writes one
   record under a key tag of its own: the version, the write ids it carries, their origins, and the list
   of changed keys with their operation (put, delete, add, max). Logical, not physical: a follower
   applies it to its own store. Retention is bounded (a size or age cap), and a follower that falls
   behind the cap installs a snapshot first. Every letter tag is taken; tag `2` is free (`keys.rs:127-129`), or the log can take a sub-tag under
   `M`. `0x00` stays the adapter's.
4. **A format header that says the writer model.** `FORMAT` gains `writer_model` (`single`, `occ`,
   later `served`) and `log` (`none`, or the oldest retained commit version). A build that does not
   understand a model refuses the brain, as today's `format_version` check does.
5. **Snapshot stream.** A follower or backup reads a redb read transaction at version N (already a
   consistent snapshot, `OccBase::versioned_snapshot`) and then the commit records after N.
   Point-in-time restore is "open at log position N" (Neon's design).

**Replication hooks (M4, not built).** The follower reads the commit log from a position over the
wire protocol. openraft can later sit under the commit log for failover (prior-art map: adopt for
M3/M4 only; avoid raft-rs). Shadow mode would also gain an exact follower: today it re-reads
invalidated keys and runs a reconcile, because there is no log (plan, "How the shadow stays in step").

## Frozen interfaces (I-0 to I-8)

These contracts were frozen on 2026-11-25 so the multi-user work can be built in parallel branches. A change is
recorded here as a new version (I-n.v2), never silently. Work that depends on an interface not yet built codes
against a stub that implements exactly this contract, behind the same switch.

### I-0. One switch

- `GBRAIN_RUST_MULTIUSER=1` (environment) or `engine.rust.multiuser: true` (config). Default off. Off means every code
  path, record, frame and output is byte-identical to `rust-engine/main` at the branch's merge base.
- Branches may add sub-switches for development, but each is read only when `GBRAIN_RUST_MULTIUSER=1` is also set.
  The groundwork sub-flags (`GBRAIN_RUST_WRITE_ORIGIN`, `GBRAIN_RUST_COMMIT_LOG`, `GBRAIN_RUST_OWNER_REQUEST_IDS`,
  `GBRAIN_RUST_ACCESS_SELF_CHECK`, `GBRAIN_RUST_TXN_DEADLINE_MS`) become sub-switches under it. The owner-side
  remote check (G11, audit row B2) has no switch of its own: multi-user mode turns it on.
- `GBRAIN_RUST_CONCURRENT_WRITES=1` (existing optimistic store) stays as is; multi-user mode implies it.

### I-1. Store transactions (Rust, `gbrain-store`)

```rust
pub enum TxnMode { Serialized, Optimistic }      // Serialized = today's begin_write_exclusive
pub struct TxnOptions {
    pub mode: TxnMode,                            // default Serialized; Optimistic only under I-0
    pub deadline: Option<std::time::Instant>,     // absolute; None = no deadline (today)
    pub origin: Option<WriteOrigin>,              // I-3
}
impl Store {
    pub fn begin_with(&self, opts: TxnOptions) -> Result<Transaction>;   // new; begin_transaction() = begin_with(default)
    pub fn single_flight(&self, txn: &Transaction, keys: &[SingleFlightKey]) -> Result<()>; // sorted, held to commit/abort
}
impl Transaction {
    pub fn commit(self) -> Result<CommitPosition>;   // I-2; today's commit keeps returning u64 = position.sequence
    pub fn assert_lease(&self, token: &LeaseToken) -> Result<()>; // I-5, checked again at commit
}
```

Errors (store error codes, mapped by napi through the existing converter):
- `write_conflict`: retryable, the transaction's read set was overwritten after its snapshot. `Store::write` retries
  internally (as `WRITE_RETRY_LIMIT` does today); an explicit transaction returns it to TypeScript, which re-runs the
  callback from a fresh snapshot at most 8 times, then surfaces `revision_conflict` (existing code) to the caller.
- `timeout` reason `transaction_deadline` or `key_wait`: the deadline passed; nothing committed. If the commit was
  already dispatched when the deadline passed, the commit's result wins.
- `lease_lost`: new code (registered in `src/core/error-registry.ts` with a fix contract): the lease's epoch moved.

`SingleFlightKey` is `{ source_id: String, slug: String }` (the same exact-source key `lockPageKeys` takes today).

- **I-1.v2 (2026-11-25, additive).** `TxnOptions` gains three fields. It derives `Default`, so every existing caller
  is unchanged:
  - `read_only: bool` (default false): every write in the transaction refuses `read_only_transaction`.
  - `retry_keys: Vec<Vec<u8>>` (default empty; optimistic mode): keys an earlier run of this transaction lost a
    conflict on. The rerun queues for them and holds them until it ends.
  - `age: Option<u64>` (default `None`; optimistic mode): the single-flight age from `Store::transaction_age`, so a
    rerun keeps its place under wait-die. `None` takes a fresh age.

### I-2. Commit position and read token

```rust
#[derive(Copy, Clone, Eq, PartialEq, Ord, PartialOrd)]
pub struct CommitPosition { pub sequence: u64, pub index: u32 }  // ordered by (sequence, index)
```
- Single-writer store: `index` is always 0. Optimistic store: `index` is the transaction's place in its group commit.
- JSON form everywhere (napi, wire, receipts): `{ "sequence": <number>, "index": <number> }`.
- Read token (wire, I-7): the string `cp1:<sequence>.<index>`. A read with `min_position` waits until the published
  position is at or past it, bounded by the call deadline, else ends `timeout` reason `position_not_reached`.
- Nothing in today's CLI, JSON or MCP output shows a position. Adding it to any agent-visible output needs a
  separate maintainer yes.

### I-3. Write origin

```rust
pub struct WriteOrigin { pub host_id: String, pub incarnation: String, pub writer_id: String }
```
- `host_id`: the existing machine UUID from `host.json` (`src/core/persistence/identity.ts` `localHostId`, per engine
  `hostIdFor`). Never a hostname.
- `incarnation`: a fresh UUID v7 per engine open (or per server connection, I-7).
- `writer_id`: `<principal_kind>:<principal_id>` as the journal already keys it.
- Journal rows store `admitter_host_id` (existing column) and `extra.admitter_incarnation`, `extra.writer_id`.

### I-4. Commit record (store format)

- Key: tag byte `b'2'` (reserved now in `rust/crates/gbrain-store/src/keys.rs`), then `sequence` u64 BE, then `index`
  u32 BE. Value: `[version u8 = 1][origin: 3 length-prefixed UTF-8 strings][write_ids: u32 count, each length-prefixed]
  [ops: u32 count, each: op u8 (1 put, 2 delete, 3 add_i64, 4 raise_counter), key length-prefixed bytes, operand
  length-prefixed bytes (the full value for put, never a reference)]`.
- Written in the same redb write transaction as the records, on BOTH the single-writer and optimistic stores
 . Log-maintenance writes are not logged.
- A brain that has ever been opened with the log on carries `FORMAT.log = { "since": <position> }` and the next format
  number (claimed in `rust/docs/store/format.md` before any branch writes it). An older build refuses it with
  `format_unknown`. A writable open of a log-stamped brain with the log off refuses (never writes unlogged).
- Read API: `Store::read_commit_log(after: Option<CommitPosition>, max: usize) -> Result<LogPage>`, where `LogPage` is
  `{ records, oldest_retained, newest, snapshot_required: bool }`, all from one snapshot. Retention cap 64 MiB default.
- **I-4.v2 (2026-11-25, replaces the v1 record layout).** Each commit record carries its commit time. Value layout:
  `[version u8 = 2]` `[host_id]` `[incarnation]` `[writer_id]` (each a u32 big-endian length, then UTF-8 bytes)
  `[commit_time i64 big-endian, signed, microseconds since the Unix epoch, UTC]` `[write_ids: u32 BE count, each
  length-prefixed]` `[ops: u32 BE count, each: op u8, key length-prefixed, operand length-prefixed]`. Ops and operands
  are unchanged from v1.
  - `commit_time` strictly increases in commit-position order across the whole log, single-writer and optimistic
    stores alike (each transaction in one group commit gets its own time): it is the larger of the store clock and the
    previous commit's time plus 1 microsecond. The same commit writes the same value to the meta key `M\0ctime`, which
    `Store::last_commit_time()` reads and which is the floor at open.
  - `M\0ctime` is written only while the multi-user switch (I-0) is on, with the log on or off. With the switch off it
    is never written, so records stay byte-identical to the base.
  - Version 1 was never written outside test stores, so it is retired, not read: a v2 reader refuses a version-1
    record, and any version other than 2, with `format_unknown` (an unknown version is not corruption, so not
    `store_corrupt`). The log format number (`format::LOG_FORMAT_VERSION`) does not change, because no build that
    writes v1 records has shipped. A build that only knows v1 refuses a v2 record the same way and never guesses
    offsets.
  - JSON form, wherever a record is decoded (wire, tests): adds `"commit_time_us": <integer>`; microseconds fit in a
    JavaScript number until the year 2255. A wire frame that ships raw record bytes ships them unchanged.
  - Order rules: fact order and every "what happened first" rule use the commit position `(sequence, index)`, never
    `commit_time`. `commit_time` is the strictly rising time and sets the clock floor. A server that takes over as
    primary starts its clock floor at the larger of its own `M\0ctime` and the last applied record's `commit_time`.
  - **I-4.v2.1 (2026-11-25), row times.** A row's `created_at`, and every other time written into a row value, is the
    transaction's clock time (as Postgres `now()`, the parity reference), taken while the transaction body runs and
    never below the clock floor at open, including after a promotion. It is not the commit time: a row value is
    encoded before the pipeline picks the commit order, so a later commit can carry an earlier `created_at`. Commit
    order is the commit position; no multi-user reader, listing or check orders by `created_at` to mean commit order.
    Tests: every row time written after open is at or above the floor taken at open, including on a store promoted
    from the log; the test that expected `created_at` to follow commit order stays ignored with a reason that names
    this rule.

### I-5. Leases

```rust
pub struct LeaseToken { pub name: String, pub epoch: u64, pub token: String }   // token is a UUID v7
impl Store {
    pub fn acquire_lease(&self, name: &str, holder: &WriteOrigin, ttl_ms: u64) -> Result<Option<LeaseToken>>;
    pub fn renew_lease(&self, token: &LeaseToken, ttl_ms: u64) -> Result<()>;   // lease_lost if the epoch moved
    pub fn release_lease(&self, token: &LeaseToken) -> Result<()>;
}
```
- Every takeover increments `epoch`. Expiry uses the time of the process that runs the store (one server = one clock);
  a client's clock is never used. `assert_lease` inside a transaction adds the lease row to the read set, so a write by
  a stale holder fails at commit even if it started before the takeover.
- Job claims, effect claims and write claims keep their current token fields and add `epoch`.

- **I-5, managed mode (lane LM slice 3, 2026-11-25; closes the 2026-11-25 managed mode limit).** On a multi-user Rust store,
  managed mode's locks (`withTopologyLocks`, the worktree lock of every publication, effect, recovery, transfer and
  lifecycle step, and the refresh lock) are I-5 leases plus the owner host's native file lock, in one double guard:
  `managed:topology:<brain_id>`, `managed:worktree:<worktree_id>` and `managed:refresh:<worktree_id>` (60 s, renewed every
  10 s while held), the lease first and the native lock second, released in reverse
  (`src/core/persistence/managed-lock.ts`). The lease fences store writes across hosts and processes; the native lock stays
  because a lease cannot stop a paused process from touching files it already holds a path to, so a paused writer still
  blocks a same-host successor's file work until it exits. A checkout lives on its owner host and is never replicated. The
  holder of a lease is the operation's own process registration (`process:<host>:<pid>:<nonce>`, taken before the first
  managed lock, never another process's token); an operation holds an immutable record of its host fence and its managed
  tokens, and every protected write transaction asserts those exact tokens inside the writing transaction
  (`managed-operations.ts`), so old work never borrows a replacement epoch. Claims carry epochs in `~L 0x05` side records
  (group followers, coalesced Git effects, refresh rows and managed sync checkpoints join the job, write, effect, drain-lease
  and cycle-lock families). PGLite, Postgres and a single-host Rust store keep the native locks and are unchanged.
  The expiry window (what this does and does not guarantee): the store checks a lease's expiry when `assert` runs inside
  the writing transaction, not at commit. A writer that asserted a live lease can still commit after the lease's expiry
  time while nobody has taken the lease over. A takeover that commits between the assert and the commit puts the lease row
  in the transaction's read set and refuses the commit (`write_conflict`; the retry refuses `lease_lost`): a multi-user
  store runs explicit transactions optimistically, so the takeover lands and the late transaction keeps nothing.
  That late commit is safe: no other holder exists, and the owner host's native lock still excludes a same-host successor
  from the checkout files. Takeover fencing and expiry at commit are different properties; only the first is provided.
  Waiting for a managed lease polls `acquire` within the caller's own deadline and ends with the caller's existing busy
  answer (`write_pending`, `writer_lock_unavailable`). Inside the store, the key locks (`KeyLocks`, `occ_kv.rs`) and the
  single-flight table (`SingleFlight`, `transactions.rs`) serve waiters for one page key in arrival order; a lease waiter
  polls and has no place in that order. Fairness for a background writer (the effect worker) comes from the native layer,
  which stays: its waiter marker orders writers of one host. Across hosts there is no such priority yet.

- **I-5, cycle lock fence (2026-11-25).** On a multi-user store the cycle lock carries the host fence (the I-5 epoch
  and token), so a host that lost its lease cannot run a cycle. Under optimistic transactions an old-epoch commit is
  refused at commit; under the single writer the takeover waits for the open transaction, then the old token is
  refused with `epoch_moved`. Multi-user mode uses optimistic transactions, so the commit-time refusal must hold
  there. With the multi-user switch off, the cycle lock is unchanged.

- **I-5, host fence table (2026-11-26).** Every store member that takes, renews, reclaims or releases a claim or a
  lease on a multi-user store, the fence it carries, the test that proves a stale-epoch holder is refused at commit,
  and its owner. "I-5 fence" means the host registration's `LeaseToken` (name, epoch, token) checked inside the
  writing transaction (`fence.rs`: `begin`, then `claim_taken` / `claim_held` / `claim_ended` on the `~L 0x05` claim
  epoch). With no fence, a multi-user store takes an implicit lease for the claim. With the switch off, no member
  writes a lease record. Tests are in `rust/crates/gbrain-store/` unless a path says otherwise.

  | Member (Rust) | Fence | Stale-epoch test (refused at commit, nothing changes) | Owner |
  |---|---|---|---|
  | `acquire_lease`, `renew_lease`, `release_lease`, `take_over_lease`, `assert_lease` | the lease itself (epoch + token; takeover CAS on the epoch) | `src/leases_tests.rs`: `a_takeover_raises_the_epoch_and_the_old_token_loses_renew_assert_and_release`, `a_paused_holder_cannot_commit_protected_data_after_a_takeover`, `the_lease_read_is_in_the_transaction_s_read_set_and_the_commit_checks_it_again`, `a_proven_dead_holder_s_live_lease_is_taken_over_only_at_the_epoch_proved` | L5 |
  | write claims: `stamp_write_claim`, `renew_write_claim`, `release_unpublished_claim`, `expire_stale_write_claims`, `select_claimable_write`, completion and publication steps | I-5 fence | `tests/fences.rs`: `c06_a_paused_claimant_cannot_publish_after_its_host_lease_was_taken_over`, `g8_a_stale_owner_or_a_moved_recovery_cannot_use_the_recovery_transition`; `tests/implicit_leases.rs`: `a_fenced_caller_with_a_stale_epoch_or_a_foreign_token_still_refuses` | L5 |
  | job claims: `claim_next_job`, `renew_job_lease_fenced`, the job finishes, `delay_held_claim_fenced`, `release_watchdog_claim_fenced`, job progress | I-5 fence | `tests/fences.rs`: `a_job_finish_under_a_lease_that_was_taken_over_refuses_and_leaves_the_job_alone`, `c05_an_expired_job_claim_is_reclaimed_once_and_the_old_holder_cannot_renew`, `the_job_hand_backs_end_the_claim_under_its_fence_and_refuse_a_stale_one`; `tests/fences_jobs.rs`: `g1_job_progress_tokens_and_inbox_reads_carry_the_host_fence` | L5 |
  | job reclaim and sweeps: `reclaim_stalled_jobs_fenced`, `kill_timed_out_jobs_fenced`, `kill_wall_clock_jobs_fenced` | I-5 fence (the sweeper's) | `tests/fences_jobs.rs`: `g7_timeout_sweeps_carry_the_fence_and_clear_the_claim_epoch`, `g7_wall_clock_sweep_carries_the_fence_and_clears_the_claim_epoch` | L5 |
  | effect claims: `stamp_effect_claim`, `settle_effect`, renew/advance/complete/retry/park/fail, `lock_effect_claim_row_claimed` | I-5 fence | `tests/fences.rs`: `c07_an_effect_is_claimed_once_and_a_rerun_by_the_new_owner_leaves_one_row`, `an_effect_install_reads_its_claim_under_the_host_fence_and_the_claim_epoch` | L5 |
  | `claim_coalesced_git_effects` | fenced on `rust-engine/managed-on-rust-3` (960b289807, `persistence/claim_fence_tests.rs`), not yet on multiuser | LM's | LM |
  | cycle lock: `acquire_cycle_lock`, `refresh_cycle_lock`, `release_cycle_lock`, `delete_cycle_lock`, `delete_cycle_lock_if_stale`, `assert_cycle_lease_fenced` | I-5 fence (release needs the claim epoch; the operator delete does not) | `tests/fences.rs`: `a_cycle_lock_holder_whose_host_lease_was_taken_over_cannot_refresh_or_release_it`; `tests/fences_jobs.rs`: `g3_a_cycle_lock_release_needs_the_claim_epoch_but_the_operator_delete_does_not`; `test/rust-multiuser-cycle-lock-fence.test.ts` | L5 |
  | drain lease: `write_drain_lease_holder_fenced`, `refresh_drain_lease_holder_fenced`, `release_drain_lease_holder_fenced` | I-5 fence | `tests/fences.rs`: `the_drain_lease_holder_writes_refreshes_and_releases_under_its_fence`; `tests/fences_jobs.rs`: `g5_a_delayed_drain_beacon_write_cannot_replace_the_successors_beacon` | L5 |
  | consumer rows: `renew_consumer_row` | I-5 fence (the heartbeat passes the registration) | `tests/fences.rs`: `census_a_consumer_row_renewal_under_a_taken_over_host_lease_is_refused`; `test/rust-multiuser-cycle-lock-fence.test.ts` (the heartbeat) | L5 |
  | consumer rows: `delete_consumer_row` | none: it deletes only the caller's own row | n/a | L5 |
  | worktree heartbeats and bindings: `stamp_worktree_heartbeats`, `release_worktree_bindings` | none on multiuser | LM's (worktree-bound persistence) | LM |
  | lock-skip capability asserts: `claimCoalescedGitEffects`, `lockHeldConcept`, `lockLiveConceptMembers`, `topologyStore` | not a lease | L0's | L0 |

  Lease families that kept their own token and TTL now carry the I-5 fence too (2026-11-26 follow-up, owner L5). Each
  TypeScript caller passes the registration (`fenceOpts`), so a stale host is refused on every path, also the paths
  that run outside a fenced claim. Each fix is fail-first in its own commit. Rust tests are in
  `tests/lease_fences.rs` unless named otherwise; the caller tests are in `test/rust-multiuser-lease-fences.test.ts`.

  | # | Member (Rust) | Fence | Stale-host test (refused at commit, nothing changes) | Caller that carries it |
  |---|---|---|---|---|
  | 1 | `write_notifier_state`, `write_notifier_coverage` | the notifier's own lease (host, owner, fence), read only on a multi-user store; its claim already refused a stale owner (`test/engine-parity/notifier.test.ts`, the `stale` case) | `lf1_a_notifier_that_lost_its_lease_cannot_write_its_state_or_coverage`, `lf1_with_the_mode_off_a_notifier_write_does_not_read_the_lease` | `commit-notifier.ts` sends the lease it holds |
  | 2 | `claim_housekeeping_turn`, `complete_housekeeping_turn` | I-5 fence | `lf2_a_stale_host_cannot_claim_or_complete_a_housekeeping_turn` | `persistence/housekeeping-turn.ts` |
  | 3 | `renew_private_queue_lease_fenced` | I-5 fence | `lf3_a_stale_host_cannot_renew_a_private_queue_lease` | `MinionQueue.renewPrivateQueueLease` |
  | 4 | `claim_/renew_/release_segmented_projection_claim_fenced` | I-5 fence | `src/persistence/projection_queue.rs`: `lf4_a_stale_host_cannot_claim_renew_or_release_a_segmented_projection` | `page-body/projection.ts` (claim, the renewal in the sealing transaction, release) |
  | 5 | `renew_/release_deferred_replacement_claim_fenced` | I-5 fence | `src/persistence/projection_queue.rs`: `lf5_a_stale_host_cannot_renew_or_release_a_deferred_replacement_claim` | `page-state/projections.ts` (`continueDeferredProjectionStep`, `continueDeferredProjection`) |
  | 6 | `claim_wake_watch_fenced`, `settle_wake_watch`, `claim_wake_forgets`, `settle_wake_forget` | I-5 fence | `lf6_a_stale_host_cannot_claim_or_settle_a_wake_watch_or_forget` | `wakeshift/drain.ts` |
  | 7 | `take_/renew_/release_page_embedding_lease` | I-5 fence, taken once per lease | `tests/fences_jobs.rs`: `lf7_a_stale_host_cannot_take_renew_or_release_a_page_embedding_lease` | `page-embedding-lease.ts` `acquirePageEmbeddingLease` |

  With no host registered (a one-shot command) these members are unchanged: the fence is the registration's, and
  an unregistered process has none. With the switch off no caller sends one.

  The member list of both tables lives once, in `src/core/persistence/fenced-members.ts`. Two readers use it:
  - The caller census (`test/rust-multiuser-lease-fence-callers-inventory.test.ts`) fails when a call under `src/`
    sends no fence and has no reasoned allow-list entry.
  - The Rust engine's member dispatch (`src/core/rust-engine/fence-dispatch.ts`) refuses `host_fence_required`, before
    the store runs, when a process that holds a host registration calls one of these members with no fence. The store
    alone cannot tell such a call from a one-shot command, so the refusal stops a caller that forgot `fenceOpts`.
  The dispatch does not refuse these calls:
  - a call on a claim or handle taken before the registration: `takenFenceOpts` / `boundFenceOpts` give it the
    `TAKEN_UNFENCED` mark, a symbol key that no store, SQL engine or socket sees;
  - a client's call the owner runs for it over the owner socket (`runAsOwnerClientCall`);
  - the notifier's state and coverage writes, whose fence is the notifier's own lease. That lease is itself host-fenced:
    `claimNotifierLease` (take and renew) is in the list as `notifier_lease_claim`, so a stale host can neither keep nor
    retake it (`lf1_a_stale_host_cannot_renew_or_retake_the_notifier_lease`);
  - any call with the switch off.
  Tests: `test/rust-multiuser-fence-dispatch.test.ts`.

  These have no lease, so they are not in the table: `claim_take_proposal` (a state change with `acted_by`),
  `claim_file_page` (file ownership), `write_source_sync_heartbeat` (a timestamp), and the budget and spend
  reservations (accounting).

### I-6. Scope (per-user access)

```rust
pub struct Scope { /* private fields */ }
impl Scope {
    pub fn from_principal(store: &Store, principal: &AuthenticatedPrincipal) -> Result<Scope>; // only constructor on the server path
    pub fn trusted_local(access_record: &AccessRecord) -> Scope;                                // today's behavior, embedded only
}
```
- `AuthenticatedPrincipal` is built only by the server's hello handler (I-7) from a verified token in the existing
  `access_tokens` / `client_grants` families. napi exposes a `ScopeHandle` (u64) minted by the store; TypeScript can
  pass it along but cannot build a Scope from parts.
- With I-0 off, every entry point uses `Scope::trusted_local` built from today's access record: byte-identical.
- Store entry points take `&Scope` as a new first argument through a wrapper layer; until
  the scope work lands, callers use `Scope::trusted_local` (that is the stub).
- "Not found" and "not visible to you" return the same error.

#### Session contract for the server (as built on `rust-engine/mu-access`)

The hello handler (lane L3) opens one session per authenticated connection and runs every call of that connection
through it. TypeScript entry: `openPrincipalSession(store, bearer)` in `src/core/rust-engine/principal-session.ts`;
store side: `Store::authenticate_bearer`, `Scope::from_principal` and `Scope::revalidate` in
`rust/crates/gbrain-store/src/scope.rs`; napi: `mintScope`, `checkScope`, `scopeGrant`, `releaseScope`
(`rust/crates/gbrain-napi/src/families/access_scope.rs`).

1. **Hello.** Pass the hello's `auth.token` to `openPrincipalSession(store, token)`. The store hashes it and looks it up
   in its own `access_tokens` records; nothing else the client sent reaches the session. The session exists only on a
   store in multi-user mode (I-0.v2); with the mode off it refuses.
2. **Member gate (fail closed).** A session opens only for a live token bound to an enabled member of a brain whose
   config `access.owner_member` names a live member. Every other credential (unknown, revoked, empty, unbound, a
   disabled or removed member's, or any token on a brain with no owner member) refuses with one `permission_denied` and
   one message, so the refusal does not say which case it hit. Only the brain host's own server opens sessions for
   members other than the owner; the served wire and fronts with no store keep the owner gate until all three
   pre-conditions under M2 hold (ruling A1, 2026-11-25, narrowed 2026-11-28; the 2026-12-01 ruling keeps member keys
   off the served wire).
3. **Handle.** The session holds a store-minted handle (a decimal string). There is no call that builds a scope from
   parts. A handle is tied to the store that minted it: after a close or a reopen every older handle refuses. One
   `Brain` handle keeps at most 4096 sessions; a mint past that refuses.
4. **Every call.** Call `session.admit(member)` before the member runs. It has the store re-read the token (still live,
   same grant revision, same member), the member (still enabled) and `access.owner_member` (unchanged); any change
   refuses this call and kills the session, so a revoke or narrowing committed between two calls takes effect on the
   next one. It also refuses a write member (anything not in `OWNER_IPC_REMOTE_READS` or the local-only reads, unknown
   members included) when the grant has no `write` scope.
5. **Grant.** Build the call's `AuthInfo` from `session.grant` (the store-verified token row read through
   `grantFromTokenRow`, the model the HTTP transport uses), never from the client's frame. The operation layer's scope,
   source and operation checks then apply as they do over HTTP.
6. **Remote flag.** The principal is a remote caller. Pass `principalRemote: true` to `ownerRemoteRefusal` (groundwork K,
   `src/core/rust-engine/owner-ipc/remote-check.ts`); a frame that marks itself local on such a connection refuses.
7. **Close.** Call `session.release()` when the connection closes.
8. **Run.** `session.run(member, { readOnly, privateReadableSources, privateFactSources }, fn)` does step 4, then runs
   the call under the caller record the store builds for the principal (`scopeCallerRecord`,
   `rust/crates/gbrain-store/src/access_record.rs`: the remote read policy, the token's live member and groups, owner,
   lineage, folder-rule access, labelled-only and audience members) and in server mode, where every privacy policy is
   the store's derivation of that record (`access_derive.rs`). A caller record the client set, and the TypeScript
   rendering, never apply; a policy the store does not model refuses. The private sources come from `session.grant`.
   The owner-only form (audit row A12) is the store's too: the schema version that picks it (closed before v320, the
   lineage function since) is the one in the record the store built, never the version the TypeScript engine scope
   recorded.
   The store builds that record from the member the session opened for, not from the token's binding as it reads at
   that moment. When the token is bound to another member by then (a rebind writes the binding, not the grant, so the
   revision check in step 4 does not see it), the record build refuses `permission_denied` and nothing is read as the
   new member (`Store::scope_caller_record`). A call refused there gives its session's handle back to the store at
   once, so refused calls never use up the 4096 sessions of step 3.

**HTTP fronts.** `gbrain serve --http` gates every request on a multi-user brain whatever process holds the
store (`withHttpPrincipalSession`, `src/core/rust-engine/served/http-session.ts`): the owning process opens a principal session
per request, which admits a key bound to any enabled member (step 2). It refuses a call whose key was rescoped or
rebound to another member after the request's bearer check (`permission_denied`, `grant_moved`), and refuses a
request that names another person, audience, guest or room in a header (an empty one included), its arguments or its
request `_meta` (`session_identity_header`, `session_identity_argument`). A member's read is
logged for `gbrain access who-read`; the owner's is not. A served client and an owner client on the brain host (a second server that reaches the owning process)
admit only the owner's own legacy access token, bound to `access.owner_member` (read through `readOwnerMemberId`; a fault reading it refuses with that
fault), and re-read its row from the owner's store on every call: a key revoked, rebound or rescoped since the request's bearer check is refused, and an OAuth bearer
never gets in. They refuse every other key with `permission_denied` before the operation runs. MCP `resources/list` and `resources/read` take the same gate as a tool call on every
HTTP front (the stdio server is the trusted local pipe and has none). An owner client gates only when
the owner's hello says its store is multi-user (`RustEngine.ownerStoreMultiuser`), never on its own environment switch. A request that arrives while the owning process takes the brain over
waits for the store, then takes the same gate. On an owner client the owner's identity, audience and room headers are
applied as the owner's own narrowing; the owning process refuses them.

The session does not yet admit member keys on the served wire or on a front with no store (ruling A1), and does not
carry a session across a reconnect (a reconnect opens a new session). An owner's read-only call carries member lineage, which the store serves
as the owner read rule (the opt-in `access.owner_reads_restricted` off, no audience members); with the opt-in on, or
with audience members, it still refuses typed (fail closed).

### I-7. Wire protocol v3 (grown from owner socket v2, `src/core/rust-engine/owner-ipc/protocol.ts`)

- Hello: `{ t: 'hello', v: 3, caps: string[], auth?: { scheme: 'bearer', token: string } }`. A v2 peer keeps v2.
  Server caps: `request_ids`, `positions`, `whole_ops`, `binary_tail`, `remote_check`.
- Framing on TCP: `u32 BE length` + JSON header + optional binary tail (header field `tail_len`). Unix socket keeps
  JSON lines unless both sides list `binary_tail`. TLS on TCP is required; plain TCP only on loopback.
- `call` and `fn` frames add `req` (UUID v7, unique per request across clients, reused on retry), `min_position`
  (I-2 token), `remote: boolean` (the client's `callerIsRemote` result; the server re-derives it from the
  authenticated principal and refuses on mismatch). Results add `position` for writes.
- Retry: a client that lost an answer re-sends the same `req`; the server returns the stored outcome when the write
  is journaled under the same principal, else `outcome_unknown` with the existing confirming-read rules. Non-idempotent
  member calls are never replayed automatically.
- `owner_busy` stays; the client retries it within the caller's deadline (decision R default), so a caller sees only
  `timeout` at its own deadline.
- Unknown top-level frame fields are ignored by v2 and v3 decoders; unknown value tags refuse.

### I-8. Capability names (`src/core/engine-capabilities.ts`)

`serialized_transactions` (Rust reports it while explicit transactions run Serialized), `multi_writer` (Rust
reports it only when I-0 is on and optimistic explicit transactions are active; the parity harness uses the same
name), `commit_log` (when the log is on), `served` (the engine is a client of a server). PGLite and Postgres:
`multi_writer` yes (Postgres), no (PGLite); the others no.

- **I-8.v2 (2026-11-25).** `multi_writer` lives in a separate list, `MULTIUSER_CAPABILITIES` in
  `src/core/engine-capabilities.ts`, reported only while the multi-user switch (I-0) is on. With the switch off,
  every engine's capability set and the error catalogue that lists `ENGINE_CAPABILITIES` stay exactly as they are.
  With it on, Postgres reports `multi_writer`, PGLite does not, and Rust does while its optimistic explicit
  transactions are on. The parity harness reads the same list.

### Interface facts ruled on 2026-11-25

These answer questions raised while building the leases (I-5) and the switch (I-0) and are part of the contracts above.

1. **Clock (I-5).** Times written by the store follow one rule: never below the last committed time seen at open,
   and never backwards on one server. Lease and claim times (`acquired_at`, `renewed_at`, `expires_at`) are the
   writing transaction's clock time under I-4.v2.1: written inside the transaction from the store's own clock
   (`Env::clock_micros`, the floored clock in multi-user mode), never below the floor, never from the commit
   pipeline's `on_accept(commit_time)` hook and never from a caller's clock. The claim-epoch side records hold no
   time. Fencing is decided by epoch and token through the transaction's read set, never by time order.
2. **Switch (I-0).** The config half of the switch is the row `engine.rust.multiuser` in the brain's own config
   table, read by the store at open, so each brain resolves its own mode. The environment half is
   `GBRAIN_RUST_MULTIUSER=1`. Both are resolved in `src/core/rust-engine/multiuser-switch.ts`; the store's decision
   comes back in the open info and is the one answer every caller uses. I-0.v2: sub-switches follow that resolved answer,
   not the environment variable alone, so a brain switched on by its config row gets its sub-switches too.
3. **Write origin (I-3).** `WriteOrigin` lives in `rust/crates/gbrain-store/src/write_origin.rs`; the journal and
   the commit record reuse it.
4. **Lease keys (I-5).** Leases take the two-byte family tag `~L` (`keys::LEASES`, `family_tag(b'L')`), with a row in
   the tag registry (`docs/designs/RUST_ENGINE_INTERFACES.md`). The commit record (I-4) keeps the one-byte tag `2`,
   which also needs its registry row before it is written.
5. **Lease checks in a transaction (I-1, I-5).** `Transaction::assert_lease` delegates to `Store::assert_lease`; the
   check reads the lease row inside the transaction, so it is in the read set and checked again at commit.
   Both ways are tested: on the optimistic path, the read set refuses the commit after a takeover; an exclusive
   transaction sees its own consistent view.
6. **Expired leases (I-5).** An expired lease cannot be renewed: `renew_lease` on it ends `lease_lost`. The holder
   takes the lease again with `acquire_lease`, which gives a new epoch. So a machine that comes back after a
   partition is refused for any work it started under the old epoch, even if no other machine took the lease
   meanwhile.
7. **Calls with no fence (I-5).** A protected call (a job, write-claim, effect, drain-lease or cycle-lock write) with no
   fence is not refused for lacking one: a single host that never registered a lease (a one-shot command, a cycle lock
   taken outside a consumer, a served caller) works as it does with the switch off. With a fence the lease must be held
   now, as above. With none, on a multi-user store: the entry check passes and writes nothing; a claim it takes gets an
   implicit lease in the same write (`implicit:<family byte as 2 hex digits>:<claim id>`, epoch one past the name's last, a
   UUID v7 token, holder origin `unregistered`, a time to live equal to the claim's own lease or 60 s) and the claim's
   epoch record names it; a finish of a claim whose epoch record names a registered (not implicit) lease that is live now
   refuses `lease_lost` with reason `held_by_another` and writes nothing; any other unfenced finish goes on to the
   member's own token check. A fenced finish of a claim taken implicitly or under another epoch still refuses
   `claim_epoch_mismatch`. The reason `fence_missing` is retired: nothing emits it, and the error registry keeps it as a
   tombstone because a receipt may hold it.

### Rule for multi-user code paths: rerun-safe callbacks

In multi-user mode a transaction can run again after it loses a commit, so its callback can run more than once.
A callback must keep no counter, flag, cache entry or staging file outside the transaction; everything it changes
must be inside the transaction or derived again on each run. Multi-user mode is not called safe on a path until the
callback audit covers that path. Status on 2026-11-25: 12 callers fixed; 58 flagged callbacks not audited yet
(14 on paths the Rust engine cannot run yet, 44 not read).

## Audit: landed choices that are costly to undo

The plan's rule (D19, D20, D22): the store core must not depend on the single-writer, one-owner-process
setup. Each row below is a landed choice that does depend on it, or that a server cannot trust. "Both"
means master `93ac9b205a` and trunk `3e79ea5896` have it. Master has an earlier, smaller
`store-members/` layer, no `owned-brains.ts` and store format 7 instead of 8; rows that cite a
`store-members/` file are at trunk. Cost to undo: S is a day or less, M is a planned
change across several files, L is a protocol, storage or format change.

Nothing here is a bug today. Every row is safe in the embedded phase, because one process owns the
brain and explicit transactions hold the whole writer. The rows say what breaks when that stops being
true, and what is cheap to do before more code depends on it.

### Store core (`rust/crates/gbrain-store`)

| # | Where | What it assumes | Cost to undo later | Cheap fix now |
|---|---|---|---|---|
| A1 | Lock skips in 58 places on trunk (33 TypeScript, 25 Rust; list in "Appendix: lock skips that rely on one writer"), plus `src/commands/agent-register.ts:546` on the unmerged branch `rust-engine/client-grant-write-rust` (`9725bb8c89`), which skips the per-name advisory lock on Rust, guarded by a two-register pin (`test/engine-parity/oauth-clients.test.ts:457` on that branch) | A Postgres or PGLite lock (`FOR UPDATE`, `FOR SHARE`, an advisory lock, `SKIP LOCKED`) is a no-op on Rust because an explicit transaction holds the store's whole writer (`transactions.rs:571` -> `occ_kv.rs:646-661`). This stays true with `GBRAIN_RUST_CONCURRENT_WRITES=1`, because explicit transactions stay exclusive there too. It stops being true the day explicit transactions become optimistic (M3) or a second pipeline exists. The skips are silent: nothing fails if the assumption goes. | L. Each site needs its own typed guarantee from the D20 table (compare-and-set, `single_flight`, a read-set entry). The count grows with every branch that serves a locking member. | One engine capability, `serialized_transactions`, that Rust reports today. Every skip checks it instead of `lacksRawSql` or nothing, so an engine mode without it refuses `engine_capability_missing` instead of racing. Same branch taken today, so parity holds (groundwork item G1). |
| A2 | `transactions.rs:564-588` (`begin_transaction` takes `begin_write_exclusive`), `occ_kv.rs:31-36`, `:645-675`; no deadline anywhere in `transactions.rs` | An explicit transaction stops every other commit in the brain until it ends, and a stuck caller stops the brain. | M. Optimistic explicit transactions need savepoint layers that record read sets, and callers that can take a typed conflict. | A wrapper deadline that rolls a stuck transaction back (bounded wait, as D20 requires). Behind a flag until measured (G10). |
| A3 | `transactions.rs:32-37` (page-key locks held in memory), `pages.rs:1626` (`lockPageKeys`: "one process owns the brain") | `lockPageKeys` holds keys only in this process and is safe only because the transaction holds the writer. | M. Becomes `single_flight(keys)` plus compare-and-set on the row revision. | None now; the `w` tag is already reserved for a lock queue that outlives a transaction. |
| A4 | `occ_kv.rs:347`, `:928-960`, `:477-493` (id sequences cached in memory, folded back at commit) | One allocator per record file. Two processes opening one file would hand out the same ids. Today the redb file lock stops a second opener. | M. Every row carries these ids. A second allocator needs id ranges leased per process or ids drawn inside the commit. | None now. Record it as a dependency on A5, not as safe. In M1 to M3 all writers go through one server, so one allocator stays correct. In multi-user mode the record file now keeps a durable id reservation per sequence (`id_reservations` in `redb_kv.rs`), so ids handed out before a crash are never handed out again. That reservation is per file, not a lease per process. |
| A5 | `redb_kv.rs:31-35`, `:77-80` (`DatabaseAlreadyOpen` -> `store_locked`) | One process holds the record file. This is the only hard process barrier. | L if several processes must open the files (not planned: the prior-art map rules it out). | None. The design keeps it: other processes reach the brain through the owner, later the server. |
| A6 | `occ_kv.rs:442`, `:502` (one sequence for every transaction in a batch); `kv.rs:33-35` | The commit sequence orders batches. A follower or a read-your-writes token cannot name one write. | M once callers depend on the batch number. Cheap now: no caller reads it (`src/core/rust-engine.ts:473` drops it). | Return `(sequence, index in batch)` from commit. Nothing reads it yet, so output is unchanged (part of G5). |
| A7 | `journal.rs:5` ("One process owns the brain"), `journal.rs:20-22` (leases, claims and recovery records not ported), `RequestRecord` (`journal.rs:202-238`) | The native write journal has no origin (machine, process) and no claim or lease model. The TypeScript path stores `admitter_host_id` and `consumer_host_id` in `extra` (`persistence.rs:769`, `:887`, `:1019`, `:1180`) as the caller gives them; the native path leaves them null. | S for an added field (serde default); M if the server must check it. | Stamp `admitter_host_id` on native requests from the caller's host id, behind a flag (G4). |
| A8 | `persistence/notifier.rs:282-294` (lease expiry on the local clock, `pid` stored); `jobs/wake.rs:1041-1046`; `persistence.rs:982-988` (`claim_expires_at`) | One clock for every claimant, and a `pid` means something only on the machine that wrote it. | M. Lease rows store absolute instants. | None now. With one server, server time is the only clock; keep `pid` as diagnostic text. |
| A9 | `occ_kv.rs:209-262` (`KeyLocks::acquire` waits on a `Condvar` with no timeout) | A retried transaction can wait forever for a hot key. Only on the opt-in optimistic store. | S. | `wait_timeout` on the caller's deadline, ending `timeout` (G10). Off-path by default: the optimistic store is opt-in. |
| A10 | `keyword/vector_cache.rs:141-144` (`static CACHE: OnceLock<...>`, 64 MiB) | One cache per process, shared by every store in it. The plan forbids process-wide caches. | S. Keyed by exact input text, so results are correct across stores; only the memory bound is shared. | Move it onto `Store`, like the per-store `VectorCache` (`lib.rs:209-212`) (G12). |
| A11 | `keyword/index_build.rs:271`, `lib.rs:403-408`, `:428-434` | At most one builder runs per store, and only when the builder is enabled and the index needs a build (read-only opens never run one, `lib.rs:323`). Two writable openers that both needed a build would both run one (duplicate work, still correct under optimistic commits). | M. A lease would elect the builder. | None now. |
| A12 | `owner_only.rs:1-8`, `:44-52` (the TypeScript member picks `OwnerOnlyForm` and sends it) | The caller decides which owner-only form applies. The plan says the engine decides access. | M. | Derive the form in the store from the access record, with a parity run on both forms (part of G8). |
| A13 | `format.rs:50-58` (`FormatRecord`: no writer model, no log position) | A format says what the records are, not how they are written or where a log starts. | M for a new keyspace or field after more brains exist; each bump refuses older builds. | Reserve the next format number and one key tag for multi-writer metadata and the commit log in the format registry before another branch takes them (G5). |
| A14 | Comments that state the single-writer model as a fact: `journal.rs:5`, `pages.rs:1626`, `timeline/held.rs:9`, `takes/held.rs:9`, `trust/proposals.rs:22`, `mention_state.rs:13`, `facts/purge_writes.rs:17` | They describe today's mode as the only mode, so a reader of a future optimistic transaction trusts them. | S. | Reword to "while explicit transactions hold the writer (`serialized_transactions`)" (G12). |

### Binding and owner process (`gbrain-napi`, `src/core/rust-engine*`)

| # | Where | What it assumes | Cost to undo later | Cheap fix now |
|---|---|---|---|---|
| B1 | `src/core/rust-engine/store-members/page-visibility.ts:28-39`, `fact-visibility.ts:39-59`, `remote-floor.ts:17-29`, `private-provenance.ts:63-76`; applied in `page_visibility.rs:91-101`, `facts/privacy.rs:67-84` (trunk) | TypeScript renders the caller's privacy policy, including the caller's member and group identity (`facts/privacy.rs:73-84`), and the store applies it as given. The store receives these identity claims but does not authenticate where they came from or derive the full policy itself. A wrong policy gives a wrong answer. | L. Every visibility member would take an authenticated identity and derive the policy in the store. This is the largest M2 cost. | Design now (M2 "only the authentication boundary builds a scope"); no code before Dec 1. |
| B2 | `owner-ipc/client.ts:320-322`, `whole-op.ts:76-78`, `routes.ts:58` (`OWNER_IPC_REMOTE_READS` checked only in the client); the owner (`server.ts`) does not check | A remote caller's write is refused in the client process. A client that skips the check sends it, and the owner runs it with the owner's access. Safe today because the socket is private to one OS user: mode 0600 outside Windows (`server.ts:525`), plus a kernel peer-uid check on Linux x64 and arm64 and on macOS only (`server.ts:29-33`, `:367-373`); other Unix systems rely on the file modes, and a Windows named pipe gets no peer check. | M. A server must refuse on its side and know the caller type. | Owner-side check of the same allow-list for frames marked remote, behind a flag (G11). |
| B3 | `owner-ipc/server.ts:484-488`, `client.ts:353-354`, `protocol.ts` header ("the owner runs the call under it") | The access record in a frame is trusted as the CLI's own. | M. A server must check it against an authenticated user before `withCallerAccess` runs. | None now; M2 design. |
| B4 | `owner-ipc/client.ts:257`, `:324` (`nextId` counter per connection); `server.ts:376` (calls keyed per socket) | A call id is unique only on one connection. A reconnecting client cannot ask "did request R commit?". | M. Every pending map and cancel frame keys on the number. | An optional `req` UUID on `call` and `fn` frames, sent and logged only when a flag is on (G7). |
| B5 | `store-members/transactions.ts:44`, `store-members/write-context.ts:37`, `write_trust.rs:88-95` (principal and request id set by TypeScript on the transaction) | The store records who wrote a row but does not check that the principal may write. | M. | None now; the server sets the principal from the authenticated user. |
| B6 | `src/core/rust-engine.ts:105` (module `AsyncLocalStorage` for the transaction scope), `:167` (`_writer` gate), `:219-225` (`_takeOver`, one `_owner` field) | One engine object has one writer gate and one owner role. A server with many connections on one engine needs the gate per connection or in the store. | M. | None now. |
| B7 | `src/core/search/private-visibility.ts:864-865`, `:1176-1177` (module-level `Set`s for alias honoring and exposure) | One brain's setting applies to the whole process when no engine scope is active. | M. | Note it; a server build requires an engine scope on every read. |
| B8 | `src/core/persistence/consumer-election.ts:133` (`single_process_engine` for an engine that is not Postgres, beside a separate forced-consumer condition); Rust's typed heartbeat members are no-ops (`src/core/rust-engine/store-members/persistence.ts:323-332`); `engine-capabilities.ts:81` (`single_owner` tied to engine kind). PGLite-only branches a Rust brain does not take: `consumer-heartbeat.ts:155-158`, `persistence/journal.ts:1096-1098` (vacuum), `effect-journal.ts:266-269` (PGLite plus a held datastore lock) | Consumer election treats a one-process engine as the full consumer, and Rust keeps no heartbeat rows. True for a Rust owner today; a server with clients on several hosts needs real heartbeats. | M. | Replace the election branch and the heartbeat no-ops in M1; leave the PGLite-only branches alone. |
| B9 | `src/core/rust-engine/owned-brains.ts:15` (trunk only) | A module-level map of brains this process owns, read by swap readiness. | S. | None. |

### Already server-ready (keep)

Owner protocol version and hello refusal (`protocol.ts:44`, `server.ts:405-412`); duplicate call id refusal
(`server.ts:436-442`); deadlines, queued and running (`server.ts:489-506`); permits and bounds
(`server.ts:212-268`, `:447-449`, `:374`); retryable `owner_busy` (`routes.ts:246-257`); peer uid check on
Linux x64 and arm64 and macOS (`server.ts:29-33`, `:367-373`); `outcome_unknown` with confirming reads (`routes.ts:121-183`,
`confirming-reads.ts`); per-handle writer and bind guard (`store_bind.rs:50-82`); capabilities from the
member table (`store-capabilities.ts:41-54`); per-transaction snapshots (`occ_kv.rs:689-701`);
optimistic validation from a snapshot and a conflict index (`occ_kv.rs:279-299`, `:529-545`); one fsync
per batch (`occ_kv.rs:466-475`); `brain_id` compared with an existing `FORMAT` record on open (`lib.rs:296-300`, `:327-330`); fail-closed access
flag when a process cannot write the scan record (`access_flag.rs:93-96`).

### Not verified

Who mints effect and write-claim tokens and whether they are monotonic (`persistence/effect_worker.rs`,
`persistence.rs:1702` takes them from the caller); whether every native write path creates a journal
row; whether the napi build turns on the `fjall` bake-off feature; whether every owner-socket caller
sends an `access` record; the Windows named-pipe path.

## Groundwork we can ship sooner

**Landing rule.** Through Dec 1, the landings that matter are the trunk snapshots that carry the shadow
release (Nov 26) and the opt-in swap (Dec 1). No item below takes one of those slots. Each item is built
on its own branch, merges into `rust-engine/main` after the Dec 1 swap snapshot is on master (target
Dec 2), and rides the first snapshot after the swap. "Write now" means the work touches no file a swap
branch edits, so it can be written and reviewed now and merged without conflicts later. Items that
touch the commit pipeline, the owner socket, the write journal, the store members or the parity pins
must wait to merge, because those are the files the swap work changes every day.

Every item is off by default or changes no answer, and each says how that is proved: the parity suite
(PGLite, Postgres and Rust arms), the Rust tally pins (`test/engine-parity/rust-tally.tsv`) and the
CLI, JSON and MCP goldens unchanged at the merged head. Sizes are estimates in changed lines, code plus
tests.

Ranked by what it buys for the server phases per line and per unit of risk:

| Rank | Item | Kind | Size | Off path | Proof it changes nothing while off | Risk to Dec 1 | When |
|---|---|---|---|---|---|---|---|
| G1 | Lock skips fail closed. The Rust engine reports a new capability, `serialized_transactions` (true while explicit transactions hold the writer, in both store modes). Each lock skip in audit row A1 checks it; a Rust-side skip calls one store assertion. A guard counts the marked sites so a new skip must be marked. | dark code + guard | about 300 | No flag: the capability is always on today, so every skip takes today's branch. Without it a skip refuses `engine_capability_missing`, never races. | Same branch on every arm; parity suite, tally pins and goldens unchanged. A unit test removes the capability from a test engine and checks the refusal. | None if merged after the swap. Touches about 30 files that swap branches also touch, so it must not merge earlier. | Write Dec 1-2, merge Dec 2-3. |
| G2 | Multi-writer conformance suite against the engine interface (details in "Tests to write now"). | tests | about 820 (Rust 420, TypeScript 380, harness 15) | Multi-writer cases are pending: `#[ignore = "multi_writer"]` in Rust, and a `multi_writer` capability that skips the Rust arm in the parity harness. | Adds cases only. Postgres and PGLite run every case they can express today (PGLite's one connection cannot express C13, C17 or C21); C11 and the C21 token define new rules and stay pending on every engine until built; the Rust arm counts them as skipped, which `checkRustTally`'s sum check accepts (`rust-tally.ts:70`); no existing case changes. | None to behavior. Adds about one or two minutes to the PGLite and Postgres parity arms (estimate). | Rust half: write now, merge any time (new file only). TypeScript half: write now, merge Dec 2 (it touches the harness, `coverage.tsv`, `test/postgres-unit-arms.txt` and the tally pins). |
| G3 | Both store modes in CI. The store tests' opener runs each concurrency test on the single-writer store and on the optimistic store (`tests/common/mod.rs:38-47`), and one CI cell runs the Rust store tests with `GBRAIN_RUST_CONCURRENT_WRITES=1`. | tests + CI | about 40, plus one workflow cell | The default store stays single-writer; only tests open the optimistic one. | No product code changes. | None. A new CI cell adds a few minutes to the Rust CI job. If the optimistic mode fails a test, that is a finding, not a Dec 1 blocker (the mode is off). | Write now; merge Dec 2 (edits `.github/`, a shared file that needs a heads-up). |
| G4 | Write origin on native journal rows. The native write journal stamps `admitter_host_id` from the caller's host id (`hostIdFor`, `src/core/persistence/identity.ts:148`) and a process incarnation id in `extra`. | dark code | about 190 | `GBRAIN_RUST_WRITE_ORIGIN=1`, default off. Off, the column stays null, as today. | Off: byte-identical rows and receipts. On: the column matches what the SQL engines already store, which a parity case can show. | Touches the write journal, which the swap depends on: merge after the swap only. | Merge Dec 3 or later. |
| G5 | Commit positions and a commit record. Commit returns `(sequence, index in batch)` (audit row A6). With a flag on, the commit pipeline also writes one commit record per transaction (position, write ids, origins, changed keys and their operation) in the same redb commit, under a reserved key tag; a store written that way is stamped with a reserved format number so older builds refuse it. | dark code | about 560 (positions 60, record 300, tests 200) | `GBRAIN_RUST_COMMIT_LOG=1`, default off. The position is returned but nothing reads it. | Off: no new key is written (a test dumps every key of a brain written with the flag off and compares it with today's build); no output reads the position. | Touches the commit pipeline, the path of every write. Highest regression risk on this list: merge only after the swap, and with its own review. | Merge after Dec 3; reserve the key tag and the format number in the format registry first (tag `2` is free, `keys.rs:127-129`). |
| G6 | Property and simulation tests, plus deterministic scheduling for the optimistic store (details below). | tests | about 560, plus the scheduler work (decision Q) | Tests only. | No product code changes. | None. | Write now; merge any time after Dec 1 (new Rust test files). |
| G7 | Request ids on the owner socket. Clients put an optional `req` UUID on `call` and `fn` frames; the owner logs it and, with the flag on, returns the commit position in write results. | dark code | about 220 | `GBRAIN_RUST_OWNER_REQUEST_IDS=1`, default off. Off, frames are byte-identical to today. | Off: frame and codec tests unchanged; owner socket goldens unchanged. | The owner socket carries the shadow follower and CLI delegation: merge after the swap only. | Merge Dec 4 or later. |
| G8 | Access self-check. With a flag on, the store re-derives the caller's privacy policy and owner-only form from the access record and refuses when it differs from what TypeScript sent (audit rows A12, B1). This is the first step of "only the authentication boundary builds a scope". | dark code + test mode | about 250 | `GBRAIN_RUST_ACCESS_SELF_CHECK=1`, default off. | Off: unchanged. On in a CI cell: every privacy parity case must still pass, which proves the store and TypeScript agree. | Touches visibility members: after the swap only. | After Dec 4; needs decision P first. |
| G9 | Split the tests that bake in one writer into an embedded variant and a pending multi-writer twin (list in "Tests to write now"). | tests | about 250 | Twins are pending. | Embedded assertions stay; names change to say "embedded, one owner". | Renames touch test files swap branches edit; after the swap. | Dec 2 or later. |
| G10 | Bounded waits. The optimistic store's key-lock wait ends at the caller's deadline with `timeout` (audit row A9); an explicit transaction gets a wrapper deadline that rolls it back (A2). | dark code | about 100 | Key-lock wait: only on the opt-in optimistic store. Transaction deadline: `GBRAIN_RUST_TXN_DEADLINE_MS`, unset by default. | Off: no timer exists. | Small; after the swap. | Dec 3 or later. |
| G11 | Owner-side remote check. The owner applies `OWNER_IPC_REMOTE_READS` itself to frames marked remote, instead of trusting the client to (audit row B2). | dark code | about 70 | On whenever the store runs in multi-user mode (no switch of its own); off with multi-user mode off. | Off: unchanged. On: the remote-caller tests pass unchanged, since the client already refuses first. | Owner socket: after the swap. | Dec 4 or later. |
| G12 | Small cleanups: the process-wide vector cache moves onto `Store` (A10); the comments in A14 say "while explicit transactions hold the writer". | cleanup | about 60 | No flag: same results; the 64 MiB bound becomes per store. | Unchanged answers; vector cache tests. | None; after the swap. | Ride with G1. |

Not on the list on purpose: a scope type threaded through every store entry point (L, it is M2 work
and needs the maintainer's yes for M2); several processes opening the store files (ruled out by the
prior-art map); a hybrid logical clock (not needed with one primary).

## Tests to write now

The rule from the prior-art map: the systems with the best records wrote the test harness first. These
tests can be written now. They run today on Postgres, on PGLite where its single connection can express
the case (which proves each test is right), and on the single-writer Rust store where the guarantee
already holds; the multi-writer cases are pending
until a multi-writer mode exists.

### 1. Multi-writer conformance suite

Files: `rust/crates/gbrain-store/tests/multi_writer_conformance.rs` (store level, about 420 lines) and
`test/engine-parity/multi-writer-conformance.test.ts` (engine interface, about 380 lines).

How pending works:

- Rust: each pending case is `#[ignore = "multi_writer"]` and runs with
  `cargo test -- --ignored multi_writer`. The precedent is `tests/occ_history.rs:716-717`. CI does not
  run ignored tests today (`.github/workflows/rust-engine.yml:214`), so the cases cost nothing until a
  cell turns them on.
- Parity harness: add `multi_writer` to `EngineCapability` (`test/engine-parity/arm-capabilities.ts:32`).
  PGLite and Postgres have it; Rust does not. It must skip the Rust arm (`n/a`), not expect a refusal:
  today `missingCapability` (`arm-capabilities.ts:41-47`) returns `refuses` for every capability but
  `schema_migration_lock`, and a `refuses` case would assert `engine_capability_missing`, which is wrong
  for a feature that is not built. The skip path already exists (`harness.ts:685-686`) and the tally's
  sum check counts skipped cases (`rust-tally.ts:70`). The arm table is hard-coded by arm name
  (`arm-capabilities.ts:50-61`), so when Rust gains the capability, one line in that table turns the
  cases on for its arm; no case changes. PGLite runs one connection (`src/core/pglite-engine.ts:1384-1387`),
  so cases that need two open transactions at once are not applicable on its arm.
- Template for the shape of a case: `test/engine-parity/jobs.test.ts:330-354` ("claimNextJob from eight
  workers at once ... hands each job to exactly one worker"), which compares outcomes, not the order the
  engines took.

| Case | Typed operation (D20 table) | Invariant | Today on PGLite and Postgres | Today on Rust (single writer) |
|---|---|---|---|---|
| C01 same-page writers lose no update | compare-and-set page write | every acknowledged write is in the history, or it got a typed `revision_conflict` | runs | runs (`concurrency.rs:64` shape) |
| C02 stale revision gets a typed conflict | `upsert_chunks` with expected revision | stale writer gets `revision_conflict`, a re-read succeeds | runs | runs |
| C03 two claimers of one write never both claim | `claim_next_writes` | one claimant per request at a time | runs | runs for unbound writes (served through the typed persistence members); managed and cross-host cases pending |
| C04 eight workers claim each job once | `claim_next_job` | no double claim, none lost | runs | runs (`tests/jobs.rs:74-124`) |
| C05 expired claim is reclaimed once | `reclaim_stalled_jobs`, `renew_job_lease` | reclaimed once; renewal with the old token refused | runs | partly; concurrent reclaim pending |
| C06 stale holder's data write refused by its token | `acquire_lease`, `assert_lease` in the writing transaction | a paused holder cannot write protected data after a takeover | to write: the existing tests guard only the lease row's renewal and release (`drain-lease-guards.test.ts:68-83`) | to write: `jobs_drain_lease.rs:119-151` covers lease-row renewal and token-scoped release only |
| C07 effect claimed once, rerun after owner crash | `claim_effects` | one claimant; a crash between action and record lets it run again; no duplicate row | runs | pending |
| C08 counter never over-admits | `reserve_capacity` | no over-admission, no lost update | runs | runs (`concurrency.rs:233-270`) |
| C09 idempotency key maps to one row | `admit_job` | concurrent submits of one key give one row | runs | to write: job admission is tested only one submit at a time (`tests/jobs.rs:183-193`); `concurrency.rs:209-229` is the same shape for page writes |
| C10 facts of one entity form one total order | `append_fact` | one stable order per entity, no lost fact | runs | pending (concurrent appends) |
| C11 per-entity order equals commit order | `append_fact` with a sequence assigned at commit | the order a reader sees is commit order | not today: SQL reads order facts by `created_at, id` (`src/core/engine-sql/facts.ts:496-518`), which is not commit order; this case defines the new, stronger rule | runs on rust-mu: `listEntityFactsInCommitOrder` reads the entity's commit sequence; n/a on PGLite, Postgres and plain Rust (a multi-user Rust guarantee) |
| C12 two transactions read only their own writes | `transaction(fn)` | each reads its own uncommitted writes, never the other's | runs (`transaction-settings.test.ts:99-111`) | runs; also run on the optimistic store |
| C13 transactions on different keys do not wait | `transaction(fn)` | a commit on another key lands while a transaction is open | runs on Postgres (row locks); not applicable on PGLite (one connection, a second transaction queues: `test/pglite-checkpoint-guard.test.ts:193-207`) | pending: today it waits (`concurrency.rs:359`) |
| C14 concurrent publishers, one winner | `publish_generation` | generations monotonic; never two winners | runs | pending |
| C15 single flight holds only its keys | `single_flight(keys)` | sorted keys, released at commit or abort, never two holders | runs (`page-lock-anchors` tests) | partly |
| C16 format upgrade runs once under concurrent openers | `upgrade_format` | exactly one upgrade; callers see old or new, never partial | partly | partly (single open only) |
| C17 a second opener becomes a client, never an error | `open_brain` | no busy error; calls in flight retry by request id | no (PGLite refuses by design) | pending |
| C18 64 writers in 8 processes, no busy error | all rows; the plan's stress cell | no lost update, no double claim, no busy error | partly | served, passing: `multi-writer-conformance.test.ts` C18 runs on the rust and rust-mu arms (seven owner-socket client processes) and on both served routes (seven served v3 client processes of one brain server); the store's multi-writer variant stays pending |
| C19 crash after commit keeps acknowledged writes | crash robot | acknowledged writes present, none duplicated | runs | partly (`sim.rs`, `occ_history.rs:595`) |
| C20 no deadlock across two pages in both orders | sorted keys, compare-and-set | no deadlock | runs | partly (no locks to deadlock today) |
| C21 read-your-writes token on a second connection | commit position as a token | a write acknowledged on connection A is seen by B given the token | plain read-after-commit runs on Postgres; no engine has a token today (`transaction` returns the callback's value, `src/core/engine.ts:1099-1101`) | pending (needs G5 or G7 and an interface change) |
| C22 commit position strictly increases | commit log | no two commits share a position; positions only grow | partly | partly (batches share one today, audit row A6) |

### 2. Concurrency and ordering property tests

File locations: `rust/crates/gbrain-store/tests/multi_writer_props.rs` (proptest, about 300 lines, same
`failure_persistence: None` setting as `tests/store_props.rs:37-42` so a run writes no files) and
`rust/crates/gbrain-store/tests/multi_writer_sim.rs` (seeded simulation, about 260 lines).

| Property | Tool | Runs today |
|---|---|---|
| P-A Any generated interleaving, replayed in commit order, reproduces every read (serializable) | `gbrain_sim::check::check_serializable` (`check.rs:145`) with the seeded `Scheduler` | on the single-writer store; on the optimistic store only with OS threads (`occ_history.rs`), so not reproducible by seed. Deterministic scheduling is decision Q. |
| P-B Facts of one entity read back in commit order | proptest | pending |
| P-C Commit positions strictly increase on any store; by exactly one per commit only on the single-writer store | proptest | yes on single writer |
| P-D After lease B is granted, any write with lease A's token is refused in its own transaction | proptest | partly: today's tests cover the lease row only (`jobs_drain_lease.rs:119-151`), not a protected data write |
| P-E A read with a write's token sees that write | proptest | pending (needs G5 or G7) |
| P-F Admission never exceeds a cap under any generated arrival order | proptest | yes (generate the sizes `concurrency.rs:233` fixes) |
| P-G Any number of replays of one request id leaves one row | proptest | yes (generate the count `concurrency.rs:209` fixes) |
| P-H A crash at any generated point keeps every acknowledged commit and the in-doubt batch whole | `check_recovery` (`check.rs:271`) | yes (`sim.rs:1149`; optimistic variant `occ_history.rs:595`) |

A TLA+ model of claim, fence and reclaim (`spec/tla/claim-lease/`, about 200 lines) is optional. Only
the drain-lease and refresh-barrier specs exist today.

### 3. Current tests that bake in a single writer

Verdicts: **split** keeps the embedded assertion as a named "embedded, one owner" test and adds a
pending multi-writer twin; **change** means the assertion is wrong once writers overlap; **valid** stays
true. All at trunk `3e79ea5896`.

| Test | What it assumes | Verdict |
|---|---|---|
| `rust/crates/gbrain-store/tests/lifecycle.rs:38-46` | a second open of a live brain fails `store_locked` | split (server: the second opener is a client) |
| `tests/read_only.rs:118-141` | a read-only open beside a writer fails `store_locked` | split |
| `tests/concurrency.rs:349-370` | another commit cannot land while an explicit transaction is open | change: split into "same key conflicts or waits" and C13 "other keys proceed" |
| `tests/concurrency.rs:311-324` | an explicit transaction never conflicts | change: conflicts become typed and visible |
| `tests/concurrency.rs:332-345` | after the writers finish, a fresh id is greater than every id handed out | valid: it guards against reuse, not completion order |
| `tests/transactions.rs:39-50`, `tests/entity_identities.rs:75-84`, `tests/lifecycle.rs:506-511` | one isolated operation advances `commit_version` by exactly one | valid: each runs alone; add separate tests for overlapping commits |
| `tests/occ_history.rs:502-510`, `:923-929`; `tests/sim.rs:1038` | one isolated write after recovery gets exactly `version + 1` | valid: one commit alone; keep |
| `tests/sim.rs:45`, `:71`, `:595` | the seeded simulation drives only the single-writer store | split: add an optimistic-store variant (decision Q) |
| `src/write_trust.rs:340-366` | a second transaction cannot begin while the first is open | change |
| `src/transactions.rs:564-571` | one explicit transaction per store handle, on the exclusive writer | split: one transaction per connection |
| `tests/common/mod.rs:38-47` | the default opener is single-writer unless an environment flag is set, and CI never sets it | change (G3) |
| `src/access_flag.rs:422` | lists every raw write handle; a new multi-writer handle must be added | valid, list grows |
| `test/rust-engine-store.test.ts:93-106` | a second engine becomes a client, then opens the store when the first closes | split |
| `test/rust-owner-ipc.test.ts:119-158`, `:166-190` | a second process is a client; exactly one owner | split |
| `test/rust-owner-ipc.test.ts:797-840` | calls after a takeover share one election | split |
| `test/rust-owner-failover.test.ts:89-119`, `:149-151` | exactly one survivor owns the brain | split (M4 failover is a fenced primary) |
| `test/rust-owner-clients.test.ts:30-36` | one owner plus sixteen client processes | split: multi-writer twin asserts no busy error and every page present |
| `test/rust-engine-lock-owner.serial.test.ts:29-54` | the serve that holds the lock names itself | split |
| `test/rust-owner-ipc-limits.test.ts:80-91`, `:156-166`, `:291-301` | the owner refuses past its caps with `owner_busy` | split; see decision R |
| `test/rust-owner-ipc-remote-mark-tools.test.ts:318`, `:337` | a transaction or whole operation from a second process is refused | change (the server needs it) |
| `test/persistence-consumer-election.test.ts:247-258` | a forced sync consumer beside a live serving consumer on the same host logs `two_consumers_on_host` | valid: the plan keeps one full consumer per host (`docs/designs/RUST_ENGINE.md` D20 table); many writers do not need many full consumers |
| `test/db-lock-election.test.ts:46-57` | one holder per tick through the token-fenced cycle lease (`src/core/db-lock.ts:249-260`) | valid; keep |
| `test/rust-owner-ipc.test.ts:1419`, `:1434` | a second process never sees `store_locked`, `pglite_busy` or `owner_unavailable` | valid; keep as a multi-writer assertion |
| `test/engine-parity/jobs.test.ts:330-354`, `transaction-settings.test.ts:99-111`, `write-request-cancel.test.ts:106`; `rust/crates/gbrain-store/tests/jobs.rs:74-124`, `tests/oauth_clients.rs:336-349` | outcome-only concurrency checks | valid; templates for the suite |

Sampled, not complete: the black-box CLI tests, the crash robot under `scripts/persistence/` and most
of the 387 parity files were not read for this list.

## Open decisions

The groundwork items G1 to G12 each wait for the maintainer's pick. These design questions are open
too. None blocks Dec 1, and none needs an answer before the server phases start, except P (before G8)
and Q (before G6's optimistic-store part).

- **M. Which process is the M1 server.** Options: 1) `gbrain serve` hosts the in-process addon and the
  wire carries `BrainEngine` calls, as the owner socket does today; 2) a native Rust server binary, with
  the TypeScript operations only on clients. Recommendation 1: operations, the persistence coordinator
  and the error contract are TypeScript and must stay byte-identical, and the owner socket is already
  most of the protocol. The Store API seam keeps 2 open.
- **N. Interactive transactions over the wire in M1.** Options: 1) whole operations only first; 2)
  interactive transactions from the start. Recommendation 1: with today's exclusive transactions a slow
  remote client would stop every commit; interactive transactions come with optimistic explicit
  transactions.
- **O. Policy engine for M2.** Options: 1) keep gbrain's hand-written access checks in `gbrain-store`;
  2) put the decision in Cedar. Recommendation 1 through M2, because the parity suite proves the hand
  checks today; revisit Cedar for delegation tokens.
- **P. Where the access policy is derived.** Options: 1) the store derives it from an identity handle,
  starting with the G8 self-check; 2) TypeScript keeps rendering it and the server only authenticates.
  Recommendation 1: a server cannot trust a policy a client rendered (audit rows B1, B3, A12).
- **Q. Deterministic scheduling for the optimistic store.** Options: 1) drive `OccKv` transactions as
  tasks on the existing `gbrain-sim` scheduler (no new dependency); 2) add `shuttle` or `loom` (new
  dev dependency, named by the prior-art map). Recommendation 1 first, because it reuses the seeded
  disk faults and checkers; add `loom` only for the small lock-free parts if a bug calls for it.
- **R. Owner caps against "no busy error".** The owner refuses past its caps with `owner_busy`
  (`test/rust-owner-ipc-limits.test.ts`); D20 says a second process never gets a busy error.
  Options: 1) keep the caps, and have the client retry `owner_busy` inside the caller's deadline, so a
  caller sees `timeout` only when its own deadline passes; 2) queue without a bound. Recommendation 1:
  bounded memory stays, and no caller sees a busy error before its deadline.
- **S. Commit log shape.** Options: 1) logical records (changed keys and operations) with a size cap,
  and a snapshot install for a follower past the cap; 2) physical page shipping from redb.
  Recommendation 1: it does not tie the format to redb's file layout, which the bake-off may replace.

## Appendix: lock skips that rely on one writer

Found by searching trunk `3e79ea5896` for comments that name the single writer ("one write transaction at a time", "one writer", "single writer", "writer gate", "holds the writer", "no other writer"), then reading each hit and dropping the ones about other locks. A skip with no such comment is not found this way, so the list is a floor, not a census. One more site is on an unmerged branch: `src/commands/agent-register.ts:546` on `rust-engine/client-grant-write-rust` (`9725bb8c89`).

- `rust/crates/gbrain-store/src/access_policy.rs:7`
- `rust/crates/gbrain-store/src/chronicle_state.rs:224`
- `rust/crates/gbrain-store/src/dream_config.rs:8`
- `rust/crates/gbrain-store/src/eval_capture/decide_proposals.rs:32`
- `rust/crates/gbrain-store/src/facts/cycle.rs:583`
- `rust/crates/gbrain-store/src/facts/loops.rs:649`
- `rust/crates/gbrain-store/src/facts/purge_writes.rs:17`
- `rust/crates/gbrain-store/src/facts/reconcile.rs:14`
- `rust/crates/gbrain-store/src/facts/write_path.rs:17`
- `rust/crates/gbrain-store/src/import_members.rs:10`
- `rust/crates/gbrain-store/src/jobs.rs:55`
- `rust/crates/gbrain-store/src/jobs/access_tokens.rs:410`
- `rust/crates/gbrain-store/src/jobs/credential_binding.rs:14`
- `rust/crates/gbrain-store/src/mention_state.rs:13`
- `rust/crates/gbrain-store/src/page_body/derivation_sweep.rs:21`
- `rust/crates/gbrain-store/src/pages.rs:1626`
- `rust/crates/gbrain-store/src/persistence.rs:45`
- `rust/crates/gbrain-store/src/persistence/noop_settle.rs:7`
- `rust/crates/gbrain-store/src/takes/held.rs:9`
- `rust/crates/gbrain-store/src/timeline/held.rs:9`
- `rust/crates/gbrain-store/src/transactions.rs:32`
- `rust/crates/gbrain-store/src/trust/held_rows.rs:9`
- `rust/crates/gbrain-store/src/trust/proposals.rs:22`
- `rust/crates/gbrain-store/src/write_guards.rs:12`
- `rust/crates/gbrain-store/src/write_misc.rs:89`
- `src/core/belief/coverage.ts:33`
- `src/core/engine-sql/oauth-clients.ts:219`
- `src/core/engine-sql/page-purge.ts:156`
- `src/core/engine-sql/publication-journal.ts:13`
- `src/core/engine-sql/writer-admin.ts:27`
- `src/core/output/writer.ts:159`
- `src/core/persistence/managed-mode.ts:70`
- `src/core/persistence/skill-activation.ts:37` (the reviewed shared-skill activation: its `--expected-state` re-check and the activation write share one explicit transaction)
- `src/core/rust-engine/store-members/access-grants.ts:23`
- `src/core/rust-engine/store-members/access-members.ts:174`
- `src/core/rust-engine/store-members/access-policy.ts:23`
- `src/core/rust-engine/store-members/cli-sources.ts:97`
- `src/core/rust-engine/store-members/dream-config.ts:6`
- `src/core/rust-engine/store-members/effect-worker.ts:53`
- `src/core/rust-engine/store-members/facts-purge.ts:8`
- `src/core/rust-engine/store-members/facts-rest.ts:47`
- `src/core/rust-engine/store-members/facts-write-path.ts:9`
- `src/core/rust-engine/store-members/fence-holds.ts:8`
- `src/core/rust-engine/store-members/import-members.ts:7`
- `src/core/rust-engine/store-members/jobs-access-tokens.ts:61`
- `src/core/rust-engine/store-members/jobs-client-grants.ts:5`
- `src/core/rust-engine/store-members/jobs.ts:84`
- `src/core/rust-engine/store-members/page-purge-journal.ts:8`
- `src/core/rust-engine/store-members/page-purge-sweep.ts:13`
- `src/core/rust-engine/store-members/page-purge.ts:12`
- `src/core/rust-engine/store-members/persistence.ts:46`
- `src/core/rust-engine/store-members/shared-skill-members.ts:18`
- `src/core/rust-engine/store-members/transactions.ts:6`
- `src/core/rust-engine/store-members/trust-fence.ts:16`
- `src/core/rust-engine/store-members/worktree-claim.ts:8`
- `src/core/rust-engine/store-members/write-guards.ts:55`
- `src/core/rust-engine/store-members/write-misc.ts:27`
- `src/core/rust-engine/store-members/writer-release.ts:9`

## Appendix: skip guarantees under multi-user mode (lane L1)

Status: written with lane L1 (optimistic explicit transactions), branch `rust-engine/mu-optimistic-txn`, from trunk
`4ca2fa285e`. It classifies each lock skip of the appendix above (rows R*, T*) and 18 more found by searching for the same
patterns (rows E*), by the guarantee that replaces "nothing else can write" once explicit transactions run optimistically
(`GBRAIN_RUST_MULTIUSER=1` or the brain's `engine.rust.multiuser` config row). L0's inventory, once it reaches
`rust-engine/multiuser`, replaces this list as the source of sites; rows are then reconciled by member.

What holds in the store core already, for every site, with the switch on:

- **read-set**: every key and key range an optimistic transaction reads through its bound store (point reads, scans, and
  reads of absent keys) is validated at commit in the ordered pipeline (`occ_kv.rs`); a transaction whose read changed
  is refused with `write_conflict` and runs again. A lock replaced by a read of the same row is therefore kept, as long as
  the read goes through the transaction handle (the re-entry guard refuses calls on the outer engine inside `fn`).
  Proven by `transactions/optimistic_tests.rs` (stale read, write skew, phantom insert, lease record moved after a check).
- **single_flight**: `lockPageKeys` takes its keys in the brain's single-flight table until commit or rollback
  (`transactions.rs`, `SingleFlight`): sorted, wait-die by age, bounded by the deadline (C15, C20 tests).
- **cas**: a revision compare inside the transaction is a read of the row, so it is also validated at commit.
- **counter**: `add_i64`, `raise_counter`, `allocate` and `counter_below` stay commutative through statement and
  savepoint layers (a kept admission check is re-evaluated at commit).

Rows marked **needs-review** are not yet proven: a time-based lease, a `SKIP LOCKED` queue claim whose conflict rerun
changes what is claimed, a Rust route not verified, or a global row every writer touches. Each needs its own test (or a
code change) before multi-user mode is called safe for that path. With the switch on today these paths do run
optimistically without that proof: they are an open gap of the lane, not a guarantee.

| # | site | member | guarantee | what the lock protected |
|---|---|---|---|---|
| R1 | `rust/crates/gbrain-store/src/access_policy.rs:458` | `lock_access_policy` (TS ... | read-set | Serializes read-modify-write of a source's access rules, so two writers do not both apply a rule set. |
| R2 | `chronicle_state.rs:225` (comment `:224`) | `upsert_chronicle_row` | read-set | FK check (source, page exist) and upsert are atomic. |
| R3 | `dream_config.rs:112` (doc `:8`) | `lock_dream_map_config_row` (TS `dream-config.ts:15`) | read-set | Breaker map row read then write; FOR UPDATE keeps others off the row. |
| R4 | `eval_capture/decide_proposals.rs:32` (member `get_decide_proposal` `:444`) | decide proposal reads | read-set | Row lock for decide transitions (read, check, write). |
| R5 | `facts/cycle.rs:584` (comment `:583`) | `read_live_stored_body` (TS `write-guards.ts:62`) | read-set | Body read under the writer gate before a later write. |
| R6 | `facts/loops.rs:650` | `read_loop_fact_state` | read-set | Loop row and its commitment fact read under FOR UPDATE. |
| R7 | `facts/purge_writes.rs:17` | purge rewrite and gate deletes (`update_page_body_for_purge`, ... | read-set | Purge row writes under the purge transaction. |
| R8 | `facts/reconcile.rs:238` (doc `:233-237`) | `lock_reconcile_revision` (TS `facts-purge.ts:55`, see row T14) | cas | Page is still at the revision the caller read (FOR SHARE until settle commits). |
| R9 | `facts/write_path.rs:17` (TS `facts-write-path.ts:86`, `lockSourceShared` no-op) | `lockSourceShared` | read-set | Shared lock on the source row, so writes against the source serialize. |
| R10 | `import_members.rs:10` (TS `import-members.ts:7`) | page import members (`refreshPageOrigin`, `setChunkerVersion`, ... | read-set | Page and chunk row writes around a chunk write, FOR UPDATE on the page. |
| R11 | `jobs.rs:55` (TS `jobs.ts:84` `admitJob`) | job claim and admission | read-set | FOR UPDATE SKIP LOCKED claim of a waiting job, so two claims never take the same row. |
| R12 | `jobs/access_tokens.rs:440` (appendix cited `:410`; `lock_active_access_tokens` is at 440) | `lock_active_access_tokens` (TS `jobs-access-tokens.ts:64`) | read-set | Token rows that `auth rescope` edits (SELECT FOR UPDATE). |
| R13 | `jobs/credential_binding.rs:14` (member `read_credential_binding` `:64`) | credential binding read (TS `access-members.ts:176`) | read-set | Token or client row locked before a binding write. |
| R14 | `mention_state.rs:13` | mention pass advisory locks (TS `mention-pass.ts:18`, `:32`) | read-set (proven, L0: `lockMentionSources` reads the status rows and `lockMentionEntries` the gazetteer keys in multi-user mode; `test/multiuser-lock-skips.serial.test.ts` mention cases, two overlapping disables lose no generation; `rust/crates/gbrain-store/tests/multiuser_lock_skips.rs` `two_mention_passes_of_one_source_never_both_apply_their_diff`) | Advisory locks serialize the mention pass per source and per entry. |
| R15 | `page_body/derivation_sweep.rs:21` (TS `page-purge-sweep.ts:13`) | derivation sweep batches | read-set (proven, L0: `rust/crates/gbrain-store/tests/multiuser_lock_skips.rs` `a_derivation_sweep_refuses_when_the_rows_it_walked_change`; no marked site, the sweep's walk is in its read set) | Deletes of derivation rows during purge. |
| R16 | `pages.rs:1632` (doc `:1628-1631` says nothing is held; this is wrong) | `lock_page_keys` (TS `transactions.ts:256`, `writer.ts:172`) | single_flight | Exact (source, slug) page keys held until the transaction ends (TOCTOU for slug creation). |
| R17 | `persistence.rs:45` (TS `persistence.ts:46`, `:50` `readLocalWriterRow` lock, `:167` `shareLockWriteCredential` no-op) | request, writer and credential reads with `lock` | read-set | FOR SHARE so a revocation waits; FOR UPDATE on a write request claimed by a purge. |
| R18 | `persistence/noop_settle.rs:7` (TS `noop-settle.ts:19`, `lockNoopEmbeddingWindow`) | noop embedding settle window | read-set (proven, L0: `rust/crates/gbrain-store/tests/multiuser_lock_skips.rs` `lock_noop_embedding_window_never_hands_one_effect_to_two_settlers`; `readNoopEmbeddingCandidates` in `test/multiuser-lock-skips.serial.test.ts`) | FOR UPDATE SKIP LOCKED window of unattempted effects; FOR SHARE on pages. |
| R19 | `takes/held.rs:9` | held takes read (`FOR UPDATE` on take rows) | read-set | Take rows read for held-row decisions. |
| R20 | `timeline/held.rs:9` | held timeline read | read-set | Timeline rows read for held decisions. |
| R21 | `transactions.rs:32` (module doc; the store's writer gate itself) | explicit transaction and page-key hold | single_flight | Writer gate for the whole transaction; the page-key hold queue in memory (`hold_page_keys`, `:704`). |
| R22 | `trust/held_rows.rs:9` | held rows (`list_held_rows`, `list_guarded_take_rows`) | read-set | Held-row read that the SQL does with FOR UPDATE. |
| R23 | `trust/proposals.rs:22` | proposal row lock (`lock`) | read-set | Proposal row read before a transition. |
| R24 | `write_guards.rs:12` (TS `typed-member-classes.ts:499` `listOriginClaims` is `nothingLock`) | `listOriginClaims` and the origin advisory locks | single_flight | Two writes of one file queue (PGLite takes an advisory lock per origin spelling). |
| R25 | `write_misc.rs:89` (appendix cites `:89`; `read_source_state` at 91; TS `write-misc.ts:27` drops the option) | `read_source_state` | read-set | Source incarnation, archived flag, path and config (FOR SHARE). |
| T1 | `src/core/belief/coverage.ts:33` (lock at `:39` via `tx.lockSourceRow`) | `appendCoverage` | read-set | Coverage event appended after reading the latest state under the source lock. |
| T2 | `src/core/engine-sql/oauth-clients.ts:219` (`patchOauthClient` at `:223`) | `patchOauthClient` | cas | Client row patch with a before-image, under a row lock. |
| T3 | `src/core/engine-sql/page-purge.ts:156` | `deletePagePurgeTombstones` | read-set | Tombstone delete; the caller holds the source row. |
| T4 | `src/core/engine-sql/publication-journal.ts:13` (module doc; member lock options) | publication journal conditional writes | read-set | Persistence ordering with FOR SHARE and FOR UPDATE. |
| T5 | `src/core/engine-sql/writer-admin.ts:27` (`readWriterAdminState` `:125`) | writer admin state read with `lock: true` | read-set | SHARE ROW EXCLUSIVE on brain and topology rows so the state holds until commit. |
| T6 | `src/core/output/writer.ts:159` (lock call at `:172`) | `createEntity` identity hold | single_flight | Desired slug held through the slug registry probes and `putPage`, so two `createEntity('people/alice')` calls serialize. |
| T7 | `src/core/persistence/managed-mode.ts:70` (`readManagedMode` `:69`) | managed-mode read (`lock` option) | read-set | Brain managed-mode row, FOR SHARE/UPDATE. |
| T8 | `src/core/rust-engine/store-members/access-grants.ts:23` (also `:30`, `:35`, `:42`) | `readOAuthClientReceiptGrant` and token grant reads | read-set | Receipt grant read; `lock` changes nothing. |
| T9 | `src/core/rust-engine/store-members/access-members.ts:174` (`readCredentialBindingForUpdate` `:176`) | credential binding for update | read-set | Binding columns, FOR UPDATE. |
| T10 | `src/core/rust-engine/store-members/access-policy.ts:23` | `lockAccessPolicy` (TS side of R1) | read-set | Same as R1. |
| T11 | `src/core/rust-engine/store-members/cli-sources.ts:99` (sibling no-op `lockSourceForUpdate` at `:107`) | `lockSourceRow` | read-set | Source row FOR UPDATE, which every page-key holder waits on. |
| T12 | `src/core/rust-engine/store-members/dream-config.ts:6` (`lockDreamMapConfigRow` `:15`) | dream map config lock | read-set | Same as R3. |
| T13 | `src/core/rust-engine/store-members/effect-worker.ts:53` (`lockEffectGuard` `:56`) | effect guard worktree locks | read-set | Worktree owner for the effect guard. |
| T14 | `src/core/rust-engine/store-members/facts-purge.ts:8` (`lockReconcileRevision` `:55`) | `lockReconcileRevision` (TS side of R8) | cas | Page at revision, FOR SHARE until settle. |
| T15 | `src/core/rust-engine/store-members/facts-rest.ts:47` | `lockAgentWritebackSetting` (no-op, `:48`) | read-set | Advisory lock serializes writers of one setting. |
| T16 | `src/core/rust-engine/store-members/facts-write-path.ts:9` (`lockSourceShared` `:86`) | `lockSourceShared` (no-op) | read-set | Same as R9. |
| T17 | `src/core/rust-engine/store-members/fence-holds.ts:8` | generation key lock (store's write gate) | read-set | Two writers of one generation key run one after another. |
| T18 | `src/core/rust-engine/store-members/import-members.ts:7` | import members (same as R10) | read-set | Same as R10. |
| T19 | `src/core/rust-engine/store-members/jobs-access-tokens.ts:61` (`lockActiveAccessTokens` `:64`) | active token rows for rescope | read-set | Same as R12. |
| T20 | `src/core/rust-engine/store-members/jobs-client-grants.ts:5` (`readOauthClientForUpdate` `:13`, `lockOauthClientName` `:36`) | client grant write, name lock | read-set | Name lock makes same-name registrations serialize (uniqueness check). |
| T21 | `src/core/rust-engine/store-members/jobs.ts:84` (`admitJob` `:86`) | delegated admission (`policy.lock`, `checkCapacity`) | read-set | Capacity check and insert are one admission. |
| T22 | `src/core/rust-engine/store-members/page-purge-journal.ts:8` (`lockWriteRequestsById` in `persistence.ts:253`) | purge request lock | read-set | Write request row claimed by the purge. |
| T23 | `src/core/rust-engine/store-members/page-purge-sweep.ts:13` | page purge sweep deletes | read-set | Deletes with no row lock; the transaction serializes writers. |
| T24 | `src/core/rust-engine/store-members/page-purge.ts:12` | `deletePagePurgeTombstones` on Rust | read-set | Tombstone delete under the unpurge transaction. |
| T25 | `src/core/rust-engine/store-members/persistence.ts:46` (`readLocalWriterRow` `:50`) | local writer registration read with `lock` | read-set | Revocation waits (FOR SHARE). |
| T26 | `src/core/rust-engine/store-members/shared-skill-members.ts:18` (SQL FOR UPDATE lives in `src/core/shared-skills/publication.ts:538-542`, not reached on Rust) | shared skill publication | read-set | Pack and head revision checks, FOR UPDATE on the SQL side. |
| T27 | `src/core/rust-engine/store-members/transactions.ts:6` | `transaction(fn)` writer gate and re-entry guard | read-set | The gate itself. |
| T28 | `src/core/rust-engine/store-members/trust-fence.ts:16` | `listHeldRows` and `listGuardedTakeRows` | read-set | Stamped take and timeline tiers read under the fence guard. |
| T29 | `src/core/rust-engine/store-members/worktree-claim.ts:8` | worktree claim (`assertAdminUnlocked`, admin state) | read-set | Brain and source row locks (change nothing on Rust). |
| T30 | `src/core/rust-engine/store-members/write-guards.ts:55` (`readLiveStoredBody` `:62`) | same as R5 | read-set | Body read for a later write. |
| T31 | `src/core/rust-engine/store-members/write-misc.ts:27` (`readSourceState` `:30`) | same as R25 | read-set | Source state read with FOR SHARE option. |
| T32 | `src/core/rust-engine/store-members/writer-release.ts:9` | `lockWorktreesAndSources`, `lockCycleLocks`, `shareWorktree` (no-ops) | read-set for `shareBrain`, `lockWorktreesAndSources`, `shareWorktree`, `configuredSources` (proven, L0, `test/multiuser-lock-skips.serial.test.ts`); `lockCycleLocks` too (proven, L0: it reads every cycle-lock row in multi-user mode; a cycle lock taken under a host lease before the commit reruns it, `test/multiuser-lock-skips.serial.test.ts`, with L5's fenced writer) | Writer release: worktrees, sources and cycle locks held so no writer changes topology during release. |
| E1 | `src/core/engine-sql/chronicle-ledger.ts:76` (Rust: `store-members/chronicle-ledger.ts:60-62`, store `chronicle_ledger.rs:328`) | `reserveChronicleJudgeSlot` | counter (holds, L0: four overlapping reservations at a cap of 2 reserve exactly 2, `test/multiuser-lock-skips.serial.test.ts`); one store write, not a skip site | Global daily cap on judge reservations (advisory lock on the SQL side). |
| E2 | `src/core/minions/budget-meter.ts:49`; `src/core/minions/rate-leases.ts:81` (advisory per client) | budget check-and-reserve; rate lease | counter (holds, L0: overlapping client and group reservations never over-admit, `test/multiuser-lock-skips.serial.test.ts`); the advisory-lock meter and `acquireLease` use raw SQL and refuse on Rust | Check-and-reserve of a client budget or rate. |
| E3 | `src/core/engine-sql/spend-log.ts:83`, `:171` (advisory per client and budget key) | spend admission | counter (holds, L0: same cases as E2, `test/multiuser-lock-skips.serial.test.ts`) | Same family as E2. |
| E4 | `src/core/engine-sql/jobs.ts:401`, `:554`, `:589`, `:605` (SKIP LOCKED); `:191`, `:207`, `:217` (advisory) | job claim, reclaim, admission locks | read-set for admission (proven, L0: `admitJob` two overlapping delegated admissions at a cap of one never both insert, `test/multiuser-lock-skips.serial.test.ts`); claim and reclaim are one store write each and need the host's lease fence in multi-user mode (L5) | Minion claim and admission (coalesce key, quota, max waiting). `:554` reclaims a job whose `lock_until` has passed. |
| E5 | `src/core/engine-sql/persistence-claims.ts:114`, `:263`; `persistence-effect-scans.ts:68`; `src/core/persistence/journal.ts:839` (`claimNextWrite`) | write and effect claims | read-set (proven, L0: `rust/crates/gbrain-store/tests/multiuser_lock_skips.rs` `select_claimable_write_never_hands_one_request_to_two_claimants`, `select_claimable_effect_never_hands_one_effect_to_two_claimants`); the claim stamps need the host's lease fence (L5) | FIFO claim of the next write request or effect (SKIP LOCKED). |
| E6 | `src/core/engine-sql/page-body.ts:213` (advisory per page id), `:530` (SKIP LOCKED) | page-body chunk rewrite | read-set (proven, L0: the only marked site is `lockBodyStagingState`, `rust/crates/gbrain-store/tests/multiuser_lock_skips.rs` `lock_body_staging_state_refuses_when_the_staging_moved`) | Per-page chunk rewrite mutex; SKIP LOCKED for the chunk sweep. |
| E7 | `src/core/engine-sql/telemetry.ts:184`, `:204` (SKIP LOCKED prune) | operation and MCP log prune | read-set (holds, L0: two overlapping prunes delete each old row once, `test/multiuser-lock-skips.serial.test.ts`); one store write, not a skip site | Each prune takes different rows. |
| E8 | `src/core/engine-sql/files-ops.ts:242` (FOR SHARE in INSERT ... SELECT) | files insert with page id | read-set (holds, L0: a page rewrite between the file insert and the commit reruns it, `test/multiuser-lock-skips.serial.test.ts`) | Page slug read as the insert value. |
| E9 | `src/core/persistence/git-door.ts:65` (`sourceCanonicalGit`, FOR SHARE with `lock`) | strict-source check inside publication | not on Rust (raw SQL refuses); no multi-user path | Source canonical flag stays put during publication. |
| E10 | `src/core/persistence/git-conversion.ts:1125-1127` (raw `SELECT ... FOR UPDATE`, then raw `UPDATE`) | parked-effect reclassify | not on Rust (raw SQL refuses); no multi-user path | Parked effect and page declared class change together. |
| E11 | `src/core/rust-engine/store-members/cli-sources.ts:107` (`lockSourceForUpdate`, no-op) | publication transaction source lock | read-set (proven, L0: `lockSourceForUpdate` reads the source row in multi-user mode, `test/multiuser-lock-skips.serial.test.ts`); the publication's own reads are what the commit validates | Publication holds the source against other writers. |
| E12 | `src/core/rust-engine/store-members/segmented-writes.ts:88` (`lockSegmentedGenerationPage`) | segmented generation page row | read-set | Generation page row read under lock. |
| E13 | `src/core/rust-engine/store-members/embedding-install.ts:30` (`lockEmbeddingSwitch`, no-op) | embedding install and switch | read-set | Switch cannot flip inside the install write. |
| E14 | `src/core/rust-engine/store-members/effect-scans.ts:62` (`lockEffectRow`) | effect row for settle | read-set | Effect row locked before settle. |
| E15 | `src/core/rust-engine/store-members/facts-conversation.ts:120` (`lockPageById`) | page lock for conversation relink | read-set | Page row locked for relink. |
| E16 | `src/core/rust-engine/store-members/managed-sync-orphans.ts:330` (`retireManagedSyncPassSlugMode`, reads cycle locks at `:333-335`) | managed sync slug-mode retire | read-set (proven, L0: the cycle-lock row read reruns on a lock taken under a host lease, `test/multiuser-lock-skips.serial.test.ts`, with L5's fenced writer) | Obligation removed only while no pass holds the drain lease. |
| E17 | `src/core/rust-engine/store-members/write-misc.ts:35` (`readScopeSourceConfigs` with `lock`) | scope source check | read-set | Source configs in id order, FOR SHARE or FOR UPDATE. |
| E18 | `src/core/rust-engine/store-members/persistence.ts:167` (`shareLockWriteCredential`, no-op) | credential share lock for revocation | read-set | Revocation waits for the credential read. |

Counts: cas 3, needs-review 0 (L0: 16 proven or shown to hold, 2 not on Rust; every marked skip, 111 of 111, has a proof row), read-set 52, single_flight 4 (75 sites). L0's tables `rust/crates/gbrain-store/src/lock_skips.rs` (32 Rust sites) and `src/core/rust-engine/lock-skip-guarantees.ts` (79 TypeScript sites) are the source of truth: a skip passes in multi-user mode only with a row there. Callbacks with an effect outside the store are a separate audit (a rerun repeats them); its fixes are listed in the lane L1 report.

## Appendix: transaction callback audit under multi-user mode (lane L1)

Rule (coordinator, Nov 25): multi-user mode is not called safe on a path until the transaction callbacks on it are
audited. In multi-user mode a callback runs again after a lost commit, so a count, flag, cursor or file it keeps outside
the transaction must start each run from the same state, or move after the commit.

Audited: every `transaction` / `transactionDirect` call in `src/` (467 sites, 451 callbacks); 26 read by hand in the first
pass, the 44 the scan flagged read by hand in the second. The rest were cleared by the scan only, which proves nothing
about them.

Fixed (on paths the Rust engine runs today): shared-skill publication staging, segmented rechunk counters, secret backup
restore counters, oversize-chunk heal counters and stderr line, trust scan counter, keep-db admission flags, no-op
embedding settle ids, segmented projection seal flag, connector checkpoint cleanup counts, held-concept rebuild flags,
owner page repair file (the lost run's file is put back first), publish redaction audit line (written after the commit),
access restamp count (counted after the commit), unmanaged belief point report (reset per run). Tests that fail without
the fix: `test/optimistic-callback-rerun.test.ts` (restamp, backup restore, connector cleanup) and
`test/provenance-drift-7891.test.ts` (owner page repair). The other fixes have no rerun test yet.

L0 (Nov 25): the 44 scan-flagged callbacks were read by hand again: 31 safe, 13 hazards (5 on paths Rust runs today:
publish redaction audit line, access restamp count, owner page repair, the two links effects; 8 not on Rust yet: facts
insert warnings, MCP grant handoff file, derivation sweep flags, company-brain approval receipt, effective-date backfill
counts, sync-pass marker and dangling-link counts, reconcile backup unlink, connector retry admission). Each hazard has a
rerun test that failed before its fix (`test/optimistic-callback-rerun-l0.test.ts`); all 13 are fixed, including the
owner page repair case where the concurrent writer moved the page (the lost run's file is now put back). The MCP grant
handoff file is removed per run rather than written after the commit, which would lose the only copy of the secret on a
crash; a rerun that runs out of retries can still leave one file, as before.

Not safe until audited when their members are served on Rust (the callback keeps state across a run today):
`src/commands/sources-git-gap.ts` (cursor, census), `src/core/persistence/rows-behind.ts` (cursor, ids), `src/core/mentions/pass.ts`
(beliefs), `src/commands/export.ts` (staged export state), `src/core/facts/purge.ts` (plan and counts),
`src/core/write-gate-recheck.ts` (receipt counts), `src/core/page-body/ingest.ts` (moved, lost flags),
`src/core/belief/backfill.ts` (publication ids), `src/core/persistence/graduation-copy.ts` (positions, trigger names),
`src/core/persistence/effect-recovery.ts` (file mode changes), `src/core/facts/writeback-settings.ts` (request log line),
`src/core/persistence/coordinator.ts` (bundle staging), `src/shadow/seed.ts` (writes to the sink engine),
`src/core/company-brain/runtime.ts` (receipt and profile), `src/core/persistence/reconcile-backup.ts` (unlink before
commit), `src/commands/mcp-provision.ts` (credential file before commit), `src/core/backfill-effective-date.ts`
(counters), `src/core/persistence/sync-lease.ts` callers in `sync-pass-apply.ts` (counters), `src/core/engine-sql/facts.ts`
insertFacts (warnings), `src/core/page-body/segment-derive.ts` (picked, parked), `src/core/persistence/connector-sync.ts`
(admitted flag). The lists with line numbers and the fix for each are in the lane L1 report.

### g5 and g6 member-read guards and remaining losses (2026-12-07)

The accepted M11 lane head is the baseline, not a merge-ready release. Eight High M12 readers now have server guards and per-member proofs: `readLinkContextOriginPages`, `readEntityCardRows`, `readSourceRow`, `listPagesTitledIn`, `listPendingCoreEditNotices`, `readWriteRequest`, `listWriteRequestRows` and `readMemoryProposal`. The original 43 unguarded inventory reads fall to 35; the 80 unplaced hand-read placements remain unplaced. See [the remote-read sweep classes](../../research/a1-remote-read-sweep-classes.md) for closure evidence and seams.

M13 option C removes `positions` from every non-owner principal. The server refuses a supplied `min_position` when the connection did not negotiate positions. Neither an ordinary write result nor an interactive transaction commit returns a position to a member key. Owner connections retain their negotiated positions.

A member key gets no commit position on its write results and cannot send min_position, so its read through a follower, or on another connection that holds its token, does not wait for its own write.

G6 tightens member-read behavior without changing write idempotency. Member-only read retries reauthenticate and bypass cached or attached RequestTable outcomes; a newly private page therefore cannot return a prior body, and a revoked credential is refused instead of receiving one. Member replication-timeout messages and details omit commit positions, while owner diagnostics retain them. Link-context origins and entity-card rows project remote fence text before serialization, filtering fence-marked forgotten/private text and held rows. This projection does not apply the canonical ledger-only withdrawal/purge overlay; that inherited gap remains a trunk MUST before the multi-user branch moves to master. Receipt access reads current write-grant state and rejects disabled or removed member bindings; this documents current authorization behavior, not blanket receipt readiness.

The server refuses nonempty locking forms for `readSourceMembership`, `readAccessTokenWriteGrant` and `readOAuthClientWriteGrant`; unlocked, empty and `lock: false` forms retain their read behavior. `readRequestIndexStates` is a brain-owner maintenance read and refuses non-owner remote callers before their index names reach the store.

Dated losses retained, 2026-12-07:
- G5 `listPoolUnbackedKeys`: a live backing page that the caller cannot read can exclude a key; the entity-page policy also constrains its facts, so a backing predicate alone does not establish absent/hidden equivalence.
- Native typed-claim scan (`recall.rs`): the reader eagerly materializes matching entities across all sources before the server applies its bound; native work and memory remain unbounded.
- G4 hidden-claim budget: hidden claims in granted sources still consume the 16384 scan budget and can cause refusal before page privacy removes them; only the 4096 readable-answer budget excludes them.
- Pending core notices: the existing fifty-row candidate limit precedes per-page privacy, so hidden notices can displace readable notices; no hidden notice row crosses the guard.

The admit-path test is a structural, non-exhaustive proof; the sweep at 0 unlisted remote reads is the gate. A guard-table lookup is not proof that its result enforces policy. Hostile-argument behavior tests and mutants remain necessary. G13 also requires explicit accounting for unresolved receivers, client dispatch, imported/property follower helpers, sensitive callee bodies, callsite identity and unresolved re-exports/default imports; syntax coverage alone is not a whole-program authorization proof.

Dated structural inventory limits retained, 2026-12-07:
- Unknown receiver alias: the broad inventory still misses computed calls through aliases not in its receiver-name list; the regression records this loss, not alias resolution.
- Follower helper walk: named and namespace imports between the three follower modules resolve by declaration identity, but arbitrary property helpers and unresolved external handoffs can still escape that bounded graph.
- G13 enforcement: a table lookup is not a proof that its result enforces the guard; hostile-argument tests cover the eight g5 readers, not arbitrary program rewrites.
- G13 client inventory: broad `client*.ts` scanning stays excluded; only the served client admission function and `served/engine.ts` forwarding callsites are pinned.
- G13 relocation: the broad receiver inventory counts accesses per file and cannot detect same-count relocation into another function.
- G13 meaning changes: the HTTP owner-member helper and its config key are now pinned, but other unpinned callee bodies can change under an unchanged callsite.

The sweep now resolves guard-table lookups and helper spreads by lexical declaration identity, including named/default re-exports with a cycle guard. An unresolved import or re-export stays unguarded. Parameter, block and nested helper shadows do not inherit a module guard table.

The sweep names `mintScope`, `scopeGrant`, `checkScope` and `scopeCallerRecord` as **admission reads (the guard itself)**. These are internal session-handle operations, not additions to the remote retrieval allowlist. `releaseScope` is cleanup, not a member of that read class.


### Historical g5 authenticated receipt blocker (closed in code at `cb5d3f1e17102facbec469f2f14901a314e696c1`)

The 2026-12-07 blocker was that a real member receipt handler first hit unsupported `readAccessTokenReceiptGrant`, then could compare a verified principal against a reconstructed `clientId`. It is historical at this head: `OWNER_IPC_REMOTE_READS` admits token and OAuth receipt-grant reads, `MemberClaim` carries the verifier-derived principal kind and id, and unlocked `receiptAccess` reads the current matching WriteGrant. Locked receipt cancellation continues to use the receipt-grant read.

This is an exact-head source closure, not a claim that every receipt route or fixture has passed. Receipt reads still recheck current credential and member-binding state, and their existing source-grant and caller-ownership rules remain in force. The trusted stdio exception stays owner-socket only; uncredentialed served receipt reads remain refused.
