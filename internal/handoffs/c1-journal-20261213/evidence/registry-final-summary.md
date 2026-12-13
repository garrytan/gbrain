TL;DR: All 66 registry files completed with exit 0 at ba2135ca4cf71c49c1dab60b5ccaf51303a2e771.
We learned that the approved registry fixes remove every historical red file. You should verify this pin.

Exit 0 includes existing skips. The deadline named-limit file contains one todo, not a passed parity claim.

## test/e2e/shadow-journal-bookkeeping-delegates.test.ts
Exit 0
  345 migration(s) applied
(pass) PostgresEngine.onCheckout on a connected engine > registers a listener, sends no statement, and the unsubscribe removes the listener [2506.38ms]

 11 pass
 0 fail
 182 expect() calls
Ran 11 tests across 1 file. [9.31s]

## test/e2e/typed-preparation-reads-deadline-postgres.test.ts
Exit 0
(pass) typed preparation reads keep the preparation deadline (Postgres) > page/maintenance preparer: an expired budget refuses the busy-rows read before it is sent [0.16ms]
(pass) typed preparation reads keep the preparation deadline (Postgres) > page/maintenance preparer: a lock-blocked busy-rows read ends at the budget and leaves nothing on the server [517.96ms]

 9 pass
 0 fail
 28 expect() calls
Ran 9 tests across 1 file. [4.36s]

## test/e2e/typed-preparation-reads-guard-postgres.test.ts
Exit 0
(pass) typed preparation reads guard (Postgres) > every engine method a preparer called through its bounded view is a typed preparation read or allowed [44.10ms]
(pass) typed preparation reads guard (Postgres) > every allowed name is still unbounded [40.99ms]

 48 pass
 0 fail
 321 expect() calls
Ran 48 tests across 1 file. [43.23s]

## test/engine-parity/c1-canonical-timeline.test.ts
Exit 0
[postgres arm] test/engine-parity/c1-canonical-timeline.test.ts: 0 served, 0 typed refusals, 0 capability exclusions
[rust arm] test/engine-parity/c1-canonical-timeline.test.ts: 0 equal to PGLite, 0 stopped on a typed refusal, 0 expected divergences

 8 pass
 0 fail
 43 expect() calls
Ran 8 tests across 1 file. [4.97s]

## test/engine-parity/c1-carry-journal.test.ts
Exit 0
[postgres arm] test/engine-parity/c1-carry-journal.test.ts: 4 served, 0 typed refusals, 0 capability exclusions
[rust arm] test/engine-parity/c1-carry-journal.test.ts: 4 equal to PGLite, 0 stopped on a typed refusal, 0 expected divergences

 4 pass
 0 fail
 40 expect() calls
Ran 4 tests across 1 file. [4.97s]

## test/engine-parity/c1-carry-migrations.test.ts
Exit 0
[postgres arm] test/engine-parity/c1-carry-migrations.test.ts: 1 served, 0 typed refusals, 0 capability exclusions
[rust arm] test/engine-parity/c1-carry-migrations.test.ts: 1 equal to PGLite, 0 stopped on a typed refusal, 0 expected divergences

 3 pass
 0 fail
 22 expect() calls
Ran 3 tests across 1 file. [4.56s]

## test/engine-parity/c1-carry-purge.test.ts
Exit 0
[postgres arm] test/engine-parity/c1-carry-purge.test.ts: 4 served, 0 typed refusals, 0 capability exclusions
[rust arm] test/engine-parity/c1-carry-purge.test.ts: 4 equal to PGLite, 0 stopped on a typed refusal, 0 expected divergences

 4 pass
 0 fail
 40 expect() calls
Ran 4 tests across 1 file. [5.20s]

## test/engine-parity/c1-carry-reads.test.ts
Exit 0
[postgres arm] test/engine-parity/c1-carry-reads.test.ts: 7 served, 0 typed refusals, 0 capability exclusions
[rust arm] test/engine-parity/c1-carry-reads.test.ts: 7 equal to PGLite, 0 stopped on a typed refusal, 0 expected divergences

 7 pass
 0 fail
 88 expect() calls
