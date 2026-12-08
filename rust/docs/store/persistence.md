# The brain store: Persistence journal rows

Part of the store contract in [rust/README.md](../../README.md) ("The brain store"): the rules there apply to every method here.

The persistence coordinator (`src/core/persistence/`) stays TypeScript. This family stores the rows
it reads and writes. Not every native method below has a TypeScript caller. Served adapters are exported through
`src/core/rust-engine/store-members/index.ts`; they include `readManagedModeRows`, `ownsSchemaTables`,
`readLocalWriterRow`, `insertLocalWriterRow` and the optional `registerSharedSkillOwnerProtocol` in
`store-members/persistence.ts`, plus identity and writer-admin adapters. The remaining native-only calls from
the journal, claim and housekeeping reads of `src/core/engine-sql/persistence-journal.ts`,
`persistence-claims.ts` and `persistence-housekeeping.ts` either are BrainEngine members classified
`persistence_journal` (`src/core/rust-engine/members/persistence.ts`, `members/pages.ts:22-28`), which refuse
a Rust brain with `engine_capability_missing`, or are functions that run SQL through `executeRaw`, which a Rust
brain refuses with `raw_sql`. In the tables, a name in the "Mirrors" column that no file under `src/` names has no
TypeScript caller. The code is `crates/gbrain-store/src/persistence.rs`, with `persistence/housekeeping.rs` and
`persistence/topology.rs` and `persistence/projection_queue.rs`; the native write path (`submitPageMutation`) is in
[journal.md](journal.md).

## Keys

| Key | Record |
| --- | --- |
| `J <principal kind> 0x00 <principal id> 0x00 <request id>` | one `persistence_requests` row (`journal::RequestRecord`), JSON (journal.rs) |
| `j <journal id>` | the request key of that row (journal.rs) |
| `W <writer id>` | one `persistence_local_writers` row (journal.rs) |
| `d 0x01 <counter key>` | one `persistence_counters` row, JSON |
| `d 0x02 <op> 0x00 <fingerprint>` | one `op_checkpoints` row `{ completed_keys, updated_at_us }`, JSON: a housekeeping turn or a resumable op's checkpoint parent (op_checkpoint.rs) |
| `d 0x07 <op> 0x00 <fingerprint> 0x00 <path>` | one `op_checkpoint_paths` row, empty (op_checkpoint.rs). Not `d 0x05` or `d 0x06`, which hold the `persistence_effects` rows and their claim-order index |
| `d 0x03 <principal id> 0x00 <request id>` | one `persistence_topology_changes` row (a lifecycle receipt), JSON (topology.rs) |
| `d 0x04 <source incarnation> 0x00 <slug>` | one `page_projection_jobs` row `{ revision, reason, updated_at_us }`, a compact binary value since store format 3 (flag byte `1`, a flags byte, `updated_at_us` big-endian, the revision as 16 UUID bytes or a length and its text, then the reason unless it is `canonical_change`); a JSON value from format 2 still reads, and the format 2 to 3 upgrade rewrites it (projection_queue.rs) |
| `d 0x05 <journal id> 0x00 <kind>` | one `persistence_effects` row, every column, JSON (persistence/effects.rs) |
| `d 0x06 <effect id, 8 bytes big-endian>` | `{ request_id, kind }`: the effect's `d 0x05` key, in id (claim) order (persistence/effects.rs) |
| `d 0x08 0x01 <host id>` | one `sync_notifier_leases` row `{ owner_id, fence, resident_kind, pid, renewed_at_us, expires_at_us }`, JSON (notifier.rs) |
| `d 0x09 0x01 <worktree id>` | one `persistence_worktrees` row, JSON (worktrees.rs) |
| `d 0x09 0x02 <worktree id> 0x00 <host id>` | one `persistence_host_bindings` row, JSON (worktrees.rs) |
| `d 0x09 0x03 <source id>` | one `persistence_source_bindings` row, JSON (worktrees.rs) |
| `d 0x09 0x04` | the brain mode `{ enabled, mode_epoch, activated_at_us }` of `persistence_brain`, JSON (worktrees/release.rs); absent reads as `enabled` false, `mode_epoch` 1 |
| `d 0x10 <refresh id>` | one `persistence_worktree_refreshes` row (`RefreshRecord`), JSON (persistence/worktree_admission.rs) |

A counter key is the text of `persistence_counters.key` (`brain`, `principal:<kind>:<id>`).

The `J` record is a superset of `journal::RequestRecord`, by design. A request row that
`insertWriteRequest` stored keeps every `persistence_requests` column: the columns the native journal
reads are named fields, the others are in the record's `extra` map with their table defaults. The
native write path decodes the named fields and keeps `extra` as it found it, so both writers share one
key and one record. A record the native write path stored reads back with those defaults filled in.

`d 0x05` to `d 0x07` are kept for effect rows, effect order and operation checkpoint paths. The commit
notifier owns `d 0x08`; a unit test in notifier.rs checks that its key range stays clear of them.

A queue key holds the incarnation as its 36-byte lower-case UUID text, so key order is
`(source_incarnation, slug)` order, the order of the Postgres primary key.

## Methods

Each method is one store write transaction (or one read). The row locks Postgres takes for these
statements (`FOR SHARE`, `FOR UPDATE`, `SKIP LOCKED`), the advisory locks and the page write guards are
no-ops: reads use a consistent snapshot, or the bound transaction's own view, and may overlap writes. Writers
serialize by default; `concurrent_writes` enables optimistic concurrent writers.

| JS | Resolves | Mirrors |
| --- | --- | --- |
| `brain.lockPersistenceCounters(keys)` | the counter rows `{ key, outstanding_count, intent_bytes, lifetime_ids, terminal_bytes }`, sorted by key; a missing row is created at zero | `lockPersistenceCounters` |
| `brain.insertWriteRequest(row)` | the stored `WriteRequest`. It charges each counter (one outstanding request, its intent bytes, one lifetime id, its terminal reservation) in the same write. `constraint_violation` for a principal kind, state, target kind or protocol version the table refuses, a null slug, a refresh id that names no `d 0x10` refresh row, or a request id the principal already used; `invalid_argument` for a principal id holding a NUL byte. A worktree id that is not a uuid refuses with the uuid syntax message, and one with no `persistence_worktrees` row refuses `constraint_violation` (`worktree_id <id> names no persistence_worktrees row`, the foreign key; see "Worktree rows") | `insertWriteRequest` |
| `brain.insertWriteRequestGroup(rows)` | the stored `WriteRequest`s in order, each inserted and charged as `insertWriteRequest` does, all in one store write: a refusal at any row keeps no row and no charge | `insertWriteRequestGroup` (journal.ts `admitWriteGroupInTransaction`) |
| `brain.readWriteRequest({ kind, id }, requestId)` | the `WriteRequest` or `null` | `readWriteRequest` |
| `brain.listWriteRequestsByRequestId(requestId)` | at most two `WriteRequest` rows with that request id, across every principal (no order is promised; the Postgres statement has no ORDER BY); `invalid_input` for an id that is not a UUID. Two rows tell the caller the id is shared, so the host operator gets `not_found` instead of one principal's request | `readWriteRequestsByRequestId` |
| `brain.readWriteRequestById(id)` | the `WriteRequest` or `null` | `readWriteRequestById` and `lockWriteRequest` (BrainEngine members classified `persistence_journal`, refused on a Rust brain). `readWriteRequestProgress` is a function of `engine-sql/persistence-journal.ts`, not a member, and has no store method |
| `brain.listWriteRequestsByRequestIds(requestIds)` | the `WriteRequest` rows admitted under any of the client request ids, any principal, by sequence; `invalid_argument` for an id that is not a uuid | `listWriteRequestsByRequestIds` |
| `brain.listLaterPersistenceRequests(sourceId, incarnation, slug, sequence)` | the source's requests for the slug with a sequence above `sequence` (text, a Postgres bigint) in state `queued`, `running`, `recovering` or `committed`, in sequence order; the incarnation matches without regard to case. A sequence that is not an integer is `invalid_argument` | `listLaterPersistenceRequests` |
| `brain.listCommittedOutputRequests(requestIds, sourceId, incarnation)` | `[{ request }]`: the committed `put_page` requests of the source and incarnation whose request id is one of `requestIds` (uuids), newest sequence first; an empty id list reads nothing | `listCommittedOutputRequests` |
| `brain.countOutstandingBySource(principalKind, principalId)` | `[{ source_id, n }]`: one row per source that holds requests of the principal in state `queued`, `deferred`, `running` or `recovering`. The most requests come first; a tie is in byte order of the source id, as Postgres sorts `COLLATE "C"` | `countOutstandingBySource` |
| `brain.readWorktreeAdmission({ worktreeId, sourceId, sourceIncarnation, topologyGeneration })` | `{ worktree, refresh, bound }`. `worktree` is `{ state, owner_epoch }` (the epoch as text) from the worktree row, or null when no row has the id; `refresh` is the worktree's refresh in an active state (`draining`, `fenced`, `merged`, `syncing`, `recovery_required`) or null; `bound` is whether the source's binding names this incarnation, worktree and topology generation (a null generation binds nothing). The ids must be uuids; a generation that is not a Postgres integer refuses with the integer syntax or range message | `readWorktreeAdmission` |
| `brain.completeSyncedRefresh(refreshId)` | `true` when the refresh was `syncing` and none of its member sources still differs from its target head, and is now `completed`. The store keeps no `last_commit`, so a stored member source always differs | `completeSyncedRefresh` |
| `brain.hasDeferralRoom(worktreeId, liveMs)` | `true`: no consumer rows are stored, so no live consumer lacks the capability. `liveMs` must fit a Postgres integer | `hasDeferralRoom` |
| `brain.readRefreshTiming(refreshId)` | `{ elapsed_ms, typical_ms }` or null: the refresh's running time and the median duration of its worktree's last 10 completed refreshes without a refusal | `readRefreshTiming` |
| `brain.countHeldBehindImport(sourceId, principalKind, principalId)` | `{ count, bytes }`: the `deferred` requests not yet released that wait on the source's import or on an unreleased refresh the source is a member of; the principal filter applies when both are given | `countHeldBehindImport` |
| `brain.readCounterRows(keys)` | the `persistence_counters` rows that exist for the keys, in byte order of the key, without creating or locking any; a missing key has no row | `readCounterRows` |
| `brain.readAdmissionRate(principalKind, principalId)` | `{ first_request_id, admissions, age_seconds, gross, net }`: the id of the brain's first request (lowest sequence), then over the latest 1000 requests of the principal (all principals when both are null) their count, the age in seconds of the oldest of them, the mean terminal reservation and the mean compacted receipt size (authority, outcome, error detail and client request id, plus each of its effects' data and kind and 1 KiB of headroom, at most the reservation). The means and the age are null when there are no requests | `readAdmissionRate` |
| `brain.stampWriteClaim({ id, token, leaseMs, phaseJson })` | the claimed row with `passed_sync` and `seen_sequence`, or `null` when the refresh barrier holds it. A `deferred` row is claimed only once its refresh is released (`RELEASED_DEFERRED`); before that the claim rejects with `constraint_violation` and the `writer_upgrade_required` message of `gbrain_guard_deferred_request`. `completeWriteRow` and the journal finish end a `deferred` row only as `conflict`, `failed` or `cancelled`, and no update makes a row `deferred` | `stampWriteClaim` |
| `brain.completeWriteRow(completion)` | the ended row (with `purge_has_facts`, whether the source holds a fact purge tombstone, and `purge_has_pages`, always false, when `probePurges`), or `null` when the result and the request's effects do not fit the reservation. The whole reservation stays charged while an effect is unfinished; otherwise the result and effect bytes are kept. Releases the counters; a terminal counter shorter than the release is clamped to zero and counted in config `persistence.true_up.clamped`. A completion that would take a counter below zero changes nothing and rejects with `constraint_violation`. The outcome and error detail are stored with their object keys in jsonb order (shorter keys first, then bytes, at every depth), as a `jsonb` column keeps them | `completeWriteRow` |
| `brain.cancelWriteRow(cancellation)` | `null` when the request does not exist; `{ status: 'kept', row }` with the row unchanged when it is terminal, publishing, in recovery, or no longer in `expectState` under `expectExecutionToken`; `{ status: 'too_large', row }` when the result does not fit the reservation; else `{ status: 'cancelled', row }` with the row `completeWriteRow` ends. The read, the check and the completion run in one store write, so of two cancels of one request exactly one ends it. A state other than `cancelled` rejects with `constraint_violation` | `cancelWriteRow` |
| `brain.releaseUnpublishedClaim({ id, token, reason, charge })` | `true` when the request was `running` under that token with no recovery record and no publication begun; it is back in `queued` with `reason` as its blocked reason, no token and no lease. `charge` counts one preparation attempt and keeps the claim phase; otherwise the phase is cleared | `releaseUnpublishedClaim` |
| `brain.renewWriteClaim({ id, token, leaseMs, phaseJson })` | `true` when the claim is still `running` under that token; the lease is extended and the phase replaced when one is given | `renewWriteClaim` |
| `brain.expireStaleWriteClaims({ hostId, charge, deadOwners })` | the number of claims returned to `queued`: an expired lease, or a phase owner in `deadOwners` (`pid:nonce:start`), with publication not started; at most 100, oldest first. `charge` counts one preparation attempt for a claim that expired while preparing | `expireStaleWriteClaims` |
| `brain.hasClaimableWrite({ hostId, excludeRoots, priority })` | whether a claim would find a row now. `priority` `null` reads config `sync.foreground_priority` (on unless `0` or `false`). A host id that is not a uuid refuses with the uuid syntax message | `hasClaimableWrite` |
| `brain.selectClaimableWrite({ hostId, excludeRoots, fifoRoots, laneRoots, nonce, syncSeen, priority, leaseHolder })` | the request row a FIFO claim takes next, or `null`. A row is a candidate when it is `queued` or a `deferred` row whose refresh is released. With `leaseHolder` (`{ lockPrefix, pid, host }`, a non-resident consumer), a managed-sync row whose lock `lockPrefix + source_id` is live and held by another process ranks last; then a foreground row before the sync rows it passes, then sequence order. A root in `fifoRoots` claims plain FIFO; with any lane root only a foreground row is claimed. `nonce` and `syncSeen` feed the sync-wait term, which matches worktree rows only. A host id that is not a uuid, or a fractional or out-of-range `pid`, refuses as the Postgres casts do | `selectClaimableWrite` |
| `brain.readSourceMembership(sourceId)` | `{ incarnation, archived }` or `null` | `readSourceMembership` (a BrainEngine member classified `persistence_journal`, refused on a Rust brain); `readLedgerSource` is classified the same and also refuses |

A candidate row that names a worktree is claimed only by a consumer of the host that owns the worktree
while the worktree is `active`, with no fence (`fenced`, `merged`, `recovery_required`) refresh, no
recovery on a request or effect there, and no unsettled withdrawal mirror covering its slug; an earlier
write on the same worktree holds it as the Postgres statement does (see "Worktree rows"). Rows with a null
`worktree_id` are ordered by their source incarnation. `hasClaimableWrite` is the claimable test alone:
the lane, FIFO and sync-wait terms belong to `selectClaimableWrite`.

