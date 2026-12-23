---
important: security
---
**A serious privacy fix. If other people or agents can read your brain, please upgrade and then run one read-only check.**

<!-- behavior-change: timeline_input_own_text -->

If only you read your brain, nothing was exposed.

### Fixed

- A serious privacy problem in brains that several people or agents read. The timeline, open loops, drift reports, saved `gbrain think` answers, saved `gbrain brainstorm` pages and `gbrain takes extract` are covered.

### Changed

- Saved `gbrain think` answers, automatic answers, drift reports and brainstorm pages are now `visibility: private` when they were made from something other readers can't see. So some new ones won't be visible to other people or agents. Set `visibility: world` on a page you want to share.
- An open loop from a page that a reader can't open, or that no longer exists under that name, no longer shows in that reader's `open_loops` or learned list.
- `gbrain doctor --only atom_fence_rows` and `gbrain repair atom-fence-rows` now cover timeline events, open loops, saved answers, drift reports and brainstorm pages as well as atoms.

### Added

- `gbrain loops hide <id>` keeps a loop from other readers of your brain, and `gbrain loops share <id>` undoes it.

### What to do

1. Upgrade to this release.
2. Run `gbrain doctor --only atom_fence_rows --json`. It only counts, changes nothing and shows no text. Look at the numbers, not only at `ok`:
   - `count` is the number of items that should be hidden from other readers.
   - `events_unmatched` is the number that only a person can judge.
   - `events_deleted` is the number of deleted timeline events that should be hidden. They stay readable until they are purged, 30 days after deletion.
   - `origin_unread` is the number that couldn't be checked because their page is very long.
3. If one of the first three isn't 0, run `gbrain repair atom-fence-rows --source <id> --json` to see which ones. The command it prints hides exactly those in `count`. To undo it, set `visibility: world` on a page or run `gbrain loops share <id>` for a loop. Read the ones in `events_unmatched` and hide them yourself if they give something away.
4. Run the check from step 2 again. Something made from an item you just hid is listed only then.

The check can't find everything, for example when the original page was changed since then.