Ran 7 tests across 1 file. [5.38s]

## test/engine-parity/c1-carry-reads2.test.ts
Exit 0
[postgres arm] test/engine-parity/c1-carry-reads2.test.ts: 9 served, 0 typed refusals, 0 capability exclusions
[rust arm] test/engine-parity/c1-carry-reads2.test.ts: 9 equal to PGLite, 0 stopped on a typed refusal, 0 expected divergences

 9 pass
 0 fail
 159 expect() calls
Ran 9 tests across 1 file. [5.95s]

## test/engine-parity/c1-carry-resolve.test.ts
Exit 0
[postgres arm] test/engine-parity/c1-carry-resolve.test.ts: 2 served, 0 typed refusals, 0 capability exclusions
[rust arm] test/engine-parity/c1-carry-resolve.test.ts: 2 equal to PGLite, 0 stopped on a typed refusal, 0 expected divergences

 3 pass
 0 fail
 21 expect() calls
Ran 3 tests across 1 file. [4.80s]

## test/engine-parity/c1-carry-trust-reads.test.ts
Exit 0
[postgres arm] test/engine-parity/c1-carry-trust-reads.test.ts: 2 served, 0 typed refusals, 0 capability exclusions
[rust arm] test/engine-parity/c1-carry-trust-reads.test.ts: 2 equal to PGLite, 0 stopped on a typed refusal, 0 expected divergences

 3 pass
 0 fail
 21 expect() calls
Ran 3 tests across 1 file. [4.46s]

## test/engine-parity/c1-count-bindings.test.ts
Exit 0
[postgres arm] test/engine-parity/c1-count-bindings.test.ts: 1 served, 0 typed refusals, 0 capability exclusions
[rust arm] test/engine-parity/c1-count-bindings.test.ts: 1 equal to PGLite, 0 stopped on a typed refusal, 0 expected divergences

 1 pass
 0 fail
 10 expect() calls
Ran 1 test across 1 file. [4.27s]

## test/engine-parity/c1-fact-projection.test.ts
Exit 0
[postgres arm] test/engine-parity/c1-fact-projection.test.ts: 0 served, 0 typed refusals, 0 capability exclusions
[rust arm] test/engine-parity/c1-fact-projection.test.ts: 0 equal to PGLite, 0 stopped on a typed refusal, 0 expected divergences

 14 pass
 0 fail
 79 expect() calls
Ran 14 tests across 1 file. [5.00s]

## test/engine-parity/c1-fence-guard.test.ts
Exit 0
[postgres arm] test/engine-parity/c1-fence-guard.test.ts: 0 served, 0 typed refusals, 0 capability exclusions
[rust arm] test/engine-parity/c1-fence-guard.test.ts: 0 equal to PGLite, 0 stopped on a typed refusal, 0 expected divergences

 16 pass
 0 fail
 117 expect() calls
Ran 16 tests across 1 file. [9.38s]

## test/engine-parity/c1-journal-claim.test.ts
Exit 0
[postgres arm] test/engine-parity/c1-journal-claim.test.ts: 4 served, 0 typed refusals, 0 capability exclusions
[rust arm] test/engine-parity/c1-journal-claim.test.ts: 4 equal to PGLite, 0 stopped on a typed refusal, 0 expected divergences

 5 pass
 0 fail
 47 expect() calls
Ran 5 tests across 1 file. [4.85s]

## test/engine-parity/c1-journal-consumer.test.ts
Exit 0
[postgres arm] test/engine-parity/c1-journal-consumer.test.ts: 1 served, 0 typed refusals, 0 capability exclusions
[rust arm] test/engine-parity/c1-journal-consumer.test.ts: 1 equal to PGLite, 0 stopped on a typed refusal, 0 expected divergences

 2 pass
 0 fail
 11 expect() calls
