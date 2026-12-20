---
important: data-loss
---
**Refuse unexpected extra positional arguments across CLI operations and recall so unquoted multi-word inputs fail closed with exit 2 instead of silently truncating writes or narrowing lookups.**

<!-- behavior-change: cli_extra_positional_args_fail_closed -->

### Fixed
- Rejected unexpected extra positional tokens in `parseOpArgs` across all shared CLI operations, aliases, `gbrain episodes query`, `gbrain put --file`, `gbrain edit`, and the warm CLI socket with `invalid_params` (exit 2) and an Agent Operator v1 `--json` envelope before any database write or socket exchange.
- Rejected unquoted extra positional words in `gbrain recall` (`src/commands/recall.ts`) with the same `invalid_params` exit-2 contract instead of silently dropping trailing words.
- Stripped the leading `list` subcommand for `gbrain skills list` in `routeCommand` so `gbrain skills list` and `gbrain skills list --json` continue working while `gbrain skills list <extra>` fails closed.
- Tailored positional error guidance to direct callers to flags on zero-positional commands and quoting on positional commands, and updated `episode_query` CLI usage labels to print `gbrain episodes query`.