## Worktree rows

The worktree binding (`claimWorktree` and the `persistence_worktrees`, `persistence_source_bindings` and
`persistence_host_bindings` tables) writes its rows under `d 0x09` (`persistence/worktrees.rs`, see "Worktree
bindings"). Every member that meets a worktree id
reads the row through one place (`persistence/worktree_rows.rs`): the worktree's owner host, owner epoch
and state, and a source binding's incarnation, worktree and topology generation, with the column
defaults for a field the record leaves out. Ids are uuids, so a lookup ignores case. A record that is
not valid JSON refuses `store_corrupt`; a member never answers "no row" for a row it cannot parse.

The claim terms that join a worktree row live in `persistence/write_claim_terms.rs`: the owner and
`active` check, the fence refresh, the recovery on the worktree, and the withdrawal-mirror cover. The
write claim, the effect claim, the idle probe, the no-op embedding settle, the gated-mirror scan, the
owner scans and admission all use them. The write and effect inserts refuse a worktree id with no row
as the foreign key does. Expiry (`expireStaleWriteClaims`) releases only the claims on worktrees the
host owns, and claims with a null worktree.

### Access grants

The native access-grant reads answer from the OAuth client and access token rows the store keeps
([oauth-clients.md](oauth-clients.md), [access-tokens.md](access-tokens.md)): `brain.readOauthClientWriteGrant` and
`brain.readAccessTokenWriteGrant` (`crates/gbrain-store/src/jobs/credential_binding.rs:250,264`) return the row of a
deleted client or a revoked token too, with `deleted_at` or `revoked_at` as ISO text, and `null` for an id the store does
not have; a token id matches in any case. Their BrainEngine members `readOAuthClientWriteGrant` and
`readAccessTokenWriteGrant`, and `shareLockWriteCredential`, are classified `persistence_journal`
(`members/persistence.ts:21-23`) and refuse on a Rust brain; no TypeScript member calls the native reads. No file in
`src/` or `crates/` names `readOAuthClientReceiptGrant`, `readAccessTokenReceiptGrant`, `readOAuthClientMemberGrant`,
`readAccessTokenMemberGrant`, `readLocalWriterMemberGrant` or `readSharedSkillServingEpoch`.

## Receipt list

The candidate page that `list_write_requests` (`persistence/control.ts` `listWriteRequests`) authorizes and pages
(`crates/gbrain-store/src/persistence/receipt_list.rs`).

| JS | Resolves | Mirrors |
| --- | --- | --- |
| `brain.listWriteRequestRows({ kind, id }, sourceId, filter)` | the `WriteRequest` rows of the principal in the source, newest sequence first, at most `filter.limit`. A source that is missing or archived, or a request from an earlier incarnation of the source, gives no row | `listWriteRequestRows` |

The filter is `{ before, limit, slugPrefixes, operations, slugAllowList }`. A null list skips its check and an empty
list matches no row, as the SQL `IS NULL OR EXISTS` terms do.

- `before` is a sequence as decimal text; only lower sequences are listed. Text that is not a `u64` refuses with
  `invalid`.
- `slugPrefixes` match the lower-case slug (Postgres `lower`). An empty prefix matches nothing. A prefix that ends
  in `/` matches the slugs that start with it; any other prefix matches the slug itself or the slugs under it.
- `operations` match `authority.attestedOp` (a JSON value that is not a string as its JSON text), else `operation`.
- `slugAllowList` holds exact slugs (case-sensitive) or `<prefix>/*`, which matches the slugs that start with
  `<prefix>/`.

Lengths count characters, as Postgres `left` and `length` do.

## Steps that need one transaction

Three coordinator steps run as one engine transaction (`engine.transaction`, `engine.transactionDirect`). No
`requireTransactions` function exists in `src/`. A Rust brain does not serve `transaction` or `transactionDirect`
(classified `transactions`; `store-members/transactions.ts:12` is `export {}`), so `servedCapabilities()` does not report
`transactions` and each step refuses with `engine_capability_missing` before it opens one.

| Step | Why it needs a transaction |
| --- | --- |
| `claimNextWrite` (journal.ts) | it selects the head under `FOR UPDATE SKIP LOCKED` and stamps the claim in one transaction |
| `compactReceipt` (journal.ts) | it rechecks the receipt under its row lock and releases the counters in one transaction |
| `trueUpRequests` (receipt-true-up.ts) | it locks the counters, then `trueUpReservations` compare-and-sets the reservations and releases the freed bytes |

A true-up with nothing to shrink returns `0` before the check.

## Topology changes

A source lifecycle change (remove, purge, clone, deactivate) records one lifecycle receipt per
(principal, request id). A page write cannot reuse that request id (`assertPageRequestIdentity`), and a
lifecycle retry finds its earlier receipt. Rows are never deleted on this engine.

| JS | Resolves | Mirrors |
| --- | --- | --- |
| `brain.insertTopologyChange(row)` | the stored `TopologyChange`. `constraint_violation` for a state the table refuses, a negative byte count, a malformed UUID, or a request id the principal already used | `insertTopologyChange` |
| `brain.readTopologyChange(principalId, requestId)` | the `TopologyChange` or `null` | `readTopologyChange` |
| `brain.findTopologyChanges(principalId, requestIds)` | `[{ request_id }]` for each listed request id the principal used | `findTopologyChanges` |
| `brain.readTopologyChangeDigest(requestId, sourceId)` | the `digest` of the change with this request id for this source, whichever principal recorded it, or `null`. A request id that is not a uuid refuses | `readTopologyChangeDigest` (source-default-search.ts, the `sources add` replay) |
| `brain.listTopologyRecoveries(hostId, after, limit)` | the changes with a recovery whose `recovery.worktreeId` names a worktree host `hostId` owns, after id `after` when given (null: from the start), in id order, at most `limit`. A host id, cursor or `worktreeId` that is not a uuid refuses with the uuid syntax message; a `worktreeId` that names no worktree, or one another host owns, is left out | `listTopologyRecoveries` (topology-recovery.ts `recoverSourceTopologies`) |

The counter charges that go with a lifecycle receipt, and the settle, supersede and release updates,
stay raw SQL in `topology-receipts.ts`. They run inside `transaction`, which this engine does not serve
yet.

## Housekeeping

The consumer's housekeeping after a write (`persistence-housekeeping.ts`).

| JS | Resolves | Mirrors |
| --- | --- | --- |
| `brain.claimHousekeepingTurn({ op, hostId, intervalMs, leaseMs, consumerKinds, consumerLiveMs })` | `true` when the turn is free (no row, or a stamp older than the interval after a finished turn, or than the lease while one is held); the row is then leased to the caller. No resident consumer is ever live here, so none blocks a claim | `claimHousekeepingTurn` |
| `brain.completeHousekeepingTurn({ op, hostId })` | marks a leased turn done; any other row is left as it is | `completeHousekeepingTurn` |
| `brain.readReceiptBudget(retentionKey, floorDays)` | `{ retention, used, cutoff }`: the config value, the brain counter's terminal bytes, and now minus `floorDays` | `readReceiptBudget` |
| `brain.listCompactableReceipts(retentionDays)` | compactable receipts completed more than `retentionDays` ago with every effect committed and not an unresolved caller refusal, oldest completion first (`(completed_at, sequence)`), at most 100. The open-sync-cursor and newest-sync-receipt exclusions apply to carried managed state; they do not match a native store without those rows | `listCompactableReceipts` |
| `brain.readReceiptCompactionWindow(hours)`, `brain.listReceiptCompactionCandidates(states, cutoff, maxSequence)`, `brain.countKeptFailedReceipts(cutoff)` | the `repair receipt-compaction` reads: now minus `hours` as a UTC ISO time with microseconds and the newest request sequence as text (null on an empty journal); the receipts in `states` with no recovery, not compacted, completed before `cutoff`, at or below `maxSequence` and with every effect committed, leaving out a receipt of a managed-sync run whose cursor is not done or a pass whose outcome is `open`, oldest first; and the count of failed, conflicted and cancelled receipts before `cutoff`. The newest-sync-receipt exclusion applies to carried worktrees; see the managed-carry compaction contract below. `repair receipt-compaction` (`src/core/repair/receipt-compaction.ts:55-97`) reads these with `executeRaw`, which a Rust brain refuses with `raw_sql`; no TypeScript member calls these methods | `readReceiptCompactionWindow`, `listReceiptCompactionCandidates`, `countKeptFailedReceipts` |
| `brain.listReservationsAfter(after, limit)` | `{ id, sequence, compacted }` past `after`, in sequence order | `listReservationsAfter` |
| `brain.listTrueUpRequests(ids)` | the terminal requests among `ids`, in no set order, with `effect_bytes` (the request's effect rows summed as `EFFECT_BYTES_SQL` sums them, as text) and `unfinished` (an effect is `queued` or `running`) | `listTrueUpRequests` |
| `brain.trueUpReservations(rows)` | the bytes given back, as text. Each `{ id, old, kept, effects }` whose request still reserves `old`, still has `effects` effect bytes and has no `queued` or `running` effect now reserves `kept`. The freed bytes, summed per counter (the brain and the request's principal), leave the counters that exist, clamped at zero; each clamped counter adds one to config `persistence.true_up.clamped`. A changed or unknown request changes nothing. `invalid` for a malformed id or effect byte count | `trueUpReservations` |
| `brain.readCapacityForecastInputs(light)` | the counters, the per-day rows (the principal rows, then the lifecycle receipts grouped by writer and UTC day), the history and, unless `light`, the reclaim rows. `tableBytes` is `null` (no relation size) | `readCapacityForecastInputs` |
| `brain.listPendingSegmentedProjections(filter)` | the queued jobs of segmented pages that a projector can take now, as `listPendingSegmentedProjections` returns them | `listPendingSegmentedProjections` |
| `brain.selectProjectionWindowJobs(cursor, retryCooldown)` | the window rows (the recency lane, then the wrapped key-order lane), with `high_water` as Postgres prints a `timestamptz`; the one row of nulls for an empty queue | `selectProjectionWindowJobs` |
| `brain.claimSegmentedProjection(sourceId, slug, claim)` | `claimed` when the page's job takes `claim` (no live `segmented_projecting` claim younger than 60 seconds holds it), `held` when one does, `absent` when the source or the job is missing | `claimSegmentedProjection` |
| `brain.renewSegmentedProjectionClaim(sourceId, slug, claim)` | `true` and the job's time set to now when the job still carries `claim`; `false` otherwise, changing nothing | `renewSegmentedProjectionClaim` |
| `brain.releaseSegmentedProjectionClaim(sourceId, slug, claim)` | a job still carrying `claim` back to `canonical_change` at now | `releaseSegmentedProjectionClaim` |
| `brain.deleteProjectionJob({ sourceIncarnation, slug, revision })` | the job deleted when it is queued at `revision`; a non-uuid incarnation or revision is refused | `deleteProjectionJob` |
| `brain.markProjectionRebuildFailed({ sourceIncarnation, slug, revision })` | a job queued at `revision` and not under a live claim marked `rebuild_failed` at now | `markProjectionRebuildFailed` |
| `brain.listQueuedPageProjections(filter)` | the queued jobs of unsegmented pages a rebuild can take now (`{ jobs, pages }`), with `filter` `{ sourceId?, slug?, slugs?, keys?, after?, limit, model, dims, staleText?, served? }` as `listQueuedPageProjections` (engine-sql/projection-rebuild.ts) reads it; `served: 'waiting'` keeps the pages the activation has not served | `listQueuedPageProjections` |
| `brain.readProjectionJobReason(key)` | the job's reason, or `null` (the rebuild deletes the job with `deleteProjectionJob` above) | `readProjectionJobReason` |
| `brain.readChunkKeepState(pageId, model, dims)` / `brain.clearUnkeptChunkVectors(pageId, model, dims, currentIds)` | the chunk ids whose vector the rebuild keeps for the model and dimensions; the clear drops the vector of every other chunk of the page, in one write | `readChunkKeepState`, `clearUnkeptChunkVectors` |
| `brain.readChunkInputHashes(pageId)` / `brain.clearChunkEmbeddingsByIds(pageId, ids)` / `brain.writeChunkInputHashes(pageId, ids, hashes)` | the contextual-mode proof (`page-state/contextual-proof.ts`): every stored chunk of the page with its recorded embedding input hash; the named chunks' vector and embedding record cleared and marked pending now; each named chunk's input hash recorded (the first hash given for an id wins; lists of different length are refused). The TS member refuses a vector column other than `embedding`. |
| `brain.hasDrainableProjectionJob()` | whether a job of a live inline page of an active source is queued with a reason other than `rebuild_failed`; the TypeScript member refuses the `media` option | `hasDrainableProjectionJob` |
| `brain.readChunkRowsFingerprint(pageId)` | an opaque text that changes when the page's chunk rows (their ids and indexes) change: the row count and the sha256 of the `id:index` pairs. It is compared only with itself, never with the Postgres `hashtext` sum | `readChunkRowsFingerprint` |
| `brain.deleteUnkeptChunks(pageId, keptIds)` | every chunk row of the page whose id is not in `keptIds` deleted | `deleteUnkeptChunks` |
| `brain.listStaleChunkVectors(pageId, model, dims, currentIds)` | in chunk order, the ids of the page's chunks that hold a vector the page no longer accepts: another model (or the bare name at other dimensions), embedded from other text, or not in `currentIds` | `listStaleChunkVectors` |
| `brain.clearChunkVectors(pageId, ids)` | the vector and embedding record of the page's chunks `ids` cleared and marked pending at the transaction clock | `clearChunkVectors` |
| `brain.readProjectionHead(sourceId, slug)` | `{ id, revision, sealed }` of the live page (`sealed`: its text projection is at its knowledge revision), or `null` | `readProjectionHead` |
| `brain.isDeferredReplacementHeld(sourceId, slug, revision, claim)` | whether the page's job at `revision` carries a `chunk_replacement_continuing` claim other than `claim` younger than 60 seconds | `isDeferredReplacementHeld` |
| `brain.renewDeferredReplacementClaim(job, claim)` | the job at its revision given reason `claim` at now | `renewDeferredReplacementClaim` |
| `brain.releaseDeferredReplacementClaim(slug, claim)` | every job of `slug` still at reason `claim` back to `chunk_replacement_deferred`, its time kept | `releaseDeferredReplacementClaim` |
| `brain.hasSegmentedPage(sourceId, slug)` | whether the live page stores a segmented body | `hasSegmentedPage` |
| `brain.rekeyProjectionJob(job, revision)` | the job at its revision moved to `revision` at now; a non-uuid revision is refused | `rekeyProjectionJob` |
| `brain.stampDeferredProjectionJob(job, requeue)` | the job at its revision stamped now, and with `requeue` given reason `canonical_change` | `stampDeferredProjectionJob` |
| `brain.touchUnclaimedProjectionJob(job)` | the job at its revision stamped now unless a live `segmented_projecting` claim holds it | `touchUnclaimedProjectionJob` |
| `brain.deferProjectionJob(job)` | `true` and the job stamped now when it is queued at its revision; `false` otherwise | `deferProjectionJob` |
| `brain.countPendingTextChunks(pageId)` | `{ chunks, chars }`: how many of the page's text chunks have no vector, and their length in characters (as Postgres `length` counts) | `countPendingTextChunks` |
| `brain.probeProjectionWindowCandidates(candidates)` | one `{ i, source_id, archived, page_kind, body_storage }` row per `{ source_incarnation, slug }` candidate, at its index `i`: the source of that incarnation (archived or not) and its live page at the slug (`body_storage` `segmented` or `inline`); each part is `null` when missing; a non-uuid incarnation is refused | `probeProjectionWindowCandidates` |

## Op checkpoints

A resumable op's checkpoint (`src/core/op-checkpoint.ts`): the keys an op already finished, so a run
that stopped midway resumes with only the pending keys. The parent shares the housekeeping key space
(`d 0x02`); a housekeeping op and a resumable op never use the same op name. The child paths sit under
their parent's op and fingerprint, so deleting a parent deletes its paths in the same write, as the
`ON DELETE CASCADE` foreign key does. An op, fingerprint or path with a NUL byte refuses with
`invalid_argument`.

| JS | Resolves | Mirrors |
| --- | --- | --- |
| `brain.readOpCheckpointKeys(op, fingerprint)` | `{ keys, corruptParent }`: the child paths in path (byte) order, then the parent's keys, each key once. A null element is skipped and any other non-text element is its JSON text. `corruptParent` is true when the parent's keys are not an array | `readOpCheckpointKeys` |
| `brain.writeOpCheckpointKeys(op, fingerprint, keys)` | the parent's keys replaced with `keys`, stamped now; the paths stay | `writeOpCheckpointKeys` (`recordCompleted`) |
| `brain.appendOpCheckpointPaths(op, fingerprint, paths)` | the parent created with no keys or stamped now, then each path not yet stored added | `appendOpCheckpointPaths` (`appendCompleted`, `appendCompletedOnce`) |
| `brain.deleteOpCheckpoint(op, fingerprint)` | the parent and its paths deleted; a missing parent is a no-op | `deleteOpCheckpoint` (`clearOpCheckpoint`) |
| `brain.deleteOpCheckpointPaths(op, fingerprint)` | the paths deleted, the parent kept | `deleteOpCheckpointPaths` (`clearOpCheckpoint`) |
| `brain.readOpCheckpointRecords(op, fingerprints)` | each found parent's first completed key (`completed_keys->0`), null for an empty array, in the order named; a fingerprint with no parent adds nothing, and one named twice is read once | `readOpCheckpointRecords` (`readSyncImportProvenances`) |
| `brain.writeOpCheckpointRecords(op, rows)` | each row's parent set to `[record]`, stamped now; the paths stay. A record with a NUL in a string or object key refuses the whole batch with `invalid_input`, writing nothing | `writeOpCheckpointRecords` (`recordSyncImportProvenances`) |
| `brain.readOpCheckpointRecord(op, fingerprint, freshWithinDays)` | `{ completed_keys, updated_at, fresh }` or null: the parent's JSON as stored, its stamp in ISO 8601 with milliseconds (truncated, as `to_char(.., 'MS')` truncates), and whether the stamp is within `freshWithinDays` of the store clock (null when not given) | `readOpCheckpointRecord` (the repair cursor, `loadApprovedSet`) |
| `brain.writeOpCheckpointRecord(op, fingerprint, completedKeys)` | the parent's JSON replaced and stamped now; null deletes the parent and its paths. A payload that is not an array, or that holds NUL in any string or key, refuses with `invalid_argument` | `writeOpCheckpointRecord` (the repair cursor, `saveApprovedSet`, `clearApprovedSet`) |
| `brain.listOrphanConnectorCheckpoints(loadable, before, minAgeDays, stateOp, limit)`, `brain.countConnectorCheckpointsKeyed(keys)`, `brain.deleteOrphanConnectorCheckpoint(op, fingerprint, updatedAt, loadable, before, minAgeDays, stateOp)` | the connector checkpoint parents (`managed-connector`, `managed-connector-retry`) no source can load and no pending connector request names, their count by key, and the delete of one still-orphaned row at an unchanged stamp; `rust/docs/store/repair-bookkeeping.md` | `listOrphanConnectorCheckpoints`, `countConnectorCheckpointsKeyed`, `deleteOrphanConnectorCheckpoint` (`gbrain repair connector-checkpoints`) |
| `brain.addSoakCounterEvent(op, day, kind, n)` | null: the day's parent (fingerprint `day`) created as `[{ day, kind: n }]`, or its first record's `kind` set to its integer value (0 when absent) plus `n`, stamped now; a value that is not an int4, or a sum past one, refuses and leaves the row | `addSoakCounterEvent` (`recordSoakEvent`, engine-sql/soak-counters.ts) |
| `brain.purgeStaleCheckpoints(ttlDays)` | how many parents it deleted: each `d 0x02` parent (housekeeping turns included) stamped more than `ttlDays` days ago that no exemption keeps, with its paths. The exemptions read the rows as they were before the purge. A `ttlDays` that is not a finite number refuses with `invalid_input` | `purgeStaleCheckpoints` (the cycle's purge phase, `bookkeeping-gc.ts`) |

The trust scan's cursor (`trust_scan`, `v1`) is one of these parents, written and read by its own members
(`persistence/trust_scan_cursor.rs`; rust/docs/store/trust.md, "Trust scan state").

Differences from the SQL engines:

- The SQL read names no order; the store lists the paths in path order. `resumeFilter` and every caller
  use the keys as a set.
- `fresh` compares the stamp with the store clock; Postgres compares it with `now()`, the start of
  the reading transaction.
- The purge keeps the exemptions whose data the store has: the ops never purged, the sync delete
  tombstone and identity downgrade while their page has the recorded `deleted_at` (read as
  `::timestamptz` reads the writers' text: ISO with `Z`, or the Postgres jsonb form with the
  session's offset, such as `2026-11-19T09:05:00.123456-08:00`), the rows kept
  while their source incarnation lives, and the managed sync run and manifest rules. The store keeps
  no `source_ingestion_receipts`, so the incomplete-receipt exemption never holds. A recorded time or
  hold count the store cannot read keeps the row, where Postgres fails the whole purge (and the
  caller answers 0).
- The SQL record read names no order; the store answers in the order the fingerprints are named. The
  caller keys the records by page.
- No TypeScript member calls the record methods. `store-members/op-checkpoint.ts` exports only
  `purgeStaleAppliedCaptures`, which answers `0`; `readOpCheckpointKeys` and `deleteOpCheckpoint` are classified
  `persistence_journal` and refuse. The sync import provenance records (op `sync-import-provenance`, one per page:
  `readSyncImportProvenances`, `recordSyncImportProvenances`), the sync holds, their summary and the managed sync
  pass row are written by `src/core/persistence/sync-holds.ts`, `sync-prepare.ts` and their neighbours through
  `executeRaw`, which a Rust brain refuses with `raw_sql`. So on this tree the store's unit test is the only check of the
  tombstone and downgrade exemptions.

## Sync pass pages

A managed sync pass's `I⋈P` read (the native method only: `src/core/engine-sql/sync-pass-pages.ts` does not exist on this tree and no TypeScript file names `readSyncImportPageRows`): the source's pages with a
`source_path`, each with the fields of its `sync-import-provenance` record (fingerprint
`<source>:<incarnation>:<page id>`), in page id order. It reads the pages, their body state and
contextual retrieval mode, the records, and for a deleted page the `sync-delete-tombstone` record and the
committed `managed_sync_delete` requests.

| JS | Resolves | Mirrors |
| --- | --- | --- |
| `brain.readSyncImportPageRows(query, window)` | the rows for `window` `{ ids }` or `{ after, limit }`; `query` carries the Markdown chunker version the SQL statement embeds | `readSyncImportPageRows` |

Differences from the SQL engines:

- Postgres's whole-source cursor (`declareSyncImportPageCursor`, `fetchSyncImportPageCursor`) has no store
  form; both refuse with `raw_sql`. A Rust sync pass stops before them, at the round snapshot.
- A bad id in `{ ids }` refuses with `invalid_input`, as the `::bigint[]` cast refuses.

## Sync run reads

A managed sync run's journal reads and the `sync.admission` statements (native methods only:
`src/core/engine-sql/sync-run-reads.ts` and `sync-admission.ts` do not exist on this tree and no TypeScript file names
these methods): the requests a principal admitted, the two reads of the
`concurrent_write` proof, the row that dates a local `config set sync.admission`, and `sync status`'s two
`effective` probes of a restricted value. A parameter the SQL casts to `uuid` that is not a UUID refuses with
`invalid_input`.

| JS | Resolves | Mirrors |
| --- | --- | --- |
| `brain.readAdmittedWriteRequests(kind, id, requestIds, committedOnly)` | the principal's request rows whose `request_id` is listed, each at most once; only `committed` ones when `committedOnly` | `readAdmittedWriteRequests` |
| `brain.readPageRevisionWriter(pageId, sourceId)` | `{ revision, writer }` (the live `knowledge_revision` as text, the request row id that wrote it), `null` for no page of that source | `readPageRevisionWriter` |
| `brain.readRevisionWriterRequest(id)` | the request row `id` as `{ request_id, operation, kind, state, incarnation, page_id }`, `null` when absent | `readRevisionWriterRequest` |
| `brain.writeSyncAdmissionStamp(op, fingerprint, value)` | sets the checkpoint parent to `[{ value, set_at }]` in one write and resolves `set_at` as jsonb text | `writeSyncAdmissionStamp` |
| `brain.readSyncAdmissionEffects(input)` | `{ pinned, destructive }`: the pass row is `open` and its `lease_token` holds the live drain lease, and a destructive request of the incarnation is queued, running or recovering; each before `setAt` when set | `readSyncAdmissionEffects` |

Differences from the SQL engines:

- `set_at` is the store clock at the moment of the write (`Env::clock_micros`), as `clock_timestamp()` is, not the
  transaction's start (`now_micros`, as `now()`). A request queued earlier in the same transaction carries the start
  as its `created_at`, which the stamp never dates before.
- An unparsable `setAt`, or a pinned pass whose `started_at` does not parse, refuses with `invalid_input`, as the
  `::timestamptz` casts refuse.

## Checkpoint rows

A whole `op_checkpoints` row, read and written as one JSON value (checkpoint_rows.rs). The rows use
the op checkpoint keys (`d 0x02 <op> 0x00 <fingerprint>`), so the purge above and `deleteOpCheckpoint`
see them. No file `store-members/sync-hold-store.ts` exists and no TypeScript member calls these methods; the names in
the "Mirrors" column (`readGitHoldRow`, `writeGitHoldRow`, `replaceGitHoldRow`, `lockGitHoldSummary`, `adjustGitHoldSummary`,
`readSyncPassRow`, `writeSyncPassRow`) appear in no file under `src/`. An op or fingerprint with a
NUL byte reads nothing and refuses a write with `invalid_input`.

| JS | Resolves | Mirrors |
| --- | --- | --- |
| `brain.readOpCheckpointRow(op, fingerprint)` | `{ fingerprint, completed_keys, updated_at }`, or `null` when no row exists | `readGitHoldRow`, `readSyncPassRow`, `countGitHolds` |
| `brain.putOpCheckpointRow(op, fingerprint, completedKeys)` | the row created or replaced, stamped now; its paths stay | `writeGitHoldRow`, `lockGitHoldSummary` (a new summary), `writeSyncPassRow` (a new row) |
| `brain.replaceOpCheckpointRow(op, fingerprint, expected, completedKeys)` | `true` when the row held `expected` and now holds `completedKeys`, stamped now; `false`, writing nothing, when the row is gone or holds anything else | `replaceGitHoldRow`, `adjustGitHoldSummary`, `writeSyncPassRow` (an existing row) |
| `brain.listOpCheckpointRows(op, fingerprintPrefix)` | the op's rows whose fingerprint starts with the prefix (every row for `""`), in fingerprint byte order | `readGitHoldRecords`, `readHeldPageRows`, `readLiveSyncPassRows` |
| `brain.readPageRevisions(ids)` | `{ id, slug, knowledge_revision }` of each listed page, deleted or not, once each in id order; an unknown or negative id answers nothing (`trust/withdrawal_commit.rs`; `readHeldPageRows` joins its page by id through it and reads `knowledge_revision`) | `readPageRevisions` |

`replaceOpCheckpointRow` is the compare-and-replace these rows offer: it lands only on the row the caller read.

Two connector rows have their own store writes (`persistence/connector_attempts.rs`), each one store transaction:

| JS | Resolves | Mirrors |
| --- | --- | --- |
| `brain.recordConnectorSyncAttempt(sourceId, at, seed)` | `false` for an unknown source; otherwise `true` after it stamps the source's first connector sync attempt: a missing `managed-connector-state` row (keyed `connectorStateKey`, the SHA-256 of the sorted compact `{ incarnation, sourceId }`) is created with `seed`, a row whose first record has no `first_attempt_at` gets `at` there, and a stamped row is left as it is | `recordConnectorSyncAttempt` (`engine-sql/connector-attempts.ts`) |
| `brain.writeConnectorDbCursor(key, record)` | the `connector-db-cursor` row `key`: created as `record`, or rewritten as `[{ version: 1, state, last_run }]` with `last_run` kept only when `record` has no `last_run` key (a JSON null is a value, as jsonb `->` reads it) | `writeConnectorDbCursor` (`engine-sql/connector-db-cursor.ts`) |

Both write in jsonb key order, so the rows read back as the same JSON text as on the SQL engines.

## Commit notifier

The resident commit notifier's host lease, host source list, per-source rows and freshness reads
(`src/core/engine-sql/notifier.ts`; `notifier/store.ts` `claimLease`, `readLease`, `holdsLease`,
`releaseLease`, `readNotifierSources`, `writeState`, `writeCoverage` and `recordSyncerHost`;
`notifier/resident.ts` `listHostSources`; `notifier/status.ts` `readSourceFreshness` and the
`gbrain sync status` notifier block), and its wanted markers (`notifier/store.ts` `upsertMarker`,
`attachMarkerJob`, `readMarkers`, `readDueMarkers`, `pruneSatisfiedMarkers`, `clearMarker` and
`settleMarkers`), the sync request's source shape (`notifier/nudge.ts` `sourceSyncShape`), the first-due
clock (`sync-pending.ts` `readFirstDue`) and the drain lease holder's progress (`persistence/sync-lease.ts`).
The notifier code reads and writes these rows with `executeRaw` (`src/core/notifier/store.ts`,
`status.ts`), which a Rust brain refuses with `raw_sql`. `readNotifierStatusRows` and `hasNotifierCoverage` are
BrainEngine members classified `persistence_journal` and refuse; the other names above are not members, and no
TypeScript member calls the native methods below.

| JS | Resolves | Mirrors |
| --- | --- | --- |
| `brain.claimNotifierLease({ hostId, ownerId, kind, pid, leaseMs })` | `{ owner: true, fence }` when the host has no lease row, the row is the caller's (a renewal keeps the fence) or the row expired (a takeover adds 1 to the fence); the row then holds the caller with an expiry `leaseMs` (rounded, at least 1) from now. Otherwise `{ owner: false, holder: { owner_id, fence, resident_kind, pid, expires_at, live } }`. `invalid_argument` for a host id with NUL | `claimNotifierLease` |
| `brain.readNotifierLease(hostId)` | the host's lease row `{ owner_id, fence, resident_kind, pid, expires_at, live }`, or `null` when it has none. `invalid_argument` for a host id with NUL | `readNotifierLease` |
| `brain.holdsNotifierLease(hostId, ownerId, fence)` | `true` only when the host's row is `ownerId`'s, with `fence`, and not expired: the fencing check before a start | `holdsNotifierLease` |
| `brain.releaseNotifierLease(hostId, ownerId)` | sets the row's expiry to now when the row is `ownerId`'s, in one write; another owner's row, or no row, is left as it is | `releaseNotifierLease` |
| `brain.listNotifierHostSourceRows()` | every source that is not archived, in id order: `{ id, local_path, last_commit, bound, owner, root, syncer, config }`. This engine keeps no managed worktree binding, so `bound` is `false` and `owner` and `root` are `null`; `last_commit` is the commit the source's last git sync reached (`advanceSourceCommit`); `syncer` is the host `recordNotifierSyncerHost` recorded, else `null` | `listNotifierHostSourceRows` |
| `brain.readNotifierSources(ids \| null)` | the per-source notifier row of each listed source (every source when `null`) that has one, in id order: the `sync_notifier_sources` columns, timestamps as ISO strings | `readNotifierSources` |
| `brain.writeNotifierState(sourceId, { state, reason, firstDue, attempts, nextRetryInMs, progress, errorGiven, error })` | one write. A first write makes the row (`first_due_at` only for `firstDue: 'keep'`, `attempts` 0 when not given); a later one keeps `first_due_at` (set when null) unless `'clear'`, keeps `attempts` and `last_progress_at` unless given, and replaces the error fields only when `errorGiven`. Nothing for a source that does not exist. `invalid_argument` for a state or number outside the Postgres CHECK and `int` range | `writeNotifierState` |
| `brain.writeNotifierCoverage(sourceId, { head, mode, ownerHostId, ownerKind, ownerPid })` | one write: the observed head, the detection mode and the owner, each with now as its time. Nothing for a source that does not exist | `writeNotifierCoverage` |
| `brain.recordNotifierSyncerHost(sourceId, hostId)` | one write that records the host when it changed; the same host, or a source that does not exist, writes nothing | `recordNotifierSyncerHost` |
| `brain.readNotifierStatusRows(ids \| null)` | each listed source (every source when `null`) that is not archived, in id order, at most 200, with its row (null fields when it has none), `lease_live` (the owner host's lease has not expired) and `lease_expires_at`. `last_commit` is the source's own and `due_markers` counts the source's due wanted markers | `readNotifierStatusRows` |
| `brain.hasNotifierCoverage()` | `true` when some source's row has an observed time | `hasNotifierCoverage` |
| `brain.upsertWantedMarker({ sourceId, intent, wantedHead, requestedBy, jobId })` | one write. A first upsert makes the marker at generation 1 with `first_due_at` now; a later one bumps the generation, takes the new `wanted_head` and requester, keeps `job_id` when none is given, and keeps `first_due_at` unless the source was re-created. The marker `{ source_id, intent, wanted_head, generation, first_due_at, updated_at, requested_by, job_id }`, or `null` for a source that does not exist. `invalid_argument` for an intent other than `freshness`, `pull` or `full` | `upsertWantedMarker` |
| `brain.attachWantedMarkerJob(sourceId, intent, generation, jobId)` | sets the job id only while the marker is still at `generation`, in one write | `attachWantedMarkerJob` |
| `brain.readWantedMarkers(ids \| null)` | the markers of the listed sources (every source when `null`), ordered by `first_due_at`, source id and intent, at most 1000 | `readWantedMarkers` |
| `brain.readDueWantedMarkers(ids \| null)` | the same read, limited to sources that exist and to due markers: a freshness marker that names a head is not due once that head is the source's `last_commit` | `readDueWantedMarkers` |
| `brain.pruneSatisfiedWantedMarkers(ids)` | deletes, in one write, each listed source's freshness and pull markers whose `wanted_head` equals the source's `last_commit` | `pruneSatisfiedWantedMarkers` |
| `brain.clearWantedMarker(sourceId, intent, generation)` | deletes the marker only at `generation`, in one write; `true` when it deleted one | `clearWantedMarker` |
| `brain.settleFreshnessMarker(sourceId, generation, checkoutHead)` | deletes the source's freshness marker only at `generation`, and only when its `wanted_head` is null or the source's `last_commit`, or the `last_commit` equals `checkoutHead`, in one write | `settleFreshnessMarker` |
| `brain.listSourceWantedMarkers(sourceId)` | the source's markers `{ intent, wanted_head, first_due_at, requested_by }`, ordered by `first_due_at` and intent, for the `gbrain sync status` notifier block | `listSourceWantedMarkers` |
| `brain.readFirstDue(sourceIds)` | one row `{ source_id, observed_head, first_due_at }` per listed source that exists, in id order. `first_due_at` is the earlier of the notifier row's `first_due_at` (only when its state is not `idle` and it belongs to the source's current incarnation) and the oldest due freshness marker of that incarnation, else `null`; for `gbrain sources status` | `readFirstDue` |

The drain lease still refuses with `engine_capability_missing`; the notifier logs the refusal once
and keeps running. A source delete removes its notifier row and its wanted markers. A freshness
marker that names a head stops being due once that head equals the source's `last_commit`, and
`pruneSatisfiedWantedMarkers` can then delete it without a drain clearing it by generation.

| `brain.readSourceSyncShape(sourceId)` | `{ local_path, root, bound }` for a source that exists and is not archived, else `null`. This engine keeps no managed worktree binding, so `root` is `null` and `bound` is `false` | `readSourceSyncShape` |
| `brain.readNotifierFirstDue(ids)` | one row per existing listed source (archived included), in id order: `{ source_id, observed_head, first_due_at }`. `observed_head` is the notifier row's at the source's incarnation; `first_due_at` is the earlier of that row's `first_due_at` when its state is not idle and the oldest freshness marker whose `wanted_head` is null or differs from the source's `last_commit` | `readNotifierFirstDue` |
| `readDrainHolderProgress(sourceId, since)` | not served: no file `store-members/write-misc.ts` exists and no file under `src/` or `crates/` names `readDrainHolderProgress` | none |
A source delete removes its notifier row and its wanted markers. The drain lease's holder record and
the notifier's live-job read are in [jobs.md](jobs.md); the source's `last_commit` read is in
[sources.md](sources.md).
## Writer versions

Which binaries admitted and published the retained requests (`writer-versions.ts`), from the
`admitter_*` and `consumer_*` stamps on each request. Postgres reads its cutoff from
`persistence_brain.writer_version_cutoff`, the moment migration 178 started stamping requests. This
engine uses the brain's creation time only without a carried persistence-brain row. A carried non-NULL cutoff replaces that default; a carried SQL NULL stays NULL and yields no recent-writer rows. Carried requests can name a worktree, whose owner supplies an unstamped consumer's host.

| JS | Resolves | Mirrors |
| --- | --- | --- |
| `brain.readWriterVersionCutoff()` | the carried cutoff (including SQL NULL), or the brain's creation time without carried state; `null` without a format record | `readWriterVersionCutoff` |
| `brain.listWriterVersions(limit)` | per role, the latest request of each host and principal (a consumer only for a committed request), newest first (null times first, ties by role, host with no host first, principal, in byte order; of requests with one latest time, the lowest request id names the version), at most `limit` | `listWriterVersions` |
| `brain.recentWriterVersions(days)` | the committed requests published in the last `days`, grouped per role, host, principal and version with a `requests` count; admitters count from the cutoff by admission, consumers by publication; newest first, ties by role, host with no host first, principal and version in byte order. A `days` out of range refuses as `readSegmentedGateEvidence` does | `recentWriterVersions` |
| `brain.readSegmentedGateEvidence(days)` | every writer seen in the last `days`, grouped per role, host, principal, version and segment-reader mark, with `requests`, `first_seen` and `last_seen`, newest first (ties by role, host with no host first, principal, version and mark, in byte order): admitters in any state, consumers of committed requests published in the window (the worktree owner for an unstamped host) and importers per ingest log row (`ingest:<source_type>`, from the `logIngest` writer stamp). No consumer row is stored here, so no `resident` row is answered. A `days` that is not finite or past the interval's 32-bit day field refuses with `interval out of range`, and a window start before 4714 BC (or past this clock's range) with `timestamp out of range`, as the SQL refuses them | `readSegmentedGateEvidence` (writer-versions.ts `segmentedGateEvidence`) |

## Purge effect statements

A purge's Git effect statements (`persistence/purge_effects.rs`, src/core/engine-sql/facts-purge.ts). A fact purge
redacts the Git effects whose commit message quotes the claim (src/core/facts/purge-reasons.ts
`redactGitEffectReasons`); a page purge strips the commit lines of the slug's Git effects (`stripPageGitNotes`). Both
reads join `persistence_effects` to `persistence_requests` and answer the request's client `request_id`, so an effect
whose request record is gone is not listed, as the inner join drops it. `FOR UPDATE OF e` changes nothing here: the
purge runs in a store transaction, which holds the writer until it ends. Rows come in effect id order.

| JS | Resolves | Mirrors |
| --- | --- | --- |
| `brain.listGitEffectsCarryingReason({ sourceId, needle, escaped, foldedJson })` | the source's Git effects whose data, as jsonb text lowered as Postgres `lower()` does, holds one of the three needles | `listGitEffectsCarryingReason` |
| `brain.listPageGitEffectsForStrip({ sourceId, slug })` | the slug's Git effects whose data holds a `commit_line`, `commit_trailers` or `commit_trailer` key (a JSON null counts) | `listPageGitEffectsForStrip` |
| `brain.setPurgeEffectData({ effectId, data })` | replaces one effect's data (`data` is JSON text); an id no effect holds changes nothing, an id that is not a bigint or data with a NUL refuses as Postgres does | `setPurgeEffectData` |

## The page purge's journal statements

The journal statements of a page purge's sweep and intent redaction (`persistence/journal_redaction.rs`,
src/core/engine-sql/page-purge-journal.ts). Every statement reads or writes the request, effect or counter records, so each
is a store call. A request keeps its source and slug, so each read is one scan of the request records. Matching follows
Postgres: the lowered text of a jsonb column is `lower()` of its text form (a SQL NULL and a JSON null are the empty text), an
empty needle matches every request, and the chunk's needles arrive lowercased. A malformed uuid or bigint argument refuses as
Postgres does. Sequences travel as text (a bigint). `lockWriteRequestsById` takes no row lock: the store admits one write
transaction at a time, so the purge's transaction already holds the writer.

| JS | Resolves | Mirrors |
| --- | --- | --- |
| `brain.listRequestsForSlugs(sourceId, slugs, limit, after)` | the source's requests under one of the slugs that are not compacted and still hold an intent, with a sequence past `after`, in numeric sequence order, at most `limit`; rows are `{ id, principal_kind, principal_id, sequence }` | `listRequestsForSlugs` |
| `brain.readJournalCeiling(sourceId)` | the source's highest request sequence as text; `null` when it has no request | `readJournalCeiling` |
| `brain.sweepJournalChunk({ sourceId, needles, after, ceiling, limit, ids, exclude })` | the source's requests with `after < sequence <= ceiling` (no bound for a null `ceiling`), among `ids` when given and but for `exclude`, in sequence order, at most `limit`; of that chunk only the requests whose intent, outcome, error detail or error message holds a needle, or that are still pending (queued, deferred, running, recovering, or holding a recovery record), come back with the 0-based indexes of the needles they hold (`hits`); `scanned` is the chunk's size and `last` its last sequence (`null` when empty) | `sweepJournalChunk` |
| `brain.readEffectBytes(requestId)` | the bytes the request's effect rows hold on its receipt; 0 when it has none | `readEffectBytes` |
| `brain.redactWriteRequestRow({ id, terminalReservation, outcome, errorDetail })` | removes the request's intent and error message, marks it compacted and replaces its terminal reservation, outcome and error detail (`outcome` and `errorDetail` are JSON text, `null` stores none); an id no request has changes nothing | `redactWriteRequestRow` |
| `brain.releaseTerminalBytes(key, bytes)` | lowers the counter's `terminal_bytes` by `bytes` but never below zero; a key no counter has changes nothing | `releaseTerminalBytes` |

## Effect scans

The effect worker's reads before and when it claims effects (`persistence-effect-scans.ts`). Each one joins
`persistence_effects` to the worktrees the host owns. The effect-recovery scan belongs to the worktree
binding and answers no row; the claim read answers the next effect (see "Effect worker"). The arguments are checked as the Postgres casts check them: a host
id that is not a uuid refuses with `invalid input syntax for type uuid: "<id>"`, an `after` that is
not a bigint with `invalid input syntax for type bigint: "<after>"` (or `value "<after>" is out of range
for type bigint`), a fractional limit with the same bigint syntax message and a negative limit with
`LIMIT must not be negative`.

| JS | Resolves | Mirrors |
| --- | --- | --- |
| `brain.listGatedMirrorRequests(hostId, gateCode, allowedCodes)` | the distinct requests (`id`, `source_id`, `request_id`; at most 100) of each withdrawal mirror parked (`failed`, `targets_parked`) on a worktree the host owns, with a target parked under `gateCode`, when every unsettled effect of the request is parked only with codes in `allowedCodes`. Parked targets that are not an array refuse as `jsonb_array_elements` does | `listGatedMirrorRequests` |
| `brain.listEffectRecoveries(hostId, after, limit)` | `[]`: the effect recovery writer has not landed here, so no effect carries a recovery | `listEffectRecoveries` |
| `brain.selectClaimableEffect(hostId, deadOwners)` | the effect row the worker claims next, or `null` (see "Effect worker") | `selectClaimableEffect` |


## Effect retry reads

The reads `gbrain sources writer retry-effects` makes before it authorizes one more attempt
(`engine-sql/effect-retry.ts`; store side `persistence/effect_retry_reads.rs`). Each returns the rows
`SELECT *` returns (`RequestRecord::to_row`, `EffectRecord::to_row`). A request or row id that is not a
UUID refuses, as the SQL's `::uuid` casts do; an effect id that is not a bigint refuses likewise. The
retry's requeue still runs raw SQL, so on this engine only the preview (`--dry-run`) completes.

| JS | Resolves | Mirrors |
| --- | --- | --- |
| `brain.readSourceRequestById(sourceId, id)` | the request row `id` of the source, or `null` | `readSourceRequestById` |
| `brain.listSourceRequestsByRequestId(sourceId, requestId)` | at most two request rows of the source admitted under the client request id, by sequence (two mean the id is ambiguous) | `listSourceRequestsByRequestId` |
| `brain.listRetryTrackedEffects(requestRowId, parkedOnly, failedCodes)` | the request's effects a retry tracks, by kind bytewise: a Git or withdrawal-mirror effect with `parked` or `retried` data; unless `parkedOnly`, a failed effect (an embedding effect only when it failed `source_changed`) and an embedding effect with `parked` data; a failed Git effect with a code in `failedCodes` | `listRetryTrackedEffects` |
| `brain.lockEffectRow(id)` | effect row `id`, or `null`; the store write is already exclusive, so `FOR UPDATE` takes nothing | `lockEffectRow` |

## Publication effects

`brain.insertPublicationEffects({ requestId, revision, sourceId, sourceIncarnation, worktreeId, effects })`
stores a publication's effects (`insertPublicationEffects`), each `{ kind, data, gated }`, in one write.
It resolves the kinds it inserted, in queue order. Every kind is stored, `queued`, with `attempts` 0 and
`next_attempt_at` now, under the next effect id (one above the highest stored id), so ids follow queue
order. A `gated` kind is left out while config `auto_link` or `mcp.remote_auto_links` is off (`false`,
`0`, `no` or `off`, any case, trimmed), and a kind already stored for the request is kept as it is, as
`ON CONFLICT DO NOTHING` keeps it. A request id, revision or incarnation that is not a uuid refuses
with the uuid syntax message; a journal id with no request row refuses `constraint_violation` (the
foreign key), and so does an effect with no kind or no data. A worktree id with no
`persistence_worktrees` row refuses `constraint_violation` the same way when a kind is stored (a kept
duplicate never checks it; see "Worktree rows"). Nothing is
stored on a refusal.

`brain.readRequestEffects(requestId, kind)` resolves `{ kind, state, error_code, outcome, recovering }` for
each stored effect of the request in kind order, or only its `kind` effect when one is named (`readRequestEffects`,
the reads a write receipt makes). A request id that is not a uuid refuses with the uuid syntax message.

`brain.listEmbeddingCandidates(sourceIds, neverRetried)` resolves the embedding effects `gbrain repair
embedding-effects` settles, in effect id order, as `{ effect_id, source_id, slug, request_id, state, attempts,
chars }` (`listEmbeddingCandidates`, embedding_candidates.rs). A candidate belongs to a committed request on one
of `sourceIds`, or on a source that is gone or has a new incarnation; it has no recovery and no execution token;
and it failed, or it is queued and was last updated over an hour ago or carries `repair_requeued_at`. A failed
effect whose code is in `neverRetried` is left out, and so is a failed effect with no code, as the SQL `NOT (...
IN ...)` drops it. `chars` is the `compiled_truth` plus `timeline` length of the effect's `page_id`, the sum over its
`targets` (a target named twice counts twice), or the sum over the source's live pages; 0 when no page matches.
The TypeScript `listEmbeddingCandidates` and the settle step in `src/core/persistence/embedding-settlement.ts`
(lines 73 to 231) run their SQL through `executeRaw`, which a Rust brain refuses with `raw_sql`; no TypeScript member
calls this method.

The effect worker claims and settles these rows (see "Effect worker"). The receipt names a row that
exists, and the write's reservation stays charged until the effect ends.

## Withdrawal effects

`brain.insertWithdrawalEffects({ requestId, sourceId, data })` queues the effects a forget under a write
request leaves (`insertWithdrawalEffects`, the statement `recordFactWithdrawal` sent through `executeRaw`):
one `withdrawal-mirror`, `git` and `embedding` row, in that order, each `queued` with `data`, a null
revision, the source's incarnation and the worktree of the source's binding when the binding names that
incarnation, else a null worktree. It resolves the
kinds it inserted. The request id is stored in canonical lowercase, as Postgres stores a uuid, so the
mirror gate (`readMirrorGateRows`) and the claim order find the rows whatever case the caller sent. An unknown
source inserts nothing, as the statement's `FROM sources` yields no row; a
kind already stored for the request is kept. A request id that is not a uuid refuses with the uuid syntax
message, and a request with no row refuses `constraint_violation` (the foreign key). Inside `transaction`
it is one more write of the withdrawal's store write, so the effects commit with the withdrawal.

## Effect worker

The statements the effect worker sends to claim one effect and to settle its claim
(`persistence-effect-worker.ts`), with the PostgreSQL rules. The store is single-writer, so a read
takes no row lock.

`brain.selectClaimableEffect(hostId, deadOwners)` resolves the effect row with the lowest
(`next_attempt_at`, id) that is `queued`, `running` with an expired claim, or `running` under a dead
owner (`deadOwners` holds `pid:nonce:start` keys; the claim's `host_id` must be `hostId`), that is due
now and not recovering, and that is a withdrawal mirror or belongs to a request with no `queued` or
`running` withdrawal mirror. An effect on a worktree is claimed only when the host owns the active
worktree and the worktree has no fence refresh and no recovery (see "Worktree rows"). It resolves `null`
when no effect is claimable.

`brain.stampEffectClaim({ id, token, ownerJson })` marks the effect `running` under `token` for two
minutes, adds one attempt and stores the claim owner; it resolves the claimed row, or `null` when no
effect has the id. `brain.settleEffect(action, { id, token, slug, outcomeJson, dataJson, reason, delayMs })`
runs one settle statement and resolves `true` when it matched the claim (`id`, `token`, not recovering).
A `null` token matches no row.

| `action` | Sets | Mirrors |
| --- | --- | --- |
| `renewEffectClaim` | the claim's expiry to two minutes from now | `renewEffectClaim` |
| `advanceEffectRow` | `queued`, `after_slug`; an embedding stores `embedding_attempt_base`, another kind drops `target_failures` and `failing_target` | `advanceEffectRow` |
| `completeEffectRow` | `committed` with the outcome, the retry keys dropped; `failed` with `targets_parked` when a target is parked | `completeEffectRow` |
| `retryEffectRow`, `retryBusyEffectRow` | `queued` after `delayMs` with the reason (`writer_busy` and the new data for the busy retry) | `retryEffectRow`, `retryBusyEffectRow` |
| `requeueEffectRow` | `queued` after `delayMs` with the new data and reason | `requeueEffectRow` |
| `parkEffectRow`, `failEffectRow` | `failed` with the new data (`targets_parked`) or the reason | `parkEffectRow`, `failEffectRow` |

`brain.rearmLinksEffects({ sourceId, requestIds, slugs })` queues again, once each, the `links` effects
of requests published together, so a finished batch links pages written in the same batch; see
[remote-links.md](remote-links.md).

`brain.readMirrorGateRows(requestIds)` resolves `{ request_id, state, data }` for each withdrawal mirror
of the requests that is not committed or that has published. `brain.hasRearmableTargets(requestIds, code)`
resolves whether a Git or embedding effect of the requests, `queued` or `failed`, unclaimed, not
recovering and not settled, has a target parked under `code` while its request's withdrawal mirror has
committed. A request id or host id that is not a uuid refuses with
`invalid input syntax for type uuid: "<id>"`, and an effect id that is not a bigint with the bigint
syntax message.

## Idle probe

`brain.probeIdleWork(spec)` answers the consumer's idle probe (`persistence-idle-probe.ts`):
`{ work, projection_work, projection_last, high_water }`. `spec` holds `hostId`, `excludedRoots`,
`publishing`, `retryingTopologies`, `laneRoots`, the projection `cursor`, `abandonedBefore`,
`foregroundPriority` and `effectsPaused` (a maintenance pass holds the effect worker off: no effect row
counts as due, recovering or abandoned work while it is set; writes are unaffected). `work` is true when one of these holds:

- a write the claim may take (`queued`, or `deferred` with its refresh released) is claimable (the
  claim rules above, with `excludedRoots` and `laneRoots`) and is not blocked for writer pool capacity,
  unless `publishing` is set. A running or recovering write is not claimable work;
- a running write that has not published, with no recovery, has an expired claim, on no worktree or on
  one the host owns;
- an effect is due as the probe states it: `queued`, or `running` with an expired claim, due now, not
  recovering, on no worktree or on a worktree the effect claim may take, and a withdrawal mirror or of a
  request whose withdrawal mirror is committed;
- the projection window (`selectProjectionWindowJobs` with the retry cooldown) holds a job of a source
  that is not archived whose page is live markdown or code (`projection_work`);
- a segmented page has a projection job past its retry cooldown;
- with `abandonedBefore`, a running write or effect with no recovery was last written before it.

The probe also has work when, on a worktree the host owns: a write carries a recovery record (unless its
worktree is in `excludedRoots`); an effect carries a recovery and is due; a topology change is
recovering (unless it is in `retryingTopologies`); or a deferred write's refresh or import hold is overdue (see
"Owner scans"). A worktree row is read as described in "Worktree rows". `projection_last` is the last key window row
(`null` when the window is empty) and `high_water` is the newest job's `updated_at` text. A host id that
is not a uuid refuses with the uuid cast message.

## Head-blocker probe

`brain.readHeadBlockerRows({ ids, hostId, priority })` answers `readHeadBlockerRows` (`engine-sql/head-blocker.ts`):
one row per request in `ids` that is `queued`, in no fixed order. `claimable` is the claim rules above for
a consumer on `hostId`, with no excluded or lane roots. `earlier` lists, by sequence, the requests ahead of it
that it may not pass, each as `{ request_id, state, claim_phase, execution_token, claim_lapsed,
publication_started, recovery, principal_kind, principal_id }`, or is `null` when there is none: the pending
requests of the same worktree (of the same source incarnation when the request has no worktree) under the
queued-sync rule with `priority`, and the released deferred ones. `backoff_until` is the stored
`next_attempt_at` while it is later than now. A request on a worktree also answers `owner_host_id` and
`worktree_state` from the worktree row, `fence` (the first refresh of the worktree that is fenced, merged or
recovery-required, as `{ id, state }`), `effect_recovery` (the effects of the worktree that hold a recovery
record, by id), `mirrors` (the ids of its unsettled withdrawal mirrors that cover the request's slug),
`request_recovery` (the requests of the worktree that hold a recovery record, by sequence) and, for a
managed-sync row with `priority` on, `ahead` (the running or recovering foreground requests queued after it).
A request with no worktree has `null` in all of these, as Postgres answers a null worktree. An id or a host id
that is not a uuid refuses with the uuid cast message.

`brain.readRecoveringHeadRow(id)` answers `readRecoveringHeadRow`: `{ ref, owner_host_id }`, the request's
recovery record (the shape of one `request_recovery` entry) and the owner of its worktree, or `null` when the
request holds no recovery record, has no worktree, or its worktree row is gone.

## Graduation blockers

The engine graduation drain's blocker reads (`engine-sql/graduation-drain.ts`, called by
`graduationBlockers` in `src/core/persistence/graduation-drain.ts`), in
`gbrain-store/src/persistence/graduation_blockers.rs`. Failback (`gbrain engine swap --to postgres`)
drains a Rust primary through this check. Each read takes one snapshot and writes nothing.

| JS | Resolves | Mirrors |
| --- | --- | --- |
| `brain.listGraduationPendingRequests()` | `{ request_id, source_id, operation, state, recovering, blocked_reason, owner_host_id }` for each request that is `queued`, `deferred`, `running` or `recovering`, or holds a recovery record, by `sequence`. `owner_host_id` is the owner of the request's worktree, null when it names none or the worktree is gone | `listGraduationPendingRequests` |
| `brain.listGraduationTopologyRecoveries()` | every topology change that is recovering or holds a recovery record, oldest first, as `{ id, operation, source_id, request_id, admission, automatic }` (the shape of the writer-release read, with no 20-row cap) | `listGraduationTopologyRecoveries` |
| `brain.listGraduationEffectRecoveries()` | `{ id, kind, state, error_code, source_id, request_id }` for each effect that holds a recovery record, by id; `source_id` is the request's when the effect names none, and an effect whose request is gone is left out (the inner join) | `listGraduationEffectRecoveries` |
| `brain.listForeignHostBindings(hostId)` | `{ worktree_id, host_id, source_id }` for each host binding of another host, by worktree then host (lower-case uuid text order); `source_id` is the byte-first source bound to the worktree, null when none is. An id that is not a uuid refuses | `listForeignHostBindings` |
| `brain.listDanglingOauthClients()` | the clients bound to a source id no source record holds, by client id in byte order, as `{ client_id, client_name, bound_source_id }`. Removing a source clears its clients' binding (`remove_source_rows`), so the list is empty unless the store is damaged | `listDanglingOAuthClients` |

`hasOAuthBoundSourceColumn` answers true with no store call (every client record keeps the field).
`listPreviewHashCheckpoints(op, previewHash)` reads `brain.listOpCheckpointRecords(op)` and keeps the rows
whose first record's `preview_hash`, as text, is `previewHash`, by fingerprint in byte order.

## Checkpoint validation

The managed sync checkpoint's three reads (`engine-sql/checkpoint-validation.ts`), over the request
records. `brain.readIncompleteSyncReceipt({ worktreeId, runId, superseded, ranges })` answers the
request id of the receipt that blocks the run's checkpoint, or `null`: a request with a recovery
record, else an open (`queued`, `running`, `recovering`) page receipt of the run (`managed_sync_import`
or `managed_sync_delete`), else a non-committed page receipt of the run with no committed receipt of
the same source and run at the same index, that is not in `superseded` and, when it is `failed`,
`cancelled` or `conflict` with no recovery record, is not inside a settled `ranges` pair (inclusive).
`brain.readIncompleteSyncReceiptRows(spec)` takes the same spec and answers up to 20 blocking
receipts by sequence as `{ request_id, slug, state, code, index, recovery }`.
`brain.readOpenPassWork({ worktreeId, selfRequestId, ownRecovery })` answers the first request with
a recovery record (not the stamp's own when `ownRecovery`), else the first other open
`managed_sync_import`, `managed_sync_delete` or `managed_sync_checkpoint` request, or `null`. A
request matches the worktree through the `worktree_id` stored beside the record. A native request
that names a worktree stores it there (`insertWriteRequest` accepts a worktree id once its
`persistence_worktrees` row exists, see "Worktree rows"), so these reads do find the recovery
records, open page receipts and open pass work of a worktree's requests, as Postgres does. They
answer `null` or an empty list only for a worktree none of whose requests holds one, and for a
request that names no worktree. The statements fix no order inside a probe; the store answers in
sequence order. A worktree or own-request id that is not a uuid refuses with the uuid cast message, and a stored
index that is not an integer refuses with the integer cast message. The caller maps a statement
timeout to `checkpoint_validation_timeout`; the store has none.

`brain.listWorktreeBlockerRequests` and `brain.listOpenPassCheckpointBlockers` (the doctor's checkpoint blocker map) read the same
requests and are described in [cli-reads-doctor-terminal.md](cli-reads-doctor-terminal.md), "Open-pass blockers".

## Identity-downgrade read

`brain.readIdentityDowngradeRows({ op, sourceIds })` answers `readIdentityDowngradeRows`
(`engine-sql/sync-status-reads.ts`) from the op's checkpoint rows. A row whose fingerprint is the
decimal id of a page reads when that page is soft-deleted at the record's `old_deleted_at` (parsed as
`::timestamptz` parses ISO with `Z` or the Postgres text form), the record has no `disposition`, the
page is in the record's `source_id`, and, when `sourceIds` is given, in one of them. Text that is not a
time refuses with the cast's message. Rows order by `recorded_at`, then the fingerprint, in byte order.
`new_slugs` lists the live pages of the old page's source at the record's `to` path, in byte order, or
is `null` when there is none. Pages are read one at a time, once per source that an open record names.

## No-op embedding settle

`settleNoopEmbeddingEffects` (`persistence/embedding-noop-settle.ts`) settles, in bulk, queued page
embedding effects whose chunks already carry current vectors. Its four members:

- `brain.probeNoopEmbeddingSettle(from)`: whether a `queued` embedding effect with no attempts and no
  recovery has an id past `from`.
- `brain.lockNoopEmbeddingWindow({ from, limit })`: `{ newest, rows }`, the newest effect id as text,
  then the next `limit` such effects by id as `{ id, page_id }`. `page_id` reads `data.page_id` as
  `::int` does: a value that is not an integer, or one out of the integer range, refuses with the
  Postgres message. The store is single-writer, so the lock has nothing to skip.
- `brain.readNoopEmbeddingCandidates(spec)`: the window effects whose page id is in `spec.pageIds`, due
  now, with none of the data keys `targets`, `source_scan`, `retry_slugs` or `parked`, on no worktree or
  on a worktree the effect claim may take for the host (`spec.hostId`),
  with no withdrawal mirror of the request left to commit, whose page is in the effect's source, live,
  at the effect's revision with its text projection sealed there and stamped with `spec.signature`, and
  whose every chunk has a vector, `embedded_at`, an embedded text hash equal to the md5 of its text and
  the model `spec.expectedModel` (`null` matches a chunk with no model). The store has one vector
  column, `embedding`, and no TypeScript file names this method, so no TypeScript caller chooses another column.
- `brain.settleNoopEmbeddingRows(ids)`: each `queued` effect with no recovery among `ids` becomes
  `committed` with no error, one more attempt, no claim, outcome `{}` and the data keys `retry_slugs`,
  `target_failures` and `failing_target` removed; it returns `{ id, request_id }` for each.

## Owner scans

The write owner's housekeeping reads on each scan tick (`persistence-owner-scans.ts`). Each one joins a
write request to a worktree the host owns (see "Worktree rows"). An id that is not a uuid refuses with
`invalid input syntax for type uuid: "<id>"`; a hold kind other than `refresh` or `import` refuses.

A held write is overdue when it has waited longer than the wait limit since its last update, or longer
than four times the limit (at least four hours) since it was created. A refresh hold stands while its
refresh row (`d 0x10`) is not released and was created before the wait limit. An import hold stands while
the source exists and its `last_commit` still equals the hold's `deferred_import_from`; this engine keeps
no `last_commit`, so only an empty `deferred_import_from` stands.

| JS | Resolves | Mirrors |
| --- | --- | --- |
| `brain.listOverdueHeldWrites(hostId, maxWaitMs, hold)` | the overdue `deferred` writes on owned worktrees held by a refresh or an import, in sequence order, at most 100 | `listOverdueHeldWrites` |
| `brain.lockOverdueHold(hold, id, importFrom, maxWaitMs)` | for `refresh`, `true` while the refresh row `id` exists and is not released (a null id is `false`); for `import`, `true` while request `id` is `deferred` behind `importFrom`, its import hold stands and it is overdue (a null id or `importFrom` is `false`) | `lockOverdueHold` |
| `brain.listOwnerRecoveryHeads(hostId, excluded)` | the oldest `recovering` write of each owned worktree not in `excluded`, oldest update first, at most 16 | `listOwnerRecoveryHeads` |
| `brain.listResumableRefreshes(hostId)` | `[]`: refresh resumption has not landed here. The sync budget only marks rows stale, so it is not sent | `listResumableRefreshes` |
| `brain.getSource(id)`, once per named source | `listSourceLastCommits` answers each named source that exists, in id order; its `last_commit` is the stored sync anchor written by `advanceSourceCommit`, or null before the first advance | `listSourceLastCommits` |


## Projection queue

Every page write updates the queue in the same store transaction, as PGLite's
`gbrain_queue_page_projection` trigger does: a new knowledge revision that is not sealed queues or
re-queues the page's job; a seal, a soft delete or a delete removes it; a rename or a move removes the
job of the old key. `updated_at` is the transaction's clock: the first read of the clock in a store
write transaction is kept for the rest of it, as Postgres `now()` is. Page writes are not the only
writers of jobs: the typed projection members claim jobs (`segmented_projecting`), mark rebuild failures
(`rebuild_failed`), renew deferred-replacement claims (`chunk_replacement_continuing`) and explicitly queue jobs,
so reasons other than `canonical_change` are stored too. The reads apply every reason filter. A store written before
the queue existed has no job for a page it left unsealed, and nothing backfills one: no released Rust
brain predates the queue, so no such store exists outside development.

## Worktree bindings

An unmanaged writer claim (`claimWorktree` in `src/core/persistence/ownership.ts`) records one
worktree per checkout, its paths on this host and the source that lives under it. The claim runs
through `claimWorktreeBinding(engine, body)` in `src/core/engine-sql/worktree-claim.ts`: it opens
`engine.transaction` and gives the body the transaction's `worktreeClaimStore()`. On PGLite and
Postgres that store is the module's SQL. On a Rust brain neither is served on this tree: `worktreeClaimStore` is a
BrainEngine member classified `persistence_journal` (`members/pages.ts:22`) and `transaction` is classified
`transactions` (`store-members/transactions.ts:12` exports nothing), so both refuse with `engine_capability_missing`.
The store calls below are native only. The claim's checks (the source lock, the writer admin lock,
the overlap with this host's other worktrees and the physical-root files) stay in TypeScript. The
store keeps the three rows and refuses what the tables' keys, foreign keys and CHECKs refuse.

| JS | Resolves | Mirrors |
| --- | --- | --- |
| `brain.readOwnerHostBinding(worktreeId)` | the `local_path` of the owner host's binding of the worktree, or `null` for an unknown worktree, one with no owner, or an owner with no binding. A worktree id that is not a uuid refuses with the uuid syntax message | `readOwnerHostBinding` (effect-journal.ts `queuePublicationEffects`) |
| `brain.getWorktreeBinding(sourceId, hostId)` | the source's binding with its worktree's owner, epoch, state and `prepared_at`, and host `hostId`'s paths (null for a null or unbound host); `null` when the source is unbound | `getWorktreeBinding` |
| `brain.isSourceClaimed(sourceId)` | whether a binding names the source at its current incarnation | `isSourceClaimed` |
| `brain.listHostWorktrees(hostId)` | host `hostId`'s bindings with their worktree's owner: the claim's overlap read | the claim's overlap statement |
| `brain.readWorktree(id)`, `brain.readHostBinding(worktreeId, hostId)` | `{ owner_host_id, state }`; `{ local_path, coordination_path }`; `null` when absent | the physical-root reads |
| `brain.listHostRepositoryRoots(hostId)` | `[{ local_path, source_id }]`: each host binding of `hostId`, joined to the source bindings of its worktree (`source_id` null with none), by local path in byte order, then source id | `listHostRepositoryRoots` (doctor `foreign_writers`) |
| `brain.listPendingGitEffectPaths(hostId)` | `[{ rel, source_path, worktree_path }]`: each queued or running `git` effect whose data names a `relative_path`, with its source's local path and its worktree's local path on `hostId` (null without a host or a binding), at most 10,000, in effect order (Postgres sets none) | `listPendingGitEffectPaths` (doctor `foreign_writers`) |
| `brain.insertWorktree(row)`, `brain.insertHostBinding(row)`, `brain.insertSourceBinding(row)` | the row is stored with the column defaults the SQL relies on. `constraint_violation` for a taken key, an unknown worktree, or a state or Git-durability value the CHECK refuses | the claim's three `INSERT`s |
| `brain.stampWorktreeHeartbeats(hostId)` | the number of worktrees `hostId` owns, each stamped now | `stampWorktreeHeartbeats` |
| `brain.listHostRootBindings(hostId)` | one row per source bound under a worktree `hostId` binds, `topology_generation` as text | the first half of `listManagedRootBindings` |
| `brain.writerAdminStateText()` | the writer topology document as jsonb text, from one snapshot: see "Writer admin state" below | `readWriterAdminState` (`WRITER_ADMIN_STATE_SQL`) |
| `brain.preparedTransferWorktree()` | the first worktree id, in key order, that is `draining` with a manifest; `null` when none is | the writer lock's prepared-transfer check |
| `brain.readWorktreeOwner(id)` | `{ owner_host_id, owner_epoch, state, manifest }`, `owner_epoch` as text; `null` when absent | the transfer's `SELECT … FOR UPDATE` |
| `brain.readWorktreeManifest(id)` | the worktree's manifest; `null` when it has none or is absent | `readWorktreeManifest`, the accept's read before its transaction |
| `brain.worktreePublicationPending(id)` | whether a request on the worktree is `running` or `recovering` or holds a recovery record, or an effect on it holds one | the transfer's pending-publication check |
| `brain.markWorktreeDraining(id, manifest)`, `brain.reactivateWorktree(id)` | the worktree is `draining` with the manifest plus `prepared_at` (now, jsonb `timestamptz` text); `active` with no manifest. A missing worktree changes nothing; a manifest that is not an object is `invalid_argument` | the transfer prepare and cancel `UPDATE`s |
| `brain.upsertHostBinding(row)` | the host binding has the row's paths; an existing binding keeps its Git durability, a new one has none. `constraint_violation` for an unknown worktree | the accept's `INSERT … ON CONFLICT DO UPDATE` |
| `brain.contentReceiptRows(worktreeIds, hostId, sourceIds)` | one row per source bound to one of the worktrees (only `sourceIds` when not null) at its current, unarchived incarnation, with a binding on `hostId` and a `shared_skills.content.v1.<source>.<incarnation>` config row: `{ source_id, incarnation, relative_path, local_path, brain_id, key, value }`, source ids in byte order; none for a brain without an id | the content-receipt join of `rebindContentReceipts` |
| `brain.swapConfigValue(key, value, expected)` | sets the config row only while it holds `expected`; whether it did | the receipt's compare-and-set `UPDATE config` |
| `brain.acceptWorktreeOwner(id, hostId)` | `hostId` owns the worktree at the next epoch, `active`, heartbeat now; the manifest is kept. A missing worktree changes nothing | the accept's `UPDATE persistence_worktrees` |

A source binding has no foreign key to its source, as on Postgres: a removed or re-created source
leaves its binding, and the readers compare incarnations. Only a writer release deletes binding rows
("Writer release" below); no rebind or source purge runs here.

### Writer admin state

`readWriterAdminState(opts?)` and `writerAdminStore()` are the BrainEngine members of
`src/core/engine-sql/writer-admin.ts`; `writerAdminTransaction(engine, body)` there opens
`engine.transaction` and gives the body the transaction's `writerAdminStore()`. `persistence/admin-intent.ts` hashes the state text for a
reviewed `--expected-state` check (`writerAdminState`, `assertWriterAdminState`). The writer lock
(`admin-lock.ts` `writeWriterAdminLock`) and a writer transfer's prepare, accept and cancel
(`ownership.ts`) run as a `writerAdminTransaction` body over that store. An accept reads the
prepared manifest with `readWorktreeManifest` before its transaction, and rebinds the content
receipts through the store's `contentReceiptRows` and `swapConfigValue`
(`shared-skills/receipt-root.ts`). The store has
the methods for that, but this engine serves only the state read: `store-members/writer-admin.ts` exports
`readWriterAdminState` (lines 11-14, `brain.writerAdminStateText()`) and no `writerAdminStore`, and
`store-members/transactions.ts` exports nothing (line 12). The transaction-backed writer lock and transfer calls above
therefore still refuse a Rust brain until those members are wired.
`lockBrain` and `{ lock: true }` do nothing: the store runs one write transaction at a time, so a
state read in a transaction holds until it commits. `now()` is this process's clock in the SQL
engines' format.

The document has the SQL's keys and row shapes. Source ids, binding source ids and lock ids sort in
byte order on every engine (`COLLATE "C"` in the SQL). An empty table is `null`, as `jsonb_agg`
over no rows gives. Two parts differ from a SQL brain:

- **`brain`.** `enabled` and `mode_epoch` are the stored brain mode (`d 0x09 0x04`, "Writer
  release" below). `skill_bundles_enabled` and `writer_protocol_floor` are the stored shared-publication flag
  (`shared_skill_publication.rs`): false and 1 on a store that never turned publication on, and what activation or a
  managed carry's adoption of the primary's flag wrote after that, so a reviewed state goes stale when publication
  turns on, as on the SQL engines. A store with no brain id has no row, so `brain` is `null`.
- **The digest.** Each brain has its own id, so a state reviewed on one brain never matches
  another, on any engine.

The writer claim path (`claimWorktree` in `src/core/persistence/ownership.ts`) runs on `worktreeClaimStore` and
`writerAdminStore`, and neither is served on a Rust brain on this tree. The writer release calls ("Writer release"
below) are not served either.

A claim that finds a wedged reservation (its coordination lock recorded inside the checkout) repairs it in one
claim-store transaction (`persistence/coordination-lock.ts` `repairWedgedReservation`); that claim store is
`worktreeClaimStore`, which a Rust brain does not serve on this tree. The store's `brain_id` and worktree records are native only.

## Writer status

`gbrain sources writer status`: `src/core/engine-sql/writer-status.ts` holds only the row types
(`WriterStatusRows`, `OnboardingSourceRow`, `BlockingEffectRow`) on this tree, and no TypeScript file names the reads
below. The store answers four of them natively in `persistence/writer_status.rs`
(`brain.writerDiagnosticRows`, `writerStatusRows`, `onboardingSources`, `blockingEffectRows`,
`writer_status.rs:338-373`); no TypeScript member calls them.

- `readWriterDiagnosticRows(abandonedCutoff, excludedOrigins)`: the request, counter and claim row
  sets of the diagnostics block. A running claim untouched since the cutoff is abandoned. A cutoff
  that is not an ISO time refuses, as the SQL cast does. The blocker list also holds a request
  that carries a recovery record, whatever its state.
- `readWriterStatusRows(hostId, sourceId)`: the source bindings with the host's root, and the
  stopped retire requests.
- `listOnboardingSources(sourceId)`: the active sources of the onboarding preflight.
- `listBlockingEffectRows(sourceId, limit, recoveringOnly)`: the effects that keep the brain from
  quiescing, by id.

`listActiveWorktreeRefreshRows(sourceId)` has no store method; no file under `src/` or `crates/` names it.

The status's queue and movement reads, three of them shared with the persistence doctor checks
(`src/core/engine-sql/doctor-persistence.ts`), are answered by `persistence/writer_status_queue.rs`:

- `listStalledCatchupRows(sourceIds, stallMs)`: per source, the queued `writer_busy` effects that
  carry `busy_since`, how many waited longer than `stallMs`, the oldest `busy_since` and the most
  `busy_retries`. A `busy_since` that is not a time, or a `busy_retries` that is not an integer,
  refuses as the SQL cast does.
- `listParkedGroupRows(sourceIds)`: the parked targets of the unsettled `targets_parked` Git effects
  per source, target error code and former binding (`binding_changed`, `source_replaced`, or null
  while the effect's binding holds), with the counts, the least rule, the worktrees, the first five
  request ids and the source's current worktree.
- `listSourceBindingsForMovement(sourceIds)`: each source binding whose source still has the bound
  incarnation, with its worktree's owner.
- `readSourceMovementRows(binding)` (`src/core/engine-sql/applied-watermark-reads.ts`): one
  binding's managed-sync watermark (the newest committed completion under the incarnation, a null
  completion first as `DESC` sorts it, and the queued or running managed-sync requests with the
  oldest), its head unfinished request (the running one first, then by sequence) and its git hold
  summary counters.
- `countParkedEffects(sourceIds)` and `listParkedEffects(sourceIds)`: the unsettled effects that
  recorded a parked target, counted, and the first 20 by id with their request row and whether the
  binding they were parked under is gone.
- `listGitPushHoldRows(codes, sourceIds)`: the held Git effects (queued, running or failed, no
  recovery, not settled) whose code, or a parked effect's first parked target code, is one of
  `codes`, per source and worktree: the worktree's first host path, whether the source is bound
  elsewhere now, the retrying and parked counts, the codes and the oldest request.
- `readLiveSyncJobId(sourceId)`: the active `sync` job, outside the drain lease queue, with a live
  lock that drains the source (by `sourceId`, `source_id`, or else `repoPath`), oldest started first.

Text keys sort in byte order on every engine (`COLLATE "C"` in the SQL). Ages are whole
milliseconds, rounded as `EXTRACT(EPOCH ...)*1000` cast to bigint rounds.

## Writer release

`gbrain sources writer deactivate` and `activate` (`src/core/persistence/deactivation.ts`,
`activation.ts`, `pre-activation-release.ts`) and the counter charges of a topology receipt
(`topology-receipts.ts`) are the callers the native release methods are built for. On this tree no
TypeScript file calls `setBrainEnabled`, `releaseWorktreeBindings` or the native `addPersistenceCounters`, and the
only TypeScript call of `brain.writerReleaseRows` is the `brain_mode` read behind `readManagedModeRows`: `store-members/writer-release.ts` does not exist, `writerReleaseStore` appears only in
`src/core/engine-sql/writer-release.ts`, and the BrainEngine member `addPersistenceCounters` is classified
`persistence_journal` (`members/pages.ts:26`) and refuses on a Rust brain. The one release read served is
`readManagedModeRows`, which reads `kind: 'brain_mode'` (`store-members/persistence.ts:9-15`). Each
`writerReleaseRows` read is one `brain.writerReleaseRows({ kind, ... })` call (`persistence::ReleaseRead`) with the rows of the
SQL it replaces. `writerProtocolCount` is 0 in the store: no writer protocol registration exists there.

| JS | Resolves | Mirrors |
| --- | --- | --- |
| `brain.writerReleaseRows({ kind: 'blocking_requests', limit })` | the first `limit` requests that are outstanding or hold a recovery record, by sequence | `BLOCKING_REQUESTS_SQL` |
| `kind: 'recovering_topology_changes'` | the first 20 topology changes `recovering` or holding a recovery record, oldest first | `RECOVERING_TOPOLOGY_SQL` |
| `kind: 'release_effects', which` | the first 50 effects by id, `blocking` (queued, running or recovering) or `failed` (failed, no recovery record, not settled), joined to their request by its internal id | `BLOCKING_EFFECTS_SQL`, `FAILED_EFFECTS_SQL` |
| `kind: 'has_recovering_effect'` | whether an effect holds a recovery record | the deactivation's recovery check |
| `kind: 'live_leases'` | the unexpired cycle locks that are not page embedding leases, by id | `LIVE_LEASES_SQL` |
| `kind: 'live_worktree_roots'`, `'claim_roots'` | each worktree that is not retired, or each source binding, with each host root (one null root when none) | `LIVE_WORKTREE_ROOTS_SQL`, `CLAIM_ROOTS_SQL` |
| `kind: 'bound_source_ids'`, `'source_binding_count'`, `'live_bound_source_count'` | the bound source ids, their count, and the count whose incarnation is live | the binding reads |
| `kind: 'configured_sources'`, `'source_local_paths'`, `'host_binding_roots'` | the sources that are not archived (`{ id, incarnation, local_path, kind }`, by id), every source local path, every host root | `SOURCES_SQL` and the path reads |
| `kind: 'retired_deactivations'` | `[{ outcome }]` of every committed `writer_deactivate` topology change | `listRetiredDeactivations` |
| `kind: 'brain_mode'` | `{ enabled, mode_epoch }`, the epoch as text | the brain row read |
| `kind: 'audit_pages', sourceId, after, limit` | the source's live markdown pages after `after`, by slug, with `bytes` (null for a segmented body) | the activation preview's drift-audit read |
| `brain.setBrainEnabled(enabled)` | moves `mode_epoch` by one and returns it as text; the first enable records `activated_at_us`. `invalid_argument` on a store with no brain id | `ENABLE_SQL`, `DISABLE_SQL` |
| `brain.releaseWorktreeBindings(ids \| null)` | retires the named worktrees (or all), deletes every source binding and the named worktrees' host bindings (or all) | the release `UPDATE` and `DELETE`s |
| `brain.addPersistenceCounters(key, delta)` | adds each column of `delta` to counter row `key`; a missing row changes nothing; a column below zero is `constraint_violation` | `ADD_COUNTERS_SQL` |

Differences from a SQL brain: slugs and source ids sort in byte order; the store keeps no
`database_only_reason` (always null); an audit page's frontmatter size is its compact JSON text
(only the audit's 5 MB skip reads it). The Rust engine does not report `managed_persistence`
(`readOwnerHostBinding` is classified with it, `members/persistence.ts:28`, and refuses), so nothing on this tree
writes an activated Rust brain through the journal.

## Publication journal

A write to a worktree-bound source publishes its file around a request-row recovery record
(`src/core/persistence/coordinator.ts` publishMutation and recoverPublication, `journal.ts`
prepareRecovery, clearResolvedRecovery and markRecovering, `page-prepare.ts`, `ownership.ts`
guardOwnership, `effect-journal.ts`, `staging.ts` upgradeRecoveryStaging). Those reads and writes
run on the BrainEngine member `publicationJournalStore()` of
`src/core/engine-sql/publication-journal.ts`. A Rust brain does not serve it: the member is classified
`persistence_journal` (`members/pages.ts:28`) and refuses, and no file `store-members/publication-journal.ts` exists.
The native store has the calls: each read is one `brain.publicationJournalRows({ kind, ... })` call
(`persistence::PublicationRead`, `crates/gbrain-store/src/persistence/publication.rs:470`) and each write one
`brain.publicationJournalWrite({ kind, ... })` call (`persistence::PublicationWrite`, `publication.rs:475`);
`brain.readWorktreeOwner(id)` is the owner read. No TypeScript member calls them.

| JS | Resolves | Mirrors |
| --- | --- | --- |
| `publicationJournalRows({ kind: 'held_behind_import', sourceId, slug, sequence })` | the `deferred_import_from` of the earliest `deferred` request to the page before `sequence` whose import is the source's last commit (`''` when none), or null | compareFileTarget's held-first read |
| `kind: 'recovery_blocker', worktreeId, excludeId` | whether another request on the worktree, or an effect on it, holds a recovery record | publishMutation's recheck |
| `kind: 'owner_path', worktreeId` | the owner host's `local_path`, or null with no owner binding | the Git effect target read |
| `kind: 'recovery_staging', table, id` | `{ recovery, recovery_bytes, source_id }` of the request (uuid) or effect (number), or null | upgradeRecoveryStaging's locked read |
| `publicationJournalWrite({ kind: 'record_recovery', id, executionToken, recovery, bytes, keys, checked })` | `checked`: records and reserves only on a `running` row under the token with no record, true when it did. Otherwise reserves on `keys` and records by id and token, true when the row matched | prepareRecovery's two statements |
| `kind: 'clear_known_recovery', id, keys, recovery` | clears a terminal row's record that is still exactly `recovery` and releases its bytes; true when it did | clearResolvedRecovery's known clear |
| `kind: 'clear_recovery', id, keys, bytes` | releases `bytes` from `keys` and clears the row's record | clearResolvedRecovery's checked clear |
| `kind: 'mark_recovering', id, executionToken, reason, errorCode, errorMessage, errorDetail` | a `running` or `recovering` row under the token goes `recovering` with `reason`; the first error is kept | markRecovering |
| `kind: 'publication_started', id` | stamps `publication_started` and returns the row, or null | the publication's row stamp |
| `kind: 'block_capacity', id` | a `running` or `recovering` row with a record takes `writer_pool_capacity`; the row, or null | recoverPublication's capacity wait |
| `kind: 'block_recovery', id, reason` | a live row goes `recovering`, a terminal one keeps its state; both take `reason` | recoverPublication's refusal |
| `kind: 'requeue_recovered', id, kept, clearError` | the row goes `queued` with no claim, record or stamp; `kept` replaces the outcome; `clearError` clears the error | recoverPublication's requeue |
| `kind: 'grow_recovery_staging', table, id, recovery, extra` | replaces the record and adds `extra` to the row's `recovery_bytes` | upgradeRecoveryStaging's update |

A counter release below zero is `constraint_violation`, as the CHECK (>= 0) refuses it; a missing
counter row changes nothing. recoverPublication and upgradeRecoveryStaging move the counters through
`addPersistenceCounters` ("Writer release"). A bound write is admitted through `requireManagedPersistence` (`journal.ts`
admission), which a user's Rust brain refuses while `managed_persistence` is held; the managed-mode
families beside this one are in `managed-mode.md`. The owner pending-wait read in `owner-activity.ts` stays raw SQL.

## Upkeep

`persistenceUpkeepStore()` (`src/core/engine-sql/persistence-upkeep.ts`, store `persistence/upkeep.rs`, one
`persistenceUpkeep(op, args)` binding) carries the write journal's upkeep statements:

- Receipt compaction (`compactReceipt` in `src/core/persistence/journal.ts`): `lockCompactionReceipt` answers the
  request row with `eligible_age` (null for a receipt with no completion time when a cutoff is given, as SQL's NULL
  comparison is), `open_cursor` (a `managed-sync` checkpoint of its run whose cursor is not done) and `open_pass` (a
  `managed-sync-pass` checkpoint of its pass whose telemetry outcome is `open`), or null; `hasUnfinishedEffect`,
  `requestEffectBytes` (`EFFECT_BYTES_SQL` summed, as text), `newestSyncReceiptId` (the worktree's newest committed
  `managed_sync_*` request by completion time, then sequence), `markReceiptCompacted` (no intent, no error message,
  compacted, the reservation given; `updated_at` unchanged) and `releaseTerminalBytes` (each named counter once, never
  below zero). `limitCompactionWaits` sets Postgres's transaction-local waits and changes nothing here: the store
  runs one write transaction at a time.
- Effect claim upkeep (`rearmWithheldTargets` and `effectClaimKeeper` in `src/core/persistence/effect-journal.ts`):
  `lockRearmableEffects` is `REARMABLE_SQL` (the same rule as `hasRearmableTargets`), in id order; `rearmEffect`
  queues an unclaimed effect with no recovery again, due now, with the data given; `renewHeldEffectClaim` renews a
  running claim under its token for two minutes, also while the effect holds a recovery record.

- The preparation-attempt counters (`floorPreparationAttempts`, `chargePreparationAttempt` in journal.ts): a floor
  raises a queued or running request's count to the limit; a charge adds one to a request running under the token and
  answers the new count (null when no claim matched).
- A write receipt's health facts (`writeHealthFacts`): `readHealthFacts(roots)` answers each root, a worktree id or
  `db:<source incarnation>`, with its head request (the first pending one by sequence: queued, running or recovering, a
  held recovery record or, on a worktree, a released deferred write), the first started sequences, and the recovery,
  owner and inspection flags, as the SQL's lateral join does. An uppercase worktree id matches no row, as `w.id::text`
  does not.
- The segment sweep's owned sources (`sweepSegmentStorage`): `listOwnedBoundSources(hostId)`, the sources bound to an
  active worktree that host owns, in source id order.
- An effect attempt (effects.ts): `nextScanSlug` is the next slug of the source in byte order (soft-deleted pages
  included, as the SQL reads `pages` unfiltered), `effectRecovering` whether the effect holds a recovery record (null
  for no effect), and `recordSkippedTarget` appends to the effect's `skipped` list under its claim token while the list
  is shorter than the limit. `recordFailure`'s source read is the existing `readSourceMembership`.
- The queue vacuum (`vacuumPersistenceQueues`) runs on PGLite only, so a Rust brain answers 0 with no store call, as
  Postgres does (`test/persistence-upkeep-rust-noop.test.ts`).

Pinned by `test/engine-parity/receipt-compaction-step.test.ts`, `test/engine-parity/effect-claim-upkeep.test.ts` and
`test/engine-parity/journal-upkeep-steps.test.ts`.

## Members with no stored state

| Member | On a Rust brain | Why |
| --- | --- | --- |
| `readLedgerSource(sourceId, opts?)` | refuses: classified `persistence_journal` (`members.ts:321`) and not exported from `store-members/` | The native `brain.readLedgerSource` (`crates/gbrain-napi/src/families/belief_ledger.rs:215`) exists; no TypeScript member calls it. |
| `listHostConsumerRows(hostId, opts?)`, `probeLiveConsumerRows(probe, opts?)` | not BrainEngine members on this tree; they appear only in the typed-read list of `src/core/statement-deadline.ts:108-119` | The store keeps no consumer heartbeat rows and has no method of these names. |
| `renewConsumerRow(renewal, opts?)`, `deleteConsumerRow(key, opts?)` | no file under `src/` or `crates/` names them | The store keeps no consumer heartbeat rows. `stampWorktreeHeartbeats` is a native method (`crates/gbrain-napi/src/families/worktrees.rs:215`); no TypeScript member calls it. |
| `lockEffectGuard(worktreeId)` | served (`store-members/effect-worker.ts`): `null` with no worktree; otherwise `brain.readWorktreeOwner(worktreeId)` as `{ owner_host_id, state }`, or `null` when no worktree has the id; a non-uuid id refuses as `::uuid` does | The store runs one write at a time, so the SQL guard's share locks have nothing to wait for. |
| `requireSynchronousCommit()` | refuses: classified `transactions` (`members/foundation.ts:8`) | A store commit makes every write durable before it returns (`kv.rs` `commit`), so the store has no asynchronous commit to turn off. |

## Managed carry

These native store and napi calls do not enable managed engine swap by themselves. The TypeScript swap orchestrator
lands separately; a release without that caller still refuses a managed swap. The contract below describes the store calls.

A managed brain (one with persistence state) moves to the Rust store with its persistence relations as native records,
not as a replay: the engine swap run sends rows in the seed's Postgres-text row format and the store writes the records
the native readers return (`crates/gbrain-store/src/persistence/carry.rs`, `carry/rows.rs`). It is not part of the seed
plan: `seed.rs` `GROUPS`, `plan()` and `not_copied` are unchanged, and the carry has its own plan. Every write is a
seed-trust write for one run. Another run's installed fence refuses it with `engine_swap_write_fenced`; releasing that
fence permits a retry, unless a prior acceptance sealed the carry. A seal never clears when a fence is released.

Accepted, named loss: a trigger on a carried SQL relation that is disabled and enabled again inside one owner
transaction cannot be detected by the change tracking: a change made while it was off is not in the delta. The swap
does not defend against a table owner who does this.

| Member | What it does |
| --- | --- |
| `managedCarryPlan()` | `{ version: 1, relations: [{ relation, key, columns, carry }] }`. `carry` is `rows` (stored as records) or `derived` (validated and digested, nothing stored per row). Read only; needs no seed. |
| `carryManagedRows(seedId, runId, relation, rows, digests)` | `{ stored }`. Upserts by key and stores one digest entry per row under the carry's own prefix. `invalid_argument` for an unknown relation or column, a missing column, or digests that do not align or are not hex. A run id that differs from the one the carry holds refuses with `invalid_state`. Each entry is checked against its row (see "Entries are derived"). |
| `carryManagedDelete(seedId, runId, relation, sorts)` | `{ deleted }`. Removes the records and digest entries for the hex sort keys. An effect record is removed only when its stored id matches the entry, so a delete then insert that reorders keys cannot remove the new row. |
| `carryManagedClear(seedId, runId, relation)` | `{ cleared }`. Removes every carried record of the relation and all its digest entries in one write, so a run can restart the relation's pre-copy. A derived relation clears its entries only. `persistence_brain` resets the mode record and the shared-skill flag; it does not undo the identity adoption below. |
| `carryManagedEntries(seedId, relation, sorts)` | `[{ sort, digest \| null }]`. |
| `carryManagedDigest(seedId, relation)` | `{ rows, digest }` over the digest entries, with the `relationDigest` algebra (`u32be(len sort) \|\| sort \|\| digest32`, in sort order). |
| `carryManagedFinish(seedId, runId, primaryNow?, primarySequenceFloor?)` | `{ relations: [{ relation, rows, digest }], floors }`. Idempotent. `primaryNow` is the primary's clock as an ISO-8601 instant (optional; a malformed one is `invalid_argument`); it tells a lapsed consumer from a live one (see "Consumers"). |

Which relations are `rows` and which are `derived`:

- `rows`: `op_checkpoints`, `op_checkpoint_paths` (the `created_at` column has no native home: it is validated and not
  stored), `persistence_brain`, `persistence_host_bindings`, `persistence_counters`, `persistence_effects`,
  `persistence_local_writers`, `persistence_requests`, `persistence_source_bindings`, `persistence_topology_changes`,
  `persistence_worktree_refreshes`, `persistence_worktrees`, `sync_wanted_markers`.
- `sync_wanted_markers`: the marker's `job_id` is not carried (stored null): the primary's `minion_jobs` ids name no job
  in the Rust store, and a Rust job that took the same id would read as this marker's sync job. The row's digest entry
  still covers the `job_id` the primary holds.
- `persistence_brain`: `enabled`, `mode_epoch` and `activated_at` go to the brain mode record. The shared-skill flag
  record is not written per row: finish adopts it (see "The shared-skill flag"). `brain_id` and `writer_version_cutoff` are adopted by finish into the store's format record: a different
  id sets `rotated_from`, a non-NULL cutoff sets `created_at_us`, and `FORMAT` on disk follows. SQL NULL remains a null writer-version cutoff.
- `derived`: `persistence_writer_protocols` (each row is validated and its worktree checked at finish; the per-row
  `protocol_version` and `registered_at` have no native record, and keeping them would need a new record kind),
  `git_canonical_brain` (`strict_sources` must equal the number of sources whose `config.canonical` is `git`; an absent
  row is accepted), `persistence_consumers` (a row is validated and its digest entry kept; finish refuses a live consumer, see "Consumers").

`carryManagedFinish` requires exactly one carried `persistence_brain` singleton. It refuses an explicit transaction
before any identity publication. It rebuilds what derives from the carried records and refuses what it cannot rebuild:

- the request-id index (`j`), the `journal_outstanding` counters (brain and per principal, non-terminal requests only)
  and `next_sequence`, which it raises above the largest carried sequence and above the primary's sequence floor
  (below); duplicate sequences or request keys refuse;
- the effect order index (`d 0x06`); duplicate effect ids refuse, and each effect's `request_id` must be a stored
  request. Effect id gaps are not kept: the next id is the largest plus 1. Negative effect ids and JSON-null effect recovery
  refuse the whole input batch with `invalid_argument`;
- local writers must have unique `credential_hash` values;
- every `rows` relation's native records match its digest entries: each entry's record exists, and the relation holds no
  other record under its prefix, so the counts are equal. A mismatch refuses with `invalid_state` and a message that
  starts `carry_native_mismatch: <relation>: <n> digest entries, <m> native records` and names the first sort key (or
  record key) at fault. Each entry also holds the SHA-256 of the native record as the carry wrote it, and finish
  compares it with the record it finds: a record a native writer changed after the copy (a mode change, a counter bump,
  a request that moved state) refuses with `invalid_state` and a message that starts `carry_native_changed: <relation>:`
  and names the record key and entry sort. An entry an earlier build wrote has no fingerprint and refuses the same way
  (carry the relation again). A derived relation holds no record, so it has none. `persistence_brain` checks the mode
  record only (not the shared-skill flag record);
- `floors` is `{ next_sequence, max_sequence, requests, outstanding, effects, max_effect_id, brain_id, shared_publication, stale_consumers }`.

The `rows` and `digest` it returns per relation are computed from the digest entries the caller sent, not from the native
records re-encoded as Postgres text; the native-record check above ties the two together by existence, count and the
fingerprint of each record. Several relations are lossy natively, so a re-encode could not match the
primary's digest. The run therefore checks the finish result in two ways: for a relation it copied whole behind the fence
(the mode record, a relation whose tracking was lost or that was truncated), it hashes the entries as it sends them and
requires the store's `digest` to equal that hash; for every other relation it checks the row count and the entry of each
key that changed since the pre-copy, and does not compare the store's whole-relation `digest` with a digest of the primary.
Finish checks worktree references from source bindings, host bindings, requests, effects and refreshes, plus
request deferred-refresh references, checkpoint-path parents, effect-to-request references and writer-protocol worktrees.
It rejects two active refreshes for one worktree. Other foreign keys are not checked.

### Entries are derived

A row's sort key and digest are derived in Rust from the row the store decoded (`carry/derive.rs`): the sort key is the
primary-key columns in `managedCarryPlan` order, each as `src/shadow/follow-digest.ts` encodes it (integers and UUIDs
as the primary's text, text as UTF-8 with the same escapes), and the digest is the sha256 over the row's columns in
byte order (`00` for NULL, `01 u32be(len) value` otherwise), checked against golden values taken from the TypeScript
digest. `carryManagedRows` refuses a digest entry that is not the one its row derives with `invalid_argument` and a
message that starts `carry_entry_mismatch: <relation>: ... (row n)`, and keeps nothing of the call. Two rows of one call
that share a sort key but hold different native records are refused the same way; the same row twice is allowed. A
refusal raised while a row is written keeps its `carry_<reason>:` prefix first and the row number after it.

A row whose native key changes under one sort key (an effect's id moves its kind, a topology change moves its
request) removes the old native record before it writes the new one, with the effect id guard, so no orphan is left for
finish to refuse.

### Seal and receipt

Finish installs the run's own `fenced` swap marker (`rust/docs/store/swap-fence.md`) in the transaction that verifies the
carry, so no native write lands between the checks and the fence, and none follows. The run's own carry calls (rows,
delete, clear, finish) open the run's scope and go on behind it; another run's fence refuses them with
`engine_swap_write_fenced`. A finish that finds another run's `fenced` marker refuses the same way.

Acceptance requires a current finish receipt when the store holds a carry. A later carry write invalidates that receipt,
so the run must finish again before acceptance. Every acceptance writes the `carry_seal` record, including a seed-only store. From then
on the carry is sealed: rows, delete and clear refuse with `invalid_state` and a message that starts `carry_sealed:`, so a
replayed pre-copy batch cannot overwrite what a native writer has moved on. The seal is its own record, so a later run
that installs, replaces or releases the fence marker does not unseal it. Finish stores its answer as the `carry_finish`
receipt at the end of its transaction. On a sealed carry a finish retry returns that receipt; with no receipt it refuses
with `carry_sealed`. Any rows, delete or clear write deletes the receipt.

Every finish, a retry and a sealed one included, holds the shared seed/finish publication lock and compares the format record committed in the store with the open
handle's brain id and with `FORMAT`, and rewrites whichever is behind. A finish whose `FORMAT` rename failed therefore
fails again until `FORMAT` is repaired, instead of reporting success on the retry. A `FORMAT` that is missing from a
disk-backed store's directory is `store_io` (`FORMAT is missing from the brain directory ... reopen the store to rebuild
it`), as it is for the seeded-format publish: a store without it would not carry the committed identity.

### The sequence floor, restore and compaction after a carry

Native admission accounting keeps separate internal charge provenance; completing a carried nonterminal request releases
its rebuilt admission charge without changing the copied request bytes. Sync claim `seen_sequence` reads the largest
extant request sequence, not the allocation floor. A legacy store initializes a derived maximum once; normal writes maintain it and carried replacement/deletion invalidates it. Validation streams request/effect payloads and retains compact reference IDs, not all decoded payloads. Checkpoint paths must have their `(op, fingerprint)` parent at finish. Required request SQL columns and JSON-null recovery values refuse atomically. Effect allocation refuses the signed bigserial ceiling without wrapping. Decoder errors name the column without echoing its value. A carried SQL-null writer cutoff remains null in writer-version reads.
Publication checks on every managed native brain revalidate the live source binding, active worktree, current owner host/epoch and
fresh native protocol registration for that host and epoch, not copied SQL protocol evidence. Host-ID equality is not authentication; these native calls trust the in-process caller. Only unmanaged native stores retain their existing publication behavior without fresh owner registration.

- **Sequence floor.** The primary's request sequence can be ahead of its largest stored sequence (the newest request was
  deleted). `carryManagedFinish` takes a fourth argument, the primary's sequence as text (`carry_managed_finish_with_floor`), and raises `next_sequence` to it when it is above the carried maximum, so a number
  the primary already handed out is not handed out again. A floor of 0 or a floor below the carried maximum changes
  nothing; a value that is not an unsigned 64-bit integer refuses with `invalid_argument` and writes nothing. The run reads
  the floor from the primary's `persistence_requests.sequence` sequence (`last_value`, or 0 when it was never used).
  No enabled TypeScript managed-swap caller checks this floor in this cut. A future caller must refuse an older addon that ignores the argument before changing authority. The
  read assumes the sequence caches one value per session (`CACHE 1`, which the schema declares); a sequence with a larger
  cache could be ahead of `last_value` by up to its cache size.
- **Restore.** Native restore refuses any `carried_managed_state` with `engine_capability_missing` before changing identity, receipts, authority or files. It also refuses notifier state, naming `sync_notifier_leases`, `sync_notifier_sources` or `sync_wanted_markers`. This cut does not support restore quarantine for those states. Native topology without carried state keeps its existing quarantine path: it clears fresh owner registrations, archives topology, removes bindings and increments owner/topology counters. Malformed or overflowing counters refuse atomically.
- **Receipt compaction.** The listing `listCompactableReceipts` and the preview `listReceiptCompactionCandidates` keep
  the receipts of a managed-sync run whose cursor is open or a pass whose outcome is `open`, and the newest committed
  managed-sync receipt of each carried worktree, as the SQL does (`persistence-housekeeping.ts`). The two SQL statements
  differ and so do these: the preview keeps the newest receipt whatever it names, the listing keeps it only when it names
  a `runId` or `passId`. Newest-receipt selection uses SQL LIKE wildcards and descending NULLS FIRST completion ordering.
  The listing orders by completion time, then sequence, and takes at most 100 receipts.

### The shared-skill flag

`persistence_brain` rows do not write the flag. Finish refuses a row whose `skill_bundles_enabled` is true with `engine_capability_missing`, naming `persistence_brain singleton 1`. The refusal precedes identity, FORMAT and fence writes. A supported import keeps the flag off at the carried protocol floor and returns `floors.shared_publication: "off"`.

This capability refusal avoids an unsupported publication-authority transition without a format bump. Managed shared-skill activation on Rust waits for the raw-SQL steps to be ported: the TypeScript activation entry refuses `engine_capability_missing` with reason `raw_sql` before executing SQL. PGLite and Postgres activation remain unchanged.

For a natively activated managed store, the trusted adapter calls `registerSharedSkillOwnerProtocol(worktreeId, hostId, expectedOwnerEpoch)`. Registration checks the active worktree, current owner/epoch and host binding. Publication rechecks live source membership and the current registration. A successor must register its own epoch; copied SQL protocol rows cannot substitute. Host-ID equality is not authentication. Native callers are trusted in-process; untrusted native caller authentication is outside this contract.

### Consumers

The store keeps no consumer rows. `persistence_consumers` rows are validated at pre-copy and kept as digest entries only,
so a running primary's consumers do not stop the pre-copy. Finish refuses a consumer that is still live with
`invalid_state` and a message that starts `carry_consumer_live:` (host and pid; the run stops the consumers and removes
their rows through `carryManagedDelete`, then finishes again). A row whose `renewed_at` is 60 s or more behind
`primaryNow` (`CONSUMER_LAPSED_MS`, `src/core/persistence/consumer-heartbeat.ts`) is a dead process's leftover: it is not
refused, and `floors.stale_consumers` counts them. Their entries stay in the relation's `rows` and `digest`, so the
finish digest equals the primary's. Without `primaryNow` every row counts as live. A `primaryNow` that is not an ASCII ISO-8601 instant is `invalid_argument` (a non-ASCII text never reaches the byte-offset parse); NAPI accepts this positional argument as optional text. No enabled TypeScript managed-swap child validates it in this cut.

### Numbers in jsonb columns

The records hold the bare JSON value, which keeps a number as an `f64` or a 64-bit integer. A jsonb column with a number
that would lose digits (`1.50`, `18446744073709551617`, more than about 17 significant digits) is refused with
`invalid_argument` and a message that starts `carry_json_inexact: <relation>.<column>:`; nothing is rounded.

The check is made by the store on each row it receives. A row that holds such a number when the pre-copy reads it
refuses the run before the write fence. A row that gets one after the pre-copy, or any row of a run with no pre-copy,
must still refuse atomically. These are native calls, not an enabled TypeScript managed-swap workflow. The CLI currently provides only a read-only plan; it has no managed carry or abort command. A future caller must define pre-fence validation and recovery before changing authority.

### Store format

A carry adds no format number. A fresh store is at 25 (`FORMAT_VERSION`). The first carry write claims the store as a
seed import does (`seed::claim`) and moves it to the seeded number 26 in both `FORMAT` and the format record, and a
finish leaves it there. The base release already lists 26, so it opens a carried store. The meta keys the carry adds
(`carry_state`, `carry_digest/...`, `carry_finish`) live in the `M` keyspace under names no other reader scans, so a
build that does not know them ignores them. A build that stops at 25 refuses the store by number before it reads
anything.