Ran 2 tests across 1 file. [4.42s]

## test/engine-parity/c1-journal-effects.test.ts
Exit 0
[postgres arm] test/engine-parity/c1-journal-effects.test.ts: 2 served, 0 typed refusals, 0 capability exclusions
[rust arm] test/engine-parity/c1-journal-effects.test.ts: 2 equal to PGLite, 0 stopped on a typed refusal, 0 expected divergences

 3 pass
 0 fail
 36 expect() calls
Ran 3 tests across 1 file. [4.74s]

## test/engine-parity/c1-journal-held.test.ts
Exit 0
[postgres arm] test/engine-parity/c1-journal-held.test.ts: 1 served, 0 typed refusals, 0 capability exclusions
[rust arm] test/engine-parity/c1-journal-held.test.ts: 1 equal to PGLite, 0 stopped on a typed refusal, 0 expected divergences

 3 pass
 0 fail
 15 expect() calls
Ran 3 tests across 1 file. [4.46s]

## test/engine-parity/c1-journal-housekeeping.test.ts
Exit 0
[postgres arm] test/engine-parity/c1-journal-housekeeping.test.ts: 4 served, 0 typed refusals, 0 capability exclusions
[rust arm] test/engine-parity/c1-journal-housekeeping.test.ts: 4 equal to PGLite, 0 stopped on a typed refusal, 0 expected divergences

 5 pass
 0 fail
 56 expect() calls
Ran 5 tests across 1 file. [4.77s]

## test/engine-parity/c1-journal-movement.test.ts
Exit 0
[postgres arm] test/engine-parity/c1-journal-movement.test.ts: 6 served, 0 typed refusals, 0 capability exclusions
[rust arm] test/engine-parity/c1-journal-movement.test.ts: 6 equal to PGLite, 0 stopped on a typed refusal, 0 expected divergences

 13 pass
 0 fail
 77 expect() calls
Ran 13 tests across 1 file. [5.18s]

## test/engine-parity/c1-journal-notifier.test.ts
Exit 0
[postgres arm] test/engine-parity/c1-journal-notifier.test.ts: 5 served, 0 typed refusals, 0 capability exclusions
[rust arm] test/engine-parity/c1-journal-notifier.test.ts: 5 equal to PGLite, 0 stopped on a typed refusal, 0 expected divergences

 6 pass
 0 fail
 57 expect() calls
Ran 6 tests across 1 file. [5.04s]

## test/engine-parity/c1-journal-publication-locks.test.ts
Exit 0
[postgres arm] test/engine-parity/c1-journal-publication-locks.test.ts: 3 served, 0 typed refusals, 0 capability exclusions
[rust arm] test/engine-parity/c1-journal-publication-locks.test.ts: 3 equal to PGLite, 0 stopped on a typed refusal, 0 expected divergences

 5 pass
 0 fail
 60 expect() calls
Ran 5 tests across 1 file. [4.75s]

## test/engine-parity/c1-journal-put-pages.test.ts
Exit 0
[postgres arm] test/engine-parity/c1-journal-put-pages.test.ts: 10 served, 0 typed refusals, 0 capability exclusions
[rust arm] test/engine-parity/c1-journal-put-pages.test.ts: 10 equal to PGLite, 0 stopped on a typed refusal, 0 expected divergences

 11 pass
 0 fail
 164 expect() calls
Ran 11 tests across 1 file. [5.48s]

## test/engine-parity/c1-journal-receipts.test.ts
Exit 0
[postgres arm] test/engine-parity/c1-journal-receipts.test.ts: 5 served, 0 typed refusals, 0 capability exclusions
[rust arm] test/engine-parity/c1-journal-receipts.test.ts: 5 equal to PGLite, 0 stopped on a typed refusal, 0 expected divergences

 7 pass
 0 fail
 52 expect() calls
