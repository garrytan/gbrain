**A page keeps all of its records when it moves to another page's place.**

When a file was renamed to a name that already had a page, sync moved the links, timeline, versions and attachments to that page, but left takes with their outcomes, attached raw data and other records on the old page. They were hidden with it and gone for good 72 hours later.

### Fixed
- Sync and `gbrain repair rename-identity` now move every record of the page. If both pages hold the same record it stays one record, and if they differ both are kept.
- Records left behind by an earlier rename can still be brought back within 72 hours of that sync with `gbrain restore <old page>`.
