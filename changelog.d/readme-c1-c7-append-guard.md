**Update the README for keyless clarity, backlinks, status, benchmark provenance, and vendor comparisons, and add a CI guard blocking README line growth on feature PRs.**

### Changed
- Demonstrate `gbrain backlinks` in the README quickstart, clarify that the default keyless brain retrieves and cites while synthesis needs a connected agent or chat key, split the opening sentence and move engine details into the quickstart table, add the `0.x` / `#stable` / experimental Rust status line, list benchmark build versions and caveats under the benchmark table, and add a memory products row (Mem0, Zep, Letta) referencing `docs/proof.md`.
- Add `scripts/check-readme-append.ts` (`check:readme-append`) to verify and doc checks so PRs cannot append lines to `README.md` without an explicit `readme-edit` opt-in, and remove the stale README feature-naming rule from `CLAUDE.md`.
