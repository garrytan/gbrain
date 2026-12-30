**Two changes that add command flags no longer conflict in the flag registry.**

### Changed
- `src/core/cli-flag-registry.generated.ts` holds one line per command and flag, in hash order, so Git merges independent changes by itself. Commands accept the same flags as before.
