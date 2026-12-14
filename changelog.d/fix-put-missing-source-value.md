**CLI commands now stop with exit code 2 instead of silently dropping missing or empty flag values like `--source` and `--source-id`.**

### Fixed
- Missing or empty `--source-id` or `--source` values and other trailing value flags on operation commands now exit with code 2 instead of falling back to the current source or dropping the flag. Inline `--source=<id>` now routes to the named source. Contributed by @Barack-zero-to-one in #11768.
