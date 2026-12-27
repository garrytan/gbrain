**The first sync of Google contacts, events and mail asks the database less.**

### Changed
- Writing a Google item for the first time now looks up the item's earlier pages once per write instead of twice. That saves two database round trips per item on a brain that manages its writes.
