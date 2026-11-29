**The engine swap counts the rows the Rust store cannot hold again, at plan time and behind the write fence, instead of trusting the number the seed recorded.**

### Fixed
- `gbrain engine swap --to rust` used the gap count the seed wrote at seed time, so a row written later to a table the Rust store has no home for (for example a belief event) could pass readiness and be left behind by the swap. The plan now counts those rows on the primary itself, and criterion 1 reads that count; when the count cannot be taken, criterion 1 says `missing`, never a pass on the seed's number.
- Behind the write fence the run counts them once more and refuses with `verification_incomplete`, naming each table and count, before anything moves. It also refuses when the store's seed plan differs from the one the plan counted with.
- Two install-local tables no longer count as gaps: `git_canonical_brain` (only the Postgres writer guard reads it) and `shared_skill_state`. A brain fresh from `gbrain init` now shows no gap rows.

### Changed
- The swap plan has a new `seed` block: seed completion, the gap count with its source and time, and named losses. The plan hash does not bind it; every other plan key is unchanged.
- Named loss: shared-skill catalog view tokens and cursors issued before the swap stop working once, as after a restore. The plan prints this line when the brain has a `shared_skill_state` row.
