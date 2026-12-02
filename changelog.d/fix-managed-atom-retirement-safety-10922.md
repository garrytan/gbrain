**Managed atom re-extraction no longer retires atoms without a live replacement, and doctor reports the full restorable count.**

### Fixed
- Managed atom re-extraction now verifies under page locks that every active replacement atom of a live generation has settled and still exists live before retiring an earlier atom, and resumes pending overwrites before pending retirements.
- Empty rescans after an unrelated source-wide withdrawal and prose edit no longer falsely retire quote-bearing atoms, and intentional withdrawal and rename retirements now stamp `extract-atoms` instead of `managed-reextract` so `gbrain repair atoms-restore` never offers to revive withdrawn or private-renamed claims.
- Renamed non-private managed pages now publish their new atom generation before retiring atoms under the old slug so a held or failed publication leaves old atoms live.
- Same-hash re-extractions superseded by a live generation with live replacement atoms are now recognized as replaced instead of restorable duplicates across Postgres, PGLite, and the Rust store.
- `gbrain doctor` `atom_retirements_restorable` now counts every restorable retirement (both legacy and generation-ledger-recorded) in a single faster query matching `gbrain repair atoms-restore` one-to-one, propagates statement deadlines instead of swallowing them, and flags budget-expired cached results as potentially stale.
