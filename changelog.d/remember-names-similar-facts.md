**`remember` never ends or drops a fact on its own guess. It keeps both and tells your agent which saved facts read alike.**

### Changed
- On a brain with Voyage's `voyage-4`, `remember` ended an older fact that only sounded like the new one ("the office has 40 desks", "the office has 45 desks"), and didn't save the new one when the two were of different kinds. Both are now saved and kept.
- The reply lists up to five active facts about the same subject that read like the saved one, in `similar_facts`, each with its `fact_id` and date. When the new fact makes one of them untrue, the agent sends it again with `replaces` set to that id. The old fact ends, and nothing is saved twice.
- `replaces` and `valid_from` are now part of the `remember` tool on every surface, also for each fact in `items`. They worked before, but most agents never saw them.

### Fixed
- With `replaces`, a correction that changes only a symbol is saved, for example `user_events` to `user-events` (#13953). Without it, `remember` still answers that it already knew the fact, but now adds that its text differs and how to correct it.

Facts that `remember` ended this way in earlier versions stay ended. `gbrain recall <entity> --include-expired` lists them.

<!-- behavior-change: remember_names_similar_facts -->
