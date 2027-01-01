---
important: data-loss
---
**On the opt-in Rust engine, a page keeps its timeline in every form, and text you replaced below it doesn't come back.**

### Fixed
All of these are on the opt-in Rust engine.
- Saving a whole page without its timeline still took the dated entries away and said nothing if the timeline had a sentence or a `###` heading among them, or plain dates like `- 2026-02-01: …`. Now it stays as it was (`timeline_kept`).
- `edit_page` with the title's section and `mode: replace` took away a timeline that had only a heading. Now it stays, and the answer says so.
- A section below the timeline, such as an address, came back in its old words beside the new ones. Now a section that the new text has counts as it is there, and one that it leaves out stays.

### Changed
- Two speed checks and one long test leave more room for a slow test machine. Code that is 40% slower still fails.

Reported by @DaCal90.
