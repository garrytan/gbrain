<!-- behavior-change: claude_plugin_short_tool_list -->

### Changed

- The Claude Code plugin and its `gbrain-coding` and `gbrain-daily` variants start with the short tool list `gbrain setup claude-code` gives instead of about 200 tools (`serve --surface full --advertise verbs --source-guard`). Every tool stays callable, and `request_tools {"tools":["<name>"]}` adds one to the list. The Codex plugin still lists every tool. To update an installed plugin, run `claude plugin marketplace update gbrain`, then `claude plugin update gbrain@gbrain`, and start a new session.
- `GBRAIN_SURFACE` on a plugin install now also drops the plugin's `--advertise`, so `GBRAIN_SURFACE=full` lists every tool and any other value lists that surface.
- On a stdio connection that lists fewer tools than it serves, a result whose own fix, suggestion or notice names an unlisted tool now carries one `tool_not_listed` notice with the `request_tools` call that adds it: at most one per result, once per tool and session, never for a tool name in a page or fact. `gbrain notices mute tool_not_listed` turns it off.

### Fixed

- `request_tools {"surface":"full"}` on a session that already serves `full` but lists less now says that it added nothing to the tool list and how to add tools by name; the catalog note no longer offers `{surface}` there. It also no longer fails with `permission_denied` when session widening is off and nothing needs widening.
- With automatic capture on, a server that lists fewer tools than it serves no longer tells the agent to use `extract_facts` when that tool isn't on its list.
- The brain-first block and per-turn rule for a Claude Code plugin install name `recall` and `entity`, which are on its list, instead of `search`, `query` and `get_page`. `gbrain doctor` and `gbrain post-upgrade` name the command that refreshes a block written earlier.
- The first-session suggestion, the core memory footer and the bundled skills say how to load a tool that isn't on the list.
