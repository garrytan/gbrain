**Ten community fixes improve entity batch text output, synthesis prompting, role-verb link inference, segmented NER extraction, health migration reporting, reranked supersession order, isolated minion scoping, doctor deadlines, managed path guidance, and writer transfer documentation.**

<!-- behavior-change: supersede_penalty_survives_rerank -->

### Fixed
- `gbrain entity --names` now renders its batch envelope cleanly in human text output, showing hits, misses, ambiguous suggestions, name-variant warnings, and multi-source prefixes instead of crashing with `internal_error` (#10913, supersedes #10917).
- Dream synthesis prompts now wrap the transcript in escaped `<transcript>` tags and close on the task instruction instead of raw transcript text, keeping both oneshot and agentic fallback runs focused on synthesis rather than replying mid-conversation (#10908, supersedes #10911 and #10912).
- Role-verb link inference now excludes built-in document, media, temporal, Slack, concept, and event subjects across attached, window, and NER paths, excludes Slack pages as role targets (also keeping them out of employer contradiction candidates), and guards the company-prefix person prior against known non-employer target types; `gbrain extract links --source db` refreshes markdown, wikilink, and frontmatter edges while existing `typed_ner` mention edges are not rewritten by a plain re-extract and can be inspected or removed with `gbrain unlink --link-type` (#10921, supersedes #10927).
- `extract-ner` now skips pages stored in segments (`page_body_segmented`) and reports `skipped_segmented` in minion job results and `gbrain extract --ner --json` output while continuing to link remaining pages and still propagating other errors (#10926, supersedes #10928).
- `get_health` now checks `upgradeLedgerApplies` before listing pending host migrations, matching `gbrain doctor` on current-schema brains with an empty local ledger (#10947, supersedes #10950).
- Post-rerank rank priors now apply a superseded page's stamped `supersede_penalty` when a current rerank-scored row is present, with negative-score-safe demotion so stale results never move upward (supersedes #10952).
- Isolated minion job children (`--job-isolation process`) now run inside `withEngineScope(engine, ...)` to match the inline worker, so `synthesize.postprocess` sees the brain schema version when owner-only sources exist while preserving owner-only and private-page refusals (#10988, supersedes #11010).
- Doctor's `links_extraction_lag` check now threads the entry deadline into the census query (leaving a report reserve and refusing expired deadlines before running SQL, including longer bounds in scheduled doctor refresh runs) while keeping the 10-second default outside doctor deadlines (#10994, supersedes #11011).
- Doctor's `default_source_local_path` check now gives managed-mode guidance when `default` shares a named source's checkout (and avoids recommending unmanaged `sources set-path` when persistence mode is unreadable), preserving duplicate-page warnings and pointing to read-only inspection and `docs/guides/shared-checkout-git.md#untrack` (addresses #11025 ask 1, supersedes #11026).

### Documentation
- Documented in `docs/architecture/topologies.md` that each Git repository keeps its own commit ledger during a writer transfer between separate repositories (supersedes #10916).
