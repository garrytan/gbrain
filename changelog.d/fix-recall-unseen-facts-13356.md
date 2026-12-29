**`gbrain recall --since-last-run` no longer marks facts as shown that it never printed, so the morning briefing shows what is new again (#13356).**

<!-- behavior-change: recall_since_last_run_unseen_13356 -->

### Fixed
- `gbrain recall --since-last-run --supersessions`, the briefing skill's first command, prints replaced facts only but marked every new fact as shown, so the briefing's next command found nothing new. The replaced-facts log now keeps a position of its own, and shows up to 100 entries unless you pass `--limit`.
- `gbrain recall <entity> --since-last-run`, and the same with `--grep` or `--session`, no longer marks everyone else's new facts as shown.
- On a thin client, `--since-last-run` and `--watch` now show a fact saved since the last run about an earlier day, and page through more facts than `--limit` instead of skipping the rest. The brain host needs this version too; with an older host the client says what it cannot show.
- `--rollup` counts every fact in the window instead of only the printed ones, or says how many facts it counted.
- A `--limit` above 100 now says that recall shows at most 100 facts, and `--json` marks a full page with `window_full: true`.
- `gbrain recall` works again on a thin client whose connection serves the starter or core tool surface. The CLI no longer sends `include_expired` unless you ask for it.
- A page a connected agent may not read no longer decides which facts `recall` returns for its name.

### Added
- The `recall` tool takes `since_by: "saved"` and `after_fact_id`: with `since`, they return the facts saved since a point, oldest page first, with `resume_after` for the next page.

Reported by @DaCal90.
