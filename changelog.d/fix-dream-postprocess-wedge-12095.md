**Dream synthesis postprocessing now settles unmatched child outputs and pre-admission canonical file refusals as per-output conflicts instead of failing the whole phase every cycle.**

### Fixed
- Settle unmatched or retitled re-run synthesis child outputs in `postprocessManagedSynthesis` into a once-reported `recovery_required` `PostprocessConflict` (preserving the read-only writer-status fix) so sibling outputs, Dream summary pages, generation activation, and cooldown stamps still complete (#12095).
- Settle pre-admission `source_changed` refusals for missing canonical files (`canonical_file_missing`) and drifted files (`file_database_drift`) in `postprocessManagedSynthesis` into a once-reported `PostprocessConflict` carrying the refusal's read-only reconcile fix while keeping genuine run-scoped `source_changed`, checkout-missing, and database errors fatal (#12095).
