**Usage counts each Claude Code message once, a session you look up shows only its own turns, and two doctor warnings that nobody could clear are gone.**

### Fixed
- `gbrain usage import-claude-code`: a Claude Code message whose log has the request id on only some of its lines was counted twice. It is counted once now, also across files, repeated imports and time windows, and importing the same logs again puts a ledger right that already counted it twice. Contributed by @Masashi-Ono0611 (#14960).
- `gbrain usage session <ref>`: a session the list shows is looked up alone. Before, a second session whose raw id was the same text added its turns, tokens and cost. Contributed by @Masashi-Ono0611 (#14963).
- `gbrain doctor`: a page gbrain keeps facts on (`memory/scope`, `memory/members/…`, `…/memory/unattributed`) no longer keeps `content_sanity_audit_recent` on a warning just by growing. The message still says how many size notices there were, and refused or suspicious content still counts. Contributed by @Kkkkkuro (#14818).
- `gbrain doctor`: `foreign_writers` no longer warns forever about the deleted folder of a worktree that no source writes to any more. Contributed by @Kkkkkuro (#14819).
- `docs/CLI_REFERENCE.md` no longer prints totals, so two pull requests that each add a flag or a config key merge without a conflict or a wrong number.
