**Hardened `gbrain doctor --priority` filtering and `privacy_label_ignored` detection across repo-less and git-backed brains so large non-private brains resolve cleanly and every privacy surface enforces one rule.**

### Fixed
- Split the bundled `search_mode` doctor registry entry into separate single-priority entries (`search_mode`, `wedged_queue`, `orphaned_private_queue`, `google_oauth`, and `graph_signals_coverage`) so `gbrain doctor --priority p0` runs only P0 work without executing hygiene checks.
- Extended `plainlyPrivate` matching for ignored `access` and `confidentiality` labels to catch compound spellings such as `topsecret`, `psychotherapy notes`, `privateNotes`, `mentalHealth`, `biomedical`, `strictlyConfidential`, and `eyesOnly` while continuing to reject negations and unrelated substrings.
- Stopped `readHonorAliases` from silently swallowing database errors for diagnostic callers while keeping remote read enforcement fail-closed, so `privacy_label_ignored` surfaces a bounded unknown instead of a false clean result when config lookup fails.
- Preserved the requested `--priority`, `--tier`, `--only`, and `--alert` flags in the `doctor_tier_unavailable` suggestion and `fix.argv` returned to thin clients.
- Surfaced non-zero P0 connection failures, warnings, and unknowns in the `Priority` summary line during `gbrain doctor --priority hygiene` runs so a database outage never reads as clean.
- Aligned `put_page`, `import`, `sync`, and `privacy_label_ignored` doctor scans to exclude pages already limited by `readable_by` or a folder rule and to honor `visibility.honor_aliases` off consistently across PGLite, Postgres, and the Rust shadow adapter.
- Added a targeted SQL candidate scan when `privacy_label_ignored` hits its row or classification cap without a private match, letting large non-private brains resolve cleanly and catching private labels past the sample cap while preserving fail-safe unknown status when candidate groups overflow.
- Replaced the 50-source repo check in `privacy_label_ignored` with a single SQL query and omitted the git-exposure sentence on repo-less brains and for recognized alias values when `visibility.honor_aliases` is off.

### Changed
- Added a `priority` field (`p0` or `hygiene`) to each entry in `gbrain doctor --json`'s `top_issues` list.
