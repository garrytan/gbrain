**`gbrain reindex-search-vector` and `gbrain doctor --probe` do what you asked without asking again.**

### Changed
- `gbrain reindex-search-vector` starts when you run it, also from a script. It only rebuilds the keyword index, never page text, and running it under the previous language undoes it. Before, a script without `--yes` got exit 3 and nothing happened.
- `gbrain doctor --probe` sends its one test request (a fraction of a cent) when you run it. Plain `gbrain doctor` still calls no provider, and if you declined provider use in `gbrain setup`, the probe still sends nothing.
- `--yes` stays accepted on both, so existing scripts keep working.

### For contributors
- A skill or migration note may show a paid command that already carries `--yes` or a cost limit without the word "ask" or "approve" nearby. The check that failed `bun run verify` for this is gone.

<!-- behavior-change: run_what_was_asked -->
