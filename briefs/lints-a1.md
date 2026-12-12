# Owner ruling on lint-ratchet (A1), Dec 12 01:28 UTC
- Remove the regex float rule and the `str::` path rule from rust/scripts/check-text-rule-ratchet.mjs (and their rows/self-tests/docs/workflow text).
- Keep the exact `.trim()`, `.to_lowercase()` and `is_whitespace` counts.
- Fix the 2 small script findings: symlinked table file (leaks contents on parse error, overwritten by --write) and sparse checkout (--write drops ceilings).
- Fresh /ship (new run id ship-lints-3; abandon ship-lints-2 record) to a real SHIP_RECEIPT with 0 open must-fix.
- Run the three cargo test runs at the final head: the 5 allocator test files, `cargo test -p gbrain-napi`, `cargo test -p gbrain-store --lib keyword`.
- PR body must name the loss in plain words: "float printing in gbrain-store has no count guard yet; it returns as a clippy disallowed-methods rule after the shared JS/Postgres text-rule module (crate split) lands".
- PR body Blast radius: rust-engine/main needs reasons on 2 #[allow]s (moved_page_reads.rs, meeting_pages.rs); multi-user branch needs reasons on 22 #[allow]s, SAFETY notes on 10 unsafe sites, 1 conflict in gbrain-napi/src/lib.rs; parts 8-9 cuts: no new conflict, ratchet passes.
- Final head must contain current origin/master.

# RULING EMBER-audit-lint-split-1 (Dec 12 ~04:50 UTC) supersedes the A1 terms above
1. Lint half ships alone as branch rust-engine/workspace-lints (from lint-ratchet e201ba1632 minus the ratchet script/CI step), title lints only, real SHIP_RECEIPT, body names: "No count guard yet on new hand-copied trim / to_lowercase / is_whitespace / float printing in gbrain-store. A smaller check-only count guard follows in its own pull request."
2. Ratchet as a separate PR, redesigned (do not patch the 12 findings): check-only, no --write (table edited by hand); counts with `git grep` over tracked files at the checked-out tree, no temp files; fails when a file's count rises AND when a table row is higher than the actual count; red tests for increase, stale-high row, new file, renamed file, deleted file; fresh /ship review. Clippy disallowed-methods still follows after the crate split.
