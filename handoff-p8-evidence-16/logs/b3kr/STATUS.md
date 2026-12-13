# batch3 key_registry fix

Route: cherry-pick -x of the 7b commit `1d082b42a9` ("Move the one-snapshot read tests out of the facts domain"). It moves `#[cfg(test)] mod single_snapshot_tests;` from facts.rs to persistence.rs and renames the file to `persistence/single_snapshot_tests.rs`. key_registry.rs is unchanged.

`vorflux/part8-batch3` fast-forwarded `1d6f26df16` -> `ed9c27411a` (verified with ls-remote).

| run | result |
|---|---|
| key_registry at 1d6f26df16 | rc 101: `the_scan_sees_the_kinds_it_exists_to_tell_apart` "the scan found no declaration of keys::FACT 0x12" (`key-registry-red-1d6f.log`) |
| key_registry at ed9c27411a | 2 / 0 (`key-registry-green.log`) |
| single_snapshot_tests (lib) | 7 / 0 (`single-snapshot-green.log`) |
| mutation 1: facts.rs:185 WRITE_TOKEN 0x12 -> 0x7e | FAILS as wanted: "no declaration of keys::FACT 0x12" (`key-registry-mutation-write-token.log`) |
| mutation 2: facts/take_purges.rs:36 TAKE_PURGE 0x10 -> 0x7d | FAILS as wanted: "no declaration of keys::FACT 0x10" (`key-registry-mutation-take-purge.log`) |
| tree after mutations | restored, 0 dirty |
| fmt | 0 |
| clippy `--all-targets --all-features --locked -D warnings` | 0 |

Pre-existing weakness (not changed): the scan cuts persistence.rs at its first `#[cfg(test)]\nmod lane_head_tests;` (line 94). The move adds a cut later in the file (line 127/128), so the persistence scan is unchanged. Consts after line 94 in persistence.rs (COUNTER, HOUSEKEEPING, ...) are not scanned, before and after this commit.
