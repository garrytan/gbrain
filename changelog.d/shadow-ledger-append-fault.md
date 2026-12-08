**A shadow check that loses its results to a failed disk write can no longer read as ready.**

### Fixed
- When the shadow child could not write a batch of comparison results to its ledger (a full or unwritable disk), the batch was dropped with no trace, so a lost difference between the brain and the Rust engine could still end in READY. The child now records a `ledger_append_failed` fault for the failed day (once per failure, not on every retry), and swap check criterion 9 ("no panics or child faults") fails on it until the evidence epoch is reset. `appendLedgerRows` also no longer returns without a word when the shadow directory is gone; it throws, and the child drops the batch as before without recreating the deleted directory.
