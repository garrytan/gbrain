**`recall` can look at a period.**

### Added
- `recall` takes `until` (`--until`). Pages dated from `since` to `until` come first and the normal results follow, so a person's page is not lost when a question is about one month. The saved facts keep their whole history. On a made-up brain of 523 pages, `recall` finds 98 of 113 pages for broad questions about a period when both dates are passed, and 85 without them, as before.
- Without `until`, `recall` works as before: `since` limits only the facts. `until` without a page search is refused with a call that works.

<!-- public-surface: no-behavior-change: recall gains the optional until argument; calls without it give the same results -->
