**`gbrain rules retire` ends the fact saved with the rule, instead of stopping with an error halfway.**

### Fixed
- On a brain with managed writes, `gbrain rules retire` retired the rule page and then ended with `internal_error`. The fact saved with the rule stayed active, so the retired rule could go on denying sends. The command now ends that fact as well, in the page's file and in the database. If another note says the same thing, that note's fact stays.
- If this happened to you, run the same `gbrain rules retire` command once more.
- If the fact can't be ended, the message says that the rule is retired and the fact is still active.
- While enforcement is on, a saved send rule still applies until you let it go with `gbrain policy release`. The command now says so.
- `gbrain repair generations --kind consolidation --mode restore` brings back the facts that the old nightly `consolidate` step ended. On a brain with managed writes, which is what `gbrain init` makes, the preview listed them and the command then refused every group. Reported by @DaCal90.
- `gbrain rules check` without `--source` checks the rules of every source again, so a failing rule in `default` is reported. Reported by @DaCal90.
- `gbrain extract links --dir <folder>` replaces the links of the source whose folder it is, also when `GBRAIN_SOURCE` names another one. Before, it could delete the other source's links. Reported by @DaCal90.

Fixes #13562

<!-- behavior-change: rules_retire_ends_saved_fact_13562 -->