Ran 7 tests across 1 file. [6.47s]

## test/engine-parity/c1-journal-release.test.ts
Exit 0
[postgres arm] test/engine-parity/c1-journal-release.test.ts: 3 served, 0 typed refusals, 0 capability exclusions
[rust arm] test/engine-parity/c1-journal-release.test.ts: 3 equal to PGLite, 0 stopped on a typed refusal, 0 expected divergences

 4 pass
 0 fail
 46 expect() calls
Ran 4 tests across 1 file. [4.55s]

## test/engine-parity/c1-journal-remember.test.ts
Exit 0
[postgres arm] test/engine-parity/c1-journal-remember.test.ts: 21 served, 0 typed refusals, 0 capability exclusions
[rust arm] test/engine-parity/c1-journal-remember.test.ts: 21 equal to PGLite, 0 stopped on a typed refusal, 0 expected divergences

 27 pass
 0 fail
 295 expect() calls
Ran 27 tests across 1 file. [24.02s]

## test/engine-parity/c1-journal-tick.test.ts
Exit 0
[postgres arm] test/engine-parity/c1-journal-tick.test.ts: 4 served, 0 typed refusals, 0 capability exclusions
[rust arm] test/engine-parity/c1-journal-tick.test.ts: 4 equal to PGLite, 0 stopped on a typed refusal, 0 expected divergences

 6 pass
 0 fail
 142 expect() calls
Ran 6 tests across 1 file. [23.22s]

## test/engine-parity/c1-large-page-admission.test.ts
Exit 0
[postgres arm] test/engine-parity/c1-large-page-admission.test.ts: 0 served, 0 typed refusals, 0 capability exclusions
[rust arm] test/engine-parity/c1-large-page-admission.test.ts: 0 equal to PGLite, 0 stopped on a typed refusal, 0 expected divergences

 9 pass
 0 fail
 130 expect() calls
Ran 9 tests across 1 file. [4.63s]

## test/engine-parity/c1-link-endpoints.test.ts
Exit 0
[postgres arm] test/engine-parity/c1-link-endpoints.test.ts: 0 served, 0 typed refusals, 0 capability exclusions
[rust arm] test/engine-parity/c1-link-endpoints.test.ts: 0 equal to PGLite, 0 stopped on a typed refusal, 0 expected divergences

 14 pass
 0 fail
 58 expect() calls
Ran 14 tests across 1 file. [4.96s]

## test/engine-parity/c1-live-slug-aliases.test.ts
Exit 0
[postgres arm] test/engine-parity/c1-live-slug-aliases.test.ts: 0 served, 0 typed refusals, 0 capability exclusions
[rust arm] test/engine-parity/c1-live-slug-aliases.test.ts: 0 equal to PGLite, 0 stopped on a typed refusal, 0 expected divergences

 16 pass
 0 fail
 65 expect() calls
Ran 16 tests across 1 file. [5.38s]

## test/engine-parity/c1-privacy-bindings.test.ts
Exit 0
[postgres arm] test/engine-parity/c1-privacy-bindings.test.ts: 2 served, 0 typed refusals, 0 capability exclusions
[rust arm] test/engine-parity/c1-privacy-bindings.test.ts: 2 equal to PGLite, 0 stopped on a typed refusal, 0 expected divergences

 2 pass
 0 fail
 29 expect() calls
Ran 2 tests across 1 file. [4.34s]

## test/engine-parity/c1-public-effect-receipts.test.ts
Exit 0
[postgres arm] test/engine-parity/c1-public-effect-receipts.test.ts: 0 served, 0 typed refusals, 0 capability exclusions
[rust arm] test/engine-parity/c1-public-effect-receipts.test.ts: 0 equal to PGLite, 0 stopped on a typed refusal, 0 expected divergences

 16 pass
 0 fail
 152 expect() calls
Ran 16 tests across 1 file. [5.41s]

