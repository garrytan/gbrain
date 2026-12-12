# Must-fix 5 (readLegacyClaimFingerprints served on Rust) — commit 3c93c83398
- RED (old addon /var/tmp/p89/addon-part8.node, final test): mf5/red-final.log — 6 pass 3 fail; all 3 fails are [rust] typed refusals (belief_ledger). Earlier red: mf5/red.log.
- GREEN (addon-mf.node): mf5/green.log — 9 pass 0 fail; rust arm 7+2 equal to PGLite, 0 refusals.
- REVERT-RED (TS store member removed, mf5/revert-red.diff): mf5/revert-red.log — 6 pass 3 fail (refusals).
- cargo unit: mf5/cargo-unit.log (belief_purge_ledger 9 passed). fmt: mf5/fmt.log 0.
- Named difference: PGLite (C.UTF-8 fold) has v2 == current, so it names no claim; Postgres and Rust return the same pinned RUST_V2 literal.
# Must-fix 3 (fence callers proof) — commit 3487f1d9b2
- RED at 3a206cb8c8 (addon-red-3a206cb8c8.node): mf3/red.log — 0 pass 3 fail (typed members never called; fence.ts used executeRaw).
- GREEN (part8 addon): mf3/try2.log — 2 pass; rust arm 2 equal to PGLite, 0 refusals.
- REVERT-RED (fence.ts = evidence-h2/fence-p8.ts raw SQL, mf3/revert-red.diff): mf3/revert-red.log — 0 pass 3 fail.
- postmerge guard pass: pm-mf35/summary.tsv all 0.
