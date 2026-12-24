**A pull request that only clashes with `master` in generated files no longer waits for its owner.**

### Added
- For contributors: `bun run merge:master --head <commit>` merges `master` into a pull request, rebuilds the generated files, and merges count lists and stored results row by row. It stops when both sides changed the same row or when code conflicts, and pushes nothing.
