---
important: security
---
**A connection created through the admin API stores the whole grant you asked for.**

### Fixed
- Creating a connection through `POST /admin/api/grants` now stores every field of its grant, so the preview, the audit log and the connection agree. After upgrading, check connections you created that way with your own `patch` fields: on the brain host, `gbrain auth rescope --client <id>` with no other flag shows the stored grant and changes nothing. If something differs from what you asked for, run it again with the right flags.

<!-- behavior-change: admin_grant_stored_whole -->