## test/engine-parity/c1-receipt-access.test.ts
Exit 0
[postgres arm] test/engine-parity/c1-receipt-access.test.ts: 0 served, 0 typed refusals, 0 capability exclusions
[rust arm] test/engine-parity/c1-receipt-access.test.ts: 0 equal to PGLite, 0 stopped on a typed refusal, 0 expected divergences

 13 pass
 0 fail
 155 expect() calls
Ran 13 tests across 1 file. [4.87s]

## test/engine-parity/c1-take-match-deadline.test.ts
Exit 0
test/engine-parity/c1-take-match-deadline.test.ts:
(todo) NAMED LIMIT #11727: pre-transaction typed early 55P03 differs from raw; keep preparation raw: expired and real 55P03 lock timeout have the same diagnosis

 0 pass
 1 todo
 0 fail
Ran 1 test across 1 file. [419.00ms]

## test/engine-parity/c1-take-match.test.ts
Exit 0
[postgres arm] test/engine-parity/c1-take-match.test.ts: 0 served, 0 typed refusals, 0 capability exclusions
[rust arm] test/engine-parity/c1-take-match.test.ts: 0 equal to PGLite, 0 stopped on a typed refusal, 0 expected divergences

 14 pass
 0 fail
 74 expect() calls
Ran 14 tests across 1 file. [9.05s]

## test/engine-parity/c1-timeline-refresh.test.ts
Exit 0
[postgres arm] test/engine-parity/c1-timeline-refresh.test.ts: 0 served, 0 typed refusals, 0 capability exclusions
[rust arm] test/engine-parity/c1-timeline-refresh.test.ts: 0 equal to PGLite, 0 stopped on a typed refusal, 0 expected divergences

 7 pass
 0 fail
 55 expect() calls
Ran 7 tests across 1 file. [4.90s]

## test/engine-parity/c1-visibility-refusals.test.ts
Exit 0
[postgres arm] test/engine-parity/c1-visibility-refusals.test.ts: 0 served, 0 typed refusals, 0 capability exclusions
[rust arm] test/engine-parity/c1-visibility-refusals.test.ts: 0 equal to PGLite, 0 stopped on a typed refusal, 0 expected divergences

 9 pass
 0 fail
 12 expect() calls
Ran 9 tests across 1 file. [4.78s]

## test/engine-parity/raw-sql.test.ts
Exit 0
[postgres arm] test/engine-parity/raw-sql.test.ts: 5 served, 0 typed refusals, 0 capability exclusions
[rust arm] test/engine-parity/raw-sql.test.ts: 0 equal to PGLite, 5 stopped on a typed refusal, 0 expected divergences

 6 pass
 0 fail
 35 expect() calls
Ran 6 tests across 1 file. [4.93s]

## test/engine-swap-cli.test.ts
Exit 0
(pass) A1: the swap check waits a bounded 60 s for a moment when every sample is settled > a brain with a lull passes on its first settled read: it stops waiting at once and reads criterion 5 from that read [0.98ms]
(pass) A1: the swap check waits a bounded 60 s for a moment when every sample is settled > a settled status, or no shadow at all, is read once and never waits [1.59ms]

 48 pass
 0 fail
 306 expect() calls
Ran 48 tests across 1 file. [5.51s]

## test/n3-typed-read-guards.test.ts
Exit 0
(pass) listForcedCutSeqs stalled on its connection ends at the preparation clock's abort and discards the connection [21.21ms]
(pass) readSegmentedVersionBodyBytes stalled on its connection ends at the preparation clock's abort and discards the connection [20.32ms]

 24 pass
 0 fail
 82 expect() calls
Ran 24 tests across 1 file. [252.00ms]

## test/part7-track2-member-registration.test.ts
Exit 0
(pass) rewriteTimelineRow > PostgresEngine has a concrete installed descriptor [0.01ms]
(pass) rewriteTimelineRow > Rust explicitly classifies and dispatches a concrete store adapter [0.01ms]

 100 pass
 0 fail
 200 expect() calls
