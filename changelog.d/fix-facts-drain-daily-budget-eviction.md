**The automatic facts drain now preserves rolling 24-hour spend across zero-spend deferral ticks and high-frequency runs.**

### Fixed
- **Automatic facts drain daily budget tracking (#12326)** — `writeFactsDrainState` now retains active 24-hour spending runs (up to 200 verbatim records with overflow rolled into 5-minute `spend_buckets`) while coalescing consecutive identical zero-spend deferrals and capping non-spending history at 20 entries, preventing resident `gbrain serve` ticks from evicting prior spend and re-spending `facts.drain_daily_budget_usd` inside the same 24-hour window. Reported by @DaCal90.
