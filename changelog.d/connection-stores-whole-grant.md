---
important: security
---
**A connection created through the admin API stores the whole grant you asked for.**

### Fixed
- Creating a connection through `POST /admin/api/grants` now stores every field of its grant, so the preview, the audit log and the connection agree. After upgrading, compare connections you created that way with what you asked for (`gbrain mcp admin client <id>`) and set anything that differs with `gbrain auth rescope --client <id>`.

<!-- behavior-change: admin_grant_stored_whole -->
