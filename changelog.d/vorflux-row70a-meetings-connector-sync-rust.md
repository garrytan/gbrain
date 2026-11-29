**A managed brain on the Rust engine now syncs meetings connector sources.**

### Fixed
- On a Rust brain in managed mode, `gbrain sync` of a meetings connector source now imports, retries, updates and removes meeting pages, queues their fact extraction, and holds and later publishes a meeting that keeps failing, the same way it does on PGLite, on one host and on a multi-user store. Before, it refused with `engine_capability_missing`. Connector kinds the Rust engine does not serve yet still refuse before they fetch anything, and `gbrain engine swap --to rust --plan` names only those kinds as the known loss.
