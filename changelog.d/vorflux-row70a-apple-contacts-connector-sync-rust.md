**A managed brain on the Rust engine now syncs Apple Contacts sources, so every connector kind runs on Rust.**

### Fixed
- On a Rust brain in managed mode, `gbrain sync` of an Apple Contacts source now imports the contacts from your Mac, links a contact to the one person page it matches and holds a contact that matches two for review, writes and replaces the company, job title and group facts on the linked person page, records deletions under the delete floor, rereads everything after the helper forgets its cursor, and runs the enrichment pass, the same way it does on PGLite, on one host and on a multi-user store. Before, it refused with `engine_capability_missing` before it asked the helper for anything.
- `gbrain engine swap --to rust --plan` on a managed brain no longer names a known loss: the managed connector sync was the last one.
