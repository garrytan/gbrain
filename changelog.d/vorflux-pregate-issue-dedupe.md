**The engine pre-gate nightly now adds a comment to its open issue when the same Rust import refusal repeats, instead of opening a new issue every night.**

### Fixed
- When a scheduled engine pre-gate run fails only because the Rust engine refused the import on a missing capability, and the rest of its Rust run shows only that refusal (retrieval stopped on it, and the import smoke steps after it failed only on a missing capability or, for `get`, the absent page), the nightly comments on the oldest open issue filed for that refusal. It opens a new issue only when no open issue tracks that refusal, and the next identical run comments on that issue.
- The nightly never updates or comments on a closed issue. It reads the issue again just before commenting, and opens a new issue if that issue has closed, refuses the comment, or cannot be found within two minutes. The standing known-red issue is also picked only from open issues.
- Any other failure, or the same refusal beside another failure (a Rust retrieval error or a crashed import smoke step included), still opens a new issue every time.