Ran 100 tests across 1 file. [450.00ms]

## test/part7-track2-write-classification.test.ts
Exit 0
test/part7-track2-write-classification.test.ts:
(pass) all 33 converted members retain explicit read or fail-closed write classification [0.39ms]

 1 pass
 0 fail
 68 expect() calls
Ran 1 test across 1 file. [98.00ms]

## test/persistence-bounded-reads.test.ts
Exit 0
(pass) a group's shared read answers a bounded read once, with the member's bound and signal dropped [0.40ms]
(pass) a typed preparation read runs under the clock's deadline in every preparer view and names itself on the claim stamp; other members stay the engine's [0.40ms]

 6 pass
 0 fail
 37 expect() calls
Ran 6 tests across 1 file. [398.00ms]

## test/rust-engine-capability-classes.test.ts
Exit 0
(pass) the Rust engine capability floor > a reported capability has every member served, so `contradictions` reports once its set closes [3.50ms]
(pass) the Rust engine capability floor > every part 7b member names the capability it belongs to, so a refusal from its adapter names a real capability [0.78ms]

 5 pass
 0 fail
 2756 expect() calls
Ran 5 tests across 1 file. [406.00ms]

## test/rust-engine-member-access.test.ts
Exit 0
(pass) Rust engine member access > a member in neither set counts as a write [0.06ms]
(pass) Rust engine member access > keyword rebuild and source-lock members wait for an open writer [0.05ms]

 5 pass
 0 fail
 9 expect() calls
Ran 5 tests across 1 file. [222.00ms]

## test/rust-engine-member-families-unique.test.ts
Exit 0
test/rust-engine-member-families-unique.test.ts:
(pass) Rust engine member families > each member is classified in exactly one family file, and the composed map keeps each family class [1.45ms]

 1 pass
 0 fail
 3 expect() calls
Ran 1 test across 1 file. [99.00ms]

## test/rust-engine-shell.test.ts
Exit 0
(pass) Rust kind on SQL-only paths > engine_capability_missing is registered with every engine capability as a reason [0.13ms]
(pass) Rust kind on SQL-only paths > sqlEngineKind and stageBatchBytes refuse a Rust brain instead of treating it as Postgres [0.28ms]

 18 pass
 0 fail
 3099 expect() calls
Ran 18 tests across 1 file. [831.00ms]

## test/rust-engine-status.test.ts
Exit 0
(pass) currentFacts > throws when a required member is missing from the prototype [1.24ms]
(pass) currentFacts > lists only members BrainEngine declares optional [0.33ms]

 16 pass
 0 fail
 1703 expect() calls
Ran 16 tests across 1 file. [410.00ms]

## test/rust-engine-store.test.ts
Exit 0
(pass) Rust store version codec > segmented versions keep content_hash on createVersion and getVersions (with and without body, and null on shells) [0.20ms]
(pass) Rust store version codec > inline versions keep content_hash null on createVersion and omit it on getVersions [0.06ms]

 22 pass
 0 fail
 1934 expect() calls
Ran 22 tests across 1 file. [1010.00ms]

## test/rust-owner-ipc-codec.test.ts
Exit 0
(pass) the domain errors a served method throws keep their class across the owner socket > RetryAbortError decodes as its own class with its properties and message [0.03ms]
(pass) the domain errors a served method throws keep their class across the owner socket > keeps the inheritance the recovery code relies on [0.17ms]

 16 pass
 0 fail
 92 expect() calls
Ran 16 tests across 1 file. [111.00ms]

## test/rust-owner-ipc-confirming-reads.test.ts
Exit 0
(pass) the owner errors render a read-only fix and redact host details over HTTP > each error renders gbrain doctor --json as its fix, appended to the suggestion [1.04ms]
(pass) the owner errors render a read-only fix and redact host details over HTTP > over HTTP the socket path and the owner pid are redacted [0.56ms]

 17 pass
 0 fail
 1315 expect() calls
