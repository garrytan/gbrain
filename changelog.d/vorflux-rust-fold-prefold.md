**Rust brains spread the keyword index merge over many saves, so no single save does the whole merge.**

### Changed
- A save used to leave its keyword changes in a pending record, and every 64th save merged all pending records into the index at once. Now each save also merges a small, fixed share of the pending records into the index. Keyword search answers exactly as before, because every read still applies the pending records.
- A statement inside an explicit transaction, such as each page of an import, now stages its keyword changes and merges a share the same way as a save. If the transaction or a savepoint rolls back, the next save redoes the merge work that the rollback took back. A brain with several writers still merges at once.
- A brain upgrades on its first writable open, and the upgrade writes only the new format number. A build that stops at an earlier format refuses the upgraded brain and changes nothing; going back means a re-seed. A seeded shadow brain upgrades in place and does not need a re-seed.
