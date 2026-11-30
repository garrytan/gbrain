**The opt-in engine swap now needs 2 days of shadowing, not 5, on a brain without managed storage, until the end of Dec 13, 2026 PST.**

<!-- behavior-change: swap_shadow_override_two_days -->

### Changed
- `gbrain engine swap --to rust --plan` applies the dated shadow override `c1-dec1-swap` with a 2-day minimum until 2026-12-14T08:00:00Z (the end of Dec 13 PST). Before, it applied 5 days until the end of Dec 8 PST. A shadow restarted by an upgrade in early December can now meet criterion 1 before the override ends. After the override ends, 14 days apply again.
- A brain with managed storage still needs 14 days. Every other readiness criterion stays as it is.
- `gbrain engine shadow status` and the saved shadow report give the earlier READY date that follows from the 2-day minimum.
- The frozen readiness policy hash does not change, so no shadow evidence epoch restarts. The swap plan hash changes while the override applies, as before.
