**Commands work on the source you're in, instead of deleting another source's links or saving a rule to `default`.**

### Fixed
- `gbrain extract links`, `timeline` and `all` read the folder of the source whose links they replace. Before, `gbrain extract links --source-id team` read the folder of the current source and deleted the links of team pages whose name also exists there. Without `--source-id` that could happen too, when the current source had no folder. A source without a folder is now refused, with the command that reads its saved pages. Queued extract jobs follow the same rule. To bring back links that are already gone, run `gbrain extract links --source db --source-id team`.
- `gbrain correct`, `rules`, `claims` and `questions pin` use the current source, as `gbrain sources current` shows it. Before, they read and saved in `default` without saying so. On Postgres without managed writes, a source with its own folder refuses these saves, as it does for `gbrain put`.
- Rules saved in `default` earlier stay there: `gbrain rules list --source default` shows them. When the same rule also applies in another source, `gbrain rules retire` says so, with the command that retires it there.
- `gbrain think --take` saves the take in the folder of the page's source. Before, it could pay for an answer and then not save the take. It no longer writes to a read-only folder. `gbrain autopilot` without `--repo` finds the folder of the source `default`.

`gbrain household` still uses `default` unless you pass `--source`, and `gbrain takes revisit` still needs `sync.repo_path` in `config.json`.

Contributed by @DaCal90 (#13503).

<!-- behavior-change: commands_follow_current_source_13503 -->
