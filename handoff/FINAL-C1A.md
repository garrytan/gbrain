# FINAL READY — whole 5b-C1a checkpoint

Ember's rulings, not Garry's: EMBER-5b07-accept and EMBER-5b07-caller-frame.
Pushed head: 2f7197172444f840766f8eeb4239c81c1ac8e6d7.
Contains current master: 72d115ef232ad86ee825659ed41d651aaa8a0645.
Plain no-ff master merges only; no rebase, force push, amend, PR or CI dispatch.
Part5 moved to4616932715ce052b8b06dfc8a797ab6e0de599e5; NOT merged, per latest ruling. Last integrated part5 remains2757db49f99e7bc319d099c4373258f296ef3db4.

## Final gates

Typecheck PASS. Verify111pass0fail1selfskip(check:moved-skills no destination),58seconds. Addon release buildPASS.
Full census at final2f71971724:2743pass53skip47todo0fail;2843tests197files. Eight serial shards all exit0, no OOM, no concurrent native build or scratch Postgres.
Receipt/doctor eight serial suite commands at09585b17ba allPASS, including populated three-arm receipt/fence parity, refusal, PGLite/Postgres JSON goldens, PGLite text and registry goldens, required-addon Rust CLI parity. Later72d115 master merge only release metadata/generated notice changes; controlled three-SHA Postgres check at final2f71971724 follows below.
No-undo after push vs current master72d115ef23:PASS0/33. Original five gap lines byte-identical to94dcc3ef4b. Both doctor blobs retain9f53f4c24b/9e7382d2e4.

## Source accounting after part5, against current master

Read-only merge-tree baseline joins integrated part5(2757db49f99e7bc319d099c4373258f296ef3db4) with current master(72d115ef232ad86ee825659ed41d651aaa8a0645). Clean resulting tree ec400ff5966478adc8237c4db8f4e7d32d0b994a.
Source proxy: src/rust/scripts; exclude /tests/, /test/, /fixtures/, test_support, generated, schema-embedded paths. Includes inline native tests conservatively.
Own C1a, baseline -> final head: +3194/-1240.
Inherited part5, current master -> baseline: +15865/-887.
This same-master baseline excludes current-master storage additions from own lines. It replaces earlier raw-base counts rather than attributing dependencies to C1a.
Receipt conservative upper bound before master merge+566/-52, below1500. Final own cap measured after dependencies land.

## Controlled caller-frame check

Actual audit directory: /var/tmp/c1a-caller-state-2nvy62/audit; empty immediately before each invocation. Post-run audit file: /var/tmp/c1a-caller-state-2nvy62/audit/db-disconnect-2026-W50.jsonl. No command between audit reset and doctor. One initialized scratch Postgres DB/config held constant. Scratch Postgres stopped; temporary worktrees removed.
Master72d115ef23, accepted54140e7288, merged2f71971724 emitted317checks in identical order. batch_retry_health exactly equal: ok, No exhausted batch retries in last 24h. Earlier caller-frame difference came from uncontrolled runtime audit history. No doctor/audit code change and no new normalizer.
IMPORTANT: full JSON byte equality NOT met. Raw output hashes differ. Correction to initial test summary: differences include clock/process/version/deadline metadata, not only elapsed_ms. This is not a claim that every doctor JSON byte is identical.
- master SHA256:05444bb2e61d25277c80a4737f555e5fd74bafbb76e685f070dbd56f83012743
- accepted SHA256:f263cd69a775480ff7508636281499bd6422a970ff62ab5b0632844b9d055601
- merged SHA256:853a4b7d84ff5c44661daf082e20aac2a158b0484c744513cf0185b4f46e6be3
Raw differences: master/accepted247paths; master/merged219paths; accepted/merged185paths. Non-timing fields include this_version/writer_version, as_of, application_name/pid, scan fresh_at/checked_at and per-run timeout_ms remainder9999/9999/10000. No merged-specific semantic caller-frame finding remains. Raw inventory retained with test evidence.

## Owner follow-ups

fold the people-promotion receipt members back into the doctor member map and interface when that part lands; remove src/core/rust-engine/register-people-promotion-receipts.ts

census reader: augmentation support can be removed when the receipt members fold back into the doctor map

New receipt key family, prefix0x34(ASCII4); existing layouts unchanged. keys.rs/keyspaces.rs are shared storage overlaps. Purge/source-deletion lifecycle untouched.

## Exact six gaps

# Named C1a gaps. Columns: member, owner, reason.
probeLiveConsumerRows	consumer registry: later 5b slice, not C1a	Rust has no consumer registry; refuse rather than report an invented empty registry.
renewConsumerRow	consumer registry: later 5b slice, not C1a	Rust has no consumer registry; refuse rather than report an unrecorded renewal.
deleteConsumerRow	consumer registry: later 5b slice, not C1a	Rust has no consumer registry; refuse rather than report an unrecorded deletion.
countEmbeddingHeldPages	embedding-held pages: later 5b slice, not C1a	Rust has no page_embedding_budget storage; refuse rather than report an invented empty held-page count.
listEffectRecoveries	effect recovery worktree: later 5b slice, not C1a	Rust has no recovery-worktree records; refuse rather than report an invented empty recovery scan.
people-promotion receipts: purge and source-deletion cleanup not wired; lands with the part that owns the purge lifecycle (part 7 purge cut or parts 8/9 purge-path members)


Four-way placement evidence remains in RECEIPT-PLACEMENT.md. 5b-C1a complete. Stop and wait after FINAL READY; 5b-C1b goes to a new session.
