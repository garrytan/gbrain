**Seven optional System One steps will be removed on or after January 12, 2027. Nothing changes if you never switched one on.**

<!-- behavior-change: system_one_slots_ending -->

### Announced
- **These go, with every `decide.slots.<name>` setting under them:** search reranking (`rerank`), query routing (`intent`), the evidence gate (`evidence`), abstention (`answerable`), the injection signal (`injection`), know-to-ask (`recall_needed`) and claim support (`grounding`). Each is off by default and keeps working until then.
- **These stay:** dream triage, the contradiction sweep, and TypeSafe Jev as your search reranker through `search.reranker.model`.
- `gbrain decide enable`, `gbrain config set decide.slots.…` and `gbrain decide status` print a warning for a step that goes. `gbrain decide status --json` gives its date as `remove_after`.

### Changed
- `gbrain decide probe --query` no longer asks before each run. It still prints what it sends first, and it still asks if you turned query or candidate text off for TypeSafe.
- `gbrain decide enable --recommended` no longer asks when every step it would turn on is already on.
