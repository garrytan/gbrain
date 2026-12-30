**A large brain on the opt-in Rust engine opens in seconds, so the first question after a pause no longer fails with "still getting this brain ready".**

### Fixed
- With `"engine": "rust-next"`, opening read the whole brain one page after the other, and a copied brain three times over. It now opens it once and reads many pages at a time. A made-up brain of a million pages, 7 million links and 240,000 private pages opens in 3 seconds instead of 13, and in 5 instead of 31 when nothing of it is in memory yet, on a machine with 8 processors. The first answer comes about a second later.
- After a crash the engine could check its whole database again at each start until something was saved. It now does that once.

### Changed
- `gbrain autopilot` keeps the engine open while it runs, as `gbrain serve` does, so questions between its rounds don't wait. That takes about 0.2 GB of memory with 50,000 pages, and 2 to 3 GB with a million. If you stop the engine, it stays off until the next command or question, and both keep that one open again.

<!-- public-surface: no-behavior-change: only the opt-in rust-next engine opens faster; answers stay the same -->
