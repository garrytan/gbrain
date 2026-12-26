**Spending limits you set are now also in a small program that you own and can change.** GBrain's built-in limits go away in a release on or after January 12, 2027.

### Added
- [examples/spend-limits](examples/spend-limits/README.md): an example program for `spend.hook` with limits per call, run, day, feature, source and guest. It is unsupported: change it, or write your own.
- If you had set dollar limits in GBrain, or a daily budget for a guest, the first command on each machine copies them into that program, installs it and lists them once. Each machine counts for itself, so $10 on three machines can become $30. GBrain's own limits and your settings stay as they are, and a program you had already set stays too. Without such limits nothing is installed.

### Changed
- What `spend.hook` gets as `source` is now also set for the per-source steps of the nightly cycle.

<!-- behavior-change: spend_limits_copied_to_hook -->
