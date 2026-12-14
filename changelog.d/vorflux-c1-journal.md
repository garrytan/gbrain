Remote writes no longer treat an engine capability refusal or a Rust store failure as a missing visibility probe or a guest identity. Access refusals retain the existing guest fallback.

Write-receipt access checks now read OAuth clients, access tokens and local writer grants through typed engine reads. Denials keep the same code, message and suggestion on all engines.

Write receipts now read Git and public effect states through typed engine reads, including Rust, without changing the SQL engines' statements or public receipt fields.

Automatic link preparation now reads endpoint source, revision and update-time fields through the same typed read on every engine.

Automatic link preparation now reads live renamed-page aliases through typed engine reads. Missing-table fallback and store failures keep their existing behavior.

Remote page writes now read stored body sizes through typed engine reads, so Rust reaches admission without changing large-page revision or shrink refusals.

Page publication now reads fact-fence retirement candidates through the existing typed engine read, including rows written in the current transaction.

Rust brains now store page timelines through the typed timeline insert, so pages with dated "## Timeline" bullets import instead of failing. PGLite and Postgres send the same SQL and parameters as before.

Rust brains now scan effect recoveries and parked gated mirrors through typed engine reads. When a mirror resume hits an engine that cannot run a step, it now reports that refusal instead of reading as "nothing parked". PGLite and Postgres send the same SQL and parameters as before.

On a Rust brain, an effect pass that settles every effect of a write now gives back the reserved bytes the write receipt no longer needs, as PGLite and Postgres already did, instead of failing at that step. PGLite and Postgres send the same SQL and parameters as before.

Publishing a page on a Rust brain now reads its stored timeline through the typed timeline read, so `gbrain tag` and other page edits get past the timeline step instead of failing there. PGLite and Postgres send the same SQL and parameters as before.

On a Rust brain, a write whose preparation runs longer than one claim renewal (10 seconds by default, such as a large put) now keeps its claim and commits, instead of losing the claim and starting over. The write consumer renews its claim through the typed engine member; PGLite and Postgres send the same SQL and parameters as before.

Rust brains can now tell whether they serve one person or several: the check reads the brain's access member list through the typed engine member instead of failing on a Rust brain. PGLite and Postgres send the same SQL as before.

On a Rust brain, the facts step after a put now hands the page's extraction to its facts job (or skips it when extraction is off or the page moved on), instead of failing at that step. The step checks the writer's grant, turns on synchronous commit, reads the write request and locks the effect through typed engine members; PGLite and Postgres send the same SQL and parameters as before.

On a Rust brain, the memory proposal upkeep in idle maintenance now runs instead of reporting a failure each pass. A Rust brain never holds a memory proposal (it refuses the writes that make one), so upkeep finds none to expire, list or purge; a copy seeded from another brain refuses upkeep, because the seed does not copy proposals. PGLite and Postgres send the same SQL as before.

`gbrain sources writer status` reads its diagnostics, bindings and topology requests, onboarding sources, blocking effects, stalled catch-ups, parked groups, active refreshes and writer versions through typed engine members, so a Rust brain answers those reads instead of refusing the first one. On a brain with no host id the whole status now prints on a Rust brain; with a host id it still stops at the host consumer list, which is not typed yet. PGLite and Postgres send the same SQL text as before; the active-refresh, topology and owner-activity reads run in a slightly different order.

On a Rust brain, a write that the engine refuses while preparing it now tells the caller which step it does not support yet and which capability that step needs, instead of a bare "not supported" message. This works when the same process prepared the write. A write that another process failed still shows the bare message, because the label is kept only in memory. Nothing stored changes, and PGLite and Postgres behave as before.

On a Rust brain, the background sweep of stored page-body pieces now asks whether there is anything to sweep instead of failing on every maintenance pass. A Rust brain with nothing to sweep stops there. A Rust brain that does hold pieces still cannot sweep them yet; it says so by name instead of with a generic SQL refusal. PGLite and Postgres send the same SQL as before.

On a Rust brain, the owner's background check for interrupted source refreshes now runs instead of failing on every pass. With nothing to resume, it finds nothing and stops, as on PGLite and Postgres. PGLite and Postgres send the same SQL as before. A Rust brain cannot hold refreshes yet (they need managed mode); if it did, the check would stop at its first refresh with a named refusal instead of a generic SQL refusal.

On a Rust brain, the owner's background scan for unfinished source lifecycle changes now runs instead of failing on every pass. With nothing to recover, it finds nothing and stops, as on PGLite and Postgres. PGLite and Postgres send the same SQL as before. A Rust brain cannot hold such changes yet (they need managed mode); if it did, the scan would list the change and then stop with a generic SQL refusal when it takes the change's locks.

On a Rust brain, `gbrain remember` with `replaces` now saves the new fact and retires the old one, as on PGLite and Postgres, instead of refusing before it wrote anything. The checks a forget runs to find its target fact and the other copies of the claim now go through the engine's own reads. PGLite and Postgres return the same rows and the same refusals as before. On a Rust brain, a remote caller's forget that needs the remote privacy floor, and an owner's forget when the owner is bound to a member, still stop with a refusal that names the missing step.

On a Rust brain, a facts extraction job queued after a page write now checks its write request and runs, as on PGLite and Postgres, instead of failing on a refused read. A job whose request is unknown, for an older revision, or for a page that changed since is skipped as superseded on every engine. PGLite and Postgres send the same SQL as before.

