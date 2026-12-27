**The opt-in Rust engine can save pages and facts, from code. No command uses it yet.**

### Added
- The commands that agents already know from GBrain, for a brain that the opt-in Rust engine keeps in Git: `get_page`, `put_page`, `edit_page`, `delete_page`, `restore_page`, `remember`, `forget`, `get_write_request`, `list_write_conflicts` and `cancel_write_request`. Whether somebody may save is checked before anything is written, and once more at the moment it's written. A request that is repeated is saved once.
- Whoever changes a page with private facts that he can't read hears the same as if they weren't there, and they stay where they are. His save takes no longer because of them either.
- A connection that speaks for several people can't use these commands: they work for one person.
- If the engine is killed in the instant after it has moved a branch, its saves go into Git right after the next start. Git's lock on `HEAD` kept them waiting for up to a minute.
- `gbrain` and its MCP server don't offer these from the Rust engine yet, and nothing uses that engine by default.
