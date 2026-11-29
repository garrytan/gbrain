**The engine swap plan now applies the 5-day shadow minimum to brains without managed storage until the end of Dec 8, 2026 PST, as the dated override intended.**

<!-- behavior-change: swap_shadow_override_in_force -->

### Fixed
- `gbrain engine swap --to rust --plan` always required 14 days of shadowing for criterion 1: the plan never passed the readiness policy, and the dated override named no brain, so it applied to none. The plan now reads the brain's storage mode and uses the minimum in force: 5 days for a brain without managed storage until 2026-12-09T08:00:00Z (the end of Dec 8 PST), then 14 days again. Criterion 1 prints the minimum in force and where it comes from.
- The plan checks the storage mode again after it waits for a settled shadow status, so managed storage turned on during the wait still refuses with `managed_storage`. After that check the plan reads the shadow's epoch file without waiting and judges the newest status it read.
- `gbrain engine shadow status` and the saved `gbrain engine shadow report` give the same earliest READY date as the plan, in UTC, rounded up to the next minute. When rounding up would reach the override's end, they print the exact time to the millisecond and name the time the override ends. When five days from the epoch start end after the override ends, the date uses 14 days. When `start` recorded managed storage, a shortened date is labeled "applies only to brains without managed mode".

### Added
- The swap plan refuses with the new reason `evidence_epoch_changed` (retryable, exit 1, nothing written) when a new shadow evidence epoch opens while the plan reads it, so it never judges an old epoch. Read the plan again.
- `gbrain engine shadow status --json` and the report carry a new field, `readiness_until`: the time the shortened minimum stops applying. The field appears only while a shortened minimum applies.

### Changed
- The swap plan hash now also binds the readiness policy in force, so the hash changes when the override starts or stops applying. The frozen readiness policy hash does not change, so no shadow evidence epoch restarts.
