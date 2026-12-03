**Enable 90-day MCP request-log retention and exact Google Contacts identity links by default, and remove the unused brain_first.policy_line flag.**

### Changed
- Default `cycle.purge.mcp_request_log_retention_days` to 90 days so HTTP MCP request logs no longer grow without limit while preserving lifetime rollups in `mcp_request_log_rollup`, the 30-day minimum floor, audit rows forever, and explicit `off` or `0` opt-out.
- Default `google_contacts.identity_links` to `on` for configured Google Contacts sources using exact email and phone matching only, leaving ambiguous or name-disagreement hits unlinked for owner review and keeping `off` and `--unlink` opt-outs.

### Removed
- Remove the unused default-off `brain_first.policy_line` setting, its block-rendering and upgrade-rewrite branches, and its reserved config plumbing.

<!-- behavior-change: mcp_request_log_retention_default_90_gst4915 -->
<!-- behavior-change: google_contacts_identity_links_default_on_gst4915 -->
