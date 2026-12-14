**The engine pre-gate nightly now adds a comment to its open issue when the same Rust import refusal repeats, instead of opening a new issue every night.**

### Fixed
- When a scheduled engine pre-gate run fails only because the Rust engine refused the import on a missing capability, the nightly comments on the oldest open issue filed for that same refusal. It opens a new issue only when no open issue tracks that refusal, and the next identical run comments on that issue.
- The nightly never updates or comments on a closed issue. The standing known-red issue is also picked only from open issues.
- Any other failure, or the same refusal beside another failure, still opens a new issue every time.
