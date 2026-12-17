<!-- readme-edit: Update proof tables with verified eval results, shipped defaults, and Postgres quickstart link -->
**Refresh benchmark proof docs with verified LoCoMo10, BG1-C2, and shipped default results, backfill the missing v0.60.838.0 Rust remote MCP changelog note, and regenerate llms-full.txt.**

### Fixed
- Updated `README.md` and `docs/proof.md` to add the `v0.60.835.0` LoCoMo10 12k-budget evaluation (`83.5%` vs `83.0%`, neither superiority nor formal equivalence, preserving the `3.04x` Opus prefix-cache cost caveat and `v0.60.806.0` history).
- Replaced the preregistration text in `README.md` and `docs/proof.md` with the published Dec 8 40-world BG1-C2 confirmation on `v0.60.809.0` and its remaining `-7.4 pp` multi-step history (`s8_history`) gap, noting that `#11424` has not yet been re-run on BG1-C2.
- Added the two shipped measured defaults (`recency_head` session-start recall in `#11268` and OpenClaw `tail_ephemeral` proactive loading in `#11427`) with their caveats to `docs/proof.md` and linked them from `README.md`.
- Backfilled the missing remote Rust MCP access parity entry (`#11378`) into the `v0.60.838.0` section of `CHANGELOG.md`.
- Linked the measured Postgres + pgvector setup from the local quickstart in `README.md`, surfaced `docs/proof.md` near the top of `docs/README.md`, and refreshed `llms.txt` and `llms-full.txt`.
