**Apple Contacts syncs record their last sync time through one typed engine call, which a Rust brain also serves.**

### Changed
- An Apple Contacts sync now records the source's last sync time through the typed `markSourceSynced` engine call instead of raw SQL.
- `markSourceSynced` can be limited to one source incarnation, so a managed sync run can stamp only the source it started on. The sync runs switch to it in a later change.
