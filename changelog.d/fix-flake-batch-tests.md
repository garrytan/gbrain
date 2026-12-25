**Stabilize a batch of flaky verification tests.**

### Fixed
- Split two long-running tests into smaller cases, remove a sync-process race from the drift classifier fixture, compare recall latency to a same-run entity-card reference, avoid auto-link work in a large upload test, ignore transaction-control statements in the managed-import budget, and make the connector statement count tolerate background upkeep.
