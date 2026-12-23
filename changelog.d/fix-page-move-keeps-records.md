**A page keeps its records when a rename moves it to another page's place.**

When sync renamed a file to a name that already had a page, it moved the links, timeline, versions and attachments to that page, but left takes with their outcomes, attached raw data and other records on the old page. They were hidden with it and deleted 72 hours later.

### Fixed
- When sync takes this path, and in `gbrain repair rename-identity`, every record of the page now moves along. If both pages hold the same record it stays one record, and if they differ both are kept.
