**`gbrain setup <harness> --template team` sets up a brand-new brain for a team in one run.**

### Added
- `gbrain setup claude-code|codex --template team --members a,b [--groups name:a+b]` (and `gbrain access team` for the brain part alone) adds the owner and each member, groups `team` and `team-<name>`, folder rules that keep `people/<id>/` to that person, `team/` to the team and `groups/<name>/` to the owner and that group, marks members labelled-only and writes one key per member to a 0600 file, last. It ends with who reads what and the next steps. Works on repo-less and repo-backed brains.
- A team brain runs as one always-on server. On PGLite (the keyless default) setup also issues the owner a key and wires your harness over HTTP with it; start `gbrain serve --http` and keep it running, and move to Postgres (`gbrain migrate --to postgres`) before a second computer joins. On Postgres setup ties your stdio entry to the owner. Where OpenClaw or Hermes is installed, or a Claude Code chat-channel plugin is enabled, it refuses that wiring (`setup_team_unbound`), since their sessions would read as the owner; an earlier `gbrain setup` connection of the same name is replaced, hooks included.
- It refuses any brain that is not brand-new (pages, soft-deleted pages, facts or page history, notes waiting in a source folder, members, groups, an owner, folder rules, unbound credentials, or local stdio sessions bound to a member) with `team_template_not_fresh`, before writing anything. Two runs at once issue each key once and refuse the second run. `--guests`, `--transcripts`, `--shape`, `--history` and a `--source` other than `default` on a brand-new brain are refused with it, as is a source that is neither `default` nor federated. A kept member key with any wider grant (private takes of other holders included) is not handed out again.
- `gbrain access team --owner-key` issues the owner's key too; `gbrain bootstrap harness --token-file PATH` reads the key from a file so it stays off the command line.

### Changed
- A page a member writes into a folder whose rule lists that member (a team or group folder) is now read by everyone the rule names, not only by its writer. Under a rule that leaves derived facts uncovered (`covers_derived: false`) the page stays labelled for its writer. Pages written anywhere else stay labelled for their writer.

<!-- behavior-change: setup_team_template_gst3989 -->
<!-- behavior-change: member_shared_folder_reads_gst3989 -->