Ran 17 tests across 1 file. [116.00ms]

## test/rust-owner-ipc-facts-remote.test.ts
Exit 0
(pass) the facts-absorb job a write queues > a local write queues its job with no remote_write key [160.76ms]
(pass) the facts-absorb handler > runs a job with remote_write true as a remote caller, and any other job as a local one [1.03ms]

 3 pass
 0 fail
 20 expect() calls
Ran 3 tests across 1 file. [2.60s]

## test/rust-owner-ipc-frames.test.ts
Exit 0
(pass) deadlines over 2^31-1 ms > a cleared timer never fires, even mid-step [153.62ms]
(pass) owner_ipc_protocol is registered with every reason the owner socket gives [0.17ms]

 21 pass
 0 fail
 62 expect() calls
Ran 21 tests across 1 file. [1133.00ms]

## test/rust-owner-ipc-limits.test.ts
Exit 0
(pass) a peer refused for its hello version > holds no connection slot and is cut off after the drain period, so a right-version client still connects [1603.18ms]
(pass) owner_busy is registered, retryable, with every reason the owner gives [0.13ms]

 14 pass
 0 fail
 92 expect() calls
Ran 14 tests across 1 file. [6.31s]

## test/rust-owner-ipc-orphans.test.ts
Exit 0
(pass) operator-inspection writes still hold back the read that sees their rows > membersWaitingFor names the read each of these writes held on master [0.20ms]
(pass) operator-inspection writes still hold back the read that sees their rows > a held read that times out behind one of these writes gives the operator advice, the same on every engine kind [3064.24ms]

 15 pass
 0 fail
 95 expect() calls
Ran 15 tests across 1 file. [5.63s]

## test/rust-owner-ipc-peer.test.ts
Exit 0
(pass) with the platform reader, an owner and a client of the same user talk [0.82ms]
(pass) owner_ipc_peer_refused is registered, not retryable, with every reason [0.07ms]

 10 pass
 0 fail
 31 expect() calls
Ran 10 tests across 1 file. [360.00ms]

## test/rust-owner-ipc-remote-mark-tools.test.ts
Exit 0
(pass) a local caller's own writes on a Rust brain still reach the owner > bootstrap verify: every check calls the owner as a local caller; the roundtrip stops on the transactions refusal, not the remote one [76.55ms]
(pass) a local caller's own writes on a Rust brain still reach the owner > Apple Contacts person facts: remember is called as a local caller and stops on the transactions refusal, not the remote one [53.51ms]

 10 pass
 0 fail
 57 expect() calls
Ran 10 tests across 1 file. [3.10s]

## test/rust-owner-ipc-remote-scope.test.ts
Exit 0
Minion worker stopped.
(pass) a job a remote call queued is a remote caller when the worker runs it > a subagent job queued by a remote submit_agent runs as a remote caller and its owner-socket write is refused [130.04ms]

 6 pass
 0 fail
 27 expect() calls
Ran 6 tests across 1 file. [2.88s]

## test/rust-owner-ipc-remote.test.ts
Exit 0
  Setting up brain schema (v350)...
(pass) the MCP dispatch marks its handler remote or local > engine members a remote get_page calls see a remote caller, and a local one does not [78.55ms]

 12 pass
 0 fail
 124 expect() calls
Ran 12 tests across 1 file. [2.39s]

## test/rust-owner-ipc.test.ts
Exit 0
(skip) gbrain CLI in a second process on a Rust brain > with a serve owner that reports persistence_journal > (unnamed)

 50 pass
 6 skip
 0 fail
 257 expect() calls
Ran 56 tests across 1 file. [60.59s]

## test/shadow-follow-producer.test.ts
Exit 0
(pass) write map coverage > every mapped, ignored, raw, schema and read-named-write entry names a real engine member (of PGLite or Postgres) [41.65ms]
(pass) write map coverage > a mapped member is never also ignored, and a map entry with no plan says which tables it writes [40.54ms]

 91 pass
 0 fail
 1200 expect() calls
