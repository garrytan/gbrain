**In a long session your agent gets each page and fact once, gets it again after a compaction, and no longer misses what was saved today.**

### Fixed
- In Claude Code and Codex, a page or fact shown before a compaction is shown again when it comes up after it. The prompt hook counted it as shown, although the compaction had taken it out of the model's context (#13538).
- In Codex, the prompt hook adds the same facts and page pointers once, not at every prompt.
- A page whose slug begins a longer one already shown (`companies/acme` after `companies/acme-labs`) is no longer left out.
- `volunteer_context`, `gbrain watch` and the prompt hook find a person, company or organization page by its full name typed in lowercase.
- `delta` delivers a timeline entry dated today, and `context_pack` with `since` does too. `delta` no longer stops for good behind 50 changed pages that are below the connection's trust floor.
- `gbrain founder scorecard`, `gbrain eval trajectory --until` and `find_trajectory` count the readings of the last day.
- The OpenClaw Live Context line states the time zone's real UTC offset. Auckland in summer read `UTC-11:00`, and Kolkata read `UTC+06:00`, then `UTC+05:00` within the same hour (#12367).
- `unfold` takes an `offset`, and a cut output names the one that reads on. Before, everything after the first 12,000 characters of a folded output was out of reach (#12643).
- `context_pack` with `budget_tokens` keeps `text` inside the budget when core memory is on or a `counterparty` brief is asked for. Core memory gives way in whole pages and says how many were left out; the `core` and `brief` fields keep everything (#12777).

Contributed by @DaCal90.
