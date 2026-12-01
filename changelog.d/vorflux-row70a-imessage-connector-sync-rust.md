**A managed brain on the Rust engine now syncs iMessage connector sources.**

### Fixed
- On a Rust brain in managed mode, `gbrain sync` of an iMessage connector source now imports chat days, updates edited days, removes days whose messages were unsent and the days of a chat deleted on the Mac, and holds a day too large to import while the rest of the chat keeps syncing, the same way it does on PGLite, on one host and on a multi-user store. Before, it refused with `engine_capability_missing`. Connector kinds the Rust engine does not serve yet still refuse before they fetch anything, and `gbrain engine swap --to rust --plan` names only those kinds as the known loss.