Ran 91 tests across 1 file. [7.98s]

## test/shadow-journal-bookkeeping-delegates.test.ts
Exit 0
(pass) PGLite delegates of the journal bookkeeping members > the recorder sees a statement a delegate adds, and the census check rejects it [2.97ms]
(pass) PostgresEngine.onCheckout > sends no statement and touches no connection; the listener is registered and the unsubscribe removes it [70.42ms]

 11 pass
 0 fail
 183 expect() calls
Ran 11 tests across 1 file. [2.14s]

## test/shadow-replay-read-members.test.ts
Exit 0
(pass) the read-back sweep skips every member the capture calls a read > every engine member the capture classifies as a read is skipped [0.88ms]
(pass) the read-back sweep skips every member the capture calls a read > a page write is still read back [0.09ms]

 3 pass
 0 fail
 3 expect() calls
Ran 3 tests across 1 file. [105.00ms]

## test/shadow-writer-eligibility.test.ts
Exit 0
(pass) start plan > declares the observation write and no longer says it never writes the brain database [38.55ms]
(pass) status --json > never opens the database: it exits 0 with team_brain and preview_target and no writer fields [44.17ms]

 28 pass
 0 fail
 110 expect() calls
Ran 28 tests across 1 file. [3.45s]

## test/typed-preparation-read-abort.test.ts
Exit 0
(pass) a typed preparation read stalled on its connection ends at the clock's abort and discards the connection [22.22ms]
(pass) a group's shared source read goes out once for every member, without a member's deadline or signal [0.59ms]

 2 pass
 0 fail
 6 expect() calls
Ran 2 tests across 1 file. [439.00ms]

## test/typed-preparation-read-members.test.ts
Exit 0
(pass) listSourceRecords stalled on its connection ends at the preparation clock's abort and discards the connection [20.80ms]
(pass) readRetiredChunkVectors stalled on its connection ends at the preparation clock's abort and discards the connection [20.43ms]

 37 pass
 0 fail
 146 expect() calls
Ran 37 tests across 1 file. [926.00ms]

## Historical red sets (all other existing files exit 0; future files marked missing)

16fb0858d4: []; absent=11
842fd26240: []; absent=10
ba438652f2: ['test/rust-engine-member-access.test.ts']; absent=9
e1a802b184: ['test/rust-engine-member-access.test.ts']; absent=8
252ea5add3: ['test/rust-engine-member-access.test.ts']; absent=7
5a3520754c: ['test/rust-engine-member-access.test.ts', 'test/rust-owner-ipc-remote-mark-tools.test.ts']; absent=6
891a1b2cfa: ['test/rust-engine-member-access.test.ts', 'test/rust-owner-ipc-remote-mark-tools.test.ts']; absent=5
956fd86ab9: ['test/rust-engine-member-access.test.ts', 'test/rust-owner-ipc-remote-mark-tools.test.ts']; absent=4
874a9cbdc0: ['test/rust-engine-member-access.test.ts', 'test/rust-owner-ipc-remote-mark-tools.test.ts']; absent=4
5abc36232b: ['test/rust-engine-member-access.test.ts', 'test/rust-owner-ipc-remote-mark-tools.test.ts']; absent=4
81a: ['test/rust-engine-member-access.test.ts', 'test/rust-owner-ipc-confirming-reads.test.ts', 'test/rust-owner-ipc-remote-mark-tools.test.ts']; absent=3
610: ['test/rust-engine-member-access.test.ts', 'test/rust-owner-ipc-confirming-reads.test.ts', 'test/rust-owner-ipc-remote-mark-tools.test.ts']; absent=2

https://github.com/garrytan/gbrain/commit/ba2135ca4cf71c49c1dab60b5ccaf51303a2e771