On a Rust brain, `gbrain sources writer status`, `gbrain doctor` and the background consumer election now read the host's consumer list instead of failing on a refused read. The Rust store records no consumer processes, so the list is empty there and doctor shows no live consumers. PGLite and Postgres answer and send the same SQL as before.

On a Rust brain, the page embedding lease (take, renew and release) now runs instead of refusing, with the same answers as PGLite and Postgres: one worker at a time embeds a page, a lost lease stops the install, and a release clears its own lease and expired ones. Embedding a page on a Rust brain still stops at the next refused read after the lease, so no embed finishes there yet.

On a Rust brain, `gbrain backup status`, the doctor backup check and the advisor now read the brain's page and fact count and its age instead of reporting the backup check as degraded with "could not read the brain's page+fact count". PGLite and Postgres answer as before.

On a Rust brain, context packs, delta and the checkpoint manifest now keep their per-session state (the session cursor, the standing entities and the manifest), and the session clean-up runs, instead of refusing the reads and writes and losing that state. PGLite and Postgres send the same SQL as before, with one change: on PGLite and Postgres, when two session rows of one client have the same updated_at, the cap now keeps rows by session_id byte order, not heap order. Rust already kept them that way, so all three engines now keep the same rows. Session clean-up still swallows ordinary failures, but now passes a missing-capability refusal on to the caller.

On a Rust brain without managed mode, the effect pass now runs the source-scan cursor, the recovery check and the skipped-target write, so a source_changed failure settles instead of refusing. The embedding claim renewal also runs on a Rust brain now, with the same answers as PGLite and Postgres. On a Postgres brain with a non-C sort order, the source scan visits slugs in byte order; the order never reaches output.

On a Rust brain where the remote-private-pages setting is on and no owner-only source ever existed, remote reads now show private pages as PGLite does; before, Rust hid them. A brain that ever held an owner-only source keeps hiding them, as on PGLite. The check reads the brain's source list and the store's lasting record of owner-only data, so the answer stays "yes" after an owner-only source is deleted, turned open or the brain is reopened. When either read fails, the check answers "yes" and private pages stay hidden. A remote write's links are stored the same way on every engine; on Rust the owner's stored write no longer reads as the owner when the brain holds no owner-only data, as on PGLite. PGLite and Postgres answer as before.

On a Rust brain, `gbrain doctor` no longer warns that it could not read the owner hosts of waiting writes. The owner_host_stale check now says it is skipped and why: a Rust brain holds no managed checkout, so no write can wait on an owner host. PGLite and Postgres run the same check with the same SQL as before.

On a Rust brain, when sync holds a file back, `gbrain get` and get_page now show the file_held warning, and search marks the hits of held pages stale and reports how many held files could affect the result, as PGLite and Postgres do. Before, Rust dropped the warning and the stale mark and reported the count as unknown. Remote callers still get the counts and flags, never the file paths. PGLite and Postgres send the same SQL as before.

<!-- agent note (owner-only check): the rust-engine/main version of readOwnerOnlySourcesPresent (31dafce26a, store-members/cli-sources.ts:27-31) reads source rows only. After an owner-only source is removed it answers no where PGLite answers yes, so remote reads under search.remote_private_pages=visible stop hiding private pages there. That loosens privacy on the trunk. This branch's version (source rows or the store's held record, fail closed) wins at reconcile. On Rust, `gbrain sources remove` still refuses at source-delete.ts deleteSourceRow (raw SQL), so the source and the answer stay. -->

<!-- agent note (managed hold, owed to the trunk landing): journal exempts 6 upkeep statements from the managed_persistence hold (rust-engine/store-members/persistence-upkeep.ts: lockRearmableEffects, rearmEffect, floorPreparationAttempts, nextScanSlug, effectRecovering, recordSkippedTarget) and 0 topology reads: ownerActivity (persistence/owner-activity.ts) now reads the topology store as rust-engine/main 31dafce26a owner-activity.ts:46 does, so on Rust it ends on the hold (managed_persistence) instead of raw_sql. rust-engine/main lifts the hold for single-host Rust in slice 2; the trunk landing reconciles the two. No user-facing line: the Rust answer stays a typed refusal, and PGLite and Postgres send the same statement text with the same parameters. -->

<!-- agent note (owner_host_stale, owed to the trunk landing): on Rust, owner_host_stale prints the skip-by-name message (status ok, outcome skipped, reason raw_sql, count unknown) where PGLite and Postgres print "No managed write is waiting on an owner host."; before, Rust warned check_errored. The skip clause and servesRawSql/managesWorktrees are rust-engine/main 31dafce26a text. rust-engine/main also reads the waiting writes through the topology store's openWrites on managed Rust, whose SQL adds COLLATE "C" to the source_ids array_agg, and sorts the stale rows by worktree_id; journal keeps the raw open-writes text and order. The trunk landing reconciles both. -->

<!-- agent note (held reads, owed to the trunk landing): readHeldPageRows and readHeldHitRows are the rust-engine/main 31dafce26a members (engine-sql/persistence-journal.ts, store-members/sync-hold-store.ts) with one difference: rust-engine/main adds COLLATE "C" to both ORDER BY h.fingerprint; journal keeps the old text with no COLLATE, so on a Postgres brain with a non-C sort order the hold a page shows can differ from Rust when two held files name one page. held-reads.ts Exec keeps readLastFinishedJobAt for fenceAutoRepairFor. The trunk landing reconciles both. -->
