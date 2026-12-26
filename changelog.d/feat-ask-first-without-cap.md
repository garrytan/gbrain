**A plain yes is enough for paid work: you no longer have to make up an amount.**

### Changed
- **`gbrain migrate embeddings --yes` runs without `--max-cost-usd`.** Your yes authorizes the worst case the plan prints. An interrupted migration keeps the total it already had, and a model without a price is still refused before anything changes.
- **`gbrain embed --held --source <id> --yes` embeds the listed large pages** for the amount it prints. Asking first now shows the estimate for those pages. `--slugs ... --yes` still never releases a held page.
- **`gbrain onboard --auto --yes`** runs the plan. The run stops once it has spent 1.5 times the plan's estimate (at least $0.25); steps a separate worker runs aren't counted. MCP `run_onboard` takes `yes: true` instead of `max_usd` and returns the amount as `approved_max_usd`. An unknown `mode` is refused.
- A standing approval (`consent.preapprove.paid.max_usd_per_run`) no longer covers a run whose cost is unknown. That run asks.

### Fixed
- **An amount GBrain can't read stops the command.** `gbrain embed`, `reindex`, `book-mirror`, `jobs submit` and `features` ignored `--max-usd 1,50`, `--max-usd '$1'` and `--max-usd 0` and used 1.5 times the estimate instead. They now say what the flag accepts and nothing runs. `doctor --remediate --max-usd 0` still runs only the free steps. Reported by @DaCal90 (#13605).
- `gbrain eval suspected-contradictions` read a malformed `--budget-usd` or `--limit` as no limit. Both are refused.

<!-- behavior-change: ask_first_without_amount -->
