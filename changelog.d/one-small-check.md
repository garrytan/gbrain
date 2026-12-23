**One job now runs the three small checks every pull request needs.**

### For contributors
- `contributor-gate` also runs the CHANGELOG.md deletion guard and the Rust master-preservation check, so a push needs one runner for them instead of three. If one fails, the others still run, and `contributor-gate` fails and names each failure. The separate `doc-deletion-guard` and `Rust master preserved (base)` checks are gone.
- The job downloads the commits it compares and only the file contents it reads, instead of every branch, which took about two minutes on each push.
- Marking a draft ready for review no longer repeats the Rust check on the same commit.
