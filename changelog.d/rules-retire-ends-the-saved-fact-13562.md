**`gbrain rules retire` ends the fact saved with the rule, instead of stopping with an error halfway.**

### Fixed
- On a brain with managed writes, `gbrain rules retire` retired the rule page and then ended with `internal_error`. The fact saved with the rule stayed active, so the retired rule could go on denying sends. The command now ends that fact as well, in the page's file and in the database. If another note says the same thing, that note's fact stays.
- If this happened to you, run the same `gbrain rules retire` command once more.
- While enforcement is on, the command first asks for the owner's code for each saved send rule that ends with it. If you decline, nothing changes.
- If the fact can't be ended, the message says that the rule is retired and the fact is still active.

Fixes #13562

<!-- behavior-change: rules_retire_ends_saved_fact_13562 -->
