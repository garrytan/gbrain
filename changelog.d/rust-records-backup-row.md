**The check that protects Rust files on `master` lets the opt-in record store drop its own backup file.**

### For contributors
- `scripts/master-preserved-allowlist.json` has a row for `gbrain-records/src/backup.rs`, which #14499 removes because the store is made again from Git.
