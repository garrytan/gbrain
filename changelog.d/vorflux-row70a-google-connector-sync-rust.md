**A managed brain on the Rust engine now syncs Google connector sources.**

### Fixed
- On a Rust brain in managed mode, `gbrain sync` of a Google connector source (Gmail, Calendar and Contacts) now imports mail threads, events and contacts, applies their changes and deletions, opens reply-owed loops, closes extracted loops that went quiet, removes the page of a thread that left the mailbox on a full run, and holds a thread that keeps failing while the rest of the source keeps syncing, the same way it does on PGLite, on one host and on a multi-user store. Before, it refused with `engine_capability_missing`. Connector kinds the Rust engine does not serve yet still refuse before they fetch anything, and `gbrain engine swap --to rust --plan` names only those kinds as the known loss.
