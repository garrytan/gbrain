**Commands work on the source you're in, instead of deleting another source's links or saving to `default`.**

### Fixed
- `gbrain extract links --source-id team` reads the team's folder. Before, it read the folder of the current source and deleted the links of team pages whose name also exists there. A source without a folder is refused, with the command that reads its saved pages. Queued extract jobs follow the same rule. To bring back links that are already gone, run `gbrain extract links --source db --source-id team`.
- `gbrain correct`, `rules`, `claims`, `questions pin` and `household` use the current source, as `gbrain sources current` shows it. Before, they read and saved in `default` without saying so. Rules and records saved there earlier stay there: `gbrain rules list --source default` shows the rules. On Postgres without managed writes, a source with its own folder refuses these saves, as it does for `gbrain put`.
- `gbrain takes revisit` and `gbrain think --take` find the folder that is saved with a page's source. Before, `takes revisit` said "No brain repo configured" on every brain, and `think --take` paid for an answer without saving the take. `gbrain autopilot` without `--repo` finds the folder of the source `default`.

Contributed by @DaCal90 (#13503).

<!-- behavior-change: commands_follow_current_source_13503 -->
