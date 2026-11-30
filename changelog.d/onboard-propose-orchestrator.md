**`gbrain onboard --propose` takes a new brain from empty to a ranked list of jobs: it syncs your Google sources, offers to import this machine's recent coding-agent sessions, then ranks what it found.**

<!-- behavior-change: onboard_propose_ingest_gst4184 -->

### Added
- `gbrain onboard --propose` runs three stages and reports each one: a Google sync (no embedding, inside `--budget-ms`), the import of Claude Code, Codex and OpenClaw sessions from the last `--days` (1 to 30), and the ranked jobs from `gbrain propose`. Coverage says how far back mail goes, whether the calendar is readable, and how many threads were active.
- Sessions are imported only on a yes: the prompt at a terminal, `--import-history`, or the 24-hour decision id the run prints (`--history-decision <id>`). An expired decision offers a new preview. Shared, team and member-bound brains never import sessions.
- `--json` prints `schema: gbrain.onboard_propose` with stages, coverage and the proposals; exit 10 means an imported day is still being written, exit 1 (`onboard_propose_ingest_failed`) means every stage failed and there is no job yet.
- After `gbrain setup` imports your sessions, it prints the top job the brain could take over.

### Changed
- Proposal estimates, accepted items and status now rest on the same pages: the list receipt carries a hash of the pages accepting would store, and accept refuses with `propose_list_changed` when they changed even if the count did not. `propose_decide` takes the `offer` id `propose_jobs` returned.
- Status counts an owed thread as done only when one of the exact loops stored at accept closed; meeting prep stores the upcoming occurrences its estimate counted and offers no series with nothing in the next 7 days; bulk senders count each thread once.
- `gbrain propose --json` stores its list and prints `list_id`, so `accept <rank>` binds to it. A job turned off after listing is refused as turned off.
