**Removing a page in managed mode on a Rust brain now commits, as on Postgres and PGLite, and a managed write that stops early no longer leaves its source claimed.**

### Fixed
- On a Rust brain in managed mode, removing a page stopped before it committed, because the check for other pages that record the same file used raw SQL the Rust engine refuses. The check is now two typed reads, `readSourceMaxPageId` and `listFileClaimCandidates`, on every engine. Postgres and PGLite send the same statements as before, with the preparation deadline kept.
- A removal whose file another live page still records keeps the file and names that page, and no longer runs the read-only mirror check, which it never needed.
- A managed write on a source no writer has claimed now runs its read-only mirror checks before it claims the source. On a Rust brain the one check still in raw SQL stops the write with nothing claimed, where it used to leave the source claimed with no write. `gbrain engine swap --to rust --plan` names that one loss.
